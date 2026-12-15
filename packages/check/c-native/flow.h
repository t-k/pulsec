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
  if (ir->rest[impl] || !returns(ir, sig) || !returns(ir, impl) || ir->b[sig] != ir->b[impl] || ir->optional[sig] > ir->optional[impl] ||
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
