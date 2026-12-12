package main

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/bundled"
	"github.com/microsoft/typescript-go/internal/compiler"
	"github.com/microsoft/typescript-go/internal/core"
	"github.com/microsoft/typescript-go/internal/tsoptions"
	"github.com/microsoft/typescript-go/internal/vfs/osvfs"
)

func lintTestProgram(t *testing.T, text string) (*compiler.Program, *ast.SourceFile) {
	t.Helper()
	dir := filepath.ToSlash(t.TempDir())
	name := dir + "/input.ts"
	if err := os.WriteFile(name, []byte(text), 0600); err != nil {
		t.Fatal(err)
	}
	program := compiler.NewProgram(compiler.ProgramOptions{
		Config: &tsoptions.ParsedCommandLine{ParsedConfig: &tsoptions.ParsedOptions{
			FileNames:       []string{name},
			CompilerOptions: &core.CompilerOptions{Target: core.ScriptTargetESNext, Strict: core.TSTrue},
		}},
		Host: compiler.NewCompilerHost(dir, bundled.WrapFS(osvfs.FS()), bundled.LibPath(), nil, nil, nil),
	})
	file := program.GetSourceFile(name)
	if file == nil {
		t.Fatal("missing file")
	}
	if ds := program.GetSyntacticDiagnostics(t.Context(), file); len(ds) > 0 {
		t.Fatalf("syntax errors: %v", ds)
	}
	return program, file
}

func TestLintFileMatrix(t *testing.T) {
	// Pairwise value, usage and rule selection, with the default path seeded.
	for _, row := range [][3]string{
		{"promise", "bare", "both"},
		{"promise", "discard", "floating"},
		{"number", "bare", "debugger"},
		{"union", "assign", "debugger"},
		{"number", "discard", "debugger"},
		{"union", "bare", "floating"},
		{"number", "assign", "both"},
		{"union", "discard", "both"},
		{"promise", "assign", "debugger"},
		{"number", "assign", "floating"},
	} {
		t.Run(strings.Join(row[:], "-"), func(t *testing.T) {
			kind := map[string]string{"promise": "Promise<number>", "number": "number", "union": "Promise<number>|undefined"}[row[0]]
			use := map[string]string{"bare": "v;", "discard": "void v;", "assign": "let y; y=v;"}[row[1]]
			program, file := lintTestProgram(t, "declare const v:"+kind+"; function f(){debugger; "+use+"}")
			check, release := program.GetTypeCheckerForFile(t.Context(), file)
			defer release()
			debug, typed := row[2] != "floating", row[2] != "debugger"
			if !typed {
				check = nil
			}
			var actual, want []string
			if debug {
				want = append(want, "no-debugger")
			}
			if typed && row[0] != "number" && row[1] == "bare" {
				want = append(want, "no-floating-promises")
			}
			lintFile(check, file, debug, typed, func(n *ast.Node, rule, message string) {
				if message == "" {
					t.Error("empty message")
				}
				actual = append(actual, rule)
			})
			if !slices.Equal(actual, want) {
				t.Fatalf("got %v, want %v", actual, want)
			}
		})
	}
}

func TestFloatingPromise(t *testing.T) {
	text := `
declare let p:Promise<number>;
declare let u:number|Promise<string>;
declare let tuple:[string, Promise<string>];
declare let thenable:{then(cb:()=>void):void};
declare let plain:{then(n:number):void};
declare let obj:{finally():Promise<void>; catch(fn:()=>void):Promise<void>};
declare let xs:Promise<number>[];
p;
(p);
p.then(x=>x);
p.then(x=>x,console.error);
p.catch(console.error);
p.catch(undefined);
p.finally(()=>{});
p.catch(console.error).finally(()=>{});
obj.finally();
obj.catch(()=>{});
xs;
tuple;
thenable;
plain;
u;
void p;
p=Promise.resolve(0);
true?p:1;
false||p;
(p,0);
async function run(){ await p; p.catch(); }
`
	program, file := lintTestProgram(t, text)
	c, release := program.GetTypeCheckerForFile(t.Context(), file)
	defer release()
	var got []string
	lintFile(c, file, false, true, func(n *ast.Node, rule, message string) {
		if rule != "no-floating-promises" || message != "Handle this promise or explicitly discard it with void." {
			t.Errorf("unexpected rule/message %q %q", rule, message)
		}
		got = append(got, strings.TrimSpace(text[n.Pos():n.End()]))
	})
	want := []string{"p;", "(p);", "p.then(x=>x);", "p.catch(undefined);", "p.finally(()=>{});", "obj.finally();", "obj.catch(()=>{});", "xs;", "tuple;", "thenable;", "u;", "true?p:1;", "false||p;", "(p,0);", "p.catch();"}
	if !slices.Equal(got, want) {
		t.Errorf("got %q, want %q", got, want)
	}
}
