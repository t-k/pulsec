#include "dts.h"
#include "pal.h"
#if !defined(TMT_SCALAR_SCANS) && ((defined(__aarch64__) && defined(__ARM_NEON)) || (defined(__x86_64__) && defined(__SSE2__)))
#define TMT_DTS_USE_SIMD 1
#endif
#include "tmt_simd_scan.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "dts-verify.h"
#include "fast-strip.h"
#include "utf8.h"

enum { tmt_dts_size_limit = 1048576U };

/* ============================================================================
 * Utilities: UTF-8 validation, growable buffer, and zero-copy span hash set
 * ============================================================================ */

bool tmt_dts_valid_utf8(_array const uint8_t *text, size_t size)
  _requires(text._length == size)
  _ensures(size == 0U ==> return)
  _ensures((size == 1U && text[0] >= 0x80) ==> !return)
  _ensures(_forall(size_t k, k < size ==> text[k] < 0x80) ==> return)
{
  size_t at = 0;
  while (at < size)
    _invariant(_live(at) && at <= size && text._length == size)
    _invariant((size == 1U && text[0] >= 0x80) ==> at == 0U)
    _decreases(size - at)
  {
#ifndef C2PULSE
    /* Fast ASCII skip 8 bytes at a time. */
    while (size - at >= 8) {
      uint64_t w;
      memcpy(&w, text + at, 8);
      if (w & UINT64_C(0x8080808080808080)) break;
      at += 8;
    }
    while (at < size && text[at] < 0x80) at++;
    if (at >= size) break;
#endif
    const size_t step = tmt_utf8_step(text, size, at);
    if (step == 0) return false;
    at += step;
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

static uint32_t fnv1a(_array const uint8_t *s, uint32_t len)
  _requires(s._length >= len)
  _ensures(return != 0U)
{
  uint32_t h = 2166136261U;
  for (uint32_t i = 0; i < len; i++)
    _invariant(_live(i) && _live(h))
    _invariant(i <= len)
    _decreases(len - i)
  {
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

#define DTS_SET_EXPORT_BIT 0x80000000U
#define DTS_SET_LEN_MASK   0x7FFFFFFFU

/* Inserts (start, len) and returns true only if it was NOT already present (and no OOM). */
static bool set_insert_unique_ex(dts_set_t *set, uint32_t start, uint32_t len, bool is_export) {
  if (set->oom || len == 0 || (len & DTS_SET_EXPORT_BIT) != 0) return false;
  if (set->count * 2U >= set->cap) {
    if (!set_grow(set)) return false;
  }
  const uint32_t h = fnv1a(set->base + start, len);
  const uint32_t mask = set->cap - 1U;
  uint32_t idx = h & mask;
  while (set->hashes[idx]) {
    if (set->hashes[idx] == h && (set->slots[idx].len & DTS_SET_LEN_MASK) == len &&
        memcmp(set->base + set->slots[idx].start, set->base + start, len) == 0) {
      return false;
    }
    idx = (idx + 1U) & mask;
  }
  set->hashes[idx] = h;
  set->slots[idx].start = start;
  set->slots[idx].len = len | (is_export ? DTS_SET_EXPORT_BIT : 0U);
  set->count++;
  return true;
}

static inline bool set_insert_unique(dts_set_t *set, uint32_t start, uint32_t len) {
  return set_insert_unique_ex(set, start, len, false);
}

static bool set_contains_bytes(const dts_set_t *set, const uint8_t *bytes, uint32_t len) {
  if (set->oom || set->count == 0 || len == 0) return false;
  const uint32_t h = fnv1a(bytes, len);
  const uint32_t mask = set->cap - 1U;
  uint32_t idx = h & mask;
  while (set->hashes[idx]) {
    if (set->hashes[idx] == h && (set->slots[idx].len & DTS_SET_LEN_MASK) == len &&
        memcmp(set->base + set->slots[idx].start, bytes, len) == 0) {
      return true;
    }
    idx = (idx + 1U) & mask;
  }
  return false;
}

static bool set_is_exported_bytes(const dts_set_t *set, const uint8_t *bytes, uint32_t len) {
  if (set->oom || set->count == 0 || len == 0) return false;
  const uint32_t h = fnv1a(bytes, len);
  const uint32_t mask = set->cap - 1U;
  uint32_t idx = h & mask;
  while (set->hashes[idx]) {
    if (set->hashes[idx] == h && (set->slots[idx].len & DTS_SET_LEN_MASK) == len &&
        memcmp(set->base + set->slots[idx].start, bytes, len) == 0) {
      return (set->slots[idx].len & DTS_SET_EXPORT_BIT) != 0;
    }
    idx = (idx + 1U) & mask;
  }
  return false;
}

/* ============================================================================
 * Lexical primitives using SIMD helpers from tmt_simd_scan.h + nibble-LUT SIMD
 * ============================================================================ */

/* Pure scalar prescan: 0 = ASCII, 1 = non-ASCII without U+2028/U+2029, 3 = has U+2028/U+2029. */
static inline uint8_t dts_prescan_scalar(_array const uint8_t *src, uint32_t size)
  _requires(src._length >= size)
  _ensures(return == 0U || return == 1U || return == 3U)
  _ensures(size == 0U ==> return == 0U)
  _ensures((return == 0U) == _forall(uint32_t j, j < size ==> src[j] < 0x80U))
  _ensures(_forall(uint32_t j, j < size ==> src[j] != 0xE2U) ==> return != 3U)
  _ensures(return != 3U ==> _forall(uint32_t j, (j < size && size - j >= 3U) ==> !(src[j] == 0xE2U && src[j + 1U] == 0x80U && (src[j + 2U] == 0xA8U || src[j + 2U] == 0xA9U))))
{
  uint8_t flags = 0U;
  for (uint32_t i = 0U; i < size; i++)
    _invariant(_live(i) && _live(flags))
    _invariant(i <= size && src._length >= size)
    _invariant(flags <= 1U)
    _invariant((flags == 0U) == _forall(uint32_t j, j < i ==> src[j] < 0x80U))
    _invariant(_forall(uint32_t j, (j < i && size - j >= 3U) ==> !(src[j] == 0xE2U && src[j + 1U] == 0x80U && (src[j + 2U] == 0xA8U || src[j + 2U] == 0xA9U))))
    _decreases(size - i)
  {
    const uint8_t c = src[i];
    if (c >= 0x80U) flags = 1U;
    if (c == 0xE2U && size - i >= 3U && src[i + 1U] == 0x80U &&
        (src[i + 2U] == 0xA8U || src[i + 2U] == 0xA9U)) {
      return 3U;
    }
  }
  return flags;
}

#ifdef TMT_DTS_USE_SIMD
#if defined(__aarch64__) && defined(__ARM_NEON)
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

/* Prescans for U+2028/U+2029 (0xE2 0x80 0xA8/0xA9) and records pure-ASCII status. */
static bool dts_simd_prescan(const uint8_t *src, uint32_t size, bool *is_ascii_out) {
  uint8x16_t any_non_ascii = vdupq_n_u8(0);
  const uint8x16_t v_e2 = vdupq_n_u8(0xe2);
  uint32_t i = 0;
  /* Leave the first non-ASCII block to the exact separator scan. */
  for (; size - i >= 64U; i += 64U) {
    const uint8x16_t a = vorrq_u8(vld1q_u8(src + i), vld1q_u8(src + i + 16U));
    const uint8x16_t b = vorrq_u8(vld1q_u8(src + i + 32U), vld1q_u8(src + i + 48U));
    if (vmaxvq_u8(vorrq_u8(a, b)) >= 0x80U) break;
  }
  for (; size - i >= 16U; i += 16U) {
    const uint8x16_t b = vld1q_u8(src + i);
    any_non_ascii = vorrq_u8(any_non_ascii, b);
    const uint8x16_t hit = vceqq_u8(b, v_e2);
    if (vmaxvq_u8(hit) != 0) {
      for (uint32_t k = 0; k < 16U; k++) {
        const uint8_t c = src[i + k];
        if (c == 0xe2U && size - (i + k) >= 3U && src[i + k + 1U] == 0x80U &&
            (src[i + k + 2U] == 0xa8U || src[i + k + 2U] == 0xa9U)) {
          *is_ascii_out = false;
          return false;
        }
      }
    }
  }
  bool ascii = (vmaxvq_u8(any_non_ascii) < 0x80U);
  const uint8_t tail_flags = dts_prescan_scalar(src + i, size - i);
  if ((tail_flags & 2U) != 0U) {
    *is_ascii_out = false;
    return false;
  }
  if ((tail_flags & 1U) != 0U) ascii = false;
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
  const __m128i v_e2 = _mm_set1_epi8((char)0xe2);
  uint32_t i = 0;
  for (; size - i >= 16U; i += 16U) {
    const __m128i b = _mm_loadu_si128((const __m128i *)(src + i));
    any_hi = _mm_or_si128(any_hi, b);
    const __m128i hit = _mm_cmpeq_epi8(b, v_e2);
    if (_mm_movemask_epi8(hit) != 0) {
      for (uint32_t k = 0; k < 16U; k++) {
        const uint8_t c = src[i + k];
        if (c == 0xe2U && size - (i + k) >= 3U && src[i + k + 1U] == 0x80U &&
            (src[i + k + 2U] == 0xa8U || src[i + k + 2U] == 0xa9U)) {
          *is_ascii_out = false;
          return false;
        }
      }
    }
  }
  bool ascii = (_mm_movemask_epi8(any_hi) == 0);
  const uint8_t tail_flags = dts_prescan_scalar(src + i, size - i);
  if ((tail_flags & 2U) != 0U) {
    *is_ascii_out = false;
    return false;
  }
  if ((tail_flags & 1U) != 0U) ascii = false;
  *is_ascii_out = ascii;
  return true;
}
#endif
#else
static bool dts_simd_prescan(const uint8_t *src, uint32_t size, bool *is_ascii_out) {
  const uint8_t flags = dts_prescan_scalar(src, size);
  if ((flags & 2U) != 0U) {
    *is_ascii_out = false;
    return false;
  }
  *is_ascii_out = ((flags & 1U) == 0U);
  return true;
}
#endif

#ifdef TMT_DTS_USE_SIMD
/* 1 for any byte that stops structural scanning (\n \r / ; " ' ` , ( ) { } [ ] < > = :). */
static const uint8_t dts_struct_lut[256] = {
  ['\n'] = 1, ['\r'] = 1, ['/'] = 1, [';'] = 1, ['"'] = 1, ['\''] = 1,
  ['`'] = 1, [','] = 1, ['('] = 1, [')'] = 1, ['{'] = 1, ['}'] = 1,
  ['['] = 1, [']'] = 1, ['<'] = 1, ['>'] = 1, ['='] = 1, [':'] = 1,
};

static inline uint32_t dts_skip_struct_run(const uint8_t *src, uint32_t i, uint32_t lim) {
  /* Fast 4-byte scalar pre-check avoids SIMD setup overhead on short tokens (avg ~3.7B in TS). */
  if (i < lim && dts_struct_lut[src[i]]) return i;
  if (i + 1U < lim && dts_struct_lut[src[i + 1U]]) return i + 1U;
  if (i + 2U < lim && dts_struct_lut[src[i + 2U]]) return i + 2U;
  if (i + 3U < lim && dts_struct_lut[src[i + 3U]]) return i + 3U;
  i += (lim - i >= 4U) ? 4U : (lim - i);
  while (i + 16U <= lim) {
    const unsigned run = dts_simd_struct_run(src + i);
    i += run;
    if (run < 16U) return i;
  }
  while (i < lim && !dts_struct_lut[src[i]]) i++;
  return i;
}
#endif

/* Module-mode strict binding identifier check (rejects JS reserved & strict-mode reserved words). */
static inline bool dts_is_valid_binding_ident(_array const uint8_t *src, uint32_t start, uint32_t len)
  _requires(start <= src._length && len <= src._length - start && start <= 0x7fffffffU && len <= 0x7fffffffU)
  _ensures(len == 0U ==> !return)
  _ensures((len == 4U && src[start] == 101U && src[start + 1U] == 118U && src[start + 2U] == 97U && src[start + 3U] == 108U) ==> !return)
{
  if (len == 0U) return false;
  const uint8_t kw = dv_classify_kw(src + start, len);
  if (dv_kw_reserved[kw]) return false;
  if (kw == DV_KW_AWAIT || kw == DV_KW_LET || kw == DV_KW_STATIC ||
      kw == DV_KW_PRIVATE || kw == DV_KW_PROTECTED || kw == DV_KW_PUBLIC ||
      kw == DV_KW_INTERFACE || kw == DV_KW_IMPLEMENTS) {
    return false;
  }
  if (len == 4U) {
    if (src[start] == 'e' && src[start + 1U] == 'v' && src[start + 2U] == 'a' && src[start + 3U] == 'l') return false;
  }
  if (len == 7U) {
    if (memcmp(src + start, "package", 7) == 0) return false;
  }
  if (len == 9U) {
    if (memcmp(src + start, "arguments", 9) == 0) return false;
  }
  return true;
}

static inline bool dts_is_primitive_type_kw(_array const uint8_t *s, uint32_t len)
  _requires(s._length >= len)
  _ensures((len < 3U || len > 9U || len == 8U) ==> !return)
  _ensures(return ==> (s[0] == 97U || s[0] == 118U || s[0] == 110U || s[0] == 115U || s[0] == 98U || s[0] == 117U))
  _ensures(len == 3U ==> (return == (s[0] == 97U && s[1] == 110U && s[2] == 121U)))
  _ensures(len == 4U ==> (return == ((s[0] == 118U && s[1] == 111U && s[2] == 105U && s[3] == 100U) || (s[0] == 110U && s[1] == 117U && s[2] == 108U && s[3] == 108U))))
  _ensures(len == 5U ==> (return == (s[0] == 110U && s[1] == 101U && s[2] == 118U && s[3] == 101U && s[4] == 114U)))
{
  if (len == 3U) return s[0] == 'a' && s[1] == 'n' && s[2] == 'y';
  if (len == 4U) {
    if (s[0] == 'v' && s[1] == 'o' && s[2] == 'i' && s[3] == 'd') return true;
    if (s[0] == 'n' && s[1] == 'u' && s[2] == 'l' && s[3] == 'l') return true;
    return false;
  }
  if (len == 5U) return s[0] == 'n' && s[1] == 'e' && s[2] == 'v' && s[3] == 'e' && s[4] == 'r';
  if (len == 6U) {
    uint8_t c0 = s[0];
    if (c0 == 'n') return memcmp(s, "number", 6) == 0;
    if (c0 == 's') {
      if (memcmp(s, "string", 6) == 0) return true;
      return memcmp(s, "symbol", 6) == 0;
    }
    if (c0 == 'b') return memcmp(s, "bigint", 6) == 0;
    return false;
  }
  if (len == 7U) {
    uint8_t c0 = s[0];
    if (c0 == 'b') return memcmp(s, "boolean", 7) == 0;
    if (c0 == 'u') return memcmp(s, "unknown", 7) == 0;
    return false;
  }
  if (len == 9U) {
    if (s[0] == 'u') return memcmp(s, "undefined", 9) == 0;
    return false;
  }
  return false;
}

/* Matches `[spaces] (0 | [1-9][0-9]*) [spaces] ';'` without allocating or invoking the full expr verifier. */
static inline bool dts_is_plain_int_semi(_array const uint8_t *src, uint32_t size, uint32_t p, uint32_t *after_semi_out)
  _requires(src._length >= size && p <= size && size <= 0x7fffffffU)
  _ensures(return ==> (*after_semi_out > p && *after_semi_out <= size && src[*after_semi_out - 1U] == 59))
{
  while (p < size && (src[p] == ' ' || src[p] == '\t'))
    _invariant(_live(p))
    _invariant(p >= _old(p) && p <= size)
    _decreases(size - p)
  {
    p++;
  }
  if (p >= size) return false;
  if (src[p] == '0') {
    p++;
  } else if (src[p] >= '1' && src[p] <= '9') {
    p++;
    while (p < size && src[p] >= '0' && src[p] <= '9')
      _invariant(_live(p))
      _invariant(p > _old(p) && p <= size)
      _decreases(size - p)
    {
      p++;
    }
  } else {
    return false;
  }
  while (p < size && (src[p] == ' ' || src[p] == '\t'))
    _invariant(_live(p))
    _invariant(p > _old(p) && p <= size)
    _decreases(size - p)
  {
    p++;
  }
  if (p >= size || src[p] != ';') return false;
  *after_semi_out = p + 1U;
  return true;
}

static inline bool is_id_start(uint8_t c)
  _ensures(return == ((tmt_id_lut[c] & 1U) != 0U))
{
  return (tmt_id_lut[c] & 1U) != 0;
}

static inline bool is_id_part(uint8_t c)
  _ensures(return == ((tmt_id_lut[c] & 2U) != 0U))
{
  return (tmt_id_lut[c] & 2U) != 0;
}

static inline bool is_ws(uint8_t c)
  _ensures(return == (c == 32 || c == 9 || c == 10 || c == 13))
{
  return c == ' ' || c == '\t' || c == '\n' || c == '\r';
}

static inline uint32_t scan_ident_end(_array const uint8_t *src, uint32_t size, uint32_t pos)
  _requires(src._length >= size && pos <= size)
  _ensures(return >= pos && return <= size)
  _ensures((pos < size && (tmt_id_lut[src[pos]] & 1U) != 0U) ==> return > pos)
  _ensures((pos == size || (tmt_id_lut[src[pos]] & 1U) == 0U) ==> return == pos)
{
  if (pos >= size || !is_id_start(src[pos])) return pos;
  pos++;
  /* Most TypeScript identifiers are <= 12 bytes; avoid NEON setup overhead on short identifiers. */
  const uint32_t fast_lim = (size - pos < 12U) ? size : pos + 12U;
  while (pos < fast_lim && is_id_part(src[pos]))
    _invariant(_live(pos))
    _invariant(pos > _old(pos) && pos <= fast_lim && fast_lim <= size)
    _decreases(fast_lim - pos)
  {
    pos++;
  }
  if (pos < fast_lim) return pos;
#ifdef TMT_DTS_USE_SIMD
  while (size - pos >= 16U) {
    const unsigned run = tmt_ident_run(src + pos);
    pos += run;
    if (run < 16U) return pos;
  }
#endif
  while (pos < size && is_id_part(src[pos]))
    _invariant(_live(pos))
    _invariant(pos > _old(pos) && pos <= size)
    _decreases(size - pos)
  {
    pos++;
  }
  return pos;
}

/* Fast single-pass verifier+scanner for flat object literal initializers:
 *   `= { key: <int | plain-string | true | false | null>, ... };`
 * Returns true and sets `*after_semi_out` past `;` ONLY when the entire initializer is a
 * syntactically guaranteed-valid flat object literal ending with an explicit `;`.
 * On any non-flat, commented, escaped, or uncertain syntax, returns false with zero side effects
 * so the caller falls back cleanly to `scan_stmt_end_asi` + `verify_expr_1pass`. */
/* Skip one flat object property value (single-line unescaped ASCII string, plain integer, or true/false/null).
 * Returns the position after the value (> p && <= size), or 0 if not a supported flat literal. */
static inline uint32_t dts_skip_flat_obj_value(_array const uint8_t *src, uint32_t size, uint32_t p)
  _requires(src._length >= size && p < size && size <= 0x7fffffffU)
  _ensures(return == 0U || (return > p && return <= size))
{
  uint8_t vc = src[p];
  if (vc == '"' || vc == '\'') {
    uint8_t q = vc;
    p++;
#if defined(TMT_DTS_USE_SIMD) && defined(TMT_HAS_NEON_SCAN)
    uint8x16_t vq = vdupq_n_u8(q);
    uint8x16_t vbs = vdupq_n_u8('\\');
    uint8x16_t vnl = vdupq_n_u8('\n');
    uint8x16_t vcr = vdupq_n_u8('\r');
    while (size - p >= 16U) {
      uint8x16_t v = vld1q_u8(src + p);
      uint8x16_t m = vorrq_u8(vorrq_u8(vceqq_u8(v, vq), vceqq_u8(v, vbs)),
                              vorrq_u8(vceqq_u8(v, vnl), vceqq_u8(v, vcr)));
      if (vmaxvq_u8(m) != 0) break;
      p += 16U;
    }
#elif defined(TMT_DTS_USE_SIMD) && defined(TMT_HAS_SSE2_SCAN)
    __m128i vq = _mm_set1_epi8((char)q);
    __m128i vbs = _mm_set1_epi8('\\');
    __m128i vnl = _mm_set1_epi8('\n');
    __m128i vcr = _mm_set1_epi8('\r');
    while (size - p >= 16U) {
      __m128i v = _mm_loadu_si128((const __m128i *)(src + p));
      __m128i m = _mm_or_si128(_mm_or_si128(_mm_cmpeq_epi8(v, vq), _mm_cmpeq_epi8(v, vbs)),
                               _mm_or_si128(_mm_cmpeq_epi8(v, vnl), _mm_cmpeq_epi8(v, vcr)));
      if (_mm_movemask_epi8(m) != 0) break;
      p += 16U;
    }
#endif
    while (p < size && src[p] != q && src[p] != '\\' && src[p] != '\n' && src[p] != '\r')
      _invariant(_live(p))
      _invariant(p > _old(p) && p <= size)
      _decreases(size - p)
    {
      p++;
    }
    if (p >= size || src[p] != q) return 0U;
    return p + 1U;
  }
  if (vc == '0') {
    p++;
    if (p < size && ((src[p] >= '0' && src[p] <= '9') || is_id_start(src[p]) || src[p] == '.')) return 0U;
    return p;
  }
  if (vc >= '1' && vc <= '9') {
    p++;
    while (p < size && src[p] >= '0' && src[p] <= '9')
      _invariant(_live(p))
      _invariant(p > _old(p) && p <= size)
      _decreases(size - p)
    {
      p++;
    }
    if (p < size && (is_id_start(src[p]) || src[p] == '.')) return 0U;
    return p;
  }
  if (vc == 't' && size - p >= 4U && src[p + 1U] == 'r' && src[p + 2U] == 'u' && src[p + 3U] == 'e' &&
      (p + 4U >= size || !is_id_part(src[p + 4U]))) {
    return p + 4U;
  }
  if (vc == 'f' && size - p >= 5U && src[p + 1U] == 'a' && src[p + 2U] == 'l' && src[p + 3U] == 's' && src[p + 4U] == 'e' &&
      (p + 5U >= size || !is_id_part(src[p + 5U]))) {
    return p + 5U;
  }
  if (vc == 'n' && size - p >= 4U && src[p + 1U] == 'u' && src[p + 2U] == 'l' && src[p + 3U] == 'l' &&
      (p + 4U >= size || !is_id_part(src[p + 4U]))) {
    return p + 4U;
  }
  return 0U;
}

static inline bool dts_is_plain_flat_obj_semi(_array const uint8_t *src, uint32_t size, uint32_t p, uint32_t *after_semi_out)
  _requires(src._length >= size && p <= size && size <= 0x7fffffffU)
  _ensures(return ==> (*after_semi_out > p && *after_semi_out <= size && src[*after_semi_out - 1U] == 59))
{
  while (p < size && (src[p] == ' ' || src[p] == '\t'))
    _invariant(_live(p))
    _invariant(p >= _old(p) && p <= size)
    _decreases(size - p)
  {
    p++;
  }
  if (p >= size || src[p] != '{') return false;
  p++;
  uint32_t next_p = 0U;
  while (p < size)
    _invariant(_live(p) && _live(next_p))
    _invariant(p > _old(p) && p <= size)
    _decreases(size - p)
  {
    while (p < size && (src[p] == ' ' || src[p] == '\t' || src[p] == '\n' || src[p] == '\r'))
      _invariant(_live(p))
      _invariant(p > _old(p) && p <= size)
      _decreases(size - p)
    {
      p++;
    }
    if (p >= size) return false;
    if (src[p] == '}') {
      p++;
      while (p < size && (src[p] == ' ' || src[p] == '\t'))
        _invariant(_live(p))
        _invariant(p > _old(p) && p <= size)
        _decreases(size - p)
      {
        p++;
      }
      if (p >= size || src[p] != ';') return false;
      *after_semi_out = p + 1U;
      return true;
    }
    /* Property key: ASCII identifier */
    if (!is_id_start(src[p])) return false;
    p = scan_ident_end(src, size, p);
    if (p >= size || src[p] >= 0x80U) return false;
    while (p < size && (src[p] == ' ' || src[p] == '\t'))
      _invariant(_live(p))
      _invariant(p > _old(p) && p <= size)
      _decreases(size - p)
    {
      p++;
    }
    if (p >= size || src[p] != ':') return false;
    p++;
    while (p < size && (src[p] == ' ' || src[p] == '\t'))
      _invariant(_live(p))
      _invariant(p > _old(p) && p <= size)
      _decreases(size - p)
    {
      p++;
    }
    if (p >= size) return false;
    /* Property value: plain integer, single-line unescaped ASCII string, or true/false/null */
    next_p = dts_skip_flat_obj_value(src, size, p);
    if (next_p == 0U) return false;
    p = next_p;
    while (p < size && (src[p] == ' ' || src[p] == '\t' || src[p] == '\n' || src[p] == '\r'))
      _invariant(_live(p))
      _invariant(p > _old(p) && p <= size)
      _decreases(size - p)
    {
      p++;
    }
    if (p >= size) return false;
    if (src[p] == ',') {
      p++;
      continue;
    }
    if (src[p] == '}') {
      p++;
      while (p < size && (src[p] == ' ' || src[p] == '\t'))
        _invariant(_live(p))
        _invariant(p > _old(p) && p <= size)
        _decreases(size - p)
      {
        p++;
      }
      if (p >= size || src[p] != ';') return false;
      *after_semi_out = p + 1U;
      return true;
    }
    return false;
  }
  return false;
}

/* Single-pass scanner+validator for flat interface bodies `{ prop?: Type; ... }`.
 * Eliminates scanning the interface body twice (`skip_balanced` + `validate_type_body_annotated`).
 * Returns false on any nested `{`/`(`, comment, string, ASI newline, or unannotated member so the
 * caller falls back cleanly to the general two-step path. */
static inline bool dts_scan_and_validate_flat_interface_body(_array const uint8_t *src, uint32_t size,
                                                             uint32_t brace_at, uint32_t *body_end_out)
  _requires(src._length >= size && brace_at <= size && size <= 0x7fffffffU)
  _ensures(return ==> (*body_end_out > brace_at && *body_end_out <= size && src[*body_end_out - 1U] == 125))
{
  if (brace_at >= size || src[brace_at] != '{') return false;
  uint32_t p = brace_at + 1U;
  uint32_t ks = 0U, q = 0U, angle = 0U, bracket = 0U;
  bool has_type_tok = false;
  while (p < size)
    _invariant(_live(p) && _live(ks) && _live(q) && _live(angle) && _live(bracket) && _live(has_type_tok))
    _invariant(p > brace_at && p <= size)
    _decreases(size - p)
  {
    while (p < size && (src[p] == ' ' || src[p] == '\t' || src[p] == '\n' || src[p] == '\r' || src[p] == ';'))
      _invariant(_live(p))
      _invariant(p > brace_at && p <= size)
      _decreases(size - p)
    {
      p++;
    }
    if (p >= size) return false;
    if (src[p] == '}') {
      *body_end_out = p + 1U;
      return true;
    }
    if (!is_id_start(src[p])) return false;
    ks = p;
    p = scan_ident_end(src, size, p);
    if (p >= size || src[p] >= 0x80U) return false;
    /* Optional `readonly` modifier before property name */
    if (p - ks == 8U && (src[p] == ' ' || src[p] == '\t'))
      _ensures(p > brace_at && p <= size)
    {
      if (memcmp(src + ks, "readonly", 8U) == 0)
        _ensures(p > brace_at && p <= size)
      {
        q = p;
        while (q < size && (src[q] == ' ' || src[q] == '\t'))
          _invariant(_live(q))
          _invariant(q > brace_at && q <= size)
          _decreases(size - q)
        {
          q++;
        }
        if (q < size && is_id_start(src[q]))
          _ensures(p > brace_at && p <= size)
        {
          p = scan_ident_end(src, size, q);
          if (p >= size || src[p] >= 0x80U) return false;
        }
      }
    }
    while (p < size && (src[p] == ' ' || src[p] == '\t'))
      _invariant(_live(p))
      _invariant(p > brace_at && p <= size)
      _decreases(size - p)
    {
      p++;
    }
    if (p < size && src[p] == '?')
      _ensures(p > brace_at && p <= size)
    {
      p++;
      while (p < size && (src[p] == ' ' || src[p] == '\t'))
        _invariant(_live(p))
        _invariant(p > brace_at && p <= size)
        _decreases(size - p)
      {
        p++;
      }
    }
    if (p >= size || src[p] != ':') return false;
    p++;
    /* Scan flat type expression until top-level `;` (balanced `<...>` and `[...]`, no `{`, `(`, comments, quotes, newlines). */
    angle = 0U;
    bracket = 0U;
    has_type_tok = false;
    while (p < size)
      _invariant(_live(p) && _live(angle) && _live(bracket) && _live(has_type_tok))
      _invariant(p > brace_at && p <= size)
      _decreases(size - p)
    {
      uint8_t c = src[p];
      if (c == ';') {
        if (angle != 0 || bracket != 0 || !has_type_tok) return false;
        p++;
        break;
      }
      if (c == '<') { angle++; has_type_tok = true; p++; continue; }
      if (c == '>') { if (angle == 0) return false; angle--; p++; continue; }
      if (c == '[') { bracket++; has_type_tok = true; p++; continue; }
      if (c == ']') { if (bracket == 0) return false; bracket--; p++; continue; }
      if (c == ',' && angle == 0 && bracket == 0) {
        return false;
      }
      if (c == '{' || c == '}' || c == '(' || c == ')' || c == '/' || c == '"' || c == '\'' || c == '`' ||
          c == '\n' || c == '\r' || c >= 0x80U) {
        return false;
      }
      if (c != ' ' && c != '\t') has_type_tok = true;
      p++;
    }
  }
  return false;
}

static inline uint32_t skip_ws(_array const uint8_t *src, uint32_t size, uint32_t pos)
  _requires(src._length >= size && pos <= size && size <= 0x7fffffffU)
  _ensures(return >= pos && return <= size)
  _ensures(return < size ==> !(src[return] == 32 || src[return] == 9 || src[return] == 10 || src[return] == 13))
{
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
  while (pos < size && is_ws(src[pos]))
    _invariant(_live(pos))
    _invariant(pos >= _old(pos) && pos <= size)
    _decreases(size - pos)
  {
    pos++;
  }
  return pos;
}

static inline bool skip_block_comment(_array const uint8_t *src, uint32_t size, uint32_t *pos_io, _out bool *has_nl_out)
  _requires(src._length >= size && *pos_io + 2U <= size && size <= 0x7fffffffU)
  _ensures(return ==> (*pos_io >= _old(*pos_io) + 4U && *pos_io <= size && src[*pos_io - 2U] == 42 && src[*pos_io - 1U] == 47))
  _ensures(!return ==> (*pos_io == _old(*pos_io) && !*has_nl_out))
{
  uint32_t pos = *pos_io + 2U;
  bool has_nl = false;
  *has_nl_out = false;
  while (pos + 1U < size)
    _invariant(_live(pos) && _live(has_nl))
    _invariant(pos >= _old(*pos_io) + 2U && *pos_io == _old(*pos_io) && pos <= size && size <= src._length)
    _decreases(size - pos)
  {
#ifdef TMT_DTS_USE_SIMD
    if (size - pos >= 17U) {
      const unsigned run = tmt_comment_run(src + pos, has_nl);
      pos += run;
      if (run == 16U) continue;
    }
#endif
    if (pos + 1U >= size) {
      *has_nl_out = false;
      return false;
    }
    const uint8_t c = src[pos];
    if (c == '*' && src[pos + 1U] == '/') {
      *pos_io = pos + 2U;
      *has_nl_out = has_nl;
      return true;
    }
    if (c == '\n' || c == '\r') has_nl = true;
    pos++;
  }
  *has_nl_out = false;
  return false;
}

/* Returns true only for TypeScript triple-slash directives (`/// <reference ... />`, `/// <amd-...>`).
 * Decorative comment banners like `/////////` are ordinary line comments. */
static inline bool is_triple_slash_directive(_array const uint8_t *src, uint32_t size, uint32_t pos)
  _requires(src._length >= size && pos <= size && size <= 0x7fffffffU)
  _ensures(return ==> (pos + 3U < size && src[pos + 2U] == 47))
{
  if (pos + 3U >= size || src[pos + 2U] != '/') return false;
  uint32_t p = pos + 3U;
  while (p < size && (src[p] == ' ' || src[p] == '\t'))
    _invariant(_live(p))
    _invariant(p >= pos + 3U && p <= size)
    _decreases(size - p)
  {
    p++;
  }
  return p < size && src[p] == '<';
}

/* Skips whitespace and comments; returns -1 on unterminated block comment or triple-slash directive. */
static inline int64_t skip_trivia(_array const uint8_t *src, uint32_t size, uint32_t pos)
  _requires(src._length >= size && pos <= size && size <= 0x7fffffffU)
  _ensures(return == -1 || (return >= (int64_t)pos && return <= (int64_t)size))
  _ensures(pos == size ==> return == (int64_t)size)
  _ensures((pos < size && src[pos] != 32 && src[pos] != 9 && src[pos] != 10 && src[pos] != 13 && src[pos] != 47) ==> return == (int64_t)pos)
{
  if (pos >= size) return (int64_t)pos;
  uint8_t c = src[pos];
  if (!is_ws(c) && c != '/') return (int64_t)pos;
  bool ignored_nl = false;
#ifdef C2PULSE
  uint32_t iter_start = pos;
#endif
  while (pos < size)
    _invariant(_live(pos) && _live(ignored_nl) && _live(iter_start))
    _invariant(pos >= _old(pos) && pos <= size && size <= src._length)
    _decreases(size - pos)
  {
#ifdef C2PULSE
    iter_start = pos;
#endif
    pos = skip_ws(src, size, pos);
    if (pos >= size) break;
    if (src[pos] == '/' && pos + 1U < size) {
      if (src[pos + 1U] == '/') {
        if (is_triple_slash_directive(src, size, pos)) return -1;
        pos += 2U;
        while (pos < size && src[pos] != '\n' && src[pos] != '\r')
          _invariant(_live(pos))
          _invariant(pos > iter_start && pos >= _old(pos) && pos <= size && size <= src._length)
          _decreases(size - pos)
        {
          pos++;
        }
        continue;
      }
      if (src[pos + 1U] == '*') {
        if (!skip_block_comment(src, size, &pos, &ignored_nl)) return -1;
        continue;
      }
    }
    break;
  }
  return (int64_t)pos;
}

static inline bool match_kw(_array const uint8_t *src, uint32_t size, uint32_t pos, _array const char *kw, uint32_t kw_len)
  _requires(src._length >= size && pos <= size && kw_len > 0U && kw._length >= kw_len)
  _ensures(return ==> (size - pos >= kw_len && src[pos] == (uint8_t)kw[0]))
{
  if (size - pos < kw_len || src[pos] != (uint8_t)kw[0]) return false;
  if (kw_len > 1U && memcmp(src + pos + 1U, kw + 1U, kw_len - 1U) != 0) return false;
  if (pos + kw_len < size && (is_id_part(src[pos + kw_len]) || src[pos + kw_len] >= 0x80U)) return false;
  return true;
}

/* Skips a single- or double-quoted string literal. Returns -1 on error/unterminated/unescaped newline. */
static int64_t skip_string(_array const uint8_t *src, uint32_t size, uint32_t pos)
  _requires(src._length >= size && pos < size && size <= 0x7fffffffU)
  _ensures(return == -1 || (return > (int64_t)pos && return <= (int64_t)size))
{
  const uint8_t q = src[pos++];
  while (pos < size)
    _invariant(_live(pos))
    _invariant(pos > _old(pos) && pos <= size)
    _decreases(size - pos)
  {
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

static int64_t skip_balanced_code(const uint8_t *src, uint32_t size, uint32_t pos, uint8_t open, uint8_t close, uint32_t rec_depth);

/* Whitelist of punctuation bytes that can immediately precede a regex literal. */
static inline bool dts_prev_byte_allows_regex(uint8_t prev)
  _ensures(return == (prev == 40U || prev == 91U || prev == 123U || prev == 44U || prev == 59U ||
                      prev == 58U || prev == 63U || prev == 33U || prev == 126U || prev == 43U ||
                      prev == 45U || prev == 42U || prev == 47U || prev == 37U || prev == 38U ||
                      prev == 124U || prev == 94U || prev == 60U || prev == 62U || prev == 61U))
{
  return prev == '(' || prev == '[' || prev == '{' || prev == ',' || prev == ';' ||
         prev == ':' || prev == '?' || prev == '!' || prev == '~' || prev == '+' ||
         prev == '-' || prev == '*' || prev == '/' || prev == '%' || prev == '&' ||
         prev == '|' || prev == '^' || prev == '<' || prev == '>' || prev == '=';
}

/* Keywords that allow a following `/` to begin a regex literal rather than division. */
static inline bool dts_prev_word_allows_regex(_array const uint8_t *w, uint32_t len)
  _requires(w._length >= len)
  _ensures((len < 2U || len > 10U || len == 7U || len == 8U || len == 9U) ==> !return)
  _ensures(len == 2U ==> (return == ((w[0] == 105U && w[1] == 110U) || (w[0] == 111U && w[1] == 102U) || (w[0] == 100U && w[1] == 111U))))
  _ensures(len == 3U ==> (return == (w[0] == 110U && w[1] == 101U && w[2] == 119U)))
{
  if (len == 2U) {
    if (w[0] == 'i' && w[1] == 'n') return true;
    if (w[0] == 'o' && w[1] == 'f') return true;
    if (w[0] == 'd' && w[1] == 'o') return true;
    return false;
  }
  if (len == 3U) return w[0] == 'n' && w[1] == 'e' && w[2] == 'w';
  if (len == 4U) {
    if (memcmp(w, "case", 4) == 0) return true;
    if (memcmp(w, "void", 4) == 0) return true;
    if (memcmp(w, "else", 4) == 0) return true;
    return false;
  }
  if (len == 5U) {
    if (memcmp(w, "throw", 5) == 0) return true;
    if (memcmp(w, "yield", 5) == 0) return true;
    if (memcmp(w, "await", 5) == 0) return true;
    return false;
  }
  if (len == 6U) {
    if (memcmp(w, "return", 6) == 0) return true;
    if (memcmp(w, "typeof", 6) == 0) return true;
    if (memcmp(w, "delete", 6) == 0) return true;
    return false;
  }
  if (len == 10U) {
    return memcmp(w, "instanceof", 10) == 0;
  }
  return false;
}

/* If the line ending at `p` contains a `//` comment outside strings, return the offset of `//`; else `p`. */
static uint32_t dts_strip_line_comment_back(_array const uint8_t *src, uint32_t p)
  _requires(src._length >= p)
  _ensures(return <= p)
{
  if (p < 2U) return p;
  uint32_t ls = p;
  while (ls > 0U && src[ls - 1U] != '\n' && src[ls - 1U] != '\r')
    _invariant(_live(ls) && ls <= p && src._length >= p)
    _decreases(ls)
  {
    ls--;
  }
  uint32_t lim = p - 1U;
  uint32_t q = 0U;
  uint32_t k = ls;
  while (k < lim)
    _invariant(_live(k) && _live(q) && k <= p && lim == p - 1U && src._length >= p)
    _decreases(k < lim ? (lim - k) : 0U)
  {
    uint8_t ch = src[k];
    if (q != 0U) {
      if (ch == '\\') {
        k = (lim - k >= 2U) ? (k + 2U) : lim;
        continue;
      }
      if (ch == q) q = 0U;
    } else {
      if (ch == '"' || ch == '\'' || ch == '`') q = ch;
      else if (ch == '/' && src[k + 1U] == '/') return k;
    }
    k++;
  }
  return p;
}

/* Skip backwards over a block comment ending with `*` `/` at `p - 2 .. p - 1`. Returns 0 if unterminated. */
static uint32_t dts_skip_block_comment_back(_array const uint8_t *src, uint32_t p)
  _requires(src._length >= p && p >= 2U)
  _ensures(return < p)
{
  uint32_t q = p - 2U;
  while (q >= 2U && !(src[q - 2U] == '/' && src[q - 1U] == '*'))
    _invariant(_live(q) && q <= p - 2U && src._length >= p)
    _decreases(q)
  {
    q--;
  }
  if (q < 2U) return 0U;
  return q - 2U;
}

/* Checks if a `/` at `slash_pos` can start a regex literal based on the preceding token. */
static bool slash_allows_regex(_array const uint8_t *src, uint32_t slash_pos)
  _requires(src._length >= slash_pos)
  _ensures(slash_pos == 0U ==> return)
  _ensures((slash_pos > 0U &&
            (src[slash_pos - 1U] == 41U || src[slash_pos - 1U] == 93U ||
             src[slash_pos - 1U] == 34U || src[slash_pos - 1U] == 39U ||
             src[slash_pos - 1U] == 96U)) ==> !return)
{
  if (slash_pos == 0U) return true;
  {
    uint8_t last = src[slash_pos - 1U];
    if (last == ')' || last == ']' || last == '"' || last == '\'' || last == '`') return false;
  }
  uint32_t p = slash_pos;
  while (p > 0U)
    _invariant(_live(p) && p <= slash_pos && src._length >= slash_pos)
    _decreases(p)
  {
    uint32_t next_p = p;
    uint8_t c = src[p - 1U];
    if (c == '\n' || c == '\r') {
      next_p = dts_strip_line_comment_back(src, p - 1U);
    } else if (c == ' ' || c == '\t' || c == '\f' || c == '\v') {
      next_p = p - 1U;
    } else if (c == '/' && p >= 2U && src[p - 2U] == '*') {
      next_p = dts_skip_block_comment_back(src, p);
    }
    if (next_p < p) {
      p = next_p;
    } else {
      break;
    }
  }
  if (p == 0U) return true;
  /* A `!` right after an operand is a non-null assertion (`x! / y`), after a keyword it negates (`return!/x/`). */
  if (p >= 2U && src[p - 1U] == '!') {
    const uint8_t before = src[p - 2U];
    if (before == ']') return false;
    if (is_id_part(before)) p--;
  }
  const uint8_t prev = src[p - 1U];
  if (prev == ')' || prev == ']' || prev == '"' || prev == '\'' || prev == '`') return false;
  if (prev == '+' && p >= 2U && src[p - 2U] == '+') return false;
  if (prev == '-' && p >= 2U && src[p - 2U] == '-') return false;
  if (is_id_part(prev)) {
    uint32_t s = p;
    while (s > 0U && is_id_part(src[s - 1U]))
      _invariant(_live(s) && s <= p && p <= slash_pos && src._length >= slash_pos)
      _decreases(s)
    {
      s--;
    }
    /* Member access like `o.return / 2` is division, not a regex literal. */
    uint32_t bp = s;
    while (bp > 0U && is_ws(src[bp - 1U]))
      _invariant(_live(bp) && bp <= s && s <= p && p <= slash_pos && src._length >= slash_pos)
      _decreases(bp)
    {
      bp--;
    }
    if (bp > 0U && src[bp - 1U] == '.') return false;
    return dts_prev_word_allows_regex(src + s, p - s);
  }
  /* Whitelist punctuation that can precede a regex literal (rejects non-ASCII identifiers, `1.`, `}`, etc.). */
  return dts_prev_byte_allows_regex(prev);
}

static int64_t skip_regex_literal(_array const uint8_t *src, uint32_t size, uint32_t pos)
  _requires(src._length >= size && pos < size && size <= 0x7fffffffU)
  _ensures(return == -1 || (return > (int64_t)pos && return <= (int64_t)size))
{
  uint32_t i = pos + 1U;
  bool in_class = false;
  while (i < size)
    _invariant(_live(i) && _live(in_class))
    _invariant(i > pos && i <= size)
    _decreases(size - i)
  {
    const uint8_t c = src[i];
    if (c == '\n' || c == '\r') return -1;
    if (c == '\\') {
      if (i + 1U >= size || src[i + 1U] == '\n' || src[i + 1U] == '\r') return -1;
      i += 2U;
      continue;
    }
    if (c == '[') { in_class = true; i++; continue; }
    if (c == ']') { in_class = false; i++; continue; }
    if (c == '/' && !in_class) {
      i++;
      while (i < size && ((src[i] >= 'a' && src[i] <= 'z') || (src[i] >= 'A' && src[i] <= 'Z')))
        _invariant(_live(i))
        _invariant(i > pos && i <= size)
        _decreases(size - i)
      {
        i++;
      }
      return (int64_t)i;
    }
    i++;
  }
  return -1;
}

/* Skips a template literal, including nested `${...}` expressions (bounded recursion). */
static int64_t skip_template_code(const uint8_t *src, uint32_t size, uint32_t pos, uint32_t rec_depth) {
  if (rec_depth > 24U) return -1;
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
    if (c == '$' && pos + 1U < size && src[pos + 1U] == '{') {
      const int64_t expr_end = skip_balanced_code(src, size, pos + 1U, '{', '}', rec_depth + 1U);
      if (expr_end < 0) return -1;
      pos = (uint32_t)expr_end;
      continue;
    }
    pos++;
  }
  return -1;
}

/* Skips a balanced code block/group, handling comments, strings, `${...}` templates, and `/` regex/div. */
static int64_t skip_balanced_code(const uint8_t *src, uint32_t size, uint32_t pos, uint8_t open, uint8_t close, uint32_t rec_depth) {
  if (rec_depth > 24U || pos >= size || src[pos] != open) return -1;
  uint32_t depth = 1;
  uint32_t i = pos + 1U;
#ifdef TMT_DTS_USE_SIMD
#if defined(__aarch64__) && defined(__ARM_NEON)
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
#if defined(__aarch64__) && defined(__ARM_NEON)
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
        if (is_triple_slash_directive(src, size, i)) return -1;
        i += 2U;
        while (i < size && src[i] != '\n' && src[i] != '\r') i++;
        continue;
      }
      if (src[i + 1U] == '*') {
        uint32_t next = i;
        if (!skip_block_comment(src, size, &next, &(bool){false})) return -1;
        i = next;
        continue;
      }
    }
    if (c == '/') {
      if (slash_allows_regex(src, i)) {
        const int64_t re_end = skip_regex_literal(src, size, i);
        if (re_end < 0) return -1;
        i = (uint32_t)re_end;
      } else {
        i++;
      }
      continue;
    }
    if (c == '"' || c == '\'') {
      const int64_t end = skip_string(src, size, i);
      if (end < 0) return -1;
      i = (uint32_t)end;
      continue;
    }
    if (c == '`') {
      const int64_t end = skip_template_code(src, size, i, rec_depth + 1U);
      if (end < 0) return -1;
      i = (uint32_t)end;
      continue;
    }
    i++;
  }
  return -1;
}

/* Skips a template literal without `${...}` interpolations. Declines on `${`. */
static int64_t skip_simple_template(_array const uint8_t *src, uint32_t size, uint32_t pos)
  _requires(src._length >= size && pos < size && size <= 0x7fffffffU)
  _ensures(return == -1 || (return > (int64_t)pos && return <= (int64_t)size))
{
  pos++; /* skip opening '`' */
  while (pos < size)
    _invariant(_live(pos))
    _invariant(pos > _old(pos) && pos <= size)
    _decreases(size - pos)
  {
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

static dts_span_t trim_span(_array const uint8_t *src, uint32_t start, uint32_t end)
  _requires(src._length >= end && start <= end)
  _ensures(return.start >= start && return.start + return.len <= end)
{
  while (start < end && is_ws(src[start]))
    _invariant(_live(start))
    _invariant(start >= _old(start) && start <= end && end == _old(end) && end <= src._length)
    _decreases(end - start)
  {
    start++;
  }
  while (end > start && is_ws(src[end - 1U]))
    _invariant(_live(end))
    _invariant(start >= _old(start) && end >= start && end <= _old(end) && end <= src._length)
    _decreases(end - start)
  {
    end--;
  }
  dts_span_t s = { start, end - start };
  return s;
}

static inline uint32_t dts_span_last_line_start(_array const uint8_t *src, uint32_t start, uint32_t len)
  _requires(len <= 0x7fffffffU && start <= 0x7fffffffU - len && src._length >= start + len)
  _ensures(return >= start && return <= start + len)
  _ensures(return > start ==> (src[return - 1U] == 10 || src[return - 1U] == 13))
{
  uint32_t line_start = len;
  while (line_start > 0U && src[start + line_start - 1U] != '\n' && src[start + line_start - 1U] != '\r')
    _invariant(_live(line_start))
    _invariant(line_start <= len && start + len <= src._length)
    _decreases(line_start)
  {
    line_start--;
  }
  return start + line_start;
}

/* Scans [i..end) for a `//` line comment (returns 1), an unterminated string (returns 1),
 * a template literal opening '`' (sets *tpl_pos_out and returns 2), or clean end (returns 0). */
static inline uint8_t dts_scan_line_for_comment_or_template(_array const uint8_t *src, uint32_t i, uint32_t end, _out uint32_t *tpl_pos_out)
  _requires(src._length >= end && i <= end && end <= 0x7fffffffU)
  _ensures(return <= 2U)
  _ensures(return == 2U ==> (*tpl_pos_out >= i && *tpl_pos_out + 1U < end && src[*tpl_pos_out] == 96))
  _ensures(return != 2U ==> *tpl_pos_out == end)
{
  *tpl_pos_out = end;
  uint8_t c = 0U;
  int64_t se = 0;
  while (i + 1U < end)
    _invariant(_live(i) && _live(c) && _live(se))
    _invariant(i >= _old(i) && i <= end && end <= src._length)
    _decreases(end - i)
  {
    c = src[i];
    if (c == '\'' || c == '"') {
      se = skip_string(src, end, i);
      if (se < 0) {
        *tpl_pos_out = end;
        return 1U;
      }
      i = (uint32_t)se;
      continue;
    }
    if (c == '`') {
      *tpl_pos_out = i;
      return 2U;
    }
    if (c == '/' && src[i + 1U] == '/') {
      *tpl_pos_out = end;
      return 1U;
    }
    i++;
  }
  *tpl_pos_out = end;
  return 0U;
}

static bool span_contains_line_comment(const uint8_t *src, dts_span_t s) {
  /* Only unsafe if the last line of the trimmed span contains a `//` line comment
   * outside string/template literals, which would swallow the trailing `;`. */
  const uint32_t end = s.start + s.len;
  uint32_t i = dts_span_last_line_start(src, s.start, s.len);
  while (i + 1U < end) {
    uint32_t tpl_pos = end;
    const uint8_t r = dts_scan_line_for_comment_or_template(src, i, end, &tpl_pos);
    if (r == 0U) return false;
    if (r == 1U) return true;
    const int64_t te = skip_template_code(src, end, tpl_pos, 0);
    if (te < 0) return true;
    i = (uint32_t)te;
  }
  return false;
}

/* Skips a balanced delimiter pair (`open`..`close`). Rejects `/` outside comments (regex ambiguity). */
/* Skip only horizontal whitespace backwards before `/` in parameter defaults so block/line comments,
 * newlines, `!`, and keyword-like identifiers never risk misclassifying division as regex. */
#define DTS_SKIP_HSPACE_BACK(src_ptr, pos_var)                                              \
  do {                                                                                       \
    while ((pos_var) > 0U && ((src_ptr)[(pos_var) - 1U] == ' ' ||                            \
           (src_ptr)[(pos_var) - 1U] == '\t' || (src_ptr)[(pos_var) - 1U] == '\f' ||         \
           (src_ptr)[(pos_var) - 1U] == '\v')) {                                             \
      (pos_var)--;                                                                           \
    }                                                                                        \
  } while (0)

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
#if defined(__aarch64__) && defined(__ARM_NEON)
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
#if defined(__aarch64__) && defined(__ARM_NEON)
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
    if (open == '<' && close == '>' && c == '>' && i > pos && src[i - 1U] == '=') {
      i++;
      continue;
    }
    if (c == open) { depth++; i++; continue; }
    if (c == close) {
      depth--;
      if (depth == 0) return (int64_t)(i + 1U);
      i++;
      continue;
    }
    if (c == '/' && i + 1U < size) {
      if (src[i + 1U] == '/') {
        if (is_triple_slash_directive(src, size, i)) return -1;
        i += 2U;
        while (i < size && src[i] != '\n' && src[i] != '\r') i++;
        continue;
      }
      if (src[i + 1U] == '*') {
        uint32_t next = i;
        if (!skip_block_comment(src, size, &next, &(bool){false})) return -1;
        i = next;
        continue;
      }
    }
    if (c == '/') {
      /* Parameter lists may hold regex literals or division in default values; other brackets stay strict. */
      if (open != '(' || size > 0x7fffffffU) return -1;
      /* Decline `/` preceded by comments/newlines, `)!`, or keyword-like identifiers to stay 100% sound. */
      {
        uint32_t pb = i;
        DTS_SKIP_HSPACE_BACK(src, pb);
        if (pb > 0U && (src[pb - 1U] == '/' || src[pb - 1U] == '\n' || src[pb - 1U] == '\r' ||
                        (src[pb - 1U] == '!' && pb >= 2U && src[pb - 2U] == ')'))) return -1;
        if (!slash_allows_regex(src, i)) { i++; continue; }
        if (pb > 0U && is_id_part(src[pb - 1U])) return -1;
      }
      const int64_t re_end = skip_regex_literal(src, size, i);
      if (re_end < 0) return -1;
      i = (uint32_t)re_end;
      continue;
    }
    if (c == '"' || c == '\'') {
      const int64_t end = skip_string(src, size, i);
      if (end < 0) return -1;
      i = (uint32_t)end;
      continue;
    }
    if (c == '`') {
      const int64_t end = skip_template_code(src, size, i, 0);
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
    i = dts_skip_struct_run(src, i, size);
    if (i >= size) break;
#endif
    const uint8_t c = src[i];
    if (c == '/' && i + 1U < size) {
      if (src[i + 1U] == '/') {
        if (reject_top_nl && paren == 0 && brace == 0 && bracket == 0 && angle == 0) return -1;
        if (is_triple_slash_directive(src, size, i)) return -1;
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
    if (c == '`') {
      const int64_t end = skip_template_code(src, size, i, 0);
      if (end < 0) return -1;
      i = (uint32_t)end;
      continue;
    }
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

/* Updates paren/brace/bracket nesting depth for one byte; returns false on unmatched closer. */
static inline bool dts_brace_depth_step(uint8_t c, uint32_t *paren, uint32_t *brace, uint32_t *bracket)
  _requires(*paren < 0x7fffffffU && *brace < 0x7fffffffU && *bracket < 0x7fffffffU)
  _ensures((c == 40U) ==> (return && *paren == _old(*paren) + 1U && *brace == _old(*brace) && *bracket == _old(*bracket)))
  _ensures((c == 41U) ==> (return == (_old(*paren) > 0U) && (return ==> (*paren == _old(*paren) - 1U && *brace == _old(*brace) && *bracket == _old(*bracket)))))
  _ensures((c == 123U) ==> (return && *brace == _old(*brace) + 1U && *paren == _old(*paren) && *bracket == _old(*bracket)))
  _ensures((c == 125U) ==> (return == (_old(*brace) > 0U) && (return ==> (*brace == _old(*brace) - 1U && *paren == _old(*paren) && *bracket == _old(*bracket)))))
  _ensures((c == 91U) ==> (return && *bracket == _old(*bracket) + 1U && *paren == _old(*paren) && *brace == _old(*brace)))
  _ensures((c == 93U) ==> (return == (_old(*bracket) > 0U) && (return ==> (*bracket == _old(*bracket) - 1U && *paren == _old(*paren) && *brace == _old(*brace)))))
  _ensures((c != 40U && c != 41U && c != 123U && c != 125U && c != 91U && c != 93U) ==> (return && *paren == _old(*paren) && *brace == _old(*brace) && *bracket == _old(*bracket)))
{
  if (c == '(') { *paren = *paren + 1U; return true; }
  if (c == ')') { if (*paren == 0U) return false; *paren = *paren - 1U; return true; }
  if (c == '{') { *brace = *brace + 1U; return true; }
  if (c == '}') { if (*brace == 0U) return false; *brace = *brace - 1U; return true; }
  if (c == '[') { *bracket = *bracket + 1U; return true; }
  if (c == ']') { if (*bracket == 0U) return false; *bracket = *bracket - 1U; return true; }
  return true;
}

/* Scans to the end of a top-level statement (`;` at depth 0). Rejects ASI newlines & multiline block comments. */
static int64_t scan_stmt_end(const uint8_t *src, uint32_t size, uint32_t pos, bool reject_comma) {
  uint32_t paren = 0, brace = 0, bracket = 0;
  uint32_t i = pos;
  while (i < size) {
#ifdef TMT_DTS_USE_SIMD
    i = dts_skip_struct_run(src, i, size);
    if (i >= size) break;
#endif
    const uint8_t c = src[i];
    if (c == ';' && paren == 0 && brace == 0 && bracket == 0) return (int64_t)(i + 1U);
    if (c == '/' && i + 1U < size) {
      if (src[i + 1U] == '/') {
        if (paren == 0 && brace == 0 && bracket == 0) return -1;
        if (is_triple_slash_directive(src, size, i)) return -1;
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
    if (c == '(' || c == ')' || c == '{' || c == '}' || c == '[' || c == ']') {
      if (!dts_brace_depth_step(c, &paren, &brace, &bracket)) return -1;
    } else if ((c == '\n' || c == '\r') && paren == 0 && brace == 0 && bracket == 0) return -1;
    else if (reject_comma && c == ',' && paren == 0 && brace == 0 && bracket == 0) return -1;
    i++;
  }
  return -1;
}

static bool is_continuation_prev(_array const uint8_t *src, uint32_t pos_end)
  _requires(src._length >= pos_end)
  _ensures(pos_end == 0U ==> return)
{
  if (pos_end == 0U) return true;
  const uint8_t c = src[pos_end - 1U];
  if (c == '+' && pos_end >= 2U && src[pos_end - 2U] == '+') return false;
  if (c == '-' && pos_end >= 2U && src[pos_end - 2U] == '-') return false;
  if (c == '!' && pos_end >= 2U &&
      (is_id_part(src[pos_end - 2U]) || src[pos_end - 2U] == ')' || src[pos_end - 2U] == ']')) {
    return false;
  }
  if (c == '=' || c == ':' || c == '|' || c == '&' || c == '?' || c == ',' || c == '.' ||
      c == '+' || c == '-' || c == '*' || c == '/' || c == '%' || c == '<' ||
      c == '(' || c == '[' || c == '{' || c == '!' || c == '~') {
    return true;
  }
  /* `=>` ends with `>` */
  if (c == '>' && pos_end >= 2U && src[pos_end - 2U] == '=') return true;
  if (is_id_part(c)) {
    uint32_t s = pos_end;
    while (s > 0U && is_id_part(src[s - 1U]))
      _invariant(_live(s))
      _invariant(s <= pos_end)
      _decreases(s)
    {
      s--;
    }
    /* Member access like `Bar.type` or `o.from` is not a statement-continuing keyword. */
    uint32_t bp = s;
    while (bp > 0U && is_ws(src[bp - 1U]))
      _invariant(_live(bp))
      _invariant(bp <= s && s <= pos_end)
      _decreases(bp)
    {
      bp--;
    }
    if (bp > 0U && src[bp - 1U] == '.') return false;
    const uint32_t len = pos_end - s;
    if (len == 5U) {
      if (memcmp(src + s, "const", 5) == 0) {
        if (bp >= 2U) {
          if (memcmp(src + bp - 2U, "as", 2) == 0) {
            if (bp == 2U || !is_id_part(src[bp - 3U])) return false;
          }
        }
        return true;
      }
      if (memcmp(src + s, "keyof", 5) == 0) return true;
      if (memcmp(src + s, "infer", 5) == 0) return true;
      if (memcmp(src + s, "await", 5) == 0) return true;
      return false;
    }
    if (len == 2U) {
      if (memcmp(src + s, "as", 2) == 0) return true;
      if (memcmp(src + s, "in", 2) == 0) return true;
      return false;
    }
    if (len == 3U) {
      if (memcmp(src + s, "let", 3) == 0) return true;
      if (memcmp(src + s, "var", 3) == 0) return true;
      if (memcmp(src + s, "new", 3) == 0) return true;
      return false;
    }
    if (len == 4U) {
      if (memcmp(src + s, "type", 4) == 0) return true;
      if (memcmp(src + s, "from", 4) == 0) return true;
      return false;
    }
    if (len == 6U) {
      if (memcmp(src + s, "typeof", 6) == 0) return true;
      if (memcmp(src + s, "export", 6) == 0) return true;
      if (memcmp(src + s, "import", 6) == 0) return true;
      if (memcmp(src + s, "return", 6) == 0) return true;
      return false;
    }
    if (len == 7U) {
      if (memcmp(src + s, "extends", 7) == 0) return true;
      if (memcmp(src + s, "declare", 7) == 0) return true;
      return false;
    }
    if (len == 8U) {
      if (memcmp(src + s, "readonly", 8) == 0) return true;
      return false;
    }
    if (len == 9U) {
      if (memcmp(src + s, "satisfies", 9) == 0) return true;
      return false;
    }
  }
  return false;
}

static bool is_continuation_next(_array const uint8_t *src, uint32_t size, uint32_t pos, bool class_member)
  _requires(src._length >= size && pos <= size && size <= 0x7fffffffU)
  _ensures(pos >= size ==> !return)
{
  if (pos >= size) return false;
  const uint8_t c = src[pos];
  if (c == '|' || c == '&' || c == '?' || c == ':' || c == '.' || c == '=' ||
      c == '+' || c == '-' || c == '*' || c == '/' || c == '%' || c == ',' ||
      c == ')' || c == ']') {
    return true;
  }
  /* A contextual keyword followed by member punctuation starts a new declaration. */
  uint32_t width = 0;
  if (match_kw(src, size, pos, "as", 2)) width = 2;
  else if (match_kw(src, size, pos, "from", 4)) width = 4;
  else if (match_kw(src, size, pos, "satisfies", 9)) width = 9;
  else if (match_kw(src, size, pos, "extends", 7)) width = 7;
  else if (match_kw(src, size, pos, "in", 2)) width = 2;
  else if (match_kw(src, size, pos, "instanceof", 10)) width = 10;
  if (width == 0) return false;
  if (!class_member) return true;
  if (width <= size - pos) {
    uint32_t next = pos + width;
    bool ignored_nl = false;
    while (next < size)
      _invariant(_live(next) && _live(ignored_nl))
      _invariant(next <= size && src._length >= size)
      _decreases(size - next)
    {
      if (src[next] == ' ' || src[next] == '\t') {
        next++;
        continue;
      }
      if (src[next] == '/' && next + 1U < size) {
        if (src[next + 1U] == '*') {
          if (!skip_block_comment(src, size, &next, &ignored_nl)) return false;
          continue;
        }
        if (src[next + 1U] == '/') {
          return false;
        }
      }
      break;
    }
    if (next == size) return false;
    const uint8_t token = src[next];
    return token != ':' && token != '?' && token != '!' && token != '=' && token != '(' &&
           token != '<' && token != ';' && token != '\n' && token != '\r' && token != '}';
  }
  return false;
}

/* Scans to end of a top-level statement, supporting ASI newlines and code bodies (`${...}`, regex/div).
 * When `is_type_stmt` is true, declines on template literal types (`` ` ``).
 * Returns the end offset (exclusive of trailing `;` when ASI, inclusive when `;`), and sets `*has_semi_out`. */
static int64_t scan_stmt_end_asi(
  const uint8_t *src,
  uint32_t size,
  uint32_t pos,
  bool class_member,
  bool reject_comma,
  bool is_type_stmt,
  bool *has_semi_out,
  bool *used_asi_out
) {
  uint32_t paren = 0, brace = 0, bracket = 0, angle = 0;
  uint32_t i = pos;
  uint32_t last_sig_end = 0;
  bool prev_was_regex = false;
  if (has_semi_out) *has_semi_out = false;
  if (used_asi_out) *used_asi_out = false;

  while (i < size) {
#ifdef TMT_DTS_USE_SIMD
    while (size - i >= 16U) {
      const unsigned run = dts_simd_struct_run(src + i);
      if (run > 0) {
        uint32_t e = i + run;
        while (e > i && (src[e - 1U] == ' ' || src[e - 1U] == '\t' || src[e - 1U] == '\f' || src[e - 1U] == '\v')) e--;
        if (e > i) {
          last_sig_end = e;
          prev_was_regex = false;
        }
        i += run;
      }
      if (run < 16U) break;
    }
    if (i >= size) break;
#endif
    const uint8_t c = src[i];
    const bool at_top = (paren == 0 && brace == 0 && bracket == 0 && (!is_type_stmt || angle == 0));
    if (c == ';' && at_top) {
      if (has_semi_out) *has_semi_out = true;
      return (int64_t)(i + 1U);
    }
    if (c == ' ' || c == '\t' || c == '\f' || c == '\v') {
      i++;
      continue;
    }
    if (c == '\n' || c == '\r') {
      if (at_top && last_sig_end > 0 && (prev_was_regex || !is_continuation_prev(src, last_sig_end))) {
        const int64_t next = skip_trivia(src, size, i + 1U);
        if (next < 0) return -1;
        if ((uint32_t)next >= size) {
          if (used_asi_out) *used_asi_out = true;
          return (int64_t)i;
        }
        if (src[next] == ';') {
          if (has_semi_out) *has_semi_out = true;
          return (int64_t)((uint32_t)next + 1U);
        }
        if (!is_continuation_next(src, size, (uint32_t)next, class_member)) {
          if (used_asi_out) *used_asi_out = true;
          return (int64_t)i;
        }
        i = (uint32_t)next;
        continue;
      }
      i++;
      continue;
    }
    if (c == '/' && i + 1U < size) {
      if (src[i + 1U] == '/') {
        if (is_triple_slash_directive(src, size, i)) return -1;
        const uint32_t comment_start = i;
        i += 2U;
        while (i < size && src[i] != '\n' && src[i] != '\r') i++;
        if (at_top && last_sig_end > 0 && (prev_was_regex || !is_continuation_prev(src, last_sig_end))) {
          const int64_t next = skip_trivia(src, size, i);
          if (next < 0) return -1;
          if ((uint32_t)next >= size || (!is_continuation_next(src, size, (uint32_t)next, class_member) && src[next] != ';')) {
            if (used_asi_out) *used_asi_out = true;
            return (int64_t)comment_start;
          }
          if (src[next] == ';') {
            if (has_semi_out) *has_semi_out = true;
            return (int64_t)((uint32_t)next + 1U);
          }
          i = (uint32_t)next;
          continue;
        }
        continue;
      }
      if (src[i + 1U] == '*') {
        const uint32_t comment_start = i;
        uint32_t next = i;
        bool has_nl = false;
        if (!skip_block_comment(src, size, &next, &has_nl)) return -1;
        if (has_nl && at_top && last_sig_end > 0 && (prev_was_regex || !is_continuation_prev(src, last_sig_end))) {
          const int64_t after = skip_trivia(src, size, next);
          if (after < 0) return -1;
          if ((uint32_t)after >= size || (!is_continuation_next(src, size, (uint32_t)after, class_member) && src[after] != ';')) {
            if (used_asi_out) *used_asi_out = true;
            return (int64_t)comment_start;
          }
        }
        i = next;
        continue;
      }
    }
    if (c == '/') {
      if (is_type_stmt) return -1;
      if (slash_allows_regex(src, i)) {
        const int64_t re_end = skip_regex_literal(src, size, i);
        if (re_end < 0) return -1;
        i = (uint32_t)re_end;
        last_sig_end = i;
        prev_was_regex = true;
      } else {
        i++;
        last_sig_end = i;
        prev_was_regex = false;
      }
      continue;
    }
    prev_was_regex = false;
    if (c == '"' || c == '\'') {
      const int64_t end = skip_string(src, size, i);
      if (end < 0) return -1;
      i = (uint32_t)end;
      last_sig_end = i;
      continue;
    }
    if (c == '`') {
      const int64_t end = skip_template_code(src, size, i, 0);
      if (end < 0) return -1;
      i = (uint32_t)end;
      last_sig_end = i;
      continue;
    }
    if (c == '=' && i + 1U < size && src[i + 1U] == '>') {
      i += 2U;
      last_sig_end = i;
      continue;
    }
    if (c == '(') paren++;
    else if (c == ')') { if (paren == 0) return -1; paren--; }
    else if (c == '{') brace++;
    else if (c == '}') { if (brace == 0) return -1; brace--; }
    else if (c == '[') bracket++;
    else if (c == ']') { if (bracket == 0) return -1; bracket--; }
    else if (is_type_stmt && c == '<') angle++;
    else if (is_type_stmt && c == '>') { if (angle > 0) angle--; }
    else if (!is_type_stmt && c == '<' && at_top) {
      /* Skip generic type argument/parameter lists like `new WeakMap<A, B>()`, `<T = Record<string, any>>()`, `Record<string, boolean>`.
       * Reject comparison spans (`x < y\n...\nz >= 1`) by checking `>=` and rejecting top-level statement breaks. */
      const int64_t tp_end = skip_balanced(src, size, i, '<', '>');
      if (tp_end > 0 && !((uint32_t)tp_end < size && src[tp_end] == '=')) {
        bool has_stmt_punct = false;
        uint32_t bd = 0;
        for (uint32_t k = i + 1U; k + 1U < (uint32_t)tp_end; k++) {
          if (src[k] == '{') bd++;
          else if (src[k] == '}' && bd > 0) bd--;
          else if (bd == 0 && (src[k] == ';' ||
                               ((src[k] == '\n' || src[k] == '\r') &&
                                k + 1U < (uint32_t)tp_end &&
                                (match_kw(src, (uint32_t)tp_end, (uint32_t)skip_ws(src, (uint32_t)tp_end, k + 1U), "export", 6) ||
                                 match_kw(src, (uint32_t)tp_end, (uint32_t)skip_ws(src, (uint32_t)tp_end, k + 1U), "import", 6) ||
                                 match_kw(src, (uint32_t)tp_end, (uint32_t)skip_ws(src, (uint32_t)tp_end, k + 1U), "function", 8) ||
                                 match_kw(src, (uint32_t)tp_end, (uint32_t)skip_ws(src, (uint32_t)tp_end, k + 1U), "class", 5))))) {
            has_stmt_punct = true;
            break;
          }
        }
        if (!has_stmt_punct) {
          const int64_t after_tp = skip_trivia(src, size, (uint32_t)tp_end);
          if (after_tp >= 0) {
            bool has_nl_after = false;
            for (uint32_t k = (uint32_t)tp_end; k < (uint32_t)after_tp; k++) {
              if (src[k] == '\n' || src[k] == '\r') { has_nl_after = true; break; }
            }
            const uint8_t ac = ((uint32_t)after_tp < size) ? src[after_tp] : 0;
            if (has_nl_after || ac == 0 || ac == '(' || ac == '{' || ac == '`' || ac == '|' ||
                ac == '&' || ac == '=' || ac == ')' || ac == '[' || ac == ',' || ac == ';') {
              i = (uint32_t)tp_end;
              last_sig_end = i;
              continue;
            }
          }
        }
      }
    }
    else if (reject_comma && c == ',' && at_top) return -1;
    i++;
    last_sig_end = i;
  }
  if (paren == 0 && brace == 0 && bracket == 0 && (!is_type_stmt || angle == 0) && last_sig_end > 0) {
    if (used_asi_out) *used_asi_out = true;
    return (int64_t)size;
  }
  return -1;
}

/* ============================================================================
 * Parameter list formatter (functions, methods, constructors)
 * ============================================================================ */

static int64_t find_top_comma(_array const uint8_t *src, uint32_t pos, uint32_t lim)
  _requires(src._length >= lim && pos <= lim && lim <= 0x7fffffffU)
  _ensures(return == -1 || (return >= (int64_t)pos && return <= (int64_t)lim))
  _ensures((return >= 0 && return < (int64_t)lim) ==> src[(uint32_t)return] == 44);
static bool find_top_as_type(const uint8_t *src, uint32_t start, uint32_t end, dts_span_t *type_out);
static int64_t scan_arrow_ret_end(const uint8_t *src, uint32_t end, uint32_t pos);
static bool validate_type_expr_annotated(const uint8_t *src, uint32_t start, uint32_t end);
static bool verify_simple_type(const uint8_t *src, uint32_t start, uint32_t end, uint32_t depth);
static bool verify_simple_expr(const uint8_t *src, uint32_t start, uint32_t end, uint32_t depth, bool allow_await);
static bool verify_type_1pass(const uint8_t *src, uint32_t start, uint32_t end);
static bool verify_expr_1pass(const uint8_t *src, uint32_t start, uint32_t end, bool allow_await);

typedef struct {
  dts_span_t name;
  dts_span_t type;
  const char *inferred_type;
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
  uint32_t seg_eq = 0;

  for (uint32_t i = trimmed.start; i <= lim; i++) {
    const uint8_t c = (i < lim) ? src[i] : 0;
    if (i < lim) {
      if (c == '`') {
        if (!in_default) { ok = false; break; }
        const int64_t tpl_end = skip_template_code(src, lim, i, 0);
        if (tpl_end < 0) { ok = false; break; }
        i = (uint32_t)tpl_end - 1U;
        continue;
      }
      if (c == '/' && i + 1U < lim) {
        if (src[i + 1U] == '/') {
          if (is_triple_slash_directive(src, lim, i)) { ok = false; break; }
          i += 2U;
          while (i < lim && src[i] != '\n' && src[i] != '\r') i++;
          i--;
          continue;
        }
        if (src[i + 1U] == '*') {
          uint32_t next = i;
          if (!skip_block_comment(src, lim, &next, &(bool){false})) { ok = false; break; }
          i = next - 1U;
          continue;
        }
        if (in_default && lim <= 0x7fffffffU) {
          uint32_t pb = i;
          DTS_SKIP_HSPACE_BACK(src, pb);
          if (pb > 0U && (src[pb - 1U] == '/' || src[pb - 1U] == '\n' || src[pb - 1U] == '\r' ||
                          (src[pb - 1U] == '!' && pb >= 2U && src[pb - 2U] == ')'))) { ok = false; break; }
          if (slash_allows_regex(src, i)) {
            if (pb > 0U && is_id_part(src[pb - 1U])) { ok = false; break; }
            /* Braces, commas and quotes inside a regex default must not affect parameter splitting. */
            const int64_t re_end = skip_regex_literal(src, lim, i);
            if (re_end < 0) { ok = false; break; }
            i = (uint32_t)re_end - 1U;
            continue;
          }
        }
      }
      if (c == '@') { ok = false; break; }
      if (c == '"' || c == '\'') {
        const int64_t str_end = skip_string(src, lim, i);
        if (str_end < 0) { ok = false; break; }
        i = (uint32_t)str_end - 1U;
        continue;
      }
      if (c == '=' && i + 1U < lim && src[i + 1U] == '>') { i++; continue; }
      if (c == '=' && paren == 0 && brace == 0 && bracket == 0 && angle == 0 &&
          (i + 1U >= lim || src[i + 1U] != '=')) {
        if (!in_default) seg_eq = i;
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
      const uint32_t cur_eq = seg_eq;
      seg_start = i + 1U;
      in_default = false;
      seg_eq = 0;
      if (seg.len == 0 && i < lim) { ok = false; break; } /* `(a, , b)` */
      if (seg.len == 0) continue;

      uint32_t p = seg.start;
      const uint32_t seg_end = seg.start + seg.len;
      const int64_t p_tr = skip_trivia(src, seg_end, p);
      if (p_tr < 0) { ok = false; break; }
      p = (uint32_t)p_tr;
      if (p >= seg_end) {
        if (i < lim) { ok = false; break; } /* `(a, // note` and a comma on the next line */
        continue;
      }
      dts_param_t item;
      memset(&item, 0, sizeof(item));

      if (allow_param_props) {
        for (;;) {
          const int64_t pt = skip_trivia(src, seg_end, p);
          if (pt < 0) { ok = false; break; }
          p = (uint32_t)pt;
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
        const int64_t pt2 = skip_trivia(src, seg_end, p);
        if (pt2 < 0) { ok = false; break; }
        p = (uint32_t)pt2;
      }

      if (seg_end - p >= 3U && src[p] == '.' && src[p + 1U] == '.' && src[p + 2U] == '.') {
        if (item.prop_vis != 0 || item.prop_readonly) { ok = false; break; }
        item.is_rest = true;
        p += 3U;
      }

      if (p < seg_end && (src[p] == '{' || src[p] == '[')) {
        /* Destructuring parameter (`{ a, b }: Type`, `{ a = 1 }: Type = {}`, or `[a, b]: Type`). */
        if (item.prop_vis != 0 || item.prop_readonly) { ok = false; break; }
        const int64_t pat_end = skip_balanced_code(src, seg_end, p, src[p], src[p] == '{' ? '}' : ']', 0);
        if (pat_end < 0) { ok = false; break; }
        item.name.start = p;
        item.name.len = (uint32_t)pat_end - p;
        p = (uint32_t)pat_end;
        bool has_pat_default = false;
        for (uint32_t k = item.name.start + 1U; k + 1U < item.name.start + item.name.len; k++) {
          if (src[k] == '=') { has_pat_default = true; break; }
        }
        if (has_pat_default) {
          if (src[item.name.start] != '{') { ok = false; break; }
        }
        if (verified_io && *verified_io && !dv_verify_binding_pattern(src, item.name.start, item.name.start + item.name.len)) {
          *verified_io = false;
        }
      } else {
        if (p >= seg_end || !is_id_start(src[p])) { ok = false; break; }
        const uint32_t name_end = scan_ident_end(src, seg_end, p);
        if (name_end < seg_end && src[name_end] >= 0x80U) { ok = false; break; }
        item.name.start = p;
        item.name.len = name_end - p;
        if (item.name.len == 4U && memcmp(src + item.name.start, "this", 4) == 0) {
          if (item.is_rest || item.prop_vis != 0 || item.prop_readonly) { ok = false; break; }
          if (verified_io && param_count != 0) *verified_io = false;
        } else if (verified_io && *verified_io) {
          if (!dts_is_valid_binding_ident(src, item.name.start, item.name.len)) {
            *verified_io = false;
          } else {
            for (uint32_t pi = 0; pi < param_count; pi++) {
              if (params[pi].name.len == item.name.len &&
                  memcmp(src + params[pi].name.start, src + item.name.start, item.name.len) == 0) {
                *verified_io = false;
                break;
              }
            }
          }
        }
        p = name_end;
      }

      if (p < seg_end && src[p] == '?') {
        if (item.is_rest) { ok = false; break; } /* TS1047: rest parameter cannot be optional */
        item.is_opt = true;
        p++;
      }
      p = skip_ws(src, seg_end, p);
      if (p < seg_end && src[p] == '=') {
        /* Unannotated parameter with primitive default value (`x = false` -> `x?: boolean`). */
        if (item.is_rest || item.is_opt) { ok = false; break; }
        const int64_t ds = skip_trivia(src, seg_end, p + 1U);
        if (ds < 0 || (uint32_t)ds >= seg_end) { ok = false; break; }
        const dts_span_t dsp = trim_span(src, (uint32_t)ds, seg_end);
        const char *inf = NULL;
        if ((dsp.len == 4U && memcmp(src + dsp.start, "true", 4) == 0) ||
            (dsp.len == 5U && memcmp(src + dsp.start, "false", 5) == 0)) {
          inf = "boolean";
        } else if (dsp.len > 0 && (src[dsp.start] == '"' || src[dsp.start] == '\'')) {
          const int64_t se = skip_string(src, dsp.start + dsp.len, dsp.start);
          if (se == (int64_t)(dsp.start + dsp.len)) inf = "string";
        } else if (dsp.len > 0 && ((src[dsp.start] >= '0' && src[dsp.start] <= '9') ||
                   (src[dsp.start] == '-' && dsp.len > 1U && src[dsp.start + 1U] >= '0' && src[dsp.start + 1U] <= '9'))) {
          bool all_num = true;
          uint32_t ni = (src[dsp.start] == '-') ? 1U : 0U;
          for (; ni < dsp.len; ni++) {
            const uint8_t ch = src[dsp.start + ni];
            if (!((ch >= '0' && ch <= '9') || ch == '.')) { all_num = false; break; }
          }
          if (all_num) inf = "number";
        }
        if (!inf) {
          /* Any other single literal: `0x3d`, `1e3`, `1_000`, `-0b1`, `1n`, or one followed by a comment. */
          const bool neg = src[dsp.start] == '-';
          dv_t lt = dv_init(src, dsp.start + (neg ? 1U : 0U), dsp.start + dsp.len, false, false, false);
          if (dv_next(&lt)) {
            const dv_tok_t lit = lt.tok;
            if (dv_next(&lt) && lt.tok.kind == DV_TOK_EOF) {
              if (lit.kind == DV_TOK_NUM) inf = src[lit.end - 1U] == 'n' ? "bigint" : "number";
              else if (!neg && (lit.kind == DV_TOK_STR || lit.kind == DV_TOK_TPL_FULL)) inf = "string";
              else if (!neg && ((lit.end - lit.start == 4U && memcmp(src + lit.start, "true", 4) == 0) ||
                                (lit.end - lit.start == 5U && memcmp(src + lit.start, "false", 5) == 0))) inf = "boolean";
            }
          }
        }
        if (!inf) {
          /* Also allow `param = expr as Type` (excluding `as const`). */
          dts_span_t as_t = { 0, 0 };
          if (find_top_as_type(src, dsp.start, dsp.start + dsp.len, &as_t)) {
            item.has_default = true;
            item.type = as_t;
            if (verified_io && *verified_io && !verify_expr_1pass(src, dsp.start, dsp.start + dsp.len, false)) {
              *verified_io = false;
            }
          } else {
            ok = false; break;
          }
        } else {
          item.has_default = true;
          item.inferred_type = inf;
          if (verified_io && *verified_io && !verify_expr_1pass(src, dsp.start, dsp.start + dsp.len, false)) {
            *verified_io = false;
          }
        }
      } else {
        if (p >= seg_end || src[p] != ':') { ok = false; break; }
        p = skip_ws(src, seg_end, p + 1U);

        const uint32_t eq_pos = (cur_eq > p && cur_eq < seg_end) ? cur_eq : seg_end;
        item.has_default = (eq_pos < seg_end);
        if ((item.is_rest || item.is_opt) && item.has_default) { ok = false; break; } /* TS1015 / TS1048 */
        item.type = trim_span(src, p, eq_pos);
        if (item.type.len == 0 || span_contains_line_comment(src, item.type) ||
            !validate_type_expr_annotated(src, item.type.start, item.type.start + item.type.len)) {
          ok = false; break;
        }
        if (verified_io && *verified_io) {
          if (!verify_type_1pass(src, item.type.start, item.type.start + item.type.len)) {
            *verified_io = false;
          } else if (item.has_default && !verify_expr_1pass(src, eq_pos + 1U, seg_end, false)) {
            *verified_io = false;
          }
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
    /* If a defaulted/optional parameter precedes a required parameter, decline so TS emits `T | undefined`.
     * Also reject a rest parameter that is not last (TS1014). */
    bool seen_opt = false;
    for (uint32_t i = 0; i < param_count; i++) {
      if (params[i].is_rest && i + 1U < param_count) { ok = false; break; }
      if (params[i].is_opt || params[i].has_default) seen_opt = true;
      else if (seen_opt && !params[i].is_rest) { ok = false; break; }
    }
  }

  if (ok && out) {
    for (uint32_t i = 0; i < param_count; i++) {
      const dts_param_t *it = &params[i];
      if (prop_fields_out && (it->prop_vis != 0 || it->prop_readonly)) {
        if (it->is_opt) {
          /* TypeScript appends `| undefined` to optional parameter properties unless already a top-level union member. */
          bool has_undef = false;
          if (!it->inferred_type && it->type.len >= 9U &&
              memcmp(src + it->type.start + it->type.len - 9U, "undefined", 9) == 0) {
            if (it->type.len == 9U) {
              has_undef = true;
            } else {
              uint32_t bp = it->type.start + it->type.len - 9U;
              while (bp > it->type.start && is_ws(src[bp - 1U])) bp--;
              if (bp > it->type.start && src[bp - 1U] == '|') {
                /* Ensure `|` is at top-level (not inside `(...)` or `<...>`). */
                uint32_t d = 0;
                for (uint32_t k = it->type.start; k < bp - 1U; k++) {
                  if (src[k] == '(' || src[k] == '<' || src[k] == '{' || src[k] == '[') d++;
                  else if ((src[k] == ')' || src[k] == '>' || src[k] == '}' || src[k] == ']') && d > 0) d--;
                }
                if (d == 0) has_undef = true;
              }
            }
          }
          if (it->prop_vis == 3 || !has_undef) {
            ok = false;
            break;
          }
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
          if (it->is_opt) buf_append_char(prop_fields_out, '?');
          buf_append_cstr(prop_fields_out, ": ");
          if (it->inferred_type) buf_append_cstr(prop_fields_out, it->inferred_type);
          else buf_append(prop_fields_out, (const char *)(src + it->type.start), it->type.len);
          buf_append_cstr(prop_fields_out, ";\n");
        }
      }
      if (i > 0) buf_append_cstr(out, ", ");
      if (it->is_rest) buf_append_cstr(out, "...");
      if (it->name.len > 0 && src[it->name.start] == '{') {
        /* Strip `= default` initializers inside `{ a = 1, b: c = 2 }` object destructuring params. */
        bool has_eq = false;
        for (uint32_t k = it->name.start + 1U; k + 1U < it->name.start + it->name.len; k++) {
          if (src[k] == '=') { has_eq = true; break; }
        }
        if (!has_eq) {
          buf_append(out, (const char *)(src + it->name.start), it->name.len);
        } else {
          buf_append_cstr(out, "{ ");
          uint32_t kp = it->name.start + 1U;
          const uint32_t klim = it->name.start + it->name.len - 1U;
          uint32_t emitted_k = 0;
          while (kp < klim) {
            const int64_t kt = skip_trivia(src, klim, kp);
            if (kt < 0) { ok = false; break; }
            kp = (uint32_t)kt;
            if (kp >= klim) break;
            if (src[kp] == ',') { kp++; continue; }
            /* Find top-level `,` or end */
            uint32_t e_end = kp, pd = 0, bd = 0, kd = 0, ad = 0;
            int64_t eq_pos = -1;
            while (e_end < klim) {
              const uint8_t ch = src[e_end];
              if (ch == '/' && e_end + 1U < klim && (src[e_end + 1U] == '/' || src[e_end + 1U] == '*')) {
                const int64_t ce = skip_trivia(src, klim, e_end);
                if (ce < 0) { ok = false; break; }
                e_end = (uint32_t)ce; continue;
              }
              if (ch == '\'' || ch == '"') {
                const int64_t se = skip_string(src, klim, e_end);
                if (se < 0) { ok = false; break; }
                e_end = (uint32_t)se; continue;
              }
              if (ch == '`') {
                const int64_t te = skip_template_code(src, klim, e_end, 0);
                if (te < 0) { ok = false; break; }
                e_end = (uint32_t)te; continue;
              }
              if (ch == '(') pd++;
              else if (ch == ')' && pd > 0) pd--;
              else if (ch == '{') bd++;
              else if (ch == '}' && bd > 0) bd--;
              else if (ch == '[') kd++;
              else if (ch == ']' && kd > 0) kd--;
              else if (eq_pos >= 0 && ch == '<') ad++;
              else if (eq_pos >= 0 && ch == '>' && ad > 0 && !(e_end > 0 && src[e_end - 1U] == '=')) ad--;
              else if (pd == 0 && bd == 0 && kd == 0 && ad == 0) {
                if (ch == ',') break;
                if (ch == '=' && eq_pos < 0 && !(e_end + 1U < klim && src[e_end + 1U] == '>')) {
                  eq_pos = (int64_t)e_end;
                }
              }
              e_end++;
            }
            if (!ok || pd > 0 || bd > 0 || kd > 0 || ad > 0) { ok = false; break; }
            const dts_span_t bind_sp = trim_span(src, kp, (eq_pos >= 0) ? (uint32_t)eq_pos : e_end);
            if (bind_sp.len == 0) { ok = false; break; }
            /* Conservatively fall back on nested destructuring (`{ a: { b = 1 } }`) so inner defaults never leak into .d.ts */
            if (memchr(src + bind_sp.start, '{', bind_sp.len) || memchr(src + bind_sp.start, '[', bind_sp.len)) {
              ok = false; break;
            }
            if (emitted_k > 0) buf_append_cstr(out, ", ");
            buf_append(out, (const char *)(src + bind_sp.start), bind_sp.len);
            emitted_k++;
            kp = (e_end < klim && src[e_end] == ',') ? e_end + 1U : e_end;
          }
          buf_append_cstr(out, " }");
        }
      } else {
        buf_append(out, (const char *)(src + it->name.start), it->name.len);
      }
      if (it->is_opt || it->has_default) buf_append_char(out, '?');
      buf_append_cstr(out, ": ");
      if (it->inferred_type) buf_append_cstr(out, it->inferred_type);
      else buf_append(out, (const char *)(src + it->type.start), it->type.len);
    }
  }

  if (params != stack_params) free(params);
  return ok && (!out || !out->oom) && (!prop_fields_out || !prop_fields_out->oom);
}

/* ============================================================================
 * Enum body validation (explicit literal initializers only)
 * ============================================================================ */

static bool parse_enum_int(_array const uint8_t *src, uint32_t lim, uint32_t *pos_io, int64_t *val_out)
  _requires(src._length >= lim && *pos_io <= lim && lim <= 0x7fffffffU)
  _ensures(return ==> (*pos_io > _old(*pos_io) && *pos_io <= lim &&
                       *val_out >= -999999999999LL &&
                       *val_out <= 281474976710655LL))
  _ensures(!return ==> (*pos_io == _old(*pos_io) && *val_out == _old(*val_out)))
{
  uint32_t p = *pos_io;
  if (p >= lim) return false;
  bool neg = false;
  if (src[p] == '-') {
    neg = true;
    p++;
    if (p >= lim || src[p] < '1' || src[p] > '9') return false; /* rejects -0 */
  }
  if (p >= lim) return false;
  int64_t v = 0;
  if (!neg && src[p] == '0' && p + 1U < lim && (src[p + 1U] == 'x' || src[p + 1U] == 'X')) {
    p += 2U;
    if (p >= lim) return false;
    uint32_t digits = 0;
    while (p < lim)
      _invariant(_live(p) && _live(v) && _live(digits))
      _invariant(p >= *pos_io + 2U && p <= lim && lim <= src._length)
      _invariant(digits <= 12U && v >= 0 && v <= 281474976710655LL)
      _invariant(*pos_io == _old(*pos_io) && *val_out == _old(*val_out))
      _decreases(lim - p)
    {
      const uint8_t c = src[p];
      int64_t d = -1;
      if (c >= '0' && c <= '9') d = (int64_t)(c - '0');
      else if (c >= 'a' && c <= 'f') d = 10 + (int64_t)(c - 'a');
      else if (c >= 'A' && c <= 'F') d = 10 + (int64_t)(c - 'A');
      else break;
      if (digits >= 12U || v > 17592186044415LL) return false;
      v = v * 16 + d;
      digits++;
      p++;
    }
    if (digits == 0U) return false;
  } else if (src[p] == '0') {
    p++;
    if (p < lim && src[p] >= '0' && src[p] <= '9') return false;
    v = 0;
  } else if (src[p] >= '1' && src[p] <= '9') {
    uint32_t digits = 0;
    while (p < lim && src[p] >= '0' && src[p] <= '9')
      _invariant(_live(p) && _live(v) && _live(digits))
      _invariant(p >= *pos_io && p <= lim && lim <= src._length)
      _invariant(digits <= 12U && v >= 0 && v <= 999999999999LL)
      _invariant(digits > 0U ==> p > *pos_io)
      _invariant(*pos_io == _old(*pos_io) && *val_out == _old(*val_out))
      _decreases(lim - p)
    {
      if (digits >= 12U || v > 99999999999LL) return false;
      v = v * 10 + (int64_t)(src[p] - '0');
      digits++;
      p++;
    }
    if (digits == 0U) return false;
    if (neg) v = -v;
  } else {
    return false;
  }
  *pos_io = p;
  *val_out = v;
  return true;
}

typedef struct {
  dts_span_t name;
  int64_t val;
} dts_enum_val_t;

static bool lookup_enum_member(
  const uint8_t *src,
  const dts_enum_val_t *vals,
  uint32_t count,
  uint32_t start,
  uint32_t len,
  int64_t *out
) {
  for (uint32_t i = 0; i < count; i++) {
    if (vals[i].name.len == len && memcmp(src + vals[i].name.start, src + start, len) == 0) {
      *out = vals[i].val;
      return true;
    }
  }
  return false;
}

static bool parse_enum_term(
  const uint8_t *src,
  uint32_t enum_name_start,
  uint32_t enum_name_len,
  const dts_enum_val_t *vals,
  uint32_t val_count,
  uint32_t lim,
  uint32_t *pos_io,
  int64_t *val_out
) {
  uint32_t p = *pos_io;
  if (p >= lim) return false;
  if (is_id_start(src[p])) {
    const uint32_t id1_s = p;
    const uint32_t id1_e = scan_ident_end(src, lim, p);
    const int64_t after1 = skip_trivia(src, lim, id1_e);
    if (after1 > 0 && (uint32_t)after1 < lim && src[after1] == '.') {
      /* Must be `EnumName.Member` */
      if (id1_e - id1_s != enum_name_len || memcmp(src + id1_s, src + enum_name_start, enum_name_len) != 0) {
        return false;
      }
      const int64_t m_s = skip_trivia(src, lim, (uint32_t)after1 + 1U);
      if (m_s < 0 || (uint32_t)m_s >= lim || !is_id_start(src[m_s])) return false;
      const uint32_t m_e = scan_ident_end(src, lim, (uint32_t)m_s);
      if (!lookup_enum_member(src, vals, val_count, (uint32_t)m_s, m_e - (uint32_t)m_s, val_out)) return false;
      *pos_io = m_e;
      return true;
    }
    if (!lookup_enum_member(src, vals, val_count, id1_s, id1_e - id1_s, val_out)) return false;
    *pos_io = id1_e;
    return true;
  }
  return parse_enum_int(src, lim, pos_io, val_out);
}

static bool emit_enum_body(
  const uint8_t *src,
  uint32_t enum_name_start,
  uint32_t enum_name_len,
  uint32_t body_start,
  uint32_t body_end,
  dts_buf_t *out
) {
  buf_append_cstr(out, "{\n");
  uint32_t pos = body_start;
  bool has_next_num = true;
  int64_t next_num = 0;
  dts_enum_val_t vals[128];
  uint32_t val_count = 0;

  while (pos < body_end) {
    const int64_t next = skip_trivia(src, body_end, pos);
    if (next < 0) return false;
    pos = (uint32_t)next;
    if (pos >= body_end) break;

    if (!is_id_start(src[pos])) return false;
    const uint32_t mstart = pos;
    pos = scan_ident_end(src, body_end, pos);
    if (pos < body_end && src[pos] >= 0x80U) return false;
    const uint32_t mend = pos;

    const int64_t after_name = skip_trivia(src, body_end, pos);
    if (after_name < 0) return false;
    pos = (uint32_t)after_name;

    buf_append_cstr(out, "    ");
    buf_append(out, (const char *)(src + mstart), mend - mstart);

    if (pos < body_end && src[pos] == '=') {
      const int64_t val = skip_trivia(src, body_end, pos + 1U);
      if (val < 0 || (uint32_t)val >= body_end) return false;
      pos = (uint32_t)val;

      if (src[pos] == '"' || src[pos] == '\'') {
        const uint32_t sstart = pos;
        const uint8_t q = src[pos++];
        while (pos < body_end && src[pos] != q) {
          if (src[pos] == '\\' || src[pos] == '\n' || src[pos] == '\r') return false;
          pos++;
        }
        if (pos >= body_end || src[pos] != q) return false;
        pos++;
        buf_append_cstr(out, " = ");
        buf_append(out, (const char *)(src + sstart), pos - sstart);
        has_next_num = false;
      } else {
        int64_t v = 0;
        if (!parse_enum_term(src, enum_name_start, enum_name_len, vals, val_count, body_end, &pos, &v)) return false;
        /* `<<` binds tighter than `|`: `ored` holds the finished operands of `|`, `v` the shift expression being
         * read. Each operator converts its operands to int32 (ECMA-262 ToInt32) and yields one. */
        bool has_ored = false;
        uint32_t ored = 0;
        for (;;) {
          const int64_t op_p = skip_trivia(src, body_end, pos);
          if (op_p < 0) return false;
          pos = (uint32_t)op_p;
          const bool is_shift = pos + 1U < body_end && src[pos] == '<' && src[pos + 1U] == '<';
          const bool is_or = pos < body_end && src[pos] == '|' && (pos + 1U >= body_end || src[pos + 1U] != '|');
          if (!is_shift && !is_or) break;
          const int64_t rhs_p = skip_trivia(src, body_end, pos + (is_shift ? 2U : 1U));
          if (rhs_p < 0 || (uint32_t)rhs_p >= body_end) return false;
          pos = (uint32_t)rhs_p;
          int64_t rhs = 0;
          if (!parse_enum_term(src, enum_name_start, enum_name_len, vals, val_count, body_end, &pos, &rhs)) return false;
          if (is_shift) {
            v = (int32_t)((uint32_t)v << ((uint32_t)rhs & 31U));
          } else {
            ored |= (uint32_t)v;
            has_ored = true;
            v = rhs;
          }
        }
        if (has_ored) v = (int32_t)(ored | (uint32_t)v);
        char numbuf[32];
        int n = snprintf(numbuf, sizeof(numbuf), "%lld", (long long)v);
        if (n <= 0 || (size_t)n >= sizeof(numbuf)) return false;
        buf_append_cstr(out, " = ");
        buf_append(out, numbuf, (size_t)n);
        if (val_count < 128U) {
          vals[val_count].name.start = mstart;
          vals[val_count].name.len = mend - mstart;
          vals[val_count].val = v;
          val_count++;
        }
        next_num = v + 1;
        has_next_num = true;
      }
    } else {
      if (!has_next_num) return false;
      char numbuf[32];
      int n = snprintf(numbuf, sizeof(numbuf), "%lld", (long long)next_num);
      if (n <= 0 || (size_t)n >= sizeof(numbuf)) return false;
      buf_append_cstr(out, " = ");
      buf_append(out, numbuf, (size_t)n);
      if (val_count < 128U) {
        vals[val_count].name.start = mstart;
        vals[val_count].name.len = mend - mstart;
        vals[val_count].val = next_num;
        val_count++;
      }
      next_num++;
    }

    const int64_t after = skip_trivia(src, body_end, pos);
    if (after < 0) return false;
    pos = (uint32_t)after;
    if (pos < body_end) {
      if (src[pos] != ',') return false;
      pos++;
    }
    buf_append_cstr(out, ",\n");
  }
  buf_append_char(out, '}');
  return !out->oom;
}

/* Extracts declared type-parameter names from `<T, U extends X = Y>` into `tparams_set`. */
static bool collect_type_param_names(const uint8_t *src, uint32_t open_angle, uint32_t close_angle_end, dts_set_t *tparams_set) {
  if (!tparams_set || close_angle_end <= open_angle + 2U) return true;
  uint32_t p = open_angle + 1U;
  const uint32_t lim = close_angle_end - 1U;
  uint32_t depth_angle = 0, depth_paren = 0, depth_brace = 0, depth_bracket = 0;
  bool expect_name = true;
  while (p < lim) {
    const int64_t pt = skip_trivia(src, lim, p);
    if (pt < 0) return false;
    p = (uint32_t)pt;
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
 *
 * Every nested literal takes one C frame, and a worker thread may have a small stack: a body nested deeper than
 * DTS_MAX_TYPE_BODY_DEPTH is declined, which leaves the file to TypeScript.
 */
#define DTS_MAX_TYPE_BODY_DEPTH 128U

static bool validate_type_body_annotated(const uint8_t *src, uint32_t body_start, uint32_t body_end, uint32_t depth) {
  if (depth >= DTS_MAX_TYPE_BODY_DEPTH) return false;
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
    uint32_t line_comment_start = UINT32_MAX;
    uint32_t i = p;
    for (; i < body_end; ) {
#ifdef TMT_DTS_USE_SIMD
      if (line_comment_start == UINT32_MAX) {
        i = dts_skip_struct_run(src, i, body_end);
        if (i >= body_end) break;
      }
#endif
      const uint8_t c = src[i];
      if (c == '/' && i + 1U < body_end) {
        if (src[i + 1U] == '/') {
          line_comment_start = i;
          i += 2U;
          while (i < body_end && src[i] != '\n' && src[i] != '\r') i++;
          continue;
        }
        if (src[i + 1U] == '*') {
          uint32_t next = i;
          if (!skip_block_comment(src, body_end, &next, &(bool){false})) return false;
          i = next;
          continue;
        }
      }
      if (c == '"' || c == '\'') {
        line_comment_start = UINT32_MAX;
        const int64_t end = skip_string(src, body_end, i);
        if (end < 0) return false;
        i = (uint32_t)end;
        continue;
      }
      if (c == '`') {
        line_comment_start = UINT32_MAX;
        const int64_t end = skip_template_code(src, body_end, i, 0);
        if (end < 0) return false;
        i = (uint32_t)end;
        continue;
      }
      if (paren == 0 && brace == 0 && bracket == 0 && angle == 0) {
        if (c == ';' || c == ',') { i++; break; }
        if (c == '\n' || c == '\r') {
          /* ASI member boundary in interface / object type literal:
           * if the line did not end with a continuation token and the next line does not start with one,
           * end this member so unannotated ASI members (`bad\n  good: number`) are caught. */
          uint32_t bp = (line_comment_start != UINT32_MAX) ? line_comment_start : i;
          line_comment_start = UINT32_MAX;
          while (bp > p && (src[bp - 1U] == ' ' || src[bp - 1U] == '\t')) bp--;
          if (bp > p) {
            const int64_t nxt = skip_trivia(src, body_end, i + 1U);
            if (nxt > 0 && (uint32_t)nxt < body_end) {
              const uint8_t nc = src[nxt];
              const bool prev_cont = is_continuation_prev(src, bp);
              const bool next_cont = (nc == '|' || nc == '&' || nc == '?' || nc == ':' || nc == '=' ||
                                      nc == '.' || nc == ')' || nc == ']' || nc == '>' || nc == ',' || nc == ';' ||
                                      match_kw(src, body_end, (uint32_t)nxt, "extends", 7));
              if (!prev_cont && !next_cont) { i++; break; }
            }
          }
          i++;
          continue;
        }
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
        if (!validate_type_body_annotated(src, i + 1U, (uint32_t)nb - 1U, depth + 1U)) return false;
        i = (uint32_t)nb;
        continue;
      }
      else if (c == '}') return false;
      else if (c == '[') {
        if (paren == 0 && brace == 0 && bracket == 0 && angle == 0 && !saw_colon) {
          /* Allow index signature `[k: string]: T` or simple identifier/member-chain computed key `[Sym]: T` / `[A.B]: T`. */
          const int64_t nb = skip_balanced(src, body_end, i, '[', ']');
          if (nb < 0) return false;
          bool has_index_colon = false;
          bool simple_chain = true;
          uint32_t cp = i + 1U;
          const uint32_t clim = (uint32_t)nb - 1U;
          for (uint32_t k = cp; k < clim; k++) {
            if (src[k] == ':') has_index_colon = true;
          }
          if (!has_index_colon) {
            /* Check for Mapped Type `[K in ...]` or simple computed key `[Sym]` / `[A.B]`. */
            bool is_mapped_type = false;
            int64_t t1 = skip_trivia(src, clim, cp);
            if (t1 < 0 || (uint32_t)t1 >= clim || !is_id_start(src[t1])) simple_chain = false;
            else {
              uint32_t cur = scan_ident_end(src, clim, (uint32_t)t1);
              int64_t tn = skip_trivia(src, clim, cur);
              if (tn > 0 && (uint32_t)tn < clim && match_kw(src, clim, (uint32_t)tn, "in", 2)) {
                is_mapped_type = true;
              } else {
                for (uint32_t k = cp; k < clim; k++) {
                  if (src[k] == '(' || src[k] == ')') { simple_chain = false; break; }
                }
                while (simple_chain && cur < clim) {
                  tn = skip_trivia(src, clim, cur);
                  if (tn < 0) { simple_chain = false; break; }
                  cur = (uint32_t)tn;
                  if (cur >= clim) break;
                  if (src[cur] != '.') { simple_chain = false; break; }
                  tn = skip_trivia(src, clim, cur + 1U);
                  if (tn < 0 || (uint32_t)tn >= clim || !is_id_start(src[tn])) { simple_chain = false; break; }
                  cur = scan_ident_end(src, clim, (uint32_t)tn);
                }
              }
            }
            if (!is_mapped_type && !simple_chain) return false;
          } else {
            for (uint32_t k = cp; k < clim; k++) {
              if (src[k] == '(' || src[k] == ')') return false;
            }
          }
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
    const bool is_setter_sig = (saw_paren && match_kw(src, body_end, p, "set", 3) &&
                                p + 3U < paren_open && is_ws(src[p + 3U]));
    if (!saw_colon && !is_setter_sig) return false;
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
  if (end <= start || !memchr(src + start, '{', end - start)) return true;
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
        if (!skip_block_comment(src, end, &next, &(bool){false})) return false;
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
    if (c == '`') {
      const int64_t te = skip_template_code(src, end, i, 0);
      if (te < 0) return false;
      i = (uint32_t)te - 1U;
      continue;
    }
    if (c == '{') {
      const int64_t nb = skip_balanced(src, end, i, '{', '}');
      if (nb < 0) return false;
      if (!validate_type_body_annotated(src, i + 1U, (uint32_t)nb - 1U, 0)) return false;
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
  if (c == 'r' && match_kw(src, end, p, "readonly", 8)) { p += 8; return verify_simple_type_atom(src, &p, end, depth + 1U) ? (*pos_io = p, true) : false; }
  if (c == 'k' && match_kw(src, end, p, "keyof", 5)) { p += 5; return verify_simple_type_atom(src, &p, end, depth + 1U) ? (*pos_io = p, true) : false; }
  if (c == 't' && match_kw(src, end, p, "typeof", 6)) {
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
    const uint32_t word = p;
    p = scan_ident_end(src, end, p);
    const uint8_t kw = dv_classify_kw(src + word, p - word);
    if (dv_kw_reserved[kw] && kw != DV_KW_NULL && kw != DV_KW_THIS && kw != DV_KW_TRUE && kw != DV_KW_FALSE && kw != DV_KW_VOID) return false;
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
static int64_t find_top_comma(_array const uint8_t *src, uint32_t pos, uint32_t lim)
  _requires(src._length >= lim && pos <= lim && lim <= 0x7fffffffU)
  _ensures(return == -1 || (return >= (int64_t)pos && return <= (int64_t)lim))
  _ensures((return >= 0 && return < (int64_t)lim) ==> src[(uint32_t)return] == 44)
{
  uint32_t dp = 0, db = 0, dk = 0;
  uint32_t ep = pos;
  while (ep < lim)
    _invariant(_live(ep) && _live(dp) && _live(db) && _live(dk))
    _invariant(ep >= pos && ep <= lim && lim <= src._length)
    _invariant(dp <= ep - pos && db <= ep - pos && dk <= ep - pos)
    _decreases(lim - ep)
  {
#ifdef TMT_DTS_USE_SIMD
    ep = dts_skip_struct_run(src, ep, lim);
    if (ep >= lim) break;
#endif
#ifdef C2PULSE
    const uint32_t prev_ep = ep;
#endif
    const uint8_t ec = src[ep];
    if (ec == ',' && dp == 0U && db == 0U && dk == 0U) return (int64_t)ep;
    if (ec == '"' || ec == '\'')
      _ensures(ep > prev_ep && ep <= lim && dp <= ep - pos && db <= ep - pos && dk <= ep - pos && lim <= src._length)
    {
      const int64_t se = skip_string(src, lim, ep);
      if (se < 0) return -1;
      ep = (uint32_t)se;
    } else {
      if (ec == '(')
        _ensures(dp <= ep + 1U - pos && db <= ep + 1U - pos && dk <= ep + 1U - pos && lim <= src._length)
      {
        dp = dp + 1U;
      } else if (ec == ')') {
        if (dp == 0U) return -1;
        dp = dp - 1U;
      } else if (ec == '{') {
        db = db + 1U;
      } else if (ec == '}') {
        if (db == 0U) return -1;
        db = db - 1U;
      } else if (ec == '[') {
        dk = dk + 1U;
      } else if (ec == ']') {
        if (dk == 0U) return -1;
        dk = dk - 1U;
      }
      ep = ep + 1U;
    }
  }
  return (dp == 0U && db == 0U && dk == 0U) ? (int64_t)lim : -1;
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
    /* Reject reserved keywords that cannot be primary expressions (including `await` and `let`). */
    const uint8_t kw = dv_classify_kw(src + p, id_end - p);
    if ((dv_kw_reserved[kw] && kw != DV_KW_TRUE && kw != DV_KW_FALSE && kw != DV_KW_NULL && kw != DV_KW_THIS) ||
        kw == DV_KW_AWAIT || kw == DV_KW_LET) {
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

static bool verify_type_1pass(const uint8_t *src, uint32_t start, uint32_t end) {
  if (end - start <= 32U && verify_simple_type(src, start, end, 0)) return true;
  return dv_verify_type(src, start, end);
}

static bool verify_expr_1pass(const uint8_t *src, uint32_t start, uint32_t end, bool allow_await) {
  if (end - start <= 32U && verify_simple_expr(src, start, end, 0, allow_await)) return true;
  return dv_verify_expr(src, start, end, allow_await, false);
}

static bool verify_block_1pass(const uint8_t *src, uint32_t open_brace, uint32_t close_brace_end, bool allow_await) {
  return verify_simple_block(src, open_brace, close_brace_end, allow_await) ||
         dv_verify_block(src, open_brace, close_brace_end, allow_await, false, true);
}

/* Single-pass scan + verify for `{ ... }` function/method/if bodies.
 * When `*self_verified_io` is true, verifies and finds the matching `}` in one pass
 * via `dv_verify_block_scan`, avoiding a redundant `skip_balanced_code` pre-scan. */
static int64_t scan_and_verify_block(
  const uint8_t *src,
  uint32_t size,
  uint32_t open_brace,
  bool allow_await,
  bool in_fn,
  bool *self_verified_io
) {
  if (*self_verified_io) {
    /* Fast path for flat single-statement function bodies (e.g. `{ return fn(x); }`):
     * scan up to 96 bytes for `}` with no nested `{`, strings, templates, or comments/regex. */
    if (in_fn && open_brace < size && src[open_brace] == '{') {
      const uint32_t lim = (size - open_brace > 96U) ? (open_brace + 96U) : size;
      uint32_t k = open_brace + 1U;
      for (; k < lim; k++) {
        const uint8_t ch = src[k];
        if (ch == '}') {
          if (verify_simple_block(src, open_brace, k + 1U, allow_await)) {
            return (int64_t)(k + 1U);
          }
          break;
        }
        if (ch == '{' || ch == '\'' || ch == '"' || ch == '`' || ch == '/') break;
      }
    }
    uint32_t end_u = 0;
    if (dv_verify_block_scan(src, size, open_brace, allow_await, false, in_fn, &end_u)) {
      return (int64_t)end_u;
    }
    *self_verified_io = false;
  }
  return skip_balanced_code(src, size, open_brace, '{', '}', 0);
}

/* Soundness check for top-level ASI boundary: allow only EOF or a line break
 * followed by an unambiguous top-level declaration starter or `;`. */
static bool is_safe_toplevel_asi_next(_array const uint8_t *src, uint32_t size, uint32_t end)
  _requires(src._length >= size && end <= size && size <= 0x7fffffffU)
  _ensures(end == size ==> return)
  _ensures((end < size && src[end] != 32 && src[end] != 9 && src[end] != 10 && src[end] != 13 && src[end] != 47) ==> !return)
{
  const int64_t next64 = skip_trivia(src, size, end);
  if (next64 < 0) return false;
  const uint32_t next = (uint32_t)next64;
  if (next >= size) return true;
  if (next == end) return false;
  bool has_nl = false;
  uint32_t i = end;
  while (i < next)
    _invariant(_live(i) && _live(has_nl))
    _invariant(i >= end && i <= next && next < size && size <= src._length)
    _decreases(next - i)
  {
    if (src[i] == '\n' || src[i] == '\r') { has_nl = true; break; }
    i++;
  }
  if (!has_nl) return false;
  return src[next] == ';' ||
         match_kw(src, size, next, "export", 6) ||
         match_kw(src, size, next, "import", 6) ||
         match_kw(src, size, next, "const", 5) ||
         match_kw(src, size, next, "let", 3) ||
         match_kw(src, size, next, "var", 3) ||
         match_kw(src, size, next, "function", 8) ||
         match_kw(src, size, next, "async", 5) ||
         match_kw(src, size, next, "class", 5) ||
         match_kw(src, size, next, "abstract", 8) ||
         match_kw(src, size, next, "interface", 9) ||
         match_kw(src, size, next, "type", 4) ||
         match_kw(src, size, next, "enum", 4) ||
         match_kw(src, size, next, "declare", 7) ||
         match_kw(src, size, next, "if", 2);
}

/* ============================================================================
 * Exported class declaration emitter (explicitly typed members)
 * ============================================================================ */

/* Infers a return type from a function body that contains exactly one `return` statement
 * returning a primitive literal (`true`/`false`/number/string) or `expr as Type`. */
static bool infer_single_return_type(
  const uint8_t *src,
  uint32_t open_brace,
  uint32_t close_brace_end,
  dts_span_t *type_span_out,
  const char **prim_type_out,
  dts_buf_t *synth_type_out
) {
  if (close_brace_end <= open_brace + 1U || src[open_brace] != '{') return false;
  uint32_t i = open_brace + 1U;
  const uint32_t lim = close_brace_end - 1U;
  uint32_t ret_count = 0;
  dts_span_t found_span = { 0, 0 };
  const char *found_prim = NULL;
  bool found_synth = false;

  while (i < lim) {
    const uint8_t c = src[i];
    if (c == '/' && i + 1U < lim) {
      if (src[i + 1U] == '/') { i += 2U; while (i < lim && src[i] != '\n' && src[i] != '\r') i++; continue; }
      if (src[i + 1U] == '*') { uint32_t nx = i; if (!skip_block_comment(src, lim, &nx, &(bool){false})) return false; i = nx; continue; }
    }
    if (c == '/') {
      if (slash_allows_regex(src, i)) {
        const int64_t re = skip_regex_literal(src, lim, i);
        if (re < 0) return false;
        i = (uint32_t)re;
      } else {
        i++;
      }
      continue;
    }
    if (c == '"' || c == '\'') { const int64_t se = skip_string(src, lim, i); if (se < 0) return false; i = (uint32_t)se; continue; }
    if (c == '`') { const int64_t te = skip_template_code(src, lim, i, 0); if (te < 0) return false; i = (uint32_t)te; continue; }
    if (c == '{') {
      /* Nested block / object literal / class body: reject if it contains any `return` keyword
       * (TS typeFromSingleReturnExpression only accepts a direct top-level return statement). */
      const int64_t nb = skip_balanced_code(src, lim, i, '{', '}', 0);
      if (nb < 0) return false;
      uint32_t k = i + 1U;
      const uint32_t klim = (uint32_t)nb - 1U;
      while (k < klim) {
        const uint8_t kc = src[k];
        if (kc == '/' && k + 1U < klim) {
          if (src[k + 1U] == '/') { k += 2U; while (k < klim && src[k] != '\n' && src[k] != '\r') k++; continue; }
          if (src[k + 1U] == '*') { uint32_t nx = k; if (!skip_block_comment(src, klim, &nx, &(bool){false})) return false; k = nx; continue; }
        }
        if (kc == '"' || kc == '\'') { const int64_t se = skip_string(src, klim, k); if (se < 0) return false; k = (uint32_t)se; continue; }
        if (kc == '`') { const int64_t te = skip_template_code(src, klim, k, 0); if (te < 0) return false; k = (uint32_t)te; continue; }
        if (is_id_start(kc)) {
          const uint32_t ke = scan_ident_end(src, klim, k);
          if (ke - k == 6U && memcmp(src + k, "return", 6) == 0 && (k == i + 1U || src[k - 1U] != '.')) {
            return false;
          }
          k = ke;
          continue;
        }
        k++;
      }
      i = (uint32_t)nb;
      continue;
    }
    if (c == '=' && i + 1U < lim && src[i + 1U] == '>') {
      const int64_t after_ar = skip_trivia(src, lim, i + 2U);
      if (after_ar > 0 && (uint32_t)after_ar < lim && src[after_ar] == '{') {
        const int64_t nb = skip_balanced_code(src, lim, (uint32_t)after_ar, '{', '}', 0);
        if (nb < 0) return false;
        i = (uint32_t)nb;
        continue;
      }
      i += 2U;
      continue;
    }
    if (is_id_start(c)) {
      const uint32_t end_id = scan_ident_end(src, lim, i);
      const uint32_t id_len = end_id - i;
      if (id_len == 8U && memcmp(src + i, "function", 8) == 0) {
        /* Skip nested function declaration/expression body */
        const int64_t lp = scan_type_end(src, lim, end_id, '(', '{');
        if (lp > 0 && (uint32_t)lp < lim && src[lp] == '(') {
          const int64_t pe = skip_balanced_code(src, lim, (uint32_t)lp, '(', ')', 0);
          if (pe > 0) {
            const int64_t lb = scan_type_end(src, lim, (uint32_t)pe, '{', ';');
            if (lb > 0 && (uint32_t)lb < lim && src[lb] == '{') {
              const int64_t nb = skip_balanced_code(src, lim, (uint32_t)lb, '{', '}', 0);
              if (nb > 0) { i = (uint32_t)nb; continue; }
            }
          }
        }
        return false;
      }
      /* Braceless control-flow statements (`if (b) return 1;`, `for (...) return 1;`, etc.) cannot host a direct return. */
      if ((i == open_brace + 1U || src[i - 1U] != '.') &&
          ((id_len == 2U && (memcmp(src + i, "if", 2) == 0 || memcmp(src + i, "do", 2) == 0)) ||
           (id_len == 3U && (memcmp(src + i, "for", 3) == 0 || memcmp(src + i, "try", 3) == 0)) ||
           (id_len == 4U && memcmp(src + i, "else", 4) == 0) ||
           (id_len == 5U && (memcmp(src + i, "while", 5) == 0 || memcmp(src + i, "catch", 5) == 0)) ||
           (id_len == 6U && memcmp(src + i, "switch", 6) == 0) ||
           (id_len == 7U && memcmp(src + i, "finally", 7) == 0))) {
        int64_t np = skip_trivia(src, lim, end_id);
        if (np > 0 && (uint32_t)np < lim && src[np] == '(') {
          const int64_t pe = skip_balanced_code(src, lim, (uint32_t)np, '(', ')', 0);
          if (pe < 0) return false;
          np = skip_trivia(src, lim, (uint32_t)pe);
        }
        if (np < 0 || (uint32_t)np >= lim) return false;
        if (src[np] != '{' && !(id_len == 4U && match_kw(src, lim, (uint32_t)np, "if", 2))) {
          return false;
        }
        i = (uint32_t)np;
        continue;
      }
      if (id_len == 6U && memcmp(src + i, "return", 6) == 0 &&
          (i == open_brace + 1U || src[i - 1U] != '.')) {
        ret_count++;
        if (ret_count > 1U) return false;
        const uint32_t ret_kw_end = end_id;
        const int64_t es = skip_trivia(src, lim, ret_kw_end);
        if (es < 0 || (uint32_t)es >= lim) return false;
        /* JS ASI: a newline between `return` and the expression means `return;` (void), not returning the next line. */
        for (uint32_t nl = ret_kw_end; nl < (uint32_t)es; nl++) {
          if (src[nl] == '\n' || src[nl] == '\r') return false;
        }
        bool has_semi = false;
        const int64_t se = scan_stmt_end_asi(src, lim, (uint32_t)es, false, false, false, &has_semi, NULL);
        if (se < 0) return false;
        const uint32_t expr_end = has_semi ? (uint32_t)se - 1U : (uint32_t)se;
        const dts_span_t esp = trim_span(src, (uint32_t)es, expr_end);
        if (esp.len == 0) return false;
        if ((esp.len == 4U && memcmp(src + esp.start, "true", 4) == 0) ||
            (esp.len == 5U && memcmp(src + esp.start, "false", 5) == 0)) {
          found_prim = "boolean";
        } else if (src[esp.start] == '"' || src[esp.start] == '\'') {
          const int64_t sq = skip_string(src, esp.start + esp.len, esp.start);
          if (sq == (int64_t)(esp.start + esp.len)) found_prim = "string";
        } else if ((src[esp.start] >= '0' && src[esp.start] <= '9') ||
                   (src[esp.start] == '-' && esp.len > 1U && src[esp.start + 1U] >= '0' && src[esp.start + 1U] <= '9')) {
          bool all_num = true;
          for (uint32_t ni = (src[esp.start] == '-') ? 1U : 0U; ni < esp.len; ni++) {
            if (!((src[esp.start + ni] >= '0' && src[esp.start + ni] <= '9') || src[esp.start + ni] == '.')) {
              all_num = false; break;
            }
          }
          if (all_num) found_prim = "number";
        }
        if (!found_prim) {
          if (!find_top_as_type(src, esp.start, esp.start + esp.len, &found_span)) {
            /* Also allow returning an explicitly-typed arrow function: `return (params): Ret => ...` */
            bool arrow_ok = false;
            if (synth_type_out && src[esp.start] == '(') {
              const uint32_t elim = esp.start + esp.len;
              const int64_t pe = skip_balanced(src, elim, esp.start, '(', ')');
              if (pe > 0) {
                const int64_t rp = skip_trivia(src, elim, (uint32_t)pe);
                if (rp > 0 && (uint32_t)rp < elim && src[rp] == ':') {
                  const int64_t rs = skip_trivia(src, elim, (uint32_t)rp + 1U);
                  const int64_t ar = (rs > 0 && (uint32_t)rs < elim) ? scan_arrow_ret_end(src, elim, (uint32_t)rs) : -1;
                  if (ar > 0) {
                    const dts_span_t r_sp = trim_span(src, (uint32_t)rs, (uint32_t)ar);
                    char sfp[128];
                    dts_buf_t fp_buf;
                    buf_init_stack(&fp_buf, sfp, sizeof(sfp));
                    if (r_sp.len > 0 && !span_contains_line_comment(src, r_sp) &&
                        format_params(src, esp.start + 1U, (uint32_t)pe - 1U, false, &fp_buf, NULL, NULL)) {
                      buf_append_char(synth_type_out, '(');
                      buf_append(synth_type_out, fp_buf.data, fp_buf.len);
                      buf_append_cstr(synth_type_out, ") => ");
                      buf_append(synth_type_out, (const char *)(src + r_sp.start), r_sp.len);
                      arrow_ok = !synth_type_out->oom;
                      found_synth = arrow_ok;
                    }
                    buf_free(&fp_buf);
                  }
                }
              }
            }
            if (!arrow_ok) return false;
          }
        }
        i = (uint32_t)se;
        continue;
      }
      i = end_id;
      continue;
    }
    i++;
  }
  if (ret_count != 1U) return false;
  (void)found_synth;
  *type_span_out = found_span;
  *prim_type_out = found_prim;
  return true;
}

static bool verify_tparams_1pass(const uint8_t *src, uint32_t lt_pos, uint32_t gt_end);
static bool verify_heritage_header_1pass(const uint8_t *src, uint32_t nend, uint32_t brace_at, bool allow_implements);

static int64_t find_fn_body_brace(const uint8_t *src, uint32_t size, uint32_t start);
static int64_t scan_arrow_ret_end(const uint8_t *src, uint32_t end, uint32_t pos);
static bool emit_as_const_type(const uint8_t *src, uint32_t start, uint32_t end, dts_buf_t *out);

/* Extracts the function type `[<T>](params) => ret` from an annotated arrow function expression
 * `[async] [<T>](params): ret => body`. Returns true if successfully emitted into `out`. */
static bool emit_arrow_fn_type(
  const uint8_t *src,
  uint32_t start,
  uint32_t end,
  dts_buf_t *out,
  dts_set_t *tparams_set
) {
  uint32_t p = start;
  const int64_t t0 = skip_trivia(src, end, p);
  if (t0 < 0 || (uint32_t)t0 >= end) return false;
  p = (uint32_t)t0;
  if (match_kw(src, end, p, "async", 5)) {
    const int64_t ta = skip_trivia(src, end, p + 5U);
    if (ta < 0 || (uint32_t)ta >= end) return false;
    p = (uint32_t)ta;
  }
  dts_span_t tp = { 0, 0 };
  if (src[p] == '<') {
    const int64_t tpe = skip_balanced(src, end, p, '<', '>');
    if (tpe < 0) return false;
    tp.start = p;
    tp.len = (uint32_t)tpe - p;
    if (tparams_set && !collect_type_param_names(src, p, (uint32_t)tpe, tparams_set)) return false;
    const int64_t ap = skip_trivia(src, end, (uint32_t)tpe);
    if (ap < 0 || (uint32_t)ap >= end) return false;
    p = (uint32_t)ap;
  }
  if (src[p] != '(') return false;
  const int64_t pe = skip_balanced_code(src, end, p, '(', ')', 0);
  if (pe < 0) return false;
  const int64_t ac = skip_trivia(src, end, (uint32_t)pe);
  if (ac < 0 || (uint32_t)ac >= end || src[ac] != ':') return false;
  const int64_t rs = skip_trivia(src, end, (uint32_t)ac + 1U);
  if (rs < 0 || (uint32_t)rs >= end) return false;
  const int64_t arrow = scan_arrow_ret_end(src, end, (uint32_t)rs);
  if (arrow < 0) return false;
  const dts_span_t ret = trim_span(src, (uint32_t)rs, (uint32_t)arrow);
  if (ret.len == 0 || span_contains_line_comment(src, ret)) return false;
  if (!validate_type_expr_annotated(src, ret.start, ret.start + ret.len)) return false;
  char stack_fp[256];
  dts_buf_t fparams;
  buf_init_stack(&fparams, stack_fp, sizeof(stack_fp));
  if (!format_params(src, p + 1U, (uint32_t)pe - 1U, false, &fparams, NULL, NULL)) {
    buf_free(&fparams);
    return false;
  }
  if (tp.len > 0) buf_append(out, (const char *)(src + tp.start), tp.len);
  buf_append_char(out, '(');
  buf_append(out, fparams.data, fparams.len);
  buf_append_cstr(out, ") => ");
  buf_append(out, (const char *)(src + ret.start), ret.len);
  buf_free(&fparams);
  return !out->oom;
}

/* Extracts function type `[<T>](params) => ret` from `[async] function[*] [name][<T>](params): ret { ... }`. */
static bool emit_fn_expr_type(
  const uint8_t *src,
  uint32_t start,
  uint32_t end,
  dts_buf_t *out,
  dts_set_t *tparams_set
) {
  uint32_t p = start;
  const int64_t t0 = skip_trivia(src, end, p);
  if (t0 < 0 || (uint32_t)t0 >= end) return false;
  p = (uint32_t)t0;
  if (match_kw(src, end, p, "async", 5)) {
    const int64_t ta = skip_trivia(src, end, p + 5U);
    if (ta < 0 || (uint32_t)ta >= end) return false;
    p = (uint32_t)ta;
  }
  if (!match_kw(src, end, p, "function", 8)) return false;
  int64_t t1 = skip_trivia(src, end, p + 8U);
  if (t1 < 0 || (uint32_t)t1 >= end) return false;
  p = (uint32_t)t1;
  if (src[p] == '*') {
    t1 = skip_trivia(src, end, p + 1U);
    if (t1 < 0 || (uint32_t)t1 >= end) return false;
    p = (uint32_t)t1;
  }
  if (is_id_start(src[p])) {
    p = scan_ident_end(src, end, p);
    t1 = skip_trivia(src, end, p);
    if (t1 < 0 || (uint32_t)t1 >= end) return false;
    p = (uint32_t)t1;
  }
  dts_span_t tp = { 0, 0 };
  if (src[p] == '<') {
    const int64_t tpe = skip_balanced(src, end, p, '<', '>');
    if (tpe < 0) return false;
    tp.start = p;
    tp.len = (uint32_t)tpe - p;
    if (tparams_set && !collect_type_param_names(src, p, (uint32_t)tpe, tparams_set)) return false;
    t1 = skip_trivia(src, end, (uint32_t)tpe);
    if (t1 < 0 || (uint32_t)t1 >= end) return false;
    p = (uint32_t)t1;
  }
  if (src[p] != '(') return false;
  const int64_t pe = skip_balanced_code(src, end, p, '(', ')', 0);
  if (pe < 0) return false;
  const int64_t ac = skip_trivia(src, end, (uint32_t)pe);
  if (ac < 0 || (uint32_t)ac >= end || src[ac] != ':') return false;
  const int64_t rs = skip_trivia(src, end, (uint32_t)ac + 1U);
  if (rs < 0 || (uint32_t)rs >= end) return false;
  const int64_t brace = find_fn_body_brace(src, end, (uint32_t)rs);
  if (brace < 0 || (uint32_t)brace >= end || src[brace] != '{') return false;
  const dts_span_t ret = trim_span(src, (uint32_t)rs, (uint32_t)brace);
  if (ret.len == 0 || span_contains_line_comment(src, ret)) return false;
  if (!validate_type_expr_annotated(src, ret.start, ret.start + ret.len)) return false;
  char stack_fp[256];
  dts_buf_t fparams;
  buf_init_stack(&fparams, stack_fp, sizeof(stack_fp));
  if (!format_params(src, p + 1U, (uint32_t)pe - 1U, false, &fparams, NULL, NULL)) {
    buf_free(&fparams);
    return false;
  }
  if (tp.len > 0) buf_append(out, (const char *)(src + tp.start), tp.len);
  buf_append_char(out, '(');
  buf_append(out, fparams.data, fparams.len);
  buf_append_cstr(out, ") => ");
  buf_append(out, (const char *)(src + ret.start), ret.len);
  buf_free(&fparams);
  return !out->oom;
}

static bool emit_class_decl(
  const uint8_t *src,
  uint32_t size,
  uint32_t class_kw_pos,
  bool is_exported,
  bool is_abstract,
  dts_buf_t *decls,
  dts_set_t *tparams_set,
  dts_set_t *seen_values,
  uint32_t *next_pos_out,
  bool *self_verified_io,
  bool is_default,
  uint32_t *private_refs_io /* counts the `.#name` references checked against the names of this class */
) {
  int64_t p = skip_trivia(src, size, class_kw_pos + 5U);
  if (p < 0 || (uint32_t)p >= size) return false;
  const uint32_t name_start = (uint32_t)p;
  const bool is_anonymous = is_default && (src[p] == '{' || src[p] == '<' || match_kw(src, size, name_start, "extends", 7) ||
                                           match_kw(src, size, name_start, "implements", 10));
  if (!is_anonymous && !is_id_start(src[p])) return false;
  const uint32_t name_end = is_anonymous ? name_start : scan_ident_end(src, size, name_start);
  if (!is_anonymous && ((name_end < size && src[name_end] >= 0x80U) ||
      !dts_is_valid_binding_ident(src, name_start, name_end - name_start))) return false;
  if (*self_verified_io && seen_values && !is_anonymous) {
    if (!set_insert_unique_ex(seen_values, name_start, name_end - name_start, is_exported)) {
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
  if (*self_verified_io && !verify_heritage_header_1pass(src, name_end, (uint32_t)brace_at, true)) {
    *self_verified_io = false;
  }
  const dts_span_t header_tail = trim_span(src, name_end, (uint32_t)brace_at);
  if (span_contains_line_comment(src, header_tail)) return false;
  /* Decline complex heritage expressions like `extends factory()`, `extends A || B`, or `extends foo!.bar` (TS9021),
   * while allowing default type arguments `<T = any>` inside `<...>`. */
  {
    uint32_t hd = 0;
    for (uint32_t hi = 0; hi < header_tail.len; hi++) {
      const uint8_t hc = src[header_tail.start + hi];
      if (hc == '<') { hd++; continue; }
      if (hc == '>') { if (hd > 0) hd--; continue; }
      if (hd == 0 && (hc == '(' || hc == ')' || hc == '[' || hc == ']' || hc == '!' || hc == '=' || hc == '?' ||
                      hc == '|' || hc == '&' || hc == '+' || hc == '-' || hc == '*' || hc == '/' || hc == '%' ||
                      hc == '^' || hc == '~' || hc == ':' || hc == ';' || hc == '\'' || hc == '"' || hc == '`')) {
        return false;
      }
    }
  }

  const int64_t body_end = skip_balanced_code(src, size, (uint32_t)brace_at, '{', '}', 0);
  if (body_end < 0) return false;

  char stack_ctor[256];
  char stack_members[1024];
  dts_buf_t ctor_props;
  dts_buf_t members;
  buf_init_stack(&ctor_props, stack_ctor, sizeof(stack_ctor));
  buf_init_stack(&members, stack_members, sizeof(stack_members));

  bool ok = true;
  bool has_es_private = false;
  dts_span_t private_names[64];
  uint32_t private_count = 0;
  uint32_t mp = (uint32_t)brace_at + 1U;
  const uint32_t mlim = (uint32_t)body_end - 1U;
  dts_span_t last_getter_name = { 0, 0 };
  dts_span_t last_getter_type = { 0, 0 };
  bool last_getter_static = false;
  /* Overload signature waiting for the next signature or the implementation of the same member. */
  enum { OV_NONE, OV_SIGNATURE, OV_NEXT_MEMBER } ov_state = OV_NONE;
  dts_span_t ov_name = { 0, 0 };
  bool ov_static = false, ov_opt = false;
  uint8_t ov_vis = 0;

  while (mp < mlim) {
    const int64_t t = skip_trivia(src, mlim, mp);
    if (t < 0) { ok = false; break; }
    mp = (uint32_t)t;
    if (mp >= mlim) break;
    if (src[mp] == ';') { mp++; continue; }
    if (src[mp] == '@') { ok = false; break; }
    /* An overload signature must be followed by the same member; only an optional method may stand alone. */
    if (ov_state == OV_NEXT_MEMBER && !ov_opt) { ok = false; break; }
    ov_state = ov_state == OV_SIGNATURE ? OV_NEXT_MEMBER : OV_NONE;

    /* Parse member modifiers. */
    uint8_t vis = 0; /* 0=none, 1=public, 2=protected, 3=private */
    bool m_static = false, m_readonly = false, m_abstract = false, m_async = false;
    bool m_get = false, m_set = false, m_override = false, m_gen = false, m_declare = false;

    for (;;) {
      const int64_t nt = skip_trivia(src, mlim, mp);
      if (nt < 0) { ok = false; break; }
      mp = (uint32_t)nt;
      if (match_kw(src, mlim, mp, "public", 6) && vis == 0) { vis = 1; mp += 6; }
      else if (match_kw(src, mlim, mp, "protected", 9) && vis == 0) { vis = 2; mp += 9; }
      else if (match_kw(src, mlim, mp, "private", 7) && vis == 0) { vis = 3; mp += 7; }
      else if (match_kw(src, mlim, mp, "static", 6) && !m_static) { m_static = true; mp += 6; }
      else if (match_kw(src, mlim, mp, "readonly", 8) && !m_readonly) { m_readonly = true; mp += 8; }
      else if (match_kw(src, mlim, mp, "abstract", 8) && !m_abstract) {
        m_abstract = true;
        mp += 8;
        if (mp < mlim && (src[mp] == '\n' || src[mp] == '\r')) { ok = false; break; } /* a field named `abstract` */
      }
      else if (match_kw(src, mlim, mp, "async", 5) && !m_async) { m_async = true; mp += 5; }
      else if (match_kw(src, mlim, mp, "override", 8) && !m_override && !m_async && !m_readonly) {
        /* `override` is dropped from .d.ts. Accept it only as a modifier directly followed by a member
         * name (or `get`/`async`/`readonly`) on the same line; misordered modifiers fall back. */
        const int64_t ov = skip_trivia(src, mlim, mp + 8U);
        if (ov < 0 || (uint32_t)ov >= mlim || !is_id_start(src[ov]) ||
            memchr(src + mp, '\n', (uint32_t)ov - mp) || memchr(src + mp, '\r', (uint32_t)ov - mp) ||
            match_kw(src, mlim, (uint32_t)ov, "public", 6) || match_kw(src, mlim, (uint32_t)ov, "protected", 9) ||
            match_kw(src, mlim, (uint32_t)ov, "private", 7) || match_kw(src, mlim, (uint32_t)ov, "static", 6) ||
            match_kw(src, mlim, (uint32_t)ov, "abstract", 8)) {
          ok = false; break;
        }
        m_override = true; mp += 8;
      }
      else if (match_kw(src, mlim, mp, "declare", 7) && !m_declare && !m_async && !m_abstract && !m_override) {
        /* `declare` is dropped from .d.ts. It is a modifier only when a member name follows on the same line. */
        const int64_t dn = skip_trivia(src, mlim, mp + 7U);
        if (dn < 0 || (uint32_t)dn >= mlim || !is_id_start(src[dn]) ||
            memchr(src + mp, '\n', (uint32_t)dn - mp) || memchr(src + mp, '\r', (uint32_t)dn - mp)) {
          ok = false; break;
        }
        m_declare = true; mp += 7;
      }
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
    /* Static initialization block `static { ... }` declares nothing and is dropped from .d.ts.
     * Its body has its own `await`/`return`/`arguments` rules, so the caller's full syntax check decides. */
    if (src[mp] == '{') {
      if (!m_static || vis != 0 || m_readonly || m_abstract || m_async || m_override) { ok = false; break; }
      const int64_t sb_end = skip_balanced_code(src, mlim, mp, '{', '}', 0);
      if (sb_end < 0) { ok = false; break; }
      *self_verified_io = false;
      mp = (uint32_t)sb_end;
      continue;
    }

    /* Index signature `[static] [readonly] [key: K]: V`. A computed member name is not one. */
    if (src[mp] == '[') {
      if (vis != 0 || m_abstract || m_async || m_override || m_declare) { ok = false; break; }
      dv_t ix = dv_init(src, mp, mlim, false, false, false);
      if (!dv_next(&ix) || !dv_next(&ix) || !dv_is_binding_id(&ix)) { ok = false; break; }
      const dv_tok_t key = ix.tok;
      if (!dv_next(&ix) || !dv_is_punc(&ix, ':') || !dv_next(&ix)) { ok = false; break; }
      const uint32_t key_type = ix.tok.start;
      if (!dv_parse_type(&ix, 0) || !dv_is_punc(&ix, ']')) { ok = false; break; }
      const dts_span_t kt = trim_span(src, key_type, ix.tok.start);
      if (!dv_next(&ix) || !dv_is_punc(&ix, ':') || !dv_next(&ix)) { ok = false; break; }
      const uint32_t val_type = ix.tok.start;
      if (!dv_parse_type(&ix, 0) ||
          (!dv_is_punc(&ix, ';') && ix.tok.kind != DV_TOK_EOF && !ix.tok.had_nl)) { ok = false; break; }
      const dts_span_t vt = trim_span(src, val_type, ix.tok.start);
      /* The spans run to the next token, so a comment at their end would swallow what is appended. */
      if (memchr(src + kt.start, '/', kt.len) || memchr(src + vt.start, '/', vt.len) ||
          !validate_type_expr_annotated(src, vt.start, vt.start + vt.len)) { ok = false; break; }
      mp = ix.tok.start;
      buf_append_cstr(&members, "    ");
      if (m_static) buf_append_cstr(&members, "static ");
      if (m_readonly) buf_append_cstr(&members, "readonly ");
      buf_append_char(&members, '[');
      buf_append(&members, (const char *)(src + key.start), key.end - key.start);
      buf_append_cstr(&members, ": ");
      buf_append(&members, (const char *)(src + kt.start), kt.len);
      buf_append_cstr(&members, "]: ");
      buf_append(&members, (const char *)(src + vt.start), vt.len);
      buf_append_cstr(&members, ";\n");
      continue;
    }

    /* Generator method `*name` / `async *name`: `*` and `async` are dropped from .d.ts. */
    if (src[mp] == '*') {
      if (m_abstract || m_readonly) { ok = false; break; }
      const int64_t after_star = skip_trivia(src, mlim, mp + 1U);
      if (after_star < 0 || (uint32_t)after_star >= mlim ||
          (!is_id_start(src[after_star]) && src[after_star] != '#')) { ok = false; break; }
      mp = (uint32_t)after_star;
      m_gen = true;
      *self_verified_io = false; /* `yield` bodies are validated by the caller's full syntax check. */
    }

    /* Check `get` / `set` accessor prefix (only if followed by another identifier or `#private`). */
    if ((match_kw(src, mlim, mp, "get", 3) || match_kw(src, mlim, mp, "set", 3)) && !m_readonly && !m_async && !m_gen) {
      const bool is_get = (src[mp] == 'g');
      const int64_t after_gs = skip_trivia(src, mlim, mp + 3U);
      if (after_gs > 0 && (uint32_t)after_gs < mlim &&
          (is_id_start(src[after_gs]) || src[after_gs] == '#')) {
        if (is_get) m_get = true; else m_set = true;
        mp = (uint32_t)after_gs;
      }
    }

    /* ES private member (`#field` / `#method`): TS emits a single `#private;` at the top of the class. */
    if (src[mp] == '#') {
      if (vis != 0 || m_abstract || m_declare) { ok = false; break; }
      if (mp + 1U >= mlim || !is_id_start(src[mp + 1U])) { ok = false; break; }
      const uint32_t pname_end = scan_ident_end(src, mlim, mp + 1U);
      const int64_t ap = skip_trivia(src, mlim, pname_end);
      if (ap < 0 || (uint32_t)ap >= mlim) { ok = false; break; }
      uint32_t qp = (uint32_t)ap;
      if (m_gen && src[qp] != '<' && src[qp] != '(') { ok = false; break; }
      /* A second declaration of the name (a getter and setter pair included) is left to the full check. */
      const dts_span_t pname = { mp, pname_end - mp };
      if (m_get || m_set || m_override || private_count == 64U || (pname_end < mlim && src[pname_end] >= 0x80U) ||
          (pname.len == 12U && memcmp(src + mp, "#constructor", 12) == 0)) {
        *self_verified_io = false;
      } else {
        for (uint32_t k = 0; k < private_count; k++) {
          if (private_names[k].len == pname.len && memcmp(src + private_names[k].start, src + mp, pname.len) == 0) *self_verified_io = false;
        }
        private_names[private_count++] = pname;
      }
      if (src[qp] == '<' || src[qp] == '(') {
        if (m_readonly) *self_verified_io = false;
        if (src[qp] == '<') {
          const int64_t tpe = skip_balanced(src, mlim, qp, '<', '>');
          if (tpe < 0) { ok = false; break; }
          if (*self_verified_io && !verify_tparams_1pass(src, qp, (uint32_t)tpe)) *self_verified_io = false;
          const int64_t ap2 = skip_trivia(src, mlim, (uint32_t)tpe);
          if (ap2 < 0 || (uint32_t)ap2 >= mlim || src[ap2] != '(') { ok = false; break; }
          qp = (uint32_t)ap2;
        }
        const int64_t pe = skip_balanced_code(src, mlim, qp, '(', ')', 0);
        if (pe < 0) { ok = false; break; }
        const int64_t after_pe = skip_trivia(src, mlim, (uint32_t)pe);
        if (after_pe < 0 || (uint32_t)after_pe >= mlim) { ok = false; break; }
        const bool has_ret = src[after_pe] == ':';
        const int64_t ret_at = has_ret ? skip_trivia(src, mlim, (uint32_t)after_pe + 1U) : after_pe;
        const int64_t bpos = has_ret && ret_at > 0 && (uint32_t)ret_at < mlim ? find_fn_body_brace(src, mlim, (uint32_t)ret_at) : ret_at;
        if (bpos < 0 || (uint32_t)bpos >= mlim || src[bpos] != '{') { ok = false; break; }
        if (*self_verified_io && !dv_verify_params(src, qp, (uint32_t)pe)) *self_verified_io = false;
        if (*self_verified_io && has_ret) {
          const dts_span_t rt = trim_span(src, (uint32_t)ret_at, (uint32_t)bpos);
          if (rt.len == 0 || !verify_type_1pass(src, rt.start, rt.start + rt.len)) *self_verified_io = false;
        }
        const int64_t bend = scan_and_verify_block(src, mlim, (uint32_t)bpos, m_async, true, self_verified_io);
        if (bend < 0) { ok = false; break; }
        mp = (uint32_t)bend;
      } else {
        /* A name alone on its line ends there: what comes next is another member. */
        const bool bare = memchr(src + pname_end, '\n', qp - pname_end) && src[qp] != '?' && src[qp] != '!' && src[qp] != ':' && src[qp] != '=';
        bool checked = bare;
        if (bare) mp = qp;
        if (!bare && *self_verified_io && !m_async) {
          /* `#name[?|!][: T][= value]` up to `;`, a line end or the end of the class */
          dv_t fd = dv_init(src, qp, mlim, false, false, false);
          checked = dv_next(&fd);
          if (checked && (dv_is_punc(&fd, '?') || dv_is_punc(&fd, '!'))) checked = dv_next(&fd);
          if (checked && dv_is_punc(&fd, ':')) checked = dv_next(&fd) && dv_parse_type(&fd, 0);
          if (checked && fd.tok.kind == DV_TOK_ASSIGN && fd.tok.ch == '=' && fd.tok.end - fd.tok.start == 1U) {
            checked = dv_next(&fd) && dv_parse_expr(&fd, 0, false, true);
          }
          if (checked) checked = dv_is_punc(&fd, ';') || fd.tok.kind == DV_TOK_EOF || (fd.tok.had_nl && fd.tok.kind != DV_TOK_PUNC);
          if (checked) mp = fd.tok.start;
        }
        if (!checked) {
          *self_verified_io = false;
          const int64_t fend = scan_stmt_end_asi(src, mlim, qp, true, true, false, NULL, NULL);
          if (fend < 0) { ok = false; break; }
          mp = (uint32_t)fend;
        }
      }
      has_es_private = true;
      continue;
    }

    if (!is_id_start(src[mp])) { ok = false; break; }
    const uint32_t mname_start = mp;
    const uint32_t mname_end = scan_ident_end(src, mlim, mp);
    if (mname_end < mlim && src[mname_end] >= 0x80U) { ok = false; break; }
    const dts_span_t mname = { mname_start, mname_end - mname_start };
    const bool is_ctor = (!m_static && !m_readonly && !m_abstract && !m_async && !m_get && !m_set &&
                          mname.len == 11U && memcmp(src + mname.start, "constructor", 11) == 0);
    if (is_ctor && (m_override || m_gen)) { ok = false; break; }
    if (m_declare && (is_ctor || m_get || m_set || m_gen)) { ok = false; break; }

    int64_t after_name = skip_trivia(src, mlim, mname_end);
    if (after_name < 0 || (uint32_t)after_name >= mlim) { ok = false; break; }
    mp = (uint32_t)after_name;

    bool m_opt = false;
    bool m_def_assign = false;
    if (src[mp] == '?') {
      if (is_ctor || m_get || m_set) { ok = false; break; }
      m_opt = true;
      after_name = skip_trivia(src, mlim, mp + 1U);
      if (after_name < 0 || (uint32_t)after_name >= mlim) { ok = false; break; }
      mp = (uint32_t)after_name;
    } else if (src[mp] == '!') {
      /* Definite assignment assertion `x!: T` -> stripped in .d.ts (`x: T;`). */
      if (is_ctor || m_get || m_set || m_abstract) { ok = false; break; }
      m_def_assign = true;
      after_name = skip_trivia(src, mlim, mp + 1U);
      if (after_name < 0 || (uint32_t)after_name >= mlim || src[after_name] != ':') { ok = false; break; }
      mp = (uint32_t)after_name;
    }

    /* Optional type parameters on method */
    dts_span_t tparams = { 0, 0 };
    if (src[mp] == '<') {
      if (is_ctor || m_get || m_set) { ok = false; break; }
      const int64_t tp_end = skip_balanced(src, mlim, mp, '<', '>');
      if (tp_end < 0) { ok = false; break; }
      if (!collect_type_param_names(src, mp, (uint32_t)tp_end, tparams_set)) { ok = false; break; }
      if (*self_verified_io && !verify_tparams_1pass(src, mp, (uint32_t)tp_end)) {
        *self_verified_io = false;
      }
      tparams.start = mp;
      tparams.len = (uint32_t)tp_end - mp;
      after_name = skip_trivia(src, mlim, (uint32_t)tp_end);
      if (after_name < 0 || (uint32_t)after_name >= mlim) { ok = false; break; }
      mp = (uint32_t)after_name;
    }

    /* A generator must be a non-optional method. */
    if (m_gen && (src[mp] != '(' || m_opt || m_def_assign)) { ok = false; break; }

    if (src[mp] == '(') {
      /* Constructor, method, getter, or setter */
      if (m_readonly || m_declare) { ok = false; break; }
      const int64_t paren_end = skip_balanced(src, mlim, mp, '(', ')');
      if (paren_end < 0) { ok = false; break; }

      /* Find where the header ends: at a body `{`, or, for an overload signature, at `;` or a line end. */
      const bool may_overload = !m_abstract && !m_get && !m_set && !m_gen;
      int64_t body_at = -1;
      dts_span_t sig_type = { 0, 0 };
      uint32_t sig_next = 0;
      bool is_sig = false;
      if (may_overload) {
        const int64_t hp = skip_trivia(src, mlim, (uint32_t)paren_end);
        if (hp < 0) { ok = false; break; }
        if ((uint32_t)hp < mlim && src[hp] == '{') {
          body_at = hp;
        } else if ((uint32_t)hp < mlim && src[hp] == ':') {
          if (is_ctor) { ok = false; break; }
          const int64_t rs = skip_trivia(src, mlim, (uint32_t)hp + 1U);
          if (rs < 0 || (uint32_t)rs >= mlim) { ok = false; break; }
          const uint8_t *nl_at = (const uint8_t *)memchr(src + rs, '\n', mlim - (uint32_t)rs);
          uint32_t hlim = nl_at ? (uint32_t)(nl_at - src) : mlim;
          int64_t hend = memchr(src + rs, '{', hlim - (uint32_t)rs) ? find_fn_body_brace(src, hlim, (uint32_t)rs) : -1;
          if (hend < 0 || (uint32_t)hend >= hlim || src[hend] != '{') {
            bool sig_semi = false;
            const int64_t send = scan_stmt_end_asi(src, mlim, (uint32_t)rs, true, true, true, &sig_semi, NULL);
            hlim = send > 0 ? (uint32_t)send : mlim;
            hend = find_fn_body_brace(src, hlim, (uint32_t)rs);
            is_sig = send > 0 && (hend < 0 || (uint32_t)hend >= hlim || src[hend] != '{');
            if (is_sig) {
              sig_type = trim_span(src, (uint32_t)rs, sig_semi ? hlim - 1U : hlim);
              sig_next = hlim;
              if (sig_type.len == 0 || span_contains_line_comment(src, sig_type) || (vis != 3 &&
                  !validate_type_expr_annotated(src, sig_type.start, sig_type.start + sig_type.len))) { ok = false; break; }
            }
          }
          if (!is_sig) body_at = hend;
        } else if (is_ctor) {
          is_sig = true;
          sig_next = (uint32_t)hp;
          if (sig_next < mlim && src[sig_next] != ';' && !memchr(src + paren_end, '\n', sig_next - (uint32_t)paren_end)) { ok = false; break; }
        } else {
          ok = false; break;
        }
        /* TypeScript writes one `private constructor();` per signature, which is left to it. */
        if (is_sig && (m_async || (is_ctor && vis == 3))) { ok = false; break; }
      }

      const bool ov_match = ov_state == OV_NEXT_MEMBER && may_overload && ov_static == m_static && ov_vis == vis &&
        ov_name.len == mname.len && memcmp(src + ov_name.start, src + mname.start, mname.len) == 0;
      if (ov_match) ov_state = OV_NONE;
      if (is_sig) {
        ov_state = OV_SIGNATURE;
        ov_name = mname;
        ov_static = m_static;
        ov_vis = vis;
        ov_opt = m_opt;
        /* A signature leaves nothing in the JavaScript, so nothing after this would find an error in it. */
        if (!dv_verify_params(src, mp, (uint32_t)paren_end) ||
            (sig_type.len > 0 && !verify_type_1pass(src, sig_type.start, sig_type.start + sig_type.len))) { ok = false; break; }
        /* A private method is declared by its first signature. */
        if (vis == 3 && !is_ctor) {
          if (!ov_match) {
            buf_append_cstr(&members, m_static ? "    private static " : "    private ");
            buf_append(&members, (const char *)(src + mname.start), mname.len);
            buf_append_cstr(&members, ";\n");
          }
          mp = sig_next;
          continue;
        }
      } else if (ov_match) {
        /* The implementation of an overloaded member is not declared, except for its parameter properties. */
        if (body_at < 0 || (uint32_t)body_at >= mlim || src[body_at] != '{') { ok = false; break; }
        if (!dv_verify_params(src, mp, (uint32_t)paren_end)) {
          *self_verified_io = false;
          if (is_ctor) {
            char stack_ip[256];
            char stack_is[256];
            dts_buf_t impl_params;
            dts_buf_t impl_props;
            buf_init_stack(&impl_params, stack_ip, sizeof(stack_ip));
            buf_init_stack(&impl_props, stack_is, sizeof(stack_is));
            ok = format_params(src, mp + 1U, (uint32_t)paren_end - 1U, true, &impl_params, &impl_props, NULL);
            if (ok && impl_props.len > 0) buf_append(&ctor_props, impl_props.data, impl_props.len);
            if (impl_props.oom) ok = false;
            buf_free(&impl_params);
            buf_free(&impl_props);
            if (!ok) break;
          }
        }
        if (*self_verified_io && !is_ctor) {
          const int64_t hp = skip_trivia(src, mlim, (uint32_t)paren_end);
          if (hp != body_at) {
            const dts_span_t it = trim_span(src, (uint32_t)hp + 1U, (uint32_t)body_at);
            if (it.len == 0 || !verify_type_1pass(src, it.start, it.start + it.len)) *self_verified_io = false;
          }
        }
        const int64_t ibody_end = scan_and_verify_block(src, mlim, (uint32_t)body_at, m_async, true, self_verified_io);
        if (ibody_end < 0) { ok = false; break; }
        mp = (uint32_t)ibody_end;
        continue;
      }

      char stack_fp[256];
      char stack_pp[256];
      dts_buf_t fparams;
      dts_buf_t pprops;
      buf_init_stack(&fparams, stack_fp, sizeof(stack_fp));
      buf_init_stack(&pprops, stack_pp, sizeof(stack_pp));
      bool pok = format_params(src, mp + 1U, (uint32_t)paren_end - 1U, is_ctor,
        &fparams, is_ctor ? &pprops : NULL, self_verified_io);
      if (!pok && m_set && m_static == last_getter_static && last_getter_name.len == mname.len && mname.len > 0 &&
          memcmp(src + last_getter_name.start, src + mname.start, mname.len) == 0 &&
          last_getter_type.len > 0) {
        /* Unannotated setter parameter inherits type from matching getter `get name(): T`. */
        const dts_span_t raw_p = trim_span(src, mp + 1U, (uint32_t)paren_end - 1U);
        if (raw_p.len > 0 && is_id_start(src[raw_p.start]) &&
            scan_ident_end(src, raw_p.start + raw_p.len, raw_p.start) == raw_p.start + raw_p.len &&
            dts_is_valid_binding_ident(src, raw_p.start, raw_p.len)) {
          buf_append(&fparams, (const char *)(src + raw_p.start), raw_p.len);
          buf_append_cstr(&fparams, ": ");
          buf_append(&fparams, (const char *)(src + last_getter_type.start), last_getter_type.len);
          pok = true;
        }
      }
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
        /* A parameter property is only allowed in the implementation. */
        if (is_sig ? pprops.len > 0 : src[mp] != '{') {
          buf_free(&fparams);
          buf_free(&pprops);
          ok = false;
          break;
        }
        const int64_t cbody_end = is_sig ? (int64_t)sig_next : scan_and_verify_block(src, mlim, mp, false, true, self_verified_io);
        if (cbody_end < 0) {
          buf_free(&fparams);
          buf_free(&pprops);
          ok = false;
          break;
        }
        if (pprops.len > 0) buf_append(&ctor_props, pprops.data, pprops.len);
        buf_append_cstr(&members, "    ");
        if (vis == 2) buf_append_cstr(&members, "protected ");
        else if (vis == 3) buf_append_cstr(&members, "private ");
        buf_append_cstr(&members, "constructor(");
        /* tsc drops the parameters of a private constructor but keeps its parameter properties. */
        if (vis != 3) buf_append(&members, fparams.data, fparams.len);
        buf_append_cstr(&members, ");\n");
        mp = (uint32_t)cbody_end;
      } else if (m_set) {
        if (src[mp] != '{') {
          buf_free(&fparams);
          buf_free(&pprops);
          ok = false;
          break;
        }
        const int64_t sbody_end = scan_and_verify_block(src, mlim, mp, false, true, self_verified_io);
        if (sbody_end < 0) {
          buf_free(&fparams);
          buf_free(&pprops);
          ok = false;
          break;
        }
        buf_append_cstr(&members, "    ");
        if (vis == 2) buf_append_cstr(&members, "protected ");
        else if (vis == 3) buf_append_cstr(&members, "private ");
        if (m_static) buf_append_cstr(&members, "static ");
        buf_append_cstr(&members, "set ");
        buf_append(&members, (const char *)(src + mname.start), mname.len);
        buf_append_char(&members, '(');
        /* tsc replaces the parameter of a private setter with an untyped `value`. */
        if (vis == 3) buf_append_cstr(&members, "value");
        else buf_append(&members, fparams.data, fparams.len);
        buf_append_cstr(&members, ");\n");
        mp = (uint32_t)sbody_end;
      } else {
        /* Regular method or getter: TS emits `private name;` for methods and `private get name();` for getters. */
        if (vis == 3) {
          if (m_abstract) {
            buf_free(&fparams);
            buf_free(&pprops);
            ok = false;
            break;
          }
          int64_t brace_at = -1;
          if (src[mp] == '{') {
            brace_at = (int64_t)mp;
          } else if (src[mp] == ':') {
            brace_at = scan_type_end(src, mlim, mp + 1U, '{', ';');
            /* The first `{` may open an object type literal in the return type. The body found past it counts
             * only if everything before it is one valid type: a body-less signature ended by ASI must not
             * swallow the next member. */
            const int64_t prs = skip_trivia(src, mlim, mp + 1U);
            const int64_t past_type = (prs > 0 && (uint32_t)prs < mlim) ? find_fn_body_brace(src, mlim, (uint32_t)prs) : -1;
            if (past_type != brace_at) {
              const dts_span_t otp = trim_span(src, mp + 1U, (past_type > 0) ? (uint32_t)past_type : mp + 1U);
              brace_at = (otp.len > 0 && verify_type_1pass(src, otp.start, otp.start + otp.len)) ? past_type : -1;
            }
            if (brace_at > 0 && (uint32_t)brace_at < mlim && src[brace_at] == '{') {
              const dts_span_t rtp = trim_span(src, mp + 1U, (uint32_t)brace_at);
              if (rtp.len == 0 || (*self_verified_io && !verify_type_1pass(src, rtp.start, rtp.start + rtp.len))) {
                *self_verified_io = false;
              }
            }
          }
          if (brace_at < 0 || (uint32_t)brace_at >= mlim || src[brace_at] != '{') {
            buf_free(&fparams);
            buf_free(&pprops);
            ok = false;
            break;
          }
          const int64_t mbody_end = scan_and_verify_block(src, mlim, (uint32_t)brace_at, m_async, true, self_verified_io);
          if (mbody_end < 0) {
            buf_free(&fparams);
            buf_free(&pprops);
            ok = false;
            break;
          }
          buf_append_cstr(&members, "    private ");
          if (m_static) buf_append_cstr(&members, "static ");
          if (m_get) buf_append_cstr(&members, "get ");
          buf_append(&members, (const char *)(src + mname.start), mname.len);
          buf_append_cstr(&members, m_get ? "();\n" : ";\n");
          mp = (uint32_t)mbody_end;
          buf_free(&fparams);
          buf_free(&pprops);
          continue;
        }
        dts_span_t ret_type = { 0, 0 };
        const char *inferred_ret = NULL;
        if (src[mp] == '{' && !m_abstract && !m_get && !m_async && !m_gen) {
          const int64_t mbody_end = scan_and_verify_block(src, mlim, mp, false, true, self_verified_io);
          if (mbody_end < 0 || !infer_single_return_type(src, mp, (uint32_t)mbody_end, &ret_type, &inferred_ret, NULL)) {
            buf_free(&fparams);
            buf_free(&pprops);
            ok = false;
            break;
          }
          mp = (uint32_t)mbody_end;
        } else {
          if (src[mp] != ':') {
            buf_free(&fparams);
            buf_free(&pprops);
            ok = false;
            break;
          }
          if (is_sig) {
            ret_type = sig_type;
            mp = sig_next;
          } else {
          const int64_t ret_start = skip_trivia(src, mlim, mp + 1U);
          if (ret_start < 0 || (uint32_t)ret_start >= mlim) {
            buf_free(&fparams);
            buf_free(&pprops);
            ok = false;
            break;
          }
          if (m_abstract) {
            bool abs_semi = false;
            const int64_t abs_end = scan_stmt_end_asi(src, mlim, (uint32_t)ret_start, true, true, true, &abs_semi, NULL);
            if (abs_end < 0) {
              buf_free(&fparams);
              buf_free(&pprops);
              ok = false;
              break;
            }
            const uint32_t abs_lim = abs_semi ? (uint32_t)abs_end - 1U : (uint32_t)abs_end;
            ret_type = trim_span(src, (uint32_t)ret_start, abs_lim);
            if (ret_type.len == 0 || span_contains_line_comment(src, ret_type)) {
              buf_free(&fparams);
              buf_free(&pprops);
              ok = false;
              break;
            }
            if (*self_verified_io && !verify_type_1pass(src, ret_type.start, ret_type.start + ret_type.len)) {
              *self_verified_io = false;
            }
            mp = (uint32_t)abs_end;
          } else {
          const int64_t term = body_at > 0 ? body_at : find_fn_body_brace(src, mlim, (uint32_t)ret_start);
          if (term < 0 || (uint32_t)term >= mlim) {
            buf_free(&fparams);
            buf_free(&pprops);
            ok = false;
            break;
          }
          ret_type = trim_span(src, (uint32_t)ret_start, (uint32_t)term);
          if (ret_type.len == 0 || span_contains_line_comment(src, ret_type)) {
            buf_free(&fparams);
            buf_free(&pprops);
            ok = false;
            break;
          }
          if (*self_verified_io && !verify_type_1pass(src, ret_type.start, ret_type.start + ret_type.len)) {
            *self_verified_io = false;
          }
          if (src[term] == '{') {
            const int64_t mbody_end = scan_and_verify_block(src, mlim, (uint32_t)term, m_async, true, self_verified_io);
            if (mbody_end < 0) {
              buf_free(&fparams);
              buf_free(&pprops);
              ok = false;
              break;
            }
            mp = (uint32_t)mbody_end;
          } else {
            /* A getter without a body -> fallback. */
            buf_free(&fparams);
            buf_free(&pprops);
            ok = false;
            break;
          }
          }
          }
        }
        if (m_get && ret_type.len > 0) {
          last_getter_name = mname;
          last_getter_type = ret_type;
          last_getter_static = m_static;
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
        if (inferred_ret) buf_append_cstr(&members, inferred_ret);
        else buf_append(&members, (const char *)(src + ret_type.start), ret_type.len);
        buf_append_cstr(&members, ";\n");
      }

      buf_free(&fparams);
      buf_free(&pprops);
    } else if (src[mp] == ':') {
      /* Explicitly-typed class field */
      if (is_ctor || m_async || m_get || m_set || tparams.len > 0 || (m_declare && m_def_assign)) { ok = false; break; }
      const int64_t type_start = skip_trivia(src, mlim, mp + 1U);
      if (type_start < 0 || (uint32_t)type_start >= mlim) { ok = false; break; }
      bool has_semi = false, field_asi = false;
      const int64_t stmt_end = scan_stmt_end_asi(src, mlim, (uint32_t)type_start, true, true, false, &has_semi, &field_asi);
      if (stmt_end < 0) { ok = false; break; }
      const uint32_t stmt_lim = has_semi ? (uint32_t)stmt_end - 1U : (uint32_t)stmt_end;
      const int64_t eq_in = scan_type_end_ex(src, stmt_lim, (uint32_t)type_start, '=', ';', false);
      const bool has_init = (eq_in >= 0 && (uint32_t)eq_in < stmt_lim && src[eq_in] == '=');
      const uint32_t type_end = has_init ? (uint32_t)eq_in : stmt_lim;
      const dts_span_t ftype = trim_span(src, (uint32_t)type_start, type_end);
      if (ftype.len == 0 || span_contains_line_comment(src, ftype)) { ok = false; break; }
      if (field_asi) {
        const int64_t nx = skip_trivia(src, mlim, (uint32_t)stmt_end);
        bool has_nl = false;
        if (nx > 0) {
          for (uint32_t k = (uint32_t)stmt_end; k < (uint32_t)nx; k++) {
            if (src[k] == '\n' || src[k] == '\r') { has_nl = true; break; }
          }
        }
        if (nx < 0 || ((uint32_t)nx < mlim && !has_nl)) *self_verified_io = false;
      }
      if (*self_verified_io && !verify_type_1pass(src, ftype.start, ftype.start + ftype.len)) {
        *self_verified_io = false;
      }
      if (has_init) {
        if (m_abstract || m_declare) { ok = false; break; }
        if (*self_verified_io && !verify_expr_1pass(src, (uint32_t)eq_in + 1U, stmt_lim, false)) *self_verified_io = false;
      }
      mp = (uint32_t)stmt_end;
      buf_append_cstr(&members, "    ");
      if (vis == 2) buf_append_cstr(&members, "protected ");
      else if (vis == 3) buf_append_cstr(&members, "private ");
      if (m_static) buf_append_cstr(&members, "static ");
      if (m_abstract) buf_append_cstr(&members, "abstract ");
      if (m_readonly) buf_append_cstr(&members, "readonly ");
      buf_append(&members, (const char *)(src + mname.start), mname.len);
      if (vis == 3) {
        if (m_opt) buf_append_char(&members, '?');
        buf_append_cstr(&members, ";\n");
      } else {
        if (m_opt) buf_append_char(&members, '?');
        buf_append_cstr(&members, ": ");
        buf_append(&members, (const char *)(src + ftype.start), ftype.len);
        buf_append_cstr(&members, ";\n");
      }
    } else if (src[mp] == '=' && !is_ctor && !m_async && !m_get && !m_set && !m_abstract && !m_declare && tparams.len == 0 && !m_opt) {
      /* Untyped field with simple primitive initializer (e.g. `readonly __v_isRef = true`). */
      bool has_semi = false, init_asi = false;
      const int64_t fend = scan_stmt_end_asi(src, mlim, mp + 1U, true, true, false, &has_semi, &init_asi);
      if (fend < 0) { ok = false; break; }
      const uint32_t expr_end = has_semi ? (uint32_t)fend - 1U : (uint32_t)fend;
      const dts_span_t init_sp = trim_span(src, mp + 1U, expr_end);
      if (init_sp.len == 0) { ok = false; break; }
      const char *inferred_type = NULL;
      bool literal_const = false;
      if ((init_sp.len == 4U && memcmp(src + init_sp.start, "true", 4) == 0) ||
          (init_sp.len == 5U && memcmp(src + init_sp.start, "false", 5) == 0)) {
        inferred_type = "boolean";
        literal_const = true;
      } else if (src[init_sp.start] == '"' || src[init_sp.start] == '\'') {
        const int64_t se = skip_string(src, init_sp.start + init_sp.len, init_sp.start);
        if (se == (int64_t)(init_sp.start + init_sp.len)) {
          inferred_type = "string";
          literal_const = true;
        }
      } else if ((src[init_sp.start] >= '0' && src[init_sp.start] <= '9') ||
                 (src[init_sp.start] == '-' && init_sp.len > 1U && src[init_sp.start + 1U] >= '0' && src[init_sp.start + 1U] <= '9')) {
        bool all_num = true;
        uint32_t ni = (src[init_sp.start] == '-') ? 1U : 0U;
        for (; ni < init_sp.len; ni++) {
          const uint8_t ch = src[init_sp.start + ni];
          if (!((ch >= '0' && ch <= '9') || ch == '.')) { all_num = false; break; }
        }
        /* A readonly field shows the value as JavaScript prints it, so `1.50` is left to TypeScript. */
        if (all_num && (!m_readonly || vis == 3 || (init_sp.len < 16U && src[init_sp.start + init_sp.len - 1U] != '.' &&
            (src[init_sp.start + init_sp.len - 1U] != '0' || !memchr(src + init_sp.start, '.', init_sp.len))))) {
          inferred_type = "number";
          literal_const = true;
        }
      }
      if (!inferred_type && (!m_readonly || vis == 3)) {
        /* Any other single literal: `0x3d`, `1e3`, `1_000`, `-0b1`, `1n`, `` `x` ``, or one followed by a comment. */
        const bool neg = src[init_sp.start] == '-';
        dv_t lt = dv_init(src, init_sp.start + (neg ? 1U : 0U), init_sp.start + init_sp.len, false, false, false);
        if (dv_next(&lt)) {
          const dv_tok_t lit = lt.tok;
          if (dv_next(&lt) && lt.tok.kind == DV_TOK_EOF) {
            if (lit.kind == DV_TOK_NUM) inferred_type = src[lit.end - 1U] == 'n' ? "bigint" : "number";
            else if (!neg && (lit.kind == DV_TOK_STR || lit.kind == DV_TOK_TPL_FULL)) inferred_type = "string";
            else if (!neg && ((lit.end - lit.start == 4U && memcmp(src + lit.start, "true", 4) == 0) ||
                              (lit.end - lit.start == 5U && memcmp(src + lit.start, "false", 5) == 0))) inferred_type = "boolean";
          }
        }
      }
      char stack_af[512];
      dts_buf_t arrow_type;
      buf_init_stack(&arrow_type, stack_af, sizeof(stack_af));
      bool has_arrow_type = false;
      if (!inferred_type && vis != 3) {
        if (emit_arrow_fn_type(src, init_sp.start, init_sp.start + init_sp.len, &arrow_type, tparams_set) ||
            emit_as_const_type(src, init_sp.start, init_sp.start + init_sp.len, &arrow_type)) {
          has_arrow_type = true;
          *self_verified_io = false;
        } else {
          buf_free(&arrow_type);
          ok = false;
          break;
        }
      }
      if (init_asi) {
        const int64_t nx = skip_trivia(src, mlim, (uint32_t)fend);
        bool has_nl = false;
        if (nx > 0) {
          for (uint32_t k = (uint32_t)fend; k < (uint32_t)nx; k++) {
            if (src[k] == '\n' || src[k] == '\r') { has_nl = true; break; }
          }
        }
        if (nx < 0 || ((uint32_t)nx < mlim && !has_nl)) *self_verified_io = false;
      }
      if (*self_verified_io && !verify_expr_1pass(src, init_sp.start, init_sp.start + init_sp.len, false)) {
        *self_verified_io = false;
      }
      mp = (uint32_t)fend;
      buf_append_cstr(&members, "    ");
      if (vis == 2) buf_append_cstr(&members, "protected ");
      else if (vis == 3) buf_append_cstr(&members, "private ");
      if (m_static) buf_append_cstr(&members, "static ");
      if (m_readonly) buf_append_cstr(&members, "readonly ");
      buf_append(&members, (const char *)(src + mname.start), mname.len);
      if (vis == 3) {
        buf_append_cstr(&members, ";\n");
      } else if (has_arrow_type) {
        buf_append_cstr(&members, ": ");
        buf_append(&members, arrow_type.data, arrow_type.len);
        buf_append_cstr(&members, ";\n");
      } else if (m_readonly && literal_const) {
        buf_append_cstr(&members, " = ");
        buf_append(&members, (const char *)(src + init_sp.start), init_sp.len);
        buf_append_cstr(&members, ";\n");
      } else {
        buf_append_cstr(&members, ": ");
        buf_append_cstr(&members, inferred_type);
        buf_append_cstr(&members, ";\n");
      }
      buf_free(&arrow_type);
    } else {
      /* Untyped field -> inference required -> fallback to TypeScript */
      ok = false;
      break;
    }
  }

  if (ov_state != OV_NONE && !ov_opt) ok = false;
  /* Every `.#name` in the body must be declared by this class (a nested class is never verified natively). */
  if (ok && *self_verified_io) {
    const uint8_t *at = src + brace_at;
    const uint8_t *const body_lim = src + body_end;
    while (*self_verified_io && (at = (const uint8_t *)memchr(at, '#', (size_t)(body_lim - at))) != NULL) {
      const uint32_t rs = (uint32_t)(at - src);
      const uint32_t re = scan_ident_end(src, (uint32_t)body_end, rs + 1U);
      at++;
      if (src[rs - 1U] != '.') continue;
      bool declared = false;
      for (uint32_t k = 0; k < private_count && !declared; k++) {
        declared = private_names[k].len == re - rs && memcmp(src + private_names[k].start, src + rs, re - rs) == 0;
      }
      if (declared) (*private_refs_io)++;
      else *self_verified_io = false;
    }
  }
  ok = ok && !ctor_props.oom && !members.oom;
  if (ok) {
    if (is_default) {
      buf_append_cstr(decls, is_abstract ? "export default abstract class" : "export default class");
      if (!is_anonymous || (header_tail.len > 0 && src[header_tail.start] != '<')) buf_append_char(decls, ' ');
    } else if (is_exported) {
      buf_append_cstr(decls, is_abstract ? "export declare abstract class " : "export declare class ");
    } else {
      buf_append_cstr(decls, is_abstract ? "declare abstract class " : "declare class ");
    }
    buf_append(decls, (const char *)(src + name_start), name_end - name_start);
    if (header_tail.len > 0) {
      if (src[header_tail.start] != '<' && !is_anonymous) buf_append_char(decls, ' ');
      buf_append(decls, (const char *)(src + header_tail.start), header_tail.len);
    }
    buf_append_cstr(decls, " {\n");
    if (has_es_private) buf_append_cstr(decls, "    #private;\n");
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
  dts_span_t single_local; /* for kind 1 or 2, and the `Def` of `import Def, { ... }` (kind 0) */
  uint32_t item_offset;
  uint32_t item_count;
} dts_imp_t;

enum {
  TGT_F_USED = 1U,
  TGT_F_UNSAFE = 2U, /* shadowed in <T> / infer, property/param key, or inside string literal */
  TGT_F_USED_UNSHADOWED = 4U, /* referenced in exported decls outside exported type params */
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
    if (c == 'i' && !(fmask & (1ULL << ('i' & 63U)))) {
      if (i + 5U > len || body[i + 1U] != 'n' || body[i + 2U] != 'f' ||
          body[i + 3U] != 'e' || body[i + 4U] != 'r' ||
          (i > 0 && is_id_part(body[i - 1U])) ||
          (i + 5U < len && is_id_part(body[i + 5U]))) {
        i++;
        continue;
      }
      i += 5U;
      const uint32_t after_inf = skip_ws(body, len, i);
      if (after_inf < len && is_id_start(body[after_inf])) {
        const uint32_t inf_end = scan_ident_end(body, len, after_inf);
        dts_tgt_slot_t *inf_slot = tgt_table_find(t, body + after_inf, inf_end - after_inf);
        if (inf_slot) inf_slot->flags |= TGT_F_UNSAFE;
      }
      continue;
    }
    if (is_id_start(c)) {
      /* Ignore letters in the middle of a longer identifier. */
      if (i > 0 && is_id_part(body[i - 1U])) {
        i = scan_ident_end(body, len, i);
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
            uint32_t j = skip_ws(body, len, i);
            if (j < len && body[j] == '?') j = skip_ws(body, len, j + 1U);
            bool is_prop_or_param_key = false;
            if (j < len && body[j] == ':') {
              /* Whitelist property/parameter name positions (`{ name:`, `; name:`, `, name:`, `( name:`, or start-of-line
               * after optional modifier/spread), skipping backwards over whitespace and block comments so conditional types
               * like `X extends string ? (comment) T : number` are never mistaken for property keys. */
              uint32_t bp = st;
              bool saw_nl = false;
              while (bp > 0) {
                uint8_t pc = body[bp - 1U];
                if (is_ws(pc)) {
                  if (pc == '\n' || pc == '\r') saw_nl = true;
                  bp--;
                  continue;
                }
                if (pc == '/' && bp >= 2U && body[bp - 2U] == '*') {
                  bp -= 2U;
                  while (bp >= 2U && !(body[bp - 2U] == '/' && body[bp - 1U] == '*')) {
                    if (body[bp - 1U] == '\n' || body[bp - 1U] == '\r') saw_nl = true;
                    bp--;
                  }
                  if (bp < 2U) { bp = 0; break; }
                  bp -= 2U;
                  continue;
                }
                break;
              }
              if (bp == 0) {
                is_prop_or_param_key = true;
              } else {
                const uint8_t prev = body[bp - 1U];
                if (prev == '{' || prev == ';' || prev == ',' || prev == '(') {
                  is_prop_or_param_key = true;
                } else if (prev == '.' && bp >= 3U && body[bp - 2U] == '.' && body[bp - 3U] == '.') {
                  is_prop_or_param_key = true;
                } else if (saw_nl && (is_id_part(prev) || prev == ')' || prev == ']' || prev == '}' ||
                                      prev == '\'' || prev == '"' || prev == '`' ||
                                      (prev == '>' && !(bp >= 2U && body[bp - 2U] == '=')))) {
                  /* ASI-separated property on a new line after a completed previous member.
                   * Excludes `?`, `|`, `&`, `=`, `:`, `<`, `=>` so multiline conditional types
                   * (`X extends string ?\n  T : U`) are never mistaken for property keys. */
                  is_prop_or_param_key = true;
                } else if (is_id_part(prev)) {
                  /* e.g. `readonly name: T`, `public name: T`, `protected name: T`, `private name: T`, `static name: T` */
                  uint32_t ws = bp;
                  while (ws > 0 && is_id_part(body[ws - 1U])) ws--;
                  const uint32_t wl = bp - ws;
                  if ((wl == 8U && memcmp(body + ws, "readonly", 8) == 0) ||
                      (wl == 6U && (memcmp(body + ws, "public", 6) == 0 || memcmp(body + ws, "static", 6) == 0)) ||
                      (wl == 9U && memcmp(body + ws, "protected", 9) == 0) ||
                      (wl == 7U && memcmp(body + ws, "private", 7) == 0) ||
                      (wl == 8U && memcmp(body + ws, "abstract", 8) == 0)) {
                    is_prop_or_param_key = true;
                  }
                }
              }
            } else if (id_len == 8U && memcmp(body + st, "readonly", 8) == 0 &&
                       j < len && (is_id_start(body[j]) || body[j] == '[')) {
              /* `readonly prop: T` or `readonly T[]` modifier keyword is not an import reference. */
              is_prop_or_param_key = true;
            } else if (j < len && body[j] == '(' && st >= 4U && body[st - 1U] == ' ' &&
                       (memcmp(body + st - 4U, "get", 3) == 0 || memcmp(body + st - 4U, "set", 3) == 0) &&
                       (st == 4U || !is_id_part(body[st - 5U]))) {
              /* Accessor name in `get name(` / `set name(` is a member name, not a reference. */
              is_prop_or_param_key = true;
            } else if (id_len == 5U && memcmp(body + st, "value", 5) == 0 &&
                       j < len && body[j] == ')' && st > 0 && body[st - 1U] == '(') {
              /* Untyped parameter of an emitted `private set name(value);`. Parenthesized types such as
               * `keyof (value)` have no `set name` in front of the parenthesis and stay references. */
              uint32_t an = st - 1U;
              while (an > 0 && is_id_part(body[an - 1U])) an--;
              if (an + 1U < st && an >= 4U && body[an - 1U] == ' ' && memcmp(body + an - 4U, "set", 3) == 0 &&
                  (an == 4U || !is_id_part(body[an - 5U]))) {
                is_prop_or_param_key = true;
              }
            }
            if (!is_prop_or_param_key) {
              slot->flags |= TGT_F_USED;
              if (fn_tparam_depth == 1U) {
                /* Only flag as shadowed type parameter when directly at depth 1 after `<` or `,`
                 * (not inside nested type arguments like `Record<string, Component>`). */
                uint32_t bp = st;
                while (bp > 0 && is_ws(body[bp - 1U])) bp--;
                if (bp > 0 && (body[bp - 1U] == '<' || body[bp - 1U] == ',')) {
                  slot->flags |= TGT_F_UNSAFE;
                }
              }
            }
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
        if (!skip_block_comment(body, len, &next, &(bool){false})) { t->ok = false; return; }
        i = next;
        continue;
      }
    }
    if (c == '`') {
      /* Template literal type: scan `${...}` interpolations recursively while skipping literal text. */
      i++;
      while (i < len) {
        if (body[i] == '\\') { i += 2U; continue; }
        if (body[i] == '`') { i++; break; }
        if (body[i] == '$' && i + 1U < len && body[i + 1U] == '{') {
          const int64_t close = skip_balanced_code(body, len, i + 1U, '{', '}', 0);
          if (close < 0) { t->ok = false; return; }
          scan_body_targets(body + i + 2U, (uint32_t)close - (i + 3U), t);
          if (!t->ok) return;
          i = (uint32_t)close;
          continue;
        }
        i++;
      }
      continue;
    }
    if (c == '"' || c == '\'') {
      const uint8_t q = c;
      i++;
      while (i < len) {
        const uint8_t sc = body[i];
        if (sc == '\\') { i += 2U; continue; }
        if (sc == q) { i++; break; }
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
          if (kc == '>' && !(k > i && body[k - 1U] == '=')) { d--; k++; continue; }
          if (kc == '<') { d++; k++; continue; }
          if (kc == '/' || kc == '"' || kc == '\'' || kc == '`') { need_fallback = true; break; }
          k++;
        }
        int64_t close = need_fallback ? skip_balanced(body, len, i, '<', '>') : (d == 0 ? (int64_t)k : -1);
        if (close > 0) {
          const uint32_t after = skip_ws(body, len, (uint32_t)close);
          bool has_nl_before_paren = false;
          for (uint32_t k = (uint32_t)close; k < after; k++) {
            if (body[k] == '\n' || body[k] == '\r') { has_nl_before_paren = true; break; }
          }
          if (!has_nl_before_paren && after < len && body[after] == '(') is_tparam_list = true;
        }
      }
      if (fn_tparam_depth > 0) {
        fn_tparam_depth++;
      } else if (is_tparam_list) {
        fn_tparam_depth = 1U;
      }
      i++;
      continue;
    }
    if (c == '>') {
      if (fn_tparam_depth > 0 && !(i > 0 && body[i - 1U] == '=')) fn_tparam_depth--;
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
  const dts_imp_t *stack_imps,
  dts_imp_item_t **items_io,
  uint32_t *item_count_io,
  uint32_t *item_cap_io,
  const dts_imp_item_t *stack_items
) {
  int64_t p64 = skip_trivia(src, end, start + 6U); /* after "import" */
  if (p64 < 0) return false;
  uint32_t p = (uint32_t)p64;
  bool is_type = false;
  if (match_kw(src, end, p, "type", 4)) {
    const int64_t after_t = skip_trivia(src, end, p + 4U);
    if (after_t > 0 && (uint32_t)after_t < end &&
        (src[after_t] == '{' || src[after_t] == '*' || is_id_start(src[after_t]))) {
      is_type = true;
      p = (uint32_t)after_t;
    }
  }

  dts_imp_t imp;
  memset(&imp, 0, sizeof(imp));
  imp.is_type = is_type;
  imp.item_offset = *item_count_io;

  if (p < end && (src[p] == '"' || src[p] == '\'')) {
    /* Side-effect import (`import './side-effect';`) -> always preserved verbatim in .d.ts. */
    if (is_type) return false;
    const int64_t se = skip_string(src, end, p);
    if (se < 0) return false;
    const int64_t after = skip_trivia(src, end, (uint32_t)se);
    if (after < 0) return false;
    uint32_t ap = (uint32_t)after;
    if (ap < end && src[ap] == ';') {
      const int64_t after_semi = skip_trivia(src, end, ap + 1U);
      if (after_semi < 0 || (uint32_t)after_semi != end) return false;
    } else if (ap != end) {
      return false;
    }
    imp.kind = 3;
    imp.spec.start = p;
    imp.spec.len = (uint32_t)se - p;
    if (*imp_count_io == *imp_cap_io) {
      const uint32_t nc = *imp_cap_io * 2U;
      dts_imp_t *ni = (dts_imp_t *)malloc(nc * sizeof(dts_imp_t));
      if (!ni) return false;
      memcpy(ni, *imps_io, (*imp_count_io) * sizeof(dts_imp_t));
      if (*imps_io != stack_imps) free(*imps_io);
      *imps_io = ni;
      *imp_cap_io = nc;
    }
    (*imps_io)[(*imp_count_io)++] = imp;
    return true;
  }
  /* `Def, { ... }`: a named import that also binds the default export. */
  if (p < end && !is_type && is_id_start(src[p])) {
    const uint32_t def_end = scan_ident_end(src, end, p);
    const int64_t comma = skip_trivia(src, end, def_end);
    if (comma > 0 && (uint32_t)comma < end && src[comma] == ',') {
      const int64_t after_comma = skip_trivia(src, end, (uint32_t)comma + 1U);
      if (after_comma < 0 || (uint32_t)after_comma >= end || src[after_comma] != '{') return false;
      if (!dts_is_valid_binding_ident(src, p, def_end - p)) return false;
      imp.single_local.start = p;
      imp.single_local.len = def_end - p;
      p = (uint32_t)after_comma;
    }
  }
  if (p < end && src[p] == '{') {
    imp.kind = 0;
    const int64_t close = skip_balanced(src, end, p, '{', '}');
    if (close < 0) return false;
    uint32_t ip = p + 1U;
    const uint32_t ilim = (uint32_t)close - 1U;
    while (ip < ilim) {
      const int64_t ip64 = skip_trivia(src, ilim, ip);
      if (ip64 < 0) return false;
      ip = (uint32_t)ip64;
      if (ip >= ilim) break;
      uint32_t comma = ip;
      while (comma < ilim && src[comma] != ',') {
        if (src[comma] == '/' && comma + 1U < ilim) {
          if (src[comma + 1U] == '/') {
            if (is_triple_slash_directive(src, ilim, comma)) return false;
            comma += 2U;
            while (comma < ilim && src[comma] != '\n' && src[comma] != '\r') comma++;
            continue;
          }
          if (src[comma + 1U] == '*') {
            uint32_t next = comma;
            if (!skip_block_comment(src, ilim, &next, &(bool){false})) return false;
            comma = next;
            continue;
          }
        }
        comma++;
      }
      const dts_span_t part = trim_span(src, ip, comma);
      ip = (comma < ilim) ? comma + 1U : ilim;
      if (part.len == 0) return false; /* `{ , a }` */

      int64_t qp64 = skip_trivia(src, part.start + part.len, part.start);
      if (qp64 < 0) return false;
      uint32_t qp = (uint32_t)qp64;
      const uint32_t qlim = part.start + part.len;
      if (qp >= qlim) continue;
      const uint32_t raw_start = qp;
      if (match_kw(src, qlim, qp, "type", 4)) {
        const int64_t after_t = skip_trivia(src, qlim, qp + 4U);
        if (after_t > 0 && (uint32_t)after_t < qlim &&
            is_id_start(src[after_t]) && !match_kw(src, qlim, (uint32_t)after_t, "as", 2)) {
          qp = (uint32_t)after_t;
        }
      }
      if (qp >= qlim || !is_id_start(src[qp])) return false;
      const uint32_t id1_end = scan_ident_end(src, qlim, qp);
      if (id1_end < qlim && src[id1_end] >= 0x80U) return false;
      dts_span_t local = { qp, id1_end - qp };
      uint32_t raw_end = id1_end;
      qp64 = skip_trivia(src, qlim, id1_end);
      if (qp64 < 0) return false;
      qp = (uint32_t)qp64;
      if (qp < qlim) {
        if (!match_kw(src, qlim, qp, "as", 2)) return false;
        qp64 = skip_trivia(src, qlim, qp + 2U);
        if (qp64 < 0) return false;
        qp = (uint32_t)qp64;
        if (qp >= qlim || !is_id_start(src[qp])) return false;
        const uint32_t id2_end = scan_ident_end(src, qlim, qp);
        if (id2_end < qlim && src[id2_end] >= 0x80U) return false;
        local.start = qp;
        local.len = id2_end - qp;
        raw_end = id2_end;
        qp64 = skip_trivia(src, qlim, id2_end);
        if (qp64 < 0 || (uint32_t)qp64 != qlim) return false;
      }

      if (!dts_is_valid_binding_ident(src, local.start, local.len)) return false;
      if (*item_count_io == *item_cap_io) {
        const uint32_t next_cap = (*item_cap_io == 0) ? 32U : (*item_cap_io * 2U);
        dts_imp_item_t *ni;
        if (*items_io == stack_items) {
          ni = (dts_imp_item_t *)malloc(next_cap * sizeof(dts_imp_item_t));
          if (ni && *item_count_io > 0) memcpy(ni, stack_items, *item_count_io * sizeof(dts_imp_item_t));
        } else {
          ni = (dts_imp_item_t *)realloc(*items_io, next_cap * sizeof(dts_imp_item_t));
        }
        if (!ni) return false;
        *items_io = ni;
        *item_cap_io = next_cap;
      }
      (*items_io)[*item_count_io].raw.start = raw_start;
      (*items_io)[*item_count_io].raw.len = raw_end - raw_start;
      (*items_io)[*item_count_io].local = local;
      (*item_count_io)++;
      imp.item_count++;
    }
    p64 = skip_trivia(src, end, (uint32_t)close);
    if (p64 < 0) return false;
    p = (uint32_t)p64;
  } else if (p < end && src[p] == '*') {
    imp.kind = 1;
    p64 = skip_trivia(src, end, p + 1U);
    if (p64 < 0) return false;
    p = (uint32_t)p64;
    if (!match_kw(src, end, p, "as", 2)) return false;
    p64 = skip_trivia(src, end, p + 2U);
    if (p64 < 0) return false;
    p = (uint32_t)p64;
    if (p >= end || !is_id_start(src[p])) return false;
    const uint32_t id_end = scan_ident_end(src, end, p);
    if (id_end < end && src[id_end] >= 0x80U) return false;
    imp.single_local.start = p;
    imp.single_local.len = id_end - p;
    p64 = skip_trivia(src, end, id_end);
    if (p64 < 0) return false;
    p = (uint32_t)p64;
  } else if (p < end && is_id_start(src[p])) {
    imp.kind = 2;
    const uint32_t id_end = scan_ident_end(src, end, p);
    if ((id_end < end && src[id_end] >= 0x80U) || !dts_is_valid_binding_ident(src, p, id_end - p)) return false;
    imp.single_local.start = p;
    imp.single_local.len = id_end - p;
    p64 = skip_trivia(src, end, id_end);
    if (p64 < 0) return false;
    p = (uint32_t)p64;
  } else {
    return false;
  }

  if (!match_kw(src, end, p, "from", 4)) return false;
  p64 = skip_trivia(src, end, p + 4U);
  if (p64 < 0) return false;
  p = (uint32_t)p64;
  if (p >= end || (src[p] != '"' && src[p] != '\'')) return false;
  const int64_t spec_end = skip_string(src, end, p);
  if (spec_end < 0) return false;
  imp.spec.start = p;
  imp.spec.len = (uint32_t)spec_end - p;
  p64 = skip_trivia(src, end, (uint32_t)spec_end);
  if (p64 < 0) return false;
  p = (uint32_t)p64;
  if (p < end && src[p] == ';') {
    p64 = skip_trivia(src, end, p + 1U);
    if (p64 < 0) return false;
    p = (uint32_t)p64;
  }
  if (p != end) return false;

  if (*imp_count_io == *imp_cap_io) {
    const uint32_t next_cap = (*imp_cap_io == 0) ? 16U : (*imp_cap_io * 2U);
    dts_imp_t *ni;
    if (*imps_io == stack_imps) {
      ni = (dts_imp_t *)malloc(next_cap * sizeof(dts_imp_t));
      if (ni && *imp_count_io > 0) memcpy(ni, stack_imps, *imp_count_io * sizeof(dts_imp_t));
    } else {
      ni = (dts_imp_t *)realloc(*imps_io, next_cap * sizeof(dts_imp_t));
    }
    if (!ni) return false;
    *imps_io = ni;
    *imp_cap_io = next_cap;
  }
  (*imps_io)[(*imp_count_io)++] = imp;
  return true;
}

typedef struct {
  dts_span_t name;
  uint32_t out_off;
  uint32_t out_len;
  bool kept;
} dts_local_decl_t;

static bool add_local_decl(
  dts_local_decl_t **list_io,
  uint32_t *count_io,
  uint32_t *cap_io,
  uint32_t nstart,
  uint32_t nlen,
  uint32_t out_off,
  uint32_t out_len
) {
  if (*count_io == *cap_io) {
    const uint32_t nc = (*cap_io == 0) ? 16U : (*cap_io * 2U);
    dts_local_decl_t *nl = (dts_local_decl_t *)realloc(*list_io, nc * sizeof(dts_local_decl_t));
    if (!nl) return false;
    *list_io = nl;
    *cap_io = nc;
  }
  (*list_io)[*count_io].name.start = nstart;
  (*list_io)[*count_io].name.len = nlen;
  (*list_io)[*count_io].out_off = out_off;
  (*list_io)[*count_io].out_len = out_len;
  (*list_io)[*count_io].kept = false;
  (*count_io)++;
  return true;
}

/* Scans a return type of an arrow function until the single top-level `=>` separating type from body.
 * Declines (-1) if the return type itself contains a top-level function type `(...) => ...` to avoid ambiguity. */
static int64_t scan_arrow_ret_end(const uint8_t *src, uint32_t end, uint32_t pos) {
  uint32_t paren = 0, brace = 0, bracket = 0, angle = 0;
  uint32_t i = pos;
  int64_t found = -1;
  while (i < end) {
    const uint8_t c = src[i];
    if (c == '/' && i + 1U < end) {
      if (src[i + 1U] == '/') {
        if (is_triple_slash_directive(src, end, i)) return -1;
        i += 2U;
        while (i < end && src[i] != '\n' && src[i] != '\r') i++;
        continue;
      }
      if (src[i + 1U] == '*') {
        uint32_t next = i;
        if (!skip_block_comment(src, end, &next, &(bool){false})) return -1;
        i = next;
        continue;
      }
    }
    if (c == '"' || c == '\'') {
      const int64_t se = skip_string(src, end, i);
      if (se < 0) return -1;
      i = (uint32_t)se;
      continue;
    }
    if (c == '`') {
      const int64_t te = skip_template_code(src, end, i, 0);
      if (te < 0) return -1;
      i = (uint32_t)te;
      continue;
    }
    if (c == '=' && i + 1U < end && src[i + 1U] == '>') {
      if (paren == 0 && brace == 0 && bracket == 0 && angle == 0) {
        /* If another top-level `=>` appears before `{`, the return type itself is a function type -> fallback. */
        if (found >= 0) return -1;
        found = (int64_t)i;
        const int64_t after = skip_trivia(src, end, i + 2U);
        if (after > 0 && (uint32_t)after < end && src[after] == '{') return found;
        /* For expression bodies, check that no bare `=>` precedes the body (i.e. `() => number => ...`). */
        uint32_t bp = i;
        while (bp > pos && is_ws(src[bp - 1U])) bp--;
        if (bp > pos && src[bp - 1U] == ')') return -1;
        return found;
      }
      i += 2U;
      continue;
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
  return found;
}

/* Finds the opening `{` of a function body starting from a return-type annotation, skipping
 * over `{ ... }` object type literals (e.g. `export function f(): number | { x: number };`).
 * Returns the offset of the body `{`, or the offset of `;` if an overload ends with `;`, or -1. */
static int64_t find_fn_body_brace(const uint8_t *src, uint32_t size, uint32_t start) {
  uint32_t cur = start;
  while (cur < size) {
    const int64_t hit = scan_type_end(src, size, cur, '{', ';');
    if (hit < 0 || (uint32_t)hit >= size) return hit;
    if (src[hit] == ';') return hit;
    /* Check whether `{` is an object type literal rather than a function body:
     * 1. Preceded by `:`, `|`, `&`, `(`, `<`, `,`, or `=>` -> definitely a type literal. */
    uint32_t bp = (uint32_t)hit;
    while (bp > start && is_ws(src[bp - 1U])) bp--;
    bool is_type_brace = false;
    if (bp == start) {
      /* Leading `{` right after `:` (e.g. `function f(): { x: number } { ... }` or `function f(): { x: number };`)
       * is always an object type literal (body-less `function f() { ... }` does not call this with `:` return type). */
      is_type_brace = true;
    } else {
      const uint8_t prev = src[bp - 1U];
      if (prev == '|' || prev == '&' || prev == ':' || prev == '(' || prev == '<' || prev == ',' ||
          (prev == '>' && bp >= 2U && src[bp - 2U] == '=')) {
        is_type_brace = true;
      }
    }
    /* Type predicate with an object literal type: `[asserts] name is { ... }`. Only the whole
     * return type prefix is matched, so a body brace after a named type is never skipped. */
    if (!is_type_brace && bp > start && is_id_start(src[start])) {
      uint32_t q = scan_ident_end(src, bp, start);
      if (q - start == 7U && match_kw(src, bp, start, "asserts", 7)) {
        const uint32_t n = skip_ws(src, bp, q);
        if (n > q && n < bp && is_id_start(src[n])) q = scan_ident_end(src, bp, n);
      }
      const uint32_t is_at = skip_ws(src, bp, q);
      if (is_at > q && is_at + 2U == bp && src[is_at] == 'i' && src[is_at + 1U] == 's') is_type_brace = true;
    }
    if (is_type_brace) {
      const int64_t close = skip_balanced_code(src, size, (uint32_t)hit, '{', '}', 0);
      if (close < 0) return -1;
      cur = (uint32_t)close;
      continue;
    }
    return hit;
  }
  return -1;
}

/* Finds the last top-level `as Type` that applies to the ENTIRE expression `[start, end)`.
 * Rejects `as const`, trailing tokens, or any lower-precedence top-level operator (`=>`, `?`, `:`,
 * `&&`, `||`, `??`, `,`, `=`, `+`, `-`, `*`, `/`, etc.) before `as`. */
static bool find_top_as_type(const uint8_t *src, uint32_t start, uint32_t end, dts_span_t *type_out) {
  uint32_t paren = 0, brace = 0, bracket = 0, angle = 0;
  uint32_t i = start;
  int64_t last_as = -1;
  while (i < end) {
    const uint8_t c = src[i];
    if (c == '/' && i + 1U < end) {
      if (src[i + 1U] == '/') {
        i += 2U;
        while (i < end && src[i] != '\n' && src[i] != '\r') i++;
        continue;
      }
      if (src[i + 1U] == '*') {
        uint32_t next = i;
        if (!skip_block_comment(src, end, &next, &(bool){false})) return false;
        i = next;
        continue;
      }
    }
    if (c == '"' || c == '\'') {
      const int64_t se = skip_string(src, end, i);
      if (se < 0) return false;
      i = (uint32_t)se;
      continue;
    }
    if (c == '`') {
      const int64_t te = skip_template_code(src, end, i, 0);
      if (te < 0) return false;
      i = (uint32_t)te;
      continue;
    }
    if (c == '(') { paren++; i++; continue; }
    if (c == ')') { if (paren == 0) return false; paren--; i++; continue; }
    if (c == '{') { brace++; i++; continue; }
    if (c == '}') { if (brace == 0) return false; brace--; i++; continue; }
    if (c == '[') { bracket++; i++; continue; }
    if (c == ']') { if (bracket == 0) return false; bracket--; i++; continue; }
    if (last_as >= 0) {
      if (c == '=' && i + 1U < end && src[i + 1U] == '>') { i += 2U; continue; }
      if (c == '<') { angle++; i++; continue; }
      if (c == '>') { if (angle > 0) angle--; i++; continue; }
    }
    if (paren == 0 && brace == 0 && bracket == 0 && angle == 0) {
      if (last_as < 0) {
        /* Before the first `as`, any lower-precedence top-level operator means `as` only binds to a sub-expression. */
        if (c == '?' || c == ':' || c == ',' || c == '=' || c == '+' || c == '-' ||
            c == '*' || c == '/' || c == '%' || c == '|' || c == '&' || c == '^') {
          return false;
        }
      } else {
        /* After `as Type`, reject expression operators (`+`, `||`, `&&`, `??`, `=`, `,`, `;`, `satisfies`, etc.). */
        if (c == '+' || c == '-' || c == '*' || c == '/' || c == '%' || c == '=' || c == '!' ||
            c == ',' || c == ';' || c == '^' || c == '~') {
          return false;
        }
        if ((c == '|' && i + 1U < end && src[i + 1U] == '|') ||
            (c == '&' && i + 1U < end && src[i + 1U] == '&') ||
            (c == '?' && i + 1U < end && src[i + 1U] == '?')) {
          return false;
        }
      }
      if (is_id_start(c)) {
        const uint32_t id_end = scan_ident_end(src, end, i);
        const uint32_t id_len = id_end - i;
        if (id_len == 2U && memcmp(src + i, "as", 2) == 0 &&
            (i == start || !is_id_part(src[i - 1U]))) {
          last_as = (int64_t)id_end;
        } else if (last_as >= 0 &&
                   ((id_len == 9U && memcmp(src + i, "satisfies", 9) == 0) ||
                    (id_len == 2U && memcmp(src + i, "in", 2) == 0) ||
                    (id_len == 10U && memcmp(src + i, "instanceof", 10) == 0))) {
          return false;
        }
        i = id_end;
        continue;
      }
    }
    i++;
  }
  if (last_as < 0) return false;
  const int64_t ts = skip_trivia(src, end, (uint32_t)last_as);
  if (ts < 0 || (uint32_t)ts >= end) return false;
  const dts_span_t sp = trim_span(src, (uint32_t)ts, end);
  if (sp.len == 0) return false;
  if (sp.len == 5U && memcmp(src + sp.start, "const", 5) == 0) return false;
  if (span_contains_line_comment(src, sp)) return false;
  if (!validate_type_expr_annotated(src, sp.start, sp.start + sp.len)) return false;
  *type_out = sp;
  return true;
}

/* Infers a .d.ts object type `{ ... }` from an object literal whose properties are primitives/`as Type`
 * and whose methods have explicit parameter and return type annotations. */
/* Emit TypeScript `as const` type for primitive literals, primitive arrays, or flat primitive objects.
 * Returns true if `src[start..end)` ends with `as const` and was emitted into `out`. */
static bool emit_as_const_prim(const uint8_t *src, uint32_t start, uint32_t end, dts_buf_t *out) {
  dts_span_t sp = trim_span(src, start, end);
  if (sp.len == 0) return false;
  const uint8_t c0 = src[sp.start];
  if ((sp.len == 4U && memcmp(src + sp.start, "true", 4) == 0) ||
      (sp.len == 5U && memcmp(src + sp.start, "false", 5) == 0)) {
    buf_append(out, (const char *)(src + sp.start), sp.len);
    return true;
  }
  if (c0 == '"' || c0 == '\'') {
    const int64_t se = skip_string(src, sp.start + sp.len, sp.start);
    if (se != (int64_t)(sp.start + sp.len)) return false;
    buf_append(out, (const char *)(src + sp.start), sp.len);
    return true;
  }
  if ((c0 >= '0' && c0 <= '9') || (c0 == '-' && sp.len > 1U && src[sp.start + 1U] >= '0' && src[sp.start + 1U] <= '9')) {
    uint32_t ni = (c0 == '-') ? 1U : 0U;
    for (; ni < sp.len; ni++) {
      const uint8_t ch = src[sp.start + ni];
      if (!((ch >= '0' && ch <= '9') || ch == '.')) return false;
    }
    buf_append(out, (const char *)(src + sp.start), sp.len);
    return true;
  }
  return false;
}

static bool emit_as_const_type(const uint8_t *src, uint32_t start, uint32_t end, dts_buf_t *out) {
  dts_span_t sp = trim_span(src, start, end);
  if (sp.len < 9U) return false;
  const uint32_t e = sp.start + sp.len;
  /* Check trailing `as const` */
  if (memcmp(src + e - 5U, "const", 5) != 0) return false;
  uint32_t p = e - 5U;
  if (p <= sp.start || !is_ws(src[p - 1U])) return false;
  while (p > sp.start && is_ws(src[p - 1U])) p--;
  if (p < sp.start + 2U || memcmp(src + p - 2U, "as", 2) != 0) return false;
  p -= 2U;
  if (p > sp.start && is_id_part(src[p - 1U])) return false;
  dts_span_t inner = trim_span(src, sp.start, p);
  if (inner.len == 0) return false;
  const uint32_t is = inner.start, ie = inner.start + inner.len;
  if (emit_as_const_prim(src, is, ie, out)) return true;
  if (src[is] == '[' && src[ie - 1U] == ']') {
    buf_append_cstr(out, "readonly [");
    uint32_t cur = is + 1U;
    const uint32_t lim = ie - 1U;
    bool first = true;
    while (cur < lim) {
      int64_t t = skip_trivia(src, lim, cur);
      if (t < 0) return false;
      cur = (uint32_t)t;
      if (cur >= lim) break;
      if (src[cur] == ',') return false; /* Sparse array hole `[, 1] as const` -> fall back to TS */
      int64_t comma = find_top_comma(src, cur, lim);
      uint32_t item_end = (comma >= 0) ? (uint32_t)comma : lim;
      if (!first) buf_append_cstr(out, ", ");
      first = false;
      if (!emit_as_const_prim(src, cur, item_end, out)) return false;
      cur = (comma >= 0) ? (uint32_t)comma + 1U : lim;
    }
    buf_append_char(out, ']');
    return !out->oom;
  }
  if (src[is] == '{' && src[ie - 1U] == '}') {
    buf_append_cstr(out, "{\n");
    uint32_t cur = is + 1U;
    const uint32_t lim = ie - 1U;
    while (cur < lim) {
      int64_t t = skip_trivia(src, lim, cur);
      if (t < 0) return false;
      cur = (uint32_t)t;
      if (cur >= lim) break;
      if (src[cur] == ',') return false; /* Sparse array hole `[, 1] as const` -> fall back to TS */
      uint32_t ks = cur, ke = cur;
      if (is_id_start(src[cur])) {
        ke = scan_ident_end(src, lim, cur);
      } else if (src[cur] == '"' || src[cur] == '\'') {
        int64_t se = skip_string(src, lim, cur);
        if (se < 0) return false;
        ke = (uint32_t)se;
      } else {
        return false;
      }
      int64_t colon = skip_trivia(src, lim, ke);
      if (colon < 0 || (uint32_t)colon >= lim || src[colon] != ':') return false;
      int64_t vs = skip_trivia(src, lim, (uint32_t)colon + 1U);
      if (vs < 0 || (uint32_t)vs >= lim) return false;
      int64_t comma = find_top_comma(src, (uint32_t)vs, lim);
      uint32_t ve = (comma >= 0) ? (uint32_t)comma : lim;
      buf_append_cstr(out, "    readonly ");
      buf_append(out, (const char *)(src + ks), ke - ks);
      buf_append_cstr(out, ": ");
      if (!emit_as_const_prim(src, (uint32_t)vs, ve, out)) return false;
      buf_append_cstr(out, ";\n");
      cur = (comma >= 0) ? (uint32_t)comma + 1U : lim;
    }
    buf_append_char(out, '}');
    return !out->oom;
  }
  return false;
}

static bool emit_object_literal_type(
  const uint8_t *src,
  uint32_t open_brace,
  uint32_t close_brace_end,
  dts_buf_t *out,
  dts_set_t *tparams_set
) {
  if (close_brace_end <= open_brace + 1U || src[open_brace] != '{') return false;
  uint32_t p = open_brace + 1U;
  const uint32_t lim = close_brace_end - 1U;
  buf_append_cstr(out, "{\n");

  while (p < lim) {
    const int64_t t = skip_trivia(src, lim, p);
    if (t < 0) return false;
    p = (uint32_t)t;
    if (p >= lim) break;
    if (src[p] == ',') { p++; continue; }

    /* Optional `async` prefix on method */
    if (match_kw(src, lim, p, "async", 5)) {
      const int64_t after_a = skip_trivia(src, lim, p + 5U);
      if (after_a > 0 && (uint32_t)after_a < lim && is_id_start(src[after_a])) {
        p = (uint32_t)after_a;
      }
    }

    if (!is_id_start(src[p])) return false;
    const uint32_t mstart = p;
    const uint32_t mend = scan_ident_end(src, lim, p);
    if (mend < lim && src[mend] >= 0x80U) return false;
    const int64_t after_m = skip_trivia(src, lim, mend);
    if (after_m < 0 || (uint32_t)after_m >= lim) return false;
    p = (uint32_t)after_m;

    if (src[p] == ':') {
      /* Property `key: value,` */
      const int64_t vs = skip_trivia(src, lim, p + 1U);
      if (vs < 0 || (uint32_t)vs >= lim) return false;
      /* Find top-level `,` or end of object literal */
      uint32_t paren = 0, brace = 0, bracket = 0;
      uint32_t i = (uint32_t)vs;
      while (i < lim) {
        const uint8_t c = src[i];
        if (c == ',' && paren == 0 && brace == 0 && bracket == 0) break;
        if (c == '/' && i + 1U < lim) {
          if (src[i + 1U] == '/') { i += 2U; while (i < lim && src[i] != '\n' && src[i] != '\r') i++; continue; }
          if (src[i + 1U] == '*') { uint32_t nx = i; if (!skip_block_comment(src, lim, &nx, &(bool){false})) return false; i = nx; continue; }
        }
        if (c == '"' || c == '\'') { const int64_t se = skip_string(src, lim, i); if (se < 0) return false; i = (uint32_t)se; continue; }
        if (c == '`') { const int64_t te = skip_template_code(src, lim, i, 0); if (te < 0) return false; i = (uint32_t)te; continue; }
        if (c == '(') paren++; else if (c == ')') { if (paren == 0) return false; paren--; }
        else if (c == '{') brace++; else if (c == '}') { if (brace == 0) return false; brace--; }
        else if (c == '[') bracket++; else if (c == ']') { if (bracket == 0) return false; bracket--; }
        i++;
      }
      const dts_span_t vsp = trim_span(src, (uint32_t)vs, i);
      if (vsp.len == 0) return false;
      const char *prim = NULL;
      dts_span_t as_t = { 0, 0 };
      if ((vsp.len == 4U && memcmp(src + vsp.start, "true", 4) == 0) ||
          (vsp.len == 5U && memcmp(src + vsp.start, "false", 5) == 0)) {
        prim = "boolean";
      } else if (src[vsp.start] == '"' || src[vsp.start] == '\'') {
        const int64_t se = skip_string(src, vsp.start + vsp.len, vsp.start);
        if (se == (int64_t)(vsp.start + vsp.len)) prim = "string";
      } else if ((src[vsp.start] >= '0' && src[vsp.start] <= '9') ||
                 (src[vsp.start] == '-' && vsp.len > 1U && src[vsp.start + 1U] >= '0' && src[vsp.start + 1U] <= '9')) {
        bool all_num = true;
        for (uint32_t ni = (src[vsp.start] == '-') ? 1U : 0U; ni < vsp.len; ni++) {
          if (!((src[vsp.start + ni] >= '0' && src[vsp.start + ni] <= '9') || src[vsp.start + ni] == '.')) {
            all_num = false; break;
          }
        }
        if (all_num) prim = "number";
      } else if (find_top_as_type(src, vsp.start, vsp.start + vsp.len, &as_t)) {
        /* ok */
      }
      buf_append_cstr(out, "    ");
      buf_append(out, (const char *)(src + mstart), mend - mstart);
      buf_append_cstr(out, ": ");
      if (prim) buf_append_cstr(out, prim);
      else if (as_t.len > 0) buf_append(out, (const char *)(src + as_t.start), as_t.len);
      /* Otherwise only an annotated arrow function can be typed; a partial `out` is discarded. */
      else if (!emit_arrow_fn_type(src, vsp.start, vsp.start + vsp.len, out, tparams_set)) return false;
      buf_append_cstr(out, ";\n");
      p = (i < lim) ? i + 1U : lim;
      continue;
    }

    /* Method `[<T>](params): Ret { ... }` */
    dts_span_t mtp = { 0, 0 };
    if (src[p] == '<') {
      const int64_t tp_end = skip_balanced(src, lim, p, '<', '>');
      if (tp_end < 0 || !collect_type_param_names(src, p, (uint32_t)tp_end, tparams_set)) return false;
      mtp.start = p;
      mtp.len = (uint32_t)tp_end - p;
      const int64_t ap = skip_trivia(src, lim, (uint32_t)tp_end);
      if (ap < 0 || (uint32_t)ap >= lim) return false;
      p = (uint32_t)ap;
    }
    if (src[p] != '(') return false;
    const int64_t paren_end = skip_balanced(src, lim, p, '(', ')');
    if (paren_end < 0) return false;
    const int64_t rp = skip_trivia(src, lim, (uint32_t)paren_end);
    if (rp < 0 || (uint32_t)rp >= lim || src[rp] != ':') return false;
    const int64_t ret_s = skip_trivia(src, lim, (uint32_t)rp + 1U);
    if (ret_s < 0 || (uint32_t)ret_s >= lim) return false;
    const int64_t brace_at = scan_type_end(src, lim, (uint32_t)ret_s, '{', ',');
    if (brace_at < 0 || (uint32_t)brace_at >= lim || src[brace_at] != '{') return false;
    const dts_span_t ret_sp = trim_span(src, (uint32_t)ret_s, (uint32_t)brace_at);
    if (ret_sp.len == 0 || span_contains_line_comment(src, ret_sp)) return false;
    const int64_t body_end = skip_balanced_code(src, lim, (uint32_t)brace_at, '{', '}', 0);
    if (body_end < 0) return false;

    char stack_fp[256];
    dts_buf_t fparams;
    buf_init_stack(&fparams, stack_fp, sizeof(stack_fp));
    if (!format_params(src, p + 1U, (uint32_t)paren_end - 1U, false, &fparams, NULL, NULL)) {
      buf_free(&fparams);
      return false;
    }
    buf_append_cstr(out, "    ");
    buf_append(out, (const char *)(src + mstart), mend - mstart);
    if (mtp.len > 0) buf_append(out, (const char *)(src + mtp.start), mtp.len);
    buf_append_char(out, '(');
    buf_append(out, fparams.data, fparams.len);
    buf_append_cstr(out, "): ");
    buf_append(out, (const char *)(src + ret_sp.start), ret_sp.len);
    buf_append_cstr(out, ";\n");
    buf_free(&fparams);
    p = (uint32_t)body_end;
  }

  buf_append_char(out, '}');
  return !out->oom;
}

int tmt_dts_prescan_utf8(const uint8_t *source, size_t size, bool *is_ascii_out) {
  if (size > tmt_dts_size_limit) {
    if (!tmt_dts_valid_utf8(source, size)) return -1;
    *is_ascii_out = false;
    return 0;
  }
  bool ascii = true;
  const bool no_u2028 = dts_simd_prescan(source, (uint32_t)size, &ascii);
  if (no_u2028 && ascii) {
    /* Pure ASCII (< 0x80) is always valid UTF-8 and cannot contain U+2028/U+2029. */
    *is_ascii_out = true;
    return 1;
  }
  if (!tmt_dts_valid_utf8(source, size)) return -1;
  *is_ascii_out = false;
  return no_u2028 ? 1 : 0;
}

/* Verifies a single heritage reference `Ident(.Ident)* [<TypeArg, ...>]` (rejects unions/intersections). */
static bool verify_heritage_ref_1pass(const uint8_t *src, uint32_t start, uint32_t end) {
  int64_t p64 = skip_trivia(src, end, start);
  if (p64 < 0 || (uint32_t)p64 >= end) return false;
  uint32_t p = (uint32_t)p64;
  if (!is_id_start(src[p])) return false;
  p = scan_ident_end(src, end, p);
  if (p < end && src[p] >= 0x80U) return false;
  for (;;) {
    p64 = skip_trivia(src, end, p);
    if (p64 < 0) return false;
    p = (uint32_t)p64;
    if (p >= end) return true;
    if (src[p] == '.') {
      p64 = skip_trivia(src, end, p + 1U);
      if (p64 < 0 || (uint32_t)p64 >= end || !is_id_start(src[p64])) return false;
      p = scan_ident_end(src, end, (uint32_t)p64);
      if (p < end && src[p] >= 0x80U) return false;
      continue;
    }
    if (src[p] == '<') {
      const int64_t gt = skip_balanced(src, end, p, '<', '>');
      if (gt < 0) return false;
      /* Verify comma-separated type arguments inside `<...>`. */
      uint32_t ap = p + 1U;
      const uint32_t alim = (uint32_t)gt - 1U;
      bool any_arg = false;
      while (ap < alim) {
        const int64_t at = skip_trivia(src, alim, ap);
        if (at < 0) return false;
        ap = (uint32_t)at;
        if (ap >= alim) break;
        const int64_t c = find_top_comma(src, ap, alim);
        const uint32_t aend = (c >= 0) ? (uint32_t)c : alim;
        const dts_span_t asp = trim_span(src, ap, aend);
        if (asp.len == 0 || !verify_type_1pass(src, asp.start, asp.start + asp.len)) return false;
        any_arg = true;
        ap = (c >= 0) ? (uint32_t)c + 1U : alim;
      }
      if (!any_arg) return false;
      p64 = skip_trivia(src, end, (uint32_t)gt);
      return p64 >= 0 && (uint32_t)p64 == end;
    }
    return false;
  }
}

/* Verifies a comma-separated list of heritage references (e.g. `A, B<T>`). */
static bool verify_type_list_1pass(const uint8_t *src, uint32_t start, uint32_t end) {
  uint32_t p = start;
  bool any = false;
  while (p < end) {
    const int64_t t = skip_trivia(src, end, p);
    if (t < 0) return false;
    p = (uint32_t)t;
    if (p >= end) return any;
    const int64_t c = find_top_comma(src, p, end);
    const uint32_t item_end = (c >= 0) ? (uint32_t)c : end;
    const dts_span_t sp = trim_span(src, p, item_end);
    if (sp.len == 0 || !verify_heritage_ref_1pass(src, sp.start, sp.start + sp.len)) return false;
    any = true;
    p = (c >= 0) ? (uint32_t)c + 1U : end;
  }
  return any;
}

/* Verifies `<T [extends U] [= V], ...>` type parameter list. */
static bool verify_tparams_1pass(const uint8_t *src, uint32_t lt_pos, uint32_t gt_end) {
  if (lt_pos + 2U > gt_end || src[lt_pos] != '<' || src[gt_end - 1U] != '>') return false;
  uint32_t p = lt_pos + 1U;
  const uint32_t lim = gt_end - 1U;
  bool any = false;
  while (p < lim) {
    const int64_t t = skip_trivia(src, lim, p);
    if (t < 0) return false;
    p = (uint32_t)t;
    if (p >= lim) return any;
    const int64_t c = find_top_comma(src, p, lim);
    const uint32_t item_end = (c >= 0) ? (uint32_t)c : lim;
    /* Skip optional variance/const modifiers (`const`, `in`, `out`) before the parameter name. */
    for (int mod_it = 0; mod_it < 3; mod_it++) {
      if (!is_id_start(src[p])) return false;
      const uint32_t mend = scan_ident_end(src, item_end, p);
      const uint32_t mlen = mend - p;
      if ((mlen == 5U && memcmp(src + p, "const", 5) == 0) ||
          (mlen == 2U && memcmp(src + p, "in", 2) == 0) ||
          (mlen == 3U && memcmp(src + p, "out", 3) == 0)) {
        const int64_t next_p = skip_trivia(src, item_end, mend);
        if (next_p >= 0 && (uint32_t)next_p < item_end && is_id_start(src[next_p])) {
          p = (uint32_t)next_p;
          continue;
        }
      }
      break;
    }
    if (!is_id_start(src[p])) return false;
    const uint32_t nend = scan_ident_end(src, item_end, p);
    if (!dts_is_valid_binding_ident(src, p, nend - p)) return false;
    any = true;
    int64_t q64 = skip_trivia(src, item_end, nend);
    if (q64 < 0) return false;
    uint32_t q = (uint32_t)q64;
    if (q < item_end && match_kw(src, item_end, q, "extends", 7)) {
      const int64_t eq = scan_type_end(src, item_end, q + 7U, '=', 0);
      const uint32_t ext_end = (eq >= 0 && (uint32_t)eq < item_end) ? (uint32_t)eq : item_end;
      const dts_span_t esp = trim_span(src, q + 7U, ext_end);
      if (esp.len == 0 || !verify_type_1pass(src, esp.start, esp.start + esp.len)) return false;
      q = ext_end;
    }
    if (q < item_end) {
      if (src[q] != '=') return false;
      const dts_span_t dsp = trim_span(src, q + 1U, item_end);
      if (dsp.len == 0 || !verify_type_1pass(src, dsp.start, dsp.start + dsp.len)) return false;
    }
    p = (c >= 0) ? (uint32_t)c + 1U : lim;
  }
  return any;
}

/* Verifies class/interface header between identifier end and `{` (optional `<tparams>`, `extends`, `implements`). */
static bool verify_heritage_header_1pass(const uint8_t *src, uint32_t nend, uint32_t brace_at, bool allow_implements) {
  int64_t p64 = skip_trivia(src, brace_at, nend);
  if (p64 < 0) return false;
  uint32_t p = (uint32_t)p64;
  if (p < brace_at && src[p] == '<') {
    const int64_t tp_end = skip_balanced(src, brace_at, p, '<', '>');
    if (tp_end < 0 || !verify_tparams_1pass(src, p, (uint32_t)tp_end)) return false;
    p64 = skip_trivia(src, brace_at, (uint32_t)tp_end);
    if (p64 < 0) return false;
    p = (uint32_t)p64;
  }
  if (p < brace_at && match_kw(src, brace_at, p, "extends", 7)) {
    uint32_t ext_start = p + 7U;
    uint32_t ext_end = brace_at;
    if (allow_implements) {
      /* Scan top-level for `implements` keyword. */
      uint32_t depth = 0;
      for (uint32_t k = ext_start; k < brace_at; k++) {
        const uint8_t ch = src[k];
        if (ch == '<' || ch == '(' || ch == '[' || ch == '{') depth++;
        else if ((ch == '>' || ch == ')' || ch == ']' || ch == '}') && depth > 0) depth--;
        else if (depth == 0 && ch == 'i' && match_kw(src, brace_at, k, "implements", 10) &&
                 (k == ext_start || !is_id_part(src[k - 1U]))) {
          ext_end = k;
          break;
        }
      }
      const dts_span_t esp = trim_span(src, ext_start, ext_end);
      if (esp.len == 0 || !verify_heritage_ref_1pass(src, esp.start, esp.start + esp.len)) return false;
    } else {
      if (!verify_type_list_1pass(src, ext_start, ext_end)) return false;
    }
    p = ext_end;
  }
  if (allow_implements && p < brace_at && match_kw(src, brace_at, p, "implements", 10)) {
    if (!verify_type_list_1pass(src, p + 10U, brace_at)) return false;
    p = brace_at;
  }
  return p == brace_at;
}

/* Sound-by-decline verifier for `declare class Name { ... }` member bodies.
 * `exported` also accepts method/constructor signatures, and declines modifiers that tsc rewrites. */
static bool verify_ambient_class_body(const uint8_t *src, uint32_t brace_start, uint32_t body_end, bool exported) {
  if (brace_start + 2U > body_end || src[brace_start] != '{' || src[body_end - 1U] != '}') return false;
  const uint32_t mlim = body_end - 1U;
  uint32_t p = brace_start + 1U;
  while (p < mlim) {
    const int64_t t = skip_trivia(src, mlim, p);
    if (t < 0) return false;
    p = (uint32_t)t;
    if (p >= mlim) break;
    if (src[p] == ';') { p++; continue; }
    bool readonly_member = false;
    for (;;) {
      if (!exported && match_kw(src, mlim, p, "public", 6)) p += 6U;
      else if (!exported && match_kw(src, mlim, p, "private", 7)) p += 7U;
      else if (match_kw(src, mlim, p, "protected", 9)) p += 9U;
      else if (match_kw(src, mlim, p, "readonly", 8)) { readonly_member = true; p += 8U; }
      else if (match_kw(src, mlim, p, "static", 6)) p += 6U;
      else if (!exported && match_kw(src, mlim, p, "abstract", 8)) p += 8U;
      else if (!exported && match_kw(src, mlim, p, "override", 8)) p += 8U;
      else break;
      const int64_t nt = skip_trivia(src, mlim, p);
      if (nt < 0 || (uint32_t)nt >= mlim) return false;
      p = (uint32_t)nt;
    }
    if (!is_id_start(src[p])) return false;
    const uint32_t nend = scan_ident_end(src, mlim, p);
    if (nend < mlim && src[nend] >= 0x80U) return false;
    /* Private or protected modifiers were consumed above; `private` members are declined when exported. */
    const bool is_ctor = nend - p == 11U && match_kw(src, mlim, p, "constructor", 11);
    int64_t an = skip_trivia(src, mlim, nend);
    if (an < 0 || (uint32_t)an >= mlim) return false;
    p = (uint32_t)an;
    if (src[p] == '?') {
      if (is_ctor) return false;
      an = skip_trivia(src, mlim, p + 1U);
      if (an < 0 || (uint32_t)an >= mlim) return false;
      p = (uint32_t)an;
    }
    if (exported && (src[p] == '<' || src[p] == '(')) {
      if (readonly_member) return false;
      if (src[p] == '<') {
        const int64_t tp_end = skip_balanced(src, mlim, p, '<', '>');
        if (is_ctor || tp_end < 0 || !verify_tparams_1pass(src, p, (uint32_t)tp_end)) return false;
        an = skip_trivia(src, mlim, (uint32_t)tp_end);
        if (an < 0 || (uint32_t)an >= mlim) return false;
        p = (uint32_t)an;
      }
      const int64_t pe = skip_balanced(src, mlim, p, '(', ')');
      if (pe < 0) return false;
      /* Ambient signatures cannot have parameter initializers. */
      for (uint32_t k = p + 1U; k + 1U < (uint32_t)pe; k++) {
        if (src[k] == '=' && src[k + 1U] != '>') return false;
      }
      bool params_verified = true;
      if (!format_params(src, p + 1U, (uint32_t)pe - 1U, false, NULL, NULL, &params_verified) || !params_verified) {
        return false;
      }
      an = skip_trivia(src, mlim, (uint32_t)pe);
      if (an < 0 || (uint32_t)an >= mlim) return false;
      p = (uint32_t)an;
      if (is_ctor) {
        if (src[p] != ';') return false;
        p++;
        continue;
      }
    } else if (exported && is_ctor) {
      return false;
    }
    if (src[p] != ':') return false;
    bool has_semi = false, used_asi = false;
    const int64_t end = scan_stmt_end_asi(src, mlim, p + 1U, false, true, true, &has_semi, &used_asi);
    if (end < 0) return false;
    const uint32_t tlim = has_semi ? (uint32_t)end - 1U : (uint32_t)end;
    const dts_span_t tsp = trim_span(src, p + 1U, tlim);
    if (tsp.len == 0 || !verify_type_1pass(src, tsp.start, tsp.start + tsp.len)) return false;
    p = (uint32_t)end;
  }
  return true;
}

/* Sound-by-decline verifier for `declare module '...' { ... }` augmentation bodies. */
static bool verify_ambient_module_body(const uint8_t *src, uint32_t brace_start, uint32_t body_end) {
  if (brace_start + 2U > body_end || src[brace_start] != '{' || src[body_end - 1U] != '}') return false;
  const uint32_t mlim = body_end - 1U;
  uint32_t p = brace_start + 1U;
  while (p < mlim) {
    const int64_t t = skip_trivia(src, mlim, p);
    if (t < 0) return false;
    p = (uint32_t)t;
    if (p >= mlim) break;
    if (src[p] == ';') { p++; continue; }
    if (match_kw(src, mlim, p, "export", 6)) {
      const int64_t ae = skip_trivia(src, mlim, p + 6U);
      if (ae < 0 || (uint32_t)ae >= mlim) return false;
      p = (uint32_t)ae;
    }
    if (match_kw(src, mlim, p, "interface", 9)) {
      const int64_t ns = skip_trivia(src, mlim, p + 9U);
      if (ns < 0 || (uint32_t)ns >= mlim || !is_id_start(src[ns])) return false;
      const uint32_t nend = scan_ident_end(src, mlim, (uint32_t)ns);
      if ((nend < mlim && src[nend] >= 0x80U) ||
          !dts_is_valid_binding_ident(src, (uint32_t)ns, nend - (uint32_t)ns)) return false;
      const int64_t ib = scan_type_end(src, mlim, nend, '{', 0);
      if (ib < 0 || (uint32_t)ib >= mlim || src[ib] != '{') return false;
      if (!verify_heritage_header_1pass(src, nend, (uint32_t)ib, false)) return false;
      const int64_t ie = skip_balanced(src, mlim, (uint32_t)ib, '{', '}');
      if (ie < 0 || !dv_verify_type(src, (uint32_t)ib, (uint32_t)ie)) return false;
      p = (uint32_t)ie;
      continue;
    }
    if (match_kw(src, mlim, p, "type", 4)) {
      const int64_t ns = skip_trivia(src, mlim, p + 4U);
      if (ns < 0 || (uint32_t)ns >= mlim || !is_id_start(src[ns])) return false;
      const uint32_t nend = scan_ident_end(src, mlim, (uint32_t)ns);
      if ((nend < mlim && src[nend] >= 0x80U) ||
          !dts_is_valid_binding_ident(src, (uint32_t)ns, nend - (uint32_t)ns)) return false;
      int64_t after_n = skip_trivia(src, mlim, nend);
      if (after_n < 0 || (uint32_t)after_n >= mlim) return false;
      uint32_t eq_pos = (uint32_t)after_n;
      if (src[eq_pos] == '<') {
        const int64_t tp_end = skip_balanced(src, mlim, eq_pos, '<', '>');
        if (tp_end < 0 || !verify_tparams_1pass(src, eq_pos, (uint32_t)tp_end)) return false;
        after_n = skip_trivia(src, mlim, (uint32_t)tp_end);
        if (after_n < 0 || (uint32_t)after_n >= mlim) return false;
        eq_pos = (uint32_t)after_n;
      }
      if (src[eq_pos] != '=') return false;
      bool has_semi = false, used_asi = false;
      const int64_t end = scan_stmt_end_asi(src, mlim, eq_pos + 1U, false, true, true, &has_semi, &used_asi);
      if (end < 0) return false;
      const uint32_t tlim = has_semi ? (uint32_t)end - 1U : (uint32_t)end;
      const dts_span_t tsp = trim_span(src, eq_pos + 1U, tlim);
      if (tsp.len == 0 || !verify_type_1pass(src, tsp.start, tsp.start + tsp.len)) return false;
      p = (uint32_t)end;
      continue;
    }
    return false;
  }
  return true;
}

/* Sound-by-decline 1-pass syntax verifier for non-exported local classes that emit_class_decl declined. */
static bool verify_local_class_body_1pass(const uint8_t *src, uint32_t brace_start, uint32_t body_end) {
  if (brace_start + 2U > body_end || src[brace_start] != '{' || src[body_end - 1U] != '}') return false;
  const uint32_t mlim = body_end - 1U;
  uint32_t p = brace_start + 1U;
  while (p < mlim) {
    const int64_t t = skip_trivia(src, mlim, p);
    if (t < 0) return false;
    p = (uint32_t)t;
    if (p >= mlim) break;
    if (src[p] == ';') { p++; continue; }
    bool m_async = false;
    for (;;) {
      if (match_kw(src, mlim, p, "public", 6)) p += 6U;
      else if (match_kw(src, mlim, p, "private", 7)) p += 7U;
      else if (match_kw(src, mlim, p, "protected", 9)) p += 9U;
      else if (match_kw(src, mlim, p, "readonly", 8)) p += 8U;
      else if (match_kw(src, mlim, p, "static", 6)) p += 6U;
      else if (match_kw(src, mlim, p, "override", 8)) p += 8U;
      else if (match_kw(src, mlim, p, "async", 5)) { m_async = true; p += 5U; }
      else break;
      const int64_t nt = skip_trivia(src, mlim, p);
      if (nt < 0 || (uint32_t)nt >= mlim) return false;
      p = (uint32_t)nt;
    }
    if (match_kw(src, mlim, p, "get", 3) || match_kw(src, mlim, p, "set", 3)) {
      const int64_t ag = skip_trivia(src, mlim, p + 3U);
      if (ag > 0 && (uint32_t)ag < mlim && (is_id_start(src[ag]) || src[ag] == '[')) {
        p = (uint32_t)ag;
      }
    }
    if (src[p] == '[') {
      const int64_t rb = skip_balanced(src, mlim, p, '[', ']');
      if (rb < 0 || !verify_expr_1pass(src, p + 1U, (uint32_t)rb - 1U, false)) return false;
      p = (uint32_t)rb;
    } else if (is_id_start(src[p])) {
      const uint32_t nend = scan_ident_end(src, mlim, p);
      if (nend < mlim && src[nend] >= 0x80U) return false;
      p = nend;
    } else {
      return false;
    }
    int64_t an = skip_trivia(src, mlim, p);
    if (an < 0) return false;
    p = (uint32_t)an;
    if (p < mlim && src[p] == '?') {
      an = skip_trivia(src, mlim, p + 1U);
      if (an < 0) return false;
      p = (uint32_t)an;
    }
    if (p < mlim && src[p] == '(') {
      const int64_t pe = skip_balanced(src, mlim, p, '(', ')');
      if (pe < 0) return false;
      /* Verify simple parameter list `(p1[: T1] [= e1], ...)` with duplicate-name rejection. */
      dts_span_t seen_p[32];
      uint32_t seen_p_cnt = 0;
      uint32_t pp = p + 1U;
      const uint32_t plim = (uint32_t)pe - 1U;
      while (pp < plim) {
        const int64_t pt = skip_trivia(src, plim, pp);
        if (pt < 0) return false;
        pp = (uint32_t)pt;
        if (pp >= plim) break;
        if (pp + 2U < plim && src[pp] == '.' && src[pp + 1U] == '.' && src[pp + 2U] == '.') {
          pp += 3U;
          const int64_t pr = skip_trivia(src, plim, pp);
          if (pr < 0 || (uint32_t)pr >= plim) return false;
          pp = (uint32_t)pr;
        }
        /* Optional constructor parameter property modifiers (`public|private|protected|readonly|override`). */
        for (;;) {
          if (match_kw(src, plim, pp, "public", 6)) pp += 6U;
          else if (match_kw(src, plim, pp, "private", 7)) pp += 7U;
          else if (match_kw(src, plim, pp, "protected", 9)) pp += 9U;
          else if (match_kw(src, plim, pp, "readonly", 8)) pp += 8U;
          else if (match_kw(src, plim, pp, "override", 8)) pp += 8U;
          else break;
          const int64_t pm = skip_trivia(src, plim, pp);
          if (pm < 0 || (uint32_t)pm >= plim) return false;
          pp = (uint32_t)pm;
        }
        if (!is_id_start(src[pp])) return false;
        const uint32_t pnend = scan_ident_end(src, plim, pp);
        const uint32_t pnlen = pnend - pp;
        if (!dts_is_valid_binding_ident(src, pp, pnlen) || seen_p_cnt >= 32U) return false;
        for (uint32_t k = 0; k < seen_p_cnt; k++) {
          if (seen_p[k].len == pnlen && memcmp(src + seen_p[k].start, src + pp, pnlen) == 0) return false;
        }
        seen_p[seen_p_cnt++] = (dts_span_t){ pp, pnlen };
        int64_t pa = skip_trivia(src, plim, pnend);
        if (pa < 0) return false;
        pp = (uint32_t)pa;
        if (pp < plim && src[pp] == '?') {
          pa = skip_trivia(src, plim, pp + 1U);
          if (pa < 0) return false;
          pp = (uint32_t)pa;
        }
        if (pp < plim && src[pp] == ':') {
          const int64_t te = scan_type_end(src, plim, pp + 1U, '=', ',');
          const uint32_t tend = (te >= 0) ? (uint32_t)te : plim;
          const dts_span_t tsp = trim_span(src, pp + 1U, tend);
          if (tsp.len == 0 || !verify_type_1pass(src, tsp.start, tsp.start + tsp.len)) return false;
          pp = tend;
        }
        if (pp < plim && src[pp] == '=') {
          const int64_t ee = scan_type_end(src, plim, pp + 1U, ',', 0);
          const uint32_t eend = (ee >= 0) ? (uint32_t)ee : plim;
          if (!verify_expr_1pass(src, pp + 1U, eend, false)) return false;
          pp = eend;
        }
        if (pp < plim) {
          if (src[pp] != ',') return false;
          pp++;
        }
      }
      an = skip_trivia(src, mlim, (uint32_t)pe);
      if (an < 0 || (uint32_t)an >= mlim) return false;
      p = (uint32_t)an;
      if (src[p] == ':') {
        const int64_t lb = scan_type_end(src, mlim, p + 1U, '{', 0);
        if (lb < 0 || (uint32_t)lb >= mlim || src[lb] != '{') return false;
        const dts_span_t rtp = trim_span(src, p + 1U, (uint32_t)lb);
        if (rtp.len == 0 || !verify_type_1pass(src, rtp.start, rtp.start + rtp.len)) return false;
        p = (uint32_t)lb;
      }
      if (src[p] != '{') return false;
      bool block_ok = true;
      const int64_t be = scan_and_verify_block(src, mlim, p, m_async, true, &block_ok);
      if (be < 0 || !block_ok) return false;
      p = (uint32_t)be;
      continue;
    }
    /* Class field: optional `: Type` and optional `= Expr` terminated by `;` or newline. */
    if (p < mlim && src[p] == ':') {
      bool has_semi = false, used_asi = false;
      const int64_t line_end = scan_stmt_end_asi(src, mlim, p + 1U, false, true, false, &has_semi, &used_asi);
      if (line_end < 0) return false;
      const uint32_t flim = has_semi ? (uint32_t)line_end - 1U : (uint32_t)line_end;
      const int64_t eq = scan_type_end(src, flim, p + 1U, '=', 0);
      if (eq >= 0 && (uint32_t)eq < flim && src[eq] == '=') {
        const dts_span_t tsp = trim_span(src, p + 1U, (uint32_t)eq);
        if (tsp.len == 0 || !verify_type_1pass(src, tsp.start, tsp.start + tsp.len)) return false;
        /* Re-scan initializer expression end from `=` in case initializer spans multiple lines. */
        bool e_semi = false, e_asi = false;
        const int64_t end = scan_stmt_end_asi(src, mlim, (uint32_t)eq + 1U, false, true, false, &e_semi, &e_asi);
        if (end < 0) return false;
        const uint32_t elim = e_semi ? (uint32_t)end - 1U : (uint32_t)end;
        if (!verify_expr_1pass(src, (uint32_t)eq + 1U, elim, false)) return false;
        p = (uint32_t)end;
        continue;
      }
      const dts_span_t tsp = trim_span(src, p + 1U, flim);
      if (tsp.len == 0 || !verify_type_1pass(src, tsp.start, tsp.start + tsp.len)) return false;
      p = (uint32_t)line_end;
      continue;
    }
    if (p < mlim && src[p] == '=') {
      bool has_semi = false, used_asi = false;
      const int64_t end = scan_stmt_end_asi(src, mlim, p + 1U, false, true, false, &has_semi, &used_asi);
      if (end < 0) return false;
      const uint32_t elim = has_semi ? (uint32_t)end - 1U : (uint32_t)end;
      if (!verify_expr_1pass(src, p + 1U, elim, false)) return false;
      p = (uint32_t)end;
      continue;
    }
    if (p < mlim && src[p] == ';') { p++; continue; }
    return false;
  }
  return true;
}

/* Fallback check (only runs when an imported name collides with a type-parameter name in `tparams_set`):
 * returns true if `name` is referenced in any top-level declaration in `decls` whose own `<...>`
 * type-parameter list does NOT declare `name`. */
static bool is_ident_used_in_unshadowed_decl(
  const uint8_t *decls, uint32_t decls_len,
  const uint8_t *name, uint32_t name_len
) {
  uint32_t p = 0;
  while (p < decls_len) {
    while (p < decls_len && is_ws(decls[p])) p++;
    if (p >= decls_len) break;
    /* Find end of this top-level declaration (balanced `{}`/`()`/`[]` until `;` or `}` at depth 0). */
    uint32_t start = p;
    uint32_t paren = 0, brace = 0, bracket = 0;
    bool in_str = false;
    uint8_t q = 0;
    while (p < decls_len) {
      const uint8_t c = decls[p];
      if (in_str) {
        if (c == '\\') { p += 2U; continue; }
        if (c == q) in_str = false;
        p++; continue;
      }
      if (c == '\'' || c == '"' || c == '`') { in_str = true; q = c; p++; continue; }
      if (c == '/' && p + 1U < decls_len && decls[p + 1U] == '/') {
        while (p < decls_len && decls[p] != '\n') p++;
        continue;
      }
      if (c == '(') paren++;
      else if (c == ')' && paren > 0) paren--;
      else if (c == '{') brace++;
      else if (c == '}') {
        if (brace > 0) brace--;
        if (brace == 0 && paren == 0 && bracket == 0) { p++; break; }
      }
      else if (c == '[') bracket++;
      else if (c == ']' && bracket > 0) bracket--;
      else if (c == ';' && paren == 0 && brace == 0 && bracket == 0) { p++; break; }
      p++;
    }
    const uint32_t end = p;
    /* Quick scan: does this declaration contain `name` as an identifier? */
    bool mentions = false;
    bool shadows = false;
    bool past_eq = false;
    uint32_t k = start, pd_k = 0, bd_k = 0;
    while (k < end) {
      if (decls[k] == '\'' || decls[k] == '"') {
        const int64_t se = skip_string(decls, end, k);
        k = (se > 0) ? (uint32_t)se : end;
        continue;
      }
      if (decls[k] == '(') { pd_k++; k++; continue; }
      if (decls[k] == ')' && pd_k > 0) { pd_k--; k++; continue; }
      if (decls[k] == '{') { bd_k++; k++; continue; }
      if (decls[k] == '}' && bd_k > 0) { bd_k--; k++; continue; }
      if (decls[k] == '=' && pd_k == 0 && bd_k == 0 && !(k + 1U < end && decls[k + 1U] == '>')) {
        past_eq = true; k++; continue;
      }
      if (decls[k] == '<') {
        /* Only treat `<...>` as type parameter declarations before top-level `=` (not type arguments like `B<T>` on RHS). */
        if (!past_eq) {
          const int64_t te = skip_balanced(decls, end, k, '<', '>');
          if (te > 0) {
            dts_set_t own_tp;
            set_init(&own_tp, decls, 8U);
            if (!own_tp.oom && collect_type_param_names(decls, k, (uint32_t)te, &own_tp)) {
              if (set_contains_bytes(&own_tp, name, name_len)) shadows = true;
            }
            set_free(&own_tp);
          }
        }
        k++;
        continue;
      }
      if (is_id_start(decls[k])) {
        const uint32_t ke = scan_ident_end(decls, end, k);
        if (ke - k == name_len && memcmp(decls + k, name, name_len) == 0) mentions = true;
        k = ke;
        continue;
      }
      k++;
    }
    if (mentions && !shadows) return true;
  }
  return false;
}

static tmt_dts_result_t emit_dts_impl(
  const uint8_t *source, uint32_t size, bool is_tsx, bool prescanned, bool is_ascii,
  char *stack_out, size_t stack_out_cap
) {
  tmt_dts_result_t res = { NULL, 0, false, false, false, NULL, 0 };
  if (size == 0 || size > tmt_dts_size_limit) return res;
#ifndef CBMC
  if (is_tsx) {
    /* JSX elements are expressions, so no declaration shows one. Each is replaced by a call of the same length,
     * and what is left is read as a plain module. The elements themselves are checked by the caller. */
    char *js = (char *)malloc((size_t)size + 64U);
    uint8_t *masked = (uint8_t *)malloc((size_t)size + 1U);
    fs_lower_buf_t lb;
    memset(&lb, 0, sizeof(lb));
    lb.check_only = true;
    size_t js_len = 0;
    bool edited = false;
    const char *lowered = js && masked ? tmt_fast_strip_tsx(source, size, 0, true, js, &js_len, &edited, &lb) : NULL;
    if (lowered) {
      memcpy(masked, source, size);
      masked[size] = 0;
      for (uint32_t i = 0; i < lb.jsx_span_count; i++) {
        const uint32_t from = lb.jsx_spans[i * 2U], to = lb.jsx_spans[i * 2U + 1U];
        for (uint32_t k = from; k < to; k++) {
          if (masked[k] != '\n' && masked[k] != '\r') masked[k] = ' ';
        }
        memcpy(masked + from, "_()", 3U); /* the shortest element, `<a/>`, has four bytes */
      }
      res = emit_dts_impl(masked, size, false, prescanned, is_ascii, stack_out, stack_out_cap);
      if (lb.jsx_span_count > 0) res.verified = false;
      if (res.ok && !res.verified && !lb.type_only) {
        if (lowered == js) {
          res.js = js;
          js = NULL;
        } else if ((res.js = (char *)malloc(js_len + 1U)) != NULL) {
          memcpy(res.js, lowered, js_len);
          res.js[js_len] = '\0';
        }
        res.js_len = js_len;
      }
    }
    free(js);
    free(masked);
    free(lb.data);
    free(lb.runs);
    free(lb.jsx_spans);
    return res;
  }
#else
  if (is_tsx) return res;
#endif

  if (!prescanned) {
    is_ascii = true;
    if (!dts_simd_prescan(source, size, &is_ascii)) return res;
  }

  dts_buf_t decls;
  if (stack_out && stack_out_cap >= 256U) {
    buf_init_stack(&decls, stack_out, stack_out_cap);
  } else {
    buf_init(&decls, (size_t)size + 256U);
  }
  if (decls.oom) return res;

  dts_imp_t stack_imps[8];
  dts_imp_t *imps = stack_imps;
  uint32_t imp_count = 0, imp_cap = 8U;
  dts_imp_item_t stack_items[16];
  dts_imp_item_t *imp_items = stack_items;
  uint32_t item_count = 0, item_cap = 16U;

  dts_span_t *local_names = NULL;
  uint32_t local_count = 0, local_cap = 0;

  dts_local_decl_t *local_decls = NULL;
  uint32_t local_decl_count = 0, local_decl_cap = 0;
  dts_buf_t local_buf;
  char stack_local_buf[512];
  buf_init_stack(&local_buf, stack_local_buf, sizeof(stack_local_buf));

  dts_span_t last_overload = { 0, 0 };
  dts_span_t last_local_overload = { 0, 0 };

  dts_set_t tparams_set;
  set_init(&tparams_set, source, 32U);
  dts_set_t local_tparams_set;
  set_init(&local_tparams_set, source, 16U);
  dts_set_t seen_values;
  const uint32_t seen_init_cap = (size >= 24576U) ? 2048U : ((size >= 8192U) ? 512U : 32U);
  set_init(&seen_values, source, seen_init_cap);
  /* Lazily allocated only when the module contains `export { ... }` or `export * as ...`. */
  dts_set_t seen_exports;
  memset(&seen_exports, 0, sizeof(seen_exports));
  if (tparams_set.oom || local_tparams_set.oom || seen_values.oom) {
    set_free(&tparams_set);
    set_free(&local_tparams_set);
    set_free(&seen_values);
    buf_free(&decls);
    return res;
  }

#define CLEAR_PENDING_OVERLOADS() do { \
  if (last_overload.len > 0 || last_local_overload.len > 0) { \
    self_verified = false; \
    last_overload.len = 0; \
    last_local_overload.len = 0; \
  } \
} while (0)

  bool has_export = false;
  uint32_t private_refs = 0;
  bool has_scope_marker = false; /* an `export default <ident>` already keeps local declarations private */
  bool self_verified = true;
  bool decls_may_ref_id = false;
  bool iter_prim_only = false;
  size_t prev_decls_len = 0;
  bool ok = true;
  uint32_t pos = 0;

  /* Counts top-level statements and, among them, those that declare nothing (expressions, `if`). */
  uint32_t stmt_count = 0, expr_stmt_count = 0;
  while (pos < size) {
    if (decls.len > prev_decls_len) {
      if (!iter_prim_only) decls_may_ref_id = true;
      prev_decls_len = decls.len;
    }
    iter_prim_only = false;
    const int64_t t = skip_trivia(source, size, pos);
    if (t < 0) { ok = false; break; }
    pos = (uint32_t)t;
    if (pos >= size) break;
    if (source[pos] == ';') { pos++; continue; }
    stmt_count++;

    /* 1. import statement */
    if (match_kw(source, size, pos, "import", 6)) {
      CLEAR_PENDING_OVERLOADS();
      bool has_semi = false, used_asi = false;
      const int64_t end = scan_stmt_end_asi(source, size, pos, false, false, false, &has_semi, &used_asi);
      if (end < 0) { ok = false; break; }
      if (used_asi && !is_safe_toplevel_asi_next(source, size, (uint32_t)end)) self_verified = false;
      if (!parse_import_stmt(source, pos, (uint32_t)end,
            &imps, &imp_count, &imp_cap, stack_imps, &imp_items, &item_count, &item_cap, stack_items)) {
        ok = false;
        break;
      }
      /* Track value-import bindings in `seen_values` so redeclarations fall back to V8/TS. */
      if (self_verified && imp_count > 0) {
        const dts_imp_t *li = &imps[imp_count - 1U];
        if (!li->is_type && li->kind != 3) {
          if (li->kind == 0) {
            for (uint32_t k = 0; k < li->item_count; k++) {
              const dts_imp_item_t *it = &imp_items[li->item_offset + k];
              if (!set_insert_unique(&seen_values, it->local.start, it->local.len)) {
                self_verified = false;
                break;
              }
            }
          }
          if (li->single_local.len > 0 && !set_insert_unique(&seen_values, li->single_local.start, li->single_local.len)) {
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
        CLEAR_PENDING_OVERLOADS();
        bool has_semi = false, used_asi = false;
        const int64_t end = scan_stmt_end_asi(source, size, pos, false, false, false, &has_semi, &used_asi);
        if (end < 0) { ok = false; break; }
        /* Unbound local `export { X };` requires full binding verification via V8/Pulse;
         * re-exports (`export ... from "..."`) and bound local exports also check duplicate export names. */
        if (used_asi && !is_safe_toplevel_asi_next(source, size, (uint32_t)end)) self_verified = false;
        if (self_verified) {
          const uint32_t clause_end = has_semi ? (uint32_t)end - 1U : (uint32_t)end;
          const bool is_reexport = dv_verify_export_clause(source, p, clause_end, true);
          const bool is_local_export = (!is_reexport && source[p] == '{' && dv_verify_export_clause(source, p, clause_end, false));
          if (!is_reexport && !is_local_export) {
            self_verified = false;
          } else {
            if (seen_exports.cap == 0) set_init(&seen_exports, source, 32U);
            dv_t ep = dv_init(source, p, clause_end, false, false, false);
            if (seen_exports.oom || !dv_next(&ep)) {
              self_verified = false;
            } else if (dv_is_punc(&ep, '*')) {
              if (dv_next(&ep) && dv_is_kw(&ep, DV_KW_AS) && dv_next(&ep) && ep.tok.kind == DV_TOK_ID) {
                const uint32_t elen = ep.tok.end - ep.tok.start;
                if (set_is_exported_bytes(&seen_values, source + ep.tok.start, elen) ||
                    !set_insert_unique(&seen_exports, ep.tok.start, elen)) {
                  self_verified = false;
                }
              }
            } else if (dv_is_punc(&ep, '{') && dv_next(&ep)) {
              while (!dv_is_punc(&ep, '}')) {
                bool is_type_spec = false;
                if (dv_is_kw(&ep, DV_KW_TYPE)) {
                  dv_mark_t m = dv_save(&ep);
                  if (dv_next(&ep) && ep.tok.kind == DV_TOK_ID) is_type_spec = true;
                  else dv_restore(&ep, m);
                }
                const uint32_t loc_s = ep.tok.start, loc_len = ep.tok.end - ep.tok.start;
                uint32_t exp_s = loc_s, exp_len = loc_len;
                if (is_local_export && !is_type_spec && !set_contains_bytes(&seen_values, source + loc_s, loc_len)) {
                  bool is_imported_type = false;
                  for (uint32_t ii = 0; ii < imp_count && !is_imported_type; ii++) {
                    if (!imps[ii].is_type) continue;
                    if (imps[ii].kind == 0) {
                      for (uint32_t kk = 0; kk < imps[ii].item_count; kk++) {
                        const dts_imp_item_t *it = &imp_items[imps[ii].item_offset + kk];
                        if (it->local.len == loc_len && memcmp(source + it->local.start, source + loc_s, loc_len) == 0) {
                          is_imported_type = true;
                          break;
                        }
                      }
                    } else if (imps[ii].kind != 3 && imps[ii].single_local.len == loc_len &&
                               memcmp(source + imps[ii].single_local.start, source + loc_s, loc_len) == 0) {
                      is_imported_type = true;
                    }
                  }
                  if (!is_imported_type) {
                    self_verified = false;
                    break;
                  }
                }
                if (!dv_next(&ep)) { self_verified = false; break; }
                if (dv_is_kw(&ep, DV_KW_AS)) {
                  if (!dv_next(&ep)) { self_verified = false; break; }
                  exp_s = ep.tok.start;
                  exp_len = ep.tok.end - ep.tok.start;
                  if (!dv_next(&ep)) { self_verified = false; break; }
                }
                if (!is_type_spec &&
                    (set_is_exported_bytes(&seen_values, source + exp_s, exp_len) ||
                     !set_insert_unique(&seen_exports, exp_s, exp_len))) {
                  self_verified = false;
                  break;
                }
                if (dv_is_punc(&ep, ',') && !dv_next(&ep)) { self_verified = false; break; }
              }
            } else {
              self_verified = false;
            }
          }
        }
        const dts_span_t stmt = trim_span(source, pos, (uint32_t)end);
        buf_append(&decls, (const char *)(source + stmt.start), stmt.len);
        if (!has_semi) buf_append_char(&decls, ';');
        buf_append_char(&decls, '\n');
        pos = (uint32_t)end;
        continue;
      }

      /* export type { ... } [from "..."]; or export type Name<...> = ...; */
      if (match_kw(source, size, p, "type", 4)) {
        CLEAR_PENDING_OVERLOADS();
        bool has_semi = false, used_asi = false;
        const int64_t end = scan_stmt_end_asi(source, size, pos, false, false, true, &has_semi, &used_asi);
        if (end < 0) { ok = false; break; }
        if (used_asi && !is_safe_toplevel_asi_next(source, size, (uint32_t)end)) self_verified = false;
        const uint32_t body_end_u = has_semi ? (uint32_t)end - 1U : (uint32_t)end;
        const int64_t tname = skip_trivia(source, body_end_u, p + 4U);
        if (tname > 0 && (uint32_t)tname < body_end_u && is_id_start(source[tname])) {
          const uint32_t tn_end = scan_ident_end(source, body_end_u, (uint32_t)tname);
          const int64_t after_tn = skip_trivia(source, body_end_u, tn_end);
          if (after_tn > 0 && (uint32_t)after_tn < body_end_u && source[after_tn] == '<') {
            const int64_t tp_end = skip_balanced(source, body_end_u, (uint32_t)after_tn, '<', '>');
            if (tp_end < 0 || !collect_type_param_names(source, (uint32_t)after_tn, (uint32_t)tp_end, &tparams_set)) {
              ok = false; break;
            }
          }
          if (!validate_type_expr_annotated(source, tn_end, body_end_u)) { ok = false; break; }
          if (self_verified) {
            const int64_t eq = scan_type_end(source, body_end_u, tn_end, '=', ';');
            if (eq < 0 || (uint32_t)eq >= body_end_u || source[eq] != '=' ||
                !verify_type_1pass(source, (uint32_t)eq + 1U, body_end_u)) {
              self_verified = false;
            }
          }
        } else {
          /* `export type { ... } [from "..."]` -> erased at runtime; verify clause syntax */
          if (self_verified && (tname < 0 || !dv_verify_export_clause(source, (uint32_t)tname, body_end_u, false))) {
            self_verified = false;
          }
        }
        const dts_span_t stmt = trim_span(source, pos, (uint32_t)end);
        buf_append(&decls, (const char *)(source + stmt.start), stmt.len);
        if (!has_semi) buf_append_char(&decls, ';');
        buf_append_char(&decls, '\n');
        pos = (uint32_t)end;
        continue;
      }

      /* export interface Name<...> { ... } */
      if (match_kw(source, size, p, "interface", 9)) {
        CLEAR_PENDING_OVERLOADS();
        const int64_t ns = skip_trivia(source, size, p + 9U);
        if (ns < 0 || (uint32_t)ns >= size || !is_id_start(source[ns])) { ok = false; break; }
        const uint32_t nend = scan_ident_end(source, size, (uint32_t)ns);
        if (nend < size && source[nend] >= 0x80U) { ok = false; break; }
        int64_t after_n = skip_trivia(source, size, nend);
        if (after_n > 0 && (uint32_t)after_n < size && source[after_n] == '<') {
          const int64_t tp_end = skip_balanced(source, size, (uint32_t)after_n, '<', '>');
          if (tp_end < 0 || !collect_type_param_names(source, (uint32_t)after_n, (uint32_t)tp_end, &tparams_set)) {
            ok = false; break;
          }
          after_n = skip_trivia(source, size, (uint32_t)tp_end);
        }
        const int64_t brace_at = (after_n > 0 && (uint32_t)after_n < size && source[after_n] == '{')
          ? after_n
          : scan_type_end(source, size, (after_n > 0) ? (uint32_t)after_n : nend, '{', 0);
        if (brace_at < 0 || (uint32_t)brace_at >= size || source[brace_at] != '{') { ok = false; break; }
        uint32_t flat_body_end = 0;
        if (!dts_scan_and_validate_flat_interface_body(source, size, (uint32_t)brace_at, &flat_body_end)) {
          const int64_t body_end_i = skip_balanced(source, size, (uint32_t)brace_at, '{', '}');
          if (body_end_i < 0) { ok = false; break; }
          if (!validate_type_body_annotated(source, (uint32_t)brace_at + 1U, (uint32_t)body_end_i - 1U, 0)) {
            ok = false; break;
          }
          flat_body_end = (uint32_t)body_end_i;
        }
        const dts_span_t stmt = trim_span(source, pos, flat_body_end);
        buf_append(&decls, (const char *)(source + stmt.start), stmt.len);
        buf_append_char(&decls, '\n');
        pos = flat_body_end;
        continue;
      }

      /* `export declare namespace` shares the `export namespace` path below. */
      uint32_t ns_kw = p;
      if (match_kw(source, size, p, "declare", 7)) {
        const int64_t ad = skip_trivia(source, size, p + 7U);
        if (ad > 0 && (uint32_t)ad < size && match_kw(source, size, (uint32_t)ad, "namespace", 9)) ns_kw = (uint32_t)ad;
      }
      const bool ns_ambient = ns_kw != p;

      /* export declare const|let|var|function|class ... */
      if (!ns_ambient && match_kw(source, size, p, "declare", 7)) {
        CLEAR_PENDING_OVERLOADS();
        const int64_t dp64 = skip_trivia(source, size, p + 7U);
        if (dp64 < 0 || (uint32_t)dp64 >= size) { ok = false; break; }
        const uint32_t dp = (uint32_t)dp64;
        if (match_kw(source, size, dp, "const", 5) ||
            match_kw(source, size, dp, "let", 3) ||
            match_kw(source, size, dp, "var", 3) ||
            match_kw(source, size, dp, "function", 8)) {
          bool has_semi = false, used_asi = false;
          const int64_t end = scan_stmt_end_asi(source, size, pos, false, true, true, &has_semi, &used_asi);
          if (end < 0) { ok = false; break; }
          if (source[dp] != 'f') {
            if (used_asi && !is_safe_toplevel_asi_next(source, size, (uint32_t)end)) self_verified = false;
            if (self_verified) {
              const uint32_t kw_d = (source[dp] == 'c') ? 5U : 3U;
              const uint32_t lim_d = has_semi ? (uint32_t)end - 1U : (uint32_t)end;
              const int64_t ns_d = skip_trivia(source, lim_d, dp + kw_d);
              if (ns_d < 0 || (uint32_t)ns_d >= lim_d || !is_id_start(source[ns_d])) {
                self_verified = false;
              } else {
                const uint32_t ne_d = scan_ident_end(source, lim_d, (uint32_t)ns_d);
                const int64_t col_d = skip_trivia(source, lim_d, ne_d);
                if (col_d < 0 || (uint32_t)col_d >= lim_d || source[col_d] != ':' ||
                    !verify_type_1pass(source, (uint32_t)col_d + 1U, lim_d)) {
                  self_verified = false;
                }
              }
            }
          } else {
            self_verified = false;
          }
          const dts_span_t stmt = trim_span(source, pos, (uint32_t)end);
          buf_append(&decls, (const char *)(source + stmt.start), stmt.len);
          if (!has_semi) buf_append_char(&decls, ';');
          buf_append_char(&decls, '\n');
          pos = (uint32_t)end;
          continue;
        }
        if (match_kw(source, size, dp, "class", 5)) {
          /* Ambient classes are emitted verbatim; only fully annotated members tsc keeps as written. */
          const int64_t ns = skip_trivia(source, size, dp + 5U);
          if (ns < 0 || (uint32_t)ns >= size || !is_id_start(source[ns])) { ok = false; break; }
          const uint32_t nstart = (uint32_t)ns;
          const uint32_t nend = scan_ident_end(source, size, nstart);
          if ((nend < size && source[nend] >= 0x80U) ||
              !dts_is_valid_binding_ident(source, nstart, nend - nstart)) { ok = false; break; }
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
          if (body_end < 0 ||
              !verify_heritage_header_1pass(source, nend, (uint32_t)brace_at, true) ||
              !verify_ambient_class_body(source, (uint32_t)brace_at, (uint32_t)body_end, true)) {
            ok = false; break;
          }
          self_verified = false;
          const dts_span_t stmt = trim_span(source, pos, (uint32_t)body_end);
          buf_append(&decls, (const char *)(source + stmt.start), stmt.len);
          buf_append_char(&decls, '\n');
          pos = (uint32_t)body_end;
          continue;
        }
        ok = false;
        break;
      }

      /* export [declare] namespace Name { ... } (pure type/interface namespace) */
      if (match_kw(source, size, ns_kw, "namespace", 9)) {
        CLEAR_PENDING_OVERLOADS();
        const int64_t ns = skip_trivia(source, size, ns_kw + 9U);
        if (ns < 0 || (uint32_t)ns >= size || !is_id_start(source[ns])) { ok = false; break; }
        const uint32_t nstart = (uint32_t)ns;
        const uint32_t nend = scan_ident_end(source, size, nstart);
        const int64_t brace_at = skip_trivia(source, size, nend);
        if (brace_at < 0 || (uint32_t)brace_at >= size || source[brace_at] != '{') { ok = false; break; }
        const int64_t body_end = skip_balanced(source, size, (uint32_t)brace_at, '{', '}');
        if (body_end < 0) { ok = false; break; }
        /* Verify every statement inside the namespace is `[export] type ...` or `[export] interface ...`. */
        uint32_t np = (uint32_t)brace_at + 1U;
        const uint32_t nlim = (uint32_t)body_end - 1U;
        bool ns_pure_types = true;
        bool ns_has_private = false;
        bool ns_has_export = false;
        while (np < nlim) {
          const int64_t nt = skip_trivia(source, nlim, np);
          if (nt < 0) { ns_pure_types = false; break; }
          np = (uint32_t)nt;
          if (np >= nlim) break;
          if (source[np] == ';') { np++; continue; }
          if (match_kw(source, nlim, np, "export", 6)) {
            ns_has_export = true;
            const int64_t ae = skip_trivia(source, nlim, np + 6U);
            if (ae < 0 || (uint32_t)ae >= nlim) { ns_pure_types = false; break; }
            np = (uint32_t)ae;
          } else {
            ns_has_private = true;
          }
          if (match_kw(source, nlim, np, "type", 4)) {
            const int64_t eq = scan_type_end(source, nlim, np + 4U, '=', 0);
            if (eq < 0 || (uint32_t)eq >= nlim || source[eq] != '=') { ns_pure_types = false; break; }
            const int64_t te = scan_stmt_end_asi(source, nlim, (uint32_t)eq + 1U, false, true, true, NULL, NULL);
            if (te < 0) { ns_pure_types = false; break; }
            np = (uint32_t)te;
            continue;
          }
          if (match_kw(source, nlim, np, "interface", 9)) {
            const int64_t ib = scan_type_end(source, nlim, np + 9U, '{', 0);
            if (ib < 0 || (uint32_t)ib >= nlim || source[ib] != '{') { ns_pure_types = false; break; }
            const int64_t ibe = skip_balanced(source, nlim, (uint32_t)ib, '{', '}');
            if (ibe < 0 || !validate_type_body_annotated(source, (uint32_t)ib + 1U, (uint32_t)ibe - 1U, 0)) {
              ns_pure_types = false; break;
            }
            np = (uint32_t)ibe;
            continue;
          }
          ns_pure_types = false;
          break;
        }
        if (!ns_pure_types) { ok = false; break; }
        self_verified = false;
        buf_append_cstr(&decls, "export declare namespace ");
        /* Ambient members are implicitly exported, so tsc strips redundant inner `export` and adds no `export {}`. */
        if (ns_ambient && ns_has_export) {
          buf_append(&decls, (const char *)(source + nstart), (uint32_t)brace_at + 1U - nstart);
          uint32_t ep2 = (uint32_t)brace_at + 1U;
          uint32_t copy_from = ep2;
          bool ns_emit_ok = true;
          while (ep2 < nlim) {
            const int64_t nt2 = skip_trivia(source, nlim, ep2);
            if (nt2 < 0) { ns_emit_ok = false; break; }
            ep2 = (uint32_t)nt2;
            if (ep2 >= nlim) break;
            if (source[ep2] == ';') { ep2++; continue; }
            if (match_kw(source, nlim, ep2, "export", 6)) {
              const int64_t ae2 = skip_trivia(source, nlim, ep2 + 6U);
              if (ae2 < 0 || (uint32_t)ae2 >= nlim) { ns_emit_ok = false; break; }
              buf_append(&decls, (const char *)(source + copy_from), ep2 - copy_from);
              copy_from = (uint32_t)ae2;
              ep2 = (uint32_t)ae2;
            }
            if (match_kw(source, nlim, ep2, "type", 4)) {
              const int64_t eq2 = scan_type_end(source, nlim, ep2 + 4U, '=', 0);
              const int64_t te2 = (eq2 >= 0 && (uint32_t)eq2 < nlim)
                  ? scan_stmt_end_asi(source, nlim, (uint32_t)eq2 + 1U, false, true, true, NULL, NULL) : -1;
              if (te2 < 0) { ns_emit_ok = false; break; }
              ep2 = (uint32_t)te2;
            } else if (match_kw(source, nlim, ep2, "interface", 9)) {
              const int64_t ib2 = scan_type_end(source, nlim, ep2 + 9U, '{', 0);
              const int64_t ibe2 = (ib2 >= 0 && (uint32_t)ib2 < nlim)
                  ? skip_balanced(source, nlim, (uint32_t)ib2, '{', '}') : -1;
              if (ibe2 < 0) { ns_emit_ok = false; break; }
              ep2 = (uint32_t)ibe2;
            } else {
              ns_emit_ok = false;
              break;
            }
          }
          if (!ns_emit_ok) { ok = false; break; }
          buf_append(&decls, (const char *)(source + copy_from), (uint32_t)body_end - copy_from);
        } else if (ns_has_private && !ns_ambient) {
          buf_append(&decls, (const char *)(source + nstart), (uint32_t)brace_at + 1U - nstart);
          buf_append_cstr(&decls, " export {};");
          buf_append(&decls, (const char *)(source + (uint32_t)brace_at + 1U), (uint32_t)body_end - ((uint32_t)brace_at + 1U));
        } else {
          buf_append(&decls, (const char *)(source + nstart), (uint32_t)body_end - nstart);
        }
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
          CLEAR_PENDING_OVERLOADS();
          const int64_t ns = skip_trivia(source, size, ep + 4U);
          if (ns < 0 || (uint32_t)ns >= size || !is_id_start(source[ns])) { ok = false; break; }
          const uint32_t nstart = (uint32_t)ns;
          const uint32_t nend = scan_ident_end(source, size, nstart);
          if (nend < size && source[nend] >= 0x80U) { ok = false; break; }
          const int64_t brace_at = skip_trivia(source, size, nend);
          if (brace_at < 0 || (uint32_t)brace_at >= size || source[brace_at] != '{') { ok = false; break; }
          const int64_t body_end = skip_balanced(source, size, (uint32_t)brace_at, '{', '}');
          if (body_end < 0) { ok = false; break; }
          char stack_eb[512];
          dts_buf_t ebody;
          buf_init_stack(&ebody, stack_eb, sizeof(stack_eb));
          if (!emit_enum_body(source, nstart, nend - nstart, (uint32_t)brace_at + 1U, (uint32_t)body_end - 1U, &ebody)) {
            buf_free(&ebody);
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
          buf_append(&decls, ebody.data, ebody.len);
          buf_append_char(&decls, '\n');
          buf_free(&ebody);
          pos = (uint32_t)body_end;
          continue;
        }
      }

      /* export const|let|var name[: Type] [= expr]; */
      if (match_kw(source, size, p, "const", 5) ||
          match_kw(source, size, p, "let", 3) ||
          match_kw(source, size, p, "var", 3)) {
        CLEAR_PENDING_OVERLOADS();
        const bool is_const_kw = (source[p] == 'c');
        const uint32_t kw_len = is_const_kw ? 5U : 3U;
        const int64_t ns = skip_trivia(source, size, p + kw_len);
        if (ns < 0 || (uint32_t)ns >= size || !is_id_start(source[ns])) { ok = false; break; }
        const uint32_t nstart = (uint32_t)ns;
        const uint32_t nend = scan_ident_end(source, size, nstart);
        if ((nend < size && source[nend] >= 0x80U) ||
            !dts_is_valid_binding_ident(source, nstart, nend - nstart)) { ok = false; break; }
        const int64_t sep = skip_trivia(source, size, nend);
        if (sep < 0 || (uint32_t)sep >= size) { ok = false; break; }

        if (source[sep] == ':') {
          /* Fast path for `export const|let|var name: <primitive> = <plain_int>;` (zero expr/type verifier overhead). */
          uint32_t fp = (uint32_t)sep + 1U;
          while (fp < size && (source[fp] == ' ' || source[fp] == '\t')) fp++;
          if (fp < size && is_id_start(source[fp])) {
            const uint32_t ft_end = scan_ident_end(source, size, fp);
            const uint32_t ft_len = ft_end - fp;
            if (dts_is_primitive_type_kw(source + fp, ft_len)) {
              uint32_t fq = ft_end;
              while (fq < size && (source[fq] == ' ' || source[fq] == '\t')) fq++;
              uint32_t after_semi = 0;
              if (fq < size && source[fq] == '=' &&
                  dts_is_plain_int_semi(source, size, fq + 1U, &after_semi)) {
                if (self_verified) {
                  if (!set_insert_unique_ex(&seen_values, nstart, nend - nstart, true) ||
                      (seen_exports.count > 0 && set_contains_bytes(&seen_exports, source + nstart, nend - nstart))) {
                    self_verified = false;
                  }
                }
                BUF_APPEND_LIT(&decls, "export declare ");
                buf_append(&decls, (const char *)(source + p), kw_len);
                buf_append_char(&decls, ' ');
                buf_append(&decls, (const char *)(source + nstart), nend - nstart);
                BUF_APPEND_LIT(&decls, ": ");
                buf_append(&decls, (const char *)(source + fp), ft_len);
                BUF_APPEND_LIT(&decls, ";\n");
                iter_prim_only = true;
                pos = after_semi;
                continue;
              }
            }
          }
          const int64_t tstart = skip_trivia(source, size, (uint32_t)sep + 1U);
          if (tstart < 0 || (uint32_t)tstart >= size) { ok = false; break; }
          int64_t eq_at = scan_type_end(source, size, (uint32_t)tstart, '=', ';');
          bool has_init = false;
          int64_t end = -1;
          uint32_t type_end_pos = 0;
          if (eq_at > 0 && (uint32_t)eq_at < size && source[eq_at] == '=') {
            if (!is_const_kw) {
              /* Check if ASI ended the declaration before `=` (e.g. `export let a: T\nexport let b = 1`). */
              bool asi_semi = false, asi_used = false;
              const int64_t asi_t = scan_stmt_end_asi(source, (uint32_t)eq_at, (uint32_t)tstart, false, true, true, &asi_semi, &asi_used);
              if (asi_t > 0 && (uint32_t)asi_t < (uint32_t)eq_at) {
                type_end_pos = asi_semi ? (uint32_t)asi_t - 1U : (uint32_t)asi_t;
                end = asi_t;
                if (asi_used && !is_safe_toplevel_asi_next(source, size, (uint32_t)end)) self_verified = false;
              } else {
                has_init = true;
                type_end_pos = (uint32_t)eq_at;
              }
            } else {
              has_init = true;
              type_end_pos = (uint32_t)eq_at;
            }
          } else if (!is_const_kw) {
            /* `export let x: Type;` or `export let x: Type\n...` without initializer */
            bool has_semi = false, used_asi = false;
            end = scan_stmt_end_asi(source, size, (uint32_t)tstart, false, true, true, &has_semi, &used_asi);
            if (end < 0) { ok = false; break; }
            type_end_pos = has_semi ? (uint32_t)end - 1U : (uint32_t)end;
            if (used_asi && !is_safe_toplevel_asi_next(source, size, (uint32_t)end)) self_verified = false;
          } else {
            ok = false; break;
          }
          const dts_span_t type_span = trim_span(source, (uint32_t)tstart, type_end_pos);
          if (type_span.len == 0 || span_contains_line_comment(source, type_span) ||
              !validate_type_expr_annotated(source, type_span.start, type_span.start + type_span.len)) {
            ok = false; break;
          }
          if (!has_init && self_verified) {
            if (!set_insert_unique_ex(&seen_values, nstart, nend - nstart, true) ||
                (seen_exports.count > 0 && set_contains_bytes(&seen_exports, source + nstart, nend - nstart)) ||
                !verify_type_1pass(source, type_span.start, type_span.start + type_span.len)) {
              self_verified = false;
            }
          }
          if (has_init) {
            bool has_semi = false, used_asi = false;
            end = scan_stmt_end_asi(source, size, (uint32_t)eq_at + 1U, false, true, false, &has_semi, &used_asi);
            if (end < 0) { ok = false; break; }
            if (used_asi && !is_safe_toplevel_asi_next(source, size, (uint32_t)end)) self_verified = false;
            const uint32_t expr_end = has_semi ? (uint32_t)end - 1U : (uint32_t)end;
            if (self_verified) {
              if (!set_insert_unique_ex(&seen_values, nstart, nend - nstart, true) ||
                  (seen_exports.count > 0 && set_contains_bytes(&seen_exports, source + nstart, nend - nstart)) ||
                  !verify_type_1pass(source, type_span.start, type_span.start + type_span.len) ||
                  !verify_expr_1pass(source, (uint32_t)eq_at + 1U, expr_end, false)) {
                self_verified = false;
              }
            }
          }
          buf_append_cstr(&decls, "export declare ");
          buf_append(&decls, (const char *)(source + p), kw_len);
          buf_append_char(&decls, ' ');
          buf_append(&decls, (const char *)(source + nstart), nend - nstart);
          buf_append_cstr(&decls, ": ");
          buf_append(&decls, (const char *)(source + type_span.start), type_span.len);
          buf_append_cstr(&decls, ";\n");
          if (dts_is_primitive_type_kw(source + type_span.start, type_span.len)) {
            iter_prim_only = true;
          }
          pos = (uint32_t)end;
          continue;
        }

        if (source[sep] == '=') {
          bool has_semi = false, used_asi = false;
          const int64_t end = scan_stmt_end_asi(source, size, (uint32_t)sep + 1U, false, true, false, &has_semi, &used_asi);
          if (end < 0) { ok = false; break; }
          const uint32_t expr_end = has_semi ? (uint32_t)end - 1U : (uint32_t)end;
          const int64_t es = skip_trivia(source, expr_end, (uint32_t)sep + 1U);
          if (es < 0 || (uint32_t)es >= expr_end) { ok = false; break; }
          const dts_span_t init_sp = trim_span(source, (uint32_t)es, expr_end);
          if (init_sp.len == 0) { ok = false; break; }
          if (used_asi && !is_safe_toplevel_asi_next(source, size, (uint32_t)end)) self_verified = false;
          if (self_verified) {
            if (!set_insert_unique_ex(&seen_values, nstart, nend - nstart, true) ||
                (seen_exports.count > 0 && set_contains_bytes(&seen_exports, source + nstart, nend - nstart)) ||
                !verify_expr_1pass(source, init_sp.start, init_sp.start + init_sp.len, false)) {
              self_verified = false;
            }
          }

          /* Case A: Arrow function `[async] [<T>](params): Ret => ...` */
          bool emitted = false;
          {
            uint32_t ap = init_sp.start;
            const uint32_t alim = init_sp.start + init_sp.len;
            bool is_async_arrow = false;
            if (match_kw(source, alim, ap, "async", 5)) {
              const int64_t after_a = skip_trivia(source, alim, ap + 5U);
              if (after_a > 0 && (uint32_t)after_a < alim) {
                is_async_arrow = true;
                ap = (uint32_t)after_a;
              }
            }
            dts_span_t atparams = { 0, 0 };
            bool arrow_cand = true;
            if (ap < alim && source[ap] == '<') {
              const int64_t tp_end = skip_balanced(source, alim, ap, '<', '>');
              if (tp_end > 0) {
                atparams.start = ap;
                atparams.len = (uint32_t)tp_end - ap;
                const int64_t after_tp = skip_trivia(source, alim, (uint32_t)tp_end);
                if (after_tp > 0 && (uint32_t)after_tp < alim) ap = (uint32_t)after_tp;
                else arrow_cand = false;
              } else {
                arrow_cand = false;
              }
            }
            if (arrow_cand && ap < alim && source[ap] == '(') {
              const int64_t paren_end = skip_balanced(source, alim, ap, '(', ')');
              if (paren_end > 0) {
                const int64_t rp = skip_trivia(source, alim, (uint32_t)paren_end);
                if (rp > 0 && (uint32_t)rp < alim && source[rp] == ':') {
                  const int64_t ret_s = skip_trivia(source, alim, (uint32_t)rp + 1U);
                  const int64_t arrow_at = (ret_s > 0 && (uint32_t)ret_s < alim)
                    ? scan_arrow_ret_end(source, alim, (uint32_t)ret_s) : -1;
                  if (arrow_at > 0) {
                    const dts_span_t ret_sp = trim_span(source, (uint32_t)ret_s, (uint32_t)arrow_at);
                    char stack_fp[256];
                    dts_buf_t fparams;
                    buf_init_stack(&fparams, stack_fp, sizeof(stack_fp));
                    if (ret_sp.len > 0 && !span_contains_line_comment(source, ret_sp) &&
                        (atparams.len == 0 || collect_type_param_names(source, atparams.start, atparams.start + atparams.len, &tparams_set)) &&
                        format_params(source, ap + 1U, (uint32_t)paren_end - 1U, false, &fparams, NULL, NULL)) {
                      buf_append_cstr(&decls, "export declare ");
                      buf_append(&decls, (const char *)(source + p), kw_len);
                      buf_append_char(&decls, ' ');
                      buf_append(&decls, (const char *)(source + nstart), nend - nstart);
                      buf_append_cstr(&decls, ": ");
                      if (atparams.len > 0) buf_append(&decls, (const char *)(source + atparams.start), atparams.len);
                      buf_append_char(&decls, '(');
                      buf_append(&decls, fparams.data, fparams.len);
                      buf_append_cstr(&decls, ") => ");
                      buf_append(&decls, (const char *)(source + ret_sp.start), ret_sp.len);
                      buf_append_cstr(&decls, ";\n");
                      emitted = true;
                    }
                    buf_free(&fparams);
                  }
                } else if (!is_async_arrow && rp > 0 && (uint32_t)rp + 1U < alim && source[rp] == '=' && source[rp + 1U] == '>') {
                  /* Unannotated return on arrow returning a simple primitive literal (e.g. `() => false`). */
                  const int64_t bs = skip_trivia(source, alim, (uint32_t)rp + 2U);
                  if (bs > 0 && (uint32_t)bs < alim) {
                    const dts_span_t bsp = trim_span(source, (uint32_t)bs, alim);
                    const char *ret_inf = NULL;
                    if ((bsp.len == 4U && memcmp(source + bsp.start, "true", 4) == 0) ||
                        (bsp.len == 5U && memcmp(source + bsp.start, "false", 5) == 0)) {
                      ret_inf = "boolean";
                    } else if (bsp.len > 0 && (source[bsp.start] == '"' || source[bsp.start] == '\'')) {
                      const int64_t se = skip_string(source, bsp.start + bsp.len, bsp.start);
                      if (se == (int64_t)(bsp.start + bsp.len)) ret_inf = "string";
                    } else if (bsp.len > 0 && source[bsp.start] >= '0' && source[bsp.start] <= '9') {
                      bool all_num = true;
                      for (uint32_t ni = 0; ni < bsp.len; ni++) {
                        if (!((source[bsp.start + ni] >= '0' && source[bsp.start + ni] <= '9') || source[bsp.start + ni] == '.')) {
                          all_num = false; break;
                        }
                      }
                      if (all_num) ret_inf = "number";
                    }
                    if (ret_inf) {
                      char stack_fp[256];
                      dts_buf_t fparams;
                      buf_init_stack(&fparams, stack_fp, sizeof(stack_fp));
                      if ((atparams.len == 0 || collect_type_param_names(source, atparams.start, atparams.start + atparams.len, &tparams_set)) &&
                          format_params(source, ap + 1U, (uint32_t)paren_end - 1U, false, &fparams, NULL, NULL)) {
                        buf_append_cstr(&decls, "export declare ");
                        buf_append(&decls, (const char *)(source + p), kw_len);
                        buf_append_char(&decls, ' ');
                        buf_append(&decls, (const char *)(source + nstart), nend - nstart);
                        buf_append_cstr(&decls, ": ");
                        if (atparams.len > 0) buf_append(&decls, (const char *)(source + atparams.start), atparams.len);
                        buf_append_char(&decls, '(');
                        buf_append(&decls, fparams.data, fparams.len);
                        buf_append_cstr(&decls, ") => ");
                        buf_append_cstr(&decls, ret_inf);
                        buf_append_cstr(&decls, ";\n");
                        emitted = true;
                      }
                      buf_free(&fparams);
                    } else if (bsp.len > 0 && source[bsp.start] == '{' && source[bsp.start + bsp.len - 1U] == '}') {
                      dts_span_t inf_sp = { 0, 0 };
                      const char *inf_pr = NULL;
                      char stack_sy[256];
                      dts_buf_t synth;
                      buf_init_stack(&synth, stack_sy, sizeof(stack_sy));
                      if (infer_single_return_type(source, bsp.start, bsp.start + bsp.len, &inf_sp, &inf_pr, &synth)) {
                        char stack_fp[256];
                        dts_buf_t fparams;
                        buf_init_stack(&fparams, stack_fp, sizeof(stack_fp));
                        if ((atparams.len == 0 || collect_type_param_names(source, atparams.start, atparams.start + atparams.len, &tparams_set)) &&
                            format_params(source, ap + 1U, (uint32_t)paren_end - 1U, false, &fparams, NULL, NULL)) {
                          buf_append_cstr(&decls, "export declare ");
                          buf_append(&decls, (const char *)(source + p), kw_len);
                          buf_append_char(&decls, ' ');
                          buf_append(&decls, (const char *)(source + nstart), nend - nstart);
                          buf_append_cstr(&decls, ": ");
                          if (atparams.len > 0) buf_append(&decls, (const char *)(source + atparams.start), atparams.len);
                          buf_append_char(&decls, '(');
                          buf_append(&decls, fparams.data, fparams.len);
                          buf_append_cstr(&decls, ") => ");
                          if (inf_pr) buf_append_cstr(&decls, inf_pr);
                          else if (synth.len > 0) buf_append(&decls, synth.data, synth.len);
                          else buf_append(&decls, (const char *)(source + inf_sp.start), inf_sp.len);
                          buf_append_cstr(&decls, ";\n");
                          emitted = true;
                        }
                        buf_free(&fparams);
                      }
                      buf_free(&synth);
                    } else if (bsp.len > 0) {
                      dts_span_t as_ret = { 0, 0 };
                      char stack_cr[256];
                      dts_buf_t curried_ret;
                      buf_init_stack(&curried_ret, stack_cr, sizeof(stack_cr));
                      const bool has_as = find_top_as_type(source, bsp.start, bsp.start + bsp.len, &as_ret);
                      const bool has_curried = !has_as && emit_arrow_fn_type(source, bsp.start, bsp.start + bsp.len, &curried_ret, &tparams_set);
                      if (has_as || has_curried) {
                        char stack_fp[256];
                        dts_buf_t fparams;
                        buf_init_stack(&fparams, stack_fp, sizeof(stack_fp));
                        if ((atparams.len == 0 || collect_type_param_names(source, atparams.start, atparams.start + atparams.len, &tparams_set)) &&
                            format_params(source, ap + 1U, (uint32_t)paren_end - 1U, false, &fparams, NULL, NULL)) {
                          buf_append_cstr(&decls, "export declare ");
                          buf_append(&decls, (const char *)(source + p), kw_len);
                          buf_append_char(&decls, ' ');
                          buf_append(&decls, (const char *)(source + nstart), nend - nstart);
                          buf_append_cstr(&decls, ": ");
                          if (atparams.len > 0) buf_append(&decls, (const char *)(source + atparams.start), atparams.len);
                          buf_append_char(&decls, '(');
                          buf_append(&decls, fparams.data, fparams.len);
                          buf_append_cstr(&decls, ") => ");
                          if (has_as) buf_append(&decls, (const char *)(source + as_ret.start), as_ret.len);
                          else buf_append(&decls, curried_ret.data, curried_ret.len);
                          buf_append_cstr(&decls, ";\n");
                          emitted = true;
                        }
                        buf_free(&fparams);
                      }
                      buf_free(&curried_ret);
                    }
                  }
                }
              }
            }
          }

          /* Case B: Top-level `as Type` expression (excluding `as const`), or `as const` literal/array/object */
          if (!emitted) {
            dts_span_t as_type = { 0, 0 };
            if (find_top_as_type(source, init_sp.start, init_sp.start + init_sp.len, &as_type)) {
              buf_append_cstr(&decls, "export declare ");
              buf_append(&decls, (const char *)(source + p), kw_len);
              buf_append_char(&decls, ' ');
              buf_append(&decls, (const char *)(source + nstart), nend - nstart);
              buf_append_cstr(&decls, ": ");
              buf_append(&decls, (const char *)(source + as_type.start), as_type.len);
              buf_append_cstr(&decls, ";\n");
              emitted = true;
            } else if (is_const_kw) {
              char stack_ac[512];
              dts_buf_t ac_t;
              buf_init_stack(&ac_t, stack_ac, sizeof(stack_ac));
              if (emit_as_const_type(source, init_sp.start, init_sp.start + init_sp.len, &ac_t) ||
                  emit_fn_expr_type(source, init_sp.start, init_sp.start + init_sp.len, &ac_t, &tparams_set)) {
                buf_append_cstr(&decls, "export declare const ");
                buf_append(&decls, (const char *)(source + nstart), nend - nstart);
                buf_append_cstr(&decls, ": ");
                buf_append(&decls, ac_t.data, ac_t.len);
                buf_append_cstr(&decls, ";\n");
                emitted = true;
              }
              buf_free(&ac_t);
            }
          }

          /* Case C: Primitive literal (`true`, `false`, number, string, simple template) */
          if (!emitted) {
            const char *widen_type = NULL;
            bool is_simple_tpl = false;
            if ((init_sp.len == 4U && memcmp(source + init_sp.start, "true", 4) == 0) ||
                (init_sp.len == 5U && memcmp(source + init_sp.start, "false", 5) == 0)) {
              widen_type = "boolean";
            } else if (source[init_sp.start] == '"' || source[init_sp.start] == '\'') {
              const int64_t se = skip_string(source, init_sp.start + init_sp.len, init_sp.start);
              if (se == (int64_t)(init_sp.start + init_sp.len)) widen_type = "string";
            } else if (source[init_sp.start] == '`') {
              const int64_t te = skip_simple_template(source, init_sp.start + init_sp.len, init_sp.start);
              if (te == (int64_t)(init_sp.start + init_sp.len)) {
                bool clean = true;
                for (uint32_t k = 1U; k + 1U < init_sp.len; k++) {
                  const uint8_t ch = source[init_sp.start + k];
                  if (ch == '"' || ch == '\\' || ch == '\n' || ch == '\r') { clean = false; break; }
                }
                if (clean) { widen_type = "string"; is_simple_tpl = true; }
              }
            } else if ((source[init_sp.start] >= '0' && source[init_sp.start] <= '9') ||
                       (source[init_sp.start] == '-' && init_sp.len > 1U &&
                        source[init_sp.start + 1U] >= '0' && source[init_sp.start + 1U] <= '9')) {
              bool all_num = true;
              uint32_t ni = (source[init_sp.start] == '-') ? 1U : 0U;
              for (; ni < init_sp.len; ni++) {
                const uint8_t ch = source[init_sp.start + ni];
                if (!((ch >= '0' && ch <= '9') || ch == '.')) { all_num = false; break; }
              }
              if (all_num) widen_type = "number";
            }
            if (widen_type) {
              buf_append_cstr(&decls, "export declare ");
              buf_append(&decls, (const char *)(source + p), kw_len);
              buf_append_char(&decls, ' ');
              buf_append(&decls, (const char *)(source + nstart), nend - nstart);
              if (is_const_kw) {
                buf_append_cstr(&decls, " = ");
                if (is_simple_tpl) {
                  buf_append_char(&decls, '"');
                  buf_append(&decls, (const char *)(source + init_sp.start + 1U), init_sp.len - 2U);
                  buf_append_char(&decls, '"');
                } else {
                  buf_append(&decls, (const char *)(source + init_sp.start), init_sp.len);
                }
                buf_append_cstr(&decls, ";\n");
              } else {
                buf_append_cstr(&decls, ": ");
                buf_append_cstr(&decls, widen_type);
                buf_append_cstr(&decls, ";\n");
              }
              emitted = true;
            }
          }

          /* Case D: Object literal `{ prop: prim, method(a: T): R { ... } }` */
          if (!emitted && source[init_sp.start] == '{' && source[init_sp.start + init_sp.len - 1U] == '}') {
            char stack_obj[512];
            dts_buf_t obj_t;
            buf_init_stack(&obj_t, stack_obj, sizeof(stack_obj));
            if (emit_object_literal_type(source, init_sp.start, init_sp.start + init_sp.len, &obj_t, &tparams_set)) {
              buf_append_cstr(&decls, "export declare ");
              buf_append(&decls, (const char *)(source + p), kw_len);
              buf_append_char(&decls, ' ');
              buf_append(&decls, (const char *)(source + nstart), nend - nstart);
              buf_append_cstr(&decls, ": ");
              buf_append(&decls, obj_t.data, obj_t.len);
              buf_append_cstr(&decls, ";\n");
              emitted = true;
            }
            buf_free(&obj_t);
          }

          if (!emitted) { ok = false; break; }
          pos = (uint32_t)end;
          continue;
        }

        ok = false;
        break;
      }

      /* export [default] [async] function[*] [name]<...>(params): Ret { ... } or overload signature */
      {
        bool is_async_fn = false, is_default_fn = false, is_generator_fn = false;
        uint32_t fp = p;
        if (match_kw(source, size, p, "default", 7)) {
          const int64_t ad = skip_trivia(source, size, p + 7U);
          if (ad > 0 && (uint32_t)ad < size) {
            if (match_kw(source, size, (uint32_t)ad, "function", 8)) {
              is_default_fn = true;
            } else if (match_kw(source, size, (uint32_t)ad, "async", 5)) {
              const int64_t af = skip_trivia(source, size, (uint32_t)ad + 5U);
              is_default_fn = af > 0 && match_kw(source, size, (uint32_t)af, "function", 8) &&
                !memchr(source + ad, '\n', (uint32_t)(af - ad)) && !memchr(source + ad, '\r', (uint32_t)(af - ad));
            }
            if (is_default_fn) fp = (uint32_t)ad;
          }
        }
        if (match_kw(source, size, fp, "async", 5)) {
          const int64_t after_a = skip_trivia(source, size, fp + 5U);
          if (after_a > 0 && match_kw(source, size, (uint32_t)after_a, "function", 8)) {
            is_async_fn = true;
            fp = (uint32_t)after_a;
          }
        }
        if (match_kw(source, size, fp, "function", 8)) {
          int64_t ns = skip_trivia(source, size, fp + 8U);
          if (ns > 0 && (uint32_t)ns < size && source[ns] == '*') {
            is_generator_fn = true;
            self_verified = false; /* `yield` bodies are validated by the caller's full syntax check. */
            ns = skip_trivia(source, size, (uint32_t)ns + 1U);
          }
          if (ns < 0 || (uint32_t)ns >= size) { ok = false; break; }
          const bool is_anonymous = is_default_fn && (source[ns] == '(' || source[ns] == '<');
          if (!is_anonymous && !is_id_start(source[ns])) { ok = false; break; }
          const uint32_t nstart = (uint32_t)ns;
          const uint32_t nend = is_anonymous ? nstart : scan_ident_end(source, size, nstart);
          if (nend < size && source[nend] >= 0x80U) { ok = false; break; }
          if (!is_anonymous && !dts_is_valid_binding_ident(source, nstart, nend - nstart)) { ok = false; break; }
          const uint32_t nlen = nend - nstart;
          const char *const fn_prefix = is_default_fn ? "export default function " : "export declare function ";
          if (is_default_fn && self_verified) {
            /* The exported name is `default`; the local name is only a value binding. */
            if (seen_exports.cap == 0) set_init(&seen_exports, source, 32U);
            if (seen_exports.oom || !set_insert_unique(&seen_exports, p, 7U) ||
                (nlen > 0 && !set_insert_unique(&seen_values, nstart, nlen))) {
              self_verified = false;
            }
          }
          const bool matches_prev_overload = (last_overload.len == nlen && nlen > 0 &&
            memcmp(source + last_overload.start, source + nstart, nlen) == 0);
          if (last_local_overload.len > 0) { self_verified = false; last_local_overload.len = 0; }
          if (last_overload.len > 0 && !matches_prev_overload) self_verified = false;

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

          const int64_t rp = skip_trivia(source, size, (uint32_t)paren_end);
          if (rp < 0 || (uint32_t)rp >= size) { ok = false; break; }

          /* Default-export overloads are not tracked (anonymous functions have no name to match). */
          if (matches_prev_overload && is_default_fn) { ok = false; break; }

          /* If this is the implementation body following overload signatures of the same name, skip it! */
          if (matches_prev_overload) {
            if (source[rp] == '{') {
              const int64_t body_end = skip_balanced_code(source, size, (uint32_t)rp, '{', '}', 0);
              if (body_end < 0) { ok = false; break; }
              if (self_verified) {
                if (!set_insert_unique(&seen_values, nstart, nlen) ||
                    !dv_verify_params(source, (uint32_t)cur, (uint32_t)paren_end) ||
                    !verify_block_1pass(source, (uint32_t)rp, (uint32_t)body_end, is_async_fn)) {
                  self_verified = false;
                }
              }
              last_overload.len = 0;
              pos = (uint32_t)body_end;
              continue;
            }
            if (source[rp] == ':') {
              const int64_t rs2 = skip_trivia(source, size, (uint32_t)rp + 1U);
              if (rs2 > 0 && (uint32_t)rs2 < size) {
                /* Scan only up to the end of this statement (ASI/semicolon) before searching for `{`
                 * to avoid O(K^2) rescanning across long overload signature chains (e.g. Vue `h.ts`). */
                const int64_t asi_end = scan_stmt_end_asi(source, size, (uint32_t)rs2, false, false, true, NULL, NULL);
                const uint32_t lim_b = (asi_end > 0 && (uint32_t)asi_end <= size) ? (uint32_t)asi_end : size;
                const int64_t brace_at = find_fn_body_brace(source, lim_b, (uint32_t)rs2);
                if (brace_at > 0 && (uint32_t)brace_at < lim_b && source[brace_at] == '{') {
                  const int64_t body_end = skip_balanced_code(source, size, (uint32_t)brace_at, '{', '}', 0);
                  if (body_end < 0) { ok = false; break; }
                  if (self_verified) {
                    const dts_span_t rt2 = trim_span(source, (uint32_t)rs2, (uint32_t)brace_at);
                    if (!set_insert_unique_ex(&seen_values, nstart, nlen, true) ||
                        (seen_exports.count > 0 && set_contains_bytes(&seen_exports, source + nstart, nlen)) ||
                        !dv_verify_params(source, (uint32_t)cur, (uint32_t)paren_end) ||
                        !verify_type_1pass(source, rt2.start, rt2.start + rt2.len) ||
                        !verify_block_1pass(source, (uint32_t)brace_at, (uint32_t)body_end, is_async_fn)) {
                      self_verified = false;
                    }
                  }
                  last_overload.len = 0;
                  pos = (uint32_t)body_end;
                  continue;
                }
              }
            }
          }

          char stack_fp[256];
          dts_buf_t fparams;
          buf_init_stack(&fparams, stack_fp, sizeof(stack_fp));
          if (!format_params(source, (uint32_t)cur + 1U, (uint32_t)paren_end - 1U, false, &fparams, NULL, &self_verified)) {
            buf_free(&fparams);
            ok = false;
            break;
          }

          if (source[rp] == '{' && !is_async_fn && !is_generator_fn) {
            const int64_t body_end = skip_balanced_code(source, size, (uint32_t)rp, '{', '}', 0);
            dts_span_t inf_span = { 0, 0 };
            const char *inf_prim = NULL;
            if (body_end < 0 || !infer_single_return_type(source, (uint32_t)rp, (uint32_t)body_end, &inf_span, &inf_prim, NULL)) {
              buf_free(&fparams);
              ok = false;
              break;
            }
            if (self_verified) {
              if ((!is_default_fn && !set_insert_unique(&seen_values, nstart, nlen)) ||
                  !verify_block_1pass(source, (uint32_t)rp, (uint32_t)body_end, is_async_fn)) {
                self_verified = false;
              }
            }
            last_overload.len = 0;
            buf_append_cstr(&decls, fn_prefix);
            buf_append(&decls, (const char *)(source + nstart), nlen);
            if (tparams.len > 0) buf_append(&decls, (const char *)(source + tparams.start), tparams.len);
            buf_append_char(&decls, '(');
            buf_append(&decls, fparams.data, fparams.len);
            buf_append_cstr(&decls, "): ");
            if (inf_prim) buf_append_cstr(&decls, inf_prim);
            else buf_append(&decls, (const char *)(source + inf_span.start), inf_span.len);
            buf_append_cstr(&decls, ";\n");
            buf_free(&fparams);
            pos = (uint32_t)body_end;
            continue;
          }

          if (source[rp] != ':') {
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

          /* Determine whether this is an overload signature (`;` or ASI newline) or implementation (`{ ... }`). */
          bool has_semi = false, used_asi = false;
          int64_t brace_at = -1;
          int64_t asi_end = -1;
          /* Fast check: look for `{` on the same line as `ret_start` before scanning across newlines. */
          const uint8_t *nl_ptr = (const uint8_t *)memchr(source + ret_start, '\n', size - (uint32_t)ret_start);
          uint32_t line_lim = nl_ptr ? (uint32_t)(nl_ptr - source) : size;
          if (line_lim > (uint32_t)ret_start && source[line_lim - 1U] == '\r') line_lim--;
          if (memchr(source + ret_start, '{', line_lim - (uint32_t)ret_start)) {
            brace_at = find_fn_body_brace(source, line_lim, (uint32_t)ret_start);
          }
          if (brace_at < 0 || (uint32_t)brace_at >= line_lim || source[brace_at] != '{') {
            asi_end = scan_stmt_end_asi(source, size, (uint32_t)ret_start, false, false, true, &has_semi, &used_asi);
            const uint32_t search_lim = (asi_end > 0 && (uint32_t)asi_end <= size) ? (uint32_t)asi_end : size;
            brace_at = find_fn_body_brace(source, search_lim, (uint32_t)ret_start);
          }
          bool is_overload_sig = false;
          uint32_t ret_end_pos = 0;
          uint32_t next_pos_fn = 0;

          if (brace_at > 0 && (uint32_t)brace_at < size && source[brace_at] == '{' &&
              (asi_end < 0 || brace_at <= asi_end)) {
            if (self_verified) {
              const dts_span_t rt = trim_span(source, (uint32_t)ret_start, (uint32_t)brace_at);
              if ((!is_default_fn &&
                   (!set_insert_unique_ex(&seen_values, nstart, nlen, true) ||
                    (seen_exports.count > 0 && set_contains_bytes(&seen_exports, source + nstart, nlen)))) ||
                  !verify_type_1pass(source, rt.start, rt.start + rt.len)) {
                self_verified = false;
              }
            }
            const int64_t body_end = scan_and_verify_block(source, size, (uint32_t)brace_at, is_async_fn, true, &self_verified);
            if (body_end < 0) {
              buf_free(&fparams);
              ok = false;
              break;
            }
            ret_end_pos = (uint32_t)brace_at;
            next_pos_fn = (uint32_t)body_end;
            last_overload.len = 0;
          } else if (asi_end > 0) {
            is_overload_sig = true;
            ret_end_pos = has_semi ? (uint32_t)asi_end - 1U : (uint32_t)asi_end;
            next_pos_fn = (uint32_t)asi_end;
            if (used_asi && !is_safe_toplevel_asi_next(source, size, (uint32_t)asi_end)) self_verified = false;
            if (self_verified) {
              const dts_span_t rt = trim_span(source, (uint32_t)ret_start, ret_end_pos);
              if (!verify_type_1pass(source, rt.start, rt.start + rt.len)) self_verified = false;
            }
            last_overload.start = nstart;
            last_overload.len = nlen;
          } else {
            buf_free(&fparams);
            ok = false;
            break;
          }

          const dts_span_t ret_type = trim_span(source, (uint32_t)ret_start, ret_end_pos);
          if (ret_type.len == 0 || span_contains_line_comment(source, ret_type) ||
              !validate_type_expr_annotated(source, ret_type.start, ret_type.start + ret_type.len)) {
            buf_free(&fparams);
            ok = false;
            break;
          }
          /* Generator overloads are errors (TS1222); default overloads are not tracked. */
          if (is_overload_sig && (is_default_fn || is_generator_fn)) {
            buf_free(&fparams);
            ok = false;
            break;
          }
          buf_append_cstr(&decls, fn_prefix);
          buf_append(&decls, (const char *)(source + nstart), nlen);
          if (tparams.len > 0) buf_append(&decls, (const char *)(source + tparams.start), tparams.len);
          buf_append_char(&decls, '(');
          buf_append(&decls, fparams.data, fparams.len);
          buf_append_cstr(&decls, "): ");
          buf_append(&decls, (const char *)(source + ret_type.start), ret_type.len);
          buf_append_cstr(&decls, ";\n");
          buf_free(&fparams);
          pos = next_pos_fn;
          continue;
        }
      }

      /* export default <ident>; (the declaration or import that it names is kept like any other reference) */
      if (match_kw(source, size, p, "default", 7)) {
        dv_t ed = dv_init(source, p + 7U, size, false, false, false);
        if (dv_next(&ed) && ed.tok.kind == DV_TOK_ID && dts_is_valid_binding_ident(source, ed.tok.start, ed.tok.end - ed.tok.start)) {
          const dv_tok_t name = ed.tok;
          const dv_mark_t at_name = dv_save(&ed);
          if (dv_next(&ed)) {
            const uint32_t after_name = ed.tok.start;
            const bool ends = dv_is_punc(&ed, ';') || ed.tok.kind == DV_TOK_EOF || ed.tok.had_nl;
            dv_restore(&ed, at_name);
            /* On a line end the expression may still go on (`export default a\n(b)`). */
            if (ends && dv_parse_expr(&ed, 0, false, true) && ed.tok.start == after_name) {
              CLEAR_PENDING_OVERLOADS();
              if (seen_exports.cap == 0) set_init(&seen_exports, source, 32U);
              if (seen_exports.oom || !set_insert_unique(&seen_exports, p, 7U)) self_verified = false;
              buf_append_cstr(&decls, "export default ");
              buf_append(&decls, (const char *)(source + name.start), name.end - name.start);
              buf_append_cstr(&decls, ";\n");
              has_scope_marker = true;
              pos = name.end;
              continue;
            }
          }
        }
      }

      /* export [default] [abstract] class [Name]<...> [extends ...] [implements ...] { ... } */
      {
        bool is_abs = false, is_default_cls = false;
        uint32_t cp = p;
        if (match_kw(source, size, cp, "default", 7)) {
          const int64_t after_def = skip_trivia(source, size, cp + 7U);
          if (after_def > 0) {
            is_default_cls = true;
            cp = (uint32_t)after_def;
          }
        }
        if (match_kw(source, size, cp, "abstract", 8)) {
          const int64_t after_abs = skip_trivia(source, size, cp + 8U);
          if (after_abs > 0 && match_kw(source, size, (uint32_t)after_abs, "class", 5)) {
            is_abs = true;
            cp = (uint32_t)after_abs;
          }
        }
        if (match_kw(source, size, cp, "class", 5)) {
          CLEAR_PENDING_OVERLOADS();
          if (is_default_cls) {
            if (seen_exports.cap == 0) set_init(&seen_exports, source, 32U);
            if (seen_exports.oom || !set_insert_unique(&seen_exports, p, 7U)) self_verified = false;
          } else if (self_verified && seen_exports.count > 0) {
            const int64_t cns = skip_trivia(source, size, cp + 5U);
            if (cns > 0 && (uint32_t)cns < size && is_id_start(source[cns])) {
              const uint32_t cne = scan_ident_end(source, size, (uint32_t)cns);
              if (set_contains_bytes(&seen_exports, source + cns, cne - (uint32_t)cns)) {
                self_verified = false;
              }
            }
          }
          uint32_t next_pos = 0;
          if (!emit_class_decl(source, size, cp, !is_default_cls, is_abs, &decls, &tparams_set, &seen_values, &next_pos, &self_verified, is_default_cls, &private_refs)) {
            ok = false;
            break;
          }
          pos = next_pos;
          continue;
        }
      }

      /* Unsupported export form (`export default <expression>`, export namespace, etc.) -> fallback */
      ok = false;
      break;
    }

    if (last_overload.len > 0) {
      self_verified = false;
      last_overload.len = 0;
    }

    /* 3. Non-exported top-level declarations: record local types/declares/enums/classes for transitive retention,
     *    or skip unreferenced value declarations and `if (...) { ... }` blocks. */

    /* 3a. Non-exported `declare const|let|var|class|module ...` */
    if (match_kw(source, size, pos, "declare", 7)) {
      const int64_t dp64 = skip_trivia(source, size, pos + 7U);
      if (dp64 < 0 || (uint32_t)dp64 >= size) { ok = false; break; }
      const uint32_t dp = (uint32_t)dp64;
      const bool is_global = match_kw(source, size, dp, "global", 6);
      if (is_global || match_kw(source, size, dp, "module", 6)) {
        /* Augmentations `declare module '...' { ... }` and `declare global { ... }` are always emitted into .d.ts. */
        const int64_t ms = skip_trivia(source, size, dp + 6U);
        if (ms < 0 || (uint32_t)ms >= size || (!is_global && source[ms] != '"' && source[ms] != '\'')) { ok = false; break; }
        const int64_t mend = is_global ? ms : skip_string(source, size, (uint32_t)ms);
        if (mend < 0) { ok = false; break; }
        const int64_t brace_at = skip_trivia(source, size, (uint32_t)mend);
        if (brace_at < 0 || (uint32_t)brace_at >= size || source[brace_at] != '{') { ok = false; break; }
        const int64_t body_end = skip_balanced(source, size, (uint32_t)brace_at, '{', '}');
        if (body_end < 0) { ok = false; break; }
        if (self_verified && !verify_ambient_module_body(source, (uint32_t)brace_at, (uint32_t)body_end)) {
          self_verified = false;
        }
        const dts_span_t stmt = trim_span(source, pos, (uint32_t)body_end);
        buf_append(&decls, (const char *)(source + stmt.start), stmt.len);
        buf_append_char(&decls, '\n');
        pos = (uint32_t)body_end;
        continue;
      }
      if (match_kw(source, size, dp, "type", 4)) {
        /* Non-exported `declare type Name<...> = ...` -> local type declaration (strip `declare `). */
        const int64_t ns = skip_trivia(source, size, dp + 4U);
        if (ns < 0 || (uint32_t)ns >= size || !is_id_start(source[ns])) { ok = false; break; }
        const uint32_t nstart = (uint32_t)ns;
        const uint32_t nend = scan_ident_end(source, size, nstart);
        bool has_semi = false;
        const int64_t end = scan_stmt_end_asi(source, size, dp, false, true, true, &has_semi, NULL);
        if (end < 0) { ok = false; break; }
        const dts_span_t stmt = trim_span(source, dp, (uint32_t)end);
        const uint32_t off = (uint32_t)local_buf.len;
        buf_append(&local_buf, (const char *)(source + stmt.start), stmt.len);
        if (!has_semi) buf_append_char(&local_buf, ';');
        buf_append_char(&local_buf, '\n');
        if (local_buf.oom || !add_local_decl(&local_decls, &local_decl_count, &local_decl_cap, nstart, nend - nstart, off, (uint32_t)local_buf.len - off)) {
          ok = false; break;
        }
        self_verified = false;
        pos = (uint32_t)end;
        continue;
      }
      {
        uint32_t cp = dp;
        if (match_kw(source, size, cp, "abstract", 8)) {
          const int64_t ac = skip_trivia(source, size, cp + 8U);
          if (ac > 0 && match_kw(source, size, (uint32_t)ac, "class", 5)) {
            cp = (uint32_t)ac;
            self_verified = false;
          }
        }
        if (match_kw(source, size, cp, "class", 5)) {
          const int64_t ns = skip_trivia(source, size, cp + 5U);
        if (ns < 0 || (uint32_t)ns >= size || !is_id_start(source[ns])) { ok = false; break; }
        const uint32_t nstart = (uint32_t)ns;
        const uint32_t nend = scan_ident_end(source, size, nstart);
        if (nend < size && source[nend] >= 0x80U) { ok = false; break; }
        const int64_t brace_at = scan_type_end(source, size, nend, '{', 0);
        if (brace_at < 0 || (uint32_t)brace_at >= size || source[brace_at] != '{') { ok = false; break; }
        const int64_t body_end = skip_balanced(source, size, (uint32_t)brace_at, '{', '}');
        if (body_end < 0) { ok = false; break; }
        if (self_verified &&
            (!dts_is_valid_binding_ident(source, nstart, nend - nstart) ||
             !verify_heritage_header_1pass(source, nend, (uint32_t)brace_at, true) ||
             !verify_ambient_class_body(source, (uint32_t)brace_at, (uint32_t)body_end, false))) {
          self_verified = false;
        }
        const dts_span_t stmt = trim_span(source, pos, (uint32_t)body_end);
        const uint32_t off = (uint32_t)local_buf.len;
        buf_append(&local_buf, (const char *)(source + stmt.start), stmt.len);
        buf_append_char(&local_buf, '\n');
        if (local_buf.oom || !add_local_decl(&local_decls, &local_decl_count, &local_decl_cap, nstart, nend - nstart, off, (uint32_t)local_buf.len - off)) {
          ok = false; break;
        }
          pos = (uint32_t)body_end;
          continue;
        }
      }
      if (match_kw(source, size, dp, "const", 5) ||
          match_kw(source, size, dp, "let", 3) ||
          match_kw(source, size, dp, "var", 3)) {
        const uint32_t kw_len = (source[dp] == 'c') ? 5U : 3U;
        const int64_t ns = skip_trivia(source, size, dp + kw_len);
        if (ns < 0 || (uint32_t)ns >= size || !is_id_start(source[ns])) { ok = false; break; }
        const uint32_t nstart = (uint32_t)ns;
        const uint32_t nend = scan_ident_end(source, size, nstart);
        if (nend < size && source[nend] >= 0x80U) { ok = false; break; }
        bool has_semi = false, used_asi = false;
        const int64_t end = scan_stmt_end_asi(source, size, pos, false, true, true, &has_semi, &used_asi);
        if (end < 0) { ok = false; break; }
        if (used_asi && !is_safe_toplevel_asi_next(source, size, (uint32_t)end)) self_verified = false;
        if (self_verified) {
          const uint32_t lim_d = has_semi ? (uint32_t)end - 1U : (uint32_t)end;
          const int64_t col = skip_trivia(source, lim_d, nend);
          if (col < 0 || (uint32_t)col >= lim_d || source[col] != ':' ||
              !verify_type_1pass(source, (uint32_t)col + 1U, lim_d)) {
            self_verified = false;
          }
        }
        const dts_span_t stmt = trim_span(source, pos, (uint32_t)end);
        const uint32_t off = (uint32_t)local_buf.len;
        buf_append(&local_buf, (const char *)(source + stmt.start), stmt.len);
        if (!has_semi) buf_append_char(&local_buf, ';');
        buf_append_char(&local_buf, '\n');
        if (local_buf.oom || !add_local_decl(&local_decls, &local_decl_count, &local_decl_cap, nstart, nend - nstart, off, (uint32_t)local_buf.len - off)) {
          ok = false; break;
        }
        pos = (uint32_t)end;
        continue;
      }
      ok = false;
      break;
    }

    /* 3b. Non-exported `type Name<...> = ...` */
    if (match_kw(source, size, pos, "type", 4)) {
      const int64_t ns = skip_trivia(source, size, pos + 4U);
      if (ns < 0 || (uint32_t)ns >= size || !is_id_start(source[ns])) { ok = false; break; }
      const uint32_t nstart = (uint32_t)ns;
      const uint32_t nend = scan_ident_end(source, size, nstart);
      if (nend < size && source[nend] >= 0x80U) { ok = false; break; }
      /* `type` alone on its line is an expression. */
      if (!dts_is_valid_binding_ident(source, nstart, nend - nstart) || memchr(source + pos, '\n', nstart - pos)) { ok = false; break; }
      bool has_semi = false, used_asi = false;
      const int64_t end = scan_stmt_end_asi(source, size, pos, false, false, true, &has_semi, &used_asi);
      if (end < 0) { ok = false; break; }
      const uint32_t body_end_u = has_semi ? (uint32_t)end - 1U : (uint32_t)end;
      const int64_t after_n = skip_trivia(source, body_end_u, nend);
      int64_t after_tp = after_n;
      if (after_n > 0 && (uint32_t)after_n < body_end_u && source[after_n] == '<') {
        const int64_t tp_end = skip_balanced(source, body_end_u, (uint32_t)after_n, '<', '>');
        if (tp_end < 0 || !collect_type_param_names(source, (uint32_t)after_n, (uint32_t)tp_end, &tparams_set)) {
          ok = false; break;
        }
        after_tp = skip_trivia(source, body_end_u, (uint32_t)tp_end);
      }
      if (after_tp < 0 || (uint32_t)after_tp >= body_end_u || source[after_tp] != '=' ||
          ((uint32_t)after_tp + 1U < body_end_u && source[after_tp + 1] == '>')) { ok = false; break; }
      if (!validate_type_expr_annotated(source, nend, body_end_u)) { ok = false; break; }
      if (used_asi && !is_safe_toplevel_asi_next(source, size, (uint32_t)end)) self_verified = false;
      if (self_verified) {
        const int64_t eq = scan_type_end(source, body_end_u, nend, '=', ';');
        if (eq < 0 || (uint32_t)eq >= body_end_u || source[eq] != '=' ||
            !verify_type_1pass(source, (uint32_t)eq + 1U, body_end_u)) {
          self_verified = false;
        }
      }
      const dts_span_t stmt = trim_span(source, pos, (uint32_t)end);
      const uint32_t off = (uint32_t)local_buf.len;
      buf_append(&local_buf, (const char *)(source + stmt.start), stmt.len);
      if (!has_semi) buf_append_char(&local_buf, ';');
      buf_append_char(&local_buf, '\n');
      if (local_buf.oom || !add_local_decl(&local_decls, &local_decl_count, &local_decl_cap, nstart, nend - nstart, off, (uint32_t)local_buf.len - off)) {
        ok = false; break;
      }
      pos = (uint32_t)end;
      continue;
    }

    /* 3c. Non-exported `interface Name<...> { ... }` */
    if (match_kw(source, size, pos, "interface", 9)) {
      const int64_t ns = skip_trivia(source, size, pos + 9U);
      if (ns < 0 || (uint32_t)ns >= size || !is_id_start(source[ns])) { ok = false; break; }
      const uint32_t nstart = (uint32_t)ns;
      const uint32_t nend = scan_ident_end(source, size, nstart);
      if (nend < size && source[nend] >= 0x80U) { ok = false; break; }
      if (!dts_is_valid_binding_ident(source, nstart, nend - nstart) || memchr(source + pos, '\n', nstart - pos)) { ok = false; break; }
      const int64_t after_n = skip_trivia(source, size, nend);
      if (after_n > 0 && (uint32_t)after_n < size && source[after_n] == '<') {
        const int64_t tp_end = skip_balanced(source, size, (uint32_t)after_n, '<', '>');
        if (tp_end < 0 || !collect_type_param_names(source, (uint32_t)after_n, (uint32_t)tp_end, &local_tparams_set)) {
          ok = false; break;
        }
      }
      const int64_t brace_at = scan_type_end(source, size, nend, '{', 0);
      if (brace_at < 0 || (uint32_t)brace_at >= size || source[brace_at] != '{') { ok = false; break; }
      const int64_t body_end = skip_balanced(source, size, (uint32_t)brace_at, '{', '}');
      if (body_end < 0) { ok = false; break; }
      if (!validate_type_body_annotated(source, (uint32_t)brace_at + 1U, (uint32_t)body_end - 1U, 0)) {
        ok = false; break;
      }
      if (self_verified && (!verify_heritage_header_1pass(source, nend, (uint32_t)brace_at, false) ||
                            !dv_verify_type(source, (uint32_t)brace_at, (uint32_t)body_end))) {
        self_verified = false;
      }
      const dts_span_t stmt = trim_span(source, pos, (uint32_t)body_end);
      const uint32_t off = (uint32_t)local_buf.len;
      buf_append(&local_buf, (const char *)(source + stmt.start), stmt.len);
      buf_append_char(&local_buf, '\n');
      if (local_buf.oom || !add_local_decl(&local_decls, &local_decl_count, &local_decl_cap, nstart, nend - nstart, off, (uint32_t)local_buf.len - off)) {
        ok = false; break;
      }
      pos = (uint32_t)body_end;
      continue;
    }

    /* 3d. Non-exported `[const] enum Name { ... }` */
    {
      bool is_const_enum = false;
      uint32_t ep = pos;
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
        if ((nend < size && source[nend] >= 0x80U) || !dts_is_valid_binding_ident(source, nstart, nend - nstart)) { ok = false; break; }
        const int64_t brace_at = skip_trivia(source, size, nend);
        if (brace_at < 0 || (uint32_t)brace_at >= size || source[brace_at] != '{') { ok = false; break; }
        const int64_t body_end = skip_balanced(source, size, (uint32_t)brace_at, '{', '}');
        if (body_end < 0) { ok = false; break; }
        if (self_verified) {
          if (!set_insert_unique(&seen_values, nstart, nend - nstart) ||
              !dv_verify_enum_body(source, (uint32_t)brace_at, (uint32_t)body_end)) {
            self_verified = false;
          }
        }
        char stack_eb[512];
        dts_buf_t ebody;
        buf_init_stack(&ebody, stack_eb, sizeof(stack_eb));
        if (emit_enum_body(source, nstart, nend - nstart, (uint32_t)brace_at + 1U, (uint32_t)body_end - 1U, &ebody)) {
          const uint32_t off = (uint32_t)local_buf.len;
          buf_append_cstr(&local_buf, is_const_enum ? "declare const enum " : "declare enum ");
          buf_append(&local_buf, (const char *)(source + nstart), nend - nstart);
          buf_append_char(&local_buf, ' ');
          buf_append(&local_buf, ebody.data, ebody.len);
          buf_append_char(&local_buf, '\n');
          buf_free(&ebody);
          if (local_buf.oom || !add_local_decl(&local_decls, &local_decl_count, &local_decl_cap, nstart, nend - nstart, off, (uint32_t)local_buf.len - off)) {
            ok = false; break;
          }
        } else {
          buf_free(&ebody);
          /* Non-literal local enum: skip if unreferenced, fallback if referenced */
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
        }
        pos = (uint32_t)body_end;
        continue;
      }
    }

    /* 3e. Non-exported `[abstract] class Name ... { ... }` */
    {
      bool is_abs = false;
      uint32_t cp = pos;
      if (match_kw(source, size, cp, "abstract", 8)) {
        const int64_t after_abs = skip_trivia(source, size, cp + 8U);
        if (after_abs > 0 && match_kw(source, size, (uint32_t)after_abs, "class", 5)) {
          is_abs = true;
          cp = (uint32_t)after_abs;
        }
      }
      if (match_kw(source, size, cp, "class", 5)) {
        const int64_t ns = skip_trivia(source, size, cp + 5U);
        if (ns < 0 || (uint32_t)ns >= size || !is_id_start(source[ns])) { ok = false; break; }
        const uint32_t nstart = (uint32_t)ns;
        const uint32_t nend = scan_ident_end(source, size, nstart);
        if (nend < size && source[nend] >= 0x80U) { ok = false; break; }
        const uint32_t off = (uint32_t)local_buf.len;
        uint32_t next_pos = 0;
        if (emit_class_decl(source, size, cp, false, is_abs, &local_buf, &local_tparams_set, &seen_values, &next_pos, &self_verified, false, &private_refs)) {
          if (local_buf.oom || !add_local_decl(&local_decls, &local_decl_count, &local_decl_cap, nstart, nend - nstart, off, (uint32_t)local_buf.len - off)) {
            ok = false; break;
          }
          pos = next_pos;
          continue;
        }
        /* Restore local_buf on partial write and skip as unreferenced local class. */
        local_buf.len = off;
        local_buf.data[off] = '\0';
        const int64_t brace_at = scan_type_end(source, size, nend, '{', 0);
        if (brace_at < 0 || (uint32_t)brace_at >= size || source[brace_at] != '{') { ok = false; break; }
        const int64_t body_end = skip_balanced_code(source, size, (uint32_t)brace_at, '{', '}', 0);
        if (body_end < 0) { ok = false; break; }
        if (self_verified) {
          /* Note: emit_class_decl already checked/inserted the class name into `seen_values`. */
          if (!dts_is_valid_binding_ident(source, nstart, nend - nstart) ||
              !verify_heritage_header_1pass(source, nend, (uint32_t)brace_at, true) ||
              !verify_local_class_body_1pass(source, (uint32_t)brace_at, (uint32_t)body_end)) {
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

    /* 3f. Top-level control statements, blocks and expression statements declare nothing and are skipped.
     * The grammar in dts-verify.h checks one and finds its end in a single pass. Labels, `await` and other
     * statements it does not decide on go to the scan below. */
    {
      const uint8_t c0 = source[pos];
      const bool is_ctl = c0 == '{' || match_kw(source, size, pos, "if", 2) || match_kw(source, size, pos, "for", 3) ||
        match_kw(source, size, pos, "while", 5) || match_kw(source, size, pos, "do", 2) ||
        match_kw(source, size, pos, "switch", 6) || match_kw(source, size, pos, "try", 3) ||
        match_kw(source, size, pos, "throw", 5) || match_kw(source, size, pos, "debugger", 8);
      const bool is_decl_word = !is_ctl && (match_kw(source, size, pos, "const", 5) || match_kw(source, size, pos, "let", 3) ||
        match_kw(source, size, pos, "var", 3) || match_kw(source, size, pos, "function", 8) ||
        match_kw(source, size, pos, "async", 5) || match_kw(source, size, pos, "class", 5) ||
        match_kw(source, size, pos, "namespace", 9) || match_kw(source, size, pos, "module", 6) ||
        match_kw(source, size, pos, "global", 6) || match_kw(source, size, pos, "declare", 7) ||
        match_kw(source, size, pos, "abstract", 8) || match_kw(source, size, pos, "type", 4) ||
        match_kw(source, size, pos, "interface", 9) || match_kw(source, size, pos, "using", 5) ||
        match_kw(source, size, pos, "await", 5));
      if (!is_decl_word) {
        dv_t st = dv_init(source, pos, size, false, false, false);
        if (dv_next(&st) && dv_parse_stmt(&st, 0) && st.tok.start > pos) {
          const uint32_t next = st.tok.start;
          /* A `var` is hoisted to the module, where it may clash with another declaration, and a trailing
           * `///` directive belongs to the output. */
          bool has_var = false;
          for (const uint8_t *v = source + pos; is_ctl && !has_var; v++) {
            v = (const uint8_t *)memchr(v, 'v', (size_t)(source + next - v));
            if (!v) break;
            has_var = match_kw(source, next, (uint32_t)(v - source), "var", 3);
          }
          if (has_var) self_verified = false;
          bool has_directive = false;
          for (uint32_t k = next; k > pos + 3U && !has_directive; k--) {
            has_directive = source[k - 1U] == '/' && source[k - 2U] == '/' && source[k - 3U] == '/';
          }
          if (has_directive) { ok = false; break; }
          pos = next;
          expr_stmt_count++;
          continue;
        }
      }
      if (is_ctl) {
        /* Not decided above: find the end by brackets and leave the syntax to the caller's full check. */
        self_verified = false;
        uint32_t q = pos;
        for (;;) {
          int64_t e = -1;
          if (source[q] == '{') {
            e = skip_balanced_code(source, size, q, '{', '}', 0);
          } else if (match_kw(source, size, q, "if", 2) || match_kw(source, size, q, "for", 3) ||
                     match_kw(source, size, q, "while", 5) || match_kw(source, size, q, "switch", 6)) {
            const bool is_for = source[q] == 'f';
            int64_t h = skip_trivia(source, size, scan_ident_end(source, size, q));
            if (is_for && h > 0 && match_kw(source, size, (uint32_t)h, "await", 5)) h = skip_trivia(source, size, (uint32_t)h + 5U);
            if (h < 0 || (uint32_t)h >= size || source[h] != '(') { ok = false; break; }
            h = skip_balanced_code(source, size, (uint32_t)h, '(', ')', 0);
            if (h > 0) h = skip_trivia(source, size, (uint32_t)h);
            if (h < 0 || (uint32_t)h >= size) { ok = false; break; }
            q = (uint32_t)h; /* the body, or the `{` of a switch */
            continue;
          } else if (match_kw(source, size, q, "try", 3)) {
            uint32_t w = q + 3U;
            for (;;) {
              int64_t h = skip_trivia(source, size, w);
              if (h > 0 && (uint32_t)h < size && source[h] == '(') {
                h = skip_balanced_code(source, size, (uint32_t)h, '(', ')', 0);
                if (h > 0) h = skip_trivia(source, size, (uint32_t)h);
              }
              if (h < 0 || (uint32_t)h >= size || source[h] != '{') { e = -1; break; }
              e = skip_balanced_code(source, size, (uint32_t)h, '{', '}', 0);
              if (e < 0) break;
              h = skip_trivia(source, size, (uint32_t)e);
              if (h > 0 && match_kw(source, size, (uint32_t)h, "catch", 5)) w = (uint32_t)h + 5U;
              else if (h > 0 && match_kw(source, size, (uint32_t)h, "finally", 7)) w = (uint32_t)h + 7U;
              else break;
            }
          } else if (!match_kw(source, size, q, "do", 2)) {
            e = source[q] == ';' ? (int64_t)q + 1 : scan_stmt_end_asi(source, size, q, false, false, false, NULL, NULL);
          }
          if (e <= (int64_t)q) { ok = false; break; }
          /* An `else` belongs to an `if` above whose body has just ended. */
          const int64_t el = skip_trivia(source, size, (uint32_t)e);
          if (el > 0 && match_kw(source, size, (uint32_t)el, "else", 4)) {
            const int64_t eb = skip_trivia(source, size, (uint32_t)el + 4U);
            if (eb < 0 || (uint32_t)eb >= size) { ok = false; break; }
            q = (uint32_t)eb;
            continue;
          }
          q = (uint32_t)e;
          break;
        }
        if (!ok) break;
        pos = q;
        expr_stmt_count++;
        continue;
      }
    }

    /* 3g. Non-exported const/let/var: skip if unreferenced. */
    if (match_kw(source, size, pos, "const", 5) ||
        match_kw(source, size, pos, "let", 3) ||
        match_kw(source, size, pos, "var", 3)) {
      const uint32_t kw_len = (source[pos] == 'c') ? 5U : 3U;
      const int64_t ns = skip_trivia(source, size, pos + kw_len);
      if (ns < 0 || (uint32_t)ns >= size) { ok = false; break; }
      if (source[ns] == '{' || source[ns] == '[') {
        /* Non-exported destructuring `const { a, b } = expr;` -> skip if none of the bound names are referenced. */
        const uint8_t open_d = source[ns], close_d = (open_d == '{') ? '}' : ']';
        const int64_t pat_end = skip_balanced_code(source, size, (uint32_t)ns, open_d, close_d, 0);
        if (pat_end < 0) { ok = false; break; }
        const int64_t dend = scan_stmt_end_asi(source, size, (uint32_t)pat_end, false, true, false, NULL, NULL);
        if (dend < 0) { ok = false; break; }
        /* Without renames and defaults every identifier of the pattern is a binding, and the check is complete here. */
        const size_t pat_len = (size_t)pat_end - (size_t)ns;
        /* The eraser takes the `!` of `{ a! }` for an assertion, so V8 would not see it. */
        if (memchr(source + ns, '!', pat_len) &&
            !dv_verify_binding_pattern(source, (uint32_t)ns, (uint32_t)pat_end)) { ok = false; break; }
        bool plain = self_verified && !memchr(source + ns, ':', pat_len) && !memchr(source + ns, '=', pat_len) &&
          !memchr(source + ns, '/', pat_len);
        if (plain) {
          dv_t dt = dv_init(source, pos, (uint32_t)dend, false, false, false);
          plain = dv_next(&dt) && dv_parse_stmt(&dt, 0) && dt.tok.kind == DV_TOK_EOF &&
            is_safe_toplevel_asi_next(source, size, (uint32_t)dend);
        }
        /* Conservatively record every identifier in the destructuring pattern into `local_names`. */
        uint32_t dp = (uint32_t)ns + 1U;
        const uint32_t dlim = (uint32_t)pat_end - 1U;
        while (dp < dlim) {
          if (is_id_start(source[dp])) {
            const uint32_t de = scan_ident_end(source, dlim, dp);
            if (plain && !set_insert_unique(&seen_values, dp, de - dp)) plain = false;
            if (local_count == local_cap) {
              const uint32_t nc = local_cap == 0 ? 32U : local_cap * 2U;
              dts_span_t *nl = (dts_span_t *)realloc(local_names, nc * sizeof(dts_span_t));
              if (!nl) { ok = false; break; }
              local_names = nl;
              local_cap = nc;
            }
            local_names[local_count].start = dp;
            local_names[local_count].len = de - dp;
            local_count++;
            dp = de;
          } else {
            dp++;
          }
        }
        if (!ok) break;
        if (!plain) self_verified = false;
        pos = (uint32_t)dend;
        continue;
      }
      if (!is_id_start(source[ns])) { ok = false; break; }
      const uint32_t nstart = (uint32_t)ns;
      const uint32_t nend = scan_ident_end(source, size, nstart);
      if ((nend < size && source[nend] >= 0x80U) ||
          !dts_is_valid_binding_ident(source, nstart, nend - nstart)) { ok = false; break; }
      /* Fast path for `const|let|var name = <plain_int | plain_flat_obj>;` (zero ASI/type/expr double-scan). */
      {
        uint32_t fq = nend;
        while (fq < size && (source[fq] == ' ' || source[fq] == '\t')) fq++;
        uint32_t after_semi = 0;
        if (fq < size && source[fq] == '=' &&
            (dts_is_plain_int_semi(source, size, fq + 1U, &after_semi) ||
             dts_is_plain_flat_obj_semi(source, size, fq + 1U, &after_semi))) {
          if (self_verified && !set_insert_unique(&seen_values, nstart, nend - nstart)) {
            self_verified = false;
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
          pos = after_semi;
          continue;
        }
      }
      bool has_semi = false, used_asi = false;
      const int64_t end = scan_stmt_end_asi(source, size, nend, false, true, false, &has_semi, &used_asi);
      if (end < 0) { ok = false; break; }
      if (used_asi && !is_safe_toplevel_asi_next(source, size, (uint32_t)end)) self_verified = false;
      const uint32_t expr_lim = has_semi ? (uint32_t)end - 1U : (uint32_t)end;
      dts_span_t local_type = { 0, 0 };
      const int64_t after_id = skip_trivia(source, expr_lim, nend);
      if (after_id > 0 && (uint32_t)after_id < expr_lim && source[after_id] == ':') {
        const int64_t eq_or_end = scan_type_end(source, expr_lim, (uint32_t)after_id + 1U, '=', ';');
        if (eq_or_end > 0 && (uint32_t)eq_or_end <= expr_lim) {
          local_type = trim_span(source, (uint32_t)after_id + 1U, (uint32_t)eq_or_end);
        }
      }
      if (self_verified) {
        const int64_t eq = (after_id > 0 && (uint32_t)after_id < expr_lim && source[after_id] == '=')
          ? after_id
          : scan_type_end(source, expr_lim, nend, '=', ';');
        const bool has_eq = (eq >= 0 && (uint32_t)eq < expr_lim && source[eq] == '=');
        const bool names_type = after_id > 0 && (uint32_t)after_id < expr_lim && ((source[after_id] == ':' && local_type.len > 0) || source[after_id] == '=');
        const bool trailing_ok = has_eq || (local_type.len > 0) || (after_id < 0 || (uint32_t)after_id >= expr_lim);
        if (!set_insert_unique(&seen_values, nstart, nend - nstart) ||
            (local_type.len > 0 && !verify_type_1pass(source, local_type.start, local_type.start + local_type.len)) ||
            (has_eq
              ? !names_type || !verify_expr_1pass(source, (uint32_t)eq + 1U, expr_lim, false)
              : (kw_len != 3U || !trailing_ok))) {
          self_verified = false;
        }
      }
      /* Record typed local const/let/var or `const x = Symbol(...)` in local_decls so `typeof x` / `[x]` works! */
      bool recorded_as_local_decl = false;
      if (local_type.len > 0 && !span_contains_line_comment(source, local_type)) {
        const uint32_t off = (uint32_t)local_buf.len;
        buf_append_cstr(&local_buf, "declare ");
        buf_append(&local_buf, (const char *)(source + pos), kw_len);
        buf_append_char(&local_buf, ' ');
        buf_append(&local_buf, (const char *)(source + nstart), nend - nstart);
        buf_append_cstr(&local_buf, ": ");
        buf_append(&local_buf, (const char *)(source + local_type.start), local_type.len);
        buf_append_cstr(&local_buf, ";\n");
        if (!local_buf.oom && add_local_decl(&local_decls, &local_decl_count, &local_decl_cap, nstart, nend - nstart, off, (uint32_t)local_buf.len - off)) {
          recorded_as_local_decl = true;
        }
      } else if (kw_len == 5U && after_id > 0 && (uint32_t)after_id < expr_lim && source[after_id] == '=') {
        const int64_t es = skip_trivia(source, expr_lim, (uint32_t)after_id + 1U);
        if (es > 0 && (uint32_t)es < expr_lim && match_kw(source, expr_lim, (uint32_t)es, "Symbol", 6)) {
          const int64_t lp = skip_trivia(source, expr_lim, (uint32_t)es + 6U);
          if (lp > 0 && (uint32_t)lp < expr_lim && source[lp] == '(') {
            const uint32_t off = (uint32_t)local_buf.len;
            buf_append_cstr(&local_buf, "declare const ");
            buf_append(&local_buf, (const char *)(source + nstart), nend - nstart);
            buf_append_cstr(&local_buf, ": unique symbol;\n");
            if (!local_buf.oom && add_local_decl(&local_decls, &local_decl_count, &local_decl_cap, nstart, nend - nstart, off, (uint32_t)local_buf.len - off)) {
              recorded_as_local_decl = true;
            }
          }
        } else if (es > 0 && (uint32_t)es < expr_lim) {
          char stack_ac[512];
          dts_buf_t ac_t;
          buf_init_stack(&ac_t, stack_ac, sizeof(stack_ac));
          if (emit_as_const_type(source, (uint32_t)es, expr_lim, &ac_t) ||
              emit_arrow_fn_type(source, (uint32_t)es, expr_lim, &ac_t, &local_tparams_set)) {
            const uint32_t off = (uint32_t)local_buf.len;
            buf_append_cstr(&local_buf, "declare const ");
            buf_append(&local_buf, (const char *)(source + nstart), nend - nstart);
            buf_append_cstr(&local_buf, ": ");
            buf_append(&local_buf, ac_t.data, ac_t.len);
            buf_append_cstr(&local_buf, ";\n");
            if (!local_buf.oom && add_local_decl(&local_decls, &local_decl_count, &local_decl_cap, nstart, nend - nstart, off, (uint32_t)local_buf.len - off)) {
              recorded_as_local_decl = true;
            }
          }
          buf_free(&ac_t);
        }
      }
      if (!recorded_as_local_decl) {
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
      }
      pos = (uint32_t)end;
      continue;
    }

    /* 3h. Non-exported [async] function: record typed signature in local_decls (for `typeof f`), else skip if unreferenced. */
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
        int64_t ns = skip_trivia(source, size, fp + 8U);
        bool is_generator_local = false;
        if (ns > 0 && (uint32_t)ns < size && source[ns] == '*') {
          is_generator_local = true;
          self_verified = false;
          ns = skip_trivia(source, size, (uint32_t)ns + 1U);
        }
        if (ns < 0 || (uint32_t)ns >= size || !is_id_start(source[ns])) { ok = false; break; }
        const uint32_t nstart = (uint32_t)ns;
        const uint32_t nend = scan_ident_end(source, size, nstart);
        if ((nend < size && source[nend] >= 0x80U) || !dts_is_valid_binding_ident(source, nstart, nend - nstart)) { ok = false; break; }
        int64_t cur = skip_trivia(source, size, nend);
        if (cur < 0 || (uint32_t)cur >= size) { ok = false; break; }
        dts_span_t ltp = { 0, 0 };
        if (source[cur] == '<') {
          const int64_t tp_end = skip_balanced(source, size, (uint32_t)cur, '<', '>');
          if (tp_end < 0) { ok = false; break; }
          ltp.start = (uint32_t)cur;
          ltp.len = (uint32_t)tp_end - (uint32_t)cur;
          cur = skip_trivia(source, size, (uint32_t)tp_end);
          if (cur < 0 || (uint32_t)cur >= size) { ok = false; break; }
        }
        if (source[cur] != '(') { ok = false; break; }
        const int64_t paren_end = skip_balanced(source, size, (uint32_t)cur, '(', ')');
        if (paren_end < 0) { ok = false; break; }
        const int64_t after_p_local = skip_trivia(source, size, (uint32_t)paren_end);
        int64_t brace_at = -1;
        if (after_p_local > 0 && (uint32_t)after_p_local < size && source[after_p_local] == ':') {
          const int64_t lrs = skip_trivia(source, size, (uint32_t)after_p_local + 1U);
          if (lrs > 0 && (uint32_t)lrs < size) brace_at = find_fn_body_brace(source, size, (uint32_t)lrs);
        } else {
          brace_at = scan_type_end(source, size, (uint32_t)paren_end, '{', ';');
          if (brace_at > 0 && (uint32_t)brace_at < size && source[brace_at] == '{' && brace_at != after_p_local) { ok = false; break; }
        }
        bool local_asi_semi = false, local_asi_used = false;
        int64_t asi_end = -1;
        bool same_line_brace_l = false;
        if (brace_at > 0 && (uint32_t)brace_at < size && source[brace_at] == '{') {
          const uint32_t rlen = (uint32_t)brace_at - (uint32_t)paren_end;
          same_line_brace_l = (!memchr(source + paren_end, '\n', rlen) && !memchr(source + paren_end, '\r', rlen));
        }
        if (!same_line_brace_l) {
          asi_end = scan_stmt_end_asi(source, size, (uint32_t)paren_end, false, false, true, &local_asi_semi, &local_asi_used);
        }
        uint32_t next_pos_fn = 0;
        bool has_body = false;
        uint32_t ret_end_l = 0;
        if (brace_at > 0 && (uint32_t)brace_at < size && source[brace_at] == '{' &&
            (asi_end < 0 || brace_at <= asi_end)) {
          const uint32_t lnlen = nend - nstart;
          const bool matches_local_ov = (last_local_overload.len == lnlen && lnlen > 0 &&
            memcmp(source + last_local_overload.start, source + nstart, lnlen) == 0);
          if (last_local_overload.len > 0 && !matches_local_ov) self_verified = false;
          last_local_overload.len = 0;
          if (self_verified) {
            bool sig_ok = dv_verify_params(source, (uint32_t)cur, (uint32_t)paren_end);
            if (sig_ok && after_p_local > 0 && (uint32_t)after_p_local < (uint32_t)brace_at && source[after_p_local] == ':') {
              const dts_span_t lrt = trim_span(source, (uint32_t)after_p_local + 1U, (uint32_t)brace_at);
              sig_ok = (lrt.len > 0 && verify_type_1pass(source, lrt.start, lrt.start + lrt.len));
            }
            if (!sig_ok || !set_insert_unique(&seen_values, nstart, lnlen)) {
              self_verified = false;
            }
          }
          const int64_t body_end = scan_and_verify_block(source, size, (uint32_t)brace_at, is_async_local, true, &self_verified);
          if (body_end < 0) { ok = false; break; }
          has_body = true;
          ret_end_l = (uint32_t)brace_at;
          next_pos_fn = (uint32_t)body_end;
        } else if (asi_end > 0 && !is_generator_local) {
          /* Local overload signature: verify params & return type; must be followed by impl body. */
          const uint32_t lnlen = nend - nstart;
          const bool matches_local_ov = (last_local_overload.len == lnlen && lnlen > 0 &&
            memcmp(source + last_local_overload.start, source + nstart, lnlen) == 0);
          if (last_local_overload.len > 0 && !matches_local_ov) self_verified = false;
          if (local_asi_used && !is_safe_toplevel_asi_next(source, size, (uint32_t)asi_end)) self_verified = false;
          if (self_verified) {
            const uint32_t lim_l = local_asi_semi ? (uint32_t)asi_end - 1U : (uint32_t)asi_end;
            bool sig_ok = dv_verify_params(source, (uint32_t)cur, (uint32_t)paren_end);
            if (sig_ok && after_p_local > 0 && (uint32_t)after_p_local < lim_l && source[after_p_local] == ':') {
              const dts_span_t lrt = trim_span(source, (uint32_t)after_p_local + 1U, lim_l);
              sig_ok = (lrt.len > 0 && verify_type_1pass(source, lrt.start, lrt.start + lrt.len));
            }
            if (!sig_ok) self_verified = false;
          }
          last_local_overload.start = nstart;
          last_local_overload.len = lnlen;
          ret_end_l = (uint32_t)asi_end;
          next_pos_fn = (uint32_t)asi_end;
        } else {
          ok = false;
          break;
        }

        bool recorded_fn = false;
        if (has_body) {
          const int64_t rp = skip_trivia(source, ret_end_l, (uint32_t)paren_end);
          if (rp > 0 && (uint32_t)rp < ret_end_l && source[rp] == ':') {
            const dts_span_t rtype = trim_span(source, (uint32_t)rp + 1U, ret_end_l);
            char stack_fp[256];
            dts_buf_t fparams;
            buf_init_stack(&fparams, stack_fp, sizeof(stack_fp));
            if (rtype.len > 0 && !span_contains_line_comment(source, rtype) &&
                format_params(source, (uint32_t)cur + 1U, (uint32_t)paren_end - 1U, false, &fparams, NULL, NULL)) {
              const uint32_t off = (uint32_t)local_buf.len;
              buf_append_cstr(&local_buf, "declare function ");
              buf_append(&local_buf, (const char *)(source + nstart), nend - nstart);
              if (ltp.len > 0) buf_append(&local_buf, (const char *)(source + ltp.start), ltp.len);
              buf_append_char(&local_buf, '(');
              buf_append(&local_buf, fparams.data, fparams.len);
              buf_append_cstr(&local_buf, "): ");
              buf_append(&local_buf, (const char *)(source + rtype.start), rtype.len);
              buf_append_cstr(&local_buf, ";\n");
              if (!local_buf.oom && add_local_decl(&local_decls, &local_decl_count, &local_decl_cap, nstart, nend - nstart, off, (uint32_t)local_buf.len - off)) {
                recorded_fn = true;
              }
            }
            buf_free(&fparams);
          }
        }
        if (!recorded_fn) {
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
        }
        pos = next_pos_fn;
        continue;
      }
    }

    /* 3i. Top-level expression statement (e.g. `globalThis.crypto ??= crypto`, `(X as Y)[Z] = W`).
     * Skipped in .d.ts; `self_verified = false` ensures full syntax validation. */
    if (source[pos] == '(' ||
        (is_id_start(source[pos]) &&
         !match_kw(source, size, pos, "namespace", 9) &&
         !match_kw(source, size, pos, "module", 6) &&
         !match_kw(source, size, pos, "for", 3) &&
         !match_kw(source, size, pos, "while", 5) &&
         !match_kw(source, size, pos, "do", 2) &&
         !match_kw(source, size, pos, "switch", 6) &&
         !match_kw(source, size, pos, "try", 3) &&
         !match_kw(source, size, pos, "with", 4) &&
         !match_kw(source, size, pos, "return", 6) &&
         !match_kw(source, size, pos, "throw", 5) &&
         !match_kw(source, size, pos, "debugger", 8) &&
         !match_kw(source, size, pos, "using", 5))) {
      const int64_t eend = scan_stmt_end_asi(source, size, pos, false, false, false, NULL, NULL);
      if (eend > (int64_t)pos) {
        if (!match_kw(source, size, pos, "declare", 7) && !match_kw(source, size, pos, "global", 6)) expr_stmt_count++;
        self_verified = false;
        pos = (uint32_t)eend;
        continue;
      }
    }

    ok = false;
    break;
  }

  if (decls.len > prev_decls_len && !iter_prim_only) {
    decls_may_ref_id = true;
  }

  /* Without any `export`, a module (has imports) declares nothing but its side-effect imports. A script
   * keeps every declaration in its .d.ts, so only a script made of non-declaring statements is emitted. */
  if (ok && !has_export && (decls.len > 0 || (imp_count == 0 && stmt_count != expr_stmt_count))) ok = false;
  if (ok && !has_export && imp_count == 0) {
    /* `import.meta` (and top-level `await`) turn an otherwise export-less file into an external module
     * whose .d.ts must emit `export {};`. Scan with dv_next so strings/comments are ignored. */
    dv_t ml = dv_init(source, 0, size, false, false, false);
    uint32_t brace_depth = 0;
    for (;;) {
      if (!dv_next(&ml)) { ok = false; break; }
      if (ml.tok.kind == DV_TOK_EOF) break;
      uint32_t tlen = ml.tok.end - ml.tok.start;
      if (ml.tok.kind == DV_TOK_PUNC && tlen == 1) {
        if (source[ml.tok.start] == '{') brace_depth++;
        else if (source[ml.tok.start] == '}' && brace_depth > 0) brace_depth--;
      } else if (ml.tok.kind == DV_TOK_ID) {
        if (tlen == 6 && memcmp(source + ml.tok.start, "import", 6) == 0) {
          dv_t pk = ml;
          if (dv_next(&pk) && pk.tok.kind == DV_TOK_PUNC && (pk.tok.end - pk.tok.start) == 1 && source[pk.tok.start] == '.' &&
              dv_next(&pk) && pk.tok.kind == DV_TOK_ID && (pk.tok.end - pk.tok.start) == 4 && memcmp(source + pk.tok.start, "meta", 4) == 0) {
            ok = false;
            break;
          }
        } else if (brace_depth == 0 && tlen == 5 && memcmp(source + ml.tok.start, "await", 5) == 0) {
          ok = false;
          break;
        }
      }
    }
  }
  if (ok && (decls.oom || local_buf.oom)) ok = false;

  if (last_overload.len > 0 || last_local_overload.len > 0) self_verified = false;
  if (ok && self_verified) {
    /* A `.#name` outside the classes checked above is an error. */
    uint32_t refs = 0;
    const uint8_t *at = source;
    while ((at = (const uint8_t *)memchr(at, '#', (size_t)(source + size - at))) != NULL) {
      if (at > source && at[-1] == '.') refs++;
      at++;
    }
    if (refs != private_refs) self_verified = false;
  }

  if (ok) {
    bool has_side_effect_imp = false;
    for (uint32_t i = 0; i < imp_count; i++) {
      if (imps[i].kind == 3) { has_side_effect_imp = true; break; }
    }
    if (has_side_effect_imp || (decls_may_ref_id && (local_count > 0 || local_decl_count > 0 || imp_count > 0))) {
      dts_tgt_table_t tgt;
      tgt_table_init(&tgt, source, local_count + local_decl_count + item_count + imp_count);
      if (!tgt.ok) {
        ok = false;
      } else {
        for (uint32_t i = 0; i < local_count; i++) {
          tgt_table_add(&tgt, local_names[i].start, local_names[i].len);
        }
        for (uint32_t i = 0; i < local_decl_count; i++) {
          tgt_table_add(&tgt, local_decls[i].name.start, local_decls[i].name.len);
        }
        for (uint32_t i = 0; i < imp_count; i++) {
          if (imps[i].kind == 3) continue;
          if (imps[i].kind == 0) {
            for (uint32_t k = 0; k < imps[i].item_count; k++) {
              const dts_imp_item_t *it = &imp_items[imps[i].item_offset + k];
              tgt_table_add(&tgt, it->local.start, it->local.len);
            }
          }
          if (imps[i].single_local.len > 0) {
            tgt_table_add(&tgt, imps[i].single_local.start, imps[i].single_local.len);
          }
        }
        scan_body_targets((const uint8_t *)decls.data, (uint32_t)decls.len, &tgt);
        if (!tgt.ok) ok = false;
        if (ok && tgt.slots) {
          for (uint32_t si = 0; si < tgt.cap; si++) {
            if (tgt.slots[si].hash && (tgt.slots[si].flags & TGT_F_USED) &&
                !(tgt.slots[si].flags & TGT_F_UNSAFE) &&
                !set_contains_bytes(&tparams_set, source + tgt.slots[si].span.start, tgt.slots[si].span.len)) {
              tgt.slots[si].flags |= TGT_F_USED_UNSHADOWED;
            }
          }
        }

        /* Transitive closure: keep local types/declares/enums/classes referenced from exported decls. */
        bool kept_any_local = false;
        if (ok && local_decl_count > 0) {
          bool changed = true;
          while (ok && changed) {
            changed = false;
            for (uint32_t i = 0; i < local_decl_count; i++) {
              if (local_decls[i].kept) continue;
              dts_tgt_slot_t *s = tgt_table_find(&tgt, source + local_decls[i].name.start, local_decls[i].name.len);
              if (s && (s->flags & TGT_F_USED)) {
                local_decls[i].kept = true;
                kept_any_local = true;
                changed = true;
                scan_body_targets((const uint8_t *)(local_buf.data + local_decls[i].out_off), local_decls[i].out_len, &tgt);
                if (!tgt.ok) { ok = false; break; }
              }
            }
          }
        }

        /* Reject if any skipped local value name appears unqualified in emitted declarations. */
        if (ok) {
          for (uint32_t i = 0; i < local_count; i++) {
            dts_tgt_slot_t *s = tgt_table_find(&tgt, source + local_names[i].start, local_names[i].len);
            if (s && (s->flags & TGT_F_USED)) {
              ok = false;
              break;
            }
          }
        }

        if (ok && (imp_count > 0 || kept_any_local)) {
          dts_buf_t prefix;
          char stack_prefix[512];
          buf_init_stack(&prefix, stack_prefix, sizeof(stack_prefix));

          for (uint32_t i = 0; ok && i < imp_count; i++) {
            const dts_imp_t *imp = &imps[i];
            if (imp->kind == 3) {
              BUF_APPEND_LIT(&prefix, "import ");
              buf_append(&prefix, (const char *)(source + imp->spec.start), imp->spec.len);
              BUF_APPEND_LIT(&prefix, ";\n");
            } else if (imp->kind == 0) {
              uint32_t used_count = 0;
              /* Index -1 stands for the default binding, which is written before the braces. */
              bool used_default = false;
              for (int64_t k = imp->single_local.len > 0 ? -1 : 0; k < (int64_t)imp->item_count; k++) {
                const dts_imp_item_t def_item = { imp->single_local, imp->single_local };
                const dts_imp_item_t *it = k < 0 ? &def_item : &imp_items[imp->item_offset + (uint32_t)k];
                dts_tgt_slot_t *s = tgt_table_find(&tgt, source + it->local.start, it->local.len);
                if (s && (s->flags & TGT_F_USED)) {
                  if (!(s->flags & TGT_F_USED_UNSHADOWED)) {
                    if (s->flags & TGT_F_UNSAFE) {
                      ok = false;
                      break;
                    }
                    if ((set_contains_bytes(&tparams_set, source + it->local.start, it->local.len) ||
                         set_contains_bytes(&local_tparams_set, source + it->local.start, it->local.len)) &&
                        !is_ident_used_in_unshadowed_decl((const uint8_t *)decls.data, (uint32_t)decls.len,
                                                          source + it->local.start, it->local.len)) {
                      ok = false;
                      break;
                    }
                  }
                  if (k < 0) {
                    BUF_APPEND_LIT(&prefix, "import ");
                    buf_append(&prefix, (const char *)(source + it->raw.start), it->raw.len);
                    used_default = true;
                    continue;
                  }
                  if (used_count == 0 && used_default) {
                    BUF_APPEND_LIT(&prefix, ", { ");
                  } else if (used_count == 0) {
                    buf_append_cstr(&prefix, imp->is_type ? "import type { " : "import { ");
                  } else {
                    BUF_APPEND_LIT(&prefix, ", ");
                  }
                  buf_append(&prefix, (const char *)(source + it->raw.start), it->raw.len);
                  used_count++;
                }
              }
              if (ok && (used_count > 0 || used_default)) {
                if (used_count > 0) BUF_APPEND_LIT(&prefix, " }");
                BUF_APPEND_LIT(&prefix, " from ");
                buf_append(&prefix, (const char *)(source + imp->spec.start), imp->spec.len);
                BUF_APPEND_LIT(&prefix, ";\n");
              }
            } else {
              const dts_span_t loc = imp->single_local;
              dts_tgt_slot_t *s = tgt_table_find(&tgt, source + loc.start, loc.len);
              if (s && (s->flags & TGT_F_USED)) {
                if (!(s->flags & TGT_F_USED_UNSHADOWED)) {
                  if (s->flags & TGT_F_UNSAFE) {
                    ok = false;
                    break;
                  }
                  if ((set_contains_bytes(&tparams_set, source + loc.start, loc.len) ||
                       set_contains_bytes(&local_tparams_set, source + loc.start, loc.len)) &&
                      !is_ident_used_in_unshadowed_decl((const uint8_t *)decls.data, (uint32_t)decls.len,
                                                        source + loc.start, loc.len)) {
                    ok = false;
                    break;
                  }
                }
                buf_append_cstr(&prefix, imp->is_type ? "import type " : "import ");
                if (imp->kind == 1) BUF_APPEND_LIT(&prefix, "* as ");
                buf_append(&prefix, (const char *)(source + loc.start), loc.len);
                BUF_APPEND_LIT(&prefix, " from ");
                buf_append(&prefix, (const char *)(source + imp->spec.start), imp->spec.len);
                BUF_APPEND_LIT(&prefix, ";\n");
              }
            }
          }

          if (ok && kept_any_local) {
            for (uint32_t i = 0; i < local_decl_count; i++) {
              if (local_decls[i].kept) {
                buf_append(&prefix, local_buf.data + local_decls[i].out_off, local_decls[i].out_len);
              }
            }
          }

          if (ok && prefix.oom) ok = false;
          if (ok) {
            const size_t suffix_len = kept_any_local && !has_scope_marker ? (sizeof("export {};\n") - 1U) : 0U;
            if (prefix.len > 0) {
              if (prefix.len > SIZE_MAX - suffix_len || !buf_reserve(&decls, prefix.len + suffix_len)) {
                ok = false;
              } else {
                memmove(decls.data + prefix.len, decls.data, decls.len + 1U);
                memcpy(decls.data, prefix.data, prefix.len);
                decls.len += prefix.len;
              }
            }
            if (ok && kept_any_local && !has_scope_marker) {
              /* Match TypeScript's `export {};` so retained local declarations remain module-private. */
              BUF_APPEND_LIT(&decls, "export {};\n");
              if (decls.oom) ok = false;
            }
          }
          buf_free(&prefix);
        }
      }

      tgt_table_free(&tgt);
    }
    /* A module whose output has no import/export left needs `export {};` to stay a module. */
    if (ok && !has_export && imp_count > 0 && decls.len == 0) {
      BUF_APPEND_LIT(&decls, "export {};\n");
      if (decls.oom) ok = false;
    }
  }

  /* `f.a = 1` and `f["a"] = 1` add a member to a function that the declarations written above do not show
   * (TS9023), wherever the assignment stands: functions are hoisted. Leave a file that has one for a declared
   * function to TypeScript. The scan does not tell code from comments, which costs at most a slower route. */
  if (ok && decls.len > 0) {
    dts_set_t fn_names;
    bool names_ready = false;
    const uint8_t *eq = source;
    while (ok && (eq = (const uint8_t *)memchr(eq, '=', (size_t)(source + size - eq))) != NULL) {
      uint32_t at = (uint32_t)(eq - source);
      eq++;
      if (at + 1U < size && (source[at + 1U] == '=' || source[at + 1U] == '>')) { eq++; continue; }
      while (at > 0 && is_ws(source[at - 1U])) at--;
      if (at == 0) continue;
      if (source[at - 1U] == ']') {
        uint32_t nest = 0;
        const uint32_t stop = at > 512U ? at - 512U : 0;
        while (at > stop) {
          at--;
          if (source[at] == ']') nest++;
          else if (source[at] == '[' && --nest == 0) break;
        }
        if (nest != 0) continue;
      } else {
        const uint32_t name_end = at;
        while (at > 0 && is_id_part(source[at - 1U])) at--;
        if (at == name_end) continue;
        while (at > 0 && is_ws(source[at - 1U])) at--;
        if (at == 0 || source[at - 1U] != '.') continue;
        at--;
      }
      while (at > 0 && is_ws(source[at - 1U])) at--;
      const uint32_t root_end = at;
      while (at > 0 && is_id_part(source[at - 1U])) at--;
      if (at == root_end || (at > 0 && source[at - 1U] == '.')) continue;
      if (root_end - at == 4U && memcmp(source + at, "this", 4) == 0) continue;
      if (!names_ready) {
        /* The functions of the output, and its `const`s of a function type. */
        set_init(&fn_names, (const uint8_t *)decls.data, 64U);
        names_ready = true;
        const uint8_t *od = (const uint8_t *)decls.data;
        const uint32_t olen = (uint32_t)decls.len;
        for (uint32_t ls = 0; ls < olen;) {
          uint32_t w = ls;
          if (match_kw(od, olen, w, "export", 6)) w = skip_ws(od, olen, w + 6U);
          if (match_kw(od, olen, w, "default", 7)) w = skip_ws(od, olen, w + 7U);
          if (match_kw(od, olen, w, "declare", 7)) w = skip_ws(od, olen, w + 7U);
          const bool is_fn = match_kw(od, olen, w, "function", 8);
          if (w > ls && (is_fn || match_kw(od, olen, w, "const", 5))) {
            w = skip_ws(od, olen, w + (is_fn ? 8U : 5U));
            const uint32_t ne = scan_ident_end(od, olen, w);
            uint32_t ty = skip_ws(od, olen, ne);
            if (!is_fn && ty < olen && od[ty] == ':') ty = skip_ws(od, olen, ty + 1U);
            if (ne > w && ty < olen && (od[ty] == '(' || od[ty] == '<') && !set_insert(&fn_names, w, ne - w)) {
              ok = false;
              break;
            }
          }
          const uint8_t *nl = (const uint8_t *)memchr(od + ls, '\n', olen - ls);
          if (!nl) break;
          ls = (uint32_t)(nl - od) + 1U;
        }
      }
      if (ok && set_contains_bytes(&fn_names, source + at, root_end - at)) ok = false;
    }
    if (names_ready) set_free(&fn_names);
  }

#undef CLEAR_PENDING_OVERLOADS
  set_free(&tparams_set);
  set_free(&local_tparams_set);
  set_free(&seen_values);
  set_free(&seen_exports);
  buf_free(&local_buf);
  free(local_decls);
  if (imps != stack_imps) free(imps);
  if (imp_items != stack_items) free(imp_items);
  free(local_names);

  if (!ok) {
    buf_free(&decls);
    return res;
  }

  res.ascii = is_ascii;
  res.verified = self_verified;
  res.data = decls.data;
  res.len = decls.len;
  res.ok = true;
  return res;
}

tmt_dts_result_t tmt_emit_dts(const uint8_t *source, uint32_t size, bool is_tsx) {
  return emit_dts_impl(source, size, is_tsx, false, false, NULL, 0);
}

tmt_dts_result_t tmt_emit_dts_prescanned(const uint8_t *source, uint32_t size, bool is_tsx, bool is_ascii) {
  return emit_dts_impl(source, size, is_tsx, true, is_ascii, NULL, 0);
}

tmt_dts_result_t tmt_emit_dts_prescanned_into(
  const uint8_t *source, uint32_t size, bool is_tsx, bool is_ascii,
  char *stack_buf, size_t stack_cap
) {
  return emit_dts_impl(source, size, is_tsx, true, is_ascii, stack_buf, stack_cap);
}
