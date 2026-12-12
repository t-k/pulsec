package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
	"github.com/microsoft/typescript-go/internal/parser"
	"os"
	"strings"
	"testing"
)

func checkLastDeclaration(t *testing.T, src string) bool {
	t.Helper()
	f := parser.ParseSourceFile(ast.SourceFileParseOptions{FileName: "/sample.d.ts", Path: "/sample.d.ts"}, src, core.ScriptKindTS)
	if len(f.Diagnostics()) != 0 {
		t.Fatal(f.Diagnostics())
	}
	idx := ambientIndex{}
	idx.add("", f.Statements.Nodes)
	return idx.declaration("", f.Statements.Nodes[len(f.Statements.Nodes)-1])
}

func TestHeritageMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/heritage.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			fields := strings.Fields(row)
			param := ""
			if fields[1] == "generic" {
				param = "<T>"
			}
			src := "interface A" + param + "{next():A" + param + "; n:number}"
			parent := "A"
			if fields[0] == "indirect" {
				src += " interface B" + param + " extends A" + param + "{}"
				parent = "B"
			}
			member := map[string]string{"self": "next():C" + param, "identical": "n:number", "missing": "x:string", "conflict": "n:string"}[fields[2]]
			src += " interface C" + param + " extends " + parent + param + "{" + member + "}"
			if checkLastDeclaration(t, src) != (fields[2] != "conflict") {
				t.Fatal(src)
			}
		})
	}
}
func TestHeritageBoundary(t *testing.T) {
	for _, src := range []string{
		"interface X extends Missing{}",
		"interface X extends X{}",
		"interface Y extends X{} interface X extends Y{}",
		"interface Y<T>{} interface X extends Y{}",
		"interface Y<T extends number>{} interface X extends Y<string>{}",
		"interface Y{a():number} interface X extends Y{a():string}",
		"interface Y{a:string} interface X extends Y{a?:string}",
		"interface Y<T>{a:T} interface X<T> extends Y<number>{a:T}",
		"interface Y<T>{next():Y<T>} interface X<T> extends Y<string>{next():X<number>}",
		"interface Y{[k:string]:number} interface X extends Y{s:string}",
	} {
		if checkLastDeclaration(t, src) {
			t.Error(src)
		}
	}
}
