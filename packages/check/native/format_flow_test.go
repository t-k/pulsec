package main

import (
	"os"
	"strings"
	"testing"
)

const formatLib = `export class Req{get method():string{return 'POST'};get url():string{return '/'}}
export class Box<E=any>{env:E={} as E;get req():Req{return new Req()};get res():Response{return new Response()}}
type Next=()=>Promise<void>
export type Wrap<E=any>=(c:Box<E>,n:Next)=>Promise<void|Response>
export function color(_env?:object):boolean{return false}
export const stamp=Math.floor(1)`
const formatApp = `import type {Wrap} from './lib'
import {color} from './lib'
enum Prefix{Start='>',End='<'}
const human=(values:string[])=>{
 const [a,b]=[',','.']
 const items=values.map((v)=>v.replace(/([0-9])/g,'$1'+a))
 return items.join(b)
}
const elapsed=(start:number)=>{
 const delta=Date.now()-start
 return human([delta<10?delta+'ms':Math.round(delta/1000)+'s'])
}
const paint=(code:number,enabled:boolean)=>{
 if(enabled){switch((code/100)|0){case 4:return ` + "`bad ${code}`" + `}}
 return ` + "`${code}`" + `
}
type Print=(s:string,...rest:string[])=>void
export const log=(print:Print=console.log):Wrap=>{
 return async function log(c,next){
 const {method,url}=c.req
 const path=url.slice(url.indexOf('/',8))
 print(` + "`${Prefix.Start} ${method} ${path}`" + `)
 const start=Date.now()
 await next()
 const duration=elapsed(start)
 const status=paint(c.res.status,color(c.env))
 print(` + "`${Prefix.End} ${status} ${duration}`" + `)
 }
}`

func TestFormatFlow(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/format_flow.tsv")
	if err != nil {
		t.Fatal(err)
	}
	check := func(t *testing.T, src string, ok bool) {
		t.Helper()
		got, ds := moduleFixture(t, "check", "no", map[string]string{"lib.ts": formatLib, "app.ts": src})
		if (len(ds) == 0) != ok || (got.Independent == 1) != ok {
			t.Fatalf("%+v %+v", got, ds)
		}
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			src := formatApp
			if a[0] == "wrong" {
				src = strings.Replace(src, "elapsed(start)", "elapsed(path)", 1)
			}
			if a[1] == "missing" {
				src = strings.Replace(src, "Prefix.Start", "Prefix.Missing", 1)
			}
			if a[2] == "wrong" {
				src = strings.Replace(src, "v.replace", "v.unknown", 1)
			}
			check(t, src, row == "valid\tvalid\tvalid")
		})
	}
	for old, repl := range map[string]string{"...rest:string[])": "...rest:string[],)", "code/100": "enabled/100", "console.log": "console.foo", "next()": "next(0)", "url.indexOf('/',8)": "url.indexOf(1)", "human([delta": "human([true,delta", "paint(c.res.status": "paint(path", "color(c.env)": "color(42)", "[0-9]": "[9-0]", "Math.round": "Math.unknown", "items.join(b)": "items.join(1)", "case 4": "case 'four'", "Date.now()": "Date.now(false)", "string[])=>void": "number)=>void", "c.req": "c.missing", "c.res.status": "c.res.missing"} {
		t.Run(old, func(t *testing.T) { check(t, strings.Replace(formatApp, old, repl, 1), false) })
	}
}

func TestFormatFlowDepth(t *testing.T) {
	for _, depth := range []int{31, 32} {
		src := strings.Replace(formatApp, "elapsed(start)", "elapsed("+strings.Repeat("(", depth)+"start"+strings.Repeat(")", depth)+")", 1)
		got, ds := moduleFixture(t, "check", "no", map[string]string{"app.ts": src, "lib.ts": formatLib})
		if len(ds) != 0 || (got.Independent == 1) != (depth == 31) {
			t.Fatalf("%+v %+v", got, ds)
		}
	}
}
func TestFormatFlowIndexed(t *testing.T) {
	lib := strings.NewReplacer("Box<E=any>{env:E={} as E", "Box<E extends {data?:object}=any>{env:E['data']={}", "Wrap<E=any>", "Wrap<E extends {data?:object}=any>").Replace(formatLib)
	got, ds := moduleFixture(t, "check", "no", map[string]string{"app.ts": formatApp, "lib.ts": lib})
	if len(ds) != 0 || got.Independent != 1 {
		t.Fatalf("%+v %+v", got, ds)
	}
}
func TestFormatFlowForward(t *testing.T) {
	src := strings.Replace(formatApp, "return items.join(b)", "return items.join(b)+elapsed(1)", 1)
	got, ds := moduleFixture(t, "check", "no", map[string]string{"app.ts": src, "lib.ts": formatLib})
	if len(ds) == 0 || got.Independent != 0 {
		t.Fatalf("%+v %+v", got, ds)
	}
}
