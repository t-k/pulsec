/* Numeric templates keep a finite suffix language. A dynamic string is
   never assignable to a pattern without an explicit overlapping assertion. */
static Type number_template(Context *c, Type prefix, Type suffix, bool space) {
  if (!suffix)
    return BAD;
  for (Type i = FIRST_LOCAL; i < c->ir->count; i++)
    if (c->ir->suffix[i] == suffix && c->ir->prefix[i] == prefix && c->ir->space[i] == space)
      return i;
  Type id = make(c, PULSEC_TK_NOMINAL, "template", LIMIT + c->ir->count, STR, 0);
  if (id) {
    c->ir->prefix[id] = prefix;
    c->ir->suffix[id] = suffix;
    c->ir->space[id] = space;
    c->ir->strings[id] = true;
  }
  return id;
}

static bool template_depth_exhausted(unsigned depth, unsigned visits, unsigned visit_limit)
  _ensures(return == (depth >= 48u || visits > visit_limit))
{
  return depth >= 48u || visits > visit_limit;
}

static bool is_string_or_number_bound(Type bound)
  _ensures(return == (bound == NUMBER_TYPE || bound == STR))
{
  return bound == NUMBER_TYPE || bound == STR;
}

static bool is_string_template_leaf(uint8_t kind, Type type_param_bound, Type id)
  _ensures(return == (id == STR || (kind == PULSEC_TK_TYPE_PARAM && (type_param_bound == STR || type_param_bound == NUMBER_TYPE))))
{
  return id == STR || (kind == PULSEC_TK_TYPE_PARAM && (type_param_bound == STR || type_param_bound == NUMBER_TYPE));
}

static bool is_template_string_part(bool is_string, uint8_t kind, Type type_param_bound, Type id)
  _ensures(return == (is_string || id == STR || (kind == PULSEC_TK_TYPE_PARAM && type_param_bound == STR)))
{
  return is_string || id == STR || (kind == PULSEC_TK_TYPE_PARAM && type_param_bound == STR);
}

static Type string_template(Context *c, Type item, const char *prefix, const char *suffix, unsigned depth) {
  IR *ir = c->ir;
  if (template_depth_exhausted(depth, ++ir->visits, ir->visit_limit))
    return decline(c);
  if (item == NEVER)
    return NEVER;
  if (is_string_or_number_bound(ir->projected_bound[item])) {
    Type result = make(c, PULSEC_TK_NOMINAL, "template", LIMIT + ir->count, STR, 0);
    if (result)
      ir->deferred[result] = ir->strings[result] = true;
    return result;
  }
  if (ir->kinds[item] == PULSEC_TK_UNION) {
    Type a = string_template(c, ir->elements[ir->a[item]], prefix, suffix, depth + 1);
    Type b = string_template(c, ir->elements[ir->a[item] + 1], prefix, suffix, depth + 1);
    return pair(c, a, b, false);
  }
  if (ir->kinds[item] == PULSEC_TK_LITERAL && (ir->strings[item] || ir->masks[item] == ir->masks[NUMBER_TYPE])) {
    Token text = {.text = format(c->scratch, "'%s%s%s'", prefix, ir->names[item], suffix)};
    return literal_type(c, &text, NULL);
  }
  if (is_string_template_leaf(ir->kinds[item], ir->b[item], item)) {
    Type id = make(c, PULSEC_TK_NOMINAL, "template", LIMIT + ir->count, STR, 0);
    if (id)
      ir->strings[id] = true;
    return id;
  }
  return decline(c);
}

static Type template_type(Context *c, Token *t, bool declaration, Type expected) {
  if (!t->parts)
    return declaration ? literal_type(c, t, NULL) : STR;
  Token *first = t->parts, *second = first->next;
  Type initial = BAD, tail = BAD;
  for (Token *part = first; part; part = part->next) {
    Type value = declaration ? annotation(c, part->child, NULL) : expression(c, part->child, NULL);
    if (!value || value == SYMBOL_TYPE || (value == UNKNOWN && (declaration || c->project->lint)))
      return unmodeled(c);
    if (part == first)
      initial = value;
    if (part == second)
      tail = value;
  }
  if (!declaration && !c->project->lint && (!c->ir->strings[expected] || expected == STR))
    return STR;
  if (strchr(t->text, '\\'))
    return declaration ? unmodeled(c) : STR;
  size_t len = strlen(t->text);
  unsigned start = last(first->child, NULL)->next->start - t->start;
  if (start >= len)
    return unmodeled(c);
  if (!c->project->lint && declaration && !second && initial != NUMBER_TYPE) {
    const char *prefix = format(c->scratch, "%.*s", (int)(first->start - t->start - 1), t->text + 1);
    const char *suffix = format(c->scratch, "%.*s", (int)(len - start - 1), t->text + start);
    return string_template(c, initial, prefix, suffix, 0);
  }
  if (!c->project->lint && declaration && second && !second->next && initial != NUMBER_TYPE &&
      first->start == t->start + 1 && second->start >= t->start + start &&
      last(second->child, NULL)->next->start == t->start + len - 1) {
    IR *ir = c->ir;
    bool a = ir->kinds[initial] == PULSEC_TK_LITERAL && ir->strings[initial];
    bool b = ir->kinds[tail] == PULSEC_TK_LITERAL && ir->strings[tail];
    if (a && b) {
      Token text = {.text = format(c->scratch, "'%s%.*s%s'", ir->names[initial],
          (int)(second->start - t->start - start), t->text + start, ir->names[tail])};
      return literal_type(c, &text, NULL);
    }
    if (is_template_string_part(ir->strings[initial], ir->kinds[initial], ir->b[initial], initial) &&
        is_template_string_part(ir->strings[tail], ir->kinds[tail], ir->b[tail], tail)) {
      Type id = make(c, PULSEC_TK_NOMINAL, "template", LIMIT + ir->count, STR, 0);
      if (id)
        ir->deferred[id] = ir->strings[id] = true;
      return id;
    }
  }
  if (initial != NUMBER_TYPE)
    return declaration ? unmodeled(c) : STR;
  Type prefix = BAD;
  if (first->start != t->start + 1) {
    if (c->project->lint || second)
      return declaration ? unmodeled(c) : STR;
    Token text = {.text = format(c->scratch, "'%.*s'", (int)(first->start - t->start - 1), t->text + 1)};
    prefix = literal_type(c, &text, NULL);
    if (!prefix)
      return decline(c);
  }
  bool space = t->text[start] == ' ';
  start += space;
  if (second) {
    if (!declaration)
      return STR;
    if (second->next || second->start != t->start + start ||
        last(second->child, NULL)->next->start != t->start + len - 1 || !c->ir->literals[tail])
      return unmodeled(c);
    return number_template(c, BAD, tail, space);
  }
  if (start >= len)
    return unmodeled(c);
  Token literal = {.text = format(c->scratch, "'%.*s'", (int)(len - 1 - start), t->text + start)};
  return number_template(c, prefix, literal_type(c, &literal, NULL), space);
}
