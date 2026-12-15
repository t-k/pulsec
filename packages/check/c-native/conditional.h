/* Capture slots are scoped to one extends pattern. The second lowering
   substitutes candidates before the verified structural comparison. */
typedef struct Captures {
  Token *names[32];
  Type ids[32], values[32];
  Token *tuple, *rest_name;
  unsigned count, rest;
  bool substitute;
} Captures;

static bool has_capture(Token *start, Token *end, unsigned depth) {
  if (depth >= 48)
    return false;
  for (Token *p = start; more(p, end); p = p->next)
    if (is(p, "infer") || (p->child && has_capture(p->child, NULL, depth + 1)))
      return true;
  return false;
}

static Type capture_type(Context *c, Token *name, Token *end) {
  Captures *set = c->captures;
  if (!local_parameter(c, name) || (more(name->next, end) && !is(name->next, "extends")))
    return decline(c);
  for (unsigned i = 0; i < set->count; i++)
    if (is(name, set->names[i]->text)) {
      if (set->names[i] != name && (set->names[i] == set->rest_name || more(name->next, end) ||
                                    is(set->names[i]->next, "extends")))
        return decline(c);
      return set->substitute ? set->values[i] : set->ids[i];
    }
  if (set->count == 32 || set->substitute)
    return decline(c);
  Type bound = more(name->next, end) ? annotation(c, name->next->next, end) : PULSEC_INVALID_ID;
  if (!bound)
    return decline(c);
  unsigned i = set->count++;
  set->names[i] = name;
  return set->ids[i] = make(c, PULSEC_TK_TYPE_PARAM, name->text, c->ir->count, bound, 0);
}

static Token *conditional_colon(Token *yes, Token *end) {
  unsigned nested = 0, angles = 0;
  for (Token *t = yes; more(t, end); t = t->next) {
    if (is(t, "<"))
      angles++;
    else if (angles && is(t, ">"))
      angles--;
    else if (!angles && is(t, "?"))
      nested++;
    else if (!angles && is(t, ":")) {
      if (!nested)
        return t;
      nested--;
    }
  }
  return NULL;
}

static Type match_conditional(Context *c, Type input, Token *bound, Token *question, Token *end) {
  IR *ir = c->ir;
  if (!input || input == ANY || input == PARAM || !more(question, end))
    return decline(c);
  Token *colon = conditional_colon(question->next, end);
  if (!colon || colon == question->next || !more(colon->next, end))
    return decline(c);
  Context pattern = *c, yes = *c;
  yes.scope = yes.env;
  Captures *set = NEW(c->scratch, Captures);
  pattern.captures = set;
  Token *tuple = is(bound, "readonly") ? bound->next : bound;
  if (is(tuple, "[") && tuple->next == question)
    set->tuple = tuple;
  Type test = annotation(&pattern, bound, question);
  if (!test)
    return decline(c);
  bool open = open_graph(c, input) || (!set->count && open_graph(c, test));
  if (!open && set->count) {
    /* A string index alone supplies neither call signatures nor array methods. */
    bool record = ir->kinds[input] == PULSEC_TK_RECORD;
    if ((returns(ir, test) && (record || input == UNKNOWN)) ||
        (ir->kinds[test] == PULSEC_TK_ARRAY && (input == UNKNOWN ||
         (record && (!property(ir, input, "length") ||
          (ir->b[input] == 1 && ir->keys[ir->a[input]] == PULSEC_KEY_INDEX_STRING))))))
      return annotation(c, colon->next, end);
    unsigned variance[32] = {0};
    Inference env = {{set->ids, set->count}, {set->values, set->count}, true, variance};
    /* Pack only the captured slice. The second lowering expands it again
       and compares the original input, including readonly and both ends. */
    Type candidate = input;
    if (set->rest) {
      if (ir->kinds[input] != PULSEC_TK_TUPLE || ir->rest[input] || ir->optional[input] ||
          ir->kinds[test] != PULSEC_TK_TUPLE || set->rest > ir->b[test] || ir->b[test] > 64)
        return decline(c);
      unsigned fixed = ir->b[test] - 1, prefix = set->rest - 1;
      if (ir->b[input] < fixed)
        return annotation(c, colon->next, end);
      unsigned width = ir->b[input] - fixed;
      Type *items = ir->elements + ir->a[input], packed[64];
      for (unsigned i = 0; i <= fixed; i++)
        packed[i] = i < prefix ? items[i] : i == prefix ? argument_tuple(c, items + prefix, width)
                                                       : items[i - 1 + width];
      candidate = argument_tuple(c, packed, fixed + 1);
    }
    if (!collect_candidates(c, env, test, candidate, false, 0))
      return decline(c);
    for (unsigned i = 0; i < set->count; i++) {
      if (!set->values[i]) {
        if (ir->kinds[test] == PULSEC_TK_RECORD && ir->kinds[input] == PULSEC_TK_RECORD) {
          for (unsigned j = ir->a[test]; j < ir->a[test] + ir->b[test]; j++)
            if (!(ir->prop_flags[j] & PULSEC_FLAG_OPTIONAL) && !property(ir, input, ir->key_names[j]))
              return annotation(c, colon->next, end);
        }
        if (primitive_set(ir, input, 0) && (ir->kinds[test] == PULSEC_TK_ARRAY || returns(ir, test) ||
            (ir->kinds[test] == PULSEC_TK_RECORD && !assignable(ir, input, test))))
          return annotation(c, colon->next, end);
        return decline(c);
      }
      if (!satisfies_bound(ir, set->values[i], ir->b[set->ids[i]]))
        return annotation(c, colon->next, end);
    }
    set->substitute = true;
    test = annotation(&pattern, bound, question);
    if (!test)
      return decline(c);
  }
  for (unsigned i = 0; i < set->count; i++) {
    Binding *b = bind(&yes, set->names[i], open ? set->ids[i] : set->values[i], true, false);
    if (!b)
      return decline(c);
    b->type_param = true;
  }
  if (open) {
    if (!annotation(&yes, question->next, colon) || !annotation(c, colon->next, end))
      return decline(c);
    return deferred_conditional(c);
  }
  /* Compare a fixed captured rest tuple as its equivalent parameter list.
     Rest metadata alone cannot prove function compatibility. */
  if (returns(ir, test) && ir->rest[test]) {
    if (ir->b[test] != 1 || ir->constructor[test] || ir->narrowed[test])
      return decline(c);
    Type args = ir->elements[ir->a[test]];
    if (ir->kinds[args] != PULSEC_TK_TUPLE || ir->rest[args] || ir->b[args] > 32)
      return decline(c);
    test = callable(c, returns(ir, test), ir->elements + ir->a[args], ir->b[args]);
    if (!test)
      return decline(c);
  }
  if (assignable(ir, input, test))
    return annotation(&yes, question->next, colon);
  /* A failed comparison with an opaque string pattern does not prove
     that a concrete template is outside its language. */
  if (open_graph(c, test) || (ir->literals[input] && !set->count && !ir->literals[test] &&
      !primitive_set(ir, test, 0)))
    return decline(c);
  return annotation(c, colon->next, end);
}

/* Delimited string captures consume the first matching separator. Adjacent
   captures need UTF-16 splitting and cannot use this byte-oriented path. */
static Type template_capture(Context *c, Type input, Token *pattern, Token *question, Token *end) {
  IR *ir = c->ir;
  Token *colon = conditional_colon(question->next, end);
  bool open = open_graph(c, input);
  if (!colon || pattern->parts->start != pattern->start + 1 || strchr(pattern->text, '\\') ||
      (!open && (!ir->strings[input] || ir->kinds[input] != PULSEC_TK_LITERAL)))
    return decline(c);
  Context yes = *c;
  yes.scope = c->env;
  const char *rest = open ? NULL : ir->names[input];
  size_t len = strlen(pattern->text);
  for (Token *part = pattern->parts; part; part = part->next) {
    Token *name = part->child->next;
    if (!is(part->child, "infer") || !local_parameter(c, name) || more(name->next, NULL))
      return decline(c);
    size_t start = name->next->start - pattern->start;
    size_t stop = part->next ? part->next->start - pattern->start : len - 1;
    if (stop >= len || start > stop || (part->next ? start == stop : start != stop))
      return decline(c);
    Type captured;
    if (open) {
      captured = make(c, PULSEC_TK_TYPE_PARAM, name->text, ir->count, STR, 0);
    } else {
      const char *cut = rest + strlen(rest);
      if (part->next) {
        const char *sep = format(c->scratch, "%.*s", (int)(stop - start), pattern->text + start);
        cut = strstr(rest, sep);
        if (!cut)
          return annotation(c, colon->next, end);
      }
      Token text = {.text = format(c->scratch, "'%.*s'", (int)(cut - rest), rest)};
      captured = literal_type(c, &text, NULL);
      rest = cut + (stop - start);
    }
    Binding *slot = bind(&yes, name, captured, true, false);
    if (!captured || !slot)
      return decline(c);
    slot->type_param = true;
  }
  Type result = annotation(&yes, question->next, colon);
  if (!open)
    return result;
  return result && annotation(c, colon->next, end) ? deferred_conditional(c) : decline(c);
}
