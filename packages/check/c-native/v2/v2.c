#include "v2.h"
#include "ast.h"
#include "../json.h"
#include <stdio.h>
#include <stdlib.h>

static V2TypeKind check_module(const Module *m) {
  /* No module has a complete lowering yet, including empty declarations. */
  V2Ast ast;
  v2_parse(&ast, m->source, m->size, m->tsx, m->declaration);
  v2_free_ast(&ast);
  return TYPE_POISON;
}

void v2_run_project(Project *p) {
  for (size_t i = 0; i < p->count; i++) {
    Module *m = p->files[i];
    if (check_module(m) == TYPE_POISON)
      m->unsupported = true;
  }
}

typedef struct {
  uint32_t node, parent;
} Entry;
static bool dump(const V2Ast *a) {
  Entry *stack = malloc(sizeof *stack * a->nodes_len);
  if (!stack)
    return false;
  uint32_t top = 0, i = 0;
  stack[top++] = (Entry){a->root, UINT32_MAX};
  while (top) {
    Entry e = stack[--top];
    V2AstNode n = a->nodes[e.node];
    uint32_t f = n.flags | ((uint32_t)a->high_flags[e.node] << 16);
    printf("%s{\"i\":%u,\"p\":%d,\"k\":\"%s\",\"pos\":%u,\"end\":%u", i ? "," : "", i, (int)e.parent,
           v2_kind_name(n.kind), n.pos, n.end);
    if (f)
      printf(",\"f\":%u", f);
    putchar('}');
    for (uint32_t j = n.child_count; j; j--)
      stack[top++] = (Entry){a->children[n.first_child + j - 1], i};
    i++;
  }
  free(stack);
  return true;
}
int v2_dump_ast(Project *p) {
  int status = 0;
  putchar('[');
  for (size_t i = 0; i < p->count; i++) {
    Module *m = p->files[i];
    V2Ast a;
    if (i)
      putchar(',');
    fputs("{\"fileName\":\"", stdout);
    json_fragment(stdout, m->path, false);
    fputs("\",\"nodes\":[", stdout);
    if (!v2_parse(&a, m->source, m->size, m->tsx, m->declaration)) {
      fprintf(stderr, "%s:%u: %u parse errors near %.50s\n", m->path, a.error_offset, a.diag_len,
              m->source ? m->source + a.error_offset : "");
      status = 2;
    } else if (!dump(&a))
      status = 2;
    fputs("]}", stdout);
    v2_free_ast(&a);
  }
  puts("]");
  return status;
}
