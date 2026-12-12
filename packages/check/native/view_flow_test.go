package main

import (
	"os"
	"strings"
	"testing"
)

const viewLib = byteBase + `
type Input=string|number
export const transform=async(x:Input):Promise<string|null>=>String(x)
`
const viewApp = `import {transform as convert} from './types'
export type Op=(input:string)=>string|null|Promise<string|null>
const same=(a:string,b:string):boolean=>{
 const count=Math.max(a.length,b.length)
 let diff=a.length^b.length
 for(let i=0;i<count;i++){
 const ca=i<a.length?a.charCodeAt(i):0
 const cb=i<b.length?b.charCodeAt(i):0
 diff|=ca^cb
 }
 return diff===0
}
export const compare=async(a:string,b:string,f?:Op):Promise<boolean>=>{
 if(!f){f=convert}
 const [x,y]=await Promise.all([f(a),f(b)])
 if(x==null||y==null){return false}
 return same(x,y)&&same(a,b)
}`
const viewBytes = `export const compare=(a:ArrayBuffer,b:ArrayBuffer):boolean=>{
 if(a===b){return true}
 if(a.byteLength!==b.byteLength){return false}
 const x=new DataView(a)
 const y=new DataView(b)
 let i=x.byteLength
 while(i--){if(x.getUint8(i)!==y.getUint8(i)){return false}}
 return true
}
export const text=(data:ArrayBuffer):string=>{
 if(data instanceof ArrayBuffer){const d=new TextDecoder('utf-8');return d.decode(data)}
 return data
}
export const parse=(a:ArrayBuffer,s:string):Promise<FormData>=>{
 const r=new Response(a,{headers:{'Content-Type':s.replace(/^[^;]+/,x=>x.toLowerCase())}})
 return r.formData()
}`

func TestViewFlowMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/view_flow.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			lib, src := viewLib, viewApp
			if f[0] == "missing" {
				src = strings.Replace(src, "if(!f){f=convert}", "", 1)
			}
			if f[1] == "first" {
				src = strings.Replace(src, "||y==null", "", 1)
			}
			if f[1] == "reversed" {
				src = strings.Replace(src, "y==null", "y!=null", 1)
			}
			if f[2] == "number" {
				lib = strings.Replace(lib, "string|number", "number", 1)
			}
			ok := f[0] == "set" && f[1] == "both" && f[2] == "text"
			checkIdentity(t, lib, src, ok, ok)
		})
	}
}
func TestViewFlowBytes(t *testing.T) {
	checkIdentity(t, byteBase, viewBytes, true, true)
}
func TestViewFlowEdges(t *testing.T) {
	for _, tc := range [][2]string{
		{"getUint8(i)", "getUint8(a)"}, {"let i", "const i"}, {"new DataView(a)", "new DataView(123)"},
		{"d.decode(data)", "d.decode(123)"}, {"toLowerCase()", "toLowerCase(1)"}, {"r.formData()", "r.text()"},
		{"new Response(a", "new Response(1"}, {"return d.decode(data)", "return data"},
	} {
		t.Run(tc[1], func(t *testing.T) {
			checkIdentity(t, byteBase, strings.Replace(viewBytes, tc[0], tc[1], 1), false, false)
		})
	}
	for _, tc := range [][2]string{
		{"f(b)", "f(1)"}, {"[x,y]", "[x,y,z]"}, {"await Promise.all", "Promise.all"}, {"same(x,y)", "same(x,42)"}, {"diff|=", "missing|="}, {"Math.max", "Math.missing"}, {"Promise<boolean>", "Promise<string>"},
	} {
		t.Run(tc[1], func(t *testing.T) { checkIdentity(t, viewLib, strings.Replace(viewApp, tc[0], tc[1], 1), false, false) })
	}
}

func TestViewFlowGuards(t *testing.T) {
	expanded := strings.Replace(viewApp, "x==null||y==null", "x==null||y==null||typeof x!=='string'||typeof y!=='string'", 1)
	checkIdentity(t, viewLib, expanded, true, true)
	checkIdentity(t, viewLib, strings.Replace(expanded, "typeof x!=='string'", "typeof x!=='number'", 1), true, false)
	empty := strings.Replace(viewBytes, "'Content-Type':s.replace(/^[^;]+/,x=>x.toLowerCase())", "", 1)
	empty = strings.Replace(empty, "a:ArrayBuffer,s:string", "a:ArrayBuffer", 1)
	checkIdentity(t, byteBase, empty, true, false)
}
