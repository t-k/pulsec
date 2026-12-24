#ifndef TMT_DTS_VERIFY_H
#define TMT_DTS_VERIFY_H

#ifndef DV_MAX_DEPTH
#define DV_MAX_DEPTH 128U
#endif

/*
 * Zero-allocation, sound-by-decline C11 JS/TS syntax verifier for dts.c.
 *
 * Contract:
 * - Returns `true` ONLY when the slice [start, end) is provably well-formed
 *   JS/TS expression / statement / block / type syntax under strict rules.
 * - Returns `false` conservatively on any syntax error, unrecognized construct,
 *   ambiguous form, or recursion depth limit (> 48) so dts.c clears
 *   `self_verified` and delegates validation to Pulse / V8 / TypeScript.
 * - Never allocates memory and never reads outside [0, end).
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "pal.h"
#include "tmt_simd_scan.h"

enum {
  DV_TOK_EOF = 0,
  DV_TOK_ID,
  DV_TOK_NUM,
  DV_TOK_STR,
  DV_TOK_TPL_FULL,
  DV_TOK_TPL_HEAD,
  DV_TOK_REGEX,
  DV_TOK_PUNC,
  DV_TOK_ARROW,      /* => */
  DV_TOK_DOTDOTDOT,  /* ... */
  DV_TOK_QDOT,       /* ?. */
  DV_TOK_OP,         /* multi-char operator */
  DV_TOK_ASSIGN,     /* =, +=, -=, *=, /=, %=, **=, <<=, >>=, >>>=, &=, |=, ^=, &&=, ||=, ??= */
  DV_TOK_INCDEC,     /* ++, -- */
  DV_TOK_PRIVATE,    /* #name, accepted only after `.`; the emitter checks that a class declares it */
};

enum {
  DV_KW_NONE = 0,
  DV_KW_AS, DV_KW_IN, DV_KW_IF, DV_KW_DO, DV_KW_OF, DV_KW_IS,
  DV_KW_FOR, DV_KW_LET, DV_KW_VAR, DV_KW_NEW, DV_KW_TRY, DV_KW_GET, DV_KW_SET,
  DV_KW_CASE, DV_KW_ELSE, DV_KW_ENUM, DV_KW_NULL, DV_KW_THIS, DV_KW_TRUE, DV_KW_TYPE, DV_KW_VOID, DV_KW_WITH,
  DV_KW_ASYNC, DV_KW_AWAIT, DV_KW_BREAK, DV_KW_CATCH, DV_KW_CLASS, DV_KW_CONST, DV_KW_FALSE,
  DV_KW_INFER, DV_KW_KEYOF, DV_KW_SUPER, DV_KW_THROW, DV_KW_WHILE, DV_KW_YIELD,
  DV_KW_DELETE, DV_KW_EXPORT, DV_KW_IMPORT, DV_KW_PUBLIC, DV_KW_RETURN, DV_KW_STATIC,
  DV_KW_SWITCH, DV_KW_TYPEOF, DV_KW_UNIQUE,
  DV_KW_DECLARE, DV_KW_DEFAULT, DV_KW_EXTENDS, DV_KW_FINALLY, DV_KW_PRIVATE,
  DV_KW_ABSTRACT, DV_KW_CONTINUE, DV_KW_DEBUGGER, DV_KW_FUNCTION, DV_KW_OVERRIDE, DV_KW_READONLY,
  DV_KW_INTERFACE, DV_KW_NAMESPACE, DV_KW_PROTECTED, DV_KW_SATISFIES,
  DV_KW_IMPLEMENTS, DV_KW_INSTANCEOF,
  DV_KW_COUNT
};

static const uint8_t dv_kw_allow_regex[DV_KW_COUNT] = {
  [DV_KW_IN] = 1, [DV_KW_DO] = 1, [DV_KW_OF] = 1, [DV_KW_NEW] = 1, [DV_KW_CASE] = 1,
  [DV_KW_ELSE] = 1, [DV_KW_VOID] = 1, [DV_KW_THROW] = 1, [DV_KW_YIELD] = 1, [DV_KW_AWAIT] = 1,
  [DV_KW_RETURN] = 1, [DV_KW_TYPEOF] = 1, [DV_KW_DELETE] = 1, [DV_KW_DEFAULT] = 1, [DV_KW_INSTANCEOF] = 1,
};

/* Strict JS reserved words that cannot be used as binding identifiers. */
static const uint8_t dv_kw_reserved[DV_KW_COUNT] = {
  [DV_KW_BREAK] = 1, [DV_KW_CASE] = 1, [DV_KW_CATCH] = 1, [DV_KW_CLASS] = 1, [DV_KW_CONST] = 1,
  [DV_KW_CONTINUE] = 1, [DV_KW_DEBUGGER] = 1, [DV_KW_DEFAULT] = 1, [DV_KW_DELETE] = 1, [DV_KW_DO] = 1,
  [DV_KW_ELSE] = 1, [DV_KW_ENUM] = 1, [DV_KW_EXPORT] = 1, [DV_KW_EXTENDS] = 1, [DV_KW_FALSE] = 1,
  [DV_KW_FINALLY] = 1, [DV_KW_FOR] = 1, [DV_KW_FUNCTION] = 1, [DV_KW_IF] = 1, [DV_KW_IMPORT] = 1,
  [DV_KW_IN] = 1, [DV_KW_INSTANCEOF] = 1, [DV_KW_NEW] = 1, [DV_KW_NULL] = 1, [DV_KW_RETURN] = 1,
  [DV_KW_SUPER] = 1, [DV_KW_SWITCH] = 1, [DV_KW_THIS] = 1, [DV_KW_THROW] = 1, [DV_KW_TRUE] = 1,
  [DV_KW_TRY] = 1, [DV_KW_TYPEOF] = 1, [DV_KW_VAR] = 1, [DV_KW_VOID] = 1, [DV_KW_WHILE] = 1,
  [DV_KW_WITH] = 1, [DV_KW_YIELD] = 1,
};

typedef struct {
  uint8_t kind;
  uint8_t ch;
  uint8_t kw;
  bool had_nl;
  uint32_t start;
  uint32_t end;
} dv_tok_t;

typedef struct {
  const uint8_t *src;
  uint32_t end;
  uint32_t pos;
  bool allow_regex;
  bool in_async;
  bool in_gen;
  bool in_loop;
  bool in_switch;
  bool in_fn;
  /* Names of the enclosing labelled statements; those of this function start at `label_base`. */
  uint32_t label_base;
  uint32_t label_count;
  uint32_t label_start[4];
  uint32_t label_end[4];
  uint32_t steps;
  uint32_t max_steps;
  dv_tok_t tok;
} dv_t;

static inline uint32_t dv_step_budget(uint32_t start, uint32_t end)
  _ensures(return >= 256U)
  _ensures(end > start ==> return >= end - start)
{
  const uint32_t span = (end > start) ? (end - start) : 0U;
  return (span <= (UINT32_MAX - 256U) / 4U) ? (span * 4U + 256U) : UINT32_MAX;
}

static inline uint32_t dv_skip_ws(_array const uint8_t *src, uint32_t end, uint32_t pos, bool *nl_out)
  _requires(src._length == end && pos <= end)
  _ensures(return >= pos && return <= end)
  _ensures(return == end || (src[return] != 32 && src[return] != 9 && src[return] != 10 && src[return] != 13))
{
  uint32_t i = pos;
  bool nl = false;
  while (i < end && src[i] == ' ')
    _invariant(_live(i))
    _invariant(i >= pos && i <= end)
  {
    i++;
  }
  if (i < end && src[i] <= ' ') {
    while (i < end && (src[i] == ' ' || src[i] == '\t' || src[i] == '\n' || src[i] == '\r'))
      _invariant(_live(i) && _live(nl))
      _invariant(i >= pos && i <= end)
    {
      if (src[i] == '\n' || src[i] == '\r') nl = true;
      i++;
    }
  }
  *nl_out = nl;
  return i;
}

static inline dv_t dv_init(_array const uint8_t *src, uint32_t start, uint32_t end, bool in_async, bool in_gen, bool in_fn)
  _ensures(return.end == end && return.pos == start && return.steps == 0U && return.max_steps >= 256U)
{
  const uint32_t budget = dv_step_budget(start, end);
  return (dv_t){ src, end, start, true, in_async, in_gen, false, false, in_fn, 0U, 0U, { 0 }, { 0 }, 0U, budget, { 0 } };
}

typedef struct {
  uint32_t pos;
  bool allow_regex;
  dv_tok_t tok;
} dv_mark_t;

static inline dv_mark_t dv_save(const dv_t *p)
  _ensures(return.pos == p->pos && return.allow_regex == p->allow_regex)
{
  return (dv_mark_t){ p->pos, p->allow_regex, p->tok };
}

static inline void dv_restore(dv_t *p, dv_mark_t m)
  _ensures(p->pos == m.pos && p->allow_regex == m.allow_regex)
{
  p->pos = m.pos;
  p->allow_regex = m.allow_regex;
  p->tok = m.tok;
}

static inline bool dv_is_id_start(uint8_t c)
  _ensures(return == ((tmt_id_lut[c] & 1U) != 0))
{ return (tmt_id_lut[c] & 1U) != 0; }
static inline bool dv_is_id_cont(uint8_t c)
  _ensures(return == ((tmt_id_lut[c] & 2U) != 0))
{ return (tmt_id_lut[c] & 2U) != 0; }

static inline uint8_t dv_classify_kw(_array const uint8_t *s, uint32_t len)
  _requires(s._length >= len)
  _ensures(return < DV_KW_COUNT)
  _ensures((len < 2U || len > 10U) ==> return == DV_KW_NONE)
{
  switch (len) {
    case 2:
      if (s[0] == 'a' && s[1] == 's') return DV_KW_AS;
      if (s[0] == 'i' && s[1] == 'n') return DV_KW_IN;
      if (s[0] == 'i' && s[1] == 'f') return DV_KW_IF;
      if (s[0] == 'd' && s[1] == 'o') return DV_KW_DO;
      if (s[0] == 'o' && s[1] == 'f') return DV_KW_OF;
      if (s[0] == 'i' && s[1] == 's') return DV_KW_IS;
      return DV_KW_NONE;
    case 3:
      if (s[0] == 'f' && s[1] == 'o' && s[2] == 'r') return DV_KW_FOR;
      if (s[0] == 'l' && s[1] == 'e' && s[2] == 't') return DV_KW_LET;
      if (s[0] == 'v' && s[1] == 'a' && s[2] == 'r') return DV_KW_VAR;
      if (s[0] == 'n' && s[1] == 'e' && s[2] == 'w') return DV_KW_NEW;
      if (s[0] == 't' && s[1] == 'r' && s[2] == 'y') return DV_KW_TRY;
      if (s[0] == 'g' && s[1] == 'e' && s[2] == 't') return DV_KW_GET;
      if (s[0] == 's' && s[1] == 'e' && s[2] == 't') return DV_KW_SET;
      return DV_KW_NONE;
    case 4:
      switch (s[0]) {
        case 'c':
          if (memcmp(s, "case", 4) == 0) return DV_KW_CASE;
          return DV_KW_NONE;
        case 'e':
          if (memcmp(s, "else", 4) == 0) return DV_KW_ELSE;
          if (memcmp(s, "enum", 4) == 0) return DV_KW_ENUM;
          return DV_KW_NONE;
        case 'n':
          if (memcmp(s, "null", 4) == 0) return DV_KW_NULL;
          return DV_KW_NONE;
        case 't':
          if (memcmp(s, "this", 4) == 0) return DV_KW_THIS;
          if (memcmp(s, "true", 4) == 0) return DV_KW_TRUE;
          if (memcmp(s, "type", 4) == 0) return DV_KW_TYPE;
          return DV_KW_NONE;
        case 'v':
          if (memcmp(s, "void", 4) == 0) return DV_KW_VOID;
          return DV_KW_NONE;
        case 'w':
          if (memcmp(s, "with", 4) == 0) return DV_KW_WITH;
          return DV_KW_NONE;
        default: return DV_KW_NONE;
      }
    case 5:
      switch (s[0]) {
        case 'a':
          if (memcmp(s, "async", 5) == 0) return DV_KW_ASYNC;
          if (memcmp(s, "await", 5) == 0) return DV_KW_AWAIT;
          return DV_KW_NONE;
        case 'b':
          if (memcmp(s, "break", 5) == 0) return DV_KW_BREAK;
          return DV_KW_NONE;
        case 'c':
          if (memcmp(s, "catch", 5) == 0) return DV_KW_CATCH;
          if (memcmp(s, "class", 5) == 0) return DV_KW_CLASS;
          if (memcmp(s, "const", 5) == 0) return DV_KW_CONST;
          return DV_KW_NONE;
        case 'f':
          if (memcmp(s, "false", 5) == 0) return DV_KW_FALSE;
          return DV_KW_NONE;
        case 'i':
          if (memcmp(s, "infer", 5) == 0) return DV_KW_INFER;
          return DV_KW_NONE;
        case 'k':
          if (memcmp(s, "keyof", 5) == 0) return DV_KW_KEYOF;
          return DV_KW_NONE;
        case 's':
          if (memcmp(s, "super", 5) == 0) return DV_KW_SUPER;
          return DV_KW_NONE;
        case 't':
          if (memcmp(s, "throw", 5) == 0) return DV_KW_THROW;
          return DV_KW_NONE;
        case 'w':
          if (memcmp(s, "while", 5) == 0) return DV_KW_WHILE;
          return DV_KW_NONE;
        case 'y':
          if (memcmp(s, "yield", 5) == 0) return DV_KW_YIELD;
          return DV_KW_NONE;
        default: return DV_KW_NONE;
      }
    case 6:
      switch (s[0]) {
        case 'd':
          if (memcmp(s, "delete", 6) == 0) return DV_KW_DELETE;
          return DV_KW_NONE;
        case 'e':
          if (memcmp(s, "export", 6) == 0) return DV_KW_EXPORT;
          return DV_KW_NONE;
        case 'i':
          if (memcmp(s, "import", 6) == 0) return DV_KW_IMPORT;
          return DV_KW_NONE;
        case 'p':
          if (memcmp(s, "public", 6) == 0) return DV_KW_PUBLIC;
          return DV_KW_NONE;
        case 'r':
          if (memcmp(s, "return", 6) == 0) return DV_KW_RETURN;
          return DV_KW_NONE;
        case 's':
          if (memcmp(s, "static", 6) == 0) return DV_KW_STATIC;
          if (memcmp(s, "switch", 6) == 0) return DV_KW_SWITCH;
          return DV_KW_NONE;
        case 't':
          if (memcmp(s, "typeof", 6) == 0) return DV_KW_TYPEOF;
          return DV_KW_NONE;
        case 'u':
          if (memcmp(s, "unique", 6) == 0) return DV_KW_UNIQUE;
          return DV_KW_NONE;
        default: return DV_KW_NONE;
      }
    case 7:
      switch (s[0]) {
        case 'd':
          if (memcmp(s, "declare", 7) == 0) return DV_KW_DECLARE;
          if (memcmp(s, "default", 7) == 0) return DV_KW_DEFAULT;
          return DV_KW_NONE;
        case 'e':
          if (memcmp(s, "extends", 7) == 0) return DV_KW_EXTENDS;
          return DV_KW_NONE;
        case 'f':
          if (memcmp(s, "finally", 7) == 0) return DV_KW_FINALLY;
          return DV_KW_NONE;
        case 'p':
          if (memcmp(s, "private", 7) == 0) return DV_KW_PRIVATE;
          return DV_KW_NONE;
        default: return DV_KW_NONE;
      }
    case 8:
      switch (s[0]) {
        case 'a':
          if (memcmp(s, "abstract", 8) == 0) return DV_KW_ABSTRACT;
          return DV_KW_NONE;
        case 'c':
          if (memcmp(s, "continue", 8) == 0) return DV_KW_CONTINUE;
          return DV_KW_NONE;
        case 'd':
          if (memcmp(s, "debugger", 8) == 0) return DV_KW_DEBUGGER;
          return DV_KW_NONE;
        case 'f':
          if (memcmp(s, "function", 8) == 0) return DV_KW_FUNCTION;
          return DV_KW_NONE;
        case 'o':
          if (memcmp(s, "override", 8) == 0) return DV_KW_OVERRIDE;
          return DV_KW_NONE;
        case 'r':
          if (memcmp(s, "readonly", 8) == 0) return DV_KW_READONLY;
          return DV_KW_NONE;
        default: return DV_KW_NONE;
      }
    case 9:
      switch (s[0]) {
        case 'i':
          if (memcmp(s, "interface", 9) == 0) return DV_KW_INTERFACE;
          return DV_KW_NONE;
        case 'n':
          if (memcmp(s, "namespace", 9) == 0) return DV_KW_NAMESPACE;
          return DV_KW_NONE;
        case 'p':
          if (memcmp(s, "protected", 9) == 0) return DV_KW_PROTECTED;
          return DV_KW_NONE;
        case 's':
          if (memcmp(s, "satisfies", 9) == 0) return DV_KW_SATISFIES;
          return DV_KW_NONE;
        default: return DV_KW_NONE;
      }
    case 10:
      if (s[0] == 'i') {
        if (!memcmp(s, "implements", 10)) return DV_KW_IMPLEMENTS;
        if (!memcmp(s, "instanceof", 10)) return DV_KW_INSTANCEOF;
      }
      return DV_KW_NONE;
    default:
      return DV_KW_NONE;
  }
}

static inline bool dv_is_punc(const dv_t *p, uint8_t ch)
  _ensures(return == (p->tok.kind == DV_TOK_PUNC && p->tok.ch == ch))
{
  return p->tok.kind == DV_TOK_PUNC && p->tok.ch == ch;
}

static inline bool dv_is_kw(const dv_t *p, uint8_t kw)
  _ensures(return == (p->tok.kind == DV_TOK_ID && p->tok.kw == kw))
{
  return p->tok.kind == DV_TOK_ID && p->tok.kw == kw;
}

static inline bool dv_scan_template_tail_range(
  _array const uint8_t *src, uint32_t end, uint32_t pos,
  _out uint32_t *next_pos_out, _out uint8_t *kind_out)
  _requires(src._length == end && pos <= end)
  _ensures(return ==> (*next_pos_out > pos && *next_pos_out <= end &&
                       (*kind_out == DV_TOK_TPL_FULL || *kind_out == DV_TOK_TPL_HEAD)))
{
  uint32_t i = pos;
  bool ok = false;
  *next_pos_out = pos;
  *kind_out = DV_TOK_EOF;
  while (i < end)
    _invariant(_live(i) && _live(ok) && i >= pos && i <= end && src._length == end)
    _invariant(ok ==> (*next_pos_out > pos && *next_pos_out <= end &&
                       (*kind_out == DV_TOK_TPL_FULL || *kind_out == DV_TOK_TPL_HEAD)))
    _decreases(end - i)
  {
    uint8_t c = src[i];
    bool has_next = (i + 1U < end);
    uint8_t next_c = 0U;
    if (has_next) {
      next_c = src[i + 1U];
    }
    uint32_t prev_i = i;
    (void)prev_i;
    if (c == '\\')
      _ensures(i > prev_i && i <= end && src._length == end &&
               (ok ==> (*next_pos_out > pos && *next_pos_out <= end &&
                        (*kind_out == DV_TOK_TPL_FULL || *kind_out == DV_TOK_TPL_HEAD))))
    {
      if (!has_next || next_c == 'x' || next_c == 'u' || (next_c >= '0' && next_c <= '9')) {
        i = end;
      } else {
        i += 2U;
      }
    } else if (c == '`') {
      *next_pos_out = i + 1U;
      *kind_out = DV_TOK_TPL_FULL;
      ok = true;
      i = end;
    } else if (c == '$' && has_next && next_c == '{') {
      *next_pos_out = i + 2U;
      *kind_out = DV_TOK_TPL_HEAD;
      ok = true;
      i = end;
    } else {
      i++;
    }
  }
  return ok;
}

static bool dv_scan_template_tail(dv_t *p, uint32_t start) {
  uint32_t next_pos = 0U;
  uint8_t kind = DV_TOK_EOF;
  if (!dv_scan_template_tail_range(p->src, p->end, p->pos, &next_pos, &kind)) {
    /* The scan stops at `\xHH`, `\uHHHH` and `\0`: step over them here. */
    uint32_t i = p->pos;
    for (;; i++) {
      if (i >= p->end) return false;
      const uint8_t c = p->src[i];
      if (c == '`') { kind = DV_TOK_TPL_FULL; next_pos = i + 1U; break; }
      if (c == '$' && i + 1U < p->end && p->src[i + 1U] == '{') { kind = DV_TOK_TPL_HEAD; next_pos = i + 2U; break; }
      if (c != '\\') continue;
      if (++i >= p->end) return false;
      const uint8_t esc = p->src[i];
      if (esc == '0') {
        if (i + 1U < p->end && p->src[i + 1U] >= '0' && p->src[i + 1U] <= '9') return false;
      } else if (esc >= '1' && esc <= '9') {
        return false;
      } else if (esc == 'x' || esc == 'u') {
        const uint32_t digits = esc == 'x' ? 2U : 4U;
        if (digits >= p->end - i) return false;
        for (uint32_t k = 0; k < digits; k++) {
          const uint8_t h = p->src[++i];
          if (!((h >= '0' && h <= '9') || (h >= 'a' && h <= 'f') || (h >= 'A' && h <= 'F'))) return false;
        }
      }
    }
  }
  p->pos = next_pos;
  p->tok = (dv_tok_t){ kind, '`', DV_KW_NONE, false, start, p->pos };
  p->allow_regex = (kind == DV_TOK_TPL_HEAD);
  return true;
}

static bool dv_next_slow(dv_t *p, uint32_t i, bool nl) {
  const uint8_t *src = p->src;
  const uint32_t end = p->end;

  for (;;) {
    while (i < end && src[i] == ' ') i++;
    while (i < end) {
      const uint8_t c = src[i];
      if (c > ' ') break;
      if (c == ' ' || c == '\t') { i++; continue; }
      if (c == '\n' || c == '\r') { nl = true; i++; continue; }
      break;
    }
    if (i >= end) {
      p->pos = i;
      p->tok = (dv_tok_t){ DV_TOK_EOF, 0, DV_KW_NONE, nl, i, i };
      return true;
    }
    if (src[i] == '/' && i + 1U < end) {
      if (src[i + 1U] == '/') {
        i += 2U;
        while (i < end && src[i] != '\n' && src[i] != '\r') i++;
        continue;
      }
      if (src[i + 1U] == '*') {
        uint32_t j = i + 2U;
        bool closed = false;
        while (j + 1U < end) {
#if !defined(TMT_SCALAR_SCANS) && !defined(CBMC) && defined(TMT_SIMD_SCAN_H) && \
    ((defined(__aarch64__) || defined(_M_ARM64)) || (defined(__x86_64__) && defined(__SSE2__)))
          if (j + 16U < end) {
            const unsigned run = tmt_comment_run(src + j, nl);
            j += run;
            if (run == 16U) continue;
          }
#endif
          if (src[j] == '\n' || src[j] == '\r') nl = true;
          if (src[j] == '*' && src[j + 1U] == '/') { i = j + 2U; closed = true; break; }
          j++;
        }
        if (!closed) return false;
        continue;
      }
    }
    break;
  }

  const uint32_t start = i;
  const uint8_t c = src[i];

  if (dv_is_id_start(c)) {
    i++;
    while (i < end && dv_is_id_cont(src[i])) i++;
    if (i < end && (src[i] == '\\' || src[i] >= 0x80U)) return false;
    const uint8_t kw = dv_classify_kw(src + start, i - start);
    p->pos = i;
    p->tok = (dv_tok_t){ DV_TOK_ID, c, kw, nl, start, i };
    p->allow_regex = dv_kw_allow_regex[kw] != 0;
    return true;
  }

  if (c >= 0x80U || c == '@' || c == '\\') return false;

  if (c >= '0' && c <= '9') {
    i++;
    if (c == '0' && i < end && (src[i] == 'x' || src[i] == 'X' || src[i] == 'b' || src[i] == 'B' || src[i] == 'o' || src[i] == 'O')) {
      const uint8_t base = src[i++];
      const uint32_t dstart = i;
      while (i < end) {
        const uint8_t d = src[i];
        if (d == '_') {
          if (i == dstart || src[i - 1U] == '_') return false;
          i++;
          continue;
        }
        if (base == 'x' || base == 'X') {
          if (!((d >= '0' && d <= '9') || (d >= 'a' && d <= 'f') || (d >= 'A' && d <= 'F'))) break;
        } else if (base == 'b' || base == 'B') {
          if (d != '0' && d != '1') break;
        } else {
          if (d < '0' || d > '7') break;
        }
        i++;
      }
      if (i == dstart || src[i - 1U] == '_') return false;
      if (i < end && src[i] == 'n') i++;
    } else {
      if (c == '0' && i < end && src[i] >= '0' && src[i] <= '9') return false; /* legacy octal */
      while (i < end && ((src[i] >= '0' && src[i] <= '9') || src[i] == '_')) {
        if (src[i] == '_' && src[i - 1U] == '_') return false;
        i++;
      }
      if (i > start && src[i - 1U] == '_') return false;
      if (i < end && src[i] == '.' && (i + 1U >= end || src[i + 1U] != '.')) {
        i++;
        const uint32_t fstart = i;
        while (i < end && ((src[i] >= '0' && src[i] <= '9') || src[i] == '_')) {
          if (src[i] == '_' && (i == fstart || src[i - 1U] == '_')) return false;
          i++;
        }
        if (src[i - 1U] == '_') return false;
      }
      if (i < end && (src[i] == 'e' || src[i] == 'E')) {
        i++;
        if (i < end && (src[i] == '+' || src[i] == '-')) i++;
        const uint32_t estart = i;
        while (i < end && ((src[i] >= '0' && src[i] <= '9') || src[i] == '_')) {
          if (src[i] == '_' && (i == estart || src[i - 1U] == '_')) return false;
          i++;
        }
        if (i == estart || src[i - 1U] == '_') return false;
      } else if (i < end && src[i] == 'n') {
        i++;
      }
    }
    if (i < end && dv_is_id_start(src[i])) return false;
    p->pos = i;
    p->tok = (dv_tok_t){ DV_TOK_NUM, c, DV_KW_NONE, nl, start, i };
    p->allow_regex = false;
    return true;
  }

  switch (c) {
    case '(': case '[': case '{': case ',': case ';': case ':': case '~':
      p->pos = i + 1U;
      p->tok = (dv_tok_t){ DV_TOK_PUNC, c, DV_KW_NONE, nl, start, i + 1U };
      p->allow_regex = true;
      return true;
    case ')': case ']': case '}':
      p->pos = i + 1U;
      p->tok = (dv_tok_t){ DV_TOK_PUNC, c, DV_KW_NONE, nl, start, i + 1U };
      p->allow_regex = false;
      return true;
    case '"': case '\'': {
      i++;
      while (i < end && src[i] != c) {
        if (src[i] == '\n' || src[i] == '\r') return false;
        if (src[i] == '\\') {
          if (i + 1U >= end) return false;
          const uint8_t esc = src[i + 1U];
          i += 2U;
          if (esc == '0') {
            if (i < end && src[i] >= '0' && src[i] <= '9') return false; /* legacy octal */
          } else if (esc >= '1' && esc <= '9') {
            return false;
          } else if (esc == 'x' || esc == 'u') {
            /* `\xHH`, `\uHHHH`; `\u{...}` is left to the full check */
            const uint32_t stop = i + (esc == 'x' ? 2U : 4U);
            if (stop > end) return false;
            for (; i < stop; i++) {
              const uint8_t h = src[i];
              if (!((h >= '0' && h <= '9') || (h >= 'a' && h <= 'f') || (h >= 'A' && h <= 'F'))) return false;
            }
          }
        } else {
          i++;
        }
      }
      if (i >= end) return false;
      i++;
      p->pos = i;
      p->tok = (dv_tok_t){ DV_TOK_STR, c, DV_KW_NONE, nl, start, i };
      p->allow_regex = false;
      return true;
    }
    case '`':
      p->pos = i + 1U;
      if (!dv_scan_template_tail(p, start)) return false;
      p->tok.had_nl = nl;
      return true;
    case '.':
      if (i + 2U < end && src[i + 1U] == '.' && src[i + 2U] == '.') {
        p->pos = i + 3U;
        p->tok = (dv_tok_t){ DV_TOK_DOTDOTDOT, '.', DV_KW_NONE, nl, start, i + 3U };
        p->allow_regex = true;
        return true;
      }
      if (i + 1U < end && src[i + 1U] >= '0' && src[i + 1U] <= '9') {
        i++;
        while (i < end && ((src[i] >= '0' && src[i] <= '9') || src[i] == '_')) {
          if (src[i] == '_' && src[i - 1U] == '_') return false;
          i++;
        }
        if (src[i - 1U] == '_') return false;
        if (i < end && (src[i] == 'e' || src[i] == 'E')) {
          i++;
          if (i < end && (src[i] == '+' || src[i] == '-')) i++;
          const uint32_t estart = i;
          while (i < end && ((src[i] >= '0' && src[i] <= '9') || src[i] == '_')) {
            if (src[i] == '_' && (i == estart || src[i - 1U] == '_')) return false;
            i++;
          }
          if (i == estart || src[i - 1U] == '_') return false;
        }
        if (i < end && dv_is_id_start(src[i])) return false;
        p->pos = i;
        p->tok = (dv_tok_t){ DV_TOK_NUM, '.', DV_KW_NONE, nl, start, i };
        p->allow_regex = false;
        return true;
      }
      p->pos = i + 1U;
      p->tok = (dv_tok_t){ DV_TOK_PUNC, '.', DV_KW_NONE, nl, start, i + 1U };
      p->allow_regex = false;
      return true;
    case '?':
      if (i + 1U < end && src[i + 1U] == '.' && (i + 2U >= end || src[i + 2U] < '0' || src[i + 2U] > '9')) {
        p->pos = i + 2U;
        p->tok = (dv_tok_t){ DV_TOK_QDOT, '?', DV_KW_NONE, nl, start, i + 2U };
        p->allow_regex = false;
        return true;
      }
      if (i + 1U < end && src[i + 1U] == '?') {
        if (i + 2U < end && src[i + 2U] == '=') {
          p->pos = i + 3U;
          p->tok = (dv_tok_t){ DV_TOK_ASSIGN, '?', DV_KW_NONE, nl, start, i + 3U };
        } else {
          p->pos = i + 2U;
          p->tok = (dv_tok_t){ DV_TOK_OP, '?', DV_KW_NONE, nl, start, i + 2U };
        }
        p->allow_regex = true;
        return true;
      }
      p->pos = i + 1U;
      p->tok = (dv_tok_t){ DV_TOK_PUNC, '?', DV_KW_NONE, nl, start, i + 1U };
      p->allow_regex = true;
      return true;
    case '=':
      if (i + 1U < end && src[i + 1U] == '>') {
        p->pos = i + 2U;
        p->tok = (dv_tok_t){ DV_TOK_ARROW, '=', DV_KW_NONE, nl, start, i + 2U };
        p->allow_regex = true;
        return true;
      }
      if (i + 1U < end && src[i + 1U] == '=') {
        uint32_t e = (i + 2U < end && src[i + 2U] == '=') ? i + 3U : i + 2U;
        p->pos = e;
        p->tok = (dv_tok_t){ DV_TOK_OP, '=', DV_KW_NONE, nl, start, e };
        p->allow_regex = true;
        return true;
      }
      p->pos = i + 1U;
      p->tok = (dv_tok_t){ DV_TOK_ASSIGN, '=', DV_KW_NONE, nl, start, i + 1U };
      p->allow_regex = true;
      return true;
    case '!':
      if (i + 1U < end && src[i + 1U] == '=') {
        uint32_t e = (i + 2U < end && src[i + 2U] == '=') ? i + 3U : i + 2U;
        p->pos = e;
        p->tok = (dv_tok_t){ DV_TOK_OP, '!', DV_KW_NONE, nl, start, e };
        p->allow_regex = true;
        return true;
      }
      p->pos = i + 1U;
      p->tok = (dv_tok_t){ DV_TOK_PUNC, '!', DV_KW_NONE, nl, start, i + 1U };
      p->allow_regex = true;
      return true;
    case '+': case '-':
      if (i + 1U < end && src[i + 1U] == c) {
        p->pos = i + 2U;
        p->tok = (dv_tok_t){ DV_TOK_INCDEC, c, DV_KW_NONE, nl, start, i + 2U };
        p->allow_regex = false;
        return true;
      }
      if (i + 1U < end && src[i + 1U] == '=') {
        p->pos = i + 2U;
        p->tok = (dv_tok_t){ DV_TOK_ASSIGN, c, DV_KW_NONE, nl, start, i + 2U };
        p->allow_regex = true;
        return true;
      }
      p->pos = i + 1U;
      p->tok = (dv_tok_t){ DV_TOK_PUNC, c, DV_KW_NONE, nl, start, i + 1U };
      p->allow_regex = true;
      return true;
    case '*':
      if (i + 1U < end && src[i + 1U] == '*') {
        if (i + 2U < end && src[i + 2U] == '=') {
          p->pos = i + 3U;
          p->tok = (dv_tok_t){ DV_TOK_ASSIGN, '*', DV_KW_NONE, nl, start, i + 3U };
        } else {
          p->pos = i + 2U;
          p->tok = (dv_tok_t){ DV_TOK_OP, '*', DV_KW_NONE, nl, start, i + 2U };
        }
        p->allow_regex = true;
        return true;
      }
      if (i + 1U < end && src[i + 1U] == '=') {
        p->pos = i + 2U;
        p->tok = (dv_tok_t){ DV_TOK_ASSIGN, '*', DV_KW_NONE, nl, start, i + 2U };
        p->allow_regex = true;
        return true;
      }
      p->pos = i + 1U;
      p->tok = (dv_tok_t){ DV_TOK_PUNC, '*', DV_KW_NONE, nl, start, i + 1U };
      p->allow_regex = true;
      return true;
    case '%': case '^':
      if (i + 1U < end && src[i + 1U] == '=') {
        p->pos = i + 2U;
        p->tok = (dv_tok_t){ DV_TOK_ASSIGN, c, DV_KW_NONE, nl, start, i + 2U };
      } else {
        p->pos = i + 1U;
        p->tok = (dv_tok_t){ DV_TOK_PUNC, c, DV_KW_NONE, nl, start, i + 1U };
      }
      p->allow_regex = true;
      return true;
    case '&': case '|':
      if (i + 1U < end && src[i + 1U] == c) {
        if (i + 2U < end && src[i + 2U] == '=') {
          p->pos = i + 3U;
          p->tok = (dv_tok_t){ DV_TOK_ASSIGN, c, DV_KW_NONE, nl, start, i + 3U };
        } else {
          p->pos = i + 2U;
          p->tok = (dv_tok_t){ DV_TOK_OP, c, DV_KW_NONE, nl, start, i + 2U };
        }
      } else if (i + 1U < end && src[i + 1U] == '=') {
        p->pos = i + 2U;
        p->tok = (dv_tok_t){ DV_TOK_ASSIGN, c, DV_KW_NONE, nl, start, i + 2U };
      } else {
        p->pos = i + 1U;
        p->tok = (dv_tok_t){ DV_TOK_PUNC, c, DV_KW_NONE, nl, start, i + 1U };
      }
      p->allow_regex = true;
      return true;
    case '<':
      if (i + 1U < end && src[i + 1U] == '<') {
        if (i + 2U < end && src[i + 2U] == '=') {
          p->pos = i + 3U;
          p->tok = (dv_tok_t){ DV_TOK_ASSIGN, '<', DV_KW_NONE, nl, start, i + 3U };
        } else {
          p->pos = i + 2U;
          p->tok = (dv_tok_t){ DV_TOK_OP, '<', DV_KW_NONE, nl, start, i + 2U };
        }
      } else if (i + 1U < end && src[i + 1U] == '=') {
        p->pos = i + 2U;
        p->tok = (dv_tok_t){ DV_TOK_OP, '<', DV_KW_NONE, nl, start, i + 2U };
      } else {
        p->pos = i + 1U;
        p->tok = (dv_tok_t){ DV_TOK_PUNC, '<', DV_KW_NONE, nl, start, i + 1U };
      }
      p->allow_regex = true;
      return true;
    case '>':
      if (i + 1U < end && src[i + 1U] == '>') {
        if (i + 2U < end && src[i + 2U] == '>') {
          if (i + 3U < end && src[i + 3U] == '=') {
            p->pos = i + 4U;
            p->tok = (dv_tok_t){ DV_TOK_ASSIGN, '>', DV_KW_NONE, nl, start, i + 4U };
          } else {
            p->pos = i + 3U;
            p->tok = (dv_tok_t){ DV_TOK_OP, '>', DV_KW_NONE, nl, start, i + 3U };
          }
        } else if (i + 2U < end && src[i + 2U] == '=') {
          p->pos = i + 3U;
          p->tok = (dv_tok_t){ DV_TOK_ASSIGN, '>', DV_KW_NONE, nl, start, i + 3U };
        } else {
          p->pos = i + 2U;
          p->tok = (dv_tok_t){ DV_TOK_OP, '>', DV_KW_NONE, nl, start, i + 2U };
        }
      } else if (i + 1U < end && src[i + 1U] == '=') {
        p->pos = i + 2U;
        p->tok = (dv_tok_t){ DV_TOK_OP, '>', DV_KW_NONE, nl, start, i + 2U };
      } else {
        p->pos = i + 1U;
        p->tok = (dv_tok_t){ DV_TOK_PUNC, '>', DV_KW_NONE, nl, start, i + 1U };
      }
      p->allow_regex = true;
      return true;
    case '#': {
      uint32_t e = i + 1U;
      if (e >= end || !dv_is_id_start(src[e])) return false;
      while (e < end && dv_is_id_cont(src[e])) e++;
      if (e < end && (src[e] == '\\' || src[e] >= 0x80U)) return false;
      p->pos = e;
      p->tok = (dv_tok_t){ DV_TOK_PRIVATE, '#', DV_KW_NONE, nl, start, e };
      p->allow_regex = false;
      return true;
    }
    case '/':
      if (p->allow_regex) {
        i++;
        bool in_class = false;
        while (i < end) {
          const uint8_t rc = src[i];
          if (rc == '\n' || rc == '\r') return false;
          if (rc == '\\') {
            if (i + 1U >= end || src[i + 1U] == '\n' || src[i + 1U] == '\r') return false;
            i += 2U;
            continue;
          }
          if (rc == '[') in_class = true;
          else if (rc == ']') in_class = false;
          else if (rc == '/' && !in_class) {
            i++;
            /* Regex flags: only valid, non-duplicate ASCII flag letters */
            uint32_t flag_mask = 0;
            while (i < end && ((src[i] >= 'a' && src[i] <= 'z') || (src[i] >= 'A' && src[i] <= 'Z'))) {
              const uint8_t fl = src[i];
              if (fl != 'd' && fl != 'g' && fl != 'i' && fl != 'm' && fl != 's' && fl != 'u' && fl != 'v' && fl != 'y') return false;
              const uint32_t bit = 1U << (uint32_t)(fl - 'a');
              if (flag_mask & bit) return false;
              flag_mask |= bit;
              i++;
            }
            if (i < end && dv_is_id_cont(src[i])) return false;
            p->pos = i;
            p->tok = (dv_tok_t){ DV_TOK_REGEX, '/', DV_KW_NONE, nl, start, i };
            p->allow_regex = false;
            return true;
          }
          i++;
        }
        return false;
      }
      if (i + 1U < end && src[i + 1U] == '=') {
        p->pos = i + 2U;
        p->tok = (dv_tok_t){ DV_TOK_ASSIGN, '/', DV_KW_NONE, nl, start, i + 2U };
      } else {
        p->pos = i + 1U;
        p->tok = (dv_tok_t){ DV_TOK_PUNC, '/', DV_KW_NONE, nl, start, i + 1U };
      }
      p->allow_regex = true;
      return true;
    default:
      return false;
  }
}

static inline bool dv_next(dv_t *p) {
  if (p->steps >= p->max_steps) return false;
  p->steps++;
  const uint8_t *src = p->src;
  const uint32_t end = p->end;
  bool nl = false;
  uint32_t i = dv_skip_ws(src, end, p->pos, &nl);
  if (i >= end) {
    p->pos = i;
    p->tok = (dv_tok_t){ DV_TOK_EOF, 0, DV_KW_NONE, nl, i, i };
    return true;
  }
  const uint8_t c = src[i];
  if (dv_is_id_start(c)) {
    const uint32_t start = i++;
#if !defined(TMT_SCALAR_SCANS) && !defined(CBMC) && defined(TMT_SIMD_SCAN_H) && \
    ((defined(__aarch64__) || defined(_M_ARM64)) || (defined(__x86_64__) && defined(__SSE2__)))
    while (i + 16U <= end && dv_is_id_cont(src[i])) {
      const unsigned run = tmt_ident_run(src + i);
      i += run;
      if (run < 16U) break;
    }
#endif
    while (i < end && dv_is_id_cont(src[i])) i++;
    if (i < end && (src[i] == '\\' || src[i] >= 0x80U)) return false;
    const uint8_t kw = dv_classify_kw(src + start, i - start);
    p->pos = i;
    p->tok = (dv_tok_t){ DV_TOK_ID, c, kw, nl, start, i };
    p->allow_regex = dv_kw_allow_regex[kw] != 0;
    return true;
  }
  if (c == '(' || c == '[' || c == '{' || c == ',' || c == ';' || c == ':') {
    p->pos = i + 1U;
    p->tok = (dv_tok_t){ DV_TOK_PUNC, c, DV_KW_NONE, nl, i, i + 1U };
    p->allow_regex = true;
    return true;
  }
  if (c == ')' || c == ']' || c == '}') {
    p->pos = i + 1U;
    p->tok = (dv_tok_t){ DV_TOK_PUNC, c, DV_KW_NONE, nl, i, i + 1U };
    p->allow_regex = false;
    return true;
  }
  return dv_next_slow(p, i, nl);
}

/* Forward declarations */
static bool dv_parse_expr_ex(dv_t *p, uint32_t depth, bool allow_comma, bool allow_in, uint8_t *lval_out);
static inline bool dv_parse_expr(dv_t *p, uint32_t depth, bool allow_comma, bool allow_in) {
  return dv_parse_expr_ex(p, depth, allow_comma, allow_in, NULL);
}
static bool dv_parse_stmt(dv_t *p, uint32_t depth);
static bool dv_parse_block(dv_t *p, uint32_t depth);
static bool dv_parse_type(dv_t *p, uint32_t depth);
static bool dv_parse_binding_pattern(dv_t *p, uint32_t depth);
static inline bool dv_is_word(const dv_t *p, const char *w, uint32_t len);

static inline bool dv_is_binding_id(const dv_t *p)
  _requires(p->tok.kw < DV_KW_COUNT)
  _ensures(return ==> (p->tok.kind == DV_TOK_ID && !(p->in_async && p->tok.kw == DV_KW_AWAIT)))
{
  if (p->tok.kind != DV_TOK_ID) return false;
  if (dv_kw_reserved[p->tok.kw]) return false;
  if (p->in_async && p->tok.kw == DV_KW_AWAIT) return false;
  return true;
}

static inline bool dv_is_eval_or_arguments(_array const uint8_t *src, uint32_t end, uint32_t start, uint32_t tok_end)
  _requires(src._length == end && start <= tok_end && tok_end <= end)
  _ensures(return == (
    (tok_end - start == 4U && src[start] == 'e' && src[start + 1U] == 'v' && src[start + 2U] == 'a' && src[start + 3U] == 'l') ||
    (tok_end - start == 9U && src[start] == 'a' && src[start + 1U] == 'r' && src[start + 2U] == 'g' &&
     src[start + 3U] == 'u' && src[start + 4U] == 'm' && src[start + 5U] == 'e' &&
     src[start + 6U] == 'n' && src[start + 7U] == 't' && src[start + 8U] == 's')))
{
  (void)end;
  const uint32_t len = tok_end - start;
  if (len == 4U) {
    return src[start] == 'e' && src[start + 1U] == 'v' && src[start + 2U] == 'a' && src[start + 3U] == 'l';
  }
  if (len == 9U) {
    return src[start] == 'a' && src[start + 1U] == 'r' && src[start + 2U] == 'g' &&
           src[start + 3U] == 'u' && src[start + 4U] == 'm' && src[start + 5U] == 'e' &&
           src[start + 6U] == 'n' && src[start + 7U] == 't' && src[start + 8U] == 's';
  }
  return false;
}

static inline bool dv_is_strict_binding_id(const dv_t *p) {
  if (!dv_is_binding_id(p)) return false;
  return !dv_is_eval_or_arguments(p->src, p->end, p->tok.start, p->tok.end);
}

static inline bool dv_consume_gt(dv_t *p) {
  if (dv_is_punc(p, '>')) return dv_next(p);
  if ((p->tok.kind == DV_TOK_OP || p->tok.kind == DV_TOK_ASSIGN) && p->tok.ch == '>') {
    p->pos = p->tok.start + 1U;
    p->allow_regex = false;
    return dv_next(p);
  }
  return false;
}

static inline bool dv_starts_gt(const dv_t *p)
  _ensures(return == ((p->tok.kind == DV_TOK_PUNC && p->tok.ch == 62) || ((p->tok.kind == DV_TOK_OP || p->tok.kind == DV_TOK_ASSIGN) && p->tok.ch == 62)))
{
  return dv_is_punc(p, '>') || ((p->tok.kind == DV_TOK_OP || p->tok.kind == DV_TOK_ASSIGN) && p->tok.ch == '>');
}

/* Parse `<T, U extends V = W>` */
static bool dv_parse_type_params(dv_t *p, uint32_t depth) {
  if (depth > DV_MAX_DEPTH || !dv_is_punc(p, '<')) return false;
  if (!dv_next(p)) return false;
  if (dv_starts_gt(p)) return false;
  for (;;) {
    if (dv_is_kw(p, DV_KW_CONST) && !dv_next(p)) return false;
    if (dv_is_kw(p, DV_KW_IN) && !dv_next(p)) return false;
    if (p->tok.kind == DV_TOK_ID && p->tok.end - p->tok.start == 3 && !memcmp(p->src + p->tok.start, "out", 3)) {
      if (!dv_next(p)) return false;
    }
    if (p->tok.kind != DV_TOK_ID || dv_kw_reserved[p->tok.kw]) return false;
    if (!dv_next(p)) return false;
    if (dv_is_kw(p, DV_KW_EXTENDS)) {
      if (!dv_next(p) || !dv_parse_type(p, depth + 1U)) return false;
    }
    if (p->tok.kind == DV_TOK_ASSIGN && p->tok.ch == '=' && p->tok.end - p->tok.start == 1U) {
      if (!dv_next(p) || !dv_parse_type(p, depth + 1U)) return false;
    }
    if (dv_is_punc(p, ',')) {
      if (!dv_next(p)) return false;
      if (dv_starts_gt(p)) break;
    } else if (dv_starts_gt(p)) {
      break;
    } else {
      return false;
    }
  }
  return dv_consume_gt(p);
}

static bool dv_parse_type_args(dv_t *p, uint32_t depth) {
  if (depth > DV_MAX_DEPTH || !dv_is_punc(p, '<')) return false;
  if (!dv_next(p)) return false;
  if (dv_starts_gt(p)) return false;
  for (;;) {
    if (!dv_parse_type(p, depth + 1U)) return false;
    if (dv_is_punc(p, ',')) {
      if (!dv_next(p)) return false;
      if (dv_starts_gt(p)) break;
    } else if (dv_starts_gt(p)) {
      break;
    } else {
      return false;
    }
  }
  return dv_consume_gt(p);
}

static bool dv_parse_type_param_list(dv_t *p, uint32_t depth) {
  if (depth > DV_MAX_DEPTH || !dv_is_punc(p, '(')) return false;
  if (!dv_next(p)) return false;
  while (!dv_is_punc(p, ')')) {
    if (p->tok.kind == DV_TOK_EOF) return false;
    if (p->tok.kind == DV_TOK_DOTDOTDOT && !dv_next(p)) return false;
    if (!dv_parse_binding_pattern(p, depth + 1U)) return false;
    if (dv_is_punc(p, '?') && !dv_next(p)) return false;
    if (dv_is_punc(p, ':')) {
      if (!dv_next(p) || !dv_parse_type(p, depth + 1U)) return false;
    }
    if (dv_is_punc(p, ',')) {
      if (!dv_next(p)) return false;
      if (dv_is_punc(p, ')')) break;
    } else if (!dv_is_punc(p, ')')) {
      return false;
    }
  }
  return dv_next(p);
}

static bool dv_parse_type_object(dv_t *p, uint32_t depth) {
  if (depth > DV_MAX_DEPTH || !dv_is_punc(p, '{')) return false;
  if (!dv_next(p)) return false;
  while (!dv_is_punc(p, '}')) {
    if (p->tok.kind == DV_TOK_EOF) return false;
    if (dv_is_punc(p, ';') || dv_is_punc(p, ',')) { if (!dv_next(p)) return false; continue; }
    if ((dv_is_punc(p, '+') || dv_is_punc(p, '-')) && !dv_next(p)) return false;
    if (dv_is_kw(p, DV_KW_READONLY) && !dv_next(p)) return false;
    if (dv_is_kw(p, DV_KW_NEW) && !dv_next(p)) return false;
    if (dv_is_punc(p, '<')) {
      if (!dv_parse_type_params(p, depth + 1U)) return false;
      if (!dv_parse_type_param_list(p, depth + 1U)) return false;
      if (dv_is_punc(p, ':')) {
        if (!dv_next(p) || !dv_parse_type(p, depth + 1U)) return false;
      }
    } else if (dv_is_punc(p, '(')) {
      if (!dv_parse_type_param_list(p, depth + 1U)) return false;
      if (dv_is_punc(p, ':')) {
        if (!dv_next(p) || !dv_parse_type(p, depth + 1U)) return false;
      }
    } else if (dv_is_punc(p, '[')) {
      if (!dv_next(p)) return false;
      /* Index signature `[k: string]: V`, mapped type `[K in keyof T as ...]: V`, or computed key `[Sym.foo]?: V` */
      dv_mark_t m = dv_save(p);
      if (p->tok.kind == DV_TOK_ID) {
        if (!dv_next(p)) return false;
        if (dv_is_kw(p, DV_KW_IN)) {
          if (!dv_next(p) || !dv_parse_type(p, depth + 1U)) return false;
          if (dv_is_kw(p, DV_KW_AS)) {
            if (!dv_next(p) || !dv_parse_type(p, depth + 1U)) return false;
          }
        } else if (dv_is_punc(p, ':')) {
          if (!dv_next(p) || !dv_parse_type(p, depth + 1U)) return false;
        } else {
          dv_restore(p, m);
          if (!dv_parse_expr(p, depth + 1U, false, true)) return false;
        }
      } else {
        if (!dv_parse_expr(p, depth + 1U, false, true)) return false;
      }
      if (!dv_is_punc(p, ']') || !dv_next(p)) return false;
      if ((dv_is_punc(p, '+') || dv_is_punc(p, '-')) && !dv_next(p)) return false;
      if (dv_is_punc(p, '?') && !dv_next(p)) return false;
      if (dv_is_punc(p, '<')) {
        if (!dv_parse_type_params(p, depth + 1U)) return false;
      }
      if (dv_is_punc(p, '(')) {
        if (!dv_parse_type_param_list(p, depth + 1U)) return false;
      }
      if (dv_is_punc(p, ':')) {
        if (!dv_next(p) || !dv_parse_type(p, depth + 1U)) return false;
      }
    } else {
      if ((dv_is_kw(p, DV_KW_GET) || dv_is_kw(p, DV_KW_SET))) {
        dv_mark_t gm = dv_save(p);
        if (!dv_next(p)) return false;
        if (p->tok.kind != DV_TOK_ID && p->tok.kind != DV_TOK_STR && p->tok.kind != DV_TOK_NUM && !dv_is_punc(p, '[')) {
          dv_restore(p, gm);
        }
      }
      if (p->tok.kind == DV_TOK_ID || p->tok.kind == DV_TOK_STR || p->tok.kind == DV_TOK_NUM) {
        if (!dv_next(p)) return false;
      } else {
        return false;
      }
      if (dv_is_punc(p, '?') && !dv_next(p)) return false;
      if (dv_is_punc(p, '<')) {
        if (!dv_parse_type_params(p, depth + 1U)) return false;
      }
      if (dv_is_punc(p, '(')) {
        if (!dv_parse_type_param_list(p, depth + 1U)) return false;
      }
      if (dv_is_punc(p, ':')) {
        if (!dv_next(p) || !dv_parse_type(p, depth + 1U)) return false;
      }
    }
    if (dv_is_punc(p, ';') || dv_is_punc(p, ',')) {
      if (!dv_next(p)) return false;
    } else if (!dv_is_punc(p, '}') && !p->tok.had_nl) {
      return false;
    }
  }
  return dv_next(p);
}

static bool dv_parse_type_primary(dv_t *p, uint32_t depth) {
  if (depth > DV_MAX_DEPTH) return false;
  if (dv_is_kw(p, DV_KW_KEYOF) || dv_is_kw(p, DV_KW_READONLY) || dv_is_kw(p, DV_KW_UNIQUE) ||
      dv_is_kw(p, DV_KW_INFER) || dv_is_punc(p, '-') || dv_is_punc(p, '+')) {
    const bool is_infer = dv_is_kw(p, DV_KW_INFER);
    if (!dv_next(p)) return false;
    if (!dv_parse_type_primary(p, depth + 1U)) return false;
    if (is_infer && dv_is_kw(p, DV_KW_EXTENDS)) {
      if (!dv_next(p) || !dv_parse_type(p, depth + 1U)) return false;
    }
    goto postfix;
  }
  if (dv_is_kw(p, DV_KW_TYPEOF)) {
    if (!dv_next(p)) return false;
    if (p->tok.kind != DV_TOK_ID) return false;
    if (!dv_next(p)) return false;
    while (dv_is_punc(p, '.')) {
      if (!dv_next(p) || p->tok.kind != DV_TOK_ID || !dv_next(p)) return false;
    }
    if (dv_is_punc(p, '<')) {
      if (!dv_parse_type_args(p, depth + 1U)) return false;
    }
    goto postfix;
  }
  if (dv_is_kw(p, DV_KW_NEW) || dv_is_kw(p, DV_KW_ABSTRACT)) {
    if (dv_is_kw(p, DV_KW_ABSTRACT) && !dv_next(p)) return false;
    if (!dv_is_kw(p, DV_KW_NEW) || !dv_next(p)) return false;
    if (dv_is_punc(p, '<') && !dv_parse_type_params(p, depth + 1U)) return false;
    if (!dv_parse_type_param_list(p, depth + 1U)) return false;
    if (p->tok.kind != DV_TOK_ARROW || !dv_next(p)) return false;
    return dv_parse_type(p, depth + 1U);
  }
  if (dv_is_punc(p, '<')) {
    if (!dv_parse_type_params(p, depth + 1U)) return false;
    if (!dv_parse_type_param_list(p, depth + 1U)) return false;
    if (p->tok.kind != DV_TOK_ARROW || !dv_next(p)) return false;
    return dv_parse_type(p, depth + 1U);
  }
  if (dv_is_punc(p, '(')) {
    dv_mark_t m = dv_save(p);
    if (dv_parse_type_param_list(p, depth + 1U) && p->tok.kind == DV_TOK_ARROW) {
      if (!dv_next(p)) return false;
      return dv_parse_type(p, depth + 1U);
    }
    dv_restore(p, m);
    if (!dv_next(p)) return false;
    if (!dv_parse_type(p, depth + 1U)) return false;
    if (!dv_is_punc(p, ')') || !dv_next(p)) return false;
    goto postfix;
  }
  if (dv_is_punc(p, '[')) {
    if (!dv_next(p)) return false;
    while (!dv_is_punc(p, ']')) {
      if (p->tok.kind == DV_TOK_EOF) return false;
      if (p->tok.kind == DV_TOK_DOTDOTDOT && !dv_next(p)) return false;
      if (p->tok.kind == DV_TOK_ID) {
        dv_mark_t m = dv_save(p);
        if (!dv_next(p)) return false;
        if (dv_is_punc(p, '?') && !dv_next(p)) return false;
        if (dv_is_punc(p, ':')) {
          if (!dv_next(p)) return false;
        } else {
          dv_restore(p, m);
        }
      }
      if (!dv_parse_type(p, depth + 1U)) return false;
      if (dv_is_punc(p, '?') && !dv_next(p)) return false;
      if (dv_is_punc(p, ',')) {
        if (!dv_next(p)) return false;
        if (dv_is_punc(p, ']')) break;
      } else if (!dv_is_punc(p, ']')) {
        return false;
      }
    }
    if (!dv_next(p)) return false;
    goto postfix;
  }
  if (dv_is_punc(p, '{')) {
    if (!dv_parse_type_object(p, depth + 1U)) return false;
    goto postfix;
  }
  if (p->tok.kind == DV_TOK_STR || p->tok.kind == DV_TOK_NUM || p->tok.kind == DV_TOK_TPL_FULL) {
    if (!dv_next(p)) return false;
    goto postfix;
  }
  if (p->tok.kind == DV_TOK_TPL_HEAD) {
    for (;;) {
      if (!dv_next(p) || !dv_parse_type(p, depth + 1U)) return false;
      if (!dv_is_punc(p, '}')) return false;
      p->pos = p->tok.end;
      if (!dv_scan_template_tail(p, p->tok.start)) return false;
      if (p->tok.kind == DV_TOK_TPL_FULL) {
        if (!dv_next(p)) return false;
        break;
      }
    }
    goto postfix;
  }
  if (p->tok.kind == DV_TOK_ID) {
    if (dv_kw_reserved[p->tok.kw] && !dv_is_kw(p, DV_KW_NULL) && !dv_is_kw(p, DV_KW_THIS) && !dv_is_kw(p, DV_KW_TRUE) &&
        !dv_is_kw(p, DV_KW_FALSE) && !dv_is_kw(p, DV_KW_VOID)) return false;
    if (!dv_next(p)) return false;
    while (dv_is_punc(p, '.')) {
      if (!dv_next(p) || p->tok.kind != DV_TOK_ID || !dv_next(p)) return false;
    }
    if (dv_is_punc(p, '<')) {
      if (!dv_parse_type_args(p, depth + 1U)) return false;
    }
    goto postfix;
  }
  return false;

postfix:
  while (dv_is_punc(p, '[')) {
    const bool nl = p->tok.had_nl;
    dv_mark_t m = dv_save(p);
    if (!dv_next(p)) return false;
    if (!dv_is_punc(p, ']')) {
      if (!dv_parse_type(p, depth + 1U) || !dv_is_punc(p, ']')) {
        if (nl) { dv_restore(p, m); break; }
        return false;
      }
    }
    if (!dv_next(p)) return false;
    if (nl && (dv_is_punc(p, '?') || dv_is_punc(p, ':') || dv_is_punc(p, '(') || dv_is_punc(p, '<'))) {
      dv_restore(p, m);
      break;
    }
  }
  return true;
}

static bool dv_parse_type(dv_t *p, uint32_t depth) {
  if (depth > DV_MAX_DEPTH) return false;
  if ((dv_is_punc(p, '|') || dv_is_punc(p, '&')) && !dv_next(p)) return false;
  if (!dv_parse_type_primary(p, depth + 1U)) return false;
  while (dv_is_punc(p, '|') || dv_is_punc(p, '&')) {
    if (!dv_next(p) || !dv_parse_type_primary(p, depth + 1U)) return false;
  }
  if (dv_is_kw(p, DV_KW_IS)) {
    if (!dv_next(p) || !dv_parse_type(p, depth + 1U)) return false;
  }
  if (dv_is_kw(p, DV_KW_EXTENDS)) {
    dv_mark_t m = dv_save(p);
    if (!dv_next(p)) return false;
    if (dv_is_punc(p, '?') || dv_is_punc(p, ':')) {
      dv_restore(p, m);
      return true;
    }
    if (!dv_parse_type(p, depth + 1U)) return false;
    if (!dv_is_punc(p, '?') || !dv_next(p)) return false;
    if (!dv_parse_type(p, depth + 1U)) return false;
    if (!dv_is_punc(p, ':') || !dv_next(p)) return false;
    if (!dv_parse_type(p, depth + 1U)) return false;
  }
  return true;
}

static bool dv_parse_binding_pattern(dv_t *p, uint32_t depth) {
  if (depth > DV_MAX_DEPTH) return false;
  if (dv_is_strict_binding_id(p) || dv_is_kw(p, DV_KW_THIS)) {
    return dv_next(p);
  }
  if (dv_is_punc(p, '[')) {
    if (!dv_next(p)) return false;
    while (!dv_is_punc(p, ']')) {
      if (p->tok.kind == DV_TOK_EOF) return false;
      if (dv_is_punc(p, ',')) { if (!dv_next(p)) return false; continue; }
      if (p->tok.kind == DV_TOK_DOTDOTDOT) {
        if (!dv_next(p) || !dv_parse_binding_pattern(p, depth + 1U)) return false;
        /* Rest element must be last (no trailing comma or subsequent element). */
        if (!dv_is_punc(p, ']')) return false;
        break;
      }
      if (!dv_parse_binding_pattern(p, depth + 1U)) return false;
      if (p->tok.kind == DV_TOK_ASSIGN && p->tok.ch == '=' && p->tok.end - p->tok.start == 1U) {
        if (!dv_next(p) || !dv_parse_expr(p, depth + 1U, false, true)) return false;
      }
      if (dv_is_punc(p, ',')) {
        if (!dv_next(p)) return false;
      } else if (!dv_is_punc(p, ']')) {
        return false;
      }
    }
    return dv_next(p);
  }
  if (dv_is_punc(p, '{')) {
    if (!dv_next(p)) return false;
    while (!dv_is_punc(p, '}')) {
      if (p->tok.kind == DV_TOK_EOF) return false;
      if (p->tok.kind == DV_TOK_DOTDOTDOT) {
        if (!dv_next(p) || !dv_parse_binding_pattern(p, depth + 1U)) return false;
        /* Rest property must be last (no trailing comma or subsequent property). */
        if (!dv_is_punc(p, '}')) return false;
        break;
      } else {
        if (dv_is_punc(p, '[')) {
          if (!dv_next(p) || !dv_parse_expr(p, depth + 1U, true, true) || !dv_is_punc(p, ']') || !dv_next(p)) return false;
          if (!dv_is_punc(p, ':') || !dv_next(p) || !dv_parse_binding_pattern(p, depth + 1U)) return false;
        } else if (p->tok.kind == DV_TOK_STR || p->tok.kind == DV_TOK_NUM) {
          if (!dv_next(p) || !dv_is_punc(p, ':') || !dv_next(p) || !dv_parse_binding_pattern(p, depth + 1U)) return false;
        } else if (p->tok.kind == DV_TOK_ID) {
          const bool ok_shorthand = dv_is_strict_binding_id(p);
          if (!dv_next(p)) return false;
          if (dv_is_punc(p, ':')) {
            if (!dv_next(p) || !dv_parse_binding_pattern(p, depth + 1U)) return false;
          } else if (!ok_shorthand) {
            return false;
          }
        } else {
          return false;
        }
        if (p->tok.kind == DV_TOK_ASSIGN && p->tok.ch == '=' && p->tok.end - p->tok.start == 1U) {
          if (!dv_next(p) || !dv_parse_expr(p, depth + 1U, false, true)) return false;
        }
      }
      if (dv_is_punc(p, ',')) {
        if (!dv_next(p)) return false;
        if (dv_is_punc(p, '}')) break;
      } else if (!dv_is_punc(p, '}')) {
        return false;
      }
    }
    return dv_next(p);
  }
  return false;
}

static bool dv_parse_fn_params(dv_t *p, uint32_t depth) {
  if (depth > DV_MAX_DEPTH || !dv_is_punc(p, '(')) return false;
  if (!dv_next(p)) return false;
  while (!dv_is_punc(p, ')')) {
    if (p->tok.kind == DV_TOK_EOF) return false;
    bool is_rest = false;
    if (p->tok.kind == DV_TOK_DOTDOTDOT) {
      is_rest = true;
      if (!dv_next(p)) return false;
    }
    if (!dv_parse_binding_pattern(p, depth + 1U)) return false;
    if (dv_is_punc(p, '?') && !dv_next(p)) return false;
    if (dv_is_punc(p, ':')) {
      if (!dv_next(p) || !dv_parse_type(p, depth + 1U)) return false;
    }
    if (p->tok.kind == DV_TOK_ASSIGN && p->tok.ch == '=' && p->tok.end - p->tok.start == 1U) {
      if (is_rest) return false;
      if (!dv_next(p) || !dv_parse_expr(p, depth + 1U, false, true)) return false;
    }
    if (dv_is_punc(p, ',')) {
      if (!dv_next(p)) return false;
      if (dv_is_punc(p, ')')) break;
    } else if (!dv_is_punc(p, ')')) {
      return false;
    }
  }
  return dv_next(p);
}

static bool dv_parse_fn_tail(dv_t *p, uint32_t depth, bool is_async, bool is_gen) {
  if (dv_is_punc(p, '<') && !dv_parse_type_params(p, depth + 1U)) return false;
  const bool prev_async = p->in_async, prev_gen = p->in_gen, prev_loop = p->in_loop, prev_sw = p->in_switch, prev_fn = p->in_fn;
  const uint32_t prev_label = p->label_base;
  p->in_async = is_async;
  p->in_gen = is_gen;
  p->in_loop = false;
  p->in_switch = false; p->label_base = p->label_count;
  p->in_fn = true;
  bool ok = dv_parse_fn_params(p, depth + 1U);
  if (ok && dv_is_punc(p, ':')) {
    ok = dv_next(p) && dv_parse_type(p, depth + 1U);
  }
  if (ok) ok = dv_parse_block(p, depth + 1U);
  p->in_async = prev_async;
  p->in_gen = prev_gen;
  p->in_loop = prev_loop;
  p->in_switch = prev_sw; p->label_base = prev_label;
  p->in_fn = prev_fn;
  return ok;
}

static bool dv_parse_args(dv_t *p, uint32_t depth) {
  if (!dv_is_punc(p, '(') || !dv_next(p)) return false;
  while (!dv_is_punc(p, ')')) {
    if (p->tok.kind == DV_TOK_EOF) return false;
    if (p->tok.kind == DV_TOK_DOTDOTDOT && !dv_next(p)) return false;
    if (!dv_parse_expr(p, depth + 1U, false, true)) return false;
    if (dv_is_punc(p, ',')) {
      if (!dv_next(p)) return false;
      if (dv_is_punc(p, ')')) break;
    } else if (!dv_is_punc(p, ')')) {
      return false;
    }
  }
  return dv_next(p);
}

static bool dv_parse_unary(dv_t *p, uint32_t depth, bool *lval_out);

static bool dv_parse_primary(dv_t *p, uint32_t depth, bool *lval_out) {
  if (lval_out) *lval_out = false;
  if (depth > DV_MAX_DEPTH) return false;

  /* Arrow function with type params: `<T>(...) => ...` OR prefix `<Type>expr` assertion */
  if (dv_is_punc(p, '<')) {
    dv_mark_t m = dv_save(p);
    if (dv_parse_type_params(p, depth + 1U)) {
      const bool prev_async = p->in_async, prev_gen = p->in_gen, prev_loop = p->in_loop, prev_sw = p->in_switch, prev_fn = p->in_fn;
      const uint32_t prev_label = p->label_base;
      p->in_async = false; p->in_gen = false; p->in_loop = false; p->in_switch = false; p->label_base = p->label_count; p->in_fn = true;
      bool ok = dv_parse_fn_params(p, depth + 1U);
      if (ok && dv_is_punc(p, ':')) ok = dv_next(p) && dv_parse_type(p, depth + 1U);
      if (ok) ok = (p->tok.kind == DV_TOK_ARROW) && !p->tok.had_nl && dv_next(p);
      if (ok) ok = dv_is_punc(p, '{') ? dv_parse_block(p, depth + 1U) : dv_parse_expr(p, depth + 1U, false, true);
      p->in_async = prev_async; p->in_gen = prev_gen; p->in_loop = prev_loop; p->in_switch = prev_sw; p->label_base = prev_label; p->in_fn = prev_fn;
      if (ok) return true;
    }
    dv_restore(p, m);
    if (!dv_next(p) || !dv_parse_type(p, depth + 1U) || !dv_is_punc(p, '>') || !dv_next(p)) return false;
    return dv_parse_unary(p, depth + 1U, NULL);
  }

  /* `async` function / arrow expression */
  if (dv_is_kw(p, DV_KW_ASYNC)) {
    dv_mark_t m = dv_save(p);
    if (!dv_next(p)) return false;
    if (!p->tok.had_nl) {
      if (dv_is_kw(p, DV_KW_FUNCTION)) {
        if (!dv_next(p)) return false;
        bool is_gen = false;
        if (dv_is_punc(p, '*')) { is_gen = true; if (!dv_next(p)) return false; }
        if (dv_is_binding_id(p) && !dv_next(p)) return false;
        return dv_parse_fn_tail(p, depth + 1U, true, is_gen);
      }
      if (dv_is_punc(p, '(') || dv_is_punc(p, '<') || dv_is_binding_id(p)) {
        const bool prev_async = p->in_async, prev_gen = p->in_gen, prev_loop = p->in_loop, prev_sw = p->in_switch, prev_fn = p->in_fn;
        const uint32_t prev_label = p->label_base;
        p->in_async = true; p->in_gen = false; p->in_loop = false; p->in_switch = false; p->label_base = p->label_count; p->in_fn = true;
        bool ok = true;
        if (dv_is_binding_id(p)) {
          ok = dv_next(p);
        } else {
          if (dv_is_punc(p, '<')) ok = dv_parse_type_params(p, depth + 1U);
          if (ok) ok = dv_parse_fn_params(p, depth + 1U);
          if (ok && dv_is_punc(p, ':')) ok = dv_next(p) && dv_parse_type(p, depth + 1U);
        }
        if (ok && p->tok.kind == DV_TOK_ARROW && !p->tok.had_nl) {
          ok = dv_next(p) && (dv_is_punc(p, '{') ? dv_parse_block(p, depth + 1U) : dv_parse_expr(p, depth + 1U, false, true));
          p->in_async = prev_async; p->in_gen = prev_gen; p->in_loop = prev_loop; p->in_switch = prev_sw; p->label_base = prev_label; p->in_fn = prev_fn;
          return ok;
        }
        p->in_async = prev_async; p->in_gen = prev_gen; p->in_loop = prev_loop; p->in_switch = prev_sw; p->label_base = prev_label; p->in_fn = prev_fn;
      }
    }
    dv_restore(p, m);
  }

  /* `function` expression */
  if (dv_is_kw(p, DV_KW_FUNCTION)) {
    if (!dv_next(p)) return false;
    bool is_gen = false;
    if (dv_is_punc(p, '*')) { is_gen = true; if (!dv_next(p)) return false; }
    if (dv_is_binding_id(p) && !dv_next(p)) return false;
    return dv_parse_fn_tail(p, depth + 1U, false, is_gen);
  }

  /* `new` expression */
  if (dv_is_kw(p, DV_KW_NEW)) {
    if (!dv_next(p)) return false;
    if (dv_is_punc(p, '.')) {
      /* new.target */
      return dv_next(p) && p->tok.kind == DV_TOK_ID && dv_next(p);
    }
    if (!dv_parse_primary(p, depth + 1U, NULL)) return false;
    /* Member/call chain after `new` handled by caller postfix loop */
    return true;
  }

  /* `import(specifier[, options])` or `import.meta` */
  if (dv_is_kw(p, DV_KW_IMPORT)) {
    if (!dv_next(p)) return false;
    if (dv_is_punc(p, '.')) {
      return dv_next(p) && dv_is_word(p, "meta", 4) && dv_next(p);
    }
    if (!dv_is_punc(p, '(') || !dv_next(p) || !dv_parse_expr(p, depth + 1U, false, true)) return false;
    if (dv_is_punc(p, ',')) {
      if (!dv_next(p)) return false;
      if (!dv_is_punc(p, ')') && !dv_parse_expr(p, depth + 1U, false, true)) return false;
      if (dv_is_punc(p, ',') && !dv_next(p)) return false;
    }
    return dv_is_punc(p, ')') && dv_next(p);
  }

  /* Literals, `this`, `super`, identifiers, or single-param arrow `x => ...` */
  if (p->tok.kind == DV_TOK_NUM || p->tok.kind == DV_TOK_STR || p->tok.kind == DV_TOK_REGEX ||
      p->tok.kind == DV_TOK_TPL_FULL || dv_is_kw(p, DV_KW_TRUE) || dv_is_kw(p, DV_KW_FALSE) ||
      dv_is_kw(p, DV_KW_NULL) || dv_is_kw(p, DV_KW_THIS) || dv_is_kw(p, DV_KW_SUPER)) {
    return dv_next(p);
  }
  if (p->tok.kind == DV_TOK_TPL_HEAD) {
    for (;;) {
      if (!dv_next(p) || !dv_parse_expr(p, depth + 1U, true, true)) return false;
      if (!dv_is_punc(p, '}')) return false;
      p->pos = p->tok.end;
      if (!dv_scan_template_tail(p, p->tok.start)) return false;
      if (p->tok.kind == DV_TOK_TPL_FULL) return dv_next(p);
    }
  }
  if (dv_is_binding_id(p)) {
    if (!dv_next(p)) return false;
    if (p->tok.kind == DV_TOK_ARROW && !p->tok.had_nl) {
      const bool prev_async = p->in_async, prev_gen = p->in_gen, prev_loop = p->in_loop, prev_sw = p->in_switch, prev_fn = p->in_fn;
      const uint32_t prev_label = p->label_base;
      p->in_async = false; p->in_gen = false; p->in_loop = false; p->in_switch = false; p->label_base = p->label_count; p->in_fn = true;
      bool ok = dv_next(p) && (dv_is_punc(p, '{') ? dv_parse_block(p, depth + 1U) : dv_parse_expr(p, depth + 1U, false, true));
      p->in_async = prev_async; p->in_gen = prev_gen; p->in_loop = prev_loop; p->in_switch = prev_sw; p->label_base = prev_label; p->in_fn = prev_fn;
      return ok;
    }
    if (lval_out) *lval_out = true;
    return true;
  }

  /* Parenthesized expression or arrow function `(params)[: ret] => ...` */
  if (dv_is_punc(p, '(')) {
    /* Fast lookahead: only speculate arrow params if `(` starts like `()`, `(...`, `({`, `([`, or `(id [,:=?)])`. */
    uint32_t k = p->pos;
    while (k < p->end && (p->src[k] == ' ' || p->src[k] == '\t')) k++;
    bool maybe_arrow = false;
    if (k < p->end) {
      const uint8_t nc = p->src[k];
      if (nc == ')' || nc == '.' || nc == '{' || nc == '[' || nc == '\n' || nc == '\r' || nc == '/') {
        maybe_arrow = true;
      } else if (dv_is_id_start(nc)) {
        uint32_t ke = k + 1U;
        while (ke < p->end && dv_is_id_cont(p->src[ke])) ke++;
        while (ke < p->end && (p->src[ke] == ' ' || p->src[ke] == '\t')) ke++;
        if (ke < p->end) {
          const uint8_t ac = p->src[ke];
          if (ac == ')' || ac == ',' || ac == ':' || ac == '=' || ac == '?' || ac == '\n' || ac == '\r' || ac == '/') {
            maybe_arrow = true;
          }
        }
      }
    }
    if (maybe_arrow) {
      dv_mark_t m = dv_save(p);
      const bool prev_async = p->in_async, prev_gen = p->in_gen, prev_loop = p->in_loop, prev_sw = p->in_switch, prev_fn = p->in_fn;
      const uint32_t prev_label = p->label_base;
      p->in_async = false; p->in_gen = false; p->in_loop = false; p->in_switch = false; p->label_base = p->label_count; p->in_fn = true;
      bool ok = dv_parse_fn_params(p, depth + 1U);
      if (ok && dv_is_punc(p, ':')) ok = dv_next(p) && dv_parse_type(p, depth + 1U);
      if (ok && p->tok.kind == DV_TOK_ARROW && !p->tok.had_nl) {
        ok = dv_next(p) && (dv_is_punc(p, '{') ? dv_parse_block(p, depth + 1U) : dv_parse_expr(p, depth + 1U, false, true));
        p->in_async = prev_async; p->in_gen = prev_gen; p->in_loop = prev_loop; p->in_switch = prev_sw; p->label_base = prev_label; p->in_fn = prev_fn;
        return ok;
      }
      p->in_async = prev_async; p->in_gen = prev_gen; p->in_loop = prev_loop; p->in_switch = prev_sw; p->label_base = prev_label; p->in_fn = prev_fn;
      dv_restore(p, m);
    }
    if (!dv_next(p) || !dv_parse_expr(p, depth + 1U, true, true)) return false;
    return dv_is_punc(p, ')') && dv_next(p);
  }

  /* Array literal (also valid destructuring target `[a, b.c] = ...` when all elements are assignable) */
  if (dv_is_punc(p, '[')) {
    if (!dv_next(p)) return false;
    bool all_lval = true;
    while (!dv_is_punc(p, ']')) {
      if (p->tok.kind == DV_TOK_EOF) return false;
      if (dv_is_punc(p, ',')) { if (!dv_next(p)) return false; continue; }
      bool is_rest = false;
      if (p->tok.kind == DV_TOK_DOTDOTDOT) {
        is_rest = true;
        if (!dv_next(p)) return false;
      }
      uint8_t elem_lval = 0;
      if (!dv_parse_expr_ex(p, depth + 1U, false, true, &elem_lval)) return false;
      if (elem_lval == 0) all_lval = false;
      if (dv_is_punc(p, ',')) {
        if (is_rest) all_lval = false;
        if (!dv_next(p)) return false;
      } else if (!dv_is_punc(p, ']')) {
        return false;
      }
    }
    if (!dv_next(p)) return false;
    if (lval_out && all_lval) *lval_out = true;
    return true;
  }

  /* Object literal */
  if (dv_is_punc(p, '{')) {
    if (!dv_next(p)) return false;
    /* Also a destructuring target `{ a, b: c.d } = ...` when every value is assignable. */
    bool all_lval = true;
    while (!dv_is_punc(p, '}')) {
      if (p->tok.kind == DV_TOK_EOF) return false;
      if (p->tok.kind == DV_TOK_DOTDOTDOT) {
        all_lval = false;
        if (!dv_next(p) || !dv_parse_expr(p, depth + 1U, false, true)) return false;
      } else {
        bool is_async = false, is_gen = false;
        if (dv_is_kw(p, DV_KW_ASYNC)) {
          dv_mark_t am = dv_save(p);
          if (!dv_next(p)) return false;
          if (!p->tok.had_nl && (p->tok.kind == DV_TOK_ID || p->tok.kind == DV_TOK_STR || p->tok.kind == DV_TOK_NUM || dv_is_punc(p, '[') || dv_is_punc(p, '*'))) {
            is_async = true;
          } else {
            dv_restore(p, am);
          }
        }
        if (dv_is_punc(p, '*')) { is_gen = true; if (!dv_next(p)) return false; }
        if (!is_async && !is_gen && (dv_is_kw(p, DV_KW_GET) || dv_is_kw(p, DV_KW_SET))) {
          dv_mark_t gm = dv_save(p);
          if (!dv_next(p)) return false;
          if (p->tok.kind != DV_TOK_ID && p->tok.kind != DV_TOK_STR && p->tok.kind != DV_TOK_NUM && !dv_is_punc(p, '[')) {
            dv_restore(p, gm);
          }
        }
        bool shorthand_ok = false;
        if (dv_is_punc(p, '[')) {
          if (!dv_next(p) || !dv_parse_expr(p, depth + 1U, true, true) || !dv_is_punc(p, ']') || !dv_next(p)) return false;
        } else if (p->tok.kind == DV_TOK_STR || p->tok.kind == DV_TOK_NUM) {
          if (!dv_next(p)) return false;
        } else if (p->tok.kind == DV_TOK_ID) {
          shorthand_ok = dv_is_binding_id(p);
          const bool strict_id = dv_is_strict_binding_id(p);
          if (!dv_next(p)) return false;
          if (!strict_id && !dv_is_punc(p, ':')) all_lval = false;
        } else {
          return false;
        }
        if (dv_is_punc(p, '(') || dv_is_punc(p, '<')) {
          all_lval = false;
          if (!dv_parse_fn_tail(p, depth + 1U, is_async, is_gen)) return false;
        } else if (dv_is_punc(p, ':')) {
          if (is_async || is_gen) return false;
          uint8_t value_lval = 0;
          if (!dv_next(p) || !dv_parse_expr_ex(p, depth + 1U, false, true, &value_lval)) return false;
          if (value_lval == 0) all_lval = false;
        } else if (shorthand_ok && !is_async && !is_gen) {
          /* Shorthand property `{ x }` */
        } else {
          return false;
        }
      }
      if (dv_is_punc(p, ',')) {
        if (!dv_next(p)) return false;
        if (dv_is_punc(p, '}')) break;
      } else if (!dv_is_punc(p, '}')) {
        return false;
      }
    }
    if (lval_out && all_lval) *lval_out = true;
    return dv_next(p);
  }

  return false;
}

static bool dv_parse_postfix(dv_t *p, uint32_t depth, bool *lval_out) {
  bool lval = false;
  bool has_opt = false;
  const bool is_super = dv_is_kw(p, DV_KW_SUPER);
  const bool is_pattern = dv_is_punc(p, '[') || dv_is_punc(p, '{');
  if (!dv_parse_primary(p, depth + 1U, &lval)) return false;
  /* `[a]` and `{ a }` are targets of `=` only: not of `++`, `+=` or `!`. */
  if (is_pattern && lval && !(p->tok.kind == DV_TOK_ASSIGN && p->tok.end - p->tok.start == 1U) &&
      !dv_is_punc(p, ',') && !dv_is_punc(p, ']') && !dv_is_punc(p, '}') && !dv_is_kw(p, DV_KW_OF) && !dv_is_kw(p, DV_KW_IN)) lval = false;
  for (;;) {
    if (dv_is_punc(p, '.') || p->tok.kind == DV_TOK_QDOT) {
      const bool qdot = (p->tok.kind == DV_TOK_QDOT);
      if (qdot) has_opt = true;
      if (!dv_next(p)) return false;
      if (qdot && dv_is_punc(p, '[')) {
        if (!dv_next(p) || !dv_parse_expr(p, depth + 1U, true, true) || !dv_is_punc(p, ']') || !dv_next(p)) return false;
        lval = false;
      } else if (qdot && dv_is_punc(p, '(')) {
        if (!dv_parse_args(p, depth + 1U)) return false;
        lval = false;
      } else if (p->tok.kind == DV_TOK_ID || (p->tok.kind == DV_TOK_PRIVATE && !is_super && !has_opt)) {
        if (!dv_next(p)) return false;
        lval = !has_opt;
      } else {
        return false;
      }
    } else if (dv_is_punc(p, '[')) {
      if (!dv_next(p) || !dv_parse_expr(p, depth + 1U, true, true) || !dv_is_punc(p, ']') || !dv_next(p)) return false;
      lval = !has_opt;
    } else if (dv_is_punc(p, '(')) {
      if (!dv_parse_args(p, depth + 1U)) return false;
      lval = false;
    } else if (dv_is_punc(p, '!') && !p->tok.had_nl) {
      p->allow_regex = false; /* a `/` after a non-null assertion divides (`x! / y`) */
      if (!dv_next(p)) return false;
      /* TS non-null assertion preserves assignability of its operand (`obj.prop! |= flag`). */
    } else if (p->tok.kind == DV_TOK_INCDEC && !p->tok.had_nl) {
      if (!lval || !dv_next(p)) return false;
      lval = false;
      break; /* nothing can follow `x++` but a binary operator */
    } else if (p->tok.kind == DV_TOK_TPL_FULL && !p->tok.had_nl) {
      if (!dv_next(p)) return false;
      lval = false;
    } else if (p->tok.kind == DV_TOK_TPL_HEAD && !p->tok.had_nl) {
      for (;;) {
        if (!dv_next(p) || !dv_parse_expr(p, depth + 1U, true, true)) return false;
        if (!dv_is_punc(p, '}')) return false;
        p->pos = p->tok.end;
        if (!dv_scan_template_tail(p, p->tok.start)) return false;
        if (p->tok.kind == DV_TOK_TPL_FULL) { if (!dv_next(p)) return false; break; }
      }
      lval = false;
    } else if (dv_is_punc(p, '<')) {
      /* Speculative generic call `f<T>(args)` or tagged template `f<T>`...`` */
      dv_mark_t m = dv_save(p);
      if (dv_parse_type_args(p, depth + 1U) && (dv_is_punc(p, '(') || p->tok.kind == DV_TOK_TPL_FULL || p->tok.kind == DV_TOK_TPL_HEAD)) {
        lval = false;
        continue;
      }
      dv_restore(p, m);
      break;
    } else {
      break;
    }
  }
  if (lval_out) *lval_out = lval;
  return true;
}

static bool dv_parse_unary(dv_t *p, uint32_t depth, bool *lval_out) {
  if (lval_out) *lval_out = false;
  if (depth > DV_MAX_DEPTH) return false;
  if (p->tok.kind == DV_TOK_INCDEC) {
    bool sub_lval = false;
    return dv_next(p) && dv_parse_unary(p, depth + 1U, &sub_lval) && sub_lval;
  }
  if (dv_is_punc(p, '!') || dv_is_punc(p, '~') || dv_is_punc(p, '+') || dv_is_punc(p, '-') ||
      dv_is_kw(p, DV_KW_TYPEOF) || dv_is_kw(p, DV_KW_VOID) || dv_is_kw(p, DV_KW_DELETE)) {
    const bool is_delete = dv_is_kw(p, DV_KW_DELETE);
    const uint32_t from = p->tok.start;
    if (!dv_next(p) || !dv_parse_unary(p, depth + 1U, NULL)) return false;
    /* `delete this.#x` is an error. */
    return !is_delete || !memchr(p->src + from, '#', p->tok.start - from);
  }
  if (dv_is_kw(p, DV_KW_AWAIT)) {
    if (!p->in_async) return false;
    return dv_next(p) && dv_parse_unary(p, depth + 1U, NULL);
  }
  if (dv_is_kw(p, DV_KW_YIELD)) {
    if (!p->in_gen) return false;
    if (!dv_next(p)) return false;
    if (!p->tok.had_nl && dv_is_punc(p, '*')) {
      return dv_next(p) && dv_parse_expr(p, depth + 1U, false, true);
    }
    if (!p->tok.had_nl && !dv_is_punc(p, ';') && !dv_is_punc(p, '}') && !dv_is_punc(p, ')') && !dv_is_punc(p, ',') && p->tok.kind != DV_TOK_EOF) {
      return dv_parse_expr(p, depth + 1U, false, true);
    }
    return true;
  }
  return dv_parse_postfix(p, depth + 1U, lval_out);
}

static bool dv_is_binary_op(const dv_t *p, bool allow_in)
  _ensures(p->tok.kind == DV_TOK_OP ==> return)
  _ensures((p->tok.kind == DV_TOK_ID && p->tok.kw == DV_KW_INSTANCEOF) ==> return)
  _ensures((allow_in && p->tok.kind == DV_TOK_ID && p->tok.kw == DV_KW_IN) ==> return)
  _ensures((p->tok.kind != DV_TOK_OP && p->tok.kind != DV_TOK_PUNC && p->tok.kind != DV_TOK_ID) ==> !return)
{
  if (p->tok.kind == DV_TOK_OP) return true;
  if (p->tok.kind == DV_TOK_PUNC) {
    const uint8_t c = p->tok.ch;
    return c == '+' || c == '-' || c == '*' || c == '/' || c == '%' || c == '&' || c == '|' || c == '^' || c == '<' || c == '>';
  }
  if (dv_is_kw(p, DV_KW_INSTANCEOF)) return true;
  if (allow_in && dv_is_kw(p, DV_KW_IN)) return true;
  return false;
}

static bool dv_parse_expr_ex(dv_t *p, uint32_t depth, bool allow_comma, bool allow_in, uint8_t *lval_out) {
  if (lval_out) *lval_out = 0;
  if (depth > DV_MAX_DEPTH) return false;
  bool first_iter = true;
  for (;;) {
    bool lhs_lval = false;
    if (!dv_parse_unary(p, depth + 1U, &lhs_lval)) return false;
    for (;;) {
      if ((dv_is_kw(p, DV_KW_AS) || dv_is_kw(p, DV_KW_SATISFIES)) && !p->tok.had_nl) {
        lhs_lval = false;
        if (!dv_next(p)) return false;
        if (dv_is_kw(p, DV_KW_CONST)) {
          if (!dv_next(p)) return false;
        } else if (!dv_parse_type(p, depth + 1U)) {
          return false;
        }
        continue;
      }
      if (dv_is_binary_op(p, allow_in)) {
        lhs_lval = false;
        if (!dv_next(p) || !dv_parse_unary(p, depth + 1U, NULL)) return false;
        continue;
      }
      if (p->tok.kind == DV_TOK_ASSIGN) {
        if (!lhs_lval) return false;
        lhs_lval = false;
        if (!dv_next(p) || !dv_parse_expr(p, depth + 1U, false, allow_in)) return false;
        break;
      }
      if (dv_is_punc(p, '?')) {
        lhs_lval = false;
        if (!dv_next(p) || !dv_parse_expr(p, depth + 1U, true, true)) return false;
        if (!dv_is_punc(p, ':') || !dv_next(p)) return false;
        if (!dv_parse_expr(p, depth + 1U, false, allow_in)) return false;
        break;
      }
      break;
    }
    if (allow_comma && dv_is_punc(p, ',')) {
      first_iter = false;
      if (!dv_next(p)) return false;
      continue;
    }
    if (lval_out && first_iter && lhs_lval) *lval_out = 1;
    return true;
  }
}

static inline bool dv_stmt_end(dv_t *p) {
  if (dv_is_punc(p, ';')) return dv_next(p);
  if (dv_is_punc(p, '}') || p->tok.kind == DV_TOK_EOF || p->tok.had_nl) return true;
  return false;
}

typedef struct {
  uint32_t start[128];
  uint32_t len[128];
  uint32_t count;
} dv_scope_t;

static inline bool dv_scope_add(dv_scope_t *sc, const uint8_t *src, uint32_t s, uint32_t l) {
  if (!sc) return true;
  for (uint32_t i = 0; i < sc->count; i++) {
    if (sc->len[i] == l && memcmp(src + sc->start[i], src + s, l) == 0) return false;
  }
  if (sc->count >= 128U) return false; /* conservative decline on >128 lexical bindings in one block */
  sc->start[sc->count] = s;
  sc->len[sc->count] = l;
  sc->count++;
  return true;
}

static bool dv_parse_var_decl(dv_t *p, uint32_t depth, bool allow_in, bool *missing_const_init_out, dv_scope_t *lex_scope) {
  const bool is_const = dv_is_kw(p, DV_KW_CONST);
  const bool is_lex = is_const || dv_is_kw(p, DV_KW_LET);
  if (missing_const_init_out) *missing_const_init_out = false;
  if (!dv_next(p)) return false;
  for (;;) {
    if (is_lex && lex_scope) {
      if (dv_is_binding_id(p)) {
        if (!dv_scope_add(lex_scope, p->src, p->tok.start, p->tok.end - p->tok.start)) return false;
      } else {
        /* Destructuring lexical declaration in block: conservatively decline duplicate check if scope already has bindings,
         * or track simple `{ a, b }`? Declining only if another binding exists would miss `{ a, a }`; scan destructured ids! */
      }
    }
    const bool named = dv_is_binding_id(p);
    if (!dv_parse_binding_pattern(p, depth + 1U)) return false;
    /* `let x!: T` names one variable of a statement: no pattern and no loop head takes the mark. */
    if (named && allow_in && !p->tok.had_nl && dv_is_punc(p, '!') && !dv_next(p)) return false;
    if (dv_is_punc(p, ':')) {
      if (!dv_next(p) || !dv_parse_type(p, depth + 1U)) return false;
    }
    if (p->tok.kind == DV_TOK_ASSIGN && p->tok.ch == '=' && p->tok.end - p->tok.start == 1U) {
      if (!dv_next(p) || !dv_parse_expr(p, depth + 1U, false, allow_in)) return false;
    } else if (is_const) {
      if (allow_in) return false; /* const without initializer outside for-in/of */
      if (missing_const_init_out) *missing_const_init_out = true;
    }
    if (dv_is_punc(p, ',')) {
      if (!dv_next(p)) return false;
      continue;
    }
    return true;
  }
}

static bool dv_parse_stmt_scoped(dv_t *p, uint32_t depth, dv_scope_t *lex_scope);

static bool dv_parse_block_inner(dv_t *p, uint32_t depth, uint32_t *closing_end_out) {
  if (depth > DV_MAX_DEPTH || !dv_is_punc(p, '{') || !dv_next(p)) return false;
  dv_scope_t scope;
  scope.count = 0;
  while (!dv_is_punc(p, '}')) {
    if (p->tok.kind == DV_TOK_EOF) return false;
    if (!dv_parse_stmt_scoped(p, depth + 1U, &scope)) return false;
  }
  if (closing_end_out) *closing_end_out = p->tok.end;
  return true;
}

static bool dv_parse_block(dv_t *p, uint32_t depth) {
  return dv_parse_block_inner(p, depth, NULL) && dv_next(p);
}

static bool dv_parse_stmt(dv_t *p, uint32_t depth) {
  return dv_parse_stmt_scoped(p, depth, NULL);
}

static bool dv_parse_stmt_scoped(dv_t *p, uint32_t depth, dv_scope_t *lex_scope) {
  if (depth > DV_MAX_DEPTH) return false;
  if (dv_is_punc(p, ';')) return dv_next(p);
  if (dv_is_punc(p, '{')) return dv_parse_block(p, depth + 1U);

  if (dv_is_kw(p, DV_KW_CONST) || dv_is_kw(p, DV_KW_LET) || dv_is_kw(p, DV_KW_VAR)) {
    return dv_parse_var_decl(p, depth + 1U, true, NULL, lex_scope) && dv_stmt_end(p);
  }
  if (dv_is_kw(p, DV_KW_IF)) {
    if (!dv_next(p) || !dv_is_punc(p, '(') || !dv_next(p)) return false;
    if (!dv_parse_expr(p, depth + 1U, true, true) || !dv_is_punc(p, ')') || !dv_next(p)) return false;
    if (!dv_parse_stmt(p, depth + 1U)) return false;
    if (dv_is_kw(p, DV_KW_ELSE)) return dv_next(p) && dv_parse_stmt(p, depth + 1U);
    return true;
  }
  if (dv_is_kw(p, DV_KW_WHILE)) {
    if (!dv_next(p) || !dv_is_punc(p, '(') || !dv_next(p)) return false;
    if (!dv_parse_expr(p, depth + 1U, true, true) || !dv_is_punc(p, ')') || !dv_next(p)) return false;
    const bool prev = p->in_loop; p->in_loop = true;
    const bool ok = dv_parse_stmt(p, depth + 1U);
    p->in_loop = prev;
    return ok;
  }
  if (dv_is_kw(p, DV_KW_DO)) {
    const bool prev = p->in_loop; p->in_loop = true;
    bool ok = dv_next(p) && dv_parse_stmt(p, depth + 1U);
    p->in_loop = prev;
    if (!ok || !dv_is_kw(p, DV_KW_WHILE) || !dv_next(p)) return false;
    if (!dv_is_punc(p, '(') || !dv_next(p) || !dv_parse_expr(p, depth + 1U, true, true) || !dv_is_punc(p, ')') || !dv_next(p)) return false;
    if (dv_is_punc(p, ';')) return dv_next(p);
    return true;
  }
  if (dv_is_kw(p, DV_KW_FOR)) {
    if (!dv_next(p)) return false;
    if (dv_is_kw(p, DV_KW_AWAIT)) {
      if (!p->in_async || !dv_next(p)) return false;
    }
    if (!dv_is_punc(p, '(') || !dv_next(p)) return false;
    if (!dv_is_punc(p, ';')) {
      bool missing_const_init = false;
      if (dv_is_kw(p, DV_KW_CONST) || dv_is_kw(p, DV_KW_LET) || dv_is_kw(p, DV_KW_VAR)) {
        if (!dv_parse_var_decl(p, depth + 1U, false, &missing_const_init, NULL)) return false;
      } else {
        if (!dv_parse_expr(p, depth + 1U, true, false)) return false;
      }
      if (dv_is_kw(p, DV_KW_IN) || dv_is_kw(p, DV_KW_OF)) {
        if (!dv_next(p) || !dv_parse_expr(p, depth + 1U, true, true) || !dv_is_punc(p, ')') || !dv_next(p)) return false;
        const bool prev = p->in_loop; p->in_loop = true;
        const bool ok = dv_parse_stmt(p, depth + 1U);
        p->in_loop = prev;
        return ok;
      }
      if (missing_const_init) return false;
    }
    if (!dv_is_punc(p, ';') || !dv_next(p)) return false;
    if (!dv_is_punc(p, ';') && !dv_parse_expr(p, depth + 1U, true, true)) return false;
    if (!dv_is_punc(p, ';') || !dv_next(p)) return false;
    if (!dv_is_punc(p, ')') && !dv_parse_expr(p, depth + 1U, true, true)) return false;
    if (!dv_is_punc(p, ')') || !dv_next(p)) return false;
    const bool prev = p->in_loop; p->in_loop = true;
    const bool ok = dv_parse_stmt(p, depth + 1U);
    p->in_loop = prev;
    return ok;
  }
  if (dv_is_kw(p, DV_KW_SWITCH)) {
    if (!dv_next(p) || !dv_is_punc(p, '(') || !dv_next(p)) return false;
    if (!dv_parse_expr(p, depth + 1U, true, true) || !dv_is_punc(p, ')') || !dv_next(p)) return false;
    if (!dv_is_punc(p, '{') || !dv_next(p)) return false;
    const bool prev = p->in_switch; p->in_switch = true;
    bool in_clause = false;
    while (!dv_is_punc(p, '}')) {
      if (dv_is_kw(p, DV_KW_CASE)) {
        if (!dv_next(p) || !dv_parse_expr(p, depth + 1U, true, true) || !dv_is_punc(p, ':') || !dv_next(p)) { p->in_switch = prev; return false; }
        in_clause = true;
      } else if (dv_is_kw(p, DV_KW_DEFAULT)) {
        if (!dv_next(p) || !dv_is_punc(p, ':') || !dv_next(p)) { p->in_switch = prev; return false; }
        in_clause = true;
      } else {
        if (!in_clause || !dv_parse_stmt(p, depth + 1U)) { p->in_switch = prev; return false; }
      }
    }
    p->in_switch = prev;
    return dv_next(p);
  }
  if (dv_is_kw(p, DV_KW_TRY)) {
    if (!dv_next(p) || !dv_parse_block(p, depth + 1U)) return false;
    bool has_handler = false;
    if (dv_is_kw(p, DV_KW_CATCH)) {
      has_handler = true;
      if (!dv_next(p)) return false;
      if (dv_is_punc(p, '(')) {
        if (!dv_next(p) || !dv_parse_binding_pattern(p, depth + 1U)) return false;
        if (dv_is_punc(p, ':') && (!dv_next(p) || !dv_parse_type(p, depth + 1U))) return false;
        if (!dv_is_punc(p, ')') || !dv_next(p)) return false;
      }
      if (!dv_parse_block(p, depth + 1U)) return false;
    }
    if (dv_is_kw(p, DV_KW_FINALLY)) {
      has_handler = true;
      if (!dv_next(p) || !dv_parse_block(p, depth + 1U)) return false;
    }
    return has_handler;
  }
  if (dv_is_kw(p, DV_KW_RETURN)) {
    if (!p->in_fn) return false;
    if (!dv_next(p)) return false;
    if (dv_is_punc(p, ';')) return dv_next(p);
    if (dv_is_punc(p, '}') || p->tok.kind == DV_TOK_EOF || p->tok.had_nl) return true;
    return dv_parse_expr(p, depth + 1U, true, true) && dv_stmt_end(p);
  }
  if (dv_is_kw(p, DV_KW_THROW)) {
    if (!dv_next(p) || p->tok.had_nl) return false;
    return dv_parse_expr(p, depth + 1U, true, true) && dv_stmt_end(p);
  }
  if (dv_is_kw(p, DV_KW_BREAK) || dv_is_kw(p, DV_KW_CONTINUE)) {
    const bool is_break = dv_is_kw(p, DV_KW_BREAK);
    const bool in_target = p->in_loop || (is_break && p->in_switch);
    if (!in_target && !is_break) return false;
    if (!dv_next(p)) return false;
    if (!p->tok.had_nl && dv_is_binding_id(p)) {
      bool found = false;
      for (uint32_t k = p->label_base; k < p->label_count && !found; k++) {
        found = p->label_end[k] - p->label_start[k] == p->tok.end - p->tok.start &&
          memcmp(p->src + p->label_start[k], p->src + p->tok.start, p->tok.end - p->tok.start) == 0;
      }
      if (!found || !dv_next(p)) return false;
    } else if (!in_target) {
      return false;
    }
    return dv_stmt_end(p);
  }
  if (dv_is_kw(p, DV_KW_DEBUGGER)) {
    return dv_next(p) && dv_stmt_end(p);
  }
  if (dv_is_kw(p, DV_KW_FUNCTION)) {
    if (!dv_next(p)) return false;
    bool is_gen = false;
    if (dv_is_punc(p, '*')) { is_gen = true; if (!dv_next(p)) return false; }
    if (!dv_is_binding_id(p) || !dv_next(p)) return false;
    return dv_parse_fn_tail(p, depth + 1U, false, is_gen);
  }
  if (dv_is_kw(p, DV_KW_ASYNC)) {
    dv_mark_t m = dv_save(p);
    if (!dv_next(p)) return false;
    if (!p->tok.had_nl && dv_is_kw(p, DV_KW_FUNCTION)) {
      if (!dv_next(p)) return false;
      bool is_gen = false;
      if (dv_is_punc(p, '*')) { is_gen = true; if (!dv_next(p)) return false; }
      if (!dv_is_binding_id(p) || !dv_next(p)) return false;
      return dv_parse_fn_tail(p, depth + 1U, true, is_gen);
    }
    dv_restore(p, m);
  }
  /* Block-scoped `type Name<...> = ...` alias */
  if (dv_is_kw(p, DV_KW_TYPE)) {
    dv_mark_t m = dv_save(p);
    if (!dv_next(p)) return false;
    if (!p->tok.had_nl && p->tok.kind == DV_TOK_ID) {
      if (!dv_next(p)) return false;
      if (dv_is_punc(p, '<') && !dv_parse_type_params(p, depth + 1U)) return false;
      if (p->tok.kind == DV_TOK_ASSIGN && p->tok.ch == '=') {
        return dv_next(p) && dv_parse_type(p, depth + 1U) && dv_stmt_end(p);
      }
    }
    dv_restore(p, m);
  }
  /* Labeled statement `label: stmt` (fast peek: only speculate when next non-space char is `:` or comment) */
  if (dv_is_binding_id(p)) {
    uint32_t k = p->pos;
    while (k < p->end && (p->src[k] == ' ' || p->src[k] == '\t')) k++;
    if (k < p->end && (p->src[k] == ':' || p->src[k] == '/' || p->src[k] == '\n' || p->src[k] == '\r')) {
      dv_mark_t m = dv_save(p);
      if (!dv_next(p)) return false;
      if (dv_is_punc(p, ':')) {
        if (p->label_count == 4U) return false;
        p->label_start[p->label_count] = m.tok.start;
        p->label_end[p->label_count++] = m.tok.end;
        const bool ok = dv_next(p) && dv_parse_stmt(p, depth + 1U);
        p->label_count--;
        return ok;
      }
      dv_restore(p, m);
    }
  }
  return dv_parse_expr(p, depth + 1U, true, true) && dv_stmt_end(p);
}

static bool dv_verify_block(const uint8_t *src, uint32_t start, uint32_t end, bool is_async, bool is_gen, bool in_fn) {
  if (start >= end) return false;
  dv_t p = dv_init(src, start, end, is_async, is_gen, in_fn);
  if (!dv_next(&p)) return false;
  if (!dv_parse_block(&p, 0)) return false;
  return p.tok.kind == DV_TOK_EOF;
}

/* Single-pass block verifier & scanner: parses `{ ... }` starting at `open_brace`
 * within `src[0..size)` and writes the byte offset right after the matching `}` to `*out_end`. */
static bool dv_verify_block_scan(
  const uint8_t *src,
  uint32_t size,
  uint32_t open_brace,
  bool is_async,
  bool is_gen,
  bool in_fn,
  uint32_t *out_end
) {
  if (open_brace >= size || src[open_brace] != '{') return false;
  dv_t p = dv_init(src, open_brace, size, is_async, is_gen, in_fn);
  if (!dv_next(&p)) return false;
  uint32_t close_end = 0;
  if (!dv_parse_block_inner(&p, 0, &close_end)) return false;
  *out_end = close_end;
  return true;
}

static bool dv_verify_expr(const uint8_t *src, uint32_t start, uint32_t end, bool is_async, bool is_gen) {
  if (start >= end) return false;
  dv_t p = dv_init(src, start, end, is_async, is_gen, false);
  if (!dv_next(&p)) return false;
  if (!dv_parse_expr(&p, 0, true, true)) return false;
  return p.tok.kind == DV_TOK_EOF;
}

static bool dv_verify_type(const uint8_t *src, uint32_t start, uint32_t end) {
  if (start >= end) return false;
  dv_t p = dv_init(src, start, end, false, false, false);
  if (!dv_next(&p)) return false;
  /* `asserts value [is T]` */
  if (dv_is_word(&p, "asserts", 7)) {
    const dv_mark_t m = dv_save(&p);
    if (!dv_next(&p)) return false;
    if (p.tok.kind != DV_TOK_ID || dv_is_kw(&p, DV_KW_IS) || p.tok.had_nl) dv_restore(&p, m);
  }
  if (!dv_parse_type(&p, 0)) return false;
  return p.tok.kind == DV_TOK_EOF;
}

static bool dv_verify_params(const uint8_t *src, uint32_t start, uint32_t end) {
  if (start >= end) return false;
  dv_t p = dv_init(src, start, end, false, false, false);
  if (!dv_next(&p)) return false;
  if (!dv_parse_fn_params(&p, 0)) return false;
  return p.tok.kind == DV_TOK_EOF;
}

static bool dv_verify_binding_pattern(const uint8_t *src, uint32_t start, uint32_t end) {
  if (start >= end) return false;
  dv_t p = dv_init(src, start, end, false, false, false);
  if (!dv_next(&p)) return false;
  if (!dv_parse_binding_pattern(&p, 0)) return false;
  return p.tok.kind == DV_TOK_EOF;
}

/* Verifies `{ Member [= Expr], ... }` enum body (sound-by-decline). */
static bool dv_verify_enum_body(const uint8_t *src, uint32_t start, uint32_t end) {
  if (start >= end) return false;
  dv_t p = dv_init(src, start, end, false, false, false);
  if (!dv_next(&p) || !dv_is_punc(&p, '{') || !dv_next(&p)) return false;
  while (!dv_is_punc(&p, '}')) {
    if (p.tok.kind == DV_TOK_EOF) return false;
    if (p.tok.kind == DV_TOK_ID || p.tok.kind == DV_TOK_STR) {
      if (!dv_next(&p)) return false;
    } else {
      return false;
    }
    if (p.tok.kind == DV_TOK_ASSIGN && p.tok.ch == '=') {
      if (!dv_next(&p) || !dv_parse_expr(&p, 1U, false, true)) return false;
    }
    if (dv_is_punc(&p, ',')) {
      if (!dv_next(&p)) return false;
    } else if (!dv_is_punc(&p, '}')) {
      return false;
    }
  }
  if (!dv_next(&p)) return false;
  return p.tok.kind == DV_TOK_EOF;
}

static inline bool dv_is_word(const dv_t *p, const char *w, uint32_t len) {
  return p->tok.kind == DV_TOK_ID &&
         (p->tok.end - p->tok.start) == len && memcmp(p->src + p->tok.start, w, len) == 0;
}

/* Verifies `export [type] { a [as b], ... } [from "..."]` or `export * [as X] from "..."`.
 * If `require_from` is true, declines unless a `from "..."` module specifier is present. */
static bool dv_verify_export_clause(const uint8_t *src, uint32_t start, uint32_t end, bool require_from) {
  if (start >= end) return false;
  dv_t p = dv_init(src, start, end, false, false, false);
  if (!dv_next(&p)) return false;
  if (dv_is_punc(&p, '*')) {
    if (!dv_next(&p)) return false;
    if (dv_is_kw(&p, DV_KW_AS)) {
      if (!dv_next(&p) || p.tok.kind != DV_TOK_ID || !dv_next(&p)) return false;
    }
    if (!dv_is_word(&p, "from", 4U) || !dv_next(&p)) return false;
    if (p.tok.kind != DV_TOK_STR || !dv_next(&p)) return false;
    return p.tok.kind == DV_TOK_EOF;
  }
  if (!dv_is_punc(&p, '{') || !dv_next(&p)) return false;
  while (!dv_is_punc(&p, '}')) {
    if (p.tok.kind == DV_TOK_EOF) return false;
    if (dv_is_kw(&p, DV_KW_TYPE)) {
      dv_mark_t m = dv_save(&p);
      if (!dv_next(&p)) return false;
      if (p.tok.kind != DV_TOK_ID) dv_restore(&p, m);
    }
    if (p.tok.kind != DV_TOK_ID || !dv_next(&p)) return false;
    if (dv_is_kw(&p, DV_KW_AS)) {
      if (!dv_next(&p) || p.tok.kind != DV_TOK_ID || !dv_next(&p)) return false;
    }
    if (dv_is_punc(&p, ',')) {
      if (!dv_next(&p)) return false;
    } else if (!dv_is_punc(&p, '}')) {
      return false;
    }
  }
  if (!dv_next(&p)) return false;
  if (dv_is_word(&p, "from", 4U)) {
    if (!dv_next(&p) || p.tok.kind != DV_TOK_STR || !dv_next(&p)) return false;
    return p.tok.kind == DV_TOK_EOF;
  }
  if (require_from) return false;
  return p.tok.kind == DV_TOK_EOF;
}

#endif /* TMT_DTS_VERIFY_H */
