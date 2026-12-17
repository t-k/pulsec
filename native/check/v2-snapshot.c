#include "v2-snapshot.h"

#ifdef C2PULSE
extern bool PulsecV2Snapshot_validate_header(
  uint32_t magic,
  uint32_t endian,
  uint32_t version,
  uint32_t alignment,
  uint32_t size,
  uint32_t reserved,
  uint32_t header_size,
  uint32_t length
)
  _ensures(return == (
    magic == 0x324c5350U &&
    endian == 0x01020304U &&
    version == 1U &&
    alignment == 8U &&
    size == length &&
    reserved == 0U &&
    length >= header_size &&
    header_size > 0U
  ));

extern uint64_t PulsecV2Snapshot_validate_section_step(
  uint64_t cur_end,
  uint64_t total_length,
  uint32_t offset,
  uint32_t count,
  uint32_t stride
);

extern bool PulsecV2Snapshot_validate_counts(
  uint32_t strings_count,
  uint32_t files_count,
  uint32_t globals_count,
  uint32_t atoms_count,
  uint32_t nodes_count,
  uint32_t high_flags_count
)
  _ensures(return == (
    strings_count > 0U &&
    files_count > 0U &&
    files_count <= 128U &&
    globals_count > 0U &&
    atoms_count == nodes_count &&
    high_flags_count == nodes_count
  ));

extern bool PulsecV2Snapshot_mask128_contains(
  uint64_t lo,
  uint64_t hi,
  uint32_t id
)
  _ensures((id >= 128U ==> !return) &&
           (id < 64U ==> return == (((lo >> id) & 1ULL) != 0ULL)) &&
           (id >= 64U && id < 128U ==> return == (((hi >> (id - 64U)) & 1ULL) != 0ULL)));

extern bool PulsecV2Snapshot_mask128_subset(
  uint64_t sub_lo,
  uint64_t sub_hi,
  uint64_t sup_lo,
  uint64_t sup_hi
)
  _ensures(return == (((sub_lo & sup_lo) == sub_lo) && ((sub_hi & sup_hi) == sub_hi)));
#else
#include "PulsecV2Snapshot.h"
#endif

bool pulsec_v2_validate_header(
  uint32_t magic,
  uint32_t endian,
  uint32_t version,
  uint32_t alignment,
  uint32_t size,
  uint32_t reserved,
  uint32_t header_size,
  uint32_t length
)
  _ensures(return == (
    magic == 0x324c5350U &&
    endian == 0x01020304U &&
    version == 1U &&
    alignment == 8U &&
    size == length &&
    reserved == 0U &&
    length >= header_size &&
    header_size > 0U
  ))
{
  return PulsecV2Snapshot_validate_header(
    magic, endian, version, alignment, size, reserved, header_size, length
  );
}

bool pulsec_v2_validate_layout(
  _array const uint32_t *offsets,
  _array const uint32_t *counts,
  _array const uint32_t *strides,
  uint32_t section_count,
  uint32_t header_size,
  uint32_t total_length
)
  _requires(offsets._length >= section_count)
  _requires(counts._length >= section_count)
  _requires(strides._length >= section_count)
  _ensures((header_size == 0U || total_length < header_size) ==> !return)
  _ensures((header_size > 0U && total_length >= header_size && section_count == 0U) ==>
           (return == (header_size == total_length)))
{
  if (header_size == 0U || total_length < header_size) {
    return false;
  }
#ifndef C2PULSE
  if (section_count > 0U && (!offsets || !counts || !strides)) {
    return false;
  }
#endif
  uint64_t cur_end = (uint64_t)header_size;
  uint64_t total64 = (uint64_t)total_length;
  for (uint32_t i = 0U; i < section_count; i++)
    _invariant(_live(i) && i <= section_count)
    _invariant(offsets._length >= section_count && counts._length >= section_count && strides._length >= section_count)
    _invariant(total64 == (uint64_t)total_length)
    _invariant(i == 0U ==> cur_end == (uint64_t)header_size)
    _decreases(section_count - i)
  {
    cur_end = PulsecV2Snapshot_validate_section_step(
      cur_end, total64, offsets[i], counts[i], strides[i]
    );
    if (cur_end == 0ULL) {
      return false;
    }
  }
  return cur_end == total64;
}

bool pulsec_v2_validate_counts(
  uint32_t strings_count,
  uint32_t files_count,
  uint32_t globals_count,
  uint32_t atoms_count,
  uint32_t nodes_count,
  uint32_t high_flags_count
)
  _ensures(return == (
    strings_count > 0U &&
    files_count > 0U &&
    files_count <= 128U &&
    globals_count > 0U &&
    atoms_count == nodes_count &&
    high_flags_count == nodes_count
  ))
{
  return PulsecV2Snapshot_validate_counts(
    strings_count, files_count, globals_count, atoms_count, nodes_count, high_flags_count
  );
}

bool pulsec_v2_mask128_contains(uint64_t lo, uint64_t hi, uint32_t id)
  _ensures((id >= 128U ==> !return) &&
           (id < 64U ==> return == (((lo >> id) & 1ULL) != 0ULL)) &&
           (id >= 64U && id < 128U ==> return == (((hi >> (id - 64U)) & 1ULL) != 0ULL)))
{
  return PulsecV2Snapshot_mask128_contains(lo, hi, id);
}

bool pulsec_v2_mask128_subset(
  uint64_t sub_lo,
  uint64_t sub_hi,
  uint64_t sup_lo,
  uint64_t sup_hi
)
  _ensures(return == (((sub_lo & sup_lo) == sub_lo) && ((sub_hi & sup_hi) == sub_hi)))
{
  return PulsecV2Snapshot_mask128_subset(sub_lo, sub_hi, sup_lo, sup_hi);
}
