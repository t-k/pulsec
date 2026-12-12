package main

import (
	"os"
	"strings"
	"testing"
)

func writeAffected(t *testing.T, name, src string) {
	t.Helper()
	if err := os.WriteFile(name, []byte(src), 0600); err != nil {
		t.Fatal(err)
	}
}

const affectedConfig = `{"compilerOptions":{"strict":true,"types":[],"module":"esnext","moduleResolution":"bundler","target":"es2022","skipLibCheck":true}}`

func TestAffectedMatrix(t *testing.T) {
	table, err := os.ReadFile("../../../verification/pict/affected.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(strings.TrimSpace(string(table)), "\n")[1:] {
		t.Run(line, func(t *testing.T) {
			f := strings.Fields(line)
			mode, graph, edit := f[0], f[1], f[2]
			t.Chdir(t.TempDir())
			writeAffected(t, "tsconfig.json", affectedConfig)
			writeAffected(t, "stable.ts", "export const x = Math.random(); Promise.resolve();")
			prefix := ""
			if graph == "cycle" {
				prefix = "import type { Label } from './user'; export type Other = Label; "
			}
			writeAffected(t, "dep.ts", prefix+"export function value(){return 1;}")
			if graph != "separate" {
				spec := "./dep"
				if graph == "chain" {
					writeAffected(t, "barrel.ts", "export {value} from './dep';")
					spec = "./barrel"
				}
				writeAffected(t, "user.ts", "import {value} from '"+spec+"'; export type Label = number; export const n:number=value(); value();")
			}
			cache := t.TempDir()
			compare := func() moduleStats {
				var stats moduleStats
				args := []string{mode, "--json"}
				got, status := runStats(append(args, "--cache-dir", cache), &stats)
				want, code := run(append(args, "--reference"))
				if status != code || string(got) != string(want) {
					t.Fatalf("got %s want %s", got, want)
				}
				return stats
			}
			if s := compare(); s.Reused != 0 {
				t.Fatal(s)
			}
			replacement := map[string]string{"body": "2", "public": "Promise.resolve()", "syntax": "("}[edit]
			writeAffected(t, "dep.ts", prefix+"export function value(){return "+replacement+";}")
			s := compare()
			if edit != "syntax" && s.Reused != 1 {
				t.Fatalf("expected only stable.ts to be reused %+v", s)
			}
		})
	}
}

func TestAffectedInvalidation(t *testing.T) {
	t.Chdir(t.TempDir())
	writeAffected(t, "tsconfig.json", affectedConfig)
	writeAffected(t, "a.ts", "export const x=Math.random();")
	writeAffected(t, "b.ts", "export const b=3;")
	cache := t.TempDir()
	for _, step := range [][2]string{
		{"a.ts", "export const x=Math.random();"},
		{"b.ts", "export {}; declare global {interface Window { foo: number }}"},
		{"tsconfig.json", strings.Replace(affectedConfig, "true", "false", 1)},
		{"extra.ts", "export const extra = true;"},
	} {
		writeAffected(t, step[0], step[1])
		var s moduleStats
		got, code := runStats([]string{"check", "--cache-dir", cache, "--json"}, &s)
		if code != 0 || s.Reused != 0 {
			t.Fatal(s, string(got))
		}
	}
}

func TestAffectedImplicitEdges(t *testing.T) {
	for _, tc := range []struct{ name, config, dep, before, after, user, src string }{
		{"augmentation", `{"files":["base.ts","user.ts"],"compilerOptions":{"strict":true,"module":"esnext","moduleResolution":"bundler","types":[],"skipLibCheck":true}}`, "base.ts", "export interface X { p:string }", "export interface X { p:number }", "user.ts", "export {}; declare module './base' { interface X { p:string } }"},
		{"jsx", strings.Replace(affectedConfig, `"strict"`, `"jsx":"react-jsx","jsxImportSource":"custom","paths":{"custom/jsx-runtime":["./runtime.ts"]},"strict"`, 1), "runtime.ts", "export namespace JSX { export interface IntrinsicElements { thing: {} } }", "export namespace JSX { export interface IntrinsicElements { other: {} } }", "view.tsx", "export const view=<thing />;"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Chdir(t.TempDir())
			writeAffected(t, "tsconfig.json", tc.config)
			writeAffected(t, tc.dep, tc.before)
			writeAffected(t, tc.user, tc.src)
			args := []string{"check", "--json", "--cache-dir", t.TempDir()}
			if got, code := run(args); code != 0 {
				t.Fatal(string(got))
			}
			writeAffected(t, tc.dep, tc.after)
			got, code := run(args)
			want, status := run([]string{"check", "--json", "--reference"})
			if status != 1 || status != code || string(got) != string(want) {
				t.Fatalf("got %s want %s", got, want)
			}
		})
	}
}
func TestAffectedNamespace(t *testing.T) {
	for _, tc := range []struct {
		stmt string
		ok   bool
	}{
		{"export {Pattern,Pattern as P};", true},
		{"export {Missing};", false},
		{"export {Pattern,Pattern};", false},
		{"export {x} from './target';", false},
	} {
		stats, _ := moduleFixture(t, "check", "yes", map[string]string{"target.ts": "export const x=1;", "index.ts": "import * as Pattern from './target'; " + tc.stmt})
		if (stats.Forwarded == 1) != tc.ok {
			t.Fatal(tc.stmt, stats)
		}
	}
}

func TestAffectedLiteralSets(t *testing.T) {
	for _, tc := range []struct {
		src string
		ok  bool
	}{
		{"// features\nexport type All = | A | B\ntype A='x'|'y'\ntype B='z'", true},
		{"export type Header='Accept'|'Origin'; export type Custom=string & {}", true},
		{`export type Z="" | 'x';`, true},
		{"export type A=B; type B=A;", false},
		{"export type A='hi'; type B='unused';", false},
		{"export type A='hi'; type A='dup';", false},
		{"export type A=Unknown;", false},
		{"export type A=string & { x: Unknown };", false},
		{"// @ts-expect-error\nexport type A='hi';", false},
	} {
		stats, _ := moduleFixture(t, "check", "yes", map[string]string{"set.ts": tc.src, "other.ts": "export function f(){return Math.random()}"})
		if (stats.Independent == 1) != tc.ok {
			t.Errorf("%s %+v", tc.src, stats)
		}
	}
}
