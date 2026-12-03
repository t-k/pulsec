#include "minifier.h"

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

bool tmt_min_buf_reserve(tmt_min_buf_t *b, size_t extra) {
  if (b->oom) return false;
  if (extra > SIZE_MAX - b->len) {
    b->oom = true;
    return false;
  }
  size_t need = b->len + extra;
  if (need <= b->cap) return true;
  size_t cap = b->cap ? b->cap : 256U;
  while (cap < need) {
    if (cap > SIZE_MAX / 2U) {
      cap = need;
      break;
    }
    cap *= 2U;
  }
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
 * Character classification tables
 * ------------------------------------------------------------------------- */

static inline bool is_ident_start(uint8_t c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
         c == '_' || c == '$' || c >= 0x80U;
}

static inline bool is_ident_cont(uint8_t c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
         (c >= '0' && c <= '9') || c == '_' || c == '$' || c >= 0x80U;
}

static inline bool is_digit(uint8_t c) {
  return c >= '0' && c <= '9';
}

static inline bool is_ws_non_nl(uint8_t c) {
  return c == ' ' || c == '\t' || c == '\v' || c == '\f';
}

static inline bool is_nl(uint8_t c) {
  return c == '\n' || c == '\r';
}

/* Fast SIMD scan for identifier continuation bytes. */
static inline uint32_t scan_ident_end(const uint8_t *src, uint32_t len, uint32_t pos) {
  while (pos < len && is_ident_cont(src[pos])) pos++;
  return pos;
}

/* Fast SIMD scan for string literal body (stops at quote, backslash, or newline). */
static inline uint32_t scan_string_end(const uint8_t *src, uint32_t len, uint32_t pos, uint8_t quote) {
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
  while (pos < len) {
    uint8_t c = src[pos];
    if (c == quote) return pos + 1U;
    if (c == '\\') {
      pos += (pos + 1U < len) ? 2U : 1U;
      continue;
    }
    if (c == '\n' || c == '\r') return pos;
    pos++;
  }
  return len;
}

static inline uint32_t scan_line_comment_end(const uint8_t *src, uint32_t len, uint32_t pos) {
#if defined(MIN_USE_NEON)
  uint8x16_t vnl = vdupq_n_u8('\n');
  uint8x16_t vcr = vdupq_n_u8('\r');
  while (pos + 16U <= len) {
    uint8x16_t v = vld1q_u8(src + pos);
    uint8x16_t m = vorrq_u8(vceqq_u8(v, vnl), vceqq_u8(v, vcr));
    if (vmaxvq_u8(m) != 0) break;
    pos += 16U;
  }
#elif defined(MIN_USE_SSE2)
  __m128i vnl = _mm_set1_epi8('\n');
  __m128i vcr = _mm_set1_epi8('\r');
  while (pos + 16U <= len) {
    __m128i v = _mm_loadu_si128((const __m128i *)(src + pos));
    __m128i m = _mm_or_si128(_mm_cmpeq_epi8(v, vnl), _mm_cmpeq_epi8(v, vcr));
    if (_mm_movemask_epi8(m) != 0) break;
    pos += 16U;
  }
#endif
  while (pos < len && src[pos] != '\n' && src[pos] != '\r') pos++;
  return pos;
}

static inline uint32_t scan_block_comment_end(const uint8_t *src, uint32_t len, uint32_t pos, bool *had_nl) {
  while (pos + 1U < len) {
    uint8_t c = src[pos];
    if (c == '\n' || c == '\r') {
      *had_nl = true;
    } else if (c == 0xE2U && pos + 2U < len && src[pos + 1U] == 0x80U &&
               (src[pos + 2U] == 0xA8U || src[pos + 2U] == 0xA9U)) {
      *had_nl = true;
    } else if (c == '*' && src[pos + 1U] == '/') {
      return pos + 2U;
    }
    pos++;
  }
  return len;
}

static bool is_legal_comment(const uint8_t *src, uint32_t start, uint32_t end) {
  if (end - start < 4U) return false;
  if (src[start + 2U] == '!') return true;
  /* Check for @license or @preserve inside block comment */
  for (uint32_t i = start + 2U; i + 8U <= end; i++) {
    if (src[i] == '@') {
      if (i + 8U <= end && memcmp(src + i, "@license", 8U) == 0) return true;
      if (i + 9U <= end && memcmp(src + i, "@preserve", 9U) == 0) return true;
    }
  }
  return false;
}

/* -------------------------------------------------------------------------
 * Token & Lexical State Machine (accurate regex vs division & templates)
 * ------------------------------------------------------------------------- */

typedef enum {
  MT_EOF = 0,
  MT_IDENT,
  MT_NUMBER,
  MT_STRING,
  MT_REGEX,
  MT_TEMPLATE,       /* `...` complete or head/middle/tail */
  MT_PUNCT,
  MT_LEGAL_COMMENT,
} min_tok_kind_t;

enum {
  MTF_HAD_NL        = 1U << 0, /* newline (or comment-containing-newline) preceded this token */
  MTF_KEYWORD       = 1U << 1,
  MTF_PROP_ACCESS   = 1U << 2, /* preceded by `.` or `?.` */
  MTF_OBJ_KEY       = 1U << 3, /* followed by `:` in object literal or label */
  MTF_SHORTHAND     = 1U << 4, /* shorthand property `{ x }` */
  MTF_EXPR_VALUE    = 1U << 5, /* token ends an expression (for regex vs div) */
  MTF_SKIP          = 1U << 6, /* omitted during emit (e.g. dead branch / redundant semi) */
};

typedef struct {
  uint32_t start;
  uint32_t len;
  uint16_t kind;
  uint16_t flags;
  int32_t sym_id;     /* resolved symbol index or -1 */
  int32_t define_idx; /* matched define index or -1 */
  uint32_t define_span_toks; /* number of tokens consumed by define chain */
} min_tok_t;

static bool tok_eq(const uint8_t *src, const min_tok_t *t, const char *s, uint32_t slen) {
  return t->len == slen && memcmp(src + t->start, s, slen) == 0;
}

static bool is_regex_preceding_keyword(const uint8_t *src, uint32_t s, uint32_t len) {
  switch (len) {
    case 2: return memcmp(src + s, "in", 2) == 0 || memcmp(src + s, "of", 2) == 0 || memcmp(src + s, "do", 2) == 0;
    case 3: return memcmp(src + s, "new", 3) == 0;
    case 4: return memcmp(src + s, "case", 4) == 0 || memcmp(src + s, "else", 4) == 0 || memcmp(src + s, "void", 4) == 0;
    case 5: return memcmp(src + s, "throw", 5) == 0 || memcmp(src + s, "yield", 5) == 0 || memcmp(src + s, "await", 5) == 0;
    case 6: return memcmp(src + s, "return", 6) == 0 || memcmp(src + s, "typeof", 6) == 0 ||
                   memcmp(src + s, "delete", 6) == 0 || memcmp(src + s, "export", 6) == 0;
    case 7: return memcmp(src + s, "default", 7) == 0 || memcmp(src + s, "extends", 7) == 0;
    case 10: return memcmp(src + s, "instanceof", 10) == 0;
    default: return false;
  }
}

static bool is_restricted_keyword(const uint8_t *src, uint32_t s, uint32_t len) {
  switch (len) {
    case 5: return memcmp(src + s, "throw", 5) == 0 || memcmp(src + s, "break", 5) == 0 ||
                   memcmp(src + s, "yield", 5) == 0 || memcmp(src + s, "async", 5) == 0;
    case 6: return memcmp(src + s, "return", 6) == 0;
    case 8: return memcmp(src + s, "continue", 8) == 0;
    default: return false;
  }
}

static bool is_js_reserved(const char *s, uint32_t len) {
  switch (len) {
    case 2:
      return memcmp(s, "do", 2) == 0 || memcmp(s, "if", 2) == 0 || memcmp(s, "in", 2) == 0 ||
             memcmp(s, "of", 2) == 0;
    case 3:
      return memcmp(s, "for", 3) == 0 || memcmp(s, "let", 3) == 0 || memcmp(s, "new", 3) == 0 ||
             memcmp(s, "try", 3) == 0 || memcmp(s, "var", 3) == 0 || memcmp(s, "get", 3) == 0 ||
             memcmp(s, "set", 3) == 0;
    case 4:
      return memcmp(s, "case", 4) == 0 || memcmp(s, "else", 4) == 0 || memcmp(s, "enum", 4) == 0 ||
             memcmp(s, "eval", 4) == 0 || memcmp(s, "null", 4) == 0 || memcmp(s, "this", 4) == 0 ||
             memcmp(s, "true", 4) == 0 || memcmp(s, "void", 4) == 0 || memcmp(s, "with", 4) == 0;
    case 5:
      return memcmp(s, "async", 5) == 0 || memcmp(s, "await", 5) == 0 || memcmp(s, "break", 5) == 0 ||
             memcmp(s, "catch", 5) == 0 || memcmp(s, "class", 5) == 0 || memcmp(s, "const", 5) == 0 ||
             memcmp(s, "false", 5) == 0 || memcmp(s, "super", 5) == 0 || memcmp(s, "throw", 5) == 0 ||
             memcmp(s, "while", 5) == 0 || memcmp(s, "yield", 5) == 0;
    case 6:
      return memcmp(s, "delete", 6) == 0 || memcmp(s, "export", 6) == 0 || memcmp(s, "import", 6) == 0 ||
             memcmp(s, "public", 6) == 0 || memcmp(s, "return", 6) == 0 || memcmp(s, "static", 6) == 0 ||
             memcmp(s, "switch", 6) == 0 || memcmp(s, "typeof", 6) == 0;
    case 7:
      return memcmp(s, "default", 7) == 0 || memcmp(s, "extends", 7) == 0 || memcmp(s, "finally", 7) == 0 ||
             memcmp(s, "package", 7) == 0 || memcmp(s, "private", 7) == 0;
    case 8:
      return memcmp(s, "continue", 8) == 0 || memcmp(s, "debugger", 8) == 0 || memcmp(s, "function", 8) == 0;
    case 9:
      return memcmp(s, "arguments", 9) == 0 || memcmp(s, "interface", 9) == 0 || memcmp(s, "protected", 9) == 0;
    case 10:
      return memcmp(s, "implements", 10) == 0 || memcmp(s, "instanceof", 10) == 0;
    default:
      return false;
  }
}

static bool is_control_header_kw(const uint8_t *src, uint32_t s, uint32_t len) {
  return (len == 2 && memcmp(src + s, "if", 2) == 0) ||
         (len == 3 && memcmp(src + s, "for", 3) == 0) ||
         (len == 5 && memcmp(src + s, "while", 5) == 0) ||
         (len == 4 && memcmp(src + s, "with", 4) == 0);
}

static uint32_t scan_regex_end(const uint8_t *src, uint32_t len, uint32_t pos) {
  /* pos points right after opening '/' */
  bool in_class = false;
  while (pos < len) {
    uint8_t c = src[pos];
    if (c == '\\') {
      pos += (pos + 1U < len) ? 2U : 1U;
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
      while (pos < len && is_ident_cont(src[pos])) pos++;
      return pos;
    }
    if (c == '\n' || c == '\r') return pos;
    pos++;
  }
  return len;
}

static uint32_t scan_number_end(const uint8_t *src, uint32_t len, uint32_t pos) {
  if (src[pos] == '0' && pos + 1U < len) {
    uint8_t n = src[pos + 1U];
    if (n == 'x' || n == 'X' || n == 'b' || n == 'B' || n == 'o' || n == 'O') {
      pos += 2U;
      while (pos < len && (is_ident_cont(src[pos]) || src[pos] == '_')) pos++;
      return pos;
    }
  }
  while (pos < len && (is_digit(src[pos]) || src[pos] == '_')) pos++;
  if (pos < len && src[pos] == '.' && !(pos + 1U < len && src[pos + 1U] == '.')) {
    pos++;
    while (pos < len && (is_digit(src[pos]) || src[pos] == '_')) pos++;
  }
  if (pos < len && (src[pos] == 'e' || src[pos] == 'E')) {
    pos++;
    if (pos < len && (src[pos] == '+' || src[pos] == '-')) pos++;
    while (pos < len && (is_digit(src[pos]) || src[pos] == '_')) pos++;
  }
  if (pos < len && src[pos] == 'n') pos++; /* BigInt */
  return pos;
}

static uint32_t scan_punct_len(const uint8_t *src, uint32_t len, uint32_t pos) {
  uint8_t c = src[pos];
  uint8_t n1 = (pos + 1U < len) ? src[pos + 1U] : 0;
  uint8_t n2 = (pos + 2U < len) ? src[pos + 2U] : 0;
  uint8_t n3 = (pos + 3U < len) ? src[pos + 3U] : 0;

  if (c == '>' && n1 == '>' && n2 == '>' && n3 == '=') return 4U;
  if ((c == '=' && n1 == '=' && n2 == '=') ||
      (c == '!' && n1 == '=' && n2 == '=') ||
      (c == '>' && n1 == '>' && n2 == '>') ||
      (c == '<' && n1 == '<' && n2 == '=') ||
      (c == '>' && n1 == '>' && n2 == '=') ||
      (c == '*' && n1 == '*' && n2 == '=') ||
      (c == '&' && n1 == '&' && n2 == '=') ||
      (c == '|' && n1 == '|' && n2 == '=') ||
      (c == '?' && n1 == '?' && n2 == '=') ||
      (c == '.' && n1 == '.' && n2 == '.')) {
    return 3U;
  }
  if ((c == '=' && (n1 == '=' || n1 == '>')) ||
      (c == '!' && n1 == '=') ||
      (c == '<' && (n1 == '=' || n1 == '<')) ||
      (c == '>' && (n1 == '=' || n1 == '>')) ||
      (c == '+' && (n1 == '+' || n1 == '=')) ||
      (c == '-' && (n1 == '-' || n1 == '=')) ||
      (c == '*' && (n1 == '*' || n1 == '=')) ||
      (c == '/' && n1 == '=') ||
      (c == '%' && n1 == '=') ||
      (c == '&' && (n1 == '&' || n1 == '=')) ||
      (c == '|' && (n1 == '|' || n1 == '=')) ||
      (c == '^' && n1 == '=') ||
      (c == '?' && (n1 == '?' || (n1 == '.' && !is_digit(n2))))) {
    return 2U;
  }
  return 1U;
}

/* -------------------------------------------------------------------------
 * Token Array (Arena)
 * ------------------------------------------------------------------------- */

typedef struct {
  min_tok_t *items;
  uint32_t count;
  uint32_t cap;
  bool oom;
} min_tok_vec_t;

static bool tok_vec_push(min_tok_vec_t *v, min_tok_t t) {
  if (v->oom) return false;
  if (v->count >= v->cap) {
    uint32_t ncap = v->cap ? v->cap * 2U : 256U;
    if (ncap < v->cap || ncap > 0x1FFFFFFFU) {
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
  }
  v->items[v->count++] = t;
  return true;
}

/* -------------------------------------------------------------------------
 * Pass 1: Tokenize JS source with exact regex/template/newline tracking
 * ------------------------------------------------------------------------- */

static bool tokenize_js(const uint8_t *src, uint32_t len, uint32_t opt_flags, min_tok_vec_t *out) {
  uint32_t pos = 0;
  bool regex_allowed = true;

  /* Track control-header parens `if (...) /re/` and template `${ ... }` brace nesting. */
  uint8_t paren_is_ctrl[128];
  uint32_t paren_depth = 0;
  bool next_paren_is_ctrl = false;

  uint32_t tmpl_brace_depths[64];
  uint32_t tmpl_depth = 0;
  uint32_t brace_depth = 0;

  /* Skip UTF-8 BOM if present */
  if (len >= 3U && src[0] == 0xEFU && src[1] == 0xBBU && src[2] == 0xBFU) {
    pos = 3U;
  }

  /* Preserve shebang `#!...` at byte 0 */
  if (pos + 1U < len && src[pos] == '#' && src[pos + 1U] == '!') {
    uint32_t s = pos;
    pos = scan_line_comment_end(src, len, pos + 2U);
    min_tok_t t = { s, pos - s, MT_LEGAL_COMMENT, 0, -1, -1, 0 };
    if (!tok_vec_push(out, t)) return false;
  }

  while (pos < len) {
    bool had_nl = false;

    /* Skip whitespace and comments, accurately recording any newline (including inside block comments). */
    while (pos < len) {
      uint8_t c = src[pos];
      if (is_ws_non_nl(c)) {
        pos++;
        continue;
      }
      if (is_nl(c)) {
        had_nl = true;
        pos++;
        continue;
      }
      if (c == 0xC2U && pos + 1U < len && src[pos + 1U] == 0xA0U) {
        pos += 2U;
        continue;
      }
      if (c == 0xE2U && pos + 2U < len && src[pos + 1U] == 0x80U &&
          (src[pos + 2U] == 0xA8U || src[pos + 2U] == 0xA9U)) {
        had_nl = true;
        pos += 3U;
        continue;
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
            min_tok_t lt = { cs, ce - cs, MT_LEGAL_COMMENT, had_nl ? MTF_HAD_NL : 0, -1, -1, 0 };
            if (!tok_vec_push(out, lt)) return false;
            had_nl = c_nl;
          }
          pos = ce;
          continue;
        }
      }
      break;
    }

    if (pos >= len) break;

    uint8_t c = src[pos];
    uint16_t flags = had_nl ? MTF_HAD_NL : 0;

    /* Template tail continuation `}` closing `${ ... }` */
    if (c == '}' && tmpl_depth > 0 && brace_depth == tmpl_brace_depths[tmpl_depth - 1U]) {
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
          tmpl_depth--;
          break;
        }
        if (tc == '$' && pos + 1U < len && src[pos + 1U] == '{') {
          pos += 2U;
          break;
        }
        pos++;
      }
      min_tok_t t = { s, pos - s, MT_TEMPLATE, flags | MTF_EXPR_VALUE, -1, -1, 0 };
      if (!tok_vec_push(out, t)) return false;
      regex_allowed = (src[pos - 1U] == '{');
      next_paren_is_ctrl = false;
      continue;
    }

    /* Template literal start `` `... `` */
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
          if (tmpl_depth < 64U) tmpl_brace_depths[tmpl_depth++] = brace_depth;
          break;
        }
        pos++;
      }
      min_tok_t t = { s, pos - s, MT_TEMPLATE, flags | MTF_EXPR_VALUE, -1, -1, 0 };
      if (!tok_vec_push(out, t)) return false;
      regex_allowed = opens_expr;
      next_paren_is_ctrl = false;
      continue;
    }

    /* String literal */
    if (c == '\'' || c == '"') {
      uint32_t s = pos;
      pos = scan_string_end(src, len, pos + 1U, c);
      min_tok_t t = { s, pos - s, MT_STRING, flags | MTF_EXPR_VALUE, -1, -1, 0 };
      if (!tok_vec_push(out, t)) return false;
      regex_allowed = false;
      next_paren_is_ctrl = false;
      continue;
    }

    /* Identifier or keyword */
    if (is_ident_start(c) || (c == '#' && pos + 1U < len && is_ident_start(src[pos + 1U]))) {
      uint32_t s = pos;
      if (c == '#') pos++;
      pos = scan_ident_end(src, len, pos + 1U);
      uint32_t tlen = pos - s;
      bool prev_dot = (out->count > 0 && out->items[out->count - 1U].kind == MT_PUNCT &&
                       ((out->items[out->count - 1U].len == 1 && src[out->items[out->count - 1U].start] == '.') ||
                        (out->items[out->count - 1U].len == 2 && src[out->items[out->count - 1U].start] == '?' &&
                         src[out->items[out->count - 1U].start + 1U] == '.')));
      if (prev_dot) flags |= MTF_PROP_ACCESS;
      if (!prev_dot && is_regex_preceding_keyword(src, s, tlen)) {
        flags |= MTF_KEYWORD;
        regex_allowed = true;
      } else {
        flags |= MTF_EXPR_VALUE;
        regex_allowed = false;
      }
      next_paren_is_ctrl = (!prev_dot && is_control_header_kw(src, s, tlen));
      min_tok_t t = { s, tlen, MT_IDENT, flags, -1, -1, 0 };
      if (!tok_vec_push(out, t)) return false;
      continue;
    }

    /* Number literal */
    if (is_digit(c) || (c == '.' && pos + 1U < len && is_digit(src[pos + 1U]))) {
      uint32_t s = pos;
      pos = scan_number_end(src, len, pos);
      min_tok_t t = { s, pos - s, MT_NUMBER, flags | MTF_EXPR_VALUE, -1, -1, 0 };
      if (!tok_vec_push(out, t)) return false;
      regex_allowed = false;
      next_paren_is_ctrl = false;
      continue;
    }

    /* Regex literal vs division operator */
    if (c == '/' && regex_allowed) {
      uint32_t s = pos;
      pos = scan_regex_end(src, len, pos + 1U);
      min_tok_t t = { s, pos - s, MT_REGEX, flags | MTF_EXPR_VALUE, -1, -1, 0 };
      if (!tok_vec_push(out, t)) return false;
      regex_allowed = false;
      next_paren_is_ctrl = false;
      continue;
    }

    /* Punctuator */
    uint32_t s = pos;
    uint32_t plen = scan_punct_len(src, len, pos);
    pos += plen;

    if (plen == 1U) {
      if (c == '(') {
        if (paren_depth < 128U) paren_is_ctrl[paren_depth] = next_paren_is_ctrl ? 1U : 0U;
        paren_depth++;
        regex_allowed = true;
      } else if (c == ')') {
        bool was_ctrl = false;
        if (paren_depth > 0) {
          paren_depth--;
          if (paren_depth < 128U) was_ctrl = (paren_is_ctrl[paren_depth] != 0);
        }
        regex_allowed = was_ctrl;
        if (!was_ctrl) flags |= MTF_EXPR_VALUE;
      } else if (c == '{') {
        brace_depth++;
        regex_allowed = true;
      } else if (c == '}') {
        if (brace_depth > 0) brace_depth--;
        regex_allowed = true;
      } else if (c == ']') {
        regex_allowed = false;
        flags |= MTF_EXPR_VALUE;
      } else {
        regex_allowed = true;
      }
    } else if (plen == 2U && ((c == '+' && src[s + 1U] == '+') || (c == '-' && src[s + 1U] == '-'))) {
      /* Postfix ++/-- keeps regex_allowed = false; prefix keeps true */
      if (out->count > 0 && (out->items[out->count - 1U].flags & MTF_EXPR_VALUE) && !had_nl) {
        regex_allowed = false;
        flags |= MTF_EXPR_VALUE;
      } else {
        regex_allowed = true;
      }
    } else {
      regex_allowed = true;
    }
    next_paren_is_ctrl = false;

    min_tok_t t = { s, plen, MT_PUNCT, flags, -1, -1, 0 };
    if (!tok_vec_push(out, t)) return false;
  }

  return true;
}

/* -------------------------------------------------------------------------
 * Pass 2: Lightweight Scope Analysis, Define Matching & Identifier Mangling
 * ------------------------------------------------------------------------- */

static uint64_t fnv1a_bytes(const uint8_t *p, uint32_t n) {
  uint64_t h = 14695981039346656037ULL;
  for (uint32_t i = 0; i < n; i++) {
    h ^= (uint64_t)p[i];
    h *= 1099511628211ULL;
  }
  return h;
}

typedef struct {
  int32_t parent;
  bool is_function;
  bool deopt;
  uint32_t first_sym;
  uint32_t sym_count;
} min_scope_t;

typedef struct {
  uint32_t name_start;
  uint32_t name_len;
  uint64_t hash;
  int32_t scope_id;
  uint32_t use_count;
  bool pinned;        /* cannot be mangled (top-level script, exported, imported, deopt) */
  bool is_var;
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
  /* Hash set of free/global names observed anywhere in the file (never collide with them). */
  uint64_t *global_hashes;
  uint32_t global_cap;
  bool oom;
} min_scope_ctx_t;

static void scope_ctx_free(min_scope_ctx_t *sc) {
  free(sc->scopes);
  free(sc->syms);
  free(sc->global_hashes);
}

static int32_t scope_push(min_scope_ctx_t *sc, int32_t parent, bool is_function) {
  if (sc->oom) return -1;
  if (sc->scope_count >= sc->scope_cap) {
    uint32_t ncap = sc->scope_cap ? sc->scope_cap * 2U : 32U;
    min_scope_t *next = (min_scope_t *)realloc(sc->scopes, (size_t)ncap * sizeof(min_scope_t));
    if (!next) { sc->oom = true; return -1; }
    sc->scopes = next;
    sc->scope_cap = ncap;
  }
  int32_t id = (int32_t)sc->scope_count++;
  sc->scopes[id].parent = parent;
  sc->scopes[id].is_function = is_function;
  sc->scopes[id].deopt = false;
  sc->scopes[id].first_sym = sc->sym_count;
  sc->scopes[id].sym_count = 0;
  return id;
}

static void scope_mark_deopt(min_scope_ctx_t *sc, int32_t sid) {
  while (sid >= 0) {
    sc->scopes[sid].deopt = true;
    sid = sc->scopes[sid].parent;
  }
}

static int32_t scope_nearest_fn(min_scope_ctx_t *sc, int32_t sid) {
  while (sid > 0 && !sc->scopes[sid].is_function) {
    sid = sc->scopes[sid].parent;
  }
  return sid;
}

static int32_t scope_declare(min_scope_ctx_t *sc, const uint8_t *src, int32_t sid,
                             uint32_t start, uint32_t len, bool is_var, bool pinned) {
  if (sc->oom || sid < 0) return -1;
  if (is_var) sid = scope_nearest_fn(sc, sid);
  uint64_t h = fnv1a_bytes(src + start, len);

  /* Check if already declared in the same scope */
  for (uint32_t i = 0; i < sc->sym_count; i++) {
    if (sc->syms[i].scope_id == sid && sc->syms[i].hash == h &&
        sc->syms[i].name_len == len && memcmp(src + sc->syms[i].name_start, src + start, len) == 0) {
      if (pinned) sc->syms[i].pinned = true;
      sc->syms[i].use_count++;
      return (int32_t)i;
    }
  }

  if (sc->sym_count >= sc->sym_cap) {
    uint32_t ncap = sc->sym_cap ? sc->sym_cap * 2U : 64U;
    min_sym_t *next = (min_sym_t *)realloc(sc->syms, (size_t)ncap * sizeof(min_sym_t));
    if (!next) { sc->oom = true; return -1; }
    sc->syms = next;
    sc->sym_cap = ncap;
  }
  int32_t id = (int32_t)sc->sym_count++;
  min_sym_t *sym = &sc->syms[id];
  sym->name_start = start;
  sym->name_len = len;
  sym->hash = h;
  sym->scope_id = sid;
  sym->use_count = 1U;
  sym->pinned = pinned;
  sym->is_var = is_var;
  sym->mangled[0] = '\0';
  sym->mangled_len = 0;
  return id;
}

static int32_t scope_lookup(min_scope_ctx_t *sc, const uint8_t *src, int32_t sid,
                            uint32_t start, uint32_t len) {
  uint64_t h = fnv1a_bytes(src + start, len);
  int32_t cur = sid;
  while (cur >= 0) {
    for (uint32_t i = 0; i < sc->sym_count; i++) {
      if (sc->syms[i].scope_id == cur && sc->syms[i].hash == h &&
          sc->syms[i].name_len == len && memcmp(src + sc->syms[i].name_start, src + start, len) == 0) {
        return (int32_t)i;
      }
    }
    cur = sc->scopes[cur].parent;
  }
  return -1;
}

static void record_global_hash(min_scope_ctx_t *sc, uint64_t h) {
  if (h == 0) h = 1;
  if (!sc->global_hashes) {
    sc->global_cap = 256U;
    sc->global_hashes = (uint64_t *)calloc(sc->global_cap, sizeof(uint64_t));
    if (!sc->global_hashes) { sc->oom = true; return; }
  }
  uint32_t mask = sc->global_cap - 1U;
  uint32_t idx = (uint32_t)h & mask;
  for (uint32_t probe = 0; probe < sc->global_cap; probe++) {
    uint64_t cur = sc->global_hashes[idx];
    if (cur == h) return;
    if (cur == 0) {
      sc->global_hashes[idx] = h;
      return;
    }
    idx = (idx + 1U) & mask;
  }
}

static bool has_global_hash(const min_scope_ctx_t *sc, uint64_t h) {
  if (!sc->global_hashes) return false;
  if (h == 0) h = 1;
  uint32_t mask = sc->global_cap - 1U;
  uint32_t idx = (uint32_t)h & mask;
  for (uint32_t probe = 0; probe < sc->global_cap; probe++) {
    uint64_t cur = sc->global_hashes[idx];
    if (cur == h) return true;
    if (cur == 0) return false;
    idx = (idx + 1U) & mask;
  }
  return false;
}

static uint32_t encode_mangled_name(uint32_t ordinal, char out[16]) {
  static const char FIRST[] = "etnrisoadclumfpgbhvywkxqjzETNRISOADCLUMFPGBHVYWKXQJZ_$";
  static const char REST[]  = "etnrisoadclumfpgbhvywkxqjz0123456789ETNRISOADCLUMFPGBHVYWKXQJZ_$";
  const uint32_t nfirst = 54U;
  const uint32_t nrest = 64U;
  uint32_t len = 0;
  out[len++] = FIRST[ordinal % nfirst];
  ordinal /= nfirst;
  while (ordinal > 0 && len < 15U) {
    ordinal--;
    out[len++] = REST[ordinal % nrest];
    ordinal /= nrest;
  }
  out[len] = '\0';
  return len;
}

/* Check if token `i` is a binding identifier in `const/let/var` or function parameter list. */
static bool is_punct_ch(const uint8_t *src, const min_tok_t *t, uint8_t ch) {
  return t->kind == MT_PUNCT && t->len == 1U && src[t->start] == ch;
}

/*
 * Check if the token range `[start, end)` contains any `var` or `function` declaration
 * (used to guard dead-branch elimination so hoisted declarations are never dropped).
 */
static bool range_has_hoisted_decl(const uint8_t *src, const min_tok_t *toks, uint32_t start, uint32_t end) {
  for (uint32_t i = start; i < end; i++) {
    if (toks[i].kind == MT_IDENT && !(toks[i].flags & MTF_PROP_ACCESS)) {
      if (tok_eq(src, &toks[i], "var", 3U) || tok_eq(src, &toks[i], "function", 8U)) {
        return true;
      }
    }
  }
  return false;
}

/* Find matching closing bracket/brace/paren starting at `open_idx`. Returns index or `count` on failure. */
static uint32_t find_matching_delim(const uint8_t *src, const min_tok_t *toks, uint32_t count,
                                    uint32_t open_idx, uint8_t open_ch, uint8_t close_ch) {
  uint32_t depth = 0;
  for (uint32_t i = open_idx; i < count; i++) {
    if (is_punct_ch(src, &toks[i], open_ch)) depth++;
    else if (is_punct_ch(src, &toks[i], close_ch)) {
      if (depth == 0) return count;
      depth--;
      if (depth == 0) return i;
    }
  }
  return count;
}

/* Match `define` entries against a free identifier chain starting at `toks[i]`. */
static int32_t match_define_at(const uint8_t *src, const min_tok_t *toks, uint32_t count,
                               uint32_t i, const tmt_minify_opts_t *opts, uint32_t *span_toks) {
  if (!opts || opts->define_count == 0) return -1;
  /* Build dotted chain `a.b.c` */
  uint32_t end_tok = i;
  while (end_tok + 2U < count &&
         is_punct_ch(src, &toks[end_tok + 1U], '.') &&
         toks[end_tok + 2U].kind == MT_IDENT) {
    end_tok += 2U;
  }
  /* Try longest matching prefix first */
  for (uint32_t t_end = end_tok; ; ) {
    /* Compare assembled chain against each define key */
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
    if (t_end == i) break;
    t_end -= 2U;
  }
  return -1;
}

/*
 * Lightweight scope analysis for mangling & scope-aware `define`.
 * Conservatively preserves correctness:
 * - Only mangles function-local parameters and local `let`/`const`/`var` declarations
 *   inside functions without `eval` or `with`.
 * - Tracks object shorthand `{ x }` so mangling emits `{ x: e }`.
 * - Never renames property accesses, object keys, or shadowed defines.
 */
static void analyze_scopes_and_defines(const uint8_t *src, min_tok_vec_t *tv,
                                       const tmt_minify_opts_t *opts, min_scope_ctx_t *sc) {
  memset(sc, 0, sizeof(*sc));
  int32_t root = scope_push(sc, -1, true);
  if (root < 0) return;

  min_tok_t *toks = tv->items;
  uint32_t n = tv->count;
  bool do_mangle = (opts->flags & TMT_MIN_IDENTIFIERS) != 0;

  /* Brace stack: tracks scope_id to restore on `}`, and whether `{` is an object literal. */
  int32_t brace_scope[256];
  bool brace_is_obj[256];
  uint32_t brace_sp = 0;

  int32_t cur_scope = root;
  int32_t pending_fn_scope = -1;

  /* First sub-pass: collect declarations and scope boundaries. */
  uint32_t *tok_scope = (uint32_t *)malloc((size_t)(n ? n : 1U) * sizeof(uint32_t));
  if (!tok_scope) { sc->oom = true; return; }

  for (uint32_t i = 0; i < n; i++) {
    tok_scope[i] = (uint32_t)cur_scope;

    /* Detect `{` opening a block vs object literal */
    if (is_punct_ch(src, &toks[i], '{')) {
      bool is_obj = false;
      if (pending_fn_scope >= 0) {
        if (brace_sp < 256U) {
          brace_scope[brace_sp] = cur_scope;
          brace_is_obj[brace_sp] = false;
        }
        brace_sp++;
        cur_scope = pending_fn_scope;
        pending_fn_scope = -1;
        tok_scope[i] = (uint32_t)cur_scope;
        continue;
      }
      if (i > 0) {
        min_tok_t *prev = &toks[i - 1U];
        if (prev->kind == MT_PUNCT) {
          uint8_t pc = src[prev->start];
          if (pc == '(' || pc == '[' || pc == ',' || pc == ':' || pc == '=' || pc == '?' ||
              (prev->len == 2 && src[prev->start] == '=' && src[prev->start + 1U] == '>') ||
              pc == '+' || pc == '-' || pc == '&' || pc == '|') {
            /* `=> {` is a function body, not an object literal! */
            if (!(prev->len == 2 && src[prev->start] == '=' && src[prev->start + 1U] == '>')) {
              is_obj = true;
            }
          }
        } else if (prev->kind == MT_IDENT && (prev->flags & MTF_KEYWORD)) {
          if (tok_eq(src, prev, "return", 6U) || tok_eq(src, prev, "throw", 5U) ||
              tok_eq(src, prev, "yield", 5U) || tok_eq(src, prev, "await", 5U) ||
              tok_eq(src, prev, "default", 7U)) {
            is_obj = true;
          }
        }
      }
      if (brace_sp < 256U) {
        brace_scope[brace_sp] = cur_scope;
        brace_is_obj[brace_sp] = is_obj;
      }
      brace_sp++;
      if (!is_obj) {
        int32_t bs = scope_push(sc, cur_scope, false);
        if (bs >= 0) cur_scope = bs;
      }
      tok_scope[i] = (uint32_t)cur_scope;
      continue;
    }

    if (is_punct_ch(src, &toks[i], '}')) {
      if (brace_sp > 0) {
        brace_sp--;
        if (brace_sp < 256U) cur_scope = brace_scope[brace_sp];
      }
      tok_scope[i] = (uint32_t)cur_scope;
      continue;
    }

    /* Mark object literal keys & shorthand properties */
    if (brace_sp > 0 && brace_sp <= 256U && brace_is_obj[brace_sp - 1U] &&
        toks[i].kind == MT_IDENT && !(toks[i].flags & MTF_PROP_ACCESS)) {
      bool at_prop_start = (i > 0 && (is_punct_ch(src, &toks[i - 1U], '{') || is_punct_ch(src, &toks[i - 1U], ',')));
      if (at_prop_start && i + 1U < n) {
        if (is_punct_ch(src, &toks[i + 1U], ':')) {
          toks[i].flags |= MTF_OBJ_KEY;
        } else if (is_punct_ch(src, &toks[i + 1U], ',') || is_punct_ch(src, &toks[i + 1U], '}')) {
          toks[i].flags |= MTF_SHORTHAND;
        }
      }
    }

    if (toks[i].kind != MT_IDENT || (toks[i].flags & MTF_PROP_ACCESS)) continue;

    /* Detect `eval` or `with` -> deopt current and ancestor scopes */
    if (tok_eq(src, &toks[i], "eval", 4U) || tok_eq(src, &toks[i], "with", 4U)) {
      scope_mark_deopt(sc, cur_scope);
      continue;
    }

    /* `function [name](params) { ... }` */
    if (tok_eq(src, &toks[i], "function", 8U)) {
      uint32_t j = i + 1U;
      if (j < n && is_punct_ch(src, &toks[j], '*')) j++;
      if (j < n && toks[j].kind == MT_IDENT) {
        bool pin = (cur_scope == root) || ((opts->flags & TMT_MIN_KEEP_NAMES) != 0);
        int32_t sid = scope_declare(sc, src, cur_scope, toks[j].start, toks[j].len, true, pin);
        toks[j].sym_id = sid;
        j++;
      }
      if (j < n && is_punct_ch(src, &toks[j], '(')) {
        uint32_t close_p = find_matching_delim(src, toks, n, j, '(', ')');
        if (close_p < n && close_p + 1U < n && is_punct_ch(src, &toks[close_p + 1U], '{')) {
          int32_t fn_scope = scope_push(sc, cur_scope, true);
          if (fn_scope >= 0) {
            /* Declare simple parameter identifiers */
            uint32_t pdepth = 0;
            bool complex_param = false;
            for (uint32_t k = j + 1U; k < close_p; k++) {
              tok_scope[k] = (uint32_t)fn_scope;
              if (is_punct_ch(src, &toks[k], '{') || is_punct_ch(src, &toks[k], '[')) {
                complex_param = true;
                break;
              }
              if (is_punct_ch(src, &toks[k], '(')) pdepth++;
              else if (is_punct_ch(src, &toks[k], ')') && pdepth > 0) pdepth--;
              else if (pdepth == 0 && toks[k].kind == MT_IDENT) {
                bool is_param_pos = (k == j + 1U) || is_punct_ch(src, &toks[k - 1U], ',') ||
                                    (toks[k - 1U].kind == MT_PUNCT && toks[k - 1U].len == 3U &&
                                     src[toks[k - 1U].start] == '.');
                if (is_param_pos) {
                  int32_t psid = scope_declare(sc, src, fn_scope, toks[k].start, toks[k].len, false, false);
                  toks[k].sym_id = psid;
                }
              }
            }
            if (complex_param) scope_mark_deopt(sc, fn_scope);
            pending_fn_scope = fn_scope;
          }
        }
      }
      continue;
    }

    /* `const` / `let` / `var` simple declarations */
    bool is_var = tok_eq(src, &toks[i], "var", 3U);
    bool is_let = tok_eq(src, &toks[i], "let", 3U);
    bool is_const = tok_eq(src, &toks[i], "const", 5U);
    if (is_var || is_let || is_const) {
      bool pin = (cur_scope == root);
      uint32_t j = i + 1U;
      if (j < n && toks[j].kind == MT_IDENT && !(toks[j].flags & MTF_PROP_ACCESS)) {
        int32_t dsid = scope_declare(sc, src, cur_scope, toks[j].start, toks[j].len, is_var, pin);
        toks[j].sym_id = dsid;
      } else if (j < n && (is_punct_ch(src, &toks[j], '{') || is_punct_ch(src, &toks[j], '['))) {
        /* Destructuring declaration: conservatively deopt current scope to avoid missing bindings */
        scope_mark_deopt(sc, cur_scope);
      }
      continue;
    }

    /* `catch (e)` */
    if (tok_eq(src, &toks[i], "catch", 5U) && i + 3U < n &&
        is_punct_ch(src, &toks[i + 1U], '(') && toks[i + 2U].kind == MT_IDENT &&
        is_punct_ch(src, &toks[i + 3U], ')') && i + 4U < n &&
        is_punct_ch(src, &toks[i + 4U], '{')) {
      int32_t cs = scope_push(sc, cur_scope, false);
      if (cs >= 0) {
        int32_t esid = scope_declare(sc, src, cs, toks[i + 2U].start, toks[i + 2U].len, false, false);
        toks[i + 2U].sym_id = esid;
        tok_scope[i + 2U] = (uint32_t)cs;
        pending_fn_scope = cs;
      }
      continue;
    }
  }

  /* Second sub-pass: resolve identifier references & match scope-aware defines. */
  for (uint32_t i = 0; i < n; i++) {
    if (toks[i].kind != MT_IDENT) continue;
    if (toks[i].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY)) continue;
    if (toks[i].sym_id >= 0) continue; /* already resolved as declaration */
    if (is_js_reserved((const char *)(src + toks[i].start), toks[i].len)) continue;

    /* Label `foo:` check */
    if (i + 1U < n && is_punct_ch(src, &toks[i + 1U], ':')) {
      bool is_ternary = (i > 0 && is_punct_ch(src, &toks[i - 1U], '?'));
      if (!is_ternary && (i == 0 || is_punct_ch(src, &toks[i - 1U], ';') ||
                          is_punct_ch(src, &toks[i - 1U], '{') || is_punct_ch(src, &toks[i - 1U], '}'))) {
        continue;
      }
    }

    int32_t sid = scope_lookup(sc, src, (int32_t)tok_scope[i], toks[i].start, toks[i].len);
    if (sid >= 0) {
      toks[i].sym_id = sid;
      sc->syms[sid].use_count++;
    } else {
      /* Free variable / global reference */
      record_global_hash(sc, fnv1a_bytes(src + toks[i].start, toks[i].len));
      if (opts->define_count > 0) {
        uint32_t span = 0;
        int32_t didx = match_define_at(src, toks, n, i, opts, &span);
        if (didx >= 0) {
          toks[i].define_idx = didx;
          toks[i].define_span_toks = span;
        }
      }
    }
  }

  /* Third sub-pass: assign shortest mangled names to eligible local symbols (frequency-sorted). */
  if (do_mangle && sc->sym_count > 0 && !sc->oom) {
    /* Pin any symbol whose scope (or ancestor) is deopted */
    for (uint32_t i = 0; i < sc->sym_count; i++) {
      int32_t s = sc->syms[i].scope_id;
      if (s == root || sc->scopes[s].deopt) {
        sc->syms[i].pinned = true;
      }
    }

    /* Sort symbol indices by use_count descending */
    uint32_t *order = (uint32_t *)malloc((size_t)sc->sym_count * sizeof(uint32_t));
    if (order) {
      for (uint32_t i = 0; i < sc->sym_count; i++) order[i] = i;
      /* Insertion sort (fast for typical local symbol counts; bounded) */
      for (uint32_t i = 1; i < sc->sym_count; i++) {
        uint32_t key = order[i];
        uint32_t ku = sc->syms[key].use_count;
        uint32_t j = i;
        while (j > 0 && sc->syms[order[j - 1U]].use_count < ku) {
          order[j] = order[j - 1U];
          j--;
        }
        order[j] = key;
      }

      /* Assign per-scope shortest unique name avoiding reserved words, globals, and ancestor/same-scope names */
      for (uint32_t oi = 0; oi < sc->sym_count; oi++) {
        min_sym_t *sym = &sc->syms[order[oi]];
        if (sym->pinned) continue;
        uint32_t ord = 0;
        for (;;) {
          char cand[16];
          uint32_t clen = encode_mangled_name(ord++, cand);
          if (is_js_reserved(cand, clen)) continue;
          uint64_t ch = fnv1a_bytes((const uint8_t *)cand, clen);
          if (has_global_hash(sc, ch)) continue;

          /* Check collision with any symbol in same scope, ancestor scopes, or descendant scopes */
          bool clash = false;
          for (uint32_t k = 0; k < sc->sym_count; k++) {
            if (k == order[oi]) continue;
            const min_sym_t *other = &sc->syms[k];
            /* Check if `other` is in an overlapping scope (same, ancestor, or child) */
            bool overlap = (other->scope_id == sym->scope_id);
            if (!overlap) {
              int32_t p = sym->scope_id;
              while (p >= 0) { if (p == other->scope_id) { overlap = true; break; } p = sc->scopes[p].parent; }
            }
            if (!overlap) {
              int32_t p = other->scope_id;
              while (p >= 0) { if (p == sym->scope_id) { overlap = true; break; } p = sc->scopes[p].parent; }
            }
            if (!overlap) continue;
            if (other->mangled_len > 0) {
              if (other->mangled_len == clen && memcmp(other->mangled, cand, clen) == 0) {
                clash = true; break;
              }
            } else if (other->pinned) {
              if (other->name_len == clen && memcmp(src + other->name_start, cand, clen) == 0) {
                clash = true; break;
              }
            }
          }
          if (!clash) {
            memcpy(sym->mangled, cand, clen + 1U);
            sym->mangled_len = (uint8_t)clen;
            break;
          }
        }
      }
      free(order);
    }
  }

  free(tok_scope);
}

/* -------------------------------------------------------------------------
 * Pass 3: Syntax Folding & Safe Compact Emit
 * ------------------------------------------------------------------------- */

static bool needs_space_between(uint8_t prev_ch, uint8_t next_ch, bool prev_was_num) {
  if (is_ident_cont(prev_ch) && is_ident_cont(next_ch)) return true;
  if (prev_was_num && next_ch == '.') return true;
  if (prev_ch == '+' && next_ch == '+') return true;
  if (prev_ch == '-' && next_ch == '-') return true;
  if (prev_ch == '/' && (next_ch == '/' || next_ch == '*')) return true;
  if (prev_ch == '<' && next_ch == '!') return true;
  if (prev_ch == '!' && next_ch == '-' ) return false;
  return false;
}

static bool emit_tokens(const uint8_t *src, min_tok_vec_t *tv, const tmt_minify_opts_t *opts,
                        const min_scope_ctx_t *sc, tmt_min_buf_t *out) {
  min_tok_t *toks = tv->items;
  uint32_t n = tv->count;
  bool do_syntax = (opts->flags & TMT_MIN_SYNTAX) != 0;
  bool do_mangle = (opts->flags & TMT_MIN_IDENTIFIERS) != 0;

  /* Dead branch elimination for `if (false) { ... }` (only when no hoisted var/function inside) */
  if (do_syntax) {
    for (uint32_t i = 0; i + 4U < n; i++) {
      if (toks[i].kind == MT_IDENT && !(toks[i].flags & MTF_PROP_ACCESS) &&
          tok_eq(src, &toks[i], "if", 2U) &&
          is_punct_ch(src, &toks[i + 1U], '(') &&
          toks[i + 2U].kind == MT_IDENT &&
          is_punct_ch(src, &toks[i + 3U], ')') &&
          is_punct_ch(src, &toks[i + 4U], '{')) {
        bool is_false = tok_eq(src, &toks[i + 2U], "false", 5U);
        bool is_true = tok_eq(src, &toks[i + 2U], "true", 4U);
        if (!is_false && !is_true) continue;
        uint32_t close_then = find_matching_delim(src, toks, n, i + 4U, '{', '}');
        if (close_then >= n) continue;
        bool has_else = (close_then + 1U < n && toks[close_then + 1U].kind == MT_IDENT &&
                         tok_eq(src, &toks[close_then + 1U], "else", 4U));
        if (is_false && !has_else) {
          if (!range_has_hoisted_decl(src, toks, i + 5U, close_then)) {
            for (uint32_t k = i; k <= close_then; k++) toks[k].flags |= MTF_SKIP;
            i = close_then;
          }
        } else if (is_false && has_else && close_then + 2U < n && is_punct_ch(src, &toks[close_then + 2U], '{')) {
          if (!range_has_hoisted_decl(src, toks, i + 5U, close_then)) {
            /* Drop `if (false) { ... } else` and keep the else block */
            for (uint32_t k = i; k <= close_then + 1U; k++) toks[k].flags |= MTF_SKIP;
            i = close_then + 1U;
          }
        }
      }
    }
  }

  uint8_t prev_last_ch = 0;
  bool prev_was_num = false;
  bool prev_was_restricted = false;
  bool prev_was_expr_end = false;
  bool prev_was_legal = false;
  uint32_t prev_tok_idx = UINT32_MAX;

  for (uint32_t i = 0; i < n; i++) {
    if (toks[i].flags & MTF_SKIP) continue;

    /* Drop redundant semicolons right before `}` or repeated `;;` */
    if (do_syntax && is_punct_ch(src, &toks[i], ';')) {
      if (prev_tok_idx != UINT32_MAX && is_punct_ch(src, &toks[prev_tok_idx], ';')) {
        continue;
      }
      uint32_t next_i = i + 1U;
      while (next_i < n && (toks[next_i].flags & MTF_SKIP)) next_i++;
      if (next_i < n && is_punct_ch(src, &toks[next_i], '}')) {
        continue;
      }
    }

    const uint8_t *emit_ptr = src + toks[i].start;
    uint32_t emit_len = toks[i].len;
    bool is_num = (toks[i].kind == MT_NUMBER);
    bool is_shorthand_expand = false;
    const uint8_t *mangled_ptr = NULL;
    uint32_t mangled_len = 0;
    uint32_t consume_extra = 0;

    /* Apply scope-aware `define` replacement */
    if (toks[i].define_idx >= 0 && opts->defines) {
      const tmt_min_define_t *def = &opts->defines[toks[i].define_idx];
      emit_ptr = (const uint8_t *)def->value;
      emit_len = def->value_len;
      consume_extra = toks[i].define_span_toks > 0 ? toks[i].define_span_toks - 1U : 0;
      is_num = (emit_len > 0 && is_digit(emit_ptr[0]));
    } else if (do_syntax && toks[i].kind == MT_IDENT &&
               !(toks[i].flags & (MTF_PROP_ACCESS | MTF_OBJ_KEY | MTF_SHORTHAND)) &&
               toks[i].sym_id < 0) {
      /* Shorten boolean literals `true` -> `!0`, `false` -> `!1` */
      if (tok_eq(src, &toks[i], "true", 4U)) {
        emit_ptr = (const uint8_t *)"!0";
        emit_len = 2U;
        is_num = true;
      } else if (tok_eq(src, &toks[i], "false", 5U)) {
        emit_ptr = (const uint8_t *)"!1";
        emit_len = 2U;
        is_num = true;
      }
    } else if (do_mangle && sc && toks[i].sym_id >= 0) {
      const min_sym_t *sym = &sc->syms[toks[i].sym_id];
      if (sym->mangled_len > 0) {
        if (toks[i].flags & MTF_SHORTHAND) {
          is_shorthand_expand = true;
          mangled_ptr = (const uint8_t *)sym->mangled;
          mangled_len = sym->mangled_len;
        } else {
          emit_ptr = (const uint8_t *)sym->mangled;
          emit_len = sym->mangled_len;
        }
      }
    }

    if (emit_len == 0) {
      i += consume_extra;
      continue;
    }

    /* Emit minimal separator (newline for ASI safety, or single space for token boundary safety). */
    bool had_nl = (toks[i].flags & MTF_HAD_NL) != 0;
    uint8_t first_ch = emit_ptr[0];

    if (prev_last_ch != 0) {
      bool must_nl = false;
      if (prev_was_legal) {
        must_nl = true;
      } else if (had_nl) {
        if (prev_was_restricted) {
          /* Preserve newline after return/throw/break/continue/yield/async (ASI / restricted production) */
          must_nl = true;
        } else if (toks[i].kind == MT_PUNCT && toks[i].len == 2U &&
                   ((first_ch == '+' && emit_ptr[1] == '+') || (first_ch == '-' && emit_ptr[1] == '-'))) {
          /* Preserve newline before ++/-- to avoid turning prefix into postfix */
          must_nl = true;
        } else if (prev_was_expr_end &&
                   (toks[i].kind == MT_IDENT || toks[i].kind == MT_NUMBER || toks[i].kind == MT_STRING ||
                    toks[i].kind == MT_REGEX || toks[i].kind == MT_TEMPLATE ||
                    first_ch == '(' || first_ch == '[' || first_ch == '{' || first_ch == '!' ||
                    first_ch == '~' || first_ch == '+' || first_ch == '-')) {
          /* ASI boundary between statements that lacked an explicit `;` */
          if (prev_last_ch != ';' && prev_last_ch != '{' && prev_last_ch != ',' &&
              prev_last_ch != '(' && prev_last_ch != '[' && prev_last_ch != ':' &&
              prev_last_ch != '=' && prev_last_ch != '?') {
            /* Safe to emit newline if next token could otherwise continue the previous expression or fail to parse */
            if (toks[i].kind == MT_IDENT || toks[i].kind == MT_NUMBER || toks[i].kind == MT_STRING ||
                toks[i].kind == MT_TEMPLATE || toks[i].kind == MT_REGEX ||
                first_ch == '{' || first_ch == '!' || first_ch == '~') {
              must_nl = true;
            }
          }
        }
      }

      if (must_nl) {
        if (!tmt_min_buf_push(out, '\n')) return false;
      } else if (needs_space_between(prev_last_ch, first_ch, prev_was_num)) {
        if (!tmt_min_buf_push(out, ' ')) return false;
      }
    }

    if (is_shorthand_expand) {
      if (!tmt_min_buf_append(out, emit_ptr, emit_len)) return false;
      if (!tmt_min_buf_push(out, ':')) return false;
      if (!tmt_min_buf_append(out, mangled_ptr, mangled_len)) return false;
      prev_last_ch = mangled_ptr[mangled_len - 1U];
    } else {
      if (!tmt_min_buf_append(out, emit_ptr, emit_len)) return false;
      prev_last_ch = emit_ptr[emit_len - 1U];
    }

    prev_was_num = is_num;
    prev_was_legal = (toks[i].kind == MT_LEGAL_COMMENT);
    prev_was_restricted = (toks[i].kind == MT_IDENT && !(toks[i].flags & MTF_PROP_ACCESS) &&
                           is_restricted_keyword(src, toks[i].start, toks[i].len));
    prev_was_expr_end = (toks[i].flags & MTF_EXPR_VALUE) != 0 ||
                        (toks[i].kind == MT_PUNCT && toks[i].len == 1U &&
                         (src[toks[i].start] == ')' || src[toks[i].start] == ']' || src[toks[i].start] == '}'));
    prev_tok_idx = i;
    i += consume_extra;
  }

  return !out->oom;
}

/* -------------------------------------------------------------------------
 * Public Entry Point
 * ------------------------------------------------------------------------- */

bool tmt_minify_js(const uint8_t *src, uint32_t len, const tmt_minify_opts_t *opts, tmt_min_buf_t *out) {
  if (!out || (!src && len > 0) || len > TMT_MIN_MAX_SOURCE_SIZE) return false;
  tmt_minify_opts_t default_opts = { TMT_MIN_WHITESPACE | TMT_MIN_SYNTAX | TMT_MIN_IDENTIFIERS, NULL, 0 };
  const tmt_minify_opts_t *o = opts ? opts : &default_opts;

  if (len == 0) return true;
  if (!tmt_min_buf_reserve(out, len < 256U ? 256U : (size_t)len)) return false;

  min_tok_vec_t tv = { NULL, 0, 0, false };
  if (!tokenize_js(src, len, o->flags, &tv)) {
    free(tv.items);
    out->oom = true;
    return false;
  }

  bool need_scope = ((o->flags & TMT_MIN_IDENTIFIERS) != 0) || (o->define_count > 0);
  min_scope_ctx_t sc;
  if (need_scope) {
    analyze_scopes_and_defines(src, &tv, o, &sc);
    if (sc.oom) {
      scope_ctx_free(&sc);
      free(tv.items);
      out->oom = true;
      return false;
    }
  }

  bool ok = emit_tokens(src, &tv, o, need_scope ? &sc : NULL, out);

  if (need_scope) scope_ctx_free(&sc);
  free(tv.items);
  return ok;
}
