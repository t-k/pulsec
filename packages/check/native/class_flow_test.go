package main

import (
	"os"
	"strings"
	"testing"
)

const builderBase = `export interface Header { alg?:string }
export interface Narrow extends Header {alg:string}
export interface Settings { flags?:{[name:string]:boolean} }
export interface Options extends Settings {}
export interface Result { data:string }`
const builderLib = `import type * as api from './base.js'
export type Input=[bytes:Uint8Array, header?:api.Header, flags?:{[key:string]:boolean}]
export type Pair=[result:api.Result,extra:boolean]
export declare function verify(v:unknown,name:string):asserts v is Uint8Array
export declare function unused(v:unknown,name:string):void
export declare function build(input:Input,options?:api.Options):Promise<api.Result>
export declare function pair(input:Input):Promise<Pair>
export declare function finish(x:api.Result):string
export declare function run(data:Uint8Array,h:api.Header|undefined,f:{[s:string]:boolean}|undefined,stop:()=>never):Promise<string>`
const builderApp = `import type * as t from './base.js'
import type {Input} from './lib.js'
import {verify,unused,build} from './lib.js'
export class Example {
 #data:Input
 constructor(bytes:Uint8Array){verify(bytes,'bytes');this.#data=[bytes]}
 setHeader(h:t.Narrow):this{unused(this.#data[1],'header');this.#data[1]=h;return this}
 async run(opts?:t.Options):Promise<t.Result>{return build([...this.#data],opts)}
}`
const builderFields = `import type * as t from './base.js'
import {verify,unused,run} from './lib.js'
export class Example {
 #data:Uint8Array
 #header!:t.Narrow
 constructor(bytes:Uint8Array){verify(bytes,'bytes');this.#data=bytes}
 setHeader(h:t.Narrow):this{unused(this.#header,'header');this.#header=h;return this}
 async run(opts?:t.Options):Promise<string>{return run(this.#data,this.#header,opts?.flags,()=>{throw new TypeError('bad')})}
}`

func TestClassFlow(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/class-flow.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			src := builderApp
			switch a[0] {
			case "await":
				src = strings.Replace(src, "unused,build", "unused,build,finish", 1)
				src = strings.Replace(src, "Promise<t.Result>{return build([...this.#data],opts)", "Promise<string>{return finish(await build([...this.#data],opts))", 1)
			case "destructure":
				src = strings.Replace(src, "unused,build", "unused,pair", 1)
				src = strings.Replace(src, "return build([...this.#data],opts)", "const copy:Input=[...this.#data];copy[2]=opts?.flags;const [value]=await pair(copy);return value", 1)
			}
			if a[1] != "match" {
				src = strings.Replace(src, "[1]=h", map[string]string{"wrong": "[0]=h",
					"missing": "[5]=h"}[a[1]], 1)
			}
			if a[2] == "absent" {
				src = strings.Replace(src, "this.#data=[bytes]", "", 1)
			}
			ok := a[1] == "match" && a[2] == "set"
			checkLookup(t, builderBase, builderLib, src, ok, ok)
		})
	}
	t.Run("fields", func(t *testing.T) { checkLookup(t, builderBase, builderLib, builderFields, true, true) })
	for from, to := range map[string]string{
		"Promise<string>{":              "Promise<string>|undefined{",
		"#data:Uint8Array":              "#lost!:string;#data:Uint8Array",
		"constructor(bytes:Uint8Array)": "constructor(bytes:Uint8Array,missing:string)",
		"verify(bytes,'bytes');":        "verify(bytes);",
		"opts?:t.Options":               "opts?:t.Result",
		"#header!":                      "#header",
		"opts?.flags":                   "opts?.missing",
		"opts?.":                        "opts.",
		"return run":                    "return missing",
		"new TypeError":                 "new Missing",
		"Promise<string>":               "Promise<number>",
		"throw new TypeError('bad')":    "return 1",
		"#data=bytes":                   "#data='x'",
		"return this":                   "return 1",
		"t.Narrow":                      "t.Missing",
		"this.#header=h":                "this.#missing=h",
		"verify(bytes,'bytes')":         "verify(bytes,42)",
		"import {verify":                "import type {verify",
		"this.#data=bytes":              "this.#data=this.#data",
	} {
		t.Run(from, func(t *testing.T) {
			checkLookup(t, builderBase, builderLib, strings.Replace(builderFields, from, to, 1), false, false)
		})
	}
	t.Run("incompatible override", func(t *testing.T) {
		checkLookup(t, strings.Replace(builderBase, "alg:string", "alg:number", 1), builderLib, builderApp, false, false)
	})
	for from, to := range map[string]string{
		"input:Input,options?:api.Options": "input:Input,options:api.Options",
		"header?:api.Header":               "header:api.Header",
		"bytes:Uint8Array":                 "bytes:string",
		"input:Input,options":              "input:number,options",
		"Promise<api.Result>":              "Promise<number>",
		"export type Input=":               "export type Input=readonly ",
	} {
		t.Run(from, func(t *testing.T) {
			checkLookup(t, builderBase, strings.Replace(builderLib, from, to, 1), builderApp, false, false)
		})
	}
}
