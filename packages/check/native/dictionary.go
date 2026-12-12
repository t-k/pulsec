package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
	"github.com/microsoft/typescript-go/internal/core"
)

// A record builder restores one string field removed by Omit. Keep the
// type parameter symbolic: the constraint alone cannot replace the result
// type, since callers may refine its fields or add new ones.
func dictionaryModule(p *compiler.Program, f *ast.SourceFile, names standardNames, node bool) bool {
	nodes := f.Statements.Nodes
	if len(nodes) < 2 || len(nodes) > 64 || !ast.IsInterfaceDeclaration(nodes[0]) || !ast.IsFunctionDeclaration(nodes[len(nodes)-1]) || !names.exclude || names.globals == nil || len(f.Diagnostics()) != 0 || len(f.CommentDirectives) != 0 || len(f.DiagnosticDirectives()) != 0 || !safeModuleText(f.Text()) || node && p.GetEmitModuleFormatOfFile(f) != core.ModuleKindESNext {
		return false
	}
	for _, name := range []string{"Record", "Omit", "Pick", "Exclude", "PropertyKey"} {
		if f.Locals[name] != nil || !names.globals.unmodified(name) {
			return false
		}
	}
	s := contractScope{types: map[string]*ast.Node{}, globals: names.globals}
	seen := map[string]bool{}
	for _, n := range nodes {
		if (!ast.IsInterfaceDeclaration(n) && !ast.IsFunctionDeclaration(n)) || !onlyModifier(n, ast.KindExportKeyword) || n.Name() == nil || !validBinding(n.Name().Text()) {
			return false
		}
		key := n.Name().Text()
		if seen[key] {
			return false
		}
		seen[key] = true
		if ast.IsInterfaceDeclaration(n) {
			if n.TypeParameterList() != nil || n.AsInterfaceDeclaration().HeritageClauses != nil || !s.members(n.Members(), 0) {
				return false
			}
			s.types[key] = n
		} else if !s.dictionaryFunction(n) {
			return false
		}
	}
	return true
}

func recordValue(n *ast.Node) *ast.Node {
	if n == nil || !ast.IsTypeReferenceNode(n) || !hasName(n.AsTypeReferenceNode().TypeName, "Record") || len(n.TypeArguments()) != 2 || n.TypeArguments()[0].Kind != ast.KindStringKeyword {
		return nil
	}
	return n.TypeArguments()[1]
}

func (s contractScope) dictionaryFunction(fn *ast.Node) bool {
	if len(fn.TypeParameters()) != 1 || len(fn.Parameters()) != 1 || fn.Body() == nil || fn.AsFunctionDeclaration().AsteriskToken != nil {
		return false
	}
	tp, arg := fn.TypeParameters()[0], fn.Parameters()[0]
	name := tp.Name().Text()
	bound := s.types[simpleTypeName(tp.AsTypeParameterDeclaration().Constraint)]
	if bound == nil || !validBinding(name) || name == "Record" || name == "Omit" || s.types[name] != nil || tp.Modifiers() != nil || tp.AsTypeParameterDeclaration().DefaultType != nil || !plainParameter(arg) || arg.Initializer() != nil || !validBinding(arg.Name().Text()) || simpleTypeName(recordValue(fn.Type())) != name {
		return false
	}
	omit := recordValue(arg.Type())
	if omit == nil || !ast.IsTypeReferenceNode(omit) || !hasName(omit.AsTypeReferenceNode().TypeName, "Omit") || len(omit.TypeArguments()) != 2 || simpleTypeName(omit.TypeArguments()[0]) != name {
		return false
	}
	k := omit.TypeArguments()[1]
	if k.Kind != ast.KindLiteralType || !ast.IsStringLiteral(k.AsLiteralTypeNode().Literal) {
		return false
	}
	key := k.AsLiteralTypeNode().Literal.Text()
	for _, m := range bound.Members() {
		if hasName(m.Name(), key) && ast.IsPropertySignatureDeclaration(m) && m.QuestionToken() == nil && m.Type().Kind == ast.KindStringKeyword {
			return dictionaryBody(fn.Body(), name, arg.Name().Text(), key)
		}
	}
	return false
}

func dictionaryConst(list *ast.Node) *ast.Node {
	if !ast.IsVariableDeclarationList(list) || list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst {
		return nil
	}
	ds := list.AsVariableDeclarationList().Declarations
	if len(ds.Nodes) != 1 || ds.HasTrailingComma() {
		return nil
	}
	d := ds.Nodes[0]
	if !localIdentifier(d.Name()) || d.AsVariableDeclaration().ExclamationToken != nil {
		return nil
	}
	return d
}

func dictionaryInit(d *ast.Node, param string) bool {
	if d == nil || d.Initializer() == nil || simpleTypeName(recordValue(d.Type())) != param {
		return false
	}
	v := d.Initializer()
	if emptyLiteral(v) {
		return true
	}
	if !ast.IsAsExpression(v) || simpleTypeName(recordValue(v.Type())) != param {
		return false
	}
	inner := v.Expression()
	if !ast.IsAsExpression(inner) || inner.Type().Kind != ast.KindUnknownKeyword {
		return false
	}
	obj := inner.Expression()
	if !ast.IsObjectLiteralExpression(obj) || len(obj.Properties()) != 1 {
		return false
	}
	value := propertyValue(obj.Properties()[0], "__proto__")
	return value != nil && value.Kind == ast.KindNullKeyword
}

func propertyValue(n *ast.Node, key string) *ast.Node {
	if !ast.IsPropertyAssignment(n) || !hasName(n.Name(), key) {
		return nil
	}
	prop := n.AsPropertyAssignment()
	if prop.Type != nil || prop.PostfixToken != nil {
		return nil
	}
	return n.Initializer()
}

func dictionaryBody(body *ast.Node, param, input, key string) bool {
	stmts := body.AsBlock().Statements.Nodes
	if len(stmts) != 3 || !ast.IsVariableStatement(stmts[0]) || stmts[0].Modifiers() != nil || !ast.IsForInStatement(stmts[1]) || !ast.IsReturnStatement(stmts[2]) {
		return false
	}
	out := dictionaryConst(stmts[0].AsVariableStatement().DeclarationList)
	if !dictionaryInit(out, param) {
		return false
	}
	output := out.Name().Text()
	if output == input || stmts[2].Expression() == nil || !hasName(stmts[2].Expression(), output) {
		return false
	}
	loop := stmts[1].AsForInOrOfStatement()
	iter := dictionaryConst(loop.Initializer)
	if iter == nil || iter.Type() != nil || iter.Initializer() != nil || loop.AwaitModifier != nil || !hasName(loop.Expression, input) {
		return false
	}
	index := iter.Name().Text()
	if index == input || index == output {
		return false
	}
	stmt := loop.Statement
	if ast.IsBlock(stmt) {
		list := stmt.AsBlock().Statements.Nodes
		if len(list) != 1 {
			return false
		}
		stmt = list[0]
	}
	if !ast.IsExpressionStatement(stmt) || !ast.IsBinaryExpression(stmt.Expression()) {
		return false
	}
	assign := stmt.Expression().AsBinaryExpression()
	if assign.OperatorToken.Kind != ast.KindEqualsToken || !dictionaryIndex(assign.Left, output, index) || !ast.IsAsExpression(assign.Right) || simpleTypeName(assign.Right.Type()) != param {
		return false
	}
	obj := assign.Right.Expression()
	if !ast.IsObjectLiteralExpression(obj) || len(obj.Properties()) != 2 {
		return false
	}
	spread, field := obj.Properties()[0], obj.Properties()[1]
	if !ast.IsSpreadAssignment(spread) || !dictionaryIndex(spread.Expression(), input, index) {
		return false
	}
	if ast.IsShorthandPropertyAssignment(field) {
		sh := field.AsShorthandPropertyAssignment()
		return key == index && hasName(field.Name(), index) && sh.Type == nil && sh.PostfixToken == nil && sh.EqualsToken == nil && sh.ObjectAssignmentInitializer == nil
	}
	v := propertyValue(field, key)
	return v != nil && hasName(v, index)
}

func dictionaryIndex(n *ast.Node, base, key string) bool {
	return ast.IsElementAccessExpression(n) && n.AsElementAccessExpression().QuestionDotToken == nil && hasName(n.Expression(), base) && hasName(n.AsElementAccessExpression().ArgumentExpression, key)
}
