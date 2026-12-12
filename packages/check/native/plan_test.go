package main

import (
	"os"
	"strings"
	"testing"
)

func TestColdMatrix(t *testing.T) {
	table, err := os.ReadFile("../../../verification/pict/cold.tsv")
	if err != nil {
		t.Fatal(err)
	}
	examples := map[string][2]string{
		"generic":  {"export function id<T>(x:T):T{return x;} export const n=id(1)+2;", "export function id<T>(x:T):T{return 1;}"},
		"alias":    {"export type T = { value: string; extra?: number };", "export type T = { value: Unknown };"},
		"variable": {"export const n=Math.round(1);", "export const n:string=Math.round(1);"},
		"flow":     {"export function f(x:string|undefined){if(x){return x.length}return 0}", "export function f(x?:string){if(!x){return x.length}return 0}"},
		"class":    {"export interface T {n:number} export class A implements T{n=1}", "export interface T {n:number} export class A implements T{n='a'}"},
		"ambient":  {"interface C { v: number }", "interface C { v: Missing }"},
		"unused":   {"export function f(x:number){return x+1}", "export function f(x:number){return 1}"},
		"mapped":   {"export type M<T> = { [K in keyof T as K]: T[K] }", "export type M<T> = { [K in keyof T]: T['bad'] }"},
	}
	for _, row := range strings.Split(strings.TrimSpace(string(table)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			t.Chdir(t.TempDir())
			bad := f[1] == "no"
			src := examples[f[0]][0]
			if bad {
				src = examples[f[0]][1]
			}
			directive := f[2] == "expect"
			if directive {
				src = "// @ts-expect-error\n" + src
			}
			file := "app.ts"
			if f[0] == "ambient" {
				file = "app.d.ts"
			}
			writeAffected(t, file, src)
			writeAffected(t, "tsconfig.json", `{"compilerOptions":{"strict":true,"noUnusedParameters":true,"types":[],"module":"esnext","target":"es2022"}}`)
			var stats, ref moduleStats
			got, code := runStats([]string{"check", "--json"}, &stats)
			want, rc := runStats([]string{"check", "--json", "--reference"}, &ref)
			if code != rc || string(got) != string(want) {
				t.Fatalf("got %s want %s", got, want)
			}
			if stats.FullFallback+stats.Shared != stats.Semantic || ref.Shared != 0 || ref.FullFallback != ref.Semantic {
				t.Fatal(stats, ref)
			}
			if coldBatch != nil && !directive && stats.Shared != 1 {
				t.Fatal(stats)
			}
			if directive && stats.FullFallback != 1 {
				t.Fatal(stats)
			}
		})
	}
}
