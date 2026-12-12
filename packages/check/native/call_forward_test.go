package main

import (
	"os"
	"strings"
	"testing"
)

const forwardTypes = `
export const stamp=Math.random()
export const mime='text/plain'
interface Setter {
 (name:'kind',v?:'raw'):void
 (name:string,v?:string,opts?:{a:boolean}):void
}
export class Channel {private marker=1;read(){return this.marker}}
export class Context<J=unknown>{
 get header():Setter{return ()=>{}}
 data?:J
}
`
const forwardApi = `import type {Context,Channel} from './types'
export const stamp=Math.random()
export const send=(ctx:Context,cb:(s:Channel)=>Promise<void>,onError?:(err:Error,s:Channel)=>void|Promise<void>):Response=>{
 void cb;void ctx;void onError
 return new Response()
}`
const forwardBarrel = `export {send as transmit} from './api'
export const stamp=Math.random()`
const forwardSource = `import type {Context as C} from './types'
import {mime} from './types'
import type {Channel} from './types'
import {transmit} from './'
export const text=(c:C,run:(channel:Channel)=>Promise<void>,error?:(e:Error,s:Channel)=>void|Promise<void>):Response=>{
 c.header('kind',mime)
 c.header('other','text')
 return transmit(c,run,error)
}`

func checkForward(t *testing.T, types, api, barrel, src string, ok, local bool) {
	t.Helper()
	t.Chdir(t.TempDir())
	writeAffected(t, "tsconfig.json", `{"compilerOptions":{"strict":true,"skipLibCheck":true,"noUnusedLocals":true,"noUnusedParameters":true,"module":"esnext","moduleResolution":"bundler","target":"es2022","types":[]}}`)
	writeAffected(t, "types.ts", types)
	writeAffected(t, "api.ts", api)
	writeAffected(t, "index.ts", barrel)
	writeAffected(t, "app.ts", src)
	var got, ref moduleStats
	out, status := runStats([]string{"check", "--json"}, &got)
	expected, code := runStats([]string{"check", "--reference", "--json"}, &ref)
	if string(out) != string(expected) || status != code || (code == 0) != ok || (got.Independent == 1) != local || got.Independent+got.Semantic+got.Forwarded != ref.Semantic {
		t.Fatalf("%+v %+v %s / %s", got, ref, out, expected)
	}
}
func TestCallForwardMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/call_forward.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src, barrel := forwardSource, forwardBarrel
			if f[0] == "type" {
				barrel = strings.Replace(barrel, "export {", "export type {", 1)
			}
			if f[1] == "number" {
				src = strings.Replace(src, "'text'", "42", 1)
			}
			if f[2] == "wrong" {
				src = strings.Replace(src, "channel:Channel", "channel:number", 1)
			}
			valid := f[0] == "value" && f[1] == "text" && f[2] == "same"
			checkForward(t, forwardTypes, forwardApi, barrel, src, valid, valid)
		})
	}
}
func TestCallForwardErrors(t *testing.T) {
	for _, p := range [][3]string{
		{"types", "get header", "private get header"},
		{"types", "v?:string", "v?:number"},
		{"types", "mime='text/plain'", "mime=1"},
		{"types", "Context<J=unknown>", "Context<J>"},
		{"api", "onError?:", "onError:"},
		{"api", "Promise<void>,onError", "Promise<string>,onError"},
		{"src", "c,run,error", "c,error,run"},
		{"src", "c.header", "c.missing"},
		{"src", "'kind',mime", "'kind',missing"},
		{"src", "(e:Error", "(e:TypeMissing"},
		{"src", "Response=>", "string=>"},
		{"src", "import {transmit}", "import type {transmit}"},
	} {
		t.Run(p[2], func(t *testing.T) {
			replace := func(k, s string) string {
				if p[0] == k {
					return strings.Replace(s, p[1], p[2], 1)
				}
				return s
			}
			checkForward(t, replace("types", forwardTypes), replace("api", forwardApi), forwardBarrel, replace("src", forwardSource), false, false)
		})
	}
}

func TestCallForwardIdentity(t *testing.T) {
	t.Run("different declaration", func(t *testing.T) {
		api := strings.Replace(forwardApi, "import type {Context,Channel}", "import type {Context}", 1)
		api += "\nclass Channel{private marker=2;read(){return this.marker}}"
		checkForward(t, forwardTypes, api, forwardBarrel, forwardSource, false, false)
	})
	t.Run("required trailing argument", func(t *testing.T) {
		types := strings.Replace(forwardTypes, "v?:string,opts?:", "v:string,opts:", 1)
		checkForward(t, types, forwardApi, forwardBarrel, forwardSource, false, false)
	})
	t.Run("shadow", func(t *testing.T) {
		src := strings.ReplaceAll(forwardSource, "run", "transmit")
		checkForward(t, forwardTypes, forwardApi, forwardBarrel, src, false, false)
	})
	for _, depth := range []int{10, 11} {
		ty := strings.Repeat("Promise<", depth) + "void" + strings.Repeat(">", depth)
		t.Run(ty, func(t *testing.T) {
			replace := func(s string) string { return strings.Replace(s, "Promise<void>", ty, 1) }
			checkForward(t, forwardTypes, replace(forwardApi), forwardBarrel, replace(forwardSource), true, depth == 10)
		})
	}
}
