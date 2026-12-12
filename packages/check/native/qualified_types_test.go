package main

import (
	"os"
	"strings"
	"testing"
)

const qualifiedLib = `
export const stamp=Math.random()
export type Child=string|number
export class Layout{}
export interface Ref<T>{value:T}
export namespace UI{export interface Style{[name:string]:unknown}}
`
const qualifiedSource = `
import type {Child,Layout,UI} from './types'
export type {Child,Layout,Ref} from './types'
export type Props<P=unknown>=P&{children?:Child|undefined}
export type Style=UI.Style
type Element<P=any,T=string|Function>=Layout&{type:T;props:P;key:string|null}
type Node=Element|string|number|boolean|null|undefined
type Component<_P={},_S={}>=unknown
export type {Element,Node,Component}
export type Event=globalThis.Event
export type MouseEvent=globalThis.MouseEvent
`

func TestQualifiedTypesMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/qualified_types.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			lib, src := qualifiedLib, qualifiedSource
			if f[0] == "private" {
				lib = strings.Replace(lib, "export interface Style", "interface Style", 1)
			}
			if f[1] == "missing" {
				src = strings.Replace(src, "globalThis.Event", "globalThis.Missing", 1)
			}
			if f[2] == "no" {
				src = strings.Replace(src, "P=any", "P", 1)
			}
			valid := f[0] == "exposed" && f[1] == "valid" && f[2] == "yes"
			checkIdentity(t, lib, src, valid, valid)
		})
	}
}
func TestQualifiedTypesErrors(t *testing.T) {
	for _, p := range [][2]string{
		{"UI.Style", "Layout.Style"},
		{"UI.Style", "UI.Unknown"},
		{"Layout,Ref", "Layout,Unknown"},
		{"string|Function", "string|Missing"},
		{"props:P", "props:Unbound"},
		{"Component<_P", "Component<P"},
		{"Node,Component", "Node,Bad"},
		{"type Node=Element", "type Node=Node"},
		{"globalThis.Event", "globalThis.Array"},
		{"UI.Style", "UI.Style<string>"},
	} {
		t.Run(p[1], func(t *testing.T) {
			checkIdentity(t, qualifiedLib, strings.Replace(qualifiedSource, p[0], p[1], 1), false, false)
		})
	}
}

func TestQualifiedTypesBinding(t *testing.T) {
	t.Run("unused import", func(t *testing.T) {
		checkIdentity(t, qualifiedLib, strings.Replace(qualifiedSource, "Layout,UI", "Layout,UI,Ref", 1), false, false)
	})
	t.Run("required member argument", func(t *testing.T) {
		checkIdentity(t, strings.Replace(qualifiedLib, "Style{", "Style<T>{value:T;", 1), qualifiedSource, false, false)
	})
	t.Run("unrelated export", func(t *testing.T) {
		checkIdentity(t, qualifiedLib, strings.Replace(qualifiedSource, "export type {Element,Node,Component}", "export type {Element,Node}; export type {Ref as Component} from './types'", 1), false, false)
	})
	t.Run("renamed export", func(t *testing.T) {
		checkIdentity(t, qualifiedLib, strings.Replace(qualifiedSource, "Node,Component", "Node,Component as PublicComponent", 1), true, true)
	})
}
