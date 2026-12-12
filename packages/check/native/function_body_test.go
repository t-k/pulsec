package main

import (
	"os"
	"strings"
	"testing"
)

func compareFunction(t *testing.T, src, key string, valid bool) {
	t.Helper()
	t.Chdir(t.TempDir())
	writeAffected(t, "tsconfig.json", `{"compilerOptions":{"strict":true,"target":"ES2022","moduleResolution":"bundler","module":"ES2020","skipLibCheck":true,"types":[],"noUnusedLocals":true,"noUnusedParameters":true}}`)
	if key != "" {
		writeAffected(t, "keys.ts", "export const key="+key)
	}
	writeAffected(t, "main.ts", src)
	var got, ref moduleStats
	out, code := runStats([]string{"check", "--json"}, &got)
	expected, rc := runStats([]string{"check", "--json", "--reference"}, &ref)
	if string(out) != string(expected) || code != rc || (rc == 0) != valid || valid && (got.Independent == 0 || strings.HasPrefix(key, "Symbol") && got.Semantic != 0) || !valid && got.Semantic == 0 {
		t.Fatalf("%s %v %v %s %s", src, got, ref, out, expected)
	}
}
func TestFunctionBody(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/function-body.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			fields := strings.Fields(row)
			key := map[string]string{"symbol": "Symbol('s')", "string": "'tag'", "invalid": "{}"}[fields[0]]
			body := ";(fn as any)[key]=true;return fn"
			if fields[1] == "get" {
				body = "return (fn as any)[key]?visit((fn as any)[key]):fn"
			}
			result := "Function"
			if fields[2] == "wrong" {
				result = "number"
			}
			src := "import {key} from './keys';export const test=(v:Function)=>v.length>1;export const visit=(fn:Function):" + result + "=>{" + body + "}"
			compareFunction(t, src, key, fields[0] != "invalid" && fields[2] == "valid")
		})
	}
}
func TestFunctionBodyInvalid(t *testing.T) {
	for _, src := range []string{
		"import type {key} from './keys';export const f=(v:Function):Function=>{(v as any)[key]=true;return v}",
		"import {key} from './keys';export const f=(v:Function):Function=>{return v}",
		"import {key} from './keys';export const f=(v:Function):Function=>{return (v as any)[key]?f(3):v}",
		"import {key} from './keys';export const f=(key:Function):Function=>{return (key as any)[key]}",
		"import {key} from './keys';export const f=(v:Function):Function=>{(v as any)[key]=true;return 3}",
	} {
		t.Run(src, func(t *testing.T) { compareFunction(t, src, "'x'", false) })
	}
}
