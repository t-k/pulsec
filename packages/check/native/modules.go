package main

import (
	"context"
	"path"
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
	"github.com/microsoft/typescript-go/internal/tspath"
)

type moduleStats struct {
	Independent int
	Forwarded   int
	Semantic    int
	TypedLint   int
}

func independentModule(text string) bool {
	if len(text) > 1<<16 || strings.ContainsAny(text, "\\\u2028\u2029") || strings.Contains(text, "///") || strings.Contains(text, "@ts-") || strings.Contains(text, "@jsx") {
		return false
	}
	if !strings.ContainsAny(text, "@/") && checkShapes(text) {
		return true
	}
	return constantModule(text)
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
			name := p.ident()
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

// Keep the compiler's program, binder and resolver intact. A forwarding
// module with one star cannot introduce a collision between star exports.
func simpleForward(p *compiler.Program, f *ast.SourceFile) bool {
	if len(f.Statements.Nodes) != 1 {
		return false
	}
	n := f.Statements.Nodes[0]
	if !ast.IsExportDeclaration(n) || n.Modifiers() != nil {
		return false
	}
	d := n.AsExportDeclaration()
	if d.IsTypeOnly || d.ExportClause != nil || d.Attributes != nil || d.ModuleSpecifier == nil || !ast.IsStringLiteral(d.ModuleSpecifier) {
		return false
	}
	name := d.ModuleSpecifier.Text()
	if !strings.HasPrefix(name, "./") || strings.ContainsAny(name[2:], "/\\:") || strings.Contains(f.Text(), "\\") {
		return false
	}
	resolved := p.GetResolvedModuleFromModuleSpecifier(f, d.ModuleSpecifier)
	if resolved == nil || len(resolved.ResolutionDiagnostics) > 0 || resolved.IsExternalLibraryImport || resolved.OriginalPath != "" {
		return false
	}
	want := path.Join(path.Dir(f.FileName()), name)
	if strings.HasSuffix(name, ".ts") {
		if !p.Options().GetAllowImportingTsExtensions() {
			return false
		}
	} else {
		want += ".ts"
	}
	if want != resolved.ResolvedFileName || want == f.FileName() || tspath.IsDeclarationFileName(want) {
		return false
	}
	target := p.GetSourceFile(want)
	if target == nil || !ast.IsExternalModule(target) || len(target.Diagnostics()) != 0 {
		return false
	}
	for _, stmt := range target.Statements.Nodes {
		if ast.IsExportAssignment(stmt) && stmt.AsExportAssignment().IsExportEquals {
			return false
		}
	}
	return true
}

func moduleDiagnostics(ctx context.Context, p *compiler.Program, stats *moduleStats, enabled bool) []*ast.Diagnostic {
	files := p.SourceFiles()
	for _, f := range files {
		if len(f.ModuleAugmentations) > 0 {
			enabled = false
			break
		}
	}
	var remaining []*ast.SourceFile
	for _, f := range files {
		if p.SkipTypeChecking(f, false) {
			continue
		}
		if enabled && ast.IsExternalModule(f) && strings.HasSuffix(f.FileName(), ".ts") && !tspath.IsDeclarationFileName(f.FileName()) && len(f.BindDiagnostics()) == 0 && !strings.Contains(f.Text(), "@ts-") {
			if simpleForward(p, f) {
				stats.Forwarded++
				continue
			}
			if independentModule(f.Text()) {
				stats.Independent++
				continue
			}
		}
		remaining = append(remaining, f)
	}
	stats.Semantic = len(remaining)
	if stats.Independent+stats.Forwarded == 0 {
		return p.GetSemanticDiagnostics(ctx, nil)
	}
	// Use the grouped checker pool for the remaining files, retaining both
	// noEmit filtering and include diagnostics even for independent modules.
	byFile := p.GetSemanticDiagnosticsWithoutNoEmitFiltering(ctx, remaining)
	var ds []*ast.Diagnostic
	for _, f := range files {
		ds = append(ds, compiler.FilterNoEmitSemanticDiagnostics(byFile[f], p.Options())...)
		ds = append(ds, p.GetIncludeProcessorDiagnostics(f)...)
	}
	return ds
}
