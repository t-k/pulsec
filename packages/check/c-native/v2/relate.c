#include "types.h"

typedef struct Pair Pair;
struct Pair { TypeId from, to; const Pair *previous; };

static Relation relate(const TypeGraph *g, TypeId from, TypeId to, const Pair *stack, unsigned depth) {
  if (depth >= 128 || from == TYPE_POISON || to == TYPE_POISON || from >= g->count || to >= g->count)
    return REL_MAYBE;
  if (from == TYPE_ANY || to == TYPE_ANY)
    return to == TYPE_NEVER ? REL_FALSE : REL_TRUE;
  if (from == to || from == TYPE_NEVER || to == TYPE_UNKNOWN || from == TYPE_ERROR || to == TYPE_ERROR)
    return REL_TRUE;
  for (const Pair *p = stack; p; p = p->previous)
    if (p->from == from && p->to == to)
      return REL_MAYBE;
  Pair current = {from, to, stack};
  const V2Type *a = &g->types[from], *b = &g->types[to];
  if (a->kind == TYPE_UNION || b->kind == TYPE_UNION) {
    bool all = a->kind == TYPE_UNION;
    const V2Type *u = all ? a : b;
    Relation result = all ? REL_TRUE : REL_FALSE;
    for (uint32_t i = 0; i < u->count; i++) {
      Relation r = relate(g, all ? u->members[i] : from, all ? to : u->members[i], &current, depth + 1);
      if (r == (all ? REL_FALSE : REL_TRUE))
        return r;
      if (r == REL_MAYBE)
        result = r;
    }
    return result;
  }
  if (a->kind == TYPE_TEMPLATE && b->kind == TYPE_TEMPLATE)
    return eq(a->literal, b->literal) ? REL_TRUE : REL_FALSE;
  if (a->kind == TYPE_TEMPLATE)
    return to == TYPE_STRING ? REL_TRUE : REL_FALSE;
  if (a->kind == TYPE_RECORD && b->kind == TYPE_RECORD) {
    if (a->base || b->base)
      return REL_MAYBE;
    for (Property *p = b->properties; p; p = p->next) {
      Property *q = a->properties;
      while (q && !eq(p->name, q->name))
        q = q->next;
      if (!q && p->optional)
        continue;
      if (!q || relate(g, q->type, p->type, &current, depth + 1) != REL_TRUE)
        return REL_MAYBE;
    }
    if (a->fresh)
      for (Property *p = a->properties; p; p = p->next) {
        Property *q = b->properties;
        while (q && !eq(p->name, q->name))
          q = q->next;
        if (!q)
          return REL_MAYBE;
      }
    return REL_TRUE;
  }
  if (a->kind == TYPE_FUNCTION && b->kind == TYPE_FUNCTION) {
    Signature *x = a->signature, *y = b->signature;
    if (x == y)
      return REL_TRUE;
    if (x->generic || y->generic || x->count != y->count || x->parameter || y->parameter || x->overload || y->overload ||
        x->required > y->required || !x->result || !y->result)
      return REL_MAYBE;
    for (uint32_t i = 0; i < x->count; i++)
      if (relate(g, y->parameters[i], x->parameters[i], &current, depth + 1) != REL_TRUE)
        return REL_MAYBE;
    return relate(g, x->result, y->result, &current, depth + 1);
  }
  if (a->kind == TYPE_RECORD || b->kind == TYPE_RECORD)
    return REL_MAYBE;
  if (a->kind == TYPE_LITERAL && b->kind == TYPE_LITERAL)
    return a->base == b->base && eq(a->literal, b->literal) ? REL_TRUE : REL_FALSE;
  if (a->kind == TYPE_LITERAL || a->kind == TYPE_PARAMETER)
    return relate(g, a->base, to, &current, depth + 1);
  if (a->kind == TYPE_FUNCTION || b->kind == TYPE_FUNCTION || b->kind == TYPE_PARAMETER)
    return REL_MAYBE;
  return from == TYPE_UNDEFINED && to == TYPE_VOID ? REL_TRUE : REL_FALSE;
}

Relation v2_relate(const TypeGraph *g, TypeId from, TypeId to) {
  return relate(g, from, to, NULL, 0);
}
