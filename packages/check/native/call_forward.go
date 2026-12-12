package main

import "github.com/microsoft/typescript-go/internal/ast"

// A direct forwarding call needs no inference if the parameter types and
// optionality agree at both ends. Compare names in their own source files.
func callForward(l classLinks, names standardNames) bool {
	f := l.home
	nodes := f.Statements.Nodes
	if len(nodes) < 2 || len(nodes) > 32 || !ast.IsVariableStatement(nodes[len(nodes)-1]) || !onlyModifier(nodes[len(nodes)-1], ast.KindExportKeyword) || !names.exclude || names.globals == nil || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 {
		return false
	}
	d := dictionaryConst(nodes[len(nodes)-1].AsVariableStatement().DeclarationList)
	fn := forwardArrow(d)
	if fn == nil || !ast.IsBlock(fn.Body()) || len(fn.Parameters()) == 0 || !safeModuleText(f.Text()) {
		return false
	}
	body := fn.Body().AsBlock().Statements.Nodes
	if len(body) == 0 || !ast.IsReturnStatement(body[len(body)-1]) {
		return false
	}
	call := body[len(body)-1].Expression()
	if !plainViewCall(call, len(fn.Parameters())) || !ast.IsIdentifier(call.Expression()) {
		return false
	}
	l.used = map[string]bool{}
	if !l.imports(nodes[:len(nodes)-1]) {
		return false
	}
	if _, dup := l.used[d.Name().Text()]; dup {
		return false
	}
	target := forwardArrow(l.resolve(f, call.Expression().Text(), true))
	if target == nil {
		return false
	}
	s := forwardScope{classLinks: l, globals: names.globals}
	if !s.signature(fn, target, 0) {
		return false
	}
	for i, p := range fn.Parameters() {
		if _, shadow := l.used[p.Name().Text()]; shadow || !hasName(call.Arguments()[i], p.Name().Text()) {
			return false
		}
	}
	if len(body) > 1 && !s.effects(fn.Parameters()[0], body[:len(body)-1]) {
		return false
	}
	for _, used := range l.used {
		if !used {
			return false
		}
	}
	return true
}

func forwardArrow(d *ast.Node) *ast.Node {
	if d == nil || !ast.IsVariableDeclaration(d) || dictionaryConst(d.Parent) != d || d.Type() != nil || d.Initializer() == nil || !ast.IsArrowFunction(d.Initializer()) {
		return nil
	}
	fn := d.Initializer()
	if fn.Modifiers() != nil || fn.TypeParameterList() != nil || fn.Type() == nil {
		return nil
	}
	return fn
}

type forwardScope struct {
	classLinks
	globals *globalValues
}

func (s forwardScope) signature(a, b *ast.Node, depth int) bool {
	if a.TypeParameterList() != nil || b.TypeParameterList() != nil || len(a.Parameters()) != len(b.Parameters()) || !s.same(a.Type(), b.Type(), depth+1) {
		return false
	}
	optional := false
	names := map[string]bool{}
	for i, p := range a.Parameters() {
		q := b.Parameters()[i]
		for _, v := range []*ast.Node{p, q} {
			if v.Modifiers() != nil || !localIdentifier(v.Name()) || v.AsParameterDeclaration().DotDotDotToken != nil || v.Initializer() != nil {
				return false
			}
		}
		name := p.Name().Text()
		if names[name] || (p.QuestionToken() != nil) != (q.QuestionToken() != nil) || optional && p.QuestionToken() == nil || !s.same(p.Type(), q.Type(), depth+1) {
			return false
		}
		optional = p.QuestionToken() != nil
		names[name] = true
	}
	return true
}

func (s forwardScope) same(a, b *ast.Node, depth int) bool {
	if a == nil || b == nil || a.Kind != b.Kind || depth > 12 {
		return false
	}
	switch a.Kind {
	case ast.KindVoidKeyword, ast.KindStringKeyword, ast.KindBooleanKeyword, ast.KindNumberKeyword:
		return true
	case ast.KindFunctionType:
		return s.signature(a, b, depth)
	case ast.KindUnionType:
		left, right := alternatives(a), alternatives(b)
		if len(left) != len(right) {
			return false
		}
		for i, v := range left {
			if !s.same(v, right[i], depth+1) {
				return false
			}
		}
		return true
	case ast.KindTypeReference:
		x, y := a.AsTypeReferenceNode().TypeName, b.AsTypeReferenceNode().TypeName
		if !ast.IsIdentifier(x) || !ast.IsIdentifier(y) {
			return false
		}
		if x.Text() == y.Text() && ast.GetSourceFileOfNode(a).Locals[x.Text()] == nil && ast.GetSourceFileOfNode(b).Locals[y.Text()] == nil {
			switch x.Text() {
			case "Response":
				return simpleTypeName(a) != "" && simpleTypeName(b) != "" && s.globals.domInterface("Response")
			case "Error":
				return simpleTypeName(a) != "" && simpleTypeName(b) != "" && s.globals.emptyErrorBase()
			case "Promise":
				return len(a.TypeArguments()) == 1 && len(b.TypeArguments()) == 1 && !a.TypeArgumentList().HasTrailingComma() && !b.TypeArgumentList().HasTrailingComma() && s.globals.unmodified("Promise") && s.globals.iterable && s.same(a.TypeArguments()[0], b.TypeArguments()[0], depth+1)
			}
		}
		if simpleTypeName(a) == "" || simpleTypeName(b) == "" {
			return false
		}
		d := s.named(a)
		return d != nil && ast.IsClassDeclaration(d) && defaultedType(d) && d == s.named(b)
	}
	return false
}

func (s forwardScope) effects(receiver *ast.Node, stmts []*ast.Node) bool {
	if receiver.QuestionToken() != nil || simpleTypeName(receiver.Type()) == "" {
		return false
	}
	ctx := s.named(receiver.Type())
	if ctx == nil || !ast.IsClassDeclaration(ctx) {
		return false
	}
	var method string
	for _, stmt := range stmts {
		if !ast.IsExpressionStatement(stmt) {
			return false
		}
		call := stmt.Expression()
		if !plainViewCall(call, 2) || !memberOf(call.Expression(), ast.KindIdentifier) || !hasName(call.Expression().Expression(), receiver.Name().Text()) {
			return false
		}
		key := call.Expression().Name().Text()
		if method == "" {
			if !s.stringGetter(ctx, key) {
				return false
			}
			method = key
		}
		if method != key {
			return false
		}
		for _, arg := range call.Arguments() {
			if ast.IsStringLiteral(arg) {
				continue
			}
			if !ast.IsIdentifier(arg) {
				return false
			}
			d := s.resolve(s.home, arg.Text(), true)
			if d == nil || !ast.IsVariableDeclaration(d) || dictionaryConst(d.Parent) != d || d.Type() != nil || d.Initializer() == nil || !ast.IsStringLiteral(d.Initializer()) {
				return false
			}
		}
	}
	return true
}

// One applicable non-generic overload is sufficient for a discarded
// result. All trailing parameters must permit omission.
func (s forwardScope) stringGetter(ctx *ast.Node, key string) bool {
	for _, m := range ctx.Members() {
		if m.Kind != ast.KindGetAccessor || !hasName(m.Name(), key) || m.Modifiers() != nil || simpleTypeName(m.Type()) == "" {
			continue
		}
		for _, p := range ctx.TypeParameters() {
			if hasName(p.Name(), simpleTypeName(m.Type())) {
				return false
			}
		}
		d := s.named(m.Type())
		if d == nil || !ast.IsInterfaceDeclaration(d) || d.TypeParameterList() != nil {
			return false
		}
	next:
		for _, sig := range d.Members() {
			if sig.Kind != ast.KindCallSignature || sig.TypeParameterList() != nil || len(sig.Parameters()) < 2 {
				continue
			}
			for i, p := range sig.Parameters() {
				if !localIdentifier(p.Name()) || p.Type() == nil || p.AsParameterDeclaration().DotDotDotToken != nil || p.Initializer() != nil || i < 2 && p.Type().Kind != ast.KindStringKeyword || i >= 2 && p.QuestionToken() == nil {
					continue next
				}
			}
			return true
		}
	}
	return false
}
