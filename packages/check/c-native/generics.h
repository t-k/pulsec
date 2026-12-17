/* Validate the entire alias, including inactive branches, before keeping
   the declaration for instantiation. Recursive applications must consume
   an array layer or a nonempty tuple prefix. */
/* Two array parameters can be tested independently. Slots 0 and 1 are
   parameters, 2 and 3 are their respective inferred element types. */
typedef struct TypeExpr TypeExpr;
struct TypeExpr {
  enum { SLOT, ARRAY_OF, EITHER, INFER_ELEMENT, RECURSE, TUPLE_GUARD, EXCLUSION, DEFERRED_CALL } op;
  unsigned slot;
  Type guard;
  TypeExpr *left, *right;
};

typedef struct {
  Token *name, *vars[4], *at, *end;
  Context *context;
  bool guarded;
} AliasParser;

static bool consume_type(AliasParser *p, const char *text) {
  if (!more(p->at, p->end) || !is(p->at, text))
    return false;
  p->at = p->at->next;
  return true;
}

static bool primitive_set(IR *, Type, unsigned);

static TypeExpr *alias_expression(AliasParser *p, unsigned depth, bool conditional) {
  if (depth >= 32 || ++p->context->ir->visits > 8192 || !more(p->at, p->end))
    return NULL;
  TypeExpr *node = NEW(p->context->scratch, TypeExpr);
  Binding *target = lookup(p->context, p->at->text, true);
  if (conditional && is(p->at, "[")) {
    Token *test = p->at->child;
    if (more(test->next, NULL) || (!is(test, p->vars[0]->text) && !is(test, p->vars[1]->text)))
      return NULL;
    node->op = TUPLE_GUARD;
    node->slot = is(test, p->vars[1]->text);
    p->at = p->at->next;
    if (!consume_type(p, "extends") || !is(p->at, "[") || more(p->at->child->next, NULL))
      return NULL;
    Token *key = p->at->child;
    Binding *bound = lookup(p->context, key->text, true);
    if (!bound || !primitive_set(p->context->ir, bound->type, 0) ||
        is(key, p->vars[0]->text) || is(key, p->vars[1]->text))
      return NULL;
    node->guard = bound->type;
    p->at = p->at->next;
    bool outer = p->guarded;
    p->guarded = true;
    if (!consume_type(p, "?") || !(node->left = alias_expression(p, depth + 1, true)) ||
        !consume_type(p, ":") || !(node->right = alias_expression(p, depth + 1, true)))
      return NULL;
    p->guarded = outer;
    return node;
  }
  if ((target && target->binary_import) || is(p->at, "Exclude")) {
    if (is(p->at, p->name->text) || is(p->at, p->vars[0]->text) || is(p->at, p->vars[1]->text))
      return NULL;
    if (target && target->binary_import) {
      /* Without a guard, two modules can form an immediate alias cycle
         even when both declarations have the right arity. */
      if (!p->guarded)
        return NULL;
      node->op = DEFERRED_CALL;
    } else if (target || type_owner(p->context->origin, p->at))
      return NULL;
    else
      node->op = EXCLUSION;
    p->at = p->at->next;
    if (!consume_type(p, "<") || !(node->left = alias_expression(p, depth + 1, true)) ||
        !consume_type(p, ",") || !(node->right = alias_expression(p, depth + 1, true)) || !consume_type(p, ">"))
      return NULL;
  } else if (consume_type(p, "Array")) {
    node->op = ARRAY_OF;
    if (!consume_type(p, "<") || !(node->left = alias_expression(p, depth + 1, true)) || !consume_type(p, ">"))
      return NULL;
  } else if (consume_type(p, p->name->text)) {
    /* Recurse on a strict subterm of the first parameter only. */
    node->op = RECURSE;
    if (!p->vars[2] || !consume_type(p, "<") || !consume_type(p, p->vars[2]->text) ||
        !consume_type(p, ",") || !consume_type(p, p->vars[1]->text) || !consume_type(p, ">"))
      return NULL;
  } else {
    unsigned i = 0;
    while (i < 4 && !(p->vars[i] && is(p->at, p->vars[i]->text)))
      i++;
    if (i == 4)
      return NULL;
    p->at = p->at->next;
    node->slot = i;
    if (conditional && consume_type(p, "extends")) {
      if (i >= 2 || p->vars[i+2] || !consume_type(p, "Array") || !consume_type(p, "<") ||
          !consume_type(p, "infer") || p->at->kind != WORD || is(p->at, "Array") || is(p->at, p->name->text))
        return NULL;
      Token *element = p->at;
      for (unsigned j = 0; j < 4; j++)
        if (is(p->vars[j], element->text))
          return NULL;
      p->at = element->next;
      if (!consume_type(p, ">") || !consume_type(p, "?"))
        return NULL;
      node->op = INFER_ELEMENT;
      p->vars[i+2] = element;
      node->left = alias_expression(p, depth + 1, true);
      p->vars[i+2] = NULL;
      if (!node->left || !consume_type(p, ":") || !(node->right = alias_expression(p, depth + 1, true)))
        return NULL;
      return node;
    }
  }
  if (consume_type(p, "|")) {
    TypeExpr *either = NEW(p->context->scratch, TypeExpr);
    either->op = EITHER;
    either->left = node;
    either->right = alias_expression(p, depth + 1, false);
    return either->right ? either : NULL;
  }
  return node;
}

typedef struct { Type slots[4]; } TypeArgs;

/* Keep conditional tests closed over primitive unions. In particular,
   do not interpret a failed structural comparison as a negative guard. */
static bool primitive_set(IR *ir, Type type, unsigned depth) {
  if (depth >= 32 || ++ir->visits > ir->visit_limit)
    return false;
  if (ir->kinds[type] != PULSEC_TK_UNION)
    return (type >= UNDEFINED && type <= BIGINT) || type == NEVER;
  return primitive_set(ir, ir->elements[ir->a[type]], depth + 1) &&
         primitive_set(ir, ir->elements[ir->a[type] + 1], depth + 1);
}

static Type exclude_members(Context *c, Type source, Type filter) {
  IR *ir = c->ir;
  if (ir->kinds[source] != PULSEC_TK_UNION)
    return assignable(ir, source, filter) ? NEVER : source;
  Type a = exclude_members(c, ir->elements[ir->a[source]], filter);
  Type b = exclude_members(c, ir->elements[ir->a[source] + 1], filter);
  return a == NEVER ? b : b == NEVER ? a : pair(c, a, b, false);
}

static Type evaluate_alias(Context *c, TypeExpr *root, TypeExpr *node, TypeArgs args, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 48 || ++ir->visits > 8192)
    return decline(c);
  unsigned i = node->slot;
  Type type = args.slots[i];
  switch (node->op) {
  case DEFERRED_CALL:
    return decline(c);
  case TUPLE_GUARD:
    if (!primitive_set(ir, type, 0) || !primitive_set(ir, node->guard, 0))
      return decline(c);
    return evaluate_alias(c, root, assignable(ir, type, node->guard) ? node->left : node->right, args, depth + 1);
  case EXCLUSION: {
    Type source = evaluate_alias(c, root, node->left, args, depth + 1);
    Type filter = evaluate_alias(c, root, node->right, args, depth + 1);
    if (!primitive_set(ir, source, 0) || !primitive_set(ir, filter, 0))
      return decline(c);
    return exclude_members(c, source, filter);
  }
  case SLOT:
    return type;
  case ARRAY_OF:
    return container(c, 0, evaluate_alias(c, root, node->left, args, depth + 1));
  case EITHER: {
    Type a = evaluate_alias(c, root, node->left, args, depth + 1);
    Type b = evaluate_alias(c, root, node->right, args, depth + 1);
    return a == NEVER ? b : b == NEVER ? a : pair(c, a, b, false);
  }
  case RECURSE:
    return evaluate_alias(c, root, root, (TypeArgs){{args.slots[2], args.slots[1]}}, depth + 1);
  case INFER_ELEMENT:
    if (type == NEVER)
      return NEVER;
    if (ir->kinds[type] == PULSEC_TK_UNION) {
      args.slots[i] = ir->elements[ir->a[type]];
      Type a = evaluate_alias(c, root, node, args, depth + 1);
      args.slots[i] = ir->elements[ir->a[type] + 1];
      Type b = evaluate_alias(c, root, node, args, depth + 1);
      return a == NEVER ? b : b == NEVER ? a : pair(c, a, b, false);
    }
    if (ir->kinds[type] == PULSEC_TK_ARRAY && !(ir->flags[type] & PULSEC_FLAG_READONLY)) {
      args.slots[i+2] = ir->a[type];
      return evaluate_alias(c, root, node->left, args, depth + 1);
    }
    if (!type || (type > UNKNOWN && ir->kinds[type] != PULSEC_TK_LITERAL))
      return decline(c);
    return evaluate_alias(c, root, node->right, args, depth + 1);
  }
  return decline(c);
}

static bool shared_keys(Token *body, Token *a, Token *b) {
  Token *key = body->child;
  if (!is(key, "-") || !is(key->next, "readonly") || !is(key->next->next, "["))
    return false;
  Token *index = key->next->next, *k = index->child, *first = k->next->next;
  Token *second = first->next->next->next, *value = index->next->next;
  return k->kind == WORD && !is(k, a->text) && !is(k, b->text) && is(k->next, "in") &&
         is(first, "keyof") && is(first->next, a->text) && is(first->next->next, "&") &&
         is(second, "keyof") && is(second->next, b->text) && !more(second->next->next, NULL) &&
         is(index->next, ":") && is(value, a->text) && is(value->next, "[") &&
         is(value->next->child, k->text) && !more(value->next->child->next, NULL) &&
         (!more(value->next->next, NULL) || (is(value->next->next, ";") && !more(value->next->next->next, NULL)));
}

static Type common_fields(Context *c, Type a, Type b) {
  IR *ir = c->ir;
  if (ir->kinds[a] != PULSEC_TK_RECORD || ir->kinds[b] != PULSEC_TK_RECORD ||
      ir->b[a] > LIMIT - ir->np || (ir->b[b] && ir->keys[ir->a[b]] == PULSEC_KEY_INDEX_STRING))
    return decline(c);
  unsigned start = ir->np;
  for (unsigned i = ir->a[a]; i < ir->a[a] + ir->b[a]; i++) {
    if (ir->keys[i] == PULSEC_KEY_INDEX_STRING || (ir->prop_flags[i] & PULSEC_FLAG_OPTIONAL))
      return decline(c);
    if (property(ir, b, ir->key_names[i])) {
      unsigned j = ir->np++;
      ir->keys[j] = ir->keys[i];
      ir->key_names[j] = ir->key_names[i];
      ir->props[j] = ir->props[i];
    }
  }
  return make(c, PULSEC_TK_RECORD, "mapped", start, ir->np - start, 0);
}

typedef enum { ELEMENT, HEAD_REST, MAPPED, BINARY, SHARED_KEYS, PAYLOAD_UNION, TRANSPARENT } Pattern;
typedef struct {
  Pattern pattern;
  TypeExpr *expression;
  Binding *arms[2];
  Token *name, *parameter, *head, *rest, *yes, *no;
  Type head_bound, rest_bound;
  int readonly, optional;
  Token *remap;
  bool recurse, dictionary_guard, readonly_array;
} GenericAlias;

static bool alias_result(GenericAlias *alias, Token *value, bool positive) {
  return is(value, alias->parameter->text) || is(value, "never") ||
         (positive && (is(value, alias->head->text) || (alias->rest && is(value, alias->rest->text))));
}

static GenericAlias *generic_alias(Context *c, Token *name, Token *end) {
  Token *param = name->next->next;
  if (is(name->next, "<") && param->kind == WORD && is(param->next, ",")) {
    Token *second = param->next->next, *rhs = second->next->next->next;
    if (second->kind != WORD || is(param, second->text) || is(name, param->text) || is(name, second->text) ||
        !is(second->next, ">") || !is(second->next->next, "=") || is(param, "Array") || is(second, "Array") ||
        is(name, "Array") || type_owner(c->origin, &(Token){.text = "Array"}) || lookup(c, "Array", true))
      return NULL;
    GenericAlias *alias = NEW(c->scratch, GenericAlias);
    alias->name = name;
    if (is(rhs, "{") && rhs->next == end && shared_keys(rhs, param, second)) {
      alias->pattern = SHARED_KEYS;
      return alias;
    }
    Binding *left = lookup(c, rhs->text, true);
    if (left && left->payload && is(left->open_params->next, ",") && !is(rhs, param->text) &&
        !is(rhs, second->text)) {
      Token *bar = rhs->next->next->next->next->next->next;
      Token *right = bar->next;
      Binding *other = lookup(c, right->text, true);
      if (!is(bar, "|") || !other || other == left || !other->payload || !is(other->open_params->next, ",") ||
          is(right, param->text) || is(right, second->text))
        return NULL;
      for (unsigned i = 0; i < 2; i++) {
        Token *arg = (i ? right : rhs)->next;
        if (!is(arg, "<") || !is(arg->next, param->text) || !is(arg->next->next, ",") ||
            !is(arg->next->next->next, second->text) || !is(arg->next->next->next->next, ">") ||
            arg->next->next->next->next->next != (i ? end : bar))
          return NULL;
      }
      alias->pattern = PAYLOAD_UNION;
      alias->arms[0] = left;
      alias->arms[1] = other;
      return alias;
    }
    AliasParser parser = {name, {param, second}, rhs, end, c, false};
    alias->pattern = BINARY;
    alias->expression = alias_expression(&parser, 0, true);
    return alias->expression && parser.at == end ? alias : NULL;
  }
  if (!is(name->next, "<") || param->kind != WORD || !is(param->next, ">") ||
      !is(param->next->next, "=") || is(param, name->text))
    return NULL;
  GenericAlias *alias = NEW(c->scratch, GenericAlias);
  alias->name = name;
  alias->parameter = param;
  Token *rhs = param->next->next->next;
  Token *guard = rhs->next->next;
  if (is(guard, "|"))
    guard = guard->next;
  if (is(rhs, param->text) && is(rhs->next, "extends") && is(guard, "Record") &&
      !is(param, "Record") && !lookup(c, "Record", true) && !type_owner(c->origin, guard)) {
    const char *tokens[] = {"Record", "<", "string", ",", "unknown", ">", "|", "readonly", "unknown", "["};
    for (unsigned i = 0; i < sizeof(tokens) / sizeof(tokens[0]); i++) {
      if (!is(guard, tokens[i]))
        return NULL;
      if (is(guard, "[") && more(guard->child, NULL))
        return NULL;
      guard = guard->next;
    }
    alias->dictionary_guard = true;
  } else if (is(guard, "object"))
    guard = guard->next;
  else
    guard = NULL;
  if (is(rhs, param->text) && is(rhs->next, "extends") && guard && is(guard, "?") && is(guard->next, "{")) {
    rhs = guard->next;
    if (!is(rhs->next, ":") || !is(rhs->next->next, param->text) || rhs->next->next->next != end)
      return NULL;
    alias->recurse = true;
  }
  if (is(rhs, "{") && (alias->recurse || rhs->next == end)) {
    Token *key = rhs->child;
    alias->pattern = MAPPED;
    if (is(key, "-") && is(key->next, "readonly")) {
      alias->readonly = -1;
      key = key->next->next;
    } else if (is(key, "readonly")) {
      alias->readonly = 1;
      key = key->next;
    }
    if (!is(key, "["))
      return NULL;
    Token *k = key->child, *colon = key->next;
    if (is(colon, "?") || ((is(colon, "-") || is(colon, "+")) && is(colon->next, "?"))) {
      alias->optional = is(colon, "-") ? -1 : 1;
      colon = is(colon, "?") ? colon->next : colon->next->next;
    }
    if (!is(colon, ":"))
      return NULL;
    Token *value = colon->next;
    Token *as = k->next->next->next->next;
    if (is(as, "as")) {
      Token *op = as->next, *item = op->next->next;
      if ((!is(op, "Uppercase") && !is(op, "Lowercase") && !is(op, "Capitalize") && !is(op, "Uncapitalize")) ||
          lookup(c, op->text, true) || type_owner(c->origin, op) || is(op, k->text) || is(op, param->text) ||
          !is(op->next, "<") || !is(item, k->text) || !is(item->next, "&") || !is(item->next->next, "string") ||
          !is(item->next->next->next, ">") || more(item->next->next->next->next, NULL))
        return NULL;
      alias->remap = op;
    } else if (more(as, NULL))
      return NULL;
    if (alias->recurse) {
      if (!is(value, name->text) || !is(value->next, "<") || is(k, name->text))
        return NULL;
      value = value->next->next;
    }
    if (k->kind != WORD || is(k, param->text) || !is(k->next, "in") || !is(k->next->next, "keyof") ||
        !is(k->next->next->next, param->text) ||
        !is(value, param->text) || !is(value->next, "[") || !is(value->next->child, k->text) ||
        more(value->next->child->next, NULL))
      return NULL;
    Token *tail = value->next->next;
    if (alias->recurse) {
      if (!is(tail, ">"))
        return NULL;
      tail = tail->next;
    }
    return more(is(tail, ";") ? tail->next : tail, NULL) ? NULL : alias;
  }
  if (!is(rhs, param->text) || !is(rhs->next, "extends"))
    return NULL;
  Token *pattern = rhs->next->next, *question;
  if ((is(pattern, "Array") || is(pattern, "ReadonlyArray")) && !is(name, pattern->text) &&
      !type_owner(c->origin, pattern) && !lookup(c, pattern->text, true) && !is(param, pattern->text) &&
      is(pattern->next, "<") && is(pattern->next->next, "infer")) {
    alias->pattern = ELEMENT;
    alias->readonly_array = is(pattern, "ReadonlyArray");
    alias->head = pattern->next->next->next;
    if (!is(alias->head->next, ">"))
      return NULL;
    question = alias->head->next->next;
  } else if (is(pattern, "[") && is(pattern->child, "infer")) {
    alias->pattern = HEAD_REST;
    alias->head = pattern->child->next;
    Token *comma = alias->head->next;
    if (is(comma, "extends")) {
      Token *bound = comma->next;
      comma = type_delimiter(bound, NULL, ",");
      alias->head_bound = annotation(c, bound, comma);
      if (alias->head_bound < BOOLEAN || alias->head_bound > STR)
        return NULL;
    }
    if (!is(comma, ",") || !is(comma->next, "...") || !is(comma->next->next, "infer"))
      return NULL;
    alias->rest = comma->next->next->next;
    Token *tail = alias->rest->next;
    if (is(tail, "extends")) {
      Type bound = annotation(c, tail->next, NULL);
      if (c->ir->kinds[bound] != PULSEC_TK_ARRAY)
        return NULL;
      alias->rest_bound = c->ir->a[bound];
      if (alias->rest_bound < BOOLEAN || alias->rest_bound > STR)
        return NULL;
    } else if (more(tail, NULL))
      return NULL;
    if (alias->rest->kind != WORD || is(alias->rest, param->text) ||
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

static uint8_t mapped_flags(int readonly, int optional, uint8_t flags)
  _ensures(readonly < 0 ==> (return % 2u) == 0u)
  _ensures(readonly > 0 ==> (return % 2u) == 1u)
  _ensures(readonly == 0 ==> (return % 2u) == (flags % 2u))
  _ensures(optional < 0 ==> ((return / 2u) % 2u) == 0u)
  _ensures(optional > 0 ==> ((return / 2u) % 2u) == 1u)
  _ensures(optional == 0 ==> ((return / 2u) % 2u) == ((flags / 2u) % 2u))
  _ensures((return / 4u) == (flags / 4u))
{
  uint8_t ro = readonly < 0 ? 0u : readonly > 0 ? 1u : (uint8_t)(flags % 2u);
  uint8_t opt = optional < 0 ? 0u : optional > 0 ? 1u : (uint8_t)((flags / 2u) % 2u);
  uint8_t high = (uint8_t)(flags / 4u);
  return (uint8_t)(high * 4u + opt * 2u + ro);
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
    if (alias->recurse && ((input >= UNDEFINED && input <= BIGINT) || input == UNKNOWN || ir->literals[input]))
      return input;
    /* Leave the result unconstrained while the mapped argument is open.
       A later concrete instantiation replays the recursive mapping. */
    if (alias->recurse && !alias->remap && (ir->kinds[input] == PULSEC_TK_TYPE_PARAM || ir->projected_bound[input]))
      return make(c, PULSEC_TK_TYPE_PARAM, alias->name->text, ir->count, PULSEC_INVALID_ID, 0);
    if (alias->recurse && !alias->optional && !alias->remap && ir->kinds[input] == PULSEC_TK_ARRAY) {
      Type item = instantiate(c, alias, ir->a[input], depth + 1);
      Type array = container(c, 0, item);
      if (array)
        ir->flags[array] = mapped_flags(alias->readonly, alias->optional, ir->flags[input]);
      return array;
    }
    /* Structural interface records need not have a string index signature. */
    if (alias->dictionary_guard)
      return decline(c);
    if (ir->kinds[input] == PULSEC_TK_INTERSECTION && !alias->recurse && !alias->remap &&
        !alias->readonly && !alias->optional) {
      Token copy = {.text = "Copy"};
      return mapped_record(c, &copy, input, BAD, depth + 1);
    }
    if (ir->kinds[input] != PULSEC_TK_RECORD || count > LIMIT - ir->np)
      return decline(c);
    if (alias->remap) {
      if (alias->recurse)
        return decline(c);
      Field *fields = NULL;
      for (unsigned i = start; i < start + count; i++) {
        if (ir->keys[i] == PULSEC_KEY_INDEX_STRING)
          return decline(c);
        Token key = {.text = format(c->scratch, "'%s'", ir->key_names[i])};
        Type renamed = literal_type(c, &key, alias->remap->text);
        if (!renamed)
          return decline(c);
        for (Field *prev = fields; prev; prev = prev->next)
          if (eq(prev->key, ir->names[renamed]))
            return decline(c);
        Field *field = NEW(c->scratch, Field);
        *field = (Field){ir->names[renamed], ir->props[i], mapped_flags(alias->readonly, alias->optional, ir->prop_flags[i]), fields};
        fields = field;
      }
      return fields_record(c, fields, alias->name->text);
    }
    /* Reserve all sibling slots before descending into nested records. */
    unsigned first = ir->np;
    ir->np += count;
    for (unsigned i = start; i < start + count; i++) {
      unsigned j = first + i - start;
      ir->keys[j] = ir->keys[i];
      ir->key_names[j] = ir->key_names[i];
      ir->props[j] = alias->recurse ? instantiate(c, alias, ir->props[i], depth + 1) : ir->props[i];
      if (!ir->props[j])
        return decline(c);
      ir->prop_flags[j] = mapped_flags(alias->readonly, alias->optional, ir->prop_flags[i]);
    }
    return make(c, PULSEC_TK_RECORD, alias->name->text, first, count, 0);
  }
  if (alias->readonly_array && alias->recurse && ir->kinds[input] == PULSEC_TK_TYPE_PARAM)
    return make(c, PULSEC_TK_NOMINAL, "array element", LIMIT + ir->count, PULSEC_INVALID_ID, 0);
  Type head = BAD, rest = BAD;
  if (ir->kinds[input] == PULSEC_TK_TUPLE) {
    if (alias->pattern == ELEMENT) {
      head = NEVER;
      for (unsigned i = 0; i < count; i++)
        head = head == NEVER ? ir->elements[start + i] : pair(c, head, ir->elements[start + i], false);
    } else if (count) {
      head = ir->elements[start];
      /* Inferred bounds are tested against the entire slot. A union
         inside a tuple is not itself a distributive conditional. */
      for (unsigned i = 0; i < count; i++) {
        Type bound = i ? alias->rest_bound : alias->head_bound;
        Type value = ir->elements[start + i];
        if (!bound)
          continue;
        if (value == ANY || value == PARAM || ir->kinds[value] == PULSEC_TK_NOMINAL)
          return decline(c);
        if (!assignable(ir, value, bound)) {
          head = BAD;
          break;
        }
      }
      if (head)
        rest = make(c, PULSEC_TK_TUPLE, "tuple", start + 1, count - 1, count - 1);
    }
  } else if (ir->kinds[input] == PULSEC_TK_ARRAY) {
    if (alias->pattern == ELEMENT && (alias->readonly_array || !(ir->flags[input] & PULSEC_FLAG_READONLY)))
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
