package main

import (
	"os"
	"strconv"
	"strings"
	"testing"

	"github.com/microsoft/typescript-go/internal/core"
)

func TestCheckerPool(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/pool.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			a := strings.Fields(row)
			roots, err := strconv.Atoi(a[0])
			if err != nil {
				t.Fatal(err)
			}
			cpus, err := strconv.Atoi(a[1])
			if err != nil {
				t.Fatal(err)
			}
			var opts core.CompilerOptions
			custom := 3
			if a[2] == "explicit" {
				opts.Checkers = &custom
			}
			before := opts.Checkers
			restore := tuneCheckerPool(&opts, roots, cpus, a[2] == "reference", a[2] == "limited")
			if a[2] == "normal" && a[0] != "127" && a[1] != "3" {
				if opts.Checkers == nil || *opts.Checkers != 6 {
					t.Fatal("expected six checkers")
				}
			} else if opts.Checkers != before || custom != 3 {
				t.Fatal("changed default or explicit count")
			}
			restore()
			if opts.Checkers != before || custom != 3 {
				t.Fatal("leaked compiler setting")
			}
		})
	}
}
