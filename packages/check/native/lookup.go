package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
	"github.com/microsoft/typescript-go/internal/core"
)

type lookupScope struct {
	links    classLinks
	globals  *globalValues
	failures map[string]bool
}

func lookupModule(p *compiler.Program, f *ast.SourceFile, augmented map[*ast.SourceFile]bool, names standardNames, node bool) bool {
	nodes := f.Statements.Nodes
	if len(nodes) < 2 || len(nodes) > 64 || !ast.IsImportDeclaration(nodes[0]) || !ast.IsFunctionDeclaration(nodes[len(nodes)-1]) || !names.exclude || names.globals == nil || !names.globals.unmodified("Record") || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 || len(f.CommentDirectives) != 0 || node && p.GetEmitModuleFormatOfFile(f) != core.ModuleKindESNext {
		return false
	}
	imports := exportScope{program: p, file: f, augmented: augmented, node: node, locals: map[string]publicBinding{}}
	s := lookupScope{classLinks{p, f, augmented, map[string]bool{}}, names.globals, map[string]bool{}}
	for len(nodes) > 0 && ast.IsImportDeclaration(nodes[0]) {
		if nodes[0].Modifiers() != nil || !imports.addImport(nodes[0].AsImportDeclaration()) {
			return false
		}
		nodes = nodes[1:]
	}
	for key := range imports.locals {
		s.links.used[key] = false
	}
	seen := map[string]bool{}
	var queries []*ast.Node
	for _, n := range nodes {
		if !onlyModifier(n, ast.KindExportKeyword) {
			return false
		}
		var name string
		switch n.Kind {
		case ast.KindVariableStatement:
			d := dictionaryConst(n.AsVariableStatement().DeclarationList)
			if d == nil || d.Type() != nil || d.Initializer() == nil || !ast.IsStringLiteral(d.Initializer()) {
				return false
			}
			name = d.Name().Text()
		case ast.KindFunctionDeclaration:
			if n.Name() == nil || !localIdentifier(n.Name()) || n.TypeParameterList() != nil || n.AsFunctionDeclaration().AsteriskToken != nil || n.Type() == nil || n.Body() == nil || len(n.Body().AsBlock().Statements.Nodes) != 1 {
				return false
			}
			name = n.Name().Text()
			if n.Type().Kind == ast.KindNeverKeyword {
				if !s.failure(n) {
					return false
				}
				s.failures[name] = true
			} else {
				queries = append(queries, n)
			}
		default:
			return false
		}
		if _, imported := imports.locals[name]; imported || seen[name] || name == "undefined" {
			return false
		}
		seen[name] = true
	}
	for _, fn := range queries {
		if !s.query(fn) {
			return false
		}
	}
	for name := range imports.locals {
		if !s.links.used[name] {
			return false
		}
	}
	return len(queries) > 0
}

func (s lookupScope) failure(fn *ast.Node) bool {
	stmt := fn.Body().AsBlock().Statements.Nodes[0]
	if !ast.IsThrowStatement(stmt) || len(fn.Parameters()) != 1 {
		return false
	}
	a := fn.Parameters()[0]
	if !localIdentifier(a.Name()) || a.Modifiers() != nil || a.QuestionToken() != nil || a.AsParameterDeclaration().DotDotDotToken != nil || a.Type() != nil || a.Initializer() == nil || !ast.IsStringLiteral(a.Initializer()) {
		return false
	}
	e := stmt.Expression()
	if e == nil || !ast.IsNewExpression(e) || e.TypeArgumentList() != nil || !ast.IsIdentifier(e.Expression()) || len(e.Arguments()) != 1 || hasName(e.Expression(), a.Name().Text()) {
		return false
	}
	msg := e.Arguments()[0]
	if !hasName(msg, a.Name().Text()) {
		if !ast.IsTemplateExpression(msg) {
			return false
		}
		for _, span := range msg.AsTemplateExpression().TemplateSpans.Nodes {
			if !hasName(span.AsTemplateSpan().Expression, a.Name().Text()) {
				return false
			}
		}
	}
	return s.links.stringConstructor(s.links.resolve(s.links.home, e.Expression().Text(), true), s.globals)
}

type lookupExpr struct {
	aliases map[*ast.Node]bool
	fields  map[string]bool
	lookupScope
	target               *ast.Node
	key, message         string
	keyUsed, messageUsed bool
}

// The guarded index can only be used on the path where typeof proved
// a string. Missing values can be eliminated by a never-returning call.
type lookupType uint8

const (
	lookupValue lookupType = 1 << iota
	lookupMissing
	lookupNever
)

func (s lookupScope) query(fn *ast.Node) bool {
	args := fn.Parameters()
	stmt := fn.Body().AsBlock().Statements.Nodes[0]
	if !ast.IsReturnStatement(stmt) || stmt.Expression() == nil || len(args) < 1 || len(args) > 2 || simpleTypeName(fn.Type()) == "" {
		return false
	}
	target := s.links.named(fn.Type())
	if target == nil || !ast.IsInterfaceDeclaration(target) || target.TypeParameterList() != nil || target.AsInterfaceDeclaration().HeritageClauses != nil {
		return false
	}
	q := lookupExpr{lookupScope: s, target: target, aliases: map[*ast.Node]bool{}, fields: map[string]bool{}}
	for _, base := range target.Members() {
		if !ast.IsPropertySignatureDeclaration(base) || !ast.IsIdentifier(base.Name()) {
			return false
		}
		q.fields[base.Name().Text()] = true
	}
	for i, a := range args {
		if !localIdentifier(a.Name()) || a.Modifiers() != nil || a.AsParameterDeclaration().DotDotDotToken != nil || a.Initializer() != nil || a.Type() == nil {
			return false
		}
		name := a.Name().Text()
		if s.links.home.Locals[name] != nil || name == "undefined" {
			return false
		}
		if i == 0 {
			if a.QuestionToken() != nil || a.Type().Kind != ast.KindUnknownKeyword && a.Type().Kind != ast.KindStringKeyword {
				return false
			}
			q.key = name
		} else {
			if name == q.key || a.Type().Kind != ast.KindStringKeyword {
				return false
			}
			q.message = name
		}
	}
	return q.infer(stmt.Expression(), args[0].Type().Kind == ast.KindStringKeyword, 0) == lookupValue && q.keyUsed && (q.message == "" || q.messageUsed)
}

func (q *lookupExpr) infer(n *ast.Node, narrow bool, depth int) lookupType {
	if depth > 32 {
		return 0
	}
	n = ast.SkipParentheses(n)
	switch n.Kind {
	case ast.KindIdentifier:
		if hasName(n, "undefined") && q.links.home.Locals["undefined"] == nil {
			return lookupMissing
		}
	case ast.KindConditionalExpression:
		c := n.AsConditionalExpression()
		if !ast.IsBinaryExpression(c.Condition) {
			return 0
		}
		op := c.Condition.AsBinaryExpression()
		if op.OperatorToken.Kind != ast.KindEqualsEqualsEqualsToken || !ast.IsTypeOfExpression(op.Left) || !hasName(op.Left.Expression(), q.key) || !ast.IsStringLiteral(op.Right) || op.Right.Text() != "string" {
			return 0
		}
		yes, no := q.infer(c.WhenTrue, true, depth+1), q.infer(c.WhenFalse, false, depth+1)
		if yes != 0 && no != 0 {
			return lookupType(verifiedExclude(verifiedJoin(uint64(yes), uint64(no)), uint64(lookupNever)))
		}
	case ast.KindBinaryExpression:
		op := n.AsBinaryExpression()
		if op.OperatorToken.Kind != ast.KindQuestionQuestionToken {
			return 0
		}
		a, b := q.infer(op.Left, narrow, depth+1), q.infer(op.Right, narrow, depth+1)
		if a&lookupValue != 0 && b != 0 {
			return lookupType(verifiedJoin(verifiedExclude(uint64(a), uint64(lookupMissing)), verifiedExclude(uint64(b), uint64(lookupNever))))
		}
	case ast.KindElementAccessExpression:
		e := n.AsElementAccessExpression()
		if !narrow || e.QuestionDotToken != nil || !ast.IsIdentifier(e.Expression) || !hasName(e.ArgumentExpression, q.key) {
			return 0
		}
		d := q.links.resolve(q.links.home, e.Expression.Text(), true)
		if d == nil || !ast.IsVariableDeclaration(d) || ast.GetSourceFileOfNode(d).Locals["Record"] != nil {
			return 0
		}
		if q.recordSubtype(recordValue(d.Type()), 0) {
			q.keyUsed = true
			return lookupValue
		}
	case ast.KindCallExpression:
		if !ast.IsIdentifier(n.Expression()) || !q.failures[n.Expression().Text()] || n.TypeArgumentList() != nil || n.AsCallExpression().QuestionDotToken != nil {
			return 0
		}
		if len(n.Arguments()) == 0 {
			return lookupNever
		}
		if len(n.Arguments()) == 1 && hasName(n.Arguments()[0], q.message) {
			q.messageUsed = true
			return lookupNever
		}
	}
	return 0
}
