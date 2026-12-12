package main

import (
	"os"
	"strings"
	"testing"
)

const lazySource = `export let probe=():boolean=>{
// @ts-expect-error missing runtime
const version:string=typeof Runtime!=='undefined'?Runtime.version:undefined
if(version===undefined){return false}
const ok=version.startsWith('1')||version.endsWith('2')
probe=()=>ok
return ok
}
`

func TestLazyProbeMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/lazy_probe.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := lazySource
			lib := "export const src=Math.random()"
			if f[0] == "present" {
				lib = "declare const Runtime:any"
			}
			if f[1] == "string" {
				src = strings.Replace(src, "probe=()=>ok", "probe=()=>version", 1)
			}
			if f[2] == "const" {
				src = strings.Replace(src, "export let", "export const", 1)
			}
			valid := f[0] == "missing" && f[1] == "boolean" && f[2] == "let"
			checkIdentity(t, lib, src, valid, valid)
		})
	}
}

func TestLazyProbeDiagnostics(t *testing.T) {
	for _, tc := range []struct {
		from, to     string
		valid, local bool
	}{
		{"@ts-expect-error", "removed", false, false},
		{"@ts-expect-error", "@ts-ignore", true, true},
		{"@ts-expect-error", "@ts-expect-error\nconst other=1", false, false},
		{"Runtime.version", "\nRuntime.version", false, false},
		{"return false", "return 'x'", false, false},
		{"return ok", "return version", false, false},
		{"version.startsWith('1')", "version.startsWith(1)", false, false},
		{"endsWith", "missing", false, false},
		{"probe=()=>ok", "probe=(x:string)=>!!x", false, false},
		{"probe=()=>ok", "other=()=>ok", false, false},
		{"probe=()=>ok", "probe=():string=>ok", false, false},
		{"ok=version", "ok:boolean=version", true, true},
		{"ok=version", "ok:number=version", false, false},
		{"return false", "return true", true, true},
		{"typeof Runtime", "typeof globalThis", true, false},
	} {
		t.Run(tc.to, func(t *testing.T) {
			checkIdentity(t, "export const src=Math.random()", strings.Replace(lazySource, tc.from, tc.to, 1), tc.valid, tc.local)
		})
	}
}

func TestLazyProbeScope(t *testing.T) {
	t.Run("augmentation", func(t *testing.T) {
		checkIdentity(t, "export {}; declare global {const Runtime:any}", lazySource, false, false)
	})
	t.Run("shadowing", func(t *testing.T) {
		checkIdentity(t, "export const src=Math.random()", strings.ReplaceAll(lazySource, "Runtime", "probe"), true, false)
	})
	t.Run("standard", func(t *testing.T) {
		checkIdentity(t, "export const src=Math.random()", strings.ReplaceAll(lazySource, "Runtime", "Math"), true, false)
	})
}
