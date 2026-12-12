package main

import (
	"os"
	"strings"
	"testing"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
	"github.com/microsoft/typescript-go/internal/parser"
)

func TestClosedAliasMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/closed-alias.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			a, b := "export type Size<T extends any[]>=T['length'];", "export type Count<T extends any[]>=Size<T> extends 0?[]:T extends [any,...infer R]?Count<R>:never;"
			replace := "'length'"
			switch f[1] {
			case "function":
				a, b = "type Result<F>=F extends (a:any)=>infer R?R:never;", "export type Test<A>=Result<(x:A)=>A>;"
				replace = "=>A"
			case "mapped":
				a, b = "type Keys<A>=A extends any?keyof A:never;", "export type Merge<A>={[K in Keys<A>]:K extends keyof A?A[K]:never};"
				replace = "A[K]"
			}
			src := a + b
			if f[0] == "forward" {
				src = b + a
			}
			if f[2] == "invalid" {
				src = strings.Replace(src, replace, map[string]string{"tuple": "'missing'", "function": "=>Missing", "mapped": "A[unknown]"}[f[1]], 1)
			}
			compareSymbolic(t, "", src, f[2] == "valid")
		})
	}
}

func TestClosedAliasEdges(t *testing.T) {
	for _, tc := range []struct {
		src   string
		valid bool
	}{
		{"type Tail<T>=T extends readonly [any,...infer R]?R:[];type Arr<T extends any[]>=T;export type X<T>=Arr<Tail<T>>", true},
		{"type Tail<T>=T extends readonly [any,infer R]?R:[];type Arr<T extends any[]>=T;export type X<T>=Arr<Tail<T>>", false},
		{"type Tail<T,R>=T extends [any,...infer R]?R:R;type Arr<T extends any[]>=T;export type X<T,R>=Arr<Tail<T,R>>", false},
		{"type Keys<T>=T extends any?keyof T:never;export type Rec<T>={[K in Extract<Keys<T>,PropertyKey>]:T}", true},
		{"type A=string extends any?B:never;export type B=A", false},
		{"type A<>=string;export type B<T>=T extends string?A:T", true},
		{"export interface F{out:string} export type Test<T extends F,U>=U extends infer T?T['out']:never", false},
		{"type A<T>=T extends any?A<T>:T;export type B=A<string>", false},
		{"type A<T>=T extends any?T:never;export type B<T>=A<T>", true},
		{"type A<T>=B<T>;export type B<T>=A<T>", false},
		{"type A<T>=T extends (v:any)=>v is infer B?B:never;export type B<T>=A<T>", true},
		{"type A<T>=T extends (v:any)=>x is infer B?B:never;export type B<T>=A<T>", false},
		{"type G<T,U>=(v:T)=>v is Extract<U,T>;export type Use<T>=G<T,string>", true},
		{"type G<T,U>=(v:T)=>v is U;export type Use<T>=G<T,string>", false},
		{"export interface Fn {output:unknown};export type Call<T extends Fn,I>=(T & {input:I})['output']", true},
		{"export interface Fn {output:unknown};export type Call<T extends Fn,I>=(T & {input:I})['other']", false},
		{"type Built=Function|RegExp|Date|Generator|{readonly [Symbol.toStringTag]:string};export type Test<T,X=Built>=T extends X?true:false", true},
		{"type Built={readonly [Symbol.missing]:string};export type Test<T,X=Built>=T extends X?true:false", false},
		{"type A<T>=T extends Record<infer K,any>?K:never;export type B<T>=T extends ReadonlyArray<infer I>?A<I>:never", true},
		{"type A<T>=T extends Record<unknown,any>?T:never;export type B<T>=A<T>", false},
		{"type A<T>=T extends any?keyof T:never;export type B<T,K extends keyof T>={} extends Pick<T,K>?A<T>:never", true},
		{"type A<T>=T extends any?keyof T:never;export type B<T,K>={} extends Pick<T,K>?A<T>:never", false},
		{"type Foo<T>=T extends [infer H,...infer T]?Foo<T>:T;export type Bar<T>=Foo<T>", true},
		{"type Foo<T>=T extends [infer H,...infer T]?Foo<T>:Missing;export type Bar<T>=Foo<T>", false},
		{"type Foo<T>=T extends string?T:never;export type Bar<T>=Foo<T,T>", false},
	} {
		t.Run(tc.src, func(t *testing.T) {
			compareSymbolic(t, "", strings.Replace(tc.src, "};export type Call", "} export type Call", 1), tc.valid)
		})
	}
}

func TestClosedAliasLimits(t *testing.T) {
	file := parser.ParseSourceFile(ast.SourceFileParseOptions{FileName: "/a.ts", Path: "/a.ts"}, "type A<T>=T", core.ScriptKindTS)
	for _, depth := range []int{63, 64, 65} {
		s := symbolicScope{closed: true}
		if s.acyclic(file.Statements.Nodes[0], map[*ast.Node]bool{}, depth) != (depth < 64) {
			t.Error(depth)
		}
	}
}

func TestClosedAliasShadow(t *testing.T) {
	compareSymbolic(t, "", "type A<T,K extends keyof T>=T extends [infer T]?T[K]:never;export type B<T>=T", false)
	compareSymbolic(t, "", "type A<T>=T extends [infer T]?T[number]:never; export type B<U>=A<U>", false)
}

func TestClosedAliasEager(t *testing.T) {
	compareSymbolic(t, "", "type A<T>=string extends any?A<T>:T;export type B<U>=A<U>", false)
	compareSymbolic(t, "", "type Const<T>=string;export type A<T>=Const<T> extends any?A<T>:T", false)
}

func TestClosedAliasDeferred(t *testing.T) {
	t.Run("index", func(t *testing.T) {
		compareSymbolic(t, "", "type Build<N extends number,A extends any[]=[]>=A['length'] extends N?A:Build<N,[any,...A]>;export type Use<N extends number>=Build<N>", true)
	})
	t.Run("distributive", func(t *testing.T) {
		compareSymbolic(t, "", `
 type Intersection<U>=(U extends any?(x:U)=>void:never) extends (x:infer I)=>void?I:never
 export type Tuple<U,A extends any[]=[]>=Intersection<U extends any?(x:U)=>U:never> extends (x:any)=>infer E?Tuple<Exclude<U,E>,[E,...A]>:A`, true)
	})
}
