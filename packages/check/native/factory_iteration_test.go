package main

import (
	"os"
	"strings"
	"testing"
)

const eachSet = `const each=<T>(xs:Set<T>,test:(v:T)=>boolean)=>{
 for(const item of xs){if(test(item))continue;return false}
 return true
}`
const eachMap = `const each=<K,V>(xs:Map<K,V>,test:(v:V,k:K)=>boolean)=>{
 for(const [key,item] of xs.entries()){if(test(item,key))continue;return false}
 return true
}`
const eachRecord = `const each=<K extends PropertyKey,V>(xs:Record<K,V>,test:(k:K,v:V)=>boolean)=>{
 const names=Reflect.ownKeys(xs)
 for(const key of names){if(test(key as K,xs[key as K] as V))continue;return false}
 return true
}`

func TestFactoryIterationMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/factory_iteration.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			src := map[string]string{"map": eachMap, "record": eachRecord, "set": eachSet}[f[0]]
			if f[1] == "bad" {
				src = strings.NewReplacer("test(item)", "test(0)", "test(item,key)", "test(key,item)", "test(key as K,xs", "test(false,xs").Replace(src)
			}
			if f[2] == "missing" {
				src = strings.Replace(src, " of ", " of absent.", 1)
			}
			ok := f[1] == "valid" && f[2] == "local"
			checkAlias(t, aliasKeys, aliasLib, aliasSource+src, ok, ok)
		})
	}
}

func TestFactoryIterationErrors(t *testing.T) {
	for _, c := range [][3]string{
		{eachMap, "xs.entries()", "xs.values()"},
		{eachMap, "[key,item]", "[item,key]"},
		{eachMap, "(v:V,k:K)", "(v:K,k:V)"},
		{eachMap, "Map<K,V>", "Map<V,K>"},
		{eachSet, "of xs", "of test"},
		{eachSet, "const item", "const test"},
		{eachRecord, "xs[key as K]", "xs[key]"},
		{eachRecord, "ownKeys", "missing"},
		{eachRecord, "K extends PropertyKey", "K"},
		{eachRecord, "key as K,xs", "key,xs"},
		{eachRecord, "const names", "const xs"},
	} {
		t.Run(c[2], func(t *testing.T) {
			checkAlias(t, aliasKeys, aliasLib, aliasSource+strings.Replace(c[0], c[1], c[2], 1), false, false)
		})
	}
}

func TestFactoryIterationContextual(t *testing.T) {
	t.Run("set", func(t *testing.T) {
		checkAlias(t, aliasKeys, aliasLib, strings.ReplaceAll(eachSet, "xs", "set"), true, true)
	})
	t.Run("arguments", func(t *testing.T) {
		checkAlias(t, aliasKeys, aliasLib, strings.ReplaceAll(eachSet, "xs", "arguments"), false, false)
	})
}
