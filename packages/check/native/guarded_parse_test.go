package main

import (
	"os"
	"strings"
	"testing"
)

const parseBase = byteBase + ";export interface Left{a:string};export interface Right{b:string}"
const parseLib = byteBase + `;export function parse<T>(value:string, E:new(message:string, options?:{cause?:unknown})=>Error, msg:string):T{
 if(!value)throw new E(msg)
 return JSON.parse(value)
}`
const parseApp = `import {parse as read} from './lib.js'
import type * as m from './base.js'
export type Item=m.Left&m.Right
export function unpack(input:string|object):Item{
 let x!:unknown
 if(typeof input==='string'){
  const parts=input.split('.')
  if(parts.length===2||parts.length===4){;[x]=parts}
 }else if(typeof input==='object'&&input){
  if('segment' in input){x=input.segment}else{throw new TypeError('missing')}
 }
 const message='invalid'
 if(typeof x!=='string'||!x){throw new TypeError(message)}
 return read<Item>(x,TypeError,message)
}`

func TestGuardedParseMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/guarded_parse.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := parseApp
			switch f[0] {
			case "inverse":
				src = strings.Replace(src, "typeof x!==", "typeof x===", 1)
			case "short":
				src = strings.Replace(src, "||!x", "", 1)
			}
			if f[1] == "wrong" {
				src = strings.Replace(src, "input.segment", "input.other", 1)
			}
			lib := parseLib
			if f[2] == "number" {
				lib = strings.Replace(lib, "value:string", "value:number", 1)
				lib = strings.Replace(lib, "JSON.parse(value)", "JSON.parse(String(value))", 1)
			}
			valid := f[0] != "inverse" && f[1] == "right" && f[2] == "string"
			checkLookup(t, parseBase, lib, src, valid, valid)
		})
	}
}
func TestGuardedParseErrors(t *testing.T) {
	for _, p := range [][2]string{
		{"m.Right", "m.Missing"},
		{"read<Item>", "read<m.Left>"},
		{"import {parse", "import type {parse"},
		{"read<Item>", "read<Item,Item>"},
		{"TypeError,message", "message,message"},
		{"split('.')", "split(1)"},
		{"[x]=parts", "[missing]=parts"},
		{"parts.length===2", "parts.length==='2'"},
		{"return read", "x=input;return read"},
		{"input.segment", "input.missing"},
		{"new TypeError(message)", "new TypeError(input)"},
		{"||!x", "&&!x"},
		{"const message", "x=input.segment;const message"},
		{"typeof input==='string'", "typeof input==='object'"},
	} {
		t.Run(p[1], func(t *testing.T) {
			checkLookup(t, parseBase, parseLib, strings.Replace(parseApp, p[0], p[1], 1), false, false)
		})
	}
	t.Run("constraint", func(t *testing.T) {
		checkLookup(t, parseBase, strings.Replace(parseLib, "<T>", "<T extends string>", 1), parseApp, false, false)
	})
}

func TestGuardedParseBranches(t *testing.T) {
	t.Run("complement", func(t *testing.T) {
		src := strings.Replace(parseApp, "else if(typeof input==='object'&&input)", "else", 1)
		checkLookup(t, parseBase, parseLib, src, true, true)
	})
	for _, depth := range []int{32, 33} {
		t.Run(strings.Repeat("b", depth), func(t *testing.T) {
			src := strings.Replace(parseApp, "let x!", strings.Repeat("{", depth)+";"+strings.Repeat("}", depth)+"let x!", 1)
			checkLookup(t, parseBase, parseLib, src, true, depth == 32)
		})
	}
	t.Run("trailing", func(t *testing.T) {
		src := strings.Replace(parseApp, "read<Item>", "read<Item,>", 1)
		checkLookup(t, parseBase, parseLib, src, false, false)
	})
}
