package main

import (
	"context"
	"strings"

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

func independentModule(text string) bool {
	return safeModuleText(text) && (!strings.ContainsAny(text, "@/") && checkShapes(text) || constantModule(text))
}

// Fixed substring searches avoid decoding every rune in a module.
func hasEscapeOrSeparator(text string) bool {
	return strings.Contains(text, "\\") || strings.Contains(text, "\u2028") || strings.Contains(text, "\u2029")
}

func safeModuleText(text string) bool {
	if len(text) > 1<<16 || hasEscapeOrSeparator(text) || strings.Contains(text, "///") || strings.Contains(text, "@ts-") || strings.Contains(text, "@jsx") {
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

// Symbol initializers require an unshadowed standard constructor.
func symbolConstants(f *ast.SourceFile) bool {
	text := f.Text()
	if len(text) > 1<<16 || !strings.Contains(text, "Symbol") || hasEscapeOrSeparator(text) || strings.Contains(text, "///") || strings.Contains(text, "@jsx") || len(f.CommentDirectives) != 0 || len(f.DiagnosticDirectives()) != 0 || f.Locals["Symbol"] != nil {
		return false
	}
	return closedSignatures(text, "")
}

func closedSignatures(text, imported string) (ok bool) {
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
	values, types := map[string]bool{}, map[string]bool{}
	s := signatures{&p, types}
	if imported != "" {
		types[imported] = false
	}
	sawSymbol := false
	for p.take("export") {
		if p.take("interface") {
			if p.newline {
				return false
			}
			name := p.ident()
			if _, found := types[name]; found {
				return false
			}
			s.record(false)
			types[name] = false
			p.take(";")
			continue
		} else if p.take("const") {
			if imported != "" {
				return false
			}
			name := p.ident()
			if values[name] {
				return false
			}
			unique := p.take(":")
			if unique && p.tok == "{" {
				s.record(true)
				p.need("=")
				p.need("{")
				p.need("}")
				values[name] = true
				if !p.take(";") && p.tok != "" && !p.newline {
					return false
				}
				continue
			}
			if unique {
				p.need("unique")
				p.need("symbol")
			}
			p.need("=")
			if p.take("Symbol") {
				sawSymbol = true
				registry := p.take(".")
				if registry {
					p.need("for")
				}
				p.need("(")
				if registry || p.tok != ")" {
					if !p.stringLiteral() {
						return false
					}
				}
				p.need(")")
			} else if unique || !p.stringLiteral() {
				return false
			}
			values[name] = true
		} else {
			p.need("type")
			if p.newline {
				return false
			}
			name := p.ident()
			if _, found := types[name]; found {
				return false
			}
			p.need("=")
			if p.take("typeof") {
				if !values[p.ident()] {
					return false
				}
			} else {
				s.signature()
			}
			types[name] = false
		}
		if !p.take(";") && p.tok != "" && !p.newline {
			return false
		}
	}
	return (sawSymbol || imported != "" && types[imported]) && p.tok == ""
}

func (p *shapeParser) stringLiteral() bool {
	if len(p.tok) < 2 || p.tok[0] != '\'' && p.tok[0] != '"' {
		return false
	}
	p.next()
	return true
}

func moduleDiagnostics(ctx context.Context, p *compiler.Program, stats *moduleStats, independent, enabled, nodeExports bool, changes *affected, optimized bool) []*ast.Diagnostic {
	files := p.SourceFiles()
	augmented := map[*ast.SourceFile]bool{}
	groups := map[*ast.SourceFile][]*ast.SourceFile{}
	var names standardNames
	if enabled || nodeExports {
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
					nodeExports = false
					break
				}
				target := p.GetSourceFile(mod.ResolvedFileName)
				augmented[target] = true
				groups[target] = append(groups[target], f)
			}
		}
	}
	verified, origins := verifiedAugmentations(p, groups, augmented)
	var ambient ambientIndex
	if optimized {
		ambient = ambientScope(p, files)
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
		if f.IsDeclarationFile && ambient != nil && !augmented[f] && ast.IsExternalModule(f) && !bundled.IsBundled(f.FileName()) && publicTypes(f, ambient) {
			stats.Independent++
			continue
		}
		if ambient.verify(f) {
			stats.Ambient++
			stats.Independent++
			continue
		}
		if enabled && verified[f] {
			stats.Independent++
			stats.Augmentations++
			continue
		}
		if (enabled || nodeExports) && ast.IsExternalModule(f) && strings.HasSuffix(f.FileName(), ".ts") && !tspath.IsDeclarationFileName(f.FileName()) && len(f.BindDiagnostics()) == 0 {
			if irOnlyEnabled {
				if !augmented[f] && irVerifiedModule(p, f, augmented, names) {
					stats.Independent++
					continue
				}
				remaining = append(remaining, f)
				continue
			}
			// A group is verified atomically, so one contributor witnesses the group.
			canForward := !augmented[f] || len(groups[f]) > 0 && verified[groups[f][0]]
			nodes := f.Statements.Nodes
			if enabled && canForward && len(f.Imports()) > 0 && len(nodes) > 0 && (ast.IsExportDeclaration(nodes[0]) || ast.IsImportDeclaration(nodes[0])) && !strings.Contains(f.Text(), "@ts-") && simpleForward(p, f, augmented) {
				stats.Forwarded++
				continue
			}
			local := !augmented[f] && independent && checked.verify(p, f)
			if !local && !augmented[f] && len(f.Imports()) > 0 {
				local = nodeExports && errorHierarchy(classLinks{p, f, augmented, nil}, names) || exportGroup(p, f, augmented, nodeExports) || lookupModule(p, f, augmented, names, nodeExports) || recordFactoryModule(classLinks{p, f, augmented, nil}, names, nodeExports) || classFlowModule(p, f, augmented, names, nodeExports) || asyncOverloads(p, f, augmented, names, nodeExports) || streamModule(classLinks{p, f, augmented, nil}, names, nodeExports) || guardedParse(classLinks{p, f, augmented, nil}, names, nodeExports) || parseOverloads(classLinks{p, f, augmented, nil}, names, nodeExports)
			}
			if !local && !augmented[f] && len(f.Imports()) == 0 {
				local = dictionaryModule(p, f, names, nodeExports) || enabled && chunkModule(classLinks{p, f, augmented, nil}, names)
			}
			if !local && !augmented[f] {
				local = irVerifiedModule(p, f, augmented, names) || byteModule(classLinks{p, f, augmented, nil}, names, nodeExports)
			}
			if enabled && !local && !augmented[f] {
				local = responseError(classLinks{p, f, augmented, nil}, names) || genericDelegate(classLinks{p, f, augmented, nil}, names) || indexedMethod(classLinks{p, f, augmented, nil}, names) || errorFamily(classLinks{p, f, augmented, nil}, names)
			}
			if enabled && !local && !augmented[f] {
				if len(f.Imports()) > 0 {
					local = providerModule(classLinks{p, f, augmented, nil}, names) || formatModule(classLinks{p, f, augmented, nil}, names) || bodyModule(classLinks{p, f, augmented, nil}, names) || componentModule(classLinks{p, f, augmented, nil}, names) || storageModule(classLinks{p, f, augmented, nil}, names) || headerModule(classLinks{p, f, augmented, nil}, names, origins) || redirectModule(classLinks{p, f, augmented, nil}, names) || promiseRaceModule(classLinks{p, f, augmented, nil}, names) || namespaceFactory(classLinks{p, f, augmented, nil}, names) || arrayFactory(classLinks{p, f, augmented, nil}, names) || typeNamespace(classLinks{p, f, augmented, nil}, names) || qualifiedTypes(classLinks{p, f, augmented, nil}, names) || factoryGuard(classLinks{p, f, augmented, nil}, names) || walkModule(classLinks{p, f, augmented, nil}, names) || variantModule(classLinks{p, f, augmented, nil}, names) || callForward(classLinks{p, f, augmented, nil}, names) || middlewareModule(classLinks{p, f, augmented, nil}, names) || localFlowModule(classLinks{p, f, augmented, nil}, names) || guardModule(p, f, augmented, names) || recordModule(p, f, augmented, names) || constructedModule(p, f, augmented) || linkedExport(p, f, augmented, names.exclude) || importedSignature(p, f, augmented) || identityModule(p, f, augmented, names) || functionModule(p, f, augmented, names) || symbolicModule(p, f, augmented, names)
				} else {
					local = taskModule(classLinks{p, f, augmented, nil}, names) || localFlowModule(classLinks{p, f, augmented, nil}, names) || recordModule(p, f, augmented, names) || symbolicModule(p, f, augmented, names) || contractModule(f, names, p.Options().GetEmitScriptTarget()) || errorClass(f, names, p.Options().Target) || literalSets(f.Text(), names.exclude) || names.symbol && symbolConstants(f) || independent && safeModuleText(f.Text()) && constantModule(f.Text())
				}
			}
			if local {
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
		byFile, stats.Shared, stats.LocalInitializers = coldBatch(p, ctx, remaining)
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

// Public unions can use earlier exports and private literal sets. Private
// sets have no references, so forward references cannot form cycles.
func literalSets(text string, exclude bool) (ok bool) {
	if !safeModuleText(text) {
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
	usesExclude := false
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
		if exported && exclude && p.take("Exclude") {
			p.need("<")
			left := p.ident()
			p.need(",")
			right := p.ident()
			p.need(">")
			if !public[left] || !public[right] || left == name || right == name || public["Exclude"] {
				return false
			}
			usesExclude = true
		} else if exported && p.take("keyof") {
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
				if !p.stringLiteral() {
					negative := p.take("-")
					if len(p.tok) > 0 && shapeDigit(p.tok[0]) {
						p.next()
					} else if exported && !negative {
						ref := p.ident()
						if ref == name {
							return false
						}
						if !public[ref] {
							used[ref] = true
						}
					} else {
						return false
					}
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
	if usesExclude {
		if _, shadow := public["Exclude"]; shadow || len(public) > 128 {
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
