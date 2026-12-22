#include "v2.h"
#include "ast.h"
#include "../json.h"
#include "pal.h"
#include <stdio.h>
#include <stdlib.h>
#include <strings.h>

static uint32_t v2_combine_node_flags(uint16_t low, uint16_t high)
  _ensures(return == ((uint32_t)low | ((uint32_t)high << 16u)))
{
  return (uint32_t)low | ((uint32_t)high << 16u);
}

static uint32_t v2_scope_bucket(uint32_t hash)
  _ensures(return < 128u && return == (hash % 128u))
{
  return hash % 128u;
}

static bool v2_is_module_indicator_kind(uint16_t k)
  _ensures(return == (k == KExportKeyword || k == KImportDeclaration ||
                      k == KExportDeclaration || k == KExportAssignment))
{
  return k == KExportKeyword || k == KImportDeclaration ||
         k == KExportDeclaration || k == KExportAssignment;
}

static bool v2_target_full_name_fits(size_t target_len, size_t buf_size)
  _ensures(return == (target_len <= buf_size && buf_size - target_len >= 6u))
{
  return target_len <= buf_size && buf_size - target_len >= 6u;
}

static int v2_compare_u32_order(uint32_t a, uint32_t b)
  _ensures((a < b ==> return == -1) && (a == b ==> return == 0) && (a > b ==> return == 1))
{
  if (a < b)
    return -1;
  if (a > b)
    return 1;
  return 0;
}

static bool v2_scc_depth_ok(unsigned depth)
  _ensures(return == (depth <= 128u))
{
  return depth <= 128u;
}

static size_t v2_scc_min_low(size_t cur_low, size_t cand_low, bool stacked)
  _ensures(((stacked && cand_low < cur_low) ==> return == cand_low) &&
           (!(stacked && cand_low < cur_low) ==> return == cur_low))
{
  return stacked && cand_low < cur_low ? cand_low : cur_low;
}

static bool v2_is_top_level_parent(uint32_t parent, uint32_t grandparent, uint32_t root)
  _ensures(return == (parent != V2_NONE && (parent == root || grandparent == root)))
{
  return parent != V2_NONE && (parent == root || grandparent == root);
}

static bool v2_is_es6_target(_array const uint8_t *s, size_t len)
  _requires(s._length == len)
  _ensures((len != 3u && len != 6u) ==> !return)
  _ensures(return ==> ((len == 3u && (s[0] == 101u || s[0] == 69u) && (s[1] == 115u || s[1] == 83u) && s[2] == 54u) ||
                       (len == 6u && (s[0] == 101u || s[0] == 69u) && (s[1] == 115u || s[1] == 83u) &&
                        s[2] == 50u && s[3] == 48u && s[4] == 49u && s[5] == 53u)))
{
  if (len == 3u)
    return (s[0] == 'e' || s[0] == 'E') && (s[1] == 's' || s[1] == 'S') && s[2] == '6';
  if (len == 6u)
    return (s[0] == 'e' || s[0] == 'E') && (s[1] == 's' || s[1] == 'S') &&
           s[2] == '2' && s[3] == '0' && s[4] == '1' && s[5] == '5';
  return false;
}

static bool v2_cross_file_merge_conflict(bool is_global, bool has_first, bool same_owner,
                                         uint32_t existing_spaces, uint32_t binding_spaces)
  _ensures(return == (is_global && has_first && !same_owner && (existing_spaces & binding_spaces) != 0u))
{
  return is_global && has_first && !same_owner && (existing_spaces & binding_spaces) != 0u;
}

static bool v2_frozen_space_conflict(bool is_extension, bool has_frozen,
                                     uint32_t frozen_spaces, uint32_t binding_spaces)
  _ensures(return == (!is_extension && has_frozen && (frozen_spaces & binding_spaces) != 0u))
{
  return !is_extension && has_frozen && (frozen_spaces & binding_spaces) != 0u;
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
    uint32_t f = v2_combine_node_flags(n.flags, a->high_flags[e.node]);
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

typedef struct Decl Decl;
struct Decl {
  V2AstNode node;
  const char *path;
  Module *owner;
  Decl *next;
};

typedef struct Local Local;
struct Local {
  const char *name;
  uint32_t spaces, flags;
  const V2Symbol *frozen;
  Decl *first, *last;
  Local *next, *all;
};

typedef struct {
  Local *buckets[128];
} Scope;
typedef struct AmbientPattern {
  struct AmbientPattern *next;
  Module *owner;
  const uint8_t *bytes;
  size_t len;
} AmbientPattern;
typedef struct {
  Project *p;
  AmbientPattern *patterns;
  V2Snapshot lib;
  Scope global;
  Property *symbol_members;
  Local *all;
  size_t count;
} Program;
typedef struct {
  Program *program;
  Scope local, exports;
  Module *module;
  V2Ast ast;
  size_t order, low;
  bool stacked;
} Unit;

static bool activate(Program *program) {
  Project *p = program->p;
  V2Snapshot *lib = &program->lib;
  if (!v2_embedded(lib))
    return false;
  if (p->libs) {
    for (size_t i = 0; i < p->lib_count; i++)
      if (!v2_activate(lib, p->libs[i], p->active_libs))
        return false;
    return true;
  }
  const char *target = p->target ? p->target : "esnext";
  size_t length = strlen(target);
  if (v2_is_es6_target((const uint8_t *)target, length)) {
    for (uint32_t i = 0; i < lib->header->section[FILES].count; i++)
      if (eq(lib->strings + lib->files[i].name, "es6")) {
        memcpy(p->active_libs, lib->files[i].mask, sizeof p->active_libs);
        return true;
      }
    return false;
  }
  char name[32];
  if (!v2_target_full_name_fits(length, sizeof name))
    return false;
  memcpy(name, target, length);
  memcpy(name + length, ".full", sizeof ".full");
  return v2_activate(lib, name, p->active_libs);
}

static bool add_binding(void *data, V2Binding binding) {
  Unit *u = data;
  Program *program = u->program;
  Arena *arena = &program->p->arena;
  char *name = alloc_zero(arena, binding.length + 1);
  memcpy(name, binding.name, binding.length);
  Scope *scope = binding.exported ? &u->exports : u->module->is_module ? &u->local : &program->global;
  for (uint32_t i = binding.node; i != V2_NONE; i = u->ast.nodes[i].parent)
    if (u->ast.nodes[i].kind == KModuleBlock)
      scope = &program->global;
  Local **bucket = &scope->buckets[v2_scope_bucket(v2_hash_name(name))];
  Local *sym = *bucket;
  while (sym && !eq(name, sym->name))
    sym = sym->next;
  if (!sym) {
    sym = NEW(arena, Local);
    sym->name = name;
    sym->next = *bucket;
    *bucket = sym;
    sym->all = program->all;
    program->all = sym;
    program->count++;
    if (scope == &program->global) {
      sym->frozen = v2_lookup(&program->lib, name);
      sym->spaces = v2_spaces(&program->lib, sym->frozen, program->p->active_libs);
    }
  }
  bool meta = u->module->declaration && !u->module->is_module &&
      (eq(name, "ImportMeta") || eq(name, "ImportMetaEnv")) &&
      u->ast.nodes[binding.node].kind == KInterfaceDeclaration;
  bool merge_meta = meta && sym->first && sym->first->owner->declaration && sym->first->node.kind == KInterfaceDeclaration;
  if (!merge_meta && v2_cross_file_merge_conflict(scope == &program->global, sym->first != NULL,
                                                 sym->first != NULL && sym->first->owner == u->module,
                                                 sym->spaces, binding.spaces)) {
    /* Cross-file merges need a single checked body before either file can complete. */
    sym->first->owner->unsupported = true;
    if (!sym->first->owner->unsupported_reason)
      sym->first->owner->unsupported_reason = format(arena, "cross-file global merge conflict on '%s'", name);
    u->module->unsupported = true;
    if (!u->module->unsupported_reason)
      u->module->unsupported_reason = format(arena, "cross-file global merge conflict on '%s'", name);
  }
  /* Global interface extensions are checked with the module declarations. */
  bool extension = scope == &program->global && u->ast.nodes[binding.node].kind == KInterfaceDeclaration &&
      ((u->module->is_module && eq(name, "SymbolConstructor")) ||
       (u->module->declaration && !u->module->is_module && (meta || eq(name, "JSON"))));
  /* A global augmentation may be declared in a later component. Collect
     plain symbols during binding and validate the full declaration in reserve_namespace. */
  if (extension && eq(name, "SymbolConstructor")) {
    const V2Ast *ast = &u->ast;
    V2AstNode decl = ast->nodes[binding.node];
    uint32_t block = decl.parent;
    if (block == V2_NONE || ast->nodes[block].kind != KModuleBlock || ast->nodes[block].parent == V2_NONE)
      return false;
    V2AstNode mod = ast->nodes[ast->nodes[block].parent];
    if (mod.parent != ast->root || mod.kind != KModuleDeclaration || mod.child_count != 3)
      return false;
    const uint32_t *header = ast->children + mod.first_child;
    /* A namespace named global consumes another token between declare and the name. */
    if (ast->nodes[header[0]].kind != KDeclareKeyword || ast->nodes[header[1]].kind != KIdentifier ||
        ast->nodes[header[0]].end != ast->nodes[header[1]].pos)
      return false;
    for (uint32_t k = 1; k < decl.child_count; k++) {
      V2AstNode field = ast->nodes[ast->children[decl.first_child + k]];
      if (field.kind != KPropertySignature || field.child_count != 3)
        continue;
      const uint32_t *parts = ast->children + field.first_child;
      if (ast->nodes[parts[0]].kind != KReadonlyKeyword || ast->nodes[parts[1]].kind != KIdentifier ||
          ast->nodes[parts[2]].kind != KSymbolKeyword)
        continue;
      V2Atom key = ast->atoms[parts[1]];
      Property *prop = NEW(arena, Property);
      const char *source = u->module->source;
      if (!strncmp(source, "\xef\xbb\xbf", 3))
        source += 3;
      prop->name = format(arena, "%.*s", (int)key.length, source + key.start);
      prop->readonly = true;
      prop->next = program->symbol_members;
      program->symbol_members = prop;
    }
  }
  if (v2_frozen_space_conflict(extension, sym->frozen != NULL,
                               sym->frozen ? v2_spaces(&program->lib, sym->frozen, program->p->active_libs) : 0u,
                               binding.spaces)) {
    u->module->unsupported = true;
    if (!u->module->unsupported_reason)
      u->module->unsupported_reason = format(arena, "global lib symbol conflict on '%s'", name);
  }
  sym->flags |= binding.flags;
  sym->spaces |= binding.spaces;
  Decl *d = NEW(arena, Decl);
  d->node = u->ast.nodes[binding.node];
  d->path = u->module->path;
  d->owner = u->module;
  if (sym->last)
    sym->last->next = d;
  else
    sym->first = d;
  sym->last = d;
  return true;
}

static bool bind_unit(Unit *u, Program *program, Module *m) {
  u->program = program;
  u->module = m;
  if (m->v2_ast) {
    V2Ast *parsed = (V2Ast *)m->v2_ast;
    u->ast = *parsed;
    bool ok = m->v2_parsed_ok;
    free(parsed);
    m->v2_ast = NULL;
    if (!ok)
      return false;
  } else if (!v2_parse(&u->ast, m->source, m->size, m->tsx, m->declaration))
    return false;
  for (uint32_t i = 0; i < u->ast.nodes_len; i++) {
    uint16_t k = u->ast.nodes[i].kind;
    uint32_t parent = u->ast.nodes[i].parent;
    uint32_t grandparent = parent != V2_NONE ? u->ast.nodes[parent].parent : V2_NONE;
    if (!v2_is_top_level_parent(parent, grandparent, u->ast.root))
      continue;
    if (v2_is_module_indicator_kind(k))
      m->is_module = true;
  }
  return v2_bind(&u->ast, m->source, add_binding, u);
}

static int compare_symbols(const void *left, const void *right) {
  const Local *a = *(Local *const *)left, *b = *(Local *const *)right;
  int order = strcmp(a->name, b->name);
  if (!order)
    order = strcmp(a->first->path, b->first->path);
  if (!order)
    order = v2_compare_u32_order(a->first->node.pos, b->first->node.pos);
  return order ? order : v2_compare_u32_order(a->flags, b->flags);
}

int v2_dump_symbols(Project *p) {
  Program program = {.p = p};
  if (!activate(&program))
    return 2;
  for (size_t i = 0; i < p->count; i++) {
    Unit u = {0};
    bool ok = bind_unit(&u, &program, p->files[i]);
    v2_free_ast(&u.ast);
    if (!ok)
      return 2;
  }
  Local **list = alloc_zero(&p->arena, (program.count + 1) * sizeof *list);
  size_t count = 0;
  for (Local *s = program.all; s; s = s->all)
    list[count++] = s;
  qsort(list, count, sizeof *list, compare_symbols);
  putchar('[');
  for (size_t i = 0; i < count; i++) {
    Local *s = list[i];
    printf("%s{\"name\":\"", i ? "," : "");
    json_fragment(stdout, s->name, false);
    printf("\",\"flags\":%u,\"decls\":[", s->flags);
    for (Decl *d = s->first; d; d = d->next) {
      fputs("{\"fileName\":\"", stdout);
      json_fragment(stdout, d->path, false);
      printf("\",\"k\":\"%s\",\"pos\":%u,\"end\":%u}%s", v2_kind_name(d->node.kind),
             d->node.pos, d->node.end, d->next ? "," : "");
    }
    fputs("]}", stdout);
  }
  puts("]");
  return 0;
}

typedef struct {
  Program *program;
  Unit *units;
  V2Exports *modules;
  TypeGraph *graph;
  size_t *stack, top, order;
} Traversal;

/* Visit dependencies first. Only members of the same strongly connected
   component need to share a declaration pass. */
static void check_unit(Traversal *t, size_t index, unsigned depth) {
  Unit *u = &t->units[index];
  Module *m = u->module;
  if (!m || m->unsupported || u->order)
    return;
  if (!v2_scc_depth_ok(depth)) {
    m->unsupported = true;
    if (!m->unsupported_reason)
      m->unsupported_reason = "dependency graph depth limit exceeded";
    return;
  }
  u->order = u->low = ++t->order;
  u->stacked = true;
  t->stack[t->top++] = index;
  t->modules[index].state = V2_CHECKING;
  Project *p = t->program->p;
  for (Edge *e = m->edges; e; e = e->next) {
    if (!e->target)
      continue;
    /* files外のモジュールは位置を持たないので、範囲と一致を確かめてから使う。 */
    size_t j = e->target->v2_index;
    if (j >= p->count || t->units[j].module != e->target)
      continue;
    Unit *v = &t->units[j];
    bool visited = v->order != 0;
    if (!visited)
      check_unit(t, j, depth + 1);
    size_t low = visited ? v->order : v->low;
    u->low = v2_scc_min_low(u->low, low, v->stacked);
  }
  if (u->low != u->order)
    return;
  size_t end = t->top;
  bool ok = true;
  do {
    size_t j = t->stack[--t->top];
    Unit *v = &t->units[j];
    v->stacked = false;
    if (!v2_prepare_module(p, j, t->modules, t->graph, &v->ast, &t->program->lib))
      ok = false;
  } while (t->stack[t->top] != index);
  if (ok)
    ok = v2_check_component(t->modules, t->stack + t->top, end - t->top, t->graph);
  const char *cause = NULL;
  if (!ok && t->modules[index].decline) {
    for (size_t k = t->top; k < end && !cause; k++) {
      const char *message = t->modules[t->stack[k]].decline;
      if (message && *message)
        cause = message;
    }
  }
  for (size_t k = t->top; k < end; k++) {
    size_t j = t->stack[k];
    if (cause && !*t->modules[j].decline)
      t->modules[j].decline = format(t->graph->arena, "%s:1:1 KindSourceFile dependency declined: %s",
                                    p->files[j]->path, cause);
    t->modules[j].state = ok ? V2_CHECKED : V2_UNCHECKED;
    if (!ok)
      p->files[j]->unsupported = true;
  }
}

void v2_run_project(Project *p) {
  const char *trace = getenv("PULSEC_C_V2_TRACE_DECLINE");
  bool tracing = trace && eq(trace, "1");
  Program program = {.p = p};
  bool ready = activate(&program);
  Unit *units = alloc_zero(&p->arena, (p->count + 1) * sizeof *units);
  if (ready && p->count > 0)
    run_phase(p, V2_PARSE);
  for (size_t i = 0; i < p->count; i++) {
    Module *m = p->files[i];
    /* 型グラフを作り直すたびに、前回のグラフの行表を捨てる。 */
    m->v2_index = i;
    m->lines_cache = NULL;
    if (!ready) {
      m->unsupported = true;
      if (!m->unsupported_reason)
        m->unsupported_reason = "lib activation failed";
    } else if (!bind_unit(&units[i], &program, m)) {
      m->unsupported = true;
      if (!m->unsupported_reason)
        m->unsupported_reason = units[i].ast.diag_len ? "parse failed" : "binding failed";
    }
  }
  /* 全ファイルの構文解析後に、通常の解決で残った依存だけを補う。 */
  for (size_t i = p->count; i > 0; i--) {
    Module *m = p->files[i - 1];
    if (!m->declaration || m->is_module || m->unsupported)
      continue;
    V2Ast *a = &units[i - 1].ast;
    const char *src = m->source + (!strncmp(m->source, "\xef\xbb\xbf", 3) ? 3 : 0);
    V2AstNode root = a->nodes[a->root];
    for (uint32_t j = 0; j < root.child_count; j++) {
      V2AstNode n = a->nodes[a->children[root.first_child + j]];
      if (n.kind != KModuleDeclaration || n.child_count != 3)
        continue;
      uint32_t *h = a->children + n.first_child;
      if (a->nodes[h[0]].kind != KDeclareKeyword || a->nodes[h[1]].kind != KStringLiteral ||
          a->nodes[h[2]].kind != KModuleBlock)
        continue;
      V2Atom atom = a->atoms[h[1]];
      if (atom.length < 3)
        continue;
      const uint8_t *bytes = (const uint8_t *)src + atom.start + 1;
      if (*bytes == '.' || *bytes == '/')
        continue;
      if (!memchr(bytes, '*', atom.length - 2) || v2_wildcard_pattern_valid(bytes, atom.length - 2)) {
        AmbientPattern *pat = NEW(&p->arena, AmbientPattern);
        *pat = (AmbientPattern){program.patterns, m, bytes, atom.length - 2};
        program.patterns = pat;
      }
    }
  }
  for (size_t i = 0; i < p->count; i++) {
    Module *m = p->files[i];
    for (Edge *e = m->edges; e; e = e->next) {
      if (e->reference || e->start == UINT32_MAX)
        continue;
      if (p->node_types && (eq(e->spec, "node:async_hooks") || (p->node_path && eq(e->spec, "node:path")) ||
                            (p->node_util && eq(e->spec, "node:util"))))
        continue;
      AmbientPattern *selected = NULL;
      size_t best = 0, len = strlen(e->spec);
      bool ambiguous = false;
      for (AmbientPattern *pat = program.patterns; pat; pat = pat->next) {
        size_t star = v2_wildcard_star(pat->bytes, pat->len);
        bool exact = star == pat->len;
        if (e->target && !exact)
          continue;
        if (exact ? (len != pat->len || memcmp(pat->bytes, e->spec, len))
                  : !v2_wildcard_match(pat->bytes, pat->len, (const uint8_t *)e->spec, len))
          continue;
        size_t rank = exact ? SIZE_MAX : star;
        if (!selected || rank > best) {
          selected = pat;
          best = rank;
          ambiguous = false;
        } else if (rank == best) {
          ambiguous = true;
        }
      }
      if (ambiguous)
        e->target = NULL;
      if (selected && !ambiguous) {
        e->target = selected->owner;
        e->ambient_pattern = format(&p->arena, "%.*s", (int)selected->len, selected->bytes);
      }
      if (!e->target) {
        m->unresolved = true;
        if (!m->unresolved_spec || e->start < m->unresolved_offset) {
          m->unresolved_spec = e->spec;
          m->unresolved_offset = e->start;
        }
      }
    }
  }
  TypeGraph graph;
  v2_types_init(&graph, &p->arena);
  graph.symbol_members = program.symbol_members;
  for (Property *prop = graph.symbol_members; prop; prop = prop->next)
    prop->type = v2_type(&graph, (V2Type){.kind = TYPE_UNIQUE,
        .literal = format(&p->arena, "typeof Symbol.%s", prop->name)});
  V2Exports *modules = alloc_zero(&p->arena, (p->count + 1) * sizeof *modules);
  for (size_t i = 0; i < p->count; i++)
    modules[i].decline = "";
  Traversal traversal = {&program, units, modules, &graph, alloc_zero(&p->arena, (p->count + 1) * sizeof(size_t))};
  for (size_t i = 0; i < p->count; i++)
    if (p->files[i]->declaration && !p->files[i]->is_module)
      check_unit(&traversal, i, 0);
  for (size_t i = 0; i < p->count; i++)
    check_unit(&traversal, i, 0);
  for (size_t i = 0; i < p->count; i++) {
    if (!p->files[i]->unsupported)
      continue;
    if (*modules[i].decline)
      p->files[i]->unsupported_reason = modules[i].decline;
    else if (!p->files[i]->unsupported_reason)
      p->files[i]->unsupported_reason = p->files[i]->unresolved && p->files[i]->unresolved_spec
                                      ? format(&p->arena, "unresolved import '%s'", p->files[i]->unresolved_spec)
                                      : units[i].ast.diag_len ? "parse failed"
                                      : modules[i].checker ? "component failed" : "module preparation failed";
  }
  if (getenv("PULSEC_V2_TYPE_STATS"))
    fprintf(stderr, "types=%u size=%zu\n", graph.count, sizeof(V2Type));
  if (tracing) {
    for (size_t i = 0; i < p->count; i++) {
      if (!p->files[i]->unsupported)
        continue;
      if (*modules[i].decline)
        fprintf(stderr, "[v2-decline] %s\n", modules[i].decline);
      else
        fprintf(stderr, "[v2-decline] %s:1:1 KindSourceFile %s\n", p->files[i]->path,
                units[i].ast.diag_len ? "parse failed" : modules[i].checker ? "component failed" : "module preparation failed");
    }
  }
  for (size_t i = 0; i < p->count; i++)
    v2_free_ast(&units[i].ast);
}
