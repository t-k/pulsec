package main

import (
	"os"
	"strings"
	"testing"
)

const identityTypes = `
export type Options={name?:string}
export type Result<T>=Response | Promise<T>
export type Wrap<O extends Options,S extends string,I extends Options,R extends Result<any>>=(o:O,s:S,i:I)=>R
export const n=Math.round(1)
`
const identityAll = `import type {Options,Result,Wrap} from './types'
export const define=<O extends Options=any,S extends string=string,I extends Options={},R extends Result<any>|void=void>
(fn:Wrap<O,S,I,R extends void ? Response : R>):Wrap<O,S,I,R extends void ? Response : R>=>fn`

func checkIdentity(t *testing.T, lib, src string, valid, local bool) {
	t.Helper()
	t.Chdir(t.TempDir())
	writeAffected(t, "tsconfig.json", `{"compilerOptions":{"strict":true,"skipLibCheck":true,"noUnusedLocals":true,"noUnusedParameters":true,"module":"esnext","moduleResolution":"bundler","target":"es2022","types":[]}}`)
	writeAffected(t, "types.ts", lib)
	writeAffected(t, "app.ts", src)
	var got, ref moduleStats
	out, status := runStats([]string{"check", "--json"}, &got)
	expected, code := runStats([]string{"check", "--reference", "--json"}, &ref)
	if string(out) != string(expected) || status != code || (code == 0) != valid || (got.Independent == 1) != local || got.Independent+got.Semantic+got.Forwarded != ref.Semantic {
		t.Fatalf("%s\n%+v %+v\n%s / %s", src, got, ref, out, expected)
	}
}

func TestIdentityMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/identity.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			lib, src := identityTypes, identityAll
			def := "void=void"
			switch f[0] {
			case "primitive":
				lib += ";export type Box<T extends string>={t:T}"
				src = "import type {Box} from './types';export const define=<T extends string=string>(x:Box<T>):Box<T>=>x"
				def = "string=string"
			case "record":
				lib += ";export type Box<T extends Options>={t:T}"
				src = "import type {Box, Options as Base} from './types';export const define=<T extends Base={}>(x:Box<T>):Box<T>=>x"
				def = "Base={}"
			}
			if f[1] == "missing" {
				src = src[:strings.LastIndex(src, "=>")] + "=>missing"
			}
			if f[2] == "invalid" {
				src = strings.Replace(src, def, strings.Split(def, "=")[0]+"=number", 1)
			}
			ok := f[1] == "pass" && f[2] == "valid"
			checkIdentity(t, lib, src, ok, ok)
		})
	}
}

func TestIdentityEdges(t *testing.T) {
	for _, tc := range []struct {
		from, to string
		dep      bool
	}{
		{"S extends string=string", "S extends string", false},
		{"R extends Result<any>|void", "R extends Result<any,number>|void", false},
		{"name?:", "name:", true},
		{"Response | ", "", true},
		{"S extends string", "S extends number", true},
		{"? Response", "? Missing", false},
		{"? Response", "? number", false},
		{": R>", ": void>", false},
		{"Options={}", "Options=string", false},
		{"O extends Options", "O extends string", false},
		{"R extends Result<any>|void", "R extends Result<any>|number|void", false},
		{"Wrap<O,S,I", "Wrap<O,I,S", false},
		{"string=string", "string=number", false},
	} {
		t.Run(tc.to, func(t *testing.T) {
			lib, src := identityTypes, identityAll
			if tc.dep {
				lib = strings.Replace(lib, tc.from, tc.to, 1)
			} else {
				src = strings.ReplaceAll(src, tc.from, tc.to)
			}
			checkIdentity(t, lib, src, false, false)
		})
	}
}

func TestIdentityBranches(t *testing.T) {
	lib := strings.Replace(identityTypes, "Response |", "Request | Response |", 1)
	src := strings.Replace(identityAll, "? Response", "? Request", 1)
	checkIdentity(t, lib, src, false, false)
}

func TestIdentityInference(t *testing.T) {
	checkIdentity(t, identityTypes, identityAll[:strings.LastIndex(identityAll, ":Wrap")]+"=>fn", true, true)
}

func TestIdentityDefaults(t *testing.T) {
	checkIdentity(t, identityTypes, strings.Replace(identityAll, "string=string", "string=any", 1), true, true)
	checkIdentity(t, identityTypes, "type Response=number;"+identityAll, false, false)
}
