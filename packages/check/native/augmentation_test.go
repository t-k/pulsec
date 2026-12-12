package main

import (
	"os"
	"strings"
	"testing"
)

func TestAugmentationMatrix(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/augmentation.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			fields := strings.Fields(row)
			files := map[string]string{"api.ts": "export interface Fields {}", "second.ts": "export interface B {two:number}"}
			if fields[0] == "barrel" {
				files["origin.ts"] = files["api.ts"]
				files["api.ts"] = "export type {Fields} from './origin'"
			}
			files["first.ts"] = "export type A={one:string}"
			arg := ""
			if fields[1] == "generic" {
				files["first.ts"] = "export type A<T>={one:T}"
				arg = "<unknown>"
			}
			files["a.ts"] = "import type {A} from './first';export type {A};declare module './api'{interface Fields extends A" + arg + "{}}"
			files["b.ts"] = "import type {B} from './second';declare module './api'{interface Fields extends B{}}"
			switch fields[2] {
			case "same":
				files["b.ts"] = files["a.ts"]
			case "conflict":
				files["second.ts"] = "export interface B {one:number}"
			}
			stats, ds := moduleFixture(t, "check", "no", files)
			if fields[2] == "conflict" {
				if len(ds) == 0 || stats.Augmentations != 0 {
					t.Fatal(stats, ds)
				}
			} else if len(ds) != 0 || stats.Augmentations != 2 || fields[0] == "barrel" && stats.Forwarded != 1 {
				t.Fatal(stats, ds)
			}
		})
	}
}
