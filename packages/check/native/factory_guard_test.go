package main

import (
	"os"
	"strings"
	"testing"
)

const factoryLib = walkLib + `
export type Guard<A,B>=Rule<A,B>
export type ExcludeGuard<A,B,E>=Rule<A,B,'operator',Options,E>
`
const factorySource = `
import {invoke} from './keys'
import {Guard,ExcludeGuard} from './lib'
export {invoke}
export function build<A,P extends (x:A)=>unknown>(f:P):Guard<A,P extends (x:any)=>x is infer N?N:never>
export function build<A,N extends A,E>(f:(x:A)=>x is N):ExcludeGuard<A,N,E>
export function build<A,P extends (x:A)=>unknown>(f:P):Guard<A,P extends (x:any)=>x is infer N?N:never>{
 return {[invoke]:()=>({apply:<V>(v:V|A)=>({ok:Boolean(f(v as A))})})}
}
function isNumber<T>(x:T|number):x is number{return typeof x==='number'}
function isString<T>(x:T|string):x is string{return typeof x==='string'}
function isBig<T>(x:T|bigint):x is bigint{return typeof x==='bigint'}
function isNone<T>(x:T|null|undefined):x is null|undefined{return x===null||x===undefined}
function isValue(x:unknown):x is {}{return x!==null&&x!==undefined}
function isAll(x:unknown):x is unknown{return true}
`
const factoryNumber = `export const below=<A,const B extends number>(n:B):ExcludeGuard<A,number,never>=>build(x=>isNumber(x)&&x<n)`
const factoryString = `export const include=<A,const B extends string>(n:B):ExcludeGuard<A,string,never>=>build(x=>isString(x)&&x.includes(n))`
const factoryMore = `
const prefix=<A,const B extends string>(n:B):Guard<A,` + "\x60\x24{B}\x24{string}\x60" + `>=>build(x=>isString(x)&&x.startsWith(n))
const regex=<A,const B extends string|RegExp>(n:B):ExcludeGuard<A,string,never>=>build(x=>isString(x)&&Boolean(x.match(n)))
const size=<const B extends number>(n:B)=>build(x=>isString(x)&&x.length>=n)
const range=<A,const B extends bigint,const C extends bigint>(a:B,b:C):ExcludeGuard<A,bigint,never>=>build(x=>isBig(x)&&a<=x&&b>=x)
const finite=<A>():ExcludeGuard<A,number,never>=>build(x=>isNumber(x)&&Number.isFinite(x))
const positive=<A>():ExcludeGuard<A,bigint,never>=>build(x=>isBig(x)&&x>0)
`

func TestFactoryGuardMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/factory_guard.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := factorySource
			if f[2] == "bad" {
				src = strings.Replace(src, "Boolean(f(v as A))", "42", 1)
			}
			extra := factoryNumber
			if f[0] == "text" {
				extra = factoryString
			}
			if f[0] != f[1] {
				if f[0] == "text" {
					extra = strings.Replace(extra, "extends string", "extends number", 1)
				} else {
					extra = strings.Replace(extra, "extends number", "extends string", 1)
				}
			}
			checkWalkFlow(t, factoryLib, src+extra, f[0] == f[1] && f[2] == "bool")
		})
	}
}
func TestFactoryGuardErrors(t *testing.T) {
	src := factorySource + factoryMore
	t.Run("positive", func(t *testing.T) { checkWalkFlow(t, factoryLib, src, true) })
	for _, p := range [][2]string{
		{"x is number", "v is number"},
		{"x is number", "x is string"},
		{"infer N?N", "infer N?Missing"},
		{"[invoke]", "[absent]"},
		{"v as A", "v as string"},
		{"apply:<V>", "wrong:<V>"},
		{"ok:Boolean", "other:Boolean"},
		{"Number.isFinite", "Number.isMissing"},
		{"x.startsWith(n)", "x.startsWith(42)"},
		{"x.match(n)", "x.match(42)"},
		{"x.length>=n", "x.missing>=n"},
		{"a<=x", "a<=false"},
		{"isBig(x)&&x>0", "isBig(x)&&x>'bad'"},
	} {
		t.Run(p[1], func(t *testing.T) { checkWalkFlow(t, factoryLib, strings.Replace(src, p[0], p[1], 1), false) })
	}
}

func TestFactoryGuardBoundary(t *testing.T) {
	for _, missing := range []string{"hits", "names", "tag", "[keys.rest]"} {
		t.Run(missing, func(t *testing.T) {
			checkWalkFlow(t, strings.Replace(factoryLib, missing+"?", missing, 1), factorySource, false)
		})
	}
	t.Run("type import", func(t *testing.T) {
		checkWalkFlow(t, factoryLib, strings.Replace(factorySource, "import {invoke}", "import type {invoke}", 1), false)
	})
	t.Run("unknown declaration", func(t *testing.T) { checkWalkFlow(t, factoryLib, factorySource+"const last:string=42", false) })
	t.Run("length", func(t *testing.T) {
		checkWalkFlow(t, factoryLib, factorySource+strings.Replace(factoryMore, "length>=n", "length===n", 1), true)
	})
	t.Run("string match", func(t *testing.T) {
		checkWalkFlow(t, factoryLib, factorySource+strings.Replace(factoryMore, "string|RegExp", "string", 1), true)
	})
	t.Run("arity", func(t *testing.T) {
		compareWalk(t, factoryLib, factorySource+strings.Replace(strings.Replace(factoryMore, "C extends bigint", "C extends bigint,const D extends bigint", 1), "a:B,b:C", "a:B,b:C,c:D", 1), true, false)
	})
}
