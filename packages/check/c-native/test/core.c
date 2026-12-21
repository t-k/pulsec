#include "../check.h"
#include "stmt-check.h"
#include <assert.h>
#include <stdio.h>

#include "../v2/diag.h"
#include "../v2/types.h"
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

typedef struct {
  const V2Snapshot *image;
  uint32_t file, count;
} TextComparison;

static bool match_declaration(void *data, V2Binding binding) {
  TextComparison *ctx = data;
  const V2Snapshot *s = ctx->image;
  char *name = strndup(binding.name, binding.length);
  assert(name);
  const V2Symbol *symbol = v2_lookup(s, name);
  free(name);
  assert(symbol);
  for (uint32_t j = symbol->first_decl; j != V2_NONE; j = s->decls[j].next) {
    V2Declaration d = s->decls[j];
    if (d.file == ctx->file && d.node == s->files[d.file].first + binding.node &&
        d.flags == binding.flags && d.spaces == binding.spaces) {
      ctx->count++;
      return true;
    }
  }
  return false;
}

static void check_lib_diagnostic(const V2Snapshot *s) {
  Module module = {.path = "library.ts", .source = "const n: string = 'text'.length;"};
  Module *files[] = {&module};
  Project project = {.strict = true, .files = files, .count = 1};
  assert(v2_activate(s, "es2022", project.active_libs));
  TypeGraph g;
  v2_types_init(&g, &project.arena);
  V2Ast tree;
  V2Exports exports = {0};
  module.size = strlen(module.source);
  assert(v2_parse(&tree, module.source, module.size, false, false));
  assert(v2_check_module(&project, 0, &exports, &g, &tree, s) != TYPE_POISON);
  Report *r = module.reports;
  assert(r && !r->next && r->code == 2322 && r->at->line == 1 && r->at->column == 7);
  assert(eq(r->message, "Type 'number' is not assignable to type 'string'."));
  v2_free_ast(&tree);
  release(&project.arena);
}

static void compare_text(const V2Snapshot *s) {
  TextComparison ctx = {.image = s};
  V2Snapshot parsed = *s;
  uint32_t count = s->header->section[NODES].count;
  V2AstNode *nodes = calloc(count, sizeof *nodes);
  V2Atom *atoms = calloc(count, sizeof *atoms);
  uint16_t *flags = calloc(count, sizeof *flags);
  uint32_t *children = calloc(count, sizeof *children);
  assert(nodes && atoms && flags && children);
  parsed.nodes = nodes;
  parsed.atoms = atoms;
  parsed.high_flags = flags;
  parsed.children = children;
  for (; ctx.file < s->header->section[FILES].count; ctx.file++) {
    V2File f = s->files[ctx.file];
    const char *source = s->strings + f.source;
    V2Ast a;
    assert(v2_parse(&a, source, strlen(source), false, true));
    assert(a.nodes_len == f.count && v2_bind(&a, source, match_declaration, &ctx));
    for (uint32_t j = 0; j < f.count; j++) {
      V2AstNode n = a.nodes[j];
      if (n.parent != V2_NONE)
        n.parent += f.first;
      n.first_child += f.first - ctx.file;
      nodes[f.first + j] = n;
      atoms[f.first + j] = a.atoms[j];
      flags[f.first + j] = a.high_flags[j];
      assert(!memcmp(&n, s->nodes + f.first + j, sizeof n));
      assert(!memcmp(a.atoms + j, s->atoms + f.first + j, sizeof *a.atoms));
      assert(a.high_flags[j] == s->high_flags[f.first + j]);
    }
    for (uint32_t j = 0; j < a.children_len; j++) {
      children[f.first - ctx.file + j] = a.children[j] + f.first;
      assert(a.children[j] + f.first == s->children[f.first - ctx.file + j]);
    }
    v2_free_ast(&a);
  }
  assert(ctx.count == s->header->section[DECLARATIONS].count);
  check_lib_diagnostic(&parsed);
  check_lib_diagnostic(s);
  free(nodes);
  free(atoms);
  free(flags);
  free(children);
}

static void snapshot_invariants(void) {
  V2Snapshot s, s2, rejected;
  assert(!v2_embedded(NULL));
  assert(v2_embedded(&s));
  assert(!v2_embedded(NULL));
  assert(v2_embedded(&s2));
  assert(s2.header == s.header);
  compare_text(&s);
  uint64_t active[2] = {0};
  assert(v2_activate(&s, "ES2022", active));
  assert(v2_spaces(&s, v2_lookup(&s, "Array"), active) == (SYM_TYPE | SYM_VALUE));
  assert(!v2_spaces(&s, v2_lookup(&s, "document"), active));
  assert(v2_activate(&s, "DOM", active));
  assert(v2_spaces(&s, v2_lookup(&s, "document"), active) == SYM_VALUE);
  size_t size = s.header->size;
  assert(!v2_snapshot_validate(&rejected, s.header, size - 1));
  V2Header *copy = malloc(size);
  assert(copy);
  memcpy(copy, s.header, size);
  ((unsigned char *)copy)[size - 1] ^= 1;
  assert(!v2_snapshot_validate(&rejected, copy, size));
  memcpy(copy, s.header, size);
  uint32_t *children = (void *)((char *)copy + copy->section[CHILDREN].offset);
  children[0] = UINT32_MAX;
  copy->checksum = v2_checksum(copy, size);
  assert(!v2_snapshot_validate(&rejected, copy, size));
  memcpy(copy, s.header, size);
  copy->section[FILES].offset += 1;
  copy->checksum = v2_checksum(copy, size);
  assert(!v2_snapshot_validate(&rejected, copy, size));
  memcpy(copy, s.header, size);
  ((char *)copy)[copy->section[STRINGS].offset + copy->section[STRINGS].count - 1] = 'x';
  copy->checksum = v2_checksum(copy, size);
  assert(!v2_snapshot_validate(&rejected, copy, size));
  free(copy);
}

static void recursive_relation(TypeId leaf, bool cycle_first, bool nested) {
  Arena arena = {0};
  TypeGraph g;
  v2_types_init(&g, &arena);
  TypeId root[2], inner[2];
  Property link[2], value[2], back[2];
  for (unsigned i = 0; i < 2; i++) {
    root[i] = v2_type(&g, (V2Type){.kind = TYPE_RECORD, .properties = cycle_first ? link+i : value+i});
    back[i] = (Property){"back", root[i]};
    inner[i] = v2_type(&g, (V2Type){.kind = TYPE_RECORD, .properties = back+i});
    link[i] = (Property){"next", inner[i], cycle_first ? value+i : NULL};
    value[i] = (Property){"value", i ? leaf : TYPE_NUMBER, cycle_first ? NULL : link+i};
  }
  Relation expected = leaf == TYPE_POISON ? REL_MAYBE : leaf == TYPE_NUMBER ? REL_TRUE : REL_FALSE;
  assert(v2_relate(&g, root[0], root[1]) == expected);
  TypeId *repeat = nested ? inner : root;
  assert(v2_relate(&g, repeat[0], repeat[1]) == expected);
  assert(v2_relate(&g, inner[0], inner[1]) == expected);
  if (leaf == TYPE_POISON) {
    value[1].type = TYPE_NUMBER;
    assert(v2_relate(&g, root[0], root[1]) == REL_TRUE);
    assert(v2_relate(&g, inner[0], inner[1]) == REL_TRUE);
  }
  release(&arena);
}

static void graph_invariants(void) {
  for (int i = 0; i < 4; i++) {
    recursive_relation(TYPE_NUMBER, i & 1, i & 2);
    recursive_relation(TYPE_STRING, i & 1, i & 2);
    recursive_relation(TYPE_POISON, i & 1, i & 2);
  }
  Arena arena = {0};
  TypeGraph g;
  v2_types_init(&g, &arena);
  TypeId a = v2_union(&g, (TypeId[]){TYPE_STRING, TYPE_NUMBER, TYPE_STRING}, 3);
  assert(a == v2_union(&g, (TypeId[]){TYPE_NUMBER, TYPE_STRING}, 2));
  assert(g.types[a].display[0] == TYPE_STRING && g.types[a].members[0] == TYPE_NUMBER);
  assert(v2_relate(&g, TYPE_NUMBER, a) == REL_TRUE);
  assert(v2_relate(&g, a, TYPE_NUMBER) == REL_FALSE);
  assert(v2_relate(&g, TYPE_POISON, TYPE_UNKNOWN) == REL_MAYBE);
  /* B succeeds provisionally under A, which subsequently fails on its leaf.
     Testing B through the second alternative must prove A again. */
  for (unsigned k = 0; k < 3; k++) {
    Arena graph_arena = {0};
    TypeGraph local;
    v2_types_init(&local, &graph_arena);
    TypeId left[2], right[2], l[2][2], r[2][2];
    Property loop[2][2];
    for (unsigned i = 0; i < 2; i++) {
      left[i] = v2_type(&local, (V2Type){.kind = TYPE_UNION, .members = l[i], .display = l[i], .count = 2});
      right[i] = v2_type(&local, (V2Type){.kind = TYPE_UNION, .members = r[i], .display = r[i], .count = 2});
      l[i][0] = v2_type(&local, (V2Type){.kind = TYPE_RECORD, .properties = &loop[i][0]});
      r[i][0] = v2_type(&local, (V2Type){.kind = TYPE_RECORD, .properties = &loop[i][1]});
      l[i][1] = i ? TYPE_STRING : TYPE_NUMBER;
      r[i][1] = i || k == 0 ? TYPE_STRING : k == 1 ? TYPE_NUMBER : TYPE_POISON;
    }
    for (unsigned i = 0; i < 2; i++) {
      loop[i][0] = (Property){"next", left[1-i]};
      loop[i][1] = (Property){"next", right[1-i]};
    }
    Property pair[] = {{"a", left[0], pair+1}, {"b", left[1]}};
    Property alternatives[] = {{"a", right[0]}, {"b", right[1]}};
    TypeId src = v2_type(&local, (V2Type){.kind = TYPE_RECORD, .properties = pair});
    TypeId arms[2];
    for (unsigned i = 0; i < 2; i++)
      arms[i] = v2_type(&local, (V2Type){.kind = TYPE_RECORD, .properties = alternatives+i});
    TypeId target = v2_union(&local, arms, 2);
    Relation want = k == 0 ? REL_FALSE : k == 1 ? REL_TRUE : REL_MAYBE;
    assert(v2_relate(&local, src, target) == want);
    assert(v2_relate(&local, left[1], right[1]) == want);
    release(&graph_arena);
  }

  /* A successful shallow comparison cannot bypass the structural depth guard. */
  TypeId roots[2];
  Property paths[2][2], leaves[2];
  for (unsigned i = 0; i < 2; i++) {
    leaves[i] = (Property){"ok", TYPE_BOOLEAN};
    TypeId rec = v2_type(&g, (V2Type){.kind = TYPE_RECORD, .properties = leaves+i});
    TypeId branch = v2_union(&g, (TypeId[]){TYPE_NUMBER, rec}, 2);
    TypeId deep = branch;
    for (unsigned j = 0; j < 98; j++)
      deep = v2_type(&g, (V2Type){.kind = TYPE_ARRAY, .base = deep});
    paths[i][0] = (Property){"first", branch, &paths[i][1]};
    paths[i][1] = (Property){"second", deep};
    roots[i] = v2_type(&g, (V2Type){.kind = TYPE_RECORD, .properties = paths[i]});
  }
  assert(v2_relate(&g, roots[0], roots[1]) == REL_MAYBE && g.comparison_overflow);
  /* Entering the same cycle via Set starts on the record rather than the
     union. A record back-edge cannot discharge the collection's proof. */
  TypeId cycle[2];
  Property bridges[2], visits[2][2];
  for (unsigned i = 0; i < 2; i++) {
    TypeId rec = v2_type(&g, (V2Type){.kind = TYPE_RECORD, .properties = bridges+i});
    TypeId u = v2_union(&g, (TypeId[]){TYPE_NUMBER, rec}, 2);
    bridges[i] = (Property){"next", u};
    TypeId *item = NEW(g.arena, TypeId);
    *item = rec;
    TypeId set = v2_type(&g, (V2Type){.kind = TYPE_COLLECTION, .literal = "Set", .count = 1, .members = item});
    visits[i][0] = (Property){"a", u, visits[i]+1};
    visits[i][1] = (Property){"b", set};
    cycle[i] = v2_type(&g, (V2Type){.kind = TYPE_RECORD, .properties = visits[i]});
  }
  assert(v2_relate(&g, cycle[0], cycle[1]) == REL_MAYBE);
  TypeId fields = v2_type(&g, (V2Type){.kind = TYPE_RECORD});
  TypeId dictionary = v2_type(&g, (V2Type){.kind = TYPE_RECORD, .base = TYPE_ANY});
  TypeId parts[] = {fields, dictionary};
  TypeId intersection = v2_type(&g, (V2Type){.kind = TYPE_DEFERRED, .intersection = true,
      .aliasTypeArguments = parts, .aliasCount = 2});
  assert(v2_relate(&g, intersection, TYPE_OBJECT) == REL_TRUE);
  assert(v2_relate(&g, intersection, TYPE_NUMBER) != REL_TRUE);
  TypeId file = v2_type(&g, (V2Type){.kind = TYPE_LIB, .literal = "File"});
  TypeId blob = v2_type(&g, (V2Type){.kind = TYPE_LIB, .literal = "Blob"});
  assert(v2_relate(&g, file, blob) == REL_TRUE);
  assert(v2_relate(&g, blob, file) != REL_TRUE);
  assert(v2_union(&g, (TypeId[]){TYPE_UNKNOWN, TYPE_POISON}, 2) == TYPE_POISON);
  TypeId param = v2_type(&g, (V2Type){.kind = TYPE_PARAMETER, .base = TYPE_STRING});
  {
    TypeGraph trial = g;
    TypeId old = v2_type(&trial, (V2Type){.kind = TYPE_LITERAL, .base = TYPE_STRING, .literal = "old"});
    uint32_t uid = trial.types[old].uid;
    assert(v2_relate(&trial, old, TYPE_STRING) == REL_TRUE);
    TypeId reused = v2_type(&g, (V2Type){.kind = TYPE_LITERAL, .base = TYPE_NUMBER, .literal = "1"});
    assert(reused == old && g.types[reused].uid != uid);
    assert(v2_relate(&g, reused, TYPE_STRING) == REL_FALSE);
    uint64_t epoch = *g.relations_epoch;
    (*trial.relations_epoch)++;
    assert(*g.relations_epoch == epoch + 1);

    trial = g;
    TypeId pair[] = {TYPE_BOOLEAN, fields};
    v2_union(&trial, pair, 2);
    v2_union(&trial, pair, 2);
    assert(g.unions->indexed > g.count);
    TypeId restored = v2_union(&g, pair, 2);
    assert(g.unions == trial.unions && restored < g.count && g.types[restored].kind == TYPE_UNION);
    assert(g.types[restored].members[1] == fields);

    v2_type(&g, (V2Type){.kind = TYPE_LITERAL, .base = TYPE_STRING, .literal = "indexed"});
    g.names = NEW(g.arena, struct NameIndex);
    g.names->indexed = g.count;
    Property prop = {"fixed", TYPE_STRING};
    TypeId fixed = v2_type(&g, (V2Type){.kind = TYPE_RECORD, .properties = &prop});
    uint32_t before = g.count;
    assert(v2_instantiate(&g, fixed, (TypeMapper){param, TYPE_NUMBER}) == fixed);
    assert(g.count == before);
  }
  TypeId poly = v2_union(&g, (TypeId[]){param, TYPE_NUMBER}, 2);
  assert(v2_instantiate(&g, poly, (TypeMapper){param, TYPE_STRING}) == a);
  TypeId children = v2_type(&g, (V2Type){.kind = TYPE_ARRAY});
  TypeId tree = v2_union(&g, (TypeId[]){param, children}, 2);
  g.types[children].base = tree;
  TypeId strings = v2_instantiate(&g, tree, (TypeMapper){param, TYPE_STRING});
  assert(g.types[strings].kind == TYPE_UNION && g.types[strings].count == 2);
  assert(g.types[strings].display[0] == TYPE_STRING);
  assert(g.types[g.types[strings].display[1]].base == strings);
  TypeId other = v2_type(&g, (V2Type){.kind = TYPE_PARAMETER, .base = TYPE_UNKNOWN});
  TypeMapper tail = {param, TYPE_STRING};
  TypeMapper chain = {other, TYPE_BOOLEAN, &tail};
  assert(v2_instantiate(&g, poly, chain) == a);
  TypeId sequence = v2_type(&g, (V2Type){.kind = TYPE_ARRAY, .base = param});
  TypeId instance = v2_instantiate(&g, sequence, chain);
  assert(g.types[instance].base == TYPE_STRING);
  TypeMapper equal_tail = {param, TYPE_STRING};
  assert(v2_instantiate(&g, sequence, (TypeMapper){other, TYPE_BOOLEAN, &equal_tail}) == instance);
  tail.argument = TYPE_NUMBER;
  assert(v2_instantiate(&g, poly, chain) == TYPE_NUMBER);
  for (unsigned i = 0; i < 4096; i++) {
    TypeId key = v2_type(&g, (V2Type){.kind = TYPE_PARAMETER, .base = TYPE_UNKNOWN});
    TypeId u = v2_union(&g, (TypeId[]){key, TYPE_NULL}, 2);
    assert(u == v2_union(&g, (TypeId[]){TYPE_NULL, key}, 2));
  }
  assert(a == v2_union(&g, (TypeId[]){TYPE_NUMBER, TYPE_STRING}, 2));
  /* Regression: eq() must not shadow local variable names like _eq_a. */
  const char *_eq_a = "x";
  assert(eq(_eq_a, "x") && !eq(_eq_a, "y"));
  /* Regression: copying a ground type via v2_type() must clear stale ground bit. */
  Signature *ground_sig = NEW(&arena, Signature);
  ground_sig->result = param;
  TypeId base_fn = v2_type(&g, (V2Type){.kind = TYPE_FUNCTION, .signature = ground_sig});
  TypeId inst_fn = v2_instantiate(&g, base_fn, (TypeMapper){param, TYPE_STRING});
  assert(g.types[inst_fn].ground);
  V2Type copied_fn = g.types[inst_fn];
  Signature *param_sig = NEW(&arena, Signature);
  param_sig->result = param;
  copied_fn.signature = param_sig;
  TypeId copied_id = v2_type(&g, copied_fn);
  assert(!g.types[copied_id].ground);
  TypeId sub_copied = v2_instantiate(&g, copied_id, (TypeMapper){param, TYPE_STRING});
  assert(g.types[sub_copied].signature && g.types[sub_copied].signature->result == TYPE_STRING);
  /* Regression: generic signatures must never be marked ground after substitution. */
  TypeId outer_param = v2_type(&g, (V2Type){.kind = TYPE_PARAMETER, .base = TYPE_UNKNOWN});
  TypeId inner_param = v2_type(&g, (V2Type){.kind = TYPE_PARAMETER, .base = TYPE_UNKNOWN});
  Signature *gen_sig = NEW(&arena, Signature);
  gen_sig->type_count = 1;
  gen_sig->generic = true;
  gen_sig->count = 1;
  gen_sig->parameters = NEW(&arena, TypeId);
  gen_sig->parameters[0] = outer_param;
  gen_sig->result = inner_param;
  TypeId gen_fn = v2_type(&g, (V2Type){.kind = TYPE_FUNCTION, .signature = gen_sig});
  TypeId stage1 = v2_instantiate(&g, gen_fn, (TypeMapper){outer_param, TYPE_NUMBER});
  assert(!g.types[stage1].ground);
  TypeId stage2 = v2_instantiate(&g, stage1, (TypeMapper){inner_param, TYPE_STRING});
  assert(g.types[stage2].signature && g.types[stage2].signature->parameters[0] == TYPE_NUMBER &&
         g.types[stage2].signature->result == TYPE_STRING);
  release(&arena);
}

int main(void) {
  graph_invariants();
  snapshot_invariants();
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
  Arena ws_arena = {0};
  struct LegacyIR *ws = NULL;
  for (int i = 0; i < 4; i++) {
    Module file = {.source = cases[i], .size = strlen(cases[i])};
    Project p = {.lint = i == 3, .floating = i == 3};
    parse(&file, p.lint);
    legacy_check_module(&p, &file, &ws_arena, &ws);
    assert(!file.syntax_error);
    assert(file.unsupported == (i == 2));
    assert((file.reports != NULL) == (i == 0 || i == 3));
    if (i == 0)
      assert(file.reports->code == 2322);
    if (i == 3)
      assert(eq(file.reports->rule, "no-floating-promises"));
    release(&file.arena);
  }
  release(&ws_arena);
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
