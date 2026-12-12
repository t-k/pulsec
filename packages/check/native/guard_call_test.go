package main

import (
	"os"
	"strings"
	"testing"
)

const guardLibrary = `export type Rule<T> = T | {test:string}
export type Resolve<T> = T
export const check = (a:any,b:any,report:(k:string,v:unknown)=>void):boolean=>true;`

const guardSource = `import {Rule,check} from './lib';
import * as NS from './lib';
type Bound<X>=X extends readonly any[] ? NS.Rule<X>:Rule<X>;
export function test<const P extends Rule<unknown>>(p:P):(v:unknown)=>v is NS.Resolve<P>;
export function test<const X,const P extends Bound<X>>(p:P,v:X):v is X & NS.Resolve<P>;
export function test<const P extends Rule<any>>(...args:[p:P,v?:any]):boolean|((v:any)=>boolean){
 if(args.length===1){const [a]=args;return (x:any):x is NS.Resolve<P>=>check(a,x,()=>{});}
 if(args.length===2){const [a,b]=args;return check(a,b,()=>{});}
 throw new Error('bad count')
}`

func TestGuardCallMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/guard-call.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := guardSource
			if f[0] == "wrong" {
				src = strings.Replace(src, "v is X", "missing is X", 1)
			}
			if f[2] == "missing" {
				v := "x"
				if f[1] == "two" {
					v = "b"
				}
				src = strings.Replace(src, "check(a,"+v+",", "check(a,", 1)
			}
			compareSymbolic(t, guardLibrary, src, src == guardSource)
		})
	}
}
func TestGuardCallEdges(t *testing.T) {
	for _, tc := range [][2]string{
		{"v is X &", "v is"}, {"NS.Resolve<P>", "NS.Resolve<P,P>"}, {"NS.Rule<X>", "NS.Gone<X>"}, {"x is NS", "bad is NS"}, {"args.length===1", "args.length===3"}, {"[a,b]", "[a,b,c]"}, {"check(a,b,", "check(a,missing,"}, {"check(a,x,", "check(a,x,42,"}, {"new Error", "new Missing"}, {"boolean|", "number|"}, {"const X,const P", "const X,const X"}, {"p:P,v?:any", "p:P,v?:Missing"}, {"p:P,v:X", "p:P,v:X,v:X"},
	} {
		t.Run(tc[1], func(t *testing.T) {
			compareSymbolic(t, guardLibrary, strings.Replace(guardSource, tc[0], tc[1], 1), false)
		})
	}
	t.Run("callee", func(t *testing.T) {
		compareSymbolic(t, strings.Replace(guardLibrary, "boolean=>true", "number=>1", 1), guardSource, false)
	})
}

func TestGuardCallScopes(t *testing.T) {
	for _, tc := range []struct {
		from, to string
		valid    bool
	}{
		{"{Rule,check}", "{Rule,type check}", false},
		{"args.length===2", "args.length===1", false},
		{"const [a,b]=args;return check(a,b,", "const [check,b]=args;return check(check,b,", false},
		{"const [a]=args", "const [a]=missing", false},
		{"(v:any)=>boolean", "(v:any)=>number", false},
		{"new Error('bad count')", "new Error(\x60got \x24{args.length}\x60)", true},
		{"new Error('bad count')", "new Error(\x60got \x24{args.size}\x60)", false},
		{"(p:P,v:X):v is X & NS.Resolve<P>", "(p:P,v:X):p is X & P", true},
		{"(p:P,v:X):v is X & NS.Resolve<P>", "(p:P,v:X):p is X", false},
		{"...args:[p:P,v?:any]", "...args:[p:P,v?:any],", false},
		{"NS.Resolve<P>", "NS.Missing<P>", false},
		{"Rule<unknown>", "Rule<number,number>", false},
		{"(x:any):x is", "(x:number):x is", false},
		{"export function test<const P extends Rule<any>>", "export function *test<const P extends Rule<any>>", false},
	} {
		t.Run(tc.to, func(t *testing.T) {
			compareSymbolic(t, guardLibrary, strings.Replace(guardSource, tc.from, tc.to, 1), tc.valid)
		})
	}
}
