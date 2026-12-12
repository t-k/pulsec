package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
	"github.com/microsoft/typescript-go/internal/parser"
	"os"
	"strings"
	"testing"
)

func compareSymbolic(t *testing.T, library, src string, valid bool) {
	t.Helper()
	t.Chdir(t.TempDir())
	writeAffected(t, "tsconfig.json", `{"compilerOptions":{"module":"ESNext","moduleResolution":"bundler","strict":true,"skipLibCheck":true,"target":"ES2022","declaration":true,"types":[]}}`)
	writeAffected(t, "lib.ts", library+"\nexport const stamp = Math.random();")
	writeAffected(t, "main.ts", src)
	var got, ref moduleStats
	out, status := runStats([]string{"check", "--json"}, &got)
	expected, code := runStats([]string{"check", "--reference", "--json"}, &ref)
	if string(out) != string(expected) || status != code || (code == 0) != valid || valid != (got.Independent == 1) || got.Semantic+got.Independent != ref.Semantic {
		t.Fatalf("%s\n%s\n%v %v\n%s / %s", library, src, got, ref, out, expected)
	}
}
func TestSymbolicBounds(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/symbolic.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			bound := map[string]string{"number": "number", "key": "keyof T", "array": "readonly any[]"}[f[0]]
			spec, name := "Box", "Box"
			if f[2] == "renamed" {
				spec, name = "Box as Other", "Other"
			}
			lib := "export type Box<T,X extends " + bound + ">=[T,X]"
			use := name + "<T,X>"
			body := "X extends " + bound + " ? " + use + " : never"
			if f[1] == "negative" {
				body = "X extends " + bound + " ? never : " + use
			}
			if f[1] == "outside" {
				body = "(X extends " + bound + " ? X : never) | " + use
			}
			compareSymbolic(t, lib, "import type {"+spec+"} from './lib';export type R<T,X>="+body, f[1] == "positive")
		})
	}
}

func TestSymbolicOperators(t *testing.T) {
	lib := "export type Box<A>={value:A};export type Tail<T extends any[]>=T;export type Flag<X>=X extends string?true:false;export type Check<B extends boolean[]>=B;export type ElementOf<T extends readonly any[]>=T[number];"
	for _, tc := range []struct {
		expr  string
		valid bool
	}{
		{"T extends readonly [infer A,...infer R]?Box<[A,Tail<R>]>:never", true},
		{"T extends [infer A,...infer R]?Box<Tail<A>>:never", false},
		{"T extends readonly [infer A,...infer R]?Box<A>:Box<R>", false},
		{"T extends Set<infer A>?Map<A,Box<T>>:never", true},
		{"T extends Map<infer A>?Box<T>:never", false},
		{"T extends readonly any[]?ElementOf<T>:never", true},
		{"T extends readonly any[]?Tail<T>:never", false},
		{"T extends readonly any[]?T[number]:never", true},
		{"X extends keyof T?Box<T[X]>:never", true},
		{"X extends keyof T?Box<X[T]>:never", false},
		{"{[K in keyof T & keyof X]-?:Box<[T[K],X[K]]>}[keyof T & keyof X]", true},
		{"{[K in keyof T]-?:Box<X[K]>}", false},
		{"Check<[Flag<X>,Flag<T>]>", true},
		{"Check<[Flag<X>,string]>", false},
		{"Box<T,X>", false},
		{"Box", false},
		{"R<T,X>", false},
		{"R<T,X> extends any?T:X", false},
		{"T extends readonly [infer A,...infer Rest]?R<Rest,Box<A>>:X", true},
		{"T extends readonly (infer I)[]?readonly [Box<I>,...Box<I>[]]:never", true},
		{"T extends readonly (infer I)[]?readonly [Box<I>,...Box<I>]:never", false},
		{"Readonly<Extract<T,X>>|Exclude<X,T>", true},
		{"T extends Map<infer K,infer V>?Map<K,V>:never", true},
		{"T extends readonly any[]?X extends number?T[X]:never:never", true},
		{"T extends readonly any[]?T[X]:never", false},
	} {
		t.Run(tc.expr, func(t *testing.T) {
			compareSymbolic(t, lib, "import type {Box,Tail,Flag,Check,ElementOf} from './lib';export type R<T,X>="+tc.expr, tc.valid)
		})
	}
}

func TestSymbolicScope(t *testing.T) {
	const base = "export type Box<T>=T; export interface Wrapper<T>{value:T};"
	const prefix = "import type {Box,Wrapper} from './lib';"
	for _, tc := range []struct {
		src   string
		valid bool
	}{
		{"export type X<T,U>={[K in keyof T]: K extends keyof U ? [T[K],U[K]]:T[K]}", true},
		{"export type X<T,U>={[K in keyof T as K extends keyof U?never:K]:T[K]}", true},
		{"export type X<T>={[K in keyof T as {}]:T[K]}", false},
		{"export type X<T,U>={[K in keyof T & keyof U]:T[K]}[keyof T &\nkeyof U]", true},
		{"export type X<T,U>=Omit<T,keyof U>", true},
		{"export type X<T,U>=Omit<T,U>", false},
		{"export type X<T>=T extends Wrapper<infer Value>?Value:never", true},
		{"export type X<T>=T extends [infer V,V]?V:never", false},
		{"export type X<T>=T extends [infer V,any]?V:V", false},
		{"export type X<T>=Box<>", false},
		{"export type X<T>=T extends any?X<string>:never", false},
		{"export type X<T extends any[]=[],U extends any[]=[]>=[...T,...string[],...U]", true},
		{"export type X<T extends any[]=[],U extends any[]=[]>=[...string[],...string[]]", false},
		{"export type X<T extends any[]=string>=T", false},
		{"export type X<T extends boolean>=T;export type Y<T>=X<T>", false},
		{"export type X<T extends boolean>=T;export type Y<T>=X<T extends string?true:false>", true},
	} {
		t.Run(tc.src, func(t *testing.T) { compareSymbolic(t, base, prefix+tc.src, tc.valid) })
	}
}
func TestSymbolicExternal(t *testing.T) {
	t.Run("shadow", func(t *testing.T) {
		compareSymbolic(t, "export type F<T,Y extends any[]=[]>=T extends infer Y?Y:never;export type List<T extends any[]>=T", "import type {F,List} from './lib';export type R<T>=List<F<T>>", false)
	})
	t.Run("cycle", func(t *testing.T) {
		compareSymbolic(t, "import type {R as Alias} from './main';export type Bad<T>=Alias<T>;", "import type {Bad} from './lib';export type R<T>=Bad<T>", false)
	})
	for _, lib := range []string{
		"import type {R} from './main';export type Bad<T>=R<T>;",
		"export type Bad<T>=T extends any?Bad<T>:never;",
		"export type Bad<T extends string>=T;",
		"export type Bad<T,U>=[T,U];",
		"export type Other<T>=T;",
	} {
		t.Run(lib, func(t *testing.T) {
			compareSymbolic(t, lib, "import type {Bad} from './lib';export type R<T>=Bad<number>", false)
		})
	}
}
func TestSymbolicResults(t *testing.T) {
	lib := "export type List<T extends readonly any[]>=T;export type Obj<T extends object>=T;export type KeyList<T extends PropertyKey[]>=T;export type Compute<T extends any>=T;export type Acc<X,Y extends any[]=[]>=X extends any?Y:Acc<X,[X,...Y]>;"
	for _, tc := range []struct {
		src   string
		valid bool
	}{
		{"type F<T>=T extends string?[]:never;export type R<T>=List<F<T>>", true},
		{"type F<T>=T extends number?F<T>:[];export type R<T>=List<F<T>>", true},
		{"type F<T>=T extends string?Acc<T>:[];export type R<T>=List<F<T>>", true},
		{"type F<T>=T extends any?[]:[T];export type R<T>=List<F<T>>", true},
		{"type F<T>=T extends any?[]:string;export type R<T>=List<F<T>>", false},
		{"export type R<T>=List<Extract<T,readonly any[]>>", true},
		{"export type R<T>=List<Acc<T>>", true},
		{"export type R<T>=List<Extract<T,string>>", false},
		{"export type R<T>=T extends {head:infer H;tail:infer S}?Obj<{v:H;rest:S}>:never", true},
		{"export type R<T>=Obj<{[K in keyof T]:T[K]}>", true},
		{"export type R<T>=Obj<T>", false},
		{"export type R<T,P extends PropertyKey[]=[]>=KeyList<[...P,keyof T,0]>", true},
		{"export type R<T,P extends PropertyKey[]=[]>=KeyList<[...P,T]>", false},
		{"export type R<T>=Compute<{v:T}>", true},
		{"export type R<T>=Compute<{v:T;v:number}>", false},
		{"export type R<T>=T extends any?T:Missing", false},
	} {
		t.Run(tc.src, func(t *testing.T) {
			compareSymbolic(t, lib, "import type {List,Obj,KeyList,Compute,Acc} from './lib';"+tc.src, tc.valid)
		})
	}
}

func TestSymbolicLimits(t *testing.T) {
	file := parser.ParseSourceFile(ast.SourceFileParseOptions{FileName: "/a.ts", Path: "/a.ts"}, "type X<T>=T extends [infer V]?V:number;", core.ScriptKindTS)
	c := file.Statements.Nodes[0].Type().AsConditionalTypeNode()
	for _, depth := range []int{63, 64, 65} {
		s := symbolicScope{depth: depth}
		if (s.typ(c.FalseType) != 0) != (depth < 64) {
			t.Error("type", depth)
		}
		if s.pattern(c.ExtendsType.AsTupleTypeNode().Elements.Nodes[0], false, map[string]typeVariable{}) != (depth < 64) {
			t.Error("pattern", depth)
		}
	}
}

func TestSymbolicIndirect(t *testing.T) {
	compareSymbolic(t, "type Hidden<T>={item:T};export type Box<T>=Hidden<T>", "import type {Box} from './lib';export type X<T>=Box<T>", true)
}
