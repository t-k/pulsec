#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include "Custard.h"

/* memcmpの等値判定だけを使う箇所で、外部呼び出しを避ける。 */
static inline __attribute__((always_inline)) int compare_bytes(const uint8_t *a, const uint8_t *b, size_t n) {
  int diff = 0;
  for (size_t i = 0; i < n; ++i) diff |= a[i] ^ b[i];
  return diff;
}

#include <string.h>
#define memcmp compare_bytes
#define parse_state(t, s, m) dispatch_result(t, s, 0)
#define TmtPulseParser_module_sequence(t, s, ...) dispatch_result(t, s, 1)
#define TmtPulseParser_valid_private_log(t, count, fuel) ((count) == 1U)
/* 構造体の戻り先に由来するnoaliasを避けてconsumeを展開する。 */
#define PEQUIV_CONSUME(t, s, b) __extension__ ({ \
  TmtPulseParser_parser_state result = (s); \
  if (!result.status) { \
    if (TmtPulseParser_same(t, result.offset, b)) result.offset = TmtPulseParser_next(result.offset); \
    else result = TmtPulseParser_failed(result, 1U); \
  } \
  result; \
})
#define TmtPulseParser_comparison(t, s, f) __extension__ ({ \
  TmtPulseParser_parser_state expr = (s); \
  expr.status = (t).source[32] & 7U; \
  if (!expr.status) { \
    uint32_t stop = expr.offset + 1U + ((t).source[33] & 15U); \
    if (stop <= (t).size) expr.offset = stop; \
    else expr.status = 1U; \
  } \
  (TmtPulseParser_parsed){.parser = expr}; \
})
#define TmtPulseParser_mixed_locals_status 6U

static inline TmtPulseParser_parser_state dispatch_result(TmtPulseMemory_tape t, TmtPulseParser_parser_state s, unsigned branch) {
  s.private_count = 1U + ((t.source[0] >> branch) & 1U);
  s.offset = (s.local_log_floor & (64U << branch)) ? t.size : 0U;
  s.binding_mode = (s.local_log_floor >> (8U + 2U * branch)) & 3U;
  s.count = (s.local_log_floor >> (12U + 2U * branch)) & 3U;
  s.status = (s.local_log_floor >> (branch * 3)) & 7U;
  return s;
}

static inline uint64_t pack_state(TmtPulseParser_parser_state s) {
  return ((uint64_t)s.status << 32) | s.offset;
}

/* 入力の直後に各開始位置の応答を置く。失敗時は現在位置から末尾まで、成功時は次の位置から末尾までを許す。 */
static inline TmtPulseParser_cursor cursor_result(TmtPulseMemory_tape t, uint32_t at) {
  uint8_t bits = t.source[t.size + at];
  bool ok = (bits & 32U) != 0;
  uint32_t stop = at + ok + (bits & 31U);
  if (stop > t.size) stop = t.size;
  return (TmtPulseParser_cursor){.at = stop, .ok = ok, .newline = (bits & 64U) != 0};
}

#ifdef PULSEC_PEQUIV_PATCHED
#include "custard_slice_patched.c"
#else
#include "custard_slice_orig.c"
#endif

static TmtPulseMemory_tape make_tape(const uint8_t *buf, uint32_t size, uint8_t *marks, uint32_t cap) {
  TmtPulseMemory_tape t = {0};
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

void pequiv_custard_clear_marks16(uint8_t *marks, bool clear) {
  if (!clear) return;
  TmtPulseMemory_tape t = make_tape(NULL, 0U, marks, 16U);
  TmtPulseMemory_clear_marks(t);
}

uint32_t pequiv_custard_scan_class16(const uint8_t *buf) {
  uint8_t *p = (uint8_t *)buf;
  return TmtPulseScan_scan_class(p, 16, 0, 0)
       | (TmtPulseScan_scan_class(p, 16, 0, 1) << 8)
       | (TmtPulseScan_scan_class(p, 16, 0, 2) << 16)
       | (TmtPulseScan_scan_class(p, 16, 0, 3) << 24);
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

uint32_t pequiv_custard_trivia_from16(const uint8_t *buf, bool nl) {
  TmtPulseMemory_tape t = make_tape(buf, 16U, NULL, 0U);
  TmtPulseParser_cursor cur = TmtPulseParser_trivia_from(t, 0U, nl, 16U);
  return (cur.at << 2) | (cur.ok ? 2U : 0U) | (cur.newline ? 1U : 0U);
}

uint32_t pequiv_custard_trivia_from19(const uint8_t *b, bool nl) {
  if (b[0] != 0xE2 || b[1] != 0x80 || b[2] != 0xA8) return 0;
  TmtPulseMemory_tape t = make_tape(b, 19U, NULL, 0U);
  TmtPulseParser_cursor cur = TmtPulseParser_trivia_from(t, 0U, nl, 19U);
  return (cur.at << 2) | (cur.ok ? 2U : 0U) | (cur.newline ? 1U : 0U);
}

uint32_t pequiv_custard_trivia_slow16(const uint8_t *buf, bool nl) {
  TmtPulseMemory_tape t = make_tape(buf, 16U, NULL, 0U);
#ifdef PULSEC_PEQUIV_PATCHED
  TmtPulseParser_cursor cur = tmt_trivia_from_slow(t, 0U, nl, 16U);
#else
  TmtPulseParser_cursor cur = TmtPulseParser_trivia_from(t, 0U, nl, 16U);
#endif
  return (cur.at << 2) | (cur.ok ? 2U : 0U) | (cur.newline ? 1U : 0U);
}

bool pequiv_custard_name_seen16(const uint8_t *buf, uint32_t bits) {
  TmtPulseMemory_binding_name names[2] = {
    {.span = {.first = 0, .last = bits & 3U}, .namespace0 = ((bits >> 6) & 31U) % 21U},
    {.span = {.first = 4, .last = 4 + ((bits >> 2) & 3U)}, .namespace0 = ((bits >> 11) & 31U) % 21U}
  };
  TmtPulseMemory_tape t = make_tape(buf, 16U, NULL, 0U);
  t.bindings = names;
  uint32_t pos = 8U + ((bits >> 16) & 3U);
  uint8_t ns = ((bits >> 18) & 31U) % 21U;
  /* 長さを定数にして元実装のバイト比較を展開する。 */
  uint32_t len = (bits >> 4) & 3U;
  return ((len == 0) & TmtPulseParser_name_seen(t, 0, 0, 2, pos, 0, ns))
       | ((len == 1) & TmtPulseParser_name_seen(t, 0, 0, 2, pos, 1, ns))
       | ((len == 2) & TmtPulseParser_name_seen(t, 0, 0, 2, pos, 2, ns))
       | ((len == 3) & TmtPulseParser_name_seen(t, 0, 0, 2, pos, 3, ns));
}

uint64_t pequiv_custard_template_body16(const uint8_t *buf, bool tagged) {
  TmtPulseMemory_tape t = make_tape(buf, 16U, NULL, 0U);
  t.count_only = true;
  TmtPulseParser_parser_state s = {0};
  return pequiv_template_body(t, s, 0, 0, 16, tagged);
}

/* module_mode時のみ、全消費成功を受理として次を仮定する。
 * 両者受理なら件数と経路ごとに独立なvalid_private_logの判定が一致する。module_sequence受理ならparse_stateの状態は0か1。
 * module_sequenceが6ならparse_stateは1、6、部分成功、またはhoisting成功。
 * parse_stateがhoistingで受理した場合、module_sequenceは受理または6。 */
uint64_t pequiv_custard_parse_attempt16(uint16_t outcomes, uint8_t verdicts, bool module_mode, bool keyword) {
  uint8_t marks[16];
  TmtPulseMemory_tape t = make_tape(&verdicts, 16U, marks, 16U);
  if (module_mode) {
    TmtPulseParser_parser_state initial = {.local_log_floor = outcomes};
    TmtPulseParser_parser_state p = dispatch_result(t, initial, 0);
    TmtPulseParser_parser_state m = dispatch_result(t, initial, 1);
    bool pa = !p.status && p.offset == t.size;
    bool ma = !m.status && m.offset == t.size;
    bool hoist = p.binding_mode == TmtPulseParser_VarLocals || p.binding_mode == TmtPulseParser_MixedLocals;
    if (ma && (p.status > 1U || (pa && (p.count != m.count || p.private_count != m.private_count)))) return 0ULL;
    if (m.status == TmtPulseParser_mixed_locals_status) {
      if ((pa && !hoist) || (p.status > 1U && p.status != m.status)) return 0ULL;
    } else if (pa && hoist && !ma) return 0ULL;
  }
  t.private_possible = keyword;
  TmtPulseParser_parser_state s = TmtPulseParser_parse_attempt(t, false, module_mode, outcomes);
  return ((uint64_t)s.status << 32) | s.count;
}
