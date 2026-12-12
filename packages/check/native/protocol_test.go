package main

import (
	"os"
	"strings"
	"testing"
)

const protocolLib = "export const tag=Symbol.for('tag');export type tag=typeof tag;"

func TestProtocolMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/protocol.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			imp, key := "import type * as keys from './lib';", "keys.tag"
			if f[0] == "named" {
				imp, key = "import {tag} from './lib';", "tag"
			}
			if f[2] == "escape" {
				imp += "/** example /https?:\\/\\/b/ */\n"
			}
			val := "'ok'"
			if f[1] == "wrong" {
				val = "'missing'"
			}
			src := imp + "type Kind='ok'|'other';interface Box<T,K extends Kind='ok',V=T>{[" + key + "]():[T,K,V]} export type Read<T>=Box<T," + val + ">"
			compareSymbolic(t, protocolLib, src, f[1] == "valid")
		})
	}
}
func TestProtocolCases(t *testing.T) {
	for _, tc := range []struct {
		src string
		ok  bool
	}{
		{"type K='a'|'b';export type X<T extends K='c'>=T", false},
		{"type K='a'|'b';export type X<T extends K='b'>=T", true},
		{"type X<T extends string>=T;export type Y<A extends string>=X<A|'x'>", true},
		{"type X<T extends string>=T;export type Y<A extends number>=X<A|'x'>", false},
		{"export type X<T extends string=never>={next<U extends string>(x:U):X<T|U>}", true},
		{"export type X<T extends string=never>={next<U extends number>(x:U):X<T|U>}", false},
		{"export type X<T>=Iterable<T>&{[k:PropertyKey]:unknown}", true},
		{"export type X<T>=Iterable<T>&{[k:boolean]:unknown}", false},
		{"export type X<T>={start<K extends string>():\x60\x24{K}a\x60}", true},
		{"export type X<T>={start<K extends object>():\x60\x24{K}a\x60}", false},
		{"export type X<T,K extends string=never>=T&Omit<{read<U>():X<U,K|'read'>},K>", true},
		{"export type X<T,K extends string=never>=T&Omit<{read<U>():X<U,K|'read'>},T>", false},
		{"import type * as keys from './lib';export type X<T>={[keys.missing]:T}", false},
		{"import {tag} from './lib';export type X<T>={[tag]:T;[tag]:string}", false},
	} {
		t.Run(tc.src, func(t *testing.T) { compareSymbolic(t, protocolLib, tc.src, tc.ok) })
	}
}
func TestProtocolUnion(t *testing.T) {
	lib := "export type None={kind:'none'};export type Some<K extends string>={kind:K};export type Option=None|Some<string>;"
	imp := "import type {None,Some,Option} from './lib';"
	for _, tc := range []struct {
		src string
		ok  bool
	}{
		{"interface Wrap<T extends Option=None>{value:T} export type App<K extends string>=Wrap<Some<K>>", true},
		{"interface Wrap<T extends Option=None>{value:T} export type App<K>=Wrap<K>", false},
		{"interface Wrap<T extends Option=string>{value:T} export type App<K>=Wrap<None>", false},
		{"interface Wrap<T extends Option=None>{value:T} export type App<K extends Option>=Wrap<K>", true},
		{"interface Wrap<T extends Option=None>{value:T} export type App<K extends Option>=Wrap<any>", true},
	} {
		t.Run(tc.src, func(t *testing.T) { compareSymbolic(t, lib, imp+tc.src, tc.ok) })
	}
}

func TestProtocolWrappers(t *testing.T) {
	for _, tc := range []struct {
		src string
		ok  bool
	}{
		{"interface A<T>{v:T} type Wrap<T>=A<T>;export type Value=Wrap<string>", true},
		{"interface A<T>{v:T} type Wrap<T>=A<T>;export type Value<T>=T extends Wrap<infer U>?U:never", true},
		{"interface A<T>{v:T} type Wrap<T>=A<T>;type Accept<T extends A<any>>=T;export type Value<T>=Accept<Wrap<T>>", true},
		{"interface A<T>{v:T} type Wrap<T>=T extends string?A<T>:number;type Accept<T extends A<any>>=T;export type Value<T>=Accept<Wrap<T>>", false},
		{"type Loop<T>=Loop<T>;export type Value=Loop<string>", false},
		{"type Chain<T,K extends string=never>=T&Omit<{read<U>():Chain<U,K|'read'>},K>;export type Value=Chain<string>", true},
	} {
		t.Run(tc.src, func(t *testing.T) { compareSymbolic(t, "", tc.src, tc.ok) })
	}
}
