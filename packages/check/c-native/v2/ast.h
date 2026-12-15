#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef enum {
#define V2_KIND(name) K##name,
#include "kinds.h"
#undef V2_KIND
} V2AstKind;

/* Byte spans include leading trivia and exclude a leading UTF-8 BOM.
   Children occupy a contiguous slice of the edge array. The root has no parent. */
typedef struct {
  uint32_t pos, end;
  uint32_t parent;
  uint32_t first_child;
  uint32_t child_count;
  uint16_t kind, flags;
} V2AstNode;
_Static_assert(sizeof(V2AstNode) == 24, "Invalid AST snapshot layout");

typedef struct {
  uint32_t start, length;
} V2Atom;
typedef struct {
  V2AstNode *nodes;
  uint32_t *children;
  /* High NodeFlags bits and spelling slices indexed by node. */
  uint16_t *high_flags;
  V2Atom *atoms;
  uint32_t nodes_len, children_len, root, diag_len, error_offset;
} V2Ast;

typedef enum { V2Code, V2Template, V2Tag, V2Text } V2Mode;
typedef struct {
  const char *s;
  uint32_t size, pos, start, end;
  V2AstKind kind;
  bool newline, doc, invalid;
  uint8_t modes[192], level;
} V2LexerState;
void v2_next(V2LexerState *);
void v2_regex(V2LexerState *);
void v2_template(V2LexerState *);
void v2_greater(V2LexerState *);
uint32_t v2_utf16(const char *, uint32_t);
const char *v2_kind_name(V2AstKind);
/* Nodes use postorder indexes. Atom slices refer to the BOM-stripped source.
   Call v2_free_ast after both success and failure. */
bool v2_parse(V2Ast *, const char *, size_t, bool, bool);
void v2_free_ast(V2Ast *);
