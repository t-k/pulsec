package main

import (
	"os"
	"strings"
	"testing"
)

const storageAmbient = `declare module "hooks"{
 class Scope<T> {
 constructor(options?:{})
 run<R>(obj:T,fn:()=>R):R
 getStore():T|undefined
 }
}
declare module "runtime:hooks"{export * from "hooks"}`
const storageTypes = `export type Env={name?:string}
export class Box<T extends Env=any>{ data?:T }
type Next=()=>Promise<void>
export type Wrap<T extends Env=any>=(c:Box<T>,next:Next)=>Promise<void|Response>
export const stamp=Math.round(1)`
const storageApp = `import {Scope} from "runtime:hooks"
import type {Box,Wrap,Env} from "./types"
const store=new Scope<Box>()
export const enter=():Wrap=>{
 return async function enter(c,next){await store.run(c,next)}
}
export const read=<E extends Env=Env>():Box<E>|undefined=>{
 return store.getStore() as Box<E>|undefined
}
export const requireBox=<F extends Env=Env>():Box<F>=>{
 const current=read<F>()
 if(!current){throw new Error('missing')}
 return current
}`

func TestStorageFlow(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/storage_flow.tsv")
	if err != nil {
		t.Fatal(err)
	}
	check := func(t *testing.T, src, ambient string, valid bool) {
		t.Helper()
		got, ds := moduleFixture(t, "check", "no", map[string]string{"types.ts": storageTypes, "hooks.d.ts": ambient, "app.ts": src})
		if (len(ds) == 0) != valid || (got.Independent == 1) != valid {
			t.Fatalf("%+v %+v", got, ds)
		}
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			src := storageApp
			if a[0] == "wrong" {
				src = strings.Replace(src, "Scope<Box>", "Scope<number>", 1)
			}
			if a[1] == "missing" {
				src = strings.Replace(src, "getStore()", "getOther()", 1)
			}
			if a[2] == "wrong" {
				src = strings.Replace(src, "run(c,next)", "run(c,42)", 1)
			}
			check(t, src, storageAmbient, row == "valid\tvalid\tvalid")
		})
	}
	for old, repl := range map[string]string{
		"read<F>": "read<number>", "!current": "current", "store.run": "store.start", "return current": "return 42", "extends Env=Env": "extends Env=number", "Scope}": "Missing}", "getStore()": "getStore(0)", "new Scope<Box>()": "new Scope<Box>(1,2)",
	} {
		t.Run(old, func(t *testing.T) { check(t, strings.Replace(storageApp, old, repl, 1), storageAmbient, false) })
	}
	for old, repl := range map[string]string{"run<R>": `"run"<R>(obj:T,fn:()=>R):{then(onfulfilled:number):void};run<R>`,
		"obj:T,": "this:T,", "options?": "options", "obj:T": "obj:number", "getStore()": "getStore(key:string)", "export *": "export type *", "fn:()=>R": "fn:()=>number"} {
		t.Run(old, func(t *testing.T) { check(t, storageApp, strings.Replace(storageAmbient, old, repl, 1), false) })
	}
}

func TestStorageFlowResolution(t *testing.T) {
	types := strings.NewReplacer("Box<T extends Env=any>{", "Box<T extends Env=any,Env=string>{", "Wrap<T extends Env=any>=(c:Box<T>,", "Wrap<T extends U=any,U=string>=(c:Box<T,U>,").Replace(storageTypes)
	got, ds := moduleFixture(t, "check", "no", map[string]string{"types.ts": types, "hooks.d.ts": storageAmbient, "app.ts": storageApp})
	if got.Independent != 0 || len(ds) == 0 || ds[0].Code != 2344 {
		t.Fatalf("%+v %+v", got, ds)
	}
}

func TestStorageFlowQuotedRead(t *testing.T) {
	ambient := strings.Replace(storageAmbient, "getStore():", `"getStore"():number;getStore():`, 1)
	got, ds := moduleFixture(t, "check", "no", map[string]string{"types.ts": storageTypes, "hooks.d.ts": ambient, "app.ts": storageApp})
	if got.Independent != 0 || len(ds) != 0 {
		t.Fatalf("%+v %+v", got, ds)
	}
}
