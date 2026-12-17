#pragma once
/* Content-addressed persistent result cache for `--cache-dir` (Phase 3).
   Pure C11 + POSIX atomic write/rename with embedded SHA-256 (zero external libs). */
#include <errno.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "pal.h"

typedef struct {
  uint32_t state[8];
  uint64_t bitlen;
  uint8_t buf[64];
  size_t len;
} PulsecSha256;

static inline uint32_t pulsec_rotr32(uint32_t x, uint32_t n)
  _requires(n >= 1u && n < 32u)
  _ensures(return == ((x >> n) | (x << (32u - n))))
{
  return (x >> n) | (x << (32u - n));
}

static inline size_t pulsec_sha256_take(size_t buf_len, size_t remaining)
  _requires(buf_len < 64 && remaining > 0)
  _ensures(return >= 1 && return <= remaining && buf_len + return <= 64)
  _ensures(remaining >= 64 - buf_len ==> return == 64 - buf_len)
  _ensures(remaining < 64 - buf_len ==> return == remaining)
{
  size_t take = 64 - buf_len;
  if (take > remaining) take = remaining;
  return take;
}

static inline size_t pulsec_sha256_pad_zeros(size_t len_after_marker)
  _requires(len_after_marker >= 1 && len_after_marker <= 64)
  _ensures(len_after_marker > 56 ==> (return == 64 - len_after_marker && len_after_marker + return == 64))
  _ensures(len_after_marker <= 56 ==> (return == 56 - len_after_marker && len_after_marker + return == 56))
{
  return len_after_marker > 56 ? 64 - len_after_marker : 56 - len_after_marker;
}

static void pulsec_sha256_compress(_array uint32_t *state, _array const uint8_t *block, _array uint32_t *w,
                                   _array const uint32_t *k)
  _requires(state._length == 8 && block._length == 64 && w._length == 64 && k._length == 64)
  _ensures(state._length == 8 && w._length == 64)
{
  size_t i = 0;
  while (i < 16)
    _invariant(i <= 16 && state._length == 8 && block._length == 64 && w._length == 64 && k._length == 64)
    _decreases(16 - i)
  {
    w[i] = ((uint32_t)block[i * 4] << 24) | ((uint32_t)block[i * 4 + 1] << 16) |
           ((uint32_t)block[i * 4 + 2] << 8) | (uint32_t)block[i * 4 + 3];
    i++;
  }
  while (i < 64)
    _invariant(i >= 16 && i <= 64 && state._length == 8 && block._length == 64 && w._length == 64 && k._length == 64)
    _decreases(64 - i)
  {
    uint32_t s0 = pulsec_rotr32(w[i - 15], 7u) ^ pulsec_rotr32(w[i - 15], 18u) ^ (w[i - 15] >> 3);
    uint32_t s1 = pulsec_rotr32(w[i - 2], 17u) ^ pulsec_rotr32(w[i - 2], 19u) ^ (w[i - 2] >> 10);
    w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    i++;
  }
  uint32_t a = state[0], b = state[1], c = state[2], d = state[3];
  uint32_t e = state[4], f = state[5], g = state[6], h = state[7];
  i = 0;
  while (i < 64)
    _invariant(i <= 64 && state._length == 8 && block._length == 64 && w._length == 64 && k._length == 64)
    _decreases(64 - i)
  {
    uint32_t S1 = pulsec_rotr32(e, 6u) ^ pulsec_rotr32(e, 11u) ^ pulsec_rotr32(e, 25u);
    uint32_t ch = (e & f) ^ ((~e) & g);
    uint32_t temp1 = h + S1 + ch + k[i] + w[i];
    uint32_t S0 = pulsec_rotr32(a, 2u) ^ pulsec_rotr32(a, 13u) ^ pulsec_rotr32(a, 22u);
    uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
    uint32_t temp2 = S0 + maj;
    h = g; g = f; f = e; e = d + temp1;
    d = c; c = b; b = a; a = temp1 + temp2;
    i++;
  }
  state[0] += a; state[1] += b; state[2] += c; state[3] += d;
  state[4] += e; state[5] += f; state[6] += g; state[7] += h;
}

static void pulsec_sha256_transform(PulsecSha256 *ctx, const uint8_t block[64]) {
  static const uint32_t k[64] = {
    0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
    0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
    0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
    0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
    0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
    0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
    0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
    0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u
  };
  uint32_t w[64];
  pulsec_sha256_compress(ctx->state, block, w, k);
}

static inline void pulsec_sha256_init_state(_array uint32_t *state)
  _requires(state._length == 8)
  _ensures(state._length == 8 &&
           state[0] == 0x6a09e667u && state[1] == 0xbb67ae85u &&
           state[2] == 0x3c6ef372u && state[3] == 0xa54ff53au &&
           state[4] == 0x510e527fu && state[5] == 0x9b05688cu &&
           state[6] == 0x1f83d9abu && state[7] == 0x5be0cd19u)
{
  state[0] = 0x6a09e667u; state[1] = 0xbb67ae85u;
  state[2] = 0x3c6ef372u; state[3] = 0xa54ff53au;
  state[4] = 0x510e527fu; state[5] = 0x9b05688cu;
  state[6] = 0x1f83d9abu; state[7] = 0x5be0cd19u;
}

static void pulsec_sha256_init(PulsecSha256 *ctx) {
  pulsec_sha256_init_state(ctx->state);
  ctx->bitlen = 0;
  ctx->len = 0;
}

static void pulsec_sha256_update(PulsecSha256 *ctx, const void *data, size_t n) {
  const uint8_t *p = (const uint8_t *)data;
  while (n > 0) {
    size_t take = pulsec_sha256_take(ctx->len, n);
    memcpy(ctx->buf + ctx->len, p, take);
    ctx->len += take;
    p += take;
    n -= take;
    if (ctx->len == 64) {
      pulsec_sha256_transform(ctx, ctx->buf);
      ctx->bitlen += 512;
      ctx->len = 0;
    }
  }
}

static inline void pulsec_sha256_u64_bytes(uint64_t v, _array uint8_t *out)
  _requires(out._length == 8)
  _ensures(out._length == 8)
  _ensures(out[0] == (uint8_t)(v % 256ULL))
  _ensures(out[1] == (uint8_t)((v / 256ULL) % 256ULL))
  _ensures(out[2] == (uint8_t)((v / 65536ULL) % 256ULL))
  _ensures(out[3] == (uint8_t)((v / 16777216ULL) % 256ULL))
  _ensures(out[4] == (uint8_t)((v / 4294967296ULL) % 256ULL))
  _ensures(out[5] == (uint8_t)((v / 1099511627776ULL) % 256ULL))
  _ensures(out[6] == (uint8_t)((v / 281474976710656ULL) % 256ULL))
  _ensures(out[7] == (uint8_t)(v / 72057594037927936ULL))
{
  out[0] = (uint8_t)(v % 256ULL);
  out[1] = (uint8_t)((v / 256ULL) % 256ULL);
  out[2] = (uint8_t)((v / 65536ULL) % 256ULL);
  out[3] = (uint8_t)((v / 16777216ULL) % 256ULL);
  out[4] = (uint8_t)((v / 4294967296ULL) % 256ULL);
  out[5] = (uint8_t)((v / 1099511627776ULL) % 256ULL);
  out[6] = (uint8_t)((v / 281474976710656ULL) % 256ULL);
  out[7] = (uint8_t)(v / 72057594037927936ULL);
}

static void pulsec_sha256_u64(PulsecSha256 *ctx, uint64_t v) {
  uint8_t b[8];
  pulsec_sha256_u64_bytes(v, b);
  pulsec_sha256_update(ctx, b, 8);
}

static void pulsec_sha256_str(PulsecSha256 *ctx, const char *s) {
  if (!s) {
    pulsec_sha256_u64(ctx, UINT64_MAX);
    return;
  }
  size_t n = strlen(s);
  pulsec_sha256_u64(ctx, (uint64_t)n);
  pulsec_sha256_update(ctx, s, n);
}

static inline void pulsec_sha256_put_be64(_array uint8_t *buf, size_t off, uint64_t v)
  _requires(off <= buf._length && buf._length - off >= 8)
  _ensures(buf._length == _old(buf._length))
  _ensures(buf[off + 0] == (uint8_t)(v / 72057594037927936ULL))
  _ensures(buf[off + 1] == (uint8_t)((v / 281474976710656ULL) % 256ULL))
  _ensures(buf[off + 2] == (uint8_t)((v / 1099511627776ULL) % 256ULL))
  _ensures(buf[off + 3] == (uint8_t)((v / 4294967296ULL) % 256ULL))
  _ensures(buf[off + 4] == (uint8_t)((v / 16777216ULL) % 256ULL))
  _ensures(buf[off + 5] == (uint8_t)((v / 65536ULL) % 256ULL))
  _ensures(buf[off + 6] == (uint8_t)((v / 256ULL) % 256ULL))
  _ensures(buf[off + 7] == (uint8_t)(v % 256ULL))
{
  buf[off + 0] = (uint8_t)(v / 72057594037927936ULL);
  buf[off + 1] = (uint8_t)((v / 281474976710656ULL) % 256ULL);
  buf[off + 2] = (uint8_t)((v / 1099511627776ULL) % 256ULL);
  buf[off + 3] = (uint8_t)((v / 4294967296ULL) % 256ULL);
  buf[off + 4] = (uint8_t)((v / 16777216ULL) % 256ULL);
  buf[off + 5] = (uint8_t)((v / 65536ULL) % 256ULL);
  buf[off + 6] = (uint8_t)((v / 256ULL) % 256ULL);
  buf[off + 7] = (uint8_t)(v % 256ULL);
}

static inline void pulsec_sha256_encode_digest(_array const uint32_t *state, _array uint8_t *out)
  _requires(state._length == 8 && out._length == 32)
  _ensures(out._length == 32)
{
  size_t i = 0;
  while (i < 8)
    _invariant(i <= 8 && state._length == 8 && out._length == 32)
    _decreases(8 - i)
  {
    uint32_t s = state[i];
    out[i * 4]     = (uint8_t)(s / 16777216u);
    out[i * 4 + 1] = (uint8_t)((s / 65536u) % 256u);
    out[i * 4 + 2] = (uint8_t)((s / 256u) % 256u);
    out[i * 4 + 3] = (uint8_t)(s % 256u);
    i++;
  }
}

static void pulsec_sha256_final(PulsecSha256 *ctx, uint8_t out[32]) {
  uint64_t total_bits = ctx->bitlen + (uint64_t)ctx->len * 8u;
  ctx->buf[ctx->len++] = 0x80u;
  if (ctx->len > 56) {
    memset(ctx->buf + ctx->len, 0, pulsec_sha256_pad_zeros(ctx->len));
    pulsec_sha256_transform(ctx, ctx->buf);
    ctx->len = 0;
    memset(ctx->buf, 0, 56);
  } else {
    memset(ctx->buf + ctx->len, 0, pulsec_sha256_pad_zeros(ctx->len));
  }
  pulsec_sha256_put_be64(ctx->buf, 56, total_bits);
  pulsec_sha256_transform(ctx, ctx->buf);
  pulsec_sha256_encode_digest(ctx->state, out);
}

static inline char pulsec_hex_digit(uint8_t nibble)
  _requires(nibble < 16)
  _ensures(nibble < 10 ==> return == (char)(48 + nibble))
  _ensures(nibble >= 10 ==> return == (char)(87 + nibble))
  _ensures((return >= '0' && return <= '9') || (return >= 'a' && return <= 'f'))
{
  return nibble < 10 ? (char)('0' + nibble) : (char)('a' + (nibble - 10));
}

static void pulsec_hex32(_array const uint8_t *hash, _array char *hex)
  _requires(hash._length == 32 && hex._length == 65)
  _ensures(hex._length == 65 && hex[64] == 0)
{
  size_t i = 0;
  while (i < 32)
    _invariant(i <= 32 && hash._length == 32 && hex._length == 65)
    _decreases(32 - i)
  {
    uint8_t b = hash[i];
    hex[i * 2] = pulsec_hex_digit((uint8_t)(b / 16u));
    hex[i * 2 + 1] = pulsec_hex_digit((uint8_t)(b % 16u));
    i++;
  }
  hex[64] = '\0';
}

/* Binary cache record layout:
   magic[8]      = "PLSCCH01"
   digest[32]    = SHA-256 of (key_digest[32] || header_fields || payload)
   status[4]     = little-endian int32 (0 or 1)
   independent[8]= little-endian uint64
   diag_count[8] = little-endian uint64
   payload_len[8]= little-endian uint64 (capped at 16 MiB)
   payload[payload_len] = exact stdout bytes */
enum { PULSEC_CACHE_HDR = 8 + 32 + 4 + 8 + 8 + 8, PULSEC_CACHE_MAX_PAYLOAD = 16 * 1024 * 1024 };

static inline bool pulsec_cache_header_valid(uint32_t st, uint64_t plen)
  _ensures(return == (st <= 1u && plen <= 16777216ULL))
{
  return st <= 1u && plen <= PULSEC_CACHE_MAX_PAYLOAD;
}

static inline void pulsec_put_u32(_array uint8_t *p, uint32_t v)
  _requires(p._length >= 4)
  _ensures(p._length == _old(p._length))
  _ensures(p[0] == (uint8_t)(v % 256u))
  _ensures(p[1] == (uint8_t)((v / 256u) % 256u))
  _ensures(p[2] == (uint8_t)((v / 65536u) % 256u))
  _ensures(p[3] == (uint8_t)(v / 16777216u))
{
  p[0] = (uint8_t)(v % 256u);
  p[1] = (uint8_t)((v / 256u) % 256u);
  p[2] = (uint8_t)((v / 65536u) % 256u);
  p[3] = (uint8_t)(v / 16777216u);
}
static inline uint32_t pulsec_get_u32(_array const uint8_t *p)
  _requires(p._length >= 4)
  _ensures(return == (uint32_t)p[0] + (uint32_t)p[1] * 256u +
                     (uint32_t)p[2] * 65536u + (uint32_t)p[3] * 16777216u)
{
  return (uint32_t)p[0] + (uint32_t)p[1] * 256u +
         (uint32_t)p[2] * 65536u + (uint32_t)p[3] * 16777216u;
}
static inline void pulsec_put_u64(_array uint8_t *p, uint64_t v)
  _requires(p._length >= 8)
  _ensures(p._length == _old(p._length))
  _ensures(p[0] == (uint8_t)(v % 256ULL))
  _ensures(p[1] == (uint8_t)((v / 256ULL) % 256ULL))
  _ensures(p[2] == (uint8_t)((v / 65536ULL) % 256ULL))
  _ensures(p[3] == (uint8_t)((v / 16777216ULL) % 256ULL))
  _ensures(p[4] == (uint8_t)((v / 4294967296ULL) % 256ULL))
  _ensures(p[5] == (uint8_t)((v / 1099511627776ULL) % 256ULL))
  _ensures(p[6] == (uint8_t)((v / 281474976710656ULL) % 256ULL))
  _ensures(p[7] == (uint8_t)(v / 72057594037927936ULL))
{
  p[0] = (uint8_t)(v % 256ULL);
  p[1] = (uint8_t)((v / 256ULL) % 256ULL);
  p[2] = (uint8_t)((v / 65536ULL) % 256ULL);
  p[3] = (uint8_t)((v / 16777216ULL) % 256ULL);
  p[4] = (uint8_t)((v / 4294967296ULL) % 256ULL);
  p[5] = (uint8_t)((v / 1099511627776ULL) % 256ULL);
  p[6] = (uint8_t)((v / 281474976710656ULL) % 256ULL);
  p[7] = (uint8_t)(v / 72057594037927936ULL);
}
static inline uint64_t pulsec_get_u64(_array const uint8_t *p)
  _requires(p._length >= 8)
  _ensures(return == (uint64_t)p[0] + (uint64_t)p[1] * 256ULL +
                     (uint64_t)p[2] * 65536ULL + (uint64_t)p[3] * 16777216ULL +
                     (uint64_t)p[4] * 4294967296ULL + (uint64_t)p[5] * 1099511627776ULL +
                     (uint64_t)p[6] * 281474976710656ULL + (uint64_t)p[7] * 72057594037927936ULL)
{
  return (uint64_t)p[0] + (uint64_t)p[1] * 256ULL +
         (uint64_t)p[2] * 65536ULL + (uint64_t)p[3] * 16777216ULL +
         (uint64_t)p[4] * 4294967296ULL + (uint64_t)p[5] * 1099511627776ULL +
         (uint64_t)p[6] * 281474976710656ULL + (uint64_t)p[7] * 72057594037927936ULL;
}

static void pulsec_mkdir_p(const char *dir) {
  if (!dir || !*dir) return;
  size_t n = strlen(dir);
  char *buf = (char *)malloc(n + 1);
  if (!buf) return;
  memcpy(buf, dir, n + 1);
  for (size_t i = 1; i < n; i++) {
    if (buf[i] == '/') {
      buf[i] = '\0';
      (void)mkdir(buf, 0700);
      buf[i] = '/';
    }
  }
  (void)mkdir(buf, 0700);
  free(buf);
}

static bool pulsec_cache_read(const char *cache_dir, const uint8_t key[32],
                              int *out_status, uint64_t *out_independent, uint64_t *out_diags,
                              char **out_payload, size_t *out_len) {
  char hex[65];
  pulsec_hex32(key, hex);
  size_t path_len = strlen(cache_dir) + 1 + 11 + 64 + 6 + 1;
  char *path = (char *)malloc(path_len);
  if (!path) return false;
  snprintf(path, path_len, "%s/pulsec-c-1-%s.cache", cache_dir, hex);
  FILE *fp = fopen(path, "rb");
  free(path);
  if (!fp) return false;

  uint8_t hdr[PULSEC_CACHE_HDR];
  if (fread(hdr, 1, PULSEC_CACHE_HDR, fp) != PULSEC_CACHE_HDR || memcmp(hdr, "PLSCCH01", 8) != 0) {
    fclose(fp);
    return false;
  }
  uint32_t st = pulsec_get_u32(hdr + 40);
  uint64_t indep = pulsec_get_u64(hdr + 44);
  uint64_t diags = pulsec_get_u64(hdr + 52);
  uint64_t plen = pulsec_get_u64(hdr + 60);
  if (!pulsec_cache_header_valid(st, plen)) {
    fclose(fp);
    return false;
  }
  char *payload = (char *)malloc((size_t)plen + 1);
  if (!payload) {
    fclose(fp);
    return false;
  }
  if (plen > 0 && fread(payload, 1, (size_t)plen, fp) != (size_t)plen) {
    free(payload);
    fclose(fp);
    return false;
  }
  int extra = fgetc(fp);
  fclose(fp);
  if (extra != EOF) {
    free(payload);
    return false;
  }
  payload[plen] = '\0';

  PulsecSha256 ctx;
  pulsec_sha256_init(&ctx);
  pulsec_sha256_update(&ctx, key, 32);
  pulsec_sha256_update(&ctx, hdr + 40, PULSEC_CACHE_HDR - 40);
  pulsec_sha256_update(&ctx, payload, (size_t)plen);
  uint8_t expected[32];
  pulsec_sha256_final(&ctx, expected);
  if (memcmp(expected, hdr + 8, 32) != 0) {
    free(payload);
    return false;
  }
  *out_status = (int)st;
  *out_independent = indep;
  *out_diags = diags;
  *out_payload = payload;
  *out_len = (size_t)plen;
  return true;
}

static inline bool pulsec_cache_write_valid(int status, size_t plen)
  _ensures(return == (status >= 0 && status <= 1 && plen <= 16777216))
{
  return status >= 0 && status <= 1 && plen <= PULSEC_CACHE_MAX_PAYLOAD;
}

static bool pulsec_cache_write(const char *cache_dir, const uint8_t key[32],
                               int status, uint64_t independent, uint64_t diags,
                               const char *payload, size_t plen) {
  if (!cache_dir || !*cache_dir || !pulsec_cache_write_valid(status, plen))
    return false;
  pulsec_mkdir_p(cache_dir);
  char hex[65];
  pulsec_hex32(key, hex);
  size_t base_len = strlen(cache_dir) + 1 + 11 + 64 + 32;
  char *final_path = (char *)malloc(base_len);
  char *tmp_path = (char *)malloc(base_len);
  if (!final_path || !tmp_path) {
    free(final_path);
    free(tmp_path);
    return false;
  }
  snprintf(final_path, base_len, "%s/pulsec-c-1-%s.cache", cache_dir, hex);
  snprintf(tmp_path, base_len, "%s/pulsec-c-1-%s.tmp.XXXXXX", cache_dir, hex);

  uint8_t hdr[PULSEC_CACHE_HDR];
  memcpy(hdr, "PLSCCH01", 8);
  pulsec_put_u32(hdr + 40, (uint32_t)status);
  pulsec_put_u64(hdr + 44, independent);
  pulsec_put_u64(hdr + 52, diags);
  pulsec_put_u64(hdr + 60, (uint64_t)plen);

  PulsecSha256 ctx;
  pulsec_sha256_init(&ctx);
  pulsec_sha256_update(&ctx, key, 32);
  pulsec_sha256_update(&ctx, hdr + 40, PULSEC_CACHE_HDR - 40);
  pulsec_sha256_update(&ctx, payload, plen);
  pulsec_sha256_final(&ctx, hdr + 8);

  int fd = mkstemp(tmp_path);
  if (fd < 0) {
    free(final_path);
    free(tmp_path);
    return false;
  }
  FILE *fp = fdopen(fd, "wb");
  if (!fp) {
    close(fd);
    (void)unlink(tmp_path);
    free(final_path);
    free(tmp_path);
    return false;
  }
  bool ok = fwrite(hdr, 1, PULSEC_CACHE_HDR, fp) == PULSEC_CACHE_HDR &&
            (plen == 0 || fwrite(payload, 1, plen, fp) == plen) &&
            fflush(fp) == 0 && !ferror(fp);
  if (fclose(fp) != 0) ok = false;
  if (ok && rename(tmp_path, final_path) != 0) ok = false;
  if (!ok) (void)unlink(tmp_path);
  free(final_path);
  free(tmp_path);
  return ok;
}
