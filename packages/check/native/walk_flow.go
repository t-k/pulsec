package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
)

type walkKind uint8

const (
	walkBad walkKind = iota
	walkAny
	walkUnknown
	walkObject
	walkRule
	walkSpecific
	walkAPI
	walkMethod
	walkFlag
	walkTag
	walkAnswer
	walkHits
	walkOptional
	walkEmit
	walkCheck
	walkNames
	walkCollect
	walkBool
	walkNumber
	walkString
	walkKey
	walkKeys
	walkStrings
	walkList
	walkRuleList
	walkEmpty
	walkIterator
	walkMaybeStrings
	walkVoid
	walkPending
)

type walkScope struct {
	guardScope
	symbols                           symbolicScope
	rule, tags, options, method, flag *ast.Node
	apply, keys, tag, ok, hits        string
	optional                          bool
	funcs                             map[string]walkKind
}

func walkModule(l classLinks, names standardNames) bool {
	f := l.home
	stmts := f.Statements.Nodes
	o := l.program.Options()
	if len(stmts) < 3 || len(stmts) > 64 || !ast.IsVariableStatement(stmts[len(stmts)-1]) || !names.symbol || names.globals == nil || !names.globals.iterable || !names.globals.emptyErrorBase() || o.GetEmitScriptTarget() < core.ScriptTargetES2020 || o.NoUnusedLocals.IsTrue() || o.NoUnusedParameters.IsTrue() || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 || !strings.Contains(f.Text(), " is ") || !safeModuleText(strings.ReplaceAll(f.Text(), "\\`", "`")) {
		return false
	}
	for _, k := range []string{"Object", "ObjectConstructor", "Boolean", "BooleanConstructor", "Array", "ArrayConstructor", "ReadonlyArray", "Reflect", "Record", "Infinity", "Symbol", "ArrayIterator", "IterableIterator"} {
		if f.Locals[k] != nil || !names.globals.unmodified(k) {
			return false
		}
	}
	i := 0
	for i < len(stmts) && ast.IsImportDeclaration(stmts[i]) {
		i++
	}
	l.used = map[string]bool{}
	s := walkScope{guardScope: guardScope{links: l, namespaces: map[string]*ast.SourceFile{}}, symbols: symbolicScope{names: names}, funcs: map[string]walkKind{}}
	if i == 0 || !s.imports(stmts[:i]) {
		return false
	}
	var functions []*ast.Node
	for _, n := range stmts[i:] {
		if !ast.IsVariableStatement(n) || n.Modifiers() != nil && !onlyModifier(n, ast.KindExportKeyword) {
			return false
		}
		d := dictionaryConst(n.AsVariableStatement().DeclarationList)
		if d == nil || d.Type() != nil || d.Initializer() == nil || !ast.IsArrowFunction(d.Initializer()) {
			return false
		}
		fn := d.Initializer()
		key := d.Name().Text()
		if fn.Modifiers() != nil || fn.Type() == nil || s.funcs[key] != 0 {
			return false
		}
		k := s.signature(fn)
		if k == 0 {
			return false
		}
		s.funcs[key] = k
		if k != walkCollect {
			functions = append(functions, fn)
		}
	}
	if s.rule == nil {
		return false
	}
	for _, fn := range functions {
		b := walkBlock{walkScope: &s, vars: map[string]walkKind{}, result: walkBool}
		if localAnnotation(fn.Type()) == localStrings {
			b.result = walkStrings
		}
		for _, p := range fn.Parameters() {
			k := walkAny
			if p.Type().Kind == ast.KindUnknownKeyword {
				k = walkUnknown
			}
			if ast.IsFunctionTypeNode(p.Type()) {
				k = walkEmit
			}
			if !b.bind(p.Name(), k) {
				return false
			}
		}
		if !b.body(fn.Body(), 0) {
			return false
		}
	}
	return true
}

func (s *walkScope) signature(fn *ast.Node) walkKind {
	ps := fn.Parameters()
	for _, p := range ps {
		if !guardParam(p) {
			return 0
		}
	}
	if fn.TypeParameterList() != nil {
		if walkReducer(fn) {
			return walkCollect
		}
		return 0
	}
	if len(ps) == 1 {
		if ast.IsTypePredicateNode(fn.Type()) && ps[0].Type().Kind == ast.KindUnknownKeyword {
			pred := fn.Type().AsTypePredicateNode()
			if pred.AssertsModifier != nil || !hasName(pred.ParameterName, ps[0].Name().Text()) {
				return 0
			}
			if simpleTypeName(pred.Type) == "Object" {
				return walkObject
			}
			return s.protocol(pred.Type)
		}
		if localAnnotation(fn.Type()) == localStrings && ps[0].Type().Kind == ast.KindAnyKeyword {
			return walkNames
		}
	}
	if len(ps) != 3 || fn.Type().Kind != ast.KindBooleanKeyword || ps[0].Type().Kind != ast.KindAnyKeyword || ps[1].Type().Kind != ast.KindAnyKeyword {
		return 0
	}
	t := ps[2].Type()
	if !ast.IsFunctionTypeNode(t) || t.TypeParameterList() != nil || len(t.Parameters()) != 2 || t.Type().Kind != ast.KindVoidKeyword {
		return 0
	}
	k, v := t.Parameters()[0], t.Parameters()[1]
	if guardParam(k) && guardParam(v) && k.Type().Kind == ast.KindStringKeyword && v.Type().Kind == ast.KindUnknownKeyword && !hasName(k.Name(), v.Name().Text()) {
		return walkCheck
	}
	return 0
}

func walkArray(n *ast.Node, key string, readonly bool) bool {
	if readonly {
		if n.Kind != ast.KindTypeOperator || n.AsTypeOperatorNode().Operator != ast.KindReadonlyKeyword {
			return false
		}
		n = n.AsTypeOperatorNode().Type
	}
	return ast.IsArrayTypeNode(n) && simpleTypeName(n.AsArrayTypeNode().ElementType) == key
}

// Verify the accumulator and the mapped output against the same type
// parameter. The input may be readonly, the result must be mutable.
func walkReducer(fn *ast.Node) bool {
	if len(fn.TypeParameters()) != 2 || len(fn.Parameters()) != 2 {
		return false
	}
	for _, p := range fn.TypeParameters() {
		tp := p.AsTypeParameterDeclaration()
		if p.Modifiers() != nil || tp.Constraint != nil || tp.DefaultType != nil || !validBinding(p.Name().Text()) {
			return false
		}
	}
	a, b := fn.TypeParameters()[0].Name().Text(), fn.TypeParameters()[1].Name().Text()
	xs, f := fn.Parameters()[0], fn.Parameters()[1]
	t := f.Type()
	if a == b || hasName(xs.Name(), f.Name().Text()) || !walkArray(xs.Type(), a, true) || !ast.IsFunctionTypeNode(t) || len(t.Parameters()) != 1 || t.TypeParameterList() != nil || !guardParam(t.Parameters()[0]) || simpleTypeName(t.Parameters()[0].Type()) != a || !walkArray(t.Type(), b, true) || !walkArray(fn.Type(), b, false) {
		return false
	}
	e := fn.Body()
	if !ast.IsCallExpression(e) || e.AsCallExpression().QuestionDotToken != nil || len(e.TypeArguments()) != 1 || e.TypeArgumentList().HasTrailingComma() || !walkArray(e.TypeArguments()[0], b, false) || len(e.Arguments()) != 2 || !memberOf(e.Expression(), ast.KindIdentifier) || !hasName(e.Expression().Expression(), xs.Name().Text()) || !hasName(e.Expression().Name(), "reduce") {
		return false
	}
	cb, init := e.Arguments()[0], e.Arguments()[1]
	if !ast.IsArrayLiteralExpression(init) || len(init.Elements()) != 0 || !walkArrow(cb, 2) || cb.Type() != nil || !plainViewCall(cb.Body(), 1) {
		return false
	}
	acc, x := cb.Parameters()[0].Name().Text(), cb.Parameters()[1].Name().Text()
	concat, arg := cb.Body().Expression(), cb.Body().Arguments()[0]
	return acc != x && acc != f.Name().Text() && x != f.Name().Text() && memberOf(concat, ast.KindIdentifier) && hasName(concat.Expression(), acc) && hasName(concat.Name(), "concat") && plainViewCall(arg, 1) && hasName(arg.Expression(), f.Name().Text()) && hasName(arg.Arguments()[0], x)
}
