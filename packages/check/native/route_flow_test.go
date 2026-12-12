package main

import (
	"os"
	"strings"
	"testing"
)

const routeLib = flowDep + ";export class Failure extends Error {}"
const routeApp = `import {Failure as Bad} from './types'
export const dict=()=>Object.create(null)
export const matches=(s:string):boolean=>/x/.test(s)
export const parse=(s:string):string[]|null=>{
 if(s.charCodeAt(s.length-1)!==63||!s.includes(':')){return null}
 let path=''
 const out:string[]=[]
 s.split('/').forEach(v=>{
 if(path.endsWith('*')){throw new Bad(v)}
 if(out.length===0&&path===''){out.push('/')}
 const part=v.slice(0,-1)
 path+='/'+part
 out.push(path)
 })
 return out.filter((v,i,a)=>a.indexOf(v)===i)
}`

func TestRouteFlow(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/route-flow.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			src := routeApp
			if a[0] == "three" {
				src = strings.Replace(src, "v=>{", "(v,i,a)=>{if(a.indexOf(v)===i){out.push(v)}", 1)
			}
			if a[1] == "type" {
				src = strings.Replace(src, "import {", "import type {", 1)
			}
			if a[2] == "number" {
				src = strings.Replace(src, "Bad(v)", "Bad(42)", 1)
			}
			ok := a[1] == "value" && a[2] == "string"
			checkIdentity(t, routeLib, src, ok, ok)
		})
	}
	for from, to := range map[string]string{"0,-1": "0,'a'", "out.push(path)": "out.push(1)", "indexOf(v)": "indexOf(i)", "path+=": "path-= ", "|null": "", "create(null)": "create(123)", "return out.filter": "out.push(part);return out.filter", "v=>{": "(v,i,a,x)=>{", "return null": "return false", "Bad(v)": "Bad(v,v,v)", "charCodeAt(s.length-1)": "charCodeAt(s)"} {
		t.Run(from, func(t *testing.T) { checkIdentity(t, routeLib, strings.Replace(routeApp, from, to, 1), false, false) })
	}
	t.Run("constructor", func(t *testing.T) {
		checkIdentity(t, flowDep+";export class Failure extends Error {constructor(x:number){super(String(x))}}", routeApp, false, false)
	})
}
