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
