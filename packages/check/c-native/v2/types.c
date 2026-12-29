#include "types.h"
#include "pal.h"
#include <errno.h>
#include <stdlib.h>

/* 型グラフのコピー間で未変更のページを共有する。 */
enum { INSTANCE_PAGES = 1024, INSTANCE_SLOTS = 1024 };
struct InstancePage {
  Instantiated *slots[INSTANCE_SLOTS];
};
typedef struct InstanceUndo {
  unsigned page, slot;
  Instantiated *entry;
  struct InstanceUndo *prev;
} InstanceUndo;
typedef struct {
  InstanceUndo *head;
  unsigned used;
  InstanceUndo inline_buf[64];
} InstanceTx;

static uint32_t v2_next_type_capacity(uint32_t cap)
  _ensures((cap >= 1048576u ==> return == 0u) &&
           (cap < 1048576u ==> (return > cap && return <= 1048576u)))
{
  if (cap >= (1u << 20))
    return 0u;
  /* 古い配列もアリーナに残るため、大きなグラフでは再コピーの回数を抑える。 */
  if (cap >= (1u << 19))
    return 1u << 20;
  if (cap >= (1u << 17))
    return cap * 2u;
  if (cap >= 8192u)
    return cap * 8u;
  return cap ? cap * 2u : 64u;
}

TypeId v2_type(TypeGraph *g, V2Type t) {
  if (g->unions && g->unions->indexed > g->count)
    g->unions->indexed = g->count;
  if (g->names && g->names->indexed > g->count)
    g->names->indexed = g->count;
  if (g->count == g->capacity) {
    uint32_t next_cap = v2_next_type_capacity(g->capacity);
    if (!next_cap)
      return TYPE_POISON;
    g->capacity = next_cap;
    V2Type *types = alloc_zero(g->arena, g->capacity * sizeof *types);
    if (g->count)
      memcpy(types, g->types, g->count * sizeof *types);
    g->types = types;
  }
  if (g->next_uid)
    t.uid = ++(*g->next_uid);
  t.ground = false;
  if (!t.incomplete) {
    if (t.kind == TYPE_LITERAL || t.kind == TYPE_ENUM || t.kind == TYPE_UNIQUE || t.kind == TYPE_LIB) {
      t.ground = true;
    } else if (t.kind == TYPE_UNION && t.display && t.count > 0) {
      bool gr = true;
      for (uint32_t i = 0; gr && i < t.count; i++) {
        TypeId mid = t.display[i];
        gr = (mid > TYPE_POISON && mid < TYPE_LITERAL) || (mid < g->count && g->types[mid].ground);
      }
      t.ground = gr;
    } else if ((t.kind == TYPE_ARRAY || t.kind == TYPE_PROMISE) &&
               !t.properties && !t.signature && !t.number_index && !t.construct && !t.heritage && !t.application) {
      TypeId bid = t.base;
      t.ground = (bid > TYPE_POISON && bid < TYPE_LITERAL) || (bid < g->count && g->types[bid].ground);
    } else if ((t.kind == TYPE_TUPLE || t.kind == TYPE_COLLECTION) &&
               !t.properties && !t.signature && !t.number_index && !t.construct && !t.heritage && !t.application) {
      bool gr = !t.base || (t.base > TYPE_POISON && t.base < TYPE_LITERAL) || (t.base < g->count && g->types[t.base].ground);
      for (uint32_t i = 0; gr && i < t.count; i++) {
        TypeId mid = t.members[i];
        gr = (mid > TYPE_POISON && mid < TYPE_LITERAL) || (mid < g->count && g->types[mid].ground);
      }
      t.ground = gr;
    }
  }
  g->types[g->count] = t;
  return g->count++;
}

void v2_types_init(TypeGraph *g, Arena *arena) {
  *g = (TypeGraph){.arena = arena, .next_uid = NEW(arena, uint32_t), .relations_epoch = NEW(arena, uint64_t),
                   .maybe_epoch = NEW(arena, uint64_t)};
  *g->relations_epoch = 1;
  *g->maybe_epoch = 1;
  for (unsigned i = 0; i < TYPE_LITERAL; i++)
    v2_type(g, (V2Type){.kind = i});
}

static int v2_compare_type_ids(TypeId x, TypeId y)
  _ensures((x < y ==> return == -1) && (x == y ==> return == 0) && (x > y ==> return == 1))
{
  if (x < y)
    return -1;
  if (x > y)
    return 1;
  return 0;
}

static int compare_ids(const void *a, const void *b) {
  return v2_compare_type_ids(*(const TypeId *)a, *(const TypeId *)b);
}

typedef struct UnionEntry {
  TypeId id;
  struct UnionEntry *next;
} UnionEntry;

static unsigned union_bucket(_array const TypeId *members, uint32_t count)
  _requires(members._length >= count)
  _ensures(return < 65536u)
{
  uint32_t hash = count;
  uint32_t i = 0;
  while (i < count)
    _invariant(_live(i) && _live(hash))
    _invariant(i <= count && members._length >= count)
    _decreases(count - i)
  {
    hash = hash * 16777619u ^ members[i];
    i++;
  }
  return hash % UNION_BUCKETS;
}

static size_t v2_union_add_count(size_t total, uint32_t add)
  _requires(total <= 4096u)
  _ensures(return <= 4097u &&
           (return <= 4096u ==> (return == total + (size_t)add && return >= total)))
{
  if (add > 4096u || total > 4096u - (size_t)add)
    return 4097u;
  return total + (size_t)add;
}

static uint32_t v2_find_type_id(_array const TypeId *arr, uint32_t n, TypeId id)
  _requires(arr._length >= n)
  _ensures(return <= n && (return < n ==> arr[return] == id))
{
  uint32_t k = 0;
  while (k < n && arr[k] != id)
    _invariant(_live(k))
    _invariant(k <= n && arr._length >= n)
    _decreases(n - k)
  {
    k++;
  }
  return k;
}

static void v2_instance_slot(unsigned hash, _out unsigned *out_page, _out unsigned *out_slot)
  _ensures(*out_page < 1024u && *out_slot < 1024u)
{
  *out_page = (hash / INSTANCE_SLOTS) % INSTANCE_PAGES;
  *out_slot = hash % INSTANCE_SLOTS;
}

/* Forward aliases can become unions after their slots were indexed. */
void v2_index_union(TypeGraph *g, TypeId id) {
  struct UnionIndex *index = g->unions;
  if (!index || id >= index->indexed)
    return;
  const V2Type *t = &g->types[id];
  unsigned bucket = union_bucket(t->members, t->count);
  UnionEntry *entry = NEW(g->arena, UnionEntry);
  *entry = (UnionEntry){id, index->buckets[bucket]};
  index->buckets[bucket] = entry;
}

TypeId v2_union(TypeGraph *g, const TypeId *input, uint32_t count) {
  bool any = false;
  size_t total = 0;
  for (uint32_t i = 0; i < count; i++) {
    if (input[i] == TYPE_POISON || input[i] >= g->count || g->types[input[i]].kind == TYPE_POISON)
      return TYPE_POISON;
    any |= input[i] == TYPE_ANY;
    V2Type t = g->types[input[i]];
    total = v2_union_add_count(total, t.kind == TYPE_UNION ? t.count : 1u);
    if (total > 4096)
      return TYPE_POISON;
  }
  if (any)
    return TYPE_ANY;
  if (!total)
    return TYPE_NEVER;
  if (count == 2 && input[0] != input[1] &&
      input[0] != TYPE_UNKNOWN && input[1] != TYPE_UNKNOWN &&
      input[0] != TYPE_NEVER && input[1] != TYPE_NEVER) {
    V2Type t0 = g->types[input[0]], t1 = g->types[input[1]];
    if (t0.kind != TYPE_UNION && t1.kind != TYPE_UNION &&
        t0.kind != TYPE_LITERAL && t1.kind != TYPE_LITERAL &&
        t0.kind != TYPE_TEMPLATE && t1.kind != TYPE_TEMPLATE) {
      TypeId m2[2] = {input[0] < input[1] ? input[0] : input[1],
                      input[0] < input[1] ? input[1] : input[0]};
      if (g->unions && g->unions->indexed > g->count)
        g->unions->indexed = g->count;
      if (!g->unions)
        g->unions = NEW(g->arena, struct UnionIndex);
      struct UnionIndex *idx = g->unions;
      while (idx->indexed < g->count) {
        TypeId id = idx->indexed++;
        if (g->types[id].kind == TYPE_UNION)
          v2_index_union(g, id);
      }
      TypeId match = 0;
      for (UnionEntry *e = idx->buckets[union_bucket(m2, 2)]; e; e = e->next) {
        if (e->id >= g->count)
          continue;
        const V2Type *t = &g->types[e->id];
        if ((!match || e->id < match) && t->kind == TYPE_UNION && t->count == 2 &&
            t->members[0] == m2[0] && t->members[1] == m2[1])
          match = e->id;
      }
      if (match)
        return match;
      TypeId *d = alloc_zero(g->arena, 2 * sizeof *d);
      TypeId *m = alloc_zero(g->arena, 2 * sizeof *m);
      d[0] = input[0]; d[1] = input[1];
      m[0] = m2[0]; m[1] = m2[1];
      return v2_type(g, (V2Type){.kind = TYPE_UNION, .members = m, .display = d, .count = 2});
    }
  }
  TypeId display_buf[128], members_buf[128];
  TypeId *display = total <= 128 ? display_buf : alloc_zero(g->arena, total * sizeof *display);
  uint32_t n = 0;
  /* One bit per id modulo 4096: a clear bit proves the id is new, so only
     possible duplicates pay for the linear search. */
  uint64_t seen[64] = {0};
  for (uint32_t i = 0; i < count; i++) {
    V2Type t = g->types[input[i]];
    bool nested = t.kind == TYPE_UNION;
    for (uint32_t j = 0; j < (nested ? t.count : 1); j++) {
      TypeId id = nested ? t.display[j] : input[i];
      if (id == TYPE_UNKNOWN)
        return TYPE_UNKNOWN;
      if (id == TYPE_NEVER)
        continue;
      uint64_t bit = UINT64_C(1) << (id % 64u), *word = &seen[id / 64u % 64u];
      if (!(*word & bit) || v2_find_type_id(display, n, id) == n) {
        *word |= bit;
        display[n++] = id;
      }
    }
  }
  uint32_t kept = 0;
  /* Literal members usually share one primitive base. Compaction drops only
     literals and templates, so one lookup answers for every later member. */
  TypeId base = UINT32_MAX;
  bool base_present = false;
  for (uint32_t i = 0; i < n; i++) {
    V2Type part = g->types[display[i]];
    bool redundant = false;
    if (part.kind == TYPE_LITERAL || part.kind == TYPE_TEMPLATE) {
      if (part.base != base) {
        base = part.base;
        base_present = v2_find_type_id(display, n, base) < n;
      }
      redundant = base_present;
    }
    if (!redundant)
      display[kept++] = display[i];
  }
  n = kept;
  if (n < 2)
    return n ? display[0] : TYPE_NEVER;
  TypeId *members = n <= 128 ? members_buf : alloc_zero(g->arena, n * sizeof *members);
  memcpy(members, display, n * sizeof *members);
  if (n <= 32) {
    for (uint32_t i = 1; i < n; i++) {
      TypeId key = members[i];
      uint32_t j = i;
      while (j > 0 && members[j - 1] > key) {
        members[j] = members[j - 1];
        j--;
      }
      members[j] = key;
    }
  } else {
    qsort(members, n, sizeof *members, compare_ids);
  }
  /* Preserve the earliest matching slot, including aliases completed in
     place. Forward declarations may enter the index out of order. */
  if (g->unions && g->unions->indexed > g->count)
    g->unions->indexed = g->count;
  if (!g->unions)
    g->unions = NEW(g->arena, struct UnionIndex);
  struct UnionIndex *index = g->unions;
  while (index->indexed < g->count) {
    TypeId id = index->indexed++;
    const V2Type *t = &g->types[id];
    if (t->kind != TYPE_UNION)
      continue;
    v2_index_union(g, id);
  }
  TypeId match = 0;
  for (UnionEntry *e = index->buckets[union_bucket(members, n)]; e; e = e->next) {
    if (e->id >= g->count)
      continue;
    const V2Type *t = &g->types[e->id];
    if ((!match || e->id < match) && t->kind == TYPE_UNION && t->count == n && !memcmp(t->members, members, n * sizeof *members))
      match = e->id;
  }
  if (match)
    return match;
  if (display == display_buf) {
    TypeId *d = alloc_zero(g->arena, n * sizeof *d);
    memcpy(d, display_buf, n * sizeof *d);
    display = d;
  }
  if (members == members_buf) {
    TypeId *m = alloc_zero(g->arena, n * sizeof *m);
    memcpy(m, members_buf, n * sizeof *m);
    members = m;
  }
  return v2_type(g, (V2Type){.kind = TYPE_UNION, .members = members, .display = display, .count = n});
}

static bool same_mapper(const TypeGraph *g, const TypeMapper *a, const TypeMapper *b) {
  while (a != b && a && b && a->parameter == b->parameter && a->argument == b->argument &&
         b->argument < g->count && a->arg_uid == g->types[b->argument].uid) {
    a = a->next;
    b = b->next;
  }
  return a == b;
}

static bool closed_application(TypeGraph *g, TypeId id, unsigned depth) {
  if (id < TYPE_LITERAL)
    return id != TYPE_POISON;
  V2Type t = g->types[id];
  if (depth >= 8 || t.kind != TYPE_APPLICATION || !t.count)
    return false;
  for (uint32_t i = 0; i < t.count; i++)
    if (!closed_application(g, t.members[i], depth + 1))
      return false;
  return true;
}

/* Install record placeholders in the local substitution before following
   their properties. Publish only after the entire substitution succeeds. */
static TypeId substitute(TypeGraph *g, TypeId source, TypeMapper mapper, unsigned mapper_hash, InstanceTx *pending, unsigned depth) {
  if (depth >= 128 || source >= g->count || source <= TYPE_POISON)
    return source == TYPE_POISON || depth >= 128 || source >= g->count ? TYPE_POISON : source;
  if (source < TYPE_LITERAL)
    return source;
  if (!mapper.next) {
    if (source == mapper.parameter)
      return mapper.argument;
  } else {
    for (const TypeMapper *m = &mapper; m; m = m->next)
      if (source == m->parameter)
        return m->argument;
  }
  const V2Type *tp = &g->types[source];
  if (tp->ground)
    return source;
  if (tp->kind == TYPE_LITERAL || tp->kind == TYPE_ENUM || tp->kind == TYPE_UNIQUE || tp->kind == TYPE_LIB)
    return source;
  /* A non-generic forward alias has no free parameters to substitute.
     Keep its slot so completion in the owning module updates this use. */
  if (tp->incomplete && tp->kind == TYPE_DEFERRED && !tp->aliasCount && !tp->parameter)
    return source;
  /* Substitution cannot change the element of a primitive array. */
  if (tp->kind == TYPE_ARRAY && tp->base < TYPE_LITERAL)
    return source;
  /* A reserved formal not captured by the mapper keeps its identity.
     The owning declaration will complete its bound and default. */
  if (tp->incomplete && tp->kind == TYPE_PARAMETER)
    return source;
  /* A closed top-level alias has no free parameters. Copies may introduce new ones. */
  if ((tp->kind == TYPE_RECORD || tp->kind == TYPE_UNION) && tp->closed_alias == source)
    return source;
  /* Preserve the identity of named interfaces without type parameters. */
  if (tp->kind == TYPE_RECORD && tp->literal && !tp->projected_keys && !tp->parameter && !tp->parameter_count)
    return source;
  /* Preserve the nominal identity of named class constructors. */
  if (tp->kind == TYPE_CLASS && tp->literal)
    return source;
  if (tp->incomplete)
    return TYPE_POISON;
  /* 同じ実引数を異なる仮引数に渡す場合も分散させ、登録時にも同じハッシュを使う。 */
  unsigned hash = (mapper_hash ^ source) * 2654435761u;
  bool cache_def = (tp->kind == TYPE_DEFERRED || tp->kind == TYPE_INDEXED) && !tp->incomplete;
  bool l1_checked = tp->kind == TYPE_UNION || tp->kind == TYPE_ARRAY || tp->kind == TYPE_PROMISE ||
      tp->kind == TYPE_FUNCTION || tp->kind == TYPE_CLASS || tp->kind == TYPE_TUPLE || tp->kind == TYPE_COLLECTION ||
      (tp->kind == TYPE_RECORD && !tp->application) || tp->kind == TYPE_APPLICATION || cache_def;
  unsigned l1_page = 0, l1_slot = 0;
  Instantiated *l1_head = NULL;
  if (l1_checked) {
    v2_instance_slot(hash, &l1_page, &l1_slot);
    uint32_t source_uid = tp->uid;
    l1_head = (g->instances && g->instances[l1_page]) ? g->instances[l1_page]->slots[l1_slot] : NULL;
    for (Instantiated *i = l1_head; i; i = i->next)
      if (i->source == source && i->source_uid == source_uid &&
          same_mapper(g, &i->mapper, &mapper) &&
          (i->result == TYPE_POISON || (i->result < g->count && g->types[i->result].uid == i->result_uid))) {
        if (i->result == TYPE_POISON && tp->kind == TYPE_UNION) {
          i->result = v2_type(g, (V2Type){.kind = TYPE_DEFERRED, .incomplete = true});
          if (i->result != TYPE_POISON)
            i->result_uid = g->types[i->result].uid;
        }
        i->hit = true;
        return i->result;
      }
  }
  V2Type t = *tp;
  if (t.kind == TYPE_PARAMETER && t.parameter && g->types[t.base].kind == TYPE_RECORD)
    for (const TypeMapper *m = &mapper; m; m = m->next)
      if (m->parameter == t.parameter && g->types[m->argument].kind == TYPE_RECORD)
        return m->argument;
  /* An interface instantiated with primitive arguments is closed under further substitution. */
  if (t.kind == TYPE_RECORD && t.application) {
    V2Type app = g->types[t.application];
    bool closed = app.kind == TYPE_APPLICATION && app.count;
    for (uint32_t j = 0; closed && j < app.count; j++)
      closed = closed_application(g, app.members[j], 0);
    if (closed)
      return source;
    /* A parameter rename leaves closed arguments and empty defaults intact. */
    if (!mapper.next && !t.fresh && !t.incomplete && app.kind == TYPE_APPLICATION &&
        g->types[mapper.argument].kind == TYPE_PARAMETER && app.count > 1 && app.members[0] == mapper.parameter) {
      bool stable = true, has_default = false;
      for (uint32_t j = 1; stable && j < app.count; j++) {
        V2Type arg = g->types[app.members[j]];
        bool empty = arg.kind == TYPE_RECORD && !arg.properties && !arg.signature && !arg.base &&
            !arg.number_index && !arg.construct && !arg.heritage && !arg.incomplete && !arg.intersection && !arg.parameter;
        has_default |= empty;
        stable = empty || closed_application(g, app.members[j], 0);
      }
      if (stable && has_default) {
        TypeId *items = alloc_zero(g->arena, app.count * sizeof *items);
        memcpy(items, app.members, app.count * sizeof *items);
        items[0] = mapper.argument;
        app.members = items;
        return v2_type(g, app);
      }
    }
  }
  /* A top-level function cannot capture the enclosing interface's parameters. */
  if (t.kind == TYPE_FUNCTION && t.module_function) {
    bool own = false;
    for (const TypeMapper *m = &mapper; m; m = m->next)
      for (Signature *sig = t.signature; sig; sig = sig->overload)
        for (uint32_t k = 0; k < sig->type_count; k++)
          own |= sig->type_params[k] == m->parameter;
    if (!own)
      return source;
  }
  if (t.kind == TYPE_INDEXED) {
    TypeId object = substitute(g, t.base, mapper, mapper_hash, pending, depth + 1);
    TypeId key = substitute(g, t.parameter, mapper, mapper_hash, pending, depth + 1);
    if (object == TYPE_POISON || key == TYPE_POISON)
      return TYPE_POISON;
    V2Type receiver = g->types[object], index = g->types[key];
    if (t.literal && (eq(t.literal, "Parameters") || eq(t.literal, "ConstructorParameters")) &&
        receiver.kind != TYPE_PARAMETER && receiver.kind != TYPE_INDEXED) {
      Signature *sig = receiver.signature;
      if (receiver.kind != (eq(t.literal, "Parameters") ? TYPE_FUNCTION : TYPE_CLASS) ||
          !sig || sig->generic || sig->overload || sig->rest || index.kind != TYPE_LITERAL || index.base != TYPE_NUMBER)
        return TYPE_POISON;
      if (!index.literal || index.literal[0] < '0' || index.literal[0] > '9')
        return TYPE_POISON;
      char *end = NULL;
      errno = 0;
      unsigned long k = strtoul(index.literal, &end, 10);
      if (errno == ERANGE || end == index.literal || *end != '\0')
        return TYPE_POISON;
      return k < sig->count ? sig->parameters[k] : TYPE_POISON;
    }
    V2Type original = g->types[t.base];
    if (original.kind == TYPE_DEFERRED && original.literal && eq(original.literal, "InstanceType") &&
        receiver.kind == TYPE_RECORD && index.kind == TYPE_LITERAL && index.base == TYPE_STRING) {
      for (Property *p = receiver.properties; p; p = p->next)
        if (eq(p->name, index.literal) && !p->optional && !p->owner)
          return p->type;
      return TYPE_POISON;
    }
    if (object == TYPE_ANY && g->types[key].kind == TYPE_LITERAL)
      return object;
    if (key == TYPE_NUMBER && g->types[object].kind == TYPE_ARRAY)
      return g->types[object].base;
    if (key == TYPE_NUMBER && g->types[object].kind == TYPE_TUPLE)
      return g->types[object].count ? v2_union(g, g->types[object].members, g->types[object].count) : TYPE_NEVER;
    if (object == t.base && key == t.parameter)
      return source;
    t.base = object;
    t.parameter = key;
    if (t.default_type)
      t.default_type = substitute(g, t.default_type, mapper, mapper_hash, pending, depth + 1);
    if (t.default_type == TYPE_POISON)
      return TYPE_POISON;
    TypeId res = v2_type(g, t);
    if (res != TYPE_POISON) {
      unsigned pg = 0, sl = 0;
      v2_instance_slot(hash, &pg, &sl);
      Instantiated *hd = (g->instances && g->instances[pg]) ? g->instances[pg]->slots[sl] : NULL;
      Instantiated *en = NEW(g->arena, Instantiated);
      *en = (Instantiated){source, res, g->types[source].uid, g->types[res].uid, mapper, hd};
      if (!g->instances)
        g->instances = alloc_zero(g->arena, INSTANCE_PAGES * sizeof *g->instances);
      if (!g->instances[pg])
        g->instances[pg] = NEW(g->arena, struct InstancePage);
      g->instances[pg]->slots[sl] = en;
      InstanceUndo *un = pending->used < 64 ? &pending->inline_buf[pending->used++] : NEW(g->arena, InstanceUndo);
      *un = (InstanceUndo){pg, sl, en, pending->head};
      pending->head = un;
    }
    return res;
  }
  if (t.kind == TYPE_APPLICATION) {
    V2Type target = g->types[t.base];
    if (target.incomplete && t.count && !target.parameter_count) {
      TypeId *items = alloc_zero(g->arena, t.count * sizeof *items);
      bool unchanged = true;
      for (uint32_t j = 0; j < t.count; j++) {
        items[j] = substitute(g, t.members[j], mapper, mapper_hash, pending, depth + 1);
        if (items[j] == TYPE_POISON)
          return TYPE_POISON;
        unchanged &= items[j] == t.members[j];
      }
      if (unchanged)
        return source;
      t.members = items;
      return v2_type(g, t);
    }
    if (!t.count || t.count != target.parameter_count || !target.parameters)
      return TYPE_POISON;
    TypeMapper single;
    TypeMapper *args = t.count == 1 ? &single : alloc_zero(g->arena, t.count * sizeof *args);
    for (uint32_t j = 0; j < t.count; j++) {
      TypeId arg = substitute(g, t.members[j], mapper, mapper_hash, pending, depth + 1);
      if (arg == TYPE_POISON)
        return TYPE_POISON;
      args[j] = (TypeMapper){target.parameters[j], arg, j + 1 < t.count ? &args[j + 1] : NULL, g->types[arg].uid};
    }
    bool unchanged = true;
    for (uint32_t j = 0; j < t.count; j++)
      unchanged &= args[j].argument == t.members[j];
    if (unchanged)
      return source;
    /* A recursive application can change arguments at every level.
       Preserve the application and instantiate its members on demand. */
    bool recursive = false;
    if (depth >= 16)
      for (const TypeMapper *m = &mapper; m; m = m->next)
        recursive |= m->parameter == target.parameters[0];
    /* Keep open callable interfaces symbolic until the enclosing class is specialized. */
    for (uint32_t j = 0; target.signature && j < t.count; j++)
      recursive |= g->types[args[j].argument].kind == TYPE_PARAMETER;
    if (depth >= 3 && !target.signature && !target.construct && !target.base) {
      unsigned methods = 0;
      for (Property *p = target.properties; p; p = p->next) {
        if (g->types[p->type].signature && ++methods == 32) {
          recursive = true;
          break;
        }
      }
    }
    if ((t.count >= 2 && depth >= 5) || recursive || target.lazy || target.incomplete || (target.heritage && g->types[target.heritage].kind == TYPE_RECORD)) {
      t.members = alloc_zero(g->arena, t.count * sizeof *t.members);
      for (uint32_t j = 0; j < t.count; j++)
        t.members[j] = args[j].argument;
      TypeId res = v2_type(g, t);
      if (res != TYPE_POISON) {
        unsigned pg = 0, sl = 0;
        v2_instance_slot(hash, &pg, &sl);
        Instantiated *hd = (g->instances && g->instances[pg]) ? g->instances[pg]->slots[sl] : NULL;
        Instantiated *en = NEW(g->arena, Instantiated);
        *en = (Instantiated){source, res, g->types[source].uid, g->types[res].uid, mapper, hd};
        if (!g->instances)
          g->instances = alloc_zero(g->arena, INSTANCE_PAGES * sizeof *g->instances);
        if (!g->instances[pg])
          g->instances[pg] = NEW(g->arena, struct InstancePage);
        g->instances[pg]->slots[sl] = en;
        InstanceUndo *un = pending->used < 64 ? &pending->inline_buf[pending->used++] : NEW(g->arena, InstanceUndo);
        *un = (InstanceUndo){pg, sl, en, pending->head};
        pending->head = un;
      }
      return res;
    }
    unsigned args_hash = 0;
    for (const TypeMapper *am = &args[0]; am; am = am->next)
      args_hash = (args_hash ^ am->argument ^ (am->parameter * 16777619u)) * 2654435761u;
    TypeId instance = substitute(g, t.base, args[0], args_hash, pending, depth + 1);
    if (instance != TYPE_POISON && instance != t.base && g->types[instance].kind == TYPE_RECORD &&
        !g->types[instance].application) {
      t.members = alloc_zero(g->arena, t.count * sizeof *t.members);
      for (uint32_t j = 0; j < t.count; j++)
        t.members[j] = args[j].argument;
      TypeId app = v2_type(g, t);
      if (app == TYPE_POISON)
        return TYPE_POISON;
      g->types[instance].application = app;
    }
    return instance;
  }
  if (t.kind == TYPE_DEFERRED && t.literal && eq(t.literal, "mapped projection") && t.aliasCount == 2) {
    TypeId owner = substitute(g, t.default_type, mapper, mapper_hash, pending, depth + 1);
    V2Type tuple = g->types[owner], ref = g->types[t.aliasTypeArguments[1]];
    V2Type alias = g->types[ref.parameter], body = g->types[alias.base];
    if (tuple.kind != TYPE_TUPLE || tuple.optional_count || !body.conditional ||
        body.aliasTypeArguments[0] != alias.parameter || body.aliasTypeArguments[3] != TYPE_NEVER)
      return TYPE_POISON;
    V2Type pattern = g->types[body.aliasTypeArguments[1]];
    if (pattern.kind != TYPE_COLLECTION || pattern.count != 2 || pattern.members[1] != TYPE_ANY ||
        !g->types[pattern.members[0]].inferred || body.aliasTypeArguments[2] != pattern.members[0])
      return TYPE_POISON;
    TypeId *items = alloc_zero(g->arena, tuple.count * sizeof *items);
    for (uint32_t k = 0; k < tuple.count; k++) {
      V2Type input = g->types[tuple.members[k]];
      if (input.kind != TYPE_COLLECTION || input.count != 2 || !eq(pattern.literal, input.literal))
        return TYPE_POISON;
      items[k] = input.members[0];
    }
    tuple.members = items;
    return v2_type(g, tuple);
  }
  if (t.kind == TYPE_DEFERRED && t.conditional) {
    TypeId *args = t.aliasTypeArguments;
    if (args[0] == TYPE_OBJECT && args[1] == TYPE_OBJECT)
      return substitute(g, args[2], mapper, mapper_hash, pending, depth + 1);
    if (g->types[args[0]].kind == TYPE_APPLICATION && v2_same_application(g, args[0], args[1], 0))
      return substitute(g, args[2], mapper, mapper_hash, pending, depth + 1);
    if (t.aliasCount == 4) {
      V2Type lhs = g->types[args[0]], rhs = g->types[args[1]];
      TypeId l0 = (lhs.kind == TYPE_TUPLE && lhs.count == 1 && !lhs.optional_count && !lhs.trailing_rest) ? lhs.members[0] :
          (lhs.kind == TYPE_DEFERRED && lhs.aliasCount == 1 && !lhs.conditional && !lhs.intersection &&
           !lhs.parameter && !lhs.literal && g->types[lhs.base].kind == TYPE_ARRAY) ? lhs.aliasTypeArguments[0] : 0;
      TypeId r0 = (rhs.kind == TYPE_TUPLE && rhs.count == 1 && !rhs.optional_count && !rhs.trailing_rest) ? rhs.members[0] :
          (rhs.kind == TYPE_DEFERRED && rhs.aliasCount == 1 && !rhs.conditional && !rhs.intersection &&
           !rhs.parameter && !rhs.literal && g->types[rhs.base].kind == TYPE_ARRAY) ? rhs.aliasTypeArguments[0] : 0;
      if (l0 && r0) {
        TypeId s0 = substitute(g, l0, mapper, mapper_hash, pending, depth + 1);
        TypeId c0 = substitute(g, r0, mapper, mapper_hash, pending, depth + 1);
        if (s0 != TYPE_POISON && c0 == TYPE_UNKNOWN)
          return substitute(g, args[2], mapper, mapper_hash, pending, depth + 1);
        if (s0 == TYPE_ANY && c0 > TYPE_NEVER && c0 != TYPE_POISON &&
            g->types[c0].kind != TYPE_PARAMETER && g->types[c0].kind != TYPE_DEFERRED)
          return substitute(g, args[2], mapper, mapper_hash, pending, depth + 1);
      }
    }
    if (t.aliasCount == 4 && g->types[args[0]].kind == TYPE_PARAMETER) {
      TypeId subject = substitute(g, args[0], mapper, mapper_hash, pending, depth + 1);
      TypeId check = substitute(g, args[1], mapper, mapper_hash, pending, depth + 1);
      if (subject != TYPE_POISON && check != TYPE_POISON && subject != TYPE_ANY &&
          g->types[subject].kind == TYPE_UNION &&
          g->types[check].kind != TYPE_PARAMETER && g->types[check].kind != TYPE_DEFERRED) {
        V2Type u = g->types[subject];
        TypeId *parts = alloc_zero(g->arena, u.count * sizeof *parts);
        bool all_ok = u.count > 0;
        for (uint32_t k = 0; all_ok && k < u.count; k++) {
          TypeId arm = u.members[k];
          if (arm == TYPE_ANY || g->types[arm].kind == TYPE_PARAMETER || g->types[arm].kind == TYPE_DEFERRED) {
            all_ok = false;
            break;
          }
          Relation r = v2_relate(g, arm, check);
          if (r == REL_TRUE || r == REL_FALSE) {
            TypeMapper *outer = NEW(g->arena, TypeMapper);
            *outer = mapper;
            TypeMapper branch = {args[0], arm, outer, g->types[arm].uid};
            unsigned branch_hash = 0;
            for (const TypeMapper *m = &branch; m; m = m->next)
              branch_hash = (branch_hash ^ m->argument ^ (m->parameter * 16777619u)) * 2654435761u;
            parts[k] = substitute(g, args[r == REL_TRUE ? 2 : 3], branch, branch_hash, pending, depth + 1);
          } else
            all_ok = false;
          if (all_ok && parts[k] == TYPE_POISON)
            all_ok = false;
        }
        if (all_ok)
          return v2_union(g, parts, u.count);
      }
      if (subject != TYPE_POISON && check != TYPE_POISON && subject != TYPE_ANY &&
          g->types[subject].kind != TYPE_PARAMETER && g->types[subject].kind != TYPE_DEFERRED &&
          g->types[subject].kind != TYPE_UNION &&
          g->types[check].kind != TYPE_PARAMETER && g->types[check].kind != TYPE_DEFERRED) {
        Relation r = v2_relate(g, subject, check);
        if (r == REL_TRUE)
          return substitute(g, args[2], mapper, mapper_hash, pending, depth + 1);
        if (r == REL_FALSE)
          return substitute(g, args[3], mapper, mapper_hash, pending, depth + 1);
      }
    }
    /* Distribute a naked type parameter over records and infer the value
       of a single property in the successful branch. */
    V2Type pattern = g->types[args[1]];
    if (g->types[args[0]].kind == TYPE_PARAMETER && pattern.kind == TYPE_UNION) {
      TypeId subject = substitute(g, args[0], mapper, mapper_hash, pending, depth + 1);
      if (subject == TYPE_UNDEFINED || subject == TYPE_NULL) {
        bool objects = true;
        for (uint32_t k = 0; k < pattern.count; k++) {
          V2TypeKind kind = g->types[pattern.members[k]].kind;
          objects &= kind == TYPE_APPLICATION || kind == TYPE_RECORD;
        }
        if (objects)
          return substitute(g, args[3], mapper, mapper_hash, pending, depth + 1);
      }
    }
    /* An ordinary array can be empty, so it cannot satisfy a tuple
       pattern with a mandatory final element. */
    if (pattern.kind == TYPE_DEFERRED && pattern.aliasCount == 2 && g->types[pattern.base].kind == TYPE_ARRAY &&
        g->types[pattern.aliasTypeArguments[1]].inferred) {
      TypeId subject = substitute(g, args[0], mapper, mapper_hash, pending, depth + 1);
      if (g->types[subject].kind == TYPE_ARRAY)
        return substitute(g, args[3], mapper, mapper_hash, pending, depth + 1);
    }
    if (g->types[args[0]].kind == TYPE_PARAMETER && pattern.kind == TYPE_RECORD &&
        pattern.properties && !pattern.properties->next && !pattern.base && !pattern.signature) {
      Property *field = pattern.properties;
      TypeId inferred = field->type;
      V2Type value = g->types[inferred];
      if (field->optional && value.kind == TYPE_UNION && value.count == 2 && value.members[0] == TYPE_UNDEFINED)
        inferred = value.members[1];
      if (g->types[inferred].inferred) {
        TypeId subject = substitute(g, args[0], mapper, mapper_hash, pending, depth + 1);
        V2Type input = g->types[subject];
        uint32_t count = input.kind == TYPE_UNION ? input.count : 1;
        TypeId *parts = alloc_zero(g->arena, count * sizeof *parts);
        for (uint32_t j = 0; j < count; j++) {
          TypeId arm = input.kind == TYPE_UNION ? input.members[j] : subject;
          if (g->types[arm].kind != TYPE_RECORD)
            return TYPE_POISON;
          Property *p = g->types[arm].properties;
          while (p && !eq(p->name, field->name))
            p = p->next;
          if (!p || (p->optional && !field->optional))
            return TYPE_POISON;
          TypeId actual = p->type;
          V2Type prop = g->types[actual];
          if (p->optional && prop.kind == TYPE_UNION && prop.members[0] == TYPE_UNDEFINED)
            actual = v2_union(g, prop.members + 1, prop.count - 1);
          TypeMapper *bindings = alloc_zero(g->arena, 3 * sizeof *bindings);
          bindings[0] = mapper;
          bindings[1] = (TypeMapper){args[0], arm, bindings, g->types[arm].uid};
          bindings[2] = (TypeMapper){inferred, actual, bindings + 1, g->types[actual].uid};
          unsigned bh = 0;
              for (const TypeMapper *bm = &bindings[2]; bm; bm = bm->next)
                bh = (bh ^ bm->argument ^ (bm->parameter * 16777619u)) * 2654435761u;
              parts[j] = substitute(g, args[2], bindings[2], bh, pending, depth + 1);
        }
        return v2_union(g, parts, count);
      }
    }
    if (pattern.kind == TYPE_COLLECTION && eq(pattern.literal, "PromiseLike") && pattern.count == 1 &&
        g->types[pattern.members[0]].inferred) {
      TypeId subject = substitute(g, args[0], mapper, mapper_hash, pending, depth + 1);
      V2Type input = g->types[subject];
      if (subject == TYPE_ANY || input.kind == TYPE_PROMISE ||
          (input.kind == TYPE_COLLECTION && eq(input.literal, "PromiseLike"))) {
        TypeId value = subject == TYPE_ANY ? TYPE_UNKNOWN : input.kind == TYPE_PROMISE ? input.base : input.members[0];
        TypeMapper *outer = NEW(g->arena, TypeMapper);
        *outer = mapper;
        TypeMapper branch = {pattern.members[0], value, outer, g->types[value].uid};
        unsigned branch_hash = 0;
        for (const TypeMapper *m = &branch; m; m = m->next)
          branch_hash = (branch_hash ^ m->argument ^ (m->parameter * 16777619u)) * 2654435761u;
        TypeId yes = substitute(g, args[2], branch, branch_hash, pending, depth + 1);
        if (subject != TYPE_ANY)
          return yes;
        TypeId no = substitute(g, args[3], mapper, mapper_hash, pending, depth + 1);
        return v2_union(g, (TypeId[]){yes, no}, 2);
      }
    }
    if (((pattern.kind == TYPE_TUPLE && pattern.count == 1 && pattern.members[0] == TYPE_NEVER) ||
         (pattern.kind == TYPE_DEFERRED && pattern.aliasCount == 1 && pattern.aliasTypeArguments[0] == TYPE_NEVER &&
          g->types[pattern.base].kind == TYPE_ARRAY)) &&
        g->types[args[0]].kind == TYPE_TUPLE && g->types[args[0]].count == 1) {
      TypeId subject = substitute(g, g->types[args[0]].members[0], mapper, mapper_hash, pending, depth + 1);
      if (subject != TYPE_POISON && subject != TYPE_ANY && g->types[subject].kind != TYPE_PARAMETER)
        return substitute(g, args[subject == TYPE_NEVER ? 2 : 3], mapper, mapper_hash, pending, depth + 1);
      if (g->types[subject].kind == TYPE_PARAMETER) {
        V2Type left = g->types[args[2]], right = g->types[args[3]];
        V2Type union_type = g->types[g->types[right.parameter].base];
        if (left.kind == TYPE_DEFERRED && right.kind == TYPE_DEFERRED && union_type.kind == TYPE_UNION)
          for (uint32_t k = 0; k < union_type.count; k++) {
            V2Type arm = g->types[union_type.members[k]];
            if (left.parameter && arm.parameter == left.parameter && left.aliasCount == 1 && arm.aliasCount == 1 &&
                right.aliasCount == 2 && g->types[right.parameter].parameters &&
                arm.aliasTypeArguments[0] == g->types[right.parameter].parameters[1] &&
                left.aliasTypeArguments[0] == right.aliasTypeArguments[1])
              return substitute(g, args[3], mapper, mapper_hash, pending, depth + 1);
          }
      }
    }
    if ((args[0] == TYPE_UNKNOWN || args[0] == TYPE_UNDEFINED) && g->types[args[1]].kind == TYPE_PARAMETER) {
      TypeId target = substitute(g, args[1], mapper, mapper_hash, pending, depth + 1);
      if (target == TYPE_UNKNOWN || target == TYPE_ANY)
        return substitute(g, args[2], mapper, mapper_hash, pending, depth + 1);
    }
    if (g->types[args[0]].kind == TYPE_PARAMETER && args[1] == TYPE_STRING) {
      TypeId subject = substitute(g, args[0], mapper, mapper_hash, pending, depth + 1);
      if (subject == TYPE_NEVER || subject == TYPE_POISON)
        return subject;
      if (subject == TYPE_UNKNOWN)
        return substitute(g, args[3], mapper, mapper_hash, pending, depth + 1);
      if (subject == TYPE_ANY) {
        TypeId yes = substitute(g, args[2], mapper, mapper_hash, pending, depth + 1);
        TypeId no = substitute(g, args[3], mapper, mapper_hash, pending, depth + 1);
        return v2_union(g, (TypeId[]){yes, no}, 2);
      }
      V2Type choices = g->types[subject];
      if (choices.kind == TYPE_UNION) {
        TypeId *values = alloc_zero(g->arena, choices.count * sizeof *values);
        for (uint32_t j = 0; j < choices.count; j++) {
          TypeId arm = choices.members[j];
          Relation match = v2_relate(g, arm, TYPE_STRING);
          if (match == REL_MAYBE || arm == TYPE_ANY || g->types[arm].kind == TYPE_PARAMETER)
            return TYPE_POISON;
          TypeMapper *outer = NEW(g->arena, TypeMapper);
          *outer = mapper;
          TypeMapper branch = {args[0], arm, outer, g->types[arm].uid};
          unsigned brh = 0;
          for (const TypeMapper *bm = &branch; bm; bm = bm->next)
            brh = (brh ^ bm->argument ^ (bm->parameter * 16777619u)) * 2654435761u;
          values[j] = substitute(g, args[match == REL_TRUE ? 2 : 3], branch, brh, pending, depth + 1);
        }
        return v2_union(g, values, choices.count);
      }
      if (g->types[subject].kind == TYPE_PARAMETER)
        subject = g->types[subject].base;
      if (subject != TYPE_ANY && subject != TYPE_UNKNOWN && g->types[subject].kind != TYPE_UNION) {
        Relation match = v2_relate(g, subject, TYPE_STRING);
        if (match != REL_MAYBE || g->types[subject].kind == TYPE_APPLICATION)
          return substitute(g, args[match == REL_TRUE ? 2 : 3], mapper, mapper_hash, pending, depth + 1);
      }
    }
    if (g->types[args[0]].kind == TYPE_PARAMETER && pattern.kind == TYPE_LITERAL) {
      TypeId subject = substitute(g, args[0], mapper, mapper_hash, pending, depth + 1);
      if (subject == TYPE_NEVER || subject == TYPE_POISON)
        return subject;
      if (g->types[subject].kind == TYPE_LITERAL) {
        Relation match = v2_relate(g, subject, args[1]);
        if (match != REL_MAYBE)
          return substitute(g, args[match == REL_TRUE ? 2 : 3], mapper, mapper_hash, pending, depth + 1);
      }
    }
    Signature *test = g->types[args[1]].signature;
    if (test && test->count == 1 && test->parameters[0] == TYPE_ANY && test->predicate &&
        g->types[test->predicate].inferred && args[2] == test->predicate && args[3] == TYPE_NEVER) {
      TypeId source_type = substitute(g, args[0], mapper, mapper_hash, pending, depth + 1);
      Signature *fn = g->types[source_type].signature;
      if (fn && fn->count == 1 && !fn->overload)
        return fn->predicate ? fn->predicate : TYPE_NEVER;
    }
  }
  if (t.kind == TYPE_DEFERRED && t.literal && eq(t.literal, "variadic tuple") && t.aliasCount == 1) {
    TypeId arg = substitute(g, t.aliasTypeArguments[0], mapper, mapper_hash, pending, depth + 1);
    if (g->types[arg].kind != TYPE_PARAMETER || g->types[arg].base != g->types[t.aliasTypeArguments[0]].base)
      return TYPE_POISON;
    t.aliasTypeArguments = NEW(g->arena, TypeId);
    t.aliasTypeArguments[0] = arg;
    return v2_type(g, t);
  }
  if (t.kind == TYPE_DEFERRED && t.literal && eq(t.literal, "InstanceType") && t.aliasCount == 1) {
    TypeId arg = substitute(g, t.aliasTypeArguments[0], mapper, mapper_hash, pending, depth + 1);
    if (g->types[arg].kind == TYPE_CLASS && g->types[arg].signature)
      return g->types[arg].signature->result;
    if (g->types[arg].kind != TYPE_PARAMETER && g->types[arg].kind != TYPE_INDEXED)
      return TYPE_POISON;
    t.aliasTypeArguments = NEW(g->arena, TypeId);
    t.aliasTypeArguments[0] = arg;
    return v2_type(g, t);
  }
  /* A key remapping over keyof unknown has no keys to transform. */
  if (t.kind == TYPE_DEFERRED && t.base == TYPE_OBJECT && !t.parameter && t.aliasCount == 3 &&
      g->types[t.aliasTypeArguments[0]].kind == TYPE_PARAMETER && g->types[t.aliasTypeArguments[1]].conditional) {
    V2Type domain = g->types[g->types[t.aliasTypeArguments[0]].base];
    if (domain.literal && eq(domain.literal, "keyof") && domain.aliasCount == 1 &&
        substitute(g, domain.aliasTypeArguments[0], mapper, mapper_hash, pending, depth + 1) == TYPE_UNKNOWN)
      return v2_type(g, (V2Type){.kind = TYPE_RECORD});
  }
  /* Rebind a mapped key when the enclosing generic changes its domain. */
  if (t.kind == TYPE_DEFERRED && t.base == TYPE_OBJECT && !t.parameter && t.aliasCount == 2 &&
      g->types[t.aliasTypeArguments[0]].kind == TYPE_PARAMETER) {
    V2Type key = g->types[t.aliasTypeArguments[0]];
    TypeId domain = substitute(g, key.base, mapper, mapper_hash, pending, depth + 1);
    if (domain == TYPE_POISON)
      return TYPE_POISON;
    TypeId *args = alloc_zero(g->arena, 2 * sizeof *args);
    args[0] = t.aliasTypeArguments[0];
    if (key.base != domain) {
      key.base = domain;
      args[0] = v2_type(g, key);
    }
    TypeMapper *outer = NEW(g->arena, TypeMapper);
    *outer = mapper;
    TypeMapper inner = {t.aliasTypeArguments[0], args[0], outer, g->types[args[0]].uid};
    unsigned inner_hash = 0;
    for (const TypeMapper *im = &inner; im; im = im->next)
      inner_hash = (inner_hash ^ im->argument ^ (im->parameter * 16777619u)) * 2654435761u;
    args[1] = substitute(g, t.aliasTypeArguments[1], inner, inner_hash, pending, depth + 1);
    if (args[0] == TYPE_POISON || args[1] == TYPE_POISON)
      return TYPE_POISON;
    if (args[0] == t.aliasTypeArguments[0] && args[1] == t.aliasTypeArguments[1])
      return source;
    t.aliasTypeArguments = args;
    TypeId res = v2_type(g, t);
    if (res != TYPE_POISON) {
      unsigned pg = 0, sl = 0;
      v2_instance_slot(hash, &pg, &sl);
      Instantiated *hd = (g->instances && g->instances[pg]) ? g->instances[pg]->slots[sl] : NULL;
      Instantiated *en = NEW(g->arena, Instantiated);
      *en = (Instantiated){source, res, g->types[source].uid, g->types[res].uid, mapper, hd};
      if (!g->instances)
        g->instances = alloc_zero(g->arena, INSTANCE_PAGES * sizeof *g->instances);
      if (!g->instances[pg])
        g->instances[pg] = NEW(g->arena, struct InstancePage);
      g->instances[pg]->slots[sl] = en;
      InstanceUndo *un = pending->used < 64 ? &pending->inline_buf[pending->used++] : NEW(g->arena, InstanceUndo);
      *un = (InstanceUndo){pg, sl, en, pending->head};
      pending->head = un;
    }
    return res;
  }
  if (t.kind == TYPE_DEFERRED && ((t.literal && eq(t.literal, "rest tuple")) ||
      (t.base > TYPE_POISON && g->types[t.base].kind == TYPE_ARRAY && t.aliasCount >= 1))) {
    t.base = substitute(g, t.base, mapper, mapper_hash, pending, depth + 1);
    if (t.base == TYPE_POISON)
      return TYPE_POISON;
  }
  if (t.kind == TYPE_DEFERRED && (t.parameter || t.intersection || t.base == TYPE_STRING ||
      (t.base > TYPE_POISON && g->types[t.base].kind == TYPE_ARRAY && t.aliasCount >= 1) ||
      (!t.base && !t.parameter && !t.conditional && !t.intersection && !t.literal && t.aliasCount == 1 &&
       t.aliasTypeArguments[0] > TYPE_POISON &&
       (g->types[t.aliasTypeArguments[0]].kind == TYPE_ARRAY ||
        g->types[t.aliasTypeArguments[0]].kind == TYPE_PARAMETER)) ||
      (t.conditional && t.aliasCount == 4 && (g->types[t.aliasTypeArguments[0]].kind == TYPE_DEFERRED ||
       g->types[t.aliasTypeArguments[0]].kind == TYPE_LITERAL ||
       (g->types[t.aliasTypeArguments[0]].kind == TYPE_RECORD && g->types[t.aliasTypeArguments[1]].kind == TYPE_LIB) ||
       g->types[t.aliasTypeArguments[1]].kind == TYPE_INDEXED ||
       (g->types[t.aliasTypeArguments[0]].kind == TYPE_PARAMETER && g->types[t.aliasTypeArguments[1]].kind == TYPE_UNION) ||
       g->types[t.aliasTypeArguments[0]].kind == TYPE_APPLICATION ||
       (g->types[t.aliasTypeArguments[0]].kind == TYPE_INDEXED &&
        (g->types[t.aliasTypeArguments[1]].kind == TYPE_UNION || g->types[t.aliasTypeArguments[1]].kind == TYPE_RECORD || g->types[t.aliasTypeArguments[1]].kind == TYPE_APPLICATION || g->types[t.aliasTypeArguments[1]].kind == TYPE_DEFERRED || t.aliasTypeArguments[1] == TYPE_DATE)) ||
       (g->types[t.aliasTypeArguments[0]].kind == TYPE_PARAMETER && g->types[t.aliasTypeArguments[1]].kind == TYPE_FUNCTION) ||
       (g->types[t.aliasTypeArguments[0]].kind == TYPE_PARAMETER && g->types[t.aliasTypeArguments[1]].kind == TYPE_APPLICATION) ||
       g->types[t.aliasTypeArguments[1]].kind == TYPE_PARAMETER ||
       (g->types[t.aliasTypeArguments[0]].kind == TYPE_PARAMETER &&
        (g->types[t.aliasTypeArguments[1]].kind == TYPE_LITERAL || g->types[t.aliasTypeArguments[1]].kind == TYPE_RECORD || g->types[t.aliasTypeArguments[1]].kind == TYPE_ARRAY || g->types[t.aliasTypeArguments[1]].kind == TYPE_COLLECTION || t.aliasTypeArguments[1] == TYPE_DATE || t.aliasTypeArguments[1] == TYPE_OBJECT || t.aliasTypeArguments[1] == TYPE_VOID || t.aliasTypeArguments[1] == TYPE_UNDEFINED || t.aliasTypeArguments[1] == TYPE_NULL || g->types[t.aliasTypeArguments[1]].kind == TYPE_DEFERRED)))) ||
      (t.literal && (eq(t.literal, "keyof") || eq(t.literal, "rest tuple") || eq(t.literal, "NonNullable") || eq(t.literal, "FlatArray") || eq(t.literal, "Extract") || eq(t.literal, "Exclude") ||
      eq(t.literal, "Awaited") || eq(t.literal, "identity map") || eq(t.literal, "template index") || eq(t.literal, "Readonly") || eq(t.literal, "Partial") || eq(t.literal, "Required") || eq(t.literal, "ReturnType") || eq(t.literal, "Record") || eq(t.literal, "Pick") || eq(t.literal, "Omit"))))) {
    TypeId local_args[4];
    TypeId *args = t.aliasCount <= 4 ? local_args : alloc_zero(g->arena, t.aliasCount * sizeof *args);
    bool has_any = false;
    for (uint32_t j = 0; j < t.aliasCount; j++) {
      args[j] = substitute(g, t.aliasTypeArguments[j], mapper, mapper_hash, pending, depth + 1);
      if (args[j] == TYPE_POISON)
        return TYPE_POISON;
      if (t.intersection && args[j] == TYPE_ANY)
        has_any = true;
    }
    if (has_any)
      return TYPE_ANY;
    if (t.parameter && t.aliasCount == 1 && args[0] == TYPE_NEVER) {
      V2Type alias = g->types[t.parameter];
      for (unsigned j = 0; j < 16 && alias.kind == TYPE_ALIAS && alias.aliasCount == 1 && alias.parameter; j++) {
        V2Type body = g->types[alias.base];
        if (body.conditional && body.aliasCount == 4 && body.aliasTypeArguments[0] == alias.parameter)
          return TYPE_NEVER;
        if (body.kind != TYPE_DEFERRED || !body.parameter || body.aliasCount != 1 || body.aliasTypeArguments[0] != alias.parameter)
          break;
        alias = g->types[body.parameter];
      }
    }
    if (t.literal && eq(t.literal, "FlatArray") && t.aliasCount == 2 && g->types[args[0]].kind == TYPE_ARRAY) {
      TypeId element = g->types[args[0]].base;
      V2Type levels = g->types[args[1]];
      if (levels.kind == TYPE_LITERAL && levels.base == TYPE_NUMBER && levels.literal) {
        if (eq(levels.literal, "0"))
          return element;
        if (eq(levels.literal, "1") && g->types[element].kind == TYPE_ARRAY)
          return g->types[element].base;
      }
    }
    if (t.literal && eq(t.literal, "Partial") && t.aliasCount == 1 &&
        g->types[args[0]].kind == TYPE_DEFERRED && g->types[args[0]].literal &&
        eq(g->types[args[0]].literal, "Partial") && g->types[args[0]].aliasCount == 1)
      return args[0];
    if (t.aliasCount && t.base == g->types[source].base && !memcmp(t.aliasTypeArguments, args, t.aliasCount * sizeof *args))
      return source;
    if (args == local_args) {
      TypeId *heap_args = alloc_zero(g->arena, t.aliasCount * sizeof *heap_args);
      memcpy(heap_args, local_args, t.aliasCount * sizeof *heap_args);
      args = heap_args;
    }
    t.aliasTypeArguments = args;
    if (t.literal && eq(t.literal, "Extract") && t.aliasCount == 2)
      t.base = args[1];
    if (t.literal && eq(t.literal, "Exclude") && t.aliasCount == 2)
      t.base = args[0];
    TypeId res = v2_type(g, t);
    if (res != TYPE_POISON) {
      unsigned pg = 0, sl = 0;
      v2_instance_slot(hash, &pg, &sl);
      Instantiated *hd = (g->instances && g->instances[pg]) ? g->instances[pg]->slots[sl] : NULL;
      Instantiated *en = NEW(g->arena, Instantiated);
      *en = (Instantiated){source, res, g->types[source].uid, g->types[res].uid, mapper, hd};
      if (!g->instances)
        g->instances = alloc_zero(g->arena, INSTANCE_PAGES * sizeof *g->instances);
      if (!g->instances[pg])
        g->instances[pg] = NEW(g->arena, struct InstancePage);
      g->instances[pg]->slots[sl] = en;
      InstanceUndo *un = pending->used < 64 ? &pending->inline_buf[pending->used++] : NEW(g->arena, InstanceUndo);
      *un = (InstanceUndo){pg, sl, en, pending->head};
      pending->head = un;
    }
    return res;
  }
  if (t.kind == TYPE_DEFERRED || t.kind == TYPE_ALIAS)
    return TYPE_POISON;
  if (t.kind != TYPE_UNION && t.kind != TYPE_RECORD && t.kind != TYPE_ARRAY &&
      t.kind != TYPE_PROMISE && t.kind != TYPE_FUNCTION && t.kind != TYPE_CLASS && t.kind != TYPE_TUPLE && t.kind != TYPE_COLLECTION)
    return source;
  if ((t.kind == TYPE_ARRAY || t.kind == TYPE_PROMISE) &&
      !t.properties && !t.signature && !t.number_index && !t.construct && !t.heritage && !t.application &&
      (!t.base || t.base < TYPE_LITERAL || g->types[t.base].ground ||
       g->types[t.base].kind == TYPE_PARAMETER || g->types[t.base].kind == TYPE_LITERAL ||
       g->types[t.base].kind == TYPE_ENUM || g->types[t.base].kind == TYPE_UNIQUE ||
       g->types[t.base].kind == TYPE_LIB)) {
    TypeId orig_base = t.base;
    if (orig_base) {
      TypeId new_base = substitute(g, orig_base, mapper, mapper_hash, pending, depth + 1);
      if (new_base == TYPE_POISON)
        return TYPE_POISON;
      if (new_base == orig_base)
        return source;
    } else {
      return source;
    }
  }
  if ((t.kind == TYPE_TUPLE || t.kind == TYPE_COLLECTION) && t.count <= 16 &&
      !t.properties && !t.signature && !t.number_index && !t.construct && !t.heritage && !t.application) {
    bool all_simple = !t.base || t.base < TYPE_LITERAL || g->types[t.base].ground ||
        g->types[t.base].kind == TYPE_PARAMETER || g->types[t.base].kind == TYPE_LITERAL ||
        g->types[t.base].kind == TYPE_ENUM || g->types[t.base].kind == TYPE_UNIQUE ||
        g->types[t.base].kind == TYPE_LIB;
    for (uint32_t i = 0; all_simple && i < t.count; i++) {
      TypeId mid = t.members[i];
      all_simple = mid < TYPE_LITERAL || g->types[mid].ground ||
          g->types[mid].kind == TYPE_PARAMETER || g->types[mid].kind == TYPE_LITERAL ||
          g->types[mid].kind == TYPE_ENUM || g->types[mid].kind == TYPE_UNIQUE ||
          g->types[mid].kind == TYPE_LIB;
    }
    if (all_simple) {
      bool changed = false;
      for (uint32_t i = 0; i < t.count; i++) {
        TypeId m = substitute(g, t.members[i], mapper, mapper_hash, pending, depth + 1);
        if (m == TYPE_POISON)
          return TYPE_POISON;
        if (m != t.members[i]) {
          changed = true;
          break;
        }
      }
      if (!changed && t.base) {
        TypeId new_base = substitute(g, t.base, mapper, mapper_hash, pending, depth + 1);
        if (new_base == TYPE_POISON)
          return TYPE_POISON;
        if (new_base != t.base)
          changed = true;
      }
      if (!changed)
        return source;
    }
  }
  unsigned page = l1_page, slot = l1_slot;
  uint32_t source_uid = t.uid;
  Instantiated *head = l1_head;
  if (!l1_checked) {
    v2_instance_slot(hash, &page, &slot);
    head = (g->instances && g->instances[page]) ? g->instances[page]->slots[slot] : NULL;
    for (Instantiated *i = head; i; i = i->next)
      if (i->source == source && i->source_uid == source_uid &&
          same_mapper(g, &i->mapper, &mapper) &&
          (i->result == TYPE_POISON || (i->result < g->count && g->types[i->result].uid == i->result_uid))) {
        /* Allocate a back edge only for recursive unions. Keep the slot out
           of the union index until its substituted members are known. */
        if (i->result == TYPE_POISON && t.kind == TYPE_UNION) {
          i->result = v2_type(g, (V2Type){.kind = TYPE_DEFERRED, .incomplete = true});
          if (i->result != TYPE_POISON)
            i->result_uid = g->types[i->result].uid;
        }
        i->hit = true;
        return i->result;
      }
  }
  Instantiated *entry = NEW(g->arena, Instantiated);
  *entry = (Instantiated){source, TYPE_POISON, source_uid, 0, mapper, head};
  if (!g->instances)
    g->instances = alloc_zero(g->arena, INSTANCE_PAGES * sizeof *g->instances);
  if (!g->instances[page])
    g->instances[page] = NEW(g->arena, struct InstancePage);
  g->instances[page]->slots[slot] = entry;
  InstanceUndo *undo = pending->used < 64 ? &pending->inline_buf[pending->used++] : NEW(g->arena, InstanceUndo);
  *undo = (InstanceUndo){page, slot, entry, pending->head};
  pending->head = undo;
  if (t.kind == TYPE_UNION) {
    TypeId local_items[64];
    TypeId *items = t.count <= 64 ? local_items : alloc_zero(g->arena, t.count * sizeof *items);
    for (uint32_t i = 0; i < t.count; i++)
      items[i] = substitute(g, t.display[i], mapper, mapper_hash, pending, depth + 1);
    TypeId result = !memcmp(items, t.display, t.count * sizeof *items) ? source : v2_union(g, items, t.count);
    if (result == TYPE_POISON)
      goto fail;
    if (entry->result == TYPE_POISON)
      entry->result = result;
    else {
      uint32_t uid = g->types[entry->result].uid;
      g->types[entry->result] = g->types[result];
      g->types[entry->result].uid = uid;
    }
    entry->result_uid = g->types[entry->result].uid;
    return entry->result;
  }
  TypeId orig_app = t.kind == TYPE_RECORD ? t.application : 0;
  if (t.kind == TYPE_RECORD)
    t.instance = entry;
  t.application = 0;
  entry->result = v2_type(g, t);
  if (entry->result == TYPE_POISON)
    goto fail;
  entry->result_uid = g->types[entry->result].uid;
  bool any_changed = false;
  if (t.kind == TYPE_TUPLE || t.kind == TYPE_COLLECTION) {
    TypeId *items = alloc_zero(g->arena, (t.count + 1) * sizeof *items);
    for (uint32_t i = 0; i < t.count; i++) {
      items[i] = substitute(g, t.members[i], mapper, mapper_hash, pending, depth + 1);
      if (items[i] == TYPE_POISON)
        goto fail;
      if (items[i] != t.members[i])
        any_changed = true;
    }
    t.members = items;
  }
  if (t.base) {
    TypeId orig_base = t.base;
    t.base = substitute(g, orig_base, mapper, mapper_hash, pending, depth + 1);
    if (t.base == TYPE_POISON)
      goto fail;
    if (t.base != orig_base)
      any_changed = true;
  }
  if (t.number_index) {
    TypeId orig_ni = t.number_index;
    t.number_index = substitute(g, orig_ni, mapper, mapper_hash, pending, depth + 1);
    if (t.number_index == TYPE_POISON)
      goto fail;
    if (t.number_index != orig_ni)
      any_changed = true;
  }
  if (t.kind == TYPE_RECORD && (g->types[t.heritage].kind == TYPE_PROMISE ||
      g->types[t.heritage].kind == TYPE_ARRAY ||
      (g->types[t.heritage].kind == TYPE_COLLECTION && (eq(g->types[t.heritage].literal, "AsyncIterable") ||
          eq(g->types[t.heritage].literal, "Map") || eq(g->types[t.heritage].literal, "Set"))))) {
    TypeId orig_h = t.heritage;
    t.heritage = substitute(g, orig_h, mapper, mapper_hash, pending, depth + 1);
    if (t.heritage == TYPE_POISON)
      goto fail;
    if (t.heritage != orig_h)
      any_changed = true;
  }
  if (t.kind == TYPE_RECORD && t.parameter && t.base && !t.properties && !t.parameter_count) {
    TypeId orig_p = t.parameter;
    t.parameter = substitute(g, orig_p, mapper, mapper_hash, pending, depth + 1);
    if (t.parameter == TYPE_POISON)
      goto fail;
    if (t.parameter != orig_p)
      any_changed = true;
  }
  if (t.construct && g->types[t.construct].kind != TYPE_CLASS) {
    TypeId orig_c = t.construct;
    t.construct = substitute(g, orig_c, mapper, mapper_hash, pending, depth + 1);
    if (t.construct == TYPE_POISON)
      goto fail;
    if (t.construct != orig_c)
      any_changed = true;
  }
  Property *orig_props = t.properties;
  Property *new_props = NULL;
  Property **tail = &new_props;
  bool props_changed = false;
  uint32_t prop_idx = 0;
  for (Property *p = orig_props; p; p = p->next, prop_idx++) {
    Property cur = *p;
    bool this_changed = false;
    if ((p->owner || (p->name && p->name[0] == '#')) && g->types[p->type].kind == TYPE_FUNCTION &&
        g->types[p->type].signature && !g->types[p->type].signature->result)
      cur.type = p->type;
    else
      cur.type = substitute(g, p->type, mapper, mapper_hash, pending, depth + 1);
    if (cur.type != p->type)
      this_changed = true;
    if (p->exact_type) {
      cur.exact_type = substitute(g, p->exact_type, mapper, mapper_hash, pending, depth + 1);
      if (cur.exact_type == TYPE_POISON)
        goto fail;
      bool allows_undef = cur.exact_type == TYPE_UNDEFINED || cur.exact_type == TYPE_ANY ||
                          cur.exact_type == TYPE_UNKNOWN;
      if (!allows_undef && g->types[cur.exact_type].kind == TYPE_UNION) {
        for (uint32_t k = 0; k < g->types[cur.exact_type].count; k++) {
          TypeId mem = g->types[cur.exact_type].members[k];
          if (mem == TYPE_UNDEFINED || mem == TYPE_ANY || mem == TYPE_UNKNOWN) {
            allows_undef = true;
            break;
          }
        }
      }
      if (allows_undef) {
        cur.forbids_undefined = false;
        cur.exact_type = 0;
      }
      if (cur.exact_type != p->exact_type || cur.forbids_undefined != p->forbids_undefined)
        this_changed = true;
    }
    if (p->projection && cur.type != TYPE_POISON) {
      TypeId projected = substitute(g, p->projection, mapper, mapper_hash, pending, depth + 1);
      if (projected == TYPE_POISON || projected == TYPE_ANY) {
        cur.type = projected;
        if (cur.type != p->type)
          this_changed = true;
      }
    }
    if (p->write_type) {
      cur.write_type = substitute(g, p->write_type, mapper, mapper_hash, pending, depth + 1);
      if (cur.write_type != p->write_type)
        this_changed = true;
    }
    if (cur.type == TYPE_POISON || cur.write_type == TYPE_POISON)
      goto fail;
    if (this_changed && !props_changed) {
      Property *prev = orig_props;
      for (uint32_t k = 0; k < prop_idx; k++, prev = prev->next) {
        Property *cp = NEW(g->arena, Property);
        *cp = *prev;
        *tail = cp;
        tail = &cp->next;
      }
      props_changed = true;
    }
    if (props_changed) {
      Property *cp = NEW(g->arena, Property);
      *cp = cur;
      cp->next = NULL;
      *tail = cp;
      tail = &cp->next;
    }
  }
  t.properties = props_changed ? new_props : orig_props;
  if (props_changed)
    any_changed = true;
  Signature *orig_sigs = t.signature;
  Signature *new_sigs = NULL;
  Signature **link = &new_sigs;
  bool sigs_changed = false;
  uint32_t sig_idx = 0;
  for (Signature *original = orig_sigs; original; original = original->overload, sig_idx++) {
    Signature cur_sig = *original;
    bool sig_changed = false;
    /* Only the overloads are visible to callers. The original body still
       has to infer a result compatible with every overload. */
    if (!cur_sig.result && cur_sig.implementation && cur_sig.overload) {
      cur_sig.result = cur_sig.overload->result;
      sig_changed = true;
    }
    if (!cur_sig.result)
      goto fail;
    if (cur_sig.constraint && cur_sig.type_count) {
      cur_sig.constraint = substitute(g, cur_sig.constraint, mapper, mapper_hash, pending, depth + 1);
      if (cur_sig.constraint == TYPE_POISON)
        goto fail;
      if (cur_sig.constraint != original->constraint)
        sig_changed = true;
    }
    if (cur_sig.type_count == 2 && cur_sig.type_params && cur_sig.constraint == TYPE_STRING && cur_sig.count == 2 &&
        cur_sig.parameters[1] == cur_sig.type_params[1] && g->types[cur_sig.parameters[0]].kind == TYPE_UNION) {
      TypeId domain = cur_sig.second_constraint ? cur_sig.second_constraint : g->types[cur_sig.type_params[1]].base;
      cur_sig.second_constraint = substitute(g, domain, mapper, mapper_hash, pending, depth + 1);
      if (cur_sig.second_constraint == TYPE_POISON)
        goto fail;
      if (cur_sig.second_constraint != original->second_constraint)
        sig_changed = true;
    }
    if (cur_sig.this_type) {
      cur_sig.this_type = substitute(g, cur_sig.this_type, mapper, mapper_hash, pending, depth + 1);
      if (cur_sig.this_type == TYPE_POISON)
        goto fail;
      if (cur_sig.this_type != original->this_type)
        sig_changed = true;
    }
    TypeId local_params[8];
    bool params_changed = false;
    TypeId *params = cur_sig.count < 8 ? local_params : alloc_zero(g->arena, (cur_sig.count + 1) * sizeof *params);
    for (uint32_t i = 0; i < cur_sig.count; i++) {
      params[i] = substitute(g, original->parameters[i], mapper, mapper_hash, pending, depth + 1);
      if (params[i] == TYPE_POISON)
        goto fail;
      if (params[i] != original->parameters[i])
        params_changed = true;
    }
    if (params_changed) {
      sig_changed = true;
      if (params == local_params) {
        TypeId *heap_params = alloc_zero(g->arena, (cur_sig.count + 1) * sizeof *heap_params);
        memcpy(heap_params, local_params, cur_sig.count * sizeof *heap_params);
        params = heap_params;
      }
      cur_sig.parameters = params;
    } else {
      cur_sig.parameters = original->parameters;
    }
    if (cur_sig.predicate) {
      cur_sig.predicate = substitute(g, cur_sig.predicate, mapper, mapper_hash, pending, depth + 1);
      if (cur_sig.predicate == TYPE_POISON)
        goto fail;
      if (cur_sig.predicate != original->predicate)
        sig_changed = true;
    }
    cur_sig.result = substitute(g, cur_sig.result, mapper, mapper_hash, pending, depth + 1);
    if (cur_sig.result == TYPE_POISON)
      goto fail;
    if (cur_sig.result != original->result)
      sig_changed = true;
    if (sig_changed && !sigs_changed) {
      Signature *prev = orig_sigs;
      for (uint32_t k = 0; k < sig_idx; k++, prev = prev->overload) {
        Signature *cp = NEW(g->arena, Signature);
        *cp = *prev;
        *link = cp;
        link = &cp->overload;
      }
      sigs_changed = true;
    }
    if (sigs_changed) {
      Signature *cp = NEW(g->arena, Signature);
      *cp = cur_sig;
      cp->overload = NULL;
      *link = cp;
      link = &cp->overload;
    }
  }
  t.signature = sigs_changed ? new_sigs : orig_sigs;
  if (sigs_changed)
    any_changed = true;
  if (orig_app) {
    TypeId new_app = substitute(g, orig_app, mapper, mapper_hash, pending, depth + 1);
    if (new_app == TYPE_POISON)
      goto fail;
    /* Substitution can materialize the application as a record. Preserve
       the application descriptor, never a second record in this field. */
    if (g->types[new_app].kind == TYPE_RECORD)
      new_app = g->types[new_app].application;
    if (new_app > TYPE_POISON && g->types[new_app].kind == TYPE_APPLICATION) {
      t.application = new_app;
      if (new_app != orig_app)
        any_changed = true;
    } else {
      any_changed = true;
    }
  }
  if (!any_changed && !entry->hit && !t.fresh &&
      (((t.kind == TYPE_CLASS || t.kind == TYPE_FUNCTION) &&
        !t.properties && !t.base && !t.construct && !t.number_index && !t.heritage) ||
       (t.kind == TYPE_RECORD && !t.parameter_count && !orig_app && !g->types[source].instance))) {
    TypeId alloc_id = entry->result;
    entry->result = source;
    entry->result_uid = source_uid;
    if (alloc_id == g->count - 1 && (!g->unions || g->unions->indexed <= alloc_id) &&
        (!g->names || g->names->indexed <= alloc_id))
      g->count--;
    return source;
  }
  if (!entry->hit && !t.incomplete && !t.application && !t.parameter && !t.parameter_count) {
    bool gr = true;
    if (t.kind == TYPE_TUPLE || t.kind == TYPE_COLLECTION) {
      for (uint32_t i = 0; gr && i < t.count; i++)
        gr = (t.members[i] > TYPE_POISON && t.members[i] < TYPE_LITERAL) || g->types[t.members[i]].ground;
    }
    if (gr && t.base)
      gr = (t.base > TYPE_POISON && t.base < TYPE_LITERAL) || g->types[t.base].ground;
    if (gr && t.number_index)
      gr = (t.number_index > TYPE_POISON && t.number_index < TYPE_LITERAL) || g->types[t.number_index].ground;
    if (gr && t.heritage)
      gr = (t.heritage > TYPE_POISON && t.heritage < TYPE_LITERAL) || g->types[t.heritage].ground;
    if (gr && t.construct)
      gr = (t.construct > TYPE_POISON && t.construct < TYPE_LITERAL) || g->types[t.construct].ground;
    for (Property *p = t.properties; gr && p; p = p->next) {
      gr = (!p->type || (p->type > TYPE_POISON && p->type < TYPE_LITERAL) || g->types[p->type].ground) &&
           (!p->exact_type || (p->exact_type > TYPE_POISON && p->exact_type < TYPE_LITERAL) || g->types[p->exact_type].ground) &&
           (!p->projection || (p->projection > TYPE_POISON && p->projection < TYPE_LITERAL) || g->types[p->projection].ground) &&
           (!p->write_type || (p->write_type > TYPE_POISON && p->write_type < TYPE_LITERAL) || g->types[p->write_type].ground);
    }
    for (Signature *sig = t.signature; gr && sig; sig = sig->overload) {
      if (sig->type_count || sig->generic) {
        gr = false;
        break;
      }
      gr = (!sig->constraint || (sig->constraint > TYPE_POISON && sig->constraint < TYPE_LITERAL) || g->types[sig->constraint].ground) &&
           (!sig->second_constraint || (sig->second_constraint > TYPE_POISON && sig->second_constraint < TYPE_LITERAL) || g->types[sig->second_constraint].ground) &&
           (!sig->this_type || (sig->this_type > TYPE_POISON && sig->this_type < TYPE_LITERAL) || g->types[sig->this_type].ground) &&
           (!sig->predicate || (sig->predicate > TYPE_POISON && sig->predicate < TYPE_LITERAL) || g->types[sig->predicate].ground) &&
           ((sig->result > TYPE_POISON && sig->result < TYPE_LITERAL) || g->types[sig->result].ground);
      for (uint32_t i = 0; gr && i < sig->count; i++)
        gr = (sig->parameters[i] > TYPE_POISON && sig->parameters[i] < TYPE_LITERAL) || g->types[sig->parameters[i]].ground;
    }
    t.ground = gr;
  }
  t.uid = entry->result_uid;
  g->types[entry->result] = t;
  return entry->result;
fail:
  for (Instantiated **pp = &g->instances[page]->slots[slot]; *pp; pp = &(*pp)->next)
    if (*pp == entry) {
      *pp = entry->next;
      break;
    }
  return TYPE_POISON;
}

TypeId v2_instantiate(TypeGraph *g, TypeId source, TypeMapper mapper) {
  if (mapper.argument >= g->count || mapper.argument == TYPE_POISON || mapper.parameter == TYPE_POISON)
    return TYPE_POISON;
  /* Fast returns before hashing or copying the mapper chain onto the arena. */
  if (source >= g->count || source <= TYPE_POISON)
    return source == TYPE_POISON || source >= g->count ? TYPE_POISON : source;
  if (source < TYPE_LITERAL)
    return source;
  if (!mapper.next) {
    if (source == mapper.parameter)
      return mapper.argument;
  } else {
    for (const TypeMapper *m = &mapper; m; m = m->next)
      if (source == m->parameter)
        return m->argument;
  }
  const V2Type *tp = &g->types[source];
  if (tp->ground || tp->kind == TYPE_LITERAL || tp->kind == TYPE_ENUM ||
      tp->kind == TYPE_UNIQUE || tp->kind == TYPE_LIB)
    return source;
  if (tp->incomplete && tp->kind == TYPE_DEFERRED && !tp->aliasCount && !tp->parameter)
    return source;
  if (tp->kind == TYPE_ARRAY && tp->base < TYPE_LITERAL)
    return source;
  if (tp->incomplete && tp->kind == TYPE_PARAMETER)
    return source;
  if ((tp->kind == TYPE_RECORD || tp->kind == TYPE_UNION) && tp->closed_alias == source)
    return source;
  if (tp->kind == TYPE_RECORD && tp->literal && !tp->projected_keys && !tp->parameter && !tp->parameter_count)
    return source;
  if (tp->kind == TYPE_CLASS && tp->literal)
    return source;
  if (tp->incomplete)
    return TYPE_POISON;
  /* A failed substitution must not publish provisional recursive entries. */
  InstanceTx tx;
  tx.head = NULL;
  tx.used = 0;
  unsigned mapper_hash = 0;
  for (const TypeMapper *m = &mapper; m; m = m->next)
    mapper_hash = (mapper_hash ^ m->argument ^ (m->parameter * 16777619u)) * 2654435761u;
  /* 呼び出し元のスタック上の連鎖を一度だけ保存する。 */
  for (TypeMapper *m = &mapper; m;) {
    m->arg_uid = m->argument < g->count ? g->types[m->argument].uid : 0;
    if (!m->next)
      break;
    TypeMapper *tail = NEW(g->arena, TypeMapper);
    *tail = *m->next;
    m->next = tail;
    m = tail;
  }
  TypeId result = substitute(g, source, mapper, mapper_hash, &tx, 0);
  if (result == TYPE_POISON && g->instances) {
    for (InstanceUndo *u = tx.head; u; u = u->prev) {
      for (Instantiated **pp = &g->instances[u->page]->slots[u->slot]; *pp; pp = &(*pp)->next)
        if (*pp == u->entry) {
          *pp = u->entry->next;
          break;
        }
    }
  }
  return result;
}

/* Compare the substituted arguments of a direct generic base without
   recursively relating overloaded methods on the two interfaces. */
static TypeId mapped_argument(const Instantiated *instance, TypeId id) {
  for (const TypeMapper *m = &instance->mapper; m; m = m->next)
    if (m->parameter == id)
      return m->argument;
  return id;
}

bool v2_direct_base(TypeGraph *g, TypeId derived, TypeId base, TypeId phantom) {
  V2Type d = g->types[derived], b = g->types[base], app = g->types[d.heritage];
  if (d.kind != TYPE_RECORD || b.kind != TYPE_RECORD || !d.instance || !b.instance ||
      d.incomplete || b.incomplete || app.kind != TYPE_APPLICATION || !app.count)
    return false;
  const Instantiated *inner = g->types[b.instance->source].instance;
  V2Type decl = g->types[app.base];
  if (!inner || inner->source != app.base || decl.parameter_count != app.count || !decl.parameters)
    return false;
  for (uint32_t i = 0; i < app.count; i++) {
    TypeId actual = mapped_argument(b.instance, mapped_argument(inner, decl.parameters[i]));
    TypeId expected = mapped_argument(d.instance, app.members[i]);
    if (actual == TYPE_POISON || expected == TYPE_POISON || (actual != expected && (!phantom || expected != phantom)))
      return false;
  }
  return true;
}
