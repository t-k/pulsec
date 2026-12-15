#include "types.h"
#include <stdlib.h>

struct Instantiated {
  TypeId source, result;
  TypeMapper mapper;
  Instantiated *next;
};

TypeId v2_type(TypeGraph *g, V2Type t) {
  if (g->count == g->capacity) {
    if (g->capacity >= (1u << 20))
      return TYPE_POISON;
    g->capacity = g->capacity ? g->capacity * 2 : 64;
    V2Type *types = alloc_zero(g->arena, g->capacity * sizeof *types);
    if (g->count)
      memcpy(types, g->types, g->count * sizeof *types);
    g->types = types;
  }
  g->types[g->count] = t;
  return g->count++;
}

void v2_types_init(TypeGraph *g, Arena *arena) {
  *g = (TypeGraph){.arena = arena};
  for (unsigned i = 0; i < TYPE_LITERAL; i++)
    v2_type(g, (V2Type){.kind = i});
}

static int compare_ids(const void *a, const void *b) {
  TypeId x = *(const TypeId *)a, y = *(const TypeId *)b;
  return (x > y) - (x < y);
}

TypeId v2_union(TypeGraph *g, const TypeId *input, uint32_t count) {
  size_t total = 0;
  for (uint32_t i = 0; i < count; i++) {
    if (input[i] == TYPE_POISON || input[i] >= g->count)
      return TYPE_POISON;
    V2Type t = g->types[input[i]];
    total += t.kind == TYPE_UNION ? t.count : 1;
    if (total > 4096)
      return TYPE_POISON;
  }
  if (!total)
    return TYPE_NEVER;
  TypeId *display = alloc_zero(g->arena, total * sizeof *display);
  uint32_t n = 0;
  for (uint32_t i = 0; i < count; i++) {
    V2Type t = g->types[input[i]];
    bool nested = t.kind == TYPE_UNION;
    for (uint32_t j = 0; j < (nested ? t.count : 1); j++) {
      TypeId id = nested ? t.display[j] : input[i];
      if (id == TYPE_UNKNOWN)
        return TYPE_UNKNOWN;
      if (id == TYPE_NEVER)
        continue;
      uint32_t k = 0;
      while (k < n && display[k] != id)
        k++;
      if (k == n)
        display[n++] = id;
    }
  }
  uint32_t kept = 0;
  for (uint32_t i = 0; i < n; i++) {
    V2Type part = g->types[display[i]];
    bool redundant = false;
    if (part.kind == TYPE_LITERAL || part.kind == TYPE_TEMPLATE)
      for (uint32_t j = 0; j < n; j++)
        if (display[j] == part.base)
          redundant = true;
    if (!redundant)
      display[kept++] = display[i];
  }
  n = kept;
  if (n < 2)
    return n ? display[0] : TYPE_NEVER;
  TypeId *members = alloc_zero(g->arena, n * sizeof *members);
  memcpy(members, display, n * sizeof *members);
  qsort(members, n, sizeof *members, compare_ids);
  for (uint32_t i = TYPE_LITERAL; i < g->count; i++) {
    V2Type t = g->types[i];
    if (t.kind == TYPE_UNION && t.count == n && !memcmp(t.members, members, n * sizeof *members))
      return i;
  }
  return v2_type(g, (V2Type){.kind = TYPE_UNION, .members = members, .display = display, .count = n});
}

TypeId v2_instantiate(TypeGraph *g, TypeId source, TypeMapper mapper) {
  if (source >= g->count || mapper.argument >= g->count || mapper.argument == TYPE_POISON)
    return TYPE_POISON;
  if (source == mapper.parameter)
    return mapper.argument;
  V2Type t = g->types[source];
  if (t.kind != TYPE_UNION)
    return t.kind == TYPE_FUNCTION ? TYPE_POISON : source;
  for (Instantiated *i = g->instances; i; i = i->next)
    if (i->source == source && i->mapper.parameter == mapper.parameter && i->mapper.argument == mapper.argument)
      return i->result;
  TypeId *items = alloc_zero(g->arena, t.count * sizeof *items);
  for (uint32_t i = 0; i < t.count; i++)
    items[i] = v2_instantiate(g, t.display[i], mapper);
  Instantiated *entry = NEW(g->arena, Instantiated);
  *entry = (Instantiated){source, v2_union(g, items, t.count), mapper, g->instances};
  g->instances = entry;
  return entry->result;
}
