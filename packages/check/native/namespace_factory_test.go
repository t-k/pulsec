package main

import (
	"fmt"
	"os"
	"strings"
	"testing"
)

const nsAPI = `export type Props=Record<string,any>
export class Box{
 tag!: string|Function
 props!:Props
 key?:string
 extra=true
 get kind():string|Function{return this.tag}
 get value():any{return this.props.value}
}
export namespace API { export type Example=string }
export type Handler<P=Props>={(p:P):string;id?:string}`
const nsValues = `import type {Handler} from './base'
export const render:Handler<{text:string}>=p=>p.text
export const clear=()=>{}
`
const nsApp = `import type {Box,Props} from './base'
export type {API} from './base'
import * as tables from './impl'
export const build=(tag:string|Function,props:Props,key?:string):Box=>{
 if(typeof tag==='string' && tables[tag as keyof typeof tables]){
 tag=tables[tag as keyof typeof tables]
 }
 return {tag,kind:tag,props,key,value:props.value} as Box
}
export const wrap=(props:Record<string,unknown>):Box=>build('',props,undefined)`

func TestNamespaceFactory(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/namespace_factory.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			src, lib := nsApp, nsValues
			if a[0] == "wrong" {
				src = strings.Replace(src, "keyof typeof tables", "keyof typeof missing", 1)
			}
			if a[1] == "missing" {
				src = strings.Replace(src, "value:props.value", "value:missing", 1)
			}
			if a[2] == "wrong" {
				lib += "\nexport const extra=42"
			}
			checkConstruct(t, map[string]string{"app.ts": src, "base.ts": nsAPI, "impl.ts": lib}, row == "valid\tvalid\tvalid")
		})
	}
	for from, to := range map[string]string{
		"build('',props":  "build(1,props",
		"tag=tables":      "missing=tables",
		"key?:string":     "key:number",
		"as Box":          "as Missing",
		"props,undefined": "props,true",
		"tag,kind:tag":    "tag,kind:missing",
		"typeof tag":      "typeof missing",
		"props,key,value": "props,key,key,value",
	} {
		t.Run(from, func(t *testing.T) {
			checkConstruct(t, map[string]string{"base.ts": nsAPI, "impl.ts": nsValues, "app.ts": strings.Replace(nsApp, from, to, 1)}, false)
		})
	}
}

func TestNamespaceFactoryLimits(t *testing.T) {
	for _, count := range []int{128, 129} {
		var b strings.Builder
		for i := 0; i < count; i++ {
			fmt.Fprintf(&b, "export const item%d=()=>{}\n", i)
		}
		files := map[string]string{"base.ts": nsAPI, "impl.ts": b.String(), "app.ts": nsApp}
		got, errors := moduleFixture(t, "check", "no", files)
		delete(files, "app.ts")
		deps, _ := moduleFixture(t, "check", "no", files)
		if len(errors) != 0 || (got.Independent == deps.Independent+1) != (count == 128) {
			t.Fatalf("%d %+v %+v %+v", count, got, deps, errors)
		}
	}
	for _, src := range []string{
		strings.Replace(nsApp, ":Box=>", ":Box\n=>", 1),
		strings.Replace(nsApp, "key?:string", "key?:string, key?:string", 1),
		strings.Replace(nsApp, "keyof typeof tables", "keyof typeof tables<number>", 1),
	} {
		checkConstruct(t, map[string]string{"base.ts": nsAPI, "impl.ts": nsValues, "app.ts": src}, false)
	}
}

func TestNamespaceFactoryShadow(t *testing.T) {
	for _, member := range []string{"apply", "name", "length", "toString"} {
		t.Run(member, func(t *testing.T) {
			lib := strings.Replace(nsAPI, "id?:string", member+"?:boolean", 1)
			checkConstruct(t, map[string]string{"base.ts": lib, "impl.ts": nsValues, "app.ts": nsApp}, false)
		})
	}
}

func TestNamespaceFactoryExpando(t *testing.T) {
	checkConstruct(t, map[string]string{"base.ts": nsAPI, "impl.ts": nsValues + "\nclear.apply=42", "app.ts": nsApp}, false)
	checkConstruct(t, map[string]string{"base.ts": strings.Replace(nsAPI, "id?:string", "apply?:unknown", 1), "impl.ts": nsValues, "app.ts": nsApp}, false)
}
