#include "minifier.h"
#include "pal.h"
#include "tmt_simd_scan.h"

#include <stdlib.h>
#include <string.h>

#if !defined(TMT_SCALAR_SCANS) && defined(__ARM_NEON)
#include <arm_neon.h>
#define MIN_USE_NEON 1
#elif !defined(TMT_SCALAR_SCANS) && (defined(__SSE2__) || defined(_M_X64))
#include <emmintrin.h>
#define MIN_USE_SSE2 1
#endif

/* -------------------------------------------------------------------------
 * Safe growable output buffer (CBMC-verified overflow & OOM handling)
 * ------------------------------------------------------------------------- */

void tmt_min_buf_init(tmt_min_buf_t *b) {
  b->data = NULL;
  b->len = 0;
  b->cap = 0;
  b->oom = false;
}

void tmt_min_buf_free(tmt_min_buf_t *b) {
  free(b->data);
  b->data = NULL;
  b->len = 0;
  b->cap = 0;
  b->oom = false;
}

static inline uint64_t min_next_buf_cap(uint64_t len, uint64_t cap, uint64_t extra)
  _requires(extra <= UINT64_MAX - len)
  _ensures(return >= len + extra && return <= UINT64_MAX)
{
  const uint64_t need = len + extra;
  if (need <= cap) return cap;
  uint64_t next = cap ? (cap <= UINT64_MAX / 2U ? cap * 2U : need) : 256U;
  if (next < need) next = need;
  return next;
}

bool tmt_min_buf_reserve(tmt_min_buf_t *b, size_t extra) {
  if (b->oom) return false;
  if (extra > SIZE_MAX - b->len) {
    b->oom = true;
    return false;
  }
  size_t need = b->len + extra;
  if (need <= b->cap) return true;
  uint64_t next64 = min_next_buf_cap((uint64_t)b->len, (uint64_t)b->cap, (uint64_t)extra);
#if SIZE_MAX < UINT64_MAX
  if (next64 > (uint64_t)SIZE_MAX) {
    b->oom = true;
    return false;
  }
#endif
  size_t cap = (size_t)next64;
  uint8_t *next = (uint8_t *)realloc(b->data, cap);
  if (!next) {
    b->oom = true;
    return false;
  }
  b->data = next;
  b->cap = cap;
  return true;
}

bool tmt_min_buf_append(tmt_min_buf_t *b, const uint8_t *src, size_t n) {
  if (n == 0) return !b->oom;
  if (!tmt_min_buf_reserve(b, n)) return false;
  memcpy(b->data + b->len, src, n);
  b->len += n;
  return true;
}

bool tmt_min_buf_push(tmt_min_buf_t *b, uint8_t ch) {
  if (!tmt_min_buf_reserve(b, 1U)) return false;
  b->data[b->len++] = ch;
  return true;
}

/* -------------------------------------------------------------------------
 * Character classification & Unicode whitespace/newline helpers
 * ------------------------------------------------------------------------- */

/* 256-byte lookup tables for single-instruction character classification */
static const uint8_t MIN_LUT[256] = {
  /* bit 0 (1): ascii ident start, bit 1 (2): ascii ident cont, bit 2 (4): ws non-nl, bit 3 (8): digit */
  [' '] = 4, ['\t'] = 4, ['\v'] = 4, ['\f'] = 4,
  ['$'] = 3, ['_'] = 3,
  ['0'] = 10, ['1'] = 10, ['2'] = 10, ['3'] = 10, ['4'] = 10,
  ['5'] = 10, ['6'] = 10, ['7'] = 10, ['8'] = 10, ['9'] = 10,
  ['A'] = 3, ['B'] = 3, ['C'] = 3, ['D'] = 3, ['E'] = 3, ['F'] = 3, ['G'] = 3, ['H'] = 3, ['I'] = 3,
  ['J'] = 3, ['K'] = 3, ['L'] = 3, ['M'] = 3, ['N'] = 3, ['O'] = 3, ['P'] = 3, ['Q'] = 3, ['R'] = 3,
  ['S'] = 3, ['T'] = 3, ['U'] = 3, ['V'] = 3, ['W'] = 3, ['X'] = 3, ['Y'] = 3, ['Z'] = 3,
  ['a'] = 3, ['b'] = 3, ['c'] = 3, ['d'] = 3, ['e'] = 3, ['f'] = 3, ['g'] = 3, ['h'] = 3, ['i'] = 3,
  ['j'] = 3, ['k'] = 3, ['l'] = 3, ['m'] = 3, ['n'] = 3, ['o'] = 3, ['p'] = 3, ['q'] = 3, ['r'] = 3,
  ['s'] = 3, ['t'] = 3, ['u'] = 3, ['v'] = 3, ['w'] = 3, ['x'] = 3, ['y'] = 3, ['z'] = 3,
};

static inline bool is_ascii_ident_start(uint8_t c)
  _ensures(return == ((MIN_LUT[c] & 1U) != 0U))
{ return (MIN_LUT[c] & 1U) != 0; }
static inline bool is_ascii_ident_cont(uint8_t c)
  _ensures(return == ((MIN_LUT[c] & 2U) != 0U))
{ return (MIN_LUT[c] & 2U) != 0; }
static inline bool is_ident_cont_byte(uint8_t c)
  _ensures(return == ((MIN_LUT[c] & 2U) != 0U || c >= 0x80U))
{ return (MIN_LUT[c] & 2U) != 0 || c >= 0x80U; }
static inline bool is_digit(uint8_t c)
  _ensures(return == ((MIN_LUT[c] & 8U) != 0U))
{ return (MIN_LUT[c] & 8U) != 0; }
static inline bool is_ws_non_nl(uint8_t c)
  _ensures(return == ((MIN_LUT[c] & 4U) != 0U))
{ return (MIN_LUT[c] & 4U) != 0; }
static inline bool is_nl(uint8_t c)
  _ensures(return == (c == 10 || c == 13))
{ return c == '\n' || c == '\r'; }

/* Fast inline buffer append/push when capacity is already reserved (common hot path). */
static inline bool min_buf_push_fast(tmt_min_buf_t *b, uint8_t ch) {
  if (__builtin_expect(b->len < b->cap && !b->oom, 1)) {
    b->data[b->len++] = ch;
    return true;
  }
  return tmt_min_buf_push(b, ch);
}

static inline bool min_buf_append_fast(tmt_min_buf_t *b, const uint8_t *src, size_t n) {
  if (__builtin_expect(n <= b->cap - b->len && !b->oom, 1)) {
    if (n > 0) memcpy(b->data + b->len, src, n);
    b->len += n;
    return true;
  }
  return tmt_min_buf_append(b, src, n);
}

static inline bool is_utf8_ls_ps(_array const uint8_t *src, uint32_t len, uint32_t pos)
  _requires(src._length >= len && pos <= len && len <= 0x7fffffffU)
  _ensures(return == (pos + 2U < len && src[pos] == 0xE2U && src[pos + 1U] == 0x80U &&
                        (src[pos + 2U] == 0xA8U || src[pos + 2U] == 0xA9U)))
{
  return pos + 2U < len && src[pos] == 0xE2U && src[pos + 1U] == 0x80U &&
         (src[pos + 2U] == 0xA8U || src[pos + 2U] == 0xA9U);
}

static inline bool is_utf8_bom(_array const uint8_t *src, uint32_t len, uint32_t pos)
  _requires(src._length >= len && pos <= len && len <= 0x7fffffffU)
  _ensures(return == (pos + 2U < len && src[pos] == 0xEFU && src[pos + 1U] == 0xBBU && src[pos + 2U] == 0xBFU))
{
  return pos + 2U < len && src[pos] == 0xEFU && src[pos + 1U] == 0xBBU && src[pos + 2U] == 0xBFU;
}

/* ECMAScript WhiteSpace & LineTerminator Unicode sequences (UTF-8):
 * U+00A0, U+1680, U+2000..U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF */
static inline uint32_t min_uni_ws_len(_array const uint8_t *src, uint32_t len, uint32_t pos)
  _requires(src._length >= len && pos < len && len <= 0x7fffffffU)
  _ensures((return == 0U || return == 2U || return == 3U) && pos + return <= len)
  _ensures(return == 2U ==> (src[pos] == 0xC2U && src[pos + 1U] == 0xA0U))
{
  uint8_t b0 = src[pos];
  if (b0 == 0xC2U && pos + 1U < len && src[pos + 1U] == 0xA0U) return 2U;
  if (pos + 2U >= len) return 0U;
  uint8_t b1 = src[pos + 1U], b2 = src[pos + 2U];
  if (b0 == 0xE1U && b1 == 0x9AU && b2 == 0x80U) return 3U; /* U+1680 */
  if (b0 == 0xE2U) {
    if (b1 == 0x80U) {
      if (b2 >= 0x80U && b2 <= 0x8AU) return 3U; /* U+2000..U+200A */
      if (b2 == 0xA8U || b2 == 0xA9U) return 3U; /* U+2028/U+2029 */
      if (b2 == 0xAFU) return 3U; /* U+202F */
    } else if (b1 == 0x81U && b2 == 0x9FU) {
      return 3U; /* U+205F */
    }
  }
  if (b0 == 0xE3U && b1 == 0x80U && b2 == 0x80U) return 3U; /* U+3000 */
  if (b0 == 0xEFU && b1 == 0xBBU && b2 == 0xBFU) return 3U; /* U+FEFF */
  return 0U;
}

static inline bool is_ident_start_at(_array const uint8_t *src, uint32_t len, uint32_t pos)
  _requires(src._length >= len && pos < len && len <= 0x7fffffffU)
  _ensures(((MIN_LUT[src[pos]] & 1U) != 0U) ==> return)
  _ensures((src[pos] < 0x80U && (MIN_LUT[src[pos]] & 1U) == 0U && src[pos] != 92U) ==> !return)
{
  uint8_t c = src[pos];
  if (is_ascii_ident_start(c)) return true;
  if (c == '\\' && pos + 1U < len && src[pos + 1U] == 'u') return true;
  if (c >= 0x80U) {
    if (min_uni_ws_len(src, len, pos) > 0U) return false;
    return true;
  }
  return false;
}

static inline uint32_t min_scan_ascii_ident_end(_array const uint8_t *src, uint32_t len, uint32_t pos)
  _requires(src._length >= len && pos <= len && len <= 0x7fffffffU)
  _ensures(return >= pos && return <= len)
{
  while (pos < len && (MIN_LUT[src[pos]] & 2U) != 0)
    _invariant(_live(pos))
    _invariant(pos >= _old(pos) && pos <= len)
    _decreases(len - pos)
  {
    pos++;
  }
  return pos;
}

static inline uint32_t min_scan_ident_escape_end(_array const uint8_t *src, uint32_t len, uint32_t pos)
  _requires(src._length >= len && pos + 2U <= len && len <= 0x7fffffffU)
  _ensures(return >= pos + 2U && return <= len)
{
  pos += 2U;
  if (pos < len && src[pos] == '{') {
    pos++;
    while (pos < len && src[pos] != '}')
      _invariant(_live(pos))
      _invariant(pos >= _old(pos) + 3U && pos <= len)
      _decreases(len - pos)
    {
      pos++;
    }
    if (pos < len) pos++;
  } else {
    pos = (len - pos >= 4U) ? (pos + 4U) : len;
  }
  return pos;
}

/* Scan identifier continuation stopping before Unicode NBSP / LS / PS / BOM. */
static inline uint32_t scan_ident_end(_array const uint8_t *src, uint32_t len, uint32_t pos, bool *has_escape)
  _requires(src._length >= len && pos <= len && len <= 0x7fffffffU)
  _ensures(return >= pos && return <= len)
{
  while (pos < len)
    _invariant(_live(pos))
    _invariant(pos >= _old(pos) && pos <= len)
    _decreases(len - pos)
  {
#if defined(TMT_HAS_NEON_SCAN) || defined(TMT_HAS_SSE2_SCAN)
    /* Fast scalar prefix for short identifiers (1..3 bytes), then 16-byte SIMD for medium/long identifiers */
    uint32_t s0 = pos;
    while (pos < len && (MIN_LUT[src[pos]] & 2U) != 0) {
      pos++;
      if (pos - s0 == 4U) {
        while (pos + 16U <= len) {
          unsigned run = tmt_ident_run(src + pos);
          pos += run;
          if (run < 16U) goto scalar_tail;
        }
        break;
      }
    }
scalar_tail:
#endif
    pos = min_scan_ascii_ident_end(src, len, pos);
    if (pos >= len) return pos;
    if (src[pos] == '\\' && pos + 1U < len && src[pos + 1U] == 'u') {
      *has_escape = true;
      pos = min_scan_ident_escape_end(src, len, pos);
      continue;
    }
    if (src[pos] >= 0x80U && min_uni_ws_len(src, len, pos) == 0U) {
      pos = pos + 1U;
      continue;
    }
    return pos;
  }
  return pos;
}

/* Fast SIMD scan for string literal body (stops at quote, backslash, or newline). */
static inline uint32_t scan_string_end(_array const uint8_t *src, uint32_t len, uint32_t pos, uint8_t quote)
  _requires(src._length >= len && pos <= len && len <= 0x7fffffffU)
  _ensures(return >= pos && return <= len)
{
#if defined(MIN_USE_NEON)
  uint8x16_t vq = vdupq_n_u8(quote);
  uint8x16_t vbs = vdupq_n_u8('\\');
  uint8x16_t vnl = vdupq_n_u8('\n');
  uint8x16_t vcr = vdupq_n_u8('\r');
  while (pos + 16U <= len) {
    uint8x16_t v = vld1q_u8(src + pos);
    uint8x16_t m = vorrq_u8(vorrq_u8(vceqq_u8(v, vq), vceqq_u8(v, vbs)),
                            vorrq_u8(vceqq_u8(v, vnl), vceqq_u8(v, vcr)));
    if (vmaxvq_u8(m) != 0) break;
    pos += 16U;
  }
#elif defined(MIN_USE_SSE2)
  __m128i vq = _mm_set1_epi8((char)quote);
  __m128i vbs = _mm_set1_epi8('\\');
  __m128i vnl = _mm_set1_epi8('\n');
  __m128i vcr = _mm_set1_epi8('\r');
  while (pos + 16U <= len) {
    __m128i v = _mm_loadu_si128((const __m128i *)(src + pos));
    __m128i m = _mm_or_si128(_mm_or_si128(_mm_cmpeq_epi8(v, vq), _mm_cmpeq_epi8(v, vbs)),
                             _mm_or_si128(_mm_cmpeq_epi8(v, vnl), _mm_cmpeq_epi8(v, vcr)));
    if (_mm_movemask_epi8(m) != 0) break;
    pos += 16U;
  }
#endif
  while (pos < len)
    _invariant(_live(pos))
    _invariant(pos >= _old(pos) && pos <= len)
    _decreases(len - pos)
  {
    uint8_t c = src[pos];
    if (c == quote) return pos + 1U;
    if (c == '\\') {
      if (pos + 2U < len && src[pos + 1U] == '\r' && src[pos + 2U] == '\n') {
        pos += 3U;
      } else {
        pos += (pos + 1U < len) ? 2U : 1U;
      }
      continue;
    }
    if (c == '\n' || c == '\r') return pos;
    pos++;
  }
  return len;
}

/* Scan `//` line comment ending at `\n`, `\r`, U+2028 (LS), or U+2029 (PS). */
static inline uint32_t scan_line_comment_end(_array const uint8_t *src, uint32_t len, uint32_t pos)
  _requires(src._length >= len && pos <= len && len <= 0x7fffffffU)
  _ensures(return >= pos && return <= len)
  _ensures(return < len ==> (src[return] == 10 || src[return] == 13 ||
                             (return + 2U < len && src[return] == 0xE2U && src[return + 1U] == 0x80U &&
                              (src[return + 2U] == 0xA8U || src[return + 2U] == 0xA9U))))
{
#if defined(MIN_USE_NEON)
  uint8x16_t vnl = vdupq_n_u8('\n');
  uint8x16_t vcr = vdupq_n_u8('\r');
  uint8x16_t ve2 = vdupq_n_u8(0xE2U);
  while (pos + 16U <= len) {
    uint8x16_t v = vld1q_u8(src + pos);
    uint8x16_t m = vorrq_u8(vorrq_u8(vceqq_u8(v, vnl), vceqq_u8(v, vcr)), vceqq_u8(v, ve2));
    if (vmaxvq_u8(m) != 0) break;
    pos += 16U;
  }
#elif defined(MIN_USE_SSE2)
  __m128i vnl = _mm_set1_epi8('\n');
  __m128i vcr = _mm_set1_epi8('\r');
  __m128i ve2 = _mm_set1_epi8((char)0xE2U);
  while (pos + 16U <= len) {
    __m128i v = _mm_loadu_si128((const __m128i *)(src + pos));
    __m128i m = _mm_or_si128(_mm_or_si128(_mm_cmpeq_epi8(v, vnl), _mm_cmpeq_epi8(v, vcr)),
                             _mm_cmpeq_epi8(v, ve2));
    if (_mm_movemask_epi8(m) != 0) break;
    pos += 16U;
  }
#endif
  while (pos < len)
    _invariant(_live(pos))
    _invariant(pos >= _old(pos) && pos <= len)
    _decreases(len - pos)
  {
    uint8_t c = src[pos];
    if (c == '\n' || c == '\r' || is_utf8_ls_ps(src, len, pos)) return pos;
    pos++;
  }
  return pos;
}

static inline uint32_t scan_block_comment_end(const uint8_t *src, uint32_t len, uint32_t pos, bool *had_nl) {
#if defined(MIN_USE_NEON)
  uint8x16_t vst = vdupq_n_u8('*');
  uint8x16_t vnl = vdupq_n_u8('\n');
  uint8x16_t vcr = vdupq_n_u8('\r');
  uint8x16_t ve2 = vdupq_n_u8(0xE2U);
#elif defined(MIN_USE_SSE2)
  __m128i vst = _mm_set1_epi8('*');
  __m128i vnl = _mm_set1_epi8('\n');
  __m128i vcr = _mm_set1_epi8('\r');
  __m128i ve2 = _mm_set1_epi8((char)0xE2U);
#endif
  while (pos + 1U < len) {
#if defined(MIN_USE_NEON)
    /* 18, not 17: the byte after a block is read as a pair (`*` `/`) below, so two bytes must remain. */
    while (len - pos >= 18U) {
      uint8x16_t v = vld1q_u8(src + pos);
      uint8x16_t m = vorrq_u8(vceqq_u8(v, vst),
                              vorrq_u8(vorrq_u8(vceqq_u8(v, vnl), vceqq_u8(v, vcr)), vceqq_u8(v, ve2)));
      if (vmaxvq_u8(m) != 0) break;
      pos += 16U;
    }
#elif defined(MIN_USE_SSE2)
    /* 18, not 17: the byte after a block is read as a pair (`*` `/`) below, so two bytes must remain. */
    while (len - pos >= 18U) {
      __m128i v = _mm_loadu_si128((const __m128i *)(src + pos));
      __m128i m = _mm_or_si128(_mm_cmpeq_epi8(v, vst),
                               _mm_or_si128(_mm_or_si128(_mm_cmpeq_epi8(v, vnl), _mm_cmpeq_epi8(v, vcr)),
                                            _mm_cmpeq_epi8(v, ve2)));
      if (_mm_movemask_epi8(m) != 0) break;
      pos += 16U;
    }
#endif
    uint8_t c = src[pos];
    if (c == '\n' || c == '\r' || is_utf8_ls_ps(src, len, pos)) {
      *had_nl = true;
      pos++;
      /* Once a newline is seen inside a block comment, jump directly between `*` bytes via SIMD memchr */
      while (pos + 1U < len) {
        const uint8_t *p = (const uint8_t *)memchr(src + pos, '*', len - pos - 1U);
        if (!p) return len;
        pos = (uint32_t)(p - src);
        if (src[pos + 1U] == '/') return pos + 2U;
        pos++;
      }
      return len;
    } else if (c == '*' && src[pos + 1U] == '/') {
      return pos + 2U;
    }
    pos++;
  }
  return len;
}

static bool is_legal_comment(_array const uint8_t *src, uint32_t start, uint32_t end)
  _requires(src._length >= end && start <= end && end <= 0x7fffffffU)
  _ensures((end - start < 4U) ==> !return)
  _ensures((end - start >= 4U && src[start + 2U] == 33U) ==> return)
  _ensures(return ==> (end - start >= 4U && (src[start + 2U] == 33U ||
                       _exists(uint32_t j, j >= start + 2U && j + 8U <= end && src[j] == 64U))))
{
  if (end - start < 4U) return false;
  if (src[start + 2U] == '!') return true;
  uint32_t i = start + 2U;
  while (i + 8U <= end)
    _invariant(_live(i))
    _invariant(i >= start + 2U && i <= end)
    _decreases(end - i)
  {
    if (src[i] == '@') {
      if (memcmp(src + i, "@license", 8U) == 0) return true;
      if (i + 9U <= end) {
        if (memcmp(src + i, "@preserve", 9U) == 0) return true;
      }
    }
    i++;
  }
  return false;
}

/* -------------------------------------------------------------------------
 * Token & Lexical State Machine (exact regex vs division & dynamic stacks)
 * ------------------------------------------------------------------------- */

typedef enum {
  MT_EOF = 0,
  MT_IDENT,
  MT_NUMBER,
  MT_STRING,
  MT_REGEX,
  MT_TEMPLATE,
  MT_PUNCT,
  MT_LEGAL_COMMENT,
  MT_SHEBANG,
  MT_FALSE, /* a condition that folded to `false` or `true` */
  MT_TRUE,
} min_tok_kind_t;

enum {
  MTF_HAD_NL        = 1U << 0,
  MTF_KEYWORD       = 1U << 1,
  MTF_PROP_ACCESS   = 1U << 2,
  MTF_OBJ_KEY       = 1U << 3,
  MTF_SHORTHAND     = 1U << 4,
  MTF_EXPR_VALUE    = 1U << 5,
  MTF_SKIP          = 1U << 6,
  MTF_HAS_ESCAPE    = 1U << 7,
  MTF_NUM_HAS_DOT   = 1U << 8,
  MTF_OBJ_BRACE     = 1U << 9,  /* `{` or `}` belonging to an object literal */
  MTF_ARROW_PAREN   = 1U << 10, /* `(` whose matching `)` is immediately followed by `=>` */
  MTF_DESTRUCT_OBJ  = 1U << 11, /* `{` object brace whose matching `}` is immediately followed by `=` */
  MTF_EXPORT_SHORTHAND = 1U << 12, /* `export { local }` shorthand that expands to `mangled as local` */
  MTF_NO_STMT_START = 1U << 13, /* ternary/object `:` or `for (...;...;...)` `;` (never precedes a `let` declaration) */
  MTF_DO_WHILE_END  = 1U << 14, /* closing `)` of a `do ... while (...)` statement (implicit statement boundary) */
  MTF_CASE_COLON    = 1U << 15  /* `:` after a `case` expression or `default` */
};

/* On `}` tokens only (disjoint from `(` where MTF_ARROW_PAREN lives): closes an arrow block body
 * or `export { ... }` clause where a following newline triggers ASI and must be preserved. */
#define MTF_ARROW_BODY_END MTF_ARROW_PAREN

/* The same bit on an identifier or a string: nothing but `,`, `;`, `=` or the end of the statement can follow
 * it (a declared name, the label of `break L`, the module name of an import), so a line break after it ends
 * the statement whatever the next line starts with. The `}` of import attributes carries it as well. */
#define MTF_STMT_COMPLETE MTF_ARROW_PAREN

/* An entry of the tokenizer's per-bracket stack counts the `?` of conditionals still waiting for their `:`;
 * its top bit records a `case` whose `:` has not been seen at that bracket level. */
#define MIN_TERN_CASE_PENDING 0x80000000U
#define MIN_TERN_COUNT_MASK   0x7FFFFFFFU

/* Compact 16-byte token (33% smaller than 24-byte layout; first_ch avoids touching src in Pass 2/3). */
typedef struct {
  uint32_t start;
  uint32_t len;
  int32_t sym_id;
  uint16_t flags;
  uint8_t kind;
  uint8_t first_ch;
} min_tok_t;

typedef struct {
  int32_t define_idx;
  uint32_t define_span_toks;
} min_define_hit_t;

/* `sym_id` of a free name that must be emitted as written (see the `undefined` rewrite). */
#define MIN_SYM_KEEP_FREE (-2)

static inline bool tok_eq(_array const uint8_t *src, const min_tok_t *t, _array const char *s, uint32_t slen)
  _requires(slen > 0U && s._length >= slen && t->start <= src._length && t->len <= src._length - t->start)
  _ensures(return ==> (t->len == slen && t->first_ch == (uint8_t)s[0]))
{
  return t->len == slen && t->first_ch == (uint8_t)s[0] &&
         (slen <= 1U || memcmp(src + t->start + 1U, s + 1U, slen - 1U) == 0);
}

static inline bool is_punct_ch(const uint8_t *src, const min_tok_t *t, uint8_t ch)
  _ensures(return == (t->kind == MT_PUNCT && t->len == 1U && t->first_ch == ch))
{
  (void)src;
  return t->kind == MT_PUNCT && t->len == 1U && t->first_ch == ch;
}

/* `++` / `--` written after its operand. The tokenizer decides this from what precedes the operator on the
 * same line; a `++` that follows a line break, or anything but a value, is a prefix one whose operand is
 * still to come. */
static inline bool is_postfix_update(const min_tok_t *t)
  _ensures(return == (t->kind == MT_PUNCT && t->len == 2U && (t->first_ch == 43 || t->first_ch == 45) &&
                        (t->flags & MTF_EXPR_VALUE) != 0U))
{
  return t->kind == MT_PUNCT && t->len == 2U && (t->first_ch == '+' || t->first_ch == '-') &&
         (t->flags & MTF_EXPR_VALUE) != 0U;
}

/* A template chunk that starts with `}` closes a substitution and one that ends in `${` opens one. The
 * scans below that look for a `,` or the end of an expression at bracket depth 0 count a substitution as
 * a bracket pair, so that `${a, b}` does not end the expression. */
static inline bool tmpl_closes_subst(_array const uint8_t *src, const min_tok_t *t)
  _requires(t->start <= src._length && t->len <= src._length - t->start)
  _ensures(return == (t->kind == MT_TEMPLATE && t->len > 0U && src[t->start] == 125))
{
  return t->kind == MT_TEMPLATE && t->len > 0U && src[t->start] == '}';
}

static inline bool tmpl_opens_subst(_array const uint8_t *src, const min_tok_t *t)
  _requires(t->start <= src._length && t->len <= src._length - t->start)
  _ensures(return == (t->kind == MT_TEMPLATE && t->len >= 2U && src[t->start + t->len - 2U] == 36 &&
                        src[t->start + t->len - 1U] == 123))
{
  return t->kind == MT_TEMPLATE && t->len >= 2U && src[t->start + t->len - 2U] == '$' &&
         src[t->start + t->len - 1U] == '{';
}

static bool is_regex_preceding_keyword(_array const uint8_t *src, uint32_t s, uint32_t len)
  _requires(s <= src._length && len <= src._length - s)
  _ensures((len < 2U || len == 9U || len > 10U) ==> !return)
{
  switch (len) {
    case 2:
      if (memcmp(src + s, "in", 2) == 0) return true;
      if (memcmp(src + s, "do", 2) == 0) return true;
      return false;
    case 3:
      return memcmp(src + s, "new", 3) == 0;
    case 4:
      if (memcmp(src + s, "case", 4) == 0) return true;
      if (memcmp(src + s, "else", 4) == 0) return true;
      if (memcmp(src + s, "void", 4) == 0) return true;
      return false;
    case 5:
      if (memcmp(src + s, "throw", 5) == 0) return true;
      if (memcmp(src + s, "break", 5) == 0) return true;
      if (memcmp(src + s, "yield", 5) == 0) return true;
      if (memcmp(src + s, "await", 5) == 0) return true;
      return false;
    case 6:
      if (memcmp(src + s, "return", 6) == 0) return true;
      if (memcmp(src + s, "typeof", 6) == 0) return true;
      if (memcmp(src + s, "delete", 6) == 0) return true;
      if (memcmp(src + s, "export", 6) == 0) return true;
      return false;
    case 7:
      if (memcmp(src + s, "default", 7) == 0) return true;
      if (memcmp(src + s, "extends", 7) == 0) return true;
      return false;
    case 8:
      if (memcmp(src + s, "continue", 8) == 0) return true;
      if (memcmp(src + s, "debugger", 8) == 0) return true;
      return false;
    case 10:
      return memcmp(src + s, "instanceof", 10) == 0;
    default:
      return false;
  }
}

/* Words after which a line break of the source is kept. `await` is here because it is a plain identifier
 * outside async functions and modules (`await\n function f() {}` is two statements). */
static bool is_restricted_keyword(_array const uint8_t *src, uint32_t s, uint32_t len)
  _requires(s <= src._length && len <= src._length - s)
  _ensures((len != 5U && len != 6U && len != 8U) ==> !return)
{
  switch (len) {
    case 5:
      if (memcmp(src + s, "throw", 5) == 0) return true;
      if (memcmp(src + s, "break", 5) == 0) return true;
      if (memcmp(src + s, "yield", 5) == 0) return true;
      if (memcmp(src + s, "async", 5) == 0) return true;
      if (memcmp(src + s, "await", 5) == 0) return true;
      return false;
    case 6:
      return memcmp(src + s, "return", 6) == 0;
    case 8:
      if (memcmp(src + s, "continue", 8) == 0) return true;
      if (memcmp(src + s, "debugger", 8) == 0) return true;
      return false;
    default:
      return false;
  }
}

/* Hard ECMAScript keywords that can NEVER be local variable bindings (even in sloppy mode).
 * Excludes contextual keywords (`let`, `of`, `get`, `set`, `async`, `await`, `yield`, `static`,
 * `public`, `private`, `protected`, `package`, `interface`, `implements`, `eval`, `arguments`). */
static inline bool is_js_never_binding(_array const uint8_t *s, uint32_t len)
  _requires(s._length >= len)
  _ensures((len < 2U || len == 9U || len > 10U) ==> !return)
{
  switch (len) {
    case 2:
      return (s[0] == 'i' && (s[1] == 'f' || s[1] == 'n')) ||
             (s[0] == 'd' && s[1] == 'o');
    case 3:
      return (s[0] == 'v' && s[1] == 'a' && s[2] == 'r') ||
             (s[0] == 'f' && s[1] == 'o' && s[2] == 'r') ||
             (s[0] == 'n' && s[1] == 'e' && s[2] == 'w') ||
             (s[0] == 't' && s[1] == 'r' && s[2] == 'y');
    case 4:
      if (memcmp(s, "this", 4) == 0) return true;
      if (memcmp(s, "true", 4) == 0) return true;
      if (memcmp(s, "null", 4) == 0) return true;
      if (memcmp(s, "else", 4) == 0) return true;
      if (memcmp(s, "enum", 4) == 0) return true;
      if (memcmp(s, "case", 4) == 0) return true;
      if (memcmp(s, "void", 4) == 0) return true;
      if (memcmp(s, "with", 4) == 0) return true;
      return false;
    case 5:
      if (memcmp(s, "const", 5) == 0) return true;
      if (memcmp(s, "class", 5) == 0) return true;
      if (memcmp(s, "catch", 5) == 0) return true;
      if (memcmp(s, "false", 5) == 0) return true;
      if (memcmp(s, "while", 5) == 0) return true;
      if (memcmp(s, "break", 5) == 0) return true;
      if (memcmp(s, "throw", 5) == 0) return true;
      if (memcmp(s, "super", 5) == 0) return true;
      return false;
    case 6:
      if (memcmp(s, "return", 6) == 0) return true;
      if (memcmp(s, "typeof", 6) == 0) return true;
      if (memcmp(s, "export", 6) == 0) return true;
      if (memcmp(s, "import", 6) == 0) return true;
      if (memcmp(s, "switch", 6) == 0) return true;
      if (memcmp(s, "delete", 6) == 0) return true;
      return false;
    case 7:
      if (memcmp(s, "default", 7) == 0) return true;
      if (memcmp(s, "extends", 7) == 0) return true;
      if (memcmp(s, "finally", 7) == 0) return true;
      return false;
    case 8:
      if (memcmp(s, "function", 8) == 0) return true;
      if (memcmp(s, "continue", 8) == 0) return true;
      if (memcmp(s, "debugger", 8) == 0) return true;
      return false;
    case 10:
      return memcmp(s, "instanceof", 10) == 0;
    default:
      return false;
  }
}

static bool is_js_reserved(_array const char *s, uint32_t len)
  _requires(s._length >= len)
  _ensures((len < 2U || len > 10U) ==> !return)
{
  switch (len) {
    case 2:
      if (memcmp(s, "do", 2) == 0) return true;
      if (memcmp(s, "if", 2) == 0) return true;
      if (memcmp(s, "in", 2) == 0) return true;
      if (memcmp(s, "of", 2) == 0) return true;
      return false;
    case 3:
      if (memcmp(s, "for", 3) == 0) return true;
      if (memcmp(s, "let", 3) == 0) return true;
      if (memcmp(s, "new", 3) == 0) return true;
      if (memcmp(s, "try", 3) == 0) return true;
      if (memcmp(s, "var", 3) == 0) return true;
      if (memcmp(s, "get", 3) == 0) return true;
      if (memcmp(s, "set", 3) == 0) return true;
      return false;
    case 4:
      if (memcmp(s, "case", 4) == 0) return true;
      if (memcmp(s, "else", 4) == 0) return true;
      if (memcmp(s, "enum", 4) == 0) return true;
      if (memcmp(s, "eval", 4) == 0) return true;
      if (memcmp(s, "null", 4) == 0) return true;
      if (memcmp(s, "this", 4) == 0) return true;
      if (memcmp(s, "true", 4) == 0) return true;
      if (memcmp(s, "void", 4) == 0) return true;
      if (memcmp(s, "with", 4) == 0) return true;
      return false;
    case 5:
      if (memcmp(s, "async", 5) == 0) return true;
      if (memcmp(s, "await", 5) == 0) return true;
      if (memcmp(s, "break", 5) == 0) return true;
      if (memcmp(s, "catch", 5) == 0) return true;
      if (memcmp(s, "class", 5) == 0) return true;
      if (memcmp(s, "const", 5) == 0) return true;
      if (memcmp(s, "false", 5) == 0) return true;
      if (memcmp(s, "super", 5) == 0) return true;
      if (memcmp(s, "throw", 5) == 0) return true;
      if (memcmp(s, "while", 5) == 0) return true;
      if (memcmp(s, "yield", 5) == 0) return true;
      return false;
    case 6:
      if (memcmp(s, "delete", 6) == 0) return true;
      if (memcmp(s, "export", 6) == 0) return true;
      if (memcmp(s, "import", 6) == 0) return true;
      if (memcmp(s, "public", 6) == 0) return true;
      if (memcmp(s, "return", 6) == 0) return true;
      if (memcmp(s, "static", 6) == 0) return true;
      if (memcmp(s, "switch", 6) == 0) return true;
      if (memcmp(s, "typeof", 6) == 0) return true;
      return false;
    case 7:
      if (memcmp(s, "default", 7) == 0) return true;
      if (memcmp(s, "extends", 7) == 0) return true;
      if (memcmp(s, "finally", 7) == 0) return true;
      if (memcmp(s, "package", 7) == 0) return true;
      if (memcmp(s, "private", 7) == 0) return true;
      return false;
    case 8:
      if (memcmp(s, "continue", 8) == 0) return true;
      if (memcmp(s, "debugger", 8) == 0) return true;
      if (memcmp(s, "function", 8) == 0) return true;
      return false;
    case 9:
      if (memcmp(s, "arguments", 9) == 0) return true;
      if (memcmp(s, "interface", 9) == 0) return true;
      if (memcmp(s, "protected", 9) == 0) return true;
      return false;
    case 10:
      if (memcmp(s, "implements", 10) == 0) return true;
      if (memcmp(s, "instanceof", 10) == 0) return true;
      return false;
    default:
      return false;
  }
}

/* Words that can never be a binding name, in sloppy scripts either: `let` followed by one of them is an
 * identifier (`let\n function f() {}`, `let instanceof C`), not the start of a declaration. */
static bool is_always_reserved_word(_array const uint8_t *src, uint32_t s, uint32_t len)
  _requires(s <= src._length && len <= src._length - s && s <= 0x7fffffffU && len <= 0x7fffffffU)
  _ensures((len < 2U || len > 10U || len == 9U) ==> !return)
  _ensures(len == 2U ==> (return == ((src[s] == 100U && src[s + 1U] == 111U) || (src[s] == 105U && src[s + 1U] == 102U) || (src[s] == 105U && src[s + 1U] == 110U))))
{
  if (len == 2U) {
    if (src[s] == 'd' && src[s + 1U] == 'o') return true;
    if (src[s] == 'i' && src[s + 1U] == 'f') return true;
    if (src[s] == 'i' && src[s + 1U] == 'n') return true;
    return false;
  }
  if (len == 3U) {
    if (memcmp(src + s, "for", 3) == 0) return true;
    if (memcmp(src + s, "new", 3) == 0) return true;
    if (memcmp(src + s, "try", 3) == 0) return true;
    if (memcmp(src + s, "var", 3) == 0) return true;
    return false;
  }
  if (len == 4U) {
    if (memcmp(src + s, "case", 4) == 0) return true;
    if (memcmp(src + s, "else", 4) == 0) return true;
    if (memcmp(src + s, "enum", 4) == 0) return true;
    if (memcmp(src + s, "null", 4) == 0) return true;
    if (memcmp(src + s, "this", 4) == 0) return true;
    if (memcmp(src + s, "true", 4) == 0) return true;
    if (memcmp(src + s, "void", 4) == 0) return true;
    if (memcmp(src + s, "with", 4) == 0) return true;
    return false;
  }
  if (len == 5U) {
    if (memcmp(src + s, "break", 5) == 0) return true;
    if (memcmp(src + s, "catch", 5) == 0) return true;
    if (memcmp(src + s, "class", 5) == 0) return true;
    if (memcmp(src + s, "const", 5) == 0) return true;
    if (memcmp(src + s, "false", 5) == 0) return true;
    if (memcmp(src + s, "super", 5) == 0) return true;
    if (memcmp(src + s, "throw", 5) == 0) return true;
    if (memcmp(src + s, "while", 5) == 0) return true;
    return false;
  }
  if (len == 6U) {
    if (memcmp(src + s, "delete", 6) == 0) return true;
    if (memcmp(src + s, "export", 6) == 0) return true;
    if (memcmp(src + s, "import", 6) == 0) return true;
    if (memcmp(src + s, "return", 6) == 0) return true;
    if (memcmp(src + s, "switch", 6) == 0) return true;
    if (memcmp(src + s, "typeof", 6) == 0) return true;
    return false;
  }
  if (len == 7U) {
    if (memcmp(src + s, "default", 7) == 0) return true;
    if (memcmp(src + s, "extends", 7) == 0) return true;
    if (memcmp(src + s, "finally", 7) == 0) return true;
    return false;
  }
  if (len == 8U) {
    if (memcmp(src + s, "continue", 8) == 0) return true;
    if (memcmp(src + s, "debugger", 8) == 0) return true;
    if (memcmp(src + s, "function", 8) == 0) return true;
    return false;
  }
  if (len == 10U) {
    if (memcmp(src + s, "instanceof", 10) == 0) return true;
    return false;
  }
  return false;
}

static bool is_control_header_kw(_array const uint8_t *src, uint32_t s, uint32_t len)
  _requires(s <= src._length && len <= src._length - s)
  _ensures((len < 2U || len > 5U) ==> !return)
{
  if (len == 2U) return memcmp(src + s, "if", 2) == 0;
  if (len == 3U) return memcmp(src + s, "for", 3) == 0;
  if (len == 4U) return memcmp(src + s, "with", 4) == 0;
  if (len == 5U) return memcmp(src + s, "while", 5) == 0;
  return false;
}

static uint32_t scan_regex_end(_array const uint8_t *src, uint32_t len, uint32_t pos)
  _requires(src._length >= len && pos <= len && len <= 0x7fffffffU)
  _ensures(return >= pos && return <= len)
{
  bool in_class = false;
  while (pos < len)
    _invariant(_live(pos) && _live(in_class))
    _invariant(pos >= _old(pos) && pos <= len)
    _decreases(len - pos)
  {
    uint8_t c = src[pos];
    if (c == '\\') {
      if (pos + 2U < len && src[pos + 1U] == '\r' && src[pos + 2U] == '\n') {
        pos += 3U;
      } else {
        pos += (pos + 1U < len) ? 2U : 1U;
      }
      continue;
    }
    if (c == '[') {
      in_class = true;
      pos++;
      continue;
    }
    if (c == ']') {
      in_class = false;
      pos++;
      continue;
    }
    if (c == '/' && !in_class) {
      pos++;
      while (pos < len && is_ascii_ident_cont(src[pos]))
        _invariant(_live(pos))
        _invariant(pos > _old(pos) && pos <= len)
        _decreases(len - pos)
      {
        pos++;
      }
      return pos;
    }
    if (c == '\n' || c == '\r') return pos;
    pos++;
  }
  return len;
}

static inline uint32_t min_scan_digits_end(_array const uint8_t *src, uint32_t len, uint32_t pos)
  _requires(src._length >= len && pos <= len && len <= 0x7fffffffU)
  _ensures(return >= pos && return <= len)
{
  while (pos < len && (is_digit(src[pos]) || src[pos] == '_'))
    _invariant(_live(pos))
    _invariant(pos >= _old(pos) && pos <= len)
    _decreases(len - pos)
  {
    pos++;
  }
  return pos;
}

static uint32_t scan_number_end(_array const uint8_t *src, uint32_t len, uint32_t pos, bool *has_dot)
  _requires(src._length >= len && pos < len && len <= 0x7fffffffU)
  _ensures(return >= pos && return <= len)
{
  *has_dot = false;
  if (src[pos] == '0' && pos + 1U < len) {
    uint8_t n = src[pos + 1U];
    if (n == 'x' || n == 'X' || n == 'b' || n == 'B' || n == 'o' || n == 'O') {
      pos += 2U;
      while (pos < len && (is_ascii_ident_cont(src[pos]) || src[pos] == '_'))
        _invariant(_live(pos))
        _invariant(pos >= _old(pos) + 2U && pos <= len)
        _decreases(len - pos)
      {
        pos++;
      }
      return pos;
    }
  }
  pos = min_scan_digits_end(src, len, pos);
  if (pos < len && src[pos] == '.' &&
      !(pos + 2U < len && src[pos + 1U] == '.' && src[pos + 2U] == '.')) {
    /* Includes `1..toString()` where `src[pos + 1U] == '.'` stops `min_scan_digits_end` immediately. */
    *has_dot = true;
    pos = pos + 1U;
  }
  pos = min_scan_digits_end(src, len, pos);
  if (pos < len && (src[pos] == 'e' || src[pos] == 'E')) {
    *has_dot = true; /* scientific notation also cannot be immediately followed by `.prop` without care, wait: 1e2.toString() IS valid */
    pos = pos + 1U;
    if (pos < len && (src[pos] == '+' || src[pos] == '-')) pos = pos + 1U;
  }
  pos = min_scan_digits_end(src, len, pos);
  if (pos < len && src[pos] == 'n') pos = pos + 1U;
  return pos;
}

static uint32_t scan_punct_len(_array const uint8_t *src, uint32_t len, uint32_t pos)
  _requires(src._length >= len && pos < len && len <= 0x7fffffffU)
  _ensures(return >= 1U && return <= 4U && pos + return <= len)
{
  uint8_t c = src[pos];
  uint8_t n1 = (pos + 1U < len) ? src[pos + 1U] : 0;
  uint8_t n2 = (pos + 2U < len) ? src[pos + 2U] : 0;
  uint8_t n3 = (pos + 3U < len) ? src[pos + 3U] : 0;

  /* Dispatch on the first byte: most punctuators are a lone `(`, `)`, `;`, `,` or `{`. */
  switch (c) {
    case '=':
      if (n1 == '=') return n2 == '=' ? 3U : 2U;
      return n1 == '>' ? 2U : 1U;
    case '!':
      if (n1 == '=') return n2 == '=' ? 3U : 2U;
      return 1U;
    case '>':
      if (n1 == '>') {
        if (n2 == '>') return n3 == '=' ? 4U : 3U;
        return n2 == '=' ? 3U : 2U;
      }
      return n1 == '=' ? 2U : 1U;
    case '<':
      if (n1 == '<') return n2 == '=' ? 3U : 2U;
      return n1 == '=' ? 2U : 1U;
    case '*':
      if (n1 == '*') return n2 == '=' ? 3U : 2U;
      return n1 == '=' ? 2U : 1U;
    case '&':
      if (n1 == '&') return n2 == '=' ? 3U : 2U;
      return n1 == '=' ? 2U : 1U;
    case '|':
      if (n1 == '|') return n2 == '=' ? 3U : 2U;
      return n1 == '=' ? 2U : 1U;
    case '?':
      if (n1 == '?') return n2 == '=' ? 3U : 2U;
      return (n1 == '.' && !is_digit(n2)) ? 2U : 1U;
    case '.':
      return (n1 == '.' && n2 == '.') ? 3U : 1U;
    case '+':
      return (n1 == '+' || n1 == '=') ? 2U : 1U;
    case '-':
      return (n1 == '-' || n1 == '=') ? 2U : 1U;
    case '/':
    case '%':
    case '^':
      return n1 == '=' ? 2U : 1U;
    default:
      return 1U;
  }
}

/* -------------------------------------------------------------------------
 * Dynamic Vectors with overflow-checked capacity
 * ------------------------------------------------------------------------- */

typedef struct {
  min_tok_t *items;
  uint32_t count;
  uint32_t cap;
  bool oom;
} min_tok_vec_t;

static bool tok_vec_grow(min_tok_vec_t *v) {
  if (v->oom) return false;
  uint32_t ncap = v->cap ? v->cap * 2U : 256U;
  if (ncap < v->cap || ncap > (uint32_t)(0x3FFFFFFFU / sizeof(min_tok_t))) {
    v->oom = true;
    return false;
  }
  min_tok_t *next = (min_tok_t *)realloc(v->items, (size_t)ncap * sizeof(min_tok_t));
  if (!next) {
    v->oom = true;
    return false;
  }
  v->items = next;
  v->cap = ncap;
  return true;
}

static inline bool tok_vec_push(min_tok_vec_t *v, min_tok_t t) {
  if (__builtin_expect(v->count >= v->cap, 0)) {
    if (!tok_vec_grow(v)) return false;
  }
  v->items[v->count++] = t;
  return true;
}

typedef struct {
  uint32_t *data;
  uint32_t len;
  uint32_t cap;
  uint32_t inline_buf[64];
} u32_stack_t;

static inline void u32_stack_init(u32_stack_t *s) {
  s->data = s->inline_buf;
  s->len = 0;
  s->cap = 64U;
}

static inline void u32_stack_free(u32_stack_t *s) {
  if (s->data && s->data != s->inline_buf) free(s->data);
  s->data = NULL;
  s->len = 0;
  s->cap = 0;
}

static bool u32_stack_push(u32_stack_t *s, uint32_t val) {
  if (__builtin_expect(s->len < s->cap, 1)) {
    s->data[s->len++] = val;
    return true;
  }
  uint32_t ncap = s->cap ? s->cap * 2U : 64U;
  if (ncap < s->cap || ncap > (uint32_t)(0x3FFFFFFFU / sizeof(uint32_t))) return false;
  uint32_t *next;
  if (s->data == s->inline_buf) {
    next = (uint32_t *)malloc((size_t)ncap * sizeof(uint32_t));
    if (!next) return false;
    memcpy(next, s->inline_buf, (size_t)s->len * sizeof(uint32_t));
  } else {
    next = (uint32_t *)realloc(s->data, (size_t)ncap * sizeof(uint32_t));
    if (!next) return false;
  }
  s->data = next;
  s->cap = ncap;
  s->data[s->len++] = val;
  return true;
}

static uint32_t prev_code_idx(_array const min_tok_t *toks, uint32_t i)
  _requires(toks._length >= i)
  _ensures(return == UINT32_MAX || (return < i && toks[return].kind != MT_LEGAL_COMMENT && toks[return].kind != MT_SHEBANG))
{
  while (i > 0)
    _invariant(_live(i))
    _invariant(i <= _old(i))
    _decreases(i)
  {
    i--;
    if (toks[i].kind != MT_LEGAL_COMMENT && toks[i].kind != MT_SHEBANG) return i;
  }
  return UINT32_MAX;
}

/* Helper: find last non-comment token index before `limit` in `out`, or UINT32_MAX */
static uint32_t prev_code_tok(const min_tok_vec_t *out, uint32_t limit) {
  return prev_code_idx(out->items, limit);
}

/* Helper: find last non-comment token index in `out`, or UINT32_MAX */
static uint32_t last_code_tok(const min_tok_vec_t *out) {
  return prev_code_tok(out, out->count);
}

static bool brace_starts_object_literal(const uint8_t *src, const min_tok_vec_t *out, bool had_nl) {
  uint32_t pi = last_code_tok(out);
  if (pi == UINT32_MAX) return false;
  const min_tok_t *prev = &out->items[pi];
  if (prev->kind == MT_TEMPLATE && prev->len >= 2U &&
      src[prev->start + prev->len - 2U] == '$' && src[prev->start + prev->len - 1U] == '{') {
    return true;
  }
  if (prev->kind == MT_PUNCT) {
    if (prev->len == 3U && src[prev->start] == '.' && src[prev->start + 1U] == '.' && src[prev->start + 2U] == '.') return true;
    if (prev->len == 2U && src[prev->start] == '=' && src[prev->start + 1U] == '>') return false;
    uint8_t pc = src[prev->start];
    /* A postfix update ends its expression (`n++\n { ... }` is a block after a statement); a prefix one
     * still needs its operand (`++{ a }.a`). */
    if (prev->len == 2U && (pc == '+' || pc == '-') && src[prev->start + 1U] == pc) return !is_postfix_update(prev);
    if (pc == ':') return (prev->flags & MTF_NO_STMT_START) != 0U;
    /* Every binary and assignment operator starts with one of these bytes, `**`, `>>>=` and `??=` included. */
    if (pc == '(' || pc == '[' || pc == ',' || pc == '=' || pc == '?' ||
        pc == '+' || pc == '-' || pc == '&' || pc == '|' || pc == '!' || pc == '~' ||
        pc == '*' || pc == '/' || pc == '%' || pc == '^' || pc == '<' || pc == '>') {
      return true;
    }
    return false;
  }
  if (prev->kind == MT_IDENT && (prev->flags & MTF_KEYWORD)) {
    /* `return` / `yield` followed by a line break end the statement (ASI): a block follows. */
    if (had_nl && (tok_eq(src, prev, "return", 6U) || tok_eq(src, prev, "yield", 5U))) return false;
    return tok_eq(src, prev, "return", 6U) || tok_eq(src, prev, "throw", 5U) ||
           tok_eq(src, prev, "yield", 5U) || tok_eq(src, prev, "await", 5U) ||
           tok_eq(src, prev, "default", 7U) || tok_eq(src, prev, "extends", 7U) ||
           tok_eq(src, prev, "in", 2U) || tok_eq(src, prev, "instanceof", 10U) ||
           (tok_eq(src, prev, "of", 2U) && !(prev->flags & MTF_EXPR_VALUE)) || tok_eq(src, prev, "typeof", 6U) ||
           tok_eq(src, prev, "case", 4U) || tok_eq(src, prev, "new", 3U) ||
           tok_eq(src, prev, "void", 4U) || tok_eq(src, prev, "delete", 6U);
  }
  return false;
}

/* True when a `{` that comes next opens the body of a function expression: `function [*] [name] (...)` stands
 * before it, with the `function` (or its `async`) where an operand is expected. The `}` of that body ends an
 * operand, so a `/` after it divides. */
static bool brace_opens_function_expr_body(const uint8_t *src, const min_tok_vec_t *out) {
  uint32_t i = last_code_tok(out);
  if (i == UINT32_MAX || !is_punct_ch(src, &out->items[i], ')')) return false;
  uint32_t depth = 1U;
  while (depth > 0U) {
    i = prev_code_tok(out, i);
    if (i == UINT32_MAX) return false;
    if (is_punct_ch(src, &out->items[i], ')')) depth++;
    else if (is_punct_ch(src, &out->items[i], '(')) depth--;
  }
  i = prev_code_tok(out, i);
  if (i == UINT32_MAX) return false;
  if (out->items[i].kind == MT_IDENT && !tok_eq(src, &out->items[i], "function", 8U)) i = prev_code_tok(out, i); /* name */
  if (i != UINT32_MAX && is_punct_ch(src, &out->items[i], '*')) i = prev_code_tok(out, i);
  if (i == UINT32_MAX || out->items[i].kind != MT_IDENT || (out->items[i].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) ||
      !tok_eq(src, &out->items[i], "function", 8U)) return false;
  uint32_t first = i;
  uint32_t a = prev_code_tok(out, i);
  if (a != UINT32_MAX && out->items[a].kind == MT_IDENT && !(out->items[a].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) &&
      tok_eq(src, &out->items[a], "async", 5U) && !(out->items[i].flags & MTF_HAD_NL)) first = a;
  uint32_t b = prev_code_tok(out, first);
  if (b == UINT32_MAX) return false;
  const min_tok_t *pv = &out->items[b];
  if (pv->kind == MT_TEMPLATE) {
    return pv->len >= 2U && src[pv->start + pv->len - 2U] == '$' && src[pv->start + pv->len - 1U] == '{';
  }
  if (pv->kind == MT_IDENT) {
    if (pv->flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) return false;
    if (tok_eq(src, pv, "typeof", 6U) || tok_eq(src, pv, "void", 4U) || tok_eq(src, pv, "new", 3U) ||
        tok_eq(src, pv, "delete", 6U) || tok_eq(src, pv, "in", 2U) || tok_eq(src, pv, "instanceof", 10U) ||
        tok_eq(src, pv, "case", 4U)) return true;
    /* The `of` of `for (x of ...)`; a plain name `of` ends an operand. */
    if (tok_eq(src, pv, "of", 2U)) return (pv->flags & MTF_EXPR_VALUE) == 0U;
    /* `await` as the operator takes its operand from the next line too. */
    if (tok_eq(src, pv, "await", 5U)) return (pv->flags & MTF_EXPR_VALUE) == 0U || !(out->items[first].flags & MTF_HAD_NL);
    /* A line break after `return` or `yield` ends the statement: a declaration follows. */
    if (out->items[first].flags & MTF_HAD_NL) return false;
    return tok_eq(src, pv, "return", 6U) || tok_eq(src, pv, "throw", 5U) || tok_eq(src, pv, "yield", 5U);
  }
  if (pv->kind != MT_PUNCT) return false;
  uint8_t c = src[pv->start];
  if (pv->len == 1U) {
    if (c == ':') return (pv->flags & MTF_NO_STMT_START) != 0U && !(pv->flags & MTF_CASE_COLON);
    return c == '=' || c == '(' || c == '[' || c == ',' || c == '?' || c == '!' || c == '+' || c == '-' || c == '*' ||
           c == '%' || c == '&' || c == '|' || c == '^' || c == '~' || c == '<' || c == '>' || c == '/';
  }
  if (pv->len == 2U && (c == '+' || c == '-') && src[pv->start + 1U] == c) return false;
  if (pv->len == 2U && c == '?' && src[pv->start + 1U] == '.') return false;
  return true;
}

static bool token_starts_class_expr(const uint8_t *src, const min_tok_vec_t *out, bool colon_expr, bool had_nl) {
  uint32_t pi = last_code_tok(out);
  if (pi == UINT32_MAX) return false;
  const min_tok_t *pp = &out->items[pi];
  if (pp->kind == MT_TEMPLATE && pp->len >= 2U &&
      src[pp->start + pp->len - 2U] == '$' && src[pp->start + pp->len - 1U] == '{') {
    return true;
  }
  if (pp->kind == MT_PUNCT) {
    if (pp->len == 3U && src[pp->start] == '.' && src[pp->start + 1U] == '.' && src[pp->start + 2U] == '.') return true;
    if (pp->len == 2U && (src[pp->start] == '+' || src[pp->start] == '-') && src[pp->start + 1U] == src[pp->start]) return false;
    uint8_t pc = src[pp->start];
    if (pc == ':') return colon_expr;
    return (pc == '(' || pc == '[' || pc == ',' || pc == '=' || pc == '?' ||
            pc == '+' || pc == '-' || pc == '*' || pc == '/' || pc == '%' ||
            pc == '<' || pc == '>' || pc == '^' || pc == '&' || pc == '|' ||
            pc == '!' || pc == '~');
  }
  if (pp->kind == MT_IDENT && !(pp->flags & MTF_PROP_ACCESS)) {
    if (tok_eq(src, pp, "extends", 7U)) return true;
    if (pp->flags & MTF_KEYWORD) {
      if (had_nl && (tok_eq(src, pp, "return", 6U) || tok_eq(src, pp, "throw", 5U) ||
                     tok_eq(src, pp, "yield", 5U))) {
        return false;
      }
      return tok_eq(src, pp, "return", 6U) || tok_eq(src, pp, "throw", 5U) ||
             tok_eq(src, pp, "yield", 5U) || tok_eq(src, pp, "await", 5U) ||
             tok_eq(src, pp, "in", 2U) || tok_eq(src, pp, "instanceof", 10U) || tok_eq(src, pp, "case", 4U) ||
             tok_eq(src, pp, "of", 2U) || tok_eq(src, pp, "typeof", 6U) ||
             tok_eq(src, pp, "new", 3U) || tok_eq(src, pp, "void", 4U) ||
             tok_eq(src, pp, "delete", 6U);
    }
  }
  return false;
}

/* -------------------------------------------------------------------------
 * Function contexts of the tokenizer
 *
 * `await` is an operator only in async functions and module code, and `yield` only in generators; an
 * arrow function is async only with its own `async` keyword and is never a generator. Elsewhere in a
 * sloppy script both are plain identifiers, and the tokenizer must know which one it reads to tell a
 * regex from a division after it, a postfix `++` from a prefix one and a block from an object literal.
 *
 * The tokenizer keeps a stack of the functions it is inside. An entry packs the kind (async, generator,
 * arrow), the state and a nesting level:
 *   - PARAMS: the parameters of a function or method head; level is the depth of its `(`. Parameters
 *     follow the function being defined (`await` is reserved in an async function's parameters).
 *   - PENDING: the head is complete and the next token decides: a `{` opens the body; for an arrow any
 *     other token starts a concise body; for anything else the guess was wrong and the entry is dropped.
 *   - BRACE: a body in braces; level is the brace depth inside its `{`.
 *   - CONCISE: a concise arrow body; level is the total bracket nesting where it starts. It ends at a
 *     closer below that level, at a `,` or `;` on it, at a `:` of a conditional opened before the arrow,
 *     and at a line break where automatic semicolon insertion ends the expression.
 * Arrow parameters are read before the `=>` shows that they are parameters, so they keep the enclosing
 * context; that only differs in code that is an early error anyway.
 * ------------------------------------------------------------------------- */

#define MIN_CTX_ASYNC   1U
#define MIN_CTX_GEN     2U
#define MIN_CTX_ARROW   4U
#define MIN_CTX_KIND_MASK 7U
#define MIN_CTX_PARAMS  (0U << 3)
#define MIN_CTX_PENDING (1U << 3)
#define MIN_CTX_BRACE   (2U << 3)
#define MIN_CTX_CONCISE (3U << 3)
#define MIN_CTX_STATE_MASK (3U << 3)
#define MIN_CTX_LEVEL_SHIFT 5U
#define MIN_CTX_PACK(kind, state, level) ((kind) | (state) | ((level) << MIN_CTX_LEVEL_SHIFT))
#define MIN_CTX_LEVEL(e) ((e) >> MIN_CTX_LEVEL_SHIFT)

/* Kinds of an entry of the tokenizer's brace stack. */
#define MIN_BRACE_BLOCK      0U
#define MIN_BRACE_OBJECT     1U
#define MIN_BRACE_CLASS_EXPR 2U
#define MIN_BRACE_CLASS_DECL 3U

static inline bool tok_is_plain_word(_array const uint8_t *src, const min_tok_t *t, _array const char *s, uint32_t slen)
  _requires(slen > 0U && s._length >= slen && t->start <= src._length && t->len <= src._length - t->start)
  _ensures(return ==> (t->kind == MT_IDENT && (t->flags & (MTF_PROP_ACCESS | MTF_HAS_ESCAPE)) == 0U && t->len == slen))
{
  return t->kind == MT_IDENT && (t->flags & (MTF_PROP_ACCESS | MTF_HAS_ESCAPE)) == 0U && tok_eq(src, t, s, slen);
}

static inline bool tok_at_is_plain_word(_array const uint8_t *src, _array const min_tok_t *toks, uint32_t idx, _array const char *s, uint32_t slen)
  _requires(idx < toks._length && slen > 0U && s._length >= slen && toks[idx].start <= src._length && toks[idx].len <= src._length - toks[idx].start)
  _ensures(return ==> (toks[idx].kind == MT_IDENT && (toks[idx].flags & (MTF_PROP_ACCESS | MTF_HAS_ESCAPE)) == 0U && toks[idx].len == slen))
{
  if (toks[idx].kind != MT_IDENT) return false;
  if ((toks[idx].flags & (MTF_PROP_ACCESS | MTF_HAS_ESCAPE)) != 0U) return false;
  if (toks[idx].len != slen) return false;
  return memcmp(src + toks[idx].start, s, slen) == 0;
}

/* Kind bits (MIN_CTX_ASYNC, MIN_CTX_GEN) of the function whose head `[async] function [*] [name] (` ends
 * at the last token of `toks[0..count)`, or UINT32_MAX when the `(` about to be read opens no such head. */
static uint32_t function_keyword_head_kind_arr(_array const uint8_t *src, _array const min_tok_t *toks, uint32_t count)
  _requires(count <= toks._length && count <= 0x7fffffffU)
  _requires(_forall(uint32_t j, j < count ==> (toks[j].start <= src._length && toks[j].len <= src._length - toks[j].start)))
  _ensures(return == UINT32_MAX || return <= (MIN_CTX_ASYNC + MIN_CTX_GEN))
  _ensures(count == 0U ==> return == UINT32_MAX)
{
  uint32_t p = prev_code_idx(toks, count);
  if (p == UINT32_MAX) return UINT32_MAX;
  uint32_t kind = 0U;
  if (toks[p].kind == MT_IDENT && !tok_at_is_plain_word(src, toks, p, "function", 8U)) {
    if ((toks[p].flags & MTF_PROP_ACCESS) != 0U) return UINT32_MAX;
    p = prev_code_idx(toks, p);
    if (p == UINT32_MAX) return UINT32_MAX;
  }
  if (toks[p].kind == MT_PUNCT && toks[p].len == 1U && toks[p].first_ch == '*') {
    kind = MIN_CTX_GEN;
    p = prev_code_idx(toks, p);
    if (p == UINT32_MAX) return UINT32_MAX;
  }
  if (!tok_at_is_plain_word(src, toks, p, "function", 8U)) return UINT32_MAX;
  uint32_t a = prev_code_idx(toks, p);
  if (a != UINT32_MAX && tok_at_is_plain_word(src, toks, a, "async", 5U) &&
      (toks[p].flags & MTF_HAD_NL) == 0U) {
    kind = kind + MIN_CTX_ASYNC;
  }
  return kind;
}

static uint32_t function_keyword_head_kind(const uint8_t *src, const min_tok_vec_t *out) {
  return function_keyword_head_kind_arr(src, out->items, out->count);
}

/* Kind bits of the method whose head `[static] [async] [*] [get|set] key (` ends at the last token of
 * `toks[0..count)`, or UINT32_MAX. Only called for a `(` directly inside an object literal or a class body. */
static uint32_t method_head_kind_arr(_array const uint8_t *src, _array const min_tok_t *toks, uint32_t count, bool in_class)
  _requires(count <= toks._length && count <= 0x7fffffffU)
  _requires(_forall(uint32_t j, j < count ==> (toks[j].start <= src._length && toks[j].len <= src._length - toks[j].start)))
  _ensures(return == UINT32_MAX || return <= (MIN_CTX_ASYNC + MIN_CTX_GEN))
  _ensures(count < 2U ==> return == UINT32_MAX)
{
  uint32_t key = prev_code_idx(toks, count);
  if (key == UINT32_MAX) return UINT32_MAX;
  if (toks[key].kind == MT_IDENT) {
    if ((toks[key].flags & MTF_PROP_ACCESS) != 0U) return UINT32_MAX;
  } else if (toks[key].kind == MT_STRING || toks[key].kind == MT_NUMBER) {
    /* a literal key */
  } else if (toks[key].kind == MT_PUNCT && toks[key].len == 1U && toks[key].first_ch == ']') {
    uint32_t depth = 0U;
    for (;;)
      _invariant(_live(key) && _live(depth))
      _invariant(key < count && depth <= count - key)
      _decreases(key)
    {
      if (toks[key].kind == MT_PUNCT && toks[key].len == 1U)
        _ensures(depth <= (count - key) + 1U)
      {
        if (toks[key].first_ch == ']') {
          depth++;
        } else if (toks[key].first_ch == '[' && depth > 0U) {
          depth--;
          if (depth == 0U) break;
        }
      }
      if (key == 0U) return UINT32_MAX;
      key--;
    }
  } else {
    return UINT32_MAX;
  }
  uint32_t kind = 0U;
  uint32_t first = key;
  uint32_t q = prev_code_idx(toks, key);
  if (q != UINT32_MAX && toks[q].kind == MT_PUNCT && toks[q].len == 1U && toks[q].first_ch == '*')
    _ensures((q == UINT32_MAX || q < count) && (count < 2U ==> q == UINT32_MAX) && first < count && kind <= MIN_CTX_GEN && toks._length >= count)
  {
    kind = MIN_CTX_GEN;
    first = q;
    q = prev_code_idx(toks, q);
  }
  if (q != UINT32_MAX && tok_at_is_plain_word(src, toks, q, "async", 5U) &&
      (toks[first].flags & MTF_HAD_NL) == 0U)
    _ensures((q == UINT32_MAX || q < count) && (count < 2U ==> q == UINT32_MAX) && first < count && kind <= (MIN_CTX_ASYNC + MIN_CTX_GEN) && toks._length >= count)
  {
    kind = kind + MIN_CTX_ASYNC;
    first = q;
    q = prev_code_idx(toks, q);
  }
  if (q == UINT32_MAX) return UINT32_MAX;
  if ((toks[q].kind == MT_PUNCT && toks[q].len == 1U && (toks[q].first_ch == '{' || toks[q].first_ch == ',')) ||
      tok_at_is_plain_word(src, toks, q, "get", 3U) || tok_at_is_plain_word(src, toks, q, "set", 3U)) {
    return kind;
  }
  if (in_class) {
    if ((toks[q].kind == MT_PUNCT && toks[q].len == 1U && (toks[q].first_ch == ';' || toks[q].first_ch == '}')) ||
        tok_at_is_plain_word(src, toks, q, "static", 6U)) {
      return kind;
    }
    /* After a field whose initializer ends at a line break (`x = 1\n m() {}`). */
    if ((toks[first].flags & MTF_HAD_NL) != 0U && (toks[q].flags & MTF_EXPR_VALUE) != 0U) return kind;
    /* After a field without an initializer whose name is a keyword (`return\n m() {}`). */
    if ((toks[first].flags & MTF_HAD_NL) != 0U && toks[q].kind == MT_IDENT) return kind;
  }
  return UINT32_MAX;
}

static uint32_t method_head_kind(const uint8_t *src, const min_tok_vec_t *out, bool in_class) {
  return method_head_kind_arr(src, out->items, out->count, in_class);
}

/* `await` or `yield` where the tokenizer found it to be an operator (elsewhere it is a plain name). */
static inline bool is_operator_await_yield(_array const uint8_t *src, const min_tok_t *t)
  _requires(t->start <= src._length && t->len <= src._length - t->start)
  _ensures(return ==> (t->kind == MT_IDENT && (t->flags & MTF_KEYWORD) != 0U && t->len == 5U))
{
  return t->kind == MT_IDENT && (t->flags & MTF_KEYWORD) != 0U &&
         (tok_eq(src, t, "await", 5U) || tok_eq(src, t, "yield", 5U));
}

/* -------------------------------------------------------------------------
 * Pass 1: Tokenize JS source with exact regex/template/newline/object-brace tracking
 * ------------------------------------------------------------------------- */

static bool tokenize_js(const uint8_t *src, uint32_t len, uint32_t opt_flags, min_tok_vec_t *out) {
  /* Pre-reserve token vector to eliminate realloc churn on typical JS inputs */
  uint32_t init_cap = len / 3U + 64U;
  if (init_cap <= (uint32_t)(0x3FFFFFFFU / sizeof(min_tok_t))) {
    min_tok_t *pre = (min_tok_t *)malloc((size_t)init_cap * sizeof(min_tok_t));
    if (pre) { out->items = pre; out->cap = init_cap; }
  }
  uint32_t pos = 0;
  bool regex_allowed = true;
  uint8_t next_paren_is_ctrl = 0;

  u32_stack_t paren_ctrl;   u32_stack_init(&paren_ctrl);
  u32_stack_t paren_open;   u32_stack_init(&paren_open);
  u32_stack_t tmpl_braces;  u32_stack_init(&tmpl_braces);
  u32_stack_t brace_is_obj; u32_stack_init(&brace_is_obj);
  u32_stack_t brace_cls_eq; u32_stack_init(&brace_cls_eq);
  u32_stack_t brace_open;   u32_stack_init(&brace_open);
  u32_stack_t brace_fn_expr; u32_stack_init(&brace_fn_expr); /* 1 for the body of a function expression */
  uint32_t brace_depth = 0;
  uint32_t bracket_depth = 0U;
  /* Nesting of braces, brackets and template substitutions together. A control paren records it when it
   * opens: a `for` head's `of` or `;` belongs to the head only at that very level, never inside a
   * `${...}` or a bracket nested in it, where `of` can only be an identifier. */
#define MIN_HEAD_LEVEL() (brace_depth + bracket_depth + (uint32_t)tmpl_braces.len)
  u32_stack_t tern_stk; u32_stack_init(&tern_stk);
  bool last_colon_ternary = false;
  u32_stack_t cls_paren; u32_stack_init(&cls_paren);
  u32_stack_t cls_brace; u32_stack_init(&cls_brace);
  u32_stack_t cls_brack; u32_stack_init(&cls_brack);
  u32_stack_t cls_expr;  u32_stack_init(&cls_expr);
  /* MIN_NESTING() inside each open brace: a token is directly in the innermost brace when they match. */
  u32_stack_t brace_nest; u32_stack_init(&brace_nest);
  /* Functions the tokenizer is inside (see "Function contexts of the tokenizer"). `fn_tern` holds, for a
   * concise arrow body, the count of open conditionals at its level when it started. */
  u32_stack_t fn_ctx; u32_stack_init(&fn_ctx);
  u32_stack_t fn_tern; u32_stack_init(&fn_tern);
  /* MIN_NESTING() of every `var`/`let` declaration still open, innermost last: a name after a `,` on that
   * very level is a declared one. */
  u32_stack_t decl_nest; u32_stack_init(&decl_nest);
  const bool is_module = (opt_flags & TMT_MIN_MODULE) != 0U;
  uint32_t last_closed_paren_open = UINT32_MAX;
  uint32_t last_closed_obj_open = UINT32_MAX;
  bool had_nl_since_code = false;
  bool ok = true;
  if (!u32_stack_push(&tern_stk, 0U)) { ok = false; goto cleanup; }
#define MIN_NESTING() (brace_depth + bracket_depth + (uint32_t)tmpl_braces.len + (uint32_t)paren_open.len)
#define MIN_DIRECTLY_IN_BRACE() (brace_nest.len > 0U && brace_nest.data[brace_nest.len - 1U] == MIN_NESTING())
#define MIN_CTX_TOP() (fn_ctx.data[fn_ctx.len - 1U])
#define MIN_CTX_POP() do { fn_ctx.len--; fn_tern.len--; } while (0)
  /* Ends the bodies and parameter lists that a closing token has just left. */
#define MIN_CTX_UNWIND(nesting) do { \
    while (fn_ctx.len > 0U) { \
      uint32_t e_ = MIN_CTX_TOP(), st_ = e_ & MIN_CTX_STATE_MASK; \
      if (st_ == MIN_CTX_CONCISE && MIN_CTX_LEVEL(e_) > (nesting)) { MIN_CTX_POP(); continue; } \
      if (st_ == MIN_CTX_BRACE && MIN_CTX_LEVEL(e_) > brace_depth) { MIN_CTX_POP(); continue; } \
      if (st_ == MIN_CTX_PARAMS && MIN_CTX_LEVEL(e_) > (uint32_t)paren_open.len) { \
        fn_ctx.data[fn_ctx.len - 1U] = (e_ & ~MIN_CTX_STATE_MASK) | MIN_CTX_PENDING; \
      } \
      break; \
    } \
  } while (0)

  if (is_utf8_bom(src, len, 0)) pos = 3U;

  if (pos + 1U < len && src[pos] == '#' && src[pos + 1U] == '!') {
    uint32_t s = pos;
    pos = scan_line_comment_end(src, len, pos + 2U);
    min_tok_t t = { s, pos - s, -1, 0, MT_SHEBANG, '#' };
    if (!tok_vec_push(out, t)) { ok = false; goto cleanup; }
  }

  while (pos < len) {
    bool had_nl = false;

    while (pos < len) {
      uint8_t c = src[pos];
      if (__builtin_expect(c > ' ' && c < 0x80U && c != '/', 1)) {
        /* Annex B HTML comments are single-line comments in scripts. The closing
         * spelling is also a valid postfix decrement and comparison within a line. */
        if (!(opt_flags & TMT_MIN_MODULE) &&
            ((c == '<' && len - pos >= 4U && memcmp(src + pos, "<!--", 4U) == 0) ||
             (c == '-' && len - pos >= 3U && memcmp(src + pos, "-->", 3U) == 0 &&
              (had_nl || had_nl_since_code || last_code_tok(out) == UINT32_MAX)))) {
          pos = scan_line_comment_end(src, len, pos + 3U);
          continue;
        }
        break;
      }
      if (is_ws_non_nl(c) || is_nl(c)) {
        if (__builtin_expect(c == ' ' && (pos + 1U >= len || src[pos + 1U] > ' '), 1)) {
          pos++;
          continue;
        }
#if defined(TMT_HAS_NEON_SCAN) || defined(TMT_HAS_SSE2_SCAN)
        if (pos + 16U <= len) {
          unsigned run = tmt_space_run(src + pos, &had_nl);
          if (run > 0U) {
            pos += run;
            continue;
          }
        }
#endif
        if (is_nl(c)) had_nl = true;
        pos++;
        continue;
      }
      if (c >= 0x80U) {
        uint32_t uw = min_uni_ws_len(src, len, pos);
        if (uw > 0U) {
          if (uw == 3U && is_utf8_ls_ps(src, len, pos)) had_nl = true;
          pos += uw;
          continue;
        }
        break;
      }
      if (c == '/' && pos + 1U < len) {
        if (src[pos + 1U] == '/') {
          pos = scan_line_comment_end(src, len, pos + 2U);
          continue;
        }
        if (src[pos + 1U] == '*') {
          uint32_t cs = pos;
          bool c_nl = false;
          uint32_t ce = scan_block_comment_end(src, len, pos + 2U, &c_nl);
          if (c_nl) had_nl = true;
          if ((opt_flags & TMT_MIN_KEEP_LEGAL) && is_legal_comment(src, cs, ce)) {
            if (had_nl) had_nl_since_code = true;
            min_tok_t lt = { cs, ce - cs, -1, had_nl ? MTF_HAD_NL : 0, MT_LEGAL_COMMENT, '/' };
            if (!tok_vec_push(out, lt)) { ok = false; goto cleanup; }
            had_nl = false;
          }
          pos = ce;
          continue;
        }
      }
      break;
    }

    if (pos >= len) break;
    bool code_had_nl = had_nl || had_nl_since_code;
    had_nl_since_code = false;

    uint8_t c = src[pos];
    /* A line break in front of, or inside, a kept legal comment counts for the code token after it too:
     * everything that asks "does this token start a new line" must see through the comment. */
    uint16_t flags = code_had_nl ? MTF_HAD_NL : 0;

    if (fn_ctx.len > 0U) {
      uint32_t e = MIN_CTX_TOP();
      if ((e & MIN_CTX_STATE_MASK) == MIN_CTX_PENDING) {
        if (c == '{') {
          fn_ctx.data[fn_ctx.len - 1U] = MIN_CTX_PACK(e & MIN_CTX_KIND_MASK, MIN_CTX_BRACE, brace_depth + 1U);
        } else if (e & MIN_CTX_ARROW) {
          fn_ctx.data[fn_ctx.len - 1U] = MIN_CTX_PACK(e & MIN_CTX_KIND_MASK, MIN_CTX_CONCISE, MIN_NESTING());
          fn_tern.data[fn_tern.len - 1U] = tern_stk.len > 0U ? (tern_stk.data[tern_stk.len - 1U] & MIN_TERN_COUNT_MASK) : 0U;
        } else {
          MIN_CTX_POP();
        }
      } else if (code_had_nl && (e & MIN_CTX_STATE_MASK) == MIN_CTX_CONCISE) {
        /* A line break ends a concise arrow body when the next token cannot continue its expression. */
        uint32_t pi = last_code_tok(out);
        const min_tok_t *pt = pi != UINT32_MAX ? &out->items[pi] : NULL;
        bool prev_ends = pt != NULL && ((pt->flags & MTF_EXPR_VALUE) != 0U || is_punct_ch(src, pt, '}'));
        bool next_starts = c == '{' || c == '\'' || c == '"' || is_digit(c) ||
                           ((c == '+' || c == '-') && pos + 1U < len && src[pos + 1U] == c);
        if (!next_starts && is_ident_start_at(src, len, pos)) {
          bool esc_ = false;
          uint32_t we = scan_ident_end(src, len, pos, &esc_);
          next_starts = !((we - pos == 2U && memcmp(src + pos, "in", 2U) == 0) ||
                          (we - pos == 10U && memcmp(src + pos, "instanceof", 10U) == 0));
        }
        if (prev_ends && next_starts) {
          uint32_t nest = MIN_NESTING();
          while (fn_ctx.len > 0U && (MIN_CTX_TOP() & MIN_CTX_STATE_MASK) == MIN_CTX_CONCISE &&
                 MIN_CTX_LEVEL(MIN_CTX_TOP()) >= nest) {
            MIN_CTX_POP();
          }
        }
      }
    }

    /* A declaration ends at a `;` on its level, at a closer below it, and at a line break after which the next
     * token cannot continue it. */
    while (decl_nest.len > 0U && decl_nest.data[decl_nest.len - 1U] > MIN_NESTING()) decl_nest.len--;
    if (code_had_nl && out->count > 0U) {
      const uint32_t pi = last_code_tok(out);
      const min_tok_t *pt = pi != UINT32_MAX ? &out->items[pi] : NULL;
      const bool complete = pt != NULL && (pt->kind == MT_IDENT || pt->kind == MT_STRING) &&
                            (pt->flags & MTF_STMT_COMPLETE) != 0U;
      if (complete && c == '/') regex_allowed = true;
      if (decl_nest.len > 0U && decl_nest.data[decl_nest.len - 1U] == MIN_NESTING() && pt != NULL) {
        const bool prev_ends = (pt->flags & MTF_EXPR_VALUE) != 0U || is_punct_ch(src, pt, '}');
        bool next_starts = c == '{' || c == '\'' || c == '"' || is_digit(c) ||
                           (complete && c != ',' && c != ';' && c != '=') ||
                           ((c == '+' || c == '-') && pos + 1U < len && src[pos + 1U] == c);
        if (!next_starts && prev_ends && is_ident_start_at(src, len, pos)) {
          bool esc_ = false;
          const uint32_t we = scan_ident_end(src, len, pos, &esc_);
          next_starts = !((we - pos == 2U && memcmp(src + pos, "in", 2U) == 0) ||
                          (we - pos == 10U && memcmp(src + pos, "instanceof", 10U) == 0));
        }
        if (prev_ends && next_starts) decl_nest.len--;
      }
    }

    /* Template tail continuation `}` closing `${ ... }` */
    if (c == '}' && tmpl_braces.len > 0 && brace_depth == tmpl_braces.data[tmpl_braces.len - 1U]) {
      uint32_t s = pos;
      pos++;
      while (pos < len) {
        uint8_t tc = src[pos];
        if (tc == '\\') {
          pos += (pos + 1U < len) ? 2U : 1U;
          continue;
        }
        if (tc == '`') {
          pos++;
          tmpl_braces.len--;
          break;
        }
        if (tc == '$' && pos + 1U < len && src[pos + 1U] == '{') {
          pos += 2U;
          break;
        }
        pos++;
      }
      min_tok_t t = { s, pos - s, -1, flags | MTF_EXPR_VALUE, MT_TEMPLATE, c };
      if (!tok_vec_push(out, t)) { ok = false; goto cleanup; }
      /* The chunk closes the substitution, whether or not it opens another one. */
      MIN_CTX_UNWIND(MIN_NESTING() - (src[pos - 1U] == '{' ? 1U : 0U));
      regex_allowed = (src[pos - 1U] == '{');
      next_paren_is_ctrl = false;
      last_closed_paren_open = UINT32_MAX;
      last_closed_obj_open = UINT32_MAX;
      continue;
    }

    /* Template literal start */
    if (c == '`') {
      uint32_t s = pos;
      pos++;
      bool opens_expr = false;
      while (pos < len) {
        uint8_t tc = src[pos];
        if (tc == '\\') {
          pos += (pos + 1U < len) ? 2U : 1U;
          continue;
        }
        if (tc == '`') {
          pos++;
          break;
        }
        if (tc == '$' && pos + 1U < len && src[pos + 1U] == '{') {
          pos += 2U;
          opens_expr = true;
          if (!u32_stack_push(&tmpl_braces, brace_depth)) { ok = false; goto cleanup; }
          break;
        }
        pos++;
      }
      min_tok_t t = { s, pos - s, -1, flags | MTF_EXPR_VALUE, MT_TEMPLATE, c };
      if (!tok_vec_push(out, t)) { ok = false; goto cleanup; }
      regex_allowed = opens_expr;
      next_paren_is_ctrl = false;
      last_closed_paren_open = UINT32_MAX;
      last_closed_obj_open = UINT32_MAX;
      continue;
    }

    /* String literal */
    if (c == '\'' || c == '"') {
      if (MIN_DIRECTLY_IN_BRACE() && brace_is_obj.data[brace_is_obj.len - 1U] >= MIN_BRACE_CLASS_EXPR &&
          code_had_nl && brace_cls_eq.data[brace_cls_eq.len - 1U] != 0U) {
        uint32_t pi = last_code_tok(out);
        if (pi != UINT32_MAX) {
          const min_tok_t *pt = &out->items[pi];
          bool pt_ends_expr = (pt->flags & MTF_EXPR_VALUE) != 0U ||
                              (pt->kind == MT_PUNCT && pt->len == 1U &&
                               (pt->first_ch == ')' || pt->first_ch == ']' || pt->first_ch == '}'));
          if (pt_ends_expr) brace_cls_eq.data[brace_cls_eq.len - 1U] = 0U;
        }
      }
      uint32_t s = pos;
      pos = scan_string_end(src, len, pos + 1U, c);
      /* `import "m"`, `import x from "m"`, `export * from "m"`: the module name ends the clause. */
      if (MIN_NESTING() == 0U && out->count > 0U) {
        const uint32_t pi = last_code_tok(out);
        if (pi != UINT32_MAX && tok_is_plain_word(src, &out->items[pi], "import", 6U)) {
          flags |= MTF_STMT_COMPLETE;
        } else if (pi != UINT32_MAX && tok_is_plain_word(src, &out->items[pi], "from", 4U)) {
          const uint32_t bi = prev_code_tok(out, pi);
          if (bi != UINT32_MAX && (out->items[bi].kind == MT_IDENT || out->items[bi].kind == MT_STRING ||
                                   is_punct_ch(src, &out->items[bi], '}') || is_punct_ch(src, &out->items[bi], '*'))) {
            flags |= MTF_STMT_COMPLETE;
          }
        }
      }
      min_tok_t t = { s, pos - s, -1, flags | MTF_EXPR_VALUE, MT_STRING, c };
      if (!tok_vec_push(out, t)) { ok = false; goto cleanup; }
      regex_allowed = false;
      next_paren_is_ctrl = false;
      last_closed_paren_open = UINT32_MAX;
      last_closed_obj_open = UINT32_MAX;
      continue;
    }

    /* Identifier or keyword */
    if (is_ident_start_at(src, len, pos) || (c == '#' && pos + 1U < len && is_ident_start_at(src, len, pos + 1U))) {
      uint32_t s = pos;
      bool has_esc = false;
      if (c == '#') pos++;
      pos = scan_ident_end(src, len, pos, &has_esc);
      uint32_t tlen = pos - s;
      if (has_esc) flags |= MTF_HAS_ESCAPE;
      uint32_t pi = last_code_tok(out);
      bool prev_dot = (pi != UINT32_MAX && out->items[pi].kind == MT_PUNCT &&
                       ((out->items[pi].len == 1 && src[out->items[pi].start] == '.') ||
                        (out->items[pi].len == 2 && src[out->items[pi].start] == '?' &&
                         src[out->items[pi].start + 1U] == '.')));
      if (prev_dot) flags |= MTF_PROP_ACCESS;
      bool is_for_of = false;
      if (__builtin_expect(!prev_dot && !has_esc && tlen == 2U && c == 'o' && src[s + 1U] == 'f' &&
                           paren_ctrl.len > 0U && (paren_ctrl.data[paren_ctrl.len - 1U] & 3U) == 2U &&
                           (paren_ctrl.data[paren_ctrl.len - 1U] >> 2) == MIN_HEAD_LEVEL(), 0)) {
        uint32_t ppi = (pi != UINT32_MAX) ? prev_code_tok(out, pi) : UINT32_MAX;
        bool ppi_is_var = (ppi != UINT32_MAX && out->items[ppi].kind == MT_IDENT &&
                           !(out->items[ppi].flags & MTF_PROP_ACCESS) && tok_eq(src, &out->items[ppi], "var", 3U));
        bool prev_decl_kw = (pi != UINT32_MAX && out->items[pi].kind == MT_IDENT &&
                             !(out->items[pi].flags & MTF_PROP_ACCESS) &&
                             (tok_eq(src, &out->items[pi], "var", 3U) || tok_eq(src, &out->items[pi], "const", 5U) ||
                              (tok_eq(src, &out->items[pi], "let", 3U) && !ppi_is_var)));
        is_for_of = (pi != UINT32_MAX && !prev_decl_kw &&
                     ((out->items[pi].flags & MTF_EXPR_VALUE) != 0U ||
                      (out->items[pi].kind == MT_PUNCT && out->items[pi].len == 1U &&
                       (out->items[pi].first_ch == '}' || out->items[pi].first_ch == ']'))));
      }
      bool in_cls_direct = (MIN_DIRECTLY_IN_BRACE() &&
                            brace_is_obj.data[brace_is_obj.len - 1U] >= MIN_BRACE_CLASS_EXPR);
      if (__builtin_expect(in_cls_direct && code_had_nl && brace_cls_eq.data[brace_cls_eq.len - 1U] != 0U && pi != UINT32_MAX, 0)) {
        const min_tok_t *pt = &out->items[pi];
        bool pt_ends_expr = (pt->flags & MTF_EXPR_VALUE) != 0U ||
                            (pt->kind == MT_PUNCT && pt->len == 1U &&
                             (pt->first_ch == ')' || pt->first_ch == ']' || pt->first_ch == '}'));
        if (pt_ends_expr &&
            !(tlen == 2U && memcmp(src + s, "in", 2U) == 0) &&
            !(tlen == 10U && memcmp(src + s, "instanceof", 10U) == 0) &&
            !(tlen == 7U && memcmp(src + s, "extends", 7U) == 0)) {
          brace_cls_eq.data[brace_cls_eq.len - 1U] = 0U;
        }
      }
      bool in_cls_elem_head = (in_cls_direct && brace_cls_eq.data[brace_cls_eq.len - 1U] == 0U);
      bool is_operator_word = false;
      if (!prev_dot && !has_esc && !in_cls_elem_head) {
        is_operator_word = is_regex_preceding_keyword(src, s, tlen);
        if (is_operator_word && tlen == 5U && (c == 'a' || c == 'y') &&
            (memcmp(src + s, "await", 5U) == 0 || memcmp(src + s, "yield", 5U) == 0)) {
          /* An operator only in an async function (or module code) and a generator respectively; elsewhere a
           * plain identifier. */
          uint32_t fk = fn_ctx.len > 0U ? (MIN_CTX_TOP() & MIN_CTX_KIND_MASK) : 0U;
          is_operator_word = c == 'a' ? (is_module || (fk & MIN_CTX_ASYNC) != 0U) : (fk & MIN_CTX_GEN) != 0U;
        }
      }
      if (is_operator_word || is_for_of) {
        flags |= MTF_KEYWORD;
        regex_allowed = true;
      } else {
        flags |= MTF_EXPR_VALUE;
        regex_allowed = false;
      }
      /* A class declaration or expression; `class` directly in an object literal or a class body is a key. */
      if (__builtin_expect(!prev_dot && !has_esc && c == 'c' && tlen == 5U && memcmp(src + s, "class", 5U) == 0, 0)) {
        bool colon_expr = (last_colon_ternary || (brace_is_obj.len > 0U && brace_is_obj.data[brace_is_obj.len - 1U] == 1U));
        bool class_is_expr = false;
        if ((class_is_expr = token_starts_class_expr(src, out, colon_expr, code_had_nl)) ||
            !(MIN_DIRECTLY_IN_BRACE() && brace_is_obj.data[brace_is_obj.len - 1U] != MIN_BRACE_BLOCK)) {
          uint32_t np = pos;
          while (np < len) {
            uint8_t nc = src[np];
            if (nc == ' ' || nc == '\t' || nc == '\n' || nc == '\r' || nc == '\f' || nc == '\v') { np++; continue; }
            if (nc >= 0x80U) {
              uint32_t uw = min_uni_ws_len(src, len, np);
              if (uw > 0U) { np += uw; continue; }
            }
            if (nc == '/' && np + 1U < len && src[np + 1U] == '/') {
              np += 2U;
              while (np < len && src[np] != '\n' && src[np] != '\r') {
                if (src[np] == 0xE2U && np + 2U < len && src[np + 1U] == 0x80U &&
                    (src[np + 2U] == 0xA8U || src[np + 2U] == 0xA9U)) break;
                np++;
              }
              continue;
            }
            if (nc == '/' && np + 1U < len && src[np + 1U] == '*') {
              np += 2U;
              while (np + 1U < len && !(src[np] == '*' && src[np + 1U] == '/')) np++;
              if (np + 1U < len) np += 2U; else np = len;
              continue;
            }
            break;
          }
          if (np < len && (src[np] == '{' || is_ident_start_at(src, len, np))) {
            if (!u32_stack_push(&cls_paren, (uint32_t)paren_ctrl.len) ||
                !u32_stack_push(&cls_brace, brace_depth) ||
                !u32_stack_push(&cls_brack, bracket_depth) ||
                !u32_stack_push(&cls_expr, class_is_expr ? 1U : 0U)) { ok = false; goto cleanup; }
          }
        }
      }
      if (__builtin_expect(!prev_dot && !has_esc && c == 'c' && tlen == 4U && memcmp(src + s, "case", 4U) == 0 && tern_stk.len > 0U, 0)) {
        tern_stk.data[tern_stk.len - 1U] |= MIN_TERN_CASE_PENDING;
      }
      if (!prev_dot && !has_esc) {
        if (next_paren_is_ctrl == 2U && c == 'a' && tlen == 5U && memcmp(src + s, "await", 5U) == 0 &&
            pi != UINT32_MAX && out->items[pi].kind == MT_IDENT && tok_eq(src, &out->items[pi], "for", 3U)) {
          next_paren_is_ctrl = 2U;
        } else if (c == 'f' && tlen == 3U && src[s + 1U] == 'o' && src[s + 2U] == 'r') {
          next_paren_is_ctrl = 2U;
        } else if ((c == 'i' || c == 'w' || c == 's' || c == 'c') && is_control_header_kw(src, s, tlen)) {
          next_paren_is_ctrl = 1U;
        } else {
          next_paren_is_ctrl = 0U;
        }
      } else {
        next_paren_is_ctrl = 0U;
      }
      if (!is_operator_word && !is_for_of && !prev_dot && !in_cls_elem_head && pi != UINT32_MAX) {
        const min_tok_t *pt = &out->items[pi];
        const bool is_in = !has_esc && ((tlen == 2U && memcmp(src + s, "in", 2U) == 0) ||
                                        (tlen == 10U && memcmp(src + s, "instanceof", 10U) == 0));
        if (!is_in && (tok_is_plain_word(src, pt, "let", 3U) || tok_is_plain_word(src, pt, "var", 3U))) {
          /* The declaration keyword is only recognized here, by the name after it. */
          flags |= MTF_STMT_COMPLETE;
          if (!u32_stack_push(&decl_nest, MIN_NESTING())) { ok = false; goto cleanup; }
        } else if (is_punct_ch(src, pt, ',') && decl_nest.len > 0U &&
                   decl_nest.data[decl_nest.len - 1U] == MIN_NESTING()) {
          flags |= MTF_STMT_COMPLETE;
        } else if (!code_had_nl && (tok_is_plain_word(src, pt, "break", 5U) || tok_is_plain_word(src, pt, "continue", 8U))) {
          flags |= MTF_STMT_COMPLETE;
        }
      }
      min_tok_t t = { s, tlen, -1, flags, MT_IDENT, c };
      if (!tok_vec_push(out, t)) { ok = false; goto cleanup; }
      last_closed_paren_open = UINT32_MAX;
      last_closed_obj_open = UINT32_MAX;
      continue;
    }

    /* Number literal */
    if (is_digit(c) || (c == '.' && pos + 1U < len && is_digit(src[pos + 1U]))) {
      if (MIN_DIRECTLY_IN_BRACE() && brace_is_obj.data[brace_is_obj.len - 1U] >= MIN_BRACE_CLASS_EXPR &&
          code_had_nl && brace_cls_eq.data[brace_cls_eq.len - 1U] != 0U) {
        uint32_t pi = last_code_tok(out);
        if (pi != UINT32_MAX) {
          const min_tok_t *pt = &out->items[pi];
          bool pt_ends_expr = (pt->flags & MTF_EXPR_VALUE) != 0U ||
                              (pt->kind == MT_PUNCT && pt->len == 1U &&
                               (pt->first_ch == ')' || pt->first_ch == ']' || pt->first_ch == '}'));
          if (pt_ends_expr) brace_cls_eq.data[brace_cls_eq.len - 1U] = 0U;
        }
      }
      uint32_t s = pos;
      bool has_dot = false;
      pos = scan_number_end(src, len, pos, &has_dot);
      if (has_dot) flags |= MTF_NUM_HAS_DOT;
      min_tok_t t = { s, pos - s, -1, flags | MTF_EXPR_VALUE, MT_NUMBER, c };
      if (!tok_vec_push(out, t)) { ok = false; goto cleanup; }
      regex_allowed = false;
      next_paren_is_ctrl = false;
      last_closed_paren_open = UINT32_MAX;
      last_closed_obj_open = UINT32_MAX;
      continue;
    }

    /* Regex literal vs division operator */
    if (c == '/' && regex_allowed) {
      uint32_t s = pos;
      pos = scan_regex_end(src, len, pos + 1U);
      min_tok_t t = { s, pos - s, -1, flags | MTF_EXPR_VALUE, MT_REGEX, '/' };
      if (!tok_vec_push(out, t)) { ok = false; goto cleanup; }
      regex_allowed = false;
      next_paren_is_ctrl = false;
      last_closed_paren_open = UINT32_MAX;
      last_closed_obj_open = UINT32_MAX;
      continue;
    }

    /* Punctuator */
    uint32_t s = pos;
    uint32_t plen = scan_punct_len(src, len, pos);
    pos += plen;

    if (plen == 2U && c == '=' && src[s + 1U] == '>') {
      /* `[async] (params) =>` or `[async] param =>`: the arrow's own `async` makes its body async. */
      uint32_t head = last_closed_paren_open;
      if (head == UINT32_MAX) {
        uint32_t pi = last_code_tok(out);
        if (pi != UINT32_MAX && out->items[pi].kind == MT_IDENT) head = pi;
      }
      uint32_t akind = MIN_CTX_ARROW;
      if (head != UINT32_MAX) {
        uint32_t ai = prev_code_tok(out, head);
        if (ai != UINT32_MAX && tok_is_plain_word(src, &out->items[ai], "async", 5U) &&
            (out->items[head].flags & MTF_HAD_NL) == 0U) {
          akind |= MIN_CTX_ASYNC;
        }
      }
      if (!u32_stack_push(&fn_ctx, MIN_CTX_PACK(akind, MIN_CTX_PENDING, 0U)) ||
          !u32_stack_push(&fn_tern, 0U)) { ok = false; goto cleanup; }
    }
    if (plen == 2U && c == '=' && src[s + 1U] == '>' && last_closed_paren_open != UINT32_MAX) {
      out->items[last_closed_paren_open].flags |= MTF_ARROW_PAREN;
    } else if (plen == 1U && c == '=' && last_closed_obj_open != UINT32_MAX) {
      out->items[last_closed_obj_open].flags |= MTF_DESTRUCT_OBJ;
    }
    uint32_t prev_closed_paren_open = last_closed_paren_open;
    last_closed_paren_open = UINT32_MAX;
    last_closed_obj_open = UINT32_MAX;

    if (plen == 1U && c == '=' && MIN_DIRECTLY_IN_BRACE() &&
        brace_is_obj.data[brace_is_obj.len - 1U] >= MIN_BRACE_CLASS_EXPR) {
      brace_cls_eq.data[brace_cls_eq.len - 1U] = 1U;
    }
    if (plen == 1U && (c == '{' || c == '[')) {
      /* `let { a } = o, b`, `var [a] = o, b`: a declaration that starts with a pattern. */
      const uint32_t pi = last_code_tok(out);
      if (pi != UINT32_MAX && !(c == '{' && code_had_nl) &&
          (tok_is_plain_word(src, &out->items[pi], "let", 3U) || tok_is_plain_word(src, &out->items[pi], "var", 3U)) &&
          !u32_stack_push(&decl_nest, MIN_NESTING())) { ok = false; goto cleanup; }
    }
    if (plen == 1U) {
      if (c == '(') {
        uint32_t head_kind = UINT32_MAX;
        uint32_t bk = brace_is_obj.len > 0U ? brace_is_obj.data[brace_is_obj.len - 1U] : MIN_BRACE_BLOCK;
        if (bk != MIN_BRACE_BLOCK && MIN_DIRECTLY_IN_BRACE() &&
            (bk == MIN_BRACE_OBJECT || brace_cls_eq.data[brace_cls_eq.len - 1U] == 0U)) {
          /* A method may be named like a statement keyword (`while() {}`): its `(` is no control head. */
          head_kind = method_head_kind(src, out, bk != MIN_BRACE_OBJECT);
          if (head_kind != UINT32_MAX) next_paren_is_ctrl = 0U;
        }
        if (head_kind == UINT32_MAX && !next_paren_is_ctrl) head_kind = function_keyword_head_kind(src, out);
        if (!u32_stack_push(&paren_ctrl, (uint32_t)next_paren_is_ctrl | (MIN_HEAD_LEVEL() << 2)) ||
            !u32_stack_push(&paren_open, out->count) ||
            !u32_stack_push(&tern_stk, 0U)) { ok = false; goto cleanup; }
        if (head_kind != UINT32_MAX &&
            (!u32_stack_push(&fn_ctx, MIN_CTX_PACK(head_kind, MIN_CTX_PARAMS, (uint32_t)paren_open.len)) ||
             !u32_stack_push(&fn_tern, 0U))) { ok = false; goto cleanup; }
        regex_allowed = true;
      } else if (c == ')') {
        bool was_ctrl = false;
        if (paren_ctrl.len > 0) was_ctrl = ((paren_ctrl.data[--paren_ctrl.len] & 3U) != 0U);
        if (paren_open.len > 0) last_closed_paren_open = paren_open.data[--paren_open.len];
        if (tern_stk.len > 1U) tern_stk.len--;
        MIN_CTX_UNWIND(MIN_NESTING());
        regex_allowed = was_ctrl;
        if (!was_ctrl) flags |= MTF_EXPR_VALUE;
      } else if (c == '{') {
        bool is_cls_expr = false;
        bool cls_was_expr = false;
        if (cls_paren.len > 0U &&
            (uint32_t)paren_ctrl.len == cls_paren.data[cls_paren.len - 1U] &&
            brace_depth == cls_brace.data[cls_brace.len - 1U] &&
            bracket_depth == cls_brack.data[cls_brack.len - 1U]) {
          bool is_fn_body = false;
          uint32_t pv_i = last_code_tok(out);
          if (pv_i != UINT32_MAX) {
            const min_tok_t *pv = &out->items[pv_i];
            if (pv->kind == MT_PUNCT && pv->len == 2U && src[pv->start] == '=' && src[pv->start + 1U] == '>') {
              is_fn_body = true;
            } else if (brace_starts_object_literal(src, out, code_had_nl)) {
              /* Object literal inside class heritage (`extends {}.constructor {}`, `extends t\`${{}}\` {}`), not the class body. */
              is_fn_body = true;
            } else if (pv->kind == MT_PUNCT && pv->len == 1U && pv->first_ch == ')' && prev_closed_paren_open != UINT32_MAX && prev_closed_paren_open > 0U) {
              uint32_t fi = prev_closed_paren_open;
              while (fi > 0U && (out->items[fi - 1U].kind == MT_LEGAL_COMMENT || out->items[fi - 1U].kind == MT_SHEBANG)) fi--;
              if (fi > 0U) {
                fi--;
                if (out->items[fi].kind == MT_IDENT && !(out->items[fi].flags & MTF_PROP_ACCESS) && tok_eq(src, &out->items[fi], "function", 8U)) is_fn_body = true;
                else if (fi > 0U && ((out->items[fi].kind == MT_IDENT) || (out->items[fi].kind == MT_PUNCT && out->items[fi].len == 1U && out->items[fi].first_ch == '*'))) {
                  uint32_t fi2 = fi;
                  while (fi2 > 0U && (out->items[fi2 - 1U].kind == MT_LEGAL_COMMENT || out->items[fi2 - 1U].kind == MT_SHEBANG)) fi2--;
                  if (fi2 > 0U) {
                    fi2--;
                    if (out->items[fi2].kind == MT_IDENT && !(out->items[fi2].flags & MTF_PROP_ACCESS) && tok_eq(src, &out->items[fi2], "function", 8U)) is_fn_body = true;
                    else if (fi2 > 0U && out->items[fi2].kind == MT_PUNCT && out->items[fi2].len == 1U && out->items[fi2].first_ch == '*') {
                      uint32_t fi3 = fi2;
                      while (fi3 > 0U && (out->items[fi3 - 1U].kind == MT_LEGAL_COMMENT || out->items[fi3 - 1U].kind == MT_SHEBANG)) fi3--;
                      if (fi3 > 0U && out->items[fi3 - 1U].kind == MT_IDENT && !(out->items[fi3 - 1U].flags & MTF_PROP_ACCESS) && tok_eq(src, &out->items[fi3 - 1U], "function", 8U)) is_fn_body = true;
                    }
                  }
                }
              }
            }
          }
          /* The body of a function or method in the class head's heritage (`extends function () {} {`). */
          if (fn_ctx.len > 0U && (MIN_CTX_TOP() & MIN_CTX_STATE_MASK) == MIN_CTX_BRACE &&
              MIN_CTX_LEVEL(MIN_CTX_TOP()) == brace_depth + 1U) {
            is_fn_body = true;
          }
          if (!is_fn_body) {
            is_cls_expr = true;
            cls_was_expr = cls_expr.data[cls_expr.len - 1U] != 0U;
            cls_paren.len--; cls_brace.len--; cls_brack.len--; cls_expr.len--;
          }
        }
        bool is_obj = !is_cls_expr && brace_starts_object_literal(src, out, code_had_nl);
        uint32_t bkind = is_obj ? MIN_BRACE_OBJECT
                       : !is_cls_expr ? MIN_BRACE_BLOCK
                       : cls_was_expr ? MIN_BRACE_CLASS_EXPR : MIN_BRACE_CLASS_DECL;
        uint32_t fn_expr_kind = 0U;
        if (bkind == MIN_BRACE_BLOCK) {
          if (brace_opens_function_expr_body(src, out)) {
            fn_expr_kind = 1U;
          } else {
            uint32_t pv_i = last_code_tok(out);
            if (pv_i != UINT32_MAX &&
                ((out->items[pv_i].kind == MT_PUNCT && out->items[pv_i].len == 2U &&
                  src[out->items[pv_i].start] == '=' && src[out->items[pv_i].start + 1U] == '>') ||
                 tok_is_plain_word(src, &out->items[pv_i], "export", 6U))) {
              fn_expr_kind = 2U;
            } else if (pv_i != UINT32_MAX && tok_is_plain_word(src, &out->items[pv_i], "with", 4U)) {
              /* `import x from "m" with { type: "json" }`: the attributes end the statement. */
              const uint32_t mi = prev_code_tok(out, pv_i);
              if (mi != UINT32_MAX && out->items[mi].kind == MT_STRING &&
                  (out->items[mi].flags & MTF_STMT_COMPLETE) != 0U) fn_expr_kind = 2U;
            }
          }
        }
        if (!u32_stack_push(&brace_fn_expr, fn_expr_kind)) { ok = false; goto cleanup; }
        if (!u32_stack_push(&brace_is_obj, bkind) ||
            !u32_stack_push(&brace_cls_eq, 0U) ||
            !u32_stack_push(&brace_open, out->count) ||
            !u32_stack_push(&tern_stk, 0U)) { ok = false; goto cleanup; }
        if (is_obj) flags |= MTF_OBJ_BRACE;
        brace_depth++;
        if (!u32_stack_push(&brace_nest, MIN_NESTING())) { ok = false; goto cleanup; }
        regex_allowed = true;
      } else if (c == '}') {
        uint32_t bkind = 0U;
        uint32_t open_idx = UINT32_MAX;
        if (brace_is_obj.len > 0) bkind = brace_is_obj.data[--brace_is_obj.len];
        if (brace_cls_eq.len > 0) brace_cls_eq.len--;
        if (brace_open.len > 0) open_idx = brace_open.data[--brace_open.len];
        uint32_t fn_expr_kind = brace_fn_expr.len > 0U ? brace_fn_expr.data[--brace_fn_expr.len] : 0U;
        bool closes_fn_expr = (fn_expr_kind == 1U);
        bool closes_arrow_body = (fn_expr_kind == 2U);
        if (tern_stk.len > 1U) tern_stk.len--;
        if (brace_depth > 0) brace_depth--;
        if (brace_nest.len > 0U) brace_nest.len--;
        /* A class head whose body never came at this level (`class` as a field name) is dropped. */
        while (cls_brace.len > 0U && cls_brace.data[cls_brace.len - 1U] > brace_depth) {
          cls_paren.len--; cls_brace.len--; cls_brack.len--; cls_expr.len--;
        }
        MIN_CTX_UNWIND(MIN_NESTING());
        if (bkind == MIN_BRACE_BLOCK && MIN_DIRECTLY_IN_BRACE() &&
            brace_is_obj.data[brace_is_obj.len - 1U] >= MIN_BRACE_CLASS_EXPR) {
          brace_cls_eq.data[brace_cls_eq.len - 1U] = 0U;
        }
        if (bkind == 1U) {
          flags |= MTF_OBJ_BRACE | MTF_EXPR_VALUE;
          last_closed_obj_open = open_idx;
          regex_allowed = false; /* `{ valueOf(){return 8} } / 2` is division, not regex! */
        } else if (bkind == MIN_BRACE_CLASS_EXPR || closes_fn_expr) {
          flags |= MTF_EXPR_VALUE;
          regex_allowed = false; /* `return class {} / 2` is division, not regex! */
        } else {
          if (closes_arrow_body) flags |= MTF_ARROW_BODY_END;
          regex_allowed = true;
        }
      } else if (c == '[') {
        if (MIN_DIRECTLY_IN_BRACE() && brace_is_obj.data[brace_is_obj.len - 1U] >= MIN_BRACE_CLASS_EXPR &&
            code_had_nl && brace_cls_eq.data[brace_cls_eq.len - 1U] != 0U) {
          uint32_t pi = last_code_tok(out);
          if (pi != UINT32_MAX) {
            const min_tok_t *pt = &out->items[pi];
            if (pt->kind == MT_PUNCT && pt->len == 2U &&
                (memcmp(src + pt->start, "++", 2U) == 0 || memcmp(src + pt->start, "--", 2U) == 0)) {
              brace_cls_eq.data[brace_cls_eq.len - 1U] = 0U;
            }
          }
        }
        bracket_depth++;
        if (!u32_stack_push(&tern_stk, 0U)) { ok = false; goto cleanup; }
        regex_allowed = true;
      } else if (c == ']') {
        if (bracket_depth > 0U) bracket_depth--;
        if (tern_stk.len > 1U) tern_stk.len--;
        MIN_CTX_UNWIND(MIN_NESTING());
        regex_allowed = false;
        flags |= MTF_EXPR_VALUE;
      } else if (c == '?') {
        if (tern_stk.len > 0U &&
            (tern_stk.data[tern_stk.len - 1U] & MIN_TERN_COUNT_MASK) != MIN_TERN_COUNT_MASK) {
          tern_stk.data[tern_stk.len - 1U]++;
        }
        regex_allowed = true;
      } else if (c == ':') {
        /* The `:` of a conditional opened before a concise arrow body ends that body. */
        while (fn_ctx.len > 0U && (MIN_CTX_TOP() & MIN_CTX_STATE_MASK) == MIN_CTX_CONCISE &&
               MIN_CTX_LEVEL(MIN_CTX_TOP()) == MIN_NESTING() && tern_stk.len > 0U &&
               (tern_stk.data[tern_stk.len - 1U] & MIN_TERN_COUNT_MASK) <= fn_tern.data[fn_tern.len - 1U]) {
          MIN_CTX_POP();
        }
        if (tern_stk.len > 0U && (tern_stk.data[tern_stk.len - 1U] & MIN_TERN_COUNT_MASK) > 0U) {
          tern_stk.data[tern_stk.len - 1U]--;
          last_colon_ternary = true;
          flags |= MTF_NO_STMT_START;
        } else {
          last_colon_ternary = false;
          if (tern_stk.len > 0U && (tern_stk.data[tern_stk.len - 1U] & MIN_TERN_CASE_PENDING) != 0U) {
            /* The first `:` outside a conditional after `case` at the same bracket level ends the clause. */
            tern_stk.data[tern_stk.len - 1U] &= MIN_TERN_COUNT_MASK;
            flags |= MTF_CASE_COLON;
          } else if (MIN_DIRECTLY_IN_BRACE() && brace_is_obj.data[brace_is_obj.len - 1U] == MIN_BRACE_BLOCK) {
            uint32_t pi = last_code_tok(out);
            if (pi != UINT32_MAX && tok_is_plain_word(src, &out->items[pi], "default", 7U)) flags |= MTF_CASE_COLON;
          }
          if (brace_is_obj.len > 0U && brace_is_obj.data[brace_is_obj.len - 1U] == 1U) {
            flags |= MTF_NO_STMT_START;
          }
        }
        regex_allowed = true;
      } else if (c == ';' || c == ',') {
        /* Either ends every concise arrow body that started at this level. */
        while (fn_ctx.len > 0U && (MIN_CTX_TOP() & MIN_CTX_STATE_MASK) == MIN_CTX_CONCISE &&
               MIN_CTX_LEVEL(MIN_CTX_TOP()) >= MIN_NESTING()) {
          MIN_CTX_POP();
        }
        if (c == ',') {
          regex_allowed = true;
        } else {
        if (decl_nest.len > 0U && decl_nest.data[decl_nest.len - 1U] == MIN_NESTING()) decl_nest.len--;
        if (MIN_DIRECTLY_IN_BRACE() && brace_is_obj.data[brace_is_obj.len - 1U] >= MIN_BRACE_CLASS_EXPR) {
          brace_cls_eq.data[brace_cls_eq.len - 1U] = 0U;
        }
        if (tern_stk.len > 0U) tern_stk.data[tern_stk.len - 1U] = 0U;
        if (paren_ctrl.len > 0U && (paren_ctrl.data[paren_ctrl.len - 1U] & 3U) == 2U &&
            (paren_ctrl.data[paren_ctrl.len - 1U] >> 2) == MIN_HEAD_LEVEL()) {
          flags |= MTF_NO_STMT_START;
        }
        last_colon_ternary = false;
        regex_allowed = true;
        }
      } else {
        regex_allowed = true;
      }
    } else if (plen == 2U && ((c == '+' && src[s + 1U] == '+') || (c == '-' && src[s + 1U] == '-'))) {
      uint32_t pi = last_code_tok(out);
      /* Postfix only right after a value on the same line; the `${` of a template is not one. */
      if (pi != UINT32_MAX && (out->items[pi].flags & MTF_EXPR_VALUE) && !code_had_nl &&
          !tmpl_opens_subst(src, &out->items[pi])) {
        regex_allowed = false;
        flags |= MTF_EXPR_VALUE;
      } else {
        regex_allowed = true;
      }
    } else {
      regex_allowed = true;
    }
    next_paren_is_ctrl = false;

    min_tok_t t = { s, plen, -1, flags, MT_PUNCT, c };
    if (!tok_vec_push(out, t)) { ok = false; goto cleanup; }
  }

cleanup:
#undef MIN_CTX_UNWIND
#undef MIN_CTX_POP
#undef MIN_CTX_TOP
#undef MIN_DIRECTLY_IN_BRACE
#undef MIN_NESTING
  u32_stack_free(&fn_ctx);
  u32_stack_free(&fn_tern);
  u32_stack_free(&decl_nest);
  u32_stack_free(&cls_expr);
  u32_stack_free(&brace_nest);
  u32_stack_free(&tern_stk);
  u32_stack_free(&cls_paren);
  u32_stack_free(&cls_brace);
  u32_stack_free(&cls_brack);
  u32_stack_free(&paren_ctrl);
  u32_stack_free(&paren_open);
  u32_stack_free(&tmpl_braces);
  u32_stack_free(&brace_is_obj);
  u32_stack_free(&brace_cls_eq);
  u32_stack_free(&brace_open);
  u32_stack_free(&brace_fn_expr);
  return ok;
}
#undef MIN_HEAD_LEVEL

/* -------------------------------------------------------------------------
 * Pass 2: O(N) Hash-Indexed Scope Analysis, Define Matching & Mangling
 * ------------------------------------------------------------------------- */

static uint64_t fnv1a_bytes(_array const uint8_t *p, uint32_t n)
  _requires(p._length >= n)
  _ensures(return != 0ULL)
{
  uint64_t h = 14695981039346656037ULL;
  for (uint32_t i = 0; i < n; i++)
    _invariant(_live(i) && _live(h))
    _invariant(i <= n)
    _decreases(n - i)
  {
    h ^= (uint64_t)p[i];
    h *= 1099511628211ULL;
  }
  return h ? h : 1ULL;
}

/* Dynamic open-addressing 64-bit hash set (O(1) insert/lookup, auto-grow). */
typedef struct {
  uint64_t *keys;
  uint32_t count;
  uint32_t cap;
} u64_set_t;

static bool u64_set_grow(u64_set_t *s) {
  uint32_t ncap = s->cap ? s->cap * 2U : 256U;
  if (ncap < s->cap || ncap > (uint32_t)(0x3FFFFFFFU / sizeof(uint64_t))) return false;
  uint64_t *nkeys = (uint64_t *)calloc(ncap, sizeof(uint64_t));
  if (!nkeys) return false;
  uint32_t mask = ncap - 1U;
  for (uint32_t i = 0; i < s->cap; i++) {
    uint64_t k = s->keys[i];
    if (k == 0) continue;
    uint32_t idx = (uint32_t)k & mask;
    while (nkeys[idx] != 0) idx = (idx + 1U) & mask;
    nkeys[idx] = k;
  }
  free(s->keys);
  s->keys = nkeys;
  s->cap = ncap;
  return true;
}

static bool u64_set_insert(u64_set_t *s, uint64_t h) {
  if (h == 0) h = 1ULL;
  if (s->count * 2U >= s->cap) {
    if (!u64_set_grow(s)) return false;
  }
  uint32_t mask = s->cap - 1U;
  uint32_t idx = (uint32_t)h & mask;
  for (;;) {
    uint64_t cur = s->keys[idx];
    if (cur == h) return true;
    if (cur == 0) {
      s->keys[idx] = h;
      s->count++;
      return true;
    }
    idx = (idx + 1U) & mask;
  }
}

static inline bool min_u64_set_probe_has(_array const uint64_t *keys, uint32_t cap, uint64_t h)
  _requires(keys._length == cap && cap > 0U)
  _ensures(return ==> _exists(uint32_t j, j < cap && keys[j] == (h ? h : 1ULL)))
{
  const uint64_t key = h ? h : 1ULL;
  const uint32_t mask = cap - 1U;
  uint32_t idx = (uint32_t)key & mask;
  if (idx >= cap) idx = 0U;
  for (uint32_t probe = 0; probe < cap; probe++)
    _invariant(_live(probe) && _live(idx) && _live(key))
    _invariant(probe <= cap && idx < cap && key == (h ? h : 1ULL) && keys._length == cap)
    _decreases(cap - probe)
  {
    const uint64_t cur = keys[idx];
    if (cur == key) return true;
    if (cur == 0ULL) return false;
    idx = (idx + 1U) & mask;
    if (idx >= cap) idx = 0U;
  }
  return false;
}

static bool u64_set_has(const u64_set_t *s, uint64_t h) {
  if (!s->keys || s->cap == 0) return false;
  return min_u64_set_probe_has(s->keys, s->cap, h);
}

/* Open-addressing hash map `(scope_id, name_hash) -> sym_idx` for O(1) declare/lookup. */
typedef struct {
  uint64_t hash;
  int32_t scope_id;
  int32_t sym_id; /* -1 = empty */
} sym_ht_slot_t;

typedef struct {
  int32_t parent;
  int32_t collision_child; /* immediate body scope that cannot redeclare this scope's bindings (default-param body, catch body) */
  bool is_function;
  bool is_default_body;
  bool deopt;
  bool taint; /* holds a direct `eval` or a `with` (or is the function whose var scope such a block shares) */
  uint32_t name_bits; /* Negative filter only. Hits still require exact comparison. */
  uint32_t next_ord;  /* O(1) amortized mangled-name cursor per scope */
  uint64_t used_mask; /* Ancestor + self bitset for first 64 precomputed mangled names */
} min_scope_t;

typedef struct {
  uint32_t name_start;
  uint32_t name_len;
  uint64_t hash;
  int32_t scope_id;
  uint32_t use_count;
  bool pinned;
  bool is_var;
  bool name_in_pool;
  char mangled[16];
  uint8_t mangled_len;
} min_sym_t;

typedef struct {
  min_scope_t *scopes;
  uint32_t scope_count;
  uint32_t scope_cap;
  min_sym_t *syms;
  uint32_t sym_count;
  uint32_t sym_cap;
  sym_ht_slot_t *sym_ht;
  uint32_t sym_ht_cap;
  uint32_t initial_ht_cap;
  uint8_t *esc_pool;
  uint32_t esc_len;
  uint32_t esc_cap;
  u64_set_t global_names;  /* all free/global names + define replacement idents */
  u64_set_t pinned_names;  /* all pinned symbol names (conservative fast conflict check) */
  u64_set_t used_mangled;  /* `(scope_id << 32) ^ name_hash` for O(1) collision check */
  min_define_hit_t *define_hits; /* Allocated only when opts->define_count > 0 */
  bool oom;
} min_scope_ctx_t;

static void scope_ctx_free(min_scope_ctx_t *sc) {
  free(sc->scopes);
  free(sc->syms);
  free(sc->sym_ht);
  free(sc->esc_pool);
  free(sc->global_names.keys);
  free(sc->pinned_names.keys);
  free(sc->used_mangled.keys);
  free(sc->define_hits);
}

static inline int min_hex_val(uint8_t c)
  _ensures(return >= -1 && return <= 15)
  _ensures((c >= 48 && c <= 57) ==> return == (int)(c - 48))
  _ensures((c >= 97 && c <= 102) ==> return == (int)(c - 87))
  _ensures((c >= 65 && c <= 70) ==> return == (int)(c - 55))
  _ensures((return == -1) == !((c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70)))
{
  if (c >= '0' && c <= '9') return (int)(c - '0');
  if (c >= 'a' && c <= 'f') return (int)(c - 'a' + 10);
  if (c >= 'A' && c <= 'F') return (int)(c - 'A' + 10);
  return -1;
}

static uint32_t min_encode_utf8(uint32_t cp, _array uint8_t out[4])
  _requires(out._length >= 4 && cp <= 0x10FFFFU)
  _ensures(return >= 1U && return <= 4U)
  _ensures((cp <= 0x7FU) ==> (return == 1U && out[0] == (uint8_t)cp))
  _ensures((cp > 0x7FU && cp <= 0x7FFU) ==> return == 2U)
  _ensures((cp > 0x7FFU && cp <= 0xFFFFU) ==> return == 3U)
  _ensures((cp > 0xFFFFU) ==> return == 4U)
{
  if (cp <= 0x7FU) {
    out[0] = (uint8_t)cp;
    return 1U;
  }
  if (cp <= 0x7FFU) {
    out[0] = (uint8_t)(0xC0U | (cp >> 6));
    out[1] = (uint8_t)(0x80U | (cp & 0x3FU));
    return 2U;
  }
  if (cp <= 0xFFFFU) {
    out[0] = (uint8_t)(0xE0U | (cp >> 12));
    out[1] = (uint8_t)(0x80U | ((cp >> 6) & 0x3FU));
    out[2] = (uint8_t)(0x80U | (cp & 0x3FU));
    return 3U;
  }
  out[0] = (uint8_t)(0xF0U | (cp >> 18));
  out[1] = (uint8_t)(0x80U | ((cp >> 12) & 0x3FU));
  out[2] = (uint8_t)(0x80U | ((cp >> 6) & 0x3FU));
  out[3] = (uint8_t)(0x80U | (cp & 0x3FU));
  return 4U;
}

/* Decode Unicode escapes (`\uXXXX` / `\u{X...}`) in identifier token `t` into `sc->esc_pool` so
 * escaped and unescaped spellings (`longV\u0061lue` and `longValue`) resolve to the exact same symbol. */
static bool min_ident_canonical(min_scope_ctx_t *sc, const uint8_t *src, const min_tok_t *t,
                                const uint8_t **out_ptr, uint32_t *out_len,
                                uint32_t *out_off, bool *out_in_pool) {
  if (__builtin_expect((t->flags & MTF_HAS_ESCAPE) == 0U, 1)) {
    *out_ptr = src + t->start;
    *out_len = t->len;
    *out_off = t->start;
    *out_in_pool = false;
    return true;
  }
  if (sc->oom) {
    *out_ptr = src + t->start;
    *out_len = t->len;
    *out_off = t->start;
    *out_in_pool = false;
    return false;
  }
  if (sc->esc_len > 0x3FFFFFFFU - t->len) {
    sc->oom = true;
    *out_ptr = src + t->start;
    *out_len = t->len;
    *out_off = t->start;
    *out_in_pool = false;
    return false;
  }
  if (sc->esc_len + t->len > sc->esc_cap) {
    uint32_t ncap = sc->esc_cap ? sc->esc_cap * 2U : 256U;
    while (ncap < sc->esc_len + t->len) {
      if (ncap > 0x1FFFFFFFU) { ncap = sc->esc_len + t->len; break; }
      ncap *= 2U;
    }
    uint8_t *np = (uint8_t *)realloc(sc->esc_pool, (size_t)ncap);
    if (!np) {
      sc->oom = true;
      *out_ptr = src + t->start;
      *out_len = t->len;
      *out_off = t->start;
      *out_in_pool = false;
      return false;
    }
    sc->esc_pool = np;
    sc->esc_cap = ncap;
  }
  uint32_t base = sc->esc_len;
  uint8_t *dst = sc->esc_pool + base;
  uint32_t dlen = 0U;
  const uint8_t *p = src + t->start;
  uint32_t n = t->len;
  uint32_t k = 0U;
  while (k < n) {
    if (p[k] == '\\' && k + 1U < n && p[k + 1U] == 'u') {
      uint32_t cp = 0U;
      if (k + 2U < n && p[k + 2U] == '{') {
        uint32_t q = k + 3U;
        if (q >= n || p[q] == '}') goto bad_escape;
        while (q < n && p[q] != '}') {
          int hv = min_hex_val(p[q]);
          if (hv < 0) goto bad_escape;
          cp = (cp << 4) | (uint32_t)hv;
          if (cp > 0x10FFFFU) goto bad_escape;
          q++;
        }
        if (q >= n || p[q] != '}') goto bad_escape;
        k = q + 1U;
      } else {
        if (k + 6U > n) goto bad_escape;
        for (uint32_t d = 0U; d < 4U; d++) {
          int hv = min_hex_val(p[k + 2U + d]);
          if (hv < 0) goto bad_escape;
          cp = (cp << 4) | (uint32_t)hv;
        }
        k += 6U;
      }
      if (cp >= 0xD800U && cp <= 0xDFFFU) goto bad_escape;
      dlen += min_encode_utf8(cp, dst + dlen);
    } else {
      dst[dlen++] = p[k++];
    }
  }
  sc->esc_len = base + dlen;
  *out_ptr = sc->esc_pool + base;
  *out_len = dlen;
  *out_off = base;
  *out_in_pool = true;
  return true;

bad_escape:
  *out_ptr = src + t->start;
  *out_len = t->len;
  *out_off = t->start;
  *out_in_pool = false;
  return false;
}

static inline const uint8_t *min_sym_name_ptr(const min_scope_ctx_t *sc, const uint8_t *src, const min_sym_t *sym) {
  return sym->name_in_pool ? (sc->esc_pool + sym->name_start) : (src + sym->name_start);
}

static inline uint64_t mix_scope_name(int32_t scope_id, uint64_t name_hash)
  _ensures(return != 0ULL)
{
  uint64_t k = ((uint64_t)(uint32_t)scope_id * 0x9E3779B97F4A7C15ULL) ^ name_hash;
  return k ? k : 1ULL;
}

static bool sym_ht_grow(min_scope_ctx_t *sc) {
  uint32_t ncap = sc->sym_ht_cap ? sc->sym_ht_cap * 2U : (sc->initial_ht_cap ? sc->initial_ht_cap : 256U);
  if (ncap < sc->sym_ht_cap || ncap > (uint32_t)(0x3FFFFFFFU / sizeof(sym_ht_slot_t))) {
    sc->oom = true;
    return false;
  }
  sym_ht_slot_t *nt = (sym_ht_slot_t *)malloc((size_t)ncap * sizeof(sym_ht_slot_t));
  if (!nt) { sc->oom = true; return false; }
  for (uint32_t i = 0; i < ncap; i++) nt[i].sym_id = -1;
  uint32_t mask = ncap - 1U;
  for (uint32_t i = 0; i < sc->sym_ht_cap; i++) {
    if (sc->sym_ht[i].sym_id < 0) continue;
    uint32_t idx = (uint32_t)mix_scope_name(sc->sym_ht[i].scope_id, sc->sym_ht[i].hash) & mask;
    while (nt[idx].sym_id >= 0) idx = (idx + 1U) & mask;
    nt[idx] = sc->sym_ht[i];
  }
  free(sc->sym_ht);
  sc->sym_ht = nt;
  sc->sym_ht_cap = ncap;
  return true;
}

static int32_t scope_push(min_scope_ctx_t *sc, int32_t parent, bool is_function) {
  if (sc->oom) return -1;
  if (sc->scope_count >= sc->scope_cap) {
    uint32_t ncap = sc->scope_cap ? sc->scope_cap * 2U : 32U;
    if (ncap < sc->scope_cap || ncap > (uint32_t)(0x3FFFFFFFU / sizeof(min_scope_t))) {
      sc->oom = true; return -1;
    }
    min_scope_t *next = (min_scope_t *)realloc(sc->scopes, (size_t)ncap * sizeof(min_scope_t));
    if (!next) { sc->oom = true; return -1; }
    sc->scopes = next;
    sc->scope_cap = ncap;
  }
  int32_t id = (int32_t)sc->scope_count++;
  sc->scopes[id].parent = parent;
  sc->scopes[id].collision_child = -1;
  sc->scopes[id].is_function = is_function;
  sc->scopes[id].is_default_body = false;
  sc->scopes[id].deopt = (parent >= 0) ? sc->scopes[parent].deopt : false;
  sc->scopes[id].taint = false;
  sc->scopes[id].name_bits = 0U;
  sc->scopes[id].next_ord = 0;
  sc->scopes[id].used_mask = 0ULL;
  return id;
}

static void scope_mark_deopt(min_scope_ctx_t *sc, int32_t sid) {
  while (sid >= 0) {
    sc->scopes[sid].deopt = true;
    int32_t cchild = sc->scopes[sid].collision_child;
    if (cchild >= 0 && sc->scopes[cchild].is_default_body) {
      sc->scopes[cchild].deopt = true;
    }
    sid = sc->scopes[sid].parent;
  }
}

static int32_t scope_nearest_fn(min_scope_ctx_t *sc, int32_t sid);

/* A direct eval may declare a `var` in the function it runs in, and a `with` puts an object in front of
 * every name in its body: mark the scope holding one and its function. */
static void scope_mark_taint(min_scope_ctx_t *sc, int32_t sid) {
  if (sid < 0) return;
  sc->scopes[sid].taint = true;
  int32_t fn = scope_nearest_fn(sc, sid);
  if (fn >= 0) sc->scopes[fn].taint = true;
}

/* True when the scope or any scope around it is tainted, wherever the eval or `with` stands in it:
 * a closure created before `eval("var undefined = 7")` still sees the new binding when it runs. */
static bool scope_chain_tainted(const min_scope_ctx_t *sc, int32_t sid) {
  for (; sid >= 0; sid = sc->scopes[sid].parent) {
    if (sc->scopes[sid].taint) return true;
  }
  return false;
}

static int32_t scope_nearest_fn(min_scope_ctx_t *sc, int32_t sid) {
  while (sid > 0 && !sc->scopes[sid].is_function) {
    sid = sc->scopes[sid].parent;
  }
  return sid;
}

static int32_t scope_find_in_one_bytes(const min_scope_ctx_t *sc, const uint8_t *src, int32_t sid,
                                       uint64_t h, const uint8_t *name_ptr, uint32_t len) {
  if (!sc->sym_ht || sc->sym_ht_cap == 0) return -1;
  uint32_t mask = sc->sym_ht_cap - 1U;
  uint32_t idx = (uint32_t)mix_scope_name(sid, h) & mask;
  for (;;) {
    int32_t sym_id = sc->sym_ht[idx].sym_id;
    if (sym_id < 0) return -1;
    if (sc->sym_ht[idx].scope_id == sid && sc->sym_ht[idx].hash == h) {
      const min_sym_t *sym = &sc->syms[sym_id];
      if (sym->name_len == len && memcmp(min_sym_name_ptr(sc, src, sym), name_ptr, len) == 0) {
        return sym_id;
      }
    }
    idx = (idx + 1U) & mask;
  }
}

static int32_t scope_declare_impl(min_scope_ctx_t *sc, const uint8_t *src, int32_t sid,
                                  const uint8_t *name_ptr, uint32_t name_off, uint32_t len,
                                  bool in_pool, bool is_var, bool pinned) {
  if (sc->oom || sid < 0) return -1;
  uint64_t h = fnv1a_bytes(name_ptr, len);
  while (is_var && sid > 0 && !sc->scopes[sid].is_function) {
    /* A var binding is hoisted, but its initializer assigns through the current
     * environment. In catch (x) { var x = value } both bindings need the same spelling. */
    int32_t shadow = scope_find_in_one_bytes(sc, src, sid, h, name_ptr, len);
    if (shadow >= 0) {
      sc->syms[shadow].pinned = true;
      pinned = true;
    }
    sid = sc->scopes[sid].parent;
  }
  /* Every non-arrow function has its own `arguments`, which no declaration made here models: a reference
   * resolved to an outer function's binding of that name (or to a `var arguments;`, which leaves the
   * arguments object in place) must not be renamed with it. Keeping every binding of the name is always
   * right, since then no occurrence of `arguments` changes. */
  if (len == 9U && memcmp(name_ptr, "arguments", 9U) == 0) pinned = true;
  /* A shorthand `{ __proto__ }` defines an own property, while the long form `{ __proto__: e }` that a
   * renamed binding would need sets the prototype instead. Keeping every binding of the name keeps every
   * shorthand (in literals and patterns alike) as written. */
  if (len == 9U && memcmp(name_ptr, "__proto__", 9U) == 0) pinned = true;

  /* Per ECMA-262, `function f(p = 1) { var p; }` binds `var p` to the parameter `p` in the parent param scope! */
  if (is_var && sc->scopes[sid].is_default_body && sc->scopes[sid].parent >= 0) {
    int32_t pexist = scope_find_in_one_bytes(sc, src, sc->scopes[sid].parent, h, name_ptr, len);
    if (pexist >= 0) {
      if (pinned) sc->syms[pexist].pinned = true;
      sc->syms[pexist].use_count++;
      return pexist;
    }
  }

  int32_t existing = scope_find_in_one_bytes(sc, src, sid, h, name_ptr, len);
  if (existing >= 0) {
    if (pinned) sc->syms[existing].pinned = true;
    sc->syms[existing].use_count++;
    return existing;
  }

  if (sc->sym_count >= sc->sym_cap) {
    uint32_t ncap = sc->sym_cap ? sc->sym_cap * 2U : 64U;
    if (ncap < sc->sym_cap || ncap > (uint32_t)(0x3FFFFFFFU / sizeof(min_sym_t))) {
      sc->oom = true; return -1;
    }
    min_sym_t *next = (min_sym_t *)realloc(sc->syms, (size_t)ncap * sizeof(min_sym_t));
    if (!next) { sc->oom = true; return -1; }
    sc->syms = next;
    sc->sym_cap = ncap;
  }
  if (sc->sym_count * 2U >= sc->sym_ht_cap) {
    if (!sym_ht_grow(sc)) return -1;
  }

  int32_t id = (int32_t)sc->sym_count++;
  min_sym_t *sym = &sc->syms[id];
  sym->name_start = name_off;
  sym->name_len = len;
  sym->hash = h;
  sym->scope_id = sid;
  sym->use_count = 1U;
  sym->pinned = pinned;
  sym->is_var = is_var;
  sym->name_in_pool = in_pool;
  sym->mangled[0] = '\0';
  sym->mangled_len = 0;

  uint32_t mask = sc->sym_ht_cap - 1U;
  uint32_t idx = (uint32_t)mix_scope_name(sid, h) & mask;
  while (sc->sym_ht[idx].sym_id >= 0) idx = (idx + 1U) & mask;
  sc->sym_ht[idx].scope_id = sid;
  sc->sym_ht[idx].hash = h;
  sc->sym_ht[idx].sym_id = id;
  sc->scopes[sid].name_bits |= 1U << (h & 31U);
  return id;
}

static int32_t scope_declare_tok(min_scope_ctx_t *sc, const uint8_t *src, int32_t sid,
                                 const min_tok_t *t, bool is_var, bool pinned) {
  const uint8_t *cptr = NULL;
  uint32_t clen = 0U, coff = 0U;
  bool in_pool = false;
  if (!min_ident_canonical(sc, src, t, &cptr, &clen, &coff, &in_pool)) {
    scope_mark_deopt(sc, sid);
    pinned = true;
  }
  int32_t id = scope_declare_impl(sc, src, sid, cptr, coff, clen, in_pool, is_var, pinned);
  /* `min_ident_canonical` may reallocate `sc->esc_pool` on later tokens, so `min_sym_name_ptr` uses `coff`, not raw `cptr`. */
  return id;
}

static int32_t scope_lookup_bytes(const min_scope_ctx_t *sc, const uint8_t *src, int32_t sid,
                                  uint64_t h, const uint8_t *name_ptr, uint32_t len) {
  if (sc->sym_count == 0) return -1;
  int32_t cur = sid;
  while (cur >= 0) {
    if (sc->scopes[cur].name_bits & (1U << (h & 31U))) {
      int32_t found = scope_find_in_one_bytes(sc, src, cur, h, name_ptr, len);
      if (found >= 0) return found;
    }
    cur = sc->scopes[cur].parent;
  }
  return -1;
}

static uint32_t encode_mangled_name(uint32_t ordinal, _array char *out)
  _requires(out._length >= 16U)
  _ensures(return >= 1U && return <= 15U && out[return] == 0)
{
  static const char FIRST[] = "etnrisoadclumfpgbhvywkxqjzETNRISOADCLUMFPGBHVYWKXQJZ_$";
  static const char REST[]  = "etnrisoadclumfpgbhvywkxqjz0123456789ETNRISOADCLUMFPGBHVYWKXQJZ_$";
  const uint32_t nfirst = 54U;
  uint32_t len = 0;
  out[len++] = FIRST[ordinal % nfirst];
  ordinal /= nfirst;
  while (ordinal > 0U && len < 15U)
    _invariant(_live(ordinal) && _live(len))
    _invariant(len >= 1U && len <= 15U)
    _decreases(15U - len)
  {
    ordinal--;
    out[len++] = REST[ordinal % 64U];
    ordinal /= 64U;
  }
  out[len] = '\0';
  return len;
}

static bool range_has_hoisted_decl(_array const uint8_t *src, _array const min_tok_t *toks, uint32_t start, uint32_t end)
  _requires(toks._length >= end && start <= end && end <= 0x7fffffffU)
  _requires(_forall(uint32_t j, (j >= start && j < end) ==> (toks[j].start <= src._length && toks[j].len <= src._length - toks[j].start)))
  _ensures(start == end ==> !return)
  _ensures(return ==> _exists(uint32_t j, j >= start && j < end && toks[j].kind == MT_IDENT && (toks[j].flags & MTF_PROP_ACCESS) == 0U))
{
  for (uint32_t i = start; i < end; i++)
    _invariant(_live(i))
    _invariant(i >= start && i <= end)
    _decreases(end - i)
  {
    if (toks[i].kind == MT_IDENT && !(toks[i].flags & MTF_PROP_ACCESS)) {
      if (tok_eq(src, &toks[i], "var", 3U) || tok_eq(src, &toks[i], "function", 8U)) {
        return true;
      }
    }
  }
  return false;
}

static uint32_t find_matching_delim(const uint8_t *src, _array const min_tok_t *toks, uint32_t count,
                                    uint32_t open_idx, uint8_t open_ch, uint8_t close_ch)
  _requires(toks._length >= count && open_idx <= count && count <= 0x7fffffffU)
  _ensures(return >= open_idx && return <= count)
{
  uint32_t depth = 0;
  for (uint32_t i = open_idx; i < count; i++)
    _invariant(_live(i) && _live(depth))
    _invariant(i >= open_idx && i <= count && depth <= i - open_idx)
    _decreases(count - i)
  {
    if (is_punct_ch(src, &toks[i], open_ch))
      _ensures(depth <= i - open_idx + 1U)
    {
      depth++;
    } else if (is_punct_ch(src, &toks[i], close_ch)) {
      if (depth == 0U) return count;
      depth--;
      if (depth == 0U) return i;
    }
  }
  return count;
}

static bool min_span_has_nl(_array const uint8_t *src, uint32_t len, uint32_t start, uint32_t end)
  _requires(src._length >= len && start <= end && end <= len && len <= 0x7fffffffU)
  _ensures(start == end ==> !return)
  _ensures(!return ==> _forall(uint32_t j, (j >= start && j < end) ==> (src[j] != 10U && src[j] != 13U)))
  _ensures(_forall(uint32_t j, (j >= start && j < end) ==> (src[j] != 10U && src[j] != 13U && src[j] != 0xE2U)) ==> !return)
  _ensures((start < end && (src[start] == 10U || src[start] == 13U)) ==> return)
{
  if (end > len) return false;
  for (uint32_t p = start; p < end; p++)
    _invariant(_live(p))
    _invariant(p >= start && p <= end)
    _invariant(_forall(uint32_t j, (j >= start && j < p) ==> (src[j] != 10U && src[j] != 13U)))
    _decreases(end - p)
  {
    uint8_t c = src[p];
    if (c == '\n' || c == '\r') return true;
    if (c == 0xE2U && end - p > 2U && src[p + 1U] == 0x80U && (src[p + 2U] == 0xA8U || src[p + 2U] == 0xA9U)) return true;
  }
  return false;
}

static bool had_nl_between(_array const uint8_t *src, uint32_t src_len,
                           _array const min_tok_t *toks, uint32_t count,
                           uint32_t prev_i, uint32_t next_i)
  _requires(src._length >= src_len && toks._length >= count && prev_i < next_i && next_i < count && src_len <= 0x7fffffffU)
  _requires(_forall(uint32_t j, j < count ==> (toks[j].start <= src_len && toks[j].len <= src_len - toks[j].start)))
  _ensures((toks[next_i].flags & MTF_HAD_NL) != 0 ==> return)
  _ensures(prev_i + 1U == next_i ==> (return == ((toks[next_i].flags & MTF_HAD_NL) != 0)))
  _ensures(return ==> ((toks[next_i].flags & MTF_HAD_NL) != 0 ||
                       _exists(uint32_t j, j > prev_i && j < next_i &&
                                           ((toks[j].flags & MTF_HAD_NL) != 0 || toks[j].kind == MT_LEGAL_COMMENT))))
  _ensures(!return ==> (toks[next_i].flags & MTF_HAD_NL) == 0)
{
  if (next_i >= count) return false;
  if ((toks[next_i].flags & MTF_HAD_NL) != 0) return true;
  for (uint32_t k = prev_i + 1U; k < next_i; k++)
    _invariant(_live(k))
    _invariant(k > prev_i && k <= next_i && next_i < count && toks._length >= count && src._length >= src_len)
    _decreases(next_i - k)
  {
    if ((toks[k].flags & MTF_HAD_NL) != 0) return true;
    if (toks[k].kind == MT_LEGAL_COMMENT)
      _ensures(k < count && toks._length >= count && src._length >= src_len)
    {
      uint32_t s = toks[k].start;
      uint32_t e = s + toks[k].len;
      if (min_span_has_nl(src, src_len, s, e)) return true;
    }
  }
  return false;
}

/* `class`, `function` or `extends` used as a keyword (not as a property or member name): the head of a
 * class or function whose body has not started yet. */
static bool is_header_keyword(_array const uint8_t *src, const min_tok_t *t)
  _requires(t->start <= src._length && t->len <= src._length - t->start)
  _ensures(return ==> (t->kind == MT_IDENT && (t->flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) == 0U))
{
  if (t->kind != MT_IDENT || (t->flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) != 0U) return false;
  return tok_eq(src, t, "class", 5U) || tok_eq(src, t, "function", 8U) || tok_eq(src, t, "extends", 7U);
}

/* True when `toks[i]` is the `extends` of a class head: `class extends` or `class Name extends`. */
static bool is_heritage_extends(_array const uint8_t *src, _array const min_tok_t *toks, uint32_t i)
  _requires(i < toks._length && i < 0x7fffffffU)
  _requires(_forall(uint32_t j, j <= i ==> (toks[j].start <= src._length && toks[j].len <= src._length - toks[j].start)))
  _ensures(return ==> (toks[i].kind == MT_IDENT && (toks[i].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) == 0U && i > 0U))
{
  if (toks[i].kind != MT_IDENT || (toks[i].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) != 0U ||
      !tok_eq(src, &toks[i], "extends", 7U)) {
    return false;
  }
  uint32_t p1 = prev_code_idx(toks, i);
  if (p1 == UINT32_MAX || toks[p1].kind != MT_IDENT) return false;
  if (is_header_keyword(src, &toks[p1])) return tok_eq(src, &toks[p1], "class", 5U);
  if ((toks[p1].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) != 0U) return false;
  uint32_t p2 = prev_code_idx(toks, p1);
  return p2 != UINT32_MAX && is_header_keyword(src, &toks[p2]) && tok_eq(src, &toks[p2], "class", 5U);
}

/* Walks the tokens of `[from, to)` and counts the class and function heads at bracket depth 0 whose
 * body has not started yet, beginning with `pending` of them already open. A head is never complete
 * before its body, so no statement can end while the count is above zero. With `stop_at_zero` the walk
 * returns as soon as a body brace closes the last open head and stores that brace in `*body_brace`;
 * it also gives up at a `;` or an unmatched closer, where no head can still be open in valid code. */
static uint32_t count_open_heads(_array const uint8_t *src, _array const min_tok_t *toks, uint32_t from, uint32_t to,
                                 uint32_t pending, bool stop_at_zero, uint32_t *body_brace)
  _requires(from <= to && to <= toks._length && to <= 0x7fffffffU && src._length <= 0x7fffffffU && pending <= 0x7fffffffU - (to - from))
  _requires(_forall(uint32_t j, j < to ==> (toks[j].start <= src._length && toks[j].len <= src._length - toks[j].start)))
  _ensures(return <= pending + (to - from))
  _ensures(*body_brace == _old(*body_brace) || (stop_at_zero && return == 0U && *body_brace >= from && *body_brace < to))
  _ensures((stop_at_zero && return == 0U && pending > 0U) ==> (*body_brace >= from && *body_brace < to))
  _ensures((from == to) ==> (return == pending && *body_brace == _old(*body_brace)))
{
  if (from == to) return pending;
  uint32_t depth = 0U;
  bool prev_is_extends = false;
  uint32_t cur_pending = pending;
  for (uint32_t j = from; j < to; j++)
    _invariant(_live(j) && _live(depth) && _live(prev_is_extends) && _live(cur_pending))
    _invariant(j >= from && j <= to && depth <= j - from && cur_pending <= pending + (j - from))
    _invariant((stop_at_zero && pending > 0U) ==> cur_pending > 0U)
    _invariant(*body_brace == _old(*body_brace))
    _decreases(to - j)
  {
    if (toks[j].kind == MT_LEGAL_COMMENT || toks[j].kind == MT_SHEBANG) continue;
    bool cur_is_extends = false;
    if (toks[j].kind == MT_TEMPLATE)
      _ensures(depth <= (j - from) + 1U && cur_pending <= pending + (j - from) + 1U &&
               ((stop_at_zero && pending > 0U) ==> cur_pending > 0U) &&
               *body_brace == _old(*body_brace) && toks._length >= to && src._length <= 0x7fffffffU)
    {
      bool closes = toks[j].len > 0U && src[toks[j].start] == '}';
      bool opens = toks[j].len >= 2U && src[toks[j].start + toks[j].len - 2U] == '$' &&
                   src[toks[j].start + toks[j].len - 1U] == '{';
      if (closes && !opens)
        _ensures(depth <= (j - from) + 1U && *body_brace == _old(*body_brace))
      {
        if (depth > 0U) depth--;
        else if (stop_at_zero) return cur_pending;
      } else if (closes && opens) {
        if (depth == 0U) {
          if (stop_at_zero) return cur_pending;
          depth++;
        }
      } else if (opens) {
        depth++;
      }
    } else if (toks[j].kind == MT_PUNCT && toks[j].len == 1U) {
      uint8_t c = toks[j].first_ch;
      bool is_open_br = (c == '(' || c == '[');
      bool is_close_br = (c == ')' || c == ']' || c == '}');
      if (c == '{')
        _ensures(depth <= (j - from) + 1U && cur_pending <= pending + (j - from) + 1U &&
                 ((stop_at_zero && pending > 0U) ==> cur_pending > 0U) &&
                 *body_brace == _old(*body_brace))
      {
        /* A brace right after `extends` is an object literal; any other one at depth 0 is the body of the
         * innermost head still open. */
        if (depth == 0U && cur_pending > 0U && !prev_is_extends) {
          cur_pending--;
          if (stop_at_zero && cur_pending == 0U) {
            *body_brace = j;
            return 0U;
          }
        }
        depth++;
      } else if (is_open_br) {
        depth++;
      } else if (is_close_br) {
        if (depth > 0U) depth--;
        else if (stop_at_zero) return cur_pending;
      } else if (c == ';' && depth == 0U && stop_at_zero) {
        return cur_pending;
      }
    } else {
      if (is_header_keyword(src, &toks[j])) {
        if (tok_eq(src, &toks[j], "extends", 7U)) {
          cur_is_extends = true;
        } else if (depth == 0U) {
          cur_pending++;
        }
      }
    }
    prev_is_extends = cur_is_extends;
  }
  return cur_pending;
}

/* True when a class or function head that starts at bracket depth 0 in `[body, k)` still waits for its
 * body at `toks[k]`. */
static bool header_awaits_body(_array const uint8_t *src, _array const min_tok_t *toks, uint32_t k, uint32_t body)
  _requires(body <= k && k <= toks._length && k <= 0x7fffffffU && src._length <= 0x7fffffffU)
  _requires(_forall(uint32_t j, j < k ==> (toks[j].start <= src._length && toks[j].len <= src._length - toks[j].start)))
  _ensures(body == k ==> !return)
{
  uint32_t unused_brace = 0U;
  return count_open_heads(src, toks, body, k, 0U, false, &unused_brace) > 0U;
}

/* The `{` that opens the body of the class whose `class` keyword is `toks[class_kw]`, or `n` when the
 * tokens after it do not form a class head. The heritage may itself hold whole classes, functions and
 * object literals (`class extends mix({}) {`, `class extends class {} {`). */
static uint32_t find_class_body_brace(_array const uint8_t *src, _array const min_tok_t *toks, uint32_t n, uint32_t class_kw)
  _requires(class_kw < n && n <= toks._length && n <= 0x7fffffffU && src._length <= 0x7fffffffU)
  _requires(_forall(uint32_t j, j < n ==> (toks[j].start <= src._length && toks[j].len <= src._length - toks[j].start)))
  _ensures(return > class_kw && return <= n)
{
  uint32_t body_brace = n;
  uint32_t rem = count_open_heads(src, toks, class_kw + 1U, n, 1U, true, &body_brace);
  (void)rem;
  return body_brace;
}

/* True when the concise arrow body that starts at `toks[body]` belongs to an `async` arrow function. */
static bool concise_arrow_is_async(_array const uint8_t *src, _array const min_tok_t *toks, uint32_t body)
  _requires(body <= toks._length && body <= 0x7fffffffU)
  _requires(_forall(uint32_t j, j < body ==> (toks[j].start <= src._length && toks[j].len <= src._length - toks[j].start)))
  _ensures(body < 3U ==> !return)
{
  uint32_t arrow = prev_code_idx(toks, body);
  if (arrow == UINT32_MAX) return false;
  uint32_t p = prev_code_idx(toks, arrow);
  if (p == UINT32_MAX) return false;
  if (toks[p].kind == MT_PUNCT && toks[p].len == 1U && toks[p].first_ch == ')') {
    uint32_t depth = 0U;
    for (;;)
      _invariant(_live(p) && _live(depth))
      _invariant(p < arrow && arrow < body && depth <= arrow - p)
      _decreases(p)
    {
      if (toks[p].kind == MT_PUNCT && toks[p].len == 1U && toks[p].first_ch == ')')
        _ensures(depth <= arrow - p + 1U && p < arrow && arrow < body && body <= toks._length)
      {
        depth++;
      } else if (toks[p].kind == MT_PUNCT && toks[p].len == 1U && toks[p].first_ch == '(' && depth > 0U) {
        depth--;
        if (depth == 0U) break;
      }
      if (p == 0U) return false;
      p--;
    }
  } else if (toks[p].kind != MT_IDENT) {
    return false;
  }
  uint32_t a = prev_code_idx(toks, p);
  return a != UINT32_MAX && toks[a].kind == MT_IDENT && (toks[a].flags & MTF_PROP_ACCESS) == 0U &&
         tok_eq(src, &toks[a], "async", 5U);
}

/* The opening token that matches toks[close], or UINT32_MAX. */
static uint32_t find_open_delimiter_back(const uint8_t *src, _array const min_tok_t *toks, uint32_t close, uint8_t left, uint8_t right)
  _requires(close < toks._length && close < 0x7fffffffU)
  _ensures(return == UINT32_MAX || return <= close)
{
  uint32_t depth = 0U;
  for (uint32_t p = close + 1U; p > 0U;)
    _invariant(_live(p) && _live(depth))
    _invariant(p <= close + 1U && depth <= (close + 1U) - p)
    _decreases(p)
  {
    p--;
    if (is_punct_ch(src, &toks[p], right)) depth++;
    else if (is_punct_ch(src, &toks[p], left) && depth > 0U) {
      depth--;
      if (depth == 0U) return p;
    }
  }
  return UINT32_MAX;
}

/* True when `toks[a]` is an `async` modifier (not a property name). */
static bool is_async_kw(_array const uint8_t *src, _array const min_tok_t *toks, uint32_t a)
  _requires(a == UINT32_MAX || (a < toks._length && toks[a].start <= src._length && toks[a].len <= src._length - toks[a].start))
  _ensures(a == UINT32_MAX ==> !return)
{
  return a != UINT32_MAX && toks[a].kind == MT_IDENT && (toks[a].flags & MTF_PROP_ACCESS) == 0U &&
         tok_eq(src, &toks[a], "async", 5U);
}

#define MIN_FN_ASYNC 1U
#define MIN_FN_GENERATOR 2U

/* The kind (MIN_FN_ASYNC, MIN_FN_GENERATOR) of the function whose body holds the statement token
 * `toks[idx]`: in an async function `await` always takes an operand, even one on the next line, and in a
 * generator a line break after `yield` always ends it. Walks back to the nearest unclosed `{` that opens
 * a function body; blocks of statements in between are passed through. Only called for an `await` or
 * `yield` before a line break, so the backward walk stays rare. At the top level it returns 0. */
static uint32_t enclosing_function_kind(const uint8_t *src, const min_tok_t *toks, uint32_t idx) {
  uint32_t depth = 0U;
  for (uint32_t p = idx; p-- > 0U;) {
    const min_tok_t *t = &toks[p];
    if (t->kind == MT_TEMPLATE) {
      /* A substitution counts as a bracket pair (scanning backwards, a closing chunk opens one). */
      if (tmpl_opens_subst(src, t)) { if (depth == 0U) return 0U; depth--; }
      if (tmpl_closes_subst(src, t)) depth++;
      continue;
    }
    if (t->kind != MT_PUNCT || t->len != 1U) continue;
    uint8_t c = t->first_ch;
    if (c == '}' || c == ')' || c == ']') { depth++; continue; }
    if (c == '(' || c == '[') {
      if (depth == 0U) return 0U; /* inside an expression: no statement context to judge */
      depth--;
      continue;
    }
    if (c != '{') continue;
    if (depth > 0U) { depth--; continue; }
    /* An unclosed `{`: the body of a function, or a block to look past. */
    uint32_t pb = prev_code_idx(toks, p);
    if (pb == UINT32_MAX) return 0U;
    if (tok_eq(src, &toks[pb], "=>", 2U)) {
      uint32_t params = prev_code_idx(toks, pb);
      if (params == UINT32_MAX) return 0U;
      if (is_punct_ch(src, &toks[params], ')')) params = find_open_delimiter_back(src, toks, params, '(', ')');
      return (params != UINT32_MAX && is_async_kw(src, toks, prev_code_idx(toks, params))) ? MIN_FN_ASYNC : 0U;
    }
    if (is_punct_ch(src, &toks[pb], ')')) {
      uint32_t open = find_open_delimiter_back(src, toks, pb, '(', ')');
      if (open == UINT32_MAX) return 0U;
      uint32_t h = prev_code_idx(toks, open);
      if (h == UINT32_MAX) return 0U;
      if (toks[h].kind == MT_IDENT && (toks[h].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) == 0U &&
          (tok_eq(src, &toks[h], "if", 2U) || tok_eq(src, &toks[h], "for", 3U) || tok_eq(src, &toks[h], "while", 5U) ||
           tok_eq(src, &toks[h], "switch", 6U) || tok_eq(src, &toks[h], "catch", 5U) || tok_eq(src, &toks[h], "with", 4U))) {
        depth = 0U; /* a control statement's block: keep looking outward from its keyword */
        p = h;
        continue;
      }
      if (tok_eq(src, &toks[h], "await", 5U)) {
        /* `for await (...) {` */
        uint32_t hf = prev_code_idx(toks, h);
        if (hf != UINT32_MAX && tok_eq(src, &toks[hf], "for", 3U)) { p = hf; continue; }
      }
      /* A function or method head: `[async] function [*] [name] (`, `[async] [*] name (`, `[async] [*] [key] (`. */
      uint32_t q = h;
      if (toks[q].kind == MT_IDENT && ((toks[q].flags & MTF_OBJ_KEY) || !tok_eq(src, &toks[q], "function", 8U))) q = prev_code_idx(toks, q);
      else if (is_punct_ch(src, &toks[q], ']')) {
        q = find_open_delimiter_back(src, toks, q, '[', ']');
        if (q == UINT32_MAX) return 0U;
        q = prev_code_idx(toks, q);
      } else if (toks[q].kind == MT_STRING || toks[q].kind == MT_NUMBER) {
        q = prev_code_idx(toks, q);
      }
      uint32_t kind = 0U;
      if (q != UINT32_MAX && is_punct_ch(src, &toks[q], '*')) { kind |= MIN_FN_GENERATOR; q = prev_code_idx(toks, q); }
      if (q != UINT32_MAX && tok_eq(src, &toks[q], "function", 8U)) q = prev_code_idx(toks, q);
      if (is_async_kw(src, toks, q)) kind |= MIN_FN_ASYNC;
      return kind;
    }
    /* `else {`, `try {`, `finally {`, `do {`, a label's block or a plain block: look further out. A class
     * static block or an object literal cannot hold the statement being judged in valid async code. */
    if (toks[pb].kind == MT_IDENT && tok_eq(src, &toks[pb], "static", 6U)) return 0U;
  }
  return 0U;
}

/* `stmt` is set when `body` starts a statement rather than a concise arrow body; `is_mod` for module code. */
static bool is_concise_arrow_asi_end(const uint8_t *src, const min_tok_t *toks, uint32_t k, uint32_t body,
                                     bool stmt, bool is_mod) {
  if (k <= body || !(toks[k].flags & MTF_HAD_NL)) return false;
  uint32_t pk = prev_code_idx(toks, k);
  if (pk == UINT32_MAX || pk < body) return false;
  const min_tok_t *pt = &toks[pk];
  bool prev_ends_expr = false;
  if (pt->kind == MT_IDENT && (pt->flags & MTF_PROP_ACCESS) != 0U) {
    prev_ends_expr = true; /* `a.class`, `a.in`: a property name, whatever its spelling */
  } else if (pt->kind == MT_IDENT) {
    prev_ends_expr = !(tok_eq(src, pt, "return", 6U) || tok_eq(src, pt, "throw", 5U) ||
                       tok_eq(src, pt, "typeof", 6U) || tok_eq(src, pt, "void", 4U) ||
                       tok_eq(src, pt, "delete", 6U) || tok_eq(src, pt, "new", 3U) ||
                       /* `await` takes an operand on the next line in an async function or arrow (and
                        * anywhere in module code); elsewhere it is a plain identifier. `yield` never does:
                        * a line break after it ends it in a generator, and elsewhere it is a name. */
                       (tok_eq(src, pt, "await", 5U) &&
                        ((pt->flags & MTF_KEYWORD) != 0U ||
                         (stmt ? (is_mod || (enclosing_function_kind(src, toks, body) & MIN_FN_ASYNC) != 0U)
                               : concise_arrow_is_async(src, toks, body)))) ||
                       tok_eq(src, pt, "in", 2U) || tok_eq(src, pt, "instanceof", 10U) ||
                       /* `of` is an operator only in a `for` head, which the tokenizer marks */
                       (tok_eq(src, pt, "of", 2U) && (pt->flags & MTF_KEYWORD) != 0U) ||
                       tok_eq(src, pt, "else", 4U) ||
                       /* not `async`: before a line break it is a plain identifier */
                       tok_eq(src, pt, "case", 4U) ||
                       tok_eq(src, pt, "class", 5U) || tok_eq(src, pt, "function", 8U) ||
                       tok_eq(src, pt, "extends", 7U));
  } else if (pt->kind == MT_NUMBER || pt->kind == MT_STRING || pt->kind == MT_TEMPLATE || pt->kind == MT_REGEX) {
    prev_ends_expr = true;
  } else if (pt->kind == MT_PUNCT) {
    uint8_t pc = pt->first_ch;
    if (pt->len == 1U && (pc == ')' || pc == ']' || pc == '}')) prev_ends_expr = true;
    else if (is_postfix_update(pt)) prev_ends_expr = true;
  }
  if (!prev_ends_expr) return false;
  /* `break`, `continue` and `debugger` take nothing from the next line. */
  if (stmt && pt->kind == MT_IDENT && (pt->flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) == 0U &&
      (tok_eq(src, pt, "break", 5U) || tok_eq(src, pt, "continue", 8U) || tok_eq(src, pt, "debugger", 8U))) {
    return true;
  }
  /* In a generator, `yield` before a line break is a whole expression (no line break may stand between
   * it and its operand), so the statement ends whatever the next line starts with. */
  if (stmt && pt->kind == MT_IDENT && (pt->flags & MTF_PROP_ACCESS) == 0U && tok_eq(src, pt, "yield", 5U) &&
      (enclosing_function_kind(src, toks, body) & MIN_FN_GENERATOR) != 0U) {
    return true;
  }

  const min_tok_t *ct = &toks[k];
  /* `n++\n(f)()`: a postfix update cannot be called, indexed or used as a tag, so the line break ends it. */
  if (is_postfix_update(pt) && (is_punct_ch(src, ct, '(') || is_punct_ch(src, ct, '[') ||
                                (ct->kind == MT_TEMPLATE && !tmpl_closes_subst(src, ct)))) return true;
  /* `() => {}\n(f)()`: the block body of an arrow function ends its expression. Only what closes or separates an
   * expression goes on behind it. */
  if ((is_punct_ch(src, pt, '}') || pt->kind == MT_IDENT || pt->kind == MT_STRING) &&
      (pt->flags & MTF_ARROW_BODY_END) != 0U) {
    /* A declared name goes on with its initializer, or with the `in` of a `for` head. */
    if (pt->kind == MT_IDENT && (is_punct_ch(src, ct, '=') || tok_eq(src, ct, "in", 2U))) return false;
    return !tmpl_closes_subst(src, ct) && !(ct->kind == MT_PUNCT && ct->len == 1U && strchr(",;:)]}", ct->first_ch) != NULL);
  }
  if ((is_punct_ch(src, ct, '{') || is_heritage_extends(src, toks, k)) && header_awaits_body(src, toks, k, body)) {
    return false;
  }
  if (ct->kind == MT_PUNCT) {
    uint8_t cc = ct->first_ch;
    if (ct->len == 2U && ((cc == '+' && src[ct->start + 1U] == '+') || (cc == '-' && src[ct->start + 1U] == '-'))) {
      return true;
    }
    if (cc == '.' || cc == '?' || cc == ':' || cc == '(' || cc == '[' || cc == '=' || cc == ',' ||
        cc == '&' || cc == '|' || cc == '^' || cc == '+' || cc == '-' || cc == '*' ||
        cc == '/' || cc == '%' || cc == '<' || cc == '>') {
      return false;
    }
    if (cc == '!' && ct->len >= 2U && src[ct->start + 1U] == '=') return false;
    return true;
  }
  if (ct->kind == MT_IDENT) {
    if (tok_eq(src, ct, "in", 2U) || tok_eq(src, ct, "instanceof", 10U)) return false;
    return true;
  }
  if (ct->kind == MT_TEMPLATE) return false;
  return true;
}

static uint32_t next_code_idx(_array const min_tok_t *toks, uint32_t n, uint32_t i)
  _requires(toks._length >= n && i < n)
  _ensures(return > i && return <= n)
  _ensures(return < n ==> (toks[return].kind != MT_LEGAL_COMMENT && toks[return].kind != MT_SHEBANG))
{
  while (++i < n)
    _invariant(_live(i))
    _invariant(i >= _old(i) && i < n)
    _decreases(n - i)
  {
    if (toks[i].kind != MT_LEGAL_COMMENT && toks[i].kind != MT_SHEBANG) return i;
  }
  return n;
}

static bool is_assign_or_update_punct(_array const uint8_t *src, const min_tok_t *t)
  _requires(t->start <= src._length && t->len <= src._length - t->start && t->len >= 1U)
  _ensures(t->kind != MT_PUNCT ==> !return)
  _ensures((t->kind == MT_PUNCT && t->len == 1U) ==> (return == (src[t->start] == 61)))
{
  if (t->kind != MT_PUNCT) return false;
  uint8_t c = src[t->start];
  if (t->len == 1U && c == '=') return true;
  if (t->len == 2U) {
    uint8_t c1 = src[t->start + 1U];
    if (c == '=' && c1 == '>') return true; /* arrow param `FLAG => ...` */
    /* Same postfix marker as is_postfix_update, which belongs to a separate PAL kernel. */
    if ((c == '+' && c1 == '+') || (c == '-' && c1 == '-')) return (t->flags & MTF_EXPR_VALUE) != 0U;
    if (c1 == '=' && c != '=' && c != '!' && c != '<' && c != '>') return true;
  }
  if (t->len == 3U && src[t->start + 2U] == '=' && c != '=' && c != '!') return true;
  if (t->len == 4U && src[t->start + 3U] == '=') return true;
  return false;
}

static bool define_value_needs_parens(_array const uint8_t *val, uint32_t len)
  _requires(val._length >= len && len <= 0x7fffffffU)
  _ensures(len == 0U ==> !return)
  _ensures((!return && len > 0U && val[0] != 34U && val[0] != 39U) ==>
           _forall(uint32_t j, j < len ==> ((MIN_LUT[val[j]] & 2U) != 0U || val[j] == 46U)))
{
  if (len == 0) return false;
  /* Matching endpoint characters do not imply one expression: (a)+(b) and "a"+"b"
   * both need grouping. Only omit the wrapper for one string token or word/number paths. */
  if (val[0] == '"' || val[0] == '\'') {
    return scan_string_end(val, len, 1U, val[0]) != len;
  }
  for (uint32_t i = 0; i < len; i++)
    _invariant(_live(i))
    _invariant(i <= len)
    _invariant(_forall(uint32_t j, j < i ==> ((MIN_LUT[val[j]] & 2U) != 0U || val[j] == 46U)))
    _decreases(len - i)
  {
    uint8_t c = val[i];
    if (!is_ascii_ident_cont(c) && c != '.') return true;
  }
  return false;
}

static void record_define_value_idents(min_scope_ctx_t *sc, const tmt_minify_opts_t *opts) {
  if (!opts || !opts->defines) return;
  for (uint32_t d = 0; d < opts->define_count; d++) {
    const uint8_t *v = (const uint8_t *)opts->defines[d].value;
    uint32_t vl = opts->defines[d].value_len;
    uint32_t p = 0;
    while (p < vl) {
      if (v[p] == '"' || v[p] == '\'') {
        p = scan_string_end(v, vl, p + 1U, v[p]);
        continue;
      }
      if (is_ascii_ident_start(v[p])) {
        uint32_t s = p++;
        while (p < vl && is_ascii_ident_cont(v[p])) p++;
        if (!u64_set_insert(&sc->global_names, fnv1a_bytes(v + s, p - s))) {
          sc->oom = true;
          return;
        }
        continue;
      }
      p++;
    }
  }
}

static int32_t match_define_at(const uint8_t *src, const min_tok_t *toks, uint32_t count,
                               uint32_t i, const tmt_minify_opts_t *opts, uint32_t *span_toks) {
  if (!opts || opts->define_count == 0) return -1;
  uint32_t end_tok = i;
  while (end_tok + 2U < count &&
         is_punct_ch(src, &toks[end_tok + 1U], '.') &&
         toks[end_tok + 2U].kind == MT_IDENT) {
    end_tok += 2U;
  }
  for (uint32_t t_end = end_tok; ; ) {
    /* Never replace assignment LHS, arrow parameter, or update operand */
    uint32_t after = next_code_idx(toks, count, t_end);
    bool bad_after = (after < count && is_assign_or_update_punct(src, &toks[after]));
    uint32_t before = prev_code_idx(toks, i);
    bool bad_before = (before != UINT32_MAX && !is_postfix_update(&toks[before]) && toks[before].kind == MT_PUNCT && toks[before].len == 2U &&
                       ((src[toks[before].start] == '+' && src[toks[before].start + 1U] == '+') ||
                        (src[toks[before].start] == '-' && src[toks[before].start + 1U] == '-')));
    if (!bad_after && !bad_before) {
      for (uint32_t d = 0; d < opts->define_count; d++) {
        const tmt_min_define_t *def = &opts->defines[d];
        uint32_t pos = 0;
        bool match = true;
        for (uint32_t k = i; k <= t_end; k++) {
          uint32_t kl = toks[k].len;
          if (pos + kl > def->key_len || memcmp(def->key + pos, src + toks[k].start, kl) != 0) {
            match = false;
            break;
          }
          pos += kl;
        }
        if (match && pos == def->key_len) {
          *span_toks = (t_end - i) + 1U;
          return (int32_t)d;
        }
      }
    }
    if (t_end == i) break;
    t_end -= 2U;
  }
  return -1;
}

/* Register only binding identifiers inside a destructuring pattern (`{ a, b: c = expr }` or `[x, ...y]`)
 * as pinned symbols in `target_scope`, while skipping computed keys `[expr]:` and default value expressions `= expr`
 * so outer-scope references inside them still resolve and mangle cleanly! */
static void scope_declare_destruct_pinned(min_scope_ctx_t *sc, const uint8_t *src, const min_tok_t *toks,
                                          uint32_t n, uint32_t start, uint32_t end,
                                          int32_t target_scope, bool is_var) {
  uint32_t k = start;
  uint32_t brace_stack_is_obj = 0U; /* bitmask for nested `{` (1) vs `[` (0) */
  uint32_t nest = 0U;
  while (k < end) {
    if (is_punct_ch(src, &toks[k], '{')) {
      if (nest < 32U) brace_stack_is_obj |= (1U << nest);
      nest++;
      k++;
      continue;
    }
    if (is_punct_ch(src, &toks[k], '[')) {
      /* Inside an object pattern `{ [computedKey]: binding }`, `[...]` is a computed key ONLY after `{` or `,`,
       * NOT after `:` (which is a nested array binding pattern `{ a: [x] }`). */
      if (nest > 0U && nest <= 32U && (brace_stack_is_obj & (1U << (nest - 1U)))) {
        uint32_t pk = prev_code_idx(toks, k);
        if (pk == UINT32_MAX || is_punct_ch(src, &toks[pk], '{') || is_punct_ch(src, &toks[pk], ',')) {
          uint32_t cb = find_matching_delim(src, toks, end, k, '[', ']');
          k = (cb < end) ? cb + 1U : end;
          continue;
        }
      }
      if (nest < 32U) brace_stack_is_obj &= ~(1U << nest);
      nest++;
      k++;
      continue;
    }
    if (is_punct_ch(src, &toks[k], '}') || is_punct_ch(src, &toks[k], ']')) {
      if (nest > 0U) nest--;
      k++;
      continue;
    }
    /* Skip default value expression `= <expr>` up to matching `,` / `}` / `]` at current depth */
    if (is_punct_ch(src, &toks[k], '=')) {
      k++;
      uint32_t p = 0, b = 0, c = 0;
      while (k < end) {
        if (p == 0 && b == 0 && c == 0 &&
            (is_punct_ch(src, &toks[k], ',') || is_punct_ch(src, &toks[k], '}') || is_punct_ch(src, &toks[k], ']'))) {
          break;
        }
        if (is_punct_ch(src, &toks[k], '(')) p++;
        else if (is_punct_ch(src, &toks[k], ')') && p > 0) p--;
        else if (is_punct_ch(src, &toks[k], '[')) b++;
        else if (is_punct_ch(src, &toks[k], ']') && b > 0) b--;
        else if (is_punct_ch(src, &toks[k], '{')) c++;
        else if (is_punct_ch(src, &toks[k], '}') && c > 0) c--;
        else if (toks[k].kind == MT_TEMPLATE) {
          if (tmpl_closes_subst(src, &toks[k]) && c > 0) c--;
          if (tmpl_opens_subst(src, &toks[k])) c++;
        }
        k++;
      }
      continue;
    }
    if (toks[k].kind == MT_IDENT && !(toks[k].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) &&
        ((toks[k].flags & MTF_HAS_ESCAPE) != 0 || !is_js_never_binding(src + toks[k].start, toks[k].len))) {
      uint32_t nk = next_code_idx(toks, n, k);
      if (!(nk < end && is_punct_ch(src, &toks[nk], ':'))) {
        scope_declare_tok(sc, src, target_scope, &toks[k], is_var, true);
      }
    }
    k++;
  }
}

static bool is_keep_names_fn_init(_array const uint8_t *src, _array const min_tok_t *toks, uint32_t n, uint32_t ident_idx)
  _requires(toks._length >= n && ident_idx < n && n <= 0x7fffffffU)
  _requires(_forall(uint32_t j, j < n ==> (toks[j].start <= src._length && toks[j].len <= src._length - toks[j].start)))
  _ensures((ident_idx + 2U >= n) ==> !return)
{
  uint32_t eq = next_code_idx(toks, n, ident_idx);
  if (eq >= n || !(toks[eq].kind == MT_PUNCT && toks[eq].len == 1U && toks[eq].first_ch == '=')) return false;
  uint32_t rhs = next_code_idx(toks, n, eq);
  uint32_t rhs_nx = (rhs < n) ? next_code_idx(toks, n, rhs) : n;
  return rhs < n && (tok_eq(src, &toks[rhs], "function", 8U) ||
                     tok_eq(src, &toks[rhs], "class", 5U) ||
                     tok_eq(src, &toks[rhs], "async", 5U) ||
                     (toks[rhs].kind == MT_PUNCT && toks[rhs].len == 1U && toks[rhs].first_ch == '(') ||
                     (toks[rhs].kind == MT_IDENT && rhs_nx < n && tok_eq(src, &toks[rhs_nx], "=>", 2U)));
}

/* Return the inclusive last token index of a single statement starting at `start` (for braceless `for (let ...)` bodies). */
static uint32_t find_single_stmt_end(const uint8_t *src, const min_tok_t *toks, uint32_t n, uint32_t start, uint32_t depth,
                                     bool is_mod) {
  if (start >= n) return n;
  if (is_punct_ch(src, &toks[start], ';')) return start;
  if (is_punct_ch(src, &toks[start], '{')) {
    uint32_t cb = find_matching_delim(src, toks, n, start, '{', '}');
    return (cb < n) ? cb : (n - 1U);
  }
  if (toks[start].kind == MT_IDENT && !(toks[start].flags & MTF_PROP_ACCESS) &&
      (tok_eq(src, &toks[start], "return", 6U) || tok_eq(src, &toks[start], "throw", 5U) ||
       tok_eq(src, &toks[start], "break", 5U) || tok_eq(src, &toks[start], "continue", 8U))) {
    uint32_t nx = next_code_idx(toks, n, start);
    if (nx >= n || (toks[nx].flags & MTF_HAD_NL) != 0 || is_punct_ch(src, &toks[nx], '}')) {
      return start;
    }
  }
  if (depth < 64U && toks[start].kind == MT_IDENT && !(toks[start].flags & MTF_PROP_ACCESS)) {
    if (tok_eq(src, &toks[start], "if", 2U)) {
      uint32_t lp = next_code_idx(toks, n, start);
      if (lp < n && is_punct_ch(src, &toks[lp], '(')) {
        uint32_t rp = find_matching_delim(src, toks, n, lp, '(', ')');
        if (rp < n) {
          uint32_t cons = next_code_idx(toks, n, rp);
          if (cons < n) {
            uint32_t end_cons = find_single_stmt_end(src, toks, n, cons, depth + 1U, is_mod);
            uint32_t maybe_else = (end_cons < n) ? next_code_idx(toks, n, end_cons) : n;
            if (maybe_else < n && toks[maybe_else].kind == MT_IDENT && tok_eq(src, &toks[maybe_else], "else", 4U)) {
              uint32_t alt = next_code_idx(toks, n, maybe_else);
              if (alt < n) return find_single_stmt_end(src, toks, n, alt, depth + 1U, is_mod);
            }
            return end_cons;
          }
        }
      }
    } else if (tok_eq(src, &toks[start], "for", 3U) || tok_eq(src, &toks[start], "while", 5U) ||
               tok_eq(src, &toks[start], "with", 4U)) {
      uint32_t lp = next_code_idx(toks, n, start);
      if (lp < n && tok_eq(src, &toks[start], "for", 3U) && toks[lp].kind == MT_IDENT && tok_eq(src, &toks[lp], "await", 5U)) {
        lp = next_code_idx(toks, n, lp);
      }
      if (lp < n && is_punct_ch(src, &toks[lp], '(')) {
        uint32_t rp = find_matching_delim(src, toks, n, lp, '(', ')');
        if (rp < n) {
          uint32_t body = next_code_idx(toks, n, rp);
          if (body < n) return find_single_stmt_end(src, toks, n, body, depth + 1U, is_mod);
        }
      }
    } else if (tok_eq(src, &toks[start], "do", 2U)) {
      uint32_t body = next_code_idx(toks, n, start);
      if (body < n) {
        uint32_t bend = find_single_stmt_end(src, toks, n, body, depth + 1U, is_mod);
        uint32_t wh = (bend < n) ? next_code_idx(toks, n, bend) : n;
        if (wh < n && toks[wh].kind == MT_IDENT && tok_eq(src, &toks[wh], "while", 5U)) {
          uint32_t lp = next_code_idx(toks, n, wh);
          if (lp < n && is_punct_ch(src, &toks[lp], '(')) {
            uint32_t rp = find_matching_delim(src, toks, n, lp, '(', ')');
            if (rp < n) {
              uint32_t semi = next_code_idx(toks, n, rp);
              return (semi < n && is_punct_ch(src, &toks[semi], ';')) ? semi : rp;
            }
          }
        }
        return bend;
      }
    } else if (tok_eq(src, &toks[start], "try", 3U)) {
      uint32_t lb = next_code_idx(toks, n, start);
      if (lb < n && is_punct_ch(src, &toks[lb], '{')) {
        uint32_t cur = find_matching_delim(src, toks, n, lb, '{', '}');
        if (cur >= n) return n - 1U;
        uint32_t nx = next_code_idx(toks, n, cur);
        if (nx < n && toks[nx].kind == MT_IDENT && tok_eq(src, &toks[nx], "catch", 5U)) {
          uint32_t cnx = next_code_idx(toks, n, nx);
          if (cnx < n && is_punct_ch(src, &toks[cnx], '(')) {
            uint32_t crp = find_matching_delim(src, toks, n, cnx, '(', ')');
            cnx = (crp < n) ? next_code_idx(toks, n, crp) : n;
          }
          if (cnx < n && is_punct_ch(src, &toks[cnx], '{')) {
            cur = find_matching_delim(src, toks, n, cnx, '{', '}');
            if (cur >= n) return n - 1U;
            nx = next_code_idx(toks, n, cur);
          }
        }
        if (nx < n && toks[nx].kind == MT_IDENT && tok_eq(src, &toks[nx], "finally", 7U)) {
          uint32_t flb = next_code_idx(toks, n, nx);
          if (flb < n && is_punct_ch(src, &toks[flb], '{')) {
            cur = find_matching_delim(src, toks, n, flb, '{', '}');
            if (cur >= n) return n - 1U;
          }
        }
        return cur;
      }
    } else if (tok_eq(src, &toks[start], "switch", 6U)) {
      uint32_t lp = next_code_idx(toks, n, start);
      if (lp < n && is_punct_ch(src, &toks[lp], '(')) {
        uint32_t rp = find_matching_delim(src, toks, n, lp, '(', ')');
        if (rp < n) {
          uint32_t lb = next_code_idx(toks, n, rp);
          if (lb < n && is_punct_ch(src, &toks[lb], '{')) {
            uint32_t rb = find_matching_delim(src, toks, n, lb, '{', '}');
            return (rb < n) ? rb : (n - 1U);
          }
        }
      }
    } else {
      uint32_t col = next_code_idx(toks, n, start);
      if (col < n && is_punct_ch(src, &toks[col], ':')) {
        uint32_t body = next_code_idx(toks, n, col);
        if (body < n) return find_single_stmt_end(src, toks, n, body, depth + 1U, is_mod);
      }
    }
  }
  uint32_t pdep = 0, bdep = 0, cdep = 0;
  for (uint32_t fk = start; fk < n; fk++) {
    if (pdep == 0 && bdep == 0 && cdep == 0 && fk > start &&
        is_concise_arrow_asi_end(src, toks, fk, start, true, is_mod)) {
      return fk - 1U;
    }
    if (pdep == 0 && bdep == 0 && cdep == 0 &&
        (is_punct_ch(src, &toks[fk], '}') || tmpl_closes_subst(src, &toks[fk]))) {
      return (fk > start) ? (fk - 1U) : start;
    }
    if (is_punct_ch(src, &toks[fk], '(')) pdep++;
    else if (is_punct_ch(src, &toks[fk], ')') && pdep > 0) pdep--;
    else if (is_punct_ch(src, &toks[fk], '[')) bdep++;
    else if (is_punct_ch(src, &toks[fk], ']') && bdep > 0) bdep--;
    else if (is_punct_ch(src, &toks[fk], '{')) cdep++;
    else if (is_punct_ch(src, &toks[fk], '}') && cdep > 0) cdep--;
    else if (toks[fk].kind == MT_TEMPLATE) {
      if (tmpl_closes_subst(src, &toks[fk]) && cdep > 0) cdep--;
      if (tmpl_opens_subst(src, &toks[fk])) cdep++;
    }
    if (pdep == 0 && bdep == 0 && cdep == 0 && is_punct_ch(src, &toks[fk], ';')) {
      return fk;
    }
  }
  return n - 1U;
}

/* Walks a parameter list token by token. A `{`/`[` in a binding position is a destructuring pattern
 * (`complex_param`); the same brackets inside a default initializer (`o = {}`, `xs = []`) are plain expressions
 * and must not stop the function's names from being mangled. Returns true while the token sits in a binding
 * position, i.e. outside every default initializer. */
typedef struct {
  uint32_t init_depth; /* bracket nesting inside the current default initializer */
  bool in_init;
} min_param_scan_t;

static inline bool param_scan_step(const uint8_t *src, const min_tok_t *tok, min_param_scan_t *st,
                                   bool *complex_param, bool *has_default_param) {
  if (st->in_init) {
    if (tok->kind == MT_TEMPLATE) {
      /* A `,` inside `${a, b}` does not end the initializer. */
      if (tmpl_closes_subst(src, tok) && st->init_depth > 0U) st->init_depth--;
      if (tmpl_opens_subst(src, tok)) st->init_depth++;
    } else if (is_punct_ch(src, tok, '(') || is_punct_ch(src, tok, '{') || is_punct_ch(src, tok, '[')) {
      st->init_depth++;
    } else if (is_punct_ch(src, tok, ')') || is_punct_ch(src, tok, '}') || is_punct_ch(src, tok, ']')) {
      /* At depth 0 this closes the enclosing pattern (`{ a = 1 }`): the function is already complex */
      if (st->init_depth > 0U) st->init_depth--;
    } else if (st->init_depth == 0U && is_punct_ch(src, tok, ',')) {
      st->in_init = false;
    }
    return false;
  }
  if (is_punct_ch(src, tok, '{') || is_punct_ch(src, tok, '[')) {
    *complex_param = true;
  } else if (is_punct_ch(src, tok, '=')) {
    *has_default_param = true;
    st->in_init = true;
    st->init_depth = 0U;
    return false;
  }
  return true;
}

/* True when the `function` keyword at `i` starts a function expression (its name, if any, is bound only
 * inside the function) rather than a declaration. Unsure cases answer false: a declaration binds the
 * name in the enclosing scope, which is what this pass did before it told the two apart. */
#define MIN_KEEP_NAME_EVERYWHERE UINT32_MAX

static inline uint32_t min_pairs_next_cap(uint32_t cap)
  _ensures(return == 0U || (return > cap && return <= 0x3FFFFFFFU / 8U))
{
  const uint32_t max_cap = 0x3FFFFFFFU / 8U;
  if (cap == 0U) return 16U;
  if (cap > max_cap / 2U) return 0U;
  return cap * 2U;
}

/* Appends a pair to a growing array of pairs; false when memory runs out (the array stays valid). */
static bool u32_pairs_push(uint32_t **pairs, uint32_t *count, uint32_t *cap, uint32_t first, uint32_t second) {
  if (*count >= *cap) {
    uint32_t ncap = min_pairs_next_cap(*cap);
    if (ncap == 0U) return false;
    uint32_t *next = (uint32_t *)realloc(*pairs, (size_t)ncap * 2U * sizeof(uint32_t));
    if (!next) return false;
    *pairs = next;
    *cap = ncap;
  }
  (*pairs)[*count * 2U] = first;
  (*pairs)[*count * 2U + 1U] = second;
  (*count)++;
  return true;
}

typedef enum {
  MIN_FN_DECLARATION = 0,
  MIN_FN_EXPRESSION,
  /* After `await` and a line break in a script: an expression if `await` is the operator, a declaration
   * if it is a variable. The caller keeps the function's name unchanged everywhere, which is right for
   * both readings. */
  MIN_FN_EITHER
} min_fn_kind_t;

static min_fn_kind_t function_is_expression(const uint8_t *src, const min_tok_t *toks, uint32_t i, bool is_mod) {
  uint32_t head = i; /* first token of the function: `async` when present, else `function` */
  uint32_t pi = prev_code_idx(toks, i);
  if (pi != UINT32_MAX && toks[pi].kind == MT_IDENT && !(toks[pi].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) &&
      tok_eq(src, &toks[pi], "async", 5U) && !(toks[i].flags & MTF_HAD_NL)) {
    head = pi;
    pi = prev_code_idx(toks, pi);
  }
  if (pi == UINT32_MAX) return MIN_FN_DECLARATION;
  const bool head_on_new_line = (toks[head].flags & MTF_HAD_NL) != 0U;
  const min_tok_t *pt = &toks[pi];
  if (pt->kind == MT_PUNCT) {
    uint8_t pc = src[pt->start];
    if (pc == ';' || pc == '{' || pc == '}' || pc == ')' || pc == ']') return MIN_FN_DECLARATION;
    if (pc == ':') return (pt->flags & MTF_NO_STMT_START) != 0U ? MIN_FN_EXPRESSION : MIN_FN_DECLARATION;
    /* `n++` / `n--` followed by a line break end the statement (ASI): a declaration follows. */
    if (head_on_new_line && is_postfix_update(pt)) return MIN_FN_DECLARATION;
    return MIN_FN_EXPRESSION;
  }
  /* Directly inside a template substitution (`${function f() {}}`) only an expression can stand. */
  if (tmpl_opens_subst(src, pt)) return MIN_FN_EXPRESSION;
  if (pt->kind != MT_IDENT || (pt->flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY))) return MIN_FN_DECLARATION;
  /* `return` and `yield` followed by a line break end the statement (ASI), whether `yield` is the operator
   * or a variable; on the same line neither a variable nor a finished statement can precede `function`. */
  if (tok_eq(src, pt, "return", 6U) || tok_eq(src, pt, "yield", 5U)) {
    return head_on_new_line ? MIN_FN_DECLARATION : MIN_FN_EXPRESSION;
  }
  /* The tokenizer marks `of` as a keyword exactly in the head of a `for` after the loop's left-hand side;
   * anywhere else it is a variable, after which only a declaration can start (on a new line). */
  if (tok_eq(src, pt, "of", 2U)) return (pt->flags & MTF_KEYWORD) != 0U ? MIN_FN_EXPRESSION : MIN_FN_DECLARATION;
  /* `await` is the operator in module code and on the same line as `function`. After a line break in a
   * script it is the operator inside async functions and a variable elsewhere. */
  if (tok_eq(src, pt, "await", 5U)) return (is_mod || !head_on_new_line) ? MIN_FN_EXPRESSION : MIN_FN_EITHER;
  /* Reserved words: never identifiers, and an operand must follow them. */
  return (tok_eq(src, pt, "typeof", 6U) || tok_eq(src, pt, "void", 4U) ||
          tok_eq(src, pt, "new", 3U) || tok_eq(src, pt, "delete", 6U) || tok_eq(src, pt, "throw", 5U) ||
          tok_eq(src, pt, "in", 2U) || tok_eq(src, pt, "instanceof", 10U) || tok_eq(src, pt, "case", 4U))
             ? MIN_FN_EXPRESSION : MIN_FN_DECLARATION;
}

static void analyze_scopes_and_defines(const uint8_t *src, uint32_t src_len, min_tok_vec_t *tv,
                                       const tmt_minify_opts_t *opts, min_scope_ctx_t *sc) {
  memset(sc, 0, sizeof(*sc));
  int32_t root = scope_push(sc, -1, true);
  if (root < 0) return;

  record_define_value_idents(sc, opts);
  if (sc->oom) return;

  min_tok_t *toks = tv->items;
  uint32_t n = tv->count;
  /* Size the first allocation lazily. Bound the estimate for sparse bundles. */
  sc->initial_ht_cap = 256U;
  while (sc->initial_ht_cap < n / 8U && sc->initial_ht_cap < 16384U)
    sc->initial_ht_cap *= 2U;
  bool do_mangle = (opts->flags & TMT_MIN_IDENTIFIERS) != 0;
  bool is_mod = (opts->flags & TMT_MIN_MODULE) != 0;

  u32_stack_t brace_scope;  u32_stack_init(&brace_scope);
  u32_stack_t brace_is_obj; u32_stack_init(&brace_is_obj);
  u32_stack_t brace_cls_eq; u32_stack_init(&brace_cls_eq);

  int32_t cur_scope = root;
  /* Body braces of the class heads seen so far, innermost last: a class in another's heritage is pushed
   * later and its body comes first. */
  u32_stack_t class_body_braces; u32_stack_init(&class_body_braces);

  /* One allocation: [0, n) = scope of each token, [n, 2n) = scope opened by the token when it is the `{` of a
   * function/arrow/catch/for body. Keying on the exact body token keeps a `{` inside a default parameter
   * (`function f(o = { key: 1 }) {}`, `function f(g = function () {}) {}`) from being taken for the body. */
  int32_t *tok_scope = (int32_t *)malloc((size_t)(n ? n : 1U) * 2U * sizeof(int32_t));
  /* Pairs: name token of a block-level function, the block scope that declares it. A second value of
   * MIN_KEEP_NAME_EVERYWHERE asks instead that no binding of that name be renamed anywhere. */
  uint32_t *blkfn = NULL;
  uint32_t blkfn_count = 0, blkfn_cap = 0;
  if (!tok_scope) { sc->oom = true; return; }
  int32_t *fn_body_scope = tok_scope + (n ? n : 1U);
  if (n > 0U) memset(tok_scope, 0xFF, (size_t)n * 2U * sizeof(int32_t));

  uint32_t delim_depth = 0;
  for (uint32_t i = 0; i < n; i++) {
    if (tok_scope[i] < cur_scope) tok_scope[i] = cur_scope;

    uint8_t tk = toks[i].kind;
    if (tk == MT_PUNCT && toks[i].len == 1U) {
      uint8_t pch = toks[i].first_ch;
      if (pch == '(' || pch == '[') delim_depth++;
      else if ((pch == ')' || pch == ']') && delim_depth > 0U) delim_depth--;
    } else if (tk == MT_TEMPLATE) {
      /* A template substitution is a delimiter pair too: `{ b = `${0, helper()}` }` holds no member
       * `helper` of the object, since the substitution sits one level below the object's own. */
      if (tmpl_closes_subst(src, &toks[i]) && delim_depth > 0) delim_depth--;
      if (tmpl_opens_subst(src, &toks[i])) delim_depth++;
    }

    if (is_punct_ch(src, &toks[i], '{')) {
      bool is_obj = (toks[i].flags & MTF_OBJ_BRACE) != 0;
      if (fn_body_scope[i] >= 0) {
        if (!u32_stack_push(&brace_scope, (uint32_t)cur_scope) ||
            !u32_stack_push(&brace_is_obj, 0U) ||
            !u32_stack_push(&brace_cls_eq, 0U)) { sc->oom = true; break; }
        cur_scope = fn_body_scope[i];
        tok_scope[i] = cur_scope;
        continue;
      }
      while (class_body_braces.len > 0U && class_body_braces.data[class_body_braces.len - 1U] < i) class_body_braces.len--;
      bool is_class_body = class_body_braces.len > 0U && class_body_braces.data[class_body_braces.len - 1U] == i;
      if (is_class_body) class_body_braces.len--;
      uint32_t brace_tag = is_obj ? (delim_depth + 1U) : (is_class_body ? (0x80000000U | (delim_depth + 1U)) : 0U);
      if (!u32_stack_push(&brace_scope, (uint32_t)cur_scope) ||
          !u32_stack_push(&brace_is_obj, brace_tag) ||
          !u32_stack_push(&brace_cls_eq, 0U)) { sc->oom = true; break; }
      if (is_obj) {
        if (toks[i].flags & MTF_DESTRUCT_OBJ) {
          /* Pin any identifiers in destructuring assignment `{ a, b } = expr` without deopting enclosing scopes.
           * Shorthand bindings `{ x }` / `{ x = def }` expand via MTF_SHORTHAND (`x:mangled`) when mangled,
           * and declaration destructuring (`const/let/var { ... } = ...` or complex params) already pinned
           * its own bindings via `scope_declare_destruct_pinned`. */
          uint32_t close_d = find_matching_delim(src, toks, n, i, '{', '}');
          if (close_d < n) {
            for (uint32_t k = i + 1U; k < close_d; k++) {
              if (toks[k].kind == MT_IDENT && !(toks[k].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY))) {
                const uint8_t *kp = NULL;
                uint32_t kl = 0U, koff = 0U;
                bool kpool = false;
                min_ident_canonical(sc, src, &toks[k], &kp, &kl, &koff, &kpool);
                uint64_t h = fnv1a_bytes(kp, kl);
                if (!u64_set_insert(&sc->pinned_names, h)) { sc->oom = true; break; }
              }
            }
          }
        }
      } else {
        /* A class static block is a function body for `var`: `static { var x }` declares x in the block. */
        uint32_t sp = prev_code_idx(toks, i);
        bool is_static_block = sp != UINT32_MAX && toks[sp].kind == MT_IDENT && (toks[sp].flags & MTF_OBJ_KEY) != 0 &&
                               tok_eq(src, &toks[sp], "static", 6U) && brace_is_obj.len >= 2U &&
                               (brace_is_obj.data[brace_is_obj.len - 2U] & 0x80000000U) != 0;
        int32_t bs = scope_push(sc, tok_scope[i] >= 0 ? tok_scope[i] : cur_scope, is_static_block);
        if (bs >= 0) cur_scope = bs;
      }
      tok_scope[i] = cur_scope;
      continue;
    }

    if (is_punct_ch(src, &toks[i], '}')) {
      uint32_t closed_tag = 0U;
      if (brace_scope.len > 0) {
        cur_scope = (int32_t)brace_scope.data[--brace_scope.len];
        if (brace_is_obj.len > 0) closed_tag = brace_is_obj.data[--brace_is_obj.len];
        if (brace_cls_eq.len > 0) brace_cls_eq.len--;
      }
      if (closed_tag == 0U && brace_is_obj.len > 0 &&
          brace_is_obj.data[brace_is_obj.len - 1U] == (0x80000000U | (delim_depth + 1U))) {
        brace_cls_eq.data[brace_cls_eq.len - 1U] = 0U;
      }
      tok_scope[i] = cur_scope;
      continue;
    }

    if (brace_is_obj.len > 0 && brace_is_obj.data[brace_is_obj.len - 1U] == (0x80000000U | (delim_depth + 1U))) {
      if (is_punct_ch(src, &toks[i], ';')) {
        brace_cls_eq.data[brace_cls_eq.len - 1U] = 0U;
      } else if (is_punct_ch(src, &toks[i], '=')) {
        brace_cls_eq.data[brace_cls_eq.len - 1U] = 1U;
      } else if (brace_cls_eq.data[brace_cls_eq.len - 1U] != 0U && (toks[i].flags & MTF_HAD_NL) != 0) {
        uint32_t pi = prev_code_idx(toks, i);
        if (pi != UINT32_MAX) {
          if (is_punct_ch(src, &toks[i], '[') && is_postfix_update(&toks[pi])) {
            brace_cls_eq.data[brace_cls_eq.len - 1U] = 0U;
          } else if (toks[i].kind == MT_STRING || toks[i].kind == MT_NUMBER) {
            bool prev_ends = is_punct_ch(src, &toks[pi], ')') || is_punct_ch(src, &toks[pi], ']') ||
                             is_punct_ch(src, &toks[pi], '}') || is_postfix_update(&toks[pi]) ||
                             toks[pi].kind == MT_NUMBER || toks[pi].kind == MT_STRING ||
                             toks[pi].kind == MT_REGEX || toks[pi].kind == MT_TEMPLATE ||
                             (toks[pi].kind == MT_IDENT && !is_header_keyword(src, &toks[pi]) &&
                              !tok_eq(src, &toks[pi], "typeof", 6U) && !tok_eq(src, &toks[pi], "void", 4U) &&
                              !tok_eq(src, &toks[pi], "delete", 6U) && !tok_eq(src, &toks[pi], "new", 3U) &&
                              !tok_eq(src, &toks[pi], "await", 5U) && !tok_eq(src, &toks[pi], "yield", 5U) &&
                              !tok_eq(src, &toks[pi], "in", 2U) && !tok_eq(src, &toks[pi], "instanceof", 10U));
            if (prev_ends) brace_cls_eq.data[brace_cls_eq.len - 1U] = 0U;
          }
        }
      }
    }

    /* Mark class field names (`class C { field = 1; static x; }`) as property keys so they NEVER mangle!
     * A field may be spelled like a keyword (`class`, `var`, `typeof`, ...): marked as a key, it neither
     * declares the name on the next line nor lets the line break after it go. */
    if (brace_is_obj.len > 0 && brace_is_obj.data[brace_is_obj.len - 1U] == (0x80000000U | (delim_depth + 1U)) &&
        toks[i].kind == MT_IDENT && !(toks[i].flags & MTF_PROP_ACCESS)) {
      uint32_t pi = prev_code_idx(toks, i);
      uint32_t ni = next_code_idx(toks, n, i);
      bool cls_has_eq = brace_cls_eq.data[brace_cls_eq.len - 1U] != 0U;
      bool prev_ends_class_elem =
          (pi != UINT32_MAX &&
           (is_punct_ch(src, &toks[pi], ')') || is_punct_ch(src, &toks[pi], ']') ||
            is_postfix_update(&toks[pi]) ||
            toks[pi].kind == MT_NUMBER || toks[pi].kind == MT_STRING ||
            toks[pi].kind == MT_REGEX || toks[pi].kind == MT_TEMPLATE ||
            (toks[pi].kind == MT_IDENT && (toks[pi].flags & MTF_OBJ_KEY) != 0U) ||
            (toks[pi].kind == MT_IDENT && !is_header_keyword(src, &toks[pi]) &&
             !tok_eq(src, &toks[pi], "typeof", 6U) && !tok_eq(src, &toks[pi], "void", 4U) &&
             !tok_eq(src, &toks[pi], "delete", 6U) && !tok_eq(src, &toks[pi], "new", 3U) &&
             !is_operator_await_yield(src, &toks[pi]) && !tok_eq(src, &toks[pi], "in", 2U) &&
             !tok_eq(src, &toks[pi], "instanceof", 10U))));
      bool at_field_start = (pi != UINT32_MAX &&
                             (is_punct_ch(src, &toks[pi], '{') || is_punct_ch(src, &toks[pi], ';') ||
                              is_punct_ch(src, &toks[pi], '}') ||
                              (toks[pi].kind == MT_IDENT && tok_eq(src, &toks[pi], "static", 6U)) ||
                              (toks[pi].kind == MT_IDENT && tok_eq(src, &toks[pi], "accessor", 8U) &&
                               !(toks[i].flags & MTF_HAD_NL)) ||
                              ((toks[i].flags & MTF_HAD_NL) != 0 && prev_ends_class_elem &&
                               !is_heritage_extends(src, toks, i) &&
                               !(cls_has_eq && (tok_eq(src, &toks[i], "in", 2U) ||
                                                tok_eq(src, &toks[i], "instanceof", 10U))))));
      if (at_field_start && ni < n &&
          (is_punct_ch(src, &toks[ni], '(') || is_punct_ch(src, &toks[ni], '=') || is_punct_ch(src, &toks[ni], ';') ||
           is_punct_ch(src, &toks[ni], '}') || (toks[ni].flags & MTF_HAD_NL) != 0)) {
        toks[i].flags |= MTF_OBJ_KEY;
        brace_cls_eq.data[brace_cls_eq.len - 1U] = 0U;
      }
    }

    /* Mark class/object member modifiers (`get`/`set`/`static`/`async`) ONLY at container member start so
     * local variables named `async`/`get`/`set`/`static` in expressions (`return async * 3`, `async[0](1)`) still mangle! */
    if (brace_is_obj.len > 0 && toks[i].kind == MT_IDENT && !(toks[i].flags & MTF_PROP_ACCESS)) {
      uint32_t btag = brace_is_obj.data[brace_is_obj.len - 1U];
      bool in_obj_here = (btag == (delim_depth + 1U));
      bool in_cls_here = (btag == (0x80000000U | (delim_depth + 1U)));
      bool is_cls_accessor = (in_cls_here && tok_eq(src, &toks[i], "accessor", 8U));
      if ((in_obj_here || in_cls_here) &&
          (tok_eq(src, &toks[i], "get", 3U) || tok_eq(src, &toks[i], "set", 3U) ||
           tok_eq(src, &toks[i], "async", 5U) ||
           (in_cls_here && tok_eq(src, &toks[i], "static", 6U)) || is_cls_accessor)) {
        uint32_t pi = prev_code_idx(toks, i);
        uint32_t ni = next_code_idx(toks, n, i);
        bool at_mod_start = false;
        if (in_obj_here) {
          at_mod_start = (pi != UINT32_MAX && (is_punct_ch(src, &toks[pi], '{') || is_punct_ch(src, &toks[pi], ',')));
        } else {
          bool prev_ends_cls =
              (pi != UINT32_MAX &&
               (is_punct_ch(src, &toks[pi], ')') || is_punct_ch(src, &toks[pi], ']') ||
                is_postfix_update(&toks[pi]) ||
                toks[pi].kind == MT_NUMBER || toks[pi].kind == MT_STRING ||
                toks[pi].kind == MT_REGEX || toks[pi].kind == MT_TEMPLATE ||
                (toks[pi].kind == MT_IDENT && (toks[pi].flags & MTF_OBJ_KEY) != 0U) ||
            (toks[pi].kind == MT_IDENT && !is_header_keyword(src, &toks[pi]) &&
                 !tok_eq(src, &toks[pi], "typeof", 6U) && !tok_eq(src, &toks[pi], "void", 4U) &&
                 !tok_eq(src, &toks[pi], "delete", 6U) && !tok_eq(src, &toks[pi], "new", 3U) &&
                 !is_operator_await_yield(src, &toks[pi]) && !tok_eq(src, &toks[pi], "in", 2U) &&
                 !tok_eq(src, &toks[pi], "instanceof", 10U))));
          at_mod_start = (pi != UINT32_MAX &&
                          (is_punct_ch(src, &toks[pi], '{') || is_punct_ch(src, &toks[pi], ';') ||
                           is_punct_ch(src, &toks[pi], '}') ||
                           (toks[pi].kind == MT_IDENT && tok_eq(src, &toks[pi], "static", 6U)) ||
                           ((toks[i].flags & MTF_HAD_NL) != 0 && prev_ends_cls)));
        }
        if (at_mod_start && ni < n && (!is_cls_accessor || !(toks[ni].flags & MTF_HAD_NL)) &&
            (toks[ni].kind == MT_IDENT || toks[ni].kind == MT_STRING || toks[ni].kind == MT_NUMBER ||
             (!is_cls_accessor && is_punct_ch(src, &toks[ni], '*')) || is_punct_ch(src, &toks[ni], '[') ||
             (in_cls_here && tok_eq(src, &toks[i], "static", 6U) && is_punct_ch(src, &toks[ni], '{')))) {
          toks[i].flags |= MTF_OBJ_KEY;
          if (in_cls_here) brace_cls_eq.data[brace_cls_eq.len - 1U] = 0U;
        }
      }
    }

    /* Mark object literal keys & shorthand properties (only at the object's own delimiter depth!). */
    if (brace_is_obj.len > 0 && brace_is_obj.data[brace_is_obj.len - 1U] == delim_depth + 1U &&
        toks[i].kind == MT_IDENT && !(toks[i].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY))) {
      uint32_t pi = prev_code_idx(toks, i);
      uint32_t ni = next_code_idx(toks, n, i);
      bool at_prop_start = (pi != UINT32_MAX && (is_punct_ch(src, &toks[pi], '{') || is_punct_ch(src, &toks[pi], ',')));
      if (at_prop_start && ni < n) {
        if (is_punct_ch(src, &toks[ni], ':') || is_punct_ch(src, &toks[ni], '(')) {
          toks[i].flags |= MTF_OBJ_KEY;
        } else if (is_punct_ch(src, &toks[ni], ',') || is_punct_ch(src, &toks[ni], '}') ||
                   is_punct_ch(src, &toks[ni], '=')) {
          /* Shorthand property `{ x }` or destructuring default `{ x = 0 } = ...`: expands to `x:mangled` if mangled */
          toks[i].flags |= MTF_SHORTHAND;
        }
      }
    }

    /* Class / object method definition: ONLY directly inside a class body (outside field `=` initializers) or object literal `{ ... }`! */
    bool in_method_container = (brace_is_obj.len > 0 &&
                                ((brace_is_obj.data[brace_is_obj.len - 1U] == (delim_depth + 1U)) ||
                                 (brace_is_obj.data[brace_is_obj.len - 1U] == (0x80000000U | (delim_depth + 1U)) &&
                                  brace_cls_eq.len > 0 && brace_cls_eq.data[brace_cls_eq.len - 1U] == 0U)));
    if (in_method_container && (toks[i].kind == MT_IDENT || toks[i].kind == MT_STRING ||
                                toks[i].kind == MT_NUMBER || is_punct_ch(src, &toks[i], ']'))) {
      uint32_t j = next_code_idx(toks, n, i);
      if (j < n && is_punct_ch(src, &toks[j], '(')) {
        uint32_t key = is_punct_ch(src, &toks[i], ']') ? find_open_delimiter_back(src, toks, i, '[', ']') : i;
        uint32_t pi = key == UINT32_MAX ? UINT32_MAX : prev_code_idx(toks, key);
        bool method_prev = (pi != UINT32_MAX &&
                            ((toks[i].flags & MTF_OBJ_KEY) || is_punct_ch(src, &toks[pi], '{') || is_punct_ch(src, &toks[pi], '}') ||
                             is_punct_ch(src, &toks[pi], ';') || is_punct_ch(src, &toks[pi], ',') ||
                             is_punct_ch(src, &toks[pi], '*') ||
                             /* a field name (`typeof\n m() {}`) ends its element at the line break */
                             (toks[pi].kind == MT_IDENT && (toks[pi].flags & MTF_OBJ_KEY) != 0U &&
                              (toks[i].flags & MTF_HAD_NL) != 0U) ||
                             (toks[pi].kind == MT_IDENT &&
                              (tok_eq(src, &toks[pi], "static", 6U) || tok_eq(src, &toks[pi], "async", 5U) ||
                               tok_eq(src, &toks[pi], "get", 3U) || tok_eq(src, &toks[pi], "set", 3U)))));
        if (method_prev) {
          uint32_t close_p = find_matching_delim(src, toks, n, j, '(', ')');
          if (close_p < n) {
            uint32_t after_p = next_code_idx(toks, n, close_p);
            if (after_p < n && is_punct_ch(src, &toks[after_p], '{') && fn_body_scope[after_p] < 0) {
              toks[i].flags |= MTF_OBJ_KEY;
              int32_t fn_scope = scope_push(sc, tok_scope[i] >= 0 ? tok_scope[i] : cur_scope, true);
              if (fn_scope >= 0) {
                min_param_scan_t pscan = { 0U, false };
                bool complex_param = false;
                bool has_default_param = false;
                for (uint32_t k = j + 1U; k < close_p; k++) {
                  tok_scope[k] = fn_scope;
                  bool binding_pos = param_scan_step(src, &toks[k], &pscan, &complex_param, &has_default_param);
                  if (binding_pos && !complex_param && toks[k].kind == MT_IDENT) {
                    uint32_t pk = prev_code_idx(toks, k);
                    bool is_param_pos = (pk == j) || (pk != UINT32_MAX && is_punct_ch(src, &toks[pk], ',')) ||
                                        (pk != UINT32_MAX && toks[pk].kind == MT_PUNCT && toks[pk].len == 3U &&
                                         src[toks[pk].start] == '.');
                    if (is_param_pos) {
                      bool ppin = ((opts->flags & TMT_MIN_KEEP_NAMES) != 0) && is_keep_names_fn_init(src, toks, n, k);
                      int32_t psid = scope_declare_tok(sc, src, fn_scope, &toks[k], false, ppin);
                      toks[k].sym_id = psid;
                    }
                  }
                }
                if (complex_param) {
                  scope_declare_destruct_pinned(sc, src, toks, n, j + 1U, close_p, fn_scope, false);
                }
                if (has_default_param) {
                  int32_t bs = scope_push(sc, fn_scope, true);
                  if (bs >= 0) {
                    sc->scopes[bs].is_default_body = true;
                    sc->scopes[fn_scope].collision_child = bs;
                  }
                  fn_body_scope[after_p] = bs;
                } else {
                  fn_body_scope[after_p] = fn_scope;
                }
              }
              continue;
            }
          }
        }
      }
    }

    /* Arrow function: single-ident `param => ...` */
    if (toks[i].kind == MT_IDENT && !(toks[i].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY))) {
      uint32_t ni = next_code_idx(toks, n, i);
      if (ni < n && toks[ni].kind == MT_PUNCT && toks[ni].len == 2U &&
          src[toks[ni].start] == '=' && src[toks[ni].start + 1U] == '>') {
        int32_t arrow_scope = scope_push(sc, tok_scope[i] >= 0 ? tok_scope[i] : cur_scope, true);
        if (arrow_scope >= 0) {
          int32_t psid = scope_declare_tok(sc, src, arrow_scope, &toks[i], false, false);
          toks[i].sym_id = psid;
          tok_scope[i] = arrow_scope;
          uint32_t body = next_code_idx(toks, n, ni);
          if (body < n && is_punct_ch(src, &toks[body], '{')) {
            fn_body_scope[body] = arrow_scope;
          } else if (body < n) {
            /* Expression-body arrow function: tag tokens until enclosing delimiter at depth 0 */
            uint32_t pdep = 0, bdep = 0, cdep = 0, questions = 0;
            for (uint32_t k = body; k < n; k++) {
              if (pdep == 0 && bdep == 0 && cdep == 0 &&
                  (is_punct_ch(src, &toks[k], ')') || is_punct_ch(src, &toks[k], ']') ||
                   is_punct_ch(src, &toks[k], '}') || is_punct_ch(src, &toks[k], ';') ||
                   is_punct_ch(src, &toks[k], ',') || tmpl_closes_subst(src, &toks[k]) ||
                   is_concise_arrow_asi_end(src, toks, k, body, false, is_mod))) {
                break;
              }
              if (pdep == 0 && bdep == 0 && cdep == 0) {
                if (is_punct_ch(src, &toks[k], '?')) questions++;
                else if (is_punct_ch(src, &toks[k], ':')) {
                  if (questions == 0) break; /* The enclosing conditional's alternate. */
                  questions--;
                }
              }
              if (tok_scope[k] < arrow_scope) tok_scope[k] = arrow_scope;
              if (is_punct_ch(src, &toks[k], '(')) pdep++;
              else if (is_punct_ch(src, &toks[k], ')') && pdep > 0) pdep--;
              else if (is_punct_ch(src, &toks[k], '[')) bdep++;
              else if (is_punct_ch(src, &toks[k], ']') && bdep > 0) bdep--;
              else if (is_punct_ch(src, &toks[k], '{')) cdep++;
              else if (is_punct_ch(src, &toks[k], '}') && cdep > 0) cdep--;
              else if (toks[k].kind == MT_TEMPLATE) {
                if (tmpl_closes_subst(src, &toks[k]) && cdep > 0) cdep--;
                if (tmpl_opens_subst(src, &toks[k])) cdep++;
              }
            }
          }
        }
        continue;
      }
    }

    /* Arrow function: parenthesized `(a, b) => ...` (O(1) filtered by MTF_ARROW_PAREN!) */
    if ((toks[i].flags & MTF_ARROW_PAREN) != 0 && is_punct_ch(src, &toks[i], '(')) {
      uint32_t close_p = find_matching_delim(src, toks, n, i, '(', ')');
      if (close_p < n) {
        uint32_t after_p = next_code_idx(toks, n, close_p);
        if (after_p < n && toks[after_p].kind == MT_PUNCT && toks[after_p].len == 2U &&
            src[toks[after_p].start] == '=' && src[toks[after_p].start + 1U] == '>') {
          int32_t arrow_scope = scope_push(sc, tok_scope[i] >= 0 ? tok_scope[i] : cur_scope, true);
          if (arrow_scope >= 0) {
            min_param_scan_t pscan = { 0U, false };
            bool complex_param = false;
            bool has_default_param = false;
            for (uint32_t k = i + 1U; k < close_p; k++) {
              if (tok_scope[k] < arrow_scope) tok_scope[k] = arrow_scope;
              bool binding_pos = param_scan_step(src, &toks[k], &pscan, &complex_param, &has_default_param);
              if (binding_pos && !complex_param && toks[k].kind == MT_IDENT) {
                uint32_t pk = prev_code_idx(toks, k);
                bool is_param_pos = (pk == i) || (pk != UINT32_MAX && is_punct_ch(src, &toks[pk], ',')) ||
                                    (pk != UINT32_MAX && toks[pk].kind == MT_PUNCT && toks[pk].len == 3U &&
                                     src[toks[pk].start] == '.');
                if (is_param_pos) {
                  bool ppin = ((opts->flags & TMT_MIN_KEEP_NAMES) != 0) && is_keep_names_fn_init(src, toks, n, k);
                  int32_t psid = scope_declare_tok(sc, src, arrow_scope, &toks[k], false, ppin);
                  toks[k].sym_id = psid;
                }
              }
            }
            if (complex_param) {
              scope_declare_destruct_pinned(sc, src, toks, n, i + 1U, close_p, arrow_scope, false);
            }
            uint32_t body = next_code_idx(toks, n, after_p);
            if (body < n && is_punct_ch(src, &toks[body], '{')) {
              if (has_default_param) {
                int32_t bs = scope_push(sc, arrow_scope, true);
                if (bs >= 0) {
                  sc->scopes[bs].is_default_body = true;
                  sc->scopes[arrow_scope].collision_child = bs;
                }
                fn_body_scope[body] = bs;
              } else {
                fn_body_scope[body] = arrow_scope;
              }
            } else if (body < n) {
              uint32_t pdep = 0, bdep = 0, cdep = 0, questions = 0;
              for (uint32_t k = body; k < n; k++) {
                if (pdep == 0 && bdep == 0 && cdep == 0 &&
                    (is_punct_ch(src, &toks[k], ')') || is_punct_ch(src, &toks[k], ']') ||
                     is_punct_ch(src, &toks[k], '}') || is_punct_ch(src, &toks[k], ';') ||
                     is_punct_ch(src, &toks[k], ',') || tmpl_closes_subst(src, &toks[k]) ||
                     is_concise_arrow_asi_end(src, toks, k, body, false, is_mod))) {
                  break;
                }
                if (pdep == 0 && bdep == 0 && cdep == 0) {
                  if (is_punct_ch(src, &toks[k], '?')) questions++;
                  else if (is_punct_ch(src, &toks[k], ':')) {
                    if (questions == 0) break; /* The enclosing conditional's alternate. */
                    questions--;
                  }
                }
                if (tok_scope[k] < arrow_scope) tok_scope[k] = arrow_scope;
                if (is_punct_ch(src, &toks[k], '(')) pdep++;
                else if (is_punct_ch(src, &toks[k], ')') && pdep > 0) pdep--;
                else if (is_punct_ch(src, &toks[k], '[')) bdep++;
                else if (is_punct_ch(src, &toks[k], ']') && bdep > 0) bdep--;
                else if (is_punct_ch(src, &toks[k], '{')) cdep++;
                else if (is_punct_ch(src, &toks[k], '}') && cdep > 0) cdep--;
                else if (toks[k].kind == MT_TEMPLATE) {
                  if (tmpl_closes_subst(src, &toks[k]) && cdep > 0) cdep--;
                  if (tmpl_opens_subst(src, &toks[k])) cdep++;
                }
              }
            }
          }
          continue;
        }
      }
    }

    if (toks[i].kind != MT_IDENT || (toks[i].flags & MTF_PROP_ACCESS)) continue;

    int32_t eff_scope = (tok_scope[i] >= 0) ? tok_scope[i] : cur_scope;
    const bool is_key = (toks[i].flags & MTF_OBJ_KEY) != 0U; /* `{ eval: 1 }`, `{ with() {} }` */

    /* Escaped identifiers that spell `eval` (`\u0065val(...)`) or contain malformed escapes deopt scopes;
     * valid escaped variable/parameter/import/export names decode canonically so `longV\u0061lue => longValue` matches! */
    if (toks[i].flags & MTF_HAS_ESCAPE) {
      const uint8_t *ep = NULL;
      uint32_t el = 0U, eoff = 0U;
      bool epool = false;
      bool dec_ok = min_ident_canonical(sc, src, &toks[i], &ep, &el, &eoff, &epool);
      if (!dec_ok || (!is_key && el == 4U && memcmp(ep, "eval", 4U) == 0)) {
        scope_mark_deopt(sc, eff_scope);
        scope_mark_taint(sc, eff_scope);
      }
      continue;
    }

    if (!is_key && tok_eq(src, &toks[i], "eval", 4U)) {
      scope_mark_deopt(sc, eff_scope);
      scope_mark_taint(sc, eff_scope);
      continue;
    }
    if (!is_key && tok_eq(src, &toks[i], "with", 4U)) {
      uint32_t nw = next_code_idx(toks, n, i);
      if (nw < n && is_punct_ch(src, &toks[nw], '(')) {
        scope_mark_deopt(sc, eff_scope);
        scope_mark_taint(sc, eff_scope);
      }
      continue;
    }

    /* ESM `import` declarations at module root: pin imported local bindings, ignore external names */
    if (is_mod && cur_scope == root && !(toks[i].flags & MTF_OBJ_KEY) && tok_eq(src, &toks[i], "import", 6U)) {
      uint32_t j = next_code_idx(toks, n, i);
      if (j < n && (toks[j].kind == MT_IDENT || toks[j].kind == MT_STRING ||
                    is_punct_ch(src, &toks[j], '{') || is_punct_ch(src, &toks[j], '*'))) {
        if (toks[j].kind == MT_STRING) {
          i = j;
          continue;
        }
        enum { IMPORT_LOCAL, IMPORT_NAME, IMPORT_AS, IMPORT_FROM } part = IMPORT_LOCAL;
        bool in_braces = false;
        while (j < n && (in_braces || toks[j].kind != MT_STRING) && !is_punct_ch(src, &toks[j], ';')) {
          tok_scope[j] = root;
          if (is_punct_ch(src, &toks[j], '{')) {
            in_braces = true;
            part = IMPORT_NAME;
          } else if (is_punct_ch(src, &toks[j], '}')) {
            in_braces = false;
            part = IMPORT_FROM;
          } else if (is_punct_ch(src, &toks[j], ',')) {
            part = in_braces ? IMPORT_NAME : IMPORT_LOCAL;
          } else if (is_punct_ch(src, &toks[j], '*') || toks[j].kind == MT_STRING) {
            part = IMPORT_AS;
          } else if (toks[j].kind == MT_IDENT) {
            /* An unaliased name in braces is itself a local, even when spelled as or from. */
            uint32_t nj = next_code_idx(toks, n, j);
            if (part == IMPORT_NAME && nj < n && toks[nj].kind == MT_IDENT &&
                !(toks[nj].flags & MTF_HAS_ESCAPE) && tok_eq(src, &toks[nj], "as", 2U)) {
              toks[j].flags |= MTF_OBJ_KEY;
              part = IMPORT_AS;
            } else if (part == IMPORT_AS || part == IMPORT_FROM) {
              toks[j].flags |= MTF_OBJ_KEY;
              if (part == IMPORT_AS) part = IMPORT_LOCAL;
            } else {
              toks[j].sym_id = scope_declare_tok(sc, src, root, &toks[j], false, true);
              part = IMPORT_FROM;
            }
          }
          j++;
        }
        if (j < n) i = j;
        continue;
      }
    }

    /* ESM `export` declarations at module root */
    if (is_mod && cur_scope == root && tok_eq(src, &toks[i], "export", 6U)) {
      uint32_t j = next_code_idx(toks, n, i);
      if (j < n && is_punct_ch(src, &toks[j], '{')) {
        uint32_t close_b = find_matching_delim(src, toks, n, j, '{', '}');
        if (close_b < n) {
          for (uint32_t ts = j; ts <= close_b; ts++) tok_scope[ts] = root;
          uint32_t after_b = next_code_idx(toks, n, close_b);
          bool is_reexport = (after_b < n && toks[after_b].kind == MT_IDENT &&
                              !(toks[after_b].flags & MTF_HAS_ESCAPE) && tok_eq(src, &toks[after_b], "from", 4U));
          if (is_reexport) {
            for (uint32_t k = j + 1U; k < close_b; k++) {
              if (toks[k].kind == MT_IDENT) toks[k].flags |= MTF_OBJ_KEY;
            }
            toks[after_b].flags |= MTF_OBJ_KEY;
          } else {
            uint32_t k = next_code_idx(toks, n, j);
            while (k < close_b) {
              if (toks[k].kind == MT_IDENT) {
                uint32_t nk = next_code_idx(toks, n, k);
                if (nk < close_b && toks[nk].kind == MT_IDENT &&
                    !(toks[nk].flags & MTF_HAS_ESCAPE) && tok_eq(src, &toks[nk], "as", 2U)) {
                  toks[nk].flags |= MTF_OBJ_KEY;
                  uint32_t ek = next_code_idx(toks, n, nk);
                  if (ek < close_b && toks[ek].kind == MT_IDENT) toks[ek].flags |= MTF_OBJ_KEY;
                  k = next_code_idx(toks, n, ek < close_b ? ek : nk);
                  continue;
                } else {
                  toks[k].flags |= MTF_EXPORT_SHORTHAND;
                }
              }
              k = next_code_idx(toks, n, k);
            }
          }
          i = close_b;
          continue;
        }
      } else if (j < n && is_punct_ch(src, &toks[j], '*')) {
        uint32_t k = next_code_idx(toks, n, j);
        /* A quoted name after `as` precedes the actual module specifier. */
        if (k < n && tok_is_plain_word(src, &toks[k], "as", 2U)) {
          toks[k].flags |= MTF_OBJ_KEY;
          k = next_code_idx(toks, n, k);
          if (k < n && toks[k].kind == MT_STRING) k = next_code_idx(toks, n, k);
        }
        while (k < n && toks[k].kind != MT_STRING && !is_punct_ch(src, &toks[k], ';')) {
          if (toks[k].kind == MT_IDENT) toks[k].flags |= MTF_OBJ_KEY;
          k++;
        }
        if (k < n) i = k;
        continue;
      }
      continue;
    }

    /* `class [Name]` declaration / expression */
    if (tok_eq(src, &toks[i], "class", 5U) && !(toks[i].flags & MTF_OBJ_KEY)) {
      /* A class head continues with a name, `extends` or its body. Anything else (`class(){}`, `class = 1`
       * in a class body) is a member that happens to be spelled `class`. */
      uint32_t head_next = next_code_idx(toks, n, i);
      if (head_next >= n || (toks[head_next].kind != MT_IDENT && !is_punct_ch(src, &toks[head_next], '{'))) continue;
      uint32_t class_body = find_class_body_brace(src, toks, n, i);
      if (class_body < n && !u32_stack_push(&class_body_braces, class_body)) { sc->oom = true; break; }
      uint32_t pi = prev_code_idx(toks, i);
      bool is_export_decl = (pi != UINT32_MAX && toks[pi].kind == MT_IDENT && tok_eq(src, &toks[pi], "export", 6U));
      if (pi != UINT32_MAX && toks[pi].kind == MT_IDENT && tok_eq(src, &toks[pi], "default", 7U)) {
        uint32_t ppi = prev_code_idx(toks, pi);
        is_export_decl = ppi != UINT32_MAX && toks[ppi].kind == MT_IDENT && tok_eq(src, &toks[ppi], "export", 6U);
      }
      bool is_stmt_pos = (pi == UINT32_MAX || is_export_decl || (toks[pi].flags & MTF_CASE_COLON) ||
                          is_punct_ch(src, &toks[pi], ';') || is_punct_ch(src, &toks[pi], '{') ||
                          is_punct_ch(src, &toks[pi], '}') ||
                          ((toks[i].flags & MTF_HAD_NL) != 0 &&
                           (is_punct_ch(src, &toks[pi], ')') || is_punct_ch(src, &toks[pi], ']') ||
                            toks[pi].kind == MT_IDENT || toks[pi].kind == MT_NUMBER ||
                            toks[pi].kind == MT_STRING || toks[pi].kind == MT_TEMPLATE)));
      /* A newline after a unary operator still introduces a class expression. */
      bool check_expr = !is_stmt_pos || (pi != UINT32_MAX && toks[pi].kind == MT_IDENT && !is_export_decl);
      uint32_t class_close = check_expr && class_body < n ? find_matching_delim(src, toks, n, class_body, '{', '}') : n;
      bool is_class_expr = class_close < n && (toks[class_close].flags & MTF_EXPR_VALUE) != 0;
      if (is_stmt_pos && !is_class_expr) {
        uint32_t j = next_code_idx(toks, n, i);
        if (j < n && toks[j].kind == MT_IDENT && !tok_eq(src, &toks[j], "extends", 7U)) {
          bool pin = (!is_mod && cur_scope == root) || is_export_decl || ((opts->flags & TMT_MIN_KEEP_NAMES) != 0);
          int32_t csid = scope_declare_tok(sc, src, cur_scope, &toks[j], false, pin);
          toks[j].sym_id = csid;
        }
      } else if (class_body < n) {
        uint32_t j = next_code_idx(toks, n, i);
        if (is_class_expr && j < n && toks[j].kind == MT_IDENT && !tok_eq(src, &toks[j], "extends", 7U)) {
          /* The name of a class expression is bound in the class only, heritage included: it is neither an
           * outer binding nor a free name (`define` leaves it). */
          int32_t class_scope = scope_push(sc, tok_scope[i] >= 0 ? tok_scope[i] : cur_scope, false);
          if (class_scope >= 0) {
            /* Kept as written, with or without `keepNames`: until now such a name was never renamed (it was
             * read as a free name), and code reads it through `.name`. */
            toks[j].sym_id = scope_declare_tok(sc, src, class_scope, &toks[j], false, true);
            for (uint32_t k = j; k <= class_body; k++) tok_scope[k] = class_scope;
          }
        }
      }
      continue;
    }

    /* `function [name](params) { ... }` (not a class field spelled `function`) */
    if (tok_eq(src, &toks[i], "function", 8U) && !(toks[i].flags & MTF_OBJ_KEY)) {
      uint32_t pi = prev_code_idx(toks, i);
      bool is_export_decl = false;
      if (pi != UINT32_MAX && toks[pi].kind == MT_IDENT) {
        if (tok_eq(src, &toks[pi], "export", 6U)) is_export_decl = true;
        else if (tok_eq(src, &toks[pi], "async", 5U)) {
          uint32_t ppi = prev_code_idx(toks, pi);
          if (ppi != UINT32_MAX && toks[ppi].kind == MT_IDENT && tok_eq(src, &toks[ppi], "export", 6U)) {
            is_export_decl = true;
          }
        }
      }
      uint32_t j = next_code_idx(toks, n, i);
      if (j < n && is_punct_ch(src, &toks[j], '*')) j = next_code_idx(toks, n, j);
      uint32_t expr_name_tok = UINT32_MAX;
      if (j < n && toks[j].kind == MT_IDENT) {
        bool pin = (!is_mod && cur_scope == root) || is_export_decl || ((opts->flags & TMT_MIN_KEEP_NAMES) != 0);
        min_fn_kind_t fn_kind = function_is_expression(src, toks, i, is_mod);
        if (fn_kind != MIN_FN_DECLARATION) {
          /* The name of a function expression is bound only inside the function: declare it in the
           * function's own scope below, so it neither captures nor is captured by an outer binding. */
          expr_name_tok = j;
          if (fn_kind == MIN_FN_EITHER &&
              !u32_pairs_push(&blkfn, &blkfn_count, &blkfn_cap, j, MIN_KEEP_NAME_EVERYWHERE)) {
            sc->oom = true; /* reported after this pass, which frees every buffer */
          }
        } else if (scope_nearest_fn(sc, cur_scope) != cur_scope) {
          if (is_mod) {
            /* Module code is strict: the declaration is scoped to its block. */
            toks[j].sym_id = scope_declare_tok(sc, src, cur_scope, &toks[j], false, pin);
          } else {
            /* Declaration in a block of a script: block-scoped in strict code, and additionally visible
             * in the whole function in sloppy code (Annex B). Bind both scopes and keep the name; the
             * binding a strict reader would reach outside the function is pinned after this pass, so
             * either reading of a same-named reference stays correct. */
            scope_declare_tok(sc, src, cur_scope, &toks[j], false, true);
            toks[j].sym_id = scope_declare_tok(sc, src, cur_scope, &toks[j], true, true);
            if (!u32_pairs_push(&blkfn, &blkfn_count, &blkfn_cap, j, (uint32_t)cur_scope)) {
              sc->oom = true; /* reported after this pass, which frees every buffer */
            }
          }
        } else {
          int32_t sid = scope_declare_tok(sc, src, cur_scope, &toks[j], true, pin);
          toks[j].sym_id = sid;
        }
        j = next_code_idx(toks, n, j);
      }
      if (j < n && is_punct_ch(src, &toks[j], '(')) {
        uint32_t close_p = find_matching_delim(src, toks, n, j, '(', ')');
        if (close_p < n) {
          uint32_t after_p = next_code_idx(toks, n, close_p);
          if (after_p < n && is_punct_ch(src, &toks[after_p], '{')) {
            int32_t fn_scope = scope_push(sc, tok_scope[i] >= 0 ? tok_scope[i] : cur_scope, true);
            if (fn_scope >= 0) {
              if (expr_name_tok != UINT32_MAX) {
                bool epin = (opts->flags & TMT_MIN_KEEP_NAMES) != 0;
                toks[expr_name_tok].sym_id = scope_declare_tok(sc, src, fn_scope, &toks[expr_name_tok], false, epin);
              }
              min_param_scan_t pscan = { 0U, false };
              bool complex_param = false;
              bool has_default_param = false;
              for (uint32_t k = j + 1U; k < close_p; k++) {
                tok_scope[k] = fn_scope;
                bool binding_pos = param_scan_step(src, &toks[k], &pscan, &complex_param, &has_default_param);
                if (binding_pos && !complex_param && toks[k].kind == MT_IDENT) {
                  uint32_t pk = prev_code_idx(toks, k);
                  bool is_param_pos = (pk == j) || (pk != UINT32_MAX && is_punct_ch(src, &toks[pk], ',')) ||
                                      (pk != UINT32_MAX && toks[pk].kind == MT_PUNCT && toks[pk].len == 3U &&
                                       src[toks[pk].start] == '.');
                  if (is_param_pos) {
                    bool ppin = ((opts->flags & TMT_MIN_KEEP_NAMES) != 0) && is_keep_names_fn_init(src, toks, n, k);
                    int32_t psid = scope_declare_tok(sc, src, fn_scope, &toks[k], false, ppin);
                    toks[k].sym_id = psid;
                  }
                }
              }
              if (complex_param) {
                scope_declare_destruct_pinned(sc, src, toks, n, j + 1U, close_p, fn_scope, false);
              }
              if (has_default_param) {
                int32_t bs = scope_push(sc, fn_scope, true);
                if (bs >= 0) {
                  sc->scopes[bs].is_default_body = true;
                  sc->scopes[fn_scope].collision_child = bs;
                }
                fn_body_scope[after_p] = bs;
              } else {
                fn_body_scope[after_p] = fn_scope;
              }
            }
          }
        }
      }
      continue;
    }

    /* Mark closing `)` of `do ... while (...)` as an implicit statement boundary for subsequent `let` declarations */
    if (tok_eq(src, &toks[i], "do", 2U) && !(toks[i].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY))) {
      uint32_t dend = find_single_stmt_end(src, toks, n, i, 0U, is_mod);
      if (dend < n && is_punct_ch(src, &toks[dend], ')')) toks[dend].flags |= MTF_DO_WHILE_END;
    }

    /* `const` / `let` / `var` / [`await`] `using` (including multi-declarator `const a = 1, b = 2;`) */
    /* A class field spelled `var`/`let`/`const` is a key, not a declaration of the name after it. */
    bool decl_kw_ok = (toks[i].flags & MTF_OBJ_KEY) == 0U;
    bool is_var = decl_kw_ok && tok_eq(src, &toks[i], "var", 3U);
    bool is_let = decl_kw_ok && tok_eq(src, &toks[i], "let", 3U) && toks[i].sym_id < 0;
    bool is_const = decl_kw_ok && tok_eq(src, &toks[i], "const", 5U);
    bool is_using = decl_kw_ok && toks[i].sym_id < 0 && !(toks[i].flags & (MTF_PROP_ACCESS | MTF_HAS_ESCAPE)) &&
                    tok_eq(src, &toks[i], "using", 5U);
    uint32_t decl_start = i;
    if (is_using) {
      uint32_t prev = prev_code_idx(toks, i);
      if (prev != UINT32_MAX && !(toks[i].flags & MTF_HAD_NL) && is_operator_await_yield(src, &toks[prev]) &&
          tok_eq(src, &toks[prev], "await", 5U)) decl_start = prev;
    }
    if (is_let || is_using) {
      uint32_t lpi = prev_code_idx(toks, decl_start);
      uint32_t lni = next_code_idx(toks, n, i);
      bool is_for_lparen = false;
      if (lpi != UINT32_MAX && is_punct_ch(src, &toks[lpi], '(')) {
        uint32_t lppi = prev_code_idx(toks, lpi);
        if (lppi != UINT32_MAX && toks[lppi].kind == MT_IDENT && tok_eq(src, &toks[lppi], "for", 3U)) {
          is_for_lparen = true;
        } else if (lppi != UINT32_MAX && toks[lppi].kind == MT_IDENT && tok_eq(src, &toks[lppi], "await", 5U)) {
          uint32_t lpppi = prev_code_idx(toks, lppi);
          if (lpppi != UINT32_MAX && toks[lpppi].kind == MT_IDENT && tok_eq(src, &toks[lpppi], "for", 3U)) {
            is_for_lparen = true;
          }
        }
      }
      bool at_stmt_or_for = (lpi == UINT32_MAX || is_for_lparen ||
                             (is_punct_ch(src, &toks[lpi], ';') && !(toks[lpi].flags & MTF_NO_STMT_START)) ||
                             is_punct_ch(src, &toks[lpi], '{') || is_punct_ch(src, &toks[lpi], '}') ||
                             (is_punct_ch(src, &toks[lpi], ')') && (toks[lpi].flags & MTF_DO_WHILE_END) != 0U) ||
                             (is_punct_ch(src, &toks[lpi], ':') && !(toks[lpi].flags & MTF_NO_STMT_START)) ||
                             (toks[lpi].kind == MT_IDENT && tok_eq(src, &toks[lpi], "export", 6U)) ||
                             (had_nl_between(src, src_len, toks, n, lpi, decl_start) &&
                              (((toks[lpi].flags & MTF_EXPR_VALUE) != 0U &&
                                !(toks[lpi].kind == MT_IDENT && tok_eq(src, &toks[lpi], "var", 3U))) ||
                               (toks[lpi].kind == MT_IDENT && (tok_eq(src, &toks[lpi], "return", 6U) ||
                                                               tok_eq(src, &toks[lpi], "break", 5U) ||
                                                               tok_eq(src, &toks[lpi], "continue", 8U) ||
                                                               tok_eq(src, &toks[lpi], "debugger", 8U) ||
                                                               tok_eq(src, &toks[lpi], "yield", 5U))))));
      bool next_starts_binding = false;
      if (lni < n) {
        if (is_punct_ch(src, &toks[lni], '{') || is_punct_ch(src, &toks[lni], '[')) {
          next_starts_binding = true;
        } else if (toks[lni].kind == MT_IDENT) {
          /* `of` may be the declared name (`let of = 1`, `for (let of of xs)`); `in` and every other
           * reserved word never is, so `let` before one of them is an identifier (`let\nin\n({})`). */
          if (tok_eq(src, &toks[lni], "of", 2U)) {
            uint32_t lnni = next_code_idx(toks, n, lni);
            if ((!is_for_lparen && (lnni >= n || had_nl_between(src, src_len, toks, n, lni, lnni) || is_punct_ch(src, &toks[lnni], '}'))) ||
                (lnni < n && (is_punct_ch(src, &toks[lnni], '=') || is_punct_ch(src, &toks[lnni], ';') ||
                              is_punct_ch(src, &toks[lnni], ',') ||
                              (toks[lnni].kind == MT_IDENT &&
                               (tok_eq(src, &toks[lnni], "of", 2U) || tok_eq(src, &toks[lnni], "in", 2U)))))) {
              next_starts_binding = true;
            }
          } else if (!is_always_reserved_word(src, toks[lni].start, toks[lni].len)) {
            next_starts_binding = true;
          }
        }
      }
      if (is_using && next_starts_binding) {
        /* Resource declarations require a same-line identifier and an initializer or for-of head. */
        uint32_t after = next_code_idx(toks, n, lni);
        /* In for (using of expr), even when expr is named of, using is the assignment target. */
        next_starts_binding = toks[lni].kind == MT_IDENT && !(toks[lni].flags & MTF_HAD_NL) &&
                              !(is_for_lparen && decl_start == i && tok_eq(src, &toks[lni], "of", 2U)) &&
                              after < n && (is_punct_ch(src, &toks[after], '=') ||
                                            (is_for_lparen && tok_eq(src, &toks[after], "of", 2U)));
      }
      if (!at_stmt_or_for || !next_starts_binding) is_let = is_using = false;
      else toks[i].flags |= MTF_KEYWORD;
    }
    if (is_var || is_let || is_const || is_using) {
      uint32_t pi = prev_code_idx(toks, decl_start);
      bool is_export_decl = (pi != UINT32_MAX && toks[pi].kind == MT_IDENT && tok_eq(src, &toks[pi], "export", 6U));
      /* `for (let/const ...)` lexical loop bindings belong to a dedicated loop scope, never leaking to enclosing scope! */
      int32_t decl_scope = cur_scope;
      bool is_for_hdr = false;
      if (pi != UINT32_MAX && is_punct_ch(src, &toks[pi], '(')) {
        uint32_t ppi = prev_code_idx(toks, pi);
        is_for_hdr = (ppi != UINT32_MAX && toks[ppi].kind == MT_IDENT && tok_eq(src, &toks[ppi], "for", 3U));
        if (!is_for_hdr && ppi != UINT32_MAX && toks[ppi].kind == MT_IDENT && tok_eq(src, &toks[ppi], "await", 5U)) {
          uint32_t pppi = prev_code_idx(toks, ppi);
          if (pppi != UINT32_MAX && toks[pppi].kind == MT_IDENT && tok_eq(src, &toks[pppi], "for", 3U)) is_for_hdr = true;
        }
        if (is_for_hdr && !is_var) {
          uint32_t close_for = find_matching_delim(src, toks, n, pi, '(', ')');
          if (close_for < n) {
            int32_t fs = scope_push(sc, tok_scope[i] >= 0 ? tok_scope[i] : cur_scope, false);
            if (fs >= 0) {
              decl_scope = fs;
              for (uint32_t fk = i; fk <= close_for; fk++) {
                if (tok_scope[fk] < fs) tok_scope[fk] = fs;
              }
              uint32_t after_for = next_code_idx(toks, n, close_for);
              if (after_for < n && is_punct_ch(src, &toks[after_for], '{')) {
                /* The body block is a scope of its own inside the loop scope: a name it declares is
                 * not what the same name in the loop's head refers to (`for (const x of xs) { const xs = x; }`). */
                if (tok_scope[after_for] < fs) tok_scope[after_for] = fs;
              } else if (after_for < n) {
                uint32_t end_for_body = find_single_stmt_end(src, toks, n, after_for, 0U, is_mod);
                for (uint32_t fk = after_for; fk <= end_for_body && fk < n; fk++) {
                  if (tok_scope[fk] < fs) tok_scope[fk] = fs;
                }
              }
            }
          }
        }
      }
      bool pin = (!is_mod && decl_scope == root) || is_export_decl;
      uint32_t j = next_code_idx(toks, n, i);
      while (j < n) {
        if (toks[j].kind == MT_IDENT && !(toks[j].flags & MTF_PROP_ACCESS)) {
          /* If keepNames and initializer is a function/arrow, pin the binding */
          bool keep_fn_name = false;
          if ((opts->flags & TMT_MIN_KEEP_NAMES) != 0) {
            uint32_t eq = next_code_idx(toks, n, j);
            if (eq < n && is_punct_ch(src, &toks[eq], '=')) {
              uint32_t rhs = next_code_idx(toks, n, eq);
              uint32_t rhs_nx = (rhs < n) ? next_code_idx(toks, n, rhs) : n;
              if (rhs < n && (tok_eq(src, &toks[rhs], "function", 8U) ||
                              tok_eq(src, &toks[rhs], "class", 5U) ||
                              tok_eq(src, &toks[rhs], "async", 5U) ||
                              is_punct_ch(src, &toks[rhs], '(') ||
                              (toks[rhs].kind == MT_IDENT && rhs_nx < n && tok_eq(src, &toks[rhs_nx], "=>", 2U)))) {
                keep_fn_name = true;
              }
            }
          }
          int32_t dsid = scope_declare_tok(sc, src, decl_scope, &toks[j], is_var, pin || keep_fn_name);
          toks[j].sym_id = dsid;
        } else if (is_punct_ch(src, &toks[j], '{') || is_punct_ch(src, &toks[j], '[')) {
          uint8_t oc = src[toks[j].start];
          uint8_t cc = (oc == '{') ? '}' : ']';
          uint32_t close_d = find_matching_delim(src, toks, n, j, oc, cc);
          if (close_d < n) {
            scope_declare_destruct_pinned(sc, src, toks, n, j, close_d + 1U, decl_scope, is_var);
            /* The tokenizer reads the `{` of a declared pattern as a block; tell the emitter that no statement
             * starts behind it (`const { a = a + b } = x`). */
            for (uint32_t bk = j; bk <= close_d; bk++) {
              if (is_punct_ch(src, &toks[bk], '{') && !(toks[bk].flags & MTF_OBJ_BRACE)) toks[bk].flags |= MTF_DESTRUCT_OBJ;
            }
            j = close_d;
          } else {
            sc->scopes[decl_scope].deopt = true;
          }
        } else {
          break;
        }
        /* Advance past initializer at depth 0 to check for `, nextDeclarator` */
        uint32_t k = next_code_idx(toks, n, j);
        /* Only a separator immediately after the binding ends a loop declaration. */
        if (is_for_hdr && k < n && (tok_eq(src, &toks[k], "in", 2U) || tok_eq(src, &toks[k], "of", 2U))) break;
        uint32_t pdep = 0, bdep = 0, cdep = 0;
        uint32_t next_decl = n;
        while (k < n) {
          if (pdep == 0 && bdep == 0 && cdep == 0) {
            if (is_punct_ch(src, &toks[k], ',')) {
              next_decl = next_code_idx(toks, n, k);
              break;
            }
            if (is_punct_ch(src, &toks[k], ';') || is_punct_ch(src, &toks[k], '}') ||
                is_punct_ch(src, &toks[k], ')') || tmpl_closes_subst(src, &toks[k])) {
              break;
            }
            /* `let a\n(f)(), b`: a name without an initializer ends the declaration at the line break. */
            if ((toks[k].flags & MTF_HAD_NL) != 0 && toks[j].kind == MT_IDENT &&
                (toks[j].flags & MTF_STMT_COMPLETE) != 0U && prev_code_idx(toks, k) == j &&
                !is_punct_ch(src, &toks[k], '=')) {
              break;
            }
            /* Use the same two-sided ASI rules as statement scanning. */
            if (toks[k].kind != MT_LEGAL_COMMENT && is_concise_arrow_asi_end(src, toks, k, j, true, is_mod)) break;
          }
          if (is_punct_ch(src, &toks[k], '(')) pdep++;
          else if (is_punct_ch(src, &toks[k], ')') && pdep > 0) pdep--;
          else if (is_punct_ch(src, &toks[k], '[')) bdep++;
          else if (is_punct_ch(src, &toks[k], ']') && bdep > 0) bdep--;
          else if (is_punct_ch(src, &toks[k], '{')) cdep++;
          else if (is_punct_ch(src, &toks[k], '}') && cdep > 0) cdep--;
          else if (toks[k].kind == MT_TEMPLATE) {
            if (tmpl_closes_subst(src, &toks[k]) && cdep > 0) cdep--;
            if (tmpl_opens_subst(src, &toks[k])) cdep++;
          }
          k++;
        }
        if (pdep || bdep || cdep || (k < n && is_punct_ch(src, &toks[k], ',') && next_decl == n)) {
          sc->scopes[decl_scope].deopt = true;
          break;
        }
        if (next_decl < n && (toks[next_decl].kind == MT_IDENT ||
                              is_punct_ch(src, &toks[next_decl], '{') ||
                              is_punct_ch(src, &toks[next_decl], '['))) {
          j = next_decl;
        } else {
          if (next_decl < n) sc->scopes[decl_scope].deopt = true;
          break;
        }
      }
      continue;
    }

    /* `catch (e)` or `catch ({ ... })` / `catch ([ ... ])` */
    if (tok_eq(src, &toks[i], "catch", 5U) && !(toks[i].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY))) {
      uint32_t p1 = next_code_idx(toks, n, i);
      if (p1 < n && is_punct_ch(src, &toks[p1], '(')) {
        uint32_t p2 = find_matching_delim(src, toks, n, p1, '(', ')');
        uint32_t lb = (p2 < n) ? next_code_idx(toks, n, p2) : n;
        if (lb < n && is_punct_ch(src, &toks[lb], '{')) {
          uint32_t id = next_code_idx(toks, n, p1);
          int32_t cs = scope_push(sc, tok_scope[i] >= 0 ? tok_scope[i] : cur_scope, false);
          if (cs >= 0) {
            if (id < p2 && toks[id].kind == MT_IDENT && next_code_idx(toks, n, id) == p2) {
              int32_t esid = scope_declare_tok(sc, src, cs, &toks[id], false, false);
              toks[id].sym_id = esid;
              tok_scope[id] = cs;
            } else if (id < p2 && (is_punct_ch(src, &toks[id], '{') || is_punct_ch(src, &toks[id], '['))) {
              for (uint32_t ck = p1 + 1U; ck < p2; ck++) {
                tok_scope[ck] = cs;
              }
              scope_declare_destruct_pinned(sc, src, toks, n, p1 + 1U, p2, cs, false);
            }
            int32_t cbs = scope_push(sc, cs, false);
            if (cbs >= 0) sc->scopes[cs].collision_child = cbs;
            fn_body_scope[lb] = (cbs >= 0) ? cbs : cs;
          }
        }
      }
      continue;
    }
  }

  u32_stack_free(&brace_scope);
  u32_stack_free(&brace_is_obj);
  u32_stack_free(&brace_cls_eq);
  u32_stack_free(&class_body_braces);
  if (sc->oom) { free(blkfn); free(tok_scope); return; }

  for (uint32_t bi = 0; bi < blkfn_count; bi++) {
    const min_tok_t *nt = &toks[blkfn[bi * 2U]];
    const uint8_t *np = NULL;
    uint32_t nl = 0U, noff = 0U;
    bool npool = false;
    min_ident_canonical(sc, src, nt, &np, &nl, &noff, &npool);
    const uint64_t nh = fnv1a_bytes(np, nl);
    if (blkfn[bi * 2U + 1U] == MIN_KEEP_NAME_EVERYWHERE) {
      for (uint32_t si = 0; si < sc->sym_count; si++) {
        const min_sym_t *sym = &sc->syms[si];
        if (sym->hash == nh && sym->name_len == nl &&
            memcmp(min_sym_name_ptr(sc, src, sym), np, nl) == 0) {
          sc->syms[si].pinned = true;
        }
      }
      continue;
    }
    int32_t block = (int32_t)blkfn[bi * 2U + 1U];
    int32_t fn = scope_nearest_fn(sc, block);
    for (int32_t s = sc->scopes[block].parent; s >= 0 && s != fn; s = sc->scopes[s].parent) {
      int32_t isid = scope_find_in_one_bytes(sc, src, s, nh, np, nl);
      if (isid >= 0) sc->syms[isid].pinned = true;
    }
    int32_t outer = sc->scopes[fn].parent;
    if (outer < 0) continue;
    int32_t osid = scope_lookup_bytes(sc, src, outer, nh, np, nl);
    if (osid >= 0) sc->syms[osid].pinned = true;
  }
  free(blkfn);

  /* Reuse the finished body-scope table. Commas and closers point to their opener.
   * Each opener holds its stack predecessor until popped, then its closer. */
  int32_t *delim = fn_body_scope;
  if (opts->define_count > 0 && n > 0) {
    sc->define_hits = (min_define_hit_t *)malloc((size_t)n * sizeof(min_define_hit_t));
    if (!sc->define_hits) { sc->oom = true; free(tok_scope); return; }
    int32_t top = -1;
    for (uint32_t i = 0; i < n; i++) {
      delim[i] = top;
      if (is_punct_ch(src, &toks[i], ')') || is_punct_ch(src, &toks[i], ']') ||
          is_punct_ch(src, &toks[i], '}') || tmpl_closes_subst(src, &toks[i])) {
        if (top >= 0) {
          int32_t parent = delim[top];
          delim[top] = (int32_t)i;
          top = parent;
        }
      }
      if (is_punct_ch(src, &toks[i], '(') || is_punct_ch(src, &toks[i], '[') ||
          is_punct_ch(src, &toks[i], '{') || tmpl_opens_subst(src, &toks[i])) {
        delim[i] = top;
        top = (int32_t)i;
      }
      sc->define_hits[i].define_idx = -1;
      sc->define_hits[i].define_span_toks = 0;
    }
  }

  /* Second sub-pass: O(1) identifier lookup & scope-aware defines. */
  for (uint32_t i = 0; i < n; i++) {
    if (toks[i].kind != MT_IDENT) continue;
    if (toks[i].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) continue;
    if (toks[i].sym_id >= 0) continue;
    if (!sc->define_hits && !(toks[i].flags & MTF_HAS_ESCAPE) &&
        is_js_never_binding(src + toks[i].start, toks[i].len)) continue;

    /* Label target after `break` / `continue` (without newline) */
    if (!(toks[i].flags & MTF_HAD_NL)) {
      uint32_t pi_brk = prev_code_idx(toks, i);
      if (pi_brk != UINT32_MAX && toks[pi_brk].kind == MT_IDENT &&
          !(toks[pi_brk].flags & MTF_PROP_ACCESS) &&
          (tok_eq(src, &toks[pi_brk], "break", 5U) || tok_eq(src, &toks[pi_brk], "continue", 8U))) {
        continue;
      }
    }

    /* Label `foo:` check */
    uint32_t ni = next_code_idx(toks, n, i);
    if (ni < n && is_punct_ch(src, &toks[ni], ':') && !(toks[ni].flags & MTF_CASE_COLON)) {
      /* A `:` that neither closes a conditional, nor sits in an object literal, nor ends a `case` clause
       * can only follow a label (or `default`), whatever precedes the name: this covers a label after a
       * statement closed by a line break. The tokenizer pairs every `?` with its `:` per bracket level, so
       * the middle operand of a conditional (`c ? ++\n name : 0`) never reaches this test. */
      if (!(toks[ni].flags & MTF_NO_STMT_START)) continue;
      uint32_t pi = prev_code_idx(toks, i);
      bool is_ternary = (pi != UINT32_MAX && is_punct_ch(src, &toks[pi], '?'));
      /* A labelled statement also starts after a statement head `if (...)`/`for (...)`/`while (...)`,
       * after `else`/`do`, and after another label or a `case` clause. An expression can never be
       * followed by `ident :` there; a ternary/object `:` carries MTF_NO_STMT_START. */
      if (!is_ternary && (pi == UINT32_MAX || is_punct_ch(src, &toks[pi], ';') ||
                          is_punct_ch(src, &toks[pi], '{') || is_punct_ch(src, &toks[pi], '}') ||
                          is_punct_ch(src, &toks[pi], ')') ||
                          (is_punct_ch(src, &toks[pi], ':') && !(toks[pi].flags & MTF_NO_STMT_START)) ||
                          (toks[pi].kind == MT_IDENT && !(toks[pi].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) &&
                           (tok_eq(src, &toks[pi], "else", 4U) || tok_eq(src, &toks[pi], "do", 2U))))) {
        continue;
      }
    }

    /* Contextual keyword guards: never resolve `let` declaration keyword, `for (x of y)` / `for ((x) of y)`'s `of`, or method/class modifiers as variable refs */
    if ((toks[i].flags & MTF_KEYWORD) &&
        (tok_eq(src, &toks[i], "let", 3U) || tok_eq(src, &toks[i], "using", 5U) || tok_eq(src, &toks[i], "of", 2U) ||
         tok_eq(src, &toks[i], "await", 5U) || tok_eq(src, &toks[i], "yield", 5U))) {
      continue;
    }
    /* Contextual `async` keyword guard: only `async function`, `async (...) =>`, or `async ident =>`!
     * (Class/object member modifiers `get`/`set`/`static`/`async` are already marked `MTF_OBJ_KEY` in pass 1.) */
    if (toks[i].len == 5U && src[toks[i].start] == 'a' && tok_eq(src, &toks[i], "async", 5U) &&
        ni < n && !(toks[ni].flags & MTF_HAD_NL)) {
      if ((toks[ni].kind == MT_IDENT && tok_eq(src, &toks[ni], "function", 8U)) ||
          (is_punct_ch(src, &toks[ni], '(') && (toks[ni].flags & MTF_ARROW_PAREN) != 0)) {
        continue;
      }
      if (toks[ni].kind == MT_IDENT) {
        uint32_t nni = next_code_idx(toks, n, ni);
        if (nni < n && tok_eq(src, &toks[nni], "=>", 2U)) continue;
      }
    }

    const uint8_t *cptr;
    uint32_t clen;
    if (__builtin_expect(!(toks[i].flags & MTF_HAS_ESCAPE), 1)) {
      cptr = src + toks[i].start;
      clen = toks[i].len;
    } else {
      uint32_t coff = 0U;
      bool cpool = false;
      min_ident_canonical(sc, src, &toks[i], &cptr, &clen, &coff, &cpool);
    }
    uint64_t h = fnv1a_bytes(cptr, clen);
    int32_t sid = scope_lookup_bytes(sc, src, tok_scope[i], h, cptr, clen);
    if (sid >= 0) {
      toks[i].sym_id = sid;
      sc->syms[sid].use_count++;
      if ((opts->flags & TMT_MIN_KEEP_NAMES) != 0 && !sc->syms[sid].pinned && ni < n &&
          (is_punct_ch(src, &toks[ni], '=') || tok_eq(src, &toks[ni], "||=", 3U) ||
           tok_eq(src, &toks[ni], "&&=", 3U) || tok_eq(src, &toks[ni], "?\?=", 3U))) {
        uint32_t rhs = next_code_idx(toks, n, ni);
        uint32_t rhs_nx = (rhs < n) ? next_code_idx(toks, n, rhs) : n;
        if (rhs < n && (tok_eq(src, &toks[rhs], "function", 8U) ||
                        tok_eq(src, &toks[rhs], "class", 5U) ||
                        tok_eq(src, &toks[rhs], "async", 5U) ||
                        is_punct_ch(src, &toks[rhs], '(') ||
                        (toks[rhs].kind == MT_IDENT && rhs_nx < n && tok_eq(src, &toks[rhs_nx], "=>", 2U)))) {
          sc->syms[sid].pinned = true;
        }
      }
    } else {
      /* A keyword names nothing, but a `define` key may start with one (`import.meta.env.DEV`). */
      const bool reserved = !(toks[i].flags & MTF_HAS_ESCAPE) &&
                            is_js_reserved((const char *)(src + toks[i].start), toks[i].len);
      if (reserved && !(sc->define_hits && ni < n && is_punct_ch(src, &toks[ni], '.'))) continue;
      if (!reserved && !u64_set_insert(&sc->global_names, h)) {
        sc->oom = true; break;
      }
      /* In a scope that `with` or a direct `eval` reaches (the scope holding it, its function and every
       * scope inside them, created before or after it), a free `undefined` may name a property of the
       * `with` object or a `var undefined` that eval declared, so it must not become `void 0`. */
      if (tok_eq(src, &toks[i], "undefined", 9U) &&
          (sc->scopes[tok_scope[i]].deopt || scope_chain_tainted(sc, tok_scope[i]))) {
        toks[i].sym_id = MIN_SYM_KEEP_FREE;
      }
      if (sc->define_hits && !sc->scopes[tok_scope[i]].deopt && !scope_chain_tainted(sc, tok_scope[i])) {
        uint32_t span = 0;
        int32_t didx = match_define_at(src, toks, n, i, opts, &span);
        if (didx >= 0) {
          /* Walk out through complete pattern elements. Defaults and computed keys are reads. */
          uint32_t start = i;
          uint32_t after = next_code_idx(toks, n, i + span - 1U);
          while (after < n) {
            uint32_t before = prev_code_idx(toks, start);
            if (before != UINT32_MAX && tok_eq(src, &toks[before], "...", 3U)) before = prev_code_idx(toks, before);
            if (tok_eq(src, &toks[after], "of", 2U) || tok_eq(src, &toks[after], "in", 2U)) {
              if (before != UINT32_MAX && is_punct_ch(src, &toks[before], '(')) {
                uint32_t head = prev_code_idx(toks, before);
                if (head != UINT32_MAX && tok_eq(src, &toks[head], "await", 5U)) head = prev_code_idx(toks, head);
                if (head != UINT32_MAX && tok_eq(src, &toks[head], "for", 3U) && !(toks[head].flags & MTF_PROP_ACCESS)) didx = -1;
              }
              break;
            }
            if (before != UINT32_MAX && !is_punct_ch(src, &toks[before], '[') && !is_punct_ch(src, &toks[before], '{') &&
                !is_punct_ch(src, &toks[before], ',') && !is_punct_ch(src, &toks[before], ':') &&
                !is_punct_ch(src, &toks[before], '(')) break;
            if (delim[after] < 0) break;
            uint32_t open = (uint32_t)delim[after];
            if (open >= start || delim[open] < (int32_t)after) break;
            uint32_t k = (uint32_t)delim[open];
            if (k != after && !is_punct_ch(src, &toks[after], ',')) break;
            bool grouped = is_punct_ch(src, &toks[open], '(');
            if (grouped) {
              if (before != open || k != after || !is_punct_ch(src, &toks[k], ')')) break;
            } else if (!(is_punct_ch(src, &toks[open], '[') && is_punct_ch(src, &toks[k], ']')) &&
                       !(is_punct_ch(src, &toks[open], '{') && is_punct_ch(src, &toks[k], '}'))) break;
            start = open;
            uint32_t base = prev_code_idx(toks, start);
            if (base != UINT32_MAX && (toks[base].flags & MTF_EXPR_VALUE)) break;
            after = next_code_idx(toks, n, k);
            if ((grouped && base != UINT32_MAX &&
                 (tok_eq(src, &toks[base], "++", 2U) || tok_eq(src, &toks[base], "--", 2U))) ||
                (after < n && is_assign_or_update_punct(src, &toks[after]))) {
              didx = -1;
              break;
            }
          }
        }
        if (didx >= 0 && !(reserved && span < 2U)) {
          sc->define_hits[i].define_idx = didx;
          sc->define_hits[i].define_span_toks = span;
        }
      }
    }
  }

  /* Third sub-pass: O(S) mangled name assignment using 64-bit ancestor bitmask + hash fallback! */
  if (do_mangle && sc->sym_count > 0 && !sc->oom) {
    /* Compile-time immutable table of the first 64 non-reserved mangled candidates (zero data race across Worker threads). */
    typedef struct { char name[4]; uint8_t len; uint64_t hash; } fast_mangle_entry_t;
    static const fast_mangle_entry_t fast_tab[64] = {
      { "e", 1U, 12638182802509129152ULL }, { "t", 1U, 12638201494206808739ULL },
      { "n", 1U, 12638194897137039473ULL }, { "r", 1U, 12638208091276578005ULL },
      { "i", 1U, 12638195996648667684ULL }, { "s", 1U, 12638206991764949794ULL },
      { "o", 1U, 12638193797625411262ULL }, { "a", 1U, 12638187200555641996ULL },
      { "d", 1U, 12638183902020757363ULL }, { "c", 1U, 12638189399578898418ULL },
      { "l", 1U, 12638192698113783051ULL }, { "u", 1U, 12638200394695180528ULL },
      { "m", 1U, 12638191598602154840ULL }, { "f", 1U, 12638186101044013785ULL },
      { "p", 1U, 12638205892253321583ULL }, { "g", 1U, 12638185001532385574ULL },
      { "b", 1U, 12638190499090526629ULL }, { "h", 1U, 12638197096160295895ULL },
      { "v", 1U, 12638203693230065161ULL }, { "y", 1U, 12638213588834719060ULL },
      { "w", 1U, 12638202593718436950ULL }, { "k", 1U, 12638198195671924106ULL },
      { "x", 1U, 12638214688346347271ULL }, { "q", 1U, 12638204792741693372ULL },
      { "j", 1U, 12638199295183552317ULL }, { "z", 1U, 12638216887369603693ULL },
      { "E", 1U, 12638217986881231904ULL }, { "T", 1U, 12638236678578911491ULL },
      { "N", 1U, 12638230081509142225ULL }, { "R", 1U, 12638243275648680757ULL },
      { "I", 1U, 12638231181020770436ULL }, { "S", 1U, 12638242176137052546ULL },
      { "O", 1U, 12638228981997514014ULL }, { "A", 1U, 12638222384927744748ULL },
      { "D", 1U, 12638219086392860115ULL }, { "C", 1U, 12638224583951001170ULL },
      { "L", 1U, 12638227882485885803ULL }, { "U", 1U, 12638235579067283280ULL },
      { "M", 1U, 12638226782974257592ULL }, { "F", 1U, 12638221285416116537ULL },
      { "P", 1U, 12638241076625424335ULL }, { "G", 1U, 12638220185904488326ULL },
      { "B", 1U, 12638225683462629381ULL }, { "H", 1U, 12638232280532398647ULL },
      { "V", 1U, 12638238877602167913ULL }, { "Y", 1U, 12638248773206821812ULL },
      { "W", 1U, 12638237778090539702ULL }, { "K", 1U, 12638233380044026858ULL },
      { "X", 1U, 12638249872718450023ULL }, { "Q", 1U, 12638239977113796124ULL },
      { "J", 1U, 12638234479555655069ULL }, { "Z", 1U, 12638252071741706445ULL },
      { "_", 1U, 12638246574183565390ULL }, { "$", 1U, 12638113533276551859ULL },
      { "ee", 2U, 616481909148039007ULL },  { "te", 2U, 632811855847011954ULL },
      { "ne", 2U, 626931667660474876ULL },  { "re", 2U, 638472141707906832ULL },
      { "ie", 2U, 628022383195470963ULL },  { "se", 2U, 637596930452040101ULL },
      { "oe", 2U, 626109232962762273ULL },  { "ae", 2U, 620440151008841707ULL },
      { "de", 2U, 617365916496931426ULL },  { "ce", 2U, 622150991101959573ULL },
    };
    const uint32_t fast_end_ord = 64U;

    for (uint32_t i = 0; i < sc->sym_count; i++) {
      int32_t s = sc->syms[i].scope_id;
      int32_t p = sc->scopes[s].parent;
      if ((!is_mod && s == root) || sc->scopes[s].deopt ||
          (sc->scopes[s].is_default_body && p >= 0 && sc->scopes[p].deopt)) {
        sc->syms[i].pinned = true;
      }
      if (sc->syms[i].pinned) {
        if (!u64_set_insert(&sc->pinned_names, sc->syms[i].hash)) { sc->oom = true; break; }
      }
    }

    /* Precompute global+pinned conflict bitmask for the 64 fast candidates once per file! */
    uint64_t blocked_mask = 0ULL;
    for (uint32_t b = 0; b < 64U; b++) {
      uint64_t ch = fast_tab[b].hash;
      if (u64_set_has(&sc->global_names, ch) || u64_set_has(&sc->pinned_names, ch)) {
        blocked_mask |= (1ULL << b);
      }
    }

    /* Assign shortest unique names in O(S + scopes + cross_refs) top-down scope order!
     * Uses stack buffers for typical files (zero malloc overhead) with heap fallback for huge inputs.
     * Because `scope_push` always assigns `parent < child`, ascending `sid` order guarantees EVERY
     * symbol in every ancestor scope is assigned before any child scope runs.
     * Crucially, each symbol's mangled name is propagated ONLY to descendant scopes along paths
     * where that symbol is actually referenced, so sibling/inner functions freely reuse 1-char
     * local names (`e`, `t`, `n`, ...) without shadowing any live outer reference! */
    int32_t sc_head_stk[256], sc_tail_stk[256], scope_mark_stk[256];
    int32_t sym_next_stk[512], sym_ref_head_stk[512], sym_last_use_stk[512];
    int32_t ref_sid_stk[256], ref_next_stk[256];
    int32_t *sc_head = (sc->scope_count <= 256U) ? sc_head_stk : (int32_t *)malloc((size_t)sc->scope_count * sizeof(int32_t));
    int32_t *sc_tail = (sc->scope_count <= 256U) ? sc_tail_stk : (int32_t *)malloc((size_t)sc->scope_count * sizeof(int32_t));
    int32_t *scope_mark = (sc->scope_count <= 256U) ? scope_mark_stk : (int32_t *)malloc((size_t)sc->scope_count * sizeof(int32_t));
    int32_t *sym_next = (sc->sym_count <= 512U) ? sym_next_stk : (int32_t *)malloc((size_t)sc->sym_count * sizeof(int32_t));
    int32_t *sym_ref_head = (sc->sym_count <= 512U) ? sym_ref_head_stk : (int32_t *)malloc((size_t)sc->sym_count * sizeof(int32_t));
    int32_t *sym_last_use = (sc->sym_count <= 512U) ? sym_last_use_stk : (int32_t *)malloc((size_t)sc->sym_count * sizeof(int32_t));
    int32_t *ref_sid = NULL;
    int32_t *ref_next = NULL;
    if (!sc_head || !sc_tail || !scope_mark || !sym_next || !sym_ref_head || !sym_last_use) {
      sc->oom = true;
    } else {
      for (uint32_t s = 0; s < sc->scope_count; s++) {
        sc_head[s] = -1;
        sc_tail[s] = -1;
        scope_mark[s] = -1;
      }
      for (uint32_t i = 0; i < sc->sym_count; i++) {
        sym_next[i] = -1;
        sym_ref_head[i] = -1;
        sym_last_use[i] = -1;
        if (sc->syms[i].pinned) continue;
        int32_t sid = sc->syms[i].scope_id;
        if (sid < 0 || (uint32_t)sid >= sc->scope_count) continue;
        if (sc_head[sid] < 0) sc_head[sid] = (int32_t)i;
        else sym_next[sc_tail[sid]] = (int32_t)i;
        sc_tail[sid] = (int32_t)i;
      }
      /* Count deduplicated cross-scope references (use_sid > decl_sid). */
      uint32_t ref_count = 0U;
      for (uint32_t i = 0; i < n; i++) {
        int32_t sym_id = toks[i].sym_id;
        if (sym_id < 0 || sc->syms[sym_id].pinned) continue;
        int32_t use_sid = tok_scope[i];
        if (use_sid > sc->syms[sym_id].scope_id && sym_last_use[sym_id] != use_sid) {
          sym_last_use[sym_id] = use_sid;
          ref_count++;
        }
      }
      if (ref_count > 0U) {
        ref_sid = (ref_count <= 256U) ? ref_sid_stk : (int32_t *)malloc((size_t)ref_count * sizeof(int32_t));
        ref_next = (ref_count <= 256U) ? ref_next_stk : (int32_t *)malloc((size_t)ref_count * sizeof(int32_t));
        if (!ref_sid || !ref_next) {
          sc->oom = true;
        } else {
          for (uint32_t i = 0; i < sc->sym_count; i++) sym_last_use[i] = -1;
          uint32_t ri = 0U;
          for (uint32_t i = 0; i < n; i++) {
            int32_t sym_id = toks[i].sym_id;
            if (sym_id < 0 || sc->syms[sym_id].pinned) continue;
            int32_t use_sid = tok_scope[i];
            if (use_sid > sc->syms[sym_id].scope_id && sym_last_use[sym_id] != use_sid) {
              sym_last_use[sym_id] = use_sid;
              ref_sid[ri] = use_sid;
              ref_next[ri] = sym_ref_head[sym_id];
              sym_ref_head[sym_id] = (int32_t)ri;
              ri++;
            }
          }
        }
      }
      for (uint32_t sid = 0; sid < sc->scope_count && !sc->oom; sid++) {
        /* `used_mask` already holds exactly the fast_tab names of outer symbols live in `sid` (or its descendants). */
        uint64_t used = sc->scopes[sid].used_mask;
        int32_t cchild = sc->scopes[sid].collision_child;
        sc->scopes[sid].next_ord = 0U;
        /* Frequency-order symbols in every scope with >= 2 bindings so hottest locals get `e`, `t`, `n`, ... */
        uint32_t sc_cnt = 0;
        for (int32_t idx = sc_head[sid]; idx >= 0; idx = sym_next[idx]) sc_cnt++;
        /* Once the root exhausts the fast table, leave its first 16 names for locals.
         * Otherwise references to different outer bindings shift the local names in
         * repeated function bodies and break compression matches. Keep this mask
         * local: only actual bindings propagate to descendants. */
        if (sid == 0U && sc_cnt >= 64U) used |= 0xffffULL;
        int32_t order_stk[64];
        int32_t *order = (sc_cnt <= 64U) ? order_stk : (int32_t *)malloc((size_t)sc_cnt * sizeof(int32_t));
        uint32_t oi = 0;
        if (order && sc_cnt >= 4U) {
          for (int32_t idx = sc_head[sid]; idx >= 0; idx = sym_next[idx]) order[oi++] = idx;
          /* Top-64 frequency promotion in O(sc_cnt * min(sc_cnt, 64)) */
          uint32_t top_k = sc_cnt < 64U ? sc_cnt : 64U;
          for (uint32_t a = 0; a < top_k; a++) {
            uint32_t best = a;
            uint32_t best_u = sc->syms[order[a]].use_count;
            for (uint32_t b = a + 1U; b < sc_cnt; b++) {
              if (sc->syms[order[b]].use_count > best_u) {
                best_u = sc->syms[order[b]].use_count;
                best = b;
              }
            }
            if (best != a) { int32_t tmp = order[a]; order[a] = order[best]; order[best] = tmp; }
          }
        }
        uint32_t pos_idx = 0;
        for (int32_t cur_node = sc_head[sid]; !sc->oom && ((order && sc_cnt >= 4U) ? (pos_idx < sc_cnt) : (cur_node >= 0)); ) {
          int32_t idx = (order && sc_cnt >= 4U) ? order[pos_idx++] : cur_node;
          if (!(order && sc_cnt >= 4U)) cur_node = sym_next[cur_node];
          min_sym_t *sym = &sc->syms[idx];
          uint64_t avail = ~(blocked_mask | used);
          if (__builtin_expect(avail != 0ULL, 1)) {
            unsigned bit = (unsigned)__builtin_ctzll(avail);
            uint64_t bmask = 1ULL << bit;
            used |= bmask;
            memcpy(sym->mangled, fast_tab[bit].name, (size_t)fast_tab[bit].len + 1U);
            sym->mangled_len = fast_tab[bit].len;
            if (cchild >= 0) sc->scopes[cchild].used_mask |= bmask;
            for (int32_t e = sym_ref_head[idx]; e >= 0; e = ref_next[e]) {
              int32_t p = ref_sid[e];
              while (p > (int32_t)sid && scope_mark[p] != idx) {
                scope_mark[p] = idx;
                sc->scopes[p].used_mask |= bmask;
                p = sc->scopes[p].parent;
              }
            }
            continue;
          }
          if (sc->scopes[sid].next_ord < fast_end_ord) {
            sc->scopes[sid].next_ord = fast_end_ord;
          }
          for (;;) {
            char cand[16];
            uint32_t clen = encode_mangled_name(sc->scopes[sid].next_ord++, cand);
            if (is_js_reserved(cand, clen)) continue;
            uint64_t ch = fnv1a_bytes((const uint8_t *)cand, clen);
            if (u64_set_has(&sc->global_names, ch)) continue;
            if (u64_set_has(&sc->pinned_names, ch)) continue;
            /* Live outer slow-table names were already propagated into `used_mangled` for `sid`. */
            if (u64_set_has(&sc->used_mangled, mix_scope_name((int32_t)sid, ch))) continue;
            if (!u64_set_insert(&sc->used_mangled, mix_scope_name((int32_t)sid, ch))) {
              sc->oom = true;
              break;
            }
            if (cchild >= 0 && !u64_set_insert(&sc->used_mangled, mix_scope_name(cchild, ch))) {
              sc->oom = true;
              break;
            }
            for (int32_t e = sym_ref_head[idx]; e >= 0 && !sc->oom; e = ref_next[e]) {
              int32_t p = ref_sid[e];
              while (p > (int32_t)sid && scope_mark[p] != idx) {
                scope_mark[p] = idx;
                if (!u64_set_insert(&sc->used_mangled, mix_scope_name(p, ch))) {
                  sc->oom = true;
                  break;
                }
                p = sc->scopes[p].parent;
              }
            }
            memcpy(sym->mangled, cand, clen + 1U);
            sym->mangled_len = (uint8_t)clen;
            break;
          }
        }
        if (order && order != order_stk) free(order);
        sc->scopes[sid].used_mask = used;
      }
    }
    if (sc_head != sc_head_stk) free(sc_head);
    if (sc_tail != sc_tail_stk) free(sc_tail);
    if (scope_mark != scope_mark_stk) free(scope_mark);
    if (sym_next != sym_next_stk) free(sym_next);
    if (sym_ref_head != sym_ref_head_stk) free(sym_ref_head);
    if (sym_last_use != sym_last_use_stk) free(sym_last_use);
    if (ref_sid && ref_sid != ref_sid_stk) free(ref_sid);
    if (ref_next && ref_next != ref_next_stk) free(ref_next);
  }

  free(tok_scope);
}

/* -------------------------------------------------------------------------
 * Pass 3: Safe Syntax Folding & Compact Emit
 * ------------------------------------------------------------------------- */

static inline bool needs_space_between(uint8_t prev_ch, uint8_t next_ch,
                                       uint16_t prev_kind, bool prev_num_has_dot,
                                       uint16_t next_kind)
  _ensures(return == (
    (prev_kind == MT_REGEX && next_kind == MT_IDENT) ||
    (((MIN_LUT[prev_ch] & 2U) != 0U || prev_ch >= 0x80U) && ((MIN_LUT[next_ch] & 2U) != 0U || next_ch >= 0x80U)) ||
    (next_ch == 92 && next_kind == MT_IDENT && ((MIN_LUT[prev_ch] & 2U) != 0U || prev_ch >= 0x80U)) ||
    (prev_ch == 125 && prev_kind == MT_IDENT && (((MIN_LUT[next_ch] & 2U) != 0U || next_ch >= 0x80U) || next_ch == 92)) ||
    (prev_kind == MT_NUMBER && !prev_num_has_dot && next_ch == 46) ||
    (prev_ch == 43 && next_ch == 43) ||
    (prev_ch == 45 && next_ch == 45) ||
    (prev_ch == 47 && (next_ch == 47 || next_ch == 42)) ||
    (prev_ch == 60 && next_ch == 33)))
{
  if (prev_kind == MT_REGEX && next_kind == MT_IDENT) return true;
  if (is_ident_cont_byte(prev_ch) && is_ident_cont_byte(next_ch)) return true;
  /* An escaped identifier start (`\u0061`) glued to a word would extend it: `return \u0061` != `return\u0061` */
  if (next_ch == '\\' && next_kind == MT_IDENT && is_ident_cont_byte(prev_ch)) return true;
  /* ... and one that ends with a code point escape (`\\u{61} in o`) must stay apart from the next word */
  if (prev_ch == '}' && prev_kind == MT_IDENT && (is_ident_cont_byte(next_ch) || next_ch == '\\')) return true;
  if (prev_kind == MT_NUMBER && !prev_num_has_dot && next_ch == '.') return true;
  if (prev_ch == '+' && next_ch == '+') return true;
  if (prev_ch == '-' && next_ch == '-') return true;
  if (prev_ch == '/' && (next_ch == '/' || next_ch == '*')) return true;
  if (prev_ch == '<' && next_ch == '!') return true;
  return false;
}

static bool prev_requires_statement(_array const uint8_t *src, _array const min_tok_t *toks, uint32_t pi)
  _requires(pi == UINT32_MAX || (pi < toks._length && toks[pi].start <= src._length && toks[pi].len <= src._length - toks[pi].start))
  _ensures(pi == UINT32_MAX ==> !return)
  _ensures((pi != UINT32_MAX && toks[pi].kind != MT_PUNCT && toks[pi].kind != MT_IDENT) ==> !return)
  _ensures((pi != UINT32_MAX && toks[pi].kind == MT_IDENT && (toks[pi].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) != 0U) ==> !return)
{
  if (pi == UINT32_MAX) return false;
  if (toks[pi].kind == MT_PUNCT && toks[pi].len == 1U && toks[pi].first_ch == ')') return (toks[pi].flags & MTF_EXPR_VALUE) == 0U;
  if (toks[pi].kind == MT_PUNCT && toks[pi].len == 1U && toks[pi].first_ch == ':') return (toks[pi].flags & MTF_NO_STMT_START) == 0U;
  if (toks[pi].kind == MT_IDENT && (toks[pi].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) == 0U &&
      (tok_eq(src, &toks[pi], "else", 4U) || tok_eq(src, &toks[pi], "do", 2U))) {
    return true;
  }
  return false;
}

static bool min_is_unbraceable_blocked_kw(_array const uint8_t *src, const min_tok_t *t)
  _requires(t->start <= src._length && t->len <= src._length - t->start)
  _ensures((t->len < 2U || t->len > 8U) ==> !return)
{
  if (t->len < 2U || t->len > 8U) return false;
  if (tok_eq(src, t, "let", 3U)) return true;
  if (tok_eq(src, t, "const", 5U)) return true;
  if (tok_eq(src, t, "class", 5U)) return true;
  if (tok_eq(src, t, "function", 8U)) return true;
  if (tok_eq(src, t, "async", 5U)) return true;
  if (tok_eq(src, t, "if", 2U)) return true;
  if (tok_eq(src, t, "for", 3U)) return true;
  if (tok_eq(src, t, "while", 5U)) return true;
  if (tok_eq(src, t, "do", 2U)) return true;
  if (tok_eq(src, t, "switch", 6U)) return true;
  if (tok_eq(src, t, "try", 3U)) return true;
  if (tok_eq(src, t, "with", 4U)) return true;
  if (tok_eq(src, t, "var", 3U)) return true;
  return false;
}

static bool is_single_stmt_unbraceable(_array const uint8_t *src, _array const min_tok_t *toks, uint32_t open_brace, uint32_t close_brace)
  _requires(toks._length >= close_brace && open_brace <= close_brace && close_brace <= 0x7fffffffU)
  _requires(_forall(uint32_t j, j < close_brace ==> (toks[j].start <= src._length && toks[j].len <= src._length - toks[j].start)))
  _ensures(close_brace <= open_brace + 1U ==> !return)
{
  if (close_brace <= open_brace + 1U) return false; /* empty block `{}` stays `{}` */
  uint32_t first = open_brace + 1U;
  while (first < close_brace && (toks[first].flags & MTF_SKIP))
    _invariant(_live(first))
    _invariant(first > open_brace && first <= close_brace)
    _decreases(close_brace - first)
  {
    first++;
  }
  if (first >= close_brace) return false;
  /* Disallow lexical/function/class declarations, nested if (dangling else), labels, or blocks */
  if (toks[first].kind == MT_IDENT) {
    uint32_t nf = next_code_idx(toks, close_brace, first);
    if (nf < close_brace && toks[nf].kind == MT_PUNCT && toks[nf].len == 1U && toks[nf].first_ch == ':') return false;
    if (min_is_unbraceable_blocked_kw(src, &toks[first])) return false;
    /* `using r = f()` and `await using r = f()` are declarations; `using(r)` is a call. */
    if (nf < close_brace && toks[nf].kind == MT_IDENT) {
      if (tok_eq(src, &toks[first], "using", 5U)) return false;
      if (tok_eq(src, &toks[first], "await", 5U) && tok_eq(src, &toks[nf], "using", 5U)) {
        uint32_t nu = next_code_idx(toks, close_brace, nf);
        if (nu < close_brace && toks[nu].kind == MT_IDENT) return false;
      }
    }
  } else if (toks[first].kind == MT_PUNCT && toks[first].len == 1U && (toks[first].first_ch == '{' || toks[first].first_ch == ';')) {
    return false;
  }
  /* Must be a single statement: no inner `{`, `}`, or non-trailing `;` or ASI newline */
  uint32_t pd = 0, bd = 0;
  for (uint32_t k = first; k < close_brace; k++)
    _invariant(_live(k) && _live(pd) && _live(bd))
    _invariant(k >= first && k <= close_brace && pd <= k - first && bd <= k - first && toks._length >= close_brace)
    _decreases(close_brace - k)
  {
    if (toks[k].flags & MTF_SKIP) continue;
    if (toks[k].kind == MT_LEGAL_COMMENT) return false;
    if (k > first && pd == 0 && bd == 0 && (toks[k].flags & MTF_HAD_NL)) return false;
    if (toks[k].kind == MT_PUNCT && toks[k].len == 1U && (toks[k].first_ch == '{' || toks[k].first_ch == '}')) return false;
    if (toks[k].kind == MT_PUNCT && toks[k].len == 1U && toks[k].first_ch == '(')
      _ensures(pd <= k - first + 1U && bd <= k - first + 1U && toks._length >= close_brace)
    {
      pd++;
    } else if (toks[k].kind == MT_PUNCT && toks[k].len == 1U && toks[k].first_ch == ')') {
      if (pd == 0) return false;
      pd--;
    } else if (toks[k].kind == MT_PUNCT && toks[k].len == 1U && toks[k].first_ch == '[') {
      bd++;
    } else if (toks[k].kind == MT_PUNCT && toks[k].len == 1U && toks[k].first_ch == ']') {
      if (bd == 0) return false;
      bd--;
    } else if (pd == 0 && bd == 0 && toks[k].kind == MT_PUNCT && toks[k].len == 1U && toks[k].first_ch == ';') {
      /* Only allow a single trailing semicolon immediately before `}` */
      uint32_t nk = k + 1U;
      while (nk < close_brace && (toks[nk].flags & MTF_SKIP))
        _invariant(_live(nk))
        _invariant(nk <= close_brace && toks._length >= close_brace)
        _decreases(close_brace - nk)
      {
        nk++;
      }
      if (nk < close_brace) return false;
    }
  }
  return pd == 0 && bd == 0;
}

void tmt_min_map_init(tmt_min_map_t *m) {
  m->entries = NULL;
  m->count = 0;
  m->cap = 0;
  m->oom = false;
}

void tmt_min_map_free(tmt_min_map_t *m) {
  free(m->entries);
  m->entries = NULL;
  m->count = 0;
  m->cap = 0;
  m->oom = false;
}

static void min_map_push(tmt_min_map_t *m, uint32_t gl, uint32_t gc, uint32_t sl, uint32_t sc) {
  if (m->oom) return;
  if (m->count > 0) {
    const tmt_min_map_entry_t *last = &m->entries[m->count - 1U];
    if (last->gen_line == gl && last->gen_col == gc) return;
  }
  if (m->count >= m->cap) {
    uint32_t nc = m->cap ? m->cap * 2U : 256U;
    if (nc < m->cap || nc > (uint32_t)(0x3FFFFFFFU / sizeof(tmt_min_map_entry_t))) { m->oom = true; return; }
    tmt_min_map_entry_t *na = (tmt_min_map_entry_t *)realloc(m->entries, (size_t)nc * sizeof(tmt_min_map_entry_t));
    if (!na) { m->oom = true; return; }
    m->entries = na;
    m->cap = nc;
  }
  m->entries[m->count++] = (tmt_min_map_entry_t){ gl, gc, sl, sc };
}

static inline bool min_is_lf_at(_array const uint8_t *buf, size_t target, size_t p)
  _requires(buf._length >= target && p <= target)
  _ensures(return ==> (p < target && buf[p] == 10U))
{
  return p < target && buf[p] == '\n';
}

static void min_advance_utf16_pos(_array const uint8_t *buf, size_t *pos, size_t target,
                                  uint32_t *line, uint32_t *col)
  _requires(buf._length >= target && *pos <= target && target <= 0x3fffffffU &&
            *line <= 0x3fffffffU && *col <= 0x3fffffffU)
  _ensures(*pos == target &&
           *line >= _old(*line) && *line <= _old(*line) + (target - _old(*pos)) &&
           *col <= _old(*col) + 2U * (target - _old(*pos)))
{
  size_t p = *pos;
  uint32_t ln = *line;
  uint32_t cl = *col;
  while (p < target)
    _invariant(_live(p) && _live(ln) && _live(cl))
    _invariant(p >= _old(*pos) && p <= target)
    _invariant(ln >= _old(*line) && ln <= _old(*line) + (p - _old(*pos)))
    _invariant(cl <= _old(*col) + 2U * (p - _old(*pos)))
    _decreases(target - p)
  {
    if (buf[p] == '\n') {
      ln = ln + 1U;
      cl = 0U;
      p = p + 1U;
      continue;
    }
    if (buf[p] == '\r') {
      ln = ln + 1U;
      cl = 0U;
      p = p + 1U;
      if (min_is_lf_at(buf, target, p)) {
        p = p + 1U;
        continue;
      }
      continue;
    }
    if (buf[p] < 0x80U) {
      cl = cl + 1U;
      p = p + 1U;
      continue;
    }
    if ((buf[p] & 0xC0U) == 0x80U) {
      /* UTF-8 continuation byte: does not add a UTF-16 code unit */
      p = p + 1U;
      continue;
    }
    if (buf[p] >= 0xF0U) {
      /* 4-byte UTF-8 astral scalar = UTF-16 surrogate pair (2 code units) */
      cl = cl + 2U;
      p = p + 1U;
      continue;
    }
    cl = cl + 1U;
    p = p + 1U;
  }
  *pos = p;
  *line = ln;
  *col = cl;
}

/* A spelling such as `true` can be an IdentifierName in a pattern, member or module list,
 * even when scope analysis is disabled. Only shorten it after an expression introducer. */
static bool literal_value_position(const uint8_t *src, const min_tok_t *toks, uint32_t i, uint32_t next, uint32_t n, bool identifier) {
  uint32_t pi = prev_code_idx(toks, i);
  if (pi == UINT32_MAX) return false;
  const min_tok_t *prev = &toks[pi];
  if (prev->kind == MT_PUNCT) {
    if (is_punct_ch(src, prev, ',')) {
      /* The last argument or array element cannot be an exported name or a property key. */
      return !identifier && next < n && (is_punct_ch(src, &toks[next], ')') || is_punct_ch(src, &toks[next], ']'));
    }
    /* Parentheses can group an assignment target or a for-in/of binding. Brackets and
     * property colons can introduce destructuring targets. */
    if (is_punct_ch(src, prev, '(') || is_punct_ch(src, prev, '[') || is_punct_ch(src, prev, ':')) return !identifier;
    if (tok_eq(src, prev, "++", 2U) || tok_eq(src, prev, "--", 2U)) return false;
    return strchr("=!?+-*/%&|^~<>", prev->first_ch) != NULL;
  }
  if (tmpl_opens_subst(src, prev)) return true;
  if (prev->kind != MT_IDENT || (toks[i].flags & MTF_HAD_NL)) return false;
  return tok_eq(src, prev, "return", 6U) || tok_eq(src, prev, "throw", 5U) ||
         tok_eq(src, prev, "default", 7U) || tok_eq(src, prev, "case", 4U) ||
         tok_eq(src, prev, "typeof", 6U) || tok_eq(src, prev, "void", 4U);
}

/* -------------------------------------------------------------------------
 * Constant conditions: `if ("production" === "production")`, `"a" !== "b" ? x : y`, `if (DEBUG)`
 *
 * Works on the token stream before Pass 3. Everything it drops is marked MTF_SKIP and removed at the end, so
 * the emitter never sees a gap. Only strings without escapes and `true`/`false` are constants here: they have
 * no side effects, and their comparison does not depend on anything else. Whatever is not recognized stays.
 * ------------------------------------------------------------------------- */

enum { MIN_CONST_NONE = 0, MIN_CONST_FALSE = 1, MIN_CONST_TRUE = 2, MIN_CONST_STRING = 3 };
enum { MIN_EQ_NONE = 0, MIN_EQ_LOOSE = 1, MIN_NE_LOOSE = 2, MIN_EQ_STRICT = 3, MIN_NE_STRICT = 4 };

#define MIN_PLAIN_STRING_BYTE(c, q) ((c) != (q) && (c) != 92U && (c) != 10U && (c) != 13U)

/* True when s[start, start + len) is one string literal whose value is the bytes between its quotes. */
static bool min_is_plain_string(_array const uint8_t *s, uint32_t start, uint32_t len)
  _requires(start <= s._length && len <= s._length - start && s._length <= 0x7fffffffU)
  _ensures(return == (len >= 2U && (s[start] == 34U || s[start] == 39U) && s[start + len - 1U] == s[start] &&
                      _forall(uint32_t j, (j > start && j < start + len - 1U) ==> MIN_PLAIN_STRING_BYTE(s[j], s[start]))))
{
  if (len < 2U) return false;
  const uint8_t q = s[start];
  if (q != '"' && q != '\'') return false;
  const uint32_t last = start + len - 1U;
  if (s[last] != q) return false;
  for (uint32_t i = start + 1U; i < last; i++)
    _invariant(_live(i))
    _invariant(i > start && i <= last && last < s._length && last == start + len - 1U)
    _invariant(q == s[start] && s[last] == q && (q == 34U || q == 39U))
    _invariant(_forall(uint32_t j, (j > start && j < i) ==> MIN_PLAIN_STRING_BYTE(s[j], q)))
    _decreases(last - i)
  {
    if (!MIN_PLAIN_STRING_BYTE(s[i], q)) return false;
  }
  return true;
}

/* 1 for the text `false`, 2 for `true`, 0 for anything else. */
static uint32_t min_boolean_text(_array const uint8_t *s, uint32_t start, uint32_t len)
  _requires(start <= s._length && len <= s._length - start && s._length <= 0x7fffffffU)
  _ensures((return == 2U) == (len == 4U && s[start] == 116U && s[start + 1U] == 114U && s[start + 2U] == 117U && s[start + 3U] == 101U))
  _ensures((return == 1U) == (len == 5U && s[start] == 102U && s[start + 1U] == 97U && s[start + 2U] == 108U && s[start + 3U] == 115U && s[start + 4U] == 101U))
  _ensures(return <= 2U)
{
  if (len == 4U) {
    if (s[start] == 't' && s[start + 1U] == 'r' && s[start + 2U] == 'u' && s[start + 3U] == 'e') return MIN_CONST_TRUE;
    return MIN_CONST_NONE;
  }
  if (len == 5U) {
    if (s[start] == 'f' && s[start + 1U] == 'a' && s[start + 2U] == 'l' && s[start + 3U] == 's' && s[start + 4U] == 'e') return MIN_CONST_FALSE;
    return MIN_CONST_NONE;
  }
  return MIN_CONST_NONE;
}

static bool min_same_bytes(_array const uint8_t *a, uint32_t a_at, _array const uint8_t *b, uint32_t b_at, uint32_t len)
  _requires(a_at <= a._length && len <= a._length - a_at && a._length <= 0x7fffffffU)
  _requires(b_at <= b._length && len <= b._length - b_at && b._length <= 0x7fffffffU)
  _ensures(return == _forall(uint32_t j, j < len ==> a[a_at + j] == b[b_at + j]))
{
  for (uint32_t i = 0; i < len; i++)
    _invariant(_live(i))
    _invariant(i <= len)
    _invariant(_forall(uint32_t j, j < i ==> a[a_at + j] == b[b_at + j]))
    _decreases(len - i)
  {
    if (a[a_at + i] != b[b_at + i]) return false;
  }
  return true;
}

/* The value of `<left> <op> <right>` for two constants. `same` tells whether two strings have the same content.
 * A string and a boolean differ under `===`; under `==` they would be converted first, so that is left alone. */
static uint32_t min_fold_equality(uint32_t left, uint32_t right, bool same, uint32_t op)
  _ensures((left == 0U || left > 3U || right == 0U || right > 3U || op == 0U || op > 4U) ==> return == 0U)
  _ensures((left == 3U && right == 3U && (op == 1U || op == 3U)) ==> return == (same ? 2U : 1U))
  _ensures((left == 3U && right == 3U && (op == 2U || op == 4U)) ==> return == (same ? 1U : 2U))
  _ensures((left >= 1U && left <= 2U && right >= 1U && right <= 2U && (op == 1U || op == 3U)) ==> return == (left == right ? 2U : 1U))
  _ensures((left >= 1U && left <= 2U && right >= 1U && right <= 2U && (op == 2U || op == 4U)) ==> return == (left == right ? 1U : 2U))
  _ensures((((left == 3U && right >= 1U && right <= 2U) || (right == 3U && left >= 1U && left <= 2U)) && op <= 2U) ==> return == 0U)
  _ensures((((left == 3U && right >= 1U && right <= 2U) || (right == 3U && left >= 1U && left <= 2U)) && op == 3U) ==> return == 1U)
  _ensures((((left == 3U && right >= 1U && right <= 2U) || (right == 3U && left >= 1U && left <= 2U)) && op == 4U) ==> return == 2U)
{
  if (left == MIN_CONST_NONE || left > MIN_CONST_STRING || right == MIN_CONST_NONE || right > MIN_CONST_STRING ||
      op == MIN_EQ_NONE || op > MIN_NE_STRICT) return MIN_CONST_NONE;
  bool equal = false;
  if (left == MIN_CONST_STRING && right == MIN_CONST_STRING) equal = same;
  else if (left != MIN_CONST_STRING && right != MIN_CONST_STRING) equal = left == right;
  else if (op == MIN_EQ_LOOSE || op == MIN_NE_LOOSE) return MIN_CONST_NONE;
  const bool wants_equal = op == MIN_EQ_LOOSE || op == MIN_EQ_STRICT;
  return equal == wants_equal ? MIN_CONST_TRUE : MIN_CONST_FALSE;
}

static uint32_t min_equality_op(_array const uint8_t *src, const min_tok_t *t)
  _requires(t->start <= src._length && t->len <= src._length - t->start && src._length <= 0x7fffffffU)
  _ensures(return <= 4U)
  _ensures((return == 1U) == (t->kind == MT_PUNCT && t->len == 2U && src[t->start] == 61U && src[t->start + 1U] == 61U))
  _ensures((return == 2U) == (t->kind == MT_PUNCT && t->len == 2U && src[t->start] == 33U && src[t->start + 1U] == 61U))
  _ensures((return == 3U) == (t->kind == MT_PUNCT && t->len == 3U && src[t->start] == 61U && src[t->start + 1U] == 61U && src[t->start + 2U] == 61U))
  _ensures((return == 4U) == (t->kind == MT_PUNCT && t->len == 3U && src[t->start] == 33U && src[t->start + 1U] == 61U && src[t->start + 2U] == 61U))
{
  if (t->kind != MT_PUNCT || (t->len != 2U && t->len != 3U)) return MIN_EQ_NONE;
  const uint8_t c = src[t->start];
  if ((c != '=' && c != '!') || src[t->start + 1U] != '=') return MIN_EQ_NONE;
  if (t->len == 2U) return c == '=' ? MIN_EQ_LOOSE : MIN_NE_LOOSE;
  if (src[t->start + 2U] != '=') return MIN_EQ_NONE;
  return c == '=' ? MIN_EQ_STRICT : MIN_NE_STRICT;
}

/* The first token after `i` that is not dropped, or `n`. A kept comment is a token here: a fold must not lose it. */
static uint32_t min_live_next(_array const min_tok_t *toks, uint32_t n, uint32_t i)
  _requires(toks._length >= n && i < n)
  _ensures(return > i && return <= n)
  _ensures(return < n ==> (toks[return].flags & MTF_SKIP) == 0U)
  _ensures(_forall(uint32_t j, (j > i && j < return) ==> (toks[j].flags & MTF_SKIP) != 0U))
{
  uint32_t k = i + 1U;
  while (k < n && (toks[k].flags & MTF_SKIP) != 0U)
    _invariant(_live(k))
    _invariant(k > i && k <= n && toks._length >= n)
    _invariant(_forall(uint32_t j, (j > i && j < k) ==> (toks[j].flags & MTF_SKIP) != 0U))
    _decreases(n - k)
  {
    k++;
  }
  return k;
}

/* The last token before `i` that is neither dropped nor a comment, or UINT32_MAX. */
static uint32_t min_live_prev(_array const min_tok_t *toks, uint32_t i)
  _requires(toks._length >= i)
  _ensures(return == UINT32_MAX || return < i)
  _ensures(return != UINT32_MAX ==> ((toks[return].flags & MTF_SKIP) == 0U && toks[return].kind != MT_LEGAL_COMMENT &&
                                     toks[return].kind != MT_SHEBANG))
{
  uint32_t k = i;
  while (k > 0U)
    _invariant(_live(k))
    _invariant(k <= i && toks._length >= i)
    _decreases(k)
  {
    k--;
    if ((toks[k].flags & MTF_SKIP) == 0U && toks[k].kind != MT_LEGAL_COMMENT && toks[k].kind != MT_SHEBANG) return k;
  }
  return UINT32_MAX;
}

#define MIN_OPENS_VALUE(c) ((c) == 40U || (c) == 44U || (c) == 91U || (c) == 61U || (c) == 63U || (c) == 58U)
#define MIN_ENDS_VALUE(c) ((c) == 41U || (c) == 44U || (c) == 93U || (c) == 125U || (c) == 63U || (c) == 58U || (c) == 59U)

/* `( , [ = ? :`, `=>` and assignment operators, `return`, `throw`, `case`, `default`: a whole conditional
 * expression can start after the token `t`. */
static bool min_opens_conditional(_array const uint8_t *src, const min_tok_t *t)
  _requires(t->start <= src._length && t->len <= src._length - t->start && t->len >= 1U && src._length <= 0x7fffffffU)
  _requires(t->first_ch == src[t->start])
  _ensures((t->kind == MT_PUNCT && t->len == 1U) ==> return == (MIN_OPENS_VALUE(t->first_ch) != 0))
  _ensures((t->kind != MT_PUNCT && t->kind != MT_IDENT) ==> !return)
  _ensures((t->kind == MT_IDENT && (t->flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) != 0U) ==> !return)
  _ensures((t->kind == MT_PUNCT && t->len == 2U && ((t->first_ch == 43U && src[t->start + 1U] == 43U) ||
                                                    (t->first_ch == 45U && src[t->start + 1U] == 45U))) ==> !return)
{
  if (t->kind == MT_IDENT) {
    if ((t->flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) != 0U) return false;
    return tok_eq(src, t, "return", 6U) || tok_eq(src, t, "throw", 5U) || tok_eq(src, t, "case", 4U) ||
           tok_eq(src, t, "default", 7U);
  }
  if (t->kind != MT_PUNCT) return false;
  if (t->len == 1U) return MIN_OPENS_VALUE(t->first_ch);
  if (t->len == 2U && ((t->first_ch == '+' && src[t->start + 1U] == '+') || (t->first_ch == '-' && src[t->start + 1U] == '-'))) return false;
  return is_assign_or_update_punct(src, t);
}

/* `&&`, `||` and `??` bind looser than equality on both sides of it. */
static bool min_is_logical_op(_array const uint8_t *src, const min_tok_t *t)
  _requires(t->start <= src._length && t->len <= src._length - t->start && src._length <= 0x7fffffffU)
  _ensures(return == (t->kind == MT_PUNCT && t->len == 2U && src[t->start] == src[t->start + 1U] &&
                      (src[t->start] == 38U || src[t->start] == 124U || src[t->start] == 63U)))
{
  if (t->kind != MT_PUNCT || t->len != 2U) return false;
  const uint8_t c = src[t->start];
  return c == src[t->start + 1U] && (c == '&' || c == '|' || c == '?');
}

/* The token `t` cannot continue an operand of `===` or `!`: it closes the expression, or binds looser. */
static bool min_ends_operand(_array const uint8_t *src, const min_tok_t *t)
  _requires(t->start <= src._length && t->len <= src._length - t->start && src._length <= 0x7fffffffU)
  _ensures((t->kind == MT_PUNCT && t->len == 1U) ==> return == (MIN_ENDS_VALUE(t->first_ch) != 0))
  _ensures((t->kind == MT_PUNCT && t->len != 1U && t->len != 2U) ==> !return)
  _ensures((t->kind != MT_PUNCT && t->kind != MT_IDENT) ==> !return)
  _ensures((t->kind == MT_IDENT && (t->flags & MTF_HAD_NL) == 0U) ==> !return)
{
  if (t->kind == MT_IDENT) {
    return (t->flags & MTF_HAD_NL) != 0U && !tok_eq(src, t, "in", 2U) && !tok_eq(src, t, "instanceof", 10U);
  }
  if (t->kind != MT_PUNCT) return false;
  if (t->len == 1U) return MIN_ENDS_VALUE(t->first_ch);
  return min_is_logical_op(src, t);
}

typedef struct {
  uint32_t kind;      /* MIN_CONST_* */
  uint32_t end;       /* its last token */
  bool from_define;   /* its text comes from a `define`, directly or through an earlier fold */
  const uint8_t *text;
  uint32_t len;       /* the text of a string, with its quotes */
} min_const_t;

typedef struct {
  const uint8_t *src;
  min_tok_t *toks;
  uint32_t n;
  const tmt_minify_opts_t *opts;
  min_define_hit_t *hits; /* or NULL */
  uint64_t budget;        /* tokens that searches may still visit, so that nested conditions stay linear */
  uint32_t before;        /* the live token before the one being folded, or UINT32_MAX */
  bool all;               /* fold what the source spells out too, not only what a `define` produced */
  bool changed;
} min_fold_t;

static void min_fold_drop(min_fold_t *f, uint32_t from, uint32_t to) {
  for (uint32_t k = from; k < to; k++) f->toks[k].flags |= MTF_SKIP;
  f->changed = true;
}

/* The bracket that closes the one at `open`, or `n` when there is none within the budget. */
static uint32_t min_fold_close(min_fold_t *f, uint32_t open, char open_ch, char close_ch) {
  const uint32_t limit = f->budget < f->n - open ? open + (uint32_t)f->budget : f->n;
  const uint32_t close = find_matching_delim(f->src, f->toks, limit, open, open_ch, close_ch);
  f->budget -= (close < limit ? close : limit) - open;
  return close < limit ? close : f->n;
}

static min_const_t min_const_at(const min_fold_t *f, uint32_t i) {
  min_const_t c = { MIN_CONST_NONE, i, false, NULL, 0U };
  if (i >= f->n) return c;
  const min_tok_t *t = &f->toks[i];
  if (t->kind == MT_FALSE || t->kind == MT_TRUE) {
    c.kind = t->kind == MT_TRUE ? MIN_CONST_TRUE : MIN_CONST_FALSE;
    c.from_define = true; /* only an allowed fold makes these */
    return c;
  }
  if (f->hits && f->hits[i].define_idx >= 0) {
    const tmt_min_define_t *def = &f->opts->defines[f->hits[i].define_idx];
    if (f->hits[i].define_span_toks == 0U || f->hits[i].define_span_toks > f->n - i || def->value_len > TMT_MIN_MAX_SOURCE_SIZE) return c;
    c.text = (const uint8_t *)def->value;
    c.len = def->value_len;
    c.end = i + f->hits[i].define_span_toks - 1U;
    c.from_define = true;
  } else if (t->kind == MT_STRING || (t->kind == MT_IDENT && t->sym_id < 0 &&
                                      !(t->flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY | MTF_SHORTHAND | MTF_HAS_ESCAPE)))) {
    c.text = f->src + t->start;
    c.len = t->len;
  } else {
    return c;
  }
  if (c.len == 0U) return c;
  c.kind = min_is_plain_string(c.text, 0U, c.len) ? MIN_CONST_STRING : min_boolean_text(c.text, 0U, c.len);
  return c;
}

/* `<constant> === <constant>` and `!<boolean>` that start at token `i` become one MT_TRUE or MT_FALSE token. */
static bool min_fold_operator_at(min_fold_t *f, uint32_t i) {
  const uint32_t n = f->n;
  const bool negate = is_punct_ch(f->src, &f->toks[i], '!');
  const uint32_t operand = negate ? min_live_next(f->toks, n, i) : i;
  const min_const_t left = min_const_at(f, operand);
  if (left.kind == MIN_CONST_NONE) return false;
  uint32_t end = left.end, value = MIN_CONST_NONE;
  bool from_define = left.from_define;
  if (negate) {
    if (left.kind == MIN_CONST_STRING) return false;
    value = left.kind == MIN_CONST_TRUE ? MIN_CONST_FALSE : MIN_CONST_TRUE;
  } else {
    const uint32_t op_at = min_live_next(f->toks, n, end);
    const uint32_t op = op_at < n ? min_equality_op(f->src, &f->toks[op_at]) : MIN_EQ_NONE;
    if (op == MIN_EQ_NONE) return false;
    const min_const_t right = min_const_at(f, min_live_next(f->toks, n, op_at));
    if (right.kind == MIN_CONST_NONE) return false;
    const bool same = left.kind == MIN_CONST_STRING && right.kind == MIN_CONST_STRING && left.len == right.len &&
                      min_same_bytes(left.text, 1U, right.text, 1U, left.len - 2U);
    value = min_fold_equality(left.kind, right.kind, same, op);
    end = right.end;
    from_define = from_define || right.from_define;
  }
  if (value == MIN_CONST_NONE || !(f->all || from_define)) return false;

  const uint32_t before = f->before;
  if (before != UINT32_MAX) {
    const min_tok_t *b = &f->toks[before];
    const bool stmt = is_punct_ch(f->src, b, ';') || is_punct_ch(f->src, b, '{') || is_punct_ch(f->src, b, '}');
    if (!stmt && !min_opens_conditional(f->src, b) && !min_is_logical_op(f->src, b)) return false;
  }
  const uint32_t after = min_live_next(f->toks, n, end);
  if (after < n && !min_ends_operand(f->src, &f->toks[after])) return false;

  min_fold_drop(f, i + 1U, end + 1U);
  f->toks[i].kind = value == MIN_CONST_TRUE ? MT_TRUE : MT_FALSE;
  f->toks[i].flags |= MTF_EXPR_VALUE;
  if (f->hits) f->hits[i].define_idx = -1;
  return true;
}

/* The token after the `else` body that starts at `at` when that body is a block or a chain of `if` statements
 * whose bodies are blocks, or UINT32_MAX. */
static uint32_t min_else_end(min_fold_t *f, uint32_t at) {
  const uint32_t n = f->n;
  while (at < n) {
    if (is_punct_ch(f->src, &f->toks[at], '{')) {
      const uint32_t close = min_fold_close(f, at, '{', '}');
      return close < n ? close + 1U : UINT32_MAX;
    }
    if (f->toks[at].kind != MT_IDENT || !tok_eq(f->src, &f->toks[at], "if", 2U)) return UINT32_MAX;
    const uint32_t lp = next_code_idx(f->toks, n, at);
    if (lp >= n || !is_punct_ch(f->src, &f->toks[lp], '(')) return UINT32_MAX;
    const uint32_t rp = min_fold_close(f, lp, '(', ')');
    const uint32_t body = rp < n ? next_code_idx(f->toks, n, rp) : n;
    if (body >= n || !is_punct_ch(f->src, &f->toks[body], '{')) return UINT32_MAX;
    const uint32_t close = min_fold_close(f, body, '{', '}');
    if (close >= n) return UINT32_MAX;
    const uint32_t other = next_code_idx(f->toks, n, close);
    if (other >= n || f->toks[other].kind != MT_IDENT || !tok_eq(f->src, &f->toks[other], "else", 4U)) return close + 1U;
    at = next_code_idx(f->toks, n, other);
  }
  return UINT32_MAX;
}

/* Whether a token that starts a statement on a new line would continue an expression in front of it, as the `(` of
 * `x = f\n(g)()` does. What was between the two then has to stay. */
static bool min_joins_previous(_array const uint8_t *src, const min_tok_t *t)
  _requires(t->start <= src._length && t->len <= src._length - t->start)
  _ensures(t->kind == MT_REGEX ==> return)
  _ensures(t->kind == MT_TEMPLATE ==> return == !(t->len > 0U && src[t->start] == 125))
  _ensures((t->kind == MT_PUNCT && t->len == 1U) ==>
           return == (t->first_ch == 40 || t->first_ch == 91 || t->first_ch == 43 || t->first_ch == 45 ||
                      t->first_ch == 47 || t->first_ch == 42))
  _ensures((t->kind != MT_REGEX && t->kind != MT_TEMPLATE && !(t->kind == MT_PUNCT && t->len == 1U)) ==> !return)
{
  if (t->kind == MT_REGEX) return true;
  if (t->kind == MT_TEMPLATE) return !tmpl_closes_subst(src, t);
  if (t->kind != MT_PUNCT || t->len != 1U) return false;
  const uint8_t c = t->first_ch;
  return c == '(' || c == '[' || c == '+' || c == '-' || c == '/' || c == '*';
}

/* `if (<constant>) { ... } [else ...]` keeps the branch that runs. A dropped branch with a `var` or a function
 * stays, because its names are visible outside of it. */
static bool min_fold_if_at(min_fold_t *f, uint32_t i) {
  const uint8_t *src = f->src;
  min_tok_t *toks = f->toks;
  const uint32_t n = f->n;
  const uint32_t lp = min_live_next(toks, n, i);
  if (lp >= n || !is_punct_ch(src, &toks[lp], '(')) return false;
  const min_const_t c = min_const_at(f, min_live_next(toks, n, lp));
  if ((c.kind != MIN_CONST_TRUE && c.kind != MIN_CONST_FALSE) || !(f->all || c.from_define)) return false;
  const uint32_t rp = min_live_next(toks, n, c.end);
  if (rp >= n || !is_punct_ch(src, &toks[rp], ')')) return false;
  const uint32_t body = min_live_next(toks, n, rp);
  if (body >= n || !is_punct_ch(src, &toks[body], '{')) return false;
  const uint32_t close = min_fold_close(f, body, '{', '}');
  if (close >= n) return false;
  const uint32_t after = next_code_idx(toks, n, close);
  const bool has_else = after < n && toks[after].kind == MT_IDENT && tok_eq(src, &toks[after], "else", 4U);
  const uint32_t other = has_else ? next_code_idx(toks, n, after) : n;
  const uint16_t line = (uint16_t)(toks[i].flags & MTF_HAD_NL);

  if (c.kind == MIN_CONST_TRUE) {
    if (has_else) {
      const uint32_t end = min_else_end(f, other);
      if (end == UINT32_MAX) return false;
      if (range_has_hoisted_decl(src, toks, after, end)) return false;
      min_fold_drop(f, after, end);
    }
    toks[body].flags = (uint16_t)((toks[body].flags & (uint16_t)~MTF_HAD_NL) | line);
    min_fold_drop(f, i, body);
    return true;
  }

  if (range_has_hoisted_decl(src, toks, body, close)) return false;
  if (has_else) {
    /* What follows `else` takes the place of the whole statement. */
    if (other >= n || !(is_punct_ch(src, &toks[other], '{') ||
                        (toks[other].kind == MT_IDENT && tok_eq(src, &toks[other], "if", 2U)))) return false;
    toks[other].flags = (uint16_t)((toks[other].flags & (uint16_t)~MTF_HAD_NL) | line);
    min_fold_drop(f, i, other);
    return true;
  }
  const uint32_t before = f->before;
  /* `obj.else\nif (false) {}`: a property name is no keyword. */
  const bool is_else_if = before != UINT32_MAX && toks[before].kind == MT_IDENT &&
                          !(toks[before].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) && tok_eq(src, &toks[before], "else", 4U);
  if (!is_else_if && prev_requires_statement(src, toks, before)) return false;
  if (after < n) {
    const min_tok_t *a = &toks[after];
    /* Removing the branch must never expose a string statement as part of a directive prologue: at the top of a
     * script, a function body or anywhere a prologue may still be running, a new `"use strict"` changes meaning
     * (and is a SyntaxError behind a non-simple parameter list). Which statements came first is not tracked
     * here, so the branch stays before any string. */
    if (a->kind == MT_STRING) return false;
    /* `x = f\nif (false) {}\n(g)()`: the `if` separates two expressions that would join without it. */
    const bool joins = a->kind == MT_TEMPLATE || a->kind == MT_REGEX ||
                       (a->kind == MT_PUNCT && strchr("([+-/*", a->first_ch) != NULL);
    const uint32_t left = is_else_if ? min_live_prev(toks, before) : before;
    if (joins && left != UINT32_MAX && !is_punct_ch(src, &toks[left], ';') && !is_punct_ch(src, &toks[left], '{')) return false;
    toks[after].flags |= line;
  }
  min_fold_drop(f, is_else_if ? before : i, close + 1U);
  if (is_else_if) f->before = min_live_prev(toks, before);
  return true;
}

/* Finds the `:` of the conditional whose `?` is at `q`, and the token after its last operand. */
static bool min_conditional_spans(min_fold_t *f, uint32_t q, uint32_t *colon, uint32_t *end) {
  const uint8_t *src = f->src;
  const min_tok_t *toks = f->toks;
  const bool is_mod = (f->opts->flags & TMT_MIN_MODULE) != 0;
  uint32_t depth = 0, nested = 0;
  *colon = 0;
  for (uint32_t k = q + 1U; k < f->n; k++) {
    if (f->budget == 0U) return false;
    f->budget--;
    const min_tok_t *t = &toks[k];
    if (depth == 0U && *colon != 0U && is_concise_arrow_asi_end(src, toks, k, *colon + 1U, true, is_mod)) {
      *end = k;
      return true;
    }
    if (t->kind == MT_TEMPLATE) {
      if (tmpl_closes_subst(src, t)) {
        if (depth == 0U) { *end = k; return *colon != 0U; }
        depth--;
      }
      if (tmpl_opens_subst(src, t)) depth++;
      continue;
    }
    if (t->kind == MT_IDENT) {
      /* `in` is an operator everywhere but in the head of a `for`, where the first operand could hold it. */
      if (depth == 0U && *colon == 0U && !(t->flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) && tok_eq(src, t, "in", 2U)) return false;
      continue;
    }
    if (t->kind != MT_PUNCT || t->len != 1U) continue;
    const uint8_t c = t->first_ch;
    if (c == '(' || c == '[' || c == '{') {
      depth++;
    } else if (c == ')' || c == ']' || c == '}') {
      if (depth == 0U) { *end = k; return *colon != 0U; }
      depth--;
    } else if (depth == 0U && c == '?') {
      nested++;
    } else if (depth == 0U && c == ':') {
      if (nested > 0U) nested--;
      else if (*colon == 0U) *colon = k;
      else { *end = k; return true; }
    } else if (depth == 0U && (c == ',' || c == ';')) {
      *end = k;
      return *colon != 0U;
    }
  }
  *end = f->n;
  return *colon != 0U;
}

/* `<constant> ? a : b` keeps the operand that is evaluated. */
static bool min_fold_conditional_at(min_fold_t *f, uint32_t i) {
  const uint8_t *src = f->src;
  min_tok_t *toks = f->toks;
  const uint32_t n = f->n;
  const min_const_t c = min_const_at(f, i);
  if ((c.kind != MIN_CONST_TRUE && c.kind != MIN_CONST_FALSE) || !(f->all || c.from_define)) return false;
  const uint32_t q = min_live_next(toks, n, c.end);
  if (q >= n || !is_punct_ch(src, &toks[q], '?')) return false;
  const uint32_t before = f->before;
  if (before == UINT32_MAX || !min_opens_conditional(src, &toks[before])) return false;
  const min_tok_t *b = &toks[before];
  /* After a label or `case x:` the operand would start a statement. */
  if (is_punct_ch(src, b, ':') && !(b->flags & MTF_NO_STMT_START)) return false;

  uint32_t colon = 0, end = 0;
  if (!min_conditional_spans(f, q, &colon, &end)) return false;
  const uint32_t keep = min_live_next(toks, n, c.kind == MIN_CONST_TRUE ? q : colon);
  const uint32_t keep_end = c.kind == MIN_CONST_TRUE ? colon : end;
  if (keep >= keep_end || toks[keep].kind == MT_LEGAL_COMMENT) return false;
  if (c.kind == MIN_CONST_TRUE && end < n && min_joins_previous(src, &toks[end])) return false;
  const min_tok_t *k = &toks[keep];
  const uint32_t second = min_live_next(toks, n, keep);

  if (tok_eq(src, b, "=>", 2U) && is_punct_ch(src, k, '{')) return false;
  /* An anonymous function takes the name of what it is assigned to, but not through a conditional. */
  const bool functional = is_punct_ch(src, k, '(') || tok_eq(src, k, "function", 8U) || tok_eq(src, k, "class", 5U) ||
                          tok_eq(src, k, "async", 5U) || (second < n && tok_eq(src, &toks[second], "=>", 2U));
  if (functional && !is_punct_ch(src, b, ',') && !is_punct_ch(src, b, '[') && !tok_eq(src, b, "return", 6U) &&
      !tok_eq(src, b, "=>", 2U)) return false;
  if (is_punct_ch(src, b, '(')) {
    /* `(true ? o.f : g)()` calls `f` without `this`, and `(o.f)()` does not; `typeof` and `delete` also tell a
     * reference from its value. */
    uint32_t p = before;
    while (p != UINT32_MAX && is_punct_ch(src, &toks[p], '(')) p = min_live_prev(toks, p);
    if (p != UINT32_MAX && (tok_eq(src, &toks[p], "typeof", 6U) || tok_eq(src, &toks[p], "delete", 6U))) return false;
    uint32_t e = end;
    while (e < n && is_punct_ch(src, &toks[e], ')')) e = next_code_idx(toks, n, e);
    if (e < n && e != end && (is_punct_ch(src, &toks[e], '(') || toks[e].kind == MT_TEMPLATE || tok_eq(src, &toks[e], "?.", 2U))) return false;
  }

  /* `return true ?\n a : b`: the line break after `?` must not end the statement. */
  toks[keep].flags = (uint16_t)((toks[keep].flags & (uint16_t)~MTF_HAD_NL) | (toks[i].flags & MTF_HAD_NL));
  min_fold_drop(f, i, keep);
  if (c.kind == MIN_CONST_TRUE) min_fold_drop(f, colon, end);
  return true;
}

/* Moves `before` past the token `i` when that is still there. */
static void min_fold_advance(min_fold_t *f, uint32_t i) {
  const min_tok_t *t = &f->toks[i];
  if (!(t->flags & MTF_SKIP) && t->kind != MT_LEGAL_COMMENT && t->kind != MT_SHEBANG) f->before = i;
}

static void min_fold_conditions(const uint8_t *src, min_tok_vec_t *tv, const tmt_minify_opts_t *opts, const min_scope_ctx_t *sc) {
  min_fold_t f = {
    .src = src, .toks = tv->items, .n = tv->count, .opts = opts,
    .hits = (sc && opts->defines) ? sc->define_hits : NULL,
    .budget = 16ULL * tv->count + 1024ULL,
    .before = UINT32_MAX,
    .all = (opts->flags & TMT_MIN_SYNTAX) != 0,
    .changed = false,
  };
  if (!f.all && !f.hits) return;
  for (uint32_t i = 0; i < f.n; i++) {
    const min_tok_t *t = &f.toks[i];
    if (t->flags & MTF_SKIP) continue;
    if (t->kind == MT_STRING || t->kind == MT_IDENT || is_punct_ch(src, t, '!')) (void)min_fold_operator_at(&f, i);
    min_fold_advance(&f, i);
  }
  f.before = UINT32_MAX;
  for (uint32_t i = 0; i < f.n; i++) {
    const min_tok_t *t = &f.toks[i];
    if (t->flags & MTF_SKIP) continue;
    if (t->kind != MT_IDENT && t->kind != MT_TRUE && t->kind != MT_FALSE) {
      min_fold_advance(&f, i);
      continue;
    }
    if (t->kind == MT_IDENT && !(t->flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) && tok_eq(src, t, "if", 2U)) {
      (void)min_fold_if_at(&f, i);
    } else {
      (void)min_fold_conditional_at(&f, i);
    }
    min_fold_advance(&f, i);
  }
  if (!f.changed) return;
  uint32_t w = 0;
  for (uint32_t i = 0; i < f.n; i++) {
    if (f.toks[i].flags & MTF_SKIP) continue;
    f.toks[w] = f.toks[i];
    if (f.hits) f.hits[w] = f.hits[i];
    w++;
  }
  tv->count = w;
}

static bool emit_tokens(const uint8_t *src, min_tok_vec_t *tv, const tmt_minify_opts_t *opts,
                        const min_scope_ctx_t *sc, tmt_min_buf_t *out, tmt_min_map_t *out_map) {
  if ((opts->flags & (TMT_MIN_SYNTAX | TMT_MIN_DEFINE_FOLD)) != 0) min_fold_conditions(src, tv, opts, sc);
  min_tok_t *toks = tv->items;
  uint32_t n = tv->count;
  bool do_syntax = (opts->flags & TMT_MIN_SYNTAX) != 0;
  bool do_mangle = (opts->flags & TMT_MIN_IDENTIFIERS) != 0;

  /* Single-use `const` inlining and single-stmt brace stripping */
  if (do_syntax) {
    uint8_t cls_brace_stk[64];
    uint32_t cls_bd = 0;
    uint32_t cls_pd = 0;
    bool cls_pending = false;
    uint32_t cls_pending_pd = 0;
    for (uint32_t i = 0; i + 4U < n; i++) {
      if (toks[i].flags & MTF_SKIP) continue;
      if (toks[i].kind == MT_PUNCT) {
        if (is_punct_ch(src, &toks[i], '(')) { cls_pd++; continue; }
        if (is_punct_ch(src, &toks[i], ')')) { if (cls_pd > 0) cls_pd--; continue; }
        if (is_punct_ch(src, &toks[i], '{')) {
          bool is_cls_b = cls_pending && (cls_pd == cls_pending_pd);
          if (is_cls_b) cls_pending = false;
          if (cls_bd < 64U) cls_brace_stk[cls_bd] = is_cls_b ? 1U : 0U;
          cls_bd++;
          continue;
        }
        if (is_punct_ch(src, &toks[i], '}')) {
          if (cls_bd > 0) cls_bd--;
          continue;
        }
        continue;
      }
      if (toks[i].kind != MT_IDENT || (toks[i].flags & MTF_PROP_ACCESS)) continue;
      uint32_t tlen = toks[i].len;
      uint8_t c0 = src[toks[i].start];
      if (tlen == 5U && c0 == 'c' && memcmp(src + toks[i].start, "class", 5U) == 0) {
        cls_pending = true;
        cls_pending_pd = cls_pd;
        continue;
      }
      bool in_cls_body = (cls_bd > 0 && cls_bd <= 64U && cls_brace_stk[cls_bd - 1U] != 0U);
      if (in_cls_body) continue;
      if (tlen != 2U && tlen != 3U && tlen != 5U) continue;
      /* Inline single-use `const/let x = <expr>; return x` -> `return <expr>` */
      if (sc && ((tlen == 5U && c0 == 'c' && memcmp(src + toks[i].start, "const", 5U) == 0) ||
                 (tlen == 3U && c0 == 'l' && memcmp(src + toks[i].start, "let", 3U) == 0)) &&
          i + 4U < n && toks[i + 1U].kind == MT_IDENT && toks[i + 1U].sym_id >= 0 &&
          is_punct_ch(src, &toks[i + 2U], '=')) {
        uint32_t pi = prev_code_idx(toks, i);
        bool stmt_ok = (pi == UINT32_MAX || is_punct_ch(src, &toks[pi], ';') ||
                        is_punct_ch(src, &toks[pi], '{') || is_punct_ch(src, &toks[pi], '}'));
        int32_t sym_id = toks[i + 1U].sym_id;
        if (stmt_ok && !sc->syms[sym_id].pinned && sc->syms[sym_id].use_count == 2U) {
          /* Scan bounded initializer expression up to `;` at depth 0 */
          uint32_t lim_e = (i + 64U < n) ? (i + 64U) : n;
          uint32_t dp = 0, db = 0, dk = 0, semi_idx = lim_e;
          bool has_comma = false;
          for (uint32_t k = i + 3U; k < lim_e; k++) {
            if (toks[k].flags & MTF_SKIP) continue;
            if (dp == 0 && db == 0 && dk == 0 && k > i + 3U && (toks[k].flags & MTF_HAD_NL)) {
              /* Guard against ASI splitting `const x = foo()\nbar(); return x;` */
              break;
            }
            if (is_punct_ch(src, &toks[k], '(')) dp++;
            else if (is_punct_ch(src, &toks[k], ')')) { if (dp == 0) break; dp--; }
            else if (is_punct_ch(src, &toks[k], '{')) db++;
            else if (is_punct_ch(src, &toks[k], '}')) { if (db == 0) break; db--; }
            else if (is_punct_ch(src, &toks[k], '[')) dk++;
            else if (is_punct_ch(src, &toks[k], ']')) { if (dk == 0) break; dk--; }
            else if (dp == 0 && db == 0 && dk == 0) {
              if (is_punct_ch(src, &toks[k], ',')) { has_comma = true; break; }
              if (is_punct_ch(src, &toks[k], ';')) { semi_idx = k; break; }
            }
          }
          if (!has_comma && semi_idx < lim_e && semi_idx > i + 3U) {
            uint32_t ret_i = next_code_idx(toks, n, semi_idx);
            uint32_t id_i = (ret_i < n) ? next_code_idx(toks, n, ret_i) : n;
            uint32_t after_ret = (id_i < n) ? next_code_idx(toks, n, id_i) : n;
            if (ret_i < n && id_i < n &&
                toks[ret_i].kind == MT_IDENT && tok_eq(src, &toks[ret_i], "return", 6U) &&
                toks[id_i].kind == MT_IDENT && toks[id_i].sym_id == sym_id &&
                !(toks[id_i].flags & MTF_PROP_ACCESS) &&
                !(toks[id_i].flags & MTF_HAD_NL) &&
                (after_ret >= n || is_punct_ch(src, &toks[after_ret], ';') || is_punct_ch(src, &toks[after_ret], '}'))) {
              /* Rewrite: keep `return` at `i`, skip `x`, `=`, `;`, old `return`, and `x` */
              toks[i].start = toks[ret_i].start;
              toks[i].len = toks[ret_i].len;
              toks[i].first_ch = toks[ret_i].first_ch;
              toks[i + 1U].flags |= MTF_SKIP;
              toks[i + 2U].flags |= MTF_SKIP;
              toks[i + 3U].flags &= (uint16_t)~MTF_HAD_NL;
              toks[semi_idx].flags |= MTF_SKIP;
              toks[ret_i].flags |= MTF_SKIP;
              toks[id_i].flags |= MTF_SKIP;
              i = id_i;
              continue;
            }
          }
        }
      }
      /* Strip `{ ... }` around safe short single statements in `if (...) { stmt }` / `for (...) { stmt }` / `while (...) { stmt }`
       * Bounded lookahead (<= 32 tokens) keeps this strictly O(1) per branch so large blocks are never rescanned. */
      if (!(toks[i].flags & MTF_OBJ_KEY) &&
          ((tlen == 2U && c0 == 'i' && src[toks[i].start + 1U] == 'f') ||
           (tlen == 3U && c0 == 'f' && memcmp(src + toks[i].start, "for", 3U) == 0) ||
           (tlen == 5U && c0 == 'w' && memcmp(src + toks[i].start, "while", 5U) == 0 &&
            (prev_code_idx(toks, i) == UINT32_MAX || !is_punct_ch(src, &toks[prev_code_idx(toks, i)], '}')))) &&
          is_punct_ch(src, &toks[i + 1U], '(')) {
        uint32_t pi = prev_code_idx(toks, i);
        bool in_obj_or_class_method = false;
        if (pi != UINT32_MAX) {
          if (is_punct_ch(src, &toks[pi], ',') || is_punct_ch(src, &toks[pi], '.') ||
              is_punct_ch(src, &toks[pi], '*')) {
            in_obj_or_class_method = true;
          } else if (toks[pi].kind == MT_IDENT &&
                     (tok_eq(src, &toks[pi], "get", 3U) || tok_eq(src, &toks[pi], "set", 3U) ||
                      tok_eq(src, &toks[pi], "async", 5U) || tok_eq(src, &toks[pi], "static", 6U))) {
            in_obj_or_class_method = true;
          } else if (is_punct_ch(src, &toks[pi], '{')) {
            /* The lexer marks object literals even when identifier analysis is disabled. */
            uint32_t ppi = prev_code_idx(toks, pi);
            if ((toks[pi].flags & MTF_OBJ_BRACE) || (ppi != UINT32_MAX &&
                (is_punct_ch(src, &toks[ppi], '(') || is_punct_ch(src, &toks[ppi], '=') ||
                 is_punct_ch(src, &toks[ppi], ':') || is_punct_ch(src, &toks[ppi], ',') ||
                 is_punct_ch(src, &toks[ppi], '[') || is_punct_ch(src, &toks[ppi], '?') ||
                 (toks[ppi].kind == MT_IDENT && (tok_eq(src, &toks[ppi], "return", 6U) ||
                                                 tok_eq(src, &toks[ppi], "export", 6U) ||
                                                 tok_eq(src, &toks[ppi], "default", 7U)))))) {
              in_obj_or_class_method = true;
            }
          }
        }
        uint32_t lim_p = (i + 34U < n) ? (i + 34U) : n;
        uint32_t close_p = find_matching_delim(src, toks, lim_p, i + 1U, '(', ')');
        /* Control statements `if`/`for`/`while` can NEVER have empty `()` (empty `()` is always a method definition) */
        if (!in_obj_or_class_method && close_p < lim_p && close_p > i + 2U &&
            close_p + 1U < n && is_punct_ch(src, &toks[close_p + 1U], '{')) {
          uint32_t open_b = close_p + 1U;
          uint32_t lim_b = (open_b + 34U < n) ? (open_b + 34U) : n;
          uint32_t close_b = find_matching_delim(src, toks, lim_b, open_b, '{', '}');
          if (close_b < lim_b && is_single_stmt_unbraceable(src, toks, open_b, close_b)) {
            uint32_t after_b = next_code_idx(toks, n, close_b);
            uint32_t last_in = prev_code_idx(toks, close_b);
            bool has_semi = (last_in != UINT32_MAX && is_punct_ch(src, &toks[last_in], ';'));
            bool end_delim = (after_b >= n || is_punct_ch(src, &toks[after_b], '}'));
            if (has_semi || end_delim) {
              toks[open_b].flags |= MTF_SKIP;
              toks[close_b].flags |= MTF_SKIP;
              uint32_t first_in = next_code_idx(toks, close_b, open_b);
              if (first_in < close_b) toks[first_in].flags &= (uint16_t)~MTF_HAD_NL;
            }
          }
        }
      }
    }
  }

  uint8_t prev_last_ch = 0;
  uint16_t prev_kind = MT_EOF;
  bool prev_num_has_dot = false;
  bool prev_was_restricted = false;
  bool prev_was_expr_end = false;
  bool prev_was_shebang = false;
  uint32_t prev_tok_idx = UINT32_MAX;
  uint8_t prev_code_last_ch = 0; /* last byte written for the token at prev_tok_idx (kept comments excluded) */
  uint32_t paren_depth = 0;
  uint32_t bracket_depth = 0;
  uint32_t brace_depth = 0;
  uint8_t active_decl_kw = 0; /* 'l'=let, 'c'=const, 'v'=var */
  uint32_t active_decl_brace = 0;
  uint32_t active_decl_paren = 0;
  uint32_t active_decl_bracket = 0;
  uint32_t map_src_pos = 0, map_src_line = 0, map_src_col = 0;
  size_t map_out_pos = 0;
  uint32_t map_gen_line = 0, map_gen_col = 0;

  for (uint32_t i = 0; i < n; i++) {
    if (toks[i].flags & MTF_SKIP) continue;

    /* Handle ASI newline boundary BEFORE updating bracket depths so closing `}`/`)`/`]` of a
     * multi-line initializer does not falsely end active_decl_kw, and allow merging ASI-separated
     * identical declarations (`var a=1\nvar b=2` -> `var a=1,b=2`). */
    if (active_decl_kw != 0 && paren_depth == active_decl_paren &&
        bracket_depth == active_decl_bracket && brace_depth == active_decl_brace &&
        (toks[i].flags & MTF_HAD_NL) && prev_was_expr_end && !prev_was_restricted) {
      bool is_asi_ident = (toks[i].kind == MT_IDENT && !(toks[i].flags & MTF_PROP_ACCESS) &&
                           !tok_eq(src, &toks[i], "in", 2U) && !tok_eq(src, &toks[i], "instanceof", 10U));
      bool is_asi_lit = (toks[i].kind == MT_NUMBER || toks[i].kind == MT_STRING || toks[i].kind == MT_REGEX ||
                         (toks[i].kind == MT_TEMPLATE && !tmpl_closes_subst(src, &toks[i])));
      bool is_asi_punct = (toks[i].kind == MT_PUNCT &&
                           ((toks[i].len == 1U &&
                             (toks[i].first_ch == '{' || toks[i].first_ch == '!' ||
                              toks[i].first_ch == '~' || toks[i].first_ch == '@')) ||
                            (toks[i].len == 2U &&
                             ((toks[i].first_ch == '+' && src[toks[i].start + 1U] == '+') ||
                              (toks[i].first_ch == '-' && src[toks[i].start + 1U] == '-'))) ||
                            /* `let a\n(f)();let b`: the declaration ended at the line break. */
                            (toks[i].len == 1U && prev_tok_idx != UINT32_MAX &&
                             (toks[prev_tok_idx].flags & MTF_STMT_COMPLETE) != 0U &&
                             (toks[i].first_ch == '(' || toks[i].first_ch == '[' ||
                              toks[i].first_ch == '+' || toks[i].first_ch == '-'))));
      if (is_asi_ident || is_asi_lit || is_asi_punct) {
        if (do_syntax && is_asi_ident && !(toks[i].flags & MTF_OBJ_KEY) &&
            prev_kind != MT_LEGAL_COMMENT && !prev_requires_statement(src, toks, prev_tok_idx)) {
          bool same_kw = (active_decl_kw == 'v' && tok_eq(src, &toks[i], "var", 3U)) ||
                         (active_decl_kw == 'c' && tok_eq(src, &toks[i], "const", 5U));
          if (!same_kw && active_decl_kw == 'l' && tok_eq(src, &toks[i], "let", 3U)) {
            uint32_t after_let = next_code_idx(toks, n, i);
            same_kw = (after_let < n &&
                       ((toks[after_let].kind == MT_IDENT && !(toks[after_let].flags & MTF_PROP_ACCESS) &&
                         !is_always_reserved_word(src, toks[after_let].start, toks[after_let].len)) ||
                        is_punct_ch(src, &toks[after_let], '{') || is_punct_ch(src, &toks[after_let], '[')));
          }
          if (same_kw) {
            if (!min_buf_push_fast(out, ',')) return false;
            prev_last_ch = ',';
            prev_kind = MT_PUNCT;
            prev_num_has_dot = false;
            prev_was_restricted = false;
            prev_was_expr_end = false;
            prev_tok_idx = i;
            prev_code_last_ch = ',';
            continue;
          }
        }
        active_decl_kw = 0;
      }
    }

    if (is_punct_ch(src, &toks[i], '(')) paren_depth++;
    else if (is_punct_ch(src, &toks[i], ')') && paren_depth > 0) {
      paren_depth--;
      if (paren_depth < active_decl_paren) active_decl_kw = 0;
    } else if (is_punct_ch(src, &toks[i], '[')) bracket_depth++;
    else if (is_punct_ch(src, &toks[i], ']') && bracket_depth > 0) {
      bracket_depth--;
      if (bracket_depth < active_decl_bracket) active_decl_kw = 0;
    } else if (is_punct_ch(src, &toks[i], '{')) brace_depth++;
    else if (is_punct_ch(src, &toks[i], '}') && brace_depth > 0) {
      brace_depth--;
      if (brace_depth < active_decl_brace) active_decl_kw = 0;
    }

    /* Track statement-level `let`/`const`/`var` for merging consecutive declarations (`let a=0;let b=1;` -> `let a=0,b=1;`) */
    if (do_syntax && (brace_depth > 0 || (paren_depth == 0 && bracket_depth == 0)) &&
        toks[i].kind == MT_IDENT && !(toks[i].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY))) {
      bool at_stmt_start = (prev_tok_idx == UINT32_MAX ||
                            (is_punct_ch(src, &toks[prev_tok_idx], ';') && prev_code_last_ch == ';' &&
                             !(toks[prev_tok_idx].flags & MTF_NO_STMT_START)) ||
                            (is_punct_ch(src, &toks[prev_tok_idx], '{') && !(toks[prev_tok_idx].flags & MTF_OBJ_BRACE)) ||
                            (is_punct_ch(src, &toks[prev_tok_idx], '}') &&
                             !(toks[prev_tok_idx].flags & (MTF_OBJ_BRACE | MTF_EXPR_VALUE | MTF_ARROW_BODY_END))) ||
                            ((toks[i].flags & MTF_HAD_NL) && prev_was_expr_end && !prev_was_restricted &&
                             !prev_requires_statement(src, toks, prev_tok_idx)));
      if (at_stmt_start) {
        if (tok_eq(src, &toks[i], "let", 3U)) {
          uint32_t after_let = next_code_idx(toks, n, i);
          if (after_let < n &&
              ((toks[after_let].kind == MT_IDENT && !(toks[after_let].flags & MTF_PROP_ACCESS) &&
                !is_always_reserved_word(src, toks[after_let].start, toks[after_let].len)) ||
               is_punct_ch(src, &toks[after_let], '{') || is_punct_ch(src, &toks[after_let], '['))) {
            active_decl_kw = 'l';
            active_decl_brace = brace_depth;
            active_decl_paren = paren_depth;
            active_decl_bracket = bracket_depth;
          } else {
            active_decl_kw = 0;
          }
        } else if (tok_eq(src, &toks[i], "const", 5U)) {
          active_decl_kw = 'c';
          active_decl_brace = brace_depth;
          active_decl_paren = paren_depth;
          active_decl_bracket = bracket_depth;
        } else if (tok_eq(src, &toks[i], "var", 3U)) {
          active_decl_kw = 'v';
          active_decl_brace = brace_depth;
          active_decl_paren = paren_depth;
          active_decl_bracket = bracket_depth;
        } else {
          active_decl_kw = 0;
        }
      }
    }

    /* Drop redundant semicolons ONLY outside `for (...;...;...)` headers */
    if (do_syntax && !(toks[i].flags & MTF_NO_STMT_START) && is_punct_ch(src, &toks[i], ';')) {
      if (prev_tok_idx != UINT32_MAX && is_punct_ch(src, &toks[prev_tok_idx], ';')) {
        continue;
      }
      uint32_t next_i = i + 1U;
      while (next_i < n && (toks[next_i].flags & MTF_SKIP)) next_i++;
      if (next_i < n && is_punct_ch(src, &toks[next_i], '}') &&
          !prev_requires_statement(src, toks, prev_tok_idx)) {
        active_decl_kw = 0;
        continue;
      }
      /* Merge consecutive identical `let`/`const`/`var` declarations at the same delimiter depths */
      if (active_decl_kw != 0 && paren_depth == active_decl_paren &&
          bracket_depth == active_decl_bracket && brace_depth == active_decl_brace &&
          next_i < n && toks[next_i].kind == MT_IDENT && !(toks[next_i].flags & MTF_PROP_ACCESS)) {
        bool same_kw = (active_decl_kw == 'c' && tok_eq(src, &toks[next_i], "const", 5U)) ||
                       (active_decl_kw == 'v' && tok_eq(src, &toks[next_i], "var", 3U));
        if (!same_kw && active_decl_kw == 'l' && tok_eq(src, &toks[next_i], "let", 3U)) {
          uint32_t after_let = next_code_idx(toks, n, next_i);
          same_kw = (after_let < n &&
                     ((toks[after_let].kind == MT_IDENT && !(toks[after_let].flags & MTF_PROP_ACCESS) &&
                       !is_always_reserved_word(src, toks[after_let].start, toks[after_let].len)) ||
                      is_punct_ch(src, &toks[after_let], '{') || is_punct_ch(src, &toks[after_let], '[')));
        }
        if (same_kw) {
          toks[next_i].flags |= MTF_SKIP;
          if (!min_buf_push_fast(out, ',')) return false;
          prev_last_ch = ',';
          prev_kind = MT_PUNCT;
          prev_num_has_dot = false;
          prev_was_restricted = false;
          prev_was_expr_end = false;
          prev_tok_idx = i;
          prev_code_last_ch = ',';
          continue;
        }
      }
      active_decl_kw = 0;
    }

    /* Safe trailing comma removal: `{a:1,}` -> `{a:1}`, `[1,]` -> `[1]` (preserving array holes `[,]`, `[1,,]`) */
    if (do_syntax && is_punct_ch(src, &toks[i], ',')) {
      uint32_t ni = next_code_idx(toks, n, i);
      if (ni < n && (is_punct_ch(src, &toks[ni], '}') || is_punct_ch(src, &toks[ni], ']')) &&
          prev_tok_idx != UINT32_MAX &&
          !is_punct_ch(src, &toks[prev_tok_idx], ',') &&
          !is_punct_ch(src, &toks[prev_tok_idx], '[')) {
        continue;
      }
    }

    const uint8_t *emit_ptr = src + toks[i].start;
    uint32_t emit_len = toks[i].len;
    uint16_t cur_kind = toks[i].kind;
    bool cur_num_has_dot = (toks[i].flags & MTF_NUM_HAS_DOT) != 0;
    bool is_shorthand_expand = false;
    bool is_export_shorthand_expand = false;
    bool wrap_parens = false;
    const uint8_t *mangled_ptr = NULL;
    uint32_t mangled_len = 0;
    uint32_t consume_extra = 0;
    uint8_t num_scratch[32];

    if (__builtin_expect(sc && sc->define_hits != NULL && sc->define_hits[i].define_idx >= 0, 0) && opts->defines) {
      const tmt_min_define_t *def = &opts->defines[sc->define_hits[i].define_idx];
      emit_ptr = (const uint8_t *)def->value;
      emit_len = def->value_len;
      consume_extra = sc->define_hits[i].define_span_toks > 0 ? sc->define_hits[i].define_span_toks - 1U : 0;
      wrap_parens = define_value_needs_parens((const uint8_t *)def->value, def->value_len);
      cur_kind = (emit_len > 0 && is_digit(emit_ptr[0])) ? MT_NUMBER : MT_IDENT;
      cur_num_has_dot = false;
      if ((toks[i].flags & MTF_SHORTHAND) != 0U) {
        /* `{ NAME }` -> `{NAME:value}`; the `{` or `,` in front of the key needs no space. */
        if (tok_eq(src, &toks[i], "__proto__", 9U)) {
          /* A literal __proto__: value would set the prototype instead. */
          if (!min_buf_append_fast(out, (const uint8_t *)"[\"__proto__\"]:", 14U)) return false;
        } else if (!min_buf_append_fast(out, src + toks[i].start, toks[i].len) || !min_buf_push_fast(out, ':')) return false;
        prev_last_ch = ':';
        prev_kind = MT_PUNCT;
      }
    } else if (cur_kind == MT_TRUE || cur_kind == MT_FALSE) {
      const bool value = cur_kind == MT_TRUE;
      emit_ptr = (const uint8_t *)(do_syntax ? (value ? "!0" : "!1") : (value ? "true" : "false"));
      emit_len = do_syntax ? 2U : (value ? 4U : 5U);
      cur_kind = do_syntax ? MT_NUMBER : MT_IDENT;
      cur_num_has_dot = false;
    } else if (do_syntax && cur_kind == MT_NUMBER && emit_len >= 3U && emit_len < sizeof(num_scratch)) {
      /* Shorten `0.5` -> `.5` and `1.0` -> `1` (when not followed by `.` member access) */
      if (emit_ptr[0] == '0' && emit_ptr[1] == '.' && is_digit(emit_ptr[2])) {
        emit_ptr++;
        emit_len--;
        cur_num_has_dot = true;
      } else if (cur_num_has_dot && emit_ptr[emit_len - 1U] == '0' && emit_ptr[emit_len - 2U] == '.') {
        /* Check plain decimal digits before `.0` (no `e`/`E`/`x`/`_`) */
        bool plain_dec = true;
        for (uint32_t k = 0; k + 2U < emit_len; k++) {
          if (!is_digit(emit_ptr[k])) { plain_dec = false; break; }
        }
        uint32_t ni = next_code_idx(toks, n, i);
        if (plain_dec && (ni >= n || !is_punct_ch(src, &toks[ni], '.'))) {
          emit_len -= 2U;
          cur_num_has_dot = false;
        }
      }
    } else if (do_syntax && toks[i].kind == MT_IDENT &&
               !(toks[i].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY | MTF_SHORTHAND)) &&
               toks[i].sym_id < 0 &&
               ((emit_len == 4U && emit_ptr[0] == 't' && memcmp(emit_ptr, "true", 4U) == 0) ||
                (emit_len == 5U && emit_ptr[0] == 'f' && memcmp(emit_ptr, "false", 5U) == 0) ||
                (emit_len == 9U && emit_ptr[0] == 'u' && sc && toks[i].sym_id != MIN_SYM_KEEP_FREE &&
                 memcmp(emit_ptr, "undefined", 9U) == 0))) {
      /* Shorten `true` -> `!0`, `false` -> `!1`, `undefined` -> `void 0` when safe wrt precedence & member access */
      uint32_t ni = next_code_idx(toks, n, i);
      bool unsafe_next = (ni < n && toks[ni].kind == MT_PUNCT &&
                          (is_punct_ch(src, &toks[ni], '.') || is_punct_ch(src, &toks[ni], '[') ||
                           is_punct_ch(src, &toks[ni], '(') ||
                           (toks[ni].len == 2U && src[toks[ni].start] == '?' && src[toks[ni].start + 1U] == '.') ||
                           (toks[ni].len == 2U && src[toks[ni].start] == '*' && src[toks[ni].start + 1U] == '*')));
      bool is_undefined = (emit_len == 9U);
      if (!unsafe_next && literal_value_position(src, toks, i, ni, n, is_undefined)) {
        if (emit_len == 4U) {
          emit_ptr = (const uint8_t *)"!0";
          emit_len = 2U;
          cur_kind = MT_NUMBER;
          cur_num_has_dot = false;
        } else if (emit_len == 5U) {
          emit_ptr = (const uint8_t *)"!1";
          emit_len = 2U;
          cur_kind = MT_NUMBER;
          cur_num_has_dot = false;
        } else if (ni >= n || !is_assign_or_update_punct(src, &toks[ni])) {
          emit_ptr = (const uint8_t *)"void 0";
          emit_len = 6U;
          cur_kind = MT_NUMBER;
          cur_num_has_dot = false;
        }
      }
    } else if (do_mangle && sc && toks[i].sym_id >= 0) {
      const min_sym_t *sym = &sc->syms[toks[i].sym_id];
      if (sym->mangled_len > 0) {
        if (toks[i].flags & MTF_EXPORT_SHORTHAND) {
          is_export_shorthand_expand = true;
          mangled_ptr = (const uint8_t *)sym->mangled;
          mangled_len = sym->mangled_len;
        } else if (toks[i].flags & MTF_SHORTHAND) {
          is_shorthand_expand = true;
          mangled_ptr = (const uint8_t *)sym->mangled;
          mangled_len = sym->mangled_len;
        } else {
          emit_ptr = (const uint8_t *)sym->mangled;
          emit_len = sym->mangled_len;
        }
      }
      /* Compound assignment folding: `a = a + b;` -> `a+=b;` for local non-shorthand bindings at statement start */
      bool stmt_assign_ctx = (prev_tok_idx == UINT32_MAX ||
                              is_punct_ch(src, &toks[prev_tok_idx], ';') ||
                              (is_punct_ch(src, &toks[prev_tok_idx], '{') &&
                               !(toks[prev_tok_idx].flags & (MTF_OBJ_BRACE | MTF_DESTRUCT_OBJ))) ||
                              is_punct_ch(src, &toks[prev_tok_idx], '}') ||
                              (is_punct_ch(src, &toks[prev_tok_idx], ')') &&
                               (!(toks[prev_tok_idx].flags & MTF_EXPR_VALUE) || (toks[i].flags & MTF_HAD_NL))));
      if (do_syntax && stmt_assign_ctx && !is_shorthand_expand && !(toks[i].flags & (MTF_PROP_ACCESS | MTF_SHORTHAND)) && i + 4U < n &&
          is_punct_ch(src, &toks[i + 1U], '=') &&
          toks[i + 2U].kind == MT_IDENT && toks[i + 2U].sym_id == toks[i].sym_id &&
          !(toks[i + 2U].flags & MTF_PROP_ACCESS) &&
          toks[i + 3U].kind == MT_PUNCT && toks[i + 3U].len == 1U &&
          (src[toks[i + 3U].start] == '+' || src[toks[i + 3U].start] == '-' ||
           src[toks[i + 3U].start] == '*' || src[toks[i + 3U].start] == '/') &&
          (toks[i + 4U].kind == MT_IDENT || toks[i + 4U].kind == MT_NUMBER)) {
        uint32_t after_rhs = next_code_idx(toks, n, i + 4U);
        bool safe_end = (after_rhs >= n ||
                         is_punct_ch(src, &toks[after_rhs], ';') ||
                         is_punct_ch(src, &toks[after_rhs], '}') ||
                         is_punct_ch(src, &toks[after_rhs], ',') ||
                         is_punct_ch(src, &toks[after_rhs], ')'));
        if (safe_end && !(toks[i + 4U].flags & MTF_PROP_ACCESS)) {
          /* Emit `a+=` by rewriting: mark `=` and `a` skipped, and emit `<name><op>=` right here */
          uint8_t op_ch = src[toks[i + 3U].start];
          if (emit_len + 2U <= sizeof(num_scratch)) {
            memcpy(num_scratch, emit_ptr, emit_len);
            num_scratch[emit_len] = op_ch;
            num_scratch[emit_len + 1U] = '=';
            emit_ptr = num_scratch;
            emit_len += 2U;
            cur_kind = MT_PUNCT;
            consume_extra = 3U; /* skip `=`, second `a`, and `<op>` */
          }
        }
      }
    }

    if (emit_len == 0) {
      i += consume_extra;
      continue;
    }

    bool had_nl = (toks[i].flags & MTF_HAD_NL) != 0;
    uint8_t first_ch = wrap_parens ? '(' : emit_ptr[0];

    if (prev_last_ch != 0) {
      bool must_nl = false;
      if (prev_was_shebang) {
        must_nl = true;
      } else if (had_nl) {
        if (prev_was_restricted) {
          must_nl = true;
        } else if (prev_tok_idx != UINT32_MAX && prev_code_last_ch != ',' &&
                   (toks[prev_tok_idx].kind == MT_IDENT || toks[prev_tok_idx].kind == MT_STRING) &&
                   (toks[prev_tok_idx].flags & MTF_STMT_COMPLETE) != 0U &&
                   (first_ch == '(' || first_ch == '[' || first_ch == '+' || first_ch == '-' ||
                    first_ch == '`' || first_ch == '/')) {
          /* `import "m"\n(f)()`, `let timer\n[a].x`, `break L\n/re/.test(s)`: the next line is a statement. */
          must_nl = true;
        } else if (prev_tok_idx != UINT32_MAX && is_punct_ch(src, &toks[prev_tok_idx], '}') &&
                   !(toks[prev_tok_idx].flags & MTF_OBJ_BRACE) && prev_code_last_ch == '}' &&
                   (first_ch == '(' || first_ch == '[' || first_ch == '+' || first_ch == '-' ||
                    first_ch == '`' || first_ch == '/' || first_ch == '*')) {
          /* `x = () => { ... }\n *m() {}` in a class body: the generator method starts a new element.
           * `x = () => { ... }\n (f)()`: the block body of an arrow function cannot be called, indexed,
           * tagged or used as an operand, so the line break ends the statement. This pass does not know
           * which `}` close an arrow body; keeping the source's line break after any `}` that is not an
           * object literal's is right for all of them (a function expression's `}` is still followed by
           * its call, one line lower). */
          must_nl = true;
        } else if (prev_tok_idx != UINT32_MAX && is_postfix_update(&toks[prev_tok_idx]) &&
                   (first_ch == '(' || first_ch == '[')) {
          /* `n++\n (f)()` / `n--\n [a].length`: a postfix update cannot be called or indexed, so the line
           * break ends the statement and has to stay. */
          must_nl = true;
        } else if (toks[i].kind == MT_PUNCT && toks[i].len == 2U &&
                   ((first_ch == '+' && emit_ptr[1] == '+') || (first_ch == '-' && emit_ptr[1] == '-'))) {
          must_nl = true;
        } else if (brace_depth > 0 && prev_tok_idx != UINT32_MAX &&
                   (is_punct_ch(src, &toks[i], '*') || is_punct_ch(src, &toks[i], '[') ||
                    is_punct_ch(src, &toks[i], '@')) &&
                   (toks[prev_tok_idx].kind == MT_IDENT || toks[prev_tok_idx].kind == MT_STRING ||
                    toks[prev_tok_idx].kind == MT_NUMBER || is_punct_ch(src, &toks[prev_tok_idx], ']'))) {
          /* An uninitialized class field can end here. Keeping the source newline also preserves a modifier or a continued expression. */
          must_nl = true;
        } else if (prev_was_expr_end &&
                   (cur_kind == MT_IDENT || toks[i].kind == MT_IDENT || cur_kind == MT_NUMBER || cur_kind == MT_STRING ||
                    cur_kind == MT_REGEX || cur_kind == MT_TEMPLATE ||
                    first_ch == '{' || first_ch == '!' || first_ch == '~' || first_ch == '@')) {
          if (prev_last_ch != ';' && prev_last_ch != '{' && prev_last_ch != ',' &&
              prev_last_ch != '(' && prev_last_ch != '[' && prev_last_ch != ':' &&
              prev_last_ch != '=' && prev_last_ch != '?') {
            must_nl = true;
          }
        }
      }

      if (must_nl) {
        /* An identifier on a new line can start a statement where a parenthesis would
         * continue a call. Exclude control heads and the opening of a template substitution. */
        bool starts_call = wrap_parens && prev_tok_idx != UINT32_MAX &&
                           (toks[prev_tok_idx].flags & MTF_EXPR_VALUE) &&
                           !tmpl_opens_subst(src, &toks[prev_tok_idx]);
        if (!min_buf_push_fast(out, starts_call ? ';' : '\n')) return false;
      } else if (needs_space_between(prev_last_ch, first_ch, prev_kind, prev_num_has_dot, cur_kind)) {
        if (!min_buf_push_fast(out, ' ')) return false;
      }
    }

    if (__builtin_expect(out_map != NULL, 0) &&
        (toks[i].kind == MT_IDENT || toks[i].kind == MT_NUMBER || toks[i].kind == MT_STRING ||
         toks[i].kind == MT_TEMPLATE || toks[i].kind == MT_REGEX)) {
      /* Advance source & generated UTF-16 line/col cursors monotonically (handles LF/CRLF/CR & surrogate pairs) */
      size_t ts = (size_t)toks[i].start;
      size_t sp = (size_t)map_src_pos;
      if (ts >= sp) {
        min_advance_utf16_pos(src, &sp, ts, &map_src_line, &map_src_col);
        map_src_pos = (uint32_t)sp;
      }
      min_advance_utf16_pos(out->data, &map_out_pos, out->len, &map_gen_line, &map_gen_col);
      min_map_push(out_map, map_gen_line, map_gen_col, map_src_line, map_src_col);
    }

    if (is_export_shorthand_expand) {
      if (!min_buf_append_fast(out, mangled_ptr, mangled_len)) return false;
      if (!min_buf_append_fast(out, (const uint8_t *)" as ", 4U)) return false;
      if (!min_buf_append_fast(out, emit_ptr, emit_len)) return false;
      prev_last_ch = emit_ptr[emit_len - 1U];
    } else if (is_shorthand_expand) {
      if (!min_buf_append_fast(out, emit_ptr, emit_len)) return false;
      if (!min_buf_push_fast(out, ':')) return false;
      if (!min_buf_append_fast(out, mangled_ptr, mangled_len)) return false;
      prev_last_ch = mangled_ptr[mangled_len - 1U];
    } else if (wrap_parens) {
      if (!min_buf_push_fast(out, '(')) return false;
      if (!min_buf_append_fast(out, emit_ptr, emit_len)) return false;
      if (!min_buf_push_fast(out, ')')) return false;
      prev_last_ch = ')';
    } else if (__builtin_expect(emit_len == 1U, 1)) {
      uint8_t ch = emit_ptr[0];
      if (!min_buf_push_fast(out, ch)) return false;
      prev_last_ch = ch;
    } else {
      if (!min_buf_append_fast(out, emit_ptr, emit_len)) return false;
      prev_last_ch = emit_ptr[emit_len - 1U];
    }

    prev_kind = wrap_parens ? MT_PUNCT : cur_kind;
    prev_num_has_dot = cur_num_has_dot;
    prev_was_shebang = (toks[i].kind == MT_SHEBANG);
    if (toks[i].kind != MT_LEGAL_COMMENT) {
      prev_was_restricted = (toks[i].kind == MT_IDENT && !(toks[i].flags & MTF_PROP_ACCESS) &&
                             is_restricted_keyword(src, toks[i].start, toks[i].len));
      /* A member name ends a class element even when it is spelled like an operator (`typeof`, `in`).
       * A `}` only ends an expression (requiring ASI before a following statement) when it closes an
       * object literal, class/function expression, arrow block body, or `export { ... }` clause — NOT
       * a function/class declaration or block statement. */
      prev_was_expr_end = (toks[i].flags & MTF_EXPR_VALUE) != 0 ||
                          (toks[i].kind == MT_IDENT && (toks[i].flags & MTF_OBJ_KEY) != 0) ||
                          (toks[i].kind == MT_PUNCT && toks[i].len == 1U &&
                           (src[toks[i].start] == ')' || src[toks[i].start] == ']' ||
                            (src[toks[i].start] == '}' && (toks[i].flags & MTF_ARROW_BODY_END) != 0)));
      prev_tok_idx = i;
      prev_code_last_ch = prev_last_ch;
    }
    i += consume_extra;
  }

  return !out->oom && (!out_map || !out_map->oom);
}

/* -------------------------------------------------------------------------
 * Public Entry Point
 * ------------------------------------------------------------------------- */

bool tmt_minify_js_mapped(const uint8_t *src, uint32_t len, const tmt_minify_opts_t *opts,
                          tmt_min_buf_t *out, tmt_min_map_t *out_map) {
  if (!out || (!src && len > 0) || len > TMT_MIN_MAX_SOURCE_SIZE) return false;
  tmt_minify_opts_t default_opts = { TMT_MIN_WHITESPACE | TMT_MIN_SYNTAX | TMT_MIN_IDENTIFIERS, NULL, 0 };
  const tmt_minify_opts_t *o = opts ? opts : &default_opts;

  if (len == 0) return true;
  if (!tmt_min_buf_reserve(out, len < 256U ? 256U : (size_t)len)) return false;

  /* If all transforms are disabled, copy verbatim. */
  if ((o->flags & (TMT_MIN_WHITESPACE | TMT_MIN_SYNTAX | TMT_MIN_IDENTIFIERS)) == 0 && o->define_count == 0) {
    return tmt_min_buf_append(out, src, len);
  }

  min_tok_vec_t tv = { NULL, 0, 0, false };
  if (!tokenize_js(src, len, o->flags, &tv)) {
    free(tv.items);
    out->oom = true;
    return false;
  }

  bool need_scope = ((o->flags & TMT_MIN_IDENTIFIERS) != 0) || (o->define_count > 0);
  min_scope_ctx_t sc;
  if (need_scope) {
    analyze_scopes_and_defines(src, len, &tv, o, &sc);
    if (sc.oom) {
      scope_ctx_free(&sc);
      free(tv.items);
      out->oom = true;
      return false;
    }
  }

  bool ok = emit_tokens(src, &tv, o, need_scope ? &sc : NULL, out, out_map);

  if (need_scope) scope_ctx_free(&sc);
  free(tv.items);
  return ok;
}

bool tmt_minify_js(const uint8_t *src, uint32_t len, const tmt_minify_opts_t *opts, tmt_min_buf_t *out) {
  return tmt_minify_js_mapped(src, len, opts, out, NULL);
}
