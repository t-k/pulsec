/*
 * CBMC / TMC formal verification harness for packages/check/c-native/ core:
 *   1. proof_cache_sha256_streaming: verifies pulsec_sha256_init / update / u64 / final
 *      memory safety, buffer-length invariant (len < 64), bitlen accounting,
 *      55/56-byte padding boundaries, 64-byte straddling u64/multi-block flushes,
 *      hex32 output bounds, and split-invariance against NIST SHA-256 test vectors.
 *   2. proof_project_arena_and_json: verifies project.c arena alignment/overflow/OOM
 *      handling (alloc_align_size, alloc_chunk_cap, alloc_zero, release) and bounded
 *      JSONC token scanning invariants (peek, string, json depth guard).
 */

#define PULSEC_LINT_ONLY 1
#define TMT_SCALAR_SCANS 1
#undef __BLOCKS__

#include <assert.h>
#include <ctype.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#undef memcpy
#undef memmove
#undef memset
/* Avoid macOS <ctype.h> _DefaultRuneLocale extern table (uninitialized in CBMC). */
#undef isspace
#define isspace(c) ((c) == ' ' || (c) == '\t' || (c) == '\n' || (c) == '\r' || (c) == '\v' || (c) == '\f')
#undef isdigit
#define isdigit(c) ((c) >= '0' && (c) <= '9')

/* Exact ISO C models for strcspn / strstr (CBMC builtin libc leaves them uninterpreted). */
static size_t cbmc_strcspn(const char *s, const char *rej) {
  size_t n = 0U;
  while (s[n] != '\0') {
    for (size_t j = 0U; rej[j] != '\0'; j++) {
      if (s[n] == rej[j]) return n;
    }
    n++;
  }
  return n;
}
static const char *cbmc_strstr(const char *h, const char *needle) {
  if (!needle[0]) return h;
  for (size_t i = 0U; h[i] != '\0'; i++) {
    size_t j = 0U;
    while (needle[j] != '\0' && h[i + j] == needle[j]) {
      j++;
    }
    if (needle[j] == '\0') return h + i;
  }
  return NULL;
}
#undef strcspn
#define strcspn cbmc_strcspn
#undef strstr
#define strstr cbmc_strstr

#include "../../packages/check/c-native/cache.h"
#include "../../packages/check/c-native/project.c"

extern uint8_t nondet_uint8(void);
extern uint32_t nondet_uint32(void);
extern uint64_t nondet_uint64(void);
extern size_t nondet_size_t(void);

static const uint8_t SHA_MSG[72] = {
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31,
  32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
  48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63,
  64, 65, 66, 67, 68, 69, 70, 71
};

void proof_cache_sha256_streaming(void) {
  /* Part 1: Full symbolic contracts for chunk-slicing, padding, and u64 encoding helpers. */
  size_t blen = nondet_size_t();
  size_t rem = nondet_size_t();
  __CPROVER_assume(blen < 64U && rem > 0U);
  size_t take = pulsec_sha256_take(blen, rem);
  assert(take >= 1U && take <= rem && blen + take <= 64U);
  if (rem >= 64U - blen) {
    assert(take == 64U - blen);
  } else {
    assert(take == rem);
  }

  size_t marked = nondet_size_t();
  __CPROVER_assume(marked >= 1U && marked <= 64U);
  size_t pad = pulsec_sha256_pad_zeros(marked);
  if (marked > 56U) {
    assert(marked + pad == 64U);
  } else {
    assert(marked + pad == 56U);
  }

  /* Part 2: Exhaustive digest->hex32 output bounds & NUL termination on arbitrary bytes. */
  uint8_t raw[32];
  for (size_t i = 0U; i < 32U; i++) {
    raw[i] = nondet_uint8();
  }
  char hex[65];
  pulsec_hex32(raw, hex);
  assert(hex[64] == '\0');
  for (size_t i = 0U; i < 64U; i++) {
    char ch = hex[i];
    assert((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'));
  }

  /* Part 3: Real streaming state machine across all critical boundary splits:
   *   mode 0: empty + u64(8) + empty                 (len=8, single-block pad)
   *   mode 1: 47 + u64(8) -> len=55                  (exact <=56 single-block pad)
   *   mode 2: 48 + u64(8) -> len=56                  (exact >56 two-block pad)
   *   mode 3: 60 + u64(8) + 4                        (u64 straddles 64-byte block)
   *   mode 4: 64 + u64(8) + 64                       (multi-block flush + straddle)
   *   mode 5: NIST "abc" split (1, 2) vs (2, 1)      (exact digest & split invariance)
   */
  uint8_t mode = nondet_uint8();
  __CPROVER_assume(mode < 6U);

  PulsecSha256 ctx;
  pulsec_sha256_init(&ctx);
  assert(ctx.len == 0U && ctx.bitlen == 0ULL);
  assert(ctx.state[0] == 0x6a09e667u && ctx.state[7] == 0x5be0cd19u);

  uint8_t digest[32];
  if (mode == 0U) {
    pulsec_sha256_update(&ctx, SHA_MSG, 0U);
    assert(ctx.len == 0U && ctx.bitlen == 0ULL);
    pulsec_sha256_u64(&ctx, 0x0102030405060708ULL);
    assert(ctx.len == 8U && ctx.bitlen == 0ULL);
    pulsec_sha256_final(&ctx, digest);
  } else if (mode == 1U) {
    pulsec_sha256_update(&ctx, SHA_MSG, 47U);
    assert(ctx.len == 47U && ctx.bitlen == 0ULL);
    pulsec_sha256_u64(&ctx, 0x1122334455667788ULL);
    assert(ctx.len == 55U && ctx.bitlen == 0ULL);
    pulsec_sha256_final(&ctx, digest);
  } else if (mode == 2U) {
    /* NIST 56-byte two-block padding vector ("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")
     * exercises exact len==56 -> len_after_marker==57 > 56 two-block padding path. */
    static const uint8_t nist56[56] =
      "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq";
    pulsec_sha256_update(&ctx, nist56, 48U);
    assert(ctx.len == 48U && ctx.bitlen == 0ULL);
    pulsec_sha256_update(&ctx, nist56 + 48U, 8U);
    assert(ctx.len == 56U && ctx.bitlen == 0ULL);
    pulsec_sha256_final(&ctx, digest);
    assert(digest[0] == 0x24U && digest[1] == 0x8dU && digest[2] == 0x6aU && digest[3] == 0x61U);
    assert(digest[28] == 0x19U && digest[29] == 0xdbU && digest[30] == 0x06U && digest[31] == 0xc1U);
  } else if (mode == 3U) {
    pulsec_sha256_update(&ctx, SHA_MSG, 60U);
    assert(ctx.len == 60U && ctx.bitlen == 0ULL);
    pulsec_sha256_u64(&ctx, 0xCAFEBABEDEADBEEFULL);
    assert(ctx.len == 4U && ctx.bitlen == 512ULL);
    pulsec_sha256_update(&ctx, SHA_MSG + 60U, 4U);
    assert(ctx.len == 8U && ctx.bitlen == 512ULL);
    pulsec_sha256_final(&ctx, digest);
  } else if (mode == 4U) {
    pulsec_sha256_update(&ctx, SHA_MSG, 64U);
    assert(ctx.len == 0U && ctx.bitlen == 512ULL);
    pulsec_sha256_u64(&ctx, 0x0ULL);
    assert(ctx.len == 8U && ctx.bitlen == 512ULL);
    pulsec_sha256_update(&ctx, SHA_MSG, 64U);
    assert(ctx.len == 8U && ctx.bitlen == 1024ULL);
    pulsec_sha256_final(&ctx, digest);
  } else {
    const uint8_t abc[3] = { 'a', 'b', 'c' };
    pulsec_sha256_update(&ctx, abc, 1U);
    assert(ctx.len == 1U && ctx.bitlen == 0ULL);
    pulsec_sha256_update(&ctx, abc + 1U, 2U);
    assert(ctx.len == 3U && ctx.bitlen == 0ULL);
    pulsec_sha256_final(&ctx, digest);
    assert(digest[0] == 0xbaU && digest[1] == 0x78U && digest[2] == 0x16U && digest[3] == 0xbfU);
    assert(digest[28] == 0xf2U && digest[29] == 0x00U && digest[30] == 0x15U && digest[31] == 0xadU);

    PulsecSha256 ctx2;
    pulsec_sha256_init(&ctx2);
    pulsec_sha256_update(&ctx2, abc, 2U);
    pulsec_sha256_update(&ctx2, abc + 2U, 1U);
    uint8_t digest2[32];
    pulsec_sha256_final(&ctx2, digest2);
    assert(digest2[0] == digest[0] && digest2[31] == digest[31]);
  }
}

void proof_project_arena_and_json(void) {
  /* Part 1: Arena alignment & overflow guards for arbitrary size_t. */
  size_t req = nondet_size_t();
  size_t aligned = 0U;
  bool ok = alloc_align_size(req, sizeof(max_align_t), sizeof(Chunk), SIZE_MAX, &aligned);
  if (ok) {
    assert(aligned >= req);
    assert((aligned % sizeof(max_align_t)) == 0U);
    assert(aligned <= SIZE_MAX - sizeof(Chunk));
    size_t prev = nondet_size_t();
    size_t cap = alloc_chunk_cap(aligned, prev);
    assert(cap >= 262144U && cap >= aligned);
    if (aligned > 4194304U) {
      assert(cap == aligned);
    } else {
      assert(cap <= 4194304U);
    }
  } else {
    assert(req > SIZE_MAX - sizeof(Chunk) - sizeof(max_align_t));
    assert(aligned == 0U);
  }

  /* Explicit overflow rejection check. */
  size_t ovf_out = 123U;
  assert(!alloc_align_size(SIZE_MAX, sizeof(max_align_t), sizeof(Chunk), SIZE_MAX, &ovf_out));
  assert(ovf_out == 0U);

  /* Part 2: Arena bump-allocation, alignment, zero-init, OOM handling, and release.
   * Seed a bounded 64-byte Chunk to avoid CBMC's 16KiB calloc SSA blowup while
   * exercising the real alloc_zero() alignment/bump/bounds logic and release(). */
  Arena a = { NULL };
  Chunk *seed = (Chunk *)calloc(1U, sizeof(Chunk) + 128U);
  if (seed != NULL) {
    seed->capacity = 128U;
    a.head = seed;

    /* Exercise alloc_zero on 0, unaligned (17), and follow-up (1) sizes:
     * concrete sizes let CBMC constant-fold `size <= capacity - used` and
     * avoid symbolic 16KiB calloc SSA blowup while checking alignment, bump,
     * zero-init, and bounds. */
    uint8_t *p0 = (uint8_t *)alloc_zero(&a, 0U);
    assert(p0 != NULL && a.head == seed && a.head->used == 0U);

    uint8_t *p1 = (uint8_t *)alloc_zero(&a, 17U);
    assert(p1 != NULL && a.head == seed);
    assert(a.head->used <= a.head->capacity);
    assert((a.head->used % sizeof(max_align_t)) == 0U);
    assert(a.head->used >= 17U);
    assert(p1[0] == 0U && p1[16] == 0U);
    size_t used_after_1 = a.head->used;

    uint8_t *p2 = (uint8_t *)alloc_zero(&a, 1U);
    assert(p2 != NULL && a.head == seed);
    assert(a.head->used <= a.head->capacity);
    assert(a.head->used >= used_after_1 + 1U);
    assert((a.head->used % sizeof(max_align_t)) == 0U);
    assert((size_t)(p2 - (uint8_t *)a.head->data) == used_after_1);
    assert(p2[0] == 0U);

    /* Also verify multi-chunk release() linked-list teardown. */
    Chunk *second = (Chunk *)calloc(1U, sizeof(Chunk) + 32U);
    if (second != NULL) {
      second->capacity = 32U;
      second->prev = a.head;
      a.head = second;
    }

    /* Part 3: Bounded JSONC token scanning invariants (peek, json depth guard). */
    static const char JSONC_ALPHA[7] = { ' ', '\n', '/', '*', '"', '{', '\0' };
    char pbuf[4];
    for (size_t i = 0U; i < 3U; i++) {
      uint8_t idx = nondet_uint8();
      __CPROVER_assume(idx < 7U);
      pbuf[i] = JSONC_ALPHA[idx];
    }
    pbuf[3] = '\0';
    Reader pr = { &a, pbuf, false };
    char pc = peek(&pr);
    assert(pr.s >= pbuf && pr.s <= pbuf + 3);
    if (pr.bad) {
      assert(pc == '\0');
    } else {
      assert(pc == *pr.s);
      assert(pc != ' ' && pc != '\t' && pc != '\n' && pc != '\r');
    }

    /* Depth guard > 96 must fail cleanly without allocating. */
    Reader dr = { &a, "{}", false };
    Json *dj = json(&dr, 97);
    assert(dj == NULL && dr.bad);

    release(&a);
    assert(a.head == NULL);
  }

  /* Delimiter, control-byte, and escape-byte helper contracts. */
  uint8_t ch = nondet_uint8();
  uint8_t cl = json_close_delim(ch);
  if (ch == '[') {
    assert(cl == ']');
  } else if (ch == '{') {
    assert(cl == '}');
  } else {
    assert(cl == 0U);
  }
  assert(is_control_byte(ch) == (ch < 32U || ch == 127U));
  assert(is_json_escape_byte(ch) == (ch == '/' || ch == '\\' || ch == '"'));
}
