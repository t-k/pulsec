package main

import (
	"os"
	"strings"
	"testing"
)

func TestDomGroupMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/dom-group.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			base := ""
			if f[0] == "diamond" {
				base = " extends Root"
			}
			key := "value"
			if f[1] == "method" {
				key = "read(x:string)"
			}
			typ := "number"
			if f[2] == "conflict" {
				typ = "string"
			}
			src := "interface Root{other:string}interface A" + base + "{" + key + ":number}interface B" + base + "{" + key + ":" + typ + "}interface C extends A,B{}"
			if checkLastDeclaration(t, src) != (f[2] == "equal") {
				t.Fatal(src)
			}
		})
	}
}

func TestDomGroupSignatures(t *testing.T) {
	for _, tc := range []struct {
		src string
		ok  bool
	}{
		{"interface A{}interface B{}interface C extends A,B{foo:string}", true},
		{"interface A{}interface B extends C{}interface C extends A,B{}", false},
		{"interface A{}interface B{}interface C extends A,B,Missing{}", false},
		{"interface A{a:number}interface B{}interface C extends A,B{a:string}", false},
		{"interface A{a:number}interface B{a?:number}interface C extends A,B{}", false},
		{"interface A{read(x:string):number}interface B{read(x:string):number;read(x:number):number}interface C extends A,B{}", false},
		{"interface Events{load:string} interface X{on<K extends keyof Events>(key:K,fn:(e:Events[K])=>void):void}", true},
		{"interface Events{load:string}interface Bad{error:string}interface X{on<K extends keyof Events>(key:K,fn:(e:Bad[K])=>void):void}", false},
		{"interface Parent{a:number} interface Child extends Parent{} interface Box<T extends Parent>{} interface X{child:Box<Child>}", true},
		{"interface Parent{a:number} interface Child{} interface Box<T extends Parent>{} interface X{child:Box<Child>}", false},
		{"interface X{get value():string;set value(v:string)}", true},
		{"interface X{get value():Missing}", false},
		{"interface X{set value(v:Missing)}", false},
		{"interface X{get value():string;set value(v:number):number}", false},
		{"declare const ref:string;declare var copy:typeof ref", true},
		{"declare var copy:typeof missing", false},
		{"type R<K extends keyof any,V>={[P in K]:V}; type X=R<string,number>", true},
		{"type R<K extends keyof any,V>={[P in K]:V}; type X=R<boolean,number>", false},
		{"type X=\x60foo-\x24{string}\x60", true},
		{"type X=\x60foo-\x24{Missing}\x60", false},
	} {
		t.Run(tc.src, func(t *testing.T) {
			if checkLastDeclaration(t, tc.src) != tc.ok {
				t.Fatal(tc.src)
			}
		})
	}
}

func TestDomGroupProject(t *testing.T) {
	for _, value := range []string{"event.clientX", "event.missing"} {
		t.Run(value, func(t *testing.T) {
			t.Chdir(t.TempDir())
			writeAffected(t, "tsconfig.json", `{"compilerOptions":{"strict":true,"lib":["ES2022","DOM"],"types":[],"target":"es2022","module":"esnext"}}`)
			writeAffected(t, "main.ts", "export const button=document.createElement('button');button.addEventListener('click',event=>"+value+")")
			var got, ref moduleStats
			out, status := runStats([]string{"check", "--json"}, &got)
			want, rc := runStats([]string{"check", "--reference", "--json"}, &ref)
			if string(out) != string(want) || status != rc || (rc == 0) != (value == "event.clientX") || got.Semantic != 1 || got.Ambient == 0 || got.Independent+got.Semantic != ref.Semantic {
				t.Fatalf("%+v %s / %s", got, out, want)
			}
		})
	}
}

func TestDomGroupRelations(t *testing.T) {
	for _, tc := range []struct {
		src string
		ok  bool
	}{
		{"interface E{a:string}interface More extends E{b:boolean}interface A{on<K extends keyof E>(k:K,f:(e:E[K])=>void):void}interface B extends A{on<K extends keyof More>(k:K,f:(e:More[K])=>void):void}", true},
		{"interface E{a:string}interface More{b:boolean}interface A{on<K extends keyof E>(k:K,f:(e:E[K])=>void):void}interface B extends A{on<K extends keyof More>(k:K,f:(e:More[K])=>void):void}", false},
		{"interface A{run(n:number):void}interface B extends A{run(n:number,extra?:string):void}", true},
		{"interface A{run(n:number):void}interface B extends A{run(n:number,extra:string):void}", false},
		{"interface A{label:string|null}interface B extends A{get label():string;set label(x:string|null)}", true},
		{"interface A{label:string|null}interface B extends A{get label():boolean}", false},
		{"type K='one'|'two';interface A{kind:K}interface B extends A{kind:'one'}", true},
		{"type K='one'|'two';interface A{kind:K}interface B extends A{kind:'other'}", false},
		{"interface A{item():string}interface B<T extends string> extends A{item():T}", true},
		{"interface A{item():string}interface B<T extends number> extends A{item():T}", false},
		{"interface A{}interface B extends A{}interface Map{a:B}interface A2{test<K extends keyof Map>(k:K):this is Map[K]}", false},
		{"interface A{}interface B extends A{}interface Map{a:B}interface A{test<K extends keyof Map>(k:K):this is Map[K]}", true},
	} {
		t.Run(tc.src, func(t *testing.T) {
			if checkLastDeclaration(t, tc.src) != tc.ok {
				t.Fatal(tc.src)
			}
		})
	}
}

func TestDomGroupIndex(t *testing.T) {
	if !checkLastDeclaration(t, "interface A{[i:number]:string}interface B extends A{[i:number]:string}") {
		t.Fatal("index")
	}
	if checkLastDeclaration(t, "interface A{[i:number]:string}interface B extends A{[i:number]:number}") {
		t.Fatal("index mismatch")
	}
}

func TestDomGroupSubstitutions(t *testing.T) {
	for _, tc := range []struct {
		src string
		ok  bool
	}{
		{"type K='a'|'b';type Prefix<T extends string>=\x60x\x24{T}\x60;type Name=\x60id\x24{Prefix<K>}\x60", true},
		{"type K='a'|number;type Prefix<T extends string>=\x60x\x24{T}\x60;type Name=\x60id\x24{Prefix<K>}\x60", false},
		{"interface A{}interface B extends A{}interface Parent{value:[number,A]}interface Child extends Parent{value:[number,B]}", true},
		{"interface A{}interface B extends A{}interface Parent{value:[number,A]}interface Child extends Parent{value:[string,B]}", false},
		{"interface A<T>{on(fn:(this:A<T>)=>void):void}interface B extends A<number>{on(fn:(this:B)=>void):void}", true},
		{"interface A<T>{on(fn:(this:A<T>)=>void):void}interface B extends A<number>{on(fn:(this:string)=>void):void}", false},
	} {
		t.Run(tc.src, func(t *testing.T) {
			if checkLastDeclaration(t, tc.src) != tc.ok {
				t.Fatal(tc.src)
			}
		})
	}
}

func TestDomGroupMixedLibraries(t *testing.T) {
	t.Chdir(t.TempDir())
	writeAffected(t, "tsconfig.json", `{"compilerOptions":{"strict":true,"lib":["ES2022","DOM","WebWorker"],"types":[],"target":"es2022","module":"esnext"}}`)
	writeAffected(t, "main.ts", "export const x=location.href")
	var got, ref moduleStats
	out, status := runStats([]string{"check", "--json"}, &got)
	want, rc := runStats([]string{"check", "--reference", "--json"}, &ref)
	if rc == 0 || status != rc || string(out) != string(want) {
		t.Fatalf("diagnostic bytes %d vs %d, status %d vs %d, stats %+v", len(out), len(want), status, rc, got)
	}
}
