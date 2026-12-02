#include "dts.h"
#if !defined(TMT_SCALAR_SCANS) && (defined(__aarch64__) || (defined(__x86_64__) && defined(__SSE2__)))
#define TMT_DTS_USE_SIMD 1
#endif
#include "tmt_simd_scan.h"

#include <stdlib.h>
#include <string.h>

enum { tmt_dts_size_limit = 1048576U };

/* ============================================================================
 * Utilities: UTF-8 validation, growable buffer, and zero-copy span hash set
 * ============================================================================ */

bool tmt_dts_valid_utf8(const uint8_t *text, size_t size) {
  size_t at = 0;
  while (at < size) {
    /* Fast ASCII skip 8 bytes at a time. */
    while (size - at >= 8) {
      uint64_t w;
      memcpy(&w, text + at, 8);
      if (w & UINT64_C(0x8080808080808080)) break;
      at += 8;
    }
    while (at < size && text[at] < 0x80) at++;
    if (at >= size) break;
    const uint8_t lead = text[at];
    const size_t width =
      (lead >= 0xc2 && lead <= 0xdf) ? 2 :
      ((lead & 0xf0) == 0xe0) ? 3 :
      (lead >= 0xf0 && lead <= 0xf4) ? 4 : 0;
    if (!width || size - at < width) return false;
    const uint8_t second = text[at + 1];
    const uint8_t low = lead == 0xe0 ? 0xa0 : lead == 0xf0 ? 0x90 : 0x80;
    const uint8_t high = lead == 0xed ? 0x9f : lead == 0xf4 ? 0x8f : 0xbf;
    if (second < low || second > high) return false;
    for (size_t tail = 2; tail < width; tail++) {
      if ((text[at + tail] & 0xc0) != 0x80) return false;
    }
    at += width;
  }
  return true;
}

typedef struct {
  char *data;
  size_t len;
  size_t cap;
  char *stack_ptr; /* non-NULL when backed by caller stack buffer */
  bool oom;
} dts_buf_t;

static void buf_init(dts_buf_t *b, size_t initial_cap) {
  b->len = 0;
  b->cap = initial_cap < 256 ? 256 : initial_cap;
  b->data = (char *)malloc(b->cap);
  b->stack_ptr = NULL;
  b->oom = (b->data == NULL);
  if (!b->oom) b->data[0] = '\0';
}

static void buf_init_stack(dts_buf_t *b, char *stack_buf, size_t stack_cap) {
  b->len = 0;
  b->cap = stack_cap;
  b->data = stack_buf;
  b->stack_ptr = stack_buf;
  b->oom = false;
  b->data[0] = '\0';
}

static void buf_free(dts_buf_t *b) {
  if (b->data && b->data != b->stack_ptr) free(b->data);
  b->data = NULL;
  b->stack_ptr = NULL;
  b->len = 0;
  b->cap = 0;
}

static bool buf_reserve(dts_buf_t *b, size_t extra) {
  if (b->oom) return false;
  if (extra > SIZE_MAX - b->len - 1) {
    b->oom = true;
    return false;
  }
  const size_t need = b->len + extra + 1;
  if (need <= b->cap) return true;
  size_t next = b->cap;
  while (next < need) {
    if (next > SIZE_MAX / 2) {
      next = need;
      break;
    }
    next *= 2;
  }
  char *p;
  if (b->data == b->stack_ptr) {
    p = (char *)malloc(next);
    if (p && b->len > 0) memcpy(p, b->data, b->len + 1);
  } else {
    p = (char *)realloc(b->data, next);
  }
  if (!p) {
    b->oom = true;
    return false;
  }
  b->data = p;
  b->cap = next;
  return true;
}

static inline void buf_append(dts_buf_t *b, const char *s, size_t n) {
  if (n == 0 || !buf_reserve(b, n)) return;
  memcpy(b->data + b->len, s, n);
  b->len += n;
  b->data[b->len] = '\0';
}

#define BUF_APPEND_LIT(b, lit) buf_append((b), (lit), sizeof(lit) - 1U)

static inline void buf_append_cstr(dts_buf_t *b, const char *s) {
  buf_append(b, s, strlen(s));
}

static inline void buf_append_char(dts_buf_t *b, char c) {
  if (!buf_reserve(b, 1)) return;
  b->data[b->len++] = c;
  b->data[b->len] = '\0';
}

typedef struct {
  uint32_t start;
  uint32_t len;
} dts_span_t;

typedef struct {
  const uint8_t *base;
  dts_span_t *slots;
  uint32_t *hashes;
  uint32_t cap;
  uint32_t count;
  uint64_t single_char_mask;
  bool oom;
  dts_span_t stack_slots[32];
  uint32_t stack_hashes[32];
} dts_set_t;

static uint32_t fnv1a(const uint8_t *s, uint32_t len) {
  uint32_t h = 2166136261U;
  for (uint32_t i = 0; i < len; i++) {
    h ^= s[i];
    h *= 16777619U;
  }
  return h ? h : 1U;
}

static void set_init(dts_set_t *set, const uint8_t *base, uint32_t cap) {
  set->base = base;
  set->count = 0;
  set->single_char_mask = 0;
  if (cap <= 32U) {
    set->cap = 32U;
    memset(set->stack_hashes, 0, sizeof(set->stack_hashes));
    set->slots = set->stack_slots;
    set->hashes = set->stack_hashes;
    set->oom = false;
    return;
  }
  set->cap = cap;
  set->slots = (dts_span_t *)calloc(cap, sizeof(dts_span_t));
  set->hashes = (uint32_t *)calloc(cap, sizeof(uint32_t));
  set->oom = (!set->slots || !set->hashes);
  if (set->oom) {
    free(set->slots);
    free(set->hashes);
    set->slots = NULL;
    set->hashes = NULL;
    set->cap = 0;
  }
}

static void set_free(dts_set_t *set) {
  if (set->slots && set->slots != set->stack_slots) free(set->slots);
  if (set->hashes && set->hashes != set->stack_hashes) free(set->hashes);
  set->slots = NULL;
  set->hashes = NULL;
  set->cap = 0;
  set->count = 0;
}

static bool set_grow(dts_set_t *set) {
  if (set->oom || set->cap >= (1U << 24)) {
    set->oom = true;
    return false;
  }
  const uint32_t new_cap = set->cap * 2U;
  dts_span_t *ns = (dts_span_t *)calloc(new_cap, sizeof(dts_span_t));
  uint32_t *nh = (uint32_t *)calloc(new_cap, sizeof(uint32_t));
  if (!ns || !nh) {
    free(ns);
    free(nh);
    set->oom = true;
    return false;
  }
  const uint32_t mask = new_cap - 1U;
  for (uint32_t i = 0; i < set->cap; i++) {
    const uint32_t h = set->hashes[i];
    if (!h) continue;
    uint32_t idx = h & mask;
    while (nh[idx]) idx = (idx + 1U) & mask;
    nh[idx] = h;
    ns[idx] = set->slots[i];
  }
  if (set->slots != set->stack_slots) free(set->slots);
  if (set->hashes != set->stack_hashes) free(set->hashes);
  set->slots = ns;
  set->hashes = nh;
  set->cap = new_cap;
  return true;
}

static bool set_insert(dts_set_t *set, uint32_t start, uint32_t len) {
  if (set->oom || len == 0) return !set->oom;
  if (len == 1U) {
    const uint8_t ch = set->base[start];
    if (ch >= 0x40U && ch < 0x80U) {
      const uint64_t bit = 1ULL << (ch - 0x40U);
      if (set->single_char_mask & bit) return true;
      set->single_char_mask |= bit;
    }
  }
  if (set->count * 2U >= set->cap) {
    if (!set_grow(set)) return false;
  }
  const uint32_t h = fnv1a(set->base + start, len);
  const uint32_t mask = set->cap - 1U;
  uint32_t idx = h & mask;
  while (set->hashes[idx]) {
    if (set->hashes[idx] == h && set->slots[idx].len == len &&
        memcmp(set->base + set->slots[idx].start, set->base + start, len) == 0) {
      return true;
    }
    idx = (idx + 1U) & mask;
  }
  set->hashes[idx] = h;
  set->slots[idx].start = start;
  set->slots[idx].len = len;
  set->count++;
  return true;
}

/* Inserts (start, len) and returns true only if it was NOT already present (and no OOM). */
static bool set_insert_unique(dts_set_t *set, uint32_t start, uint32_t len) {
  if (set->oom || len == 0) return false;
  if (set->count * 2U >= set->cap) {
    if (!set_grow(set)) return false;
  }
  const uint32_t h = fnv1a(set->base + start, len);
  const uint32_t mask = set->cap - 1U;
  uint32_t idx = h & mask;
  while (set->hashes[idx]) {
    if (set->hashes[idx] == h && set->slots[idx].len == len &&
        memcmp(set->base + set->slots[idx].start, set->base + start, len) == 0) {
      return false;
    }
    idx = (idx + 1U) & mask;
  }
  set->hashes[idx] = h;
  set->slots[idx].start = start;
  set->slots[idx].len = len;
  set->count++;
  return true;
}

static bool set_contains_bytes(const dts_set_t *set, const uint8_t *bytes, uint32_t len) {
  if (set->oom || set->count == 0 || len == 0) return false;
  const uint32_t h = fnv1a(bytes, len);
  const uint32_t mask = set->cap - 1U;
  uint32_t idx = h & mask;
  while (set->hashes[idx]) {
    if (set->hashes[idx] == h && set->slots[idx].len == len &&
        memcmp(set->base + set->slots[idx].start, bytes, len) == 0) {
      return true;
    }
    idx = (idx + 1U) & mask;
  }
  return false;
}

/* ============================================================================
 * Lexical primitives using SIMD helpers from tmt_simd_scan.h + nibble-LUT SIMD
 * ============================================================================ */

#ifdef TMT_DTS_USE_SIMD
#if defined(__aarch64__)
/* Exact 18-character structural classifier via NEON vqtbl1q_u8 nibble LUTs:
 * \n \r " ' ( ) , / : ; < = > [ ] ` { }  (zero false positives on ASCII). */
static const uint8_t dts_struct_hi[16] = {
  0x01, 0x00, 0x02, 0x04, 0x00, 0x08, 0x10, 0x20,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
};
static const uint8_t dts_struct_lo[16] = {
  0x10, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x02,
  0x02, 0x02, 0x05, 0x2c, 0x06, 0x2d, 0x04, 0x02,
};

static inline unsigned dts_simd_struct_run(const uint8_t *p) {
  const uint8x16_t b = vld1q_u8(p);
  const uint8x16_t lo = vqtbl1q_u8(vld1q_u8(dts_struct_lo), vandq_u8(b, vdupq_n_u8(0x0f)));
  const uint8x16_t hi = vqtbl1q_u8(vld1q_u8(dts_struct_hi), vshrq_n_u8(b, 4));
  const uint8x16_t hits = vtstq_u8(lo, hi);
  const uint64_t mask = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(hits), 4)), 0);
  return mask ? (unsigned)(__builtin_ctzll(mask) >> 2) : 16U;
}

/* Prescans for `@`, `\u`, U+2028/U+2029 (0xE2 0x80 0xA8/0xA9), and records pure-ASCII status. */
static bool dts_simd_prescan(const uint8_t *src, uint32_t size, bool *is_ascii_out) {
  uint8x16_t any_non_ascii = vdupq_n_u8(0);
  const uint8x16_t v_at = vdupq_n_u8('@');
  const uint8x16_t v_bs = vdupq_n_u8('\\');
  const uint8x16_t v_e2 = vdupq_n_u8(0xe2);
  uint32_t i = 0;
  for (; size - i >= 16U; i += 16U) {
    const uint8x16_t b = vld1q_u8(src + i);
    any_non_ascii = vorrq_u8(any_non_ascii, b);
    const uint8x16_t hit = vorrq_u8(vceqq_u8(b, v_at), vorrq_u8(vceqq_u8(b, v_bs), vceqq_u8(b, v_e2)));
    if (vmaxvq_u8(hit) != 0) {
      for (uint32_t k = 0; k < 16U; k++) {
        const uint8_t c = src[i + k];
        if (c == '@') return false;
        if (c == '\\' && i + k + 1U < size && src[i + k + 1U] == 'u') return false;
        if (c == 0xe2U && i + k + 2U < size && src[i + k + 1U] == 0x80U &&
            (src[i + k + 2U] == 0xa8U || src[i + k + 2U] == 0xa9U)) return false;
      }
    }
  }
  bool ascii = (vmaxvq_u8(any_non_ascii) < 0x80U);
  for (; i < size; i++) {
    const uint8_t c = src[i];
    if (c >= 0x80U) ascii = false;
    if (c == '@') return false;
    if (c == '\\' && i + 1U < size && src[i + 1U] == 'u') return false;
    if (c == 0xe2U && i + 2U < size && src[i + 1U] == 0x80U &&
        (src[i + 2U] == 0xa8U || src[i + 2U] == 0xa9U)) return false;
  }
  *is_ascii_out = ascii;
  return true;
}
#elif defined(__x86_64__) && defined(__SSE2__)
static inline unsigned dts_simd_struct_run(const uint8_t *p) {
  const __m128i b = _mm_loadu_si128((const __m128i *)p);
  __m128i h = _mm_or_si128(_mm_cmpeq_epi8(b, _mm_set1_epi8('\n')), _mm_cmpeq_epi8(b, _mm_set1_epi8('\r')));
  h = _mm_or_si128(h, _mm_or_si128(_mm_cmpeq_epi8(b, _mm_set1_epi8('/')), _mm_cmpeq_epi8(b, _mm_set1_epi8(';'))));
  h = _mm_or_si128(h, _mm_or_si128(_mm_cmpeq_epi8(b, _mm_set1_epi8('"')), _mm_cmpeq_epi8(b, _mm_set1_epi8('\''))));
  h = _mm_or_si128(h, _mm_or_si128(_mm_cmpeq_epi8(b, _mm_set1_epi8('`')), _mm_cmpeq_epi8(b, _mm_set1_epi8(','))));
  h = _mm_or_si128(h, _mm_or_si128(_mm_cmpeq_epi8(b, _mm_set1_epi8('(')), _mm_cmpeq_epi8(b, _mm_set1_epi8(')'))));
  h = _mm_or_si128(h, _mm_or_si128(_mm_cmpeq_epi8(b, _mm_set1_epi8('{')), _mm_cmpeq_epi8(b, _mm_set1_epi8('}'))));
  h = _mm_or_si128(h, _mm_or_si128(_mm_cmpeq_epi8(b, _mm_set1_epi8('[')), _mm_cmpeq_epi8(b, _mm_set1_epi8(']'))));
  h = _mm_or_si128(h, _mm_or_si128(_mm_cmpeq_epi8(b, _mm_set1_epi8('<')), _mm_cmpeq_epi8(b, _mm_set1_epi8('>'))));
  h = _mm_or_si128(h, _mm_or_si128(_mm_cmpeq_epi8(b, _mm_set1_epi8('=')), _mm_cmpeq_epi8(b, _mm_set1_epi8(':'))));
  const unsigned mask = (unsigned)_mm_movemask_epi8(h);
  return mask ? (unsigned)__builtin_ctz(mask) : 16U;
}

static bool dts_simd_prescan(const uint8_t *src, uint32_t size, bool *is_ascii_out) {
  __m128i any_hi = _mm_setzero_si128();
  const __m128i v_at = _mm_set1_epi8('@');
  const __m128i v_bs = _mm_set1_epi8('\\');
  const __m128i v_e2 = _mm_set1_epi8((char)0xe2);
  uint32_t i = 0;
  for (; size - i >= 16U; i += 16U) {
    const __m128i b = _mm_loadu_si128((const __m128i *)(src + i));
    any_hi = _mm_or_si128(any_hi, b);
    const __m128i hit = _mm_or_si128(_mm_cmpeq_epi8(b, v_at), _mm_or_si128(_mm_cmpeq_epi8(b, v_bs), _mm_cmpeq_epi8(b, v_e2)));
    if (_mm_movemask_epi8(hit) != 0) {
      for (uint32_t k = 0; k < 16U; k++) {
        const uint8_t c = src[i + k];
        if (c == '@') return false;
        if (c == '\\' && i + k + 1U < size && src[i + k + 1U] == 'u') return false;
        if (c == 0xe2U && i + k + 2U < size && src[i + k + 1U] == 0x80U &&
            (src[i + k + 2U] == 0xa8U || src[i + k + 2U] == 0xa9U)) return false;
      }
    }
  }
  bool ascii = (_mm_movemask_epi8(any_hi) == 0);
  for (; i < size; i++) {
    const uint8_t c = src[i];
    if (c >= 0x80U) ascii = false;
    if (c == '@') return false;
    if (c == '\\' && i + 1U < size && src[i + 1U] == 'u') return false;
    if (c == 0xe2U && i + 2U < size && src[i + 1U] == 0x80U &&
        (src[i + 2U] == 0xa8U || src[i + 2U] == 0xa9U)) return false;
  }
  *is_ascii_out = ascii;
  return true;
}
#endif
#else
static bool dts_simd_prescan(const uint8_t *src, uint32_t size, bool *is_ascii_out) {
  bool ascii = true;
  for (uint32_t i = 0; i < size; i++) {
    const uint8_t c = src[i];
    if (c >= 0x80U) ascii = false;
    if (c == '@') return false;
    if (c == '\\' && i + 1U < size && src[i + 1U] == 'u') return false;
    if (c == 0xe2U && i + 2U < size && src[i + 1U] == 0x80U &&
        (src[i + 2U] == 0xa8U || src[i + 2U] == 0xa9U)) return false;
  }
  *is_ascii_out = ascii;
  return true;
}
#endif

static inline bool is_id_start(uint8_t c) {
  return (tmt_id_lut[c] & 1U) != 0;
}

static inline bool is_id_part(uint8_t c) {
  return (tmt_id_lut[c] & 2U) != 0;
}

static inline bool is_ws(uint8_t c) {
  return c == ' ' || c == '\t' || c == '\n' || c == '\r';
}

static inline uint32_t scan_ident_end(const uint8_t *src, uint32_t size, uint32_t pos) {
  if (pos >= size || !is_id_start(src[pos])) return pos;
  pos++;
  /* Most TypeScript identifiers are <= 12 bytes; avoid NEON setup overhead on short identifiers. */
  const uint32_t fast_lim = (size - pos < 12U) ? size : pos + 12U;
  while (pos < fast_lim && is_id_part(src[pos])) pos++;
  if (pos < fast_lim) return pos;
#ifdef TMT_DTS_USE_SIMD
  while (size - pos >= 16U) {
    const unsigned run = tmt_ident_run(src + pos);
    pos += run;
    if (run < 16U) return pos;
  }
#endif
  while (pos < size && is_id_part(src[pos])) pos++;
  return pos;
}

static inline uint32_t skip_ws(const uint8_t *src, uint32_t size, uint32_t pos) {
  /* 90%+ of whitespace runs are 0..2 spaces; scalar fast path avoids NEON load penalty. */
  if (pos >= size || !is_ws(src[pos])) return pos;
  pos++;
  if (pos >= size || !is_ws(src[pos])) return pos;
  pos++;
  if (pos >= size || !is_ws(src[pos])) return pos;
  pos++;
#ifdef TMT_DTS_USE_SIMD
  bool dummy_nl = false;
  while (size - pos >= 16U) {
    const unsigned run = tmt_space_run(src + pos, &dummy_nl);
    pos += run;
    if (run < 16U) break;
  }
#endif
  while (pos < size && is_ws(src[pos])) pos++;
  return pos;
}

static inline bool skip_block_comment(const uint8_t *src, uint32_t size, uint32_t *pos_io, bool *has_nl_out) {
  uint32_t pos = *pos_io + 2U;
  bool has_nl = false;
  while (pos + 1U < size) {
#ifdef TMT_DTS_USE_SIMD
    if (size - pos >= 17U) {
      const unsigned run = tmt_comment_run(src + pos, has_nl);
      pos += run;
      if (run == 16U) continue;
    }
#endif
    if (pos + 1U >= size) return false;
    const uint8_t c = src[pos];
    if (c == '*' && src[pos + 1U] == '/') {
      *pos_io = pos + 2U;
      if (has_nl_out) *has_nl_out = has_nl;
      return true;
    }
    if (c == '\n' || c == '\r') has_nl = true;
    pos++;
  }
  return false;
}

/* Skips whitespace and comments; returns -1 on unterminated block comment or triple-slash directive. */
static inline int64_t skip_trivia(const uint8_t *src, uint32_t size, uint32_t pos) {
  if (pos >= size) return (int64_t)pos;
  uint8_t c = src[pos];
  if (!is_ws(c) && c != '/') return (int64_t)pos;
  while (pos < size) {
    pos = skip_ws(src, size, pos);
    if (pos >= size) break;
    if (src[pos] == '/' && pos + 1U < size) {
      if (src[pos + 1U] == '/') {
        if (pos + 2U < size && src[pos + 2U] == '/') return -1;
        pos += 2U;
        while (pos < size && src[pos] != '\n' && src[pos] != '\r') pos++;
        continue;
      }
      if (src[pos + 1U] == '*') {
        if (!skip_block_comment(src, size, &pos, NULL)) return -1;
        continue;
      }
    }
    break;
  }
  return (int64_t)pos;
}

static inline bool match_kw(const uint8_t *src, uint32_t size, uint32_t pos, const char *kw, uint32_t kw_len) {
  if (size - pos < kw_len || src[pos] != (uint8_t)kw[0]) return false;
  if (kw_len > 1U && memcmp(src + pos + 1U, kw + 1U, kw_len - 1U) != 0) return false;
  if (pos + kw_len < size && (is_id_part(src[pos + kw_len]) || src[pos + kw_len] >= 0x80U)) return false;
  return true;
}

/* Skips a single- or double-quoted string literal. Returns -1 on error/unterminated/unescaped newline. */
static int64_t skip_string(const uint8_t *src, uint32_t size, uint32_t pos) {
  const uint8_t q = src[pos++];
  while (pos < size) {
#ifdef TMT_DTS_USE_SIMD
    if (size - pos >= 16U) {
      const unsigned run = tmt_simd_scan(src + pos, q, '\\');
      pos += run;
      if (run == 16U) continue;
    }
#endif
    if (pos >= size) return -1;
    const uint8_t c = src[pos];
    if (c == '\\') {
      if (pos + 1U >= size) return -1;
      pos += 2U;
      continue;
    }
    if (c == q) return (int64_t)(pos + 1U);
    if (c == '\n' || c == '\r') return -1;
    pos++;
  }
  return -1;
}

/* Skips a template literal without `${...}` interpolations. Declines on `${`. */
static int64_t skip_simple_template(const uint8_t *src, uint32_t size, uint32_t pos) {
  pos++; /* skip opening '`' */
  while (pos < size) {
#ifdef TMT_DTS_USE_SIMD
    if (size - pos >= 16U) {
      const unsigned run = tmt_template_run(src + pos);
      pos += run;
      if (run == 16U) continue;
    }
#endif
    if (pos >= size) return -1;
    const uint8_t c = src[pos];
    if (c == '\\') {
      if (pos + 1U >= size) return -1;
      pos += 2U;
      continue;
    }
    if (c == '`') return (int64_t)(pos + 1U);
    if (c == '$' && pos + 1U < size && src[pos + 1U] == '{') return -1;
    pos++;
  }
  return -1;
}

static dts_span_t trim_span(const uint8_t *src, uint32_t start, uint32_t end) {
  while (start < end && is_ws(src[start])) start++;
  while (end > start && is_ws(src[end - 1U])) end--;
  dts_span_t s = { start, end - start };
  return s;
}

static bool span_contains_line_comment(const uint8_t *src, dts_span_t s) {
  for (uint32_t i = 0; i + 1U < s.len; i++) {
    if (src[s.start + i] == '/' && src[s.start + i + 1U] == '/') return true;
  }
  return false;
}

/* Skips a balanced delimiter pair (`open`..`close`). Rejects `/` outside comments (regex ambiguity). */
static int64_t skip_balanced(const uint8_t *src, uint32_t size, uint32_t pos, uint8_t open, uint8_t close) {
  if (pos >= size || src[pos] != open) return -1;
  /* Fast path for trivial 1-char balanced spans like `<T>` or `(x)`. */
  if (pos + 2U < size && src[pos + 2U] == close) {
    const uint8_t mid = src[pos + 1U];
    if (mid != open && mid != '/' && mid != '"' && mid != '\'' && mid != '`') {
      return (int64_t)(pos + 3U);
    }
  }
  uint32_t depth = 1;
  uint32_t i = pos + 1U;
#ifdef TMT_DTS_USE_SIMD
#if defined(__aarch64__)
  const uint8x16_t v_open = vdupq_n_u8(open);
  const uint8x16_t v_close = vdupq_n_u8(close);
  const uint8x16_t v_slash = vdupq_n_u8('/');
  const uint8x16_t v_dq = vdupq_n_u8('"');
  const uint8x16_t v_sq = vdupq_n_u8('\'');
  const uint8x16_t v_bt = vdupq_n_u8('`');
#elif defined(__x86_64__) && defined(__SSE2__)
  const __m128i v_open = _mm_set1_epi8((char)open);
  const __m128i v_close = _mm_set1_epi8((char)close);
  const __m128i v_slash = _mm_set1_epi8('/');
  const __m128i v_dq = _mm_set1_epi8('"');
  const __m128i v_sq = _mm_set1_epi8('\'');
  const __m128i v_bt = _mm_set1_epi8('`');
#endif
#endif
  while (i < size) {
#ifdef TMT_DTS_USE_SIMD
#if defined(__aarch64__)
    while (size - i >= 16U) {
      const uint8x16_t b = vld1q_u8(src + i);
      const uint8x16_t h1 = vorrq_u8(vceqq_u8(b, v_open), vceqq_u8(b, v_close));
      const uint8x16_t h2 = vorrq_u8(vceqq_u8(b, v_slash), vceqq_u8(b, v_dq));
      const uint8x16_t h3 = vorrq_u8(vceqq_u8(b, v_sq), vceqq_u8(b, v_bt));
      const uint8x16_t hits = vorrq_u8(h1, vorrq_u8(h2, h3));
      const uint64_t mask = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(hits), 4)), 0);
      if (!mask) { i += 16U; continue; }
      i += (unsigned)(__builtin_ctzll(mask) >> 2);
      break;
    }
    if (i >= size) break;
#elif defined(__x86_64__) && defined(__SSE2__)
    while (size - i >= 16U) {
      const __m128i b = _mm_loadu_si128((const __m128i *)(src + i));
      const __m128i h1 = _mm_or_si128(_mm_cmpeq_epi8(b, v_open), _mm_cmpeq_epi8(b, v_close));
      const __m128i h2 = _mm_or_si128(_mm_cmpeq_epi8(b, v_slash), _mm_cmpeq_epi8(b, v_dq));
      const __m128i h3 = _mm_or_si128(_mm_cmpeq_epi8(b, v_sq), _mm_cmpeq_epi8(b, v_bt));
      const unsigned mask = (unsigned)_mm_movemask_epi8(_mm_or_si128(h1, _mm_or_si128(h2, h3)));
      if (!mask) { i += 16U; continue; }
      i += (unsigned)__builtin_ctz(mask);
      break;
    }
    if (i >= size) break;
#endif
#endif
    const uint8_t c = src[i];
    if (c == open) { depth++; i++; continue; }
    if (c == close) {
      depth--;
      if (depth == 0) return (int64_t)(i + 1U);
      i++;
      continue;
    }
    if (c == '/' && i + 1U < size) {
      if (src[i + 1U] == '/') {
        if (i + 2U < size && src[i + 2U] == '/') return -1;
        i += 2U;
        while (i < size && src[i] != '\n' && src[i] != '\r') i++;
        continue;
      }
      if (src[i + 1U] == '*') {
        uint32_t next = i;
        if (!skip_block_comment(src, size, &next, NULL)) return -1;
        i = next;
        continue;
      }
    }
    if (c == '/') return -1;
    if (c == '"' || c == '\'') {
      const int64_t end = skip_string(src, size, i);
      if (end < 0) return -1;
      i = (uint32_t)end;
      continue;
    }
    if (c == '`') {
      const int64_t end = skip_simple_template(src, size, i);
      if (end < 0) return -1;
      i = (uint32_t)end;
      continue;
    }
    i++;
  }
  return -1;
}

/* Scans a type expression until a top-level delimiter matching `stop1` or `stop2` (0 = unused).
 * When `reject_top_nl` is true, rejects top-level newlines (used for class fields to avoid swallowing ASI members). */
static int64_t scan_type_end_ex(const uint8_t *src, uint32_t size, uint32_t pos, uint8_t stop1, uint8_t stop2, bool reject_top_nl) {
  uint32_t paren = 0, brace = 0, bracket = 0, angle = 0;
  uint32_t i = pos;
  while (i < size) {
#ifdef TMT_DTS_USE_SIMD
    while (size - i >= 16U) {
      const unsigned run = dts_simd_struct_run(src + i);
      i += run;
      if (run < 16U) break;
    }
    if (i >= size) break;
#endif
    const uint8_t c = src[i];
    if (c == '/' && i + 1U < size) {
      if (src[i + 1U] == '/') {
        if (reject_top_nl && paren == 0 && brace == 0 && bracket == 0 && angle == 0) return -1;
        if (i + 2U < size && src[i + 2U] == '/') return -1;
        i += 2U;
        while (i < size && src[i] != '\n' && src[i] != '\r') i++;
        continue;
      }
      if (src[i + 1U] == '*') {
        uint32_t next = i;
        bool has_nl = false;
        if (!skip_block_comment(src, size, &next, &has_nl)) return -1;
        if (reject_top_nl && has_nl && paren == 0 && brace == 0 && bracket == 0 && angle == 0) return -1;
        i = next;
        continue;
      }
    }
    if (c == '/') return -1;
    if (c == '"' || c == '\'') {
      const int64_t end = skip_string(src, size, i);
      if (end < 0) return -1;
      i = (uint32_t)end;
      continue;
    }
    if (c == '`') return -1; /* template literal type -> fallback */
    if (c == '=' && i + 1U < size && src[i + 1U] == '>') {
      i += 2U;
      continue;
    }
    if (paren == 0 && brace == 0 && bracket == 0 && angle == 0) {
      if (c == stop1 || (stop2 != 0 && c == stop2)) return (int64_t)i;
      if (reject_top_nl && (c == '\n' || c == '\r')) return -1;
    }
    if (c == '(') paren++;
    else if (c == ')') { if (paren == 0) return -1; paren--; }
    else if (c == '{') brace++;
    else if (c == '}') { if (brace == 0) return -1; brace--; }
    else if (c == '[') bracket++;
    else if (c == ']') { if (bracket == 0) return -1; bracket--; }
    else if (c == '<') angle++;
    else if (c == '>') { if (angle > 0) angle--; }
    i++;
  }
  return (paren == 0 && brace == 0 && bracket == 0 && angle == 0) ? (int64_t)size : -1;
}

static int64_t scan_type_end(const uint8_t *src, uint32_t size, uint32_t pos, uint8_t stop1, uint8_t stop2) {
  return scan_type_end_ex(src, size, pos, stop1, stop2, false);
}

/* Scans to the end of a top-level statement (`;` at depth 0). Rejects ASI newlines & multiline block comments. */
static int64_t scan_stmt_end(const uint8_t *src, uint32_t size, uint32_t pos, bool reject_comma) {
  uint32_t paren = 0, brace = 0, bracket = 0;
  uint32_t i = pos;
  while (i < size) {
#ifdef TMT_DTS_USE_SIMD
    while (size - i >= 16U) {
      const unsigned run = dts_simd_struct_run(src + i);
      i += run;
      if (run < 16U) break;
    }
    if (i >= size) break;
#endif
    const uint8_t c = src[i];
    if (c == ';' && paren == 0 && brace == 0 && bracket == 0) return (int64_t)(i + 1U);
    if (c == '/' && i + 1U < size) {
      if (src[i + 1U] == '/') {
        if (paren == 0 && brace == 0 && bracket == 0) return -1;
        if (i + 2U < size && src[i + 2U] == '/') return -1;
        i += 2U;
        while (i < size && src[i] != '\n' && src[i] != '\r') i++;
        continue;
      }
      if (src[i + 1U] == '*') {
        uint32_t next = i;
        bool has_nl = false;
        if (!skip_block_comment(src, size, &next, &has_nl)) return -1;
        if (paren == 0 && brace == 0 && bracket == 0 && has_nl) return -1;
        i = next;
        continue;
      }
    }
    if (c == '/') return -1;
    if (c == '"' || c == '\'') {
      const int64_t end = skip_string(src, size, i);
      if (end < 0) return -1;
      i = (uint32_t)end;
      continue;
    }
    if (c == '`') {
      const int64_t end = skip_simple_template(src, size, i);
      if (end < 0) return -1;
      i = (uint32_t)end;
      continue;
    }
    if (c == '(') paren++;
    else if (c == ')') { if (paren == 0) return -1; paren--; }
    else if (c == '{') brace++;
    else if (c == '}') { if (brace == 0) return -1; brace--; }
    else if (c == '[') bracket++;
    else if (c == ']') { if (bracket == 0) return -1; bracket--; }
    else if ((c == '\n' || c == '\r') && paren == 0 && brace == 0 && bracket == 0) return -1;
    else if (reject_comma && c == ',' && paren == 0 && brace == 0 && bracket == 0) return -1;
    i++;
  }
  return -1;
}

/* ============================================================================
 * Parameter list formatter (functions, methods, constructors)
 * ============================================================================ */

static int64_t find_top_comma(const uint8_t *src, uint32_t pos, uint32_t lim);
static bool verify_simple_type(const uint8_t *src, uint32_t start, uint32_t end, uint32_t depth);
static bool verify_simple_expr(const uint8_t *src, uint32_t start, uint32_t end, uint32_t depth, bool allow_await);

typedef struct {
  dts_span_t name;
  dts_span_t type;
  bool is_rest;
  bool is_opt;
  bool has_default;
  /* For constructor parameter properties (`public`/`protected`/`private`/`readonly`). */
  uint8_t prop_vis;   /* 0=none, 1=public, 2=protected, 3=private */
  bool prop_readonly;
} dts_param_t;

static bool format_params(
  const uint8_t *src,
  uint32_t start,
  uint32_t end,
  bool allow_param_props,
  dts_buf_t *out,
  dts_buf_t *prop_fields_out, /* optional, for constructor parameter properties */
  bool *verified_io           /* optional: cleared when default expr or param type is non-simple */
) {
  const dts_span_t trimmed = trim_span(src, start, end);
  if (trimmed.len == 0) return true;

  dts_param_t stack_params[32];
  dts_param_t *params = stack_params;
  uint32_t param_cap = 32;
  uint32_t param_count = 0;
  bool ok = true;

  uint32_t seg_start = trimmed.start;
  const uint32_t lim = trimmed.start + trimmed.len;
  uint32_t paren = 0, brace = 0, bracket = 0, angle = 0;
  bool in_default = false;

  for (uint32_t i = trimmed.start; i <= lim; i++) {
    const uint8_t c = (i < lim) ? src[i] : 0;
    if (i < lim) {
      if (c == '`' || c == '@') { ok = false; break; }
      if (c == '/' && i + 1U < lim && (src[i + 1U] == '/' || src[i + 1U] == '*')) { ok = false; break; }
      if (c == '"' || c == '\'') {
        if (!in_default) { ok = false; break; }
        const int64_t str_end = skip_string(src, lim, i);
        if (str_end < 0) { ok = false; break; }
        i = (uint32_t)str_end - 1U;
        continue;
      }
      if (c == '=' && i + 1U < lim && src[i + 1U] == '>') { i++; continue; }
      if (c == '=' && paren == 0 && brace == 0 && bracket == 0 && angle == 0 &&
          (i + 1U >= lim || src[i + 1U] != '=')) {
        in_default = true;
        continue;
      }
      if (c == '(') { paren++; continue; }
      if (c == ')') { if (paren == 0) { ok = false; break; } paren--; continue; }
      if (c == '{') { brace++; continue; }
      if (c == '}') { if (brace == 0) { ok = false; break; } brace--; continue; }
      if (c == '[') { bracket++; continue; }
      if (c == ']') { if (bracket == 0) { ok = false; break; } bracket--; continue; }
      if (!in_default && c == '<') { angle++; continue; }
      if (!in_default && c == '>') { if (angle > 0) angle--; continue; }
    }
    if (i == lim || (c == ',' && paren == 0 && brace == 0 && bracket == 0 && angle == 0)) {
      const dts_span_t seg = trim_span(src, seg_start, i);
      seg_start = i + 1U;
      in_default = false;
      if (seg.len == 0) continue;

      uint32_t p = seg.start;
      const uint32_t seg_end = seg.start + seg.len;
      dts_param_t item;
      memset(&item, 0, sizeof(item));

      if (allow_param_props) {
        for (;;) {
          p = skip_ws(src, seg_end, p);
          if (match_kw(src, seg_end, p, "public", 6) && item.prop_vis == 0) {
            item.prop_vis = 1; p += 6;
          } else if (match_kw(src, seg_end, p, "protected", 9) && item.prop_vis == 0) {
            item.prop_vis = 2; p += 9;
          } else if (match_kw(src, seg_end, p, "private", 7) && item.prop_vis == 0) {
            item.prop_vis = 3; p += 7;
          } else if (match_kw(src, seg_end, p, "readonly", 8) && !item.prop_readonly) {
            item.prop_readonly = true; p += 8;
          } else if (match_kw(src, seg_end, p, "override", 8)) {
            ok = false; break;
          } else {
            break;
          }
        }
        if (!ok) break;
        p = skip_ws(src, seg_end, p);
      }

      if (seg_end - p >= 3U && src[p] == '.' && src[p + 1U] == '.' && src[p + 2U] == '.') {
        if (item.prop_vis != 0 || item.prop_readonly) { ok = false; break; }
        item.is_rest = true;
        p += 3U;
      }

      if (p >= seg_end || !is_id_start(src[p])) { ok = false; break; }
      const uint32_t name_end = scan_ident_end(src, seg_end, p);
      if (name_end < seg_end && src[name_end] >= 0x80U) { ok = false; break; }
      item.name.start = p;
      item.name.len = name_end - p;
      if (item.name.len == 4U && memcmp(src + item.name.start, "this", 4) == 0) {
        ok = false; break;
      }
      p = name_end;

      if (p < seg_end && src[p] == '?') {
        item.is_opt = true;
        p++;
      }
      p = skip_ws(src, seg_end, p);
      if (p >= seg_end || src[p] != ':') { ok = false; break; }
      p = skip_ws(src, seg_end, p + 1U);

      const int64_t eq_pos = scan_type_end(src, seg_end, p, '=', 0);
      if (eq_pos < 0) { ok = false; break; }
      item.has_default = ((uint32_t)eq_pos < seg_end && src[eq_pos] == '=');
      if (item.is_rest && item.has_default) { ok = false; break; }
      item.type = trim_span(src, p, (uint32_t)eq_pos);
      if (item.type.len == 0) { ok = false; break; }
      if (verified_io && *verified_io) {
        if (!verify_simple_type(src, item.type.start, item.type.start + item.type.len, 0)) {
          *verified_io = false;
        } else if (item.has_default && !verify_simple_expr(src, (uint32_t)eq_pos + 1U, seg_end, 0, false)) {
          *verified_io = false;
        }
      }

      if (param_count == param_cap) {
        const uint32_t next_cap = param_cap * 2U;
        dts_param_t *np = (dts_param_t *)malloc(next_cap * sizeof(dts_param_t));
        if (!np) { ok = false; break; }
        memcpy(np, params, param_count * sizeof(dts_param_t));
        if (params != stack_params) free(params);
        params = np;
        param_cap = next_cap;
      }
      params[param_count++] = item;
    }
  }

  if (ok) {
    /* If a defaulted/optional parameter precedes a required parameter, decline so TS emits `T | undefined`. */
    bool seen_opt = false;
    for (uint32_t i = 0; i < param_count; i++) {
      if (params[i].is_opt || params[i].has_default) seen_opt = true;
      else if (seen_opt && !params[i].is_rest) { ok = false; break; }
    }
  }

  if (ok && out) {
    for (uint32_t i = 0; i < param_count; i++) {
      const dts_param_t *it = &params[i];
      if (prop_fields_out && (it->prop_vis != 0 || it->prop_readonly)) {
        /* Decline optional parameter properties (`public x?: T` emits `x?: T | undefined` in TS)
         * and `private readonly` parameter properties (`private readonly x;` in TS). */
        if (it->is_opt || (it->prop_vis == 3 && it->prop_readonly)) {
          ok = false;
          break;
        }
        buf_append_cstr(prop_fields_out, "    ");
        if (it->prop_vis == 2) buf_append_cstr(prop_fields_out, "protected ");
        else if (it->prop_vis == 3) buf_append_cstr(prop_fields_out, "private ");
        if (it->prop_readonly) buf_append_cstr(prop_fields_out, "readonly ");
        buf_append(prop_fields_out, (const char *)(src + it->name.start), it->name.len);
        if (it->prop_vis == 3) {
          /* TypeScript strips type annotations on private class properties in .d.ts. */
          buf_append_cstr(prop_fields_out, ";\n");
        } else {
          buf_append_cstr(prop_fields_out, ": ");
          buf_append(prop_fields_out, (const char *)(src + it->type.start), it->type.len);
          buf_append_cstr(prop_fields_out, ";\n");
        }
      }
      if (i > 0) buf_append_cstr(out, ", ");
      if (it->is_rest) buf_append_cstr(out, "...");
      buf_append(out, (const char *)(src + it->name.start), it->name.len);
      if (it->is_opt || it->has_default) buf_append_char(out, '?');
      buf_append_cstr(out, ": ");
      buf_append(out, (const char *)(src + it->type.start), it->type.len);
    }
  }

  if (params != stack_params) free(params);
  return ok && (!out || !out->oom) && (!prop_fields_out || !prop_fields_out->oom);
}

/* ============================================================================
 * Enum body validation (explicit literal initializers only)
 * ============================================================================ */

static bool validate_enum_body(const uint8_t *src, uint32_t body_start, uint32_t body_end) {
  uint32_t pos = body_start;
  while (pos < body_end) {
    const int64_t next = skip_trivia(src, body_end, pos);
    if (next < 0) return false;
    pos = (uint32_t)next;
    if (pos >= body_end) break;

    /* Member name */
    if (!is_id_start(src[pos])) return false;
    pos = scan_ident_end(src, body_end, pos);
    if (pos < body_end && src[pos] >= 0x80U) return false;

    const int64_t eq = skip_trivia(src, body_end, pos);
    if (eq < 0 || (uint32_t)eq >= body_end || src[eq] != '=') return false;

    const int64_t val = skip_trivia(src, body_end, (uint32_t)eq + 1U);
    if (val < 0 || (uint32_t)val >= body_end) return false;
    pos = (uint32_t)val;

    /* Value: 0, -?[1-9][0-9]*, or single/double quoted string without escapes/newlines. */
    if (src[pos] == '"' || src[pos] == '\'') {
      const uint8_t q = src[pos++];
      while (pos < body_end && src[pos] != q) {
        if (src[pos] == '\\' || src[pos] == '\n' || src[pos] == '\r') return false;
        pos++;
      }
      if (pos >= body_end || src[pos] != q) return false;
      pos++;
    } else if (src[pos] == '0') {
      pos++;
      if (pos < body_end && src[pos] >= '0' && src[pos] <= '9') return false;
    } else {
      if (src[pos] == '-') {
        pos++;
        if (pos >= body_end || src[pos] < '1' || src[pos] > '9') return false;
      } else if (src[pos] < '1' || src[pos] > '9') {
        return false;
      }
      while (pos < body_end && src[pos] >= '0' && src[pos] <= '9') pos++;
    }

    const int64_t after = skip_trivia(src, body_end, pos);
    if (after < 0) return false;
    pos = (uint32_t)after;
    if (pos < body_end) {
      if (src[pos] != ',') return false;
      pos++;
    }
  }
  return true;
}

/* Extracts declared type-parameter names from `<T, U extends X = Y>` into `tparams_set`. */
static bool collect_type_param_names(const uint8_t *src, uint32_t open_angle, uint32_t close_angle_end, dts_set_t *tparams_set) {
  if (!tparams_set || close_angle_end <= open_angle + 2U) return true;
  uint32_t p = open_angle + 1U;
  const uint32_t lim = close_angle_end - 1U;
  uint32_t depth_angle = 0, depth_paren = 0, depth_brace = 0, depth_bracket = 0;
  bool expect_name = true;
  while (p < lim) {
    p = skip_ws(src, lim, p);
    if (p >= lim) break;
    const uint8_t c = src[p];
    if (c == '<') { depth_angle++; p++; continue; }
    if (c == '>') { if (depth_angle > 0) depth_angle--; p++; continue; }
    if (c == '(') { depth_paren++; p++; continue; }
    if (c == ')') { if (depth_paren > 0) depth_paren--; p++; continue; }
    if (c == '{') { depth_brace++; p++; continue; }
    if (c == '}') { if (depth_brace > 0) depth_brace--; p++; continue; }
    if (c == '[') { depth_bracket++; p++; continue; }
    if (c == ']') { if (depth_bracket > 0) depth_bracket--; p++; continue; }
    if (c == ',' && depth_angle == 0 && depth_paren == 0 && depth_brace == 0 && depth_bracket == 0) {
      expect_name = true;
      p++;
      continue;
    }
    if (expect_name && depth_angle == 0 && depth_paren == 0 && depth_brace == 0 && depth_bracket == 0 && is_id_start(c)) {
      const uint32_t end = scan_ident_end(src, lim, p);
      /* Skip variance/const modifiers (`const`, `in`, `out`) before the parameter name. */
      const uint32_t len = end - p;
      if ((len == 5U && memcmp(src + p, "const", 5) == 0) ||
          (len == 2U && memcmp(src + p, "in", 2) == 0) ||
          (len == 3U && memcmp(src + p, "out", 3) == 0)) {
        const uint32_t after = skip_ws(src, lim, end);
        if (after < lim && is_id_start(src[after])) {
          p = after;
          continue;
        }
      }
      if (!set_insert(tparams_set, p, len)) return false;
      expect_name = false;
      p = end;
      continue;
    }
    p++;
  }
  return !tparams_set->oom;
}

/*
 * Conservatively validates that an interface or object type literal body `{ ... }` has explicit
 * type annotations on every member (no unannotated `x;` or `f(y);` which fail isolatedDeclarations
 * with TS9011/TS9013). Declines on nested `{ ... }` members without explicit colons or on
 * unannotated parameters inside method/call signatures.
 */
static bool validate_type_body_annotated(const uint8_t *src, uint32_t body_start, uint32_t body_end) {
  uint32_t p = body_start;
  while (p < body_end) {
    const int64_t t = skip_trivia(src, body_end, p);
    if (t < 0) return false;
    p = (uint32_t)t;
    if (p >= body_end) break;
    if (src[p] == ';' || src[p] == ',') { p++; continue; }

    /* Scan one member until top-level `;`, `,`, or end of body. */
    uint32_t paren = 0, brace = 0, bracket = 0, angle = 0;
    bool saw_colon = false;
    bool saw_paren = false;
    uint32_t paren_open = 0, paren_close = 0;
    uint32_t i = p;
    for (; i < body_end; ) {
#ifdef TMT_DTS_USE_SIMD
      while (body_end - i >= 16U) {
        const unsigned run = dts_simd_struct_run(src + i);
        i += run;
        if (run < 16U) break;
      }
      if (i >= body_end) break;
#endif
      const uint8_t c = src[i];
      if (c == '/' && i + 1U < body_end) {
        if (src[i + 1U] == '/') {
          i += 2U;
          while (i < body_end && src[i] != '\n' && src[i] != '\r') i++;
          continue;
        }
        if (src[i + 1U] == '*') {
          uint32_t next = i;
          if (!skip_block_comment(src, body_end, &next, NULL)) return false;
          i = next;
          continue;
        }
      }
      if (c == '"' || c == '\'') {
        const int64_t end = skip_string(src, body_end, i);
        if (end < 0) return false;
        i = (uint32_t)end;
        continue;
      }
      if (c == '`') return false;
      if (paren == 0 && brace == 0 && bracket == 0 && angle == 0) {
        if (c == ';' || c == ',') { i++; break; }
        if (c == ':') saw_colon = true;
        if (c == '(' && !saw_colon && !saw_paren) {
          saw_paren = true;
          paren_open = i;
        }
      }
      if (c == '(') paren++;
      else if (c == ')') {
        if (paren == 0) return false;
        paren--;
        if (paren == 0 && saw_paren && paren_close == 0) paren_close = i;
      }
      else if (c == '{') {
        /* Recursively validate nested object type literals `{ ... }` when inside a type value. */
        const int64_t nb = skip_balanced(src, body_end, i, '{', '}');
        if (nb < 0) return false;
        if (!validate_type_body_annotated(src, i + 1U, (uint32_t)nb - 1U)) return false;
        i = (uint32_t)nb;
        continue;
      }
      else if (c == '}') return false;
      else if (c == '[') {
        if (paren == 0 && brace == 0 && bracket == 0 && angle == 0 && !saw_colon) {
          /* Computed property `[expr]: T` or index signature `[k: string]: T`.
           * Only allow index signature (`:` inside `[...]`); decline computed keys (TS9014 risk). */
          const int64_t nb = skip_balanced(src, body_end, i, '[', ']');
          if (nb < 0) return false;
          bool has_index_colon = false;
          for (uint32_t k = i + 1U; k + 1U < (uint32_t)nb; k++) {
            if (src[k] == '(' || src[k] == ')') return false;
            if (src[k] == ':') has_index_colon = true;
          }
          if (!has_index_colon) return false;
          i = (uint32_t)nb;
          continue;
        }
        bracket++;
      }
      else if (c == ']') { if (bracket == 0) return false; bracket--; }
      else if (c == '<') angle++;
      else if (c == '>') { if (angle > 0) angle--; }
      i++;
    }
    if (paren != 0 || brace != 0 || bracket != 0 || angle != 0) return false;
    if (!saw_colon) return false;
    if (saw_paren && paren_close > paren_open + 1U) {
      /* Method/call signature in interface: verify every parameter has an explicit `:` annotation (zero malloc). */
      if (!format_params(src, paren_open + 1U, paren_close, false, NULL, NULL, NULL)) return false;
    }
    p = i;
  }
  return true;
}

/* Validates that any `{ ... }` object type literal inside a `type Alias = ...;` is fully annotated. */
static bool validate_type_expr_annotated(const uint8_t *src, uint32_t start, uint32_t end) {
  for (uint32_t i = start; i < end; i++) {
    const uint8_t c = src[i];
    if (c == '/' && i + 1U < end) {
      if (src[i + 1U] == '/') {
        i += 2U;
        while (i < end && src[i] != '\n' && src[i] != '\r') i++;
        continue;
      }
      if (src[i + 1U] == '*') {
        uint32_t next = i;
        if (!skip_block_comment(src, end, &next, NULL)) return false;
        i = next - 1U;
        continue;
      }
    }
    if (c == '"' || c == '\'') {
      const int64_t se = skip_string(src, end, i);
      if (se < 0) return false;
      i = (uint32_t)se - 1U;
      continue;
    }
    if (c == '`') return false;
    if (c == '{') {
      const int64_t nb = skip_balanced(src, end, i, '{', '}');
      if (nb < 0) return false;
      if (!validate_type_body_annotated(src, i + 1U, (uint32_t)nb - 1U)) return false;
      i = (uint32_t)nb - 1U;
    }
  }
  return true;
}

/* ============================================================================
 * Strict C11 lightweight syntax verifier for skipped initializers & function bodies
 * (Allows bypassing V8 CompileModule when every skipped JS region is provably valid JS)
 * ============================================================================ */

/* Validates a simple TypeScript type expression (rejects trailing `|`, `&`, `.`, empty, etc.). */
static bool verify_simple_type(const uint8_t *src, uint32_t start, uint32_t end, uint32_t depth);

static bool verify_simple_type_atom(const uint8_t *src, uint32_t *pos_io, uint32_t end, uint32_t depth) {
  if (depth > 16U) return false;
  int64_t p64 = skip_trivia(src, end, *pos_io);
  if (p64 < 0 || (uint32_t)p64 >= end) return false;
  uint32_t p = (uint32_t)p64;
  uint8_t c = src[p];

  /* Optional prefix `readonly`, `keyof`, `typeof`, `unique` */
  if (match_kw(src, end, p, "readonly", 8)) { p += 8; return verify_simple_type_atom(src, &p, end, depth + 1U) ? (*pos_io = p, true) : false; }
  if (match_kw(src, end, p, "keyof", 5)) { p += 5; return verify_simple_type_atom(src, &p, end, depth + 1U) ? (*pos_io = p, true) : false; }
  if (match_kw(src, end, p, "typeof", 6)) {
    p64 = skip_trivia(src, end, p + 6U);
    if (p64 < 0 || (uint32_t)p64 >= end || !is_id_start(src[p64])) return false;
    p = scan_ident_end(src, end, (uint32_t)p64);
    while (p < end) {
      int64_t np = skip_trivia(src, end, p);
      if (np < 0 || (uint32_t)np >= end || src[np] != '.') break;
      int64_t idp = skip_trivia(src, end, (uint32_t)np + 1U);
      if (idp < 0 || (uint32_t)idp >= end || !is_id_start(src[idp])) return false;
      p = scan_ident_end(src, end, (uint32_t)idp);
    }
    *pos_io = p;
    return true;
  }

  if (is_id_start(c)) {
    p = scan_ident_end(src, end, p);
    /* Qualified name `A.B.C` */
    while (p < end) {
      int64_t np = skip_trivia(src, end, p);
      if (np < 0 || (uint32_t)np >= end || src[np] != '.') break;
      int64_t idp = skip_trivia(src, end, (uint32_t)np + 1U);
      if (idp < 0 || (uint32_t)idp >= end || !is_id_start(src[idp])) return false;
      p = scan_ident_end(src, end, (uint32_t)idp);
    }
    /* Optional generic type arguments `<T, U>` */
    int64_t np = skip_trivia(src, end, p);
    if (np > 0 && (uint32_t)np < end && src[np] == '<') {
      int64_t close = skip_balanced(src, end, (uint32_t)np, '<', '>');
      if (close < 0) return false;
      uint32_t ap = (uint32_t)np + 1U;
      const uint32_t alim = (uint32_t)close - 1U;
      bool any = false;
      while (ap < alim) {
        int64_t nt = skip_trivia(src, alim, ap);
        if (nt < 0) return false;
        ap = (uint32_t)nt;
        if (ap >= alim) break;
        /* Find top-level comma within `<...>` */
        uint32_t ep = ap, da = 0, dp = 0, db = 0, dk = 0;
        while (ep < alim) {
          uint8_t ec = src[ep];
          if (ec == '=' && ep + 1U < alim && src[ep + 1U] == '>') { ep += 2U; continue; }
          if (ec == '<') da++; else if (ec == '>') { if (da > 0) da--; }
          else if (ec == '(') dp++; else if (ec == ')') { if (!dp) return false; dp--; }
          else if (ec == '{') db++; else if (ec == '}') { if (!db) return false; db--; }
          else if (ec == '[') dk++; else if (ec == ']') { if (!dk) return false; dk--; }
          else if (ec == ',' && da == 0 && dp == 0 && db == 0 && dk == 0) break;
          ep++;
        }
        if (!verify_simple_type(src, ap, ep, depth + 1U)) return false;
        any = true;
        ap = (ep < alim) ? ep + 1U : alim;
      }
      if (!any) return false;
      p = (uint32_t)close;
    }
  } else if (c == '"' || c == '\'') {
    int64_t se = skip_string(src, end, p);
    if (se < 0) return false;
    p = (uint32_t)se;
  } else if (c == '-' || (c >= '0' && c <= '9')) {
    if (c == '-') { p++; if (p >= end || src[p] < '0' || src[p] > '9') return false; }
    while (p < end && src[p] >= '0' && src[p] <= '9') p++;
    if (p < end && src[p] == '.') { p++; while (p < end && src[p] >= '0' && src[p] <= '9') p++; }
  } else if (c == '[') {
    int64_t close = skip_balanced(src, end, p, '[', ']');
    if (close < 0) return false;
    uint32_t ap = p + 1U;
    const uint32_t alim = (uint32_t)close - 1U;
    while (ap < alim) {
      int64_t nt = skip_trivia(src, alim, ap);
      if (nt < 0) return false;
      ap = (uint32_t)nt;
      if (ap >= alim) break;
      if (alim - ap >= 3U && src[ap] == '.' && src[ap + 1U] == '.' && src[ap + 2U] == '.') ap += 3U;
      int64_t ep = find_top_comma(src, ap, alim);
      if (ep < 0 || !verify_simple_type(src, ap, (uint32_t)ep, depth + 1U)) return false;
      ap = ((uint32_t)ep < alim) ? (uint32_t)ep + 1U : alim;
    }
    p = (uint32_t)close;
  } else if (c == '(') {
    int64_t close = skip_balanced(src, end, p, '(', ')');
    if (close < 0) return false;
    int64_t after = skip_trivia(src, end, (uint32_t)close);
    if (after > 0 && (uint32_t)after + 1U < end && src[after] == '=' && src[after + 1U] == '>') {
      /* Function type `(params) => ReturnType` */
      p = (uint32_t)after + 2U;
      if (!verify_simple_type(src, p, end, depth + 1U)) return false;
      *pos_io = end;
      return true;
    }
    if (!verify_simple_type(src, p + 1U, (uint32_t)close - 1U, depth + 1U)) return false;
    p = (uint32_t)close;
  } else if (c == '{') {
    int64_t close = skip_balanced(src, end, p, '{', '}');
    if (close < 0) return false;
    p = (uint32_t)close;
  } else {
    return false;
  }

  /* Postfix `[]` array suffixes */
  for (;;) {
    int64_t np = skip_trivia(src, end, p);
    if (np < 0 || (uint32_t)np + 1U >= end) break;
    if (src[np] == '[' && src[np + 1U] == ']') {
      p = (uint32_t)np + 2U;
      continue;
    }
    break;
  }

  *pos_io = p;
  return true;
}

static bool verify_simple_type(const uint8_t *src, uint32_t start, uint32_t end, uint32_t depth) {
  if (depth > 16U) return false;
  int64_t p64 = skip_trivia(src, end, start);
  if (p64 < 0 || (uint32_t)p64 >= end) return false;
  uint32_t p = (uint32_t)p64;
  /* Optional leading `|` or `&` in union/intersection types */
  if (src[p] == '|' || src[p] == '&') p++;
  if (!verify_simple_type_atom(src, &p, end, depth)) return false;
  for (;;) {
    p64 = skip_trivia(src, end, p);
    if (p64 < 0) return false;
    p = (uint32_t)p64;
    if (p >= end) return true;
    if (src[p] == '|' || src[p] == '&') {
      p++;
      if (!verify_simple_type_atom(src, &p, end, depth + 1U)) return false;
      continue;
    }
    return false;
  }
}

/* Finds the next top-level comma (depth 0 for (), {}, []) in [pos..lim) using SIMD structural skip. */
static int64_t find_top_comma(const uint8_t *src, uint32_t pos, uint32_t lim) {
  uint32_t dp = 0, db = 0, dk = 0;
  uint32_t ep = pos;
  while (ep < lim) {
#ifdef TMT_DTS_USE_SIMD
    while (lim - ep >= 16U) {
      const unsigned run = dts_simd_struct_run(src + ep);
      ep += run;
      if (run < 16U) break;
    }
    if (ep >= lim) break;
#endif
    const uint8_t ec = src[ep];
    if (ec == ',' && dp == 0 && db == 0 && dk == 0) return (int64_t)ep;
    if (ec == '"' || ec == '\'') {
      const int64_t se = skip_string(src, lim, ep);
      if (se < 0) return -1;
      ep = (uint32_t)se;
      continue;
    }
    if (ec == '(') dp++;
    else if (ec == ')') { if (!dp) return -1; dp--; }
    else if (ec == '{') db++;
    else if (ec == '}') { if (!db) return -1; db--; }
    else if (ec == '[') dk++;
    else if (ec == ']') { if (!dk) return -1; dk--; }
    ep++;
  }
  return (dp == 0 && db == 0 && dk == 0) ? (int64_t)lim : -1;
}

static bool verify_simple_expr(const uint8_t *src, uint32_t start, uint32_t end, uint32_t depth, bool allow_await);

static bool verify_simple_primary(const uint8_t *src, uint32_t *pos_io, uint32_t end, uint32_t depth, bool allow_await) {
  if (depth > 16U) return false;
  int64_t p64 = skip_trivia(src, end, *pos_io);
  if (p64 < 0 || (uint32_t)p64 >= end) return false;
  uint32_t p = (uint32_t)p64;
  uint8_t c = src[p];

  /* Optional unary prefix (`-`, `+`, `!`, `~`, `typeof`, `void`, `new`, and `await` only inside async fn) */
  if (c == '-' || c == '+' || c == '!' || c == '~') {
    if (p + 1U < end && (src[p + 1U] == c)) return false; /* decline prefix ++/-- conservatively */
    p++;
    return verify_simple_primary(src, &p, end, depth + 1U, allow_await) ? (*pos_io = p, true) : false;
  }
  if (match_kw(src, end, p, "new", 3) || (allow_await && match_kw(src, end, p, "await", 5)) ||
      match_kw(src, end, p, "typeof", 6) || match_kw(src, end, p, "void", 4)) {
    uint32_t kwl = (c == 'n') ? 3U : (c == 'v') ? 4U : (c == 'a') ? 5U : 6U;
    p += kwl;
    return verify_simple_primary(src, &p, end, depth + 1U, allow_await) ? (*pos_io = p, true) : false;
  }

  if (c == '"' || c == '\'') {
    int64_t se = skip_string(src, end, p);
    if (se < 0) return false;
    p = (uint32_t)se;
  } else if (c == '`') {
    int64_t te = skip_simple_template(src, end, p);
    if (te < 0) return false;
    p = (uint32_t)te;
  } else if (c >= '0' && c <= '9') {
    /* Simple decimal/hex/float literal */
    if (c == '0' && p + 1U < end && (src[p + 1U] == 'x' || src[p + 1U] == 'X')) {
      p += 2U;
      if (p >= end) return false;
      while (p < end && ((src[p] >= '0' && src[p] <= '9') ||
                         (src[p] >= 'a' && src[p] <= 'f') || (src[p] >= 'A' && src[p] <= 'F'))) p++;
    } else {
      if (c == '0' && p + 1U < end && src[p + 1U] >= '0' && src[p + 1U] <= '9') return false;
      while (p < end && src[p] >= '0' && src[p] <= '9') p++;
      if (p < end && src[p] == '.') {
        p++;
        while (p < end && src[p] >= '0' && src[p] <= '9') p++;
      }
    }
    if (p < end && is_id_start(src[p])) return false;
  } else if (is_id_start(c)) {
    uint32_t id_end = scan_ident_end(src, end, p);
    if (id_end < end && src[id_end] >= 0x80U) return false;
    /* Reject keywords that cannot be primary expressions (including `await` outside async). */
    uint32_t ilen = id_end - p;
    if ((ilen == 5 && memcmp(src + p, "await", 5) == 0) ||
        (ilen == 5 && memcmp(src + p, "yield", 5) == 0) ||
        (ilen == 6 && memcmp(src + p, "return", 6) == 0) ||
        (ilen == 6 && memcmp(src + p, "export", 6) == 0) ||
        (ilen == 6 && memcmp(src + p, "import", 6) == 0) ||
        (ilen == 5 && memcmp(src + p, "const", 5) == 0) ||
        (ilen == 3 && memcmp(src + p, "let", 3) == 0) ||
        (ilen == 3 && memcmp(src + p, "var", 3) == 0) ||
        (ilen == 8 && memcmp(src + p, "function", 8) == 0) ||
        (ilen == 5 && memcmp(src + p, "class", 5) == 0)) {
      return false;
    }
    p = id_end;
  } else if (c == '(') {
    int64_t close = skip_balanced(src, end, p, '(', ')');
    if (close < 0) return false;
    if (!verify_simple_expr(src, p + 1U, (uint32_t)close - 1U, depth + 1U, allow_await)) return false;
    p = (uint32_t)close;
  } else if (c == '[') {
    int64_t close = skip_balanced(src, end, p, '[', ']');
    if (close < 0) return false;
    uint32_t ap = p + 1U;
    const uint32_t alim = (uint32_t)close - 1U;
    while (ap < alim) {
      int64_t nt = skip_trivia(src, alim, ap);
      if (nt < 0) return false;
      ap = (uint32_t)nt;
      if (ap >= alim) break;
      const int64_t ep = find_top_comma(src, ap, alim);
      if (ep < 0 || !verify_simple_expr(src, ap, (uint32_t)ep, depth + 1U, allow_await)) return false;
      ap = ((uint32_t)ep < alim) ? (uint32_t)ep + 1U : alim;
    }
    p = (uint32_t)close;
  } else if (c == '{') {
    int64_t close = skip_balanced(src, end, p, '{', '}');
    if (close < 0) return false;
    uint32_t op = p + 1U;
    const uint32_t olim = (uint32_t)close - 1U;
    while (op < olim) {
      int64_t nt = skip_trivia(src, olim, op);
      if (nt < 0) return false;
      op = (uint32_t)nt;
      if (op >= olim) break;
      if (!is_id_start(src[op])) return false;
      op = scan_ident_end(src, olim, op);
      nt = skip_trivia(src, olim, op);
      if (nt < 0) return false;
      op = (uint32_t)nt;
      if (op < olim && src[op] == ':') {
        op++;
        const int64_t ep = find_top_comma(src, op, olim);
        if (ep < 0 || !verify_simple_expr(src, op, (uint32_t)ep, depth + 1U, allow_await)) return false;
        op = ((uint32_t)ep < olim) ? (uint32_t)ep + 1U : olim;
      } else if (op < olim && src[op] == ',') {
        op++;
      } else if (op < olim) {
        return false;
      }
    }
    p = (uint32_t)close;
  } else {
    return false;
  }

  /* Postfix chain: `.prop`, `(args...)`, `[idx]`, `<T>(args...)`, `++`/`--` */
  for (;;) {
    p64 = skip_trivia(src, end, p);
    if (p64 < 0 || (uint32_t)p64 >= end) break;
    uint32_t np = (uint32_t)p64;
    if (src[np] == '.') {
      int64_t idp = skip_trivia(src, end, np + 1U);
      if (idp < 0 || (uint32_t)idp >= end || !is_id_start(src[idp])) return false;
      p = scan_ident_end(src, end, (uint32_t)idp);
      continue;
    }
    if (src[np] == '<') {
      int64_t close = skip_balanced(src, end, np, '<', '>');
      if (close < 0) break;
      int64_t after = skip_trivia(src, end, (uint32_t)close);
      if (after > 0 && (uint32_t)after < end && src[after] == '(') {
        p = (uint32_t)after;
        continue;
      }
      break;
    }
    if (src[np] == '(') {
      int64_t close = skip_balanced(src, end, np, '(', ')');
      if (close < 0) return false;
      uint32_t ap = np + 1U;
      const uint32_t alim = (uint32_t)close - 1U;
      while (ap < alim) {
        int64_t nt = skip_trivia(src, alim, ap);
        if (nt < 0) return false;
        ap = (uint32_t)nt;
        if (ap >= alim) break;
        const int64_t ep = find_top_comma(src, ap, alim);
        if (ep < 0 || !verify_simple_expr(src, ap, (uint32_t)ep, depth + 1U, allow_await)) return false;
        ap = ((uint32_t)ep < alim) ? (uint32_t)ep + 1U : alim;
      }
      p = (uint32_t)close;
      continue;
    }
    if (src[np] == '[') {
      int64_t close = skip_balanced(src, end, np, '[', ']');
      if (close < 0) return false;
      if (!verify_simple_expr(src, np + 1U, (uint32_t)close - 1U, depth + 1U, allow_await)) return false;
      p = (uint32_t)close;
      continue;
    }
    if ((src[np] == '+' && np + 1U < end && src[np + 1U] == '+') ||
        (src[np] == '-' && np + 1U < end && src[np + 1U] == '-')) {
      p = np + 2U;
      break;
    }
    break;
  }

  *pos_io = p;
  return true;
}

static bool verify_simple_expr(const uint8_t *src, uint32_t start, uint32_t end, uint32_t depth, bool allow_await) {
  uint32_t p = start;
  if (!verify_simple_primary(src, &p, end, depth, allow_await)) return false;
  for (;;) {
    int64_t p64 = skip_trivia(src, end, p);
    if (p64 < 0) return false;
    p = (uint32_t)p64;
    if (p >= end) return true;
    const uint8_t c = src[p];
    if (match_kw(src, end, p, "as", 2)) {
      int64_t tp = skip_trivia(src, end, p + 2U);
      if (tp < 0 || (uint32_t)tp >= end || !is_id_start(src[tp])) return false;
      p = scan_ident_end(src, end, (uint32_t)tp);
      continue;
    }
    /* Exact binary operator tokens only (never accept standalone `!` or assignment `=`). */
    uint32_t op_len = 0;
    if (c == '+' || c == '-' || c == '*' || c == '%') {
      /* Reject `++`, `--`, `**`, `+=` etc. conservatively */
      if (p + 1U < end && (src[p + 1U] == '=' || src[p + 1U] == c)) return false;
      op_len = 1U;
    } else if (c == '&' || c == '|' || c == '?') {
      if (p + 1U < end && src[p + 1U] == c && (p + 2U >= end || src[p + 2U] != '=')) op_len = 2U;
      else return false;
    } else if (c == '=' || c == '!') {
      if (p + 2U < end && src[p + 1U] == '=' && src[p + 2U] == '=') op_len = 3U;
      else if (p + 1U < end && src[p + 1U] == '=') op_len = 2U;
      else return false;
    } else if (c == '<' || c == '>') {
      if (p + 1U < end && src[p + 1U] == '=') op_len = 2U;
      else if (p + 1U >= end || src[p + 1U] != c) op_len = 1U;
      else return false;
    } else {
      return false;
    }
    p += op_len;
    if (!verify_simple_primary(src, &p, end, depth + 1U, allow_await)) return false;
  }
}

static bool verify_simple_block(const uint8_t *src, uint32_t open_brace, uint32_t close_brace_end, bool allow_await) {
  uint32_t p = open_brace + 1U;
  const uint32_t lim = close_brace_end - 1U;
  while (p < lim) {
    int64_t t = skip_trivia(src, lim, p);
    if (t < 0) return false;
    p = (uint32_t)t;
    if (p >= lim) return true;
    if (src[p] == ';') { p++; continue; }
    if (match_kw(src, lim, p, "return", 6)) {
      int64_t ep = skip_trivia(src, lim, p + 6U);
      if (ep < 0) return false;
      p = (uint32_t)ep;
      if (p < lim && src[p] == ';') { p++; continue; }
      int64_t se = scan_stmt_end(src, lim, p, false);
      if (se < 0) return false;
      if (!verify_simple_expr(src, p, (uint32_t)se - 1U, 0, allow_await)) return false;
      p = (uint32_t)se;
      continue;
    }
    int64_t se = scan_stmt_end(src, lim, p, false);
    if (se < 0) return false;
    if (!verify_simple_expr(src, p, (uint32_t)se - 1U, 0, allow_await)) return false;
    p = (uint32_t)se;
  }
  return true;
}

/* ============================================================================
 * Exported class declaration emitter (explicitly typed members)
 * ============================================================================ */

static bool emit_class_decl(
  const uint8_t *src,
  uint32_t size,
  uint32_t class_kw_pos,
  bool is_abstract,
  dts_buf_t *decls,
  dts_set_t *tparams_set,
  dts_set_t *seen_values,
  uint32_t *next_pos_out,
  bool *self_verified_io
) {
  int64_t p = skip_trivia(src, size, class_kw_pos + 5U);
  if (p < 0 || (uint32_t)p >= size || !is_id_start(src[p])) return false;
  const uint32_t name_start = (uint32_t)p;
  const uint32_t name_end = scan_ident_end(src, size, name_start);
  if (name_end < size && src[name_end] >= 0x80U) return false;
  if (*self_verified_io && seen_values) {
    if (!set_insert_unique(seen_values, name_start, name_end - name_start)) {
      *self_verified_io = false;
    }
  }

  const int64_t after_name_pos = skip_trivia(src, size, name_end);
  if (after_name_pos > 0 && (uint32_t)after_name_pos < size && src[after_name_pos] == '<') {
    const int64_t tp_end = skip_balanced(src, size, (uint32_t)after_name_pos, '<', '>');
    if (tp_end < 0) return false;
    if (!collect_type_param_names(src, (uint32_t)after_name_pos, (uint32_t)tp_end, tparams_set)) return false;
  }

  const int64_t brace_at = scan_type_end(src, size, name_end, '{', 0);
  if (brace_at < 0 || (uint32_t)brace_at >= size || src[brace_at] != '{') return false;
  const dts_span_t header_tail = trim_span(src, name_end, (uint32_t)brace_at);
  if (span_contains_line_comment(src, header_tail)) return false;
  /* Decline complex heritage expressions like `extends factory()` or `extends foo!.bar` (TS9021). */
  for (uint32_t hi = 0; hi < header_tail.len; hi++) {
    const uint8_t hc = src[header_tail.start + hi];
    if (hc == '(' || hc == ')' || hc == '[' || hc == ']' || hc == '!' || hc == '=' || hc == '?') return false;
  }

  const int64_t body_end = skip_balanced(src, size, (uint32_t)brace_at, '{', '}');
  if (body_end < 0) return false;

  char stack_ctor[256];
  char stack_members[1024];
  dts_buf_t ctor_props;
  dts_buf_t members;
  buf_init_stack(&ctor_props, stack_ctor, sizeof(stack_ctor));
  buf_init_stack(&members, stack_members, sizeof(stack_members));

  bool ok = true;
  uint32_t mp = (uint32_t)brace_at + 1U;
  const uint32_t mlim = (uint32_t)body_end - 1U;

  while (mp < mlim) {
    const int64_t t = skip_trivia(src, mlim, mp);
    if (t < 0) { ok = false; break; }
    mp = (uint32_t)t;
    if (mp >= mlim) break;
    if (src[mp] == ';') { mp++; continue; }
    if (src[mp] == '@' || src[mp] == '#' || src[mp] == '[') { ok = false; break; }

    /* Parse member modifiers. */
    uint8_t vis = 0; /* 0=none, 1=public, 2=protected, 3=private */
    bool m_static = false, m_readonly = false, m_abstract = false, m_async = false;
    bool m_get = false, m_set = false;

    for (;;) {
      const int64_t nt = skip_trivia(src, mlim, mp);
      if (nt < 0) { ok = false; break; }
      mp = (uint32_t)nt;
      if (match_kw(src, mlim, mp, "public", 6) && vis == 0) { vis = 1; mp += 6; }
      else if (match_kw(src, mlim, mp, "protected", 9) && vis == 0) { vis = 2; mp += 9; }
      else if (match_kw(src, mlim, mp, "private", 7) && vis == 0) { vis = 3; mp += 7; }
      else if (match_kw(src, mlim, mp, "static", 6) && !m_static) { m_static = true; mp += 6; }
      else if (match_kw(src, mlim, mp, "readonly", 8) && !m_readonly) { m_readonly = true; mp += 8; }
      else if (match_kw(src, mlim, mp, "abstract", 8) && !m_abstract) { m_abstract = true; mp += 8; }
      else if (match_kw(src, mlim, mp, "async", 5) && !m_async) { m_async = true; mp += 5; }
      else if (match_kw(src, mlim, mp, "override", 8) || match_kw(src, mlim, mp, "declare", 7) ||
               match_kw(src, mlim, mp, "accessor", 8)) {
        ok = false; break;
      } else {
        break;
      }
    }
    if (!ok) break;

    const int64_t ns = skip_trivia(src, mlim, mp);
    if (ns < 0 || (uint32_t)ns >= mlim) { ok = false; break; }
    mp = (uint32_t)ns;
    /* Static initialization block `static { ... }` -> fallback */
    if (src[mp] == '{') { ok = false; break; }

    /* Check `get` / `set` accessor prefix (only if followed by another identifier). */
    if ((match_kw(src, mlim, mp, "get", 3) || match_kw(src, mlim, mp, "set", 3)) && !m_readonly && !m_async) {
      const bool is_get = (src[mp] == 'g');
      const int64_t after_gs = skip_trivia(src, mlim, mp + 3U);
      if (after_gs > 0 && (uint32_t)after_gs < mlim && is_id_start(src[after_gs])) {
        if (is_get) m_get = true; else m_set = true;
        mp = (uint32_t)after_gs;
      }
    }

    if (!is_id_start(src[mp])) { ok = false; break; }
    const uint32_t mname_start = mp;
    const uint32_t mname_end = scan_ident_end(src, mlim, mp);
    if (mname_end < mlim && src[mname_end] >= 0x80U) { ok = false; break; }
    const dts_span_t mname = { mname_start, mname_end - mname_start };
    const bool is_ctor = (!m_static && !m_readonly && !m_abstract && !m_async && !m_get && !m_set &&
                          mname.len == 11U && memcmp(src + mname.start, "constructor", 11) == 0);

    int64_t after_name = skip_trivia(src, mlim, mname_end);
    if (after_name < 0 || (uint32_t)after_name >= mlim) { ok = false; break; }
    mp = (uint32_t)after_name;

    bool m_opt = false;
    if (src[mp] == '?') {
      if (is_ctor || m_get || m_set) { ok = false; break; }
      m_opt = true;
      after_name = skip_trivia(src, mlim, mp + 1U);
      if (after_name < 0 || (uint32_t)after_name >= mlim) { ok = false; break; }
      mp = (uint32_t)after_name;
    } else if (src[mp] == '!') {
      /* Definite assignment assertion `x!: T` -> fallback */
      ok = false; break;
    }

    /* Optional type parameters on method */
    dts_span_t tparams = { 0, 0 };
    if (src[mp] == '<') {
      if (is_ctor || m_get || m_set) { ok = false; break; }
      const int64_t tp_end = skip_balanced(src, mlim, mp, '<', '>');
      if (tp_end < 0) { ok = false; break; }
      if (!collect_type_param_names(src, mp, (uint32_t)tp_end, tparams_set)) { ok = false; break; }
      tparams.start = mp;
      tparams.len = (uint32_t)tp_end - mp;
      after_name = skip_trivia(src, mlim, (uint32_t)tp_end);
      if (after_name < 0 || (uint32_t)after_name >= mlim) { ok = false; break; }
      mp = (uint32_t)after_name;
    }

    if (src[mp] == '(') {
      /* Constructor, method, getter, or setter */
      if (m_readonly) { ok = false; break; }
      const int64_t paren_end = skip_balanced(src, mlim, mp, '(', ')');
      if (paren_end < 0) { ok = false; break; }

      char stack_fp[256];
      char stack_pp[256];
      dts_buf_t fparams;
      dts_buf_t pprops;
      buf_init_stack(&fparams, stack_fp, sizeof(stack_fp));
      buf_init_stack(&pprops, stack_pp, sizeof(stack_pp));
      const bool pok = format_params(src, mp + 1U, (uint32_t)paren_end - 1U, is_ctor,
        &fparams, is_ctor ? &pprops : NULL, self_verified_io);
      if (!pok) {
        buf_free(&fparams);
        buf_free(&pprops);
        ok = false;
        break;
      }

      const int64_t rp = skip_trivia(src, mlim, (uint32_t)paren_end);
      if (rp < 0 || (uint32_t)rp >= mlim) {
        buf_free(&fparams);
        buf_free(&pprops);
        ok = false;
        break;
      }
      mp = (uint32_t)rp;

      if (is_ctor) {
        /* `private constructor(...)` drops parameters in TS .d.ts -> decline conservatively. */
        if (vis == 3 || src[mp] != '{') {
          buf_free(&fparams);
          buf_free(&pprops);
          ok = false;
          break;
        }
        const int64_t cbody_end = skip_balanced(src, mlim, mp, '{', '}');
        if (cbody_end < 0) {
          buf_free(&fparams);
          buf_free(&pprops);
          ok = false;
          break;
        }
        if (*self_verified_io && !verify_simple_block(src, mp, (uint32_t)cbody_end, false)) *self_verified_io = false;
        if (pprops.len > 0) buf_append(&ctor_props, pprops.data, pprops.len);
        buf_append_cstr(&members, "    ");
        if (vis == 2) buf_append_cstr(&members, "protected ");
        else if (vis == 3) buf_append_cstr(&members, "private ");
        buf_append_cstr(&members, "constructor(");
        buf_append(&members, fparams.data, fparams.len);
        buf_append_cstr(&members, ");\n");
        mp = (uint32_t)cbody_end;
      } else if (m_set) {
        if (src[mp] != '{') {
          buf_free(&fparams);
          buf_free(&pprops);
          ok = false;
          break;
        }
        const int64_t sbody_end = skip_balanced(src, mlim, mp, '{', '}');
        if (sbody_end < 0) {
          buf_free(&fparams);
          buf_free(&pprops);
          ok = false;
          break;
        }
        if (*self_verified_io && !verify_simple_block(src, mp, (uint32_t)sbody_end, false)) *self_verified_io = false;
        if (vis == 3) {
          /* Private setters are emitted as `private set name(value);` in TS -> decline conservatively. */
          buf_free(&fparams);
          buf_free(&pprops);
          ok = false;
          break;
        }
        buf_append_cstr(&members, "    ");
        if (vis == 2) buf_append_cstr(&members, "protected ");
        if (m_static) buf_append_cstr(&members, "static ");
        buf_append_cstr(&members, "set ");
        buf_append(&members, (const char *)(src + mname.start), mname.len);
        buf_append_char(&members, '(');
        buf_append(&members, fparams.data, fparams.len);
        buf_append_cstr(&members, ");\n");
        mp = (uint32_t)sbody_end;
      } else {
        /* Regular method or getter: requires explicit return type annotation unless private. */
        if (vis == 3) {
          /* Private methods strip signature in TS (`private m;`) -> decline conservatively. */
          buf_free(&fparams);
          buf_free(&pprops);
          ok = false;
          break;
        }
        if (src[mp] != ':') {
          buf_free(&fparams);
          buf_free(&pprops);
          ok = false;
          break;
        }
        const int64_t ret_start = skip_trivia(src, mlim, mp + 1U);
        if (ret_start < 0 || (uint32_t)ret_start >= mlim) {
          buf_free(&fparams);
          buf_free(&pprops);
          ok = false;
          break;
        }
        const int64_t term = scan_type_end(src, mlim, (uint32_t)ret_start, '{', ';');
        if (term < 0 || (uint32_t)term >= mlim) {
          buf_free(&fparams);
          buf_free(&pprops);
          ok = false;
          break;
        }
        const dts_span_t ret_type = trim_span(src, (uint32_t)ret_start, (uint32_t)term);
        if (ret_type.len == 0 || span_contains_line_comment(src, ret_type)) {
          buf_free(&fparams);
          buf_free(&pprops);
          ok = false;
          break;
        }
        if (*self_verified_io && !verify_simple_type(src, ret_type.start, ret_type.start + ret_type.len, 0)) {
          *self_verified_io = false;
        }
        if (src[term] == '{') {
          if (m_abstract) {
            buf_free(&fparams);
            buf_free(&pprops);
            ok = false;
            break;
          }
          const int64_t mbody_end = skip_balanced(src, mlim, (uint32_t)term, '{', '}');
          if (mbody_end < 0) {
            buf_free(&fparams);
            buf_free(&pprops);
            ok = false;
            break;
          }
          if (*self_verified_io && !verify_simple_block(src, (uint32_t)term, (uint32_t)mbody_end, m_async)) *self_verified_io = false;
          mp = (uint32_t)mbody_end;
        } else {
          /* Semicolon terminator: only allow for abstract methods (not overloads). */
          if (!m_abstract) {
            buf_free(&fparams);
            buf_free(&pprops);
            ok = false;
            break;
          }
          mp = (uint32_t)term + 1U;
        }
        buf_append_cstr(&members, "    ");
        if (vis == 2) buf_append_cstr(&members, "protected ");
        if (m_static) buf_append_cstr(&members, "static ");
        if (m_abstract) buf_append_cstr(&members, "abstract ");
        if (m_get) buf_append_cstr(&members, "get ");
        buf_append(&members, (const char *)(src + mname.start), mname.len);
        if (m_opt) buf_append_char(&members, '?');
        if (tparams.len > 0) buf_append(&members, (const char *)(src + tparams.start), tparams.len);
        buf_append_char(&members, '(');
        buf_append(&members, fparams.data, fparams.len);
        buf_append_cstr(&members, "): ");
        buf_append(&members, (const char *)(src + ret_type.start), ret_type.len);
        buf_append_cstr(&members, ";\n");
      }

      buf_free(&fparams);
      buf_free(&pprops);
    } else if (src[mp] == ':') {
      /* Explicitly-typed class field */
      if (is_ctor || m_async || m_get || m_set || tparams.len > 0) { ok = false; break; }
      /* Decline `private readonly x: T` and `private x?: T` so TS exact modifiers are preserved. */
      if (vis == 3 && (m_readonly || m_opt)) { ok = false; break; }
      const int64_t type_start = skip_trivia(src, mlim, mp + 1U);
      if (type_start < 0 || (uint32_t)type_start >= mlim) { ok = false; break; }
      const int64_t term = scan_type_end_ex(src, mlim, (uint32_t)type_start, '=', ';', true);
      if (term < 0 || (uint32_t)term >= mlim) { ok = false; break; }
      const dts_span_t ftype = trim_span(src, (uint32_t)type_start, (uint32_t)term);
      if (ftype.len == 0 || span_contains_line_comment(src, ftype)) { ok = false; break; }
      if (*self_verified_io && !verify_simple_type(src, ftype.start, ftype.start + ftype.len, 0)) {
        *self_verified_io = false;
      }
      if (src[term] == '=') {
        if (m_abstract) { ok = false; break; }
        const int64_t fend = scan_stmt_end(src, mlim, (uint32_t)term + 1U, true);
        if (fend < 0) { ok = false; break; }
        if (*self_verified_io && !verify_simple_expr(src, (uint32_t)term + 1U, (uint32_t)fend - 1U, 0, false)) *self_verified_io = false;
        mp = (uint32_t)fend;
      } else {
        mp = (uint32_t)term + 1U;
      }
      buf_append_cstr(&members, "    ");
      if (vis == 2) buf_append_cstr(&members, "protected ");
      else if (vis == 3) buf_append_cstr(&members, "private ");
      if (m_static) buf_append_cstr(&members, "static ");
      if (m_abstract) buf_append_cstr(&members, "abstract ");
      if (m_readonly) buf_append_cstr(&members, "readonly ");
      buf_append(&members, (const char *)(src + mname.start), mname.len);
      if (vis == 3) {
        buf_append_cstr(&members, ";\n");
      } else {
        if (m_opt) buf_append_char(&members, '?');
        buf_append_cstr(&members, ": ");
        buf_append(&members, (const char *)(src + ftype.start), ftype.len);
        buf_append_cstr(&members, ";\n");
      }
    } else {
      /* Untyped field -> inference required -> fallback to TypeScript */
      ok = false;
      break;
    }
  }

  ok = ok && !ctor_props.oom && !members.oom;
  if (ok) {
    buf_append_cstr(decls, is_abstract ? "export declare abstract class " : "export declare class ");
    buf_append(decls, (const char *)(src + name_start), name_end - name_start);
    if (header_tail.len > 0) {
      if (src[header_tail.start] != '<') buf_append_char(decls, ' ');
      buf_append(decls, (const char *)(src + header_tail.start), header_tail.len);
    }
    buf_append_cstr(decls, " {\n");
    if (ctor_props.len > 0) buf_append(decls, ctor_props.data, ctor_props.len);
    buf_append(decls, members.data, members.len);
    buf_append_cstr(decls, "}\n");
    if (decls->oom) ok = false;
    else *next_pos_out = (uint32_t)body_end;
  }

  buf_free(&ctor_props);
  buf_free(&members);
  return ok;
}

/* ============================================================================
 * Import records & single-pass bloom-filtered target identifier scanner
 * ============================================================================ */

typedef struct {
  dts_span_t raw;
  dts_span_t local;
} dts_imp_item_t;

typedef struct {
  uint8_t kind; /* 0 = named `{ ... }`, 1 = namespace `* as ns`, 2 = default `Def` */
  bool is_type;
  dts_span_t spec;
  dts_span_t single_local; /* for kind 1 or 2 */
  uint32_t item_offset;
  uint32_t item_count;
} dts_imp_t;

enum {
  TGT_F_USED = 1U,
  TGT_F_UNSAFE = 2U, /* shadowed in <T> / infer, property/param key, or inside string literal */
};

typedef struct {
  dts_span_t span;
  uint32_t hash;
  uint8_t flags;
} dts_tgt_slot_t;

typedef struct {
  const uint8_t *src;
  dts_tgt_slot_t *slots;
  uint32_t cap;
  uint64_t first_mask;
  uint64_t second_mask;
  uint64_t len_mask;
  bool has_comment;
  bool ok;
  dts_tgt_slot_t stack_slots[64];
} dts_tgt_table_t;

static void tgt_table_init(dts_tgt_table_t *t, const uint8_t *src, uint32_t expected_entries) {
  t->src = src;
  t->first_mask = 0;
  t->second_mask = 0;
  t->len_mask = 0;
  t->has_comment = false;
  uint32_t cap = 64U;
  while (cap < expected_entries * 2U + 4U && cap < (1U << 24)) cap *= 2U;
  t->cap = cap;
  if (cap <= 64U) {
    memset(t->stack_slots, 0, sizeof(t->stack_slots));
    t->slots = t->stack_slots;
    t->ok = true;
  } else {
    t->slots = (dts_tgt_slot_t *)calloc(cap, sizeof(dts_tgt_slot_t));
    t->ok = (t->slots != NULL);
  }
}

static void tgt_table_free(dts_tgt_table_t *t) {
  if (t->slots && t->slots != t->stack_slots) free(t->slots);
  t->slots = NULL;
}

static void tgt_table_add(dts_tgt_table_t *t, uint32_t start, uint32_t len) {
  if (!t->ok || len == 0) return;
  t->first_mask |= (1ULL << (t->src[start] & 63U));
  t->second_mask |= (len > 1U ? (1ULL << (t->src[start + 1U] & 63U)) : 1ULL);
  t->len_mask |= (len < 64U ? (1ULL << len) : (1ULL << 63U));
  const uint32_t h = fnv1a(t->src + start, len);
  const uint32_t mask = t->cap - 1U;
  uint32_t idx = h & mask;
  while (t->slots[idx].hash) {
    if (t->slots[idx].hash == h && t->slots[idx].span.len == len &&
        memcmp(t->src + t->slots[idx].span.start, t->src + start, len) == 0) {
      return;
    }
    idx = (idx + 1U) & mask;
  }
  t->slots[idx].hash = h;
  t->slots[idx].span.start = start;
  t->slots[idx].span.len = len;
  t->slots[idx].flags = 0;
}

static inline dts_tgt_slot_t *tgt_table_find(dts_tgt_table_t *t, const uint8_t *bytes, uint32_t len) {
  if (len == 0) return NULL;
  if (!(t->first_mask & (1ULL << (bytes[0] & 63U)))) return NULL;
  const uint64_t sbit = (len > 1U) ? (1ULL << (bytes[1] & 63U)) : 1ULL;
  if (!(t->second_mask & sbit)) return NULL;
  const uint64_t lbit = (len < 64U) ? (1ULL << len) : (1ULL << 63U);
  if (!(t->len_mask & lbit)) return NULL;
  const uint32_t h = fnv1a(bytes, len);
  const uint32_t mask = t->cap - 1U;
  uint32_t idx = h & mask;
  while (t->slots[idx].hash) {
    if (t->slots[idx].hash == h && t->slots[idx].span.len == len &&
        memcmp(t->src + t->slots[idx].span.start, bytes, len) == 0) {
      return &t->slots[idx];
    }
    idx = (idx + 1U) & mask;
  }
  return NULL;
}

static void scan_body_targets(const uint8_t *body, uint32_t len, dts_tgt_table_t *t) {
  const uint64_t fmask = t->first_mask;
  const uint64_t smask = t->second_mask;
  const uint64_t lmask = t->len_mask;

  /* Build a 256-byte trigger LUT: only stop at target-start letters, 'i' (infer), '/', quotes, '<', '>'. */
  uint8_t stop_lut[256];
  memset(stop_lut, 0, sizeof(stop_lut));
  stop_lut['/'] = 1;
  stop_lut['`'] = 1;
  stop_lut['"'] = 1;
  stop_lut['\''] = 1;
  stop_lut['<'] = 1;
  stop_lut['>'] = 1;
  stop_lut['i'] = 1;
  const uint64_t id_mask = fmask;
  if (id_mask & (1ULL << ('$' & 63U))) stop_lut['$'] = 1;
  if (id_mask & (1ULL << ('_' & 63U))) stop_lut['_'] = 1;
  for (uint32_t ch = 'A'; ch <= 'Z'; ch++) {
    if (id_mask & (1ULL << (ch & 63U))) stop_lut[ch] = 1;
  }
  for (uint32_t ch = 'a'; ch <= 'z'; ch++) {
    if (id_mask & (1ULL << (ch & 63U))) stop_lut[ch] = 1;
  }

  uint32_t fn_tparam_depth = 0;
  uint32_t i = 0;
  while (i < len) {
    while (i + 4U <= len &&
           !stop_lut[body[i]] && !stop_lut[body[i + 1U]] &&
           !stop_lut[body[i + 2U]] && !stop_lut[body[i + 3U]]) {
      i += 4U;
    }
    while (i < len && !stop_lut[body[i]]) i++;
    if (i >= len) break;

    const uint8_t c = body[i];
    if (is_id_start(c)) {
      /* Ignore letters in the middle of a longer identifier. */
      if (i > 0 && is_id_part(body[i - 1U])) {
        i++;
        continue;
      }
      const uint32_t st = i;
      i = scan_ident_end(body, len, i);
      const uint32_t id_len = i - st;
      /* Record `infer T` conditional type parameter bindings as unsafe if matching a target. */
      if (c == 'i' && id_len == 5U && memcmp(body + st, "infer", 5) == 0) {
        const uint32_t after_inf = skip_ws(body, len, i);
        if (after_inf < len && is_id_start(body[after_inf])) {
          const uint32_t inf_end = scan_ident_end(body, len, after_inf);
          dts_tgt_slot_t *inf_slot = tgt_table_find(t, body + after_inf, inf_end - after_inf);
          if (inf_slot) inf_slot->flags |= TGT_F_UNSAFE;
        }
      }
      if ((fmask & (1ULL << (c & 63U))) &&
          (lmask & (id_len < 64U ? (1ULL << id_len) : (1ULL << 63U))) &&
          (smask & (id_len > 1U ? (1ULL << (body[st + 1U] & 63U)) : 1ULL))) {
        dts_tgt_slot_t *slot = tgt_table_find(t, body + st, id_len);
        if (slot) {
          const bool prev_is_dot = (st > 0 && body[st - 1U] == '.');
          const bool prev_is_spread = (prev_is_dot && st >= 3U && body[st - 2U] == '.' && body[st - 3U] == '.');
          if (!prev_is_dot || prev_is_spread) {
            slot->flags |= TGT_F_USED;
            if (fn_tparam_depth > 0) slot->flags |= TGT_F_UNSAFE;
            uint32_t j = skip_ws(body, len, i);
            if (j < len && body[j] == '?') j = skip_ws(body, len, j + 1U);
            if (j < len && body[j] == ':') slot->flags |= TGT_F_UNSAFE;
          }
        }
      }
      continue;
    }
    if (c == '/' && i + 1U < len) {
      if (body[i + 1U] == '/') {
        t->has_comment = true;
        i += 2U;
        while (i < len && body[i] != '\n' && body[i] != '\r') i++;
        continue;
      }
      if (body[i + 1U] == '*') {
        t->has_comment = true;
        uint32_t next = i;
        if (!skip_block_comment(body, len, &next, NULL)) { t->ok = false; return; }
        i = next;
        continue;
      }
    }
    if (c == '`') { t->ok = false; return; }
    if (c == '"' || c == '\'') {
      const uint8_t q = c;
      i++;
      while (i < len) {
        const uint8_t sc = body[i];
        if (sc == '\\') { i += 2U; continue; }
        if (sc == q) { i++; break; }
        if (is_id_start(sc)) {
          const uint32_t st = i;
          i = scan_ident_end(body, len, i);
          dts_tgt_slot_t *ss = tgt_table_find(t, body + st, i - st);
          if (ss) ss->flags |= TGT_F_UNSAFE;
          continue;
        }
        i++;
      }
      continue;
    }
    if (c == '<') {
      /* Check if preceded by an identifier token (skipping whitespace backwards). */
      uint32_t p = i;
      while (p > 0 && is_ws(body[p - 1U])) p--;
      bool prev_was_ident = false;
      if (p > 0 && is_id_part(body[p - 1U])) {
        uint32_t s = p;
        while (s > 0 && is_id_part(body[s - 1U])) s--;
        prev_was_ident = is_id_start(body[s]);
      }
      bool is_tparam_list = !prev_was_ident;
      if (!is_tparam_list) {
        /* Fast inline scan for simple `<T>` / `<K, V>` before falling back to skip_balanced. */
        uint32_t k = i + 1U;
        uint32_t d = 1U;
        bool need_fallback = false;
        while (k < len && d > 0) {
          const uint8_t kc = body[k];
          if (kc == '>') { d--; k++; continue; }
          if (kc == '<') { d++; k++; continue; }
          if (kc == '/' || kc == '"' || kc == '\'' || kc == '`') { need_fallback = true; break; }
          k++;
        }
        int64_t close = need_fallback ? skip_balanced(body, len, i, '<', '>') : (d == 0 ? (int64_t)k : -1);
        if (close > 0) {
          const uint32_t after = skip_ws(body, len, (uint32_t)close);
          if (after < len && body[after] == '(') is_tparam_list = true;
        }
      }
      if (is_tparam_list) fn_tparam_depth++;
      i++;
      continue;
    }
    if (c == '>') {
      if (fn_tparam_depth > 0) fn_tparam_depth--;
      i++;
      continue;
    }
    i++;
  }
}

/* ============================================================================
 * Main single-pass isolatedDeclarations `.d.ts` emitter
 * ============================================================================ */

static bool parse_import_stmt(
  const uint8_t *src,
  uint32_t start,
  uint32_t end,
  dts_imp_t **imps_io,
  uint32_t *imp_count_io,
  uint32_t *imp_cap_io,
  dts_imp_item_t **items_io,
  uint32_t *item_count_io,
  uint32_t *item_cap_io
) {
  uint32_t p = skip_ws(src, end, start + 6U); /* after "import" */
  bool is_type = false;
  if (match_kw(src, end, p, "type", 4)) {
    const uint32_t after_t = skip_ws(src, end, p + 4U);
    if (after_t < end && (src[after_t] == '{' || src[after_t] == '*' || is_id_start(src[after_t]))) {
      is_type = true;
      p = after_t;
    }
  }

  dts_imp_t imp;
  memset(&imp, 0, sizeof(imp));
  imp.is_type = is_type;
  imp.item_offset = *item_count_io;

  if (p < end && src[p] == '{') {
    imp.kind = 0;
    const int64_t close = skip_balanced(src, end, p, '{', '}');
    if (close < 0) return false;
    uint32_t ip = p + 1U;
    const uint32_t ilim = (uint32_t)close - 1U;
    while (ip < ilim) {
      ip = skip_ws(src, ilim, ip);
      if (ip >= ilim) break;
      uint32_t comma = ip;
      while (comma < ilim && src[comma] != ',') comma++;
      const dts_span_t part = trim_span(src, ip, comma);
      ip = (comma < ilim) ? comma + 1U : ilim;
      if (part.len == 0) continue;

      uint32_t qp = part.start;
      const uint32_t qlim = part.start + part.len;
      if (match_kw(src, qlim, qp, "type", 4)) {
        const uint32_t after_t = skip_ws(src, qlim, qp + 4U);
        if (after_t < qlim && is_id_start(src[after_t]) && !match_kw(src, qlim, after_t, "as", 2)) {
          qp = after_t;
        }
      }
      if (qp >= qlim || !is_id_start(src[qp])) return false;
      const uint32_t id1_end = scan_ident_end(src, qlim, qp);
      if (id1_end < qlim && src[id1_end] >= 0x80U) return false;
      dts_span_t local = { qp, id1_end - qp };
      qp = skip_ws(src, qlim, id1_end);
      if (qp < qlim) {
        if (!match_kw(src, qlim, qp, "as", 2)) return false;
        qp = skip_ws(src, qlim, qp + 2U);
        if (qp >= qlim || !is_id_start(src[qp])) return false;
        const uint32_t id2_end = scan_ident_end(src, qlim, qp);
        if (id2_end < qlim && src[id2_end] >= 0x80U) return false;
        local.start = qp;
        local.len = id2_end - qp;
        qp = skip_ws(src, qlim, id2_end);
        if (qp != qlim) return false;
      }

      if (*item_count_io == *item_cap_io) {
        const uint32_t next_cap = (*item_cap_io == 0) ? 32U : (*item_cap_io * 2U);
        dts_imp_item_t *ni = (dts_imp_item_t *)realloc(*items_io, next_cap * sizeof(dts_imp_item_t));
        if (!ni) return false;
        *items_io = ni;
        *item_cap_io = next_cap;
      }
      (*items_io)[*item_count_io].raw = part;
      (*items_io)[*item_count_io].local = local;
      (*item_count_io)++;
      imp.item_count++;
    }
    p = skip_ws(src, end, (uint32_t)close);
  } else if (p < end && src[p] == '*') {
    imp.kind = 1;
    p = skip_ws(src, end, p + 1U);
    if (!match_kw(src, end, p, "as", 2)) return false;
    p = skip_ws(src, end, p + 2U);
    if (p >= end || !is_id_start(src[p])) return false;
    const uint32_t id_end = scan_ident_end(src, end, p);
    if (id_end < end && src[id_end] >= 0x80U) return false;
    imp.single_local.start = p;
    imp.single_local.len = id_end - p;
    p = skip_ws(src, end, id_end);
  } else if (p < end && is_id_start(src[p])) {
    imp.kind = 2;
    const uint32_t id_end = scan_ident_end(src, end, p);
    if (id_end < end && src[id_end] >= 0x80U) return false;
    imp.single_local.start = p;
    imp.single_local.len = id_end - p;
    p = skip_ws(src, end, id_end);
    /* Combined default + named (`import Def, { A } from ...`) -> decline conservatively. */
    if (p < end && src[p] == ',') return false;
  } else {
    return false;
  }

  if (!match_kw(src, end, p, "from", 4)) return false;
  p = skip_ws(src, end, p + 4U);
  if (p >= end || (src[p] != '"' && src[p] != '\'')) return false;
  const int64_t spec_end = skip_string(src, end, p);
  if (spec_end < 0) return false;
  imp.spec.start = p;
  imp.spec.len = (uint32_t)spec_end - p;
  p = skip_ws(src, end, (uint32_t)spec_end);
  if (p >= end || src[p] != ';') return false;
  p = skip_ws(src, end, p + 1U);
  if (p != end) return false;

  if (*imp_count_io == *imp_cap_io) {
    const uint32_t next_cap = (*imp_cap_io == 0) ? 16U : (*imp_cap_io * 2U);
    dts_imp_t *ni = (dts_imp_t *)realloc(*imps_io, next_cap * sizeof(dts_imp_t));
    if (!ni) return false;
    *imps_io = ni;
    *imp_cap_io = next_cap;
  }
  (*imps_io)[(*imp_count_io)++] = imp;
  return true;
}

tmt_dts_result_t tmt_emit_dts(const uint8_t *source, uint32_t size, bool is_tsx) {
  tmt_dts_result_t res = { NULL, 0, false, false, false };
  if (is_tsx || size == 0 || size > tmt_dts_size_limit) return res;

  bool is_ascii = true;
  if (!dts_simd_prescan(source, size, &is_ascii)) return res;

  dts_buf_t decls;
  buf_init(&decls, (size_t)size + 256U);
  if (decls.oom) return res;

  dts_imp_t *imps = NULL;
  uint32_t imp_count = 0, imp_cap = 0;
  dts_imp_item_t *imp_items = NULL;
  uint32_t item_count = 0, item_cap = 0;

  dts_span_t *local_names = NULL;
  uint32_t local_count = 0, local_cap = 0;

  dts_set_t tparams_set;
  set_init(&tparams_set, source, 32U);
  dts_set_t seen_values;
  const uint32_t seen_init_cap = (size >= 32768U) ? 1024U : ((size >= 8192U) ? 256U : 32U);
  set_init(&seen_values, source, seen_init_cap);
  if (tparams_set.oom || seen_values.oom) {
    set_free(&tparams_set);
    set_free(&seen_values);
    buf_free(&decls);
    return res;
  }

  bool has_export = false;
  bool self_verified = true;
  bool ok = true;
  uint32_t pos = 0;

  while (pos < size) {
    const int64_t t = skip_trivia(source, size, pos);
    if (t < 0) { ok = false; break; }
    pos = (uint32_t)t;
    if (pos >= size) break;

    /* 1. import statement */
    if (match_kw(source, size, pos, "import", 6)) {
      const int64_t end = scan_stmt_end(source, size, pos, false);
      if (end < 0) { ok = false; break; }
      if (!parse_import_stmt(source, pos, (uint32_t)end,
            &imps, &imp_count, &imp_cap, &imp_items, &item_count, &item_cap)) {
        ok = false;
        break;
      }
      /* Track value-import bindings in `seen_values` so redeclarations fall back to V8/TS. */
      if (self_verified && imp_count > 0) {
        const dts_imp_t *li = &imps[imp_count - 1U];
        if (!li->is_type) {
          if (li->kind == 0) {
            for (uint32_t k = 0; k < li->item_count; k++) {
              const dts_imp_item_t *it = &imp_items[li->item_offset + k];
              if (!set_insert_unique(&seen_values, it->local.start, it->local.len)) {
                self_verified = false;
                break;
              }
            }
          } else if (!set_insert_unique(&seen_values, li->single_local.start, li->single_local.len)) {
            self_verified = false;
          }
        }
      }
      pos = (uint32_t)end;
      continue;
    }

    /* 2. export statement */
    if (match_kw(source, size, pos, "export", 6)) {
      has_export = true;
      const int64_t p64 = skip_trivia(source, size, pos + 6U);
      if (p64 < 0 || (uint32_t)p64 >= size) { ok = false; break; }
      const uint32_t p = (uint32_t)p64;

      /* export { ... } [from "..."]; or export * [as X] from "..."; */
      if (source[p] == '{' || source[p] == '*') {
        const int64_t end = scan_stmt_end(source, size, pos, false);
        if (end < 0) { ok = false; break; }
        /* Unbound local `export { X };` requires full binding verification via V8/Pulse. */
        self_verified = false;
        const dts_span_t stmt = trim_span(source, pos, (uint32_t)end);
        buf_append(&decls, (const char *)(source + stmt.start), stmt.len);
        buf_append_char(&decls, '\n');
        pos = (uint32_t)end;
        continue;
      }

      /* export type { ... } [from "..."]; or export type Name<...> = ...; */
      if (match_kw(source, size, p, "type", 4)) {
        const int64_t end = scan_stmt_end(source, size, pos, false);
        if (end < 0) { ok = false; break; }
        const int64_t tname = skip_trivia(source, (uint32_t)end, p + 4U);
        if (tname > 0 && (uint32_t)tname < (uint32_t)end && is_id_start(source[tname])) {
          const uint32_t tn_end = scan_ident_end(source, (uint32_t)end, (uint32_t)tname);
          const int64_t after_tn = skip_trivia(source, (uint32_t)end, tn_end);
          if (after_tn > 0 && (uint32_t)after_tn < (uint32_t)end && source[after_tn] == '<') {
            const int64_t tp_end = skip_balanced(source, (uint32_t)end, (uint32_t)after_tn, '<', '>');
            if (tp_end < 0 || !collect_type_param_names(source, (uint32_t)after_tn, (uint32_t)tp_end, &tparams_set)) {
              ok = false; break;
            }
          }
          if (!validate_type_expr_annotated(source, tn_end, (uint32_t)end)) { ok = false; break; }
          if (self_verified) {
            const int64_t eq = scan_type_end(source, (uint32_t)end, tn_end, '=', ';');
            if (eq < 0 || (uint32_t)eq >= (uint32_t)end || source[eq] != '=' ||
                !verify_simple_type(source, (uint32_t)eq + 1U, (uint32_t)end - 1U, 0)) {
              self_verified = false;
            }
          }
        } else {
          /* `export type { ... }` -> verify bindings via V8/Pulse */
          self_verified = false;
        }
        const dts_span_t stmt = trim_span(source, pos, (uint32_t)end);
        buf_append(&decls, (const char *)(source + stmt.start), stmt.len);
        buf_append_char(&decls, '\n');
        pos = (uint32_t)end;
        continue;
      }

      /* export interface Name<...> { ... } */
      if (match_kw(source, size, p, "interface", 9)) {
        const int64_t ns = skip_trivia(source, size, p + 9U);
        if (ns < 0 || (uint32_t)ns >= size || !is_id_start(source[ns])) { ok = false; break; }
        const uint32_t nend = scan_ident_end(source, size, (uint32_t)ns);
        if (nend < size && source[nend] >= 0x80U) { ok = false; break; }
        const int64_t after_n = skip_trivia(source, size, nend);
        if (after_n > 0 && (uint32_t)after_n < size && source[after_n] == '<') {
          const int64_t tp_end = skip_balanced(source, size, (uint32_t)after_n, '<', '>');
          if (tp_end < 0 || !collect_type_param_names(source, (uint32_t)after_n, (uint32_t)tp_end, &tparams_set)) {
            ok = false; break;
          }
        }
        const int64_t brace_at = scan_type_end(source, size, nend, '{', 0);
        if (brace_at < 0 || (uint32_t)brace_at >= size || source[brace_at] != '{') { ok = false; break; }
        const int64_t body_end = skip_balanced(source, size, (uint32_t)brace_at, '{', '}');
        if (body_end < 0) { ok = false; break; }
        if (!validate_type_body_annotated(source, (uint32_t)brace_at + 1U, (uint32_t)body_end - 1U)) {
          ok = false; break;
        }
        const dts_span_t stmt = trim_span(source, pos, (uint32_t)body_end);
        buf_append(&decls, (const char *)(source + stmt.start), stmt.len);
        buf_append_char(&decls, '\n');
        pos = (uint32_t)body_end;
        continue;
      }

      /* export [const] enum Name { ... } */
      {
        bool is_const_enum = false;
        uint32_t ep = p;
        if (match_kw(source, size, ep, "const", 5)) {
          const int64_t after_c = skip_trivia(source, size, ep + 5U);
          if (after_c > 0 && match_kw(source, size, (uint32_t)after_c, "enum", 4)) {
            is_const_enum = true;
            ep = (uint32_t)after_c;
          }
        }
        if (match_kw(source, size, ep, "enum", 4)) {
          const int64_t ns = skip_trivia(source, size, ep + 4U);
          if (ns < 0 || (uint32_t)ns >= size || !is_id_start(source[ns])) { ok = false; break; }
          const uint32_t nstart = (uint32_t)ns;
          const uint32_t nend = scan_ident_end(source, size, nstart);
          if (nend < size && source[nend] >= 0x80U) { ok = false; break; }
          const int64_t brace_at = skip_trivia(source, size, nend);
          if (brace_at < 0 || (uint32_t)brace_at >= size || source[brace_at] != '{') { ok = false; break; }
          const int64_t body_end = skip_balanced(source, size, (uint32_t)brace_at, '{', '}');
          if (body_end < 0) { ok = false; break; }
          if (!validate_enum_body(source, (uint32_t)brace_at + 1U, (uint32_t)body_end - 1U)) {
            ok = false; break;
          }
          if (self_verified) {
            if (!set_insert_unique(&seen_values, nstart, nend - nstart)) {
              self_verified = false;
            }
          }
          buf_append_cstr(&decls, is_const_enum ? "export declare const enum " : "export declare enum ");
          buf_append(&decls, (const char *)(source + nstart), nend - nstart);
          buf_append_char(&decls, ' ');
          buf_append(&decls, (const char *)(source + brace_at), (uint32_t)body_end - (uint32_t)brace_at);
          buf_append_char(&decls, '\n');
          pos = (uint32_t)body_end;
          continue;
        }
      }

      /* export const|let|var name: Type = expr; */
      if (match_kw(source, size, p, "const", 5) ||
          match_kw(source, size, p, "let", 3) ||
          match_kw(source, size, p, "var", 3)) {
        const uint32_t kw_len = (source[p] == 'c') ? 5U : 3U;
        const int64_t ns = skip_trivia(source, size, p + kw_len);
        if (ns < 0 || (uint32_t)ns >= size || !is_id_start(source[ns])) { ok = false; break; }
        const uint32_t nstart = (uint32_t)ns;
        const uint32_t nend = scan_ident_end(source, size, nstart);
        if (nend < size && source[nend] >= 0x80U) { ok = false; break; }
        const int64_t colon = skip_trivia(source, size, nend);
        if (colon < 0 || (uint32_t)colon >= size || source[colon] != ':') { ok = false; break; }
        const int64_t tstart = skip_trivia(source, size, (uint32_t)colon + 1U);
        if (tstart < 0 || (uint32_t)tstart >= size) { ok = false; break; }
        const int64_t eq_at = scan_type_end(source, size, (uint32_t)tstart, '=', ';');
        if (eq_at < 0 || (uint32_t)eq_at >= size || source[eq_at] != '=') { ok = false; break; }
        const dts_span_t type_span = trim_span(source, (uint32_t)tstart, (uint32_t)eq_at);
        if (type_span.len == 0 || span_contains_line_comment(source, type_span)) { ok = false; break; }
        const int64_t end = scan_stmt_end(source, size, (uint32_t)eq_at + 1U, true);
        if (end < 0) { ok = false; break; }
        if (self_verified) {
          if (!set_insert_unique(&seen_values, nstart, nend - nstart) ||
              !verify_simple_type(source, type_span.start, type_span.start + type_span.len, 0) ||
              !verify_simple_expr(source, (uint32_t)eq_at + 1U, (uint32_t)end - 1U, 0, false)) {
            self_verified = false;
          }
        }
        buf_append_cstr(&decls, "export declare ");
        buf_append(&decls, (const char *)(source + p), kw_len);
        buf_append_char(&decls, ' ');
        buf_append(&decls, (const char *)(source + nstart), nend - nstart);
        buf_append_cstr(&decls, ": ");
        buf_append(&decls, (const char *)(source + type_span.start), type_span.len);
        buf_append_cstr(&decls, ";\n");
        pos = (uint32_t)end;
        continue;
      }

      /* export [async] function name<...>(params): Ret { ... } */
      {
        bool is_async_fn = false;
        uint32_t fp = p;
        if (match_kw(source, size, fp, "async", 5)) {
          const int64_t after_a = skip_trivia(source, size, fp + 5U);
          if (after_a > 0 && match_kw(source, size, (uint32_t)after_a, "function", 8)) {
            is_async_fn = true;
            fp = (uint32_t)after_a;
          }
        }
        if (match_kw(source, size, fp, "function", 8)) {
          const int64_t ns = skip_trivia(source, size, fp + 8U);
          if (ns < 0 || (uint32_t)ns >= size || !is_id_start(source[ns])) { ok = false; break; }
          const uint32_t nstart = (uint32_t)ns;
          const uint32_t nend = scan_ident_end(source, size, nstart);
          if (nend < size && source[nend] >= 0x80U) { ok = false; break; }
          int64_t cur = skip_trivia(source, size, nend);
          if (cur < 0 || (uint32_t)cur >= size) { ok = false; break; }

          dts_span_t tparams = { 0, 0 };
          if (source[cur] == '<') {
            const int64_t tp_end = skip_balanced(source, size, (uint32_t)cur, '<', '>');
            if (tp_end < 0 || !collect_type_param_names(source, (uint32_t)cur, (uint32_t)tp_end, &tparams_set)) {
              ok = false; break;
            }
            tparams.start = (uint32_t)cur;
            tparams.len = (uint32_t)tp_end - (uint32_t)cur;
            cur = skip_trivia(source, size, (uint32_t)tp_end);
            if (cur < 0 || (uint32_t)cur >= size) { ok = false; break; }
          }
          if (source[cur] != '(') { ok = false; break; }
          const int64_t paren_end = skip_balanced(source, size, (uint32_t)cur, '(', ')');
          if (paren_end < 0) { ok = false; break; }

          char stack_fp[256];
          dts_buf_t fparams;
          buf_init_stack(&fparams, stack_fp, sizeof(stack_fp));
          if (!format_params(source, (uint32_t)cur + 1U, (uint32_t)paren_end - 1U, false, &fparams, NULL, &self_verified)) {
            buf_free(&fparams);
            ok = false;
            break;
          }

          const int64_t rp = skip_trivia(source, size, (uint32_t)paren_end);
          if (rp < 0 || (uint32_t)rp >= size || source[rp] != ':') {
            buf_free(&fparams);
            ok = false;
            break;
          }
          const int64_t ret_start = skip_trivia(source, size, (uint32_t)rp + 1U);
          if (ret_start < 0 || (uint32_t)ret_start >= size) {
            buf_free(&fparams);
            ok = false;
            break;
          }
          const int64_t brace_at = scan_type_end(source, size, (uint32_t)ret_start, '{', ';');
          if (brace_at < 0 || (uint32_t)brace_at >= size || source[brace_at] != '{') {
            buf_free(&fparams);
            ok = false;
            break;
          }
          const dts_span_t ret_type = trim_span(source, (uint32_t)ret_start, (uint32_t)brace_at);
          if (ret_type.len == 0 || span_contains_line_comment(source, ret_type)) {
            buf_free(&fparams);
            ok = false;
            break;
          }
          const int64_t body_end = skip_balanced(source, size, (uint32_t)brace_at, '{', '}');
          if (body_end < 0) {
            buf_free(&fparams);
            ok = false;
            break;
          }
          if (self_verified) {
            if (!set_insert_unique(&seen_values, nstart, nend - nstart) ||
                !verify_simple_type(source, ret_type.start, ret_type.start + ret_type.len, 0) ||
                !verify_simple_block(source, (uint32_t)brace_at, (uint32_t)body_end, is_async_fn)) {
              self_verified = false;
            }
          }
          buf_append_cstr(&decls, "export declare function ");
          buf_append(&decls, (const char *)(source + nstart), nend - nstart);
          if (tparams.len > 0) buf_append(&decls, (const char *)(source + tparams.start), tparams.len);
          buf_append_char(&decls, '(');
          buf_append(&decls, fparams.data, fparams.len);
          buf_append_cstr(&decls, "): ");
          buf_append(&decls, (const char *)(source + ret_type.start), ret_type.len);
          buf_append_cstr(&decls, ";\n");
          buf_free(&fparams);
          pos = (uint32_t)body_end;
          continue;
        }
      }

      /* export [abstract] class Name<...> [extends ...] [implements ...] { ... } */
      {
        bool is_abs = false;
        uint32_t cp = p;
        if (match_kw(source, size, cp, "abstract", 8)) {
          const int64_t after_abs = skip_trivia(source, size, cp + 8U);
          if (after_abs > 0 && match_kw(source, size, (uint32_t)after_abs, "class", 5)) {
            is_abs = true;
            cp = (uint32_t)after_abs;
          }
        }
        if (match_kw(source, size, cp, "class", 5)) {
          uint32_t next_pos = 0;
          if (!emit_class_decl(source, size, cp, is_abs, &decls, &tparams_set, &seen_values, &next_pos, &self_verified)) {
            ok = false;
            break;
          }
          pos = next_pos;
          continue;
        }
      }

      /* Unsupported export form (export default, export namespace, etc.) -> fallback */
      ok = false;
      break;
    }

    /* 3. Non-exported top-level declarations (const/let/var/function): skip if unreferenced. */
    if (match_kw(source, size, pos, "const", 5) ||
        match_kw(source, size, pos, "let", 3) ||
        match_kw(source, size, pos, "var", 3)) {
      const uint32_t kw_len = (source[pos] == 'c') ? 5U : 3U;
      const int64_t ns = skip_trivia(source, size, pos + kw_len);
      if (ns < 0 || (uint32_t)ns >= size || !is_id_start(source[ns])) { ok = false; break; }
      /* Local `const enum E { ... }` may be referenced as a type -> decline to TypeScript. */
      if (kw_len == 5U && match_kw(source, size, (uint32_t)ns, "enum", 4)) { ok = false; break; }
      const uint32_t nstart = (uint32_t)ns;
      const uint32_t nend = scan_ident_end(source, size, nstart);
      if (nend < size && source[nend] >= 0x80U) { ok = false; break; }
      const int64_t end = scan_stmt_end(source, size, pos, true);
      if (end < 0) { ok = false; break; }
      if (self_verified) {
        const int64_t eq = scan_type_end(source, (uint32_t)end, nend, '=', ';');
        if (eq < 0 || (uint32_t)eq >= (uint32_t)end || source[eq] != '=' ||
            !set_insert_unique(&seen_values, nstart, nend - nstart) ||
            !verify_simple_expr(source, (uint32_t)eq + 1U, (uint32_t)end - 1U, 0, false)) {
          self_verified = false;
        }
      }
      if (local_count == local_cap) {
        const uint32_t nc = local_cap == 0 ? 32U : local_cap * 2U;
        dts_span_t *nl = (dts_span_t *)realloc(local_names, nc * sizeof(dts_span_t));
        if (!nl) { ok = false; break; }
        local_names = nl;
        local_cap = nc;
      }
      local_names[local_count].start = nstart;
      local_names[local_count].len = nend - nstart;
      local_count++;
      pos = (uint32_t)end;
      continue;
    }

    {
      bool is_async_local = false;
      uint32_t fp = pos;
      if (match_kw(source, size, fp, "async", 5)) {
        const int64_t after_a = skip_trivia(source, size, fp + 5U);
        if (after_a > 0 && match_kw(source, size, (uint32_t)after_a, "function", 8)) {
          is_async_local = true;
          fp = (uint32_t)after_a;
        }
      }
      if (match_kw(source, size, fp, "function", 8)) {
        const int64_t ns = skip_trivia(source, size, fp + 8U);
        if (ns < 0 || (uint32_t)ns >= size || !is_id_start(source[ns])) { ok = false; break; }
        const uint32_t nstart = (uint32_t)ns;
        const uint32_t nend = scan_ident_end(source, size, nstart);
        if (nend < size && source[nend] >= 0x80U) { ok = false; break; }
        /* Find opening `{` safely using scan_type_end from after `(`. */
        int64_t cur = skip_trivia(source, size, nend);
        if (cur < 0 || (uint32_t)cur >= size) { ok = false; break; }
        if (source[cur] == '<') {
          const int64_t tp_end = skip_balanced(source, size, (uint32_t)cur, '<', '>');
          if (tp_end < 0) { ok = false; break; }
          cur = skip_trivia(source, size, (uint32_t)tp_end);
          if (cur < 0 || (uint32_t)cur >= size) { ok = false; break; }
        }
        if (source[cur] != '(') { ok = false; break; }
        const int64_t paren_end = skip_balanced(source, size, (uint32_t)cur, '(', ')');
        if (paren_end < 0) { ok = false; break; }
        const int64_t brace_at = scan_type_end(source, size, (uint32_t)paren_end, '{', ';');
        if (brace_at < 0 || (uint32_t)brace_at >= size || source[brace_at] != '{') { ok = false; break; }
        const int64_t body_end = skip_balanced(source, size, (uint32_t)brace_at, '{', '}');
        if (body_end < 0) { ok = false; break; }
        if (self_verified) {
          if (!set_insert_unique(&seen_values, nstart, nend - nstart) ||
              !verify_simple_block(source, (uint32_t)brace_at, (uint32_t)body_end, is_async_local)) {
            self_verified = false;
          }
        }
        if (local_count == local_cap) {
          const uint32_t nc = local_cap == 0 ? 32U : local_cap * 2U;
          dts_span_t *nl = (dts_span_t *)realloc(local_names, nc * sizeof(dts_span_t));
          if (!nl) { ok = false; break; }
          local_names = nl;
          local_cap = nc;
        }
        local_names[local_count].start = nstart;
        local_names[local_count].len = nend - nstart;
        local_count++;
        pos = (uint32_t)body_end;
        continue;
      }
    }

    ok = false;
    break;
  }

  if (ok && (!has_export || decls.oom)) ok = false;

  dts_buf_t final_out;
  memset(&final_out, 0, sizeof(final_out));

  if (ok) {
    if (local_count > 0 || imp_count > 0) {
      dts_tgt_table_t tgt;
      tgt_table_init(&tgt, source, local_count + item_count + imp_count);
      if (!tgt.ok) {
        ok = false;
      } else {
        for (uint32_t i = 0; i < local_count; i++) {
          tgt_table_add(&tgt, local_names[i].start, local_names[i].len);
        }
        for (uint32_t i = 0; i < imp_count; i++) {
          if (imps[i].kind == 0) {
            for (uint32_t k = 0; k < imps[i].item_count; k++) {
              const dts_imp_item_t *it = &imp_items[imps[i].item_offset + k];
              tgt_table_add(&tgt, it->local.start, it->local.len);
            }
          } else {
            tgt_table_add(&tgt, imps[i].single_local.start, imps[i].single_local.len);
          }
        }
        scan_body_targets((const uint8_t *)decls.data, (uint32_t)decls.len, &tgt);
        if (!tgt.ok) ok = false;
      }

      /* Reject if any skipped local name appears unqualified in emitted declarations. */
      if (ok) {
        for (uint32_t i = 0; i < local_count; i++) {
          dts_tgt_slot_t *s = tgt_table_find(&tgt, source + local_names[i].start, local_names[i].len);
          if (s && (s->flags & TGT_F_USED)) {
            ok = false;
            break;
          }
        }
      }

      if (ok && imp_count > 0) {
        buf_init(&final_out, decls.len + 256U);
        if (final_out.oom) ok = false;

        for (uint32_t i = 0; ok && i < imp_count; i++) {
          const dts_imp_t *imp = &imps[i];
          if (imp->kind == 0) {
            uint32_t used_count = 0;
            for (uint32_t k = 0; k < imp->item_count; k++) {
              const dts_imp_item_t *it = &imp_items[imp->item_offset + k];
              dts_tgt_slot_t *s = tgt_table_find(&tgt, source + it->local.start, it->local.len);
              if (s && (s->flags & TGT_F_USED)) {
                if (tgt.has_comment ||
                    (s->flags & TGT_F_UNSAFE) ||
                    set_contains_bytes(&tparams_set, source + it->local.start, it->local.len)) {
                  ok = false;
                  break;
                }
                if (used_count == 0) {
                  buf_append_cstr(&final_out, imp->is_type ? "import type { " : "import { ");
                } else {
                  buf_append_cstr(&final_out, ", ");
                }
                buf_append(&final_out, (const char *)(source + it->raw.start), it->raw.len);
                used_count++;
              }
            }
            if (ok && used_count > 0) {
              buf_append_cstr(&final_out, " } from ");
              buf_append(&final_out, (const char *)(source + imp->spec.start), imp->spec.len);
              buf_append_cstr(&final_out, ";\n");
            }
          } else {
            const dts_span_t loc = imp->single_local;
            dts_tgt_slot_t *s = tgt_table_find(&tgt, source + loc.start, loc.len);
            if (s && (s->flags & TGT_F_USED)) {
              if (tgt.has_comment ||
                  (s->flags & TGT_F_UNSAFE) ||
                  set_contains_bytes(&tparams_set, source + loc.start, loc.len)) {
                ok = false;
                break;
              }
              buf_append_cstr(&final_out, imp->is_type ? "import type " : "import ");
              if (imp->kind == 1) buf_append_cstr(&final_out, "* as ");
              buf_append(&final_out, (const char *)(source + loc.start), loc.len);
              buf_append_cstr(&final_out, " from ");
              buf_append(&final_out, (const char *)(source + imp->spec.start), imp->spec.len);
              buf_append_cstr(&final_out, ";\n");
            }
          }
        }

        if (ok) {
          buf_append(&final_out, decls.data, decls.len);
          if (final_out.oom) ok = false;
        }
      }

      tgt_table_free(&tgt);
    }
  }

  set_free(&tparams_set);
  set_free(&seen_values);
  free(imps);
  free(imp_items);
  free(local_names);

  if (!ok) {
    buf_free(&decls);
    buf_free(&final_out);
    return res;
  }

  res.ascii = is_ascii;
  res.verified = self_verified;
  if (final_out.data != NULL) {
    buf_free(&decls);
    res.data = final_out.data;
    res.len = final_out.len;
    res.ok = true;
  } else {
    res.data = decls.data;
    res.len = decls.len;
    res.ok = true;
  }
  return res;
}
