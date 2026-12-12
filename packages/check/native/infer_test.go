package main

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/microsoft/typescript-go/internal/bundled"
	"github.com/microsoft/typescript-go/internal/compiler"
	"github.com/microsoft/typescript-go/internal/core"
	"github.com/microsoft/typescript-go/internal/tsoptions"
	"github.com/microsoft/typescript-go/internal/vfs/osvfs"
)

func inferFixture(t *testing.T, text string, extra string, accepted bool, names ...string) {
	t.Helper()
	dir := filepath.ToSlash(t.TempDir())
	path := dir + "/tsconfig.json"
	name := "a.ts"
	if len(names) > 0 {
		name = names[0]
	}
	for file, body := range map[string]string{path: `{"compilerOptions":{"strict":true,"noEmit":true,"types":[],"skipLibCheck":true,"jsx":"preserve","module":"esnext","moduleResolution":"bundler","target":"es2022"` + extra + `},"files":["z.ts","` + name + `"]}`, dir + "/z.ts": "export const x: number = false;", dir + "/" + name: text} {
		if err := os.WriteFile(file, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	host := compiler.NewCachedFSCompilerHost(dir, bundled.WrapFS(osvfs.FS()), bundled.LibPath(), nil, nil, nil)
	cfg, errors := tsoptions.GetParsedCommandLineOfConfigFile(path, &core.CompilerOptions{NoEmit: core.TSTrue}, nil, host, nil)
	if len(errors) > 0 || len(cfg.Errors) > 0 {
		t.Fatal(errors, cfg.Errors)
	}
	got, ok := inferProject(cfg, host.FS())
	if ok != accepted || !ok && got != nil {
		t.Fatalf("accepted=%v for %q, %q, got %v", ok, text, extra, got)
	}
	if ok {
		want := request{cwd: dir, project: path, mode: "check", reference: true}.analyze(osvfs.FS())
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("got %#v, want %#v", got, want)
		}
	}
}

func TestInferProject(t *testing.T) {
	var b strings.Builder
	n := 0
	for _, value := range []string{"42", "'🐈'", "true"} {
		for _, annotation := range []string{"number", "string", "boolean"} {
			for _, ref := range []bool{false, true} {
				rhs := value
				if ref {
					rhs = fmt.Sprintf("source%d", n)
					fmt.Fprintf(&b, "export const %s = %s; ", rhs, value)
				}
				fmt.Fprintf(&b, "export const result%d: %s = %s;\n", n, annotation, rhs)
				n++
			}
		}
	}
	b.WriteString("export const x: number = 0, y: string = x, z: number = y;")
	inferFixture(t, b.String(), "", true)
}

func TestInferFallback(t *testing.T) {
	inferFixture(t, "export const x=0 as const", "", true)
	for _, text := range []string{
		"",
		"const x=1",
		"export const x=1,",
		"export const x = f()",
		"export const x=1,x=2",
		"export const x=y,y=1",
		"export const x=x",
		"export const x: any=1",
		"export const arguments=1",
		"export const eval=1",
		"export const await=1",
		`export const x="\uZ"`,
		"export let x=1",
		"export const x=01",
		"export const x=;",
		"export const x=0 as string",
		"// @ts-ignore\nexport const x:number='a'",
		"/// <reference path='other.ts'/>\nexport const x=1",
	} {
		inferFixture(t, text, "", false)
	}
	inferFixture(t, "export const x=1", `,"noCheck":true`, false)
	for _, name := range []string{"a.d.ts", "a.d.css.ts", "a.tsx"} {
		inferFixture(t, "export const x=1", "", false, name)
	}
}
