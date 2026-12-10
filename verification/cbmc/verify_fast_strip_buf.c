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

extern uint8_t nondet_uint8(void);
extern uint32_t nondet_uint32(void);

/* Independent of blank_span: stepping tmt_utf8_step (proved RFC 3629-equivalent through
 * tmt_dts_valid_utf8 in verify_dts_utf8_buf.c) consumes the whole span. */
static bool span_valid_utf8(const uint8_t *s, uint32_t first, uint32_t last) {
  uint32_t i = first;
  while (i < last) {
    const size_t width = tmt_utf8_step(s, last, i);
    if (width == 0) return false;
    i += (uint32_t)width;
  }
  return true;
}

/* blank_span must never rewrite bytes outside [first, last) or a CR/LF inside it, and on
 * success every erased byte must be ASCII space or one of the fixed whitespace encodings of
 * a scalar that was well-formed UTF-8 (regression: a truncated 3-byte lead used to overwrite
 * the following newline). */
void proof_blank_span(void) {
  uint8_t input[8];
  char output[8];
  for (uint32_t i = 0; i < sizeof(input); ++i) input[i] = nondet_uint8();
  const uint32_t first = nondet_uint32(), last = nondet_uint32();
  __CPROVER_assume(first < last && last <= sizeof(input));
  fs_t parser = { .src = input, .size = sizeof(input), .out = output };
  blank_span(&parser, first, last, false);
  assert(!parser.failed);
  assert(parser.edited);
  for (uint32_t i = 0; i < sizeof(input); ++i) {
    if (i < first || i >= last || input[i] == '\r' || input[i] == '\n')
      assert((uint8_t)output[i] == input[i]);
  }
  if (!parser.erasure_failed) {
    assert(span_valid_utf8(input, first, last));
    uint32_t i = first;
    while (i < last) {
      const size_t width = tmt_utf8_step(input, last, i);
      assert(width >= 1 && width <= 4);
      if (width == 1) assert(output[i] == (input[i] == '\r' || input[i] == '\n' ? (char)input[i] : ' '));
      if (width == 2) assert((uint8_t)output[i] == 0xc2 && (uint8_t)output[i + 1] == 0xa0);
      if (width == 3) assert((uint8_t)output[i] == 0xe2 && (uint8_t)output[i + 1] == 0x80 && (uint8_t)output[i + 2] == 0x82);
      if (width == 4) assert(output[i] == ' ' && (uint8_t)output[i + 1] == 0xef && (uint8_t)output[i + 2] == 0xbb && (uint8_t)output[i + 3] == 0xbf);
      i += (uint32_t)width;
    }
  } else {
    assert(!span_valid_utf8(input, first, last));
  }
}

int main(void) {
  proof_buf_grow_and_append();
  proof_blank_span();
  return 0;
}
