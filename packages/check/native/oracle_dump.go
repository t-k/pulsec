package main

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"runtime"
	"sort"
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/bundled"
	"github.com/microsoft/typescript-go/internal/compiler"
	"github.com/microsoft/typescript-go/internal/core"
	"github.com/microsoft/typescript-go/internal/tsoptions"
	"github.com/microsoft/typescript-go/internal/tspath"
	"github.com/microsoft/typescript-go/internal/vfs/osvfs"
)

type oracleAstNode struct {
	Index  int    `json:"i"`
	Parent int    `json:"p"`
	Kind   string `json:"k"`
	Pos    int    `json:"pos"`
	End    int    `json:"end"`
	Flags  uint32 `json:"f,omitempty"`
}

type oracleAstFile struct {
	FileName string          `json:"fileName"`
	Nodes    []oracleAstNode `json:"nodes"`
}

type oracleSymDecl struct {
	FileName string `json:"fileName"`
	Kind     string `json:"k"`
	Pos      int    `json:"pos"`
	End      int    `json:"end"`
}

type oracleSym struct {
	Name  string          `json:"name"`
	Flags uint32          `json:"flags"`
	Decls []oracleSymDecl `json:"decls"`
}

type oracleTypeEntry struct {
	FileName string `json:"fileName"`
	Pos      int    `json:"pos"`
	End      int    `json:"end"`
	Name     string `json:"name"`
	Type     string `json:"type"`
}

type oracleProgramDump struct {
	Files   []string            `json:"files"`
	Libs    []string            `json:"libs"`
	Imports map[string][]string `json:"imports"`
}

func dumpOracle(r request, kind string) ([]byte, int) {
	fs := bundled.WrapFS(osvfs.FS())
	path := tspath.GetNormalizedAbsolutePath(filepath.ToSlash(r.project), r.cwd)
	if fs.DirectoryExists(path) {
		path = filepath.Join(path, "tsconfig.json")
	}
	host := compiler.NewCachedFSCompilerHost(r.cwd, fs, bundled.LibPath(), nil, nil, nil)
	config, errs := tsoptions.GetParsedCommandLineOfConfigFile(filepath.ToSlash(path), &core.CompilerOptions{NoEmit: core.TSTrue}, nil, host, nil)
	if len(errs) > 0 {
		return []byte(fmt.Sprintf("config error: %d\n", len(errs))), 2
	}
	program := newCheckProgram(compiler.ProgramOptions{Host: host, Config: config}, runtime.GOMAXPROCS(0), true, false)
	isUserFile := func(sf *ast.SourceFile) bool {
		return sf != nil && !program.IsSourceFileDefaultLibrary(sf.Path()) && !strings.Contains(sf.FileName(), "/bundled/")
	}

	switch kind {
	case "program":
		out := oracleProgramDump{Imports: map[string][]string{}}
		for _, sf := range program.GetSourceFiles() {
			if program.IsSourceFileDefaultLibrary(sf.Path()) {
				out.Libs = append(out.Libs, sf.FileName())
				continue
			}
			out.Files = append(out.Files, sf.FileName())
			var imps []string
			for _, imp := range sf.Imports() {
				imps = append(imps, imp.Text())
			}
			if len(imps) > 0 {
				sort.Strings(imps)
				out.Imports[sf.FileName()] = imps
			}
		}
		sort.Strings(out.Files)
		sort.Strings(out.Libs)
		b, _ := json.Marshal(out)
		return append(b, '\n'), 0

	case "ast":
		var files []oracleAstFile
		for _, sf := range program.GetSourceFiles() {
			if !isUserFile(sf) {
				continue
			}
			var nodes []oracleAstNode
			var walk func(n *ast.Node, parent int)
			walk = func(n *ast.Node, parent int) {
				if n == nil {
					return
				}
				idx := len(nodes)
				nodes = append(nodes, oracleAstNode{
					Index:  idx,
					Parent: parent,
					Kind:   n.Kind.String(),
					Pos:    n.Pos(),
					End:    n.End(),
					Flags:  uint32(n.Flags),
				})
				n.ForEachChild(func(child *ast.Node) bool {
					walk(child, idx)
					return false
				})
			}
			walk(sf.AsNode(), -1)
			files = append(files, oracleAstFile{FileName: sf.FileName(), Nodes: nodes})
		}
		sort.Slice(files, func(i, j int) bool { return files[i].FileName < files[j].FileName })
		b, _ := json.Marshal(files)
		return append(b, '\n'), 0

	case "symbols":
		_, done := program.GetTypeChecker(context.Background())
		defer done()
		var syms []oracleSym
		collectTable := func(tbl ast.SymbolTable) {
			for name, sym := range tbl {
				if sym == nil {
					continue
				}
				entry := oracleSym{Name: name, Flags: uint32(sym.Flags)}
				for _, d := range sym.Declarations {
					if d == nil {
						continue
					}
					sf := ast.GetSourceFileOfNode(d)
					if !isUserFile(sf) {
						continue
					}
					entry.Decls = append(entry.Decls, oracleSymDecl{
						FileName: sf.FileName(),
						Kind:     d.Kind.String(),
						Pos:      d.Pos(),
						End:      d.End(),
					})
				}
				if len(entry.Decls) == 0 {
					continue
				}
				sort.Slice(entry.Decls, func(i, j int) bool {
					if entry.Decls[i].FileName != entry.Decls[j].FileName {
						return entry.Decls[i].FileName < entry.Decls[j].FileName
					}
					return entry.Decls[i].Pos < entry.Decls[j].Pos
				})
				syms = append(syms, entry)
			}
		}
		for _, sf := range program.GetSourceFiles() {
			if !isUserFile(sf) {
				continue
			}
			if sf.Locals != nil {
				collectTable(sf.Locals)
			}
			if sf.Symbol != nil && sf.Symbol.Exports != nil {
				collectTable(sf.Symbol.Exports)
			}
		}
		sort.Slice(syms, func(i, j int) bool {
			if syms[i].Name != syms[j].Name {
				return syms[i].Name < syms[j].Name
			}
			if syms[i].Decls[0].FileName != syms[j].Decls[0].FileName {
				return syms[i].Decls[0].FileName < syms[j].Decls[0].FileName
			}
			return syms[i].Decls[0].Pos < syms[j].Decls[0].Pos
		})
		b, _ := json.Marshal(syms)
		return append(b, '\n'), 0

	case "types":
		c, done := program.GetTypeChecker(context.Background())
		defer done()
		var entries []oracleTypeEntry
		for _, sf := range program.GetSourceFiles() {
			if !isUserFile(sf) {
				continue
			}
			var walk func(n *ast.Node)
			walk = func(n *ast.Node) {
				if n == nil {
					return
				}
				if n.Kind == ast.KindIdentifier {
					t := c.GetTypeAtLocation(n)
					if t != nil {
						entries = append(entries, oracleTypeEntry{
							FileName: sf.FileName(),
							Pos:      n.Pos(),
							End:      n.End(),
							Name:     n.Text(),
							Type:     c.TypeToString(t),
						})
					}
				}
				n.ForEachChild(func(child *ast.Node) bool {
					walk(child)
					return false
				})
			}
			walk(sf.AsNode())
		}
		sort.Slice(entries, func(i, j int) bool {
			if entries[i].FileName != entries[j].FileName {
				return entries[i].FileName < entries[j].FileName
			}
			return entries[i].Pos < entries[j].Pos
		})
		b, _ := json.Marshal(entries)
		return append(b, '\n'), 0

	default:
		return []byte(fmt.Sprintf("unknown --dump-oracle kind: %s (expected ast|symbols|types|program)\n", kind)), 2
	}
}
