package main

import (
	"strings"
	"testing"
)

func TestShapeParseMatrix(t *testing.T) {
	for _, decl := range []string{"export const x: number = 1;", "export type A = boolean;", "export function f(x:string){ return x; }"} {
		for _, sep := range []string{" ", "\n", "\r\n"} {
			for _, tail := range []string{"", "*", "!"} {
				src := decl
				if tail == "*" {
					src = src[:len(src)-1]
				} else {
					src += tail
				}
				got, ok := parseShapes("type B = number;" + sep + src)
				if ok != (tail == "") || (ok && len(got) != 2) || (!ok && got != nil) {
					t.Errorf("%q -> %v", src, ok)
				}
			}
		}
	}
}

func TestShapeParseStructure(t *testing.T) {
	src := `type C<T> = T extends string ? number : boolean;
 export type D = string | number & boolean[];
 export function f<T>(x:T):T {return x;}
 export function g(x:string|number){return typeof x === "string" ? x : true;}
 export const x:{value:C<string>;}[] = [{value:f(1)}];
 export const y=x[0].value;`
	nodes, ok := parseShapes(src)
	if !ok {
		t.Fatal("parse failed")
	}
	var describe func(*shapeNode) string
	describe = func(n *shapeNode) string {
		if n == nil {
			return "_"
		}
		s := n.tag
		if n.text != "" {
			s += ":" + n.text
		}
		for _, k := range n.kids {
			s += "(" + describe(k) + ")"
		}
		return s
	}
	want := []string{
		"alias:C(param:T)(conditional(name:T)(name:string)(name:number)(name:boolean))",
		"alias:D(union(name:string)(intersection(name:number)(arrayType(name:boolean))))",
		"func:f(param:T)(arg:x(name:T))(name:T)(ref:x)",
		"func:g(_)(arg:x(union(name:string)(name:number)))(_)(guard:x(name:string)(ref:x)(literal:boolean))",
		"const:x(arrayType(objectType(field:value(apply:C(name:string)))))(array(object(field:value(call:f(literal:number)))))",
		"const:y(_)(get:value(index(ref:x)))",
	}
	if len(nodes) != len(want) {
		t.Fatal(len(nodes))
	}
	for i, n := range nodes {
		if got := describe(n); got != want[i] {
			t.Errorf("got %s want %s", got, want[i])
		}
	}
}

func TestShapeParseReject(t *testing.T) {
	for _, src := range []string{
		"", "   ", "const x=1;", "export const if=1;", "export const await=1;", "export const eval=1;", "export const arguments=1;",
		"export function f(x:number){return\nx;}", "export function f(x:number){return\rx;}",
		"export const x=01;", "export const x=1.2;", "export const x=1.foo;", "export const x='abc;", "export const x='a\nb';",
		"export const x='a\\n';", "export const x=[1,,2];", "export const x=arr[-1];", "export const x={a:1,a:2};",
		"type\nT = number;", "type A = B\n[];", "type A = string |;", "type A = T extends string ? string;", "export const x = a==b;",
		"export const x = typeof y == 'string' ? 1 : 0;", "export const x=1;/*", "export const x = 1;\x00",
		"type T=" + strings.Repeat("A<", 10000) + "number" + strings.Repeat(">", 10000) + ";",
		"export const x=" + strings.Repeat("[", 5000) + "1" + strings.Repeat("]", 5000) + ";",
		"type T=number" + strings.Repeat("[]", 5000) + ";",
		strings.Repeat(" ", 1<<20) + "export const x=1;",
	} {
		if nodes, ok := parseShapes(src); ok || nodes != nil {
			t.Errorf("accepted %.100q", src)
		}
	}
}

func TestShapeParseBoundaries(t *testing.T) {
	const src = "export type A = number;"
	padded := strings.Repeat(" ", (1<<16)-len(src)) + src
	deep := "export type A = number" + strings.Repeat("[]", 63)
	for _, s := range []string{padded, deep + ";", "export const aAzZ09 = ' ~';"} {
		if _, ok := parseShapes(s); !ok {
			t.Errorf("rejected %.100q", s)
		}
	}
	for _, s := range []string{"type A=number;", padded + " ", deep + "[];"} {
		if _, ok := parseShapes(s); ok {
			t.Errorf("accepted %.100q", s)
		}
	}
}
