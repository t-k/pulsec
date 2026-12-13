#include <stdbool.h>
#include <stdint.h>
#include "tmt_simd_scan.h"

unsigned pequiv_tmt_simd_scan(const uint8_t *source, uint8_t delimiter, uint8_t extra) {
  return tmt_simd_scan(source, delimiter, extra);
}

unsigned pequiv_tmt_comment_run(const uint8_t *source, bool newline) {
  return tmt_comment_run(source, newline);
}

bool pequiv_tmt_ascii_line_run(const uint8_t *source) {
  return tmt_ascii_line_run(source);
}

unsigned pequiv_tmt_ascii_line_count(const uint8_t *source) {
  return tmt_ascii_line_count(source);
}

unsigned pequiv_tmt_map_blank_count(const uint8_t *from, const uint8_t *to) {
  return tmt_map_blank_count(from, to);
}
