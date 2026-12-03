#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

z3=${Z3_EXE:-$(command -v z3 2>/dev/null || true)}
if [ -z "$z3" ]; then
  echo "z3 not found in PATH (install via 'brew install z3' or 'apt-get install z3')" >&2
  exit 1
fi

printf '[z3] tmt_simd_scan.h NEON & SSE2 == scalar equivalence ... '
out=$("$z3" verification/smt/verify_simd_equiv.smt2 2>&1)
unsat_count=$(printf '%s\n' "$out" | grep -c '^unsat$' || true)
other_count=$(printf '%s\n' "$out" | grep -cv '^unsat$' || true)

if [ "$unsat_count" -ne 5 ] || [ "$other_count" -ne 0 ]; then
  echo "FAILED"
  printf '%s\n' "$out" >&2
  exit 1
fi

echo "OK (5/5 theorems unsat)"
