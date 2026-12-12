package main

import "github.com/microsoft/typescript-go/internal/ast"

func walkArrow(fn *ast.Node, count int) bool {
	if !ast.IsArrowFunction(fn) || fn.Modifiers() != nil || fn.TypeParameterList() != nil || len(fn.Parameters()) != count {
		return false
	}
	for _, p := range fn.Parameters() {
		if p.Modifiers() != nil || p.Type() != nil || p.Initializer() != nil || p.QuestionToken() != nil || p.AsParameterDeclaration().DotDotDotToken != nil || !localIdentifier(p.Name()) {
			return false
		}
	}
	return true
}

func (b walkBlock) callback(fn *ast.Node, param, result walkKind, depth int) bool {
	count := 1
	if param == walkAny && ast.IsArrowFunction(fn) && len(fn.Parameters()) == 2 {
		count = 2
	}
	if !walkArrow(fn, count) || fn.Type() != nil && (result != walkBool || fn.Type().Kind != ast.KindBooleanKeyword) {
		return false
	}
	child := b.child()
	child.result = result
	child.writes = nil
	if !child.bind(fn.Parameters()[0].Name(), param) || count == 2 && !child.bind(fn.Parameters()[1].Name(), walkNumber) {
		return false
	}
	return child.body(fn.Body(), depth+1)
}

func (b walkBlock) call(n *ast.Node, depth int) walkKind {
	if depth > 40 || n.TypeArgumentList() != nil {
		return 0
	}
	fn, args := n.Expression(), n.Arguments()
	sub := func(v *ast.Node) walkKind { return b.expr(v, depth+1) }
	if n.AsCallExpression().QuestionDotToken != nil {
		if len(args) == 0 && memberOf(fn, ast.KindCallExpression) && hasName(fn.Name(), b.keys) && sub(fn.Expression()) == walkAPI {
			return walkMaybeStrings
		}
		return 0
	}
	if ast.IsIdentifier(fn) {
		if fn.Text() == "Boolean" && len(args) == 1 {
			e := args[0]
			if ast.IsBinaryExpression(e) {
				op := e.AsBinaryExpression()
				if op.OperatorToken.Kind == ast.KindAmpersandAmpersandToken && sub(op.Left) == walkUnknown && ast.IsBinaryExpression(op.Right) {
					test := op.Right.AsBinaryExpression()
					if test.OperatorToken.Kind == ast.KindEqualsEqualsEqualsToken && ast.IsTypeOfExpression(test.Left) && sub(test.Left.Expression()) == walkUnknown && ast.IsStringLiteral(test.Right) && test.Right.Text() == "object" {
						return walkBool
					}
				}
			}
		}
		if b.vars[fn.Text()] == walkEmit && len(args) == 2 && sub(args[0]) == walkString && sub(args[1]) == walkAny {
			return walkVoid
		}
		switch b.funcs[fn.Text()] {
		case walkObject, walkRule, walkSpecific:
			if len(args) == 1 {
				k := sub(args[0])
				if k == walkAny || k == walkUnknown {
					return walkBool
				}
			}
		case walkCheck:
			if len(args) == 3 && sub(args[2]) == walkEmit {
				a, v := sub(args[0]), sub(args[1])
				if (a == walkRule || a == walkAny) && (v == walkList || v == walkAny) {
					return walkBool
				}
			}
		case walkNames:
			if len(args) == 1 && sub(args[0]) == walkAny {
				return walkStrings
			}
		case walkCollect:
			if len(args) == 2 {
				k := sub(args[0])
				if k == walkList && ast.IsIdentifier(args[1]) && b.funcs[args[1].Text()] == walkNames {
					return walkStrings
				}
				if k == walkKeys && b.callback(args[1], walkKey, walkStrings, depth) {
					return walkStrings
				}
			}
		}
		return 0
	}
	if ast.IsElementAccessExpression(fn) && len(args) == 0 && sub(fn) == walkMethod {
		return walkAPI
	}
	if !ast.IsPropertyAccessExpression(fn) || fn.AsPropertyAccessExpression().QuestionDotToken != nil || !ast.IsIdentifier(fn.Name()) {
		return 0
	}
	obj, key := fn.Expression(), fn.Name().Text()
	if hasName(obj, "Object") {
		if key == "is" && len(args) == 2 && sub(args[0]) == walkAny && sub(args[1]) == walkAny {
			return walkBool
		}
		if key == "keys" && len(args) == 1 && sub(args[0]) == walkHits {
			return walkStrings
		}
	}
	if hasName(obj, "Reflect") && key == "ownKeys" && len(args) == 1 && sub(args[0]) == walkAny {
		return walkKeys
	}
	if hasName(obj, "Array") && key == "isArray" && len(args) == 1 && sub(args[0]) == walkAny {
		return walkBool
	}
	if key == "push" && len(args) == 1 && ast.IsIdentifier(obj) && b.writes != nil {
		k := b.vars[obj.Text()]
		a := sub(args[0])
		if k == walkPending && a == walkAny {
			b.writes[obj.Text()] = true
			return walkVoid
		}
		if k == walkRuleList && a == walkRule {
			return walkVoid
		}
	}
	switch sub(obj) {
	case walkAPI:
		if key == b.apply && len(args) == 1 && sub(args[0]) == walkAny {
			return walkAnswer
		}
	case walkStrings:
		if key == "forEach" && len(args) == 1 && b.callback(args[0], walkString, walkVoid, depth) {
			return walkVoid
		}
	case walkKeys:
		if key == "every" && len(args) == 1 && b.callback(args[0], walkKey, walkBool, depth) {
			return walkBool
		}
	case walkList:
		switch key {
		case "keys":
			if len(args) == 0 {
				return walkIterator
			}
		case "every":
			if len(args) == 1 && b.callback(args[0], walkAny, walkBool, depth) {
				return walkBool
			}
		case "slice":
			if len(args) <= 2 {
				for _, a := range args {
					if sub(a) != walkNumber {
						return 0
					}
				}
				return walkList
			}
		}
	}
	return 0
}
