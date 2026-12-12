package main

import (
	"os"
	"strings"
	"testing"
)

func TestLinkMatrix(t *testing.T) {
	table, err := os.ReadFile("../../../verification/pict/link.tsv")
	if err != nil {
		t.Fatal(err)
	}
	examples := map[string][3]string{
		"wrap":        {"export type Box<T> = {value:T}; export function wrap<T>(x:T):Box<T>{return {value:x};}", "wrap({n:1}).value.n", "wrap"},
		"project":     {"export function read<T>(x:{value:T}){return x.value;}", "read({value:1})", "read"},
		"conditional": {"export type Kind<T> = T extends string | boolean ? T extends boolean ? number : T : T;", "1", "Kind"},
		"pair":        {"export type Pair<A,B> = {first:A,second:B}; export function pair<A,B>(a:A,b:B):Pair<A,B>{return {first:a,second:b};}", "pair('x',1).second", "pair"},
		"arrow":       {"export const first = <T>(xs:T[]):T => xs[0];", "first([1,2])", "first"},
	}
	for _, row := range strings.Split(strings.TrimSpace(string(table)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			ex := examples[f[0]]
			valid := f[2] == "valid"
			files := map[string]string{}
			prefix, rhs, name := ex[0], ex[1], ex[2]
			if f[1] != "local" {
				files["lib.ts"] = prefix
				spec := name
				if f[1] == "renamed" {
					spec += " as renamed"
					rhs = strings.Replace(rhs, name, "renamed", 1)
					name = "renamed"
				}
				kind := ""
				if f[0] == "conditional" {
					kind = "type "
				}
				prefix = "import " + kind + "{" + spec + "} from './lib';"
			}
			target := "number"
			if !valid {
				target = "string"
			}
			if f[0] == "conditional" {
				target = name + "<boolean | number>"
				if !valid {
					rhs = "'x'"
				}
			}
			files["app.ts"] = prefix + " export const result:" + target + "=" + rhs + ";"
			stats, ds := moduleFixture(t, "check", "yes", files)
			if valid && (stats.Semantic != 0 || len(ds) != 0 || stats.Independent != len(files)) || !valid && (stats.Semantic == 0 || len(ds) == 0) {
				t.Fatal(stats, ds, files)
			}
		})
	}
}
func TestLinkStructural(t *testing.T) {
	for _, src := range []string{
		"type Box<T>={value:T}; export const x:Box<Box<number[]>>={value:{value:[1]}};",
		"export function choose<T extends string | number>(x:T):T{return x;} export const n:number=choose(1);",
		"export const get = (x:{n:number},y:string) => x.n; export const n=get({n:1},'a');",
		"export const box = <T>(x:T) => ({value:x}); export const y=box(1).value;",
		"type Drop<T>=T extends boolean ? never : T; export const n:Drop<number|boolean>=1;",
	} {
		if !checkShapes(src) {
			t.Error(src)
		}
		inferFixture(t, src, "", true)
	}
	for _, src := range []string{
		"export function f<T>(x:T):T{return 1;}",
		"export function f<T extends number>(x:T){return x;} export const s=f('x');",
		"export function f<T>(x:T,y:T){return y;} export const s=f(1,'a');",
		"type Bad<T>=T extends string ? T : Missing; export const s:Bad<string>='a';",
		"type P<A,B>={x:A,y:B}; export const a:P<number>={x:1,y:1};",
		"export const bad=(x:number):string=>x;",
		"export function get<T>(x:T){return x.foo;}",
		"export const bad=<T>(x:T)=>{value:x};",
		"export const bad=(x:number)\n=>x;",
	} {
		if checkShapes(src) {
			t.Error(src)
		}
		inferFixture(t, src, "", false)
	}
}
func TestLinkVisibility(t *testing.T) {
	for _, src := range []string{"import {Hidden} from './lib'; export const x:Hidden=1;", "import type {id} from './lib'; export const x=id(1);", "import {id} from './missing'; export const x=id(1);", "import {id} from './lib'; export const x=id();"} {
		stats, ds := moduleFixture(t, "check", "yes", map[string]string{"lib.ts": "type Hidden=number; export function id<T>(x:T){return x;}", "app.ts": src})
		if stats.Semantic == 0 || len(ds) == 0 {
			t.Fatal(src, stats, ds)
		}
	}
}

func TestLinkComposition(t *testing.T) {
	files := map[string]string{
		"types.ts": "export type ElementOf<T> = T extends (infer U)[] ? U : T; export type Box<T>={value:T};",
		"lib.ts":   "import type {Box} from './types.js'; export function pack<T>(v:T):Box<T>[] {return [{value:v}];}",
		"app.ts":   "import {pack} from './lib'; import type {ElementOf, Box} from './types'; export const n:ElementOf<Box<number>[]> = pack<number>(1)[0];",
	}
	stats, ds := moduleFixture(t, "check", "yes", files)
	if stats.Independent != 3 || len(ds) != 0 {
		t.Fatal(stats, ds)
	}
	for _, bad := range []string{"pack<string>(1)", "pack<number,string>(1)", "pack<string>('a')"} {
		orig := files["app.ts"]
		files["app.ts"] = strings.Replace(orig, "pack<number>(1)", bad, 1)
		stats, ds = moduleFixture(t, "check", "yes", files)
		if stats.Semantic == 0 || len(ds) == 0 {
			t.Fatal(stats, ds)
		}
		files["app.ts"] = orig
	}
	stats, _ = moduleFixture(t, "check", "yes", map[string]string{"a.ts": "import {b} from './b'; export const a=b;", "b.ts": "import {a} from './a'; export const b=a;"})
	if stats.Semantic != 2 {
		t.Fatal(stats)
	}
}

func TestLinkDistribution(t *testing.T) {
	s := newShapeScope()
	if !s.check("export type MapType<T>=T extends number ? boolean : T extends string ? T : never;", true) {
		t.Fatal("declined")
	}
	if !s.check("export type Keep<T> = T extends boolean ? T : T;", true) {
		t.Fatal("declined identity")
	}
	for mask := 1; mask <= 7; mask++ {
		if s.generic["Keep"].conditional[mask] != shapeMasks[mask] {
			t.Fatal("identity", mask)
		}
		want := mask & 2
		if mask&1 != 0 {
			want |= 4
		}
		if s.generic["MapType"].conditional[mask] != shapeMasks[want] {
			t.Fatal(mask)
		}
	}
}

func TestLinkForward(t *testing.T) {
	for _, tc := range []struct {
		middle, app string
		count       int
	}{
		{"import {C as Inner} from './lib'; export {Inner as Public}; export const n=1;", "export {Public} from './middle';", 1},
		{"export type {NS as Public} from './lib';", "export type {Public} from './middle';", 2},
		{"export type {C as Public} from './lib';", "export {Public} from './middle';", 1},
		{"export {Missing as Public} from './lib';", "export {Public} from './middle';", 0},
		{"import {C} from './lib'; export {C};", "export {C} from './middle';", 2},
		{"export {Public} from './app';", "export {Public} from './middle';", 0},
	} {
		stats, _ := moduleFixture(t, "check", "yes", map[string]string{"lib.ts": "export class C {} export namespace NS { export type X=number; }", "middle.ts": tc.middle, "app.ts": tc.app})
		if stats.Forwarded != tc.count {
			t.Error(tc, stats)
		}
	}
}

func TestLinkRepeatedCandidate(t *testing.T) {
	src := `export function wrap<T extends string>(x:T):{value:T} {return {value:x};}
export function same<T>(x:T,y:T):T {return x;}
export const v=same(wrap('a'),wrap('b'));`
	stats, ds := moduleFixture(t, "check", "yes", map[string]string{"app.ts": src})
	if stats.Semantic != 1 || len(ds) != 1 || ds[0].Code != 2345 || checkShapes(src) {
		t.Fatal(stats, ds)
	}
}
