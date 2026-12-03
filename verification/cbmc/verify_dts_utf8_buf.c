/*
 * CBMC proof harness for native/compiler/dts.c (UTF-8 validator & dts_buf_t).
 *
 * Includes the real dts.c with TMT_SCALAR_SCANS=1 so static helpers are
 * verified directly without hand-transcribed copies.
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

#include "../../native/compiler/dts.c"

extern uint8_t nondet_uint8(void);
extern size_t nondet_size_t(void);

/* Independent scalar RFC 3629 UTF-8 specification for bounded inputs. */
static bool spec_valid_utf8(const uint8_t *s, size_t n) {
  size_t i = 0;
  while (i < n) {
    uint8_t b0 = s[i];
    if (b0 <= 0x7Fu) {
      i += 1;
    } else if (b0 >= 0xC2u && b0 <= 0xDFu) {
      if (i + 2 > n) return false;
      if ((s[i + 1] & 0xC0u) != 0x80u) return false;
      i += 2;
    } else if (b0 == 0xE0u) {
      if (i + 3 > n) return false;
      if (s[i + 1] < 0xA0u || s[i + 1] > 0xBFu) return false;
      if ((s[i + 2] & 0xC0u) != 0x80u) return false;
      i += 3;
    } else if ((b0 >= 0xE1u && b0 <= 0xECu) || (b0 >= 0xEEu && b0 <= 0xEFu)) {
      if (i + 3 > n) return false;
      if ((s[i + 1] & 0xC0u) != 0x80u) return false;
      if ((s[i + 2] & 0xC0u) != 0x80u) return false;
      i += 3;
    } else if (b0 == 0xEDu) {
      if (i + 3 > n) return false;
      if (s[i + 1] < 0x80u || s[i + 1] > 0x9Fu) return false;
      if ((s[i + 2] & 0xC0u) != 0x80u) return false;
      i += 3;
    } else if (b0 == 0xF0u) {
      if (i + 4 > n) return false;
      if (s[i + 1] < 0x90u || s[i + 1] > 0xBFu) return false;
      if ((s[i + 2] & 0xC0u) != 0x80u) return false;
      if ((s[i + 3] & 0xC0u) != 0x80u) return false;
      i += 4;
    } else if (b0 >= 0xF1u && b0 <= 0xF3u) {
      if (i + 4 > n) return false;
      if ((s[i + 1] & 0xC0u) != 0x80u) return false;
      if ((s[i + 2] & 0xC0u) != 0x80u) return false;
      if ((s[i + 3] & 0xC0u) != 0x80u) return false;
      i += 4;
    } else if (b0 == 0xF4u) {
      if (i + 4 > n) return false;
      if (s[i + 1] < 0x80u || s[i + 1] > 0x8Fu) return false;
      if ((s[i + 2] & 0xC0u) != 0x80u) return false;
      if ((s[i + 3] & 0xC0u) != 0x80u) return false;
      i += 4;
    } else {
      return false;
    }
  }
  return true;
}

void proof_utf8_equivalence(void) {
  /* Size up to 12 covers the 8-byte SWAR fast skip + 4-byte UTF-8 boundary. */
  uint8_t buf[12];
  for (size_t i = 0; i < 12; i++) buf[i] = nondet_uint8();
  size_t len = nondet_size_t();
  __CPROVER_assume(len <= 12);

  bool actual = tmt_dts_valid_utf8(buf, len);
  bool expected = spec_valid_utf8(buf, len);
  assert(actual == expected);
}

void proof_dts_buf_lifecycle(void) {
  char stack_mem[8];
  dts_buf_t b;
  buf_init_stack(&b, stack_mem, 4);
  assert(b.len == 0 && b.cap == 4 && b.data == stack_mem && !b.oom);
  assert(b.data[0] == '\0');

  /* Append within stack capacity. */
  buf_append(&b, "ab", 2);
  assert(!b.oom && b.len == 2 && b.data == stack_mem);
  assert(b.data[2] == '\0');

  /* Trigger stack -> heap transition (2 + 4 + 1 = 7 > 4, cap grows to 8). */
  char payload[4] = "0123";
  buf_append(&b, payload, 4);
  if (!b.oom) {
    assert(b.len == 6);
    assert(b.cap >= 7);
    assert(b.data != stack_mem);
    assert(b.data[0] == 'a');
    assert(b.data[1] == 'b');
    assert(b.data[2] == '0');
    assert(b.data[5] == '3');
    assert(b.data[6] == '\0');
  }

  /* Overflow check: requesting near SIZE_MAX must fail cleanly without UB. */
  bool ov = buf_reserve(&b, SIZE_MAX - 2);
  assert(!ov && b.oom);

  buf_free(&b);
  assert(b.data == NULL && b.len == 0 && b.cap == 0);
}

void proof_dts_verify_lexer_bounds(void) {
  uint8_t buf[5];
  for (uint32_t i = 0; i < 5U; i++) buf[i] = nondet_uint8();
  uint32_t len = (uint32_t)nondet_size_t();
  __CPROVER_assume(len <= 5U);
  uint32_t pos = (uint32_t)nondet_size_t();
  __CPROVER_assume(pos <= len);
  bool allow_regex = (nondet_uint8() & 1U) != 0;

  dv_t p = dv_init(buf, pos, len, false, false, false);
  p.allow_regex = allow_regex;
  if (dv_next(&p)) {
    assert(p.pos >= pos);
    assert(p.pos <= len);
    assert(p.tok.start <= p.tok.end);
    assert(p.tok.end <= len);
    if (p.tok.kind != DV_TOK_EOF) {
      assert(p.pos > pos);
    }
  }
}

int main(void) {
  proof_utf8_equivalence();
  proof_dts_buf_lifecycle();
  return 0;
}
