package main

import (
	"os"
	"strings"
	"testing"
)

const flowLib = "export type Bag=Record<string,any>;export const n=Math.round(1)"
const flowSrc = `import type {Bag} from './types'
export const entries:Record<string,string[]>={a:[],b:['x']}
export const handlers:Record<string,Function>={}
export const attr='data-key'
export const match=(p:Bag):boolean=>p.kind==='x' && 'key' in p
export const keep=(key:string,flag:boolean):boolean=>{
 if(key==='x'){return flag}
 return entries[key].length>0
}`

func TestRecordFlowMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/records.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			lib, src := flowLib, flowSrc
			if f[0] == "scalar" {
				lib = strings.Replace(lib, "Record<string,any>", "number", 1)
			}
			if f[1] == "number" {
				src = strings.Replace(src, "['x']", "[1]", 1)
			}
			if f[2] == "array" {
				src = strings.Replace(src, ".length>0", "", 1)
			}
			ok := lib == flowLib && src == flowSrc
			checkIdentity(t, lib, src, ok, ok)
		})
	}
}

func TestRecordFlowEdges(t *testing.T) {
	for _, tc := range [][2]string{
		{"b:['x']", "a:['x']"}, {"key:string", "key:boolean"}, {"return flag", "return key"}, {"key==='x'", "key===1"}, {"'key' in p", "'key' in missing"}, {"p.kind", "missing.kind"}, {"flag:boolean", "flag:boolean,unused:number"}, {"handlers:Record<string,Function>={}", "handlers:Record<string,Function>={x:1}"}, {"length", "size"}, {"key:string", "key?:string"}, {"b:['x']", "b:['x',,]"}, {"string[]>", "number[]>"}, {"key:string", "key:unknown"},
	} {
		t.Run(tc[1], func(t *testing.T) { checkIdentity(t, flowLib, strings.Replace(flowSrc, tc[0], tc[1], 1), false, false) })
	}
}

func TestRecordFlowNarrowing(t *testing.T) {
	for _, tc := range [][2]string{
		{"key==='x'", "key==='x' && key==='y'"}, {"p.kind", "p.toString"}, {"entries[key]", "entries['constructor']"}, {"p.kind", "p['valueOf']"},
	} {
		t.Run(tc[1], func(t *testing.T) {
			checkIdentity(t, flowLib, strings.Replace(flowSrc, tc[0], tc[1], 1), strings.Contains(tc[1], "["), false)
		})
	}
	checkIdentity(t, "type Record<K,V>={kind:K, value:V};"+flowLib, flowSrc, true, false)
}

func TestRecordFlowDepth(t *testing.T) {
	for _, depth := range []int{32, 33} {
		t.Run(strings.Repeat("x", depth), func(t *testing.T) {
			src := strings.Replace(flowSrc, "return flag", "return "+strings.Repeat("flag && ", depth)+"flag", 1)
			checkIdentity(t, flowLib, src, true, depth == 32)
		})
	}
}
