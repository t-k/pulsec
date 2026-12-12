package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
)

// The zero type represents an unsupported expression, never a wildcard.
type flowType uint8

const (
	flowInvalid flowType = iota
	flowString
	flowNumber
	flowBool
	flowDynamic
	flowStrings
	flowBag
	flowLists
	flowFunctions
)

func recordType(n *ast.Node) flowType {
	if n == nil || !ast.IsTypeReferenceNode(n) || !hasName(n.AsTypeReferenceNode().TypeName, "Record") || len(n.TypeArguments()) != 2 || n.TypeArguments()[0].Kind != ast.KindStringKeyword {
		return flowInvalid
	}
	v := n.TypeArguments()[1]
	switch {
	case v.Kind == ast.KindAnyKeyword:
		return flowBag
	case v.Kind == ast.KindArrayType && v.AsArrayTypeNode().ElementType.Kind == ast.KindStringKeyword:
		return flowLists
	case simpleTypeName(v) == "Function":
		return flowFunctions
	}
	return flowInvalid
}

func recordLiteral(n *ast.Node, t flowType) bool {
	if !ast.IsObjectLiteralExpression(n) || t != flowLists && t != flowFunctions {
		return false
	}
	seen := map[string]bool{}
	for _, m := range n.Properties() {
		if t != flowLists || !ast.IsPropertyAssignment(m) || m.AsPropertyAssignment().Type != nil || m.AsPropertyAssignment().PostfixToken != nil || !ast.IsIdentifier(m.Name()) && !ast.IsStringLiteral(m.Name()) || !ast.IsArrayLiteralExpression(m.Initializer()) {
			return false
		}
		key := m.Name().Text()
		if seen[key] || strings.HasPrefix(key, "__") {
			return false
		}
		seen[key] = true
		for _, item := range m.Initializer().AsArrayLiteralExpression().Elements.Nodes {
			if !ast.IsStringLiteral(item) {
				return false
			}
		}
	}
	return true
}

// A second comparison may depend on a narrowed literal from the first.
type recordFlow struct {
	compared        bool
	globals, params map[string]flowType
	used            map[string]bool
}

func (s *recordFlow) expr(n *ast.Node, depth int) flowType {
	if n == nil || depth > 32 {
		return flowInvalid
	}
	sub := func(x *ast.Node) flowType { return s.expr(x, depth+1) }
	switch n.Kind {
	case ast.KindIdentifier:
		if t := s.params[n.Text()]; t != flowInvalid {
			s.used[n.Text()] = true
			return t
		}
		return s.globals[n.Text()]
	case ast.KindStringLiteral:
		return flowString
	case ast.KindNumericLiteral:
		return flowNumber
	case ast.KindTrueKeyword, ast.KindFalseKeyword:
		return flowBool
	case ast.KindPropertyAccessExpression:
		if !ast.IsIdentifier(n.Name()) || n.AsPropertyAccessExpression().QuestionDotToken != nil {
			return flowInvalid
		}
		switch sub(n.Expression()) {
		case flowBag:
			switch n.Name().Text() {
			case "toString", "toLocaleString", "valueOf", "constructor", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable":
				return flowInvalid
			}
			if !strings.HasPrefix(n.Name().Text(), "__") {
				return flowDynamic
			}
		case flowStrings:
			if n.Name().Text() == "length" {
				return flowNumber
			}
		}
	case ast.KindElementAccessExpression:
		a := n.AsElementAccessExpression()
		if a.QuestionDotToken == nil && ast.IsIdentifier(a.ArgumentExpression) && sub(a.ArgumentExpression) == flowString {
			switch sub(a.Expression) {
			case flowLists:
				return flowStrings
			case flowBag:
				return flowDynamic
			}
		}
	case ast.KindBinaryExpression:
		b := n.AsBinaryExpression()
		left, right := sub(b.Left), sub(b.Right)
		switch b.OperatorToken.Kind {
		case ast.KindGreaterThanToken, ast.KindLessThanToken:
			if left == flowNumber && right == flowNumber {
				return flowBool
			}
		case ast.KindEqualsEqualsEqualsToken, ast.KindExclamationEqualsEqualsToken:
			if !s.compared && ast.IsStringLiteral(b.Right) && (left == flowDynamic || left == flowString && ast.IsIdentifier(b.Left)) {
				s.compared = true
				return flowBool
			}
		case ast.KindAmpersandAmpersandToken:
			if left == flowBool && right == flowBool {
				return flowBool
			}
		case ast.KindInKeyword:
			if ast.IsStringLiteral(b.Left) && right == flowBag {
				return flowBool
			}
		}
	}
	return flowInvalid
}

func (s recordFlow) body(n *ast.Node) bool {
	if !ast.IsBlock(n) {
		return s.expr(n, 0) == flowBool
	}
	stmts := n.AsBlock().Statements.Nodes
	if len(stmts) == 2 && ast.IsIfStatement(stmts[0]) {
		branch := stmts[0].AsIfStatement()
		if branch.ElseStatement != nil || s.expr(branch.Expression, 0) != flowBool || !ast.IsBlock(branch.ThenStatement) {
			return false
		}
		body := branch.ThenStatement.AsBlock().Statements.Nodes
		if len(body) != 1 || !ast.IsReturnStatement(body[0]) || s.expr(body[0].Expression(), 0) != flowBool {
			return false
		}
		stmts = stmts[1:]
	}
	return len(stmts) == 1 && ast.IsReturnStatement(stmts[0]) && s.expr(stmts[0].Expression(), 0) == flowBool
}

func (s recordFlow) arrow(l classLinks, fn *ast.Node) bool {
	if fn.Modifiers() != nil || fn.TypeParameterList() != nil || fn.Type() == nil || fn.Type().Kind != ast.KindBooleanKeyword {
		return false
	}
	s.params = map[string]flowType{}
	s.used = map[string]bool{}
	for _, p := range fn.Parameters() {
		if !plainParameter(p) || p.Initializer() != nil {
			return false
		}
		name := p.Name().Text()
		if !validBinding(name) || s.params[name] != flowInvalid || name == "Record" || name == "Function" {
			return false
		}
		switch p.Type().Kind {
		case ast.KindStringKeyword:
			s.params[name] = flowString
		case ast.KindBooleanKeyword:
			s.params[name] = flowBool
		default:
			if simpleTypeName(p.Type()) == "" {
				return false
			}
			d := l.named(p.Type())
			if d == nil || !ast.IsTypeAliasDeclaration(d) || d.TypeParameterList() != nil || ast.GetSourceFileOfNode(d).Locals["Record"] != nil || recordType(d.Type()) != flowBag {
				return false
			}
			s.params[name] = flowBag
		}
	}
	return s.body(fn.Body()) && len(s.used) == len(s.params)
}

// Use resolved type aliases and contextual element types. Only preceding
// dictionaries are visible to callbacks. Unsupported operations defer the file.
func recordModule(p *compiler.Program, f *ast.SourceFile, augmented map[*ast.SourceFile]bool, names standardNames) bool {
	if !names.function || names.globals == nil || !strings.Contains(f.Text(), "Record") || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 || f.Locals["Record"] != nil || f.Locals["Function"] != nil || !names.globals.unmodified("Record") || !names.globals.unmodified("Array") {
		return false
	}
	nodes := f.Statements.Nodes
	l := classLinks{p, f, augmented, map[string]bool{}}
	for len(nodes) > 0 && ast.IsImportDeclaration(nodes[0]) {
		if !l.imports(nodes[:1]) || nodes[0].AsImportDeclaration().ImportClause.AsImportClause().PhaseModifier != ast.KindTypeKeyword {
			return false
		}
		nodes = nodes[1:]
	}
	s := recordFlow{globals: map[string]flowType{}}
	seen := map[string]bool{}
	hasArrow := false
	for _, n := range nodes {
		if !ast.IsVariableStatement(n) || !onlyModifier(n, ast.KindExportKeyword) {
			return false
		}
		list := n.AsVariableStatement().DeclarationList
		ds := list.AsVariableDeclarationList().Declarations.Nodes
		if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst || len(ds) != 1 || !ast.IsIdentifier(ds[0].Name()) || ds[0].AsVariableDeclaration().ExclamationToken != nil {
			return false
		}
		d := ds[0]
		name := d.Name().Text()
		if _, dup := l.used[name]; dup || !validBinding(name) || seen[name] || d.Initializer() == nil {
			return false
		}
		seen[name] = true
		v := d.Initializer()
		switch {
		case d.Type() != nil:
			t := recordType(d.Type())
			if !recordLiteral(v, t) {
				return false
			}
			s.globals[name] = t
		case ast.IsStringLiteral(v):
			continue
		case ast.IsArrowFunction(v):
			if !s.arrow(l, v) {
				return false
			}
			hasArrow = true
		default:
			return false
		}
	}
	for _, used := range l.used {
		if !used {
			return false
		}
	}
	return hasArrow
}
