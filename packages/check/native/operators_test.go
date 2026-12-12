package main

import (
	"os"
	"strings"
	"testing"
)

func TestOperatorMatrix(t *testing.T) {
	rows, err := os.ReadFile("../../../verification/pict/operators.tsv")
	if err != nil {
		t.Fatal(err)
	}
	cases := map[string][3]string{
		"recursive": {"export type F<T>=T extends (infer U)[] ? F<U> : T;", "F<number[][][]> = 1", "F<number[][][]> = 'x'"},
		"mapped":    {"export type F<T>={[K in keyof T]: boolean};", "F<{n:number,s:string}>={n:true,s:false}", "F<{n:number,s:string}>={n:true}"},
		"keys":      {"export type F<T>=keyof T;", "F<{ok:number}>='ok'", "F<{ok:number}>='no'"},
		"lookup":    {"export type F<T,K extends keyof T>=T[K];", "F<{a:number},'a'>=1", "F<{a:number},'b'>=1"},
		"tuple":     {"export type F<T>=[string,T];", "F<number>=['x',1]", "F<number>=[1,'x']"},
		"overload":  {"export function F(x:number):number; export function F(x:string):string; export function F(x:string|number):string|number{return x;}", "number=F(1)", "number=F('x')"},
	}
	for _, row := range strings.Split(strings.TrimSpace(string(rows)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			c := cases[f[0]]
			valid := f[2] == "valid"
			body := c[1]
			if !valid {
				body = c[2]
			}
			files := map[string]string{}
			prefix := c[0]
			if f[1] != "local" {
				files["lib.ts"] = prefix
				spec := "F"
				if f[1] == "renamed" {
					spec = "F as Alias"
					body = strings.ReplaceAll(body, "F", "Alias")
				}
				kind := "type "
				if f[0] == "overload" {
					kind = ""
				}
				prefix = "import " + kind + "{" + spec + "} from './lib';"
			}
			files["app.ts"] = prefix + " export const result:" + body + ";"
			stats, ds := moduleFixture(t, "check", "yes", files)
			if valid && (stats.Independent != len(files) || len(ds) != 0) || !valid && (len(ds) == 0 || stats.Semantic == 0) {
				t.Fatal(stats, ds, files)
			}
		})
	}
}

func TestOperatorComposition(t *testing.T) {
	for _, src := range []string{
		"type Copy<T>={[K in keyof T]:T[K]}; type A={x:number,y:boolean}; export const a:Copy<A>={x:1,y:true}; export const n:A['x']=a.x;",
		"type Values<T>=T[keyof T]; export const v:Values<{n:number,b:boolean}>=true;",
		"type Row=[number,string]; export const row:Row=[1,'a']; export const name:Row[1]=row[1]; export const one:Row[number]=row[0];",
		"type R<T>=T extends (infer U)[] ? R<U> : T; export const v:R<string[][]>='a';",
		"type A={foo:string}; export const k:keyof A='foo'; export const v:A[keyof A]='ok';",
		"export function pair<T>(x:T):[T,string]{return [x,'a'];} export const n:number=pair(1)[0];",
		"export function pick(x:number):number; export function pick(x:number|string):number|string; export function pick(x:number|string){return x;} export const n:number=pick(1);",
	} {
		if !checkShapes(src) {
			t.Error(src)
		}
		inferFixture(t, src, "", true)
	}
	for _, src := range []string{
		"type F<T>=T extends (infer U)[]?F<T>:T; export const v:F<string[]>='a';",
		"type A={n:number}; export const v:A['x']=1;",
		"type A={n:number}; export const v:keyof A='missing';",
		"type A=[number,string]; export const a:A=[1];",
		"type A=[number,string]; export const a:A=[1,'a']; export const b=a[2];",
		"export function f(x:string):string; export function f(x:number){return x;}",
		"export function f(x:string):string; export const n=1;",
		"export function f(x:number):number; export function f(x:string|number){return x;} export const n=f('x');",
		"type Bad<T>={[K in keyof T]:T['missing']}; export const v:Bad<{x:number}>={x:1};",
	} {
		if checkShapes(src) {
			t.Error(src)
		}
		inferFixture(t, src, "", false)
	}
}
