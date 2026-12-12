package main

import (
	"path"
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
)

// Only publish a signature after validating the whole module. Source files
// normally arrive dependency first. Cycles and out-of-order edges decline.
type shapeModules map[*ast.SourceFile]*shapeScope

func (checked shapeModules) verify(p *compiler.Program, f *ast.SourceFile) bool {
	text := f.Text()
	if len(text) > 1<<16 || strings.ContainsAny(text, "@\\\u2028\u2029") || strings.Contains(text, "///") || len(f.Diagnostics()) != 0 || len(f.ModuleAugmentations) != 0 {
		return false
	}
	s := newShapeScope()
	start := 0
	for _, stmt := range f.Statements.Nodes {
		if !ast.IsImportDeclaration(stmt) {
			break
		}
		imp := stmt.AsImportDeclaration()
		if stmt.Modifiers() != nil || imp.Attributes != nil || imp.ImportClause == nil || imp.ImportClause.Name() != nil || !ast.IsStringLiteral(imp.ModuleSpecifier) {
			return false
		}
		clause := imp.ImportClause.AsImportClause()
		if clause.NamedBindings == nil || !ast.IsNamedImports(clause.NamedBindings) || clause.PhaseModifier != ast.KindUnknown && clause.PhaseModifier != ast.KindTypeKeyword {
			return false
		}
		spec := imp.ModuleSpecifier.Text()
		if !strings.HasPrefix(spec, "./") && !strings.HasPrefix(spec, "../") {
			return false
		}
		mod := p.GetResolvedModuleFromModuleSpecifier(f, imp.ModuleSpecifier)
		if mod == nil || mod.IsExternalLibraryImport || len(mod.ResolutionDiagnostics) != 0 || mod.OriginalPath != "" {
			return false
		}
		want := path.Join(path.Dir(f.FileName()), spec)
		switch path.Ext(want) {
		case ".ts":
			if !p.Options().GetAllowImportingTsExtensions() {
				return false
			}
		case ".js":
			want = strings.TrimSuffix(want, ".js") + ".ts"
		case "":
			want += ".ts"
		default:
			return false
		}
		if mod.ResolvedFileName != want {
			return false
		}
		src := checked[p.GetSourceFile(want)]
		if src == nil {
			return false
		}
		for _, id := range clause.NamedBindings.AsNamedImports().Elements.Nodes {
			item := id.AsImportSpecifier()
			if !ast.IsIdentifier(id.Name()) || item.IsTypeOnly && clause.PhaseModifier == ast.KindTypeKeyword {
				return false
			}
			local := id.Name().Text()
			orig := local
			if item.PropertyName != nil {
				if !ast.IsIdentifier(item.PropertyName) {
					return false
				}
				orig = item.PropertyName.Text()
			}
			if !s.importName(src, orig, local, item.IsTypeOnly || clause.PhaseModifier == ast.KindTypeKeyword) {
				return false
			}
		}
		start = stmt.End()
	}
	body := text[start:]
	if strings.Contains(body, "/") || !s.check(body, true) {
		return false
	}
	checked[f] = s
	return true
}

func (s *shapeScope) importName(src *shapeScope, orig, local string, typeOnly bool) bool {
	if _, exists := s.exports[local]; exists || !src.exports[orig] || strings.HasPrefix(local, "__") || shapePrimitive(local) || local == "never" {
		return false
	}
	s.exports[local] = false
	if typ := src.aliases[orig]; typ != nil {
		s.aliases[local] = typ
		return true
	}
	if t, ok := src.generic[orig]; ok {
		s.generic[local] = t
		return true
	}
	if typeOnly {
		return false
	}
	if v := src.values[orig]; v != nil {
		s.values[local] = v
		return true
	}
	if fn, ok := src.funcs[orig]; ok {
		s.funcs[local] = fn
		return true
	}
	return false
}
