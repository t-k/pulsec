package main

import (
	"os"
	"strings"
	"testing"
)

func TestAmbientSignatures(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/ambient.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			fields := strings.Fields(row)
			t.Chdir(t.TempDir())
			writeAffected(t, "tsconfig.json", `{"compilerOptions":{"module":"esnext","strict":true,"types":[],"target":"es2022","lib":["`+fields[0]+`"]}}`)
			arg := "1"
			if fields[2] == "invalid" {
				arg = "'bad'"
			}
			writeAffected(t, "main.ts", "export const value='x'.padStart("+arg+");")
			if fields[1] != "closed" {
				decl := "interface String { custom: string }"
				if fields[1] == "global" {
					decl = "export {}; declare global {" + decl + "}"
				}
				writeAffected(t, "custom.d.ts", decl)
			}
			var stats, ref moduleStats
			got, code := runStats([]string{"check", "--json"}, &stats)
			want, rc := runStats([]string{"check", "--json", "--reference"}, &ref)
			if string(got) != string(want) || code != rc || (rc == 1) != (fields[2] == "invalid") {
				t.Fatalf("%s != %s", got, want)
			}
			if (stats.Ambient > 0) != (fields[1] == "closed") || stats.Ambient > stats.Independent || stats.Independent+stats.Semantic != ref.Semantic || ref.Ambient != 0 {
				t.Fatal(stats, ref)
			}
		})
	}
}
