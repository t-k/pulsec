package main

import (
	"os"
	"strings"
	"testing"
)

const raceLib = middlewareLib + `
type Status=Exclude<200|400|504,200>
type Options={text?:string;cause?:unknown}
export class Failure extends Error{
 constructor(_code:Status=400,opts?:Options){super(opts?.text)}
}`

const raceApp = `import type {Box,Handler} from './types'
import {Failure} from './types'
export type Create=(box:Box)=>Failure
const fallback=new Failure(504,{text:'late'})
export const limit=(ms:number,reason:Create|Failure=fallback):Handler=>{
 return async function limit(box,go){
 let handle:number|undefined
 const waiting=new Promise<void>((_,reject)=>{
 handle=setTimeout(()=>{
 reject(typeof reason==='function'?reason(box):reason)
 },ms) as unknown as number
 })
 try{await Promise.race([go(),waiting])}finally{
 if(handle!==undefined){clearTimeout(handle)}
 }
 }
}`

var raceTypes = strings.Replace(raceLib, "Box<T> {", "Box<T=string> {", 1)

func TestPromiseRace(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/promise_race.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			src := raceApp
			if a[0] == "wrong" {
				src = strings.Replace(src, "504", "200", 1)
			}
			if a[1] == "missing" {
				src = strings.Replace(src, "reason(box)", "reason(missing)", 1)
			}
			if a[2] == "wrong" {
				src = strings.Replace(src, "},ms)", "},'bad')", 1)
			}
			ok := row == "valid\tvalid\tvalid"
			checkIdentity(t, raceTypes, src, ok, ok)
		})
	}
	for old, replacement := range map[string]string{
		"text:'late'":          "text:true",
		"reason(box)":          "reason('bad')",
		"go()":                 "go(0)",
		"clearTimeout(handle)": "clearTimeout('x')",
		"handle!==undefined":   "missing!==undefined",
		"Promise.race":         "Promise.unknown",
		"_,reject":             "_,ms",
		"reject(typeof":        "missing(typeof",
		"handle:number":        "handle:string",
		"as unknown as number": "as unknown as string",
		"const waiting":        "const go",
		"new Failure":          "new Missing",
		"Create|Failure":       "Create|string",
		"_,reject)=>":          "_,reject)\n=>",
	} {
		t.Run(old, func(t *testing.T) {
			checkIdentity(t, raceTypes, strings.Replace(raceApp, old, replacement, 1), false, false)
		})
	}
}

func TestPromiseRaceContext(t *testing.T) {
	boxAny := strings.Replace(raceTypes, "Box<T=string>", "Box<T=any>", 1)
	checkIdentity(t, boxAny, raceApp, true, true)
	checkIdentity(t, strings.Replace(boxAny, "Handler<T=string", "Handler<T=any", 1), raceApp, true, true)
	checkIdentity(t, strings.Replace(raceTypes, "Handler<T=string", "Handler<T=number", 1), raceApp, false, false)
	checkIdentity(t, strings.Replace(raceTypes, "text?:string", "text?:number", 1), raceApp, false, false)
	checkIdentity(t, strings.Replace(raceTypes, "400|504", "400|503", 1), raceApp, false, false)
	checkIdentity(t, strings.Replace(raceTypes, "constructor(", "private constructor(", 1), raceApp, false, false)
}

func TestPromiseRaceContravariance(t *testing.T) {
	lib := strings.Replace(raceTypes, "Box<T=string> {", "Box<T=any> {consume?:(n:T extends string?1:2)=>void;", 1)
	checkIdentity(t, lib, raceApp, true, true)
}

func TestPromiseRaceExplicitLib(t *testing.T) {
	t.Chdir(t.TempDir())
	writeAffected(t, "tsconfig.json", `{"compilerOptions":{"strict":true,"skipLibCheck":true,"module":"esnext","moduleResolution":"bundler","target":"es2022","types":[],"lib":["es5","es2015.iterable","dom"]}}`)
	writeAffected(t, "types.ts", raceTypes)
	writeAffected(t, "app.ts", raceApp)
	var got, ref moduleStats
	out, status := runStats([]string{"check", "--json"}, &got)
	expected, code := runStats([]string{"check", "--reference", "--json"}, &ref)
	if code != 0 || status != code || string(out) != string(expected) || got.Independent != 0 {
		t.Fatalf("%+v %s / %s", got, out, expected)
	}
}
