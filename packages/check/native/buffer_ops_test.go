package main

import (
	"os"
	"strings"
	"testing"
)

const bufferJoin = `export function join(...parts:Uint8Array[]):Uint8Array{
 const n=parts.reduce((s,{length})=>s+length,0)
 const out=new Uint8Array(n)
 let pos=0
 for(const part of parts){
 out.set(part,pos)
 pos+=part.length
 }
 return out
}`
const bufferNums = `const MAX=2**32
function put(a:Uint8Array,x:number,i?:number){
 if(x<0||x>=MAX){throw new RangeError(` + "`limit ${MAX-1}: ${x}`" + `)}
 a.set([x>>>8,x&255],i)
}
export function pair(v:number):Uint8Array{
 const a=new Uint8Array(4)
 put(a,Math.floor(v/MAX))
 put(a,v%MAX,2)
 return a
}`
const bufferDigest = `export async function hash(name:string,data:Uint8Array):Promise<Uint8Array>{
 return new Uint8Array(await crypto.subtle.digest(name,data as Uint8Array<ArrayBuffer>))
}`
const bufferText = `export const enc:TextEncoder=new TextEncoder()
export const dec:TextDecoder=new TextDecoder('utf-8',{fatal:true})
const high=/[^a-z]/
export function bytes(s:string):Uint8Array{
 if(typeof s==='string'&&s.length>=10){
 if(high.test(s)){throw new TypeError('invalid')}
 return enc.encode(s)
 }
 const a=new Uint8Array(s.length)
 for(let i=0;i<s.length;i++){
 const code=s.charCodeAt(i)
 if(code>127){throw new TypeError('invalid')}
 a[i]=code
 }
 return a
}`
const bufferFormat = `export function format(data:Uint8Array,short=false):string{
 // @ts-ignore
 if(Uint8Array.prototype.toBase64){
 // @ts-ignore
 return data.toBase64({alphabet:short?'base64url':'base64',omitPadding:short})
 }
 const step=128
 const chunks=[]
 for(let i=0;i<data.length;i+=step){
 // @ts-ignore
 chunks.push(String.fromCharCode.apply(null,data.subarray(i,i+step)))
 }
 const s=btoa(chunks.join(''))
 return short?s.replace(/=/g,''):s
}`

func TestBufferOpsMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/buffer_ops.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			src := bufferJoin
			if a[0] == "wrong" {
				src = strings.ReplaceAll(src, "length", "missing")
			}
			if a[1] == "list" {
				src = strings.Replace(src, "set(part,", "set(parts,", 1)
			}
			if a[2] == "wrong" {
				src = strings.Replace(src, ",pos)", ",part)", 1)
			}
			if a[2] == "omit" {
				src = strings.Replace(src, ",pos)", ")", 1)
			}
			ok := a[0] == "length" && a[1] == "part" && a[2] != "wrong"
			checkIdentity(t, byteBase, src, ok, ok)
		})
	}
}
func TestBufferOps(t *testing.T) {
	for label, src := range map[string]string{"numbers": bufferNums, "digest": bufferDigest, "text": bufferText, "format": bufferFormat} {
		t.Run(label, func(t *testing.T) { checkIdentity(t, byteBase, src, true, true) })
	}
	for _, tc := range [][3]string{
		{bufferJoin, "return out", "return part"}, {bufferJoin, "pos+=part.length", "pos+=part"},
		{bufferNums, "put(a,v%MAX,2)", "put(a,v%MAX,a)"}, {bufferNums, "x>>>8", "a>>>8"},
		{bufferNums, "Math.floor", "Math.unknown"}, {bufferNums, "i?:number", "i:number"},
		{bufferDigest, "digest(name", "digest(123"}, {bufferDigest, "await ", ""},
		{bufferText, "fatal:true", "fatal:42"}, {bufferText, "high.test(s)", "high.test(1)"}, {bufferText, "a[i]=code", "a[i]=s"},
		{bufferFormat, "// @ts-ignore", ""}, {bufferFormat, "chunks.join('')", "chunks.join(1)"},
		{bufferFormat, "// @ts-ignore\n return", "// @ts-ignore\n const x=42\n return"},
	} {
		t.Run(tc[2], func(t *testing.T) { checkIdentity(t, byteBase, strings.Replace(tc[0], tc[1], tc[2], 1), false, false) })
	}
}

func TestBufferOpsBounds(t *testing.T) {
	for _, k := range []int{16, 17} {
		src := strings.Replace(bufferNums, "put(a,Math.floor(v/MAX))", strings.Repeat("if(v<1){", k+1)+"throw new RangeError('value')"+strings.Repeat("}", k+1), 1)
		checkIdentity(t, byteBase, src, true, k == 16)
	}
	for _, k := range []int{32, 33} {
		src := strings.Replace(bufferNums, "x<0||", strings.Repeat("x<0||", k), 1)
		checkIdentity(t, byteBase, src, true, k == 32)
	}
	for _, call := range []string{"put(a)", "put(a,v,1,1)", "put(a,v,1,2,3)"} {
		checkIdentity(t, byteBase, strings.Replace(bufferNums, "put(a,Math.floor(v/MAX))", call, 1), false, false)
	}
}

func TestBufferOpsImmutable(t *testing.T) {
	src := `const LIMIT=2**8
export function copy(input:Uint8Array):Uint8Array{
const out=new Uint8Array(input.length)
for(let i=0;i<input.length;LIMIT++){out[i]=input[i]}
return out
}`
	checkIdentity(t, byteBase, src, false, false)
}
