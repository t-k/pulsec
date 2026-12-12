package main

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/microsoft/typescript-go/internal/vfs/osvfs"
)

func moduleFixture(t *testing.T, mode, allow string, files map[string]string) (moduleStats, []report) {
	t.Helper()
	dir := filepath.ToSlash(t.TempDir())
	for name, src := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(src), 0600); err != nil {
			t.Fatal(err)
		}
	}
	path := dir + "/tsconfig.json"
	cfg := fmt.Sprintf(`{"compilerOptions":{"strict":true,"skipLibCheck":true,"types":[],"module":"esnext","moduleResolution":"bundler","target":"es2022","allowImportingTsExtensions":%t}}`, allow == "yes")
	if err := os.WriteFile(path, []byte(cfg), 0600); err != nil {
		t.Fatal(err)
	}
	var stats moduleStats
	r := request{cwd: dir, mode: mode, project: path, stats: &stats}
	got := r.analyze(osvfs.FS())
	r.stats = nil
	r.reference = true
	want := r.analyze(osvfs.FS())
	if len(got) != len(want) || len(got) > 0 && !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v want %+v", got, want)
	}
	return stats, got
}
func TestModuleMatrix(t *testing.T) {
	table, err := os.ReadFile("../../../verification/pict/modules.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(table)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			spec := "./target"
			if f[2] == "ts" {
				spec += ".ts"
			}
			files := map[string]string{"index.ts": "export * from '" + spec + "';"}
			if f[0] != "missing" {
				files["target.ts"] = map[string]string{"script": "const x=1;", "module": "export const x=1;", "error": "export const bad:number=true;"}[f[0]]
			}
			stats, ds := moduleFixture(t, "check", f[1], files)
			eligible := (f[0] == "module" || f[0] == "error") && (f[1] == "yes" || f[2] == "bare")
			if (stats.Forwarded == 1) != eligible {
				t.Fatalf("%+v %v", stats, ds)
			}
			if f[0] == "error" && len(ds) == 0 {
				t.Fatal("lost target error")
			}
		})
	}
}
func TestModuleConstants(t *testing.T) {
	for _, src := range []string{
		"// generated\nexport const config = { abortEarly: true } as const;",
		"export const version = {major: 4,minor: 6,patch: 7 as number,} as const;",
		"/** @public */ export const Kind = {A:'a', B:'b'} as const; export type Kind = (typeof Kind)[keyof typeof Kind];",
		"export const a = 1\nexport const b = {n: 2}",
	} {
		stats, ds := moduleFixture(t, "check", "no", map[string]string{"data.ts": src})
		if len(ds) > 0 || stats.Independent != 1 || stats.Semantic != 0 {
			t.Fatalf("%q %+v %+v", src, stats, ds)
		}
	}
	for _, src := range []string{
		"// @ts-expect-error\nexport const x=1;",
		"/// <reference path='missing.ts'/>\nexport const x=1;",
		"export const o={x: 1,x: 2} as const;",
		"export const x = 1 as string;",
		"export const x = 1 as const; export type T = (typeof x)[keyof typeof missing];",
		"export const x = 1; export const x = 2;",
		"export const bad = {x:1} /*",
	} {
		stats, ds := moduleFixture(t, "check", "no", map[string]string{"data.ts": src})
		if len(ds) == 0 || stats.Independent != 0 {
			t.Fatalf("%q %+v %+v", src, stats, ds)
		}
	}
}
func TestModuleMixed(t *testing.T) {
	files := map[string]string{"data.ts": "export const options = {n: 1} as const;", "main.ts": "import {options} from './data'; export const x:string=options.n; Promise.resolve(); Promise.resolve();", "other.ts": "export function f(){debugger;}"}
	s, d := moduleFixture(t, "check", "yes", files)
	if s.Independent != 1 || s.Semantic != 2 || len(d) != 1 || d[0].Code != 2322 {
		t.Fatal(s, d)
	}
	s, d = moduleFixture(t, "lint", "yes", files)
	if s.TypedLint != 1 || len(d) != 3 {
		t.Fatal(s, d)
	}
}
