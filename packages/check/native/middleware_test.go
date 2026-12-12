package main

import (
	"os"
	"strings"
	"testing"
)

const middlewareLib = `
export class Box<T> { data?:T; get reply():Response {return new Response()} }
type Next=()=>Promise<void>
export type Handler<T=string,R=Response>=(b:Box<T>,go:Next)=>Promise<void|R>
export const stamp=Math.round(1)
`
const middlewareApp = `import type { Handler as Wrap } from './types'
type Settings = {title?:string}
export const factory=(opts?:Settings):Wrap=>{
 return async function task(box,go){
   await go()
   box.reply.headers.set("name",opts?.title??"default")
 }
}`

func TestMiddlewareMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/middleware.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := strings.Replace(middlewareApp, "?:string", "?:"+f[1], 1)
			if f[0] == "interface" {
				src = strings.Replace(src, "type Settings =", "interface Settings", 1)
			}
			src = strings.Replace(src, ".set(", "."+f[2]+"(", 1)
			ok := f[1] == "string" && f[2] != "bad"
			checkIdentity(t, middlewareLib, src, ok, ok)
		})
	}
}
func TestMiddlewareEdges(t *testing.T) {
	for _, tc := range []struct {
		from, to string
		dep      bool
	}{
		{"go()", "go(123)", false}, {"title??", "missing??", false}, {"opts?.", "opts.", false},
		{"reply.headers", "other.headers", false}, {"??\"default\"", "??2", false},
		{"await go()", "await go(); return 42", false}, {"Promise<void|R>", "Promise<R>", true},
		{"Promise<void|R>", "Promise<string|R>", true},
		{"Next=()", "Next=(x:number)", true}, {"reply():Response {return new Response()}", "reply():string {return ''}", true},
		{"T=string", "T", true}, {"box,go", "box,go,extra", false}, {"task(", "opts(", false},
		{"Settings =", "Settings<T> =", false}, {"headers.set", "headers.delete", false},
	} {
		t.Run(tc.to, func(t *testing.T) {
			lib, src := middlewareLib, middlewareApp
			if tc.dep {
				lib = strings.Replace(lib, tc.from, tc.to, 1)
			} else {
				src = strings.Replace(src, tc.from, tc.to, 1)
			}
			checkIdentity(t, lib, src, false, false)
		})
	}
}

func TestMiddlewareGlobals(t *testing.T) {
	const extra = `
 type Fallback = typeof globalThis extends {onmessage:any} ? {} : {extra:number}
 declare global { interface Headers extends Fallback {} }
 `
	checkIdentity(t, middlewareLib+extra, middlewareApp, true, true)
}
