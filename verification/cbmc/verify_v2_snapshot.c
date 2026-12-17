#include <assert.h>
#include <stdbool.h>
#include <stdint.h>

#include "v2-snapshot.h"

extern uint32_t nondet_uint32(void);
extern uint64_t nondet_uint64(void);

void proof_v2_snapshot_validator(void) {
  uint32_t magic = nondet_uint32();
  uint32_t endian = nondet_uint32();
  uint32_t version = nondet_uint32();
  uint32_t alignment = nondet_uint32();
  uint32_t size = nondet_uint32();
  uint32_t reserved = nondet_uint32();
  uint32_t header_size = nondet_uint32();
  uint32_t length = nondet_uint32();

  bool hdr_ok = pulsec_v2_validate_header(
    magic, endian, version, alignment, size, reserved, header_size, length
  );
  if (hdr_ok) {
    assert(magic == 0x324c5350U);
    assert(endian == 0x01020304U);
    assert(version == 1U);
    assert(alignment == 8U);
    assert(size == length);
    assert(reserved == 0U);
    assert(length >= header_size);
    assert(header_size > 0U);
  }

  uint32_t offsets[3];
  uint32_t counts[3];
  uint32_t strides[3];
  for (uint32_t i = 0U; i < 3U; i++) {
    offsets[i] = nondet_uint32();
    counts[i] = nondet_uint32();
    strides[i] = nondet_uint32();
  }
  uint32_t sec_count = nondet_uint32();
  if (sec_count <= 3U) {
    bool layout_ok = pulsec_v2_validate_layout(
      offsets, counts, strides, sec_count, header_size, length
    );
    if (layout_ok) {
      assert(header_size > 0U);
      assert(length >= header_size);
      if (sec_count > 0U) {
        assert((offsets[0] % 8U) == 0U);
        assert(offsets[0] >= header_size);
      }
    }
  }

  uint32_t s_cnt = nondet_uint32();
  uint32_t f_cnt = nondet_uint32();
  uint32_t g_cnt = nondet_uint32();
  uint32_t a_cnt = nondet_uint32();
  uint32_t n_cnt = nondet_uint32();
  uint32_t h_cnt = nondet_uint32();
  bool cnt_ok = pulsec_v2_validate_counts(s_cnt, f_cnt, g_cnt, a_cnt, n_cnt, h_cnt);
  if (cnt_ok) {
    assert(s_cnt > 0U);
    assert(f_cnt > 0U && f_cnt <= 128U);
    assert(g_cnt > 0U);
    assert(a_cnt == n_cnt);
    assert(h_cnt == n_cnt);
  }

  uint64_t lo = nondet_uint64();
  uint64_t hi = nondet_uint64();
  uint32_t id = nondet_uint32();
  bool has = pulsec_v2_mask128_contains(lo, hi, id);
  if (id >= 128U) {
    assert(!has);
  }
  assert(pulsec_v2_mask128_subset(lo, hi, lo, hi));
}
