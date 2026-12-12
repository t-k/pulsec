package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMatrix(t *testing.T) {
	table, err := os.ReadFile("../../../verification/pict/native.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(table)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			fields := strings.Fields(row)
			mode, ext, cache, input := fields[0], fields[1], fields[2], fields[3]
			dir := t.TempDir()
			source := "const x:number=1"
			if input == "broken" {
				source = "const = ;"
			} else if input == "issue" {
				source = "const x:number='s'; Promise.resolve();"
			}
			config := filepath.Join(dir, "tsconfig.json")
			file := filepath.Join(dir, "index."+ext)
			for path, body := range map[string]string{config: `{"compilerOptions":{"strict":true,"noEmit":true,"types":[],"skipLibCheck":true,"jsx":"preserve"}}`, file: source} {
				if err := os.WriteFile(path, []byte(body), 0600); err != nil {
					t.Fatal(err)
				}
			}
			args := []string{mode, "-p", config, "--json"}
			if cache == "on" {
				args = append(args, "--cache-dir", filepath.Join(dir, "cache"))
			}
			for range 2 {
				output, status := run(args)
				var ds []report
				if err := json.Unmarshal(output, &ds); err != nil {
					t.Fatalf("%s %v", output, err)
				}
				if input == "clean" {
					if status != 0 || len(ds) != 0 {
						t.Fatal(string(output))
					}
				} else {
					if status != 1 || len(ds) == 0 || ds[0].Line != 1 {
						t.Fatal(string(output))
					}
					if input == "issue" && ((mode == "check" && ds[0].Code != 2322) || (mode == "lint" && ds[0].RuleID != "no-floating-promises")) {
						t.Fatal(string(output))
					}
				}
			}
		})
	}
}

func TestDefaultProject(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	if err := os.WriteFile("tsconfig.json", []byte(`{"files":["a.ts"]}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("a.ts", []byte("'😀'; debugger;"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, project := range []string{".", "tsconfig.json"} {
		out, status := run([]string{"lint", "-p", project, "--json", "--rule", "no-debugger"})
		if status != 1 || !strings.Contains(string(out), `"column":7`) {
			t.Fatal(string(out))
		}
	}
}
