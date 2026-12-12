package main

import (
	"os"
	"strings"
	"testing"
)

const familyLib = byteBase + ";export interface Remote {key:string}"
const familySource = "export class Bad extends Error {constructor(a:string|RegExp,b:string|null){super(`expected ${a} got ${b?b:'none'}`);this.name='Bad'}}\n" +
	"export class Oops extends Error {constructor(n:number,p:object,list:readonly string[]){super(`${n} ${JSON.stringify(p)} ${list.join(',')}`);this.name='Oops'}}\n" +
	"export enum Mode{Start='a',End='b'}\nexport type Data={[key:string]:unknown;ids?:string|string[];num?:number}\nexport type {Remote} from './types'"

func TestErrorFamilyMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/error_family.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			input := map[string]string{"mix": "string|string[]|RegExp", "list": "string[]", "text": "string"}[f[0]]
			access := map[string]string{"guard": "Array.isArray(x)?x.join(','):x", "raw": "x.join(',')", "plain": "x"}[f[1]]
			name := "'bad'"
			if f[2] == "invalid" {
				name = "0"
			}
			src := "export class Failure extends Error{constructor(x:" + input + "){super(`found ${" + access + "}`);this.name=" + name + "}}"
			valid := f[2] == "valid" && (f[1] != "raw" || f[0] == "list")
			checkIdentity(t, byteBase, src, valid, valid)
		})
	}
}

func TestErrorFamilyExports(t *testing.T) {
	t.Run("valid", func(t *testing.T) { checkIdentity(t, familyLib, familySource, true, true) })
	for _, p := range [][2]string{
		{"extends Error", "extends Error<string>"},
		{"extends Error", "extends Missing"},
		{"b?b", "absent?b"},
		{"RegExp", "Missing"},
		{"JSON.stringify", "JSON.missing"},
		{"list.join(',')", "list.join(1)"},
		{"readonly string[]", "string"},
		{"End=", "Start="},
		{"'b'", "false"},
		{"[key:string]", "[key:boolean]"},
		{"unknown", "number"},
		{"ids?", "num?"},
		{"Remote", "Missing"},
		{"this.name", "this.missing"},
		{"n:number", "n:number,z:number"},
		{"super(", "missing("},
		{"Oops", "Error"},
		{"Bad", "JSON"},
	} {
		t.Run(p[1], func(t *testing.T) {
			checkIdentity(t, familyLib, strings.Replace(familySource, p[0], p[1], 1), false, false)
		})
	}
}

func TestErrorFamilyDepth(t *testing.T) {
	for _, depth := range []int{24, 25} {
		expr := strings.Repeat("`${", depth) + "x" + strings.Repeat("}`", depth)
		src := "export class Invalid extends Error{constructor(x:string){super(" + expr + ")}}"
		checkIdentity(t, byteBase, src, true, depth == 24)
	}
}
