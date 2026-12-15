package main

import (
	"fmt"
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

func TestFloatingPromiseContextualFastPaths(t *testing.T) {
	text := `
export type ProtoOf<T> = {
  [K in keyof T]?: (T[K] extends (...args: infer A) => infer R ? (...args: A) => R : T[K]) | undefined;
} & ThisType<T>;
export interface Reg {
  add(x: unknown): this;
  addAsync(x: unknown): Promise<void>;
}
export interface Payload {
  issues: string[];
  save(): Promise<void>;
}
export interface Target {
  _zod: { parse: (payload: Payload) => void };
  register<R extends Reg>(reg: R): this;
}
export interface Ctor<T> { new (): T; }
declare function make<T>(init: (inst: T) => void, proto?: ProtoOf<T>): Ctor<T>;
declare function own<T>(obj: object, key: string, val: T): T;
declare let p: Promise<number>;
export const T1: Ctor<Target> = make(
  (inst) => {
    own(inst, "a", 1);
    own(inst, "b", p);
    own(inst, "c", p.catch(() => 0));
    inst._zod.parse = (payload) => {
      payload.issues.push("x");
      payload.save();
    };
  },
  {
    register(reg) {
      reg.add(this);
      reg.addAsync(this);
      return this;
    },
  }
);
`
	t.Chdir(t.TempDir())
	writeAffected(t, "tsconfig.json", `{"compilerOptions":{"module":"esnext","strict":true,"target":"es2022","types":[]}}`)
	writeAffected(t, "index.ts", text)
	got, code := run([]string{"lint", "--json"})
	want, refCode := run([]string{"lint", "--reference", "--json"})
	if code != 1 || refCode != 1 || string(got) != string(want) {
		t.Fatalf("parity mismatch: code=%d vs %d\ngot:  %s\nwant: %s", code, refCode, got, want)
	}
	for _, snippet := range []string{"own(inst, \"b\", p)", "own(inst, \"c\", p.catch(() => 0))", "payload.save()", "reg.addAsync(this)"} {
		off := strings.Index(text, snippet)
		if off < 0 {
			t.Fatalf("snippet not found: %s", snippet)
		}
		line := 1 + strings.Count(text[:off], "\n")
		wantLine := fmt.Sprintf(`"line":%d`, line)
		if !strings.Contains(string(got), wantLine) {
			t.Fatalf("expected diagnostic at %s (%s), got: %s", wantLine, snippet, got)
		}
	}
	if strings.Count(string(got), "no-floating-promises") != 4 {
		t.Fatalf("expected 4 floating promise diagnostics, got: %s", got)
	}
}

func TestFloatingPromiseFastPathCounterexamples(t *testing.T) {
	cases := []struct {
		name      string
		code      string
		wantCount int
	}{
		{
			name: "explicit-this-param",
			code: `declare function id<T>(this: void, x: T, ignored: number): T;
id(Promise.resolve(), 0);
`,
			wantCount: 1,
		},
		{
			name: "shadowed-param",
			code: `interface A { run(): void; }
declare function use<T>(cb: (x: T) => void): void;
use<A>(x => { { const x = { run: async () => 0 }; x.run(); } });
`,
			wantCount: 1,
		},
		{
			name: "narrowed-param",
			code: `interface A { run(): void; }
interface B extends A { run(): Promise<void>; }
declare function isB(x: A): x is B;
declare function use<T>(cb: (x: T) => void): void;
use<A>(x => { if (isB(x)) x.run(); });
`,
			wantCount: 1,
		},
		{
			name: "contextual-var-with-other-arg",
			code: `interface A { run(): void; }
interface B extends A { run(): Promise<void>; }
interface Ret<T> { v: T; }
declare function use<T>(cb: (x: T) => void, value: T): Ret<T>;
declare const b: B;
export const r: Ret<A> = use(x => { x.run(); }, b);
`,
			wantCount: 1,
		},
		{
			name: "user-defined-partial-wrapper",
			code: `export interface P { run(): void; }
export interface Q { run(): Promise<void>; }
export interface X { reg(p: P): void; }
type Partial<T> = { [K in keyof T]: (p: Q) => void };
declare function use<T>(m: Partial<T>): void;
use<X>({ reg(p) { p.run(); } });
`,
			wantCount: 1,
		},
		{
			name: "augmented-number-thenable",
			code: `interface Number { then(cb: () => void): void; }
declare function n(): number;
n();
`,
			wantCount: 1,
		},
		{
			name: "augmented-number-identity-literal",
			code: `interface Number { then(cb: () => void): void; }
function id<T>(x: T): T { return x; }
id(0);
`,
			wantCount: 1,
		},
		{
			name: "instantiation-expression-identity",
			code: `function id<T>(x: T): T { return x; }
const f = id<Promise<number> | number>;
f(1);
`,
			wantCount: 1,
		},
		{
			name: "generic-target-type-arg-erasure",
			code: `interface Safe { run(): void; }
interface Evil { run(): Promise<void>; }
interface Api<U extends Safe> { api: U; }
declare function call<T>(fn: (x: T) => void): void;
call<Api<Evil>>((x) => { x.api.run(); });
`,
			wantCount: 1,
		},
		{
			name: "leading-this-and-spread-misalignment",
			code: `interface Safe { run(): void; }
interface Evil { run(): Promise<void>; }
declare function call<S, T>(this: void, first: (p: S) => void, second: (p: T) => void): void;
call<Safe, Evil>(() => {}, (p) => { p.run(); });
declare function withThis<S, T>(cb: (this: Safe, p: T) => void): void;
withThis<Safe, Evil>(function (p) { p.run(); });
declare function spreadCall<S, T>(a: string, cb1: (p: S) => void, cb2: (p: T) => void): void;
const prefix: [string, (p: Safe) => void] = ["a", () => {}];
spreadCall<Safe, Evil>(...prefix, (p) => { p.run(); });
`,
			wantCount: 3,
		},
		{
			name: "non-preserving-ret-alias-and-spread",
			code: `interface Safe { run(): void; }
interface Evil { run(): Promise<void>; }
type Ret<X> = { ok: true };
declare function make<T = Evil>(cb: (p: T) => void): Ret<T>;
export const r1: Ret<Safe> = make((p) => { p.run(); });
interface Box<X> { v: X; }
declare function make2<T>(cb: (p: T) => void, n: number, val: T): Box<T>;
declare const rest: [number, Evil];
export const r2: Box<Safe> = make2((p) => { p.run(); }, ...rest);
`,
			wantCount: 1,
		},
		{
			name: "assertion-call-on-member",
			code: `interface Safe { run(): void; }
interface Evil extends Safe { run(): Promise<void>; }
interface Box { sub: Safe; }
function assertEvil(x: Safe): asserts x is Evil { void x; }
declare function use<T>(fn: (p: T) => void): void;
use<Box>((p) => { assertEvil(p.sub); p.sub.run(); });
`,
			wantCount: 1,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Chdir(t.TempDir())
			writeAffected(t, "tsconfig.json", `{"compilerOptions":{"module":"esnext","strict":true,"target":"es2022","types":[]}}`)
			writeAffected(t, "index.ts", tc.code)
			got, code := run([]string{"lint", "--json"})
			want, refCode := run([]string{"lint", "--reference", "--json"})
			if code != refCode || string(got) != string(want) {
				t.Fatalf("parity mismatch: code=%d vs %d\ngot:  %s\nwant: %s", code, refCode, got, want)
			}
			if gotCount := strings.Count(string(got), "no-floating-promises"); gotCount != tc.wantCount {
				t.Fatalf("expected %d no-floating-promises, got %d: %s", tc.wantCount, gotCount, got)
			}
		})
	}
}

func TestLintRoots(t *testing.T) {
	data, err := os.ReadFile("../../../verification/pict/roots.tsv")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		t.Run(row, func(t *testing.T) {
			f := strings.Fields(row)
			t.Chdir(t.TempDir())
			count := int(f[0][0] - '0')
			writeAffected(t, "tsconfig.json", `{"compilerOptions":{"module":"esnext","strict":true,"target":"es2022","types":[]}}`)
			for i := 1; i < count; i++ {
				writeAffected(t, string(rune('a'+i))+".ts", "export interface Data {n:number}")
			}
			writeAffected(t, "z.ts", map[string]string{"exports": "export {Thing} from './dep'; export const mode='on';", "nested": "export function fire(){if(true){Promise.resolve()}}", "debugger": "export const f=()=>{debugger;}", "syntax": "export const bad = ;"}[f[2]])
			args := []string{"lint", "--json"}
			if f[1] == "floating" {
				args = append(args, "--rule", "no-floating-promises")
			}
			var stats, ref moduleStats
			got, code := runStats(args, &stats)
			want, status := runStats(append(args, "--reference"), &ref)
			if code != status || string(got) != string(want) {
				t.Fatalf("%s vs %s", got, want)
			}
			eligible := count <= 4 && (f[2] == "exports" || f[2] == "debugger" && f[1] == "floating")
			if (stats.SyntaxOnly == count) != eligible || ref.SyntaxOnly != 0 {
				t.Fatal(stats, ref)
			}
		})
	}
}

func TestLintRootSize(t *testing.T) {
	t.Chdir(t.TempDir())
	writeAffected(t, "tsconfig.json", `{"compilerOptions":{"target":"es2022","types":[]}}`)
	const source = "export interface Options {enabled:boolean}"
	for _, size := range []int{128<<10 - 1, 128 << 10, 128<<10 + 1, 128<<10 + 2} {
		writeAffected(t, "input.ts", source+strings.Repeat(" ", size-len(source)))
		var stats moduleStats
		got, status := runStats([]string{"lint", "--json"}, &stats)
		if status != 0 || (stats.SyntaxOnly == 1) != (size <= 128<<10) {
			t.Fatal(size, stats, string(got))
		}
	}
}

func TestLintRootReplay(t *testing.T) {
	t.Chdir(t.TempDir())
	writeAffected(t, "tsconfig.json", `{"compilerOptions":{"target":"es2022","types":[]},"files":["input.ts"]}`)
	args := []string{"lint", "--json", "--cache-dir", t.TempDir()}
	base := "export interface Options {enabled:boolean}"
	for _, source := range []string{base, base + "; export function f(){Promise.resolve()}", base} {
		writeAffected(t, "input.ts", source)
		got, status := runStats(args, &moduleStats{})
		want, rc := runStats([]string{"lint", "--json", "--reference"}, &moduleStats{})
		if string(got) != string(want) || status != rc || (status == 1) != (source != base) {
			t.Fatalf("%s vs %s", got, want)
		}
	}
}
