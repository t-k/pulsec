package main

import (
	"os"
	"strings"
	"testing"
)

const headerLib = `
export interface Fields {}
interface Write<T>{
 <K extends keyof T>(k:K,v:T[K]):void
 <K extends keyof Fields>(k:K,v:Fields[K]):void
}
interface HeadersOut{
 (name:'special',value?:string):void
 (name:string,value?:string,options?:{}):void
}
class Incoming{
 read(name:'special'):string|undefined
 read(name:string):string|undefined
 read():Record<string,string>
 read(_name?:string):any{return ''}
}
export class Box{
 get request():Incoming{return new Incoming()}
 get write():Write<{}>{throw Error()}
 get send():HeadersOut{throw Error()}
}
type Next=()=>Promise<void>
export type Handler=(box:Box,go:Next)=>Promise<Response|void>
export const stamp=Math.floor(1)
`
const headerApp = `import type {Box,Handler} from './lib'
export type Added={trace:string}
export type Options={size?:number;name?:string;make?:(c:Box)=>string}
export const trace=({size=128,name='x-id',make=()=>crypto.randomUUID()}:Options={}):Handler=>{
 return async function trace(box,go){
 let id=name?box.request.read(name):undefined
 if(!id||id.length>size||/[^a-z]/.test(id)){id=make(box)}
 box.write('trace',id)
 if(name){box.send(name,id)}
 await go()
 }
}`

func checkHeader(t *testing.T, src, lib string, valid, local bool) {
	t.Helper()
	files := map[string]string{"app.ts": src, "lib.ts": lib, "api.ts": "export type {Fields} from './lib'", "augment.ts": "import type {Added} from './app';declare module './api'{interface Fields extends Added{}}"}
	got, ds := moduleFixture(t, "check", "no", files)
	if (len(ds) == 0) != valid || got.Augmentations != 1 || (got.Independent == 2) != local {
		t.Fatalf("%+v %+v", got, ds)
	}
}
func TestHeaderFlow(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/header_flow.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			src := headerApp
			if a[0] == "wrong" {
				src = strings.Replace(src, "'trace'", "'absent'", 1)
			}
			if a[1] == "missing" {
				src = strings.Replace(src, "request.read", "request.other", 1)
			}
			if a[2] == "wrong" {
				src = strings.Replace(src, "make(box)", "make(0)", 1)
			}
			ok := row == "valid\tvalid\tvalid"
			checkHeader(t, src, headerLib, ok, ok)
		})
	}
	for old, repl := range map[string]string{
		"trace:string":        "trace:number",
		"size=128":            "size='128'",
		"name='x-id'":         "name=42",
		"crypto.randomUUID()": "crypto.missing()",
		"box.send(name,id)":   "box.send(name,123)",
		"box.write":           "box.other",
		"id=make(box)":        "id=make()",
		"go()":                "go(false)",
		"id.length":           "id.size",
		"/[^a-z]/":            "/[z-a]/",
		"!id||":               "",
		"let id":              "const id",
	} {
		t.Run(old, func(t *testing.T) { checkHeader(t, strings.Replace(headerApp, old, repl, 1), headerLib, false, false) })
	}
}

func TestHeaderFlowIdentity(t *testing.T) {
	other := strings.Replace(headerLib, "interface Write<T>", "interface Other{unknown:number}\ninterface Write<T>", 1)
	other = strings.ReplaceAll(other, "keyof Fields", "keyof Other")
	other = strings.Replace(other, "v:Fields[K]", "v:Other[K]", 1)
	checkHeader(t, headerApp, other, false, false)
	for old, repl := range map[string]string{
		"request.read(name)":    "request.read(size)",
		"box.request":           "missing.request",
		"box.write":             "missing.write",
		"make?:(c:Box)=>string": "make?:(c:Box)=>number",
		"id=make(box)":          "id=make(123)",
		"id.length>size":        "id.length>missing",
		"test(id)":              "test(size)",
		"name,id":               "name,size",
		"read(name)":            "read(size)",
	} {
		t.Run(old, func(t *testing.T) { checkHeader(t, strings.Replace(headerApp, old, repl, 1), headerLib, false, false) })
	}
}
func TestHeaderFlowConditional(t *testing.T) {
	lib := strings.Replace(headerLib, "class Box{", "class Box<A=any>{ tag!: 0 extends (1 & A) ? number : string;", 1)
	lib = strings.Replace(lib, "type Handler=(box:Box", "type Handler<A=string>=(box:Box<A>", 1)
	checkHeader(t, headerApp, lib, true, true)
}

func TestHeaderFlowConflict(t *testing.T) {
	files := map[string]string{"app.ts": headerApp, "lib.ts": headerLib, "api.ts": "export type {Fields} from './lib'", "other.ts": "export type {Fields} from './lib'", "augment.ts": "import type {Added} from './app';declare module './api'{interface Fields extends Added{}}", "bad.ts": "export type Wrong={trace:number}", "conflict.ts": "import type {Wrong} from './bad';declare module './other'{interface Fields extends Wrong{}}"}
	got, ds := moduleFixture(t, "check", "no", files)
	if got.Augmentations != 0 {
		t.Fatalf("%+v %+v", got, ds)
	}
}
