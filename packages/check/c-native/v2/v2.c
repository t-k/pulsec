#include "v2.h"
#include "ast.h"
#include "diag.h"
#include "../json.h"
#include "pal.h"
#include <stdio.h>
#include <stdlib.h>
#include <strings.h>
#ifndef _WIN32
#include <errno.h>
#include <signal.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>
#ifdef __linux__
#include <sys/prctl.h>
#endif
#endif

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

/* どのファイルからもimportされず、他のファイルの型やグローバルを変えないモジュールだけを後回しにできる。 */
static bool v2_can_defer(bool is_module, bool declaration, bool unsupported, bool imported, bool extends_scope)
  _ensures(return == (is_module && !declaration && !unsupported && !imported && !extends_scope))
{
  return is_module && !declaration && !unsupported && !imported && !extends_scope;
}

/* 先に確保する型の数。0なら、足りなくなるたびに広げる。大きなプロジェクトで、途中の複製をなくす。 */
static uint32_t v2_reserved_type_capacity(size_t weight)
  _ensures((weight >= 100000u ==> return == 524288u) && (weight < 100000u ==> return == 0u))
{
  return weight >= 100000u ? 524288u : 0u;
}

/* 隔離の要否は入力だけで決め、CPU数や環境変数には依存させない。小さなプロジェクトではforkの費用が勝る。 */
static bool v2_should_isolate(size_t modules, size_t weight)
  _ensures(return == (modules >= 4u && weight >= 80000u))
{
  return modules >= 4u && weight >= 80000u;
}

#if !defined(_WIN32) || defined(C2PULSE)
/* 組の数は入力だけで決める。CPU数で変えると、同じ組の中で先に作った型の番号が変わり、出力が環境に依存し得る。 */
static size_t v2_batch_count(size_t queued)
  _requires(queued > 0)
  _ensures(return >= 1 && return <= 8 && return <= queued)
  _ensures(queued >= 8 ==> return == 8)
{
  return queued < 8 ? queued : 8;
}

/* 重い順に割り当てるための階級。重みがlower以上で、その2倍に届かないものを1つの階級にする。 */
static bool v2_batch_in_class(uint32_t weight, uint32_t lower)
  _ensures(return == (weight >= lower && weight - lower < lower))
{
  return weight >= lower && weight - lower < lower;
}

static size_t v2_batch_jobs(int64_t cpus, size_t batches)
  _requires(batches > 0)
  _ensures(return >= 1 && return <= 8 && return <= batches)
  _ensures(cpus < 1 ==> return == 1)
{
  size_t n = cpus < 1 ? 1 : cpus > 8 ? 8 : (size_t)cpus;
  if (n > batches)
    n = batches;
  return n;
}

/* 文字列は長さに1を足して送り、0をNULLに使う。 */
static bool v2_wire_length_ok(size_t length)
  _ensures(return == (length <= 268435456u))
{
  return length <= 268435456u;
}
#endif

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
  /* いずれかのファイルが宣言を足した、標準ライブラリのインターフェース。 */
  V2ExtendedLib *extended_lib;
  /* v2_run_projectではglobal衝突検査だけが必要で、u->local/u->exports/program->allは使わない。 */
  bool global_only;
} Program;
typedef struct {
  Program *program;
  Scope local, exports;
  Module *module;
  V2Ast ast;
  size_t order, low;
  bool stacked, prepared;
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
  Scope *scope = binding.exported ? &u->exports : u->module->is_module ? &u->local : &program->global;
  for (uint32_t i = binding.node; i != V2_NONE; i = u->ast.nodes[i].parent)
    if (u->ast.nodes[i].kind == KModuleBlock)
      scope = &program->global;
  if (program->global_only && scope != &program->global)
    return true;
  char *name = alloc_zero(arena, binding.length + 1);
  memcpy(name, binding.name, binding.length);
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
  if (scope == &program->global && sym->frozen && u->ast.nodes[binding.node].kind == KInterfaceDeclaration) {
    V2ExtendedLib *extended = NEW(arena, V2ExtendedLib);
    *extended = (V2ExtendedLib){name, program->extended_lib};
    program->extended_lib = extended;
  }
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
  Program program = {.p = p, .global_only = true};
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
  /* 丸ごと後回しにできるモジュールの印。後回し分を検査する間はNULLにする。 */
  bool *deferred;
  /* 依存のまとまり単位で後回しにするグループの番号(1始まり、0は単独)。 */
  size_t *group_of, group_count;
  /* 丸ごと後回しにしたモジュールと、本体の検査を中断したモジュール。どのモジュールも高々1回だけ入る。 */
  size_t *queue, queued, batches;
} Traversal;

bool has_node_declarations(Arena *arena, const char *path) {
  for (size_t n = strlen(path); n; n--)
    if (path[n - 1] == '/' && !access(format(arena, "%.*snode_modules/@types/node/package.json", (int)n, path), R_OK))
      return true;
  return false;
}

/* Visit dependencies first. Only members of the same strongly connected
   component need to share a declaration pass. */
static void check_unit(Traversal *t, size_t index, unsigned depth) {
  Unit *u = &t->units[index];
  Module *m = u->module;
  if (!m || m->unsupported || u->order)
    return;
  /* 公開する型は確定しているので、残りが失敗してもimportする側の結果は有効なまま使える。stateは戻さない。 */
  if (t->modules[index].resume) {
    u->order = 1;
    if (!v2_finish_module(&t->modules[index], t->graph))
      m->unsupported = true;
    return;
  }
  /* 後回し対象のモジュールは親のSCCへ積まず、親側の依存先だけ先に訪問してから後回しキューへ送る。 */
  if (t->deferred && t->deferred[index]) {
    u->order = 1;
    Project *p = t->program->p;
    for (Edge *e = m->edges; e; e = e->next) {
      if (!e->target)
        continue;
      size_t j = e->target->v2_index;
      if (j < p->count && t->units[j].module == e->target && !t->deferred[j] && !t->units[j].order)
        check_unit(t, j, depth + 1);
    }
    if ((!t->group_of || !t->group_of[index]) &&
        v2_lint_module_skippable(p, m, &t->modules[index], &u->ast, &t->program->lib, &p->arena))
      t->modules[index].state = V2_CHECKED;
    else
      t->queue[t->queued++] = index;
    return;
  }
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
    v->prepared = v2_prepare_module(p, j, t->modules, t->graph, &v->ast, &t->program->lib);
    if (!v->prepared)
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
    if (!ok) {
      p->files[j]->unsupported = true;
      /* 循環の別のモジュールが失敗しても、途中までの診断は表示される。@ts-ignoreなどの適用まで済ませておく。 */
      if (t->modules[j].resume)
        v2_finish_module(&t->modules[j], t->graph);
    } else if (t->modules[j].resume)
      t->queue[t->queued++] = j;
  }
}

#ifndef _WIN32
enum { V2_MAX_BATCHES = 8 };
static volatile sig_atomic_t g_v2_child_pids[V2_MAX_BATCHES];
static volatile sig_atomic_t g_v2_child_count;

/* 親がSIGTERM/SIGINTを受けたとき、fork済みの全子プロセスを即座に終了させて孤児化を防ぐ。 */
static void v2_forward_termination_signal(int sig) {
  sig_atomic_t n = g_v2_child_count;
  if (n > V2_MAX_BATCHES)
    n = V2_MAX_BATCHES;
  for (sig_atomic_t k = 0; k < n; k++) {
    pid_t pid = (pid_t)g_v2_child_pids[k];
    if (pid > 0)
      kill(pid, SIGKILL);
  }
  signal(sig, SIG_DFL);
  raise(sig);
}

/* 子プロセスの検査結果を運ぶパイプ。書き手と読み手が同じ関数を通るので、項目の順序は必ず一致する。 */
typedef struct {
  FILE *file;
  Arena *arena;
  bool writing;
} Wire;

static bool wire_bytes(Wire *w, void *data, size_t size) {
  uint8_t *p = data;
  size_t left = size;
  while (left > 0) {
    errno = 0;
    size_t n = w->writing ? fwrite(p, 1, left, w->file) : fread(p, 1, left, w->file);
    if (n > 0) {
      p += n;
      left -= n;
      continue;
    }
    if (ferror(w->file) && errno == EINTR) {
      clearerr(w->file);
      continue;
    }
    return false;
  }
  return true;
}

static bool wire_text(Wire *w, const char **text) {
  size_t stored = w->writing && *text ? strlen(*text) + 1 : 0;
  if (!wire_bytes(w, &stored, sizeof stored) || !v2_wire_length_ok(stored))
    return false;
  if (w->writing)
    return !stored || wire_bytes(w, (void *)*text, stored - 1);
  *text = NULL;
  if (!stored)
    return true;
  char *copy = alloc_zero(w->arena, stored);
  *text = copy;
  return wire_bytes(w, copy, stored - 1);
}

/* 1モジュールの検査が呼び出し元へ残すものは、判定、理由、診断だけになる。 */
static bool wire_module(Wire *w, Unit *u, V2Exports *exports) {
  Module *m = u->module;
  bool state[] = {m->unsupported, u->prepared};
  if (!wire_bytes(w, state, sizeof state) || !wire_text(w, &exports->decline) || !wire_text(w, &m->unsupported_reason))
    return false;
  m->unsupported = state[0];
  u->prepared = state[1];
  for (Report **link = &m->reports;; link = &(*link)->next) {
    Report *r = w->writing ? *link : NULL;
    V2Diag *d = r ? r->diagnostic : NULL;
    size_t notes = d ? d->related_count : 0;
    bool shape[] = {r != NULL, d != NULL};
    if (!wire_bytes(w, shape, sizeof shape) || !wire_bytes(w, &notes, sizeof notes) || !v2_wire_length_ok(notes))
      return false;
    if (!w->writing) {
      r = shape[0] ? NEW(w->arena, Report) : NULL;
      *link = r;
    }
    if (!r)
      return true;
    if (!w->writing) {
      r->at = NEW(w->arena, Token);
      if (shape[1]) {
        d = NEW(w->arena, V2Diag);
        d->related = notes ? alloc_zero(w->arena, notes * sizeof *d->related) : NULL;
        d->related_count = notes;
        r->diagnostic = d;
      }
    }
    if (!wire_bytes(w, &r->at->line, sizeof r->at->line) || !wire_bytes(w, &r->at->column, sizeof r->at->column) ||
        !wire_bytes(w, &r->code, sizeof r->code) || !wire_text(w, &r->rule) || !wire_text(w, &r->message))
      return false;
    for (size_t k = 0; d && k <= notes; k++) {
      V2Diag *part = k ? (V2Diag *)&d->related[k - 1] : d;
      /* v2の検査は、入れ子のメッセージも、関連情報の中の関連情報も作らない。作るようになったら黙って捨てずに失敗させる。 */
      if (part->child_count || (k && part->related_count))
        return false;
      if (!wire_bytes(w, &part->code, sizeof part->code) || !wire_bytes(w, &part->category, sizeof part->category) ||
          !wire_bytes(w, &part->line, sizeof part->line) || !wire_bytes(w, &part->column, sizeof part->column) ||
          !wire_text(w, &part->rule) || !wire_text(w, &part->message) || !wire_text(w, &part->file_name))
        return false;
    }
  }
}
#endif

/* 後回しにしたモジュールを検査し、中断した本体を再開する。検査は型グラフだけでなく、依存先のChecker、Signature、
   instance表にも書き込むので、スレッドでは共有できない。組ごとにforkし、copy-on-writeで全体を隔離する。
   どの組も同じ凍結済みの状態から始まり、組の分け方は入力だけで決まるので、結果は並列数にも完了順にも依存しない。 */
static void check_deferred(Traversal *t) {
  size_t started = 0;
  size_t *batch = alloc_zero(&t->program->p->arena, (t->queued + 1) * sizeof *batch);
  t->deferred = NULL;
  /* ここから先に中断しても、再開する機会がない。 */
  for (size_t i = 0; i < t->queued; i++)
    t->modules[t->queue[i]].suspend = false;
#ifndef _WIN32
  size_t loads[V2_MAX_BATCHES] = {0}, weight = 0;
  for (size_t i = 0; i < t->queued; i++)
    weight += t->units[t->queue[i]].ast.nodes_len;
  bool no_isolate = getenv("PULSEC_V2_NO_ISOLATE") != NULL;
  if (!no_isolate && v2_should_isolate(t->queued, weight))
    t->batches = v2_batch_count(t->queued);
  /* 重い階級から順に、そのとき最も軽い組へ入れる。同じ依存グループのモジュールは必ず同じ組へ入れる。 */
  size_t *group_weight = t->group_count ? alloc_zero(&t->program->p->arena, (t->group_count + 1) * sizeof *group_weight) : NULL;
  size_t *group_batch = t->group_count ? alloc_zero(&t->program->p->arena, (t->group_count + 1) * sizeof *group_batch) : NULL;
  bool *group_assigned = t->group_count ? alloc_zero(&t->program->p->arena, (t->group_count + 1) * sizeof *group_assigned) : NULL;
  if (t->group_count && t->group_of)
    for (size_t i = 0; i < t->queued; i++) {
      size_t g = t->group_of[t->queue[i]];
      if (g)
        group_weight[g] += t->units[t->queue[i]].ast.nodes_len;
    }
  for (uint32_t lower = t->batches ? UINT32_C(1) << 31 : 0; lower; lower >>= 1) {
    for (size_t g = 1; g <= t->group_count; g++) {
      if (!group_weight[g] || group_assigned[g] || !v2_batch_in_class((uint32_t)group_weight[g], lower))
        continue;
      size_t best = 0;
      for (size_t b = 1; b < t->batches; b++)
        if (loads[b] < loads[best])
          best = b;
      group_batch[g] = best;
      group_assigned[g] = true;
      loads[best] += group_weight[g];
    }
    for (size_t i = 0; i < t->queued; i++) {
      size_t g = t->group_of ? t->group_of[t->queue[i]] : 0;
      if (g)
        continue;
      uint32_t nodes = t->units[t->queue[i]].ast.nodes_len;
      if (!v2_batch_in_class(nodes, lower))
        continue;
      for (size_t b = 1; b < t->batches; b++)
        if (loads[b] < loads[batch[i]])
          batch[i] = b;
      loads[batch[i]] += nodes;
    }
  }
  if (t->batches && t->group_count && t->group_of)
    for (size_t i = 0; i < t->queued; i++) {
      size_t g = t->group_of[t->queue[i]];
      if (g)
        batch[i] = group_batch[g];
    }
  pid_t pids[V2_MAX_BATCHES] = {0};
  FILE *inputs[V2_MAX_BATCHES] = {0};
  bool sequential = getenv("PULSEC_SINGLE_THREAD") || getenv("PULSEC_V2_TRACE");
  size_t jobs = t->batches ? v2_batch_jobs(sequential ? 1 : (int64_t)sysconf(_SC_NPROCESSORS_ONLN), t->batches) : 0;
  size_t done = 0;
  bool forking = true;
  struct sigaction prev_term, prev_int, sa = {0};
  bool sigs_installed = false;
  if (t->batches) {
    for (size_t k = 0; k < V2_MAX_BATCHES; k++)
      g_v2_child_pids[k] = 0;
    g_v2_child_count = 0;
    sa.sa_handler = v2_forward_termination_signal;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGTERM, &sa, &prev_term);
    sigaction(SIGINT, &sa, &prev_int);
    sigs_installed = true;
  }
  while (done < started || (forking && started < t->batches)) {
    while (forking && started < t->batches && started - done < jobs) {
      int ends[2];
      if (pipe(ends)) {
        forking = false;
        break;
      }
      FILE *input = fdopen(ends[0], "r");
      if (input)
        fflush(NULL);
      pid_t parent_pid = getpid();
      pid_t pid = input ? fork() : -1;
      if (!pid) {
        signal(SIGTERM, SIG_DFL);
        signal(SIGINT, SIG_DFL);
#ifdef __linux__
        prctl(PR_SET_PDEATHSIG, SIGKILL);
        if (getppid() != parent_pid)
          _exit(1);
#else
        (void)parent_pid;
#endif
        /* 兄弟の読み口を持ち続けると、親が消えたときに兄弟がSIGPIPEで終われない。 */
        for (size_t k = done; k < started; k++)
          close(fileno(inputs[k]));
        close(ends[0]);
        /* 子プロセス内部でPass 2の多重forkを起こさない。 */
        setenv("PULSEC_V2_NO_ISOLATE", "1", 1);
        Wire out = {fdopen(ends[1], "w"), t->graph->arena, true};
        bool ok = out.file != NULL;
        for (size_t i = 0; ok && i < t->queued; i++)
          if (batch[i] == started)
            t->units[t->queue[i]].order = 0;
        for (size_t i = 0; ok && i < t->queued; i++) {
          if (batch[i] != started)
            continue;
          size_t index = t->queue[i];
          if (!t->units[index].order)
            check_unit(t, index, 0);
        }
        for (size_t i = 0; ok && i < t->queued; i++) {
          if (batch[i] != started)
            continue;
          size_t index = t->queue[i];
          ok = wire_module(&out, &t->units[index], &t->modules[index]);
        }
        if (!ok || fflush(out.file))
          _exit(2);
        _exit(0);
      }
      close(ends[1]);
      if (pid < 0) {
        if (input)
          fclose(input);
        else
          close(ends[0]);
        forking = false;
        break;
      }
      pids[started] = pid;
      g_v2_child_pids[started] = (sig_atomic_t)pid;
      inputs[started++] = input;
      g_v2_child_count = (sig_atomic_t)started;
    }
    if (done == started)
      break;
    /* 組の番号順に読む。後の組は、パイプが詰まっても順番が来るまで待つだけになる。 */
    Wire in = {inputs[done], &t->program->p->arena, false};
    bool ok = true;
    for (size_t i = 0; ok && i < t->queued; i++)
      if (batch[i] == done)
        ok = wire_module(&in, &t->units[t->queue[i]], &t->modules[t->queue[i]]);
    fclose(inputs[done]);
    int status = 0;
    pid_t waited;
    do {
      waited = waitpid(pids[done], &status, 0);
    } while (waited < 0 && errno == EINTR);
    pid_t expected_pid = pids[done];
    g_v2_child_pids[done] = 0;
    done++;
    if (ok && waited == expected_pid && WIFEXITED(status) && WEXITSTATUS(status) == 0)
      continue;
    /* 検査できなかった組を「問題なし」と扱わない。同じプロセスで落ちた場合と同じ終わり方にそろえる。 */
    for (size_t k = done; k < started; k++) {
      kill(pids[k], SIGKILL);
      while (waitpid(pids[k], NULL, 0) < 0 && errno == EINTR)
        continue;
      g_v2_child_pids[k] = 0;
    }
    g_v2_child_count = 0;
    if (sigs_installed) {
      sigaction(SIGTERM, &prev_term, NULL);
      sigaction(SIGINT, &prev_int, NULL);
    }
    fputs("pulsec-check-c: a checker process ended without a result\n", stderr);
    if (ok && waited == expected_pid && WIFSIGNALED(status)) {
      signal(WTERMSIG(status), SIG_DFL);
      raise(WTERMSIG(status));
    }
    exit(waited == expected_pid && WIFEXITED(status) && WEXITSTATUS(status) ? WEXITSTATUS(status) : 2);
  }
  if (sigs_installed) {
    g_v2_child_count = 0;
    sigaction(SIGTERM, &prev_term, NULL);
    sigaction(SIGINT, &prev_int, NULL);
  }
  /* forkが途中で失敗した場合、残りを親プロセスで連続実行するとバッチ間隔離が崩れる。辞退してtscへ回す。 */
  if (t->batches && started < t->batches) {
    for (size_t i = 0; i < t->queued; i++) {
      if (batch[i] < started)
        continue;
      Module *m = t->units[t->queue[i]].module;
      if (m) {
        m->unsupported = true;
        if (!m->unsupported_reason)
          m->unsupported_reason = "parallel worker creation failed";
      }
    }
    return;
  }
#endif
  /* 隔離しない場合は、このプロセスで順に検査する。 */
  for (size_t i = 0; i < t->queued; i++)
    if (batch[i] >= started)
      t->units[t->queue[i]].order = 0;
  for (size_t i = 0; i < t->queued; i++) {
    if (batch[i] < started)
      continue;
    if (!t->units[t->queue[i]].order)
      check_unit(t, t->queue[i], 0);
  }
}

void v2_run_project(Project *p) {
  const char *trace = getenv("PULSEC_C_V2_TRACE_DECLINE");
  bool tracing = trace && eq(trace, "1");
  Program program = {.p = p, .global_only = true};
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
      if (p->lint && eq(e->spec, "node:async_hooks") && has_node_declarations(&p->arena, m->path))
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
  uint32_t *pending_augmentations = NEW(&p->arena, uint32_t);
  for (size_t i = 0; i < p->count; i++) {
    modules[i].decline = "";
    modules[i].extended_lib = program.extended_lib;
    modules[i].pending_augmentations = pending_augmentations;
  }
  Traversal traversal = {.program = &program, .units = units, .modules = modules, .graph = &graph,
                         .stack = alloc_zero(&p->arena, (p->count + 1) * sizeof(size_t)),
                         .deferred = alloc_zero(&p->arena, (p->count + 1) * sizeof(bool)),
                         .queue = alloc_zero(&p->arena, (p->count + 1) * sizeof(size_t))};
  bool *imported = alloc_zero(&p->arena, (p->count + 1) * sizeof *imported);
  bool *extends_scope = alloc_zero(&p->arena, (p->count + 1) * sizeof *extends_scope);
  bool *augments = alloc_zero(&p->arena, (p->count + 1) * sizeof *augments);
  bool *augmented = alloc_zero(&p->arena, (p->count + 1) * sizeof *augmented);
  for (size_t i = 0; i < p->count; i++) {
    Module *m = p->files[i];
    for (Edge *e = m->edges; e; e = e->next)
      if (e->target && e->target->v2_index < p->count && units[e->target->v2_index].module == e->target)
        imported[e->target->v2_index] = true;
    if (m->unsupported)
      continue;
    const V2Ast *a = &units[i].ast;
    const char *src = m->source + (!strncmp(m->source, "\xef\xbb\xbf", 3) ? 3 : 0);
    V2AstNode root = a->nodes[a->root];
    for (uint32_t j = 0; j < root.child_count; j++) {
      V2AstNode n = a->nodes[a->children[root.first_child + j]];
      if (n.kind != KModuleDeclaration)
        continue;
      extends_scope[i] = true;
      uint32_t name = n.child_count > 1 ? a->children[n.first_child + 1] : V2_NONE;
      if (name == V2_NONE || a->nodes[name].kind != KStringLiteral)
        continue;
      /* declare moduleの拡張先は、拡張する側より先に検査を終えていなければならない。 */
      Module *target = augmentation_target(p, &p->arena, m,
          format(&p->arena, "%.*s", (int)a->atoms[name].length, src + a->atoms[name].start));
      if (target && target->v2_index < p->count && units[target->v2_index].module == target) {
        imported[target->v2_index] = true;
        augmented[target->v2_index] = true;
        augments[i] = true;
        ++*pending_augmentations;
      }
    }
  }
  for (size_t i = 0; i < p->count; i++)
    traversal.deferred[i] = v2_can_defer(p->files[i]->is_module, p->files[i]->declaration, p->files[i]->unsupported,
                                         imported[i], extends_scope[i]);
  /* 小さなプロジェクトでは隔離しないので、本体の検査も中断しない。 */
  size_t bodies = 0, weight = 0;
  for (size_t i = 0; i < p->count; i++) {
    modules[i].suspend = !p->files[i]->declaration && !p->files[i]->unsupported;
    bodies += modules[i].suspend;
    weight += modules[i].suspend ? units[i].ast.nodes_len : 0;
  }
  uint32_t reserved = v2_reserved_type_capacity(weight);
  if (reserved > graph.capacity) {
    V2Type *types = alloc_zero(&p->arena, reserved * sizeof *types);
    memcpy(types, graph.types, graph.count * sizeof *types);
    graph.types = types;
    graph.capacity = reserved;
  }
  if (getenv("PULSEC_V2_NO_ISOLATE") || !v2_should_isolate(bodies, weight))
    for (size_t i = 0; i < p->count; i++)
      modules[i].suspend = false;
  else if (p->count >= 8) {
    /* 互いに素な入口クラスタから到達される上方閉包サブグラフをグループ単位で後回しにする。
       任意のグループ外モジュールからは一切importされないことが上方閉包性から保証される。 */
    traversal.group_of = alloc_zero(&p->arena, (p->count + 1) * sizeof *traversal.group_of);
    bool *pinned = alloc_zero(&p->arena, (p->count + 1) * sizeof *pinned);
    size_t *stk = alloc_zero(&p->arena, (p->count + 1) * sizeof *stk);
    size_t sp = 0;
    for (size_t i = 0; i < p->count; i++) {
      if (!p->files[i]->is_module || p->files[i]->declaration || p->files[i]->unsupported ||
          extends_scope[i] || augmented[i] || augments[i]) {
        pinned[i] = true;
        stk[sp++] = i;
      }
    }
    while (sp) {
      size_t u = stk[--sp];
      for (Edge *e = p->files[u]->edges; e; e = e->next) {
        if (!e->target) continue;
        size_t v = e->target->v2_index;
        if (v < p->count && units[v].module == e->target && !pinned[v]) {
          pinned[v] = true;
          stk[sp++] = v;
        }
      }
    }
    uint32_t *in_deg = alloc_zero(&p->arena, (p->count + 1) * sizeof *in_deg);
    size_t unpinned_weight = 0;
    for (size_t u = 0; u < p->count; u++) {
      if (pinned[u]) continue;
      unpinned_weight += units[u].ast.nodes_len;
      for (Edge *e = p->files[u]->edges; e; e = e->next) {
        if (!e->target) continue;
        size_t v = e->target->v2_index;
        if (v < p->count && v != u && units[v].module == e->target && !pinned[v])
          in_deg[v]++;
      }
    }
    size_t roots[256];
    size_t nroots = 0;
    bool too_many_roots = false;
    for (size_t u = 0; u < p->count; u++)
      if (!pinned[u] && in_deg[u] == 0) {
        if (nroots < 256)
          roots[nroots++] = u;
        else {
          too_many_roots = true;
          break;
        }
      }
    if (!too_many_roots && nroots >= 2 && unpinned_weight > 0) {
      typedef struct { uint64_t w[4]; } Mask256;
      Mask256 *reach = alloc_zero(&p->arena, (p->count + 1) * sizeof *reach);
      for (size_t ri = 0; ri < nroots; ri++) {
        size_t word = ri >> 6;
        uint64_t bit = UINT64_C(1) << (ri & 63u);
        sp = 0;
        reach[roots[ri]].w[word] |= bit;
        stk[sp++] = roots[ri];
        while (sp) {
          size_t u = stk[--sp];
          for (Edge *e = p->files[u]->edges; e; e = e->next) {
            if (!e->target) continue;
            size_t v = e->target->v2_index;
            if (v < p->count && units[v].module == e->target && !pinned[v] && !(reach[v].w[word] & bit)) {
              reach[v].w[word] |= bit;
              stk[sp++] = v;
            }
          }
        }
      }
      /* どのin_deg==0の入口からも到達しないトップレベル循環とその依存先は親に固定する。 */
      sp = 0;
      for (size_t u = 0; u < p->count; u++) {
        if (!pinned[u] && !(reach[u].w[0] | reach[u].w[1] | reach[u].w[2] | reach[u].w[3])) {
          pinned[u] = true;
          stk[sp++] = u;
        }
      }
      while (sp) {
        size_t u = stk[--sp];
        for (Edge *e = p->files[u]->edges; e; e = e->next) {
          if (!e->target) continue;
          size_t v = e->target->v2_index;
          if (v < p->count && units[v].module == e->target && !pinned[v]) {
            pinned[v] = true;
            stk[sp++] = v;
          }
        }
      }
      Mask256 chosen[64];
      size_t nchosen = 0;
      Mask256 used_roots = {{0, 0, 0, 0}};
      size_t max_group_w = (unpinned_weight * 45u) / 100u;
      for (;;) {
        Mask256 best_mask = {{0, 0, 0, 0}};
        size_t best_w = 0;
        unsigned best_pop = 257;
        for (size_t u = 0; u < p->count; u++) {
          if (pinned[u]) continue;
          Mask256 r = reach[u];
          if (!(r.w[0] | r.w[1] | r.w[2] | r.w[3])) continue;
          if ((r.w[0] & used_roots.w[0]) | (r.w[1] & used_roots.w[1]) |
              (r.w[2] & used_roots.w[2]) | (r.w[3] & used_roots.w[3]))
            continue;
          size_t w = 0;
          for (size_t v = 0; v < p->count; v++) {
            if (pinned[v]) continue;
            Mask256 rv = reach[v];
            if ((rv.w[0] | rv.w[1] | rv.w[2] | rv.w[3]) &&
                ((rv.w[0] & ~r.w[0]) | (rv.w[1] & ~r.w[1]) |
                 (rv.w[2] & ~r.w[2]) | (rv.w[3] & ~r.w[3])) == 0)
              w += units[v].ast.nodes_len;
          }
          if (w == 0 || w > max_group_w) continue;
          unsigned pop = 0;
          for (unsigned k = 0; k < 4; k++)
            for (uint64_t tmp = r.w[k]; tmp; tmp &= tmp - 1) pop++;
          if (w > best_w || (w == best_w && pop < best_pop)) {
            best_w = w;
            best_pop = pop;
            best_mask = r;
          }
        }
        if (!(best_mask.w[0] | best_mask.w[1] | best_mask.w[2] | best_mask.w[3]) || nchosen >= 64)
          break;
        chosen[nchosen++] = best_mask;
        for (unsigned k = 0; k < 4; k++)
          used_roots.w[k] |= best_mask.w[k];
      }
      if (nchosen >= 2) {
        traversal.group_count = nchosen;
        for (size_t u = 0; u < p->count; u++) {
          if (pinned[u]) continue;
          Mask256 ru = reach[u];
          if (!(ru.w[0] | ru.w[1] | ru.w[2] | ru.w[3])) continue;
          for (size_t g = 0; g < nchosen; g++) {
            if (((ru.w[0] & ~chosen[g].w[0]) | (ru.w[1] & ~chosen[g].w[1]) |
                 (ru.w[2] & ~chosen[g].w[2]) | (ru.w[3] & ~chosen[g].w[3])) == 0) {
              traversal.deferred[u] = true;
              traversal.group_of[u] = g + 1;
              break;
            }
          }
        }
      }
    }
  }
  for (size_t i = 0; i < p->count; i++)
    if (p->files[i]->declaration && !p->files[i]->is_module)
      check_unit(&traversal, i, 0);
  /* 足したメンバーを使うモジュールは、拡張する側をimportしているとは限らない。拡張先、拡張する側の順に済ませる。
     拡張する側も、拡張先をimportしているとは限らない。 */
  for (size_t i = 0; i < p->count; i++)
    if (augmented[i])
      check_unit(&traversal, i, 0);
  for (size_t i = 0; i < p->count; i++)
    if (augments[i]) {
      /* 別の拡張が足したメンバー（.name）を使う拡張は、その拡張の後に調べる。 */
      for (size_t j = 0; j < p->count; j++) {
        if (j == i || !augments[j])
          continue;
        const V2Ast *a = &units[j].ast;
        const char *src = p->files[j]->source + (!strncmp(p->files[j]->source, "\xef\xbb\xbf", 3) ? 3 : 0);
        bool used = false;
        for (uint32_t k = 0; !used && k < a->nodes_len; k++) {
          V2AstNode n = a->nodes[k];
          if ((n.kind != KMethodSignature && n.kind != KPropertySignature) || !n.child_count || n.parent == V2_NONE)
            continue;
          uint32_t block = a->nodes[n.parent].parent, name = a->children[n.first_child];
          if (block == V2_NONE || a->nodes[block].kind != KModuleBlock || a->nodes[name].kind != KIdentifier)
            continue;
          used = strstr(p->files[i]->source, format(&p->arena, ".%.*s", (int)a->atoms[name].length, src + a->atoms[name].start));
        }
        if (used)
          check_unit(&traversal, j, 0);
      }
      check_unit(&traversal, i, 0);
    }
  for (size_t i = 0; i < p->count; i++)
    check_unit(&traversal, i, 0);
  check_deferred(&traversal);
  for (size_t i = 0; i < p->count; i++) {
    if (!p->files[i]->unsupported)
      continue;
    if (*modules[i].decline)
      p->files[i]->unsupported_reason = modules[i].decline;
    else if (!p->files[i]->unsupported_reason)
      p->files[i]->unsupported_reason = p->files[i]->unresolved && p->files[i]->unresolved_spec
                                      ? format(&p->arena, "unresolved import '%s'", p->files[i]->unresolved_spec)
                                      : units[i].ast.diag_len ? "parse failed"
                                      : units[i].prepared ? "component failed" : "module preparation failed";
  }
  if (getenv("PULSEC_V2_TYPE_STATS"))
    fprintf(stderr, "types=%u size=%zu modules=%zu deferred=%zu batches=%zu\n", graph.count, sizeof(V2Type),
            p->count, traversal.queued, traversal.batches);
  if (tracing) {
    for (size_t i = 0; i < p->count; i++) {
      if (!p->files[i]->unsupported)
        continue;
      if (*modules[i].decline)
        fprintf(stderr, "[v2-decline] %s\n", modules[i].decline);
      else
        fprintf(stderr, "[v2-decline] %s:1:1 KindSourceFile %s\n", p->files[i]->path,
                units[i].ast.diag_len ? "parse failed" : units[i].prepared ? "component failed" : "module preparation failed");
    }
  }
  for (size_t i = 0; i < p->count; i++)
    v2_free_ast(&units[i].ast);
}
