package main

import (
	"os"
	"strings"
	"testing"
)

const treeLib = flowDep + ";export type Tree=string|number|Tree[]"
const treeApp = `import type {Tree as T} from './types'
export const list=(item:T):T[]=>Array.isArray(item)?item:[item]
export const tools={
 convert:(items:T[],fn:(item:T,i:number)=>T):T[]=>list(items).map(fn),
 each:(items:T[],fn:(item:T,i:number)=>void):void=>{list(items).forEach(fn)},
 count:(items:T[]):number=>list(items).length,
 first:(items:T[]):T=>{const a=list(items);if(a.length!==1){throw new Error('bad')}return a[0]},
 list
}`

func TestTreeFlow(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/tree-flow.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			lib := treeLib
			if a[0] == "flat" {
				lib = strings.Replace(lib, "|Tree[]", "", 1)
			}
			src := treeApp
			if a[2] == "string" {
				src = strings.Replace(src, "i:number", "i:string", map[string]int{"map": 1, "forEach": 2}[a[1]])
				if a[1] == "forEach" {
					src = strings.Replace(src, "i:string", "i:number", 1)
				}
			}
			ok := a[0] == "recursive" && a[2] == "number"
			checkIdentity(t, lib, src, ok, ok)
		})
	}
	for from, to := range map[string]string{"Array.isArray": "Array.missing", "return a[0]": "return a['x']", "?item": "?[false]", "[item]": "item", "map(fn)": "map(items)", "=>T):T[]": "=>void):T[]", "item:T,i": "item:string,i", "new Error('bad')": "new Error(42)", "=>list(items).length": "=>list(items)", " list\n": " missing\n", "forEach(fn)": "forEach(42)", "count:": "each:", "list(items).map": "tools.missing.map"} {
		t.Run(from, func(t *testing.T) { checkIdentity(t, treeLib, strings.Replace(treeApp, from, to, 1), false, false) })
	}
	t.Run("mixedArrays", func(t *testing.T) { checkIdentity(t, treeLib+"|boolean[]", treeApp, false, false) })
}
