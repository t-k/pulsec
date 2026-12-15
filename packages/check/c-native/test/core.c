#include "../check.h"
#include "stmt-check.h"
#include <assert.h>
#include <stdio.h>

#include "../v2/diag.h"
#include "../v2/ast.h"
#include <stdlib.h>

static void diagnostic_bytes(void) {
  V2DiagChild leaf = {.message = "leaf"};
  V2DiagChild children[] = {{"first", &leaf, 1}, {"second", NULL, 0}};
  V2DiagRelated note = {.category = V2_CAT_MESSAGE, .message = "note"};
  V2DiagRelated related[] = {
      {.category = V2_CAT_WARNING, .message = "warn", .related = &note, .related_count = 1},
      {.category = V2_CAT_SUGGESTION, .message = "fix", .rule = "hint"}};
  V2Diag d = {.file_name = "a.ts", .line = 1, .column = 10, .code = 2322, .category = V2_CAT_ERROR,
              .message = "a < b & \"c\"", .children = children, .child_count = 2, .related = related, .related_count = 2};
  char *buf = NULL;
  size_t size = 0;
  FILE *out = open_memstream(&buf, &size);
  assert(out);
  v2_emit_diag_json(out, &d);
  assert(fclose(out) == 0);
  assert(eq(buf, "{\"fileName\":\"a.ts\",\"line\":1,\"column\":10,\"code\":2322,\"category\":\"error\","
                 "\"message\":\"a \\u003c b \\u0026 \\\"c\\\"\\n  first\\n    leaf\\n  second\","
                 "\"related\":[{\"category\":\"warning\",\"message\":\"warn\",\"related\":[{\"category\":\"message\","
                 "\"message\":\"note\"}]},{\"ruleId\":\"hint\",\"category\":\"suggestion\",\"message\":\"fix\"}]}"));
  free(buf);
  out = open_memstream(&buf, &size);
  assert(out);
  v2_emit_diag_text(out, &d);
  assert(fclose(out) == 0);
  assert(eq(buf, "a.ts:1:10 TS2322  a < b & \"c\"\n  first\n    leaf\n  second\n"));
  free(buf);
}

static void ast_invariants(void) {
  const char source[] = "a < b > c; (a + b); const x = f<A<B>>(v);";
  V2Ast tree;
  assert(v2_parse(&tree, source, sizeof(source) - 1, false, false));
  assert(tree.nodes_len == tree.children_len + 1);
  assert(tree.root == tree.nodes_len - 1);
  assert(tree.nodes[tree.root].parent == UINT32_MAX);
  uint32_t edges = 0;
  for (uint32_t i = 0; i < tree.nodes_len; i++) {
    V2AstNode node = tree.nodes[i];
    assert(node.first_child == edges);
    assert(node.kind != KParameter);
    assert(node.pos <= node.end && node.end < sizeof(source));
    assert(tree.atoms[i].start + tree.atoms[i].length <= node.end);
    for (uint32_t j = 0; j < node.child_count; j++) {
      uint32_t child = tree.children[edges++];
      assert(child < i && tree.nodes[child].parent == i);
    }
  }
  assert(edges == tree.children_len);
  v2_free_ast(&tree);
  assert(v2_utf16("aπ😀", 7) == 4);
}

int main(void) {
  ast_invariants();
  diagnostic_bytes();
  Module m = {.source = "/* 😀 */ const foo = [foo];"};
  m.size = strlen(m.source);
  parse(&m, false);
  assert(!m.syntax_error);
  assert(m.tokens->column == 10);
  Token *id = m.tokens->next;
  assert(eq(id->text, "foo") && id->text == id->next->next->child->text);
  release(&m.arena);
  assert(!pulsec_check_stmt_caps(0, 1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 1, 0, 0, 1, 0));
  char *cases[] = {"const v: string = 42;", "const v: number = 42;", "const v = missing;", "Promise.reject(1);"};
  for (int i = 0; i < 4; i++) {
    Module file = {.source = cases[i], .size = strlen(cases[i])};
    Project p = {.lint = i == 3, .floating = i == 3};
    parse(&file, p.lint);
    legacy_check_module(&p, &file);
    assert(!file.syntax_error);
    assert(file.unsupported == (i == 2));
    assert((file.reports != NULL) == (i == 0 || i == 3));
    if (i == 0)
      assert(file.reports->code == 2322);
    if (i == 3)
      assert(eq(file.reports->rule, "no-floating-promises"));
    release(&file.arena);
  }
  Module jsx = {.tsx = true, .source = "const ui = <><x a={first}>😀{second}</x></>;\nnext;"};
  jsx.size = strlen(jsx.source);
  parse(&jsx, true);
  assert(!jsx.syntax_error && !jsx.unsupported);
  Token *node = jsx.tokens->next->next->next;
  assert(node->kind == JSX && node->parts && node->parts->next);
  assert(eq(node->parts->child->text, "first"));
  assert(eq(node->parts->next->child->text, "second"));
  assert(node->parts->next->child->column == 30);
  assert(!node->parts->next->next && node->next->next->line == 2);
  release(&jsx.arena);
  Module mismatch = {.tsx = true, .source = "const ui = <outer><x /></other>;"};
  mismatch.size = strlen(mismatch.source);
  parse(&mismatch, true);
  assert(mismatch.syntax_error);
  release(&mismatch.arena);
  char *boundary[] = {"const ui = <tag></tag>", "const ui = <tag></tag", "const ui = <tag></ta"};
  for (int i = 0; i < 3; i++) {
    Module file = {.tsx = true, .source = boundary[i], .size = strlen(boundary[i])};
    parse(&file, true);
    assert(file.syntax_error == (i != 0));
    release(&file.arena);
  }
  puts("core ok");
}
