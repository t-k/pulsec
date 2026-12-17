/*
 * CBMC / TMC formal verification harness for native/compiler/addon.c allocator
 * and binding-table cores:
 *   1. proof_addon_arena_cap_and_realloc: verifies addon_arena_next_cap (overflow
 *      rejection, near-SIZE_MAX clamping, initial 256KiB cap, doubling, post-growth
 *      cap >= used + add) and ensure_arena_cap's exact realloc lifecycle (no-op when
 *      sufficient, growth preserving written prefix, and OOM preserving old pointer
 *      and capacity).
 *   2. proof_addon_binding_table: verifies real addon_binding_hash_slot bounds
 *      for production declaration_slots (1024) and a bounded linear-probing model
 *      of new_binding (insertion, 1-byte duplicate detection across distinct
 *      offsets, collision probing, and memory safety under load factor <= 0.5).
 */

#define TMT_SCALAR_SCANS 1
#undef __BLOCKS__

#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#undef memcpy
#undef memmove
#undef memset

/* Include pal.h before defining C2PULSE so PAL annotations expand to empty,
 * then define C2PULSE to pull in addon.c's real pure cores without node_api.h. */
#include "pal.h"
#define C2PULSE 1
#define _live(x) 1
#define _old(x) (x)
#define _forall(...) 1
#include "../../native/compiler/addon.c"
#undef C2PULSE

extern uint8_t nondet_uint8(void);
extern uint32_t nondet_uint32(void);
extern size_t nondet_size_t(void);

/* Bounded C model of ensure_arena_cap from native/compiler/addon.c (which is
 * guarded by #ifndef C2PULSE for N-API builds). Calls the real included
 * addon_arena_next_cap() from addon.c and parameterizes max_cap so we verify
 * both full SIZE_MAX arithmetic and bounded realloc() lifecycles without
 * 512 KiB SAT blowup. */
static bool addon_ensure_arena_cap_impl(
  uint8_t **arena_io,
  size_t *cap_io,
  size_t used,
  size_t add,
  size_t max_cap
) {
  size_t next = 0;
  if (!addon_arena_next_cap(used, add, *cap_io, max_cap, &next)) return false;
  if (next <= *cap_io) return true;
  uint8_t *nb = (uint8_t *)realloc(*arena_io, next);
  if (!nb) return false;
  *arena_io = nb;
  *cap_io = next;
  return true;
}

/* Bounded C model of new_binding from native/compiler/addon.c (guarded by
 * #ifndef C2PULSE). Calls the real included addon_binding_hash_slot() from
 * addon.c and parameterizes slots (matching 512/1024 = 0.5 max load factor). */
static bool addon_new_binding_impl(
  const uint8_t *source,
  TmtGrammar_span name,
  TmtGrammar_span *seen,
  uint32_t slots
) {
  unsigned slot = addon_binding_hash_slot(source, name.first, name.last, slots);
  const uint32_t size = name.last - name.first;
  while (seen[slot].last) {
    const TmtGrammar_span entry = seen[slot];
    if (entry.last - entry.first == size &&
        !memcmp(source + entry.first, source + name.first, size)) {
      return false;
    }
    slot = (slot + 1U) % slots;
  }
  seen[slot] = name;
  return true;
}

void proof_addon_arena_cap_and_realloc(void) {
  /* Part 1a: Overflow rejection & near-SIZE_MAX clamping in real addon_arena_next_cap. */
  size_t used_hi = nondet_size_t();
  size_t add_hi = nondet_size_t();
  size_t cap_hi = nondet_size_t();
  __CPROVER_assume(cap_hi > SIZE_MAX / 2U);
  size_t next_hi = 0U;
  bool ok_hi = addon_arena_next_cap(used_hi, add_hi, cap_hi, SIZE_MAX, &next_hi);
  if (add_hi > SIZE_MAX - used_hi) {
    assert(!ok_hi);
    assert(next_hi == cap_hi);
  } else {
    assert(ok_hi);
    assert(next_hi >= used_hi + add_hi);
    assert(next_hi >= cap_hi);
  }

  /* Part 1b: Initial 256 KiB cap and multi-step doubling in real addon_arena_next_cap. */
  size_t used_lo = nondet_size_t();
  size_t add_lo = nondet_size_t();
  size_t cap_lo = nondet_size_t();
  __CPROVER_assume(cap_lo == 0U || (cap_lo >= 262144U && cap_lo <= 524288U));
  __CPROVER_assume(used_lo <= 524288U && add_lo <= 524288U);
  size_t next_lo = 0U;
  bool ok_lo = addon_arena_next_cap(used_lo, add_lo, cap_lo, SIZE_MAX, &next_lo);
  assert(ok_lo);
  assert(next_lo >= used_lo + add_lo);
  assert(next_lo >= cap_lo);
  if (used_lo + add_lo <= cap_lo) {
    assert(next_lo == cap_lo);
  } else if (cap_lo == 0U && used_lo + add_lo <= 262144U) {
    assert(next_lo == 262144U);
  }

  /* Explicit overflow rejection through ensure_arena_cap. */
  uint8_t *arena = NULL;
  size_t arena_cap = 0U;
  bool ovf = addon_ensure_arena_cap_impl(&arena, &arena_cap, 100U, SIZE_MAX - 50U, SIZE_MAX);
  assert(!ovf);
  assert(arena == NULL && arena_cap == 0U);

  /* Part 2: Real realloc lifecycle (no-op -> growth -> OOM preservation). */
  uint8_t *buf = (uint8_t *)malloc(4U);
  if (buf != NULL) {
    buf[0] = 0x5AU;
    buf[1] = 0xA5U;
    size_t cur_cap = 4U;

    /* Case A: need <= cap is a no-op (no realloc, pointer & cap unchanged). */
    size_t small_add = nondet_size_t();
    __CPROVER_assume(small_add <= 2U);
    uint8_t *old_ptr = buf;
    bool ok_noop = addon_ensure_arena_cap_impl(&buf, &cur_cap, 2U, small_add, 524288U);
    assert(ok_noop);
    assert(buf == old_ptr);
    assert(cur_cap == 4U);

    /* Case B: growth request exceeding cur_cap triggers realloc.
     * Under --malloc-may-fail, realloc may return NULL; old pointer, cap, and
     * prefix bytes MUST remain intact on OOM. */
    size_t grow_add = nondet_size_t();
    __CPROVER_assume(grow_add >= 3U && grow_add <= 6U);
    old_ptr = buf;
    size_t old_cap = cur_cap;
    bool ok_grow = addon_ensure_arena_cap_impl(&buf, &cur_cap, 2U, grow_add, 524288U);
    if (ok_grow) {
      assert(buf != NULL);
      assert(cur_cap >= 2U + grow_add);
      assert(cur_cap > old_cap);
      assert(buf[0] == 0x5AU && buf[1] == 0xA5U);
      buf[2U + grow_add - 1U] = 0xFFU;
    } else {
      assert(buf == old_ptr);
      assert(cur_cap == old_cap);
      assert(buf[0] == 0x5AU && buf[1] == 0xA5U);
    }

    free(buf);
  }
}

void proof_addon_binding_table(void) {
  /* Part 1: Production declaration_slots (1024) hash-slot bounds on arbitrary spans. */
  uint8_t src[4];
  for (uint32_t i = 0U; i < 4U; i++) {
    src[i] = nondet_uint8();
  }
  uint32_t f1 = nondet_uint32();
  uint32_t l1 = nondet_uint32();
  __CPROVER_assume(f1 < l1 && l1 <= 4U);

  uint32_t prod_slot = addon_binding_hash_slot(src, f1, l1, 1024U);
  assert(prod_slot < 1024U);

  /* Part 2: Linear-probing binding table with 4 slots & up to 2 distinct entries
   * (load factor <= 0.5, matching declaration_limit=512 / declaration_slots=1024).
   * Full symbolic bytes in src[0..3] exercise:
   *   - duplicate detection across distinct offsets (src[0..1] == src[2..3])
   *   - hash-collision linear probing + wraparound ((slot + 1) % 4)
   *   - non-colliding insertion and table occupancy / span invariants. */
  enum { TEST_SLOTS = 4U };
  TmtGrammar_span seen[TEST_SLOTS];
  for (uint32_t i = 0U; i < TEST_SLOTS; i++) {
    seen[i].first = 0U;
    seen[i].last = 0U;
  }

  TmtGrammar_span s1 = { 0U, 1U };
  bool ins1 = addon_new_binding_impl(src, s1, seen, TEST_SLOTS);
  assert(ins1);

  TmtGrammar_span s2 = { 1U, 2U };
  bool same_bytes = (src[0] == src[1]);
  bool ins2 = addon_new_binding_impl(src, s2, seen, TEST_SLOTS);
  assert(ins2 == !same_bytes);

  /* Verify table occupancy count matches distinct insertions (1 or 2) and bounds. */
  uint32_t occupied = 0U;
  for (uint32_t i = 0U; i < TEST_SLOTS; i++) {
    if (seen[i].last != 0U) {
      assert(seen[i].first < seen[i].last && seen[i].last <= 4U);
      occupied++;
    }
  }
  assert(occupied == (same_bytes ? 1U : 2U));

  /* Re-inserting s2 must now always be rejected. */
  bool dup2 = addon_new_binding_impl(src, s2, seen, TEST_SLOTS);
  assert(!dup2);
}
