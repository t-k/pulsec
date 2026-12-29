#include "types.h"
#include "pal.h"
#include <errno.h>
#include <stdlib.h>

enum { REL_APP_BUCKETS = 16384 };
typedef struct ApplicationEntry {
  TypeId id;
  uint32_t uid, hash;
  struct ApplicationEntry *next;
} ApplicationEntry;
struct ApplicationIndex {
  ApplicationEntry *buckets[REL_APP_BUCKETS];
};

static uint32_t v2_relate_slot_index(TypeId from, TypeId to)
  _ensures(return < V2_RELATION_SLOTS && return == (((from * 2654435761u) ^ (to * 40503u)) % V2_RELATION_SLOTS))
{
  return ((from * 2654435761u) ^ (to * 40503u)) % V2_RELATION_SLOTS;
}

static bool v2_relate_app_depth_ok(unsigned depth)
  _ensures(return == (depth < 64u))
{
  return depth < 64u;
}

static bool v2_relate_pair_in_bounds(TypeId from, TypeId to, uint32_t count, unsigned depth)
  _ensures(return == (depth < 128u && from != TYPE_POISON && to != TYPE_POISON &&
                      from < count && to < count))
{
  return depth < 128u && from != TYPE_POISON && to != TYPE_POISON &&
         from < count && to < count;
}

static TypeId v2_relate_normalize_primitive(TypeId id, uint32_t kind)
  _ensures((kind < TYPE_LITERAL ==> return == kind) &&
           (kind >= TYPE_LITERAL ==> return == id))
{
  return kind < TYPE_LITERAL ? kind : id;
}

static uint32_t v2_relate_any_result(TypeId to)
  _ensures((to == TYPE_NEVER ==> return == REL_FALSE) &&
           (to != TYPE_NEVER ==> return == REL_TRUE))
{
  return to == TYPE_NEVER ? REL_FALSE : REL_TRUE;
}

static bool v2_relate_is_trivial_true(TypeId from, TypeId to)
  _ensures(return == (from == to || from == TYPE_NEVER || to == TYPE_UNKNOWN ||
                      from == TYPE_ERROR || to == TYPE_ERROR))
{
  return from == to || from == TYPE_NEVER || to == TYPE_UNKNOWN ||
         from == TYPE_ERROR || to == TYPE_ERROR;
}

static bool v2_relate_same_projection_fields(uint32_t target_kind,
                                             TypeId src_base, TypeId tgt_base,
                                             TypeId src_param, TypeId tgt_param,
                                             TypeId src_excl, TypeId tgt_excl)
  _ensures(return == (target_kind == TYPE_INDEXED && src_base == tgt_base &&
                      src_param == tgt_param &&
                      (tgt_excl == 0u || src_excl == tgt_excl)))
{
  return target_kind == TYPE_INDEXED && src_base == tgt_base &&
         src_param == tgt_param && (tgt_excl == 0u || src_excl == tgt_excl);
}

static bool v2_relate_overflow_kind(uint32_t a_kind, uint32_t b_kind, unsigned depth)
  _ensures(return == (depth >= 100u && a_kind == b_kind &&
                      (a_kind == TYPE_RECORD || a_kind == TYPE_TUPLE || a_kind == TYPE_ARRAY)))
{
  return depth >= 100u && a_kind == b_kind &&
         (a_kind == TYPE_RECORD || a_kind == TYPE_TUPLE || a_kind == TYPE_ARRAY);
}

static bool v2_relate_is_primitive_boxed_source(TypeId from, uint32_t kind)
  _ensures(return == (from == TYPE_STRING || from == TYPE_NUMBER || from == TYPE_BOOLEAN ||
                      from == TYPE_SYMBOL || from == TYPE_BIGINT || kind == TYPE_LITERAL))
{
  return from == TYPE_STRING || from == TYPE_NUMBER || from == TYPE_BOOLEAN ||
         from == TYPE_SYMBOL || from == TYPE_BIGINT || kind == TYPE_LITERAL;
}

static bool v2_relate_is_non_record_target(TypeId to, uint32_t kind)
  _ensures(return == (kind == TYPE_LITERAL || to == TYPE_STRING || to == TYPE_BOOLEAN ||
                      to == TYPE_NUMBER || to == TYPE_NULL || to == TYPE_UNDEFINED))
{
  return kind == TYPE_LITERAL || to == TYPE_STRING || to == TYPE_BOOLEAN ||
         to == TYPE_NUMBER || to == TYPE_NULL || to == TYPE_UNDEFINED;
}

static uint32_t v2_relate_finalize_cached(uint32_t result, bool unknown)
  _ensures(((result == REL_MAYBE && !unknown) ==> return == REL_TRUE) &&
           (!(result == REL_MAYBE && !unknown) ==> return == result))
{
  return (result == REL_MAYBE && !unknown) ? REL_TRUE : result;
}

/* 0は「ハッシュを記録していない」を表すので、名前の比較に進ませる。 */
static bool v2_relate_name_hash_may_match(uint32_t left, uint32_t right)
  _ensures(return == (left == 0u || right == 0u || left == right))
{
  return left == 0u || right == 0u || left == right;
}

static uint32_t v2_relate_app_hash_seed(TypeId base, uint32_t count)
  _ensures(return == ((base * 2654435761u) ^ count))
{
  return (base * 2654435761u) ^ count;
}

static uint32_t v2_relate_app_hash_step(uint32_t hash, TypeId member)
  _ensures(return == ((hash ^ member) * 2654435761u))
{
  return (hash ^ member) * 2654435761u;
}

static uint32_t v2_relate_app_bucket(uint32_t hash)
  _ensures(return < REL_APP_BUCKETS && return == (hash % REL_APP_BUCKETS))
{
  return hash % REL_APP_BUCKETS;
}

/* 両方が組み込み型の組は、キャッシュに載せない。 */
static bool v2_relate_is_cacheable(TypeId from, TypeId to, uint32_t count)
  _ensures(return == (from < count && to < count && (from >= TYPE_LITERAL || to >= TYPE_LITERAL)))
{
  return from < count && to < count && (from >= TYPE_LITERAL || to >= TYPE_LITERAL);
}

/* An active pair is a provisional success only within this proof. No
   descendant result is published, even if it returns before a failing sibling. */
typedef struct RelationEntry {
  TypeId from, to;
  Relation result;
  uint64_t epoch;
  uint32_t from_uid, to_uid;
  uint64_t maybe_epoch;
} RelationEntry;
static uint32_t v2_relate_union_slot(TypeId from, TypeId to)
  _ensures(return < 512u && return == ((from * 31u + to) % 512u))
{
  return (from * 31u + to) % 512u;
}

static uint64_t v2_relate_assumption_bit(unsigned depth)
  _requires(depth < 128u)
  _ensures(return == ((uint64_t)1u << (depth % 64u)))
{
  return UINT64_C(1) << (depth % 64u);
}

static bool v2_relate_can_replay(unsigned depth, unsigned height, unsigned anchor,
                                  uint32_t saved, uint32_t active, uint32_t serial)
  _requires(depth < 128u && height < 100u)
  _ensures(return == (anchor <= depth && saved == active && serial != UINT32_MAX && depth + height < 100u))
{
  return anchor <= depth && saved == active && serial != UINT32_MAX && depth + height < 100u;
}

/* Union comparisons can revisit a large shared subtree. Keep the proof local
   to one v2_relate call. A back-edge sets the bit of the assumed frame. The
   deepest such frame identifies the entire required prefix of the stack. */
typedef struct {
  TypeId from, to;
  uint64_t assumptions[2];
  uint64_t visited[8];
  uint32_t ticket;
  unsigned char anchor, height;
  bool unknown;
  Relation result;
  unsigned depth;
  uint64_t epoch;
  uint32_t from_uid, to_uid;
  uint64_t maybe_epoch;
} UnionEntry;
typedef struct UnionScratch {
  UnionEntry slots[512];
  struct UnionScratch *next;
} UnionScratch;
typedef struct {
  UnionScratch *scratch;
  uint64_t used[8];
  uint64_t assumptions[2];
  uint64_t visited[8];
  uint32_t serial, cycles;
  unsigned peak;
  uint32_t active[129];
} UnionProof;
typedef struct Pair Pair;
struct Pair {
  TypeId from, to;
  const Pair *previous;
  unsigned depth;
  UnionProof *proof;
  uint64_t ancestors;
};

/* Unknown operations are not coinductive assumptions. Only an active
   structural pair can discharge a Maybe when the root unwinds. */
static Relation incomplete(_out bool *unknown)
  _ensures(*unknown == true && return == REL_MAYBE)
{
  *unknown = true;
  return REL_MAYBE;
}

static bool same_literal_set(TypeGraph *g, TypeId left, TypeId right) {
  if (left == right)
    return true;
  V2Type x = g->types[left], y = g->types[right];
  if (x.kind != TYPE_UNION || y.kind != TYPE_UNION || x.count != y.count)
    return false;
  for (uint32_t k = 0; k < x.count; k++) {
    if (x.display[k] == y.display[k])
      continue;
    V2Type a = g->types[x.display[k]], b = g->types[y.display[k]];
    if (a.kind != TYPE_LITERAL || b.kind != TYPE_LITERAL || a.base != b.base ||
        (a.base == TYPE_STRING && a.fresh != b.fresh) || !a.literal || !b.literal || !eq(a.literal, b.literal))
      return false;
  }
  return true;
}

static bool same_projection(const V2Type *source, const V2Type *target) {
  return v2_relate_same_projection_fields(target->kind, source->base, target->base,
                                          source->parameter, target->parameter,
                                          source->excluded, target->excluded);
}

bool v2_same_application(TypeGraph *g, TypeId left, TypeId right, unsigned depth) {
  if (left == right)
    return true;
  if (!v2_relate_app_depth_ok(depth))
    return false;
  V2Type a = g->types[left], b = g->types[right];
  if (a.application)
    a = g->types[a.application];
  if (b.application)
    b = g->types[b.application];
  if (a.kind == TYPE_ARRAY && b.kind == TYPE_ARRAY && a.readonly == b.readonly)
    return v2_same_application(g, a.base, b.base, depth + 1);
  if (a.kind == TYPE_DEFERRED && b.kind == TYPE_DEFERRED && a.conditional && b.conditional &&
      a.aliasCount == 4 && b.aliasCount == 4) {
    for (uint32_t k = 0; k < 4; k++)
      if (!v2_same_application(g, a.aliasTypeArguments[k], b.aliasTypeArguments[k], depth + 1))
        return false;
    return true;
  }
  if (a.kind == TYPE_DEFERRED && b.kind == TYPE_DEFERRED && a.parameter && a.parameter == b.parameter &&
      g->types[a.parameter].kind == TYPE_ALIAS && a.aliasCount && a.aliasCount == b.aliasCount) {
    for (uint32_t k = 0; k < a.aliasCount; k++)
      if (!v2_same_application(g, a.aliasTypeArguments[k], b.aliasTypeArguments[k], depth + 1))
        return false;
    return true;
  }
  if (a.kind != TYPE_APPLICATION || b.kind != TYPE_APPLICATION || a.base != b.base || a.count != b.count)
    return false;
  for (uint32_t k = 0; k < a.count; k++)
    if (!v2_same_application(g, a.members[k], b.members[k], depth + 1))
      return false;
  return true;
}

static Relation relate(TypeGraph *g, TypeId from, TypeId to, const Pair *stack, unsigned depth, bool *unknown) {
  UnionProof *proof = stack->proof;
  if (depth > proof->peak)
    proof->peak = depth;
  if (!v2_relate_pair_in_bounds(from, to, g->count, depth))
    return incomplete(unknown);
  /* Forward references retain their slot when a union reduces to a primitive. */
  from = v2_relate_normalize_primitive(from, g->types[from].kind);
  to = v2_relate_normalize_primitive(to, g->types[to].kind);
  if (from == TYPE_POISON || to == TYPE_POISON)
    return incomplete(unknown);
  if (from == TYPE_ANY || to == TYPE_ANY)
    return (Relation)v2_relate_any_result(to);
  if (v2_relate_is_trivial_true(from, to))
    return REL_TRUE;
  /* ハッシュが衝突した場合は従来どおり祖先の型の組を照合する。 */
  uint32_t key = v2_relate_union_slot(from, to);
  uint64_t bit = v2_relate_assumption_bit(key % 64);
  for (const Pair *p = stack; (stack->ancestors & bit) && p->previous; p = p->previous)
    if (p->from == from && p->to == to) {
      if (proof->cycles != UINT32_MAX)
        proof->cycles++;
      proof->assumptions[p->depth / 64] |= v2_relate_assumption_bit(p->depth);
      V2TypeKind fk = g->types[from].kind, tk = g->types[to].kind;
      if ((fk == TYPE_APPLICATION && tk == TYPE_APPLICATION && g->types[from].base == g->types[to].base) ||
          (fk == TYPE_UNION && tk == TYPE_UNION) ||
          (fk == TYPE_APPLICATION && tk == TYPE_RECORD && g->types[from].base == to) ||
          (fk == TYPE_RECORD && tk == TYPE_APPLICATION && g->types[to].base == from) ||
          (fk == TYPE_RECORD && tk == TYPE_RECORD && g->types[from].instance && g->types[to].instance &&
           g->types[from].instance->source == g->types[to].instance->source))
        return REL_TRUE;
      return REL_MAYBE;
    }
  proof->visited[key / 64] |= bit;
  Pair current = {from, to, stack, depth, proof, stack->ancestors | bit};
  if (proof->serial != UINT32_MAX)
    proof->serial++;
  proof->active[depth + 1] = proof->serial;
  const V2Type *a = &g->types[from], *b = &g->types[to];
  /* Expando properties may widen or be extended by later statements. */
  if (a->kind == TYPE_FUNCTION && a->properties && b->kind == TYPE_RECORD)
    return incomplete(unknown);
  if (a->kind == TYPE_DEFERRED && a->parameter && !a->aliasCount &&
      g->types[a->parameter].kind == TYPE_ALIAS && g->types[a->parameter].base)
    return relate(g, g->types[a->parameter].base, to, &current, depth + 1, unknown);
  if (b->kind == TYPE_DEFERRED && b->parameter && !b->aliasCount &&
      g->types[b->parameter].kind == TYPE_ALIAS && g->types[b->parameter].base)
    return relate(g, from, g->types[b->parameter].base, &current, depth + 1, unknown);
  if (!a->incomplete && !b->incomplete && !a->fresh && !b->fresh &&
      ((a->application && b->kind == TYPE_APPLICATION) || (b->application && a->kind == TYPE_APPLICATION)) &&
      v2_same_application(g, from, to, 0))
    return REL_TRUE;
  if (!a->incomplete && a->kind == TYPE_DEFERRED && a->conditional && a->aliasCount == 4 &&
      a->aliasTypeArguments[2] > TYPE_POISON && a->aliasTypeArguments[3] > TYPE_POISON &&
      !(b->kind == TYPE_DEFERRED && b->conditional && b->aliasCount == 4)) {
    TypeId a2 = a->aliasTypeArguments[2], a3 = a->aliasTypeArguments[3];
    if (relate(g, a2, to, &current, depth + 1, unknown) == REL_TRUE &&
        relate(g, a3, to, &current, depth + 1, unknown) == REL_TRUE)
      return REL_TRUE;
    a = &g->types[from];
    b = &g->types[to];
  }
  if (!a->incomplete && !b->incomplete && a->kind == TYPE_DEFERRED && b->kind == TYPE_DEFERRED &&
      a->conditional && b->conditional && a->aliasCount == 4 && b->aliasCount == 4) {
    if (v2_same_application(g, from, to, 0))
      return REL_TRUE;
    TypeId a0 = a->aliasTypeArguments[0], a1 = a->aliasTypeArguments[1];
    TypeId a2 = a->aliasTypeArguments[2], a3 = a->aliasTypeArguments[3];
    TypeId b0 = b->aliasTypeArguments[0], b1 = b->aliasTypeArguments[1];
    TypeId b2 = b->aliasTypeArguments[2], b3 = b->aliasTypeArguments[3];
    if (a0 == b0 && a1 == b1 &&
        relate(g, a2, b2, &current, depth + 1, unknown) == REL_TRUE &&
        relate(g, a3, b3, &current, depth + 1, unknown) == REL_TRUE)
      return REL_TRUE;
    a = &g->types[from];
    b = &g->types[to];
  }
  if (!a->fresh && !b->fresh) {
    if (a->kind == TYPE_APPLICATION && b->kind == TYPE_RECORD && b->instance &&
        b->instance->source == a->base && g->types[a->base].parameter_count == a->count &&
        !g->types[a->base].incomplete) {
      V2Type owner = g->types[a->base];
      bool ok = true;
      for (uint32_t j = 0; ok && j < a->count; j++) {
        TypeId mapped = owner.parameters[j];
        for (const TypeMapper *m = &b->instance->mapper; m; m = m->next)
          if (m->parameter == mapped) { mapped = m->argument; break; }
        unsigned variance = g->types[owner.parameters[j]].variance;
        if ((variance != VAR_IN && relate(g, a->members[j], mapped, &current, depth + 1, unknown) != REL_TRUE) ||
            (variance != VAR_OUT && relate(g, mapped, a->members[j], &current, depth + 1, unknown) != REL_TRUE))
          ok = false;
      }
      if (ok)
        return REL_TRUE;
    }
    if (b->kind == TYPE_APPLICATION && a->kind == TYPE_RECORD && a->instance &&
        a->instance->source == b->base && g->types[b->base].parameter_count == b->count &&
        !g->types[b->base].incomplete) {
      V2Type owner = g->types[b->base];
      bool ok = true;
      for (uint32_t j = 0; ok && j < b->count; j++) {
        TypeId mapped = owner.parameters[j];
        for (const TypeMapper *m = &a->instance->mapper; m; m = m->next)
          if (m->parameter == mapped) { mapped = m->argument; break; }
        unsigned variance = g->types[owner.parameters[j]].variance;
        if ((variance != VAR_IN && relate(g, mapped, b->members[j], &current, depth + 1, unknown) != REL_TRUE) ||
            (variance != VAR_OUT && relate(g, b->members[j], mapped, &current, depth + 1, unknown) != REL_TRUE))
          ok = false;
      }
      if (ok)
        return REL_TRUE;
    }
  }
  if (!a->incomplete && !b->incomplete && !a->fresh && !b->fresh &&
      a->kind == TYPE_RECORD && b->kind == TYPE_RECORD) {
    if (a->instance && b->instance && a->instance->source == b->instance->source &&
        a->instance->source_uid == b->instance->source_uid &&
        a->instance->source > TYPE_POISON && !g->types[a->instance->source].incomplete) {
      V2Type owner = g->types[a->instance->source];
      if (owner.parameter_count && owner.parameters) {
        bool same = true;
        for (uint32_t j = 0; same && j < owner.parameter_count; j++) {
          TypeId tp = owner.parameters[j], am = tp, bm = tp;
          uint32_t auid = 0, buid = 0;
          bool has_a = false, has_b = false;
          for (const TypeMapper *m = &a->instance->mapper; m; m = m->next)
            if (m->parameter == tp) { am = m->argument; auid = m->arg_uid; has_a = true; break; }
          for (const TypeMapper *m = &b->instance->mapper; m; m = m->next)
            if (m->parameter == tp) { bm = m->argument; buid = m->arg_uid; has_b = true; break; }
          same = has_a == has_b && am == bm && (!has_a || auid == buid);
        }
        if (same)
          return REL_TRUE;
      }
    }
    if (a->application && g->types[a->application].kind == TYPE_APPLICATION &&
        g->types[a->application].base == to && g->types[a->application].count == b->parameter_count) {
      V2Type app = g->types[a->application];
      bool same = true;
      for (uint32_t j = 0; same && j < app.count; j++) {
        TypeId def = g->types[b->parameters[j]].default_type;
        unsigned variance = g->types[b->parameters[j]].variance;
        same = app.members[j] == b->parameters[j] ||
               (def && (app.members[j] == def ||
                ((variance == VAR_IN || relate(g, app.members[j], def, &current, depth + 1, unknown) == REL_TRUE) &&
                 (!(variance & VAR_IN) || relate(g, def, app.members[j], &current, depth + 1, unknown) == REL_TRUE))));
      }
      if (same)
        return REL_TRUE;
    }
    if (b->application && g->types[b->application].kind == TYPE_APPLICATION &&
        g->types[b->application].base == from && g->types[b->application].count == a->parameter_count) {
      V2Type app = g->types[b->application];
      bool same = true;
      for (uint32_t j = 0; same && j < app.count; j++)
        same = app.members[j] == a->parameters[j];
      if (same)
        return REL_TRUE;
    }
  }
  if (b->kind == TYPE_RECORD && b->base == TYPE_ANY && !b->properties && !b->signature &&
      !b->construct && !b->number_index && !b->parameter && !b->incomplete && !a->incomplete &&
      (a->kind == TYPE_RECORD || (a->kind == TYPE_APPLICATION && g->types[a->base].kind == TYPE_RECORD)))
    return REL_TRUE;
  if (a->kind == TYPE_DEFERRED && b->kind == TYPE_DEFERRED && a->literal && b->literal &&
      eq(a->literal, "Readonly") && eq(b->literal, "Readonly") && a->aliasCount == 1 && b->aliasCount == 1)
    return relate(g, a->aliasTypeArguments[0], b->aliasTypeArguments[0], &current, depth + 1, unknown);
  if (b->kind == TYPE_DEFERRED && b->literal && eq(b->literal, "Readonly") && b->aliasCount == 1 &&
      relate(g, from, b->aliasTypeArguments[0], &current, depth + 1, unknown) == REL_TRUE)
    return REL_TRUE;
  if (a->kind == TYPE_DEFERRED && a->literal && eq(a->literal, "Readonly") && a->aliasCount == 1 &&
      g->types[a->aliasTypeArguments[0]].kind == TYPE_PARAMETER && b->kind == TYPE_RECORD && b->base == TYPE_ANY &&
      !b->properties && !b->signature && !b->construct && !b->number_index && !b->parameter && !b->incomplete)
    return REL_TRUE;
  if (a->kind == TYPE_DEFERRED && a->literal && eq(a->literal, "Readonly") && a->aliasCount == 1 &&
      (to == TYPE_OBJECT || (b->kind == TYPE_RECORD && b->base == TYPE_ANY) ||
       (b->kind == TYPE_RECORD && g->types[a->aliasTypeArguments[0]].kind == TYPE_RECORD) ||
       (b->kind == TYPE_ARRAY && b->readonly && g->types[a->aliasTypeArguments[0]].kind == TYPE_ARRAY)))
    return relate(g, a->aliasTypeArguments[0], to, &current, depth + 1, unknown);
  if (b->kind == TYPE_RECORD && !b->base && !b->properties && !b->signature &&
      (!b->construct || (g->types[b->construct].kind == TYPE_CLASS && g->types[b->construct].signature &&
       g->types[b->construct].signature->result == to)) && !b->number_index && !b->incomplete && !b->parameter &&
      (from == TYPE_EXCEPTION || (!b->construct && v2_relate_is_primitive_boxed_source(from, a->kind)) || (a->kind == TYPE_RECORD && !a->incomplete && a->base && !a->properties)))
    return REL_TRUE;
  if (a->kind == TYPE_RECORD && a->asserted_type && b->kind == TYPE_DEFERRED && b->literal &&
      eq(b->literal, "InstanceType") && b->aliasCount == 1) {
    V2Type x = g->types[a->asserted_type], y = g->types[b->aliasTypeArguments[0]];
    if (x.kind == TYPE_INDEXED && y.kind == TYPE_INDEXED && x.base == y.base &&
        g->types[x.parameter].kind == TYPE_LITERAL && g->types[y.parameter].kind == TYPE_LITERAL &&
        g->types[x.parameter].base == TYPE_STRING && g->types[y.parameter].base == TYPE_STRING &&
        eq(g->types[x.parameter].literal, g->types[y.parameter].literal))
      return REL_TRUE;
  }
  if (a->kind == TYPE_CLASS && b->kind == TYPE_CLASS && a->signature && b->signature &&
      !b->properties && b->signature->abstract && b->signature->rest && b->signature->count == 1 &&
      g->types[b->signature->parameters[0]].kind == TYPE_ARRAY &&
      g->types[b->signature->parameters[0]].base == TYPE_ANY)
    return relate(g, a->signature->result, b->signature->result, &current, depth + 1, unknown);
  if (a->kind == TYPE_CLASS && b->kind == TYPE_CLASS && a->signature && a->signature == b->signature &&
      (b->base == from || a->base == to || a->properties == b->properties))
    return REL_TRUE;
  if (a->kind == TYPE_CLASS && b->kind == TYPE_CLASS && a->literal && b->literal && eq(a->literal, b->literal) &&
      a->signature && b->signature && a->signature->result == b->signature->result)
    return REL_TRUE;
  if (a->kind == TYPE_CLASS && b->kind == TYPE_CLASS && a->signature && b->signature &&
      !b->properties && !a->signature->abstract && !a->signature->generic && !b->signature->generic &&
      !a->signature->overload && !b->signature->overload && !a->signature->rest && !b->signature->rest &&
      a->signature->count == b->signature->count && a->signature->required <= b->signature->required) {
    Relation ok = REL_TRUE;
    for (uint32_t j = 0; ok == REL_TRUE && j < a->signature->count; j++)
      ok = relate(g, b->signature->parameters[j], a->signature->parameters[j], &current, depth + 1, unknown);
    if (ok == REL_TRUE)
      return relate(g, a->signature->result, b->signature->result, &current, depth + 1, unknown);
  }
  if (depth < 16 && a->kind == TYPE_CLASS && b->kind == TYPE_CLASS && a->signature && b->signature &&
      !b->properties && !a->signature->abstract && !a->signature->overload && !b->signature->overload &&
      !a->signature->rest && !b->signature->rest &&
      a->signature->count == b->signature->count && a->signature->required <= b->signature->required &&
      a->signature->result && b->signature->result) {
    TypeId hp0 = a->signature->parameter ? a->signature->parameter :
        g->types[a->signature->result].parameter_count == 1 ? g->types[a->signature->result].parameters[0] : 0;
    TypeId np0 = b->signature->parameter ? b->signature->parameter :
        g->types[b->signature->result].parameter_count == 1 ? g->types[b->signature->result].parameters[0] : 0;
    if (hp0 && np0 && ((a->signature->type_count == 1 && b->signature->type_count == 1) ||
        (g->types[a->signature->result].parameter_count == 1 && g->types[b->signature->result].parameter_count == 1))) {
      TypeMapper map = {hp0, np0};
      bool inherits = a->signature->result == b->signature->result;
      TypeId cur = a->signature->result;
      TypeId cur_arg = hp0;
      for (unsigned d = 0; !inherits && d < 8 && cur > TYPE_POISON; d++) {
        TypeId sup = g->types[cur].heritage;
        if (!sup) break;
        if (g->types[sup].application) sup = g->types[sup].application;
        TypeId base = g->types[sup].kind == TYPE_APPLICATION ? g->types[sup].base :
            g->types[sup].instance ? g->types[sup].instance->source : sup;
        if (g->types[sup].kind == TYPE_APPLICATION && g->types[sup].count == 1) {
          TypeId cur_p0 = g->types[cur].parameter_count == 1 ? g->types[cur].parameters[0] : 0;
          TypeId sup_m0 = g->types[sup].members[0];
          if (cur_p0 && sup_m0 != cur_p0)
            cur_arg = v2_instantiate(g, sup_m0, (TypeMapper){cur_p0, cur_arg});
          if (cur_arg == TYPE_POISON)
            break;
        } else {
          cur_arg = 0;
        }
        if (base == b->signature->result && cur_arg == hp0)
          inherits = true;
        cur = base;
      }
      a = &g->types[from];
      b = &g->types[to];
      if (inherits) {
        bool ok = true;
        for (uint32_t j = 0; ok && j < a->signature->count; j++) {
          TypeId hp = v2_instantiate(g, a->signature->parameters[j], map);
          a = &g->types[from];
          b = &g->types[to];
          ok = hp != TYPE_POISON &&
               relate(g, b->signature->parameters[j], hp, &current, depth + 1, unknown) == REL_TRUE;
        }
        if (ok)
          return REL_TRUE;
      }
    }
  }
  if (a->kind == TYPE_CLASS && b->kind == TYPE_RECORD && !b->incomplete && !b->base &&
      !b->number_index && !b->signature && !b->construct && b->properties) {
    bool ok = true;
    for (Property *p = b->properties; ok && p; p = p->next) {
      if (p->owner) { ok = false; break; }
      if (eq(p->name, "name") && relate(g, TYPE_STRING, p->type, &current, depth + 1, unknown) == REL_TRUE)
        continue;
      if (eq(p->name, "length") && relate(g, TYPE_NUMBER, p->type, &current, depth + 1, unknown) == REL_TRUE)
        continue;
      Property *own = NULL;
      for (Property *q = a->properties; q; q = q->next)
        if (p->name == q->name || (v2_relate_name_hash_may_match(p->name_hash, q->name_hash) && p->name[0] == q->name[0] && eq(q->name, p->name))) { own = q; break; }
      ok = own && !own->owner && !(own->optional && !p->optional) &&
           !(p->forbids_undefined && own->optional && !own->forbids_undefined) &&
           relate(g, (p->forbids_undefined && own->forbids_undefined) ? own->exact_type : own->type,
                  p->forbids_undefined ? p->exact_type : p->type, &current, depth + 1, unknown) == REL_TRUE;
    }
    if (ok)
      return REL_TRUE;
  }
  if (a->kind == TYPE_RECORD && b->kind == TYPE_RECORD && a->construct && b->construct &&
      !a->properties && !b->properties && !a->signature && !b->signature &&
      !a->base && !b->base && !a->number_index && !b->number_index &&
      !a->incomplete && !b->incomplete) {
    V2Type ca = g->types[a->construct], cb = g->types[b->construct];
    if ((ca.kind == TYPE_CLASS || ca.kind == TYPE_FUNCTION) &&
        (cb.kind == TYPE_CLASS || cb.kind == TYPE_FUNCTION) &&
        ca.signature && cb.signature && !ca.signature->generic && !cb.signature->generic &&
        !ca.signature->overload && !cb.signature->overload && !ca.signature->rest && !cb.signature->rest &&
        ca.signature->count == cb.signature->count && ca.signature->required <= cb.signature->required) {
      Relation ok = REL_TRUE;
      for (uint32_t j = 0; ok == REL_TRUE && j < ca.signature->count; j++)
        ok = relate(g, cb.signature->parameters[j], ca.signature->parameters[j], &current, depth + 1, unknown);
      if (ok == REL_TRUE)
        return relate(g, ca.signature->result, cb.signature->result, &current, depth + 1, unknown);
    }
  }
  if (a->kind == TYPE_CLASS && a->signature && !a->signature->abstract && !a->signature->overload && !a->signature->rest &&
      ((b->kind == TYPE_RECORD && b->construct && !b->properties && !b->base && !b->signature && !b->number_index) ||
       (b->kind == TYPE_CLASS && b->signature && !b->properties))) {
    V2Type ctor = b->kind == TYPE_RECORD ? g->types[b->construct] : *b;
    if ((ctor.kind == TYPE_CLASS || ctor.kind == TYPE_FUNCTION) && ctor.signature && !ctor.signature->overload && !ctor.signature->rest &&
        a->signature->required <= ctor.signature->count) {
      TypeId result = a->signature->result;
      V2Type rt = g->types[result];
      if (rt.kind == TYPE_RECORD && rt.parameter_count > 0 && !ctor.signature->generic && !ctor.signature->type_count) {
        TypeId *def = alloc_zero(g->arena, rt.parameter_count * sizeof *def);
        bool ok = true;
        for (uint32_t j = 0; j < rt.parameter_count; j++) {
          V2Type p = g->types[rt.parameters[j]];
          def[j] = p.default_type && p.default_type != TYPE_POISON ? p.default_type : p.base;
          if (!def[j] || def[j] == TYPE_POISON)
            ok = false;
        }
        if (ok) {
          uint32_t ah = v2_relate_app_hash_seed(result, rt.parameter_count);
          for (uint32_t j = 0; j < rt.parameter_count; j++)
            ah = v2_relate_app_hash_step(ah, def[j]);
          TypeId cached = 0;
          if (g->applications) {
            for (ApplicationEntry *e = g->applications->buckets[v2_relate_app_bucket(ah)]; e; e = e->next) {
              if (e->hash == ah && e->id < g->count && g->types[e->id].uid == e->uid) {
                const V2Type *ex = &g->types[e->id];
                if (ex->kind == TYPE_APPLICATION && ex->base == result && ex->count == rt.parameter_count &&
                    ex->members && !memcmp(ex->members, def, rt.parameter_count * sizeof(TypeId))) {
                  cached = e->id;
                  break;
                }
              }
            }
          }
          if (cached)
            result = cached;
          else {
            result = v2_type(g, (V2Type){.kind = TYPE_APPLICATION, .base = result, .members = def, .count = rt.parameter_count});
            if (result > TYPE_POISON) {
              if (!g->applications)
                g->applications = alloc_zero(g->arena, sizeof *g->applications);
              ApplicationEntry *e = NEW(g->arena, ApplicationEntry);
              *e = (ApplicationEntry){result, g->types[result].uid, ah,
                                      g->applications->buckets[v2_relate_app_bucket(ah)]};
              g->applications->buckets[v2_relate_app_bucket(ah)] = e;
            }
            a = &g->types[from];
            b = &g->types[to];
          }
        }
      }
      Relation res = relate(g, result, ctor.signature->result, &current, depth + 1, unknown);
      for (uint32_t j = 0; res == REL_TRUE && j < a->signature->count && j < ctor.signature->count; j++)
        res = relate(g, ctor.signature->parameters[j], a->signature->parameters[j], &current, depth + 1, unknown);
      if (res != REL_MAYBE)
        return res;
    }
  }
  if (v2_relate_overflow_kind(a->kind, b->kind, depth)) {
    g->comparison_overflow = true;
    return incomplete(unknown);
  }
  if (a->kind == TYPE_DEFERRED && b->kind == TYPE_DEFERRED && a->literal && b->literal &&
      eq(a->literal, "mapped projection") && eq(b->literal, "mapped projection") &&
      a->default_type == b->default_type && a->aliasCount == 2 && b->aliasCount == 2 &&
      g->types[a->aliasTypeArguments[1]].parameter == g->types[b->aliasTypeArguments[1]].parameter)
    return REL_TRUE;
  if (a->kind == TYPE_DEFERRED && b->kind == TYPE_DEFERRED && !a->incomplete && !b->incomplete &&
      !a->excluded && !b->excluded && v2_same_application(g, from, to, 0))
    return REL_TRUE;
  if (a->kind == TYPE_DEFERRED && b->kind == TYPE_DEFERRED && a->conditional && b->conditional &&
      a->aliasCount == 4 && b->aliasCount == 4 && v2_same_application(g, from, to, 0))
    return REL_TRUE;
  if (a->kind == TYPE_DEFERRED && b->kind == TYPE_DEFERRED && a->parameter && b->parameter &&
      a->aliasCount == 1 && b->aliasCount == 1 && a->aliasTypeArguments[0] == b->aliasTypeArguments[0] &&
      a->parameter != b->parameter) {
    V2Type x = g->types[a->parameter], y = g->types[b->parameter];
    V2Type left = g->types[x.base], right = g->types[y.base];
    if (x.kind == TYPE_ALIAS && y.kind == TYPE_ALIAS && left.kind == TYPE_DEFERRED && right.kind == TYPE_DEFERRED &&
        left.literal && right.literal && eq(left.literal, "Exclude") && eq(right.literal, "Exclude") &&
        left.aliasCount == 2 && right.aliasCount == 2 && left.aliasTypeArguments[0] == x.parameter &&
        right.aliasTypeArguments[0] == y.parameter && same_literal_set(g, left.aliasTypeArguments[1], right.aliasTypeArguments[1]))
      return REL_TRUE;
  }
  if (a->kind == TYPE_DEFERRED && b->kind == TYPE_DEFERRED && a->literal && b->literal &&
      eq(a->literal, "FlatArray") && eq(b->literal, "FlatArray") && a->aliasCount == 2 && b->aliasCount == 2 &&
      a->aliasTypeArguments[1] == b->aliasTypeArguments[1]) {
    V2Type x = g->types[a->aliasTypeArguments[0]], y = g->types[b->aliasTypeArguments[0]];
    if (x.kind == TYPE_ARRAY && y.kind == TYPE_ARRAY && x.base == y.base)
      return REL_TRUE;
  }
  if (a->kind == TYPE_DEFERRED && a->base == TYPE_STRING && to == TYPE_STRING)
    return REL_TRUE;
  if (a->kind == TYPE_DEFERRED && b->kind == TYPE_DEFERRED && a->literal && b->literal &&
      eq(a->literal, "Partial") && eq(b->literal, "Partial") && a->aliasCount == 1 && b->aliasCount == 1 &&
      relate(g, a->aliasTypeArguments[0], b->aliasTypeArguments[0], &current, depth + 1, unknown) == REL_TRUE &&
      relate(g, b->aliasTypeArguments[0], a->aliasTypeArguments[0], &current, depth + 1, unknown) == REL_TRUE)
    return REL_TRUE;
  if (a->kind == TYPE_DEFERRED && b->kind == TYPE_DEFERRED && a->literal && b->literal &&
      (eq(a->literal, "Pick") || eq(a->literal, "Partial") || eq(a->literal, "Required")) &&
      eq(a->literal, b->literal) && a->aliasCount && a->aliasCount == b->aliasCount &&
      !memcmp(a->aliasTypeArguments, b->aliasTypeArguments, a->aliasCount * sizeof(TypeId)))
    return REL_TRUE;
  if (a->kind == TYPE_DEFERRED && b->kind == TYPE_DEFERRED && a->base == TYPE_STRING &&
      b->base == TYPE_STRING && a->literal && b->literal && eq(a->literal, b->literal) &&
      a->aliasCount > 0 && a->aliasCount == b->aliasCount &&
      !memcmp(a->aliasTypeArguments, b->aliasTypeArguments, a->aliasCount * sizeof(TypeId)))
    return REL_TRUE;
  if (a->kind == TYPE_INDEXED && b->kind == TYPE_INDEXED && a->excluded == b->excluded &&
      g->types[a->parameter].literal && g->types[b->parameter].literal && eq(g->types[a->parameter].literal, "keyof") &&
      eq(g->types[b->parameter].literal, "keyof") && g->types[a->parameter].aliasCount == 1 &&
      g->types[b->parameter].aliasCount == 1 &&
      relate(g, a->base, b->base, &current, depth + 1, unknown) == REL_TRUE &&
      relate(g, b->base, a->base, &current, depth + 1, unknown) == REL_TRUE &&
      relate(g, g->types[a->parameter].aliasTypeArguments[0], g->types[b->parameter].aliasTypeArguments[0],
             &current, depth + 1, unknown) == REL_TRUE)
    return REL_TRUE;
  if (a->kind == TYPE_DEFERRED && b->kind == TYPE_DEFERRED && a->literal && b->literal &&
      eq(a->literal, "mapped") && eq(b->literal, "mapped") && a->aliasCount == 2 && b->aliasCount == 2 &&
      a->default_type == b->default_type && a->aliasTypeArguments[1] == b->aliasTypeArguments[1])
    return REL_TRUE;
  if (a->kind == TYPE_APPLICATION && b->kind == TYPE_RECORD && !b->properties &&
      !b->signature && !b->base && !b->incomplete && !b->literal)
    return REL_TRUE;
  if (a->kind == TYPE_DEFERRED && b->kind == TYPE_DEFERRED && a->literal && b->literal &&
      eq(a->literal, "keyof") && eq(b->literal, "keyof") && a->aliasCount == 1 && b->aliasCount == 1 &&
      a->aliasTypeArguments[0] == b->aliasTypeArguments[0])
    return REL_TRUE;
  if (a->kind == TYPE_DEFERRED && a->literal && eq(a->literal, "keyof") && a->aliasCount == 1 &&
      b->kind == TYPE_UNION && b->count >= 3) {
    bool has_s = false, has_n = false, has_sym = false;
    for (uint32_t k = 0; k < b->count; k++) {
      has_s |= b->members[k] == TYPE_STRING;
      has_n |= b->members[k] == TYPE_NUMBER;
      has_sym |= b->members[k] == TYPE_SYMBOL;
    }
    if (has_s && has_n && has_sym)
      return REL_TRUE;
  }
  if (b->kind == TYPE_DEFERRED && b->literal && eq(b->literal, "keyof") && b->aliasCount == 1 &&
      g->types[b->aliasTypeArguments[0]].kind == TYPE_PARAMETER &&
      g->types[g->types[b->aliasTypeArguments[0]].base].kind == TYPE_RECORD &&
      g->types[g->types[b->aliasTypeArguments[0]].base].all_keys &&
      (from == TYPE_STRING || from == TYPE_NUMBER || from == TYPE_SYMBOL ||
       (a->kind == TYPE_LITERAL && (a->base == TYPE_STRING || a->base == TYPE_NUMBER))))
    return REL_TRUE;
  if (a->kind == TYPE_DEFERRED && b->kind == TYPE_DEFERRED && a->literal && b->literal &&
      eq(a->literal, "Omit") && eq(b->literal, "Omit") && a->aliasCount == 2 && b->aliasCount == 2 &&
      !memcmp(a->aliasTypeArguments, b->aliasTypeArguments, 2 * sizeof(TypeId)))
    return REL_TRUE;
  if (a->kind == TYPE_PARAMETER && a->excluded == TYPE_UNDEFINED && b->kind == TYPE_DEFERRED &&
      b->parameter && b->aliasCount == 1 && b->aliasTypeArguments[0] == a->base) {
    V2Type alias = g->types[b->parameter], body = g->types[alias.base];
    if (body.intersection && body.aliasCount == 2 && body.aliasTypeArguments[0] == alias.parameter) {
      V2Type rest = g->types[body.aliasTypeArguments[1]];
      if (rest.kind == TYPE_UNION && rest.count == 2 && rest.members[0] == TYPE_NULL) {
        V2Type empty = g->types[rest.members[1]];
        if (empty.kind == TYPE_RECORD && !empty.properties && !empty.base && !empty.signature && !empty.construct && !empty.number_index)
          return REL_TRUE;
      }
    }
  }
  if (a->kind == TYPE_DEFERRED && a->base == TYPE_OBJECT && !a->incomplete && a->aliasCount >= 2 &&
      g->types[a->aliasTypeArguments[0]].kind == TYPE_PARAMETER && b->kind == TYPE_RECORD &&
      !b->base && !b->properties && !b->signature && !b->construct && !b->number_index && !b->incomplete && !b->parameter)
    return REL_TRUE;
  if (a->kind == TYPE_DEFERRED && a->parameter && !a->incomplete && b->kind == TYPE_LIB &&
      g->types[a->parameter].kind == TYPE_ALIAS) {
    V2Type body = g->types[g->types[a->parameter].base];
    for (uint32_t k = 0; body.intersection && !body.incomplete && k < body.aliasCount; k++)
      if (body.aliasTypeArguments[k] == to)
        return REL_TRUE;
  }
  if (a->kind == TYPE_RECORD && a->intersection && !a->incomplete && a->base == to && b->kind == TYPE_LIB)
    return REL_TRUE;
  if (a->intersection && a->aliasCount == 2 && a->aliasTypeArguments[0] == to &&
      (to == TYPE_STRING || to == TYPE_NUMBER || b->kind == TYPE_ARRAY) && g->types[a->aliasTypeArguments[1]].kind == TYPE_RECORD)
    return REL_TRUE;
  if (to == TYPE_OBJECT && a->kind == TYPE_DEFERRED && a->intersection && !a->incomplete) {
    for (uint32_t k = 0; k < a->aliasCount; k++) {
      V2Type part = g->types[a->aliasTypeArguments[k]];
      if (part.kind == TYPE_RECORD && !part.incomplete && (part.base || part.signature || part.construct))
        return REL_TRUE;
    }
  }
  if (a->intersection && b->intersection && a->aliasCount && a->aliasCount == b->aliasCount) {
    for (uint32_t k = 0; k < a->aliasCount; k++)
      if (relate(g, a->aliasTypeArguments[k], b->aliasTypeArguments[k], &current, depth + 1, unknown) != REL_TRUE)
        return incomplete(unknown);
    return REL_TRUE;
  }
  if (a->kind == TYPE_DEFERRED && a->intersection && !a->incomplete && a->aliasCount) {
    for (uint32_t k = 0; k < a->aliasCount; k++) {
      bool ignored = false;
      if (relate(g, a->aliasTypeArguments[k], to, &current, depth + 1, &ignored) == REL_TRUE)
        return REL_TRUE;
    }
  }
  if (a->kind == TYPE_DEFERRED && b->kind == TYPE_DEFERRED && a->literal && b->literal &&
      eq(a->literal, "Omit") && eq(b->literal, "Omit") && a->aliasCount == 2 && b->aliasCount == 2 &&
      a->aliasTypeArguments[1] == TYPE_NEVER &&
      relate(g, a->aliasTypeArguments[0], b->aliasTypeArguments[0], &current, depth + 1, unknown) == REL_TRUE)
    return REL_TRUE;
  if (b->kind == TYPE_DEFERRED && b->literal && (eq(b->literal, "Partial") || eq(b->literal, "Readonly")) && b->aliasCount == 1 &&
      relate(g, from, b->aliasTypeArguments[0], &current, depth + 1, unknown) == REL_TRUE)
    return REL_TRUE;
  if (b->kind == TYPE_DEFERRED && b->intersection && !b->incomplete && b->aliasCount == 2 &&
      g->types[b->aliasTypeArguments[1]].kind == TYPE_RECORD && !g->types[b->aliasTypeArguments[1]].incomplete &&
      !g->types[b->aliasTypeArguments[1]].base && !g->types[b->aliasTypeArguments[1]].signature &&
      !g->types[b->aliasTypeArguments[1]].construct && !g->types[b->aliasTypeArguments[1]].number_index) {
    bool all_opt = true;
    for (Property *p = g->types[b->aliasTypeArguments[1]].properties; all_opt && p; p = p->next) {
      all_opt = !p->owner && p->optional;
      if (!all_opt) break;
      if (a->kind == TYPE_RECORD && !a->incomplete) {
        bool found = false;
        for (Property *q = a->properties; all_opt && q; q = q->next)
          if (p->name == q->name || (v2_relate_name_hash_may_match(p->name_hash, q->name_hash) && p->name[0] == q->name[0] && eq(q->name, p->name))) {
            found = true;
            if (q->owner || (p->forbids_undefined && q->optional && !q->forbids_undefined))
              return REL_FALSE;
            TypeId qtype = (p->forbids_undefined && q->forbids_undefined) ? q->exact_type : q->type;
            TypeId ptype = p->forbids_undefined ? p->exact_type : p->type;
            V2Type qt = g->types[qtype];
            for (uint32_t m = 0; all_opt && m < (qt.kind == TYPE_UNION ? qt.count : 1); m++) {
              TypeId arm = qt.kind == TYPE_UNION ? qt.members[m] : qtype;
              if (arm == TYPE_UNDEFINED && p->optional && !p->forbids_undefined) continue;
              Relation r = relate(g, arm, ptype, &current, depth + 1, unknown);
              a = &g->types[from];
              b = &g->types[to];
              qt = g->types[qtype];
              if (r == REL_FALSE)
                return REL_FALSE;
              if (r != REL_TRUE)
                all_opt = false;
            }
          }
        if (all_opt && !found && a->base) {
          Relation r = relate(g, a->base, p->forbids_undefined ? p->exact_type : p->type, &current, depth + 1, unknown);
          a = &g->types[from];
          b = &g->types[to];
          if (r == REL_FALSE)
            return REL_FALSE;
          if (r != REL_TRUE)
            all_opt = false;
        }
      } else if (a->kind == TYPE_DEFERRED && a->intersection && !a->incomplete && a->aliasCount) {
        for (uint32_t k = 0; all_opt && k < a->aliasCount; k++) {
          TypeId arm_id = a->aliasTypeArguments[k];
          V2Type arm = g->types[arm_id];
          if (arm.kind == TYPE_RECORD && !arm.incomplete) {
            for (Property *q = arm.properties; all_opt && q; q = q->next)
              if (p->name == q->name || (v2_relate_name_hash_may_match(p->name_hash, q->name_hash) && p->name[0] == q->name[0] && eq(q->name, p->name))) {
                if (q->owner || (p->forbids_undefined && q->optional && !q->forbids_undefined))
                  return REL_FALSE;
                TypeId qtype = (p->forbids_undefined && q->forbids_undefined) ? q->exact_type : q->type;
                TypeId ptype = p->forbids_undefined ? p->exact_type : p->type;
                V2Type qt = g->types[qtype];
                for (uint32_t m = 0; all_opt && m < (qt.kind == TYPE_UNION ? qt.count : 1); m++) {
                  TypeId qarm = qt.kind == TYPE_UNION ? qt.members[m] : qtype;
                  if (qarm == TYPE_UNDEFINED && p->optional && !p->forbids_undefined) continue;
                  Relation r = relate(g, qarm, ptype, &current, depth + 1, unknown);
                  a = &g->types[from];
                  b = &g->types[to];
                  qt = g->types[qtype];
                  if (r == REL_FALSE)
                    return REL_FALSE;
                  if (r != REL_TRUE)
                    all_opt = false;
                }
              }
          } else {
            all_opt = false;
          }
        }
      } else if (from == b->aliasTypeArguments[0] &&
                 ((p->name && p->name[0] == '[') ||
                  (from < TYPE_LITERAL && (p->type == TYPE_NEVER || p->type == TYPE_UNDEFINED) &&
                   p->name && !eq(p->name, "length") && !eq(p->name, "toString") && !eq(p->name, "valueOf")))) {
        continue;
      } else {
        all_opt = false;
      }
    }
    if (all_opt && relate(g, from, b->aliasTypeArguments[0], &current, depth + 1, unknown) == REL_TRUE)
      return REL_TRUE;
  }
  if (b->kind == TYPE_RECORD && b->intersection && b->base && !b->incomplete &&
      !b->signature && !b->construct && !b->number_index) {
    bool all_opt = true;
    for (Property *p = b->properties; all_opt && p; p = p->next) {
      all_opt = !p->owner && p->optional;
      if (!all_opt) break;
      if (a->kind == TYPE_RECORD && !a->incomplete) {
        bool found = false;
        for (Property *q = a->properties; all_opt && q; q = q->next)
          if (p->name == q->name || (v2_relate_name_hash_may_match(p->name_hash, q->name_hash) && p->name[0] == q->name[0] && eq(q->name, p->name))) {
            found = true;
            if (q->owner || (p->forbids_undefined && q->optional && !q->forbids_undefined))
              return REL_FALSE;
            TypeId qtype = (p->forbids_undefined && q->forbids_undefined) ? q->exact_type : q->type;
            TypeId ptype = p->forbids_undefined ? p->exact_type : p->type;
            V2Type qt = g->types[qtype];
            for (uint32_t m = 0; all_opt && m < (qt.kind == TYPE_UNION ? qt.count : 1); m++) {
              TypeId arm = qt.kind == TYPE_UNION ? qt.members[m] : qtype;
              if (arm == TYPE_UNDEFINED && p->optional && !p->forbids_undefined) continue;
              Relation r = relate(g, arm, ptype, &current, depth + 1, unknown);
              a = &g->types[from];
              b = &g->types[to];
              qt = g->types[qtype];
              if (r == REL_FALSE)
                return REL_FALSE;
              if (r != REL_TRUE)
                all_opt = false;
            }
          }
        if (all_opt && !found && a->base) {
          Relation r = relate(g, a->base, p->forbids_undefined ? p->exact_type : p->type, &current, depth + 1, unknown);
          a = &g->types[from];
          b = &g->types[to];
          if (r == REL_FALSE)
            return REL_FALSE;
          if (r != REL_TRUE)
            all_opt = false;
        }
      } else if (a->kind == TYPE_DEFERRED && a->intersection && !a->incomplete && a->aliasCount) {
        for (uint32_t k = 0; all_opt && k < a->aliasCount; k++) {
          TypeId arm_id = a->aliasTypeArguments[k];
          V2Type arm = g->types[arm_id];
          if (arm.kind == TYPE_RECORD && !arm.incomplete) {
            for (Property *q = arm.properties; all_opt && q; q = q->next)
              if (p->name == q->name || (v2_relate_name_hash_may_match(p->name_hash, q->name_hash) && p->name[0] == q->name[0] && eq(q->name, p->name))) {
                if (q->owner || (p->forbids_undefined && q->optional && !q->forbids_undefined))
                  return REL_FALSE;
                TypeId qtype = (p->forbids_undefined && q->forbids_undefined) ? q->exact_type : q->type;
                TypeId ptype = p->forbids_undefined ? p->exact_type : p->type;
                V2Type qt = g->types[qtype];
                for (uint32_t m = 0; all_opt && m < (qt.kind == TYPE_UNION ? qt.count : 1); m++) {
                  TypeId qarm = qt.kind == TYPE_UNION ? qt.members[m] : qtype;
                  if (qarm == TYPE_UNDEFINED && p->optional && !p->forbids_undefined) continue;
                  Relation r = relate(g, qarm, ptype, &current, depth + 1, unknown);
                  a = &g->types[from];
                  b = &g->types[to];
                  qt = g->types[qtype];
                  if (r == REL_FALSE)
                    return REL_FALSE;
                  if (r != REL_TRUE)
                    all_opt = false;
                }
              }
          } else {
            all_opt = false;
          }
        }
      } else if (from == b->base &&
                 ((p->name && p->name[0] == '[') ||
                  (from < TYPE_LITERAL && (p->type == TYPE_NEVER || p->type == TYPE_UNDEFINED) &&
                   p->name && !eq(p->name, "length") && !eq(p->name, "toString") && !eq(p->name, "valueOf")))) {
        continue;
      } else {
        all_opt = false;
      }
    }
    if (all_opt && relate(g, from, b->base, &current, depth + 1, unknown) == REL_TRUE)
      return REL_TRUE;
  }
  /* A conditional infer alias over T extends Wrapper<any> has upper bound any.
     Only widen on the covariant source side, never when writing to it. */
  if (a->kind == TYPE_DEFERRED && a->parameter && a->aliasCount == 1 && to != TYPE_NEVER &&
      g->types[a->parameter].kind == TYPE_ALIAS &&
      g->types[a->aliasTypeArguments[0]].kind == TYPE_PARAMETER) {
    V2Type alias = g->types[a->parameter];
    V2Type body = g->types[alias.base];
    TypeId tp = a->aliasTypeArguments[0];
    TypeId tb = g->types[tp].base;
    if (alias.parameter && body.conditional && body.aliasCount == 4 &&
        body.aliasTypeArguments[0] == alias.parameter && body.aliasTypeArguments[3] == TYPE_NEVER &&
        g->types[body.aliasTypeArguments[2]].inferred && tb && tb != tp) {
      V2Type pattern = g->types[body.aliasTypeArguments[1]];
      V2Type bin = g->types[tb];
      if (pattern.kind == TYPE_DEFERRED && pattern.parameter && pattern.aliasCount == 1 &&
          pattern.aliasTypeArguments[0] == body.aliasTypeArguments[2] &&
          bin.kind == TYPE_DEFERRED && bin.parameter == pattern.parameter && bin.aliasCount == 1 &&
          bin.aliasTypeArguments[0] == TYPE_ANY)
        return REL_TRUE;
    }
  }
  /* A parameter satisfies its whole constraint even when it satisfies
     no individual arm of that constraint for all substitutions. */
  if (a->kind == TYPE_PARAMETER && a->parameter && b->kind == TYPE_DEFERRED && b->literal &&
      eq(b->literal, "keyof") && b->aliasCount == 1 && b->aliasTypeArguments[0] == a->parameter &&
      g->types[a->base].kind == TYPE_UNION)
    return REL_TRUE;
  if (a->kind == TYPE_PARAMETER && a->base == to)
    return REL_TRUE;
  if (a->kind == TYPE_ARRAY && a->base == TYPE_NEVER && b->kind == TYPE_INDEXED && !b->excluded &&
      g->types[b->base].kind == TYPE_RECORD && !g->types[b->base].incomplete &&
      !g->types[b->base].base && g->types[b->base].properties) {
    bool all_arr = true;
    for (Property *p = g->types[b->base].properties; all_arr && p; p = p->next)
      all_arr = !p->owner && g->types[p->type].kind == TYPE_ARRAY;
    if (all_arr)
      return REL_TRUE;
  }
  if (a->kind == TYPE_INDEXED && b->kind == TYPE_INDEXED && a->base == b->base && !b->excluded &&
      !a->literal && !b->literal && g->types[a->parameter].kind == TYPE_PARAMETER &&
      g->types[a->parameter].base == b->parameter && g->types[b->parameter].kind == TYPE_UNION)
    return REL_TRUE;
  if (a->kind == TYPE_INDEXED && b->kind == TYPE_INDEXED && a->base == b->base && !b->excluded &&
      !a->literal && !b->literal &&
      ((g->types[a->parameter].kind == TYPE_PARAMETER && g->types[a->parameter].parameter == a->base) ||
       (g->types[a->base].kind == TYPE_PARAMETER && g->types[g->types[a->base].base].kind == TYPE_RECORD &&
        g->types[g->types[a->base].base].all_keys &&
        (g->types[a->parameter].kind == TYPE_PARAMETER || g->types[a->parameter].kind == TYPE_UNION))) &&
      g->types[b->parameter].literal && eq(g->types[b->parameter].literal, "keyof") &&
      g->types[b->parameter].aliasCount == 1 && g->types[b->parameter].aliasTypeArguments[0] == b->base)
    return REL_TRUE;
  if (a->kind == TYPE_INDEXED && b->kind == TYPE_INDEXED && a->base == b->base && !b->excluded &&
      !a->literal && !b->literal &&
      g->types[a->base].kind == TYPE_PARAMETER && g->types[g->types[a->base].base].kind == TYPE_RECORD &&
      g->types[g->types[a->base].base].all_keys &&
      ((g->types[a->parameter].literal && eq(g->types[a->parameter].literal, "keyof") &&
        g->types[a->parameter].aliasCount == 1 && g->types[a->parameter].aliasTypeArguments[0] == a->base) ||
       (g->types[a->parameter].kind == TYPE_PARAMETER && g->types[a->parameter].parameter == a->base)) &&
      g->types[b->parameter].kind == TYPE_UNION && g->types[b->parameter].count >= 3) {
    bool has_s = false, has_n = false, has_sym = false;
    for (uint32_t k = 0; k < g->types[b->parameter].count; k++) {
      has_s |= g->types[b->parameter].members[k] == TYPE_STRING;
      has_n |= g->types[b->parameter].members[k] == TYPE_NUMBER;
      has_sym |= g->types[b->parameter].members[k] == TYPE_SYMBOL;
    }
    if (has_s && has_n && has_sym)
      return REL_TRUE;
  }
  if (a->kind == TYPE_INDEXED && same_projection(a, b))
    return REL_TRUE;
  /* Preserve the exact projection before falling back to its constraint. */
  if (a->kind == TYPE_INDEXED && a->default_type && b->kind == TYPE_UNION) {
    for (uint32_t k = 0; k < b->count; k++) {
      const V2Type *arm = &g->types[b->members[k]];
      if (same_projection(a, arm))
        return REL_TRUE;
    }
  }
  if (a->kind == TYPE_INDEXED && a->default_type)
    return relate(g, a->default_type, to, &current, depth + 1, unknown);
  /* Each constituent of the constraint can match a different target arm. */
  if (a->kind == TYPE_PARAMETER && b->kind == TYPE_UNION && g->types[a->base].kind == TYPE_UNION &&
      relate(g, a->base, to, &current, depth + 1, unknown) == REL_TRUE)
    return REL_TRUE;
  /* Optional callback fields are unions with undefined. A function
     cannot match that arm, and a closed non-callable object cannot
     match the callable alternative of an overload parameter. */
  if ((a->kind == TYPE_FUNCTION && (to == TYPE_UNDEFINED || to == TYPE_NULL)) ||
      (b->kind == TYPE_FUNCTION && (from == TYPE_UNDEFINED || from == TYPE_NULL)))
    return REL_FALSE;
  if (a->kind == TYPE_RECORD && b->kind == TYPE_FUNCTION && !a->incomplete &&
      !a->signature && !a->construct && !a->heritage && !a->other_bases &&
      !a->base && !a->intersection && !a->projected_keys && a->properties)
    return REL_FALSE;
  if (a->kind == TYPE_UNION || b->kind == TYPE_UNION) {
    bool all = a->kind == TYPE_UNION;
    const V2Type *u = all ? a : b;
    /* Nested instantiation may start another root comparison. Only idle
       storage lives on the graph, and each borrower has its own used bits. */
    if (!proof->scratch) {
      proof->scratch = g->union_scratch;
      if (proof->scratch)
        g->union_scratch = proof->scratch->next;
      else
        proof->scratch = alloc_zero(g->arena, sizeof(UnionScratch));
    }
    unsigned index = v2_relate_union_slot(from, to);
    UnionEntry *entry = &proof->scratch->slots[index];
    /* A different path may have entered this subtree through a record
       instead of a union. A record back-edge yields MAYBE. A collision in
       the visited set only forces recomputation. */
    /* 祖先に依存しない結果だけを同じ型グラフの世代内で共有する。 */
    bool local = (proof->used[index / 64] & bit) != 0;
    uint64_t maybe_epoch = g->maybe_epoch ? *g->maybe_epoch : 0;
    bool replay = (local || (entry->epoch && entry->epoch == *g->relations_epoch && !entry->anchor)) &&
        (entry->result != REL_MAYBE || (maybe_epoch && entry->maybe_epoch == maybe_epoch)) &&
        (entry->depth == depth || (entry->depth + entry->height < 16 && depth + entry->height < 16) ||
         (entry->depth >= 16 && depth >= 16)) && entry->from == from && entry->to == to &&
        entry->from_uid == g->types[from].uid && entry->to_uid == g->types[to].uid &&
        v2_relate_can_replay(depth, entry->height, entry->anchor, entry->ticket,
                             entry->anchor <= depth ? proof->active[entry->anchor] : 0, proof->serial);
    for (const Pair *q = stack; replay && q->previous && q->depth >= entry->anchor; q = q->previous) {
      uint32_t prior = v2_relate_union_slot(q->from, q->to);
      if (entry->visited[prior / 64] & v2_relate_assumption_bit(prior % 64))
        replay = false;
    }
    if (replay) {
      for (unsigned j = 0; j < 8; j++)
        proof->visited[j] |= entry->visited[j];
      proof->assumptions[0] |= entry->assumptions[0];
      proof->assumptions[1] |= entry->assumptions[1];
      if (proof->peak < depth + entry->height)
        proof->peak = depth + entry->height;
      if (!entry->epoch && proof->cycles != UINT32_MAX)
        proof->cycles++;
      *unknown |= entry->unknown;
      return entry->result;
    }

    uint64_t outer[8];
    memcpy(outer, proof->visited, sizeof outer);
    memset(proof->visited, 0, sizeof proof->visited);
    uint64_t low = proof->assumptions[0], high = proof->assumptions[1];
    unsigned peak = proof->peak, cycles = proof->cycles;
    proof->assumptions[0] = proof->assumptions[1] = 0;
    proof->peak = depth;
    bool unresolved = false;
    Relation result = all ? REL_TRUE : REL_FALSE;
    for (uint32_t i = 0; i < u->count; i++) {
      bool arm_unknown = false;
      Relation r = relate(g, all ? u->members[i] : from, all ? to : u->members[i], &current, depth + 1, &arm_unknown);
      if (r == (all ? REL_FALSE : REL_TRUE)) {
        result = r;
        unresolved = arm_unknown;
        break;
      }
      unresolved |= arm_unknown;
      if (r == REL_MAYBE)
        result = r;
    }

    /* Discharge internal cycles. Preserve external assumptions, including
       those from a replay, when unwinding into an enclosing union. */
    proof->assumptions[depth / 64] &= v2_relate_assumption_bit(depth) - 1;
    if (depth < 64)
      proof->assumptions[1] = 0;
    if ((result == REL_TRUE || (cycles == proof->cycles && cycles != UINT32_MAX)) && proof->peak < 100 && proof->serial != UINT32_MAX) {
      unsigned anchor = depth;
      while (anchor && !(proof->assumptions[(anchor - 1) / 64] & v2_relate_assumption_bit(anchor - 1)))
        anchor--;
      *entry = (UnionEntry){from, to, {proof->assumptions[0], proof->assumptions[1]}, {0},
                            proof->active[anchor], (unsigned char)anchor, (unsigned char)(proof->peak - depth), unresolved, result, depth,
                            cycles == proof->cycles && cycles != UINT32_MAX ? *g->relations_epoch : 0,
                            g->types[from].uid, g->types[to].uid, maybe_epoch};
      memcpy(entry->visited, proof->visited, sizeof entry->visited);
      proof->used[index / 64] |= bit;
    }
    for (unsigned j = 0; j < 8; j++)
      proof->visited[j] |= outer[j];
    proof->assumptions[0] |= low;
    proof->assumptions[1] |= high;
    if (proof->peak < peak)
      proof->peak = peak;
    *unknown |= unresolved;
    return result;
  }
  if (to == TYPE_OBJECT && a->kind == TYPE_LIB && (eq(a->literal, "CryptoKey") || eq(a->literal, "Response") || eq(a->literal, "ReadableStream")))
    return REL_TRUE;
  if (to == TYPE_OBJECT && ((a->kind == TYPE_APPLICATION && (g->types[a->base].kind == TYPE_RECORD || g->types[a->base].kind == TYPE_CLASS)) || a->kind == TYPE_ARRAY || a->kind == TYPE_TUPLE || a->kind == TYPE_RECORD ||
      a->kind == TYPE_PROMISE || a->kind == TYPE_COLLECTION || a->kind == TYPE_FUNCTION || a->kind == TYPE_CLASS || a->kind == TYPE_EXCEPTION))
    return REL_TRUE;
  if (a->kind == TYPE_RECORD && b->kind == TYPE_RECORD && a->parameter && b->parameter &&
      a->literal && b->literal && eq(a->literal, "ProxyHandler") && eq(b->literal, "ProxyHandler")) {
    if (relate(g, a->parameter, b->parameter, &current, depth + 1, unknown) == REL_TRUE ||
        relate(g, b->parameter, a->parameter, &current, depth + 1, unknown) == REL_TRUE)
      return REL_TRUE;
    return incomplete(unknown);
  }
  if (a->kind == TYPE_DEFERRED && b->kind == TYPE_DEFERRED && a->literal && b->literal &&
      eq(a->literal, "Awaited") && eq(b->literal, "Awaited") && a->aliasCount == 1 && b->aliasCount == 1)
    return relate(g, a->aliasTypeArguments[0], b->aliasTypeArguments[0], &current, depth + 1, unknown);
  if (a->kind == TYPE_TEMPLATE && b->kind == TYPE_TEMPLATE)
    return eq(a->literal, b->literal) ? REL_TRUE : REL_FALSE;
  if (a->kind == TYPE_TEMPLATE)
    return to == TYPE_STRING ? REL_TRUE : REL_FALSE;
  if (a->kind == TYPE_ARRAY && b->kind == TYPE_ARRAY && a->readonly && !b->readonly)
    return REL_FALSE;
  if (a->kind == TYPE_DEFERRED && b->kind == TYPE_DEFERRED && a->aliasCount == 1 && b->aliasCount == 1 &&
      a->aliasTypeArguments[0] == b->aliasTypeArguments[0]) {
    if (a->literal && b->literal && eq(a->literal, "variadic tuple") && eq(b->literal, "variadic tuple") &&
        (!a->readonly || b->readonly))
      return REL_TRUE;
    V2Type left = g->types[g->types[a->parameter].base], right = g->types[g->types[b->parameter].base];
    if (left.literal && right.literal && eq(left.literal, "mapped array") && eq(right.literal, "mapped array"))
      return REL_TRUE;
  }
  if (a->kind == TYPE_DEFERRED && b->kind == TYPE_DEFERRED && a->conditional && b->conditional &&
      a->aliasCount == 4 && b->aliasCount == 4 && v2_same_application(g, from, to, 0))
    return REL_TRUE;
  if (a->kind == TYPE_DEFERRED && b->kind == TYPE_DEFERRED && a->parameter &&
      a->parameter == b->parameter && a->aliasCount == b->aliasCount &&
      a->aliasCount) {
    if (!memcmp(a->aliasTypeArguments, b->aliasTypeArguments, a->aliasCount * sizeof(TypeId)))
      return REL_TRUE;
    for (uint32_t k = 0; k < a->aliasCount; k++) {
      TypeId x = a->aliasTypeArguments[k], y = b->aliasTypeArguments[k];
      if (relate(g, x, y, &current, depth + 1, unknown) != REL_TRUE ||
          relate(g, y, x, &current, depth + 1, unknown) != REL_TRUE)
        return incomplete(unknown);
    }
    return REL_TRUE;
  }
  if (a->kind == TYPE_PARAMETER && b->kind == TYPE_APPLICATION)
    return relate(g, a->base, to, &current, depth + 1, unknown);
  if (a->kind == TYPE_DEFERRED && a->base == TYPE_BOOLEAN && to == TYPE_BOOLEAN)
    return REL_TRUE;
  if (a->kind == TYPE_DEFERRED && b->kind == TYPE_ARRAY && g->types[a->base].kind == TYPE_ARRAY)
    return relate(g, a->base, to, &current, depth + 1, unknown);
  if (a->kind == TYPE_TUPLE && b->kind == TYPE_TUPLE) {
    if (a->count != b->count || (a->readonly && !b->readonly))
      return REL_FALSE;
    for (uint32_t k = 0; k < a->count; k++) {
      Relation r = relate(g, a->members[k], b->members[k], &current, depth + 1, unknown);
      if (r != REL_TRUE)
        return r;
    }
    return REL_TRUE;
  }
  if (a->kind == TYPE_TUPLE && b->kind == TYPE_ARRAY) {
    if (a->readonly && !b->readonly)
      return REL_FALSE;
    for (uint32_t i = 0; i < a->count; i++) {
      Relation r = relate(g, a->members[i], b->base, &current, depth + 1, unknown);
      if (r != REL_TRUE)
        return r;
    }
    return REL_TRUE;
  }
  if (a->kind == TYPE_RECORD && b->kind == TYPE_RECORD && a->application && b->application &&
      !a->incomplete && !b->incomplete && !a->fresh && !b->fresh && v2_same_application(g, from, to, 0))
    return REL_TRUE;
  if (a->kind == TYPE_APPLICATION && b->kind == TYPE_APPLICATION && a->base == b->base && a->count == b->count) {
    V2Type owner = g->types[a->base];
    for (uint32_t i = 0; i < a->count; i++) {
      unsigned variance = i < owner.parameter_count ? g->types[owner.parameters[i]].variance : VAR_DEFAULT;
      if ((variance != VAR_IN && relate(g, a->members[i], b->members[i], &current, depth + 1, unknown) != REL_TRUE) ||
          ((variance & VAR_IN) && relate(g, b->members[i], a->members[i], &current, depth + 1, unknown) != REL_TRUE))
        return incomplete(unknown);
      /* 注釈のない型引数は共変とみなすが、関数の引数の位置にも現れるなら、逆向きが成り立たない組を受理しない。 */
      bool ignored = false;
      if (variance == VAR_DEFAULT && i < owner.parameter_count && g->types[owner.parameters[i]].input_use &&
          relate(g, b->members[i], a->members[i], &current, depth + 1, &ignored) == REL_FALSE)
        return incomplete(unknown);
    }
    return REL_TRUE;
  }
  if (a->kind == TYPE_RECORD && a->heritage) {
    if (a->heritage == to)
      return REL_TRUE;
    TypeId super_id = g->types[a->heritage].application ? g->types[a->heritage].application : a->heritage;
    if (depth < 16 && !a->application && g->types[super_id].kind == TYPE_RECORD &&
        !g->types[super_id].application && g->types[super_id].instance &&
        g->types[g->types[super_id].instance->source].parameter_count > 0 &&
        !(b->kind == TYPE_APPLICATION && g->types[super_id].instance->source == b->base &&
          !(b->count == 1 && b->members[0] == TYPE_ANY))) {
      const Instantiated *hi = g->types[super_id].instance;
      V2Type base_cls = g->types[hi->source];
      TypeId *sm = alloc_zero(g->arena, base_cls.parameter_count * sizeof *sm);
      bool ok = true;
      for (uint32_t j = 0; ok && j < base_cls.parameter_count; j++) {
        TypeId mapped = base_cls.parameters[j];
        for (const TypeMapper *m = &hi->mapper; m; m = m->next)
          if (m->parameter == mapped) { mapped = m->argument; break; }
        sm[j] = mapped;
        if (sm[j] == TYPE_POISON)
          ok = false;
      }
      if (ok) {
        uint32_t ah = v2_relate_app_hash_seed(hi->source, base_cls.parameter_count);
        for (uint32_t j = 0; j < base_cls.parameter_count; j++)
          ah = v2_relate_app_hash_step(ah, sm[j]);
        TypeId cached = 0;
        if (g->applications) {
          for (ApplicationEntry *e = g->applications->buckets[v2_relate_app_bucket(ah)]; e; e = e->next) {
            if (e->hash == ah && e->id < g->count && g->types[e->id].uid == e->uid) {
              const V2Type *ex = &g->types[e->id];
              if (ex->kind == TYPE_APPLICATION && ex->base == hi->source && ex->count == base_cls.parameter_count &&
                  ex->members && !memcmp(ex->members, sm, base_cls.parameter_count * sizeof(TypeId))) {
                cached = e->id;
                break;
              }
            }
          }
        }
        if (cached)
          super_id = cached;
        else {
          super_id = v2_type(g, (V2Type){.kind = TYPE_APPLICATION, .base = hi->source, .members = sm, .count = base_cls.parameter_count});
          if (super_id > TYPE_POISON) {
            if (!g->applications)
              g->applications = alloc_zero(g->arena, sizeof *g->applications);
            ApplicationEntry *e = NEW(g->arena, ApplicationEntry);
            *e = (ApplicationEntry){super_id, g->types[super_id].uid, ah,
                                    g->applications->buckets[v2_relate_app_bucket(ah)]};
            g->applications->buckets[v2_relate_app_bucket(ah)] = e;
          }
        }
        a = &g->types[from];
        b = &g->types[to];
      }
    }
    const V2Type *st = &g->types[super_id];
    bool app_her_matches = false;
    if (depth < 16 && a->application && b->kind == TYPE_APPLICATION) {
      TypeId cur = a->heritage;
      for (unsigned h = 0; h < 8 && cur > TYPE_POISON; h++) {
        V2Type ct = g->types[cur];
        TypeId cb = ct.kind == TYPE_APPLICATION ? ct.base :
            (ct.application && g->types[ct.application].kind == TYPE_APPLICATION ? g->types[ct.application].base :
            (ct.instance ? ct.instance->source : cur));
        if (cb == b->base) {
          bool safe_var = false;
          V2Type bt = g->types[cb];
          if (bt.parameter_count == b->count && bt.parameters) {
            safe_var = true;
            for (uint32_t j = 0; safe_var && j < b->count; j++) {
              unsigned v = g->types[bt.parameters[j]].variance;
              if (v == VAR_DEFAULT && b->members[j] != TYPE_ANY)
                safe_var = false;
            }
          }
          app_her_matches = safe_var;
          break;
        }
        if (ct.kind == TYPE_RECORD && ct.heritage && ct.heritage != cur)
          cur = ct.heritage;
        else if (cb > TYPE_POISON && cb != cur && g->types[cb].kind == TYPE_RECORD && g->types[cb].heritage)
          cur = g->types[cb].heritage;
        else
          break;
      }
    }
    if (depth < 16 &&
        ((!a->application &&
          (st->kind == TYPE_APPLICATION ||
           (st->kind == TYPE_RECORD && !st->parameter_count && !st->application)) &&
          !(b->kind == TYPE_APPLICATION && st->kind == TYPE_APPLICATION &&
            st->base == b->base && !(b->count == 1 && b->members[0] == TYPE_ANY))) ||
         app_her_matches) &&
        relate(g, a->application ? a->heritage : super_id, to, &current, depth + 1, unknown) == REL_TRUE)
      return REL_TRUE;
  }
  if (depth < 16 && a->kind == TYPE_RECORD && b->kind == TYPE_RECORD &&
      !a->incomplete && !b->incomplete && !a->fresh && !b->fresh &&
      (a->application || a->instance) && (b->application || b->instance)) {
    TypeId a_base = a->application && g->types[a->application].kind == TYPE_APPLICATION
        ? g->types[a->application].base
        : (a->instance && g->types[a->instance->source].parameter_count > 0 ? a->instance->source : 0);
    TypeId b_base = b->application && g->types[b->application].kind == TYPE_APPLICATION
        ? g->types[b->application].base
        : (b->instance && g->types[b->instance->source].parameter_count > 0 ? b->instance->source : 0);
    bool inherits = false;
    if (a_base && b_base && a_base != b_base) {
      TypeId cur_base = a_base;
      for (unsigned h = 0; h < 8 && cur_base > TYPE_POISON && g->types[cur_base].kind == TYPE_RECORD; h++) {
        TypeId sup = g->types[cur_base].heritage;
        if (!sup)
          break;
        TypeId sup_app = g->types[sup].application ? g->types[sup].application : sup;
        TypeId next_base = g->types[sup_app].kind == TYPE_APPLICATION ? g->types[sup_app].base :
            (g->types[sup].instance ? g->types[sup].instance->source : sup);
        if (next_base == b_base) {
          inherits = true;
          break;
        }
        if (next_base == cur_base)
          break;
        cur_base = next_base;
      }
    }
    if (inherits) {
      TypeId a_app = a->application;
      TypeId b_app = b->application;
      if (!a_app && a->instance && g->types[a->instance->source].parameter_count > 0) {
        const Instantiated *ai = a->instance;
        V2Type base_cls = g->types[ai->source];
        TypeId *sm = alloc_zero(g->arena, base_cls.parameter_count * sizeof *sm);
        bool ok = true;
        for (uint32_t j = 0; ok && j < base_cls.parameter_count; j++) {
          TypeId mapped = base_cls.parameters[j];
          for (const TypeMapper *m = &ai->mapper; m; m = m->next)
            if (m->parameter == mapped) { mapped = m->argument; break; }
          sm[j] = mapped;
          if (sm[j] == TYPE_POISON)
            ok = false;
        }
        if (ok) {
          uint32_t ah = v2_relate_app_hash_seed(ai->source, base_cls.parameter_count);
          for (uint32_t j = 0; j < base_cls.parameter_count; j++)
            ah = v2_relate_app_hash_step(ah, sm[j]);
          TypeId cached = 0;
          if (g->applications) {
            for (ApplicationEntry *e = g->applications->buckets[v2_relate_app_bucket(ah)]; e; e = e->next) {
              if (e->hash == ah && e->id < g->count && g->types[e->id].uid == e->uid) {
                const V2Type *ex = &g->types[e->id];
                if (ex->kind == TYPE_APPLICATION && ex->base == ai->source && ex->count == base_cls.parameter_count &&
                    ex->members && !memcmp(ex->members, sm, base_cls.parameter_count * sizeof(TypeId))) {
                  cached = e->id;
                  break;
                }
              }
            }
          }
          if (cached)
            a_app = cached;
          else {
            a_app = v2_type(g, (V2Type){.kind = TYPE_APPLICATION, .base = ai->source, .members = sm, .count = base_cls.parameter_count});
            if (a_app > TYPE_POISON) {
              if (!g->applications)
                g->applications = alloc_zero(g->arena, sizeof *g->applications);
              ApplicationEntry *e = NEW(g->arena, ApplicationEntry);
              *e = (ApplicationEntry){a_app, g->types[a_app].uid, ah,
                                      g->applications->buckets[v2_relate_app_bucket(ah)]};
              g->applications->buckets[v2_relate_app_bucket(ah)] = e;
            }
          }
        }
        a = &g->types[from];
        b = &g->types[to];
      }
      if (!b_app && b->instance && g->types[b->instance->source].parameter_count > 0) {
        const Instantiated *bi = b->instance;
        V2Type base_cls = g->types[bi->source];
        TypeId *sm = alloc_zero(g->arena, base_cls.parameter_count * sizeof *sm);
        bool ok = true;
        for (uint32_t j = 0; ok && j < base_cls.parameter_count; j++) {
          TypeId mapped = base_cls.parameters[j];
          for (const TypeMapper *m = &bi->mapper; m; m = m->next)
            if (m->parameter == mapped) { mapped = m->argument; break; }
          sm[j] = mapped;
          if (sm[j] == TYPE_POISON)
            ok = false;
        }
        if (ok) {
          uint32_t ah = v2_relate_app_hash_seed(bi->source, base_cls.parameter_count);
          for (uint32_t j = 0; j < base_cls.parameter_count; j++)
            ah = v2_relate_app_hash_step(ah, sm[j]);
          TypeId cached = 0;
          if (g->applications) {
            for (ApplicationEntry *e = g->applications->buckets[v2_relate_app_bucket(ah)]; e; e = e->next) {
              if (e->hash == ah && e->id < g->count && g->types[e->id].uid == e->uid) {
                const V2Type *ex = &g->types[e->id];
                if (ex->kind == TYPE_APPLICATION && ex->base == bi->source && ex->count == base_cls.parameter_count &&
                    ex->members && !memcmp(ex->members, sm, base_cls.parameter_count * sizeof(TypeId))) {
                  cached = e->id;
                  break;
                }
              }
            }
          }
          if (cached)
            b_app = cached;
          else {
            b_app = v2_type(g, (V2Type){.kind = TYPE_APPLICATION, .base = bi->source, .members = sm, .count = base_cls.parameter_count});
            if (b_app > TYPE_POISON) {
              if (!g->applications)
                g->applications = alloc_zero(g->arena, sizeof *g->applications);
              ApplicationEntry *e = NEW(g->arena, ApplicationEntry);
              *e = (ApplicationEntry){b_app, g->types[b_app].uid, ah,
                                      g->applications->buckets[v2_relate_app_bucket(ah)]};
              g->applications->buckets[v2_relate_app_bucket(ah)] = e;
            }
          }
        }
      }
      if (a_app > TYPE_POISON && b_app > TYPE_POISON &&
          g->types[a_app].kind == TYPE_APPLICATION && g->types[b_app].kind == TYPE_APPLICATION &&
          g->types[a_app].base != g->types[b_app].base &&
          relate(g, a_app, b_app, &current, depth + 1, unknown) == REL_TRUE)
        return REL_TRUE;
    }
    a = &g->types[from];
    b = &g->types[to];
  }
  if (a->kind == TYPE_APPLICATION && g->types[a->base].kind == TYPE_RECORD && g->types[a->base].heritage &&
      a->count == g->types[a->base].parameter_count &&
      (b->kind == TYPE_APPLICATION || b->kind == TYPE_RECORD)) {
    V2Type owner = g->types[a->base];
    TypeId super_t = g->types[owner.heritage].application ? g->types[owner.heritage].application : owner.heritage;
    TypeId super_base = super_t > TYPE_POISON && g->types[super_t].kind == TYPE_APPLICATION ? g->types[super_t].base :
        (super_t > TYPE_POISON && g->types[super_t].instance ? g->types[super_t].instance->source : super_t);
    TypeId target_base = b->kind == TYPE_APPLICATION ? b->base :
        (b->application && g->types[b->application].kind == TYPE_APPLICATION ? g->types[b->application].base :
         (b->instance && g->types[b->instance->source].parameter_count > 0 ? b->instance->source : 0));
    bool reachable = !target_base;
    if (target_base) {
      TypeId cur_base = super_base;
      for (unsigned h = 0; h < 8 && cur_base > TYPE_POISON && g->types[cur_base].kind == TYPE_RECORD; h++) {
        if (cur_base == target_base) {
          reachable = true;
          break;
        }
        TypeId sup = g->types[cur_base].heritage;
        if (!sup)
          break;
        TypeId sup_app = g->types[sup].application ? g->types[sup].application : sup;
        TypeId next_base = g->types[sup_app].kind == TYPE_APPLICATION ? g->types[sup_app].base :
            (g->types[sup].instance ? g->types[sup].instance->source : sup);
        if (next_base == cur_base)
          break;
        cur_base = next_base;
      }
    }
    if (reachable && super_t > TYPE_POISON && a->count > 0) {
      TypeMapper *map = alloc_zero(g->arena, a->count * sizeof *map);
      for (uint32_t j = 0; j < a->count; j++)
        map[j] = (TypeMapper){owner.parameters[j], a->members[j], j ? map + j - 1 : NULL};
      TypeId inst_super = TYPE_POISON;
      if (g->types[super_t].kind == TYPE_APPLICATION && g->types[super_t].count > 0) {
        V2Type sa = g->types[super_t];
        TypeId *sm = alloc_zero(g->arena, sa.count * sizeof *sm);
        bool ok = true;
        for (uint32_t j = 0; ok && j < sa.count; j++) {
          sm[j] = v2_instantiate(g, sa.members[j], map[a->count - 1]);
          if (sm[j] == TYPE_POISON)
            ok = false;
        }
        if (ok) {
          uint32_t ah = v2_relate_app_hash_seed(sa.base, sa.count);
          for (uint32_t j = 0; j < sa.count; j++)
            ah = v2_relate_app_hash_step(ah, sm[j]);
          TypeId cached = 0;
          if (g->applications) {
            for (ApplicationEntry *e = g->applications->buckets[v2_relate_app_bucket(ah)]; e; e = e->next) {
              if (e->hash == ah && e->id < g->count && g->types[e->id].uid == e->uid) {
                const V2Type *ex = &g->types[e->id];
                if (ex->kind == TYPE_APPLICATION && ex->base == sa.base && ex->count == sa.count &&
                    ex->members && !memcmp(ex->members, sm, sa.count * sizeof(TypeId))) {
                  cached = e->id;
                  break;
                }
              }
            }
          }
          if (cached)
            inst_super = cached;
          else {
            inst_super = v2_type(g, (V2Type){.kind = TYPE_APPLICATION, .base = sa.base, .members = sm, .count = sa.count});
            if (inst_super > TYPE_POISON) {
              if (!g->applications)
                g->applications = alloc_zero(g->arena, sizeof *g->applications);
              ApplicationEntry *e = NEW(g->arena, ApplicationEntry);
              *e = (ApplicationEntry){inst_super, g->types[inst_super].uid, ah,
                                      g->applications->buckets[v2_relate_app_bucket(ah)]};
              g->applications->buckets[v2_relate_app_bucket(ah)] = e;
            }
          }
        }
      } else if (g->types[super_t].kind == TYPE_RECORD && g->types[super_t].instance &&
                 g->types[g->types[super_t].instance->source].parameter_count > 0) {
        const Instantiated *hi = g->types[super_t].instance;
        V2Type base_cls = g->types[hi->source];
        TypeId *sm = alloc_zero(g->arena, base_cls.parameter_count * sizeof *sm);
        bool ok = true;
        for (uint32_t j = 0; ok && j < base_cls.parameter_count; j++) {
          TypeId mapped = base_cls.parameters[j];
          for (const TypeMapper *m = &hi->mapper; m; m = m->next)
            if (m->parameter == mapped) { mapped = m->argument; break; }
          sm[j] = v2_instantiate(g, mapped, map[a->count - 1]);
          if (sm[j] == TYPE_POISON)
            ok = false;
        }
        if (ok) {
          uint32_t ah = v2_relate_app_hash_seed(hi->source, base_cls.parameter_count);
          for (uint32_t j = 0; j < base_cls.parameter_count; j++)
            ah = v2_relate_app_hash_step(ah, sm[j]);
          TypeId cached = 0;
          if (g->applications) {
            for (ApplicationEntry *e = g->applications->buckets[v2_relate_app_bucket(ah)]; e; e = e->next) {
              if (e->hash == ah && e->id < g->count && g->types[e->id].uid == e->uid) {
                const V2Type *ex = &g->types[e->id];
                if (ex->kind == TYPE_APPLICATION && ex->base == hi->source && ex->count == base_cls.parameter_count &&
                    ex->members && !memcmp(ex->members, sm, base_cls.parameter_count * sizeof(TypeId))) {
                  cached = e->id;
                  break;
                }
              }
            }
          }
          if (cached)
            inst_super = cached;
          else {
            inst_super = v2_type(g, (V2Type){.kind = TYPE_APPLICATION, .base = hi->source, .members = sm, .count = base_cls.parameter_count});
            if (inst_super > TYPE_POISON) {
              if (!g->applications)
                g->applications = alloc_zero(g->arena, sizeof *g->applications);
              ApplicationEntry *e = NEW(g->arena, ApplicationEntry);
              *e = (ApplicationEntry){inst_super, g->types[inst_super].uid, ah,
                                      g->applications->buckets[v2_relate_app_bucket(ah)]};
              g->applications->buckets[v2_relate_app_bucket(ah)] = e;
            }
          }
        }
      } else
        inst_super = v2_instantiate(g, super_t, map[a->count - 1]);
      if (inst_super > TYPE_POISON && relate(g, inst_super, to, &current, depth + 1, unknown) == REL_TRUE)
        return REL_TRUE;
    }
  }
  if (depth < 16 && a->kind == TYPE_APPLICATION && b->kind == TYPE_APPLICATION && a->base != b->base &&
      g->types[a->base].kind == TYPE_RECORD && !g->types[a->base].incomplete && a->count > 0 &&
      a->count == g->types[a->base].parameter_count &&
      g->types[b->base].kind == TYPE_RECORD && !g->types[b->base].incomplete && b->count > 0 &&
      b->count == g->types[b->base].parameter_count) {
    V2Type oa = g->types[a->base], ob = g->types[b->base];
    TypeMapper *ma = alloc_zero(g->arena, a->count * sizeof *ma);
    TypeMapper *mb = alloc_zero(g->arena, b->count * sizeof *mb);
    for (uint32_t j = 0; j < a->count; j++)
      ma[j] = (TypeMapper){oa.parameters[j], a->members[j], j ? ma + j - 1 : NULL};
    for (uint32_t j = 0; j < b->count; j++)
      mb[j] = (TypeMapper){ob.parameters[j], b->members[j], j ? mb + j - 1 : NULL};
    TypeId ia = v2_instantiate(g, a->base, ma[a->count - 1]);
    a = &g->types[from];
    b = &g->types[to];
    TypeId ib = v2_instantiate(g, b->base, mb[b->count - 1]);
    a = &g->types[from];
    b = &g->types[to];
    if (ia > TYPE_POISON && ib > TYPE_POISON && (ia != from || ib != to) &&
        g->types[ia].kind == TYPE_RECORD && g->types[ib].kind == TYPE_RECORD &&
        relate(g, ia, ib, &current, depth + 1, unknown) == REL_TRUE)
      return REL_TRUE;
    a = &g->types[from];
    b = &g->types[to];
  }
  if (a->kind == TYPE_APPLICATION && g->types[a->base].array_interface && g->types[a->base].number_index &&
      a->count == g->types[a->base].parameter_count && a->count > 0 && b->kind == TYPE_ARRAY) {
    V2Type owner = g->types[a->base];
    TypeMapper *map = alloc_zero(g->arena, a->count * sizeof *map);
    for (uint32_t j = 0; j < a->count; j++)
      map[j] = (TypeMapper){owner.parameters[j], a->members[j], j ? map + j - 1 : NULL};
    TypeId elem = v2_instantiate(g, owner.number_index, map[a->count - 1]);
    a = &g->types[from];
    b = &g->types[to];
    if (elem > TYPE_POISON && g->types[elem].kind == TYPE_DEFERRED && g->types[elem].parameter &&
        g->types[elem].aliasCount == 1 && g->types[g->types[elem].parameter].kind == TYPE_ALIAS) {
      V2Type alias = g->types[g->types[elem].parameter];
      if (alias.parameter) {
        TypeId red = v2_instantiate(g, alias.base, (TypeMapper){alias.parameter, g->types[elem].aliasTypeArguments[0]});
        a = &g->types[from];
        b = &g->types[to];
        if (red > TYPE_POISON)
          elem = red;
      }
    }
    if (elem > TYPE_POISON)
      return relate(g, elem, b->base, &current, depth + 1, unknown);
  }
  if (a->kind == TYPE_RECORD && (a->heritage == TYPE_EXCEPTION || a->heritage == TYPE_DATE) && to == a->heritage)
    return REL_TRUE;
  if (a->kind == TYPE_RECORD && a->heritage && !a->incomplete && !a->instance && !a->parameter_count &&
      (b->kind == TYPE_RECORD || b->kind == TYPE_APPLICATION) && !b->incomplete &&
      relate(g, a->heritage, to, &current, depth + 1, unknown) == REL_TRUE)
    return REL_TRUE;
  if (a->kind == TYPE_RECORD && g->types[a->heritage].kind == TYPE_PROMISE &&
      (b->kind == TYPE_PROMISE || (b->kind == TYPE_COLLECTION && eq(b->literal, "PromiseLike"))))
    return relate(g, a->heritage, to, &current, depth + 1, unknown);
  if (a->kind == TYPE_PROMISE && b->kind == TYPE_COLLECTION && eq(b->literal, "PromiseLike"))
    return relate(g, a->base, b->members[0], &current, depth + 1, unknown);
  if (a->kind == TYPE_RECORD && g->types[a->base].kind == TYPE_COLLECTION && b->kind == TYPE_COLLECTION)
    return relate(g, a->base, to, &current, depth + 1, unknown);
  if (a->array_interface && b->kind == TYPE_ARRAY)
    return relate(g, a->number_index, b->base, &current, depth + 1, unknown);
  if (a->kind == TYPE_ARRAY && b->array_interface && !a->readonly) {
    for (Property *p = b->properties; p; p = p->next)
      if (!p->optional)
        return REL_FALSE;
    return relate(g, a->base, b->number_index, &current, depth + 1, unknown);
  }
  if (a->kind == TYPE_ARRAY && b->kind == TYPE_RECORD && b->number_index && !b->base &&
      !b->signature && !b->construct && b->readonly && b->properties && !b->properties->next &&
      !b->properties->owner && eq(b->properties->name, "length") && b->properties->type == TYPE_NUMBER)
    return relate(g, a->base, b->number_index, &current, depth + 1, unknown) == REL_TRUE ? REL_TRUE : incomplete(unknown);
  if (a->kind == TYPE_RECORD && b->kind == TYPE_COLLECTION && eq(b->literal, "AsyncIterable") &&
      g->types[a->heritage].kind == TYPE_COLLECTION && eq(g->types[a->heritage].literal, b->literal))
    return relate(g, a->heritage, to, &current, depth + 1, unknown);
  if (a->kind == TYPE_ARRAY && b->kind == TYPE_COLLECTION && eq(b->literal, "Iterable") && b->count >= 1)
    return relate(g, a->base, b->members[0], &current, depth + 1, unknown);
  /* 上書きしたメンバーは未検査なので、継承元で代入できるときだけ確定する。 */
  if (a->kind == TYPE_RECORD && b->kind == TYPE_COLLECTION && g->types[a->heritage].kind == TYPE_COLLECTION &&
      (eq(g->types[a->heritage].literal, "Map") || eq(g->types[a->heritage].literal, "Set")))
    return relate(g, a->heritage, to, &current, depth + 1, unknown) == REL_TRUE ? REL_TRUE : incomplete(unknown);
  if (a->kind == TYPE_COLLECTION && b->kind == TYPE_COLLECTION) {
    if (eq(a->literal, "Map") && a->count == 2 && eq(b->literal, "Iterable") && b->count >= 1) {
      V2Type elem = g->types[b->members[0]];
      if (elem.kind == TYPE_TUPLE && elem.count == 2) {
        Relation rk = relate(g, a->members[0], elem.members[0], &current, depth + 1, unknown);
        Relation rv = relate(g, a->members[1], elem.members[1], &current, depth + 1, unknown);
        if (rk == REL_TRUE && rv == REL_TRUE)
          return REL_TRUE;
        if (rk == REL_FALSE || rv == REL_FALSE)
          return REL_FALSE;
        return incomplete(unknown);
      }
    }
    if (eq(a->literal, "Set") && a->count == 1 && eq(b->literal, "Iterable") && b->count >= 1)
      return relate(g, a->members[0], b->members[0], &current, depth + 1, unknown);
    if ((eq(a->literal, "AsyncGenerator") || eq(a->literal, "AsyncIterableIterator")) && a->count >= 1 && a->count <= 3 &&
        eq(b->literal, "AsyncIterable") && b->count >= 1 && b->count <= 3 &&
        (b->count < 3 || b->members[2] == TYPE_ANY ||
         (a->count == 3 && relate(g, b->members[2], a->members[2], &current, depth + 1, unknown) == REL_TRUE)) &&
        (b->count < 2 || b->members[1] == TYPE_ANY ||
         (a->count >= 2 && relate(g, a->members[1], b->members[1], &current, depth + 1, unknown) == REL_TRUE)))
      return relate(g, a->members[0], b->members[0], &current, depth + 1, unknown);
    bool iterable = eq(b->literal, "Iterable") && (eq(a->literal, "IterableIterator") || eq(a->literal, "IteratorObject"));
    iterable |= eq(b->literal, "AsyncIterable") && eq(a->literal, "AsyncIterableIterator");
    if (a->count != b->count || (a->readonly && !b->readonly) || (!iterable && !eq(a->literal, b->literal)))
      return incomplete(unknown);
    for (uint32_t i = 0; i < a->count; i++)
      if (relate(g, a->members[i], b->members[i], &current, depth + 1, unknown) != REL_TRUE)
        return incomplete(unknown);
    return REL_TRUE;
  }
  if ((a->kind == TYPE_FUNCTION || (a->kind == TYPE_RECORD && a->signature)) && b->kind == TYPE_LIB && eq(b->literal, "Function"))
    return REL_TRUE;
  if (a->kind == TYPE_LIB && b->kind == TYPE_LIB) {
    if (eq(b->literal, "ArrayBufferLike") && (eq(a->literal, "ArrayBuffer") || eq(a->literal, "SharedArrayBuffer")))
      return REL_TRUE;
    if (eq(b->literal, "ChildNode") && (eq(a->literal, "Element") || eq(a->literal, "CharacterData") ||
        eq(a->literal, "DocumentType")))
      return REL_TRUE;
    if (eq(a->literal, "File") && eq(b->literal, "Blob"))
      return REL_TRUE;
    if (eq(a->literal, "ArrayBufferView<ArrayBuffer>") && eq(b->literal, "ArrayBufferView"))
      return REL_TRUE;
    if (eq(a->literal, "ArrayBufferView") && eq(b->literal, "ArrayBufferView<ArrayBuffer>"))
      return REL_FALSE;
    if ((eq(a->literal, "ArrayBufferView") || eq(a->literal, "ArrayBufferView<ArrayBuffer>")) &&
        (eq(b->literal, "ArrayBuffer") || eq(b->literal, "Blob")))
      return REL_FALSE;
    if ((eq(b->literal, "ArrayBufferView") || eq(b->literal, "ArrayBufferView<ArrayBuffer>")) &&
        (eq(a->literal, "DataView") || eq(a->literal, "Uint8Array") ||
        eq(a->literal, "Uint8ClampedArray") || eq(a->literal, "Uint16Array") || eq(a->literal, "Uint32Array") ||
        eq(a->literal, "Int8Array") || eq(a->literal, "Int16Array") || eq(a->literal, "Int32Array") ||
        eq(a->literal, "Float32Array") || eq(a->literal, "Float64Array") ||
        eq(a->literal, "BigInt64Array") || eq(a->literal, "BigUint64Array")))
      return REL_TRUE;
    if (eq(a->literal, b->literal))
      return REL_TRUE;
    if (a->base && g->types[a->base].kind == TYPE_LIB)
      return relate(g, a->base, to, &current, depth + 1, unknown);
    return incomplete(unknown);
  }
  if (a->kind == TYPE_UNIQUE && to == TYPE_SYMBOL)
    return REL_TRUE;
  if ((from == TYPE_SYMBOL || a->kind == TYPE_UNIQUE) && b->kind == TYPE_LIB && eq(b->literal, "Symbol"))
    return REL_TRUE;
  if (a->kind == TYPE_ENUM && a->enum_value && b->kind == TYPE_LITERAL && b->base == TYPE_STRING)
    return eq(a->enum_value, b->literal) ? REL_TRUE : REL_FALSE;
  if (a->kind == TYPE_ENUM && (to == a->base || to == a->parameter))
    return REL_TRUE;
  if ((a->kind == TYPE_PROMISE && b->kind == TYPE_PROMISE) ||
      (a->kind == TYPE_ARRAY && b->kind == TYPE_ARRAY))
    return relate(g, a->base, b->base, &current, depth + 1, unknown);
  /* Instantiate finite Pick targets even when nested inside another record. */
  V2Type projection;
  if (a->kind == TYPE_RECORD && b->kind == TYPE_DEFERRED && b->literal &&
      eq(b->literal, "Pick") && b->aliasCount == 2 && !b->incomplete) {
    V2Type owner = g->types[b->aliasTypeArguments[0]], keys = g->types[b->aliasTypeArguments[1]];
    if (owner.kind == TYPE_RECORD && !owner.incomplete && !owner.base && !owner.number_index &&
        (keys.kind == TYPE_LITERAL || keys.kind == TYPE_UNION)) {
      projection = (V2Type){.kind = TYPE_RECORD};
      for (uint32_t j = 0; j < (keys.kind == TYPE_UNION ? keys.count : 1); j++) {
        V2Type key = keys.kind == TYPE_UNION ? g->types[keys.members[j]] : keys;
        if (key.kind != TYPE_LITERAL || key.base != TYPE_STRING || !key.literal)
          return incomplete(unknown);
        Property *field = owner.properties;
        while (field && !eq(field->name, key.literal))
          field = field->next;
        if (!field || field->owner)
          return incomplete(unknown);
        Property *copy = NEW(g->arena, Property);
        *copy = *field;
        copy->next = projection.properties;
        projection.properties = copy;
      }
      b = &projection;
    }
  }
  /* Class instances also carry a back-reference to their constructor. */
  if (a->kind == TYPE_RECORD && a->construct && a->construct >= g->count)
    return incomplete(unknown);
  bool construct_signature = a->kind == TYPE_RECORD && a->construct && g->types[a->construct].kind != TYPE_CLASS;
  /* A pure call signature is checked by the function relation below. */
  if ((a->kind == TYPE_FUNCTION || (a->kind == TYPE_RECORD && (a->signature || construct_signature) && !b->signature)) &&
      b->kind == TYPE_RECORD && b->properties &&
      !b->base && !b->construct && !b->number_index) {
    bool all_optional = true;
    bool has_builtin = false;
    for (Property *p = b->properties; p; p = p->next) {
      if (!p->optional || p->owner)
        all_optional = false;
      if (eq(p->name, "length") || eq(p->name, "name") || eq(p->name, "prototype") ||
          eq(p->name, "arguments") || eq(p->name, "caller") || eq(p->name, "apply") ||
          eq(p->name, "bind") || eq(p->name, "call") || eq(p->name, "toString") ||
          eq(p->name, "valueOf") || eq(p->name, "hasOwnProperty") || eq(p->name, "isPrototypeOf") ||
          eq(p->name, "propertyIsEnumerable") || eq(p->name, "toLocaleString") ||
          eq(p->name, "constructor") || eq(p->name, "__proto__"))
        has_builtin = true;
    }
    if (has_builtin && (b->signature || all_optional))
      return incomplete(unknown);
    if (b->signature && !all_optional)
      return incomplete(unknown);
    if (!b->signature && all_optional) {
      if (a->incomplete || b->incomplete || a->base || a->heritage || a->other_bases ||
          b->heritage || b->other_bases)
        return incomplete(unknown);
      bool common = false;
      for (Property *p = b->properties; p; p = p->next) {
        Property *q = a->properties;
        while (q && !eq(q->name, p->name))
          q = q->next;
        if (!q)
          continue;
        if (q->owner || (p->forbids_undefined && q->optional && !q->forbids_undefined) ||
            relate(g, p->forbids_undefined && q->forbids_undefined ? q->exact_type : q->type,
                   p->forbids_undefined ? p->exact_type : p->type, &current, depth + 1, unknown) != REL_TRUE)
          return incomplete(unknown);
        common = true;
      }
      return common ? REL_TRUE : REL_FALSE;
    }
  }
  if (a->kind == TYPE_RECORD && b->kind == TYPE_RECORD &&
      !(a->signature && b->signature && !b->properties && !b->base && !b->construct && !b->number_index &&
        !a->signature->this_type && !b->signature->this_type && !b->signature->predicate)) {
    if (g->types[b->heritage].kind == TYPE_PROMISE &&
        relate(g, from, b->heritage, &current, depth + 1, unknown) != REL_TRUE)
      return incomplete(unknown);
    if ((!a->base || (a->fresh && a->properties && a->base == b->base)) &&
        !a->signature && !a->construct && !a->number_index && !a->literal && !a->incomplete &&
        b->base && !b->parameter && !b->signature && !b->construct && !b->properties && !b->literal && !b->number_index && !b->incomplete) {
      for (Property *p = a->properties; p; p = p->next)
        if (p->owner || relate(g, p->forbids_undefined ? p->exact_type : p->type, b->base, &current, depth + 1, unknown) != REL_TRUE)
          return incomplete(unknown);
      return REL_TRUE;
    }
    if (b->construct && a->construct != b->construct)
      return incomplete(unknown);
    if (b->number_index && a->number_index != b->number_index &&
        (!a->number_index || (!b->readonly && a->readonly) ||
         relate(g, a->number_index, b->number_index, &current, depth + 1, unknown) != REL_TRUE))
      return incomplete(unknown);
    if (a->base && b->base && !a->properties && !b->properties && !a->signature && !b->signature)
      return relate(g, a->base, b->base, &current, depth + 1, unknown);
    bool indexed = a->base == TYPE_UNKNOWN && (b->base == TYPE_UNKNOWN ||
        (a->fresh && a->properties && !b->base));
    indexed |= !a->base && a->fresh && !a->incomplete && b->base == TYPE_UNKNOWN && !b->incomplete;
    bool source_indexed = a->base && a->base != TYPE_UNKNOWN && !b->base && a->properties && b->properties && !a->incomplete && !b->incomplete;
    indexed |= source_indexed;
    if (a->incomplete || b->incomplete || (!indexed && ((a->base && g->types[a->base].kind != TYPE_COLLECTION) || b->base)) || a->signature || construct_signature || b->signature)
      return incomplete(unknown);
    bool common = false;
    Relation result = REL_TRUE;
    /* Index source properties when both records are large to avoid O(|A|*|B|) scans. */
    Property **ht = NULL;
    uint32_t *hh = NULL;
    uint32_t ht_mask = 0;
#if !defined(__CPROVER) && !defined(VERIFY_V2_SOUNDNESS_RELATE) && !defined(VERIFY_V2_RELATE)
    Property *ht_stack[128];
    uint32_t hh_stack[128];
    if (a->properties && b->properties) {
      uint32_t b_cnt = 0;
      for (Property *p = b->properties; p && b_cnt < 8; p = p->next)
        b_cnt++;
      if (b_cnt >= 8) {
        uint32_t a_cnt = 0;
        for (Property *q = a->properties; q && a_cnt < 32768u; q = q->next)
          a_cnt++;
        if (a_cnt >= 16 && a_cnt < 32768u) {
          uint32_t cap = 64;
          while (cap < a_cnt * 2u)
            cap <<= 1;
          if (cap <= 128u) {
            memset(ht_stack, 0, cap * sizeof *ht_stack);
            ht = ht_stack;
            hh = hh_stack;
          } else {
            ht = alloc_zero(g->arena, cap * sizeof *ht);
            hh = alloc_zero(g->arena, cap * sizeof *hh);
          }
          ht_mask = cap - 1u;
          for (Property *q = a->properties; q; q = q->next) {
            uint32_t h = 0;
            for (const unsigned char *s = (const unsigned char *)q->name; *s; s++)
              h = h * 31u + (uint32_t)*s;
            uint32_t slot = h & ht_mask;
            while (ht[slot]) {
              if (ht[slot]->name == q->name || (hh[slot] == h && ht[slot]->name[0] == q->name[0] && eq(ht[slot]->name, q->name)))
                break;
              slot = (slot + 1u) & ht_mask;
            }
            if (!ht[slot]) {
              ht[slot] = q;
              hh[slot] = h;
            }
          }
        }
      }
    }
#endif
    for (Property *p = b->properties; p; p = p->next) {
      Property *q = NULL;
#if !defined(__CPROVER) && !defined(VERIFY_V2_SOUNDNESS_RELATE) && !defined(VERIFY_V2_RELATE)
      if (ht) {
        uint32_t h = 0;
        for (const unsigned char *s = (const unsigned char *)p->name; *s; s++)
          h = h * 31u + (uint32_t)*s;
        uint32_t slot = h & ht_mask;
        while (ht[slot]) {
          if (ht[slot]->name == p->name || (hh[slot] == h && ht[slot]->name[0] == p->name[0] && eq(ht[slot]->name, p->name))) {
            q = ht[slot];
            break;
          }
          slot = (slot + 1u) & ht_mask;
        }
      } else
#endif
      {
        q = a->properties;
        while (q && p->name != q->name && (!v2_relate_name_hash_may_match(p->name_hash, q->name_hash) ||
                                             p->name[0] != q->name[0] || !eq(p->name, q->name)))
          q = q->next;
      }
      if (!q && p->optional) {
        if (source_indexed) {
          Relation r = relate(g, a->base, p->forbids_undefined ? p->exact_type : p->type, &current, depth + 1, unknown);
          if (r != REL_TRUE)
            return r;
        }
        continue;
      }
      if (!q || p->owner != q->owner || (q->optional && !p->optional))
        return REL_FALSE;
      if (p->forbids_undefined && q->optional && !q->forbids_undefined)
        return REL_FALSE;
      common = true;
      Relation r = relate(g, (p->forbids_undefined && q->forbids_undefined) ? q->exact_type : q->type,
                          p->forbids_undefined ? p->exact_type : p->type, &current, depth + 1, unknown);
      if (r == REL_FALSE)
        return r;
      if (r == REL_MAYBE)
        result = r;
    }
    if (!indexed && !common && a->properties && b->properties)
      return REL_FALSE;
    if (a->fresh && b->base != TYPE_UNKNOWN)
      for (Property *p = a->properties; p; p = p->next) {
        Property *q = b->properties;
        while (q && p->name != q->name && (!v2_relate_name_hash_may_match(p->name_hash, q->name_hash) ||
                                           p->name[0] != q->name[0] || !eq(p->name, q->name)))
          q = q->next;
        if (!q)
          return REL_FALSE;
      }
    return result;
  }
  if (a->kind == TYPE_FUNCTION && a->signature && !a->signature->overload && !a->signature->generic &&
      !a->signature->rest && depth < 16) {
    const V2Type *br = b;
    if (b->kind == TYPE_APPLICATION && g->types[b->base].kind == TYPE_RECORD &&
        !g->types[b->base].incomplete && b->count > 0 && b->count == g->types[b->base].parameter_count) {
      V2Type ob = g->types[b->base];
      TypeMapper *mb = alloc_zero(g->arena, b->count * sizeof *mb);
      for (uint32_t j = 0; j < b->count; j++)
        mb[j] = (TypeMapper){ob.parameters[j], b->members[j], j ? mb + j - 1 : NULL};
      TypeId ib = v2_instantiate(g, b->base, mb[b->count - 1]);
      a = &g->types[from];
      b = &g->types[to];
      if (ib > TYPE_POISON && g->types[ib].kind == TYPE_RECORD)
        br = &g->types[ib];
    }
    if (br->kind == TYPE_RECORD && !br->signature && !br->base && !br->construct &&
        !br->number_index && !br->incomplete && br->properties && !br->properties->next &&
        !br->properties->owner && !br->properties->optional && eq(br->properties->name, "call")) {
      Signature *call_sig = g->types[br->properties->type].signature;
      Signature *x = a->signature;
      if (call_sig && !call_sig->overload && !call_sig->generic && !call_sig->rest &&
          call_sig->count == x->count + 1 && call_sig->required >= x->required + 1 &&
          x->result && call_sig->result) {
        Relation ok = REL_TRUE;
        if (x->this_type)
          ok = relate(g, call_sig->parameters[0], x->this_type, &current, depth + 1, unknown);
        for (uint32_t j = 0; ok == REL_TRUE && j < x->count; j++)
          ok = relate(g, call_sig->parameters[j + 1], x->parameters[j], &current, depth + 1, unknown);
        if (ok == REL_TRUE) {
          Relation ret = call_sig->result == TYPE_VOID ? REL_TRUE : relate(g, x->result, call_sig->result, &current, depth + 1, unknown);
          if (ret == REL_TRUE)
            return REL_TRUE;
        }
      }
    }
  }
  if ((a->kind == TYPE_FUNCTION || (a->kind == TYPE_RECORD && a->signature)) &&
      (b->kind == TYPE_FUNCTION || (b->kind == TYPE_RECORD && b->signature && !b->base && !b->construct && !b->number_index && (!b->properties || a->kind == TYPE_FUNCTION)))) {
    Signature *x = a->signature, *y = b->signature;
    if (x == y)
      return REL_TRUE;
    if (y->rest && y->count == 1 && !y->overload && !y->generic && !y->this_type && !y->predicate &&
        y->result == TYPE_ANY && g->types[y->parameters[0]].kind == TYPE_ARRAY &&
        g->types[y->parameters[0]].base == TYPE_ANY)
      return REL_TRUE;
    /* A rest parameter accepts any number of fixed arguments of its element type. */
    bool variadic_source = x->rest && !y->rest && x->count == 1 && g->types[x->parameters[0]].kind == TYPE_ARRAY;
    bool variable = !x->rest && y->rest && y->count && g->types[y->parameters[y->count - 1]].kind == TYPE_ARRAY;
    if (x->generic || y->generic || (!variable && !variadic_source && x->rest != y->rest) || (x->rest && y->rest && x->count != y->count) || x->parameter || y->parameter || x->overload || y->overload ||
        (!variable && x->required > y->count) || !x->result || !y->result)
      return incomplete(unknown);
    /* 省略され得る位置のanyはundefinedも受け取れる。引数自体がない場合は除く。 */
    for (uint32_t i = y->required; !variable && i < x->required; i++)
      if (x->parameters[i] != TYPE_ANY)
        return incomplete(unknown);
    Relation result = REL_TRUE;
    if (x->this_type && y->this_type && x->this_type != TYPE_VOID) {
      result = relate(g, y->this_type, x->this_type, &current, depth + 1, unknown);
      if (result == REL_FALSE)
        return result;
    }
    if (y->predicate && !y->asserts) {
      if (!x->predicate || x->asserts || x->predicate_index != y->predicate_index)
        return REL_FALSE;
      Relation predicate = relate(g, x->predicate, y->predicate, &current, depth + 1, unknown);
      if (predicate != REL_TRUE)
        return predicate;
    }
    for (uint32_t i = 0; (variadic_source || i < x->count) && (variable || i < y->count); i++) {
      TypeId argument = variable && i >= y->count - 1 ? g->types[y->parameters[y->count - 1]].base : y->parameters[i];
      TypeId parameter = variadic_source ? g->types[x->parameters[0]].base : x->parameters[i];
      Relation r = relate(g, argument, parameter, &current, depth + 1, unknown);
      if (r != REL_TRUE && y->method && relate(g, parameter, argument, &current, depth + 1, unknown) == REL_TRUE)
        r = REL_TRUE;
      if (r == REL_FALSE)
        return r;
      if (r == REL_MAYBE)
        result = r;
    }
    Relation r = y->result == TYPE_VOID ? REL_TRUE : relate(g, x->result, y->result, &current, depth + 1, unknown);
    return r == REL_TRUE ? result : r;
  }
  if (a->kind == TYPE_APPLICATION && a->base == to && a->count == b->parameter_count) {
    bool same = true;
    for (uint32_t j = 0; same && j < a->count; j++) {
      TypeId def = g->types[b->parameters[j]].default_type;
      unsigned variance = g->types[b->parameters[j]].variance;
      same = a->members[j] == b->parameters[j] || (def && a->members[j] == def) ||
             (def && (variance != VAR_IN ? relate(g, a->members[j], def, &current, depth + 1, unknown) == REL_TRUE : true) &&
                     (!(variance & VAR_IN) || relate(g, def, a->members[j], &current, depth + 1, unknown) == REL_TRUE));
    }
    if (same)
      return REL_TRUE;
  }
  if (a->kind == TYPE_RECORD && b->kind == TYPE_APPLICATION && b->base == from &&
      a->parameter_count == b->count) {
    for (uint32_t j = 0; j < b->count; j++)
      if (a->parameters[j] != b->members[j] && b->members[j] != TYPE_ANY)
        return b->members[j] == TYPE_NEVER ? REL_FALSE : incomplete(unknown);
    return REL_TRUE;
  }
  if (a->kind == TYPE_RECORD && b->kind == TYPE_PARAMETER && b->base == TYPE_UNKNOWN)
    return REL_FALSE;
  if ((a->kind == TYPE_RECORD || (a->kind == TYPE_APPLICATION && g->types[a->base].kind == TYPE_RECORD)) &&
      (v2_relate_is_non_record_target(to, b->kind) || to == TYPE_BIGINT || to == TYPE_SYMBOL))
    return REL_FALSE;
  if (b->kind == TYPE_RECORD && (a->kind == TYPE_LITERAL || from == TYPE_STRING || from == TYPE_NUMBER || from == TYPE_BOOLEAN)) {
    for (Property *p = b->properties; p; p = p->next)
      if (!p->optional && !eq(p->name, "length") && !eq(p->name, "toString") && !eq(p->name, "valueOf") &&
          p->type != TYPE_ANY && g->types[p->type].kind != TYPE_FUNCTION)
        return REL_FALSE;
  }
  if (a->kind == TYPE_FUNCTION && !a->properties && b->kind == TYPE_RECORD && !b->incomplete &&
      !b->signature && !b->construct && !b->base && !b->number_index && b->properties) {
    bool overlap = false;
    for (Property *p = b->properties; p && !overlap; p = p->next)
      overlap = eq(p->name, "name") || eq(p->name, "length") || eq(p->name, "call") ||
          eq(p->name, "apply") || eq(p->name, "bind") || eq(p->name, "toString") ||
          eq(p->name, "valueOf") || eq(p->name, "prototype");
    if (!overlap)
      return REL_FALSE;
  }
  if (a->kind == TYPE_PROMISE && b->kind == TYPE_RECORD && !b->incomplete) {
    for (Property *p = b->properties; p; p = p->next)
      if (!p->optional && !eq(p->name, "then") && !eq(p->name, "catch") && !eq(p->name, "finally") &&
          !eq(p->name, "toString") && !eq(p->name, "valueOf"))
        return REL_FALSE;
  }
  if (b->kind == TYPE_RECORD && (from == TYPE_UNKNOWN ||
      (!b->incomplete && (from == TYPE_NULL || from == TYPE_UNDEFINED))))
    return REL_FALSE;
  if (a->kind == TYPE_RECORD || b->kind == TYPE_RECORD)
    return incomplete(unknown);
  if (a->kind == TYPE_LITERAL && b->kind == TYPE_LITERAL) {
    if (a->base != b->base)
      return REL_FALSE;
    /* Fresh strings include their delimiters. Compare values before testing raw equality. */
    if (a->base == TYPE_STRING && (a->fresh || b->fresh)) {
      const char *value[2] = {a->literal, b->literal};
      size_t length[2];
      for (unsigned j = 0; j < 2; j++) {
        const char *raw = value[j];
        if (!raw)
          return incomplete(unknown);
        length[j] = strlen(raw);
        if (j ? b->fresh : a->fresh) {
          if (length[j] < 2 || (*raw != '\'' && *raw != '"') || raw[length[j] - 1] != *raw || strchr(raw, '\\'))
            return incomplete(unknown);
          value[j]++;
          length[j] -= 2;
        }
      }
      return length[0] == length[1] && !memcmp(value[0], value[1], length[0]) ? REL_TRUE : REL_FALSE;
    }
    if (eq(a->literal, b->literal))
      return REL_TRUE;
    if (a->base == TYPE_BIGINT) {
      uint64_t magnitude[2] = {0};
      bool negative[2];
      for (unsigned j = 0; j < 2; j++) {
        const char *p = j ? b->literal : a->literal;
        if (!p)
          return incomplete(unknown);
        negative[j] = *p == '-';
        p += negative[j];
        unsigned radix = 10;
        if (*p == '0') {
          if (p[1] == 'x' || p[1] == 'X') radix = 16;
          if (p[1] == 'o' || p[1] == 'O') radix = 8;
          if (p[1] == 'b' || p[1] == 'B') radix = 2;
          if (radix != 10)
            p += 2;
        }
        bool digit = false;
        for (; *p && *p != 'n'; p++) {
          if (*p == '_' && digit) {
            digit = false;
            continue;
          }
          unsigned d = *p >= '0' && *p <= '9' ? *p - '0' :
                       *p >= 'a' && *p <= 'f' ? *p - 'a' + 10 :
                       *p >= 'A' && *p <= 'F' ? *p - 'A' + 10 : 16;
          if (d >= radix || magnitude[j] > (UINT64_MAX - d) / radix)
            return incomplete(unknown);
          magnitude[j] = magnitude[j] * radix + d;
          digit = true;
        }
        if (!digit || *p != 'n' || p[1])
          return incomplete(unknown);
      }
      return magnitude[0] == magnitude[1] && (!magnitude[0] || negative[0] == negative[1]) ? REL_TRUE : REL_FALSE;
    }
    if (a->base == TYPE_NUMBER) {
      double values[2];
      for (unsigned j = 0; j < 2; j++) {
        const char *raw = j ? b->literal : a->literal;
        if (!raw)
          return incomplete(unknown);
        char digits[256];
        size_t n = 0;
        for (; *raw; raw++) {
          if (*raw == '_')
            continue;
          if (n == sizeof digits - 1)
            return incomplete(unknown);
          digits[n++] = *raw;
        }
        digits[n] = 0;
        char *start = digits + (digits[0] == '-'), *end;
        int radix = 0;
        if (start[0] == '0') {
          if (start[1] == 'b' || start[1] == 'B')
            radix = 2;
          else if (start[1] == 'o' || start[1] == 'O')
            radix = 8;
        }
        if (radix) {
          start += 2;
          errno = 0;
          unsigned long long value = strtoull(start, &end, radix);
          if (errno == ERANGE)
            return incomplete(unknown);
          values[j] = digits[0] == '-' ? -(double)value : (double)value;
        } else {
          start = digits;
          values[j] = strtod(start, &end);
        }
        if (end == start || *end)
          return incomplete(unknown);
      }
      return values[0] == values[1] ? REL_TRUE : REL_FALSE;
    }
    return REL_FALSE;
  }
  if (a->kind == TYPE_LITERAL || a->kind == TYPE_PARAMETER)
    return relate(g, a->base, to, &current, depth + 1, unknown);
  if (a->kind == TYPE_FUNCTION || b->kind == TYPE_FUNCTION || b->kind == TYPE_PARAMETER)
    return incomplete(unknown);
  return from == TYPE_UNDEFINED && to == TYPE_VOID ? REL_TRUE : REL_FALSE;
}

Relation v2_relate(TypeGraph *g, TypeId from, TypeId to) {
  g->comparison_overflow = false;
  bool unknown = false;
  uint64_t epoch = 1u;
  uint64_t maybe_epoch = g->maybe_epoch ? *g->maybe_epoch : 0u;
  if (g->relations_epoch) {
    if (*g->relations_epoch == 0u) {
      if (g->relations)
        memset(g->relations, 0, V2_RELATION_SLOTS * sizeof *g->relations);
      g->union_scratch = NULL;
      *g->relations_epoch = 1u;
    }
    epoch = *g->relations_epoch;
  }
  bool cacheable = v2_relate_is_cacheable(from, to, g->count);
  if (cacheable && !g->relations)
    g->relations = alloc_zero(g->arena, V2_RELATION_SLOTS * sizeof *g->relations);
  RelationEntry *slot = cacheable ? &g->relations[v2_relate_slot_index(from, to)] : NULL;
  if (slot && slot->epoch == epoch && slot->from == from && slot->to == to &&
      slot->from_uid == g->types[from].uid && slot->to_uid == g->types[to].uid &&
      (slot->result != REL_MAYBE || (maybe_epoch && slot->maybe_epoch == maybe_epoch)))
    return slot->result;
  /* relate()の先頭の判定だけで決まる組は、証明の作業領域を用意せずに答える。
     表を引いた後に置き、結果も同じように載せるので、キャッシュの中身は変わらない。 */
  if (from >= g->count || to >= g->count)
    return REL_MAYBE;
  TypeId x = v2_relate_normalize_primitive(from, g->types[from].kind);
  TypeId y = v2_relate_normalize_primitive(to, g->types[to].kind);
  if (x == TYPE_POISON || y == TYPE_POISON) {
    if (slot && maybe_epoch && !g->types[from].incomplete && !g->types[to].incomplete)
      *slot = (RelationEntry){from, to, REL_MAYBE, epoch, g->types[from].uid, g->types[to].uid, maybe_epoch};
    return REL_MAYBE;
  }
  bool any = x == TYPE_ANY || y == TYPE_ANY;
  if (any || v2_relate_is_trivial_true(x, y)) {
    Relation direct = any ? (Relation)v2_relate_any_result(y) : REL_TRUE;
    if (slot)
      *slot = (RelationEntry){from, to, direct, epoch, g->types[from].uid, g->types[to].uid, 0u};
    return direct;
  }
  UnionProof proof;
  memset(&proof, 0, offsetof(UnionProof, active));
  proof.active[0] = 0;
  Pair root = {.proof = &proof};
  Relation result = relate(g, from, to, &root, 0, &unknown);
  if (proof.scratch) {
    proof.scratch->next = g->union_scratch;
    g->union_scratch = proof.scratch;
  }
  result = (Relation)v2_relate_finalize_cached(result, unknown);
  if (slot) {
    if (result != REL_MAYBE)
      *slot = (RelationEntry){from, to, result, epoch, g->types[from].uid, g->types[to].uid, 0u};
    else if (maybe_epoch && !g->comparison_overflow && !proof.cycles &&
             !g->types[from].incomplete && !g->types[to].incomplete &&
             (!g->maybe_epoch || *g->maybe_epoch == maybe_epoch) &&
             (!g->relations_epoch || *g->relations_epoch == epoch))
      *slot = (RelationEntry){from, to, REL_MAYBE, epoch, g->types[from].uid, g->types[to].uid, maybe_epoch};
  }
  return result;
}
