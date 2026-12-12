package main

import (
	"os"
	"strings"
	"testing"
)

const tableSource = `
export const read=(path:string,lookup:Record<string,string>=values):string|undefined=>{
 const suffix=/([a-z]+)$/
 const hit=path.match(suffix)
 if(!hit){return}
 const value=lookup[hit[1].toLowerCase()]
 return typeof value==='string'?value:undefined
}
export const reverse=(input:string):string|undefined=>{
 const norm=input.split(';',1)[0].trim().toLowerCase()
 for(const key in values){
 const entry=values[key]
 if(entry===input||entry.split(';',1)[0].trim()===norm){return key}
 }
}
export {values as table}
export type Value=(typeof source)[keyof typeof source]
const source={alpha:'text', 'a-b':'data'} as const
const values:Record<string,Value>=source
`

func TestStringTableMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/string_table.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := tableSource
			if f[0] == "number" {
				src = strings.Replace(src, "'data'", "1", 1)
			}
			if f[1] == "missing" {
				src = strings.Replace(src, "if(!hit){return}", "", 1)
			}
			if f[2] == "number" {
				src = strings.Replace(src, "return key", "return 42", 1)
			}
			valid := f[0] == "string" && f[1] == "narrowed" && f[2] == "key"
			checkIdentity(t, "export const src=Math.random()", src, valid, valid)
		})
	}
}
func TestStringTableErrors(t *testing.T) {
	for _, p := range [][2]string{
		{"keyof typeof source", "keyof typeof missing"},
		{"'a-b'", "alpha"},
		{"[hit[1].toLowerCase()]", "[hit]"},
		{"[hit[1].toLowerCase()]", "[hit[1].missing()]"},
		{"entry.split(';',1)", "entry.split(';','bad')"},
		{"input.split(';',1)", "input.split(1,1)"},
		{"if(!hit)", "if(hit)"},
		{"typeof value==='string'?value:undefined", "typeof value==='string'?value:42"},
		{"Record<string,string>", "Record<string,number>"},
		{"Record<string,Value>", "Record<string,Missing>"},
		{"values as table", "missing as table"},
		{"entry===input", "entry===1"},
		{"return key", "return unknownKey"},
		{"const norm", "const unused='foo';const norm"},
		{"[0].trim()", "[0].trim(1)"},
		{"const key in", "const key of"},
	} {
		t.Run(p[1], func(t *testing.T) {
			src := strings.Replace(tableSource, p[0], p[1], 1)
			if src == tableSource {
				t.Fatal(p[0])
			}
			checkIdentity(t, "export const src=Math.random()", src, false, false)
		})
	}
}
