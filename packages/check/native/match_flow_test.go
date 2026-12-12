package main

import (
	"os"
	"strings"
	"testing"
)

const matchLib = byteBase + `
export const read=(s:string):Uint8Array<ArrayBuffer>=>new Uint8Array(s.length)
`
const matchApp = `import {read as load} from './types'
const outer=/prefix (.*)/
const inner=/(.+),(.+)/
const decoder=new TextDecoder()
export type Parser=(r:Request)=>{a:string;b:string}|undefined
export const parse:Parser=(r:Request)=>{
 const m=outer.exec(r.headers.get("x")||"")
 if(!m){return undefined}
 let result=undefined
 try{result=inner.exec(decoder.decode(load(m[1])))}catch{}
 if(!result){return undefined}
 return {a:result[1],b:result[2]}
}`

func TestMatchFlowMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/match_flow.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			lib, src := matchLib, matchApp
			if f[0] == "first" {
				src = strings.Replace(src, "if(!result){return undefined}", "", 1)
			}
			if f[0] == "last" {
				src = strings.Replace(src, "if(!m){return undefined}", "", 1)
			}
			if f[1] == "text" {
				lib = byteBase + ";export const read=(s:string):string=>s"
			}
			if f[2] == "missing" {
				src = strings.Replace(src, ",b:result[2]", "", 1)
			}
			ok := f[0] == "both" && f[1] == "bytes" && f[2] == "match"
			checkIdentity(t, lib, src, ok, ok)
		})
	}
}

func TestMatchFlowEdges(t *testing.T) {
	for _, tc := range [][2]string{
		{"||\"\"", ""}, {"!result", "result"}, {"!m", "!missing"}, {"return undefined", "return 1"},
		{"m[1]", "m[false]"}, {"outer.exec", "inner.invalid"}, {"r.headers.get", "r.headers.has"},
		{"decoder.decode", "decoder.encode"}, {"load(m[1])", "load(1)"}, {"b:result", "extra:result"},
		{"a:string", "a:number"}, {"|undefined", ""}, {"let result", "const result"},
		{"catch{}", "catch{result=42}"}, {"(r:Request)=>{\n", "(r:string)=>{\n"},
		{"new TextDecoder()", "new TextDecoder(1)"}, {"inner.exec", "inner.test"},
	} {
		t.Run(tc[1], func(t *testing.T) {
			checkIdentity(t, matchLib, strings.Replace(matchApp, tc[0], tc[1], 1), false, false)
		})
	}
}

func TestMatchFlowRecord(t *testing.T) {
	src := strings.Replace(matchApp, "b:string", "b?:string", 1)
	src = strings.Replace(src, "return {a:result[1],b:result[2]}", "const a=result[1];return {a}", 1)
	checkIdentity(t, matchLib, src, true, true)
	checkIdentity(t, matchLib, strings.Replace(src, "b?:string", "b:string", 1), false, false)
	checkIdentity(t, matchLib, strings.Replace(src, "import {", "import type {", 1), false, false)
	checkIdentity(t, strings.Replace(matchLib, "s:string", "s:Uint8Array", 1), src, false, false)
}
