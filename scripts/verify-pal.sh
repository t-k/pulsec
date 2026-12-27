#!/bin/sh
set -eu
PAL_JOBS=${PAL_JOBS-4}
case "$PAL_JOBS" in
  ''|*[!0-9]*) valid=0 ;;
  *) valid=1 ;;
esac
if [ "$valid" = 0 ] || ! [ "$PAL_JOBS" -gt 0 ] 2>/dev/null; then
  echo "PAL_JOBS must be a positive integer (got '$PAL_JOBS')" >&2
  exit 2
fi
cd "$(dirname "$0")/.."

if [ -x /usr/bin/clang ]; then
  PATH="/usr/bin:$PATH"
  export PATH
fi

no_cache=${PULSEC_VERIFY_NOCACHE:-0}
target_shard=all
while [ "$#" -gt 0 ]; do
  case "$1" in
    --no-cache|--force) no_cache=1 ;;
    --shard)
      shift
      target_shard=${1:-}
      if [ -z "$target_shard" ]; then
        echo "--shard requires a shard name (all|wasm|css|lint|check-core|runtime-compiler-1|fast-strip|dts-1|dts-2|minifier-1|minifier-2|analyzer-lowering|bundler-1|bundler-2|c-native|c-native-v2)" >&2
        exit 1
      fi
      ;;
    --shard=*)
      target_shard=${1#--shard=}
      ;;
    *)
      echo "Unknown option: $1 (supported: --no-cache, --shard <name>)" >&2
      exit 1
      ;;
  esac
  shift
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

INC="-Inative -Inative/compiler -Inative/compiler/generated -Inative/runtime -Inative/check -Inative/check/generated -Ipackages/check/c-native -Ipackages/check/c-native/v2"
FSTAR_FLAGS="--report_assumes error --z3rlimit 30 --warn_error -241-247-271-288"
FSTAR_VER=$("$fstar" --version 2>/dev/null | head -n 1 || echo unknown)
PAL_ID=$(sha256_file "$pal" 2>/dev/null || echo unknown)

verify_kernel_bg() {
  idx=$1
  label=$2
  src=$3
  shift 3
  fns="$*"
  safe_label=$(printf '%s' "$label" | tr './#-' '____')
  logf="$scratch/${idx}_${safe_label}.log"
  rcf="$scratch/${idx}_${safe_label}.rc"
  mod_cache="$cache/fstar_${safe_label}"
  mkdir -p "$mod_cache"

  pp="$scratch/${idx}_${safe_label}.pp"
  deps="$scratch/${idx}_${safe_label}.d"
  pp_status=0
  # shellcheck disable=SC2086
  "$cc_pre" -E -P -MMD -MF "$deps" $INC -DC2PULSE -DTMT_SCALAR_SCANS "$src" >"$pp" 2>"${logf}.pp_err" || pp_status=$?
  if [ "$pp_status" -ne 0 ]; then
    {
      printf '[pal %2d] %-24s FAILED (preprocess exit=%d)\n' "$idx" "$label" "$pp_status"
      cat "${logf}.pp_err"
    } >"$logf"
    rm -f "$pp" "$deps" "${logf}.pp_err"
    echo "$pp_status" >"$rcf"
    return 0
  fi
  rm -f "${logf}.pp_err"

  # Hash both preprocessed output AND raw source/header files because pal.h's
  # __capture_args(p) expands to __COUNTER__ under clang -E, stripping contract predicates.
  digest=$(
    {
      printf 'v=5\npal=%s\nfstar=%s\nfstar_flags=%s\nlabel=%s\nfns=%s\n' "$PAL_ID" "$FSTAR_VER" "$FSTAR_FLAGS" "$label" "$fns"
      cat "$pp"
      cat "$src"
      if [ -f "$deps" ]; then
        tr '\\\n' '  ' <"$deps" | sed 's/^[^:]*://' | tr ' ' '\n' | sort -u | while IFS= read -r dep; do
          if [ -n "$dep" ] && [ "${dep#/}" = "$dep" ] && [ -f "$dep" ]; then
            printf '\n--- %s ---\n' "$dep"
            cat "$dep"
          fi
        done
      fi
    } | sha256_stdin
  )
  rm -f "$pp" "$deps"
  short_dig=$(printf '%.12s' "$digest")
  stamp="$cache/${safe_label}_${digest}.ok"

  if [ "$no_cache" = "0" ] && [ -f "$stamp" ]; then
    printf '[pal %2d] %-24s CACHED (%s) [%s]\n' "$idx" "$label" "$short_dig" "$fns" >"$logf"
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
          if grep -Eq 'contract dropped|\badmit[[:space:]]*\(\)' "$fst"; then
            echo "[pal] ERROR: PAL dropped contract or emitted admit() in $fst" >&2
            grep -nE 'contract dropped|\badmit[[:space:]]*\(\)' "$fst" >&2
            exit 1
          fi
          # shellcheck disable=SC2086
          "$fstar" $FSTAR_FLAGS \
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
    printf '[pal %2d] %-24s OK (%ss) [%s]\n' "$idx" "$label" "$dt" "$fns" >"$logf"
    rm -f "${logf}.raw"
    echo 0 >"$rcf"
  else
    {
      printf '[pal %2d] %-24s FAILED (exit=%d)\n' "$idx" "$label" "$status"
      cat "${logf}.raw"
    } >"$logf"
    rm -f "${logf}.raw"
    echo "$status" >"$rcf"
  fi
}

# Prepare header wrappers before spawning background jobs
printf '#include "source-map.h"\n' > "$scratch/source_map_pal.c"
printf '#include "css.h"\n' > "$scratch/css_pal.c"
printf '#include "dts-verify.h"\n' > "$scratch/dts_verify_pal.c"
printf '#include "bundler-internal.h"\n' > "$scratch/bundler_pal.c"
printf '#include "jsx-svg-tags.h"\n' > "$scratch/jsx_svg_tags_pal.c"
printf '#include "bundler-internal.h"\ntypedef struct { bnd_mod_t *mods; uint32_t mod_count; } bnd_graph_t;\n#include "bundler-split-order.h"\n' > "$scratch/bundler_split_order_pal.c"
printf '#include "tmt_simd_scan.h"\n' > "$scratch/tmt_simd_scan_pal.c"
printf '#include "cache.h"\n' > "$scratch/c_native_cache_pal.c"
printf '#include "json.h"\n' > "$scratch/c_native_json_pal.c"
printf '#include "check.h"\n' > "$scratch/c_native_check_pal.c"
printf '#include "unicode.h"\n' > "$scratch/v2_unicode_pal.c"

PIDS=""
RUNNING=0
COUNT=0
register_kernel() {
  shard=$1
  shift
  # CSS runs in the minifier CI job and can also be selected independently.
  if [ "$target_shard" = css ] && [ "$1" = css.h ]; then shard=css; fi
  if [ "$target_shard" = wasm ]; then
    [ "$1" = wasm_libc.c ] || return 0
  elif [ "$target_shard" != "all" ] && [ "$target_shard" != "$shard" ]; then
    return 0
  fi
  COUNT=$((COUNT + 1))
  verify_kernel_bg "$COUNT" "$@" &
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

# Shard 1: lint
register_kernel lint "matcher.c#1" "packages/lint/native/matcher.c" first_rule scan_count scan_fill single_count
register_kernel lint "matcher.c#2" "packages/lint/native/matcher.c" rule_matches single_fill prepare_fill_flag find_kind_end
register_kernel lint "matcher.c#3" "packages/lint/native/matcher.c" prepare indexed_count indexed_fill

# Shard 2: check-core (native/check 16/16 = 100%)
register_kernel check-core "type-flow.c" "native/check/type-flow.c" pulsec_check_join_batch pulsec_check_join_env_batch pulsec_check_widen_captured_batch
register_kernel check-core "type-ir.c" "native/check/type-ir.c" pulsec_check_is_subtype
register_kernel check-core "stmt-check.c" "native/check/stmt-check.c" pulsec_check_stmt_caps pulsec_check_stmts
register_kernel check-core "type-ops.c" "native/check/type-ops.c" pulsec_check_type_ops_caps pulsec_check_lookup_prop pulsec_check_call pulsec_check_binary_op pulsec_check_index
register_kernel check-core "v2-snapshot.c" "native/check/v2-snapshot.c" pulsec_v2_validate_header pulsec_v2_validate_layout pulsec_v2_validate_counts pulsec_v2_mask128_contains pulsec_v2_mask128_subset

# Shard 3: runtime-compiler-1 (runtime + addon + compiler helpers)
register_kernel runtime-compiler-1 "js_lex_common.h" "native/compiler/js_lex_common.h" js_is_ascii_hspace js_is_ascii_nl js_is_ascii_ws js_is_utf8_ls_ps js_is_utf8_nbsp js_is_utf8_bom js_utf8_ws_len
register_kernel runtime-compiler-1 "tmt_simd_scan.h#1" "$scratch/tmt_simd_scan_pal.c" tmt_simd_scan tmt_comment_run tmt_ascii_line_count tmt_ascii_line_run tmt_map_blank_count tmt_map_blank_run tmt_map_word_count tmt_map_word_run
register_kernel runtime-compiler-1 "tmt_simd_scan.h#2" "$scratch/tmt_simd_scan_pal.c" tmt_ident_run tmt_template_run tmt_hspace_run tmt_space_run tmt_jsx_quote_run tmt_jsx_text_run tmt_erase_type_run tmt_projection_width
register_kernel runtime-compiler-1 "addon.c#1" "native/compiler/addon.c" ordered contains_comment_marker ascii_buffer ascii_prefix ascii_text spells_helper_letter ascii_star_barrel copy_and_check_ascii
register_kernel runtime-compiler-1 "addon.c#2" "native/compiler/addon.c" tmt_utf8_step utf8_decode4 widen_utf8 valid_utf8
register_kernel runtime-compiler-1 "addon.c#3" "native/compiler/addon.c" addon_contains_ascii_ci addon_arena_next_cap addon_binding_hash_slot
register_kernel runtime-compiler-1 "fuzz.c" "native/compiler/fuzz.c" fuzz_projection_byte_ok
register_kernel runtime-compiler-1 "dts-batch.c" "native/compiler/dts-batch.c" dts_batch_worker_count dts_batch_lpt_bucket dts_batch_sort_large_bucket build_lpt_order
register_kernel runtime-compiler-1 "bundler-split-order.h" "$scratch/bundler_split_order_pal.c" bnd_split_is_static_req bnd_split_find_ext_import_stmt bnd_split_imp_next_cap bnd_split_evt_cap bnd_split_chunk_cap
register_kernel runtime-compiler-1 "bundler-internal.h" "$scratch/bundler_pal.c" bnd_next_ht_cap bnd_bitset_words bnd_ts_next_wq_cap bnd_ts_mark_live_bit bnd_fnv1a bnd_u64_set_probe_has
register_kernel runtime-compiler-1 "source-map.h" "$scratch/source_map_pal.c" tmt_map_units tmt_map_terminator tmt_map_word tmt_map_blank tmt_map_build_ascii_lines tmt_map_seek_ascii tmt_map_next_capacity tmt_map_vlq_zigzag tmt_map_vlq_encode_digits tmt_map_mark_next_cap tmt_map_mark_slot tmt_map_select_mark_slot
register_kernel runtime-compiler-1 "dts-verify.h" "$scratch/dts_verify_pal.c" dv_step_budget dv_skip_ws dv_init dv_save dv_restore dv_is_id_start dv_is_id_cont dv_classify_kw dv_is_punc dv_is_kw dv_is_binding_id dv_starts_gt dv_is_binary_op dv_scan_template_tail_range dv_is_eval_or_arguments

# Shard 4: fast-strip (fast-strip #1-#4)
register_kernel fast-strip "fast-strip.c#1" "native/compiler/fast-strip.c" fs_next_buf_cap fs_blank_ascii_range is_hex classify_kw is_id_start is_id_cont fs_valid_utf8
register_kernel fast-strip "fast-strip.c#2" "native/compiler/fast-strip.c" tok_is_kw tok_is_punc save_mark restore_mark is_ts_reserved_type_name tok_starts_gt
register_kernel fast-strip "fast-strip.c#3" "native/compiler/fast-strip.c" fs_radix_step parse_int_literal enum_outer_namespace
register_kernel fast-strip "fast-strip.c#4" "native/compiler/fast-strip.c" fs_inst_follow

# Shard 5: dts-1 (dts #1-#2)
register_kernel dts-1 "dts.c#1" "native/compiler/dts.c" tmt_utf8_step tmt_dts_valid_utf8 fnv1a dts_prescan_scalar dts_is_plain_int_semi is_ws skip_ws is_triple_slash_directive skip_string skip_regex_literal skip_simple_template trim_span
register_kernel dts-1 "dts.c#2" "native/compiler/dts.c" is_id_start is_id_part dts_is_primitive_type_kw dts_is_valid_binding_ident scan_ident_end match_kw dts_skip_flat_obj_value dts_is_plain_flat_obj_semi dts_scan_and_validate_flat_interface_body is_continuation_prev is_continuation_next

# Shard 6: dts-2 (dts #3-#5)
register_kernel dts-2 "dts.c#3" "native/compiler/dts.c" skip_block_comment skip_trivia dts_span_last_line_start dts_scan_line_for_comment_or_template
register_kernel dts-2 "dts.c#4" "native/compiler/dts.c" parse_enum_int find_top_comma is_safe_toplevel_asi_next dts_prev_byte_allows_regex dts_prev_word_allows_regex dts_brace_depth_step
register_kernel dts-2 "dts.c#5" "native/compiler/dts.c" dts_strip_line_comment_back dts_skip_block_comment_back slash_allows_regex

register_kernel minifier-1 "css.h" "$scratch/css_pal.c" css_is_space css_is_hex css_is_ident_start css_is_ident_cont css_skip_ws css_scan_string css_scan_comment css_scan_ident css_can_shorten_hex6

# Shard 6: minifier-1 (minifier #1-#4)
register_kernel minifier-1 "minifier.c#1" "native/compiler/minifier.c" min_next_buf_cap is_nl is_utf8_ls_ps is_utf8_bom scan_string_end scan_line_comment_end is_punct_ch is_postfix_update
register_kernel minifier-1 "minifier.c#2" "native/compiler/minifier.c" tmpl_closes_subst tmpl_opens_subst fnv1a_bytes min_hex_val min_encode_utf8 mix_scope_name prev_code_idx next_code_idx is_assign_or_update_punct
register_kernel minifier-1 "minifier.c#3" "native/compiler/minifier.c" is_ascii_ident_start is_ascii_ident_cont is_ident_cont_byte is_digit is_ws_non_nl tok_eq is_regex_preceding_keyword is_restricted_keyword is_js_never_binding is_js_reserved is_control_header_kw
register_kernel minifier-1 "minifier.c#4" "native/compiler/minifier.c" scan_regex_end scan_punct_len tok_is_plain_word is_operator_await_yield encode_mangled_name find_matching_delim is_header_keyword find_open_delimiter_back is_async_kw needs_space_between

# Shard 7: minifier-2 (minifier #5-#10)
register_kernel minifier-2 "minifier.c#5" "native/compiler/minifier.c" min_uni_ws_len is_ident_start_at min_scan_ascii_ident_end min_scan_ident_escape_end scan_ident_end is_legal_comment min_scan_digits_end scan_number_end min_u64_set_probe_has min_span_has_nl had_nl_between
register_kernel minifier-2 "minifier.c#6" "native/compiler/minifier.c" range_has_hoisted_decl is_heritage_extends concise_arrow_is_async define_value_needs_parens is_keep_names_fn_init min_pairs_next_cap prev_requires_statement min_is_unbraceable_blocked_kw is_single_stmt_unbraceable min_is_lf_at min_advance_utf16_pos
register_kernel minifier-2 "minifier.c#7" "native/compiler/minifier.c" is_always_reserved_word tok_at_is_plain_word function_keyword_head_kind_arr method_head_kind_arr
register_kernel minifier-2 "minifier.c#8" "native/compiler/minifier.c" count_open_heads header_awaits_body find_class_body_brace
register_kernel minifier-2 "minifier.c#9" "native/compiler/minifier.c" min_is_plain_string min_boolean_text min_same_bytes min_fold_equality min_equality_op
register_kernel minifier-2 "minifier.c#10" "native/compiler/minifier.c" min_live_next min_live_prev min_opens_conditional min_is_logical_op min_ends_operand min_joins_previous

register_kernel analyzer-lowering "wasm_libc.c" "packages/wasm/native/wasm_libc.c" next_block
if [ "$target_shard" = wasm ]; then
  "$cc_pre" -E -ffreestanding -D__CPROVER -Inative/compiler -Ipackages/wasm/native/include packages/wasm/native/wasm_libc.c >"$scratch/arena.i"
  cbmc "$scratch/arena.i" --function main
  node packages/wasm/native/build.mts
  node --test packages/wasm/test/wasm.test.mts
fi

# Shard 6: analyzer-lowering (analyzer + lowering)
register_kernel analyzer-lowering "analyzer.c#1" "native/compiler/analyzer.c" an_is_ws an_utf8_ws_len an_hex_digit an_ident_escape_len an_ws_len_back an_skip_ws_back an_braced_escape_before an_in_init_flags an_at_statement_depth_vals an_nesting_sum an_in_class_body_vals
register_kernel analyzer-lowering "analyzer.c#2" "native/compiler/analyzer.c" an_span_has_line_break an_is_assignment_eq an_skip_ws_and_comments_back an_utf8_encode_cp an_hash_bytes an_eff_max
register_kernel analyzer-lowering "analyzer.c#3" "native/compiler/analyzer.c" an_is_id_start_at an_is_id_cont_at an_is_id_cont an_id_byte_before an_at_id_start an_at_id_part an_skip_id_parts
register_kernel analyzer-lowering "analyzer.c#4" "native/compiler/analyzer.c" an_is_statement_keyword an_classify_ident an_angle_closes_type
register_kernel analyzer-lowering "lowering.c#1" "native/compiler/lowering.c" space enum_safe enum_int32 span_at_or_after jsx_blank jsx_newline jsx_space_width
register_kernel analyzer-lowering "lowering.c#2" "native/compiler/lowering.c" pragma_space opens_namespace namespace_record enum_record encloses name_hash legacy_record
register_kernel analyzer-lowering "lowering.c#3" "native/compiler/lowering.c" enum_reserved enum_apply pragma_hidden dotted_property assertion_keyword_value value_keyword
register_kernel analyzer-lowering "lowering.c#4" "native/compiler/lowering.c" blank_unicode_width blank_unicode_scalar blank_lines plain_triple_slash_line
register_kernel analyzer-lowering "jsx-svg-tags.h" "$scratch/jsx_svg_tags_pal.c" jsx_tag_quad jsx_svg_name

# Shard 7: bundler-1 (bundler-parse.c)
register_kernel bundler-1 "bundler-parse.c#1" "native/compiler/bundler-parse.c" b_is_id_start b_is_id_cont b_is_ctrl_kw b_base36_digit bnd_hex_val
register_kernel bundler-1 "bundler-parse.c#2" "native/compiler/bundler-parse.c" bnd_encode_utf8 b_parse_ident_escape_cp b_decode_ident_escape cjs_tok_kind cjs_tok_is_assign_op
register_kernel bundler-1 "bundler-parse.c#3" "native/compiler/bundler-parse.c" b_is_p bnd_tmpl_depth_delta b_uni_ws_len bnd_skip_initializer bnd_skip_param_default
register_kernel bundler-1 "bundler-parse.c#4" "native/compiler/bundler-parse.c" b_tok_eq b_is_regex_kw b_is_pure_comment b_is_keyword_like bnd_asi_after_operand bnd_tok_only_continues
register_kernel bundler-1 "bundler-parse.c#5" "native/compiler/bundler-parse.c" b_literal_escapes_nul_range b_literal_escapes_nul
register_kernel bundler-1 "bundler-parse.c#6" "native/compiler/bundler-parse.c" bnd_kw_begins_expression
register_kernel bundler-1 "bundler-parse.c#7" "native/compiler/bundler-parse.c" find_close bnd_is_stmt_decl_start bnd_is_asi_stmt_kw bnd_is_asi_prev_cont bnd_find_import_stmt_end find_stmt_end_flat
register_kernel bundler-1 "bundler-parse.c#8" "native/compiler/bundler-parse.c" bnd_ascii_lower b_ends_with_ci_n b_bytes_have_n b_u32_lower_bound

# Shard 8: bundler-2 (bundler.c)
register_kernel bundler-2 "bundler.c#1" "native/compiler/bundler.c" bnd_ident_byte json_skip_ws json_hex_val json_skip_string json_skip_value bnd_kn_id_byte
register_kernel bundler-2 "bundler.c#2" "native/compiler/bundler.c" bnd_is_id_start_byte bnd_is_id_byte bnd_skip_regex_literal bnd_uni_ws_len_at bnd_cjs_body_end
register_kernel bundler-2 "bundler.c#3" "native/compiler/bundler.c" bnd_uni_ws_len bnd_skip_ws_and_comments bnd_is_call_ref bnd_cjs_skip_trivia
register_kernel bundler-2 "bundler.c#4" "native/compiler/bundler.c" advance_line_and_utf16_col advance_emit_line_col bnd_kn_skip_ws bnd_kn_skip_group
register_kernel bundler-2 "bundler.c#5" "native/compiler/bundler.c" bnd_path_is_abs_n bnd_is_relative_spec_n bnd_is_simple_ident_n bnd_path_is_typescript_n bnd_id_end bnd_is_block_prefix_kw
register_kernel bundler-2 "bundler.c#6" "native/compiler/bundler.c" bnd_is_regex_prefix_kw bnd_is_builtin_reserved_n bnd_is_js_reserved_n bnd_is_reserved_binding_word bnd_global_name_is_valid_n bnd_can_hoist_ns_check bnd_hoisted_kind_has_tdz bnd_hoist_list_kind_ok
register_kernel bundler-2 "bundler.c#7" "native/compiler/bundler.c" bnd_grow_cap bnd_probe_table_cap bnd_u32_index bnd_u32_list_has bnd_any_set bnd_any_flagged
register_kernel bundler-2 "bundler.c#8" "native/compiler/bundler.c" bnd_line_end bnd_newline_len bnd_ascii_lower bnd_ext_is_supported_n bnd_find_reexport_stmt bnd_chunk_minify_flags
register_kernel bundler-2 "bundler.c#9" "native/compiler/bundler.c" bnd_reqs_have_static bnd_sm_anchors_upto bnd_ts_runs_upto bnd_export_of_decl bnd_stmt_is_export_list bnd_refs_read_import
register_kernel bundler-2 "bundler.c#10" "native/compiler/bundler.c" bnd_kn_word_at_n bnd_snap_pair_key bnd_patch_order bnd_bool_cache_probe
register_kernel bundler-2 "bundler.c#11" "native/compiler/bundler.c" bnd_path_is_decl_file_n bnd_path_is_node_modules_n bnd_is_env_condition_n bnd_is_node_builtin_n
register_kernel bundler-2 "bundler.c#12" "native/compiler/bundler.c" bnd_is_scan_stop bnd_code_stop_before bnd_word_start bnd_trim_blank_before bnd_slash_or_break_before
register_kernel bundler-2 "bundler.c#13" "native/compiler/bundler.c" bnd_is_header_kw bnd_is_prop_word bnd_paren_is_operand bnd_bracket_is_member bnd_member_bracket_around

# Shard 9: c-native
register_kernel c-native "cache.h#1" "$scratch/c_native_cache_pal.c" pulsec_rotr32 pulsec_sha256_take pulsec_sha256_pad_zeros pulsec_sha256_compress
register_kernel c-native "cache.h#2" "$scratch/c_native_cache_pal.c" pulsec_hex_digit pulsec_hex32 pulsec_cache_header_valid pulsec_put_u32 pulsec_get_u32 pulsec_put_u64 pulsec_get_u64 pulsec_sha256_init_state pulsec_sha256_u64_bytes pulsec_sha256_put_be64 pulsec_sha256_encode_digest pulsec_cache_write_valid
register_kernel c-native "project.c#wildcard" "packages/check/c-native/project.c" v2_wildcard_star v2_wildcard_pattern_valid v2_wildcard_match
register_kernel c-native "project.c" "packages/check/c-native/project.c" alloc_align_size alloc_chunk_cap ends_bytes path_parent_len has_utf8_bom is_jsx_ident_start is_jsx_ident_cont ascii_tolower is_es202x_range path_hash_bucket worker_thread_count is_control_byte is_json_escape_byte json_close_delim next_file_capacity is_relative_or_abs_spec discover_span_valid
register_kernel c-native "project.c#2" "packages/check/c-native/project.c" skip_dot_slash_prefix is_valid_file_size is_valid_jsx_factory_bytes count_dotdot_prefix trim_trailing_slashes is_augmentation_quoted_relative is_discover_import_record
register_kernel c-native "project.c#package" "packages/check/c-native/project.c" is_package_entry js_extension_len is_old_types_version nodenext_spec_kind
register_kernel c-native "syntax.c" "packages/check/c-native/syntax.c" intern_hash_bucket utf8_col_width is_unicode_prop_char is_jsx_name_char skip_hspace is_close_delim matching_close_delim is_ascii_ident_start is_ascii_ident_cont is_latin_key_2byte is_line_break_byte scan_unicode_prop_end scan_jsx_name_end nesting_depth_exceeded is_comment_start is_block_comment_close
register_kernel c-native "syntax.c#2" "packages/check/c-native/syntax.c" is_ascii_space skip_ascii_space scan_jsx_attr_quote_end is_ts_directive_head is_template_subst_start match_js_op_len
register_kernel c-native "main.c" "packages/check/c-native/main.c" script_name_bucket pack_module_cache_flags compute_exit_status cache_capture_eligible cache_write_eligible
register_kernel c-native "legacy_engine.c#1" "packages/check/c-native/legacy_engine.c" ir_has_type_room ir_has_element_room is_string_literal_mask is_nullish_type nominal_promise_flags merge_collection_promise_flags numeric_value await_verdict condition_verdict void_return_verdict switch_exhaustiveness_verdict unnecessary_condition_verdict
register_kernel c-native "legacy_engine.c#2" "packages/check/c-native/legacy_engine.c" template_depth_exhausted is_string_or_number_bound is_string_template_leaf is_template_string_part is_nominal_with_tag readonly_flag_incompatible optional_override_incompatible bounded_depth_exceeded is_dom_event_nominal
register_kernel c-native "legacy_engine.c#3" "packages/check/c-native/legacy_engine.c" is_readonly_flag is_number_array_kind is_pair_tuple_kind is_typed_array_arg_compatible flow_union_budget_exhausted flow_branch_depth_exhausted is_optional_flag make_member_flags is_record_pair
register_kernel c-native "legacy_engine.c#4" "packages/check/c-native/legacy_engine.c" is_array_or_tuple_kind source_entry_bucket is_promise_nominal is_iterator_nominal tuple_elements_fit tuple_rest_element_index is_union_or_intersection_kind acyclic_bound_stop positions_skip is_string_literal_type
register_kernel c-native "legacy_engine.c#5" "packages/check/c-native/legacy_engine.c" mapped_flags ir_has_prop_room is_unique_symbol_nominal members_depth_exceeded is_fixed_tuple_kind tuple_slot_resolved_index is_map_tuple_pair is_array_pair is_same_collection_nominal
register_kernel c-native "json.h" "$scratch/c_native_json_pal.c" json_escape_kind json_is_line_sep_bytes json_line_sep_digit
register_kernel c-native "check.h" "$scratch/c_native_check_pal.c" type_bucket_n

# Shard 10: c-native-v2
register_kernel c-native-v2 "lexer.c" "packages/check/c-native/v2/lexer.c" v2_kind_index_valid v2_utf16_count v2_byte_at v2_utf8_decode line space v2_is_digit v2_is_hex_digit v2_hex_value ident v2_scan_jsx_text v2_scan_line_comment v2_scan_block_comment v2_scan_string v2_scan_template v2_scan_dec_digits v2_scan_hex_digits v2_scan_exponent v2_scan_number v2_scan_greater v2_scan_regex
register_kernel c-native-v2 "v2/parser.c" "packages/check/c-native/v2/parser.c" v2_parse_depth_ok v2_parse_mode_can_push v2_parse_mode_can_pop v2_parse_next_capacity v2_parse_atom_len v2_parse_low_flags v2_parse_high_flags v2_parse_is_word_kind v2_parse_is_assign_op v2_parse_is_literal_prop_name v2_parse_is_deprecated_boundary v2_parse_has_deprecated_tag v2_parse_is_modifier_follower_kind v2_parse_made_progress v2_parse_precedence word
register_kernel c-native-v2 "v2/relate.c" "packages/check/c-native/v2/relate.c" v2_relate_slot_index v2_relate_app_depth_ok v2_relate_pair_in_bounds v2_relate_normalize_primitive v2_relate_any_result v2_relate_is_trivial_true v2_relate_same_projection_fields v2_relate_overflow_kind v2_relate_is_primitive_boxed_source v2_relate_is_non_record_target v2_relate_finalize_cached v2_relate_union_slot v2_relate_assumption_bit v2_relate_can_replay incomplete v2_relate_name_hash_may_match v2_relate_app_hash_seed v2_relate_app_hash_step v2_relate_app_bucket v2_relate_is_cacheable
register_kernel c-native-v2 "v2/binder.c" "packages/check/c-native/v2/binder.c" v2_hash_name_len v2_bind_depth_ok v2_bind_is_container_kind v2_bind_is_alias_kind v2_bind_is_export_alias_kind v2_bind_var_flags v2_bind_decl_flags v2_bind_decl_spaces v2_bind_local_export_flags v2_bind_has_utf8_bom v2_bind_export_assign_flags v2_bind_is_module_augmentation v2_bind_is_global_name v2_bind_needs_local_export
register_kernel c-native-v2 "v2/gen_lib_snapshot.c" "packages/check/c-native/v2/gen_lib_snapshot.c" v2_gen_argc_valid v2_gen_append_fits v2_gen_next_capacity v2_gen_align8 v2_gen_mask_word v2_gen_mask_bit v2_gen_relocate_parent v2_gen_section_fits
register_kernel c-native-v2 "v2/v2.c" "packages/check/c-native/v2/v2.c" v2_combine_node_flags v2_scope_bucket v2_is_module_indicator_kind v2_target_full_name_fits v2_compare_u32_order v2_scc_depth_ok v2_scc_min_low v2_is_top_level_parent v2_is_es6_target v2_cross_file_merge_conflict v2_frozen_space_conflict v2_can_defer v2_should_isolate v2_batch_count v2_batch_in_class v2_batch_jobs v2_wire_length_ok v2_reserved_type_capacity
register_kernel c-native-v2 "snapshot.c" "packages/check/c-native/v2/snapshot.c" v2_checksum_lane_step v2_checksum_read_word v2_checksum_update_bytes v2_checksum_finalize v2_valid_string_offset v2_file_range_valid v2_node_span_valid v2_child_order_valid v2_decl_in_file_valid v2_bucket_index contains
register_kernel c-native-v2 "types.c" "packages/check/c-native/v2/types.c" v2_next_type_capacity v2_compare_type_ids union_bucket v2_union_add_count v2_find_type_id v2_instance_slot
register_kernel c-native-v2 "v2/check.c#jsx" "packages/check/c-native/v2/check.c" v2_jsx_is_factory_ident_char v2_jsx_is_ascii_space v2_jsx_is_intrinsic_tag_name v2_jsx_is_attr_value_kind v2_jsx_is_attr_node_kind v2_jsx_is_attr_name_kind v2_jsx_is_tag_kind v2_jsx_is_blank_multiline_text
register_kernel c-native-v2 "v2/check.c#lint" "packages/check/c-native/v2/check.c" v2_lint_is_assignment_op v2_lint_is_logical_cond_op v2_lint_is_non_value_call_child v2_lint_is_always_non_thenable_kind v2_lint_floating_verdict v2_lint_await_verdict v2_lint_misused_verdict v2_lint_void_return_verdict v2_lint_switch_verdict v2_lint_truthiness_verdict v2_lint_nullish_verdict v2_lint_opt_chain_verdict v2_lint_is_closure_kind v2_lint_is_scope_kind v2_lint_write_step v2_lint_is_opaque_type v2_lint_is_unconstrained_param v2_lint_rules_body_skippable v2_lint_site_bits v2_lint_sites_need_types v2_lint_sites_reportable v2_lint_is_settled_expr_kind v2_lint_is_function_node v2_lint_is_type_node v2_lint_wraps_in_promise v2_lint_is_unannotated_tail v2_lint_opaque_thenable v2_lint_part_mode v2_lint_is_plain_result v2_lint_call_sig_is_safe_skip v2_lint_can_ignore_assertion v2_lint_can_skip_stmt v2_lint_can_skip_head v2_lint_branch_exits v2_lint_accepts_slice v2_lint_is_returning_kind v2_lint_is_forward_declaration v2_lint_walk_depth_ok v2_lint_name_key v2_lint_names_capacity v2_lint_names_slot v2_lint_is_value_name v2_lint_is_jump v2_lint_is_opaque_closure v2_lint_reduces_on_assignment
register_kernel c-native-v2 "v2/check.c#recursive" "packages/check/c-native/v2/check.c" v2_check_guarded_child
register_kernel c-native-v2 "v2/check.c#1" "packages/check/c-native/v2/check.c" v2_check_is_line_end v2_check_lines_next_cap v2_check_line_upper_bound v2_check_should_track v2_check_widen_type v2_check_name_bucket v2_check_name_hash_step v2_check_is_indexable_type v2_check_slice_len_ok v2_check_empty_dict_flags
register_kernel c-native-v2 "v2/check.c#2" "packages/check/c-native/v2/check.c" v2_check_variance_parent_ok v2_check_combine_variance v2_check_is_ref_base_kind v2_check_is_loop_break_barrier v2_check_is_return_barrier v2_check_needs_type_only_export v2_check_needs_super_trigger v2_check_needs_super_barrier v2_check_lib_mask_subset
register_kernel c-native-v2 "v2/check.c#3" "packages/check/c-native/v2/check.c" v2_check_is_canonical_safe_uint_str v2_eopt_expected_type v2_check_is_compound_num_assign_op v2_check_is_equality_op v2_check_is_relational_op v2_check_numeric_binary_result v2_check_is_numeric_literal_kind v2_check_is_string_literal_type v2_check_is_access_modifier v2_check_is_method_prefix_modifier v2_check_overload_tuple_arity_ok v2_check_overload_arity_ok
register_kernel c-native-v2 "v2/check.c#4" "packages/check/c-native/v2/check.c" v2_check_literal_base v2_check_needs_overlap_check v2_check_name_hash_may_match v2_check_index_start v2_check_index_next v2_check_index_capacity v2_check_index_overfull v2_check_is_receiver_barrier v2_check_supplied_arg_count v2_check_call_arity_ok v2_check_is_narrowable_ref_kind v2_check_is_comparable_operand_kind v2_check_directive_step
register_kernel c-native-v2 "v2/check.c#5" "packages/check/c-native/v2/check.c" v2_check_is_write_holder v2_check_is_comparable_primitive v2_check_is_strict_equality_op v2_check_is_fallback_op v2_check_is_logical_op v2_check_is_concat_operand v2_check_is_const_literal_kind v2_check_delete_verdict v2_check_is_inert_root_kind v2_check_is_suspendable_init v2_check_is_return_annotation
register_kernel c-native-v2 "v2/diag.c" "packages/check/c-native/v2/diag.c" v2_diag_category_index v2_diag_indent_steps v2_diag_has_nonzero_u32 v2_diag_has_code v2_diag_needs_comma
register_kernel c-native-v2 "unicode.h" "$scratch/v2_unicode_pal.c" v2_ascii_id_char v2_unicode_upper_bound v2_unicode_id_class v2_unicode_is_id_char

for pid in $PIDS; do
  wait "$pid" || true
done

if [ "$COUNT" -eq 0 ]; then
  echo "Unknown --shard '$target_shard' (supported: all|wasm|css|lint|check-core|runtime-compiler-1|fast-strip|dts-1|dts-2|minifier-1|minifier-2|analyzer-lowering|bundler-1|bundler-2|c-native|c-native-v2)" >&2
  exit 1
fi

failed=0
idx=1
while [ "$idx" -le "$COUNT" ]; do
  for lf in "$scratch/${idx}_"*.log; do
    cat "$lf"
  done
  for rf in "$scratch/${idx}_"*.rc; do
    if [ ! -f "$rf" ] || [ "$(cat "$rf")" != "0" ]; then
      failed=1
    fi
  done
  idx=$((idx + 1))
done

if [ "$failed" != "0" ]; then
  echo "C-with-PAL verification FAILED (shard=$target_shard)." >&2
  exit 1
fi

echo "All $COUNT C-with-PAL kernel groups verified successfully (shard=$target_shard)."
