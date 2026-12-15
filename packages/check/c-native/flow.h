/* Check finite literal exhaustiveness without widening the default arm. */
static bool covered(IR *ir, Type type, Type *cases, unsigned count, unsigned depth) {
  if (depth >= 64 || ++ir->visits > 8192)
    return false;
  if (ir->kinds[type] == PULSEC_TK_UNION)
    return covered(ir, ir->elements[ir->a[type]], cases, count, depth + 1) &&
           covered(ir, ir->elements[ir->a[type] + 1], cases, count, depth + 1);
  for (unsigned i = 0; i < count; i++)
    if (cases[i] == type)
      return true;
  return false;
}

static bool switch_arms(Context *c, Token *test, Token *body) {
  Type value = expression(c, test, NULL), cases[128];
  unsigned count = 0;
  bool has_default = false, returns_all = true;
  if (!value)
    decline(c);
  for (Token *arm = body->child; more(arm, NULL);) {
    Context branch = *c;
    branch.in_switch = true;
    Token *colon = arm->next;
    if (is(arm, "case")) {
      Token *item = arm->next;
      if (count == 128 || (item->kind != STRING && !is(item, "true") && !is(item, "false"))) {
        decline(c);
        return false;
      }
      Type literal = item->kind == STRING ? literal_type(c, item, NULL) : BOOLEAN;
      if (!assignable(c->ir, literal, value))
        decline(c);
      cases[count++] = literal;
      colon = item->next;
    } else if (is(arm, "default") && !has_default) {
      has_default = true;
      if (!more(test->next, NULL) && c->ir->literals[value] && covered(c->ir, value, cases, count, 0)) {
        branch.scope = c->env;
        bind(&branch, test, NEVER, false, false);
      }
    } else {
      decline(c);
      return false;
    }
    if (!is(colon, ":")) {
      decline(c);
      return false;
    }
    arm = colon->next;
    while (more(arm, NULL) && !is(arm, "case") && !is(arm, "default"))
      arm = arm->next;
    if (colon->next != arm || !more(arm, NULL))
      returns_all &= statements(&branch, colon->next, arm);
  }
  return has_default && returns_all;
}

static void destructure(Context *c, Token *pattern, Type source) {
  IR *ir = c->ir;
  for (Token *p = pattern->child; more(p, NULL);) {
    Token *comma = find(p, NULL, ",");
    Type field = property_type(c, source, p->text, false);
    if (!field)
      unmodeled(c);
    if (is(p->next, "=")) {
      Type fallback = expression(c, p->next->next, comma);
      if (ir->kinds[field] != PULSEC_TK_UNION || ir->elements[ir->a[field] + 1] != UNDEFINED)
        unmodeled(c);
      else {
        field = ir->elements[ir->a[field]];
        if (!assignable(ir, fallback, field))
          unmodeled(c);
      }
    } else if (p->next != comma)
      unmodeled(c);
    bind(c, p, field, false, false);
    p = comma->next;
  }
}

static bool compatible_signature(IR *ir, Type sig, Type impl) {
  if (ir->rest[impl] || !returns(ir, sig) || !returns(ir, impl) || ir->b[sig] > ir->b[impl] ||
      ir->b[sig] - ir->optional[sig] < ir->b[impl] - ir->optional[impl] ||
      !assignable(ir, returns(ir, sig), returns(ir, impl)))
    return false;
  for (unsigned i = 0; i < ir->b[sig]; i++)
    if (!assignable(ir, ir->elements[ir->a[sig] + i], ir->elements[ir->a[impl] + i]))
      return false;
  return true;
}

/* Only explicit instance methods with an implicit zero-argument constructor
   are representable here. Check the implementation before publishing it. */
static Type class_instance(Context *c, Token *name, bool signature) {
  Field *methods = NULL;
  for (Token *key = name->next->child; more(key, NULL);) {
    Token *params = key->next;
    if (key->kind != WORD || is(key, "constructor") || key->text[0] == '#' ||
        !is(params, "(") || !is(params->next, ":")) {
      return decline(c);
    }
    Token *body = signature_end(params->next, NULL);
    if (!is(body, "{")) {
      return decline(c);
    }
    Type fn = function(c, params, params->next->next, body, false, signature);
    if (!fn) {
      return decline(c);
    }
    for (Field *prev = methods; prev; prev = prev->next)
      if (eq(prev->key, key->text)) {
        return decline(c);
      }
    Field *field = NEW(c->scratch, Field);
    *field = (Field){key->text, fn, false, methods};
    methods = field;
    key = body->next;
  }
  return fields_record(c, methods, name->text);
}

/* A write points back to its original declaration. Merge only the newest
   write per visible binding, never a same-named block-local declaration. */
static Binding *latest_write(Binding *list, Binding *base, Binding *variable) {
  for (; list && list != base; list = list->next)
    if (!list->refinement && list->variable == variable)
      return list;
  return NULL;
}

static void join_assignments(Context *c, Binding *left, Binding *right) {
  Binding *base = c->env;
  for (unsigned side = 0; side < 2; side++) {
    Binding *list = side ? right : left;
    for (Binding *b = list; b && b != base; b = b->next) {
      Binding *var = b->variable;
      if (!var || var == b || !var->mutable || latest_write(list, base, var) != b)
        continue;
      Binding *previous = lookup(c, b->name, false);
      if (!previous || previous->variable != var)
        continue;
      Binding *other = latest_write(side ? left : right, base, var);
      if (side && other)
        continue;
      Type value = pair(c, b->type, other ? other->type : previous->type, false);
      Binding *joined = NEW(c->scratch, Binding);
      *joined = *previous;
      joined->next = c->env;
      joined->type = value;
      joined->refinement = false;
      c->env = joined;
    }
  }
}

/* A named re-export introduces no local binding. Its source is checked
   separately. Restrict resolution to actual top-level declarations. */
static bool direct_export(Module *module, Token *name) {
  for (Token *t = module->tokens; more(t, NULL); t = t->next) {
    if (!is(t, "export"))
      continue;
    Token *kind = t->next;
    if (is(kind, "declare"))
      kind = kind->next;
    if (is(kind, "async") || is(kind, "abstract"))
      kind = kind->next;
    if (is(kind->next, name->text) && (is(kind, "type") || is(kind, "interface") || is(kind, "class") ||
        is(kind, "const") || is(kind, "let") || is(kind, "function") || is(kind, "namespace")))
      return true;
  }
  return false;
}

/* Restrict multi-star barrels to direct, unambiguous public names.
   Overloads in one module share an owner. Transitive stars, aliases
   and destructured exports require a larger export graph. */
static bool distinct_stars(Context *c, Export *stars) {
  for (Export *s = stars; s; s = s->next) {
    Module *m = s->target;
    if (!m || m == c->origin || m->syntax_error || !m->is_module || !m->tokens)
      return false;
    for (Token *t = m->tokens; more(t, NULL); t = t->next) {
      if (!is(t, "export"))
        continue;
      Token *kind = t->next;
      if (is(kind, "declare"))
        kind = kind->next;
      if (is(kind, "async") || is(kind, "abstract"))
        kind = kind->next;
      Token *name = kind->next;
      if (name->kind != WORD || !direct_export(m, name))
        return false;
      if (is(kind, "const") || is(kind, "let") || is(kind, "var")) {
        Token *stop = statement_end(kind, NULL);
        if (more(type_delimiter(name, stop, ","), stop))
          return false;
      }
      for (Export *prior = stars; prior != s; prior = prior->next)
        if (prior->target != m && direct_export(prior->target, name))
          return false;
    }
  }
  return true;
}

static bool reexports(Context *c, Token *list, Token *stop, Binding **names) {
  if (list->next == stop && more(list->child, NULL)) {
    Context published = *c;
    published.env = *names;
    published.scope = NULL;
    for (Token *n = list->child; more(n, NULL);) {
      Binding *ns = lookup(c, n->text, false);
      Token *alias = is(n->next, "as") ? n->next->next : n;
      if (!ns || !ns->namespace_import || alias->kind != WORD || direct_export(c->origin, alias) ||
          (more(alias->next, NULL) && !is(alias->next, ",")))
        return false;
      bind(&published, alias, BAD, false, false);
      n = alias->next->next;
    }
    *names = published.env;
    return true;
  }
  Token *path = list->next->next;
  if (!is(list->next, "from") || path->kind != STRING || path->next != stop)
    return false;
  Edge *e = c->origin->edges;
  while (e && (!e->reexport || strlen(e->spec) + 2 != strlen(path->text) ||
               strncmp(path->text + 1, e->spec, strlen(e->spec))))
    e = e->next;
  if (!e || !e->target || e->target == c->origin || e->target->syntax_error)
    return false;
  Context published = *c;
  published.env = *names;
  published.scope = NULL;
  for (Token *n = list->child; more(n, NULL);) {
    if (is(n, "type") && n->next->kind == WORD && !is(n->next, "as"))
      n = n->next;
    Token *alias = is(n->next, "as") ? n->next->next : n;
    if (n->kind != WORD || alias->kind != WORD || !direct_export(e->target, n) ||
        direct_export(c->origin, alias) || (more(alias->next, NULL) && !is(alias->next, ",")))
      return false;
    bind(&published, alias, BAD, false, false);
    n = alias->next->next;
  }
  *names = published.env;
  return true;
}

/* A property declared unknown can be initialized with a fresh collection.
   Reject a second direct or computed write, including in a branch or a
   closure. Do not infer the element type from the empty initializer. */
static bool stable_receiver(Token *t, Token *end, Token *name, Token *field, unsigned *budget) {
  for (; more(t, end); t = t->next) {
    if (!*budget)
      return false;
    (*budget)--;
    if (is(t, name->text)) {
      Token *next = t->next;
      if (is(next, "["))
        return false;
      if (is(next, ".") && is(next->next, field->text))
        next = next->next->next;
      if (assignment_operator(next) || is(next, "++") || is(next, "--") || is(next, "!"))
        return false;
    }
    if (t->child && !stable_receiver(t->child, NULL, name, field, budget))
      return false;
    if (t->parts)
      return false;
  }
  return true;
}

/* A record literal rules out primitives and arrays. Keep the declared
   record type so its methods cannot be replaced by initializer types. */
static bool select_record(IR *ir, Type type, Type *selected, unsigned depth) {
  if (depth >= 24 || ++ir->visits > ir->visit_limit)
    return false;
  if (ir->kinds[type] == PULSEC_TK_UNION)
    return select_record(ir, ir->elements[ir->a[type]], selected, depth + 1) &&
           select_record(ir, ir->elements[ir->a[type] + 1], selected, depth + 1);
  if (type == UNDEFINED || type == NULL_TYPE || type == BOOLEAN || array_type(ir, type))
    return true;
  if (*selected || !type)
    return false;
  *selected = type;
  return true;
}

static void fresh_collection(Context *c, Token *name, Token *stop, Token *end) {
  Token *field = name->next->next, *value = field->next->next;
  /* A fresh literal can select a record from a union. Limit this fact
     to one exact read after a side-effect-free guard, before any writes. */
  if (is(value, "{") && value->next == stop && is(stop, ";") && is(stop->next, "if") &&
      is(stop->next->next, "(") && stop->next->next->child->kind == WORD &&
      !more(stop->next->next->child->next, NULL)) {
    Token *read = stop->next->next->next, *key = value->child;
    Binding *base = lookup(c, name->text, false);
    if (base && base->type && is(read, name->text) && is(read->next, ".") && is(read->next->next, field->text) &&
        key->kind == WORD && !is(key, "__proto__") && is(key->next, ":") &&
        key->next->next->kind == WORD && !more(key->next->next->next, NULL)) {
      Binding *item = lookup(c, key->next->next->text, false);
      Type declared = projected_member(c, base->type, field, 0), selected = BAD;
      if (item && array_type(c->ir, item->type) && c->ir->kinds[declared] == PULSEC_TK_UNION &&
          select_record(c->ir, declared, &selected, 0) && selected &&
          array_type(c->ir, without_undefined(c->ir, projected_member(c, selected, key, 0)))) {
        c->fresh_value = selected;
        c->fresh_read = read->next;
      }
    }
    return;
  }
  bool array = is(value, "[") && !more(value->child, NULL) && value->next == stop;
  if (!array && !(is(value, "new") && (is(value->next, "Set") || is(value->next, "Map")) &&
                  is(value->next->next, "(") && !more(value->next->next->child, NULL) &&
                  value->next->next->next == stop && !lookup(c, value->next->text, false) &&
                  !lexical_declaration(c, value->next)))
    return;
  Binding *base = lookup(c, name->text, false);
  if (!base || projected_member(c, base->type, field, 0) != UNKNOWN)
    return;
  unsigned budget = 4096;
  if (!stable_receiver(stop, end, name, field, &budget))
    return;
  Type collection = expression(c, value, stop);
  if (!collection)
    return;
  Refinement *r = NEW(c->scratch, Refinement);
  *r = (Refinement){base, field->text, collection, c->collections};
  c->collections = r;
}

/* A single loop write followed immediately by Promise.all can determine
   the awaited element without modeling arbitrary evolving array types. */
static void indexed_batch(Context *loop, Token *statement, Token *index, Token *end) {
  Token *header = statement->next, *body = header->next, *name = body->child;
  if (name->kind != WORD || is(name, index->text) || !is(name->next, "[") ||
      !is(name->next->child, index->text) || more(name->next->child->next, NULL) ||
      !is(name->next->next, "=") || mentions(header->child, NULL, name))
    return;
  Binding *list = lookup(loop, name->text, false);
  if (!list || !list->declaration || list->declaration->next->next->next->next != statement)
    return;
  Token *rhs = name->next->next->next, *stop = statement_end(rhs, NULL);
  if (more(after(stop), NULL) || mentions(rhs, stop, name))
    return;
  Token *consumer = body->next;
  if (!is(consumer, "const") || consumer->next->kind != WORD || !is(consumer->next->next, "="))
    return;
  Token *await = consumer->next->next->next, *call = await->next;
  if (!is(await, "await") || !is(call, "Promise") || !is(call->next, ".") || !is(call->next->next, "all"))
    return;
  Token *args = call->next->next->next;
  if (!is(args, "(") || !is(args->child, name->text) || more(args->child->next, NULL) ||
      !is(args->next, ";") || mentions(args->next, end, name))
    return;
  Type item = expression(loop, rhs, stop);
  if (item)
    list->type = container(loop, 0, item);
}

/* Definite assignment for a straight-line initializer with nested
   fallback expressions. Each path writes the same local exactly once. */
static Type assigned_value(Context *c, Token *local, Token *t, Token *end, unsigned depth) {
  if (depth >= 24 || !more(t, end))
    return BAD;
  if (is(t, "try") && is(t->next, "{") && is(t->next->next, "catch")) {
    Token *arg = t->next->next->next;
    Token *handler = is(arg, "(") ? arg->next : arg;
    if (!is(handler, "{") || more(handler->next, end))
      return BAD;
    Context caught = *c;
    if (is(arg, "(")) {
      Token *ex = arg->child;
      if (ex->kind != WORD || more(ex->next, NULL) || is(ex, local->text))
        return BAD;
      caught.scope = c->env;
      bind(&caught, ex, c->project->catch_any ? ANY : UNKNOWN, false, false);
    }
    Type normal = assigned_value(c, local, t->next->child, NULL, depth + 1);
    Type fallback = assigned_value(&caught, local, handler->child, NULL, depth + 1);
    return pair(c, normal, fallback, false);
  }
  if (!is(t, local->text) || !is(t->next, "=") || mentions(t->next->next, end, local))
    return BAD;
  Token *stop = statement_end(t, end);
  if (more(stop, end) && (!is(stop, ";") || more(stop->next, end)))
    return BAD;
  return expression(c, t->next->next, stop);
}

static bool error_constructor(Context *c, Token *name, Token *body) {
  Token *member = body->child, *params = member->next, *block = params->next;
  Token *base = name->next->next;
  if (!is(member, "constructor") || !is(params, "(") || !is(block, "{") || more(block->next, NULL) ||
      type_owner(c->origin, base) || lexical_declaration(c, base) || lookup(c, "Error", false))
    return false;
  Token *param = params->child;
  if (is(param, "public"))
    param = param->next;
  if (param->kind != WORD || !is(param->next, ":") || more(param->next->next->next, NULL) ||
      (!is(param->next->next, "unknown") && !is(param->next->next, "string")) ||
      is(param, "name") || is(param, "message") || is(param, "stack") || is(param, "constructor"))
    return false;
  Context local = *c;
  local.scope = c->env;
  local.block = block->child;
  local.parent = c;
  bind(&local, param, annotation(c, param->next->next, NULL), false, false);
  Token *call = block->child;
  if (is(call, "let") && call->next->kind == WORD && is(call->next->next, ";")) {
    Token *variable = call->next, *init = variable->next->next;
    call = find(init, NULL, "super");
    Type value = assigned_value(&local, variable, init, call, 0);
    if (!value)
      return false;
    bind(&local, variable, value, false, true);
  }
  if (!is(call, "super") || !is(call->next, "(") || more(after(call->next->next), NULL))
    return false;
  Type arg = expression(&local, call->next->child, NULL);
  return arg && assignable(c->ir, arg, STR);
}
