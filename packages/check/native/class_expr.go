package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"strconv"
	"strings"
)

func (b classBody) field(n *ast.Node) *classBinding {
	if !ast.IsPropertyAccessExpression(n) || n.AsPropertyAccessExpression().QuestionDotToken != nil || n.Expression().Kind != ast.KindThisKeyword || !ast.IsPrivateIdentifier(n.Name()) {
		return nil
	}
	return b.fields[n.Name().Text()]
}

func (b classBody) assign(op *ast.BinaryExpression) bool {
	if op.OperatorToken.Kind != ast.KindEqualsToken {
		return false
	}
	if v := b.field(op.Left); v != nil {
		if !b.argument(v.typ, op.Right, 0) {
			return false
		}
		v.ready = true
		return true
	}
	if !ast.IsElementAccessExpression(op.Left) || op.Left.AsElementAccessExpression().QuestionDotToken != nil {
		return false
	}
	return b.argument(b.expr(op.Left, 0), op.Right, 0)
}

func (b classBody) declare(stmt *ast.Node) bool {
	if stmt.Modifiers() != nil {
		return false
	}
	list := stmt.AsVariableStatement().DeclarationList
	ds := list.AsVariableDeclarationList().Declarations
	if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst || len(ds.Nodes) != 1 || ds.HasTrailingComma() {
		return false
	}
	d := ds.Nodes[0]
	if d.Initializer() == nil || d.AsVariableDeclaration().ExclamationToken != nil {
		return false
	}
	if ast.IsArrayBindingPattern(d.Name()) {
		items := d.Name().Elements()
		if d.Type() != nil || len(items) != 1 || !ast.IsBindingElement(items[0]) {
			return false
		}
		el := items[0].AsBindingElement()
		return el.PropertyName == nil && el.DotDotDotToken == nil && el.Initializer == nil && b.bind(items[0].Name(), b.slot(b.expr(d.Initializer(), 0), 0))
	}
	t := b.annotation(d.Type())
	return t.kind != 0 && b.argument(t, d.Initializer(), 0) && b.bind(d.Name(), t)
}

// Array literals receive the expected tuple type before element inference.
// A whole spread preserves the original tuple, including optional slots.
func (b classBody) argument(t classType, n *ast.Node, depth int) bool {
	if depth > 32 || t.kind == 0 {
		return false
	}
	if ast.IsArrayLiteralExpression(n) {
		items := n.Elements()
		slots := t.tuple()
		if len(slots) == 0 {
			return false
		}
		if len(items) == 1 && ast.IsSpreadElement(items[0]) {
			return b.accepts(t, b.expr(items[0].Expression(), depth+1))
		}
		if len(items) > len(slots) {
			return false
		}
		for i, slot := range slots {
			if i >= len(items) {
				if slot.QuestionToken() == nil {
					return false
				}
				continue
			}
			if !b.argument(b.slot(t, i), items[i], depth+1) {
				return false
			}
		}
		return true
	}
	return b.accepts(t, b.expr(n, depth+1))
}

func (b classBody) expr(n *ast.Node, depth int) classType {
	if depth > 32 || n == nil {
		return classType{}
	}
	switch n.Kind {
	case ast.KindIdentifier:
		if v := b.vars[n.Text()]; v != nil {
			v.read = true
			return v.typ
		}
	case ast.KindTrueKeyword, ast.KindFalseKeyword:
		return classType{kind: classBool}
	case ast.KindStringLiteral:
		return classType{kind: classString}
	case ast.KindThisKeyword:
		return classType{kind: classThis}
	case ast.KindPropertyAccessExpression:
		if v := b.field(n); v != nil && v.ready {
			v.read = true
			return v.typ
		}
		if n.AsPropertyAccessExpression().QuestionDotToken != nil && ast.IsIdentifier(n.Name()) {
			return b.property(b.expr(n.Expression(), depth+1), n.Name().Text())
		}
	case ast.KindElementAccessExpression:
		e := n.AsElementAccessExpression()
		if e.QuestionDotToken == nil && ast.IsNumericLiteral(e.ArgumentExpression) {
			index, err := strconv.Atoi(e.ArgumentExpression.Text())
			if err == nil {
				return b.slot(b.expr(e.Expression, depth+1), index)
			}
		}
	case ast.KindAwaitExpression:
		if b.async {
			v := b.expr(n.Expression(), depth+1)
			if v.promise {
				v.promise = false
				return v
			}
		}
	case ast.KindCallExpression:
		return b.call(n, depth+1)
	case ast.KindArrowFunction:
		if n.Modifiers() != nil || n.TypeParameterList() != nil || len(n.Parameters()) != 0 || n.Type() != nil || !ast.IsBlock(n.Body()) {
			break
		}
		arrow := n.AsArrowFunction().EqualsGreaterThanToken
		if arrow == nil || strings.ContainsAny(b.links.home.Text()[arrow.Pos():arrow.End()], "\r\n\u2028\u2029") {
			break
		}
		stmts := n.Body().AsBlock().Statements.Nodes
		if len(stmts) != 1 || !ast.IsThrowStatement(stmts[0]) {
			break
		}
		e := stmts[0].Expression()
		if e != nil && ast.IsNewExpression(e) && ast.IsIdentifier(e.Expression()) && (hasName(e.Expression(), "TypeError") || b.links.stringConstructor(b.links.resolve(b.links.home, e.Expression().Text(), true), b.classGlobals)) && e.TypeArgumentList() == nil && len(e.Arguments()) == 1 && ast.IsStringLiteral(e.Arguments()[0]) {
			return classType{kind: classCallback}
		}
	}
	return classType{}
}

func (b classBody) call(n *ast.Node, depth int) classType {
	if depth > 32 || !ast.IsIdentifier(n.Expression()) || n.TypeArgumentList() != nil || n.AsCallExpression().QuestionDotToken != nil {
		return classType{}
	}
	fn := b.links.resolve(b.links.home, n.Expression().Text(), true)
	if fn == nil || !ast.IsFunctionDeclaration(fn) || fn.TypeParameterList() != nil || fn.Type() == nil || len(n.Arguments()) > len(fn.Parameters()) {
		return classType{}
	}
	for i, p := range fn.Parameters() {
		if !ast.IsIdentifier(p.Name()) || p.AsParameterDeclaration().DotDotDotToken != nil {
			return classType{}
		}
		if i >= len(n.Arguments()) {
			if p.QuestionToken() == nil && p.Initializer() == nil {
				return classType{}
			}
			continue
		}
		if classLiteralArgument(p.Type(), n.Arguments()[i]) {
			continue
		}
		t := b.annotation(p.Type())
		t.optional = t.optional || p.QuestionToken() != nil || p.Initializer() != nil
		if !b.argument(t, n.Arguments()[i], depth+1) {
			return classType{}
		}
	}
	if fn.Type().Kind == ast.KindTypePredicate {
		pred := fn.Type().AsTypePredicateNode()
		if pred.AssertsModifier != nil && len(n.Arguments()) > 0 && hasName(pred.ParameterName, fn.Parameters()[0].Name().Text()) && b.annotation(pred.Type).kind == classBytes && ast.IsIdentifier(n.Arguments()[0]) && b.expr(n.Arguments()[0], depth+1) == (classType{kind: classBytes}) {
			return classType{kind: classVoid}
		}
		return classType{}
	}
	return b.annotation(fn.Type())
}
