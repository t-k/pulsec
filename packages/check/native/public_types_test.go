package main

import (
	"os"
	"strings"
	"testing"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
	"github.com/microsoft/typescript-go/internal/parser"
)

func checkPublic(t *testing.T, src string, valid, local bool) {
	t.Helper()
	t.Chdir(t.TempDir())
	writeAffected(t, "tsconfig.json", `{"compilerOptions":{"strict":true,"types":[],"lib":["es2022"],"module":"nodenext","target":"es2022","noUnusedLocals":true,"noUnusedParameters":true,"verbatimModuleSyntax":true}}`)
	writeAffected(t, "types.d.ts", src)
	var got, ref moduleStats
	out, status := runStats([]string{"check", "--json"}, &got)
	want, code := runStats([]string{"check", "--reference", "--json"}, &ref)
	if string(out) != string(want) || status != code || (code == 0) != valid || ((got.Semantic == 0) != local || got.Semantic > 1) || got.Independent+got.Semantic != ref.Semantic {
		t.Fatalf("%+v %+v %s / %s", got, ref, out, want)
	}
}
func TestPublicTypesMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/public_types.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			base := map[string]string{"plain": "Base", "partial": "Partial<Base>", "omit": "Omit<Base,'other'>"}[f[0]]
			value, ref, dflt := "string", "Child", "Base"
			if f[1] == "number" {
				value = "number"
			}
			if f[2] == "missing" {
				ref = "Missing"
			}
			if f[3] == "invalid" {
				dflt = "number"
			}
			src := "export interface Base{key?:string;other:number}\nexport interface Child extends " + base + "{key:" + value + "}\nexport interface Box<T extends Base=" + dflt + ">{value:T;child:" + ref + "}"
			valid := f[1] == "text" && f[2] == "known" && f[3] == "valid"
			checkPublic(t, src, valid, valid)
		})
	}
}

const publicSource = `
export type Label='tag'|(string & {})
export type Fields={label?:Label;data?:Uint8Array}
export interface Item extends Fields {label:string}
export interface List{items:Pick<Item,'label'>[];[k:string]:unknown}
export interface Invoke<A,B,T extends Item|Uint8Array=Item|Uint8Array>{(a:A,b:B):Promise<T>|T}
export interface Payload<P=Item>{data:P & Item & ([P] extends [object]?unknown:unknown extends P?unknown:never)}
export type Replace<A,B>=Omit<A,'value'>&{value:B & Item}
export type Native=typeof globalThis extends {service:{load(...args:any[]):Promise<infer R>}}?Extract<R,{type:string}>:Item
export interface Builder{add(x?:Date|string):this}
`

func TestPublicTypesCases(t *testing.T) {
	t.Run("valid", func(t *testing.T) { checkPublic(t, publicSource, true, true) })
	for _, p := range [][2]string{
		{"label:string", "label:number"},
		{"'label'>", "'missing'>"},
		{"[k:string]:unknown", "[k:string]:boolean"},
		{"Extract<R", "Extract<Missing"},
		{">:Item", ">:R"},
		{"extends Fields", "extends Item"},
		{"Date|string", "Date<number>|string"},
		{"[P] extends", "[Missing] extends"},
		{"label?:Label", "label?:unknownName"},
		{"data?:Uint8Array", "label?:number"},
		{"(a:A,b:B)", "(a?:A,b:B)"},
		{"load(...args:any[])", "load(...args:string)"},
	} {
		t.Run(p[1], func(t *testing.T) { checkPublic(t, strings.Replace(publicSource, p[0], p[1], 1), false, false) })
	}
}

func TestPublicTypesShadow(t *testing.T) {
	for _, c := range []struct {
		src string
		ok  bool
	}{
		{"export interface Store<String extends object=object>{value:String}", true},
		{"export interface Store<Date=Date>{value:Date}", false},
		{"export interface Store<A=Date,Date=string>{value:A;other:Date}", false},
		{"export interface Store<Key=Missing>{value:Key}", false},
		{"export interface Base{[k:string]:boolean} export interface Child extends Base{name:string}", false},
		{"export interface Base{name:string} export interface Child extends Base{name?:string}", false},
		{"export interface Base{a:string} export interface Child extends Pick<Base,'b'>{}", false},
		{"export interface Base{a:string} export interface Child extends Pick<Base,'a'>{a:string}", true},
		{"export type A=B; export type B=A", false},
		{"export type A={a:string}; export interface B extends A{a:number}", false},
	} {
		t.Run(c.src, func(t *testing.T) { checkPublic(t, c.src, c.ok, c.ok) })
	}
}

func TestPublicTypesLimits(t *testing.T) {
	f := parser.ParseSourceFile(ast.SourceFileParseOptions{FileName: "/types.d.ts", Path: "/types.d.ts"}, "type Value=string", core.ScriptKindTS)
	v := f.Statements.Nodes[0].Type()
	for _, budget := range []int{0, 1} {
		for _, extra := range []int{0, 1} {
			s := publicScope{publicGraph: &publicGraph{budget: budget}}
			want := budget == 1 && extra == 0
			if s.valid(v, 48+extra) != want {
				t.Errorf("type budget %d extra %d", budget, extra)
			}
			s.budget = budget
			if s.contains(v, v, 32+extra) != want {
				t.Errorf("subtype budget %d extra %d", budget, extra)
			}
		}
	}
	t.Run("too deep", func(t *testing.T) {
		checkPublic(t, "export type Deep="+strings.Repeat("(", 49)+"string"+strings.Repeat(")", 49), true, false)
	})
}
