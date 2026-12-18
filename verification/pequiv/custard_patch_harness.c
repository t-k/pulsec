#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include "Custard.h"

/* Directly include auto-sliced unmodified KaRaMeL Custard.c or simdSource()-patched Custard.simd.c. */
#ifdef PULSEC_PEQUIV_PATCHED
#include "custard_slice_patched.c"
#else
#include "custard_slice_orig.c"
#endif

static TmtPulseMemory_tape make_tape(const uint8_t *buf, uint32_t size, uint8_t *marks, uint32_t cap) {
  TmtPulseMemory_tape t;
  t.source = (uint8_t *)buf;
  t.size = size;
  t.marks = marks;
  t.capacity = cap;
  t.bindings = NULL;
  return t;
}

bool pequiv_custard_ident_start(uint8_t ch) {
  return TmtGrammar_identifier_start(ch);
}

bool pequiv_custard_ident_continue(uint8_t ch) {
  return TmtGrammar_identifier_continue(ch);
}

uint64_t pequiv_custard_word8(const uint8_t *buf, uint32_t fuel, uint64_t init) {
  uint32_t f = fuel & 7U;
  TmtPulseMemory_tape t = make_tape(buf, 8U, NULL, 0U);
  return TmtPulseParser_word(t, 0U, f, init);
}

uint64_t pequiv_custard_word_full8(const uint8_t *buf, uint64_t init) {
  TmtPulseMemory_tape t = make_tape(buf, 8U, NULL, 0U);
  return TmtPulseParser_word(t, 0U, 8U, init);
}

bool pequiv_custard_same_bytes16(const uint8_t *buf, uint32_t len) {
  uint32_t n = len & 15U;
  TmtPulseMemory_tape t = make_tape(buf, 32U, NULL, 0U);
  return TmtPulseParser_same_bytes(t, 0U, 16U, n);
}

void pequiv_custard_clear_marks16(uint8_t *marks) {
  TmtPulseMemory_tape t = make_tape(NULL, 0U, marks, 16U);
  TmtPulseMemory_clear_marks(t);
}

uint32_t pequiv_custard_scan_class16(const uint8_t *buf, uint32_t code) {
  uint32_t c = code & 3U;
  return TmtPulseScan_scan_class((uint8_t *)buf, 16U, 0U, c);
}

uint32_t pequiv_custard_line_comment16(const uint8_t *buf) {
  TmtPulseMemory_tape t = make_tape(buf, 16U, NULL, 0U);
  TmtPulseParser_cursor cur = TmtPulseParser_line_comment(t, 0U, 16U);
  return (cur.at << 2) | (cur.ok ? 2U : 0U) | (cur.newline ? 1U : 0U);
}

uint32_t pequiv_custard_block_comment17(const uint8_t *buf, bool nl) {
  TmtPulseMemory_tape t = make_tape(buf, 17U, NULL, 0U);
  TmtPulseParser_cursor cur = TmtPulseParser_block_comment(t, 0U, nl, 17U);
  return (cur.at << 2) | (cur.ok ? 2U : 0U) | (cur.newline ? 1U : 0U);
}

uint32_t pequiv_custard_string_end16(const uint8_t *buf, uint8_t delim, bool extended) {
  TmtPulseMemory_tape t = make_tape(buf, 16U, NULL, 0U);
  TmtPulseParser_cursor cur = TmtPulseParser_string_end(t, 0U, delim, 16U, extended);
  return (cur.at << 2) | (cur.ok ? 2U : 0U) | (cur.newline ? 1U : 0U);
}
