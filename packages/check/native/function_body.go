package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
	"strings"
)

// Resolve the key at its declaration. Type-only imports have no runtime value.
func importedKey(p *compiler.Program, f *ast.SourceFile, augmented map[*ast.SourceFile]bool, names standardNames) string {
	first := f.Statements.Nodes[0]
	if !ast.IsImportDeclaration(first) || first.Modifiers() != nil {
		return ""
	}
	imp := first.AsImportDeclaration()
	if imp.Attributes != nil || imp.ImportClause == nil || imp.ImportClause.Name() != nil {
		return ""
	}
	c := imp.ImportClause.AsImportClause()
	if c.PhaseModifier != ast.KindUnknown || c.NamedBindings == nil || !ast.IsNamedImports(c.NamedBindings) {
		return ""
	}
	items := c.NamedBindings.AsNamedImports().Elements.Nodes
	if len(items) != 1 || items[0].AsImportSpecifier().IsTypeOnly || items[0].AsImportSpecifier().PropertyName != nil {
		return ""
	}
	key := items[0].Name().Text()
	if !validBinding(key) || strings.HasPrefix(key, "__") || key == "Function" {
		return ""
	}
	target := localTarget(p, f, imp.ModuleSpecifier, augmented)
	decl := uniqueExport(target, key)
	if decl == nil || !ast.IsVariableDeclaration(decl) || decl.Parent.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst || decl.Type() != nil || decl.Initializer() == nil {
		return ""
	}
	v := decl.Initializer()
	if ast.IsStringLiteral(v) {
		return key
	}
	if names.symbol && target.Locals["Symbol"] == nil && ast.IsCallExpression(v) && ast.IsIdentifier(v.Expression()) && v.Expression().Text() == "Symbol" && v.TypeArgumentList() == nil && len(v.Arguments()) == 1 && ast.IsStringLiteral(v.Arguments()[0]) {
		return key
	}
	return ""
}

type functionScope struct {
	key, name, param, result string
	keyUsed, paramUsed       bool
}

// Only an explicit any assertion permits dynamic indexing of a Function.
func (s *functionScope) expr(n *ast.Node, depth int) string {
	if depth > 32 {
		return ""
	}
	sub := func(x *ast.Node) string { return s.expr(x, depth+1) }
	switch n.Kind {
	case ast.KindIdentifier:
		if n.Text() == s.param {
			s.paramUsed = true
			return "Function"
		}
	case ast.KindTrueKeyword, ast.KindFalseKeyword:
		return "boolean"
	case ast.KindNumericLiteral:
		return "number"
	case ast.KindParenthesizedExpression:
		return sub(n.Expression())
	case ast.KindAsExpression:
		if n.Type().Kind == ast.KindAnyKeyword && sub(n.Expression()) == "Function" {
			return "any"
		}
	case ast.KindPropertyAccessExpression:
		if n.Name().Text() == "length" && sub(n.Expression()) == "Function" {
			return "number"
		}
	case ast.KindElementAccessExpression:
		a := n.AsElementAccessExpression()
		if a.QuestionDotToken == nil && ast.IsIdentifier(a.ArgumentExpression) && a.ArgumentExpression.Text() == s.key && sub(a.Expression) == "any" {
			s.keyUsed = true
			return "any"
		}
	case ast.KindBinaryExpression:
		b := n.AsBinaryExpression()
		if b.OperatorToken.Kind == ast.KindGreaterThanToken && sub(b.Left) == "number" && sub(b.Right) == "number" {
			return "boolean"
		}
	case ast.KindCallExpression:
		if s.result != "" && ast.IsIdentifier(n.Expression()) && n.Expression().Text() == s.name && n.TypeArgumentList() == nil && len(n.Arguments()) == 1 {
			if arg := sub(n.Arguments()[0]); arg == "Function" || arg == "any" {
				return s.result
			}
		}
	case ast.KindConditionalExpression:
		c := n.AsConditionalExpression()
		if cond := sub(c.Condition); cond == "boolean" || cond == "any" {
			if yes, no := sub(c.WhenTrue), sub(c.WhenFalse); yes == no {
				return yes
			}
		}
	}
	return ""
}

func (s *functionScope) body(n *ast.Node) string {
	if !ast.IsBlock(n) {
		return s.expr(n, 0)
	}
	stmts := n.AsBlock().Statements.Nodes
	for i, stmt := range stmts {
		if ast.IsEmptyStatement(stmt) {
			continue
		}
		if ast.IsReturnStatement(stmt) && i == len(stmts)-1 && stmt.Expression() != nil {
			return s.expr(stmt.Expression(), 0)
		}
		if !ast.IsExpressionStatement(stmt) || !ast.IsBinaryExpression(stmt.Expression()) {
			return ""
		}
		b := stmt.Expression().AsBinaryExpression()
		if b.OperatorToken.Kind != ast.KindEqualsToken || !ast.IsElementAccessExpression(b.Left) || s.expr(b.Left, 0) != "any" || s.expr(b.Right, 0) == "" {
			return ""
		}
	}
	return ""
}

func functionModule(p *compiler.Program, f *ast.SourceFile, augmented map[*ast.SourceFile]bool, names standardNames) bool {
	stmts := f.Statements.Nodes
	if !names.function || len(f.Imports()) != 1 || len(stmts) < 2 || len(stmts) > 32 || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || !strings.Contains(f.Text(), "Function") {
		return false
	}
	key := importedKey(p, f, augmented, names)
	if key == "" {
		return false
	}
	used := false
	seen := map[string]bool{key: true, "Function": true}
	for _, stmt := range stmts[1:] {
		if !ast.IsVariableStatement(stmt) || stmt.Modifiers() == nil || len(stmt.Modifiers().Nodes) != 1 || stmt.Modifiers().Nodes[0].Kind != ast.KindExportKeyword {
			return false
		}
		list := stmt.AsVariableStatement().DeclarationList
		ds := list.AsVariableDeclarationList().Declarations.Nodes
		if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst || len(ds) != 1 || !ast.IsIdentifier(ds[0].Name()) || ds[0].Type() != nil || ds[0].AsVariableDeclaration().ExclamationToken != nil {
			return false
		}
		fn := ds[0].Initializer()
		if fn == nil || !ast.IsArrowFunction(fn) || fn.Modifiers() != nil || fn.TypeParameterList() != nil || len(fn.Parameters()) != 1 {
			return false
		}
		arg := fn.Parameters()[0]
		if !ast.IsIdentifier(arg.Name()) || arg.Modifiers() != nil || arg.Initializer() != nil || arg.QuestionToken() != nil || arg.AsParameterDeclaration().DotDotDotToken != nil || simpleTypeName(arg.Type()) != "Function" {
			return false
		}
		s := functionScope{key: key, name: ds[0].Name().Text(), param: arg.Name().Text()}
		if seen[s.name] || !validBinding(s.name) || !validBinding(s.param) || s.param == key || s.param == s.name || s.param == "Function" {
			return false
		}
		seen[s.name] = true
		if fn.Type() != nil {
			if simpleTypeName(fn.Type()) != "Function" {
				return false
			}
			s.result = "Function"
		}
		typ := s.body(fn.Body())
		if typ == "" || !s.paramUsed || s.result != "" && typ != s.result && typ != "any" {
			return false
		}
		used = used || s.keyUsed
	}
	return used
}
