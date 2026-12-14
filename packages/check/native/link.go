package main

import (
	"path"
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
	"github.com/microsoft/typescript-go/internal/scanner"
	"github.com/microsoft/typescript-go/internal/tspath"
)

func validBinding(name string) bool {
	return name != "eval" && name != "arguments" && scanner.StringToToken(name) == ast.KindUnknown
}

func localTarget(p *compiler.Program, f *ast.SourceFile, specifier *ast.Node, augmented map[*ast.SourceFile]bool) *ast.SourceFile {
	return resolvedLocalTarget(p, f, specifier, augmented, false)
}

func resolvedLocalTarget(p *compiler.Program, f *ast.SourceFile, specifier *ast.Node, augmented map[*ast.SourceFile]bool, declarations bool) *ast.SourceFile {
	if specifier == nil || !ast.IsStringLiteral(specifier) {
		return nil
	}
	spec := specifier.Text()
	isRel := strings.HasPrefix(spec, "./") || strings.HasPrefix(spec, "../")
	if !isRel && p.Options().Paths == nil {
		return nil
	}
	mod := p.GetResolvedModuleFromModuleSpecifier(f, specifier)
	if mod == nil || mod.IsExternalLibraryImport || len(mod.ResolutionDiagnostics) != 0 || mod.OriginalPath != "" {
		return nil
	}
	var want string
	if !isRel {
		want = mod.ResolvedFileName
		if !strings.HasSuffix(want, ".ts") && !strings.HasSuffix(want, ".tsx") {
			return nil
		}
		if want == f.FileName() || (!declarations && tspath.IsDeclarationFileName(want)) {
			return nil
		}
	} else {
		want = path.Join(path.Dir(f.FileName()), spec)
		switch path.Ext(want) {
		case ".ts":
			if !(declarations && tspath.IsDeclarationFileName(want)) && !p.Options().GetAllowImportingTsExtensions() {
				return nil
			}
		case ".js":
			want = strings.TrimSuffix(want, ".js") + ".ts"
		case "":
			if mod.ResolvedFileName == want+"/index.ts" {
				want += "/index.ts"
			} else {
				want += ".ts"
			}
		default:
			if mod.ResolvedFileName == want+".ts" {
				want += ".ts"
			} else if mod.ResolvedFileName == want+"/index.ts" {
				want += "/index.ts"
			} else {
				return nil
			}
		}
		if mod.ResolvedFileName != want || want == f.FileName() || !declarations && tspath.IsDeclarationFileName(want) {
			return nil
		}
	}
	target := p.GetSourceFile(want)
	if target == nil || augmented[target] || target.Symbol == nil || !ast.IsExternalModule(target) || len(target.Diagnostics()) != 0 || len(target.BindDiagnostics()) != 0 {
		return nil
	}
	for _, stmt := range target.Statements.Nodes {
		if ast.IsExportAssignment(stmt) && stmt.AsExportAssignment().IsExportEquals {
			return nil
		}
	}
	return target
}

func originalName(spec *ast.Node) string {
	var prop *ast.Node
	if ast.IsImportSpecifier(spec) {
		prop = spec.AsImportSpecifier().PropertyName
	} else {
		prop = spec.AsExportSpecifier().PropertyName
	}
	if prop == nil {
		prop = spec.Name()
	}
	if !ast.IsIdentifier(prop) || strings.HasPrefix(prop.Text(), "__") {
		return ""
	}
	return prop.Text()
}

func directExport(target *ast.SourceFile, name string, typeOnly bool) bool {
	sym := target.Symbol.Exports[name]
	if sym == nil || sym.Flags&ast.SymbolFlagsAlias != 0 {
		return false
	}
	if typeOnly {
		return sym.Flags&(ast.SymbolFlagsType|ast.SymbolFlagsNamespace) != 0
	}
	return sym.Flags&ast.SymbolFlagsValue != 0
}

func namedExport(p *compiler.Program, origin, target *ast.SourceFile, name string, typeOnly bool, augmented map[*ast.SourceFile]bool) bool {
	if directExport(target, name, typeOnly) {
		return true
	}
	sym := target.Symbol.Exports[name]
	if sym == nil || sym.Flags&ast.SymbolFlagsAlias == 0 || len(sym.Declarations) != 1 {
		return false
	}
	spec := sym.Declarations[0]
	if !ast.IsExportSpecifier(spec) {
		return false
	}
	d := spec.Parent.Parent.AsExportDeclaration()
	if d.Attributes != nil || !typeOnly && (d.IsTypeOnly || spec.AsExportSpecifier().IsTypeOnly) {
		return false
	}
	source := d.ModuleSpecifier
	key := originalName(spec)
	if source == nil {
		// A local export may itself name an imported binding.
		for _, stmt := range target.Statements.Nodes {
			if !ast.IsImportDeclaration(stmt) {
				continue
			}
			imp := stmt.AsImportDeclaration()
			if imp.ImportClause == nil || imp.Attributes != nil {
				continue
			}
			c := imp.ImportClause.AsImportClause()
			if c.PhaseModifier != ast.KindUnknown || c.NamedBindings == nil || !ast.IsNamedImports(c.NamedBindings) {
				continue
			}
			for _, item := range c.NamedBindings.AsNamedImports().Elements.Nodes {
				if item.Name().Text() == key && !item.AsImportSpecifier().IsTypeOnly {
					source = imp.ModuleSpecifier
					key = originalName(item)
					break
				}
			}
			if source != nil {
				break
			}
		}
	}
	next := localTarget(p, target, source, augmented)
	return next != nil && next != origin && key != "" && directExport(next, key, typeOnly)
}
