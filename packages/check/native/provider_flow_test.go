package main

import (
	"os"
	"strings"
	"testing"
)

const providerTypes = `export type Leaf=string|number
export type Func<P>={(p:P):unknown}
export type Children<P>=P&{children?:Leaf}
export const mark=Symbol('error')
export const tag=(fn:Function):Function=>fn
export const stamp=Math.round(1)`
const providerContext = `import type {Func,Children} from './public'
export interface Store<T> extends Func<Children<{value:T}>>{
 items:T[]
 Self:Func<Children<{value:T}>>
}
export const stores:Store<unknown>[]=[]
export const stamp=Math.floor(1)`
const providerApp = `import type {Leaf} from './base'
import {mark,tag} from './base'
import type {Store} from './context'
import {stores} from './context'
export const provider=<A>(stack:A[]):Function=>({value,children}:{value:A;children:Leaf[]})=>{
 if(!children){return undefined}
 const attrs:{children:any}={children:[{tag:tag(()=>{stack.push(value)}),props:{}}]}
 if(Array.isArray(children)){attrs.children.push(...children.flat())}
 else{attrs.children.push(children)}
 attrs.children.push({tag:tag(()=>{stack.pop()}),props:{}})
 const node={tag:'',attrs,type:''}
 ;(node as any)[mark]=(reason:unknown)=>{stack.pop();throw reason}
 return node
}
export const create=<T>(initial:T):Store<T>=>{
 const items=[initial]
 const result:Store<T>=provider(items) as Store<T>
 result.items=items
 result.Self=result
 stores.push(result as Store<unknown>)
 return result
}`

func TestProviderFlow(t *testing.T) {
	rows, err := os.ReadFile("../../../verification/pict/provider_flow.tsv")
	if err != nil {
		t.Fatal(err)
	}
	check := func(t *testing.T, src, ctx string, ok bool) {
		t.Helper()
		files := map[string]string{"base.ts": providerTypes, "public.ts": "export type * from './base'", "context.ts": ctx, "app.ts": src}
		got, ds := moduleFixture(t, "check", "no", files)
		if (len(ds) == 0) != ok || (got.Independent == 1) != ok {
			t.Fatalf("%+v %+v", got, ds)
		}
	}
	for _, row := range strings.Split(strings.TrimSpace(string(rows)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			src := providerApp
			if a[0] == "wrong" {
				src = strings.Replace(src, "stack.push(value)", "stack.push(1)", 1)
			}
			if a[1] == "missing" {
				src = strings.Replace(src, "result.Self", "result.other", 1)
			}
			if a[2] == "wrong" {
				src = strings.Replace(src, "stack.pop()", "stack.pop(true)", 1)
			}
			check(t, src, providerContext, row == "valid\tvalid\tvalid")
		})
	}
	for old, repl := range map[string]string{"children.flat()": "children.missing()", "[mark]": "[other]", "throw reason": "throw missing", "items=items": "items=initial", "Self=result": "Self=items", "stores.push": "stores.missing", "return node": "return other", "return result": "return items", "tag(()=>{stack.pop()})": "tag(42)", "provider(items)": "provider(1)", "items=[initial]": "items=[42]", "Store<unknown>": "Store<Absent>"} {
		t.Run(old, func(t *testing.T) { check(t, strings.Replace(providerApp, old, repl, 1), providerContext, false) })
	}
	for old, repl := range map[string]string{"items:T[]": "readonly items:T[]", "Self:Func": "readonly Self:Func", " items:T[]": " items:number[]", "stores:Store<unknown>[]": "stores:string[]"} {
		t.Run(old, func(t *testing.T) { check(t, providerApp, strings.Replace(providerContext, old, repl, 1), false) })
	}
}

func TestProviderFlowScopes(t *testing.T) {
	files := map[string]string{"base.ts": providerTypes, "public.ts": "export type * from './base'", "context.ts": providerContext}
	files["app.ts"] = strings.ReplaceAll(strings.ReplaceAll(strings.ReplaceAll(providerApp, "stack", "items"), "<A>", "<T>"), ":A", ":T")
	got, ds := moduleFixture(t, "check", "no", files)
	if got.Independent != 1 || len(ds) != 0 {
		t.Fatalf("%+v %+v", got, ds)
	}
}

func TestProviderFlowAssertionAndImports(t *testing.T) {
	for _, tc := range []struct {
		name, src, ctx, base string
	}{
		{"own method conflict", strings.Replace(providerApp, "result.items=items", "result.length=items", 1), strings.Replace(providerContext, " items:T[]", " length:T[]", 1), providerTypes},
		{"inherited method conflict", providerApp, providerContext, strings.Replace(providerTypes, "(p:P):unknown", "(p:P):unknown;length:'bad'", 1)},
		{"type-only leaf", strings.Replace(providerApp, "import type {Leaf}", "import {Leaf}", 1), providerContext, providerTypes},
		{"type-only store", strings.Replace(providerApp, "import type {Store}", "import {Store}", 1), providerContext, providerTypes},
	} {
		t.Run(tc.name, func(t *testing.T) {
			files := map[string]string{"base.ts": tc.base, "public.ts": "export type * from './base'", "context.ts": tc.ctx, "app.ts": tc.src}
			typeOnly := strings.HasPrefix(tc.name, "type-only")
			if got, ds := moduleFixture(t, "check", "no", files); got.Independent != 0 || (len(ds) == 0) != typeOnly {
				t.Fatalf("%+v %+v", got, ds)
			}
			if typeOnly {
				if _, ds := moduleFixture(t, "check", "no", files, `"verbatimModuleSyntax":true`); len(ds) == 0 {
					t.Fatal("missing diagnostic for a type-only import")
				}
			}
		})
	}
}

func TestProviderFlowTypeDepth(t *testing.T) {
	for _, depth := range []int{6, 7} {
		ctx := strings.ReplaceAll(providerContext, "Children<{value:T}>", strings.Repeat("Children<", depth-1)+"{value:T}"+strings.Repeat(">", depth-1))
		files := map[string]string{"base.ts": providerTypes, "public.ts": "export type * from './base'", "context.ts": ctx, "app.ts": providerApp}
		got, ds := moduleFixture(t, "check", "no", files)
		if len(ds) != 0 || (got.Independent == 1) != (depth == 6) {
			t.Fatalf("depth %d: %+v %+v", depth, got, ds)
		}
	}
}
