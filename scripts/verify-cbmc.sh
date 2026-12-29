#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

# Prefer system /usr/bin compiler over custom shims if present on macOS.
if [ -x /usr/bin/clang ]; then
  PATH="/usr/bin:$PATH"
  export PATH
fi

# Validate before starting tools or entering the worker throttle.
JOBS=${PULSEC_VERIFY_JOBS-$(sysctl -n hw.ncpu 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}
case "$JOBS" in
  ''|*[!0-9]*) valid=0 ;;
  *) valid=1 ;;
esac
if [ "$valid" = 0 ] || ! [ "$JOBS" -gt 0 ] 2>/dev/null; then
  echo "PULSEC_VERIFY_JOBS must be a positive integer (got '$JOBS')" >&2
  exit 2
fi
if [ -z "${PULSEC_VERIFY_JOBS+x}" ] && [ "$JOBS" -gt 8 ]; then
  JOBS=8
fi

no_cache=${PULSEC_VERIFY_NOCACHE:-0}
only_v2=0
only_proof=""
while [ "$#" -gt 0 ]; do
  arg=$1
  shift
  case "$arg" in
    --no-cache|--force) no_cache=1 ;;
    --only)
      [ "${1:-}" = v2-soundness ] || { echo "Expected --only v2-soundness" >&2; exit 1; }
      only_v2=1
      shift
      ;;
    --only-proof)
      [ -n "${1:-}" ] || { echo "Expected proof key after --only-proof" >&2; exit 1; }
      only_proof=$1
      only_v2=1
      shift
      ;;
    *)
      echo "Unknown option: $arg (supported: --no-cache, --only v2-soundness, --only-proof <key>)" >&2
      exit 1
      ;;
  esac
done

tmc_bin=${TMC_EXE:-$(command -v tmc 2>/dev/null || true)}
if [ -z "$tmc_bin" ] && [ -x "$HOME/work/targeted-model-checking/tmc" ]; then
  tmc_bin="$HOME/work/targeted-model-checking/tmc"
fi
use_tmc=0
if [ "${PULSEC_USE_CBMC:-0}" != "1" ] && [ -n "$tmc_bin" ] && [ -x "$tmc_bin" ]; then
  use_tmc=1
fi

cbmc_bin=${CBMC_EXE:-$(command -v cbmc 2>/dev/null || echo /opt/homebrew/bin/cbmc)}
if [ "$use_tmc" = "0" ] && [ ! -x "$cbmc_bin" ]; then
  echo "neither tmc nor cbmc found in PATH" >&2
  exit 1
fi
cc_pre=${CC_PRE:-$(command -v clang 2>/dev/null || command -v cc)}

# Optional external CDCL SAT solver (`cadical` / `kissat`).
# `PULSEC_CBMC_SOLVER` accepts: `builtin` (default, in-memory MiniSAT2), `cadical`, `kissat`, or `auto`.
solver_pref=${PULSEC_CBMC_SOLVER:-builtin}
ext_solver_bin=""
solver_id="builtin-minisat2"
find_solver() {
  for cand in "$(command -v "$1" 2>/dev/null || true)" "/opt/homebrew/bin/$1" "/usr/local/bin/$1" "/usr/bin/$1"; do
    if [ -n "$cand" ] && [ -x "$cand" ]; then
      echo "$cand"
      return 0
    fi
  done
  return 1
}

case "$solver_pref" in
  builtin)
    ext_solver_bin=""
    solver_id="builtin-minisat2"
    ;;
  cadical)
    ext_solver_bin=$(find_solver cadical) || { echo "cadical not found" >&2; exit 1; }
    solver_id="cadical:$("$ext_solver_bin" --version 2>/dev/null | head -n 1 || echo unknown)"
    ;;
  kissat)
    ext_solver_bin=$(find_solver kissat) || { echo "kissat not found" >&2; exit 1; }
    solver_id="kissat:$("$ext_solver_bin" --version 2>/dev/null | head -n 1 || echo unknown)"
    ;;
  auto)
    if ext_solver_bin=$(find_solver cadical); then
      solver_id="auto-cadical:$("$ext_solver_bin" --version 2>/dev/null | head -n 1 || echo unknown)"
    elif ext_solver_bin=$(find_solver kissat); then
      solver_id="auto-kissat:$("$ext_solver_bin" --version 2>/dev/null | head -n 1 || echo unknown)"
    fi
    ;;
  *)
    echo "Unsupported PULSEC_CBMC_SOLVER=$solver_pref (expected auto|cadical|kissat|builtin)" >&2
    exit 1
    ;;
esac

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

if [ "$use_tmc" = "1" ]; then
  CBMC_VER=$("$tmc_bin" --version 2>/dev/null | tr '\n' ' ')
  solver_id="tmc-auto"
else
  CBMC_VER=$("$cbmc_bin" --version 2>/dev/null | tr '\n' ' ')
fi
CACHE_DIR="build/cbmc-cache"
mkdir -p "$CACHE_DIR"
SCRATCH=$(mktemp -d "${CACHE_DIR}/run.XXXXXX")
trap 'rm -rf "$SCRATCH"' EXIT

COMMON_FLAGS="--slice-formula --bounds-check --pointer-check --signed-overflow-check --div-by-zero-check --unwinding-assertions --malloc-may-fail --malloc-fail-null"

run_one_proof() {
  idx=$1
  key=$2
  label=$3
  src=$4
  units=""
  tmc_units=""
  if [ "$key" = v2_snapshot_contracts ]; then
    units="native/check/v2-snapshot.c native/check/generated/PulsecV2Snapshot.c"
    for unit in $units; do
      tmc_units="$tmc_units --unit $unit"
    done
  fi
  cpp_flags=$5
  cbmc_args=$6

  solver_flags=""
  eff_solver="builtin-minisat2"
  if [ -n "$ext_solver_bin" ]; then
    solver_flags="--external-sat-solver $ext_solver_bin"
    eff_solver="$solver_id"
  fi

  logf="${SCRATCH}/${idx}_${key}.log"
  rcf="${SCRATCH}/${idx}_${key}.rc"
  pp="${SCRATCH}/${idx}_${key}.pp"
  printf 'cbmc=%s\nsolver=%s\ncommon=%s\ncpp=%s\nargs=%s\nkey=%s\n' \
    "$CBMC_VER" "$eff_solver" "$COMMON_FLAGS" "$cpp_flags" "$cbmc_args" "$key" >"$pp"
  # Hash only complete input, even if the preprocessor emitted partial output.
  # shellcheck disable=SC2086
  "$cc_pre" -E -P $cpp_flags "$src" $units >>"$pp" || {
    rc=$?
    rm -f "$pp"
    printf '[cbmc %02d] %-68s FAILED (preprocess exit=%d)\n' "$idx" "$label" "$rc" | tee "$logf" >&2
    echo "$rc" >"$rcf"
    return 0
  }
  digest=$(sha256_stdin <"$pp") || {
    rm -f "$pp"
    printf '[cbmc %02d] %-68s FAILED (SHA-256 cache key)\n' "$idx" "$label" | tee "$logf" >&2
    echo 1 >"$rcf"
    return 0
  }
  rm -f "$pp"
  short_dig=$(printf '%.12s' "$digest")
  stamp="${CACHE_DIR}/${key}_${digest}.ok"

  if [ "$no_cache" = "0" ] && [ -f "$stamp" ]; then
    printf '[cbmc %02d] %-68s CACHED (%s)\n' "$idx" "$label" "$short_dig" | tee "$logf"
    echo 0 >"$rcf"
    return 0
  fi

  t0=$(date +%s)
  # Pass per-loop bounds and leak checks directly to CBMC.
  use_passthrough=0
  case "$cbmc_args" in
    *--unwindset*|*--memory-leak-check*) use_passthrough=1 ;;
  esac
  if [ "$use_tmc" = "1" ] && [ "$use_passthrough" = "1" ]; then
    # shellcheck disable=SC2086
    if "$tmc_bin" --cbmc $solver_flags "$src" $units $cpp_flags $COMMON_FLAGS $cbmc_args >"${logf}.raw" 2>&1; then
      t1=$(date +%s)
      dt=$((t1 - t0))
      rm -f "${CACHE_DIR}/${key}_"*.ok
      printf 'ok\n' >"$stamp"
      printf '[tmc  %02d] %-68s OK (%ss, tmc-cbmc-passthrough)\n' "$idx" "$label" "$dt" | tee "$logf"
      rm -f "${logf}.raw"
      echo 0 >"$rcf"
    else
      rc=$?
      {
        printf '[tmc  %02d] %-68s FAILED (exit=%d, tmc-cbmc-passthrough)\n' "$idx" "$label" "$rc"
        tail -n 30 "${logf}.raw"
      } | tee "$logf" >&2
      rm -f "${logf}.raw"
      echo "$rc" >"$rcf"
    fi
  elif [ "$use_tmc" = "1" ]; then
    tmc_fn="main"
    tmc_unwind="8"
    tmc_extra=""
    set -- $cbmc_args
    while [ $# -gt 0 ]; do
      case "$1" in
        --function) tmc_fn=$2; shift 2 ;;
        --unwind) tmc_unwind=$2; shift 2 ;;
        --unsigned-overflow-check) tmc_extra="$tmc_extra --unsigned-overflow-check"; shift ;;
        --object-bits) shift 2 ;;
        *) shift ;;
      esac
    done
    # Try independent LLVM+Z3 engine first with a 20s budget; fall back to TMC's cached CBMC engine on UNKNOWN/timeout (124).
    tmc_rc=0
    tmc_used="tmc-independent"
    # shellcheck disable=SC2086
    if "$tmc_bin" --engine independent --timeout-ms 20000 --unwind "$tmc_unwind" $tmc_extra $tmc_units $cpp_flags "$src" "$tmc_fn" >"${logf}.raw" 2>&1; then
      tmc_rc=0
    else
      tmc_rc=$?
      if [ "$tmc_rc" -eq 124 ] || grep -qi 'UNKNOWN' "${logf}.raw"; then
        tmc_used="tmc-cbmc"
        # shellcheck disable=SC2086
        if "$tmc_bin" --engine cbmc --unwind "$tmc_unwind" $tmc_extra $tmc_units $cpp_flags "$src" "$tmc_fn" >"${logf}.raw" 2>&1; then
          tmc_rc=0
        else
          tmc_rc=$?
          if [ "$tmc_rc" -eq 2 ] && grep -q 'object-bits' "${logf}.raw"; then
            tmc_used="tmc-cbmc-passthrough"
            # shellcheck disable=SC2086
            if "$tmc_bin" --cbmc $solver_flags "$src" $units $cpp_flags $COMMON_FLAGS $cbmc_args >"${logf}.raw" 2>&1; then
              tmc_rc=0
            else
              tmc_rc=$?
            fi
          fi
        fi
      fi
    fi
    if [ "$tmc_rc" -eq 0 ]; then
      t1=$(date +%s)
      dt=$((t1 - t0))
      rm -f "${CACHE_DIR}/${key}_"*.ok
      printf 'ok\n' >"$stamp"
      printf '[tmc  %02d] %-68s OK (%ss, %s)\n' "$idx" "$label" "$dt" "$tmc_used" | tee "$logf"
      rm -f "${logf}.raw"
      echo 0 >"$rcf"
    else
      {
        printf '[tmc  %02d] %-68s FAILED (exit=%d, %s)\n' "$idx" "$label" "$tmc_rc" "$tmc_used"
        tail -n 30 "${logf}.raw"
      } | tee "$logf" >&2
      rm -f "${logf}.raw"
      echo "$tmc_rc" >"$rcf"
    fi
  # shellcheck disable=SC2086
  elif "$cbmc_bin" $solver_flags "$src" $units $cpp_flags $COMMON_FLAGS $cbmc_args >"${logf}.raw" 2>&1; then
    t1=$(date +%s)
    dt=$((t1 - t0))
    rm -f "${CACHE_DIR}/${key}_"*.ok
    printf 'ok\n' >"$stamp"
    printf '[cbmc %02d] %-68s OK (%ss, %s)\n' "$idx" "$label" "$dt" "$eff_solver" | tee "$logf"
    rm -f "${logf}.raw"
    echo 0 >"$rcf"
  else
    rc=$?
    {
      printf '[cbmc %02d] %-68s FAILED (exit=%d)\n' "$idx" "$label" "$rc"
      tail -n 30 "${logf}.raw"
    } | tee "$logf" >&2
    rm -f "${logf}.raw"
    echo "$rc" >"$rcf"
  fi
}

PROOF_COUNT=0
PIDS=""
ACTIVE=0

wait_oldest_pid() {
  first_pid=$(printf '%s\n' "$PIDS" | awk '{print $1}')
  rest_pids=$(printf '%s\n' "$PIDS" | awk '{$1=""; sub(/^ /,""); print}')
  if [ -n "$first_pid" ]; then
    wait "$first_pid" || true
    PIDS="$rest_pids"
    ACTIVE=$((ACTIVE - 1))
  fi
}

schedule_proof() {
  key=$1
  label=$2
  src=$3
  cpp_flags=$4
  cbmc_args=$5
  if [ -n "$only_proof" ] && [ "$key" != "$only_proof" ]; then
    return 0
  fi
  # A textual include alone cannot prove that the selected mode kept each definition.
  case "$key" in
    addon_arena|bundler_parse|bundler_arrow_push)
      if [ "$key" = addon_arena ]; then
        origin=addon-arena.inc
        targets="ensure_arena_cap store_sync_arena"
      elif [ "$key" = bundler_arrow_push ]; then
        origin=bundler-parse.c
        targets="bnd_arrow_push_params bnd_arrow_push_concise"
      else
        origin=bundler-parse.c
        targets="b_ident_text b_normalize_escaped_idents bnd_parse_and_strip_module"
      fi
      # shellcheck disable=SC2086
      "$cc_pre" -E $cpp_flags "$src" >"$SCRATCH/$key.i"
      for target in $targets; do
        awk -v origin="$origin" -v target="$target" '
          /^# [0-9]+ "/ { n = split($3, parts, "/"); production = (parts[n] == origin "\"") }
          production && $0 ~ ("[ *]" target "[(].*[)] *[{]") { found = 1 }
          END { exit !found }
        ' "$SCRATCH/$key.i" || {
          echo "Missing production definition of $target from $origin" >&2
          exit 1
        }
      done ;;
  esac
  # Check the selected translation unit before accepting even a cached export proof.
  if [ "$key" = bundler_exports ]; then
    # shellcheck disable=SC2086
    "$cc_pre" -E $cpp_flags "$src" >"$SCRATCH/exports.i"
    awk '
      /^# [0-9]+ "/ { production = ($3 ~ /native\/compiler\/bundler[.]c"$/) }
      production && /^static .* ensure_resolved_exports\(.*\) *[{]/ { wrapper = 1 }
      production && /^static .* ensure_resolved_exports_dag\(.*\) *[{]/ { dag = 1 }
      /^void proof_bnd_resolved_exports\(/ { entry = 1 }
      entry && /ensure_resolved_exports\(/ { calls_wrapper = 1 }
      entry && /ensure_resolved_exports_dag\(/ { calls_dag = 1 }
      /^}/ { entry = 0 }
      END { exit !(wrapper && dag && calls_wrapper && calls_dag) }
    ' "$SCRATCH/exports.i" || {
      echo "Export proof must call both production definitions from bundler.c" >&2
      exit 1
    }
  fi
  PROOF_COUNT=$((PROOF_COUNT + 1))
  while [ "$ACTIVE" -ge "$JOBS" ]; do
    wait_oldest_pid
  done
  run_one_proof "$PROOF_COUNT" "$key" "$label" "$src" "$cpp_flags" "$cbmc_args" &
  PIDS="${PIDS:+$PIDS }$!"
  ACTIVE=$((ACTIVE + 1))
}

INC_STD="-Inative/compiler -Inative/runtime"
INC_LOW="-Inative/compiler -Inative/compiler/generated -Inative/runtime"
INC_CUSTARD="-Ibuild/cbmc-gen -Inative/compiler/generated -Inative/runtime"
INC_CHECK="-Ipackages/check/c-native -Inative/compiler -Inative/runtime"
INC_V2="-Ipackages/check/c-native -Ipackages/check/c-native/v2 -Inative/compiler"
INC_V2_SNAPSHOT="$INC_V2 -Inative/check -Inative/check/generated -Inative/compiler/generated -Inative/runtime"
# v2_snapshot_validate()のループ番号は`cbmc --show-loops`の順。番号がずれるとunwinding assertionで落ちる。
SNAP_LOOPS="strlen.0:10,v2_snapshot_validate.0:10,v2_snapshot_validate.1:129,v2_snapshot_validate.2:3,v2_snapshot_validate.3:4,v2_snapshot_validate.4:3,v2_snapshot_validate.5:3,v2_snapshot_validate.6:3,v2_snapshot_validate.7:3,pulsec_v2_validate_layout.0:10,v2_checksum_update_bytes.0:24,v2_checksum_update_bytes.1:8"

if [ "$only_v2" = 0 ]; then
# Refresh dual Custard.c / Custard.simd.c slice for patch-equivalence proofs.
node scripts/slice-custard-patches.mts . build/cbmc-gen

# 名前付きimportだけのグラフなので、名前空間の処理に入ればその時点で失敗させる。
# 条件とelse側は本体のまま残し、キューの初期容量だけを変更できるようにする。
ts_slice=build/cbmc-gen/bundler-tree-shaking.c
sed -n '/^static bool run_tree_shaking(/,/^}/p' native/compiler/bundler.c |
  sed 's/uint32_t wcap = 256U;/uint32_t wcap = TS_WQ_CAP;/
    /if (ib->is_namespace) {/,/^      } else if (ib->origin_mod >= 0 && ib->origin_decl_sym >= 0) {/ {
      /if (ib->is_namespace) {/a\
        assert(0);
      /if (ib->is_namespace) {/b
      /^      } else if (ib->origin_mod >= 0 && ib->origin_decl_sym >= 0) {/b
      d
    }' >"$SCRATCH/tree-shaking.c"
if [ "$(grep -Fc '        assert(0);' "$SCRATCH/tree-shaking.c")" != "1" ] ||
   [ "$(grep -c 'uint32_t wcap = TS_WQ_CAP;' "$SCRATCH/tree-shaking.c")" != "1" ] ||
   [ "$(grep -c '^static bool run_tree_shaking(' "$SCRATCH/tree-shaking.c")" != "1" ] ||
   [ "$(tail -n 1 "$SCRATCH/tree-shaking.c")" != "}" ]; then
  echo "cannot slice run_tree_shaking out of native/compiler/bundler.c" >&2
  exit 1
fi
mv "$SCRATCH/tree-shaking.c" "$ts_slice"
INC_TS="-Ibuild/cbmc-gen $INC_STD -DBND_VERIFY_TREE_SHAKING"

# 各スコープに束縛が1つある場合の候補選択と伝播を本体から抽出する。
sed -n '/} fast_mangle_entry_t;/,/^    };/p
  /uint64_t used = sc->scopes\[sid\].used_mask;/,/int32_t cchild =/p
  /uint64_t avail = ~(blocked_mask | used);/,/^          }$/p' native/compiler/minifier.c >"$SCRATCH/mangle.c"
for marker in 'fast_tab[64]' 'sym_ref_head[idx];' 'sym->mangled_len ='; do
  grep -Fq "$marker" "$SCRATCH/mangle.c" || exit 1
done
mv "$SCRATCH/mangle.c" build/cbmc-gen/minifier-mangle.c
schedule_proof "minifier_capture" "minifier.c (nested mangled names and catch pinning)" \
  "verification/cbmc/verify_minifier.c" "$INC_STD -Ibuild/cbmc-gen -DMIN_VERIFY_CAPTURE" "--function proof_min_capture --unwind 5 --object-bits 12"

# Schedule heaviest proofs first (LPT order) to minimize parallel makespan.
schedule_proof "custard_trivia_from" "Custard.simd.c (trivia_from ASCII fast-path == unmodified Custard.c)" \
  "verification/cbmc/verify_custard_patches.c" "$INC_CUSTARD" "--function proof_custard_trivia_from --unwind 5 --object-bits 12"

schedule_proof "bundler_ts_2x2" "bundler.c (run_tree_shaking: 2 modules x 2 statements, cross-module cycles)" \
  "verification/cbmc/verify_bundler.c" "$INC_TS -DTS_MODS=2U -DTS_STMTS=2U" "--function proof_bnd_tree_shaking --unwind 5 --object-bits 12"

schedule_proof "custard_patches_core" "Custard.simd.c (LUT/word/same_bytes/clear_marks/name_seen == Custard.c)" \
  "verification/cbmc/verify_custard_patches.c" "$INC_CUSTARD" "--function proof_custard_patches_core --unwind 9 --object-bits 12"

schedule_proof "custard_scan_class" "Custard.simd.c (scan_class 17B window == unmodified Custard.c)" \
  "verification/cbmc/verify_custard_patches.c" "$INC_CUSTARD" "--function proof_custard_scan_class --unwind 19 --object-bits 12"

schedule_proof "v2_soundness_types" "v2/types.c (TYPE_POISON/OOB non-absorption in v2_union & v2_instantiate)" \
  "verification/cbmc/verify_v2_soundness.c" "$INC_V2 -DVERIFY_V2_SOUNDNESS_TYPES" "--function proof_v2_soundness_types --unwind 3 --object-bits 12"

schedule_proof "v2_soundness_relate_poison_slot" "v2/relate.c (normalized POISON slots)" \
  "verification/cbmc/verify_v2_soundness.c" "$INC_V2 -DVERIFY_V2_SOUNDNESS_RELATE" "--function proof_v2_soundness_relate_poison_slot --unwind 3 --object-bits 12"

fi

# Full 15-way recursive relate() soundness proofs run in ~1s under TMC's LLVM+Z3 engine
# (plain CBMC MiniSAT2 takes >15m on 15-way recursion; opt in via PULSEC_CBMC_FULL=1).
if [ "$only_v2" = 1 ] || [ "$use_tmc" = "1" ] || [ "${PULSEC_CBMC_FULL:-0}" = "1" ]; then
  schedule_proof "v2_soundness_relate" "v2/relate.c (TYPE_POISON/OOB fail-closed & cache eligibility)" \
    "verification/cbmc/verify_v2_soundness.c" "$INC_V2 -DVERIFY_V2_SOUNDNESS_RELATE" "--function proof_v2_soundness_relate --unwind 3 --object-bits 12"

  schedule_proof "v2_soundness_relate_struct" "v2/relate.c (Array<POISON>, incomplete record & coinductive cycle)" \
    "verification/cbmc/verify_v2_soundness.c" "$INC_V2 -DVERIFY_V2_SOUNDNESS_RELATE" "--function proof_v2_soundness_relate_struct --unwind 3 --object-bits 12"

  for v2_case in \
    "unsupported:unknown V2TypeKind never REL_TRUE" \
    "union_poison:union<POISON> is generation-scoped MAYBE" \
    "mutual:mutually recursive records terminate with REL_TRUE" \
    "cycle_mismatch:mismatching recursive records are REL_FALSE" \
    "cycle_poison:poisoned recursive records are REL_MAYBE"; do
    schedule_proof "v2_soundness_relate_${v2_case%%:*}" "v2/relate.c (${v2_case#*:})" \
      "verification/cbmc/verify_v2_soundness.c" "$INC_V2 -DVERIFY_V2_SOUNDNESS_RELATE" \
      "--function proof_v2_soundness_relate_${v2_case%%:*} --unwind 10 --object-bits 12"
  done

  schedule_proof "v2_relate_cache_soundness" "v2/relate.c (stale epoch/uid, MAYBE & assumption-dependent cache)" \
    "verification/cbmc/verify_v2_engine.c" "$INC_V2 -DVERIFY_V2_RELATE" "--function proof_v2_relate_cache_soundness --unwind 10 --object-bits 12"
fi

if [ "$only_v2" = 0 ]; then
schedule_proof "lowering_log_run" "lowering.c (log_run merge & bounds)" \
  "verification/cbmc/verify_lowering_helpers.c" "$INC_LOW" "--function proof_log_run --unwind 4 --object-bits 12"

schedule_proof "dts_utf8_equiv" "dts.c (tmt_dts_valid_utf8 == RFC 3629 spec)" \
  "verification/cbmc/verify_dts_utf8_buf.c" "$INC_STD" "--function proof_utf8_equivalence --unwind 14 --object-bits 12"

# Shadowing: every nesting of 3 scopes; `var` runs also vary which scope is a function.
for shape in 1:0:false 0:0:false 1:1:false 0:1:false 1:1:true; do
  parent2=${shape%%:*}
  rest=${shape#*:}
  vars=${rest%%:*}
  fn1=${rest#*:}
  schedule_proof "minifier_shadow_p${parent2}_v${vars}_${fn1}" "minifier.c (scope lookup keeps shadowing: parent=$parent2 var=$vars fn=$fn1)" \
    "verification/cbmc/verify_minifier.c" "$INC_STD -DMIN_VERIFY_SCOPE -DP_PARENT2=$parent2 -DP_VARS=$vars -DP_FN1=$fn1 -DP_FN2=false" \
    "--function proof_min_scope_shadowing --unwind 4 --object-bits 12"
done

schedule_proof "bundler_ts_1x4" "bundler.c (run_tree_shaking: 1 module x 4 statements, reachability & leaks)" \
  "verification/cbmc/verify_bundler.c" "$INC_TS -DTS_MODS=1U -DTS_STMTS=4U" "--function proof_bnd_tree_shaking --unwind 5 --object-bits 12"

schedule_proof "bundler_ts_1x3_grow" "bundler.c (run_tree_shaking: 1x3, exact live set, worklist growth/OOM)" \
  "verification/cbmc/verify_bundler.c" "$INC_TS -DTS_MODS=1U -DTS_STMTS=3U -DTS_WQ_CAP=1U" "--function proof_bnd_tree_shaking --unwind 4 --object-bits 12"

schedule_proof "bundler_ts_2x1_grow" "bundler.c (run_tree_shaking: 2x1, exact live set, worklist growth/OOM)" \
  "verification/cbmc/verify_bundler.c" "$INC_TS -DTS_MODS=2U -DTS_STMTS=1U -DTS_WQ_CAP=1U" "--function proof_bnd_tree_shaking --unwind 4 --object-bits 12"

schedule_proof "dts_verify_lexer" "dts-verify.h (dv_next lexer bounds & monotonic progress)" \
  "verification/cbmc/verify_dts_utf8_buf.c" "$INC_STD" "--function proof_dts_verify_lexer_bounds --unwind 7 --object-bits 12"

schedule_proof "analyzer_arena" "analyzer.c (arena alignment, growth, OOM and release)" \
  "verification/cbmc/verify_analyzer.c" "$INC_STD" "--function proof_an_arena_lifecycle --unwind 4 --object-bits 12 --memory-leak-check"

schedule_proof "analyzer_utf16" "analyzer.c (UTF-16 stack/heap boundary, OOM)" \
  "verification/cbmc/verify_analyzer.c" "$INC_STD" "--function proof_an_utf16_alloc --unwind 8 --object-bits 12 --memory-leak-check"

schedule_proof "analyzer_ht" "analyzer.c (symbol rehash and collision, OOM)" \
  "verification/cbmc/verify_analyzer.c" "$INC_STD" "--function proof_an_ht_alloc --unwind 4 --object-bits 12 --memory-leak-check"

schedule_proof "analyzer_group" "analyzer.c (group spill and realloc, OOM)" \
  "verification/cbmc/verify_analyzer.c" "$INC_STD" "--function proof_an_group_alloc --unwind 8 --object-bits 12 --memory-leak-check"

schedule_proof "analyzer_batch" "analyzer.c (batch output and release, OOM)" \
  "verification/cbmc/verify_analyzer.c" "$INC_STD" "--function proof_an_batch_alloc --unwind 4 --object-bits 12 --memory-leak-check"

schedule_proof "analyzer_push" "analyzer.c (an_push_rec stack->heap lifecycle & overflow/OOM)" \
  "verification/cbmc/verify_analyzer.c" "$INC_STD" "--function proof_an_buf_push --unwind 8 --object-bits 12"

schedule_proof "source_map" "source-map.h (VLQ roundtrip, UTF-16 units, terminators, reserve)" \
  "verification/cbmc/verify_source_map.c" "$INC_STD" "--unwind 16"

schedule_proof "fast_strip_buf" "fast-strip.c (buf_grow/buf_append overflow/OOM, blank_span UTF-8)" \
  "verification/cbmc/verify_fast_strip_buf.c" "$INC_STD" "--unwind 16 --object-bits 12"

schedule_proof "dts_buf_lifecycle" "dts.c (dts_buf_t stack->heap lifecycle & overflow)" \
  "verification/cbmc/verify_dts_utf8_buf.c" "$INC_STD" "--function proof_dts_buf_lifecycle --unwind 16 --object-bits 12"

schedule_proof "lowering_write_bytes" "lowering.c (write_bytes limit & overflow)" \
  "verification/cbmc/verify_lowering_helpers.c" "$INC_LOW" "--function proof_write_bytes --unwind 16 --object-bits 12"

schedule_proof "lowering_enum_bit" "lowering.c (enum_apply bitwise/shift/add/sub no-UB)" \
  "verification/cbmc/verify_lowering_helpers.c" "$INC_LOW" "--function proof_enum_apply_no_ub --unwind 4 --object-bits 12"

schedule_proof "lowering_enum_mul" "lowering.c (enum_apply mul/div/mod no-UB)" \
  "verification/cbmc/verify_lowering_helpers.c" "$INC_LOW" "--function proof_enum_apply_mul_div_no_ub --unwind 4 --object-bits 12"

schedule_proof "minifier_buf" "minifier.c (tmt_min_buf_t reserve/append overflow & OOM)" \
  "verification/cbmc/verify_minifier.c" "$INC_STD" "--function proof_min_buf_lifecycle --unwind 8 --object-bits 12"

schedule_proof "minifier_taint" "minifier.c (scope_mark_taint reaches exactly the descendant scopes)" \
  "verification/cbmc/verify_minifier.c" "$INC_STD -DMIN_VERIFY_SCOPE" "--function proof_min_scope_taint --unwind 5 --object-bits 12"

schedule_proof "minifier_sym_ht_grow" "minifier.c (sym_ht_grow rehash keeps bindings; OOM keeps the old table)" \
  "verification/cbmc/verify_minifier.c" "$INC_STD" "--function proof_min_sym_ht_grow --unwind 9 --object-bits 12"

schedule_proof "minifier_mangled_injective" "minifier.c (encode_mangled_name: distinct ordinals, distinct names)" \
  "verification/cbmc/verify_minifier.c" "$INC_STD" "--function proof_min_mangled_injective --unwind 5 --object-bits 12"

schedule_proof "minifier_mangled_reserved" "minifier.c (is_js_reserved rejects every word that cannot be a binding)" \
  "verification/cbmc/verify_minifier.c" "$INC_STD" "--function proof_min_mangled_reserved --unwind 12 --object-bits 12"

schedule_proof "minifier_token_separation" "minifier.c (needs_space_between: no fused words, ++, --, comments)" \
  "verification/cbmc/verify_minifier.c" "$INC_STD" "--function proof_min_token_separation --unwind 3 --object-bits 12"

schedule_proof "bundler_mark_live" "bundler-internal.h (bnd_ts_mark_live_bit monotone & idempotent)" \
  "verification/cbmc/verify_bundler.c" "$INC_STD" "--function proof_bnd_ts_mark_live_bit --unwind 5 --object-bits 12"

schedule_proof "bundler_parse" "bundler-parse.c (identifier decoding and module copy OOM)" \
  "verification/cbmc/verify_bundler.c" "$INC_STD -DBND_VERIFY_PARSE" "--function proof_bnd_parse --unwind 8 --unwindset strlen.0:48 --object-bits 12 --memory-leak-check"

schedule_proof "bundler_arrow_push" "bundler-parse.c (arrow stack growth and OOM)" \
  "verification/cbmc/verify_bundler.c" "$INC_STD -DBND_VERIFY_PARSE" "--function proof_bnd_arrow_push --unwind 5 --object-bits 12 --memory-leak-check"

schedule_proof "bundler_exports" "bundler.c (direct exports and self-star DFS, OOM and release)" \
  "verification/cbmc/verify_bundler.c" "$INC_STD -DBND_VERIFY_EXPORTS" "--function proof_bnd_resolved_exports --unwind 3 --object-bits 12 --memory-leak-check"

schedule_proof "bundler_hoist_rules" "bundler.c (hoist predicates: ESM/lazy/CJS-star, TDZ & const rules)" \
  "verification/cbmc/verify_bundler.c" "$INC_STD -DBND_VERIFY_HOIST" "--function proof_bnd_hoist_rules --unwind 2 --object-bits 12"

schedule_proof "bundler_ht_init" "bundler-internal.h (bnd_u64_set_t init/add/OOM)" \
  "verification/cbmc/verify_bundler.c" "$INC_STD" "--function proof_bnd_u64_set_init_add --unwind 3 --object-bits 12"

schedule_proof "bundler_ht_grow" "bundler-internal.h (bnd_u64_set_t grow/rehash/collisions/OOM)" \
  "verification/cbmc/verify_bundler.c" "$INC_STD" "--function proof_bnd_u64_set_grow_rehash --unwind 5 --object-bits 12"

schedule_proof "bundler_ht_cap" "bundler-internal.h (bnd_next_ht_cap production cap & overflow)" \
  "verification/cbmc/verify_bundler.c" "$INC_STD -DBND_TEST_PROD_CAP" "--function proof_bnd_next_ht_cap --unsigned-overflow-check --unwind 2 --object-bits 12"

schedule_proof "bundler_bitset" "bundler-internal.h (bnd_bitset_words contract)" \
  "verification/cbmc/verify_bundler.c" "$INC_STD -DBND_TEST_PROD_CAP" "--function proof_bnd_bitset_words --unsigned-overflow-check --unwind 2 --object-bits 12"

schedule_proof "c_native_sha256" "cache.h (pulsec_sha256 streaming invariants, padding & NIST vectors)" \
  "verification/cbmc/verify_c_native_core.c" "$INC_CHECK" "--function proof_cache_sha256_streaming --unwind 65 --object-bits 12"

schedule_proof "c_native_project" "project.c (arena alignment/overflow/release & JSONC peek/depth guard)" \
  "verification/cbmc/verify_c_native_core.c" "$INC_CHECK" "--function proof_project_arena_and_json --unwind 5 --object-bits 12"

# C2PULSE excludes the N-API section. Copy both complete definitions verbatim.
sed -n '/^static bool ensure_arena_cap(/,/^}/p; /^static void store_sync_arena(/,/^}/p' native/compiler/addon.c >"$SCRATCH/addon-arena.inc"
mv "$SCRATCH/addon-arena.inc" build/cbmc-gen/addon-arena.inc
schedule_proof "addon_arena" "addon.c (addon_arena_next_cap & ensure_arena_cap realloc/OOM)" \
  "verification/cbmc/verify_addon_arena.c" "$INC_STD -Ibuild/cbmc-gen -DVERIFY_ADDON_ARENA" "--memory-leak-check --function proof_addon_arena_cap_and_realloc --unwind 5 --object-bits 12"

schedule_proof "addon_binding_table" "addon.c (addon_binding_hash_slot & new_binding linear probing)" \
  "verification/cbmc/verify_addon_arena.c" "$INC_STD" "--function proof_addon_binding_table --unwind 5 --object-bits 12"

schedule_proof "v2_parser_grow_rollback" "v2/parser.c (grow/OOM/overflow & checkpoint rollback)" \
  "verification/cbmc/verify_v2_engine.c" "$INC_V2 -DVERIFY_V2_PARSER" "--function proof_v2_parser_grow_and_rollback --unwind 5 --object-bits 12"

schedule_proof "v2_types_union_cap" "v2/types.c (type-table cap/saturation, union dedup/sort & bounds)" \
  "verification/cbmc/verify_v2_engine.c" "$INC_V2 -DVERIFY_V2_TYPES" "--function proof_v2_types_union_and_cap --unwind 5 --object-bits 12"

schedule_proof "v2_relate_cache_bounds" "v2/relate.c (coinductive cache slot, pair bounds & finalization)" \
  "verification/cbmc/verify_v2_engine.c" "$INC_V2 -DVERIFY_V2_RELATE" "--function proof_v2_relate_cache_bounds --unwind 4 --object-bits 12"

schedule_proof "v2_check_lines_arena" "v2/check.c (bounded model: library_line growth/bsearch & arena)" \
  "verification/cbmc/verify_v2_engine.c" "$INC_V2 -DVERIFY_V2_CHECK" "--function proof_v2_check_lines_and_arena --unwind 5 --object-bits 12"

schedule_proof "v2_snapshot_contracts" "v2-snapshot.c (header/layout/count/mask128 contracts)" \
  "verification/cbmc/verify_v2_snapshot.c" "$INC_V2_SNAPSHOT" "--function proof_v2_snapshot_validator --unwind 4 --object-bits 12"

schedule_proof "v2_snapshot_ref_helpers" "v2/snapshot.c (reference range validators, no u32 wraparound)" \
  "verification/cbmc/verify_v2_snapshot_refs.c" "$INC_V2_SNAPSHOT" "--function proof_v2_snapshot_ref_helpers --unwind 5 --object-bits 12"

schedule_proof "v2_snapshot_corrupt_refs" "v2/snapshot.c (v2_snapshot_validate over symbolic corrupt refs)" \
  "verification/cbmc/verify_v2_snapshot_refs.c" "$INC_V2_SNAPSHOT" \
  "--function proof_v2_snapshot_corrupt_refs --unwind 3 --unwindset $SNAP_LOOPS --object-bits 12"

schedule_proof "dts_batch_free" "dts-batch.c (tmt_dts_batch_free_items ownership, NULL & double-free)" \
  "verification/cbmc/verify_dts_batch_free.c" "$INC_STD" "--function proof_dts_batch_free_items --unwind 5 --object-bits 12"

fi

while [ "$ACTIVE" -gt 0 ]; do
  wait_oldest_pid
done

if [ -n "$only_proof" ]; then
  if [ "$PROOF_COUNT" -ne 1 ]; then
    echo "Expected one proof matching --only-proof $only_proof (got $PROOF_COUNT)" >&2
    exit 1
  fi
elif [ "$only_v2" = 1 ] && [ "$PROOF_COUNT" -ne 8 ]; then
  echo "Expected eight v2 soundness proofs" >&2
  exit 1
fi

failed=0
i=1
while [ "$i" -le "$PROOF_COUNT" ]; do
  for rf in "${SCRATCH}/${i}_"*.rc; do
    if [ ! -f "$rf" ] || [ "$(cat "$rf")" != "0" ]; then
      failed=1
    fi
  done
  i=$((i + 1))
done

if [ "$failed" != "0" ]; then
  echo "CBMC verification FAILED." >&2
  exit 1
fi

echo "All ${PROOF_COUNT} CBMC proofs verified successfully (jobs=${JOBS}, solver=${solver_id})."
