package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
)

// Constructor messages may interpolate any of these types. The message
// itself must be a string, and join requires a proven array receiver.
type messageType uint8

const (
	msgString messageType = 1 << iota
	msgNumber
	msgObject
	msgRegexp
	msgNull
	msgList
)

func messageAnnotation(n *ast.Node) messageType {
	var result messageType
	for _, part := range alternatives(n) {
		switch part.Kind {
		case ast.KindStringKeyword:
			result = messageType(verifiedJoin(uint64(result), uint64(msgString)))
		case ast.KindNumberKeyword:
			result = messageType(verifiedJoin(uint64(result), uint64(msgNumber)))
		case ast.KindObjectKeyword:
			result = messageType(verifiedJoin(uint64(result), uint64(msgObject)))
		case ast.KindLiteralType:
			if part.AsLiteralTypeNode().Literal.Kind != ast.KindNullKeyword {
				return 0
			}
			result = messageType(verifiedJoin(uint64(result), uint64(msgNull)))
		case ast.KindTypeReference:
			if simpleTypeName(part) != "RegExp" {
				return 0
			}
			result = messageType(verifiedJoin(uint64(result), uint64(msgRegexp)))
		default:
			if part.Kind == ast.KindTypeOperator && part.AsTypeOperatorNode().Operator == ast.KindReadonlyKeyword {
				part = part.AsTypeOperatorNode().Type
			}
			if !ast.IsArrayTypeNode(part) || part.AsArrayTypeNode().ElementType.Kind != ast.KindStringKeyword {
				return 0
			}
			result = messageType(verifiedJoin(uint64(result), uint64(msgList)))
		}
	}
	return result
}

type messageArg struct {
	kind messageType
	used bool
}
type messageScope map[string]*messageArg

func (s messageScope) read(n *ast.Node, narrow string) messageType {
	if !ast.IsIdentifier(n) {
		return 0
	}
	v := s[n.Text()]
	if v == nil {
		return 0
	}
	v.used = true
	if n.Text() == narrow {
		return msgList
	}
	return v.kind
}
func (s messageScope) expr(n *ast.Node, narrow string, depth int) messageType {
	if depth > 24 {
		return 0
	}
	switch n.Kind {
	case ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral:
		return msgString
	case ast.KindIdentifier:
		return s.read(n, narrow)
	case ast.KindTemplateExpression:
		for _, span := range n.AsTemplateExpression().TemplateSpans.Nodes {
			if s.expr(span.AsTemplateSpan().Expression, narrow, depth+1) == 0 {
				return 0
			}
		}
		return msgString
	case ast.KindCallExpression:
		if !plainViewCall(n, 1) || !memberOf(n.Expression(), ast.KindIdentifier) {
			return 0
		}
		fn, arg := n.Expression(), n.Arguments()[0]
		if hasName(fn.Expression(), "JSON") && hasName(fn.Name(), "stringify") && s.read(arg, narrow) != 0 {
			return msgString
		}
		if hasName(fn.Name(), "join") && s.read(fn.Expression(), narrow) == msgList && ast.IsStringLiteral(arg) {
			return msgString
		}
	case ast.KindConditionalExpression:
		c := n.AsConditionalExpression()
		guard := c.Condition
		yes := narrow
		if plainViewCall(guard, 1) && memberOf(guard.Expression(), ast.KindIdentifier) && hasName(guard.Expression().Expression(), "Array") && hasName(guard.Expression().Name(), "isArray") {
			id := guard.Arguments()[0]
			if s.read(id, narrow)&msgList == 0 {
				return 0
			}
			yes = id.Text()
		} else if s.read(guard, narrow) == 0 {
			return 0
		}
		a, b := s.expr(c.WhenTrue, yes, depth+1), s.expr(c.WhenFalse, narrow, depth+1)
		if a != 0 && b != 0 {
			return a | b
		}
	}
	return 0
}
func messageClass(n *ast.Node) bool {
	clauses := n.AsClassDeclaration().HeritageClauses
	if n.TypeParameterList() != nil || clauses == nil || len(clauses.Nodes) != 1 || len(n.Members()) != 1 {
		return false
	}
	bases := ast.GetExtendsHeritageClauseElements(n)
	if len(bases) != 1 || !ast.IsExpressionWithTypeArguments(bases[0]) || !hasName(bases[0].Expression(), "Error") || bases[0].TypeArgumentList() != nil || clauses.Nodes[0].AsHeritageClause().Types.HasTrailingComma() {
		return false
	}
	ctor := n.Members()[0]
	if !ast.IsConstructorDeclaration(ctor) || ctor.Modifiers() != nil || ctor.Body() == nil || ctor.TypeParameterList() != nil || ctor.Type() != nil {
		return false
	}
	s := messageScope{}
	for _, p := range ctor.Parameters() {
		if !plainParameter(p) || p.Initializer() != nil || !messageName(p.Name()) || s[p.Name().Text()] != nil {
			return false
		}
		t := messageAnnotation(p.Type())
		if t == 0 {
			return false
		}
		s[p.Name().Text()] = &messageArg{kind: t}
	}
	body := ctor.Body().AsBlock().Statements.Nodes
	if len(body) == 0 || len(body) > 2 || !ast.IsExpressionStatement(body[0]) {
		return false
	}
	call := body[0].Expression()
	if !plainViewCall(call, 1) || call.Expression().Kind != ast.KindSuperKeyword || s.expr(call.Arguments()[0], "", 0) != msgString {
		return false
	}
	if len(body) == 2 {
		if !ast.IsExpressionStatement(body[1]) || !ast.IsBinaryExpression(body[1].Expression()) {
			return false
		}
		assign := body[1].Expression().AsBinaryExpression()
		if assign.OperatorToken.Kind != ast.KindEqualsToken || !memberOf(assign.Left, ast.KindThisKeyword) || !hasName(assign.Left.Name(), "name") || s.expr(assign.Right, "", 0) != msgString {
			return false
		}
	}
	for _, a := range s {
		if !a.used {
			return false
		}
	}
	return true
}
func messageName(n *ast.Node) bool {
	if !localIdentifier(n) {
		return false
	}
	switch n.Text() {
	case "Error", "RegExp", "JSON", "Array", "string", "number", "boolean", "object", "symbol", "unknown", "never", "any", "undefined", "bigint", "globalThis":
		return false
	}
	return true
}
func messageRecord(n *ast.Node) bool {
	if n.TypeParameterList() != nil || !ast.IsTypeLiteralNode(n.Type()) {
		return false
	}
	seen := map[string]bool{}
	index := false
	for _, m := range n.Type().Members() {
		if m.Modifiers() != nil || m.Type() == nil {
			return false
		}
		if ast.IsIndexSignatureDeclaration(m) {
			if index || len(m.Parameters()) != 1 || m.ParameterList().HasTrailingComma() || m.Type().Kind != ast.KindUnknownKeyword {
				return false
			}
			p := m.Parameters()[0]
			if !plainParameter(p) || p.Initializer() != nil || !localIdentifier(p.Name()) || p.Type().Kind != ast.KindStringKeyword {
				return false
			}
			index = true
		} else if ast.IsPropertySignatureDeclaration(m) && ast.IsIdentifier(m.Name()) && !seen[m.Name().Text()] && m.Initializer() == nil && messageAnnotation(m.Type()) != 0 {
			seen[m.Name().Text()] = true
		} else {
			return false
		}
	}
	return true
}
func errorFamily(l classLinks, names standardNames) bool {
	f := l.home
	nodes := f.Statements.Nodes
	if len(nodes) == 0 || len(nodes) > 128 || !ast.IsClassDeclaration(nodes[0]) || !names.exclude || names.globals == nil || l.program.Options().GetEmitScriptTarget() < core.ScriptTargetES2020 || len(f.Diagnostics()) != 0 || !safeModuleText(f.Text()) || !names.globals.emptyErrorBase() {
		return false
	}
	for _, key := range []string{"JSON", "Array", "ReadonlyArray", "ArrayConstructor", "RegExp"} {
		if !names.globals.unmodified(key) {
			return false
		}
	}
	exports := map[string]bool{}
	for _, n := range nodes {
		if ast.IsExportDeclaration(n) {
			d := n.AsExportDeclaration()
			if n.Modifiers() != nil || !d.IsTypeOnly || d.Attributes != nil || d.ExportClause == nil {
				return false
			}
			target := localTarget(l.program, f, d.ModuleSpecifier, l.augmented)
			if target == nil || !forwardNamed(l, target, d, exports) {
				return false
			}
			continue
		}
		if !onlyModifier(n, ast.KindExportKeyword) || n.Name() == nil || !messageName(n.Name()) || exports[n.Name().Text()] {
			return false
		}
		exports[n.Name().Text()] = true
		switch n.Kind {
		case ast.KindClassDeclaration:
			if !messageClass(n) {
				return false
			}
		case ast.KindTypeAliasDeclaration:
			if !messageRecord(n) {
				return false
			}
		case ast.KindEnumDeclaration:
			keys := map[string]bool{}
			for _, m := range n.Members() {
				if !ast.IsIdentifier(m.Name()) || keys[m.Name().Text()] || m.Initializer() == nil || !ast.IsStringLiteral(m.Initializer()) {
					return false
				}
				keys[m.Name().Text()] = true
			}
		default:
			return false
		}
	}
	return true
}
