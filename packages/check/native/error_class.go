package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
)

func hasName(n *ast.Node, name string) bool { return ast.IsIdentifier(n) && n.Text() == name }
func onlyModifier(n *ast.Node, k ast.Kind) bool {
	return n.Modifiers() != nil && len(n.Modifiers().Nodes) == 1 && n.Modifiers().Nodes[0].Kind == k
}

type errorScope struct{ param, local string }

func (s errorScope) text(n *ast.Node) bool {
	if ast.IsStringLiteral(n) {
		return true
	}
	if !ast.IsCallExpression(n) || len(n.Arguments()) != 1 || n.TypeArgumentList() != nil || !hasName(n.Arguments()[0], s.param) {
		return false
	}
	fn := n.Expression()
	return hasName(fn, "String") || ast.IsPropertyAccessExpression(fn) && hasName(fn.Expression(), "JSON") && hasName(fn.Name(), "stringify")
}

// Each normal exit must establish the same type. A catch binding can
// shadow either a local or one of the standard conversion functions.
func (s errorScope) assigned(stmt *ast.Node, depth int) bool {
	if depth > 16 {
		return false
	}
	if ast.IsTryStatement(stmt) {
		t := stmt.AsTryStatement()
		if t.FinallyBlock != nil || t.CatchClause == nil {
			return false
		}
		c := t.CatchClause.AsCatchClause()
		if v := c.VariableDeclaration; v != nil {
			if !ast.IsIdentifier(v.Name()) || v.Type() != nil || v.Initializer() != nil || !validBinding(v.Name().Text()) {
				return false
			}
			switch v.Name().Text() {
			case s.param, s.local, "String", "JSON":
				return false
			}
		}
		a, b := t.TryBlock.AsBlock().Statements.Nodes, c.Block.AsBlock().Statements.Nodes
		return len(a) == 1 && len(b) == 1 && s.assigned(a[0], depth+1) && s.assigned(b[0], depth+1)
	}
	if !ast.IsExpressionStatement(stmt) || !ast.IsBinaryExpression(stmt.Expression()) {
		return false
	}
	b := stmt.Expression().AsBinaryExpression()
	return b.OperatorToken.Kind == ast.KindEqualsToken && hasName(b.Left, s.local) && s.text(b.Right)
}

func (s errorScope) message(n *ast.Node) bool {
	if hasName(n, s.local) || s.local == "" && s.text(n) {
		return true
	}
	if !ast.IsTemplateExpression(n) {
		return false
	}
	used := s.local == ""
	for _, span := range n.AsTemplateExpression().TemplateSpans.Nodes {
		x := span.AsTemplateSpan().Expression
		if hasName(x, s.local) {
			used = true
		} else if !s.text(x) {
			return false
		}
	}
	return used
}

func errorClass(f *ast.SourceFile, names standardNames, target core.ScriptTarget) bool {
	if !names.errorClass || target < core.ScriptTargetES2020 || len(f.Statements.Nodes) != 1 || len(f.Diagnostics()) != 0 || !safeModuleText(f.Text()) {
		return false
	}
	n := f.Statements.Nodes[0]
	if !ast.IsClassDeclaration(n) || n.Name() == nil || !validBinding(n.Name().Text()) || !onlyModifier(n, ast.KindExportKeyword) || n.TypeParameterList() != nil || len(n.Members()) != 1 {
		return false
	}
	clauses := n.AsClassDeclaration().HeritageClauses
	if clauses == nil || len(clauses.Nodes) != 1 {
		return false
	}
	bases := ast.GetExtendsHeritageClauseElements(n)
	if len(bases) != 1 || !ast.IsExpressionWithTypeArguments(bases[0]) || !hasName(bases[0].Expression(), "Error") || bases[0].TypeArgumentList() != nil {
		return false
	}
	ctor := n.Members()[0]
	if !ast.IsConstructorDeclaration(ctor) || ctor.Modifiers() != nil || ctor.Body() == nil || ctor.TypeParameterList() != nil || ctor.Type() != nil || len(ctor.Parameters()) != 1 {
		return false
	}
	arg := ctor.Parameters()[0]
	if !onlyModifier(arg, ast.KindPublicKeyword) || !ast.IsIdentifier(arg.Name()) || arg.Type() == nil || arg.Type().Kind != ast.KindUnknownKeyword || arg.QuestionToken() != nil || arg.Initializer() != nil || arg.AsParameterDeclaration().DotDotDotToken != nil {
		return false
	}
	s := errorScope{param: arg.Name().Text()}
	switch s.param {
	case "name", "message", "stack", "cause", "constructor", "__proto__", "toString", "valueOf", "hasOwnProperty", "prototype":
		return false
	}
	body := ctor.Body().AsBlock().Statements.Nodes
	if len(body) != 1 && len(body) != 3 {
		return false
	}
	if len(body) == 3 {
		if !ast.IsVariableStatement(body[0]) || body[0].Modifiers() != nil {
			return false
		}
		list := body[0].AsVariableStatement().DeclarationList
		vars := list.AsVariableDeclarationList().Declarations.Nodes
		if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsLet || len(vars) != 1 || !ast.IsIdentifier(vars[0].Name()) || vars[0].Type() != nil || vars[0].Initializer() != nil || vars[0].AsVariableDeclaration().ExclamationToken != nil {
			return false
		}
		s.local = vars[0].Name().Text()
		if !validBinding(s.local) || s.local == s.param || !s.assigned(body[1], 0) {
			return false
		}
	}
	if !validBinding(s.param) {
		return false
	}
	for _, name := range []string{n.Name().Text(), s.param, s.local} {
		switch name {
		case "Error", "String", "JSON":
			return false
		}
	}
	last := body[len(body)-1]
	if !ast.IsExpressionStatement(last) || !ast.IsCallExpression(last.Expression()) {
		return false
	}
	call := last.Expression()
	return call.Expression().Kind == ast.KindSuperKeyword && call.TypeArgumentList() == nil && len(call.Arguments()) == 1 && s.message(call.Arguments()[0])
}
