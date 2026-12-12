package main

import (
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
	for _, n := range f.Statements.Nodes {
		if ast.IsModuleDeclaration(n) && ast.IsIdentifier(n.Name()) && n.Body() != nil && ast.IsModuleBlock(n.Body()) {
			for _, item := range n.Body().AsModuleBlock().Statements.Nodes {
				if !idx.declaration(n.Name().Text()+".", item) {
					return false
				}
			}
		} else if !idx.declaration("", n) {
			return false
		}
	}
	return true
}

type ambientSignature struct {
	index     ambientIndex
	namespace string
	params    map[string]bool
}

func (idx ambientIndex) declaration(prefix string, n *ast.Node) bool {
	if !ast.IsInterfaceDeclaration(n) || n.AsInterfaceDeclaration().HeritageClauses != nil {
		return false
	}
	sig := ambientSignature{idx, prefix, map[string]bool{}}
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
	for _, param := range params {
		t := param.AsTypeParameterDeclaration()
		if t.DefaultType != nil || t.Constraint != nil && !sig.valid(t.Constraint) {
			return false
		}
		sig.params[param.Name().Text()] = true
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
		if s.params[key] {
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
			if c := param.Constraint; c != nil && i < len(args) {
				if !ast.IsTypeReferenceNode(c) || !ast.IsTypeReferenceNode(args[i]) {
					return false
				}
				a, b := c.AsTypeReferenceNode().TypeName, args[i].AsTypeReferenceNode().TypeName
				if !ast.IsIdentifier(a) || !ast.IsIdentifier(b) || a.Text() != b.Text() || s.params[b.Text()] || len(args[i].TypeArguments()) != 0 || len(c.TypeArguments()) != 0 {
					return false
				}
			}
		}
		if i >= len(args) && !optional {
			return false
		}
	}
	return len(args) <= len(decls[0].TypeParameters())
}

func (s ambientSignature) valid(n *ast.Node) bool {
	if n == nil {
		return false
	}
	switch n.Kind {
	case ast.KindNumberKeyword, ast.KindStringKeyword, ast.KindBooleanKeyword, ast.KindBigIntKeyword, ast.KindSymbolKeyword, ast.KindObjectKeyword, ast.KindAnyKeyword, ast.KindVoidKeyword, ast.KindUndefinedKeyword, ast.KindUnknownKeyword, ast.KindNeverKeyword, ast.KindLiteralType, ast.KindThisType:
		return true
	case ast.KindTypeReference:
		return s.reference(n)
	case ast.KindUnionType, ast.KindIntersectionType, ast.KindTupleType, ast.KindTypeLiteral:
		return !n.ForEachChild(func(child *ast.Node) bool { return !s.valid(child) })
	case ast.KindArrayType:
		return s.valid(n.AsArrayTypeNode().ElementType)
	case ast.KindParenthesizedType, ast.KindOptionalType, ast.KindRestType, ast.KindPropertySignature:
		if n.Kind == ast.KindPropertySignature && ast.IsComputedPropertyName(n.Name()) {
			return false
		}
		return s.valid(n.Type())
	case ast.KindTypeOperator:
		op := n.AsTypeOperatorNode()
		return op.Operator == ast.KindReadonlyKeyword && s.valid(op.Type)
	case ast.KindCallSignature, ast.KindConstructSignature, ast.KindMethodSignature, ast.KindFunctionType, ast.KindIndexSignature:
		if n.Kind == ast.KindMethodSignature && ast.IsComputedPropertyName(n.Name()) {
			return false
		}
		if len(n.TypeParameters()) != 0 {
			return false
		}
		for _, p := range n.Parameters() {
			if !s.valid(p.Type()) {
				return false
			}
		}
		return s.valid(n.Type())
	}
	return false
}
