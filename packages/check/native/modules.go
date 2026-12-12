package main

import (
	"context"
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
	"github.com/microsoft/typescript-go/internal/tspath"
)

type moduleStats struct {
	Reused       int
	Independent  int
	Forwarded    int
	Semantic     int
	Shared       int
	FullFallback int
	TypedLint    int
}

func independentModule(text string) bool {
	return safeModuleText(text) && (!strings.ContainsAny(text, "@/") && checkShapes(text) || constantModule(text))
}
func safeModuleText(text string) bool {
	if len(text) > 1<<16 || strings.ContainsAny(text, "\\\u2028\u2029") || strings.Contains(text, "///") || strings.Contains(text, "@ts-") || strings.Contains(text, "@jsx") {
		return false
	}
	return true
}

// Generated dictionaries often pair a const assertion with an indexed
// value type. Only literal trees are admitted, so no external lookup is needed.
func constantModule(text string) (ok bool) {
	defer func() {
		if r := recover(); r != nil {
			if _, bad := r.(shapeUnsupported); !bad {
				panic(r)
			}
			ok = false
		}
	}()
	p := shapeParser{rest: text, comments: true}
	p.next()
	if p.tok != "export" {
		return false
	}
	values := map[string]bool{}
	aliases := map[string]bool{}
	for p.take("export") {
		switch {
		case p.take("const"):
			name := p.ident()
			if _, found := values[name]; found {
				return false
			}
			p.need("=")
			kind := p.dataValue()
			if !p.newline && p.take("as") {
				p.need("const")
			}
			values[name] = kind == "record"
		case p.take("type"):
			if p.newline {
				return false
			}
			name := p.ident()
			if aliases[name] {
				return false
			}
			aliases[name] = true
			p.need("=")
			p.need("(")
			p.need("typeof")
			ref := p.ident()
			if !values[ref] {
				return false
			}
			p.need(")")
			if p.newline {
				return false
			}
			p.need("[")
			p.need("keyof")
			p.need("typeof")
			p.need(ref)
			p.need("]")
		default:
			return false
		}
		if !p.take(";") && p.tok != "" && !p.newline {
			return false
		}
	}
	return p.tok == "" && len(values) > 0
}

func (p *shapeParser) dataValue() string {
	p.enter()
	defer func() { p.depth-- }()
	if p.take("{") {
		keys := map[string]bool{}
		for !p.take("}") {
			name := p.tok
			if name == "" || !shapeLetter(name[0]) || name == "__proto__" {
				panic(shapeUnsupported{})
			}
			p.next()
			if keys[name] {
				panic(shapeUnsupported{})
			}
			keys[name] = true
			p.need(":")
			p.dataValue()
			if !p.take(",") {
				p.need("}")
				break
			}
		}
		return "record"
	}
	if p.take("[") {
		for !p.take("]") {
			p.dataValue()
			if !p.take(",") {
				p.need("]")
				break
			}
		}
		return "array"
	}
	kind := ""
	token := p.tok
	switch {
	case token == "true" || token == "false":
		kind = "boolean"
	case len(token) > 0 && shapeDigit(token[0]):
		kind = "number"
	case len(token) > 1 && (token[0] == '\'' || token[0] == '"'):
		kind = "string"
	default:
		panic(shapeUnsupported{})
	}
	p.next()
	if p.depth > 1 && !p.newline && p.take("as") {
		p.need(kind)
	}
	return kind
}

// Verify explicit names through at most one alias. Star exports must be direct.
func simpleForward(p *compiler.Program, f *ast.SourceFile, augmented map[*ast.SourceFile]bool) bool {
	if len(f.Statements.Nodes) == 0 || len(f.Statements.Nodes) > 128 || strings.Contains(f.Text(), "\\") {
		return false
	}
	names := map[string]bool{}
	local := ""
	imported := ""
	used := false
	for i, n := range f.Statements.Nodes {
		if n.Modifiers() != nil {
			return false
		}
		var specifier *ast.Node
		var d *ast.ExportDeclaration
		switch {
		case i == 0 && ast.IsImportDeclaration(n):
			imp := n.AsImportDeclaration()
			if imp.Attributes != nil || imp.ImportClause == nil || imp.ImportClause.Name() != nil {
				return false
			}
			clause := imp.ImportClause.AsImportClause()
			if clause.PhaseModifier != ast.KindUnknown || clause.NamedBindings == nil {
				return false
			}
			switch binding := clause.NamedBindings; {
			case ast.IsNamespaceImport(binding):
				local = binding.Name().Text()
			case ast.IsNamedImports(binding) && len(binding.AsNamedImports().Elements.Nodes) == 1:
				item := binding.AsNamedImports().Elements.Nodes[0]
				if item.AsImportSpecifier().IsTypeOnly {
					return false
				}
				local = item.Name().Text()
				imported = originalName(item)
				if imported == "" {
					return false
				}
			default:
				return false
			}
			if !validBinding(local) {
				return false
			}
			specifier = imp.ModuleSpecifier
		case ast.IsExportDeclaration(n):
			d = n.AsExportDeclaration()
			if d.Attributes != nil {
				return false
			}
			specifier = d.ModuleSpecifier
			if specifier == nil {
				if local == "" || d.IsTypeOnly || d.ExportClause == nil || !ast.IsNamedExports(d.ExportClause) {
					return false
				}
				for _, spec := range d.ExportClause.AsNamedExports().Elements.Nodes {
					e := spec.AsExportSpecifier()
					id := spec.Name()
					if !ast.IsIdentifier(id) || names[id.Text()] || e.IsTypeOnly {
						return false
					}
					names[id.Text()] = true
					if e.PropertyName != nil {
						id = e.PropertyName
					}
					if !ast.IsIdentifier(id) || id.Text() != local {
						return false
					}
					used = true
				}
				continue
			}
		default:
			return false
		}
		target := localTarget(p, f, specifier, augmented)
		if target == nil {
			return false
		}
		exports := target.Symbol.Exports
		if d == nil {
			if imported != "" && !directExport(target, imported, false) {
				return false
			}
			continue
		}
		if d.ExportClause == nil {
			if d.IsTypeOnly {
				return false
			}
			for key, sym := range exports {
				if sym.Flags&(ast.SymbolFlagsAlias|ast.SymbolFlagsExportStar) != 0 || names[key] {
					return false
				}
				if key != "default" {
					names[key] = true
				}
			}
			continue
		}
		if !ast.IsNamedExports(d.ExportClause) {
			return false
		}
		for _, spec := range d.ExportClause.AsNamedExports().Elements.Nodes {
			e := spec.AsExportSpecifier()
			id := spec.Name()
			if !ast.IsIdentifier(id) || names[id.Text()] || e.IsTypeOnly && d.IsTypeOnly {
				return false
			}
			names[id.Text()] = true
			if e.PropertyName != nil {
				id = e.PropertyName
			}
			if !ast.IsIdentifier(id) || strings.HasPrefix(id.Text(), "__") {
				return false
			}
			if !namedExport(p, f, target, id.Text(), e.IsTypeOnly || d.IsTypeOnly, augmented) {
				return false
			}
		}
	}
	return local == "" || used
}

func moduleDiagnostics(ctx context.Context, p *compiler.Program, stats *moduleStats, independent, enabled bool, changes *affected, optimized bool) []*ast.Diagnostic {
	files := p.SourceFiles()
	augmented := map[*ast.SourceFile]bool{}
	if enabled {
		for _, f := range files {
			for _, m := range f.ModuleAugmentations {
				if !ast.IsStringLiteral(m) {
					continue
				}
				mod := p.GetResolvedModuleFromModuleSpecifier(f, m)
				if mod == nil || mod.ResolvedFileName == "" {
					if !strings.HasPrefix(m.Text(), ".") {
						continue
					}
					enabled = false
					break
				}
				augmented[p.GetSourceFile(mod.ResolvedFileName)] = true
			}
		}
	}
	checked := shapeModules{}
	var remaining []*ast.SourceFile
	for _, f := range files {
		if p.SkipTypeChecking(f, false) {
			continue
		}
		if changes != nil && changes.reuse[f.FileName()] != nil {
			stats.Reused++
			continue
		}
		if optimized && f.IsDeclarationFile && len(f.Statements.Nodes) == 0 && len(f.CommentDirectives) == 0 && len(f.DiagnosticDirectives()) == 0 && len(f.BindDiagnostics()) == 0 {
			stats.Independent++
			continue
		}
		if enabled && !augmented[f] && ast.IsExternalModule(f) && strings.HasSuffix(f.FileName(), ".ts") && !tspath.IsDeclarationFileName(f.FileName()) && len(f.BindDiagnostics()) == 0 {
			if len(f.Imports()) > 0 && len(f.Statements.Nodes) > 0 && (ast.IsExportDeclaration(f.Statements.Nodes[0]) || ast.IsImportDeclaration(f.Statements.Nodes[0])) && !strings.Contains(f.Text(), "@ts-") && simpleForward(p, f, augmented) {
				stats.Forwarded++
				continue
			}
			if independent && checked.verify(p, f) || len(f.Imports()) == 0 && (literalSets(f.Text()) || independent && safeModuleText(f.Text()) && constantModule(f.Text())) {
				stats.Independent++
				continue
			}
		}
		remaining = append(remaining, f)
	}
	stats.Semantic = len(remaining)
	stats.FullFallback = len(remaining)
	var byFile map[*ast.SourceFile][]*ast.Diagnostic
	if optimized && coldBatch != nil {
		byFile, stats.Shared = coldBatch(p, ctx, remaining)
		stats.FullFallback -= stats.Shared
	} else {
		if stats.Independent+stats.Forwarded+stats.Reused == 0 {
			return p.GetSemanticDiagnostics(ctx, nil)
		}
		byFile = p.GetSemanticDiagnosticsWithoutNoEmitFiltering(ctx, remaining)
	}
	var ds []*ast.Diagnostic
	for _, f := range files {
		ds = append(ds, compiler.FilterNoEmitSemanticDiagnostics(byFile[f], p.Options())...)
		ds = append(ds, p.GetIncludeProcessorDiagnostics(f)...)
	}
	return ds
}

// A public string union may refer to private literal sets. Restricting
// references to this one direction rules out cycles and unused locals.
func literalSets(text string) (ok bool) {
	if len(text) > 1<<16 || strings.ContainsAny(text, "\\\u2028\u2029") || strings.Contains(text, "///") || strings.Contains(text, "@ts-") || strings.Contains(text, "@jsx") {
		return false
	}
	defer func() {
		if r := recover(); r != nil {
			if _, bad := r.(shapeUnsupported); !bad {
				panic(r)
			}
			ok = false
		}
	}()
	p := shapeParser{rest: text, comments: true}
	p.next()
	if p.tok != "export" {
		return false
	}
	public := map[string]bool{}
	used := map[string]bool{}
	enums := map[string]bool{}
	for p.tok != "" {
		exported := p.take("export")
		if exported && p.take("enum") {
			name := p.ident()
			if _, dup := public[name]; dup || name[0] < 'A' || name[0] > 'Z' {
				return false
			}
			public[name] = true
			enums[name] = true
			p.need("{")
			members := map[string]bool{}
			for !p.take("}") {
				key := p.ident()
				if members[key] || key == "constructor" || key == "prototype" {
					return false
				}
				members[key] = true
				p.need("=")
				if len(p.tok) < 2 || p.tok[0] != '\'' && p.tok[0] != '"' {
					return false
				}
				p.next()
				if !p.take(",") {
					p.need("}")
					break
				}
			}
			p.take(";")
			continue
		}
		p.need("type")
		if p.newline {
			return false
		}
		name := p.ident()
		if _, dup := public[name]; dup || name[0] < 'A' || name[0] > 'Z' {
			return false
		}
		public[name] = exported
		if exported && p.newline {
			return false
		}
		p.need("=")
		if exported && p.take("keyof") {
			p.need("typeof")
			if !enums[p.ident()] {
				return false
			}
		} else if exported && p.take("string") {
			p.need("&")
			p.need("{")
			p.need("}")
		} else {
			p.take("|")
			for {
				if len(p.tok) >= 2 && (p.tok[0] == '\'' || p.tok[0] == '"') {
					p.next()
				} else if exported {
					used[p.ident()] = true
				} else {
					return false
				}
				if !p.take("|") {
					break
				}
			}
		}
		if !p.take(";") && p.tok != "" && !p.newline {
			return false
		}
	}
	for ref := range used {
		if exported, found := public[ref]; !found || exported {
			return false
		}
	}
	for name, exported := range public {
		if !exported && !used[name] {
			return false
		}
	}
	return true
}
