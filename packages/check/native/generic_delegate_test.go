package main

import (
	"os"
	"strings"
	"testing"
)

func delegateFiles() map[string]string {
	return map[string]string{
		"api.ts": `export type Meta=Record<string,string>
 export type Result<V>=[[V,number][],string[]]|[[V,Meta][]]
 export interface Service<K>{name:string;put(a:string,b:string,v:K):void;get(a:string,b:string):Result<K>}
 export class Invalid extends Error{}`,
		"items.ts": `import type {Meta as Data} from './api'
 export class Items<W>{
  write(a:string,b:string,v:W):void{void a;void b;void v}
  read(a:string,b:string):[[W,Data][]]{throw a+b}
 }`,
		"utils.ts": `export const skip=(s:string):boolean=>!s
 export const expand=(s:string):string[]|null=>s?[s]:null`,
		"app.ts": `import type {Result,Service} from './api'
 import {Invalid} from './api'
 import {Items} from './items'
 import {skip,expand} from './utils'
 export class Adapter<T> implements Service<T>{
 name:string='ok'
 #items:Items<T>=new Items()
 put(a:string,b:string,v:T){
 if(skip(b)){throw new Invalid(b)}
 for(const item of expand(b)||[b]){this.#items.write(a,item,v)}
 }
 get(a:string,b:string):Result<T>{return this.#items.read(a,b)}
 }`,
	}
}

func TestGenericDelegateMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/generic_delegate.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := delegateFiles()
			if f[0] == "number" {
				src["items.ts"] = strings.Replace(src["items.ts"], "[[W,Data]", "[[number,Data]", 1)
			}
			if f[1] == "wrong" {
				src["app.ts"] = strings.Replace(src["app.ts"], "a,item,v", "a,item,b", 1)
			}
			if f[2] == "required" {
				src["items.ts"] = strings.Replace(src["items.ts"], "write(", "constructor(id:string){void id} write(", 1)
			}
			checkConstruct(t, src, f[0] == "generic" && f[1] == "same" && f[2] == "empty")
		})
	}
}
func TestGenericDelegateDiagnostics(t *testing.T) {
	for _, p := range [][3]string{
		{"utils", "string[]|null", "number[]|null"},
		{"utils", "skip=(s:string)", "skip=(s:number)"},
		{"items", "write(", "private write("},
		{"items", "read(", "static read("},
		{"items", "W,Data", "W,number"},
		{"api", "extends Error{}", "extends Error{constructor(s:number){super(String(s))}}"},
		{"api", "name:string", "name:number"},
		{"app", "Items<T>", "Items<number>"},
		{"app", "Service<T>", "Service<number>"},
		{"app", "return this.#items.read(a,b)", "return this.#items.read(a,42)"},
		{"app", "new Invalid(b)", "new Invalid(v)"},
		{"app", "expand(b)", "expand(v)"},
		{"app", "this.#items.write", "this.#missing.write"},
		{"app", "item of", "item:number of"},
		{"app", "put(a:string", "put(a:number"},
		{"app", "[b]", "[42]"},
		{"app", "get(a:string,b:string):Result<T>", "get(a:string,b:string):Result<number>"},
	} {
		t.Run(p[2], func(t *testing.T) {
			src := delegateFiles()
			k := p[0] + ".ts"
			if !strings.Contains(src[k], p[1]) {
				t.Fatal(p[1])
			}
			src[k] = strings.Replace(src[k], p[1], p[2], 1)
			checkConstruct(t, src, false)
		})
	}
}

func TestGenericDelegateKeys(t *testing.T) {
	src := delegateFiles()
	src["app.ts"] = strings.Replace(src["app.ts"], "item of", "item in", 1)
	checkConstruct(t, src, true)
}

func TestGenericDelegateTupleDepth(t *testing.T) {
	for _, depth := range []int{24, 25} {
		t.Run(strings.Repeat("x", depth), func(t *testing.T) {
			src := delegateFiles()
			src["api.ts"] = strings.Replace(src["api.ts"], "[[V,Meta][]]", "V"+strings.Repeat("[]", depth), 1)
			src["items.ts"] = strings.Replace(src["items.ts"], "[[W,Data][]]", "W"+strings.Repeat("[]", depth), 1)
			got, errors := moduleFixture(t, "check", "no", src)
			delete(src, "app.ts")
			deps, _ := moduleFixture(t, "check", "no", src)
			if len(errors) > 0 || (got.Independent == deps.Independent+1) != (depth == 24) {
				t.Fatal(got, deps, errors)
			}
		})
	}
}
