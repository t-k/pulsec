#ifndef TMT_CSS_H
#define TMT_CSS_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "pal.h"

static inline bool css_is_space(uint8_t ch)
  _ensures(return == (ch == 32 || ch == 9 || ch == 10 || ch == 12 || ch == 13))
{
  return ch == ' ' || ch == '\t' || ch == '\n' || ch == '\f' || ch == '\r';
}

static inline bool css_is_hex(uint8_t ch)
  _ensures(return == ((ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 70) || (ch >= 97 && ch <= 102)))
{
  return (ch >= '0' && ch <= '9') || (ch >= 'A' && ch <= 'F') || (ch >= 'a' && ch <= 'f');
}

static inline bool css_is_ident_start(uint8_t ch)
  _ensures(return == ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch == 95 || ch == 45 || ch >= 128))
{
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch == '_' || ch == '-' || ch >= 128;
}

static inline bool css_is_ident_cont(uint8_t ch)
  _ensures(return == ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch == 95 || ch == 45 || ch >= 128 || (ch >= 48 && ch <= 57)))
{
  return css_is_ident_start(ch) || (ch >= '0' && ch <= '9');
}

static inline size_t css_skip_ws(_array const uint8_t *buf, size_t len, size_t pos)
  _requires(buf._length >= len && pos <= len)
  _ensures(return >= pos && return <= len)
  _ensures(return < len ==> (buf[return] != 32 && buf[return] != 9 && buf[return] != 10 && buf[return] != 12 && buf[return] != 13))
{
  size_t i = pos;
  while (i < len)
    _invariant(_live(i))
    _invariant(pos <= i && i <= len)
    _decreases(len - i)
  {
    if (!css_is_space(buf[i])) return i;
    i++;
  }
  return i;
}

/* End of the string that starts at pos: after its closing quote, at an unescaped newline (a bad string), or len. */
static inline size_t css_scan_string(_array const uint8_t *buf, size_t len, size_t pos)
  _requires(buf._length >= len && pos <= len)
  _ensures(return >= pos && return <= len)
  _ensures(pos < len ==> return > pos)
  _ensures(return == len || buf[return - 1] == buf[pos] || buf[return] == 10 || buf[return] == 12 || buf[return] == 13)
{
  if (pos == len) return len;
  size_t i = pos + 1;
  while (i < len)
    _invariant(_live(i))
    _invariant(pos < i && i <= len)
    _decreases(len - i)
  {
    uint8_t c = buf[i];
    if (c == buf[pos]) return i + 1;
    if (c == 12 || c == 13) return i;
    // An unescaped CR has stopped the scan, so an LF after a CR belongs to an escaped CRLF.
    if (c == 10 && buf[i - 1] != 13) return i;
    if (c == 92 && len - i >= 2) {
      i += 2;
    } else {
      i++;
    }
  }
  return len;
}

static inline size_t css_scan_comment(_array const uint8_t *buf, size_t len, size_t pos)
  _requires(buf._length >= len && pos <= len)
  _ensures(return >= pos && return <= len)
  _ensures(return == len || (return >= 2 && buf[return - 2] == 42 && buf[return - 1] == 47))
{
  if (len - pos < 2) return len;
  size_t i = pos + 2;
  while (len - i >= 2)
    _invariant(_live(i))
    _invariant(pos < i && i <= len)
    _decreases(len - i)
  {
    if (buf[i] == '*' && buf[i + 1] == '/') return i + 2;
    i++;
  }
  return len;
}

/* End of the run of identifier bytes that starts at pos; callers copy or skip the run at once. */
static inline size_t css_scan_ident(_array const uint8_t *buf, size_t len, size_t pos)
  _requires(buf._length >= len && pos <= len)
  _ensures(return >= pos && return <= len)
  _ensures(_forall(size_t k, (pos <= k && k < return) ==> ((buf[k] >= 65 && buf[k] <= 90) || (buf[k] >= 97 && buf[k] <= 122) || buf[k] == 95 || buf[k] == 45 || buf[k] >= 128 || (buf[k] >= 48 && buf[k] <= 57))))
  _ensures(return < len ==> !((buf[return] >= 65 && buf[return] <= 90) || (buf[return] >= 97 && buf[return] <= 122) || buf[return] == 95 || buf[return] == 45 || buf[return] >= 128 || (buf[return] >= 48 && buf[return] <= 57)))
{
  size_t i = pos;
  while (i < len)
    _invariant(_live(i))
    _invariant(pos <= i && i <= len)
    _invariant(_forall(size_t k, (pos <= k && k < i) ==> ((buf[k] >= 65 && buf[k] <= 90) || (buf[k] >= 97 && buf[k] <= 122) || buf[k] == 95 || buf[k] == 45 || buf[k] >= 128 || (buf[k] >= 48 && buf[k] <= 57))))
    _decreases(len - i)
  {
    if (!css_is_ident_cont(buf[i])) return i;
    i++;
  }
  return i;
}

static inline bool css_can_shorten_hex6(_array const uint8_t *buf, size_t len, size_t pos)
  _requires(buf._length >= len && pos <= len)
  _ensures(return == (len - pos >= 7 && buf[pos] == 35 && buf[pos + 1] == buf[pos + 2] && buf[pos + 3] == buf[pos + 4] && buf[pos + 5] == buf[pos + 6] && ((buf[pos + 1] >= 48 && buf[pos + 1] <= 57) || (buf[pos + 1] >= 65 && buf[pos + 1] <= 70) || (buf[pos + 1] >= 97 && buf[pos + 1] <= 102)) && ((buf[pos + 3] >= 48 && buf[pos + 3] <= 57) || (buf[pos + 3] >= 65 && buf[pos + 3] <= 70) || (buf[pos + 3] >= 97 && buf[pos + 3] <= 102)) && ((buf[pos + 5] >= 48 && buf[pos + 5] <= 57) || (buf[pos + 5] >= 65 && buf[pos + 5] <= 70) || (buf[pos + 5] >= 97 && buf[pos + 5] <= 102))))
{
  if (len - pos < 7 || buf[pos] != '#') return false;
  return buf[pos + 1] == buf[pos + 2] && buf[pos + 3] == buf[pos + 4] && buf[pos + 5] == buf[pos + 6] &&
         css_is_hex(buf[pos + 1]) && css_is_hex(buf[pos + 3]) && css_is_hex(buf[pos + 5]);
}

/* Returned strings, including reader results, transfer ownership to the caller. */
char *tmt_css_parse(const char *, size_t);
char *tmt_css_minify(const char *, size_t, int);
char *tmt_css_bundle(char *, char *(*)(void *, const char *), void *, const char *, int);
#endif
