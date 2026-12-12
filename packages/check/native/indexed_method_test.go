package main

import (
	"os"
	"strings"
	"testing"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
	"github.com/microsoft/typescript-go/internal/parser"
)

func indexedFiles() map[string]string {
	return map[string]string{
		"api.ts": `export const fallback='*' as const
 export type Info=Record<string,number>
 export type Args=string[]
 export type Output<X>=[[X,Info][],Args]|[[X,Record<string,string>][]]
 export interface Api<V>{read(a:string,b:string):Output<V>}`,
		"app.ts": `import type {Api, Info, Output} from './api'
 import {fallback} from './api'
 export type Pair<V>=[V,Info][]
 export type Lookup<U>=Record<string,Output<U>>
 export type Row<T>=[RegExp,Pair<T>[],Lookup<T>]
 export type Table<K>=Record<string,Row<K>|null>
 export const empty:string[]=[]
 export function load<R extends Api<T>,T>(this:R,a:string,b:string):Output<T>{
  const table:Table<T>=(this as any).init()
  const read=((x,y)=>{
   const row=(table[x]||table[fallback]) as Row<T>
   const item=row[2][y]
   if(item){return item}
   const found=y.match(row[0])
   if(!found){return [[],empty]}
   const idx=found.indexOf('',1)
   return [row[1][idx],found]
  }) as Api<T>['read']
  this.read=read
  return read(a,b)
 }`,
	}
}

func TestIndexedMethodMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/indexed_method.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := indexedFiles()
			a := src["app.ts"]
			if f[0] == "outside" {
				a = strings.Replace(a, "row[2]", "row[3]", 1)
			}
			if f[1] == "missing" {
				a = strings.Replace(a, "['read']", "['absent']", 1)
			}
			if f[2] == "number" {
				a = strings.Replace(a, "read(a,b)", "read(a,2)", 1)
			}
			src["app.ts"] = a
			checkConstruct(t, src, f[0] == "valid" && f[1] == "present" && f[2] == "string")
		})
	}
}
func TestIndexedMethodErrors(t *testing.T) {
	for _, p := range [][3]string{
		{"api", "b:string", "b:number"},
		{"api", "fallback='*'", "fallback=false"},
		{"api", "read(a", "other(a"},
		{"app", "row[0]", "row[2]"},
		{"app", "export type Pair", "export type any<U>=U;export type Pair"},
		{"app", "Api<T>['read']", "Api<T,>['read']"},
		{"app", "found.indexOf('',1)", "found.indexOf(1,1)"},
		{"app", "read(a,b)", "read(a)"},
		{"app", "this.read=", "this.absent="},
		{"app", "table[x]", "table[missing]"},
		{"app", "Pair<T>[]", "Pair<boolean>[]"},
		{"app", "empty:string[]=[]", "empty:string[]=[1]"},
		{"app", "if(!found)", "if(found)"},
		{"app", "[[],empty]", "[[],true]"},
		{"app", "[idx]", "[typo]"},
	} {
		t.Run(p[2], func(t *testing.T) {
			files := indexedFiles()
			k := p[0] + ".ts"
			if !strings.Contains(files[k], p[1]) {
				t.Fatal(p[1])
			}
			files[k] = strings.Replace(files[k], p[1], p[2], 1)
			if p[2] == "Pair<boolean>[]" || p[2] == "[[],true]" {
				got, ds := moduleFixture(t, "check", "no", files)
				if len(ds) != 0 || got.Semantic != 1 || got.FullFallback+got.Shared != 1 {
					t.Fatalf("%+v %+v", got, ds)
				}
				return
			}
			checkConstruct(t, files, false)
		})
	}
}

func TestIndexedMethodScopes(t *testing.T) {
	files := indexedFiles()
	files["app.ts"] = strings.NewReplacer("function load", "function read", "found", "read", "(x,y)", "(a,b)", "table[x]", "table[a]", "[y]", "[b]", "y.match", "b.match").Replace(files["app.ts"])
	checkConstruct(t, files, true)
}

func TestIndexedMethodBoundaries(t *testing.T) {
	for _, c := range [][3]int{{16, 17, 1}, {16, 16, 0}, {17, 18, 0}} {
		f := parser.ParseSourceFile(ast.SourceFileParseOptions{FileName: "/a.ts", Path: "/a.ts"}, "type A=["+strings.Repeat("string,", c[0])+"];'hi';", core.ScriptKindTS)
		s := indexedScope{budget: c[1]}
		if (s.expand(f.Statements.Nodes[0].Type(), "") != nil) != (c[2] == 1) {
			t.Fatal(c)
		}
		env := indexedEnv{}
		if env.expr(f.Statements.Nodes[1].Expression(), 16) != indexString || env.expr(f.Statements.Nodes[1].Expression(), 17) != nil {
			t.Fatal("expression depth")
		}
	}
}

func TestIndexedMethodObjectKeys(t *testing.T) {
	for _, key := range []string{"'toString'", "fallback", "prop"} {
		t.Run(key, func(t *testing.T) {
			src := indexedFiles()
			if key == "fallback" {
				src["api.ts"] = strings.Replace(src["api.ts"], "'*'", "'toString'", 1)
			}
			if key == "prop" {
				src["app.ts"] = strings.Replace(src["app.ts"], "const idx=", "const prop='toString';const idx=", 1)
			}
			src["app.ts"] = strings.NewReplacer("Lookup<T>]", "Lookup<T>,Record<string,number>]", "indexOf('',1)", "indexOf('',row[3]["+key+"])").Replace(src["app.ts"])
			got, ds := moduleFixture(t, "check", "no", src)
			if len(ds) != 0 || got.Semantic != 1 || got.FullFallback+got.Shared != 1 {
				t.Fatalf("%+v %+v", got, ds)
			}
		})
	}
}
