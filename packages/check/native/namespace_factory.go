package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
)

// For ns[k as keyof typeof ns], inspect all possible values. A call
// signature remains callable even if its parameter types vary by export.
func (l classLinks) callableNamespace(src *ast.SourceFile) bool {
	if src == nil || src.Symbol == nil || len(src.Symbol.Exports) == 0 || len(src.Symbol.Exports) > 128 {
		return false
	}
	for key, sym := range src.Symbol.Exports {
		if sym.Flags&ast.SymbolFlagsValue == 0 || len(sym.Declarations) != 1 || !validBinding(key) {
			return false
		}
		d := sym.Declarations[0]
		if !ast.IsVariableDeclaration(d) || d.Initializer() == nil || !ast.IsArrowFunction(d.Initializer()) || d.Parent.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst {
			return false
		}
		// Assignments after the declaration may mask Function members.
		if fn := d.Initializer().Symbol(); fn == nil || len(fn.Exports) != 0 || len(sym.Exports) != 0 {
			return false
		}
		if d.Type() == nil {
			continue
		}
		if !ast.IsTypeReferenceNode(d.Type()) {
			return false
		}
		decl := l.named(d.Type())
		if decl == nil || !ast.IsTypeAliasDeclaration(decl) || decl.Type().Kind != ast.KindTypeLiteral {
			return false
		}
		callable := false
		for _, member := range decl.Type().Members() {
			if ast.IsCallSignatureDeclaration(member) {
				callable = true
			} else if !ast.IsPropertySignatureDeclaration(member) || !ast.IsIdentifier(member.Name()) || functionMemberName(member.Name().Text()) {
				return false
			}
		}
		if !callable {
			return false
		}
	}
	return true
}

func namespaceLookup(n *ast.Node, ns, tag string) bool {
	if !ast.IsElementAccessExpression(n) || !hasName(n.Expression(), ns) || n.AsElementAccessExpression().QuestionDotToken != nil {
		return false
	}
	k := n.AsElementAccessExpression().ArgumentExpression
	if !ast.IsAsExpression(k) || !hasName(k.Expression(), tag) || k.Type().Kind != ast.KindTypeOperator {
		return false
	}
	op := k.Type().AsTypeOperatorNode()
	q := op.Type
	return op.Operator == ast.KindKeyOfKeyword && q.Kind == ast.KindTypeQuery && q.TypeArgumentList() == nil && hasName(q.AsTypeQueryNode().ExprName, ns)
}

func namespaceGuard(n *ast.Node, ns, tag string) bool {
	if !ast.IsIfStatement(n) {
		return false
	}
	g := n.AsIfStatement()
	if g.ElseStatement != nil || !ast.IsBlock(g.ThenStatement) || !ast.IsBinaryExpression(g.Expression) {
		return false
	}
	test := g.Expression.AsBinaryExpression()
	if test.OperatorToken.Kind != ast.KindAmpersandAmpersandToken || !ast.IsBinaryExpression(test.Left) || !namespaceLookup(test.Right, ns, tag) {
		return false
	}
	cmp := test.Left.AsBinaryExpression()
	if cmp.OperatorToken.Kind != ast.KindEqualsEqualsEqualsToken || cmp.Left.Kind != ast.KindTypeOfExpression || !hasName(cmp.Left.Expression(), tag) || !ast.IsStringLiteral(cmp.Right) || cmp.Right.Text() != "string" {
		return false
	}
	stmts := g.ThenStatement.AsBlock().Statements.Nodes
	if len(stmts) != 1 {
		return false
	}
	op := classWrite(stmts[0])
	return op != nil && hasName(op.Left, tag) && namespaceLookup(op.Right, ns, tag)
}

func namespaceFactory(l classLinks, names standardNames) bool {
	f := l.home
	nodes := f.Statements.Nodes
	if len(nodes) < 4 || len(nodes) > 24 || !ast.IsVariableStatement(nodes[len(nodes)-1]) || !ast.IsVariableStatement(nodes[len(nodes)-2]) || !names.function || !names.exclude || names.globals == nil || !strings.Contains(f.Text(), "keyof") || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.CommentDirectives) != 0 || len(f.DiagnosticDirectives()) != 0 || l.program.Options().NoPropertyAccessFromIndexSignature.IsTrue() || l.program.Options().NoUncheckedIndexedAccess.IsTrue() || l.program.Options().ExactOptionalPropertyTypes.IsTrue() {
		return false
	}
	for _, k := range []string{"Function", "Record", "undefined", "Object"} {
		if f.Locals[k] != nil || !names.globals.unmodified(k) {
			return false
		}
	}
	scope := exportScope{program: l.program, file: f, augmented: l.augmented, locals: map[string]publicBinding{}, exports: map[string]bool{}}
	l.used = map[string]bool{}
	ns := ""
	var target *ast.SourceFile
	for _, n := range nodes[:len(nodes)-2] {
		if n.Modifiers() != nil {
			return false
		}
		if ast.IsExportDeclaration(n) {
			e := n.AsExportDeclaration()
			if e.ModuleSpecifier == nil || e.ExportClause == nil || !scope.addExport(e) {
				return false
			}
			continue
		}
		if !ast.IsImportDeclaration(n) || !scope.addImport(n.AsImportDeclaration()) {
			return false
		}
		imp := n.AsImportDeclaration()
		binding := imp.ImportClause.AsImportClause().NamedBindings
		if ast.IsNamespaceImport(binding) {
			if ns != "" {
				return false
			}
			ns = binding.Name().Text()
			target = scope.target(imp.ModuleSpecifier, false)
			l.used[ns] = true
		}
	}
	if ns == "" {
		return false
	}
	var functions [2]*ast.Node
	for i, n := range nodes[len(nodes)-2:] {
		if !onlyModifier(n, ast.KindExportKeyword) {
			return false
		}
		d := dictionaryConst(n.AsVariableStatement().DeclarationList)
		fn := forwardArrow(d)
		if fn == nil || !scope.publish(d.Name().Text()) || simpleTypeName(fn.Type()) == "" {
			return false
		}
		if _, ok := scope.locals[d.Name().Text()]; ok {
			return false
		}
		arrow := fn.AsArrowFunction().EqualsGreaterThanToken
		if arrow == nil || strings.ContainsAny(f.Text()[arrow.Pos():arrow.End()], "\r\n\u2028\u2029") {
			return false
		}
		seen := map[string]bool{}
		for _, a := range fn.Parameters() {
			if !chainParam(a) || a.Initializer() != nil {
				return false
			}
			key := a.Name().Text()
			if seen[key] || f.Locals[key] != nil || key == "undefined" {
				return false
			}
			seen[key] = true
		}
		functions[i] = fn
	}
	fn, wrap := functions[0], functions[1]
	if len(fn.Parameters()) != 3 || len(wrap.Parameters()) != 1 || simpleTypeName(fn.Type()) != simpleTypeName(wrap.Type()) || !ast.IsBlock(fn.Body()) {
		return false
	}
	x, y, z := fn.Parameters()[0], fn.Parameters()[1], fn.Parameters()[2]
	if x.QuestionToken() != nil || y.QuestionToken() != nil || z.QuestionToken() == nil || !tagUnion(x.Type()) || simpleTypeName(y.Type()) == "" || z.Type().Kind != ast.KindStringKeyword {
		return false
	}
	props := l.named(y.Type())
	if props == nil || !ast.IsTypeAliasDeclaration(props) || props.TypeParameterList() != nil || ast.GetSourceFileOfNode(props).Locals["Record"] != nil {
		return false
	}
	anyValue := recordValue(props.Type())
	input := wrap.Parameters()[0]
	value := recordValue(input.Type())
	if anyValue == nil || anyValue.Kind != ast.KindAnyKeyword || input.QuestionToken() != nil || value == nil || value.Kind != ast.KindUnknownKeyword {
		return false
	}
	call := wrap.Body()
	if !plainViewCall(call, 3) || !hasName(call.Expression(), fn.Parent.Name().Text()) || !ast.IsStringLiteral(call.Arguments()[0]) || !hasName(call.Arguments()[1], input.Name().Text()) || !hasName(call.Arguments()[2], "undefined") {
		return false
	}
	body := fn.Body().AsBlock().Statements.Nodes
	if len(body) != 2 || !namespaceGuard(body[0], ns, x.Name().Text()) || !ast.IsReturnStatement(body[1]) || body[1].Expression() == nil {
		return false
	}
	result := body[1].Expression()
	if !ast.IsAsExpression(result) || simpleTypeName(result.Type()) != simpleTypeName(fn.Type()) || !ast.IsObjectLiteralExpression(result.Expression()) || !l.matchesObject(result.Expression(), l.named(fn.Type()), props, x.Name().Text(), y.Name().Text(), z.Name().Text()) {
		return false
	}
	for k := range scope.locals {
		if !l.used[k] {
			return false
		}
	}
	return l.callableNamespace(target)
}

// Structural overlap is witnessed by the target's public fields. Require
// each source property to match, including optionality of the key.
func (l classLinks) matchesObject(obj, cls, props *ast.Node, tag, bag, key string) bool {
	if cls == nil || !ast.IsClassDeclaration(cls) || cls.TypeParameterList() != nil || len(obj.Properties()) == 0 {
		return false
	}
	seen := map[string]bool{}
	for _, p := range obj.Properties() {
		v := recordProperty(p)
		if v == nil || !ast.IsIdentifier(p.Name()) || seen[p.Name().Text()] || objectMemberName(p.Name().Text()) {
			return false
		}
		seen[p.Name().Text()] = true
		ok := false
		for _, m := range cls.Members() {
			if (!ast.IsPropertyDeclaration(m) && !ast.IsGetAccessorDeclaration(m)) || m.Modifiers() != nil || m.Type() == nil || !hasName(m.Name(), p.Name().Text()) {
				continue
			}
			switch {
			case hasName(v, tag):
				ok = tagUnion(m.Type()) && m.QuestionToken() == nil
			case hasName(v, bag):
				ok = simpleTypeName(m.Type()) != "" && l.named(m.Type()) == props && m.QuestionToken() == nil
			case hasName(v, key):
				ok = ast.IsPropertyDeclaration(m) && m.Type().Kind == ast.KindStringKeyword && m.QuestionToken() != nil
			case memberOf(v, ast.KindIdentifier) && hasName(v.Expression(), bag):
				ok = m.Type().Kind == ast.KindAnyKeyword
			}
			break
		}
		if !ok {
			return false
		}
	}
	return seen[tag] && seen[bag] && seen[key]
}

// A call signature alone does not establish assignability to Function
// when an explicit member masks a property supplied by the library.
func functionMemberName(key string) bool {
	switch key {
	case "prototype", "apply", "bind", "call", "arguments", "caller", "name", "length":
		return true
	}
	return objectMemberName(key)
}
