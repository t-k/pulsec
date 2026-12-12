package main

import (
	"os"
	"strings"
	"testing"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
	"github.com/microsoft/typescript-go/internal/parser"
)

const groupBase = `export interface Base{
 id:string
 info:{name:string;size?:number}
 permissions:[left:KeyUsage[],right:KeyUsage[]]
 flags?:[a:string|undefined,b:string|undefined]
 resolve?:(input:{kind?:string;hint?:string})=>{name:string;value?:string}
}
export function build<T extends Base>(entries:Record<string,Omit<T,'id'>>):Record<string,T>{throw entries}
export const marker=Math.random()`
const groupLib = `export interface Token{value:string}
export class Bad extends Error{}
export const marker=Math.random()`
const groupApp = `import {Bad} from './lib.js'
import {build} from './base.js'
import type {Base} from './base.js'
import type * as types from './lib.js'
export type Selected='one'|'two'
export type Mode=Selected|'other'
export interface Simple extends Base{
 mode:Mode
 info:Base['info'] & {name:'A'|'B'}
}
export interface Complex extends Base{
 mode:'last'
 parse:(source:types.Token|Uint8Array,name?:string)=>Promise<[first:Uint8Array|undefined,second:Uint8Array]>
}
export type Combined=Simple|Complex
export type Filtered=Simple&{mode:Selected}
type Entry=Omit<Simple,'id'>
type OtherEntry=Omit<Other,'id'>
const permissions:[KeyUsage[],KeyUsage[]]=[[],['verify']]
function create(mode:'one'|'other'):Entry{
 return {mode,info:{name:'A'},permissions,flags:[undefined,'b'],
 resolve:({kind,hint})=>{
 if(kind==='x'||hint==='x'){return {name:'x'}}
 if(kind==='y'){throw new Bad('invalid')}
 return {name:'z',value:hint!}
 }}
}
function make(size:number,toggle=false):Entry{
 return {mode:'two',info:{name:toggle?'A':'B',size},permissions,flags:toggle?['a','b']:['x','y']}
}
export const registry:Record<string,Combined>=build<Simple>({
 default:{mode:'one',info:{name:'A'},permissions},
 a:create('one'),b:make(8,true)
})
export interface Other extends Base{width:number;toggle:boolean}
const flags:[string,string]=['x','y']
function scale(size:number,toggle=false):OtherEntry{
 return {info:{name:'z'},width:toggle?8:size,toggle,permissions,flags}
}
const secondary:Record<string,Other>=build<Other>({a:scale(1)})
function fail(key:string,name:string):never{throw new Bad(` + "\u0060" + `${key} ${name}` + "\u0060" + `)}
export function lookup(key:unknown):Combined{
 return (typeof key==='string'?registry[key]:undefined)??fail('a','b')
}
export function isSelected(input:Combined):input is Filtered{
 return input.mode==='one'||input.mode==='two'
}
export function extra(key:unknown):Other{
 return (typeof key==='string'?secondary[key]:undefined)??fail('a','b')
}`

func TestRecordGroupMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/record_group.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := groupApp
			if f[0] == "wrong" {
				src = strings.Replace(src, "mode:'two'", "mode:'absent'", 1)
			}
			if f[1] == "missing" {
				src = strings.Replace(src, "width:toggle?8:size", "wrong:toggle?8:size", 1)
			}
			if f[2] == "wrong" {
				src = strings.Replace(src, "value:hint!", "value:42", 1)
			}
			valid := f[0] == "valid" && f[1] == "valid" && f[2] == "valid"
			checkLookup(t, groupBase, groupLib, src, valid, valid)
		})
	}
}
func TestRecordGroupErrors(t *testing.T) {
	for _, p := range [][2]string{
		{"name:toggle?'A'", "name:toggle?'C'"},
		{"Base['info']", "Base['unknown']"},
		{"mode:'one',info", "mode:'last',info"},
		{"build<Simple>", "build<Complex>"},
		{"create('one')", "create('two')"},
		{"make(8,true)", "make(8,42)"},
		{"value:hint!", "value:missing!"},
		{"resolve:({kind,hint})=>", "resolve:({kind,hint})\n=>"},
		{"hint==='x'", "hint===42"},
		{"{kind,hint}", "{unknown,hint}"},
		{"fail('a','b')", "fail(1,'b')"},
		{"types.Token", "types.NotFound"},
		{"Simple|Complex", "Complex"},
		{"input.mode==='two'", "input.mode==='bogus'"},
		{"secondary[key]", "registry[key]"},
		{"['x','y']", "['x',1]"},
	} {
		t.Run(p[1], func(t *testing.T) {
			src := strings.Replace(groupApp, p[0], p[1], 1)
			if src == groupApp {
				t.Fatal(p)
			}
			checkLookup(t, groupBase, groupLib, src, false, false)
		})
	}
}

func TestRecordGroupLimits(t *testing.T) {
	t.Run("one table", func(t *testing.T) {
		src := groupApp[:strings.Index(groupApp, "export interface Other")] + groupApp[strings.Index(groupApp, "function fail"):]
		src = strings.Replace(src, "type OtherEntry=Omit<Other,'id'>", "", 1)
		src = src[:strings.Index(src, "export function extra")]
		checkLookup(t, groupBase, groupLib, src, true, true)
	})
	t.Run("depth", func(t *testing.T) {
		f := parser.ParseSourceFile(ast.SourceFileParseOptions{FileName: "/a.ts", Path: "/a.ts"}, "type A=string", core.ScriptKindTS)
		term := f.Statements.Nodes[0].Type()
		g := recordGroup{}
		if !g.signatureType(term, 12) || g.signatureType(term, 13) {
			t.Fatal("signature depth")
		}
	})
	t.Run("unused", func(t *testing.T) {
		src := groupApp[:strings.Index(groupApp, "export function extra")]
		checkLookup(t, groupBase, groupLib, src, false, false)
	})
}

func TestRecordGroupNoRegistry(t *testing.T) {
	src := groupApp[:strings.Index(groupApp, "type Entry=")] + "export type Omitted='other';"
	src = strings.Replace(src, "import {build} from './base.js'", "", 1)
	src += groupApp[strings.Index(groupApp, "function fail"):strings.Index(groupApp, "export function lookup")]
	src += groupApp[strings.Index(groupApp, "export function isSelected"):strings.Index(groupApp, "export function extra")]
	checkLookup(t, groupBase, groupLib, src, false, false)
}

func TestRecordGroupTagScope(t *testing.T) {
	lib := groupLib + ";type Ghost='last';export interface ComplexBase{mode:Ghost}"
	src := "import type {ComplexBase} from './lib.js';" + strings.Replace(groupApp, "export type Selected", "export type Ghost='ghost'; export type Selected", 1)
	src = strings.Replace(src, "Complex extends Base{\n mode:'last'", "Complex extends ComplexBase{", 1)
	src = strings.Replace(src, "input.mode==='two'", "input.mode==='ghost'", 1)
	checkLookup(t, groupBase, lib, src, false, false)
}

func TestRecordGroupOptionalOrder(t *testing.T) {
	for _, last := range []string{"width:number", "width?:number"} {
		t.Run(last, func(t *testing.T) {
			src := strings.NewReplacer("make(size:number,toggle=false)", "make(size?:number,toggle=false,"+last+")", "'A':'B',size", "'A':'B',size:size?size:width?width:1", "make(8,true)", "make(8,true,9)").Replace(groupApp)
			valid := last == "width?:number"
			checkLookup(t, groupBase, groupLib, src, valid, valid)
		})
	}
}
