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
		"documented": {"/** @see {@link f} */ export function f():number{return 1}", "/** @see {@link f} */ export function f():number{return false}"},
		"generic":    {"export function id<T>(x:T):T{return x;} export const n=id(1)+2;", "export function id<T>(x:T):T{return 1;}"},
		"alias":      {"export type T = { value: string; extra?: number };", "export type T = { value: Unknown };"},
		"variable":   {"export const n=Math.round(1);", "export const n:string=Math.round(1);"},
		"flow":       {"export function f(x:string|undefined){if(x){return x.length}return 0}", "export function f(x?:string){if(!x){return x.length}return 0}"},
		"class":      {"export interface T {n:number} export class A implements T{n=1}", "export interface T {n:number} export class A implements T{n='a'}"},
		"ambient":    {"interface C { v: number }", "interface C { v: Missing }"},
		"unused":     {"export function f(x:number){return x+1}", "export function f(x:number){return 1}"},
		"mapped":     {"export type M<T> = { [K in keyof T as K]: T[K] }", "export type M<T> = { [K in keyof T]: T['bad'] }"},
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
			if f[2] == "ignore" {
				src = "// @ts-ignore\n" + src
			} else if directive {
				src = "// @ts-expect-error\n" + src
			}
			file := "app.ts"
			if f[0] == "ambient" {
				file = "app.d.ts"
			}
			writeAffected(t, file, src)
			writeAffected(t, "tsconfig.json", `{"compilerOptions":{"strict":true,"skipDefaultLibCheck":true,"noUnusedParameters":true,"types":[],"module":"esnext","target":"es2022"}}`)
			var stats, ref moduleStats
			got, code := runStats([]string{"check", "--json"}, &stats)
			want, rc := runStats([]string{"check", "--json", "--reference"}, &ref)
			if (rc == 1) != (f[2] != "ignore" && bad != directive) || code != rc || string(got) != string(want) {
				t.Fatalf("got %s want %s", got, want)
			}
			if stats.FullFallback+stats.Shared != stats.Semantic || ref.Shared != 0 || ref.FullFallback != ref.Semantic {
				t.Fatal(stats, ref)
			}
			if coldBatch != nil && (stats.Shared != 1 || stats.FullFallback != 0) {
				t.Fatal(stats)
			}
			if coldBatch == nil && stats.FullFallback != 1 {
				t.Fatal(stats)
			}
		})
	}
}

func TestColdDeclarationErrors(t *testing.T) {
	for _, tc := range []struct {
		name, src string
		code      int32
	}{
		{"class", "export class Base { get():string{return 1} }", 2322},
		{"namespace", "declare namespace Public { interface Data {value:Missing} }", 2304},
		{"merged", "export interface A { x:string } export interface A { x:number }", 2717},
		{"import", "import {missing} from './dep'; export const x=missing;", 2305},
		{"export", "export {missing} from './dep';", 2305},
		{"using", "/// <reference lib='esnext.disposable' />\nexport function f(){using x=1;return x;}", 2850},
		{"deferred", "export const f=():number=>'bad';", 2322},
		{"constraint", "export type B<T extends string>=T; export type X=B<false>;", 2344},
		{"index", "export interface X { [k:string]: number; bad: string }", 2411},
		{"incompatible", "interface A {x:number} export interface B extends A {x:string}", 2430},
		{"async-using", "/// <reference lib='esnext.disposable' />\nexport async function f(){await using x=1;return x;}", 2851},
		{"base", "export interface X extends Missing { bad:string }", 2304},
	} {
		t.Run(tc.name, func(t *testing.T) {
			files := map[string]string{"app.ts": tc.src}
			if strings.Contains(tc.src, "./dep") {
				files["dep.ts"] = "export const found=1;"
			}
			stats, ds := moduleFixture(t, "check", "yes", files)
			if coldBatch != nil && stats.Shared != 1 {
				t.Error(stats)
			}
			for _, d := range ds {
				if d.Code == tc.code {
					return
				}
			}
			t.Fatal(ds)
		})
	}
}

func TestColdDirectiveScope(t *testing.T) {
	for _, tc := range []struct {
		src   string
		count int
	}{
		{"// @ts-expect-error\r\n// reason\r\n\r\nexport const a: number='x', b: string=1;", 0},
		{"// @ts-expect-error\n// @ts-ignore\nexport const a:number='x';", 1},
		{"// @ts-ignore\nexport const a:number=1;\nexport const b:string=1;", 1},
		{"/** @param value a value */\nexport function f(value:number):string{return value}", 1},
	} {
		stats, ds := moduleFixture(t, "check", "no", map[string]string{"app.ts": tc.src})
		if len(ds) != tc.count || coldBatch != nil && stats.Shared != 1 {
			t.Errorf("%s: %+v %+v", tc.src, stats, ds)
		}
	}
}

func TestColdLiteralInitializers(t *testing.T) {
	for _, tc := range []struct {
		src           string
		count, errors int
	}{
		{"export function f(){let a=1; const b:string='a'; const c=true;return [a,b,c]}", 3, 0},
		{"export function f(){let a=1; a='bad';return a}", 1, 1},
		{"export function f(){const a:boolean=1;return a}", 0, 1},
		{"export function f(){const a:'x'='y';return a}", 0, 1},
		{"export function f(){\n// @ts-expect-error\nconst a:number=1;return a}", 1, 1},
		{"export function f(){const a=Math.random();return a}", 0, 0},
		{"export const tag='tag'; export function f(){return tag}", 1, 0},
	} {
		stats, ds := moduleFixture(t, "check", "no", map[string]string{"app.ts": tc.src, "use.ts": "import {f} from './app'; export const r=f()"})
		if len(ds) != tc.errors || coldBatch != nil && stats.Shared > 0 && stats.LocalInitializers != tc.count {
			t.Errorf("%s: %+v %+v", tc.src, stats, ds)
		}
	}
}
