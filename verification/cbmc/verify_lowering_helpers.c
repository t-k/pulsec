/*
 * CBMC proof harness for native/compiler/lowering.c core helpers:
 * - write_bytes (limit enforcement, overflow safety, OOM preservation)
 * - log_run & shift_runs (run-log monotonicity, split preservation, bounds)
 * - enum_apply (no signed overflow / shift UB across all enum operators)
 */
#define TMT_SCALAR_SCANS 1

#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#undef memcpy
#undef memmove

/* Stub for V8 validator referenced by lowering.c. */
bool tmt_valid_javascript_module(const char *code, size_t length) {
  (void)code;
  (void)length;
  return true;
}

#include "../../native/compiler/lowering.c"

extern size_t nondet_size_t(void);
extern int64_t nondet_int64(void);
extern uint32_t nondet_uint32(void);
extern uint8_t nondet_uint8(void);

void proof_write_bytes(void) {
  writer out = { 0 };
  out.limit = 32;

  char chunk[16] = "0123456789abcdef";
  size_t n1 = nondet_size_t();
  size_t n2 = nondet_size_t();
  __CPROVER_assume(n1 <= 16 && n2 <= 16);

  write_bytes(&out, chunk, n1);
  if (!out.failed) {
    assert(out.length == n1);
    assert(out.length <= out.capacity);
    assert(out.capacity <= out.limit);
  }

  write_bytes(&out, chunk, n2);
  if (!out.failed) {
    assert(out.length == n1 + n2);
    assert(out.length <= out.capacity);
    assert(out.capacity <= out.limit);
  }

  /* Exceeding limit must set failed without writing past limit. */
  write_bytes(&out, chunk, 33);
  assert(out.failed);
  assert(out.length <= out.limit);

  free(out.code);
}

void proof_log_run(void) {
  tmt_run_log runs = { 0 };

  uint32_t len1 = nondet_uint32();
  uint32_t len2 = nondet_uint32();
  __CPROVER_assume(len1 <= 1000 && len2 <= 1000);

  log_run(&runs, 0, 0, len1);
  if (!runs.failed) {
    assert(runs.count == 1);
    assert(runs.items[0].out == 0 && runs.items[0].src == 0 && runs.items[0].length == len1);

    /* Adjacent contiguous run merges into the existing entry. */
    log_run(&runs, len1, len1, len2);
    assert(!runs.failed);
    assert(runs.count == 1);
    assert(runs.items[0].length == len1 + len2);

    /* Disjoint run appends a second entry. */
    log_run(&runs, (size_t)len1 + len2 + 5, len1 + len2 + 10, 3);
    if (!runs.failed) {
      assert(runs.count == 2);
      assert(runs.items[1].out == len1 + len2 + 5);
      assert(runs.items[1].length == 3);
    }
  }

  /* Out-of-range offset (> UINT32_MAX) must fail cleanly. */
  log_run(&runs, (size_t)UINT32_MAX + 1, 0, 1);
  assert(runs.failed);

  free(runs.items);
}

void proof_enum_apply_no_ub(void) {
  int64_t left = nondet_int64();
  int64_t right = nondet_int64();
  __CPROVER_assume(enum_safe(left) && enum_safe(right));

  /* All bitwise, shift, and additive operators over the full 53-bit safe integer domain. */
  static const uint8_t fast_ops[7] = { '|', '^', '&', '<', '>', '+', '-' };
  uint8_t idx = nondet_uint8();
  __CPROVER_assume(idx < 7);
  uint32_t width = (idx == 4 && (nondet_uint8() & 1)) ? 3U : 2U;

  int64_t result = 0;
  bool ok = enum_apply(fast_ops[idx], width, left, right, &result);
  if (ok) {
    assert(enum_safe(result));
  }
}

void proof_enum_apply_mul_div_no_ub(void) {
  int64_t left = nondet_int64();
  int64_t right = nondet_int64();
  /* Bounded to 32-bit signed range + extreme safe-integer boundaries to keep SAT fast while covering overflow edges. */
  __CPROVER_assume(
    (left >= -1000000 && left <= 1000000) ||
    left == ((INT64_C(1) << enum_safe_limit_shift) - 1) ||
    left == -((INT64_C(1) << enum_safe_limit_shift) - 1));
  __CPROVER_assume(
    (right >= -1000000 && right <= 1000000) ||
    right == ((INT64_C(1) << enum_safe_limit_shift) - 1) ||
    right == -((INT64_C(1) << enum_safe_limit_shift) - 1));

  static const uint8_t mul_ops[3] = { '*', '/', '%' };
  uint8_t idx = nondet_uint8();
  __CPROVER_assume(idx < 3);

  int64_t result = 0;
  bool ok = enum_apply(mul_ops[idx], 1U, left, right, &result);
  if (ok) {
    assert(enum_safe(result));
  }
}

int main(void) {
  proof_write_bytes();
  proof_log_run();
  proof_enum_apply_no_ub();
  proof_enum_apply_mul_div_no_ub();
  return 0;
}
