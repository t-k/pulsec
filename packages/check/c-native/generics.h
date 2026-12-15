/* Validate the entire alias, including inactive branches, before keeping
   the declaration for instantiation. Recursive applications must consume
   an array layer or a nonempty tuple prefix. */
typedef enum { ELEMENT, HEAD_REST, MAPPED } Pattern;
typedef struct {
  Pattern pattern;
  Token *name, *parameter, *head, *rest, *yes, *no;
  int readonly;
  bool recurse;
} GenericAlias;

static bool alias_result(GenericAlias *alias, Token *value, bool positive) {
  return is(value, alias->parameter->text) || is(value, "never") ||
         (positive && (is(value, alias->head->text) || (alias->rest && is(value, alias->rest->text))));
}

static GenericAlias *generic_alias(Context *c, Token *name, Token *end) {
  Token *param = name->next->next;
  if (!is(name->next, "<") || param->kind != WORD || !is(param->next, ">") ||
      !is(param->next->next, "=") || is(param, name->text))
    return NULL;
  GenericAlias *alias = NEW(c->scratch, GenericAlias);
  alias->name = name;
  alias->parameter = param;
  Token *rhs = param->next->next->next;
  if (is(rhs, "{") && rhs->next == end) {
    Token *key = rhs->child;
    alias->pattern = MAPPED;
    if (is(key, "-") && is(key->next, "readonly")) {
      alias->readonly = -1;
      key = key->next->next;
    } else if (is(key, "readonly")) {
      alias->readonly = 1;
      key = key->next;
    }
    if (!is(key, "[") || !is(key->next, ":"))
      return NULL;
    Token *k = key->child, *value = key->next->next;
    if (k->kind != WORD || is(k, param->text) || !is(k->next, "in") || !is(k->next->next, "keyof") ||
        !is(k->next->next->next, param->text) || more(k->next->next->next->next, NULL) ||
        !is(value, param->text) || !is(value->next, "[") || !is(value->next->child, k->text) ||
        more(value->next->child->next, NULL))
      return NULL;
    Token *tail = value->next->next;
    return more(is(tail, ";") ? tail->next : tail, NULL) ? NULL : alias;
  }
  if (!is(rhs, param->text) || !is(rhs->next, "extends"))
    return NULL;
  Token *pattern = rhs->next->next, *question;
  if (is(pattern, "Array") && !is(name, "Array") && !type_owner(c->origin, pattern) && !lookup(c, "Array", true) && !is(param, "Array") &&
      is(pattern->next, "<") && is(pattern->next->next, "infer")) {
    alias->pattern = ELEMENT;
    alias->head = pattern->next->next->next;
    if (!is(alias->head->next, ">"))
      return NULL;
    question = alias->head->next->next;
  } else if (is(pattern, "[") && is(pattern->child, "infer")) {
    alias->pattern = HEAD_REST;
    alias->head = pattern->child->next;
    Token *comma = alias->head->next;
    if (!is(comma, ",") || !is(comma->next, "...") || !is(comma->next->next, "infer"))
      return NULL;
    alias->rest = comma->next->next->next;
    if (alias->rest->kind != WORD || more(alias->rest->next, NULL) || is(alias->rest, param->text) ||
        is(alias->rest, alias->head->text) || is(alias->rest, name->text))
      return NULL;
    question = pattern->next;
  } else
    return NULL;
  if (!is(question, "?") || alias->head->kind != WORD || is(alias->head, param->text) || is(alias->head, name->text))
    return NULL;
  Token *yes = question->next, *colon = yes->next;
  if (is(yes, name->text) && is(colon, "<")) {
    alias->recurse = true;
    yes = colon->next;
    if (!is(yes, (alias->rest ? alias->rest : alias->head)->text) || !is(yes->next, ">"))
      return NULL;
    colon = yes->next->next;
  }
  alias->yes = yes;
  alias->no = colon->next;
  if (!is(colon, ":") || alias->no->next != end || !alias_result(alias, yes, true) ||
      !alias_result(alias, alias->no, false))
    return NULL;
  return alias;
}

static Type instantiate(Context *c, GenericAlias *alias, Type input, unsigned depth) {
  IR *ir = c->ir;
  if (!input || input == ANY || input == PARAM || depth >= 48 || ++ir->visits > 8192)
    return decline(c);
  if (input == NEVER)
    return NEVER;
  unsigned start = ir->a[input], count = ir->b[input];
  if (ir->kinds[input] == PULSEC_TK_UNION) {
    Type left = instantiate(c, alias, ir->elements[start], depth + 1);
    Type right = instantiate(c, alias, ir->elements[start + 1], depth + 1);
    return left == NEVER ? right : right == NEVER ? left : pair(c, left, right, false);
  }
  if (alias->pattern == MAPPED) {
    if (ir->kinds[input] != PULSEC_TK_RECORD || count > LIMIT - ir->np)
      return decline(c);
    unsigned first = ir->np;
    for (unsigned i = start; i < start + count; i++) {
      unsigned j = ir->np++;
      ir->keys[j] = ir->keys[i];
      ir->key_names[j] = ir->key_names[i];
      ir->props[j] = ir->props[i];
      ir->prop_flags[j] = ir->prop_flags[i];
      if (alias->readonly < 0)
        ir->prop_flags[j] &= ~PULSEC_FLAG_READONLY;
      if (alias->readonly > 0)
        ir->prop_flags[j] |= PULSEC_FLAG_READONLY;
    }
    return make(c, PULSEC_TK_RECORD, alias->name->text, first, count, 0);
  }
  Type head = BAD, rest = BAD;
  if (ir->kinds[input] == PULSEC_TK_TUPLE) {
    if (alias->pattern == ELEMENT) {
      head = NEVER;
      for (unsigned i = 0; i < count; i++)
        head = head == NEVER ? ir->elements[start + i] : pair(c, head, ir->elements[start + i], false);
    } else if (count) {
      head = ir->elements[start];
      rest = make(c, PULSEC_TK_TUPLE, "tuple", start + 1, count - 1, count - 1);
    }
  } else if (ir->kinds[input] == PULSEC_TK_ARRAY) {
    if (alias->pattern == ELEMENT && !(ir->flags[input] & PULSEC_FLAG_READONLY))
      head = start;
  } else if (input > UNKNOWN && ir->kinds[input] != PULSEC_TK_LITERAL)
    return decline(c);
  Token *branch = head ? alias->yes : alias->no;
  if (is(branch, "never"))
    return NEVER;
  if (is(branch, alias->parameter->text))
    return input;
  Type selected = is(branch, alias->head->text) ? head : rest;
  return alias->recurse ? instantiate(c, alias, selected, depth + 1) : selected;
}
