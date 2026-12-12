package main

import (
	"crypto/sha256"
	"encoding/json"
	"slices"
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
	"github.com/microsoft/typescript-go/internal/tsoptions"
	"github.com/microsoft/typescript-go/internal/tspath"
)

type moduleRecord struct {
	Hash    fingerprint
	Global  bool
	Imports []string
	Reports []report
}

type affected struct {
	fs      *snapshotFS
	current map[string]*moduleRecord
	reuse   map[string]*moduleRecord
}

// Rebuild resolution before trusting prior diagnostics. Any topology change
// invalidates the entire graph, including changes to unresolved imports.
func (a *affected) prepare(p *compiler.Program, config *tsoptions.ParsedCommandLine) {
	if a == nil || len(config.ProjectReferences()) != 0 || len(config.Errors) != 0 {
		return
	}
	graph := make(map[string]*moduleRecord)
	for _, f := range p.SourceFiles() {
		name := f.FileName()
		if len(f.Diagnostics()) != 0 {
			return
		}
		m := &moduleRecord{
			Hash: sha256.Sum256([]byte(f.Text())),
			Global: !ast.IsExternalModule(f) || !strings.HasSuffix(name, ".ts") || tspath.IsDeclarationFileName(name) ||
				len(f.ModuleAugmentations) != 0 || len(f.AmbientModuleNames) != 0 || len(f.ReferencedFiles) != 0 ||
				len(f.TypeReferenceDirectives) != 0 || len(f.LibReferenceDirectives) != 0,
		}
		// Resolution includes augmentations, JSX runtimes and compiler helpers
		// that have no corresponding import in the source text.
		for _, mod := range p.GetResolvedModules()[f.Path()] {
			if mod == nil || mod.ResolvedFileName == "" {
				m.Imports = append(m.Imports, "")
				continue
			}
			target := p.GetSourceFile(mod.ResolvedFileName)
			if target == nil {
				return
			}
			m.Imports = append(m.Imports, target.FileName())
		}
		slices.Sort(m.Imports)
		graph[name] = m
	}
	a.current = graph
	s := a.fs
	data, code, ok := readSnapshot(s, s.modulePath, s.moduleKey)
	var old map[string]*moduleRecord
	if !ok || code != 0 || s.invalid.Load() || json.Unmarshal(data, &old) != nil || len(old) != len(graph) {
		return
	}
	reverse := map[string][]string{}
	var queue []string
	for name, m := range graph {
		prev := old[name]
		if prev == nil || prev.Global != m.Global || !slices.Equal(m.Imports, prev.Imports) {
			return
		}
		for _, dep := range m.Imports {
			reverse[dep] = append(reverse[dep], name)
		}
		if m.Hash != prev.Hash {
			queue = append(queue, name)
		}
	}
	// Remove each affected vertex once, including in cycles. A global
	// dependent can change types even in files without an import edge.
	for len(queue) > 0 {
		name := queue[0]
		queue = queue[1:]
		if old[name] == nil {
			continue
		}
		if old[name].Global {
			return
		}
		delete(old, name)
		queue = append(queue, reverse[name]...)
	}
	a.reuse = old
}

func (a *affected) save(reports []report, mode string) {
	if a == nil || a.current == nil || a.fs.invalid.Load() || mode == "check" && len(reports) > 0 {
		return
	}
	for _, r := range reports {
		m := a.current[r.FileName]
		if m == nil || r.RuleID == "parse-error" || r.RuleID == "input-error" {
			return
		}
		m.Reports = append(m.Reports, r)
	}
	// Source contents are compared separately above. Retain all other
	// observations, including config, package metadata and negative probes.
	trace := map[probe]fingerprint{}
	for k, v := range a.fs.seen {
		if k.kind != readProbe || a.current[k.path] == nil {
			trace[k] = v
		}
	}
	if data, err := json.Marshal(a.current); err == nil {
		storeSnapshot(a.fs.modulePath, a.fs.moduleKey, data, 0, trace)
	}
}
