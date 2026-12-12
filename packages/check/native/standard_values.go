package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
	"github.com/microsoft/typescript-go/internal/diagnostics"
	"github.com/microsoft/typescript-go/internal/scanner"
)

// A syntactically complete regular expression may still have invalid flags,
// ranges or escapes. Run the lexical grammar with the actual emit target.
func validRegexp(f *ast.SourceFile, n *ast.Node, target core.ScriptTarget) bool {
	lex := scanner.NewScanner()
	lex.SetLanguageVariant(f.LanguageVariant)
	lex.SetScriptTarget(target)
	valid := true
	lex.SetOnError(func(*diagnostics.Message, int, int, ...any) { valid = false })
	lex.SetText(f.Text())
	lex.ResetTokenState(n.Pos())
	lex.Scan()
	return lex.ReScanSlashToken(true) == ast.KindRegularExpressionLiteral && lex.TokenEnd() == n.End() && valid
}

type globalValues struct {
	arrayFlat                           bool
	string2022                          bool
	promiseConstructor, promiseFinally  bool
	asyncIterable, asyncGenerator       bool
	errorOptions, string2015, array2022 bool
	generator, tag, iterable            bool
	dom                                 ast.SymbolTable
	extra                               []ast.SymbolTable
}

func (g globalValues) unmodified(key string) bool {
	for _, table := range g.extra {
		if table[key] != nil {
			return false
		}
	}
	return true
}

func (g globalValues) emptyErrorBase() bool {
	if !g.unmodified("Error") {
		return false
	}
	for _, table := range g.extra {
		if sym := table["ErrorConstructor"]; sym != nil {
			for _, d := range sym.Declarations {
				if !ast.IsInterfaceDeclaration(d) || d.AsInterfaceDeclaration().HeritageClauses != nil {
					return false
				}
				for _, m := range d.Members() {
					if !ast.IsMethodSignatureDeclaration(m) && !ast.IsPropertySignatureDeclaration(m) || !ast.IsIdentifier(m.Name()) || m.Name().Text() == "prototype" {
						return false
					}
				}
			}
		}
	}
	return true
}

// Some ambient environments declare a fallback constructor that yields
// the existing global binding whenever the corresponding DOM globals exist.
func (g globalValues) preservesValue(d *ast.Node, key string) bool {
	if !ast.IsVariableDeclaration(d) || d.Type() == nil || d.Type().Kind != ast.KindConditionalType || d.Initializer() != nil {
		return false
	}
	cond := d.Type().AsConditionalTypeNode()
	if cond.CheckType.Kind != ast.KindTypeQuery || !hasName(cond.CheckType.AsTypeQueryNode().ExprName, "globalThis") || cond.CheckType.TypeArgumentList() != nil || cond.ExtendsType.Kind != ast.KindTypeLiteral {
		return false
	}
	inferred := ""
	for _, m := range cond.ExtendsType.Members() {
		if !ast.IsPropertySignatureDeclaration(m) || m.QuestionToken() != nil || !ast.IsIdentifier(m.Name()) || m.Type() == nil {
			return false
		}
		name := m.Name().Text()
		sym := g.dom[name]
		if sym == nil || sym.Flags&ast.SymbolFlagsValue == 0 {
			return false
		}
		if name == key {
			if inferred != "" || m.Type().Kind != ast.KindInferType {
				return false
			}
			param := m.Type().AsInferTypeNode().TypeParameter
			if param.AsTypeParameterDeclaration().Constraint != nil {
				return false
			}
			inferred = param.Name().Text()
		} else if m.Type().Kind != ast.KindAnyKeyword {
			return false
		}
	}
	return inferred != "" && simpleTypeName(cond.TrueType) == inferred
}

func (g globalValues) constructible(name string) bool {
	sym := g.dom[name]
	if sym == nil || sym.Flags&ast.SymbolFlagsInterface == 0 || !g.unmodified("globalThis") {
		return false
	}
	for _, table := range g.extra {
		if other := table[name]; other != nil {
			for _, d := range other.Declarations {
				if !g.preservesValue(d, name) {
					return false
				}
			}
		}
	}
	found := false
	for _, d := range sym.Declarations {
		if ast.IsInterfaceDeclaration(d) {
			if len(d.TypeParameters()) != 0 {
				return false
			}
			continue
		}
		if !ast.IsVariableDeclaration(d) || d.Type() == nil || d.Type().Kind != ast.KindTypeLiteral {
			return false
		}
		for _, m := range d.Type().Members() {
			if m.Kind != ast.KindConstructSignature {
				continue
			}
			if found || len(m.TypeParameters()) != 0 || simpleTypeName(m.Type()) != name {
				return false
			}
			for _, arg := range m.Parameters() {
				if arg.QuestionToken() == nil {
					return false
				}
			}
			found = true
		}
	}
	return found
}

func simpleConstant(n *ast.Node, depth int) bool {
	if depth >= 32 {
		return false
	}
	switch n.Kind {
	case ast.KindStringLiteral, ast.KindTrueKeyword, ast.KindFalseKeyword, ast.KindNumericLiteral:
		return true
	case ast.KindArrayLiteralExpression:
		if len(n.Elements()) == 0 {
			return false
		}
		for _, item := range n.Elements() {
			if !simpleConstant(item, depth+1) {
				return false
			}
		}
		return true
	}
	return false
}

func (g globalValues) validateConst(f *ast.SourceFile, n *ast.Node, target core.ScriptTarget) bool {
	list := n.AsVariableStatement().DeclarationList
	ds := list.AsVariableDeclarationList().Declarations.Nodes
	if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst || len(ds) != 1 {
		return false
	}
	d := ds[0]
	if !ast.IsIdentifier(d.Name()) || !validBinding(d.Name().Text()) || d.Initializer() == nil || d.AsVariableDeclaration().ExclamationToken != nil {
		return false
	}
	v := d.Initializer()
	if ast.IsNewExpression(v) {
		name := simpleTypeName(d.Type())
		return name != "" && hasName(v.Expression(), name) && f.Locals[name] == nil && v.TypeArgumentList() == nil && len(v.Arguments()) == 0 && g.constructible(name)
	}
	if d.Type() != nil {
		return false
	}
	if v.Kind == ast.KindRegularExpressionLiteral {
		return validRegexp(f, v, target)
	}
	if ast.IsAsExpression(v) && ast.IsConstAssertion(v) && v.Type().TypeArgumentList() == nil {
		v = v.Expression()
	}
	return simpleConstant(v, 0)
}
