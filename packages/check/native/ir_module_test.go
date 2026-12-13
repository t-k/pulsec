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
