/*
 * CBMC formal verification harness for native/compiler/analyzer.c:
 *   1. proof_an_buf_push: verifies overflow safety, stack->heap transition, and OOM handling.
 *   2. proof_analyzer_bounds: verifies memory safety, bounds safety, and monotonic progress
 *      of `tmt_analyze_module` over arbitrary byte sequences (including unterminated strings,
 *      comments, templates, regexes, JSX tags, and non-ASCII bytes).
 */

#define TMT_SCALAR_SCANS 1
#define TMT_AN_STACK_RECS 2U
#include "analyzer.c"

#include <assert.h>

unsigned char __CPROVER_nondet_uchar(void);
unsigned int __CPROVER_nondet_uint(void);

void proof_an_buf_push(void) {
  tmt_an_result_t res;
  tmt_an_result_init(&res);

  /* Force stack->heap transition with small initial cap so CBMC explores growth quickly. */
  res.buf.cap = 2;

  for (unsigned i = 0; i < 4; i++) {
    uint32_t idx = an_push_rec(&res.buf, TMT_AN_REC_IMPORT, 0, i, i + 1, 0, 1, 0, 0, 0);
    if (idx != TMT_AN_NONE) {
      assert(idx < res.buf.count);
      assert(res.buf.count <= res.buf.cap);
      assert(res.buf.data != NULL);
    } else {
      assert(res.buf.oom);
    }
  }
  tmt_an_result_free(&res);
}

void proof_analyzer_bounds(void) {
  uint8_t input[12];
  for (unsigned i = 0; i < sizeof(input); i++) {
    input[i] = __CPROVER_nondet_uchar();
  }
  uint32_t len = __CPROVER_nondet_uint();
  __CPROVER_assume(len <= sizeof(input));

  uint32_t opts = __CPROVER_nondet_uint();
  __CPROVER_assume((opts & ~(TMT_AN_OPT_TSX | TMT_AN_OPT_UTF16_OFFS | TMT_AN_OPT_CJS | TMT_AN_OPT_HAS_NON_ASCII)) == 0);

  tmt_an_result_t res;
  bool ok = tmt_analyze_module(input, len, opts, &res);
  if (ok) {
    assert(res.buf.count <= res.buf.cap);
    for (uint32_t i = 0; i < res.buf.count; i++) {
      uint32_t *slot = res.buf.data + ((size_t)i * TMT_AN_RECORD_WORDS);
      assert(slot[1] <= len);
      assert(slot[2] <= len);
    }
  }
  tmt_an_result_free(&res);
}
