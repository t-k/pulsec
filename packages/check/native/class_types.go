package main

import "github.com/microsoft/typescript-go/internal/ast"

type classKind uint8

const (
	classUnknown classKind = iota + 1
	classObject
	classBool
	classBytes
	classString
	classFlags
	classCallback
	classThis
	classNamed
	classVoid
)

// Keep the declaration of every named type, even across namespace imports.
// Optional slots admit undefined on reads and writes under the supported
// compiler options. Await removes one Promise layer.
type classType struct {
	kind              classKind
	decl              *ast.Node
	optional, promise bool
}

func (s *classModel) namedType(n *ast.Node) *ast.Node {
	file := ast.GetSourceFileOfNode(n)
	id := n.AsTypeReferenceNode().TypeName
	if ast.IsIdentifier(id) {
		return s.links.resolve(file, id.Text(), false)
	}
	if id.Kind != ast.KindQualifiedName {
		return nil
	}
	q := id.AsQualifiedName()
	if !ast.IsIdentifier(q.Left) || !ast.IsIdentifier(q.Right) {
		return nil
	}
	key := q.Left.Text()
	sym := file.Locals[key]
	if sym == nil || len(sym.Declarations) != 1 || !ast.IsNamespaceImport(sym.Declarations[0]) {
		return nil
	}
	ns := sym.Declarations[0]
	scope := exportScope{program: s.links.program, file: file, augmented: s.links.augmented, node: s.node}
	src := scope.target(ns.Parent.Parent.AsImportDeclaration().ModuleSpecifier, true)
	if file == s.links.home {
		s.links.used[key] = true
	}
	return uniqueExport(src, q.Right.Text())
}

func (s *classModel) annotation(n *ast.Node) classType {
	if n == nil {
		return classType{}
	}
	switch n.Kind {
	case ast.KindObjectKeyword:
		return classType{kind: classObject}
	case ast.KindUnknownKeyword:
		return classType{kind: classUnknown}
	case ast.KindBooleanKeyword:
		return classType{kind: classBool}
	case ast.KindStringKeyword:
		return classType{kind: classString}
	case ast.KindVoidKeyword:
		return classType{kind: classVoid}
	case ast.KindUnionType:
		parts := n.AsUnionTypeNode().Types.Nodes
		if len(parts) == 2 && parts[1].Kind == ast.KindUndefinedKeyword {
			t := s.annotation(parts[0])
			t.optional = true
			return t
		}
	case ast.KindFunctionType:
		if n.TypeParameterList() == nil && len(n.Parameters()) == 0 && n.Type().Kind == ast.KindNeverKeyword {
			return classType{kind: classCallback}
		}
	case ast.KindTypeLiteral:
		if len(n.Members()) == 1 {
			m := n.Members()[0]
			if ast.IsIndexSignatureDeclaration(m) && m.Modifiers() == nil && len(m.Parameters()) == 1 && plainParameter(m.Parameters()[0]) && m.Parameters()[0].Type().Kind == ast.KindStringKeyword && m.Type() != nil && m.Type().Kind == ast.KindBooleanKeyword {
				return classType{kind: classFlags}
			}
		}
	case ast.KindTypeReference:
		file := ast.GetSourceFileOfNode(n)
		if hasName(n.AsTypeReferenceNode().TypeName, "Promise") && len(n.TypeArguments()) == 1 && file.Locals["Promise"] == nil {
			t := s.annotation(n.TypeArguments()[0])
			if !t.promise && !t.optional {
				t.promise = true
				return t
			}
		}
		if n.TypeArgumentList() != nil {
			return classType{}
		}
		if simpleTypeName(n) == "Uint8Array" && file.Locals["Uint8Array"] == nil {
			return classType{kind: classBytes}
		}
		d := s.namedType(n)
		if d != nil && (ast.IsInterfaceDeclaration(d) || ast.IsTypeAliasDeclaration(d)) && d.TypeParameterList() == nil {
			return classType{kind: classNamed, decl: d}
		}
	}
	return classType{}
}

func (t classType) tuple() []*ast.Node {
	if t.optional || t.promise || t.decl == nil || !ast.IsTypeAliasDeclaration(t.decl) || t.decl.Type().Kind != ast.KindTupleType {
		return nil
	}
	items := t.decl.Type().AsTupleTypeNode().Elements.Nodes
	for _, v := range items {
		if v.Kind != ast.KindNamedTupleMember || v.AsNamedTupleMember().DotDotDotToken != nil {
			return nil
		}
	}
	return items
}

func (s *classModel) slot(t classType, i int) classType {
	items := t.tuple()
	if i < 0 || i >= len(items) {
		return classType{}
	}
	v := s.annotation(items[i].Type())
	v.optional = v.optional || items[i].QuestionToken() != nil
	return v
}

func (s *classModel) property(t classType, key string) classType {
	if t.promise {
		return classType{}
	}
	d := t.decl
	for range 8 {
		if d == nil || !ast.IsInterfaceDeclaration(d) || d.TypeParameterList() != nil {
			break
		}
		for _, m := range d.Members() {
			if !ast.IsPropertySignatureDeclaration(m) || !ast.IsIdentifier(m.Name()) {
				return classType{}
			}
			if m.Name().Text() == key {
				v := s.annotation(m.Type())
				v.optional = v.optional || t.optional || m.QuestionToken() != nil
				return v
			}
		}
		d = s.links.singleBase(d, false)
	}
	return classType{}
}

func (s *classModel) accepts(want, got classType) bool {
	if want.kind == 0 || got.kind == 0 {
		return false
	}
	if want.kind == classObject && !want.promise && got.kind == classThis {
		return true
	}
	if want.kind == classUnknown && !want.promise {
		return true
	}
	if want.kind != got.kind || want.promise != got.promise || got.optional && !want.optional {
		return false
	}
	if want.decl == got.decl {
		return true
	}
	// A child may make optional properties required, preserving their types.
	child, base := got.decl, want.decl
	if child == nil || base == nil || !ast.IsInterfaceDeclaration(child) || !ast.IsInterfaceDeclaration(base) || ast.GetSourceFileOfNode(child) != ast.GetSourceFileOfNode(base) {
		return false
	}
	for range 8 {
		parent := s.links.singleBase(child, false)
		if parent == nil || !ast.IsInterfaceDeclaration(parent) || parent.TypeParameterList() != nil || ast.GetSourceFileOfNode(parent) != ast.GetSourceFileOfNode(base) {
			return false
		}
		for _, m := range child.Members() {
			if !ast.IsPropertySignatureDeclaration(m) || !ast.IsIdentifier(m.Name()) || m.Type() == nil || !s.sameInheritedProperty(parent, base, m) {
				return false
			}
		}
		if parent == base {
			return true
		}
		child = parent
	}
	return false
}

// Check the nearest declaration, including intervening overrides.
func (s *classModel) sameInheritedProperty(parent, base, m *ast.Node) bool {
	for range 8 {
		if parent == nil || !ast.IsInterfaceDeclaration(parent) || parent.TypeParameterList() != nil || ast.GetSourceFileOfNode(parent) != ast.GetSourceFileOfNode(base) {
			return false
		}
		for _, p := range parent.Members() {
			if !ast.IsPropertySignatureDeclaration(p) || !ast.IsIdentifier(p.Name()) {
				return false
			}
			if p.Name().Text() != m.Name().Text() {
				continue
			}
			if p.Type() == nil || m.QuestionToken() != nil && p.QuestionToken() == nil {
				return false
			}
			name := simpleTypeName(m.Type())
			return name != "" && name == simpleTypeName(p.Type()) || (m.Type().Kind == ast.KindStringKeyword || m.Type().Kind == ast.KindBooleanKeyword) && p.Type().Kind == m.Type().Kind
		}
		if parent == base {
			return false
		}
		parent = s.links.singleBase(parent, false)
	}
	return false
}
