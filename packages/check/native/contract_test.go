package main

import (
	"os"
	"strings"
	"testing"
)

const contractTypes = `
 export interface Channel<T>{
 label:string
 send(x:T):void
 get(k:string):Result<T>
 }
 export type Fields=Record<string,number>
 export type Keys=string[]
 export type Result<T>=[[T,Fields][],Keys]|[[T,Fields][]]
 export class Closed extends Error{}
`

func TestContractMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/contract.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			valid := f[2] == "valid"
			values := map[string][2]string{
				"constructor": {"export const item:TextDecoder=new TextDecoder()", "export const item:TextEncoder=new TextDecoder()"},
				"regexp":      {`export const item=/^\s*(?:ok|yes)$/i`, `export const item=/^\s*(?:ok|yes)$/ii`},
				"array":       {"export const item=['first','second'] as const", "export const item=['first',missing] as const"},
			}
			i := 0
			if !valid {
				i = 1
			}
			src := values[f[0]][i]
			if f[1] == "mixed" {
				src += contractTypes
			}
			stats, errors := moduleFixture(t, "check", "no", map[string]string{"app.ts": src})
			if (stats.Independent == 1) != valid || (len(errors) == 0) != valid {
				t.Fatalf("%+v %v", stats, errors)
			}
		})
	}
}

func TestContractInvalid(t *testing.T) {
	for _, src := range []string{
		"export const v:TextEncoder=new TextEncoder('x')",
		"export const v:TextEncoder=new Unknown()",
		"export const v:TextEncoder=new TextEncoder();export class TextEncoder{constructor(x:number){}}",
		"export const v=/[z-a]/",
		"export const v=/(abc/",
		"export const v=/[a]/v",
		"export const v=/test/b",
		"export type C<T>=C<T>;export const s='s'",
		"export type C<T>=Record<boolean,T>;export const s='s'",
		"export const s='s';export interface I<T>{f(t:T):Missing<T>}",
		"export const s='s';export interface I<T>{f(t:T):void;f:string}",
		"export const s='s';export class E extends Error {n:string=42}",
		strings.Replace(contractTypes, "Result<T>", "Result<T,T>", 1),
		strings.Replace(contractTypes, "[[T,Fields][]]", "[[T,Missing][]]", 1),
	} {
		t.Run(src, func(t *testing.T) {
			stats, errors := moduleFixture(t, "check", "no", map[string]string{"app.ts": src})
			if stats.Independent != 0 || len(errors) == 0 {
				t.Fatal(stats, errors)
			}
		})
	}
}

func TestContractGlobals(t *testing.T) {
	for _, tc := range []struct {
		global string
		closed bool
	}{
		{"declare var TextEncoder:typeof globalThis extends {onmessage:any;TextEncoder:infer C}?C:never", true},
		{"declare var TextEncoder:typeof globalThis extends {onmessage:any;TextEncoder:infer C}?never:C", false},
		{"declare var TextEncoder:{new(x:string):TextEncoder}", false},
		{"interface TextEncoder {readonly x:string}", false},
		{"export {};declare global{var TextEncoder:{new(x:string):TextEncoder}}", false},
	} {
		t.Run(tc.global, func(t *testing.T) {
			stats, _ := moduleFixture(t, "check", "no", map[string]string{"app.ts": "export const v:TextEncoder=new TextEncoder()", "extra.d.ts": tc.global})
			if (stats.Independent == 1) != tc.closed {
				t.Fatal(stats)
			}
		})
	}
}

func TestContractDepth(t *testing.T) {
	for _, d := range []int{30, 31, 32, 33} {
		for _, src := range []string{
			"export const value=" + strings.Repeat("[", d) + "1" + strings.Repeat("]", d) + contractTypes,
			"export const value=1;export type Data=string" + strings.Repeat("[]", d),
		} {
			t.Run(src, func(t *testing.T) {
				stats, errors := moduleFixture(t, "check", "no", map[string]string{"app.ts": src})
				if (stats.Independent == 1) != (d < 32) || len(errors) != 0 {
					t.Fatal(stats, errors)
				}
			})
		}
	}
}
