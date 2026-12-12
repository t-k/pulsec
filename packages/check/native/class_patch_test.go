package main

import (
	"os"
	"strings"
	"testing"
)

const patchLib = derivedLib + `
export interface Bag extends api.Header {[name:string]:unknown}
export type Slots=[data:Uint8Array, bag?:Bag, other?:Bag]
export function readField(_src:object,_name:'one'|'two'):unknown{return 1}
export declare function pack(data:Slots):Promise<string>`
const patchApp = `import type * as api from './base.js'
import {Builder,serialize,readField,pack} from './lib.js'
import type {Slots} from './lib.js'
const Base:new(arg?:api.Payload)=>api.Chain=Builder
export class App extends Base {
 #data:Slots=[undefined!]
 #enabled!:boolean
 enable():this{this.#enabled=true;return this}
 async send():Promise<string>{
 const input:Slots=[...this.#data]
 input[0]=serialize(this)
 if(input[1] && (this.#enabled||this.#enabled)){
 const copy={...input[1]}
 if(this.#enabled) copy.item=readField(this,'one')
 input[1]=copy
 }
 return pack(input)
 }
}`

func TestClassPatch(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/class_patch.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			src := patchApp
			if a[0] == "wrong" {
				src = strings.Replace(src, "if(input[1]", "if(input[2]", 1)
			}
			if a[1] == "missing" {
				src = strings.Replace(src, "copy.item", "copy.alg", 1)
			}
			if a[2] == "wrong" {
				src = strings.Replace(src, "'one'", "'bad'", 1)
			}
			valid := row == "valid\tvalid\tvalid"
			checkLookup(t, derivedAPI, patchLib, src, a[1] == "valid" && a[2] == "valid", valid)
		})
	}
	for from, to := range map[string]string{
		"[undefined!]":          "[undefined]",
		"#enabled=true":         "#enabled='x'",
		"input[1]=copy":         "input[0]=copy",
		"this.#enabled) copy":   "this.#lost) copy",
		"copy.item":             "missing.item",
		"readField(this":        "readField(0",
		"readField(this,'one')": "readField(this)",
	} {
		t.Run(from, func(t *testing.T) {
			checkLookup(t, derivedAPI, patchLib, strings.Replace(patchApp, from, to, 1), false, false)
		})
	}
}

func TestClassPatchLimits(t *testing.T) {
	checkLookup(t, derivedAPI, strings.ReplaceAll(patchLib, "readField", "get"), strings.ReplaceAll(patchApp, "readField", "get"), true, false)
	for _, depth := range []int{16, 17} {
		src := strings.Replace(patchApp, "(this.#enabled||this.#enabled)", strings.Repeat("(", depth)+"this.#enabled"+strings.Repeat(")", depth), 1)
		checkLookup(t, derivedAPI, patchLib, src, true, depth == 16)
	}
	src := strings.Replace(patchApp, "if(this.#enabled) copy.item=readField(this,'one')", "", 1)
	checkLookup(t, derivedAPI, patchLib, src, false, false)
}

func TestClassPatchWrites(t *testing.T) {
	line := "if(this.#enabled) copy.item=readField(this,'one')"
	empty := strings.Replace(strings.Replace(patchApp, line, "", 1), "serialize,readField,pack", "serialize,pack", 1)
	checkLookup(t, derivedAPI, patchLib, empty, true, false)
	twice := strings.Replace(patchApp, line, line+"\n if(this.#enabled) copy.more=readField(this,'two')", 1)
	checkLookup(t, derivedAPI, patchLib, twice, true, true)
	required := strings.Replace(patchLib, "bag?:Bag", "bag:Bag", 1)
	checkLookup(t, derivedAPI, required, patchApp, false, false)
}
