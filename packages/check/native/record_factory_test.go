package main

import (
	"os"
	"strings"
	"testing"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
	"github.com/microsoft/typescript-go/internal/parser"
)

const recordBase = `export interface Base{
 id:string
 names:readonly string[]
 info:{name:string;label?:string}
 formats?:readonly [first:'one'|'two',second?:'three']
 perms:[left:KeyUsage[],right:KeyUsage[]]
 active?:boolean
 }
 export function build<T extends Base>(src:Record<string,Omit<T,'id'>>):Record<string,T>{throw src}
 export const blind=Math.random()`
const recordLib = `export class Bad extends Error{}
export const stamp=Math.random()`
const recordApp = `import {Bad} from './lib.js'
import {build} from './base.js'
import type {Base} from './base.js'
export interface Full extends Base { detail:{name:string;label?:string;size?:number} }
type Input=Omit<Full,'id'>
const permissions:[KeyUsage[],KeyUsage[]]=[['verify'],['sign']]
function item(bits:number,size?:32|48):Input{
 const name=size?'a':'b'
 const info={name,label:` + "\u0060" + `size-${bits}` + "\u0060" + `}
 return {names:['x'],info,active:true,formats:['one'],detail:size?{...info,size}:info,perms:permissions}
}
function other(code:44|65):Input{
 const name=` + "\u0060" + `item-${code}` + "\u0060" + `
 const info={name}
 return {names:['y'],info,detail:info,formats:['two','three'],perms:permissions}
}
export const entries:Record<string,Full>=build({first:item(8),next:item(12,32),'abc-d':other(44)})
export function get(key:unknown):Full{
 const entry=typeof key==='string'?entries[key]:undefined
 if(!entry){throw new Bad(` + "\u0060" + `bad ${key}` + "\u0060" + `)}
 return entry
}`

func TestRecordFactoryMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/record_factory.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := recordApp
			if f[0] == "missing" {
				src = strings.Replace(src, "info,detail:info", "detail:info", 1)
			}
			if f[1] == "wrong" {
				src = strings.Replace(src, "item(12,32)", "item(12,31)", 1)
			}
			if f[2] == "wrong" {
				src = strings.Replace(src, "'two','three'", "'two','two'", 1)
			}
			valid := f[0] == "present" && f[1] == "valid" && f[2] == "valid"
			checkLookup(t, recordBase, recordLib, src, valid, valid)
		})
	}
}
func TestRecordFactoryErrors(t *testing.T) {
	for _, p := range [][3]string{
		{"app", "['verify']", "['not-a-usage']"},
		{"app", "size?:number", "size?:string"},
		{"app", "...info,size", "...info,unknown:true"},
		{"app", "size?{...info,size}", "size?{size}"},
		{"app", "label?:string", "label?:number"},
		{"app", "names:['x']", "names:[3]"},
		{"app", "other(44)", "other()"},
		{"app", "item(8)", "item('8')"},
		{"app", "'abc-d':other(44)", "first:other(44)"},
		{"app", "entry=typeof", "entry=typeof missing==='string'||typeof"},
		{"app", "entries[key]", "entries[missing]"},
		{"app", "if(!entry)", "if(entry)"},
		{"app", "return entry", "return key"},
		{"app", "const name=size", "const unused=1;const name=size"},
		{"app", "size-${bits}", "size-${otherBits}"},
		{"app", "active:true", "active:42"},
		{"app", "Full extends Base {", "Full extends Base, {"},
		{"app", "active:true", "readonly active:true"},
		{"app", "first:item(8)", "readonly first:item(8)"},
		{"app", "'one']", "'one','three','three']"},
		{"app", "info={name}", "info={name:3}"},
		{"base", "active?:boolean", "active?:number"},
		{"base", "left:KeyUsage[]", "left:number[]"},
		{"base", "id:string", "id:string;extra:boolean"},
		{"base", "Omit<T,'id'>", "Omit<T,'info'>"},
		{"lib", "extends Error{}", "extends Error{constructor(n:number){super(String(n))}}"},
	} {
		t.Run(p[2], func(t *testing.T) {
			src := map[string]string{"app": recordApp, "base": recordBase, "lib": recordLib}
			if !strings.Contains(src[p[0]], p[1]) {
				t.Fatal(p[1])
			}
			src[p[0]] = strings.Replace(src[p[0]], p[1], p[2], 1)
			checkLookup(t, src["base"], src["lib"], src["app"], false, false)
		})
	}
}

func TestRecordFactoryTupleElements(t *testing.T) {
	for _, key := range []string{"string", "number", "RequestMode"} {
		t.Run(key, func(t *testing.T) {
			base := strings.ReplaceAll(recordBase, "KeyUsage", key)
			src := strings.ReplaceAll(recordApp, "KeyUsage", key)
			switch key {
			case "number":
				src = strings.Replace(src, "[['verify'],['sign']]", "[[1],[2]]", 1)
			case "RequestMode":
				src = strings.Replace(src, "[['verify'],['sign']]", "[['cors'],[]]", 1)
			}
			checkLookup(t, base, recordLib, src, true, true)
		})
	}
	t.Run("unknown", func(t *testing.T) {
		base := strings.ReplaceAll(recordBase, "KeyUsage", "Undeclared")
		src := strings.ReplaceAll(strings.Replace(recordApp, "[['verify'],['sign']]", "[[],[]]", 1), "KeyUsage", "Undeclared")
		checkLookup(t, base, recordLib, src, false, false)
	})
}

func TestRecordFactoryBoundaries(t *testing.T) {
	t.Run("single", func(t *testing.T) {
		start := strings.Index(recordApp, "function other")
		end := strings.Index(recordApp, "export const entries")
		src := recordApp[:start] + strings.Replace(recordApp[end:], "first:item(8),next:item(12,32),'abc-d':other(44)", "first:item(8)", 1)
		src = strings.NewReplacer("bits:number,size?:32|48", "bits:string,size?:boolean", "item(8)", "item('ok',true)", "...info,size", "...info,size:1").Replace(src)
		checkLookup(t, recordBase, recordLib, src, true, true)
	})
	t.Run("depth", func(t *testing.T) {
		f := parser.ParseSourceFile(ast.SourceFileParseOptions{FileName: "/a.ts", Path: "/a.ts"}, "type X=string; 'ok'; ({});", core.ScriptKindTS)
		nodes := f.Statements.Nodes
		env := recordEnv{}
		for _, depth := range []int{12, 13} {
			want := depth == 12
			if env.fits(nodes[0].Type(), nodes[1].Expression(), depth) != want || env.object(map[string]*ast.Node{}, ast.SkipParentheses(nodes[2].Expression()), depth) != want {
				t.Fatal(depth)
			}
		}
	})
	t.Run("empty", func(t *testing.T) {
		src := recordApp[:strings.Index(recordApp, "const permissions")] + strings.Replace(recordApp[strings.Index(recordApp, "export const entries"):], "first:item(8),next:item(12,32),'abc-d':other(44)", "", 1)
		checkLookup(t, recordBase, recordLib, src, false, false)
	})
	t.Run("emptyExported", func(t *testing.T) {
		src := recordApp[:strings.Index(recordApp, "const permissions")] + strings.Replace(recordApp[strings.Index(recordApp, "export const entries"):], "first:item(8),next:item(12,32),'abc-d':other(44)", "", 1)
		src = strings.Replace(src, "type Input=", "export type Input=", 1)
		checkLookup(t, recordBase, recordLib, src, true, false)
	})
}
