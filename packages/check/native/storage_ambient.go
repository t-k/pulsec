package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
)

// Follow a single value re-export in ambient modules. A merged declaration
// or a physical resolution may change the visible overload set.
func ambientClass(p *compiler.Program, spec *ast.Node, key string, depth int) *ast.Node {
	if depth > 4 || !ast.IsStringLiteral(spec) {
		return nil
	}
	if r := p.GetResolvedModuleFromModuleSpecifier(ast.GetSourceFileOfNode(spec), spec); r != nil && r.ResolvedFileName != "" {
		return nil
	}
	var mod *ast.Node
	for _, f := range p.SourceFiles() {
		for _, m := range f.ModuleAugmentations {
			if ast.IsStringLiteral(m) && m.Text() == spec.Text() {
				return nil
			}
		}
		if len(f.AmbientModuleNames) == 0 {
			continue
		}
		for _, s := range f.Statements.Nodes {
			if !ast.IsModuleDeclaration(s) || !ast.IsStringLiteral(s.Name()) || s.Name().Text() != spec.Text() {
				continue
			}
			if mod != nil || !f.IsDeclarationFile || ast.IsExternalModule(f) || len(f.Diagnostics()) != 0 || len(f.BindDiagnostics()) != 0 || s.Body() == nil || !ast.IsModuleBlock(s.Body()) {
				return nil
			}
			mod = s
		}
	}
	if mod == nil {
		return nil
	}
	body := mod.Body().Statements()
	if len(body) == 1 && ast.IsExportDeclaration(body[0]) {
		d := body[0].AsExportDeclaration()
		if d.IsTypeOnly || d.ExportClause != nil || d.ModuleSpecifier == nil || d.Attributes != nil {
			return nil
		}
		return ambientClass(p, d.ModuleSpecifier, key, depth+1)
	}
	var decl *ast.Node
	for _, m := range body {
		if ast.IsExportDeclaration(m) || ast.IsExportAssignment(m) {
			return nil
		}
		if !ast.IsClassDeclaration(m) || m.Name() == nil || !hasName(m.Name(), key) {
			continue
		}
		if decl != nil || m.Modifiers() != nil || m.AsClassDeclaration().HeritageClauses != nil {
			return nil
		}
		decl = m
	}
	if decl == nil || decl.Symbol() == nil || len(decl.Symbol().Declarations) != 1 {
		return nil
	}
	return decl
}

func storageParam(d *ast.Node) string {
	if len(d.TypeParameters()) != 1 {
		return ""
	}
	tp := d.TypeParameters()[0]
	if tp.Modifiers() != nil || tp.AsTypeParameterDeclaration().Constraint != nil || tp.AsTypeParameterDeclaration().DefaultType != nil || !publicName(tp.Name().Text()) {
		return ""
	}
	return tp.Name().Text()
}
func storageUnion(t *ast.Node) *ast.Node {
	if t == nil || t.Kind != ast.KindUnionType {
		return nil
	}
	xs := t.AsUnionTypeNode().Types.Nodes
	if len(xs) != 2 || xs[1].Kind != ast.KindUndefinedKeyword {
		return nil
	}
	return xs[0]
}

// Instantiate getStore(): T | undefined and run<R>(T, () => R): R
// using the class parameter and the callback's own result parameter.
func storageMethods(d *ast.Node, read, run string) bool {
	key := storageParam(d)
	if key == "" || read == run {
		return false
	}
	get, call, ctor := false, false, false
	for _, m := range d.Members() {
		if ast.IsConstructorDeclaration(m) {
			if ctor || m.Modifiers() != nil {
				return false
			}
			ctor = true
			for _, p := range m.Parameters() {
				if !chainParam(p) || p.QuestionToken() == nil {
					return false
				}
			}
			continue
		}
		// Quoted and computed names can participate in overload resolution.
		if m.Name() == nil || !ast.IsIdentifier(m.Name()) {
			return false
		}
		if m.Name().Text() != read && m.Name().Text() != run {
			continue
		}
		if !ast.IsMethodDeclaration(m) || m.Modifiers() != nil || m.QuestionToken() != nil || m.AsMethodDeclaration().AsteriskToken != nil {
			return false
		}
		ps := m.Parameters()
		if m.Name().Text() == read {
			if get || len(ps) != 0 || m.TypeParameterList() != nil || simpleTypeName(storageUnion(m.Type())) != key {
				return false
			}
			get = true
		} else if !call {
			r := storageParam(m)
			if r == "" || r == key || len(ps) != 2 || !plainParameter(ps[0]) || hasName(ps[0].Name(), "this") || !plainParameter(ps[1]) || simpleTypeName(ps[0].Type()) != key || simpleTypeName(m.Type()) != r {
				return false
			}
			cb := ps[1].Type()
			if !ast.IsFunctionTypeNode(cb) || cb.TypeParameterList() != nil || len(cb.Parameters()) != 0 || simpleTypeName(cb.Type()) != r {
				return false
			}
			call = true
		}
	}
	return get && call
}
