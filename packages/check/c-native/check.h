#pragma once
#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include <string.h>
#include "pal.h"

typedef struct Chunk Chunk;
typedef struct {
  Chunk *head;
} Arena;
void *alloc_zero(Arena *, size_t);
void release(Arena *);
char *format(Arena *, const char *, ...);
#define NEW(a, T) ((T *)alloc_zero(a, sizeof(T)))
#define PULSEC_EQ_CAT2(a, b) a##b
#define PULSEC_EQ_CAT(a, b) PULSEC_EQ_CAT2(a, b)
#define PULSEC_EQ_IMPL(a, b, cmp, id) (__extension__({ \
  const char *PULSEC_EQ_CAT(_pulsec_eq_a_, id) = (a); \
  const char *PULSEC_EQ_CAT(_pulsec_eq_b_, id) = (b); \
  PULSEC_EQ_CAT(_pulsec_eq_a_, id) == PULSEC_EQ_CAT(_pulsec_eq_b_, id) || \
  (PULSEC_EQ_CAT(_pulsec_eq_a_, id)[0] == PULSEC_EQ_CAT(_pulsec_eq_b_, id)[0] && \
   cmp(PULSEC_EQ_CAT(_pulsec_eq_a_, id), PULSEC_EQ_CAT(_pulsec_eq_b_, id)) == 0); \
}))
#define eq(a, b) PULSEC_EQ_IMPL((a), (b), strcmp, __COUNTER__)

typedef struct Token Token;
struct Token {
  const char *text;
  unsigned start, line, column;
  enum { WORD, NUMBER, STRING, TEMPLATE, REGEX, JSX, SYMBOL, END } kind;
  Token *next, *child, *parts;
  /* 型を見るlintルールが、この候補トークンを判定したか。 */
  bool judged;
};
typedef struct Module Module;
typedef struct Edge Edge;
struct Edge {
  const char *spec;
  Module *target;
  Edge *next;
  bool reexport, reference;
  const char *case_path;
  const char *ambient_pattern;
  unsigned start;
};
typedef struct Report Report;
struct Report {
  Token *at;
  int code;
  const char *rule, *message;
  Report *next;
#ifndef PULSEC_LINT_ONLY
  struct V2Diag *diagnostic;
#endif
};
typedef struct Export Export;
struct Export {
  const char *name;
  Module *target;
  Export *next;
};
typedef struct TokenRef TokenRef;
struct TokenRef {
  Token *token;
  TokenRef *next;
};
enum { TYPE_BUCKETS = 32 };
static inline unsigned type_bucket_n(_array const uint8_t *name, size_t len)
  _requires(name._length == len)
  _ensures(return < TYPE_BUCKETS)
  _ensures(len == 0 ==> return == 0u)
{
  unsigned hash = 0;
  size_t i = 0;
  while (i < len)
    _invariant(i <= len && name._length == len && (i == 0 ==> hash == 0u))
    _decreases(len - i)
  {
    hash = hash * 31u + (unsigned)name[i];
    i++;
  }
  return hash % TYPE_BUCKETS;
}
static inline unsigned type_bucket(const char *name) {
  return type_bucket_n((const uint8_t *)name, strlen(name));
}
typedef struct Directive Directive;
struct Directive {
  Token at;
  unsigned target;
  bool expect, used;
  Directive *next;
};
struct Module {
  const char *path;
  char *source;
  size_t size;
  bool imported;
  bool disallow_import_meta;
  unsigned incoming;
  bool root, tsx, declaration, is_module, syntax_error, unresolved, unsupported;
  const char *unsupported_reason;
  const char *unresolved_spec;
  unsigned unresolved_offset;
  Token *tokens;
  Edge *edges;
  Export *exports, *stars;
  TokenRef *types[TYPE_BUCKETS], *imports, *named_exports, *sites;
  Module *hash_next, *pending_next;
  Report *reports;
  Directive *directives;
  Arena arena;
#ifndef PULSEC_LINT_ONLY
  void *v2_ast;
  bool v2_parsed_ok;
  bool v2_syntax_checked, v2_syntax_declined;
  uint32_t v2_syntax_decline_node;
  const char *v2_syntax_decline_reason;
  void *v2_never_calls;
  /* v2_run_projectが毎回設定し直す。files内の位置と、このファイル自身のソースの行表。 */
  size_t v2_index;
  struct LibraryLines *lines_cache;
#endif
};
typedef struct {
  Arena arena;
  Module **files, *by_path[512], *pending, *pending_tail;
  size_t count, capacity;
  bool lint, debugger, floating, await_thenable, misused_promises, switch_exhaustiveness, unnecessary_condition, typed, loose_null, null_checks_set, json, unsupported_config, skip_lib_check, no_dom, disposable, catch_any, unused_locals, unused_parameters;
  bool strict, property_init, property_init_set;
  bool verbatim, isolated, implicit_returns, implicit_override, consistent_case, no_fallthrough;
  bool no_unchecked_indexed_access, exact_optional_property_types, jsx_preserve;
  bool error_cause, segmenter, object_has_own, bigint_literals, async_iteration, iterator_helpers, erasable, reject_unreachable, reject_labels;
  bool node_path, node_util, node_stream;
  const char *root_dir;
  const char *jsx_factory, *jsx_fragment, *jsx_import_source;
  const char *target, **libs;
  size_t lib_count;
  uint64_t active_libs[2];
  bool check_v2, explicit_types, node_types;
  /* moduleDetection: "force"。宣言ファイル以外は、importやexportがなくてもモジュールになる。 */
  bool force_modules;
  /* declined: compilerOptionsだけで辞退が決まり、ソースを読んでいない。
     keep_sources: 構文木の出力用。辞退する設定でもソースを読む。 */
  bool declined, keep_sources;
  const char *node_index_path, *node_index_source;
  size_t node_index_size;
  const char *node_async_path, *node_async_source;
  size_t node_async_size;
  const char *node_undici_path, *node_undici_source;
  size_t node_undici_size;
  int error;
  const char *message;
  const char *load_error;
  const char *unsupported_reason;
} Project;

bool load_project(Project *, const char *);
Module *augmentation_target(const Project *, Arena *, const Module *, const char *);
void parse(Module *, bool lint);
#ifndef PULSEC_LINT_ONLY
void scan_directives(Module *);
#endif
struct LegacyIR;
void legacy_check_module(Project *p, Module *m, Arena *arena, struct LegacyIR **workspace);
typedef enum { DISCOVER, PARSE, CHECK, V2_PARSE } Phase;
void run_phase(Project *, Phase);
void run(Project *);
int emit(const Project *);

/* Token ranges are half-open. END is a self-linked sentinel. */
Token *type_delimiter(Token *, Token *, const char *);
Token *statement_end(Token *, Token *);
Token *signature_end(Token *, Token *);
