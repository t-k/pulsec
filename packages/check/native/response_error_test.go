package main

import (
	"os"
	"strings"
	"testing"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
	"github.com/microsoft/typescript-go/internal/parser"
)

const responseCodes = `
 export type Success=200|204
 export type Errors=400|500|-1
 export type All=Success|Errors
 export type Skip=204|-1
 export type Code=Exclude<All,Skip>
`
const responseSource = `import type {Code as State} from './api'
 type Config={original?:Response;detail?:string;cause?:unknown}
 export class Failure extends Error{
 readonly original?:Response
 readonly status:State
 constructor(status:State=500, options?:Config){
 super(options?.detail,{cause:options?.cause})
 this.original=options?.original
 this.status=status
 }
 toResponse():Response{
 if(this.original){
 const output=new Response(this.original.body,{status:this.status,headers:this.original.headers})
 return output
 }
 return new Response(this.message,{status:this.status})
 }
 }`

func TestResponseErrorMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/response_error.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			value := map[string]string{"member": "500", "excluded": "204", "absent": "403"}[f[0]]
			src := strings.Replace(responseSource, "=500", "="+value, 1)
			src = strings.Replace(src, "detail?:string", "detail?:"+f[1], 1)
			src = strings.Replace(src, "original.headers", "original."+f[2], 1)
			checkConstruct(t, map[string]string{"api.ts": responseCodes, "app.ts": src}, row == "member\tstring\theaders")
		})
	}
}
func TestResponseErrorMembers(t *testing.T) {
	for _, v := range [][2]string{
		{"options?.detail", "options.detail"},
		{"this.status=status", "this.status=options?.detail"},
		{"this.original=options?.original", "this.original=options?.cause"},
		{"if(this.original)", "if(this.status)"},
		{"this.original.body", "this.original"},
		{"status:this.status", "status:this.message"},
		{"return output", "return this.message"},
		{"Response(this.message", "Response(this.status"},
		{"cause:options", "detail:options"},
		{"toResponse():Response", "toResponse():string"},
		{"original?:Response;", "original?:string;"},
		{"constructor(status:State", "constructor(status:number"},
	} {
		t.Run(v[1], func(t *testing.T) {
			checkConstruct(t, map[string]string{"api.ts": responseCodes, "app.ts": strings.Replace(responseSource, v[0], v[1], 1)}, false)
		})
	}
}
func TestResponseErrorUnion(t *testing.T) {
	for _, v := range []struct {
		from, to string
		valid    bool
	}{
		{"Skip=204|-1", "Skip=204|500", false},
		{"All=Success|Errors", "All=Success|Errors|'unknown'", false},
		{"All=Success|Errors", "All=Success|All", false},
		{"All=Success|Errors", "All=Success|Errors|Success", true},
		{"Skip=204|-1", "Skip=Exclude<Errors,500>", true},
		{"Skip=204|-1", "Skip=Exclude<Errors,400>", false},
		{"Exclude<All,Skip>", "Errors", true},
		{"Exclude<All,Skip>", "Exclude<Skip,All>", false},
		{"export type Success", "type Exclude<A,B>=B;export type Success", false},
	} {
		t.Run(v.to, func(t *testing.T) {
			checkConstruct(t, map[string]string{"api.ts": strings.Replace(responseCodes, v.from, v.to, 1), "app.ts": responseSource}, v.valid)
		})
	}
}

func TestResponseErrorNumbers(t *testing.T) {
	for _, tc := range []struct {
		source string
		want   int64
		ok     bool
	}{
		{"0", 0, true}, {"01", 0, false}, {"-1", -1, true}, {"500", 500, true}, {"2147483647", 2147483647, true}, {"2147483648", 0, false}, {"5e2", 0, false}, {"0x10", 0, false},
	} {
		t.Run(tc.source, func(t *testing.T) {
			f := parser.ParseSourceFile(ast.SourceFileParseOptions{FileName: "/a.ts", Path: "/a.ts"}, "type K="+tc.source, core.ScriptKindTS)
			lit := f.Statements.Nodes[0].Type()
			v, ok := decimalInteger(lit.AsLiteralTypeNode().Literal)
			if ok != tc.ok || ok && v != tc.want {
				t.Fatal(v, ok)
			}
			if ok {
				s := numberUnion{value: v}
				if s.contains(lit, 48) != presentNumber || s.contains(lit, 49) != invalidNumber {
					t.Fatal("depth")
				}
			}
		})
	}
}
