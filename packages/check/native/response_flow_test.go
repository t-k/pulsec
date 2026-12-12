package main

import (
	"os"
	"strings"
	"testing"
)

const responseLib = `
class Params<T> {
 data?:T
 find(k:string):string|undefined
 find():string[]
 find(k?:string):string|string[]|undefined{return k??[]}
}
export class Box<T> {
 get request():Params<T>{return new Params<T>()}
 get reply():Response{return new Response()}
 set reply(_value:Response|undefined){}
}
type Continue=()=>Promise<void>
export type Handler<T=string>=(b:Box<T>,go:Continue)=>Promise<void>
export const stamp=Math.round(1)
`
const responseApp = `import type {Handler} from './types'
interface Settings {name?:string; force?:boolean; indent?:number}
const pattern=/a\s/i
export const setup=(opts?:Settings):Handler=>{
 const key=opts?.name??"key"
 return async function run(box,next){
  const active=opts?.force||box.request.find(key)||box.request.find(key)===""
  await next()
  const h=box.reply.headers
  const content=h.get("type")
  if(active && content && pattern.test(content)){
   let value:unknown
   try { value=await box.reply.clone().json() }catch{return}
   await box.reply.body?.cancel()
   box.reply=new Response(JSON.stringify(value,null,opts?.indent??2),box.reply)
   h.delete(content)
  }
 }
}`

func TestResponseFlowMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/response_flow.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := strings.Replace(responseApp, "indent?:number", "indent?:"+f[1], 1)
			if f[0] == "missing" {
				src = strings.Replace(src, "content && ", "", 1)
			}
			if f[0] == "reversed" {
				src = strings.Replace(src, "content && pattern.test(content)", "pattern.test(content) && content", 1)
			}
			if f[2] == "direct" {
				src = strings.Replace(src, "body?.", "body.", 1)
			}
			ok := f[0] == "present" && f[1] == "number" && f[2] == "optional"
			checkIdentity(t, responseLib, src, ok, ok)
		})
	}
}
func TestResponseFlowEdges(t *testing.T) {
	for _, tc := range []struct {
		from, to string
		dep      bool
	}{
		{"find():string[]", "find(k:'key'):number; find():string[]", true},
		{"find(key)", "find(3)", false}, {"h.delete(content)", "h.delete(content) } h.delete(content); {", false},
		{"set reply(_value:Response|undefined){}", "", true}, {"find(k:string)", "find(k:number)", true},
		{"pattern=/a\\s/i", "pattern=/a\\s/ii", false}, {"const h=", "const unused=1;const h=", false},
		{"box.reply.clone()", "box.reply.clone(1)", false}, {"JSON.stringify", "JSON.parse", false},
		{"new Response(", "new Response(42,", false}, {"next()", "next(1)", false}, {"h.get(\"type\")", "h.get(42)", false},
		{"opts?.name", "opts.name", false}, {"h.delete(content)", "h.delete(value)", false},
	} {
		t.Run(tc.to, func(t *testing.T) {
			lib, src := responseLib, responseApp
			if tc.dep {
				lib = strings.Replace(lib, tc.from, tc.to, 1)
			} else {
				src = strings.Replace(src, tc.from, tc.to, 1)
			}
			checkIdentity(t, lib, src, false, false)
		})
	}
}

func TestResponseFlowBounds(t *testing.T) {
	for _, n := range []int{48, 49} {
		guard := strings.Repeat("active && ", n-1) + "content && pattern.test(content)"
		src := strings.Replace(responseApp, "active && content && pattern.test(content)", guard, 1)
		checkIdentity(t, responseLib, src, true, n == 48)
		opts := strings.Repeat("opts?.force||", n) + "opts?.force"
		src = strings.Replace(responseApp, "const active=opts?.force||box.request.find(key)||box.request.find(key)===\"\"", "const active="+opts, 1)
		src = strings.Replace(src, "const key=opts?.name??\"key\"", "", 1)
		checkIdentity(t, responseLib, src, true, n == 48)
	}
}
