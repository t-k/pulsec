package main

import (
	"testing"
)

func TestIRVerifiedModule(t *testing.T) {
	valid := `export function check(x: string | number, flag: boolean): string {
  let out: string | number = x
  if (flag) {
    return "yes"
  }
  out = "ok"
  return out
}`
	stats, ds := moduleFixture(t, "check", "no", map[string]string{"mod.ts": valid})
	if stats.Independent != 1 || len(ds) != 0 {
		t.Fatalf("expected valid IR module to be independent with 0 diagnostics, got %+v %+v", stats, ds)
	}

	// Type mismatch on return must be declined by PulsecStmtCheck and reported by reference compiler.
	badReturn := `export function check(x: number): string {
  return x
}`
	stats, ds = moduleFixture(t, "check", "no", map[string]string{"mod.ts": badReturn})
	if stats.Independent != 0 || len(ds) == 0 {
		t.Fatalf("expected bad return to be rejected, got %+v %+v", stats, ds)
	}

	// Reassignment to const must be rejected by PulsecStmtCheck.
	badConst := `export function check(x: string): string {
  const out: string = x
  out = "nope"
  return out
}`
	stats, ds = moduleFixture(t, "check", "no", map[string]string{"mod.ts": badConst})
	if stats.Independent != 0 || len(ds) == 0 {
		t.Fatalf("expected const reassignment to be rejected, got %+v %+v", stats, ds)
	}

	// Unused local must be rejected when noUnusedLocals is enabled.
	unusedLocal := `export function check(x: string): string {
  const unused: number = 1
  return x
}`
	stats, ds = moduleFixture(t, "check", "no", map[string]string{"mod.ts": unusedLocal}, `"noUnusedLocals":true`)
	if stats.Independent != 0 || len(ds) == 0 {
		t.Fatalf("expected unused local to be rejected under noUnusedLocals, got %+v %+v", stats, ds)
	}
	stats, ds = moduleFixture(t, "check", "no", map[string]string{"mod.ts": valid}, `"noUnusedLocals":true`)
	if stats.Independent != 1 || len(ds) != 0 {
		t.Fatalf("expected valid module to pass under noUnusedLocals, got %+v %+v", stats, ds)
	}
}

func TestIRSoundnessCounterexamples(t *testing.T) {
	cases := []struct {
		name  string
		files map[string]string
	}{
		{
			name:  "f-bounded-missing-type-arg",
			files: map[string]string{"mod.ts": `export class C<T extends C> {}`},
		},
		{
			name:  "private-field-different-instantiation",
			files: map[string]string{"mod.ts": `export class C<T> { #value!: T; read<U extends C<number>>(other: U): T { return other.#value; } }`},
		},
		{
			name:  "do-while-break-join",
			files: map[string]string{"mod.ts": `export function f(x: string | number): string { do { if (typeof x === "number") break; } while (false); return x.toUpperCase(); }`},
		},
		{
			name:  "array-indexed-circular-alias",
			files: map[string]string{"mod.ts": `export type Loop = Array<Loop>[number] | string;`},
		},
		{
			name:  "uppercase-non-ascii",
			files: map[string]string{"mod.ts": `export function f(x: Uppercase<"straße">): "STRAßE" { return x; }`},
		},
		{
			name:  "date-settime-extra-arg",
			files: map[string]string{"mod.ts": `export function f() { new Date().setTime(0, 1); }`},
		},
		{
			name:  "math-readonly-const",
			files: map[string]string{"mod.ts": `export function f() { Math.E = 0; }`},
		},
		{
			name:  "shadowed-math-default-param",
			files: map[string]string{"mod.ts": `const Math = { text: (): string => "" }; export function f(x = Math.text()): void {} f(42);`},
		},
		{
			name:  "uint8array-ctor-shared-array-buffer",
			files: map[string]string{"mod.ts": `export function f(buf: SharedArrayBuffer): Uint8Array<ArrayBuffer> { const C = Uint8Array; return new C(buf); }`},
		},
		{
			name:  "bigint64array-element-type",
			files: map[string]string{"mod.ts": `export const n: number = BigInt64Array.of(1n).at(0)!;`},
		},
		{
			name: "shadowed-regexp-prop",
			files: map[string]string{
				"a.ts": `class RegExp {} export const r = { pat: new RegExp() };`,
				"b.ts": `import { r } from "./a"; export const ok = r.pat.test("x");`,
			},
		},
		{
			name:  "do-while-continue-condition",
			files: map[string]string{"mod.ts": `export function bad(x: string | null): number { do { if (x === null) continue; return 1; } while (x.length > 0); return 0; }`},
		},
		{
			name:  "uppercase-bad-constraint",
			files: map[string]string{"mod.ts": `export type BadConstraint = Uppercase<number>;`},
		},
		{
			name:  "uppercase-string-assign",
			files: map[string]string{"mod.ts": `export const badAssign: Uppercase<string> = "abc";`},
		},
		{
			name:  "f-bounded-class-invalid-arg",
			files: map[string]string{"mod.ts": `export class Box<T extends 1 | Box<1>> { val!: T; } export type Bad = Box<Box<Box<1>>>;`},
		},
		{
			name:  "array-indexed-direct-circular",
			files: map[string]string{"mod.ts": `export type Bad1 = Array<Bad1>[number];`},
		},
		{
			name:  "array-indexed-union-circular",
			files: map[string]string{"mod.ts": `export type Bad2 = Array<Bad2 | string>[number] | number;`},
		},
		{
			name:  "bigint64array-slice-not-number",
			files: map[string]string{"mod.ts": `export const n: number = BigInt64Array.of(1n).slice();`},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Chdir(t.TempDir())
			writeAffected(t, "tsconfig.json", `{"compilerOptions":{"module":"esnext","strict":true,"target":"es2022","types":[]}}`)
			for name, content := range tc.files {
				writeAffected(t, name, content)
			}
			got, code := run([]string{"check", "--json"})
			want, refCode := run([]string{"check", "--reference", "--json"})
			if code != refCode || string(got) != string(want) {
				t.Fatalf("parity mismatch: code=%d vs %d\ngot:  %s\nwant: %s", code, refCode, got, want)
			}
			if code == 0 {
				t.Fatalf("expected non-zero exit code (type error), got 0: %s", got)
			}
		})
	}
}
