package main

import (
	"os"
	"strings"
	"testing"
)

const byteLib = `export const enc:TextEncoder=new TextEncoder()
export const dec:TextDecoder=new TextDecoder()
export function output(x:Uint8Array,opt=false):string{return opt?String(x):''}
export function input(x:string,opt=false):Uint8Array{return new Uint8Array(opt?x.length:0)}
`
const byteBase = `export const stamp=Math.round(1)`
const byteEncode = `import {enc,output as finish} from './lib.js'
export function write(x:string|Uint8Array):string{
 return finish(typeof x==='string'?enc.encode(x):x,true)
}`
const byteDecode = `import {dec,input as finish} from './lib.js'
const msg="invalid"
export function read(x:Uint8Array|string):Uint8Array{
 try{return finish(typeof x==='string'?x:dec.decode(x),true)}
 catch(cause){throw new TypeError(msg,{cause})}
}`
const byteLoops = `export const transform=(s:string):Uint8Array<ArrayBuffer>=>read(s.replace(/a|b/g,(k)=>({a:'c',b:'d'})[k]??k))
export const read=(s:string):Uint8Array<ArrayBuffer>=>{
 const raw=atob(s)
 const out=new Uint8Array<ArrayBuffer>(new ArrayBuffer(raw.length))
 const half=raw.length/2
 for(let i=0,j=raw.length-1;i<=half;i++,j--){
  out[i]=raw.charCodeAt(i)
  out[j]=raw.charCodeAt(j)
 }
 return out
}
export const write=(data:ArrayBufferLike):string=>{
 let result=''
 const bytes=new Uint8Array(data)
 for(let i=0,n=bytes.length;i<n;i++){
  result+=String.fromCharCode(bytes[i])
 }
 return btoa(result)
}`

func TestByteFlowMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/byte_flow.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := byteEncode
			if f[0] == "decode" {
				src = byteDecode
			}
			if f[1] == "flipped" {
				src = strings.Replace(src, "===", "!==", 1)
			}
			if f[2] == "omit" {
				src = strings.Replace(src, ",true", "", 1)
			}
			if f[2] == "wrong" {
				src = strings.Replace(src, ",true", ",42", 1)
			}
			ok := f[1] == "valid" && f[2] != "wrong"
			checkLookup(t, byteBase, byteLib, src, ok, ok)
		})
	}
}
func TestByteFlowLoops(t *testing.T) {
	checkIdentity(t, byteBase, byteLoops, true, true)
}
func TestByteFlowErrors(t *testing.T) {
	for _, tc := range [][2]string{
		{"out[j]", "out[z]"}, {"out[i]=raw.charCodeAt(i)", "out[i]=raw"}, {"raw.length/2", "raw/2"},
		{"j--", "q--"}, {"i<n", "i<raw"}, {"return out", "return raw"}, {"atob(s)", "atob(1)"},
		{"new ArrayBuffer(raw.length)", "new ArrayBuffer(raw)"}, {"let result", "const result"},
		{"bytes[i]", "bytes[s]"}, {"bytes[i]", "bytes['missing']"}, {"fromCharCode", "fromUnknown"},
		{"[k]??k", "[k]??123"}, {"a:'c',b:", "a:'c',a:"}, {"a|b/g", "a|b/gg"},
	} {
		t.Run(tc[1], func(t *testing.T) {
			checkIdentity(t, byteBase, strings.Replace(byteLoops, tc[0], tc[1], 1), false, false)
		})
	}
}

func TestByteFlowGlobals(t *testing.T) {
	const ambient = byteBase + ";declare global { function btoa(s:string):string; function atob(s:string):string }"
	checkIdentity(t, ambient, byteLoops, true, true)
	checkIdentity(t, strings.Replace(ambient, "btoa(s:string):string", "btoa(s:string):number", 1), byteLoops, false, false)
	checkIdentity(t, byteBase, `export const bad=(data:ArrayBufferLike):Uint8Array<ArrayBuffer>=>new Uint8Array(data)`, false, false)
}
func TestByteFlowDependency(t *testing.T) {
	for _, tc := range [][2]string{
		{"x:Uint8Array", "x:string"}, {"opt=false", "opt=0"}, {"TextEncoder", "TextDecoder"},
	} {
		checkLookup(t, byteBase, strings.Replace(byteLib, tc[0], tc[1], 1), byteEncode, false, false)
	}
	checkLookup(t, byteBase, byteLib, strings.Replace(byteDecode, "{cause}", "{missing}", 1), false, false)
}

func TestByteFlowLimits(t *testing.T) {
	for _, n := range []int{16, 17} {
		src := strings.Replace(byteLoops, "i++,j--", strings.Repeat("i++,", n)+"j--", 1)
		checkIdentity(t, byteBase, src, true, n == 16)
	}
	for _, n := range []int{48, 49} {
		src := strings.Replace(byteLoops, "raw.length/2", "raw.length"+strings.Repeat("/2", n-1), 1)
		checkIdentity(t, byteBase, src, true, n == 48)
	}
	checkIdentity(t, byteBase, strings.Replace(byteLoops, "a:'c',b:'d'", "a:'c'", 1), true, true)
	checkIdentity(t, byteBase, strings.Replace(byteLoops, "a:'c',b:'d'", "", 1), true, false)
	checkIdentity(t, byteBase, `export const bad=(data:Uint8Array):Uint8Array<ArrayBuffer>=>data`, false, false)
}
