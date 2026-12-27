#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

fstar=${FSTAR_EXE:-fstar.exe}
krml=${KARAMEL_EXE:-krml}
cbmc=${CBMC_EXE:-cbmc}
pal=${PAL_EXE:-$(command -v pal 2>/dev/null || echo "$HOME/.local/share/toolchains/pal/target/release/pal")}
pal_root=${PAL_ROOT:-"$HOME/.local/share/toolchains/pal"}
pict_check=${PICT_CHECK_EXE:-pict-check}
out=native/check/generated
work=$(mktemp -d "${TMPDIR:-/tmp}/pulsec-type-flow.XXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/cache" "$work/pal_flow" "$work/pal_ir" "$work/pal_ops" "$work/pal_stmt" "$work/pal_snap" "$work/pal_cache"

# TypeIR has no functional postcondition. Keep the sole observation boundary
# transparent, including the graph, operand order, fuel and recorded answer.
stmt=proof/fstar/PulsecStmtCheck.fst
boundary=$(sed -n '/^fn query_subtype$/,/^}$/p' "$stmt" | sed -n '/^{$/,$p' | tr -s '[:space:]' ' ')
expected=$(tr -s '[:space:]' ' ' <<'EOF'
{
  let res = IR.is_subtype kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                          n_types n_elems n_props src dst fuel;
  GR.write query (Some (snapshot s_k s_f s_m s_a s_b s_e s_pk s_pt s_pf, n_types, n_elems, n_props, src, dst, fuel, res));
  res
}
EOF
)
if [ "$(grep -c 'IR[.]is_subtype' "$stmt")" -ne 1 ] || [ "$boundary" != "$expected" ]; then
  echo "Unexpected subtype observation boundary in $stmt" >&2
  exit 1
fi

for module in PulsecTypeSets PulsecTypeFlow PulsecTypeIR PulsecTypeOps PulsecStmtCheck PulsecV2Snapshot; do
  "$fstar" --report_assumes error --include proof/fstar --cache_checked_modules \
    --cache_dir "$work/cache" "proof/fstar/$module.fst"
done

# The assignment proof must reject swapping union offsets and lengths.
mutant="$work/PulsecStmtCheck.fst"
sed '/^fn exec_assign$/,/^}$/s/query_subtype #query kinds flags masks data_a data_b/query_subtype #query kinds flags masks data_b data_a/' "$stmt" >"$mutant"
if cmp -s "$stmt" "$mutant" || "$fstar" --report_assumes error --include proof/fstar \
    --cache_dir "$work/cache" "$mutant" >"$work/swap.log" 2>&1; then
  echo "Missing or verified exec_assign graph swap mutant" >&2
  exit 1
fi
if ! grep -q 'assign_spec' "$work/swap.log"; then
  cat "$work/swap.log" >&2
  exit 1
fi

"$fstar" --report_assumes error --include proof/fstar --cache_dir "$work/cache" \
  --codegen KrmlC \
  --custard_entry PulsecTypeSets.subset \
  --custard_entry PulsecTypeSets.fits \
  --custard_entry PulsecTypeSets.is_singleton \
  --custard_entry PulsecTypeSets.disjoint \
  --custard_entry PulsecTypeFlow.join_reachable \
  --custard_entry PulsecTypeFlow.join_batch \
  --custard_entry PulsecTypeFlow.coalesce_nullish \
  --custard_entry PulsecTypeFlow.distribute_cond3 \
  --custard_entry PulsecTypeFlow.check_assign_flow \
  --custard_entry PulsecTypeFlow.check_assign_valid \
  --custard_entry PulsecTypeFlow.check_member_access \
  --custard_entry PulsecTypeFlow.check_arg_assignable \
  --custard_entry PulsecTypeFlow.join_env_batch \
  --custard_entry PulsecTypeFlow.widen_captured_batch \
  -o "$work/type-flow.krml" proof/fstar/PulsecTypeFlow.fst
"$krml" -minimal -drop Prims -ftail-calls -add-early-include '"tmt_krml_runtime.h"' \
  -skip-compilation -tmpdir "$work" "$work/type-flow.krml"

"$fstar" --report_assumes error --include proof/fstar --cache_dir "$work/cache" \
  --codegen KrmlC \
  --custard_entry PulsecTypeIR.is_subtype \
  --custard_entry PulsecTypeIR.find_prop \
  -o "$work/type-ir.krml" proof/fstar/PulsecTypeIR.fst
"$krml" -minimal -drop Prims -ftail-calls -add-early-include '"tmt_krml_runtime.h"' \
  -bundle "Custard=*[rename=PulsecTypeIR,rename-prefix]" \
  -skip-compilation -tmpdir "$work" "$work/type-ir.krml"

"$fstar" --report_assumes error --include proof/fstar --cache_dir "$work/cache" \
  --codegen KrmlC \
  --custard_entry PulsecTypeOps.lookup_prop \
  --custard_entry PulsecTypeOps.check_call \
  --custard_entry PulsecTypeOps.check_binary_op \
  --custard_entry PulsecTypeOps.check_index \
  -o "$work/type-ops.krml" proof/fstar/PulsecTypeOps.fst
"$krml" -minimal -drop Prims -ftail-calls -add-early-include '"tmt_krml_runtime.h"' \
  -bundle "Custard=*[rename=PulsecTypeOps,rename-prefix]" \
  -skip-compilation -tmpdir "$work" "$work/type-ops.krml"

"$fstar" --report_assumes error --include proof/fstar --cache_dir "$work/cache" \
  --codegen KrmlC \
  --custard_entry PulsecStmtCheck.check_stmts \
  -o "$work/stmt-check.krml" proof/fstar/PulsecStmtCheck.fst
"$krml" -minimal -drop Prims -ftail-calls -add-early-include '"tmt_krml_runtime.h"' \
  -bundle "Custard=*[rename=PulsecStmtCheck,rename-prefix]" \
  -skip-compilation -tmpdir "$work" "$work/stmt-check.krml"

"$fstar" --report_assumes error --include proof/fstar --cache_dir "$work/cache" \
  --codegen KrmlC \
  --custard_entry PulsecV2Snapshot.validate_header \
  --custard_entry PulsecV2Snapshot.validate_section_step \
  --custard_entry PulsecV2Snapshot.validate_counts \
  --custard_entry PulsecV2Snapshot.mask128_contains \
  --custard_entry PulsecV2Snapshot.mask128_subset \
  -o "$work/v2-snapshot.krml" proof/fstar/PulsecV2Snapshot.fst
"$krml" -minimal -drop Prims -ftail-calls -add-early-include '"tmt_krml_runtime.h"' \
  -bundle "Custard=*[rename=PulsecV2Snapshot,rename-prefix]" \
  -skip-compilation -tmpdir "$work" "$work/v2-snapshot.krml"

if grep -q 'init_globals' "$work/Custard.c" "$work/Custard.h" "$work/PulsecTypeIR.c" "$work/PulsecTypeIR.h" "$work/PulsecTypeOps.c" "$work/PulsecTypeOps.h" "$work/PulsecStmtCheck.c" "$work/PulsecStmtCheck.h" "$work/PulsecV2Snapshot.c" "$work/PulsecV2Snapshot.h"; then
  echo "Unexpected init_globals in KaRaMeL output" >&2
  exit 1
fi
if grep -q 'krml_checked_int_t' "$work/Custard.c" "$work/Custard.h" "$work/PulsecTypeIR.c" "$work/PulsecTypeIR.h" "$work/PulsecTypeOps.c" "$work/PulsecTypeOps.h" "$work/PulsecStmtCheck.c" "$work/PulsecStmtCheck.h" "$work/PulsecV2Snapshot.c" "$work/PulsecV2Snapshot.h"; then
  echo "Unexpected krml_checked_int_t in KaRaMeL output" >&2
  exit 1
fi

"${CC:-cc}" -std=c11 -Werror -Wall -Wextra -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
  -c "$work/Custard.c" -o "$work/core.o"
"${CC:-cc}" -std=c11 -Werror -Wall -Wextra -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
  -c native/check/type-flow.c -o "$work/type-flow.o"
"${CC:-cc}" -std=c11 -Werror -Wall -Wextra -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
  -c "$work/PulsecTypeIR.c" -o "$work/type-ir-core.o"
"${CC:-cc}" -std=c11 -Werror -Wall -Wextra -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
  -c native/check/type-ir.c -o "$work/type-ir.o"
"${CC:-cc}" -std=c11 -Werror -Wall -Wextra -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
  -c "$work/PulsecTypeOps.c" -o "$work/type-ops-core.o"
"${CC:-cc}" -std=c11 -Werror -Wall -Wextra -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
  -c native/check/type-ops.c -o "$work/type-ops.o"
"${CC:-cc}" -std=c11 -Werror -Wall -Wextra -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
  -c "$work/PulsecStmtCheck.c" -o "$work/stmt-check-core.o"
"${CC:-cc}" -std=c11 -Werror -Wall -Wextra -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
  -c native/check/stmt-check.c -o "$work/stmt-check.o"
"${CC:-cc}" -std=c11 -Werror -Wall -Wextra -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
  -c "$work/PulsecV2Snapshot.c" -o "$work/v2-snapshot-core.o"
"${CC:-cc}" -std=c11 -Werror -Wall -Wextra -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
  -c native/check/v2-snapshot.c -o "$work/v2-snapshot.o"

# C-with-PAL verification of the C boundary contracts.
"$pal" -q --portable -Inative/check -Inative/compiler -Inative/runtime -DC2PULSE \
  --only-function pulsec_check_join_batch \
  --only-function pulsec_check_join_env_batch \
  --only-function pulsec_check_widen_captured_batch \
  native/check/type-flow.c -o "$work/pal_flow"
for pal_fn in pulsec_check_join_batch pulsec_check_join_env_batch pulsec_check_widen_captured_batch; do
  "$fstar" --report_assumes error --z3rlimit 30 --warn_error -241-247-271-288 \
    --include "$pal_root/pulse" --include "$work/pal_flow" \
    --cache_checked_modules --cache_dir "$work/pal_cache" \
    "$work/pal_flow/FuncImpl_${pal_fn}.fst"
done
"$pal" -q --portable -Inative/check -Inative/compiler -Inative/runtime -DC2PULSE \
  --only-function pulsec_check_is_subtype \
  native/check/type-ir.c -o "$work/pal_ir"
"$fstar" --report_assumes error --z3rlimit 30 --warn_error -241-247-271-288 \
  --include "$pal_root/pulse" --include "$work/pal_ir" \
  --cache_checked_modules --cache_dir "$work/pal_cache" \
  "$work/pal_ir/FuncImpl_pulsec_check_is_subtype.fst"
"$pal" -q --portable -Inative/check -Inative/compiler -Inative/runtime -DC2PULSE \
  --only-function pulsec_check_stmt_caps \
  --only-function pulsec_check_stmts \
  native/check/stmt-check.c -o "$work/pal_stmt"
for pal_fn in pulsec_check_stmt_caps pulsec_check_stmts; do
  verified=0
  for fst in "$work/pal_stmt/Func_${pal_fn}.fst" "$work/pal_stmt/FuncImpl_${pal_fn}.fst"; do
    if [ -f "$fst" ]; then
      "$fstar" --report_assumes error --z3rlimit 30 --warn_error -241-247-271-288 \
        --include "$pal_root/pulse" --include "$work/pal_stmt" \
        --cache_checked_modules --cache_dir "$work/pal_cache" "$fst"
      verified=1
    fi
  done
  if [ "$verified" -eq 0 ]; then
    echo "ERROR: no generated .fst found for $pal_fn in $work/pal_stmt" >&2
    exit 1
  fi
done

"$pal" -q --portable -Inative/check -Inative/compiler -Inative/runtime -DC2PULSE \
  --only-function pulsec_check_type_ops_caps \
  --only-function pulsec_check_lookup_prop \
  --only-function pulsec_check_call \
  --only-function pulsec_check_binary_op \
  --only-function pulsec_check_index \
  native/check/type-ops.c -o "$work/pal_ops"
for pal_fn in pulsec_check_type_ops_caps pulsec_check_lookup_prop pulsec_check_call pulsec_check_binary_op pulsec_check_index; do
  verified=0
  for fst in "$work/pal_ops/Func_${pal_fn}.fst" "$work/pal_ops/FuncImpl_${pal_fn}.fst"; do
    if [ -f "$fst" ]; then
      "$fstar" --report_assumes error --z3rlimit 30 --warn_error -241-247-271-288 \
        --include "$pal_root/pulse" --include "$work/pal_ops" \
        --cache_checked_modules --cache_dir "$work/pal_cache" "$fst"
      verified=1
    fi
  done
  if [ "$verified" -eq 0 ]; then
    echo "ERROR: no generated .fst found for $pal_fn in $work/pal_ops" >&2
    exit 1
  fi
done

"$pal" -q --portable -Inative/check -Inative/compiler -Inative/runtime -DC2PULSE \
  --only-function pulsec_v2_validate_header \
  --only-function pulsec_v2_validate_layout \
  --only-function pulsec_v2_validate_counts \
  --only-function pulsec_v2_mask128_contains \
  --only-function pulsec_v2_mask128_subset \
  native/check/v2-snapshot.c -o "$work/pal_snap"
for pal_fn in pulsec_v2_validate_header pulsec_v2_validate_layout pulsec_v2_validate_counts pulsec_v2_mask128_contains pulsec_v2_mask128_subset; do
  verified=0
  for fst in "$work/pal_snap/Func_${pal_fn}.fst" "$work/pal_snap/FuncImpl_${pal_fn}.fst"; do
    if [ -f "$fst" ]; then
      "$fstar" --report_assumes error --z3rlimit 30 --warn_error -241-247-271-288 \
        --include "$pal_root/pulse" --include "$work/pal_snap" \
        --cache_checked_modules --cache_dir "$work/pal_cache" "$fst"
      verified=1
    fi
  done
  if [ "$verified" -eq 0 ]; then
    echo "ERROR: no generated .fst found for $pal_fn in $work/pal_snap" >&2
    exit 1
  fi
done

# Model checking: prefer targeted-model-checking (tmc) when available, falling back to cbmc.
tmc=${TMC_EXE:-$(command -v tmc 2>/dev/null || true)}
if [ -z "$tmc" ] && [ -x "$HOME/work/targeted-model-checking/tmc" ]; then
  tmc="$HOME/work/targeted-model-checking/tmc"
fi
cbmc_path=$PATH
if [ "$(uname -s)" = Darwin ]; then
  cbmc_path=/usr/bin:$cbmc_path
fi
cbmc_fail=0
if [ -n "$tmc" ] && [ -x "$tmc" ]; then
  PATH=$cbmc_path "$tmc" --engine independent --unwind 4 \
    -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
    --unit "$work/Custard.c" --unit native/check/type-flow.c \
    verification/cbmc/verify_check_type_flow.c \
    proof_check_type_flow proof_check_type_batch proof_check_env_and_widen >"$work/cbmc1.log" 2>&1 &
  p1=$!
  PATH=$cbmc_path "$tmc" --engine cbmc --unwind 2 \
    -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
    --unit "$work/PulsecTypeIR.c" --unit native/check/type-ir.c \
    verification/cbmc/verify_check_type_ir.c proof_check_type_ir >"$work/cbmc2.log" 2>&1 &
  p2=$!
  PATH=$cbmc_path "$tmc" --engine cbmc --unwind 3 \
    -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
    --unit "$work/PulsecTypeOps.c" --unit native/check/type-ops.c \
    verification/cbmc/verify_check_type_ops.c proof_check_type_ops >"$work/cbmc3.log" 2>&1 &
  p3=$!
  PATH=$cbmc_path "$tmc" --engine cbmc --unwind 3 \
    -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
    --unit "$work/PulsecStmtCheck.c" --unit native/check/stmt-check.c \
    verification/cbmc/verify_check_stmt.c proof_check_stmt_exec >"$work/cbmc4.log" 2>&1 &
  p4=$!
  PATH=$cbmc_path "$tmc" --engine cbmc --unwind 4 \
    -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
    --unit "$work/PulsecV2Snapshot.c" --unit native/check/v2-snapshot.c \
    verification/cbmc/verify_v2_snapshot.c proof_v2_snapshot_validator >"$work/cbmc5.log" 2>&1 &
  p5=$!
  for idx in 1 2 3 4 5; do
    eval "pid=\$p$idx"
    if ! wait "$pid"; then
      cat "$work/cbmc$idx.log" >&2
      cbmc_fail=1
    else
      cat "$work/cbmc$idx.log"
    fi
  done
else
  cbmc_sat_flags="--slice-formula --drop-unused-functions"
  cadical_exe=${CADICAL_EXE:-$(command -v cadical 2>/dev/null || true)}
  if [ -n "$cadical_exe" ]; then
    cbmc_sat_flags="$cbmc_sat_flags --external-sat-solver $cadical_exe"
  fi
  # Run the 6 independent CBMC proofs in parallel to keep verification fast.
  PATH=$cbmc_path "$cbmc" $cbmc_sat_flags -I native/runtime -I native/compiler -I native/check -I "$work" \
    --function proof_check_type_flow \
    --bounds-check --pointer-check --undefined-shift-check \
    "$work/Custard.c" native/check/type-flow.c verification/cbmc/verify_check_type_flow.c >"$work/cbmc1.log" 2>&1 &
  p1=$!
  PATH=$cbmc_path "$cbmc" $cbmc_sat_flags -I native/runtime -I native/compiler -I native/check -I "$work" \
    --function proof_check_type_batch \
    --bounds-check --pointer-check --undefined-shift-check \
    --unwind 4 --unwinding-assertions \
    "$work/Custard.c" native/check/type-flow.c verification/cbmc/verify_check_type_flow.c >"$work/cbmc2.log" 2>&1 &
  p2=$!
  PATH=$cbmc_path "$cbmc" $cbmc_sat_flags -I native/runtime -I native/compiler -I native/check -I "$work" \
    --function proof_check_env_and_widen \
    --bounds-check --pointer-check --undefined-shift-check \
    --unwind 4 --unwinding-assertions \
    "$work/Custard.c" native/check/type-flow.c verification/cbmc/verify_check_type_flow.c >"$work/cbmc3.log" 2>&1 &
  p3=$!
  PATH=$cbmc_path "$cbmc" $cbmc_sat_flags -I native/runtime -I native/compiler -I native/check -I "$work" \
    --function proof_check_type_ir \
    --bounds-check --pointer-check --undefined-shift-check \
    --unwind 2 --unwinding-assertions \
    "$work/PulsecTypeIR.c" native/check/type-ir.c verification/cbmc/verify_check_type_ir.c >"$work/cbmc4.log" 2>&1 &
  p4=$!
  PATH=$cbmc_path "$cbmc" $cbmc_sat_flags -I native/runtime -I native/compiler -I native/check -I "$work" \
    --function proof_check_type_ops \
    --bounds-check --pointer-check --undefined-shift-check \
    --unwind 3 --unwinding-assertions \
    "$work/PulsecTypeOps.c" native/check/type-ops.c verification/cbmc/verify_check_type_ops.c >"$work/cbmc5.log" 2>&1 &
  p5=$!
  PATH=$cbmc_path "$cbmc" $cbmc_sat_flags -I native/runtime -I native/compiler -I native/check -I "$work" \
    --function proof_check_stmt_exec \
    --bounds-check --pointer-check --undefined-shift-check \
    --unwind 3 --unwinding-assertions \
    "$work/PulsecStmtCheck.c" native/check/stmt-check.c verification/cbmc/verify_check_stmt.c >"$work/cbmc6.log" 2>&1 &
  p6=$!
  PATH=$cbmc_path "$cbmc" $cbmc_sat_flags -I native/runtime -I native/compiler -I native/check -I "$work" \
    --function proof_v2_snapshot_validator \
    --bounds-check --pointer-check --undefined-shift-check \
    --unwind 4 --unwinding-assertions \
    "$work/PulsecV2Snapshot.c" native/check/v2-snapshot.c verification/cbmc/verify_v2_snapshot.c >"$work/cbmc7.log" 2>&1 &
  p7=$!
  for idx in 1 2 3 4 5 6 7; do
    eval "pid=\$p$idx"
    if ! wait "$pid"; then
      cat "$work/cbmc$idx.log" >&2
      cbmc_fail=1
    else
      tail -n 3 "$work/cbmc$idx.log"
    fi
  done
fi
if [ "$cbmc_fail" -ne 0 ]; then
  exit 1
fi

# PICT table validation and ASan+UBSan execution against the generated tables.
"$pict_check" verification/pict/type_batch.pict verification/pict/type_batch.seed.tsv verification/pict/type_batch.tsv
"$pict_check" verification/pict/type_ir.pict verification/pict/type_ir.seed.tsv verification/pict/type_ir.tsv
"$pict_check" verification/pict/stmt_check.pict verification/pict/stmt_check.seed.tsv verification/pict/stmt_check.tsv
san_cc=${CC:-cc}
if [ "$(uname -s)" = Darwin ] && [ -x /usr/bin/clang ]; then
  san_cc=/usr/bin/clang
fi
pgs_root=${PGS_ROOT:-$HOME/work/proof-guided-sanitizer}
pgs_cc_bin="$pgs_root/bin/pgs-cc"
pgs_verify_bin="$pgs_root/bin/pgs-verify"
if [ -x "$pgs_cc_bin" ] && [ -x "$pgs_verify_bin" ] && [ "${PULSEC_DISABLE_PGS:-0}" != "1" ]; then
  "$pgs_verify_bin" --cache-dir "$work/pgs-cache" -I native/runtime -I native/compiler -I native/check -I "$work" \
    native/check/type-flow.c native/check/type-ir.c native/check/stmt-check.c \
    -o "$work/pgs.cert.json" -- -std=c11
  "$pgs_cc_bin" --pgs-cert="$work/pgs.cert.json" -std=c11 -Werror -Wall -Wextra \
    -fsanitize=address,undefined -fno-sanitize-recover=all \
    -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
    "$work/Custard.c" native/check/type-flow.c verification/cbmc/test_type_batch_pict.c \
    -o "$work/test_type_batch_pict"
  "$work/test_type_batch_pict" verification/pict/type_batch.tsv
  "$pgs_cc_bin" --pgs-cert="$work/pgs.cert.json" -std=c11 -Werror -Wall -Wextra \
    -fsanitize=address,undefined -fno-sanitize-recover=all \
    -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
    "$work/PulsecTypeIR.c" native/check/type-ir.c verification/cbmc/test_type_ir_pict.c \
    -o "$work/test_type_ir_pict"
  "$work/test_type_ir_pict" verification/pict/type_ir.tsv
  "$pgs_cc_bin" --pgs-cert="$work/pgs.cert.json" -std=c11 -Werror -Wall -Wextra \
    -fsanitize=address,undefined -fno-sanitize-recover=all \
    -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
    "$work/PulsecStmtCheck.c" native/check/stmt-check.c verification/cbmc/test_stmt_check_pict.c \
    -o "$work/test_stmt_check_pict"
  "$work/test_stmt_check_pict" verification/pict/stmt_check.tsv
else
  "$san_cc" -std=c11 -Werror -Wall -Wextra -fsanitize=address,undefined -fno-sanitize-recover=all \
    -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
    "$work/Custard.c" native/check/type-flow.c verification/cbmc/test_type_batch_pict.c \
    -o "$work/test_type_batch_pict"
  "$work/test_type_batch_pict" verification/pict/type_batch.tsv
  "$san_cc" -std=c11 -Werror -Wall -Wextra -fsanitize=address,undefined -fno-sanitize-recover=all \
    -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
    "$work/PulsecTypeIR.c" native/check/type-ir.c verification/cbmc/test_type_ir_pict.c \
    -o "$work/test_type_ir_pict"
  "$work/test_type_ir_pict" verification/pict/type_ir.tsv
  "$san_cc" -std=c11 -Werror -Wall -Wextra -fsanitize=address,undefined -fno-sanitize-recover=all \
    -Inative/runtime -Inative/compiler -Inative/check -I"$work" \
    "$work/PulsecStmtCheck.c" native/check/stmt-check.c verification/cbmc/test_stmt_check_pict.c \
    -o "$work/test_stmt_check_pict"
  "$work/test_stmt_check_pict" verification/pict/stmt_check.tsv
fi

case "${1:-}" in
  --update) mkdir -p "$out" ;;
  '') ;;
  *) echo 'Usage: scripts/verify-check-core.sh [--update]' >&2; exit 2 ;;
esac
for file in Custard.c Custard.h PulsecTypeIR.c PulsecTypeIR.h PulsecTypeOps.c PulsecTypeOps.h PulsecStmtCheck.c PulsecStmtCheck.h PulsecV2Snapshot.c PulsecV2Snapshot.h; do
  sed 's/[[:blank:]]*$//; /KaRaMeL invocation:/d; ${/^$/d;}' "$work/$file" >"$work/stable"
  if [ "${1:-}" = '--update' ]; then
    cp "$work/stable" "$out/$file"
  else
    diff -u "$out/$file" "$work/stable"
  fi
done
