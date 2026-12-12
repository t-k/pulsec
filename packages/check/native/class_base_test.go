package main

import (
	"os"
	"strings"
	"testing"
)

var derivedAPI = strings.Replace(builderBase, "alg?:string", "alg?:string;active?:boolean", 1) + `
export interface Child extends Narrow {active?:boolean}
export interface Payload {name?:string}
export interface Chain {set(value?:string|number|Date):this;many(values:string|string[]):this}
`

const derivedLib = builderLib + `
export class Builder {
 constructor(_value:api.Payload={}) {}
 set(_input?:string|number|Date):this{return this}
 many(_x:string|string[]):this{return this}
}
export class Failure {constructor(_s:string){}}
export function serialize(_v: object):Uint8Array {return new Uint8Array()}
`
const derivedApp = `import type * as api from './base.js'
import {Builder, Failure, serialize, run} from './lib.js'
const Base: new (arg?:api.Payload)=>api.Chain = Builder
export class App extends Base {
 #header!:api.Child
 update(h:api.Child):this {this.#header=h;return this}
 async send(options?:api.Options):Promise<string>{
 return run(serialize(this),this.#header,options?.flags,()=>{throw new Failure('invalid')})
 }
}`

func TestClassBase(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/class_base.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			lib, src := derivedLib, derivedApp
			if a[0] == "wrong" {
				src = strings.Replace(src, "arg?:api.Payload", "arg?:number", 1)
			}
			if a[1] == "missing" {
				lib = strings.Replace(lib, "many(", "other(", 1)
			}
			if a[2] == "wrong" {
				lib = strings.Replace(lib, "_s:string", "_s:boolean", 1)
			}
			valid := row == "valid\tvalid\tvalid"
			checkLookup(t, derivedAPI, lib, src, valid, valid)
		})
	}
	for old, newText := range map[string]string{"extends Base {": "extends Base, {", "extends Base": "extends Missing", "update(": "set(", "serialize(this)": "serialize('x')", "()=>": "()\n=>", "new Failure": "new Builder", "arg?:api.Payload": "arg?:api.Absent"} {
		t.Run(old, func(t *testing.T) {
			checkLookup(t, derivedAPI, derivedLib, strings.Replace(derivedApp, old, newText, 1), false, false)
		})
	}
}

func TestClassBaseBoundary(t *testing.T) {
	for _, depth := range []int{8, 9} {
		typ := "string" + strings.Repeat("[]", depth)
		api := strings.Replace(derivedAPI, "string|string[]", typ, 1)
		lib := strings.Replace(derivedLib, "string|string[]", typ, 1)
		checkLookup(t, api, lib, derivedApp, true, depth == 8)
	}
	extra := strings.Replace(derivedLib, "class Builder {", "class Builder { extra(_name:string):this{return this}", 1)
	checkLookup(t, derivedAPI, extra, derivedApp, true, true)
	shadow := strings.ReplaceAll(derivedApp, "options", "Failure")
	checkLookup(t, derivedAPI, derivedLib, shadow, false, false)
	wrong := strings.Replace(derivedAPI, "active?:boolean}", "active?:number}", 1)
	checkLookup(t, wrong, derivedLib, derivedApp, false, false)
}
