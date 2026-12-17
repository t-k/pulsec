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

INC="-Inative -Inative/compiler -Inative/runtime -Inative/check -Inative/check/generated -Ipackages/check/c-native -Ipackages/check/c-native/v2"
FSTAR_VER=$("$fstar" --version 2>/dev/null | head -n 1 || echo unknown)
PAL_ID=$(sha256_file "$pal" 2>/dev/null || echo unknown)
TOTAL_KERNELS=21
PAL_JOBS=${PAL_JOBS:-4}

verify_kernel_bg() {
  idx=$1
  label=$2
  src=$3
  shift 3
  fns="$*"
  safe_label=$(printf '%s' "$label" | tr './-#' '____')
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
      printf '[pal %2d/%d] %-24s FAILED (preprocess exit=%d)\n' "$idx" "$TOTAL_KERNELS" "$label" "$pp_status"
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
    printf '[pal %2d/%d] %-24s CACHED (%s) [%s]\n' "$idx" "$TOTAL_KERNELS" "$label" "$short_dig" "$fns" >"$logf"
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
    printf '[pal %2d/%d] %-24s OK (%ss) [%s]\n' "$idx" "$TOTAL_KERNELS" "$label" "$dt" "$fns" >"$logf"
    rm -f "${logf}.raw"
    echo 0 >"$rcf"
  else
    {
      printf '[pal %2d/%d] %-24s FAILED (exit=%d)\n' "$idx" "$TOTAL_KERNELS" "$label" "$status"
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
printf '#include "tmt_simd_scan.h"\n' > "$scratch/tmt_simd_scan_pal.c"
printf '#include "cache.h"\n' > "$scratch/c_native_cache_pal.c"
printf '#include "json.h"\n' > "$scratch/c_native_json_pal.c"
printf '#include "check.h"\n' > "$scratch/c_native_check_pal.c"
printf '#include "unicode.h"\n' > "$scratch/v2_unicode_pal.c"

PIDS=""
RUNNING=0
spawn_kernel() {
  verify_kernel_bg "$@" &
  PIDS="$PIDS $!"
  RUNNING=$((RUNNING + 1))
  if [ "$RUNNING" -ge "$PAL_JOBS" ]; then
    for pid in $PIDS; do
      wait "$pid" || true
    done
    PIDS=""
    RUNNING=0
  fi
}

spawn_kernel 1 "matcher.c#1" "packages/lint/native/matcher.c" first_rule scan_count scan_fill single_count
spawn_kernel 2 "matcher.c#2" "packages/lint/native/matcher.c" rule_matches single_fill prepare_fill_flag find_kind_end
spawn_kernel 3 "matcher.c#3" "packages/lint/native/matcher.c" prepare indexed_count indexed_fill
spawn_kernel 4 "tmt_simd_scan.h#1" "$scratch/tmt_simd_scan_pal.c" tmt_simd_scan tmt_comment_run tmt_ascii_line_count tmt_ascii_line_run tmt_map_blank_count tmt_map_blank_run tmt_map_word_count tmt_map_word_run
spawn_kernel 5 "tmt_simd_scan.h#2" "$scratch/tmt_simd_scan_pal.c" tmt_ident_run tmt_template_run tmt_hspace_run tmt_space_run tmt_jsx_quote_run tmt_jsx_text_run tmt_erase_type_run tmt_projection_width
spawn_kernel 6 "cache.h#1" "$scratch/c_native_cache_pal.c" pulsec_rotr32 pulsec_sha256_take pulsec_sha256_pad_zeros pulsec_sha256_compress
spawn_kernel 7 "cache.h#2" "$scratch/c_native_cache_pal.c" pulsec_hex_digit pulsec_hex32 pulsec_cache_header_valid pulsec_put_u32 pulsec_get_u32 pulsec_put_u64 pulsec_get_u64
spawn_kernel 8 "lexer.c" "packages/check/c-native/v2/lexer.c" v2_utf16_count v2_byte_at v2_utf8_decode line space v2_is_digit v2_is_hex_digit v2_hex_value ident v2_scan_jsx_text v2_scan_line_comment v2_scan_block_comment v2_scan_string v2_scan_template v2_scan_dec_digits v2_scan_hex_digits v2_scan_exponent v2_scan_number v2_scan_greater
spawn_kernel 9 "dts-verify.h" "$scratch/dts_verify_pal.c" dv_step_budget dv_skip_ws dv_init dv_save dv_restore dv_is_id_start dv_is_id_cont dv_classify_kw dv_is_punc dv_is_kw dv_is_binding_id dv_starts_gt dv_is_binary_op
spawn_kernel 10 "project.c" "packages/check/c-native/project.c" alloc_align_size alloc_chunk_cap ends_bytes path_parent_len has_utf8_bom is_jsx_ident_start is_jsx_ident_cont ascii_tolower is_es202x_range path_hash_bucket worker_thread_count
spawn_kernel 11 "syntax.c" "packages/check/c-native/syntax.c" intern_hash_bucket utf8_col_width is_unicode_prop_char is_jsx_name_char skip_hspace is_close_delim matching_close_delim is_ascii_ident_start is_ascii_ident_cont is_latin_key_2byte
spawn_kernel 12 "source-map.h" "$scratch/source_map_pal.c" tmt_map_units tmt_map_terminator tmt_map_word tmt_map_blank tmt_map_build_ascii_lines tmt_map_seek_ascii
spawn_kernel 13 "dts.c" "native/compiler/dts.c" tmt_utf8_step tmt_dts_valid_utf8
spawn_kernel 14 "bundler-internal.h" "$scratch/bundler_pal.c" bnd_next_ht_cap bnd_bitset_words bnd_ts_next_wq_cap bnd_ts_mark_live_bit bnd_fnv1a
spawn_kernel 15 "snapshot.c" "packages/check/c-native/v2/snapshot.c" v2_valid_string_offset v2_file_range_valid v2_node_span_valid v2_child_order_valid v2_decl_in_file_valid v2_bucket_index
spawn_kernel 16 "types.c" "packages/check/c-native/v2/types.c" v2_next_type_capacity v2_compare_type_ids union_bucket v2_union_add_count v2_find_type_id v2_instance_slot
spawn_kernel 17 "unicode.h" "$scratch/v2_unicode_pal.c" v2_ascii_id_char v2_unicode_upper_bound v2_unicode_id_class v2_unicode_is_id_char
spawn_kernel 18 "fast-strip.c" "native/compiler/fast-strip.c" fs_next_buf_cap fs_blank_ascii_range
spawn_kernel 19 "json.h" "$scratch/c_native_json_pal.c" json_escape_kind json_is_line_sep_bytes json_line_sep_digit
spawn_kernel 20 "minifier.c" "native/compiler/minifier.c" min_next_buf_cap
spawn_kernel 21 "check.h" "$scratch/c_native_check_pal.c" type_bucket_n

for pid in $PIDS; do
  wait "$pid" || true
done

failed=0
for idx in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21; do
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

echo "All $TOTAL_KERNELS C-with-PAL kernel groups verified successfully (unbounded F*/Pulse memory-safety & functional-contract proofs)."
