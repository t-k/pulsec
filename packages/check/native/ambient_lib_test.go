package main

import (
	"os"
	"strings"
	"testing"
)

func TestAmbientLibMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/ambient-lib.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			t.Chdir(t.TempDir())
			writeAffected(t, "tsconfig.json", `{"compilerOptions":{"target":"es2022","module":"esnext","strict":true,"types":[],"lib":["`+f[0]+`"]}}`)
			value := "12"
			if f[2] == "wrong" {
				value = "'wrong'"
			}
			writeAffected(t, "app.ts", "export const args: Parameters<(n:number)=>void>=["+value+"];")
			if f[1] == "global" {
				writeAffected(t, "extra.d.ts", "export {}; declare global {interface Array<T>{tag?:string}}")
			}
			var got, ref moduleStats
			actual, status := runStats([]string{"check", "--json"}, &got)
			want, code := runStats([]string{"check", "--json", "--reference"}, &ref)
			if string(actual) != string(want) || status != code || (code == 0) != (f[2] == "good") || got.Independent+got.Semantic != ref.Semantic || f[1] == "closed" && (got.Semantic != 1 || got.Ambient == 0) || f[1] == "global" && got.Ambient != 0 {
				t.Fatalf("%+v %+v %s / %s", got, ref, actual, want)
			}
		})
	}
}

func TestAmbientLibDeclarations(t *testing.T) {
	for _, tc := range []struct {
		src string
		ok  bool
	}{
		{"interface Registry{} type Mode={} extends Registry?boolean:keyof Registry", true},
		{"interface Registry{} type Mode={} extends Registry?Bad:keyof Registry", false},
		{"interface A{} interface B extends A{} interface Parent{new():A}interface Parent{new(x:string):A} interface Child{new(x:string):B}interface Child extends Parent{new():B}", true},
		{"interface A{} interface B extends A{} interface Parent{new():A}interface Parent{new(x:string):A} interface Child{new(x:string):number}interface Child extends Parent{new():B}", false},
		{"interface A{f(x:any):any} interface B extends A{f(x:string):string; f(x:number):number}", true},
		{"interface A{f(x:any):any} interface B extends A{f(x:string,y:string):string}", false},
		{"interface A{f(x:string):any} interface B extends A{f(x:number):number}", false},
		{"interface A{[n:number]:string} interface B extends A{():string}", true},
		{"interface A{[n:number]:string} interface B extends A{new():string}", true},
		{"interface A{f(x:any):any} interface B extends A{f(x:string):string}", true},
		{"type Bad<T>={[P in keyof T]:T[P]; bad:string}", false},
		{"type Drop<T,K>=T extends K?never:T;type Select<T,K extends keyof T>={[P in K]:T[P]};type Omit<T,K>=Select<T,Drop<keyof T,K>>", true},
		{"type Drop<T,K>=T extends K?never:T;type Select<T,K extends keyof T>={[P in K]:T[P]};type Omit<T,K>=Select<T,Drop<keyof K,K>>", false},
		{"type Drop<T,K>=T extends K?never:K;type Select<T,K extends keyof T>={[P in K]:T[P]};type Omit<T,K>=Select<T,Drop<keyof T,K>>", false},
		{"type Params<T>=T extends (...args:infer A)=>infer R?(...args:A)=>R:never", true},
		{"type Params<T>=T extends (...args:infer A)=>infer R?R:A", false},
		{"type Result<T>=T extends abstract new(...args:any)=>infer R?R:never", true},
		{"type Result<T>=T extends (a:Missing)=>infer R?R:never", false},
		{"type Result<T>=T extends object & {then(f:infer F):any}?F extends (v:infer V)=>any?V:never:T", true},
		{"type Result<T>=T extends object & {then(f:infer F):any}?F extends (v:infer V)=>any?Missing:never:T", false},
		{"type Get<T,K extends keyof T>={[P in K]:T[P]}", true},
		{"type Get<T,S,K extends keyof S>={[P in K]:T[P]}", false},
		{"type Dict<K extends keyof any,T>={[P in K]:T}", true},
		{"type Dict<K,T>={[P in K]:T}", false},
		{"interface Registry{a:string}type Values=Registry[keyof Registry]", true},
		{"interface Registry{a:string}interface Another{b:number}type Values=Registry[keyof Another]", false},
		{"interface B<T>{[i:number]:T}interface C extends B<string>{0:string}", true},
		{"interface B<T>{[i:number]:T}interface C extends B<string>{0:number}", false},
		{"interface A{} interface B extends A{} interface Factory{new(x?:string):A;readonly prototype:A} interface Child extends Factory{new(x?:string):B;readonly prototype:B}", true},
		{"interface A{a:string} interface B{b:string} interface Factory{new():A;} interface Child extends Factory{new():B}", false},
		{"interface A{} interface B extends A{} interface Factory{new(x?:string):A} interface Child extends Factory{new(x:string):B}", false},
		{"interface Arr<T>{[x:number]:T;every<S extends T>():this is S[]}", true},
		{"interface Arr<T>{[x:number]:T;every<S>():this is S[]}", false},
		{"interface Box<T extends object>{} interface X{f<T extends object & {flag?:never}>():Box<T>}", true},
		{"interface Box<T extends object>{} interface X{f<T extends string & {flag?:never}>():Box<T>}", false},
		{"interface X{freeze<T extends {[key:string]:U},U extends string>(x:T):T}", true},
		{"interface X{freeze<T extends {[key:string]:Missing},U extends string>(x:T):T}", false},
	} {
		t.Run(tc.src, func(t *testing.T) {
			if checkLastDeclaration(t, tc.src) != tc.ok {
				t.Fatal(tc.src)
			}
		})
	}
}
