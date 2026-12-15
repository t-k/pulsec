/* Private library signatures for the expression lowerer. Callers resolve
   lexical bindings before consulting these tables. */
static bool arguments(Context *c, Token *args, Type *values, unsigned *count, unsigned capacity) {
  *count = 0;
  for (Token *t = args->child; more(t, NULL);) {
    if (*count >= capacity)
      return false;
    Token *comma = find(t, NULL, ",");
    Type v = expression(c, t, comma);
    if (!v)
      return false;
    values[(*count)++] = v;
    t = comma->next;
  }
  return true;
}

static Type construct(Context *c, Token *name, Token *args) {
  Type v[7] = {0};
  unsigned n;
  if (!arguments(c, args, v, &n, 7))
    return unmodeled(c);
  if (is(name, "Date")) {
    if (!n || (n == 1 && (v[0] == STR || v[0] == DATE)))
      return DATE;
    for (unsigned i = 0; i < n; i++)
      if (v[i] != NUMBER_TYPE)
        return unmodeled(c);
    return DATE;
  }
  if (is(name, "RegExp") && n >= 1 && n <= 2 && (v[0] == STR || v[0] == REGEXP) && (n == 1 || v[1] == STR))
    return REGEXP;
  if (is(name, "Uint8Array") && (n == 0 || (n == 1 && (v[0] == NUMBER_TYPE || v[0] == BYTES ||
      (c->ir->kinds[v[0]] == PULSEC_TK_ARRAY && c->ir->a[v[0]] == NUMBER_TYPE)))))
    return BYTES;
  return unmodeled(c);
}

static Type math_call(Context *c, Token *key, Token *args) {
  bool variadic = is(key, "max") || is(key, "min") || is(key, "hypot");
  bool unary = is(key, "abs") || is(key, "floor") || is(key, "ceil") || is(key, "round") ||
               is(key, "trunc") || is(key, "sqrt") || is(key, "sign") || is(key, "log") || is(key, "exp");
  bool binary = is(key, "pow") || is(key, "imul") || is(key, "atan2");
  Type v[32];
  unsigned n;
  if (!arguments(c, args, v, &n, 32) ||
      !(variadic || (unary && n == 1) || (binary && n == 2) || (is(key, "random") && !n)))
    return unmodeled(c);
  for (unsigned i = 0; i < n; i++)
    if (v[i] != NUMBER_TYPE)
      return unmodeled(c);
  return NUMBER_TYPE;
}

static Type builtin_method(Context *c, Type self, Token *key, Token *args) {
  Type v[3] = {0};
  unsigned n;
  if (!arguments(c, args, v, &n, 3))
    return unmodeled(c);
  if (self == DATE && !n) {
    if (is(key, "getTime") || is(key, "getUTCFullYear") || is(key, "valueOf") || is(key, "getFullYear") ||
        is(key, "getMonth") || is(key, "getDate") || is(key, "getDay") || is(key, "getUTCMilliseconds"))
      return NUMBER_TYPE;
    if (is(key, "toISOString") || is(key, "toUTCString") || is(key, "toString"))
      return STR;
  }
  if (self == REGEXP && n == 1 && v[0] == STR && is(key, "test"))
    return BOOLEAN;
  if (self == BYTES) {
    if (is(key, "set") && (n == 1 || (n == 2 && v[1] == NUMBER_TYPE)) &&
        (v[0] == BYTES || (c->ir->kinds[v[0]] == PULSEC_TK_ARRAY && c->ir->a[v[0]] == NUMBER_TYPE)))
      return VOID;
    for (unsigned i = 0; i < n; i++)
      if (v[i] != NUMBER_TYPE)
        return unmodeled(c);
    if (((is(key, "slice") || is(key, "subarray")) && n <= 2) || (is(key, "fill") && n >= 1))
      return BYTES;
  }
  if (self == STR || c->ir->literals[self]) {
    if (!n && (is(key, "toLowerCase") || is(key, "toUpperCase") || is(key, "trim") || is(key, "toString")))
      return STR;
    if (n <= 2 && (n < 2 || v[1] == NUMBER_TYPE)) {
      if (v[0] == STR && (is(key, "indexOf") || is(key, "lastIndexOf")))
        return NUMBER_TYPE;
      if (v[0] == STR && (is(key, "includes") || is(key, "startsWith") || is(key, "endsWith")))
        return BOOLEAN;
      if ((!n || v[0] == NUMBER_TYPE) && is(key, "slice"))
        return STR;
      if (n == 1 && v[0] == NUMBER_TYPE && is(key, "charCodeAt"))
        return NUMBER_TYPE;
    }
  }
  return unmodeled(c);
}

static Type object_builtin(Context *c, Token *name, Token **rest, Token *end) {
  Token *member = name->next->next;
  if (is(member, "getPrototypeOf") && is(member->next, "(")) {
    Token *args = member->next;
    Type value = expression(c, args->child, NULL);
    *rest = args->next;
    return value && value != VOID ? ANY : unmodeled(c);
  }
  if (!is(member, "prototype"))
    return unmodeled(c);
  Token *dot = member->next;
  *rest = dot;
  if (!more(dot, end) || !is(dot, "."))
    return OBJECT;
  Token *fn = dot->next, *call = fn->next->next;
  if (!is(fn, "toString") || !is(fn->next, ".") || !is(call, "call") || !is(call->next, "("))
    return unmodeled(c);
  Token *args = call->next;
  *rest = args->next;
  return expression(c, args->child, NULL) ? STR : unmodeled(c);
}
