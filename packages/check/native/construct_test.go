package main

import (
	"os"
	"strings"
	"testing"
)

func constructedFiles(barrel bool, init string) map[string]string {
	path := "./impl"
	if barrel {
		path = "./api"
	}
	src := map[string]string{
		"types.ts": `export type Env={debug?:boolean};export type Blank={};export type Result<T>=[T];
 export interface Service<T>{ name:string;put(v:T):void;read(k:string):Result<T> }`,
		"base.ts": `import type {Service,Env} from './types';
 export type Config<E extends Env>={service?:Service<string>}&({strict?:true;env?:E}|{strict:false;env?:never});
 class Parent<E extends Env=Env, P extends string='/', Q extends string=P>{
 service!:Service<string>; constructor(options:Config<E>={}){void options}
 }
 export {Parent as Base}`,
		"impl.ts": `import type {Result,Service} from './types';
 export class Impl<T> implements Service<T>{
 name:string='ok';put(v:T){void v}read(k:string):Result<T>{throw k}
 }
 export class Group<T> implements Service<T>{
 constructor(init:{all:Service<T>[]}){void init}
 name:string='group';put(v:T){void v}read(k:string):Result<T>{throw k}
 }`,
	}
	if barrel {
		src["api.ts"] = "export {Impl, Group} from './impl'"
	}
	names := "Impl"
	expr := "new Impl()"
	if init != "direct" {
		names += ", Group"
		expr = "new Group({all:[new Impl(),new Impl()]})"
		if init == "coalesce" {
			expr = "options.service ?? " + expr
		}
	}
	src["app.ts"] = `import {Base} from './base';import type {Config} from './base';
 import type {Env,Blank} from './types';import {` + names + `} from '` + path + `';
 export class App<E extends Env=Blank,P extends string='/'> extends Base<E,P>{
 constructor(options:Config<E>={}){super(options);this.service=` + expr + `}
 }`
	return src
}

func checkConstruct(t *testing.T, files map[string]string, valid bool) {
	t.Helper()
	got, errors := moduleFixture(t, "check", "no", files)
	delete(files, "app.ts")
	deps, _ := moduleFixture(t, "check", "no", files)
	if (len(errors) == 0) != valid || (got.Independent == deps.Independent+1) != valid {
		t.Fatalf("%+v deps=%+v diagnostics=%+v", got, deps, errors)
	}
}

func TestConstructMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/construct.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			fields := strings.Fields(row)
			files := constructedFiles(fields[0] == "barrel", fields[1])
			switch fields[2] {
			case "result":
				files["impl.ts"] = strings.Replace(files["impl.ts"], "read(k:string):Result<T>", "read(k:string):number", 1)
			case "private":
				files["impl.ts"] = strings.Replace(files["impl.ts"], "name:string", "private name:string", 1)
			}
			checkConstruct(t, files, fields[2] == "valid")
		})
	}
}
func TestConstructDiagnostics(t *testing.T) {
	for _, test := range [][3]string{
		{"app", "Base<E,P>", "Base<P,E>"},
		{"app", "Env=Blank", "Env=string"},
		{"app", "Config<E>", "Config<number>"},
		{"app", "super(options)", "super(1)"},
		{"app", "options.service", "options.absent"},
		{"app", "this.service", "this.absent"},
		{"app", "new Impl()", "new Impl(42)"},
		{"app", "all:[", "items:["},
		{"types", "debug?:", "debug:"},
		{"types", "Blank={}", "Blank={debug:number}"},
		{"base", "service?:", "service:"},
		{"base", "service!:", "readonly service!:"},
		{"base", "service!:", "private service!:"},
		{"base", "constructor(options:Config<E>={})", "private constructor(options:Config<E>={})"},
		{"impl", "constructor(init:", "protected constructor(init:"},
		{"impl", "put(v:T)", "put(v:number)"},
		{"impl", "class Impl<T>", "class Impl<T extends number>"},
		{"api", "export {Impl", "export type {Impl"},
	} {
		t.Run(strings.Join(test[:], " "), func(t *testing.T) {
			files := constructedFiles(true, "coalesce")
			key := test[0] + ".ts"
			if !strings.Contains(files[key], test[1]) {
				t.Fatal(test)
			}
			files[key] = strings.Replace(files[key], test[1], test[2], 1)
			checkConstruct(t, files, false)
		})
	}
}
func TestConstructMethodProperty(t *testing.T) {
	for _, typ := range []string{"Result<T>", "boolean"} {
		t.Run(typ, func(t *testing.T) {
			files := constructedFiles(true, "direct")
			files["fn.ts"] = "import type {Result,Service} from './types';export function read<R extends Service<T>,T>(this:R,k:string):" + typ + "{throw k}"
			files["impl.ts"] = "import {read} from './fn';" + strings.Replace(files["impl.ts"], "read(k:string):Result<T>{throw k}", "read:typeof read<Service<T>,T>=read", 1)
			checkConstruct(t, files, typ == "Result<T>")
		})
	}
}
