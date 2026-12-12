package main

import (
	"os"
	"strings"
	"testing"
)

const recursiveLib = "export const key='name';export type key=typeof key;export type Tag='a'|'b';export interface Box<T extends Tag='a',U=unknown>{kind:T;value:U}"
const recursiveImport = "import type * as keys from './lib';"
const recursiveRows = "type Rows=Record<string,[unknown,unknown[]]>;"
const recursiveMatch = "import type {Box} from './lib';export type Match<X>=X extends Box<infer T,infer V>?{a:V;b:X}[T]:never"

func TestRecursiveGroupMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/recursive-group.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			a := "type A<T>=T extends [infer U]?B<U>:T;"
			if f[0] == "eager" {
				a = "type A<T>=B<T>;"
			}
			src := recursiveImport + recursiveRows + a + "export type B<T>=A<T>;export type Get<T extends Rows>="
			if f[1] == "mapped" {
				src += "{[K in keyof T]:T[K][0]}"
			} else {
				src += "keys.key extends keyof T?T[keys.key][0]:never"
			}
			if f[2] == "invalid" {
				src = strings.Replace(src, "[0]", "[unknown]", 1)
			}
			compareSymbolic(t, recursiveLib, src, f[0] == "delayed" && f[2] == "valid")
		})
	}
}

func TestRecursiveGroupEdges(t *testing.T) {
	for _, tc := range []struct {
		src string
		ok  bool
	}{
		{recursiveMatch, true},
		{strings.Replace(recursiveMatch, "b:X", "c:X", 1), false},
		{strings.Replace(recursiveMatch, "infer T", "'x'", 1), false},
		{recursiveImport + recursiveRows + "export type Get<T extends Rows>=keys.missing extends keyof T?T[keys.missing][0]:never", false},
		{recursiveImport + recursiveRows + "export type Get<T extends Rows>=keys.key extends keyof T?T[keys.key][1]:never", true},
		{recursiveImport + "type Some<K extends string>={k:K};export type Choice=Some<string>;export type Read<T>=T extends Some<infer K>?{[P in K]:T}:never", true},
		{recursiveImport + "type Some<K extends string>={k:K};export type Choice=Some<number>;export type Read<T>=T extends Some<infer K>?{[P in K]:T}:never", false},
		{recursiveImport + "type Some<K>={k:K};export type Read<T>=T extends Some<infer K>?{[P in K]:T}:never", false},
		{recursiveImport + recursiveRows + "type Get<T extends Rows>=T;export type Run<T>=Get<Extract<T,Rows>>", true},
		{recursiveImport + recursiveRows + "type Get<T extends Rows>=T;export type Run<T>=Get<Extract<T,string>>", false},
		{recursiveImport + "type A<T>=string extends any?B<T>:never;export type B<T>=A<T>", false},
		{recursiveImport + "type A<T>=T extends any?B<T>:never;export type B<T>=A<T>", true},
		{recursiveImport + "type A<T>=T extends any?B<string>:never;export type B<T>=A<T>", false},
		{recursiveImport + "type ErrorMessage<S='bad'>={message:S};export type Value<T=never>=T extends readonly [...(readonly (infer R & string)[])]?R:ErrorMessage", true},
	} {
		t.Run(tc.src, func(t *testing.T) { compareSymbolic(t, recursiveLib, tc.src, tc.ok) })
	}
}

func TestRecursiveGroupDependencies(t *testing.T) {
	for _, tc := range []struct{ lib, src string }{
		{recursiveLib, recursiveImport + "export type Wrong<T>=T extends keys?true:false"},
		{strings.Replace(recursiveLib, "'a'|'b'", "'a'|'b'|'c'", 1), recursiveMatch},
		{strings.Replace(recursiveLib, "U=unknown", "U=unknown,V", 1), recursiveMatch},
		{recursiveLib, recursiveImport + "type Rows={};export type Read<T extends Rows>=T[keys.key][0]"},
		{recursiveLib, recursiveImport + "type Rows=Record<number,[string]>;export type Read<T extends Rows>=T[keys.key][0]"},
		{recursiveLib, recursiveImport + "type Rows=Record<string,number>;export type Read<T extends Rows>=T[keys.key][0]"},
		{recursiveLib, recursiveImport + "type Record<X,Y>={};" + recursiveRows + "export type Read<T extends Rows>=T[keys.key][0]"},
		{recursiveLib, recursiveImport + "type Rows=Record<string,[number]>;export type Read<T extends Rows>=T[keys.key][unknown]"},
		{recursiveLib, recursiveImport + "type A<K extends string>={x:K};export type B<T>=T extends A<infer K>?K:Missing"},
	} {
		t.Run(tc.src, func(t *testing.T) { compareSymbolic(t, tc.lib, tc.src, false) })
	}
}

func TestRecursiveGroupNamed(t *testing.T) {
	compareSymbolic(t, recursiveLib, "import type {Tag} from './lib';type A<T>=T extends Tag?B<T>:never;export type B<T>=A<T>", true)
}

func TestRecursiveGroupTuple(t *testing.T) {
	compareSymbolic(t, recursiveLib, "import type {Tag} from './lib'; type Compare<A,B>=[A,B] extends [[infer X],[infer Y]]?Compare<X,Y>:Tag;export type Result<A,B>=Compare<A,B>", true)
	compareSymbolic(t, recursiveLib, "import type {Tag} from './lib'; type Compare<A,B>=[string,string] extends [string,string]?Compare<A,B>:Tag;export type Result<A,B>=Compare<A,B>", false)
}

func TestRecursiveGroupArity(t *testing.T) {
	t.Run("optional", func(t *testing.T) {
		compareSymbolic(t, recursiveLib, "import type {Box} from './lib';export type Select<X>=X extends Box<infer T>?{a:X;b:X}[T]:never", true)
	})
	t.Run("excess", func(t *testing.T) {
		compareSymbolic(t, recursiveLib, strings.Replace(recursiveMatch, "infer V>", "infer V,unknown>", 1), false)
	})
	t.Run("intersection", func(t *testing.T) {
		compareSymbolic(t, recursiveLib, recursiveImport+"type ErrorMessage<S='error'>={error:never}&S;export type R<T>=T extends string?T:ErrorMessage", true)
	})
	t.Run("outside", func(t *testing.T) {
		t.Chdir(t.TempDir())
		writeAffected(t, "tsconfig.json", `{"compilerOptions":{"module":"ESNext","moduleResolution":"bundler","strict":true,"skipLibCheck":true,"target":"ES2022","types":[]}}`)
		writeAffected(t, "lib.ts", recursiveLib+";export const stamp=Math.random()")
		writeAffected(t, "app.ts", recursiveImport+recursiveRows+"export type Read<T extends Rows>=T[keys.key][2]")
		var got, ref moduleStats
		out, status := runStats([]string{"check", "--json"}, &got)
		want, code := runStats([]string{"check", "--reference", "--json"}, &ref)
		if status != code || string(out) != string(want) || got.Independent != 0 {
			t.Fatalf("%s / %s %+v", out, want, got)
		}
	})
}
