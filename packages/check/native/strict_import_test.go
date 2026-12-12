package main

import (
	"os"
	"strings"
	"testing"
)

const strictImportLib = `export type Box<T>={value:T}
export const marker=Math.random()`

func TestStrictImportMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/strict_import.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			lib := strictImportLib
			spec, key := "Box", "Box"
			if f[0] == "renamed" {
				spec, key = "Box as Alias", "Alias"
			}
			if f[1] == "unused" {
				spec += ", NeverUsed"
				lib += ";export type NeverUsed=string"
			}
			if f[2] == "missing" {
				lib = strings.Replace(lib, "Box", "Other", 1)
			}
			src := "import type {" + spec + "} from './types';type Entry<T>=" + key + "<T>;export type Result<V>=Entry<V>[]"
			valid := f[1] == "used" && f[2] == "present"
			checkIdentity(t, lib, src, valid, valid)
		})
	}
}

func TestStrictImportScope(t *testing.T) {
	for _, src := range []string{
		"type Entry<Box>=Box;export type Result<V>=Entry<V>[]",
		"type Entry<T>=Box<T,T>;export type Result<V>=Entry<V>[]",
		"type Entry<T>=T;export type Result<V>=Entry<V>[]",
		"type Entry<T>=Box<T>;export type Result<V>=V[]",
	} {
		t.Run(src, func(t *testing.T) {
			checkIdentity(t, strictImportLib, "import type {Box} from './types';"+src, false, false)
		})
	}
}

const importBoundLib = `
export type Source=string|Blob
export type Parsed=string|File
export type Fields<V extends Source=Parsed>={form:V,query:string}
export type Merge<U>=(U extends any?(k:U)=>void:never) extends (k:infer I)=>void?I:never
export const marker=Math.random()`

const importBoundApp = `
import type {Fields,Source,Parsed,Merge} from './types'
type Copy<T>={[K in keyof T]:T[K]} & {}
type Multi<T>=[Exclude<T,undefined>] extends [Merge<Exclude<T,undefined>>]?false:true
type Inner<T,K extends keyof Fields,V extends Source>=Copy<{
 [P in keyof T]:Multi<T[P]> extends true ? T[P] : K extends 'form' ? V|V[] : string
}>
export type Select<T, K extends keyof Fields,V extends Source=Parsed,>=
 [Exclude<T,undefined>] extends [object]?Copy<Inner<Exclude<T,undefined>,K,V>>:{}
`

func TestStrictImportBounds(t *testing.T) {
	t.Run("valid", func(t *testing.T) { checkIdentity(t, importBoundLib, importBoundApp, true, true) })
	for _, tc := range [][2]string{
		{"K extends keyof Fields,V extends Source=Parsed", "K extends string,V extends Source=Parsed"},
		{"V extends Source=Parsed", "V extends Parsed=Source"},
		{"K,V>>", "K,number>>"},
		{"[P in keyof T]", "[P in keyof Fields]"},
		{"Merge<Exclude<T,undefined>>", "Merge<Exclude<T,undefined>,T>"},
	} {
		t.Run(tc[1], func(t *testing.T) {
			src := strings.Replace(importBoundApp, tc[0], tc[1], 1)
			if src == importBoundApp {
				t.Fatal(tc)
			}
			checkIdentity(t, importBoundLib, src, false, false)
		})
	}
	t.Run("required", func(t *testing.T) {
		checkIdentity(t, strings.Replace(importBoundLib, "Source=Parsed", "Source", 1), importBoundApp, false, false)
	})
	t.Run("shadow", func(t *testing.T) {
		checkIdentity(t, "type File={size:number};"+importBoundLib, importBoundApp, false, false)
	})
}

func TestStrictImportPrimitiveMismatch(t *testing.T) {
	lib := strings.Replace(importBoundLib, "string|File", "number|File", 1)
	checkIdentity(t, lib, importBoundApp, false, false)
}
func TestStrictImportCycle(t *testing.T) {
	for _, suffix := range []string{"T[]", "ReadonlyArray<T>"} {
		t.Run(suffix, func(t *testing.T) {
			checkIdentity(t, "import type {A} from './app'; export type B=true extends true ? A : never;export const marker=Math.random()", "import type {B} from './types'; export type A=B; export type C<T>="+suffix, false, false)
		})
	}
}

func TestStrictImportLazyProperty(t *testing.T) {
	checkIdentity(t, "import type {A} from './app'; export type B=string | A;export const marker=Math.random()", "import type {B} from './types'; export type A={ child?:B }", true, true)
}
