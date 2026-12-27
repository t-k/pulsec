#ifndef JS_LEX_COMMON_H
#define JS_LEX_COMMON_H

#include "pal.h"
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

static inline bool js_is_ascii_hspace(uint8_t c)
  _ensures(return == (c == 32 || c == 9 || c == 11 || c == 12))
{
  return c == ' ' || c == '\t' || c == '\v' || c == '\f';
}

static inline bool js_is_ascii_nl(uint8_t c)
  _ensures(return == (c == 10 || c == 13))
{
  return c == '\n' || c == '\r';
}

static inline bool js_is_ascii_ws(uint8_t c)
  _ensures(return == (c == 32 || (c >= 9 && c <= 13)))
{
  return js_is_ascii_hspace(c) || js_is_ascii_nl(c);
}

/* PAL permits a null base for empty arrays. Establish non-nullness at
 * callers that already know the input contains at least one byte. */
#define JS_LEX_NONNULL(base) \
  _ghost_stmt(Pulse.Lib.C.Palow.Array.array_pts_to_not_null uint8_t_repr 1 (FStar.SizeT.v uint8_t_alignof) $(base))

/* Check remaining bytes before adding offsets, even at SIZE_MAX. */
static inline bool js_is_utf8_ls_ps(_array const uint8_t *src, size_t pos, size_t len)
  _requires(src != NULL && pos <= len && src._length >= len)
  _ensures(return == (len - pos >= 3U && src[pos] == 0xE2U && src[pos + 1U] == 0x80U &&
                      (src[pos + 2U] == 0xA8U || src[pos + 2U] == 0xA9U)))
{
  return len - pos >= 3U && src[pos] == 0xE2U && src[pos + 1U] == 0x80U &&
         (src[pos + 2U] == 0xA8U || src[pos + 2U] == 0xA9U);
}

static inline bool js_is_utf8_nbsp(_array const uint8_t *src, size_t pos, size_t len)
  _requires(src != NULL && pos <= len && src._length >= len)
  _ensures(return == (len - pos >= 2U && src[pos] == 0xC2U && src[pos + 1U] == 0xA0U))
{
  return len - pos >= 2U && src[pos] == 0xC2U && src[pos + 1U] == 0xA0U;
}

static inline bool js_is_utf8_bom(_array const uint8_t *src, size_t pos, size_t len)
  _requires(src != NULL && pos <= len && src._length >= len)
  _ensures(return == (len - pos >= 3U && src[pos] == 0xEFU && src[pos + 1U] == 0xBBU && src[pos + 2U] == 0xBFU))
{
  return len - pos >= 3U && src[pos] == 0xEFU && src[pos + 1U] == 0xBBU && src[pos + 2U] == 0xBFU;
}

/* ECMAScript WhiteSpace and LineTerminator, measured in UTF-8 bytes. */
static inline uint32_t js_utf8_ws_len(_array const uint8_t *src, size_t pos, size_t len)
  _requires(src != NULL && pos <= len && src._length >= len)
  _ensures(return <= 3U && pos + return <= len)
  _ensures((return == 1U) == (pos < len && (src[pos] == 32 || (src[pos] >= 9 && src[pos] <= 13))))
  _ensures((return == 2U) == (len - pos >= 2U && src[pos] == 0xC2U && src[pos + 1U] == 0xA0U))
  _ensures((return == 3U) == (len - pos >= 3U && (
    (src[pos] == 0xEFU && src[pos + 1U] == 0xBBU && src[pos + 2U] == 0xBFU) ||
    (src[pos] == 0xE1U && src[pos + 1U] == 0x9AU && src[pos + 2U] == 0x80U) ||
    (src[pos] == 0xE2U && src[pos + 1U] == 0x80U && ((src[pos + 2U] >= 0x80U && src[pos + 2U] <= 0x8AU) ||
      src[pos + 2U] == 0xA8U || src[pos + 2U] == 0xA9U || src[pos + 2U] == 0xAFU)) ||
    (src[pos] == 0xE2U && src[pos + 1U] == 0x81U && src[pos + 2U] == 0x9FU) ||
    (src[pos] == 0xE3U && src[pos + 1U] == 0x80U && src[pos + 2U] == 0x80U))))
{
  if (pos >= len) return 0U;
  uint8_t c = src[pos];
  if (c < 0x80U) return js_is_ascii_ws(c) ? 1U : 0U;
  if (js_is_utf8_nbsp(src, pos, len)) return 2U;
  if (len - pos < 3U) return 0U;
  if (js_is_utf8_bom(src, pos, len) || js_is_utf8_ls_ps(src, pos, len)) return 3U;
  uint8_t b1 = src[pos + 1U], b2 = src[pos + 2U];
  if (c == 0xE1U && b1 == 0x9AU && b2 == 0x80U) return 3U;
  if (c == 0xE2U && b1 == 0x80U && ((b2 >= 0x80U && b2 <= 0x8AU) || b2 == 0xAFU)) return 3U;
  if (c == 0xE2U && b1 == 0x81U && b2 == 0x9FU) return 3U;
  if (c == 0xE3U && b1 == 0x80U && b2 == 0x80U) return 3U;
  return 0U;
}

#endif
