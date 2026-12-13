package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
)

// A call returning its unconstrained type parameter can be instantiated
// with the caller's result alias without expanding the intersection.
func guardedParse(l classLinks, names standardNames, node bool) bool {
	f := l.home
	nodes := f.Statements.Nodes
	if len(nodes) < 3 || len(nodes) > 32 || !ast.IsTypeAliasDeclaration(nodes[len(nodes)-2]) || !ast.IsFunctionDeclaration(nodes[len(nodes)-1]) || !names.exclude || names.globals == nil || !names.globals.errorOptions || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 || node && l.program.GetEmitModuleFormatOfFile(f) != core.ModuleKindESNext {
		return false
	}
	for _, key := range []string{"String", "Array", "TypeError", "TypeErrorConstructor", "ErrorOptions", "Error"} {
		if f.Locals[key] != nil || !names.globals.unmodified(key) {
			return false
		}
	}
	scope := exportScope{program: l.program, file: f, node: node, augmented: l.augmented, locals: map[string]publicBinding{}}
	if !scope.importGroup(nodes[:len(nodes)-2]) {
		return false
	}
	l.used = map[string]bool{}
	s := asyncSchema{classModel: classModel{links: l, node: node}}
	alias, fn := nodes[len(nodes)-2], nodes[len(nodes)-1]
	if !onlyModifier(alias, ast.KindExportKeyword) || !validBinding(alias.Name().Text()) || alias.TypeParameterList() != nil || alias.Type().Kind != ast.KindIntersectionType {
		return false
	}
	for _, t := range alias.Type().AsIntersectionTypeNode().Types.Nodes {
		if !ast.IsTypeReferenceNode(t) || t.TypeArgumentList() != nil {
			return false
		}
		d := s.namedType(t)
		if d == nil || !ast.IsInterfaceDeclaration(d) || d.TypeParameterList() != nil {
			return false
		}
	}
	if !onlyModifier(fn, ast.KindExportKeyword) || fn.Name() == nil || !validBinding(fn.Name().Text()) || fn.AsFunctionDeclaration().AsteriskToken != nil || fn.Body() == nil || fn.TypeParameterList() != nil || len(fn.Parameters()) != 1 || simpleTypeName(fn.Type()) != alias.Name().Text() {
		return false
	}
	p := fn.Parameters()[0]
	if !plainParameter(p) || p.Initializer() != nil {
		return false
	}
	var input localType
	for _, t := range alternatives(p.Type()) {
		switch t.Kind {
		case ast.KindStringKeyword:
			input = input.join(localString)
		case ast.KindObjectKeyword:
			input = input.join(localObject)
		default:
			return false
		}
	}
	b := parseFlow{schema: &s, result: alias.Name().Text(), vars: map[string]parseSlot{}, reads: map[string]bool{}}
	if !b.bind(p.Name(), input, false) {
		return false
	}
	body := fn.Body().Statements()
	if len(body) == 0 || !ast.IsReturnStatement(body[len(body)-1]) {
		return false
	}
	if exits, ok := b.block(body[:len(body)-1], 0); !ok || exits || !b.call(body[len(body)-1].Expression()) {
		return false
	}
	for _, read := range b.reads {
		if !read {
			return false
		}
	}
	for k := range scope.locals {
		if !l.used[k] {
			return false
		}
	}
	return true
}

func (b parseFlow) call(n *ast.Node) bool {
	if n == nil || !ast.IsCallExpression(n) || n.AsCallExpression().QuestionDotToken != nil || len(n.TypeArguments()) != 1 || n.TypeArgumentList().HasTrailingComma() || simpleTypeName(n.TypeArguments()[0]) != b.result {
		return false
	}
	fn := b.schema.function(n.Expression())
	if fn == nil || len(fn.TypeParameters()) != 1 || len(fn.Parameters()) != len(n.Arguments()) || fn.Body() == nil || !onlyModifier(fn, ast.KindExportKeyword) {
		return false
	}
	tp := fn.TypeParameters()[0].AsTypeParameterDeclaration()
	if tp.Constraint != nil || tp.DefaultType != nil || tp.Name().Text() == "Error" || simpleTypeName(fn.Type()) != tp.Name().Text() {
		return false
	}
	for i, p := range fn.Parameters() {
		if !plainParameter(p) || p.Initializer() != nil {
			return false
		}
		arg := n.Arguments()[i]
		switch p.Type().Kind {
		case ast.KindStringKeyword:
			if !b.text(arg) {
				return false
			}
		case ast.KindConstructorType:
			if !hasName(arg, "TypeError") || !parseErrorConstructor(p.Type()) {
				return false
			}
		default:
			return false
		}
	}
	return true
}

func parseErrorConstructor(n *ast.Node) bool {
	if n.TypeParameterList() != nil || simpleTypeName(n.Type()) != "Error" || ast.GetSourceFileOfNode(n).Locals["Error"] != nil || len(n.Parameters()) != 2 {
		return false
	}
	msg, opt := n.Parameters()[0], n.Parameters()[1]
	if !plainParameter(msg) || msg.Type().Kind != ast.KindStringKeyword {
		return false
	}
	return causeOptions(opt)
}

func causeOptions(opt *ast.Node) bool {
	if opt.QuestionToken() == nil || opt.Type() == nil || !ast.IsTypeLiteralNode(opt.Type()) || len(opt.Type().Members()) != 1 || opt.AsParameterDeclaration().DotDotDotToken != nil {
		return false
	}
	m := opt.Type().Members()[0]
	return ast.IsPropertySignatureDeclaration(m) && hasName(m.Name(), "cause") && m.QuestionToken() != nil && m.Type() != nil && m.Type().Kind == ast.KindUnknownKeyword
}
