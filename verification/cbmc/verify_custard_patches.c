/*
 * CBMC/TMC equivalence proof: unmodified KaRaMeL Custard.c vs
 * scripts/native-simd-source.mjs-patched Custard.simd.c.
 *
 * Composes with verification/pequiv.json (28/28 F* LRAT-checked LLVM IR
 * equivalence proofs of ARM64 NEON and x86_64 SSE2 tmt_simd_scan.h kernels
 * against their PAL-proved TMT_SCALAR_SCANS specifications):
 *   NEON / SSE2 intrinsics ==(pulse-equiv LRAT)== TMT_SCALAR_SCANS
 *   TMT_SCALAR_SCANS patched Custard.simd.c ==(CBMC/TMC)== unmodified Custard.c
 */

#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#define TMT_SCALAR_SCANS 1

#include "custard_dual_cbmc.h"

extern uint8_t nondet_uint8(void);
extern uint32_t nondet_uint32(void);
extern uint64_t nondet_uint64(void);
extern bool nondet_bool(void);

static void fill_nondet(uint8_t *buf, size_t n) {
  for (size_t i = 0; i < n; i++) {
    buf[i] = nondet_uint8();
  }
}

/* Core non-16B-window patches: LUT, word bswap64, same_bytes memcmp,
 * clear_marks memset, name_seen direct-array, trivia_from ASCII fast-path. */
void proof_custard_patches_core(void) {
  /* 1. TmtGrammar_identifier_start & identifier_continue: exhaustive over all 256 bytes. */
  uint8_t ch = nondet_uint8();
  assert(orig_TmtGrammar_identifier_start(ch) == patched_TmtGrammar_identifier_start(ch));
  assert(orig_TmtGrammar_identifier_continue(ch) == patched_TmtGrammar_identifier_continue(ch));

  /* 2. TmtPulseParser_word: 8-byte little-endian bswap64 fast-path vs KaRaMeL loop. */
  uint8_t wbuf[8];
  fill_nondet(wbuf, 8u);
  uint32_t wsize = nondet_uint32();
  __CPROVER_assume(wsize <= 8u);
  uint32_t wat = nondet_uint32();
  __CPROVER_assume(wat <= 8u);
  uint32_t wfuel = nondet_uint32();
  __CPROVER_assume(wfuel <= 8u);
  uint64_t wval = nondet_uint64();
  TmtPulseMemory_tape wtape = {0};
  wtape.source = wbuf;
  wtape.size = wsize;
  assert(orig_TmtPulseParser_word(wtape, wat, wfuel, wval) ==
         patched_TmtPulseParser_word(wtape, wat, wfuel, wval));

  /* 3. TmtPulseParser_same_bytes: memcmp fast-path vs KaRaMeL loop. */
  uint8_t sbuf[8];
  fill_nondet(sbuf, 8u);
  uint32_t ssize = nondet_uint32();
  __CPROVER_assume(ssize <= 8u);
  uint32_t sleft = nondet_uint32();
  uint32_t sright = nondet_uint32();
  uint32_t slen = nondet_uint32();
  __CPROVER_assume(sleft <= 8u && sright <= 8u && slen <= 8u);
  TmtPulseMemory_tape stape = {0};
  stape.source = sbuf;
  stape.size = ssize;
  assert(orig_TmtPulseParser_same_bytes(stape, sleft, sright, slen) ==
         patched_TmtPulseParser_same_bytes(stape, sleft, sright, slen));

  /* 4. TmtPulseMemory_clear_marks: memset fast-path vs Pulse_Lib_Array_zeroize. */
  uint8_t m1[8], m2[8];
  for (size_t i = 0; i < 8u; i++) {
    uint8_t v = nondet_uint8();
    m1[i] = v;
    m2[i] = v;
  }
  uint32_t mcap = nondet_uint32();
  __CPROVER_assume(mcap <= 8u);
  TmtPulseMemory_tape mt1 = {0}, mt2 = {0};
  mt1.marks = m1;
  mt1.capacity = mcap;
  mt2.marks = m2;
  mt2.capacity = mcap;
  orig_TmtPulseMemory_clear_marks(mt1);
  patched_TmtPulseMemory_clear_marks(mt2);
  for (size_t i = 0; i < 8u; i++) {
    assert(m1[i] == m2[i]);
  }

  /* 5. TmtPulseParser_name_seen: direct-array + memcmp fast-path vs KaRaMeL loop. */
  uint8_t nbuf[4];
  fill_nondet(nbuf, 4u);
  uint32_t nsize = nondet_uint32();
  __CPROVER_assume(nsize <= 4u);
  TmtPulseMemory_binding_name bindings[2];
  for (size_t i = 0; i < 2u; i++) {
    uint32_t f = nondet_uint32();
    uint32_t l = nondet_uint32();
    __CPROVER_assume(f <= 4u && l <= 4u);
    bindings[i].span.first = f;
    bindings[i].span.last = l;
    uint8_t ns = nondet_uint8();
    __CPROVER_assume(ns <= 2u);
    bindings[i].namespace0 = (TmtPulseMemory_binding_namespace)ns;
  }
  TmtPulseMemory_tape ntape = {0};
  ntape.source = nbuf;
  ntape.size = nsize;
  ntape.bindings = bindings;
  uint32_t nbase = nondet_uint32();
  uint32_t nfloor = nondet_uint32();
  uint32_t nused = nondet_uint32();
  uint32_t npos = nondet_uint32();
  uint32_t nlen = nondet_uint32();
  uint8_t nns = nondet_uint8();
  __CPROVER_assume(nbase == 0u && nfloor <= 2u && nused <= 2u);
  __CPROVER_assume(npos <= 4u && nlen <= 4u && nns <= 2u);
  assert(orig_TmtPulseParser_name_seen(
             ntape, nbase, nfloor, nused, npos, nlen, (TmtPulseMemory_binding_namespace)nns) ==
         patched_TmtPulseParser_name_seen(
             ntape, nbase, nfloor, nused, npos, nlen, (TmtPulseMemory_binding_namespace)nns));
}

/* TmtPulseParser_trivia_from (ASCII fast-path + slow-path + comments) on 4-byte buffer. */
void proof_custard_trivia_from(void) {
  uint8_t tbuf[4];
  fill_nondet(tbuf, 4u);
  uint32_t tsize = nondet_uint32();
  uint32_t tat = nondet_uint32();
  uint32_t tfuel = nondet_uint32();
  bool tnl = nondet_bool();
  __CPROVER_assume(tsize <= 4u && tat <= 4u && tfuel <= 4u);
  TmtPulseMemory_tape ttape = {0};
  ttape.source = tbuf;
  ttape.size = tsize;
  TmtPulseParser_cursor r_orig = orig_TmtPulseParser_trivia_from(ttape, tat, tnl, tfuel);
  TmtPulseParser_cursor r_pat = patched_TmtPulseParser_trivia_from(ttape, tat, tnl, tfuel);
  assert(r_orig.at == r_pat.at);
  assert(r_orig.ok == r_pat.ok);
  assert(r_orig.newline == r_pat.newline);
}

/* 17-byte window scan_class equivalence (all 4 class codes: space, ident, digit, hspace). */
void proof_custard_scan_class(void) {
  uint8_t cbuf[17];
  fill_nondet(cbuf, 17u);
  uint32_t csize = nondet_uint32();
  uint32_t cstart = nondet_uint32();
  uint8_t ccode = nondet_uint8();
  __CPROVER_assume(csize <= 17u && cstart <= csize && ccode <= 3u);
  assert(orig_TmtPulseScan_scan_class(cbuf, csize, cstart, ccode) ==
         patched_TmtPulseScan_scan_class(cbuf, csize, cstart, ccode));
}
