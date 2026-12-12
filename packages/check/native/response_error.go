package main

import "github.com/microsoft/typescript-go/internal/ast"

// The optional response is narrowed in the first branch. Its stream and
// headers can be forwarded together, while the fallback uses Error.message.
type responseSchema struct {
	classLinks
	original, detail, cause, status, options string
}

func responseError(l classLinks, names standardNames) bool {
	f, g := l.home, names.globals
	ns := f.Statements.Nodes
	if len(ns) != 3 || !ast.IsImportDeclaration(ns[0]) || !ast.IsTypeAliasDeclaration(ns[1]) || !ast.IsClassDeclaration(ns[2]) || !names.exclude || g == nil || !g.errorOptions || !g.emptyErrorBase() || !g.unmodified("ErrorOptions") || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 {
		return false
	}
	for _, key := range []string{"Response", "Headers", "ResponseInit"} {
		if !g.domInterface(key) {
			return false
		}
	}
	for _, key := range []string{"Body", "BodyInit", "HeadersInit"} {
		if !g.unmodified(key) {
			return false
		}
	}
	if f.Locals["Response"] != nil || f.Locals["Error"] != nil {
		return false
	}
	l.used = map[string]bool{}
	if !l.imports(ns[:1]) || len(l.used) != 1 {
		return false
	}
	o, d := ns[1], ns[2]
	if o.Modifiers() != nil || o.TypeParameterList() != nil || !publicName(o.Name().Text()) || o.Type().Kind != ast.KindTypeLiteral || len(o.Type().Members()) != 3 || d.Name() == nil || !publicName(d.Name().Text()) || d.Name().Text() == o.Name().Text() || !onlyModifier(d, ast.KindExportKeyword) || d.TypeParameterList() != nil || len(d.Members()) != 4 {
		return false
	}
	bases := ast.GetExtendsHeritageClauseElements(d)
	if len(bases) != 1 || len(d.AsClassDeclaration().HeritageClauses.Nodes) != 1 || !ast.IsExpressionWithTypeArguments(bases[0]) || !hasName(bases[0].Expression(), "Error") || bases[0].TypeArgumentList() != nil {
		return false
	}
	s := responseSchema{classLinks: l, options: o.Name().Text()}
	seen := map[string]bool{}
	for _, m := range o.Type().Members() {
		if !errorProperty(m, true) || seen[m.Name().Text()] {
			return false
		}
		key := m.Name().Text()
		seen[key] = true
		switch {
		case simpleTypeName(m.Type()) == "Response":
			s.original = key
		case m.Type().Kind == ast.KindStringKeyword:
			s.detail = key
		case m.Type().Kind == ast.KindUnknownKeyword:
			s.cause = key
		default:
			return false
		}
	}
	if s.original == "" || s.detail == "" || s.cause == "" {
		return false
	}
	ms := d.Members()
	for _, m := range ms[:2] {
		if !ast.IsPropertyDeclaration(m) || !onlyModifier(m, ast.KindReadonlyKeyword) || !ast.IsIdentifier(m.Name()) || m.Initializer() != nil {
			return false
		}
	}
	if !hasName(ms[0].Name(), s.original) || ms[0].QuestionToken() == nil || simpleTypeName(ms[0].Type()) != "Response" || ms[1].PostfixToken() != nil {
		return false
	}
	s.status = ms[1].Name().Text()
	code := simpleTypeName(ms[1].Type())
	if code == "" || code == s.options || code == d.Name().Text() || !delegateMethod(ms[3]) || !ast.IsIdentifier(ms[3].Name()) {
		return false
	}
	for _, key := range []string{s.original, s.status, ms[3].Name().Text()} {
		switch key {
		case "name", "message", "stack", "cause", "constructor", "toString", "valueOf", "hasOwnProperty", "isPrototypeOf", "toLocaleString", "propertyIsEnumerable", "__proto__":
			return false
		}
	}
	return s.original != s.status && ms[3].Name().Text() != s.status && ms[3].Name().Text() != s.original && s.constructor(ms[2], code) && s.method(ms[3])
}

func responseRead(n *ast.Node, receiver, field string) bool {
	return n != nil && ast.IsPropertyAccessExpression(n) && n.AsPropertyAccessExpression().QuestionDotToken != nil && hasName(n.Expression(), receiver) && hasName(n.Name(), field)
}

func (s responseSchema) constructor(c *ast.Node, code string) bool {
	if !plainConstructor(c) || len(c.Parameters()) != 2 {
		return false
	}
	a, b := c.Parameters()[0], c.Parameters()[1]
	if !plainParameter(a) || simpleTypeName(a.Type()) != code || !validBinding(a.Name().Text()) || !errorParameter(b) || b.QuestionToken() == nil || b.Initializer() != nil || simpleTypeName(b.Type()) != s.options || a.Name().Text() == b.Name().Text() {
		return false
	}
	val, ok := decimalInteger(a.Initializer())
	union := numberUnion{s.classLinks, val, map[*ast.Node]numberMembership{}}
	if !ok || union.alias(s.named(a.Type()), 0) != presentNumber {
		return false
	}
	body := c.Body().AsBlock().Statements.Nodes
	if len(body) != 3 || !ast.IsExpressionStatement(body[0]) || !plainViewCall(body[0].Expression(), 2) || body[0].Expression().Expression().Kind != ast.KindSuperKeyword {
		return false
	}
	args := body[0].Expression().Arguments()
	opts := b.Name().Text()
	if !responseRead(args[0], opts, s.detail) || !ast.IsObjectLiteralExpression(args[1]) || len(args[1].Properties()) != 1 || !responseRead(propertyValue(args[1].Properties()[0], "cause"), opts, s.cause) {
		return false
	}
	status := errorAssign(body[2], s.status)
	return responseRead(errorAssign(body[1], s.original), opts, s.original) && status != nil && hasName(status, a.Name().Text())
}

func (s responseSchema) method(m *ast.Node) bool {
	if len(m.Parameters()) != 0 || simpleTypeName(m.Type()) != "Response" {
		return false
	}
	body := m.Body().AsBlock().Statements.Nodes
	if len(body) != 2 || !ast.IsIfStatement(body[0]) || !ast.IsReturnStatement(body[1]) || !s.construct(body[1].Expression(), false) {
		return false
	}
	guard := body[0].AsIfStatement()
	if !errorThis(guard.Expression, s.original) || guard.ElseStatement != nil || !ast.IsBlock(guard.ThenStatement) {
		return false
	}
	stmts := guard.ThenStatement.AsBlock().Statements.Nodes
	if len(stmts) != 2 || !ast.IsVariableStatement(stmts[0]) || stmts[0].Modifiers() != nil || !ast.IsReturnStatement(stmts[1]) || stmts[1].Expression() == nil {
		return false
	}
	d := dictionaryConst(stmts[0].AsVariableStatement().DeclarationList)
	return d != nil && d.Type() == nil && d.Name().Text() != "Response" && hasName(stmts[1].Expression(), d.Name().Text()) && s.construct(d.Initializer(), true)
}

func (s responseSchema) construct(n *ast.Node, forward bool) bool {
	if n == nil || !ast.IsNewExpression(n) || !hasName(n.Expression(), "Response") || n.TypeArgumentList() != nil || n.ArgumentList() == nil || len(n.Arguments()) != 2 || !ast.IsObjectLiteralExpression(n.Arguments()[1]) {
		return false
	}
	body, fields := n.Arguments()[0], n.Arguments()[1].Properties()
	if len(fields) == 0 || !errorThis(propertyValue(fields[0], "status"), s.status) {
		return false
	}
	if !forward {
		return len(fields) == 1 && errorThis(body, "message")
	}
	if len(fields) != 2 || !errorAccess(body, "body") || !errorThis(body.Expression(), s.original) {
		return false
	}
	h := propertyValue(fields[1], "headers")
	return errorAccess(h, "headers") && errorThis(h.Expression(), s.original)
}
