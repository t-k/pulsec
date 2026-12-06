#include "analyzer.h"
#include "tmt_simd_scan.h"

#include <errno.h>
#include <stdlib.h>
#include <string.h>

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

static inline bool an_is_ws(uint8_t c) {
  return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v';
}

/* Returns the byte length of the ECMAScript WhiteSpace or LineTerminator at src[pos], or 0: TAB, VT,
 * FF, SP, LF, CR, ZWNBSP (U+FEFF), LS/PS (U+2028/U+2029) and every Zs character (U+00A0, U+1680,
 * U+2000..U+200A, U+202F, U+205F, U+3000). */
static inline uint32_t an_utf8_ws_len(const uint8_t *src, uint32_t pos, uint32_t len) {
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

static inline bool an_is_id_start_at(const uint8_t *src, uint32_t pos, uint32_t len) {
  if (pos >= len) return false;
  uint8_t c = src[pos];
  if (c < 0x80U) return (tmt_id_lut[c] & 1U) != 0;
  return an_utf8_ws_len(src, pos, len) == 0U;
}

static inline bool an_is_id_cont_at(const uint8_t *src, uint32_t pos, uint32_t len) {
  if (pos >= len) return false;
  uint8_t c = src[pos];
  if (c < 0x80U) return (tmt_id_lut[c] & 2U) != 0;
  return an_utf8_ws_len(src, pos, len) == 0U;
}

static inline uint32_t an_hex_digit(uint8_t c) {
  if (c >= '0' && c <= '9') return (uint32_t)(c - '0');
  if (c >= 'a' && c <= 'f') return (uint32_t)(c - 'a' + 10);
  if (c >= 'A' && c <= 'F') return (uint32_t)(c - 'A' + 10);
  return 16U;
}

/* Byte length of a Unicode escape in an identifier at src[pos] (`\u0061` or `\u{61}` up to
 * U+10FFFF), or 0. Spans keep the escape as written; consumers decode the name. */
static inline uint32_t an_ident_escape_len(const uint8_t *src, uint32_t pos, uint32_t len) {
  if (pos + 2U >= len || src[pos] != '\\' || src[pos + 1U] != 'u') return 0;
  uint32_t p = pos + 2U;
  if (src[p] == '{') {
    uint32_t value = 0, digits = 0;
    for (p++; p < len && an_hex_digit(src[p]) < 16U; p++, digits++) {
      value = value * 16U + an_hex_digit(src[p]);
      if (value > 0x10FFFFU) return 0;
    }
    return digits > 0 && p < len && src[p] == '}' ? p + 1U - pos : 0;
  }
  if (pos + 6U > len) return 0;
  for (uint32_t i = 0; i < 4U; i++) {
    if (an_hex_digit(src[p + i]) >= 16U) return 0;
  }
  return 6U;
}

static inline bool an_is_id_cont(uint8_t c) {
  return (tmt_id_lut[c] & 2U) != 0 || c >= 0x80U;
}

/* Byte length of the white space character (ASCII, NBSP, U+2028/U+2029, other Unicode spaces) that
 * ends just before `p`, or 0. */
static inline uint32_t an_ws_len_back(const uint8_t *src, uint32_t p) {
  if (p == 0) return 0;
  if (an_is_ws(src[p - 1U])) return 1U;
  if (src[p - 1U] < 0x80U) return 0;
  if (p >= 2U && an_utf8_ws_len(src, p - 2U, p) == 2U) return 2U;
  if (p >= 3U && an_utf8_ws_len(src, p - 3U, p) == 3U) return 3U;
  return 0;
}

/* Skips white space backward from `p`, Unicode white space included. */
static inline uint32_t an_skip_ws_back(const uint8_t *src, uint32_t p) {
  uint32_t n;
  while ((n = an_ws_len_back(src, p)) > 0) p -= n;
  return p;
}

/* True when a braced escape (`\u{61}`) ends just before `p`. A `\u0061` escape ends in a hex digit,
 * which reads as an identifier byte anyway. */
static inline bool an_braced_escape_before(const uint8_t *src, uint32_t p) {
  if (p < 5U || src[p - 1U] != '}') return false;
  uint32_t q = p - 1U;
  while (q > 3U && an_hex_digit(src[q - 1U]) < 16U) q--;
  return q < p - 1U && src[q - 1U] == '{' && src[q - 2U] == 'u' && src[q - 3U] == '\\';
}

/* True when the byte before `p` belongs to an identifier: not the last byte of Unicode white space. */
static inline bool an_id_byte_before(const uint8_t *src, uint32_t p) {
  return p > 0 && ((an_is_id_cont(src[p - 1U]) && an_ws_len_back(src, p) == 0) || an_braced_escape_before(src, p));
}

/* An identifier starts at src[pos]: an ID_Start character or a Unicode escape. Every scan that reads
 * identifiers goes through these, so `\u0061` is never cut into `\` and `u0061`. */
static inline bool an_at_id_start(const uint8_t *src, uint32_t pos, uint32_t len) {
  return an_is_id_start_at(src, pos, len) || an_ident_escape_len(src, pos, len) > 0;
}

/* An identifier continues at src[pos]: an ID_Continue character or a Unicode escape. */
static inline bool an_at_id_part(const uint8_t *src, uint32_t pos, uint32_t len) {
  return an_is_id_cont_at(src, pos, len) || an_ident_escape_len(src, pos, len) > 0;
}

/* Offset after the identifier characters and escapes from `p`, at most `limit`. */
static inline uint32_t an_skip_id_parts(const uint8_t *src, uint32_t p, uint32_t limit, uint32_t len) {
  while (p < limit) {
    uint32_t n = an_is_id_cont_at(src, p, len) ? 1U : an_ident_escape_len(src, p, len);
    if (n == 0 || p + n > limit) break;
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

typedef struct {
  const uint8_t *src;
  uint32_t len;
  uint32_t pos;
  uint32_t opts;
  bool is_tsx;
  bool plain_js; /* AN_OPT_PLAIN_JS: `a < b > c` is always a comparison */
  bool check_cjs;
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
  uint8_t prev_tok;
  tmt_an_buf_t *buf;
} an_ctx_t;

static inline bool an_in_deferred_export_init(const an_ctx_t *c) {
  return c->deferred_body_depth > 0 || c->deferred_arrow_expr ||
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

static inline bool an_in_init(const an_ctx_t *c) {
  return c->in_export_var || c->in_top_var || c->in_default_expr;
}

static inline bool an_at_statement_depth(const an_ctx_t *c) {
  return c->brace_depth == 0 && c->paren_depth == 0 && c->bracket_depth == 0;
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

static inline uint32_t an_nesting(const an_ctx_t *c) {
  return c->brace_depth + c->bracket_depth + c->paren_depth;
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

/* True when the property name that ends before `pos` is `valueOf` or `toString`, as a name or a string: an operator
 * or a template applied to the object calls it. */
static bool an_conversion_hook_before(const uint8_t *src, uint32_t pos) {
  while (pos > 0U && an_is_ws(src[pos - 1U])) pos--;
  if (pos > 0U && (src[pos - 1U] == '"' || src[pos - 1U] == '\'')) pos--;
  if (pos >= 7U && memcmp(src + pos - 7U, "valueOf", 7U) == 0) return true;
  return pos >= 8U && memcmp(src + pos - 8U, "toString", 8U) == 0;
}

static uint32_t an_skip_ws_and_comments_back(const uint8_t *src, uint32_t p);

/* True when the operand that starts at `pos` (after any `(` before it) is converted to a primitive by what stands
 * before it: an arithmetic, bitwise, relational or equality operator, or the opening of a template substitution. */
static bool an_coercing_operator_before(const uint8_t *src, uint32_t pos) {
  for (;;) {
    pos = an_skip_ws_and_comments_back(src, pos);
    if (pos > 0U && src[pos - 1U] == '(') { pos--; continue; }
    break;
  }
  if (pos == 0U) return false;
  uint8_t c = src[pos - 1U], p = pos >= 2U ? src[pos - 2U] : 0U;
  if (c == '{') return p == '$';
  if (c == '>') return p != '='; /* not `=>` */
  if (c == '=') return p == '=' || p == '!' || p == '+' || p == '-' || p == '*' || p == '/' || p == '%' || p == '&' || p == '|' || p == '^' || p == '<' || p == '>';
  return c == '+' || c == '-' || c == '*' || c == '/' || c == '%' || c == '<' || c == '&' || c == '|' || c == '^' || c == '~';
}

static inline void an_end_init(an_ctx_t *c) {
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
static bool an_is_statement_keyword(const uint8_t *s, uint32_t len) {
  static const char *const words[] = {
    "if", "for", "while", "do", "switch", "try", "with", "throw", "return", "break", "continue",
    "debugger", "else", "catch", "finally", "case", "default", "import", "export",
  };
  for (size_t i = 0; i < sizeof(words) / sizeof(words[0]); i++) {
    if (strlen(words[i]) == len && memcmp(s, words[i], len) == 0) return true;
  }
  return false;
}

/* Inside the body of a class. Its members follow the class rules of the main loop (`static`,
 * computed keys, decorators), the same for a class expression as for a class declaration. */
static inline bool an_in_class_body(const an_ctx_t *c) {
  return c->class_body_depth > 0 && c->brace_depth >= c->class_body_depth;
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

static bool an_span_has_line_break(const uint8_t *src, uint32_t start, uint32_t end) {
  for (uint32_t p = start; p < end; p++) {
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
    case 'c': return an_match_kw(c, q, "const", 5U) || an_match_kw(c, q, "continue", 8U);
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
    /* A declaration's body or heritage clause may start on the next line. */
    bool type_continues = continues || (!at_end && c->src[q] == '{') ||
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
  const uint8_t *s = c->src;
  uint32_t len = c->len;
  uint32_t save = c->pos;
  c->pos = p;
  an_skip_ws_and_comments(c);
  uint32_t name_s = 0, name_e = 0;
  if (c->pos < len && an_at_id_start(s, c->pos, len)) {
    an_scan_ident(c, &name_s, &name_e);
    an_skip_ws_and_comments(c);
  }
  if (c->pos >= len || s[c->pos] != '{') {
    c->pos = save;
    return;
  }
  uint32_t q = c->pos + 1U;
  bool operand = false;
  bool effect = false;
  bool unknown = false;
  while (q < len && !effect) {
    uint8_t b = s[q];
    if (b == '}') break;
    if (b == '\'' || b == '"') {
      c->pos = q;
      an_scan_string(c, NULL, NULL);
      q = c->pos;
      operand = true;
    } else if (b == '/' && q + 1U < len && (s[q + 1U] == '/' || s[q + 1U] == '*')) {
      c->pos = q;
      if (s[q + 1U] == '/') an_skip_line_comment(c);
      else an_skip_block_comment(c);
      q = c->pos;
    } else if (an_utf8_ws_len(s, q, len) > 0) {
      q += an_utf8_ws_len(s, q, len); /* Unicode white space included */
    } else if (b >= '0' && b <= '9') {
      q++;
      while (q < len && (an_is_id_cont_at(s, q, len) || s[q] == '.')) q++;
      operand = true;
    } else if (an_at_id_start(s, q, len)) {
      uint32_t id_s = q;
      q = an_skip_id_parts(s, q, len, len);
      uint32_t id_len = q - id_s;
      if ((id_len == 3U && memcmp(s + id_s, "new", 3U) == 0) ||
          (id_len == 5U && (memcmp(s + id_s, "await", 5U) == 0 || memcmp(s + id_s, "yield", 5U) == 0)) ||
          (id_len == 6U && memcmp(s + id_s, "delete", 6U) == 0)) {
        effect = true;
      }
      /* `Name.Member` with the enum's own name reads a member defined above: no getter can run. */
      if (name_e > name_s && id_len == name_e - name_s && memcmp(s + id_s, s + name_s, id_len) == 0 &&
          q < len && s[q] == '.' && q + 1U < len && an_at_id_start(s, q + 1U, len)) {
        q = an_skip_id_parts(s, q + 1U, len, len);
      }
      operand = true;
    } else if (b == '(') {
      if (operand) effect = true; /* Call */
      q++;
    } else if (b == ')') {
      operand = true;
      q++;
    } else if (b == '.') {
      unknown = true; /* Member access may invoke a getter */
      operand = false;
      q++;
    } else if (b == '+' || b == '-') {
      if (q + 1U < len && s[q + 1U] == b) effect = true; /* `++` / `--` */
      operand = false;
      q++;
    } else if (b == '/') {
      if (!operand) effect = true; /* A regular expression: its text cannot be skipped here */
      operand = false;
      q++;
    } else if (b == '=' || b == ',' || b == '*' || b == '%' || b == '|' || b == '&' || b == '^' ||
               b == '~' || b == '<' || b == '>') {
      operand = false;
      q++;
    } else {
      effect = true; /* Template, computed name, object or array literal, conditional, ... */
    }
  }
  if (effect) c->has_side_effect = true;
  else if (unknown) c->has_unknown_effect = true;
  c->pos = save;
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
static bool an_is_assignment_eq(const uint8_t *s, uint32_t p, uint32_t len) {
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

  if (flags & TMT_AN_FLAG_DYNAMIC) {
    /* Rewind to right after '(' so the main loop scans nested require()/import() inside the argument! */
    if (!is_type_pos) c->has_side_effect = true;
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
  if (!is_type_pos) c->has_side_effect = true;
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

static void an_parse_static_import(an_ctx_t *c, uint32_t stmt_start) {
  /* c->pos is right after `import` */
  an_skip_ws_and_comments(c);
  if (c->pos >= c->len) return;

  /* Dynamic import or import.meta at top level */
  if (c->src[c->pos] == '(') {
    bool is_type_pos = c->in_type_stmt || c->prev_tok == PREV_TYPE_CTX;
    if (c->brace_depth == 0 && !is_type_pos) {
      c->has_non_facade = true;
      c->has_side_effect = true;
    }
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
          c->has_cjs = true;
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
          c->prev_tok = PREV_STMT_START;
          return;
        }
      }
      /* TS namespace alias `import x = A.B;` — roll back reserved record */
      c->buf->count = rec_idx;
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

static uint8_t an_classify_ident(const uint8_t *s, uint32_t len);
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
    memset(extra + g->capacity, 0, (cap - g->capacity) * sizeof(*extra));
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
    c->has_non_facade = true;
    an_push_rec(c->buf, TMT_AN_REC_EXPORT, TMT_AN_FLAG_DEFAULT,
                stmt_start, c->pos, TMT_AN_NONE, TMT_AN_NONE, TMT_AN_NONE, TMT_AN_NONE,
                TMT_AN_DECL_EXPORT_ASSIGN);
    /* The assigned expression is evaluated when the module loads, like a default export. */
    an_end_init(c);
    c->in_default_expr = true;
    c->init_phase = AN_INIT_VALUE;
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
      an_scan_ident(c, &local_s, &local_e);
    } else if (an_match_kw(c, c->pos, "class", 5U)) {
      c->pos += 5U;
      an_skip_ws_and_comments(c);
      if (!an_match_kw(c, c->pos, "extends", 7U)) {
        an_scan_ident(c, &local_s, &local_e);
      }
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
    an_parse_static_import(c, stmt_start);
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
        if (!is_declare) c->has_non_facade = true;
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
      if (!is_declare) c->has_non_facade = true;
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
    c->pos += 5U;
    an_skip_ws_and_comments(c);
    uint32_t ns = 0, ne = 0;
    if (an_scan_ident(c, &ns, &ne)) {
      if (!is_declare) {
        c->has_non_facade = true;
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

  /* Consume to matching ')' */
  uint32_t pdepth = 1U;
  while (c->pos < c->len && pdepth > 0) {
    uint8_t b = c->src[c->pos];
    if (b == '(') { pdepth++; c->pos++; }
    else if (b == ')') { pdepth--; c->pos++; }
    else if (b == '\'' || b == '"') { an_scan_string(c, NULL, NULL); }
    else if (b == '/' && c->pos + 1U < c->len && c->src[c->pos + 1U] == '/') { an_skip_line_comment(c); }
    else if (b == '/' && c->pos + 1U < c->len && c->src[c->pos + 1U] == '*') { an_skip_block_comment(c); }
    else { if (b >= 0x80U) c->non_ascii = true; c->pos++; }
  }

  c->has_cjs = true;
  if (c->brace_depth == 0) {
    c->has_non_facade = true;
    c->has_side_effect = true;
  } else if (an_in_evaluated_init(c)) {
    c->has_side_effect = true;
  }
  an_push_rec(c->buf, TMT_AN_REC_REQUIRE, flags, start, c->pos, spec_s, spec_e, 0, 0, 0);
  c->prev_tok = PREV_EXPR_END;
}

/* The value assigned by a statement `module.exports = <expr>` / `exports.name = <expr>` is
 * evaluated when the module loads. It is scanned like the expression of `export default`. */
static void an_begin_cjs_export_value(an_ctx_t *c, bool starts_statement) {
  if (!starts_statement || (an_in_init(c) && !c->cjs_value_init)) return;
  an_end_init(c);
  c->in_default_expr = true;
  c->init_phase = AN_INIT_VALUE;
  c->cjs_value_init = true;
  c->cjs_value_start = c->pos;
}

static uint32_t an_skip_ws_and_comments_back(const uint8_t *src, uint32_t p);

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
      an_push_rec(c->buf, TMT_AN_REC_CJS_EXPORT, TMT_AN_FLAG_MODULE_EXPORTS,
                  start, c->pos, TMT_AN_NONE, TMT_AN_NONE, 0, 0, 0);
      an_begin_cjs_export_value(c, starts_export);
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
        an_push_rec(c->buf, TMT_AN_REC_CJS_EXPORT, TMT_AN_FLAG_EXPORTS_PROP,
                    start, c->pos, ps, pe, 0, 0, 0);
        an_begin_cjs_export_value(c, starts_export);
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
    an_begin_cjs_export_value(c, true);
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
          an_begin_cjs_export_value(c, true);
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
static uint8_t an_classify_ident(const uint8_t *s, uint32_t len) {
  switch (len) {
    case 2:
      if (memcmp(s, "if", 2) == 0) return PREV_CTRL_KW;
      if (memcmp(s, "in", 2) == 0 || memcmp(s, "of", 2) == 0 || memcmp(s, "do", 2) == 0) return PREV_KEYWORD_DIV;
      return PREV_EXPR_END;
    case 3:
      if (memcmp(s, "for", 3) == 0) return PREV_CTRL_KW;
      if (memcmp(s, "new", 3) == 0) return PREV_KEYWORD_DIV;
      if (memcmp(s, "var", 3) == 0 || memcmp(s, "let", 3) == 0) return PREV_DECL_KW;
      return PREV_EXPR_END;
    case 4:
      if (memcmp(s, "with", 4) == 0) return PREV_CTRL_KW;
      if (memcmp(s, "case", 4) == 0 || memcmp(s, "else", 4) == 0 || memcmp(s, "void", 4) == 0) return PREV_KEYWORD_DIV;
      return PREV_EXPR_END;
    case 5:
      if (memcmp(s, "while", 5) == 0) return PREV_CTRL_KW;
      if (memcmp(s, "throw", 5) == 0 || memcmp(s, "yield", 5) == 0 || memcmp(s, "await", 5) == 0) return PREV_KEYWORD_DIV;
      if (memcmp(s, "const", 5) == 0 || memcmp(s, "class", 5) == 0) return PREV_DECL_KW;
      return PREV_EXPR_END;
    case 6:
      if (memcmp(s, "return", 6) == 0 || memcmp(s, "typeof", 6) == 0 || memcmp(s, "delete", 6) == 0) return PREV_KEYWORD_DIV;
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
  an_off_ref_t stack_refs[256];
  an_off_ref_t *refs = stack_refs;
  bool heap_refs = false;
  if (max_refs > 256U) {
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
    ctx->prev_tok = PREV_DOT;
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
static uint32_t an_skip_ws_and_comments_back(const uint8_t *src, uint32_t p) {
  for (;;) {
    p = an_skip_ws_back(src, p);
    if (p >= 2U && src[p - 1U] == '/' && src[p - 2U] == '*') {
      p -= 2U;
      while (p >= 2U && !(src[p - 2U] == '/' && src[p - 1U] == '*')) p--;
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
static bool an_angle_closes_type(const uint8_t *src, uint32_t end) {
  uint32_t p = end;
  uint32_t angle = 0;
  uint32_t steps = 0;
  while (p > 0 && steps < 512U) {
    steps++;
    uint8_t b = src[p - 1U];
    if (b == '>') {
      angle++;
      p--;
    } else if (b == '<') {
      if (angle == 0) return false;
      angle--;
      p--;
      if (angle == 0) break;
    } else if (angle > 0 && (an_is_ws(b) || b == ',' || b == '.' || b == '[' || b == ']' || b == '|' || b == '&' ||
                             (b < 0x80U && (tmt_id_lut[b] & 2U) != 0))) {
      p--;
    } else {
      return false;
    }
  }
  if (angle != 0 || p == 0) return false;
  /* The generic type's name, a dotted chain */
  uint32_t name_end = p;
  while (p > 0 && src[p - 1U] < 0x80U && ((tmt_id_lut[src[p - 1U]] & 2U) != 0 || src[p - 1U] == '.')) p--;
  if (p == name_end) return false;
  uint32_t k = an_skip_ws_back(src, p);
  if (k > 0 && src[k - 1U] == ':') return true;
  static const char *const words[] = {"extends", "implements"};
  for (size_t i = 0; i < 2; i++) {
    uint32_t wl = (uint32_t)strlen(words[i]);
    if (k >= wl && memcmp(src + k - wl, words[i], wl) == 0 && !an_id_byte_before(src, k - wl)) return true;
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
 * Main single-pass module analyzer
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
  ctx.check_cjs = (opts & TMT_AN_OPT_CJS) != 0;
  ctx.non_ascii = (opts & TMT_AN_OPT_HAS_NON_ASCII) != 0;
  ctx.prev_tok = PREV_STMT_START;
  ctx.buf = &out->buf;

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
  bool consumed_token = true;
  while (ctx.pos < len && !ctx.buf->oom) {
    if (consumed_token) prev_end = ctx.pos;
    consumed_token = true;
    /* Fast SIMD body skip inside `{ ... }` blocks (no top-level static import/export possible).
     * Stay on the scalar path at direct class-body depth or inside the evaluated part of a top-level
     * initializer so `static { ... }`, static fields, computed keys `{ [register()]: true }`, calls in
     * object literals, and decorators are never skipped. A function or arrow body inside an initializer
     * is not evaluated, so it takes the fast path again. So does an expression statement: it is an
     * effect already, and only its extent matters. */
    if (ctx.brace_depth > 0 && ctx.brace_depth != ctx.class_body_depth &&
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

    /* What converts an operand to a primitive in an evaluated initializer: an arithmetic, bitwise, relational or
     * equality operator, `in`, and a template (its substitutions). Read here, before the branches that consume
     * some of them. A regular expression counts too, which errs on the safe side. */
    if (an_in_evaluated_init(&ctx)) {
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
          if ((an_in_init(&ctx) || ctx.in_type_stmt) && an_at_statement_depth(&ctx) &&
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
      bool starts_statement = (ctx.brace_depth == 0 && ctx.prev_tok == PREV_STMT_START);
      an_scan_string(&ctx, NULL, NULL);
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
          ctx.has_non_facade = true;
          ctx.has_side_effect = true;
          an_begin_expression_statement(&ctx);
        } else if (q < len && src[q] != ';') {
          /* Ended by a line break: the next token starts a statement (`"s"` + line break + `f()`). */
          ctx.prev_tok = PREV_STMT_START;
          continue;
        }
      }
      ctx.prev_tok = PREV_EXPR_END;
      continue;
    }

    /* Template literals */
    if (b == '`') {
      if (ctx.brace_depth == 0 && ctx.prev_tok == PREV_STMT_START) {
        ctx.has_non_facade = true;
        ctx.has_side_effect = true;
        an_begin_expression_statement(&ctx);
      } else if (an_in_evaluated_init(&ctx) && ctx.prev_tok == PREV_EXPR_END) {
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
      bool expr_body = ctx.pos == ctx.function_body ||
                       an_class_body_here(&ctx, &head, an_nesting(&ctx), ctx.prev_tok == PREV_EXPR_END);
      ctx.brace_depth++;
      /* A TSX type literal can contain a call signature starting with <T>.
       * Keep the annotation context through its members and nested literals. */
      if (ctx.is_tsx && !ctx.plain_js && !type_literal_depth &&
          (ctx.prev_tok == PREV_TYPE_CTX || ctx.in_type_stmt ||
           (an_in_init(&ctx) && ctx.init_phase == AN_INIT_TYPE))) {
        type_literal_depth = ctx.brace_depth;
      }
      if (ctx.brace_depth < 256U) {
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
        if (in_expr && !expr_body && an_in_evaluated_init(&ctx)) {
          /* An operator of the same initializer that is not inside this literal may reach it through other
           * expressions (`+(0, { valueOf })`, `+(null ?? { valueOf })`, a comment in between). */
          uint32_t at = ctx.brace_depth - 1U;
          if (ctx.init_object_depth == UINT32_MAX || at > ctx.init_object_depth) ctx.init_object_depth = at;
          if (ctx.init_coerce_depth <= ctx.init_object_depth) ctx.has_unknown_effect = true;
        }
        if (in_expr && an_in_evaluated_init(&ctx) && an_coercing_operator_before(src, ctx.pos)) {
          /* `+{ valueOf() { ... } }`, `${{ toString: f }}`: converting an object literal to a primitive calls
           * what it defines, however the key is spelled. */
          ctx.has_unknown_effect = true;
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
      if (ctx.brace_depth > 0U && ctx.brace_depth < 256U && an_in_evaluated_init(&ctx) &&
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
      if (ctx.brace_depth > 0) ctx.brace_depth--;
      if (ctx.in_class_decl && ctx.nested_class_in_extends > 0 &&
          ctx.brace_depth == ctx.class_decl_brace_depth) {
        ctx.nested_class_in_extends--;
      }
      if (ctx.class_body_depth > 0 && ctx.brace_depth < ctx.class_body_depth) {
        ctx.class_body_depth = 0;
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
      ctx.pos++;
      ctx.stmt_start_ident = false;
      if (ctx.brace_depth == 0) {
        ctx.in_type_stmt = false;
        ctx.type_wait_rhs = false;
        ctx.ternary_depth = 0;
        an_end_init(&ctx);
      }
      ctx.prev_tok = PREV_STMT_START;
      continue;
    }
    if (b == ',') {
      ctx.pos++;
      ctx.stmt_start_ident = false;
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
          ctx.prev_tok = PREV_EXPR_END;
          if (pattern_start < len && (src[pattern_start] == '{' || src[pattern_start] == '[')) {
            ctx.pos = pattern_start;
            ctx.prev_tok = PREV_OTHER;
          }
          continue;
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
        /* Top-level `: import(...)` in variable/parameter type annotations is a TS type position. */
        ctx.prev_tok = (ctx.brace_depth == 0) ? PREV_TYPE_CTX : PREV_OTHER;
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
      if (b == '=' && an_in_init(&ctx) && an_is_assignment_eq(src, ctx.pos, len)) {
        if (ctx.init_phase != AN_INIT_VALUE) {
          /* The `=` after a declarator's binding or type starts its value. Deeper ones are the
           * defaults of a binding pattern, except inside a default, where `=` assigns:
           * `{ a = (b = 1) }`, `[a = b = 1]`. */
          if (an_at_statement_depth(&ctx)) {
            if (!(ctx.init_phase == AN_INIT_TYPE && ctx.type_angle_open > 0)) {
              /* A binding pattern reads the properties of the value, or iterates it: a getter, a proxy or an
               * iterator of the value runs, as with a member access. */
              if ((ctx.in_export_var || ctx.in_top_var) && ctx.decl_destructures) {
                /* Even a literal value reads through its prototype chain (`{ __proto__: p }`, a name it does not
                 * define, the iterator of an array), where other code may have put a getter. */
                ctx.has_unknown_effect = true;
              }
              ctx.decl_destructures = false;
              ctx.init_phase = AN_INIT_VALUE;
              ctx.type_angle_open = 0;
            }
          } else if (an_in_pattern_default(&ctx)) {
            if (an_in_evaluated_init(&ctx)) ctx.has_side_effect = true;
          } else if (an_in_evaluated_init(&ctx)) {
            ctx.pattern_default_nesting = an_nesting(&ctx);
          }
        } else if (an_in_evaluated_init(&ctx)) {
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
      } else if (an_in_evaluated_init(&ctx)) {
        ctx.has_unknown_effect = true;
      }
      ctx.pos++;
      ctx.prev_tok = PREV_DOT;
      continue;
    }
    if (b == '@') {
      ctx.stmt_start_ident = false;
      if (ctx.brace_depth == 0 || (ctx.class_body_depth > 0 && ctx.brace_depth == ctx.class_body_depth)) {
        ctx.has_side_effect = true;
      }
      ctx.pos++;
      ctx.prev_tok = PREV_OTHER;
      continue;
    }
    if (b == '(') {
      ctx.stmt_start_ident = false;
      if (ctx.brace_depth == 0 && ctx.prev_tok == PREV_STMT_START) {
        ctx.has_non_facade = true;
        ctx.has_side_effect = true;
        an_begin_expression_statement(&ctx);
      } else if (ctx.in_class_decl) {
        if (ctx.prev_tok == PREV_EXPR_END) ctx.has_side_effect = true; /* Call in a class extends clause */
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
          if (an_conversion_hook_before(src, ctx.pos)) ctx.has_unknown_effect = true; /* `+{ valueOf() { ... } }` */
          ctx.pending_arrow_block = false;
          ctx.pending_deferred_body = true;
          ctx.params_brace_depth = ctx.brace_depth;
          ctx.pending_deferred_paren_depth = ctx.paren_depth;
        } else if (after_operand) {
          ctx.has_side_effect = true; /* Function call */
        }
      }
      uint8_t kind = ctx.pos == head.open ? head.kind :
                     ctx.prev_tok == PREV_CTRL_KW ? AN_CONTROL_HEAD : AN_GROUP;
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
      } else if (an_in_evaluated_init(&ctx)) {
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
      } else if (ctx.class_body_depth > 0 && ctx.brace_depth == ctx.class_body_depth) {
        ctx.has_unknown_effect = true;
      }
      ctx.bracket_depth++;
      ctx.pos++;
      ctx.prev_tok = PREV_OTHER;
      continue;
    }
    if (b == ']') {
      ctx.stmt_start_ident = false;
      if (ctx.bracket_depth > 0) ctx.bracket_depth--;
      if (ctx.deferred_arrow_expr && ctx.bracket_depth < ctx.deferred_arrow_bracket_depth) {
        ctx.deferred_arrow_expr = false;
      }
      ctx.pos++;
      ctx.prev_tok = PREV_EXPR_END;
      continue;
    }
    if (b == '?' && ctx.pos + 1U < len && src[ctx.pos + 1U] == '.' &&
        !(ctx.pos + 2U < len && src[ctx.pos + 2U] >= '0' && src[ctx.pos + 2U] <= '9')) {
      ctx.stmt_start_ident = false;
      if (an_in_evaluated_init(&ctx)) {
        ctx.has_unknown_effect = true;
      }
      ctx.pos += 2U;
      ctx.prev_tok = PREV_DOT;
      continue;
    }

    /* Keywords & identifiers */
    if (an_at_id_start(src, ctx.pos, len)) {
      uint32_t id_start = ctx.pos;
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
                an_end_init(&ctx);
                ctx.in_type_stmt = false;
              }
            }
            an_parse_static_import(&ctx, id_start);
            ctx.type_wait_rhs = false;
          } else {
            an_skip_ws_and_comments(&ctx);
            if (ctx.pos < len && src[ctx.pos] == '(') {
              an_parse_dynamic_import(&ctx, id_start, ctx.in_type_stmt || ctx.prev_tok == PREV_TYPE_CTX);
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
          an_end_init(&ctx);
          ctx.in_type_stmt = false;
          ctx.type_wait_rhs = false;
          ctx.pos = after;
          an_parse_static_export(&ctx, id_start);
          continue;
        }

        if (ctx.in_class_decl && b == 'e' && an_match_kw(&ctx, id_start, "extends", 7U)) {
          ctx.has_unknown_effect = true;
          ctx.pos = id_start + 7U;
          ctx.prev_tok = PREV_OTHER;
          continue;
        }
        if (ctx.class_body_depth > 0 && ctx.brace_depth == ctx.class_body_depth &&
            b == 's' && an_match_kw(&ctx, id_start, "static", 6U)) {
          ctx.pos = id_start + 6U;
          uint32_t save_p = ctx.pos;
          an_skip_ws_and_comments(&ctx);
          if (ctx.pos < len && src[ctx.pos] == '{') {
            ctx.has_side_effect = true;
          } else {
            ctx.has_unknown_effect = true;
          }
          ctx.pos = save_p;
          ctx.prev_tok = PREV_OTHER;
          continue;
        }

        if (ctx.check_cjs) {
          if (b == 'r' && an_match_kw(&ctx, id_start, "require", 7U)) {
            ctx.pos = id_start + 7U;
            an_parse_require_call(&ctx, id_start);
            continue;
          }
          if (b == 'm' && an_match_kw(&ctx, id_start, "module", 6U)) {
            ctx.pos = id_start + 6U;
            an_try_parse_cjs_export(&ctx, id_start, true);
            continue;
          }
          if (b == 'e' && an_match_kw(&ctx, id_start, "exports", 7U)) {
            ctx.pos = id_start + 7U;
            an_try_parse_cjs_export(&ctx, id_start, false);
            continue;
          }
        }
      }

      /* Ordinary identifier */
      uint32_t id_s = 0, id_e = 0;
      an_scan_ident(&ctx, &id_s, &id_e);
      uint32_t id_len = id_e - id_s;
      ctx.type_wait_rhs = false;
      /* TypeScript `expr as T` / `expr satisfies T`: the operator follows a complete operand on the
       * same line (a line break before it would have ended the statement). A type follows. */
      bool ts_type_operator = false;
      /* A name after `.` or `?.` is a property name whatever its spelling: it ends an operand and
       * starts nothing. */
      bool after_dot = (ctx.prev_tok == PREV_DOT);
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
        ctx.has_unknown_effect = true;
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
          if (an_conversion_hook_before(src, id_s + id_len)) ctx.has_unknown_effect = true; /* `{ valueOf: f }` */
        } else if (id_len == 3U && memcmp(src + id_s, "new", 3U) == 0) {
          ctx.has_side_effect = true;
        } else if (id_len == 6U && memcmp(src + id_s, "delete", 6U) == 0) {
          ctx.has_side_effect = true;
        } else if (id_len == 5U && memcmp(src + id_s, "await", 5U) == 0) {
          ctx.has_unknown_effect = true; /* Reads `then` of the operand */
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
          continue;
        }
        if (is_type_decl) {
          ctx.in_type_stmt = true;
        } else if (is_const_enum) {
          ctx.has_non_facade = true; /* The `enum` keyword that follows is not at a statement start. */
        } else {
          ctx.has_non_facade = true;
          if (id_len == 5U && memcmp(src + id_s, "class", 5U) == 0) {
            ctx.in_class_decl = true;
            ctx.class_decl_brace_depth = ctx.brace_depth;
            ctx.class_decl_paren_depth = ctx.paren_depth;
            ctx.class_decl_bracket_depth = ctx.bracket_depth;
            ctx.nested_class_in_extends = 0;
          }
          bool is_var_decl =
            (id_len == 5U && memcmp(src + id_s, "const", 5U) == 0) ||
            (id_len == 3U && memcmp(src + id_s, "let", 3U) == 0) ||
            (id_len == 3U && memcmp(src + id_s, "var", 3U) == 0);
          if (is_var_decl) {
            an_end_init(&ctx);
            ctx.in_top_var = true;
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
      } else if (ts_type_operator) {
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
      if (ctx.brace_depth == 0 && ctx.prev_tok == PREV_STMT_START) {
        ctx.has_non_facade = true; /* `1..toString(f());`: an expression statement */
        ctx.has_side_effect = true;
        an_begin_expression_statement(&ctx);
      }
      ctx.pos++;
      /* Stop at Unicode white space: U+2028/U+2029 after a number end the line. */
      while (ctx.pos < len && (an_is_id_cont_at(src, ctx.pos, len) || src[ctx.pos] == '.')) {
        if (src[ctx.pos] >= 0x80U) ctx.non_ascii = true;
        ctx.pos++;
      }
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
          ctx.has_unknown_effect = true;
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
        if (member && an_in_evaluated_init(&ctx)) ctx.has_unknown_effect = true;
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
      if (an_in_evaluated_init(&ctx)) ctx.has_side_effect = true; /* `++` / `--` write to their operand */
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
    for (uint32_t i = 0; i < nthreads - 1U; i++) {
      if (pthread_create(&threads[spawned], NULL, an_batch_worker, &work) == 0) {
        spawned++;
      }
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
