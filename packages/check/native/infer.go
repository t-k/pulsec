package main

import (
	"reflect"
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
	"github.com/microsoft/typescript-go/internal/core"
	"github.com/microsoft/typescript-go/internal/diagnostics"
	"github.com/microsoft/typescript-go/internal/parser"
	"github.com/microsoft/typescript-go/internal/scanner"
	"github.com/microsoft/typescript-go/internal/tsoptions"
	"github.com/microsoft/typescript-go/internal/tspath"
	"github.com/microsoft/typescript-go/internal/vfs"
)

// Only accept closed ES modules. An unsupported file invalidates the entire
// result since it might introduce declarations visible in another file.
func inferProject(config *tsoptions.ParsedCommandLine, fs vfs.FS) ([]report, bool) {
	return inferClosed(config, fs, false)
}

// The accepted grammar has no debugger or expression statements. Lint can
// therefore skip both built-in visitors when every module passes this check.
func inferClosed(config *tsoptions.ParsedCommandLine, fs vfs.FS, shapesOnly bool) ([]report, bool) {
	if !supportsClosed(config) {
		return nil, false
	}
	_ = config.CompilerOptions()

	var ds []*ast.Diagnostic
	seen := make(map[string]bool)
	for _, name := range config.FileNames() {
		key := strings.ToLower(name)
		if !strings.HasSuffix(name, ".ts") || tspath.IsDeclarationFileName(key) || seen[key] {
			return nil, false
		}
		seen[key] = true
		text, ok := fs.ReadFile(name)
		if !ok {
			return nil, false
		}
		if shapesOnly || strings.ContainsAny(text, "@\\/") {
			return nil, false
		}
		file := parser.ParseSourceFile(ast.SourceFileParseOptions{FileName: name, Path: tspath.ToPath(name, config.GetCurrentDirectory(), fs.UseCaseSensitiveFileNames())}, text, core.ScriptKindTS)
		if len(file.Diagnostics()) > 0 || len(file.Statements.Nodes) == 0 {
			return nil, false
		}
		if !inferModule(file, text, &ds) {
			return nil, false
		}
	}
	return translate(compiler.SortAndDeduplicateDiagnostics(ds)), true
}

func inferModule(file *ast.SourceFile, text string, ds *[]*ast.Diagnostic) bool {
	types := make(map[string]string)
	for _, stmt := range file.Statements.Nodes {
		if !ast.IsVariableStatement(stmt) || stmt.Modifiers() == nil || len(stmt.Modifiers().Nodes) != 1 || stmt.Modifiers().Nodes[0].Kind != ast.KindExportKeyword {
			return false
		}
		list := stmt.AsVariableStatement().DeclarationList
		if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst {
			return false
		}
		decls := list.AsVariableDeclarationList().Declarations
		if decls.HasTrailingComma() {
			return false
		}
		for _, node := range decls.Nodes {
			decl := node.AsVariableDeclaration()
			id := node.Name()
			if !ast.IsIdentifier(id) || decl.ExclamationToken != nil || decl.Initializer == nil {
				return false
			}
			sym := id.Text()
			if types[sym] != "" || scanner.StringToToken(sym) != ast.KindUnknown || sym == "arguments" || sym == "eval" {
				return false
			}
			actual := inferScalar(decl.Initializer, types, text)
			if actual == "" {
				return false
			}
			target := actual
			if decl.Type != nil {
				target = inferScalar(decl.Type, types, text)
				if target == "" {
					return false
				}
			}
			if target != actual {
				loc := core.NewTextRange(scanner.GetTokenPosOfNode(id, file, false), id.End())
				*ds = append(*ds, ast.NewDiagnostic(file, loc, diagnostics.Type_0_is_not_assignable_to_type_1, actual, target))
			}
			types[sym] = target
		}
	}
	return true
}

func inferScalar(node *ast.Node, types map[string]string, text string) string {
	switch node.Kind {
	case ast.KindNumberKeyword:
		return "number"
	case ast.KindStringKeyword, ast.KindStringLiteral:
		return "string"
	case ast.KindBooleanKeyword, ast.KindTrueKeyword, ast.KindFalseKeyword:
		return "boolean"
	case ast.KindNumericLiteral:
		raw := strings.TrimSpace(text[node.Pos():node.End()])
		if len(raw) > 1 && raw[0] == '0' {
			return ""
		}
		return "number"
	case ast.KindIdentifier:
		return types[node.Text()]
	}
	return ""
}

func supportsClosed(config *tsoptions.ParsedCommandLine) bool {
	opts := config.CompilerOptions()
	if len(config.Errors) > 0 || len(config.ProjectReferences()) > 0 || len(config.FileNames()) == 0 {
		return false
	}
	if opts.Types == nil || len(opts.Types) != 0 || opts.NoEmit != core.TSTrue || opts.SkipLibCheck != core.TSTrue {
		return false
	}
	if opts.Module != core.ModuleKindESNext || opts.ModuleResolution != core.ModuleResolutionKindBundler {
		return false
	}
	if opts.Target < core.ScriptTargetES2020 || opts.Target > core.ScriptTargetESNext || opts.Jsx > core.JsxEmitPreserve {
		return false
	}
	// New compiler options must be reviewed before opting them in.
	allowed := core.CompilerOptions{AllowImportingTsExtensions: opts.AllowImportingTsExtensions, Types: opts.Types, NoEmit: opts.NoEmit, SkipLibCheck: opts.SkipLibCheck, Module: opts.Module, ModuleResolution: opts.ModuleResolution, Target: opts.Target, Jsx: opts.Jsx, Strict: opts.Strict, ConfigFilePath: opts.ConfigFilePath}
	if !reflect.DeepEqual(opts, &allowed) {
		return false
	}
	return true
}

// Forwarding uses the bound program and its actual resolution results. Build
// options that can affect declarations still run through the compiler.
func supportsForward(config *tsoptions.ParsedCommandLine) bool {
	o := config.CompilerOptions()
	if len(config.Errors) != 0 || len(config.ProjectReferences()) != 0 || !o.Strict.IsTrue() || !o.NoEmit.IsTrue() || !o.SkipLibCheck.IsTrue() || o.ModuleResolution != core.ModuleResolutionKindBundler {
		return false
	}
	switch o.Module {
	case core.ModuleKindES2020, core.ModuleKindES2022, core.ModuleKindESNext:
	default:
		return false
	}
	allowed := core.CompilerOptions{
		JsxFactory: o.JsxFactory, JsxFragmentFactory: o.JsxFragmentFactory, Paths: o.Paths, PathsBasePath: o.PathsBasePath,
		Types: o.Types, Lib: o.Lib, NoEmit: o.NoEmit, SkipLibCheck: o.SkipLibCheck, Module: o.Module, ModuleResolution: o.ModuleResolution, Target: o.Target, Jsx: o.Jsx, Strict: o.Strict, ConfigFilePath: o.ConfigFilePath, AllowImportingTsExtensions: o.AllowImportingTsExtensions, VerbatimModuleSyntax: o.VerbatimModuleSyntax,
		Composite: o.Composite, Declaration: o.Declaration, ESModuleInterop: o.ESModuleInterop, ForceConsistentCasingInFileNames: o.ForceConsistentCasingInFileNames, NoUnusedLocals: o.NoUnusedLocals, NoUnusedParameters: o.NoUnusedParameters, UseUnknownInCatchVariables: o.UseUnknownInCatchVariables, RootDir: o.RootDir, OutDir: o.OutDir,
	}
	return reflect.DeepEqual(o, &allowed)
}

// NodeNext has different rules for relative extensions and type-only exports.
// Opt into the ESM export checker separately from the bundler-based paths.
func supportsNodeExports(config *tsoptions.ParsedCommandLine) bool {
	o := config.CompilerOptions()
	if len(config.Errors) != 0 || len(config.ProjectReferences()) != 0 || !o.Strict.IsTrue() || !o.NoEmit.IsTrue() || o.Module != core.ModuleKindNodeNext || o.ModuleResolution != core.ModuleResolutionKindNodeNext || !o.VerbatimModuleSyntax.IsTrue() {
		return false
	}
	allowed := core.CompilerOptions{
		Types: o.Types, Lib: o.Lib, NoEmit: o.NoEmit, SkipLibCheck: o.SkipLibCheck, Module: o.Module, ModuleResolution: o.ModuleResolution, Target: o.Target, Strict: o.Strict, ConfigFilePath: o.ConfigFilePath,
		ForceConsistentCasingInFileNames: o.ForceConsistentCasingInFileNames, NoUnusedLocals: o.NoUnusedLocals, NoUnusedParameters: o.NoUnusedParameters, RootDir: o.RootDir, OutDir: o.OutDir,
		NoImplicitOverride: o.NoImplicitOverride, NoImplicitReturns: o.NoImplicitReturns, AllowUnreachableCode: o.AllowUnreachableCode, AllowUnusedLabels: o.AllowUnusedLabels, SourceMap: o.SourceMap, RemoveComments: o.RemoveComments, VerbatimModuleSyntax: o.VerbatimModuleSyntax, ErasableSyntaxOnly: o.ErasableSyntaxOnly,
	}
	return reflect.DeepEqual(o, &allowed)
}
