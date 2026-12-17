/* Collect candidates only. A successful traversal is never a subtype proof.
   Calls recheck the instantiated signature, patterns recheck the bound. */
typedef struct {
  TypeParamEnv formal, actual;
  bool pattern;
  unsigned *variance;
} Inference;

static Type argument_tuple(Context *, Type *, unsigned);

static bool collect_candidates(Context *c, Inference env, Type expected, Type value, bool contra, unsigned depth) {
  IR *ir = c->ir;
  if (!expected || !value || depth >= 48 || ++ir->visits > ir->visit_limit)
    return false;
  for (unsigned i = 0; i < env.formal.count; i++) {
    if (env.formal.ids[i] != expected)
      continue;
    if (env.variance) {
      env.variance[i] |= contra ? INPUT : OUTPUT;
      if (env.variance[i] == (INPUT | OUTPUT))
        return false;
    }
    Type prior = env.actual.ids[i];
    if (!prior || prior == value)
      env.actual.ids[i] = value;
    else if (env.pattern)
      env.actual.ids[i] = pair(c, prior, value, contra);
    else if (!assignable(ir, value, prior) || !assignable(ir, prior, value))
      return false;
    return env.actual.ids[i] != BAD;
  }
  if (expected == value)
    return true;
  unsigned a = ir->a[expected], b = ir->a[value];
  if (ir->kinds[value] == PULSEC_TK_UNION && env.pattern)
    return collect_candidates(c, env, expected, ir->elements[b], contra, depth + 1) &&
           collect_candidates(c, env, expected, ir->elements[b + 1], contra, depth + 1);
  if (ir->kinds[expected] == PULSEC_TK_INTERSECTION)
    return collect_candidates(c, env, ir->elements[a], value, contra, depth + 1) &&
           collect_candidates(c, env, ir->elements[a + 1], value, contra, depth + 1);
  if (ir->kinds[expected] == PULSEC_TK_UNION && !env.pattern) {
    Type required = without_undefined(ir, expected);
    if (required && required != expected && value != UNDEFINED)
      return collect_candidates(c, env, required, value, contra, depth + 1);
  }
  if (ir->kinds[expected] == PULSEC_TK_ARRAY && ir->kinds[value] == PULSEC_TK_TUPLE)
    return collect_candidates(c, env, a, indexed_value(c, value, NUMBER_TYPE, 0), contra, depth + 1);
  if (ir->kinds[expected] != ir->kinds[value])
    return true;
  switch (ir->kinds[expected]) {
  case PULSEC_TK_RECORD:
    for (unsigned i = a; i < a + ir->b[expected]; i++) {
      Type field = property(ir, value, ir->key_names[i]);
      if (field && !collect_candidates(c, env, ir->props[i], field, contra, depth + 1))
        return false;
    }
    break;
  case PULSEC_TK_ARRAY:
    return collect_candidates(c, env, a, b, contra, depth + 1);
  case PULSEC_TK_NOMINAL:
    if (a == b && (a == PROMISE || a == PROMISE_LIKE || a == ITERATOR_TYPE || a == ITERATOR_OBJECT || a == SET || a == MAP))
      return collect_candidates(c, env, (Type)ir->masks[expected], (Type)ir->masks[value], contra, depth + 1);
    break;
  case PULSEC_TK_FUNCTION:
    if (ir->generic[value] || ir->overload[value] || ir->constructor[value] || ir->narrowed[value] || ir->narrowed[expected])
      return false;
    if (!collect_candidates(c, env, returns(ir, expected), returns(ir, value), contra, depth + 1))
      return false;
    if (env.pattern && ir->rest[expected]) {
      if (ir->b[expected] != 1 || ir->optional[value] || ir->rest[value])
        return false;
      Type args = argument_tuple(c, ir->elements + b, ir->b[value]);
      return collect_candidates(c, env, ir->elements[a], args, !contra, depth + 1);
    }
    contra = !contra;
    /* fall through */
  case PULSEC_TK_TUPLE:
    for (unsigned i = 0; i < ir->b[expected] && i < ir->b[value]; i++)
      if (!collect_candidates(c, env, ir->elements[a + i], ir->elements[b + i], contra, depth + 1))
        return false;
    break;
  }
  return true;
}

static bool infer_value(Context *c, const FunctionSlots *slots, TypeParamEnv actual, Type expected, Type value) {
  return collect_candidates(c, (Inference){.formal = slots->params, .actual = actual}, expected, value, false, 0);
}

static Type argument_tuple(Context *c, Type *items, unsigned count) {
  IR *ir = c->ir;
  if (count > LIMIT - ir->ne)
    return decline(c);
  unsigned start = ir->ne;
  for (unsigned i = 0; i < count; i++) {
    if (!items[i])
      return decline(c);
    ir->elements[ir->ne++] = items[i];
  }
  return make(c, PULSEC_TK_TUPLE, "tuple", start, count, count);
}

/* Tuple context changes the shape of a literal, never the obligation to
   check its entries. A spread expression requires a separate arity proof. */
static Type tuple_argument(Context *c, Token *array) {
  Type items[32];
  unsigned count = 0;
  for (Token *p = array->child; more(p, NULL);) {
    Token *end = find(p, NULL, ",");
    if (count == 32 || is(p, "...") || p == end)
      return decline(c);
    items[count++] = expression(c, p, end);
    p = end->next;
  }
  return argument_tuple(c, items, count);
}
