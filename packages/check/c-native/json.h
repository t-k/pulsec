#pragma once
#include <stdio.h>
#include <stdbool.h>
#include <stdint.h>
#include "pal.h"

enum {
  JSON_ESC_NONE = 0,
  JSON_ESC_BSLASH = 1,
  JSON_ESC_B = 2,
  JSON_ESC_F = 3,
  JSON_ESC_N = 4,
  JSON_ESC_R = 5,
  JSON_ESC_T = 6,
  JSON_ESC_UNICODE = 7
};

static inline uint32_t json_escape_kind(uint8_t c, bool short_controls)
  _ensures(return <= 7u)
  _ensures((c == 34 || c == 92) ==> return == 1u)
  _ensures((short_controls && c == 8) ==> return == 2u)
  _ensures((short_controls && c == 12) ==> return == 3u)
  _ensures((c == 10) ==> return == 4u)
  _ensures((c == 13) ==> return == 5u)
  _ensures((c == 9) ==> return == 6u)
  _ensures((c == 60 || c == 62 || c == 38) ==> return == 7u)
  _ensures((c >= 32 && c != 34 && c != 92 && c != 60 && c != 62 && c != 38) ==> return == 0u)
{
  if (c == '"' || c == '\\') return JSON_ESC_BSLASH;
  if (short_controls && c == '\b') return JSON_ESC_B;
  if (short_controls && c == '\f') return JSON_ESC_F;
  if (c == '\n') return JSON_ESC_N;
  if (c == '\r') return JSON_ESC_R;
  if (c == '\t') return JSON_ESC_T;
  if (c < 32 || c == '<' || c == '>' || c == '&') return JSON_ESC_UNICODE;
  return JSON_ESC_NONE;
}

static inline bool json_is_line_sep_bytes(uint8_t b0, uint8_t b1, uint8_t b2)
  _ensures(return == (b0 == 0xe2 && b1 == 0x80 && (b2 == 0xa8 || b2 == 0xa9)))
{
  return b0 == 0xe2 && b1 == 0x80 && (b2 == 0xa8 || b2 == 0xa9);
}

static inline uint32_t json_line_sep_digit(uint8_t b2)
  _requires(b2 == 0xa8 || b2 == 0xa9)
  _ensures(b2 == 0xa8 ==> return == 8u)
  _ensures(b2 == 0xa9 ==> return == 9u)
  _ensures(return == 8u || return == 9u)
{
  return b2 == 0xa8 ? 8u : 9u;
}

/* Legacy output uses Unicode escapes for backspace and form feed. */
static inline void json_fragment(FILE *out, const char *s, bool short_controls) {
  for (; *s; s++) {
    unsigned char c = *s;
    uint32_t kind = json_escape_kind(c, short_controls);
    if (kind == JSON_ESC_BSLASH) {
      fputc('\\', out);
      fputc(c, out);
    } else if (kind == JSON_ESC_B)
      fputs("\\b", out);
    else if (kind == JSON_ESC_F)
      fputs("\\f", out);
    else if (kind == JSON_ESC_N)
      fputs("\\n", out);
    else if (kind == JSON_ESC_R)
      fputs("\\r", out);
    else if (kind == JSON_ESC_T)
      fputs("\\t", out);
    else if (kind == JSON_ESC_UNICODE)
      fprintf(out, "\\u%04x", c);
    else if (c == 0xe2 && s[1] != '\0' && json_is_line_sep_bytes(c, (unsigned char)s[1], (unsigned char)s[2])) {
      fprintf(out, "\\u202%u", json_line_sep_digit((unsigned char)s[2]));
      s += 2;
    } else
      fputc(c, out);
  }
}
