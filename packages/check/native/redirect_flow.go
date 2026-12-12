package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/scanner"
	"strings"
)

type redirectFlow struct {
	*responseFlow
	narrowed bool
	url      string
}

func redirectModule(l classLinks, n standardNames) bool {
	f, g := l.home, n.globals
	ns := f.Statements.Nodes
	if len(ns) < 3 || len(ns) > 33 || len(ns)%2 != 1 || !ast.IsImportDeclaration(ns[0]) || !ast.IsTypeAliasDeclaration(ns[1]) || !ast.IsVariableStatement(ns[len(ns)-1]) || !n.exclude || g == nil || !g.string2022 || !strings.Contains(f.Text(), "URL") || !safeOptionText(f) || len(f.Diagnostics()) != 0 || len(f.CommentDirectives) != 0 || len(f.DiagnosticDirectives()) != 0 || l.program.Options().NoImplicitReturns.IsTrue() {
		return false
	}
	l.used = map[string]bool{}
	if !l.imports(ns[:1]) || len(l.used) != 1 || ns[0].AsImportDeclaration().ImportClause.AsImportClause().PhaseModifier != ast.KindTypeKeyword || !g.domInterface("Response") || !g.urlBinding() {
		return false
	}
	reserved := map[string]bool{}
	for _, key := range []string{"Object", "String", "Promise", "PromiseLike", "URL", "Response"} {
		if f.Locals[key] != nil || key != "Response" && key != "URL" && !g.unmodified(key) {
			return false
		}
		reserved[key] = true
	}
	for k := range l.used {
		reserved[k] = true
	}
	for pair := range len(ns) / 2 {
		i := 1 + pair*2
		opt, stmt := ns[i], ns[i+1]
		if !ast.IsTypeAliasDeclaration(opt) || opt.Modifiers() != nil || opt.TypeParameterList() != nil || !localIdentifier(opt.Name()) || opt.Type().Kind != ast.KindTypeLiteral || !ast.IsVariableStatement(stmt) || !onlyModifier(stmt, ast.KindExportKeyword) {
			return false
		}
		fn := forwardArrow(dictionaryConst(stmt.AsVariableStatement().DeclarationList))
		if fn == nil || len(fn.Parameters()) != 1 || !ast.IsBlock(fn.Body()) || len(fn.Body().Statements()) != 1 {
			return false
		}
		for _, id := range []*ast.Node{opt.Name(), fn.Parent.Name()} {
			if reserved[id.Text()] {
				return false
			}
			reserved[id.Text()] = true
		}
		tok := fn.AsArrowFunction().EqualsGreaterThanToken
		if tok == nil || strings.ContainsAny(f.Text()[tok.Pos():tok.End()], "\r\n\u2028\u2029") || !l.redirectHandler(opt, fn, g) {
			return false
		}
	}
	for _, used := range l.used {
		if !used {
			return false
		}
	}
	return true
}

// DOM supplies the constructor and the properties used here. Extra empty
// interface declarations do not replace any of those properties.
func (g *globalValues) urlBinding() bool {
	if g.dom["URL"] == nil || !g.unmodified("globalThis") {
		return false
	}
	for _, table := range g.extra {
		if sym := table["URL"]; sym != nil {
			for _, d := range sym.Declarations {
				if !g.preservesValue(d, "URL") && (!ast.IsInterfaceDeclaration(d) || len(d.Members()) != 0 || d.TypeParameterList() != nil) {
					return false
				}
			}
		}
	}
	return true
}

func (l classLinks) redirectHandler(opt, fn *ast.Node, g *globalValues) bool {
	p := fn.Parameters()[0]
	if !errorParameter(p) || p.QuestionToken() == nil || p.Initializer() != nil || simpleTypeName(p.Type()) != opt.Name().Text() {
		return false
	}
	ret := fn.Body().Statements()[0]
	if !ast.IsReturnStatement(ret) || ret.Expression() == nil || !ast.IsFunctionExpression(ret.Expression()) {
		return false
	}
	cb := ret.Expression()
	if !onlyModifier(cb, ast.KindAsyncKeyword) || cb.Type() != nil || cb.TypeParameterList() != nil || cb.AsFunctionExpression().AsteriskToken != nil || len(cb.Parameters()) != 2 || cb.Name() != nil && !hasName(cb.Name(), fn.Parent.Name().Text()) {
		return false
	}
	ctx := l.responseContext(fn.Type())
	if ctx == nil {
		return false
	}
	vars := map[string]localType{"URL": 0}
	for _, a := range cb.Parameters() {
		if !errorParameter(a) || a.Type() != nil || a.Initializer() != nil || a.QuestionToken() != nil {
			return false
		}
	}
	for _, a := range []*ast.Node{p, cb.Parameters()[0], cb.Parameters()[1]} {
		key := a.Name().Text()
		if _, found := vars[key]; found || l.home.Locals[key] != nil {
			return false
		}
		vars[key] = 0
	}
	fields := localFields{}
	for _, m := range opt.Type().Members() {
		if !errorProperty(m, true) || fields[m.Name().Text()] != 0 || objectMemberName(m.Name().Text()) {
			return false
		}
		t := m.Type()
		switch t.Kind {
		case ast.KindBooleanKeyword:
			fields[m.Name().Text()] = localBoolean
		case ast.KindFunctionType:
			if t.TypeParameterList() != nil || len(t.Parameters()) != 1 || !plainParameter(t.Parameters()[0]) || !localIdentifier(t.Parameters()[0].Name()) || t.Parameters()[0].Initializer() != nil || t.Parameters()[0].Type().Kind != ast.KindStringKeyword || t.Type().Kind != ast.KindBooleanKeyword {
				return false
			}
			fields[m.Name().Text()] = flowPredicate
		default:
			return false
		}
	}
	b := redirectFlow{responseFlow: &responseFlow{links: l, ctx: ctx, globals: g, fields: fields, options: p.Name().Text(), receiver: cb.Parameters()[0].Name().Text(), next: cb.Parameters()[1].Name().Text(), vars: vars, inside: true}}
	return b.block(cb.Body(), 0) && b.called && b.read && b.accessed
}

// Passing the flow by value confines option narrowing and local URL
// bindings to a branch. Reads of outer bindings are tracked separately.
func (b redirectFlow) block(n *ast.Node, depth int) bool {
	if depth > 12 || !ast.IsBlock(n) {
		return false
	}
	local := ""
	outer := b.used
	if outer == nil {
		outer = map[string]bool{}
	}
	b.used = outer
	for i, stmt := range n.Statements() {
		switch stmt.Kind {
		case ast.KindIfStatement:
			g := stmt.AsIfStatement()
			if g.ElseStatement != nil || !b.guard(g.Expression, 0) {
				return false
			}
			inner := b
			if b.option(g.Expression) == localBoolean {
				inner.narrowed = true
			}
			if !inner.block(g.ThenStatement, depth+1) {
				return false
			}
		case ast.KindVariableStatement:
			d := indexedConst(stmt)
			if d == nil || d.Type() != nil || d.Initializer() == nil || b.url != "" || b.links.home.Locals[d.Name().Text()] != nil {
				return false
			}
			if _, found := b.vars[d.Name().Text()]; found {
				return false
			}
			e := d.Initializer()
			if !ast.IsNewExpression(e) || e.TypeArgumentList() != nil || !hasName(e.Expression(), "URL") || len(e.Arguments()) != 1 || b.expr(e.Arguments()[0], 0) != localString {
				return false
			}
			local = d.Name().Text()
			b.url = local
			b.used[local] = false
		case ast.KindReturnStatement:
			if i != len(n.Statements())-1 || !b.redirect(stmt.Expression()) {
				return false
			}
		case ast.KindExpressionStatement:
			e := stmt.Expression()
			if ast.IsAwaitExpression(e) && plainViewCall(e.Expression(), 0) && hasName(e.Expression().Expression(), b.next) {
				b.called = true
				continue
			}
			if !ast.IsBinaryExpression(e) {
				return false
			}
			op := e.AsBinaryExpression()
			if b.path(op.Left) {
				if (op.OperatorToken.Kind != ast.KindEqualsToken && op.OperatorToken.Kind != ast.KindPlusEqualsToken) || b.expr(op.Right, 0) != localString {
					return false
				}
			} else if op.OperatorToken.Kind != ast.KindEqualsToken || !b.writable(op.Left) || !b.redirect(op.Right) {
				return false
			}
		default:
			return false
		}
	}
	if local != "" {
		read := b.used[local]
		delete(b.used, local)
		return read
	}
	return true
}

// An option's documentation can contain regex examples. Skip only the
// leading trivia of type members, keeping all token and directive checks.
func safeOptionText(f *ast.SourceFile) bool {
	text := f.Text()
	if safeModuleText(text) {
		return true
	}
	if len(text) > 1<<16 || strings.Contains(text, "///") || strings.Contains(text, "@jsx") || strings.Contains(text, "@ts-") || strings.ContainsAny(text, "\u2028\u2029") {
		return false
	}
	start := 0
	for _, n := range f.Statements.Nodes {
		if !ast.IsTypeAliasDeclaration(n) || n.Type().Kind != ast.KindTypeLiteral {
			continue
		}
		for _, m := range n.Type().Members() {
			if m.Pos() < start || hasEscapeOrSeparator(text[start:m.Pos()]) {
				return false
			}
			start = scanner.SkipTrivia(text, m.Pos())
		}
	}
	return !hasEscapeOrSeparator(text[start:])
}
