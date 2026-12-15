#include "../check.h"
#include "stmt-check.h"
#include <assert.h>
#include <stdio.h>

int main(void) {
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
    Arena scratch = {0};
    parse(&file, p.lint);
    check_module(&p, &file, &scratch);
    assert(!file.syntax_error);
    assert(file.unsupported == (i == 2));
    assert((file.reports != NULL) == (i == 0 || i == 3));
    if (i == 0)
      assert(file.reports->code == 2322);
    if (i == 3)
      assert(eq(file.reports->rule, "no-floating-promises"));
    release(&scratch);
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
