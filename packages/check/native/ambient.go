package main

import (
	"maps"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/bundled"
	"github.com/microsoft/typescript-go/internal/compiler"
)

// The embedded libraries have fixed syntax, but the set of selected libraries
// and the ambient scope are project-specific. Resolve references against this
// program only. A script or a global augmentation invalidates the closed scope.
type ambientIndex map[string][]*ast.Node

func ambientScope(p *compiler.Program, files []*ast.SourceFile) ambientIndex {
	if p.Options().SkipLibCheck.IsTrue() || p.Options().SkipDefaultLibCheck.IsTrue() {
		return nil
	}
	for _, f := range files {
		if bundled.IsBundled(f.FileName()) {
			if !p.IsSourceFileDefaultLibrary(f.Path()) || len(f.Diagnostics()) != 0 || len(f.BindDiagnostics()) != 0 {
				return nil
			}
			continue
		}
		if !ast.IsExternalModule(f) || len(f.ModuleAugmentations) != 0 {
			return nil
		}
		for _, n := range f.Statements.Nodes {
			if ast.IsNamespaceExportDeclaration(n) {
				return nil
			}
		}
	}
	idx := ambientIndex{}
	for _, f := range files {
		if bundled.IsBundled(f.FileName()) {
			idx.add("", f.Statements.Nodes)
		}
	}
	return idx
}

func (idx ambientIndex) add(prefix string, nodes []*ast.Node) {
	for _, n := range nodes {
		switch n.Kind {
		case ast.KindInterfaceDeclaration, ast.KindTypeAliasDeclaration:
			key := prefix + n.Name().Text()
			idx[key] = append(idx[key], n)
		case ast.KindVariableStatement:
			for _, v := range n.AsVariableStatement().DeclarationList.AsVariableDeclarationList().Declarations.Nodes {
				if ast.IsIdentifier(v.Name()) {
					key := "@" + prefix + v.Name().Text()
					idx[key] = append(idx[key], v)
				}
			}
		case ast.KindModuleDeclaration:
			if ast.IsIdentifier(n.Name()) && n.Body() != nil && ast.IsModuleBlock(n.Body()) {
				idx.add(prefix+n.Name().Text()+".", n.Body().AsModuleBlock().Statements.Nodes)
			}
		}
	}
}

func (idx ambientIndex) verify(f *ast.SourceFile) bool {
	if idx == nil || !f.IsDeclarationFile || !bundled.IsBundled(f.FileName()) || len(f.CommentDirectives) != 0 || len(f.DiagnosticDirectives()) != 0 {
		return false
	}
	parents := map[string]memberGroup{}
	for _, n := range f.Statements.Nodes {
		if ast.IsModuleDeclaration(n) && ast.IsIdentifier(n.Name()) && n.Body() != nil && ast.IsModuleBlock(n.Body()) {
			for _, item := range n.Body().AsModuleBlock().Statements.Nodes {
				if !idx.checkDeclaration(n.Name().Text()+".", item, parents) {
					return false
				}
			}
		} else if !idx.checkDeclaration("", n, parents) {
			return false
		}
	}
	return true
}

type ambientSignature struct {
	index     ambientIndex
	namespace string
	params    map[string]*ast.Node
}

func (idx ambientIndex) declaration(prefix string, n *ast.Node) bool {
	return idx.checkDeclaration(prefix, n, map[string]memberGroup{})
}

func (idx ambientIndex) checkDeclaration(prefix string, n *ast.Node, parents map[string]memberGroup) bool {
	sig := ambientSignature{idx, prefix, map[string]*ast.Node{}}
	switch n.Kind {
	case ast.KindVariableStatement:
		for _, v := range n.AsVariableStatement().DeclarationList.AsVariableDeclarationList().Declarations.Nodes {
			if !ast.IsIdentifier(v.Name()) || v.Initializer() != nil || !sig.valid(v.Type()) {
				return false
			}
		}
		return true
	case ast.KindFunctionDeclaration:
		return n.Body() == nil && sig.valid(n)
	case ast.KindTypeAliasDeclaration:
		if !sig.bind(n.TypeParameters()) {
			return false
		}
		if n.Type().Kind == ast.KindIntrinsicKeyword {
			return intrinsicAlias(n)
		}
		return sig.valid(n.Type())
	}
	if !ast.IsInterfaceDeclaration(n) {
		return false
	}

	params := n.TypeParameters()
	for _, decl := range idx[prefix+n.Name().Text()] {
		other := decl.TypeParameters()
		if !ast.IsInterfaceDeclaration(decl) || len(other) != len(params) {
			return false
		}
		for i, param := range params {
			if param.Name().Text() != other[i].Name().Text() {
				return false
			}
		}
	}
	if !sig.bind(params) || !sig.heritage(n) && !sig.groupHeritage(n, parents) {
		return false
	}
	for _, m := range n.Members() {
		if !sig.valid(m) {
			return false
		}
	}
	return true
}

func (s ambientSignature) reference(n *ast.Node) bool {
	ref := n.AsTypeReferenceNode()
	key := ""
	switch name := ref.TypeName; name.Kind {
	case ast.KindIdentifier:
		key = name.Text()
		if _, ok := s.params[key]; ok {
			return len(n.TypeArguments()) == 0
		}
		if s.namespace != "" && s.index[s.namespace+key] != nil {
			key = s.namespace + key
		}
	case ast.KindQualifiedName:
		q := name.AsQualifiedName()
		if !ast.IsIdentifier(q.Left) {
			return false
		}
		key = q.Left.Text() + "." + q.Right.Text()
	default:
		return false
	}
	decls := s.index[key]
	if len(decls) == 0 {
		return false
	}
	args := n.TypeArguments()
	for _, arg := range args {
		if !s.valid(arg) {
			return false
		}
	}
	// Defaults may be supplied by another declaration of a merged interface.
	for i := 0; i < len(decls[0].TypeParameters()); i++ {
		optional := false
		for _, d := range decls {
			params := d.TypeParameters()
			if len(params) != len(decls[0].TypeParameters()) {
				return false
			}
			param := params[i].AsTypeParameterDeclaration()
			optional = optional || param.DefaultType != nil
			if c := param.Constraint; c != nil && i < len(args) && !s.satisfies(args[i], c) && !s.literalKey(args[i], c, params, args) && !s.subsetKeys(args[i], c, params, args) {
				return false
			}
		}
		if i >= len(args) && !optional {
			return false
		}
	}
	return len(args) <= len(decls[0].TypeParameters())
}

// Each nested signature owns its type parameters. Preserve the bounds
// themselves so indexed accesses can use them without a compiler type.
func (s *ambientSignature) bind(params []*ast.Node) bool {
	if len(params) == 0 {
		return true
	}
	s.params = maps.Clone(s.params)
	for _, param := range params {
		t := param.AsTypeParameterDeclaration()
		if t.Constraint != nil && !s.valid(t.Constraint) {
			if t.Constraint.Kind != ast.KindTypeLiteral {
				return false
			}
			forward := *s
			forward.params = maps.Clone(s.params)
			for _, p := range params {
				if p.Pos() > param.Pos() {
					forward.params[p.Name().Text()] = nil
				}
			}
			if !forward.valid(t.Constraint) {
				return false
			}
		}
		if t.DefaultType != nil && (!s.valid(t.DefaultType) || t.Constraint != nil && !sameCallable(t.DefaultType, t.Constraint) && !s.satisfies(t.DefaultType, t.Constraint)) {
			return false
		}
		s.params[param.Name().Text()] = t.Constraint
	}
	return true
}

func simpleTypeName(n *ast.Node) string {
	if n != nil && ast.IsTypeReferenceNode(n) && n.TypeArgumentList() == nil && ast.IsIdentifier(n.AsTypeReferenceNode().TypeName) {
		return n.AsTypeReferenceNode().TypeName.Text()
	}
	return ""
}

func (s ambientSignature) satisfies(arg, bound *ast.Node) bool {
	if arg.Kind == ast.KindNeverKeyword {
		return true
	}
	if c, ok := s.params[simpleTypeName(arg)]; ok {
		if c == nil {
			return false
		}
		arg = c
	}
	if arg.Kind == ast.KindIntersectionType {
		return arg.ForEachChild(func(part *ast.Node) bool {
			return simpleTypeName(part) == simpleTypeName(bound) && simpleTypeName(bound) != "" || part.Kind == ast.KindObjectKeyword && bound.Kind == ast.KindObjectKeyword
		})
	}
	if bound.Kind == ast.KindNumberKeyword && (numericLiteral(arg) || arg.Kind == ast.KindIndexedAccessType && s.numericLookup(arg.AsIndexedAccessTypeNode())) {
		return true
	}
	switch bound.Kind {
	case ast.KindTypeOperator:
		op := bound.AsTypeOperatorNode()
		return op.Operator == ast.KindKeyOfKeyword && op.Type.Kind == ast.KindAnyKeyword && (s.keyUnion(arg) || arg.Kind == ast.KindStringKeyword || arg.Kind == ast.KindNumberKeyword || arg.Kind == ast.KindSymbolKeyword)
	case ast.KindStringKeyword:
		return s.stringType(arg, 0)
	case ast.KindObjectKeyword, ast.KindNumberKeyword, ast.KindBooleanKeyword:
		return arg.Kind == bound.Kind
	case ast.KindTypeReference:
		key := simpleTypeName(bound)
		if key != "" && arg.Kind == ast.KindAnyKeyword {
			return s.index.containsValue(key, "")
		}
		if arg.Kind == ast.KindUnionType {
			return !arg.ForEachChild(func(part *ast.Node) bool { return !s.satisfies(part, bound) })
		}
		if arg.Kind == ast.KindIndexedAccessType && key != "" {
			return s.indexedBound(arg.AsIndexedAccessTypeNode(), key)
		}
		value := simpleTypeName(arg)
		if key == "" || value == "" {
			return false
		}
		return value == key || s.index.containsValue(key, value) || s.namespace == "" && s.index.derives(value, key, 0)
	}
	return false
}

func arrayBound(n *ast.Node) bool {
	if n == nil {
		return false
	}
	switch n.Kind {
	case ast.KindArrayType, ast.KindTupleType:
		return true
	case ast.KindUnionType:
		return !n.ForEachChild(func(child *ast.Node) bool { return !arrayBound(child) })
	case ast.KindTypeOperator:
		op := n.AsTypeOperatorNode()
		return op.Operator == ast.KindReadonlyKeyword && arrayBound(op.Type)
	}
	return false
}

func (s ambientSignature) valid(n *ast.Node) bool {
	if n == nil {
		return false
	}
	switch n.Kind {
	case ast.KindNumberKeyword, ast.KindStringKeyword, ast.KindBooleanKeyword, ast.KindBigIntKeyword, ast.KindSymbolKeyword, ast.KindObjectKeyword, ast.KindAnyKeyword, ast.KindVoidKeyword, ast.KindUndefinedKeyword, ast.KindUnknownKeyword, ast.KindNeverKeyword, ast.KindLiteralType, ast.KindThisType:
		return true
	case ast.KindGetAccessor:
		return n.Body() == nil && len(n.Parameters()) == 0 && s.index.propertyKey(n.Name()) && s.valid(n.Type())
	case ast.KindSetAccessor:
		return n.Body() == nil && n.Type() == nil && len(n.Parameters()) == 1 && plainParameter(n.Parameters()[0]) && s.index.propertyKey(n.Name()) && s.valid(n.Parameters()[0].Type())
	case ast.KindTemplateLiteralType:
		for _, span := range n.AsTemplateLiteralTypeNode().TemplateSpans.Nodes {
			if !s.valid(span.Type()) || !s.stringType(span.Type(), 0) {
				return false
			}
		}
		return true
	case ast.KindTypeQuery:
		q := n.AsTypeQueryNode()
		return n.TypeArgumentList() == nil && ast.IsIdentifier(q.ExprName) && (q.ExprName.Text() == "globalThis" || len(s.index["@"+q.ExprName.Text()]) == 1)
	case ast.KindTypeReference:
		return s.reference(n)
	case ast.KindUnionType, ast.KindIntersectionType, ast.KindTupleType, ast.KindTypeLiteral:
		return !n.ForEachChild(func(child *ast.Node) bool { return !s.valid(child) })
	case ast.KindArrayType:
		return s.valid(n.AsArrayTypeNode().ElementType)
	case ast.KindParenthesizedType, ast.KindOptionalType, ast.KindRestType, ast.KindPropertySignature:
		if n.Kind == ast.KindPropertySignature && !s.index.propertyKey(n.Name()) {
			return false
		}
		return s.valid(n.Type())
	case ast.KindTypeOperator:
		op := n.AsTypeOperatorNode()
		if op.Operator == ast.KindUniqueKeyword {
			return readonlySymbol(n.Parent)
		}
		return (op.Operator == ast.KindReadonlyKeyword || op.Operator == ast.KindKeyOfKeyword) && s.valid(op.Type)
	case ast.KindMappedType:
		return s.mapped(n.AsMappedTypeNode())
	case ast.KindConditionalType:
		return s.conditional(n)
	case ast.KindIndexedAccessType:
		access := n.AsIndexedAccessTypeNode()
		if access.ObjectType.Kind == ast.KindTypeLiteral {
			return s.recordLookup(access)
		}
		if access.ObjectType.Kind == ast.KindTupleType {
			return s.numericLookup(access)
		}
		key := simpleTypeName(access.ObjectType)
		if key != "" && isKeyOf(access.IndexType) && keysFor(access.IndexType, key) {
			return s.valid(access.ObjectType)
		}
		constraint, ok := s.params[key]
		if !ok {
			c := s.params[simpleTypeName(access.IndexType)]
			if name := simpleTypeName(c); name != "" {
				if ds := s.index[s.namespace+name]; len(ds) == 1 && ast.IsTypeAliasDeclaration(ds[0]) && ds[0].TypeParameterList() == nil {
					c = ds[0].Type()
				}
			}
			return key != "" && keysFor(c, key) && s.valid(access.ObjectType)
		}
		if access.IndexType.Kind == ast.KindNumberKeyword {
			return arrayBound(constraint)
		}
		bound := s.params[simpleTypeName(access.IndexType)]
		if bound == nil || bound.Kind != ast.KindTypeOperator {
			return false
		}
		op := bound.AsTypeOperatorNode()
		return op.Operator == ast.KindKeyOfKeyword && simpleTypeName(op.Type) == key
	case ast.KindConstructorType, ast.KindFunctionDeclaration, ast.KindCallSignature, ast.KindConstructSignature, ast.KindMethodSignature, ast.KindFunctionType, ast.KindIndexSignature:
		if n.Kind == ast.KindMethodSignature && !s.index.propertyKey(n.Name()) {
			return false
		}
		if !s.bind(n.TypeParameters()) {
			return false
		}
		for _, p := range n.Parameters() {
			if !s.valid(p.Type()) {
				return false
			}
		}
		if n.Type() != nil && n.Type().Kind == ast.KindTypePredicate {
			return s.predicate(n)
		}
		return s.valid(n.Type())
	}
	return false
}

// For a registry alias R[keyof R], each named property contributes its
// declared type to the union, including members from merged declarations.
func (idx ambientIndex) containsValue(alias, value string) bool {
	decls := idx[alias]
	if len(decls) != 1 || !ast.IsTypeAliasDeclaration(decls[0]) || decls[0].Type().Kind != ast.KindIndexedAccessType {
		return false
	}
	a := decls[0].Type().AsIndexedAccessTypeNode()
	name := simpleTypeName(a.ObjectType)
	if name == "" || a.IndexType.Kind != ast.KindTypeOperator {
		return false
	}
	op := a.IndexType.AsTypeOperatorNode()
	if op.Operator != ast.KindKeyOfKeyword || simpleTypeName(op.Type) != name {
		return false
	}
	for _, decl := range idx[name] {
		if !ast.IsInterfaceDeclaration(decl) || len(decl.TypeParameters()) != 0 {
			continue
		}
		for _, field := range decl.Members() {
			if ast.IsPropertySignatureDeclaration(field) && ast.IsIdentifier(field.Name()) && (value != "" && simpleTypeName(field.Type()) == value || value == "" && field.Type() != nil && field.Type().Kind == ast.KindObjectKeyword) {
				return true
			}
		}
	}
	return false
}

func readonlySymbol(n *ast.Node) bool {
	if !ast.IsPropertySignatureDeclaration(n) || !ast.HasSyntacticModifier(n, ast.ModifierFlagsReadonly) || n.Type() == nil || n.Type().Kind != ast.KindTypeOperator {
		return false
	}
	op := n.Type().AsTypeOperatorNode()
	return op.Operator == ast.KindUniqueKeyword && op.Type.Kind == ast.KindSymbolKeyword
}

func (idx ambientIndex) propertyKey(name *ast.Node) bool {
	if !ast.IsComputedPropertyName(name) {
		return true
	}
	expr := name.AsComputedPropertyName().Expression
	if !ast.IsPropertyAccessExpression(expr) || !ast.IsIdentifier(expr.Expression()) {
		return false
	}
	vars := idx["@"+expr.Expression().Text()]
	if len(vars) != 1 {
		return false
	}
	for _, decl := range idx[simpleTypeName(vars[0].Type())] {
		if !ast.IsInterfaceDeclaration(decl) {
			continue
		}
		for _, field := range decl.Members() {
			if readonlySymbol(field) && ast.IsIdentifier(field.Name()) && field.Name().Text() == expr.Name().Text() {
				return true
			}
		}
	}
	return false
}
