package main

import (
	"os"
	"strings"
	"testing"
)

const flowDep = "export const n=Math.round(1)"
const flowLoop = `export const join=(...items:string[]):string=>{
 let text=items.filter(s=>s!=='').join('/')
 text=text.replace(/a+/g,'')
 const parts=text.split('/')
 const output=[]
 for(const item of parts){
 if(item==='..' && output.length>0 && output.at(-1)!=='..'){output.pop()}
 else if(item!=='.'){output.push(item)}
 }
 return output.join('/')||'.'
}`
const flowObject = `type Opt={name:string;root?:string;extra?:string}
export const make=(o:Opt):string|undefined=>{
 let name=o.name
 const extra=o.extra||'index'
 if(name.endsWith('/')){name=name.concat(extra)}
 else if(!name.match(/abc/)){name=name.concat('/'+extra)}
 const out=build({name,root:o.root})
 return out
}
export const build=(o:Omit<Opt,'extra'>):string|undefined=>{
 let root=o.root||''
 if(/x/.test(o.name)){return}
 root=root.replace(/a/g,'')
 let out=root?root+'/'+o.name:o.name
 if(root[0]!=='/' && out[0]==='/'){return}
 return out
}`

func TestLocalFlowMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/local-flow.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := flowLoop
			if f[0] == "split" {
				src = strings.Replace(src, "...items:string[]", "input:string", 1)
				src = strings.Replace(src, "items.filter", "input.split(',').filter", 1)
			}
			if f[1] == "no" {
				src = strings.Replace(src, ".filter(s=>s!=='')", "", 1)
			}
			if f[2] == "number" {
				src = strings.Replace(src, "push(item)", "push(1)", 1)
			}
			ok := f[2] == "string"
			checkIdentity(t, flowDep, src, ok, ok)
		})
	}
}

func TestLocalFlowCases(t *testing.T) {
	t.Run("options", func(t *testing.T) { checkIdentity(t, flowDep, flowObject, true, true) })
	for _, tc := range [][3]string{
		{flowLoop, "/a+/g", "/a+/gg"}, {flowLoop, "text.replace", "text.missing"}, {flowLoop, ".at(-1)", ".at('a')"}, {flowLoop, "let text", "const text"}, {flowLoop, ".join('/')||'.'", ".join(42)"}, {flowLoop, "s!==''", "s!==123"}, {flowLoop, "output.push(item)", "output.push(missing)"}, {flowLoop, "const parts=", "const unused=1;const parts="}, {flowLoop, "output.push(item)", "output.push(1);output.push(item)"},
		{flowObject, "o.extra||", "o.missing||"}, {flowObject, "build({name,", "build({"}, {flowObject, "root:o.root", "root:1"}, {flowObject, "root:o.root", "invalid:o.root"}, {flowObject, "let root=o.root", "let root=o.extra"}, {flowObject, "return out", "return 42"}, {flowObject, "string|undefined", "string"}, {flowObject, "root.replace", "root.unknown"}, {flowObject, "o.root||''", "o.root"}, {flowObject, "return out", "return missing"},
	} {
		t.Run(tc[2], func(t *testing.T) {
			checkIdentity(t, flowDep, strings.Replace(tc[0], tc[1], tc[2], 1), strings.Contains(tc[2], ";output.push"), false)
		})
	}
}

func TestLocalFlowSafety(t *testing.T) {
	for _, src := range []string{
		"type Opt={v:string|undefined};export const read=(o:Opt):string=>{return o.v||''};export const app=(s:string):string=>{return read({})+s}",
		"export const app=(s:string):boolean=>{return s==='x' && s==='y'}",
		"export const app=(s:string):boolean=>{const a='x';return a==='y' && s==='x'}",
		"export const app=(s:string):string=>{const a=[];const prior=a.join();a.push(s);return prior}",
		"export const app=(s:string):string=>{const a=[];if(s==='x'){a.push(s)}else{return a.join()}return s}",
		"export const app=(s:string):string=>{const a=[];for(const v of s.split('/')){a.push(v);a.push(1)}return a[0]}",
		"export const app=(s:string):string=>{if(s==='x'){if(s==='y'){return s}}return s}",
		"export const app=(s:string):string=>{let a=s;a=42;return a}",
	} {
		t.Run(src, func(t *testing.T) {
			checkIdentity(t, flowDep, src, false, false)
		})
	}
}
