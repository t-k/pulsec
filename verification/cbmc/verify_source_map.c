/*
 * CBMC proof harness for native/compiler/source-map.h
 *
 * Verifies against the actual header (no hand-transcribed copies):
 * 1. tmt_map_vlq_ptr: for every difference of two uint32_t coordinates
 *    (full 33-bit signed range [-4294967295, +4294967295]), emits 1..7 valid
 *    Base64 bytes and round-trips identically through an independent decoder.
 * 2. tmt_map_units: exact UTF-16 code unit count for all 256 byte values.
 * 3. tmt_map_terminator: bounded read and valid width (0..3) for arbitrary buffers.
 * 4. tmt_map_reserve: overflow safety, capacity postcondition, and state preservation on OOM.
 */
#define TMT_SCALAR_SCANS 1

#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>

#include "../../native/compiler/source-map.h"

extern uint32_t nondet_uint32(void);
extern uint8_t nondet_uint8(void);
extern size_t nondet_size_t(void);

static int decode_b64(char c) {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+') return 62;
  if (c == '/') return 63;
  return -1;
}

void proof_vlq_roundtrip(void) {
  uint32_t a = nondet_uint32();
  uint32_t b = nondet_uint32();
  int64_t diff = (int64_t)a - (int64_t)b;

  char buf[8];
  char *end = tmt_map_vlq_ptr(buf, diff);
  size_t n = (size_t)(end - buf);

  assert(n >= 1 && n <= 7);

  uint64_t bits = 0;
  unsigned shift = 0;
  for (size_t i = 0; i < n; i++) {
    int d = decode_b64(buf[i]);
    assert(d >= 0 && d < 64);
    bool cont = (d & 32) != 0;
    assert(cont == (i + 1 < n));
    bits |= (uint64_t)(d & 31) << shift;
    shift += 5;
  }

  int64_t decoded;
  if (bits & 1ULL) {
    decoded = -(int64_t)(bits >> 1);
  } else {
    decoded = (int64_t)(bits >> 1);
  }
  assert(decoded == diff);
}

void proof_utf16_units(void) {
  uint8_t byte = nondet_uint8();
  uint32_t u = tmt_map_units(byte);
  if ((byte & 0xC0u) == 0x80u) {
    assert(u == 0);
  } else if (byte >= 0xF0u) {
    assert(u == 2);
  } else {
    assert(u == 1);
  }
}

void proof_terminator_bounds(void) {
  uint8_t buf[4];
  buf[0] = nondet_uint8();
  buf[1] = nondet_uint8();
  buf[2] = nondet_uint8();
  buf[3] = nondet_uint8();

  size_t size = nondet_size_t();
  __CPROVER_assume(size >= 1 && size <= 4);
  size_t at = nondet_size_t();
  __CPROVER_assume(at < size);

  size_t w = tmt_map_terminator(buf, size, at);
  assert(w <= 3);
  assert(at + w <= size);
  if (buf[at] == '\n') assert(w == 1);
  if (buf[at] == '\r') {
    if (at + 1 < size && buf[at + 1] == '\n') assert(w == 2);
    else assert(w == 1);
  }
}

void proof_map_reserve(void) {
  tmt_map_writer map;
  size_t cap = nondet_size_t();
  __CPROVER_assume(cap >= 1 && cap <= 64);
  size_t len = nondet_size_t();
  __CPROVER_assume(len <= cap);

  map.text = malloc(cap);
  __CPROVER_assume(map.text != NULL);
  map.length = len;
  map.capacity = cap;

  size_t extra = nondet_size_t();
  __CPROVER_assume(extra <= 64 || extra >= SIZE_MAX - 64);

  bool ok = tmt_map_reserve(&map, extra);
  if (ok) {
    assert(map.capacity >= map.length);
    assert(map.capacity - map.length >= extra);
    assert(map.text != NULL);
  } else {
    assert(map.length == len);
    assert(map.capacity == cap);
    assert(map.text != NULL);
  }
  free(map.text);
}

int main(void) {
  proof_vlq_roundtrip();
  proof_utf16_units();
  proof_terminator_bounds();
  proof_map_reserve();
  return 0;
}
