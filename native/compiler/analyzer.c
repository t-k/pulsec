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
  if ((size_t)new_cap > SIZE_MAX / (TMT_AN_RECORD_WORDS * sizeof(uint32_t))) {
    b->oom = true;
    return false;
  }
  size_t bytes = (size_t)new_cap * TMT_AN_RECORD_WORDS * sizeof(uint32_t);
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

static inline bool an_is_id_start(uint8_t c) {
  return (tmt_id_lut[c] & 1U) != 0 || c >= 0x80U;
}

static inline bool an_is_id_cont(uint8_t c) {
  return (tmt_id_lut[c] & 2U) != 0 || c >= 0x80U;
}

/*
 * Fast 16-byte SIMD body scanner: stops at any of:
 *   '{', '}', '\'', '"', '`', '/', 'i', 'r', 'm', 'e', or any byte >= 0x80.
 * When `check_cjs == false`, stops at '{', '}', '\'', '"', '`', '/', 'i', or >= 0x80.
 * Returns number of skippable bytes in [0..16].
 */
#if !defined(TMT_SCALAR_SCANS) && defined(__aarch64__)
static const uint8_t an_body_lo_cjs[16] = {
  /* 0: '`' (0x60) */ 1U << 6,
  /* 1: */            0,
  /* 2: '"' (0x22), 'r' (0x72) */ (1U << 2) | (1U << 7),
  /* 3: */            0,
  /* 4: */            0,
  /* 5: 'e' (0x65) */ 1U << 6,
  /* 6: */            0,
  /* 7: '\'' (0x27) */ 1U << 2,
  /* 8: */            0,
  /* 9: 'i' (0x69) */ 1U << 6,
  /* 10: */           0,
  /* 11: '{' (0x7B) */ 1U << 7,
  /* 12: */           0,
  /* 13: 'm' (0x6D), '}' (0x7D) */ (1U << 6) | (1U << 7),
  /* 14: */           0,
  /* 15: '/' (0x2F) */ 1U << 2,
};

static const uint8_t an_body_lo_esm[16] = {
  /* 0: '`' (0x60) */ 1U << 6,
  /* 1: */            0,
  /* 2: '"' (0x22) */ 1U << 2,
  /* 3: */            0,
  /* 4: */            0,
  /* 5: */            0,
  /* 6: */            0,
  /* 7: '\'' (0x27) */ 1U << 2,
  /* 8: */            0,
  /* 9: 'i' (0x69) */ 1U << 6,
  /* 10: */           0,
  /* 11: '{' (0x7B) */ 1U << 7,
  /* 12: */           0,
  /* 13: '}' (0x7D) */ 1U << 7,
  /* 14: */           0,
  /* 15: '/' (0x2F) */ 1U << 2,
};

static const uint8_t an_body_lo_cjs_tsx[16] = {
  /* 0: '`' (0x60) */ 1U << 6,
  /* 1: */            0,
  /* 2: '"' (0x22), 'r' (0x72) */ (1U << 2) | (1U << 7),
  /* 3: */            0,
  /* 4: */            0,
  /* 5: 'e' (0x65) */ 1U << 6,
  /* 6: */            0,
  /* 7: '\'' (0x27) */ 1U << 2,
  /* 8: */            0,
  /* 9: 'i' (0x69) */ 1U << 6,
  /* 10: */           0,
  /* 11: '{' (0x7B) */ 1U << 7,
  /* 12: '<' (0x3C) */ 1U << 3,
  /* 13: 'm' (0x6D), '}' (0x7D) */ (1U << 6) | (1U << 7),
  /* 14: */           0,
  /* 15: '/' (0x2F) */ 1U << 2,
};

static const uint8_t an_body_lo_esm_tsx[16] = {
  /* 0: '`' (0x60) */ 1U << 6,
  /* 1: */            0,
  /* 2: '"' (0x22) */ 1U << 2,
  /* 3: */            0,
  /* 4: */            0,
  /* 5: */            0,
  /* 6: */            0,
  /* 7: '\'' (0x27) */ 1U << 2,
  /* 8: */            0,
  /* 9: 'i' (0x69) */ 1U << 6,
  /* 10: */           0,
  /* 11: '{' (0x7B) */ 1U << 7,
  /* 12: '<' (0x3C) */ 1U << 3,
  /* 13: '}' (0x7D) */ 1U << 7,
  /* 14: */           0,
  /* 15: '/' (0x2F) */ 1U << 2,
};

static const uint8_t an_hi_bits[16] = {
  1U << 0, 1U << 1, 1U << 2, 1U << 3,
  1U << 4, 1U << 5, 1U << 6, 1U << 7,
  0xFFU,   0xFFU,   0xFFU,   0xFFU,
  0xFFU,   0xFFU,   0xFFU,   0xFFU,
};

static inline unsigned an_simd_body_run(const uint8_t *p, bool check_cjs, bool is_tsx) {
  const uint8x16_t v = vld1q_u8(p);
  const uint8_t *tbl = check_cjs
    ? (is_tsx ? an_body_lo_cjs_tsx : an_body_lo_cjs)
    : (is_tsx ? an_body_lo_esm_tsx : an_body_lo_esm);
  const uint8x16_t lo_tbl = vld1q_u8(tbl);
  const uint8x16_t hi_tbl = vld1q_u8(an_hi_bits);
  const uint8x16_t lo = vqtbl1q_u8(lo_tbl, vandq_u8(v, vdupq_n_u8(0x0FU)));
  const uint8x16_t hi = vqtbl1q_u8(hi_tbl, vshrq_n_u8(v, 4));
  const uint8x16_t matched = vtstq_u8(lo, hi);
  const uint8x16_t non_ascii = vcgeq_u8(v, vdupq_n_u8(0x80U));
  const uint8x16_t hits = vorrq_u8(matched, non_ascii);
  const uint64_t mask = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(hits), 4)), 0);
  return mask ? (unsigned)(__builtin_ctzll(mask) >> 2) : 16U;
}
#elif !defined(TMT_SCALAR_SCANS) && defined(__x86_64__) && defined(__SSE2__)
static inline unsigned an_simd_body_run(const uint8_t *p, bool check_cjs, bool is_tsx) {
  const __m128i v = _mm_loadu_si128((const __m128i *)p);
  __m128i hits = _mm_cmpeq_epi8(v, _mm_set1_epi8('{'));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v, _mm_set1_epi8('}')));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v, _mm_set1_epi8('\'')));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v, _mm_set1_epi8('"')));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v, _mm_set1_epi8('`')));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v, _mm_set1_epi8('/')));
  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v, _mm_set1_epi8('i')));
  if (is_tsx) {
    hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v, _mm_set1_epi8('<')));
  }
  if (check_cjs) {
    hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v, _mm_set1_epi8('r')));
    hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v, _mm_set1_epi8('m')));
    hits = _mm_or_si128(hits, _mm_cmpeq_epi8(v, _mm_set1_epi8('e')));
  }
  /* Also catch non-ASCII bytes (sign bit set). */
  int mask = _mm_movemask_epi8(hits) | _mm_movemask_epi8(v);
  return mask ? (unsigned)__builtin_ctz((unsigned)mask) : 16U;
}
#else
static inline unsigned an_simd_body_run(const uint8_t *p, bool check_cjs, bool is_tsx) {
  for (unsigned i = 0; i < 16U; i++) {
    uint8_t c = p[i];
    if (c >= 0x80U || c == '{' || c == '}' || c == '\'' || c == '"' || c == '`' || c == '/' || c == 'i') {
      return i;
    }
    if (is_tsx && c == '<') return i;
    if (check_cjs && (c == 'r' || c == 'm' || c == 'e')) {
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
  PREV_OTHER = 5,
};

#define AN_MAX_TMPL_DEPTH 64U

typedef struct {
  const uint8_t *src;
  uint32_t len;
  uint32_t pos;
  uint32_t opts;
  bool is_tsx;
  bool check_cjs;
  bool non_ascii;
  bool has_esm;
  bool has_cjs;
  bool has_non_facade;
  bool has_side_effect;
  bool has_import_meta;
  bool meta_url;
  bool meta_resolve;
  bool meta_dirname;
  bool meta_filename;
  bool has_top_import;
  uint32_t brace_depth;
  uint32_t tmpl_brace_stack[AN_MAX_TMPL_DEPTH];
  uint32_t tmpl_depth;
  uint8_t prev_tok;
  tmt_an_buf_t *buf;
} an_ctx_t;

static inline bool an_match_kw(const an_ctx_t *c, uint32_t pos, const char *kw, uint32_t kw_len) {
  if (pos > c->len || kw_len > c->len - pos) return false;
  if (memcmp(c->src + pos, kw, kw_len) != 0) return false;
  if (pos + kw_len < c->len && an_is_id_cont(c->src[pos + kw_len])) return false;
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
      /* UTF-8 NBSP (C2 A0), BOM (EF BB BF), LS/PS (E2 80 A8/A9) */
      if (b == 0xC2U && c->pos + 1U < c->len && c->src[c->pos + 1U] == 0xA0U) {
        c->non_ascii = true;
        c->pos += 2U;
        continue;
      }
      if (b == 0xEFU && c->pos + 2U < c->len && c->src[c->pos + 1U] == 0xBBU && c->src[c->pos + 2U] == 0xBFU) {
        c->non_ascii = true;
        c->pos += 3U;
        continue;
      }
      if (b == 0xE2U && c->pos + 2U < c->len && c->src[c->pos + 1U] == 0x80U &&
          (c->src[c->pos + 2U] == 0xA8U || c->src[c->pos + 2U] == 0xA9U)) {
        c->non_ascii = true;
        c->pos += 3U;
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
        c->pos += 2U;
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
      c->pos += 2U;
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
    if (b == '/' && !in_class) {
      /* Skip regex flags */
      while (c->pos < c->len && an_is_id_cont(c->src[c->pos])) {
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

static bool an_scan_ident(an_ctx_t *c, uint32_t *out_s, uint32_t *out_e) {
  if (c->pos >= c->len || !an_is_id_start(c->src[c->pos])) return false;
  uint32_t start = c->pos;
  if (c->src[c->pos] >= 0x80U) c->non_ascii = true;
  c->pos++;
  while (c->pos < c->len && an_is_id_cont(c->src[c->pos])) {
    if (c->src[c->pos] >= 0x80U) c->non_ascii = true;
    c->pos++;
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

static void an_parse_dynamic_import(an_ctx_t *c, uint32_t start) {
  /* c->pos is right at '(' */
  c->pos++;
  an_skip_ws_and_comments(c);
  uint32_t spec_s = TMT_AN_NONE, spec_e = TMT_AN_NONE;
  uint32_t flags = 0;

  if (c->pos < c->len && (c->src[c->pos] == '\'' || c->src[c->pos] == '"')) {
    uint32_t s = 0, e = 0;
    if (an_scan_string(c, &s, &e)) {
      an_skip_ws_and_comments(c);
      if (c->pos < c->len && (c->src[c->pos] == ')' || c->src[c->pos] == ',')) {
        spec_s = s;
        spec_e = e;
      } else {
        /* Expression like import('a' + b) */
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
      /* Consume the rest of this template literal (`${...}...`) before scanning to ')'. */
      uint32_t bd = 1U;
      while (c->pos < c->len && bd > 0) {
        uint8_t nb = c->src[c->pos];
        if (nb == '{') { bd++; c->pos++; }
        else if (nb == '}') {
          bd--; c->pos++;
          if (bd == 0 && an_scan_template_chunk(c, NULL)) bd = 1U;
        } else if (nb == '\'' || nb == '"') { an_scan_string(c, NULL, NULL); }
        else if (nb == '/' && c->pos + 1U < c->len && c->src[c->pos + 1U] == '/') { an_skip_line_comment(c); }
        else if (nb == '/' && c->pos + 1U < c->len && c->src[c->pos + 1U] == '*') { an_skip_block_comment(c); }
        else { if (nb >= 0x80U) c->non_ascii = true; c->pos++; }
      }
      c->tmpl_depth = saved_tmpl;
      c->brace_depth = saved_brace;
    }
  } else {
    flags |= TMT_AN_FLAG_DYNAMIC;
  }

  /* Advance to matching ')' */
  uint32_t pdepth = 1U;
  while (c->pos < c->len && pdepth > 0) {
    uint8_t b = c->src[c->pos];
    if (b == '(') { pdepth++; c->pos++; }
    else if (b == ')') { pdepth--; c->pos++; }
    else if (b == '\'' || b == '"') { an_scan_string(c, NULL, NULL); }
    else if (b == '`') {
      c->pos++;
      uint32_t saved_tmpl = c->tmpl_depth;
      uint32_t saved_brace = c->brace_depth;
      if (an_scan_template_chunk(c, NULL)) {
        uint32_t bd = 1U;
        while (c->pos < c->len && bd > 0) {
          uint8_t nb = c->src[c->pos];
          if (nb == '{') { bd++; c->pos++; }
          else if (nb == '}') {
            bd--; c->pos++;
            if (bd == 0 && an_scan_template_chunk(c, NULL)) bd = 1U;
          } else if (nb == '\'' || nb == '"') { an_scan_string(c, NULL, NULL); }
          else { if (nb >= 0x80U) c->non_ascii = true; c->pos++; }
        }
      }
      c->tmpl_depth = saved_tmpl;
      c->brace_depth = saved_brace;
    } else if (b == '/' && c->pos + 1U < c->len && c->src[c->pos + 1U] == '/') {
      an_skip_line_comment(c);
    } else if (b == '/' && c->pos + 1U < c->len && c->src[c->pos + 1U] == '*') {
      an_skip_block_comment(c);
    } else {
      if (b >= 0x80U) c->non_ascii = true;
      c->pos++;
    }
  }

  an_push_rec(c->buf, TMT_AN_REC_DYNAMIC_IMPORT, flags, start, c->pos, spec_s, spec_e, 0, 0, 0);
  c->prev_tok = PREV_EXPR_END;
}

static void an_parse_static_import(an_ctx_t *c, uint32_t stmt_start) {
  /* c->pos is right after `import` */
  an_skip_ws_and_comments(c);
  if (c->pos >= c->len) return;

  /* Dynamic import or import.meta at top level */
  if (c->src[c->pos] == '(') {
    if (c->brace_depth == 0) {
      c->has_non_facade = true;
      c->has_side_effect = true;
    }
    an_parse_dynamic_import(c, stmt_start);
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
    if (c->pos < c->len && an_is_id_start(c->src[c->pos]) && !an_match_kw(c, c->pos, "from", 4U)) {
      imp_flags |= TMT_AN_FLAG_SOURCE;
    } else {
      c->pos = save;
    }
  }

  /* Default binding or TS `import x = require('...')` / `import x = A.B` */
  if (c->pos < c->len && an_is_id_start(c->src[c->pos])) {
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
 * ------------------------------------------------------------------------- */

static void an_skip_type_or_init(an_ctx_t *c, uint8_t stop1, uint8_t stop2) {
  uint32_t paren = 0, brace = 0, bracket = 0, angle = 0;
  while (c->pos < c->len) {
    uint8_t b = c->src[c->pos];
    if (paren == 0 && brace == 0 && bracket == 0 && angle == 0) {
      if (b == stop1 || b == stop2 || b == ';') return;
    }
    if (b == '(') { paren++; c->pos++; }
    else if (b == ')') { if (paren) paren--; else if (stop1 == ')' || stop2 == ')') return; c->pos++; }
    else if (b == '{') { brace++; c->pos++; }
    else if (b == '}') { if (brace) brace--; else if (stop1 == '}' || stop2 == '}') return; c->pos++; }
    else if (b == '[') { bracket++; c->pos++; }
    else if (b == ']') { if (bracket) bracket--; else if (stop1 == ']' || stop2 == ']') return; c->pos++; }
    else if (b == '<' && c->pos + 1U < c->len && c->src[c->pos + 1U] != '=') { angle++; c->pos++; }
    else if (b == '>' && angle > 0) { angle--; c->pos++; }
    else if (b == '\'' || b == '"') { an_scan_string(c, NULL, NULL); }
    else if (b == '`') {
      c->pos++;
      uint32_t st = c->tmpl_depth, sb = c->brace_depth;
      if (an_scan_template_chunk(c, NULL)) {
        uint32_t bd = 1U;
        while (c->pos < c->len && bd > 0) {
          uint8_t nb = c->src[c->pos];
          if (nb == '{') { bd++; c->pos++; }
          else if (nb == '}') { bd--; c->pos++; if (bd == 0 && an_scan_template_chunk(c, NULL)) bd = 1U; }
          else if (nb == '\'' || nb == '"') { an_scan_string(c, NULL, NULL); }
          else { if (nb >= 0x80U) c->non_ascii = true; c->pos++; }
        }
      }
      c->tmpl_depth = st; c->brace_depth = sb;
    } else if (b == '/' && c->pos + 1U < c->len && c->src[c->pos + 1U] == '/') {
      an_skip_line_comment(c);
    } else if (b == '/' && c->pos + 1U < c->len && c->src[c->pos + 1U] == '*') {
      an_skip_block_comment(c);
    } else {
      if (b >= 0x80U) c->non_ascii = true;
      c->pos++;
    }
  }
}

static void an_parse_binding_pattern(an_ctx_t *c, uint32_t stmt_start, uint32_t decl_kind,
                                     uint32_t flags, uint32_t depth) {
  if (depth > 16U) return;
  an_skip_ws_and_comments(c);
  if (c->pos >= c->len) return;

  uint8_t b = c->src[c->pos];
  if (b == '{') {
    c->pos++;
    while (c->pos < c->len) {
      an_skip_ws_and_comments(c);
      if (c->pos >= c->len) break;
      if (c->src[c->pos] == '}') { c->pos++; break; }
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
        an_skip_balanced(c, '[', ']');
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
        an_skip_type_or_init(c, ',', '}');
      }
      if (c->pos < c->len && c->src[c->pos] == ',') c->pos++;
    }
  } else if (b == '[') {
    c->pos++;
    while (c->pos < c->len) {
      an_skip_ws_and_comments(c);
      if (c->pos >= c->len) break;
      if (c->src[c->pos] == ']') { c->pos++; break; }
      if (c->src[c->pos] == ',') { c->pos++; continue; }
      if (c->pos + 2U < c->len && c->src[c->pos] == '.' && c->src[c->pos + 1U] == '.' && c->src[c->pos + 2U] == '.') {
        c->pos += 3U;
      }
      an_parse_binding_pattern(c, stmt_start, decl_kind, flags, depth + 1U);
      an_skip_ws_and_comments(c);
      if (c->pos < c->len && c->src[c->pos] == '=') {
        c->pos++;
        an_skip_type_or_init(c, ',', ']');
      }
      if (c->pos < c->len && c->src[c->pos] == ',') c->pos++;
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
    } else if (c->pos < c->len && an_is_id_start(c->src[c->pos])) {
      /* `export type Foo = ...` */
      uint32_t name_s = 0, name_e = 0;
      an_scan_ident(c, &name_s, &name_e);
      an_push_rec(c->buf, TMT_AN_REC_EXPORT, TMT_AN_FLAG_TYPE_ONLY,
                  stmt_start, name_e, name_s, name_e, name_s, name_e, TMT_AN_DECL_TYPE);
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
      an_push_rec(c->buf, TMT_AN_REC_REEXPORT_BINDING, b_flags,
                  b_start, c->pos, loc_s, loc_e, exp_s, exp_e, 0);
      bindings++;
      an_skip_ws_and_comments(c);
      if (c->pos < c->len && c->src[c->pos] == ',') c->pos++;
    }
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
      an_scan_ident(c, &local_s, &local_e);
    } else {
      c->pos = save;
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
        if (!is_declare) c->has_non_facade = true;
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
      if (!is_declare) c->has_non_facade = true;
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
        if (!is_declare) c->has_non_facade = true;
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
      if (!is_declare) c->has_non_facade = true;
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
      if (!is_declare) c->has_non_facade = true;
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
    /* Parse first binding pattern. If simple `export const a = expr;`, let main loop scan
     * the initializer so dynamic `import()` / `require()` inside it are still discovered! */
    an_skip_ws_and_comments(c);
    an_parse_binding_pattern(c, stmt_start, var_kind, exp_flags, 0);
    /* Check if there are comma-separated sibling declarators on the same statement without losing
     * dynamic imports inside initializers? If we leave `=` for the main loop, single declarators
     * (99% of exports) get full initializer scanning. For multi-declarators like
     * `export const a = 1, b = 2;`, scan simple comma-separated declarators when no `{` body. */
    c->prev_tok = PREV_EXPR_END;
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
      c->prev_tok = PREV_EXPR_END;
      return;
    }
  }

  if (c->pos >= c->len || c->src[c->pos] != '(') {
    c->pos = save;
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
  if (c->brace_depth == 0) c->has_non_facade = true;
  an_push_rec(c->buf, TMT_AN_REC_REQUIRE, flags, start, c->pos, spec_s, spec_e, 0, 0, 0);
  c->prev_tok = PREV_EXPR_END;
}

static void an_try_parse_cjs_export(an_ctx_t *c, uint32_t start, bool is_module) {
  uint32_t save = c->pos;
  an_skip_ws_and_comments(c);

  if (is_module) {
    /* Expect `.exports` */
    if (c->pos >= c->len || c->src[c->pos] != '.') {
      c->pos = save;
      c->prev_tok = PREV_EXPR_END;
      return;
    }
    c->pos++;
    an_skip_ws_and_comments(c);
    if (!an_match_kw(c, c->pos, "exports", 7U)) {
      c->pos = save;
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
      c->prev_tok = PREV_OTHER;
      return;
    }
    /* Fall through to check `module.exports.foo = ...` */
  }

  /* `exports.foo = ...` or `module.exports.foo = ...` */
  if (c->pos < c->len && c->src[c->pos] == '.') {
    c->pos++;
    an_skip_ws_and_comments(c);
    uint32_t ps = 0, pe = 0;
    if (an_scan_ident(c, &ps, &pe)) {
      uint32_t after_prop = c->pos;
      an_skip_ws_and_comments(c);
      if (c->pos < c->len && c->src[c->pos] == '=' &&
          (c->pos + 1U >= c->len || c->src[c->pos + 1U] != '=')) {
        c->pos++;
        c->has_cjs = true;
        if (c->brace_depth == 0) c->has_non_facade = true;
        an_push_rec(c->buf, TMT_AN_REC_CJS_EXPORT, TMT_AN_FLAG_EXPORTS_PROP,
                    start, c->pos, ps, pe, 0, 0, 0);
        c->prev_tok = PREV_OTHER;
        return;
      }
      c->pos = after_prop;
      c->prev_tok = PREV_EXPR_END;
      return;
    }
  }

  c->pos = save;
  c->prev_tok = PREV_EXPR_END;
}

/* Classify an identifier for regex-vs-division and declaration context. */
static uint8_t an_classify_ident(const uint8_t *s, uint32_t len) {
  switch (len) {
    case 2:
      if (memcmp(s, "in", 2) == 0 || memcmp(s, "of", 2) == 0 || memcmp(s, "do", 2) == 0) return PREV_KEYWORD_DIV;
      return PREV_EXPR_END;
    case 3:
      if (memcmp(s, "new", 3) == 0) return PREV_KEYWORD_DIV;
      if (memcmp(s, "var", 3) == 0 || memcmp(s, "let", 3) == 0) return PREV_DECL_KW;
      return PREV_EXPR_END;
    case 4:
      if (memcmp(s, "case", 4) == 0 || memcmp(s, "else", 4) == 0 || memcmp(s, "void", 4) == 0) return PREV_KEYWORD_DIV;
      return PREV_EXPR_END;
    case 5:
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

static void an_convert_offsets_to_utf16(const uint8_t *src, uint32_t len, tmt_an_buf_t *buf) {
  if (buf->count == 0) return;
  /* Up to 6 offset fields per record (words 1..6). */
  size_t max_refs = (size_t)buf->count * 6U;
  an_off_ref_t stack_refs[256];
  an_off_ref_t *refs = stack_refs;
  bool heap_refs = false;
  if (max_refs > 256U) {
    refs = (an_off_ref_t *)malloc(max_refs * sizeof(an_off_ref_t));
    if (!refs) return;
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

  while (ctx.pos < len) {
    /* Fast SIMD body skip inside `{ ... }` blocks (no top-level static import/export possible). */
    if (ctx.brace_depth > 0) {
      while (ctx.pos + 16U <= len) {
        unsigned n = an_simd_body_run(src + ctx.pos, ctx.check_cjs, ctx.is_tsx);
        if (n == 16U) {
          /* Determine if last skipped byte was a dot or identifier to preserve regex/dot context. */
          uint8_t last = src[ctx.pos + 15U];
          if (last == '.') ctx.prev_tok = PREV_DOT;
          else if (an_is_id_cont(last) || last == ')' || last == ']') ctx.prev_tok = PREV_EXPR_END;
          else if (!an_is_ws(last)) ctx.prev_tok = PREV_OTHER;
          ctx.pos += 16U;
          continue;
        }
        if (n > 0) {
          uint8_t last = src[ctx.pos + n - 1U];
          if (last == '.') ctx.prev_tok = PREV_DOT;
          else if (an_is_id_cont(last) || last == ')' || last == ']') ctx.prev_tok = PREV_EXPR_END;
          else if (!an_is_ws(last)) ctx.prev_tok = PREV_OTHER;
          ctx.pos += n;
        }
        break;
      }
      if (ctx.pos >= len) break;
    }

    uint8_t b = src[ctx.pos];

    /* Whitespace */
    if (an_is_ws(b)) {
      ctx.pos++;
      continue;
    }

    /* Comments or regex/division */
    if (b == '/') {
      if (ctx.pos + 1U < len) {
        uint8_t n = src[ctx.pos + 1U];
        if (n == '/') {
          an_skip_line_comment(&ctx);
          continue;
        }
        if (n == '*') {
          an_skip_block_comment(&ctx);
          continue;
        }
      }
      if (ctx.prev_tok != PREV_EXPR_END) {
        an_skip_regex(&ctx);
        ctx.prev_tok = PREV_EXPR_END;
      } else {
        ctx.pos++;
        ctx.prev_tok = PREV_OTHER;
      }
      continue;
    }

    /* Strings */
    if (b == '\'' || b == '"') {
      an_scan_string(&ctx, NULL, NULL);
      ctx.prev_tok = PREV_EXPR_END;
      continue;
    }

    /* Template literals */
    if (b == '`') {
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
      ctx.brace_depth++;
      ctx.pos++;
      ctx.prev_tok = PREV_STMT_START;
      continue;
    }
    if (b == '}') {
      if (ctx.brace_depth > 0) ctx.brace_depth--;
      ctx.pos++;
      if (ctx.tmpl_depth > 0 && ctx.tmpl_brace_stack[ctx.tmpl_depth - 1U] == ctx.brace_depth) {
        ctx.tmpl_depth--;
        if (an_scan_template_chunk(&ctx, NULL)) {
          ctx.prev_tok = PREV_OTHER;
        } else {
          ctx.prev_tok = PREV_EXPR_END;
        }
      } else {
        ctx.prev_tok = PREV_STMT_START;
      }
      continue;
    }

    /* Punctuation */
    if (b == ';') {
      ctx.pos++;
      ctx.prev_tok = PREV_STMT_START;
      continue;
    }
    if (b == '.') {
      ctx.pos++;
      ctx.prev_tok = PREV_DOT;
      continue;
    }
    if (b == ')' || b == ']') {
      ctx.pos++;
      ctx.prev_tok = PREV_EXPR_END;
      continue;
    }
    if (b == '?' && ctx.pos + 1U < len && src[ctx.pos + 1U] == '.') {
      ctx.pos += 2U;
      ctx.prev_tok = PREV_DOT;
      continue;
    }

    /* Keywords & identifiers */
    if (an_is_id_start(b)) {
      uint32_t id_start = ctx.pos;
      /* Check if preceding byte was an identifier char (can happen after SIMD jump) */
      bool preceded_by_id = (id_start > 0 && an_is_id_cont(src[id_start - 1U]));

      /* Fast dispatch on first byte for target keywords */
      if (!preceded_by_id && ctx.prev_tok != PREV_DOT && ctx.prev_tok != PREV_DECL_KW) {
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
            an_parse_static_import(&ctx, id_start);
          } else {
            an_skip_ws_and_comments(&ctx);
            if (ctx.pos < len && src[ctx.pos] == '(') {
              an_parse_dynamic_import(&ctx, id_start);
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
          ctx.pos = after;
          an_parse_static_export(&ctx, id_start);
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
      if (ctx.brace_depth == 0 && ctx.prev_tok == PREV_STMT_START) {
        /* Top-level non-import/export statement: check if pure declaration or side effect */
        bool is_type_decl =
          (id_len == 4U && memcmp(src + id_s, "type", 4U) == 0) ||
          (id_len == 9U && memcmp(src + id_s, "interface", 9U) == 0) ||
          (id_len == 7U && memcmp(src + id_s, "declare", 7U) == 0);
        if (!is_type_decl) {
          ctx.has_non_facade = true;
          bool is_pure_decl =
            (id_len == 8U && memcmp(src + id_s, "function", 8U) == 0) ||
            (id_len == 5U && memcmp(src + id_s, "class", 5U) == 0) ||
            (id_len == 5U && memcmp(src + id_s, "const", 5U) == 0) ||
            (id_len == 3U && memcmp(src + id_s, "let", 3U) == 0) ||
            (id_len == 3U && memcmp(src + id_s, "var", 3U) == 0) ||
            (id_len == 5U && memcmp(src + id_s, "async", 5U) == 0) ||
            (id_len == 4U && memcmp(src + id_s, "enum", 4U) == 0) ||
            (id_len == 8U && memcmp(src + id_s, "abstract", 8U) == 0);
          if (!is_pure_decl) {
            ctx.has_side_effect = true;
          }
        }
      }
      ctx.prev_tok = an_classify_ident(src + id_s, id_len);
      continue;
    }

    /* Numbers */
    if (b >= '0' && b <= '9') {
      ctx.pos++;
      while (ctx.pos < len && (an_is_id_cont(src[ctx.pos]) || src[ctx.pos] == '.')) {
        if (src[ctx.pos] >= 0x80U) ctx.non_ascii = true;
        ctx.pos++;
      }
      ctx.prev_tok = PREV_EXPR_END;
      continue;
    }

    /* JSX tag text guard in TSX mode: handle `<Tag>...</Tag>`, `<>...</>`, and closing `</Tag>` */
    if (ctx.is_tsx && b == '<' && ctx.pos + 1U < len) {
      uint8_t nb = src[ctx.pos + 1U];
      if (nb == '/') {
        /* Closing JSX tag `</Tag>` or `</>` — consume to '>' so '/' is never treated as a regex! */
        ctx.pos += 2U;
        while (ctx.pos < len && src[ctx.pos] != '>') {
          if (src[ctx.pos] >= 0x80U) ctx.non_ascii = true;
          ctx.pos++;
        }
        if (ctx.pos < len) ctx.pos++;
        ctx.prev_tok = PREV_EXPR_END;
        continue;
      }
      if (ctx.prev_tok != PREV_EXPR_END && (nb == '>' || an_is_id_start(nb))) {
        /* Scan opening tag attributes until '>' or '/>' */
        ctx.pos++;
        uint32_t attr_braces = 0;
        bool self_closing = false;
        while (ctx.pos < len) {
          uint8_t tb = src[ctx.pos];
          if (tb == '{') { attr_braces++; ctx.pos++; }
          else if (tb == '}') { if (attr_braces > 0) attr_braces--; ctx.pos++; }
          else if (tb == '\'' || tb == '"') { an_scan_string(&ctx, NULL, NULL); }
          else if (attr_braces == 0 && tb == '/' && ctx.pos + 1U < len && src[ctx.pos + 1U] == '>') {
            self_closing = true;
            ctx.pos += 2U;
            break;
          } else if (attr_braces == 0 && tb == '>') {
            ctx.pos++;
            break;
          } else {
            if (tb >= 0x80U) ctx.non_ascii = true;
            ctx.pos++;
          }
        }
        if (!self_closing) {
          /* Skip raw JSX text (ignoring quotes and //) until '<' or '{' */
          while (ctx.pos < len) {
            uint8_t jb = src[ctx.pos];
            if (jb == '<' || jb == '{') break;
            if (jb >= 0x80U) ctx.non_ascii = true;
            ctx.pos++;
          }
        }
        ctx.prev_tok = PREV_OTHER;
        continue;
      }
    }

    if (b >= 0x80U) ctx.non_ascii = true;
    ctx.pos++;
    ctx.prev_tok = PREV_OTHER;
  }

  if (out->buf.oom) {
    tmt_an_result_free(out);
    return false;
  }

  uint32_t mflags = 0;
  if (ctx.has_esm) mflags |= TMT_AN_MOD_HAS_ESM;
  if (ctx.has_cjs) mflags |= TMT_AN_MOD_HAS_CJS;
  if (!ctx.has_non_facade) mflags |= TMT_AN_MOD_FACADE;
  if (!ctx.has_side_effect) mflags |= TMT_AN_MOD_SIDE_EFFECT_FREE;
  if (ctx.non_ascii) mflags |= TMT_AN_MOD_NON_ASCII;
  if (ctx.has_import_meta) mflags |= TMT_AN_MOD_HAS_IMPORT_META;
  if (ctx.meta_url) mflags |= TMT_AN_MOD_META_URL;
  if (ctx.meta_resolve) mflags |= TMT_AN_MOD_META_RESOLVE;
  if (ctx.meta_dirname) mflags |= TMT_AN_MOD_META_DIRNAME;
  if (ctx.meta_filename) mflags |= TMT_AN_MOD_META_FILENAME;
  if (ctx.has_top_import) mflags |= TMT_AN_MOD_HAS_TOP_LEVEL_IMPORT;
  out->module_flags = mflags;

  if (ctx.non_ascii && (opts & TMT_AN_OPT_UTF16_OFFS)) {
    an_convert_offsets_to_utf16(src, len, &out->buf);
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
    if (n <= 0) {
      if (n < 0 && errno == EINTR) continue;
      break;
    }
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
    uint32_t total_words = TMT_AN_HEADER_WORDS + res.buf.count * TMT_AN_RECORD_WORDS;
    uint32_t *words = (uint32_t *)malloc((size_t)total_words * sizeof(uint32_t));
    if (words) {
      words[0] = res.module_flags;
      words[1] = res.buf.count;
      if (res.buf.count > 0) {
        memcpy(words + TMT_AN_HEADER_WORDS, res.buf.data,
               (size_t)res.buf.count * TMT_AN_RECORD_WORDS * sizeof(uint32_t));
      }
      item->words = words;
      item->word_count = total_words;
    } else {
      item->error_code = ENOMEM;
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
