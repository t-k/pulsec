#pragma once
#include <stdio.h>
#include <stdbool.h>

/* Legacy output uses Unicode escapes for backspace and form feed. */
static inline void json_fragment(FILE *out, const char *s, bool short_controls) {
  for (; *s; s++) {
    unsigned char c = *s;
    if (c == '"' || c == '\\') {
      fputc('\\', out);
      fputc(c, out);
    } else if (short_controls && (c == '\b' || c == '\f'))
      fputs(c == '\b' ? "\\b" : "\\f", out);
    else if (c == '\n')
      fputs("\\n", out);
    else if (c == '\r')
      fputs("\\r", out);
    else if (c == '\t')
      fputs("\\t", out);
    else if (c < 32 || c == '<' || c == '>' || c == '&')
      fprintf(out, "\\u%04x", c);
    else if (c == 0xe2 && (unsigned char)s[1] == 0x80 && ((unsigned char)s[2] == 0xa8 || (unsigned char)s[2] == 0xa9)) {
      fprintf(out, "\\u202%d", s[2] & 15);
      s += 2;
    } else
      fputc(c, out);
  }
}
