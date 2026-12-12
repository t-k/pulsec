package main

import (
	"os"
	"strings"
	"testing"
)

const iterableLib = aliasLib + "\nexport type Spread<E>=E&Iterable<E>\n"
const iterableSource = `
import * as keys from './keys'
import {Spread} from './lib'
const spread=<T extends {}>(arg:T):Spread<T>=>
 Object.assign(arg,{
 [Symbol.iterator]():Iterator<T,void,undefined>{
 let cursor=0
 const entry=Object.assign({},arg,{[keys.rest]:true})
 const items:IteratorResult<T,void>[]=[
 {value:entry,done:false},
 {done:true,value:undefined},
 ]
 return {next:()=>items[cursor++]??items.at(-1)!}
 }
 })
`

func TestFactoryIterableMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/factory_iterable.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := iterableSource
			if f[0] == "wrong" {
				src = strings.Replace(src, "value:entry", "value:42", 1)
			}
			if f[1] == "number" {
				src = strings.Replace(src, "value:undefined", "value:42", 1)
			}
			if f[2] == "optional" {
				src = strings.Replace(src, "at(-1)!", "at(-1)", 1)
			}
			valid := f[0] == "bound" && f[1] == "empty"
			checkAlias(t, aliasKeys, iterableLib, src, valid, valid)
		})
	}
}

func TestFactoryIterableErrors(t *testing.T) {
	for _, p := range [][2]string{
		{"Object.assign(arg", "Object.assign(missing"},
		{"Symbol.iterator", "Symbol.missing"},
		{"keys.rest", "keys.missing"},
		{"Iterator<T,", "Iterator<number,"},
		{"IteratorResult<T,", "IteratorResult<number,"},
		{"items.at(-1)", "items.at('bad')"},
		{"items[cursor++]", "items[unknownIndex]"},
		{"let cursor", "const cursor"},
		{"value:entry", "value:unknownEntry"},
		{"next:", "wrong:"},
		{"Spread<T>", "Spread<number>"},
		{"arg:T", "arg:unknown"},
		{"()=>items", "()=>1"},
	} {
		t.Run(p[1], func(t *testing.T) {
			src := strings.Replace(iterableSource, p[0], p[1], 1)
			if src == iterableSource {
				t.Fatal(p[0])
			}
			checkAlias(t, aliasKeys, iterableLib, src, false, false)
		})
	}
}

func TestFactoryIterableBounds(t *testing.T) {
	for _, p := range []struct {
		from, to string
		valid    bool
	}{
		{"at(-1)", "at(-2)", true},
		{"cursor++", "cursor--", true},
		{"arg:T", "arg:number", false},
		{"Object.assign({},arg", "Object.assign({},42", false},
		{"Iterator<T,void,undefined>", "Iterator<T,void,undefined,>", false},
		{"IteratorResult<T,void>", "IteratorResult<T,void,>", false},
		{"{[keys.rest]:true}", "{[keys.missing]:true}", false},
		{"keys.rest", "keys.unknown", false},
		{"import * as keys", "import type * as keys", false},
		{"let cursor=0", "let cursor='zero'", false},
		{"<T extends {}>", "<T>", false},
	} {
		t.Run(p.to, func(t *testing.T) {
			src := strings.Replace(iterableSource, p.from, p.to, 1)
			if src == iterableSource {
				t.Fatal(p.from)
			}
			checkAlias(t, aliasKeys, iterableLib, src, p.valid, false)
		})
	}
	t.Run("different element", func(t *testing.T) {
		checkAlias(t, aliasKeys, strings.Replace(iterableLib, "Iterable<E>", "Iterable<number>", 1), iterableSource, false, false)
	})
}
