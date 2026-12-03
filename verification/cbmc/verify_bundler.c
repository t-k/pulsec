#include <assert.h>
#include <stdint.h>
#include <stdlib.h>

#define TMT_SCALAR_SCANS 1
#define BND_SET_INIT_CAP 2U
#include "bundler-internal.h"

void proof_bnd_u64_set_lifecycle(void) {
  bnd_u64_set_t s = { NULL, 0, 0 };

  uint64_t k1, k2;
  __CPROVER_assume(k1 != 0 && k2 != 0);

  if (bnd_u64_set_add(&s, k1)) {
    assert(bnd_u64_set_has(&s, k1));
    assert(s.count == 1U && s.cap == 2U);
    if (bnd_u64_set_add(&s, k2)) {
      assert(bnd_u64_set_has(&s, k1));
      assert(bnd_u64_set_has(&s, k2));
      assert(s.count <= s.cap);
    }
  }

  /* Verify bitset word calculation never under-allocates */
  uint32_t roots;
  __CPROVER_assume(roots <= 0xFFFFFFC0U);
  uint32_t w = bnd_bitset_words(roots);
  assert(w >= 1U);
  assert((uint64_t)w * 64ULL >= (uint64_t)roots);

  bnd_u64_set_free(&s);
  assert(s.keys == NULL && s.count == 0 && s.cap == 0);
}
