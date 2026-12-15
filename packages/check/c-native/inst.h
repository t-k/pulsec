/* Instances belong to the checking arena. A method's function id identifies
   its lexical receiver substitution, even for the same declaration token. */
typedef struct {
  Type *ids;
  unsigned count;
} TypeParamEnv;

typedef enum { INST_LAZY, INST_ACTIVE, INST_DONE, INST_FAILED } InstState;
typedef struct Instance Instance;
struct Instance {
  Module *owner;
  Token *name, *alias_end;
  Binding *env;
  Field *known_fields;
  TypeParamEnv args;
  Type method, result, placeholder;
  unsigned guard, projections;
  InstState state;
  Instance *next, *parent;
};

static Instance *instance_key(Context *c, Module *owner, Token *name, Type method, TypeParamEnv args, bool insert) {
  uintptr_t hash = ((uintptr_t)owner >> 4) ^ ((uintptr_t)name >> 3) ^ method;
  for (unsigned i = 0; i < args.count; i++)
    hash = hash * 31 + args.ids[i];
  Instance **bucket = &c->ir->instances[hash % 1024];
  for (Instance *it = *bucket; it; it = it->next)
    if (it->owner == owner && it->name == name && it->method == method && it->args.count == args.count &&
        (!args.count || !memcmp(it->args.ids, args.ids, args.count * sizeof(Type))))
      return it;
  if (!insert)
    return NULL;
  Instance *it = NEW(c->scratch, Instance);
  *it = (Instance){.owner = owner, .name = name, .method = method, .args = args, .next = *bucket};
  return *bucket = it;
}

static Type reserve_instance(Context *c, Instance *it) {
  if (!it->placeholder) {
    Type id = make(c, PULSEC_TK_NOMINAL, it->name->text, LIMIT + c->ir->count, PULSEC_INVALID_ID, 0);
    if (!id)
      return BAD;
    c->ir->incomplete[id] = true;
    c->ir->pending[id] = it;
    it->placeholder = id;
  }
  return it->placeholder;
}

static Type recursive_reference(Context *c, Instance *it) {
  if (c->projections != it->projections || c->guard <= it->guard)
    return decline(c);
  return reserve_instance(c, it);
}

/* Preserve the identity already embedded in recursive edges. Only the
   completed node may be consumed by structural member lookup. */
static Type publish_instance(Context *c, Instance *entry, Type result) {
  IR *ir = c->ir;
  if (entry->placeholder) {
    Type id = entry->placeholder;
    if (!ir->indexed_fields[result] && !callable_record(ir, result) && ir->kinds[result] != PULSEC_TK_RECORD && ir->kinds[result] != PULSEC_TK_ARRAY &&
        ir->kinds[result] != PULSEC_TK_FUNCTION && ir->kinds[result] != PULSEC_TK_UNION)
      return decline(c);
    ir->polymorphic[id] |= ir->polymorphic[result];
    ir->promise_contract[id] = ir->promise_contract[result];
    ir->indexed_fields[id] = ir->indexed_fields[result];
    ir->constructor_arg[id] = ir->constructor_arg[result];
    ir->base_record[id] = ir->base_record[result];
    ir->kinds[id] = ir->kinds[result];
    ir->a[id] = ir->a[result];
    ir->b[id] = ir->b[result];
    ir->masks[id] = ir->masks[result];
    ir->flags[id] = ir->flags[result];
    ir->optional[id] = ir->optional[result];
    ir->rest[id] = ir->rest[result];
    ir->constructor[id] = ir->constructor[result];
    ir->slots[id] = ir->slots[result];
    ir->generic[id] = ir->generic[result];
    ir->narrowed[id] = ir->narrowed[result];
    ir->incomplete[id] = false;
    ir->pending[id] = NULL;
    result = id;
  }
  return result;
}

static Type lower_instance(Context *, Instance *, bool);

static Type expand_instance(Context *c, Instance *entry, bool open) {
  entry->state = INST_ACTIVE;
  entry->result = lower_instance(c, entry, open);
  entry->state = entry->result ? INST_DONE : INST_FAILED;
  return entry->result;
}

static Type force_instance(Context *c, Type id) {
  Instance *it = c->ir->pending[id];
  if (!it)
    return id;
  if (it->state != INST_LAZY || c->depth >= 64 || ++c->ir->visits > c->ir->visit_limit)
    return decline(c);
  return expand_instance(c, it, false);
}

static Type instantiate_method(Context *local, Type fn, Token *start, Token *params, Token *end, TypeParamEnv args) {
  Instance *it = instance_key(local, local->origin, start, fn, args, true);
  if (it->state == INST_DONE)
    return it->result;
  if (it->state != INST_LAZY)
    return decline(local);
  it->state = INST_ACTIVE;
  it->result = function(local, params, params->next->next, end, false, true);
  it->state = it->result ? INST_DONE : INST_FAILED;
  return it->result;
}

typedef struct ProtocolArgs {
  unsigned tag;
  Type item, completion, next;
} ProtocolArgs;

static Type protocol_type(Context *c, Token *name, unsigned tag, Token *arg, Token *comma, Token *end) {
  Token *split = type_delimiter(comma->next, end, ",");
  if (split != end && type_delimiter(split->next, end, ",") != end)
    return decline(c);
  Type item = annotation(c, arg, comma);
  Type completion = annotation(c, comma->next, split);
  Type next = split == end ? BAD : annotation(c, split->next, end);
  if (!item || !completion || (split != end && !next))
    return decline(c);
  IR *ir = c->ir;
  for (Type id = FIRST_LOCAL; id < ir->count; id++) {
    ProtocolArgs *p = ir->protocol[id];
    if (p && p->tag == tag && p->item == item && p->completion == completion && p->next == next)
      return id;
  }
  Type id = make(c, PULSEC_TK_NOMINAL, name->text, LIMIT + ir->count, PULSEC_INVALID_ID, 0);
  if (id) {
    ir->protocol[id] = NEW(c->scratch, ProtocolArgs);
    *ir->protocol[id] = (ProtocolArgs){tag, item, completion, next};
  }
  return id;
}

/* A failed structural comparison does not establish disjointness if a
   nested member is still an opaque application. Visit each graph node once. */
static bool unresolved_graph(IR *ir, Type id, bool *seen, unsigned depth, bool include_slots) {
  if (!id || seen[id])
    return false;
  if (depth >= 64 || ++ir->visits > ir->visit_limit || ir->incomplete[id] || ir->deferred[id])
    return true;
  if (include_slots && (ir->kinds[id] == PULSEC_TK_TYPE_PARAM || ir->projected_bound[id] || ir->mapped_from[id]))
    return true;
  seen[id] = true;
  switch (ir->kinds[id]) {
  case PULSEC_TK_RECORD:
    for (unsigned i = ir->a[id]; i < ir->a[id] + ir->b[id]; i++)
      if (unresolved_graph(ir, ir->props[i], seen, depth + 1, include_slots))
        return true;
    break;
  case PULSEC_TK_ARRAY:
    return unresolved_graph(ir, ir->a[id], seen, depth + 1, include_slots);
  case PULSEC_TK_FUNCTION:
    if (unresolved_graph(ir, returns(ir, id), seen, depth + 1, include_slots))
      return true;
    /* fall through */
  case PULSEC_TK_TUPLE:
  case PULSEC_TK_UNION:
  case PULSEC_TK_INTERSECTION:
    for (unsigned i = ir->a[id]; i < ir->a[id] + ir->b[id]; i++)
      if (unresolved_graph(ir, ir->elements[i], seen, depth + 1, include_slots))
        return true;
    break;
  case PULSEC_TK_NOMINAL:
    if (ir->protocol[id]) {
      ProtocolArgs *p = ir->protocol[id];
      return unresolved_graph(ir, p->item, seen, depth + 1, include_slots) ||
             unresolved_graph(ir, p->completion, seen, depth + 1, include_slots) ||
             unresolved_graph(ir, p->next, seen, depth + 1, include_slots);
    }
    if (ir->weak_key[id])
      return unresolved_graph(ir, ir->weak_key[id], seen, depth + 1, include_slots) ||
             unresolved_graph(ir, ir->weak_value[id], seen, depth + 1, include_slots);
    if (tagged(ir, id, PROMISE) || tagged(ir, id, PROMISE_LIKE) ||
        (include_slots && (tagged(ir, id, MAP) || tagged(ir, id, SET))))
      return unresolved_graph(ir, (Type)ir->masks[id], seen, depth + 1, include_slots);
    break;
  }
  return false;
}

static bool unresolved_member(IR *ir, Type id, bool *seen, unsigned depth) {
  return unresolved_graph(ir, id, seen, depth, false);
}

static bool open_graph(Context *c, Type id) {
  bool *seen = alloc_zero(c->scratch, c->ir->count * sizeof(bool));
  return unresolved_graph(c->ir, id, seen, 0, true);
}
