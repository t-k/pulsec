package main

import (
	"os"
	"strings"
	"testing"
)

const aliasKeys = walkKeyLib + `
export type invoke=typeof invoke
export type other=typeof other
`
const aliasLib = factoryLib + `
export type Custom<I,P,N>=Rule<I,P,'operator',Options,N>
export type Rev<A,B>=A extends B?A:never
export type Precise<A,B>=A & B
`
const aliasSource = `
import * as keys from './keys'
import {other} from './keys'
import {Custom,Rev,Precise} from './lib'
export type Project<N,I=unknown,P=never>=Custom<I,P,N>
export type Api<N,I=unknown,P=never>=ReturnType<Custom<I,P,N>[invoke]>
export type infer<T>=Rev<NoInfer<T>,unknown>
export type narrow<A,B>=Precise<A,Rev<B,A>>
type Elem<T>=T extends readonly (infer E)[]?E:never
type Item<T>=T extends Set<infer V>?V:never
type Key<T>=T extends Map<infer K,any>?K:never
type Val<T>=T extends Map<any,infer V>?V:never
type Field<T>=T extends Record<infer K,any>?K:never
type Read<T>=T extends Record<any,infer V>?V:never
type Fallback<X,Y>=[X] extends [never]?Y:X
`

func checkAlias(t *testing.T, keys, lib, src string, valid, local bool) {
	t.Helper()
	compareWalkKeys(t, keys, lib, strings.Replace(factorySource, "export {invoke}", src+"\nexport {invoke}", 1)+factoryMore, valid, local)
}
func TestFactoryAliasMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/factory_alias.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := aliasSource
			if f[0] == "short" {
				src = strings.Replace(src, "Custom<I,P,N>", "Custom<I,P>", 1)
			}
			if f[1] == "other" {
				src = strings.Replace(src, "[invoke]", "[other]", 1)
			}
			if f[2] == "escaped" {
				src = strings.Replace(src, "?E:never", "?E:E", 1)
			}
			ok := f[0] == "exact" && f[1] == "same" && f[2] == "local"
			checkAlias(t, aliasKeys, aliasLib, src, ok, ok)
		})
	}
}
func TestFactoryAliasErrors(t *testing.T) {
	for _, p := range [][2]string{
		{"NoInfer<T>", "NoInfer<Missing>"},
		{"Rev<B,A>", "Rev<B>"},
		{"[never]?Y:X", "[never]?Z:X"},
		{"Set<infer V>", "Set<infer V,any>"},
		{"Record<infer K,any>", "Record<infer K>"},
		{"Map<any,infer V>?V", "Map<any,infer V>?K"},
		{"I=unknown", "I=P"},
		{"[invoke]", "[missing]"},
		{"[invoke]", "[string]"},
		{"import * as keys", "import * as invoke"},
	} {
		t.Run(p[1], func(t *testing.T) {
			checkAlias(t, aliasKeys, aliasLib, strings.Replace(aliasSource, p[0], p[1], 1), false, false)
		})
	}
	t.Run("wrong type", func(t *testing.T) {
		checkAlias(t, strings.Replace(aliasKeys, "invoke=typeof invoke", "invoke=typeof other", 1), aliasLib, aliasSource, false, false)
	})
	t.Run("wrong object", func(t *testing.T) {
		checkAlias(t, aliasKeys, strings.Replace(aliasLib, "Rule<I,P,'operator',Options,N>", "{name:I}", 1), aliasSource, false, false)
	})
	t.Run("constrained", func(t *testing.T) {
		checkAlias(t, aliasKeys, strings.Replace(aliasLib, "Rev<A,B>", "Rev<A extends number,B>", 1), aliasSource, false, false)
	})
}

func TestFactoryAliasLimits(t *testing.T) {
	for _, c := range []struct {
		src   string
		local bool
	}{
		{"type Test<A,B,C,D>=never", true},
		{"type Test<A,B,C,D,E>=never", false},
		{"type Test<T>=" + strings.Repeat("NoInfer<", 20) + "T" + strings.Repeat(">", 20), true},
		{"type Test<T>=" + strings.Repeat("NoInfer<", 21) + "T" + strings.Repeat(">", 21), false},
	} {
		t.Run(c.src, func(t *testing.T) { checkAlias(t, aliasKeys, aliasLib, c.src, true, c.local) })
	}
}
