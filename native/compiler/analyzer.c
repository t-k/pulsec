#include "analyzer.h"
#include "pal.h"
#include "tmt_simd_scan.h"

#ifndef __wasm__
#include <errno.h>
#endif
#include <stdlib.h>
#include <string.h>

#ifndef __wasm__
#ifdef _WIN32
#include <io.h>
#include <fcntl.h>
#include <sys/stat.h>
#else
#include <fcntl.h>
#include <pthread.h>
#include <sys/stat.h>
#include <unistd.h>
#endif
#endif

/* -------------------------------------------------------------------------
 * Buffer management (stack fast-path, overflow-safe heap growth)
 * ------------------------------------------------------------------------- */

void tmt_an_result_init(tmt_an_result_t *res) {
  res->buf.data = res->buf.stack_buf;
  res->buf.count = 0;
  res->buf.cap = (uint32_t)(sizeof(res->buf.stack_buf) / (TMT_AN_RECORD_WORDS * sizeof(uint32_t)));
  res->buf.heap = false;
  res->buf.oom = false;
  res->module_flags = 0;
}

void tmt_an_result_free(tmt_an_result_t *res) {
  if (res->buf.heap && res->buf.data) {
    free(res->buf.data);
  }
  res->buf.data = NULL;
  res->buf.count = 0;
  res->buf.cap = 0;
  res->buf.heap = false;
}

static inline bool an_buf_reserve(tmt_an_buf_t *b, uint32_t extra) {
  if (b->oom) return false;
  if (extra > UINT32_MAX - b->count) {
    b->oom = true;
    return false;
  }
  uint32_t needed = b->count + extra;
  if (needed <= b->cap) return true;

  uint32_t new_cap = b->cap ? b->cap : 128U;
  while (new_cap < needed) {
    if (new_cap > (UINT32_MAX / 2U)) {
      new_cap = needed;
      break;
    }
    new_cap *= 2U;
  }
  size_t rec_bytes = TMT_AN_RECORD_WORDS * sizeof(uint32_t);
  size_t cap_sz = (size_t)new_cap;
  if (cap_sz > SIZE_MAX / rec_bytes) {
    b->oom = true;
    return false;
  }
  size_t bytes = cap_sz * rec_bytes;
  uint32_t *next = NULL;
  if (b->heap) {
    next = (uint32_t *)realloc(b->data, bytes);
  } else {
    next = (uint32_t *)malloc(bytes);
    if (next && b->count > 0) {
      memcpy(next, b->data, (size_t)b->count * TMT_AN_RECORD_WORDS * sizeof(uint32_t));
    }
  }
  if (!next) {
    b->oom = true;
    return false;
  }
  b->data = next;
  b->cap = new_cap;
  b->heap = true;
  return true;
}

static inline uint32_t an_push_rec(
  tmt_an_buf_t *b,
  uint32_t kind,
  uint32_t flags,
  uint32_t w1, uint32_t w2,
  uint32_t w3, uint32_t w4,
  uint32_t w5, uint32_t w6,
  uint32_t w7
) {
  if (!an_buf_reserve(b, 1U)) return TMT_AN_NONE;
  uint32_t idx = b->count++;
  uint32_t *slot = b->data + ((size_t)idx * TMT_AN_RECORD_WORDS);
  slot[0] = (kind & 0xFFU) | (flags << 8);
  slot[1] = w1;
  slot[2] = w2;
  slot[3] = w3;
  slot[4] = w4;
  slot[5] = w5;
  slot[6] = w6;
  slot[7] = w7;
  return idx;
}

/* -------------------------------------------------------------------------
 * Character classification & SIMD fast-skip helpers
 * ------------------------------------------------------------------------- */

static inline bool an_is_ws(uint8_t c)
  _ensures(return == (c == 32 || c == 9 || c == 10 || c == 13 || c == 12 || c == 11))
{
  return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v';
}

/* Returns the byte length of the ECMAScript WhiteSpace or LineTerminator at src[pos], or 0: TAB, VT,
 * FF, SP, LF, CR, ZWNBSP (U+FEFF), LS/PS (U+2028/U+2029) and every Zs character (U+00A0, U+1680,
 * U+2000..U+200A, U+202F, U+205F, U+3000). */
static inline uint32_t an_utf8_ws_len(_array const uint8_t *src, uint32_t pos, uint32_t len)
  _requires(src._length >= len && len <= 0x7fffffffU)
  _ensures(return <= 3U)
  _ensures(pos >= len ==> return == 0U)
  _ensures(pos < len ==> pos + return <= len)
{
  if (pos >= len) return 0;
  uint8_t b = src[pos];
  if (b < 0x80U) return an_is_ws(b) ? 1U : 0U;
  /* NBSP: C2 A0 */
  if (b == 0xC2U && pos + 1U < len && src[pos + 1U] == 0xA0U) return 2U;
  /* BOM: EF BB BF */
  if (b == 0xEFU && pos + 2U < len && src[pos + 1U] == 0xBBU && src[pos + 2U] == 0xBFU) return 3U;
  /* Ogham space mark U+1680: E1 9A 80 */
  if (b == 0xE1U && pos + 2U < len && src[pos + 1U] == 0x9AU && src[pos + 2U] == 0x80U) return 3U;
  /* LS/PS (E2 80 A8/A9) and Unicode spaces (E2 80 80..8A, E2 80 AF) */
  if (b == 0xE2U && pos + 2U < len && src[pos + 1U] == 0x80U) {
    uint8_t b2 = src[pos + 2U];
    if (b2 == 0xA8U || b2 == 0xA9U || b2 == 0xAFU || (b2 >= 0x80U && b2 <= 0x8AU)) return 3U;
  }
  /* Medium mathematical space U+205F: E2 81 9F */
  if (b == 0xE2U && pos + 2U < len && src[pos + 1U] == 0x81U && src[pos + 2U] == 0x9FU) return 3U;
  /* Ideographic space U+3000: E3 80 80 */
  if (b == 0xE3U && pos + 2U < len && src[pos + 1U] == 0x80U && src[pos + 2U] == 0x80U) return 3U;
  return 0U;
}

static inline bool an_is_id_start_at(_array const uint8_t *src, uint32_t pos, uint32_t len)
  _requires(src._length >= len && len <= 0x7fffffffU)
  _ensures(pos >= len ==> !return)
  _ensures((pos < len && src[pos] < 0x80U) ==> (return == ((tmt_id_lut[src[pos]] & 1U) != 0)))
{
  if (pos >= len) return false;
  uint8_t c = src[pos];
  if (c < 0x80U) return (tmt_id_lut[c] & 1U) != 0;
  return an_utf8_ws_len(src, pos, len) == 0U;
}

static inline bool an_is_id_cont_at(_array const uint8_t *src, uint32_t pos, uint32_t len)
  _requires(src._length >= len && len <= 0x7fffffffU)
  _ensures(pos >= len ==> !return)
  _ensures((pos < len && src[pos] < 0x80U) ==> (return == ((tmt_id_lut[src[pos]] & 2U) != 0)))
{
  if (pos >= len) return false;
  uint8_t c = src[pos];
  if (c < 0x80U) return (tmt_id_lut[c] & 2U) != 0;
  return an_utf8_ws_len(src, pos, len) == 0U;
}

static inline uint32_t an_hex_digit(uint8_t c)
  _ensures(return <= 16U)
  _ensures((c >= 48 && c <= 57) ==> return == (uint32_t)(c - 48))
  _ensures((c >= 97 && c <= 102) ==> return == (uint32_t)(c - 87))
  _ensures((c >= 65 && c <= 70) ==> return == (uint32_t)(c - 55))
  _ensures((return == 16U) == !((c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70)))
{
  if (c >= '0' && c <= '9') return (uint32_t)(c - '0');
  if (c >= 'a' && c <= 'f') return (uint32_t)(c - 'a' + 10);
  if (c >= 'A' && c <= 'F') return (uint32_t)(c - 'A' + 10);
  return 16U;
}

/* Byte length of a Unicode escape in an identifier at src[pos] (`\u0061` or `\u{61}` up to
 * U+10FFFF), or 0. Spans keep the escape as written; consumers decode the name. */
static inline uint32_t an_ident_escape_len(_array const uint8_t *src, uint32_t pos, uint32_t len)
  _requires(src._length >= len && pos <= len && len <= 0x7fffffffU)
  _ensures(return == 0U || (return >= 5U && return <= len - pos))
{
  if (pos + 2U >= len || src[pos] != '\\' || src[pos + 1U] != 'u') return 0;
  uint32_t p = pos + 2U;
  if (src[p] == '{') {
    uint32_t value = 0, digits = 0;
    for (p++; p < len && an_hex_digit(src[p]) < 16U; p++, digits++)
      _invariant(_live(p) && _live(value) && _live(digits))
      _invariant(p >= pos + 3U && p <= len && digits == p - (pos + 3U) && value <= 0x10FFFFU)
      _decreases(len - p)
    {
      value = value * 16U + an_hex_digit(src[p]);
      if (value > 0x10FFFFU) return 0;
    }
    return digits > 0 && p < len && src[p] == '}' ? p + 1U - pos : 0;
  }
  if (pos + 6U > len) return 0;
  for (uint32_t i = 0; i < 4U; i++)
    _invariant(_live(i))
    _invariant(i <= 4U)
    _decreases(4U - i)
  {
    if (an_hex_digit(src[pos + 2U + i]) >= 16U) return 0;
  }
  return 6U;
}

static inline bool an_is_id_cont(uint8_t c)
  _ensures(return == ((tmt_id_lut[c] & 2U) != 0 || c >= 0x80U))
{
  return (tmt_id_lut[c] & 2U) != 0 || c >= 0x80U;
}

/* Byte length of the white space character (ASCII, NBSP, U+2028/U+2029, other Unicode spaces) that
 * ends just before `p`, or 0. */
static inline uint32_t an_ws_len_back(_array const uint8_t *src, uint32_t p)
  _requires(src._length >= p && p <= 0x7fffffffU)
  _ensures(return <= 3U && return <= p && (p == 0U ==> return == 0U))
{
  if (p == 0) return 0;
  if (an_is_ws(src[p - 1U])) return 1U;
  if (src[p - 1U] < 0x80U) return 0;
  if (p >= 2U && an_utf8_ws_len(src, p - 2U, p) == 2U) return 2U;
  if (p >= 3U && an_utf8_ws_len(src, p - 3U, p) == 3U) return 3U;
  return 0;
}

/* Skips white space backward from `p`, Unicode white space included. */
static inline uint32_t an_skip_ws_back(_array const uint8_t *src, uint32_t p)
  _requires(src._length >= p && p <= 0x7fffffffU)
  _ensures(return <= p)
{
  uint32_t n = 0U;
  while ((n = an_ws_len_back(src, p)) > 0)
    _invariant(_live(p) && _live(n))
    _invariant(p <= _old(p))
    _decreases(p)
  {
    p -= n;
  }
  return p;
}

/* True when a braced escape (`\u{61}`) ends just before `p`. A `\u0061` escape ends in a hex digit,
 * which reads as an identifier byte anyway. */
static inline bool an_braced_escape_before(_array const uint8_t *src, uint32_t p)
  _requires(src._length >= p && p <= 0x7fffffffU)
  _ensures(return ==> (p >= 5U && src[p - 1U] == 125))
{
  if (p < 5U || src[p - 1U] != '}') return false;
  uint32_t q = p - 1U;
  while (q > 3U && an_hex_digit(src[q - 1U]) < 16U)
    _invariant(_live(q))
    _invariant(q >= 3U && q <= p - 1U)
    _decreases(q)
  {
    q--;
  }
  return q < p - 1U && src[q - 1U] == '{' && src[q - 2U] == 'u' && src[q - 3U] == '\\';
}

/* True when the byte before `p` belongs to an identifier: not the last byte of Unicode white space. */
static inline bool an_id_byte_before(_array const uint8_t *src, uint32_t p)
  _requires(src._length >= p && p <= 0x7fffffffU)
  _ensures(p == 0U ==> !return)
{
  return p > 0U && ((an_is_id_cont(src[p - 1U]) && an_ws_len_back(src, p) == 0U) || an_braced_escape_before(src, p));
}

/* An identifier starts at src[pos]: an ID_Start character or a Unicode escape. Every scan that reads
 * identifiers goes through these, so `\u0061` is never cut into `\` and `u0061`. */
static inline bool an_at_id_start(_array const uint8_t *src, uint32_t pos, uint32_t len)
  _requires(src._length >= len && pos <= len && len <= 0x7fffffffU)
  _ensures(pos == len ==> !return)
{
  return an_is_id_start_at(src, pos, len) || an_ident_escape_len(src, pos, len) > 0U;
}

/* An identifier continues at src[pos]: an ID_Continue character or a Unicode escape. */
static inline bool an_at_id_part(_array const uint8_t *src, uint32_t pos, uint32_t len)
  _requires(src._length >= len && pos <= len && len <= 0x7fffffffU)
  _ensures(pos == len ==> !return)
{
  return an_is_id_cont_at(src, pos, len) || an_ident_escape_len(src, pos, len) > 0U;
}

/* Offset after the identifier characters and escapes from `p`, at most `limit`. */
static inline uint32_t an_skip_id_parts(_array const uint8_t *src, uint32_t p, uint32_t limit, uint32_t len)
  _requires(src._length >= len && p <= limit && limit <= len && len <= 0x7fffffffU)
  _ensures(return >= p && return <= limit)
{
  while (p < limit)
    _invariant(_live(p) && p >= _old(p) && p <= limit)
    _decreases(limit - p)
  {
    uint32_t n = an_is_id_cont_at(src, p, len) ? 1U : an_ident_escape_len(src, p, len);
    if (n == 0U || p + n > limit) break;
    p += n;
  }
  return p;
}

/*
 * Fast 16-byte SIMD body scanner (requires 17 readable bytes at `p`):
 * Stops at single-byte structural/lexical sentinels:
 *   '(', ')', '[', ']', '{', '}', '?', ':', '\'', '"', '`', '/', (optional '<' in TSX), or any byte >= 0x80
 * AND 2-byte keyword bigrams:
 *   "im" (import), "fu"/"fo" (function/for), "as" (async), "cl" (class), and when check_cjs: "re" (require), "mo" (module), "ex" (exports).
 * Bigram matching avoids stopping on common letters like 'i','e','r','m' in normal identifiers.
 * Returns number of skippable bytes in [0..16].
 */
#if !defined(TMT_SCALAR_SCANS) && defined(__aarch64__)
static const uint8_t an_struct_lo[16] = {
  /* 0: '`' (0x60) */ 1U << 6,
  /* 1: */            0,
  /* 2: '"' (0x22) */ 1U << 2,
  /* 3: */            0,
  /* 4: */            0,
  /* 5: */            0,
  /* 6: */            0,
  /* 7: '\'' (0x27) */ 1U << 2,
  /* 8: '(' (0x28) */ 1U << 2,
  /* 9: ')' (0x29) */ 1U << 2,
  /* 10: ':' */       1U << 3,
  /* 11: '[', '{' */ (1U << 5) | (1U << 7),
  /* 12: */           0,
  /* 13: ']', '}' */ (1U << 5) | (1U << 7),
  /* 14: */           0,
  /* 15: '/', '?' */  (1U << 2) | (1U << 3),
};

static const uint8_t an_struct_lo_tsx[16] = {
  /* 0: '`' (0x60) */ 1U << 6,
  /* 1: */            0,
  /* 2: '"' (0x22) */ 1U << 2,
  /* 3: */            0,
  /* 4: */            0,
  /* 5: */            0,
  /* 6: */            0,
  /* 7: '\'' (0x27) */ 1U << 2,
  /* 8: '(' (0x28) */ 1U << 2,
  /* 9: ')' (0x29) */ 1U << 2,
  /* 10: ':' */       1U << 3,
  /* 11: '[', '{' */ (1U << 5) | (1U << 7),
  /* 12: '<' (0x3C) */ 1U << 3,
  /* 13: ']', '}' */ (1U << 5) | (1U << 7),
  /* 14: */           0,
  /* 15: '/', '?' */  (1U << 2) | (1U << 3),
};

static const uint8_t an_hi_bits[16] = {
  1U << 0, 1U << 1, 1U << 2, 1U << 3,
  1U << 4, 1U << 5, 1U << 6, 1U << 7,
  0xFFU,   0xFFU,   0xFFU,   0xFFU,
  0xFFU,   0xFFU,   0xFFU,   0xFFU,
};

static const uint8_t an_fast_lo[16] = {
  /* 0: '`' (0x60) */ 1U << 6,
  /* 1: */            0,
  /* 2: '"' (0x22) */ 1U << 2,
  /* 3: */            0,
  /* 4: */            0,
  /* 5: */            0,
  /* 6: */            0,
  /* 7: '\'' (0x27) */ 1U << 2,
  /* 8: */            0,
  /* 9: */            0,
  /* 10: */           0,
  /* 11: '{' (0x7B) */ 1U << 7,
  /* 12: */           0,
  /* 13: '}' (0x7D) */ 1U << 7,
  /* 14: */           0,
  /* 15: '/' (0x2F) */ 1U << 2,
};

static inline unsigned an_simd_fast_body_run(const uint8_t *p) {
  const uint8x16_t v0 = vld1q_u8(p);
  const uint8x16_t v1 = vld1q_u8(p + 1);
  const uint8x16_t lo_tbl = vld1q_u8(an_fast_lo);
  const uint8x16_t hi_tbl = vld1q_u8(an_hi_bits);
  const uint8x16_t lo = vqtbl1q_u8(lo_tbl, vandq_u8(v0, vdupq_n_u8(0x0FU)));
  const uint8x16_t hi = vqtbl1q_u8(hi_tbl, vshrq_n_u8(v0, 4));
  uint8x16_t hits = vorrq_u8(vtstq_u8(lo, hi), vcgeq_u8(v0, vdupq_n_u8(0x80U)));
  hits = vorrq_u8(hits, vandq_u8(vceqq_u8(v0, vdupq_n_u8('i')), vceqq_u8(v1, vdupq_n_u8('m'))));
  const uint64_t mask = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(hits), 4)), 0);
  return mask ? (unsigned)(__builtin_ctzll(mask) >> 2) : 16U;
}

static inline unsigned an_simd_body_run(const uint8_t *p, bool check_cjs, bool is_tsx) {
  const uint8x16_t v0 = vld1q_u8(p);
  const uint8x16_t v1 = vld1q_u8(p + 1);
  const uint8x16_t lo_tbl = vld1q_u8(is_tsx ? an_struct_lo_tsx : an_struct_lo);
  const uint8x16_t hi_tbl = vld1q_u8(an_hi_bits);
  const uint8x16_t lo = vqtbl1q_u8(lo_tbl, vandq_u8(v0, vdupq_n_u8(0x0FU)));
  const uint8x16_t hi = vqtbl1q_u8(hi_tbl, vshrq_n_u8(v0, 4));
  uint8x16_t hits = vorrq_u8(vtstq_u8(lo, hi), vcgeq_u8(v0, vdupq_n_u8(0x80U)));
  hits = vorrq_u8(hits, vandq_u8(vceqq_u8(v0, vdupq_n_u8('f')), vorrq_u8(vceqq_u8(v1, vdupq_n_u8('u')), vceqq_u8(v1, vdupq_n_u8('o')))));
  hits = vorrq_u8(hits, vandq_u8(vceqq_u8(v0, vdupq_n_u8('a')), vceqq_u8(v1, vdupq_n_u8('s'))));
  hits = vorrq_u8(hits, vandq_u8(vceqq_u8(v0, vdupq_n_u8('c')), vceqq_u8(v1, vdupq_n_u8('l'))));
  /* Bigram "im" */
  hits = vorrq_u8(hits, vandq_u8(vceqq_u8(v0, vdupq_n_u8('i')), vceqq_u8(v1, vdupq_n_u8('m'))));
  if (check_cjs) {
    /* Bigrams "re", "mo", "ex" */
    hits = vorrq_u8(hits, vandq_u8(vceqq_u8(v0, vdupq_n_u8('r')), vceqq_u8(v1, vdupq_n_u8('e'))));
    hits = vorrq_u8(hits, vandq_u8(vceqq_u8(v0, vdupq_n_u8('m')), vceqq_u8(v1, vdupq_n_u8('o'))));
    hits = vorrq_u8(hits, vandq_u8(vceqq_u8(v0, vdupq_n_u8('e')), vceqq_u8(v1, vdupq_n_u8('x'))));
  }
  const uint64_t mask = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(hits), 4)), 0);
  return mask ? (unsigned)(__builtin_ctzll(mask) >> 2) : 16U;
}
#elif !defined(TMT_SCALAR_SCANS) && defined(__x86_64__) && defined(__SSE2__)
static inline unsigned an_simd_fast_body_run(const uint8_t *p) {
  const __m128i v0 = _mm_loadu_si128((const __m128i *)p);
  const __m128i v1 = _mm_loadu_si128((const __m128i *)(p + 1));
  __m128i hits = _mm_cmpeq_epi8(v0, _mm_set1_epi8('{'));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v0, _mm_set1_epi8('}')));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v0, _mm_set1_epi8('\'')));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v0, _mm_set1_epi8('"')));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v0, _mm_set1_epi8('`')));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v0, _mm_set1_epi8('/')));
  hits = _mm_or_si128(hits, _mm_and_si128(_mm_cmpeq_epi8(v0, _mm_set1_epi8('i')), _mm_cmpeq_epi8(v1, _mm_set1_epi8('m'))));
  int mask = _mm_movemask_epi8(hits) | _mm_movemask_epi8(v0);
  return mask ? (unsigned)__builtin_ctz((unsigned)mask) : 16U;
}

static inline unsigned an_simd_body_run(const uint8_t *p, bool check_cjs, bool is_tsx) {
  const __m128i v0 = _mm_loadu_si128((const __m128i *)p);
  const __m128i v1 = _mm_loadu_si128((const __m128i *)(p + 1));
  __m128i hits = _mm_cmpeq_epi8(v0, _mm_set1_epi8('{'));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v0, _mm_set1_epi8('}')));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v0, _mm_set1_epi8('[')));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v0, _mm_set1_epi8(']')));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v0, _mm_set1_epi8('(')));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v0, _mm_set1_epi8(')')));
  hits = _mm_or_si128(hits, _mm_and_si128(_mm_cmpeq_epi8(v0, _mm_set1_epi8('f')), _mm_or_si128(_mm_cmpeq_epi8(v1, _mm_set1_epi8('u')), _mm_cmpeq_epi8(v1, _mm_set1_epi8('o')))));
  hits = _mm_or_si128(hits, _mm_and_si128(_mm_cmpeq_epi8(v0, _mm_set1_epi8('a')), _mm_cmpeq_epi8(v1, _mm_set1_epi8('s'))));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v0, _mm_set1_epi8('\'')));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v0, _mm_set1_epi8('"')));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v0, _mm_set1_epi8('`')));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v0, _mm_set1_epi8('/')));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v0, _mm_set1_epi8('?')));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v0, _mm_set1_epi8(':')));
  hits = _mm_or_si128(hits, _mm_and_si128(_mm_cmpeq_epi8(v0, _mm_set1_epi8('c')), _mm_cmpeq_epi8(v1, _mm_set1_epi8('l'))));
  if (is_tsx) {
    hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v0, _mm_set1_epi8('<')));
  }
  hits = _mm_or_si128(hits, _mm_and_si128(_mm_cmpeq_epi8(v0, _mm_set1_epi8('i')), _mm_cmpeq_epi8(v1, _mm_set1_epi8('m'))));
  if (check_cjs) {
    hits = _mm_or_si128(hits, _mm_and_si128(_mm_cmpeq_epi8(v0, _mm_set1_epi8('r')), _mm_cmpeq_epi8(v1, _mm_set1_epi8('e'))));
    hits = _mm_or_si128(hits, _mm_and_si128(_mm_cmpeq_epi8(v0, _mm_set1_epi8('m')), _mm_cmpeq_epi8(v1, _mm_set1_epi8('o'))));
    hits = _mm_or_si128(hits, _mm_and_si128(_mm_cmpeq_epi8(v0, _mm_set1_epi8('e')), _mm_cmpeq_epi8(v1, _mm_set1_epi8('x'))));
  }
  int mask = _mm_movemask_epi8(hits) | _mm_movemask_epi8(v0);
  return mask ? (unsigned)__builtin_ctz((unsigned)mask) : 16U;
}
#else
static inline unsigned an_simd_fast_body_run(const uint8_t *p) {
  for (unsigned i = 0; i < 16U; i++) {
    uint8_t c = p[i];
    if (c >= 0x80U || c == '{' || c == '}' || c == '\'' || c == '"' || c == '`' || c == '/' || (c == 'i' && p[i + 1U] == 'm')) {
      return i;
    }
  }
  return 16U;
}

static inline unsigned an_simd_body_run(const uint8_t *p, bool check_cjs, bool is_tsx) {
  for (unsigned i = 0; i < 16U; i++) {
    uint8_t c = p[i];
    uint8_t n = p[i + 1U];
    if (c >= 0x80U || c == '(' || c == ')' || c == '[' || c == ']' || c == '{' || c == '}' || c == '\'' || c == '"' || c == '`' || c == '/') {
      return i;
    }
    if ((is_tsx && c == '<') || c == '?' || c == ':' || (c == 'c' && n == 'l')) return i;
    if ((c == 'i' && n == 'm') || (c == 'f' && (n == 'u' || n == 'o')) || (c == 'a' && n == 's')) return i;
    if (check_cjs && ((c == 'r' && n == 'e') || (c == 'm' && n == 'o') || (c == 'e' && n == 'x'))) {
      return i;
    }
  }
  return 16U;
}
#endif

/* -------------------------------------------------------------------------
 * Scanner state
 * ------------------------------------------------------------------------- */

enum {
  PREV_STMT_START = 0,
  PREV_EXPR_END = 1,
  PREV_DOT = 2,
  PREV_KEYWORD_DIV = 3, /* keyword after which '/' starts a regex */
  PREV_DECL_KW = 4,     /* function / class / var / let / const */
  PREV_CTRL_KW = 5,     /* if / while / for / with */
  PREV_TYPE_CTX = 6,    /* after `type`, `interface`, or `typeof` where `import(...)` is a TS type */
  PREV_OTHER = 7,
};

#define AN_MAX_TMPL_DEPTH 64U
#define AN_MAX_PAREN_DEPTH 128U
#define AN_MAX_JSX_DEPTH 64U
#define AN_MAX_DYN_DEPTH 32U

#define AN_TERNARY_STACK 32U

/* Input flag set by the JavaScript wrapper when the file name says plain JavaScript (`.js`, `.mjs`,
 * `.cjs`, `.jsx`): no `<` opens TypeScript type arguments there. Kept beside the TMT_AN_OPT_* bits. */
#define AN_OPT_PLAIN_JS (1U << 4)
#define AN_OPT_ESM_FILE (1U << 5)

/* -------------------------------------------------------------------------
 * Bump Arena, Canonical Escape Decoding, Lexical Scopes & AST Representation
 * ------------------------------------------------------------------------- */

#ifdef __CPROVER__
#define AN_ARENA_INLINE_BYTES 128U
#define AN_ARENA_CHUNK_BYTES 128U
#define AN_AST_MAX_DEPTH 16U
#define AN_AST_MAX_SKIP_DEPTH 16U
#else
#define AN_ARENA_INLINE_BYTES 4096U
#define AN_ARENA_CHUNK_BYTES 32768U
#define AN_AST_MAX_DEPTH 256U
/* Nested bracket groups that `an_ast_skip_balanced` follows. Deeper input ends the skip and leaves the
 * side-effect status of the module unknown, so that the C stack stays bounded for every input. */
#define AN_AST_MAX_SKIP_DEPTH 1024U
#endif

/* Stack of a batch worker. The platform default can be as small as 128 KiB (musl), which the recursion
 * allowed by the two limits above does not fit in. */
#define AN_WORKER_STACK_BYTES ((size_t)8U * 1024U * 1024U)

typedef struct an_arena_chunk {
  struct an_arena_chunk *next;
  size_t size;
  size_t used;
  _Alignas(8) uint8_t data[];
} an_arena_chunk_t;

typedef struct {
  an_arena_chunk_t *head;
  an_arena_chunk_t *cur;
  size_t inline_used;
  bool oom;
  _Alignas(8) uint8_t inline_buf[AN_ARENA_INLINE_BYTES];
} an_arena_t;

static inline void an_arena_init(an_arena_t *a) {
  a->head = NULL;
  a->cur = NULL;
  a->inline_used = 0;
  a->oom = false;
}

static inline void an_arena_free(an_arena_t *a) {
  an_arena_chunk_t *c = a->head;
  while (c) {
    an_arena_chunk_t *next = c->next;
    free(c);
    c = next;
  }
  a->head = NULL;
  a->cur = NULL;
  a->inline_used = 0;
}

static void *an_arena_alloc(an_arena_t *a, size_t bytes, size_t align) {
  if (a->oom) return NULL;
  if (bytes == 0) bytes = 1U;
  if (!a->cur) {
    size_t mask = align - 1U;
    size_t aligned = (a->inline_used + mask) & ~mask;
    if (aligned >= a->inline_used && aligned <= AN_ARENA_INLINE_BYTES &&
        bytes <= AN_ARENA_INLINE_BYTES - aligned) {
      void *p = a->inline_buf + aligned;
      a->inline_used = aligned + bytes;
      return p;
    }
  } else {
    uintptr_t base = (uintptr_t)a->cur->data + a->cur->used;
    size_t pad = (size_t)((align - (base & (align - 1U))) & (align - 1U));
    if (pad <= a->cur->size - a->cur->used && bytes <= a->cur->size - a->cur->used - pad) {
      void *p = a->cur->data + a->cur->used + pad;
      a->cur->used += pad + bytes;
      return p;
    }
  }
  if (bytes > SIZE_MAX - sizeof(an_arena_chunk_t) - align) {
    a->oom = true;
    return NULL;
  }
  size_t chunk_sz = bytes + align;
  if (chunk_sz < AN_ARENA_CHUNK_BYTES) chunk_sz = AN_ARENA_CHUNK_BYTES;
  if (chunk_sz > SIZE_MAX - sizeof(an_arena_chunk_t)) {
    a->oom = true;
    return NULL;
  }
  an_arena_chunk_t *nc = (an_arena_chunk_t *)malloc(sizeof(an_arena_chunk_t) + chunk_sz);
  if (!nc) {
    a->oom = true;
    return NULL;
  }
  nc->next = NULL;
  nc->size = chunk_sz;
  nc->used = 0;
  if (a->cur) a->cur->next = nc;
  else a->head = nc;
  a->cur = nc;
  uintptr_t base = (uintptr_t)nc->data;
  size_t pad = (size_t)((align - (base & (align - 1U))) & (align - 1U));
  void *p = nc->data + pad;
  nc->used = pad + bytes;
  return p;
}

typedef struct {
  const uint8_t *ptr;
  uint32_t len;
  bool escaped;
} an_str_t;

enum {
  AN_SHADOW_REQUIRE = 1U << 0,
  AN_SHADOW_MODULE  = 1U << 1,
  AN_SHADOW_EXPORTS = 1U << 2,
};

enum {
  AN_EFF_PURE = 0,
  AN_EFF_UNKNOWN = 1,
  AN_EFF_EFFECTFUL = 2,
};

enum {
  AN_SH_PRIM       = 1U << 0,
  AN_SH_IDENT      = 1U << 1,
  AN_SH_PLAIN_OBJ  = 1U << 2,
  AN_SH_HOOK_OBJ   = 1U << 3,
  AN_SH_ARRAY      = 1U << 4,
  AN_SH_FN         = 1U << 5,
  AN_SH_CLASS      = 1U << 6,
  AN_SH_BIGINT     = 1U << 7,
  AN_SH_STRING     = 1U << 8,
  AN_SH_NON_PRIM   = (AN_SH_PLAIN_OBJ | AN_SH_HOOK_OBJ | AN_SH_ARRAY | AN_SH_FN | AN_SH_CLASS),
};

enum {
  AN_BIND_LEX = 0,
  AN_BIND_VAR = 1,
  AN_BIND_FN  = 2,
  /* Read and initialization events are emitted in evaluation order by the span parser. */
  AN_READ_NOW = 3,
  AN_INIT_LEXICAL = 4,
};

typedef struct an_sym {
  struct an_sym *next;
  const uint8_t *name;
  uint32_t name_len;
  uint32_t hash;
  uint16_t shape;
  bool read_before_init;
  bool initialized;
} an_sym_t;

typedef struct an_scope {
  struct an_scope *parent;
  struct an_scope *fn_scope;
  an_sym_t *syms;
  uint32_t brace_depth;
  uint32_t paren_depth;
  uint32_t bracket_depth;
  uint8_t shadow_cjs;
  uint8_t hoisted_cjs;
  uint8_t sloppy_block_fn_cjs;
  bool is_arrow_expr;
  bool is_for_scope;
  bool is_pattern_brace;
  bool is_strict_fn;
  bool is_class_body;
  bool deferred_execution;
  uint32_t arrow_end_pos;
  uint32_t for_end_pos;
} an_scope_t;

typedef struct an_cjs_cand {
  struct an_cjs_cand *next;
  an_scope_t *scope;
  an_scope_t *fn_scope;
  uint32_t rec_idx;
  uint8_t cjs_bit;
} an_cjs_cand_t;

typedef enum {
  AN_ND_PROGRAM = 1,
  AN_ND_VAR_DECLARATOR,
  AN_ND_EXPORT_EXPR,
  AN_ND_CLASS_DECL,
  AN_ND_ENUM_DECL,
  AN_ND_PAT_IDENT,
  AN_ND_PAT_DESTRUCTURE,
  AN_ND_EXPR_LIT,
  AN_ND_EXPR_IDENT,
  AN_ND_EXPR_ARRAY,
  AN_ND_EXPR_OBJECT,
  AN_ND_EXPR_FN,
  AN_ND_EXPR_CLASS,
  AN_ND_EXPR_UNARY,
  AN_ND_EXPR_BINARY,
  AN_ND_EXPR_ASSIGN,
  AN_ND_EXPR_COND,
  AN_ND_EXPR_MEMBER,
  AN_ND_EXPR_CALL,
  AN_ND_EXPR_TEMPLATE,
  AN_ND_EXPR_JSX,
  AN_ND_EXPR_TS_AS,
  AN_ND_TYPE_EXPR,
} an_node_kind_t;

typedef struct an_ast_node {
  struct an_ast_node *next_sibling;
  struct an_ast_node *first_child;
  uint32_t start;
  uint32_t end;
  uint8_t kind;
  uint8_t eff;
  uint16_t shape;
  uint8_t op;
} an_ast_node_t;

enum {
  AN_SPAN_NONE = 0,
  AN_SPAN_DECLARATOR = 1,
  AN_SPAN_DEFAULT_EXPR = 2,
  AN_SPAN_CJS_VALUE = 3,
};

typedef struct {
  const uint8_t *src;
  uint32_t len;
  uint32_t pos;
  uint32_t opts;
  bool is_tsx;
  bool plain_js; /* AN_OPT_PLAIN_JS: `a < b > c` is always a comparison */
  bool is_esm_ext; /* AN_OPT_ESM_FILE: `.mjs` / `.mts` is always strict */
  bool check_cjs;
  bool in_directive_prologue;
  bool has_use_strict;
  bool fn_directive_open;
  bool non_ascii;
  bool has_esm;
  bool has_cjs;
  bool has_non_facade;
  bool has_side_effect;
  bool has_unknown_effect;
  bool in_class_decl;
  uint32_t class_decl_brace_depth;
  uint32_t class_decl_paren_depth;
  uint32_t class_decl_bracket_depth;
  uint32_t nested_class_in_extends;
  uint32_t class_body_depth;
  struct {
    bool in_class, is_static, in_type, in_value;
    uint32_t type_end;
  } field[256];
  uint32_t instance_init_depth;
  bool pending_deferred_body;
  uint32_t pending_deferred_paren_depth;
  uint32_t deferred_body_depth;
  bool deferred_arrow_expr;
  uint32_t deferred_arrow_brace_depth;
  uint32_t deferred_arrow_paren_depth;
  uint32_t deferred_arrow_bracket_depth;
  bool pending_arrow_block;     /* the pending deferred body is the block of an arrow function */
  bool deferred_is_arrow_block; /* so is the deferred body being skipped */
  uint32_t params_brace_depth;  /* brace depth of the parameter list being skipped */
  /* One bit per brace depth below 256: the `{` at that depth stood where an expression was
   * expected (after an operator, `(`, `,`, `:`, `return`), so it opened an object literal or a
   * pattern and a `/` after its `}` divides. */
  uint64_t brace_in_expr[4];
  /* Paren and bracket depth at which each open brace (by depth, below 256) was opened: a token is
   * directly in the innermost brace when both still match. */
  uint32_t brace_paren_depth[256];
  uint32_t brace_bracket_depth[256];
  bool expr_stmt_init;          /* the initializer state holds a top-level expression statement */
  bool cjs_value_init;          /* the initializer state holds the value of a CommonJS export */
  uint32_t cjs_value_start;     /* offset after the `=` of that export assignment */
  uint32_t untracked_arrow_block_depth; /* brace depth inside the block of a nested arrow function */
  uint32_t arrow_block_end;     /* offset after the `}` of the last arrow block closed in an initializer */
  uint32_t function_body; /* upcoming body brace of a function expression */
  uint32_t postfix_update_end;  /* offset after the last postfix `++` / `--` in an initializer */
  /* Nesting (braces + brackets + parentheses) of the default value of a binding pattern element
   * being scanned, 0 outside one. Inside it `=` is an assignment and `...` a spread. */
  uint32_t pattern_default_nesting;
  /* `<` of a declarator's type annotation that the type-span reader could not match, still open.
   * A type has no comparisons, so until they close a `,` separates no declarators and a `=` (a
   * type parameter default) starts no value. */
  uint32_t type_angle_open;
  uint32_t type_fail_from; /* a failed type-span scan: no `<` in (from, until) can open one */
  uint32_t type_fail_until;
  uint32_t deferred_arrow_ternaries; /* `?` of conditionals open in the arrow body, at its own depth */
  bool has_import_meta;
  bool meta_url;
  bool meta_resolve;
  bool meta_dirname;
  bool meta_filename;
  bool meta_hot;
  bool has_top_import;
  bool in_type_stmt;
  bool in_export_var;
  uint32_t init_coerce_depth;  /* least brace depth of a converting operator in this initializer (UINT32_MAX: none) */
  uint32_t ts_angle_depth;     /* TypeScript: type-argument brackets open in the current evaluated initializer */
  uint32_t init_object_depth;  /* greatest brace depth at which an object literal opened in it (UINT32_MAX: none) */
  bool decl_destructures;      /* the declarator being read binds a pattern (`{ a }`, `[a]`), seen before its type */
  bool in_top_var;
  bool in_default_expr;             /* scanning the expression of `export default <expression>` */
  uint8_t init_phase;               /* AN_INIT_*: which part of a declarator is being scanned */
  uint32_t arrow_params_depth;      /* paren depth inside an arrow function's parameter list, 0 if none */
  uint32_t line_break_peeked_to;    /* next token offset already examined by an_on_line_break */
  bool stmt_start_ident;
  /* Offset + 1 of a `{` that follows the `:` of a nested label or of a `case`/`default` clause: it
   * opens a block, not an object literal, so a `/` after its `}` starts a regex. 0 if none. */
  uint32_t block_after_colon;
  uint32_t ternary_depth;
  /* Nesting at which each open `?` of a conditional was seen, so that a `:` deeper inside (an
   * object key, a type annotation) is not taken for its `:`. Beyond the stack only the count is kept. */
  uint32_t ternary_brace[AN_TERNARY_STACK];
  uint32_t ternary_paren[AN_TERNARY_STACK];
  uint32_t ternary_bracket[AN_TERNARY_STACK];
  bool type_wait_rhs;
  uint32_t export_var_kind;
  uint32_t export_var_flags;
  uint32_t export_var_stmt_start;
  uint32_t brace_depth;
  uint32_t paren_depth;
  uint32_t bracket_depth;
  uint32_t tmpl_brace_stack[AN_MAX_TMPL_DEPTH];
  uint32_t tmpl_depth;
  uint32_t jsx_depth;
  uint32_t jsx_expr_brace_stack[AN_MAX_JSX_DEPTH];
  uint32_t jsx_expr_base_jsx_depth[AN_MAX_JSX_DEPTH];
  uint8_t jsx_expr_kind_stack[AN_MAX_JSX_DEPTH]; /* 1 = child expr, 2 = attr expr */
  uint32_t jsx_expr_depth;
  uint32_t dyn_rec_stack[AN_MAX_DYN_DEPTH];
  uint32_t dyn_paren_stack[AN_MAX_DYN_DEPTH];
  uint32_t dyn_depth;
  bool deferred_read;
  an_str_t static_class_names[AN_AST_MAX_DEPTH];
  uint32_t static_class_count;
  uint32_t ast_skip_depth; /* active calls of an_ast_skip_balanced */
  uint8_t prev_tok;
  bool has_backslash;
  bool has_u_escape;
  bool saw_pure_undefined;
  bool next_fn_body_is_catch;
  bool has_explicit_cjs;
  bool eval_span_active;
  bool eval_span_ambiguous;
  uint8_t eval_span_kind;
  uint8_t pending_scope_shadow;
  uint8_t param_list_shadow;
  uint8_t next_fn_body_shadow;
  uint8_t pending_arrow_expr_shadow;
  uint32_t param_list_paren_depth;
  uint32_t next_fn_body_brace;
  uint32_t pending_arrow_expr_end;
  uint32_t eval_span_start;
  uint32_t eval_span_var_kind;
  uint32_t top_var_kind;
  uint32_t top_class_start;
  an_scope_t *root_scope;
  an_scope_t *cur_scope;
  an_sym_t **root_sym_ht;
  uint32_t root_sym_cap;
  uint32_t root_sym_cnt;
  an_cjs_cand_t *cjs_cands;
  an_ast_node_t *program_ast;
  an_ast_node_t *program_last_child;
  an_arena_t arena;
  tmt_an_buf_t *buf;
} an_ctx_t;

static void an_flush_eval_span(an_ctx_t *c, uint32_t span_end);
static void an_flush_top_class(an_ctx_t *c, uint32_t class_end);
static void an_ast_eval_enum(an_ctx_t *c, uint32_t p);

static inline bool an_in_deferred_export_init(const an_ctx_t *c) {
  return c->instance_init_depth > 0 || c->deferred_body_depth > 0 || c->deferred_arrow_expr ||
         /* The parameter list of a function expression or method whose body is still to come. */
         (c->pending_deferred_body && c->paren_depth > c->pending_deferred_paren_depth) ||
         /* The parameter list of an arrow function: defaults and types run nothing at load. */
         (c->arrow_params_depth > 0 && c->paren_depth >= c->arrow_params_depth);
}

/* Three top-level positions hold an expression that is evaluated when the module loads: the
 * declarators of `export const/let/var` (in_export_var), those of a plain top-level `const/let/var`
 * (in_top_var), and `export default <expression>` (in_default_expr). They share the detection of
 * calls, `new`, tagged templates and assignments, the deferral of function, arrow and class bodies,
 * and the rules that end the statement. Only in_export_var registers the name after a top-level `,`. */
enum {
  AN_INIT_PATTERN = 0, /* binding name or pattern of a declarator */
  AN_INIT_TYPE = 1,    /* TypeScript type annotation of a declarator */
  AN_INIT_VALUE = 2,   /* the evaluated expression */
};

static inline bool an_in_init_flags(bool in_export_var, bool in_top_var, bool in_default_expr)
  _ensures(return == (in_export_var || in_top_var || in_default_expr))
{
  return in_export_var || in_top_var || in_default_expr;
}

static inline bool an_in_init(const an_ctx_t *c) {
  return an_in_init_flags(c->in_export_var, c->in_top_var, c->in_default_expr);
}

static inline bool an_at_statement_depth_vals(uint32_t brace, uint32_t bracket, uint32_t paren)
  _ensures(return == (brace == 0U && bracket == 0U && paren == 0U))
{
  return brace == 0U && paren == 0U && bracket == 0U;
}

static inline bool an_at_statement_depth(const an_ctx_t *c) {
  return an_at_statement_depth_vals(c->brace_depth, c->bracket_depth, c->paren_depth);
}

/* True when the innermost open `?` of a conditional expression was seen at the current nesting, so
 * that a `:` here is its `:`. Entries of groups that are closed by now are dropped: they come from
 * a `?` that was no conditional (TypeScript `m?(): void`). */
static bool an_ternary_open_here(an_ctx_t *c) {
  if (c->ternary_depth > AN_TERNARY_STACK) return true; /* not tracked: assume the conditional */
  while (c->ternary_depth > 0) {
    uint32_t i = c->ternary_depth - 1U;
    if (c->ternary_brace[i] <= c->brace_depth && c->ternary_paren[i] <= c->paren_depth &&
        c->ternary_bracket[i] <= c->bracket_depth) {
      return c->ternary_brace[i] == c->brace_depth && c->ternary_paren[i] == c->paren_depth &&
             c->ternary_bracket[i] == c->bracket_depth;
    }
    c->ternary_depth--;
  }
  return false;
}

static bool an_word_before(const an_ctx_t *c, uint32_t end, const char *word, uint32_t word_len);

static inline uint32_t an_nesting_sum(uint32_t brace, uint32_t bracket, uint32_t paren)
  _requires(brace <= 0x3fffffffU && bracket <= 0x3fffffffU && paren <= 0x3fffffffU)
  _ensures(return == brace + bracket + paren)
{
  return brace + bracket + paren;
}

static inline uint32_t an_nesting(const an_ctx_t *c) {
  return an_nesting_sum(c->brace_depth, c->bracket_depth, c->paren_depth);
}

/* True inside the default value of a binding pattern element (`{ a = <here> }`). Leaving the
 * nesting it started at ends it. */
static inline bool an_in_pattern_default(an_ctx_t *c) {
  if (c->pattern_default_nesting != 0 && an_nesting(c) < c->pattern_default_nesting) c->pattern_default_nesting = 0;
  return c->pattern_default_nesting != 0;
}

static inline void an_reset_deferred(an_ctx_t *c) {
  c->pattern_default_nesting = 0;
  c->untracked_arrow_block_depth = 0;
  c->pending_arrow_block = false;
  c->deferred_is_arrow_block = false;
  c->pending_deferred_body = false;
  c->deferred_body_depth = 0;
  c->deferred_arrow_expr = false;
  c->arrow_params_depth = 0;
}

static uint32_t an_skip_ws_and_comments_back(_array const uint8_t *src, uint32_t p)
  _requires(src._length >= p && p <= 0x7fffffffU)
  _ensures(return <= p);
static void an_scope_bind_raw(an_ctx_t *c, an_scope_t *sc, uint32_t s, uint32_t e, uint8_t bind_kind, uint16_t shape);
static bool an_cjs_is_shadowed(an_ctx_t *c, uint8_t bit);
static void an_record_cjs_cand(an_ctx_t *c, uint32_t rec_idx, uint8_t bit);
static bool an_check_local_cjs_decl(an_ctx_t *c, uint32_t id_s, uint32_t id_e);

static inline void an_begin_eval_span(an_ctx_t *c, uint8_t kind, uint32_t start, uint32_t var_kind) {
  c->eval_span_active = true;
  c->eval_span_ambiguous = false;
  c->eval_span_kind = kind;
  c->eval_span_start = start;
  c->eval_span_var_kind = var_kind;
}

static inline void an_end_init_at(an_ctx_t *c, uint32_t span_end) {
  if (c->eval_span_active) {
    an_flush_eval_span(c, span_end);
  }
  c->in_export_var = false;
  c->in_top_var = false;
  c->in_default_expr = false;
  c->type_angle_open = 0;
  c->expr_stmt_init = false;
  c->cjs_value_init = false;
  c->init_phase = AN_INIT_PATTERN;
  c->decl_destructures = false;
  c->init_coerce_depth = UINT32_MAX;
  c->init_object_depth = UINT32_MAX;
  an_reset_deferred(c);
}

static inline void an_end_init(an_ctx_t *c) {
  an_end_init_at(c, c->pos);
}

/* A top-level expression statement (`a.b = { ... } / c`, `f(x)`, `/re/.test(y)`) already counts
 * as an effect. It is scanned in the state of `export default <expression>` all the same, so that
 * its braces, regular expressions and line breaks are read as those of an expression and the
 * statement after it starts where it really starts. */
static inline void an_begin_expression_statement(an_ctx_t *c) {
  if (an_in_init(c) || c->in_type_stmt || c->in_class_decl) return;
  an_end_init(c);
  c->in_default_expr = true;
  c->init_phase = AN_INIT_VALUE;
  c->expr_stmt_init = true;
}

/* A word that starts a statement which is not an expression statement. */
static bool an_is_statement_keyword(_array const uint8_t *s, uint32_t len)
  _requires(s._length >= len)
  _ensures((len < 2U || len > 8U) ==> !return)
{
  switch (len) {
    case 2:
      if (memcmp(s, "if", 2) == 0) return true;
      if (memcmp(s, "do", 2) == 0) return true;
      return false;
    case 3:
      if (memcmp(s, "for", 3) == 0) return true;
      if (memcmp(s, "try", 3) == 0) return true;
      return false;
    case 4:
      if (memcmp(s, "with", 4) == 0) return true;
      if (memcmp(s, "else", 4) == 0) return true;
      if (memcmp(s, "case", 4) == 0) return true;
      return false;
    case 5:
      if (memcmp(s, "while", 5) == 0) return true;
      if (memcmp(s, "throw", 5) == 0) return true;
      if (memcmp(s, "break", 5) == 0) return true;
      if (memcmp(s, "catch", 5) == 0) return true;
      return false;
    case 6:
      if (memcmp(s, "switch", 6) == 0) return true;
      if (memcmp(s, "return", 6) == 0) return true;
      if (memcmp(s, "import", 6) == 0) return true;
      if (memcmp(s, "export", 6) == 0) return true;
      return false;
    case 7:
      if (memcmp(s, "finally", 7) == 0) return true;
      if (memcmp(s, "default", 7) == 0) return true;
      return false;
    case 8:
      if (memcmp(s, "continue", 8) == 0) return true;
      if (memcmp(s, "debugger", 8) == 0) return true;
      return false;
    default:
      return false;
  }
}

/* Inside the body of a class. Its members follow the class rules of the main loop (`static`,
 * computed keys, decorators), the same for a class expression as for a class declaration. */
static inline bool an_in_class_body_vals(uint32_t class_body_depth, uint32_t brace_depth)
  _ensures(return == (class_body_depth > 0U && brace_depth >= class_body_depth))
{
  return class_body_depth > 0U && brace_depth >= class_body_depth;
}

static inline bool an_in_class_body(const an_ctx_t *c) {
  return an_in_class_body_vals(c->class_body_depth, c->brace_depth);
}

/* The evaluated part of an initializer: outside any function, arrow or class body it contains, and
 * outside a declarator's type annotation. In JavaScript no `:` can follow a declarator's binding, so
 * the annotation phase is only ever entered for a TypeScript type, which runs nothing. */
static inline bool an_in_evaluated_init(const an_ctx_t *c) {
  return an_in_init(c) && c->init_phase != AN_INIT_TYPE && !an_in_deferred_export_init(c) && !an_in_class_body(c);
}

static inline bool an_match_kw(const an_ctx_t *c, uint32_t pos, const char *kw, uint32_t kw_len) {
  if (pos > c->len || kw_len > c->len - pos) return false;
  if (memcmp(c->src + pos, kw, kw_len) != 0) return false;
  /* `const\u0061` is the identifier `consta`, not the keyword. */
  if (pos + kw_len < c->len && an_at_id_part(c->src, pos + kw_len, c->len)) return false;
  return true;
}

static void an_skip_line_comment(an_ctx_t *c) {
  c->pos += 2;
#if !defined(TMT_SCALAR_SCANS) && (defined(__aarch64__) || (defined(__x86_64__) && defined(__SSE2__)))
  while (c->pos + 16U <= c->len) {
    unsigned n = tmt_simd_scan(c->src + c->pos, '\n', '\r');
    if (n < 16U) {
      c->pos += n;
      uint8_t b = c->src[c->pos];
      if (b == '\n' || b == '\r') {
        c->pos++;
        return;
      }
      if (b >= 0x80U) c->non_ascii = true;
      /* Check UTF-8 LS (E2 80 A8) / PS (E2 80 A9) */
      if (b == 0xE2U && c->pos + 2U < c->len && c->src[c->pos + 1U] == 0x80U &&
          (c->src[c->pos + 2U] == 0xA8U || c->src[c->pos + 2U] == 0xA9U)) {
        c->pos += 3U;
        return;
      }
      c->pos++;
    } else {
      c->pos += 16U;
    }
  }
#endif
  while (c->pos < c->len) {
    uint8_t b = c->src[c->pos++];
    if (b >= 0x80U) c->non_ascii = true;
    if (b == '\n' || b == '\r') return;
    if (b == 0xE2U && c->pos + 1U < c->len && c->src[c->pos] == 0x80U &&
        (c->src[c->pos + 1U] == 0xA8U || c->src[c->pos + 1U] == 0xA9U)) {
      c->pos += 2U;
      return;
    }
  }
}

static void an_skip_block_comment(an_ctx_t *c) {
  c->pos += 2;
#if !defined(TMT_SCALAR_SCANS) && (defined(__aarch64__) || (defined(__x86_64__) && defined(__SSE2__)))
  while (c->pos + 17U <= c->len) {
    unsigned n = tmt_comment_run(c->src + c->pos, true);
    if (n < 16U) {
      c->pos += n;
      if (c->src[c->pos] == '*' && c->src[c->pos + 1U] == '/') {
        c->pos += 2U;
        return;
      }
      if (c->src[c->pos] >= 0x80U) c->non_ascii = true;
      c->pos++;
    } else {
      c->pos += 16U;
    }
  }
#endif
  while (c->pos < c->len) {
    uint8_t b = c->src[c->pos++];
    if (b >= 0x80U) c->non_ascii = true;
    if (b == '*' && c->pos < c->len && c->src[c->pos] == '/') {
      c->pos++;
      return;
    }
  }
}

static void an_skip_ws_and_comments(an_ctx_t *c) {
  while (c->pos < c->len) {
    uint8_t b = c->src[c->pos];
    if (an_is_ws(b)) {
      c->pos++;
      continue;
    }
    if (b == '/' && c->pos + 1U < c->len) {
      uint8_t n = c->src[c->pos + 1U];
      if (n == '/') {
        an_skip_line_comment(c);
        continue;
      }
      if (n == '*') {
        an_skip_block_comment(c);
        continue;
      }
    }
    if (b >= 0x80U) {
      uint32_t wlen = an_utf8_ws_len(c->src, c->pos, c->len);
      if (wlen > 0) {
        c->non_ascii = true;
        c->pos += wlen;
        continue;
      }
    }
    break;
  }
}

/* Skips ws/comments, returns true if a newline was crossed. */
static bool an_skip_ws_check_nl(an_ctx_t *c) {
  bool nl = false;
  while (c->pos < c->len) {
    uint8_t b = c->src[c->pos];
    if (b == '\n' || b == '\r') {
      nl = true;
      c->pos++;
      continue;
    }
    if (an_is_ws(b)) {
      c->pos++;
      continue;
    }
    if (b == '/' && c->pos + 1U < c->len) {
      uint8_t n = c->src[c->pos + 1U];
      if (n == '/') {
        an_skip_line_comment(c);
        nl = true;
        continue;
      }
      if (n == '*') {
        uint32_t s = c->pos;
        an_skip_block_comment(c);
        for (uint32_t i = s + 2U; i < c->pos; i++) {
          if (c->src[i] == '\n' || c->src[i] == '\r') {
            nl = true;
            break;
          }
        }
        continue;
      }
    }
    break;
  }
  return nl;
}

/* Scans a quoted string starting at c->pos (' or "). Outputs inner [out_s, out_e). */
static bool an_scan_string(an_ctx_t *c, uint32_t *out_s, uint32_t *out_e) {
  if (c->pos >= c->len) return false;
  uint8_t quote = c->src[c->pos];
  if (quote != '\'' && quote != '"') return false;
  c->pos++;
  uint32_t inner_start = c->pos;
#if !defined(TMT_SCALAR_SCANS) && (defined(__aarch64__) || (defined(__x86_64__) && defined(__SSE2__)))
  while (c->pos + 16U <= c->len) {
    unsigned n = tmt_simd_scan(c->src + c->pos, quote, '\\');
    if (n < 16U) {
      c->pos += n;
      uint8_t b = c->src[c->pos];
      if (b == quote) {
        if (out_s) *out_s = inner_start;
        if (out_e) *out_e = c->pos;
        c->pos++;
        return true;
      }
      if (b == '\\') {
        c->pos += (c->pos + 2U < c->len && c->src[c->pos + 1U] == '\r' && c->src[c->pos + 2U] == '\n') ? 3U : 2U; /* `\` CR LF is one line continuation */
        if (c->pos > c->len) c->pos = c->len;
        continue;
      }
      if (b == '\n' || b == '\r') {
        /* Unterminated string literal */
        if (out_s) *out_s = inner_start;
        if (out_e) *out_e = c->pos;
        return false;
      }
      if (b >= 0x80U) c->non_ascii = true;
      c->pos++;
    } else {
      c->pos += 16U;
    }
  }
#endif
  while (c->pos < c->len) {
    uint8_t b = c->src[c->pos];
    if (b == quote) {
      if (out_s) *out_s = inner_start;
      if (out_e) *out_e = c->pos;
      c->pos++;
      return true;
    }
    if (b == '\\') {
      c->pos += (c->pos + 2U < c->len && c->src[c->pos + 1U] == '\r' && c->src[c->pos + 2U] == '\n') ? 3U : 2U; /* `\` CR LF is one line continuation */
      if (c->pos > c->len) c->pos = c->len;
      continue;
    }
    if (b == '\n' || b == '\r') {
      if (out_s) *out_s = inner_start;
      if (out_e) *out_e = c->pos;
      return false;
    }
    if (b >= 0x80U) c->non_ascii = true;
    c->pos++;
  }
  if (out_s) *out_s = inner_start;
  if (out_e) *out_e = c->pos;
  return false;
}

/* Scans a template chunk starting AFTER '`' or AFTER '}' of a ${...}.
 * Returns true if it hit '${' (pushing onto tmpl_brace_stack), false if it hit closing '`' or EOF. */
static bool an_scan_template_chunk(an_ctx_t *c, uint32_t *out_end) {
#if !defined(TMT_SCALAR_SCANS) && (defined(__aarch64__) || (defined(__x86_64__) && defined(__SSE2__)))
  while (c->pos + 16U <= c->len) {
    unsigned n = tmt_simd_scan(c->src + c->pos, '`', '\\');
    /* Also stop on '$' for '${' */
    const uint8_t *p = c->src + c->pos;
    unsigned limit = n;
    for (unsigned i = 0; i < limit; i++) {
      if (p[i] == '$') {
        limit = i;
        break;
      }
    }
    if (limit < 16U) {
      c->pos += limit;
      uint8_t b = c->src[c->pos];
      if (b == '`') {
        if (out_end) *out_end = c->pos;
        c->pos++;
        return false;
      }
      if (b == '\\') {
        c->pos += 2U;
        if (c->pos > c->len) c->pos = c->len;
        continue;
      }
      if (b == '$' && c->pos + 1U < c->len && c->src[c->pos + 1U] == '{') {
        if (out_end) *out_end = c->pos;
        c->pos += 2U;
        if (c->tmpl_depth < AN_MAX_TMPL_DEPTH) {
          c->tmpl_brace_stack[c->tmpl_depth++] = c->brace_depth;
        }
        c->brace_depth++;
        return true;
      }
      if (b >= 0x80U) c->non_ascii = true;
      c->pos++;
    } else {
      c->pos += 16U;
    }
  }
#endif
  while (c->pos < c->len) {
    uint8_t b = c->src[c->pos];
    if (b == '`') {
      if (out_end) *out_end = c->pos;
      c->pos++;
      return false;
    }
    if (b == '\\') {
      c->pos += 2U;
      if (c->pos > c->len) c->pos = c->len;
      continue;
    }
    if (b == '$' && c->pos + 1U < c->len && c->src[c->pos + 1U] == '{') {
      if (out_end) *out_end = c->pos;
      c->pos += 2U;
      if (c->tmpl_depth < AN_MAX_TMPL_DEPTH) {
        c->tmpl_brace_stack[c->tmpl_depth++] = c->brace_depth;
      }
      c->brace_depth++;
      return true;
    }
    if (b >= 0x80U) c->non_ascii = true;
    c->pos++;
  }
  if (out_end) *out_end = c->pos;
  return false;
}

static void an_skip_regex(an_ctx_t *c) {
  /* c->pos points at opening '/' */
  c->pos++;
  bool in_class = false;
  while (c->pos < c->len) {
    uint8_t b = c->src[c->pos++];
    if (b >= 0x80U) c->non_ascii = true;
    if (b == '\\') {
      if (c->pos < c->len) {
        if (c->src[c->pos] >= 0x80U) c->non_ascii = true;
        c->pos++;
      }
      continue;
    }
    if (b == '[') {
      in_class = true;
      continue;
    }
    if (b == ']') {
      in_class = false;
      continue;
    }
    if (b == 0xE2U && c->pos + 1U < c->len && c->src[c->pos] == 0x80U &&
        (c->src[c->pos + 1U] == 0xA8U || c->src[c->pos + 1U] == 0xA9U)) {
      c->pos--; /* U+2028 / U+2029 end the line: no regular expression after all */
      return;
    }
    if (b == '/' && !in_class) {
      /* Skip regex flags. They stop at Unicode white space: U+2028/U+2029 after them end the line. */
      while (c->pos < c->len && an_is_id_cont_at(c->src, c->pos, c->len)) {
        if (c->src[c->pos] >= 0x80U) c->non_ascii = true;
        c->pos++;
      }
      return;
    }
    if (b == '\n' || b == '\r') {
      return;
    }
  }
}

/* Scans an IdentifierName, Unicode escapes included (`\u0061bc` is `abc`). An escaped keyword is
 * an identifier, which keyword checks get for free: they compare the bytes as written. */
static bool an_scan_ident(an_ctx_t *c, uint32_t *out_s, uint32_t *out_e) {
  if (c->pos >= c->len) return false;
  uint32_t start = c->pos;
  uint32_t esc = an_ident_escape_len(c->src, c->pos, c->len);
  if (esc > 0) {
    c->pos += esc;
  } else {
    if (!an_is_id_start_at(c->src, c->pos, c->len)) return false;
    if (c->src[c->pos] >= 0x80U) c->non_ascii = true;
    c->pos++;
  }
  while (c->pos < c->len) {
    if (an_is_id_cont_at(c->src, c->pos, c->len)) {
      if (c->src[c->pos] >= 0x80U) c->non_ascii = true;
      c->pos++;
    } else if ((esc = an_ident_escape_len(c->src, c->pos, c->len)) > 0) {
      c->pos += esc;
    } else {
      break;
    }
  }
  if (out_s) *out_s = start;
  if (out_e) *out_e = c->pos;
  return true;
}

/* Scans either an identifier or a string literal (ES2022 module export/import name). */
static bool an_scan_module_export_name(an_ctx_t *c, uint32_t *out_s, uint32_t *out_e, bool *is_string) {
  if (c->pos < c->len && (c->src[c->pos] == '\'' || c->src[c->pos] == '"')) {
    if (is_string) *is_string = true;
    return an_scan_string(c, out_s, out_e);
  }
  if (is_string) *is_string = false;
  return an_scan_ident(c, out_s, out_e);
}

/* Skips balanced delimiter pair: (), {}, [] starting at opening char. */
static void an_skip_balanced(an_ctx_t *c, uint8_t open_ch, uint8_t close_ch) {
  if (c->pos >= c->len || c->src[c->pos] != open_ch) return;
  c->pos++;
  uint32_t depth = 1;
  while (c->pos < c->len && depth > 0) {
    uint8_t b = c->src[c->pos];
    if (b == open_ch) {
      depth++;
      c->pos++;
    } else if (b == close_ch) {
      depth--;
      c->pos++;
    } else if (b == '\'' || b == '"') {
      an_scan_string(c, NULL, NULL);
    } else if (b == '`') {
      c->pos++;
      uint32_t saved_tmpl = c->tmpl_depth;
      uint32_t saved_brace = c->brace_depth;
      if (an_scan_template_chunk(c, NULL)) {
        /* Scan nested ${...} until matching brace closes */
        uint32_t nested = 1;
        while (c->pos < c->len && nested > 0) {
          uint8_t nb = c->src[c->pos];
          if (nb == '{') { nested++; c->pos++; }
          else if (nb == '}') {
            nested--;
            c->pos++;
            if (nested == 0) {
              if (an_scan_template_chunk(c, NULL)) nested = 1;
            }
          } else if (nb == '\'' || nb == '"') {
            an_scan_string(c, NULL, NULL);
          } else if (nb == '/' && c->pos + 1U < c->len && c->src[c->pos + 1U] == '/') {
            an_skip_line_comment(c);
          } else if (nb == '/' && c->pos + 1U < c->len && c->src[c->pos + 1U] == '*') {
            an_skip_block_comment(c);
          } else {
            if (nb >= 0x80U) c->non_ascii = true;
            c->pos++;
          }
        }
      }
      c->tmpl_depth = saved_tmpl;
      c->brace_depth = saved_brace;
    } else if (b == '/' && c->pos + 1U < c->len) {
      if (c->src[c->pos + 1U] == '/') an_skip_line_comment(c);
      else if (c->src[c->pos + 1U] == '*') an_skip_block_comment(c);
      else c->pos++;
    } else {
      if (b >= 0x80U) c->non_ascii = true;
      c->pos++;
    }
  }
}

/* -------------------------------------------------------------------------
 * Statement ends and TypeScript type spans inside top-level initializers
 * ------------------------------------------------------------------------- */

static bool an_span_has_line_break(_array const uint8_t *src, uint32_t start, uint32_t end)
  _requires(src._length >= end && start <= end && end <= 0x7fffffffU)
  _ensures(start == end ==> !return)
{
  for (uint32_t p = start; p < end; p++)
    _invariant(_live(p))
    _invariant(p >= start && p <= end)
    _decreases(end - p)
  {
    uint8_t b = src[p];
    if (b == '\n' || b == '\r') return true;
    if (b == 0xE2U && p + 2U < end && src[p + 1U] == 0x80U && (src[p + 2U] == 0xA8U || src[p + 2U] == 0xA9U)) {
      return true;
    }
  }
  return false;
}

/* A token that, after a complete expression and a line break, still belongs to that expression.
 * `++`, `--` and a unary `!` start a new statement there. */
static bool an_continues_expression(const an_ctx_t *c, uint32_t q) {
  if (q >= c->len) return false;
  uint8_t b = c->src[q];
  uint8_t n = (q + 1U < c->len) ? c->src[q + 1U] : 0;
  switch (b) {
    case '.':
      return !(n >= '0' && n <= '9'); /* `.5` is a number, which no operand is followed by */
    case ',': case '(': case '[': case '`': case '*': case '/': case '%':
    case '=': case '<': case '>': case '&': case '|': case '^': case '?': case ':':
      return true;
    case '+': case '-':
      return n != b;
    case '!':
      return n == '=';
    case 'i':
      return an_match_kw(c, q, "in", 2U) || an_match_kw(c, q, "instanceof", 10U);
    default:
      return false;
  }
}

/* A reserved word that can only begin a statement, so an initializer never continues with it. */
static bool an_starts_statement_only(const an_ctx_t *c, uint32_t q) {
  if (q >= c->len) return false;
  switch (c->src[q]) {
    case 'b': return an_match_kw(c, q, "break", 5U);
    case 'c': return ((c->plain_js || c->prev_tok != PREV_TYPE_CTX) && an_match_kw(c, q, "const", 5U)) || an_match_kw(c, q, "continue", 8U);
    case 'd': return an_match_kw(c, q, "do", 2U) || an_match_kw(c, q, "debugger", 8U);
    case 'e': return an_match_kw(c, q, "enum", 4U);
    case 'f': return an_match_kw(c, q, "for", 3U);
    case 'i': return an_match_kw(c, q, "if", 2U);
    case 'r': return an_match_kw(c, q, "return", 6U);
    case 's': return an_match_kw(c, q, "switch", 6U);
    case 't': return an_match_kw(c, q, "throw", 5U) || an_match_kw(c, q, "try", 3U);
    case 'v': return an_match_kw(c, q, "var", 3U);
    case 'w': return an_match_kw(c, q, "while", 5U) || an_match_kw(c, q, "with", 4U);
    default: return false;
  }
}

/* Called after a line terminator was consumed: a bare one, one inside a comment, or U+2028/U+2029.
 * Ends the initializer or type statement being scanned when automatic semicolon insertion ends it
 * there, so that the next token is judged as the start of a statement. */
static void an_on_line_break(an_ctx_t *c) {
  uint32_t d = c->brace_depth;
  if (d < 256U && c->field[d].in_class && c->prev_tok == PREV_EXPR_END &&
      c->paren_depth == c->brace_paren_depth[d] && c->bracket_depth == c->brace_bracket_depth[d]) {
    uint32_t saved = c->pos;
    an_skip_ws_and_comments(c);
    if (c->pos < c->len && (an_at_id_start(c->src, c->pos, c->len) || c->src[c->pos] == '#')) {
      c->field[d].is_static = c->field[d].in_type = c->field[d].in_value = false;
      if (c->instance_init_depth == d) c->instance_init_depth = 0;
    }
    c->pos = saved;
  }
  bool init = an_in_init(c);
  if (!init && !c->in_type_stmt) return;
  if (!an_at_statement_depth(c) || c->jsx_depth != 0) return;
  if (c->pos < c->line_break_peeked_to) return; /* same gap, already decided */
  uint32_t save = c->pos;
  an_skip_ws_and_comments(c);
  uint32_t q = c->pos;
  c->pos = save;
  c->line_break_peeked_to = q;

  if (c->in_class_decl && q < c->len && (c->src[q] == '{' || an_match_kw(c, q, "extends", 7U))) return;
  if (q == c->function_body) return; /* the function expression still needs its body */
  bool at_end = q >= c->len;
  bool complete = c->prev_tok == PREV_EXPR_END;
  bool continues = an_continues_expression(c, q);
  if (init && complete && continues && c->arrow_block_end != 0 && c->arrow_block_end <= save && !at_end &&
      (c->src[q] == '(' || c->src[q] == '[' || c->src[q] == '`' || c->src[q] == '+' || c->src[q] == '-' ||
       c->src[q] == '/')) {
    /* An arrow function with a block body is no operand of a binary operator, a call or a member
     * access. After its `}` and a line break, a token that can also begin a statement begins one:
     * `() => {}` + line break + `/re/.test(x)` or `(f)()` is two statements. Any other operator is
     * left to continue the expression (V8 accepts `c ? a : () => {} ? b : d`). */
    c->pos = c->arrow_block_end;
    an_skip_ws_and_comments(c);
    if (c->pos == q) continues = false;
    c->pos = save;
  }
  if (init && complete && continues && c->postfix_update_end != 0 && c->postfix_update_end <= save && !at_end &&
      (c->src[q] == '(' || c->src[q] == '[' || c->src[q] == '`' || c->src[q] == '.' || c->src[q] == '=' ||
       (c->src[q] == '?' && q + 1U < c->len && c->src[q + 1U] == '.'))) {
    /* `x++` is no callee, object or assignment target: these start a new statement after it. */
    c->pos = c->postfix_update_end;
    an_skip_ws_and_comments(c);
    if (c->pos == q && !(c->src[q] == '=' && q + 1U < c->len && c->src[q + 1U] == '=')) continues = false;
    c->pos = save;
  }
  bool ended = false;
  if (init) {
    if (at_end || (complete && !continues) || (c->prev_tok != PREV_DOT && an_starts_statement_only(c, q))) {
      an_end_init(c);
      c->ternary_depth = 0;
      ended = true;
    }
  }
  if (c->in_type_stmt && !c->type_wait_rhs && complete) {
    /* A declaration's body, heritage clause, union/intersection, or generic args may start on the next line.
     * Unlike JS expressions, `(`, `[`, `` ` ``, `?`, `:`, `+`, `-`, `/`, `,`, `=` do NOT continue a complete TS type across a newline. */
    uint8_t nb = !at_end ? c->src[q] : 0U;
    bool type_continues = (!at_end && (nb == '{' || nb == '|' || nb == '&' || nb == '<' || nb == '.')) ||
                          an_match_kw(c, q, "extends", 7U) || an_match_kw(c, q, "implements", 10U);
    if (!type_continues) {
      c->in_type_stmt = false;
      ended = true;
    }
  }
  if (ended) c->prev_tok = PREV_STMT_START;
}

/* Reads `<...>` at `start` as TypeScript type arguments or type parameters and returns the offset
 * after the closing `>`, or 0 when the span cannot be read as types. Anything that could run code
 * (a call, `new`, a template, an update or arithmetic operator) makes it 0, so skipping the span
 * never hides an effect. `strict` is true where the `<` could also be a comparison: an assignment
 * or `new` inside then makes it 0. `*member` is set when the span has a member or index access,
 * `*has_import` when it has `import(`, `*has_comma` when a comma separates its arguments.
 * `*js_unsafe` is set when the span, read as JavaScript after all, would assign or call: a `=`
 * nested in it (a default `<T = U>` of an inner type parameter list), `keyof (...)` and the like,
 * `-readonly`. Where the `<` could be a comparison the caller then keeps the JavaScript reading
 * unless TypeScript syntax around the span decides.
 *
 * The scan is bounded by the statement, not by a byte count: it stops at the first token no type
 * can hold. A scan that stopped at such a token without meeting any `>` is remembered, since every
 * `<` between its start and that token would stop there as well. */
static uint32_t an_match_type_angle(an_ctx_t *c, uint32_t start, bool strict, bool *member,
                                    bool *has_import, bool *has_comma, bool *js_unsafe) {
  const uint8_t *s = c->src;
  uint32_t limit = c->len;
  uint32_t p = start + 1U;
  uint32_t angle = 1U;
  uint32_t nest = 0;
  bool operand = false; /* the previous token ends an operand */
  bool import_kw = false;
  bool type_kw = false;      /* the previous token is a type operator such as `extends` or `keyof` */
  bool contextual_kw = false; /* ... one that is a plain name in JavaScript */
  bool inner_close = false;  /* the previous token is the `>` of nested type arguments */
  uint32_t default_angle = 0; /* angle level of an inner type parameter list holding a default */
  bool saw_close = false;
  *member = false;
  *has_import = false;
  *has_comma = false;
  *js_unsafe = false;
  if (c->plain_js) return 0; /* JavaScript has no type arguments */
  if (start > c->type_fail_from && start < c->type_fail_until) return 0;
  while (p < limit) {
    uint8_t b = s[p];
    if (an_is_ws(b)) { p++; continue; }
    if (b >= 0x80U) {
      uint32_t wlen = an_utf8_ws_len(s, p, c->len);
      if (wlen > 0) { p += wlen; continue; }
    }
    if (b == '/') {
      if (p + 1U >= limit || (s[p + 1U] != '/' && s[p + 1U] != '*')) goto stop;
      uint32_t save = c->pos;
      c->pos = p;
      if (s[p + 1U] == '/') an_skip_line_comment(c);
      else an_skip_block_comment(c);
      p = c->pos;
      c->pos = save;
      continue;
    }
    if (b == '\'' || b == '"') {
      uint32_t save = c->pos;
      c->pos = p;
      bool closed = an_scan_string(c, NULL, NULL);
      p = c->pos;
      c->pos = save;
      if (!closed) return 0;
      operand = true;
      import_kw = false;
      type_kw = false;
      inner_close = false;
      continue;
    }
    if (b >= '0' && b <= '9') {
      while (p < limit && (an_is_id_cont_at(s, p, c->len) || s[p] == '.')) p++;
      operand = true;
      import_kw = false;
      type_kw = false;
      inner_close = false;
      continue;
    }
    if (b == '`') {
      /* A template literal type: `${A}.${B}`. Its substitutions may hold names and `.` only, so the
       * JavaScript reading of it calls nothing; after an operand it would be a tagged template. */
      if (operand) goto stop;
      p++;
      while (p < limit && s[p] != '`') {
        if (s[p] == '\\') { p += 2U; continue; }
        if (s[p] == '$' && p + 1U < limit && s[p + 1U] == '{') {
          p += 2U;
          while (p < limit && s[p] != '}') {
            if (an_is_ws(s[p]) || s[p] == '.' || an_at_id_part(s, p, c->len)) {
              if (s[p] == '.') *member = true;
              p = an_is_ws(s[p]) || s[p] == '.' ? p + 1U : an_skip_id_parts(s, p, limit, c->len);
            } else {
              goto stop;
            }
          }
          if (p >= limit) goto stop;
        }
        p++;
      }
      if (p >= limit) goto stop;
      p++;
      operand = true;
      import_kw = false;
      type_kw = false;
      inner_close = false;
      continue;
    }
    if (an_at_id_start(s, p, c->len)) {
      uint32_t id_s = p;
      p = an_skip_id_parts(s, p, limit, c->len);
      uint32_t id_len = p - id_s;
      if ((id_len == 3U && memcmp(s + id_s, "new", 3U) == 0 && strict) ||
          (id_len == 5U && (memcmp(s + id_s, "await", 5U) == 0 || memcmp(s + id_s, "yield", 5U) == 0)) ||
          (id_len == 6U && memcmp(s + id_s, "delete", 6U) == 0)) {
        /* As an operator these run code. Followed by `:` or `?` they are property keys of an object
         * type (`{ readonly delete: (id: Id) => E }`), which no operator is. */
        uint32_t q = p;
        while (q < limit && an_is_ws(s[q])) q++;
        if (!(q < limit && (s[q] == ':' || s[q] == '?'))) goto stop;
      }
      import_kw = (id_len == 6U && memcmp(s + id_s, "import", 6U) == 0);
      /* A `(` after these opens a parenthesized or function type, not a call. */
      bool reserved_kw = (id_len == 7U && memcmp(s + id_s, "extends", 7U) == 0) ||
                         (id_len == 6U && memcmp(s + id_s, "typeof", 6U) == 0) ||
                         (id_len == 2U && memcmp(s + id_s, "in", 2U) == 0) ||
                         (id_len == 5U && memcmp(s + id_s, "const", 5U) == 0) ||
                         (id_len == 3U && memcmp(s + id_s, "new", 3U) == 0);
      contextual_kw = (id_len == 5U && (memcmp(s + id_s, "keyof", 5U) == 0 || memcmp(s + id_s, "infer", 5U) == 0)) ||
                      (id_len == 8U && memcmp(s + id_s, "readonly", 8U) == 0) ||
                      (id_len == 6U && memcmp(s + id_s, "unique", 6U) == 0) ||
                      (id_len == 2U && (memcmp(s + id_s, "is", 2U) == 0 || memcmp(s + id_s, "as", 2U) == 0)) ||
                      (id_len == 7U && memcmp(s + id_s, "asserts", 7U) == 0) ||
                      (id_len == 3U && memcmp(s + id_s, "out", 3U) == 0);
      type_kw = reserved_kw || contextual_kw;
      inner_close = false;
      operand = true;
      continue;
    }
    bool was_operand = operand;
    bool was_import = import_kw;
    bool was_type_kw = type_kw;
    bool was_contextual_kw = contextual_kw;
    bool was_inner_close = inner_close;
    operand = false;
    import_kw = false;
    type_kw = false;
    contextual_kw = false;
    inner_close = false;
    switch (b) {
      case '<':
        if (p + 1U < limit && s[p + 1U] == '=') goto stop;
        angle++; /* `<<` is two: `F<<T>(x: T) => T>` */
        break;
      case '>':
        saw_close = true;
        if (default_angle != 0 && angle == default_angle) {
          /* The list must be a function type's: `(...)` and then `=>`, which no comparison has. */
          uint32_t q = p + 1U;
          while (q < limit && an_is_ws(s[q])) q++;
          if (q >= limit || s[q] != '(') return 0;
          uint32_t depth = 0;
          for (; q < limit; q++) {
            if (s[q] == '(') depth++;
            else if (s[q] == ')' && --depth == 0) break;
            else if (s[q] == ';' || s[q] == '\'' || s[q] == '"' || s[q] == '`' || s[q] == '/') return 0;
          }
          if (q >= limit) return 0;
          q++;
          while (q < limit && an_is_ws(s[q])) q++;
          if (!(q + 1U < limit && s[q] == '=' && s[q + 1U] == '>')) return 0;
          default_angle = 0;
        }
        angle--;
        if (angle == 0) return (nest == 0) ? p + 1U : 0;
        operand = true;
        inner_close = true;
        break;
      case '=':
        if (p + 1U < limit && s[p + 1U] == '>') { p++; break; }
        if (p + 1U < limit && s[p + 1U] == '=') goto stop;
        if (strict) {
          /* Outside brackets a `=` could make `, name = ...` a declarator, and the span a comparison
           * chain (`d << A, E = n > (f) > (1)`): no reading as types, unless it is the default of an
           * inner type parameter list whose `>` is followed by `(...) =>`, checked when it closes.
           * Inside brackets it assigns. */
          if (nest == 0 && angle < 2U) return 0;
          if (nest == 0 && (default_angle == 0 || angle < default_angle)) default_angle = angle;
          *js_unsafe = true;
        }
        break;
      case '(':
        if (was_import) {
          *has_import = true;
        } else if (was_type_kw || was_inner_close) {
          /* `extends (keyof T)`, `keyof (A | B)`, `<T>(x: T) => U`. Calls inside still stop the scan. */
          if (was_contextual_kw && strict) *js_unsafe = true; /* `keyof (x)` calls `keyof` in JavaScript */
        } else if (was_operand) {
          goto stop; /* a call */
        }
        nest++;
        break;
      case '[':
        if (was_operand) *member = true;
        nest++;
        break;
      case '{':
        nest++;
        break;
      case ')': case ']': case '}':
        if (nest == 0) goto stop;
        nest--;
        operand = true;
        break;
      case '.':
        if (p + 2U < limit && s[p + 1U] == '.' && s[p + 2U] == '.') {
          p += 2U; /* `...args: A` in a function type */
          break;
        }
        *member = true;
        break;
      case '|': case '&':
        if (p + 1U < limit && s[p + 1U] == b) goto stop;
        break;
      case '-': case '+': {
        /* A negative numeric literal type `f<-1>()`, or a mapped type modifier `-readonly` / `-?`. */
        if (was_operand) goto stop;
        uint32_t q = p + 1U;
        while (q < limit && an_is_ws(s[q])) q++;
        if (b == '-' && q == p + 1U && q < limit && s[q] >= '0' && s[q] <= '9') break;
        if (q < limit && (s[q] == '?' || (q + 8U <= limit && memcmp(s + q, "readonly", 8U) == 0 &&
                                          !(q + 8U < limit && an_at_id_part(s, q + 8U, c->len))))) {
          if (strict) *js_unsafe = true;
          break;
        }
        goto stop;
      }
      case ';':
        if (nest == 0) goto stop;
        break;
      case ',':
        if (nest == 0) *has_comma = true;
        break;
      case '?': case ':':
        break;
      default:
        goto stop;
    }
    p++;
  }
  /* The end of the source stops every `<` before it as well. */
stop:
  if (!saw_close) {
    c->type_fail_from = start;
    c->type_fail_until = p;
  }
  return 0;
}

/* True when the name that ends just before `end` (a dotted chain such as `ns.Type`) directly follows
 * the TypeScript operator `as` or `satisfies` on the same line: `x as Foo<...>`. Two names in a row
 * are not JavaScript, so there the `<` cannot be a comparison. */
/* True when `()` with nothing but white space and comments inside follows `end`. After a `>` that
 * pair is no JavaScript (`a < b > ()` does not parse), so the `<...>` before it is type arguments. */
static bool an_empty_parens_follow(an_ctx_t *c, uint32_t end) {
  uint32_t save = c->pos;
  c->pos = end;
  an_skip_ws_and_comments(c);
  bool open = c->pos < c->len && c->src[c->pos] == '(';
  if (open) {
    c->pos++;
    an_skip_ws_and_comments(c);
  }
  bool empty = open && c->pos < c->len && c->src[c->pos] == ')';
  c->pos = save;
  return empty;
}

static bool an_follows_type_operator(const an_ctx_t *c, uint32_t end) {
  const uint8_t *s = c->src;
  uint32_t p = end;
  while (p > 0 && (s[p - 1U] == ' ' || s[p - 1U] == '\t')) p--;
  uint32_t chain_end = p;
  while (p > 0 && ((s[p - 1U] < 0x80U && (tmt_id_lut[s[p - 1U]] & 2U) != 0) || s[p - 1U] == '.')) p--;
  if (p == chain_end) return false;
  uint32_t q = p;
  while (q > 0 && (s[q - 1U] == ' ' || s[q - 1U] == '\t')) q--;
  if (q == p) return false;
  return an_word_before(c, q, "as", 2U) || an_word_before(c, q, "satisfies", 9U);
}

/* What may follow the `>` of type arguments where the `<` could also have been a comparison. Each
 * of these either cannot follow a comparison's `>` in JavaScript or reads the same after an operand
 * as after an operator, so taking the span for types loses nothing if it was a comparison after
 * all. A `/` is not among them: it would be read as a division where a regular expression starts. */
static bool an_can_follow_type_args(an_ctx_t *c, uint32_t type_end, bool body_may_follow, bool *ends_line) {
  const uint8_t *s = c->src;
  uint32_t save = c->pos;
  c->pos = type_end;
  an_skip_ws_and_comments(c);
  uint32_t q = c->pos;
  c->pos = save;
  *ends_line = false;
  if (q >= c->len) return true;
  uint8_t b = s[q];
  uint8_t n = (q + 1U < c->len) ? s[q + 1U] : 0;
  switch (b) {
    case '(': case '`': case ')': case ']': case '}': case ',': case ';': case ':':
      return true;
    case '=':
      return n == '>' || (q > type_end && n != '=');
    case '|': case '&':
      return n != b && n != '=';
    case '[':
      return n == ']';
    case '{':
      return body_may_follow;
    default:
      break;
  }
  /* A new line that starts a new statement in TypeScript (`new Foo<T>` + line break) carries on a
   * comparison in JavaScript (`a < b >` + line break + operand). The caller keeps the JavaScript
   * reading, in which nothing is skipped, and gives up on telling whether the module has effects. */
  *ends_line = an_span_has_line_break(s, type_end, q) && !an_continues_expression(c, q) &&
               an_at_id_start(s, q, c->len);
  return *ends_line;
}

/* TypeScript `enum Name { A = <expr>, ... }` evaluates its member initializers when the module
 * loads. `p` is the offset after the `enum` keyword or after the name. The body is read ahead, since
 * the main loop skips it: anything that is not plainly a constant expression counts as an effect, a
 * member access as an unknown one. `c->pos` is left unchanged. */
static void an_note_enum_members(an_ctx_t *c, uint32_t p) {
  an_ast_eval_enum(c, p);
}

/* Records every `import("specifier")` type inside the matched type span [start, end) as a type-only
 * import, as the main loop does for one in a type annotation. */
static void an_record_type_imports(an_ctx_t *c, uint32_t start, uint32_t end) {
  const uint8_t *s = c->src;
  uint32_t save = c->pos;
  uint32_t p = start;
  while (p < end && !c->buf->oom) {
    uint8_t b = s[p];
    if (b == '\'' || b == '"') {
      c->pos = p;
      an_scan_string(c, NULL, NULL);
      p = c->pos;
    } else if (b == '/' && p + 1U < end && (s[p + 1U] == '/' || s[p + 1U] == '*')) {
      c->pos = p;
      if (s[p + 1U] == '/') an_skip_line_comment(c);
      else an_skip_block_comment(c);
      p = c->pos;
    } else if (b >= 0x80U && an_utf8_ws_len(s, p, end) > 0) {
      p += an_utf8_ws_len(s, p, end); /* Unicode white space, never the start of a name */
    } else if (an_at_id_start(s, p, c->len)) {
      uint32_t id_s = p;
      p = an_skip_id_parts(s, p, end, c->len);
      if (p - id_s != 6U || memcmp(s + id_s, "import", 6U) != 0) continue;
      c->pos = p;
      an_skip_ws_and_comments(c);
      if (c->pos >= end || s[c->pos] != '(') continue;
      c->pos++;
      an_skip_ws_and_comments(c);
      uint32_t spec_s = 0, spec_e = 0;
      if (c->pos >= end || !an_scan_string(c, &spec_s, &spec_e)) continue;
      an_skip_ws_and_comments(c);
      if (c->pos >= end || s[c->pos] != ')') continue;
      c->has_esm = true;
      an_push_rec(c->buf, TMT_AN_REC_IMPORT, TMT_AN_FLAG_TYPE_ONLY,
                  id_s, c->pos + 1U, spec_s, spec_e, TMT_AN_NONE, TMT_AN_NONE, 0);
      p = c->pos + 1U;
    } else {
      p++;
    }
  }
  c->pos = save;
}

/* True when a parenthesized group whose `)` is followed by the token at `p` is the parameter list of
 * an arrow function: `=>` follows, directly or after a TypeScript return type. */
static bool an_arrow_follows(an_ctx_t *c, uint32_t p) {
  const uint8_t *s = c->src;
  if (p + 1U < c->len && s[p] == '=' && s[p + 1U] == '>') return true;
  /* `) :` is a return type unless the colon belongs to a conditional expression. */
  if (p >= c->len || s[p] != ':' || an_ternary_open_here(c)) return false;
  uint32_t limit = (c->len - p > 1024U) ? p + 1024U : c->len;
  uint32_t nest = 0;
  uint32_t angle = 0;
  for (p++; p < limit; p++) {
    uint8_t b = s[p];
    if (b == '=') {
      if (p + 1U >= limit || s[p + 1U] != '>') return false;
      if (nest == 0) return true;
      p++;
    } else if (b == '(' || b == '[' || b == '{') {
      nest++;
    } else if (b == ')' || b == ']' || b == '}') {
      if (nest == 0) return false;
      nest--;
    } else if (b == '<') {
      angle++;
    } else if (b == '>') {
      if (angle > 0) angle--;
    } else if (b == ';' || b == '`') {
      return false;
    } else if (b == ',') {
      if (nest == 0 && angle == 0) return false;
    } else if (b == '\'' || b == '"') {
      uint32_t e = p + 1U;
      while (e < limit && s[e] != b) e += (s[e] == '\\') ? 2U : 1U;
      if (e >= limit) return false;
      p = e;
    }
  }
  return false;
}

/* With c->pos at a `(`, returns the offset of the first token after the matching `)`, or c->len. */
static uint32_t an_after_paren_group(an_ctx_t *c) {
  uint32_t save = c->pos;
  an_skip_balanced(c, '(', ')');
  an_skip_ws_and_comments(c);
  uint32_t after = c->pos;
  c->pos = save;
  return after;
}

/* True when the token that ends just before `end` (white space aside) is the word `word`. */
static bool an_word_before(const an_ctx_t *c, uint32_t end, const char *word, uint32_t word_len) {
  end = an_skip_ws_back(c->src, end);
  if (end < word_len || memcmp(c->src + end - word_len, word, word_len) != 0) return false;
  uint32_t start = end - word_len;
  return start == 0 || (!an_id_byte_before(c->src, start) && c->src[start - 1U] != '.');
}

/* True for the `=` of an assignment operator (`=`, `+=`, `>>=`, `??=`, ...) at `p`, as opposed to
 * a comparison (`==`, `!=`, `<=`, `>=`) or an arrow. */
static bool an_is_assignment_eq(_array const uint8_t *s, uint32_t p, uint32_t len)
  _requires(s._length >= len && p < len && len <= 0x7fffffffU)
  _ensures((p + 1U < len && (s[p + 1U] == 61 || s[p + 1U] == 62)) ==> !return)
  _ensures((p == 0U && !(p + 1U < len && (s[p + 1U] == 61 || s[p + 1U] == 62))) ==> return)
{
  if (p + 1U < len && (s[p + 1U] == '=' || s[p + 1U] == '>')) return false;
  if (p == 0) return true;
  uint8_t prev = s[p - 1U];
  if (prev == '=' || prev == '!') return false;
  if (prev == '<' || prev == '>') return p >= 2U && s[p - 2U] == prev;
  return true;
}

/* Parse optional `with { ... }` or `assert { ... }` import attributes. */
static bool an_try_parse_attributes(an_ctx_t *c, uint32_t *attr_s, uint32_t *attr_e) {
  uint32_t save = c->pos;
  bool nl = an_skip_ws_check_nl(c);
  if (nl) {
    /* ES import attributes cannot have a LineTerminator before `with`/`assert`. */
    c->pos = save;
    return false;
  }
  if (an_match_kw(c, c->pos, "with", 4U) || an_match_kw(c, c->pos, "assert", 6U)) {
    uint32_t kw_len = (c->src[c->pos] == 'w') ? 4U : 6U;
    uint32_t after_kw = c->pos + kw_len;
    uint32_t tmp = c->pos;
    c->pos = after_kw;
    an_skip_ws_and_comments(c);
    if (c->pos < c->len && c->src[c->pos] == '{') {
      *attr_s = c->pos;
      an_skip_balanced(c, '{', '}');
      *attr_e = c->pos;
      return true;
    }
    c->pos = tmp;
  }
  c->pos = save;
  return false;
}

/* Consume optional trailing semicolon on the same statement. */
static void an_consume_semi(an_ctx_t *c) {
  uint32_t save = c->pos;
  bool nl = an_skip_ws_check_nl(c);
  if (!nl && c->pos < c->len && c->src[c->pos] == ';') {
    c->pos++;
  } else {
    c->pos = save;
  }
}

/* -------------------------------------------------------------------------
 * Parse `import(...)`, `import.meta`, and static `import` statements
 * ------------------------------------------------------------------------- */

static void an_parse_import_meta(an_ctx_t *c, uint32_t start) {
  c->has_esm = true;
  c->has_import_meta = true;
  uint32_t prop_s = TMT_AN_NONE, prop_e = TMT_AN_NONE;
  uint32_t flags = 0;
  uint32_t save = c->pos;
  an_skip_ws_and_comments(c);
  if (c->pos < c->len && c->src[c->pos] == '.') {
    c->pos++;
    an_skip_ws_and_comments(c);
    if (an_scan_ident(c, &prop_s, &prop_e)) {
      uint32_t plen = prop_e - prop_s;
      if (plen == 3U && memcmp(c->src + prop_s, "url", 3U) == 0) {
        flags |= TMT_AN_FLAG_META_URL;
        c->meta_url = true;
      } else if (plen == 7U && memcmp(c->src + prop_s, "resolve", 7U) == 0) {
        flags |= TMT_AN_FLAG_META_RESOLVE;
        c->meta_resolve = true;
      } else if (plen == 7U && memcmp(c->src + prop_s, "dirname", 7U) == 0) {
        flags |= TMT_AN_FLAG_META_DIRNAME;
        c->meta_dirname = true;
      } else if (plen == 8U && memcmp(c->src + prop_s, "filename", 8U) == 0) {
        flags |= TMT_AN_FLAG_META_FILENAME;
        c->meta_filename = true;
      } else if (plen == 3U && memcmp(c->src + prop_s, "hot", 3U) == 0) {
        flags |= TMT_AN_FLAG_META_HOT;
        c->meta_hot = true;
      }
    } else {
      c->pos = save;
    }
  } else {
    c->pos = save;
  }
  an_push_rec(c->buf, TMT_AN_REC_IMPORT_META, flags, start, c->pos, prop_s, prop_e, 0, 0, 0);
  c->prev_tok = PREV_EXPR_END;
}

/* Forward declaration for scanning expressions inside default values / multi-declarators. */
static void an_parse_dynamic_import(an_ctx_t *c, uint32_t start, bool is_type_pos);
static void an_parse_require_call(an_ctx_t *c, uint32_t start);

static void an_parse_dynamic_import(an_ctx_t *c, uint32_t start, bool is_type_pos) {
  /* c->pos is right at '(' */
  c->pos++;
  uint32_t after_lparen = c->pos;
  an_skip_ws_and_comments(c);
  uint32_t spec_s = TMT_AN_NONE, spec_e = TMT_AN_NONE;
  uint32_t flags = is_type_pos ? TMT_AN_FLAG_TYPE_ONLY : 0U;

  if (c->pos < c->len && (c->src[c->pos] == '\'' || c->src[c->pos] == '"')) {
    uint32_t s = 0, e = 0;
    if (an_scan_string(c, &s, &e)) {
      an_skip_ws_and_comments(c);
      if (c->pos < c->len && (c->src[c->pos] == ')' || c->src[c->pos] == ',')) {
        spec_s = s;
        spec_e = e;
      } else {
        flags |= TMT_AN_FLAG_DYNAMIC;
      }
    } else {
      flags |= TMT_AN_FLAG_DYNAMIC;
    }
  } else if (c->pos < c->len && c->src[c->pos] == '`') {
    c->pos++;
    uint32_t s = c->pos, e = c->pos;
    uint32_t saved_tmpl = c->tmpl_depth;
    uint32_t saved_brace = c->brace_depth;
    bool has_expr = an_scan_template_chunk(c, &e);
    if (!has_expr) {
      an_skip_ws_and_comments(c);
      if (c->pos < c->len && (c->src[c->pos] == ')' || c->src[c->pos] == ',')) {
        spec_s = s;
        spec_e = e;
      } else {
        flags |= TMT_AN_FLAG_DYNAMIC;
      }
    } else {
      flags |= TMT_AN_FLAG_DYNAMIC;
      c->tmpl_depth = saved_tmpl;
      c->brace_depth = saved_brace;
    }
  } else {
    flags |= TMT_AN_FLAG_DYNAMIC;
  }

  if (is_type_pos && !(flags & TMT_AN_FLAG_DYNAMIC) && spec_s != TMT_AN_NONE) {
    /* TS `type T = import('./types').T` — record as type-only import, not runtime dynamicImport. */
    if (c->pos < c->len && c->src[c->pos] == ')') c->pos++;
    c->has_esm = true;
    an_push_rec(c->buf, TMT_AN_REC_IMPORT, TMT_AN_FLAG_TYPE_ONLY,
                start, c->pos, spec_s, spec_e, TMT_AN_NONE, TMT_AN_NONE, 0);
    c->prev_tok = PREV_EXPR_END;
    return;
  }

  /* Keep dependency records even when the call runs only after module evaluation. */
  if (!is_type_pos && !an_in_deferred_export_init(c) &&
      !(c->cur_scope && c->cur_scope->deferred_execution)) c->has_side_effect = true;
  if (flags & TMT_AN_FLAG_DYNAMIC) {
    /* Rewind to right after '(' so the main loop scans nested require()/import() inside the argument! */
    uint32_t ridx = an_push_rec(c->buf, TMT_AN_REC_DYNAMIC_IMPORT, flags, start, after_lparen, TMT_AN_NONE, TMT_AN_NONE, 0, 0, 0);
    if (ridx != TMT_AN_NONE && c->dyn_depth < AN_MAX_DYN_DEPTH) {
      c->dyn_rec_stack[c->dyn_depth] = ridx;
      c->dyn_paren_stack[c->dyn_depth] = c->paren_depth;
      c->dyn_depth++;
    }
    c->paren_depth++;
    c->pos = after_lparen;
    c->prev_tok = PREV_OTHER;
    return;
  }

  /* Static specifier followed by ')' or ', { with: ... }' */
  if (c->pos < c->len && c->src[c->pos] == ')') {
    c->pos++;
    an_push_rec(c->buf, TMT_AN_REC_DYNAMIC_IMPORT, flags, start, c->pos, spec_s, spec_e, 0, 0, 0);
    c->prev_tok = PREV_EXPR_END;
    return;
  }
  /* Has second argument after ',' — emit record and record paren depth so closing ')' updates end. */
  uint32_t ridx = an_push_rec(c->buf, TMT_AN_REC_DYNAMIC_IMPORT, flags, start, c->pos, spec_s, spec_e, 0, 0, 0);
  if (ridx != TMT_AN_NONE && c->dyn_depth < AN_MAX_DYN_DEPTH) {
    c->dyn_rec_stack[c->dyn_depth] = ridx;
    c->dyn_paren_stack[c->dyn_depth] = c->paren_depth;
    c->dyn_depth++;
  }
  c->paren_depth++;
  c->prev_tok = PREV_OTHER;
}

static void an_parse_static_import(an_ctx_t *c, uint32_t stmt_start, bool exported) {
  /* c->pos is right after `import` */
  an_skip_ws_and_comments(c);
  if (c->pos >= c->len) return;

  /* Dynamic import or import.meta at top level */
  if (c->src[c->pos] == '(') {
    bool is_type_pos = c->in_type_stmt || c->prev_tok == PREV_TYPE_CTX ||
                       (an_in_init(c) && c->init_phase == AN_INIT_TYPE);
    if (c->brace_depth == 0 && !is_type_pos) c->has_non_facade = true;
    an_parse_dynamic_import(c, stmt_start, is_type_pos);
    return;
  }
  if (c->src[c->pos] == '.') {
    uint32_t save = c->pos;
    c->pos++;
    an_skip_ws_and_comments(c);
    if (an_match_kw(c, c->pos, "meta", 4U)) {
      c->pos += 4U;
      if (c->brace_depth == 0) c->has_non_facade = true;
      an_parse_import_meta(c, stmt_start);
      return;
    }
    c->pos = save;
    return;
  }

  /* Side-effect-only import: `import 'mod'` */
  if (c->src[c->pos] == '\'' || c->src[c->pos] == '"') {
    uint32_t spec_s = 0, spec_e = 0;
    if (!an_scan_string(c, &spec_s, &spec_e)) return;
    uint32_t attr_s = TMT_AN_NONE, attr_e = TMT_AN_NONE;
    uint32_t flags = TMT_AN_FLAG_SIDE_EFFECT;
    if (an_try_parse_attributes(c, &attr_s, &attr_e)) {
      flags |= TMT_AN_FLAG_HAS_ATTRS;
    }
    an_consume_semi(c);
    c->has_esm = true;
    c->has_top_import = true;
    c->has_side_effect = true;
    an_push_rec(c->buf, TMT_AN_REC_IMPORT, flags, stmt_start, c->pos, spec_s, spec_e, attr_s, attr_e, 0);
    c->prev_tok = PREV_STMT_START;
    return;
  }

  /* Reserve header record first; fill in spec/end/binding_count once parsed. */
  uint32_t rec_idx = an_push_rec(c->buf, TMT_AN_REC_IMPORT, 0, stmt_start, stmt_start,
                                 TMT_AN_NONE, TMT_AN_NONE, TMT_AN_NONE, TMT_AN_NONE, 0);
  if (rec_idx == TMT_AN_NONE) return;

  uint32_t imp_flags = 0;
  uint32_t bindings = 0;

  /* Check `import type`, `import defer`, `import source` (only when not followed by `from` or `,` or `=`) */
  if (an_match_kw(c, c->pos, "type", 4U)) {
    uint32_t after = c->pos + 4U;
    uint32_t save = c->pos;
    c->pos = after;
    an_skip_ws_and_comments(c);
    if (c->pos < c->len && c->src[c->pos] != ',' && c->src[c->pos] != '=' &&
        !an_match_kw(c, c->pos, "from", 4U)) {
      imp_flags |= TMT_AN_FLAG_TYPE_ONLY;
    } else {
      c->pos = save;
    }
  } else if (an_match_kw(c, c->pos, "defer", 5U)) {
    uint32_t save = c->pos;
    c->pos += 5U;
    an_skip_ws_and_comments(c);
    if (c->pos < c->len && c->src[c->pos] == '*') {
      imp_flags |= TMT_AN_FLAG_DEFER;
    } else {
      c->pos = save;
    }
  } else if (an_match_kw(c, c->pos, "source", 6U)) {
    uint32_t save = c->pos;
    c->pos += 6U;
    an_skip_ws_and_comments(c);
    if (c->pos < c->len && an_at_id_start(c->src, c->pos, c->len) && !an_match_kw(c, c->pos, "from", 4U)) {
      imp_flags |= TMT_AN_FLAG_SOURCE;
    } else {
      c->pos = save;
    }
  }

  /* Default binding or TS `import x = require('...')` / `import x = A.B` */
  if (c->pos < c->len && an_at_id_start(c->src, c->pos, c->len)) {
    uint32_t id_s = 0, id_e = 0;
    an_scan_ident(c, &id_s, &id_e);
    an_skip_ws_and_comments(c);

    /* Check TS `import x = require('mod')` */
    if (c->pos < c->len && c->src[c->pos] == '=') {
      c->pos++;
      an_skip_ws_and_comments(c);
      if (an_match_kw(c, c->pos, "require", 7U)) {
        c->pos += 7U;
        an_skip_ws_and_comments(c);
        if (c->pos < c->len && c->src[c->pos] == '(') {
          c->pos++;
          an_skip_ws_and_comments(c);
          uint32_t spec_s = TMT_AN_NONE, spec_e = TMT_AN_NONE;
          uint32_t req_flags = TMT_AN_FLAG_TS_IMPORT_EQ;
          if (c->pos < c->len && (c->src[c->pos] == '\'' || c->src[c->pos] == '"')) {
            an_scan_string(c, &spec_s, &spec_e);
          } else {
            req_flags |= TMT_AN_FLAG_DYNAMIC;
          }
          an_skip_ws_and_comments(c);
          if (c->pos < c->len && c->src[c->pos] == ')') c->pos++;
          an_consume_semi(c);
          if (imp_flags & TMT_AN_FLAG_TYPE_ONLY) {
            /* The require record has no type-only representation in the JS decoder. */
            c->buf->count = rec_idx;
            an_push_rec(c->buf, TMT_AN_REC_IMPORT, imp_flags | TMT_AN_FLAG_TS_IMPORT_EQ,
                        stmt_start, c->pos, spec_s, spec_e, TMT_AN_NONE, TMT_AN_NONE, 1U);
            an_push_rec(c->buf, TMT_AN_REC_IMPORT_BINDING, TMT_AN_FLAG_NAMESPACE | TMT_AN_FLAG_TYPE_ONLY,
                        id_s, id_e, TMT_AN_NONE, TMT_AN_NONE, id_s, id_e, 0U);
            c->has_esm = true;
            c->has_top_import = true;
            c->prev_tok = PREV_STMT_START;
            return;
          }
          c->has_cjs = true;
          c->has_explicit_cjs = true;
          if (c->root_scope) an_scope_bind_raw(c, c->root_scope, id_s, id_e, AN_BIND_LEX, AN_SH_IDENT);
          /* Repurpose the reserved header record as TMT_AN_REC_REQUIRE */
          uint32_t *slot = c->buf->data + ((size_t)rec_idx * TMT_AN_RECORD_WORDS);
          slot[0] = (TMT_AN_REC_REQUIRE & 0xFFU) | (req_flags << 8);
          slot[1] = stmt_start;
          slot[2] = c->pos;
          slot[3] = spec_s;
          slot[4] = spec_e;
          slot[5] = id_s;
          slot[6] = id_e;
          slot[7] = 0;
          if (exported) {
            an_push_rec(c->buf, TMT_AN_REC_EXPORT, 0, stmt_start, c->pos,
                        id_s, id_e, id_s, id_e, TMT_AN_DECL_NONE);
          }
          c->prev_tok = PREV_STMT_START;
          return;
        }
      }
      /* A namespace alias has no module specifier. Keep its public binding. */
      c->buf->count = rec_idx;
      if (exported) {
        uint32_t rhs = c->pos;
        if (an_scan_ident(c, NULL, NULL)) {
          for (;;) {
            uint32_t end = c->pos;
            an_skip_ws_and_comments(c);
            if (c->pos >= c->len || c->src[c->pos] != '.') { c->pos = end; break; }
            c->pos++;
            an_skip_ws_and_comments(c);
            if (!an_scan_ident(c, NULL, NULL)) break;
          }
          an_consume_semi(c);
          an_push_rec(c->buf, TMT_AN_REC_EXPORT, imp_flags & TMT_AN_FLAG_TYPE_ONLY,
                      stmt_start, c->pos, id_s, id_e, id_s, id_e, TMT_AN_DECL_NONE);
        }
        c->pos = rhs; /* Scan the RHS normally for references. */
      }
      c->prev_tok = PREV_OTHER;
      return;
    }

    /* Normal default import binding */
    an_push_rec(c->buf, TMT_AN_REC_IMPORT_BINDING,
                TMT_AN_FLAG_DEFAULT | (imp_flags & TMT_AN_FLAG_TYPE_ONLY),
                id_s, id_e, TMT_AN_NONE, TMT_AN_NONE, id_s, id_e, 0);
    bindings++;

    if (c->pos < c->len && c->src[c->pos] == ',') {
      c->pos++;
      an_skip_ws_and_comments(c);
    }
  }

  /* Namespace binding `* as ns` */
  if (c->pos < c->len && c->src[c->pos] == '*') {
    uint32_t ns_start = c->pos;
    c->pos++;
    an_skip_ws_and_comments(c);
    if (an_match_kw(c, c->pos, "as", 2U)) {
      c->pos += 2U;
      an_skip_ws_and_comments(c);
      uint32_t local_s = 0, local_e = 0;
      if (an_scan_ident(c, &local_s, &local_e)) {
        an_push_rec(c->buf, TMT_AN_REC_IMPORT_BINDING,
                    TMT_AN_FLAG_NAMESPACE | (imp_flags & TMT_AN_FLAG_TYPE_ONLY),
                    ns_start, local_e, TMT_AN_NONE, TMT_AN_NONE, local_s, local_e, 0);
        bindings++;
      }
    }
    an_skip_ws_and_comments(c);
  }

  /* Named bindings `{ a, b as c, type d, 'str' as e }` */
  if (c->pos < c->len && c->src[c->pos] == '{') {
    c->pos++;
    while (c->pos < c->len) {
      an_skip_ws_and_comments(c);
      if (c->pos >= c->len) break;
      if (c->src[c->pos] == '}') {
        c->pos++;
        break;
      }
      uint32_t b_start = c->pos;
      uint32_t b_flags = TMT_AN_FLAG_NAMED | (imp_flags & TMT_AN_FLAG_TYPE_ONLY);
      /* Check inline `type` modifier */
      if (an_match_kw(c, c->pos, "type", 4U)) {
        uint32_t save = c->pos;
        c->pos += 4U;
        an_skip_ws_and_comments(c);
        if (c->pos < c->len && c->src[c->pos] != ',' && c->src[c->pos] != '}' &&
            !an_match_kw(c, c->pos, "as", 2U)) {
          b_flags |= TMT_AN_FLAG_TYPE_ONLY;
        } else {
          c->pos = save;
        }
      }
      uint32_t imp_s = 0, imp_e = 0;
      bool is_str = false;
      if (!an_scan_module_export_name(c, &imp_s, &imp_e, &is_str)) {
        /* Unexpected token: advance safely to avoid infinite loop */
        c->pos++;
        continue;
      }
      if (is_str) b_flags |= TMT_AN_FLAG_STRING_NAME;
      uint32_t loc_s = imp_s, loc_e = imp_e;
      an_skip_ws_and_comments(c);
      if (an_match_kw(c, c->pos, "as", 2U)) {
        c->pos += 2U;
        an_skip_ws_and_comments(c);
        an_scan_ident(c, &loc_s, &loc_e);
      }
      an_push_rec(c->buf, TMT_AN_REC_IMPORT_BINDING, b_flags,
                  b_start, c->pos, imp_s, imp_e, loc_s, loc_e, 0);
      bindings++;
      an_skip_ws_and_comments(c);
      if (c->pos < c->len && c->src[c->pos] == ',') c->pos++;
    }
    an_skip_ws_and_comments(c);
  }

  /* Expect `from 'specifier'` */
  if (!an_match_kw(c, c->pos, "from", 4U)) {
    /* Not a valid import statement — roll back */
    c->buf->count = rec_idx;
    c->prev_tok = PREV_OTHER;
    return;
  }
  c->pos += 4U;
  an_skip_ws_and_comments(c);
  uint32_t spec_s = 0, spec_e = 0;
  if (!an_scan_string(c, &spec_s, &spec_e)) {
    c->buf->count = rec_idx;
    c->prev_tok = PREV_OTHER;
    return;
  }
  uint32_t attr_s = TMT_AN_NONE, attr_e = TMT_AN_NONE;
  if (an_try_parse_attributes(c, &attr_s, &attr_e)) {
    imp_flags |= TMT_AN_FLAG_HAS_ATTRS;
  }
  an_consume_semi(c);

  /* Finalize header record */
  uint32_t *slot = c->buf->data + ((size_t)rec_idx * TMT_AN_RECORD_WORDS);
  slot[0] = (TMT_AN_REC_IMPORT & 0xFFU) | (imp_flags << 8);
  slot[1] = stmt_start;
  slot[2] = c->pos;
  slot[3] = spec_s;
  slot[4] = spec_e;
  slot[5] = attr_s;
  slot[6] = attr_e;
  slot[7] = bindings;

  if (c->root_scope && !(imp_flags & TMT_AN_FLAG_TYPE_ONLY)) {
    for (uint32_t bi = 0; bi < bindings; bi++) {
      uint32_t *bslot = c->buf->data + ((size_t)(rec_idx + 1U + bi) * TMT_AN_RECORD_WORDS);
      uint32_t bf = bslot[0] >> 8;
      if (!(bf & TMT_AN_FLAG_TYPE_ONLY) && bslot[5] != TMT_AN_NONE && bslot[6] > bslot[5]) {
        uint8_t imp_shape = (bf & TMT_AN_FLAG_NAMESPACE) ? AN_SH_PLAIN_OBJ : AN_SH_IDENT;
        an_scope_bind_raw(c, c->root_scope, bslot[5], bslot[6], AN_BIND_LEX, imp_shape);
      }
    }
  }

  c->has_esm = true;
  c->has_top_import = true;
  c->prev_tok = PREV_STMT_START;
}

/* -------------------------------------------------------------------------
 * Parse destructuring binding patterns for `export const/let/var`
 *
 * Only the names are read here. A pattern also holds expressions that run when the declaration
 * does (computed keys, default values); the caller rewinds to the start of the pattern and lets
 * the main loop scan it like the pattern of a declaration that is not exported.
 * ------------------------------------------------------------------------- */

static uint8_t an_classify_ident(_array const uint8_t *s, uint32_t len)
  _requires(s._length >= len)
  _ensures(return == PREV_EXPR_END || return == PREV_CTRL_KW || return == PREV_KEYWORD_DIV || return == PREV_DECL_KW)
  _ensures((len < 2U || len > 10U || len == 9U) ==> return == PREV_EXPR_END);
/* Kinds of delimiters whose closing token changes how the next slash is read. */
enum { AN_GROUP, AN_CONTROL_HEAD, AN_FUNCTION_PARAMS, AN_BLOCK, AN_OBJECT, AN_CLASS_BODY, AN_CONDITIONAL };

typedef struct {
  uint32_t local[32];
  uint32_t *extra;
  size_t capacity;
} an_groups_t;

static void an_set_group(an_ctx_t *c, an_groups_t *g, uint32_t depth, uint32_t kind) {
  if (depth < 32U) {
    g->local[depth] = kind;
    return;
  }
  size_t i = depth - 32U;
  if (i >= g->capacity) {
    if (kind == AN_GROUP) return; /* zero is the ordinary, untracked kind */
    size_t cap = i < SIZE_MAX / 2U ? (i + 1U) * 2U : i + 1U;
    if (cap > SIZE_MAX / sizeof(*g->extra)) { c->buf->oom = true; return; }
    uint32_t *extra = (uint32_t *)realloc(g->extra, cap * sizeof(*extra));
    if (!extra) { c->buf->oom = true; return; }
    for (size_t j = g->capacity; j < cap; j++) extra[j] = AN_GROUP;
    g->extra = extra;
    g->capacity = cap;
  }
  g->extra[i] = kind;
}

static uint32_t an_group_at(const an_groups_t *g, uint32_t depth) {
  if (depth < 32U) return g->local[depth];
  size_t i = depth - 32U;
  return i < g->capacity ? g->extra[i] : AN_GROUP;
}

static bool an_head_in_expression(const an_ctx_t *c, uint32_t keyword, uint32_t prev_end, bool expression_prefix);

/* Remember the opening delimiter of an expression head. For an extends clause, the base is
 * itself an expression: wait for its operand to finish at the original delimiter depth. */
typedef struct {
  uint32_t open;
  uint8_t kind;
  an_groups_t heritage;
} an_pending_head_t;

static bool an_class_body_here(an_ctx_t *c, an_pending_head_t *head, uint32_t depth, bool after_base) {
  if (head->kind == AN_CLASS_BODY && c->pos == head->open) return true;
  uint32_t pending = an_group_at(&head->heritage, depth);
  if (!after_base || !pending) return false;
  an_set_group(c, &head->heritage, depth, pending - 1U);
  return true;
}

static void an_note_head(an_ctx_t *c, uint32_t word, uint32_t prev_end, bool expression_prefix, uint32_t depth, an_pending_head_t *head) {
  uint32_t end = c->pos;
  uint32_t len = end - word;
  uint8_t kind = AN_FUNCTION_PARAMS;
  if (len == 3U && memcmp(c->src + word, "for", 3U) == 0) {
    kind = AN_CONTROL_HEAD;
    an_skip_ws_and_comments(c);
    if (an_match_kw(c, c->pos, "await", 5U)) {
      c->pos += 5U;
      an_skip_ws_and_comments(c);
    }
  } else {
    bool async = len == 5U && memcmp(c->src + word, "async", 5U) == 0;
    bool class_head = len == 5U && memcmp(c->src + word, "class", 5U) == 0;
    if (!class_head && !async && !(len == 8U && memcmp(c->src + word, "function", 8U) == 0)) return;
    if (!an_head_in_expression(c, word, prev_end, expression_prefix)) return;
    an_skip_ws_and_comments(c);
    if (async) {
      if (an_span_has_line_break(c->src, end, c->pos) || !an_match_kw(c, c->pos, "function", 8U)) {
        c->pos = end;
        return;
      }
      c->pos += 8U;
      an_skip_ws_and_comments(c);
    }
    if (class_head) kind = AN_CLASS_BODY;
    else if (c->pos < c->len && c->src[c->pos] == '*') {
      c->pos++;
      an_skip_ws_and_comments(c);
    }
    if (!(class_head && an_match_kw(c, c->pos, "extends", 7U)) && an_scan_ident(c, NULL, NULL)) an_skip_ws_and_comments(c);
    if (class_head && an_match_kw(c, c->pos, "extends", 7U)) {
      an_set_group(c, &head->heritage, depth, an_group_at(&head->heritage, depth) + 1U);
    }
  }
  if (c->pos < c->len && c->src[c->pos] == (kind == AN_CLASS_BODY ? '{' : '(')) {
    head->open = c->pos;
    head->kind = kind;
  }
  c->pos = end;
}

/* Skips an expression inside a binding pattern (a computed key or a default value) up to stop1,
 * stop2 or `;` outside every bracket. It only finds where the expression ends, so that the names
 * of the pattern can be read: the main loop scans the same text afterwards for effects, dynamic
 * imports and `require`. */
static void an_skip_pattern_expr(an_ctx_t *c, uint8_t stop1, uint8_t stop2, uint32_t nesting) {
  uint32_t depth = 0, frames = 0;
  bool expression_prefix = false;
  bool operand = false;   /* the last token ended an operand: a `/` divides, a `<` may open type arguments */
  bool after_dot = false; /* the next name is a property name */
  an_groups_t groups = {0};
  an_pending_head_t head = { .open = TMT_AN_NONE };
  uint8_t prev_kind = AN_GROUP;
  bool stmt_boundary = false;
  while (c->pos < c->len && !c->buf->oom) {
    uint32_t prev_end = c->pos;
    an_skip_ws_and_comments(c);
    if (c->pos == c->len) break;
    uint8_t b = c->src[c->pos];
    if (depth == 0 && (b == stop1 || b == stop2 || b == ';')) break;
    uint8_t prior = prev_kind;
    prev_kind = AN_GROUP;
    bool follows_prefix = expression_prefix;
    expression_prefix = false;
    bool was_after_dot = after_dot;
    bool was_boundary = stmt_boundary;
    after_dot = false;
    stmt_boundary = false;
    if (b == '{') {
      /* After an operand a `{` follows `)`: a function body or a control statement's block. With
       * no operand before it, it is an object literal unless it stands where a statement starts. */
      bool fn_expr_body = prior == AN_FUNCTION_PARAMS || an_class_body_here(c, &head, depth, operand);
      bool block = was_boundary || (operand && !fn_expr_body);
      an_set_group(c, &groups, frames++, block ? AN_BLOCK : (fn_expr_body ? AN_GROUP : AN_OBJECT));
      depth++;
      c->pos++;
      operand = false;
      stmt_boundary = block || fn_expr_body; /* a statement starts inside: `{ {} /re/ }` */
    } else if (b == '(' || b == '[') {
      uint8_t kind = b == '(' && c->pos == head.open ? head.kind :
                     b == '(' && prior == AN_CONTROL_HEAD ? AN_CONTROL_HEAD : AN_GROUP;
      an_set_group(c, &groups, frames++, kind);
      depth++;
      c->pos++;
      operand = false;
    } else if (b == ')' || b == ']' || b == '}') {
      if (depth == 0) break;
      depth--;
      c->pos++;
      operand = true;
      while (frames && an_group_at(&groups, frames - 1U) == AN_CONDITIONAL) frames--;
      uint8_t closed = frames ? an_group_at(&groups, --frames) : AN_GROUP;
      if (b == '}' && closed == AN_BLOCK) {
        operand = false; /* a block ends a statement: a `/` after it starts a regular expression */
        stmt_boundary = true;
      } else if (b == ')' && closed == AN_CONTROL_HEAD) {
        operand = false; /* `if (x) /re/.test(y)`, `if (x) { ... }` */
        stmt_boundary = true;
      } else if (b == ')' && closed == AN_FUNCTION_PARAMS) {
        prev_kind = AN_FUNCTION_PARAMS;
      }
    } else if (b == ':') {
      uint8_t kind = frames ? an_group_at(&groups, frames - 1U) : AN_GROUP;
      expression_prefix = kind == AN_OBJECT || kind == AN_CONDITIONAL;
      if (kind == AN_CONDITIONAL) frames--;
      c->pos++;
      operand = false;
    } else if (b == ';') {
      c->pos++;
      operand = false;
      stmt_boundary = true;
    } else if (b == '=' && c->pos + 1U < c->len && c->src[c->pos + 1U] == '>') {
      c->pos += 2U;
      operand = false;
      stmt_boundary = true; /* `=> {` opens a body */
    } else if (b == '\'' || b == '"') {
      if (!an_scan_string(c, NULL, NULL)) break;
      operand = true;
    } else if (b == '`') {
      uint32_t saved_tmpl = c->tmpl_depth, saved_brace = c->brace_depth;
      c->pos++;
      while (an_scan_template_chunk(c, NULL)) {
        /* after `${` */
        if (nesting >= 32U) break;
        an_skip_pattern_expr(c, '}', '}', nesting + 1U);
        if (c->pos >= c->len || c->src[c->pos] != '}') break;
        c->pos++;
      }
      c->tmpl_depth = saved_tmpl;
      c->brace_depth = saved_brace;
      operand = true;
    } else if (b == '/') {
      if (operand) {
        c->pos++;
        expression_prefix = true;
        operand = false;
      } else {
        an_skip_regex(c);
        operand = true;
      }
    } else if (b == '<') {
      bool member = false, has_import = false, has_comma = false, js_unsafe = false, ends_line = false;
      uint32_t type_end = an_match_type_angle(c, c->pos, operand, &member, &has_import, &has_comma, &js_unsafe);
      if (type_end != 0 && operand) {
        /* As in the main loop: after an operand the span is types only if a comma inside it could
         * not separate two pattern elements, or if what follows cannot tell the readings apart. */
        bool comma_in_element = has_comma && depth == 0;
        if (!comma_in_element && !an_empty_parens_follow(c, type_end) &&
            (has_import || js_unsafe || !an_can_follow_type_args(c, type_end, false, &ends_line) || ends_line)) {
          type_end = 0;
        }
      }
      if (type_end != 0) {
        c->pos = type_end;
      } else {
        c->pos++;
        operand = false;
      }
    } else if ((b == '+' || b == '-') && c->pos + 1U < c->len && c->src[c->pos + 1U] == b) {
      c->pos += 2U; /* postfix keeps the operand, prefix has none yet */
    } else if (b == '.' || (b == '?' && c->pos + 1U < c->len && c->src[c->pos + 1U] == '.' &&
                            !(c->pos + 2U < c->len && c->src[c->pos + 2U] >= '0' && c->src[c->pos + 2U] <= '9'))) {
      c->pos += (b == '.') ? 1U : 2U;
      after_dot = !(c->pos < c->len && c->src[c->pos] >= '0' && c->src[c->pos] <= '9');
      operand = false;
    } else if (b == '?' && !(c->pos + 1U < c->len && c->src[c->pos + 1U] == '?') &&
               !(c->pos > 0 && c->src[c->pos - 1U] == '?')) {
      an_set_group(c, &groups, frames++, AN_CONDITIONAL);
      c->pos++;
      operand = false;
    } else if (b >= '0' && b <= '9') {
      while (c->pos < c->len && (an_is_id_cont_at(c->src, c->pos, c->len) || c->src[c->pos] == '.')) c->pos++;
      operand = true;
    } else if (an_at_id_start(c->src, c->pos, c->len)) {
      uint32_t is = 0, ie = 0;
      if (!an_scan_ident(c, &is, &ie)) {
        c->pos++;
        operand = false;
      } else {
        uint8_t token = an_classify_ident(c->src + is, ie - is);
        operand = was_after_dot || token == PREV_EXPR_END;
        if (!was_after_dot && token == PREV_CTRL_KW) prev_kind = AN_CONTROL_HEAD;
        if (!was_after_dot) an_note_head(c, is, prev_end, follows_prefix, depth, &head);
        uint32_t il = ie - is;
        if (!was_after_dot && ((il == 4U && (memcmp(c->src + is, "else", 4U) == 0)) ||
                               (il == 2U && memcmp(c->src + is, "do", 2U) == 0) ||
                               (il == 3U && memcmp(c->src + is, "try", 3U) == 0) ||
                               (il == 7U && memcmp(c->src + is, "finally", 7U) == 0))) {
          stmt_boundary = true;
        }
      }
    } else {
      if (b >= 0x80U) c->non_ascii = true;
      c->pos++;
      operand = false;
    }
  }
  free(head.heritage.extra);
  free(groups.extra);
}

static void an_parse_binding_pattern(an_ctx_t *c, uint32_t stmt_start, uint32_t decl_kind,
                                     uint32_t flags, uint32_t depth) {
  if (depth > 16U || c->buf->oom) return;
  an_skip_ws_and_comments(c);
  if (c->pos >= c->len) return;

  uint8_t b = c->src[c->pos];
  if (b == '{') {
    c->pos++;
    while (c->pos < c->len && !c->buf->oom) {
      an_skip_ws_and_comments(c);
      if (c->pos >= c->len) break;
      if (c->src[c->pos] == '}') { c->pos++; break; }
      uint32_t iter_start = c->pos;
      /* Rest property `...rest` */
      if (c->pos + 2U < c->len && c->src[c->pos] == '.' && c->src[c->pos + 1U] == '.' && c->src[c->pos + 2U] == '.') {
        c->pos += 3U;
        an_skip_ws_and_comments(c);
        uint32_t s = 0, e = 0;
        if (an_scan_ident(c, &s, &e)) {
          an_push_rec(c->buf, TMT_AN_REC_EXPORT, flags, stmt_start, e, s, e, s, e, decl_kind);
        }
        an_skip_ws_and_comments(c);
        if (c->pos < c->len && c->src[c->pos] == ',') c->pos++;
        continue;
      }
      /* Computed key `[expr]: pattern` */
      if (c->src[c->pos] == '[') {
        c->pos++;
        an_skip_pattern_expr(c, ']', ']', 0);
        if (c->pos < c->len && c->src[c->pos] == ']') c->pos++;
        an_skip_ws_and_comments(c);
        if (c->pos < c->len && c->src[c->pos] == ':') {
          c->pos++;
          an_parse_binding_pattern(c, stmt_start, decl_kind, flags, depth + 1U);
        }
      } else {
        uint32_t ks = 0, ke = 0;
        bool is_str = false;
        if (!an_scan_module_export_name(c, &ks, &ke, &is_str)) {
          c->pos++;
          continue;
        }
        an_skip_ws_and_comments(c);
        if (c->pos < c->len && c->src[c->pos] == ':') {
          c->pos++;
          an_parse_binding_pattern(c, stmt_start, decl_kind, flags, depth + 1U);
        } else if (!is_str) {
          an_push_rec(c->buf, TMT_AN_REC_EXPORT, flags, stmt_start, ke, ks, ke, ks, ke, decl_kind);
        }
      }
      an_skip_ws_and_comments(c);
      if (c->pos < c->len && c->src[c->pos] == '=') {
        c->pos++;
        an_skip_pattern_expr(c, ',', '}', 0);
      }
      if (c->pos < c->len && c->src[c->pos] == ',') c->pos++;
      /* Guarantee monotonic forward progress even at max recursion depth or malformed syntax. */
      if (c->pos == iter_start) c->pos++;
    }
  } else if (b == '[') {
    c->pos++;
    while (c->pos < c->len && !c->buf->oom) {
      an_skip_ws_and_comments(c);
      if (c->pos >= c->len) break;
      if (c->src[c->pos] == ']') { c->pos++; break; }
      if (c->src[c->pos] == ',') { c->pos++; continue; }
      uint32_t iter_start = c->pos;
      if (c->pos + 2U < c->len && c->src[c->pos] == '.' && c->src[c->pos + 1U] == '.' && c->src[c->pos + 2U] == '.') {
        c->pos += 3U;
      }
      an_parse_binding_pattern(c, stmt_start, decl_kind, flags, depth + 1U);
      an_skip_ws_and_comments(c);
      if (c->pos < c->len && c->src[c->pos] == '=') {
        c->pos++;
        an_skip_pattern_expr(c, ',', ']', 0);
      }
      if (c->pos < c->len && c->src[c->pos] == ',') c->pos++;
      if (c->pos == iter_start) c->pos++;
    }
  } else {
    uint32_t s = 0, e = 0;
    if (an_scan_ident(c, &s, &e)) {
      an_push_rec(c->buf, TMT_AN_REC_EXPORT, flags, stmt_start, e, s, e, s, e, decl_kind);
    }
  }
}

/* -------------------------------------------------------------------------
 * Parse `export` statements (declarations, named, default, re-exports, TS)
 * ------------------------------------------------------------------------- */

static void an_parse_static_export(an_ctx_t *c, uint32_t stmt_start) {
  an_skip_ws_and_comments(c);
  if (c->pos >= c->len) return;

  c->has_esm = true;
  uint32_t exp_flags = 0;

  /* TS `export = expr` */
  if (c->src[c->pos] == '=') {
    c->pos++;
    c->has_cjs = true;
    c->has_explicit_cjs = true;
    c->has_non_facade = true;
    an_push_rec(c->buf, TMT_AN_REC_EXPORT, TMT_AN_FLAG_DEFAULT,
                stmt_start, c->pos, TMT_AN_NONE, TMT_AN_NONE, TMT_AN_NONE, TMT_AN_NONE,
                TMT_AN_DECL_EXPORT_ASSIGN);
    /* The assigned expression is evaluated when the module loads, like a default export. */
    an_end_init(c);
    c->in_default_expr = true;
    c->init_phase = AN_INIT_VALUE;
    an_begin_eval_span(c, AN_SPAN_DEFAULT_EXPR, c->pos, 0);
    c->prev_tok = PREV_OTHER;
    return;
  }

  /* `export type ...` */
  if (an_match_kw(c, c->pos, "type", 4U)) {
    uint32_t save = c->pos;
    c->pos += 4U;
    an_skip_ws_and_comments(c);
    if (c->pos < c->len && (c->src[c->pos] == '{' || c->src[c->pos] == '*')) {
      exp_flags |= TMT_AN_FLAG_TYPE_ONLY;
    } else if (c->pos < c->len && an_at_id_start(c->src, c->pos, c->len)) {
      /* `export type Foo = ...` */
      uint32_t name_s = 0, name_e = 0;
      an_scan_ident(c, &name_s, &name_e);
      an_push_rec(c->buf, TMT_AN_REC_EXPORT, TMT_AN_FLAG_TYPE_ONLY,
                  stmt_start, name_e, name_s, name_e, name_s, name_e, TMT_AN_DECL_TYPE);
      c->in_type_stmt = true;
      c->prev_tok = PREV_EXPR_END;
      return;
    } else {
      c->pos = save;
    }
  }

  /* `export * [as ns] from 'mod'` */
  if (c->src[c->pos] == '*') {
    c->pos++;
    an_skip_ws_and_comments(c);
    uint32_t re_flags = exp_flags | TMT_AN_FLAG_STAR;
    uint32_t ns_s = TMT_AN_NONE, ns_e = TMT_AN_NONE;
    bool has_ns = false;
    bool ns_is_str = false;
    if (an_match_kw(c, c->pos, "as", 2U)) {
      c->pos += 2U;
      an_skip_ws_and_comments(c);
      if (an_scan_module_export_name(c, &ns_s, &ns_e, &ns_is_str)) {
        has_ns = true;
        re_flags |= TMT_AN_FLAG_NAMESPACE;
      }
      an_skip_ws_and_comments(c);
    }
    if (an_match_kw(c, c->pos, "from", 4U)) {
      c->pos += 4U;
      an_skip_ws_and_comments(c);
      uint32_t spec_s = 0, spec_e = 0;
      if (an_scan_string(c, &spec_s, &spec_e)) {
        uint32_t attr_s = TMT_AN_NONE, attr_e = TMT_AN_NONE;
        if (an_try_parse_attributes(c, &attr_s, &attr_e)) {
          re_flags |= TMT_AN_FLAG_HAS_ATTRS;
        }
        an_consume_semi(c);
        an_push_rec(c->buf, TMT_AN_REC_REEXPORT, re_flags,
                    stmt_start, c->pos, spec_s, spec_e, attr_s, attr_e, has_ns ? 1U : 0U);
        if (has_ns) {
          uint32_t bf = TMT_AN_FLAG_NAMESPACE | (exp_flags & TMT_AN_FLAG_TYPE_ONLY) |
                        (ns_is_str ? TMT_AN_FLAG_STRING_NAME : 0U);
          an_push_rec(c->buf, TMT_AN_REC_REEXPORT_BINDING, bf,
                      ns_s, ns_e, TMT_AN_NONE, TMT_AN_NONE, ns_s, ns_e, 0);
        }
        c->prev_tok = PREV_STMT_START;
        return;
      }
    }
    c->prev_tok = PREV_OTHER;
    return;
  }

  /* `export { a, b as c, type d } [from 'mod']` */
  if (c->src[c->pos] == '{') {
    uint32_t rec_idx = an_push_rec(c->buf, TMT_AN_REC_REEXPORT, exp_flags,
                                   stmt_start, stmt_start, TMT_AN_NONE, TMT_AN_NONE,
                                   TMT_AN_NONE, TMT_AN_NONE, 0);
    if (rec_idx == TMT_AN_NONE) return;
    c->pos++;
    uint32_t bindings = 0;
    while (c->pos < c->len) {
      an_skip_ws_and_comments(c);
      if (c->pos >= c->len) break;
      if (c->src[c->pos] == '}') { c->pos++; break; }
      uint32_t b_start = c->pos;
      uint32_t b_flags = TMT_AN_FLAG_NAMED | (exp_flags & TMT_AN_FLAG_TYPE_ONLY);
      if (an_match_kw(c, c->pos, "type", 4U)) {
        uint32_t save = c->pos;
        c->pos += 4U;
        an_skip_ws_and_comments(c);
        if (c->pos < c->len && c->src[c->pos] != ',' && c->src[c->pos] != '}' &&
            !an_match_kw(c, c->pos, "as", 2U)) {
          b_flags |= TMT_AN_FLAG_TYPE_ONLY;
        } else {
          c->pos = save;
        }
      }
      uint32_t loc_s = 0, loc_e = 0;
      bool is_str1 = false;
      if (!an_scan_module_export_name(c, &loc_s, &loc_e, &is_str1)) {
        c->pos++;
        continue;
      }
      uint32_t exp_s = loc_s, exp_e = loc_e;
      bool is_str2 = is_str1;
      an_skip_ws_and_comments(c);
      if (an_match_kw(c, c->pos, "as", 2U)) {
        c->pos += 2U;
        an_skip_ws_and_comments(c);
        an_scan_module_export_name(c, &exp_s, &exp_e, &is_str2);
      }
      if (is_str2) b_flags |= TMT_AN_FLAG_STRING_NAME;
      if (an_push_rec(c->buf, TMT_AN_REC_REEXPORT_BINDING, b_flags,
                      b_start, c->pos, loc_s, loc_e, exp_s, exp_e, 0) == TMT_AN_NONE) {
        return;
      }
      bindings++;
      an_skip_ws_and_comments(c);
      if (c->pos < c->len && c->src[c->pos] == ',') c->pos++;
    }
    if (c->buf->oom) return;
    uint32_t after_brace = c->pos;
    an_skip_ws_and_comments(c);

    /* Re-export `from 'mod'`? */
    if (an_match_kw(c, c->pos, "from", 4U)) {
      c->pos += 4U;
      an_skip_ws_and_comments(c);
      uint32_t spec_s = 0, spec_e = 0;
      if (an_scan_string(c, &spec_s, &spec_e)) {
        uint32_t attr_s = TMT_AN_NONE, attr_e = TMT_AN_NONE;
        if (an_try_parse_attributes(c, &attr_s, &attr_e)) {
          exp_flags |= TMT_AN_FLAG_HAS_ATTRS;
        }
        an_consume_semi(c);
        uint32_t *slot = c->buf->data + ((size_t)rec_idx * TMT_AN_RECORD_WORDS);
        slot[0] = (TMT_AN_REC_REEXPORT & 0xFFU) | (exp_flags << 8);
        slot[1] = stmt_start;
        slot[2] = c->pos;
        slot[3] = spec_s;
        slot[4] = spec_e;
        slot[5] = attr_s;
        slot[6] = attr_e;
        slot[7] = bindings;
        c->prev_tok = PREV_STMT_START;
        return;
      }
    }

    /* Local named exports `export { a, b as c }` — convert bindings in-place to TMT_AN_REC_EXPORT */
    c->pos = after_brace;
    an_consume_semi(c);
    if (!(exp_flags & TMT_AN_FLAG_TYPE_ONLY) && bindings > 0) {
      /* If every binding is `type`, still facade-compatible; otherwise check */
      bool any_val = false;
      for (uint32_t i = 0; i < bindings; i++) {
        uint32_t *src_slot = c->buf->data + ((size_t)(rec_idx + 1U + i) * TMT_AN_RECORD_WORDS);
        uint32_t bf = src_slot[0] >> 8;
        if (!(bf & TMT_AN_FLAG_TYPE_ONLY)) any_val = true;
      }
      if (any_val && !c->has_top_import) {
        c->has_non_facade = true;
      }
    }
    /* Shift binding records down over the unused REEXPORT header slot. */
    for (uint32_t i = 0; i < bindings; i++) {
      uint32_t *src_slot = c->buf->data + ((size_t)(rec_idx + 1U + i) * TMT_AN_RECORD_WORDS);
      uint32_t *dst_slot = c->buf->data + ((size_t)(rec_idx + i) * TMT_AN_RECORD_WORDS);
      uint32_t bf = src_slot[0] >> 8;
      uint32_t loc_s = src_slot[3], loc_e = src_slot[4];
      uint32_t exp_s = src_slot[5], exp_e = src_slot[6];
      dst_slot[0] = (TMT_AN_REC_EXPORT & 0xFFU) | (bf << 8);
      dst_slot[1] = stmt_start;
      dst_slot[2] = c->pos;
      dst_slot[3] = exp_s;
      dst_slot[4] = exp_e;
      dst_slot[5] = loc_s;
      dst_slot[6] = loc_e;
      dst_slot[7] = TMT_AN_DECL_NAMED;
    }
    c->buf->count = rec_idx + bindings;
    c->prev_tok = PREV_STMT_START;
    return;
  }

  /* `export default ...` */
  if (an_match_kw(c, c->pos, "default", 7U)) {
    c->pos += 7U;
    an_skip_ws_and_comments(c);
    c->has_non_facade = true;
    uint32_t local_s = TMT_AN_NONE, local_e = TMT_AN_NONE;
    uint32_t save = c->pos;
    if (an_match_kw(c, c->pos, "async", 5U)) {
      c->pos += 5U;
      an_skip_ws_and_comments(c);
    }
    if (an_match_kw(c, c->pos, "abstract", 8U)) {
      c->pos += 8U;
      an_skip_ws_and_comments(c);
    }
    if (an_match_kw(c, c->pos, "function", 8U)) {
      c->pos += 8U;
      an_skip_ws_and_comments(c);
      if (c->pos < c->len && c->src[c->pos] == '*') { c->pos++; an_skip_ws_and_comments(c); }
      if (an_scan_ident(c, &local_s, &local_e) && c->root_scope) {
        an_scope_bind_raw(c, c->root_scope, local_s, local_e, AN_BIND_FN, AN_SH_FN);
      }
    } else if (an_match_kw(c, c->pos, "class", 5U)) {
      uint32_t cls_start = save;
      c->pos += 5U;
      an_skip_ws_and_comments(c);
      if (!an_match_kw(c, c->pos, "extends", 7U)) {
        if (an_scan_ident(c, &local_s, &local_e) && c->root_scope) {
          an_scope_bind_raw(c, c->root_scope, local_s, local_e, AN_BIND_LEX, AN_SH_CLASS);
        }
      }
      c->top_class_start = cls_start;
      c->in_class_decl = true;
      c->class_decl_brace_depth = c->brace_depth;
      c->class_decl_paren_depth = c->paren_depth;
      c->class_decl_bracket_depth = c->bracket_depth;
      c->nested_class_in_extends = 0;
    } else if (c->pos == save && an_match_kw(c, c->pos, "interface", 9U)) {
      /* TypeScript `export default interface Name { ... }`. `interface` is reserved in module code,
       * so this is never an expression. */
      c->in_type_stmt = true;
    } else {
      c->pos = save;
      /* `export default <expression>` evaluates the expression when the module loads. It is scanned
       * as an initializer value in a state of its own, which never registers a declarator name. */
      an_end_init(c);
      c->in_default_expr = true;
      c->init_phase = AN_INIT_VALUE;
      an_begin_eval_span(c, AN_SPAN_DEFAULT_EXPR, c->pos, 0);
    }
    an_push_rec(c->buf, TMT_AN_REC_EXPORT, TMT_AN_FLAG_DEFAULT,
                stmt_start, c->pos, TMT_AN_NONE, TMT_AN_NONE, local_s, local_e, TMT_AN_DECL_DEFAULT);
    c->prev_tok = PREV_KEYWORD_DIV;
    return;
  }

  /* `export as namespace Foo` */
  if (an_match_kw(c, c->pos, "as", 2U)) {
    uint32_t save = c->pos;
    c->pos += 2U;
    an_skip_ws_and_comments(c);
    if (an_match_kw(c, c->pos, "namespace", 9U)) {
      c->pos += 9U;
      an_skip_ws_and_comments(c);
      uint32_t ns_s = 0, ns_e = 0;
      if (an_scan_ident(c, &ns_s, &ns_e)) {
        an_consume_semi(c);
        an_push_rec(c->buf, TMT_AN_REC_EXPORT, TMT_AN_FLAG_TYPE_ONLY,
                    stmt_start, c->pos, ns_s, ns_e, ns_s, ns_e, TMT_AN_DECL_AS_NAMESPACE);
        c->prev_tok = PREV_STMT_START;
        return;
      }
    }
    c->pos = save;
  }

  /* Optional `declare` modifier */
  bool is_declare = false;
  if (an_match_kw(c, c->pos, "declare", 7U)) {
    is_declare = true;
    exp_flags |= TMT_AN_FLAG_TYPE_ONLY;
    c->pos += 7U;
    an_skip_ws_and_comments(c);
  }

  /* `export import x = require('...')` */
  if (an_match_kw(c, c->pos, "import", 6U)) {
    c->pos += 6U;
    an_parse_static_import(c, stmt_start, true);
    return;
  }

  /* `export interface Foo` */
  if (an_match_kw(c, c->pos, "interface", 9U)) {
    c->pos += 9U;
    an_skip_ws_and_comments(c);
    uint32_t ns = 0, ne = 0;
    if (an_scan_ident(c, &ns, &ne)) {
      an_push_rec(c->buf, TMT_AN_REC_EXPORT, TMT_AN_FLAG_TYPE_ONLY,
                  stmt_start, ne, ns, ne, ns, ne, TMT_AN_DECL_INTERFACE);
    }
    c->prev_tok = PREV_EXPR_END;
    return;
  }

  /* `export [async] function [*] name` */
  if (an_match_kw(c, c->pos, "async", 5U)) {
    uint32_t save = c->pos;
    c->pos += 5U;
    bool nl = an_skip_ws_check_nl(c);
    if (!nl && an_match_kw(c, c->pos, "function", 8U)) {
      c->pos += 8U;
      an_skip_ws_and_comments(c);
      if (c->pos < c->len && c->src[c->pos] == '*') { c->pos++; an_skip_ws_and_comments(c); }
      uint32_t ns = 0, ne = 0;
      if (an_scan_ident(c, &ns, &ne)) {
        if (!is_declare) {
          c->has_non_facade = true;
          if (c->root_scope) an_scope_bind_raw(c, c->root_scope, ns, ne, AN_BIND_FN, AN_SH_FN);
        }
        an_push_rec(c->buf, TMT_AN_REC_EXPORT, exp_flags,
                    stmt_start, ne, ns, ne, ns, ne, TMT_AN_DECL_FUNCTION);
      }
      c->prev_tok = PREV_EXPR_END;
      return;
    }
    c->pos = save;
  }

  if (an_match_kw(c, c->pos, "function", 8U)) {
    c->pos += 8U;
    an_skip_ws_and_comments(c);
    if (c->pos < c->len && c->src[c->pos] == '*') { c->pos++; an_skip_ws_and_comments(c); }
    uint32_t ns = 0, ne = 0;
    if (an_scan_ident(c, &ns, &ne)) {
      if (!is_declare) {
        c->has_non_facade = true;
        if (c->root_scope) an_scope_bind_raw(c, c->root_scope, ns, ne, AN_BIND_FN, AN_SH_FN);
      }
      an_push_rec(c->buf, TMT_AN_REC_EXPORT, exp_flags,
                  stmt_start, ne, ns, ne, ns, ne, TMT_AN_DECL_FUNCTION);
    }
    c->prev_tok = PREV_EXPR_END;
    return;
  }

  /* `export [abstract] class Name` */
  if (an_match_kw(c, c->pos, "abstract", 8U)) {
    uint32_t save = c->pos;
    c->pos += 8U;
    an_skip_ws_and_comments(c);
    if (an_match_kw(c, c->pos, "class", 5U)) {
      c->pos += 5U;
      an_skip_ws_and_comments(c);
      uint32_t ns = 0, ne = 0;
      if (an_scan_ident(c, &ns, &ne)) {
        if (!is_declare) {
          c->has_non_facade = true;
          if (c->root_scope) an_scope_bind_raw(c, c->root_scope, ns, ne, AN_BIND_LEX, AN_SH_CLASS);
          c->top_class_start = save;
          c->in_class_decl = true;
          c->class_decl_brace_depth = c->brace_depth;
          c->class_decl_paren_depth = c->paren_depth;
          c->class_decl_bracket_depth = c->bracket_depth;
          c->nested_class_in_extends = 0;
        }
        an_push_rec(c->buf, TMT_AN_REC_EXPORT, exp_flags,
                    stmt_start, ne, ns, ne, ns, ne, TMT_AN_DECL_CLASS);
      }
      c->prev_tok = PREV_EXPR_END;
      return;
    }
    c->pos = save;
  }

  if (an_match_kw(c, c->pos, "class", 5U)) {
    uint32_t cls_start = c->pos;
    c->pos += 5U;
    an_skip_ws_and_comments(c);
    uint32_t ns = 0, ne = 0;
    if (an_scan_ident(c, &ns, &ne)) {
      if (!is_declare) {
        c->has_non_facade = true;
        if (c->root_scope) an_scope_bind_raw(c, c->root_scope, ns, ne, AN_BIND_LEX, AN_SH_CLASS);
        c->top_class_start = cls_start;
        c->in_class_decl = true;
        c->class_decl_brace_depth = c->brace_depth;
        c->class_decl_paren_depth = c->paren_depth;
        c->class_decl_bracket_depth = c->bracket_depth;
        c->nested_class_in_extends = 0;
      }
      an_push_rec(c->buf, TMT_AN_REC_EXPORT, exp_flags,
                  stmt_start, ne, ns, ne, ns, ne, TMT_AN_DECL_CLASS);
    }
    c->prev_tok = PREV_EXPR_END;
    return;
  }

  /* `export [const] enum Name` */
  if (an_match_kw(c, c->pos, "const", 5U)) {
    uint32_t save = c->pos;
    c->pos += 5U;
    an_skip_ws_and_comments(c);
    if (an_match_kw(c, c->pos, "enum", 4U)) {
      c->pos += 4U;
      an_skip_ws_and_comments(c);
      uint32_t ns = 0, ne = 0;
      if (an_scan_ident(c, &ns, &ne)) {
        if (!is_declare) {
          c->has_non_facade = true;
          if (c->root_scope) an_scope_bind_raw(c, c->root_scope, ns, ne, AN_BIND_LEX, AN_SH_PLAIN_OBJ);
          an_note_enum_members(c, ns);
        }
        an_push_rec(c->buf, TMT_AN_REC_EXPORT, exp_flags,
                    stmt_start, ne, ns, ne, ns, ne, TMT_AN_DECL_ENUM);
      }
      c->prev_tok = PREV_EXPR_END;
      return;
    }
    c->pos = save;
  }

  if (an_match_kw(c, c->pos, "enum", 4U)) {
    c->pos += 4U;
    an_skip_ws_and_comments(c);
    uint32_t ns = 0, ne = 0;
    if (an_scan_ident(c, &ns, &ne)) {
      if (!is_declare) {
        c->has_non_facade = true;
        if (c->root_scope) an_scope_bind_raw(c, c->root_scope, ns, ne, AN_BIND_LEX, AN_SH_PLAIN_OBJ);
        an_note_enum_members(c, ns);
      }
      an_push_rec(c->buf, TMT_AN_REC_EXPORT, exp_flags,
                  stmt_start, ne, ns, ne, ns, ne, TMT_AN_DECL_ENUM);
    }
    c->prev_tok = PREV_EXPR_END;
    return;
  }

  /* `export namespace/module Name` */
  if (an_match_kw(c, c->pos, "namespace", 9U) || an_match_kw(c, c->pos, "module", 6U)) {
    c->pos += (c->src[c->pos] == 'n') ? 9U : 6U;
    an_skip_ws_and_comments(c);
    uint32_t ns = 0, ne = 0;
    if (an_scan_ident(c, &ns, &ne)) {
      if (!is_declare) {
        c->has_non_facade = true;
        /* A namespace body is code that runs when the module loads. Its statements are not scanned
         * one by one, so it counts as having effects, as a namespace that is not exported does. */
        c->has_side_effect = true;
      }
      an_push_rec(c->buf, TMT_AN_REC_EXPORT, exp_flags,
                  stmt_start, ne, ns, ne, ns, ne, TMT_AN_DECL_NAMESPACE);
    }
    c->prev_tok = PREV_EXPR_END;
    return;
  }

  /* `export const/let/var ...` (supports destructuring & multi-declarator lists) */
  uint32_t var_kind = TMT_AN_DECL_NONE;
  if (an_match_kw(c, c->pos, "const", 5U)) { var_kind = TMT_AN_DECL_CONST; c->pos += 5U; }
  else if (an_match_kw(c, c->pos, "let", 3U)) { var_kind = TMT_AN_DECL_LET; c->pos += 3U; }
  else if (an_match_kw(c, c->pos, "var", 3U)) { var_kind = TMT_AN_DECL_VAR; c->pos += 3U; }

  if (var_kind != TMT_AN_DECL_NONE) {
    if (!is_declare) c->has_non_facade = true;
    /* Parse the first binding pattern, then return to the main loop so the initializer expression
     * gets full lexical handling (ASI, templates, regexes, JSX, nested deps, and side effects). */
    an_skip_ws_and_comments(c);
    uint32_t pattern_start = c->pos;
    an_parse_binding_pattern(c, stmt_start, var_kind, exp_flags, 0);
    if (c->buf->oom) return;
    an_end_init(c);
    c->in_export_var = true;
    c->export_var_kind = var_kind;
    c->export_var_flags = exp_flags;
    c->export_var_stmt_start = stmt_start;
    if (!is_declare) {
      an_begin_eval_span(c, AN_SPAN_DECLARATOR, pattern_start, var_kind);
    }
    c->prev_tok = PREV_EXPR_END;
    if (pattern_start < c->len && (c->src[pattern_start] == '{' || c->src[pattern_start] == '[')) {
      c->pos = pattern_start;
      c->prev_tok = PREV_OTHER;
    }
    return;
  }

  c->prev_tok = PREV_OTHER;
}

/* -------------------------------------------------------------------------
 * Parse CommonJS `require(...)`, `module.exports`, `exports.foo`
 * ------------------------------------------------------------------------- */

static void an_parse_require_call(an_ctx_t *c, uint32_t start) {
  /* c->pos is right after `require` */
  uint32_t save = c->pos;
  bool starts_statement = (c->brace_depth == 0 && c->prev_tok == PREV_STMT_START);
  an_skip_ws_and_comments(c);
  uint32_t flags = 0;

  if (c->pos < c->len && c->src[c->pos] == '.') {
    c->pos++;
    an_skip_ws_and_comments(c);
    if (an_match_kw(c, c->pos, "resolve", 7U)) {
      c->pos += 7U;
      flags |= TMT_AN_FLAG_REQUIRE_RESOLVE;
      an_skip_ws_and_comments(c);
    } else {
      c->pos = save;
      if (starts_statement) { c->has_non_facade = true; c->has_side_effect = true; an_begin_expression_statement(c); }
      c->prev_tok = PREV_EXPR_END;
      return;
    }
  }

  if (c->pos >= c->len || c->src[c->pos] != '(') {
    c->pos = save;
    if (starts_statement) { c->has_non_facade = true; c->has_side_effect = true; an_begin_expression_statement(c); }
    c->prev_tok = PREV_EXPR_END;
    return;
  }

  c->pos++; /* consume '(' */
  uint32_t after_lparen = c->pos;
  an_skip_ws_and_comments(c);
  uint32_t spec_s = TMT_AN_NONE, spec_e = TMT_AN_NONE;

  if (c->pos < c->len && (c->src[c->pos] == '\'' || c->src[c->pos] == '"')) {
    uint32_t s = 0, e = 0;
    if (an_scan_string(c, &s, &e)) {
      an_skip_ws_and_comments(c);
      if (c->pos < c->len && (c->src[c->pos] == ')' || c->src[c->pos] == ',')) {
        spec_s = s;
        spec_e = e;
      } else {
        flags |= TMT_AN_FLAG_DYNAMIC;
      }
    } else {
      flags |= TMT_AN_FLAG_DYNAMIC;
    }
  } else if (c->pos < c->len && c->src[c->pos] == '`') {
    c->pos++;
    uint32_t s = c->pos, e = c->pos;
    uint32_t st = c->tmpl_depth, sb = c->brace_depth;
    if (!an_scan_template_chunk(c, &e)) {
      an_skip_ws_and_comments(c);
      if (c->pos < c->len && (c->src[c->pos] == ')' || c->src[c->pos] == ',')) {
        spec_s = s;
        spec_e = e;
      } else {
        flags |= TMT_AN_FLAG_DYNAMIC;
      }
    } else {
      flags |= TMT_AN_FLAG_DYNAMIC;
      c->tmpl_depth = st;
      c->brace_depth = sb;
    }
  } else {
    flags |= TMT_AN_FLAG_DYNAMIC;
  }

  /* A call that is only `require('x')` ends here. For every other call the main loop scans the argument list
   * (from its start when the specifier is an expression), so that a nested require() or import() is recorded,
   * and the closing ')' sets the end of this record. */
  bool closed = !(flags & TMT_AN_FLAG_DYNAMIC) && c->pos < c->len && c->src[c->pos] == ')';
  if (closed) c->pos++;
  else if (flags & TMT_AN_FLAG_DYNAMIC) c->pos = after_lparen;

  c->has_cjs = true;
  if (c->brace_depth == 0) c->has_non_facade = true;
  if (!an_in_deferred_export_init(c) && !(c->cur_scope && c->cur_scope->deferred_execution) &&
      (c->brace_depth == 0 || an_in_evaluated_init(c))) {
    c->has_side_effect = true;
  }
  uint32_t ridx = an_push_rec(c->buf, TMT_AN_REC_REQUIRE, flags, start, c->pos, spec_s, spec_e, 0, 0, 0);
  an_record_cjs_cand(c, ridx, AN_SHADOW_REQUIRE);
  if (closed) {
    c->prev_tok = PREV_EXPR_END;
    return;
  }
  if (ridx != TMT_AN_NONE && c->dyn_depth < AN_MAX_DYN_DEPTH) {
    c->dyn_rec_stack[c->dyn_depth] = ridx;
    c->dyn_paren_stack[c->dyn_depth] = c->paren_depth;
    c->dyn_depth++;
  }
  c->paren_depth++;
  c->prev_tok = PREV_OTHER;
}

/* The value assigned by a statement `module.exports = <expr>` / `exports.name = <expr>` is
 * evaluated when the module loads. It is scanned like the expression of `export default`. */
static void an_begin_cjs_export_value(an_ctx_t *c, bool starts_statement, uint32_t lhs_start) {
  if (!starts_statement || (an_in_init(c) && !c->cjs_value_init)) return;
  uint32_t prev_end = lhs_start;
  if (c->eval_span_active && c->eval_span_kind == AN_SPAN_CJS_VALUE) {
    uint32_t k = an_skip_ws_and_comments_back(c->src, lhs_start);
    if (k > 0 && c->src[k - 1U] == ',') prev_end = k - 1U;
  }
  an_end_init_at(c, prev_end);
  c->in_default_expr = true;
  c->init_phase = AN_INIT_VALUE;
  c->cjs_value_init = true;
  c->cjs_value_start = c->pos;
  an_begin_eval_span(c, AN_SPAN_CJS_VALUE, c->pos, 0);
}

static void an_try_parse_cjs_export(an_ctx_t *c, uint32_t start, bool is_module) {
  uint32_t save = c->pos;
  /* `module` / `exports` that starts a statement without being an export assignment is an
   * expression statement (`module.hot.accept()`) or TypeScript `module M { ... }`: both run code. */
  bool starts_statement = (c->brace_depth == 0 && c->prev_tok == PREV_STMT_START);
  /* The usual chains are export assignments too, not effects inside the first one's value:
   * `exports = module.exports = f` and `module.exports = f, module.exports.default = f`. */
  bool starts_export = starts_statement;
  if (!starts_export && c->cjs_value_init && c->in_default_expr && c->brace_depth == 0 &&
      an_at_statement_depth(c) && c->prev_tok == PREV_OTHER) {
    uint32_t k = an_skip_ws_and_comments_back(c->src, start);
    starts_export = (k == c->cjs_value_start) || (k > 0 && c->src[k - 1U] == ',');
  }
  an_skip_ws_and_comments(c);
  uint32_t read_as_value = 0; /* offset after `module.exports` when it is read, not assigned */

  if (is_module) {
    /* Expect `.exports` */
    if (c->pos >= c->len || c->src[c->pos] != '.') {
      c->pos = save;
      if (starts_statement) { c->has_non_facade = true; c->has_side_effect = true; an_begin_expression_statement(c); }
      c->prev_tok = PREV_EXPR_END;
      return;
    }
    c->pos++;
    an_skip_ws_and_comments(c);
    if (!an_match_kw(c, c->pos, "exports", 7U)) {
      c->pos = save;
      if (starts_statement) { c->has_non_facade = true; c->has_side_effect = true; an_begin_expression_statement(c); }
      c->prev_tok = PREV_EXPR_END;
      return;
    }
    c->pos += 7U;
    an_skip_ws_and_comments(c);
    if (c->pos < c->len && c->src[c->pos] == '=' &&
        (c->pos + 1U >= c->len || c->src[c->pos + 1U] != '=')) {
      c->pos++;
      c->has_cjs = true;
      if (c->brace_depth == 0) c->has_non_facade = true;
      uint32_t ridx = an_push_rec(c->buf, TMT_AN_REC_CJS_EXPORT, TMT_AN_FLAG_MODULE_EXPORTS,
                                  start, c->pos, TMT_AN_NONE, TMT_AN_NONE, 0, 0, 0);
      an_record_cjs_cand(c, ridx, AN_SHADOW_MODULE);
      an_begin_cjs_export_value(c, starts_export, start);
      c->prev_tok = PREV_OTHER;
      return;
    }
    /* Fall through to check `module.exports.foo = ...` */
    read_as_value = c->pos;
  }

  /* `exports.foo = ...` or `module.exports.foo = ...` */
  if (c->pos < c->len && c->src[c->pos] == '.') {
    c->pos++;
    an_skip_ws_and_comments(c);
    uint32_t ps = 0, pe = 0;
    /* Node's CommonJS lexer reads no escapes, so `exports.\u0061 = 1` names no export. */
    if (an_scan_ident(c, &ps, &pe) && memchr(c->src + ps, '\\', pe - ps) == NULL) {
      uint32_t after_prop = c->pos;
      an_skip_ws_and_comments(c);
      if (c->pos < c->len && c->src[c->pos] == '=' &&
          (c->pos + 1U >= c->len || c->src[c->pos + 1U] != '=')) {
        c->pos++;
        c->has_cjs = true;
        if (c->brace_depth == 0) c->has_non_facade = true;
        uint32_t ridx = an_push_rec(c->buf, TMT_AN_REC_CJS_EXPORT, TMT_AN_FLAG_EXPORTS_PROP,
                                    start, c->pos, ps, pe, 0, 0, 0);
        an_record_cjs_cand(c, ridx, is_module ? AN_SHADOW_MODULE : AN_SHADOW_EXPORTS);
        an_begin_cjs_export_value(c, starts_export, start);
        c->prev_tok = PREV_OTHER;
        return;
      }
      c->pos = after_prop;
      if (starts_statement) { c->has_non_facade = true; c->has_side_effect = true; an_begin_expression_statement(c); }
      c->prev_tok = PREV_EXPR_END;
      return;
    }
  }

  if (starts_export && !is_module && c->pos < c->len && c->src[c->pos] == '=' &&
      (c->pos + 1U >= c->len || c->src[c->pos + 1U] != '=')) {
    /* `exports = module.exports = value`: the local alias is set, nothing else happens. */
    c->pos++;
    c->has_cjs = true;
    an_record_cjs_cand(c, TMT_AN_NONE, AN_SHADOW_EXPORTS);
    an_begin_cjs_export_value(c, true, start);
    c->prev_tok = PREV_OTHER;
    return;
  }
  /* `exports["name"] = value` stays what it was: an export assignment that is not recorded. A key
   * that is not a string literal is evaluated and counts as an effect. */
  bool bracket_assign = false;
  if (c->pos < c->len && c->src[c->pos] == '[') {
    c->pos++;
    an_skip_ws_and_comments(c);
    if (c->pos < c->len && (c->src[c->pos] == '"' || c->src[c->pos] == '\'') && an_scan_string(c, NULL, NULL)) {
      an_skip_ws_and_comments(c);
      if (c->pos < c->len && c->src[c->pos] == ']') {
        c->pos++;
        uint32_t after_key = c->pos;
        an_skip_ws_and_comments(c);
        if (starts_export && c->pos < c->len && c->src[c->pos] == '=' &&
            (c->pos + 1U >= c->len || c->src[c->pos + 1U] != '=')) {
          c->pos++;
          c->has_cjs = true;
          an_record_cjs_cand(c, TMT_AN_NONE, is_module ? AN_SHADOW_MODULE : AN_SHADOW_EXPORTS);
          an_begin_cjs_export_value(c, true, start);
          c->prev_tok = PREV_OTHER;
          return;
        }
        if (!starts_statement) {
          c->pos = after_key; /* `module.exports = exports["default"]`: reading an export is no effect */
          c->prev_tok = PREV_EXPR_END;
          return;
        }
      }
    }
  }
  c->pos = save;
  if (starts_statement && !bracket_assign) {
    c->has_non_facade = true;
    c->has_side_effect = true;
    an_begin_expression_statement(c);
  } else if (!starts_statement && read_as_value != 0) {
    c->pos = read_as_value; /* `exports.default = module.exports`: reading the exports object is no effect */
  }
  c->prev_tok = PREV_EXPR_END;
}

/* Classify an identifier for regex-vs-division and declaration context. */
static uint8_t an_classify_ident(_array const uint8_t *s, uint32_t len)
  _requires(s._length >= len)
  _ensures(return == PREV_EXPR_END || return == PREV_CTRL_KW || return == PREV_KEYWORD_DIV || return == PREV_DECL_KW)
  _ensures((len < 2U || len > 10U || len == 9U) ==> return == PREV_EXPR_END)
{
  switch (len) {
    case 2:
      if (memcmp(s, "if", 2) == 0) return PREV_CTRL_KW;
      if (memcmp(s, "in", 2) == 0) return PREV_KEYWORD_DIV;
      if (memcmp(s, "of", 2) == 0) return PREV_KEYWORD_DIV;
      if (memcmp(s, "do", 2) == 0) return PREV_KEYWORD_DIV;
      return PREV_EXPR_END;
    case 3:
      if (memcmp(s, "for", 3) == 0) return PREV_CTRL_KW;
      if (memcmp(s, "new", 3) == 0) return PREV_KEYWORD_DIV;
      if (memcmp(s, "var", 3) == 0) return PREV_DECL_KW;
      if (memcmp(s, "let", 3) == 0) return PREV_DECL_KW;
      return PREV_EXPR_END;
    case 4:
      if (memcmp(s, "with", 4) == 0) return PREV_CTRL_KW;
      if (memcmp(s, "case", 4) == 0) return PREV_KEYWORD_DIV;
      if (memcmp(s, "else", 4) == 0) return PREV_KEYWORD_DIV;
      if (memcmp(s, "void", 4) == 0) return PREV_KEYWORD_DIV;
      return PREV_EXPR_END;
    case 5:
      if (memcmp(s, "while", 5) == 0) return PREV_CTRL_KW;
      if (memcmp(s, "throw", 5) == 0) return PREV_KEYWORD_DIV;
      if (memcmp(s, "yield", 5) == 0) return PREV_KEYWORD_DIV;
      if (memcmp(s, "await", 5) == 0) return PREV_KEYWORD_DIV;
      if (memcmp(s, "const", 5) == 0) return PREV_DECL_KW;
      if (memcmp(s, "class", 5) == 0) return PREV_DECL_KW;
      return PREV_EXPR_END;
    case 6:
      if (memcmp(s, "return", 6) == 0) return PREV_KEYWORD_DIV;
      if (memcmp(s, "typeof", 6) == 0) return PREV_KEYWORD_DIV;
      if (memcmp(s, "delete", 6) == 0) return PREV_KEYWORD_DIV;
      return PREV_EXPR_END;
    case 7:
      if (memcmp(s, "extends", 7) == 0) return PREV_KEYWORD_DIV;
      return PREV_EXPR_END;
    case 8:
      if (memcmp(s, "function", 8) == 0) return PREV_DECL_KW;
      return PREV_EXPR_END;
    case 10:
      if (memcmp(s, "instanceof", 10) == 0) return PREV_KEYWORD_DIV;
      return PREV_EXPR_END;
    default:
      return PREV_EXPR_END;
  }
}

/* -------------------------------------------------------------------------
 * UTF-8 byte offset -> UTF-16 code unit offset in-place conversion
 * ------------------------------------------------------------------------- */

typedef struct {
  uint32_t byte_off;
  uint32_t *slot;
} an_off_ref_t;

static int an_off_ref_cmp(const void *a, const void *b) {
  uint32_t oa = ((const an_off_ref_t *)a)->byte_off;
  uint32_t ob = ((const an_off_ref_t *)b)->byte_off;
  return (oa > ob) - (oa < ob);
}

static bool an_convert_offsets_to_utf16(const uint8_t *src, uint32_t len, tmt_an_buf_t *buf) {
  if (buf->count == 0) return true;
  /* Up to 6 offset fields per record (words 1..6). */
  size_t ref_stride = 6U * sizeof(an_off_ref_t);
  size_t count_sz = (size_t)buf->count;
  if (count_sz > SIZE_MAX / ref_stride) return false;
  size_t max_refs = count_sz * 6U;
#ifndef TMT_AN_UTF16_STACK_REFS
#define TMT_AN_UTF16_STACK_REFS 256U
#endif
  an_off_ref_t stack_refs[TMT_AN_UTF16_STACK_REFS];
  an_off_ref_t *refs = stack_refs;
  bool heap_refs = false;
  if (max_refs > TMT_AN_UTF16_STACK_REFS) {
    refs = (an_off_ref_t *)malloc(max_refs * sizeof(an_off_ref_t));
    if (!refs) return false;
    heap_refs = true;
  }

  size_t nrefs = 0;
  for (uint32_t i = 0; i < buf->count; i++) {
    uint32_t *slot = buf->data + ((size_t)i * TMT_AN_RECORD_WORDS);
    uint32_t kind = slot[0] & 0xFFU;
    /* Determine which words 1..6 hold source offsets for this record kind. */
    uint32_t last_off_word = 6U;
    if (kind == TMT_AN_REC_DYNAMIC_IMPORT || kind == TMT_AN_REC_CJS_EXPORT || kind == TMT_AN_REC_IMPORT_META) {
      last_off_word = 4U;
    } else if (kind == TMT_AN_REC_REQUIRE) {
      last_off_word = 6U;
    }
    for (uint32_t w = 1U; w <= last_off_word; w++) {
      if (slot[w] != TMT_AN_NONE && slot[w] <= len) {
        refs[nrefs].byte_off = slot[w];
        refs[nrefs].slot = &slot[w];
        nrefs++;
      }
    }
  }

  if (nrefs > 1U) {
    /* Insertion sort for small arrays, qsort for larger. */
    if (nrefs <= 64U) {
      for (size_t i = 1U; i < nrefs; i++) {
        an_off_ref_t key = refs[i];
        size_t j = i;
        while (j > 0 && refs[j - 1U].byte_off > key.byte_off) {
          refs[j] = refs[j - 1U];
          j--;
        }
        refs[j] = key;
      }
    } else {
      qsort(refs, nrefs, sizeof(an_off_ref_t), an_off_ref_cmp);
    }
  }

  uint32_t byte_pos = 0;
  uint32_t utf16_pos = 0;
  for (size_t i = 0; i < nrefs; i++) {
    uint32_t target = refs[i].byte_off;
    while (byte_pos < target) {
      uint8_t b = src[byte_pos];
      if (b < 0x80U) {
        byte_pos += 1U;
        utf16_pos += 1U;
      } else if ((b & 0xE0U) == 0xC0U && byte_pos + 2U <= len) {
        byte_pos += 2U;
        utf16_pos += 1U;
      } else if ((b & 0xF0U) == 0xE0U && byte_pos + 3U <= len) {
        byte_pos += 3U;
        utf16_pos += 1U;
      } else if ((b & 0xF8U) == 0xF0U && byte_pos + 4U <= len) {
        byte_pos += 4U;
        utf16_pos += 2U; /* surrogate pair */
      } else {
        byte_pos += 1U;
        utf16_pos += 1U;
      }
    }
    *refs[i].slot = utf16_pos;
  }

  if (heap_refs) free(refs);
  return true;
}

/* Update prev_tok from the last non-whitespace token inside [start, end). */
static inline void an_update_prev_from_span(an_ctx_t *ctx, uint32_t start, uint32_t end) {
  uint32_t p = end;
  while (p > start) {
    uint8_t b = ctx->src[p - 1U];
    if (an_is_ws(b)) { p--; continue; }
    if (b < 0x80U) break;
    uint32_t n = an_ws_len_back(ctx->src, p);
    if (n == 0 || p - n < start) break;
    p -= n;
  }
  if (p == start) return;
  uint8_t last = ctx->src[p - 1U];
  if (last == ';' || last == '{') {
    /* As in the main loop: a statement starts, and a `{` there opens a block, not an object. */
    ctx->prev_tok = PREV_STMT_START;
  } else if (last == '.') {
    ctx->prev_tok = p >= 3U && ctx->src[p - 2U] == '.' && ctx->src[p - 3U] == '.' ? PREV_OTHER : PREV_DOT;
  } else if (last == ')' || last == ']') {
    ctx->prev_tok = PREV_EXPR_END;
  } else if ((last == '+' || last == '-') && p >= 2U && ctx->src[p - 2U] == last &&
             !(p >= 3U && ctx->src[p - 3U] == last)) {
    /* `x++` / `x--`: a postfix update after an operand is an operand, and a `/` after it divides.
     * A prefix one is followed by an operand before any `/`, so reading it as an operand is harmless. */
    uint32_t q = p - 2U;
    while (q > 0 && (ctx->src[q - 1U] == ' ' || ctx->src[q - 1U] == '\t')) q--;
    ctx->prev_tok = (q > 0 && (an_id_byte_before(ctx->src, q) || ctx->src[q - 1U] == ')' || ctx->src[q - 1U] == ']'))
                      ? PREV_EXPR_END : PREV_OTHER;
  } else if (an_is_id_cont(last) || an_braced_escape_before(ctx->src, p)) {
    /* Look back across the identifier to detect keywords like `throw`, `return`, `yield`, `await`. */
    uint32_t id_end = p;
    uint32_t id_start = p;
    while (id_start > 0) {
      uint8_t b = ctx->src[id_start - 1U];
      if (b < 0x80U ? (tmt_id_lut[b] & 2U) == 0 : an_ws_len_back(ctx->src, id_start) != 0) break;
      id_start--;
    }
    /* An identifier with an escape in it is never a keyword. */
    bool escaped = an_braced_escape_before(ctx->src, id_start) ||
                   (id_start > 0 && ctx->src[id_start - 1U] == '\\' && ctx->src[id_start] == 'u') ||
                   last == '}';
    uint32_t id_len = id_end - id_start;
    if (escaped) {
      ctx->prev_tok = PREV_EXPR_END;
    } else if (id_len <= 10U) {
      /* Check if preceded by '.' (member access like `obj.return` is PREV_EXPR_END, not keyword). */
      uint32_t q = id_start;
      q = an_skip_ws_back(ctx->src, q);
      if ((q > 0 && ctx->src[q - 1U] == '.') || (q <= start && ctx->prev_tok == PREV_DOT)) {
        ctx->prev_tok = PREV_EXPR_END;
      } else if (id_len == 2U && ctx->src[id_start] == 'o' && ctx->src[id_start + 1U] == 'f' &&
                 !(q > 0 && (ctx->src[q - 1U] == '}' || ctx->src[q - 1U] == ']' || ctx->src[q - 1U] == '/' ||
                             an_id_byte_before(ctx->src, q)))) {
        ctx->prev_tok = PREV_EXPR_END; /* `of` as a name, not the keyword of `for (x of y)` */
      } else {
        ctx->prev_tok = an_classify_ident(ctx->src + id_start, id_len);
      }
    } else {
      ctx->prev_tok = PREV_EXPR_END;
    }
  } else {
    ctx->prev_tok = PREV_OTHER;
  }
}

/* Skip whitespace and block comments backward from `p`. */
static uint32_t an_skip_ws_and_comments_back(_array const uint8_t *src, uint32_t p)
  _requires(src._length >= p && p <= 0x7fffffffU)
  _ensures(return <= p)
{
  for (;;)
    _invariant(_live(p))
    _invariant(p <= _old(p))
    _decreases(p)
  {
    p = an_skip_ws_back(src, p);
    if (p >= 2U && src[p - 1U] == '/' && src[p - 2U] == '*') {
      p -= 2U;
      while (p >= 2U && !(src[p - 2U] == '/' && src[p - 1U] == '*'))
        _invariant(_live(p))
        _invariant(p <= _old(p))
        _decreases(p)
      {
        p--;
      }
      if (p >= 2U) p -= 2U;
      else p = 0;
      continue;
    }
    break;
  }
  return p;
}

/* True when the `>` that ends just before `end` closes the type arguments of a TypeScript type after
 * `:`, `extends` or `implements` (`): Map<A, Set<B>> {`), as opposed to a comparison or a shift
 * (`a > {}`, `a >> {}`). Only names, `,`, `.`, `[]`, `|`, `&` and white space may stand between the
 * angle brackets. */
static bool an_angle_closes_type(_array const uint8_t *src, uint32_t end)
  _requires(src._length >= end && end <= 0x7fffffffU)
  _ensures(end == 0U ==> !return)
  _ensures((end > 0U && src[end - 1U] != 62) ==> !return)
{
  if (end == 0U || src[end - 1U] != '>') return false;
  uint32_t p = end;
  uint32_t angle = 0U;
  uint32_t steps = 0U;
  bool done = false;
  while (p > 0U && steps < 512U && !done)
    _invariant(_live(p) && _live(angle) && _live(steps) && _live(done) && p <= end && steps <= 512U && angle <= steps)
    _decreases(512U - steps)
  {
    steps = steps + 1U;
    uint8_t b = src[p - 1U];
    if (b == '>') {
      angle = angle + 1U;
      p = p - 1U;
    } else if (b == '<' && angle > 0U) {
      angle = angle - 1U;
      p = p - 1U;
      done = (angle == 0U);
    } else if (angle > 0U && (an_is_ws(b) || b == ',' || b == '.' || b == '[' || b == ']' || b == '|' || b == '&' ||
                             (b < 0x80U && (tmt_id_lut[b] & 2U) != 0))) {
      p = p - 1U;
    } else {
      return false;
    }
  }
  if (angle != 0U || p == 0U) return false;
  /* The generic type's name, a dotted chain */
  uint32_t name_end = p;
  while (p > 0U && src[p - 1U] < 0x80U && ((tmt_id_lut[src[p - 1U]] & 2U) != 0 || src[p - 1U] == '.'))
    _invariant(_live(p) && p <= name_end && name_end <= end)
    _decreases(p)
  {
    p--;
  }
  if (p == name_end) return false;
  uint32_t k = an_skip_ws_back(src, p);
  if (k > 0U && src[k - 1U] == ':') return true;
  if (k >= 7U) {
    if (memcmp(src + k - 7U, "extends", 7) == 0) {
      if (!an_id_byte_before(src, k - 7U)) return true;
    }
  }
  if (k >= 10U) {
    if (memcmp(src + k - 10U, "implements", 10) == 0) {
      if (!an_id_byte_before(src, k - 10U)) return true;
    }
  }
  return false;
}

/* Decide at the function or class keyword, while its preceding token is known. */
static bool an_head_in_expression(const an_ctx_t *c, uint32_t keyword, uint32_t k, bool expression_prefix) {
  const uint8_t *src = c->src;
  if (expression_prefix) return true;
  if (k == 0) return false;
  uint8_t pb = src[k - 1U];
  /* After a complete update, ASI can introduce a declaration. In `n+++function`, the last
   * token is a binary plus; the same distinction applies to minus. */
  if ((pb == '+' || pb == '-') && k >= 2U && src[k - 2U] == pb && !(k >= 3U && src[k - 3U] == pb)) {
    return false;
  }
  if (pb == '=' || pb == '(' || pb == '[' || pb == ',' || pb == '?' || pb == '!' || pb == '&' || pb == '|' ||
      pb == '+' || pb == '-' || pb == '*' || pb == '%' || pb == '^' || pb == '~' || pb == '<' || pb == '>') {
    return true;
  }
  static const char *const words[] = {"return", "typeof", "void", "delete", "in", "instanceof", "new", "yield", "await", "throw", "extends"};
  for (size_t i = 0; i < sizeof(words) / sizeof(words[0]); i++) {
    uint32_t wl = (uint32_t)strlen(words[i]);
    if (an_word_before(c, k, words[i], wl)) {
      /* `return` and `yield` take no operand across a line break: `return\nfunction h() {}` ends the
       * return statement there and declares `h`. (`throw` and a line break is a syntax error.) */
      if (i == 0U || i == 7U) return !an_span_has_line_break(src, k, keyword);
      return true;
    }
  }
  return false;
}

static inline uint32_t an_current_jsx_base(const an_ctx_t *ctx) {
  return ctx->jsx_expr_depth > 0 ? ctx->jsx_expr_base_jsx_depth[ctx->jsx_expr_depth - 1U] : 0U;
}

static void an_skip_jsx_child_text(an_ctx_t *ctx);

/* Scan JSX opening-tag attributes until '{' (suspends into JS expr), '/>', or '>' (enters child text). */
static void an_scan_jsx_open_tag(an_ctx_t *ctx) {
  while (ctx->pos < ctx->len) {
    uint8_t tb = ctx->src[ctx->pos];
    if (tb == '{') {
      if (ctx->jsx_expr_depth < AN_MAX_JSX_DEPTH) {
        ctx->jsx_expr_brace_stack[ctx->jsx_expr_depth] = ctx->brace_depth;
        ctx->jsx_expr_base_jsx_depth[ctx->jsx_expr_depth] = ctx->jsx_depth;
        ctx->jsx_expr_kind_stack[ctx->jsx_expr_depth] = 2U; /* attr expr */
        ctx->jsx_expr_depth++;
      }
      ctx->brace_depth++;
      ctx->pos++;
      ctx->prev_tok = PREV_OTHER;
      return;
    }
    if (tb == '\'' || tb == '"') {
      an_scan_string(ctx, NULL, NULL);
      continue;
    }
    if (tb == '/' && ctx->pos + 1U < ctx->len && ctx->src[ctx->pos + 1U] == '>') {
      ctx->pos += 2U;
      if (ctx->jsx_depth > an_current_jsx_base(ctx)) {
        an_skip_jsx_child_text(ctx);
        return;
      }
      ctx->prev_tok = PREV_EXPR_END;
      return;
    }
    if (tb == '>') {
      ctx->pos++;
      ctx->jsx_depth++;
      an_skip_jsx_child_text(ctx);
      return;
    }
    if (tb >= 0x80U) ctx->non_ascii = true;
    ctx->pos++;
  }
}

static void an_skip_jsx_child_text(an_ctx_t *ctx) {
  while (ctx->pos < ctx->len) {
    uint8_t jb = ctx->src[ctx->pos];
    if (jb == '<') {
      ctx->prev_tok = PREV_OTHER;
      return;
    }
    if (jb == '{') {
      if (ctx->jsx_expr_depth < AN_MAX_JSX_DEPTH) {
        ctx->jsx_expr_brace_stack[ctx->jsx_expr_depth] = ctx->brace_depth;
        ctx->jsx_expr_base_jsx_depth[ctx->jsx_expr_depth] = ctx->jsx_depth;
        ctx->jsx_expr_kind_stack[ctx->jsx_expr_depth] = 1U; /* child expr */
        ctx->jsx_expr_depth++;
      }
      ctx->brace_depth++;
      ctx->pos++;
      ctx->prev_tok = PREV_OTHER;
      return;
    }
    if (jb >= 0x80U) ctx->non_ascii = true;
    ctx->pos++;
  }
}

/* -------------------------------------------------------------------------
 * Canonical Escape Decoding, Lexical Scopes & Arena AST Parser / Evaluator
 * ------------------------------------------------------------------------- */

static inline uint32_t an_utf8_encode_cp(uint32_t cp, _array uint8_t *dst)
  _requires(dst._length >= 4)
  _ensures(return >= 1U && return <= 4U)
  _ensures((cp <= 0x7FU) ==> (return == 1U && dst[0] == (uint8_t)cp))
  _ensures((cp > 0x7FU && cp <= 0x7FFU) ==> return == 2U)
  _ensures((cp > 0x7FFU && cp <= 0xFFFFU) ==> return == 3U)
  _ensures((cp > 0xFFFFU && cp <= 0x10FFFFU) ==> return == 4U)
  _ensures((cp > 0x10FFFFU) ==> (return == 1U && dst[0] == 63))
{
  if (cp <= 0x7FU) {
    dst[0] = (uint8_t)cp;
    return 1U;
  }
  if (cp <= 0x7FFU) {
    dst[0] = (uint8_t)(0xC0U | (cp >> 6));
    dst[1] = (uint8_t)(0x80U | (cp & 0x3FU));
    return 2U;
  }
  if (cp <= 0xFFFFU) {
    dst[0] = (uint8_t)(0xE0U | (cp >> 12));
    dst[1] = (uint8_t)(0x80U | ((cp >> 6) & 0x3FU));
    dst[2] = (uint8_t)(0x80U | (cp & 0x3FU));
    return 3U;
  }
  if (cp <= 0x10FFFFU) {
    dst[0] = (uint8_t)(0xF0U | (cp >> 18));
    dst[1] = (uint8_t)(0x80U | ((cp >> 12) & 0x3FU));
    dst[2] = (uint8_t)(0x80U | ((cp >> 6) & 0x3FU));
    dst[3] = (uint8_t)(0x80U | (cp & 0x3FU));
    return 4U;
  }
  dst[0] = '?';
  return 1U;
}

static an_str_t an_decode_ident_utf8(an_ctx_t *c, uint32_t s, uint32_t e) {
  an_str_t out = { c->src + s, (e > s) ? (e - s) : 0U, false };
  if (out.len == 0U || memchr(c->src + s, '\\', out.len) == NULL) return out;
  /* Decoded UTF-8 is never longer than raw escaped ASCII (`\uXXXX` is 6B -> max 3B, `\u{10FFFF}` is 10B -> 4B). */
  uint8_t *buf = (uint8_t *)an_arena_alloc(&c->arena, (size_t)out.len + 4U, 1U);
  if (!buf) {
    c->buf->oom = true;
    return out;
  }
  uint32_t w = 0;
  uint32_t p = s;
  while (p < e) {
    uint32_t esc = an_ident_escape_len(c->src, p, e);
    if (esc > 0U) {
      uint32_t cp = 0;
      if (c->src[p + 2U] == '{') {
        for (uint32_t k = p + 3U; k + 1U < p + esc; k++) {
          cp = (cp << 4) | an_hex_digit(c->src[k]);
        }
      } else {
        for (uint32_t k = p + 2U; k < p + 6U; k++) {
          cp = (cp << 4) | an_hex_digit(c->src[k]);
        }
        /* Combine surrogate pair `\uD800..\uDBFF` + `\uDC00..\uDFFF` */
        if (cp >= 0xD800U && cp <= 0xDBFFU && an_ident_escape_len(c->src, p + 6U, e) == 6U &&
            c->src[p + 8U] != '{') {
          uint32_t lo = 0;
          for (uint32_t k = p + 8U; k < p + 12U; k++) lo = (lo << 4) | an_hex_digit(c->src[k]);
          if (lo >= 0xDC00U && lo <= 0xDFFFU) {
            cp = 0x10000U + (((cp - 0xD800U) << 10) | (lo - 0xDC00U));
            esc = 12U;
          }
        }
      }
      w += an_utf8_encode_cp(cp, buf + w);
      p += esc;
    } else {
      buf[w++] = c->src[p++];
    }
  }
  out.ptr = buf;
  out.len = w;
  out.escaped = true;
  return out;
}

static an_str_t an_decode_str_utf8(an_ctx_t *c, uint32_t s, uint32_t e) {
  an_str_t out = { c->src + s, (e > s) ? (e - s) : 0U, false };
  if (out.len == 0U || memchr(c->src + s, '\\', out.len) == NULL) return out;
  /* An `\xFF` escape (4B) decodes to 2B UTF-8, so `out.len + 4U` is always sufficient. */
  uint8_t *buf = (uint8_t *)an_arena_alloc(&c->arena, (size_t)out.len + 4U, 1U);
  if (!buf) {
    c->buf->oom = true;
    return out;
  }
  uint32_t w = 0;
  uint32_t p = s;
  while (p < e) {
    if (c->src[p] != '\\' || p + 1U >= e) {
      buf[w++] = c->src[p++];
      continue;
    }
    p++;
    uint8_t nx = c->src[p++];
    if (nx == 'n') buf[w++] = '\n';
    else if (nx == 'r') buf[w++] = '\r';
    else if (nx == 't') buf[w++] = '\t';
    else if (nx == 'b') buf[w++] = '\b';
    else if (nx == 'f') buf[w++] = '\f';
    else if (nx == 'v') buf[w++] = '\v';
    else if (nx == '0') buf[w++] = '\0';
    else if (nx == '\n') { /* line continuation */ }
    else if (nx == '\r') {
      if (p < e && c->src[p] == '\n') p++;
    } else if (nx == 0xE2U && p + 1U < e && c->src[p] == 0x80U &&
               (c->src[p + 1U] == 0xA8U || c->src[p + 1U] == 0xA9U)) {
      p += 2U; /* LS / PS line continuation */
    } else if (nx == 'x' && p + 2U <= e && an_hex_digit(c->src[p]) < 16U && an_hex_digit(c->src[p + 1U]) < 16U) {
      uint32_t cp = (an_hex_digit(c->src[p]) << 4) | an_hex_digit(c->src[p + 1U]);
      w += an_utf8_encode_cp(cp, buf + w);
      p += 2U;
    } else if (nx == 'u') {
      if (p < e && c->src[p] == '{') {
        uint32_t q = p + 1U, cp = 0, digits = 0;
        while (q < e && an_hex_digit(c->src[q]) < 16U && cp <= 0x10FFFFU) {
          cp = (cp << 4) | an_hex_digit(c->src[q++]);
          digits++;
        }
        if (digits > 0U && cp <= 0x10FFFFU && q < e && c->src[q] == '}') {
          w += an_utf8_encode_cp(cp, buf + w);
          p = q + 1U;
          continue;
        }
        buf[w++] = 'u';
      } else if (p + 4U <= e && an_hex_digit(c->src[p]) < 16U && an_hex_digit(c->src[p + 1U]) < 16U &&
                 an_hex_digit(c->src[p + 2U]) < 16U && an_hex_digit(c->src[p + 3U]) < 16U) {
        uint32_t cp = (an_hex_digit(c->src[p]) << 12) | (an_hex_digit(c->src[p + 1U]) << 8) |
                      (an_hex_digit(c->src[p + 2U]) << 4) | an_hex_digit(c->src[p + 3U]);
        p += 4U;
        if (cp >= 0xD800U && cp <= 0xDBFFU && p + 6U <= e && c->src[p] == '\\' && c->src[p + 1U] == 'u' &&
            an_hex_digit(c->src[p + 2U]) < 16U && an_hex_digit(c->src[p + 3U]) < 16U &&
            an_hex_digit(c->src[p + 4U]) < 16U && an_hex_digit(c->src[p + 5U]) < 16U) {
          uint32_t lo = (an_hex_digit(c->src[p + 2U]) << 12) | (an_hex_digit(c->src[p + 3U]) << 8) |
                        (an_hex_digit(c->src[p + 4U]) << 4) | an_hex_digit(c->src[p + 5U]);
          if (lo >= 0xDC00U && lo <= 0xDFFFU) {
            cp = 0x10000U + (((cp - 0xD800U) << 10) | (lo - 0xDC00U));
            p += 6U;
          }
        }
        w += an_utf8_encode_cp(cp, buf + w);
      } else {
        buf[w++] = 'u';
      }
    } else {
      buf[w++] = nx;
    }
  }
  out.ptr = buf;
  out.len = w;
  out.escaped = true;
  return out;
}

static inline uint8_t an_cjs_bit_for_str(an_str_t s) {
  if (s.len == 7U && memcmp(s.ptr, "require", 7U) == 0) return AN_SHADOW_REQUIRE;
  if (s.len == 6U && memcmp(s.ptr, "module", 6U) == 0) return AN_SHADOW_MODULE;
  if (s.len == 7U && memcmp(s.ptr, "exports", 7U) == 0) return AN_SHADOW_EXPORTS;
  return 0U;
}

static inline bool an_is_hook_key(an_str_t s) {
  return (s.len == 7U && memcmp(s.ptr, "valueOf", 7U) == 0) ||
         (s.len == 8U && memcmp(s.ptr, "toString", 8U) == 0);
}

static inline uint32_t an_hash_bytes(_array const uint8_t *p, uint32_t len)
  _requires(p._length >= len)
  _ensures(return != 0U)
{
  uint32_t h = 2166136261U;
  for (uint32_t i = 0; i < len; i++)
    _invariant(_live(i) && _live(h))
    _invariant(i <= len)
    _decreases(len - i)
  {
    h ^= p[i];
    h *= 16777619U;
  }
  return h ? h : 1U;
}

static an_scope_t *an_scope_push(an_ctx_t *c, bool is_fn_body, bool is_arrow_expr, uint8_t extra_shadow) {
  an_scope_t *sc = (an_scope_t *)an_arena_alloc(&c->arena, sizeof(an_scope_t), _Alignof(an_scope_t));
  if (!sc) {
    c->buf->oom = true;
    return c->cur_scope;
  }
  an_scope_t *parent = c->cur_scope;
  sc->parent = parent;
  sc->fn_scope = (is_fn_body || !parent) ? sc : parent->fn_scope;
  sc->syms = NULL;
  sc->brace_depth = c->brace_depth;
  sc->paren_depth = c->paren_depth;
  sc->bracket_depth = c->bracket_depth;
  sc->shadow_cjs = extra_shadow;
  sc->hoisted_cjs = 0U;
  sc->sloppy_block_fn_cjs = 0U;
  sc->is_arrow_expr = is_arrow_expr;
  sc->is_for_scope = false;
  sc->is_pattern_brace = false;
  sc->is_strict_fn = parent ? (parent->fn_scope ? parent->fn_scope->is_strict_fn : false) : false;
  sc->is_class_body = false;
  sc->deferred_execution = parent && (parent->deferred_execution || is_fn_body);
  if (c->class_body_depth > 0U && c->brace_depth >= c->class_body_depth) {
    sc->is_strict_fn = true;
  }
  sc->arrow_end_pos = UINT32_MAX;
  sc->for_end_pos = UINT32_MAX;
  c->cur_scope = sc;
  return sc;
}

static inline void an_scope_pop_expired(an_ctx_t *c) {
  while (c->cur_scope && c->cur_scope->parent) {
    an_scope_t *sc = c->cur_scope;
    if (sc->is_for_scope) {
      if (c->pos >= sc->for_end_pos || c->brace_depth < sc->brace_depth ||
          c->paren_depth < sc->paren_depth || c->bracket_depth < sc->bracket_depth) {
        c->cur_scope = sc->parent;
        continue;
      }
      break;
    }
    if (sc->is_arrow_expr) {
      if (c->pos >= sc->arrow_end_pos || c->brace_depth < sc->brace_depth ||
          c->paren_depth < sc->paren_depth || c->bracket_depth < sc->bracket_depth) {
        c->cur_scope = sc->parent;
        continue;
      }
      break;
    }
    if (c->brace_depth < sc->brace_depth) {
      c->cur_scope = sc->parent;
      continue;
    }
    break;
  }
}

static bool an_root_sym_ht_grow(an_ctx_t *c) {
  uint32_t ncap = c->root_sym_cap ? c->root_sym_cap * 2U : 64U;
  if (ncap < c->root_sym_cap) {
    c->buf->oom = true;
    return false;
  }
  an_sym_t **nt = (an_sym_t **)calloc(ncap, sizeof(an_sym_t *));
  if (!nt) {
    c->buf->oom = true;
    return false;
  }
  uint32_t mask = ncap - 1U;
  if (c->root_scope) {
    for (an_sym_t *it = c->root_scope->syms; it; it = it->next) {
      uint32_t idx = it->hash & mask;
      while (nt[idx]) idx = (idx + 1U) & mask;
      nt[idx] = it;
    }
  }
  free(c->root_sym_ht);
  c->root_sym_ht = nt;
  c->root_sym_cap = ncap;
  return true;
}

static void an_scope_bind_str(an_ctx_t *c, an_scope_t *sc, an_str_t name, uint8_t bind_kind, uint16_t shape) {
  if (!sc || name.len == 0U) return;
  while (sc && sc->is_pattern_brace && sc->parent) sc = sc->parent;
  if (bind_kind == AN_READ_NOW) {
    if (c->deferred_read) return;
    /* Static initializers see the initialized inner class binding. */
    for (uint32_t i = c->static_class_count; i > 0U; --i) {
      an_str_t cls = c->static_class_names[i - 1U];
      if (name.len == cls.len && memcmp(name.ptr, cls.ptr, name.len) == 0) return;
    }
  }
  uint8_t bit = bind_kind == AN_READ_NOW ? 0U : an_cjs_bit_for_str(name);
  if (bit != 0U) {
    sc->shadow_cjs |= bit;
    if (bind_kind == AN_BIND_VAR && sc->fn_scope) {
      sc->fn_scope->shadow_cjs |= bit;
      sc->fn_scope->hoisted_cjs |= bit;
    } else if (bind_kind == AN_BIND_FN && sc->fn_scope) {
      if (sc == sc->fn_scope || sc == c->root_scope) {
        sc->fn_scope->shadow_cjs |= bit;
        sc->fn_scope->hoisted_cjs |= bit;
      } else if (!(c->class_body_depth > 0U && c->brace_depth >= c->class_body_depth)) {
        sc->fn_scope->sloppy_block_fn_cjs |= bit;
      }
    }
  }
  if (sc == c->root_scope) {
    if (bind_kind != AN_READ_NOW && c->saw_pure_undefined && name.len == 9U && memcmp(name.ptr, "undefined", 9U) == 0) {
      c->has_unknown_effect = true;
    }
    uint32_t h = an_hash_bytes(name.ptr, name.len);
    if (c->root_sym_cap == 0U || (c->root_sym_cnt + 1U) * 10U >= c->root_sym_cap * 7U) {
      if (!an_root_sym_ht_grow(c)) return;
    }
    uint32_t mask = c->root_sym_cap - 1U;
    uint32_t idx = h & mask;
    while (c->root_sym_ht[idx]) {
      an_sym_t *it = c->root_sym_ht[idx];
      if (it->hash == h && it->name_len == name.len && memcmp(it->name, name.ptr, name.len) == 0) {
        if (bind_kind == AN_READ_NOW) {
          if (!it->initialized) it->read_before_init = true;
          return;
        }
        if (bind_kind == AN_INIT_LEXICAL) {
          if (it->read_before_init) c->has_side_effect = true;
          it->initialized = true;
        }
        it->shape |= shape;
        return;
      }
      idx = (idx + 1U) & mask;
    }
    an_sym_t *sym = (an_sym_t *)an_arena_alloc(&c->arena, sizeof(an_sym_t), _Alignof(an_sym_t));
    if (!sym) {
      c->buf->oom = true;
      return;
    }
    sym->next = sc->syms;
    sym->name = name.ptr;
    sym->name_len = name.len;
    sym->hash = h;
    sym->shape = shape;
    sym->initialized = bind_kind == AN_INIT_LEXICAL;
    sym->read_before_init = bind_kind == AN_READ_NOW;
    sc->syms = sym;
    c->root_sym_ht[idx] = sym;
    c->root_sym_cnt++;
  }
}

static void an_scope_bind_raw(an_ctx_t *c, an_scope_t *sc, uint32_t s, uint32_t e, uint8_t bind_kind, uint16_t shape) {
  if (!sc || e <= s || e > c->len) return;
  an_str_t name = an_decode_ident_utf8(c, s, e);
  an_scope_bind_str(c, sc, name, bind_kind, shape);
}

static bool an_scope_has_root_sym(const an_ctx_t *c, an_str_t name) {
  if (!c->root_scope || !c->root_sym_ht || c->root_sym_cap == 0U || name.len == 0U) return false;
  uint32_t h = an_hash_bytes(name.ptr, name.len);
  uint32_t mask = c->root_sym_cap - 1U;
  uint32_t idx = h & mask;
  while (c->root_sym_ht[idx]) {
    const an_sym_t *it = c->root_sym_ht[idx];
    if (it->hash == h && it->name_len == name.len && memcmp(it->name, name.ptr, name.len) == 0) {
      return true;
    }
    idx = (idx + 1U) & mask;
  }
  return false;
}

static uint16_t an_scope_lookup_root_shape(const an_ctx_t *c, an_str_t name) {
  if (!c->root_scope || !c->root_sym_ht || c->root_sym_cap == 0U || name.len == 0U) return AN_SH_IDENT;
  uint32_t h = an_hash_bytes(name.ptr, name.len);
  uint32_t mask = c->root_sym_cap - 1U;
  uint32_t idx = h & mask;
  while (c->root_sym_ht[idx]) {
    const an_sym_t *it = c->root_sym_ht[idx];
    if (it->hash == h && it->name_len == name.len && memcmp(it->name, name.ptr, name.len) == 0) {
      return it->shape;
    }
    idx = (idx + 1U) & mask;
  }
  return AN_SH_IDENT;
}

static bool an_cjs_is_shadowed(an_ctx_t *c, uint8_t bit) {
  an_scope_pop_expired(c);
  if (c->param_list_paren_depth > 0U && c->paren_depth >= c->param_list_paren_depth &&
      (c->param_list_shadow & bit) != 0U) {
    return true;
  }
  for (const an_scope_t *sc = c->cur_scope; sc; sc = sc->parent) {
    if ((sc->shadow_cjs & bit) != 0U || (sc->hoisted_cjs & bit) != 0U) return true;
  }
  return false;
}

static void an_record_cjs_cand(an_ctx_t *c, uint32_t rec_idx, uint8_t bit) {
  an_scope_pop_expired(c);
  if (!c->cur_scope) return;
  an_cjs_cand_t *cand = (an_cjs_cand_t *)an_arena_alloc(&c->arena, sizeof(an_cjs_cand_t), _Alignof(an_cjs_cand_t));
  if (!cand) {
    c->buf->oom = true;
    return;
  }
  cand->next = c->cjs_cands;
  cand->scope = c->cur_scope;
  cand->fn_scope = c->cur_scope->fn_scope ? c->cur_scope->fn_scope : c->root_scope;
  cand->rec_idx = rec_idx;
  cand->cjs_bit = bit;
  c->cjs_cands = cand;
}

static void an_finalize_cjs_records(an_ctx_t *c) {
  if (!c->cjs_cands) return;
  bool any_removed = false;
  bool any_unrecorded_kept = false;
  bool mod_strict = c->has_esm || c->is_esm_ext || c->has_use_strict;
  for (an_cjs_cand_t *it = c->cjs_cands; it; it = it->next) {
    bool drop = false;
    for (const an_scope_t *sc = it->scope; sc; sc = sc->parent) {
      bool sc_strict = mod_strict || sc->is_strict_fn || (sc->fn_scope && sc->fn_scope->is_strict_fn);
      uint8_t mask = sc->shadow_cjs | sc->hoisted_cjs | (!sc_strict ? sc->sloppy_block_fn_cjs : 0U);
      if ((mask & it->cjs_bit) != 0U) {
        drop = true;
        break;
      }
    }
    if (drop) {
      if (it->rec_idx != TMT_AN_NONE && it->rec_idx < c->buf->count) {
        c->buf->data[(size_t)it->rec_idx * TMT_AN_RECORD_WORDS] = 0U; /* mark tombstoned */
        any_removed = true;
      }
    } else if (it->rec_idx == TMT_AN_NONE) {
      any_unrecorded_kept = true;
    }
  }
  if (any_removed) {
    uint32_t dst = 0;
    for (uint32_t i = 0; i < c->buf->count; i++) {
      uint32_t *slot = c->buf->data + ((size_t)i * TMT_AN_RECORD_WORDS);
      if ((slot[0] & 0xFFU) == 0U) continue;
      if (dst != i) {
        memcpy(c->buf->data + ((size_t)dst * TMT_AN_RECORD_WORDS), slot, TMT_AN_RECORD_WORDS * sizeof(uint32_t));
      }
      dst++;
    }
    c->buf->count = dst;
  }
  bool any_cjs_rec = c->has_explicit_cjs || any_unrecorded_kept;
  for (uint32_t i = 0; i < c->buf->count && !any_cjs_rec; i++) {
    uint32_t kind = c->buf->data[(size_t)i * TMT_AN_RECORD_WORDS] & 0xFFU;
    if (kind == TMT_AN_REC_REQUIRE || kind == TMT_AN_REC_CJS_EXPORT) any_cjs_rec = true;
  }
  c->has_cjs = any_cjs_rec;
}

/* Scan binding pattern inside `[start, end)` for CJS shadow names (`require`, `module`, `exports`). */
static void an_collect_pattern_cjs_shadow_span(an_ctx_t *c, uint32_t start, uint32_t end,
                                               bool in_obj, uint8_t *out_shadow, uint32_t depth) {
  if (depth > AN_AST_MAX_DEPTH) return;
  uint32_t save = c->pos;
  c->pos = start;
  bool expect_bind = true;
  bool in_obj_target = false;
  while (c->pos < end && !c->buf->oom) {
    uint32_t iter_start = c->pos;
    an_skip_ws_and_comments(c);
    if (c->pos >= end) break;
    uint8_t b = c->src[c->pos];
    if (b == ',') {
      expect_bind = true;
      in_obj_target = false;
      c->pos++;
      continue;
    }
    if (b == '.' && c->pos + 2U < end && c->src[c->pos + 1U] == '.' && c->src[c->pos + 2U] == '.') {
      expect_bind = true;
      in_obj_target = true;
      c->pos += 3U;
      continue;
    }
    if (expect_bind) {
      if (b == '{') {
        uint32_t open_p = c->pos;
        an_skip_balanced(c, '{', '}');
        uint32_t close_p = c->pos <= end ? c->pos : end;
        if (close_p > open_p + 1U) {
          an_collect_pattern_cjs_shadow_span(c, open_p + 1U, close_p - 1U, true, out_shadow, depth + 1U);
        }
        c->pos = close_p;
        expect_bind = false;
        in_obj_target = false;
        continue;
      }
      if (in_obj && !in_obj_target && (b == '\'' || b == '"' || b == '[')) {
        if (b == '[') an_skip_balanced(c, '[', ']');
        else an_scan_string(c, NULL, NULL);
        an_skip_ws_and_comments(c);
        if (c->pos < end && c->src[c->pos] == ':') {
          c->pos++;
          expect_bind = true;
          in_obj_target = true;
        } else {
          expect_bind = false;
        }
        continue;
      }
      if (b == '[') {
        uint32_t open_p = c->pos;
        an_skip_balanced(c, '[', ']');
        uint32_t close_p = c->pos <= end ? c->pos : end;
        if (close_p > open_p + 1U) {
          an_collect_pattern_cjs_shadow_span(c, open_p + 1U, close_p - 1U, false, out_shadow, depth + 1U);
        }
        c->pos = close_p;
        expect_bind = false;
        in_obj_target = false;
        continue;
      }
      if (an_at_id_start(c->src, c->pos, end)) {
        uint32_t is = 0, ie = 0;
        an_scan_ident(c, &is, &ie);
        an_str_t id = an_decode_ident_utf8(c, is, ie);
        if (!id.escaped &&
            ((id.len == 6U && memcmp(id.ptr, "public", 6U) == 0) ||
             (id.len == 7U && memcmp(id.ptr, "private", 7U) == 0) ||
             (id.len == 9U && memcmp(id.ptr, "protected", 9U) == 0) ||
             (id.len == 8U && memcmp(id.ptr, "readonly", 8U) == 0) ||
             (id.len == 8U && memcmp(id.ptr, "override", 8U) == 0))) {
          continue;
        }
        an_skip_ws_and_comments(c);
        if (in_obj && !in_obj_target && c->pos < end && c->src[c->pos] == ':') {
          c->pos++;
          expect_bind = true;
          in_obj_target = true;
          continue;
        }
        if (!(id.len == 4U && memcmp(id.ptr, "this", 4U) == 0)) {
          *out_shadow |= an_cjs_bit_for_str(id);
        }
        expect_bind = false;
        in_obj_target = false;
        continue;
      }
    }
    /* Skip `: Type` or `= DefaultExpr` up to `,` at top level of this span */
    if (b == '(') an_skip_balanced(c, '(', ')');
    else if (b == '[') an_skip_balanced(c, '[', ']');
    else if (b == '{') an_skip_balanced(c, '{', '}');
    else if (b == '\'' || b == '"') an_scan_string(c, NULL, NULL);
    else if (b == '`') {
      uint32_t st = c->tmpl_depth, sb = c->brace_depth;
      c->pos++;
      while (an_scan_template_chunk(c, NULL)) {
        while (c->pos < end && c->src[c->pos] != '}') c->pos++;
        if (c->pos < end) c->pos++;
      }
      c->tmpl_depth = st;
      c->brace_depth = sb;
    } else if (b == '<') {
      bool m = false, hi = false, hc = false, ju = false;
      uint32_t te = an_match_type_angle(c, c->pos, false, &m, &hi, &hc, &ju);
      if (te > c->pos && te <= end) c->pos = te;
      else c->pos++;
    } else {
      c->pos++;
    }
    if (c->pos == iter_start) c->pos++;
  }
  c->pos = save;
}

static uint32_t an_compute_arrow_expr_end(an_ctx_t *c, uint32_t body_start);
static uint32_t an_compute_for_stmt_end(an_ctx_t *c, uint32_t for_open_paren, uint8_t *out_for_shadow);
static bool an_is_destructuring_brace_at(an_ctx_t *c, uint32_t brace_pos);

static void an_collect_paren_cjs_shadow(an_ctx_t *c, uint32_t open_paren, uint32_t close_paren, uint8_t *out_shadow) {
  *out_shadow = 0U;
  if (close_paren <= open_paren + 1U) return;
  if (!c->has_u_escape && close_paren - open_paren < 7U) return; /* shorter than `(module)` */
  an_collect_pattern_cjs_shadow_span(c, open_paren + 1U, close_paren - 1U, false, out_shadow, 0U);
}

/* Check whether an identifier `id_s..id_e` (whose canonical name is `require`, `module`, or `exports`)
 * stands in a declaration position (`const`/`let`/`var`/`function`/`class`, single arrow param, or destructuring).
 * Returns true and binds it into `cur_scope` when it is a non-`declare` runtime declaration. */
static bool an_check_local_cjs_decl(an_ctx_t *c, uint32_t id_s, uint32_t id_e) {
  an_scope_pop_expired(c);
  an_str_t name = an_decode_ident_utf8(c, id_s, id_e);
  uint8_t bit = an_cjs_bit_for_str(name);
  if (bit == 0U) return false;

  /* Quick forward check: single-ident arrow `require => ...` or object key `{ require: value }`. */
  uint32_t save = c->pos;
  c->pos = id_e;
  bool nl_after = an_skip_ws_check_nl(c);
  uint32_t after_p = c->pos;
  uint8_t after_b = after_p < c->len ? c->src[after_p] : 0U;
  c->pos = save;

  if (!nl_after && after_b == '=' && after_p + 1U < c->len && c->src[after_p + 1U] == '>') {
    uint32_t sp = c->pos;
    c->pos = after_p + 2U;
    an_skip_ws_and_comments(c);
    uint32_t body_p = c->pos;
    c->pos = sp;
    if (body_p < c->len && c->src[body_p] == '{') {
      c->next_fn_body_brace = body_p;
      c->next_fn_body_shadow = bit;
    } else if (body_p < c->len) {
      uint32_t end_p = an_compute_arrow_expr_end(c, body_p);
      an_scope_t *sc = an_scope_push(c, true, true, bit);
      if (sc) sc->arrow_end_pos = end_p;
    }
    return true;
  }

  uint32_t k = an_skip_ws_and_comments_back(c->src, id_s);
  if (k == 0U) return false;

  /* Direct `function [*] require(...)` or `class require` or `const/let/var require` */
  uint32_t kw_end = k;
  if (kw_end > 0U && c->src[kw_end - 1U] == '*') {
    kw_end = an_skip_ws_and_comments_back(c->src, kw_end - 1U);
  }
  if (an_word_before(c, kw_end, "function", 8U)) {
    uint32_t before_fn = an_skip_ws_and_comments_back(c->src, kw_end - 8U);
    if (an_word_before(c, before_fn, "async", 5U)) {
      before_fn = an_skip_ws_and_comments_back(c->src, before_fn - 5U);
    }
    if (an_word_before(c, before_fn, "declare", 7U)) return true; /* ambient: not CJS call, no runtime shadow */
    /* Bodyless TS overload `function require(id: string): any;` has `;` after return type; check `{` vs `;` */
    uint32_t sp = c->pos;
    c->pos = id_e;
    an_skip_ws_and_comments(c);
    if (c->pos < c->len && c->src[c->pos] == '<') {
      bool m = false, hi = false, hc = false, ju = false;
      uint32_t te = an_match_type_angle(c, c->pos, false, &m, &hi, &hc, &ju);
      if (te > c->pos) { c->pos = te; an_skip_ws_and_comments(c); }
    }
    if (c->pos < c->len && c->src[c->pos] == '(') {
      an_skip_balanced(c, '(', ')');
      an_skip_ws_and_comments(c);
      if (c->pos < c->len && c->src[c->pos] == ':') {
        while (c->pos < c->len && c->src[c->pos] != '{' && c->src[c->pos] != ';' &&
               c->src[c->pos] != '\n' && c->src[c->pos] != '\r') {
          if (c->src[c->pos] == '(') an_skip_balanced(c, '(', ')');
          else if (c->src[c->pos] == '{') break;
          else c->pos++;
        }
      }
    }
    bool has_body = c->pos < c->len && c->src[c->pos] == '{';
    c->pos = sp;
    if (has_body) {
      /* Named function expression (`= function require() {}`) scopes `require` only to its own body! */
      bool is_decl = (before_fn == 0U) || c->src[before_fn - 1U] == ';' || c->src[before_fn - 1U] == '{' ||
                     c->src[before_fn - 1U] == '}' || an_word_before(c, before_fn, "export", 6U) ||
                     an_word_before(c, before_fn, "default", 7U);
      if (!is_decl) {
        uint32_t gap_s = before_fn;
        while (gap_s < kw_end && (c->src[gap_s] != '\n' && c->src[gap_s] != '\r')) gap_s++;
        /* Check if preceded by newline after statement end */
        if (an_span_has_line_break(c->src, before_fn, kw_end - 8U) &&
            c->src[before_fn - 1U] != '=' && c->src[before_fn - 1U] != '(' && c->src[before_fn - 1U] != ',' &&
            c->src[before_fn - 1U] != ':' && c->src[before_fn - 1U] != '?') {
          is_decl = true;
        }
      }
      if (is_decl) an_scope_bind_str(c, c->cur_scope, name, AN_BIND_FN, AN_SH_FN);
      else c->pending_scope_shadow |= bit;
    }
    return true;
  }
  if (an_word_before(c, k, "class", 5U)) {
    uint32_t before_cls = an_skip_ws_and_comments_back(c->src, k - 5U);
    if (an_word_before(c, before_cls, "abstract", 8U)) {
      before_cls = an_skip_ws_and_comments_back(c->src, before_cls - 8U);
    }
    if (!an_word_before(c, before_cls, "declare", 7U)) {
      bool is_decl = (before_cls == 0U) || c->src[before_cls - 1U] == ';' || c->src[before_cls - 1U] == '{' ||
                     c->src[before_cls - 1U] == '}' || an_word_before(c, before_cls, "export", 6U) ||
                     an_word_before(c, before_cls, "default", 7U);
      if (is_decl) an_scope_bind_str(c, c->cur_scope, name, AN_BIND_LEX, AN_SH_CLASS);
      else c->pending_scope_shadow |= bit;
    }
    return true;
  }
  if (an_word_before(c, k, "const", 5U) || an_word_before(c, k, "let", 3U) || an_word_before(c, k, "var", 3U)) {
    bool is_var = an_word_before(c, k, "var", 3U);
    uint32_t kw_len = an_word_before(c, k, "const", 5U) ? 5U : 3U;
    uint32_t before_kw = an_skip_ws_and_comments_back(c->src, k - kw_len);
    if (!an_word_before(c, before_kw, "declare", 7U)) {
      an_scope_bind_str(c, c->cur_scope, name, is_var ? AN_BIND_VAR : AN_BIND_LEX, AN_SH_IDENT);
    }
    return true;
  }

  /* Multi-declarator `const a = 1, require = 2` or destructuring `const { x: [require] } = obj`:
   * Walk backward up to 4096 bytes to the nearest enclosing statement boundary (`;`, `{` of a block, or BOF). */
  uint8_t prev_ch = c->src[k - 1U];
  if (prev_ch == ',' || prev_ch == '{' || prev_ch == '[' || prev_ch == ':' || prev_ch == '.') {
    if (after_b == '(') {
      return false; /* `require("./x")` is a call expression (e.g. inside a computed key), never a binding name */
    }
    if ((prev_ch == '{' || prev_ch == ',') && after_b == ':') {
      return false; /* `{ require: 1 }` is an object/pattern property key, not the bound target */
    }
    uint32_t scan = k;
    uint32_t limit = scan > 4096U ? scan - 4096U : 0U;
    int32_t b_bal = 0, p_bal = 0, k_bal = 0;
    bool saw_comma_since_id = false;
    while (scan > limit) {
      scan = an_skip_ws_and_comments_back(c->src, scan);
      if (scan <= limit) break;
      uint8_t ch = c->src[scan - 1U];
      if (ch == '}') { b_bal++; scan--; continue; }
      if (ch == ')') { p_bal++; scan--; continue; }
      if (ch == ']') { k_bal++; scan--; continue; }
      if (ch == '{') {
        if (b_bal > 0) { b_bal--; scan--; continue; }
        /* Unmatched `{`: could be destructuring pattern `{ require }` or block `{`! */
        uint32_t before_brace = an_skip_ws_and_comments_back(c->src, scan - 1U);
        if (before_brace > 0U && (c->src[before_brace - 1U] == ':' || c->src[before_brace - 1U] == ',' ||
                                  c->src[before_brace - 1U] == '[' ||
                                  an_word_before(c, before_brace, "const", 5U) ||
                                  an_word_before(c, before_brace, "let", 3U) ||
                                  an_word_before(c, before_brace, "var", 3U))) {
          saw_comma_since_id = false;
          scan--;
          continue;
        }
        break;
      }
      if (ch == '[') {
        if (k_bal > 0) { k_bal--; scan--; continue; }
        /* Distinguish array destructuring `[require]` from computed property key `{ [require]: a }` */
        uint32_t before_brk = an_skip_ws_and_comments_back(c->src, scan - 1U);
        if (before_brk > 0U && (c->src[before_brk - 1U] == '{' || c->src[before_brk - 1U] == ',')) {
          uint32_t sp_pos = c->pos;
          c->pos = scan - 1U;
          an_skip_balanced(c, '[', ']');
          an_skip_ws_and_comments(c);
          bool is_computed_key = (c->pos < c->len && c->src[c->pos] == ':');
          c->pos = sp_pos;
          if (is_computed_key) return false;
        }
        saw_comma_since_id = false;
        scan--;
        continue;
      }
      if (ch == '(') {
        if (p_bal > 0) { p_bal--; scan--; continue; }
        /* Could be `for (const ...` or `catch (require)` */
        uint32_t before_p = an_skip_ws_and_comments_back(c->src, scan - 1U);
        if (an_word_before(c, before_p, "catch", 5U)) {
          c->pending_scope_shadow |= bit;
          return true;
        }
        break;
      }
      if (b_bal == 0 && p_bal == 0 && k_bal == 0) {
        if (ch == ';') break;
        if (ch == '=') {
          if (!(scan >= 2U && (c->src[scan - 2U] == '=' || c->src[scan - 2U] == '!' ||
                               c->src[scan - 2U] == '<' || c->src[scan - 2U] == '>'))) {
            /* An `=` before any top-level `,` means this identifier sits inside the current declarator's initializer RHS! */
            if (!saw_comma_since_id) return false;
          }
        }
        if (ch == ',') saw_comma_since_id = true;
        if (an_word_before(c, scan, "const", 5U) ||
            an_word_before(c, scan, "let", 3U) ||
            an_word_before(c, scan, "var", 3U)) {
          bool is_var = an_word_before(c, scan, "var", 3U);
          uint32_t kw_len = an_word_before(c, scan, "const", 5U) ? 5U : 3U;
          uint32_t before_kw = an_skip_ws_and_comments_back(c->src, scan - kw_len);
          if (!an_word_before(c, before_kw, "declare", 7U)) {
            an_scope_bind_str(c, c->cur_scope, name, is_var ? AN_BIND_VAR : AN_BIND_LEX, AN_SH_IDENT);
          }
          return true;
        }
      }
      scan--;
    }
  }
  return false;
}

/* ---- Arena AST Node Allocation & Recursive-Descent / Pratt / TS-Type Parser ---- */

typedef struct {
  an_ctx_t *ctx;
  const uint8_t *src;
  uint32_t pos;
  uint32_t end;
  uint32_t open_ternaries;
  an_str_t enum_self_name;
  bool in_cjs_value;
} an_ast_p_t;

enum {
  AN_PREC_NONE = 0,
  AN_PREC_COMMA = 1,
  AN_PREC_ASSIGN = 2,
  AN_PREC_COND = 3,
  AN_PREC_COAL = 4,
  AN_PREC_OR = 5,
  AN_PREC_AND = 6,
  AN_PREC_BIT_OR = 7,
  AN_PREC_BIT_XOR = 8,
  AN_PREC_BIT_AND = 9,
  AN_PREC_EQ = 10,
  AN_PREC_REL = 11,
  AN_PREC_SHIFT = 12,
  AN_PREC_ADD = 13,
  AN_PREC_MUL = 14,
  AN_PREC_EXP = 15,
  AN_PREC_UNARY = 16,
  AN_PREC_POSTFIX = 17,
};

static inline uint8_t an_eff_max(uint8_t a, uint8_t b)
  _ensures(return >= a && return >= b && (return == a || return == b))
{
  return a >= b ? a : b;
}

static an_ast_node_t *an_ast_new(an_ctx_t *c, uint8_t kind, uint32_t start, uint32_t end,
                                 uint8_t eff, uint16_t shape) {
  an_ast_node_t *nd = (an_ast_node_t *)an_arena_alloc(&c->arena, sizeof(an_ast_node_t), _Alignof(an_ast_node_t));
  if (!nd) {
    c->buf->oom = true;
    return NULL;
  }
  nd->next_sibling = NULL;
  nd->first_child = NULL;
  nd->start = start;
  nd->end = end;
  nd->kind = kind;
  nd->eff = eff;
  nd->shape = shape;
  nd->op = 0;
  return nd;
}

static inline void an_ast_add_child(an_ast_node_t *parent, an_ast_node_t *child) {
  if (!parent || !child) return;
  if (!parent->first_child) {
    parent->first_child = child;
  } else {
    an_ast_node_t *cur = parent->first_child;
    while (cur->next_sibling) cur = cur->next_sibling;
    cur->next_sibling = child;
  }
}

static inline void an_ast_add_top(an_ctx_t *c, an_ast_node_t *node) {
  if (!c->program_ast || !node) return;
  if (!c->program_last_child) {
    c->program_ast->first_child = node;
    c->program_last_child = node;
  } else {
    c->program_last_child->next_sibling = node;
    c->program_last_child = node;
  }
}

static bool an_ast_skip_ws(an_ast_p_t *P) {
  bool nl = false;
  while (P->pos < P->end) {
    uint8_t b = P->src[P->pos];
    if (b == '\n' || b == '\r') { nl = true; P->pos++; continue; }
    if (an_is_ws(b)) { P->pos++; continue; }
    if (b == '/' && P->pos + 1U < P->end) {
      uint8_t n = P->src[P->pos + 1U];
      if (n == '/') {
        P->pos += 2U;
        while (P->pos < P->end && P->src[P->pos] != '\n' && P->src[P->pos] != '\r') {
          if (P->src[P->pos] == 0xE2U && P->pos + 2U < P->end && P->src[P->pos + 1U] == 0x80U &&
              (P->src[P->pos + 2U] == 0xA8U || P->src[P->pos + 2U] == 0xA9U)) {
            P->pos += 3U;
            break;
          }
          P->pos++;
        }
        nl = true;
        continue;
      }
      if (n == '*') {
        uint32_t cs = P->pos + 2U;
        P->pos += 2U;
        while (P->pos + 1U < P->end && !(P->src[P->pos] == '*' && P->src[P->pos + 1U] == '/')) P->pos++;
        P->pos = (P->pos + 1U < P->end) ? (P->pos + 2U) : P->end;
        if (!nl && an_span_has_line_break(P->src, cs, P->pos)) nl = true;
        continue;
      }
    }
    if (b >= 0x80U) {
      uint32_t wl = an_utf8_ws_len(P->src, P->pos, P->end);
      if (wl > 0U) {
        if (wl == 3U && b == 0xE2U && (P->src[P->pos + 2U] == 0xA8U || P->src[P->pos + 2U] == 0xA9U)) nl = true;
        P->pos += wl;
        continue;
      }
    }
    break;
  }
  return nl;
}

static bool an_ast_scan_ident(an_ast_p_t *P, uint32_t *out_s, uint32_t *out_e) {
  if (P->pos >= P->end || !an_at_id_start(P->src, P->pos, P->end)) return false;
  uint32_t s = P->pos;
  P->pos = an_skip_id_parts(P->src, P->pos, P->end, P->end);
  if (out_s) *out_s = s;
  if (out_e) *out_e = P->pos;
  return P->pos > s;
}

static inline bool an_ast_kw_at(const an_ast_p_t *P, uint32_t pos, const char *kw, uint32_t kw_len) {
  if (pos > P->end || kw_len > P->end - pos) return false;
  if (memcmp(P->src + pos, kw, kw_len) != 0) return false;
  if (pos + kw_len < P->end && an_at_id_part(P->src, pos + kw_len, P->end)) return false;
  return true;
}

static bool an_ast_scan_string(an_ast_p_t *P, uint32_t *out_s, uint32_t *out_e) {
  if (P->pos >= P->end) return false;
  uint8_t q = P->src[P->pos];
  if (q != '\'' && q != '"') return false;
  P->pos++;
  uint32_t s = P->pos;
  while (P->pos < P->end) {
    uint8_t b = P->src[P->pos];
    if (b == q) {
      if (out_s) *out_s = s;
      if (out_e) *out_e = P->pos;
      P->pos++;
      return true;
    }
    if (b == '\\') {
      P->pos += (P->pos + 2U < P->end && P->src[P->pos + 1U] == '\r' && P->src[P->pos + 2U] == '\n') ? 3U : 2U;
      if (P->pos > P->end) P->pos = P->end;
      continue;
    }
    if (b == '\n' || b == '\r') {
      if (out_s) *out_s = s;
      if (out_e) *out_e = P->pos;
      return false;
    }
    P->pos++;
  }
  if (out_s) *out_s = s;
  if (out_e) *out_e = P->pos;
  return false;
}

static void an_ast_skip_regex(an_ast_p_t *P) {
  if (P->pos < P->end && P->src[P->pos] == '/') P->pos++;
  bool in_cls = false;
  while (P->pos < P->end) {
    uint8_t b = P->src[P->pos++];
    if (b == '\\') { if (P->pos < P->end) P->pos++; continue; }
    if (b == '[') { in_cls = true; continue; }
    if (b == ']') { in_cls = false; continue; }
    if (b == '/' && !in_cls) {
      while (P->pos < P->end && an_is_id_cont_at(P->src, P->pos, P->end)) P->pos++;
      return;
    }
    if (b == '\n' || b == '\r') return;
    if (b == 0xE2U && P->pos + 1U < P->end && P->src[P->pos] == 0x80U &&
        (P->src[P->pos + 1U] == 0xA8U || P->src[P->pos + 1U] == 0xA9U)) {
      P->pos--;
      return;
    }
  }
}

/* Goal-aware balanced skip inside `[P->pos, P->end)` that respects strings, templates, comments, and regexes! */
static bool an_ast_skip_balanced(an_ast_p_t *P, uint8_t open_ch, uint8_t close_ch) {
  if (P->pos >= P->end || P->src[P->pos] != open_ch) return false;
  if (P->ctx->ast_skip_depth >= AN_AST_MAX_SKIP_DEPTH) {
    /* Too deep to follow: give up on the rest of the span, as the AST parser does at its own limit. */
    P->ctx->has_unknown_effect = true;
    P->pos = P->end;
    return false;
  }
  P->ctx->ast_skip_depth++;
  P->pos++;
  uint32_t depth = 1U;
  bool can_regex = true;
  while (P->pos < P->end && depth > 0U) {
    bool nl = an_ast_skip_ws(P);
    (void)nl;
    if (P->pos >= P->end) break;
    uint8_t b = P->src[P->pos];
    if (b == open_ch) {
      depth++;
      P->pos++;
      can_regex = true;
    } else if (b == close_ch) {
      depth--;
      P->pos++;
      can_regex = false;
    } else if (b == '\'' || b == '"') {
      an_ast_scan_string(P, NULL, NULL);
      can_regex = false;
    } else if (b == '`') {
      P->pos++;
      while (P->pos < P->end) {
        uint8_t tb = P->src[P->pos];
        if (tb == '\\') { P->pos += 2U; if (P->pos > P->end) P->pos = P->end; continue; }
        if (tb == '`') { P->pos++; break; }
        if (tb == '$' && P->pos + 1U < P->end && P->src[P->pos + 1U] == '{') {
          P->pos++; /* at '{' */
          an_ast_skip_balanced(P, '{', '}');
          continue;
        }
        P->pos++;
      }
      can_regex = false;
    } else if (b == '/') {
      if (can_regex) {
        an_ast_skip_regex(P);
        can_regex = false;
      } else {
        P->pos++;
        can_regex = true;
      }
    } else if (b == '(') {
      /* Track control headers `if (...) /re/` inside balanced `{ ... }` bodies! */
      an_ast_skip_balanced(P, '(', ')');
      can_regex = false;
    } else if (b == '{') {
      an_ast_skip_balanced(P, '{', '}');
      can_regex = true;
    } else if (b == '[') {
      an_ast_skip_balanced(P, '[', ']');
      can_regex = false;
    } else if (an_at_id_start(P->src, P->pos, P->end)) {
      uint32_t is = 0, ie = 0;
      an_ast_scan_ident(P, &is, &ie);
      uint32_t il = ie - is;
      if ((il == 2U && memcmp(P->src + is, "if", 2U) == 0) ||
          (il == 3U && memcmp(P->src + is, "for", 3U) == 0) ||
          (il == 5U && memcmp(P->src + is, "while", 5U) == 0) ||
          (il == 4U && memcmp(P->src + is, "with", 4U) == 0)) {
        an_ast_skip_ws(P);
        if (il == 3U && an_ast_kw_at(P, P->pos, "await", 5U)) {
          P->pos += 5U;
          an_ast_skip_ws(P);
        }
        if (P->pos < P->end && P->src[P->pos] == '(') {
          an_ast_skip_balanced(P, '(', ')');
          can_regex = true;
          continue;
        }
      }
      uint8_t cls = an_classify_ident(P->src + is, il);
      can_regex = (cls == PREV_KEYWORD_DIV || cls == PREV_CTRL_KW);
    } else if (b >= '0' && b <= '9') {
      P->pos++;
      while (P->pos < P->end && (an_is_id_cont_at(P->src, P->pos, P->end) || P->src[P->pos] == '.')) P->pos++;
      can_regex = false;
    } else if ((b == '+' || b == '-') && P->pos + 1U < P->end && P->src[P->pos + 1U] == b) {
      P->pos += 2U;
    } else {
      can_regex = (b != ')' && b != ']');
      P->pos++;
    }
  }
  P->ctx->ast_skip_depth--;
  return depth == 0U;
}

static an_ast_node_t *an_ast_parse_expr(an_ast_p_t *P, int min_prec, uint32_t depth);
static an_ast_node_t *an_ast_parse_class(an_ast_p_t *P, uint32_t depth);

/* Parse a TypeScript type expression into an `AN_ND_TYPE_EXPR` AST node.
 * When `stop_before_arrow` is true (arrow return type `: RetType =>`), stops before the outer `=>`
 * while still consuming nested function types `(x: A) => B`! */
static an_ast_node_t *an_ast_parse_ts_type(an_ast_p_t *P, bool stop_before_arrow, uint32_t depth) {
  uint32_t start = P->pos;
  if (depth > AN_AST_MAX_DEPTH || P->ctx->buf->oom) {
    P->pos = P->end;
    return an_ast_new(P->ctx, AN_ND_TYPE_EXPR, start, P->pos, AN_EFF_PURE, AN_SH_PRIM);
  }
  an_ast_skip_ws(P);
  /* Leading union/intersection `| A` or `& A` */
  while (P->pos < P->end && (P->src[P->pos] == '|' || P->src[P->pos] == '&')) {
    P->pos++;
    an_ast_skip_ws(P);
  }

  for (;;) {
    uint32_t seg_guard = P->pos;
    bool parenthesized_head = false;

    /* Prefix type modifiers / operators */
    for (;;) {
      if (an_ast_kw_at(P, P->pos, "readonly", 8U)) { P->pos += 8U; an_ast_skip_ws(P); continue; }
      if (an_ast_kw_at(P, P->pos, "keyof", 5U)) { P->pos += 5U; an_ast_skip_ws(P); continue; }
      if (an_ast_kw_at(P, P->pos, "unique", 6U)) { P->pos += 6U; an_ast_skip_ws(P); continue; }
      if (an_ast_kw_at(P, P->pos, "typeof", 6U)) { P->pos += 6U; an_ast_skip_ws(P); continue; }
      if (an_ast_kw_at(P, P->pos, "infer", 5U)) { P->pos += 5U; an_ast_skip_ws(P); continue; }
      if (an_ast_kw_at(P, P->pos, "asserts", 7U)) { P->pos += 7U; an_ast_skip_ws(P); continue; }
      if (an_ast_kw_at(P, P->pos, "abstract", 8U)) { P->pos += 8U; an_ast_skip_ws(P); continue; }
      if (an_ast_kw_at(P, P->pos, "new", 3U)) { P->pos += 3U; an_ast_skip_ws(P); parenthesized_head = true; continue; }
      break;
    }

    if (P->pos >= P->end) break;
    uint8_t b = P->src[P->pos];

    /* Primary type */
    if (b == '<') {
      /* Generic function type `<T, U>(x: T) => U` */
      bool m = false, hi = false, hc = false, ju = false;
      uint32_t te = an_match_type_angle(P->ctx, P->pos, false, &m, &hi, &hc, &ju);
      if (te > P->pos && te <= P->end) {
        P->pos = te;
        an_ast_skip_ws(P);
        if (P->pos < P->end && P->src[P->pos] == '(') {
          an_ast_skip_balanced(P, '(', ')');
          parenthesized_head = true;
        }
      } else {
        break;
      }
    } else if (b == '(') {
      an_ast_skip_balanced(P, '(', ')');
      parenthesized_head = true;
    } else if (b == '{') {
      an_ast_skip_balanced(P, '{', '}');
    } else if (b == '[') {
      an_ast_skip_balanced(P, '[', ']');
    } else if (b == '\'' || b == '"') {
      an_ast_scan_string(P, NULL, NULL);
    } else if (b == '`') {
      /* Template literal type `` `/${string}` `` */
      P->pos++;
      while (P->pos < P->end) {
        uint8_t tb = P->src[P->pos];
        if (tb == '\\') { P->pos += 2U; if (P->pos > P->end) P->pos = P->end; continue; }
        if (tb == '`') { P->pos++; break; }
        if (tb == '$' && P->pos + 1U < P->end && P->src[P->pos + 1U] == '{') {
          P->pos++;
          an_ast_skip_balanced(P, '{', '}');
          continue;
        }
        P->pos++;
      }
    } else if ((b == '-' || b == '+') && P->pos + 1U < P->end &&
               (P->src[P->pos + 1U] >= '0' && P->src[P->pos + 1U] <= '9')) {
      P->pos += 2U;
      while (P->pos < P->end && (an_is_id_cont_at(P->src, P->pos, P->end) || P->src[P->pos] == '.')) P->pos++;
    } else if (b >= '0' && b <= '9') {
      P->pos++;
      while (P->pos < P->end && (an_is_id_cont_at(P->src, P->pos, P->end) || P->src[P->pos] == '.')) P->pos++;
    } else if (an_at_id_start(P->src, P->pos, P->end)) {
      uint32_t is = 0, ie = 0;
      an_ast_scan_ident(P, &is, &ie);
      if (ie - is == 6U && memcmp(P->src + is, "import", 6U) == 0) {
        an_ast_skip_ws(P);
        if (P->pos < P->end && P->src[P->pos] == '(') an_ast_skip_balanced(P, '(', ')');
      }
    } else {
      break;
    }

    /* Postfix chains: `.Member`, `<TypeArgs>`, `[Index]` (no newline before `[`), `is TargetType` */
    for (;;) {
      uint32_t pre_ws = P->pos;
      bool nl = an_ast_skip_ws(P);
      if (P->pos >= P->end) break;
      uint8_t nb = P->src[P->pos];
      if (nb == '.' && !(P->pos + 1U < P->end && P->src[P->pos + 1U] == '.')) {
        P->pos++;
        an_ast_skip_ws(P);
        an_ast_scan_ident(P, NULL, NULL);
        parenthesized_head = false;
        continue;
      }
      if (!nl && nb == '<' && !(P->pos + 1U < P->end && P->src[P->pos + 1U] == '=')) {
        bool m = false, hi = false, hc = false, ju = false;
        uint32_t te = an_match_type_angle(P->ctx, P->pos, false, &m, &hi, &hc, &ju);
        if (te > P->pos && te <= P->end) {
          P->pos = te;
          parenthesized_head = false;
          continue;
        }
      }
      if (!nl && nb == '[') {
        an_ast_skip_balanced(P, '[', ']');
        parenthesized_head = false;
        continue;
      }
      if (!nl && an_ast_kw_at(P, P->pos, "is", 2U)) {
        P->pos += 2U;
        an_ast_parse_ts_type(P, stop_before_arrow, depth + 1U);
        parenthesized_head = false;
        break;
      }
      if (parenthesized_head && nb == '=' && P->pos + 1U < P->end && P->src[P->pos + 1U] == '>') {
        /* Function type `(a: A) => RetType` */
        P->pos += 2U;
        an_ast_parse_ts_type(P, stop_before_arrow, depth + 1U);
        parenthesized_head = false;
        break;
      }
      P->pos = pre_ws;
      break;
    }

    /* Infix type operators: `|`, `&`, or conditional `extends Check ? TrueType : FalseType` */
    uint32_t pre_op = P->pos;
    bool nl_op = an_ast_skip_ws(P);
    if (P->pos >= P->end) break;
    uint8_t ob = P->src[P->pos];
    if (stop_before_arrow && ob == '=' && P->pos + 1U < P->end && P->src[P->pos + 1U] == '>') {
      P->pos = pre_op;
      break;
    }
    if ((ob == '|' || ob == '&') && !(P->pos + 1U < P->end && (P->src[P->pos + 1U] == ob || P->src[P->pos + 1U] == '='))) {
      P->pos++;
      an_ast_skip_ws(P);
      continue;
    }
    if (!nl_op && an_ast_kw_at(P, P->pos, "extends", 7U)) {
      P->pos += 7U;
      an_ast_parse_ts_type(P, stop_before_arrow, depth + 1U);
      uint32_t pre_q = P->pos;
      an_ast_skip_ws(P);
      if (P->pos < P->end && P->src[P->pos] == '?') {
        P->pos++;
        an_ast_parse_ts_type(P, stop_before_arrow, depth + 1U);
        an_ast_skip_ws(P);
        if (P->pos < P->end && P->src[P->pos] == ':') {
          P->pos++;
          an_ast_parse_ts_type(P, stop_before_arrow, depth + 1U);
        }
      } else {
        P->pos = pre_q;
      }
      break;
    }
    P->pos = pre_op;
    if (P->pos == seg_guard) break;
    break;
  }
  return an_ast_new(P->ctx, AN_ND_TYPE_EXPR, start, P->pos, AN_EFF_PURE, AN_SH_PRIM);
}

/* Check whether `(` at `open_paren` inside `P` has a parameter type `:` or empty `()` so `: RetType =>`
 * is unambiguous even inside a conditional consequent. */
static bool an_ast_paren_has_ts_param_hint(an_ast_p_t *P, uint32_t open_paren, uint32_t close_paren) {
  uint32_t save = P->pos;
  P->pos = open_paren + 1U;
  an_ast_skip_ws(P);
  if (P->pos + 1U >= close_paren) {
    P->pos = save;
    return true; /* `()` empty parameter list cannot be a JS parenthesized expression! */
  }
  bool hint = false;
  while (P->pos + 1U < close_paren) {
    uint8_t b = P->src[P->pos];
    if (b == ':') { hint = true; break; }
    if (b == '?' && P->pos + 2U < close_paren) {
      uint32_t t = P->pos + 1U;
      while (t + 1U < close_paren && an_is_ws(P->src[t])) t++;
      if (P->src[t] == ':' || P->src[t] == ',' || P->src[t] == ')' || P->src[t] == '=') { hint = true; break; }
    }
    if (b == '(') an_ast_skip_balanced(P, '(', ')');
    else if (b == '[') an_ast_skip_balanced(P, '[', ']');
    else if (b == '{') an_ast_skip_balanced(P, '{', '}');
    else if (b == '\'' || b == '"') an_ast_scan_string(P, NULL, NULL);
    else P->pos++;
  }
  P->pos = save;
  return hint;
}

/* Try to match `(params) [: RetType] =>` starting at `open_paren`. If matched, advances `P->pos`
 * right past `=>` and returns true; otherwise restores `P->pos` and returns false. */
static bool an_ast_try_arrow_head_from_paren(an_ast_p_t *P) {
  uint32_t save = P->pos;
  if (P->pos >= P->end || P->src[P->pos] != '(') return false;
  uint32_t open_p = P->pos;
  if (!an_ast_skip_balanced(P, '(', ')')) {
    P->pos = save;
    return false;
  }
  uint32_t close_p = P->pos;
  bool nl = an_ast_skip_ws(P);
  if (!nl && P->pos + 1U < P->end && P->src[P->pos] == '=' && P->src[P->pos + 1U] == '>') {
    P->pos += 2U;
    return true;
  }
  if (!P->ctx->plain_js && P->pos < P->end && P->src[P->pos] == ':' &&
      (P->open_ternaries == 0U || an_ast_paren_has_ts_param_hint(P, open_p, close_p))) {
    P->pos++;
    an_ast_parse_ts_type(P, /*stop_before_arrow=*/true, 1U);
    an_ast_skip_ws(P);
    if (P->pos + 1U < P->end && P->src[P->pos] == '=' && P->src[P->pos + 1U] == '>') {
      P->pos += 2U;
      return true;
    }
  }
  P->pos = save;
  return false;
}

static void an_ast_skip_arrow_body(an_ast_p_t *P, uint32_t depth, bool *out_is_block) {
  an_ast_skip_ws(P);
  if (P->pos < P->end && P->src[P->pos] == '{') {
    if (out_is_block) *out_is_block = true;
    an_ast_skip_balanced(P, '{', '}');
  } else {
    if (out_is_block) *out_is_block = false;
    uint32_t saved_tern = P->open_ternaries;
    P->open_ternaries = 0U;
    bool deferred = P->ctx->deferred_read;
    P->ctx->deferred_read = true;
    (void)an_ast_parse_expr(P, AN_PREC_ASSIGN, depth + 1U);
    P->ctx->deferred_read = deferred;
    P->open_ternaries = saved_tern;
  }
}

static void an_ast_skip_jsx_element(an_ast_p_t *P, uint32_t depth) {
  if (depth > AN_AST_MAX_DEPTH || P->pos >= P->end || P->src[P->pos] != '<') return;
  P->pos++; /* consume '<' */
  uint32_t tag_depth = 0U;
  for (;;) {
    /* Scan opening tag attributes */
    bool self_close = false;
    while (P->pos < P->end) {
      uint8_t b = P->src[P->pos];
      if (b == '{') {
        an_ast_skip_balanced(P, '{', '}');
        continue;
      }
      if (b == '\'' || b == '"') {
        an_ast_scan_string(P, NULL, NULL);
        continue;
      }
      if (b == '/' && P->pos + 1U < P->end && P->src[P->pos + 1U] == '>') {
        P->pos += 2U;
        self_close = true;
        break;
      }
      if (b == '>') {
        P->pos++;
        tag_depth++;
        break;
      }
      P->pos++;
    }
    if (self_close && tag_depth == 0U) return;

    /* Scan JSX children until tag_depth returns to 0 */
    while (P->pos < P->end && tag_depth > 0U) {
      uint8_t cb = P->src[P->pos];
      if (cb == '{') {
        an_ast_skip_balanced(P, '{', '}');
        continue;
      }
      if (cb == '<') {
        if (P->pos + 1U < P->end && P->src[P->pos + 1U] == '/') {
          P->pos += 2U;
          while (P->pos < P->end && P->src[P->pos] != '>') P->pos++;
          if (P->pos < P->end) P->pos++;
          tag_depth--;
          continue;
        }
        /* Nested opening JSX tag */
        P->pos++;
        break;
      }
      P->pos++;
    }
    if (tag_depth == 0U || P->pos >= P->end) return;
  }
}

/* Parse ObjectLiteral `{ ... }` into `AN_ND_EXPR_OBJECT` with canonical `\uXXXX`/string conversion-hook checks! */
static an_ast_node_t *an_ast_parse_object_lit(an_ast_p_t *P, uint32_t depth) {
  uint32_t start = P->pos;
  if (P->pos < P->end && P->src[P->pos] == '{') P->pos++;
  uint8_t eff = AN_EFF_PURE;
  bool has_hook = false;
  bool closed = false;
  uint32_t saved_tern = P->open_ternaries;
  P->open_ternaries = 0U;

  while (P->pos < P->end && !P->ctx->buf->oom) {
    uint32_t iter_guard = P->pos;
    an_ast_skip_ws(P);
    if (P->pos >= P->end) break;
    if (P->src[P->pos] == '}') {
      P->pos++;
      closed = true;
      break;
    }
    if (P->src[P->pos] == ',') {
      P->pos++;
      continue;
    }
    /* Spread `{ ...expr }` */
    if (P->pos + 2U < P->end && P->src[P->pos] == '.' && P->src[P->pos + 1U] == '.' && P->src[P->pos + 2U] == '.') {
      P->pos += 3U;
      an_ast_node_t *sp = an_ast_parse_expr(P, AN_PREC_ASSIGN, depth + 1U);
      eff = an_eff_max(eff, an_eff_max(sp ? sp->eff : AN_EFF_UNKNOWN, AN_EFF_UNKNOWN));
      has_hook = true;
      an_ast_skip_ws(P);
      if (P->pos < P->end && P->src[P->pos] == ',') P->pos++;
      continue;
    }

    /* Optional method/accessor modifiers: `async`, `get`, `set`, `*` */
    bool is_accessor = false;
    bool is_method_mod = false;
    if (P->src[P->pos] == '*') {
      P->pos++;
      is_method_mod = true;
      an_ast_skip_ws(P);
    } else if (an_ast_kw_at(P, P->pos, "async", 5U) ||
               an_ast_kw_at(P, P->pos, "get", 3U) ||
               an_ast_kw_at(P, P->pos, "set", 3U)) {
      uint32_t mod_s = P->pos;
      uint32_t mod_len = (P->src[mod_s] == 'a') ? 5U : 3U;
      bool was_acc = (mod_len == 3U);
      P->pos += mod_len;
      bool nl = an_ast_skip_ws(P);
      /* Only a modifier when NOT followed directly by `:`, `(`, `<`, `,`, `}` (and no newline after `async`) */
      uint8_t nx = P->pos < P->end ? P->src[P->pos] : 0U;
      if ((mod_len == 5U && nl) || nx == ':' || nx == '(' || nx == '<' || nx == ',' || nx == '}' || nx == 0U) {
        P->pos = mod_s;
      } else {
        is_accessor = was_acc;
        is_method_mod = !was_acc;
        if (P->pos < P->end && P->src[P->pos] == '*') {
          P->pos++;
          an_ast_skip_ws(P);
        }
      }
    }

    /* Property key: `[computed]`, `'str'`, `123`, or IdentifierName */
    an_str_t key_str = { NULL, 0U, false };
    bool key_is_ident = false;
    if (P->pos < P->end && P->src[P->pos] == '[') {
      P->pos++;
      an_ast_skip_ws(P);
      /* Check simple string literal key `["k"]` */
      uint32_t save_k = P->pos, ks = 0, ke = 0;
      bool simple_str = false;
      if (P->pos < P->end && (P->src[P->pos] == '\'' || P->src[P->pos] == '"') && an_ast_scan_string(P, &ks, &ke)) {
        an_ast_skip_ws(P);
        if (P->pos < P->end && P->src[P->pos] == ']') {
          P->pos++;
          key_str = an_decode_str_utf8(P->ctx, ks, ke);
          simple_str = true;
        }
      }
      if (!simple_str) {
        P->pos = save_k;
        an_ast_node_t *ke_nd = an_ast_parse_expr(P, AN_PREC_COMMA, depth + 1U);
        eff = an_eff_max(eff, an_eff_max(ke_nd ? ke_nd->eff : AN_EFF_UNKNOWN, AN_EFF_UNKNOWN));
        has_hook = true;
        an_ast_skip_ws(P);
        if (P->pos < P->end && P->src[P->pos] == ']') P->pos++;
      }
    } else if (P->pos < P->end && (P->src[P->pos] == '\'' || P->src[P->pos] == '"')) {
      uint32_t ks = 0, ke = 0;
      if (!an_ast_scan_string(P, &ks, &ke)) { eff = an_eff_max(eff, AN_EFF_UNKNOWN); break; }
      key_str = an_decode_str_utf8(P->ctx, ks, ke);
    } else if (P->pos < P->end && P->src[P->pos] >= '0' && P->src[P->pos] <= '9') {
      P->pos++;
      while (P->pos < P->end && (an_is_id_cont_at(P->src, P->pos, P->end) || P->src[P->pos] == '.')) P->pos++;
    } else if (P->pos < P->end && an_at_id_start(P->src, P->pos, P->end)) {
      uint32_t ks = 0, ke = 0;
      an_ast_scan_ident(P, &ks, &ke);
      key_str = an_decode_ident_utf8(P->ctx, ks, ke);
      key_is_ident = true;
    } else {
      P->pos++;
      eff = an_eff_max(eff, AN_EFF_UNKNOWN);
      continue;
    }

    if (key_str.ptr && an_is_hook_key(key_str)) {
      has_hook = true;
      eff = an_eff_max(eff, AN_EFF_UNKNOWN);
    }
    if (is_accessor) has_hook = true;

    an_ast_skip_ws(P);
    if (P->pos < P->end && P->src[P->pos] == ':') {
      P->pos++;
      if (key_str.ptr && key_str.len == 9U && memcmp(key_str.ptr, "__proto__", 9U) == 0) {
        has_hook = true;
      }
      an_ast_node_t *val = an_ast_parse_expr(P, AN_PREC_ASSIGN, depth + 1U);
      if (val) eff = an_eff_max(eff, val->eff);
    } else if (P->pos < P->end && (P->src[P->pos] == '(' || P->src[P->pos] == '<' || is_method_mod || is_accessor)) {
      /* Method or accessor definition `m<T>(params): Ret { body }` */
      if (P->src[P->pos] == '<') {
        bool m = false, hi = false, hc = false, ju = false;
        uint32_t te = an_match_type_angle(P->ctx, P->pos, false, &m, &hi, &hc, &ju);
        if (te > P->pos && te <= P->end) { P->pos = te; an_ast_skip_ws(P); }
      }
      if (P->pos < P->end && P->src[P->pos] == '(') {
        an_ast_skip_balanced(P, '(', ')');
        an_ast_skip_ws(P);
      }
      if (!P->ctx->plain_js && P->pos < P->end && P->src[P->pos] == ':') {
        P->pos++;
        an_ast_parse_ts_type(P, false, depth + 1U);
        an_ast_skip_ws(P);
      }
      if (P->pos < P->end && P->src[P->pos] == '{') {
        if (!an_ast_skip_balanced(P, '{', '}')) eff = an_eff_max(eff, AN_EFF_UNKNOWN);
      }
    } else if (key_is_ident) {
      an_scope_bind_str(P->ctx, P->ctx->root_scope, key_str, AN_READ_NOW, AN_SH_IDENT);
    }
    an_ast_skip_ws(P);
    if (P->pos < P->end && P->src[P->pos] == ',') P->pos++;
    if (P->pos == iter_guard) P->pos++;
  }

  P->open_ternaries = saved_tern;
  if (!closed) eff = an_eff_max(eff, AN_EFF_UNKNOWN);
  return an_ast_new(P->ctx, AN_ND_EXPR_OBJECT, start, P->pos, eff,
                    has_hook ? AN_SH_HOOK_OBJ : AN_SH_PLAIN_OBJ);
}

/* Parse ClassDeclaration / ClassExpression into `AN_ND_CLASS_DECL` / `AN_ND_EXPR_CLASS`. */
static an_ast_node_t *an_ast_parse_class(an_ast_p_t *P, uint32_t depth) {
  uint32_t start = P->pos;
  if (depth > AN_AST_MAX_DEPTH || P->ctx->buf->oom) {
    P->pos = P->end;
    return an_ast_new(P->ctx, AN_ND_EXPR_CLASS, start, P->pos, AN_EFF_UNKNOWN, AN_SH_CLASS);
  }
  uint8_t eff = AN_EFF_PURE;
  an_ast_skip_ws(P);
  while (P->pos < P->end && P->src[P->pos] == '@') {
    eff = AN_EFF_EFFECTFUL;
    P->pos++;
    (void)an_ast_parse_expr(P, AN_PREC_POSTFIX, depth + 1U);
    an_ast_skip_ws(P);
  }
  if (an_ast_kw_at(P, P->pos, "abstract", 8U)) {
    P->pos += 8U;
    an_ast_skip_ws(P);
  }
  if (an_ast_kw_at(P, P->pos, "class", 5U)) {
    P->pos += 5U;
    an_ast_skip_ws(P);
  }
  /* Optional class name (when not `extends` or `implements`) */
  uint32_t name_start = 0U, name_end = 0U;
  if (P->pos < P->end && an_at_id_start(P->src, P->pos, P->end) &&
      !an_ast_kw_at(P, P->pos, "extends", 7U) && !an_ast_kw_at(P, P->pos, "implements", 10U)) {
    an_ast_scan_ident(P, &name_start, &name_end);
    an_ast_skip_ws(P);
  }
  /* Optional `<TypeParams>` */
  if (!P->ctx->plain_js && P->pos < P->end && P->src[P->pos] == '<') {
    bool m = false, hi = false, hc = false, ju = false;
    uint32_t te = an_match_type_angle(P->ctx, P->pos, false, &m, &hi, &hc, &ju);
    if (te > P->pos && te <= P->end) { P->pos = te; an_ast_skip_ws(P); }
  }
  /* Optional `extends HeritageExpr` */
  if (an_ast_kw_at(P, P->pos, "extends", 7U)) {
    P->pos += 7U;
    an_ast_node_t *base = an_ast_parse_expr(P, AN_PREC_POSTFIX, depth + 1U);
    eff = an_eff_max(eff, an_eff_max(base ? base->eff : AN_EFF_UNKNOWN, AN_EFF_UNKNOWN));
    an_ast_skip_ws(P);
    if (!P->ctx->plain_js && P->pos < P->end && P->src[P->pos] == '<') {
      bool m = false, hi = false, hc = false, ju = false;
      uint32_t te = an_match_type_angle(P->ctx, P->pos, false, &m, &hi, &hc, &ju);
      if (te > P->pos && te <= P->end) { P->pos = te; an_ast_skip_ws(P); }
    }
  }
  /* Optional `implements T1, T2` */
  if (!P->ctx->plain_js && an_ast_kw_at(P, P->pos, "implements", 10U)) {
    P->pos += 10U;
    for (;;) {
      an_ast_parse_ts_type(P, false, depth + 1U);
      an_ast_skip_ws(P);
      if (P->pos < P->end && P->src[P->pos] == ',') { P->pos++; continue; }
      break;
    }
  }

  an_ast_skip_ws(P);
  if (P->pos >= P->end || P->src[P->pos] != '{') {
    eff = an_eff_max(eff, AN_EFF_UNKNOWN);
    return an_ast_new(P->ctx, AN_ND_EXPR_CLASS, start, P->pos, eff, AN_SH_CLASS);
  }
  P->pos++; /* consume '{' */
  bool closed = false;

  while (P->pos < P->end && !P->ctx->buf->oom) {
    uint32_t iter_guard = P->pos;
    an_ast_skip_ws(P);
    if (P->pos >= P->end) break;
    uint8_t mb = P->src[P->pos];
    if (mb == '}') { P->pos++; closed = true; break; }
    if (mb == ';') { P->pos++; continue; }

    while (P->pos < P->end && P->src[P->pos] == '@') {
      eff = AN_EFF_EFFECTFUL;
      P->pos++;
      (void)an_ast_parse_expr(P, AN_PREC_POSTFIX, depth + 1U);
      an_ast_skip_ws(P);
    }
    if (P->pos >= P->end || P->src[P->pos] == '}') continue;

    /* Check `static { ... }` block vs member modifiers */
    bool is_static = false;
    bool is_declare = false;
    bool is_abstract = false;
    for (;;) {
      an_ast_skip_ws(P);
      if (P->pos >= P->end) break;
      if (P->src[P->pos] == '*') { P->pos++; continue; }
      uint32_t ms = P->pos;
      uint32_t mlen = 0;
      bool mod_static = false, mod_decl = false, mod_abs = false;
      if (an_ast_kw_at(P, ms, "static", 6U)) { mlen = 6U; mod_static = true; }
      else if (an_ast_kw_at(P, ms, "public", 6U) || an_ast_kw_at(P, ms, "get", 3U) || an_ast_kw_at(P, ms, "set", 3U)) {
        mlen = (P->src[ms] == 'p') ? 6U : 3U;
      } else if (an_ast_kw_at(P, ms, "private", 7U) || an_ast_kw_at(P, ms, "declare", 7U)) {
        mlen = 7U;
        mod_decl = (P->src[ms] == 'd');
      } else if (an_ast_kw_at(P, ms, "protected", 9U)) { mlen = 9U; }
      else if (an_ast_kw_at(P, ms, "readonly", 8U) || an_ast_kw_at(P, ms, "override", 8U) ||
               an_ast_kw_at(P, ms, "abstract", 8U) || an_ast_kw_at(P, ms, "accessor", 8U)) {
        mlen = 8U;
        mod_abs = (P->src[ms] == 'a' && P->src[ms + 1U] == 'b');
      } else if (an_ast_kw_at(P, ms, "async", 5U)) { mlen = 5U; }
      else break;

      P->pos = ms + mlen;
      bool nl = an_ast_skip_ws(P);
      uint8_t nx = P->pos < P->end ? P->src[P->pos] : 0U;
      if (mod_static && nx == '{') {
        /* `static { ... }` initialization block */
        eff = AN_EFF_EFFECTFUL;
        an_ast_skip_balanced(P, '{', '}');
        goto next_member;
      }
      /* If followed by `(`, `<`, `:`, `?`, `!`, `=`, `;`, `}`, or newline before field end, this word IS the member name! */
      if (nx == '(' || nx == '<' || nx == ':' || nx == '?' || nx == '!' || nx == '=' || nx == ';' || nx == '}' || nx == 0U ||
          (nl && nx != '[' && nx != '#' && nx != '*' && !an_at_id_start(P->src, P->pos, P->end) && nx != '\'' && nx != '"')) {
        P->pos = ms;
        break;
      }
      if (mod_static) is_static = true;
      if (mod_decl) is_declare = true;
      if (mod_abs) is_abstract = true;
    }

    an_ast_skip_ws(P);
    if (P->pos >= P->end || P->src[P->pos] == '}') continue;

    /* Member key: `[computed]`, `#priv`, `'str'`, `123`, or `ident` */
    if (P->src[P->pos] == '[') {
      P->pos++;
      an_ast_node_t *ck = an_ast_parse_expr(P, AN_PREC_COMMA, depth + 1U);
      if (!is_declare) {
        eff = an_eff_max(eff, an_eff_max(ck ? ck->eff : AN_EFF_UNKNOWN, AN_EFF_UNKNOWN));
      }
      an_ast_skip_ws(P);
      if (P->pos < P->end && P->src[P->pos] == ']') P->pos++;
    } else if (P->src[P->pos] == '#') {
      P->pos++;
      an_ast_scan_ident(P, NULL, NULL);
    } else if (P->src[P->pos] == '\'' || P->src[P->pos] == '"') {
      an_ast_scan_string(P, NULL, NULL);
    } else if (P->src[P->pos] >= '0' && P->src[P->pos] <= '9') {
      P->pos++;
      while (P->pos < P->end && (an_is_id_cont_at(P->src, P->pos, P->end) || P->src[P->pos] == '.')) P->pos++;
    } else if (an_at_id_start(P->src, P->pos, P->end)) {
      an_ast_scan_ident(P, NULL, NULL);
    } else {
      P->pos++;
      eff = an_eff_max(eff, AN_EFF_UNKNOWN);
      continue;
    }

    /* Optional `?` or `!` on member */
    an_ast_skip_ws(P);
    while (P->pos < P->end && (P->src[P->pos] == '?' || P->src[P->pos] == '!')) {
      P->pos++;
      an_ast_skip_ws(P);
    }

    /* Method `<T>(params)[: Ret] { body }` vs Field `[: Type] [= InitExpr]` */
    if (P->pos < P->end && P->src[P->pos] == '<') {
      bool m = false, hi = false, hc = false, ju = false;
      uint32_t te = an_match_type_angle(P->ctx, P->pos, false, &m, &hi, &hc, &ju);
      if (te > P->pos && te <= P->end) { P->pos = te; an_ast_skip_ws(P); }
    }
    if (P->pos < P->end && P->src[P->pos] == '(') {
      /* Method or constructor (static or instance: defining a method has no runtime effect!) */
      an_ast_skip_balanced(P, '(', ')');
      an_ast_skip_ws(P);
      if (!P->ctx->plain_js && P->pos < P->end && P->src[P->pos] == ':') {
        P->pos++;
        an_ast_parse_ts_type(P, false, depth + 1U);
        an_ast_skip_ws(P);
      }
      if (P->pos < P->end && P->src[P->pos] == '{') {
        if (!an_ast_skip_balanced(P, '{', '}')) eff = an_eff_max(eff, AN_EFF_UNKNOWN);
      } else if (P->pos < P->end && P->src[P->pos] == ';') {
        P->pos++;
      }
    } else {
      /* Class field */
      if (!P->ctx->plain_js && P->pos < P->end && P->src[P->pos] == ':') {
        P->pos++;
        an_ast_parse_ts_type(P, false, depth + 1U);
        an_ast_skip_ws(P);
      }
      if (P->pos < P->end && P->src[P->pos] == '=' &&
          !(P->pos + 1U < P->end && P->src[P->pos + 1U] == '=')) {
        P->pos++;
        bool deferred = P->ctx->deferred_read;
        uint32_t outer_count = P->ctx->static_class_count;
        if (is_static && name_end > name_start && outer_count < AN_AST_MAX_DEPTH) {
          P->ctx->static_class_names[outer_count] = an_decode_ident_utf8(P->ctx, name_start, name_end);
          P->ctx->static_class_count++;
        }
        P->ctx->deferred_read = deferred || !is_static;
        an_ast_node_t *finit = an_ast_parse_expr(P, AN_PREC_ASSIGN, depth + 1U);
        P->ctx->deferred_read = deferred;
        P->ctx->static_class_count = outer_count;
        if (is_static && !is_declare && !is_abstract) {
          eff = an_eff_max(eff, an_eff_max(finit ? finit->eff : AN_EFF_UNKNOWN, AN_EFF_UNKNOWN));
        }
      } else if (is_static && !is_declare && !is_abstract) {
        eff = an_eff_max(eff, AN_EFF_UNKNOWN);
      }
      an_ast_skip_ws(P);
      if (P->pos < P->end && P->src[P->pos] == ';') P->pos++;
    }

  next_member:
    if (P->pos == iter_guard) P->pos++;
  }

  if (!closed) eff = an_eff_max(eff, AN_EFF_UNKNOWN);
  /* Only an_flush_top_class parses a declaration at depth zero. */
  if (closed && depth == 0U && name_end > name_start) {
    an_scope_bind_raw(P->ctx, P->ctx->root_scope, name_start, name_end, AN_INIT_LEXICAL, AN_SH_CLASS);
  }
  return an_ast_new(P->ctx, AN_ND_EXPR_CLASS, start, P->pos, eff, AN_SH_CLASS);
}

/* Both scanners must leave the member dot after a decimal point, exponent, radix literal or BigInt. */
#define AN_SCAN_NUMBER(bytes, cursor, limit) do { \
  uint32_t qnum = (cursor); \
  uint32_t radix = 10U; \
  if ((bytes)[qnum] == '0' && qnum + 1U < (limit)) { \
    uint8_t prefix = (bytes)[qnum + 1U] | 32U; \
    if (prefix == 'x') radix = 16U; \
    else if (prefix == 'o') radix = 8U; \
    else if (prefix == 'b') radix = 2U; \
    if (radix != 10U) qnum += 2U; \
  } \
  while (qnum < (limit) && ((bytes)[qnum] == '_' || an_hex_digit((bytes)[qnum]) < radix)) qnum++; \
  bool integer = true; \
  if (radix == 10U && qnum < (limit) && (bytes)[qnum] == '.') { \
    integer = false; \
    qnum++; \
    while (qnum < (limit) && ((bytes)[qnum] == '_' || an_hex_digit((bytes)[qnum]) < 10U)) qnum++; \
  } \
  if (radix == 10U && qnum < (limit) && ((bytes)[qnum] | 32U) == 'e') { \
    integer = false; \
    qnum++; \
    if (qnum < (limit) && ((bytes)[qnum] == '+' || (bytes)[qnum] == '-')) qnum++; \
    while (qnum < (limit) && ((bytes)[qnum] == '_' || an_hex_digit((bytes)[qnum]) < 10U)) qnum++; \
  } \
  if (integer && qnum < (limit) && (bytes)[qnum] == 'n') qnum++; \
  (cursor) = qnum; \
} while (0)

/* Full Pratt Expression AST Parser & Value-Shape / Side-Effect Evaluator */
static an_ast_node_t *an_ast_parse_expr(an_ast_p_t *P, int min_prec, uint32_t depth) {
  uint32_t start = P->pos;
  if (depth > AN_AST_MAX_DEPTH || P->ctx->buf->oom) {
    P->pos = P->end;
    return an_ast_new(P->ctx, AN_ND_EXPR_IDENT, start, P->pos, AN_EFF_UNKNOWN, AN_SH_NON_PRIM);
  }
  an_ast_skip_ws(P);
  if (P->pos >= P->end) {
    return an_ast_new(P->ctx, AN_ND_EXPR_IDENT, start, P->pos, AN_EFF_UNKNOWN, AN_SH_IDENT);
  }

  an_ast_node_t *lhs = NULL;
  bool lhs_is_arrow_block = false;
  bool lhs_is_postfix = false;
  uint8_t b = P->src[P->pos];
  uint32_t tok_s = P->pos;

  /* ---- Prefix (`nud`) ---- */
  if (b == '\'' || b == '"') {
    bool ok = an_ast_scan_string(P, NULL, NULL);
    lhs = an_ast_new(P->ctx, AN_ND_EXPR_LIT, tok_s, P->pos, ok ? AN_EFF_PURE : AN_EFF_UNKNOWN, AN_SH_STRING);
  } else if ((b >= '0' && b <= '9') ||
             (b == '.' && P->pos + 1U < P->end && P->src[P->pos + 1U] >= '0' && P->src[P->pos + 1U] <= '9')) {
    AN_SCAN_NUMBER(P->src, P->pos, P->end);
    bool is_bi = P->src[P->pos - 1U] == 'n';
    lhs = an_ast_new(P->ctx, AN_ND_EXPR_LIT, tok_s, P->pos, AN_EFF_PURE, is_bi ? AN_SH_BIGINT : AN_SH_PRIM);
  } else if (b == '`') {
    P->pos++;
    uint8_t teff = AN_EFF_PURE;
    bool closed = false;
    while (P->pos < P->end) {
      uint8_t tb = P->src[P->pos];
      if (tb == '\\') {
        P->pos += 2U;
        if (P->pos > P->end) P->pos = P->end;
        continue;
      }
      if (tb == '`') {
        P->pos++;
        closed = true;
        break;
      }
      if (tb == '$' && P->pos + 1U < P->end && P->src[P->pos + 1U] == '{') {
        P->pos += 2U;
        uint32_t st = P->open_ternaries;
        P->open_ternaries = 0U;
        an_ast_node_t *sub = an_ast_parse_expr(P, AN_PREC_COMMA, depth + 1U);
        P->open_ternaries = st;
        if (sub) {
          teff = an_eff_max(teff, sub->eff);
          if ((sub->shape & AN_SH_NON_PRIM) != 0U) teff = an_eff_max(teff, AN_EFF_UNKNOWN);
        }
        an_ast_skip_ws(P);
        if (P->pos < P->end && P->src[P->pos] == '}') P->pos++;
        continue;
      }
      P->pos++;
    }
    if (!closed) teff = an_eff_max(teff, AN_EFF_UNKNOWN);
    lhs = an_ast_new(P->ctx, AN_ND_EXPR_TEMPLATE, tok_s, P->pos, teff, AN_SH_STRING);
  } else if (b == '/') {
    an_ast_skip_regex(P);
    lhs = an_ast_new(P->ctx, AN_ND_EXPR_LIT, tok_s, P->pos, AN_EFF_PURE, AN_SH_PLAIN_OBJ);
  } else if (b == '[') {
    P->pos++;
    uint8_t aeff = AN_EFF_PURE;
    bool closed = false;
    uint32_t st = P->open_ternaries;
    P->open_ternaries = 0U;
    while (P->pos < P->end && !P->ctx->buf->oom) {
      uint32_t ig = P->pos;
      an_ast_skip_ws(P);
      if (P->pos >= P->end) break;
      if (P->src[P->pos] == ']') { P->pos++; closed = true; break; }
      if (P->src[P->pos] == ',') { P->pos++; continue; }
      bool spread = (P->pos + 2U < P->end && P->src[P->pos] == '.' &&
                     P->src[P->pos + 1U] == '.' && P->src[P->pos + 2U] == '.');
      if (spread) P->pos += 3U;
      an_ast_node_t *el = an_ast_parse_expr(P, AN_PREC_ASSIGN, depth + 1U);
      if (el) aeff = an_eff_max(aeff, el->eff);
      if (spread) aeff = an_eff_max(aeff, AN_EFF_UNKNOWN);
      an_ast_skip_ws(P);
      if (P->pos < P->end && P->src[P->pos] == ',') P->pos++;
      if (P->pos == ig) P->pos++;
    }
    P->open_ternaries = st;
    if (!closed) aeff = an_eff_max(aeff, AN_EFF_UNKNOWN);
    lhs = an_ast_new(P->ctx, AN_ND_EXPR_ARRAY, tok_s, P->pos, aeff, AN_SH_ARRAY);
  } else if (b == '{') {
    lhs = an_ast_parse_object_lit(P, depth + 1U);
  } else if (b == '(') {
    if (an_ast_try_arrow_head_from_paren(P)) {
      an_ast_skip_arrow_body(P, depth, &lhs_is_arrow_block);
      lhs = an_ast_new(P->ctx, AN_ND_EXPR_FN, tok_s, P->pos, AN_EFF_PURE, AN_SH_FN);
    } else {
      P->pos++;
      uint32_t st = P->open_ternaries;
      P->open_ternaries = 0U;
      an_ast_node_t *inner = an_ast_parse_expr(P, AN_PREC_COMMA, depth + 1U);
      P->open_ternaries = st;
      an_ast_skip_ws(P);
      if (P->pos < P->end && P->src[P->pos] == ')') P->pos++;
      lhs = inner ? inner : an_ast_new(P->ctx, AN_ND_EXPR_IDENT, tok_s, P->pos, AN_EFF_UNKNOWN, AN_SH_IDENT);
    }
  } else if (b == '@') {
    lhs = an_ast_parse_class(P, depth + 1U);
  } else if (b == '<') {
    bool handled_angle = false;
    if (P->ctx->is_tsx && P->pos + 1U < P->end) {
      uint8_t nb = P->src[P->pos + 1U];
      if (nb == '>' || an_at_id_start(P->src, P->pos + 1U, P->end)) {
        bool is_ts_generic = false;
        if (nb != '>') {
          uint32_t sp = P->pos;
          P->pos++;
          if (an_ast_scan_ident(P, NULL, NULL)) {
            an_ast_skip_ws(P);
            if (P->pos < P->end) {
              uint8_t la = P->src[P->pos];
              if (la == ',' || la == '=' || an_ast_kw_at(P, P->pos, "extends", 7U)) {
                is_ts_generic = true;
              }
            }
          }
          P->pos = sp;
        }
        if (!is_ts_generic) {
          an_ast_skip_jsx_element(P, depth + 1U);
          lhs = an_ast_new(P->ctx, AN_ND_EXPR_JSX, tok_s, P->pos, AN_EFF_EFFECTFUL, AN_SH_PLAIN_OBJ);
          handled_angle = true;
        }
      }
    }
    if (!handled_angle && !P->ctx->plain_js) {
      bool m = false, hi = false, hc = false, ju = false;
      uint32_t te = an_match_type_angle(P->ctx, P->pos, false, &m, &hi, &hc, &ju);
      if (te > P->pos && te <= P->end) {
        P->pos = te;
        an_ast_skip_ws(P);
        if (P->pos < P->end && P->src[P->pos] == '(' && an_ast_try_arrow_head_from_paren(P)) {
          an_ast_skip_arrow_body(P, depth, &lhs_is_arrow_block);
          lhs = an_ast_new(P->ctx, AN_ND_EXPR_FN, tok_s, P->pos, AN_EFF_PURE, AN_SH_FN);
          handled_angle = true;
        } else {
          an_ast_node_t *sub = an_ast_parse_expr(P, AN_PREC_UNARY, depth + 1U);
          lhs = an_ast_new(P->ctx, AN_ND_EXPR_TS_AS, tok_s, P->pos,
                           sub ? sub->eff : AN_EFF_UNKNOWN, sub ? sub->shape : AN_SH_IDENT);
          an_ast_add_child(lhs, sub);
          handled_angle = true;
        }
      }
    }
    if (!handled_angle) {
      P->pos++;
      lhs = an_ast_new(P->ctx, AN_ND_EXPR_IDENT, tok_s, P->pos, AN_EFF_UNKNOWN, AN_SH_IDENT);
    }
  } else if ((b == '+' || b == '-') && P->pos + 1U < P->end && P->src[P->pos + 1U] == b) {
    /* Prefix `++` / `--` */
    P->pos += 2U;
    (void)an_ast_parse_expr(P, AN_PREC_UNARY, depth + 1U);
    lhs = an_ast_new(P->ctx, AN_ND_EXPR_UNARY, tok_s, P->pos, AN_EFF_EFFECTFUL, AN_SH_PRIM);
  } else if (b == '+' || b == '-' || b == '~' || b == '!') {
    bool coercing = (b != '!');
    P->pos++;
    an_ast_node_t *opd = an_ast_parse_expr(P, AN_PREC_UNARY, depth + 1U);
    uint8_t ueff = opd ? opd->eff : AN_EFF_UNKNOWN;
    uint16_t ush = AN_SH_PRIM;
    if (coercing && opd && (opd->shape & AN_SH_NON_PRIM) != 0U) {
      ueff = an_eff_max(ueff, AN_EFF_UNKNOWN);
    }
    if (opd && (opd->shape & AN_SH_BIGINT) != 0U) {
      if (b == '+') {
        /* Unary `+` on a BigInt throws `TypeError: Cannot convert a BigInt value to a number` */
        ueff = an_eff_max(ueff, AN_EFF_UNKNOWN);
      } else if (b == '-' || b == '~') {
        ush = (opd->shape == AN_SH_BIGINT) ? AN_SH_BIGINT : (AN_SH_PRIM | AN_SH_BIGINT);
      }
    }
    lhs = an_ast_new(P->ctx, AN_ND_EXPR_UNARY, tok_s, P->pos, ueff, ush);
    an_ast_add_child(lhs, opd);
  } else if (an_at_id_start(P->src, P->pos, P->end)) {
    uint32_t is = 0, ie = 0;
    an_ast_scan_ident(P, &is, &ie);
    an_str_t id = an_decode_ident_utf8(P->ctx, is, ie);

    /* Contextual `async`: arrow or function expression vs ordinary identifier */
    if (!id.escaped && id.len == 5U && memcmp(id.ptr, "async", 5U) == 0) {
      uint32_t after_async = P->pos;
      bool nl = an_ast_skip_ws(P);
      if (!nl && an_ast_kw_at(P, P->pos, "function", 8U)) {
        P->pos += 8U;
        an_ast_skip_ws(P);
        if (P->pos < P->end && P->src[P->pos] == '*') { P->pos++; an_ast_skip_ws(P); }
        if (P->pos < P->end && an_at_id_start(P->src, P->pos, P->end)) { an_ast_scan_ident(P, NULL, NULL); an_ast_skip_ws(P); }
        if (!P->ctx->plain_js && P->pos < P->end && P->src[P->pos] == '<') {
          bool m = false, hi = false, hc = false, ju = false;
          uint32_t te = an_match_type_angle(P->ctx, P->pos, false, &m, &hi, &hc, &ju);
          if (te > P->pos && te <= P->end) { P->pos = te; an_ast_skip_ws(P); }
        }
        if (P->pos < P->end && P->src[P->pos] == '(') { an_ast_skip_balanced(P, '(', ')'); an_ast_skip_ws(P); }
        if (!P->ctx->plain_js && P->pos < P->end && P->src[P->pos] == ':') {
          P->pos++;
          an_ast_parse_ts_type(P, false, depth + 1U);
          an_ast_skip_ws(P);
        }
        if (P->pos < P->end && P->src[P->pos] == '{') an_ast_skip_balanced(P, '{', '}');
        lhs = an_ast_new(P->ctx, AN_ND_EXPR_FN, tok_s, P->pos, AN_EFF_PURE, AN_SH_FN);
      } else if (!nl && P->pos < P->end && P->src[P->pos] == '<' && !P->ctx->plain_js) {
        uint32_t sp = P->pos;
        bool m = false, hi = false, hc = false, ju = false;
        uint32_t te = an_match_type_angle(P->ctx, P->pos, false, &m, &hi, &hc, &ju);
        if (te > P->pos && te <= P->end) {
          P->pos = te;
          an_ast_skip_ws(P);
          if (P->pos < P->end && P->src[P->pos] == '(' && an_ast_try_arrow_head_from_paren(P)) {
            an_ast_skip_arrow_body(P, depth, &lhs_is_arrow_block);
            lhs = an_ast_new(P->ctx, AN_ND_EXPR_FN, tok_s, P->pos, AN_EFF_PURE, AN_SH_FN);
          } else {
            P->pos = after_async;
          }
        } else {
          P->pos = sp;
          P->pos = after_async;
        }
      } else if (!nl && P->pos < P->end && P->src[P->pos] == '(' && an_ast_try_arrow_head_from_paren(P)) {
        an_ast_skip_arrow_body(P, depth, &lhs_is_arrow_block);
        lhs = an_ast_new(P->ctx, AN_ND_EXPR_FN, tok_s, P->pos, AN_EFF_PURE, AN_SH_FN);
      } else if (!nl && P->pos < P->end && an_at_id_start(P->src, P->pos, P->end)) {
        uint32_t ps = 0, pe = 0;
        an_ast_scan_ident(P, &ps, &pe);
        bool nl2 = an_ast_skip_ws(P);
        if (!nl2 && P->pos + 1U < P->end && P->src[P->pos] == '=' && P->src[P->pos + 1U] == '>') {
          P->pos += 2U;
          an_ast_skip_arrow_body(P, depth, &lhs_is_arrow_block);
          lhs = an_ast_new(P->ctx, AN_ND_EXPR_FN, tok_s, P->pos, AN_EFF_PURE, AN_SH_FN);
        } else {
          P->pos = after_async;
        }
      } else {
        P->pos = after_async;
      }
    }

    if (!lhs && !id.escaped) {
      if (id.len == 8U && memcmp(id.ptr, "function", 8U) == 0) {
        an_ast_skip_ws(P);
        if (P->pos < P->end && P->src[P->pos] == '*') { P->pos++; an_ast_skip_ws(P); }
        if (P->pos < P->end && an_at_id_start(P->src, P->pos, P->end)) { an_ast_scan_ident(P, NULL, NULL); an_ast_skip_ws(P); }
        if (!P->ctx->plain_js && P->pos < P->end && P->src[P->pos] == '<') {
          bool m = false, hi = false, hc = false, ju = false;
          uint32_t te = an_match_type_angle(P->ctx, P->pos, false, &m, &hi, &hc, &ju);
          if (te > P->pos && te <= P->end) { P->pos = te; an_ast_skip_ws(P); }
        }
        if (P->pos < P->end && P->src[P->pos] == '(') { an_ast_skip_balanced(P, '(', ')'); an_ast_skip_ws(P); }
        if (!P->ctx->plain_js && P->pos < P->end && P->src[P->pos] == ':') {
          P->pos++;
          an_ast_parse_ts_type(P, false, depth + 1U);
          an_ast_skip_ws(P);
        }
        if (P->pos < P->end && P->src[P->pos] == '{') an_ast_skip_balanced(P, '{', '}');
        lhs = an_ast_new(P->ctx, AN_ND_EXPR_FN, tok_s, P->pos, AN_EFF_PURE, AN_SH_FN);
      } else if ((id.len == 5U && memcmp(id.ptr, "class", 5U) == 0) ||
                 (id.len == 8U && memcmp(id.ptr, "abstract", 8U) == 0)) {
        uint32_t save_c = P->pos;
        an_ast_skip_ws(P);
        if (id.len == 5U || an_ast_kw_at(P, P->pos, "class", 5U)) {
          P->pos = tok_s;
          lhs = an_ast_parse_class(P, depth + 1U);
        } else {
          P->pos = save_c;
        }
      } else if (id.len == 3U && memcmp(id.ptr, "new", 3U) == 0) {
        an_ast_skip_ws(P);
        if (P->pos < P->end && P->src[P->pos] == '.') {
          P->pos++;
          an_ast_skip_ws(P);
          an_ast_scan_ident(P, NULL, NULL);
          lhs = an_ast_new(P->ctx, AN_ND_EXPR_MEMBER, tok_s, P->pos, AN_EFF_PURE, AN_SH_FN);
        } else {
          (void)an_ast_parse_expr(P, AN_PREC_POSTFIX, depth + 1U);
          lhs = an_ast_new(P->ctx, AN_ND_EXPR_CALL, tok_s, P->pos, AN_EFF_EFFECTFUL, AN_SH_HOOK_OBJ);
        }
      } else if (id.len == 6U && memcmp(id.ptr, "typeof", 6U) == 0) {
        an_ast_node_t *opd = an_ast_parse_expr(P, AN_PREC_UNARY, depth + 1U);
        lhs = an_ast_new(P->ctx, AN_ND_EXPR_UNARY, tok_s, P->pos, opd ? opd->eff : AN_EFF_PURE, AN_SH_STRING);
      } else if (id.len == 4U && memcmp(id.ptr, "void", 4U) == 0) {
        an_ast_node_t *opd = an_ast_parse_expr(P, AN_PREC_UNARY, depth + 1U);
        lhs = an_ast_new(P->ctx, AN_ND_EXPR_UNARY, tok_s, P->pos, opd ? opd->eff : AN_EFF_PURE, AN_SH_PRIM);
      } else if (id.len == 6U && memcmp(id.ptr, "delete", 6U) == 0) {
        (void)an_ast_parse_expr(P, AN_PREC_UNARY, depth + 1U);
        lhs = an_ast_new(P->ctx, AN_ND_EXPR_UNARY, tok_s, P->pos, AN_EFF_EFFECTFUL, AN_SH_PRIM);
      } else if (id.len == 5U && memcmp(id.ptr, "await", 5U) == 0) {
        an_ast_node_t *opd = an_ast_parse_expr(P, AN_PREC_UNARY, depth + 1U);
        lhs = an_ast_new(P->ctx, AN_ND_EXPR_UNARY, tok_s, P->pos,
                         an_eff_max(opd ? opd->eff : AN_EFF_UNKNOWN, AN_EFF_UNKNOWN), AN_SH_IDENT);
      } else if (id.len == 5U && memcmp(id.ptr, "yield", 5U) == 0) {
        an_ast_skip_ws(P);
        if (P->pos < P->end && P->src[P->pos] == '*') P->pos++;
        (void)an_ast_parse_expr(P, AN_PREC_ASSIGN, depth + 1U);
        lhs = an_ast_new(P->ctx, AN_ND_EXPR_UNARY, tok_s, P->pos, AN_EFF_EFFECTFUL, AN_SH_IDENT);
      } else if (id.len == 6U && memcmp(id.ptr, "import", 6U) == 0) {
        uint32_t save_i = P->pos;
        an_ast_skip_ws(P);
        if (P->pos < P->end && P->src[P->pos] == '.') {
          P->pos++;
          an_ast_skip_ws(P);
          if (an_ast_kw_at(P, P->pos, "meta", 4U)) {
            P->pos += 4U;
            /* `import.meta` and `import.meta.<prop>` are pure to read */
            uint32_t save_m = P->pos;
            an_ast_skip_ws(P);
            if (P->pos < P->end && P->src[P->pos] == '.' && !(P->pos + 1U < P->end && P->src[P->pos + 1U] == '.')) {
              P->pos++;
              an_ast_skip_ws(P);
              if (!an_ast_scan_ident(P, NULL, NULL)) P->pos = save_m;
            } else {
              P->pos = save_m;
            }
            lhs = an_ast_new(P->ctx, AN_ND_EXPR_MEMBER, tok_s, P->pos, AN_EFF_PURE, AN_SH_PLAIN_OBJ);
          } else {
            P->pos = save_i;
          }
        } else if (P->pos < P->end && P->src[P->pos] == '(') {
          an_ast_skip_balanced(P, '(', ')');
          lhs = an_ast_new(P->ctx, AN_ND_EXPR_CALL, tok_s, P->pos, AN_EFF_EFFECTFUL, AN_SH_PLAIN_OBJ);
        } else {
          P->pos = save_i;
        }
      } else if ((id.len == 4U && (memcmp(id.ptr, "true", 4U) == 0 || memcmp(id.ptr, "null", 4U) == 0)) ||
                 (id.len == 5U && memcmp(id.ptr, "false", 5U) == 0)) {
        lhs = an_ast_new(P->ctx, AN_ND_EXPR_LIT, tok_s, P->pos, AN_EFF_PURE, AN_SH_PRIM);
      } else if (id.len == 9U && memcmp(id.ptr, "undefined", 9U) == 0) {
        if (!an_scope_has_root_sym(P->ctx, id)) {
          P->ctx->saw_pure_undefined = true;
          lhs = an_ast_new(P->ctx, AN_ND_EXPR_LIT, tok_s, P->pos, AN_EFF_PURE, AN_SH_PRIM);
        }
      } else if (id.len == 4U && memcmp(id.ptr, "this", 4U) == 0) {
        /* In CommonJS / scripts, top-level `this` is an object (`exports` / global) whose valueOf/toString
         * may have side effects or throw under coercion (`+this`, `${this}`), though reading `this` alone is pure. */
        lhs = an_ast_new(P->ctx, AN_ND_EXPR_LIT, tok_s, P->pos, AN_EFF_PURE, AN_SH_HOOK_OBJ);
      }
    }

    if (!lhs) {
      /* Single-parameter arrow `x => body` or ordinary identifier reference */
      uint32_t save_a = P->pos;
      bool nl_a = an_ast_skip_ws(P);
      if (!nl_a && P->pos + 1U < P->end && P->src[P->pos] == '=' && P->src[P->pos + 1U] == '>') {
        P->pos += 2U;
        an_ast_skip_arrow_body(P, depth, &lhs_is_arrow_block);
        lhs = an_ast_new(P->ctx, AN_ND_EXPR_FN, tok_s, P->pos, AN_EFF_PURE, AN_SH_FN);
      } else {
        P->pos = save_a;
        /* Inside `enum Name`, `Name.<Member>` is a pure constant lookup */
        if (P->enum_self_name.len > 0U && id.len == P->enum_self_name.len &&
            memcmp(id.ptr, P->enum_self_name.ptr, id.len) == 0) {
          uint32_t save_e = P->pos;
          an_ast_skip_ws(P);
          if (P->pos < P->end && P->src[P->pos] == '.' && !(P->pos + 1U < P->end && P->src[P->pos + 1U] == '.')) {
            P->pos++;
            an_ast_skip_ws(P);
            if (an_ast_scan_ident(P, NULL, NULL)) {
              lhs = an_ast_new(P->ctx, AN_ND_EXPR_LIT, tok_s, P->pos, AN_EFF_PURE, AN_SH_PRIM);
            } else {
              P->pos = save_e;
            }
          } else {
            P->pos = save_e;
          }
        }
        /* In a CJS export value, reading unshadowed `module.exports` or `exports["k"]` is pure */
        if (!lhs && P->in_cjs_value && !id.escaped) {
          if (id.len == 6U && memcmp(id.ptr, "module", 6U) == 0 && !an_cjs_is_shadowed(P->ctx, AN_SHADOW_MODULE)) {
            uint32_t sm = P->pos;
            an_ast_skip_ws(P);
            if (P->pos < P->end && P->src[P->pos] == '.') {
              P->pos++;
              an_ast_skip_ws(P);
              if (an_ast_kw_at(P, P->pos, "exports", 7U)) {
                P->pos += 7U;
                lhs = an_ast_new(P->ctx, AN_ND_EXPR_IDENT, tok_s, P->pos, AN_EFF_PURE, AN_SH_IDENT);
              } else {
                P->pos = sm;
              }
            } else {
              P->pos = sm;
            }
          } else if (id.len == 7U && memcmp(id.ptr, "exports", 7U) == 0 && !an_cjs_is_shadowed(P->ctx, AN_SHADOW_EXPORTS)) {
            uint32_t sm = P->pos;
            an_ast_skip_ws(P);
            if (P->pos < P->end && P->src[P->pos] == '[') {
              P->pos++;
              an_ast_skip_ws(P);
              if (P->pos < P->end && (P->src[P->pos] == '\'' || P->src[P->pos] == '"') && an_ast_scan_string(P, NULL, NULL)) {
                an_ast_skip_ws(P);
                if (P->pos < P->end && P->src[P->pos] == ']') {
                  P->pos++;
                  lhs = an_ast_new(P->ctx, AN_ND_EXPR_IDENT, tok_s, P->pos, AN_EFF_PURE, AN_SH_IDENT);
                } else {
                  P->pos = sm;
                }
              } else {
                P->pos = sm;
              }
            } else {
              P->pos = sm;
            }
          }
        }
        if (!lhs) {
          uint16_t sh = (P->enum_self_name.len > 0U) ? AN_SH_PRIM : an_scope_lookup_root_shape(P->ctx, id);
          if (!P->enum_self_name.len) an_scope_bind_str(P->ctx, P->ctx->root_scope, id, AN_READ_NOW, AN_SH_IDENT);
          lhs = an_ast_new(P->ctx, AN_ND_EXPR_IDENT, tok_s, P->pos, AN_EFF_PURE, sh);
        }
      }
    }
  } else {
    P->pos++;
    lhs = an_ast_new(P->ctx, AN_ND_EXPR_IDENT, tok_s, P->pos, AN_EFF_UNKNOWN, AN_SH_IDENT);
  }

  /* ---- Infix & Postfix (`led`) ---- */
  while (!P->ctx->buf->oom) {
    uint32_t pre_ws = P->pos;
    bool nl = an_ast_skip_ws(P);
    if (P->pos >= P->end) { P->pos = pre_ws; break; }

    uint8_t op = P->src[P->pos];
    uint8_t op1 = (P->pos + 1U < P->end) ? P->src[P->pos + 1U] : 0U;

    /* Arrow block body (`() => {}`) only admits `?` conditional or same-line `as`/`satisfies` */
    if (lhs_is_arrow_block && op != '?' &&
        !(!nl && !P->ctx->plain_js && (an_ast_kw_at(P, P->pos, "as", 2U) || an_ast_kw_at(P, P->pos, "satisfies", 9U)))) {
      P->pos = pre_ws;
      break;
    }

    /* Postfix `++` / `--` (no LineTerminator before it!) */
    if (!nl && (op == '+' || op == '-') && op1 == op && min_prec <= AN_PREC_POSTFIX) {
      P->pos += 2U;
      lhs = an_ast_new(P->ctx, AN_ND_EXPR_UNARY, start, P->pos, AN_EFF_EFFECTFUL, AN_SH_PRIM);
      lhs_is_postfix = true;
      continue;
    }

    /* TS non-null assertion `x!` (same line, not `!=`) */
    if (!nl && !P->ctx->plain_js && op == '!' && op1 != '=' && min_prec <= AN_PREC_POSTFIX) {
      P->pos++;
      continue;
    }

    /* TS `expr as T` / `expr satisfies T` (no LineTerminator before `as` / `satisfies`) */
    if (!nl && !P->ctx->plain_js && min_prec <= AN_PREC_REL &&
        (an_ast_kw_at(P, P->pos, "as", 2U) || an_ast_kw_at(P, P->pos, "satisfies", 9U))) {
      P->pos += (op == 'a') ? 2U : 9U;
      an_ast_node_t *tn = an_ast_parse_ts_type(P, false, depth + 1U);
      an_ast_node_t *wrap = an_ast_new(P->ctx, AN_ND_EXPR_TS_AS, start, P->pos, lhs->eff, lhs->shape);
      an_ast_add_child(wrap, lhs);
      an_ast_add_child(wrap, tn);
      lhs = wrap;
      lhs_is_arrow_block = false;
      continue;
    }

    /* TS `<TypeArgs>` on callee / expression (`f<A, B>(1)`, `Array<number>`, `tag<T>\`x\``) */
    if (!P->ctx->plain_js && op == '<' && min_prec <= AN_PREC_POSTFIX &&
        !(op1 == '<' && !(P->pos + 2U < P->end && P->src[P->pos + 2U] != '='))) {
      bool member = false, has_import = false, has_comma = false, js_unsafe = false;
      uint32_t te = an_match_type_angle(P->ctx, P->pos, true, &member, &has_import, &has_comma, &js_unsafe);
      if (te > P->pos && te <= P->end) {
        bool ts_only = an_empty_parens_follow(P->ctx, te) || an_follows_type_operator(P->ctx, P->pos);
        bool ends_line = false;
        if (!ts_only && (has_import || js_unsafe || !an_can_follow_type_args(P->ctx, te, false, &ends_line))) {
          te = 0U;
        }
        if (ends_line) {
          lhs->eff = an_eff_max(lhs->eff, AN_EFF_UNKNOWN);
          te = 0U;
        }
        if (te > P->pos) {
          if (member && !ts_only) lhs->eff = an_eff_max(lhs->eff, AN_EFF_UNKNOWN);
          P->pos = te;
          continue;
        }
      }
    }

    /* Member / Call / Tagged Template (blocked across line break after `x++`) */
    if (!(lhs_is_postfix && nl) && min_prec <= AN_PREC_POSTFIX) {
      /* `.prop` or `?.prop` / `?.[idx]` / `?.(args)` */
      bool opt_chain = (op == '?' && op1 == '.' &&
                        !(P->pos + 2U < P->end && P->src[P->pos + 2U] >= '0' && P->src[P->pos + 2U] <= '9'));
      if ((op == '.' && !(op1 >= '0' && op1 <= '9') && !(op1 == '.' && P->pos + 2U < P->end && P->src[P->pos + 2U] == '.')) ||
          opt_chain) {
        P->pos += opt_chain ? 2U : 1U;
        an_ast_skip_ws(P);
        if (opt_chain && P->pos < P->end && P->src[P->pos] == '(') {
          an_ast_skip_balanced(P, '(', ')');
          lhs = an_ast_new(P->ctx, AN_ND_EXPR_CALL, start, P->pos, AN_EFF_EFFECTFUL, AN_SH_IDENT);
          lhs_is_postfix = false;
          continue;
        }
        if (opt_chain && P->pos < P->end && P->src[P->pos] == '[') {
          P->pos++;
          uint32_t st = P->open_ternaries;
          P->open_ternaries = 0U;
          an_ast_node_t *idx = an_ast_parse_expr(P, AN_PREC_COMMA, depth + 1U);
          P->open_ternaries = st;
          an_ast_skip_ws(P);
          if (P->pos < P->end && P->src[P->pos] == ']') P->pos++;
          uint8_t meff = an_eff_max(lhs->eff, an_eff_max(idx ? idx->eff : AN_EFF_UNKNOWN, AN_EFF_UNKNOWN));
          lhs = an_ast_new(P->ctx, AN_ND_EXPR_MEMBER, start, P->pos, meff, AN_SH_IDENT);
          lhs_is_postfix = false;
          continue;
        }
        if (P->pos < P->end && P->src[P->pos] == '#') P->pos++;
        an_ast_scan_ident(P, NULL, NULL);
        /* A second dereference can throw when the numeric prototype lacks the first property. */
        bool numeric_chain = !opt_chain && lhs->kind == AN_ND_EXPR_MEMBER &&
                             ((b >= '0' && b <= '9') || b == '.');
        lhs = an_ast_new(P->ctx, AN_ND_EXPR_MEMBER, start, P->pos,
                         numeric_chain ? AN_EFF_EFFECTFUL : an_eff_max(lhs->eff, AN_EFF_UNKNOWN), AN_SH_IDENT);
        lhs_is_postfix = false;
        continue;
      }
      if (op == '[') {
        P->pos++;
        uint32_t st = P->open_ternaries;
        P->open_ternaries = 0U;
        an_ast_node_t *idx = an_ast_parse_expr(P, AN_PREC_COMMA, depth + 1U);
        P->open_ternaries = st;
        an_ast_skip_ws(P);
        if (P->pos < P->end && P->src[P->pos] == ']') P->pos++;
        uint8_t meff = an_eff_max(lhs->eff, an_eff_max(idx ? idx->eff : AN_EFF_UNKNOWN, AN_EFF_UNKNOWN));
        lhs = an_ast_new(P->ctx, AN_ND_EXPR_MEMBER, start, P->pos, meff, AN_SH_IDENT);
        lhs_is_postfix = false;
        continue;
      }
      if (op == '(') {
        P->pos++;
        uint32_t st = P->open_ternaries;
        P->open_ternaries = 0U;
        while (P->pos < P->end && !P->ctx->buf->oom) {
          uint32_t ig = P->pos;
          an_ast_skip_ws(P);
          if (P->pos >= P->end) break;
          if (P->src[P->pos] == ')') { P->pos++; break; }
          if (P->src[P->pos] == '.' && P->pos + 2U < P->end && P->src[P->pos + 1U] == '.' && P->src[P->pos + 2U] == '.') {
            P->pos += 3U;
          }
          (void)an_ast_parse_expr(P, AN_PREC_ASSIGN, depth + 1U);
          an_ast_skip_ws(P);
          if (P->pos < P->end && P->src[P->pos] == ',') P->pos++;
          if (P->pos == ig) P->pos++;
        }
        P->open_ternaries = st;
        lhs = an_ast_new(P->ctx, AN_ND_EXPR_CALL, start, P->pos, AN_EFF_EFFECTFUL, AN_SH_IDENT);
        lhs_is_postfix = false;
        continue;
      }
      if (op == '`') {
        /* Tagged template literal calls the tag function */
        (void)an_ast_parse_expr(P, AN_PREC_POSTFIX, depth + 1U);
        lhs = an_ast_new(P->ctx, AN_ND_EXPR_CALL, start, P->pos, AN_EFF_EFFECTFUL, AN_SH_IDENT);
        lhs_is_postfix = false;
        continue;
      }
    }

    /* Binary / Conditional / Assignment / Comma operators */
    int prec = 0;
    uint32_t oplen = 0;
    bool right_assoc = false;
    bool is_assign = false;
    bool is_coercing = false;
    bool is_logical = false;
    bool is_comma = false;
    bool is_instanceof = false;
    bool is_in_op = false;

    if (op == ',') {
      prec = AN_PREC_COMMA; oplen = 1U; is_comma = true;
    } else if (op == '?' && op1 == '?') {
      if (P->pos + 2U < P->end && P->src[P->pos + 2U] == '=') {
        prec = AN_PREC_ASSIGN; oplen = 3U; right_assoc = true; is_assign = true;
      } else {
        prec = AN_PREC_COAL; oplen = 2U; is_logical = true;
      }
    } else if (op == '?' && !(op1 == '.' && !(P->pos + 2U < P->end && P->src[P->pos + 2U] >= '0' && P->src[P->pos + 2U] <= '9'))) {
      if (min_prec > AN_PREC_COND) { P->pos = pre_ws; break; }
      P->pos++;
      P->open_ternaries++;
      an_ast_node_t *cons = an_ast_parse_expr(P, AN_PREC_ASSIGN, depth + 1U);
      if (P->open_ternaries > 0U) P->open_ternaries--;
      an_ast_skip_ws(P);
      if (P->pos < P->end && P->src[P->pos] == ':') P->pos++;
      an_ast_node_t *alt = an_ast_parse_expr(P, AN_PREC_ASSIGN, depth + 1U);
      uint8_t ceff = an_eff_max(lhs->eff, an_eff_max(cons ? cons->eff : AN_EFF_UNKNOWN, alt ? alt->eff : AN_EFF_UNKNOWN));
      uint16_t csh = (cons ? cons->shape : AN_SH_IDENT) | (alt ? alt->shape : AN_SH_IDENT);
      lhs = an_ast_new(P->ctx, AN_ND_EXPR_COND, start, P->pos, ceff, csh);
      lhs_is_arrow_block = false;
      lhs_is_postfix = false;
      continue;
    } else if (op == '|' && op1 == '|') {
      if (P->pos + 2U < P->end && P->src[P->pos + 2U] == '=') {
        prec = AN_PREC_ASSIGN; oplen = 3U; right_assoc = true; is_assign = true;
      } else {
        prec = AN_PREC_OR; oplen = 2U; is_logical = true;
      }
    } else if (op == '&' && op1 == '&') {
      if (P->pos + 2U < P->end && P->src[P->pos + 2U] == '=') {
        prec = AN_PREC_ASSIGN; oplen = 3U; right_assoc = true; is_assign = true;
      } else {
        prec = AN_PREC_AND; oplen = 2U; is_logical = true;
      }
    } else if ((op == '=' || op == '!') && op1 == '=') {
      if (P->pos + 2U < P->end && P->src[P->pos + 2U] == '=') {
        prec = AN_PREC_EQ; oplen = 3U; /* `===` / `!==`: strict, never coerces */
      } else {
        prec = AN_PREC_EQ; oplen = 2U; is_coercing = true; /* `==` / `!=` */
      }
    } else if (op == '=' && op1 != '>') {
      if (lhs_is_postfix && nl) { P->pos = pre_ws; break; }
      prec = AN_PREC_ASSIGN; oplen = 1U; right_assoc = true; is_assign = true;
    } else if ((op == '+' || op == '-' || op == '%' || op == '&' || op == '|' || op == '^') && op1 == '=') {
      prec = AN_PREC_ASSIGN; oplen = 2U; right_assoc = true; is_assign = true;
    } else if (op == '*' && op1 == '*') {
      if (P->pos + 2U < P->end && P->src[P->pos + 2U] == '=') {
        prec = AN_PREC_ASSIGN; oplen = 3U; right_assoc = true; is_assign = true;
      } else {
        prec = AN_PREC_EXP; oplen = 2U; right_assoc = true; is_coercing = true;
      }
    } else if ((op == '*' || op == '/') && op1 == '=') {
      prec = AN_PREC_ASSIGN; oplen = 2U; right_assoc = true; is_assign = true;
    } else if (op == '<' && op1 == '<') {
      if (P->pos + 2U < P->end && P->src[P->pos + 2U] == '=') {
        prec = AN_PREC_ASSIGN; oplen = 3U; right_assoc = true; is_assign = true;
      } else {
        prec = AN_PREC_SHIFT; oplen = 2U; is_coercing = true;
      }
    } else if (op == '>' && op1 == '>') {
      if (P->pos + 2U < P->end && P->src[P->pos + 2U] == '>') {
        if (P->pos + 3U < P->end && P->src[P->pos + 3U] == '=') {
          prec = AN_PREC_ASSIGN; oplen = 4U; right_assoc = true; is_assign = true;
        } else {
          prec = AN_PREC_SHIFT; oplen = 3U; is_coercing = true;
        }
      } else if (P->pos + 2U < P->end && P->src[P->pos + 2U] == '=') {
        prec = AN_PREC_ASSIGN; oplen = 3U; right_assoc = true; is_assign = true;
      } else {
        prec = AN_PREC_SHIFT; oplen = 2U; is_coercing = true;
      }
    } else if ((op == '<' || op == '>') && op1 == '=') {
      prec = AN_PREC_REL; oplen = 2U; is_coercing = true;
    } else if (op == '<' || op == '>') {
      prec = AN_PREC_REL; oplen = 1U; is_coercing = true;
    } else if (op == '+' || op == '-') {
      prec = AN_PREC_ADD; oplen = 1U; is_coercing = true;
    } else if (op == '*' || op == '/' || op == '%') {
      prec = AN_PREC_MUL; oplen = 1U; is_coercing = true;
    } else if (op == '|') {
      prec = AN_PREC_BIT_OR; oplen = 1U; is_coercing = true;
    } else if (op == '^') {
      prec = AN_PREC_BIT_XOR; oplen = 1U; is_coercing = true;
    } else if (op == '&') {
      prec = AN_PREC_BIT_AND; oplen = 1U; is_coercing = true;
    } else if (op == 'i' && an_ast_kw_at(P, P->pos, "in", 2U)) {
      prec = AN_PREC_REL; oplen = 2U; is_coercing = true; is_in_op = true;
    } else if (op == 'i' && an_ast_kw_at(P, P->pos, "instanceof", 10U)) {
      prec = AN_PREC_REL; oplen = 10U; is_instanceof = true;
    } else {
      P->pos = pre_ws;
      break;
    }

    if (prec < min_prec) {
      P->pos = pre_ws;
      break;
    }

    uint32_t op_pos = P->pos;
    P->pos += oplen;
    an_ast_node_t *rhs = an_ast_parse_expr(P, right_assoc ? prec : (prec + 1), depth + 1U);
    uint8_t beff = an_eff_max(lhs->eff, rhs ? rhs->eff : AN_EFF_UNKNOWN);
    uint16_t lsh = lhs->shape;
    uint16_t rsh = rhs ? rhs->shape : AN_SH_IDENT;
    uint16_t bsh = AN_SH_PRIM;
    if (is_assign) {
      beff = AN_EFF_EFFECTFUL;
      bsh = rsh;
    } else if (is_comma) {
      bsh = rsh;
    } else if (is_logical) {
      bsh = lsh | rsh;
    } else if (is_instanceof) {
      beff = an_eff_max(beff, AN_EFF_UNKNOWN);
    } else if (is_coercing) {
      uint16_t u_sh = lsh | rsh;
      if ((u_sh & AN_SH_NON_PRIM) != 0U) beff = an_eff_max(beff, AN_EFF_UNKNOWN);
      if (is_in_op) {
        /* `x in y` throws `TypeError` whenever `y` is a known primitive (`1`, `1n`, `'s'`, `true`, `null`, `undefined`) */
        if ((rsh & (AN_SH_PRIM | AN_SH_BIGINT | AN_SH_STRING | AN_SH_HOOK_OBJ)) != 0U) {
          beff = an_eff_max(beff, AN_EFF_UNKNOWN);
        }
      }
      bool is_rel_or_eq = (!is_in_op && (prec == AN_PREC_REL || prec == AN_PREC_EQ));
      if (op == '+' && oplen == 1U && (lsh == AN_SH_STRING || rsh == AN_SH_STRING)) {
        bsh = AN_SH_STRING;
      } else if (!is_rel_or_eq && (u_sh & AN_SH_BIGINT) != 0U) {
        bool is_ushr = (op == '>' && oplen == 3U);
        bool mixed_bi = ((lsh & AN_SH_BIGINT) != 0U && (rsh & (uint16_t)~AN_SH_BIGINT) != 0U) ||
                        ((rsh & AN_SH_BIGINT) != 0U && (lsh & (uint16_t)~AN_SH_BIGINT) != 0U);
        if (is_ushr || mixed_bi) {
          beff = an_eff_max(beff, AN_EFF_UNKNOWN);
        }
        if ((op == '/' || op == '%' || (op == '*' && oplen == 2U))) {
          /* BigInt `/ 0n`, `% 0n`, `** -1n`, and huge `** 1073741824n` throw `RangeError`:
           * only pure when RHS is a small non-zero positive BigInt literal (or `0n` for `**`). */
          bool safe_rhs = false;
          if (rhs && rhs->kind == AN_ND_EXPR_LIT && rhs->end > rhs->start + 1U && P->src[rhs->end - 1U] == 'n') {
            uint32_t ds = rhs->start;
            if (ds + 2U < rhs->end && P->src[ds] == '0' &&
                (P->src[ds + 1U] == 'x' || P->src[ds + 1U] == 'X' || P->src[ds + 1U] == 'b' ||
                 P->src[ds + 1U] == 'B' || P->src[ds + 1U] == 'o' || P->src[ds + 1U] == 'O')) {
              ds += 2U;
            }
            bool is_exp = (op == '*' && oplen == 2U);
            uint32_t digit_span = (rhs->end - 1U) - ds;
            if (!is_exp || digit_span <= 2U) {
              for (uint32_t di = ds; di + 1U < rhs->end; di++) {
                uint8_t dc = P->src[di];
                if ((dc >= '1' && dc <= '9') || (dc >= 'a' && dc <= 'f') || (dc >= 'A' && dc <= 'F')) {
                  safe_rhs = true;
                  break;
                }
              }
            }
            if (is_exp && rhs->end == rhs->start + 2U && P->src[rhs->start] == '0') {
              safe_rhs = true; /* `x ** 0n === 1n` never throws */
            }
          }
          if (!safe_rhs) beff = an_eff_max(beff, AN_EFF_UNKNOWN);
        }
        bsh = (lsh == AN_SH_BIGINT && rsh == AN_SH_BIGINT) ? AN_SH_BIGINT : (AN_SH_PRIM | AN_SH_BIGINT);
      } else if (op == '+' && oplen == 1U && ((u_sh & AN_SH_STRING) != 0U)) {
        bsh = AN_SH_PRIM | AN_SH_STRING;
      }
      (void)op_pos;
    }
    lhs = an_ast_new(P->ctx, is_assign ? AN_ND_EXPR_ASSIGN : AN_ND_EXPR_BINARY, start, P->pos, beff, bsh);
    lhs_is_arrow_block = false;
    lhs_is_postfix = false;
  }

  return lhs;
}

/* Parse a BindingPattern (`ident`, `{ ... }`, `[ ... ]`) in a declarator, evaluating any computed
 * property keys and default value expressions! */
static an_ast_node_t *an_ast_parse_pattern(an_ast_p_t *P, bool is_var, uint32_t depth, an_str_t *out_single_ident) {
  uint32_t start = P->pos;
  if (out_single_ident) *out_single_ident = (an_str_t){ NULL, 0U, false };
  if (depth > AN_AST_MAX_DEPTH || P->ctx->buf->oom) {
    P->pos = P->end;
    return an_ast_new(P->ctx, AN_ND_PAT_DESTRUCTURE, start, P->pos, AN_EFF_UNKNOWN, AN_SH_IDENT);
  }
  an_ast_skip_ws(P);
  if (P->pos >= P->end) {
    return an_ast_new(P->ctx, AN_ND_PAT_IDENT, start, P->pos, AN_EFF_PURE, AN_SH_IDENT);
  }

  uint8_t b = P->src[P->pos];
  if (b == '{') {
    P->pos++;
    uint8_t peff = AN_EFF_PURE;
    bool closed = false;
    while (P->pos < P->end && !P->ctx->buf->oom) {
      uint32_t ig = P->pos;
      an_ast_skip_ws(P);
      if (P->pos >= P->end) break;
      if (P->src[P->pos] == '}') { P->pos++; closed = true; break; }
      if (P->src[P->pos] == ',') { P->pos++; continue; }
      if (P->pos + 2U < P->end && P->src[P->pos] == '.' && P->src[P->pos + 1U] == '.' && P->src[P->pos + 2U] == '.') {
        P->pos += 3U;
        an_ast_node_t *rp = an_ast_parse_pattern(P, is_var, depth + 1U, NULL);
        if (rp) peff = an_eff_max(peff, rp->eff);
        an_ast_skip_ws(P);
        if (P->pos < P->end && P->src[P->pos] == ',') P->pos++;
        continue;
      }
      if (P->src[P->pos] == '[') {
        P->pos++;
        an_ast_node_t *ck = an_ast_parse_expr(P, AN_PREC_COMMA, depth + 1U);
        if (ck) peff = an_eff_max(peff, ck->eff);
        an_ast_skip_ws(P);
        if (P->pos < P->end && P->src[P->pos] == ']') P->pos++;
        an_ast_skip_ws(P);
        if (P->pos < P->end && P->src[P->pos] == ':') {
          P->pos++;
          an_ast_node_t *sp = an_ast_parse_pattern(P, is_var, depth + 1U, NULL);
          if (sp) peff = an_eff_max(peff, sp->eff);
        }
      } else if (P->src[P->pos] == '\'' || P->src[P->pos] == '"') {
        an_ast_scan_string(P, NULL, NULL);
        an_ast_skip_ws(P);
        if (P->pos < P->end && P->src[P->pos] == ':') {
          P->pos++;
          an_ast_node_t *sp = an_ast_parse_pattern(P, is_var, depth + 1U, NULL);
          if (sp) peff = an_eff_max(peff, sp->eff);
        }
      } else if (P->src[P->pos] >= '0' && P->src[P->pos] <= '9') {
        P->pos++;
        while (P->pos < P->end && (an_is_id_cont_at(P->src, P->pos, P->end) || P->src[P->pos] == '.')) P->pos++;
        an_ast_skip_ws(P);
        if (P->pos < P->end && P->src[P->pos] == ':') {
          P->pos++;
          an_ast_node_t *sp = an_ast_parse_pattern(P, is_var, depth + 1U, NULL);
          if (sp) peff = an_eff_max(peff, sp->eff);
        }
      } else if (an_at_id_start(P->src, P->pos, P->end)) {
        uint32_t ks = 0, ke = 0;
        an_ast_scan_ident(P, &ks, &ke);
        an_ast_skip_ws(P);
        if (P->pos < P->end && P->src[P->pos] == ':') {
          P->pos++;
          an_ast_node_t *sp = an_ast_parse_pattern(P, is_var, depth + 1U, NULL);
          if (sp) peff = an_eff_max(peff, sp->eff);
        } else if (P->ctx->root_scope) {
          an_scope_bind_raw(P->ctx, P->ctx->root_scope, ks, ke, is_var ? AN_BIND_VAR : AN_BIND_LEX, AN_SH_IDENT);
        }
      }
      an_ast_skip_ws(P);
      if (P->pos < P->end && P->src[P->pos] == '=' && !(P->pos + 1U < P->end && P->src[P->pos + 1U] == '=')) {
        P->pos++;
        an_ast_node_t *def = an_ast_parse_expr(P, AN_PREC_ASSIGN, depth + 1U);
        if (def) peff = an_eff_max(peff, def->eff);
      }
      an_ast_skip_ws(P);
      if (P->pos < P->end && P->src[P->pos] == ',') P->pos++;
      if (P->pos == ig) P->pos++;
    }
    if (!closed) peff = an_eff_max(peff, AN_EFF_UNKNOWN);
    return an_ast_new(P->ctx, AN_ND_PAT_DESTRUCTURE, start, P->pos, peff, AN_SH_IDENT);
  }

  if (b == '[') {
    P->pos++;
    uint8_t peff = AN_EFF_PURE;
    bool closed = false;
    while (P->pos < P->end && !P->ctx->buf->oom) {
      uint32_t ig = P->pos;
      an_ast_skip_ws(P);
      if (P->pos >= P->end) break;
      if (P->src[P->pos] == ']') { P->pos++; closed = true; break; }
      if (P->src[P->pos] == ',') { P->pos++; continue; }
      if (P->pos + 2U < P->end && P->src[P->pos] == '.' && P->src[P->pos + 1U] == '.' && P->src[P->pos + 2U] == '.') {
        P->pos += 3U;
      }
      an_ast_node_t *sp = an_ast_parse_pattern(P, is_var, depth + 1U, NULL);
      if (sp) peff = an_eff_max(peff, sp->eff);
      an_ast_skip_ws(P);
      if (P->pos < P->end && P->src[P->pos] == '=' && !(P->pos + 1U < P->end && P->src[P->pos + 1U] == '=')) {
        P->pos++;
        an_ast_node_t *def = an_ast_parse_expr(P, AN_PREC_ASSIGN, depth + 1U);
        if (def) peff = an_eff_max(peff, def->eff);
      }
      an_ast_skip_ws(P);
      if (P->pos < P->end && P->src[P->pos] == ',') P->pos++;
      if (P->pos == ig) P->pos++;
    }
    if (!closed) peff = an_eff_max(peff, AN_EFF_UNKNOWN);
    return an_ast_new(P->ctx, AN_ND_PAT_DESTRUCTURE, start, P->pos, peff, AN_SH_IDENT);
  }

  uint32_t is = 0, ie = 0;
  if (an_ast_scan_ident(P, &is, &ie)) {
    if (out_single_ident) *out_single_ident = an_decode_ident_utf8(P->ctx, is, ie);
    return an_ast_new(P->ctx, AN_ND_PAT_IDENT, start, P->pos, AN_EFF_PURE, AN_SH_IDENT);
  }
  return an_ast_new(P->ctx, AN_ND_PAT_IDENT, start, P->pos, AN_EFF_UNKNOWN, AN_SH_IDENT);
}

static void an_apply_ast_effect(an_ctx_t *c, uint8_t eff) {
  if (eff == AN_EFF_EFFECTFUL) c->has_side_effect = true;
  else if (eff == AN_EFF_UNKNOWN) c->has_unknown_effect = true;
}

static void an_flush_eval_span(an_ctx_t *c, uint32_t span_end) {
  if (!c->eval_span_active) return;
  uint8_t kind = c->eval_span_kind;
  uint32_t start = c->eval_span_start;
  uint32_t var_kind = c->eval_span_var_kind;
  bool ambig = c->eval_span_ambiguous;
  c->eval_span_active = false;
  c->eval_span_ambiguous = false;
  c->eval_span_kind = AN_SPAN_NONE;

  if (span_end > c->len) span_end = c->len;
  if (start >= span_end || c->buf->oom) return;

  an_ast_p_t P;
  P.ctx = c;
  P.src = c->src;
  P.pos = start;
  P.end = span_end;
  P.open_ternaries = 0U;
  P.enum_self_name = (an_str_t){ NULL, 0U, false };
  P.in_cjs_value = (kind == AN_SPAN_CJS_VALUE);

  an_ast_skip_ws(&P);
  if (P.pos >= P.end) return;

  uint8_t eff = ambig ? AN_EFF_UNKNOWN : AN_EFF_PURE;
  if (kind == AN_SPAN_DECLARATOR) {
    bool is_var = (var_kind == TMT_AN_DECL_VAR);
    an_str_t single_id = { NULL, 0U, false };
    an_ast_node_t *pat = an_ast_parse_pattern(&P, is_var, 0U, &single_id);
    if (pat) eff = an_eff_max(eff, pat->eff);
    an_ast_skip_ws(&P);
    if (!c->plain_js && P.pos < P.end && P.src[P.pos] == '!' &&
        !(P.pos + 1U < P.end && P.src[P.pos + 1U] == '=')) {
      P.pos++;
      an_ast_skip_ws(&P);
    }
    an_ast_node_t *tannot = NULL;
    if (!c->plain_js && P.pos < P.end && P.src[P.pos] == ':') {
      P.pos++;
      tannot = an_ast_parse_ts_type(&P, false, 0U);
      an_ast_skip_ws(&P);
    }
    an_ast_node_t *init = NULL;
    uint16_t bind_shape = AN_SH_PRIM;
    if (P.pos < P.end && P.src[P.pos] == '=' && !(P.pos + 1U < P.end && P.src[P.pos + 1U] == '=')) {
      P.pos++;
      init = an_ast_parse_expr(&P, AN_PREC_ASSIGN, 0U);
      if (init) {
        eff = an_eff_max(eff, init->eff);
        bind_shape = init->shape;
      }
      if (pat && pat->kind == AN_ND_PAT_DESTRUCTURE) {
        eff = an_eff_max(eff, AN_EFF_UNKNOWN);
      }
    }
    if (single_id.ptr && c->root_scope) {
      an_scope_bind_str(c, c->root_scope, single_id, is_var ? AN_BIND_VAR : AN_INIT_LEXICAL, bind_shape);
    }
    an_ast_skip_ws(&P);
    if (P.pos < P.end && P.src[P.pos] == ';') { P.pos++; an_ast_skip_ws(&P); }
    if (P.pos < P.end) eff = an_eff_max(eff, AN_EFF_UNKNOWN);

    an_ast_node_t *decl_nd = an_ast_new(c, AN_ND_VAR_DECLARATOR, start, span_end, eff, bind_shape);
    an_ast_add_child(decl_nd, pat);
    an_ast_add_child(decl_nd, tannot);
    an_ast_add_child(decl_nd, init);
    an_ast_add_top(c, decl_nd);
  } else {
    an_ast_node_t *expr = an_ast_parse_expr(&P, AN_PREC_COMMA, 0U);
    if (expr) eff = an_eff_max(eff, expr->eff);
    an_ast_skip_ws(&P);
    if (P.pos < P.end && P.src[P.pos] == ';') { P.pos++; an_ast_skip_ws(&P); }
    if (P.pos < P.end) eff = an_eff_max(eff, AN_EFF_UNKNOWN);

    an_ast_node_t *exp_nd = an_ast_new(c, AN_ND_EXPORT_EXPR, start, span_end, eff, expr ? expr->shape : AN_SH_IDENT);
    an_ast_add_child(exp_nd, expr);
    an_ast_add_top(c, exp_nd);
  }

  an_apply_ast_effect(c, eff);
}

static void an_flush_top_class(an_ctx_t *c, uint32_t class_end) {
  if (c->top_class_start == TMT_AN_NONE) return;
  uint32_t start = c->top_class_start;
  c->top_class_start = TMT_AN_NONE;
  if (class_end > c->len) class_end = c->len;
  if (start >= class_end || c->buf->oom) return;

  an_ast_p_t P;
  P.ctx = c;
  P.src = c->src;
  P.pos = start;
  P.end = class_end;
  P.open_ternaries = 0U;
  P.enum_self_name = (an_str_t){ NULL, 0U, false };
  P.in_cjs_value = false;

  an_ast_node_t *cls = an_ast_parse_class(&P, 0U);
  if (cls) {
    cls->kind = AN_ND_CLASS_DECL;
    an_ast_add_top(c, cls);
    an_apply_ast_effect(c, cls->eff);
  }
}

static void an_ast_eval_enum(an_ctx_t *c, uint32_t p) {
  uint32_t save = c->pos;
  c->pos = p;
  an_skip_ws_and_comments(c);
  uint32_t ns = 0, ne = 0;
  an_str_t enum_name = { NULL, 0U, false };
  if (c->pos < c->len && an_at_id_start(c->src, c->pos, c->len)) {
    an_scan_ident(c, &ns, &ne);
    enum_name = an_decode_ident_utf8(c, ns, ne);
    if (c->root_scope) an_scope_bind_str(c, c->root_scope, enum_name, AN_BIND_LEX, AN_SH_PLAIN_OBJ);
    an_skip_ws_and_comments(c);
  }
  if (c->pos >= c->len || c->src[c->pos] != '{') {
    c->pos = save;
    return;
  }
  uint32_t body_open = c->pos;
  an_ast_p_t P;
  P.ctx = c;
  P.src = c->src;
  P.pos = body_open;
  P.end = c->len;
  P.open_ternaries = 0U;
  P.enum_self_name = enum_name;
  P.in_cjs_value = false;
  c->pos = save;

  P.pos++; /* consume '{' */
  uint8_t eff = AN_EFF_PURE;
  bool closed = false;
  while (P.pos < P.end && !c->buf->oom) {
    uint32_t ig = P.pos;
    an_ast_skip_ws(&P);
    if (P.pos >= P.end) break;
    if (P.src[P.pos] == '}') { P.pos++; closed = true; break; }
    if (P.src[P.pos] == ',') { P.pos++; continue; }
    /* Member name: ident or string (computed `[...]` in enum is effectful/non-const) */
    if (P.src[P.pos] == '\'' || P.src[P.pos] == '"') {
      an_ast_scan_string(&P, NULL, NULL);
    } else if (an_at_id_start(P.src, P.pos, P.end)) {
      an_ast_scan_ident(&P, NULL, NULL);
    } else {
      eff = AN_EFF_EFFECTFUL;
      break;
    }
    an_ast_skip_ws(&P);
    if (P.pos < P.end && P.src[P.pos] == '=' && !(P.pos + 1U < P.end && P.src[P.pos + 1U] == '=')) {
      P.pos++;
      an_ast_node_t *init = an_ast_parse_expr(&P, AN_PREC_ASSIGN, 1U);
      if (init) {
        eff = an_eff_max(eff, init->eff);
        /* In enum member initializers, object/array/template/conditional/function forms run non-trivial TS emit or effects */
        if (init->kind == AN_ND_EXPR_OBJECT || init->kind == AN_ND_EXPR_ARRAY ||
            init->kind == AN_ND_EXPR_FN || init->kind == AN_ND_EXPR_CLASS) {
          eff = AN_EFF_EFFECTFUL;
        }
      }
    }
    an_ast_skip_ws(&P);
    if (P.pos < P.end && P.src[P.pos] == ',') P.pos++;
    if (P.pos == ig) P.pos++;
  }
  if (!closed) eff = an_eff_max(eff, AN_EFF_UNKNOWN);
  an_ast_node_t *en_nd = an_ast_new(c, AN_ND_ENUM_DECL, p, P.pos, eff, AN_SH_PLAIN_OBJ);
  an_ast_add_top(c, en_nd);
  an_apply_ast_effect(c, eff);
}

static uint32_t an_compute_arrow_expr_end(an_ctx_t *c, uint32_t body_start) {
  an_ast_p_t P;
  P.ctx = c;
  P.src = c->src;
  P.pos = body_start;
  P.end = c->len;
  P.open_ternaries = 0U;
  P.enum_self_name = (an_str_t){ NULL, 0U, false };
  P.in_cjs_value = false;
  (void)an_ast_parse_expr(&P, AN_PREC_ASSIGN, 0U);
  return P.pos;
}

static void an_ast_skip_stmt(an_ast_p_t *P, uint32_t depth) {
  if (depth > AN_AST_MAX_DEPTH || P->ctx->buf->oom) { P->pos = P->end; return; }
  an_ast_skip_ws(P);
  if (P->pos >= P->end) return;
  uint8_t b = P->src[P->pos];
  if (b == ';') { P->pos++; return; }
  if (b == '{') { an_ast_skip_balanced(P, '{', '}'); return; }
  if (an_ast_kw_at(P, P->pos, "if", 2U)) {
    P->pos += 2U;
    an_ast_skip_ws(P);
    if (P->pos < P->end && P->src[P->pos] == '(') an_ast_skip_balanced(P, '(', ')');
    an_ast_skip_stmt(P, depth + 1U);
    uint32_t sp = P->pos;
    an_ast_skip_ws(P);
    if (an_ast_kw_at(P, P->pos, "else", 4U)) {
      P->pos += 4U;
      an_ast_skip_stmt(P, depth + 1U);
    } else {
      P->pos = sp;
    }
    return;
  }
  if (an_ast_kw_at(P, P->pos, "for", 3U) || an_ast_kw_at(P, P->pos, "while", 5U) || an_ast_kw_at(P, P->pos, "with", 4U)) {
    uint32_t kl = (b == 'f') ? 3U : (P->src[P->pos + 1U] == 'h' ? 5U : 4U);
    P->pos += kl;
    an_ast_skip_ws(P);
    if (kl == 3U && an_ast_kw_at(P, P->pos, "await", 5U)) { P->pos += 5U; an_ast_skip_ws(P); }
    if (P->pos < P->end && P->src[P->pos] == '(') an_ast_skip_balanced(P, '(', ')');
    an_ast_skip_stmt(P, depth + 1U);
    return;
  }
  if (an_ast_kw_at(P, P->pos, "do", 2U)) {
    P->pos += 2U;
    an_ast_skip_stmt(P, depth + 1U);
    an_ast_skip_ws(P);
    if (an_ast_kw_at(P, P->pos, "while", 5U)) {
      P->pos += 5U;
      an_ast_skip_ws(P);
      if (P->pos < P->end && P->src[P->pos] == '(') an_ast_skip_balanced(P, '(', ')');
      uint32_t sp = P->pos;
      an_ast_skip_ws(P);
      if (P->pos < P->end && P->src[P->pos] == ';') P->pos++;
      else P->pos = sp;
    }
    return;
  }
  if (an_ast_kw_at(P, P->pos, "switch", 6U)) {
    P->pos += 6U;
    an_ast_skip_ws(P);
    if (P->pos < P->end && P->src[P->pos] == '(') an_ast_skip_balanced(P, '(', ')');
    an_ast_skip_ws(P);
    if (P->pos < P->end && P->src[P->pos] == '{') an_ast_skip_balanced(P, '{', '}');
    return;
  }
  if (an_ast_kw_at(P, P->pos, "try", 3U)) {
    P->pos += 3U;
    an_ast_skip_ws(P);
    if (P->pos < P->end && P->src[P->pos] == '{') an_ast_skip_balanced(P, '{', '}');
    uint32_t sp = P->pos;
    an_ast_skip_ws(P);
    if (an_ast_kw_at(P, P->pos, "catch", 5U)) {
      P->pos += 5U;
      an_ast_skip_ws(P);
      if (P->pos < P->end && P->src[P->pos] == '(') { an_ast_skip_balanced(P, '(', ')'); an_ast_skip_ws(P); }
      if (P->pos < P->end && P->src[P->pos] == '{') an_ast_skip_balanced(P, '{', '}');
      sp = P->pos;
      an_ast_skip_ws(P);
    }
    if (an_ast_kw_at(P, P->pos, "finally", 7U)) {
      P->pos += 7U;
      an_ast_skip_ws(P);
      if (P->pos < P->end && P->src[P->pos] == '{') an_ast_skip_balanced(P, '{', '}');
    } else {
      P->pos = sp;
    }
    return;
  }
  if (an_ast_kw_at(P, P->pos, "const", 5U) || an_ast_kw_at(P, P->pos, "let", 3U) || an_ast_kw_at(P, P->pos, "var", 3U)) {
    P->pos += (b == 'c') ? 5U : 3U;
    for (;;) {
      (void)an_ast_parse_pattern(P, false, depth + 1U, NULL);
      an_ast_skip_ws(P);
      if (!P->ctx->plain_js && P->pos < P->end && P->src[P->pos] == '!') { P->pos++; an_ast_skip_ws(P); }
      if (!P->ctx->plain_js && P->pos < P->end && P->src[P->pos] == ':') {
        P->pos++;
        an_ast_parse_ts_type(P, false, depth + 1U);
        an_ast_skip_ws(P);
      }
      if (P->pos < P->end && P->src[P->pos] == '=' && !(P->pos + 1U < P->end && P->src[P->pos + 1U] == '=')) {
        P->pos++;
        (void)an_ast_parse_expr(P, AN_PREC_ASSIGN, depth + 1U);
      }
      uint32_t sp = P->pos;
      an_ast_skip_ws(P);
      if (P->pos < P->end && P->src[P->pos] == ',') { P->pos++; continue; }
      if (P->pos < P->end && P->src[P->pos] == ';') { P->pos++; break; }
      P->pos = sp;
      break;
    }
    return;
  }
  if (an_ast_kw_at(P, P->pos, "return", 6U) || an_ast_kw_at(P, P->pos, "throw", 5U)) {
    P->pos += (b == 'r') ? 6U : 5U;
    uint32_t sp = P->pos;
    bool nl = an_ast_skip_ws(P);
    if (P->pos < P->end && P->src[P->pos] == ';') { P->pos++; return; }
    if (nl || P->pos >= P->end || P->src[P->pos] == '}') { P->pos = sp; return; }
    (void)an_ast_parse_expr(P, AN_PREC_COMMA, depth + 1U);
    sp = P->pos;
    an_ast_skip_ws(P);
    if (P->pos < P->end && P->src[P->pos] == ';') P->pos++;
    else P->pos = sp;
    return;
  }
  if (an_ast_kw_at(P, P->pos, "break", 5U) || an_ast_kw_at(P, P->pos, "continue", 8U) || an_ast_kw_at(P, P->pos, "debugger", 8U)) {
    uint32_t kl = (b == 'b') ? 5U : 8U;
    P->pos += kl;
    uint32_t sp = P->pos;
    bool nl = an_ast_skip_ws(P);
    if (b != 'd' && !nl && P->pos < P->end && an_at_id_start(P->src, P->pos, P->end)) {
      an_ast_scan_ident(P, NULL, NULL);
      sp = P->pos;
      an_ast_skip_ws(P);
    }
    if (P->pos < P->end && P->src[P->pos] == ';') P->pos++;
    else P->pos = sp;
    return;
  }
  if (an_at_id_start(P->src, P->pos, P->end) && !an_ast_kw_at(P, P->pos, "function", 8U) &&
      !an_ast_kw_at(P, P->pos, "class", 5U) && !an_ast_kw_at(P, P->pos, "async", 5U)) {
    uint32_t sp = P->pos;
    an_ast_scan_ident(P, NULL, NULL);
    an_ast_skip_ws(P);
    if (P->pos < P->end && P->src[P->pos] == ':') {
      P->pos++;
      an_ast_skip_stmt(P, depth + 1U);
      return;
    }
    P->pos = sp;
  }
  (void)an_ast_parse_expr(P, AN_PREC_COMMA, depth + 1U);
  uint32_t sp = P->pos;
  an_ast_skip_ws(P);
  if (P->pos < P->end && P->src[P->pos] == ';') P->pos++;
  else P->pos = sp;
}

static void an_prescan_src(const uint8_t *src, uint32_t len, bool check_cjs,
                           bool *out_has_bs, bool *out_has_uesc, bool *out_has_cjs) {
  bool has_bs = false, has_uesc = false, has_cjs = false;
  uint32_t i = 0U;
#if !defined(TMT_SCALAR_SCANS) && (defined(__aarch64__) || defined(_M_ARM64))
  const uint8x16_t v_bs = vdupq_n_u8('\\');
  const uint8x16_t v_m = vdupq_n_u8('m'), v_o = vdupq_n_u8('o');
  const uint8x16_t v_r = vdupq_n_u8('r'), v_e = vdupq_n_u8('e'), v_x = vdupq_n_u8('x');
  while (i + 17U <= len) {
    uint8x16_t v0 = vld1q_u8(src + i);
    uint8x16_t hits = vceqq_u8(v0, v_bs);
    if (check_cjs && !has_cjs) {
      uint8x16_t v1 = vld1q_u8(src + i + 1U);
      hits = vorrq_u8(hits, vandq_u8(vceqq_u8(v0, v_m), vceqq_u8(v1, v_o)));
      hits = vorrq_u8(hits, vandq_u8(vceqq_u8(v0, v_r), vceqq_u8(v1, v_e)));
      hits = vorrq_u8(hits, vandq_u8(vceqq_u8(v0, v_e), vceqq_u8(v1, v_x)));
    }
    uint64_t mask = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(hits), 4)), 0);
    while (mask) {
      unsigned off = (unsigned)(__builtin_ctzll(mask) >> 2);
      uint32_t p = i + off;
      uint8_t c = src[p];
      if (c == '\\') {
        has_bs = true;
        if (p + 1U < len && src[p + 1U] == 'u') { has_uesc = true; has_cjs = check_cjs; }
      } else if (check_cjs && !has_cjs) {
        if ((c == 'm' && p + 6U <= len && memcmp(src + p, "module", 6U) == 0) ||
            (c == 'r' && p + 7U <= len && memcmp(src + p, "require", 7U) == 0) ||
            (c == 'e' && p + 7U <= len && memcmp(src + p, "exports", 7U) == 0)) {
          has_cjs = true;
        }
      }
      if (has_uesc && (!check_cjs || has_cjs)) {
        *out_has_bs = true; *out_has_uesc = true; *out_has_cjs = has_cjs;
        return;
      }
      mask &= ~(0xFULL << (off << 2));
    }
    i += 16U;
  }
#elif !defined(TMT_SCALAR_SCANS) && defined(__x86_64__) && defined(__SSE2__)
  const __m128i v_bs = _mm_set1_epi8('\\');
  const __m128i v_m = _mm_set1_epi8('m'), v_o = _mm_set1_epi8('o');
  const __m128i v_r = _mm_set1_epi8('r'), v_e = _mm_set1_epi8('e'), v_x = _mm_set1_epi8('x');
  while (i + 17U <= len) {
    __m128i v0 = _mm_loadu_si128((const __m128i *)(src + i));
    __m128i hits = _mm_cmpeq_epi8(v0, v_bs);
    if (check_cjs && !has_cjs) {
      __m128i v1 = _mm_loadu_si128((const __m128i *)(src + i + 1U));
      hits = _mm_or_si128(hits, _mm_and_si128(_mm_cmpeq_epi8(v0, v_m), _mm_cmpeq_epi8(v1, v_o)));
      hits = _mm_or_si128(hits, _mm_and_si128(_mm_cmpeq_epi8(v0, v_r), _mm_cmpeq_epi8(v1, v_e)));
      hits = _mm_or_si128(hits, _mm_and_si128(_mm_cmpeq_epi8(v0, v_e), _mm_cmpeq_epi8(v1, v_x)));
    }
    int mask = _mm_movemask_epi8(hits);
    while (mask) {
      unsigned off = (unsigned)__builtin_ctz((unsigned)mask);
      uint32_t p = i + off;
      uint8_t c = src[p];
      if (c == '\\') {
        has_bs = true;
        if (p + 1U < len && src[p + 1U] == 'u') { has_uesc = true; has_cjs = check_cjs; }
      } else if (check_cjs && !has_cjs) {
        if ((c == 'm' && p + 6U <= len && memcmp(src + p, "module", 6U) == 0) ||
            (c == 'r' && p + 7U <= len && memcmp(src + p, "require", 7U) == 0) ||
            (c == 'e' && p + 7U <= len && memcmp(src + p, "exports", 7U) == 0)) {
          has_cjs = true;
        }
      }
      if (has_uesc && (!check_cjs || has_cjs)) {
        *out_has_bs = true; *out_has_uesc = true; *out_has_cjs = has_cjs;
        return;
      }
      mask &= mask - 1;
    }
    i += 16U;
  }
#endif
  for (; i < len; i++) {
    uint8_t c = src[i];
    if (c == '\\') {
      has_bs = true;
      if (i + 1U < len && src[i + 1U] == 'u') { has_uesc = true; has_cjs = check_cjs; }
    } else if (check_cjs && !has_cjs) {
      if ((c == 'm' && i + 6U <= len && memcmp(src + i, "module", 6U) == 0) ||
          (c == 'r' && i + 7U <= len && memcmp(src + i, "require", 7U) == 0) ||
          (c == 'e' && i + 7U <= len && memcmp(src + i, "exports", 7U) == 0)) {
        has_cjs = true;
      }
    }
  }
  *out_has_bs = has_bs;
  *out_has_uesc = has_uesc;
  *out_has_cjs = has_cjs;
}

static int an_fast_body_skip(an_ctx_t *c, uint32_t stop_depth) {
  /* Returns: 1 = reached EOF, 0 = stopped at stop_depth '}' / 'import' / '`' cleanly, -1 = saw single '/' (rollback!) */
  const uint8_t *src = c->src;
  const uint32_t len = c->len;
  uint32_t pos = c->pos;
  while (pos < len) {
    while (pos + 17U <= len) {
      unsigned n = an_simd_fast_body_run(src + pos);
      pos += n;
      if (n < 16U) break;
    }
    if (pos >= len) { c->pos = pos; return 1; }
    uint8_t b = src[pos];
    if (b == '{') {
      c->brace_depth++;
      pos++;
      continue;
    }
    if (b == '}') {
      if (c->brace_depth <= stop_depth) {
        c->pos = pos;
        return 0; /* Let main loop close the outer function/deferred brace cleanly */
      }
      c->brace_depth--;
      pos++;
      continue;
    }
    if (b == '"' || b == '\'') {
      uint8_t q = b;
      pos++;
      while (pos < len) {
        uint8_t ch = src[pos++];
        if (ch == q) break;
        if (ch == '\\' && pos < len) { pos++; continue; }
        if (ch >= 0x80U) c->non_ascii = true;
      }
      continue;
    }
    if (b == '/') {
      if (pos + 1U < len && src[pos + 1U] == '/') {
        pos += 2U;
        while (pos < len && src[pos] != '\n' && src[pos] != '\r') {
          if (src[pos] >= 0x80U) {
            c->non_ascii = true;
            if (src[pos] == 0xE2U && pos + 2U < len && src[pos + 1U] == 0x80U &&
                (src[pos + 2U] == 0xA8U || src[pos + 2U] == 0xA9U)) {
              pos += 3U;
              break;
            }
          }
          pos++;
        }
        continue;
      }
      if (pos + 1U < len && src[pos + 1U] == '*') {
        pos += 2U;
        while (pos + 1U < len && !(src[pos] == '*' && src[pos + 1U] == '/')) {
          if (src[pos] >= 0x80U) c->non_ascii = true;
          pos++;
        }
        pos = (pos + 1U < len) ? (pos + 2U) : len;
        continue;
      }
      /* Single '/': rollback this body to the exact full-context scanner so regex vs division is 100% exact */
      return -1;
    }
    if (b == 'i' && pos + 1U < len && src[pos + 1U] == 'm') {
      if (pos + 6U <= len && memcmp(src + pos, "import", 6U) == 0 &&
          (pos == 0U || src[pos - 1U] >= 0x80U || !an_at_id_part(src, pos - 1U, len)) &&
          (pos + 6U == len || src[pos + 6U] >= 0x80U || !an_at_id_part(src, pos + 6U, len))) {
        /* Roll back to exact scanner so `import(...)`, member `import`, NBSP, and paren tracking are 100% exact. */
        return -1;
      }
      pos += 2U;
      continue;
    }
    if (b == '`') {
      return -1; /* Rollback to main loop for template literal and enclosing control-header context */
    }
    if (b >= 0x80U) {
      c->non_ascii = true;
      pos++;
      continue;
    }
    pos++;
  }
  c->pos = pos;
  return 1;
}

static bool an_span_may_have_cjs_name(const uint8_t *src, uint32_t s, uint32_t e, bool has_u_esc) {
  if (e <= s) return false;
  size_t span = (size_t)(e - s);
  if (has_u_esc && memchr(src + s, '\\', span) != NULL) return true;
  if (span < 6U) return false;
  const uint8_t *base = src + s;
  const uint8_t *end6 = src + e - 5U;
  for (const uint8_t *p = base; p < end6; ) {
    const uint8_t *hit = (const uint8_t *)memchr(p, 'm', (size_t)(end6 - p));
    if (!hit) break;
    if (memcmp(hit, "module", 6U) == 0) return true;
    p = hit + 1;
  }
  if (span < 7U) return false;
  const uint8_t *end7 = src + e - 6U;
  for (const uint8_t *p = base; p < end7; ) {
    const uint8_t *hit = (const uint8_t *)memchr(p, 'r', (size_t)(end7 - p));
    if (!hit) break;
    if (memcmp(hit, "require", 7U) == 0) return true;
    p = hit + 1;
  }
  for (const uint8_t *p = base; p < end7; ) {
    const uint8_t *hit = (const uint8_t *)memchr(p, 'e', (size_t)(end7 - p));
    if (!hit) break;
    if (memcmp(hit, "exports", 7U) == 0) return true;
    p = hit + 1;
  }
  return false;
}

static void an_ast_skip_binding_pattern_no_bind(an_ast_p_t *P) {
  an_ast_skip_ws(P);
  if (P->pos >= P->end) return;
  if (P->pos + 2U < P->end && P->src[P->pos] == '.' && P->src[P->pos + 1U] == '.' && P->src[P->pos + 2U] == '.') {
    P->pos += 3U;
    an_ast_skip_ws(P);
  }
  if (P->pos >= P->end) return;
  if (P->src[P->pos] == '{') an_ast_skip_balanced(P, '{', '}');
  else if (P->src[P->pos] == '[') an_ast_skip_balanced(P, '[', ']');
  else if (an_at_id_start(P->src, P->pos, P->end)) an_ast_scan_ident(P, NULL, NULL);
}

static uint32_t an_compute_for_stmt_end(an_ctx_t *c, uint32_t for_open_paren, uint8_t *out_for_shadow) {
  *out_for_shadow = 0U;
  an_ast_p_t P;
  P.ctx = c;
  P.src = c->src;
  P.pos = for_open_paren;
  P.end = c->len;
  P.open_ternaries = 0U;
  P.enum_self_name = (an_str_t){ NULL, 0U, false };
  P.in_cjs_value = false;
  an_ast_skip_balanced(&P, '(', ')');
  uint32_t hdr_close = P.pos;
  if (hdr_close <= for_open_paren + 2U) return 0U;
  if (!an_span_may_have_cjs_name(c->src, for_open_paren + 1U, hdr_close - 1U, c->has_u_escape)) {
    return 0U; /* Fast path: header cannot bind `require`, `module`, or `exports` */
  }
  /* Inspect whether the `for (...)` header starts with `let` or `const` and binds any CJS name */
  an_ast_p_t H = P;
  H.pos = for_open_paren + 1U;
  H.end = hdr_close - 1U;
  an_ast_skip_ws(&H);
  bool is_let = an_ast_kw_at(&H, H.pos, "let", 3U);
  bool is_const = !is_let && an_ast_kw_at(&H, H.pos, "const", 5U);
  if (!is_let && !is_const) return 0U;
  uint32_t pat_s = H.pos + (is_const ? 5U : 3U);
  H.pos = pat_s;
  /* Advance to the end of the `let`/`const` declarator list (before `;`, `of`, or `in` at depth 0) */
  for (;;) {
    an_ast_skip_binding_pattern_no_bind(&H);
    uint32_t pat_e = H.pos;
    an_collect_pattern_cjs_shadow_span(c, pat_s, pat_e, false, out_for_shadow, 0U);
    an_ast_skip_ws(&H);
    if (!c->plain_js && H.pos < H.end && H.src[H.pos] == '!') { H.pos++; an_ast_skip_ws(&H); }
    if (!c->plain_js && H.pos < H.end && H.src[H.pos] == ':') {
      H.pos++;
      an_ast_parse_ts_type(&H, false, 0U);
      an_ast_skip_ws(&H);
    }
    if (H.pos < H.end && H.src[H.pos] == '=' && !(H.pos + 1U < H.end && H.src[H.pos + 1U] == '=')) {
      H.pos++;
      (void)an_ast_parse_expr(&H, AN_PREC_ASSIGN, 0U);
      an_ast_skip_ws(&H);
    }
    if (H.pos < H.end && H.src[H.pos] == ',') {
      H.pos++;
      pat_s = H.pos;
      continue;
    }
    break;
  }
  if (*out_for_shadow == 0U) return 0U;
  an_ast_skip_stmt(&P, 0U);
  return P.pos;
}

static bool an_is_destructuring_brace_at(an_ctx_t *c, uint32_t brace_pos) {
  uint32_t fk = an_skip_ws_and_comments_back(c->src, brace_pos);
  if (an_word_before(c, fk, "const", 5U) || an_word_before(c, fk, "let", 3U) || an_word_before(c, fk, "var", 3U)) {
    return true;
  }
  if (c->cur_scope && c->cur_scope->is_pattern_brace && fk > 0U) {
    uint8_t pc = c->src[fk - 1U];
    if (pc == ':' || pc == ',' || pc == '[') return true;
  }
  if (fk > 0U && (c->src[fk - 1U] == ',' || c->src[fk - 1U] == '[')) {
    /* Fast O(1) bailout on ordinary object literals `{ a: 1 }` in large object arrays:
     * if a flat `{ ... }` contains no nested `{` and no `require`/`module`/`exports`/`\u`, `is_pattern_brace` is irrelevant! */
    uint32_t qp = brace_pos + 1U;
    uint32_t qlim = brace_pos + 256U < c->len ? brace_pos + 256U : c->len;
    bool flat_closed = false;
    while (qp < qlim) {
      uint8_t qb = c->src[qp];
      if (qb == '{') break;
      if (qb == '}') { flat_closed = true; break; }
      qp++;
    }
    if (flat_closed && !an_span_may_have_cjs_name(c->src, brace_pos + 1U, qp, c->has_u_escape)) {
      return false;
    }
    /* Verify backward first that we are on the LHS of a `const`/`let`/`var` declarator (before any `=` of this declarator)! */
    uint32_t scan = fk;
    uint32_t blim = scan > 4096U ? scan - 4096U : 0U;
    int32_t bb = 0, pb = 0, kb = 0;
    uint32_t unclosed_brackets = 0U;
    bool saw_comma = false, has_decl_kw = false;
    while (scan > blim) {
      scan = an_skip_ws_and_comments_back(c->src, scan);
      if (scan <= blim) break;
      uint8_t ch = c->src[scan - 1U];
      if (ch == '}') { bb++; scan--; continue; }
      if (ch == ')') { pb++; scan--; continue; }
      if (ch == ']') { kb++; scan--; continue; }
      if (ch == '{') {
        if (bb > 0) { bb--; scan--; continue; }
        break;
      }
      if (ch == '[') {
        if (kb > 0) {
          kb--;
        } else {
          unclosed_brackets++;
          saw_comma = false; /* commas inside `[...]` are array elements, not multi-declarator separators */
        }
        scan--;
        continue;
      }
      if (ch == '(') {
        if (pb > 0) { pb--; scan--; continue; }
        break;
      }
      if (bb == 0 && pb == 0 && kb == 0) {
        if (ch == ';') break;
        if (ch == '=' && !(scan >= 2U && (c->src[scan - 2U] == '=' || c->src[scan - 2U] == '!' ||
                                          c->src[scan - 2U] == '<' || c->src[scan - 2U] == '>'))) {
          if (!saw_comma) return false;
        }
        if (ch == ',') saw_comma = true;
        if (an_word_before(c, scan, "const", 5U) || an_word_before(c, scan, "let", 3U) || an_word_before(c, scan, "var", 3U)) {
          has_decl_kw = true;
          break;
        }
      }
      scan--;
    }
    if (!has_decl_kw) return false;
    an_ast_p_t P;
    P.ctx = c;
    P.src = c->src;
    P.pos = brace_pos;
    P.end = c->len;
    P.open_ternaries = 0U;
    P.enum_self_name = (an_str_t){ NULL, 0U, false };
    P.in_cjs_value = false;
    an_ast_skip_balanced(&P, '{', '}');
    while (unclosed_brackets > 0U && P.pos < P.end) {
      an_ast_skip_ws(&P);
      if (P.pos < P.end && P.src[P.pos] == '=' &&
          !(P.pos + 1U < P.end && (P.src[P.pos + 1U] == '=' || P.src[P.pos + 1U] == '>'))) {
        /* Default initializer `{ require } = def` directly on the pattern element itself */
        P.pos++;
        (void)an_ast_parse_expr(&P, AN_PREC_ASSIGN, 0U);
        continue;
      }
      if (P.pos < P.end && P.src[P.pos] == ',') {
        P.pos++;
        an_ast_skip_binding_pattern_no_bind(&P);
        continue;
      }
      if (P.pos < P.end && P.src[P.pos] == ']') {
        P.pos++;
        unclosed_brackets--;
        continue;
      }
      return false;
    }
    an_ast_skip_ws(&P);
    if (!c->plain_js && P.pos < P.end && P.src[P.pos] == '!') { P.pos++; an_ast_skip_ws(&P); }
    if (!c->plain_js && P.pos < P.end && P.src[P.pos] == ':') {
      P.pos++;
      an_ast_parse_ts_type(&P, false, 0U);
      an_ast_skip_ws(&P);
    }
    if (P.pos < P.end && P.src[P.pos] == '=' &&
        !(P.pos + 1U < P.end && (P.src[P.pos + 1U] == '=' || P.src[P.pos + 1U] == '>'))) {
      return true;
    }
    if (an_ast_kw_at(&P, P.pos, "of", 2U) || an_ast_kw_at(&P, P.pos, "in", 2U)) {
      return true;
    }
  }
  return false;
}

static void an_check_paren_cjs_params(an_ctx_t *c) {
  /* Called with c->pos at `(` when c->check_cjs && c->param_list_paren_depth == 0.
   * Fast filter: member calls `obj.fn(...)` and control headers `if/while/for/with/switch (...)`
   * never open a function/arrow/`catch` parameter list. */
  if (c->prev_tok == PREV_CTRL_KW) return;
  uint32_t k = an_skip_ws_back(c->src, c->pos);
  if (an_word_before(c, k, "switch", 6U)) return;
  bool is_catch = an_word_before(c, k, "catch", 5U);
  if (!is_catch && c->prev_tok == PREV_EXPR_END) {
    /* Preceded by an identifier or `]` / `)`. Check if member call `obj.foo(...)` or top-level call `foo(...)`. */
    uint32_t id_s = k;
    while (id_s > 0U && c->src[id_s - 1U] < 0x80U && (tmt_id_lut[c->src[id_s - 1U]] & 2U) != 0U) id_s--;
    uint32_t before_id = an_skip_ws_back(c->src, id_s);
    if (before_id > 0U && c->src[before_id - 1U] == '.') return; /* `obj.foo(...)` is always a call */
    if (c->brace_depth == 0U && !an_word_before(c, k, "async", 5U)) {
      /* At top-level outside `{ ... }`, `foo(...)` is a parameter list only after `[export] [default] [async] function [*] foo`. */
      uint32_t fn_k = before_id;
      if (fn_k > 0U && c->src[fn_k - 1U] == '*') fn_k = an_skip_ws_back(c->src, fn_k - 1U);
      if (!an_word_before(c, fn_k, "function", 8U)) return;
    }
  }

  uint32_t open_p = c->pos;
  uint32_t save = c->pos;
  an_skip_balanced(c, '(', ')');
  uint32_t close_p = c->pos;
  an_skip_ws_and_comments(c);
  uint32_t after = c->pos;
  c->pos = save;
  if (after >= c->len) return;

  if (is_catch && c->src[after] == '{') {
    uint8_t sh = 0U;
    an_collect_paren_cjs_shadow(c, open_p, close_p, &sh);
    c->next_fn_body_brace = after;
    c->next_fn_body_shadow = sh;
    c->next_fn_body_is_catch = true;
    return;
  }

  /* Arrow parameter list `(params) [: RetType] =>` */
  bool can_arrow = (c->prev_tok != PREV_EXPR_END) || an_word_before(c, k, "async", 5U);
  if (can_arrow && an_arrow_follows(c, after)) {
    uint8_t sh = 0U;
    an_collect_paren_cjs_shadow(c, open_p, close_p, &sh);
    /* Locate `=>` */
    uint32_t arrow_p = after;
    if (c->src[arrow_p] == ':') {
      an_ast_p_t TP = { c, c->src, arrow_p + 1U, c->len, 0U, { NULL, 0U, false }, false };
      (void)an_ast_parse_ts_type(&TP, true, 0U);
      an_ast_skip_ws(&TP);
      arrow_p = TP.pos;
    }
    if (arrow_p + 1U < c->len && c->src[arrow_p] == '=' && c->src[arrow_p + 1U] == '>') {
      c->pos = arrow_p + 2U;
      an_skip_ws_and_comments(c);
      uint32_t body_p = c->pos;
      c->pos = save;
      c->param_list_shadow = sh;
      c->param_list_paren_depth = c->paren_depth + 1U;
      if (body_p < c->len && c->src[body_p] == '{') {
        c->next_fn_body_brace = body_p;
        c->next_fn_body_shadow = sh;
      } else if (sh != 0U && body_p < c->len) {
        c->pending_arrow_expr_shadow = sh;
        c->pending_arrow_expr_end = an_compute_arrow_expr_end(c, body_p);
      }
    }
    return;
  }

  /* Function / method / constructor / accessor body `(params) [: RetType] {` */
  uint32_t brace_p = TMT_AN_NONE;
  if (c->src[after] == '{') {
    brace_p = after;
  } else if (!c->plain_js && c->src[after] == ':' && !an_ternary_open_here(c)) {
    an_ast_p_t TP = { c, c->src, after + 1U, c->len, 0U, { NULL, 0U, false }, false };
    (void)an_ast_parse_ts_type(&TP, false, 0U);
    an_ast_skip_ws(&TP);
    if (TP.pos < c->len && c->src[TP.pos] == '{') brace_p = TP.pos;
  }
  if (brace_p != TMT_AN_NONE) {
    uint8_t sh = 0U;
    an_collect_paren_cjs_shadow(c, open_p, close_p, &sh);
    c->next_fn_body_brace = brace_p;
    c->next_fn_body_shadow = sh;
    c->param_list_shadow = sh;
    c->param_list_paren_depth = c->paren_depth + 1U;
  }
}

/* -------------------------------------------------------------------------
 * Main module analyzer (Arena AST + Scoped SIMD Body Skip)
 * ------------------------------------------------------------------------- */

bool tmt_analyze_module(const uint8_t *src, uint32_t len, uint32_t opts, tmt_an_result_t *out) {
  tmt_an_result_init(out);
  if (!src || len == 0) {
    out->module_flags = TMT_AN_MOD_FACADE | TMT_AN_MOD_SIDE_EFFECT_FREE;
    return true;
  }

  an_ctx_t ctx;
  memset(&ctx, 0, sizeof(ctx));
  ctx.src = src;
  ctx.len = len;
  ctx.opts = opts;
  ctx.is_tsx = (opts & TMT_AN_OPT_TSX) != 0;
  ctx.plain_js = (opts & AN_OPT_PLAIN_JS) != 0;
  ctx.is_esm_ext = (opts & AN_OPT_ESM_FILE) != 0;
  ctx.check_cjs = (opts & TMT_AN_OPT_CJS) != 0;
  ctx.in_directive_prologue = true;
  ctx.non_ascii = (opts & TMT_AN_OPT_HAS_NON_ASCII) != 0;
  ctx.prev_tok = PREV_STMT_START;
  ctx.buf = &out->buf;
  an_arena_init(&ctx.arena);
  ctx.top_class_start = TMT_AN_NONE;
  ctx.next_fn_body_brace = TMT_AN_NONE;
  ctx.init_coerce_depth = UINT32_MAX;
  ctx.init_object_depth = UINT32_MAX;
  {
    bool has_bs = false, has_uesc = false, has_cjs = false;
    an_prescan_src(src, len, ctx.check_cjs, &has_bs, &has_uesc, &has_cjs);
    ctx.has_backslash = has_bs;
    ctx.has_u_escape = has_uesc;
    if (ctx.check_cjs && !has_cjs) ctx.check_cjs = false;
  }
  ctx.root_scope = an_scope_push(&ctx, true, false, 0U);
  ctx.program_ast = an_ast_new(&ctx, AN_ND_PROGRAM, 0U, len, AN_EFF_PURE, 0U);

  /* Skip UTF-8 BOM if present */
  if (len >= 3U && src[0] == 0xEFU && src[1] == 0xBBU && src[2] == 0xBFU) {
    ctx.non_ascii = true;
    ctx.pos = 3U;
  }
  /* Skip shebang `#!...` */
  if (ctx.pos + 1U < len && src[ctx.pos] == '#' && src[ctx.pos + 1U] == '!') {
    ctx.pos += 2U;
    while (ctx.pos < len && src[ctx.pos] != '\n' && src[ctx.pos] != '\r') {
      if (src[ctx.pos] >= 0x80U) ctx.non_ascii = true;
      ctx.pos++;
    }
  }

  an_groups_t parens = {0};
  an_pending_head_t head = { .open = TMT_AN_NONE };
  ctx.function_body = TMT_AN_NONE;
  uint32_t prev_end = 0, expression_prefix_end = TMT_AN_NONE;
  uint32_t type_literal_depth = 0;
  uint32_t fast_skip_deny_depth = 0;
  bool consumed_token = true;
  while (ctx.pos < len && !ctx.buf->oom) {
    if (consumed_token) prev_end = ctx.pos;
    consumed_token = true;
    if (fast_skip_deny_depth > 0U && ctx.brace_depth < fast_skip_deny_depth) fast_skip_deny_depth = 0U;
    /* Fast SIMD body skip inside `{ ... }` blocks (no top-level static import/export possible).
     * Stay on the scalar path at direct class-body depth or inside the evaluated part of a top-level
     * initializer so `static { ... }`, static fields, computed keys `{ [register()]: true }`, calls in
     * object literals, and decorators are never skipped. A function or arrow body inside an initializer
     * is not evaluated, so it takes the fast path again. So does an expression statement: it is an
     * effect already, and only its extent matters. */
    if (fast_skip_deny_depth == 0U && ctx.brace_depth > 0 && !ctx.check_cjs && !ctx.is_tsx &&
        ctx.class_body_depth == 0 && ctx.tmpl_depth == 0 && ctx.dyn_depth == 0 &&
        (!an_in_init(&ctx) || ctx.expr_stmt_init ||
         (ctx.deferred_body_depth > 0 && ctx.brace_depth >= ctx.deferred_body_depth))) {
      uint32_t stop_depth = (ctx.deferred_body_depth > 0 && ctx.brace_depth >= ctx.deferred_body_depth)
                              ? ctx.deferred_body_depth
                              : 1U;
      uint32_t run_start = ctx.pos;
      uint32_t save_depth = ctx.brace_depth;
      bool save_non_ascii = ctx.non_ascii;
      int fs_rc = an_fast_body_skip(&ctx, stop_depth);
      if (fs_rc < 0) {
        ctx.pos = run_start;
        ctx.brace_depth = save_depth;
        ctx.non_ascii = save_non_ascii;
        fast_skip_deny_depth = stop_depth;
      } else {
        if (fs_rc > 0) break;
        if (ctx.pos > run_start) {
          uint32_t end = an_skip_ws_back(src, ctx.pos);
          if (end > run_start) prev_end = end;
          an_update_prev_from_span(&ctx, run_start, ctx.pos);
        }
        if (ctx.pos >= len) break;
      }
    }
    if (ctx.brace_depth > 0 && ctx.brace_depth != ctx.class_body_depth &&
        !(ctx.cur_scope && ctx.cur_scope->is_class_body && ctx.brace_depth == ctx.cur_scope->brace_depth) &&
        !ctx.fn_directive_open &&
        !(ctx.has_u_escape && ctx.check_cjs) &&
        (!an_in_init(&ctx) || ctx.expr_stmt_init ||
         (ctx.class_body_depth > 0 && ctx.brace_depth > ctx.class_body_depth) ||
         (ctx.deferred_body_depth > 0 && ctx.brace_depth >= ctx.deferred_body_depth) ||
         (ctx.deferred_arrow_expr && ctx.brace_depth > ctx.deferred_arrow_brace_depth))) {
      /* The previous token only matters where the run stops, so it is derived once from the whole
       * run (the lookback reads the source, not the chunk). */
      uint32_t run_start = ctx.pos;
      while (ctx.pos + 17U <= len) {
        unsigned n = an_simd_body_run(src + ctx.pos, ctx.check_cjs, ctx.is_tsx);
        ctx.pos += n;
        if (n < 16U) break;
      }
      /* A SIMD run can end in the middle of a spread token. */
      if (ctx.pos < len && src[ctx.pos] == '.') {
        while (ctx.pos > run_start && src[ctx.pos - 1U] == '.') ctx.pos--;
      }
      if (ctx.pos > run_start) {
        /* A keyword prefix or the end of a SIMD run may fall inside a longer identifier.
         * Classify the whole word (e.g. class or somefunction) before reading the next token. */
        if (ctx.pos >= run_start + 2U && ctx.pos < len && src[ctx.pos] == '{' && src[ctx.pos - 1U] == 'u' &&
            src[ctx.pos - 2U] == '\\') {
          /* The run stopped at the `{` of a braced escape (`x\u{30}`), which is part of a name, not a
           * block: read the rest of the identifier from the escape. */
          ctx.pos -= 2U;
          an_scan_ident(&ctx, NULL, NULL);
        } else if (ctx.pos < len && an_id_byte_before(src, ctx.pos) && an_at_id_start(src, ctx.pos, len)) {
          an_scan_ident(&ctx, NULL, NULL);
        }
        uint32_t end = an_skip_ws_back(src, ctx.pos);
        if (end > run_start) prev_end = end;
        an_update_prev_from_span(&ctx, run_start, ctx.pos);
      }
      if (ctx.pos >= len) break;
    }

    uint8_t b = src[ctx.pos];
    uint32_t d = ctx.brace_depth;
    bool direct_field = d < 256U && ctx.field[d].in_class &&
                        ctx.paren_depth == ctx.brace_paren_depth[d] &&
                        ctx.bracket_depth == ctx.brace_bracket_depth[d];
    if (direct_field && b == ';') {
      ctx.field[d].is_static = ctx.field[d].in_type = ctx.field[d].in_value = false;
      if (ctx.instance_init_depth == d) ctx.instance_init_depth = 0;
    }
    bool ast_owns_effect = ctx.eval_span_active || (ctx.top_class_start != TMT_AN_NONE);

    /* What converts an operand to a primitive in an evaluated initializer: an arithmetic, bitwise, relational or
     * equality operator, `in`, and a template (its substitutions). Read here, before the branches that consume
     * some of them. A regular expression counts too, which errs on the safe side. */
    if (!ast_owns_effect && an_in_evaluated_init(&ctx)) {
      uint8_t b1 = ctx.pos + 1U < len ? src[ctx.pos + 1U] : 0U;
      bool converts =
        b == '+' || b == '-' || b == '*' || b == '%' || b == '&' || b == '|' || b == '^' || b == '~' || b == '`' ||
        (b == '/' && b1 != '/' && b1 != '*') ||
        /* In TypeScript `<` and `>` also bracket type arguments (`{} as Record<string, number>`), which are
         * written without a space inside: there only a spaced or doubled one is read as an operator. */
        (b == '<' && (ctx.plain_js || b1 <= ' ' || b1 >= 0x80U || b1 == '<' || b1 == '=' || b1 == '(' || b1 == '/')) ||
        /* A `>` that closes no bracket opened in this initializer is an operator. */
        (b == '>' && !(ctx.pos > 0U && src[ctx.pos - 1U] == '=') &&
         (ctx.plain_js || ctx.ts_angle_depth == 0U || b1 == '=' || b1 == '>' ||
          (ctx.pos > 0U && src[ctx.pos - 1U] == ' '))) ||
        ((b == '=' || b == '!') && b1 == '=') ||
        (b == 'i' && b1 == 'n' && !(ctx.pos + 2U < len && an_at_id_part(src, ctx.pos + 2U, len)) &&
         !(ctx.pos > 0U && src[ctx.pos - 1U] < 0x80U && (an_at_id_part(src, ctx.pos - 1U, len) || src[ctx.pos - 1U] == '.')));
      if (!ctx.plain_js && !converts) {
        if (b == '<') ctx.ts_angle_depth++;
        else if (b == '>' && ctx.ts_angle_depth > 0U && !(ctx.pos > 0U && src[ctx.pos - 1U] == '=')) ctx.ts_angle_depth--;
      }
      if (converts) {
        if (ctx.brace_depth < ctx.init_coerce_depth) ctx.init_coerce_depth = ctx.brace_depth;
        if (ctx.init_object_depth != UINT32_MAX && ctx.init_coerce_depth <= ctx.init_object_depth) ctx.has_unknown_effect = true;
      }
    } else {
      ctx.ts_angle_depth = 0U;
    }

    /* Whitespace (ASCII & UTF-8 NBSP/LS/PS/BOM) */
    if (an_is_ws(b)) {
      consumed_token = false;
      ctx.pos++;
      if (b == '\n' || b == '\r') an_on_line_break(&ctx);
      continue;
    }
    if (b >= 0x80U) {
      uint32_t wlen = an_utf8_ws_len(src, ctx.pos, len);
      if (wlen > 0) {
        /* U+2028 and U+2029 (E2 80 A8/A9) are line terminators. */
        bool line_break = (wlen == 3U && b == 0xE2U && (src[ctx.pos + 2U] == 0xA8U || src[ctx.pos + 2U] == 0xA9U));
        ctx.non_ascii = true;
        ctx.pos += wlen;
        consumed_token = false;
        if (line_break) an_on_line_break(&ctx);
        continue;
      }
    }

    /* Comments or regex/division */
    if (b == '/') {
      if (ctx.pos + 1U < len) {
        uint8_t n = src[ctx.pos + 1U];
        if (n == '/') {
          /* A line comment runs up to a line terminator, which ends a statement like a bare one. */
          consumed_token = false;
          an_skip_line_comment(&ctx);
          an_on_line_break(&ctx);
          continue;
        }
        if (n == '*') {
          consumed_token = false;
          uint32_t comment_start = ctx.pos;
          an_skip_block_comment(&ctx);
          if ((direct_field || ((an_in_init(&ctx) || ctx.in_type_stmt) && an_at_statement_depth(&ctx))) &&
              an_span_has_line_break(src, comment_start, ctx.pos)) {
            an_on_line_break(&ctx);
          }
          continue;
        }
      }
      bool is_regex = (ctx.prev_tok != PREV_EXPR_END);
      if (is_regex) {
        if (ctx.brace_depth == 0 && ctx.prev_tok == PREV_STMT_START) {
          /* `/re/.test(f());`: an expression statement */
          ctx.has_non_facade = true;
          ctx.has_side_effect = true;
          an_begin_expression_statement(&ctx);
        }
        an_skip_regex(&ctx);
        ctx.prev_tok = PREV_EXPR_END;
      } else {
        ctx.pos++;
        expression_prefix_end = ctx.pos;
        ctx.prev_tok = PREV_OTHER;
      }
      continue;
    }

    /* Strings */
    if (b == '\'' || b == '"') {
      ctx.type_wait_rhs = false;
      bool starts_statement = (ctx.brace_depth == 0 && ctx.prev_tok == PREV_STMT_START);
      bool fn_dir = (ctx.fn_directive_open && ctx.prev_tok == PREV_STMT_START);
      uint32_t str_s = 0, str_e = 0;
      bool str_ok = an_scan_string(&ctx, &str_s, &str_e);
      if ((ctx.in_directive_prologue && starts_statement) || fn_dir) {
        uint32_t save_p = ctx.pos;
        an_skip_ws_and_comments(&ctx);
        uint32_t q = ctx.pos;
        ctx.pos = save_p;
        bool alone = q >= len || src[q] == ';' ||
                     (an_span_has_line_break(src, save_p, q) && !an_continues_expression(&ctx, q));
        if (str_ok && alone && str_e - str_s == 10U && memcmp(src + str_s, "use strict", 10U) == 0) {
          if (starts_statement) ctx.has_use_strict = true;
          else if (ctx.cur_scope && ctx.cur_scope->fn_scope) ctx.cur_scope->fn_scope->is_strict_fn = true;
        } else if (!alone) {
          if (starts_statement) ctx.in_directive_prologue = false;
          ctx.fn_directive_open = false;
        }
      }
      if (starts_statement) {
        /* A directive (`"use strict";`) is a string statement on its own. With anything after it
         * the string starts an expression statement: `"s".length, f();`. */
        uint32_t save_p = ctx.pos;
        an_skip_ws_and_comments(&ctx);
        uint32_t q = ctx.pos;
        ctx.pos = save_p;
        bool alone = q >= len || src[q] == ';' ||
                     (an_span_has_line_break(src, save_p, q) && !an_continues_expression(&ctx, q));
        if (!alone) {
          ctx.in_directive_prologue = false;
          ctx.has_non_facade = true;
          ctx.has_side_effect = true;
          an_begin_expression_statement(&ctx);
        } else if (q < len && src[q] != ';') {
          /* Ended by a line break: the next token starts a statement (`"s"` + line break + `f()`). */
          ctx.prev_tok = PREV_STMT_START;
          continue;
        }
      } else if (!fn_dir) {
        ctx.fn_directive_open = false;
      }
      ctx.prev_tok = PREV_EXPR_END;
      continue;
    }

    if (b != ';') {
      ctx.in_directive_prologue = false;
      ctx.fn_directive_open = false;
    }

    /* Template literals */
    if (b == '`') {
      ctx.type_wait_rhs = false;
      if (ctx.brace_depth == 0 && ctx.prev_tok == PREV_STMT_START) {
        ctx.has_non_facade = true;
        ctx.has_side_effect = true;
        an_begin_expression_statement(&ctx);
      } else if (!ast_owns_effect && an_in_evaluated_init(&ctx) && ctx.prev_tok == PREV_EXPR_END) {
        ctx.has_side_effect = true; /* Tagged template: calls the tag function */
      }
      ctx.stmt_start_ident = false;
      ctx.pos++;
      if (an_scan_template_chunk(&ctx, NULL)) {
        ctx.prev_tok = PREV_OTHER;
      } else {
        ctx.prev_tok = PREV_EXPR_END;
      }
      continue;
    }

    /* Braces */
    if (b == '{') {
      if ((ctx.in_export_var || ctx.in_top_var) && ctx.init_phase == AN_INIT_PATTERN && an_at_statement_depth(&ctx)) {
        ctx.decl_destructures = true; /* the binding of this declarator is a pattern */
      }
      if (ctx.brace_depth == 0 && ctx.prev_tok == PREV_STMT_START) {
        ctx.has_non_facade = true;
        ctx.has_side_effect = true;
      }
      ctx.stmt_start_ident = false;
      bool cls_body_here = (ctx.pos != ctx.function_body) &&
                           an_class_body_here(&ctx, &head, an_nesting(&ctx), ctx.prev_tok == PREV_EXPR_END);
      bool expr_body = (ctx.pos == ctx.function_body) || cls_body_here;
      bool is_cls_body = cls_body_here ||
                         (ctx.prev_tok == PREV_DECL_KW && an_word_before(&ctx, ctx.pos, "class", 5U)) ||
                         (ctx.in_class_decl && ctx.class_body_depth == 0 && ctx.nested_class_in_extends == 0 &&
                          ctx.brace_depth == ctx.class_decl_brace_depth &&
                          ctx.paren_depth == ctx.class_decl_paren_depth &&
                          ctx.bracket_depth == ctx.class_decl_bracket_depth);
      if (!is_cls_body && ctx.check_cjs) {
        uint32_t k = an_skip_ws_and_comments_back(src, ctx.pos);
        if (k >= 5U && memcmp(src + k - 5U, "class", 5U) == 0 &&
            (k == 5U || !an_at_id_part(src, k - 6U, len))) {
          is_cls_body = true;
        } else if (k > 0U && src[k - 1U] < 0x80U && (tmt_id_lut[src[k - 1U]] & 2U) != 0) {
          uint32_t id_s2 = k;
          while (id_s2 > 0U && src[id_s2 - 1U] < 0x80U && (tmt_id_lut[src[id_s2 - 1U]] & 2U) != 0) id_s2--;
          uint32_t k2 = an_skip_ws_and_comments_back(src, id_s2);
          if (k2 >= 5U && memcmp(src + k2 - 5U, "class", 5U) == 0 &&
              (k2 == 5U || !an_at_id_part(src, k2 - 6U, len))) {
            is_cls_body = true;
          }
        }
      }
      bool in_direct_cls = (ctx.class_body_depth > 0U && ctx.brace_depth == ctx.class_body_depth) ||
                           (ctx.cur_scope && ctx.cur_scope->is_class_body && ctx.brace_depth == ctx.cur_scope->brace_depth);
      bool is_static_block = false;
      if (in_direct_cls) {
        uint32_t sk = an_skip_ws_and_comments_back(src, ctx.pos);
        if (sk >= 6U && memcmp(src + sk - 6U, "static", 6U) == 0 &&
            (sk == 6U || !an_at_id_part(src, sk - 7U, len))) {
          is_static_block = true;
        }
      }
      bool at_next_fn_brace = (ctx.pos == ctx.next_fn_body_brace);
      bool is_fn_brace = (at_next_fn_brace && !ctx.next_fn_body_is_catch) || (ctx.pos == ctx.function_body) ||
                         ctx.pending_arrow_block || is_static_block || (an_in_init(&ctx) && ctx.pending_deferred_body);
      uint8_t extra_sh = ctx.pending_scope_shadow;
      ctx.pending_scope_shadow = 0U;
      if (at_next_fn_brace) {
        extra_sh |= ctx.next_fn_body_shadow;
        ctx.next_fn_body_shadow = 0U;
        ctx.next_fn_body_is_catch = false;
        ctx.next_fn_body_brace = TMT_AN_NONE;
      }
      an_scope_pop_expired(&ctx);
      bool is_pat_brace = (!is_fn_brace && ctx.check_cjs && an_is_destructuring_brace_at(&ctx, ctx.pos));
      ctx.brace_depth++;
      if (ctx.check_cjs || ctx.brace_depth == 1U) {
        an_scope_t *bsc = an_scope_push(&ctx, is_fn_brace, false, extra_sh);
        if (bsc) {
          if (is_pat_brace) bsc->is_pattern_brace = true;
          if (is_cls_body) bsc->is_class_body = true;
          /* Static blocks have their own var scope but execute with the enclosing class. */
          if (is_static_block && bsc->parent) bsc->deferred_execution = bsc->parent->deferred_execution;
        }
      }
      ctx.fn_directive_open = ctx.check_cjs && is_fn_brace;
      /* A TSX type literal can contain a call signature starting with <T>.
       * Keep the annotation context through its members and nested literals. */
      if (ctx.is_tsx && !ctx.plain_js && !type_literal_depth &&
          (ctx.prev_tok == PREV_TYPE_CTX || ctx.in_type_stmt ||
           (an_in_init(&ctx) && ctx.init_phase == AN_INIT_TYPE))) {
        type_literal_depth = ctx.brace_depth;
      }
      if (ctx.brace_depth < 256U) {
        memset(&ctx.field[ctx.brace_depth], 0, sizeof(ctx.field[0]));
        ctx.field[ctx.brace_depth].in_class = is_cls_body;
        if (ctx.field[d].in_type && ctx.pos < ctx.field[d].type_end) {
          ctx.field[ctx.brace_depth].in_type = true;
          ctx.field[ctx.brace_depth].type_end = ctx.field[d].type_end;
        }
        ctx.brace_paren_depth[ctx.brace_depth] = ctx.paren_depth;
        ctx.brace_bracket_depth[ctx.brace_depth] = ctx.bracket_depth;
        bool in_expr = (ctx.prev_tok == PREV_OTHER || ctx.prev_tok == PREV_KEYWORD_DIV);
        if (ctx.block_after_colon == ctx.pos + 1U) {
          in_expr = false; /* `case 1: {}`, `{ label: {} }` */
        } else if (expr_body) {
          in_expr = true; /* `return function () {} / 2` */
        } else if (ctx.prev_tok == PREV_DECL_KW && an_word_before(&ctx, ctx.pos, "class", 5U)) {
          in_expr = true; /* `class {`: a class without a name is an expression */
        } else if (in_expr) {
          /* Not the body of an arrow function or a block after `else` / `do`, nor a body after a
           * TypeScript return type that ends in `>` or `void`. */
          uint32_t k = ctx.pos;
          k = an_skip_ws_back(src, k);
          bool after_gt = k > 0 && src[k - 1U] == '>' &&
                          ((k >= 2U && src[k - 2U] == '=') || an_angle_closes_type(src, k));
          if (after_gt || an_word_before(&ctx, ctx.pos, "else", 4U) ||
              an_word_before(&ctx, ctx.pos, "do", 2U) || an_word_before(&ctx, ctx.pos, "void", 4U)) {
            in_expr = false;
          }
        }
        uint64_t bit = (uint64_t)1 << (ctx.brace_depth & 63U);
        if (in_expr) ctx.brace_in_expr[ctx.brace_depth >> 6] |= bit;
        else ctx.brace_in_expr[ctx.brace_depth >> 6] &= ~bit;
        if (!ast_owns_effect && in_expr && !expr_body && an_in_evaluated_init(&ctx)) {
          /* An operator of the same initializer that is not inside this literal may reach it through other
           * expressions (`+(0, { valueOf })`, `+(null ?? { valueOf })`, a comment in between). */
          uint32_t at = ctx.brace_depth - 1U;
          if (ctx.init_object_depth == UINT32_MAX || at > ctx.init_object_depth) ctx.init_object_depth = at;
          if (ctx.init_coerce_depth <= ctx.init_object_depth) ctx.has_unknown_effect = true;
        }
      }
      if (ctx.in_class_decl && ctx.class_body_depth == 0 &&
          ctx.nested_class_in_extends == 0 &&
          ctx.brace_depth == ctx.class_decl_brace_depth + 1U &&
          ctx.paren_depth == ctx.class_decl_paren_depth &&
          ctx.bracket_depth == ctx.class_decl_bracket_depth) {
        ctx.class_body_depth = ctx.brace_depth;
        ctx.in_class_decl = false;
      } else if (an_in_init(&ctx) && ctx.pending_deferred_body && ctx.deferred_body_depth == 0 &&
                 ctx.paren_depth == ctx.pending_deferred_paren_depth) {
        ctx.deferred_body_depth = ctx.brace_depth;
        ctx.deferred_is_arrow_block = ctx.pending_arrow_block;
        ctx.pending_arrow_block = false;
        ctx.pending_deferred_body = false;
      }
      ctx.pos++;
      ctx.prev_tok = PREV_STMT_START;
      continue;
    }
    if (b == '}') {
      if (ctx.brace_depth == type_literal_depth) type_literal_depth = 0;
      bool closes_expr_brace = ctx.brace_depth > 1U && ctx.brace_depth < 256U &&
                               (ctx.brace_in_expr[ctx.brace_depth >> 6] >> (ctx.brace_depth & 63U)) & 1U;
      if (!ast_owns_effect && ctx.brace_depth > 0U && ctx.brace_depth < 256U && an_in_evaluated_init(&ctx) &&
          ((ctx.brace_in_expr[ctx.brace_depth >> 6] >> (ctx.brace_depth & 63U)) & 1U)) {
        /* `({ valueOf() { ... } }) + 1` */
        uint32_t saved = ctx.pos;
        do { ctx.pos++; an_skip_ws_and_comments(&ctx); } while (ctx.pos < len && src[ctx.pos] == ')');
        uint8_t n0 = ctx.pos < len ? src[ctx.pos] : 0U, n1 = ctx.pos + 1U < len ? src[ctx.pos + 1U] : 0U;
        if (n0 == '+' || n0 == '-' || n0 == '*' || n0 == '/' || n0 == '%' || n0 == '<' || n0 == '>' || n0 == '&' ||
            n0 == '|' || n0 == '^' || ((n0 == '=' || n0 == '!') && n1 == '=')) {
          ctx.has_unknown_effect = true;
        }
        ctx.pos = saved;
      }
      if (ctx.instance_init_depth == ctx.brace_depth) ctx.instance_init_depth = 0;
      bool type_brace = d < 256U && ctx.field[d].in_type && !ctx.field[d].in_class;
      if (ctx.brace_depth > 0) ctx.brace_depth--;
      if (ctx.brace_depth < 256U && ctx.field[ctx.brace_depth].in_class &&
          !ctx.field[ctx.brace_depth].in_value && !type_brace) {
        ctx.field[ctx.brace_depth].in_type = ctx.field[ctx.brace_depth].is_static = false;
      }
      an_scope_pop_expired(&ctx);
      if (ctx.in_class_decl && ctx.nested_class_in_extends > 0 &&
          ctx.brace_depth == ctx.class_decl_brace_depth) {
        ctx.nested_class_in_extends--;
      }
      if (ctx.class_body_depth > 0 && ctx.brace_depth < ctx.class_body_depth) {
        ctx.class_body_depth = 0;
        if (ctx.brace_depth == 0 && ctx.top_class_start != TMT_AN_NONE) {
          an_flush_top_class(&ctx, ctx.pos + 1U);
        }
      }
      /* Inside an initializer, a `}` that closes a function or arrow body, or that returns to the
       * statement's own depth (object literal, class body), ends an operand: a call, a division or
       * the end of the statement can follow it. */
      bool closes_init_operand = an_in_init(&ctx) && an_at_statement_depth(&ctx);
      if (ctx.deferred_body_depth > 0 && ctx.brace_depth < ctx.deferred_body_depth) {
        ctx.deferred_body_depth = 0;
        closes_init_operand = true;
        if (ctx.deferred_is_arrow_block) ctx.arrow_block_end = ctx.pos + 1U;
        ctx.deferred_is_arrow_block = false;
      }
      if (ctx.deferred_arrow_expr && ctx.brace_depth < ctx.deferred_arrow_brace_depth) {
        ctx.deferred_arrow_expr = false;
      }
      if (an_in_init(&ctx) && !(ctx.expr_stmt_init && ctx.brace_depth > 0)) {
        /* A parameter list and the expression body of an arrow function hold no statements at their
         * own level: a `}` that returns to it closes an object literal, a pattern or a nested
         * function, so a `/` after it divides. */
        bool in_params = (ctx.pending_deferred_body && ctx.paren_depth > ctx.pending_deferred_paren_depth) ||
                         (ctx.arrow_params_depth > 0 && ctx.paren_depth >= ctx.arrow_params_depth);
        if ((in_params && ctx.brace_depth == ctx.params_brace_depth) ||
            (ctx.deferred_arrow_expr && ctx.brace_depth == ctx.deferred_arrow_brace_depth)) {
          closes_init_operand = true;
        }
        /* Nor does the evaluated part of an initializer: every `}` there closes an object literal,
         * a class expression or a body that was skipped. */
        if (!an_in_deferred_export_init(&ctx) && !an_in_class_body(&ctx)) closes_init_operand = true;
        if (ctx.untracked_arrow_block_depth == ctx.brace_depth + 1U) {
          ctx.untracked_arrow_block_depth = 0;
          ctx.arrow_block_end = ctx.pos + 1U;
        }
      }
      ctx.pos++;
      if (ctx.tmpl_depth > 0 && ctx.tmpl_brace_stack[ctx.tmpl_depth - 1U] == ctx.brace_depth) {
        ctx.tmpl_depth--;
        if (an_scan_template_chunk(&ctx, NULL)) {
          ctx.prev_tok = PREV_OTHER;
        } else {
          ctx.prev_tok = PREV_EXPR_END;
        }
      } else if (ctx.jsx_expr_depth > 0 && ctx.jsx_expr_brace_stack[ctx.jsx_expr_depth - 1U] == ctx.brace_depth) {
        uint8_t kind = ctx.jsx_expr_kind_stack[--ctx.jsx_expr_depth];
        if (kind == 2U) {
          an_scan_jsx_open_tag(&ctx);
        } else {
          an_skip_jsx_child_text(&ctx);
        }
      } else {
        /* Inside a body that is skipped, the `}` of an object literal ends an operand as well. Class
         * members and the top level keep the statement start that their effect rules look for. */
        if (ctx.class_body_depth > 0 && ctx.brace_depth == ctx.class_body_depth) {
          /* No class member starts with a regular expression: a `/` after a `}` at member level
           * divides the function, class or object that the `}` closed. */
          uint32_t save_p = ctx.pos;
          an_skip_ws_and_comments(&ctx);
          if (ctx.pos < len && src[ctx.pos] == '/') closes_init_operand = true;
          ctx.pos = save_p;
        } else if (closes_expr_brace) {
          closes_init_operand = true;
        }
        ctx.prev_tok = closes_init_operand ? PREV_EXPR_END : PREV_STMT_START;
        if (ctx.in_type_stmt && !an_in_init(&ctx) && an_at_statement_depth(&ctx)) {
          /* The `}` of an interface, a declared module or an object type ends the type statement
           * unless the type goes on (`{ a: 1 } | B`, `Foo<{ a: 1 }>`, `{ a: 1 }[]`). */
          uint32_t save_p = ctx.pos;
          an_skip_ws_and_comments(&ctx);
          uint32_t q = ctx.pos;
          ctx.pos = save_p;
          uint8_t nb = (q < len) ? src[q] : 0;
          bool type_continues = nb == '|' || nb == '&' || nb == '[' || nb == '.' || nb == ',' || nb == '?' ||
                                nb == ':' || nb == '>' || nb == '=' || an_match_kw(&ctx, q, "extends", 7U);
          if (!type_continues) {
            ctx.in_type_stmt = false;
            ctx.type_wait_rhs = false;
          }
        }
      }
      continue;
    }

    /* Punctuation */
    if (b == ';') {
      uint32_t semi_pos = ctx.pos;
      ctx.pos++;
      ctx.stmt_start_ident = false;
      if (ctx.brace_depth == 0) {
        ctx.in_type_stmt = false;
        ctx.type_wait_rhs = false;
        ctx.ternary_depth = 0;
        an_end_init_at(&ctx, semi_pos);
      }
      an_scope_pop_expired(&ctx);
      ctx.prev_tok = PREV_STMT_START;
      continue;
    }
    if (b == ',') {
      uint32_t comma_pos = ctx.pos;
      ctx.pos++;
      ctx.stmt_start_ident = false;
      an_scope_pop_expired(&ctx);
      if (an_in_pattern_default(&ctx) && an_nesting(&ctx) == ctx.pattern_default_nesting) {
        ctx.pattern_default_nesting = 0;
      }
      if (ctx.deferred_arrow_expr &&
          ctx.brace_depth == ctx.deferred_arrow_brace_depth &&
          ctx.paren_depth == ctx.deferred_arrow_paren_depth &&
          ctx.bracket_depth == ctx.deferred_arrow_bracket_depth) {
        ctx.deferred_arrow_expr = false;
      }
      if (an_in_init(&ctx) && an_at_statement_depth(&ctx) &&
          !(ctx.init_phase == AN_INIT_TYPE && ctx.type_angle_open > 0)) {
        if (!ctx.in_default_expr && ctx.eval_span_active) {
          an_flush_eval_span(&ctx, comma_pos);
        }
        an_reset_deferred(&ctx);
        /* A top-level `,` separates declarators. `export default` takes a single expression, so
         * nothing is declared after a `,` there. */
        if (!ctx.in_default_expr) ctx.init_phase = AN_INIT_PATTERN;
        ctx.decl_destructures = false;
        ctx.init_coerce_depth = UINT32_MAX;
        ctx.init_object_depth = UINT32_MAX;
        if (ctx.in_export_var) {
          an_skip_ws_and_comments(&ctx);
          uint32_t pattern_start = ctx.pos;
          an_parse_binding_pattern(&ctx, ctx.export_var_stmt_start, ctx.export_var_kind, ctx.export_var_flags, 0);
          if (!(ctx.export_var_flags & TMT_AN_FLAG_TYPE_ONLY)) {
            an_begin_eval_span(&ctx, AN_SPAN_DECLARATOR, pattern_start, ctx.export_var_kind);
          }
          ctx.prev_tok = PREV_EXPR_END;
          if (pattern_start < len && (src[pattern_start] == '{' || src[pattern_start] == '[')) {
            ctx.pos = pattern_start;
            ctx.prev_tok = PREV_OTHER;
          }
          continue;
        }
        if (ctx.in_top_var) {
          an_begin_eval_span(&ctx, AN_SPAN_DECLARATOR, ctx.pos, ctx.top_var_kind);
        }
      }
      ctx.prev_tok = PREV_OTHER;
      continue;
    }
    if (b == ':') {
      ctx.pos++;
      bool was_label = ctx.stmt_start_ident;
      ctx.stmt_start_ident = false;
      if (ctx.deferred_arrow_expr &&
          ctx.brace_depth == ctx.deferred_arrow_brace_depth &&
          ctx.paren_depth == ctx.deferred_arrow_paren_depth &&
          ctx.bracket_depth == ctx.deferred_arrow_bracket_depth) {
        /* `c ? () => a : b` ends the arrow body at `:`. In `x => x ? a : b` the `:` belongs to a
         * conditional inside the body. */
        if (ctx.deferred_arrow_ternaries > 0) ctx.deferred_arrow_ternaries--;
        else ctx.deferred_arrow_expr = false;
      }
      if (an_ternary_open_here(&ctx)) {
        ctx.ternary_depth--;
        expression_prefix_end = ctx.pos;
        ctx.prev_tok = PREV_OTHER;
      } else if (was_label) {
        if (ctx.in_default_expr && an_at_statement_depth(&ctx)) an_end_init(&ctx); /* `label:` is no expression */
        ctx.prev_tok = PREV_STMT_START;
      } else {
        /* Directly in a block, a function body or a `switch` body, a `:` that closes no conditional
         * ends a label or a `case`/`default` clause (top-level labels are found above). Object keys sit
         * in an expression brace and member type annotations in a class body or a type statement. */
        if (ctx.brace_depth > 0U && ctx.brace_depth < 256U &&
            ctx.paren_depth == ctx.brace_paren_depth[ctx.brace_depth] &&
            ctx.bracket_depth == ctx.brace_bracket_depth[ctx.brace_depth] &&
            !((ctx.brace_in_expr[ctx.brace_depth >> 6] >> (ctx.brace_depth & 63U)) & 1U) &&
            ctx.class_body_depth != ctx.brace_depth && !ctx.in_type_stmt) {
          uint32_t save_p = ctx.pos;
          an_skip_ws_and_comments(&ctx);
          if (ctx.pos < len && src[ctx.pos] == '{') ctx.block_after_colon = ctx.pos + 1U;
          ctx.pos = save_p;
        }
        /* A `:` right after a declarator's binding starts its TypeScript type annotation. */
        if ((ctx.in_export_var || ctx.in_top_var) && ctx.init_phase == AN_INIT_PATTERN && an_at_statement_depth(&ctx)) {
          ctx.init_phase = AN_INIT_TYPE;
        }
        /* Field annotations are direct class members. Nested object values are expressions. */
        bool class_member = !ctx.plain_js && direct_field && !ctx.field[d].in_value;
        if (class_member && !ctx.field[d].in_type) {
          /* The type parser balances nested type arguments and object types, stopping before a method body or initializer. */
          an_ast_p_t type = { &ctx, src, ctx.pos, len, 0U, { NULL, 0U, false }, false };
          (void)an_ast_parse_ts_type(&type, false, 0U);
          ctx.field[d].type_end = type.pos;
          ctx.field[d].in_type = true;
        }
        ctx.prev_tok = (ctx.brace_depth == 0 || class_member) ? PREV_TYPE_CTX : PREV_OTHER;
      }
      continue;
    }
    if (b == '=' && ctx.pos + 1U < len && src[ctx.pos + 1U] == '>') {
      ctx.pos += 2U;
      ctx.stmt_start_ident = false;
      if (an_in_init(&ctx) && !an_in_evaluated_init(&ctx) && ctx.init_phase != AN_INIT_TYPE &&
          ctx.untracked_arrow_block_depth == 0) {
        /* An arrow function nested in a part that is not evaluated: only the end of its block body
         * is noted, for the line-break rule. */
        uint32_t save_p = ctx.pos;
        an_skip_ws_and_comments(&ctx);
        if (ctx.pos < len && src[ctx.pos] == '{') ctx.untracked_arrow_block_depth = ctx.brace_depth + 1U;
        ctx.pos = save_p;
      }
      /* `=>` inside a type annotation belongs to a function type and defers nothing. */
      if (an_in_evaluated_init(&ctx)) {
        uint32_t save_p = ctx.pos;
        an_skip_ws_and_comments(&ctx);
        if (ctx.pos < len && src[ctx.pos] == '{') {
          ctx.pending_deferred_body = true;
          ctx.params_brace_depth = ctx.brace_depth;
          ctx.pending_arrow_block = true;
          ctx.pending_deferred_paren_depth = ctx.paren_depth;
        } else {
          ctx.deferred_arrow_expr = true;
          ctx.deferred_arrow_ternaries = 0;
          ctx.deferred_arrow_brace_depth = ctx.brace_depth;
          ctx.deferred_arrow_paren_depth = ctx.paren_depth;
          ctx.deferred_arrow_bracket_depth = ctx.bracket_depth;
        }
        ctx.pos = save_p;
      }
      ctx.prev_tok = PREV_OTHER;
      continue;
    }
    if (b == '=' || b == '|' || b == '&') {
      ctx.stmt_start_ident = false;
      if (ctx.in_type_stmt) ctx.type_wait_rhs = true;
      if (b == '=' && direct_field && !ctx.field[d].in_value &&
          (ctx.field[d].in_type ? ctx.pos >= ctx.field[d].type_end : an_is_assignment_eq(src, ctx.pos, len))) {
        ctx.field[d].in_type = false;
        ctx.field[d].in_value = true;
        if (!ctx.field[d].is_static && !ctx.instance_init_depth) ctx.instance_init_depth = d;
      }
      if (b == '=' && an_in_init(&ctx) && an_is_assignment_eq(src, ctx.pos, len)) {
        if (ctx.init_phase != AN_INIT_VALUE) {
          /* The `=` after a declarator's binding or type starts its value. Deeper ones are the
           * defaults of a binding pattern, except inside a default, where `=` assigns:
           * `{ a = (b = 1) }`, `[a = b = 1]`. */
          if (an_at_statement_depth(&ctx)) {
            if (!(ctx.init_phase == AN_INIT_TYPE && ctx.type_angle_open > 0)) {
              /* A binding pattern reads the properties of the value, or iterates it: a getter, a proxy or an
               * iterator of the value runs, as with a member access. */
              if (!ast_owns_effect && (ctx.in_export_var || ctx.in_top_var) && ctx.decl_destructures) {
                /* Even a literal value reads through its prototype chain (`{ __proto__: p }`, a name it does not
                 * define, the iterator of an array), where other code may have put a getter. */
                ctx.has_unknown_effect = true;
              }
              ctx.decl_destructures = false;
              ctx.init_phase = AN_INIT_VALUE;
              ctx.type_angle_open = 0;
            }
          } else if (an_in_pattern_default(&ctx)) {
            if (!ast_owns_effect && an_in_evaluated_init(&ctx)) ctx.has_side_effect = true;
          } else if (an_in_evaluated_init(&ctx)) {
            ctx.pattern_default_nesting = an_nesting(&ctx);
          }
        } else if (!ast_owns_effect && an_in_evaluated_init(&ctx)) {
          /* An assignment in the evaluated expression. Parameter defaults are not seen here: a
           * parameter list is not evaluated. */
          ctx.has_side_effect = true;
        }
      }
      ctx.pos++;
      ctx.prev_tok = PREV_OTHER;
      continue;
    }
    if (b == '.') {
      ctx.stmt_start_ident = false;
      if (ctx.init_phase == AN_INIT_PATTERN && an_in_init(&ctx) && !an_at_statement_depth(&ctx) &&
          ctx.pos + 2U < len && src[ctx.pos + 1U] == '.' && src[ctx.pos + 2U] == '.' &&
          !an_in_pattern_default(&ctx)) {
        /* The rest element of a binding pattern reads nothing that a plain element does not. */
        ctx.pos += 3U;
        ctx.prev_tok = PREV_OTHER;
        continue;
      }
      if (ctx.brace_depth == 0 && ctx.prev_tok == PREV_STMT_START) {
        ctx.has_non_facade = true; /* `.5.toFixed(f());`: an expression statement */
        ctx.has_side_effect = true;
      } else if (!ast_owns_effect && an_in_evaluated_init(&ctx)) {
        ctx.has_unknown_effect = true;
      }
      if (ctx.pos + 2U < len && src[ctx.pos + 1U] == '.' && src[ctx.pos + 2U] == '.') {
        ctx.pos += 3U;
        ctx.prev_tok = PREV_OTHER;
        continue;
      }
      ctx.pos++;
      ctx.prev_tok = PREV_DOT;
      continue;
    }
    if (b == '@') {
      ctx.stmt_start_ident = false;
      if (ctx.brace_depth == 0 || (!ast_owns_effect && ctx.class_body_depth > 0 && ctx.brace_depth == ctx.class_body_depth)) {
        ctx.has_side_effect = true;
      }
      ctx.pos++;
      ctx.prev_tok = PREV_OTHER;
      continue;
    }
    if (b == '(') {
      ctx.stmt_start_ident = false;
      if (ctx.check_cjs && ctx.param_list_paren_depth == 0U) {
        an_check_paren_cjs_params(&ctx);
      }
      if (ctx.brace_depth == 0 && ctx.prev_tok == PREV_STMT_START) {
        ctx.has_non_facade = true;
        ctx.has_side_effect = true;
        an_begin_expression_statement(&ctx);
      } else if (ctx.in_class_decl) {
        if (!ast_owns_effect && ctx.prev_tok == PREV_EXPR_END) ctx.has_side_effect = true; /* Call in a class extends clause */
      } else if (an_in_evaluated_init(&ctx) && !ctx.has_side_effect &&
                 /* `function (` and `function name(` open a parameter list. */
                 !(ctx.pending_deferred_body && ctx.paren_depth == ctx.pending_deferred_paren_depth)) {
        /* A `(` in the evaluated part of an initializer opens a call, a parameter list or a grouping.
         * What follows the matching `)` tells them apart. Once an effect is known the lookahead is
         * skipped: it could change nothing. */
        bool after_operand = (ctx.prev_tok == PREV_EXPR_END);
        uint32_t after = an_after_paren_group(&ctx);
        if (an_arrow_follows(&ctx, after) && (!after_operand || an_word_before(&ctx, ctx.pos, "async", 5U))) {
          /* `(...) =>` or `async (...) =>`: parameter defaults and types run nothing at load. */
          ctx.arrow_params_depth = ctx.paren_depth + 1U;
          ctx.params_brace_depth = ctx.brace_depth;
        } else if (after_operand && ctx.brace_depth > 0 && after < len && src[after] == '{') {
          /* `name(...) {` in an object literal defines a method: no call is followed by `{`. */
          ctx.pending_arrow_block = false;
          ctx.pending_deferred_body = true;
          ctx.params_brace_depth = ctx.brace_depth;
          ctx.pending_deferred_paren_depth = ctx.paren_depth;
        } else if (!ast_owns_effect && after_operand) {
          ctx.has_side_effect = true; /* Function call */
        }
      }
      uint8_t kind = ctx.pos == head.open ? head.kind :
                     ctx.prev_tok == PREV_CTRL_KW ? AN_CONTROL_HEAD : AN_GROUP;
      if (ctx.check_cjs && kind == AN_CONTROL_HEAD) {
        uint32_t fk = an_skip_ws_and_comments_back(src, ctx.pos);
        if (an_word_before(&ctx, fk, "await", 5U)) {
          fk = an_skip_ws_and_comments_back(src, fk - 5U);
        }
        if (an_word_before(&ctx, fk, "for", 3U)) {
          uint8_t for_sh = 0U;
          uint32_t fend = an_compute_for_stmt_end(&ctx, ctx.pos, &for_sh);
          if (fend > ctx.pos && for_sh != 0U) {
            an_scope_t *fsc = an_scope_push(&ctx, false, false, for_sh);
            if (fsc) {
              fsc->is_for_scope = true;
              fsc->for_end_pos = fend;
            }
          }
        }
      }
      an_set_group(&ctx, &parens, ctx.paren_depth, kind);
      ctx.paren_depth++;
      ctx.pos++;
      ctx.prev_tok = PREV_OTHER;
      continue;
    }
    if (b == ')') {
      uint8_t closed = AN_GROUP;
      if (ctx.paren_depth > 0) {
        ctx.paren_depth--;
        closed = an_group_at(&parens, ctx.paren_depth);
        an_set_group(&ctx, &parens, ctx.paren_depth, AN_GROUP);
      }
      if (ctx.deferred_arrow_expr && ctx.paren_depth < ctx.deferred_arrow_paren_depth) {
        ctx.deferred_arrow_expr = false;
      }
      ctx.pos++;
      an_scope_pop_expired(&ctx);
      if (ctx.param_list_paren_depth > 0U && ctx.paren_depth < ctx.param_list_paren_depth) {
        ctx.param_list_paren_depth = 0U;
        ctx.param_list_shadow = 0U;
        if (ctx.pending_arrow_expr_shadow != 0U) {
          an_scope_t *asc = an_scope_push(&ctx, true, true, ctx.pending_arrow_expr_shadow);
          if (asc) asc->arrow_end_pos = ctx.pending_arrow_expr_end;
          ctx.pending_arrow_expr_shadow = 0U;
          ctx.pending_arrow_expr_end = 0U;
        }
      }
      if (ctx.arrow_params_depth > ctx.paren_depth) ctx.arrow_params_depth = 0;
      if (ctx.dyn_depth > 0 && ctx.dyn_paren_stack[ctx.dyn_depth - 1U] == ctx.paren_depth) {
        uint32_t ridx = ctx.dyn_rec_stack[--ctx.dyn_depth];
        if (ridx < ctx.buf->count) {
          ctx.buf->data[(size_t)ridx * TMT_AN_RECORD_WORDS + 2U] = ctx.pos;
        }
      }
      if (closed == AN_FUNCTION_PARAMS) {
        uint32_t save = ctx.pos;
        an_skip_ws_and_comments(&ctx);
        if (ctx.pos < len && src[ctx.pos] == '{') ctx.function_body = ctx.pos;
        ctx.pos = save;
      }
      ctx.prev_tok = closed == AN_CONTROL_HEAD ? PREV_STMT_START : PREV_EXPR_END;
      continue;
    }
    if (b == '[') {
      if ((ctx.in_export_var || ctx.in_top_var) && ctx.init_phase == AN_INIT_PATTERN && an_at_statement_depth(&ctx)) {
        ctx.decl_destructures = true; /* the binding of this declarator is a pattern */
      }
      ctx.stmt_start_ident = false;
      if (ctx.brace_depth == 0 && ctx.prev_tok == PREV_STMT_START) {
        ctx.has_non_facade = true;
        ctx.has_side_effect = true;
        an_begin_expression_statement(&ctx);
      } else if (!ast_owns_effect && an_in_evaluated_init(&ctx)) {
        if (ctx.prev_tok == PREV_EXPR_END) {
          ctx.has_unknown_effect = true; /* Index access may invoke a getter */
        } else if (ctx.brace_depth > 0 && !ctx.has_unknown_effect && !ctx.has_side_effect) {
          /* Inside an object literal `[` opens an array literal or a computed key. A computed key
           * (`[k]: v`, `[k]() {}`, `[k]<T>() {}`) converts its operand to a property key, which can
           * run code; an array literal is as pure as its elements. */
          uint32_t save_p = ctx.pos;
          /* A key that is one string literal (`["k"]: v`) converts nothing. */
          bool literal_key = false;
          ctx.pos++;
          an_skip_ws_and_comments(&ctx);
          if (ctx.pos < len && (src[ctx.pos] == '"' || src[ctx.pos] == '\'') && an_scan_string(&ctx, NULL, NULL)) {
            an_skip_ws_and_comments(&ctx);
            literal_key = ctx.pos < len && src[ctx.pos] == ']';
          }
          ctx.pos = save_p;
          an_skip_balanced(&ctx, '[', ']');
          an_skip_ws_and_comments(&ctx);
          uint32_t after = ctx.pos;
          ctx.pos = save_p;
          if (!literal_key && after < len && (src[after] == ':' || src[after] == '(' || src[after] == '<')) {
            ctx.has_unknown_effect = true;
          }
        }
      } else if (!ast_owns_effect && ctx.class_body_depth > 0 && ctx.brace_depth == ctx.class_body_depth) {
        ctx.has_unknown_effect = true;
      }
      ctx.bracket_depth++;
      ctx.pos++;
      ctx.prev_tok = PREV_OTHER;
      continue;
    }
    if (b == ']') {
      ctx.type_wait_rhs = false;
      ctx.stmt_start_ident = false;
      if (ctx.bracket_depth > 0) ctx.bracket_depth--;
      if (ctx.deferred_arrow_expr && ctx.bracket_depth < ctx.deferred_arrow_bracket_depth) {
        ctx.deferred_arrow_expr = false;
      }
      ctx.pos++;
      an_scope_pop_expired(&ctx);
      ctx.prev_tok = PREV_EXPR_END;
      continue;
    }
    if (b == '?' && ctx.pos + 1U < len && src[ctx.pos + 1U] == '.' &&
        !(ctx.pos + 2U < len && src[ctx.pos + 2U] >= '0' && src[ctx.pos + 2U] <= '9')) {
      ctx.stmt_start_ident = false;
      if (!ast_owns_effect && an_in_evaluated_init(&ctx)) {
        ctx.has_unknown_effect = true;
      }
      ctx.pos += 2U;
      ctx.prev_tok = PREV_DOT;
      continue;
    }

    /* Keywords & identifiers */
    if (an_at_id_start(src, ctx.pos, len)) {
      uint32_t id_start = ctx.pos;
      bool cjs_decl_checked = false;
      /* Fast dispatch on first byte for target keywords */
      if (ctx.prev_tok != PREV_DOT && ctx.prev_tok != PREV_DECL_KW) {
        if (b == 'i' && an_match_kw(&ctx, id_start, "import", 6U)) {
          uint32_t after = id_start + 6U;
          /* Exclude object property `{ import: 1 }` */
          uint32_t probe = after;
          while (probe < len && an_is_ws(src[probe])) probe++;
          if (probe < len && src[probe] == ':') {
            ctx.pos = after;
            ctx.prev_tok = PREV_EXPR_END;
            continue;
          }
          ctx.pos = after;
          if (ctx.brace_depth == 0) {
            if (!an_in_init(&ctx) && ctx.prev_tok == PREV_STMT_START) {
              /* `import(x).then(...)` / `import.meta.y = ...` as a statement of its own */
              uint32_t p2 = ctx.pos;
              while (p2 < len && an_is_ws(src[p2])) p2++;
              if (p2 < len && (src[p2] == '(' || src[p2] == '.')) an_begin_expression_statement(&ctx);
            }
            if (an_in_init(&ctx) && ctx.paren_depth == 0 && ctx.bracket_depth == 0) {
              /* Check if this is a dynamic `import(...)` inside initializer vs new top-level `import` statement */
              uint32_t p2 = ctx.pos;
              while (p2 < len && an_is_ws(src[p2])) p2++;
              if (p2 >= len || (src[p2] != '(' && src[p2] != '.')) {
                an_end_init_at(&ctx, id_start);
                ctx.in_type_stmt = false;
              }
            }
            an_parse_static_import(&ctx, id_start, false);
            ctx.type_wait_rhs = false;
          } else {
            an_skip_ws_and_comments(&ctx);
            if (ctx.pos < len && src[ctx.pos] == '(') {
              /* Leave method parameters and body to the normal scope scanner. */
              bool member = ctx.class_body_depth == ctx.brace_depth ||
                (ctx.brace_depth < 256U && ((ctx.brace_in_expr[ctx.brace_depth >> 6] >> (ctx.brace_depth & 63U)) & 1U));
              if (member) {
                uint32_t body = an_after_paren_group(&ctx);
                if (body < len && src[body] == '{') {
                  ctx.prev_tok = PREV_EXPR_END;
                  continue;
                }
              }
              an_parse_dynamic_import(&ctx, id_start, ctx.in_type_stmt || ctx.prev_tok == PREV_TYPE_CTX ||
                                      (d < 256U && ctx.field[d].in_type));
            } else if (ctx.pos < len && src[ctx.pos] == '.') {
              uint32_t save = ctx.pos;
              ctx.pos++;
              an_skip_ws_and_comments(&ctx);
              if (an_match_kw(&ctx, ctx.pos, "meta", 4U)) {
                ctx.pos += 4U;
                an_parse_import_meta(&ctx, id_start);
              } else {
                ctx.pos = save;
                ctx.prev_tok = PREV_EXPR_END;
              }
            } else {
              ctx.prev_tok = PREV_EXPR_END;
            }
          }
          continue;
        }

        if (b == 'e' && ctx.brace_depth == 0 && an_match_kw(&ctx, id_start, "export", 6U)) {
          uint32_t after = id_start + 6U;
          uint32_t probe = after;
          while (probe < len && an_is_ws(src[probe])) probe++;
          if (probe < len && src[probe] == ':') {
            ctx.pos = after;
            ctx.prev_tok = PREV_EXPR_END;
            continue;
          }
          an_end_init_at(&ctx, id_start);
          ctx.in_type_stmt = false;
          ctx.type_wait_rhs = false;
          ctx.pos = after;
          an_parse_static_export(&ctx, id_start);
          continue;
        }

        if (ctx.in_class_decl && b == 'e' && an_match_kw(&ctx, id_start, "extends", 7U)) {
          if (!ast_owns_effect) ctx.has_unknown_effect = true;
          ctx.pos = id_start + 7U;
          ctx.prev_tok = PREV_OTHER;
          continue;
        }
        if (((ctx.class_body_depth > 0 && ctx.brace_depth == ctx.class_body_depth) ||
             (ctx.cur_scope && ctx.cur_scope->is_class_body && ctx.brace_depth == ctx.cur_scope->brace_depth)) &&
            b == 's' && an_match_kw(&ctx, id_start, "static", 6U)) {
          ctx.pos = id_start + 6U;
          {
            uint32_t save_p = ctx.pos;
            an_skip_ws_and_comments(&ctx);
            if (direct_field && !ctx.field[d].in_value && ctx.pos < len &&
                src[ctx.pos] != '=' && src[ctx.pos] != ':' && src[ctx.pos] != '(' && src[ctx.pos] != '{')
              ctx.field[d].is_static = true;
            if (ctx.pos < len && src[ctx.pos] == '{') {
              ctx.next_fn_body_brace = ctx.pos;
              ctx.next_fn_body_is_catch = false;
              ctx.next_fn_body_shadow = 0U;
              if (!ast_owns_effect && ctx.class_body_depth > 0 && ctx.brace_depth == ctx.class_body_depth) {
                ctx.has_side_effect = true;
              }
            } else if (!ast_owns_effect && ctx.class_body_depth > 0 && ctx.brace_depth == ctx.class_body_depth) {
              ctx.has_unknown_effect = true;
            }
            ctx.pos = save_p;
          }
          ctx.prev_tok = PREV_OTHER;
          continue;
        }

        if (ctx.check_cjs) {
          if (b == 'r' && an_match_kw(&ctx, id_start, "require", 7U)) {
            cjs_decl_checked = true;
            if (!an_check_local_cjs_decl(&ctx, id_start, id_start + 7U) &&
                !an_cjs_is_shadowed(&ctx, AN_SHADOW_REQUIRE)) {
              ctx.pos = id_start + 7U;
              an_parse_require_call(&ctx, id_start);
              continue;
            }
          } else if (b == 'm' && an_match_kw(&ctx, id_start, "module", 6U)) {
            cjs_decl_checked = true;
            if (!an_check_local_cjs_decl(&ctx, id_start, id_start + 6U) &&
                !an_cjs_is_shadowed(&ctx, AN_SHADOW_MODULE)) {
              ctx.pos = id_start + 6U;
              an_try_parse_cjs_export(&ctx, id_start, true);
              continue;
            }
          } else if (b == 'e' && an_match_kw(&ctx, id_start, "exports", 7U)) {
            cjs_decl_checked = true;
            if (!an_check_local_cjs_decl(&ctx, id_start, id_start + 7U) &&
                !an_cjs_is_shadowed(&ctx, AN_SHADOW_EXPORTS)) {
              ctx.pos = id_start + 7U;
              an_try_parse_cjs_export(&ctx, id_start, false);
              continue;
            }
          }
        }
      }

      /* Ordinary identifier */
      uint32_t id_s = 0, id_e = 0;
      an_scan_ident(&ctx, &id_s, &id_e);
      uint32_t id_len = id_e - id_s;
      ctx.type_wait_rhs = false;
      bool after_dot = (ctx.prev_tok == PREV_DOT);
      if (ctx.check_cjs && !after_dot && !cjs_decl_checked &&
          (id_len == 6U || id_len == 7U || (ctx.has_u_escape && id_len >= 6U))) {
        if (!an_check_local_cjs_decl(&ctx, id_s, id_e) && ctx.has_u_escape && ctx.prev_tok != PREV_DECL_KW) {
          an_str_t dec = an_decode_ident_utf8(&ctx, id_s, id_e);
          if (dec.escaped && dec.len == 7U && memcmp(dec.ptr, "require", 7U) == 0 &&
              !an_cjs_is_shadowed(&ctx, AN_SHADOW_REQUIRE)) {
            an_parse_require_call(&ctx, id_s);
            continue;
          }
        }
      }
      /* TypeScript `expr as T` / `expr satisfies T`: the operator follows a complete operand on the
       * same line (a line break before it would have ended the statement). A type follows. */
      bool ts_type_operator = false;
      if (!after_dot) {
        bool in_object = ctx.brace_depth > 0 && ctx.brace_depth < 256U &&
                         ((ctx.brace_in_expr[ctx.brace_depth >> 6] >> (ctx.brace_depth & 63U)) & 1U);
        bool after_key = in_object && prev_end && src[prev_end - 1U] == ':';
        an_note_head(&ctx, id_s, prev_end, after_key || prev_end == expression_prefix_end, an_nesting(&ctx), &head);
      }
      /* `of` is the keyword of `for (x of y)` only after the binding it iterates into: a name, `]` or
       * `}`. Anywhere else (after an operator, `(`, `,`, at the start of a statement) it is a name. */
      bool of_is_name = false;
      if (id_len == 2U && src[id_s] == 'o' && src[id_s + 1U] == 'f' && ctx.prev_tok != PREV_EXPR_END &&
          ctx.prev_tok != PREV_DOT) {
        uint32_t k = an_skip_ws_and_comments_back(src, id_s);
        of_is_name = !(k > 0 && (src[k - 1U] == '}' || src[k - 1U] == ']'));
      }
      if (after_dot) {
        /* `obj.delete`, `obj.class`, `obj.function` */
      } else if (ctx.in_class_decl && id_len == 5U && memcmp(src + id_s, "class", 5U) == 0) {
        ctx.nested_class_in_extends++;
      } else if (ctx.in_class_decl && id_len == 7U && memcmp(src + id_s, "extends", 7U) == 0) {
        /* `class extends Base`: directly after `class` the keyword dispatch above is skipped. */
        if (!ast_owns_effect) ctx.has_unknown_effect = true;
      } else if (an_in_evaluated_init(&ctx)) {
        /* Followed by `:` these words are object literal keys. */
        uint32_t save_p = ctx.pos;
        an_skip_ws_and_comments(&ctx);
        uint32_t after_id = ctx.pos;
        ctx.pos = save_p;
        /* No expression has one of these words directly before a `:`, in a conditional or not. */
        bool is_key = (after_id < len && src[after_id] == ':');
        if (is_key) {
          /* `{ new: 1 }`, `{ function: f() }` */
        } else if (id_len == 3U && memcmp(src + id_s, "new", 3U) == 0) {
          if (!ast_owns_effect) ctx.has_side_effect = true;
        } else if (id_len == 6U && memcmp(src + id_s, "delete", 6U) == 0) {
          if (!ast_owns_effect) ctx.has_side_effect = true;
        } else if (id_len == 5U && memcmp(src + id_s, "await", 5U) == 0) {
          if (!ast_owns_effect) ctx.has_unknown_effect = true; /* Reads `then` of the operand */
        } else if (id_len == 8U && memcmp(src + id_s, "function", 8U) == 0) {
          ctx.pending_arrow_block = false;
          ctx.pending_deferred_body = true;
          ctx.params_brace_depth = ctx.brace_depth;
          ctx.pending_deferred_paren_depth = ctx.paren_depth;
        } else if (id_len == 5U && memcmp(src + id_s, "class", 5U) == 0) {
          ctx.in_class_decl = true;
          ctx.class_decl_brace_depth = ctx.brace_depth;
          ctx.class_decl_paren_depth = ctx.paren_depth;
          ctx.class_decl_bracket_depth = ctx.bracket_depth;
          ctx.nested_class_in_extends = 0;
        } else if (ctx.prev_tok == PREV_EXPR_END &&
                   ((id_len == 2U && memcmp(src + id_s, "as", 2U) == 0) ||
                    (id_len == 9U && memcmp(src + id_s, "satisfies", 9U) == 0))) {
          ts_type_operator = true;
        }
      }
      bool after_ts_type_operator = (ctx.prev_tok == PREV_TYPE_CTX);
      bool begins_expression_statement = false;
      ctx.stmt_start_ident = false;
      if (ctx.brace_depth == 0 && ctx.prev_tok == PREV_STMT_START) {
        /* Top-level non-import/export statement: check if pure declaration or side effect */
        /* `type`, `declare` and `async` are also plain names in JavaScript (`type = f();`). They
         * introduce a declaration only when a name follows on the same line, which no JavaScript
         * statement has after a name. */
        uint32_t same_line = ctx.pos;
        while (same_line < len && (src[same_line] == ' ' || src[same_line] == '\t')) same_line++;
        bool name_follows = same_line > ctx.pos && an_at_id_start(src, same_line, len) &&
                            !an_match_kw(&ctx, same_line, "in", 2U) && !an_match_kw(&ctx, same_line, "instanceof", 10U);
        bool is_type_decl = name_follows &&
          ((id_len == 4U && memcmp(src + id_s, "type", 4U) == 0) ||
           (id_len == 9U && memcmp(src + id_s, "interface", 9U) == 0) ||
           (id_len == 7U && memcmp(src + id_s, "declare", 7U) == 0));
        bool is_enum = (id_len == 4U && memcmp(src + id_s, "enum", 4U) == 0);
        bool is_const_enum = false;
        bool is_abstract_class = false;
        if (!is_enum && ((id_len == 5U && memcmp(src + id_s, "const", 5U) == 0) ||
                         (id_len == 8U && memcmp(src + id_s, "abstract", 8U) == 0))) {
          uint32_t save_p = ctx.pos;
          an_skip_ws_and_comments(&ctx);
          if (id_len == 5U) is_const_enum = an_match_kw(&ctx, ctx.pos, "enum", 4U);
          else is_abstract_class = an_match_kw(&ctx, ctx.pos, "class", 5U);
          uint32_t next_p = ctx.pos;
          ctx.pos = save_p;
          if (is_const_enum) an_note_enum_members(&ctx, next_p + 4U);
        }
        if (is_enum) an_note_enum_members(&ctx, ctx.pos);
        if (is_abstract_class) {
          /* `abstract class`: the `class` keyword that follows starts the declaration. */
          ctx.has_non_facade = true;
          if (!ctx.in_type_stmt) ctx.top_class_start = id_s;
          continue;
        }
        if (is_type_decl) {
          ctx.in_type_stmt = true;
        } else if (is_const_enum) {
          ctx.has_non_facade = true; /* The `enum` keyword that follows is not at a statement start. */
        } else {
          ctx.has_non_facade = true;
          if (id_len == 5U && memcmp(src + id_s, "class", 5U) == 0) {
            if (ctx.top_class_start == TMT_AN_NONE) ctx.top_class_start = id_s;
            ctx.in_class_decl = true;
            ctx.class_decl_brace_depth = ctx.brace_depth;
            ctx.class_decl_paren_depth = ctx.paren_depth;
            ctx.class_decl_bracket_depth = ctx.bracket_depth;
            ctx.nested_class_in_extends = 0;
            uint32_t sp = ctx.pos, cs = 0, ce = 0;
            an_skip_ws_and_comments(&ctx);
            if (!an_match_kw(&ctx, ctx.pos, "extends", 7U) && an_scan_ident(&ctx, &cs, &ce) && ctx.root_scope) {
              an_scope_bind_raw(&ctx, ctx.root_scope, cs, ce, AN_BIND_LEX, AN_SH_CLASS);
            }
            ctx.pos = sp;
          }
          bool is_fn_decl =
            (id_len == 8U && memcmp(src + id_s, "function", 8U) == 0) ||
            (id_len == 5U && memcmp(src + id_s, "async", 5U) == 0 &&
             an_match_kw(&ctx, same_line, "function", 8U));
          if (is_fn_decl && ctx.root_scope) {
            uint32_t sp = ctx.pos, fs = 0, fe = 0;
            if (id_len == 5U) ctx.pos = same_line + 8U;
            an_skip_ws_and_comments(&ctx);
            if (ctx.pos < len && src[ctx.pos] == '*') { ctx.pos++; an_skip_ws_and_comments(&ctx); }
            if (an_scan_ident(&ctx, &fs, &fe)) {
              an_scope_bind_raw(&ctx, ctx.root_scope, fs, fe, AN_BIND_FN, AN_SH_FN);
            }
            ctx.pos = sp;
          }
          bool is_var_decl =
            (id_len == 5U && memcmp(src + id_s, "const", 5U) == 0) ||
            (id_len == 3U && memcmp(src + id_s, "let", 3U) == 0) ||
            (id_len == 3U && memcmp(src + id_s, "var", 3U) == 0);
          if (is_var_decl) {
            uint32_t vkind = (id_len == 5U) ? TMT_AN_DECL_CONST :
                             (src[id_s] == 'l' ? TMT_AN_DECL_LET : TMT_AN_DECL_VAR);
            an_end_init_at(&ctx, id_s);
            ctx.in_top_var = true;
            ctx.top_var_kind = vkind;
            an_begin_eval_span(&ctx, AN_SPAN_DECLARATOR, ctx.pos, vkind);
          }
          bool is_pure_decl =
            is_var_decl ||
            (id_len == 8U && memcmp(src + id_s, "function", 8U) == 0) ||
            (id_len == 5U && memcmp(src + id_s, "class", 5U) == 0) ||
            (id_len == 5U && memcmp(src + id_s, "async", 5U) == 0 &&
             an_match_kw(&ctx, same_line, "function", 8U)) ||
            is_enum;
          if (!is_pure_decl) {
            ctx.stmt_start_ident = true;
            ctx.has_side_effect = true;
            /* TypeScript `namespace N {` / `module "m" {` open a block of statements. */
            bool opens_namespace =
              ((id_len == 9U && memcmp(src + id_s, "namespace", 9U) == 0) ||
               (id_len == 6U && memcmp(src + id_s, "module", 6U) == 0)) &&
              (name_follows || (same_line < len && (src[same_line] == '"' || src[same_line] == '\'')));
            if (!opens_namespace && !an_is_statement_keyword(src + id_s, id_len)) begins_expression_statement = true;
          }
        }
      }
      if (after_dot) {
        ctx.prev_tok = PREV_EXPR_END;
      } else if (id_len == 4U && memcmp(src + id_s, "void", 4U) == 0 &&
                 (an_in_init(&ctx) ? ctx.init_phase == AN_INIT_TYPE : ctx.in_type_stmt)) {
        ctx.prev_tok = PREV_EXPR_END; /* The type `void`, as in `declare function f(): void` */
      } else if (id_len == 2U && memcmp(src + id_s, "of", 2U) == 0 && of_is_name) {
        ctx.prev_tok = PREV_EXPR_END;
      } else if (ts_type_operator || (after_ts_type_operator && id_len == 6U &&
                 memcmp(src + id_s, "typeof", 6U) == 0 && !ctx.plain_js)) {
        ctx.prev_tok = PREV_TYPE_CTX;
      } else if (after_ts_type_operator && id_len == 5U && memcmp(src + id_s, "const", 5U) == 0) {
        ctx.prev_tok = PREV_EXPR_END; /* `as const` completes the operand */
      } else {
        ctx.prev_tok = an_classify_ident(src + id_s, id_len);
      }
      if (begins_expression_statement) an_begin_expression_statement(&ctx);
      continue;
    }

    /* Numbers */
    if (b >= '0' && b <= '9') {
      ctx.type_wait_rhs = false;
      if (ctx.brace_depth == 0 && ctx.prev_tok == PREV_STMT_START) {
        ctx.has_non_facade = true; /* `1..toString(f());`: an expression statement */
        ctx.has_side_effect = true;
        an_begin_expression_statement(&ctx);
      }
      AN_SCAN_NUMBER(src, ctx.pos, len);
      ctx.prev_tok = PREV_EXPR_END;
      continue;
    }

    /* JSX tag text guard in TSX mode: handle `<Tag ...>...</Tag>`, `<>...</>`, and closing `</Tag>` */
    if (ctx.is_tsx && !type_literal_depth && b == '<' && ctx.pos + 1U < len) {
      uint8_t nb = src[ctx.pos + 1U];
      if (nb == '/') {
        /* Closing JSX tag `</Tag>` or `</>` — consume to '>' so '/' is never treated as a regex! */
        ctx.pos += 2U;
        while (ctx.pos < len && src[ctx.pos] != '>') {
          if (src[ctx.pos] >= 0x80U) ctx.non_ascii = true;
          ctx.pos++;
        }
        if (ctx.pos < len) ctx.pos++;
        if (ctx.jsx_depth > 0) {
          ctx.jsx_depth--;
          if (ctx.jsx_depth > an_current_jsx_base(&ctx)) {
            an_skip_jsx_child_text(&ctx);
            continue;
          }
        }
        ctx.prev_tok = PREV_EXPR_END;
        continue;
      }
      bool in_jsx_children = (ctx.jsx_depth > an_current_jsx_base(&ctx));
      if ((in_jsx_children || ctx.prev_tok != PREV_EXPR_END) && (nb == '>' || an_at_id_start(src, ctx.pos + 1U, len))) {
        bool is_ts_generic = false;
        if (!in_jsx_children && nb != '>') {
          uint32_t save_p = ctx.pos;
          ctx.pos++;
          uint32_t ts_id_s = 0, ts_id_l = 0;
          if (an_scan_ident(&ctx, &ts_id_s, &ts_id_l)) {
            an_skip_ws_and_comments(&ctx);
            if (ctx.pos < len) {
              uint8_t la = src[ctx.pos];
              if (la == ',' || la == '=' || an_match_kw(&ctx, ctx.pos, "extends", 7U)) {
                is_ts_generic = true;
              }
            }
          }
          ctx.pos = save_p;
        }
        if (!is_ts_generic) {
          /* An element or fragment calls the configured JSX factory when evaluated. */
          if (an_in_evaluated_init(&ctx) ||
              (ctx.brace_depth == 0 && ctx.prev_tok == PREV_STMT_START)) {
            ctx.has_side_effect = true;
            ctx.has_non_facade = true;
          }
          ctx.stmt_start_ident = false;
          ctx.pos++;
          an_scan_jsx_open_tag(&ctx);
          continue;
        }
      }
    }

    if (b == '<' && an_in_init(&ctx) && ctx.deferred_body_depth == 0) {
      if (ctx.pos + 1U < len && src[ctx.pos + 1U] == '<' &&
          !(ctx.prev_tok == PREV_EXPR_END && !ctx.plain_js && ctx.pos + 2U < len && src[ctx.pos + 2U] != '=')) {
        /* `<<`: a shift, never the start of type arguments. A following `=` is scanned on its own.
         * After an operand it may also open type arguments that start with a type parameter list,
         * `F<<T>(x: T) => T>`: the span reader below decides, and a shift remains otherwise. */
        ctx.stmt_start_ident = false;
        ctx.pos += 2U;
        ctx.prev_tok = PREV_OTHER;
        continue;
      }
      /* TypeScript type arguments (`new Map<K, V>()`, `f<T>(x)`, `x as Map<K, V>`) or type parameters
       * (`<T, U>(a: T) => a`). The span holds only types: its commas separate no declarators and after
       * it the scan goes on as if it were absent, so `f<T>(x)` and tag<T>`x` still count as calls. */
      bool after_operand = (ctx.prev_tok == PREV_EXPR_END);
      /* The analyzer is not told whether the source is JavaScript, where `a < b > c` compares. The
       * `<` is certain to open types in a type annotation, and where no JavaScript expression can
       * have a `<`: right after an operator or an opening bracket, or after `export default`. */
      bool certain = (ctx.init_phase == AN_INIT_TYPE);
      if (!certain && !after_operand) {
        uint32_t k = ctx.pos;
        k = an_skip_ws_back(src, k);
        uint8_t pb = (k > 0) ? src[k - 1U] : 0;
        certain = pb == '=' || pb == '(' || pb == ',' || pb == '[' || pb == '{' || pb == '?' || pb == ':' ||
                  pb == '!' || pb == '&' || pb == '|' || pb == '+' || pb == '-' || pb == '*' || pb == '%' ||
                  pb == '^' || pb == '~' || pb == ';' || (pb == '>' && k >= 2U && src[k - 2U] == '=') ||
                  an_word_before(&ctx, ctx.pos, "default", 7U) || an_word_before(&ctx, ctx.pos, "class", 5U) ||
                  an_word_before(&ctx, ctx.pos, "function", 8U);
      }
      bool member = false;
      bool has_import = false;
      bool has_comma = false;
      bool js_unsafe = false;
      uint32_t type_end = an_match_type_angle(&ctx, ctx.pos, !certain, &member, &has_import, &has_comma, &js_unsafe);
      if (type_end != 0 && !certain) {
        /* Elsewhere the span is taken for types only when TypeScript syntax around it says so, or
         * when what follows the `>` makes the two readings indistinguishable to this scan. An
         * `import(...)` inside loads a module if the span is a comparison after all, so it is then
         * left to the ordinary scan, which records a dynamic import. */
        bool in_class_heritage = ctx.in_class_decl && ctx.paren_depth == ctx.class_decl_paren_depth &&
                                 ctx.brace_depth == ctx.class_decl_brace_depth;
        /* A comma at the statement's own depth in a declaration separates declarators, and no
         * declarator is `name > ...`: with one inside, the span is no comparison. */
        bool comma_between_declarators = has_comma && (ctx.in_export_var || ctx.in_top_var) &&
                                         an_at_statement_depth(&ctx);
        bool typescript_only = in_class_heritage || comma_between_declarators ||
                               an_empty_parens_follow(&ctx, type_end) ||
                               (after_operand && an_follows_type_operator(&ctx, ctx.pos));
        bool ends_line = false;
        if (!typescript_only &&
            (has_import || js_unsafe || !an_can_follow_type_args(&ctx, type_end, ctx.pending_deferred_body, &ends_line))) {
          type_end = 0;
        }
        if (ends_line) {
          if (ctx.eval_span_active) ctx.eval_span_ambiguous = true;
          else ctx.has_unknown_effect = true;
          type_end = 0;
        }
      }
      bool shift = ctx.pos + 1U < len && src[ctx.pos + 1U] == '<';
      if (type_end == 0 && ctx.init_phase == AN_INIT_TYPE) {
        /* Not read as one span, but in a type annotation it still opens type arguments. */
        ctx.type_angle_open += shift ? 2U : 1U;
        ctx.stmt_start_ident = false;
        ctx.pos += shift ? 2U : 1U;
        ctx.prev_tok = PREV_OTHER;
        continue;
      }
      if (type_end == 0 && shift) {
        ctx.stmt_start_ident = false; /* `a << b`: a shift after all */
        ctx.pos += 2U;
        ctx.prev_tok = PREV_OTHER;
        continue;
      }
      if (type_end != 0) {
        /* The span is read whole, its `>` included: the bracket counted for this `<` is closed. */
        if (ctx.ts_angle_depth > 0U) ctx.ts_angle_depth--;
        if (!ast_owns_effect && member && an_in_evaluated_init(&ctx)) ctx.has_unknown_effect = true;
        if (has_import) an_record_type_imports(&ctx, ctx.pos, type_end);
        for (uint32_t p = ctx.pos; p < type_end && !ctx.non_ascii; p++) {
          if (src[p] >= 0x80U) ctx.non_ascii = true;
        }
        ctx.stmt_start_ident = false;
        ctx.pos = type_end;
        ctx.prev_tok = after_operand ? PREV_EXPR_END : PREV_OTHER;
        continue;
      }
    }
    if (b == '>' && an_in_init(&ctx) && ctx.init_phase == AN_INIT_TYPE && ctx.type_angle_open > 0) {
      ctx.type_angle_open--; /* closes type arguments the span reader could not match */
      ctx.stmt_start_ident = false;
      ctx.pos++;
      ctx.prev_tok = PREV_EXPR_END;
      continue;
    }
    if (b == '>' && ctx.in_type_stmt && !an_in_init(&ctx)) {
      /* A type statement has no comparisons: `>` closes type arguments and ends an operand. */
      ctx.stmt_start_ident = false;
      ctx.pos++;
      ctx.prev_tok = PREV_EXPR_END;
      continue;
    }
    if ((b == '+' || b == '-') && ctx.pos + 1U < len && src[ctx.pos + 1U] == b && an_in_init(&ctx)) {
      if (!ast_owns_effect && an_in_evaluated_init(&ctx)) ctx.has_side_effect = true; /* `++` / `--` write to their operand */
      if (ctx.prev_tok == PREV_EXPR_END) {
        /* Postfix: the operand stays complete, so a line break after it can end the statement. */
        ctx.stmt_start_ident = false;
        ctx.pos += 2U;
        ctx.postfix_update_end = ctx.pos;
        continue;
      }
    }
    if ((b == '+' || b == '-') && ctx.pos + 1U < len && src[ctx.pos + 1U] == b && ctx.prev_tok == PREV_EXPR_END) {
      /* Postfix `x++` anywhere else: still an operand, so a `/` after it divides. (Were it a prefix
       * `++` after a line break, an operand would follow it before any `/` all the same.) */
      ctx.stmt_start_ident = false;
      ctx.pos += 2U;
      continue;
    }
    if (b == '?' && !(ctx.pos + 1U < len && src[ctx.pos + 1U] == '?') && !(ctx.pos > 0 && src[ctx.pos - 1U] == '?')) {
      uint32_t save_p = ctx.pos;
      ctx.pos++;
      an_skip_ws_and_comments(&ctx);
      if (ctx.pos < len && src[ctx.pos] != ':' && src[ctx.pos] != ',' && src[ctx.pos] != ')') {
        if (ctx.ternary_depth < AN_TERNARY_STACK) {
          ctx.ternary_brace[ctx.ternary_depth] = ctx.brace_depth;
          ctx.ternary_paren[ctx.ternary_depth] = ctx.paren_depth;
          ctx.ternary_bracket[ctx.ternary_depth] = ctx.bracket_depth;
        }
        ctx.ternary_depth++;
        if (ctx.deferred_arrow_expr &&
            ctx.brace_depth == ctx.deferred_arrow_brace_depth &&
            ctx.paren_depth == ctx.deferred_arrow_paren_depth &&
            ctx.bracket_depth == ctx.deferred_arrow_bracket_depth) {
          ctx.deferred_arrow_ternaries++;
        }
      }
      ctx.pos = save_p;
    }
    if (ctx.brace_depth == 0 && ctx.prev_tok == PREV_STMT_START &&
        (b == '!' || b == '~' || b == '+' || b == '-')) {
      ctx.has_non_facade = true;
      ctx.has_side_effect = true;
      an_begin_expression_statement(&ctx);
    }
    ctx.stmt_start_ident = false;
    if (b == '!' && ctx.prev_tok == PREV_EXPR_END && !(ctx.pos + 1U < len && src[ctx.pos + 1U] == '=')) {
      /* TypeScript non-null assertion `x!`: the operand stays complete, so `f!()` is a call and
       * `a!.b` a member access. JavaScript has no `!` after an operand other than `!=` / `!==`. */
      ctx.pos++;
      continue;
    }
    if (b >= 0x80U) ctx.non_ascii = true;
    ctx.pos++;
    ctx.prev_tok = PREV_OTHER;
  }

  an_end_init_at(&ctx, len);
  if (ctx.top_class_start != TMT_AN_NONE) {
    an_flush_top_class(&ctx, len);
  }
  if (!out->buf.oom && !ctx.arena.oom) {
    an_finalize_cjs_records(&ctx);
  } else {
    out->buf.oom = true;
  }
  an_arena_free(&ctx.arena);
  free(ctx.root_sym_ht);
  free(head.heritage.extra);
  free(parens.extra);
  if (out->buf.oom) {
    tmt_an_result_free(out);
    return false;
  }

  uint32_t mflags = 0;
  if (ctx.has_esm) mflags |= TMT_AN_MOD_HAS_ESM;
  if (ctx.has_cjs) mflags |= TMT_AN_MOD_HAS_CJS;
  if (!ctx.has_non_facade) mflags |= TMT_AN_MOD_FACADE;
  if (!ctx.has_side_effect) {
    if (ctx.has_unknown_effect) mflags |= TMT_AN_MOD_SIDE_EFFECT_UNKNOWN;
    else mflags |= TMT_AN_MOD_SIDE_EFFECT_FREE;
  }
  if (ctx.non_ascii) mflags |= TMT_AN_MOD_NON_ASCII;
  if (ctx.has_import_meta) mflags |= TMT_AN_MOD_HAS_IMPORT_META;
  if (ctx.meta_url) mflags |= TMT_AN_MOD_META_URL;
  if (ctx.meta_resolve) mflags |= TMT_AN_MOD_META_RESOLVE;
  if (ctx.meta_dirname) mflags |= TMT_AN_MOD_META_DIRNAME;
  if (ctx.meta_filename) mflags |= TMT_AN_MOD_META_FILENAME;
  if (ctx.meta_hot) mflags |= TMT_AN_MOD_META_HOT;
  if (ctx.has_top_import) mflags |= TMT_AN_MOD_HAS_TOP_LEVEL_IMPORT;
  out->module_flags = mflags;

  if (ctx.non_ascii && (opts & TMT_AN_OPT_UTF16_OFFS)) {
    if (!an_convert_offsets_to_utf16(src, len, &out->buf)) {
      tmt_an_result_free(out);
      return false;
    }
  }

  return true;
}

/* -------------------------------------------------------------------------
 * Parallel C11 batch analyzer (in-memory & disk-backed)
 * ------------------------------------------------------------------------- */

#ifndef __wasm__
static uint8_t *an_read_file(const char *path, uint32_t *out_len, int32_t *out_err) {
  *out_len = 0;
  *out_err = 0;
#ifdef _WIN32
  int fd = _open(path, _O_RDONLY | _O_BINARY);
#else
  int fd = open(path, O_RDONLY);
#endif
  if (fd < 0) {
    *out_err = errno ? errno : -1;
    return NULL;
  }
  struct stat st;
  if (fstat(fd, &st) != 0) {
    *out_err = errno ? errno : -1;
#ifdef _WIN32
    _close(fd);
#else
    close(fd);
#endif
    return NULL;
  }
  if (st.st_size < 0 || (uint64_t)st.st_size > 0x7FFFFFFFU) {
    *out_err = EFBIG;
#ifdef _WIN32
    _close(fd);
#else
    close(fd);
#endif
    return NULL;
  }
  uint32_t size = (uint32_t)st.st_size;
  uint8_t *buf = (uint8_t *)malloc((size_t)size + 1U);
  if (!buf) {
    *out_err = ENOMEM;
#ifdef _WIN32
    _close(fd);
#else
    close(fd);
#endif
    return NULL;
  }
  uint32_t done = 0;
  while (done < size) {
#ifdef _WIN32
    int n = _read(fd, buf + done, size - done);
#else
    ssize_t n = read(fd, buf + done, (size_t)(size - done));
#endif
    if (n < 0) {
      if (errno == EINTR) continue;
      *out_err = errno ? errno : EIO;
      free(buf);
#ifdef _WIN32
      _close(fd);
#else
      close(fd);
#endif
      return NULL;
    }
    if (n == 0) break;
    done += (uint32_t)n;
  }
#ifdef _WIN32
  _close(fd);
#else
  close(fd);
#endif
  buf[done] = 0;
  *out_len = done;
  return buf;
}

static void an_process_batch_item(tmt_an_batch_item_t *item) {
  const uint8_t *src = item->source;
  uint32_t len = item->size;
  uint8_t *disk_buf = NULL;

  if (!src && item->path) {
    disk_buf = an_read_file(item->path, &len, &item->error_code);
    if (!disk_buf) return;
    src = disk_buf;
  }

  tmt_an_result_t res;
  bool ok = tmt_analyze_module(src, len, item->opts, &res);
  if (ok) {
    size_t rec_words = (size_t)res.buf.count * (size_t)TMT_AN_RECORD_WORDS;
    size_t total_words = (size_t)TMT_AN_HEADER_WORDS + rec_words;
    if (res.buf.count > (UINT32_MAX - TMT_AN_HEADER_WORDS) / TMT_AN_RECORD_WORDS ||
        total_words > SIZE_MAX / sizeof(uint32_t)) {
      item->error_code = EOVERFLOW;
    } else {
      size_t total_bytes = total_words * sizeof(uint32_t);
      uint32_t *words = (uint32_t *)malloc(total_bytes);
      if (words) {
        words[0] = res.module_flags;
        words[1] = res.buf.count;
        if (res.buf.count > 0) {
          memcpy(words + TMT_AN_HEADER_WORDS, res.buf.data,
                 rec_words * sizeof(uint32_t));
        }
        item->words = words;
        item->word_count = (uint32_t)total_words;
      } else {
        item->error_code = ENOMEM;
      }
    }
  } else {
    item->error_code = ENOMEM;
  }
  tmt_an_result_free(&res);

  if (disk_buf) {
    if (item->keep_source && item->error_code == 0) {
      item->loaded_source = disk_buf;
      item->loaded_size = len;
    } else {
      free(disk_buf);
    }
  }
}

#ifndef _WIN32
typedef struct {
  tmt_an_batch_item_t *items;
  size_t count;
  size_t next_idx;
} an_batch_work_t;

static void *an_batch_worker(void *arg) {
  an_batch_work_t *w = (an_batch_work_t *)arg;
  for (;;) {
    size_t idx = __atomic_fetch_add(&w->next_idx, 1U, __ATOMIC_RELAXED);
    if (idx >= w->count) break;
    an_process_batch_item(&w->items[idx]);
  }
  return NULL;
}
#endif

void tmt_analyze_batch(tmt_an_batch_item_t *items, size_t count, uint32_t concurrency) {
  if (!items || count == 0) return;

#ifndef _WIN32
  /* Use parallel threads when batch is large enough to amortize pthread overhead. */
  if (concurrency > 1U && count >= 16U) {
    uint32_t nthreads = concurrency;
    if (nthreads > 16U) nthreads = 16U;
    if ((size_t)nthreads > count) nthreads = (uint32_t)count;

    an_batch_work_t work;
    work.items = items;
    work.count = count;
    work.next_idx = 0;

    pthread_t threads[15];
    uint32_t spawned = 0;
    /* Without the explicit stack size no worker starts, and this thread does all the work. */
    pthread_attr_t attr;
    if (pthread_attr_init(&attr) == 0) {
      if (pthread_attr_setstacksize(&attr, AN_WORKER_STACK_BYTES) == 0) {
        for (uint32_t i = 0; i < nthreads - 1U; i++) {
          if (pthread_create(&threads[spawned], &attr, an_batch_worker, &work) == 0) {
            spawned++;
          }
        }
      }
      pthread_attr_destroy(&attr);
    }
    /* Main thread participates in work stealing */
    an_batch_worker(&work);
    for (uint32_t i = 0; i < spawned; i++) {
      pthread_join(threads[i], NULL);
    }
    return;
  }
#else
  (void)concurrency;
#endif

  for (size_t i = 0; i < count; i++) {
    an_process_batch_item(&items[i]);
  }
}

void tmt_analyze_batch_free(tmt_an_batch_item_t *items, size_t count) {
  if (!items) return;
  for (size_t i = 0; i < count; i++) {
    free(items[i].words);
    items[i].words = NULL;
    items[i].word_count = 0;
    free(items[i].loaded_source);
    items[i].loaded_source = NULL;
    items[i].loaded_size = 0;
  }
}
#endif
