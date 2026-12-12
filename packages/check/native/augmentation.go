package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
)

// Check each merge as a unit. All contributors must extend the same empty
// interface with disjoint property sets, or repeat the identical base.
func verifiedAugmentations(p *compiler.Program, groups map[*ast.SourceFile][]*ast.SourceFile, augmented map[*ast.SourceFile]bool) (map[*ast.SourceFile]bool, map[*ast.Node]*ast.Node) {
	origins := map[*ast.Node]*ast.Node{}
	verified := map[*ast.SourceFile]bool{}
	// Two different barrels can re-export the same interface. Resolve all
	// contributors first so a conflict cannot depend on map iteration order.
	type contribution struct {
		file, target *ast.SourceFile
		base         *ast.Node
	}
	byRoot := map[*ast.Node][]contribution{}
	invalid := map[*ast.SourceFile]bool{}
	for target, files := range groups {
		if target == nil || len(files) > 64 {
			invalid[target] = true
			continue
		}
		var root *ast.Node
		for _, f := range files {
			origin, base := augmentationBase(p, f, target, augmented)
			if origin == nil || root != nil && root != origin {
				invalid[target] = true
				continue
			}
			root = origin
			byRoot[root] = append(byRoot[root], contribution{f, target, base})
		}
	}
	for root, contributors := range byRoot {
		if len(contributors) > 64 {
			continue
		}
		owners := map[string]*ast.Node{}
		ok := true
		for _, item := range contributors {
			if invalid[item.target] {
				ok = false
				break
			}
			base := item.base
			shape := base
			if ast.IsTypeAliasDeclaration(base) {
				shape = base.Type()
			}
			if len(shape.Members()) == 0 {
				ok = false
				break
			}
			for _, field := range shape.Members() {
				if !ast.IsPropertySignatureDeclaration(field) || !ast.IsIdentifier(field.Name()) || field.Type() == nil {
					ok = false
					break
				}
				key := field.Name().Text()
				if owner := owners[key]; owner != nil && owner != base {
					ok = false
					break
				}
				owners[key] = base
			}
			if !ok {
				break
			}
		}
		if ok {
			// Preserve declaration identity for indexed accesses. One shape may
			// contribute to several interfaces, in which case no unique owner exists.
			for _, base := range owners {
				if prior, known := origins[base]; known && prior != root {
					origins[base] = nil
				} else {
					origins[base] = root
				}
			}
			for _, item := range contributors {
				verified[item.file] = true
			}
		}
	}
	// Unsupported augmentations can also reach the same declaration via
	// re-exports. Do not use a partial field index to certify a call site.
	if len(invalid) != 0 {
		return verified, nil
	}
	return verified, origins
}

func uniqueExport(target *ast.SourceFile, name string) *ast.Node {
	if target == nil || target.Symbol == nil {
		return nil
	}
	sym := target.Symbol.Exports[name]
	if sym == nil || len(sym.Declarations) != 1 {
		return nil
	}
	return sym.Declarations[0]
}

func augmentationBase(p *compiler.Program, f, target *ast.SourceFile, augmented map[*ast.SourceFile]bool) (*ast.Node, *ast.Node) {
	if len(f.ModuleAugmentations) != 1 || f.IsDeclarationFile || !strings.HasSuffix(f.FileName(), ".ts") || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.BindDiagnostics()) != 0 || augmented[f] {
		return nil, nil
	}
	spec := f.ModuleAugmentations[0]
	mod := spec.Parent
	if !ast.IsExternalModuleAugmentation(mod) || mod.Body() == nil || !ast.IsModuleBlock(mod.Body()) || len(mod.Body().Statements()) != 1 || localTarget(p, f, spec, nil) != target {
		return nil, nil
	}
	stmts := f.Statements.Nodes
	if len(stmts) < 2 || stmts[len(stmts)-1] != mod || len(mod.ModifierNodes()) != 1 || mod.ModifierNodes()[0].Kind != ast.KindDeclareKeyword {
		return nil, nil
	}
	imports := map[string]*ast.Node{}
	used, exported := map[string]bool{}, map[string]bool{}
	for _, stmt := range stmts[:len(stmts)-1] {
		if stmt.Modifiers() != nil {
			return nil, nil
		}
		switch stmt.Kind {
		case ast.KindImportDeclaration:
			d := stmt.AsImportDeclaration()
			if d.ImportClause == nil || d.Attributes != nil {
				return nil, nil
			}
			clause := d.ImportClause.AsImportClause()
			if clause.PhaseModifier != ast.KindTypeKeyword || clause.Name() != nil || clause.NamedBindings == nil || !ast.IsNamedImports(clause.NamedBindings) {
				return nil, nil
			}
			source := localTarget(p, f, d.ModuleSpecifier, nil)
			if source == nil {
				return nil, nil
			}
			for _, item := range clause.NamedBindings.AsNamedImports().Elements.Nodes {
				key := item.Name().Text()
				if augmented[source] || imports[key] != nil || !validBinding(key) || item.AsImportSpecifier().IsTypeOnly || item.AsImportSpecifier().PropertyName != nil || !directExport(source, key, true) {
					return nil, nil
				}
				decl := uniqueExport(source, key)
				if decl == nil || !ast.IsTypeAliasDeclaration(decl) && !ast.IsInterfaceDeclaration(decl) {
					return nil, nil
				}
				imports[key] = decl
			}
		case ast.KindExportDeclaration:
			d := stmt.AsExportDeclaration()
			if d.Attributes != nil || d.ExportClause == nil || !ast.IsNamedExports(d.ExportClause) {
				return nil, nil
			}
			source := localTarget(p, f, d.ModuleSpecifier, augmented)
			if d.ModuleSpecifier != nil && source == nil {
				return nil, nil
			}
			for _, item := range d.ExportClause.AsNamedExports().Elements.Nodes {
				key := item.Name().Text()
				if !ast.IsIdentifier(item.Name()) || exported[key] || item.AsExportSpecifier().PropertyName != nil || item.AsExportSpecifier().IsTypeOnly {
					return nil, nil
				}
				exported[key] = true
				if source == nil {
					if imports[key] == nil {
						return nil, nil
					}
					used[key] = true
				} else if !directExport(source, key, d.IsTypeOnly) {
					return nil, nil
				}
			}
		default:
			return nil, nil
		}
	}
	iface := mod.Body().Statements()[0]
	if !ast.IsInterfaceDeclaration(iface) || iface.Modifiers() != nil || len(iface.Members()) != 0 || len(iface.TypeParameters()) != 0 {
		return nil, nil
	}
	origin := uniqueExport(target, iface.Name().Text())
	if origin != nil && ast.IsExportSpecifier(origin) {
		d := origin.Parent.Parent.AsExportDeclaration()
		origin = uniqueExport(localTarget(p, target, d.ModuleSpecifier, augmented), originalName(origin))
	}
	if origin == nil || !ast.IsInterfaceDeclaration(origin) || len(origin.Members()) != 0 || len(origin.TypeParameters()) != 0 || origin.AsInterfaceDeclaration().HeritageClauses != nil {
		return nil, nil
	}
	clauses := iface.AsInterfaceDeclaration().HeritageClauses
	bases := ast.GetExtendsHeritageClauseElements(iface)
	if clauses == nil || len(clauses.Nodes) != 1 || len(bases) != 1 || !ast.IsTypeReferenceNode(bases[0]) || !ast.IsIdentifier(bases[0].AsTypeReferenceNode().TypeName) {
		return nil, nil
	}
	ref := bases[0]
	name := ref.AsTypeReferenceNode().TypeName.Text()
	base := imports[name]
	used[name] = true
	if base == nil || len(used) != len(imports) || base == origin {
		return nil, nil
	}
	if ast.IsInterfaceDeclaration(base) {
		if base.AsInterfaceDeclaration().HeritageClauses != nil {
			return nil, nil
		}
	} else if !ast.IsTypeLiteralNode(base.Type()) {
		return nil, nil
	}
	params, args := base.TypeParameters(), ref.TypeArguments()
	if len(params) != len(args) || len(params) > 1 || len(args) == 0 && ref.TypeArgumentList() != nil {
		return nil, nil
	}
	if len(args) == 1 && (args[0].Kind != ast.KindUnknownKeyword || params[0].AsTypeParameterDeclaration().Constraint != nil) {
		return nil, nil
	}
	return origin, base
}
