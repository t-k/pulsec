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
  if (!returns(ir, sig) || !returns(ir, impl) || ir->b[sig] != ir->b[impl] || ir->optional[sig] > ir->optional[impl] ||
      !assignable(ir, returns(ir, sig), returns(ir, impl)))
    return false;
  for (unsigned i = 0; i < ir->b[sig]; i++)
    if (!assignable(ir, ir->elements[ir->a[sig] + i], ir->elements[ir->a[impl] + i]))
      return false;
  return true;
}
