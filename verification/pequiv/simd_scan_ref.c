#include <stdbool.h>
#include <stdint.h>

unsigned pequiv_tmt_simd_scan(const uint8_t *source, uint8_t delimiter, uint8_t extra) {
  for (unsigned i = 0; i < 16; i++) {
    uint8_t b = source[i];
    if (b == 13 || b == 10 || b == 226 || b == delimiter || b == extra) {
      return i;
    }
  }
  return 16U;
}

unsigned pequiv_tmt_comment_run(const uint8_t *source, bool newline) {
  for (unsigned i = 0; i < 16; i++) {
    uint8_t b = source[i];
    if (b == '*' && source[i + 1] == '/') {
      return i;
    }
    if (!newline && (b == 13 || b == 10 || b == 226)) {
      return i;
    }
  }
  return 16U;
}

bool pequiv_tmt_ascii_line_run(const uint8_t *source) {
  for (unsigned i = 0; i < 16; i++) {
    uint8_t b = source[i];
    if (b >= 128 || b == '\n' || b == '\r') {
      return false;
    }
  }
  return true;
}

unsigned pequiv_tmt_ascii_line_count(const uint8_t *source) {
  for (unsigned i = 0; i < 16; i++) {
    uint8_t b = source[i];
    if (b >= 128 || b == '\n' || b == '\r') {
      return i;
    }
  }
  return 16U;
}

unsigned pequiv_tmt_map_blank_count(const uint8_t *buf) {
  const uint8_t *from = buf;
  const uint8_t *to = buf + 16;
  for (unsigned i = 0; i < 16; i++) {
    uint8_t f = from[i];
    uint8_t t = to[i];
    if (f >= 128 || t != ' ' || f == '\n' || f == '\r') {
      return i;
    }
  }
  return 16U;
}
