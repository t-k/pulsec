package main

import "github.com/microsoft/typescript-go/internal/ast"

// Keep the recursive edge symbolic. A list is a member of the union, but
// a value of the union can only be indexed after narrowing to a list.
const localTree = localLeaf | localList

func (p localProgram) recursiveArray(key string) bool {
	d := p.links.resolve(p.file, key, false)
	if d == nil || !ast.IsTypeAliasDeclaration(d) || d.TypeParameterList() != nil || d.Type().Kind != ast.KindUnionType {
		return false
	}
	file := ast.GetSourceFileOfNode(d)
	found := false
	for _, part := range d.Type().AsUnionTypeNode().Types.Nodes {
		if part.Kind == ast.KindArrayType && simpleTypeName(part.AsArrayTypeNode().ElementType) == d.Name().Text() {
			found = true
		} else if !p.nonArray(file, part, 0) {
			return false
		}
	}
	return found
}

// Reject extra array alternatives such as boolean[]: isArray would retain
// these too, and their elements need not satisfy the recursive union.
func (p localProgram) nonArray(file *ast.SourceFile, n *ast.Node, depth int) bool {
	if depth > 6 {
		return false
	}
	switch n.Kind {
	case ast.KindStringKeyword, ast.KindNumberKeyword, ast.KindBooleanKeyword, ast.KindUndefinedKeyword, ast.KindLiteralType:
		return true
	case ast.KindTypeLiteral:
		for _, m := range n.Members() {
			if m.Kind == ast.KindIndexSignature || m.Name() == nil || hasName(m.Name(), "length") {
				return false
			}
		}
		return true
	case ast.KindTypeReference:
		id := n.AsTypeReferenceNode().TypeName
		if !ast.IsIdentifier(id) {
			return false
		}
		sym := file.Locals[id.Text()]
		if sym == nil {
			return id.Text() == "Promise" && p.globals.unmodified("Promise")
		}
		if len(sym.Declarations) != 1 {
			return false
		}
		d := sym.Declarations[0]
		if ast.IsClassDeclaration(d) {
			if len(ast.GetExtendsHeritageClauseElements(d)) != 0 {
				return false
			}
			for _, m := range d.Members() {
				if m.Kind == ast.KindIndexSignature || m.Name() != nil && hasName(m.Name(), "length") {
					return false
				}
			}
			return true
		}
		return ast.IsTypeAliasDeclaration(d) && p.nonArray(file, d.Type(), depth+1)
	}
	return false
}

func (p localProgram) annotation(n *ast.Node) localType {
	if p.tree != "" && n != nil {
		if simpleTypeName(n) == p.tree {
			p.links.used[p.tree] = true
			return localTree
		}
		if n.Kind == ast.KindArrayType && simpleTypeName(n.AsArrayTypeNode().ElementType) == p.tree {
			p.links.used[p.tree] = true
			return localList
		}
		if n.Kind == ast.KindVoidKeyword {
			return localVoid
		}
	}
	return localAnnotation(n)
}

func (p localProgram) visitor(n *ast.Node) localType {
	if !ast.IsFunctionTypeNode(n) || n.TypeParameterList() != nil || len(n.Parameters()) != 2 {
		return 0
	}
	a, i := n.Parameters()[0], n.Parameters()[1]
	if !plainParameter(a) || !plainParameter(i) || a.Initializer() != nil || i.Initializer() != nil || a.Name().Text() == i.Name().Text() || !validBinding(a.Name().Text()) || !validBinding(i.Name().Text()) || p.annotation(a.Type()) != localTree || p.annotation(i.Type()) != localNumber {
		return 0
	}
	switch p.annotation(n.Type()) {
	case localTree:
		return localMapper
	case localVoid:
		return localVisitor
	}
	return 0
}

// Object members are checked in the lexical scope of the initializer.
// Property names do not introduce bindings for other members.
func (p localProgram) functionRecord(n *ast.Node) bool {
	seen := map[string]bool{}
	for _, m := range n.Properties() {
		if (!ast.IsPropertyAssignment(m) && !ast.IsShorthandPropertyAssignment(m)) || m.Name() == nil || !ast.IsIdentifier(m.Name()) || seen[m.Name().Text()] {
			return false
		}
		key := m.Name().Text()
		seen[key] = true
		if ast.IsShorthandPropertyAssignment(m) {
			s := m.AsShorthandPropertyAssignment()
			if s.Type != nil || s.PostfixToken != nil || s.EqualsToken != nil || s.ObjectAssignmentInitializer != nil || p.functions[key].node == nil {
				return false
			}
			continue
		}
		if m.AsPropertyAssignment().Type != nil || m.AsPropertyAssignment().PostfixToken != nil {
			return false
		}
		fn := m.Initializer()
		if fn == nil || !ast.IsArrowFunction(fn) || fn.Modifiers() != nil || fn.TypeParameterList() != nil || len(fn.Parameters()) < 1 || len(fn.Parameters()) > 2 {
			return false
		}
		b := localBlock{program: p, vars: map[string]*localBinding{}, result: p.annotation(fn.Type())}
		if b.result == 0 {
			return false
		}
		for i, a := range fn.Parameters() {
			if !plainParameter(a) || a.Initializer() != nil {
				return false
			}
			kind := p.annotation(a.Type())
			if i == 1 {
				kind = p.visitor(a.Type())
			}
			if kind == 0 || kind == localVoid || !b.bind(a.Name(), &localBinding{kind: kind, wide: true}) {
				return false
			}
		}
		if body := fn.Body(); ast.IsBlock(body) {
			if !b.block(body, b.result != localVoid) {
				return false
			}
		} else if !b.expr(body, 0).fits(b.result) {
			return false
		}
		if !b.usedSince(nil) {
			return false
		}
	}
	return len(seen) > 0
}

func (b localBlock) normalize(c *ast.ConditionalExpression) bool {
	test := c.Condition
	if !ast.IsCallExpression(test) || test.TypeArgumentList() != nil || test.AsCallExpression().QuestionDotToken != nil || len(test.Arguments()) != 1 {
		return false
	}
	fn, arg := test.Expression(), test.Arguments()[0]
	if !memberOf(fn, ast.KindIdentifier) || !hasName(fn.Expression(), "Array") || !hasName(fn.Name(), "isArray") || b.vars["Array"] != nil || b.program.file.Locals["Array"] != nil || !b.program.globals.unmodified("ArrayConstructor") {
		return false
	}
	if !ast.IsIdentifier(arg) || !hasName(c.WhenTrue, arg.Text()) || !ast.IsArrayLiteralExpression(c.WhenFalse) || len(c.WhenFalse.Elements()) != 1 || !hasName(c.WhenFalse.Elements()[0], arg.Text()) {
		return false
	}
	return b.expr(arg, 0) == localTree
}
