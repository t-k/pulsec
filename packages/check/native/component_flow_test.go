package main

import (
	"os"
	"strings"
	"testing"
)

const componentTypes = `export type NodeValue=string|number
export type Callback=(x:Error)=>void
export type With<P>=P&{body?:NodeValue}
export type Component<P>=(p:P)=>unknown
export const stamp=Math.round(1)`
const componentRuntime = `export const key=Symbol('ready')
export const wrap=(props:Record<string,unknown>):object=>props
type Props=Record<string,any>
export const render=(tag:string|Function,props:Props,key?:string):object=>props`
const componentApp = `import type {Component,With,NodeValue,Callback} from './api'
import {key,wrap,render} from './runtime'
export const Catch:Component<With<{fail?:NodeValue;alert?:Callback;view?:Callback}>>=(({body,fail,alert,view}:any)=>{
 const node=wrap({body})
 ;(node as any)[key]=(e:any)=>{
 if(e instanceof Promise){throw e}
 alert?.(e)
 return view?.(e)||fail
 }
 return node
}) as any
export const Wait:Component<With<{fail:any}>>=(({body,fail}:any)=>{
 const node=wrap({body})
 ;(node as any)[key]=(e:any,resume:()=>void)=>{
 if(!(e instanceof Promise)){throw e}
 e.finally(resume)
 return fail||render(wrap,{body:fail})
 }
 return node
}) as any`

func TestComponentFlow(t *testing.T) {
	files := map[string]string{"api.ts": "export type * from './types'", "types.ts": componentTypes, "runtime.ts": componentRuntime}
	base, _ := moduleFixture(t, "check", "no", files)
	check := func(t *testing.T, src string, valid bool) {
		t.Helper()
		files["app.ts"] = src
		got, ds := moduleFixture(t, "check", "no", files)
		if (len(ds) == 0) != valid || (got.Independent > base.Independent) != valid {
			t.Fatalf("base %+v got %+v %+v", base, got, ds)
		}
	}
	data, err := os.ReadFile("../../../verification/pict/component_flow.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			src := componentApp
			if a[0] == "wrong" {
				src = strings.Replace(src, "fail?:NodeValue", "fail?:NodeValue<number>", 1)
			}
			if a[1] == "missing" {
				src = strings.Replace(src, "[key]", "[missing]", 1)
			}
			if a[2] == "wrong" {
				src = strings.Replace(src, "e.finally(resume)", "e.finally(42)", 1)
			}
			check(t, src, row == "valid\tvalid\tvalid")
		})
	}
	for old, repl := range map[string]string{"wrap({body})": "wrap(1)", "return node": "return absent", "throw e": "throw unknownName", "return view": "return viewer", "alert?.(e)": "alert?.(absent)", "resume:()=>void": "resume:number", "render(wrap,": "render(1,", "render(wrap,{body:fail})": "render(wrap,null)", "e.finally": "e.missing", "instanceof Promise": "instanceof NoSuchType", "With<{fail:any}>": "With<unknown,number>", "const node": "const node:number"} {
		t.Run(old, func(t *testing.T) { check(t, strings.Replace(componentApp, old, repl, 1), false) })
	}
}

func TestComponentFlowDepth(t *testing.T) {
	for _, depth := range []int{3, 4} {
		nested := strings.Repeat("With<", depth) + "NodeValue" + strings.Repeat(">", depth)
		src := strings.Replace(componentApp, "fail?:NodeValue", "fail?:"+nested, 1)
		files := map[string]string{"api.ts": "export type * from './types'", "types.ts": componentTypes, "runtime.ts": componentRuntime, "app.ts": src}
		got, ds := moduleFixture(t, "check", "no", files)
		if len(ds) != 0 || (got.Independent == 1) != (depth == 3) {
			t.Fatalf("%+v %+v", got, ds)
		}
	}
}
func TestComponentFlowStar(t *testing.T) {
	for _, api := range []string{"export type * from './types'; export type Component<T>=never", "export type * from './other'"} {
		files := map[string]string{"api.ts": api, "other.ts": "export type * from './api'", "types.ts": componentTypes, "runtime.ts": componentRuntime, "app.ts": componentApp}
		got, ds := moduleFixture(t, "check", "no", files)
		if len(ds) == 0 || got.Semantic == 0 || !strings.HasSuffix(ds[0].FileName, "app.ts") {
			t.Fatalf("%+v %+v", got, ds)
		}
	}
}
