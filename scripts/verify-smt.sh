#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

no_cache=${PULSEC_VERIFY_NOCACHE:-0}
for arg in "$@"; do
  case "$arg" in
    --no-cache|--force) no_cache=1 ;;
    *)
      echo "Unknown option: $arg (supported: --no-cache)" >&2
      exit 1
      ;;
  esac
done

z3=${Z3_EXE:-$(command -v z3 2>/dev/null || true)}
if [ -z "$z3" ]; then
  echo "z3 not found in PATH (install via 'brew install z3' or 'apt-get install z3')" >&2
  exit 1
fi

sha256_stdin() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum | awk '{print $1}'
  else
    openssl dgst -sha256 | awk '{print $NF}'
  fi
}

Z3_VER=$("$z3" --version 2>/dev/null | head -n 1 || echo unknown)
CACHE_DIR="build/smt-cache"
mkdir -p "$CACHE_DIR"
tmp=$(mktemp -d "${CACHE_DIR}/run.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

run_smt_bg() {
  idx=$1
  key=$2
  label=$3
  file=$4
  expected=$5

  digest=$(
    {
      printf 'z3=%s\nkey=%s\nexpected=%s\n' "$Z3_VER" "$key" "$expected"
      cat "$file"
    } | sha256_stdin
  )
  short_dig=$(printf '%.12s' "$digest")
  stamp="${CACHE_DIR}/${key}_${digest}.ok"
  logf="${tmp}/${idx}_${key}.log"
  rcf="${tmp}/${idx}_${key}.rc"

  # Drop one NEON candidate at a time, preserving other bits in shared slots.
  if [ "$key" = analyzer_simd ]; then
    while IFS="|" read -r candidate pattern replacement; do
      sed "s/$pattern/$replacement/" "$file" >"$tmp/no-$candidate.smt2"
      if ! negative=$("$z3" "$tmp/no-$candidate.smt2" 2>&1) ||
         [ "$(printf '%s\n' "$negative" | grep -cx sat || true)" -ne "$expected" ] ||
         printf '%s\n' "$negative" | grep -qvx sat; then
        printf 'Missing %s must yield %s counterexamples, got %s\n' "$candidate" "$expected" "$negative" >"$logf"
        echo 1 >"$rcf"
        return 0
      fi
    done <<'MUTATIONS'
im|(and (= b0 #x69) (= b1 #x6d))|false
fu|(and (= b0 #x66) (= b1 #x75))|false
fo|(and (= b0 #x66) (= b1 #x6f))|false
as|(and (= b0 #x61) (= b1 #x73))|false
cl|(and (= b0 #x63) (= b1 #x6c))|false
lparen|#x08) #x04|#x08) #x00
rparen|#x09) #x04|#x09) #x00
colon|#x0a) #x08|#x0a) #x00
lbracket|#x0b) #xa0|#x0b) #x80
rbracket|#x0d) #xa0|#x0d) #x80
question|#x0f) #x0c|#x0f) #x04
MUTATIONS
  fi

  if [ "$no_cache" = "0" ] && [ -f "$stamp" ]; then
    printf '[z3 %d/4] %-56s CACHED (%s)\n' "$idx" "$label" "$short_dig" >"$logf"
    echo 0 >"$rcf"
    return 0
  fi

  t0=$(date +%s)
  out=$("$z3" "$file" 2>&1) || {
    {
      printf '[z3 %d/4] %-56s FAILED\n' "$idx" "$label"
      printf '%s\n' "$out"
    } >"$logf"
    echo 1 >"$rcf"
    return 0
  }
  unsat_count=$(printf '%s\n' "$out" | grep -c '^unsat$' || true)
  other_count=$(printf '%s\n' "$out" | grep -cv '^unsat$' || true)
  if [ "$unsat_count" -ne "$expected" ] || [ "$other_count" -ne 0 ]; then
    {
      printf '[z3 %d/4] %-56s FAILED (got %s unsat, %s other)\n' "$idx" "$label" "$unsat_count" "$other_count"
      printf '%s\n' "$out"
    } >"$logf"
    echo 1 >"$rcf"
    return 0
  fi
  t1=$(date +%s)
  dt=$((t1 - t0))
  rm -f "${CACHE_DIR}/${key}_"*.ok
  printf 'ok\n' >"$stamp"
  printf '[z3 %d/4] %-56s OK (%s/%s theorems unsat, %ss)\n' "$idx" "$label" "$expected" "$expected" "$dt" >"$logf"
  echo 0 >"$rcf"
}

run_smt_bg 1 "simd_scan" "tmt_simd_scan.h NEON & SSE2 == scalar equivalence" "verification/smt/verify_simd_equiv.smt2" 7 &
p1=$!
run_smt_bg 2 "analyzer_simd" "analyzer.c NEON nibble-table + bigram == scalar equivalence" "verification/smt/verify_analyzer_simd.smt2" 4 &
p2=$!
run_smt_bg 3 "define_precedence" "minifier define replacement operator precedence" "verification/smt/DefinePrecedence.smt2" 2 &
p3=$!
run_smt_bg 4 "lint_match" "lint pattern masks" "verification/smt/lint-match.smt2" 1 &
p4=$!

wait "$p1" || true
wait "$p2" || true
wait "$p3" || true
wait "$p4" || true

failed=0
for idx in 1 2 3 4; do
  for lf in "${tmp}/${idx}_"*.log; do
    cat "$lf"
  done
  for rf in "${tmp}/${idx}_"*.rc; do
    if [ "$(cat "$rf")" != "0" ]; then
      failed=1
    fi
  done
done

if [ "$failed" != "0" ]; then
  echo "Z3 SMT verification FAILED." >&2
  exit 1
fi
