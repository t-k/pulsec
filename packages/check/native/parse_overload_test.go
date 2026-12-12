package main

import (
	"os"
	"strings"
	"testing"
)

const overloadLib = byteBase + `
export class Problem extends Error{constructor(message?:string, opts?:{cause?:unknown}){super(message,opts)}}
export class Bad extends Problem{}
export const decoder:TextDecoder=new TextDecoder()
export function bytes(x:Uint8Array|string):Uint8Array{return new TextEncoder().encode(String(x))}
export function check<T=object>(x:unknown):x is T{return !!x}
`
const overloadApp = `import {bytes as decode, Bad, decoder,check} from './lib.js'
import type * as ns from './base.js'
export function get<T,U>(input:string):U&ns.Left&([T] extends [object]?unknown:unknown extends T?unknown:never)
export function get<T=ns.Left>(input:string):T&ns.Left
export function get(input:string){
 if(typeof input!=='string')throw new Bad('type')
 const {1: part,length}=input.split('.')
 if(length===2)throw new Bad('count')
 if(length!==3)throw new Bad('count')
 if(!part)throw new Bad('empty')
 let raw:Uint8Array
 try{raw=decode(part)}catch(cause){throw new Bad('bytes',{cause})}
 let data:unknown
 try{data=JSON.parse(decoder.decode(raw))}catch(cause){throw new Bad('json',{cause})}
 if(!check<ns.Left>(data))throw new Bad('shape')
 return data
}`

func TestParseOverloadMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/parse_overload.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := overloadApp
			if f[0] == "missing" {
				src = strings.Replace(src, "[T]", "[Absent]", 1)
			}
			if f[1] == "count" {
				src = strings.Replace(src, "decode(part)", "decode(length)", 1)
			}
			if f[2] == "resume" {
				src = strings.Replace(src, "throw new Bad('bytes'", "new Bad('bytes'", 1)
			}
			valid := src == overloadApp
			checkLookup(t, parseBase, overloadLib, src, valid, valid)
		})
	}
}

func TestParseOverloadErrors(t *testing.T) {
	for _, p := range [][2]string{
		{"input:string", "input:number"},
		{"ns.Left", "ns.Missing"},
		{"T=ns.Left", "T=ns.Missing"},
		{"length===2", "length==='2'"},
		{"if(!part)", "if(length===4)throw new Bad('again');if(!part)"},
		{"1: part", "bad: part"},
		{"input.split('.')", "input.split(123)"},
		{"raw=decode", "raw=missing"},
		{"{cause})", "{other:cause})"},
		{"decoder.decode(raw)", "decoder.decode(part)"},
		{"JSON.parse", "JSON.missing"},
		{"check<ns.Left>", "check<ns.Missing>"},
		{"return data", "return absent"},
		{"throw new Bad('type')", "throw new Bad(42)"},
		{"let raw:Uint8Array", "let raw:string"},
	} {
		t.Run(p[1], func(t *testing.T) {
			checkLookup(t, parseBase, overloadLib, strings.Replace(overloadApp, p[0], p[1], 1), false, false)
		})
	}
	for _, p := range [][2]string{
		{"cause?:unknown", "cause?:string"},
		{"<T=object>", "<T extends string=string>"},
		{"x:Uint8Array|string", "x:Uint8Array"},
		{"message?:string", "message?:number"},
	} {
		t.Run(p[1], func(t *testing.T) {
			checkLookup(t, parseBase, strings.Replace(overloadLib, p[0], p[1], 1), overloadApp, false, false)
		})
	}
}

func TestParseOverloadUnproven(t *testing.T) {
	checkLookup(t, parseBase, overloadLib, strings.Replace(overloadApp, "return data", "return length", 1), true, false)
}

func TestParseOverloadBoundaries(t *testing.T) {
	t.Run("shadow", func(t *testing.T) {
		src := strings.ReplaceAll(overloadApp, "part", "JSON")
		checkLookup(t, parseBase, overloadLib, src, false, false)
	})
	for _, depth := range []int{32, 33} {
		t.Run(strings.Repeat("t", depth), func(t *testing.T) {
			src := strings.Replace(overloadApp, "U&ns.Left", strings.Repeat("(", depth)+"U"+strings.Repeat(")", depth)+"&ns.Left", 1)
			checkLookup(t, parseBase, overloadLib, src, true, depth == 32)
		})
	}
}
