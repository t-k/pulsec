#include <stdbool.h>
#include <stdint.h>

#define inline inline __attribute__((always_inline))
#include "tmt_simd_scan.h"
#undef inline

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

unsigned pequiv_tmt_map_blank_count(const uint8_t *buf) {
  return tmt_map_blank_count(buf, buf + 16);
}

unsigned pequiv_tmt_map_word_count(const uint8_t *buf) {
  return tmt_map_word_count(buf, buf + 16);
}

unsigned pequiv_tmt_ident_run(const uint8_t *source) {
  return tmt_ident_run(source);
}

unsigned pequiv_tmt_template_run(const uint8_t *source) {
  return tmt_template_run(source);
}

unsigned pequiv_tmt_hspace_run(const uint8_t *source) {
  return tmt_hspace_run(source);
}

/* Pack (count, resulting has_nl) into a single uint32_t to prove both return value and side effect. */
uint32_t pequiv_tmt_space_run(const uint8_t *source, bool initial_nl) {
  bool nl = initial_nl;
  unsigned count = tmt_space_run(source, &nl);
  return ((uint32_t)count << 1) | (nl ? 1U : 0U);
}

bool pequiv_tmt_jsx_quote_run_plain(const uint8_t *source) {
  return tmt_jsx_quote_run(source, false);
}

bool pequiv_tmt_jsx_quote_run_decode(const uint8_t *source) {
  return tmt_jsx_quote_run(source, true);
}

bool pequiv_tmt_jsx_text_run(const uint8_t *source) {
  return tmt_jsx_text_run(source);
}

bool pequiv_tmt_erase_type_run(uint8_t *output, const uint8_t *source) {
  return tmt_erase_type_run(output, source);
}
