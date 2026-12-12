package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
	"github.com/microsoft/typescript-go/internal/scanner"
)

// Prove the constructor of a generic subclass with a forwarded options
// parameter. The base and each implementation keep their own diagnostics.
func constructedModule(p *compiler.Program, f *ast.SourceFile, augmented map[*ast.SourceFile]bool) bool {
	nodes := f.Statements.Nodes
	if len(nodes) < 2 || len(nodes) > 32 || !ast.IsClassDeclaration(nodes[len(nodes)-1]) || len(f.Diagnostics()) != 0 || !safeModuleText(f.Text()) {
		return false
	}
	child := nodes[len(nodes)-1]
	if child.Name() == nil || !validBinding(child.Name().Text()) || !onlyModifier(child, ast.KindExportKeyword) || len(child.Members()) != 1 {
		return false
	}
	clauses := child.AsClassDeclaration().HeritageClauses
	if clauses == nil || len(clauses.Nodes) != 1 {
		return false
	}
	bases := ast.GetExtendsHeritageClauseElements(child)
	if len(bases) != 1 || !ast.IsExpressionWithTypeArguments(bases[0]) || !ast.IsIdentifier(bases[0].Expression()) {
		return false
	}
	l := classLinks{p, f, augmented, map[string]bool{}}
	if !l.imports(nodes[:len(nodes)-1]) {
		return false
	}
	base := l.resolve(f, bases[0].Expression().Text(), true)
	if base == nil || !ast.IsClassDeclaration(base) || base.AsClassDeclaration().HeritageClauses != nil || ast.HasSyntacticModifier(base, ast.ModifierFlagsAbstract) || !l.parameters(child, base, bases[0]) {
		return false
	}
	ctor := child.Members()[0]
	if !plainConstructor(ctor) || len(ctor.Parameters()) != 1 {
		return false
	}
	arg := ctor.Parameters()[0]
	if !plainParameter(arg) || !emptyLiteral(arg.Initializer()) || !validBinding(arg.Name().Text()) {
		return false
	}
	key := arg.Name().Text()
	if _, shadow := l.used[key]; shadow {
		return false
	}
	body := ctor.Body().AsBlock().Statements.Nodes
	if len(body) != 2 || !ast.IsExpressionStatement(body[0]) || !ast.IsExpressionStatement(body[1]) {
		return false
	}
	call := body[0].Expression()
	if !ast.IsCallExpression(call) || call.Expression().Kind != ast.KindSuperKeyword || call.TypeArgumentList() != nil || len(call.Arguments()) != 1 || !hasName(call.Arguments()[0], key) {
		return false
	}
	if !ast.IsBinaryExpression(body[1].Expression()) {
		return false
	}
	set := body[1].Expression().AsBinaryExpression()
	if set.OperatorToken.Kind != ast.KindEqualsToken || !memberOf(set.Left, ast.KindThisKeyword) {
		return false
	}
	field := set.Left.Name().Text()
	target := l.slot(base, child, arg.Type(), field)
	if target == nil {
		return false
	}
	src := set.Right
	if ast.IsBinaryExpression(src) {
		b := src.AsBinaryExpression()
		if b.OperatorToken.Kind != ast.KindQuestionQuestionToken || !memberOf(b.Left, ast.KindIdentifier) || b.Left.Expression().Text() != key || b.Left.Name().Text() != field {
			return false
		}
		src = b.Right
	}
	if !l.instance(src, target, 0) {
		return false
	}
	for _, used := range l.used {
		if !used {
			return false
		}
	}
	return true
}

func memberOf(n *ast.Node, kind ast.Kind) bool {
	return ast.IsPropertyAccessExpression(n) && n.AsPropertyAccessExpression().QuestionDotToken == nil && n.Expression().Kind == kind && ast.IsIdentifier(n.Name())
}

func plainParameter(n *ast.Node) bool {
	return ast.IsIdentifier(n.Name()) && n.Modifiers() == nil && n.QuestionToken() == nil && n.AsParameterDeclaration().DotDotDotToken == nil && n.Type() != nil
}

func plainConstructor(n *ast.Node) bool {
	return ast.IsConstructorDeclaration(n) && n.Modifiers() == nil && n.TypeParameterList() == nil && n.Type() == nil && n.Body() != nil
}

// Require the type of the configured field to match the inherited field
// in the very same module, without a change of type-parameter scope.
func (l classLinks) slot(base, child, options *ast.Node, key string) *ast.Node {
	var ctor, field *ast.Node
	for _, m := range base.Members() {
		if ast.IsConstructorDeclaration(m) {
			if ctor != nil || !plainConstructor(m) || len(m.Parameters()) != 1 {
				return nil
			}
			ctor = m
		} else if m.Name() != nil && hasName(m.Name(), key) {
			if field != nil || !ast.IsPropertyDeclaration(m) || m.Modifiers() != nil || m.Type() == nil {
				return nil
			}
			field = m
		}
	}
	if ctor == nil || field == nil {
		return nil
	}
	parent := ctor.Parameters()[0]
	if !plainParameter(parent) || !emptyLiteral(parent.Initializer()) {
		return nil
	}
	config := l.named(options)
	if config == nil || !ast.IsTypeAliasDeclaration(config) || config.Parent != base.Parent || l.named(parent.Type()) != config || len(config.TypeParameters()) != 1 || len(options.TypeArguments()) != 1 || len(parent.Type().TypeArguments()) != 1 {
		return nil
	}
	a, b, c := child.TypeParameters()[0], base.TypeParameters()[0], config.TypeParameters()[0]
	if simpleTypeName(options.TypeArguments()[0]) != a.Name().Text() || simpleTypeName(parent.Type().TypeArguments()[0]) != b.Name().Text() || !l.sameBound(c.AsTypeParameterDeclaration().Constraint, b.AsTypeParameterDeclaration().Constraint) || !acceptsEmpty(config.Type()) {
		return nil
	}
	parts := []*ast.Node{config.Type()}
	if config.Type().Kind == ast.KindIntersectionType {
		parts = config.Type().AsIntersectionTypeNode().Types.Nodes
	}
	var prop *ast.Node
	for _, part := range parts {
		if part.Kind != ast.KindTypeLiteral {
			if !disjointOptions(part, key) {
				return nil
			}
			continue
		}
		for _, m := range part.Members() {
			if !ast.IsPropertySignatureDeclaration(m) || !ast.IsIdentifier(m.Name()) {
				return nil
			}
			if m.Name().Text() == key {
				if prop != nil || m.QuestionToken() == nil || m.Type() == nil {
					return nil
				}
				prop = m
			}
		}
	}
	if prop == nil || scanner.GetTextOfNode(prop.Type()) != scanner.GetTextOfNode(field.Type()) {
		return nil
	}
	typ := field.Type()
	target := l.named(typ)
	if target == nil || !ast.IsInterfaceDeclaration(target) || len(target.TypeParameters()) != 1 || target.TypeParameters()[0].AsTypeParameterDeclaration().Constraint != nil || len(typ.TypeArguments()) != 1 || !l.closedSlot(typ.TypeArguments()[0], base, config) {
		return nil
	}
	return target
}

func disjointOptions(n *ast.Node, key string) bool {
	switch n.Kind {
	case ast.KindParenthesizedType:
		return disjointOptions(n.Type(), key)
	case ast.KindUnionType, ast.KindIntersectionType:
		return !n.ForEachChild(func(part *ast.Node) bool { return !disjointOptions(part, key) })
	case ast.KindTypeLiteral:
		for _, m := range n.Members() {
			if !ast.IsPropertySignatureDeclaration(m) || !ast.IsIdentifier(m.Name()) || m.Name().Text() == key {
				return false
			}
		}
		return true
	}
	return false
}

func (l classLinks) closedSlot(n, base, config *ast.Node) bool {
	switch n.Kind {
	case ast.KindStringKeyword, ast.KindNumberKeyword, ast.KindBooleanKeyword:
		return true
	case ast.KindTupleType:
		return !n.ForEachChild(func(item *ast.Node) bool { return !l.closedSlot(item, base, config) })
	case ast.KindTypeReference:
		name := simpleTypeName(n)
		if name == "" || config.TypeParameters()[0].Name().Text() == name {
			return false
		}
		for _, p := range base.TypeParameters() {
			if p.Name().Text() == name {
				return false
			}
		}
		d := l.named(n)
		if d == nil || !ast.IsTypeAliasDeclaration(d) && !ast.IsInterfaceDeclaration(d) {
			return false
		}
		for _, p := range d.TypeParameters() {
			if p.AsTypeParameterDeclaration().DefaultType == nil {
				return false
			}
		}
		return true
	}
	return false
}
