package main

import (
	"os"
	"strings"
	"testing"
)

const instanceSource = `
type Ctor=abstract new(...args:any[])=>any
function guard<T extends Ctor>(create:T){
 return (value:unknown):value is InstanceType<T>=>value instanceof create
}
`

func TestFactoryInstanceMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/factory_instance.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := instanceSource
			if f[0] == "plain" {
				src = strings.Replace(src, "abstract ", "", 1)
			}
			if f[1] == "missing" {
				src = strings.Replace(src, "InstanceType<T>", "InstanceType<Missing>", 1)
			}
			if f[2] == "unknown" {
				src = strings.Replace(src, "instanceof create", "instanceof value", 1)
			}
			valid := f[1] == "same" && f[2] == "variable"
			checkAlias(t, aliasKeys, aliasLib, src, valid, valid)
		})
	}
}
func TestFactoryInstanceErrors(t *testing.T) {
	for _, p := range [][2]string{
		{"...args:any[]", "...args:any[],"},
		{"...args:any[]", "...args:string"},
		{"extends Ctor", "extends Missing"},
		{"extends Ctor", "extends number"},
		{"create:T", "create:unknown"},
		{"value is", "other is"},
		{"value:unknown", "value:never"},
		{"InstanceType<T>", "InstanceType<number>"},
		{"instanceof create", "instanceof missing"},
		{"value instanceof create", "value"},
		{"value instanceof create", "missing instanceof create"},
		{"InstanceType<T>", "InstanceType<T,>"},
	} {
		t.Run(p[1], func(t *testing.T) {
			src := strings.Replace(instanceSource, p[0], p[1], 1)
			if src == instanceSource {
				t.Fatal(p[0])
			}
			checkAlias(t, aliasKeys, aliasLib, src, false, false)
		})
	}
}
