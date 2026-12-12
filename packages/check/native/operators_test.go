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

func TestOperatorBoundaries(t *testing.T) {
	for _, src := range []string{
		"export const item={a:1,b:'ok'}; export const key:keyof typeof item='b';",
		"type View<T>={readonly [P in keyof T]:T[P]}; export const v:View<{a:string}>={a:'a'};",
		"export const values=[1,2]; export const second:number=values[1];",
	} {
		if !checkShapes(src) {
			t.Error(src)
		}
		inferFixture(t, src, "", true)
	}
	for _, src := range []string{
		"export function f(x:number):number; export const f=(x:number)=>x;",
		"export const item={a:1}; export const k:keyof typeof item='missing';",
		"type A={a:number}; export const v:A['a'|'missing']=1;",
		"export const item=[1,2]; export const tuple:[number,number]=item;",
		"type Flat<T>=T extends (infer X)[] ? Flat<X> : T; type A=string" + strings.Repeat("[]", 40) + "; export const v:Flat<A" + strings.Repeat("[]", 30) + ">='a';",
	} {
		if checkShapes(src) {
			t.Error(src)
		}
		inferFixture(t, src, "", false)
	}
	for _, tc := range []struct {
		src string
		ok  bool
	}{
		{"export enum Status { Open='open', Closed='closed', }\nexport type Name=keyof typeof Status\nexport type Mode='a'|'b'", true},
		{"export enum Status { Open='open' } export type Name=keyof typeof Missing;", false},
		{"export enum Status { Open='open',Open='again' } export type Name=keyof typeof Status;", false},
		{"export enum Status { Open=missing } export type Name=keyof typeof Status;", false},
	} {
		stats, _ := moduleFixture(t, "check", "yes", map[string]string{"api.ts": tc.src, "other.ts": "export const x=Math.random();"})
		if (stats.Independent == 1) != tc.ok {
			t.Error(tc, stats)
		}
	}
}

func TestOperatorLiteralKeys(t *testing.T) {
	for _, tc := range []struct {
		src string
		ok  bool
	}{
		{"export const x=1; export const y:typeof x=2;", false},
		{"export const x='a'; export const y:typeof x='b';", false},
		{"type Keys='a'|'b'; type Row={[K in Keys]:number}; export const x:Row={a:1,b:2};", true},
		{"type Row={[K in 'a'|'b']:number}; export const x:Row={a:1};", false},
		{"type Row={[K in 'a'|'b']:K}; export const x:Row={a:'a',b:'b'};", true},
		{"type Row={[K in 'a'|'b']:K}; export const x:Row={a:'b',b:'a'};", false},
	} {
		stats, ds := moduleFixture(t, "check", "yes", map[string]string{"app.ts": tc.src, "other.ts": "export const x=Math.random();"})
		if checkShapes(tc.src) != tc.ok || (len(ds) == 0) != tc.ok || (stats.Independent == 1) != tc.ok {
			t.Error(tc, stats, ds)
		}
	}
}

func TestOperatorRecursionLimit(t *testing.T) {
	for _, depth := range []int{63, 64, 65} {
		src := "type Flat<T>=T extends (infer X)[] ? Flat<X> : T; type A=string" + strings.Repeat("[]", 40) + "; export const v:Flat<A" + strings.Repeat("[]", depth-40) + ">='a';"
		if checkShapes(src) != (depth <= 64) {
			t.Fatal(depth)
		}
		inferFixture(t, src, "", depth <= 64)
	}
}

func TestOperatorKeyBudget(t *testing.T) {
	s := newShapeScope()
	s.budget = 4
	if s.resolve(shapeTree("union", "", shapeTree("key", "a"), shapeTree("key", "b"))) != nil {
		t.Fatal("union copied keys past budget")
	}
	a := &shapeType{keys: map[string]bool{"a": true, "b": true}}
	b := &shapeType{keys: map[string]bool{"a": true, "b": true, "c": true}}
	s.budget = 2
	if s.fits(a, b) {
		t.Fatal("subset test past budget")
	}
}

func TestOperatorCalls(t *testing.T) {
	const prefix = "export function parse(x:string):number; export function parse(x:'yes'):boolean; export function parse(x:string):number|boolean{return 1;} "
	for _, tc := range []struct {
		src string
		ok  bool
	}{
		{prefix + "export const b:boolean=parse('yes');", true},
		{prefix + "export const n:number=parse('no');", true},
		{prefix + "export const n:number=parse('yes');", false},
		{"export function snd(x:[string,number]){return x[1];} export const n:number=snd(['a',1]);", true},
		{"export function snd(x:[string,number]){return x[1];} export const n:number=snd(['a','bad']);", false},
	} {
		stats, ds := moduleFixture(t, "check", "yes", map[string]string{"app.ts": tc.src, "other.ts": "export const x=Math.random();"})
		if checkShapes(tc.src) != tc.ok || (len(ds) == 0) != tc.ok || (stats.Independent == 1) != tc.ok {
			t.Error(tc, stats, ds)
		}
	}
}

func TestOperatorGetter(t *testing.T) {
	const get = "export function get<T,K extends keyof T>(obj:T,key:K):T[K]{return obj[key];}"
	for _, tc := range []struct {
		result string
		ok     bool
	}{
		{"number=read({n:1,b:true},'n')", true},
		{"boolean=read<{n:number,b:boolean},'b'>({n:1,b:true},'b')", true},
		{"number=read({n:1},'missing')", false},
		{"string=read({n:1},'n')", false},
		{"number=read<{n:number},'n'>({n:1},'b')", false},
	} {
		stats, ds := moduleFixture(t, "check", "yes", map[string]string{"lib.ts": get, "app.ts": "import {get as read} from './lib'; export const result:" + tc.result + ";"})
		if (stats.Independent == 2) != tc.ok || (len(ds) == 0) != tc.ok {
			t.Error(tc, stats, ds)
		}
	}
	for _, src := range []string{
		get + " export const x:number=get({n:1},'n');",
		"export const obj={n:1}; export const x:number=obj['n'];",
	} {
		if !checkShapes(src) {
			t.Error(src)
		}
		inferFixture(t, src, "", true)
	}
	for _, src := range []string{strings.Replace(get, "obj[key]", "obj[other]", 1), strings.Replace(get, "obj[key]", "key[obj]", 1), strings.Replace(get, "T[K]", "K", 1)} {
		if checkShapes(src) {
			t.Error(src)
		}
		inferFixture(t, src, "", false)
	}
}
