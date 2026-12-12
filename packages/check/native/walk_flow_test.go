package main

import (
	"os"
	"strings"
	"testing"
)

const walkKeyLib = `export const invoke=Symbol.for('invoke')
export const rest=Symbol.for('rest')
export const other=Symbol.for('other')
export const stamp=Math.random()`
const walkLib = `import {invoke} from './keys'
import type * as keys from './keys'
export type Tag='operator'|'maybe'
export type Options={name:string}
export type Answer={ok:boolean;hits?:Record<string,any>}
export type Api<A,B,K extends Tag,S extends Options,Z>={
 apply:<I>(value:I|A)=>Answer
 names?:()=>string[]
 tag?:K
}
export interface Rule<A,B,K extends Tag='operator',S extends Options=Options,Z=B>{
 [invoke]():Api<A,B,K,S,Z>
 [keys.rest]?:boolean
}
export type Loose=Rule<any,any,any,any,any>
export const stamp=Math.random()`
const walkSource = `import * as sym from './keys'
import {Rule,Tag,Options,Loose} from './lib'
export const object=(x:unknown):x is Object=>Boolean(x&&typeof x==='object')
export const rule=(x:unknown):x is Rule<unknown,unknown,Tag,Options>=>{
 const r=x as Rule<unknown,unknown,Tag,Options>
 return r&&!!r[sym.invoke]
}
const maybe=(x:unknown):x is Rule<unknown,unknown,'maybe',Options>=>{return rule(x)&&x[sym.invoke]().tag==='maybe'}
export const check=(p:any,v:any,emit:(key:string,value:unknown)=>void):boolean=>{
 if(rule(p)){
 const api=p[sym.invoke]()
 const {ok,hits}=api.apply(v)
 if(ok&&hits){Object.keys(hits).forEach(k=>emit(k,hits[k]))}
 return ok
 }
 if(object(p)){
 if(!object(v))return false
 if(Array.isArray(p)){
 if(!Array.isArray(v))return false
 let first=[]
 let middle:Loose[]=[]
 for(const i of p.keys()){
 const item=p[i]
 if(rule(item)&&item[sym.rest]){middle.push(item)}else{first.push(item)}
 }
 if(middle.length){
 if(middle.length>1){throw new Error('bad')}
 if(v.length<first.length+middle.length){return false}
 const head=v.slice(0,first.length)
 const tail=first.length===0?[]:v.slice(-first.length)
 const span=v.slice(first.length,first.length===0?Infinity:-first.length)
 return first.every((part,i)=>check(part,head[i],emit))&&(middle.length===0?true:check(middle[0],span,emit))
 }
 return p.length===v.length?p.every((part,i)=>check(part,v[i],emit)):false
 }
 return Reflect.ownKeys(p).every((k):boolean=>{
 const sub=p[k]
 return (k in v||maybe(sub))&&check(sub,v[k],emit)
 })
 }
 return Object.is(v,p)
}
export const names=(p:any):string[]=>{
 if(object(p)){
 if(rule(p)){return p[sym.invoke]().names?.()??[]}
 if(Array.isArray(p))return collect(p,names)
 return collect(Reflect.ownKeys(p),k=>names(p[k]))
 }
 return []
}
export const collect=<A,B>(xs:readonly A[],f:(x:A)=>readonly B[]):B[]=>xs.reduce<B[]>((acc,x)=>acc.concat(f(x)),[])
`

func checkWalkFlow(t *testing.T, lib, src string, valid bool) {
	t.Helper()
	compareWalk(t, lib, src, valid, valid)
}

func compareWalk(t *testing.T, lib, src string, valid, local bool) {
	t.Helper()
	compareWalkKeys(t, walkKeyLib, lib, src, valid, local)
}

func compareWalkKeys(t *testing.T, keys, lib, src string, valid, local bool) {
	t.Helper()
	t.Chdir(t.TempDir())
	writeAffected(t, "tsconfig.json", `{"compilerOptions":{"module":"ESNext","moduleResolution":"bundler","strict":true,"skipLibCheck":true,"target":"ESNext","declaration":true,"types":[]}}`)
	writeAffected(t, "keys.ts", keys)
	writeAffected(t, "lib.ts", lib)
	writeAffected(t, "main.ts", src)
	var got, ref moduleStats
	out, status := runStats([]string{"check", "--json"}, &got)
	expected, code := runStats([]string{"check", "--reference", "--json"}, &ref)
	if string(out) != string(expected) || status != code || (code == 0) != valid || (got.Independent == 1) != local || got.Independent+got.Semantic != ref.Semantic {
		t.Fatalf("%+v %+v %s / %s", got, ref, out, expected)
	}
}

func TestWalkFlowMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/walk_flow.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src, lib := walkSource, walkLib
			if f[0] == "wrong" {
				src = strings.Replace(src, "x is Rule", "y is Rule", 1)
			}
			if f[1] == "flag" {
				src = strings.Replace(src, "const api=p[sym.invoke]", "const api=p[sym.rest]", 1)
			}
			if f[2] == "number" {
				lib = strings.Replace(lib, "ok:boolean", "ok:number", 1)
			}
			checkWalkFlow(t, lib, src, src == walkSource && lib == walkLib)
		})
	}
}

func TestWalkFlowErrors(t *testing.T) {
	for _, p := range [][2]string{
		{"'maybe',Options", "'other',Options"},
		{"r[sym.invoke]", "r[sym.other]"},
		{"api.apply(v)", "api.apply()"},
		{"if(ok&&hits)", "if(ok)"},
		{"emit(k,hits[k])", "emit(true,hits[k])"},
		{"item[sym.rest]", "item[sym.other]"},
		{"middle.push(item)", "middle.push(1)"},
		{"first.push(item)", "first.missing(item)"},
		{"first.push(item)", ""},
		{"v.slice(0,first.length)", "v.slice(0,first.length,0)"},
		{"p.keys()", "p.missing()"},
		{"v.slice(0", "v.slice('x'"},
		{"check(part,head[i],emit)", "check(part,head[i])"},
		{"middle.length>1", "middle.length>'x'"},
		{"names?.()", "names()"},
		{"acc.concat(f(x))", "acc.concat(x)"},
		{"Reflect.ownKeys(p)", "Reflect.missing(p)"},
		{"k=>names(p[k])", "k=>names(p[true])"},
		{"if(rule(p))", "if(missing(p))"},
	} {
		t.Run(p[1], func(t *testing.T) { checkWalkFlow(t, walkLib, strings.Replace(walkSource, p[0], p[1], 1), false) })
	}
}

func TestWalkFlowProtocolChanges(t *testing.T) {
	for _, p := range [][2]string{
		{"[invoke]()", "[invoke](x:number)"},
		{"hits?:Record<string,any>", "hits?:number"},
		{"names?:()=>string[]", "names?:()=>number[]"},
		{"'operator'|'maybe'", "'operator'|'missing'"},
		{"apply:<I>", "other:<I>"},
	} {
		t.Run(p[1], func(t *testing.T) {
			lib := strings.Replace(walkLib, p[0], p[1], 1)
			checkWalkFlow(t, lib, walkSource, false)
		})
	}
}

func TestWalkFlowDepth(t *testing.T) {
	for _, depth := range []int{40, 41} {
		nested := strings.Repeat("{", depth) + strings.Repeat("}", depth)
		literal := strings.Repeat("(", depth-2) + "true" + strings.Repeat(")", depth-2)
		for k, body := range map[string]string{"block": nested + "return true", "expr": "return " + literal} {
			t.Run(k+strings.Repeat("d", depth), func(t *testing.T) {
				src := walkSource + "\nexport const extra=(x:unknown):x is Object=>{" + body + "}"
				compareWalk(t, walkLib, src, true, depth == 40)
			})
		}
	}
}

func TestWalkFlowKinds(t *testing.T) {
	for k := walkBad; k <= walkPending; k++ {
		want := k == walkStrings || k == walkList || k == walkKeys || k == walkRuleList
		if walkArrayKind(k) != want {
			t.Fatalf("array kind %d", k)
		}
	}
}
