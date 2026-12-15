/* One arena and one cache per checked file. Foreign tokens are immutable.
   An application never captures the environment that supplied its arguments. */
typedef struct {
  Type *ids;
  unsigned count;
} TypeParamEnv;

typedef struct Instance Instance;
struct Instance {
  Module *owner;
  Token *name;
  TypeParamEnv args;
  Type result, placeholder;
  unsigned guard;
  bool active;
  Instance *next;
};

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

static bool satisfies_bound(IR *ir, Type value, Type bound) {
  return value && (bound == PULSEC_INVALID_ID || (bound == NEVER ? value == NEVER : assignable(ir, value, bound)));
}

/* A union or intersection does not break a circular constraint.
   Walk only transparent edges and stop at structural constructors. */
static bool acyclic_bound(IR *ir, Type root, Type current, unsigned depth) {
  if (current == PULSEC_INVALID_ID)
    return true;
  if (!current || current >= ir->count || current == root || depth >= 64 || ++ir->visits > ir->visit_limit)
    return false;
  if (ir->kinds[current] == PULSEC_TK_TYPE_PARAM)
    return acyclic_bound(ir, root, ir->b[current], depth + 1);
  if (ir->kinds[current] == PULSEC_TK_UNION || ir->kinds[current] == PULSEC_TK_INTERSECTION)
    return acyclic_bound(ir, root, ir->elements[ir->a[current]], depth + 1) &&
           acyclic_bound(ir, root, ir->elements[ir->a[current] + 1], depth + 1);
  return true;
}

static bool bind_types(Context *local, Token *start, Token *end, TypeParamEnv args, bool open) {
  IR *ir = local->ir;
  Formal *formals = alloc_zero(local->scratch, args.count * sizeof(Formal));
  unsigned i = 0;
  bool optional = false;
  local->scope = local->env;
  for (Token *p = start; more(p, end); i++) {
    Token *comma = type_delimiter(p, end, ",");
    Token *def = type_delimiter(p, comma, "=");
    if (i >= args.count || !local_parameter(local, p) || (optional && def == comma) ||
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
    local->env->type_param = true;
    formals[i] = (Formal){p, def, comma, local->env, PULSEC_INVALID_ID};
    args.ids[i] = value;
    p = comma == end ? end : comma->next;
  }
  if (i != args.count)
    return false;
  for (i = 0; i < args.count; i++) {
    Formal *f = &formals[i];
    if (f->name->next == f->def)
      continue;
    Token *bound = f->name->next->next;
    f->bound = annotation(local, bound, f->def);
    if (!f->bound)
      return false;
    if (open) {
      if (!acyclic_bound(ir, args.ids[i], f->bound, 0))
        return false;
      ir->b[args.ids[i]] = f->bound;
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
  local.env = local.scope = env;
  TypeParamEnv actual = {n ? alloc_zero(c->scratch, n * sizeof(Type)) : NULL, n};
  unsigned i = 0;
  for (Token *p = args; more(p, end);) {
    Token *comma = type_delimiter(p, end, ",");
    if (i >= n || !(actual.ids[i++] = annotation(c, p, comma)))
      return decline(c);
    p = comma == end ? end : comma->next;
  }
  bool complete = !open && i == n;
  if (stop && !complete && !bind_types(&local, head->next, stop, actual, open))
    return decline(c);

  uintptr_t hash = ((uintptr_t)owner >> 4) ^ ((uintptr_t)name >> 3);
  for (i = 0; i < n; i++)
    hash = hash * 31 + actual.ids[i];
  Instance **bucket = &ir->instances[hash % 1024];
  for (Instance *it = *bucket; it; it = it->next) {
    if (it->owner != owner || it->name != name || it->args.count != n ||
        (n && memcmp(it->args.ids, actual.ids, n * sizeof(Type))))
      continue;
    if (!it->active)
      return it->result ? it->result : decline(c);
    if (c->projecting || c->guard <= it->guard)
      return decline(c);
    if (!it->placeholder)
      it->placeholder = make(c, PULSEC_TK_NOMINAL, name->text, OPAQUE, PULSEC_INVALID_ID, 0);
    return it->placeholder;
  }
  if (stop && complete && !bind_types(&local, head->next, stop, actual, false))
    return decline(c);
  Instance *entry = NEW(c->scratch, Instance);
  *entry = (Instance){.owner = owner, .name = name, .args = actual, .guard = c->guard, .active = true, .next = *bucket};
  *bucket = entry;
  Token *after = stop ? stop->next : head;
  Type result = BAD;
  if (alias_end) {
    if (is(after, "="))
      result = annotation(&local, after->next, alias_end);
  } else if (is(type_declaration(owner, name), "class")) {
    if (is(after, "{")) {
      Token instance = *name;
      instance.next = after;
      result = class_instance(&local, &instance, !open);
    }
  } else {
    Token *body = type_delimiter(after, NULL, "{");
    result = interface_record(&local, after, body);
  }
  entry->active = false;
  if (!result)
    return decline(c);
  if (entry->placeholder) {
    Type id = entry->placeholder;
    if (ir->kinds[result] != PULSEC_TK_RECORD && ir->kinds[result] != PULSEC_TK_ARRAY &&
        ir->kinds[result] != PULSEC_TK_FUNCTION && ir->kinds[result] != PULSEC_TK_UNION)
      return decline(c);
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
    result = id;
  }
  return entry->result = result;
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
          Module *target = check_source(e->target, &source, true);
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
  if (!decl || (!is(decl, "type") && !is(decl, "interface") && !is(decl, "class")))
    return BAD;
  return resolve_declared_type(c, owner, decl->next, NULL, is(decl, "type") ? statement_end(decl, NULL) : NULL,
                               args, end, false);
}

static Type key_set(Context *c, Type base) {
  IR *ir = c->ir;
  if (ir->kinds[base] == PULSEC_TK_TYPE_PARAM && base != PARAM)
    return make(c, PULSEC_TK_NOMINAL, "keyof", KEY_TYPE, PULSEC_INVALID_ID, base);
  if (ir->kinds[base] != PULSEC_TK_RECORD)
    return decline(c);
  Type keys = NEVER;
  for (unsigned i = ir->a[base]; i < ir->a[base] + ir->b[base]; i++) {
    if (ir->keys[i] == PULSEC_KEY_INDEX_STRING || i - ir->a[base] >= 64)
      return decline(c);
    Token key = {.text = format(c->scratch, "'%s'", ir->key_names[i])};
    Type literal = literal_type(c, &key, NULL);
    keys = keys == NEVER ? literal : pair(c, keys, literal, false);
  }
  return keys;
}

static Type indexed_value(Context *c, Type base, Type key, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 64 || ++ir->visits > ir->visit_limit)
    return decline(c);
  if (ir->kinds[key] == PULSEC_TK_UNION) {
    Type a = indexed_value(c, base, ir->elements[ir->a[key]], depth + 1);
    Type b = indexed_value(c, base, ir->elements[ir->a[key] + 1], depth + 1);
    return pair(c, a, b, false);
  }
  if (ir->kinds[key] == PULSEC_TK_TYPE_PARAM && ir->b[key] < ir->count) {
    Type bound = ir->b[key];
    if (tagged(ir, bound, KEY_TYPE) && ir->masks[bound] == base)
      return make(c, PULSEC_TK_NOMINAL, "indexed access", LIMIT + ir->count, PULSEC_INVALID_ID, 0);
  }
  if (key == NUMBER_TYPE && ir->kinds[base] == PULSEC_TK_ARRAY)
    return ir->a[base];
  if (key == NUMBER_TYPE && ir->kinds[base] == PULSEC_TK_TUPLE) {
    Type result = NEVER;
    for (unsigned i = 0; i < ir->b[base]; i++) {
      Type item = ir->elements[ir->a[base] + i];
      result = result == NEVER ? item : pair(c, result, item, false);
    }
    return result;
  }
  if (ir->kinds[key] == PULSEC_TK_LITERAL && ir->kinds[base] == PULSEC_TK_RECORD) {
    for (unsigned i = ir->a[base]; i < ir->a[base] + ir->b[base]; i++)
      if (eq(ir->key_names[i], ir->names[key]) || ir->keys[i] == PULSEC_KEY_INDEX_STRING)
        return ir->prop_flags[i] & PULSEC_FLAG_OPTIONAL ? pair(c, ir->props[i], UNDEFINED, false) : ir->props[i];
  }
  return decline(c);
}

static Type filter_members(Context *c, Type base, Type filter, bool keep, unsigned depth) {
  IR *ir = c->ir;
  if (!base || !filter || depth >= 64 || ++ir->visits > ir->visit_limit)
    return decline(c);
  if (ir->kinds[base] == PULSEC_TK_UNION) {
    Type a = filter_members(c, ir->elements[ir->a[base]], filter, keep, depth + 1);
    Type b = filter_members(c, ir->elements[ir->a[base] + 1], filter, keep, depth + 1);
    return a == NEVER ? b : b == NEVER ? a : pair(c, a, b, false);
  }
  if (base == ANY || base == UNKNOWN || ir->kinds[base] == PULSEC_TK_TYPE_PARAM || ir->kinds[filter] == PULSEC_TK_TYPE_PARAM)
    return decline(c);
  return assignable(ir, base, filter) == keep ? base : NEVER;
}

static Type utility_type(Context *c, Token *name, Token *arg, Token *tail) {
  IR *ir = c->ir;
  Token *comma = type_delimiter(arg, tail, ",");
  Context operand = *c;
  operand.projecting = true;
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
  if (is(name, "NonNullable"))
    return filter_members(c, base, pair(c, NULL_TYPE, UNDEFINED, false), false, 0);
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

static FunctionSlots *function_slots(Context *local, Token *start, Token *stop) {
  unsigned n = param_count(start, stop);
  if (!n)
    return NULL;
  FunctionSlots *slots = NEW(local->scratch, FunctionSlots);
  *slots = (FunctionSlots){local->origin, local->env, start, stop, signature_end(stop->next->next, NULL),
                           {alloc_zero(local->scratch, n * sizeof(Type)), n}};
  return bind_types(local, start, stop, slots->params, true) ? slots : NULL;
}

static Type generic_signature(Context *c, Token *start, Token *end, bool method) {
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
  Type fn = function(&local, params, params->next->next, end, false, true);
  if (!fn)
    return decline(c);
  c->ir->slots[fn] = slots;
  c->ir->generic[fn] = start->next;
  return fn;
}

static bool infer_value(IR *ir, const FunctionSlots *slots, TypeParamEnv actual, Type expected, Type value) {
  if (!value)
    return false;
  if (ir->kinds[expected] == PULSEC_TK_ARRAY && ir->kinds[value] == PULSEC_TK_ARRAY) {
    expected = ir->a[expected];
    value = ir->a[value];
  }
  for (unsigned i = 0; i < actual.count; i++) {
    if (slots->params.ids[i] != expected)
      continue;
    if (actual.ids[i] && actual.ids[i] != value)
      return false;
    actual.ids[i] = value;
    break;
  }
  return true;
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
    for (unsigned i = 0; i < actual.count; i++)
      if (slots->params.ids[i] == type)
        type = actual.ids[i];
    if (!type || type >= FIRST_LOCAL || !bind(&local, p, type, false, false))
      return decline(c);
    args[count++] = type;
    if (!grouped || !more(p->next, NULL))
      break;
    if (!is(p->next, ","))
      return decline(c);
    p = p->next->next;
  }
  Type value = expression(&local, first->next->next, end);
  if (!infer_value(ir, slots, actual, returns(ir, expected), value))
    return decline(c);
  return callable(c, value, args, count);
}

static Type infer_slots(Context *c, Type fn, Token *args, const FunctionSlots *slots, Token *explicit, Token *close) {
  IR *ir = c->ir;
  TypeParamEnv actual = {alloc_zero(c->scratch, slots->params.count * sizeof(Type)), slots->params.count};
  Type values[32];
  unsigned count = 0;
  Token *params = slots->stop->next;
  if (ir->rest[fn] || (!is(params->next, ":") && !is(params->next, "=>")) || (close && explicit == close))
    return decline(c);
  for (Token *p = explicit; more(p, close);) {
    Token *comma = type_delimiter(p, close, ",");
    if (count == actual.count || !(actual.ids[count++] = annotation(c, p, comma)))
      return decline(c);
    p = comma == close ? close : comma->next;
  }
  count = 0;
  Token *formal = params->child;
  for (Token *p = args->child; more(p, NULL);) {
    if (count >= ir->b[fn] || count == 32 || is(p, "..."))
      return decline(c);
    Token *comma = find(p, NULL, ",");
    Type expected = ir->elements[ir->a[fn] + count];
    Token *next = type_delimiter(formal, NULL, ",");
    bool suppress = more(find(formal, next, "NoInfer"), next);
    formal = next->next;
    if (!close && !suppress && is(p->next, "=>"))
      values[count] = infer_callback(c, slots, actual, expected, p, comma);
    else {
      values[count] = expression(c, p, comma);
      if (!close && !suppress && !infer_value(ir, slots, actual, expected, values[count]))
        return decline(c);
    }
    count++;
    p = comma->next;
  }
  Context local = *c;
  local.origin = slots->owner;
  local.env = slots->env;
  if (count + ir->optional[fn] < ir->b[fn] || !bind_types(&local, slots->start, slots->stop, actual, false))
    return decline(c);
  Type concrete = function(&local, params, params->next->next, slots->result_end, false, true);
  if (!concrete || ir->b[concrete] != ir->b[fn] || ir->narrowed[concrete])
    return decline(c);
  for (unsigned i = 0; i < count; i++)
    if (!assignable(ir, values[i], ir->elements[ir->a[concrete] + i]))
      return decline(c);
  return returns(ir, concrete);
}

/* Only a naked parameter distributes. Validate both arms while open,
   then lower each concrete arm with a fresh lexical binding. */
static Type conditional_value(Context *c, Token *name, Type input, Token *end, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 48 || ++ir->visits > ir->visit_limit || !input || input == ANY || input == PARAM)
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
  Token *colon = type_delimiter(question->next, end, ":");
  if (!more(question, end) || !more(colon, end) || more(type_delimiter(question->next, colon, "?"), colon))
    return decline(c);
  Type test = annotation(&local, bound, question);
  if (!test)
    return decline(c);
  if (ir->kinds[input] == PULSEC_TK_TYPE_PARAM || ir->kinds[test] == PULSEC_TK_TYPE_PARAM) {
    Type yes = annotation(&local, question->next, colon);
    Type no = annotation(&local, colon->next, end);
    if (!yes || !no)
      return decline(c);
    return make(c, PULSEC_TK_NOMINAL, "conditional", LIMIT + ir->count, PULSEC_INVALID_ID, 0);
  }
  if ((!primitive_set(ir, input, 0) && !ir->literals[input]) ||
      (!primitive_set(ir, test, 0) && !ir->literals[test] && test != UNKNOWN))
    return decline(c);
  return assignable(ir, input, test) ? annotation(&local, question->next, colon) : annotation(&local, colon->next, end);
}

/* Select an overload only if arity alone proves the choice. The
   implementation signature is checked by the owner and is never public. */
static Type arity_overload(Context *c, Type fn, Token *args) {
  IR *ir = c->ir;
  unsigned count = 0;
  for (Token *p = args->child; more(p, NULL); p = find(p, NULL, ",")->next) {
    if (is(p, "..."))
      return BAD;
    count++;
  }
  Type found = BAD;
  for (Type sig = ir->overload[fn]; sig; sig = ir->overload[sig]) {
    if (count > ir->b[sig] || count + ir->optional[sig] < ir->b[sig])
      continue;
    if (found)
      return BAD;
    found = sig;
  }
  return found;
}

static Type exported_overloads(Context *c, Token *first) {
  Token *name = first->next;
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
    if ((stop && !slots) || (body && (slots || !prior)) || (!body && !is(end, ";")))
      return decline(c);
    Type fn = function(&local, params, params->next->next, end, false, true);
    if (!fn || c->ir->rest[fn])
      return decline(c);
    c->ir->slots[fn] = slots;
    c->ir->overload[fn] = prior;
    if (body)
      return fn;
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
  if (ir->kinds[keys] != PULSEC_TK_LITERAL)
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
