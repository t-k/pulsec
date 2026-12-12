package main

import "github.com/microsoft/typescript-go/internal/ast"

func plainViewCall(n *ast.Node, count int) bool {
	return n != nil && ast.IsCallExpression(n) && n.AsCallExpression().QuestionDotToken == nil && n.TypeArgumentList() == nil && len(n.Arguments()) == count
}

func byteCaseMap(n *ast.Node) bool {
	if !ast.IsArrowFunction(n) || n.Modifiers() != nil || n.Type() != nil || n.TypeParameterList() != nil || len(n.Parameters()) != 1 || !plainViewCall(n.Body(), 0) {
		return false
	}
	p := n.Parameters()[0]
	if !localIdentifier(p.Name()) || p.Modifiers() != nil || p.Type() != nil || p.QuestionToken() != nil || p.Initializer() != nil || p.AsParameterDeclaration().DotDotDotToken != nil {
		return false
	}
	fn := n.Body().Expression()
	return memberOf(fn, ast.KindIdentifier) && hasName(fn.Expression(), p.Name().Text()) && (hasName(fn.Name(), "toLowerCase") || hasName(fn.Name(), "toUpperCase"))
}

func (b byteBlock) responseOptions(n *ast.Node, depth int) bool {
	g := b.scope.globals
	if !g.domInterface("Response") || !g.domInterface("ResponseInit") || !g.domInterface("Headers") || !g.unmodified("Body") || !g.unmodified("HeadersInit") || !g.unmodified("BodyInit") {
		return false
	}
	if !ast.IsObjectLiteralExpression(n) || len(n.Properties()) != 1 {
		return false
	}
	p := n.Properties()[0]
	if !plainDataField(p) || !hasName(p.Name(), "headers") || !ast.IsObjectLiteralExpression(p.Initializer()) {
		return false
	}
	seen := map[string]bool{}
	for _, field := range p.Initializer().Properties() {
		if !plainDataField(field) || !ast.IsStringLiteral(field.Name()) || seen[field.Name().Text()] || b.expr(field.Initializer(), depth+1) != localString {
			return false
		}
		seen[field.Name().Text()] = true
	}
	return len(seen) > 0
}

func plainDataField(n *ast.Node) bool {
	return ast.IsPropertyAssignment(n) && n.AsPropertyAssignment().PostfixToken == nil && n.AsPropertyAssignment().Type == nil && n.Initializer() != nil
}
