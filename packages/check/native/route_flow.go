package main

import (
	"maps"

	"github.com/microsoft/typescript-go/internal/ast"
)

// An empty subclass inherits Error's optional message constructor. Resolve
// the value through imports and re-exports before applying that signature.
func (b localBlock) exception(n *ast.Node) bool {
	if n == nil || !ast.IsNewExpression(n) || n.TypeArgumentList() != nil || !ast.IsIdentifier(n.Expression()) {
		return false
	}
	name := n.Expression().Text()
	if b.vars[name] != nil || !b.program.globals.emptyErrorBase() {
		return false
	}
	if name == "Error" && b.program.file.Locals[name] == nil {
		return b.errorArgs(n)
	}
	d := b.program.links.resolve(b.program.file, name, true)
	if d == nil || !ast.IsClassDeclaration(d) || !onlyModifier(d, ast.KindExportKeyword) || d.TypeParameterList() != nil || len(d.Members()) != 0 || ast.GetSourceFileOfNode(d).Locals["Error"] != nil {
		return false
	}
	bases := ast.GetExtendsHeritageClauseElements(d)
	if len(bases) != 1 || !ast.IsExpressionWithTypeArguments(bases[0]) || !hasName(bases[0].Expression(), "Error") || bases[0].TypeArgumentList() != nil {
		return false
	}
	return b.errorArgs(n)
}
func (b localBlock) errorArgs(n *ast.Node) bool {
	args := n.Arguments()
	return len(args) == 0 || len(args) == 1 && b.expr(args[0], 0).fits(localString|localUndefined)
}

func (b localBlock) nullObject(fn *ast.Node) bool {
	n := fn.Body()
	if fn.Type() != nil || !ast.IsCallExpression(n) || n.TypeArgumentList() != nil || n.AsCallExpression().QuestionDotToken != nil || len(n.Arguments()) != 1 || n.Arguments()[0].Kind != ast.KindNullKeyword {
		return false
	}
	callee := n.Expression()
	g := b.program.globals
	return memberOf(callee, ast.KindIdentifier) && hasName(callee.Expression(), "Object") && hasName(callee.Name(), "create") && b.program.file.Locals["Object"] == nil && g.unmodified("Object") && g.unmodified("ObjectConstructor")
}

func (b localBlock) callback(fn *ast.Node, depth int, each bool) bool {
	if !ast.IsArrowFunction(fn) || fn.Modifiers() != nil || fn.TypeParameterList() != nil || len(fn.Parameters()) < 1 || len(fn.Parameters()) > 3 || fn.Type() != nil {
		return false
	}
	// Deferred writes cannot establish the element type of an evolving array.
	for _, v := range b.vars {
		if v.pending {
			return false
		}
	}
	parent := b.vars
	b.vars = maps.Clone(parent)
	kinds := [...]localType{localString, localNumber, localStrings}
	for i, p := range fn.Parameters() {
		if p.Type() != nil || p.Modifiers() != nil || p.QuestionToken() != nil || p.AsParameterDeclaration().DotDotDotToken != nil || p.Initializer() != nil || !b.bind(p.Name(), &localBinding{kind: kinds[i], wide: true}) {
			return false
		}
	}
	if each {
		b.loop = true
		return b.block(fn.Body(), false) && b.usedSince(parent)
	}
	return b.expr(fn.Body(), depth+1) == localBoolean && b.usedSince(parent)
}

func (b localBlock) usedSince(parent map[string]*localBinding) bool {
	for key, v := range b.vars {
		if parent[key] == nil && (!v.used || v.pending) {
			return false
		}
	}
	return true
}
