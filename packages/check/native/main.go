// Pulsec native project runner. Both modes operate on one resolved tsconfig.
package main

import (
	"context"
	"crypto/sha256"
	"embed"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"runtime/pprof"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/bundled"
	"github.com/microsoft/typescript-go/internal/checker"
	"github.com/microsoft/typescript-go/internal/compiler"
	"github.com/microsoft/typescript-go/internal/core"
	"github.com/microsoft/typescript-go/internal/locale"
	"github.com/microsoft/typescript-go/internal/parser"
	"github.com/microsoft/typescript-go/internal/scanner"
	"github.com/microsoft/typescript-go/internal/tsoptions"
	"github.com/microsoft/typescript-go/internal/tspath"
	"github.com/microsoft/typescript-go/internal/vfs"
	"github.com/microsoft/typescript-go/internal/vfs/osvfs"
)

type report struct {
	FileName string   `json:"fileName,omitempty"`
	Line     int      `json:"line,omitempty"`
	Column   int      `json:"column,omitempty"`
	RuleID   string   `json:"ruleId,omitempty"`
	Code     int32    `json:"code,omitempty"`
	Category string   `json:"category,omitempty"`
	Message  string   `json:"message"`
	Related  []report `json:"related,omitempty"`
}

func at(file *ast.SourceFile, pos int) report {
	if file == nil || pos < 0 {
		return report{}
	}
	line, col := scanner.GetECMALineAndUTF16CharacterOfPosition(file, pos)
	return report{FileName: file.FileName(), Line: line + 1, Column: int(col) + 1}
}

func describe(d *ast.Diagnostic, indent string) string {
	text := d.Localize(locale.Default)
	for _, child := range d.MessageChain() {
		text += "\n" + indent + describe(child, indent+"  ")
	}
	return text
}
func translate(ds []*ast.Diagnostic) []report {
	out := make([]report, 0, len(ds))
	for _, d := range ds {
		item := at(d.File(), d.Pos())
		item.Code = d.Code()
		item.Category = d.Category().Name()
		item.Message = describe(d, "  ")
		if len(d.RelatedInformation()) > 0 {
			item.Related = translate(d.RelatedInformation())
		}
		out = append(out, item)
	}
	return out
}

// Both native lint rules report only on specific statement kinds. For small
// root lists, parse those files first and avoid constructing the transitive
// program when there is no candidate, even inside a nested function.
func lintRootsClear(config *tsoptions.ParsedCommandLine, host compiler.CompilerHost, debugger bool) bool {
	files := config.FileNames()
	if len(files) == 0 || len(files) > 4 || len(config.ProjectReferences()) != 0 {
		return false
	}
	var candidate ast.Visitor
	candidate = func(node *ast.Node) bool {
		return node.Kind == ast.KindExpressionStatement || debugger && node.Kind == ast.KindDebuggerStatement || node.ForEachChild(candidate)
	}
	for _, name := range files {
		if (!strings.HasSuffix(name, ".ts") && !strings.HasSuffix(name, ".tsx")) || tspath.IsDeclarationFileName(name) {
			return false
		}
		text, ok := host.FS().ReadFile(name)
		if !ok || len(text) > 128<<10 {
			return false
		}
		file := parser.ParseSourceFile(ast.SourceFileParseOptions{FileName: name, Path: tspath.ToPath(name, host.GetCurrentDirectory(), host.FS().UseCaseSensitiveFileNames())}, text, core.EnsureScriptKindFromFileName(name))
		if len(file.Diagnostics()) != 0 || !ast.IsExternalModule(file) || file.ForEachChild(candidate) {
			return false
		}
	}
	return true
}

// 同梱版のトップレベル宣言の終端で分割する。更新で内容が変わった場合は通常の解析に戻す。
// 各断片の先頭に同じバイト長の文字列文を置き、子ノードとJSDocの位置を原文に合わせる。
func parseDOM(opts ast.SourceFileParseOptions, text string) *ast.SourceFile {
	if len(text) != 2349483 || runtime.GOMAXPROCS(0) < 4 {
		return nil
	}
	cuts := [...]int{0, 436353, 615947, 884382, 1179892, 1468755, 1766982, 2058007, len(text)}
	var parts [len(cuts) - 1]*ast.SourceFile
	spaces := strings.Repeat(" ", 4096)
	var wg sync.WaitGroup
	for i := range parts {
		wg.Go(func() {
			start, end := cuts[i], cuts[i+1]
			src := text[:end]
			if start > 0 {
				var b strings.Builder
				b.Grow(end)
				b.WriteByte('"')
				// 断片ごとに位置調整用の巨大な中間文字列を確保しない。
				padding := start - 3
				for padding >= len(spaces) {
					b.WriteString(spaces)
					padding -= len(spaces)
				}
				b.WriteString(spaces[:padding])
				b.WriteString(`";`)
				b.WriteString(text[start:end])
				src = b.String()
			}
			parts[i] = parser.ParseSourceFile(opts, src, core.ScriptKindTS)
		})
	}
	valid := fmt.Sprintf("%x", sha256.Sum256([]byte(text))) == "d6b1eba8496bdd0eed6fc8a685768fe01b2da4a0388b5fe7df558290bffcf32f"
	wg.Wait()
	if !valid {
		return nil
	}
	first, last := parts[0], parts[len(parts)-1]
	var factory ast.NodeFactory
	list := first.Statements
	list.Loc = last.Statements.Loc
	file := factory.NewSourceFile(opts, text, list, last.EndOfFileToken).AsSourceFile()
	file.Loc = last.Loc
	file.IsDeclarationFile = true
	file.ScriptKind = first.ScriptKind
	file.SetHasLazyJSDoc(true)
	file.Pragmas = first.Pragmas
	file.LibReferenceDirectives = first.LibReferenceDirectives
	file.EndOfFileToken.Parent = file.AsNode()
	for i, part := range parts {
		if len(part.Diagnostics()) != 0 {
			return nil
		}
		file.Flags |= part.Flags
		file.NodeCount += part.NodeCount
		file.IdentifierCount += part.IdentifierCount
		file.TextCount += part.TextCount
		if i > 0 {
			list.Nodes = append(list.Nodes, part.Statements.Nodes[1:]...)
			// 余分なSourceFileとEOF、位置調整用の式文と文字列を除く。
			file.NodeCount -= 4
			file.TextCount--
		}
	}
	for _, n := range list.Nodes {
		n.Parent = file.AsNode()
	}
	return file
}

type parallelLibHost struct{ compiler.CompilerHost }

func (h parallelLibHost) GetSourceFile(opts ast.SourceFileParseOptions) *ast.SourceFile {
	if opts.FileName == bundled.LibPath()+"/lib.dom.d.ts" && bundled.IsBundled(opts.FileName) {
		if text, ok := h.FS().ReadFile(opts.FileName); ok {
			if file := parseDOM(opts, text); file != nil {
				return file
			}
		}
	}
	return h.CompilerHost.GetSourceFile(opts)
}

func lintProject(config *tsoptions.ParsedCommandLine, host compiler.CompilerHost, rule string, r request) []report {
	if len(config.Errors) > 0 {
		return translate(config.Errors)
	}
	files := config.FileNames()
	ctx := context.Background()
	typed := rule != "no-debugger"
	var program *compiler.Program
	fast := lintOptions{calls: !r.reference}
	if typed {
		if !r.reference && lintRootsClear(config, host, rule != "no-floating-promises") {
			if r.stats != nil {
				r.stats.SyntaxOnly = len(files)
			}
			return nil
		}
		if !r.reference {
			host = parallelLibHost{host}
		}
		opts := config.CompilerOptions()
		previous := opts.Checkers
		if !r.reference && previous == nil && len(files) >= 64 && runtime.GOMAXPROCS(0) >= 6 && os.Getenv("GOMEMLIMIT") == "" {
			// 多数のルートで型問い合わせが競合する場合に限り、チェッカーを増やす。
			count := min(12, runtime.GOMAXPROCS(0))
			opts.Checkers = &count
		}
		program = compiler.NewProgram(compiler.ProgramOptions{Host: host, Config: config})
		opts.Checkers = previous
		program.BindSourceFiles()
		fast.syntax = !r.reference && standardLintGlobals(program.SourceFiles())
		r.changes.prepare(program, config)
	}
	buckets := make([][]report, len(files))
	var leases, reused atomic.Int64
	var group sync.WaitGroup
	lintOne := func(i int) {
		name := files[i]
		var file *ast.SourceFile
		if typed {
			file = program.GetSourceFile(name)
		} else if text, ok := host.FS().ReadFile(name); ok {
			file = parser.ParseSourceFile(ast.SourceFileParseOptions{FileName: name, Path: tspath.ToPath(name, host.GetCurrentDirectory(), host.FS().UseCaseSensitiveFileNames())}, text, core.EnsureScriptKindFromFileName(name))
		}
		if file == nil {
			buckets[i] = []report{{FileName: name, RuleID: "input-error", Message: "Cannot read project input"}}
			return
		}
		if len(file.Diagnostics()) > 0 {
			buckets[i] = translate(file.Diagnostics())
			for n := range buckets[i] {
				buckets[i][n].RuleID = "parse-error"
			}
			return
		}
		if r.changes != nil && r.changes.reuse[file.FileName()] != nil {
			buckets[i] = r.changes.reuse[file.FileName()].Reports
			reused.Add(1)
			return
		}
		var c *checker.Checker
		var release func()
		acquire := func() *checker.Checker {
			if c == nil {
				c, release = program.GetTypeCheckerForFileExclusive(ctx, file)
				if r.stats != nil {
					leases.Add(1)
				}
			}
			return c
		}
		defer func() {
			if release != nil {
				release()
			}
		}()
		if typed && r.reference {
			acquire()
		}
		walkRules(acquire, fast, file, rule != "no-floating-promises", typed, func(node *ast.Node, id, message string) {
			item := at(file, scanner.GetTokenPosOfNode(node, file, false))
			item.RuleID = id
			item.Message = message
			buckets[i] = append(buckets[i], item)
		})
	}
	var next atomic.Uint64
	for range min(len(files), runtime.GOMAXPROCS(0)) {
		group.Go(func() {
			for {
				i := int(next.Add(1) - 1)
				if i >= len(files) {
					return
				}
				lintOne(i)
			}
		})
	}
	group.Wait()
	if r.stats != nil {
		r.stats.Reused = int(reused.Load())
		r.stats.TypedLint = int(leases.Load())
	}
	result := []report{}
	for _, bucket := range buckets {
		result = append(result, bucket...)
	}
	return result
}

//go:embed *.go go.mod go.sum overlay/*.go.in
var sources embed.FS

var buildKey = sync.OnceValue(func() string {
	h := sha256.New()
	entries, err := sources.ReadDir(".")
	if err != nil {
		panic(err)
	}
	for _, e := range entries {
		if e.IsDir() || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		data, err := sources.ReadFile(e.Name())
		if err != nil {
			panic(err)
		}
		fmt.Fprintf(h, "%s:%d:", e.Name(), len(data))
		h.Write(data)
	}
	if coldBatch != nil {
		for _, name := range []string{"overlay/checker.go.in", "overlay/compiler.go.in"} {
			data, err := sources.ReadFile(name)
			if err != nil {
				panic(err)
			}
			h.Write(data)
		}
	}
	return string(h.Sum(nil))
})

func trace(route string) {
	if os.Getenv("PULSEC_NATIVE_TRACE") == "1" {
		fmt.Fprintln(os.Stderr, route)
	}
}

type request struct {
	cwd, mode, project, rule string
	json, reference          bool
	changes                  *affected
	stats                    *moduleStats
}

func (r request) analyze(fs vfs.FS) []report {
	fs = bundled.WrapFS(fs)
	path := tspath.GetNormalizedAbsolutePath(filepath.ToSlash(r.project), r.cwd)
	if fs.DirectoryExists(path) {
		path = filepath.Join(path, "tsconfig.json")
	}
	host := compiler.NewCachedFSCompilerHost(r.cwd, fs, bundled.LibPath(), nil, nil, nil)
	config, errors := tsoptions.GetParsedCommandLineOfConfigFile(filepath.ToSlash(path), &core.CompilerOptions{NoEmit: core.TSTrue}, nil, host, nil)
	if len(errors) > 0 {
		return translate(errors)
	}
	if r.mode == "lint" {
		trace("lint")
		if !r.reference {
			if _, ok := inferClosed(config, host.FS(), true); ok {
				if r.stats != nil {
					r.stats.Independent = len(config.FileNames())
				}
				return nil
			}
		}
		return lintProject(config, host, r.rule, r)
	}
	if !r.reference && len(config.Errors) == 0 {
		if result, ok := inferProject(config, host.FS()); ok {
			trace("infer")
			if r.stats != nil {
				r.stats.Independent = len(config.FileNames())
			}
			return result
		}
	}
	trace("compiler")
	if !r.reference && config.CompilerOptions().SkipLibCheck.IsTrue() {
		host = parallelLibHost{host}
	}
	program := newCheckProgram(compiler.ProgramOptions{Host: host, Config: config}, runtime.GOMAXPROCS(0), r.reference, os.Getenv("GOMEMLIMIT") != "")
	semantic := program.GetSemanticDiagnostics
	enabled := !r.reference && config.CompilerOptions().Strict == core.TSTrue && supportsClosed(config)
	forward := !r.reference && (enabled || supportsForward(config))
	if forward || r.stats != nil || r.changes != nil || !r.reference && coldBatch != nil {
		semantic = func(ctx context.Context, file *ast.SourceFile) []*ast.Diagnostic {
			if file != nil {
				return program.GetSemanticDiagnostics(ctx, file)
			}
			stats := r.stats
			if stats == nil {
				stats = &moduleStats{}
			}
			r.changes.prepare(program, config)
			if forward && r.changes == nil && program.Options().Jsx == core.JsxEmitReact {
				if ds, ok := jsxModuleDiagnostics(ctx, program, stats); ok {
					return ds
				}
			}
			// The TS module verifier has stricter resolution assumptions.
			o := program.Options()
			tsForward := forward && o.Paths == nil && o.PathsBasePath == "" && o.JsxFactory == "" && o.JsxFragmentFactory == ""
			return moduleDiagnostics(ctx, program, stats, forward, tsForward, !r.reference && supportsNodeExports(config), r.changes, !r.reference)
		}
	}
	ds := compiler.GetDiagnosticsOfAnyProgram(context.Background(), program, nil, false, program.GetBindDiagnostics, semantic)
	return translate(compiler.SortAndDeduplicateDiagnostics(ds))
}

const usage = "pulsec-native check|lint [-p tsconfig.json] [--rule no-debugger|no-floating-promises] [--json] [--cache-dir path] [--reference]\n"

func run(args []string) ([]byte, int) { return runStats(args, nil) }
func runStats(args []string, stats *moduleStats) ([]byte, int) {
	if len(args) == 0 || args[0] != "lint" && args[0] != "check" {
		if len(args) == 1 && args[0] == "--help" {
			return []byte(usage), 0
		}
		return []byte(usage), 2
	}
	cwd, err := os.Getwd()
	if err != nil {
		return []byte(err.Error()), 2
	}
	r := request{cwd: filepath.ToSlash(cwd), mode: args[0]}
	flags := flag.NewFlagSet("pulsec-native", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.StringVar(&r.project, "project", "tsconfig.json", "")
	flags.StringVar(&r.project, "p", "tsconfig.json", "")
	flags.StringVar(&r.rule, "rule", "", "")
	flags.BoolVar(&r.json, "json", false, "")
	flags.BoolVar(&r.reference, "reference", false, "")
	dump := flags.String("dump-oracle", "", "")
	dir := flags.String("cache-dir", "", "")
	if flags.Parse(args[1:]) != nil || flags.NArg() != 0 || r.rule != "" && (r.mode != "lint" || r.rule != "no-debugger" && r.rule != "no-floating-promises") {
		return []byte(usage), 2
	}
	if *dump != "" {
		return dumpOracle(r, *dump)
	}
	key := runtime.GOOS + "\x00" + cwd + "\x00" + strings.Join(args, "\x00")
	if *dir != "" {
		key = buildKey() + key
	}
	replay := true
	output, code := cached(osvfs.FS(), *dir, key, func(fs vfs.FS) ([]byte, int) {
		replay = false
		r.stats = stats
		if tracked, ok := fs.(*snapshotFS); ok && !r.reference && r.rule != "no-debugger" {
			r.changes = &affected{fs: tracked}
		}
		if r.stats == nil && os.Getenv("PULSEC_NATIVE_STATS") == "1" {
			r.stats = &moduleStats{}
		}
		reports := r.analyze(fs)
		r.changes.save(reports, r.mode)
		if os.Getenv("PULSEC_NATIVE_STATS") == "1" {
			_ = json.NewEncoder(os.Stderr).Encode(r.stats)
		}
		if reports == nil {
			reports = []report{}
		}
		status := 0
		var buf strings.Builder
		for _, item := range reports {
			if item.Category == "error" || item.RuleID != "" {
				status = 1
			}
			if !r.json {
				if item.FileName != "" {
					fmt.Fprintf(&buf, "%s:%d:%d ", item.FileName, item.Line, item.Column)
				}
				if item.Code != 0 {
					fmt.Fprintf(&buf, "TS%d ", item.Code)
				}
				fmt.Fprintln(&buf, item.RuleID, item.Message)
			}
		}
		if r.json {
			data, _ := json.Marshal(reports)
			return append(data, '\n'), status
		}
		return []byte(buf.String()), status
	})
	if replay {
		trace("replay")
	}
	return output, code
}
func main() {
	// A short-lived analysis allocates many transient AST objects. Bound the
	// heap while avoiding eager collection on small and medium projects.
	if os.Getenv("GOMEMLIMIT") == "" {
		debug.SetMemoryLimit(768 << 20)
	}
	if os.Getenv("GOGC") == "" {
		// With our default memory budget, delay early mark cycles during
		// parsing. Keep the previous growth policy for custom memory limits.
		if os.Getenv("GOMEMLIMIT") == "" {
			debug.SetGCPercent(10000)
		} else {
			debug.SetGCPercent(500)
		}
	}
	var profFile *os.File
	if profPath := os.Getenv("PULSEC_CPUPROF"); profPath != "" {
		if pf, err := os.Create(profPath); err == nil {
			profFile = pf
			_ = pprof.StartCPUProfile(pf)
		}
	}
	output, code := run(os.Args[1:])
	if profFile != nil {
		pprof.StopCPUProfile()
		_ = profFile.Close()
	}
	if code == 2 {
		os.Stderr.Write(output)
	} else {
		os.Stdout.Write(output)
	}
	os.Exit(code)
}
