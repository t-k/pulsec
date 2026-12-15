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
  bool any = false;
  size_t total = 0;
  for (uint32_t i = 0; i < count; i++) {
    if (input[i] == TYPE_POISON || input[i] >= g->count)
      return TYPE_POISON;
    any |= input[i] == TYPE_ANY;
    V2Type t = g->types[input[i]];
    total += t.kind == TYPE_UNION ? t.count : 1;
    if (total > 4096)
      return TYPE_POISON;
  }
  if (any)
    return TYPE_ANY;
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

static bool same_mapper(const TypeMapper *a, const TypeMapper *b) {
  while (a && b && a->parameter == b->parameter && a->argument == b->argument) {
    a = a->next;
    b = b->next;
  }
  return a == b;
}

/* Install record placeholders in the local substitution before following
   their properties. Publish only after the entire substitution succeeds. */
static TypeId substitute(TypeGraph *g, TypeId source, TypeMapper mapper, Instantiated **pending, unsigned depth) {
  if (depth >= 128 || source >= g->count || source == TYPE_POISON)
    return TYPE_POISON;
  for (const TypeMapper *m = &mapper; m; m = m->next)
    if (source == m->parameter)
      return m->argument;
  V2Type t = g->types[source];
  if (t.incomplete)
    return TYPE_POISON;
  /* Preserve the identity of named interfaces without type parameters. */
  if (t.kind == TYPE_RECORD && t.literal && !t.parameter && !t.parameter_count)
    return source;
  if (t.kind == TYPE_APPLICATION) {
    V2Type target = g->types[t.base];
    if (!t.count || t.count != target.parameter_count || !target.parameters)
      return TYPE_POISON;
    TypeMapper *args = alloc_zero(g->arena, t.count * sizeof *args);
    for (uint32_t j = 0; j < t.count; j++) {
      TypeId arg = substitute(g, t.members[j], mapper, pending, depth + 1);
      if (arg == TYPE_POISON)
        return TYPE_POISON;
      args[j] = (TypeMapper){target.parameters[j], arg, j + 1 < t.count ? &args[j + 1] : NULL};
    }
    if (target.lazy) {
      t.members = alloc_zero(g->arena, t.count * sizeof *t.members);
      for (uint32_t j = 0; j < t.count; j++)
        t.members[j] = args[j].argument;
      return v2_type(g, t);
    }
    return substitute(g, t.base, args[0], pending, depth + 1);
  }
  if (t.kind == TYPE_DEFERRED && t.conditional) {
    TypeId *args = t.aliasTypeArguments;
    if (args[0] == TYPE_UNKNOWN && g->types[args[1]].kind == TYPE_PARAMETER) {
      TypeId target = substitute(g, args[1], mapper, pending, depth + 1);
      if (target == TYPE_UNKNOWN || target == TYPE_ANY)
        return substitute(g, args[2], mapper, pending, depth + 1);
    }
    if (g->types[args[0]].kind == TYPE_PARAMETER && args[1] == TYPE_STRING) {
      TypeId subject = substitute(g, args[0], mapper, pending, depth + 1);
      if (subject == TYPE_NEVER)
        return TYPE_NEVER;
      if (g->types[subject].kind == TYPE_PARAMETER)
        subject = g->types[subject].base;
      if (subject != TYPE_ANY && subject != TYPE_UNKNOWN && g->types[subject].kind != TYPE_UNION) {
        Relation match = v2_relate(g, subject, TYPE_STRING);
        if (match != REL_MAYBE || g->types[subject].kind == TYPE_APPLICATION)
          return substitute(g, args[match == REL_TRUE ? 2 : 3], mapper, pending, depth + 1);
      }
    }
    Signature *test = g->types[args[1]].signature;
    if (test && test->count == 1 && test->parameters[0] == TYPE_ANY && test->predicate &&
        g->types[test->predicate].inferred && args[2] == test->predicate && args[3] == TYPE_NEVER) {
      TypeId source_type = substitute(g, args[0], mapper, pending, depth + 1);
      Signature *fn = g->types[source_type].signature;
      if (fn && fn->count == 1 && !fn->overload)
        return fn->predicate ? fn->predicate : TYPE_NEVER;
    }
  }
  if (t.kind == TYPE_DEFERRED && t.literal && eq(t.literal, "InstanceType") && t.aliasCount == 1) {
    TypeId arg = substitute(g, t.aliasTypeArguments[0], mapper, pending, depth + 1);
    if (g->types[arg].kind == TYPE_CLASS && g->types[arg].signature)
      return g->types[arg].signature->result;
    if (g->types[arg].kind != TYPE_PARAMETER)
      return TYPE_POISON;
    t.aliasTypeArguments = NEW(g->arena, TypeId);
    t.aliasTypeArguments[0] = arg;
    return v2_type(g, t);
  }
  if (t.kind == TYPE_DEFERRED && (t.parameter || t.base == TYPE_STRING)) {
    TypeId *args = alloc_zero(g->arena, t.aliasCount * sizeof *args);
    for (uint32_t j = 0; j < t.aliasCount; j++) {
      args[j] = substitute(g, t.aliasTypeArguments[j], mapper, pending, depth + 1);
      if (args[j] == TYPE_POISON)
        return TYPE_POISON;
    }
    t.aliasTypeArguments = args;
    return v2_type(g, t);
  }
  if (t.kind == TYPE_DEFERRED || t.kind == TYPE_ALIAS)
    return TYPE_POISON;
  if (t.kind != TYPE_UNION && t.kind != TYPE_RECORD && t.kind != TYPE_ARRAY &&
      t.kind != TYPE_PROMISE && t.kind != TYPE_FUNCTION && t.kind != TYPE_TUPLE && t.kind != TYPE_COLLECTION)
    return source;
  for (Instantiated *i = *pending; i; i = i->next)
    if (i->source == source && same_mapper(&i->mapper, &mapper))
      return i->result;
  Instantiated *entry = NEW(g->arena, Instantiated);
  *entry = (Instantiated){source, TYPE_POISON, mapper, *pending};
  *pending = entry;
  if (t.kind == TYPE_UNION) {
    TypeId *items = alloc_zero(g->arena, t.count * sizeof *items);
    for (uint32_t i = 0; i < t.count; i++)
      items[i] = substitute(g, t.display[i], mapper, pending, depth + 1);
    entry->result = v2_union(g, items, t.count);
    return entry->result;
  }
  entry->result = v2_type(g, t);
  if (entry->result == TYPE_POISON)
    return TYPE_POISON;
  if (t.kind == TYPE_TUPLE || t.kind == TYPE_COLLECTION) {
    TypeId *items = alloc_zero(g->arena, (t.count + 1) * sizeof *items);
    for (uint32_t i = 0; i < t.count; i++) {
      items[i] = substitute(g, t.members[i], mapper, pending, depth + 1);
      if (items[i] == TYPE_POISON)
        return TYPE_POISON;
    }
    t.members = items;
  }
  if (t.base) {
    t.base = substitute(g, t.base, mapper, pending, depth + 1);
    if (t.base == TYPE_POISON)
      return TYPE_POISON;
  }
  Property **tail = &t.properties;
  for (Property *p = t.properties; p; p = p->next) {
    Property *copy = NEW(g->arena, Property);
    *copy = *p;
    copy->type = substitute(g, p->type, mapper, pending, depth + 1);
    if (copy->type == TYPE_POISON)
      return TYPE_POISON;
    *tail = copy;
    tail = &copy->next;
  }
  Signature **link = &t.signature;
  for (Signature *original = t.signature; original; original = original->overload) {
    Signature *sig = NEW(g->arena, Signature);
    *sig = *original;
    if (!sig->result)
      return TYPE_POISON;
    sig->parameters = alloc_zero(g->arena, (sig->count + 1) * sizeof *sig->parameters);
    for (uint32_t i = 0; i < sig->count; i++) {
      sig->parameters[i] = substitute(g, original->parameters[i], mapper, pending, depth + 1);
      if (sig->parameters[i] == TYPE_POISON)
        return TYPE_POISON;
    }
    if (sig->predicate) {
      sig->predicate = substitute(g, sig->predicate, mapper, pending, depth + 1);
      if (sig->predicate == TYPE_POISON)
        return TYPE_POISON;
    }
    sig->result = substitute(g, sig->result, mapper, pending, depth + 1);
    if (sig->result == TYPE_POISON)
      return TYPE_POISON;
    *link = sig;
    link = &sig->overload;
  }
  g->types[entry->result] = t;
  return entry->result;
}

TypeId v2_instantiate(TypeGraph *g, TypeId source, TypeMapper mapper) {
  if (mapper.argument >= g->count || mapper.argument == TYPE_POISON || mapper.parameter == TYPE_POISON)
    return TYPE_POISON;
  Instantiated *pending = g->instances;
  TypeId result = substitute(g, source, mapper, &pending, 0);
  if (result != TYPE_POISON)
    g->instances = pending;
  return result;
}
