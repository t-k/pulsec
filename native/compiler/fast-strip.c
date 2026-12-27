#include "fast-strip.h"
#include "jsx-entities.h"
#include "pal.h"
#include "tmt_simd_scan.h"
#include "utf8.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/*
 * Single-pass, zero-allocation ASCII TypeScript type-eraser for non-JSX ES modules.
 *
 * Soundness contract (fpOnTsErr == 0):
 * - Every erased TypeScript span is parsed by a strict recursive-descent type grammar.
 * - Any unrecognized, ambiguous, or complex construct (non-ASCII, unicode escapes in
 *   identifiers, decorators, enums, namespaces, parameter properties, `export =`,
 *   `import =`, `import source/defer`, `new import`, `?.#`, `for ([...] in ...)`,
 *   angle-bracket assertions, `accessor`, `using`, HTML comments, directives,
 *   scripts without runtime module markers) declines cleanly (returns NULL) so the
 *   verified Pulse parser / compatibility router decides it.
 * - Every accepted output is validated by V8 CompileModule in the caller.
 */

enum {
  TOK_EOF = 0,
  TOK_ID,
  TOK_NUM,
  TOK_STR,
  TOK_TPL_FULL,   /* `...` without ${ */
  TOK_TPL_HEAD,   /* `...${ */
  TOK_REGEX,
  TOK_PUNC,       /* single-char punctuator: tok.ch */
  TOK_ARROW,      /* => */
  TOK_DOTDOTDOT,  /* ... */
  TOK_QDOT,       /* ?. */
  TOK_OP2,        /* 2-3 char operator (==, !=, <=, >=, &&, ||, ??, ++, --, **, <<, >>, >>>, +=, etc.) */
};

enum {
  KW_NONE = 0,
  KW_AS, KW_DO, KW_IF, KW_IN, KW_IS, KW_OF,
  KW_FOR, KW_GET, KW_LET, KW_NEW, KW_OUT, KW_SET, KW_TRY, KW_VAR,
  KW_CASE, KW_ELSE, KW_ENUM, KW_FROM, KW_NULL, KW_THIS, KW_TRUE, KW_TYPE, KW_VOID, KW_WITH,
  KW_ASYNC, KW_AWAIT, KW_BREAK, KW_CATCH, KW_CLASS, KW_CONST, KW_FALSE, KW_INFER, KW_KEYOF,
  KW_SUPER, KW_THROW, KW_USING, KW_WHILE, KW_YIELD,
  KW_ASSERT, KW_DELETE, KW_EXPORT, KW_IMPORT, KW_MODULE, KW_PUBLIC, KW_RETURN, KW_STATIC,
  KW_SWITCH, KW_TYPEOF, KW_UNIQUE,
  KW_ASSERTS, KW_DECLARE, KW_DEFAULT, KW_EXTENDS, KW_FINALLY, KW_PRIVATE,
  KW_ABSTRACT, KW_ACCESSOR, KW_CONTINUE, KW_DEBUGGER, KW_FUNCTION, KW_OVERRIDE, KW_READONLY,
  KW_INTERFACE, KW_NAMESPACE, KW_PROTECTED, KW_SATISFIES,
  KW_IMPLEMENTS, KW_INSTANCEOF,
  KW_CONSTRUCTOR,
  KW_COUNT
};

/* Keywords after which `/` begins a regex literal */
static const uint8_t kw_allow_regex[KW_COUNT] = {
  [KW_IN] = 1, [KW_DO] = 1, [KW_OF] = 1, [KW_NEW] = 1, [KW_CASE] = 1,
  [KW_ELSE] = 1, [KW_VOID] = 1, [KW_THROW] = 1, [KW_YIELD] = 1, [KW_AWAIT] = 1,
  [KW_RETURN] = 1, [KW_TYPEOF] = 1, [KW_DELETE] = 1, [KW_DEFAULT] = 1, [KW_INSTANCEOF] = 1,
};

/* Keywords that cannot be a type alias / interface / type-parameter name */
static const uint8_t kw_reserved_type_name[KW_COUNT] = {
  [KW_IF] = 1, [KW_IN] = 1, [KW_DO] = 1, [KW_FOR] = 1, [KW_VAR] = 1, [KW_NEW] = 1, [KW_TRY] = 1,
  [KW_ELSE] = 1, [KW_CASE] = 1, [KW_THIS] = 1, [KW_VOID] = 1, [KW_WITH] = 1, [KW_ENUM] = 1,
  [KW_TRUE] = 1, [KW_NULL] = 1, [KW_CLASS] = 1, [KW_CONST] = 1, [KW_WHILE] = 1, [KW_BREAK] = 1,
  [KW_CATCH] = 1, [KW_SUPER] = 1, [KW_THROW] = 1, [KW_FALSE] = 1, [KW_RETURN] = 1, [KW_EXPORT] = 1,
  [KW_IMPORT] = 1, [KW_SWITCH] = 1, [KW_TYPEOF] = 1, [KW_DELETE] = 1, [KW_DEFAULT] = 1,
  [KW_EXTENDS] = 1, [KW_FINALLY] = 1, [KW_FUNCTION] = 1, [KW_CONTINUE] = 1, [KW_DEBUGGER] = 1,
  [KW_INSTANCEOF] = 1,
};

/* Keywords that cannot start a type reference in parse_type_primary */
static const uint8_t kw_bad_type_start[KW_COUNT] = {
  [KW_IF] = 1, [KW_IN] = 1, [KW_DO] = 1, [KW_FOR] = 1, [KW_VAR] = 1, [KW_TRY] = 1,
  [KW_ELSE] = 1, [KW_CASE] = 1, [KW_WITH] = 1, [KW_ENUM] = 1, [KW_CLASS] = 1, [KW_CONST] = 1,
  [KW_WHILE] = 1, [KW_BREAK] = 1, [KW_CATCH] = 1, [KW_SUPER] = 1, [KW_THROW] = 1,
  [KW_RETURN] = 1, [KW_EXPORT] = 1, [KW_SWITCH] = 1, [KW_DELETE] = 1, [KW_DEFAULT] = 1,
  [KW_EXTENDS] = 1, [KW_FINALLY] = 1, [KW_FUNCTION] = 1, [KW_CONTINUE] = 1, [KW_DEBUGGER] = 1,
  [KW_INSTANCEOF] = 1,
};

/* Keywords that can start a new statement after an ASI newline */
static const uint8_t kw_asi_stmt_start[KW_COUNT] = {
  [KW_TYPE] = 1, [KW_INTERFACE] = 1, [KW_DECLARE] = 1, [KW_EXPORT] = 1, [KW_IMPORT] = 1,
  [KW_CONST] = 1, [KW_LET] = 1, [KW_VAR] = 1, [KW_FUNCTION] = 1, [KW_ASYNC] = 1,
  [KW_CLASS] = 1, [KW_ENUM] = 1, [KW_NAMESPACE] = 1, [KW_ABSTRACT] = 1, [KW_USING] = 1,
};

static inline uint8_t classify_kw(_array const uint8_t *s, uint32_t len)
  _requires(s._length >= len)
  _ensures(return < KW_COUNT)
  _ensures((len < 2U || len > 11U) ==> return == KW_NONE)
{
  if (len < 2U || len > 11U) return KW_NONE;
  const uint8_t c = s[0];
  if (c < 'a' || c > 'y') return KW_NONE;
  switch (len) {
    case 2:
      if (c == 'a' && s[1] == 's') return KW_AS;
      if (c == 'i') {
        if (s[1] == 'n') return KW_IN;
        if (s[1] == 'f') return KW_IF;
        if (s[1] == 's') return KW_IS;
      }
      if (c == 'd' && s[1] == 'o') return KW_DO;
      if (c == 'o' && s[1] == 'f') return KW_OF;
      return KW_NONE;
    case 3:
      switch (c) {
        case 'f': return (s[1] == 'o' && s[2] == 'r') ? KW_FOR : KW_NONE;
        case 'g': return (s[1] == 'e' && s[2] == 't') ? KW_GET : KW_NONE;
        case 'l': return (s[1] == 'e' && s[2] == 't') ? KW_LET : KW_NONE;
        case 'n': return (s[1] == 'e' && s[2] == 'w') ? KW_NEW : KW_NONE;
        case 'o': return (s[1] == 'u' && s[2] == 't') ? KW_OUT : KW_NONE;
        case 's': return (s[1] == 'e' && s[2] == 't') ? KW_SET : KW_NONE;
        case 't': return (s[1] == 'r' && s[2] == 'y') ? KW_TRY : KW_NONE;
        case 'v': return (s[1] == 'a' && s[2] == 'r') ? KW_VAR : KW_NONE;
        default: return KW_NONE;
      }
    case 4:
      switch (c) {
        case 'c':
          if (memcmp(s, "case", 4) == 0) return KW_CASE;
          return KW_NONE;
        case 'e':
          if (!memcmp(s, "else", 4)) return KW_ELSE;
          if (!memcmp(s, "enum", 4)) return KW_ENUM;
          return KW_NONE;
        case 'f':
          if (memcmp(s, "from", 4) == 0) return KW_FROM;
          return KW_NONE;
        case 'n':
          if (memcmp(s, "null", 4) == 0) return KW_NULL;
          return KW_NONE;
        case 't':
          if (!memcmp(s, "type", 4)) return KW_TYPE;
          if (!memcmp(s, "this", 4)) return KW_THIS;
          if (!memcmp(s, "true", 4)) return KW_TRUE;
          return KW_NONE;
        case 'v':
          if (memcmp(s, "void", 4) == 0) return KW_VOID;
          return KW_NONE;
        case 'w':
          if (memcmp(s, "with", 4) == 0) return KW_WITH;
          return KW_NONE;
        default: return KW_NONE;
      }
    case 5:
      switch (c) {
        case 'a':
          if (!memcmp(s, "async", 5)) return KW_ASYNC;
          if (!memcmp(s, "await", 5)) return KW_AWAIT;
          return KW_NONE;
        case 'b':
          if (memcmp(s, "break", 5) == 0) return KW_BREAK;
          return KW_NONE;
        case 'c':
          if (!memcmp(s, "const", 5)) return KW_CONST;
          if (!memcmp(s, "class", 5)) return KW_CLASS;
          if (!memcmp(s, "catch", 5)) return KW_CATCH;
          return KW_NONE;
        case 'f':
          if (memcmp(s, "false", 5) == 0) return KW_FALSE;
          return KW_NONE;
        case 'i':
          if (memcmp(s, "infer", 5) == 0) return KW_INFER;
          return KW_NONE;
        case 'k':
          if (memcmp(s, "keyof", 5) == 0) return KW_KEYOF;
          return KW_NONE;
        case 's':
          if (memcmp(s, "super", 5) == 0) return KW_SUPER;
          return KW_NONE;
        case 't':
          if (memcmp(s, "throw", 5) == 0) return KW_THROW;
          return KW_NONE;
        case 'u':
          if (memcmp(s, "using", 5) == 0) return KW_USING;
          return KW_NONE;
        case 'w':
          if (memcmp(s, "while", 5) == 0) return KW_WHILE;
          return KW_NONE;
        case 'y':
          if (memcmp(s, "yield", 5) == 0) return KW_YIELD;
          return KW_NONE;
        default: return KW_NONE;
      }
    case 6:
      switch (c) {
        case 'a':
          if (memcmp(s, "assert", 6) == 0) return KW_ASSERT;
          return KW_NONE;
        case 'd':
          if (memcmp(s, "delete", 6) == 0) return KW_DELETE;
          return KW_NONE;
        case 'e':
          if (memcmp(s, "export", 6) == 0) return KW_EXPORT;
          return KW_NONE;
        case 'i':
          if (memcmp(s, "import", 6) == 0) return KW_IMPORT;
          return KW_NONE;
        case 'm':
          if (memcmp(s, "module", 6) == 0) return KW_MODULE;
          return KW_NONE;
        case 'p':
          if (memcmp(s, "public", 6) == 0) return KW_PUBLIC;
          return KW_NONE;
        case 'r':
          if (memcmp(s, "return", 6) == 0) return KW_RETURN;
          return KW_NONE;
        case 's':
          if (!memcmp(s, "static", 6)) return KW_STATIC;
          if (!memcmp(s, "switch", 6)) return KW_SWITCH;
          return KW_NONE;
        case 't':
          if (memcmp(s, "typeof", 6) == 0) return KW_TYPEOF;
          return KW_NONE;
        case 'u':
          if (memcmp(s, "unique", 6) == 0) return KW_UNIQUE;
          return KW_NONE;
        default: return KW_NONE;
      }
    case 7:
      switch (c) {
        case 'a':
          if (memcmp(s, "asserts", 7) == 0) return KW_ASSERTS;
          return KW_NONE;
        case 'd':
          if (!memcmp(s, "declare", 7)) return KW_DECLARE;
          if (!memcmp(s, "default", 7)) return KW_DEFAULT;
          return KW_NONE;
        case 'e':
          if (memcmp(s, "extends", 7) == 0) return KW_EXTENDS;
          return KW_NONE;
        case 'f':
          if (memcmp(s, "finally", 7) == 0) return KW_FINALLY;
          return KW_NONE;
        case 'p':
          if (memcmp(s, "private", 7) == 0) return KW_PRIVATE;
          return KW_NONE;
        default: return KW_NONE;
      }
    case 8:
      switch (c) {
        case 'a':
          if (!memcmp(s, "abstract", 8)) return KW_ABSTRACT;
          if (!memcmp(s, "accessor", 8)) return KW_ACCESSOR;
          return KW_NONE;
        case 'c':
          if (memcmp(s, "continue", 8) == 0) return KW_CONTINUE;
          return KW_NONE;
        case 'd':
          if (memcmp(s, "debugger", 8) == 0) return KW_DEBUGGER;
          return KW_NONE;
        case 'f':
          if (memcmp(s, "function", 8) == 0) return KW_FUNCTION;
          return KW_NONE;
        case 'o':
          if (memcmp(s, "override", 8) == 0) return KW_OVERRIDE;
          return KW_NONE;
        case 'r':
          if (memcmp(s, "readonly", 8) == 0) return KW_READONLY;
          return KW_NONE;
        default: return KW_NONE;
      }
    case 9:
      switch (c) {
        case 'i':
          if (memcmp(s, "interface", 9) == 0) return KW_INTERFACE;
          return KW_NONE;
        case 'n':
          if (memcmp(s, "namespace", 9) == 0) return KW_NAMESPACE;
          return KW_NONE;
        case 'p':
          if (memcmp(s, "protected", 9) == 0) return KW_PROTECTED;
          return KW_NONE;
        case 's':
          if (memcmp(s, "satisfies", 9) == 0) return KW_SATISFIES;
          return KW_NONE;
        default: return KW_NONE;
      }
    case 10:
      if (c == 'i') {
        if (!memcmp(s, "implements", 10)) return KW_IMPLEMENTS;
        if (!memcmp(s, "instanceof", 10)) return KW_INSTANCEOF;
      }
      return KW_NONE;
    case 11:
      if (c == 'c') {
        if (memcmp(s, "constructor", 11) == 0) return KW_CONSTRUCTOR;
      }
      return KW_NONE;
    default:
      return KW_NONE;
  }
}

typedef struct {
  uint8_t kind;
  uint8_t ch;
  uint8_t kw;
  bool had_nl;
  uint32_t start;
  uint32_t end;
} tok_t;

enum {
  FS_JSX_ONE = 1,
  FS_JSX_MANY = 2,
  FS_JSX_FRAG = 4,
};

enum { SCOPE_BLOCK = 0, SCOPE_CLASS = 1, SCOPE_NAMESPACE = 2 };

typedef struct {
  uint32_t name_start, name_len;
  uint32_t outer_start, outer_len;
  bool is_export;
  bool has_value;
  bool top_export, prior_module, prior_statement, need_separator;
  size_t output_start;
  uint32_t run_start, export_start;
  uint32_t var_starts[64];
  uint32_t var_lens[64];
  uint32_t var_count;
} fs_ns_t;

typedef struct {
  uint32_t start, len, outer_namespace;
} fs_enum_qualifier_t;

typedef struct {
  fs_enum_qualifier_t inline_items[32];
  fs_enum_qualifier_t *items;
  size_t count, capacity;
} fs_enum_qualifiers_t;

typedef struct {
  uint8_t scope_kind[64];
  uint8_t scope_class_extends[64];
  uint32_t scope_class_body_start[64];
  uint32_t scope_paren[64];
  uint32_t scope_bracket[64];
  uint32_t scope_ternary[64];
  uint32_t scope_paren_hdr[64];
  uint32_t scope_ns_exp_start[64];
  uint32_t scope_ns_exp_len[64];
  uint32_t scope_stmt_from[64]; /* per brace depth: a byte where a statement (or the first property) starts */
  fs_ns_t ns_stack[8];
  uint32_t ns_depth;
  uint32_t top_lowered_starts[64];
  uint32_t top_lowered_lens[64];
  uint32_t top_lowered_count;
  fs_enum_qualifiers_t enum_qualifier_refs;
  fs_enum_qualifiers_t nested_enum_bindings;
  uint32_t top_mergeable_starts[256];
  uint32_t top_mergeable_lens[256];
  uint8_t top_mergeable_exported[256];
  uint32_t top_mergeable_count;
  uint32_t imp_spec_count;
  uint32_t top_decl_count;
} fs_scopes_t;

typedef struct {
  const uint8_t *src;
  uint32_t size;
  uint32_t pos;
  uint32_t prev_end;
  char *out;
  fs_lower_buf_t *lb;
  fs_lower_buf_t *jsx_key_scratch;
  fs_scopes_t *sc;
  uint32_t flushed;
  bool lowering;
  bool ts; /* the source is TypeScript, not JavaScript with JSX */
  bool jsx;
  bool has_jsx_tag;
  unsigned jsx_helpers;
  bool edited;
  bool failed;
  bool erasure_failed; /* Speculative parser restores cannot undo output edits. */
  bool allow_regex;
  bool has_runtime_mod;
  bool erased_any_stmt;
  bool has_runtime_stmt;
  uint32_t depth;
  uint32_t type_obj_depth;
  uint32_t tpl_depth;
  uint32_t tpl_brace_depth[16];
  tok_t tok;
} fs_t;

static inline uint64_t fs_next_buf_cap(uint64_t len, uint64_t cap, uint64_t hint, uint64_t extra)
  _requires(extra <= UINT64_MAX - len)
  _ensures(return >= len + extra && return <= UINT64_MAX)
{
  const uint64_t need = len + extra;
  uint64_t next;
  if (cap) {
    next = cap <= UINT64_MAX / 2 ? cap * 2 : need;
  } else {
    const uint64_t base = hint + (hint >> 2);
    next = (base >= hint && base <= UINT64_MAX - 4096) ? base + 4096 : need;
  }
  if (next < need) next = need <= UINT64_MAX - 4096 ? need + 4096 : need;
  return next;
}

static inline uint32_t fs_blank_ascii_range(_array const uint8_t *src, _array uint8_t *out, uint32_t size, uint32_t first, uint32_t last)
  _requires(src._length == size && out._length == size && first <= last && last <= size)
  _ensures(return >= first && return <= last)
  _ensures(return < last ==> src[return] >= 128)
  _ensures(_forall(uint32_t k, (k >= first && k < return) ==> (src[k] < 128 && (src[k] == 10 || src[k] == 13 ? out[k] == src[k] : out[k] == 32))))
  _ensures(_forall(uint32_t k, (k < first || (k >= return && k < size)) ==> out[k] == _old(out[k])))
{
  (void)size;
  uint32_t i = first;
  while (i < last && src[i] < 128)
    _invariant(_live(i))
    _invariant(i >= first && i <= last)
    _invariant(_forall(uint32_t k, (k >= first && k < i) ==> (src[k] < 128 && (src[k] == 10 || src[k] == 13 ? out[k] == src[k] : out[k] == 32))))
    _invariant(_forall(uint32_t k, (k < first || (k >= i && k < size)) ==> out[k] == _old(out[k])))
  {
    const uint8_t c = src[i];
    if (c == '\n' || c == '\r') out[i] = c;
    else out[i] = ' ';
    i++;
  }
  return i;
}

static bool buf_grow(fs_lower_buf_t *lb, size_t hint, size_t extra) {
  if (!lb || lb->failed) return false;
  if (extra > SIZE_MAX - lb->len) { lb->failed = true; return false; }
  const uint64_t next64 = fs_next_buf_cap((uint64_t)lb->len, (uint64_t)lb->cap, (uint64_t)hint, (uint64_t)extra);
  if (next64 > (uint64_t)SIZE_MAX) { lb->failed = true; return false; }
  const size_t next = (size_t)next64;
  char *grown = realloc(lb->data, next);
  if (!grown) { lb->failed = true; return false; }
  lb->data = grown;
  lb->cap = next;
  return true;
}

static inline bool buf_reserve(fs_lower_buf_t *lb, size_t hint, size_t extra) {
  if (__builtin_expect(lb && !lb->failed && extra <= lb->cap - lb->len, 1)) return true;
  return buf_grow(lb, hint, extra);
}

static inline bool buf_append(fs_lower_buf_t *lb, size_t hint, const void *bytes, size_t n) {
  if (!n) return true;
  if (__builtin_expect(!lb || lb->failed || n > lb->cap - lb->len, 0)) {
    if (!buf_grow(lb, hint, n)) return false;
  }
  memcpy(lb->data + lb->len, bytes, n);
  lb->len += n;
  return true;
}

#define BUF_LIT(lb, hint, lit) buf_append((lb), (hint), (lit), sizeof(lit) - 1)

static inline bool buf_puts(fs_lower_buf_t *lb, size_t hint, const char *s) {
  return buf_append(lb, hint, s, strlen(s));
}

static bool lb_append(fs_t *p, const void *bytes, size_t n) {
  return buf_append(p->lb, p->size, bytes, n);
}

static bool lb_puts(fs_t *p, const char *s) {
  return buf_puts(p->lb, p->size, s);
}

static bool lb_flush_to(fs_t *p, uint32_t up_to) {
  if (!p->lb || up_to < p->flushed || up_to > p->size) return false;
  p->lowering = true;
  const uint32_t n = up_to - p->flushed;
  if (n) {
    if (p->lb->record_runs) {
      if (p->lb->run_count >= p->lb->run_cap) {
        const uint32_t next_cap = p->lb->run_cap ? p->lb->run_cap * 2 : 64;
        fs_run_t *nr = realloc(p->lb->runs, next_cap * sizeof(*nr));
        if (!nr) { p->lb->failed = true; return false; }
        p->lb->runs = nr;
        p->lb->run_cap = next_cap;
      }
      p->lb->runs[p->lb->run_count++] = (fs_run_t){
        .out = (uint32_t)p->lb->len, .src = p->flushed, .length = n
      };
    }
    const char *base = p->edited ? p->out : (const char *)p->src;
    if (!lb_append(p, base + p->flushed, n)) return false;
  }
  p->flushed = up_to;
  return true;
}

static inline bool is_id_start(uint8_t c)
  _ensures(return == ((tmt_id_lut[c] & 1U) != 0U))
{ return (tmt_id_lut[c] & 1U) != 0U; }
static inline bool is_id_cont(uint8_t c)
  _ensures(return == ((tmt_id_lut[c] & 2U) != 0U))
{ return (tmt_id_lut[c] & 2U) != 0U; }
static inline bool is_hex(uint8_t c)
  _ensures(return == ((c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70)))
{ return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'); }

static inline bool tok_is_kw(const fs_t *p, uint8_t kw)
  _ensures(return == (p->tok.kw == kw))
{
  return p->tok.kw == kw;
}

static inline bool tok_is_punc(const fs_t *p, uint8_t ch)
  _ensures(return == (p->tok.kind == TOK_PUNC && p->tok.ch == ch))
{
  return p->tok.kind == TOK_PUNC && p->tok.ch == ch;
}

static inline void ensure_out(fs_t *p) {
  if (!p->edited) {
    memcpy(p->out, p->src, p->size);
    p->edited = true;
  }
}

static void blank_span(fs_t *p, uint32_t first, uint32_t last, bool sep) {
  if (first >= last || last > p->size) return;
  if (p->lowering && first < p->flushed) { p->failed = true; return; }
  const bool record_runs = (p->lb && p->lb->record_runs);
  /* In unmapped small/medium TSX files containing JSX tags, skip erased spans directly
   * in the output stream instead of copying the file into `p->out` and writing spaces. */
  if (p->has_jsx_tag && p->lb && !record_runs && !p->edited && p->size <= 65536 && first >= p->flushed) {
    if (!lb_flush_to(p, first)) { p->failed = true; return; }
    if (sep) {
      if (!BUF_LIT(p->lb, p->size, ";")) { p->failed = true; return; }
    } else if (memchr(p->src + first, '\n', last - first) || memchr(p->src + first, '\r', last - first)) {
      if (!BUF_LIT(p->lb, p->size, "\n")) { p->failed = true; return; }
    } else {
      if (!BUF_LIT(p->lb, p->size, " ")) { p->failed = true; return; }
    }
    p->flushed = last;
    return;
  }
  ensure_out(p);
  uint32_t i = first;
#if !defined(TMT_SCALAR_SCANS) && (defined(__aarch64__) || (defined(__x86_64__) && defined(__SSE2__)))
  while (last - i >= 16U) {
    if (!tmt_erase_type_run((uint8_t *)p->out + i, p->src + i)) break;
    i += 16U;
  }
#endif
  while (i < last) {
    i = fs_blank_ascii_range(p->src, (uint8_t *)p->out, p->size, i, last);
    if (i >= last) break;
    const size_t width = record_runs ? 0 : tmt_utf8_step(p->src, last, i);
    if (width == 0) { p->erasure_failed = true; return; }
    /* Match Pulse's UTF-16 column-preserving whitespace blanking so unmapped and mapped
     * outputs stay byte-for-byte identical: 2B -> U+00A0, 3B -> U+2002, 4B -> ' ' + U+FEFF. */
    if (width == 2) {
      p->out[i] = (char)0xc2;
      p->out[i + 1U] = (char)0xa0;
      i += 2U;
      continue;
    }
    if (width == 3) {
      p->out[i] = (char)0xe2;
      p->out[i + 1U] = (char)0x80;
      p->out[i + 2U] = (char)0x82;
      i += 3U;
      continue;
    }
    p->out[i] = ' ';
    p->out[i + 1U] = (char)0xef;
    p->out[i + 2U] = (char)0xbb;
    p->out[i + 3U] = (char)0xbf;
    i += 4U;
  }
  if (sep) p->out[first] = ';';
}

/* Scan template tail after closing `}` of `${...}` */
static bool scan_template_from(fs_t *p, uint32_t start, bool head) {
  uint32_t i = p->pos;
  while (i < p->size) {
    const uint8_t c = p->src[i];
    if (c >= 0x80U) return false;
    if (c == '\\') {
      i += 2;
      if (i > p->size) return false;
      continue;
    }
    if (c == '`') {
      p->pos = i + 1;
      p->tok.kind = TOK_TPL_FULL;
      p->tok.kw = KW_NONE;
      p->tok.start = start;
      p->tok.end = p->pos;
      p->allow_regex = false;
      return true;
    }
    if (c == '$' && i + 1 < p->size && p->src[i + 1] == '{') {
      if (p->tpl_depth >= 16U) return false;
      p->pos = i + 2;
      p->tpl_brace_depth[p->tpl_depth++] = p->depth;
      p->tok.kind = TOK_TPL_HEAD;
      p->tok.kw = KW_NONE;
      p->tok.start = start;
      p->tok.end = p->pos;
      p->allow_regex = true;
      (void)head;
      return true;
    }
    i++;
  }
  return false;
}

static bool next_tok(fs_t *p) {
  if (p->failed) return false;
  p->prev_end = p->tok.end;
  const uint8_t *src = p->src;
  const uint32_t size = p->size;
  uint32_t i = p->pos;
  bool nl = false;

  /* Skip ASCII whitespace and comments */
  for (;;) {
    while (i < size) {
      const uint8_t c = src[i];
      if (c > ' ') break;
      if (c == ' ' || c == '\t') {
        i++;
#if !defined(TMT_SCALAR_SCANS) && (defined(__aarch64__) || defined(_M_ARM64) || (defined(__x86_64__) && defined(__SSE2__)))
        /* Only engage SIMD on multi-space indentation runs (>=4 spaces), avoiding overhead on single spaces. */
        if (size - i >= 16U && src[i] == ' ' && src[i + 1U] == ' ' && src[i + 2U] == ' ') {
          do {
            bool run_nl = false;
            const unsigned run = tmt_space_run(src + i, &run_nl);
            if (run_nl) nl = true;
            i += run;
            if (run < 16U) break;
          } while (size - i >= 16U);
        }
#endif
        continue;
      }
      if (c == '\n' || c == '\r') { nl = true; i++; continue; }
      break;
    }
    if (i >= size) {
      p->pos = i;
      p->tok = (tok_t){ .kind = TOK_EOF, .ch = 0, .kw = KW_NONE, .had_nl = nl, .start = i, .end = i };
      return true;
    }
    if (src[i] == '/' && i + 1 < size) {
      if (src[i + 1] == '/') {
        uint32_t cend = i + 2;
#if defined(TMT_HAS_NEON_SCAN) || defined(TMT_HAS_SSE2_SCAN)
        while (size - cend >= 16U) {
          const unsigned run = tmt_ascii_line_count(src + cend);
          cend += run;
          if (run < 16U) break;
        }
#endif
        while (cend < size && src[cend] != '\n' && src[cend] != '\r') cend++;
        if (p->jsx && memchr(src + i + 2, '@', cend - (i + 2))) {
          for (uint32_t k = i + 2; k + 4 <= cend; k++) {
            if (src[k] == '@' && (src[k + 1] | 32U) == 'j' && (src[k + 2] | 32U) == 's' && (src[k + 3] | 32U) == 'x') {
              p->failed = true;
              return false;
            }
          }
        }
        i = cend;
        continue;
      }
      if (src[i + 1] == '*') {
        uint32_t j = i + 2;
        bool closed = false;
        while (j + 1 < size) {
#if !defined(TMT_SCALAR_SCANS) && (defined(__aarch64__) || defined(_M_ARM64) || (defined(__x86_64__) && defined(__SSE2__)))
          if (!p->jsx && j + 16U < size) {
            const unsigned run = tmt_comment_run(src + j, nl);
            j += run;
            if (run == 16U) continue;
          }
#endif
          if (src[j] == '\n' || src[j] == '\r') nl = true;
          if (p->jsx && src[j] == '@' && j + 4 <= size &&
              (src[j + 1] | 32U) == 'j' && (src[j + 2] | 32U) == 's' && (src[j + 3] | 32U) == 'x') {
            p->failed = true;
            return false;
          }
          if (src[j] == '*' && src[j + 1] == '/') { i = j + 2; closed = true; break; }
          j++;
        }
        if (!closed) { p->failed = true; return false; }
        continue;
      }
    }
    break;
  }

  const uint32_t start = i;
  const uint8_t c = src[i];

  /* Identifier / keyword (most frequent token) */
  /* A Latin letter outside ASCII is U+00C0..U+02AF without U+00D7 and U+00F7: two bytes, UTF-8 validated at entry.
   * Other non-ASCII names are declined. */
  const bool latin_start = !p->jsx && c >= 0xC3U && c <= 0xCAU && i + 1U < size &&
    !(c == 0xC3U && (src[i + 1U] == 0x97U || src[i + 1U] == 0xB7U)) && !(c == 0xCAU && src[i + 1U] > 0xAFU);
  if (is_id_start(c) || latin_start) {
    i += latin_start ? 2U : 1U;
    while (i < size && (is_id_cont(src[i]) || (!p->jsx && src[i] >= 0xC3U && src[i] <= 0xCAU && i + 1U < size &&
           !(src[i] == 0xC3U && (src[i + 1U] == 0x97U || src[i + 1U] == 0xB7U)) && !(src[i] == 0xCAU && src[i + 1U] > 0xAFU)))) {
      i += is_id_cont(src[i]) ? 1U : 2U;
#if !defined(TMT_SCALAR_SCANS) && (defined(__aarch64__) || defined(_M_ARM64) || (defined(__x86_64__) && defined(__SSE2__)))
      if (i - start == 8U && size - i >= 16U && is_id_cont(src[i])) {
        do {
          const unsigned run = tmt_ident_run(src + i);
          i += run;
          if (run < 16U) break;
        } while (size - i >= 16U);
      }
#endif
    }
    if (i < size && (src[i] == '\\' || src[i] >= 0x80U)) { p->failed = true; return false; }
    /* In JSX mode, decline if any identifier (including params, destructuring, imports) collides with injected helpers. */
    if (p->jsx && c == '_') {
      const uint32_t idl = i - start;
      if ((idl == 4U && memcmp(src + start, "_jsx", 4U) == 0) ||
          (idl == 5U && memcmp(src + start, "_jsxs", 5U) == 0) ||
          (idl == 9U && memcmp(src + start, "_Fragment", 9U) == 0)) {
        p->failed = true;
        return false;
      }
    }
    const uint8_t kw = classify_kw(src + start, i - start);
    p->pos = i;
    p->tok = (tok_t){ .kind = TOK_ID, .ch = c, .kw = kw, .had_nl = nl, .start = start, .end = i };
    p->allow_regex = kw_allow_regex[kw] != 0;
    return true;
  }

  if (c >= 0x80U || c == '@' || c == '\\') {
    p->failed = true;
    return false;
  }

  /* Fast switch on non-identifier lead byte */
  switch (c) {
    case '(': case '[': case '{': case ',': case ';': case ':': case '~': case '#':
      p->pos = i + 1;
      p->tok = (tok_t){ .kind = TOK_PUNC, .ch = c, .kw = KW_NONE, .had_nl = nl, .start = start, .end = i + 1 };
      p->allow_regex = true;
      return true;

    case ')': case ']': case '}':
      p->pos = i + 1;
      p->tok = (tok_t){ .kind = TOK_PUNC, .ch = c, .kw = KW_NONE, .had_nl = nl, .start = start, .end = i + 1 };
      p->allow_regex = false;
      return true;

    case '"': case '\'': {
      i++;
      while (i < size && src[i] != c) {
        if (src[i] == '\n' || src[i] == '\r') { p->failed = true; return false; }
        if (src[i] == '\\') {
          if (i + 1 >= size) { p->failed = true; return false; }
          const uint8_t esc = src[i + 1];
          if (esc == '0') {
            /* Strict-mode valid `\0` iff not followed by a decimal digit. */
            if (i + 2 < size && src[i + 2] >= '0' && src[i + 2] <= '9') { p->failed = true; return false; }
            i += 2;
          } else if (esc >= '1' && esc <= '9') {
            p->failed = true; return false;
          } else if (esc == 'x') {
            if (i + 3 >= size || !is_hex(src[i + 2]) || !is_hex(src[i + 3])) { p->failed = true; return false; }
            i += 4;
          } else if (esc == 'u') {
            if (i + 2 >= size) { p->failed = true; return false; }
            if (src[i + 2] == '{') {
              uint32_t j = i + 3, cp = 0, digits = 0;
              while (j < size && src[j] != '}') {
                const uint8_t hc = src[j];
                uint32_t v;
                if (hc >= '0' && hc <= '9') v = (uint32_t)(hc - '0');
                else if (hc >= 'a' && hc <= 'f') v = (uint32_t)(hc - 'a' + 10);
                else if (hc >= 'A' && hc <= 'F') v = (uint32_t)(hc - 'A' + 10);
                else { p->failed = true; return false; }
                cp = (cp << 4) | v;
                if (cp > 0x10FFFFU) { p->failed = true; return false; }
                digits++;
                j++;
              }
              if (digits == 0 || j >= size || src[j] != '}') { p->failed = true; return false; }
              i = j + 1;
            } else {
              if (i + 5 >= size || !is_hex(src[i + 2]) || !is_hex(src[i + 3]) ||
                  !is_hex(src[i + 4]) || !is_hex(src[i + 5])) { p->failed = true; return false; }
              i += 6;
            }
          } else {
            i += 2;
          }
        } else {
          i++;
        }
      }
      if (i >= size) { p->failed = true; return false; }
      i++;
      p->pos = i;
      p->tok = (tok_t){ .kind = TOK_STR, .ch = c, .kw = KW_NONE, .had_nl = nl, .start = start, .end = i };
      p->allow_regex = false;
      return true;
    }

    case '`':
      p->pos = i + 1;
      p->tok.had_nl = nl;
      if (!scan_template_from(p, start, true)) { p->failed = true; return false; }
      return true;

    case '.':
      if (i + 1 < size && src[i + 1] >= '0' && src[i + 1] <= '9') goto scan_num;
      if (i + 2 < size && src[i + 1] == '.' && src[i + 2] == '.') {
        p->pos = i + 3;
        p->tok = (tok_t){ .kind = TOK_DOTDOTDOT, .ch = '.', .kw = KW_NONE, .had_nl = nl, .start = start, .end = i + 3 };
        p->allow_regex = true;
        return true;
      }
      p->pos = i + 1;
      p->tok = (tok_t){ .kind = TOK_PUNC, .ch = '.', .kw = KW_NONE, .had_nl = nl, .start = start, .end = i + 1 };
      p->allow_regex = true;
      return true;

    case '0': case '1': case '2': case '3': case '4':
    case '5': case '6': case '7': case '8': case '9':
    scan_num: {
      /* Strict numeric literal validation (declines malformed literals like 0x, 1.2.3, 1e+ to Pulse) */
      if (c == '0' && i + 1 < size && (src[i + 1] == 'x' || src[i + 1] == 'X' ||
          src[i + 1] == 'b' || src[i + 1] == 'B' || src[i + 1] == 'o' || src[i + 1] == 'O')) {
        const uint8_t base = src[i + 1] | 32;
        i += 2;
        uint32_t digits = 0;
        while (i < size) {
          const uint8_t d = src[i];
          if (d == '_') { i++; continue; }
          if (base == 'x' && ((d >= '0' && d <= '9') || (d >= 'a' && d <= 'f') || (d >= 'A' && d <= 'F'))) { digits++; i++; continue; }
          if (base == 'b' && (d == '0' || d == '1')) { digits++; i++; continue; }
          if (base == 'o' && (d >= '0' && d <= '7')) { digits++; i++; continue; }
          break;
        }
        if (digits == 0) { p->failed = true; return false; }
        if (i < size && src[i] == 'n') i++;
        if (i < size && (is_id_cont(src[i]) || src[i] == '.' || src[i] >= 0x80U)) { p->failed = true; return false; }
      } else {
        bool has_dot = (c == '.');
        bool has_exp = false;
        if (c == '0' && i + 1 < size && src[i + 1] >= '0' && src[i + 1] <= '9') {
          p->failed = true; return false; /* Legacy octal / leading-zero decimal */
        }
        i++;
        while (i < size && ((src[i] >= '0' && src[i] <= '9') || src[i] == '_')) i++;
        if (!has_dot && i < size && src[i] == '.') {
          has_dot = true;
          i++;
          while (i < size && ((src[i] >= '0' && src[i] <= '9') || src[i] == '_')) i++;
        }
        if (i < size && (src[i] == 'e' || src[i] == 'E')) {
          has_exp = true;
          i++;
          if (i < size && (src[i] == '+' || src[i] == '-')) i++;
          uint32_t edigits = 0;
          while (i < size && ((src[i] >= '0' && src[i] <= '9') || src[i] == '_')) {
            if (src[i] != '_') edigits++;
            i++;
          }
          if (edigits == 0) { p->failed = true; return false; }
        }
        if (!has_dot && !has_exp && i < size && src[i] == 'n') i++;
        if (i < size && (is_id_cont(src[i]) || src[i] == '.' || src[i] >= 0x80U)) { p->failed = true; return false; }
      }
      p->pos = i;
      p->tok = (tok_t){ .kind = TOK_NUM, .ch = c, .kw = KW_NONE, .had_nl = nl, .start = start, .end = i };
      p->allow_regex = false;
      return true;
    }

    case '/':
      if (p->allow_regex) {
        i++;
        bool in_class = false;
        while (i < size) {
          const uint8_t r = src[i];
          if (r == '\n' || r == '\r') { p->failed = true; return false; }
          if (r == '\\') { i += 2; continue; }
          if (r == '[') { in_class = true; i++; continue; }
          if (r == ']') { in_class = false; i++; continue; }
          if (r == '/' && !in_class) { i++; break; }
          i++;
        }
        if (i > size || src[i - 1] != '/') { p->failed = true; return false; }
        while (i < size && is_id_cont(src[i])) {
          if (src[i] == 'v') { p->failed = true; return false; } /* Keep /v regexes on javascript route */
          i++;
        }
        if (i < size && src[i] >= 0x80U) { p->failed = true; return false; }
        p->pos = i;
        p->tok = (tok_t){ .kind = TOK_REGEX, .ch = '/', .kw = KW_NONE, .had_nl = nl, .start = start, .end = i };
        p->allow_regex = false;
        return true;
      }
      if (i + 1 < size && src[i + 1] == '=') {
        p->pos = i + 2;
        p->tok = (tok_t){ .kind = TOK_OP2, .ch = '/', .kw = KW_NONE, .had_nl = nl, .start = start, .end = i + 2 };
        p->allow_regex = true;
        return true;
      }
      p->pos = i + 1;
      p->tok = (tok_t){ .kind = TOK_PUNC, .ch = '/', .kw = KW_NONE, .had_nl = nl, .start = start, .end = i + 1 };
      p->allow_regex = true;
      return true;

    case '=':
      if (i + 1 < size) {
        if (src[i + 1] == '>') {
          p->pos = i + 2;
          p->tok = (tok_t){ .kind = TOK_ARROW, .ch = '=', .kw = KW_NONE, .had_nl = nl, .start = start, .end = i + 2 };
          p->allow_regex = true;
          return true;
        }
        if (src[i + 1] == '=') {
          const uint32_t end = (i + 2 < size && src[i + 2] == '=') ? i + 3 : i + 2;
          p->pos = end;
          p->tok = (tok_t){ .kind = TOK_OP2, .ch = '=', .kw = KW_NONE, .had_nl = nl, .start = start, .end = end };
          p->allow_regex = true;
          return true;
        }
      }
      p->pos = i + 1;
      p->tok = (tok_t){ .kind = TOK_PUNC, .ch = '=', .kw = KW_NONE, .had_nl = nl, .start = start, .end = i + 1 };
      p->allow_regex = true;
      return true;

    case '?':
      if (i + 1 < size) {
        if (src[i + 1] == '.' && !(i + 2 < size && src[i + 2] >= '0' && src[i + 2] <= '9')) {
          uint32_t k = i + 2;
          while (k < size && (src[k] == ' ' || src[k] == '\t' || src[k] == '\n' || src[k] == '\r')) k++;
          if (k < size && src[k] == '#') { p->failed = true; return false; }
          p->pos = i + 2;
          p->tok = (tok_t){ .kind = TOK_QDOT, .ch = '?', .kw = KW_NONE, .had_nl = nl, .start = start, .end = i + 2 };
          p->allow_regex = false;
          return true;
        }
        if (src[i + 1] == '?') {
          const uint32_t end = (i + 2 < size && src[i + 2] == '=') ? i + 3 : i + 2;
          p->pos = end;
          p->tok = (tok_t){ .kind = TOK_OP2, .ch = '?', .kw = KW_NONE, .had_nl = nl, .start = start, .end = end };
          p->allow_regex = true;
          return true;
        }
      }
      p->pos = i + 1;
      p->tok = (tok_t){ .kind = TOK_PUNC, .ch = '?', .kw = KW_NONE, .had_nl = nl, .start = start, .end = i + 1 };
      p->allow_regex = true;
      return true;

    default:
      break;
  }

  /* Remaining multi-char operators: !, <, >, &, |, +, -, *, %, ^ */
  if (c == '<' && i + 3 < size && src[i + 1] == '!' && src[i + 2] == '-' && src[i + 3] == '-') {
    p->failed = true;
    return false;
  }
  if (c == '-' && i + 2 < size && src[i + 1] == '-' && src[i + 2] == '>') {
    p->failed = true;
    return false;
  }
  if (i + 1 < size) {
    const uint8_t c2 = src[i + 1];
    if ((c == '!' && c2 == '=') || (c == '<' && (c2 == '=' || c2 == '<')) ||
        (c == '>' && (c2 == '=' || c2 == '>')) || (c == '&' && (c2 == '&' || c2 == '=')) ||
        (c == '|' && (c2 == '|' || c2 == '=')) || (c == '+' && (c2 == '+' || c2 == '=')) ||
        (c == '-' && (c2 == '-' || c2 == '=')) || (c == '*' && (c2 == '*' || c2 == '=')) ||
        ((c == '%' || c == '^') && c2 == '=')) {
      uint32_t end = i + 2;
      if (end < size) {
        const uint8_t c3 = src[end];
        if ((c == '!' && c2 == '=' && c3 == '=') ||
            ((c == '&' && c2 == '&') && c3 == '=') ||
            ((c == '|' && c2 == '|') && c3 == '=') ||
            ((c == '*' && c2 == '*') && c3 == '=') ||
            ((c == '<' && c2 == '<') && c3 == '=') ||
            ((c == '>' && c2 == '>') && (c3 == '=' || c3 == '>'))) {
          end++;
          if (c == '>' && c2 == '>' && c3 == '>' && end < size && src[end] == '=') end++;
        }
      }
      const bool is_inc_dec = (c == '+' && c2 == '+') || (c == '-' && c2 == '-');
      p->pos = end;
      p->tok = (tok_t){ .kind = TOK_OP2, .ch = is_inc_dec ? (c == '+' ? 'P' : 'M') : c, .kw = KW_NONE, .had_nl = nl, .start = start, .end = end };
      p->allow_regex = !is_inc_dec;
      return true;
    }
  }

  p->pos = i + 1;
  p->tok = (tok_t){ .kind = TOK_PUNC, .ch = c, .kw = KW_NONE, .had_nl = nl, .start = start, .end = i + 1 };
  p->allow_regex = true;
  return true;
}

/* Save/restore parser state for speculative lookahead */
typedef struct {
  uint32_t pos;
  uint32_t prev_end;
  bool allow_regex;
  uint32_t depth;
  uint32_t type_obj_depth;
  uint32_t tpl_depth;
  tok_t tok;
} fs_mark_t;

static inline fs_mark_t save_mark(const fs_t *p)
  _ensures(return.pos == p->pos && return.prev_end == p->prev_end &&
           return.allow_regex == p->allow_regex && return.depth == p->depth &&
           return.type_obj_depth == p->type_obj_depth && return.tpl_depth == p->tpl_depth)
{
  return (fs_mark_t){ p->pos, p->prev_end, p->allow_regex, p->depth, p->type_obj_depth, p->tpl_depth, p->tok };
}

static inline void restore_mark(fs_t *p, fs_mark_t m)
  _ensures(p->pos == m.pos && p->prev_end == m.prev_end &&
           p->allow_regex == m.allow_regex && p->depth == m.depth &&
           p->type_obj_depth == m.type_obj_depth && p->tpl_depth == m.tpl_depth &&
           p->failed == false)
{
  p->pos = m.pos;
  p->prev_end = m.prev_end;
  p->allow_regex = m.allow_regex;
  p->depth = m.depth;
  p->type_obj_depth = m.type_obj_depth;
  p->tpl_depth = m.tpl_depth;
  p->tok = m.tok;
  p->failed = false;
}

/* Forward declarations for strict TypeScript type grammar */
static bool parse_type(fs_t *p, uint32_t depth);
static bool parse_return_type(fs_t *p, uint32_t depth);
static bool parse_type_args(fs_t *p, uint32_t depth);
static bool parse_type_params(fs_t *p, uint32_t depth);
static bool parse_type_object(fs_t *p, uint32_t depth, bool is_class, bool allow_mapped);

static inline bool is_ts_reserved_type_name(const fs_t *p)
  _requires(p->tok.kw < KW_COUNT)
  _ensures(return == (p->tok.kind != TOK_ID || kw_reserved_type_name[p->tok.kw] != 0U))
{
  return p->tok.kind != TOK_ID || kw_reserved_type_name[p->tok.kw] != 0;
}

static bool parse_type_param_list_in_parens(fs_t *p, uint32_t depth) {
  if (!tok_is_punc(p, '(')) return false;
  if (!next_tok(p)) return false;
  uint32_t idx = 0;
  while (!tok_is_punc(p, ')')) {
    if (p->tok.kind == TOK_EOF) return false;
    bool is_rest = false;
    if (p->tok.kind == TOK_DOTDOTDOT) {
      is_rest = true;
      if (!next_tok(p)) return false;
    }
    if (tok_is_punc(p, '{') || tok_is_punc(p, '[')) {
      const uint8_t open_c = p->tok.ch;
      const uint8_t close_c = open_c == '{' ? '}' : ']';
      uint32_t pd = 1;
      if (!next_tok(p)) return false;
      while (pd > 0 && p->tok.kind != TOK_EOF) {
        if (tok_is_punc(p, open_c)) pd++;
        else if (tok_is_punc(p, close_c)) pd--;
        if (!next_tok(p)) return false;
      }
      if (pd != 0) return false;
    } else {
      if (p->tok.kind != TOK_ID) return false;
      /* Reject JS reserved words as type-signature parameter names (allow `this` only as first non-rest param) */
      if (is_ts_reserved_type_name(p) && !(idx == 0 && !is_rest && tok_is_kw(p, KW_THIS))) return false;
      if (!next_tok(p)) return false;
    }
    if (tok_is_punc(p, '?')) {
      if (!next_tok(p)) return false;
    }
    if (tok_is_punc(p, ':')) {
      if (!next_tok(p)) return false;
      if (!parse_type(p, depth + 1)) return false;
    }
    if (tok_is_punc(p, ',')) {
      if (!next_tok(p)) return false;
      if (tok_is_punc(p, ')')) break;
    } else if (!tok_is_punc(p, ')')) {
      return false;
    }
    idx++;
  }
  return next_tok(p);
}

/* Consume closing '>' of a type argument/parameter list, splitting '>>' / '>>>' / '>=' if needed */
static bool consume_gt(fs_t *p) {
  if (tok_is_punc(p, '>')) return next_tok(p);
  if (p->tok.kind == TOK_OP2 && p->tok.ch == '>') {
    /* Only the first `>` belongs to the type: shrink the token before next_tok records prev_end, so
     * an erased span ending here keeps the `=` of `>=` / `=>` (TypeScript's reScanGreaterToken). */
    p->tok.end = p->tok.start + 1;
    p->pos = p->tok.start + 1;
    p->allow_regex = false;
    return next_tok(p);
  }
  return false;
}

static inline bool tok_starts_gt(const fs_t *p)
  _ensures(return == ((p->tok.kind == TOK_PUNC && p->tok.ch == '>') ||
                      (p->tok.kind == TOK_OP2 && p->tok.ch == '>')))
{
  return tok_is_punc(p, '>') || (p->tok.kind == TOK_OP2 && p->tok.ch == '>');
}

static bool parse_type_params(fs_t *p, uint32_t depth) {
  if (depth > 48 || !tok_is_punc(p, '<')) return false;
  if (!next_tok(p)) return false;
  if (tok_starts_gt(p)) return false;
  for (;;) {
    while (tok_is_kw(p, KW_CONST) || tok_is_kw(p, KW_IN) || tok_is_kw(p, KW_OUT)) {
      if (!next_tok(p)) return false;
    }
    if (is_ts_reserved_type_name(p)) return false;
    if (!next_tok(p)) return false;
    if (tok_is_kw(p, KW_EXTENDS)) {
      if (!next_tok(p)) return false;
      if (!parse_type(p, depth + 1)) return false;
    }
    if (tok_is_punc(p, '=')) {
      if (!next_tok(p)) return false;
      if (!parse_type(p, depth + 1)) return false;
    }
    if (tok_is_punc(p, ',')) {
      if (!next_tok(p)) return false;
      if (tok_starts_gt(p)) break;
    } else {
      break;
    }
  }
  return consume_gt(p);
}

/* What the token after a complete type-argument list makes of `expr<T>`. */
enum {
  FS_INST_COMPARE = 0, /* the token is an operand of `>`, so the text is the comparison `a < b > c` */
  FS_INST_ERASE = 1,   /* the token is no operand of `>`: erase `<T>` and go on with the same expression */
  FS_INST_ASI = 2,     /* a line break ends the statement: erase `<T>` and start a new statement */
};

/* Single-character punctuators that cannot start an operand: , ) ] } ; . : ? * % & | ^ */
#define FS_INST_END_PUNC(c) ((c) == 44 || (c) == 41 || (c) == 93 || (c) == 125 || (c) == 59 || (c) == 46 || (c) == 58 || \
                             (c) == 63 || (c) == 42 || (c) == 37 || (c) == 38 || (c) == 124 || (c) == 94)
/* Tokens that start an operand on the same line and a statement on the next one: { ! ~ @ # and prefix ++ -- */
#define FS_INST_LINE_PUNC(c) ((c) == 123 || (c) == 33 || (c) == 126 || (c) == 64 || (c) == 35)

/* TypeScript's canFollowTypeArgumentsInExpression over fast-strip tokens. `adjacent` is set when the token
 * touches the closing `>`: `>=`, `>>` and their longer forms are then one operator, not a closer. No operator
 * starts with `>==`, so `==` and `===` never join it. `nl_ends` is set when a line break stands before the token
 * where it can end a statement, which it cannot inside `()`, `[]`, `${}` or the middle of a conditional. A line
 * break before `(` or a template is decided by the caller, and `<`, `>`, `+`, `-`, `/` keep the comparison reading. */
static inline uint8_t fs_inst_follow(uint8_t kind, uint8_t ch, uint8_t kw, bool had_nl, bool nl_ends, bool adjacent)
  _ensures(return <= 2U)
  _ensures((kind == TOK_EOF || kind == TOK_QDOT) ==> return == 1U)
  _ensures(!nl_ends ==> return != 2U)
  _ensures((kind == TOK_NUM || kind == TOK_STR) ==> return == (nl_ends ? 2U : 0U))
  _ensures((kind == TOK_ID && (kw == KW_IN || kw == KW_INSTANCEOF)) ==> return == 1U)
  _ensures((kind == TOK_ID && (kw == KW_AS || kw == KW_SATISFIES)) ==>
           return == (nl_ends ? 2U : had_nl ? 0U : 1U))
  _ensures((kind == TOK_ID && kw != KW_IN && kw != KW_INSTANCEOF && kw != KW_AS && kw != KW_SATISFIES) ==>
           return == (nl_ends ? 2U : 0U))
  _ensures((kind == TOK_PUNC && FS_INST_END_PUNC(ch)) ==> return == 1U)
  _ensures((kind == TOK_PUNC && ch == 61) ==> return == (adjacent ? 0U : 1U))
  _ensures((kind == TOK_PUNC && FS_INST_LINE_PUNC(ch)) ==> return == (nl_ends ? 2U : 0U))
  _ensures((kind == TOK_PUNC && ch == 91) ==> return == (had_nl ? 1U : 0U))
  _ensures((kind == TOK_PUNC && !FS_INST_END_PUNC(ch) && !FS_INST_LINE_PUNC(ch) && ch != 61 && ch != 91) ==> return == 0U)
  _ensures((kind == TOK_OP2 && (ch == 80 || ch == 77)) ==> return == (nl_ends ? 2U : 0U))
  _ensures((kind == TOK_OP2 && ch == 61) ==> return == 1U)
  _ensures((kind == TOK_OP2 && ch == 62) ==> return == (adjacent ? 0U : 1U))
  _ensures((kind == TOK_OP2 && ch == 47) ==> return == 0U)
  _ensures((kind == TOK_OP2 && ch != 80 && ch != 77 && ch != 61 && ch != 62 && ch != 47) ==> return == 1U)
  _ensures((kind != TOK_EOF && kind != TOK_QDOT && kind != TOK_NUM && kind != TOK_STR && kind != TOK_ID &&
            kind != TOK_PUNC && kind != TOK_OP2) ==> return == 0U)
{
  if (kind == TOK_EOF || kind == TOK_QDOT) return FS_INST_ERASE;
  if (kind == TOK_NUM || kind == TOK_STR) return nl_ends ? FS_INST_ASI : FS_INST_COMPARE;
  if (kind == TOK_ID) {
    if (kw == KW_IN || kw == KW_INSTANCEOF) return FS_INST_ERASE;
    if (nl_ends) return FS_INST_ASI;
    return (!had_nl && (kw == KW_AS || kw == KW_SATISFIES)) ? FS_INST_ERASE : FS_INST_COMPARE;
  }
  if (kind == TOK_PUNC) {
    if (FS_INST_END_PUNC(ch)) return FS_INST_ERASE;
    if (ch == '=') return adjacent ? FS_INST_COMPARE : FS_INST_ERASE;
    if (ch == '[') return had_nl ? FS_INST_ERASE : FS_INST_COMPARE; /* an index on the next line: `a<T>\n[1]` */
    return (nl_ends && FS_INST_LINE_PUNC(ch)) ? FS_INST_ASI : FS_INST_COMPARE;
  }
  if (kind == TOK_OP2) {
    if (ch == 'P' || ch == 'M') return nl_ends ? FS_INST_ASI : FS_INST_COMPARE;
    if (ch == '>') return adjacent ? FS_INST_COMPARE : FS_INST_ERASE;
    return ch == '/' ? FS_INST_COMPARE : FS_INST_ERASE;
  }
  return FS_INST_COMPARE;
}

static bool parse_type_args(fs_t *p, uint32_t depth) {
  if (depth > 48 || !tok_is_punc(p, '<')) return false;
  if (!next_tok(p)) return false;
  if (tok_starts_gt(p)) return false;
  for (;;) {
    if (!parse_type(p, depth + 1)) return false;
    if (tok_is_punc(p, ',')) {
      if (!next_tok(p)) return false;
      if (tok_starts_gt(p)) break;
    } else {
      break;
    }
  }
  return consume_gt(p);
}

static bool parse_type_object(fs_t *p, uint32_t depth, bool is_class, bool allow_mapped) {
  if (depth > 48 || !tok_is_punc(p, '{')) return false;
  if (!next_tok(p)) return false;
  p->type_obj_depth++;
  uint32_t member_count = 0;
  while (!tok_is_punc(p, '}')) {
    if (p->tok.kind == TOK_EOF) return false;
    if (tok_is_punc(p, ';')) {
      member_count++;
      if (!next_tok(p)) return false;
      continue;
    }
    bool has_pm_readonly = false;
    if (is_class) {
      for (;;) {
        const uint8_t mkw = p->tok.kw;
        if (mkw != KW_PUBLIC && mkw != KW_PRIVATE && mkw != KW_PROTECTED &&
            mkw != KW_STATIC && mkw != KW_ABSTRACT && mkw != KW_OVERRIDE && mkw != KW_READONLY) break;
        fs_mark_t m = save_mark(p);
        if (!next_tok(p)) return false;
        if (p->tok.had_nl || tok_is_punc(p, ':') || tok_is_punc(p, '?') || tok_is_punc(p, '(') ||
            tok_is_punc(p, '<') || tok_is_punc(p, ';') || tok_is_punc(p, ',') || tok_is_punc(p, '}')) {
          restore_mark(p, m);
          break;
        }
      }
    } else if (tok_is_punc(p, '+') || tok_is_punc(p, '-')) {
      if (!allow_mapped || member_count > 0) return false;
      if (!next_tok(p)) return false;
      if (!tok_is_kw(p, KW_READONLY)) return false;
      if (!next_tok(p)) return false;
      has_pm_readonly = true;
    } else if (tok_is_kw(p, KW_READONLY)) {
      fs_mark_t m = save_mark(p);
      if (!next_tok(p)) return false;
      if (tok_is_punc(p, ':') || tok_is_punc(p, '?') || tok_is_punc(p, '(') || tok_is_punc(p, ';') || tok_is_punc(p, ',') || tok_is_punc(p, '}')) {
        restore_mark(p, m);
      }
    }
    if (has_pm_readonly && !tok_is_punc(p, '[')) return false;
    if (tok_is_kw(p, KW_NEW)) {
      fs_mark_t m = save_mark(p);
      if (!next_tok(p)) return false;
      if (tok_is_punc(p, '<') || tok_is_punc(p, '(')) {
        if (tok_is_punc(p, '<') && !parse_type_params(p, depth + 1)) return false;
        if (!parse_type_param_list_in_parens(p, depth + 1)) return false;
        if (tok_is_punc(p, ':')) {
          if (!next_tok(p)) return false;
          if (!parse_return_type(p, depth + 1)) return false;
        }
        goto member_sep;
      }
      restore_mark(p, m);
    }
    if (tok_is_punc(p, '<') || tok_is_punc(p, '(')) {
      if (tok_is_punc(p, '<') && !parse_type_params(p, depth + 1)) return false;
      if (!parse_type_param_list_in_parens(p, depth + 1)) return false;
      if (tok_is_punc(p, ':')) {
        if (!next_tok(p)) return false;
        if (!parse_return_type(p, depth + 1)) return false;
      }
      goto member_sep;
    }
    if (tok_is_punc(p, '[')) {
      if (!next_tok(p)) return false;
      if (p->tok.kind == TOK_ID) {
        fs_mark_t m = save_mark(p);
        if (!next_tok(p)) return false;
        if (tok_is_kw(p, KW_IN)) {
          if (!allow_mapped || member_count > 0) return false;
          if (!next_tok(p)) return false;
          if (!parse_type(p, depth + 1)) return false;
          if (tok_is_kw(p, KW_AS)) {
            if (!next_tok(p)) return false;
            if (!parse_type(p, depth + 1)) return false;
          }
          if (!tok_is_punc(p, ']')) return false;
          if (!next_tok(p)) return false;
          if (tok_is_punc(p, '+') || tok_is_punc(p, '-')) {
            if (!next_tok(p)) return false;
            if (!tok_is_punc(p, '?')) return false;
            if (!next_tok(p)) return false;
          } else if (tok_is_punc(p, '?')) {
            if (!next_tok(p)) return false;
          }
          if (tok_is_punc(p, ':')) {
            if (!next_tok(p)) return false;
            if (!parse_type(p, depth + 1)) return false;
          }
          if (tok_is_punc(p, ';') && !next_tok(p)) return false;
          if (!tok_is_punc(p, '}')) return false;
          break;
        }
        if (tok_is_punc(p, ':')) {
          if (has_pm_readonly) return false;
          if (!next_tok(p)) return false;
          if (!parse_type(p, depth + 1)) return false;
          if (!tok_is_punc(p, ']')) return false;
          if (!next_tok(p)) return false;
          if (tok_is_punc(p, ':')) {
            if (!next_tok(p)) return false;
            if (!parse_type(p, depth + 1)) return false;
          }
          goto member_sep;
        }
        restore_mark(p, m);
        if (has_pm_readonly) return false;
        /* Simple dotted computed property name `[Symbol.dispose](): void` or `[onInit]?: T` */
        if (!next_tok(p)) return false;
        while (tok_is_punc(p, '.')) {
          if (!next_tok(p) || p->tok.kind != TOK_ID) return false;
          if (!next_tok(p)) return false;
        }
        if (!tok_is_punc(p, ']')) return false;
        if (!next_tok(p)) return false;
        if (tok_is_punc(p, '?') && !next_tok(p)) return false;
        if (tok_is_punc(p, '<') || tok_is_punc(p, '(')) {
          if (tok_is_punc(p, '<') && !parse_type_params(p, depth + 1)) return false;
          if (!parse_type_param_list_in_parens(p, depth + 1)) return false;
          if (tok_is_punc(p, ':')) {
            if (!next_tok(p) || !parse_type(p, depth + 1)) return false;
          }
        } else if (tok_is_punc(p, ':')) {
          if (!next_tok(p) || !parse_type(p, depth + 1)) return false;
        }
        goto member_sep;
      }
      return false;
    }
    if (tok_is_kw(p, KW_GET) || tok_is_kw(p, KW_SET)) {
      fs_mark_t m = save_mark(p);
      if (!next_tok(p)) return false;
      if (p->tok.kind != TOK_ID && p->tok.kind != TOK_STR && p->tok.kind != TOK_NUM) {
        restore_mark(p, m);
      }
    }
    if (is_class && tok_is_punc(p, '#')) {
      if (!next_tok(p) || p->tok.kind != TOK_ID) return false;
      if (!next_tok(p)) return false;
    } else {
      if (p->tok.kind != TOK_ID && p->tok.kind != TOK_STR && p->tok.kind != TOK_NUM) return false;
      if (!next_tok(p)) return false;
    }
    if (tok_is_punc(p, '?') || (is_class && tok_is_punc(p, '!'))) {
      if (!next_tok(p)) return false;
    }
    if (tok_is_punc(p, '<') || tok_is_punc(p, '(')) {
      if (tok_is_punc(p, '<') && !parse_type_params(p, depth + 1)) return false;
      if (!parse_type_param_list_in_parens(p, depth + 1)) return false;
      if (tok_is_punc(p, ':')) {
        if (!next_tok(p)) return false;
        if (!parse_return_type(p, depth + 1)) return false;
      }
    } else if (tok_is_punc(p, ':')) {
      if (!next_tok(p)) return false;
      if (!parse_type(p, depth + 1)) return false;
    }
member_sep:
    member_count++;
    if (tok_is_punc(p, ';') || tok_is_punc(p, ',')) {
      if (!next_tok(p)) return false;
    } else if (!tok_is_punc(p, '}') && !p->tok.had_nl) {
      return false;
    }
  }
  p->type_obj_depth--;
  return next_tok(p);
}

static bool parse_import_type(fs_t *p, uint32_t depth) {
  /* Current token is `import`: parses `import("...")[.Foo.Bar][<T>]` */
  if (!next_tok(p) || !tok_is_punc(p, '(')) return false;
  if (!next_tok(p) || p->tok.kind != TOK_STR) return false;
  if (!next_tok(p) || !tok_is_punc(p, ')')) return false;
  if (!next_tok(p)) return false;
  while (tok_is_punc(p, '.')) {
    if (!next_tok(p) || p->tok.kind != TOK_ID) return false;
    if (!next_tok(p)) return false;
  }
  if (tok_is_punc(p, '<') && !parse_type_args(p, depth + 1)) return false;
  return true;
}

static bool parse_type_primary(fs_t *p, uint32_t depth) {
  if (depth > 48) return false;
  while (tok_is_kw(p, KW_READONLY) || tok_is_kw(p, KW_KEYOF) || tok_is_kw(p, KW_UNIQUE)) {
    if (!next_tok(p)) return false;
  }
  if (tok_is_kw(p, KW_INFER)) {
    if (!next_tok(p)) return false;
    if (is_ts_reserved_type_name(p)) return false;
    if (!next_tok(p)) return false;
    if (tok_is_kw(p, KW_EXTENDS)) {
      if (!next_tok(p)) return false;
      if (!parse_type(p, depth + 1)) return false;
    }
    return true;
  }
  if (tok_is_kw(p, KW_TYPEOF)) {
    if (!next_tok(p)) return false;
    if (tok_is_kw(p, KW_IMPORT)) {
      if (!parse_import_type(p, depth)) return false;
      goto postfix;
    }
    if (p->tok.kind != TOK_ID) return false;
    if (!next_tok(p)) return false;
    while (tok_is_punc(p, '.')) {
      if (!next_tok(p) || p->tok.kind != TOK_ID) return false;
      if (!next_tok(p)) return false;
    }
    /* TypeScript splits `<<` behind a type name and reads type arguments */
    if (p->tok.kind == TOK_OP2 && p->tok.ch == '<' && !p->tok.had_nl && p->src[p->tok.start + 1] == '<') return false;
    if (tok_is_punc(p, '<') && !p->tok.had_nl) {
      if (!parse_type_args(p, depth + 1)) return false;
    }
    goto postfix;
  }
  if (tok_is_punc(p, '(')) {
    if (!next_tok(p)) return false;
    if (!parse_type(p, depth + 1)) return false;
    if (!tok_is_punc(p, ')')) return false;
    if (!next_tok(p)) return false;
    goto postfix;
  }
  if (tok_is_punc(p, '[')) {
    if (!next_tok(p)) return false;
    while (!tok_is_punc(p, ']')) {
      if (p->tok.kind == TOK_EOF) return false;
      if (p->tok.kind == TOK_DOTDOTDOT && !next_tok(p)) return false;
      if (p->tok.kind == TOK_ID) {
        fs_mark_t m = save_mark(p);
        if (!next_tok(p)) return false;
        if (tok_is_punc(p, '?')) {
          if (!next_tok(p)) return false;
          if (!tok_is_punc(p, ':')) restore_mark(p, m);
          else if (!next_tok(p)) return false;
        } else if (tok_is_punc(p, ':')) {
          if (!next_tok(p)) return false;
        } else {
          restore_mark(p, m);
        }
      }
      if (!parse_type(p, depth + 1)) return false;
      if (tok_is_punc(p, '?') && !next_tok(p)) return false;
      if (tok_is_punc(p, ',')) {
        if (!next_tok(p)) return false;
        if (tok_is_punc(p, ']')) break;
      } else if (!tok_is_punc(p, ']')) {
        return false;
      }
    }
    if (!next_tok(p)) return false;
    goto postfix;
  }
  if (tok_is_punc(p, '{')) {
    if (!parse_type_object(p, depth + 1, false, true)) return false;
    goto postfix;
  }
  if (p->tok.kind == TOK_STR || p->tok.kind == TOK_NUM || p->tok.kind == TOK_TPL_FULL) {
    if (!next_tok(p)) return false;
    goto postfix;
  }
  if (p->tok.kind == TOK_TPL_HEAD) {
    for (;;) {
      if (!next_tok(p)) return false;
      if (!parse_type(p, depth + 1)) return false;
      if (!tok_is_punc(p, '}') || p->tpl_depth == 0) return false;
      p->tpl_depth--;
      if (!scan_template_from(p, p->tok.start, false)) return false;
      if (p->tok.kind == TOK_TPL_FULL) {
        if (!next_tok(p)) return false;
        break;
      }
    }
    goto postfix;
  }
  if (tok_is_punc(p, '-')) {
    if (!next_tok(p) || p->tok.kind != TOK_NUM) return false;
    if (!next_tok(p)) return false;
    goto postfix;
  }
  if (p->tok.kind == TOK_ID) {
    if (tok_is_kw(p, KW_IMPORT)) {
      if (!parse_import_type(p, depth)) return false;
      goto postfix;
    }
    if (kw_bad_type_start[p->tok.kw]) return false;
    const tok_t name = p->tok;
    if (!next_tok(p)) return false;
    if (tok_is_punc(p, '<') || (p->tok.kind == TOK_OP2 && p->tok.ch == '<')) {
      /* A keyword type takes no type arguments: `x as number < 6` is a comparison */
      static const char *const keyword_types[] = {
        "any", "bigint", "boolean", "never", "null", "number", "object", "string", "symbol", "undefined", "unknown", "void",
      };
      const uint32_t name_len = name.end - name.start;
      for (uint32_t ki = 0; ki < sizeof(keyword_types) / sizeof(keyword_types[0]); ki++) {
        if (strlen(keyword_types[ki]) == name_len && memcmp(p->src + name.start, keyword_types[ki], name_len) == 0) return true;
      }
    }
    while (tok_is_punc(p, '.')) {
      if (!next_tok(p) || p->tok.kind != TOK_ID) return false;
      if (!next_tok(p)) return false;
    }
    /* TypeScript splits `<<` behind a type name and reads type arguments */
    if (p->tok.kind == TOK_OP2 && p->tok.ch == '<' && !p->tok.had_nl && p->src[p->tok.start + 1] == '<') return false;
    if (tok_is_punc(p, '<') && !p->tok.had_nl) {
      if (!parse_type_args(p, depth + 1)) return false;
    }
    goto postfix;
  }
  return false;

postfix:
  while (tok_is_punc(p, '[')) {
    /* Decline newline-preceded `[` at statement level (`type T = number\n[foo];`),
     * but inside `{ ... }` object/interface types it starts the next computed-key member. */
    if (p->tok.had_nl) {
      if (p->type_obj_depth > 0) break;
      return false;
    }
    if (!next_tok(p)) return false;
    if (tok_is_punc(p, ']')) {
      if (!next_tok(p)) return false;
    } else {
      if (!parse_type(p, depth + 1)) return false;
      if (!tok_is_punc(p, ']')) return false;
      if (!next_tok(p)) return false;
    }
  }
  return true;
}

static bool parse_type_non_cond(fs_t *p, uint32_t depth) {
  if (tok_is_punc(p, '|') || tok_is_punc(p, '&')) {
    if (!next_tok(p)) return false;
  }
  if (!parse_type_primary(p, depth)) return false;
  while (tok_is_punc(p, '|') || tok_is_punc(p, '&')) {
    if (!next_tok(p)) return false;
    if (!parse_type_primary(p, depth)) return false;
  }
  return true;
}

static bool parse_return_type(fs_t *p, uint32_t depth) {
  /* Type predicates (`asserts x [is T]`, `x is T`, `this is T`) are only valid in return-type positions. */
  if (depth > 48) return false;
  if (tok_is_kw(p, KW_ASSERTS)) {
    fs_mark_t m = save_mark(p);
    if (next_tok(p) && !p->tok.had_nl && p->tok.kind == TOK_ID) {
      if (!next_tok(p)) return false;
      if (!p->tok.had_nl && tok_is_kw(p, KW_IS)) {
        if (!next_tok(p)) return false;
        return parse_type(p, depth + 1);
      }
      return true;
    }
    restore_mark(p, m);
  }
  if (p->tok.kind == TOK_ID) {
    fs_mark_t m = save_mark(p);
    if (next_tok(p) && !p->tok.had_nl && tok_is_kw(p, KW_IS)) {
      if (!next_tok(p)) return false;
      return parse_type(p, depth + 1);
    }
    restore_mark(p, m);
  }
  return parse_type(p, depth);
}

static bool parse_type_ex(fs_t *p, uint32_t depth, bool allow_cond) {
  if (depth > 48) return false;
  /* Unparenthesized function / constructor types are only valid at top-level of parse_type
   * (never as direct operands of `|` or `&`, which TypeScript rejects as a syntax error). */
  if (tok_is_kw(p, KW_ABSTRACT)) {
    if (!next_tok(p) || !tok_is_kw(p, KW_NEW)) return false;
    if (!next_tok(p)) return false;
    if (tok_is_punc(p, '<') && !parse_type_params(p, depth + 1)) return false;
    if (!parse_type_param_list_in_parens(p, depth + 1)) return false;
    if (p->tok.kind != TOK_ARROW) return false;
    if (!next_tok(p)) return false;
    return parse_return_type(p, depth + 1);
  }
  if (tok_is_kw(p, KW_NEW)) {
    if (!next_tok(p)) return false;
    if (tok_is_punc(p, '<') && !parse_type_params(p, depth + 1)) return false;
    if (!parse_type_param_list_in_parens(p, depth + 1)) return false;
    if (p->tok.kind != TOK_ARROW) return false;
    if (!next_tok(p)) return false;
    return parse_return_type(p, depth + 1);
  }
  if (tok_is_punc(p, '<')) {
    if (!parse_type_params(p, depth + 1)) return false;
    if (!parse_type_param_list_in_parens(p, depth + 1)) return false;
    if (p->tok.kind != TOK_ARROW) return false;
    if (!next_tok(p)) return false;
    return parse_return_type(p, depth + 1);
  }
  if (tok_is_punc(p, '(')) {
    fs_mark_t m = save_mark(p);
    if (parse_type_param_list_in_parens(p, depth + 1) && p->tok.kind == TOK_ARROW) {
      if (!next_tok(p)) return false;
      return parse_return_type(p, depth + 1);
    }
    restore_mark(p, m);
  }
  if (!parse_type_non_cond(p, depth)) return false;
  if (allow_cond && !p->tok.had_nl && tok_is_kw(p, KW_EXTENDS)) {
    if (!next_tok(p)) return false;
    if (!parse_type_ex(p, depth + 1, false)) return false;
    if (!tok_is_punc(p, '?')) return false;
    if (!next_tok(p)) return false;
    if (!parse_type(p, depth + 1)) return false;
    if (!tok_is_punc(p, ':')) return false;
    if (!next_tok(p)) return false;
    if (!parse_type(p, depth + 1)) return false;
  }
  return true;
}

static bool parse_type(fs_t *p, uint32_t depth) {
  return parse_type_ex(p, depth, true);
}

static bool parse_type_alias(fs_t *p, uint32_t erase_start, bool sep) {
  if (!next_tok(p)) return false;
  if (p->tok.had_nl || is_ts_reserved_type_name(p)) return false;
  if (!next_tok(p)) return false;
  if (tok_is_punc(p, '<') && !parse_type_params(p, 0)) return false;
  if (!tok_is_punc(p, '=')) return false;
  if (!next_tok(p)) return false;
  if (!parse_type(p, 0)) return false;
  uint32_t erase_end = p->prev_end;
  if (tok_is_punc(p, ';')) {
    erase_end = p->tok.end;
    if (!next_tok(p)) return false;
  } else if (p->tok.kind != TOK_EOF && !p->tok.had_nl && !tok_is_punc(p, '}')) {
    return false;
  }
  blank_span(p, erase_start, erase_end, sep);
  p->erased_any_stmt = true;
  return true;
}

static bool parse_interface_decl(fs_t *p, uint32_t erase_start, bool sep) {
  if (!next_tok(p)) return false;
  if (p->tok.had_nl || is_ts_reserved_type_name(p)) return false;
  if (!next_tok(p)) return false;
  if (tok_is_punc(p, '<') && !parse_type_params(p, 0)) return false;
  if (tok_is_kw(p, KW_EXTENDS)) {
    if (!next_tok(p)) return false;
    for (;;) {
      if (!parse_type_primary(p, 0)) return false;
      if (tok_is_punc(p, ',')) {
        if (!next_tok(p)) return false;
      } else {
        break;
      }
    }
  }
  if (!tok_is_punc(p, '{')) return false;
  if (!parse_type_object(p, 0, false, false)) return false;
  uint32_t erase_end = p->prev_end;
  if (tok_is_punc(p, ';')) {
    erase_end = p->tok.end;
    if (!next_tok(p)) return false;
  }
  blank_span(p, erase_start, erase_end, sep);
  p->erased_any_stmt = true;
  return true;
}

static bool parse_declare_stmt(fs_t *p, uint32_t erase_start, bool sep);

/* Strict ambient block `{ ... }` for `declare global { ... }` and `declare module "x" { ... }`. */
static bool parse_ambient_block(fs_t *p, uint32_t erase_start, bool sep, uint32_t depth) {
  if (depth > 4 || p->has_jsx_tag || !tok_is_punc(p, '{')) return false;
  if (!next_tok(p)) return false;
  while (!tok_is_punc(p, '}')) {
    if (tok_is_punc(p, ';')) { if (!next_tok(p)) return false; continue; }
    if (tok_is_kw(p, KW_EXPORT)) {
      if (!next_tok(p)) return false;
      if (tok_is_punc(p, '{')) return false;
    }
    /* Recursive blocks share the enclosing runtime namespace. Only value leaves instantiate it. */
    if (p->sc->ns_depth && (tok_is_kw(p, KW_CONST) || tok_is_kw(p, KW_LET) ||
                            tok_is_kw(p, KW_VAR) || tok_is_kw(p, KW_FUNCTION))) {
      p->sc->ns_stack[p->sc->ns_depth - 1].has_value = true;
    }
    if (tok_is_kw(p, KW_INTERFACE)) {
      if (!parse_interface_decl(p, p->tok.start, false)) return false;
    } else if (tok_is_kw(p, KW_TYPE)) {
      if (!parse_type_alias(p, p->tok.start, false)) return false;
    } else if (tok_is_kw(p, KW_CONST) || tok_is_kw(p, KW_LET) || tok_is_kw(p, KW_VAR)) {
      if (!next_tok(p) || tok_is_kw(p, KW_ENUM)) return false;
      for (;;) {
        if (is_ts_reserved_type_name(p)) return false;
        if (!next_tok(p)) return false;
        if (tok_is_punc(p, ':')) {
          if (!next_tok(p) || !parse_type(p, 0)) return false;
        }
        if (tok_is_punc(p, ',')) { if (!next_tok(p)) return false; }
        else break;
      }
      if (tok_is_punc(p, ';')) { if (!next_tok(p)) return false; }
      else if (p->tok.kind != TOK_EOF && !p->tok.had_nl && !tok_is_punc(p, '}')) return false;
    } else if (tok_is_kw(p, KW_FUNCTION)) {
      if (!next_tok(p) || is_ts_reserved_type_name(p)) return false;
      if (!next_tok(p)) return false;
      if (tok_is_punc(p, '<') && !parse_type_params(p, 0)) return false;
      if (!parse_type_param_list_in_parens(p, 0)) return false;
      if (tok_is_punc(p, ':')) {
        if (!next_tok(p) || !parse_return_type(p, 0)) return false;
      }
      if (tok_is_punc(p, ';')) { if (!next_tok(p)) return false; }
      else if (p->tok.kind != TOK_EOF && !p->tok.had_nl && !tok_is_punc(p, '}')) return false;
    } else if (tok_is_kw(p, KW_NAMESPACE)) {
      if (!next_tok(p) || p->tok.kind != TOK_ID) return false;
      if (!next_tok(p)) return false;
      while (tok_is_punc(p, '.')) {
        if (!next_tok(p) || p->tok.kind != TOK_ID) return false;
        if (!next_tok(p)) return false;
      }
      if (!parse_ambient_block(p, p->tok.start, false, depth + 1)) return false;
    } else {
      return false;
    }
  }
  const uint32_t erase_end = p->tok.end;
  if (!next_tok(p)) return false;
  blank_span(p, erase_start, erase_end, sep);
  p->erased_any_stmt = true;
  return true;
}

static bool parse_declare_stmt(fs_t *p, uint32_t erase_start, bool sep) {
  if (!next_tok(p)) return false;
  if (p->tok.had_nl) return false;
  /* Erasing an ambient value still instantiates its containing namespace. */
  if (p->sc->ns_depth && !tok_is_kw(p, KW_TYPE) && !tok_is_kw(p, KW_INTERFACE) &&
      !tok_is_kw(p, KW_NAMESPACE) && !tok_is_kw(p, KW_MODULE)) {
    p->sc->ns_stack[p->sc->ns_depth - 1].has_value = true;
  }
  if (tok_is_kw(p, KW_NAMESPACE)) {
    if (!next_tok(p) || p->tok.kind != TOK_ID) return false;
    if (!next_tok(p)) return false;
    while (tok_is_punc(p, '.')) {
      if (!next_tok(p) || p->tok.kind != TOK_ID) return false;
      if (!next_tok(p)) return false;
    }
    return parse_ambient_block(p, erase_start, sep, 0);
  }
  if (tok_is_kw(p, KW_MODULE)) {
    if (!next_tok(p) || p->tok.kind != TOK_STR) return false;
    if (!next_tok(p)) return false;
    if (tok_is_punc(p, '{')) return parse_ambient_block(p, erase_start, sep, 0);
    if (p->sc->ns_depth) p->sc->ns_stack[p->sc->ns_depth - 1].has_value = true;
    uint32_t erase_end = p->prev_end;
    if (tok_is_punc(p, ';')) {
      erase_end = p->tok.end;
      if (!next_tok(p)) return false;
    } else if (p->tok.kind != TOK_EOF && !p->tok.had_nl && !tok_is_punc(p, '}')) {
      return false;
    }
    blank_span(p, erase_start, erase_end, sep);
    p->erased_any_stmt = true;
    return true;
  }
  if (p->tok.kind == TOK_ID && (p->tok.end - p->tok.start) == 6 &&
      memcmp(p->src + p->tok.start, "global", 6) == 0) {
    if (!next_tok(p)) return false;
    return parse_ambient_block(p, erase_start, sep, 0);
  }
  if (tok_is_kw(p, KW_TYPE)) return parse_type_alias(p, erase_start, sep);
  if (tok_is_kw(p, KW_INTERFACE)) return parse_interface_decl(p, erase_start, sep);
  if (tok_is_kw(p, KW_CONST) || tok_is_kw(p, KW_LET) || tok_is_kw(p, KW_VAR)) {
    if (!next_tok(p)) return false;
    if (tok_is_kw(p, KW_ENUM)) return false;
    for (;;) {
      if (p->tok.kind != TOK_ID) return false;
      if (!next_tok(p)) return false;
      if (tok_is_punc(p, ':')) {
        if (!next_tok(p)) return false;
        if (!parse_type(p, 0)) return false;
      }
      if (tok_is_punc(p, ',')) {
        if (!next_tok(p)) return false;
      } else {
        break;
      }
    }
    uint32_t erase_end = p->prev_end;
    if (tok_is_punc(p, ';')) {
      erase_end = p->tok.end;
      if (!next_tok(p)) return false;
    } else if (p->tok.kind != TOK_EOF && !p->tok.had_nl && !tok_is_punc(p, '}')) {
      return false;
    }
    blank_span(p, erase_start, erase_end, sep);
    p->erased_any_stmt = true;
    return true;
  }
  if (tok_is_kw(p, KW_FUNCTION)) {
    if (!next_tok(p) || p->tok.kind != TOK_ID) return false;
    if (!next_tok(p)) return false;
    if (tok_is_punc(p, '<') && !parse_type_params(p, 0)) return false;
    if (!parse_type_param_list_in_parens(p, 0)) return false;
    if (tok_is_punc(p, ':')) {
      if (!next_tok(p)) return false;
      if (!parse_return_type(p, 0)) return false;
    }
    uint32_t erase_end = p->prev_end;
    if (tok_is_punc(p, ';')) {
      erase_end = p->tok.end;
      if (!next_tok(p)) return false;
    } else if (p->tok.kind != TOK_EOF && !p->tok.had_nl && !tok_is_punc(p, '}')) {
      return false;
    }
    blank_span(p, erase_start, erase_end, sep);
    p->erased_any_stmt = true;
    return true;
  }
  if (tok_is_kw(p, KW_ABSTRACT)) {
    if (!next_tok(p) || p->tok.had_nl || !tok_is_kw(p, KW_CLASS)) return false;
  }
  if (tok_is_kw(p, KW_CLASS)) {
    if (!next_tok(p) || p->tok.had_nl || is_ts_reserved_type_name(p)) return false;
    if (!next_tok(p)) return false;
    if (tok_is_punc(p, '<') && !parse_type_params(p, 0)) return false;
    if (tok_is_kw(p, KW_EXTENDS)) {
      if (!next_tok(p) || !parse_type_primary(p, 0)) return false;
    }
    if (tok_is_kw(p, KW_IMPLEMENTS)) {
      if (!next_tok(p)) return false;
      for (;;) {
        if (!parse_type_primary(p, 0)) return false;
        if (tok_is_punc(p, ',')) { if (!next_tok(p)) return false; }
        else break;
      }
    }
    if (!tok_is_punc(p, '{') || !parse_type_object(p, 0, true, false)) return false;
    uint32_t erase_end = p->prev_end;
    if (tok_is_punc(p, ';')) {
      erase_end = p->tok.end;
      if (!next_tok(p)) return false;
    }
    blank_span(p, erase_start, erase_end, sep);
    p->erased_any_stmt = true;
    return true;
  }
  return false;
}

typedef struct {
  uint32_t name_start;
  uint32_t name_len;
} fs_param_prop_t;

static bool parse_runtime_params(fs_t *p, bool is_constructor, fs_param_prop_t *param_props, uint32_t *param_prop_count) {
  if (!tok_is_punc(p, '(')) return false;
  if (!next_tok(p)) return false;
  uint32_t idx = 0;
  while (!tok_is_punc(p, ')')) {
    if (p->tok.kind == TOK_EOF) return false;
    bool has_param_prop = false;
    uint32_t pp_mod_start = p->tok.start;
    if (is_constructor && (tok_is_kw(p, KW_PUBLIC) || tok_is_kw(p, KW_PRIVATE) ||
        tok_is_kw(p, KW_PROTECTED) || tok_is_kw(p, KW_READONLY) || tok_is_kw(p, KW_OVERRIDE))) {
      if (!param_props || !param_prop_count || !p->lb) return false;
      bool seen_access = false;
      bool seen_readonly = false;
      while (tok_is_kw(p, KW_PUBLIC) || tok_is_kw(p, KW_PRIVATE) ||
             tok_is_kw(p, KW_PROTECTED) || tok_is_kw(p, KW_READONLY) || tok_is_kw(p, KW_OVERRIDE)) {
        if (tok_is_kw(p, KW_OVERRIDE)) return false;
        if (tok_is_kw(p, KW_READONLY)) {
          if (seen_readonly) return false;
          seen_readonly = true;
        } else {
          if (seen_access) return false;
          seen_access = true;
        }
        if (!next_tok(p)) return false;
        if (p->tok.had_nl) return false;
      }
      has_param_prop = true;
    }
    if (idx == 0 && !has_param_prop && tok_is_kw(p, KW_THIS)) {
      if (is_constructor) return false;
      const uint32_t this_start = p->tok.start;
      if (!next_tok(p) || !tok_is_punc(p, ':')) return false;
      if (!next_tok(p) || !parse_type(p, 0)) return false;
      uint32_t this_end = p->tok.start;
      if (tok_is_punc(p, ',')) {
        this_end = p->tok.end;
        if (!next_tok(p)) return false;
      }
      blank_span(p, this_start, this_end, false);
      idx++;
      continue;
    }
    if (p->tok.kind == TOK_DOTDOTDOT) {
      if (has_param_prop) return false;
      if (!next_tok(p)) return false;
    }
    if (tok_is_punc(p, '{') || tok_is_punc(p, '[')) {
      if (has_param_prop) return false;
      /* This scan skips expression rewriting for namespace exports. */
      for (uint32_t ni = 0; ni < p->sc->ns_depth; ni++) {
        if (p->sc->ns_stack[ni].var_count) return false;
      }
      uint32_t d = 1;
      if (!next_tok(p)) return false;
      while (d > 0 && p->tok.kind != TOK_EOF) {
        if (tok_is_punc(p, '{') || tok_is_punc(p, '[')) d++;
        else if (tok_is_punc(p, '}') || tok_is_punc(p, ']')) d--;
        else if (tok_is_kw(p, KW_AS) || tok_is_kw(p, KW_SATISFIES)) return false;
        if (!next_tok(p)) return false;
      }
      if (d != 0) return false;
    } else if (p->tok.kind == TOK_ID) {
      if (has_param_prop) {
        if (*param_prop_count >= 32) return false;
        const uint32_t name_start = p->tok.start;
        const uint32_t name_len = p->tok.end - p->tok.start;
        if (name_len == 0) return false;
        blank_span(p, pp_mod_start, name_start, false);
        param_props[(*param_prop_count)++] = (fs_param_prop_t){ .name_start = name_start, .name_len = name_len };
      }
      if (!next_tok(p)) return false;
    } else {
      return false;
    }
    if (tok_is_punc(p, '?') || tok_is_punc(p, ':')) {
      const uint32_t ann_start = p->tok.start;
      if (tok_is_punc(p, '?') && !next_tok(p)) return false;
      if (tok_is_punc(p, ':')) {
        if (!next_tok(p) || !parse_type(p, 0)) return false;
      }
      blank_span(p, ann_start, p->prev_end, false);
    }
    if (tok_is_punc(p, '=')) {
      /* This scanner skips nested expressions without resolving namespace reads. */
      for (uint32_t ni = 0; ni < p->sc->ns_depth; ni++) {
        if (p->sc->ns_stack[ni].var_count) return false;
      }
      if (!next_tok(p)) return false;
      uint32_t d = 0;
      while (p->tok.kind != TOK_EOF) {
        if (d == 0 && (tok_is_punc(p, ',') || tok_is_punc(p, ')'))) break;
        if (tok_is_punc(p, '(') || tok_is_punc(p, '[') || tok_is_punc(p, '{')) d++;
        else if (tok_is_punc(p, ')') || tok_is_punc(p, ']') || tok_is_punc(p, '}')) {
          if (d == 0) break;
          d--;
        } else if (tok_is_kw(p, KW_AS) || tok_is_kw(p, KW_SATISFIES)) {
          if (d == 0 && !p->tok.had_nl) {
            const uint32_t as_start = p->tok.start;
            if (!next_tok(p)) return false;
            if (tok_is_kw(p, KW_CONST)) {
              if (!next_tok(p)) return false;
            } else if (!parse_type(p, 0)) {
              return false;
            }
            blank_span(p, as_start, p->prev_end, false);
            continue;
          }
          return false;
        } else if (tok_is_punc(p, '<')) {
          fs_mark_t m = save_mark(p);
          if (parse_type_args(p, 0) && !p->tok.had_nl && tok_is_punc(p, '(')) {
            blank_span(p, m.tok.start, p->prev_end, false);
            continue;
          }
          restore_mark(p, m);
          return false;
        }
        if (!next_tok(p)) return false;
      }
    }
    if (tok_is_punc(p, ',')) {
      if (!next_tok(p)) return false;
      if (tok_is_punc(p, ')')) break;
    } else if (!tok_is_punc(p, ')')) {
      return false;
    }
    idx++;
  }
  return next_tok(p);
}

/* Parse class header after `class` keyword up to `{` (consumes `{`). */
static bool parse_class_header(fs_t *p, bool *has_extends_out) {
  if (has_extends_out) *has_extends_out = false;
  if (!next_tok(p)) return false;
  if (p->tok.kind == TOK_ID && !tok_is_kw(p, KW_EXTENDS) && !tok_is_kw(p, KW_IMPLEMENTS)) {
    if (!next_tok(p)) return false;
  }
  if (tok_is_punc(p, '<')) {
    const uint32_t tp_start = p->tok.start;
    if (!parse_type_params(p, 0)) return false;
    blank_span(p, tp_start, p->prev_end, false);
  }
  if (tok_is_kw(p, KW_EXTENDS)) {
    /* This scan skips expression rewriting for namespace exports. */
    for (uint32_t ni = 0; ni < p->sc->ns_depth; ni++) {
      if (p->sc->ns_stack[ni].var_count) return false;
    }
    if (has_extends_out) *has_extends_out = true;
    if (!next_tok(p)) return false;
    /* Parse simple member/call heritage expression up to `{` or `implements`, erasing trailing `<TypeArgs>` */
    uint32_t d = 0;
    while (p->tok.kind != TOK_EOF) {
      if (d == 0 && (tok_is_punc(p, '{') || tok_is_kw(p, KW_IMPLEMENTS))) break;
      if (d == 0 && tok_is_punc(p, '<')) {
        const uint32_t ta_start = p->tok.start;
        if (!parse_type_args(p, 0)) return false;
        blank_span(p, ta_start, p->prev_end, false);
        continue;
      }
      if (tok_is_punc(p, '(') || tok_is_punc(p, '[') || (d > 0 && tok_is_punc(p, '{'))) d++;
      else if (tok_is_punc(p, ')') || tok_is_punc(p, ']') || (d > 0 && tok_is_punc(p, '}'))) {
        if (d == 0) return false;
        d--;
      } else if (tok_is_punc(p, '{') || tok_is_kw(p, KW_AS) || tok_is_kw(p, KW_SATISFIES)) {
        return false;
      }
      if (!next_tok(p)) return false;
    }
    if (d != 0) return false;
  }
  if (tok_is_kw(p, KW_IMPLEMENTS)) {
    const uint32_t imp_start = p->tok.start;
    if (!next_tok(p)) return false;
    for (;;) {
      if (!parse_type_primary(p, 0)) return false;
      if (tok_is_punc(p, ',')) {
        if (!next_tok(p)) return false;
      } else {
        break;
      }
    }
    blank_span(p, imp_start, p->prev_end, false);
  }
  return tok_is_punc(p, '{');
}

/* Parse `{ [type] a [as b], ... }` in `import` or `export`, erasing inline `type` specifiers.
 * When ALL specifiers are type-only the braces are left empty: the statement and its module request stay. */
typedef struct {
  uint32_t name_start, name_len;
  uint32_t spec_start, spec_end;
  bool elided;
} fs_imp_spec_t;

static bool parse_named_specifiers_ex(fs_t *p, fs_imp_spec_t *imp_specs, uint32_t *imp_count, uint32_t imp_cap) {
  if (!tok_is_punc(p, '{')) return false;
  if (!next_tok(p)) return false;
  uint32_t erased = 0;
  uint32_t spans[32][2];
  while (!tok_is_punc(p, '}')) {
    if (p->tok.kind == TOK_EOF) return false;
    const uint32_t spec_start = p->tok.start;
    bool is_type_spec = false;
    if (tok_is_kw(p, KW_TYPE)) {
      fs_mark_t m = save_mark(p);
      if (!next_tok(p)) return false;
      /* `type` is a modifier unless followed by `,`, `}`, or `as` (without another id after `as`) */
      if (p->tok.kind == TOK_ID || p->tok.kind == TOK_STR) {
        if (tok_is_kw(p, KW_AS)) {
          fs_mark_t m2 = save_mark(p);
          if (!next_tok(p)) return false;
          if (tok_is_kw(p, KW_AS)) {
            restore_mark(p, m2);
            is_type_spec = true;
          } else {
            restore_mark(p, m);
          }
        } else {
          is_type_spec = true;
        }
      } else {
        restore_mark(p, m);
      }
    }
    if (p->tok.kind != TOK_ID && p->tok.kind != TOK_STR) return false;
    const uint32_t name_start = p->tok.start;
    const uint32_t name_len = p->tok.end - p->tok.start;
    const bool plain_id = (p->tok.kind == TOK_ID);
    bool has_alias = false;
    uint32_t local_start = name_start, local_len = name_len;
    if (!next_tok(p)) return false;
    if (tok_is_kw(p, KW_AS)) {
      has_alias = true;
      if (!next_tok(p)) return false;
      if (p->tok.kind != TOK_ID && p->tok.kind != TOK_STR) return false;
      local_start = p->tok.start;
      local_len = p->tok.end - p->tok.start;
      if (!next_tok(p)) return false;
    }
    uint32_t spec_end = p->prev_end;
    if (tok_is_punc(p, ',')) {
      spec_end = p->tok.end;
      if (!next_tok(p)) return false;
    } else if (!tok_is_punc(p, '}')) {
      return false;
    }
    if (is_type_spec) {
      if (erased >= 32) return false;
      spans[erased][0] = spec_start;
      spans[erased][1] = spec_end;
      erased++;
    } else {
      if (imp_specs && imp_count && *imp_count < imp_cap && (plain_id || has_alias)) {
        imp_specs[(*imp_count)++] = (fs_imp_spec_t){
          .name_start = local_start, .name_len = local_len,
          .spec_start = spec_start, .spec_end = spec_end, .elided = false,
        };
      }
    }
  }
  if (erased > 0) {
    for (uint32_t i = 0; i < erased; i++) blank_span(p, spans[i][0], spans[i][1], false);
  }
  return next_tok(p);
}

static void blank_imp_spec(fs_t *p, fs_imp_spec_t *sp) {
  if (sp->elided) return;
  sp->elided = true;
  if (p->lowering && sp->spec_end <= p->flushed && sp->spec_end <= p->lb->len) {
    /* Specifier was already flushed verbatim at the same offset before the first lowering */
    for (uint32_t i = sp->spec_start; i < sp->spec_end; i++) {
      if (p->src[i] != '\n' && p->src[i] != '\r') p->lb->data[i] = ' ';
    }
  } else {
    blank_span(p, sp->spec_start, sp->spec_end, false);
  }
}

static bool parse_named_specifiers(fs_t *p) {
  return parse_named_specifiers_ex(p, NULL, NULL, 0);
}

static bool skip_import_attrs(fs_t *p) {
  if (!p->tok.had_nl && (tok_is_kw(p, KW_WITH) || tok_is_kw(p, KW_ASSERT))) {
    if (!next_tok(p) || !tok_is_punc(p, '{')) return false;
    if (!next_tok(p)) return false;
    while (!tok_is_punc(p, '}')) {
      if (p->tok.kind != TOK_ID && p->tok.kind != TOK_STR) return false;
      if (!next_tok(p) || !tok_is_punc(p, ':')) return false;
      if (!next_tok(p) || p->tok.kind != TOK_STR) return false;
      if (!next_tok(p)) return false;
      if (tok_is_punc(p, ',')) {
        if (!next_tok(p)) return false;
        if (tok_is_punc(p, '}')) break;
      } else if (!tok_is_punc(p, '}')) return false;
    }
    if (!next_tok(p)) return false;
  }
  return true;
}

/* Constant integer expression evaluator for simple enum / const enum initializers */
typedef struct {
  uint32_t name_start;
  uint32_t name_len;
  uint32_t str_start;
  uint32_t str_len;
  int64_t val;
  bool is_str;
  bool is_expr;
} fs_enum_member_t;

static const int64_t FS_MAX_SAFE_INT = INT64_C(9007199254740991);

static inline bool fs_radix_step(uint64_t v, uint64_t base, uint64_t d, _out uint64_t *next_out)
  _requires(v <= 9007199254740991ULL && (base == 2ULL || base == 8ULL || base == 10ULL || base == 16ULL))
  _ensures(return ==> (d < base && *next_out <= 9007199254740991ULL && *next_out == v * base + d))
  _ensures(!return ==> *next_out == 0ULL)
{
  if (d >= base) {
    *next_out = 0ULL;
    return false;
  }
  if (base == 16ULL) {
    if (v > (9007199254740991ULL - d) / 16ULL) {
      *next_out = 0ULL;
      return false;
    }
    *next_out = v * 16ULL + d;
    return true;
  }
  if (base == 10ULL) {
    if (v > (9007199254740991ULL - d) / 10ULL) {
      *next_out = 0ULL;
      return false;
    }
    *next_out = v * 10ULL + d;
    return true;
  }
  if (base == 8ULL) {
    if (v > (9007199254740991ULL - d) / 8ULL) {
      *next_out = 0ULL;
      return false;
    }
    *next_out = v * 8ULL + d;
    return true;
  }
  if (v > (9007199254740991ULL - d) / 2ULL) {
    *next_out = 0ULL;
    return false;
  }
  *next_out = v * 2ULL + d;
  return true;
}

static bool parse_int_literal(_array const uint8_t *s, uint32_t len, int64_t *out)
  _requires(s._length >= len && len <= 0x7fffffffU)
  _ensures(return ==> (len > 0U && *out >= 0 && *out <= 9007199254740991LL))
  _ensures(!return ==> *out == _old(*out))
{
  if (len == 0U || s[len - 1U] == 'n' || s[len - 1U] == '_') return false;
  uint64_t v = 0;
  if (len >= 2U && s[0] == '0' && (s[1] == 'x' || s[1] == 'X' || s[1] == 'b' || s[1] == 'B' || s[1] == 'o' || s[1] == 'O')) {
    if (len < 3U || s[2] == '_') return false;
    const uint64_t base = (s[1] == 'x' || s[1] == 'X') ? 16ULL : (s[1] == 'b' || s[1] == 'B') ? 2ULL : 8ULL;
    uint32_t digits = 0;
    bool prev_sep = false;
    uint32_t i = 2U;
    while (i < len)
      _invariant(_live(i) && _live(v) && _live(digits) && _live(prev_sep))
      _invariant(i >= 2U && i <= len && len <= s._length && v <= 9007199254740991ULL && digits <= i && *out == _old(*out))
      _invariant(base == 2ULL || base == 8ULL || base == 16ULL)
      _decreases(len - i)
    {
      const uint8_t c = s[i];
      if (c == '_') {
        if (prev_sep) return false;
        prev_sep = true;
        i++;
        continue;
      }
      prev_sep = false;
      uint64_t d = 0;
      if (c >= '0' && c <= '9') d = (uint64_t)(c - '0');
      else if (c >= 'a' && c <= 'f') d = (uint64_t)(c - 'a' + 10);
      else if (c >= 'A' && c <= 'F') d = (uint64_t)(c - 'A' + 10);
      else return false;
      uint64_t next_v = 0;
      if (!fs_radix_step(v, base, d, &next_v)) return false;
      v = next_v;
      digits++;
      i++;
    }
    if (digits == 0U || prev_sep) return false;
  } else {
    if (s[0] == '_' || (len > 1U && s[0] == '0')) return false;
    bool prev_sep = false;
    uint32_t i = 0;
    while (i < len)
      _invariant(_live(i) && _live(v) && _live(prev_sep))
      _invariant(i <= len && len <= s._length && v <= 9007199254740991ULL && *out == _old(*out))
      _decreases(len - i)
    {
      const uint8_t c = s[i];
      if (c == '_') {
        if (prev_sep) return false;
        prev_sep = true;
        i++;
        continue;
      }
      prev_sep = false;
      if (c < '0' || c > '9') return false; /* Reject floats / exponents */
      const uint64_t d = (uint64_t)(c - '0');
      uint64_t next_v = 0;
      if (!fs_radix_step(v, 10ULL, d, &next_v)) return false;
      v = next_v;
      i++;
    }
    if (prev_sep) return false;
  }
  *out = (int64_t)v;
  return true;
}

static bool fs_enum_is_reserved(const uint8_t *word, uint32_t len) {
  static const char *const words[] = {
    "true", "false", "null", "this", "void", "typeof",
    "new", "delete", "await", "yield", "super", "in", "instanceof", "function", "class", "import",
    "break", "case", "catch", "const", "continue", "debugger", "default", "do", "else", "enum", "export", "extends",
    "finally", "for", "if", "return", "switch", "throw", "try", "var", "while", "with", "let", "static", "implements",
    "interface", "package", "private", "protected", "public"
  };
  for (size_t i = 0; i < sizeof(words) / sizeof(words[0]); i++) {
    if (strlen(words[i]) == len && memcmp(word, words[i], len) == 0) return true;
  }
  return false;
}

static bool eval_enum_bitor(fs_t *p, const fs_enum_member_t *ms, uint32_t count, int64_t *out, uint32_t depth);

static bool eval_enum_unary(fs_t *p, const fs_enum_member_t *ms, uint32_t count, int64_t *out, uint32_t depth) {
  if (depth > 32) return false;
  if (tok_is_punc(p, '-')) {
    if (!next_tok(p) || !eval_enum_unary(p, ms, count, out, depth + 1)) return false;
    if (*out < -FS_MAX_SAFE_INT || *out > FS_MAX_SAFE_INT) return false;
    *out = -*out;
    return true;
  }
  if (tok_is_punc(p, '+')) {
    if (!next_tok(p) || !eval_enum_unary(p, ms, count, out, depth + 1)) return false;
    return true;
  }
  if (tok_is_punc(p, '~')) {
    if (!next_tok(p) || !eval_enum_unary(p, ms, count, out, depth + 1)) return false;
    *out = (int64_t)(~(int32_t)*out);
    return true;
  }
  if (tok_is_punc(p, '(')) {
    if (!next_tok(p) || !eval_enum_bitor(p, ms, count, out, depth + 1)) return false;
    if (!tok_is_punc(p, ')')) return false;
    return next_tok(p);
  }
  if (p->tok.kind == TOK_NUM) {
    if (!parse_int_literal(p->src + p->tok.start, p->tok.end - p->tok.start, out)) return false;
    return next_tok(p);
  }
  if (p->tok.kind == TOK_ID) {
    const uint32_t len = p->tok.end - p->tok.start;
    if (fs_enum_is_reserved(p->src + p->tok.start, len)) return false;
    for (uint32_t i = 0; i < count; i++) {
      if (!ms[i].is_str && !ms[i].is_expr && ms[i].name_len == len &&
          memcmp(p->src + ms[i].name_start, p->src + p->tok.start, len) == 0) {
        *out = ms[i].val;
        return next_tok(p);
      }
    }
  }
  return false;
}

static bool eval_enum_mul(fs_t *p, const fs_enum_member_t *ms, uint32_t count, int64_t *out, uint32_t depth) {
  if (!eval_enum_unary(p, ms, count, out, depth)) return false;
  while (tok_is_punc(p, '*')) {
    int64_t rhs = 0;
    if (!next_tok(p) || !eval_enum_unary(p, ms, count, &rhs, depth + 1)) return false;
    const __int128 prod = (__int128)(*out) * (__int128)rhs;
    if (prod < -(__int128)FS_MAX_SAFE_INT || prod > (__int128)FS_MAX_SAFE_INT) return false;
    *out = (int64_t)prod;
  }
  return true;
}

static bool eval_enum_add(fs_t *p, const fs_enum_member_t *ms, uint32_t count, int64_t *out, uint32_t depth) {
  if (!eval_enum_mul(p, ms, count, out, depth)) return false;
  while (tok_is_punc(p, '+') || tok_is_punc(p, '-')) {
    const uint8_t op = p->tok.ch;
    int64_t rhs = 0;
    if (!next_tok(p) || !eval_enum_mul(p, ms, count, &rhs, depth + 1)) return false;
    const __int128 res = op == '+' ? ((__int128)(*out) + (__int128)rhs) : ((__int128)(*out) - (__int128)rhs);
    if (res < -(__int128)FS_MAX_SAFE_INT || res > (__int128)FS_MAX_SAFE_INT) return false;
    *out = (int64_t)res;
  }
  return true;
}

static bool eval_enum_shift(fs_t *p, const fs_enum_member_t *ms, uint32_t count, int64_t *out, uint32_t depth) {
  if (!eval_enum_add(p, ms, count, out, depth)) return false;
  while (p->tok.kind == TOK_OP2 && (p->tok.ch == '<' || p->tok.ch == '>')) {
    const uint32_t len = p->tok.end - p->tok.start;
    const uint8_t ch = p->tok.ch;
    if (!((ch == '<' && len == 2 && p->src[p->tok.start + 1] == '<') ||
          (ch == '>' && len == 2 && p->src[p->tok.start + 1] == '>') ||
          (ch == '>' && len == 3 && p->src[p->tok.start + 1] == '>' && p->src[p->tok.start + 2] == '>'))) {
      break;
    }
    int64_t rhs = 0;
    if (!next_tok(p) || !eval_enum_add(p, ms, count, &rhs, depth + 1)) return false;
    const uint32_t sh = (uint32_t)rhs & 31U;
    if (ch == '<') *out = (int64_t)(int32_t)((uint32_t)(int32_t)*out << sh);
    else if (len == 2) *out = (int64_t)((int32_t)*out >> sh);
    else *out = (int64_t)((uint32_t)(int32_t)*out >> sh);
  }
  return true;
}

static bool eval_enum_bitand(fs_t *p, const fs_enum_member_t *ms, uint32_t count, int64_t *out, uint32_t depth) {
  if (!eval_enum_shift(p, ms, count, out, depth)) return false;
  while (tok_is_punc(p, '&')) {
    int64_t rhs = 0;
    if (!next_tok(p) || !eval_enum_shift(p, ms, count, &rhs, depth + 1)) return false;
    *out = (int64_t)((int32_t)*out & (int32_t)rhs);
  }
  return true;
}

static bool eval_enum_bitxor(fs_t *p, const fs_enum_member_t *ms, uint32_t count, int64_t *out, uint32_t depth) {
  if (!eval_enum_bitand(p, ms, count, out, depth)) return false;
  while (tok_is_punc(p, '^')) {
    int64_t rhs = 0;
    if (!next_tok(p) || !eval_enum_bitand(p, ms, count, &rhs, depth + 1)) return false;
    *out = (int64_t)((int32_t)*out ^ (int32_t)rhs);
  }
  return true;
}

static bool eval_enum_bitor(fs_t *p, const fs_enum_member_t *ms, uint32_t count, int64_t *out, uint32_t depth) {
  if (!eval_enum_bitxor(p, ms, count, out, depth)) return false;
  while (tok_is_punc(p, '|')) {
    int64_t rhs = 0;
    if (!next_tok(p) || !eval_enum_bitxor(p, ms, count, &rhs, depth + 1)) return false;
    *out = (int64_t)((int32_t)*out | (int32_t)rhs);
  }
  return true;
}

static bool same_enum_qualifier(const fs_t *p, fs_enum_qualifier_t qualifier, uint32_t start, uint32_t len) {
  return qualifier.len == len &&
         memcmp(p->src + qualifier.start, p->src + start, len) == 0;
}

static uint32_t enum_outer_namespace(const fs_scopes_t *sc)
  _requires(sc->ns_depth == 0U || sc->ns_stack[0].name_start < 0xffffffffU)
  _ensures(sc->ns_depth == 0U ==> return == 0U)
  _ensures(sc->ns_depth > 0U ==> return == sc->ns_stack[0].name_start + 1U && return > 0U)
{
  return sc->ns_depth ? sc->ns_stack[0].name_start + 1U : 0U;
}

static void init_enum_qualifiers(fs_enum_qualifiers_t *list) {
  list->items = list->inline_items;
  list->count = 0;
  list->capacity = sizeof(list->inline_items) / sizeof(list->inline_items[0]);
}

static void free_enum_qualifiers(fs_enum_qualifiers_t *list) {
  if (list->items != list->inline_items) free(list->items);
}

static bool add_enum_qualifier(fs_enum_qualifiers_t *list, fs_enum_qualifier_t qualifier) {
  if (list->count == list->capacity) {
    if (list->capacity > SIZE_MAX / 2 / sizeof(*list->items)) return false;
    const size_t capacity = list->capacity * 2;
    const bool from_inline = list->items == list->inline_items;
    fs_enum_qualifier_t *heap = from_inline
      ? malloc(capacity * sizeof(*heap))
      : realloc(list->items, capacity * sizeof(*heap));
    if (!heap) return false;
    if (from_inline) memcpy(heap, list->inline_items, sizeof(list->inline_items));
    list->items = heap;
    list->capacity = capacity;
  }
  list->items[list->count++] = qualifier;
  return true;
}

/* Treat reopened and sibling namespaces under the same outer namespace conservatively. */
static bool record_nested_enum_binding(fs_scopes_t *sc, uint32_t start, uint32_t len) {
  return add_enum_qualifier(&sc->nested_enum_bindings, (fs_enum_qualifier_t){start, len, enum_outer_namespace(sc)});
}

static bool record_enum_qualifier(fs_t *p, tok_t tok) {
  fs_scopes_t *sc = p->sc;
  const fs_enum_qualifier_t ref = {tok.start, tok.end - tok.start, enum_outer_namespace(sc)};
  return add_enum_qualifier(&sc->enum_qualifier_refs, ref);
}

static bool matches_declared_enum_qualifier(const fs_t *p) {
  const fs_scopes_t *sc = p->sc;
  for (size_t i = 0; i < sc->enum_qualifier_refs.count; i++) {
    const fs_enum_qualifier_t ref = sc->enum_qualifier_refs.items[i];
    for (uint32_t j = 0; j < sc->top_lowered_count; j++) {
      if (same_enum_qualifier(p, ref, sc->top_lowered_starts[j], sc->top_lowered_lens[j])) return true;
    }
    if (!ref.outer_namespace) continue;
    for (size_t j = 0; j < sc->nested_enum_bindings.count; j++) {
      const fs_enum_qualifier_t decl = sc->nested_enum_bindings.items[j];
      if (ref.outer_namespace == decl.outer_namespace && same_enum_qualifier(p, ref, decl.start, decl.len)) return true;
    }
  }
  return false;
}

static bool parse_and_lower_enum(fs_t *p, uint32_t decl_start, bool is_export,
                                 const uint8_t *ns_name, uint32_t ns_len) {
  /* Current token is `enum`. Requires p->lb != NULL. Block-scoped enums need `let E;` -> decline fast-strip. */
  if (!p->lb || (p->depth > 0 && !ns_name)) return false;
  if (!next_tok(p) || is_ts_reserved_type_name(p)) return false;
  const uint32_t name_start = p->tok.start;
  const uint32_t name_len = p->tok.end - p->tok.start;
  if (ns_name && !record_nested_enum_binding(p->sc, name_start, name_len)) return false;
  if (!next_tok(p) || !tok_is_punc(p, '{')) return false;
  if (!next_tok(p)) return false;

  fs_enum_member_t members[256];
  uint32_t count = 0;
  int64_t next_val = 0;
  bool has_next = true;
  while (!tok_is_punc(p, '}')) {
    if (count >= 256 || p->tok.kind != TOK_ID) return false;
    fs_enum_member_t m = { .name_start = p->tok.start, .name_len = p->tok.end - p->tok.start };
    if (m.name_len == 9U && memcmp(p->src + m.name_start, "__proto__", 9U) == 0) return false;
    for (uint32_t mi = 0; mi < count; mi++) {
      if (members[mi].name_len == m.name_len &&
          memcmp(p->src + members[mi].name_start, p->src + m.name_start, m.name_len) == 0) {
        return false;
      }
    }
    if (!next_tok(p)) return false;
    if (tok_is_punc(p, '=')) {
      if (!next_tok(p)) return false;
      if (p->tok.kind == TOK_STR) {
        m.is_str = true;
        m.str_start = p->tok.start;
        m.str_len = p->tok.end - p->tok.start;
        has_next = false;
        if (!next_tok(p)) return false;
      } else {
        fs_mark_t em = save_mark(p);
        int64_t val = 0;
        if (eval_enum_bitor(p, members, count, &val, 0) &&
            (tok_is_punc(p, ',') || tok_is_punc(p, '}'))) {
          m.val = val;
          if (val < FS_MAX_SAFE_INT) {
            next_val = val + 1;
            has_next = true;
          } else {
            has_next = false;
          }
        } else {
          /* Only accept computed enum initializers whose top-level operator is provably numeric
           * (bitwise/shift or arithmetic -, *, /, %, ~; never bare `F.A` or string-returning `+`). */
          restore_mark(p, em);
          const uint32_t expr_s = p->tok.start;
          uint32_t epd = 0, ebd = 0;
          bool prev_dot = false;
          bool prev_was_property = false;
          bool after_global_dot = false;
          tok_t prev = {0};
          bool has_top_numeric_op = false;
          while (p->tok.kind != TOK_EOF) {
            if (epd == 0 && ebd == 0 && (tok_is_punc(p, ',') || tok_is_punc(p, '}'))) break;
            const bool dot = tok_is_punc(p, '.') || p->tok.kind == TOK_QDOT;
            if (dot) {
              const bool global_dot = prev.kind == TOK_ID && !prev_was_property &&
                prev.end - prev.start == 10U && memcmp(p->src + prev.start, "globalThis", 10U) == 0;
              if (prev.kind == TOK_ID && (!prev_was_property || after_global_dot)) {
                if (!record_enum_qualifier(p, prev)) return false;
              }
              after_global_dot = global_dot;
            }
            if (tok_is_punc(p, '{') || tok_is_punc(p, ';') || tok_is_punc(p, '?') || tok_is_punc(p, ':') ||
                p->tok.kind == TOK_ARROW || p->tok.kind == TOK_STR ||
                p->tok.kind == TOK_TPL_FULL || p->tok.kind == TOK_TPL_HEAD ||
                p->tok.kw == KW_FUNCTION || p->tok.kw == KW_CLASS ||
                p->tok.kw == KW_AS || p->tok.kw == KW_SATISFIES) {
              return false;
            }
            if (p->tok.kind == TOK_OP2) {
              const uint32_t olen = p->tok.end - p->tok.start;
              const uint8_t oc = p->tok.ch;
              const bool is_shift =
                (oc == '<' && olen == 2U && p->src[p->tok.start + 1U] == '<') ||
                (oc == '>' && olen == 2U && p->src[p->tok.start + 1U] == '>') ||
                (oc == '>' && olen == 3U && p->src[p->tok.start + 1U] == '>' && p->src[p->tok.start + 2U] == '>');
              if (!is_shift) return false;
              if (epd == 0 && ebd == 0) has_top_numeric_op = true;
            } else if (epd == 0 && ebd == 0 && p->tok.kind == TOK_PUNC) {
              const uint8_t pc = p->tok.ch;
              if (pc == '|' || pc == '^' || pc == '&' || pc == '-' || pc == '*' || pc == '/' || pc == '%' || pc == '~') {
                has_top_numeric_op = true;
              } else if (pc == '=' || pc == '+') {
                return false;
              }
            }
            if (p->tok.kind == TOK_ID && !prev_dot) {
              const uint32_t tlen = p->tok.end - p->tok.start;
              if (tlen == name_len && memcmp(p->src + name_start, p->src + p->tok.start, name_len) == 0) {
                /* Enum's own name (e.g. `E.A` or `f(E)`) may need constant folding or mutate E -> decline fast-strip */
                return false;
              }
              if (!fs_enum_is_reserved(p->src + p->tok.start, tlen)) {
                for (uint32_t mi = 0; mi < count; mi++) {
                  if (members[mi].name_len == tlen &&
                      memcmp(p->src + members[mi].name_start, p->src + p->tok.start, tlen) == 0) {
                    /* Self-member reference in computed initializer requires `E.Member` qualification -> decline fast-strip */
                    return false;
                  }
                }
              }
            }
            prev_was_property = prev_dot;
            prev_dot = dot;
            prev = p->tok;
            if (tok_is_punc(p, '(')) epd++;
            else if (tok_is_punc(p, ')')) { if (epd == 0) return false; epd--; }
            else if (tok_is_punc(p, '[')) ebd++;
            else if (tok_is_punc(p, ']')) { if (ebd == 0) return false; ebd--; }
            if (!next_tok(p)) return false;
          }
          if (!has_top_numeric_op || epd != 0 || ebd != 0 || p->prev_end <= expr_s) return false;
          m.is_expr = true;
          m.str_start = expr_s;
          m.str_len = p->prev_end - expr_s;
          has_next = false;
        }
      }
    } else {
      if (!has_next) return false;
      m.val = next_val;
      if (next_val < FS_MAX_SAFE_INT) next_val++;
      else has_next = false;
    }
    members[count++] = m;
    if (tok_is_punc(p, ',')) {
      if (!next_tok(p)) return false;
      if (tok_is_punc(p, '}')) break;
    } else if (!tok_is_punc(p, '}')) {
      return false;
    }
  }
  const uint32_t enum_end = p->tok.end;
  if (!next_tok(p)) return false;

  if (!lb_flush_to(p, decl_start)) return false;
  if (is_export && !ns_name) {
    if (!lb_puts(p, "export ")) return false;
  }
  /* Match lowering.c's exact single-line enum emission format for byte-identical output */
  if (!lb_puts(p, "var ") || !lb_append(p, p->src + name_start, name_len) ||
      !lb_puts(p, "; (function (") || !lb_append(p, p->src + name_start, name_len) || !lb_puts(p, ") {")) {
    return false;
  }
  char num_buf[32];
  for (uint32_t i = 0; i < count; i++) {
    const fs_enum_member_t *m = &members[i];
    if (m->is_str) {
      if (!lb_append(p, p->src + name_start, name_len) || !lb_puts(p, "[\"") ||
          !lb_append(p, p->src + m->name_start, m->name_len) || !lb_puts(p, "\"]=") ||
          !lb_append(p, p->src + m->str_start, m->str_len) || !lb_puts(p, ";")) return false;
    } else if (m->is_expr) {
      if (!lb_append(p, p->src + name_start, name_len) || !lb_puts(p, "[") ||
          !lb_append(p, p->src + name_start, name_len) || !lb_puts(p, "[\"") ||
          !lb_append(p, p->src + m->name_start, m->name_len) || !lb_puts(p, "\"]=") ||
          !lb_append(p, p->src + m->str_start, m->str_len) || !lb_puts(p, "]=\"") ||
          !lb_append(p, p->src + m->name_start, m->name_len) || !lb_puts(p, "\";")) return false;
    } else {
      const int nlen = snprintf(num_buf, sizeof(num_buf), "%lld", (long long)m->val);
      if (nlen <= 0) return false;
      if (!lb_append(p, p->src + name_start, name_len) || !lb_puts(p, "[") ||
          !lb_append(p, p->src + name_start, name_len) || !lb_puts(p, "[\"") ||
          !lb_append(p, p->src + m->name_start, m->name_len) || !lb_puts(p, "\"]=") ||
          !lb_append(p, num_buf, (size_t)nlen) || !lb_puts(p, "]=\"") ||
          !lb_append(p, p->src + m->name_start, m->name_len) || !lb_puts(p, "\";")) return false;
    }
  }
  if (!lb_puts(p, "})(")) return false;
  if (is_export && ns_name) {
    if (!lb_append(p, p->src + name_start, name_len) || !lb_puts(p, "=") ||
        !lb_append(p, ns_name, ns_len) || !lb_puts(p, ".") || !lb_append(p, p->src + name_start, name_len) ||
        !lb_puts(p, "||(") || !lb_append(p, ns_name, ns_len) || !lb_puts(p, ".") ||
        !lb_append(p, p->src + name_start, name_len) || !lb_puts(p, "={}));")) return false;
  } else {
    if (!lb_append(p, p->src + name_start, name_len) || !lb_puts(p, "||(") ||
        !lb_append(p, p->src + name_start, name_len) || !lb_puts(p, "={}));")) return false;
  }
  p->flushed = enum_end;
  p->has_runtime_stmt = true;
  if (is_export && !ns_name) p->has_runtime_mod = true;
  return true;
}

static bool fast_strip_body(fs_t *p, bool esm, bool stop_on_close_brace, uint32_t entry_depth, uint32_t entry_tpl_depth, uint32_t jsx_depth);

static bool jsx_append_escaped(fs_lower_buf_t *dst, size_t hint, const uint8_t *s, size_t len) {
  size_t seg = 0;
  for (size_t i = 0; i < len; i++) {
    const uint8_t c = s[i];
    if (c == '"' || c == '\\') {
      if (i > seg && !buf_append(dst, hint, s + seg, i - seg)) return false;
      const char esc[2] = { '\\', (char)c };
      if (!buf_append(dst, hint, esc, 2)) return false;
      seg = i + 1;
    } else if (c == '&') {
      /* Decode HTML4 named entities, &apos;, and numeric entities (&#123; / &#x1f;).
       * Unrecognized '&' (e.g. Tailwind "[&>svg]:size-4") stays literal. */
      size_t end = i + 1;
      uint32_t value = 0;
      bool matched = false;
      if (end < len && s[end] == '#') {
        end++;
        const bool hex = (end < len && s[end] == 'x');
        if (hex) end++;
        const size_t first = end;
        bool overflow = false;
        while (end < len) {
          const uint8_t b = s[end];
          uint32_t digit;
          if (b >= '0' && b <= '9') digit = (uint32_t)(b - '0');
          else if (hex && b >= 'a' && b <= 'f') digit = (uint32_t)(b - 'a' + 10);
          else if (hex && b >= 'A' && b <= 'F') digit = (uint32_t)(b - 'A' + 10);
          else break;
          value = value * (hex ? 16U : 10U) + digit;
          if (value > 0x10ffffU) { overflow = true; break; }
          end++;
        }
        if (!overflow && end > first && end < len && s[end] == ';') matched = true;
      } else {
        char name[10];
        size_t nlen = 0;
        while (end < len && nlen < sizeof(name) - 1 && is_id_cont(s[end])) {
          name[nlen++] = (char)s[end++];
        }
        if (nlen > 0 && end < len && s[end] == ';') {
          name[nlen] = '\0';
          size_t lo = 0, hi = sizeof(jsx_entities) / sizeof(jsx_entities[0]);
          while (lo < hi) {
            const size_t mid = lo + (hi - lo) / 2;
            const int cmp = strcmp(name, jsx_entities[mid].name);
            if (cmp < 0) hi = mid;
            else if (cmp > 0) lo = mid + 1;
            else {
              value = jsx_entities[mid].value;
              matched = true;
              break;
            }
          }
        }
      }
      if (matched) {
        if (i > seg && !buf_append(dst, hint, s + seg, i - seg)) return false;
        char esc[16];
        size_t elen = 0;
        if (value == '"' || value == '\\') {
          esc[0] = '\\';
          esc[1] = (char)value;
          elen = 2;
        } else if (value >= 0x20U && value < 0x7fU) {
          esc[0] = (char)value;
          elen = 1;
        } else if (value <= 0xffffU) {
          static const char hex_digits[] = "0123456789abcdef";
          esc[0] = '\\';
          esc[1] = 'u';
          esc[2] = hex_digits[(value >> 12) & 0xfU];
          esc[3] = hex_digits[(value >> 8) & 0xfU];
          esc[4] = hex_digits[(value >> 4) & 0xfU];
          esc[5] = hex_digits[value & 0xfU];
          elen = 6;
        } else {
          static const char hex_digits[] = "0123456789abcdef";
          esc[0] = '\\';
          esc[1] = 'u';
          esc[2] = '{';
          elen = 3;
          char tmp[8];
          size_t tlen = 0;
          uint32_t v = value;
          while (v > 0 && tlen < sizeof(tmp)) {
            tmp[tlen++] = hex_digits[v & 0xfU];
            v >>= 4;
          }
          while (tlen > 0) esc[elen++] = tmp[--tlen];
          esc[elen++] = '}';
        }
        if (!buf_append(dst, hint, esc, elen)) return false;
        i = end; /* loop will increment past ';' */
        seg = end + 1;
      }
    }
  }
  if (len > seg && !buf_append(dst, hint, s + seg, len - seg)) return false;
  return true;
}

/* Returns: 1 = emitted string child, 0 = whitespace-only (skipped), -1 = decline/error */
static int emit_jsx_text(fs_t *p, fs_lower_buf_t *dst) {
  const uint32_t start = p->pos;
  const uint8_t *src = p->src;
  const uint32_t size = p->size;
  bool has_nl = false;
  while (p->pos < size) {
    const uint8_t c = src[p->pos];
    if (c == '<' || c == '{') break;
    if (c == '>' || c == '}') return -1;
    if (c == '\n' || c == '\r') has_nl = true;
    p->pos++;
  }
  const uint32_t end = p->pos;
  if (end == start) return 0;
  if (!has_nl) {
    if (!buf_puts(dst, size, "\"") || !jsx_append_escaped(dst, size, src + start, end - start) ||
        !buf_puts(dst, size, "\"")) return -1;
    return 1;
  }
  bool emitted = false;
  uint32_t cur = start;
  uint32_t line_idx = 0;
  while (cur <= end) {
    uint32_t le = cur;
    while (le < end && src[le] != '\n' && src[le] != '\r') le++;
    uint32_t next = le;
    if (next < end) {
      if (src[next] == '\r' && next + 1 < end && src[next + 1] == '\n') next += 2;
      else next += 1;
    }
    const bool is_first = (line_idx == 0);
    const bool is_last = (le == end);
    uint32_t ls = cur;
    uint32_t te = le;
    if (!is_first) {
      while (ls < te && (src[ls] == ' ' || src[ls] == '\t')) ls++;
    }
    if (!is_last) {
      while (te > ls && (src[te - 1] == ' ' || src[te - 1] == '\t')) te--;
    }
    if (ls < te) {
      if (!emitted) {
        if (!buf_puts(dst, size, "\"")) return -1;
        emitted = true;
      } else {
        if (!buf_puts(dst, size, " ")) return -1;
      }
      if (!jsx_append_escaped(dst, size, src + ls, te - ls)) return -1;
    }
    if (le == end) break;
    cur = next;
    line_idx++;
  }
  if (emitted) {
    if (!buf_puts(dst, size, "\"")) return -1;
    return 1;
  }
  return 0;
}

static bool fast_strip_jsx_expr(fs_t *p, fs_lower_buf_t *dst, uint32_t jsx_depth) {
  /* Let normal_tok check both the callee and arguments against every enclosing namespace. */
  bool check_bindings = false;
  for (uint32_t i = 0; i < p->sc->ns_depth; i++) {
    if (p->sc->ns_stack[i].var_count) { check_bindings = true; break; }
  }
  /* Fast path for simple `{ id }`, `{ a.b.c }`, `{ 123 }`, `{ "str" }` without entering fast_strip_body */
  if ((!check_bindings && p->tok.kind == TOK_ID) || p->tok.kind == TOK_NUM || p->tok.kind == TOK_STR) {
    fs_mark_t m = save_mark(p);
    const uint32_t expr_start = p->tok.start;
    uint32_t expr_end = p->tok.end;
    bool simple = true;
    if (p->tok.kind == TOK_ID) {
      if (p->src[expr_start] == '_') {
        const uint32_t idl = expr_end - expr_start;
        if ((idl == 4 && memcmp(p->src + expr_start, "_jsx", 4) == 0) ||
            (idl == 5 && memcmp(p->src + expr_start, "_jsxs", 5) == 0) ||
            (idl == 9 && memcmp(p->src + expr_start, "_Fragment", 9) == 0)) {
          return false;
        }
      }
      if (!next_tok(p)) return false;
      while (tok_is_punc(p, '.')) {
        if (!next_tok(p) || p->tok.kind != TOK_ID) { simple = false; break; }
        expr_end = p->tok.end;
        if (!next_tok(p)) return false;
      }
      /* Also allow simple 1-arg literal/id calls like `{ t("full_name") }` */
      if (simple && tok_is_punc(p, '(')) {
        if (!next_tok(p)) return false;
        if (p->tok.kind == TOK_STR || p->tok.kind == TOK_NUM || p->tok.kind == TOK_ID) {
          if (p->tok.kind == TOK_ID && p->src[p->tok.start] == '_') simple = false;
          if (simple && next_tok(p) && tok_is_punc(p, ')')) {
            expr_end = p->tok.end;
            if (!next_tok(p)) return false;
          } else {
            simple = false;
          }
        } else if (tok_is_punc(p, ')')) {
          expr_end = p->tok.end;
          if (!next_tok(p)) return false;
        } else {
          simple = false;
        }
      }
    } else {
      if (!next_tok(p)) return false;
    }
    if (simple && tok_is_punc(p, '}')) {
      if (!buf_puts(dst, p->size, "(")) return false;
      if (dst->record_runs && expr_end > expr_start) {
        if (dst->run_count >= dst->run_cap) {
          uint32_t nc = dst->run_cap ? dst->run_cap * 2U : 32U;
          fs_run_t *nr = (fs_run_t *)realloc(dst->runs, (size_t)nc * sizeof(fs_run_t));
          if (!nr) return false;
          dst->runs = nr;
          dst->run_cap = nc;
        }
        dst->runs[dst->run_count++] = (fs_run_t){ (uint32_t)dst->len, expr_start, expr_end - expr_start };
      }
      return buf_append(dst, p->size, p->src + expr_start, expr_end - expr_start) &&
             buf_puts(dst, p->size, ")");
    }
    restore_mark(p, m);
  }
  fs_lower_buf_t *saved_lb = p->lb;
  const uint32_t saved_flushed = p->flushed;
  const bool saved_lowering = p->lowering;
  p->lb = dst;
  p->flushed = p->tok.start;
  p->lowering = true;
  if (!buf_puts(dst, p->size, "(")) {
    p->lb = saved_lb; p->flushed = saved_flushed; p->lowering = saved_lowering;
    return false;
  }
  const uint32_t entry_tpl = (p->tok.kind == TOK_TPL_HEAD && p->tpl_depth > 0) ? (p->tpl_depth - 1U) : p->tpl_depth;
  const bool ok = fast_strip_body(p, false, true, p->depth, entry_tpl, jsx_depth);
  p->lb = saved_lb;
  p->flushed = saved_flushed;
  p->lowering = saved_lowering;
  if (!ok) return false;
  return buf_puts(dst, p->size, ")");
}

/* Elements inside elements that the fast path lowers; `jsx_max_depth` of lowering.c is the same bound. */
#define FS_JSX_MAX_DEPTH 128U

static bool parse_and_lower_jsx(fs_t *p, fs_lower_buf_t *target, uint32_t jsx_depth) {
  if (jsx_depth > FS_JSX_MAX_DEPTH || !p->jsx_key_scratch) return false;
  fs_lower_buf_t local_key_buf = {0};
  const bool use_local_key = (target == p->jsx_key_scratch);
  fs_lower_buf_t *key_buf = use_local_key ? &local_key_buf : p->jsx_key_scratch;
  if (use_local_key) {
    local_key_buf.record_runs = target->record_runs;
  }
  const size_t call_start = target->len;
  const uint32_t call_run_start = target->run_count;
  const size_t key_mark = key_buf->len;
  const uint32_t key_run_mark = key_buf->run_count;
  const uint8_t *src = p->src;
  const uint32_t size = p->size;

  /* Current token is `<`. Advance to tag name or `>`. */
  if (!next_tok(p)) goto fail;
  bool is_fragment = false;
  bool is_intrinsic = false;
  uint32_t tag_start = 0, tag_len = 0;
  bool self_closing = false;

  if (tok_is_punc(p, '>')) {
    is_fragment = true;
    p->jsx_helpers |= FS_JSX_FRAG;
  } else {
    if (p->tok.kind != TOK_ID) goto fail;
    tag_start = p->tok.start;
    uint32_t tag_end = p->tok.end;
    bool has_dot = false;
    bool has_dash = false;
    while (p->pos < size && src[p->pos] == '-') {
      has_dash = true;
      p->pos++;
      if (p->pos >= size || !is_id_cont(src[p->pos])) goto fail;
      while (p->pos < size && (is_id_cont(src[p->pos]) || src[p->pos] == '-')) p->pos++;
      tag_end = p->pos;
    }
    if (p->pos < size && src[p->pos] == ':') goto fail; /* Namespaced tag */
    while (p->pos < size && src[p->pos] == '.') {
      if (has_dash) goto fail;
      has_dot = true;
      p->pos++;
      if (p->pos >= size || !is_id_start(src[p->pos])) goto fail;
      while (p->pos < size && is_id_cont(src[p->pos])) p->pos++;
      tag_end = p->pos;
    }
    tag_len = tag_end - tag_start;
    is_intrinsic = !has_dot && !(tag_len == 4 && !memcmp(src + tag_start, "this", 4)) &&
      (has_dash || (src[tag_start] >= 'a' && src[tag_start] <= 'z'));

    /* Tag emission bypasses normal_tok. A member tag reads only its root binding. */
    if (!is_intrinsic && p->sc->ns_depth) {
      const uint32_t root_len = p->tok.end - tag_start;
      for (uint32_t ni = 0; ni < p->sc->ns_depth; ni++) {
        const fs_ns_t *ns = &p->sc->ns_stack[ni];
        for (uint32_t vi = 0; vi < ns->var_count; vi++) {
          if (ns->var_lens[vi] == root_len &&
              !memcmp(src + ns->var_starts[vi], src + tag_start, root_len)) goto fail;
        }
      }
    }

    /* Optional JSX generic type arguments `<Comp<T> ...>` */
    if (!next_tok(p)) goto fail;
    if (tok_is_punc(p, '<')) {
      if (!parse_type_args(p, 0)) goto fail;
    }
  }

  /* Emit 6-byte placeholder `" _jsx("` directly into `target` (patched to `"_jsxs("` if >=2 children). */
  if (!BUF_LIT(target, size, " _jsx(")) goto fail;
  if (is_fragment) {
    if (!BUF_LIT(target, size, "_Fragment")) goto fail;
  } else if (is_intrinsic) {
    if (!BUF_LIT(target, size, "\"") || !buf_append(target, size, src + tag_start, tag_len) ||
        !BUF_LIT(target, size, "\"")) goto fail;
  } else {
    if (!buf_append(target, size, src + tag_start, tag_len)) goto fail;
  }
  if (!BUF_LIT(target, size, ", {")) goto fail;

  /* Parse and emit attributes directly into `target` (only `key` goes to `key_buf`). */
  uint32_t prop_count = 0;
  bool has_spread = false;
  bool has_key = false;

  if (!is_fragment) {
    while (!tok_is_punc(p, '>') && !tok_is_punc(p, '/')) {
      if (tok_is_punc(p, '{')) {
        if (!next_tok(p) || p->tok.kind != TOK_DOTDOTDOT) goto fail;
        if (!next_tok(p)) goto fail;
        has_spread = true;
        if (prop_count > 0 && !BUF_LIT(target, size, ", ")) goto fail;
        if (!BUF_LIT(target, size, "...")) goto fail;
        if (!fast_strip_jsx_expr(p, target, jsx_depth + 1)) goto fail;
        prop_count++;
        if (!next_tok(p)) goto fail;
      } else if (p->tok.kind == TOK_ID) {
        const uint32_t attr_start = p->tok.start;
        uint32_t attr_end = p->tok.end;
        bool attr_dash = false;
        while (p->pos < size && src[p->pos] == '-') {
          attr_dash = true;
          p->pos++;
          if (p->pos >= size || !is_id_cont(src[p->pos])) goto fail;
          while (p->pos < size && (is_id_cont(src[p->pos]) || src[p->pos] == '-')) p->pos++;
          attr_end = p->pos;
        }
        if (p->pos < size && src[p->pos] == ':') goto fail; /* Namespaced attr */
        const uint32_t attr_len = attr_end - attr_start;
        const bool is_key = (attr_len == 3 && memcmp(src + attr_start, "key", 3) == 0);
        if (is_key && (has_spread || has_key)) goto fail; /* key after spread -> createElement */

        if (!next_tok(p)) goto fail;
        if (tok_is_punc(p, '=')) {
          fs_lower_buf_t *val_dst = is_key ? key_buf : target;
          if (!is_key) {
            if (prop_count > 0 && !BUF_LIT(target, size, ", ")) goto fail;
            if (attr_dash) {
              if (!BUF_LIT(target, size, "\"") || !buf_append(target, size, src + attr_start, attr_len) ||
                  !BUF_LIT(target, size, "\": ")) goto fail;
            } else {
              if (!buf_append(target, size, src + attr_start, attr_len) || !BUF_LIT(target, size, ": ")) goto fail;
            }
            prop_count++;
          } else {
            has_key = true;
          }
          /* Skip ASCII whitespace before attribute value to scan JSX string literals without JS backslash escapes */
          while (p->pos < size && (src[p->pos] == ' ' || src[p->pos] == '\t' || src[p->pos] == '\n' || src[p->pos] == '\r')) {
            p->pos++;
          }
          if (p->pos < size && (src[p->pos] == '"' || src[p->pos] == '\'')) {
            const uint8_t q = src[p->pos++];
            const uint32_t sstart = p->pos;
            while (p->pos < size && src[p->pos] != q) {
              const uint8_t ch = src[p->pos];
              if (ch == '\n' || ch == '\r') goto fail;
              p->pos++;
            }
            if (p->pos >= size) goto fail;
            const uint32_t slen = p->pos - sstart;
            p->pos++; /* consume closing quote */
            p->allow_regex = false;
            if (!BUF_LIT(val_dst, size, "\"") || !jsx_append_escaped(val_dst, size, src + sstart, slen) ||
                !BUF_LIT(val_dst, size, "\"")) goto fail;
            if (!next_tok(p)) goto fail;
          } else {
            if (!next_tok(p)) goto fail;
            if (tok_is_punc(p, '{')) {
              if (!next_tok(p)) goto fail;
              if (!fast_strip_jsx_expr(p, val_dst, jsx_depth + 1)) goto fail;
              if (!next_tok(p)) goto fail;
            } else if (tok_is_punc(p, '<')) {
              if (!parse_and_lower_jsx(p, val_dst, jsx_depth + 1)) goto fail;
              if (!next_tok(p)) goto fail;
            } else {
              goto fail;
            }
          }
        } else {
          /* Boolean attribute */
          if (is_key) {
            has_key = true;
            if (!BUF_LIT(key_buf, size, "true")) goto fail;
          } else {
            if (prop_count > 0 && !BUF_LIT(target, size, ", ")) goto fail;
            if (attr_dash) {
              if (!BUF_LIT(target, size, "\"") || !buf_append(target, size, src + attr_start, attr_len) ||
                  !BUF_LIT(target, size, "\": true")) goto fail;
            } else {
              if (!buf_append(target, size, src + attr_start, attr_len) || !BUF_LIT(target, size, ": true")) goto fail;
            }
            prop_count++;
          }
        }
      } else {
        goto fail;
      }
    }
    if (tok_is_punc(p, '/')) {
      if (p->pos >= size || src[p->pos] != '>') goto fail;
      p->pos++;
      self_closing = true;
    } else if (!tok_is_punc(p, '>')) {
      goto fail;
    }
  }

  /* Parse and emit children directly into `target` with zero extra copies. */
  uint32_t child_count = 0;
  size_t bracket_pos = 0;

  if (!self_closing) {
    for (;;) {
      if (p->pos >= size) goto fail;
      const uint8_t c = src[p->pos];
      if (c == '<') {
        if (p->pos + 1 < size && src[p->pos + 1] == '/') {
          /* Closing tag */
          p->pos += 2;
          while (p->pos < size && (src[p->pos] == ' ' || src[p->pos] == '\t' || src[p->pos] == '\n' || src[p->pos] == '\r')) p->pos++;
          if (!is_fragment) {
            if (p->pos + tag_len > size || memcmp(src + p->pos, src + tag_start, tag_len) != 0) goto fail;
            p->pos += tag_len;
            while (p->pos < size && (src[p->pos] == ' ' || src[p->pos] == '\t' || src[p->pos] == '\n' || src[p->pos] == '\r')) p->pos++;
          }
          if (p->pos >= size || src[p->pos] != '>') goto fail;
          p->pos++;
          break;
        }
        /* Nested JSX element or fragment */
        if (child_count == 0) {
          if (prop_count > 0 && !BUF_LIT(target, size, ", ")) goto fail;
          if (!BUF_LIT(target, size, "children:  ")) goto fail;
          bracket_pos = target->len - 1;
        } else {
          if (!BUF_LIT(target, size, ", ")) goto fail;
        }
        p->tok = (tok_t){ .kind = TOK_PUNC, .ch = '<', .kw = KW_NONE, .had_nl = false, .start = p->pos, .end = p->pos + 1 };
        p->pos++;
        if (!parse_and_lower_jsx(p, target, jsx_depth + 1)) goto fail;
        child_count++;
      } else if (c == '{') {
        p->pos++;
        if (!next_tok(p)) goto fail;
        if (tok_is_punc(p, '}')) continue; /* Empty comment container */
        if (child_count == 0) {
          if (prop_count > 0 && !BUF_LIT(target, size, ", ")) goto fail;
          if (!BUF_LIT(target, size, "children:  ")) goto fail;
          bracket_pos = target->len - 1;
        } else {
          if (!BUF_LIT(target, size, ", ")) goto fail;
        }
        if (!fast_strip_jsx_expr(p, target, jsx_depth + 1)) goto fail;
        child_count++;
      } else {
        const size_t before_text = target->len;
        if (child_count == 0) {
          if (prop_count > 0 && !BUF_LIT(target, size, ", ")) goto fail;
          if (!BUF_LIT(target, size, "children:  ")) goto fail;
          bracket_pos = target->len - 1;
        } else {
          if (!BUF_LIT(target, size, ", ")) goto fail;
        }
        const int tr = emit_jsx_text(p, target);
        if (tr < 0) goto fail;
        if (tr > 0) child_count++;
        else target->len = before_text;
      }
    }
  }

  /* Patch `_jsx(` -> `_jsxs(` and `' '` -> `'['` in O(1) when >=2 children. */
  if (child_count >= 2) {
    p->jsx_helpers |= FS_JSX_MANY;
    memcpy(target->data + call_start, "_jsxs(", 6);
    target->data[bracket_pos] = '[';
    if (!BUF_LIT(target, size, "]")) goto fail;
  } else {
    p->jsx_helpers |= FS_JSX_ONE;
  }
  if (!BUF_LIT(target, size, "}")) goto fail;
  if (has_key) {
    const size_t klen = key_buf->len - key_mark;
    if (!BUF_LIT(target, size, ", ")) goto fail;
    const size_t dst_base = target->len;
    if (!buf_append(target, size, key_buf->data + key_mark, klen)) goto fail;
    if (target->record_runs && key_buf->run_count > key_run_mark) {
      const uint32_t krun_end = key_buf->run_count;
      for (uint32_t ri = key_run_mark; ri < krun_end; ri++) {
        if (target->run_count >= target->run_cap) {
          uint32_t nc = target->run_cap ? target->run_cap * 2U : 32U;
          fs_run_t *nr = (fs_run_t *)realloc(target->runs, (size_t)nc * sizeof(fs_run_t));
          if (!nr) { target->failed = true; goto fail; }
          target->runs = nr;
          target->run_cap = nc;
        }
        fs_run_t r = key_buf->runs[ri];
        r.out = (uint32_t)dst_base + (r.out - (uint32_t)key_mark);
        target->runs[target->run_count++] = r;
      }
    }
  }
  if (!BUF_LIT(target, size, ")")) goto fail;

  if (use_local_key) {
    free(local_key_buf.data);
    free(local_key_buf.runs);
  } else {
    key_buf->len = key_mark;
    key_buf->run_count = key_run_mark;
  }
  return true;

fail:
  target->len = call_start;
  target->run_count = call_run_start;
  if (use_local_key) {
    free(local_key_buf.data);
    free(local_key_buf.runs);
  } else {
    key_buf->len = key_mark;
    key_buf->run_count = key_run_mark;
  }
  return false;
}

/* Main single-pass scan over module tokens */
static bool fast_strip_body(fs_t *p, bool esm, bool stop_on_close_brace, uint32_t entry_depth, uint32_t entry_tpl_depth, uint32_t jsx_depth) {
  const uint8_t *source = p->src;
  fs_scopes_t *const sc = p->sc;
  uint8_t *const scope_kind = sc->scope_kind;
  uint32_t *const scope_paren = sc->scope_paren;
  uint32_t *const scope_bracket = sc->scope_bracket;
  uint32_t *const scope_ternary = sc->scope_ternary;
  uint32_t *const scope_paren_hdr = sc->scope_paren_hdr;
  uint32_t *const scope_ns_exp_start = sc->scope_ns_exp_start;
  uint32_t *const scope_ns_exp_len = sc->scope_ns_exp_len;
  fs_ns_t *const ns_stack = sc->ns_stack;
  uint32_t *const top_lowered_starts = sc->top_lowered_starts;
  uint32_t *const top_lowered_lens = sc->top_lowered_lens;
  static _Thread_local fs_imp_spec_t imp_specs[2048];

  int32_t ns_var_decl_depth = -1;
  uint32_t paren_stmt_hdr_mask = 0;
  uint32_t paren_for_hdr_mask = 0;
  uint32_t paren_var_decl_mask = 0;
  bool for_hdr_pending = false;
  bool stmt_start = !stop_on_close_brace;
  uint64_t var_decl_mask = 0;
  bool in_case = false;
  uint32_t ternary_depth = 0;
  uint32_t paren_depth = 0;
  uint32_t bracket_depth = 0;
  uint8_t prev_kind = TOK_EOF;
  uint8_t prev_ch = 0;
  uint8_t prev_kw = KW_NONE;
  bool prev_can_precede_arrow = true;
  bool has_pending_export = false;
  uint32_t pending_export_start = 0;
  bool pending_ns_export = false;
  uint32_t pending_ns_export_start = 0;
  uint32_t element_from = p->tok.start; /* behind the last `(`, `[` or `,` in an expression */
  uint32_t rescanned = 0; /* bytes read again to find the operand of an `as` */
  if (p->depth < 64) sc->scope_stmt_from[p->depth] = p->tok.start;

  while (p->tok.kind != TOK_EOF) {
    /* Stop at closing `}` of a JSX expression container */
    if (stop_on_close_brace && tok_is_punc(p, '}') && p->depth == entry_depth &&
        paren_depth == 0 && bracket_depth == 0 && ternary_depth == 0 && p->tpl_depth == entry_tpl_depth) {
      return lb_flush_to(p, p->tok.start);
    }
    /* Reject multi-declarator `export const/let/var a = 1, b = 2` inside a lowered namespace */
    if (ns_var_decl_depth >= 0) {
      if ((int32_t)p->depth < ns_var_decl_depth) {
        ns_var_decl_depth = -1;
      } else if ((int32_t)p->depth == ns_var_decl_depth && paren_depth == 0 && bracket_depth == 0) {
        if (tok_is_punc(p, ',')) return false;
        if (tok_is_punc(p, ';') || tok_is_punc(p, '}')) {
          ns_var_decl_depth = -1;
        } else if (p->tok.had_nl && p->tok.kw != KW_NONE &&
                   (p->tok.kw == KW_EXPORT || p->tok.kw == KW_CONST || p->tok.kw == KW_LET ||
                    p->tok.kw == KW_VAR || p->tok.kw == KW_FUNCTION || p->tok.kw == KW_CLASS ||
                    p->tok.kw == KW_ENUM || p->tok.kw == KW_NAMESPACE || p->tok.kw == KW_TYPE ||
                    p->tok.kw == KW_INTERFACE || p->tok.kw == KW_DECLARE || p->tok.kw == KW_RETURN ||
                    p->tok.kw == KW_IF || p->tok.kw == KW_FOR || p->tok.kw == KW_WHILE ||
                    p->tok.kw == KW_SWITCH || p->tok.kw == KW_TRY || p->tok.kw == KW_THROW ||
                    p->tok.kw == KW_ASYNC || p->tok.kw == KW_ABSTRACT || p->tok.kw == KW_DO ||
                    p->tok.kw == KW_BREAK || p->tok.kw == KW_CONTINUE)) {
          ns_var_decl_depth = -1;
        }
      }
    }

    /* Template interpolation closing `}` */
    if (p->tpl_depth > 0 && tok_is_punc(p, '}') && p->depth == p->tpl_brace_depth[p->tpl_depth - 1]) {
      p->tpl_depth--;
      if (!scan_template_from(p, p->tok.start, false)) return false;
      prev_kind = p->tok.kind;
      prev_ch = p->tok.ch;
      if (!next_tok(p)) return false;
      stmt_start = (prev_kind == TOK_TPL_FULL && p->tok.had_nl &&
                    paren_depth == 0 && bracket_depth == 0 && ternary_depth == 0 &&
                    ((p->depth > 0 && p->depth <= 64 && scope_kind[p->depth - 1] == SCOPE_CLASS) ||
                     kw_asi_stmt_start[p->tok.kw]));
      continue;
    }

    /* Class body member handling */
    if (stmt_start && p->depth < 64) {
      var_decl_mask &= ~(1ULL << p->depth);
      /* What follows the `}` of an object literal continues its expression: only a word surely starts a statement */
      if (!(prev_kind == TOK_PUNC && prev_ch == '}') || p->tok.kind == TOK_ID) sc->scope_stmt_from[p->depth] = p->tok.start;
    }
    if (stmt_start && p->depth > 0 && scope_kind[p->depth - 1] == SCOPE_CLASS &&
        paren_depth == 0 && bracket_depth == 0 && ternary_depth == 0) {
      if (tok_is_punc(p, ';')) {
        prev_kind = TOK_PUNC;
        prev_ch = ';';
        if (!next_tok(p)) return false;
        continue;
      }
      if (tok_is_punc(p, '}')) {
        p->depth--;
        paren_depth = scope_paren[p->depth];
        bracket_depth = scope_bracket[p->depth];
        ternary_depth = scope_ternary[p->depth];
        paren_stmt_hdr_mask = scope_paren_hdr[p->depth];
        if (scope_ns_exp_len[p->depth] > 0 && sc->ns_depth > 0) {
          const fs_ns_t *cur_ns = &ns_stack[sc->ns_depth - 1];
          if (!lb_flush_to(p, p->tok.end)) return false;
          if (!lb_puts(p, "\n") || !lb_append(p, source + cur_ns->name_start, cur_ns->name_len) ||
              !lb_puts(p, ".") || !lb_append(p, source + scope_ns_exp_start[p->depth], scope_ns_exp_len[p->depth]) ||
              !lb_puts(p, " = ") || !lb_append(p, source + scope_ns_exp_start[p->depth], scope_ns_exp_len[p->depth]) ||
              !lb_puts(p, ";")) return false;
        }
        prev_kind = TOK_PUNC;
        prev_ch = '}';
        if (!next_tok(p)) return false;
        stmt_start = (paren_depth == 0 && bracket_depth == 0 && ternary_depth == 0);
        continue;
      }
      const uint32_t member_start = p->tok.start;
      /* The member before this one ended at a line break, not at a `;`. */
      const bool after_open_member = p->prev_end > 0 && source[p->prev_end - 1U] != ';' && source[p->prev_end - 1U] != '{';
      bool is_declare = false, is_abstract = false, has_js_mod = false;
      uint32_t ts_mod_spans[8][2];
      unsigned ts_mod_count = 0;
      for (;;) {
        const uint8_t kw = p->tok.kw;
        const bool ts_mod = (kw == KW_PUBLIC || kw == KW_PRIVATE || kw == KW_PROTECTED ||
                             kw == KW_READONLY || kw == KW_OVERRIDE);
        const bool decl_mod = (kw == KW_DECLARE);
        const bool abs_mod = (kw == KW_ABSTRACT);
        const bool js_mod = (kw == KW_STATIC || kw == KW_ASYNC || kw == KW_GET || kw == KW_SET);
        if (kw == KW_ACCESSOR) return false;
        if (!ts_mod && !decl_mod && !abs_mod && !js_mod) break;
        fs_mark_t m = save_mark(p);
        const uint32_t ms = p->tok.start, me = p->tok.end;
        if (!next_tok(p)) return false;
        if (p->tok.had_nl || tok_is_punc(p, '(') || tok_is_punc(p, ':') || tok_is_punc(p, '=') ||
            tok_is_punc(p, ';') || tok_is_punc(p, '?') || tok_is_punc(p, '!') ||
            tok_is_punc(p, '}') || tok_is_punc(p, '<') || tok_is_punc(p, '{')) {
          if (js_mod && tok_is_punc(p, '{')) return false;
          restore_mark(p, m);
          break;
        }
        if (ts_mod) {
          if (ts_mod_count >= 8) return false;
          ts_mod_spans[ts_mod_count][0] = ms;
          ts_mod_spans[ts_mod_count][1] = me;
          ts_mod_count++;
        } else if (decl_mod) {
          is_declare = true;
        } else if (abs_mod) {
          is_abstract = true;
        } else if (js_mod) {
          has_js_mod = true;
        }
      }
      /* Without its modifiers, `public [K] = 1` or `public *g() {}` would continue the initializer above it. */
      const bool mods_need_semi = after_open_member && ts_mod_count > 0 && !has_js_mod &&
        (tok_is_punc(p, '[') || tok_is_punc(p, '*') || tok_is_kw(p, KW_IN) || tok_is_kw(p, KW_INSTANCEOF));
      bool is_ctor = false;
      /* Index signature `[k: K]: V;` or computed member `[expr]` */
      if (tok_is_punc(p, '[')) {
        fs_mark_t m = save_mark(p);
        if (!next_tok(p)) return false;
        if (p->tok.kind == TOK_ID && next_tok(p) && tok_is_punc(p, ':')) {
          if (!next_tok(p) || !parse_type(p, 0) || !tok_is_punc(p, ']')) return false;
          if (!next_tok(p)) return false;
          if (tok_is_punc(p, ':')) {
            if (!next_tok(p) || !parse_type(p, 0)) return false;
          }
          uint32_t end = p->prev_end;
          if (tok_is_punc(p, ';')) { end = p->tok.end; if (!next_tok(p)) return false; }
          else if (!tok_is_punc(p, '}') && !p->tok.had_nl) return false;
          blank_span(p, member_start, end, true);
          prev_kind = TOK_PUNC;
          prev_ch = ';';
          continue;
        }
        restore_mark(p, m);
        /* Computed class member name `[expr]` (e.g. `[Symbol.iterator](): ...`, `abstract [Equal.symbol](...): ...`).
         * Conservatively decline if `[expr]` contains TS syntax (`as`, `satisfies`, `!`, `<`, `:`, `{`, `=>`). */
        uint32_t bd = 1;
        if (!next_tok(p)) return false;
        while (bd > 0 && p->tok.kind != TOK_EOF) {
          if (tok_is_punc(p, '[')) bd++;
          else if (tok_is_punc(p, ']')) bd--;
          else if (tok_is_kw(p, KW_AS) || tok_is_kw(p, KW_SATISFIES) ||
                   tok_is_punc(p, '!') || tok_is_punc(p, '<') ||
                   tok_is_punc(p, ':') || tok_is_punc(p, '{') ||
                   p->tok.kind == TOK_ARROW) {
            return false;
          }
          if (!next_tok(p)) return false;
        }
        if (bd != 0) return false;
        goto after_class_member_name;
      }
      if (tok_is_punc(p, '*') && !next_tok(p)) return false;
      if (tok_is_punc(p, '#')) {
        if (!next_tok(p) || p->tok.kind != TOK_ID) return false;
        if (!next_tok(p)) return false;
      } else if (p->tok.kind == TOK_ID || p->tok.kind == TOK_STR || p->tok.kind == TOK_NUM) {
        is_ctor = !has_js_mod && tok_is_kw(p, KW_CONSTRUCTOR);
        if (!next_tok(p)) return false;
      } else {
        return false;
      }
    after_class_member_name:;
      uint32_t opt_start = 0, opt_end = 0;
      if (tok_is_punc(p, '?') || tok_is_punc(p, '!')) {
        opt_start = p->tok.start;
        opt_end = p->tok.end;
        if (!next_tok(p)) return false;
      }
      if (tok_is_punc(p, '<') || tok_is_punc(p, '(')) {
        uint32_t tp_start = 0, tp_end = 0;
        if (tok_is_punc(p, '<')) {
          tp_start = p->tok.start;
          if (!parse_type_params(p, 0)) return false;
          tp_end = p->prev_end;
        }
        if (!tok_is_punc(p, '(')) return false;
        fs_param_prop_t param_props[32];
        uint32_t param_prop_count = 0;
        if (is_declare || is_abstract) {
          if (!parse_type_param_list_in_parens(p, 0)) return false;
        } else {
          const bool can_lower_pp = is_ctor && p->lb != NULL && p->depth > 0 &&
            p->flushed <= sc->scope_class_body_start[p->depth - 1];
          if (!parse_runtime_params(p, is_ctor, can_lower_pp ? param_props : NULL,
                                    can_lower_pp ? &param_prop_count : NULL)) return false;
        }
        uint32_t rt_start = 0, rt_end = 0;
        if (tok_is_punc(p, ':')) {
          rt_start = p->tok.start;
          p->type_obj_depth++;
          const bool rt_ok = next_tok(p) && parse_return_type(p, 0);
          p->type_obj_depth--;
          if (!rt_ok) return false;
          rt_end = p->prev_end;
        }
        if (!tok_is_punc(p, '{')) {
          uint32_t end = p->prev_end;
          if (tok_is_punc(p, ';')) { end = p->tok.end; if (!next_tok(p)) return false; }
          else if (!tok_is_punc(p, '}') && !p->tok.had_nl) return false;
          blank_span(p, member_start, end, true);
          prev_kind = TOK_PUNC;
          prev_ch = ';';
          continue;
        }
        if (is_declare || is_abstract) return false;
        for (unsigned mi = 0; mi < ts_mod_count; mi++) {
          blank_span(p, ts_mod_spans[mi][0], ts_mod_spans[mi][1], mi == 0 && mods_need_semi);
        }
        if (opt_start < opt_end) blank_span(p, opt_start, opt_end, false);
        if (tp_start < tp_end) blank_span(p, tp_start, tp_end, false);
        if (rt_start < rt_end) blank_span(p, rt_start, rt_end, false);
        const uint32_t ctor_open_end = p->tok.end;
        if (p->depth >= 64) return false;
        scope_paren[p->depth] = paren_depth; scope_bracket[p->depth] = bracket_depth; scope_ternary[p->depth] = ternary_depth; scope_paren_hdr[p->depth] = paren_stmt_hdr_mask;
        paren_depth = 0; bracket_depth = 0; ternary_depth = 0; paren_stmt_hdr_mask = 0;
        scope_ns_exp_len[p->depth] = 0;
        scope_kind[p->depth++] = SCOPE_BLOCK;
        prev_kind = TOK_PUNC;
        prev_ch = '{';
        if (!next_tok(p)) return false;
        if (param_prop_count > 0) {
          /* Conservatively decline if constructor body starts with a string literal (possible directive prologue). */
          if (p->tok.kind == TOK_STR) return false;
          uint32_t insert_pos = ctor_open_end;
          bool need_semi_before_props = false;
          if (sc->scope_class_extends[p->depth - 2]) {
            /* Derived class: only lower when body begins with a clean `super(...)` statement. */
            if (!tok_is_kw(p, KW_SUPER)) return false;
            if (!next_tok(p) || !tok_is_punc(p, '(')) return false;
            uint32_t sd = 1;
            if (!next_tok(p)) return false;
            while (sd > 0 && p->tok.kind != TOK_EOF) {
              if (tok_is_punc(p, '(')) {
                sd++;
              } else if (tok_is_punc(p, ')')) {
                sd--;
                if (sd == 0) break;
              } else if (tok_is_punc(p, ':') || tok_is_punc(p, '<') || tok_is_punc(p, '!') ||
                         tok_is_punc(p, '{') || p->tok.kind == TOK_ARROW ||
                         p->tok.kw == KW_AS || p->tok.kw == KW_SATISFIES ||
                         p->tok.kw == KW_FUNCTION || p->tok.kw == KW_CLASS) {
                return false;
              }
              if (!next_tok(p)) return false;
            }
            if (sd != 0) return false;
            insert_pos = p->tok.end;
            if (!next_tok(p)) return false;
            if (tok_is_punc(p, ';')) {
              insert_pos = p->tok.end;
              if (!next_tok(p)) return false;
            } else if (tok_is_punc(p, '}')) {
              need_semi_before_props = true;
            } else if (p->tok.had_nl &&
                       (tok_is_punc(p, '{') ||
                        (p->tok.kind == TOK_ID && p->tok.kw != KW_AS && p->tok.kw != KW_SATISFIES &&
                         p->tok.kw != KW_IN && p->tok.kw != KW_INSTANCEOF))) {
              need_semi_before_props = true;
            } else {
              return false;
            }
            prev_kind = TOK_PUNC;
            prev_ch = ';';
          }
          const uint32_t cls_body_start = sc->scope_class_body_start[p->depth - 2];
          if (!lb_flush_to(p, cls_body_start)) return false;
          for (uint32_t pi = 0; pi < param_prop_count; pi++) {
            if (!lb_append(p, "\n", 1) ||
                !lb_append(p, (const char *)(source + param_props[pi].name_start), param_props[pi].name_len) ||
                !lb_append(p, ";", 1)) return false;
          }
          if (!lb_flush_to(p, insert_pos)) return false;
          if (need_semi_before_props && !lb_append(p, ";", 1)) return false;
          for (uint32_t pi = 0; pi < param_prop_count; pi++) {
            if (!lb_append(p, "\nthis.", 6) ||
                !lb_append(p, (const char *)(source + param_props[pi].name_start), param_props[pi].name_len) ||
                !lb_append(p, " = ", 3) ||
                !lb_append(p, (const char *)(source + param_props[pi].name_start), param_props[pi].name_len) ||
                !lb_append(p, ";", 1)) return false;
          }
        }
        stmt_start = true;
        continue;
      }
      uint32_t ann_start = 0, ann_end = 0;
      if (tok_is_punc(p, ':')) {
        ann_start = p->tok.start;
        if (!next_tok(p) || !parse_type(p, 0)) return false;
        ann_end = p->prev_end;
      }
      if (is_declare || is_abstract) {
        if (tok_is_punc(p, '=')) return false;
        uint32_t end = p->prev_end;
        if (tok_is_punc(p, ';')) { end = p->tok.end; if (!next_tok(p)) return false; }
        else if (!tok_is_punc(p, '}') && !p->tok.had_nl) return false;
        blank_span(p, member_start, end, true);
        prev_kind = TOK_PUNC;
        prev_ch = ';';
        continue;
      }
      for (unsigned mi = 0; mi < ts_mod_count; mi++) {
        blank_span(p, ts_mod_spans[mi][0], ts_mod_spans[mi][1], mi == 0 && mods_need_semi);
      }
      const bool field_need_semi = (!tok_is_punc(p, '=') && !tok_is_punc(p, ';'));
      if (opt_start < opt_end) {
        blank_span(p, opt_start, opt_end, field_need_semi);
        if (ann_start < ann_end) blank_span(p, ann_start, ann_end, false);
      } else if (ann_start < ann_end) {
        blank_span(p, ann_start, ann_end, field_need_semi);
      }
      if (tok_is_punc(p, '=')) {
        prev_kind = TOK_PUNC;
        prev_ch = '=';
        prev_can_precede_arrow = true;
        if (!next_tok(p)) return false;
        stmt_start = false;
        continue;
      }
      if (tok_is_punc(p, ';')) {
        prev_kind = TOK_PUNC;
        prev_ch = ';';
        if (!next_tok(p)) return false;
        stmt_start = true;
        continue;
      }
      if (tok_is_punc(p, '}') || p->tok.had_nl) {
        stmt_start = true;
        continue;
      }
      return false;
    }

    /* Statement-start constructs (top-level or block-level) */
    if (stmt_start && paren_depth == 0 && bracket_depth == 0 && ternary_depth == 0) {
      const uint8_t kw = p->tok.kw;
      const bool in_ns = (p->depth > 0 && scope_kind[p->depth - 1] == SCOPE_NAMESPACE);
      const bool need_sep = p->has_runtime_stmt && prev_kind != TOK_EOF &&
        !(prev_kind == TOK_PUNC && (prev_ch == ';' || prev_ch == '}' || prev_ch == '{'));
      if (in_ns && kw != KW_EXPORT && kw != KW_TYPE && kw != KW_INTERFACE && kw != KW_DECLARE &&
          !tok_is_punc(p, '}')) ns_stack[sc->ns_depth - 1].has_value = true;
      if (kw == KW_USING) return false;
      if (kw == KW_ENUM) {
        if (!p->lb) return false;
        const uint32_t decl_s = p->tok.start;
        /* Reject duplicate top-level enum/namespace name (merged declarations fall back) */
        fs_mark_t m = save_mark(p);
        if (!next_tok(p) || is_ts_reserved_type_name(p)) return false;
        const uint32_t ns_s = p->tok.start, ns_l = p->tok.end - p->tok.start;
        restore_mark(p, m);
        if (p->depth == 0) {
          for (uint32_t ti = 0; ti < sc->top_lowered_count; ti++) {
            if (top_lowered_lens[ti] == ns_l && memcmp(source + top_lowered_starts[ti], source + ns_s, ns_l) == 0) return false;
          }
          if (sc->top_lowered_count >= 64) return false;
          top_lowered_starts[sc->top_lowered_count] = ns_s;
          top_lowered_lens[sc->top_lowered_count++] = ns_l;
        }
        if (!parse_and_lower_enum(p, decl_s, false, NULL, 0)) return false;
        has_pending_export = false;
        pending_ns_export = false;
        stmt_start = true;
        prev_kind = TOK_PUNC;
        prev_ch = ';';
        continue;
      }
      if (kw == KW_NAMESPACE) {
        fs_mark_t m = save_mark(p);
        const uint32_t decl_s = p->tok.start;
        if (!next_tok(p)) return false;
        if (p->tok.had_nl || is_ts_reserved_type_name(p)) {
          /* Contextual identifier named `namespace` (e.g. `namespace = 'svg'`) */
          restore_mark(p, m);
          goto normal_tok;
        }
        const uint32_t name_s = p->tok.start, name_l = p->tok.end - p->tok.start;
        if (!next_tok(p)) return false;
        if (!tok_is_punc(p, '{')) {
          restore_mark(p, m);
          return false; /* Dotted `namespace A.B` -> fallback */
        }
        if (!p->lb || (!in_ns && p->depth != 0) || sc->ns_depth >= 8 || p->depth >= 64) return false;
        bool merged_with_decl = false;
        if (p->depth == 0) {
          for (uint32_t ti = 0; ti < sc->top_lowered_count; ti++) {
            if (top_lowered_lens[ti] == name_l && memcmp(source + top_lowered_starts[ti], source + name_s, name_l) == 0) return false;
          }
          for (uint32_t ti = 0; ti < sc->top_mergeable_count; ti++) {
            if (sc->top_mergeable_lens[ti] == name_l && memcmp(source + sc->top_mergeable_starts[ti], source + name_s, name_l) == 0) {
              if (sc->top_mergeable_exported[ti] != 0) return false;
              merged_with_decl = true;
              break;
            }
          }
          if (sc->top_lowered_count >= 64) return false;
          top_lowered_starts[sc->top_lowered_count] = name_s;
          top_lowered_lens[sc->top_lowered_count++] = name_l;
        } else if (!record_nested_enum_binding(sc, name_s, name_l)) {
          return false;
        }
        if (!lb_flush_to(p, decl_s)) return false;
        if (!merged_with_decl) {
          if (!lb_puts(p, "var ") || !lb_append(p, source + name_s, name_l) || !lb_puts(p, ";\n")) return false;
        }
        if (!lb_puts(p, "(function (") || !lb_append(p, source + name_s, name_l) || !lb_puts(p, ") {\n")) {
          return false;
        }
        p->flushed = p->tok.end;
        p->has_runtime_stmt = true;
        scope_paren[p->depth] = paren_depth; scope_bracket[p->depth] = bracket_depth; scope_ternary[p->depth] = ternary_depth; scope_paren_hdr[p->depth] = paren_stmt_hdr_mask;
        paren_depth = 0; bracket_depth = 0; ternary_depth = 0; paren_stmt_hdr_mask = 0;
        scope_ns_exp_start[p->depth] = 0;
        scope_ns_exp_len[p->depth] = 0;
        scope_kind[p->depth++] = SCOPE_NAMESPACE;
        ns_stack[sc->ns_depth++] = (fs_ns_t){ .name_start = name_s, .name_len = name_l, .is_export = false };
        if (!next_tok(p)) return false;
        stmt_start = true;
        prev_kind = TOK_PUNC;
        prev_ch = '{';
        continue;
      }
      /* `export ...` directly inside a lowered namespace */
      if (in_ns && kw == KW_EXPORT) {
        const uint32_t exp_start = p->tok.start;
        const fs_ns_t *cur_ns = &ns_stack[sc->ns_depth - 1];
        if (!next_tok(p)) return false;
        if (tok_is_kw(p, KW_TYPE)) {
          if (!parse_type_alias(p, exp_start, need_sep)) return false;
          stmt_start = true;
          continue;
        }
        if (tok_is_kw(p, KW_INTERFACE)) {
          if (!parse_interface_decl(p, exp_start, need_sep)) return false;
          stmt_start = true;
          continue;
        }
        if (tok_is_kw(p, KW_DECLARE)) {
          if (!parse_declare_stmt(p, exp_start, need_sep)) return false;
          stmt_start = true;
          continue;
        }
        ns_stack[sc->ns_depth - 1].has_value = true;
        if (tok_is_kw(p, KW_ENUM)) {
          if (!parse_and_lower_enum(p, exp_start, true, source + cur_ns->name_start, cur_ns->name_len)) return false;
          stmt_start = true;
          prev_kind = TOK_PUNC;
          prev_ch = ';';
          continue;
        }
        if (tok_is_kw(p, KW_CONST)) {
          fs_mark_t m = save_mark(p);
          if (!next_tok(p)) return false;
          if (tok_is_kw(p, KW_ENUM)) {
            if (!parse_and_lower_enum(p, exp_start, true, source + cur_ns->name_start, cur_ns->name_len)) return false;
            stmt_start = true;
            prev_kind = TOK_PUNC;
            prev_ch = ';';
            continue;
          }
          restore_mark(p, m);
        }
        if (tok_is_kw(p, KW_NAMESPACE)) {
          if (sc->ns_depth >= 8 || p->depth >= 64) return false;
          if (!next_tok(p) || p->tok.had_nl || is_ts_reserved_type_name(p)) return false;
          const uint32_t name_s = p->tok.start, name_l = p->tok.end - p->tok.start;
          if (!next_tok(p) || !tok_is_punc(p, '{')) return false;
          if (!record_nested_enum_binding(sc, name_s, name_l)) return false;
          if (!lb_flush_to(p, exp_start)) return false;
          if (!lb_puts(p, "var ") || !lb_append(p, source + name_s, name_l) ||
              !lb_puts(p, ";\n(function (") || !lb_append(p, source + name_s, name_l) || !lb_puts(p, ") {\n")) {
            return false;
          }
          p->flushed = p->tok.end;
          scope_paren[p->depth] = paren_depth; scope_bracket[p->depth] = bracket_depth; scope_ternary[p->depth] = ternary_depth; scope_paren_hdr[p->depth] = paren_stmt_hdr_mask;
          paren_depth = 0; bracket_depth = 0; ternary_depth = 0; paren_stmt_hdr_mask = 0;
          scope_ns_exp_start[p->depth] = 0;
          scope_ns_exp_len[p->depth] = 0;
          scope_kind[p->depth++] = SCOPE_NAMESPACE;
          ns_stack[sc->ns_depth++] = (fs_ns_t){
            .name_start = name_s, .name_len = name_l,
            .outer_start = cur_ns->name_start, .outer_len = cur_ns->name_len,
            .is_export = true,
          };
          if (!next_tok(p)) return false;
          stmt_start = true;
          prev_kind = TOK_PUNC;
          prev_ch = '{';
          continue;
        }
        if (tok_is_kw(p, KW_FUNCTION) || tok_is_kw(p, KW_ASYNC) || tok_is_kw(p, KW_CLASS)) {
          pending_ns_export = true;
          pending_ns_export_start = exp_start;
          continue;
        }
        if (tok_is_kw(p, KW_CONST) || tok_is_kw(p, KW_LET) || tok_is_kw(p, KW_VAR)) {
          const bool is_ns_const = tok_is_kw(p, KW_CONST);
          if (!next_tok(p) || p->tok.kind != TOK_ID) return false;
          const uint32_t var_s = p->tok.start, var_l = p->tok.end - p->tok.start;
          fs_ns_t *mut_ns = &ns_stack[sc->ns_depth - 1];
          /* Earlier output cannot be rebound here. Decline possible forward reads,
             including reads in nested functions and previously lowered edits. */
          for (uint32_t k = mut_ns->name_start + mut_ns->name_len; k < exp_start;) {
            if (!is_id_cont(source[k])) { k++; continue; }
            const uint32_t start = k++;
            while (k < exp_start && is_id_cont(source[k])) k++;
            if (k - start == var_l && !memcmp(source + start, source + var_s, var_l)) return false;
          }
          /* Even const reads must observe writes through the namespace object. */
          if (mut_ns->var_count >= 64) return false;
          mut_ns->var_starts[mut_ns->var_count] = var_s;
          mut_ns->var_lens[mut_ns->var_count++] = var_l;
          if (!next_tok(p)) return false;
          if (tok_is_punc(p, ':')) {
            const uint32_t ann_start = p->tok.start;
            if (!next_tok(p) || !parse_type(p, 0)) return false;
            blank_span(p, ann_start, p->prev_end, false);
          }
          if (!tok_is_punc(p, '=')) return false;
          if (!lb_flush_to(p, exp_start)) return false;
          if (is_ns_const) {
            if (!lb_puts(p, "const ") || !lb_append(p, source + var_s, var_l) || !lb_puts(p, " = ")) return false;
          }
          if (!lb_append(p, source + cur_ns->name_start, cur_ns->name_len) ||
              !lb_puts(p, ".") || !lb_append(p, source + var_s, var_l) || !lb_puts(p, " ")) {
            return false;
          }
          p->flushed = p->tok.start;
          ns_var_decl_depth = (int32_t)p->depth;
          stmt_start = false;
          prev_kind = TOK_ID;
          prev_ch = 'v';
          continue;
        }
        return false;
      }
      if (kw == KW_MODULE) {
        fs_mark_t m = save_mark(p);
        if (!next_tok(p)) return false;
        if (!p->tok.had_nl && (p->tok.kind == TOK_ID || p->tok.kind == TOK_STR)) return false;
        restore_mark(p, m);
      }
      if (kw == KW_TYPE) {
        fs_mark_t m = save_mark(p);
        if (parse_type_alias(p, m.tok.start, need_sep)) {
          has_pending_export = false;
          stmt_start = true;
          prev_kind = TOK_PUNC;
          prev_ch = ';';
          continue;
        }
        restore_mark(p, m);
        if (in_ns) ns_stack[sc->ns_depth - 1].has_value = true;
      }
      if (kw == KW_INTERFACE) {
        fs_mark_t m = save_mark(p);
        if (parse_interface_decl(p, m.tok.start, need_sep)) {
          has_pending_export = false;
          stmt_start = true;
          prev_kind = TOK_PUNC;
          prev_ch = ';';
          continue;
        }
        restore_mark(p, m);
      }
      if (kw == KW_DECLARE) {
        fs_mark_t m = save_mark(p);
        if (parse_declare_stmt(p, m.tok.start, need_sep)) {
          has_pending_export = false;
          stmt_start = true;
          prev_kind = TOK_PUNC;
          prev_ch = ';';
          continue;
        }
        return false;
      }
      if (kw == KW_ABSTRACT) {
        fs_mark_t m = save_mark(p);
        const uint32_t abs_start = p->tok.start, abs_end = p->tok.end;
        if (!next_tok(p)) return false;
        if (!p->tok.had_nl && tok_is_kw(p, KW_CLASS)) {
          blank_span(p, abs_start, abs_end, false);
          /* Fall through directly to `class` below */
        } else {
          restore_mark(p, m);
          return false;
        }
      }
      if (p->depth == 0 && p->tok.kw == KW_EXPORT) {
        const uint32_t exp_start = p->tok.start;
        if (!next_tok(p)) return false;
        if (tok_is_punc(p, '=')) return false;
        if (tok_is_kw(p, KW_ENUM)) {
          if (!p->lb) return false;
          fs_mark_t m = save_mark(p);
          if (!next_tok(p) || is_ts_reserved_type_name(p)) return false;
          const uint32_t ns_s = p->tok.start, ns_l = p->tok.end - p->tok.start;
          restore_mark(p, m);
          for (uint32_t ti = 0; ti < sc->top_lowered_count; ti++) {
            if (top_lowered_lens[ti] == ns_l && memcmp(source + top_lowered_starts[ti], source + ns_s, ns_l) == 0) return false;
          }
          if (sc->top_lowered_count >= 64) return false;
          top_lowered_starts[sc->top_lowered_count] = ns_s;
          top_lowered_lens[sc->top_lowered_count++] = ns_l;
          if (!parse_and_lower_enum(p, exp_start, true, NULL, 0)) return false;
          has_pending_export = false;
          stmt_start = true;
          prev_kind = TOK_PUNC;
          prev_ch = ';';
          continue;
        }
        if (tok_is_kw(p, KW_CONST)) {
          fs_mark_t m = save_mark(p);
          if (!next_tok(p)) return false;
          if (tok_is_kw(p, KW_ENUM)) {
            if (!p->lb) return false;
            fs_mark_t m2 = save_mark(p);
            if (!next_tok(p) || is_ts_reserved_type_name(p)) return false;
            const uint32_t ns_s = p->tok.start, ns_l = p->tok.end - p->tok.start;
            restore_mark(p, m2);
            for (uint32_t ti = 0; ti < sc->top_lowered_count; ti++) {
              if (top_lowered_lens[ti] == ns_l && memcmp(source + top_lowered_starts[ti], source + ns_s, ns_l) == 0) return false;
            }
            if (sc->top_lowered_count >= 64) return false;
            top_lowered_starts[sc->top_lowered_count] = ns_s;
            top_lowered_lens[sc->top_lowered_count++] = ns_l;
            if (!parse_and_lower_enum(p, exp_start, true, NULL, 0)) return false;
            has_pending_export = false;
            stmt_start = true;
            prev_kind = TOK_PUNC;
            prev_ch = ';';
            continue;
          }
          restore_mark(p, m);
        }
        if (tok_is_kw(p, KW_NAMESPACE)) {
          if (!p->lb || sc->ns_depth >= 8 || p->depth >= 64) return false;
          if (!next_tok(p) || p->tok.had_nl || is_ts_reserved_type_name(p)) return false;
          const uint32_t name_s = p->tok.start, name_l = p->tok.end - p->tok.start;
          if (!next_tok(p) || !tok_is_punc(p, '{')) return false;
          bool merged_with_decl = false;
          for (uint32_t ti = 0; ti < sc->top_lowered_count; ti++) {
            if (top_lowered_lens[ti] == name_l && memcmp(source + top_lowered_starts[ti], source + name_s, name_l) == 0) return false;
          }
          for (uint32_t ti = 0; ti < sc->top_mergeable_count; ti++) {
            if (sc->top_mergeable_lens[ti] == name_l && memcmp(source + sc->top_mergeable_starts[ti], source + name_s, name_l) == 0) {
              if (sc->top_mergeable_exported[ti] != 1) return false;
              merged_with_decl = true;
              break;
            }
          }
          if (sc->top_lowered_count >= 64) return false;
          top_lowered_starts[sc->top_lowered_count] = name_s;
          top_lowered_lens[sc->top_lowered_count++] = name_l;
          if (!lb_flush_to(p, exp_start)) return false;
          const size_t output_start = p->lb->len;
          const uint32_t run_start = p->lb->run_count;
          const bool prior_module = p->has_runtime_mod, prior_statement = p->has_runtime_stmt;
          if (!merged_with_decl) {
            if (!lb_puts(p, "export var ") || !lb_append(p, source + name_s, name_l) || !lb_puts(p, ";\n")) return false;
          }
          if (!lb_puts(p, "(function (") || !lb_append(p, source + name_s, name_l) || !lb_puts(p, ") {\n")) {
            return false;
          }
          p->flushed = p->tok.end;
          p->has_runtime_mod = true;
          p->has_runtime_stmt = true;
          scope_paren[p->depth] = paren_depth; scope_bracket[p->depth] = bracket_depth; scope_ternary[p->depth] = ternary_depth; scope_paren_hdr[p->depth] = paren_stmt_hdr_mask;
          paren_depth = 0; bracket_depth = 0; ternary_depth = 0; paren_stmt_hdr_mask = 0;
          scope_ns_exp_start[p->depth] = 0;
          scope_ns_exp_len[p->depth] = 0;
          scope_kind[p->depth++] = SCOPE_NAMESPACE;
          ns_stack[sc->ns_depth++] = (fs_ns_t){
            .name_start = name_s, .name_len = name_l, .top_export = true,
            .output_start = output_start, .run_start = run_start, .export_start = exp_start,
            .prior_module = prior_module, .prior_statement = prior_statement, .need_separator = need_sep,
          };
          if (!next_tok(p)) return false;
          stmt_start = true;
          prev_kind = TOK_PUNC;
          prev_ch = '{';
          continue;
        }
        if (tok_is_kw(p, KW_ABSTRACT)) {
          fs_mark_t m = save_mark(p);
          const uint32_t abs_start = p->tok.start, abs_end = p->tok.end;
          if (!next_tok(p)) return false;
          if (!p->tok.had_nl && tok_is_kw(p, KW_CLASS)) {
            blank_span(p, abs_start, abs_end, false);
            p->has_runtime_mod = true;
            p->has_runtime_stmt = true;
            has_pending_export = false;
            prev_kind = TOK_ID;
            prev_ch = 'e';
            continue;
          }
          restore_mark(p, m);
          return false;
        }
        if (tok_is_kw(p, KW_DECLARE)) {
          if (!parse_declare_stmt(p, exp_start, need_sep)) return false;
          has_pending_export = false;
          stmt_start = true;
          continue;
        }
        if (tok_is_kw(p, KW_INTERFACE)) {
          if (!parse_interface_decl(p, exp_start, need_sep)) return false;
          has_pending_export = false;
          stmt_start = true;
          continue;
        }
        if (tok_is_kw(p, KW_TYPE)) {
          fs_mark_t m = save_mark(p);
          if (!next_tok(p)) return false;
          if (tok_is_punc(p, '{')) {
            if (!next_tok(p)) return false;
            while (!tok_is_punc(p, '}')) {
              if (p->tok.kind != TOK_ID && p->tok.kind != TOK_STR) return false;
              if (!next_tok(p)) return false;
              if (tok_is_kw(p, KW_AS)) {
                if (!next_tok(p)) return false;
                if (p->tok.kind != TOK_ID && p->tok.kind != TOK_STR) return false;
                if (!next_tok(p)) return false;
              }
              if (tok_is_punc(p, ',')) {
                if (!next_tok(p)) return false;
                if (tok_is_punc(p, '}')) break;
              } else if (!tok_is_punc(p, '}')) {
                return false;
              }
            }
            if (!next_tok(p)) return false;
            if (tok_is_kw(p, KW_FROM)) {
              if (!next_tok(p) || p->tok.kind != TOK_STR) return false;
              if (!next_tok(p)) return false;
              if (!skip_import_attrs(p)) return false;
            }
            uint32_t exp_end = p->prev_end;
            if (tok_is_punc(p, ';')) { exp_end = p->tok.end; if (!next_tok(p)) return false; }
            else if (p->tok.kind != TOK_EOF && !p->tok.had_nl) return false;
            blank_span(p, exp_start, exp_end, need_sep);
            p->erased_any_stmt = true;
            has_pending_export = false;
            stmt_start = true;
            continue;
          }
          if (tok_is_punc(p, '*')) {
            /* `export type * [as ns] from "...";` */
            if (!next_tok(p)) return false;
            if (tok_is_kw(p, KW_AS)) {
              if (!next_tok(p) || (p->tok.kind != TOK_ID && p->tok.kind != TOK_STR)) return false;
              if (!next_tok(p)) return false;
            }
            if (!tok_is_kw(p, KW_FROM)) return false;
            if (!next_tok(p) || p->tok.kind != TOK_STR) return false;
            if (!next_tok(p)) return false;
            if (!skip_import_attrs(p)) return false;
            uint32_t exp_end = p->prev_end;
            if (tok_is_punc(p, ';')) { exp_end = p->tok.end; if (!next_tok(p)) return false; }
            else if (p->tok.kind != TOK_EOF && !p->tok.had_nl) return false;
            blank_span(p, exp_start, exp_end, need_sep);
            p->erased_any_stmt = true;
            has_pending_export = false;
            stmt_start = true;
            continue;
          }
          restore_mark(p, m);
          if (!parse_type_alias(p, exp_start, need_sep)) return false;
          has_pending_export = false;
          stmt_start = true;
          continue;
        }
        if (tok_is_kw(p, KW_DEFAULT)) {
          if (!next_tok(p)) return false;
          if (tok_is_kw(p, KW_INTERFACE)) {
            if (!parse_interface_decl(p, exp_start, need_sep)) return false;
            has_pending_export = false;
            stmt_start = true;
            continue;
          }
          if (tok_is_kw(p, KW_ABSTRACT)) {
            fs_mark_t m2 = save_mark(p);
            const uint32_t abs_s = p->tok.start, abs_e = p->tok.end;
            if (!next_tok(p)) return false;
            if (!p->tok.had_nl && tok_is_kw(p, KW_CLASS)) {
              blank_span(p, abs_s, abs_e, false);
            } else {
              restore_mark(p, m2);
              return false;
            }
          }
          if (tok_is_kw(p, KW_FUNCTION) || tok_is_kw(p, KW_ASYNC)) {
            has_pending_export = true;
            pending_export_start = exp_start;
          } else {
            p->has_runtime_mod = true;
            p->has_runtime_stmt = true;
            has_pending_export = false;
          }
          prev_kind = TOK_ID;
          prev_ch = 'd';
          prev_can_precede_arrow = true;
          continue;
        }
        if (tok_is_punc(p, '{')) {
          if (!parse_named_specifiers(p)) return false;
          p->has_runtime_mod = true;
          p->has_runtime_stmt = true;
          has_pending_export = false;
          stmt_start = (p->tok.had_nl && kw_asi_stmt_start[p->tok.kw]);
          prev_kind = TOK_PUNC;
          prev_ch = '}';
          continue;
        }
        if (tok_is_kw(p, KW_FUNCTION) || tok_is_kw(p, KW_ASYNC)) {
          has_pending_export = true;
          pending_export_start = exp_start;
        } else {
          p->has_runtime_mod = true;
          p->has_runtime_stmt = true;
          has_pending_export = false;
        }
        prev_kind = TOK_ID;
        prev_ch = 'e';
        continue;
      }
      if (p->depth == 0 && kw == KW_IMPORT) {
        const uint32_t imp_start = p->tok.start;
        if (!next_tok(p)) return false;
        if (tok_is_punc(p, '(') || tok_is_punc(p, '.')) {
          p->has_runtime_stmt = true;
          stmt_start = false;
          prev_kind = TOK_ID;
          prev_ch = 'i';
          continue;
        }
        if (p->tok.kind == TOK_ID &&
            ((p->tok.end - p->tok.start == 6 && !memcmp(source + p->tok.start, "source", 6)) ||
             (p->tok.end - p->tok.start == 5 && !memcmp(source + p->tok.start, "defer", 5)))) {
          return false;
        }
        if (tok_is_kw(p, KW_TYPE)) {
          /* Strictly parse `import type` clause:
           *   import type id from "s"
           *   import type * as id from "s"
           *   import type { ... } from "s"
           *   import type id, { ... } from "s"
           *   import type id, * as ns from "s"
           * with optional `with { ... }` / `assert { ... }` import attributes. */
          if (!next_tok(p)) return false;
          if (tok_is_punc(p, '=')) return false;
          if (tok_is_punc(p, '*')) {
            if (!next_tok(p) || !tok_is_kw(p, KW_AS)) return false;
            if (!next_tok(p) || p->tok.kind != TOK_ID) return false;
            if (!next_tok(p)) return false;
          } else if (tok_is_punc(p, '{')) {
            if (!next_tok(p)) return false;
            while (!tok_is_punc(p, '}')) {
              if (p->tok.kind != TOK_ID && p->tok.kind != TOK_STR) return false;
              if (!next_tok(p)) return false;
              if (tok_is_kw(p, KW_AS)) {
                if (!next_tok(p) || (p->tok.kind != TOK_ID && p->tok.kind != TOK_STR)) return false;
                if (!next_tok(p)) return false;
              }
              if (tok_is_punc(p, ',')) {
                if (!next_tok(p)) return false;
                if (tok_is_punc(p, '}')) break;
              } else if (!tok_is_punc(p, '}')) return false;
            }
            if (!next_tok(p)) return false;
          } else if (p->tok.kind == TOK_ID) {
            if (!next_tok(p)) return false;
            if (tok_is_punc(p, ',')) {
              if (!next_tok(p)) return false;
              if (tok_is_punc(p, '*')) {
                if (!next_tok(p) || !tok_is_kw(p, KW_AS)) return false;
                if (!next_tok(p) || p->tok.kind != TOK_ID) return false;
                if (!next_tok(p)) return false;
              } else if (tok_is_punc(p, '{')) {
                if (!next_tok(p)) return false;
                while (!tok_is_punc(p, '}')) {
                  if (p->tok.kind != TOK_ID && p->tok.kind != TOK_STR) return false;
                  if (!next_tok(p)) return false;
                  if (tok_is_kw(p, KW_AS)) {
                    if (!next_tok(p) || (p->tok.kind != TOK_ID && p->tok.kind != TOK_STR)) return false;
                    if (!next_tok(p)) return false;
                  }
                  if (tok_is_punc(p, ',')) {
                    if (!next_tok(p)) return false;
                    if (tok_is_punc(p, '}')) break;
                  } else if (!tok_is_punc(p, '}')) return false;
                }
                if (!next_tok(p)) return false;
              } else {
                return false;
              }
            }
          } else {
            return false;
          }
          if (!tok_is_kw(p, KW_FROM)) return false;
          if (!next_tok(p) || p->tok.kind != TOK_STR) return false;
          if (!next_tok(p)) return false;
          if (!skip_import_attrs(p)) return false;
          uint32_t imp_end = p->prev_end;
          if (tok_is_punc(p, ';')) {
            imp_end = p->tok.end;
            if (!next_tok(p)) return false;
          } else if (p->tok.kind != TOK_EOF && !p->tok.had_nl) {
            return false;
          }
          blank_span(p, imp_start, imp_end, need_sep);
          p->erased_any_stmt = true;
          stmt_start = true;
          goto next_iter;
        }
        /* Check `import x = ...` and handle inline `import [def,] { type a, b } from "..."` */
        if (p->tok.kind == TOK_ID) {
          fs_mark_t m = save_mark(p);
          if (!next_tok(p)) return false;
          if (tok_is_punc(p, '=')) return false;
          if (tok_is_punc(p, ',')) {
            if (!next_tok(p)) return false;
            if (tok_is_punc(p, '{')) {
              if (!parse_named_specifiers(p)) return false;
              p->has_runtime_mod = true;
              p->has_runtime_stmt = true;
              stmt_start = false;
              prev_kind = TOK_PUNC;
              prev_ch = '}';
              continue;
            }
          }
          restore_mark(p, m);
        } else if (tok_is_punc(p, '{')) {
          if (!parse_named_specifiers_ex(p, (!esm && !p->lowering) ? imp_specs : NULL, (!esm && !p->lowering) ? &sc->imp_spec_count : NULL, 2048)) return false;
          p->has_runtime_mod = true;
          p->has_runtime_stmt = true;
          stmt_start = false;
          prev_kind = TOK_PUNC;
          prev_ch = '}';
          continue;
        }
        p->has_runtime_mod = true;
        p->has_runtime_stmt = true;
        stmt_start = false;
        prev_kind = TOK_ID;
        prev_ch = 'i';
        continue;
      }
      if (kw == KW_FOR) {
        fs_mark_t m = save_mark(p);
        if (!next_tok(p)) return false;
        if (tok_is_kw(p, KW_AWAIT) && !next_tok(p)) return false;
        if (tok_is_punc(p, '(')) {
          if (!next_tok(p)) return false;
          if (tok_is_punc(p, '[') || tok_is_punc(p, '{')) return false;
        }
        restore_mark(p, m);
        for_hdr_pending = true;
      }
      if (kw == KW_CONST || kw == KW_LET || kw == KW_VAR) {
      handle_var_decl:;
        const bool is_const = (p->tok.kw == KW_CONST);
        const uint32_t decl_s = p->tok.start;
        p->has_runtime_stmt = true;
        has_pending_export = false;
        if (!next_tok(p) || tok_is_punc(p, '!')) return false; /* `for (let! i` asserts nothing */
        if (is_const && tok_is_kw(p, KW_ENUM)) {
          if (!p->lb) return false;
          fs_mark_t m = save_mark(p);
          if (!next_tok(p) || is_ts_reserved_type_name(p)) return false;
          const uint32_t ns_s = p->tok.start, ns_l = p->tok.end - p->tok.start;
          restore_mark(p, m);
          if (p->depth == 0) {
            for (uint32_t ti = 0; ti < sc->top_lowered_count; ti++) {
              if (top_lowered_lens[ti] == ns_l && memcmp(source + top_lowered_starts[ti], source + ns_s, ns_l) == 0) return false;
            }
            if (sc->top_lowered_count >= 64) return false;
            top_lowered_starts[sc->top_lowered_count] = ns_s;
            top_lowered_lens[sc->top_lowered_count++] = ns_l;
          }
          if (!parse_and_lower_enum(p, decl_s, false, NULL, 0)) return false;
          stmt_start = true;
          prev_kind = TOK_PUNC;
          prev_ch = ';';
          continue;
        }
        if (p->tok.kind == TOK_ID) {
          for (;;) {
            if (!esm && p->depth == 0) {
              if (++sc->top_decl_count > 2048) return false;
              if (sc->imp_spec_count > 0) {
                const uint32_t id_l = p->tok.end - p->tok.start;
                for (uint32_t ii = 0; ii < sc->imp_spec_count; ii++) {
                  if (!imp_specs[ii].elided && imp_specs[ii].name_len == id_l &&
                      memcmp(source + imp_specs[ii].name_start, source + p->tok.start, id_l) == 0) {
                    blank_imp_spec(p, &imp_specs[ii]);
                  }
                }
              }
            }
            if (!next_tok(p)) return false;
            if (tok_is_punc(p, '!') || tok_is_punc(p, ':')) {
              const uint32_t ann_start = p->tok.start;
              if (tok_is_punc(p, '!')) {
                if (!next_tok(p) || !tok_is_punc(p, ':')) return false;
              }
              if (!next_tok(p) || !parse_type(p, 0)) return false;
              blank_span(p, ann_start, p->prev_end, false);
            }
            if (tok_is_punc(p, ',')) {
              if (!next_tok(p)) return false;
              if (p->tok.kind == TOK_ID) continue;
            }
            if (tok_is_punc(p, '=') && bracket_depth == 0 && ternary_depth == 0) {
              if (paren_depth == 0 && p->depth < 64) {
                var_decl_mask |= (1ULL << p->depth);
              } else if (paren_depth > 0 && paren_depth <= 32 &&
                         ((paren_stmt_hdr_mask >> (paren_depth - 1)) & 1U)) {
                paren_var_decl_mask |= (1U << (paren_depth - 1));
              }
            }
            break;
          }
        } else if (tok_is_punc(p, '{')) {
          if (!next_tok(p)) return false;
          if (!fast_strip_body(p, esm, true, p->depth, p->tpl_depth, jsx_depth)) return false;
          if (!next_tok(p)) return false;
          if (tok_is_punc(p, ':')) {
            const uint32_t ann_start = p->tok.start;
            if (!next_tok(p) || !parse_type(p, 0)) return false;
            blank_span(p, ann_start, p->prev_end, false);
          }
          if (tok_is_punc(p, '=') && p->depth < 64 && paren_depth == 0 && bracket_depth == 0 && ternary_depth == 0) {
            var_decl_mask |= (1ULL << p->depth);
          }
        } else if (tok_is_punc(p, '[')) {
          uint32_t d = 1;
          const uint32_t saved_tpl = p->tpl_depth;
          uint32_t tpl_d[16];
          uint8_t pk = TOK_PUNC, pch = p->tok.ch, pkw = KW_NONE;
          if (!next_tok(p)) return false;
          while (d > 0 && p->tok.kind != TOK_EOF) {
            if (p->tok.kind == TOK_TPL_HEAD) {
              if (p->tpl_depth == 0 || p->tpl_depth > 16) return false;
              tpl_d[p->tpl_depth - 1] = d;
            } else if (tok_is_punc(p, '}') && p->tpl_depth > saved_tpl && d == tpl_d[p->tpl_depth - 1]) {
              p->tpl_depth--;
              if (!scan_template_from(p, p->tok.start, false)) return false;
              if (p->tok.kind == TOK_TPL_HEAD) {
                if (p->tpl_depth == 0 || p->tpl_depth > 16) return false;
                tpl_d[p->tpl_depth - 1] = d;
              }
            } else if (tok_is_punc(p, '{') || tok_is_punc(p, '[')) {
              d++;
            } else if (tok_is_punc(p, '}') || tok_is_punc(p, ']')) {
              d--;
            } else if (tok_is_kw(p, KW_AS) || tok_is_kw(p, KW_SATISFIES)) {
              return false;
            } else if (tok_is_punc(p, '!') && !p->tok.had_nl &&
                       ((pk == TOK_ID && !kw_allow_regex[pkw]) || pk == TOK_NUM || pk == TOK_STR ||
                        pk == TOK_TPL_FULL || (pk == TOK_PUNC && (pch == ')' || pch == ']')))) {
              const uint32_t bs = p->tok.start, be = p->tok.end;
              if (!next_tok(p)) return false;
              if (tok_is_punc(p, '=')) return false;
              blank_span(p, bs, be, false);
              continue;
            }
            pk = p->tok.kind;
            pch = p->tok.ch;
            pkw = p->tok.kw;
            if (!next_tok(p)) return false;
          }
          if (d != 0 || p->tpl_depth != saved_tpl) return false;
          if (tok_is_punc(p, ':')) {
            const uint32_t ann_start = p->tok.start;
            if (!next_tok(p) || !parse_type(p, 0)) return false;
            blank_span(p, ann_start, p->prev_end, false);
          }
          if (tok_is_punc(p, '=') && p->depth < 64 && paren_depth == 0 && bracket_depth == 0 && ternary_depth == 0) {
            var_decl_mask |= (1ULL << p->depth);
          }
        }
        stmt_start = (p->tok.had_nl && kw_asi_stmt_start[p->tok.kw]);
        prev_kind = TOK_ID;
        prev_ch = 'v';
        continue;
      }
      if (p->tok.kw == KW_CLASS) {
        /* Object literal property `{ class: value }` is NOT a class expression! */
        fs_mark_t mc = save_mark(p);
        if (next_tok(p) && tok_is_punc(p, ':')) {
          restore_mark(p, mc);
        } else {
          restore_mark(p, mc);
          const bool cls_was_exported = has_pending_export || (prev_kind == TOK_ID && prev_ch == 'e');
          has_pending_export = false;
        const uint32_t cls_start = p->tok.start;
        uint32_t cls_name_s = 0, cls_name_l = 0;
        if (pending_ns_export || p->depth == 0) {
          fs_mark_t m = save_mark(p);
          if (next_tok(p) && p->tok.kind == TOK_ID && !tok_is_kw(p, KW_EXTENDS) && !tok_is_kw(p, KW_IMPLEMENTS)) {
            cls_name_s = p->tok.start;
            cls_name_l = p->tok.end - p->tok.start;
          }
          restore_mark(p, m);
          if (pending_ns_export) {
            if (!cls_name_l || !lb_flush_to(p, pending_ns_export_start)) return false;
            p->flushed = cls_start;
          } else if (p->depth == 0 && cls_name_l > 0 && sc->top_mergeable_count < 256) {
            sc->top_mergeable_starts[sc->top_mergeable_count] = cls_name_s;
            sc->top_mergeable_lens[sc->top_mergeable_count] = cls_name_l;
            sc->top_mergeable_exported[sc->top_mergeable_count++] = cls_was_exported ? 1 : 0;
          }
        }
        bool cls_extends = false;
        if (!parse_class_header(p, &cls_extends) || p->depth >= 64) return false;
        p->has_runtime_stmt = true;
        scope_paren[p->depth] = paren_depth; scope_bracket[p->depth] = bracket_depth; scope_ternary[p->depth] = ternary_depth; scope_paren_hdr[p->depth] = paren_stmt_hdr_mask;
        paren_depth = 0; bracket_depth = 0; ternary_depth = 0; paren_stmt_hdr_mask = 0;
        scope_ns_exp_start[p->depth] = pending_ns_export ? cls_name_s : 0;
        scope_ns_exp_len[p->depth] = pending_ns_export ? cls_name_l : 0;
        pending_ns_export = false;
        sc->scope_class_extends[p->depth] = cls_extends ? 1 : 0;
        sc->scope_class_body_start[p->depth] = p->tok.end;
        scope_kind[p->depth++] = SCOPE_CLASS;
        prev_kind = TOK_PUNC;
        prev_ch = '{';
        if (!next_tok(p)) return false;
        stmt_start = true;
        continue;
        }
      }
      if (kw == KW_FUNCTION || kw == KW_ASYNC) {
        fs_mark_t m = save_mark(p);
        const uint32_t fn_kw_start = p->tok.start;
        const uint32_t fn_start = has_pending_export ? pending_export_start :
          pending_ns_export ? pending_ns_export_start : p->tok.start;
        if (kw == KW_ASYNC) {
          if (!next_tok(p)) return false;
          if (p->tok.had_nl || !tok_is_kw(p, KW_FUNCTION)) {
            restore_mark(p, m);
            if (pending_ns_export) return false;
            if (has_pending_export) {
              p->has_runtime_mod = true;
              p->has_runtime_stmt = true;
              has_pending_export = false;
            }
            goto normal_tok;
          }
        }
        if (!next_tok(p)) return false;
        if (tok_is_punc(p, '*') && !next_tok(p)) return false;
        uint32_t fn_name_s = 0, fn_name_l = 0;
        if (p->tok.kind == TOK_ID) {
          fn_name_s = p->tok.start;
          fn_name_l = p->tok.end - p->tok.start;
          if (!esm && p->depth == 0 && sc->imp_spec_count > 0) {
            for (uint32_t ii = 0; ii < sc->imp_spec_count; ii++) {
              if (!imp_specs[ii].elided && imp_specs[ii].name_len == fn_name_l &&
                  memcmp(source + imp_specs[ii].name_start, source + fn_name_s, fn_name_l) == 0) {
                blank_imp_spec(p, &imp_specs[ii]);
              }
            }
          }
          if (!next_tok(p)) return false;
        }
        if (tok_is_punc(p, '<')) {
          const uint32_t tp_start = p->tok.start;
          if (!parse_type_params(p, 0)) return false;
          blank_span(p, tp_start, p->prev_end, false);
        }
        if (!tok_is_punc(p, '(') || !parse_runtime_params(p, false, NULL, NULL)) return false;
        if (tok_is_punc(p, ':')) {
          const uint32_t rt_start = p->tok.start;
          if (!next_tok(p) || !parse_return_type(p, 0)) return false;
          blank_span(p, rt_start, p->prev_end, false);
        }
        if (!tok_is_punc(p, '{')) {
          uint32_t ov_end = p->prev_end;
          if (tok_is_punc(p, ';')) { ov_end = p->tok.end; if (!next_tok(p)) return false; }
          else if (p->tok.kind != TOK_EOF && !p->tok.had_nl && !tok_is_punc(p, '}')) return false;
          blank_span(p, fn_start, ov_end, need_sep);
          p->erased_any_stmt = true;
          has_pending_export = false;
          pending_ns_export = false;
          stmt_start = true;
          prev_kind = TOK_PUNC;
          prev_ch = ';';
          continue;
        }
        if (p->depth >= 64) return false;
        if (pending_ns_export) {
          if (!fn_name_l || !lb_flush_to(p, pending_ns_export_start)) return false;
          p->flushed = fn_kw_start;
        }
        const bool fn_was_exported = has_pending_export;
        if (has_pending_export) {
          p->has_runtime_mod = true;
          has_pending_export = false;
        }
        if (p->depth == 0 && fn_name_l > 0 && sc->top_mergeable_count < 256) {
          sc->top_mergeable_starts[sc->top_mergeable_count] = fn_name_s;
          sc->top_mergeable_lens[sc->top_mergeable_count] = fn_name_l;
          sc->top_mergeable_exported[sc->top_mergeable_count++] = fn_was_exported ? 1 : 0;
        }
        p->has_runtime_stmt = true;
        scope_paren[p->depth] = paren_depth; scope_bracket[p->depth] = bracket_depth; scope_ternary[p->depth] = ternary_depth; scope_paren_hdr[p->depth] = paren_stmt_hdr_mask;
        paren_depth = 0; bracket_depth = 0; ternary_depth = 0; paren_stmt_hdr_mask = 0;
        scope_ns_exp_start[p->depth] = pending_ns_export ? fn_name_s : 0;
        scope_ns_exp_len[p->depth] = pending_ns_export ? fn_name_l : 0;
        pending_ns_export = false;
        scope_kind[p->depth++] = SCOPE_BLOCK;
        if (!next_tok(p)) return false;
        stmt_start = true;
        prev_kind = TOK_PUNC;
        prev_ch = '{';
        continue;
      }
      if (!tok_is_punc(p, ';') && !tok_is_punc(p, '}')) {
        if (p->tok.kind == TOK_STR && (!esm || p->erased_any_stmt)) {
          /* Object literal string property key `"foo": val` is not a directive prologue. */
          fs_mark_t mstr = save_mark(p);
          const bool is_obj_key = next_tok(p) && tok_is_punc(p, ':');
          restore_mark(p, mstr);
          if (!is_obj_key) return false;
        }
        if (has_pending_export) { p->has_runtime_mod = true; has_pending_export = false; }
        p->has_runtime_stmt = true;
      }
    }

normal_tok:
    /* Inside a lowered namespace with `export const/let/var`, decline if any bare identifier reads an exported var from any enclosing namespace */
    if (sc->ns_depth > 0 && p->tok.kind == TOK_ID && !(prev_kind == TOK_PUNC && prev_ch == '.')) {
      const uint32_t id_len = p->tok.end - p->tok.start;
      for (uint32_t ni = 0; ni < sc->ns_depth; ni++) {
        const fs_ns_t *enc_ns = &ns_stack[ni];
        for (uint32_t vi = 0; vi < enc_ns->var_count; vi++) {
          if (enc_ns->var_lens[vi] == id_len && memcmp(source + enc_ns->var_starts[vi], source + p->tok.start, id_len) == 0) {
            return false;
          }
        }
      }
    }
    if (p->tok.kw != KW_NONE) {
      if ((p->tok.kw == KW_CASE || p->tok.kw == KW_DEFAULT) && paren_depth == 0 && bracket_depth == 0) {
        in_case = true;
      }
      if (p->tok.kw == KW_CATCH && !(prev_kind == TOK_PUNC && prev_ch == '.')) {
        fs_mark_t mc = save_mark(p);
        if (next_tok(p) && tok_is_punc(p, '(') && next_tok(p) && p->tok.kind == TOK_ID &&
            next_tok(p) && tok_is_punc(p, ':')) {
          const uint32_t ann_start = p->tok.start;
          if (!next_tok(p) || p->tok.kind != TOK_ID) return false;
          const uint32_t tlen = p->tok.end - p->tok.start;
          const bool ok_catch_type =
            (tlen == 3 && memcmp(source + p->tok.start, "any", 3) == 0) ||
            (tlen == 7 && memcmp(source + p->tok.start, "unknown", 7) == 0);
          if (!ok_catch_type || !next_tok(p) || !tok_is_punc(p, ')')) return false;
          blank_span(p, ann_start, p->prev_end, false);
          prev_kind = TOK_PUNC;
          prev_ch = ')';
          prev_kw = KW_NONE;
          prev_can_precede_arrow = false;
          stmt_start = false;
          if (!next_tok(p)) return false;
          continue;
        }
        restore_mark(p, mc);
      }
      if (p->tok.kw == KW_NEW) {
        fs_mark_t m = save_mark(p);
        if (!next_tok(p)) return false;
        if (tok_is_kw(p, KW_IMPORT)) return false;
        restore_mark(p, m);
      } else if (!p->tok.had_nl && (p->tok.kw == KW_AS || p->tok.kw == KW_SATISFIES) &&
                 !prev_can_precede_arrow && prev_kind != TOK_EOF) {
        const bool is_as = (p->tok.kw == KW_AS);
        const uint32_t as_start = p->tok.start;
        if (!next_tok(p)) return false;
        if (is_as && tok_is_kw(p, KW_CONST)) {
          if (!next_tok(p)) return false;
        } else if (!parse_type(p, 0)) {
          return false;
        }
        /* `E as T op y` is `(E) op y`. An operator that binds no tighter than `as` reads the same without the type.
         * One that binds tighter (`a + b as number * 2`) needs the operand of the assertion in parentheses, unless
         * nothing in it binds looser than the operator. */
        bool bad_follow = tok_is_punc(p, '=') ||
          tok_is_punc(p, '(') || tok_is_punc(p, '[') || tok_is_punc(p, '.') ||
          p->tok.kind == TOK_TPL_FULL || p->tok.kind == TOK_TPL_HEAD || p->tok.kind == TOK_REGEX;
        uint32_t op_prec = 0; /* precedence of a tighter operator: 12 shift, 13 additive, 14 multiplicative, 15 `**` */
        if (tok_is_punc(p, '+') || tok_is_punc(p, '-')) op_prec = 13;
        else if (tok_is_punc(p, '*') || tok_is_punc(p, '/') || tok_is_punc(p, '%')) op_prec = 14;
        if (!bad_follow && p->tok.kind == TOK_OP2) {
          const uint32_t oplen = p->tok.end - p->tok.start;
          const uint8_t c1 = source[p->tok.start], c2 = source[p->tok.start + 1];
          const uint8_t c3 = oplen > 2 ? source[p->tok.start + 2] : 0;
          const bool safe_op2 =
            (oplen == 2 && ((c1 == '|' && c2 == '|') || (c1 == '&' && c2 == '&') ||
                            (c1 == '?' && c2 == '?') || (c1 == '=' && c2 == '=') ||
                            (c1 == '!' && c2 == '=') || (c1 == '<' && c2 == '=') ||
                            (c1 == '>' && c2 == '='))) ||
            (oplen == 3 && ((c1 == '=' && c2 == '=' && c3 == '=') ||
                            (c1 == '!' && c2 == '=' && c3 == '=')));
          if (oplen == 2 && c1 == '*' && c2 == '*') op_prec = 15;
          else if ((oplen == 2 && (c1 == '<' || c1 == '>') && c1 == c2) || (oplen == 3 && c1 == '>' && c2 == '>' && c3 == '>')) op_prec = 12;
          else if (!safe_op2) bad_follow = true;
        }
        if (bad_follow) return false;
        if (p->lb && (op_prec != 0 || tok_is_punc(p, '<') || tok_is_punc(p, '>') ||
            (p->tok.kind == TOK_OP2 && (p->tok.ch == '<' || p->tok.ch == '>')))) p->lb->assertion_operator = true;
        if (op_prec != 0) {
          /* Read the statement again up to `as`, without its types, and keep per open bracket where the operand of an
           * assertion there would start and which operator in it binds loosest. */
          enum { OPERAND_HERE = 1, OPERAND_UNARY = 2, OPERAND_UNSURE = 4, OPERAND_AFTER_BREAK = 8, STATEMENT_START = 16,
                 IN_BLOCK = 32, IN_HEADER = 64, IN_FOR = 128, IN_TEMPLATE = 256 };
          struct { uint32_t start, prec, flags; } level[64];
          uint32_t top = 0;
          bool found = false;
          for (uint32_t attempt = 0; attempt < 2 && !found; attempt++) {
            uint32_t from = attempt == 0 ? element_from : sc->scope_stmt_from[p->depth < 64 ? p->depth : 63];
            uint32_t state = attempt == 0 ? 0 : STATEMENT_START;
            if (attempt == 0 && paren_depth > 0 && paren_depth <= 32 && ((paren_for_hdr_mask >> (paren_depth - 1)) & 1U)) state = IN_FOR;
            if (from > as_start) continue;
            if (from < p->flushed) {
              /* What was written out already is not read again: only an operand that surely starts behind it counts */
              from = p->flushed;
              state = OPERAND_UNSURE;
            }
            if (from > as_start) return false;
            rescanned += as_start - from;
            if (rescanned / 8U > p->size) return false;
            fs_t q = *p;
            q.src = p->edited ? (const uint8_t *)p->out : source;
            q.size = as_start;
            q.pos = from;
            q.lb = NULL;
            q.tpl_depth = 0;
            q.allow_regex = true;
            q.tok = (tok_t){ .start = from, .end = from };
            top = 0;
            level[0].start = UINT32_MAX; level[0].prec = 99; level[0].flags = state;
            uint8_t header = KW_NONE; /* `if`, `while`, `for` ... waiting for its parenthesis */
            bool after_dot = false, after_colon = false, ok = true;
            while (ok && next_tok(&q) && q.tok.kind != TOK_EOF) {
              const tok_t t = q.tok;
              uint32_t f = level[top].flags;
              const uint8_t c1 = q.src[t.start], c2 = t.end - t.start > 1 ? q.src[t.start + 1] : 0;
              const bool has_operand = (f & OPERAND_HERE) != 0;
              const uint8_t was_header = header;
              const bool was_dot = after_dot, was_colon = after_colon;
              header = KW_NONE; after_dot = false; after_colon = false;
              if ((f & OPERAND_UNSURE) && level[top].start == UINT32_MAX && !has_operand && c1 == '/') { ok = false; break; }
              bool starts = false, resets = false, pushes = false;
              uint32_t prec = 0, inner = 0;
              if (t.kind == TOK_PUNC && (c1 == ')' || c1 == ']' || c1 == '}')) {
                if (top == 0) { ok = false; break; }
                if (c1 == '}' && (f & IN_TEMPLATE)) {
                  q.tpl_depth--;
                  if (!scan_template_from(&q, t.start, false)) { ok = false; break; }
                  if (q.tok.kind == TOK_TPL_HEAD) { level[top].start = UINT32_MAX; level[top].prec = 99; level[top].flags = IN_TEMPLATE; }
                  else level[--top].flags |= OPERAND_HERE;
                  continue;
                }
                top--;
                if (f & (IN_BLOCK | IN_HEADER)) {
                  resets = true;
                  if (f & IN_HEADER) q.allow_regex = true;
                } else {
                  level[top].flags |= OPERAND_HERE;
                  continue;
                }
              } else if (was_dot && t.kind == TOK_ID) {
                q.allow_regex = false;
              } else if (t.kind == TOK_PUNC && (c1 == '(' || c1 == '[' || c1 == '{')) {
                pushes = true;
                starts = !has_operand;
                if (c1 == '(' && was_header != KW_NONE) inner = IN_HEADER | (was_header == KW_FOR ? IN_FOR : 0);
                else if (c1 == '{') {
                  if (!has_operand && (f & STATEMENT_START)) { inner = IN_BLOCK; starts = false; }
                  else if (has_operand || was_colon) f |= OPERAND_UNSURE; /* a body, or the block of a `case` */
                  inner |= STATEMENT_START;
                }
              } else if (t.kind == TOK_TPL_HEAD) {
                pushes = true;
                starts = !has_operand;
                inner = IN_TEMPLATE;
              } else if (t.kind == TOK_ID) {
                if (has_operand && (t.kw == KW_IN || t.kw == KW_INSTANCEOF)) {
                  if (t.kw == KW_IN && (f & IN_FOR)) resets = true;
                  else prec = 11;
                } else if (has_operand && t.kw == KW_OF) {
                  resets = true;
                } else if (t.kw == KW_AWAIT && was_header == KW_FOR) {
                  header = KW_FOR;
                } else if (t.kw == KW_TYPEOF || t.kw == KW_VOID || t.kw == KW_DELETE || t.kw == KW_AWAIT || t.kw == KW_NEW) {
                  starts = true;
                  f = (f & ~(uint32_t)OPERAND_HERE) | OPERAND_UNARY;
                } else if (t.kw != KW_OF && kw_allow_regex[t.kw]) {
                  resets = true;
                } else {
                  starts = true;
                  if (t.kw == KW_IF || t.kw == KW_WHILE || t.kw == KW_FOR || t.kw == KW_WITH || t.kw == KW_SWITCH || t.kw == KW_CATCH) header = t.kw;
                }
              } else if (t.kind == TOK_NUM || t.kind == TOK_STR || t.kind == TOK_REGEX) {
                starts = true;
              } else if (t.kind == TOK_TPL_FULL) {
                starts = !has_operand;
              } else if (t.kind == TOK_QDOT || (t.kind == TOK_PUNC && c1 == '.')) {
                after_dot = true;
                if (!has_operand) f |= OPERAND_UNSURE;
              } else if (t.kind == TOK_OP2 && (t.ch == 'P' || t.ch == 'M')) {
                if (!has_operand || t.had_nl) { starts = true; f |= OPERAND_UNARY; }
              } else if (t.kind == TOK_PUNC && ((!has_operand && (c1 == '+' || c1 == '-')) ||
                                                ((!has_operand || t.had_nl) && (c1 == '!' || c1 == '~')))) {
                starts = true;
                f |= OPERAND_UNARY;
              } else if (t.kind == TOK_PUNC && (c1 == '+' || c1 == '-')) {
                prec = 13;
              } else if (t.kind == TOK_PUNC && (c1 == '*' || c1 == '/' || c1 == '%')) {
                prec = 14;
              } else if (t.kind == TOK_PUNC && (c1 == '<' || c1 == '>')) {
                prec = 11;
              } else if (t.kind == TOK_OP2 && c1 == '*' && c2 == '*' && t.end - t.start == 2) {
                prec = 15;
              } else if (t.kind == TOK_OP2 && (c1 == '<' || c1 == '>') && c1 == c2 && q.src[t.end - 1] != '=') {
                prec = 12;
              } else if (t.kind == TOK_OP2 && (c1 == '<' || c1 == '>') && c2 == '=' && t.end - t.start == 2) {
                prec = 11;
              } else if (t.kind == TOK_PUNC && (c1 == '#' || c1 == '!')) {
                f |= OPERAND_UNSURE;
              } else {
                resets = true;
                after_colon = t.kind == TOK_PUNC && c1 == ':';
              }
              if (resets) {
                const bool statement = t.kind == TOK_ARROW || (t.kind == TOK_PUNC && (c1 == ';' || c1 == ')' || c1 == '}')) ||
                  t.kw == KW_ELSE || t.kw == KW_DO;
                level[top].start = UINT32_MAX;
                level[top].prec = 99;
                level[top].flags = (level[top].flags & (IN_BLOCK | IN_HEADER | IN_FOR | IN_TEMPLATE)) | (statement ? STATEMENT_START : 0U);
                continue;
              }
              if (prec != 0) {
                /* An operator without a left operand: not an expression this scan understands */
                if (!has_operand) f |= OPERAND_UNSURE;
                if (prec < level[top].prec) level[top].prec = prec;
                level[top].flags = f & ~(uint32_t)(OPERAND_HERE | STATEMENT_START);
                continue;
              }
              if (starts) {
                if (has_operand) {
                  /* Two operands in a row: the second one starts a statement */
                  level[top].start = UINT32_MAX;
                  level[top].prec = 99;
                  f = (f & ~(uint32_t)(OPERAND_UNSURE | OPERAND_AFTER_BREAK | OPERAND_UNARY)) | (t.had_nl ? OPERAND_AFTER_BREAK : 0U);
                  if (t.kind != TOK_NUM && t.kind != TOK_STR && t.kind != TOK_REGEX &&
                      !(t.kind == TOK_ID && !kw_allow_regex[t.kw])) f |= OPERAND_UNARY;
                }
                if (level[top].start == UINT32_MAX) level[top].start = t.start;
                f &= ~(uint32_t)STATEMENT_START;
                if (t.kind == TOK_NUM || t.kind == TOK_STR || t.kind == TOK_REGEX || t.kind == TOK_TPL_FULL ||
                    (t.kind == TOK_ID && !kw_allow_regex[t.kw]) || (t.kind == TOK_ID && t.kw == KW_OF)) f |= OPERAND_HERE;
                else f &= ~(uint32_t)OPERAND_HERE;
              }
              level[top].flags = f;
              if (pushes) {
                if (top + 1U >= sizeof(level) / sizeof(level[0])) { ok = false; break; }
                top++;
                level[top].start = UINT32_MAX;
                level[top].prec = 99;
                level[top].flags = inner;
              }
            }
            if (q.failed || !ok) continue;
            if (!(level[top].flags & OPERAND_HERE) || (level[top].flags & OPERAND_UNSURE) || level[top].start == UINT32_MAX) continue;
            found = true;
            const uint32_t loosest = level[top].prec;
            if (loosest < op_prec || (op_prec == 15 && (loosest == 15 || (level[top].flags & OPERAND_UNARY)))) {
              const uint32_t type_end = p->prev_end;
              if (!p->lb || !lb_flush_to(p, level[top].start)) return false;
              if (!lb_puts(p, level[top].flags & OPERAND_AFTER_BREAK ? ";(" : "(")) return false;
              if (!lb_flush_to(p, q.prev_end) || !lb_puts(p, ")")) return false;
              p->flushed = type_end;
            }
          }
          if (!found) return false;
        }
        if (p->flushed < p->prev_end) blank_span(p, as_start, p->prev_end, false);
        /* An operator on the next line continues the field of a class: `p = x as T\n* f();` holds no method */
        stmt_start = (p->tok.had_nl && op_prec == 0 && p->tok.kw != KW_IN && p->tok.kw != KW_INSTANCEOF && paren_depth == 0 && bracket_depth == 0 && ternary_depth == 0 &&
                      ((p->depth > 0 && p->depth <= 64 && scope_kind[p->depth - 1] == SCOPE_CLASS) ||
                       (p->tok.kind == TOK_ID && kw_asi_stmt_start[p->tok.kw])));
        continue;
      } else if (p->tok.kw == KW_CLASS && !(prev_kind == TOK_PUNC && prev_ch == '.')) {
        fs_mark_t m = save_mark(p);
        if (!next_tok(p)) return false;
        const bool is_prop_or_key = tok_is_punc(p, ':') || tok_is_punc(p, ',') || tok_is_punc(p, '}') ||
          tok_is_punc(p, ')') || tok_is_punc(p, ']') || tok_is_punc(p, ';') || tok_is_punc(p, '.');
        restore_mark(p, m);
        if (!is_prop_or_key) {
          bool cls_extends = false;
          if (!parse_class_header(p, &cls_extends) || p->depth >= 64) return false;
          scope_paren[p->depth] = paren_depth; scope_bracket[p->depth] = bracket_depth; scope_ternary[p->depth] = ternary_depth; scope_paren_hdr[p->depth] = paren_stmt_hdr_mask;
          paren_depth = 0; bracket_depth = 0; ternary_depth = 0; paren_stmt_hdr_mask = 0;
          scope_ns_exp_len[p->depth] = 0;
          sc->scope_class_extends[p->depth] = cls_extends ? 1 : 0;
          sc->scope_class_body_start[p->depth] = p->tok.end;
          scope_kind[p->depth++] = SCOPE_CLASS;
          prev_kind = TOK_PUNC;
          prev_ch = '{';
          prev_can_precede_arrow = true;
          if (!next_tok(p)) return false;
          stmt_start = true;
          continue;
        }
      } else if (p->tok.kw == KW_FUNCTION && !(prev_kind == TOK_PUNC && prev_ch == '.')) {
        fs_mark_t m = save_mark(p);
        if (!next_tok(p)) return false;
        const bool is_prop_or_key = tok_is_punc(p, ':') || tok_is_punc(p, ',') || tok_is_punc(p, '}') ||
          tok_is_punc(p, ')') || tok_is_punc(p, ']') || tok_is_punc(p, ';') || tok_is_punc(p, '.');
        restore_mark(p, m);
        if (!is_prop_or_key) {
          if (!next_tok(p)) return false;
          if (tok_is_punc(p, '*') && !next_tok(p)) return false;
          if (p->tok.kind == TOK_ID && !next_tok(p)) return false;
          if (tok_is_punc(p, '<')) {
            const uint32_t tp_start = p->tok.start;
            if (!parse_type_params(p, 0)) return false;
            blank_span(p, tp_start, p->prev_end, false);
          }
          if (!tok_is_punc(p, '(') || !parse_runtime_params(p, false, NULL, NULL)) return false;
          if (tok_is_punc(p, ':')) {
            const uint32_t rt_start = p->tok.start;
            if (!next_tok(p) || !parse_return_type(p, 0)) return false;
            blank_span(p, rt_start, p->prev_end, false);
          }
          if (!tok_is_punc(p, '{') || p->depth >= 64) return false;
          scope_paren[p->depth] = paren_depth; scope_bracket[p->depth] = bracket_depth; scope_ternary[p->depth] = ternary_depth; scope_paren_hdr[p->depth] = paren_stmt_hdr_mask;
          paren_depth = 0; bracket_depth = 0; ternary_depth = 0; paren_stmt_hdr_mask = 0;
          scope_ns_exp_len[p->depth] = 0;
          scope_kind[p->depth++] = SCOPE_BLOCK;
          if (!next_tok(p)) return false;
          stmt_start = true;
          prev_kind = TOK_PUNC;
          prev_ch = '{';
          continue;
        }
      }
    }

    /* Object literal typed method: `{ foo<T>(x: T): R { ... } }`, `{ [sym](this: T): R { ... } }`, `{ get "str"(): R { ... } }` */
    const bool is_computed_obj_method = (paren_depth == 0 && bracket_depth == 0 &&
        p->depth > 0 && scope_kind[p->depth - 1] == SCOPE_BLOCK &&
        prev_kind == TOK_PUNC && prev_ch == ']' &&
        (tok_is_punc(p, '(') || tok_is_punc(p, '<')));
    if (is_computed_obj_method ||
        (paren_depth == 0 && bracket_depth == 0 &&
        (p->tok.kind == TOK_ID || p->tok.kind == TOK_STR) &&
        p->depth > 0 && scope_kind[p->depth - 1] == SCOPE_BLOCK &&
        ((prev_kind == TOK_PUNC && (prev_ch == '{' || prev_ch == ',' || prev_ch == '*')) ||
         (!p->tok.had_nl && (prev_kw == KW_ASYNC || prev_kw == KW_GET || prev_kw == KW_SET))) &&
        (p->tok.kind == TOK_STR || (!p->tok.had_nl && (prev_kw == KW_GET || prev_kw == KW_SET)) ||
         (p->tok.kw != KW_IF && p->tok.kw != KW_WHILE && p->tok.kw != KW_FOR && p->tok.kw != KW_SWITCH &&
          p->tok.kw != KW_WITH && p->tok.kw != KW_CATCH && p->tok.kw != KW_FUNCTION)))) {
      fs_mark_t m_id = save_mark(p);
      if (is_computed_obj_method || (next_tok(p) && (tok_is_punc(p, '(') || tok_is_punc(p, '<')))) {
        /* Quick speculative check: does `[<T>](params)[: R] {` follow? */
        fs_mark_t m_sig = save_mark(p);
        bool ok_sig = true;
        if (tok_is_punc(p, '<') && !parse_type_params(p, 0)) ok_sig = false;
        if (ok_sig && tok_is_punc(p, '(')) {
          uint32_t d = 1, steps = 0;
          if (!next_tok(p)) ok_sig = false;
          while (ok_sig && d > 0 && p->tok.kind != TOK_EOF) {
            if (++steps > 128 || d > 8 || p->tok.kind == TOK_TPL_HEAD) { ok_sig = false; break; }
            if (tok_is_punc(p, '(')) d++;
            else if (tok_is_punc(p, ')')) d--;
            else if (d == 1 && tok_is_punc(p, ';')) { ok_sig = false; break; }
            if (d > 0 && !next_tok(p)) { ok_sig = false; break; }
          }
          if (ok_sig && d == 0 && next_tok(p)) {
            if (tok_is_punc(p, ':')) {
              if (!next_tok(p) || !parse_return_type(p, 0)) ok_sig = false;
            }
            if (ok_sig && tok_is_punc(p, '{')) {
              /* Confirmed object literal method! Re-parse and erase TS annotations. */
              restore_mark(p, m_sig);
              if (tok_is_punc(p, '<')) {
                const uint32_t tp_s = p->tok.start;
                if (!parse_type_params(p, 0)) return false;
                blank_span(p, tp_s, p->prev_end, false);
              }
              if (!parse_runtime_params(p, false, NULL, NULL)) return false;
              if (tok_is_punc(p, ':')) {
                const uint32_t rt_s = p->tok.start;
                if (!next_tok(p) || !parse_return_type(p, 0)) return false;
                blank_span(p, rt_s, p->prev_end, false);
              }
              if (!tok_is_punc(p, '{') || p->depth >= 64) return false;
              scope_paren[p->depth] = paren_depth; scope_bracket[p->depth] = bracket_depth; scope_ternary[p->depth] = ternary_depth;
              paren_depth = 0; bracket_depth = 0; ternary_depth = 0;
              scope_ns_exp_len[p->depth] = 0;
              scope_kind[p->depth++] = SCOPE_BLOCK;
              if (!next_tok(p)) return false;
              stmt_start = true;
              prev_kind = TOK_PUNC;
              prev_ch = '{';
              prev_kw = KW_NONE;
              continue;
            }
          }
        }
      }
      restore_mark(p, m_id);
    }

    /* Postfix non-null assertion `x!` (never after expression-prefix keywords like `return !x` or `typeof !x`!) */
    if (tok_is_punc(p, '!') && !p->tok.had_nl &&
        ((prev_kind == TOK_ID && !kw_allow_regex[prev_kw]) || prev_kind == TOK_NUM || prev_kind == TOK_STR ||
         prev_kind == TOK_TPL_FULL ||
         /* `if (a) !b`: an expression starts behind the parenthesis of a statement header */
         (prev_kind == TOK_PUNC && ((prev_ch == ')' && !prev_can_precede_arrow) || prev_ch == ']')))) {
      const uint32_t bang_start = p->tok.start, bang_end = p->tok.end;
      if (!next_tok(p)) return false;
      if (tok_is_punc(p, '=')) return false;
      blank_span(p, bang_start, bang_end, false);
      stmt_start = (p->tok.had_nl && !tok_is_punc(p, '*') && p->tok.kw != KW_IN && p->tok.kw != KW_INSTANCEOF && paren_depth == 0 && bracket_depth == 0 && ternary_depth == 0 &&
                    ((p->depth > 0 && p->depth <= 64 && scope_kind[p->depth - 1] == SCOPE_CLASS) ||
                     kw_asi_stmt_start[p->tok.kw]));
      continue;
    }

    /* `<` in expression position: generic arrow `<T>(...) =>`, JSX element/fragment, OR generic call `f<T>(...)` */
    if (tok_is_punc(p, '<')) {
      if (prev_can_precede_arrow) {
        /* Try generic arrow `<T>(...) [: R] =>` (declines `<T>expr` angle-bracket assertions!)
         * In TSX mode, `<T>(x) =>` without `,` or `extends` or `=` is a JSX element, not a generic arrow. */
        fs_mark_t m = save_mark(p);
        if (parse_type_params(p, 0) && tok_is_punc(p, '(')) {
          const uint32_t tp_end = p->prev_end;
          bool tsx_arrow_ok = !p->jsx;
          if (p->jsx) {
            for (uint32_t ti = m.tok.start; ti < tp_end; ti++) {
              if (source[ti] == ',' || source[ti] == '=' ||
                  (ti + 7 <= tp_end && memcmp(source + ti, "extends", 7) == 0)) {
                tsx_arrow_ok = true;
                break;
              }
            }
          }
          if (tsx_arrow_ok) {
            uint32_t d = 1;
            uint32_t bd = 0;
            bool ok = true;
            if (!next_tok(p)) return false;
            while (d > 0 && p->tok.kind != TOK_EOF) {
              if (tok_is_punc(p, '(')) d++;
              else if (tok_is_punc(p, ')')) d--;
              else if (d == 1) {
                if (tok_is_punc(p, '{')) bd++;
                else if (tok_is_punc(p, '}') && bd > 0) bd--;
                else if (bd == 0 && tok_is_punc(p, ';')) { ok = false; break; }
              }
              if (d > 0 && !next_tok(p)) return false;
            }
            if (ok && d == 0 && next_tok(p)) {
              bool is_arrow = (p->tok.kind == TOK_ARROW);
              if (!is_arrow && tok_is_punc(p, ':')) {
                if (next_tok(p) && parse_return_type(p, 0) && p->tok.kind == TOK_ARROW) is_arrow = true;
              }
              if (is_arrow) {
                restore_mark(p, m);
                const uint32_t tp_start = p->tok.start;
                if (!parse_type_params(p, 0)) return false;
                if (memchr(source + tp_start, '\n', tp_end - tp_start) || memchr(source + tp_start, '\r', tp_end - tp_start)) {
                  /* `return <\n  T,\n>(x: T) => x`: a line break left before `(` would end the `return` (or `yield`),
                   * and is an error behind `throw` and `async`. Collapse it like a multiline return type. */
                  if (!p->lb || p->lb->record_runs) return false;
                  if (!lb_flush_to(p, tp_start) || !lb_puts(p, " ")) return false;
                  p->flushed = tp_end;
                } else {
                  blank_span(p, tp_start, tp_end, false);
                }
                /* Now at `(` with prev_can_precede_arrow == true -> fall through to `(` arrow handler! */
                goto check_arrow_paren;
              }
            }
          }
        }
        restore_mark(p, m);
        if (p->jsx && p->lb) {
          const uint32_t jsx_start = p->tok.start;
          if (!lb_flush_to(p, jsx_start)) return false;
          /* The multi-child patch consumes the padding in the helper placeholder. */
          if (jsx_start && is_id_cont(source[jsx_start - 1]) && !lb_puts(p, " ")) return false;
          if (!parse_and_lower_jsx(p, p->lb, jsx_depth)) return false;
          if (p->lb->check_only && jsx_depth == 0) {
            if (p->lb->jsx_span_count == p->lb->jsx_span_cap) {
              const uint32_t next_cap = p->lb->jsx_span_cap ? p->lb->jsx_span_cap * 2U : 32U;
              uint32_t *next = realloc(p->lb->jsx_spans, (size_t)next_cap * 2U * sizeof(uint32_t));
              if (!next) return false;
              p->lb->jsx_spans = next;
              p->lb->jsx_span_cap = next_cap;
            }
            p->lb->jsx_spans[p->lb->jsx_span_count * 2U] = jsx_start;
            p->lb->jsx_spans[p->lb->jsx_span_count * 2U + 1U] = p->pos;
            p->lb->jsx_span_count++;
          }
          p->flushed = p->pos;
          p->has_runtime_stmt = true;
          prev_kind = TOK_PUNC;
          prev_ch = ')';
          prev_kw = KW_NONE;
          prev_can_precede_arrow = false;
          p->allow_regex = false;
          stmt_start = false;
          if (!next_tok(p)) return false;
          continue;
        }
        if (!p->jsx) {
          /* Angle-bracket type assertion `<T>expr` in non-JSX `.ts` files (same-line operand only to preserve ASI). */
          const uint32_t cast_start = p->tok.start;
          if (next_tok(p) && parse_type(p, 0) && tok_is_punc(p, '>')) {
            const uint32_t cast_end = p->tok.end;
            if (!next_tok(p)) return false;
            if (!p->tok.had_nl) {
              if (memchr(source + cast_start, '\n', cast_end - cast_start) || memchr(source + cast_start, '\r', cast_end - cast_start)) {
                /* The same line break as in a multiline `<T>(...) =>` above. */
                if (!p->lb || p->lb->record_runs) return false;
                if (!lb_flush_to(p, cast_start) || !lb_puts(p, " ")) return false;
                p->flushed = cast_end;
              } else {
                blank_span(p, cast_start, cast_end, false);
              }
              continue;
            }
          }
          restore_mark(p, m);
        }
        return false;
      }
      /* In JavaScript `a < b > (c)` and `a < b >\n[0]` are comparisons whatever follows. */
      if (p->ts && (prev_kind == TOK_ID || (prev_kind == TOK_PUNC && (prev_ch == ')' || prev_ch == ']')))) {
        fs_mark_t m = save_mark(p);
        if (parse_type_args(p, 0)) {
          if (tok_is_punc(p, '(') || p->tok.kind == TOK_TPL_FULL || p->tok.kind == TOK_TPL_HEAD) {
            /* Decline multiline `f<T>\n(1)` to Pulse */
            if (p->tok.had_nl) return false;
            bool unambiguous = (paren_depth == 0 || !memchr(source + m.tok.start, ',', p->prev_end - m.tok.start));
            if (!unambiguous && tok_is_punc(p, '(')) {
              /* `new Map<K, V>()` / `f<K, V>()` with empty `()`, OR callback arrow `callback<A, B>((x) => ...)` */
              fs_mark_t m_empty = save_mark(p);
              if (next_tok(p)) {
                if (tok_is_punc(p, ')')) {
                  unambiguous = true;
                } else {
                  uint32_t steps = 0, ad = 1;
                  while (steps++ < 32 && ad > 0 && p->tok.kind != TOK_EOF) {
                    if (p->tok.kind == TOK_ARROW) { unambiguous = true; break; }
                    if (tok_is_punc(p, '(')) ad++;
                    else if (tok_is_punc(p, ')')) ad--;
                    if (!next_tok(p)) break;
                  }
                }
              }
              restore_mark(p, m_empty);
            }
            if (unambiguous) {
              blank_span(p, m.tok.start, p->prev_end, false);
              continue;
            }
            return false;
          }
          /* TS 4.7+ instantiation expression `expr<T>`: the next token tells it from the comparison `a < b > c` */
          const bool in_subst = p->tpl_depth > 0 && p->depth == p->tpl_brace_depth[p->tpl_depth - 1];
          const bool in_jsx_expr = stop_on_close_brace && p->depth == entry_depth;
          const bool nl_ends = p->tok.had_nl && paren_depth == 0 && bracket_depth == 0 && ternary_depth == 0 &&
                               !in_subst && !in_jsx_expr;
          const uint8_t follow = fs_inst_follow(p->tok.kind, p->tok.ch, p->tok.kw, p->tok.had_nl, nl_ends,
                                                p->tok.start == p->prev_end);
          if (follow != FS_INST_COMPARE) {
            blank_span(p, m.tok.start, p->prev_end, false);
            if (follow == FS_INST_ASI) {
              stmt_start = true;
              prev_kind = TOK_PUNC;
              prev_ch = ';';
            }
            continue;
          }
        }
        restore_mark(p, m);
      }
    }

check_arrow_paren:
    /* Typed arrow function `(...): Type =>` or `(a: T) =>` */
    if (tok_is_punc(p, '(') && prev_can_precede_arrow) {
      fs_mark_t m = save_mark(p);
      uint32_t d = 1;
      uint32_t bd = 0;
      uint32_t lookahead_steps = 0;
      bool has_ts_param = false;
      bool plausible_params = true;
      bool in_default = false;
      if (!next_tok(p)) return false;
      if (!tok_is_punc(p, ')') && p->tok.kind != TOK_ID && p->tok.kind != TOK_DOTDOTDOT &&
          !tok_is_punc(p, '{') && !tok_is_punc(p, '[')) {
        plausible_params = false;
      }
      while (plausible_params && d > 0 && p->tok.kind != TOK_EOF) {
        if (++lookahead_steps > 256 || d > 8 || p->tok.kind == TOK_TPL_HEAD) { plausible_params = false; break; }
        if (tok_is_punc(p, '(')) d++;
        else if (tok_is_punc(p, ')')) d--;
        else if (d == 1) {
          if (tok_is_punc(p, '{')) bd++;
          else if (tok_is_punc(p, '}') && bd > 0) bd--;
          else if (bd == 0 && tok_is_punc(p, ';')) { plausible_params = false; break; }
          else if (bd == 0 && tok_is_punc(p, ',')) { in_default = false; }
          else if (bd == 0 && tok_is_punc(p, '=')) { in_default = true; }
          else if (bd == 0 && !in_default && (tok_is_punc(p, ':') || tok_is_punc(p, '?'))) { has_ts_param = true; }
          else if (bd == 0 && !in_default && !has_ts_param &&
                   (p->tok.kind == TOK_OP2 || tok_is_punc(p, '+') || tok_is_punc(p, '-') ||
                    tok_is_punc(p, '*') || tok_is_punc(p, '/') || tok_is_punc(p, '<') ||
                    tok_is_punc(p, '>') || tok_is_punc(p, '&') || tok_is_punc(p, '|'))) {
            /* Binary expression like `(a + b)` is not an arrow parameter list */
            plausible_params = false;
            break;
          }
        }
        if (d > 0 && !next_tok(p)) return false;
      }
      if (plausible_params && d == 0 && next_tok(p)) {
        if (p->tok.kind == TOK_ARROW && has_ts_param) {
          restore_mark(p, m);
          if (!parse_runtime_params(p, false, NULL, NULL)) return false;
          if (p->tok.kind != TOK_ARROW) return false;
          prev_kind = TOK_ARROW;
          prev_ch = '=';
          prev_can_precede_arrow = true;
          if (!next_tok(p)) return false;
          stmt_start = false;
          continue;
        }
        if (tok_is_punc(p, ':')) {
          fs_mark_t m2 = save_mark(p);
          if (next_tok(p) && parse_return_type(p, 0) && p->tok.kind == TOK_ARROW) {
            restore_mark(p, m);
            if (!parse_runtime_params(p, false, NULL, NULL)) return false;
            if (!tok_is_punc(p, ':')) return false;
            const uint32_t rt_start = p->tok.start;
            if (!next_tok(p) || !parse_return_type(p, 0)) return false;
            if (memchr(source + rt_start, '\n', p->prev_end - rt_start) ||
                memchr(source + rt_start, '\r', p->prev_end - rt_start)) {
              /* JS forbids LineTerminator between `)` and `=>`: collapse multiline arrow return type via lowering buffer. */
              if (!p->lb || p->lb->record_runs) return false;
              if (!lb_flush_to(p, rt_start) || !lb_puts(p, " ")) return false;
              p->flushed = p->prev_end;
            } else {
              blank_span(p, rt_start, p->prev_end, false);
            }
            if (p->tok.kind != TOK_ARROW) return false;
            prev_kind = TOK_ARROW;
            prev_ch = '=';
            prev_can_precede_arrow = true;
            if (!next_tok(p)) return false;
            stmt_start = false;
            continue;
          }
          restore_mark(p, m2);
        }
      }
      restore_mark(p, m);
    }

    /* `for (const/let/var x: T = ..., y: U; ...)` declaration inside `for (...)` header */
    if (!stmt_start && paren_depth > 0 && paren_depth <= 32 &&
        ((paren_for_hdr_mask >> (paren_depth - 1)) & 1U) &&
        prev_kind == TOK_PUNC && prev_ch == '(' &&
        (p->tok.kw == KW_CONST || p->tok.kw == KW_LET || p->tok.kw == KW_VAR)) {
      goto handle_var_decl;
    }

    /* Multi-declarator continuation (`let a = 1, b: Task[] = [], c: T | null = null;` and `for (let a = 0, b: number; ...)`) */
    if (tok_is_punc(p, ',') && bracket_depth == 0 && ternary_depth == 0 &&
        ((paren_depth == 0 && p->depth < 64 && (var_decl_mask & (1ULL << p->depth))) ||
         (paren_depth > 0 && paren_depth <= 32 && ((paren_var_decl_mask >> (paren_depth - 1)) & 1U)))) {
      if (!next_tok(p)) return false;
      while (p->tok.kind == TOK_ID) {
        if (!next_tok(p)) return false;
        if (tok_is_punc(p, '!') || tok_is_punc(p, ':')) {
          const uint32_t ann_start = p->tok.start;
          if (tok_is_punc(p, '!')) {
            if (!next_tok(p) || !tok_is_punc(p, ':')) return false;
          }
          if (!next_tok(p) || !parse_type(p, 0)) return false;
          blank_span(p, ann_start, p->prev_end, false);
        }
        if (tok_is_punc(p, ',')) {
          if (!next_tok(p)) return false;
          continue;
        }
        break;
      }
      prev_kind = TOK_ID;
      prev_ch = 'v';
      prev_can_precede_arrow = false;
      stmt_start = false;
      continue;
    }

    /* Track delimiters & statement boundaries */
    if (p->tok.kind == TOK_PUNC) {
      switch (p->tok.ch) {
        case '{':
          if (p->depth >= 64) return false;
          scope_ns_exp_start[p->depth] = 0;
          scope_paren[p->depth] = paren_depth; scope_bracket[p->depth] = bracket_depth; scope_ternary[p->depth] = ternary_depth; scope_paren_hdr[p->depth] = paren_stmt_hdr_mask;
          paren_depth = 0; bracket_depth = 0; ternary_depth = 0; paren_stmt_hdr_mask = 0;
          scope_ns_exp_len[p->depth] = 0;
          scope_kind[p->depth++] = SCOPE_BLOCK;
          stmt_start = true;
          break;
        case '}':
          if (p->depth == 0 || paren_depth != 0 || bracket_depth != 0) return false;
          p->depth--;
          paren_depth = scope_paren[p->depth];
          bracket_depth = scope_bracket[p->depth];
          ternary_depth = scope_ternary[p->depth];
          paren_stmt_hdr_mask = scope_paren_hdr[p->depth];
          if (scope_kind[p->depth] == SCOPE_NAMESPACE) {
            if (sc->ns_depth == 0) return false;
            const fs_ns_t closed = ns_stack[--sc->ns_depth];
            /* Discard this speculative lowering, including its module markers. */
            if (!closed.has_value) {
              if (!closed.top_export) return false;
              p->lb->len = closed.output_start;
              p->lb->run_count = closed.run_start;
              p->has_runtime_mod = closed.prior_module;
              p->has_runtime_stmt = closed.prior_statement;
              p->erased_any_stmt = true;
              p->flushed = closed.export_start;
              blank_span(p, closed.export_start, p->tok.end, closed.need_separator);
              stmt_start = true;
              break;
            }
            /* Check the whole body, including declarations consumed by subparsers.
               A hoisted binding can replace the IIFE parameter before the first export. */
            for (uint32_t k = closed.name_start + closed.name_len; k < p->tok.start;) {
              if (!is_id_cont(source[k])) { k++; continue; }
              const uint32_t start = k++;
              while (k < p->tok.start && is_id_cont(source[k])) k++;
              if (k - start != closed.name_len ||
                  memcmp(source + start, source + closed.name_start, closed.name_len)) continue;
              /* A parser-erased <Name> assertion cannot bind the IIFE parameter. */
              if (!p->jsx && p->edited && source[start - 1] == '<' && source[k] == '>' &&
                  p->out[start - 1] == ' ' && p->out[start] == ' ' && p->out[k] == ' ') continue;
              return false;
            }
            if (!lb_flush_to(p, p->tok.start)) return false;
            if (!lb_puts(p, "\n})(")) return false;
            if (closed.is_export) {
              if (!lb_append(p, source + closed.name_start, closed.name_len) || !lb_puts(p, " = ") ||
                  !lb_append(p, source + closed.outer_start, closed.outer_len) || !lb_puts(p, ".") ||
                  !lb_append(p, source + closed.name_start, closed.name_len) || !lb_puts(p, " || (") ||
                  !lb_append(p, source + closed.outer_start, closed.outer_len) || !lb_puts(p, ".") ||
                  !lb_append(p, source + closed.name_start, closed.name_len) || !lb_puts(p, " = {}));")) return false;
            } else {
              if (!lb_append(p, source + closed.name_start, closed.name_len) || !lb_puts(p, " || (") ||
                  !lb_append(p, source + closed.name_start, closed.name_len) || !lb_puts(p, " = {}));")) return false;
            }
            p->flushed = p->tok.end;
          } else if (scope_ns_exp_len[p->depth] > 0 && sc->ns_depth > 0) {
            const fs_ns_t *cur_ns = &ns_stack[sc->ns_depth - 1];
            if (!lb_flush_to(p, p->tok.end)) return false;
            if (!lb_puts(p, "\n") || !lb_append(p, source + cur_ns->name_start, cur_ns->name_len) ||
                !lb_puts(p, ".") || !lb_append(p, source + scope_ns_exp_start[p->depth], scope_ns_exp_len[p->depth]) ||
                !lb_puts(p, " = ") || !lb_append(p, source + scope_ns_exp_start[p->depth], scope_ns_exp_len[p->depth]) ||
                !lb_puts(p, ";")) return false;
          }
          stmt_start = (paren_depth == 0 && bracket_depth == 0 && ternary_depth == 0);
          break;
        case '(':
          if (paren_depth < 32) {
            paren_var_decl_mask &= ~(1U << paren_depth);
            paren_for_hdr_mask &= ~(1U << paren_depth);
            if (prev_kw == KW_IF || prev_kw == KW_WHILE || prev_kw == KW_FOR || prev_kw == KW_WITH || for_hdr_pending) {
              paren_stmt_hdr_mask |= (1U << paren_depth);
              if (prev_kw == KW_FOR || for_hdr_pending) paren_for_hdr_mask |= (1U << paren_depth);
            } else {
              paren_stmt_hdr_mask &= ~(1U << paren_depth);
            }
          }
          for_hdr_pending = false;
          paren_depth++;
          element_from = p->tok.end;
          stmt_start = false;
          break;
        case ')':
          if (paren_depth == 0) return false;
          paren_depth--;
          if (paren_depth < 32) {
            paren_var_decl_mask &= ~(1U << paren_depth);
            paren_for_hdr_mask &= ~(1U << paren_depth);
            if ((paren_stmt_hdr_mask >> paren_depth) & 1U) {
              /* After `if (...)` / `while (...)` / `for (...)` / `with (...)`, `/` begins a regex literal,
               * but do NOT set `stmt_start = true` so `if (true) type T = string;` cannot be erased. */
              p->allow_regex = true;
            }
          }
          stmt_start = false;
          break;
        case '[': bracket_depth++; element_from = p->tok.end; stmt_start = false; break;
        case ',': element_from = p->tok.end; stmt_start = false; break;
        case ']': if (bracket_depth == 0) return false; bracket_depth--; stmt_start = false; break;
        case '?': ternary_depth++; stmt_start = false; break;
        case ':':
          if (ternary_depth > 0) { ternary_depth--; stmt_start = false; }
          else if (in_case && paren_depth == 0 && bracket_depth == 0) { in_case = false; stmt_start = true; }
          else { stmt_start = false; }
          break;
        case ';':
          if (paren_depth > 0 && paren_depth <= 32) paren_var_decl_mask &= ~(1U << (paren_depth - 1));
          stmt_start = (paren_depth == 0 && bracket_depth == 0 && ternary_depth == 0);
          break;
        default: stmt_start = false; break;
      }
    } else {
      stmt_start = false;
    }

    const bool after_dot = (prev_kind == TOK_PUNC && prev_ch == '.');
    prev_kind = p->tok.kind;
    prev_ch = p->tok.ch;
    prev_kw = after_dot ? KW_NONE : p->tok.kw;
    prev_can_precede_arrow = after_dot ? false : (p->allow_regex || p->tok.kw == KW_ASYNC);
    if (after_dot) p->allow_regex = false;
    if (!next_tok(p)) return false;

    /* ASI newline at statement level can start a new statement (or next class member) */
    if (!stmt_start && p->tok.had_nl && paren_depth == 0 && bracket_depth == 0 && ternary_depth == 0 &&
        (prev_kind == TOK_ID || prev_kind == TOK_NUM || prev_kind == TOK_STR || prev_kind == TOK_TPL_FULL ||
         prev_kind == TOK_REGEX ||
         (prev_kind == TOK_PUNC && (prev_ch == ')' || prev_ch == ']' || prev_ch == '}')) ||
         (prev_kind == TOK_OP2 && (prev_ch == 'P' || prev_ch == 'M')))) {
      if (p->depth > 0 && p->depth <= 64 && scope_kind[p->depth - 1] == SCOPE_CLASS) {
        /* A binary operator continues the value of a field */
        stmt_start = (prev_kind == TOK_PUNC && prev_ch == '}') ||
          (!tok_is_punc(p, '*') && p->tok.kw != KW_IN && p->tok.kw != KW_INSTANCEOF);
      } else if (kw_asi_stmt_start[p->tok.kw]) {
        stmt_start = true;
      }
    }
next_iter:;
  }

  if (stop_on_close_brace) return false; /* Unclosed JSX expression container */
  if (p->failed || p->depth != 0 || paren_depth != 0 || bracket_depth != 0 || p->tpl_depth != 0 ||
      has_pending_export || pending_ns_export || sc->ns_depth != 0) return false;
  return true;
}

/* Whole-input UTF-8 check. Lowering paths drop or rewrite source ranges without going through
 * blank_span, so rejecting malformed UTF-8 once here keeps every fast-strip mode consistent;
 * pure-ASCII 8-byte words are skipped without decoding. */
static bool fs_valid_utf8(_array const uint8_t *src, uint32_t size)
  _requires(src._length == size)
  _ensures(size == 0U ==> return)
{
  uint32_t i = 0;
  while (i < size)
    _invariant(_live(i))
    _invariant(i <= size)
    _decreases(size - i)
  {
#ifndef C2PULSE
    while (size - i >= 8U) {
      uint64_t word;
      memcpy(&word, src + i, sizeof(word));
      if (word & 0x8080808080808080ULL) break;
      i += 8U;
    }
    if (i >= size) break;
#endif
    if (src[i] < 0x80U) { i++; continue; }
    const size_t width = tmt_utf8_step(src, size, i);
    if (width == 0) return false;
    i += (uint32_t)width;
  }
  return true;
}

static char *fast_strip_entry(const uint8_t *source, uint32_t size, uint32_t first_at, bool esm, bool ts, bool jsx,
  char *out_buf, size_t *out_len, bool *edited, fs_lower_buf_t *lower_buf)
{
  *edited = false;
  if (!source || !size || !out_buf) return NULL;
  if (jsx && !lower_buf) return NULL;
  if (!fs_valid_utf8(source, size)) return NULL;

  static _Thread_local fs_lower_buf_t jsx_key_scratch = {0};
  static _Thread_local fs_scopes_t scopes;
  scopes.ns_depth = 0;
  scopes.top_lowered_count = 0;
  scopes.top_mergeable_count = 0;
  scopes.imp_spec_count = 0;
  scopes.top_decl_count = 0;

  const size_t head_pad = jsx ? 96 : 0;
  if (lower_buf) {
    lower_buf->len = 0;
    lower_buf->run_count = 0;
    lower_buf->type_only = false;
    lower_buf->failed = false;
    lower_buf->assertion_operator = false;
    lower_buf->jsx_span_count = 0;
    if (head_pad) {
      if (!buf_reserve(lower_buf, size, head_pad)) return NULL;
      lower_buf->len = head_pad;
    }
  }
  if (jsx) {
    jsx_key_scratch.len = 0;
    jsx_key_scratch.run_count = 0;
    jsx_key_scratch.record_runs = lower_buf ? lower_buf->record_runs : false;
    jsx_key_scratch.failed = false;
  }

  /* In JSX mode, decline if leading comments contain any @jsx pragma (e.g. @jsxImportSource, @jsxRuntime). */
  if (jsx && first_at > 4) {
    for (uint32_t ci = 0; ci + 4 <= first_at; ci++) {
      if (source[ci] == '@' &&
          (source[ci + 1] | 32) == 'j' &&
          (source[ci + 2] | 32) == 's' &&
          (source[ci + 3] | 32) == 'x') {
        return NULL;
      }
    }
  }

  bool has_jsx_tag = false;
  if (jsx && size <= 65536) {
    for (uint32_t ki = 0; ki + 1 < size; ki++) {
      const uint8_t *found = memchr(source + ki, '/', size - ki - 1);
      if (!found) break;
      ki = (uint32_t)(found - source);
      if (source[ki + 1] == '>' || (ki > 0 && source[ki - 1] == '<')) {
        has_jsx_tag = true;
        break;
      }
    }
  }

  fs_t p = {
    .src = source,
    .size = size,
    .pos = first_at <= size ? first_at : 0U,
    .out = out_buf,
    .lb = lower_buf,
    .jsx_key_scratch = jsx ? &jsx_key_scratch : NULL,
    .sc = &scopes,
    .flushed = 0,
    .lowering = false,
    .ts = ts,
    .jsx = jsx,
    .has_jsx_tag = has_jsx_tag,
    .jsx_helpers = 0,
    .edited = false,
    .failed = false,
    .allow_regex = true,
    .has_runtime_mod = false,
    .erased_any_stmt = false,
    .has_runtime_stmt = false,
    .depth = 0,
    .type_obj_depth = 0,
    .tpl_depth = 0,
  };

  if (!next_tok(&p)) { if (lower_buf) lower_buf->error_pos = p.pos <= size ? p.pos : size; return NULL; }
  if (p.tok.kind == TOK_EOF) return NULL;
  /* Decline leading directive prologues in JSX mode so import injection never precedes `'use client'`/`'use strict'` */
  if (jsx && p.tok.kind == TOK_STR && !lower_buf->check_only) return NULL;

  init_enum_qualifiers(&scopes.enum_qualifier_refs);
  init_enum_qualifiers(&scopes.nested_enum_bindings);
  /* Check actual declarations only after parsing, including forward enum references. */
  const bool parsed = fast_strip_body(&p, esm, false, 0, 0, 0) && !matches_declared_enum_qualifier(&p);
  free_enum_qualifiers(&scopes.enum_qualifier_refs);
  free_enum_qualifiers(&scopes.nested_enum_bindings);
  if (!parsed || p.erasure_failed) {
    if (lower_buf) lower_buf->error_pos = p.tok.start <= size ? p.tok.start : (p.pos <= size ? p.pos : size);
    return NULL;
  }
  if (!esm && !p.has_runtime_mod) return NULL;
  if (!p.has_runtime_stmt) {
    /* Type-only `.mts` module: emit `export {};\n` directly when comment-free;
     * when comments are present and `lower_buf` is provided, keep the comment-preserving buffer + `\nexport {};\n`
     * and signal `lower_buf->type_only = true` so mapped callers emit an empty source map. */
    if (!esm || !p.erased_any_stmt) return NULL;
    if (lower_buf) lower_buf->type_only = true;
    if (!memchr(source, '/', size)) {
      static const char marker[] = "export {};\n";
      memcpy(p.out, marker, sizeof(marker) - 1);
      *out_len = sizeof(marker) - 1;
      *edited = true;
      return p.out;
    }
    if (!lower_buf) return NULL;
    static const char marker[] = "\nexport {};\n";
    ensure_out(&p);
    memcpy(p.out + size, marker, sizeof(marker) - 1);
    *out_len = (size_t)size + sizeof(marker) - 1;
    *edited = true;
    return p.out;
  }

  if (p.lowering) {
    if (!lb_flush_to(&p, size)) return NULL;
    if (esm && !p.has_runtime_mod) {
      if (!lb_puts(&p, "\nexport {};\n")) return NULL;
    }
    size_t start_off = head_pad;
    if (jsx && p.jsx_helpers) {
      char imp[96];
      size_t ilen = 0;
      memcpy(imp + ilen, "import {", 8); ilen += 8;
      bool first_h = true;
      if (p.jsx_helpers & FS_JSX_ONE) {
        memcpy(imp + ilen, " jsx as _jsx", 12); ilen += 12;
        first_h = false;
      }
      if (p.jsx_helpers & FS_JSX_MANY) {
        if (!first_h) imp[ilen++] = ',';
        memcpy(imp + ilen, " jsxs as _jsxs", 14); ilen += 14;
        first_h = false;
      }
      if (p.jsx_helpers & FS_JSX_FRAG) {
        if (!first_h) imp[ilen++] = ',';
        memcpy(imp + ilen, " Fragment as _Fragment", 22); ilen += 22;
      }
      memcpy(imp + ilen, " } from \"react/jsx-runtime\";\n", 29); ilen += 29;
      start_off = head_pad - ilen;
      memcpy(p.lb->data + start_off, imp, ilen);
    }
    if (start_off > 0 && p.lb->record_runs) {
      for (uint32_t ri = 0; ri < p.lb->run_count; ri++) {
        p.lb->runs[ri].out -= (uint32_t)start_off;
      }
    }
    *out_len = p.lb->len - start_off;
    *edited = true;
    return p.lb->data + start_off;
  }

  size_t len = size;
  if (esm && !p.has_runtime_mod) {
    if (!p.erased_any_stmt) return NULL;
    static const char marker[] = "\nexport {};\n";
    ensure_out(&p);
    memcpy(p.out + len, marker, sizeof(marker) - 1);
    len += sizeof(marker) - 1;
  }

  *out_len = len;
  *edited = p.edited;
  return p.edited ? p.out : (char *)source;
}

char *tmt_fast_strip_module_ex(const uint8_t *source, uint32_t size, uint32_t first_at, bool esm,
  char *out_buf, size_t *out_len, bool *edited, fs_lower_buf_t *lower_buf)
{
  return fast_strip_entry(source, size, first_at, esm, true, false, out_buf, out_len, edited, lower_buf);
}

char *tmt_fast_strip_tsx(const uint8_t *source, uint32_t size, uint32_t first_at, bool ts,
  char *out_buf, size_t *out_len, bool *edited, fs_lower_buf_t *lower_buf)
{
  /* A file that is only checked may hold nothing but types, which the ES module reading accepts. */
  return fast_strip_entry(source, size, first_at, lower_buf && lower_buf->check_only, ts, true, out_buf, out_len, edited, lower_buf);
}

char *tmt_fast_strip_module(const uint8_t *source, uint32_t size, uint32_t first_at, bool esm,
  char *out_buf, size_t *out_len, bool *edited)
{
  return fast_strip_entry(source, size, first_at, esm, true, false, out_buf, out_len, edited, NULL);
}
