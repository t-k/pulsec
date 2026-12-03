#include <assert.h>
#include <stdint.h>
#include <stdlib.h>

#define TMT_SCALAR_SCANS 1
#include "minifier.c"

void proof_min_buf_lifecycle(void) {
  tmt_min_buf_t b;
  tmt_min_buf_init(&b);

  uint8_t chunk[4];
  for (uint32_t i = 0; i < 4U; i++) {
    chunk[i] = (uint8_t)('a' + i);
  }

  for (uint32_t step = 0; step < 3U; step++) {
    uint32_t n;
    __CPROVER_assume(n <= 4U);
    size_t prev_len = b.len;
    bool ok = tmt_min_buf_append(&b, chunk, n);
    if (ok) {
      assert(!b.oom);
      assert(b.len == prev_len + n);
      assert(b.len <= b.cap);
    } else {
      assert(b.oom);
    }
  }

  /* Test overflow guard on huge extra request */
  size_t huge = SIZE_MAX - b.len + 1U;
  if (b.len > 0) {
    bool ok_huge = tmt_min_buf_reserve(&b, huge);
    assert(!ok_huge);
    assert(b.oom);
  }

  tmt_min_buf_free(&b);
  assert(b.data == NULL);
  assert(b.len == 0);
  assert(b.cap == 0);
}
