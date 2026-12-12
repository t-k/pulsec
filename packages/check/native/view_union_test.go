package main

import (
	"os"
	"strings"
	"testing"
)

const unionDep = byteBase + ";export type Extra={value:number}|null"
const unionSrc = `import type {Extra} from './types'
type Options={name:string;label:string}
type Input=string|number|boolean|Extra|ArrayBufferView|ArrayBuffer
export const run=async(x:Input):Promise<string|null>=>{
 const o:Options={name:"a",label:"b"}
 const v=await apply(x,o)
 return v
}
export const apply=async(x:Input,o:Options):Promise<string|null>=>{
 let bytes:ArrayBufferView|ArrayBuffer
 if(ArrayBuffer.isView(x)||x instanceof ArrayBuffer){
 bytes=x
 }else{
 if(typeof x==='object'){x=JSON.stringify(x)}
 bytes=new TextEncoder().encode(String(x))
 }
 if(crypto&&crypto.subtle){
 const buf=await crypto.subtle.digest({name:o.name},bytes as ArrayBuffer)
 const text=Array.prototype.map.call(new Uint8Array(buf),v=>('00'+v.toString(16)).slice(-2)).join('')
 return text
 }
 return null
}`

func TestViewFlowUnion(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/view_union.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := unionSrc
			if f[0] == "missing" {
				src = strings.Replace(src, "bytes=x", "", 1)
			}
			if f[1] == "required" {
				src = strings.ReplaceAll(src, "string|null", "string")
			}
			if f[2] == "wrong" {
				src = strings.Replace(src, "label:\"b\"", "label:1", 1)
			}
			ok := f[0] == "both" && f[1] == "nullable" && f[2] == "valid"
			checkIdentity(t, unionDep, src, ok, ok)
		})
	}
	for _, tc := range [][2]string{
		{"apply(x,o)", "apply(o,x)"}, {"name:o.name", "name:o.missing"}, {"bytes=x", "bytes=42"},
		{"String(x)", "42"}, {"slice(-2)", "slice('a')"}, {"return text", "return buf"},
		{"await apply(x,o)", "await apply(x)"}, {"ArrayBuffer.isView(x)", "ArrayBuffer.isView(o)"},
	} {
		t.Run(tc[1], func(t *testing.T) {
			checkIdentity(t, unionDep, strings.Replace(unionSrc, tc[0], tc[1], 1), false, false)
		})
	}
}

func TestViewFlowAmbient(t *testing.T) {
	const env = `
 declare global {
 var Crypto: typeof globalThis extends {onmessage:any;Crypto:infer T}?T:never
 var SubtleCrypto: typeof globalThis extends {onmessage:any;SubtleCrypto:infer T}?T:never
 }`
	checkIdentity(t, unionDep+env, unionSrc, true, true)
	checkIdentity(t, unionDep+";declare global {interface SubtleCrypto{extra():void}}", unionSrc, true, false)
}
