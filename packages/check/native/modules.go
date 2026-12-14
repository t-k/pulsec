package main

import (
	"context"
	"fmt"
	"os"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/bundled"
	"github.com/microsoft/typescript-go/internal/compiler"
	"github.com/microsoft/typescript-go/internal/tspath"
)

type moduleStats struct {
	Reused            int
	Independent       int
	Ambient           int
	Augmentations     int
	Forwarded         int
	Semantic          int
	Shared            int
	FullFallback      int
	LocalInitializers int
	TypedLint         int
	SyntaxOnly        int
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
		if !forwardNamed(classLinks{p, f, augmented, nil}, target, d, names) {
			return false
		}
	}
	return local == "" || used
}

func forwardNamed(l classLinks, target *ast.SourceFile, d *ast.ExportDeclaration, names map[string]bool) bool {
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
		if !namedExport(l.program, l.home, target, id.Text(), e.IsTypeOnly || d.IsTypeOnly, l.augmented) {
			return false
		}
	}
	return true
}

// Only trust built-ins supplied by the embedded libraries. Global declarations
// in skipped .d.ts files still participate in name resolution.
type standardNames struct {
	symbol, exclude, function, errorClass, collection, utilities bool
	globals                                                      *globalValues
}

func standardBindings(files []*ast.SourceFile) standardNames {
	var names, shadow standardNames
	globals := &globalValues{}
	inspect := func(table ast.SymbolTable) {
		globals.extra = append(globals.extra, table)
		shadow.symbol = shadow.symbol || table["Symbol"] != nil || table["SymbolConstructor"] != nil
		for _, name := range []string{"Error", "ErrorConstructor", "String", "StringConstructor", "JSON"} {
			shadow.errorClass = shadow.errorClass || table[name] != nil
		}
		shadow.collection = shadow.collection || table["Map"] != nil || table["Set"] != nil
		shadow.utilities = shadow.utilities || table["Extract"] != nil || table["Readonly"] != nil || table["Error"] != nil || table["PropertyKey"] != nil || table["Omit"] != nil || table["Exclude"] != nil
		shadow.function = shadow.function || table["Function"] != nil
		shadow.exclude = shadow.exclude || table["Exclude"] != nil
	}
	for _, f := range files {
		if bundled.IsBundled(f.FileName()) {
			switch f.FileName() {
			case bundled.LibPath() + "/lib.es2015.core.d.ts":
				globals.string2015 = true
			case bundled.LibPath() + "/lib.es2022.error.d.ts":
				globals.errorOptions = true
			case bundled.LibPath() + "/lib.es2017.string.d.ts":
				globals.stringPadding = true
			case bundled.LibPath() + "/lib.es2022.string.d.ts":
				globals.string2022 = true
			case bundled.LibPath() + "/lib.es2019.array.d.ts":
				globals.arrayFlat = true
			case bundled.LibPath() + "/lib.es2022.array.d.ts":
				globals.array2022 = true
			case bundled.LibPath() + "/lib.es2015.promise.d.ts":
				globals.promiseConstructor = true
			case bundled.LibPath() + "/lib.es2015.iterable.d.ts":
				globals.iterable = true
			case bundled.LibPath() + "/lib.es2018.promise.d.ts":
				globals.promiseFinally = true
			case bundled.LibPath() + "/lib.es2018.asynciterable.d.ts":
				globals.asyncIterable = true
			case bundled.LibPath() + "/lib.es2018.asyncgenerator.d.ts":
				globals.asyncGenerator = true
			case bundled.LibPath() + "/lib.es2015.generator.d.ts":
				globals.generator = true
			case bundled.LibPath() + "/lib.es2015.symbol.wellknown.d.ts":
				globals.tag = true
			case bundled.LibPath() + "/lib.dom.d.ts":
				globals.dom = f.Locals
			case bundled.LibPath() + "/lib.es2015.symbol.d.ts":
				names.symbol = true
			case bundled.LibPath() + "/lib.es2015.collection.d.ts":
				names.collection = true
			case bundled.LibPath() + "/lib.es5.d.ts":
				names.exclude = true
			}
			continue
		}
		if !ast.IsExternalModule(f) {
			inspect(f.Locals)
		}
		for _, m := range f.ModuleAugmentations {
			if ast.IsGlobalScopeAugmentation(m.Parent) {
				sym := m.Parent.Symbol()
				if sym == nil {
					return standardNames{}
				}
				inspect(sym.Exports)
			}
		}
	}
	return standardNames{globals: globals, collection: names.collection && !shadow.collection, utilities: names.exclude && !shadow.utilities, errorClass: names.exclude && !shadow.errorClass, function: names.exclude && !shadow.function, symbol: names.symbol && !shadow.symbol, exclude: names.exclude && !shadow.exclude}
}


func moduleDiagnostics(ctx context.Context, p *compiler.Program, stats *moduleStats, irEnabled, enabled, nodeExports bool, changes *affected, optimized bool) []*ast.Diagnostic {
	files := p.SourceFiles()
	augmented := map[*ast.SourceFile]bool{}
	groups := map[*ast.SourceFile][]*ast.SourceFile{}
	var names standardNames
	if enabled || irEnabled || nodeExports {
		names = standardBindings(files)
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
					irEnabled = false
					nodeExports = false
					break
				}
				target := p.GetSourceFile(mod.ResolvedFileName)
				augmented[target] = true
				groups[target] = append(groups[target], f)
			}
		}
	}
	verified, _ := verifiedAugmentations(p, groups, augmented)
	for target, augs := range groups {
		if len(augs) > 0 && verified[augs[0]] {
			continue
		}
		for _, stmt := range target.Statements.Nodes {
			if ast.IsExportDeclaration(stmt) && stmt.AsExportDeclaration().ModuleSpecifier != nil {
				if reexp := resolvedLocalTarget(p, target, stmt.AsExportDeclaration().ModuleSpecifier, nil, true); reexp != nil {
					augmented[reexp] = true
				}
			}
		}
	}
	var ambient ambientIndex
	if optimized {
		ambient = ambientScope(p, files)
	}
	type irCandidate struct {
		fileIdx int
		file    *ast.SourceFile
		ok      bool
	}
	var irCands []irCandidate
	handled := make([]bool, len(files))
	for fi, f := range files {
		if p.SkipTypeChecking(f, false) {
			handled[fi] = true
			continue
		}
		if changes != nil && changes.reuse[f.FileName()] != nil {
			stats.Reused++
			handled[fi] = true
			continue
		}
		if optimized && f.IsDeclarationFile && len(f.Statements.Nodes) == 0 && len(f.CommentDirectives) == 0 && len(f.DiagnosticDirectives()) == 0 && len(f.BindDiagnostics()) == 0 {
			stats.Independent++
			handled[fi] = true
			continue
		}
		if f.IsDeclarationFile && ambient != nil && !augmented[f] && ast.IsExternalModule(f) && !bundled.IsBundled(f.FileName()) && publicTypes(f, ambient) {
			stats.Independent++
			handled[fi] = true
			continue
		}
		if ambient.verify(f) {
			stats.Ambient++
			stats.Independent++
			handled[fi] = true
			continue
		}
		if enabled && verified[f] {
			stats.Independent++
			stats.Augmentations++
			handled[fi] = true
			continue
		}
		if (enabled || irEnabled || nodeExports) && ast.IsExternalModule(f) && (strings.HasSuffix(f.FileName(), ".ts") || strings.HasSuffix(f.FileName(), ".tsx")) && !tspath.IsDeclarationFileName(f.FileName()) && len(f.BindDiagnostics()) == 0 {
			// A group is verified atomically, so one contributor witnesses the group.
			canForward := !augmented[f] || len(groups[f]) > 0 && verified[groups[f][0]]
			nodes := f.Statements.Nodes
			if enabled && canForward && len(f.Imports()) > 0 && len(nodes) > 0 && (ast.IsExportDeclaration(nodes[0]) || ast.IsImportDeclaration(nodes[0])) && !strings.Contains(f.Text(), "@ts-") && simpleForward(p, f, augmented) {
				stats.Forwarded++
				handled[fi] = true
				continue
			}
			if !augmented[f] {
				irCands = append(irCands, irCandidate{fileIdx: fi, file: f})
				continue
			}
		}
	}
	profileEnabled := os.Getenv("PULSEC_PROFILE") == "1"
	var irWall time.Duration
	var irTimes []time.Duration
	if len(irCands) > 0 {
		var sharedAmb sharedAmbientIndex
		// Schedule largest source files first (LPT) to minimize parallel tail latency.
		if len(irCands) > 1 {
			sort.Slice(irCands, func(i, j int) bool {
				return len(irCands[i].file.Text()) > len(irCands[j].file.Text())
			})
		}
		tIR := time.Now()
		if profileEnabled {
			irTimes = make([]time.Duration, len(irCands))
		}
		workers := runtime.GOMAXPROCS(0)
		if workers < 1 {
			workers = 1
		}
		if workers > len(irCands) {
			workers = len(irCands)
		}
		if workers == 1 {
			for i := range irCands {
				var t0 time.Time
				if profileEnabled {
					t0 = time.Now()
				}
				irCands[i].ok = irVerifiedModule(p, irCands[i].file, augmented, names, &sharedAmb)
				if profileEnabled {
					irTimes[i] = time.Since(t0)
				}
			}
		} else {
			var next atomic.Int64
			var wg sync.WaitGroup
			wg.Add(workers)
			for w := 0; w < workers; w++ {
				go func() {
					defer wg.Done()
					for {
						idx := int(next.Add(1) - 1)
						if idx >= len(irCands) {
							return
						}
						var t0 time.Time
						if profileEnabled {
							t0 = time.Now()
						}
						irCands[idx].ok = irVerifiedModule(p, irCands[idx].file, augmented, names, &sharedAmb)
						if profileEnabled {
							irTimes[idx] = time.Since(t0)
						}
					}
				}()
			}
			wg.Wait()
		}
		irWall = time.Since(tIR)
		if profileEnabled {
			type profEntry struct {
				name string
				ok   bool
				dur  time.Duration
			}
			entries := make([]profEntry, len(irCands))
			var totalCPU time.Duration
			for i := range irCands {
				entries[i] = profEntry{name: irCands[i].file.FileName(), ok: irCands[i].ok, dur: irTimes[i]}
				totalCPU += irTimes[i]
			}
			sort.Slice(entries, func(i, j int) bool { return entries[i].dur > entries[j].dur })
			fmt.Fprintf(os.Stderr, "[profile] irCands=%d wall=%.1fms sum=%.1fms\n", len(irCands), float64(irWall)/1e6, float64(totalCPU)/1e6)
			for i := 0; i < len(entries) && i < 10; i++ {
				fmt.Fprintf(os.Stderr, "[profile]   #%d %.1fms ok=%v %s\n", i+1, float64(entries[i].dur)/1e6, entries[i].ok, entries[i].name)
			}
		}
		for i := range irCands {
			if irCands[i].ok {
				stats.Independent++
				handled[irCands[i].fileIdx] = true
			}
		}
	}
	var remaining []*ast.SourceFile
	for fi, f := range files {
		if !handled[fi] {
			remaining = append(remaining, f)
		}
	}
	stats.Semantic = len(remaining)
	stats.FullFallback = len(remaining)
	var byFile map[*ast.SourceFile][]*ast.Diagnostic
	tBatch := time.Now()
	if optimized && coldBatch != nil {
		byFile, stats.Shared, stats.LocalInitializers = coldBatch(p, ctx, remaining)
		stats.FullFallback -= stats.Shared
	} else {
		if stats.Independent+stats.Forwarded+stats.Reused == 0 {
			return p.GetSemanticDiagnostics(ctx, nil)
		}
		byFile = p.GetSemanticDiagnosticsWithoutNoEmitFiltering(ctx, remaining)
	}
	if profileEnabled {
		fmt.Fprintf(os.Stderr, "[profile] remaining=%d batch=%.1fms\n", len(remaining), float64(time.Since(tBatch))/1e6)
	}
	var ds []*ast.Diagnostic
	for _, f := range files {
		ds = append(ds, compiler.FilterNoEmitSemanticDiagnostics(byFile[f], p.Options())...)
		ds = append(ds, p.GetIncludeProcessorDiagnostics(f)...)
	}
	return ds
}
