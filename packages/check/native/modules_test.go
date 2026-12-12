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

func moduleFixture(t *testing.T, mode, allow string, files map[string]string, options ...string) (moduleStats, []report) {
	t.Helper()
	dir := filepath.ToSlash(t.TempDir())
	for name, src := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(src), 0600); err != nil {
			t.Fatal(err)
		}
	}
	path := dir + "/tsconfig.json"
	cfg := fmt.Sprintf(`{"compilerOptions":{"strict":true,"skipLibCheck":true,"types":[],"module":"esnext","moduleResolution":"bundler","target":"es2022","allowImportingTsExtensions":%t}}`, allow == "yes")
	if len(options) > 0 {
		cfg = strings.TrimSuffix(cfg, "}}") + "," + strings.Join(options, ",") + "}}"
	}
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
		`export const data = {hello:"world"} as const;`,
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
		"export const x = {key:missing} as const;",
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

func TestModuleExports(t *testing.T) {
	for _, tc := range []struct {
		src string
		ok  bool
	}{
		{"export {x as renamed} from './a'; export type {T} from './b';", true},
		{"export * from './a'; export * from './b';", true},
		{"export * from './a'; export * from './dup';", false},
		{"export {missing} from './a';", false},
		{"export {x} from './a'; export {x} from './dup';", false},
		{"export type {type T} from './b';", false},
		{"export * from './legacy';", false},
		{"export * from './a' with { type: 'json' };", false},
	} {
		files := map[string]string{"index.ts": tc.src, "a.ts": "export const x=1;", "b.ts": "export type T = number;", "dup.ts": "export const x=2;", "legacy.ts": "export = 1;"}
		stats, _ := moduleFixture(t, "check", "yes", files)
		if (stats.Forwarded == 1) != tc.ok {
			t.Errorf("%s %+v", tc.src, stats)
		}
	}
	stats, _ := moduleFixture(t, "check", "yes", map[string]string{"a.ts": "export const x = 1;", "b.ts": "export const y = 2;", "index.ts": "export {x} from './a';", "augment.ts": "import './b'; declare module './b' {interface B {n:number}}"})
	if stats.Forwarded != 1 {
		t.Fatal(stats)
	}
	stats, ds := moduleFixture(t, "check", "yes", map[string]string{"a.ts": "export const A={private:'private'} as const; export type A = (typeof A)[keyof typeof A];"})
	if stats.Independent != 1 || len(ds) > 0 {
		t.Fatal(stats, ds)
	}
}

func TestModuleBuildConfig(t *testing.T) {
	dir := filepath.ToSlash(t.TempDir())
	cfg := `{"compilerOptions":{"strict":true,"module":"es2020","moduleResolution":"bundler","target":"es2022","skipLibCheck":true,"declaration":true,"composite":true,"noUnusedLocals":true,"noUnusedParameters":true,"rootDir":".","outDir":"./out"}}`
	for name, src := range map[string]string{"tsconfig.json": cfg, "index.ts": "export {f} from './impl';", "impl.ts": "export function f(unused:string){return 1;}"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(src), 0600); err != nil {
			t.Fatal(err)
		}
	}
	var stats moduleStats
	r := request{cwd: dir, project: dir, mode: "check", stats: &stats}
	got := r.analyze(osvfs.FS())
	r.reference = true
	r.stats = nil
	want := r.analyze(osvfs.FS())
	if stats.Forwarded != 1 || !reflect.DeepEqual(got, want) || len(got) != 1 || got[0].Code != 6133 {
		t.Fatal(stats, got, want)
	}
}

func TestModuleSyntacticDiscards(t *testing.T) {
	stats, ds := moduleFixture(t, "lint", "yes", map[string]string{"ignored.ts": "export let x = 0; x = 1; void Promise.resolve(); true ? 1 : 2; debugger;", "checked.ts": "export const y=1; true ? 1 : Promise.resolve(); Promise.resolve();"})
	if stats.TypedLint != 1 || len(ds) != 3 {
		t.Fatal(stats, ds)
	}
}

func TestModuleCommonJSVerbatim(t *testing.T) {
	dir := filepath.ToSlash(t.TempDir())
	for name, src := range map[string]string{
		"tsconfig.json": `{"compilerOptions":{"strict":true,"module":"nodenext","moduleResolution":"nodenext","target":"es2022","skipLibCheck":true,"types":[],"verbatimModuleSyntax":true}}`,
		"package.json":  `{"type":"commonjs"}`,
		"index.ts":      "export {answer} from './target';",
		"target.ts":     "export const answer=1;",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(src), 0600); err != nil {
			t.Fatal(err)
		}
	}
	var stats moduleStats
	r := request{cwd: dir, project: dir, mode: "check", stats: &stats}
	got := r.analyze(osvfs.FS())
	r.reference = true
	r.stats = nil
	want := r.analyze(osvfs.FS())
	if stats.Forwarded != 0 || stats.Independent != 0 || stats.Semantic != 2 || !reflect.DeepEqual(got, want) {
		t.Fatal(stats, got, want)
	}
	for _, d := range got {
		if d.Code == 1287 {
			return
		}
	}
	t.Fatal("missing CommonJS export diagnostic", got)
}

func TestColdBuiltins(t *testing.T) {
	for _, c := range []struct {
		src, global string
		independent bool
	}{
		{"export type A=1|-2; export type B=A|3; export type C=Exclude<B,A>", "", true},
		{"export type A=1|A", "", false},
		{"export type A=Exclude<A,A>", "", false},
		{"export type A=1; export type B=Exclude<A,Missing>", "", false},
		{"export const tag=Symbol.for('@ts-tag');export type tag=typeof tag;", "", true},
		{"export const tag: unique symbol=Symbol('a')", "", true},
		{"export const override=Symbol.for('x');export type override=typeof override;", "", true},
		{"export type A=1; export type B=Exclude<A,A>; export type Exclude=2", "", false},
		{"export const tag=Symbol.for()", "", false},
		{"export const tag=Symbol(42)", "", false},
		{"export const tag=Symbol()", "export {}; declare global {interface SymbolConstructor {foo(): number}}", false},
		{"export const tag=Symbol()", "declare const Symbol: unknown", false},
		{"export const tag=Symbol();export const Symbol='x'", "", false},
		{"export const tag=Symbol();export type X=typeof missing", "", false},
	} {
		t.Run(c.src+c.global, func(t *testing.T) {
			files := map[string]string{"a.ts": c.src}
			if c.global != "" {
				files["extra.d.ts"] = c.global
			}
			stats, _ := moduleFixture(t, "check", "no", files)
			if (stats.Independent == 1) != c.independent {
				t.Fatal(stats)
			}
		})
	}
}

func TestColdLinkedExports(t *testing.T) {
	const imports = "import {Pair,Atom} from './dep';"
	const alias = "export type PickOne<A,B>=[B] extends [Atom] ? Exclude<A,B> : Exclude<Pair<A,B>,B>;"
	const types = "export type Atom=number|string;export type Pair<X,Y>={x:X,y:Y};"
	t.Run("unused-type-diagnostic", func(t *testing.T) {
		t.Chdir(t.TempDir())
		writeAffected(t, "tsconfig.json", `{"compilerOptions":{"strict":true,"skipLibCheck":true,"types":[],"module":"esnext","moduleResolution":"bundler","target":"es2022","allowImportingTsExtensions":false,"noUnusedParameters":true}}`)
		writeAffected(t, "dep.ts", types)
		writeAffected(t, "app.ts", imports+strings.Replace(alias, "<A,B>", "<A,B,C>", 1))
		var stats, ref moduleStats
		out, status := runStats([]string{"check", "--json"}, &stats)
		expected, code := runStats([]string{"check", "--reference", "--json"}, &ref)
		if status != 1 || status != code || string(out) != string(expected) || !strings.Contains(string(out), "6196") || stats.Semantic == 0 {
			t.Fatalf("%s %s %+v", out, expected, stats)
		}
	})
	const values = "export const fn=()=>1; export function other(){return 2}"
	const object = "import {fn,other} from './dep'; export const api={other,fn}"
	for _, tc := range []struct {
		name, dep, app string
		accept         bool
	}{
		{"conditional", types, imports + alias, true},
		{"constraint", strings.Replace(types, "X,Y", "X extends number,Y", 1), imports + alias, false},
		{"unused-generic", types, imports + strings.Replace(alias, "<A,B>", "<A,B,C>", 1), true},
		{"arity", types, imports + strings.Replace(alias, "Pair<A,B>", "Pair<A>", 1), false},
		{"unknown", types, imports + strings.Replace(alias, "Pair<A,B>", "Pair<A,X>", 1), false},
		{"recursive", "import {PickOne} from './app';" + strings.Replace(types, "{x:X,y:Y}", "PickOne<X,Y>", 1), imports + alias, false},
		{"values", values, object, true},
		{"type-only", values, strings.Replace(object, "import", "import type", 1), false},
		{"duplicate", values, strings.Replace(object, "other,fn", "other,fn,fn", 1), false},
		{"unused", values, strings.Replace(object, "other,fn", "other", 1), false},
		{"missing", values, strings.ReplaceAll(object, "other", "bad"), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stats, ds := moduleFixture(t, "check", "no", map[string]string{"app.ts": tc.app, "dep.ts": tc.dep})
			dep, _ := moduleFixture(t, "check", "no", map[string]string{"dep.ts": tc.dep})
			if tc.accept && len(ds) != 0 || (stats.Independent > dep.Independent) != tc.accept {
				t.Fatal(stats, dep, ds)
			}
		})
	}
}

func TestInterfaceAlias(t *testing.T) {
	const decl = "import type {Choice} from './choice'; export interface Box<A,B,C extends Choice,D=B>{x:A,y:B,z:C,w:D}"
	const use = "import type {Box} from './box'; export type Alias<T>=Box<T,unknown,any>; export type Item<T>=T|Alias<T>;"
	for _, tc := range []struct {
		name, choice, app string
		accept            bool
	}{
		{"union", "type Unit={key:string};export type Choice=Unit|'other'", use, true},
		{"object", "export type Choice={value:string}", use, true},
		{"never", "export type Choice=never", use, false},
		{"cyclic", "export type Choice=Choice", use, false},
		{"unknown", "export type Choice=string", strings.Replace(use, ",any>", ",unknown>", 1), false},
		{"missing", "export type Choice=string", strings.Replace(use, ",any>", ">", 1), false},
		{"extra", "export type Choice=string", strings.Replace(use, ",any>", ",any,T,T>", 1), false},
		{"self", "export type Choice=string", strings.Replace(use, "T|Alias<T>", "T|Item<T>", 1), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			files := map[string]string{"choice.ts": tc.choice, "box.ts": decl}
			dep, _ := moduleFixture(t, "check", "no", files)
			files["app.ts"] = tc.app
			stats, ds := moduleFixture(t, "check", "no", files)
			if (stats.Independent > dep.Independent) != tc.accept || tc.accept && len(ds) != 0 {
				t.Fatal(stats, dep, ds)
			}
		})
	}
}

func TestClosedSignatures(t *testing.T) {
	const prelude = "export const key=Symbol('test');"
	const alias = "export type Task=<T>(fn?:()=>T)=>T;"
	const object = "export const hooks:{run?:(f:()=>void)=>Task;next?:<T>(fn:()=>T)=>T}={};"
	const imported = "import type {Input} from './input';export type Kind='a'|'b'|undefined;export type Addr={kind?:Kind}&({host:string}|{}); export interface Context{addr:Addr} export type Read=(arg:Input)=>Context"
	for _, tc := range []struct {
		name, app string
		accept    bool
	}{
		{"generic", prelude + alias + object, true},
		{"prototype", prelude + "export const hooks:{toString?:number}={};", false},
		{"required", prelude + alias + strings.Replace(object, "run?", "run", 1), false},
		{"leak", prelude + alias + "export type Broken=T;", false},
		{"duplicate", prelude + "export interface X {a:string;a:number}", false},
		{"unknown", prelude + "export type Broken=(x:Missing)=>void;", false},
		{"records", imported, true},
		{"forward", strings.Replace(imported, "kind?:Kind", "kind?:Missing", 1), false},
		{"circular", strings.Replace(imported, "host:string", "host:Addr", 1), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			files := map[string]string{"app.ts": tc.app}
			if strings.HasPrefix(tc.app, "import") {
				files["input.ts"] = "export class Input<T=string>{value?:T}"
			}
			stats, ds := moduleFixture(t, "check", "no", files)
			if (stats.Independent > 0) != tc.accept || tc.accept && len(ds) != 0 {
				t.Fatal(stats, ds)
			}
		})
	}
}
