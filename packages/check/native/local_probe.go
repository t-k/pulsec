package main

import "github.com/microsoft/typescript-go/internal/ast"

func localProbe(links classLinks, names standardNames, fn *ast.Node) bool {
	f := links.home
	if fn.Name() == nil || !localIdentifier(fn.Name()) || !onlyModifier(fn, ast.KindExportKeyword) || fn.AsFunctionDeclaration().AsteriskToken != nil || fn.TypeParameterList() != nil || len(fn.Parameters()) != 1 || fn.Type() == nil || fn.Type().Kind != ast.KindBooleanKeyword || fn.Body() == nil {
		return false
	}
	p := fn.Parameters()[0]
	if p.Modifiers() != nil || p.AsParameterDeclaration().DotDotDotToken != nil || p.Initializer() != nil || p.Type() == nil || p.Type().Kind != ast.KindObjectKeyword || !localIdentifier(p.Name()) {
		return false
	}
	if names.globals == nil || !names.globals.unmodified("globalThis") || f.Locals["globalThis"] != nil || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 {
		return false
	}
	kind := localOpaque
	if p.QuestionToken() != nil {
		kind = kind.join(localUndefined)
	}
	b := localBlock{probe: true, program: localProgram{file: f, links: links}, vars: map[string]*localBinding{}, result: localBoolean}
	return b.bind(p.Name(), &localBinding{kind: kind}) && b.block(fn.Body(), true) && b.usedSince(nil)
}

// A dynamic binding can be inspected or asserted. It does not establish a
// boolean result by itself, even when its source is explicitly cast to any.
func (b localBlock) runtimeBindings(pattern, v *ast.Node) bool {
	if !ast.IsAsExpression(v) || v.Type().Kind != ast.KindAnyKeyword || !hasName(v.Expression(), "globalThis") {
		return false
	}
	for _, e := range pattern.Elements() {
		if !ast.IsBindingElement(e) || e.AsBindingElement().PropertyName != nil || e.AsBindingElement().DotDotDotToken != nil || e.Initializer() != nil || !b.bind(e.Name(), &localBinding{kind: localRuntime}) {
			return false
		}
	}
	return len(pattern.Elements()) != 0
}
func (b localBlock) probeExpr(n *ast.Node, depth int) localType {
	sub := func(x *ast.Node) localType { return b.expr(x, depth+1) }
	switch n.Kind {
	case ast.KindTrueKeyword, ast.KindFalseKeyword:
		return localBoolean
	case ast.KindIdentifier:
		if v := b.vars[n.Text()]; v != nil && !v.pending {
			v.used = true
			return v.kind
		}
	case ast.KindParenthesizedExpression:
		return sub(n.Expression())
	case ast.KindPropertyAccessExpression:
		if ast.IsIdentifier(n.Name()) && sub(n.Expression()) == localRuntime {
			return localRuntime
		}
	case ast.KindAsExpression:
		if n.Type().Kind == ast.KindBooleanKeyword && sub(n.Expression()) == localRuntime {
			return localBoolean
		}
	case ast.KindPrefixUnaryExpression:
		op := n.AsPrefixUnaryExpression()
		if op.Operator == ast.KindExclamationToken && sub(op.Operand) == localBoolean {
			return localBoolean
		}
	case ast.KindConditionalExpression:
		c := n.AsConditionalExpression()
		if sub(c.Condition) == localBoolean && sub(c.WhenTrue) == localBoolean && sub(c.WhenFalse) == localBoolean {
			return localBoolean
		}
	case ast.KindBinaryExpression:
		op := n.AsBinaryExpression()
		switch op.OperatorToken.Kind {
		case ast.KindEqualsEqualsEqualsToken, ast.KindExclamationEqualsEqualsToken:
			if ast.IsTypeOfExpression(op.Left) && sub(op.Left.Expression()) == localRuntime && ast.IsStringLiteral(op.Right) && op.Right.Text() == "boolean" {
				return localBoolean
			}
		case ast.KindQuestionQuestionToken:
			if ast.IsPropertyAccessExpression(op.Left) && sub(op.Left) == localRuntime && ast.IsObjectLiteralExpression(op.Right) && len(op.Right.Properties()) == 0 {
				return localRuntime
			}
		case ast.KindInKeyword:
			if ast.IsStringLiteral(op.Left) && sub(op.Right).fits(localOpaque|localRuntime) {
				return localBoolean
			}
		case ast.KindAmpersandAmpersandToken:
			// Limit truthiness narrowing to the RHS. The conjunction itself may
			// still produce undefined and is only safe as a branch condition.
			if ast.IsIdentifier(op.Left) && ast.IsIfStatement(n.Parent) && n.Parent.AsIfStatement().Expression == n && sub(op.Left).fits(localOpaque|localUndefined) {
				v := b.vars[op.Left.Text()]
				saved := v.kind
				v.kind = localOpaque
				right := sub(op.Right)
				v.kind = saved
				if right == localBoolean {
					return localBoolean
				}
			}
		}
	}
	return 0
}
