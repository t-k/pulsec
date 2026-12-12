package main

import (
	"os"
	"strings"
	"testing"
)

const hierarchyTypes = `
export interface Payload{[key:string]:unknown}
export type Key={name:string}
`
const hierarchySource = `import type * as api from './types.d.ts'
export type Code='GENERIC'|'CHILD'|'OTHER'
export interface Failure{claim:string;reason:Reason;payload:api.Payload}
export type Reason='invalid'|'empty'|(string & {})
export class Base extends Error{
 static code:Code|(string & {})='GENERIC'
 code:Code|(string & {})='GENERIC'
 constructor(message?:string,options?:{cause?:unknown}){
  super(message,options)
  this.name=this.constructor.name
  ;(Error as {captureStackTrace?:(target:object,constructor?:Function)=>void}).captureStackTrace?.(this,this.constructor)
 }
}
export class Child extends Base implements Failure{
 static override code:Code|(string & {})='CHILD'
 override code:Code|(string & {})='CHILD'
 declare cause:Failure
 claim:string
 reason:Reason
 payload:api.Payload
 constructor(message:string,payload:api.Payload,claim='empty',reason:Reason='empty'){
  super(message,{cause:{claim,reason,payload}})
  this.claim=claim
  this.reason=reason
  this.payload=payload
 }
}
export class Other extends Base{
 [Symbol.asyncIterator]:()=>AsyncIterableIterator<api.Key>=async function*(){}
 static override code:Code|(string & {})='OTHER'
 override code:Code|(string & {})='OTHER'
 constructor(msg='default',opt?:{cause?:unknown}){super(msg,opt)}
}
`

func checkHierarchy(t *testing.T, src string, valid, local bool) {
	t.Helper()
	t.Chdir(t.TempDir())
	writeAffected(t, "package.json", `{"type":"module"}`)
	writeAffected(t, "tsconfig.json", `{"compilerOptions":{"strict":true,"verbatimModuleSyntax":true,"skipLibCheck":true,"noUnusedLocals":true,"noUnusedParameters":true,"noImplicitOverride":true,"module":"NodeNext","moduleResolution":"NodeNext","target":"ES2022","types":[]}}`)
	writeAffected(t, "types.d.ts", hierarchyTypes)
	writeAffected(t, "errors.ts", src)
	var got, ref moduleStats
	out, status := runStats([]string{"check", "--json"}, &got)
	expected, code := runStats([]string{"check", "--reference", "--json"}, &ref)
	if string(out) != string(expected) || status != code || (code == 0) != valid || (got.Independent == 1) != local || got.Independent+got.Semantic+got.Forwarded != ref.Semantic {
		t.Fatalf("%+v %+v %s / %s", got, ref, out, expected)
	}
}
func TestErrorHierarchyMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/error_hierarchy.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := hierarchySource
			if f[0] == "missing" {
				src = strings.Replace(src, "static override", "static", 1)
			}
			if f[1] == "wrong" {
				src = strings.Replace(src, "\n override code:Code|(string & {})='CHILD'", "\n override code:number=42", 1)
			}
			if f[2] == "absent" {
				src = strings.Replace(src, "this.payload=payload", "", 1)
			}
			valid := f[0] == "override" && f[1] == "override" && f[2] == "assigned"
			checkHierarchy(t, src, valid, valid)
		})
	}
}
func TestErrorHierarchyErrors(t *testing.T) {
	for _, p := range [][2]string{
		{"this.name=this.constructor.name", "this.name=42"},
		{"this.claim=claim", "this.claim=payload"},
		{"super(msg,opt)", "super(opt,msg)"},
		{"captureStackTrace?.", "missing?."},
		{"implements Failure", "implements Missing"},
		{"declare cause:Failure", "declare cause:Missing"},
		{"api.Key", "api.Missing"},
		{"async function*(){}", "async function*(){yield 1}"},
		{"Symbol.asyncIterator", "Symbol.missing"},
		{"claim='empty'", "claim=false"},
		{"this.reason=reason", "this.reason=1"},
		{"payload:api.Payload", "payload:api.Unknown"},
	} {
		t.Run(p[1], func(t *testing.T) { checkHierarchy(t, strings.Replace(hierarchySource, p[0], p[1], 1), false, false) })
	}
}

func TestErrorHierarchyContracts(t *testing.T) {
	const variants = "export type Both=Child|Other\nexport type Tagged=(Child & {code:'CHILD'})|(Other & {code:'OTHER'})\n"
	for _, tc := range []struct {
		from, to     string
		valid, local bool
	}{
		{"Child|Other", "Child|Other", true, true},
		{"Child|Other", "Child|Missing", false, false},
		{"(Child &", "(Missing &", false, false},
		{"code:'CHILD'", "code:Missing", false, false},
		{"msg='default'", "msg=1", false, false},
		{"='empty'){", "='other'){", true, true},
		{"reason:Reason='empty'", "reason:Reason=1", false, false},
		{"'invalid'|'empty'|(string & {})", "'invalid'|'missing'", false, false},
		{"'invalid'|'empty'|(string & {})", "'invalid'|'empty'", true, false},
		{"options?:{cause?:unknown}", "options?:{cause?:Missing}", false, false},
		{"constructor?:Function", "constructor?:Missing", false, false},
		{"api.Payload", "api.Payload<number>", false, false},
		{"super(msg,opt)", "super(msg)", false, false},
		{",opt?:{cause?:unknown}){super(msg,opt)", "){super(msg)", true, false},
		{"this.claim=claim", "this.reason=reason", false, false},
		{"this.payload=payload", "this.payload=claim", false, false},
		{"Base extends Error", "Base extends Error<number>", false, false},
		{"'CHILD'\n override", "42\n override", false, false},
		{"export type Both", "export type Function=number\nexport type Both", false, false},
	} {
		t.Run(tc.to, func(t *testing.T) {
			if !strings.Contains(hierarchySource+variants, tc.from) {
				t.Fatal(tc.from)
			}
			checkHierarchy(t, strings.Replace(hierarchySource+variants, tc.from, tc.to, 1), tc.valid, tc.local)
		})
	}
}
