package main

import (
	"os"
	"strings"
	"testing"
)

func TestMethodGroupMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/method-group.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			key := "step"
			if f[0] == "call" {
				key = ""
			}
			args := "x:T, f:(u:T,v:U)=>U"
			if f[1] == "tuple" {
				args = "...args:[x:T,...items:A,f:(u:T,v:U)=>U]"
			}
			next := "[...A,U]"
			if f[2] == "invalid" {
				next = "boolean"
			}
			src := "export type Chain<T,A extends readonly any[]=[]>={" + key + "():T;" + key + "<const U extends T>(" + args + "):Chain<U," + next + ">}"
			compareSymbolic(t, "", src, f[2] == "valid")
		})
	}
}
func TestMethodGroupCases(t *testing.T) {
	for _, tc := range []struct {
		src string
		ok  bool
	}{
		{"declare const k:unique symbol;type K=typeof k;export type Box<T>={read():K}", true},
		{"declare const k:unique symbol;type K=typeof bad;export type Box<T>={read():K}", false},
		{"interface Err<T>{issue:never};export type Box<T>={read():Err<T>}", true},
		{"export type Box<T>={read<U>(x:U):U;read(x:T):U}", false},
		{"export type Box<T>={read<U>(x:U):U;read:T}", false},
		{"export type Box<T>={read(x:T,x:T):T}", false},
		{"export type Box<T>={read(...xs:T):T}", false},
		{"export type Box<T>={read<U extends U>(x:U):T}", false},
		{"export type Box<T>={read<U extends readonly T[]>(x:U):U[number]}", true},
		{"export type Box<T>={read<U extends T>(x:U):U[number]}", false},
		{"export type Box<T>={read<U>(x:U):Extract<U,any[]>[number]}", true},
		{"export type Box<T>={read<U>(x:U):Extract<U,unknown>[number]}", false},
	} {
		t.Run(tc.src, func(t *testing.T) { compareSymbolic(t, "", strings.ReplaceAll(tc.src, "};export", "} export"), tc.ok) })
	}
}

func TestMethodGroupProperty(t *testing.T) {
	for _, tc := range []struct {
		src string
		ok  bool
	}{
		{"export type App<T>={next:[T] extends [never]?<U>()=>App<U>:never}", true},
		{"export type App<T>={next:App<T>}", true},
		{"export type App<T>=App<T>", false},
		{"export type App<T extends any[]>={next:()=>App<string>}", false},
		{"export type App<T>={read(x:T):T;read(x:T,y:T):T}", true},
		{"export type App<T>={read(...xs:[x:T,...rest:T]):T}", false},
		{"export type App<T>={read<U extends T>(x:U):Missing}", false},
		{"export type App<T>={read(x:T,...xs:T[],):T}", false},
		{"export type App<T>={read<>():T}", false},
	} {
		t.Run(tc.src, func(t *testing.T) { compareSymbolic(t, "", tc.src, tc.ok) })
	}
}
func TestMethodGroupSymbols(t *testing.T) {
	for _, name := range []string{"key", "missing"} {
		t.Run(name, func(t *testing.T) {
			compareSymbolic(t, "export const key=Symbol.for('tag');export type key=typeof key;", recursiveImport+"export type X<T>={read():T extends keys."+name+"?T:never}", name == "key")
		})
	}
}
