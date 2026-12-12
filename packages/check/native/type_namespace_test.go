package main

import (
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/microsoft/typescript-go/internal/ast"
)

const nsLib = `
export const stamp=Math.random()
export type Names='font'|'table'
export type Open<T>=T|(string & {})
`
const nsSource = `
import type {Names,Open} from './types'
export namespace UI{
 export interface Style{[name:string]:unknown}
 type AnyProps={[name:string]:any}
 interface Common{id?:string;style?:Style;raw?:{text:string};children?:ReadonlyArray<string>}
 interface Actions{start?:(x:MouseEvent)=>void}
 export interface Props extends Common,Actions,AnyProps{title?:string|Promise<string>}
 type Prefix<X extends string>=` + "\x60\x24{X} \x60" + `|''
 type Token='small'|'large'
 type Words=` + "\x60\x24{Prefix<Token>}\x24{Token}\x60" + `
 interface Input extends Props{name?:Open<Names>;key?:Words;action?:Function}
 export interface Registry{input:Input;form:Props}
}
export interface Registry extends UI.Registry{}
`

func TestTypeNamespaceMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/type_namespace.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := nsSource
			if f[0] == "conflict" {
				src = strings.Replace(src, "start?:", "id?:", 1)
			}
			if f[1] == "missing" {
				src = strings.Replace(src, "MouseEvent", "MissingEvent", 1)
			}
			if f[2] == "number" {
				src = strings.Replace(src, "Prefix<Token>", "Prefix<number>", 1)
			}
			valid := f[0] == "separate" && f[1] == "known" && f[2] == "string"
			checkIdentity(t, nsLib, src, valid, valid)
		})
	}
}
func TestTypeNamespaceErrors(t *testing.T) {
	for _, p := range [][2]string{
		{"extends Props", "extends Input"},
		{"UI.Registry", "UI.Missing"},
		{"export interface Registry{", "interface Registry{"},
		{"type Words=", "type Extra=string; type Words="},
		{"Open<Names>", "Open<Names,Names>"},
		{"string]:any", "string]:number"},
		{"style?:Style", "style?:Missing"},
		{"style?:Style", "id?:number"},
		{"title?:string", "id?:number"},
		{"(x:MouseEvent)", "(x:MouseEvent,x:string)"},
		{"{Token}", "{Style}"},
		{"{Prefix<Token>}", "{Prefix<Missing>}"},
	} {
		t.Run(p[1], func(t *testing.T) { checkIdentity(t, nsLib, strings.Replace(nsSource, p[0], p[1], 1), false, false) })
	}
}

func TestTypeNamespaceInheritance(t *testing.T) {
	for _, pair := range [][2]string{{"id?:string", "id?:string"}, {"id?:string", "id:string"}, {"id:string", "id?:string"}} {
		t.Run(pair[0]+pair[1], func(t *testing.T) {
			src := strings.Replace(nsSource, "id?:string", pair[0], 1)
			src = strings.Replace(src, "title?:string", pair[1]+";title?:string", 1)
			ok := pair[0] != "id:string"
			checkIdentity(t, nsLib, src, ok, ok)
		})
	}
}
func TestTypeNamespaceProduct(t *testing.T) {
	for _, width := range []int{4, 5} {
		t.Run(strings.Repeat("X", width), func(t *testing.T) {
			src := strings.Replace(nsSource, "'small'|'large'", "'0'|'1'|'2'|'3'|'4'|'5'|'6'|'7'|'8'|'9'", 1)
			src = strings.Replace(src, "\x24{Prefix<Token>}\x24{Token}", strings.Repeat("\x24{Token}", width), 1)
			src = strings.Replace(src, "type Prefix<X extends string>=\x60\x24{X} \x60|''", "", 1)
			checkIdentity(t, nsLib, src, width == 4, width == 4)
		})
	}
}

func TestTypeNamespaceLimits(t *testing.T) {
	t.Run("nongeneric", func(t *testing.T) {
		checkIdentity(t, nsLib, strings.Replace(nsSource, "key?:Words", "key?:Words<number>", 1), false, false)
	})
	t.Run("boolean alias", func(t *testing.T) {
		checkIdentity(t, nsLib, strings.Replace(nsSource, "namespace UI{", "namespace UI{export type Flag=boolean;", 1), true, true)
	})
	t.Run("unused single", func(t *testing.T) {
		src := strings.Replace(nsSource, "'small'|'large'", "'small'", 1)
		src = strings.Replace(src, "\x60\x24{X} \x60", "'hello'", 1)
		checkIdentity(t, nsLib, src, false, false)
	})
	for _, n := range []int{192, 193} {
		t.Run(fmt.Sprint("declarations", n), func(t *testing.T) {
			var extra strings.Builder
			for i := 0; i < n-10; i++ {
				fmt.Fprintf(&extra, "export type Extra%d=string\n", i)
			}
			src := strings.Replace(nsSource, "namespace UI{", "namespace UI{\n"+extra.String(), 1)
			checkIdentity(t, nsLib, src, true, n == 192)
		})
	}
	for _, n := range []int{8, 9} {
		t.Run(fmt.Sprint("bases", n), func(t *testing.T) {
			var extra, names strings.Builder
			for i := 3; i < n; i++ {
				fmt.Fprintf(&extra, "interface Child%d{a%d:string}\n", i, i)
				fmt.Fprintf(&names, ",Child%d", i)
			}
			src := strings.Replace(nsSource, "export interface Props", extra.String()+"export interface Props", 1)
			src = strings.Replace(src, "Actions,AnyProps", "Actions,AnyProps"+names.String(), 1)
			checkIdentity(t, nsLib, src, true, n == 8)
		})
	}
	t.Run("width-one", func(t *testing.T) {
		src := strings.Replace(nsSource, "'small'|'large'", "'small'", 1)
		checkIdentity(t, nsLib, src, true, true)
	})
	t.Run("unused parameter", func(t *testing.T) {
		src := strings.Replace(nsSource, "\x60\x24{X} \x60", "'hello'", 1)
		checkIdentity(t, nsLib, src, false, false)
	})
	t.Run("mixed", func(t *testing.T) {
		src := strings.Replace(nsSource, "'small'|'large'", "'small'|number", 1)
		checkIdentity(t, nsLib, src, false, false)
	})
}

func TestTypeNamespaceBudgets(t *testing.T) {
	for _, limit := range []int{0, 1} {
		for _, depth := range []int{40, 41} {
			s := namespaceTypes{namespaceGraph: &namespaceGraph{budget: limit}}
			if (s.typ(&ast.Node{Kind: ast.KindStringKeyword}, depth) == 1) != (depth <= 40 && limit == 1) {
				t.Fatal(limit, depth)
			}
		}
		g := &namespaceGraph{budget: limit}
		parent := &namespaceFields{}
		if g.acceptsMember(parent, "k", nil) != (limit == 1) {
			t.Fatal(limit)
		}
		g.budget = limit + 1
		if (g.object(nil, []*namespaceFields{parent, parent}, 0) != nil) != (limit == 1) {
			t.Fatal(limit)
		}
	}
}
