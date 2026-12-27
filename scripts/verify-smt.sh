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
    out=$(shasum -a 256) || return 1
    digest=${out%% *}
  elif command -v sha256sum >/dev/null 2>&1; then
    out=$(sha256sum) || return 1
    digest=${out%% *}
  else
    out=$(openssl dgst -sha256) || return 1
    digest=${out##* }
  fi
  [ "${#digest}" -eq 64 ] || return 1
  case "$digest" in
    *[!0123456789abcdef]*) return 1 ;;
  esac
  printf '%s\n' "$digest"
}

# Compare the production candidates before consulting any cached theorem.
python3 - <<'PY'
import ast
import ctypes
import platform
import subprocess
import tempfile
import re
from pathlib import Path

source = Path("native/compiler/analyzer.c").read_text()
model = Path("verification/smt/verify_analyzer_simd.smt2").read_text()
source = re.sub(r"/\*.*?\*/|//[^\n]*", "", source, flags=re.S)
model = re.sub(r";[^\n]*", "", model)
bodies = re.findall(r"static inline unsigned an_simd_body_run\([^{]+\{(.*?)^\}", source, re.S | re.M)
neon, = (b for b in bodies if "vld1q_u8" in b)
scalar, = (b for b in bodies if "uint8_t n =" in b)

def check(name, actual, expected):
    if actual != expected:
        raise SystemExit(f"analyzer.c {name} mismatch: C={actual}, SMT={expected}")

def definition(name):
    return model.split("(define-fun " + name + " ", 1)[1].split("\n(", 1)[0]

# Match whole NEON updates, including the shared first byte in fu/fo.
eq = r"vceqq_u8\(v%d,vdupq_n_u8\('([a-z])'\)\)"
second = eq % 1
update = (r"vorrq_u8\(hits,vandq_u8\(" + eq % 0 + ",(?:" + second +
          r"|vorrq_u8\(" + second + "," + second + r"\))\)\)")
base, extra = re.sub(r"\s+", "", neon).split("if(check_cjs){")
# Pin the data flow around the modeled per-byte updates and first-hit reduction.
setup = """
  const uint8x16_t v0 = vld1q_u8(p);
  const uint8x16_t v1 = vld1q_u8(p + 1);
  const uint8x16_t lo_tbl = vld1q_u8(is_tsx ? an_struct_lo_tsx : an_struct_lo);
  const uint8x16_t hi_tbl = vld1q_u8(an_hi_bits);
  const uint8x16_t lo = vqtbl1q_u8(lo_tbl, vandq_u8(v0, vdupq_n_u8(0x0FU)));
  const uint8x16_t hi = vqtbl1q_u8(hi_tbl, vshrq_n_u8(v0, 4));
  uint8x16_t hits = vorrq_u8(vtstq_u8(lo, hi), vcgeq_u8(v0, vdupq_n_u8(0x80U)));
"""
reduction = """
  const uint64_t mask = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(hits), 4)), 0);
  return mask ? (unsigned)(__builtin_ctzll(mask) >> 2) : 16U;
"""
prefix = "".join(setup.split())
check("NEON loads and table selection", base[:len(prefix)], prefix)
base = base[len(prefix):]
extra, tail = extra.split("}", 1)
check("NEON lane reduction", tail, "".join(reduction.split()))
plain, conditional = re.sub(r"\s+", "", scalar).split("if(check_cjs&&")
if not plain.startswith("for(unsignedi=0;i<16U;i++){uint8_tc=p[i];uint8_tn=p[i+1U];"):
    raise SystemExit("analyzer.c scalar lane iteration or load offset changed")
# The pair sets alone cannot distinguish a disjunction from a conjunction.
esm_condition = "if ((c == 'i' && n == 'm') || (c == 'f' && (n == 'u' || n == 'o')) || (c == 'a' && n == 's')) return i;"
if not plain.endswith("".join(esm_condition.split())):
    raise SystemExit("analyzer.c scalar im/fu/fo/as disjunction changed")
cjs_condition = "((c == 'r' && n == 'e') || (c == 'm' && n == 'o') || (c == 'e' && n == 'x'))) { return i; }"
if not conditional.startswith("".join(cjs_condition.split())):
    raise SystemExit("analyzer.c scalar re/mo/ex disjunction changed")
for mode, vector, fallback in [("esm", base, plain), ("cjs", extra, conditional)]:
    pairs = set()
    expressions = re.findall(r"hits=([^;]+);", vector)
    check("NEON updates", vector, "".join("hits=" + e + ";" for e in expressions))
    for expr in expressions:
        match = re.fullmatch(update, expr)
        if not match:
            raise SystemExit("Unrecognized analyzer.c NEON update: " + expr)
        first, *tails = match.groups()
        pairs.update(first + t for t in tails if t)
    terms = re.findall(r"\(and \(= b0 #x(..)\) \(= b1 #x(..)\)\)", definition("neon_bigram_" + mode))
    check("NEON " + mode, pairs, {bytes.fromhex(a+b).decode() for a,b in terms})
    terms = re.findall(r"c=='([a-z])'&&\(?(n=='[a-z]'(?:\|\|n=='[a-z]')*)", fallback)
    pairs = {a+b for a, tails in terms for b in re.findall("'([a-z])'", tails)}
    literals = re.findall(r"\(= pair #x(....)\)", definition("scalar_bigram_" + mode))
    check("scalar " + mode, pairs, {bytes.fromhex(x).decode() for x in literals})

chars = re.findall(r"c==('(?:\\.|[^'])')(?!&&)", plain)
check("scalar punctuation", {ord(ast.literal_eval(x)) for x in chars},
      {int(x, 16) for x in re.findall(r"\(= b #x(..)\)", definition("scalar_struct"))} | {0x3c})
if "is_tsx&&c=='<'" not in plain or "c>=0x80U" not in plain:
    raise SystemExit("analyzer.c TSX or non-ASCII stop condition changed")

def table(name):
    body = source.split("an_" + name + "[16] = {", 1)[1].split("}", 1)[0]
    values = []
    for entry in body.replace("U", "").split(","):
        if entry.strip():
            value = 0
            for term in entry.split("|"):
                bits = term.strip().strip("()").split("<<")
                value |= int(bits[0], 0) << (int(bits[1]) if len(bits) == 2 else 0)
            values.append(value)
    return values

for name, default in [("hi_bits", 255), ("struct_lo", 0), ("struct_lo_tsx", 0)]:
    if name != "struct_lo_tsx":
        expected = [default] * 16
    for index, value in re.findall(r"\(ite \(= \w+ #x(..)\) #x(..)", definition(name)):
        expected[int(index, 16)] = int(value, 16)
    check(name, table(name), expected)

# Run the production scalar body everywhere and compare both paths on NEON hosts.
unit = "#include <stdint.h>\n#include <stdbool.h>\n"
signature = re.search(r"unsigned an_simd_body_run\([^{]+", source)[0]
unit += signature.replace("an_simd_body_run", "scalar_run") + "{" + scalar + "}\n"
scans = ["scalar_run"]
if platform.machine().lower() in ("arm64", "aarch64"):
    unit += "#include <arm_neon.h>\n"
    for name in ("hi_bits", "struct_lo", "struct_lo_tsx"):
        unit += re.search(r"static const uint8_t an_" + name + r"\[16\] = \{[^}]+\};", source)[0] + "\n"
    unit += signature + "{" + neon + "}"
    scans.append("an_simd_body_run")
with tempfile.TemporaryDirectory() as directory:
    lib = str(Path(directory) / "scan.so")
    subprocess.run(["cc", "-shared", "-fPIC", "-O2", "-x", "c", "-", "-o", lib],
                   input=unit, text=True, check=True)
    library = ctypes.CDLL(lib)
    for name in scans:
        scan = getattr(library, name)
        scan.argtypes = [ctypes.c_char_p, ctypes.c_bool, ctypes.c_bool]
        scan.restype = ctypes.c_uint
        stops = b"()[]{}'\"`/?:\x80\xc2\xe2"
        for lane in range(16):
            for token, cjs, tsx, stop in [(b"<", False, True, lane), (b"<", False, False, 16),
                                          (b";", False, False, 16),
                                          *((bytes([byte]), False, False, lane) for byte in stops),
                                          *((pair, True, False, lane) for pair in (b"re", b"mo", b"ex")),
                                          *((pair, False, False, lane) for pair in (b"cl", b"im", b"fu", b"fo", b"as"))]:
                data = (b"x" * lane + token).ljust(17, b"x")
                check(f"{name} {token} lane {lane}", scan(data, cjs, tsx), stop)
PY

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

  logf="${tmp}/${idx}_${key}.log"
  rcf="${tmp}/${idx}_${key}.rc"
  digest=$(
    hash_input="${tmp}/${idx}_${key}.input"
    trap 'rm -f "$hash_input"' EXIT
    {
      printf 'z3=%s\nkey=%s\nexpected=%s\n' "$Z3_VER" "$key" "$expected" || exit 1
      cat "$file" || exit 1
      if [ "$key" = analyzer_simd ]; then cat native/compiler/analyzer.c || exit 1; fi
    } >"$hash_input" || exit 1
    sha256_stdin <"$hash_input" || exit 1
  ) || {
    printf '%s FAILED (SHA-256 cache key)\n' "$label" >"$logf"
    echo 1 >"$rcf"
    return 0
  }
  short_dig=$(printf '%.12s' "$digest")
  stamp="${CACHE_DIR}/${key}_${digest}.ok"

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
