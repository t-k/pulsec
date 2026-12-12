package main

import (
	"os"
	"strings"
	"testing"
)

const streamTypes = `export interface Header {format?:'raw'|(string&{})}
export const sentinel=Math.ceil(1)`
const streamLib = `export class Failure extends Error {}
export function merge(...xs:Uint8Array[]):Uint8Array{return xs[0]}
export const sentinel=Math.floor(2)`
const streamApp = `import type * as ns from './base.js'
import {Failure,merge} from './lib.js'
export function validate(h:ns.Header,p:ns.Header|undefined):void{
 if(h.format!==undefined&&h.format!=='raw'){throw new Failure('format')}
 if(h.format!==undefined&&!p?.format){throw new Failure('missing')}
}
function available(name:'CompressionStream'|'DecompressionStream'){
 if(typeof globalThis[name]==='undefined'){throw new Failure(` + "`missing ${name}`" + `)}
}
async function collect(s:CompressionStream|DecompressionStream,bytes:Uint8Array,cap=Infinity):Promise<Uint8Array>{
 const w=s.writable.getWriter()
 w.write(bytes as Uint8Array<ArrayBuffer>).catch(()=>{})
 w.close().catch(()=>{})
 const parts:Uint8Array[]=[]
 let count=0
 const r=s.readable.getReader()
 for(;;){
 const {value,done}=await r.read()
 if(done)break
 parts.push(value)
 count+=value.byteLength
 if(cap!==Infinity&&count>cap){
 await r.cancel().catch(()=>{})
 throw new Failure("limit")
 }
 }
 return merge(...parts)
}
export async function pack(data:Uint8Array):Promise<Uint8Array>{
 available('CompressionStream')
 return collect(new CompressionStream('gzip'),data)
}
export async function unpack(data:Uint8Array,max:number):Promise<Uint8Array>{
 available('DecompressionStream')
 return collect(new DecompressionStream('deflate-raw'),data,max)
}`

func TestStreamFlow(t *testing.T) {
	rows, err := os.ReadFile("../../../verification/pict/stream_flow.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(rows)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			src := streamApp
			if a[0] == "wrong" {
				src = strings.Replace(src, "push(value)", "push(done)", 1)
			}
			if a[1] == "missing" {
				src = strings.Replace(src, "r.read()", "r.unknown()", 1)
			}
			if a[2] == "wrong" {
				src = strings.Replace(src, "catch(()=>{})", "catch(123)", 1)
			}
			ok := row == "valid\tvalid\tvalid"
			checkLookup(t, streamTypes, streamLib, src, ok, ok)
		})
	}
	for old, repl := range map[string]string{"if(done)": "if(!done)", "value.byteLength": "value.size", "getWriter()": "getReader()", "r.cancel()": "r.releaseLock()", "w.close()": "w.close(false)", "...parts": "parts", "'gzip'": "'missing'", "p?.format": "p.format", "h.format": "h.missing", "data,max)": "data,'x')", "new Failure('format')": "new Failure(0)", "globalThis[name]": "globalThis[absent]", "bytes as": "count as", "count=0": "count='x'", "cap=Infinity": "cap='x'"} {
		t.Run(old, func(t *testing.T) {
			checkLookup(t, streamTypes, streamLib, strings.Replace(streamApp, old, repl, 1), false, false)
		})
	}
}

func TestStreamFlowLimits(t *testing.T) {
	app := streamApp[:strings.Index(streamApp, "export async function unpack")]
	checkLookup(t, streamTypes, streamLib, app, true, true)
	checkLookup(t, streamTypes, streamLib, app[:strings.Index(app, "export async function pack")], false, false)
	checkLookup(t, streamTypes, streamLib, app[strings.Index(app, "import {Failure"):strings.Index(app, "export function validate")]+app[strings.Index(app, "function available"):], true, true)
	checkLookup(t, streamTypes, strings.Replace(streamLib, "...xs:Uint8Array[]", "...xs:string[]", 1), streamApp, false, false)
}

func TestStreamFlowLibraries(t *testing.T) {
	t.Chdir(t.TempDir())
	writeAffected(t, "package.json", `{"type":"module"}`)
	writeAffected(t, "tsconfig.json", `{"compilerOptions":{"strict":true,"module":"NodeNext","moduleResolution":"NodeNext","target":"es5","types":[],"lib":["es5","dom","es2015.iterable","es2022.error"],"skipLibCheck":true,"verbatimModuleSyntax":true}}`)
	writeAffected(t, "base.ts", streamTypes)
	writeAffected(t, "lib.ts", streamLib)
	writeAffected(t, "app.ts", streamApp)
	var got, ref moduleStats
	out, status := runStats([]string{"check", "--json"}, &got)
	want, code := runStats([]string{"check", "--reference", "--json"}, &ref)
	if string(out) != string(want) || status != code || got.Independent != 0 {
		t.Fatalf("%+v %s / %s", got, out, want)
	}
}

func TestStreamFlowDuplicate(t *testing.T) {
	checkLookup(t, strings.Replace(streamTypes, "format?:", "readonly format?:number; format?:", 1), streamLib, streamApp, false, false)
}
