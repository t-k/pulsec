package main

import (
	"os"
	"strings"
	"testing"
)

const probeSource = `export function available(config?:object):boolean{
 if(config && 'quiet' in config){return false}
 const {runtime,settings}=globalThis as any
 const quiet=typeof runtime?.silent==='boolean'?(runtime.silent as boolean):'quiet' in (settings?.flags??{})
 return !quiet
}`

func TestLocalProbeMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/local_probe.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := probeSource
			if f[0] == "required" {
				src = strings.Replace(src, "config?", "config", 1)
			}
			if f[1] == "direct" {
				src = strings.Replace(src, "config && ", "", 1)
			}
			if f[2] == "missing" {
				src = strings.Replace(src, "settings?.", "absent?.", 1)
			}
			if f[3] == "number" {
				src = strings.Replace(src, "return !quiet", "return 0", 1)
			}
			ok := (f[0] == "required" || f[1] == "and") && f[2] == "bound" && f[3] == "boolean"
			checkIdentity(t, flowDep, src, ok, ok)
		})
	}
}
func TestLocalProbeErrors(t *testing.T) {
	for _, pair := range [][2]string{
		{"config?:object", "config?:string"},
		{"in config", "in missing"},
		{"globalThis as any", "globalThis as unknown"},
		{"runtime.silent as boolean", "missing.silent as boolean"},
		{"runtime?.silent", "runtime?.missing() as Missing"},
		{"const {runtime,settings}", "const {runtime,settings,globalThis}"},
		{"return !quiet", "return quiet.missing"},
		{"'boolean'", "'missing'"},
		{"return !quiet", "return !quiet && missing"},
	} {
		t.Run(pair[1], func(t *testing.T) {
			checkIdentity(t, flowDep, strings.Replace(probeSource, pair[0], pair[1], 1), false, false)
		})
	}
}

func TestLocalProbeScope(t *testing.T) {
	t.Run("restore", func(t *testing.T) {
		checkIdentity(t, flowDep, strings.Replace(probeSource, "return !quiet", "return quiet ? 'other' in config : false", 1), false, false)
	})
	t.Run("undefined result", func(t *testing.T) {
		checkIdentity(t, flowDep, "export function flag(c?:object):boolean{return c && 'x' in c}", false, false)
	})
	t.Run("mutable", func(t *testing.T) {
		checkIdentity(t, flowDep, strings.Replace(probeSource, "const {runtime", "let {runtime", 1), true, false)
	})
	t.Run("shadow", func(t *testing.T) {
		checkIdentity(t, flowDep, strings.ReplaceAll(probeSource, "config", "globalThis"), true, false)
	})
}
