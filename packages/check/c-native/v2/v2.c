#include "v2.h"
#include "ast.h"
#include "../json.h"
#include <stdio.h>
#include <stdlib.h>
#include <strings.h>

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
typedef struct {
  Project *p;
  V2Snapshot lib;
  Scope global;
  Local *all;
  size_t count;
} Program;
typedef struct {
  Program *program;
  Scope local, exports;
  Module *module;
  V2Ast ast;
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
  if (!strcasecmp(target, "es6") || !strcasecmp(target, "es2015")) {
    for (uint32_t i = 0; i < lib->header->section[FILES].count; i++)
      if (eq(lib->strings + lib->files[i].name, "es6")) {
        memcpy(p->active_libs, lib->files[i].mask, sizeof p->active_libs);
        return true;
      }
    return false;
  }
  char name[32];
  size_t length = strlen(target);
  if (length + sizeof ".full" > sizeof name)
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
  Local **bucket = &scope->buckets[v2_hash_name(name) % 128];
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
  if (scope == &program->global && sym->first && sym->first->owner != u->module &&
      (sym->spaces & binding.spaces)) {
    /* Cross-file merges need a single checked body before either file can complete. */
    sym->first->owner->unsupported = true;
    u->module->unsupported = true;
  }
  if (sym->frozen && (v2_spaces(&program->lib, sym->frozen, program->p->active_libs) & binding.spaces))
    u->module->unsupported = true;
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
  if (!v2_parse(&u->ast, m->source, m->size, m->tsx, m->declaration))
    return false;
  for (uint32_t i = 0; i < u->ast.nodes_len; i++) {
    uint16_t k = u->ast.nodes[i].kind;
    uint32_t parent = u->ast.nodes[i].parent;
    if (parent == V2_NONE || (parent != u->ast.root && u->ast.nodes[parent].parent != u->ast.root))
      continue;
    if (k == KExportKeyword || k == KImportDeclaration || k == KExportDeclaration || k == KExportAssignment)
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
    order = (a->first->node.pos > b->first->node.pos) - (a->first->node.pos < b->first->node.pos);
  return order ? order : (a->flags > b->flags) - (a->flags < b->flags);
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

static void check_unit(Program *program, Unit *units, V2Exports *modules, TypeGraph *graph,
                       size_t index, unsigned depth) {
  Module *m = units[index].module;
  if (!m || m->unsupported || modules[index].state == V2_CHECKED)
    return;
  if (depth > 128 || modules[index].state == V2_CHECKING) {
    m->unsupported = true;
    return;
  }
  modules[index].state = V2_CHECKING;
  for (Edge *e = m->edges; e; e = e->next)
    if (e->target)
      for (size_t j = 0; j < program->p->count; j++)
        if (units[j].module == e->target) {
          check_unit(program, units, modules, graph, j, depth + 1);
          break;
        }
  if (m->unsupported || v2_check_module(program->p, index, modules, graph, &units[index].ast, &program->lib) == TYPE_POISON)
    m->unsupported = true;
  else
    modules[index].state = V2_CHECKED;
}

void v2_run_project(Project *p) {
  Program program = {.p = p};
  bool ready = activate(&program);
  Unit *units = alloc_zero(&p->arena, (p->count + 1) * sizeof *units);
  for (size_t i = 0; i < p->count; i++) {
    Module *m = p->files[i];
    if (!ready || !bind_unit(&units[i], &program, m))
      m->unsupported = true;
  }
  TypeGraph graph;
  v2_types_init(&graph, &p->arena);
  V2Exports *modules = alloc_zero(&p->arena, (p->count + 1) * sizeof *modules);
  for (size_t i = 0; i < p->count; i++)
    if (p->files[i]->declaration && !p->files[i]->is_module)
      check_unit(&program, units, modules, &graph, i, 0);
  for (size_t i = 0; i < p->count; i++)
    check_unit(&program, units, modules, &graph, i, 0);
  for (size_t i = 0; i < p->count; i++)
    v2_free_ast(&units[i].ast);
}
