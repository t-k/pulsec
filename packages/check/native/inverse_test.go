package main

import (
	"os"
	"strings"
	"testing"
)

const inverseLib = "export interface Fn {run:string};export type Call<F extends Fn,I>=[F,I];export interface Match<X,Y extends string>{x:X;y:Y}"
const inverseImports = "import type {Fn,Call,Match} from './lib';type Identity<T=unknown>=T;"

func TestInverseMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/inverse.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			guard := "X extends Fn?Call<X,"
			if f[0] == "infer" {
				guard = "X extends infer F extends Fn?Call<F,"
			}
			keys := "Extract<K,keyof T>"
			if f[1] == "exclude" {
				keys = "Exclude<keyof T,K>"
			}
			if f[2] == "invalid" {
				keys = strings.Replace(keys, "keyof T", "keyof X", 1)
			}
			compareSymbolic(t, inverseLib, inverseImports+"export type Read<T,X,K>="+guard+"{[P in "+keys+"]:T[P]}>:never", f[2] == "valid")
		})
	}
}

func TestInverseBounds(t *testing.T) {
	for _, tc := range []struct {
		src string
		ok  bool
	}{
		{"X extends Match<infer T,any>?Record<Extract<T,PropertyKey>,X>:never", true},
		{"X extends Match<infer T,any>?Record<Extract<PropertyKey,T>,X>:never", true},
		{"X extends Match<infer T,any>?Record<Exclude<T,PropertyKey>,X>:never", false},
		{"X extends Match<infer T,unknown>?T:never", false},
		{"X extends Match<infer T,infer U extends Fn>?T:never", false},
		{"X extends Fn?never:Call<X,X>", false},
		{"X extends infer F extends Fn?Call<F,X>:never", true},
		{"X extends infer F extends Missing?Call<F,X>:never", false},
		{"X extends Fn?Call<X,X>:never", true},
		{"X extends Fn?Call<unknown,X>:never", false},
	} {
		t.Run(tc.src, func(t *testing.T) { compareSymbolic(t, inverseLib, inverseImports+"export type Run<X>="+tc.src, tc.ok) })
	}
	t.Run("never", func(t *testing.T) {
		compareSymbolic(t, strings.Replace(inverseLib, "extends string", "extends never", 1), inverseImports+"export type Run<X>=X extends Match<infer T,any>?T:never", false)
	})
}

func TestInverseIdentity(t *testing.T) {
	for _, tc := range []struct {
		lib, src string
		ok       bool
	}{
		{inverseLib, strings.Replace(inverseImports, "{Fn,", "{Fn as F,", 1) + "export type Run<X>=X extends F?Call<X,X>:never", true},
		{inverseLib + ";export interface Other{other:number}", strings.Replace(inverseImports, "{Fn,", "{Other,", 1) + "export type Run<X>=X extends Other?Call<X,X>:never", false},
		{"export interface Fn{run:string};export type Call<Fn,T extends Fn>=[Fn,T]", "import type {Fn,Call} from './lib';type Identity<T=unknown>=T;export type Run<X>=X extends Fn?Call<number,X>:never", false},
		{inverseLib, inverseImports + "export type Run<X>=X extends [infer Fn]?X extends Fn?Call<X,X>:never:never", false},
	} {
		t.Run(tc.src, func(t *testing.T) { compareSymbolic(t, tc.lib, tc.src, tc.ok) })
	}
}
