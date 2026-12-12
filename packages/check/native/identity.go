package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
)

// Check a generic identity function over a nominally resolved type constructor.
// Each supplied argument must satisfy the corresponding declaration bound.
func identityModule(p *compiler.Program, f *ast.SourceFile, augmented map[*ast.SourceFile]bool, names standardNames) bool {
	nodes := f.Statements.Nodes
	if len(nodes) < 2 || len(nodes) > 32 || !ast.IsVariableStatement(nodes[len(nodes)-1]) {
		return false
	}
	stmt := nodes[len(nodes)-1]
	list := stmt.AsVariableStatement().DeclarationList
	ds := list.AsVariableDeclarationList().Declarations.Nodes
	if len(ds) != 1 || list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst || !onlyModifier(stmt, ast.KindExportKeyword) {
		return false
	}
	d := ds[0]
	fn := d.Initializer()
	if fn == nil || !ast.IsArrowFunction(fn) || fn.Modifiers() != nil || len(fn.TypeParameters()) == 0 || len(fn.TypeParameters()) > 32 || len(fn.Parameters()) != 1 || !ast.IsIdentifier(d.Name()) || !validBinding(d.Name().Text()) || d.Type() != nil || d.AsVariableDeclaration().ExclamationToken != nil || len(f.Diagnostics()) != 0 || !safeModuleText(f.Text()) {
		return false
	}
	arg := fn.Parameters()[0]
	if !plainParameter(arg) || arg.Initializer() != nil || !validBinding(arg.Name().Text()) || !hasName(fn.Body(), arg.Name().Text()) {
		return false
	}
	l := classLinks{p, f, augmented, map[string]bool{}}
	if !l.imports(nodes[:len(nodes)-1]) {
		return false
	}
	if _, dup := l.used[d.Name().Text()]; dup {
		return false
	}
	wrap := l.named(arg.Type())
	if wrap == nil || !ast.IsTypeAliasDeclaration(wrap) || len(wrap.TypeParameters()) != len(fn.TypeParameters()) || len(arg.Type().TypeArguments()) != len(fn.TypeParameters()) {
		return false
	}
	ret := fn.Type()
	if ret != nil && (l.named(ret) != wrap || len(ret.TypeArguments()) != len(fn.TypeParameters())) {
		return false
	}
	scope := map[string]bool{}
	optional := false
	for _, param := range fn.TypeParameters() {
		name := param.Name().Text()
		_, dup := l.used[name]
		if dup || scope[name] || !validBinding(name) || param.Modifiers() != nil {
			return false
		}
		scope[name] = true
		if param.AsTypeParameterDeclaration().DefaultType != nil {
			optional = true
		} else if optional {
			return false
		}
	}
	for i, param := range fn.TypeParameters() {
		constraint := wrap.TypeParameters()[i].AsTypeParameterDeclaration().Constraint
		if constraint == nil {
			return false
		}
		for _, v := range wrap.TypeParameters() {
			if ast.IsTypeReferenceNode(constraint) && hasName(constraint.AsTypeReferenceNode().TypeName, v.Name().Text()) {
				return false
			}
		}
		actual := arg.Type().TypeArguments()[i]
		if !l.identityArgument(param, actual, constraint, scope, names.globals) {
			return false
		}
		if ret != nil {
			result := ret.TypeArguments()[i]
			if !l.identityArgument(param, result, constraint, scope, names.globals) {
				return false
			}
			// Both alternatives may satisfy the constraint but denote different types.
			if actual.Kind == ast.KindConditionalType && simpleTypeName(actual.AsConditionalTypeNode().TrueType) != simpleTypeName(result.AsConditionalTypeNode().TrueType) {
				return false
			}
		}
	}
	for _, used := range l.used {
		if !used {
			return false
		}
	}
	return true
}

func (l classLinks) identityArgument(param, actual, required *ast.Node, scope map[string]bool, g *globalValues) bool {
	decl := param.AsTypeParameterDeclaration()
	bound, def := decl.Constraint, decl.DefaultType
	name := param.Name().Text()
	if bound == nil {
		return false
	}
	if bound.Kind == ast.KindUnionType {
		return l.distributeVoid(name, bound, def, actual, required, scope, g)
	}
	if simpleTypeName(actual) != name || !l.sameBound(bound, required) {
		return false
	}
	if bound.Kind == ast.KindStringKeyword {
		return def == nil || def.Kind == ast.KindStringKeyword || def.Kind == ast.KindAnyKeyword
	}
	record := l.named(bound)
	if record == nil || record.Type().Kind != ast.KindTypeLiteral {
		return false
	}
	return def == nil || def.Kind == ast.KindAnyKeyword || def.Kind == ast.KindTypeLiteral && len(def.Members()) == 0 && acceptsEmpty(record.Type())
}

// If T extends U | void, the false branch of T extends void ? V : T
// satisfies U. The true branch must independently be a member of U.
func (l classLinks) distributeVoid(name string, bound, def, actual, required *ast.Node, scope map[string]bool, g *globalValues) bool {
	parts := bound.AsUnionTypeNode().Types.Nodes
	if len(parts) != 2 || parts[1].Kind != ast.KindVoidKeyword || def != nil && def.Kind != ast.KindVoidKeyword || actual.Kind != ast.KindConditionalType {
		return false
	}
	c := actual.AsConditionalTypeNode()
	key := simpleTypeName(c.TrueType)
	if simpleTypeName(c.CheckType) != name || c.ExtendsType.Kind != ast.KindVoidKeyword || simpleTypeName(c.FalseType) != name || key == "" || scope[key] || l.home.Locals[key] != nil || g == nil || g.dom[key] == nil || g.dom[key].Flags&ast.SymbolFlagsInterface == 0 {
		return false
	}
	for _, d := range g.dom[key].Declarations {
		if ast.IsInterfaceDeclaration(d) && len(d.TypeParameters()) != 0 {
			return false
		}
	}
	alias := l.named(parts[0])
	if alias == nil || alias != l.named(required) || !ast.IsTypeAliasDeclaration(alias) || alias.Type().Kind != ast.KindUnionType || ast.GetSourceFileOfNode(alias).Locals[key] != nil {
		return false
	}
	params := alias.TypeParameters()
	if len(parts[0].TypeArguments()) != len(params) || len(required.TypeArguments()) != len(params) {
		return false
	}
	for i, p := range params {
		if p.Name().Text() == key || p.AsTypeParameterDeclaration().Constraint != nil || parts[0].TypeArguments()[i].Kind != ast.KindAnyKeyword || required.TypeArguments()[i].Kind != ast.KindAnyKeyword {
			return false
		}
	}
	for _, member := range alias.Type().AsUnionTypeNode().Types.Nodes {
		if simpleTypeName(member) == key {
			return true
		}
	}
	return false
}
