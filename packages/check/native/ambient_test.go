package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
	"github.com/microsoft/typescript-go/internal/parser"
	"os"
	"strings"
	"testing"
)

func TestAmbientSignatures(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/ambient.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			fields := strings.Fields(row)
			t.Chdir(t.TempDir())
			writeAffected(t, "tsconfig.json", `{"compilerOptions":{"module":"esnext","strict":true,"types":[],"target":"es2022","lib":["`+fields[0]+`"]}}`)
			arg := "1"
			if fields[2] == "invalid" {
				arg = "'bad'"
			}
			writeAffected(t, "main.ts", "export const value='x'.padStart("+arg+");")
			if fields[1] != "closed" {
				decl := "interface String { custom: string }"
				if fields[1] == "global" {
					decl = "export {}; declare global {" + decl + "}"
				}
				writeAffected(t, "custom.d.ts", decl)
			}
			var stats, ref moduleStats
			got, code := runStats([]string{"check", "--json"}, &stats)
			want, rc := runStats([]string{"check", "--json", "--reference"}, &ref)
			if string(got) != string(want) || code != rc || (rc == 1) != (fields[2] == "invalid") {
				t.Fatalf("%s != %s", got, want)
			}
			if (stats.Ambient > 0) != (fields[1] == "closed") || stats.Ambient > stats.Independent || stats.Independent+stats.Semantic != ref.Semantic || ref.Ambient != 0 {
				t.Fatal(stats, ref)
			}
		})
	}
}

func TestAmbientTypes(t *testing.T) {
	for _, tc := range []struct {
		src string
		ok  bool
	}{
		{"declare var factory: Box<string>", true},
		{"declare var factory: Box", false},
		{"declare function create<T>(x:T):Box<T>", true},
		{"declare function create<T>(x:T):Box<U>", false},
		{"type Choice<T> = Box<T>|null", true},
		{"interface Factory{wrap<T extends object>(x:T):Bound<T>}", true},
		{"interface Factory{wrap<T>(x:T):Bound<T>}", false},
		{"interface Factory{wrap<T extends object>(x:T):Bound<string>}", false},
		{"interface Factory{copy<T>(x:T):{[K in keyof T]:Box<T[K]>}}", true},
		{"interface Factory{copy<T,U>(x:T,y:U):{[K in keyof U]:Box<T[K]>}}", false},
		{"interface Factory{value<T extends readonly unknown[]|[]>(x:T):T[number]}", true},
		{"interface Factory{value<T extends unknown[]|string>(x:T):T[number]}", false},
		{"interface Factory{value<T=Missing>(x:T):T}", false},
	} {
		t.Run(tc.src, func(t *testing.T) {
			f := parser.ParseSourceFile(ast.SourceFileParseOptions{FileName: "/test.d.ts", Path: "/test.d.ts"}, "interface Box<T>{value:T} interface Bound<T extends object>{x:T} "+tc.src, core.ScriptKindTS)
			if len(f.Diagnostics()) != 0 {
				t.Fatal(f.Diagnostics())
			}
			idx := ambientIndex{}
			idx.add("", f.Statements.Nodes)
			if idx.declaration("", f.Statements.Nodes[2]) != tc.ok {
				t.Fatal(tc.src)
			}
		})
	}
}

func TestAmbientPropertyKeys(t *testing.T) {
	const prelude = `interface Registry {key: Item} interface Item {p:number}
 type Known=Registry[keyof Registry];interface Container<T extends Known>{v:T}
 interface Keys {readonly tag:unique symbol; readonly invalid:symbol}
 declare var keys:Keys;`
	for _, tc := range []struct {
		src string
		ok  bool
	}{
		{"interface MapEntry {readonly [keys.tag]:string}", true},
		{"interface MapEntry {[keys.tag]():string}", true},
		{"interface MapEntry {readonly [keys.invalid]:string}", false},
		{"interface MapEntry {[keys.missing]():string}", false},
		{"interface MapEntry {readonly [other.tag]:string}", false},
		{"interface MapEntry {readonly tag:unique symbol}", true},
		{"interface MapEntry {tag:unique symbol}", false},
		{"interface MapEntry {value:Container<Item>}", true},
		{"interface MapEntry {value:Container<Keys>}", false},
	} {
		t.Run(tc.src, func(t *testing.T) {
			f := parser.ParseSourceFile(ast.SourceFileParseOptions{FileName: "/test.d.ts", Path: "/test.d.ts"}, prelude+tc.src, core.ScriptKindTS)
			if len(f.Diagnostics()) != 0 {
				t.Fatal(f.Diagnostics())
			}
			idx := ambientIndex{}
			idx.add("", f.Statements.Nodes)
			if idx.declaration("", f.Statements.Nodes[len(f.Statements.Nodes)-1]) != tc.ok {
				t.Fatal(tc.src)
			}
		})
	}
}
