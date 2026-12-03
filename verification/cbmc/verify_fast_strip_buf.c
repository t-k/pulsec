/*
 * CBMC proof harness for native/compiler/fast-strip.c buffer primitives.
 *
 * Includes fast-strip.c directly (with TMT_SCALAR_SCANS=1) to verify
 * buf_grow / buf_append overflow safety, OOM preservation, and len <= cap.
 */
#define TMT_SCALAR_SCANS 1

#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>

#include "../../native/compiler/fast-strip.c"

extern size_t nondet_size_t(void);
extern char nondet_char(void);

void proof_buf_grow_and_append(void) {
  fs_lower_buf_t lb = { 0 };
  size_t hint = nondet_size_t();
  __CPROVER_assume(hint <= 64);

  char in1[8];
  for (size_t i = 0; i < 8; i++) in1[i] = nondet_char();
  size_t n1 = nondet_size_t();
  __CPROVER_assume(n1 <= 8);

  bool ok1 = buf_append(&lb, hint, in1, n1);
  if (ok1) {
    assert(!lb.failed);
    assert(lb.len == n1);
    assert(lb.len <= lb.cap);
    if (n1 > 0) assert(lb.data != NULL);
  } else {
    assert(lb.failed);
  }

  /* Test overflow boundary: extra near SIZE_MAX must fail cleanly without wrapping. */
  size_t saved_len = lb.len;
  size_t saved_cap = lb.cap;
  size_t huge = nondet_size_t();
  __CPROVER_assume(huge >= SIZE_MAX - 4096);

  bool ok_huge = buf_grow(&lb, hint, huge);
  assert(!ok_huge);
  assert(lb.failed);
  assert(lb.len == saved_len);
  assert(lb.cap == saved_cap);

  free(lb.data);
  free(lb.runs);
}

int main(void) {
  proof_buf_grow_and_append();
  return 0;
}
