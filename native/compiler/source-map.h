#ifndef TMT_SOURCE_MAP_H
#define TMT_SOURCE_MAP_H

/*
 * Source map mappings for a projection. A projection has the length of its source, and each byte
 * either equals the source byte or is a space, a semicolon or a parenthesis written over erased
 * syntax. An erased scalar of several bytes becomes white space of the same UTF-8 and UTF-16
 * width. Output byte i therefore comes from source byte i. Line terminators are kept, so both
 * sides agree on lines. Columns are UTF-16 code units, counted for each side from its own bytes.
 */
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "pal.h"
#include "lowering.h"
#include "tmt_simd_scan.h"

/* Map code runs only when a map is requested. Keeping it out of line keeps it off the pages a default compile touches,
 * while avoiding `cold` so the compiler still optimizes its inner loops for throughput. */
#if defined(__GNUC__) || defined(__clang__)
#define TMT_MAP_COLD __attribute__((noinline, unused))
#else
#define TMT_MAP_COLD
#endif

typedef struct {
  char *text;
  size_t length, capacity;
} tmt_map_writer;

static inline bool tmt_map_next_capacity(size_t length, size_t capacity, size_t extra, size_t max_size, _out size_t *out_cap)
  _requires(length <= capacity && capacity <= max_size)
  _ensures(return == (extra <= max_size - length))
  _ensures(return ==> (*out_cap >= length + extra && *out_cap <= max_size))
{
  if (extra > max_size - length) {
    *out_cap = capacity;
    return false;
  }
  const size_t need = length + extra;
  size_t grown = (capacity <= max_size / 2) ? (capacity * 2) : need;
  if (grown < need) grown = need;
  *out_cap = grown;
  return true;
}

static inline bool tmt_map_reserve(tmt_map_writer *map, size_t extra) {
  if (map->capacity - map->length >= extra) return true;
  size_t capacity = 0;
  if (!tmt_map_next_capacity(map->length, map->capacity, extra, SIZE_MAX, &capacity)) return false;
  char *grown = realloc(map->text, capacity);
  if (!grown) return false;
  map->text = grown;
  map->capacity = capacity;
  return true;
}

static inline uint64_t tmt_map_vlq_zigzag(int64_t value)
  _requires(value >= -4294967295LL && value <= 4294967295LL)
  _ensures(return <= 8589934591ULL)
  _ensures((value >= 0) ==> (return == (uint64_t)value * 2ULL && return % 2ULL == 0ULL))
  _ensures((value < 0) ==> (return == ((uint64_t)(-(value + 1)) + 1ULL) * 2ULL + 1ULL && return % 2ULL == 1ULL))
{
  if (value < 0) {
    return ((uint64_t)(-(value + 1)) + 1ULL) * 2ULL + 1ULL;
  }
  return (uint64_t)value * 2ULL;
}

/* Encodes a zigzagged VLQ value (<= 2^33 - 1) into 1..7 6-bit base64 digit indices in `out`. */
static inline uint32_t tmt_map_vlq_encode_digits(uint64_t bits, _array uint8_t *out)
  _requires(bits <= 8589934591ULL && out._length >= 7U)
  _ensures(return >= 1U && return <= 7U)
  _ensures(bits < 32ULL ==> (return == 1U && out[0] == (uint8_t)bits && out[0] < 32U))
  _ensures(out[return - 1U] < 32U)
  _ensures(_forall(uint32_t j, j < return ==> out[j] < 64U))
  _ensures(_forall(uint32_t j, j < return - 1U ==> out[j] >= 32U))
{
  if (bits < 32ULL) {
    out[0] = (uint8_t)bits;
    return 1U;
  }
  uint32_t n = 0U;
  uint64_t rem = bits;
  while (rem >= 32ULL)
    _invariant(_live(n) && _live(rem))
    _invariant(n <= 6U && out._length >= 7U)
    _invariant(n == 0U ==> rem <= 8589934591ULL)
    _invariant(n == 1U ==> rem <= 268435455ULL)
    _invariant(n == 2U ==> rem <= 8388607ULL)
    _invariant(n == 3U ==> rem <= 262143ULL)
    _invariant(n == 4U ==> rem <= 8191ULL)
    _invariant(n == 5U ==> rem <= 255ULL)
    _invariant(n == 6U ==> rem <= 7ULL)
    _invariant(_forall(uint32_t j, j < n ==> (out[j] >= 32U && out[j] < 64U)))
    _decreases(6U - n)
  {
    const uint8_t digit = (uint8_t)((rem % 32ULL) + 32ULL);
    rem = rem / 32ULL;
    out[n] = digit;
    n++;
  }
  out[n] = (uint8_t)rem;
  return n + 1U;
}

/* The caller reserves seven bytes; `value` is a difference of uint32_t coordinates (at most 7 VLQ bytes). */
static inline char *tmt_map_vlq_ptr(char *p, int64_t value) {
  static const char digits[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const uint64_t bits = tmt_map_vlq_zigzag(value);
  if (__builtin_expect(bits < 32ULL, 1)) {
    *p++ = digits[bits];
    return p;
  }
  uint8_t encoded[7];
  const uint32_t count = tmt_map_vlq_encode_digits(bits, encoded);
  for (uint32_t i = 0; i < count; i++) {
    *p++ = digits[encoded[i]];
  }
  return p;
}

static inline void tmt_map_vlq(tmt_map_writer *map, int64_t value) {
  map->length = (size_t)(tmt_map_vlq_ptr(map->text + map->length, value) - map->text);
}

static inline bool tmt_map_word(uint8_t byte)
  _ensures(return == ((byte >= 97 && byte <= 122) || (byte >= 65 && byte <= 90) || (byte >= 48 && byte <= 57) || byte == 95 || byte == 36 || byte >= 128))
{
  return (byte >= 'a' && byte <= 'z') || (byte >= 'A' && byte <= 'Z') || (byte >= '0' && byte <= '9') || byte == '_' || byte == '$' || byte >= 0x80;
}

static inline bool tmt_map_blank(uint8_t byte)
  _ensures(return == (byte == 32 || byte == 9 || byte == 11 || byte == 12))
{
  return byte == ' ' || byte == '\t' || byte == '\v' || byte == '\f';
}

/* UTF-16 code units begun by a UTF-8 byte: none for a continuation byte, two for a four-byte lead. */
static inline uint32_t tmt_map_units(uint8_t byte)
  _ensures(return == 0 || return == 1 || return == 2)
  _ensures(((byte & 0xC0) == 0x80) ==> return == 0)
  _ensures((((byte & 0xC0) != 0x80) && byte >= 0xF0) ==> return == 2)
  _ensures((((byte & 0xC0) != 0x80) && byte < 0xF0) ==> return == 1)
{
  return (byte & 0xC0) == 0x80 ? 0 : byte >= 0xF0 ? 2 : 1;
}

typedef struct {
  uint32_t offset, line, column;
} tmt_map_point;

typedef struct {
  tmt_map_point at;
  /* marks[k] is the first position at or after byte k * 4096, so a copy of earlier text is found without a rescan. */
  tmt_map_point *marks;
  size_t count, capacity;
} tmt_map_source;

static inline size_t tmt_map_mark_next_cap(size_t capacity, size_t max_cap)
  _requires(capacity <= max_cap / 2 && max_cap >= 64)
  _ensures(return >= 64 && return > capacity && return <= max_cap)
{
  (void)max_cap;
  return (capacity < 32) ? 64 : (capacity * 2);
}

static inline size_t tmt_map_mark_slot(size_t count, uint32_t target)
  _requires(count >= 1)
  _ensures(return < count && return <= (size_t)(target / 4096U))
{
  size_t index = (size_t)(target / 4096U);
  if (index >= count) index = count - 1;
  return index;
}

static inline size_t tmt_map_select_mark_slot(_array const tmt_map_point *marks, size_t count, uint32_t target)
  _requires(marks._length == count && count >= 1U)
  _ensures(return < count && return <= (size_t)(target / 4096U))
  _ensures(return == 0U || marks[return].offset <= target || (return + 1U < count && marks[return + 1U].offset > target))
{
  size_t index = tmt_map_mark_slot(count, target);
  if (index > 0U && marks[index].offset > target) index--;
  return index;
}

static inline bool tmt_map_mark(tmt_map_source *cursor) {
  if ((cursor->at.offset >> 12) < cursor->count) return true;
  if (cursor->count == cursor->capacity) {
    const size_t max_cap = SIZE_MAX / sizeof(tmt_map_point);
    if (cursor->capacity > max_cap / 2) return false;
    const size_t capacity = tmt_map_mark_next_cap(cursor->capacity, max_cap);
    tmt_map_point *grown = realloc(cursor->marks, capacity * sizeof(*grown));
    if (!grown) return false;
    cursor->marks = grown;
    cursor->capacity = capacity;
  }
  cursor->marks[cursor->count++] = cursor->at;
  return true;
}

/* The width of the line terminator at a position, or zero. CRLF is one terminator. */
static inline size_t tmt_map_terminator(_array const uint8_t *text, size_t size, size_t at)
  _requires(text._length == size && at < size)
  _ensures(return <= 3 && return <= size - at)
  _ensures(text[at] == 10 ==> return == 1)
  _ensures((text[at] == 13 && size - at > 1 && text[at + 1] == 10) ==> return == 2)
  _ensures((text[at] == 13 && !(size - at > 1 && text[at + 1] == 10)) ==> return == 1)
{
  const uint8_t byte = text[at];
  if (byte == '\n') return 1;
  if (byte == '\r') return size - at > 1 && text[at + 1] == '\n' ? 2 : 1;
  if (byte == 0xE2 && size - at > 2 && text[at + 1] == 0x80 && (text[at + 2] | 1) == 0xA9) return 3;
  return 0;
}

/* Moves the source position to a byte offset. A target inside a terminator is rejected. */
static inline bool tmt_map_seek(tmt_map_source *cursor, const uint8_t *source, size_t size, uint32_t target) {
  if (target > size) return false;
  if (target < cursor->at.offset) {
    const size_t index = tmt_map_select_mark_slot(cursor->marks, cursor->count, target);
    cursor->at = cursor->marks[index];
  }
  while (cursor->at.offset < target) {
    if (!tmt_map_mark(cursor)) return false;
#if (defined(__aarch64__) || (defined(__x86_64__) && defined(__SSE2__))) && !defined(TMT_SCALAR_SCANS)
    if (target - cursor->at.offset >= 16 &&
        ((cursor->at.offset + 16) >> 12) == (cursor->at.offset >> 12)) {
      const unsigned n = tmt_ascii_line_count(source + cursor->at.offset);
      if (n != 0U) {
        cursor->at.column += n;
        cursor->at.offset += n;
        continue;
      }
    }
#endif
    const size_t terminator = tmt_map_terminator(source, size, cursor->at.offset);
    if (terminator) {
      cursor->at.offset += (uint32_t)terminator;
      cursor->at.line++;
      cursor->at.column = 0;
    } else {
      cursor->at.column += tmt_map_units(source[cursor->at.offset]);
      cursor->at.offset++;
    }
  }
  return cursor->at.offset == target;
}

static inline bool tmt_map_reserve_buf(tmt_map_writer *map, size_t extra, const char *stack_buf) {
  if (map->capacity - map->length >= extra) return true;
  size_t capacity = 0;
  if (!tmt_map_next_capacity(map->length, map->capacity, extra, SIZE_MAX, &capacity)) return false;
  if (map->text == stack_buf) {
    char *heap = (char *)malloc(capacity);
    if (!heap) return false;
    if (map->length > 0) memcpy(heap, stack_buf, map->length);
    map->text = heap;
    map->capacity = capacity;
    return true;
  }
  char *grown = (char *)realloc(map->text, capacity);
  if (!grown) return false;
  map->text = grown;
  map->capacity = capacity;
  return true;
}

/* Build a line-start offset table for short ASCII sources so backwards seeks (e.g. parameter properties)
 * jump directly to (line, column) in O(log L) without rescanning from byte 0 or allocating marks. */
static inline bool tmt_map_build_ascii_lines(_array const uint8_t *source, size_t size,
  _array uint32_t *line_starts, uint32_t max_lines, uint32_t *out_count)
  _requires(source._length == size && line_starts._length == max_lines && max_lines >= 1U && size <= 0xFFFFFFFFU)
  _ensures(return ==> (*out_count >= 1U && *out_count <= max_lines))
{
  uint32_t n = 0;
  line_starts[n++] = 0;
  size_t i = 0;
  bool overflow = false;
  while (i < size && !overflow)
    _invariant(_live(i) && _live(n) && _live(overflow))
    _invariant(i <= size && n >= 1U && n <= max_lines)
    _invariant(source._length == size && line_starts._length == max_lines)
  {
    const uint8_t b = source[i];
    if (b == '\n' || b == '\r')
      _ensures(i <= size && n >= 1U && n <= max_lines && source._length == size && line_starts._length == max_lines)
    {
      if (n < max_lines) {
        size_t adv = 1;
        if (b == '\r' && i + 1 < size && source[i + 1] == '\n') {
          adv = 2;
        }
        i += adv;
        line_starts[n] = (uint32_t)i;
        n++;
      } else {
        overflow = true;
      }
    } else {
      i++;
    }
  }
  if (overflow) return false;
  *out_count = n;
  return true;
}

static inline bool tmt_map_seek_ascii(tmt_map_point *at, _array const uint8_t *source, size_t size,
  _array const uint32_t *line_starts, uint32_t line_count, uint32_t target)
  _requires(source._length == size && line_starts._length == line_count && line_count >= 1U)
  _ensures(return ==> (target <= size && at->offset == target && at->line < line_count))
{
  if (target > size) return false;
  /* Reject a target landing between CR and LF. */
  if (target > 0 && target < size && source[target] == '\n' && source[target - 1] == '\r') return false;
  /* Fast check: target is on the current line. */
  const uint32_t cur_line = at->line;
  if (cur_line < line_count && target >= line_starts[cur_line] &&
      (cur_line + 1 >= line_count || target < line_starts[cur_line + 1])) {
    at->offset = target;
    at->column = target - line_starts[cur_line];
    return true;
  }
  /* Binary search for the greatest line_starts[lo] <= target. */
  uint32_t lo = 0, hi = line_count;
  while (lo + 1 < hi)
    _invariant(_live(lo) && _live(hi))
    _invariant(lo < hi && hi <= line_count && line_starts._length == line_count)
  {
    const uint32_t mid = lo + ((hi - lo) / 2U);
    if (line_starts[mid] <= target) lo = mid;
    else hi = mid;
  }
  at->offset = target;
  at->line = lo;
  at->column = target - line_starts[lo];
  return true;
}

/*
 * Mappings for an output assembled from copies of the source. Each run names the output offset,
 * the source offset and the length of one copy. Inside a run the output is a projection of the
 * source bytes, which is checked here. Text between runs was generated. Where it follows a
 * mapped copy, on the same line or at the start of a later one, a segment without a source
 * position ends the copy's mapping, so a reader that looks back for the nearest segment does not
 * attribute the generated text to that copy.
 * If `stack_buf` is non-NULL and the result fits in `stack_cap`, returns `stack_buf` without heap
 * allocation; otherwise returns a malloc'd buffer (caller checks `ret != stack_buf` before free).
 * Returns NULL when a run is not a projection, when runs overlap in the output, or when memory
 * runs out.
 */
static TMT_MAP_COLD char *tmt_run_mappings_into(const uint8_t *source, size_t size, const uint8_t *code, size_t length,
  const tmt_run *runs, size_t count, size_t *written, char *stack_buf, size_t stack_cap, bool ascii_hint)
{
  tmt_map_writer map;
  if (stack_buf && stack_cap >= 64) {
    map.text = stack_buf;
    map.length = 0;
    map.capacity = stack_cap;
  } else {
    stack_buf = NULL;
    map.capacity = length + length / 2 + 64;
    map.length = 0;
    map.text = (char *)malloc(map.capacity);
    if (!map.text) return NULL;
  }
  tmt_map_source cursor = { 0 };
  uint32_t ascii_lines[512];
  uint32_t ascii_line_count = 0;
  const bool use_ascii_lines = ascii_hint && size <= 16384 &&
    tmt_map_build_ascii_lines(source, size, ascii_lines, 512, &ascii_line_count);
  uint32_t generated = 0, last_generated = 0, last_original = 0, last_line = 0;
  size_t done = 0;
  bool first = true, mapped = false;
  for (size_t index = 0; index <= count; index++) {
    /* Generated text up to the next run only moves the output position. */
    const size_t next = index < count ? runs[index].out : length;
    if (next < done || next > length) goto mismatch;
    while (done < next) {
#if (defined(__aarch64__) || (defined(__x86_64__) && defined(__SSE2__))) && !defined(TMT_SCALAR_SCANS)
      if (!mapped && next - done >= 16) {
        const unsigned n = tmt_ascii_line_count(code + done);
        if (n != 0U) {
          done += n;
          generated += n;
          continue;
        }
      }
#endif
      const size_t terminator = tmt_map_terminator(code, length, done);
      if (terminator) {
        if (done + terminator > next || !tmt_map_reserve_buf(&map, 1, stack_buf)) goto mismatch;
        map.text[map.length++] = ';';
        done += terminator;
        generated = last_generated = 0;
        first = true;
      } else {
        if (mapped) {
          /* A one-field segment marks generated text. */
          if (!tmt_map_reserve_buf(&map, 9, stack_buf)) goto mismatch;
          if (!first) map.text[map.length++] = ',';
          tmt_map_vlq(&map, (int64_t)generated - last_generated);
          last_generated = generated;
          first = false;
          mapped = false;
        }
        generated += tmt_map_units(code[done++]);
      }
    }
    if (index == count) break;
    const tmt_run run = runs[index];
    if (run.length > length - done || run.length > size || run.src > size - run.length) goto mismatch;
    if (use_ascii_lines) {
      if (!tmt_map_seek_ascii(&cursor.at, source, size, ascii_lines, ascii_line_count, run.src)) goto mismatch;
    } else {
      if (!tmt_map_seek(&cursor, source, size, run.src)) goto mismatch;
    }
    const uint8_t *from_bytes = source + run.src, *to_bytes = code + done;
    bool boundary = true, word = false;
    for (size_t at = 0; at < run.length; at++) {
      if (!use_ascii_lines && !tmt_map_mark(&cursor)) goto mismatch;
#if (defined(__aarch64__) || (defined(__x86_64__) && defined(__SSE2__))) && !defined(TMT_SCALAR_SCANS)
      if (run.length - at >= 16 && (use_ascii_lines || ((cursor.at.offset + 16) >> 12) == (cursor.at.offset >> 12))) {
        if (to_bytes[at] == ' ' && to_bytes[at + 1] == ' ') {
          const unsigned n = tmt_map_blank_count(from_bytes + at, to_bytes + at);
          if (n != 0U) {
            generated += n;
            cursor.at.column += n;
            cursor.at.offset += n;
            at += n - 1;
            boundary = true;
            continue;
          }
        }
        if (!boundary && word && to_bytes[at] == from_bytes[at] && to_bytes[at] < 0x80 && tmt_map_word(to_bytes[at])) {
          const unsigned n = tmt_map_word_count(from_bytes + at, to_bytes + at);
          if (n != 0U) {
            generated += n;
            cursor.at.column += n;
            cursor.at.offset += n;
            at += n - 1;
            continue;
          }
        }
      }
#endif
      const uint8_t from = from_bytes[at], to = to_bytes[at];
      if (from >= 0xC2) {
        /* The eraser writes U+00A0, U+2002 or a space and U+FEFF over a scalar of two, three or four bytes. */
        static const uint8_t blanks[5][4] = { { 0 }, { 0 }, { 0xC2, 0xA0 }, { 0xE2, 0x80, 0x82 }, { ' ', 0xEF, 0xBB, 0xBF } };
        const size_t width = from < 0xE0 ? 2 : from < 0xF0 ? 3 : 4;
        if (run.length - at < width) goto mismatch;
        if (memcmp(to_bytes + at, from_bytes + at, width)) {
          /* U+2028 and U+2029 end a line and must stay. */
          const bool terminator = from == 0xE2 && from_bytes[at + 1] == 0x80 && (from_bytes[at + 2] | 1) == 0xA9;
          if (terminator || memcmp(to_bytes + at, blanks[width], width)) goto mismatch;
          const uint32_t units = width == 4 ? 2 : 1;
          generated += units;
          cursor.at.column += units;
          cursor.at.offset += (uint32_t)width;
          at += width - 1;
          boundary = true;
          continue;
        }
      } else if (to != from && (from >= 0x80 || (to != ' ' && to != ';' && to != '(' && to != ')'))) goto mismatch;
      const size_t terminator = tmt_map_terminator(from_bytes, run.length, at);
      if (terminator) {
        /* A copy that ends between CR and LF would count the line twice. */
        if (terminator == 1 && from == '\r' && run.src + at + 1 < size && source[run.src + at + 1] == '\n') goto mismatch;
        for (size_t part = 0; part < terminator; part++) {
          if (to_bytes[at + part] != from_bytes[at + part]) goto mismatch;
        }
        if (!tmt_map_reserve_buf(&map, 1, stack_buf)) goto mismatch;
        map.text[map.length++] = ';';
        at += terminator - 1;
        cursor.at.offset += (uint32_t)terminator;
        cursor.at.line++;
        cursor.at.column = 0;
        generated = last_generated = 0;
        first = boundary = true;
        continue;
      }
      if (to != from && !tmt_map_blank(to)) {
        /* A separator or a parenthesis written over erased text is generated, like the text between runs. */
        if (mapped) {
          if (!tmt_map_reserve_buf(&map, 9, stack_buf)) goto mismatch;
          if (!first) map.text[map.length++] = ',';
          tmt_map_vlq(&map, (int64_t)generated - last_generated);
          last_generated = generated;
          first = false;
          mapped = false;
        }
        boundary = true;
      } else if (tmt_map_blank(to)) boundary = true;
      else if ((to & 0xC0) != 0x80) {
        const bool kind = tmt_map_word(to);
        if (boundary || kind != word) {
          if (!tmt_map_reserve_buf(&map, 30, stack_buf)) goto mismatch;
          char *p = map.text + map.length;
          if (!first) *p++ = ',';
          p = tmt_map_vlq_ptr(p, (int64_t)generated - last_generated);
          *p++ = 'A';
          const int64_t dline = (int64_t)cursor.at.line - last_line;
          if (__builtin_expect(dline == 0, 1)) *p++ = 'A';
          else p = tmt_map_vlq_ptr(p, dline);
          p = tmt_map_vlq_ptr(p, (int64_t)cursor.at.column - last_original);
          map.length = (size_t)(p - map.text);
          last_generated = generated;
          last_line = cursor.at.line;
          last_original = cursor.at.column;
          first = false;
          mapped = true;
        }
        word = kind;
        boundary = false;
      }
      generated += tmt_map_units(to);
      cursor.at.column += tmt_map_units(from);
      cursor.at.offset++;
    }
    done += run.length;
  }
  free(cursor.marks);
  *written = map.length;
  return map.text;
mismatch:
  free(cursor.marks);
  if (map.text != stack_buf) free(map.text);
  return NULL;
}

static TMT_MAP_COLD char *tmt_run_mappings(const uint8_t *source, size_t size, const uint8_t *code, size_t length,
  const tmt_run *runs, size_t count, size_t *written)
{
  return tmt_run_mappings_into(source, size, code, length, runs, count, written, NULL, 0, false);
}

/* A projection is one copy of the whole source. */
static TMT_MAP_COLD char *tmt_projection_mappings_into(const uint8_t *source, const uint8_t *code, size_t size, size_t length,
  size_t *written, char *stack_buf, size_t stack_cap, bool ascii_hint)
{
  if (length != size || size > UINT32_MAX) return NULL;
  const tmt_run whole = { 0, 0, (uint32_t)size };
  return tmt_run_mappings_into(source, size, code, length, &whole, 1, written, stack_buf, stack_cap, ascii_hint);
}

static TMT_MAP_COLD char *tmt_projection_mappings(const uint8_t *source, const uint8_t *code, size_t size, size_t length,
  size_t *written)
{
  return tmt_projection_mappings_into(source, code, size, length, written, NULL, 0, false);
}

#endif
