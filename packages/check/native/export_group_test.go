package main

import (
	"os"
	"strings"
	"testing"
)

const apiNamespace = "import * as api from './lib.js'; export {api}; export const version='1';"
const apiObject = "import {x as value} from './lib.js';export {value as y}; export default {value, other:value};"
const apiTypes = "export type {Item} from './types.d.ts'; export const version='1';"

func checkExportGroup(t *testing.T, node, esm bool, src string, valid, local bool) {
	t.Helper()
	t.Chdir(t.TempDir())
	if esm {
		writeAffected(t, "package.json", `{"type":"module"}`)
	}
	opts := `"module":"esnext","moduleResolution":"bundler"`
	if node {
		opts = `"module":"NodeNext","moduleResolution":"NodeNext","verbatimModuleSyntax":true`
	}
	writeAffected(t, "tsconfig.json", `{"compilerOptions":{"strict":true,"skipLibCheck":true,"noUnusedLocals":true,"target":"es2022","types":[],`+opts+`}}`)
	writeAffected(t, "lib.ts", "export const x=Math.round(1);export type Value=number;export const enum Code {A}")
	writeAffected(t, "types.d.ts", "export interface Item {id:string}")
	writeAffected(t, "app.ts", src)
	var got, ref moduleStats
	out, status := runStats([]string{"check", "--json"}, &got)
	expected, code := runStats([]string{"check", "--reference", "--json"}, &ref)
	if string(out) != string(expected) || status != code || (code == 0) != valid || (got.Independent == 1) != local || got.Independent+got.Semantic+got.Forwarded != ref.Semantic {
		t.Fatalf("%s\n%+v %+v\n%s / %s", src, got, ref, out, expected)
	}
}

func TestExportGroupMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/export-group.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := map[string]string{"namespace": apiNamespace, "object": apiObject, "type": apiTypes}[f[1]]
			switch f[2] {
			case "missing":
				src = strings.Replace(src, "./", "./missing-", 1)
			case "wrong":
				switch f[1] {
				case "namespace":
					src = strings.Replace(src, "{api}", "{unbound}", 1)
				case "type":
					src = strings.Replace(src, "Item", "Missing", 1)
				case "object":
					src = strings.Replace(src, "x as", "Value as", 1)
				}
			}
			checkExportGroup(t, f[0] == "node", true, src, f[2] == "valid", f[2] == "valid")
		})
	}
}

func TestExportGroupEdges(t *testing.T) {
	for _, tc := range []struct {
		src              string
		node, esm, valid bool
	}{
		{apiNamespace + apiTypes[:strings.Index(apiTypes, ";")+1], true, true, true},
		{apiNamespace + apiObject + " export type {Item} from './types.d.ts';", true, true, true},
		{"import type {Value} from './lib.js'; export {Value}; export const tag=1", false, true, true},
		{apiObject + "export type * from './types.d.ts';", false, true, true},
		{apiNamespace, true, false, false},
		{strings.Replace(apiNamespace, "lib.js", "lib", 1), true, true, false},
		{strings.Replace(apiNamespace, "lib.js", "lib.ts", 1), true, true, false},
		{"export {Item} from './types.d.ts'; export const tag=1", true, true, false},
		{"export {Value} from './lib.js';export const tag=1", true, true, false},
		{"import type {Value} from './lib.js'; export {Value}; export const tag=1", true, true, false},
		{"import type {Value} from './lib.js';export default {Value}", false, true, false},
		{"import {Code} from './lib.js';export default {Code}", false, true, false},
		{"import {x} from './lib.js';export default {x?}", false, true, false},
		{"import {x} from './lib.js';export default {other!:x}", false, true, false},
		{"import {x} from './lib.js'; export default {x,x}", true, true, false},
		{"import {x} from './lib.js'; export default {x,other:missing}", false, true, false},
		{"import {x} from './lib.js'; export const tag=1", true, true, false},
		{"export const tag=1;export {x as tag} from './lib.js'", true, true, false},
		{apiNamespace + "export {api}", true, true, false},
		{apiNamespace + "// @ts-expect-error\nexport const more='a'", true, true, false},
	} {
		t.Run(tc.src, func(t *testing.T) { checkExportGroup(t, tc.node, tc.esm, tc.src, tc.valid, tc.valid) })
	}
}
