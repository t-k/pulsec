package main

import (
	"os"
	"strings"
	"testing"
)

const bodyTypes = `export class Input{raw:Request=new Request("https://example.org")}
export class Box<T=string>{data?:T;get request():Input{return new Input()}}
type Next=()=>Promise<void>
export type Wrap<T=string,R=Response>=(c:Box<T>,next:Next)=>Promise<void|R>
type Status=400|413
type FailureOptions={res?:Response;message?:string}
export class Failure extends Error{constructor(_status:Status,_opts?:FailureOptions){super()}}
export const stamp=Math.ceil(1)`
const bodyApp = `import type {Box,Wrap} from './types'
import {Failure} from './types'
const message='limit'
type Reject=(c:Box)=>Response|Promise<Response>
type Settings={limit:number;fail?:Reject}
export const bound=(opts:Settings):Wrap=>{
 const reject:Reject=opts.fail||(()=>{
 const res=new Response(message,{status:413})
 throw new Failure(413,{res})
 })
 const cap=opts.limit
 return async function bound(c,next){
 if(!c.request.raw.body){return next()}
 const encoded=c.request.raw.headers.has('encode')
 const sized=c.request.raw.headers.has('size')
 if(sized&&!encoded){
 const total=parseInt(c.request.raw.headers.get('size')||'0',10)
 return total>cap?reject(c):next()
 }
 let size=0
 let buf=new Uint8Array(0)
 const reader=c.request.raw.body.getReader()
 for(;;){
 const {done,value}=await reader.read()
 if(done){break}
 const off=size
 size+=value.length
 if(size>cap){return reject(c)}
 if(size>buf.length){
 const bigger=new Uint8Array(Math.min(cap,Math.max(size,buf.length*2)))
 bigger.set(buf.subarray(0,off))
 buf=bigger
 }
 buf.set(value,off)
 }
 c.request.raw=new Request(c.request.raw,{body:buf.subarray(0,size)})
 return next()
 }
}`

func TestBodyFlow(t *testing.T) {
	rows, err := os.ReadFile("../../../verification/pict/body_flow.tsv")
	if err != nil {
		t.Fatal(err)
	}
	check := func(t *testing.T, src, lib string, ok bool) {
		t.Helper()
		got, ds := moduleFixture(t, "check", "no", map[string]string{"app.ts": src, "types.ts": lib})
		if (len(ds) == 0) != ok || (got.Independent == 1) != ok {
			t.Fatalf("%+v %+v", got, ds)
		}
	}
	for _, row := range strings.Split(strings.TrimSpace(string(rows)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			src := bodyApp
			if a[0] == "wrong" {
				src = strings.Replace(src, "set(value,off)", "set(done,off)", 1)
			}
			if a[1] == "missing" {
				src = strings.Replace(src, "reader.read", "reader.missing", 1)
			}
			if a[2] == "wrong" {
				src = strings.Replace(src, "reject(c)", "reject(42)", 1)
			}
			check(t, src, bodyTypes, row == "valid\tvalid\tvalid")
		})
	}
	for old, repl := range map[string]string{"if(done)": "if(!done)", "!c.request.raw.body": "c.request.raw.body", "new Failure(413": "new Failure(500", "status:413": "status:'x'", "{res}": "{res:42}", "next()": "next(1)", "value.length": "value.size", "buf=bigger": "buf=42", "body:buf.subarray(0,size)": "body:42", "let size": "const size", "get('size')": "get(1)", "Math.min": "Math.missing", "size+=value": "size+=absent"} {
		t.Run(old, func(t *testing.T) { check(t, strings.Replace(bodyApp, old, repl, 1), bodyTypes, false) })
	}
	check(t, bodyApp, strings.Replace(bodyTypes, "raw:Request", "readonly raw:Request", 1), false)
}

func TestBodyFlowAmbient(t *testing.T) {
	for name, global := range map[string]string{
		"array":    "interface ArrayLike<T> {requiredField:true}",
		"empty":    "interface ReadableStreamDefaultReader<R=any> {}",
		"override": "interface ReadableStreamDefaultReader<R=any> {read():Promise<number>}",
	} {
		t.Run(name, func(t *testing.T) {
			got, ds := moduleFixture(t, "check", "no", map[string]string{"app.ts": bodyApp, "types.ts": bodyTypes, "extra.d.ts": global})
			if (got.Independent == 1) != (name == "empty") || (len(ds) == 0) != (name == "empty") {
				t.Fatalf("%+v %+v", got, ds)
			}
		})
	}
}

func TestBodyFlowDefaults(t *testing.T) {
	lib := strings.Replace(bodyTypes, "Box<T=string>{data?:T;", "Box<T=any>{data?:0 extends (1 & T) ? true : false;", 1)
	got, ds := moduleFixture(t, "check", "no", map[string]string{"app.ts": bodyApp, "types.ts": lib})
	if got.Independent != 1 || len(ds) != 0 {
		t.Fatalf("%+v %+v", got, ds)
	}
}
