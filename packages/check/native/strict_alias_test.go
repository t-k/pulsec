package main

import (
	"fmt"
	"os"
	"strings"
	"testing"
)

const strictTypes = `
type Leaf=string|number|null
export type Tree=Leaf|Tree[]|{[key:string]:Tree}
export type Value<T>=T extends {unwrap():infer R}?R:T
`

func checkStrictAlias(t *testing.T, src string, valid bool) {
	t.Helper()
	checkIdentity(t, "export const value=Math.random()", src, valid, valid)
}

func TestStrictAliasMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/strict_alias.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := strictTypes
			if f[0] == "unused" {
				src += "type Unused=number\n"
			}
			if f[1] == "direct" {
				src = strings.Replace(src, "Tree[]", "Tree", 1)
			}
			if f[2] == "unused" {
				src = strings.Replace(src, "?R:T", "?T:T", 1)
			}
			checkStrictAlias(t, src, f[0] == "used" && f[1] == "array" && f[2] == "used")
		})
	}
}

func TestStrictAliasScope(t *testing.T) {
	for _, p := range []struct {
		src   string
		valid bool
	}{
		{"export type Id<T>=T", true},
		{"export type Identity<T=number|ReadonlyArray<string>>=T", true},
		{"type A=B[];type B=A[];export type Keys<T>=[A,T]", true},
		{"type A=B;type B=A;export type Keys<T>=[A,T]", false},
		{"export type Bad<T>=T extends {x():infer X}?string:T", false},
		{"export type Bad<T>=T extends {x():infer X}?number:X", false},
		{"type Names=string;export type Bad<T>=T extends {x():infer Names}?Names:T", false},
		{"export type Bad<T>=T extends {x():infer X}?X:Missing", false},
		{"export type Bad<T>=T extends {x():infer X}?X:T;type Empty=Empty[]", false},
		{"export type Bad<T>=T extends ReadonlyArray<unknown>?T['bad']:never", false},
		{"export type Bad<T>={ [K in keyof T as Missing<T[K]> extends true?never:K]:T[K] }", false},
		{"export type Bad<T>=T extends Record<object,unknown>?T:never", false},
		{"export type Bad<T>=T extends string?T:ArrayMissing<T>", false},
		{"export type Deep<T>=T extends unknown?{[P in keyof T]:Deep<T[P]>}:never", true},
		{"export type Dead<T>=string", false},
		{"export type Kept<T>=T;type Unused=Unused[]", false},
		{"export type Ref<T>=T extends {unwrap():infer R}?R:R", false},
		{"export type Self<T>=Self<T>", false},
		{"export type Rec<T>=T extends string?T:Rec<T>", true},
		{"export type Unwrap<T>=T extends Record<infer K,unknown>?K:never", true},
		{"export type Fn<T>=(...args:unknown[])=>T", true},
		{"export type Fn<T>=(...args:number)=>T", false},
		{"export type Fn<T>=(...args:unknown[])=>Missing<T>", false},
		{"export type D<T=bigint|ReadonlyArray<bigint>>=T", true},
		{"export type D<T=bigint|ReadonlyArray<Missing>>=T", false},
		{"export type R<T>=T extends ReadonlyArray<unknown>?T[number]:never", true},
		{"export type R<T>=T extends object?T[number]:never", false},
		{"export type NeverRecord<T>=T|(string & Record<never,never>)", true},
		{"export type R<T>={ [K in keyof T as K extends symbol?never:K]:T[K] }", true},
		{"export type R<T>={ [K in keyof T as K extends symbol?never:K]:T['missing'] }", false},
		{"type Filter<T>={ [K in keyof T as K extends symbol?never:K]:T[K] };export type R<T>={ [K in keyof Filter<T>]:T[K] }", true},
		{"export type R<T,U>={ [K in keyof U]:T[K] }", false},
		{"type Bad<T>=T extends symbol?true:false;export type R<T>={ [K in keyof T as Bad<T[K]> extends true?never:K]:T[K] }", true},
	} {
		t.Run(p.src, func(t *testing.T) { checkStrictAlias(t, p.src, p.valid) })
	}
}

func TestStrictAliasLimits(t *testing.T) {
	for _, count := range []int{32, 33} {
		var names []string
		for i := 0; i < count; i++ {
			names = append(names, fmt.Sprintf("T%d", i))
		}
		p := strings.Join(names, ",")
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			checkIdentity(t, "export const src=Math.random()", "export type Tuple<"+p+">=["+p+"]", true, count == 32)
		})
	}
}

func TestStrictAliasGrammar(t *testing.T) {
	for _, src := range []string{
		"export type Fn<T>=(...args:unknown[],)=>T",
		"export type Dict<T>={[key:string,]:T}",
		"export type Fn<T>=<>()=>T",
		"export type Id<T=number|ReadonlyArray<string,>>=T",
	} {
		t.Run(src, func(t *testing.T) { checkStrictAlias(t, src, false) })
	}
}
