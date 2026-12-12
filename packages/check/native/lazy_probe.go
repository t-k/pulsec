package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/scanner"
)

// A missing global produces an error on the initializer line. A declaration
// supplied by a library or UMD export could make the directive unused.
func (p localProgram) missingRuntime(stmt, d *ast.Node, fn, result string) bool {
	f := p.file
	directive := f.CommentDirectives[0]
	start := scanner.GetTokenPosOfNode(stmt, f, false)
	end := directive.Loc.End()
	if end > start || strings.Trim(f.Text()[end:start], " \t") != "\n" || strings.ContainsAny(f.Text()[start:stmt.End()], "\n\r\u2028\u2029") {
		return false
	}
	if d.Type() == nil || d.Type().Kind != ast.KindStringKeyword || d.Initializer() == nil || !ast.IsConditionalExpression(d.Initializer()) {
		return false
	}
	c := d.Initializer().AsConditionalExpression()
	if !ast.IsBinaryExpression(c.Condition) || !hasName(c.WhenFalse, "undefined") || !ast.IsPropertyAccessExpression(c.WhenTrue) || !ast.IsIdentifier(c.WhenTrue.Name()) {
		return false
	}
	test := c.Condition.AsBinaryExpression()
	if test.OperatorToken.Kind != ast.KindExclamationEqualsEqualsToken || !ast.IsTypeOfExpression(test.Left) || !ast.IsIdentifier(test.Left.Expression()) || !ast.IsStringLiteral(test.Right) || test.Right.Text() != "undefined" {
		return false
	}
	key := test.Left.Expression().Text()
	if !publicName(key) || !hasName(c.WhenTrue.Expression(), key) || key == d.Name().Text() || key == fn || key == result || !p.globals.unmodified(key) {
		return false
	}
	for _, source := range p.links.program.SourceFiles() {
		if source.GlobalExports[key] != nil || !ast.IsExternalModule(source) && source.Locals[key] != nil {
			return false
		}
	}
	return directive.Kind == ast.CommentDirectiveKindExpectError || directive.Kind == ast.CommentDirectiveKindIgnore
}

func lazyGuard(n *ast.Node, key string) bool {
	if !ast.IsIfStatement(n) {
		return false
	}
	guard := n.AsIfStatement()
	if guard.ElseStatement != nil || !ast.IsBinaryExpression(guard.Expression) || !ast.IsBlock(guard.ThenStatement) {
		return false
	}
	op := guard.Expression.AsBinaryExpression()
	body := guard.ThenStatement.AsBlock().Statements.Nodes
	if op.OperatorToken.Kind != ast.KindEqualsEqualsEqualsToken || !hasName(op.Left, key) || !hasName(op.Right, "undefined") || len(body) != 1 || !ast.IsReturnStatement(body[0]) || body[0].Expression() == nil {
		return false
	}
	v := body[0].Expression().Kind
	return v == ast.KindFalseKeyword || v == ast.KindTrueKeyword
}

func lazyProbe(links classLinks, names standardNames, stmt *ast.Node) bool {
	f, g := links.home, names.globals
	if !onlyModifier(stmt, ast.KindExportKeyword) || !names.exclude || g == nil || !g.string2015 || !g.unmodified("String") || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 || strings.Count(f.Text(), "@ts-") != 1 || !safeModuleText(strings.Replace(f.Text(), "@ts-", "", 1)) {
		return false
	}
	list := stmt.AsVariableStatement().DeclarationList
	ds := list.AsVariableDeclarationList().Declarations
	if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsLet || len(ds.Nodes) != 1 || ds.HasTrailingComma() {
		return false
	}
	d := ds.Nodes[0]
	fn := d.Initializer()
	if !ast.IsIdentifier(d.Name()) || !publicName(d.Name().Text()) || d.AsVariableDeclaration().ExclamationToken != nil || d.Type() != nil || fn == nil || !walkArrow(fn, 0) || fn.Type() == nil || fn.Type().Kind != ast.KindBooleanKeyword || !ast.IsBlock(fn.Body()) {
		return false
	}
	key := d.Name().Text()
	body := fn.Body().AsBlock().Statements.Nodes
	if len(body) != 5 || !ast.IsVariableStatement(body[0]) || !ast.IsVariableStatement(body[2]) || body[0].Modifiers() != nil || body[2].Modifiers() != nil {
		return false
	}
	input, result := dictionaryConst(body[0].AsVariableStatement().DeclarationList), dictionaryConst(body[2].AsVariableStatement().DeclarationList)
	if input == nil || result == nil || !publicName(input.Name().Text()) || !publicName(result.Name().Text()) || !lazyGuard(body[1], input.Name().Text()) {
		return false
	}
	id, out := input.Name().Text(), result.Name().Text()
	p := localProgram{file: f, links: links, globals: g, target: links.program.Options().GetEmitScriptTarget()}
	if id == key || out == key || id == out || !p.missingRuntime(body[0], input, key, out) {
		return false
	}
	b := localBlock{program: p, vars: map[string]*localBinding{id: {kind: localString}}}
	if !b.declaration(body[2]) || b.vars[out].kind != localBoolean || !ast.IsExpressionStatement(body[3]) || !ast.IsBinaryExpression(body[3].Expression()) {
		return false
	}
	assign := body[3].Expression().AsBinaryExpression()
	cache := assign.Right
	if assign.OperatorToken.Kind != ast.KindEqualsToken || !hasName(assign.Left, key) || !walkArrow(cache, 0) || cache.Type() != nil || !hasName(cache.Body(), out) {
		return false
	}
	return ast.IsReturnStatement(body[4]) && body[4].Expression() != nil && hasName(body[4].Expression(), out)
}
