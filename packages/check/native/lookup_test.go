package main

import (
	"os"
	"strings"
	"testing"
)

const lookupBase = `export interface Base{key:string;info:{label:string}}
export class Problem extends Error {constructor(msg?:string,opts?:{cause?:unknown}){super(msg,opts)}}
export class Bad extends Problem{}
export const first:Record<string,Base>={}`
const lookupLib = `import type {Base as Parent} from './base.js'
interface One extends Parent {info:Parent['info']&{n:number}}
interface Two extends Parent {b:boolean}
type Entry=One|Two
export const other:Record<string,Entry>={}`
const lookupApp = `import {Bad as Failure,first} from './base.js'
import type {Base} from './base.js'
import {other as next} from './lib.js'
export const label='entry'
export function fail(msg='missing'):never {throw new Failure(` + "\x60bad ${msg}!\x60" + `)}
export function get(id:unknown,msg?:string):Base{
 return (typeof id==='string'?(first[id]??next[id]):undefined)??fail(msg)
}`

func checkLookup(t *testing.T, base, lib, src string, valid, independent bool) {
	t.Helper()
	t.Chdir(t.TempDir())
	writeAffected(t, "package.json", `{"type":"module"}`)
	writeAffected(t, "tsconfig.json", `{"compilerOptions":{"strict":true,"module":"NodeNext","moduleResolution":"NodeNext","target":"es2022","types":[],"skipLibCheck":true,"verbatimModuleSyntax":true,"noUnusedLocals":true,"noUnusedParameters":true}}`)
	writeAffected(t, "base.ts", base)
	writeAffected(t, "lib.ts", lib)
	writeAffected(t, "app.ts", src)
	var got, ref moduleStats
	out, status := runStats([]string{"check", "--json"}, &got)
	expected, code := runStats([]string{"check", "--reference", "--json"}, &ref)
	if string(out) != string(expected) || status != code || (code == 0) != valid || (got.Independent == 1) != independent || got.Independent+got.Semantic+got.Forwarded != ref.Semantic {
		t.Fatalf("%s\n%+v %+v\n%s / %s", src, got, ref, out, expected)
	}
}

func TestLookup(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/lookup.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			src, lib := lookupApp, lookupLib
			switch a[0] {
			case "direct":
				lib = "import type {Base} from './base.js';export const other:Record<string,Base>={}"
			case "mixed":
				src = strings.Replace(src, "first[id]??next[id]", "next[id]??first[id]", 1)
				lib = strings.Replace(lib, "Two extends Parent", "Two", 1)
			}
			if a[1] == "type" {
				src = strings.Replace(src, "import {other", "import type {other", 1)
			}
			if a[2] == "boolean" {
				src = strings.Replace(src, "==='string'", "==='boolean'", 1)
			}
			ok := a[0] != "mixed" && a[1] == "value" && a[2] == "string"
			checkLookup(t, lookupBase, lib, src, ok, ok)
		})
	}
	for from, to := range map[string]string{"fail(msg)": "fail(1)", "next[id]": "next[msg]", "first[id]": "first[missing]", "undefined": "false", "??fail(msg)": "", "Failure(": "Failure<number>(", "./lib.js": "./lib", "msg?:string": "msg?:number", "id:unknown": "id:Missing", "'missing'": "1", "new Failure": "new Missing", "string'?(first": "string'?(missing"} {
		t.Run(from, func(t *testing.T) {
			checkLookup(t, lookupBase, lookupLib, strings.Replace(lookupApp, from, to, 1), false, false)
		})
	}
	t.Run("repeated", func(t *testing.T) {
		lib := strings.Replace(lookupLib, "type Entry=One|Two", "type Part=One|Two;type Entry=Part|Part|Part", 1)
		checkLookup(t, lookupBase, lib, lookupApp, true, true)
	})
	t.Run("cycle", func(t *testing.T) {
		lib := strings.Replace(lookupLib, "type Entry=One|Two", "type Entry=One|Two|Entry", 1)
		checkLookup(t, lookupBase, lib, lookupApp, false, false)
	})
	t.Run("mixedFallback", func(t *testing.T) {
		checkLookup(t, lookupBase, strings.Replace(lookupLib, "Two extends Parent", "Two", 1), lookupApp, true, false)
	})
	t.Run("constructor", func(t *testing.T) {
		checkLookup(t, strings.Replace(lookupBase, "msg?:string", "msg?:number", 1), lookupLib, lookupApp, false, false)
	})
	t.Run("override", func(t *testing.T) {
		checkLookup(t, lookupBase, strings.Replace(lookupLib, "Parent['info']&{n:number}", "number", 1), lookupApp, false, false)
	})
}
