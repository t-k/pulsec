#ifndef TMT_SIMD_SCAN_H
#define TMT_SIMD_SCAN_H

#include <stdbool.h>
#include <stdint.h>
#include <string.h>

#ifdef C2PULSE
#include "pal.h"
#else
#ifndef _requires
#define _requires(p)
#define _ensures(p)
#define _invariant(p)
#define _decreases(p)
#define _array
#endif
#endif

/* Bit 1: identifier_start ([A-Za-z_$]); Bit 2: identifier_continue ([A-Za-z0-9_$]). */
static const uint8_t tmt_id_lut[256] = {
  0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0, 0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
  0,0,0,0,3,0,0,0,0,0,0,0,0,0,0,0, 2,2,2,2,2,2,2,2,2,2,0,0,0,0,0,0,
  0,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3, 3,3,3,3,3,3,3,3,3,3,3,0,0,0,0,3,
  0,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3, 3,3,3,3,3,3,3,3,3,3,3,0,0,0,0,0,
  0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0, 0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
  0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0, 0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
  0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0, 0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
  0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0, 0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
};

#if !defined(TMT_SCALAR_SCANS) && (defined(__aarch64__) || (defined(__x86_64__) && defined(__SSE2__)))
/* Letters index these tables relative to 'a'. Followers sharing a bit have the same heads. */
static const uint8_t tmt_projection_heads[32] = {
  2, 0, 0, 4, 16, 0, 0, 0, 48, 0, 0, 0, 0, 1, 128, 64,
  0, 4, 1, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0
};
static const uint8_t tmt_projection_followers[32] = {
  1, 2, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0, 32, 16, 0, 0,
  0, 64, 2, 0, 64, 128, 0, 0, 8, 0, 0, 0, 0, 0, 0, 0
};
/* Each low nibble maps to the high-nibble bits of the lexical sentinels. */
static const uint8_t tmt_projection_lexical[16] = {
  64, 0, 4, 0, 0, 0, 0, 4, 0, 0, 0, 0, 40, 0, 0, 4
};
#endif

/* The caller supplies 16 bytes. The first sentinel, or 16, is the scalar resume point. */
#if !defined(TMT_SCALAR_SCANS) && defined(__aarch64__)
#include <arm_neon.h>
#define TMT_HAS_NEON_SCAN 1

static inline unsigned tmt_simd_scan(const uint8_t *source, uint8_t delimiter, uint8_t extra) {
  const uint8x16_t bytes = vld1q_u8(source);
  uint8x16_t hits = vorrq_u8(vceqq_u8(bytes, vdupq_n_u8(13)), vceqq_u8(bytes, vdupq_n_u8(10)));
  hits = vorrq_u8(hits, vceqq_u8(bytes, vdupq_n_u8(226)));
  hits = vorrq_u8(hits, vceqq_u8(bytes, vdupq_n_u8(delimiter)));
  hits = vorrq_u8(hits, vceqq_u8(bytes, vdupq_n_u8(extra)));
  const uint64_t mask = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(hits), 4)), 0);
  return mask ? (unsigned)(__builtin_ctzll(mask) >> 2) : 16U;
}

/*
 * The caller supplies 17 bytes of a block comment. The result counts the leading bytes that are
 * not the star of a terminator and, until the comment has seen a line break, not a possible line
 * break start. Those bytes leave the scalar loop's newline flag unchanged.
 */
static inline unsigned tmt_comment_run(const uint8_t *source, bool newline) {
  const uint8x16_t bytes = vld1q_u8(source);
  const uint8x16_t next = vld1q_u8(source + 1);
  uint8x16_t hits = vandq_u8(vceqq_u8(bytes, vdupq_n_u8('*')), vceqq_u8(next, vdupq_n_u8('/')));
  if (!newline) {
    hits = vorrq_u8(hits, vorrq_u8(vceqq_u8(bytes, vdupq_n_u8(13)), vceqq_u8(bytes, vdupq_n_u8(10))));
    hits = vorrq_u8(hits, vceqq_u8(bytes, vdupq_n_u8(226)));
  }
  const uint64_t mask = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(hits), 4)), 0);
  return mask ? (unsigned)(__builtin_ctzll(mask) >> 2) : 16U;
}

/* Whether sixteen bytes are pure ASCII without LF or CR (1 UTF-16 unit each, same line). */
static inline bool tmt_ascii_line_run(const uint8_t *source)
  _ensures(return ==> _forall(uint32_t k, k < 16U ==> (source[k] < 128 && source[k] != 10 && source[k] != 13)))
{
  const uint8x16_t bytes = vld1q_u8(source);
  uint8x16_t blocked = vcgeq_u8(bytes, vdupq_n_u8(128));
  blocked = vorrq_u8(blocked, vorrq_u8(vceqq_u8(bytes, vdupq_n_u8('\n')), vceqq_u8(bytes, vdupq_n_u8('\r'))));
  return vmaxvq_u8(blocked) == 0;
}

/* Counts leading pure-ASCII non-LF/CR bytes in a 16-byte window (0..16). */
static inline unsigned tmt_ascii_line_count(const uint8_t *source) {
  const uint8x16_t bytes = vld1q_u8(source);
  uint8x16_t blocked = vcgeq_u8(bytes, vdupq_n_u8(128));
  blocked = vorrq_u8(blocked, vorrq_u8(vceqq_u8(bytes, vdupq_n_u8('\n')), vceqq_u8(bytes, vdupq_n_u8('\r'))));
  const uint64_t mask = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(blocked), 4)), 0);
  return mask ? (unsigned)(__builtin_ctzll(mask) >> 2) : 16U;
}

/* Counts leading ASCII spaces in `to` over ASCII non-LF/CR bytes in `from` (0..16). */
static inline unsigned tmt_map_blank_count(const uint8_t *from, const uint8_t *to) {
  const uint8x16_t f = vld1q_u8(from);
  const uint8x16_t t = vld1q_u8(to);
  uint8x16_t bad = vorrq_u8(vcgeq_u8(f, vdupq_n_u8(128)), vmvnq_u8(vceqq_u8(t, vdupq_n_u8(' '))));
  bad = vorrq_u8(bad, vorrq_u8(vceqq_u8(f, vdupq_n_u8('\n')), vceqq_u8(f, vdupq_n_u8('\r'))));
  const uint64_t mask = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(bad), 4)), 0);
  return mask ? (unsigned)(__builtin_ctzll(mask) >> 2) : 16U;
}

/* Whether sixteen output bytes are ASCII spaces over ASCII non-line-break source bytes. */
static inline bool tmt_map_blank_run(const uint8_t *from, const uint8_t *to) {
  return tmt_map_blank_count(from, to) == 16U;
}

/* Counts leading identical ASCII identifier/word bytes (`[A-Za-z0-9_$]`) in a 16-byte window (0..16). */
static inline unsigned tmt_map_word_count(const uint8_t *from, const uint8_t *to) {
  const uint8x16_t f = vld1q_u8(from);
  const uint8x16_t t = vld1q_u8(to);
  const uint8x16_t lower = vorrq_u8(t, vdupq_n_u8(32));
  const uint8x16_t is_alpha = vcltq_u8(vsubq_u8(lower, vdupq_n_u8('a')), vdupq_n_u8(26));
  const uint8x16_t is_digit = vcltq_u8(vsubq_u8(t, vdupq_n_u8('0')), vdupq_n_u8(10));
  const uint8x16_t is_extra = vorrq_u8(vceqq_u8(t, vdupq_n_u8('_')), vceqq_u8(t, vdupq_n_u8('$')));
  const uint8x16_t ok = vandq_u8(vceqq_u8(f, t), vorrq_u8(vorrq_u8(is_alpha, is_digit), is_extra));
  const uint8x16_t bad = vmvnq_u8(ok);
  const uint64_t mask = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(bad), 4)), 0);
  return mask ? (unsigned)(__builtin_ctzll(mask) >> 2) : 16U;
}

/* Whether sixteen bytes are identical ASCII identifier/word bytes (`[A-Za-z0-9_$]`). */
static inline bool tmt_map_word_run(const uint8_t *from, const uint8_t *to) {
  return tmt_map_word_count(from, to) == 16U;
}

/* Counts leading ASCII identifier-continue bytes (`[A-Za-z0-9_$]`) in a 16-byte window (0..16). */
static inline unsigned tmt_ident_run(const uint8_t *source) {
  const uint8x16_t t = vld1q_u8(source);
  const uint8x16_t lower = vorrq_u8(t, vdupq_n_u8(32));
  const uint8x16_t is_alpha = vcltq_u8(vsubq_u8(lower, vdupq_n_u8('a')), vdupq_n_u8(26));
  const uint8x16_t is_digit = vcltq_u8(vsubq_u8(t, vdupq_n_u8('0')), vdupq_n_u8(10));
  const uint8x16_t is_extra = vorrq_u8(vceqq_u8(t, vdupq_n_u8('_')), vceqq_u8(t, vdupq_n_u8('$')));
  const uint8x16_t bad = vmvnq_u8(vorrq_u8(vorrq_u8(is_alpha, is_digit), is_extra));
  const uint64_t mask = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(bad), 4)), 0);
  return mask ? (unsigned)(__builtin_ctzll(mask) >> 2) : 16U;
}

/* Counts leading bytes in a 16-byte template-literal window before `` ` ``, `$`, or `\`. */
static inline unsigned tmt_template_run(const uint8_t *source) {
  const uint8x16_t b = vld1q_u8(source);
  uint8x16_t hits = vorrq_u8(vceqq_u8(b, vdupq_n_u8('`')), vceqq_u8(b, vdupq_n_u8('$')));
  hits = vorrq_u8(hits, vceqq_u8(b, vdupq_n_u8('\\')));
  const uint64_t mask = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(hits), 4)), 0);
  return mask ? (unsigned)(__builtin_ctzll(mask) >> 2) : 16U;
}

/* Counts leading ASCII horizontal whitespace (`' '` or `'\t'`) in a 16-byte window (0..16). */
static inline unsigned tmt_hspace_run(const uint8_t *source) {
  const uint8x16_t b = vld1q_u8(source);
  const uint8x16_t non_ws = vmvnq_u8(vorrq_u8(vceqq_u8(b, vdupq_n_u8(' ')), vceqq_u8(b, vdupq_n_u8('\t'))));
  const uint64_t mask = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(non_ws), 4)), 0);
  return mask ? (unsigned)(__builtin_ctzll(mask) >> 2) : 16U;
}

/* Counts leading ASCII space/tab/LF/CR bytes in a 16-byte window, setting `*has_nl` if LF/CR was skipped. */
static inline unsigned tmt_space_run(const uint8_t *source, bool *has_nl) {
  const uint8x16_t b = vld1q_u8(source);
  const uint8x16_t sp = vorrq_u8(vceqq_u8(b, vdupq_n_u8(' ')), vceqq_u8(b, vdupq_n_u8('\t')));
  const uint8x16_t nl = vorrq_u8(vceqq_u8(b, vdupq_n_u8('\n')), vceqq_u8(b, vdupq_n_u8('\r')));
  const uint8x16_t non_ws = vmvnq_u8(vorrq_u8(sp, nl));
  const uint64_t mask = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(non_ws), 4)), 0);
  const unsigned count = mask ? (unsigned)(__builtin_ctzll(mask) >> 2) : 16U;
  if (count != 0U && !*has_nl) {
    const uint64_t nl_mask = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(nl), 4)), 0);
    const uint64_t valid = count == 16U ? ~0ULL : ((1ULL << (count << 2)) - 1ULL);
    if (nl_mask & valid) *has_nl = true;
  }
  return count;
}

/* Blocked lanes require the ordinary JSX scanner transition. */
static inline bool tmt_jsx_quote_run(const uint8_t *source, bool decode) {
  const uint8x16_t bytes = vld1q_u8(source);
  uint8x16_t blocked = vorrq_u8(vcltq_u8(bytes, vdupq_n_u8(32)), vceqq_u8(bytes, vdupq_n_u8('"')));
  blocked = vorrq_u8(blocked, vceqq_u8(bytes, vdupq_n_u8('\\')));
  if (decode) blocked = vorrq_u8(blocked, vorrq_u8(vceqq_u8(bytes, vdupq_n_u8('&')), vceqq_u8(bytes, vdupq_n_u8(0xe2))));
  return vmaxvq_u8(blocked) == 0;
}

static inline bool tmt_jsx_text_run(const uint8_t *source) {
  const uint8x16_t bytes = vld1q_u8(source);
  uint8x16_t blocked = vorrq_u8(vcleq_u8(bytes, vdupq_n_u8(32)), vcgeq_u8(bytes, vdupq_n_u8(128)));
  blocked = vorrq_u8(blocked, vceqq_u8(bytes, vdupq_n_u8('<')));
  blocked = vorrq_u8(blocked, vceqq_u8(bytes, vdupq_n_u8('>')));
  blocked = vorrq_u8(blocked, vceqq_u8(bytes, vdupq_n_u8('{')));
  blocked = vorrq_u8(blocked, vceqq_u8(bytes, vdupq_n_u8('}')));
  return vmaxvq_u8(blocked) == 0;
}

static inline bool tmt_erase_type_run(uint8_t *output, const uint8_t *source) {
  const uint8x16_t bytes = vld1q_u8(source);
  if (vmaxvq_u8(bytes) >= 128) return false;
  const uint8x16_t endings = vorrq_u8(vceqq_u8(bytes, vdupq_n_u8('\n')), vceqq_u8(bytes, vdupq_n_u8('\r')));
  vst1q_u8(output, vbslq_u8(endings, bytes, vdupq_n_u8(' ')));
  return true;
}

#define TMT_PROJECTION_LANE_SHIFT 2

static inline unsigned tmt_projection_width(void)
  _ensures(return == 16U)
{ return 16; }

/* The caller supplies sixteen candidate starts and one following byte. */
static inline uint64_t tmt_projection_mask(const uint8_t *source, unsigned width) {
  (void)width;
  const uint8x16x2_t heads = vld1q_u8_x2(tmt_projection_heads);
  const uint8x16x2_t followers = vld1q_u8_x2(tmt_projection_followers);
  const uint8x16_t lexical = vld1q_u8(tmt_projection_lexical);
  const uint8x16_t first = vld1q_u8(source);
  const uint8x16_t second = vld1q_u8(source + 1);
  const uint8x16_t head = vqtbl2q_u8(heads, vsubq_u8(first, vdupq_n_u8('a')));
  const uint8x16_t follower = vqtbl2q_u8(followers, vsubq_u8(second, vdupq_n_u8('a')));
  const uint8x16_t high = vshlq_u8(vdupq_n_u8(1), vreinterpretq_s8_u8(vshrq_n_u8(first, 4)));
  const uint8x16_t low = vqtbl1q_u8(lexical, vandq_u8(first, vdupq_n_u8(15)));
  const uint8x16_t blocked = vorrq_u8(vandq_u8(head, follower), vandq_u8(high, low));
  const uint8x16_t hits = vcgtq_u8(blocked, vdupq_n_u8(0));
  return vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(hits), 4)), 0);
}
#elif !defined(TMT_SCALAR_SCANS) && defined(__x86_64__) && defined(__SSE2__)
#include <immintrin.h>
#define TMT_HAS_SSE2_SCAN 1

static inline unsigned tmt_simd_scan(const uint8_t *source, uint8_t delimiter, uint8_t extra) {
  const __m128i bytes = _mm_loadu_si128((const __m128i *)source);
  __m128i hits = _mm_or_si128(_mm_cmpeq_epi8(bytes, _mm_set1_epi8(13)), _mm_cmpeq_epi8(bytes, _mm_set1_epi8(10)));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(bytes, _mm_set1_epi8((char)226)));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(bytes, _mm_set1_epi8((char)delimiter)));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(bytes, _mm_set1_epi8((char)extra)));
  const unsigned mask = (unsigned)_mm_movemask_epi8(hits);
  return mask ? (unsigned)__builtin_ctz(mask) : 16U;
}

/* See the NEON definition. The caller supplies 17 bytes. */
static inline unsigned tmt_comment_run(const uint8_t *source, bool newline) {
  const __m128i bytes = _mm_loadu_si128((const __m128i *)source);
  const __m128i next = _mm_loadu_si128((const __m128i *)(source + 1));
  __m128i hits = _mm_and_si128(_mm_cmpeq_epi8(bytes, _mm_set1_epi8('*')), _mm_cmpeq_epi8(next, _mm_set1_epi8('/')));
  if (!newline) {
    hits = _mm_or_si128(hits, _mm_or_si128(_mm_cmpeq_epi8(bytes, _mm_set1_epi8(13)), _mm_cmpeq_epi8(bytes, _mm_set1_epi8(10))));
    hits = _mm_or_si128(hits, _mm_cmpeq_epi8(bytes, _mm_set1_epi8((char)226)));
  }
  const unsigned mask = (unsigned)_mm_movemask_epi8(hits);
  return mask ? (unsigned)__builtin_ctz(mask) : 16U;
}

static inline __m128i tmt_sse_u8_le(__m128i bytes, uint8_t limit) {
  return _mm_cmpeq_epi8(_mm_subs_epu8(bytes, _mm_set1_epi8((char)limit)), _mm_setzero_si128());
}

static inline unsigned tmt_ascii_line_count(const uint8_t *source) {
  const __m128i bytes = _mm_loadu_si128((const __m128i *)source);
  const __m128i endings = _mm_or_si128(_mm_cmpeq_epi8(bytes, _mm_set1_epi8('\n')), _mm_cmpeq_epi8(bytes, _mm_set1_epi8('\r')));
  const unsigned mask = (unsigned)_mm_movemask_epi8(_mm_or_si128(bytes, endings));
  return mask ? (unsigned)__builtin_ctz(mask) : 16U;
}

static inline bool tmt_ascii_line_run(const uint8_t *source)
  _ensures(return ==> _forall(uint32_t k, k < 16U ==> (source[k] < 128 && source[k] != 10 && source[k] != 13)))
{
  return tmt_ascii_line_count(source) == 16U;
}

static inline unsigned tmt_map_blank_count(const uint8_t *from, const uint8_t *to) {
  const __m128i f = _mm_loadu_si128((const __m128i *)from);
  const __m128i t = _mm_loadu_si128((const __m128i *)to);
  const __m128i not_space = _mm_xor_si128(_mm_cmpeq_epi8(t, _mm_set1_epi8(' ')), _mm_set1_epi8(-1));
  const __m128i endings = _mm_or_si128(_mm_cmpeq_epi8(f, _mm_set1_epi8('\n')), _mm_cmpeq_epi8(f, _mm_set1_epi8('\r')));
  const unsigned mask = (unsigned)_mm_movemask_epi8(_mm_or_si128(f, _mm_or_si128(not_space, endings)));
  return mask ? (unsigned)__builtin_ctz(mask) : 16U;
}

static inline bool tmt_map_blank_run(const uint8_t *from, const uint8_t *to) {
  return tmt_map_blank_count(from, to) == 16U;
}

static inline unsigned tmt_map_word_count(const uint8_t *from, const uint8_t *to) {
  const __m128i f = _mm_loadu_si128((const __m128i *)from);
  const __m128i t = _mm_loadu_si128((const __m128i *)to);
  const __m128i lower = _mm_or_si128(t, _mm_set1_epi8(32));
  const __m128i is_alpha = tmt_sse_u8_le(_mm_sub_epi8(lower, _mm_set1_epi8('a')), 25);
  const __m128i is_digit = tmt_sse_u8_le(_mm_sub_epi8(t, _mm_set1_epi8('0')), 9);
  const __m128i is_extra = _mm_or_si128(_mm_cmpeq_epi8(t, _mm_set1_epi8('_')), _mm_cmpeq_epi8(t, _mm_set1_epi8('$')));
  const __m128i ok = _mm_and_si128(_mm_cmpeq_epi8(f, t), _mm_or_si128(_mm_or_si128(is_alpha, is_digit), is_extra));
  const unsigned bad = (~(unsigned)_mm_movemask_epi8(ok)) & 0xffffU;
  return bad ? (unsigned)__builtin_ctz(bad) : 16U;
}

static inline bool tmt_map_word_run(const uint8_t *from, const uint8_t *to) {
  return tmt_map_word_count(from, to) == 16U;
}

static inline unsigned tmt_ident_run(const uint8_t *source) {
  const __m128i t = _mm_loadu_si128((const __m128i *)source);
  const __m128i lower = _mm_or_si128(t, _mm_set1_epi8(32));
  const __m128i is_alpha = tmt_sse_u8_le(_mm_sub_epi8(lower, _mm_set1_epi8('a')), 25);
  const __m128i is_digit = tmt_sse_u8_le(_mm_sub_epi8(t, _mm_set1_epi8('0')), 9);
  const __m128i is_extra = _mm_or_si128(_mm_cmpeq_epi8(t, _mm_set1_epi8('_')), _mm_cmpeq_epi8(t, _mm_set1_epi8('$')));
  const __m128i ok = _mm_or_si128(_mm_or_si128(is_alpha, is_digit), is_extra);
  const unsigned bad = (~(unsigned)_mm_movemask_epi8(ok)) & 0xffffU;
  return bad ? (unsigned)__builtin_ctz(bad) : 16U;
}

static inline unsigned tmt_template_run(const uint8_t *source) {
  const __m128i b = _mm_loadu_si128((const __m128i *)source);
  __m128i hits = _mm_or_si128(_mm_cmpeq_epi8(b, _mm_set1_epi8('`')), _mm_cmpeq_epi8(b, _mm_set1_epi8('$')));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(b, _mm_set1_epi8('\\')));
  const unsigned mask = (unsigned)_mm_movemask_epi8(hits);
  return mask ? (unsigned)__builtin_ctz(mask) : 16U;
}

static inline unsigned tmt_hspace_run(const uint8_t *source) {
  const __m128i b = _mm_loadu_si128((const __m128i *)source);
  const __m128i sp = _mm_or_si128(_mm_cmpeq_epi8(b, _mm_set1_epi8(' ')), _mm_cmpeq_epi8(b, _mm_set1_epi8('\t')));
  const unsigned non_ws = (~(unsigned)_mm_movemask_epi8(sp)) & 0xffffU;
  return non_ws ? (unsigned)__builtin_ctz(non_ws) : 16U;
}

static inline unsigned tmt_space_run(const uint8_t *source, bool *has_nl) {
  const __m128i b = _mm_loadu_si128((const __m128i *)source);
  const __m128i sp = _mm_or_si128(_mm_cmpeq_epi8(b, _mm_set1_epi8(' ')), _mm_cmpeq_epi8(b, _mm_set1_epi8('\t')));
  const __m128i nl = _mm_or_si128(_mm_cmpeq_epi8(b, _mm_set1_epi8('\n')), _mm_cmpeq_epi8(b, _mm_set1_epi8('\r')));
  const unsigned ws_mask = (unsigned)_mm_movemask_epi8(_mm_or_si128(sp, nl));
  const unsigned non_ws = (~ws_mask) & 0xffffU;
  const unsigned count = non_ws ? (unsigned)__builtin_ctz(non_ws) : 16U;
  if (count != 0U && !*has_nl) {
    const unsigned nl_mask = (unsigned)_mm_movemask_epi8(nl);
    const unsigned valid = count == 16U ? 0xffffU : ((1U << count) - 1U);
    if (nl_mask & valid) *has_nl = true;
  }
  return count;
}

static inline bool tmt_jsx_quote_run(const uint8_t *source, bool decode) {
  const __m128i bytes = _mm_loadu_si128((const __m128i *)source);
  __m128i blocked = _mm_or_si128(tmt_sse_u8_le(bytes, 31), _mm_cmpeq_epi8(bytes, _mm_set1_epi8('"')));
  blocked = _mm_or_si128(blocked, _mm_cmpeq_epi8(bytes, _mm_set1_epi8('\\')));
  if (decode) blocked = _mm_or_si128(blocked, _mm_or_si128(_mm_cmpeq_epi8(bytes, _mm_set1_epi8('&')),
    _mm_cmpeq_epi8(bytes, _mm_set1_epi8((char)0xe2))));
  return _mm_movemask_epi8(blocked) == 0;
}

static inline bool tmt_jsx_text_run(const uint8_t *source) {
  const __m128i bytes = _mm_loadu_si128((const __m128i *)source);
  __m128i blocked = _mm_or_si128(tmt_sse_u8_le(bytes, 32), bytes);
  blocked = _mm_or_si128(blocked, _mm_cmpeq_epi8(bytes, _mm_set1_epi8('<')));
  blocked = _mm_or_si128(blocked, _mm_cmpeq_epi8(bytes, _mm_set1_epi8('>')));
  blocked = _mm_or_si128(blocked, _mm_cmpeq_epi8(bytes, _mm_set1_epi8('{')));
  blocked = _mm_or_si128(blocked, _mm_cmpeq_epi8(bytes, _mm_set1_epi8('}')));
  return _mm_movemask_epi8(blocked) == 0;
}

static inline bool tmt_erase_type_run(uint8_t *output, const uint8_t *source) {
  const __m128i bytes = _mm_loadu_si128((const __m128i *)source);
  if (_mm_movemask_epi8(bytes)) return false;
  const __m128i endings = _mm_or_si128(_mm_cmpeq_epi8(bytes, _mm_set1_epi8('\n')), _mm_cmpeq_epi8(bytes, _mm_set1_epi8('\r')));
  const __m128i masked = _mm_or_si128(_mm_and_si128(endings, bytes), _mm_andnot_si128(endings, _mm_set1_epi8(' ')));
  _mm_storeu_si128((__m128i *)output, masked);
  return true;
}

#define TMT_PROJECTION_LANE_SHIFT 0

#ifdef _WIN32
/* The compiler's CPU model lives in a runtime library that the MSVC link does not bring in. Windows
   answers the same question, with the operating system's support for the wider registers included.
   A Windows too old to know a feature reports it absent, which selects the scalar loop. The answer
   is asked for on each call, once per scan and outside its loop, so that threads share no state. */
#ifdef __cplusplus
extern "C"
#endif
__declspec(dllimport) int __stdcall IsProcessorFeaturePresent(unsigned long feature);
static inline unsigned tmt_projection_width(void)
  _ensures(return == 0U || return == 16U || return == 32U)
{
  if (IsProcessorFeaturePresent(40 /* PF_AVX2_INSTRUCTIONS_AVAILABLE */)) return 32;
  if (IsProcessorFeaturePresent(36 /* PF_SSSE3_INSTRUCTIONS_AVAILABLE */)) return 16;
  return 0;
}
#else
static inline unsigned tmt_projection_width(void)
  _ensures(return == 0U || return == 16U || return == 32U)
{
  if (__builtin_cpu_supports("avx2")) return 32;
  if (__builtin_cpu_supports("ssse3")) return 16;
  return 0;
}
#endif

static const uint8_t tmt_projection_high_bits[16] = {1, 2, 4, 8, 16, 32, 64, 128};

static __attribute__((target("ssse3"))) inline __m128i
tmt_projection_lookup16(const uint8_t *table, __m128i bytes) {
  const __m128i index = _mm_sub_epi8(bytes, _mm_set1_epi8('a'));
  const __m128i group = _mm_and_si128(index, _mm_set1_epi8((char)0xf0));
  const __m128i low = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i *)table), index);
  const __m128i high = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i *)(table + 16)), index);
  return _mm_or_si128(_mm_and_si128(low, _mm_cmpeq_epi8(group, _mm_setzero_si128())),
    _mm_and_si128(high, _mm_cmpeq_epi8(group, _mm_set1_epi8(16))));
}

static __attribute__((target("ssse3"))) inline uint32_t tmt_projection_mask16(const uint8_t *source) {
  const __m128i first = _mm_loadu_si128((const __m128i *)source);
  const __m128i second = _mm_loadu_si128((const __m128i *)(source + 1));
  const __m128i keyword = _mm_and_si128(tmt_projection_lookup16(tmt_projection_heads, first),
    tmt_projection_lookup16(tmt_projection_followers, second));
  const __m128i low = _mm_and_si128(first, _mm_set1_epi8(15));
  const __m128i high = _mm_and_si128(_mm_srli_epi16(first, 4), _mm_set1_epi8(15));
  const __m128i lexical = _mm_and_si128(
    _mm_shuffle_epi8(_mm_loadu_si128((const __m128i *)tmt_projection_lexical), low),
    _mm_shuffle_epi8(_mm_loadu_si128((const __m128i *)tmt_projection_high_bits), high));
  const __m128i inactive = _mm_cmpeq_epi8(_mm_or_si128(keyword, lexical), _mm_setzero_si128());
  return (uint32_t)_mm_movemask_epi8(inactive) ^ 0xffffU;
}

static __attribute__((target("avx2"))) inline __m256i
tmt_projection_lookup32(const uint8_t *table, __m256i bytes) {
  const __m256i index = _mm256_sub_epi8(bytes, _mm256_set1_epi8('a'));
  const __m256i group = _mm256_and_si256(index, _mm256_set1_epi8((char)0xf0));
  const __m256i low = _mm256_shuffle_epi8(_mm256_broadcastsi128_si256(_mm_loadu_si128((const __m128i *)table)), index);
  const __m256i high = _mm256_shuffle_epi8(_mm256_broadcastsi128_si256(_mm_loadu_si128((const __m128i *)(table + 16))), index);
  return _mm256_or_si256(_mm256_and_si256(low, _mm256_cmpeq_epi8(group, _mm256_setzero_si256())),
    _mm256_and_si256(high, _mm256_cmpeq_epi8(group, _mm256_set1_epi8(16))));
}

static __attribute__((target("avx2"))) inline uint32_t tmt_projection_mask32(const uint8_t *source) {
  const __m256i first = _mm256_loadu_si256((const __m256i *)source);
  const __m256i second = _mm256_loadu_si256((const __m256i *)(source + 1));
  const __m256i keyword = _mm256_and_si256(tmt_projection_lookup32(tmt_projection_heads, first),
    tmt_projection_lookup32(tmt_projection_followers, second));
  const __m256i low = _mm256_and_si256(first, _mm256_set1_epi8(15));
  const __m256i high = _mm256_and_si256(_mm256_srli_epi16(first, 4), _mm256_set1_epi8(15));
  const __m256i lexical = _mm256_and_si256(
    _mm256_shuffle_epi8(_mm256_broadcastsi128_si256(_mm_loadu_si128((const __m128i *)tmt_projection_lexical)), low),
    _mm256_shuffle_epi8(_mm256_broadcastsi128_si256(_mm_loadu_si128((const __m128i *)tmt_projection_high_bits)), high));
  const __m256i inactive = _mm256_cmpeq_epi8(_mm256_or_si256(keyword, lexical), _mm256_setzero_si256());
  return ~(uint32_t)_mm256_movemask_epi8(inactive);
}

/* The selected width is supported by the CPU and has one following byte. */
static inline uint64_t tmt_projection_mask(const uint8_t *source, unsigned width) {
  return width == 32 ? tmt_projection_mask32(source) : tmt_projection_mask16(source);
}
#else

static inline unsigned tmt_simd_scan(_array const uint8_t *source, uint8_t delimiter, uint8_t extra)
  _requires(source._length >= 16)
  _ensures(return <= 16U)
  _ensures(_forall(uint32_t k, k < return ==>
    (source[k] != 13 && source[k] != 10 && source[k] != 226 && source[k] != delimiter && source[k] != extra)))
  _ensures(return < 16U ==>
    (source[return] == 13 || source[return] == 10 || source[return] == 226 || source[return] == delimiter || source[return] == extra))
{
  uint32_t i = 0U;
  while (i < 16U && source[i] != 13 && source[i] != 10 && source[i] != 226 && source[i] != delimiter && source[i] != extra)
    _invariant(_live(i) && i <= 16U && source._length >= 16)
    _invariant(_forall(uint32_t k, k < i ==>
      (source[k] != 13 && source[k] != 10 && source[k] != 226 && source[k] != delimiter && source[k] != extra)))
  {
    i++;
  }
  return i;
}

static inline unsigned tmt_comment_run(_array const uint8_t *source, bool newline)
  _requires(source._length >= 17)
  _ensures(return <= 16U)
  _ensures(_forall(uint32_t k, k < return ==>
    (!(source[k] == 42 && source[k + 1] == 47) && (newline || (source[k] != 13 && source[k] != 10 && source[k] != 226)))))
  _ensures(return < 16U ==>
    ((source[return] == 42 && source[return + 1] == 47) || (!newline && (source[return] == 13 || source[return] == 10 || source[return] == 226))))
{
  uint32_t i = 0U;
  while (i < 16U &&
         !(source[i] == '*' && source[i + 1] == '/') &&
         (newline || (source[i] != 13 && source[i] != 10 && source[i] != 226)))
    _invariant(_live(i) && i <= 16U && source._length >= 17)
    _invariant(_forall(uint32_t k, k < i ==>
      (!(source[k] == 42 && source[k + 1] == 47) && (newline || (source[k] != 13 && source[k] != 10 && source[k] != 226)))))
  {
    i++;
  }
  return i;
}

static inline unsigned tmt_ascii_line_count(_array const uint8_t *source)
  _requires(source._length >= 16)
  _ensures(return <= 16U)
  _ensures(_forall(uint32_t k, k < return ==> (source[k] < 128 && source[k] != 10 && source[k] != 13)))
  _ensures(return < 16U ==> (source[return] >= 128 || source[return] == 10 || source[return] == 13))
{
  uint32_t i = 0U;
  while (i < 16U && source[i] < 128 && source[i] != '\n' && source[i] != '\r')
    _invariant(_live(i) && i <= 16U && source._length >= 16)
    _invariant(_forall(uint32_t k, k < i ==> (source[k] < 128 && source[k] != 10 && source[k] != 13)))
  {
    i++;
  }
  return i;
}

static inline bool tmt_ascii_line_run(_array const uint8_t *source)
  _requires(source._length >= 16)
  _ensures(return ==> _forall(uint32_t k, k < 16U ==> (source[k] < 128 && source[k] != 10 && source[k] != 13)))
  _ensures(!return ==> _exists(uint32_t k, k < 16U && (source[k] >= 128 || source[k] == 10 || source[k] == 13)))
{
  return tmt_ascii_line_count(source) == 16U;
}

static inline unsigned tmt_map_blank_count(_array const uint8_t *from, _array const uint8_t *to)
  _requires(from._length >= 16 && to._length >= 16)
  _ensures(return <= 16U)
  _ensures(_forall(uint32_t k, k < return ==> (from[k] < 128 && from[k] != 10 && from[k] != 13 && to[k] == 32)))
  _ensures(return < 16U ==> (from[return] >= 128 || from[return] == 10 || from[return] == 13 || to[return] != 32))
{
  uint32_t i = 0U;
  while (i < 16U && from[i] < 128 && from[i] != '\n' && from[i] != '\r' && to[i] == ' ')
    _invariant(_live(i) && i <= 16U && from._length >= 16 && to._length >= 16)
    _invariant(_forall(uint32_t k, k < i ==> (from[k] < 128 && from[k] != 10 && from[k] != 13 && to[k] == 32)))
  {
    i++;
  }
  return i;
}

static inline bool tmt_map_blank_run(_array const uint8_t *from, _array const uint8_t *to)
  _requires(from._length >= 16 && to._length >= 16)
  _ensures(return ==> _forall(uint32_t k, k < 16U ==> (from[k] < 128 && from[k] != 10 && from[k] != 13 && to[k] == 32)))
{
  return tmt_map_blank_count(from, to) == 16U;
}

static inline unsigned tmt_map_word_count(_array const uint8_t *from, _array const uint8_t *to)
  _requires(from._length >= 16 && to._length >= 16)
  _ensures(return <= 16U)
  _ensures(_forall(uint32_t k, k < return ==>
    (from[k] == to[k] &&
     ((to[k] >= 97 && to[k] <= 122) || (to[k] >= 65 && to[k] <= 90) || (to[k] >= 48 && to[k] <= 57) || to[k] == 95 || to[k] == 36))))
  _ensures(return < 16U ==>
    (from[return] != to[return] ||
     !((to[return] >= 97 && to[return] <= 122) || (to[return] >= 65 && to[return] <= 90) || (to[return] >= 48 && to[return] <= 57) || to[return] == 95 || to[return] == 36)))
{
  uint32_t i = 0U;
  while (i < 16U && from[i] == to[i] &&
         ((to[i] >= 'a' && to[i] <= 'z') || (to[i] >= 'A' && to[i] <= 'Z') || (to[i] >= '0' && to[i] <= '9') || to[i] == '_' || to[i] == '$'))
    _invariant(_live(i) && i <= 16U && from._length >= 16 && to._length >= 16)
    _invariant(_forall(uint32_t k, k < i ==>
      (from[k] == to[k] &&
       ((to[k] >= 97 && to[k] <= 122) || (to[k] >= 65 && to[k] <= 90) || (to[k] >= 48 && to[k] <= 57) || to[k] == 95 || to[k] == 36))))
  {
    i++;
  }
  return i;
}

static inline bool tmt_map_word_run(_array const uint8_t *from, _array const uint8_t *to)
  _requires(from._length >= 16 && to._length >= 16)
  _ensures(return ==> _forall(uint32_t k, k < 16U ==>
    (from[k] == to[k] &&
     ((to[k] >= 97 && to[k] <= 122) || (to[k] >= 65 && to[k] <= 90) || (to[k] >= 48 && to[k] <= 57) || to[k] == 95 || to[k] == 36))))
{
  return tmt_map_word_count(from, to) == 16U;
}

static inline unsigned tmt_ident_run(_array const uint8_t *source)
  _requires(source._length >= 16)
  _ensures(return <= 16U)
  _ensures(_forall(uint32_t k, k < return ==>
    ((source[k] >= 97 && source[k] <= 122) || (source[k] >= 65 && source[k] <= 90) || (source[k] >= 48 && source[k] <= 57) || source[k] == 95 || source[k] == 36)))
  _ensures(return < 16U ==>
    !((source[return] >= 97 && source[return] <= 122) || (source[return] >= 65 && source[return] <= 90) || (source[return] >= 48 && source[return] <= 57) || source[return] == 95 || source[return] == 36))
{
  uint32_t i = 0U;
  while (i < 16U &&
         ((source[i] >= 'a' && source[i] <= 'z') || (source[i] >= 'A' && source[i] <= 'Z') || (source[i] >= '0' && source[i] <= '9') || source[i] == '_' || source[i] == '$'))
    _invariant(_live(i) && i <= 16U && source._length >= 16)
    _invariant(_forall(uint32_t k, k < i ==>
      ((source[k] >= 97 && source[k] <= 122) || (source[k] >= 65 && source[k] <= 90) || (source[k] >= 48 && source[k] <= 57) || source[k] == 95 || source[k] == 36)))
  {
    i++;
  }
  return i;
}

static inline unsigned tmt_template_run(_array const uint8_t *source)
  _requires(source._length >= 16)
  _ensures(return <= 16U)
  _ensures(_forall(uint32_t k, k < return ==> (source[k] != 96 && source[k] != 36 && source[k] != 92)))
  _ensures(return < 16U ==> (source[return] == 96 || source[return] == 36 || source[return] == 92))
{
  uint32_t i = 0U;
  while (i < 16U && source[i] != '`' && source[i] != '$' && source[i] != '\\')
    _invariant(_live(i) && i <= 16U && source._length >= 16)
    _invariant(_forall(uint32_t k, k < i ==> (source[k] != 96 && source[k] != 36 && source[k] != 92)))
  {
    i++;
  }
  return i;
}

static inline unsigned tmt_hspace_run(_array const uint8_t *source)
  _requires(source._length >= 16)
  _ensures(return <= 16U)
  _ensures(_forall(uint32_t k, k < return ==> (source[k] == 32 || source[k] == 9)))
  _ensures(return < 16U ==> (source[return] != 32 && source[return] != 9))
{
  uint32_t i = 0U;
  while (i < 16U && (source[i] == ' ' || source[i] == '\t'))
    _invariant(_live(i) && i <= 16U && source._length >= 16)
    _invariant(_forall(uint32_t k, k < i ==> (source[k] == 32 || source[k] == 9)))
  {
    i++;
  }
  return i;
}

static inline unsigned tmt_space_run(_array const uint8_t *source, bool *has_nl)
  _requires(source._length >= 16)
  _ensures(return <= 16U)
  _ensures(_forall(uint32_t k, k < return ==> (source[k] == 32 || source[k] == 9 || source[k] == 10 || source[k] == 13)))
  _ensures(return < 16U ==> (source[return] != 32 && source[return] != 9 && source[return] != 10 && source[return] != 13))
  _ensures(_old(*has_nl) ==> *has_nl)
{
  uint32_t i = 0U;
  bool nl = *has_nl;
  while (i < 16U && (source[i] == ' ' || source[i] == '\t' || source[i] == '\n' || source[i] == '\r'))
    _invariant(_live(i) && _live(nl) && i <= 16U && source._length >= 16)
    _invariant(_old(*has_nl) ==> nl)
    _invariant(_forall(uint32_t k, k < i ==> (source[k] == 32 || source[k] == 9 || source[k] == 10 || source[k] == 13)))
  {
    if (source[i] == '\n' || source[i] == '\r') nl = true;
    i++;
  }
  *has_nl = nl;
  return i;
}

static inline bool tmt_jsx_quote_run(_array const uint8_t *source, bool decode)
  _requires(source._length >= 16)
  _ensures(return ==> _forall(uint32_t k, k < 16U ==>
    (source[k] >= 32 && source[k] != 34 && source[k] != 92 && (!decode || (source[k] != 38 && source[k] != 226)))))
{
  uint32_t i = 0U;
  while (i < 16U && source[i] >= 32 && source[i] != '"' && source[i] != '\\' &&
         (!decode || (source[i] != '&' && source[i] != 0xe2)))
    _invariant(_live(i) && i <= 16U && source._length >= 16)
    _invariant(_forall(uint32_t k, k < i ==>
      (source[k] >= 32 && source[k] != 34 && source[k] != 92 && (!decode || (source[k] != 38 && source[k] != 226)))))
  {
    i++;
  }
  return i == 16U;
}

static inline bool tmt_jsx_text_run(_array const uint8_t *source)
  _requires(source._length >= 16)
  _ensures(return ==> _forall(uint32_t k, k < 16U ==>
    (source[k] > 32 && source[k] < 128 && source[k] != 60 && source[k] != 62 && source[k] != 123 && source[k] != 125)))
{
  uint32_t i = 0U;
  while (i < 16U && source[i] > 32 && source[i] < 128 &&
         source[i] != '<' && source[i] != '>' && source[i] != '{' && source[i] != '}')
    _invariant(_live(i) && i <= 16U && source._length >= 16)
    _invariant(_forall(uint32_t k, k < i ==>
      (source[k] > 32 && source[k] < 128 && source[k] != 60 && source[k] != 62 && source[k] != 123 && source[k] != 125)))
  {
    i++;
  }
  return i == 16U;
}

static inline bool tmt_erase_type_run(_array uint8_t *output, _array const uint8_t *source)
  _requires(output._length >= 16 && source._length >= 16)
  _ensures(return ==> _forall(uint32_t k, k < 16U ==>
    (source[k] < 128 && ((source[k] == 10 || source[k] == 13) ? output[k] == source[k] : output[k] == 32))))
  _ensures(!return ==> _forall(uint32_t k, k < 16U ==> output[k] == _old(output[k])))
{
  uint32_t i = 0U;
  while (i < 16U && source[i] < 128)
    _invariant(_live(i) && i <= 16U && source._length >= 16 && output._length >= 16)
    _invariant(_forall(uint32_t k, k < i ==> source[k] < 128))
    _invariant(_forall(uint32_t k, k < 16U ==> output[k] == _old(output[k])))
  {
    i++;
  }
  if (i < 16U) return false;
  uint32_t j = 0U;
  while (j < 16U)
    _invariant(_live(j) && j <= 16U && source._length >= 16 && output._length >= 16)
    _invariant(_forall(uint32_t k, k < 16U ==> source[k] < 128))
    _invariant(_forall(uint32_t k, k < j ==> ((source[k] == 10 || source[k] == 13) ? output[k] == source[k] : output[k] == 32)))
  {
    const uint8_t b = source[j];
    output[j] = (b == '\n' || b == '\r') ? b : ' ';
    j++;
  }
  return true;
}

#define TMT_PROJECTION_LANE_SHIFT 0

static inline unsigned tmt_projection_width(void)
  _ensures(return == 0U)
{
  return 0U;
}
#endif

#endif
