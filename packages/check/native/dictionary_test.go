package main

import (
	"os"
	"strings"
	"testing"
)

const dictionarySource = `export interface Row {
 id:string
 labels:readonly string[]
 pair?:readonly [left:'a'|'b',right?:'c']
 nested:{n:number;flags?:boolean}
 transform?:(arg:{data?:string})=>{result:string}
 allowed:[one:KeyUsage[],two:string|undefined]
}
export function fill<R extends Row>(input:Record<string,Omit<R,'id'>>):Record<string,R>{
 const result:Record<string,R>={__proto__:null} as unknown as Record<string,R>
 for(const id in input){result[id]={...input[id],id} as R}
 return result
}`

func TestDictionary(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/dictionary.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			src := dictionarySource
			if a[1] == "inverted" {
				src = strings.Replace(src, "left:'a'|'b',right?:", "left?:'a'|'b',right:", 1)
			}
			if a[2] == "missing" {
				src = strings.Replace(src, "input[id]", "input[missing]", 1)
			}
			ok := a[0] == "esm" && a[1] == "valid" && a[2] == "key"
			checkExportGroup(t, true, a[0] == "esm", src, ok, ok)
		})
	}
	for from, to := range map[string]string{
		"KeyUsage": "Missing", "n:number": "n:Missing", "readonly string[]": "readonly string", "result:string": "result:Missing", "Row>(": "Missing>(", "Omit<R": "Omit<Missing", "result[id]": "result[true]", " as R}": "}", "return result": "return input", "unknown as": "Missing as", "for(const id in input)": "for(const id in missing)", "...input[id]": "...input[true]", "right?:'c'": "right?:Missing", "id:string": "id:string;id:string", "Record<string,R>=": "Record<string,number>=",
	} {
		t.Run(from, func(t *testing.T) {
			checkExportGroup(t, true, true, strings.Replace(dictionarySource, from, to, 1), false, false)
		})
	}
	for _, name := range []string{"out", "await"} {
		t.Run(name, func(t *testing.T) {
			src := strings.ReplaceAll(dictionarySource, "result", name)
			checkExportGroup(t, true, true, src, true, name == "out")
		})
	}
	for _, name := range []string{"fill", "other"} {
		t.Run(name, func(t *testing.T) {
			extra := dictionarySource[strings.Index(dictionarySource, "export function"):]
			src := dictionarySource + "\n" + strings.Replace(extra, "fill", name, 1)
			checkExportGroup(t, true, true, src, name != "fill", name != "fill")
		})
	}
	t.Run("renamed", func(t *testing.T) {
		src := strings.Replace(dictionarySource, "{__proto__:null} as unknown as Record<string,R>", "{}", 1)
		src = strings.Replace(src, "const id in input){result[id]={...input[id],id", "const k in input){result[k]={...input[k],id:k", 1)
		checkExportGroup(t, true, true, src, true, true)
	})
}
