package main

import "github.com/microsoft/typescript-go/internal/ast"

func bodyLet(n *ast.Node) *ast.Node {
	if !ast.IsVariableStatement(n) || n.Modifiers() != nil {
		return nil
	}
	list := n.AsVariableStatement().DeclarationList
	ds := list.AsVariableDeclarationList().Declarations
	if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsLet || len(ds.Nodes) != 1 || ds.HasTrailingComma() {
		return nil
	}
	d := ds.Nodes[0]
	if d.Type() != nil || d.Initializer() == nil || d.AsVariableDeclaration().ExclamationToken != nil {
		return nil
	}
	return d
}
func bodyNew(n *ast.Node, key string, count int) bool {
	return n != nil && ast.IsNewExpression(n) && hasName(n.Expression(), key) && n.TypeArgumentList() == nil && len(n.Arguments()) == count
}
func bodyLength(n *ast.Node, key string) bool {
	return memberOf(n, ast.KindIdentifier) && hasName(n.Expression(), key) && hasName(n.Name(), "length")
}
func bodySlice(n *ast.Node, buf, end string) bool {
	if !factoryCall(n, buf, "subarray", 2) || !hasName(n.Arguments()[1], end) {
		return false
	}
	_, ok := decimalInteger(n.Arguments()[0])
	return ok
}
func (b *bodyScope) buffer(ns []*ast.Node) bool {
	size, buf, reader := bodyLet(ns[0]), bodyLet(ns[1]), indexedConst(ns[2])
	if size == nil || buf == nil || reader == nil || reader.Type() != nil || !b.reserve(size.Name()) || !b.reserve(buf.Name()) || !b.reserve(reader.Name()) || !bodyNew(buf.Initializer(), "Uint8Array", 1) || !plainViewCall(reader.Initializer(), 0) || !ast.IsForStatement(ns[3]) {
		return false
	}
	for _, x := range []*ast.Node{size.Initializer(), buf.Initializer().Arguments()[0]} {
		if _, ok := decimalInteger(x); !ok {
			return false
		}
	}
	read := reader.Initializer().Expression()
	if !memberOf(read, ast.KindPropertyAccessExpression) || !hasName(read.Name(), "getReader") || !b.field(read.Expression(), "body") {
		return false
	}
	loop := ns[3].AsForStatement()
	if loop.Initializer != nil || loop.Condition != nil || loop.Incrementor != nil || !ast.IsBlock(loop.Statement) || !b.copyLoop(loop.Statement.Statements(), size.Name().Text(), buf.Name().Text(), reader.Name().Text()) {
		return false
	}
	op := classWrite(ns[4])
	if op == nil || !b.request(op.Left) || !bodyNew(op.Right, "Request", 2) || !b.request(op.Right.Arguments()[0]) {
		return false
	}
	init := op.Right.Arguments()[1]
	if !ast.IsObjectLiteralExpression(init) || len(init.Properties()) != 1 {
		return false
	}
	prop := init.Properties()[0]
	return ast.IsPropertyAssignment(prop) && hasName(prop.Name(), "body") && bodySlice(recordProperty(prop), buf.Name().Text(), size.Name().Text())
}
func (b *bodyScope) copyLoop(ns []*ast.Node, size, buf, reader string) bool {
	if len(ns) != 7 {
		return false
	}
	r := streamScope{raceScope: b.raceScope}
	value := r.read(ns[0], ns[1], reader)
	off := indexedConst(ns[2])
	if value == "" || off == nil || !b.reserve(off.Name()) || off.Type() != nil || off.Initializer() == nil || !hasName(off.Initializer(), size) || !ast.IsExpressionStatement(ns[3]) || !ast.IsExpressionStatement(ns[6]) {
		return false
	}
	add := streamOp(ns[3].Expression(), ast.KindPlusEqualsToken)
	if add == nil || !hasName(add.Left, size) || !bodyLength(add.Right, value) {
		return false
	}
	limit, fail := bodyBranch(ns[4])
	length, grow := bodyBranch(ns[5])
	if limit == nil || length == nil || len(fail.Statements()) != 1 || !ast.IsReturnStatement(fail.Statements()[0]) || !b.accepts(fail.Statements()[0].Expression()) {
		return false
	}
	test, expand := streamOp(limit, ast.KindGreaterThanToken), streamOp(length, ast.KindGreaterThanToken)
	if test == nil || expand == nil || !hasName(test.Left, size) || !hasName(test.Right, b.cap) || !hasName(expand.Left, size) || !bodyLength(expand.Right, buf) || !b.grow(grow.Statements(), size, buf, off.Name().Text()) {
		return false
	}
	write := ns[6].Expression()
	return factoryCall(write, buf, "set", 2) && hasName(write.Arguments()[0], value) && hasName(write.Arguments()[1], off.Name().Text())
}
func (b *bodyScope) grow(ns []*ast.Node, size, buf, offset string) bool {
	if len(ns) != 3 || !ast.IsExpressionStatement(ns[1]) {
		return false
	}
	next := indexedConst(ns[0])
	if next == nil || next.Type() != nil || !b.reserve(next.Name()) || !bodyNew(next.Initializer(), "Uint8Array", 1) {
		return false
	}
	minCall := next.Initializer().Arguments()[0]
	if !factoryCall(minCall, "Math", "min", 2) || !hasName(minCall.Arguments()[0], b.cap) {
		return false
	}
	maxCall := minCall.Arguments()[1]
	if !factoryCall(maxCall, "Math", "max", 2) || !hasName(maxCall.Arguments()[0], size) {
		return false
	}
	mul := streamOp(maxCall.Arguments()[1], ast.KindAsteriskToken)
	if mul == nil || !bodyLength(mul.Left, buf) {
		return false
	}
	if _, ok := decimalInteger(mul.Right); !ok {
		return false
	}
	copyCall := ns[1].Expression()
	set := classWrite(ns[2])
	return factoryCall(copyCall, next.Name().Text(), "set", 1) && bodySlice(copyCall.Arguments()[0], buf, offset) && set != nil && hasName(set.Left, buf) && hasName(set.Right, next.Name().Text())
}
