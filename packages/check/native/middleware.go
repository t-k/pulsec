package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
	"strings"
)

// Resolve the contextual signature before checking a returned async closure.
// Only defaults are instantiated. The result union must admit Promise<void>
// independently of the values chosen for the other type parameters.
func (l classLinks) callbackContext(ref *ast.Node) *ast.Node {
	if simpleTypeName(ref) == "" {
		return nil
	}
	alias := l.named(ref)
	if alias == nil || !ast.IsTypeAliasDeclaration(alias) {
		return nil
	}
	for _, p := range alias.TypeParameters() {
		if p.AsTypeParameterDeclaration().DefaultType == nil || hasName(p.Name(), "Promise") {
			return nil
		}
	}
	sig := alias.Type()
	if !ast.IsFunctionTypeNode(sig) || sig.TypeParameterList() != nil || len(sig.Parameters()) != 2 || !promiseAllowsVoid(sig.Type()) {
		return nil
	}
	args := sig.Parameters()
	for _, a := range args {
		if !plainParameter(a) || a.Initializer() != nil || hasName(a.Name(), "this") {
			return nil
		}
		for _, p := range alias.TypeParameters() {
			if ast.IsTypeReferenceNode(a.Type()) && hasName(a.Type().AsTypeReferenceNode().TypeName, p.Name().Text()) {
				return nil
			}
		}
	}
	if simpleTypeName(args[1].Type()) == "" {
		return nil
	}
	cont := l.named(args[1].Type())
	if cont == nil || !ast.IsTypeAliasDeclaration(cont) || cont.TypeParameterList() != nil {
		return nil
	}
	fn := cont.Type()
	if !ast.IsFunctionTypeNode(fn) || fn.TypeParameterList() != nil || len(fn.Parameters()) != 0 || !promiseAllowsVoid(fn.Type()) || fn.Type().TypeArguments()[0].Kind != ast.KindVoidKeyword {
		return nil
	}
	ctx := l.named(args[0].Type())
	if ctx == nil || !ast.IsClassDeclaration(ctx) || len(ctx.TypeParameters()) != len(args[0].Type().TypeArguments()) {
		return nil
	}
	return ctx
}

func promiseAllowsVoid(n *ast.Node) bool {
	if n == nil || !ast.IsTypeReferenceNode(n) || !hasName(n.AsTypeReferenceNode().TypeName, "Promise") || len(n.TypeArguments()) != 1 || ast.GetSourceFileOfNode(n).Locals["Promise"] != nil {
		return false
	}
	arg := n.TypeArguments()[0]
	if arg.Kind == ast.KindUnionType {
		for _, t := range arg.AsUnionTypeNode().Types.Nodes {
			if t.Kind == ast.KindVoidKeyword {
				return true
			}
		}
	}
	return arg.Kind == ast.KindVoidKeyword
}

// A merged interface may inherit an empty type in DOM environments.
// Prove the selected branch using the values in the bundled library.
func (g globalValues) domInterface(name string) bool {
	if g.dom[name] == nil || !g.unmodified("globalThis") {
		return false
	}
	for _, table := range g.extra {
		sym := table[name]
		if sym == nil {
			continue
		}
		for _, d := range sym.Declarations {
			if g.preservesValue(d, name) {
				continue
			}
			if !ast.IsInterfaceDeclaration(d) || len(d.Members()) != 0 || (len(d.TypeParameters()) != 0 && ((name != "ReadableStream" && name != "ReadableStreamDefaultReader") || len(d.TypeParameters()) != 1)) {
				return false
			}
			for _, base := range ast.GetExtendsHeritageClauseElements(d) {
				f := ast.GetSourceFileOfNode(d)
				if !ast.IsTypeReferenceNode(base) || !ast.IsIdentifier(base.AsTypeReferenceNode().TypeName) || len(base.TypeArguments()) != len(d.TypeParameters()) {
					return false
				}
				local := f.Locals[base.AsTypeReferenceNode().TypeName.Text()]
				if local == nil || len(local.Declarations) != 1 || f.Locals["globalThis"] != nil {
					return false
				}
				a := local.Declarations[0]
				if !ast.IsTypeAliasDeclaration(a) || len(a.TypeParameters()) != len(base.TypeArguments()) || a.Type().Kind != ast.KindConditionalType {
					return false
				}
				c := a.Type().AsConditionalTypeNode()
				for _, param := range a.TypeParameters() {
					if hasName(param.Name(), "globalThis") {
						return false
					}
				}
				if c.CheckType.Kind != ast.KindTypeQuery || !hasName(c.CheckType.AsTypeQueryNode().ExprName, "globalThis") || c.ExtendsType.Kind != ast.KindTypeLiteral || c.TrueType.Kind != ast.KindTypeLiteral || len(c.TrueType.Members()) != 0 {
					return false
				}
				for _, m := range c.ExtendsType.Members() {
					if !ast.IsPropertySignatureDeclaration(m) || !ast.IsIdentifier(m.Name()) || m.Type() == nil || m.Type().Kind != ast.KindAnyKeyword {
						return false
					}
					if s := g.dom[m.Name().Text()]; s == nil || s.Flags&ast.SymbolFlagsValue == 0 {
						return false
					}
				}
			}
		}
	}
	return true
}

func responseGetter(ctx *ast.Node, key string) bool {
	if ast.GetSourceFileOfNode(ctx).Locals["Response"] != nil {
		return false
	}
	for _, p := range ctx.TypeParameters() {
		if hasName(p.Name(), "Response") {
			return false
		}
	}
	for _, m := range ctx.Members() {
		if m.Kind == ast.KindGetAccessor && m.Modifiers() == nil && hasName(m.Name(), key) && simpleTypeName(m.Type()) == "Response" {
			return true
		}
	}
	return false
}

func middlewareModule(l classLinks, names standardNames) bool {
	f := l.home
	nodes := f.Statements.Nodes
	if len(nodes) < 3 || len(nodes) > 16 || !ast.IsImportDeclaration(nodes[0]) || !ast.IsVariableStatement(nodes[len(nodes)-1]) || !onlyModifier(nodes[len(nodes)-1], ast.KindExportKeyword) || !names.exclude || names.globals == nil || l.program.Options().GetEmitScriptTarget() < core.ScriptTargetES2017 || len(f.Diagnostics()) != 0 || len(f.CommentDirectives) != 0 || len(f.DiagnosticDirectives()) != 0 || len(f.Text()) > 1<<16 || strings.Contains(f.Text(), "///") || strings.Contains(f.Text(), "@jsx") || strings.Contains(f.Text(), "@ts-") {
		return false
	}
	l.used = map[string]bool{}
	if !l.imports(nodes[:1]) || len(l.used) != 1 || nodes[0].AsImportDeclaration().ImportClause.AsImportClause().PhaseModifier != ast.KindTypeKeyword {
		return false
	}
	opt := nodes[1]
	var shape *ast.Node
	switch opt.Kind {
	case ast.KindTypeAliasDeclaration:
		shape = opt.Type()
		if shape.Kind != ast.KindTypeLiteral {
			return false
		}
	case ast.KindInterfaceDeclaration:
		if opt.AsInterfaceDeclaration().HeritageClauses != nil {
			return false
		}
		shape = opt
	default:
		return false
	}
	if opt.Modifiers() != nil || opt.TypeParameterList() != nil || !validBinding(opt.Name().Text()) {
		return false
	}
	fields := primitiveFields(shape)
	d := dictionaryConst(nodes[len(nodes)-1].AsVariableStatement().DeclarationList)
	if len(fields) == 0 || d == nil || d.Type() != nil || d.Initializer() == nil || !ast.IsArrowFunction(d.Initializer()) {
		return false
	}
	fn := d.Initializer()
	if fn.Modifiers() != nil || fn.TypeParameterList() != nil || len(fn.Parameters()) != 1 || !ast.IsBlock(fn.Body()) || len(fn.Body().AsBlock().Statements.Nodes) == 0 {
		return false
	}
	param := fn.Parameters()[0]
	for key := range l.used {
		if key == opt.Name().Text() || key == d.Name().Text() || simpleTypeName(fn.Type()) != key {
			return false
		}
	}
	if !localIdentifier(param.Name()) || param.Modifiers() != nil || param.QuestionToken() == nil || param.Initializer() != nil || param.AsParameterDeclaration().DotDotDotToken != nil || simpleTypeName(param.Type()) != opt.Name().Text() {
		return false
	}
	factory := fn.Body().AsBlock().Statements.Nodes
	ret := factory[len(factory)-1]
	if !ast.IsReturnStatement(ret) || ret.Expression() == nil || !ast.IsFunctionExpression(ret.Expression()) {
		return false
	}
	cb := ret.Expression()
	if !onlyModifier(cb, ast.KindAsyncKeyword) || cb.Type() != nil || cb.TypeParameterList() != nil || cb.AsFunctionExpression().AsteriskToken != nil || len(cb.Parameters()) != 2 {
		return false
	}
	captured := param.Name().Text()
	if cb.Name() != nil && (!localIdentifier(cb.Name()) || hasName(cb.Name(), captured)) {
		return false
	}
	args := cb.Parameters()
	for _, p := range args {
		if !localIdentifier(p.Name()) || hasName(p.Name(), captured) || p.Modifiers() != nil || p.QuestionToken() != nil || p.AsParameterDeclaration().DotDotDotToken != nil || p.Initializer() != nil || p.Type() != nil {
			return false
		}
	}
	if args[0].Name().Text() == args[1].Name().Text() {
		return false
	}
	ctx := l.callbackContext(fn.Type())
	if ctx == nil || !names.globals.unmodified("Promise") || !names.globals.domInterface("Response") || !names.globals.domInterface("Headers") {
		return false
	}
	b := responseFlow{links: l, ctx: ctx, globals: names.globals, fields: fields, options: captured, receiver: args[0].Name().Text(), next: args[1].Name().Text(), vars: map[string]localType{}, used: map[string]bool{}}
	for _, key := range []string{b.options, b.receiver, b.next, d.Name().Text(), simpleTypeName(fn.Type()), opt.Name().Text()} {
		if key == "Response" || key == "JSON" || key == "Promise" {
			return false
		}
		b.vars[key] = 0
	}
	if cb.Name() != nil {
		key := cb.Name().Text()
		if key == "Response" || key == "JSON" || key == "Promise" {
			return false
		}
		b.vars[key] = 0
	}
	text := f.Text()
	start := 0
	for _, n := range nodes[2 : len(nodes)-1] {
		if !b.declare(n, true) {
			return false
		}
		literal := dictionaryConst(n.AsVariableStatement().DeclarationList).Initializer()
		if hasEscapeOrSeparator(text[start:literal.Pos()]) {
			return false
		}
		start = literal.End()
	}
	if hasEscapeOrSeparator(text[start:]) {
		return false
	}
	for _, n := range factory[:len(factory)-1] {
		if !b.declare(n, false) {
			return false
		}
	}
	b.inside = true
	if !b.block(cb.Body(), 0) || !b.called || !b.read || !b.accessed {
		return false
	}
	for _, used := range b.used {
		if !used {
			return false
		}
	}
	return true
}
