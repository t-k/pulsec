#ifndef TMT_COMPILER_UTF8_H
#define TMT_COMPILER_UTF8_H

#include <stddef.h>
#include <stdint.h>

#include "pal.h"

/* Return the width of one well-formed UTF-8 scalar, or zero. */
static inline size_t tmt_utf8_step(_array const uint8_t *text, size_t size, size_t at)
  _requires(text._length == size && at < size)
  _ensures(return <= 4 && return <= size - at)
  _ensures(text[at] < 0x80 ==> return == 1)
  _ensures(return == 1 ==> text[at] < 0x80)
  _ensures(return == 2 ==> (text[at] >= 0xc2 && text[at] <= 0xdf && size - at >= 2))
  _ensures(return == 3 ==> size - at >= 3)
  _ensures(return == 4 ==> (text[at] >= 0xf0 && text[at] <= 0xf4 && size - at >= 4))
{
  const uint8_t lead = text[at];
  if (lead < 0x80) return 1;
  if (lead >= 0xc2 && lead <= 0xdf) {
    if (size - at < 2) return 0;
    const uint8_t s = text[at + 1];
    return (s >= 0x80 && s <= 0xbf) ? 2 : 0;
  }
  if ((lead & 0xf0) == 0xe0) {
    if (size - at < 3) return 0;
    const uint8_t s = text[at + 1];
    const uint8_t low = lead == 0xe0 ? 0xa0 : 0x80;
    const uint8_t high = lead == 0xed ? 0x9f : 0xbf;
    if (s < low || s > high) return 0;
    return ((text[at + 2] & 0xc0) == 0x80) ? 3 : 0;
  }
  if (lead >= 0xf0 && lead <= 0xf4) {
    if (size - at < 4) return 0;
    const uint8_t s = text[at + 1];
    const uint8_t low = lead == 0xf0 ? 0x90 : 0x80;
    const uint8_t high = lead == 0xf4 ? 0x8f : 0xbf;
    if (s < low || s > high) return 0;
    if ((text[at + 2] & 0xc0) != 0x80) return 0;
    return ((text[at + 3] & 0xc0) == 0x80) ? 4 : 0;
  }
  return 0;
}

#endif
