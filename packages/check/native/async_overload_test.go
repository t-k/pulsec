package main

import (
	"os"
	"strings"
	"testing"
)

const asyncBase = `export interface Header{label?:string}
export interface Narrow extends Header{label:string}
export interface Doc{text:string}
export interface Item{id:string}
export interface Extra{extra:number}
export interface Config{opt?:string}
export type Value=Item|Extra|Uint8Array
export interface Factory<H,D,V extends Value=Value>{(h:H,d:D):Promise<V>|V}
export interface Result{data:string}
export interface More<T extends Item|Uint8Array=Item|Uint8Array>{value:T}`
const asyncLib = `import type * as b from './base.js'
export type Callback=(h:b.Header,d:b.Doc)=>Promise<b.Value>|b.Value
export type State=[n:number]
export declare function prepare(o?:b.Config):State
export declare function build(data:string|Uint8Array,state:State,value:b.Value|Callback):Promise<b.Result&Partial<b.More>>`
const asyncApp = `import type * as t from './base.js'
import type {Callback} from './lib.js'
import {prepare,build} from './lib.js'
export interface Factory<P extends t.Item|Uint8Array=t.Item|Uint8Array> extends t.Factory<t.Narrow,t.Doc,P|t.Extra>{}
export function run(input:string|Uint8Array,v:t.Value,o?:t.Config):Promise<t.Result>
export function run<Q extends t.Item|Uint8Array=t.Item|Uint8Array>(input:string|Uint8Array,f:Factory<Q>,o?:t.Config):Promise<t.Result&t.More<Q>>
export function run(input:string|Uint8Array,v:t.Value|Factory,o?:t.Config):Promise<t.Result&Partial<t.More>>
export async function run(input:string|Uint8Array,v:t.Value|Factory,o?:t.Config){
 return build(input,prepare(o),v as t.Value|Callback)
}`

func TestAsyncOverload(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/async-overload.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			lib, src := asyncLib, asyncApp
			if a[0] == "tuple" {
				lib = strings.Replace(lib, "Promise<b.Result&Partial<b.More>>", "Promise<Pair>;export type Pair=[out:b.Result&Partial<b.More>,other:boolean]", 1)
				src = strings.Replace(src, "return build", "const [result]=await build", 1)
				src = strings.Replace(src, "Callback)", "Callback);return result as t.Result&Partial<t.More>", 1)
			}
			if a[1] == "invalid" {
				src = strings.Replace(src, "=t.Item|Uint8Array", "=number", 1)
			}
			switch a[2] {
			case "wrong":
				src = strings.Replace(src, "prepare(o)", "prepare(input)", 1)
			case "missing":
				src = strings.Replace(src, "prepare(o)", "missing(o)", 1)
			}
			ok := a[1] == "match" && a[2] == "match"
			checkLookup(t, asyncBase, lib, src, ok, ok)
		})
	}
	t.Run("shadow", func(t *testing.T) {
		src := strings.NewReplacer("Q extends", "Promise extends", "Factory<Q>", "Factory<Promise>", "More<Q>", "More<Promise>").Replace(asyncApp)
		checkLookup(t, asyncBase, asyncLib, src, false, false)
	})
	t.Run("duplicate", func(t *testing.T) {
		src := strings.Replace(asyncApp, "return build", "const input=1;return build", 1)
		checkLookup(t, asyncBase, asyncLib, src, false, false)
	})
	for from, to := range map[string]string{
		"Factory<Q>":              "Factory<number>",
		"t.More<Q>":               "t.More<unknown>",
		"t.Value|Callback":        "t.Value|Missing",
		"prepare(o)":              "prepare(1)",
		"return build":            "return missing",
		"t.Narrow":                "t.Missing",
		"import {prepare":         "import type {prepare",
		"v:t.Value,o":             "v:number,o",
		"o?:t.Config":             "o?:number",
		"Promise<t.Result>":       "Promise<boolean>",
		"as t.Value":              "as number",
		"build(input":             "build(o",
		"Partial<t.More>":         "Partial<t.Missing>",
		"P|t.Extra":               "P|boolean",
		"input:string|Uint8Array": "input:number",
	} {
		t.Run(from, func(t *testing.T) {
			checkLookup(t, asyncBase, asyncLib, strings.Replace(asyncApp, from, to, 1), false, false)
		})
	}
	for from, to := range map[string]string{
		"state:State":                       "state:string",
		"o?:b.Config":                       "o:number",
		"Promise<b.Result&Partial<b.More>>": "Promise<boolean>",
		"data:string|Uint8Array":            "data:string",
	} {
		t.Run(from, func(t *testing.T) {
			checkLookup(t, asyncBase, strings.Replace(asyncLib, from, to, 1), asyncApp, false, false)
		})
	}
}

func TestAsyncOverloadProjection(t *testing.T) {
	base := strings.Replace(asyncBase, "Doc{text:string}", "Doc{text:string;id:number}", 1)
	lib := strings.Replace(asyncLib, "data:string|Uint8Array", "data:b.Doc", 1) + `
 type Shared=Pick<b.Doc,'text'>
 type Part=Pick<b.Doc,'id'>
 type Outcome=[part:Part,extra:unknown,error?:never]|[part:undefined,extra:unknown,error:unknown]
 export declare function shared(d:b.Doc):Shared
 export declare function split(d:Part):Outcome
 export declare function check(d:b.Doc):void`
	src := strings.ReplaceAll(asyncApp, "input:string|Uint8Array", "input:t.Doc")
	src = strings.Replace(src, "import {prepare", "import {shared,split,check,prepare", 1)
	src = strings.Replace(src, "return build(input,", `
 const a=shared(input)
 const [part,,error]=split(input)
 if(!part)throw error
 const data:t.Doc={...a,...part}
 check(data)
 return build(data,`, 1)
	t.Run("valid", func(t *testing.T) { checkLookup(t, base, lib, src, true, true) })
	for from, to := range map[string]string{
		"if(!part)throw error": "if(!part)throw missing",
		"...a,...part":         "...part",
		"part,,error":          "part,,,error",
		"check(data)":          "check(1)",
	} {
		t.Run(from, func(t *testing.T) { checkLookup(t, base, lib, strings.Replace(src, from, to, 1), false, false) })
	}
}
