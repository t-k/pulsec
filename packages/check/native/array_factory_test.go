package main

import (
	"os"
	"strings"
	"testing"
)

const arrayFactoryLib = `
export type Marked=string & {marked:true}
export type Options=Record<string,any>
export class Result{key?:string}
export type Item=string|number|Item[]
export const build=(_name:string|Function,_props:Options,_values:Item[]):Result=>new Result()
export const helper=Math.floor(1)
export namespace API {export type X=string}
`
const arrayFactoryApp = `import type {Marked,Result} from './types'
import {build} from './types'
export {helper} from './types'
export type {API} from './types'
export function render(name:string|Function, props:Record<string,unknown>, key?:string):Result {
 let out:Result
 if (!props||!('items' in props)){
 out=build(name,props,[])
 }else{
 const items=props.items as string|Marked
 out=Array.isArray(items)?build(name,props,items):build(name,props,[items])
 }
 out.key=key
 return out
}`

func TestArrayFactory(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/array_factory.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			src, lib := arrayFactoryApp, arrayFactoryLib
			if a[0] == "wrong" {
				lib = strings.Replace(lib, "key?:string", "key?:number", 1)
			}
			if a[1] == "missing" {
				src = strings.Replace(src, "out=build", "build", 1)
			}
			if a[2] == "wrong" {
				src = strings.Replace(src, "[items]", "[props]", 1)
			}
			ok := row == "valid\tvalid\tvalid"
			checkIdentity(t, lib, src, ok, ok)
		})
	}
	for from, to := range map[string]string{
		"Array.isArray":   "Array.missing",
		"out.key":         "out.other",
		"return out":      "return 42",
		"props,[]":        "props,[true]",
		"props,items":     "key,items",
		"string|Marked":   "string|Missing",
		"let out:Result":  "let out:number",
		"export {helper}": "export {missing}",
		"out=Array":       "out=missing",
	} {
		t.Run(from, func(t *testing.T) {
			checkIdentity(t, arrayFactoryLib, strings.Replace(arrayFactoryApp, from, to, 1), false, false)
		})
	}
}

func TestArrayFactoryContracts(t *testing.T) {
	for old, replacement := range map[string]string{
		"key?:string":           "readonly key?:string",
		"string|number|Item[]":  "number|Item[]",
		"_name:string|Function": "_name:string",
		"_props:Options":        "_props:string",
		"type Marked=string":    "type Marked=number",
	} {
		t.Run(old, func(t *testing.T) {
			valid := strings.Contains(old, "Marked")
			checkIdentity(t, strings.Replace(arrayFactoryLib, old, replacement, 1), arrayFactoryApp, valid, false)
		})
	}
	src := strings.ReplaceAll(arrayFactoryApp, "items", "toString")
	checkIdentity(t, arrayFactoryLib, src, false, false)
}

func TestArrayFactoryThis(t *testing.T) {
	checkIdentity(t, strings.Replace(arrayFactoryLib, "_name:string", "this:string", 1), arrayFactoryApp, false, false)
}

func TestArrayFactoryGlobal(t *testing.T) {
	checkIdentity(t, arrayFactoryLib+"\ndeclare global {interface Object {items:number}}", arrayFactoryApp, false, false)
}
