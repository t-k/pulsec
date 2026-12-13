package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
)

func (b chunkBlock) block(ns []*ast.Node, depth int) (bool, bool) {
	if depth > 12 || len(ns) > 80 {
		return false, false
	}
	for i := 0; i < len(ns); i++ {
		if b.async && b.loops > 0 && i+1 < len(ns) && b.streamRead(ns[i], ns[i+1]) {
			i++
			continue
		}
		ok, stop := b.statement(ns[i], depth)
		if !ok || stop {
			return ok && i == len(ns)-1, stop
		}
	}
	return true, false
}

func (b chunkBlock) statement(n *ast.Node, depth int) (bool, bool) {
	switch n.Kind {
	case ast.KindVariableStatement:
		return b.declare(n, depth), false
	case ast.KindReturnStatement:
		if n.Expression() == nil {
			return b.expected == localVoid, true
		}
		return verifiedArgAssignable(uint64(b.expr(n.Expression(), 0)), uint64(b.expected), false), true
	case ast.KindBreakStatement:
		return b.loops > 0 && n.AsBreakStatement().Label == nil, true
	case ast.KindContinueStatement:
		return b.loops > 0 && n.AsContinueStatement().Label == nil, true
	case ast.KindIfStatement:
		return b.branch(n.AsIfStatement(), depth)
	case ast.KindForStatement:
		f := n.AsForStatement()
		return f.Initializer == nil && f.Condition == nil && f.Incrementor == nil && b.loop(nil, f.Statement, depth), false
	case ast.KindWhileStatement:
		w := n.AsWhileStatement()
		return b.loop(w.Expression, w.Statement, depth), false
	case ast.KindExpressionStatement:
		e := n.Expression()
		if ast.IsBinaryExpression(e) {
			return b.assign(e.AsBinaryExpression()), false
		}
		return b.expr(e, 0) == localVoid, false
	}
	return false, false
}

func (b chunkBlock) declare(n *ast.Node, depth int) bool {
	if n.Modifiers() != nil {
		return false
	}
	list := n.AsVariableStatement().DeclarationList
	ds := list.AsVariableDeclarationList().Declarations
	flags := list.Flags & ast.NodeFlagsBlockScoped
	if len(ds.Nodes) != 1 || ds.HasTrailingComma() || flags != ast.NodeFlagsLet && flags != ast.NodeFlagsConst {
		return false
	}
	d := ds.Nodes[0]
	if d.AsVariableDeclaration().ExclamationToken != nil {
		return false
	}
	e := d.Initializer()
	if e != nil && ast.IsArrowFunction(e) {
		// Function values must not be conflated with Promise values.
		if flags != ast.NodeFlagsConst || d.Type() != nil || b.loops != 0 || !b.bind(d.Name(), chunkVoidCallback, false) {
			return false
		}
		b.facts[d.Name().Text()] = chunkVoidCallback
		sig, ok := chunkFunction(b.scope.base.links.home, e, true)
		if !ok || !sig.async || sig.result != localVoid {
			return false
		}
		inner := b.fork()
		inner.closure = true
		inner.widenSlots(nil)
		if !inner.check(e, sig, depth+1) {
			return false
		}
		b.callbacks[d.Name().Text()] = sig
		return true
	}
	value := localUndefined
	if e != nil {
		value = b.expr(e, 0)
	}
	t := chunkType(d.Type())
	if d.Type() == nil && e != nil {
		t = value
	}
	if !verifiedArgAssignable(uint64(value), uint64(t), false) || !b.bind(d.Name(), t, flags == ast.NodeFlagsLet) || e == nil && flags != ast.NodeFlagsLet {
		return false
	}
	// TypeScript narrows an annotated binding to its initializer only when the
	// annotation is a union containing that constituent (e.g. T | undefined),
	// not when an explicit wider interface/type annotation like Uint8Array
	// widens Uint8Array<ArrayBuffer> to Uint8Array<ArrayBufferLike>.
	if d.Type() != nil && t == byteViews {
		b.facts[d.Name().Text()] = t
	} else {
		b.facts[d.Name().Text()] = value
	}
	return true
}

func (b chunkBlock) assign(op *ast.BinaryExpression) bool {
	if !ast.IsIdentifier(op.Left) {
		return false
	}
	key := op.Left.Text()
	v := b.vars[key]
	if v == nil || !v.mutable {
		return false
	}
	t := b.expr(op.Right, 0)
	switch op.OperatorToken.Kind {
	case ast.KindPlusEqualsToken:
		return b.expr(op.Left, 0) == localNumber && t == localNumber
	case ast.KindEqualsToken:
		if !verifiedAssignValid(uint64(v.kind), uint64(t), v.mutable) {
			return false
		}
		b.facts[key] = localType(verifiedAssignFlow(uint64(v.kind), uint64(b.kind(key)), uint64(t), v.mutable, false))
		return true
	}
	return false
}

func (b chunkBlock) branch(n *ast.IfStatement, depth int) (bool, bool) {
	yes, no := b.fork(), b.fork()
	if !b.condition(n.Expression, yes, no, 0) || !ast.IsBlock(n.ThenStatement) {
		return false, false
	}
	ok, yStop := yes.block(n.ThenStatement.Statements(), depth+1)
	if !ok || !yes.usedSince(b.vars) {
		return false, false
	}
	nStop := false
	if n.ElseStatement != nil {
		if !ast.IsBlock(n.ElseStatement) {
			return false, false
		}
		ok, nStop = no.block(n.ElseStatement.Statements(), depth+1)
		if !ok || !no.usedSince(b.vars) {
			return false, false
		}
	}
	b.merge(yes, no, yStop, nStop)
	return true, yStop && nStop
}

func (b chunkBlock) merge(a, c chunkBlock, aStop, cStop bool) {
	if len(b.vars) == 0 {
		return
	}
	names := make([]string, 0, len(b.vars))
	thenEnv := make([]uint64, 0, len(b.vars))
	elseEnv := make([]uint64, 0, len(b.vars))
	for name := range b.vars {
		names = append(names, name)
		thenEnv = append(thenEnv, uint64(a.kind(name)))
		elseEnv = append(elseEnv, uint64(c.kind(name)))
	}
	out := make([]uint64, len(names))
	if !verifiedJoinEnvBatch(thenEnv, elseEnv, out, uint32(len(names)), !aStop, !cStop) {
		return
	}
	for i, name := range names {
		b.facts[name] = localType(out[i])
	}
}

func (b chunkBlock) condition(n *ast.Node, yes, no chunkBlock, depth int) bool {
	if depth > 12 {
		return false
	}
	if ast.IsPrefixUnaryExpression(n) && n.AsPrefixUnaryExpression().Operator == ast.KindExclamationToken {
		return b.condition(n.AsPrefixUnaryExpression().Operand, no, yes, depth+1)
	}
	if p := streamOp(n, ast.KindAmpersandAmpersandToken); p != nil {
		leftNo, rightNo := no.fork(), no.fork()
		if !b.condition(p.Left, yes, leftNo, depth+1) || !yes.condition(p.Right, yes, rightNo, depth+1) {
			return false
		}
		no.merge(leftNo, rightNo, false, false)
		return true
	}
	if ast.IsIdentifier(n) {
		full := b.expr(n, 0)
		if full == localNumber || full == localBoolean {
			return true
		}
		if !full.fits(byteViews | byteBuffer | chunkStream | localNull | localUndefined) {
			return false
		}
		nullish := localNull.join(localUndefined)
		yes.facts[n.Text()] = full.exclude(nullish)
		no.facts[n.Text()] = full.intersect(nullish)
		return true
	}
	if ast.IsBinaryExpression(n) {
		op := n.AsBinaryExpression()
		if (op.OperatorToken.Kind == ast.KindExclamationEqualsEqualsToken || op.OperatorToken.Kind == ast.KindEqualsEqualsEqualsToken) && b.expr(op.Right, 0) == localNumber &&
			ast.IsPropertyAccessExpression(op.Left) && op.Left.AsPropertyAccessExpression().QuestionDotToken != nil && hasName(op.Left.Name(), "byteLength") && ast.IsIdentifier(op.Left.Expression()) {
			id := op.Left.Expression()
			if t := b.expr(id, 0); t.fits(byteViews|byteBuffer|localNull|localUndefined) && !t.disjoint(byteViews|byteBuffer) {
				target := yes
				if op.OperatorToken.Kind == ast.KindExclamationEqualsEqualsToken {
					target = no
				}
				target.facts[id.Text()] = t.exclude(localNull.join(localUndefined))
				return true
			}
			return false
		}
	}
	return b.expr(n, 0) == localBoolean
}

// Collect variables directly assigned inside a loop body (excluding nested functions).
func directLoopWrites(n *ast.Node, out map[string]bool) {
	if n == nil || ast.IsArrowFunction(n) || ast.IsFunctionExpression(n) || ast.IsFunctionDeclaration(n) {
		return
	}
	if ast.IsBinaryExpression(n) {
		op := n.AsBinaryExpression()
		if (op.OperatorToken.Kind == ast.KindEqualsToken || op.OperatorToken.Kind == ast.KindPlusEqualsToken) && ast.IsIdentifier(op.Left) {
			out[op.Left.Text()] = true
		}
	}
	n.ForEachChild(func(child *ast.Node) bool {
		directLoopWrites(child, out)
		return false
	})
}

func (b chunkBlock) loop(cond, stmt *ast.Node, depth int) bool {
	if !ast.IsBlock(stmt) || b.loops >= 3 {
		return false
	}
	writes := map[string]bool{}
	directLoopWrites(stmt, writes)
	inner := b.fork()
	inner.widenSlots(writes)
	inner.loops++
	if cond != nil {
		no := inner.fork()
		if !inner.condition(cond, inner, no, 0) {
			return false
		}
	}
	ok, _ := inner.block(stmt.Statements(), depth+1)
	b.widenSlots(writes)
	return ok && inner.usedSince(b.vars)
}

// A direct guard on done is required before exposing the read value.
// Reuse the same destructuring contract as the compression stream path.
func (b chunkBlock) streamRead(read, guard *ast.Node) bool {
	if !ast.IsVariableStatement(read) || !ast.IsIfStatement(guard) {
		return false
	}
	list := read.AsVariableStatement().DeclarationList
	ds := list.AsVariableDeclarationList().Declarations.Nodes
	if len(ds) != 1 || ds[0].Initializer() == nil || !ast.IsAwaitExpression(ds[0].Initializer()) {
		return false
	}
	call := ds[0].Initializer().Expression()
	if !plainViewCall(call, 0) || !memberOf(call.Expression(), ast.KindIdentifier) {
		return false
	}
	recv := call.Expression().Expression()
	if b.kind(recv.Text()) != chunkReader {
		return false
	}
	names := map[string]bool{}
	for key := range b.vars {
		names[key] = true
	}
	s := streamScope{raceScope: raceScope{names: names}}
	value := s.read(read, guard, recv.Text())
	if value == "" || !b.scope.available(value) || !b.scope.available(guard.AsIfStatement().Expression.Text()) {
		return false
	}
	b.vars[recv.Text()].used = true
	b.vars[value] = &localBinding{kind: byteView}
	b.facts[value] = byteView
	doneName := guard.AsIfStatement().Expression.Text()
	b.vars[doneName] = &localBinding{kind: localBoolean, used: true}
	b.facts[doneName] = localBoolean
	return true
}
