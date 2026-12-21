#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "pal.h"
#define LIMIT (512u << 20)
static uint32_t next_block(uint32_t base, uint32_t n, uint32_t limit)
  _ensures(return == 0U || (return <= limit && return % 16U == 0U && return >= base && return - base >= 16U && return - base - 16U >= n))
  _ensures(base <= (limit / 16U) * 16U && (limit / 16U) * 16U - base >= 16U && (limit / 16U) * 16U - base - 16U >= n ==> return != 0U)
{
  uint32_t bound = (limit / 16U) * 16U;
  if (base > bound || bound - base < 16U || n > bound - base - 16U)
    return 0;
  return ((base + n + 15U) / 16U + 1U) * 16U;
}
#ifdef __CPROVER
uint32_t nondet_uint(void);
int main(void) {
  uint32_t b = nondet_uint(), n = nondet_uint(), limit = nondet_uint();
  uint32_t e = next_block(b, n, limit);
  uint64_t rounded = ((uint64_t)b + n + 31) / 16 * 16;
  __CPROVER_assert(e == (rounded <= limit ? rounded : 0), "aligned and bounded");
}
#elif defined(__wasm__)
extern char __heap_base;
static uintptr_t cursor;
int wasm_oom;
void wasm_reset(void) {
  wasm_oom = 0;
  cursor = ((uintptr_t)(void *)&__heap_base + 15u) & ~(uintptr_t)15u;
}
void *malloc(size_t n) {
  if (!cursor)
    wasm_reset();
  uint32_t end = next_block(cursor, n, LIMIT);
  if (!end) {
    wasm_oom = 1;
    return NULL;
  }
  uint32_t pages = (end + 65535) / 65536, have = __builtin_wasm_memory_size(0);
  if (pages > have && __builtin_wasm_memory_grow(0, pages - have) == (size_t)-1) {
    wasm_oom = 1;
    return NULL;
  }
  size_t *p = (size_t *)(uintptr_t)cursor;
  *p = n;
  cursor = end;
  return p + 4;
}
void *wasm_alloc(size_t n) { return malloc(n); }
void free(void *p) { (void)p; }
void *calloc(size_t n, size_t s) {
  if (s && n > SIZE_MAX / s) {
    wasm_oom = 1;
    return NULL;
  }
  void *p = malloc(n * s);
  return p ? memset(p, 0, n * s) : NULL;
}
void *realloc(void *p, size_t n) {
  void *r = malloc(n);
  if (p && r) {
    size_t old = ((size_t *)p)[-4];
    memcpy(r, p, old < n ? old : n);
  }
  return r;
}
#endif
#ifdef __wasm__
void *memset(void *p, int c, size_t n) {
  unsigned char *d = p;
  while (n--)
    *d++ = c;
  return p;
}
void *memcpy(void *p, const void *q, size_t n) {
  unsigned char *d = p;
  const unsigned char *s = q;
  while (n--)
    *d++ = *s++;
  return p;
}
void *memmove(void *p, const void *q, size_t n) {
  if ((uintptr_t)p <= (uintptr_t)q)
    return memcpy(p, q, n);
  while (n) {
    --n;
    ((char *)p)[n] = ((const char *)q)[n];
  }
  return p;
}
void *memchr(const void *p, int c, size_t n) {
  const unsigned char *s = p;
  while (n--) {
    if (*s == (unsigned char)c)
      return (void *)s;
    s++;
  }
  return NULL;
}
int memcmp(const void *p, const void *q, size_t n) {
  const unsigned char *a = p, *b = q;
  while (n--) {
    int d = *a++ - *b++;
    if (d)
      return d;
  }
  return 0;
}
size_t strlen(const char *s) {
  size_t n = 0;
  while (s[n])
    n++;
  return n;
}
int strncmp(const char *a, const char *b, size_t n) {
  while (n--) {
    int d = (unsigned char)*a - (unsigned char)*b;
    if (d || !*a)
      return d;
    a++;
    b++;
  }
  return 0;
}
int strcmp(const char *a, const char *b) { return strncmp(a, b, SIZE_MAX); }
char *strchr(const char *s, int c) {
  while (*s && *s != (char)c)
    s++;
  return *s == (char)c ? (char *)s : NULL;
}
size_t strspn(const char *s, const char *set) {
  size_t n = 0;
  while (s[n] && strchr(set, s[n]))
    n++;
  return n;
}
size_t strcspn(const char *s, const char *set) {
  size_t n = 0;
  while (s[n] && !strchr(set, s[n]))
    n++;
  return n;
}
// The compiler only formats signed decimal enum values.
int snprintf(char *s, size_t n, const char *fmt, ...) {
  if (strcmp(fmt, "%lld"))
    return -1;
  va_list ap;
  va_start(ap, fmt);
  long long v = va_arg(ap, long long);
  va_end(ap);
  unsigned long long u = v < 0 ? 0ULL - v : (unsigned long long)v;
  char tmp[21];
  int k = 0;
  do {
    tmp[k++] = '0' + u % 10;
    u /= 10;
  } while (u);
  if (v < 0)
    tmp[k++] = '-';
  if (n) {
    size_t i = 0;
    while (i + 1 < n && i < (size_t)k) {
      s[i] = tmp[k - i - 1];
      i++;
    }
    s[i] = 0;
  }
  return k;
}

// Compiler runtime for checked integer arithmetic.
typedef unsigned __int128 PulsecInt128;
PulsecInt128 __multi3(PulsecInt128 a, PulsecInt128 b) {
  PulsecInt128 result = 0;
  while (b) {
    if (b & 1)
      result += a;
    a <<= 1;
    b >>= 1;
  }
  return result;
}
void qsort(void *p, size_t count, size_t width,
           int (*cmp)(const void *, const void *)) {
  unsigned char *data = p;
  for (size_t i = 1; i < count; i++) {
    for (size_t j = i; j > 0; j--) {
      unsigned char *b = data + j * width, *a = b - width;
      if (cmp(a, b) <= 0)
        break;
      for (size_t k = 0; k < width; k++) {
        unsigned char t = a[k];
        a[k] = b[k];
        b[k] = t;
      }
    }
  }
}
#endif
