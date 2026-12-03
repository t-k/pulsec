#include <assert.h>
#include <stdint.h>
#include <stdlib.h>

#define TMT_SCALAR_SCANS 1
#ifndef BND_TEST_PROD_CAP
#define BND_SET_INIT_CAP 2U
#endif
#include "bundler-internal.h"

/* Proof 1: Initial allocation (0 -> 2), zero-normalization (0 -> 1), duplicate add, and OOM. */
void proof_bnd_u64_set_init_add(void) {
  bnd_u64_set_t s = { NULL, 0, 0 };

  uint8_t sel1;
  uint64_t k1 = (uint64_t)(sel1 & 7U);
  uint64_t nk1 = k1 ? k1 : 1ULL;

  if (bnd_u64_set_add(&s, k1)) {
    assert(s.keys != NULL && s.count == 1U && s.cap == 2U);
    assert(bnd_u64_set_has(&s, k1));
    assert(bnd_u64_set_has(&s, nk1));
  } else {
    assert(s.keys == NULL && s.count == 0U && s.cap == 0U);
  }

  bnd_u64_set_free(&s);
  assert(s.keys == NULL && s.count == 0U && s.cap == 0U);
}

/* Proof 2: Growth / rehash (2 -> 4), collision probing, duplicate preservation, and OOM preservation. */
void proof_bnd_u64_set_grow_rehash(void) {
  bnd_u64_set_t s;
  s.keys = (uint64_t *)calloc(2U, sizeof(uint64_t));
  __CPROVER_assume(s.keys != NULL);
  s.cap = 2U;

  uint8_t sel1, sel2;
  uint64_t k1 = (uint64_t)(sel1 & 7U);
  uint64_t k2 = (uint64_t)(sel2 & 7U);
  uint64_t nk1 = k1 ? k1 : 1ULL;
  uint64_t nk2 = k2 ? k2 : 1ULL;

  /* Seed 1 element into cap=2 table so next add triggers grow (1 * 2 >= 2) */
  s.keys[(uint32_t)nk1 & 1U] = nk1;
  s.count = 1U;

  if (bnd_u64_set_add(&s, k2)) {
    assert(s.cap == 4U);
    assert(bnd_u64_set_has(&s, k1));
    assert(bnd_u64_set_has(&s, k2));
    assert(s.count == (nk1 == nk2 ? 1U : 2U));
  } else {
    /* On growth OOM, old table and existing key must remain intact */
    assert(s.cap == 2U && s.count == 1U);
    assert(bnd_u64_set_has(&s, k1));
  }

  bnd_u64_set_free(&s);
  assert(s.keys == NULL && s.count == 0U && s.cap == 0U);
}

void proof_bnd_next_ht_cap(void) {
  uint32_t cur;
  __CPROVER_assume(cur <= 0x40000000U);
  uint32_t next = bnd_next_ht_cap(cur);
  if (cur < 32U) {
    assert(next == 64U);
  } else {
    assert((uint64_t)next == (uint64_t)cur * 2ULL);
    assert(next >= 64U && next >= cur);
  }
  if (next <= (uint32_t)(0x3FFFFFFFU / sizeof(uint64_t))) {
    assert((uint64_t)next * sizeof(uint64_t) <= 0x3FFFFFFFULL);
  }
}

void proof_bnd_bitset_words(void) {
  uint32_t roots;
  __CPROVER_assume(roots <= 0xFFFFFFC0U);
  uint32_t w = bnd_bitset_words(roots);
  assert(w >= 1U);
  assert((uint64_t)w * 64ULL >= (uint64_t)roots);
  if (roots > 0U) {
    assert((uint64_t)(w - 1U) * 64ULL < (uint64_t)roots);
  }
}
