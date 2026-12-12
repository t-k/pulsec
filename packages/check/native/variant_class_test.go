package main

import (
	"os"
	"strings"
	"testing"
)

const variantLib = `
export type API<I,O,Rest extends any[]=[]>= {item:I;result:O;rest:Rest}
export type Candidate<T>=unknown extends T?unknown:T
export const none=Symbol.for('none')
export type none=typeof none
export const key='key'
export type key=typeof key
export const test=(a:any,b:any,cb:(key:string,value:unknown)=>void):boolean=>true
export class Failed extends Error{constructor(public v:unknown){super('failed')}}
`

const variantApp = `
import {API,Candidate,test,Failed} from './lib'
import * as names from './lib'
type State<T>={ready:true;data:T}|{ready:false;data:undefined}
const empty:State<never>={ready:false,data:undefined}
export function make<const X,Y=names.none>(v:X):API<X,Y>{return new Step(v,empty) as any}
class Step<A,B>{
 constructor(private item:A,private state:State<B>){}
 choose(cond:(v:A)=>unknown,run:(x:A,y:A)=>B):Step<A,B>{
  if(this.state.ready)return this
  const ok=Boolean(cond(this.item))
  return new Step<A,B>(this.item,ok?{ready:true,data:run(this.item,this.item)}:empty)
 }
 end(fn:(v:A)=>B):B{
  if(this.state.ready)return this.state.data
  return fn(this.item)
 }
 finish(onError=fail):B{
  if(this.state.ready)return this.state.data
  return onError(this.item)
 }
 exec():B{return this.finish()}
 self(){return this}
}
function fail(v:unknown):never{throw new Failed(v)}
`
const variantRest = `
 branch(...xs:any[]):Step<A,B>{
  if(this.state.ready)return this
  const run:(s:unknown,v:A)=>B=xs[xs.length-1]
  const cases:Candidate<A>[]=[xs[0]]
  let filter:((v:A)=>unknown)|undefined=undefined
  if(xs.length===3&&typeof xs[1]==='function'){filter=xs[1]}
  else if(xs.length>2){cases.push(...xs.slice(1,xs.length-1))}
  let found=false
  let values:Record<string,unknown>={}
  const save=(k:string,v:unknown)=>{found=true;values[k]=v}
  const ok=cases.some(c=>test(c,this.item,save))&&(filter?Boolean(filter(this.item)):true)
  const selected=found?names.key in values?values[names.key]:values:this.item
  const result=ok?{ready:true as const,data:run(selected,this.item)}:empty
  return new Step(this.item,result)
 }
`

func TestVariantClassMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/variant_class.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := variantApp
			if f[0] == "missing" {
				src = strings.ReplaceAll(src, "this.state.ready", "this.state.missing")
			}
			if f[1] == "state" {
				src = strings.Replace(src, "fn(this.item)", "fn(this.state)", 1)
			}
			if f[2] == "input" {
				src = strings.Replace(src, "state:State<B>", "state:State<A>", 1)
			}
			compareSymbolic(t, variantLib, src, src == variantApp)
		})
	}
}

func TestVariantClassFailures(t *testing.T) {
	for _, p := range [][2]string{
		{"data:undefined}", "data:never}"},
		{"ready:false,data", "ready:true,data"},
		{"names.none", "names.unknown"},
		{"API<X,Y>", "API<X>"},
		{"run(this.item,this.item)", "run(this.item)"},
		{"data:run(this.item,this.item)", "data:this.item"},
		{"this.finish()", "this.end()"},
		{"return this.state.data", "return this.state"},
		{"new Failed(v)", "new Failed()"},
		{"cond(this.item)", "cond(123)"},
		{"Step<A,B>(this.item", "Step<B,A>(this.item"},
		{"new Step(v,empty)", "new Step(v)"},
	} {
		t.Run(p[1], func(t *testing.T) { compareSymbolic(t, variantLib, strings.Replace(variantApp, p[0], p[1], 1), false) })
	}
}

func TestVariantClassRest(t *testing.T) {
	src := strings.Replace(variantApp, " self()", variantRest+" self()", 1)
	t.Run("valid", func(t *testing.T) { compareSymbolic(t, variantLib, src, true) })
	for _, p := range [][2]string{
		{"test(c,this.item,save)", "test(c,this.item)"},
		{"xs.length-1", "xs.missing-1"},
		{"xs.slice", "xs.invalid"},
		{"filter(this.item)", "filter(42)"},
		{"Candidate<A>", "Candidate<A,B>"},
		{"names.key in", "names.missing in"},
		{"values[k]=v", "values[true]=v"},
		{"run(selected,this.item)", "run(selected,selected)"},
		{"true as const", "true"},
		{"found=true", "found=42"},
	} {
		t.Run(p[1], func(t *testing.T) { compareSymbolic(t, variantLib, strings.Replace(src, p[0], p[1], 1), false) })
	}
}

func TestVariantClassEdges(t *testing.T) {
	src := strings.Replace(variantApp, " self()", variantRest+" self()", 1)
	for _, p := range [][2]string{
		{"filter=xs[1]", ""},
		{"ready:true;data:T", "active:true;data:T"},
		{"ready:true;data:T", "ready:true;other:T"},
		{"State<T>", "State<T extends string>"},
		{"if(xs.length===3&&typeof xs[1]==='function'){filter=xs[1]}\n  else if(xs.length>2){cases.push(...xs.slice(1,xs.length-1))}", ""},
	} {
		t.Run(p[1], func(t *testing.T) {
			changed := strings.Replace(src, p[0], p[1], 1)
			compareSymbolic(t, variantLib, changed, false)
		})
	}
	t.Run("shadow", func(t *testing.T) {
		changed := strings.ReplaceAll(src, "<A,B>", "<A,Record>")
		changed = strings.ReplaceAll(changed, "=>B", "=>Record")
		changed = strings.ReplaceAll(changed, ":B", ":Record")
		changed = strings.ReplaceAll(changed, "State<B>", "State<Record>")
		compareSymbolic(t, variantLib, changed, false)
	})
	for _, p := range [][2]string{
		{"O,Rest extends any[]=[]", "O,Rest extends any[]"},
		{"I,O,Rest", "I,O extends string,Rest"},
		{"Candidate<T>", "Candidate<T extends number>"},
		{"key:string,value:unknown)=>void", "key:number,value:unknown)=>void"},
	} {
		t.Run(p[1], func(t *testing.T) { compareSymbolic(t, strings.Replace(variantLib, p[0], p[1], 1), src, false) })
	}
	t.Run("constrained", func(t *testing.T) {
		compareVariant(t, variantLib, strings.Replace(src, "Step<A,B>{", "Step<A,B extends string>{", 1), false)
	})
	t.Run("ignoreExtra", func(t *testing.T) {
		compareVariant(t, strings.Replace(variantLib, "value:unknown)=>void", "value:unknown,other:boolean)=>void", 1), src, false)
	})
	for _, depth := range []int{32, 33} {
		t.Run(strings.Repeat("p", depth), func(t *testing.T) {
			changed := strings.Replace(variantApp, "this.finish()", strings.Repeat("(", depth)+"this.finish()"+strings.Repeat(")", depth), 1)
			compareVariant(t, variantLib, changed, depth == 32)
		})
	}
}

func compareVariant(t *testing.T, lib, changed string, local bool) {
	t.Helper()
	t.Chdir(t.TempDir())
	writeAffected(t, "tsconfig.json", `{"compilerOptions":{"module":"ESNext","moduleResolution":"bundler","strict":true,"skipLibCheck":true,"target":"ES2022","declaration":true,"types":[]}}`)
	writeAffected(t, "lib.ts", lib+";export const stamp=Math.random()")
	writeAffected(t, "main.ts", changed)
	var got moduleStats
	out, status := runStats([]string{"check", "--json"}, &got)
	ref, code := runStats([]string{"check", "--reference", "--json"}, &moduleStats{})
	if status != 0 || code != 0 || string(out) != string(ref) || (got.Independent == 1) != local {
		t.Fatalf("%+v %s %s", got, out, ref)
	}
}
