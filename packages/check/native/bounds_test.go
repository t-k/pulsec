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
func TestBoundsConditional(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/conditional-bound.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		fields := strings.Fields(row)
		yes, no := "T[P]", "T[P]"
		if fields[2] == "yes" {
			no = "never"
		}
		if fields[2] == "no" {
			yes = "never"
		}
		src := "type Result<T,U,P,Q>=" + fields[0] + " extends keyof " + fields[1] + "?" + yes + ":" + no
		if checkLastDeclaration(t, src) != (fields[0] == "P" && fields[1] == "T" && fields[2] == "yes") {
			t.Error(src)
		}
	}
}
func TestBoundsRecursive(t *testing.T) {
	valid := "interface List<T>{} type F<A,D extends number=1>={done:A;next:A extends List<infer I>?F<I,[-1,0,1][D]>:A}[D extends -1?'done':'next']"
	if !checkLastDeclaration(t, valid) {
		t.Error(valid)
	}
	for _, change := range [][2]string{{":A}", ":I}"}, {"'next'", "'absent'"}, {"[-1,0,1]", "[0,'x']"}, {"[D]", "[A]"}, {"List<infer I>", "Missing<infer I>"}, {"number=1", "number='a'"}, {"infer I", "infer A"}} {
		src := strings.Replace(valid, change[0], change[1], 1)
		if checkLastDeclaration(t, src) {
			t.Error(src)
		}
	}
}
func TestBoundsDefault(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/ambient-default.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		f := strings.Fields(row)
		arg := "A"
		if f[2] == "unknown" {
			arg = "Missing"
		}
		head := "(x:" + arg + ")=>"
		if f[0] == "constructor" {
			head = "abstract new " + head
		}
		ret := "string"
		if f[1] == "different" {
			ret = "number"
		}
		src := "interface Box<A,T extends " + head + "string=" + head + ret + ">{value:T}"
		if checkLastDeclaration(t, src) != (f[1] == "same" && f[2] == "known") {
			t.Error(src)
		}
	}
	for _, tc := range []struct {
		src string
		ok  bool
	}{
		{"type R<K extends keyof any> = K; type Key=string|symbol|number;type X=R<Key>", true},
		{"type R<K extends keyof any> = K; type Key=string|object;type X=R<Key>", false},
		{"type X=typeof globalThis extends {v:string}?string:never", true},
		{"type X=typeof missing extends {v:string}?string:never", false},
		{"type X=typeof globalThis extends {v:Missing}?string:never", false},
	} {
		if checkLastDeclaration(t, tc.src) != tc.ok {
			t.Error(tc.src)
		}
	}
}
