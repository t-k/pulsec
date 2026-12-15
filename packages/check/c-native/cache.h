#pragma once
/* Content-addressed persistent result cache for `--cache-dir` (Phase 3).
   Pure C11 + POSIX atomic write/rename with embedded SHA-256 (zero external libs). */
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

typedef struct {
  uint32_t state[8];
  uint64_t bitlen;
  uint8_t buf[64];
  size_t len;
} PulsecSha256;

static inline uint32_t pulsec_rotr32(uint32_t x, unsigned n) {
  return (x >> n) | (x << (32u - n));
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
  for (int i = 0; i < 16; i++) {
    w[i] = ((uint32_t)block[i * 4] << 24) | ((uint32_t)block[i * 4 + 1] << 16) |
           ((uint32_t)block[i * 4 + 2] << 8) | (uint32_t)block[i * 4 + 3];
  }
  for (int i = 16; i < 64; i++) {
    uint32_t s0 = pulsec_rotr32(w[i - 15], 7) ^ pulsec_rotr32(w[i - 15], 18) ^ (w[i - 15] >> 3);
    uint32_t s1 = pulsec_rotr32(w[i - 2], 17) ^ pulsec_rotr32(w[i - 2], 19) ^ (w[i - 2] >> 10);
    w[i] = w[i - 16] + s0 + w[i - 7] + s1;
  }
  uint32_t a = ctx->state[0], b = ctx->state[1], c = ctx->state[2], d = ctx->state[3];
  uint32_t e = ctx->state[4], f = ctx->state[5], g = ctx->state[6], h = ctx->state[7];
  for (int i = 0; i < 64; i++) {
    uint32_t S1 = pulsec_rotr32(e, 6) ^ pulsec_rotr32(e, 11) ^ pulsec_rotr32(e, 25);
    uint32_t ch = (e & f) ^ ((~e) & g);
    uint32_t temp1 = h + S1 + ch + k[i] + w[i];
    uint32_t S0 = pulsec_rotr32(a, 2) ^ pulsec_rotr32(a, 13) ^ pulsec_rotr32(a, 22);
    uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
    uint32_t temp2 = S0 + maj;
    h = g; g = f; f = e; e = d + temp1;
    d = c; c = b; b = a; a = temp1 + temp2;
  }
  ctx->state[0] += a; ctx->state[1] += b; ctx->state[2] += c; ctx->state[3] += d;
  ctx->state[4] += e; ctx->state[5] += f; ctx->state[6] += g; ctx->state[7] += h;
}

static void pulsec_sha256_init(PulsecSha256 *ctx) {
  ctx->state[0] = 0x6a09e667u; ctx->state[1] = 0xbb67ae85u;
  ctx->state[2] = 0x3c6ef372u; ctx->state[3] = 0xa54ff53au;
  ctx->state[4] = 0x510e527fu; ctx->state[5] = 0x9b05688cu;
  ctx->state[6] = 0x1f83d9abu; ctx->state[7] = 0x5be0cd19u;
  ctx->bitlen = 0;
  ctx->len = 0;
}

static void pulsec_sha256_update(PulsecSha256 *ctx, const void *data, size_t n) {
  const uint8_t *p = (const uint8_t *)data;
  while (n > 0) {
    size_t take = 64 - ctx->len;
    if (take > n) take = n;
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

static void pulsec_sha256_u64(PulsecSha256 *ctx, uint64_t v) {
  uint8_t b[8];
  for (int i = 0; i < 8; i++) b[i] = (uint8_t)(v >> (i * 8));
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

static void pulsec_sha256_final(PulsecSha256 *ctx, uint8_t out[32]) {
  uint64_t total_bits = ctx->bitlen + (uint64_t)ctx->len * 8u;
  ctx->buf[ctx->len++] = 0x80u;
  if (ctx->len > 56) {
    memset(ctx->buf + ctx->len, 0, 64 - ctx->len);
    pulsec_sha256_transform(ctx, ctx->buf);
    ctx->len = 0;
  }
  memset(ctx->buf + ctx->len, 0, 56 - ctx->len);
  for (int i = 0; i < 8; i++)
    ctx->buf[56 + i] = (uint8_t)(total_bits >> (56 - i * 8));
  pulsec_sha256_transform(ctx, ctx->buf);
  for (int i = 0; i < 8; i++) {
    out[i * 4]     = (uint8_t)(ctx->state[i] >> 24);
    out[i * 4 + 1] = (uint8_t)(ctx->state[i] >> 16);
    out[i * 4 + 2] = (uint8_t)(ctx->state[i] >> 8);
    out[i * 4 + 3] = (uint8_t)(ctx->state[i]);
  }
}

static void pulsec_hex32(const uint8_t hash[32], char hex[65]) {
  static const char digits[] = "0123456789abcdef";
  for (int i = 0; i < 32; i++) {
    hex[i * 2]     = digits[hash[i] >> 4];
    hex[i * 2 + 1] = digits[hash[i] & 0xf];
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

static inline void pulsec_put_u32(uint8_t *p, uint32_t v) {
  p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); p[2] = (uint8_t)(v >> 16); p[3] = (uint8_t)(v >> 24);
}
static inline uint32_t pulsec_get_u32(const uint8_t *p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}
static inline void pulsec_put_u64(uint8_t *p, uint64_t v) {
  for (int i = 0; i < 8; i++) p[i] = (uint8_t)(v >> (i * 8));
}
static inline uint64_t pulsec_get_u64(const uint8_t *p) {
  uint64_t v = 0;
  for (int i = 0; i < 8; i++) v |= (uint64_t)p[i] << (i * 8);
  return v;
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
  if (st > 1u || plen > PULSEC_CACHE_MAX_PAYLOAD) {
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

static bool pulsec_cache_write(const char *cache_dir, const uint8_t key[32],
                               int status, uint64_t independent, uint64_t diags,
                               const char *payload, size_t plen) {
  if (!cache_dir || !*cache_dir || status < 0 || status > 1 || plen > PULSEC_CACHE_MAX_PAYLOAD)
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
