package main

import (
	"os"
	"strings"
	"testing"
)

func TestBoundsMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/bounds.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		f := strings.Fields(row)
		src := "type Select<O,K extends keyof O> = O[K]; "
		if f[0] != "missing" {
			src += "interface Options"
			if f[0] == "generic" {
				src += "<T>"
			}
			src += "{"
			if f[1] == "present" {
				src += "name?:string"
			}
			src += "}"
		}
		arg := f[2]
		if arg == "literal" {
			arg = "'name'"
		}
		src += " type R=Select<Options," + arg + ">"
		want := f[0] == "interface" && (f[2] == "never" || f[2] == "literal" && f[1] == "present")
		if checkLastDeclaration(t, src) != want {
			t.Error(row, src)
		}
	}
}
func TestBoundsPredicate(t *testing.T) {
	for _, tc := range []struct {
		src string
		ok  bool
	}{
		{"interface A<T>{f<S extends T>(v:T):v is S}", true},
		{"interface A<T>{f<S extends T>(v:T):w is S}", false},
		{"interface A<T>{f<S extends string>(v:T):v is S}", false},
		{"interface A{f(v:any):v is string[]}", true},
		{"interface A{f(v:number):v is string}", false},
		{"interface A{f(...v:any[]):v is string[]}", false},
		{"type BuiltinIteratorReturn=intrinsic", true},
		{"type BuiltinIteratorReturn<X>=intrinsic", false},
		{"type Uppercase<X extends string>=intrinsic", true},
		{"type Uppercase=intrinsic", false},
		{"type Invalid<X>=intrinsic", false},
		{"interface R{x:object} type Key=R[keyof R]; interface Box<T extends Key>{} type V=Box<any>", true},
		{"interface R{} type Key=R[keyof R]; interface Box<T extends Key>{} type V=Box<any>", false},
	} {
		if checkLastDeclaration(t, tc.src) != tc.ok {
			t.Error(tc.src)
		}
	}
}
