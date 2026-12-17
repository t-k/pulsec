static unsigned param_count(Token *start, Token *end) {
  unsigned n = 0;
  for (Token *p = start; more(p, end);) {
    Token *comma = type_delimiter(p, end, ",");
    if (++n >= LIMIT || comma == p)
      return 0;
    p = comma == end ? end : comma->next;
  }
  return n;
}

/* Constraints have the entire parameter list in scope. Defaults see
   only the preceding bindings. Never conflate slots with equal bounds. */
typedef struct {
  Token *name, *def, *comma;
  Binding *binding;
  Type bound;
} Formal;

typedef struct PendingBound PendingBound;
struct PendingBound {
  Type value, bound;
  PendingBound *next;
};

/* A recursive argument can use the identical obligation already queued
   by bind_types. Module completion rejects every undischarged edge. */
static bool pending_bound(IR *ir, Type value, Type bound) {
  if (!ir->incomplete[value] || !bound || bound == ANY)
    return false;
  for (PendingBound *edge = ir->bounds; edge; edge = edge->next) {
    if (++ir->visits > ir->visit_limit)
      return false;
    if (edge->value == value && edge->bound == bound)
      return true;
  }
  return false;
}

static unsigned tuple_rest_element_index(unsigned i, unsigned prefix)
  _ensures(return <= prefix && return <= i)
  _ensures(i < prefix ==> return == i)
  _ensures(i >= prefix ==> return == prefix)
{
  return i < prefix ? i : prefix;
}

static bool satisfies_bound_at(IR *ir, Type value, Type bound, unsigned depth) {
  if (depth >= 48 || ++ir->visits > ir->visit_limit)
    return false;
  if (value && ir->projected_bound[value] && value != bound)
    value = ir->projected_bound[value];
  if (!value || bound == NEVER)
    return value == NEVER;
  if (bound == PULSEC_INVALID_ID || assignable(ir, value, bound) ||
      (ir->base_record[value] && assignable(ir, ir->base_record[value], bound)))
    return true;
  /* Keep a conditional rigid outside this universal bound proof. */
  if (ir->conditional_arms[value]) {
    Type arms = ir->conditional_arms[value];
    if (ir->kinds[arms] != PULSEC_TK_UNION)
      return satisfies_bound_at(ir, arms, bound, depth + 1);
    return satisfies_bound_at(ir, ir->elements[ir->a[arms]], bound, depth + 1) &&
           satisfies_bound_at(ir, ir->elements[ir->a[arms] + 1], bound, depth + 1);
  }
  /* An unresolved keyof can contain any of the three property key kinds. */
  if (tagged(ir, value, KEY_TYPE) && ir->kinds[bound] == PULSEC_TK_UNION &&
      assignable(ir, STR, bound) && assignable(ir, NUMBER_TYPE, bound) && assignable(ir, SYMBOL_TYPE, bound))
    return true;
  /* A source slot is a subtype of its upper bound. Keep the destination
     slot intact: two unrelated parameters may have identical constraints. */
  if (ir->kinds[value] == PULSEC_TK_TYPE_PARAM && ir->b[value] < ir->count &&
      ir->b[value] != ANY && ir->b[value] != value && !ir->incomplete[ir->b[value]])
    return satisfies_bound_at(ir, ir->b[value], bound, depth + 1);
  if (returns(ir, value) && returns(ir, bound) && !ir->constructor[value] && !ir->constructor[bound] &&
      ir->rest[bound] && ir->b[bound] == 1 && !ir->generic[bound] && !ir->overload[bound] &&
      !ir->generic[value] && !ir->overload[value] && !ir->narrowed[bound] && !ir->assertion[bound]) {
    Type rest = ir->elements[ir->a[bound]];
    if (ir->kinds[rest] == PULSEC_TK_ARRAY && ir->a[rest] == ANY)
      return assignable(ir, returns(ir, value), returns(ir, bound));
  }
  if (tagged(ir, bound, DOM_EVENT_TYPE) && event_type(ir, value))
    return true;
  /* 同一のEvent残部に必須のcurrentTargetだけを戻した場合は、DOMの継承関係も検査する。 */
  if (ir->kinds[value] == PULSEC_TK_INTERSECTION && ir->kinds[bound] == PULSEC_TK_INTERSECTION &&
      event_remainder(ir, ir->elements[ir->a[value]]) &&
      tagged(ir, ir->elements[ir->a[bound]], DOM_EVENT_REST)) {
    Type a = ir->elements[ir->a[value] + 1], b = ir->elements[ir->a[bound] + 1];
    if (ir->kinds[a] == PULSEC_TK_RECORD && ir->kinds[b] == PULSEC_TK_RECORD &&
        ir->b[a] == 1 && ir->b[b] == 1 && eq(ir->key_names[ir->a[b]], "currentTarget") &&
        ir->prop_flags[ir->a[a]] == PULSEC_FLAG_READONLY && ir->prop_flags[ir->a[b]] == PULSEC_FLAG_READONLY)
      return satisfies_bound_at(ir, property(ir, a, "currentTarget"), property(ir, b, "currentTarget"), depth + 1);
  }
  /* A trailing spread checks every remaining source position, including
     a source spread, against the same element constraint. */
  if (ir->kinds[value] == PULSEC_TK_TUPLE && ir->kinds[bound] == PULSEC_TK_TUPLE &&
      ir->rest[bound] && ir->b[bound] && !ir->optional[value] && !ir->optional[bound] &&
      (!(ir->flags[value] & PULSEC_FLAG_READONLY) || (ir->flags[bound] & PULSEC_FLAG_READONLY))) {
    unsigned prefix = ir->b[bound] - 1;
    if (ir->b[value] < prefix + ir->rest[value])
      return false;
    for (unsigned i = 0; i < ir->b[value]; i++)
      if (!satisfies_bound_at(ir, ir->elements[ir->a[value] + i],
                              ir->elements[ir->a[bound] + tuple_rest_element_index(i, prefix)], depth + 1))
        return false;
    return true;
  }
  /* Each source arm may carry a different projection or inherited base. */
  if (ir->kinds[value] == PULSEC_TK_UNION)
    return satisfies_bound_at(ir, ir->elements[ir->a[value]], bound, depth + 1) &&
           satisfies_bound_at(ir, ir->elements[ir->a[value] + 1], bound, depth + 1);
  return false;
}

static bool is_union_or_intersection_kind(uint8_t kind)
  _ensures(return == (kind == PULSEC_TK_UNION || kind == PULSEC_TK_INTERSECTION))
{
  return kind == PULSEC_TK_UNION || kind == PULSEC_TK_INTERSECTION;
}

static bool acyclic_bound_stop(Type root, Type current, uint32_t count, unsigned depth, unsigned visits, unsigned visit_limit)
  _ensures(return == (current == 0u || current >= count || current == root || depth >= 64u || visits > visit_limit))
{
  return current == 0u || current >= count || current == root || depth >= 64u || visits > visit_limit;
}

static bool positions_skip(Type id, uint8_t seen_mask, unsigned side)
  _ensures(return == (id < FIRST_LOCAL || (((unsigned)seen_mask) & side) != 0u))
{
  return id < FIRST_LOCAL || (((unsigned)seen_mask) & side) != 0u;
}

static bool is_string_literal_type(uint8_t kind, bool is_string)
  _ensures(return == (kind == PULSEC_TK_LITERAL && is_string))
{
  return kind == PULSEC_TK_LITERAL && is_string;
}

static bool satisfies_bound(IR *ir, Type value, Type bound) {
  return satisfies_bound_at(ir, value, bound, 0);
}

/* A union or intersection does not break a circular constraint.
   Walk only transparent edges and stop at structural constructors. */
static bool acyclic_bound(IR *ir, Type root, Type current, unsigned depth) {
  if (current == PULSEC_INVALID_ID)
    return true;
  if (acyclic_bound_stop(root, current, ir->count, depth, ++ir->visits, ir->visit_limit))
    return false;
  if (ir->kinds[current] == PULSEC_TK_TYPE_PARAM)
    return acyclic_bound(ir, root, ir->b[current], depth + 1);
  if (is_union_or_intersection_kind(ir->kinds[current]))
    return acyclic_bound(ir, root, ir->elements[ir->a[current]], depth + 1) &&
           acyclic_bound(ir, root, ir->elements[ir->a[current] + 1], depth + 1);
  return true;
}

enum { INPUT = 1, OUTPUT = 2, CONST_PARAM = 4 };

/* Function arguments reverse polarity. Do not erase an invariant annotation
   unless both directions are already enforced by the structural type. */
static unsigned positions(IR *ir, Type id, Type slot, unsigned side, uint8_t *seen, unsigned depth) {
  if (id == slot)
    return side;
  if (positions_skip(id, seen[id], side))
    return 0;
  if (depth >= 64 || ++ir->visits > ir->visit_limit)
    return 4;
  seen[id] |= side;
  unsigned found = 0;
  switch (ir->kinds[id]) {
  case PULSEC_TK_RECORD:
    for (unsigned i = ir->a[id]; i < ir->a[id] + ir->b[id]; i++)
      found |= positions(ir, ir->props[i], slot, side, seen, depth + 1);
    break;
  case PULSEC_TK_ARRAY:
    return positions(ir, ir->a[id], slot, side, seen, depth + 1);
  case PULSEC_TK_FUNCTION:
    found = positions(ir, returns(ir, id), slot, side, seen, depth + 1);
    side = INPUT + OUTPUT - side;
    /* fall through */
  case PULSEC_TK_TUPLE:
  case PULSEC_TK_UNION:
  case PULSEC_TK_INTERSECTION:
    for (unsigned i = ir->a[id]; i < ir->a[id] + ir->b[id]; i++)
      found |= positions(ir, ir->elements[i], slot, side, seen, depth + 1);
    break;
  case PULSEC_TK_NOMINAL:
    if (ir->a[id] == PROMISE || ir->a[id] == PROMISE_LIKE)
      return positions(ir, (Type)ir->masks[id], slot, side, seen, depth + 1);
    return 4;
  }
  return found;
}

static bool bind_types(Context *local, Token *start, Token *end, TypeParamEnv args, bool open, unsigned allowed) {
  IR *ir = local->ir;
  Formal *formals = alloc_zero(local->scratch, args.count * sizeof(Formal));
  unsigned i = 0;
  bool optional = false;
  local->scope = local->env;
  for (Token *p = start; more(p, end); i++) {
    Token *comma = type_delimiter(p, end, ",");
    Token *def = type_delimiter(p, comma, "=");
    unsigned modifier = 0;
    if (is(p, "const")) {
      modifier = CONST_PARAM;
      p = p->next;
    } else {
      if (is(p, "in")) {
        modifier = INPUT;
        p = p->next;
      }
      if (is(p, "out") && p->next->kind == WORD && !is(p->next, "extends")) {
        modifier |= OUTPUT;
        p = p->next;
      }
    }
    if ((modifier & ~allowed) || is(p, "const") || is(p, "in") || p == def)
      return false;
    bool shadows_alias = allowed == (INPUT | OUTPUT) && parameter_name(p) &&
                         is(type_declaration(local->origin, p), "type");
    if (i >= args.count || (!shadows_alias && !local_parameter(local, p)) || (optional && def == comma) ||
        (p->next != def && !is(p->next, "extends")))
      return false;
    optional = def != comma;
    Type value = args.ids[i];
    if (open)
      value = make(local, PULSEC_TK_TYPE_PARAM, p->text, ir->count, PULSEC_INVALID_ID, 0);
    else if (!value && optional)
      value = annotation(local, def->next, comma);
    if (!value || !bind(local, p, value, true, false))
      return false;
    if (open)
      ir->modifier[value] = modifier;
    local->env->type_param = true;
    formals[i] = (Formal){p, def, comma, local->env, PULSEC_INVALID_ID};
    args.ids[i] = value;
    p = comma == end ? end : comma->next;
  }
  if (i != args.count)
    return false;
  /* A constraint can apply a bounded generic to a later slot. Install
     simple upper bounds before evaluating compound applications. */
  if (open && !local->project->lint) {
    for (i = 0; i < args.count; i++) {
      Formal *f = &formals[i];
      if (f->name->next == f->def)
        continue;
      Token *bound = f->name->next->next;
      /* A closed primitive field can also supply an earlier slot's
         indexed bound without depending on any unresolved parameter. */
      bool record_bound = is(bound, "{") && bound->child->kind == WORD && is(bound->child->next, ":") &&
                          !more(bound->child->next->next->next, NULL) &&
                          (is(bound->child->next->next, "string") || is(bound->child->next->next, "number") ||
                           is(bound->child->next->next, "boolean"));
      if ((bound->kind == WORD || record_bound) && bound->next == f->def) {
        f->bound = annotation(local, bound, f->def);
        if (!acyclic_bound(ir, args.ids[i], f->bound, 0))
          return false;
        ir->b[args.ids[i]] = f->bound;
      }
    }
  }
  for (i = 0; i < args.count; i++) {
    Formal *f = &formals[i];
    if (f->bound != PULSEC_INVALID_ID || f->name->next == f->def)
      continue;
    Token *bound = f->name->next->next;
    Context constraint = *local;
    if (!open && ir->incomplete[args.ids[i]])
      constraint.guard++;
    f->bound = annotation(&constraint, bound, f->def);
    if (!f->bound)
      return false;
    if (open) {
      if (!acyclic_bound(ir, args.ids[i], f->bound, 0))
        return false;
      ir->b[args.ids[i]] = f->bound;
    } else if (ir->incomplete[args.ids[i]] || ir->incomplete[f->bound]) {
      PendingBound *pending = NEW(local->scratch, PendingBound);
      *pending = (PendingBound){args.ids[i], f->bound, ir->bounds};
      ir->bounds = pending;
    } else if (!satisfies_bound(ir, args.ids[i], f->bound))
      return false;
  }
  if (open) {
    for (i = 0; i < args.count; i++) {
      Formal *f = &formals[i];
      if (f->def == f->comma)
        continue;
      Context prefix = *local;
      prefix.env = f->binding->next;
      if (!satisfies_bound(ir, annotation(&prefix, f->def->next, f->comma), f->bound))
        return false;
    }
  }
  return true;
}

typedef struct PrivateField {
  Token *owner, *field;
  Type type, methods;
} PrivateField;

/* Keep the private brand separate from public methods. Only accept a direct assignment from the sole constructor parameter. */
static Type private_constructor(Context *c, Token *name, Token *field, bool signature) {
  if (c->usage || field->kind != WORD || is(field, "#constructor") || is(field, "constructor") || !is(field->next, ":"))
    return decline(c);
  Token *stop = statement_end(field, NULL), *ctor = after(stop);
  if (!is(ctor, "constructor") || !is(ctor->next, "(") || !is(ctor->next->next, "{"))
    return decline(c);
  Token *param = ctor->next->child, *body = ctor->next->next, *lhs = body->child;
  if (param->kind != WORD || is(param, "this") || !is(param->next, ":") ||
      !is(lhs, "this") || !is(lhs->next, ".") || !is(lhs->next->next, field->text))
    return decline(c);
  Token *op = lhs->next->next->next;
  if (!is(op, "=") || !is(op->next, param->text) || more(after(op->next->next), NULL))
    return decline(c);
  Type target = annotation(c, field->next->next, stop);
  Type arg = annotation(c, param->next->next, NULL);
  if (!target || !arg || !assignable(c->ir, arg, target))
    return decline(c);
  Type id = make(c, PULSEC_TK_NOMINAL, name->text, LIMIT + c->ir->count, PULSEC_INVALID_ID, 0);
  if (id) {
    c->ir->deferred[id] = true;
    c->ir->constructor_arg[id] = arg;
    c->ir->private_fields[id] = NEW(c->scratch, PrivateField);
    PrivateField *hidden = c->ir->private_fields[id];
    *hidden = (PrivateField){name, field, target, BAD};
    if (more(body->next, NULL)) {
      hidden->methods = class_members(c, name, signature, id, body->next);
      if (!hidden->methods)
        return decline(c);
    }
  }
  return id;
}

/* An imported private instance can expose variance evidence without
   expanding recursive methods. A callback consuming the stored value
   reverses polarity twice. Its return cannot mention the slot. */
static Type producer_storage(Context *c, Token *field) {
  Token *slot = field->next->next;
  if (slot->kind != WORD || slot->next != statement_end(field, NULL))
    return BAD;
  Binding *binding = lookup(c, slot->text, true);
  Token *ctor = after(slot->next);
  if (!binding || !binding->type_param || !is(ctor, "constructor") || !is(ctor->next, "(") ||
      !is(ctor->next->next, "{"))
    return BAD;
  for (Token *p = ctor->next->next->next; more(p, NULL); p = p->next->next->next->next->next) {
    if (p->kind != WORD || !is(p->next, "(") || !is(p->next->next, ":") ||
        (!is(p->next->next->next, slot->text) && !is(p->next->next->next, "this")) ||
        !is(p->next->next->next->next, "{"))
      return BAD;
    Token *param = p->next->child;
    if (more(param, NULL)) {
      Token *fn = param->next->next;
      if (param->kind != WORD || is(param, "this") || !is(param->next, ":") || !is(fn, "(") ||
          !is(fn->next, "=>") || !is(fn->next->next, "void") || more(fn->next->next->next, NULL))
        return BAD;
      Token *arg = fn->child;
      if (arg->kind != WORD || is(arg, "this") || !is(arg->next, ":") ||
          !is(arg->next->next, slot->text) || more(arg->next->next->next, NULL))
        return BAD;
    }
  }
  return binding->type;
}

static bool implements_then(IR *, Type, Type);
static bool implements_record(Context *, Type, Type);

static Type resolve_declared_type(Context *c, Module *owner, Token *name, Binding *env,
                                  Token *alias_end, Token *args, Token *end, bool open) {
  IR *ir = c->ir;
  Token *head = name->next;
  Token *stop = is(head, "<") ? type_delimiter(head->next, NULL, ">") : NULL;
  unsigned n = stop ? param_count(head->next, stop) : 0;
  if ((stop && (!is(stop, ">") || !n)) || (end && (!stop || !more(args, end))) ||
      c->depth >= 64 || ++ir->visits > ir->visit_limit)
    return decline(c);
  Context local = *c;
  local.depth++;
  local.origin = owner;
  local.receiver = NULL;
  local.env = local.scope = env;
  TypeParamEnv actual = {n ? alloc_zero(c->scratch, n * sizeof(Type)) : NULL, n};
  unsigned i = 0;
  Context caller = *c;
  bool interface = is(type_declaration(owner, name), "interface");
  if (interface)
    caller.guard++;
  for (Token *p = args; more(p, end);) {
    Token *comma = type_delimiter(p, end, ",");
    if (i >= n || !(actual.ids[i++] = annotation(&caller, p, comma)))
      return decline(c);
    p = comma == end ? end : comma->next;
  }
  bool complete = !open && i == n;
  unsigned allowed = interface ? INPUT | OUTPUT : 0;
  if (alias_end && stop && is(stop->next, "=") && is(stop->next->next, "{") && stop->next->next->next == alias_end)
    allowed = INPUT | OUTPUT;
  if (stop && !complete && !bind_types(&local, head->next, stop, actual, open, allowed))
    return decline(c);

  Instance *entry = instance_key(c, owner, name, BAD, actual, false);
  if (entry) {
    if (entry->state == INST_ACTIVE)
      return recursive_reference(c, entry);
    if (entry->state == INST_LAZY)
      return c->application ? entry->placeholder : force_instance(c, entry->placeholder);
    return entry->state == INST_DONE ? entry->result : decline(c);
  }
  if (stop && complete && !bind_types(&local, head->next, stop, actual, false, allowed))
    return decline(c);
  entry = instance_key(c, owner, name, BAD, actual, true);
  entry->env = local.env;
  entry->alias_end = alias_end;
  /* A changed argument on a guarded back edge denotes a new application.
     Check its bounds now, but expand its members only on demand. */
  for (Instance *outer = c->application; outer; outer = outer->parent)
    if (outer->owner == owner && outer->name == name) {
      if (c->guard <= outer->guard || c->projections != outer->projections) {
        entry->state = INST_FAILED;
        return decline(c);
      }
      bool fixed = true;
      for (unsigned j = 0; j < actual.count; j++)
        fixed &= actual.ids[j] < FIRST_LOCAL;
      if (!fixed)
        return reserve_instance(c, entry);
      break;
    }
  return expand_instance(c, entry, open);
}

static Type lower_instance(Context *c, Instance *entry, bool open) {
  IR *ir = c->ir;
  Module *owner = entry->owner;
  Token *name = entry->name, *alias_end = entry->alias_end, *head = name->next;
  Token *after = is(head, "<") ? type_delimiter(head->next, NULL, ">")->next : head;
  TypeParamEnv actual = entry->args;
  Context local = *c;
  local.depth++;
  local.origin = owner;
  local.env = local.scope = entry->env;
  local.receiver = NULL;
  local.application = entry;
  entry->parent = c->application;
  entry->guard = c->guard;
  entry->projections = c->projections;
  Type result = BAD;
  if (alias_end) {
    if (is(after, "=")) {
      Token *rhs = after->next;
      GenericAlias *mapping = actual.count == 1 && is(rhs, head->next->text) && is(rhs->next, "extends") &&
                              is(type_delimiter(rhs->next, alias_end, "?")->next, "{")
                                ? generic_alias(&local, name, alias_end) : NULL;
      result = mapping && mapping->pattern == MAPPED && mapping->recurse
                 ? instantiate(&local, mapping, actual.ids[0], 0)
                 : annotation(&local, rhs, alias_end);
    }
  } else if (is(type_declaration(owner, name), "class")) {
    Token *body = type_delimiter(after, NULL, "{");
    if (open) {
      Binding *ctor = bind(&local, name, BAD, false, false);
      if (!ctor)
        return decline(c);
      ctor->module = owner;
      ctor->type_name = name;
      ctor->type_env = entry->env;
    }
    /* A private field brands the instance. The owner still checks the
       entire class. Importers can forward an identical instantiation,
       but cannot infer properties or disjointness from its identity. */
    Token *field = is(body, "{") ? body->child : NULL;
    bool private_field = is(field, "private");
    if (private_field && merged_record(module_symbol(owner, name)))
      return decline(c);
    if (private_field)
      field = field->next;
    if (is(field, "readonly"))
      field = field->next;
    if (field && field->text[0] == '#' && (private_field || merged_record(module_symbol(owner, name))))
      return decline(c);
    if (!open && owner != c->m && !owner->declaration && field && field->kind == WORD &&
        (private_field || field->text[0] == '#') && is(field->next, ":")) {
      result = make(c, PULSEC_TK_NOMINAL, name->text, LIMIT + ir->count, PULSEC_INVALID_ID, 0);
      if (result) {
        ir->deferred[result] = true;
        Type storage = private_field && after == body ? producer_storage(&local, field) : BAD;
        if (storage) {
          ir->private_fields[result] = NEW(c->scratch, PrivateField);
          *ir->private_fields[result] = (PrivateField){name, field, storage, BAD};
        }
      }
    } else if (is(body, "{") && (after == body || (is(after, "implements") && after->next != body))) {
      if (field && (private_field || field->text[0] == '#') && !owner->declaration)
        result = private_constructor(&local, name, field, !open);
      else {
        if (!reserve_instance(c, entry))
          return BAD;
        result = class_instance(&local, name, !open);
      }
      Type members = ir->private_fields[result] ? ir->private_fields[result]->methods : result;
      for (Token *base = after->next; result && after != body && base != body;) {
        Token *comma = type_delimiter(base, body, ",");
        if (base->kind != WORD || (base->next != comma && !is(base->next, "<")))
          return decline(c);
        Type contract = annotation(&local, base, comma);
        if (tagged(ir, contract, PROMISE_LIKE)) {
          Type payload = (Type)ir->masks[contract];
          if (!implements_then(ir, property(ir, members, "then"), payload))
            return decline(c);
          ir->promise_contract[result] = payload;
        } else if (ir->kinds[contract] != PULSEC_TK_RECORD || ir->polymorphic[contract] || !implements_record(&local, members, contract))
          return decline(c);
        base = comma == body ? body : comma->next;
      }
    }
  } else {
    Token *body = type_delimiter(after, NULL, "{");
    if (actual.count && is(body, "{") && !is(body->child, "[") && !is(body->child, "<") &&
        !is(body->child, "(") && after == body && !reserve_instance(c, entry))
      return BAD;
    local.receiver = entry;
    result = merge_interfaces(&local, name, interface_record(&local, after, body));
  }
  if (!result)
    return decline(c);
  result = publish_instance(c, entry, result);
  if (!result)
    return BAD;
  for (unsigned i = 0; open && i < actual.count; i++) {
    unsigned variance = ir->modifier[actual.ids[i]];
    if (!variance)
      continue;
    uint8_t *seen = alloc_zero(c->scratch, ir->count);
    unsigned used = positions(ir, result, actual.ids[i], OUTPUT, seen, 0);
    if ((used & ~variance) || (variance == (INPUT | OUTPUT) && used != variance))
      return decline(c);
  }
  if (local.receiver == entry && ir->kinds[result] == PULSEC_TK_RECORD)
    ir->interfaces[result] = entry;
  return result;
}

static Type open_instance(Context *c, Binding *decl, Token *args, Token *end) {
  decl->read = true;
  return resolve_declared_type(c, decl->module, decl->type_name, decl->type_env, decl->alias_end, args, end, false);
}

static Type named_type(Context *c, Module *owner, Token *key, Token *args, Token *end) {
  if (!owner || owner->syntax_error)
    return BAD;
  Token *decl = type_declaration(owner, key);
  if (!decl) {
    for (TokenRef *ref = owner->imports; ref; ref = ref->next) {
      Token *list = ref->token->next;
      if (is(list, "type"))
        list = list->next;
      if (!is(list, "{") || !is(list->next, "from"))
        continue;
      Token *path = list->next->next;
      for (Token *p = list->child; more(p, NULL); p = find(p, NULL, ",")->next) {
        Token *source = is(p, "type") && !is(p->next, "as") ? p->next : p;
        Token *local = is(source->next, "as") ? source->next->next : source;
        if (!is(local, key->text))
          continue;
        for (Edge *e = owner->edges; e; e = e->next) {
          size_t len = strlen(e->spec);
          if (e->reexport || strlen(path->text) != len + 2 || strncmp(path->text + 1, e->spec, len))
            continue;
          Module *target = check_source(c, e->target, &source, true);
          if (!target)
            return decline(c);
          owner = target;
          decl = type_declaration(owner, source);
          goto resolved;
        }
      }
    }
  }
resolved:
  if (is(decl, "enum") && !args && !end)
    return enum_type(c, decl);
  if (!decl || (!is(decl, "type") && !is(decl, "interface") && !is(decl, "class")))
    return BAD;
  return resolve_declared_type(c, owner, decl->next, NULL, is(decl, "type") ? statement_end(decl, NULL) : NULL,
                               args, end, false);
}

/* A namespace owns its sibling type declarations. Cache the scope per
   checker so recursive applications reuse the same instance keys. */
typedef struct NamespaceScope NamespaceScope;
struct NamespaceScope {
  Module *owner;
  Module scope;
  Token *body;
  NamespaceScope *next;
};

static Module *ambient_types(Context *c, Module *owner, Token *name, Token *member) {
  for (NamespaceScope *it = c->ir->namespaces; it; it = it->next)
    if (&it->scope == owner) {
      owner = it->owner;
      break;
    }
  if (!owner || owner->syntax_error || !owner->is_module)
    return NULL;
  Token *body = NULL;
  for (Token *t = owner->tokens; more(t, NULL); t = t->next) {
    if (!is(t, "export") || !is(t->next, "declare") || !is(t->next->next, "namespace"))
      continue;
    Token *key = t->next->next->next;
    if (is(key, name->text)) {
      if (body || !is(key->next, "{"))
        return NULL;
      body = key->next;
    }
  }
  if (!body)
    return NULL;
  NamespaceScope *ns = c->ir->namespaces;
  while (ns && ns->body != body)
    ns = ns->next;
  if (!ns) {
    ns = NEW(c->scratch, NamespaceScope);
    ns->body = body;
    ns->owner = owner;
    ns->scope = *owner;
    for (Token *p = body->child; more(p, NULL);) {
      Token *kind = p->next, *key = kind->next;
      if (!is(p, "export") || (!is(kind, "interface") && !is(kind, "type")) ||
          key->kind != WORD || type_owner(&ns->scope, key))
        return NULL;
      TokenRef **bucket = &ns->scope.types[type_bucket(key->text)];
      TokenRef *ref = NEW(c->scratch, TokenRef);
      *ref = (TokenRef){kind, *bucket};
      *bucket = ref;
      if (is(kind, "interface")) {
        Token *fields = type_delimiter(key, NULL, "{");
        if (!is(fields, "{"))
          return NULL;
        p = fields->next;
      } else
        p = after(statement_end(kind, NULL));
    }
    ns->next = c->ir->namespaces;
    c->ir->namespaces = ns;
  }
  if (member && (type_declaration(ns->owner, member) || !type_declaration(&ns->scope, member)))
    return NULL;
  return &ns->scope;
}

/* A declaration file can provide the keys of a namespace interface
   without instantiating its member types. Reject computed keys, index
   signatures, merging and non-local bases. */
static bool namespace_keys(Context *c, Module *owner, Token *space, Token *name, Type *keys,
                           unsigned *count, unsigned depth) {
  if (depth >= 16 || ++c->ir->visits > c->ir->visit_limit)
    return false;
  Token *decl = namespace_interface(owner, space, name);
  if (!decl)
    return false;
  Token *body = decl->next->next;
  if (is(body, "extends")) {
    do {
      Token *parent = body->next;
      if (parent->kind != WORD || !namespace_keys(c, owner, space, parent, keys, count, depth + 1))
        return false;
      body = parent->next;
    } while (is(body, ","));
  }
  if (!is(body, "{"))
    return false;
  for (Token *key = body->child; more(key, NULL);) {
    if (*count == 256 || (key->kind != WORD && key->kind != STRING) || !is(key->next, ":"))
      return false;
    Token *value = key->next->next, *end = type_delimiter(value, NULL, ";");
    if (value == end || !is(end, ";") || type_delimiter(value, end, ",") != end)
      return false;
    Token text = {.text = format(c->scratch, "'%s'", key->text)};
    Type item = literal_type(c, key->kind == STRING ? key : &text, NULL);
    if (!item)
      return false;
    keys[(*count)++] = item;
    key = end->next;
  }
  return true;
}

static Type namespace_key_set(Context *c, Module *owner, Token *space, Token *name) {
  unsigned count = 0;
  Type keys[256];
  if (!namespace_keys(c, owner, space, name, keys, &count, 0))
    return decline(c);
  while (count > 1) {
    unsigned n = 0;
    for (unsigned i = 0; i < count; i += 2)
      keys[n++] = i + 1 == count ? keys[i] : pair(c, keys[i], keys[i + 1], false);
    count = n;
  }
  return count ? keys[0] : NEVER;
}

/* A reference to the same interface without arguments uses its defaults,
   even when the surrounding instance has explicit arguments. Resolve only
   the requested field, in the declaration scope, to break the expansion. */
static Type default_member(Context *c, Token *name, Token *key) {
  Token *head = name->next;
  if (!is(head, "<") || merged_record(module_symbol(c->origin, name)))
    return decline(c);
  Token *stop = type_delimiter(head->next, NULL, ">");
  unsigned count = param_count(head->next, stop);
  Type args[32] = {0};
  Context local = *c;
  local.env = local.scope = NULL;
  if (!count || count > 32 || !is(stop, ">") ||
      !bind_types(&local, head->next, stop, (TypeParamEnv){args, count}, false, INPUT | OUTPUT))
    return decline(c);
  Type literal = literal_type(c, key, NULL);
  Token *body = type_delimiter(stop->next, NULL, "{");
  if (!literal || !is(body, "{"))
    return decline(c);
  for (Token *p = body->child; more(p, NULL);) {
    if (++c->ir->visits > c->ir->visit_limit || (p->kind != WORD && p->kind != STRING))
      return decline(c);
    bool optional = is(p->next, "?");
    Token *colon = optional ? p->next->next : p->next;
    if (!is(colon, ":"))
      return decline(c);
    Token *end = type_delimiter(colon->next, NULL, ";");
    if (!is(end, ";") || type_delimiter(colon->next, end, ",") != end)
      return decline(c);
    if (is(p, c->ir->names[literal])) {
      if (mentions(colon->next, end, name))
        return decline(c);
      Type value = annotation(&local, colon->next, end);
      return optional ? pair(c, value, UNDEFINED, false) : value;
    }
    p = end->next;
  }
  return decline(c);
}

static Type key_set(Context *c, Type base) {
  IR *ir = c->ir;
  if (base == ANY)
    return pair(c, STR, pair(c, NUMBER_TYPE, SYMBOL_TYPE, false), false);
  if ((ir->kinds[base] == PULSEC_TK_TYPE_PARAM && base != PARAM) || ir->indexed_slot[base])
    return make(c, PULSEC_TK_NOMINAL, "keyof", KEY_TYPE, PULSEC_INVALID_ID, base);
  if (ir->kinds[base] != PULSEC_TK_RECORD)
    return decline(c);
  Type keys = NEVER;
  for (unsigned i = ir->a[base]; i < ir->a[base] + ir->b[base]; i++) {
    if (ir->keys[i] == PULSEC_KEY_INDEX_STRING || (unsigned char)ir->key_names[i][0] == 0xff || i - ir->a[base] >= 64)
      return decline(c);
    Token key = {.text = format(c->scratch, "'%s'", ir->key_names[i])};
    Type literal = literal_type(c, &key, NULL);
    keys = keys == NEVER ? literal : pair(c, keys, literal, false);
  }
  return keys;
}

typedef struct Mapping Mapping;
struct Mapping {
  const char *operation;
  Type base, keys, result;
  Mapping *next;
};

typedef struct IndexMemo IndexMemo;
struct IndexMemo {
  Type base, key, value;
  IndexMemo *next;
};

static Type indexed_value(Context *, Type, Type, unsigned);
static Type project_bound(Context *c, Type upper) {
  if (!upper)
    return decline(c);
  Type id = make(c, PULSEC_TK_NOMINAL, "projection", LIMIT + c->ir->count, PULSEC_INVALID_ID, 0);
  if (id)
    c->ir->projected_bound[id] = upper;
  return id;
}

static Type symbolic_index(Context *c) {
  Type id = make(c, PULSEC_TK_NOMINAL, "indexed access", LIMIT + c->ir->count, PULSEC_INVALID_ID, 0);
  if (id)
    c->ir->indexed_slot[id] = c->ir->deferred[id] = true;
  return id;
}

static Type read_index(Context *c, Type base, Type key, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 64 || ++ir->visits > ir->visit_limit)
    return decline(c);
  /* Record<K,V>[K] preserves V even when K is still a rigid slot. */
  Mapping *mapping = ir->open_records[base];
  if (mapping && mapping->keys == key && key != PARAM && ir->kinds[key] == PULSEC_TK_TYPE_PARAM)
    return mapping->base;
  /* Homomorphic utilities retain the source key set. The result is a
     fresh projection, since optionality may have changed. */
  Type root = ir->mapped_from[base];
  if (root && ir->kinds[root] == PULSEC_TK_TYPE_PARAM && tagged(ir, key, KEY_TYPE) && ir->masks[key] == root)
    return symbolic_index(c);
  if (ir->indexed_fields[base] && is_string_literal_type(ir->kinds[key], ir->strings[key])) {
    Type fields = ir->indexed_fields[base];
    if (!property(ir, fields, ir->names[key]))
      return dictionary_item(ir, base);
    base = fields;
  }
  if (ir->kinds[base] == PULSEC_TK_UNION) {
    Type a = indexed_value(c, ir->elements[ir->a[base]], key, depth + 1);
    Type b = indexed_value(c, ir->elements[ir->a[base] + 1], key, depth + 1);
    return pair(c, a, b, false);
  }
  if (ir->kinds[key] == PULSEC_TK_UNION) {
    Type a = indexed_value(c, base, ir->elements[ir->a[key]], depth + 1);
    Type b = indexed_value(c, base, ir->elements[ir->a[key] + 1], depth + 1);
    return pair(c, a, b, false);
  }
  /* Preserve the owner of an open keyof. After substitution, reduce a
     literal intersection only when the other operand contains that key. */
  if (ir->kinds[key] == PULSEC_TK_INTERSECTION) {
    Type left = ir->elements[ir->a[key]], right = ir->elements[ir->a[key] + 1];
    if ((ir->indexed_slot[base] || (base != PARAM && ir->kinds[base] == PULSEC_TK_TYPE_PARAM)) &&
        ((tagged(ir, left, KEY_TYPE) && ir->masks[left] == base && right != ANY) ||
         (tagged(ir, right, KEY_TYPE) && ir->masks[right] == base && left != ANY)))
      return symbolic_index(c);
    if (ir->kinds[base] == PULSEC_TK_RECORD && ir->strings[left] && ir->strings[right]) {
      if (ir->kinds[left] == PULSEC_TK_LITERAL && assignable(ir, left, right))
        return indexed_value(c, base, left, depth + 1);
      if (ir->kinds[right] == PULSEC_TK_LITERAL && assignable(ir, right, left))
        return indexed_value(c, base, right, depth + 1);
    }
  }
  if (tagged(ir, key, KEY_TYPE) && ir->masks[key] == base && ir->kinds[base] == PULSEC_TK_TYPE_PARAM)
    return symbolic_index(c);
  if (ir->kinds[key] == PULSEC_TK_TYPE_PARAM && ir->b[key] < ir->count) {
    Type bound = ir->b[key];
    if (tagged(ir, bound, KEY_TYPE) && ir->masks[bound] == base)
      return symbolic_index(c);
    if (ir->kinds[base] == PULSEC_TK_RECORD && ir->b[base] == 1 &&
        ir->keys[ir->a[base]] == PULSEC_KEY_INDEX_STRING && (bound == STR || bound == NUMBER_TYPE))
      return project_bound(c, ir->props[ir->a[base]]);
    /* The union bounds a read, but cannot stand in for a particular
       key when checking a write or comparing two unrelated slots. */
    if (ir->kinds[base] == PULSEC_TK_RECORD &&
        (ir->kinds[bound] == PULSEC_TK_LITERAL || ir->kinds[bound] == PULSEC_TK_UNION))
      return project_bound(c, indexed_value(c, base, bound, depth + 1));
  }
  Type upper = ir->kinds[base] == PULSEC_TK_TYPE_PARAM ? ir->b[base] : ir->projected_bound[base];
  if (upper && upper < ir->count)
    return project_bound(c, indexed_value(c, upper, key, depth + 1));
  if (ir->kinds[key] == PULSEC_TK_LITERAL && ir->strings[key] && eq(ir->names[key], "size") &&
      (tagged(ir, base, BLOB) || tagged(ir, base, MAP) || tagged(ir, base, SET) ||
       tagged(ir, base, READONLY_MAP) || tagged(ir, base, READONLY_SET)))
    return NUMBER_TYPE;
  if (ir->kinds[key] == PULSEC_TK_LITERAL && ir->strings[key] && eq(ir->names[key], "includes") &&
      (base == STR || ir->kinds[base] == PULSEC_TK_ARRAY)) {
    Type args[] = {base == STR ? STR : ir->a[base], pair(c, NUMBER_TYPE, UNDEFINED, false)};
    Type method = callable(c, BOOLEAN, args, 2);
    if (method)
      ir->optional[method] = 1;
    return method;
  }
  if (ir->weak_key[base] && ir->kinds[key] == PULSEC_TK_LITERAL && ir->strings[key] && eq(ir->names[key], "has"))
    return callable(c, BOOLEAN, &ir->weak_key[base], 1);
  if ((tagged(ir, base, MAP) || tagged(ir, base, READONLY_MAP)) && ir->kinds[key] == PULSEC_TK_LITERAL && ir->strings[key] && eq(ir->names[key], "has")) {
    Type entries = (Type)ir->masks[base];
    if (ir->kinds[entries] == PULSEC_TK_TUPLE && ir->b[entries] == 2)
      return callable(c, BOOLEAN, ir->elements + ir->a[entries], 1);
  }
  if (tagged(ir, base, DOM_PARSER) && ir->kinds[key] == PULSEC_TK_LITERAL && ir->strings[key] &&
      eq(ir->names[key], "parseFromString")) {
    static const char *const media[] = {"application/xhtml+xml", "application/xml", "image/svg+xml", "text/html", "text/xml"};
    Type args[] = {STR, NEVER};
    for (unsigned i = 0; i < sizeof(media) / sizeof(media[0]); i++) {
      Token text = {.text = format(c->scratch, "'%s'", media[i])};
      Type item = literal_type(c, &text, NULL);
      args[1] = i ? pair(c, args[1], item, false) : item;
    }
    return callable(c, DOM_DOCUMENT, args, 2);
  }
  if (base && base == ir->template_strings) {
    if (key == NUMBER_TYPE)
      return STR;
    base = ir->elements[ir->a[base] + 1];
  }
  if (!c->project->lint && ir->kinds[base] == PULSEC_TK_INTERSECTION &&
      ir->kinds[key] == PULSEC_TK_LITERAL && ir->strings[key]) {
    Type owner = BAD;
    if (member_owner(ir, base, ir->names[key], &owner, 0) && owner)
      return indexed_value(c, owner, key, depth + 1);
  }
  if ((key == STR || (!c->project->lint && (key == NUMBER_TYPE ||
       (ir->kinds[key] == PULSEC_TK_LITERAL && ir->masks[key] == ir->masks[NUMBER_TYPE])))) &&
      ir->kinds[base] == PULSEC_TK_RECORD && ir->b[base] == 1 &&
      ir->keys[ir->a[base]] == PULSEC_KEY_INDEX_STRING)
    return ir->props[ir->a[base]];
  if (ir->kinds[base] == PULSEC_TK_RECORD && ir->kinds[key] == PULSEC_TK_NOMINAL) {
    const char *field = symbol_field(c, key);
    if (field)
      for (unsigned i = ir->a[base]; i < ir->a[base] + ir->b[base]; i++)
        if (eq(ir->key_names[i], field))
          return ir->prop_flags[i] & PULSEC_FLAG_OPTIONAL ? pair(c, ir->props[i], UNDEFINED, false) : ir->props[i];
  }
  if (!c->project->lint && ir->kinds[base] == PULSEC_TK_TUPLE &&
      ir->kinds[key] == PULSEC_TK_LITERAL && ir->strings[key] && eq(ir->names[key], "length")) {
    if (ir->rest[base])
      return NUMBER_TYPE;
    Token width = {.kind = NUMBER, .text = format(c->scratch, "%u", ir->b[base])};
    return scalar_literal(c, &width);
  }
  if (base == STR && (key == NUMBER_TYPE || (!c->project->lint && ir->kinds[key] == PULSEC_TK_LITERAL &&
                                              ir->masks[key] == ir->masks[NUMBER_TYPE])))
    return STR;
  if (key == NUMBER_TYPE && tagged(ir, base, ARRAY_LIKE))
    return (Type)ir->masks[base];
  if (ir->strings[key] && ir->kinds[key] == PULSEC_TK_LITERAL && eq(ir->names[key], "length") &&
      (base == STR || tagged(ir, base, ARRAY_LIKE) || ir->kinds[base] == PULSEC_TK_ARRAY ||
       returns(ir, base) || tagged(ir, base, FUNCTION_VALUE)))
    return NUMBER_TYPE;
  if (ir->kinds[base] == PULSEC_TK_ARRAY) {
    if (key == NUMBER_TYPE)
      return ir->a[base];
    if (ir->kinds[key] == PULSEC_TK_LITERAL && (ir->strings[key] || ir->masks[key] == ir->masks[NUMBER_TYPE])) {
      const char *digits = ir->names[key];
      if (*digits && (*digits != '0' || !digits[1]) && strlen(digits) <= 9 && !digits[strspn(digits, "0123456789")])
        return ir->a[base];
    }
  }
  if (ir->kinds[base] == PULSEC_TK_TUPLE && !ir->optional[base] &&
      ir->kinds[key] == PULSEC_TK_LITERAL && (ir->strings[key] || ir->masks[key] == ir->masks[NUMBER_TYPE])) {
    const char *digits = ir->names[key];
    if (*digits && (*digits != '0' || !digits[1]) && !digits[strspn(digits, "0123456789")]) {
      unsigned long index = strtoul(digits, NULL, 10);
      if (index < LIMIT && index + (unsigned)ir->rest[base] < ir->b[base])
        return ir->elements[ir->a[base] + index];
    }
    return decline(c);
  }
  if (key == NUMBER_TYPE && ir->kinds[base] == PULSEC_TK_TUPLE) {
    Type result = NEVER;
    for (unsigned i = 0; i < ir->b[base]; i++) {
      Type item = ir->elements[ir->a[base] + i];
      result = result == NEVER ? item : pair(c, result, item, false);
    }
    return result;
  }
  if (ir->kinds[key] == PULSEC_TK_LITERAL && ir->strings[key] && ir->kinds[base] == PULSEC_TK_RECORD) {
    for (unsigned i = ir->a[base]; i < ir->a[base] + ir->b[base]; i++)
      if (eq(ir->key_names[i], ir->names[key]) || ir->keys[i] == PULSEC_KEY_INDEX_STRING)
        return ir->prop_flags[i] & PULSEC_FLAG_OPTIONAL ? pair(c, ir->props[i], UNDEFINED, false) : ir->props[i];
  }
  return decline(c);
}

static bool array_constraint(IR *ir, Type type, unsigned depth) {
  if (!type || type >= ir->count || depth >= 32 || ++ir->visits > ir->visit_limit)
    return false;
  if (ir->kinds[type] == PULSEC_TK_UNION)
    return array_constraint(ir, ir->elements[ir->a[type]], depth + 1) &&
           array_constraint(ir, ir->elements[ir->a[type] + 1], depth + 1);
  return array_type(ir, type);
}

/* Homomorphic -readonly mappings preserve tuple positions. Instantiate
   the member alias in its own module, with just the indexed item as
   the argument. Never widen an open tuple to its constraint array. */
static Type map_elements(Context *c, Token *transform, Token *key, Type base, unsigned depth) {
  IR *ir = c->ir;
  if (!base || depth >= 32 || ++ir->visits > ir->visit_limit)
    return decline(c);
  if (ir->kinds[base] == PULSEC_TK_UNION) {
    Type a = map_elements(c, transform, key, ir->elements[ir->a[base]], depth + 1);
    Type b = map_elements(c, transform, key, ir->elements[ir->a[base] + 1], depth + 1);
    return pair(c, a, b, false);
  }
  bool open = ir->kinds[base] == PULSEC_TK_TYPE_PARAM;
  bool tuple = ir->kinds[base] == PULSEC_TK_TUPLE;
  if (!(open ? array_constraint(ir, ir->b[base], 0) : array_type(ir, base)) || ir->rest[base])
    return decline(c);
  unsigned count = tuple ? ir->b[base] : 1;
  Type items[64];
  if (!count || count > 64)
    return decline(c);
  for (unsigned i = 0; i < count; i++) {
    Type item = tuple ? ir->elements[ir->a[base] + i] : indexed_value(c, base, NUMBER_TYPE, 0);
    Context arg = *c;
    arg.scope = c->env;
    if (!item || !bind(&arg, key, item, true, false))
      return decline(c);
    items[i] = named_type(&arg, c->origin, transform, key, key->next);
    if (!items[i])
      return decline(c);
  }
  if (open) {
    Type id = make(c, PULSEC_TK_NOMINAL, "mapped array", LIMIT + ir->count, PULSEC_INVALID_ID, 0);
    if (id)
      ir->mapped_array[id] = ir->deferred[id] = true;
    return id;
  }
  if (!tuple)
    return container(c, 0, items[0]);
  if (count > LIMIT - ir->ne)
    return decline(c);
  unsigned start = ir->ne;
  memcpy(ir->elements + start, items, count * sizeof(Type));
  ir->ne += count;
  return make(c, PULSEC_TK_TUPLE, "tuple", start, count, count);
}

static Type mutable_projection(Context *c, Token *index) {
  Token *key = index->child, *base = key->next->next->next;
  Token *transform = index->next->next, *item = transform->next->next, *slot = item->next;
  if (!local_parameter(c, key) || !is(key->next, "in") || !is(key->next->next, "keyof") ||
      base->kind != WORD || more(base->next, NULL) || is(key, base->text) || !is(index->next, ":") ||
      transform->kind != WORD || is(transform, key->text) || is(transform, base->text) ||
      !is(transform->next, "<") || !is(item, base->text) || !is(slot, "[") ||
      !is(slot->child, key->text) || more(slot->child->next, NULL) || !is(slot->next, ">"))
    return decline(c);
  Token *tail = slot->next->next;
  if (more(tail, NULL) && (!is(tail, ";") || more(tail->next, NULL)))
    return decline(c);
  Binding *source = lookup(c, base->text, true);
  if (!source || !source->type_param)
    return decline(c);
  return map_elements(c, transform, key, source->type, 0);
}

static Type deferred_conditional(Context *c) {
  Type id = make(c, PULSEC_TK_NOMINAL, "conditional", LIMIT + c->ir->count, PULSEC_INVALID_ID, 0);
  if (id)
    c->ir->deferred[id] = true;
  return id;
}

/* Projection identities are local to the fully bound pair of operand IDs. */
static Type memo_projection(Context *c, Type base, Type key, unsigned depth, bool flat) {
  IndexMemo **table = flat ? c->ir->flat_arrays : c->ir->indices;
  IndexMemo **bucket = &table[(base * 31 + key) % 256];
  for (IndexMemo *it = *bucket; it; it = it->next)
    if (it->base == base && it->key == key)
      return it->value;
  Type result = flat ? deferred_conditional(c) : read_index(c, base, key, depth);
  if (result) {
    IndexMemo *entry = NEW(c->scratch, IndexMemo);
    *entry = (IndexMemo){base, key, result, *bucket};
    *bucket = entry;
  }
  return result;
}

static Type indexed_value(Context *c, Type base, Type key, unsigned depth) {
  return memo_projection(c, base, key, depth, false);
}

/* FlatArray<A, 0> already selects one element. Distribute before
   consuming depth, and never treat an unresolved slot as a scalar. */
static Type flat_element(Context *c, Type array, unsigned levels) {
  IR *ir = c->ir;
  if (!array || ++ir->visits > ir->visit_limit || c->depth >= 64)
    return decline(c);
  if (!levels || array == NEVER)
    return array;
  Context inner = *c;
  inner.depth++;
  if (ir->kinds[array] == PULSEC_TK_UNION) {
    Type left = flat_element(&inner, ir->elements[ir->a[array]], levels);
    Type right = flat_element(&inner, ir->elements[ir->a[array] + 1], levels);
    return left == NEVER ? right : right == NEVER ? left : pair(c, left, right, false);
  }
  if (ir->kinds[array] == PULSEC_TK_TYPE_PARAM)
    return deferred_conditional(c);
  if (ir->kinds[array] == PULSEC_TK_ARRAY || ir->kinds[array] == PULSEC_TK_TUPLE)
    return flat_element(&inner, indexed_value(c, array, NUMBER_TYPE, 0), levels - 1);
  return primitive_set(ir, array, 0) || ir->literals[array] ? array : decline(c);
}

static Type flat_array(Context *c, Token *args, Token *end) {
  Token *comma = type_delimiter(args, end, ",");
  if (comma == end || type_delimiter(comma->next, end, ",") != end)
    return decline(c);
  Type array = annotation(c, args, comma);
  Type depth = annotation(c, comma->next, end);
  IR *ir = c->ir;
  if (!array || !depth)
    return decline(c);
  if (ir->kinds[depth] == PULSEC_TK_TYPE_PARAM && ir->b[depth] == NUMBER_TYPE) {
    /* Array nodes are rebuilt during signature replay. Intern the open
       projection by its two rigid operands, never by their bounds. */
    Type item = ir->kinds[array] == PULSEC_TK_ARRAY ? ir->a[array] : BAD;
    if (item == PARAM || ir->kinds[item] != PULSEC_TK_TYPE_PARAM)
      return deferred_conditional(c);
    return memo_projection(c, item, depth, 0, true);
  }
  if (ir->kinds[depth] != PULSEC_TK_LITERAL || ir->masks[depth] != ir->masks[NUMBER_TYPE] ||
      ir->names[depth][0] == '-')
    return decline(c);
  unsigned levels = (unsigned)strtoul(ir->names[depth], NULL, 10);
  return levels <= 20 ? flat_element(c, array, levels + 1) : decline(c);
}

static Type filter_members(Context *c, Type base, Type filter, bool keep, unsigned depth) {
  IR *ir = c->ir;
  base = force_instance(c, base);
  filter = force_instance(c, filter);
  if (!base || !filter || depth >= 64 || ++ir->visits > ir->visit_limit)
    return decline(c);
  if (ir->kinds[base] == PULSEC_TK_UNION) {
    Type a = filter_members(c, ir->elements[ir->a[base]], filter, keep, depth + 1);
    Type b = filter_members(c, ir->elements[ir->a[base] + 1], filter, keep, depth + 1);
    return a == NEVER ? b : b == NEVER ? a : pair(c, a, b, false);
  }
  if (tagged(ir, base, KEY_TYPE) && keep && (filter == STR || filter == NUMBER_TYPE)) {
    Type result = deferred_conditional(c);
    if (result)
      ir->projected_bound[result] = filter;
    return result;
  }
  if (ir->deferred[base] || ir->deferred[filter] || ir->kinds[base] == PULSEC_TK_TYPE_PARAM ||
      ir->kinds[filter] == PULSEC_TK_TYPE_PARAM)
    return deferred_conditional(c);
  if (base == ANY || base == UNKNOWN)
    return decline(c);
  bool matches = assignable(ir, base, filter);
  if (!matches) {
    bool *seen = alloc_zero(c->scratch, ir->count * sizeof(bool));
    if (unresolved_member(ir, base, seen, 0) || unresolved_member(ir, filter, seen, 0))
      return decline(c);
  }
  return matches == keep ? base : NEVER;
}

static Type utility_type(Context *c, Token *name, Token *arg, Token *tail) {
  IR *ir = c->ir;
  Token *comma = type_delimiter(arg, tail, ",");
  Context operand = *c;
  operand.projections++;
  Type base = annotation(&operand, arg, comma);
  if (!base)
    return decline(c);
  if (is(name, "Exclude") || is(name, "Extract")) {
    if (comma == tail)
      return decline(c);
    return filter_members(c, base, annotation(c, comma->next, tail), is(name, "Extract"), 0);
  }
  if (comma != tail)
    return decline(c);
  if (is(name, "NonNullable")) {
    Type upper = ir->projected_bound[base];
    Type filtered = filter_members(c, upper ? upper : base, pair(c, NULL_TYPE, UNDEFINED, false), false, 0);
    return upper ? project_bound(c, filtered) : filtered;
  }
  if (is(name, "NoInfer"))
    return base;
  if (is(name, "Awaited")) {
    Type result = awaited(c, base, 0);
    if (!result || ir->kinds[result] == PULSEC_TK_TYPE_PARAM ||
        (ir->kinds[result] == PULSEC_TK_RECORD && property(ir, result, "then")))
      return decline(c);
    return result;
  }
  bool ctor = is(name, "ConstructorParameters") || is(name, "InstanceType");
  if (!ctor && ir->kinds[base] == PULSEC_TK_TYPE_PARAM && ir->b[base] < ir->count) {
    Type constraint = ir->b[base];
    if (!returns(ir, constraint) || ir->constructor[constraint])
      return decline(c);
    /* A subtype may have fewer parameters or a narrower return type.
       Re-evaluate the utility when substituting concrete arguments. */
    Type result = deferred_conditional(c);
    if (result && is(name, "Parameters"))
      ir->parameter_tuple[result] = true;
    return result;
  }
  if (!returns(ir, base) || ir->constructor[base] != ctor || ir->overload[base] || ir->generic[base])
    return decline(c);
  if (is(name, "ReturnType") || is(name, "InstanceType"))
    return returns(ir, base);
  if (ir->optional[base] || ir->rest[base])
    return decline(c);
  return make(c, PULSEC_TK_TUPLE, "tuple", ir->a[base], ir->b[base], ir->b[base]);
}

typedef struct FunctionSlots {
  Module *owner;
  Binding *env;
  Token *start, *stop, *result_end;
  TypeParamEnv params;
} FunctionSlots;

static Type then_callback_slot(IR *ir, Type arg, Type input) {
  Type callback = without_undefined(ir, arg);
  Type output = returns(ir, callback);
  if (!output || ir->b[callback] != 1 || ir->rest[callback] || ir->optional[callback] ||
      ir->elements[ir->a[callback]] != input || ir->kinds[output] != PULSEC_TK_UNION)
    return BAD;
  Type slot = ir->elements[ir->a[output]];
  Type wrapped = ir->elements[ir->a[output] + 1];
  return tagged(ir, wrapped, PROMISE_LIKE) && ir->masks[wrapped] == slot ? slot : BAD;
}

/* Preserve both independent method slots through a call to Promise.then.
   The enclosing method still checks its declared return type. */
static Type forward_then(Context *c, Type promise, Token *args) {
  IR *ir = c->ir;
  Type slots[2];
  Token *arg = args->child;
  for (unsigned i = 0; i < 2; i++) {
    Token *comma = find(arg, NULL, ",");
    if (arg->kind != WORD || arg->next != comma || !!more(comma, NULL) != (i == 0))
      return decline(c);
    Type value = expression(c, arg, comma);
    slots[i] = then_callback_slot(ir, value, i ? UNKNOWN : (Type)ir->masks[promise]);
    if (!slots[i] || ir->kinds[slots[i]] != PULSEC_TK_TYPE_PARAM)
      return decline(c);
    arg = comma->next;
  }
  return container(c, PROMISE, pair(c, slots[0], slots[1], false));
}

/* Match the two independent callback results of PromiseLike.then.
   Compare the substituted payload, never just the method name or arity. */
static bool implements_then(IR *ir, Type fn, Type payload) {
  FunctionSlots *slots = ir->slots[fn];
  if (!slots || slots->params.count != 2 || ir->b[fn] != 2 || ir->optional[fn] != 2 || ir->rest[fn])
    return false;
  Type ret = returns(ir, fn);
  if (!tagged(ir, ret, PROMISE_LIKE))
    return false;
  Type union_id = (Type)ir->masks[ret];
  if (ir->kinds[union_id] != PULSEC_TK_UNION)
    return false;
  for (unsigned i = 0; i < 2; i++) {
    Type slot = slots->params.ids[i];
    Type arg = ir->elements[ir->a[fn] + i];
    if (ir->b[slot] != PULSEC_INVALID_ID || ir->elements[ir->a[union_id] + i] != slot ||
        then_callback_slot(ir, arg, i ? UNKNOWN : payload) != slot)
      return false;
  }
  return true;
}

static FunctionSlots *function_slots(Context *local, Token *start, Token *stop) {
  unsigned n = param_count(start, stop);
  if (!n)
    return NULL;
  FunctionSlots *slots = NEW(local->scratch, FunctionSlots);
  *slots = (FunctionSlots){local->origin, local->env, start, stop, signature_end(stop->next->next, NULL),
                           {alloc_zero(local->scratch, n * sizeof(Type)), n}};
  return bind_types(local, start, stop, slots->params, true, CONST_PARAM) ? slots : NULL;
}

static Type generic_signature(Context *c, Token *start, Token *end, bool method, bool signature) {
  Token *stop = type_delimiter(start->next, end, ">");
  Token *params = stop->next;
  if (!is(stop, ">") || !is(params, "(") || !is(params->next, method ? ":" : "=>") ||
      !more(params->next->next, end))
    return decline(c);
  Context local = *c;
  FunctionSlots *slots = function_slots(&local, start->next, stop);
  if (!slots)
    return decline(c);
  slots->result_end = end;
  Type fn = function(&local, params, params->next->next, end, false, signature);
  if (!fn)
    return decline(c);
  c->ir->slots[fn] = slots;
  c->ir->generic[fn] = start->next;
  return fn;
}

/* A method's local type parameters are fresh in each declaration. Replay
   the implementation signature with the interface's rigid slots, then
   check the entire record, including every non-generic obligation. */
static bool implements_method(Context *c, Type value, Type expected, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 32 || ++ir->visits > ir->visit_limit)
    return false;
  if (ir->kinds[expected] == PULSEC_TK_INTERSECTION)
    return implements_method(c, value, ir->elements[ir->a[expected]], depth + 1) &&
           implements_method(c, value, ir->elements[ir->a[expected] + 1], depth + 1);
  FunctionSlots *src = ir->slots[value], *dst = ir->slots[expected];
  if (!src || !dst || src->params.count != dst->params.count || ir->narrowed[value] || ir->narrowed[expected] ||
      ir->assertion[value] || ir->assertion[expected] || ir->rest[value] || ir->rest[expected] ||
      ir->optional[value] != ir->optional[expected] || ir->b[value] != ir->b[expected])
    return false;
  for (unsigned j = 0; j < src->params.count; j++)
    if (ir->modifier[src->params.ids[j]] != ir->modifier[dst->params.ids[j]])
      return false;
  Context local = *c;
  local.origin = src->owner;
  local.scope = local.env = src->env;
  local.guard++;
  Token *params = src->stop->next;
  if (!is(params, "(") || !is(params->next, ":") ||
      !bind_types(&local, src->start, src->stop, dst->params, false, CONST_PARAM))
    return false;
  Type aligned = function(&local, params, params->next->next, src->result_end, false, true);
  return aligned && assignable(ir, aligned, expected);
}

static bool implements_record(Context *c, Type members, Type contract) {
  IR *ir = c->ir;
  if (assignable(ir, members, contract))
    return true;
  if (ir->kinds[members] != PULSEC_TK_RECORD || ir->incomplete[members] || ir->incomplete[contract])
    return false;
  Field *fields = NULL;
  bool aligned = false;
  for (unsigned i = ir->a[members]; i < ir->a[members] + ir->b[members]; i++) {
    if (ir->keys[i] == PULSEC_KEY_INDEX_STRING)
      return false;
    Type value = ir->props[i];
    if (ir->slots[value]) {
      Type expected = property(ir, contract, ir->key_names[i]);
      if (expected && !assignable(ir, value, expected)) {
        if (!implements_method(c, value, expected, 0))
          return false;
        /* All signatures are proved. Preserve the original member's
           flags for the final whole-record comparison. */
        value = expected;
        aligned = true;
      }
    }
    Field *field = NEW(c->scratch, Field);
    *field = (Field){ir->key_names[i], value, ir->prop_flags[i], fields};
    fields = field;
  }
  return aligned && assignable(ir, fields_record(c, fields, ir->names[members]), contract);
}

#include "inference.h"

/* Re-evaluate a contextual function type in the declaration's scope.
   Unsolved parameters may occur in the result, never in a consumed input. */
static Type callback_context(Context *c, const FunctionSlots *slots, TypeParamEnv actual, Token *formal) {
  Context local = *c;
  local.origin = slots->owner;
  local.env = local.scope = slots->env;
  Token *p = slots->start;
  for (unsigned i = 0; i < actual.count; i++) {
    Token *name = is(p, "const") ? p->next : p;
    Type id = actual.ids[i] ? actual.ids[i] : slots->params.ids[i];
    Binding *b = bind(&local, name, id, true, false);
    if (!b)
      return decline(c);
    b->type_param = true;
    p = type_delimiter(p, slots->stop, ",")->next;
  }
  if (!is(formal->next, ":"))
    return decline(c);
  return annotation(&local, formal->next->next, type_delimiter(formal, NULL, ","));
}

/* A callback can consume earlier inferences and supply a result slot.
   Only expression bodies with unannotated identifier parameters qualify. */
static Type infer_callback(Context *c, const FunctionSlots *slots, TypeParamEnv actual,
                           Type expected, Token *first, Token *end) {
  IR *ir = c->ir;
  if (!returns(ir, expected) || ir->optional[expected] || ir->rest[expected] ||
      is(first->next->next, "{") || c->usage)
    return decline(c);
  Context local = *c;
  local.scope = local.env;
  Type args[32];
  unsigned count = 0;
  bool grouped = is(first, "(");
  for (Token *p = grouped ? first->child : first; more(p, NULL);) {
    if (count >= ir->b[expected] || count == 32 || p->kind != WORD)
      return decline(c);
    Type type = ir->elements[ir->a[expected] + count];
    /* A caller's own generic argument is a valid candidate. Reject
       only unsolved slots of this signature or an opaque projection. */
    for (unsigned i = 0; i < actual.count; i++)
      if (!actual.ids[i] && positions(ir, type, slots->params.ids[i], INPUT, alloc_zero(c->scratch, ir->count), 0))
        return decline(c);
    if (!type || ir->incomplete[type] || ir->deferred[type] || !bind(&local, p, type, false, false))
      return decline(c);
    args[count++] = type;
    if (!grouped || !more(p->next, NULL))
      break;
    if (!is(p->next, ","))
      return decline(c);
    p = p->next->next;
  }
  Type value = expression(&local, first->next->next, end);
  if (!infer_value(c, slots, actual, returns(ir, expected), value))
    return decline(c);
  return callable(c, value, args, count);
}

static Token *contextual_method(Context *c, Token *params, Type fn, bool async) {
  IR *ir = c->ir;
  if (c->usage || !returns(ir, fn) || ir->rest[fn] || ir->generic[fn] || ir->constructor[fn] || ir->overload[fn])
    return NULL;
  Context inner = *c;
  inner.scope = c->env;
  inner.in_function = true;
  inner.globals = c->in_function ? c->globals : c->env;
  inner.async = async;
  inner.generator = inner.loop = inner.in_switch = false;
  inner.inferred = NULL;
  inner.failed_return = inner.saw_return = NULL;
  bool arrow = is(params->next, "=>");
  inner.self = arrow ? c->self : c->context_object ? c->result : BAD;
  inner.context_object = NULL;
  inner.result = returns(ir, fn);
  if (async) {
    if (!tagged(ir, inner.result, PROMISE) || ir->narrowed[fn])
      return NULL;
    inner.result = (Type)ir->masks[inner.result];
    if (inner.result == VOID || thenable(ir, inner.result, 0))
      return NULL;
  }
  unsigned count = 0;
  for (Token *p = params->child; more(p, NULL);) {
    bool optional = is(p->next, "?");
    Token *comma = optional ? p->next->next : p->next;
    if (count >= ir->b[fn] || p->kind != WORD || is(p, "this") ||
        optional != (count >= ir->b[fn] - ir->optional[fn]) ||
        (more(comma, NULL) && !is(comma, ",")) ||
        !bind(&inner, p, ir->elements[ir->a[fn] + count++], false, false))
      return NULL;
    p = comma->next;
  }
  Token *body = arrow ? params->next->next : signature_end(params->next, NULL);
  if (!is(body, "{") || (ir->narrowed[fn] && count != ir->b[fn]) || (more(body->next, NULL) && !is(body->next, ",")))
    return NULL;
  if (ir->narrowed[fn]) {
    Token *subject = params->next->next;
    if (!is(params->next, ":") || !is(subject, params->child->text) || !is(subject->next, "is") ||
        annotation(c, subject->next->next, body) != ir->narrowed[fn])
      return NULL;
  } else if (!arrow && params->next != body)
    return NULL;
  inner.function_body = body->child;
  bool allows_void = inner.result == VOID || (arrow && ir->kinds[inner.result] == PULSEC_TK_UNION &&
      (ir->elements[ir->a[inner.result]] == VOID || ir->elements[ir->a[inner.result] + 1] == VOID));
  if (!statements(&inner, body->child, NULL) && !allows_void)
    return NULL;
  return body;
}

/* For a direct explicit slot, the context supplies every method parameter
   type. Check each body, including its return paths, before using the type. */
static Type method_argument(Context *c, Token *object, Type target) {
  IR *ir = c->ir;
  Field *fields = NULL;
  if (c->usage || ir->kinds[target] != PULSEC_TK_RECORD)
    return decline(c);
  for (Token *key = object->child; more(key, NULL);) {
    Type fn = property(ir, target, key->text);
    Token *params = key->next;
    if (key->kind != WORD || !is(params, "("))
      return decline(c);
    for (Field *f = fields; f; f = f->next)
      if (eq(f->key, key->text))
        return decline(c);
    Token *body = contextual_method(c, params, fn, false);
    if (!body)
      return decline(c);
    Field *field = NEW(c->scratch, Field);
    *field = (Field){key->text, fn, 0, fields};
    fields = field;
    key = body->next->next;
  }
  for (unsigned i = ir->a[target]; i < ir->a[target] + ir->b[target]; i++) {
    Field *f = fields;
    while (f && !eq(f->key, ir->key_names[i]))
      f = f->next;
    if (!f || ir->prop_flags[i] & PULSEC_FLAG_OPTIONAL)
      return decline(c);
  }
  return target;
}

/* Omit is not invertible. Only an explicit argument or the enclosing
   return annotation supplies T. ThisType contributes no argument fields. */
static Type contextual_omit(Context *c, const FunctionSlots *slots, TypeParamEnv actual, Token *object) {
  Token *param = slots->stop->next->child;
  Token *omit = param->next->next, *slot = omit->next->next;
  Token *key = slot->next->next, *marker = key->next->next->next;
  if (!is(param->next, ":") || !is(omit, "Omit") || !is(omit->next, "<") ||
      !is(slot, slots->start->text) || !is(slot->next, ",") || key->kind != STRING ||
      !is(key->next, ">") || !is(key->next->next, "&") || !is(marker, "ThisType") ||
      !is(marker->next, "<") || !is(marker->next->next, slot->text) ||
      !is(marker->next->next->next, ">") || more(marker->next->next->next->next, NULL) ||
      type_owner(slots->owner, omit) || type_owner(slots->owner, marker))
    return decline(c);
  Context local = *c;
  local.origin = slots->owner;
  local.env = slots->env;
  Type target = actual.ids[0];
  if (c->ir->kinds[target] != PULSEC_TK_RECORD || lookup(&local, "Omit", true) ||
      lookup(&local, "ThisType", true) || !bind_types(&local, slots->start, slots->stop, actual, false, CONST_PARAM))
    return decline(c);
  Type input = annotation(&local, omit, key->next->next);
  if (c->ir->kinds[input] != PULSEC_TK_RECORD)
    return decline(c);
  Context argument = *c;
  argument.result = target;
  argument.context_object = object;
  Type value = expression(&argument, object, object->next);
  return argument_fits(c->ir, object, value, input) ? target : decline(c);
}

static Type infer_slots(Context *c, Type fn, Token *args, const FunctionSlots *slots, Token *explicit, Token *close) {
  IR *ir = c->ir;
  if (ir->assertion[fn])
    return decline(c);
  TypeParamEnv actual = {alloc_zero(c->scratch, slots->params.count * sizeof(Type)), slots->params.count};
  Type values[32] = {0};
  Token *sites[32];
  bool callbacks[32] = {0};
  Token *contextual[32] = {0};
  unsigned count = 0;
  Token *params = slots->stop->next;
  if (ir->rest[fn] && !ir->b[fn])
    return decline(c);
  unsigned fixed = ir->b[fn] - (ir->rest[fn] ? 1 : 0);
  Type tail = ir->rest[fn] ? ir->elements[ir->a[fn] + fixed] : BAD;
  bool pack = tail && ir->kinds[tail] == PULSEC_TK_TYPE_PARAM;
  if ((tail && !pack && ir->kinds[tail] != PULSEC_TK_ARRAY) || (!is(params->next, ":") && !is(params->next, "=>")) || (close && explicit == close))
    return decline(c);
  for (Token *p = explicit; more(p, close);) {
    Token *comma = type_delimiter(p, close, ",");
    if (count == actual.count || !(actual.ids[count++] = annotation(c, p, comma)))
      return decline(c);
    p = comma == close ? close : comma->next;
  }
  if (actual.count == 1 && ir->b[fn] == 1 && returns(ir, fn) == slots->params.ids[0] &&
      is(params->child->next->next, "Omit") && is(args->child, "{") && !more(args->child->next, NULL) &&
      (close || args == c->return_call)) {
    if (!close)
      actual.ids[0] = c->result;
    return contextual_omit(c, slots, actual, args->child);
  }
  count = 0;
  Token *formal = params->child;
  for (Token *p = args->child; more(p, NULL);) {
    if ((!tail && count >= fixed) || count == 32 || is(p, "..."))
      return decline(c);
    Token *comma = find(p, NULL, ",");
    Type expected = count < fixed ? ir->elements[ir->a[fn] + count] : pack ? tail : ir->a[tail];
    Token *next = type_delimiter(formal, NULL, ",");
    sites[count] = p;
    bool suppress = more(find(formal, next, "NoInfer"), next);
    Token *parameter = formal;
    if (count < fixed)
      formal = next->next;
    Token *shape = parameter->next->next;
    if (count < fixed && is(p, "[") && p->next == comma && is(shape, "[") && shape->next == next &&
        is(shape->child, "...") && !more(shape->child->next->next, NULL) &&
        ir->kinds[expected] == PULSEC_TK_TYPE_PARAM) {
      values[count] = tuple_argument(c, p);
      if (!close && !suppress && !infer_value(c, slots, actual, expected, values[count]))
        return decline(c);
    } else if (close && is(p, "(") && is(p->next, "=>") && is(p->next->next, "{") && p->next->next->next == comma)
      callbacks[count] = true;
    else if (close && is(p, "{") && p->next == comma && is(p->child->next, "(") &&
        actual.count == 1 && expected == slots->params.ids[0])
      values[count] = method_argument(c, p, actual.ids[0]);
    else if (!close && !suppress && count < fixed && is(p->next, "=>"))
      contextual[count] = parameter;
    else {
      if (!close && ir->modifier[expected] == CONST_PARAM && p->kind == STRING && p->next == comma)
        values[count] = literal_type(c, p, NULL);
      else if (!close && ir->modifier[expected] == CONST_PARAM && p->next == comma &&
               (p->kind == NUMBER || is(p, "true") || is(p, "false")))
        values[count] = scalar_literal(c, p);
      else if (!close && ir->modifier[expected] == CONST_PARAM && (is(p, "{") || is(p, "[")))
        return decline(c);
      else {
        Context argument = *c;
        Type result = returns(ir, fn);
        if (args == c->return_call && is(p, "{") && p->next == comma && actual.count == 1 &&
            expected == slots->params.ids[0] && ir->mapped_from[result] == expected && eq(ir->names[result], "Readonly"))
          argument.context_object = p;
        values[count] = expression(&argument, p, comma);
      }
      if (!close && !suppress && !(pack && count >= fixed) && !infer_value(c, slots, actual, expected, values[count]))
        return decline(c);
    }
    count++;
    p = comma->next;
  }
  Context local = *c;
  local.origin = slots->owner;
  local.env = slots->env;
  if (pack && !close && (count < fixed ||
      !infer_value(c, slots, actual, tail, argument_tuple(c, values + fixed, count - fixed))))
    return decline(c);
  for (unsigned i = 0; i < count; i++) {
    if (!contextual[i])
      continue;
    Type expected = callback_context(c, slots, actual, contextual[i]);
    values[i] = infer_callback(c, slots, actual, expected, sites[i], find(sites[i], NULL, ","));
    if (!values[i])
      return decline(c);
  }
  if (count + ir->optional[fn] < ir->b[fn] || !bind_types(&local, slots->start, slots->stop, actual, false, CONST_PARAM))
    return decline(c);
  Type concrete = instantiate_method(&local, fn, slots->start, params, slots->result_end, actual);
  if (!concrete || ir->b[concrete] != ir->b[fn] || ir->narrowed[concrete])
    return decline(c);
  if (tail && count <= fixed) {
    Type rest = ir->elements[ir->a[concrete] + fixed];
    if (ir->kinds[rest] != PULSEC_TK_ARRAY && (ir->kinds[rest] != PULSEC_TK_TUPLE || ir->b[rest]))
      return decline(c);
  }
  for (unsigned i = 0; i < count; i++) {
    Type expected = ir->elements[ir->a[concrete] + (i < fixed ? i : fixed)];
    if (i >= fixed) {
      if (ir->kinds[expected] == PULSEC_TK_ARRAY)
        expected = ir->a[expected];
      else if (ir->kinds[expected] == PULSEC_TK_TUPLE && !ir->rest[expected] && ir->b[expected] == count - fixed)
        expected = ir->elements[ir->a[expected] + i - fixed];
      else
        return decline(c);
    }
    if (callbacks[i]) {
      if (!contextual_method(c, sites[i], expected, false))
        return decline(c);
    } else if (!argument_fits(ir, sites[i], values[i], expected))
      return decline(c);
  }
  return returns(ir, concrete);
}

/* Unknown cannot extend a union made entirely of object shapes. */
static bool object_guard(IR *ir, Type type, unsigned depth) {
  if (depth >= 48 || ++ir->visits > ir->visit_limit)
    return false;
  if (ir->kinds[type] == PULSEC_TK_UNION)
    return object_guard(ir, ir->elements[ir->a[type]], depth + 1) &&
           object_guard(ir, ir->elements[ir->a[type] + 1], depth + 1);
  return ir->kinds[type] == PULSEC_TK_RECORD || ir->kinds[type] == PULSEC_TK_ARRAY;
}

static Token *conditional_colon(Token *, Token *);

/* A constant left operand tests the entire right side. An open slot
   must be replayed after substitution, even if its constraint is known. */
static Type constant_conditional(Context *c, Token *name, Token *end) {
  Token *bound = name->next->next;
  Token *question = type_delimiter(bound, end, "?");
  Binding *slot = lookup(c, bound->text, true);
  if (!slot || !slot->type_param || !more(question, end) || question != bound->next)
    return decline(c);
  Token *colon = conditional_colon(question->next, end);
  if (!colon || question->next == colon || !more(colon->next, end))
    return decline(c);
  Type test = annotation(c, bound, question);
  IR *ir = c->ir;
  if (!test)
    return decline(c);
  if (ir->kinds[test] == PULSEC_TK_TYPE_PARAM || ir->projected_bound[test] || ir->deferred[test]) {
    if (!annotation(c, question->next, colon) || !annotation(c, colon->next, end))
      return decline(c);
    return deferred_conditional(c);
  }
  Type subject = is(name, "unknown") ? UNKNOWN : is(name, "undefined") ? UNDEFINED : NULL_TYPE;
  if (test == UNKNOWN || test == ANY || assignable(ir, subject, test))
    return annotation(c, question->next, colon);
  if (primitive_set(ir, test, 0) || ir->kinds[test] == PULSEC_TK_LITERAL ||
      ir->kinds[test] == PULSEC_TK_FUNCTION || ir->kinds[test] == PULSEC_TK_RECORD ||
      ir->kinds[test] == PULSEC_TK_ARRAY || ir->kinds[test] == PULSEC_TK_TUPLE)
    return annotation(c, colon->next, end);
  return decline(c);
}

/* Validate a local alias pattern with fresh formal slots. The inner
   callable guard makes ReturnType legal only in its true arm. No
   concrete match is inferred from the alias's structural expansion. */
static Type inferred_callable(Context *c, Token *name, Token *pattern, Token *question, Token *end) {
  IR *ir = c->ir;
  Token *decl = type_declaration(c->origin, pattern);
  if (!is(decl, "type") || !is(decl->next->next, "<") || !more(question, end) || is(pattern, name->text))
    return decline(c);
  Token *start = decl->next->next->next, *stop = type_delimiter(start, NULL, ">");
  unsigned count = param_count(start, stop);
  if (!count || count > 32 || !is(stop, ">") || !is(stop->next, "="))
    return decline(c);
  Type ids[32] = {0};
  Context formal = *c, local = *c;
  formal.scope = formal.env = NULL;
  local.scope = local.env;
  if (!bind_types(&formal, start, stop, (TypeParamEnv){ids, count}, true, 0))
    return decline(c);
  Token *arg = pattern->next->next, *close = type_delimiter(arg, question, ">");
  if (!is(close, ">") || close->next != question)
    return decline(c);
  for (unsigned i = 0; i < count; i++) {
    Token *comma = type_delimiter(arg, close, ","), *key = arg->next;
    if (!is(arg, "infer") || !local_parameter(c, key) || is(key, name->text) || is(key, pattern->text))
      return decline(c);
    if (key->next != comma) {
      if (!is(key->next, "extends"))
        return decline(c);
      Type bound = annotation(c, key->next->next, comma);
      if (!bound || !satisfies_bound(ir, bound, ir->b[ids[i]]))
        return decline(c);
      ir->b[ids[i]] = bound;
    }
    Binding *slot = bind(&local, key, ids[i], true, false);
    if (!slot)
      return decline(c);
    slot->type_param = true;
    arg = comma == close ? close : comma->next;
  }
  if (arg != close || !annotation(&formal, stop->next->next, statement_end(decl, NULL)))
    return decline(c);
  Token *inner = question->next;
  if (!is(inner, name->text) || !is(inner->next, "extends") || !is(inner->next->next, "("))
    return decline(c);
  Token *params = inner->next->next, *split = type_delimiter(params, end, "?");
  if (!is(params->next, "=>") || !more(split, end) || !returns(ir, annotation(&local, params, split)))
    return decline(c);
  Token *at = split->next;
  if (!builtin_name(&local, at, "Awaited") || !take_token(&at, "Awaited") || !take_token(&at, "<") ||
      !builtin_name(&local, at, "ReturnType") || !take_token(&at, "ReturnType") || !take_token(&at, "<") ||
      !take_token(&at, name->text) || !take_token(&at, ">") || !take_token(&at, ">") ||
      !take_token(&at, ":") || !take_token(&at, name->text) || !take_token(&at, ":") ||
      !take_token(&at, "never") || more(at, end))
    return decline(c);
  return deferred_conditional(c);
}

/* The callable test narrows exactly one property. Validate the key on
   every member of the outer guard before deferring an open result. */
static Type guarded_return(Context *c, Token *name, Type input, Token *question, Token *end) {
  Token *at = question->next;
  Type guard = annotation(c, name->next->next, question);
  if (!guard || !take_token(&at, name->text) || !is(at, "["))
    return decline(c);
  Token *key = at->child;
  Type index = key->kind == STRING ? literal_type(c, key, NULL) : BAD;
  if (!index || more(key->next, NULL) || !indexed_value(c, guard, index, 0))
    return decline(c);
  at = at->next;
  if (!take_token(&at, "extends") || !is(at, "("))
    return decline(c);
  Token *args = at->child;
  if (!take_token(&args, "...") || args->kind != WORD || is(args, "this"))
    return decline(c);
  args = args->next;
  at = at->next;
  if (!take_token(&args, ":") || !take_token(&args, "any") || more(args, NULL) ||
      !take_token(&at, "=>") || !take_token(&at, "any") || !take_token(&at, "?") ||
      !builtin_name(c, at, "ReturnType") || !take_token(&at, "ReturnType") || !take_token(&at, "<"))
    return decline(c);
  for (unsigned i = 0; i < 2; i++) {
    if (!take_token(&at, name->text) || !is(at, "[") || !is(at->child, key->text) || more(at->child->next, NULL))
      return decline(c);
    at = at->next;
    if ((!i && !take_token(&at, ">")) || !take_token(&at, ":"))
      return decline(c);
  }
  if (!take_token(&at, "undefined") || more(at, end))
    return decline(c);
  IR *ir = c->ir;
  if (ir->kinds[input] == PULSEC_TK_TYPE_PARAM)
    return deferred_conditional(c);
  if (ir->kinds[guard] != PULSEC_TK_RECORD || ir->b[guard] != 1 ||
      ir->props[ir->a[guard]] != UNKNOWN || (ir->prop_flags[ir->a[guard]] & PULSEC_FLAG_OPTIONAL) ||
      ir->keys[ir->a[guard]] == PULSEC_KEY_INDEX_STRING || ir->kinds[input] != PULSEC_TK_RECORD ||
      !assignable(ir, input, guard))
    return decline(c);
  Type field = indexed_value(c, input, index, 0);
  if (returns(ir, field) && !ir->constructor[field] && !ir->generic[field] && !ir->overload[field])
    return returns(ir, field);
  if (primitive_set(ir, field, 0) || ir->kinds[field] == PULSEC_TK_LITERAL)
    return field;
  return decline(c);
}

#include "conditional.h"

/* A negative subtype result is decisive only for fully represented fields.
   Optional reads, index signatures and callable variance need separate rules. */
static bool data_record(IR *ir, Type id, unsigned depth) {
  if (ir->kinds[id] != PULSEC_TK_RECORD || ir->incomplete[id] || ir->mapped_from[id] ||
      !ir->b[id] || depth >= 32 || ++ir->visits > ir->visit_limit)
    return false;
  for (unsigned i = ir->a[id]; i < ir->a[id] + ir->b[id]; i++) {
    Type field = ir->props[i];
    if ((ir->prop_flags[i] & PULSEC_FLAG_OPTIONAL) || ir->keys[i] == PULSEC_KEY_INDEX_STRING ||
        (!primitive_set(ir, field, 0) && !ir->literals[field] && field != UNKNOWN && !data_record(ir, field, depth + 1)))
      return false;
  }
  return true;
}

/* Reject top types and unresolved guards, including inside unions. */
static bool proper_guard(IR *ir, Type test, unsigned depth) {
  if (!test || depth >= 48 || ++ir->visits > ir->visit_limit)
    return false;
  if (ir->kinds[test] == PULSEC_TK_UNION)
    return proper_guard(ir, ir->elements[ir->a[test]], depth + 1) &&
           proper_guard(ir, ir->elements[ir->a[test] + 1], depth + 1);
  return primitive_set(ir, test, 0) || ir->kinds[test] == PULSEC_TK_LITERAL ||
         ir->kinds[test] == PULSEC_TK_RECORD || ir->kinds[test] == PULSEC_TK_ARRAY;
}

/* Only a naked parameter distributes. Validate both arms while open,
   then lower each concrete arm with a fresh lexical binding. */
static Type conditional_value(Context *c, Token *name, Type input, Token *end, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 48 || ++ir->visits > ir->visit_limit || !input || input == PARAM)
    return decline(c);
  if (input == NEVER)
    return NEVER;
  if (ir->kinds[input] == PULSEC_TK_UNION) {
    Type a = conditional_value(c, name, ir->elements[ir->a[input]], end, depth + 1);
    Type b = conditional_value(c, name, ir->elements[ir->a[input] + 1], end, depth + 1);
    return a == NEVER ? b : b == NEVER ? a : pair(c, a, b, false);
  }
  Context local = *c;
  local.scope = c->env;
  Binding *slot = bind(&local, name, input, true, false);
  if (!slot)
    return decline(c);
  slot->type_param = true;
  Token *bound = name->next->next, *question = type_delimiter(bound, end, "?");
  if (!more(question, end))
    return decline(c);
  if (input == ANY) {
    /* A proper subtype guard leaves both outcomes possible for any.
       Evaluate both arms with the distributed binding in scope. */
    Token *colon = conditional_colon(question->next, end);
    if (!more(colon, end) || !proper_guard(ir, annotation(&local, bound, question), 0))
      return decline(c);
    Type yes = annotation(&local, question->next, colon), no = annotation(&local, colon->next, end);
    if (!yes || !no || yes == ANY || no == ANY)
      return decline(c);
    return yes == NEVER ? no : no == NEVER ? yes : pair(c, yes, no, false);
  }
  if (bound->kind == TEMPLATE && bound->parts && bound->next == question && is(bound->parts->child, "infer"))
    return template_capture(&local, input, bound, question, end);
  bool projection = is(question->next, name->text) && is(question->next->next, "[");
  if (ir->kinds[input] == PULSEC_TK_TYPE_PARAM && is(bound->next, "<") &&
      is(bound->next->next, "infer") && more(find(bound, question, "extends"), question) &&
      is(type_declaration(c->origin, bound), "type"))
    return inferred_callable(&local, name, bound, question, end);
  if ((is(bound, "{") && !projection) || is(bound, "(") || has_capture(bound, question, 0))
    return match_conditional(&local, input, bound, question, end);
  if (projection && is(question->next->next->next, "extends"))
    return guarded_return(&local, name, input, question, end);
  Token *colon = conditional_colon(question->next, end);
  if (!more(question, end) || !more(colon, end))
    return decline(c);
  if ((is(bound, "any") || is(bound, "unknown")) && bound->next == question && is(colon->next, "never") && !more(colon->next->next, end))
    return annotation(&local, question->next, colon);
  Type test = annotation(&local, bound, question);
  if (!test)
    return decline(c);
  /* Validate a guarded indexed read even before a recursive receiver
     has its fields. Its eventual result is not known at this point. */
  if ((ir->incomplete[input] || ir->kinds[input] == PULSEC_TK_TYPE_PARAM) &&
      ir->kinds[test] == PULSEC_TK_RECORD && is(question->next, name->text) && is(question->next->next, "[")) {
    Type path = test;
    for (Token *p = question->next->next; p != colon; p = p->next) {
      if (!is(p, "[") || (p->child->kind != STRING && !is(p->child, "number")) || more(p->child->next, NULL))
        return decline(c);
      Type key = is(p->child, "number") ? NUMBER_TYPE : literal_type(c, p->child, NULL);
      path = indexed_value(c, path, key, 0);
      if (!path)
        return decline(c);
    }
    return annotation(&local, colon->next, end) ? deferred_conditional(c) : decline(c);
  }
  if (ir->kinds[input] == PULSEC_TK_TYPE_PARAM || ir->kinds[test] == PULSEC_TK_TYPE_PARAM ||
      ir->projected_bound[input] || ir->deferred[input]) {
    /* Keep the original slot for the false branch and other applications. */
    if (ir->kinds[input] == PULSEC_TK_TYPE_PARAM &&
        (test == STR || test == NUMBER_TYPE || test == BOOLEAN ||
         (ir->kinds[test] == PULSEC_TK_ARRAY && (ir->flags[test] & PULSEC_FLAG_READONLY) &&
          (ir->a[test] == ANY || ir->a[test] == UNKNOWN)))) {
      slot->type = make(c, PULSEC_TK_TYPE_PARAM, name->text, ir->count, test, 0);
      if (!slot->type)
        return decline(c);
    }
    if (ir->kinds[input] == PULSEC_TK_TYPE_PARAM &&
        (ir->kinds[test] == PULSEC_TK_RECORD ||
         (ir->kinds[test] == PULSEC_TK_UNION && ir->kinds[ir->elements[ir->a[test]]] == PULSEC_TK_RECORD &&
          ir->kinds[ir->elements[ir->a[test] + 1]] == PULSEC_TK_RECORD))) {
      slot->type = make(c, PULSEC_TK_TYPE_PARAM, name->text, ir->count, test, 0);
      if (!slot->type)
        return decline(c);
    }
    Type keys = ir->kinds[test] == PULSEC_TK_TYPE_PARAM && ir->b[test] < ir->count ? ir->b[test] : test;
    if (ir->kinds[input] == PULSEC_TK_TYPE_PARAM && tagged(ir, keys, KEY_TYPE)) {
      slot->type = make(c, PULSEC_TK_TYPE_PARAM, name->text, ir->count, keys, 0);
      if (!slot->type)
        return decline(c);
    }
    Type yes = annotation(&local, question->next, colon);
    slot->type = input;
    Type no = annotation(&local, colon->next, end);
    if (!yes || !no)
      return decline(c);
    Type result = deferred_conditional(c);
    if (result && yes != ANY && no != ANY)
      ir->conditional_arms[result] = pair(c, yes, no, false);
    return result;
  }
  if (ir->kinds[test] == PULSEC_TK_ARRAY && (ir->flags[test] & PULSEC_FLAG_READONLY) &&
      (ir->a[test] == ANY || ir->a[test] == UNKNOWN)) {
    if (ir->kinds[input] == PULSEC_TK_ARRAY || ir->kinds[input] == PULSEC_TK_TUPLE)
      return annotation(&local, question->next, colon);
    if (ir->kinds[input] == PULSEC_TK_RECORD && !property(ir, input, "length"))
      return annotation(&local, colon->next, end);
  }
  if ((input == UNKNOWN || input == UNDEFINED || input == NULL_TYPE) && object_guard(ir, test, 0))
    return annotation(&local, colon->next, end);
  if (ir->kinds[test] == PULSEC_TK_ARRAY && (primitive_set(ir, input, 0) || ir->kinds[input] == PULSEC_TK_LITERAL))
    return annotation(&local, colon->next, end);
  /* Neither unknown nor structural values extend a strict nullish guard. */
  if ((input == UNKNOWN || ir->kinds[input] == PULSEC_TK_RECORD || ir->kinds[input] == PULSEC_TK_ARRAY ||
       ir->kinds[input] == PULSEC_TK_TUPLE || ir->kinds[input] == PULSEC_TK_FUNCTION) &&
      (test == NULL_TYPE || test == UNDEFINED ||
       (ir->kinds[test] == PULSEC_TK_UNION &&
        (ir->elements[ir->a[test]] == NULL_TYPE || ir->elements[ir->a[test]] == UNDEFINED) &&
        (ir->elements[ir->a[test]+1] == NULL_TYPE || ir->elements[ir->a[test]+1] == UNDEFINED))))
    return annotation(&local, colon->next, end);
  if (ir->kinds[test] == PULSEC_TK_NOMINAL && ir->a[test] >= LIMIT && ir->receiver_target[test] &&
      !ir->incomplete[input] && (input == UNKNOWN || ir->kinds[input] == PULSEC_TK_RECORD ||
      (ir->kinds[input] == PULSEC_TK_NOMINAL && ir->a[input] >= LIMIT && ir->receiver_target[input])))
    return input == test ? annotation(&local, question->next, colon) : annotation(&local, colon->next, end);
  if (test == OBJECT && ir->kinds[input] == PULSEC_TK_RECORD && ir->b[input] && !ir->incomplete[input])
    return annotation(&local, question->next, colon);
  if (test == OBJECT && input == UNKNOWN)
    return annotation(&local, colon->next, end);
  if (data_record(ir, input, 0) && data_record(ir, test, 0))
    return assignable(ir, input, test) ? annotation(&local, question->next, colon) : annotation(&local, colon->next, end);
  if ((!primitive_set(ir, input, 0) && !ir->literals[input]) ||
      (!primitive_set(ir, test, 0) && !ir->literals[test] && test != UNKNOWN))
    return decline(c);
  return assignable(ir, input, test) ? annotation(&local, question->next, colon) : annotation(&local, colon->next, end);
}

static bool excludes_argument(Context *c, Type expected, Type value, unsigned depth) {
  IR *ir = c->ir;
  if (!value || value == ANY || value == PARAM || expected == PARAM || depth >= 32 ||
      ++ir->visits > ir->visit_limit)
    return false;
  if (ir->kinds[expected] == PULSEC_TK_TYPE_PARAM && ir->b[expected] < ir->count)
    return excludes_argument(c, ir->b[expected], value, depth + 1);
  if (ir->kinds[expected] == PULSEC_TK_UNION)
    return excludes_argument(c, ir->elements[ir->a[expected]], value, depth + 1) &&
           excludes_argument(c, ir->elements[ir->a[expected] + 1], value, depth + 1);
  if ((expected == NUMBER_TYPE || expected == STR || expected == BOOLEAN) &&
      (value == NUMBER_TYPE || value == STR || value == BOOLEAN))
    return value != expected;
  if (ir->kinds[expected] == PULSEC_TK_RECORD && ir->kinds[value] == PULSEC_TK_RECORD &&
      !ir->base_record[value] && !open_graph(c, value)) {
    for (unsigned j = ir->a[expected]; j < ir->a[expected] + ir->b[expected]; j++) {
      if (ir->keys[j] == PULSEC_KEY_INDEX_STRING || (ir->prop_flags[j] & PULSEC_FLAG_OPTIONAL))
        continue;
      Type field = property(ir, value, ir->key_names[j]);
      if (!field || excludes_argument(c, ir->props[j], field, depth + 1))
        return true;
    }
  }
  return false;
}

/* Eliminate a signature only on evidence available without evaluating
   an argument speculatively. The selected call still checks every expression. */
static Type select_overload(Context *c, Type fn, Token *args, bool explicit) {
  IR *ir = c->ir;
  Type known[32] = {0};
  unsigned count = 0;
  for (Token *p = args->child; more(p, NULL);) {
    Token *comma = find(p, NULL, ",");
    if (is(p, "...") || count == 32)
      return BAD;
    if (comma == p->next) {
      Binding *b = p->kind == WORD ? lookup(c, p->text, false) : NULL;
      known[count] = b ? b->type : p->kind == NUMBER ? NUMBER_TYPE : p->kind == STRING ? STR :
                     is(p, "true") || is(p, "false") ? BOOLEAN : BAD;
    }
    count++;
    p = comma->next;
  }
  Type found = BAD;
  bool group = ir->kinds[fn] == PULSEC_TK_INTERSECTION;
  bool fixed = group;
  for (Type sig = ir->overload[fn]; fixed && sig; sig = ir->overload[sig])
    fixed = !ir->slots[sig] && !ir->rest[sig];
  for (Type sig = ir->overload[fn]; sig; sig = ir->overload[sig]) {
    bool rest = group && ir->rest[sig];
    if ((explicit && !ir->slots[sig]) || (!rest && count > ir->b[sig]) || count + ir->optional[sig] < ir->b[sig])
      continue;
    unsigned i = 0;
    for (; i < count; i++) {
      bool variadic = rest && i + 1 >= ir->b[sig];
      Type input = ir->elements[ir->a[sig] + (variadic ? ir->b[sig] - 1 : i)];
      if (excludes_argument(c, variadic ? ir->a[input] : input, known[i], 0))
        break;
    }
    if (group && i == count && (found || (!fixed && !ir->slots[sig])))
      return BAD;
    /* The chain is stored in reverse declaration order. */
    if (i == count)
      found = sig;
  }
  return found;
}

/* Declaration files have no implementation signature. Keep the entire
   public chain and use a copy of a real signature for the value type. */
static Type ambient_overloads(Context *c, Token *name, unsigned matches) {
  IR *ir = c->ir;
  Type prior = BAD;
  uint64_t arities = 0;
  bool has_rest = false, has_slots = false, overlap = false;
  for (Token *t = c->origin->tokens; more(t, NULL); t = t->next) {
    if (!is(t, "export"))
      continue;
    Token *decl = is(t->next, "declare") ? t->next->next : t->next;
    /* A merged namespace exporting a single namespace alias contributes
       no call signature. Validate its target before counting it. */
    if (is(decl, "namespace") && is(decl->next, name->text) && is(decl->next->next, "{")) {
      Token *member = decl->next->next->child;
      Token *alias = member->next->next, *target = alias->next->next;
      if (!matches || !prior || !is(member, "export") || !is(member->next, "import") || alias->kind != WORD ||
          !is(alias->next, "=") || target->kind != WORD || !is(target->next, ";") || more(target->next->next, NULL))
        return decline(c);
      Module *owner = type_owner(c->origin, target);
      if (!owner || !owner->declaration || !module_symbol(owner, target).space)
        return decline(c);
      matches--;
      continue;
    }
    if (!is(decl, "function") || !is(decl->next, name->text))
      continue;
    Token *head = decl->next->next;
    Token *params = is(head, "<") ? type_delimiter(head->next, NULL, ">")->next : head;
    if (!matches || !is(params, "(") || !is(params->next, ":"))
      return decline(c);
    Token *end = signature_end(params->next, NULL);
    if (!is(end, ";"))
      return decline(c);
    Type fn = head == params ? function(c, params, params->next->next, end, false, true)
                             : generic_signature(c, head, end, true, true);
    has_rest |= ir->rest[fn];
    has_slots |= ir->slots[fn] != NULL;
    if (!fn || ir->narrowed[fn] || ir->assertion[fn] || ir->b[fn] > 32)
      return decline(c);
    if (ir->rest[fn] && (!ir->b[fn] || ir->kinds[ir->elements[ir->a[fn] + ir->b[fn] - 1]] != PULSEC_TK_ARRAY))
      return decline(c);
    /* The call checker materializes at most 32 arguments. */
    unsigned maximum = ir->rest[fn] ? 32 : ir->b[fn];
    for (unsigned n = ir->b[fn] - ir->optional[fn]; n <= maximum; n++) {
      uint64_t bit = UINT64_C(1) << n;
      overlap |= (arities & bit) != 0;
      arities |= bit;
    }
    ir->overload[fn] = prior;
    prior = fn;
    matches--;
  }
  if (matches || !prior)
    return decline(c);
  if (has_rest && has_slots) {
    /* Preserve every signature. A rest group has no representative
       fixed arity, so calls must first prove a unique candidate. */
    Type group = prior;
    for (Type sig = ir->overload[prior]; sig; sig = ir->overload[sig])
      group = pair(c, sig, group, true);
    if (!group || group == prior)
      return decline(c);
    ir->overload[group] = prior;
    return group;
  }
  if (overlap)
    return decline(c);
  Type group = callable(c, returns(ir, prior), ir->elements + ir->a[prior], ir->b[prior]);
  if (group) {
    ir->optional[group] = ir->optional[prior];
    ir->overload[group] = prior;
  }
  return group;
}

/* signature_end stops at a declaration keyword only after a newline. */
static bool overload_boundary(Token *end, Token *name) {
  Token *next = is(end, "export") ? end->next : end;
  return is(end, ";") || (is(next, "function") && is(next->next, name->text));
}

static Type overload_signatures(Context *c, Token *name) {
  Type prior = BAD;
  unsigned seen = 0;
  for (Token *t = c->origin->tokens; more(t, NULL); t = t->next) {
    if (!is(t, "function") || !is(t->next, name->text))
      continue;
    if (++seen > 32)
      return decline(c);
    Token *list = t->next->next;
    Token *stop = is(list, "<") ? type_delimiter(list->next, NULL, ">") : NULL;
    Token *params = stop ? stop->next : list;
    if (!is(params, "(") || !is(params->next, ":"))
      return decline(c);
    Token *end = signature_end(params->next, NULL);
    bool body = is(end, "{");
    Context local = *c;
    FunctionSlots *slots = stop ? function_slots(&local, list->next, stop) : NULL;
    if ((stop && !slots) || (body && !prior) || (!body && !overload_boundary(end, name)))
      return decline(c);
    Type fn = function(&local, params, params->next->next, end, false, true);
    if (!fn || c->ir->rest[fn])
      return decline(c);
    c->ir->slots[fn] = slots;
    c->ir->overload[fn] = prior;
    if (body) {
      if (slots)
        for (Type sig = prior; sig; sig = c->ir->overload[sig])
          if (!c->ir->slots[sig])
            return decline(c);
      return fn;
    }
    prior = fn;
  }
  return decline(c);
}

/* Closed string-key domains only. Pick must account for every requested
   member, whereas Omit accepts keys outside the record. */
static bool finite_keys(Context *c, Type keys, Type base, Type value, Field **fields, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 64 || ++ir->visits > ir->visit_limit)
    return false;
  if (ir->kinds[keys] == PULSEC_TK_UNION)
    return finite_keys(c, ir->elements[ir->a[keys]], base, value, fields, depth + 1) &&
           finite_keys(c, ir->elements[ir->a[keys] + 1], base, value, fields, depth + 1);
  if (ir->kinds[keys] != PULSEC_TK_LITERAL || !ir->strings[keys])
    return false;
  const char *name = ir->names[keys];
  for (Field *f = *fields; f; f = f->next)
    if (eq(f->key, name))
      return true;
  uint8_t flags = 0;
  if (base) {
    for (unsigned i = ir->a[base]; i < ir->a[base] + ir->b[base]; i++) {
      if (ir->keys[i] == PULSEC_KEY_INDEX_STRING)
        return false;
      if (eq(ir->key_names[i], name)) {
        value = ir->props[i];
        flags = ir->prop_flags[i];
      }
    }
  }
  if (!value)
    return false;
  Field *f = NEW(c->scratch, Field);
  *f = (Field){name, value, flags, *fields};
  *fields = f;
  return true;
}

static Type selected_record(Context *c, Token *name, Type base, Type keys, Type value) {
  Field *fields = NULL;
  bool omit = is(name, "Omit");
  if (!finite_keys(c, keys, omit ? BAD : base, omit ? UNKNOWN : value, &fields, 0))
    return decline(c);
  if (omit) {
    Field *removed = fields;
    fields = NULL;
    IR *ir = c->ir;
    for (unsigned i = ir->a[base]; i < ir->a[base] + ir->b[base]; i++) {
      if (ir->keys[i] == PULSEC_KEY_INDEX_STRING)
        return decline(c);
      Field *hit = removed;
      while (hit && !eq(hit->key, ir->key_names[i]))
        hit = hit->next;
      if (!hit) {
        Field *f = NEW(c->scratch, Field);
        *f = (Field){ir->key_names[i], ir->props[i], ir->prop_flags[i], fields};
        fields = f;
      }
    }
  }
  return fields_record(c, fields, name->text);
}

/* An open mapped type has no available fields. Its fresh identity is only
   valid during declaration checking. Instantiation replays the source. */
static bool property_keys(IR *ir, Type key, unsigned depth) {
  if (!key || key >= ir->count || depth >= 48 || ++ir->visits > ir->visit_limit)
    return false;
  if (ir->kinds[key] == PULSEC_TK_TYPE_PARAM)
    return property_keys(ir, ir->b[key], depth + 1);
  if (ir->kinds[key] == PULSEC_TK_UNION)
    return property_keys(ir, ir->elements[ir->a[key]], depth + 1) &&
           property_keys(ir, ir->elements[ir->a[key] + 1], depth + 1);
  return key == STR || key == NUMBER_TYPE || key == SYMBOL_TYPE || key == NEVER ||
         (ir->kinds[key] == PULSEC_TK_LITERAL && ir->masks[key] != ir->masks[BOOLEAN]) || tagged(ir, key, KEY_TYPE);
}

/* For a read on explicit any, either side of an intersection can prove
   that all possible keys are legal. Both sides have already been lowered. */
static bool dynamic_index_key(IR *ir, Type key, unsigned depth) {
  if (!key || depth >= 48 || ++ir->visits > ir->visit_limit)
    return false;
  if (ir->kinds[key] == PULSEC_TK_INTERSECTION)
    return dynamic_index_key(ir, ir->elements[ir->a[key]], depth + 1) ||
           dynamic_index_key(ir, ir->elements[ir->a[key] + 1], depth + 1);
  return property_keys(ir, key, depth);
}

static Type mapped_record(Context *, Token *, Type, Type, unsigned);
/* Flatten disjoint fields and compatible unknown constraints. An unknown string index adds no
   constraint to a named field, but it must survive a homomorphic copy. */
static bool intersection_fields(Context *c, Type base, Field **fields, bool *indexed, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 48 || ++ir->visits > ir->visit_limit)
    return false;
  if (ir->kinds[base] == PULSEC_TK_INTERSECTION)
    return intersection_fields(c, ir->elements[ir->a[base]], fields, indexed, depth + 1) &&
           intersection_fields(c, ir->elements[ir->a[base] + 1], fields, indexed, depth + 1);
  if (ir->kinds[base] != PULSEC_TK_RECORD)
    return false;
  for (unsigned i = ir->a[base]; i < ir->a[base] + ir->b[base]; i++) {
    if (ir->keys[i] == PULSEC_KEY_INDEX_STRING) {
      if (*indexed || ir->props[i] != UNKNOWN || ir->prop_flags[i])
        return false;
      *indexed = true;
      continue;
    }
    Field *prior = *fields;
    while (prior && !eq(prior->key, ir->key_names[i]))
      prior = prior->next;
    if (prior) {
      /* Equal presence and mutability allow a single property with both
         value obligations. Preserve the unknown identity rules below. */
      if ((prior->flags & PULSEC_FLAG_OPTIONAL) && prior->flags == ir->prop_flags[i] &&
          prior->value != UNKNOWN && ir->props[i] != UNKNOWN) {
        prior->value = pair(c, prior->value, ir->props[i], true);
        if (!prior->value)
          return false;
        continue;
      }
      if (((prior->flags ^ ir->prop_flags[i]) & PULSEC_FLAG_READONLY) ||
          (prior->value != UNKNOWN && ir->props[i] != UNKNOWN))
        return false;
      unsigned flags = prior->flags & ir->prop_flags[i];
      if (prior->value == UNKNOWN) {
        prior->value = ir->props[i];
        prior->flags = ir->prop_flags[i];
      }
      if ((prior->flags & PULSEC_FLAG_OPTIONAL) && !(flags & PULSEC_FLAG_OPTIONAL) && prior->value != UNKNOWN) {
        prior->value = pair(c, prior->value, UNDEFINED, false);
        if (!prior->value)
          return false;
      }
      prior->flags = flags;
      continue;
    }
    Field *field = NEW(c->scratch, Field);
    *field = (Field){ir->key_names[i], ir->props[i], ir->prop_flags[i], *fields};
    *fields = field;
  }
  return true;
}

static Type lower_mapping(Context *c, Token *name, Type base, Type keys, unsigned depth) {
  IR *ir = c->ir;
  if (is(name, "Record"))
    return make(c, PULSEC_TK_NOMINAL, "Record", LIMIT + ir->count, PULSEC_INVALID_ID, 0);
  bool select = is(name, "Pick") || is(name, "Omit");
  if (!base || depth >= 48 || ++ir->visits > ir->visit_limit || select != (keys != BAD))
    return decline(c);
  bool open_intersection = is(name, "Readonly") && ir->kinds[base] == PULSEC_TK_INTERSECTION &&
                           (ir->kinds[ir->elements[ir->a[base]]] == PULSEC_TK_TYPE_PARAM ||
                            ir->kinds[ir->elements[ir->a[base] + 1]] == PULSEC_TK_TYPE_PARAM);
  if (open_intersection || (base == ANY && (is(name, "Readonly") || is(name, "Partial") || is(name, "Pick"))) || ir->kinds[base] == PULSEC_TK_TYPE_PARAM || ir->mapped_from[base] ||
      ir->kinds[keys] == PULSEC_TK_TYPE_PARAM || tagged(ir, keys, KEY_TYPE)) {
    Type root = ir->mapped_from[base] ? ir->mapped_from[base] : base;
    if (select && !property_keys(ir, keys, 0))
      return decline(c);
    if (is(name, "Pick") && base != ANY) {
      Type bound = ir->kinds[keys] == PULSEC_TK_TYPE_PARAM ? ir->b[keys] : keys;
      if (bound != NEVER && (bound >= ir->count || !tagged(ir, bound, KEY_TYPE) || ir->masks[bound] != root))
        return decline(c);
    }
    Type id = make(c, PULSEC_TK_NOMINAL, name->text, LIMIT + ir->count, PULSEC_INVALID_ID, 0);
    if (id)
      ir->mapped_from[id] = select ? id : root;
    return id;
  }
  /* Eventの未展開のメンバーを保ち、除外前の型には戻せないようにする。 */
  if (is(name, "Omit") && event_type(ir, base) &&
      ir->kinds[keys] == PULSEC_TK_LITERAL && ir->strings[keys] && eq(ir->names[keys], "currentTarget")) {
    unsigned tag = ir->event_fields[base] ? LIMIT + ir->count :
                   DOM_EVENT_REST + ir->a[base] - DOM_EVENT_TYPE;
    Type id = make(c, PULSEC_TK_NOMINAL, "Omit", tag, PULSEC_INVALID_ID, 0);
    if (id) {
      ir->event_fields[id] = ir->event_fields[base];
      ir->omitted_event[id] = ir->deferred[id] = true;
    }
    return id;
  }
  if (!select && ir->kinds[base] == PULSEC_TK_UNION) {
    Type a = mapped_record(c, name, ir->elements[ir->a[base]], BAD, depth + 1);
    Type b = mapped_record(c, name, ir->elements[ir->a[base] + 1], BAD, depth + 1);
    return pair(c, a, b, false);
  }
  if (is(name, "Readonly") && base == OBJECT)
    return OBJECT;
  if (is(name, "Readonly") && (ir->kinds[base] == PULSEC_TK_ARRAY || ir->kinds[base] == PULSEC_TK_TUPLE)) {
    Type id = make(c, ir->kinds[base], ir->names[base], ir->a[base], ir->b[base], ir->masks[base]);
    if (id) {
      ir->flags[id] = ir->flags[base] | PULSEC_FLAG_READONLY;
      ir->rest[id] = ir->rest[base];
    }
    return id;
  }
  if (ir->kinds[base] == PULSEC_TK_INTERSECTION) {
    Field *fields = NULL;
    bool indexed = false;
    if (!intersection_fields(c, base, &fields, &indexed, depth))
      return decline(c);
    base = fields_record(c, fields, "intersection");
    if (indexed) {
      if (!is(name, "Copy"))
        return decline(c);
      Type result = pair(c, base, string_dictionary(c, UNKNOWN), true);
      if (result)
        ir->indexed_fields[result] = base;
      return result;
    }
  }
  if (ir->kinds[base] != PULSEC_TK_RECORD)
    return decline(c);
  if (select)
    return selected_record(c, name, base, keys, BAD);
  unsigned start = ir->np;
  for (unsigned i = ir->a[base]; i < ir->a[base] + ir->b[base]; i++) {
    if (ir->np == LIMIT)
      return decline(c);
    unsigned j = ir->np++;
    ir->keys[j] = ir->keys[i];
    ir->key_names[j] = ir->key_names[i];
    ir->props[j] = ir->props[i];
    ir->prop_flags[j] = ir->prop_flags[i];
    if (is(name, "Partial"))
      ir->prop_flags[j] |= PULSEC_FLAG_OPTIONAL;
    if (is(name, "Required"))
      ir->prop_flags[j] &= ~PULSEC_FLAG_OPTIONAL;
    if (is(name, "Readonly"))
      ir->prop_flags[j] |= PULSEC_FLAG_READONLY;
  }
  return make(c, PULSEC_TK_RECORD, name->text, start, ir->np - start, 0);
}

static Type mapped_record(Context *c, Token *name, Type base, Type keys, unsigned depth) {
  IR *ir = c->ir;
  /* The legacy unary PARAM is shared across signatures and has no lexical identity. */
  if (base == PARAM || keys == PARAM)
    return lower_mapping(c, name, base, keys, depth);
  /* Repeated array annotations allocate fresh IDs even for the same slot. */
  bool array = is(name, "Record") && ir->kinds[base] == PULSEC_TK_ARRAY && ir->a[base] != PARAM;
  Type hash = array ? ir->a[base] : base;
  Mapping **bucket = &ir->mappings[(hash * 31 + keys) % 256];
  for (Mapping *m = *bucket; m; m = m->next)
    if (m->keys == keys && is(name, m->operation) &&
        (m->base == base || (array && ir->kinds[m->base] == PULSEC_TK_ARRAY &&
         ir->a[m->base] == ir->a[base] && ir->flags[m->base] == ir->flags[base])))
      return m->result;
  Type value = lower_mapping(c, name, base, keys, depth);
  if (value) {
    Mapping *m = NEW(c->scratch, Mapping);
    *m = (Mapping){name->text, base, keys, value, *bucket};
    *bucket = m;
    if (is(name, "Record") && (ir->kinds[keys] == PULSEC_TK_TYPE_PARAM || ir->kinds[keys] == PULSEC_TK_UNION))
      ir->open_records[value] = m;
  }
  return value;
}

static Type uniform_mapping(Context *c, Token *param, Token *keys, Token *value) {
  Binding *k = lookup(c, keys->text, true), *v = lookup(c, value->text, true);
  if (!local_parameter(c, param) || is(param, keys->text) || is(param, value->text) ||
      !k || !k->type_param || !v || !v->type_param || !property_keys(c->ir, k->type, 0))
    return decline(c);
  Token operation = {.text = "Record"};
  if (c->ir->kinds[k->type] == PULSEC_TK_TYPE_PARAM)
    return mapped_record(c, &operation, v->type, k->type, 0);
  if (k->type == STR)
    return string_dictionary(c, v->type);
  return selected_record(c, &operation, BAD, k->type, v->type);
}

/* Index the mapped record before taking the union. Taking keyof of the
   row union instead would lose keys present on only one selected row. */
static Type row_keys(Context *c, Type rows, Type keys, bool qualified, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 48 || ++ir->visits > ir->visit_limit)
    return decline(c);
  if (ir->kinds[keys] == PULSEC_TK_UNION) {
    Type a = row_keys(c, rows, ir->elements[ir->a[keys]], qualified, depth + 1);
    Type b = row_keys(c, rows, ir->elements[ir->a[keys] + 1], qualified, depth + 1);
    return a == NEVER ? b : b == NEVER ? a : pair(c, a, b, false);
  }
  if (ir->kinds[keys] != PULSEC_TK_LITERAL || !ir->strings[keys])
    return decline(c);
  Type row = indexed_value(c, rows, keys, 0);
  if (ir->kinds[row] != PULSEC_TK_RECORD)
    return decline(c);
  Type columns = key_set(c, row);
  if (!qualified || !columns || columns == NEVER)
    return columns;
  return string_template(c, columns, format(c->scratch, "%s.", ir->names[keys]), "", 0);
}

static Type mapped_row_keys(Context *c, Token *map, Token *index) {
  Token *param = map->child, *key = param->next->next;
  Token *value = map->next->next;
  bool qualified = value->kind == TEMPLATE;
  if (qualified) {
    Token *left = value->parts, *right = left ? left->next : NULL;
    if (!right || right->next || more(value->next, NULL) || left->start != value->start + 1 ||
        !is(left->child, param->text) || !is(left->child->next, "&") || !is(left->child->next->next, "string") ||
        more(left->child->next->next->next, NULL) || !is(right->child, "keyof"))
      return decline(c);
    unsigned separator = last(left->child, NULL)->next->start - value->start;
    size_t length = strlen(value->text);
    if (separator >= length || value->text[separator] != '.' || right->start != value->start + separator + 1 ||
        last(right->child, NULL)->next->start != value->start + length - 1)
      return decline(c);
    value = right->child;
  }
  Token *base = value->next, *access = base->next, *tail = access->next;
  if (qualified && (!take_token(&tail, "&") || !take_token(&tail, "string")))
    return decline(c);
  if (!local_parameter(c, param) || !is(param->next, "in") || more(key->next, NULL) ||
      is(key, param->text) || is(base, param->text) || !is(access, "[") ||
      !is(access->child, param->text) || more(access->child->next, NULL) ||
      more(tail, NULL) || !is(index->child, key->text) || more(index->child->next, NULL))
    return decline(c);
  Binding *rows = lookup(c, base->text, true), *keys = lookup(c, key->text, true);
  if (!rows || !rows->type_param || !keys || !keys->type_param)
    return decline(c);
  IR *ir = c->ir;
  if (rows->type == ANY && keys->type == ANY) {
    if (!qualified)
      return STR;
    /* A dotted template is a strict subset of string. */
    return string_template(c, STR, "", ".", 0);
  }
  if (tagged(ir, keys->type, KEY_TYPE) || ir->kinds[keys->type] == PULSEC_TK_TYPE_PARAM) {
    Type bound = tagged(ir, keys->type, KEY_TYPE) ? keys->type : ir->b[keys->type];
    if (bound >= ir->count || !tagged(ir, bound, KEY_TYPE) || ir->masks[bound] != rows->type)
      return decline(c);
    /* Both the qualified template and the string intersection exclude
       numeric and symbol keys, even before a row is selected. */
    Type result = deferred_conditional(c);
    if (result)
      ir->strings[result] = true;
    return result;
  }
  return row_keys(c, rows->type, keys->type, qualified, 0);
}
