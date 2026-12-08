#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

if [ -x /usr/bin/clang ]; then
  PATH="/usr/bin:$PATH"
  export PATH
fi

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

pal=${PAL_EXE:-$(command -v pal 2>/dev/null || echo "$HOME/.local/share/toolchains/pal/target/release/pal")}
pal_root=${PAL_ROOT:-"$HOME/.local/share/toolchains/pal"}
fstar=${FSTAR_EXE:-$(command -v fstar.exe 2>/dev/null || echo docs.local/toolchains/fstar/bin/fstar.exe)}
cc_pre=${CC_PRE:-$(command -v clang 2>/dev/null || command -v cc)}

if [ ! -x "$pal" ]; then
  echo "pal binary not found (checked PAL_EXE / PATH / $HOME/.local/share/toolchains/pal/target/release/pal)" >&2
  exit 1
fi
if [ ! -d "$pal_root/pulse" ]; then
  echo "PAL pulse library directory not found at $pal_root/pulse" >&2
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

sha256_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    openssl dgst -sha256 "$1" | awk '{print $NF}'
  fi
}

cache=${PAL_CACHE_DIR:-build/pal-proof}
mkdir -p "$cache"
scratch=$(mktemp -d "$cache/run.XXXXXX")
trap 'rm -rf "$scratch"' EXIT

INC="-Inative/compiler -Inative/runtime"
FSTAR_VER=$("$fstar" --version 2>/dev/null | head -n 1 || echo unknown)
PAL_ID=$(sha256_file "$pal" 2>/dev/null || echo unknown)

verify_kernel_bg() {
  idx=$1
  label=$2
  src=$3
  shift 3
  fns="$*"
  safe_label=$(printf '%s' "$label" | tr '.-' '__')
  logf="$scratch/${idx}_${safe_label}.log"
  rcf="$scratch/${idx}_${safe_label}.rc"
  mod_cache="$cache/fstar_${safe_label}"
  mkdir -p "$mod_cache"

  pp="$scratch/${idx}_${safe_label}.pp"
  pp_status=0
  # shellcheck disable=SC2086
  "$cc_pre" -E -P $INC -DC2PULSE -DTMT_SCALAR_SCANS "$src" >"$pp" 2>"${logf}.pp_err" || pp_status=$?
  if [ "$pp_status" -ne 0 ]; then
    {
      printf '[pal %d/6] %-20s FAILED (preprocess exit=%d)\n' "$idx" "$label" "$pp_status"
      cat "${logf}.pp_err"
    } >"$logf"
    rm -f "$pp" "${logf}.pp_err"
    echo "$pp_status" >"$rcf"
    return 0
  fi
  rm -f "${logf}.pp_err"

  digest=$(
    {
      printf 'v=2\npal=%s\nfstar=%s\nlabel=%s\nfns=%s\n' "$PAL_ID" "$FSTAR_VER" "$label" "$fns"
      cat "$pp"
    } | sha256_stdin
  )
  rm -f "$pp"
  short_dig=$(printf '%.12s' "$digest")
  stamp="$cache/${safe_label}_${digest}.ok"

  if [ "$no_cache" = "0" ] && [ -f "$stamp" ]; then
    printf '[pal %d/6] %-20s CACHED (%s) [%s]\n' "$idx" "$label" "$short_dig" "$fns" >"$logf"
    echo 0 >"$rcf"
    return 0
  fi

  out="$scratch/$safe_label"
  mkdir -p "$out"
  only_args=""
  for fn in "$@"; do
    only_args="$only_args --only-function $fn"
  done

  t0=$(date +%s)
  status=0
  (
    # shellcheck disable=SC2086
    "$pal" -q --portable $INC -DC2PULSE -DTMT_SCALAR_SCANS $only_args "$src" -o "$out" || exit $?
    for fn in "$@"; do
      verified=0
      for fst in "$out/Func_${fn}.fst" "$out/FuncImpl_${fn}.fst"; do
        if [ -f "$fst" ]; then
          "$fstar" --report_assumes error --z3rlimit 30 --warn_error -241-247-271-288 \
            --include "$pal_root/pulse" --include "$out" \
            --cache_checked_modules --cache_dir "$mod_cache" "$fst" || exit $?
          verified=1
        fi
      done
      if [ "$verified" -eq 0 ]; then
        echo "[pal] ERROR: no generated .fst found for function '$fn' in $out" >&2
        /bin/ls -la "$out" >&2
        exit 1
      fi
    done
  ) >"${logf}.raw" 2>&1 || status=$?

  if [ "$status" -eq 0 ]; then
    t1=$(date +%s)
    dt=$((t1 - t0))
    rm -f "$cache/${safe_label}_"*.ok
    printf 'ok\n' >"$stamp"
    printf '[pal %d/6] %-20s OK (%ss) [%s]\n' "$idx" "$label" "$dt" "$fns" >"$logf"
    rm -f "${logf}.raw"
    echo 0 >"$rcf"
  else
    {
      printf '[pal %d/6] %-20s FAILED (exit=%d)\n' "$idx" "$label" "$status"
      cat "${logf}.raw"
    } >"$logf"
    rm -f "${logf}.raw"
    echo "$status" >"$rcf"
  fi
}

# Prepare header wrappers before spawning background jobs
printf '#include "source-map.h"\n' > "$scratch/source_map_pal.c"
printf '#include "dts-verify.h"\n' > "$scratch/dts_verify_pal.c"
printf '#include "bundler-internal.h"\n' > "$scratch/bundler_pal.c"

PIDS=""
verify_kernel_bg 1 "source-map.h" "$scratch/source_map_pal.c" tmt_map_units tmt_map_terminator &
PIDS="$!"

verify_kernel_bg 2 "dts.c" "native/compiler/dts.c" tmt_dts_utf8_step tmt_dts_valid_utf8 &
PIDS="$PIDS $!"

verify_kernel_bg 3 "dts-verify.h" "$scratch/dts_verify_pal.c" dv_step_budget dv_skip_ws &
PIDS="$PIDS $!"

verify_kernel_bg 4 "fast-strip.c" "native/compiler/fast-strip.c" fs_next_buf_cap fs_blank_ascii_range &
PIDS="$PIDS $!"

verify_kernel_bg 5 "minifier.c" "native/compiler/minifier.c" min_next_buf_cap &
PIDS="$PIDS $!"

verify_kernel_bg 6 "bundler-internal.h" "$scratch/bundler_pal.c" bnd_next_ht_cap bnd_bitset_words bnd_ts_next_wq_cap bnd_ts_mark_live_bit &
PIDS="$PIDS $!"

for pid in $PIDS; do
  wait "$pid" || true
done

failed=0
for idx in 1 2 3 4 5 6; do
  for lf in "$scratch/${idx}_"*.log; do
    cat "$lf"
  done
  for rf in "$scratch/${idx}_"*.rc; do
    if [ ! -f "$rf" ] || [ "$(cat "$rf")" != "0" ]; then
      failed=1
    fi
  done
done

if [ "$failed" != "0" ]; then
  echo "C-with-PAL verification FAILED." >&2
  exit 1
fi

echo "All 6 C-with-PAL kernels verified successfully (unbounded F*/Pulse memory-safety & functional-contract proofs)."
