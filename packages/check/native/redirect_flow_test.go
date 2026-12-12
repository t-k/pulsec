package main

import (
	"os"
	"strings"
	"testing"
)

const redirectLib = `type Codes=301|302
class RequestInfo{path!:string;get method():string{return 'GET'};get url():string{return ''}}
class Box{
 get req():RequestInfo{return new RequestInfo()}
 get res():Response{return new Response()}
 set res(_value:Response|undefined){}
 get move():<S extends Codes=302>(url:string|URL,code?:S)=>Response & {status:S}{
 return () => new Response() as never
 }
}
type Next=()=>Promise<void>
export type Handler<R=Response>=(c:Box,next:Next)=>Promise<R|void>
export const value=Math.floor(1)`
const redirectApp = `import type {Handler} from './types'
type Opt={force?:boolean;skip?:(path:string)=>boolean}
export const move=(opt?:Opt):Handler=>{
 return async function move(ctx,next){
 if(opt?.force){
 if((ctx.req.method==='GET'||ctx.req.method==='HEAD')&&ctx.req.path.at(-1)!=='/'&&!opt.skip?.(ctx.req.path)){
 const target=new URL(ctx.req.url)
 target.pathname+='/'
 return ctx.move(target.toString(),301)
 }
 }
 await next()
 if(!opt?.force&&ctx.res.status===404&&ctx.req.path!=='/'&&!opt?.skip?.(ctx.req.path)){
 const target=new URL(ctx.req.url)
 target.pathname=target.pathname.substring(0,target.pathname.length-1)
 ctx.res=ctx.move(target.toString(),301)
 }
 }
}`

func TestRedirectFlow(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/redirect_flow.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			src := redirectApp
			if a[0] == "wrong" {
				src = strings.Replace(src, "301", "201", 1)
			}
			if a[1] == "missing" {
				src = strings.Replace(src, "req.url", "req.missing", 1)
			}
			if a[2] == "wrong" {
				src = strings.Replace(src, "skip?.(ctx.req.path)", "skip?.(0)", 1)
			}
			ok := row == "valid\tvalid\tvalid"
			checkIdentity(t, redirectLib, src, ok, ok)
		})
	}
	for old, r := range map[string]string{
		"await next()":      "await next(1)",
		"opt?.skip":         "opt.skip",
		"opt.skip?.":        "opt.skip",
		"ctx.move":          "ctx.other",
		"target.toString()": "true",
		"target.pathname+=": "target.other+=",
		"ctx.res.status":    "ctx.res.missing",
		"ctx.req.method":    "ctx.req.lost",
		"substring(0":       "substring('x'",
		"at(-1)":            "at('a')",
		"new URL":           "new Missing",
		"req.path.at":       "req.path.bad",
		"ctx.res=ctx.move":  "ctx.req=ctx.move",
		"ctx.res=ctx.move(target.toString(),301)": "ctx.res=42",
	} {
		t.Run(old, func(t *testing.T) {
			checkIdentity(t, redirectLib, strings.Replace(redirectApp, old, r, 1), false, false)
		})
	}
}

func TestRedirectFlowScope(t *testing.T) {
	checkIdentity(t, strings.Replace(redirectLib, "Handler<R=Response>", "Handler<Response={custom:string},R=Response>", 1), redirectApp, false, false)
}
func TestRedirectFlowTrivia(t *testing.T) {
	checkIdentity(t, redirectLib, strings.Replace(redirectApp, "skip?:", "/** Example /\\w+/ */ skip?:", 1), true, true)
	checkIdentity(t, redirectLib, strings.Replace(redirectApp, "skip?:", "sk\\u0069p?:", 1), true, false)
}

func TestRedirectFlowDepth(t *testing.T) {
	for _, n := range []int{32, 33} {
		guard := "if(" + strings.Repeat("!", n) + "opt?.force){}"
		checkIdentity(t, redirectLib, strings.Replace(redirectApp, "await next()", guard+";await next()", 1), true, false)
		checkIdentity(t, redirectLib, strings.Replace(redirectApp, "await next()", guard+" await next()", 1), true, n == 32)
	}
	for _, n := range []int{16, 17} {
		checkIdentity(t, redirectLib, strings.Replace(redirectApp, "ctx.req.url", "ctx.req.url"+strings.Repeat(".substring(0,1)", n), 1), true, n == 16)
	}
}

func TestRedirectFlowThenable(t *testing.T) {
	lib := strings.Replace(redirectLib, "Next=()=>Promise<void>", "Next=()=>Promise<void|{then:(arg:string)=>void}>", 1)
	checkIdentity(t, lib, redirectApp, false, false)
}

func TestRedirectFlowMiddleware(t *testing.T) {
	lib := strings.Replace(middlewareLib, "Next=()=>Promise<void>", "Next=()=>Promise<void|{then:(arg:string)=>void}>", 1)
	checkIdentity(t, lib, middlewareApp, false, false)
}

func TestRedirectFlowObject(t *testing.T) {
	checkIdentity(t, redirectLib+"\ndeclare global {interface Object{then:(a:string)=>void}}", redirectApp, false, false)
}

func TestRedirectFlowSignature(t *testing.T) {
	checkIdentity(t, strings.Replace(redirectLib, "string|URL", "URL", 1), redirectApp, false, false)
	checkIdentity(t, strings.Replace(redirectLib, "string|URL", "string", 1), redirectApp, true, true)
	second := strings.ReplaceAll(strings.ReplaceAll(redirectApp[strings.Index(redirectApp, "type Opt"):], "Opt", "Extra"), "function move", "function other")
	second = "\n" + strings.Replace(second, "const move", "const other", 1)
	checkIdentity(t, redirectLib, redirectApp+second, true, true)
	checkIdentity(t, redirectLib, redirectApp+strings.Replace(second, "301", "404", 1), false, false)
}
