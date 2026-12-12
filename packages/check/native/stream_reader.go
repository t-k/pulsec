package main

import "github.com/microsoft/typescript-go/internal/ast"

func (s streamScope) acquire(stmt *ast.Node, src, field, method string) string {
	d := indexedConst(stmt)
	if d == nil || d.Type() != nil || !s.reserve(d.Name()) || !plainViewCall(d.Initializer(), 0) {
		return ""
	}
	fn := d.Initializer().Expression()
	if !memberOf(fn, ast.KindPropertyAccessExpression) || !hasName(fn.Name(), method) || !memberOf(fn.Expression(), ast.KindIdentifier) || !hasName(fn.Expression().Name(), field) || !hasName(fn.Expression().Expression(), src) {
		return ""
	}
	return d.Name().Text()
}
func streamCaught(stmt *ast.Node, owner, method string, count int, await bool) *ast.Node {
	if !ast.IsExpressionStatement(stmt) {
		return nil
	}
	n := stmt.Expression()
	if await {
		if !ast.IsAwaitExpression(n) {
			return nil
		}
		n = n.Expression()
	}
	if !plainViewCall(n, 1) || !memberOf(n.Expression(), ast.KindCallExpression) || !hasName(n.Expression().Name(), "catch") {
		return nil
	}
	cb := n.Arguments()[0]
	call := n.Expression().Expression()
	if !factoryCall(call, owner, method, count) || !walkArrow(cb, 0) || cb.Type() != nil || !ast.IsBlock(cb.Body()) || len(cb.Body().Statements()) != 0 || !(taskBlock{file: ast.GetSourceFileOfNode(cb)}).arrow(cb) {
		return nil
	}
	return call
}
func (s streamScope) collect(fn *ast.Node) bool {
	ps, ns := fn.Parameters(), fn.Body().Statements()
	if len(ps) != 3 || len(ns) != 8 || ps[0].Initializer() != nil || ps[1].Initializer() != nil || !streamBytes(ps[1].Type()) || ps[2].Type() != nil || ps[2].Initializer() == nil || !hasName(ps[2].Initializer(), "Infinity") || !streamBytes(taskArg(fn.Type(), "Promise")) {
		return false
	}
	types := map[string]bool{}
	for _, t := range alternatives(ps[0].Type()) {
		types[simpleTypeName(t)] = true
	}
	if len(types) != 2 || !types["CompressionStream"] || !types["DecompressionStream"] {
		return false
	}
	src := ps[0].Name().Text()
	w := s.acquire(ns[0], src, "writable", "getWriter")
	write := streamCaught(ns[1], w, "write", 1, false)
	if w == "" || write == nil || streamCaught(ns[2], w, "close", 0, false) == nil {
		return false
	}
	buf := write.Arguments()[0]
	if !ast.IsAsExpression(buf) || !hasName(buf.Expression(), ps[1].Name().Text()) || simpleTypeName(taskArg(buf.Type(), "Uint8Array")) != "ArrayBuffer" {
		return false
	}
	chunks := indexedConst(ns[3])
	if chunks == nil || chunks.Type() == nil || !ast.IsArrayTypeNode(chunks.Type()) || !streamBytes(chunks.Type().AsArrayTypeNode().ElementType) || chunks.Initializer() == nil || !ast.IsArrayLiteralExpression(chunks.Initializer()) || len(chunks.Initializer().Elements()) != 0 || !s.reserve(chunks.Name()) {
		return false
	}
	if !ast.IsVariableStatement(ns[4]) || ns[4].Modifiers() != nil {
		return false
	}
	list := ns[4].AsVariableStatement().DeclarationList
	ds := list.AsVariableDeclarationList().Declarations
	if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsLet || len(ds.Nodes) != 1 || ds.HasTrailingComma() {
		return false
	}
	count := ds.Nodes[0]
	if count.Type() != nil || count.AsVariableDeclaration().ExclamationToken != nil || !s.reserve(count.Name()) {
		return false
	}
	if _, ok := decimalInteger(count.Initializer()); !ok {
		return false
	}
	reader := s.acquire(ns[5], src, "readable", "getReader")
	if reader == "" || !ast.IsForStatement(ns[6]) || !s.loop(ns[6].AsForStatement(), reader, chunks.Name().Text(), count.Name().Text(), ps[2].Name().Text()) {
		return false
	}
	if !ast.IsReturnStatement(ns[7]) || !plainViewCall(ns[7].Expression(), 1) {
		return false
	}
	call := ns[7].Expression()
	arg := call.Arguments()[0]
	if !ast.IsSpreadElement(arg) || !hasName(arg.Expression(), chunks.Name().Text()) || !ast.IsIdentifier(call.Expression()) {
		return false
	}
	merge := s.resolve(s.home, call.Expression().Text(), true)
	if merge == nil || !ast.IsFunctionDeclaration(merge) || !onlyModifier(merge, ast.KindExportKeyword) || merge.TypeParameterList() != nil || merge.AsFunctionDeclaration().AsteriskToken != nil || len(merge.Parameters()) != 1 || !streamBytes(merge.Type()) || ast.GetSourceFileOfNode(merge).Locals["Uint8Array"] != nil {
		return false
	}
	rest := merge.Parameters()[0]
	return rest.AsParameterDeclaration().DotDotDotToken != nil && rest.Type() != nil && ast.IsArrayTypeNode(rest.Type()) && streamBytes(rest.Type().AsArrayTypeNode().ElementType)
}

// A default reader returns a discriminated union. Only the continuing
// path after the done branch has a definite Uint8Array value.
func (s streamScope) read(stmt, guard *ast.Node, reader string) string {
	if !ast.IsVariableStatement(stmt) || stmt.Modifiers() != nil || !ast.IsIfStatement(guard) {
		return ""
	}
	list := stmt.AsVariableStatement().DeclarationList
	ds := list.AsVariableDeclarationList().Declarations
	if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst || len(ds.Nodes) != 1 || ds.HasTrailingComma() {
		return ""
	}
	d := ds.Nodes[0]
	if d.Type() != nil || d.AsVariableDeclaration().ExclamationToken != nil || !ast.IsObjectBindingPattern(d.Name()) || len(d.Name().Elements()) != 2 || d.Initializer() == nil || !ast.IsAwaitExpression(d.Initializer()) || !factoryCall(d.Initializer().Expression(), reader, "read", 0) {
		return ""
	}
	fields := map[string]string{}
	for _, e := range d.Name().Elements() {
		if !ast.IsBindingElement(e) || e.AsBindingElement().DotDotDotToken != nil || e.Initializer() != nil || !s.reserve(e.Name()) {
			return ""
		}
		key := e.AsBindingElement().PropertyName
		if key == nil {
			key = e.Name()
		}
		if !ast.IsIdentifier(key) {
			return ""
		}
		fields[key.Text()] = e.Name().Text()
	}
	c := guard.AsIfStatement()
	exit := c.ThenStatement
	if ast.IsBlock(exit) && len(exit.Statements()) == 1 {
		exit = exit.Statements()[0]
	}
	if c.ElseStatement != nil || !hasName(c.Expression, fields["done"]) || !ast.IsBreakStatement(exit) || exit.AsBreakStatement().Label != nil {
		return ""
	}
	return fields["value"]
}
func (s streamScope) loop(f *ast.ForStatement, reader, chunks, count, limit string) bool {
	if f.Initializer != nil || f.Incrementor != nil || f.Condition != nil || !ast.IsBlock(f.Statement) {
		return false
	}
	ns := f.Statement.Statements()
	if len(ns) != 5 || !ast.IsExpressionStatement(ns[2]) || !ast.IsExpressionStatement(ns[3]) || !ast.IsIfStatement(ns[4]) {
		return false
	}
	value := s.read(ns[0], ns[1], reader)
	push := ns[2].Expression()
	add := streamOp(ns[3].Expression(), ast.KindPlusEqualsToken)
	if value == "" || !factoryCall(push, chunks, "push", 1) || !hasName(push.Arguments()[0], value) || add == nil || !hasName(add.Left, count) || !memberOf(add.Right, ast.KindIdentifier) || !hasName(add.Right.Expression(), value) || !hasName(add.Right.Name(), "byteLength") {
		return false
	}
	c := ns[4].AsIfStatement()
	cond := streamOp(c.Expression, ast.KindAmpersandAmpersandToken)
	if c.ElseStatement != nil || cond == nil || !ast.IsBlock(c.ThenStatement) || len(c.ThenStatement.Statements()) != 2 {
		return false
	}
	left, right := streamOp(cond.Left, ast.KindExclamationEqualsEqualsToken), streamOp(cond.Right, ast.KindGreaterThanToken)
	body := c.ThenStatement.Statements()
	return left != nil && right != nil && hasName(left.Left, limit) && hasName(left.Right, "Infinity") && hasName(right.Left, count) && hasName(right.Right, limit) && streamCaught(body[0], reader, "cancel", 0, true) != nil && s.reject(body[1])
}
