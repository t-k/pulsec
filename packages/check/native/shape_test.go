package main

import (
	"os"
	"strings"
	"testing"
)

func TestShapeMatrix(t *testing.T) {
	table, err := os.ReadFile("../../../verification/pict/shape.tsv")
	if err != nil {
		t.Fatal(err)
	}
	examples := map[string][2]string{
		"object":       {"export const box = {value: 1};", "box.value"},
		"array":        {"export const items = [1,2];", "items[0]"},
		"function":     {"export function read(x: {value: number}) { return x.value; }", "read({value: 1})"},
		"union":        {"export function echo(x: number | boolean): number | boolean { return x; }", "echo(1)"},
		"intersection": {"export const pair: {left: number} & {right: boolean} = {left: 1, right: true};", "pair.left"},
		"guard":        {`export function read(x: number | string) { return typeof x === "string" ? 1 : x; }`, "read('a')"},
		"generic":      {"export function id<T>(x: T): T { return x; }", "id(1)"},
		"conditional":  {"type Kind<T> = T extends string ? number : boolean; export const k: Kind<string> = 1;", "k"},
	}
	for _, line := range strings.Split(strings.TrimSpace(string(table)), "\n")[1:] {
		t.Run(line, func(t *testing.T) {
			fields := strings.Fields(line)
			pair := examples[fields[0]]
			prefix, rhs := pair[0], pair[1]
			if fields[2] == "reference" {
				prefix += " export const temp = " + rhs + ";"
				rhs = "temp"
			}
			ok := fields[1] == "valid"
			target := "number"
			if fields[0] == "union" {
				target = "number | boolean"
			}
			if !ok {
				target = "string"
			}
			src := prefix + " export const result: " + target + " = " + rhs + ";"
			if checkShapes(src) != ok {
				t.Fatal(src)
			}
			inferFixture(t, src, "", ok)
		})
	}
}

func TestShapeBoundaries(t *testing.T) {
	for _, src := range []string{
		"type Box<T> = {value: T}; export const n: Box<number> = {value: 1};",
		"type PickKind<T> = T extends number ? string : boolean; export const b: PickKind<number | string> = true;",
		"export const ns: number[] = [1,2]; export const n: number = ns[0];",
		"export const a: (number | boolean) & number = 1;",
		"export function unbox(x: {n: number}) { return x.n; } export const a = unbox({n: 1});",
	} {
		if !checkShapes(src) {
			t.Errorf("declined %q", src)
		}
		inferFixture(t, src, "", true)
	}
	for _, src := range []string{
		"type A = number;",
		"type A = A; export const x = 1;",
		"export const x: number[] = [1,'a'];",
		"export const x: {a: number} = {a: 1, b: 2};",
		"export function id<T>(x: T): T { return 1; }",
		"export const o = {x: 1}; export const a = o.y;",
		"type F<T> = T extends string ? number : Missing; export const a: F<string> = 1;",
		"export const x: string & number = 1;",
		"export const o = {a: 1}; export const a = unknown(o);",
		"export const o = {a: 1}; export const x = o.a; export const x = o.a;",
		"export function f(x: string | number): number { return typeof x === 'string' ? x : 1; }",
		"export const a = [true]; export const b: number = a[0];",
		"export const a = 1; export const b = import('a');",
	} {
		if checkShapes(src) {
			t.Errorf("accepted %q", src)
		}
		inferFixture(t, src, "", false)
	}
}
