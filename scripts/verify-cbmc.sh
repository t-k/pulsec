#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

# Prefer system /usr/bin compiler over custom shims if present on macOS.
if [ -x /usr/bin/clang ]; then
  PATH="/usr/bin:$PATH"
  export PATH
fi

cbmc=${CBMC_EXE:-$(command -v cbmc 2>/dev/null || true)}
if [ -z "$cbmc" ]; then
  echo "cbmc not found in PATH (install via 'brew install cbmc' or 'apt-get install cbmc')" >&2
  exit 1
fi

run_proof() {
  label=$1
  shift
  printf '[cbmc] %s ... ' "$label"
  out=$("$cbmc" "$@" 2>&1) || {
    echo "FAILED"
    printf '%s\n' "$out" | tail -n 30 >&2
    exit 1
  }
  echo "OK"
}

COMMON_FLAGS="--bounds-check --pointer-check --signed-overflow-check --div-by-zero-check --unwinding-assertions --malloc-may-fail --malloc-fail-null"

run_proof "source-map.h (VLQ roundtrip, UTF-16 units, terminators, reserve)" \
  verification/cbmc/verify_source_map.c \
  -I native/compiler -I native/runtime \
  $COMMON_FLAGS --unwind 16

run_proof "fast-strip.c (buf_grow & buf_append overflow/OOM)" \
  verification/cbmc/verify_fast_strip_buf.c \
  -I native/compiler -I native/runtime \
  $COMMON_FLAGS --unwind 16 --object-bits 12

run_proof "dts.c (tmt_dts_valid_utf8 == RFC 3629 spec)" \
  verification/cbmc/verify_dts_utf8_buf.c \
  --function proof_utf8_equivalence \
  -I native/compiler -I native/runtime \
  $COMMON_FLAGS --unwind 14 --object-bits 12

run_proof "dts.c (dts_buf_t stack->heap lifecycle & overflow)" \
  verification/cbmc/verify_dts_utf8_buf.c \
  --function proof_dts_buf_lifecycle \
  -I native/compiler -I native/runtime \
  $COMMON_FLAGS --unwind 16 --object-bits 12

run_proof "dts-verify.h (dv_next lexer bounds & monotonic progress)" \
  verification/cbmc/verify_dts_utf8_buf.c \
  --function proof_dts_verify_lexer_bounds \
  -I native/compiler -I native/runtime \
  $COMMON_FLAGS --unwind 7 --object-bits 12

run_proof "lowering.c (write_bytes limit & overflow)" \
  verification/cbmc/verify_lowering_helpers.c \
  --function proof_write_bytes \
  -I native/compiler -I native/compiler/generated -I native/runtime \
  $COMMON_FLAGS --unwind 16 --object-bits 12

run_proof "lowering.c (log_run merge & bounds)" \
  verification/cbmc/verify_lowering_helpers.c \
  --function proof_log_run \
  -I native/compiler -I native/compiler/generated -I native/runtime \
  $COMMON_FLAGS --unwind 4 --object-bits 12

run_proof "lowering.c (enum_apply bitwise/shift/add/sub no-UB)" \
  verification/cbmc/verify_lowering_helpers.c \
  --function proof_enum_apply_no_ub \
  -I native/compiler -I native/compiler/generated -I native/runtime \
  $COMMON_FLAGS --unwind 4 --object-bits 12

run_proof "lowering.c (enum_apply mul/div/mod no-UB)" \
  verification/cbmc/verify_lowering_helpers.c \
  --function proof_enum_apply_mul_div_no_ub \
  -I native/compiler -I native/compiler/generated -I native/runtime \
  $COMMON_FLAGS --unwind 4 --object-bits 12

run_proof "analyzer.c (an_push_rec stack->heap lifecycle & overflow/OOM)" \
  verification/cbmc/verify_analyzer.c \
  --function proof_an_buf_push \
  -I native/compiler -I native/runtime \
  $COMMON_FLAGS --unwind 8 --object-bits 12

run_proof "minifier.c (tmt_min_buf_t reserve/append overflow & OOM)" \
  verification/cbmc/verify_minifier.c \
  --function proof_min_buf_lifecycle \
  -I native/compiler -I native/runtime \
  $COMMON_FLAGS --unwind 8 --object-bits 12

run_proof "bundler-internal.h (bnd_u64_set_t init/add/OOM)" \
  verification/cbmc/verify_bundler.c \
  --function proof_bnd_u64_set_init_add \
  -I native/compiler -I native/runtime \
  $COMMON_FLAGS --unwind 3 --object-bits 12

run_proof "bundler-internal.h (bnd_u64_set_t grow/rehash/collisions/OOM)" \
  verification/cbmc/verify_bundler.c \
  --function proof_bnd_u64_set_grow_rehash \
  -I native/compiler -I native/runtime \
  $COMMON_FLAGS --unwind 5 --object-bits 12

run_proof "bundler-internal.h (bnd_next_ht_cap production cap & overflow)" \
  verification/cbmc/verify_bundler.c \
  -DBND_TEST_PROD_CAP \
  --function proof_bnd_next_ht_cap \
  -I native/compiler -I native/runtime \
  $COMMON_FLAGS --unsigned-overflow-check --unwind 2 --object-bits 12

run_proof "bundler-internal.h (bnd_bitset_words contract)" \
  verification/cbmc/verify_bundler.c \
  -DBND_TEST_PROD_CAP \
  --function proof_bnd_bitset_words \
  -I native/compiler -I native/runtime \
  $COMMON_FLAGS --unsigned-overflow-check --unwind 2 --object-bits 12

echo "All 15 CBMC proofs verified successfully."
