#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

pal=${PAL_EXE:-$(command -v pal 2>/dev/null || echo "$HOME/.local/share/toolchains/pal/target/release/pal")}
pal_root=${PAL_ROOT:-"$HOME/.local/share/toolchains/pal"}
fstar=${FSTAR_EXE:-$(command -v fstar.exe 2>/dev/null || echo docs.local/toolchains/fstar/bin/fstar.exe)}

if [ ! -x "$pal" ]; then
  echo "pal binary not found (checked PAL_EXE / PATH / $HOME/.local/share/toolchains/pal/target/release/pal)" >&2
  exit 1
fi
if [ ! -d "$pal_root/pulse" ]; then
  echo "PAL pulse library directory not found at $pal_root/pulse" >&2
  exit 1
fi

cache=build/pal-proof
mkdir -p "$cache"
scratch=$(mktemp -d "$cache/run.XXXXXX")
trap 'rm -rf "$scratch"' EXIT

verify_kernel() {
  label=$1
  src=$2
  shift 2
  out="$scratch/$label"
  mkdir -p "$out"
  echo "[pal] $label ($*) ..."
  only_args=""
  for fn in "$@"; do
    only_args="$only_args --only-function $fn"
  done
  # shellcheck disable=SC2086
  "$pal" -q --portable -Inative/compiler -Inative/runtime -DC2PULSE -DTMT_SCALAR_SCANS $only_args "$src" -o "$out"
  for fn in "$@"; do
    verified=0
    for fst in "$out/Func_${fn}.fst" "$out/FuncImpl_${fn}.fst"; do
      if [ -f "$fst" ]; then
        "$fstar" --report_assumes error --z3rlimit 30 --warn_error -241-247-271-288 \
          --include "$pal_root/pulse" --include "$out" \
          --cache_checked_modules --cache_dir "$cache" "$fst"
        verified=1
      fi
    done
    if [ "$verified" -eq 0 ]; then
      echo "[pal] ERROR: no generated .fst found for function '$fn' in $out" >&2
      ls -la "$out" >&2
      exit 1
    fi
  done
  echo "[pal] $label ... OK"
}

# 1. source-map.h: UTF-16 code unit classification & line terminator width
printf '#include "source-map.h"\n' > "$scratch/source_map_pal.c"
verify_kernel "source-map.h" "$scratch/source_map_pal.c" tmt_map_units tmt_map_terminator

# 2. dts.c: RFC 3629 UTF-8 validator (unbounded memory safety & bounds)
verify_kernel "dts.c" "native/compiler/dts.c" tmt_dts_utf8_step tmt_dts_valid_utf8

# 3. dts-verify.h: 1-pass syntax verifier step budget & whitespace scanner
printf '#include "dts-verify.h"\n' > "$scratch/dts_verify_pal.c"
verify_kernel "dts-verify.h" "$scratch/dts_verify_pal.c" dv_step_budget dv_skip_ws

# 4. fast-strip.c: overflow-free buffer growth & newline-preserving ASCII erasure
verify_kernel "fast-strip.c" "native/compiler/fast-strip.c" fs_next_buf_cap fs_blank_ascii_range

# 5. minifier.c: overflow-free output buffer growth contract
verify_kernel "minifier.c" "native/compiler/minifier.c" min_next_buf_cap

# 6. bundler-internal.h: hash table growth & arbitrary-width chunk bitset word count
printf '#include "bundler-internal.h"\n' > "$scratch/bundler_pal.c"
verify_kernel "bundler-internal.h" "$scratch/bundler_pal.c" bnd_next_ht_cap bnd_bitset_words bnd_ts_next_wq_cap bnd_ts_mark_live_bit

echo "All 6 C-with-PAL kernels verified successfully (unbounded F*/Pulse memory-safety & functional-contract proofs)."
