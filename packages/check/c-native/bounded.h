/* Declaration-time facts for open types. These are not concrete IR types:
   an application that needs an actual property or result must still lower
   through the regular alias evaluator. */
typedef enum { INVALID_BOUND, UNBOUND, ROW, ROW_LIST, KEY_OF_ROW, DYNAMIC_FIELD } Bound;
typedef struct {
  Token *first, *second, *body, *ignored;
  Bound right;
} Bounds;

static bool take_token(Token **cursor, const char *word) {
  if (!is(*cursor, word))
    return false;
  *cursor = (*cursor)->next;
  return true;
}

static bool builtin_name(Context *c, Token *t, const char *word) {
  return is(t, word) && !lookup(c, word, true) && !type_owner(c->origin, t);
}

static bool dictionary(Context *c, Token *t, Token *end, bool empty) {
  if (!builtin_name(c, t, "Record"))
    return false;
  t = t->next;
  if (!take_token(&t, "<"))
    return false;
  if (empty) {
    if (!take_token(&t, "never"))
      return false;
  } else if (!take_token(&t, "string") || !take_token(&t, "|") || !take_token(&t, "number") ||
             !take_token(&t, "|") || !take_token(&t, "symbol"))
    return false;
  return take_token(&t, ",") && take_token(&t, "any") && take_token(&t, ">") && t == end;
}

static bool row_name(Context *c, Token *name) {
  Token *d = type_declaration(c->origin, name);
  return is(d, "type") && is(d->next->next, "=") &&
         dictionary(c, d->next->next->next, statement_end(d, NULL), false);
}

static bool plain_union(Context *c, Token *name) {
  Token *d = type_declaration(c->origin, name);
  if (!is(d, "type") || !is(d->next->next, "="))
    return false;
  Token *at = d->next->next->next, *end = statement_end(d, NULL);
  for (;;) {
    Token *bar = type_delimiter(at, end, "|");
    if (!(at->next == bar && (is(at, "boolean") || is(at, "number") || is(at, "null") ||
          is(at, "undefined") || is(at, "void"))) &&
        !(is(at, "any") && is(at->next, "[") && !more(at->next->child, NULL) && at->next->next == bar) &&
        !dictionary(c, at, bar, true))
      return false;
    if (bar == end)
      return true;
    at = bar->next;
  }
}

static bool parameter_name(Token *name) {
  return name->kind == WORD && !is(name, "Array") &&
         !is(name, "Promise") && !is(name, "Function") && !is(name, "RegExp") && !is(name, "Omit") &&
         !is(name, "any") && !is(name, "string") && !is(name, "number") && !is(name, "never") &&
         !is(name, "unknown") && !is(name, "boolean") && !is(name, "symbol") && !is(name, "object") &&
         !is(name, "void") && !is(name, "undefined") && !is(name, "null") && !is(name, "bigint");
}

static bool local_parameter(Context *c, Token *name) {
  return parameter_name(name) && !type_owner(c->origin, name);
}

static bool list_bound(Context *c, Token **cursor, Token **ignored) {
  Token *t = *cursor;
  if (!builtin_name(c, t, "Array") || !is(t->next, "<") || !row_name(c, t->next->next))
    return false;
  t = t->next->next->next;
  if (!take_token(&t, "|") || !plain_union(c, t) || !is(t->next, ">"))
    return false;
  *ignored = t;
  *cursor = t->next->next;
  return true;
}

static bool read_bounds(Context *c, Token *t, Bounds *b) {
  if (!take_token(&t, "<") || !local_parameter(c, t))
    return false;
  b->first = t;
  t = t->next;
  if (!take_token(&t, "extends") || !row_name(c, t))
    return false;
  t = t->next;
  if (!take_token(&t, ",") || !local_parameter(c, t) || is(t, b->first->text))
    return false;
  b->second = t;
  t = t->next;
  if (!take_token(&t, "extends"))
    return false;
  if (take_token(&t, "keyof")) {
    if (!take_token(&t, b->first->text))
      return false;
    b->right = KEY_OF_ROW;
  } else if (row_name(c, t)) {
    b->right = ROW;
    t = t->next;
  } else if (list_bound(c, &t, &b->ignored))
    b->right = ROW_LIST;
  else
    return false;
  take_token(&t, ",");
  if (!take_token(&t, ">"))
    return false;
  b->body = t;
  return true;
}

typedef struct {
  Context *c;
  Bounds bounds;
  Token *key, *head, *tail;
  Bound head_bound, tail_bound;
  Token *list;
} Symbolic;

static bool shared_domain(Symbolic s, Token **at) {
  return take_token(at, "keyof") && take_token(at, s.bounds.first->text) && take_token(at, "&") &&
         take_token(at, "keyof") && take_token(at, s.bounds.second->text);
}

static Bound symbolic_type(Symbolic s, Token **cursor, unsigned depth);

static Bound symbolic_atom(Symbolic s, Token **cursor, unsigned depth) {
  Context *c = s.c;
  Token *name = *cursor, *t = name->next;
  Bound result = INVALID_BOUND;
  if (is(name, s.bounds.first->text) || is(name, s.bounds.second->text)) {
    result = is(name, s.bounds.first->text) ? ROW : s.bounds.right;
    if (is(t, "[")) {
      if (!s.key || !is(t->child, s.key->text) || more(t->child->next, NULL))
        return INVALID_BOUND;
      t = t->next;
      result = DYNAMIC_FIELD;
    }
  } else if (is(s.head, name->text))
    result = s.head_bound;
  else if (is(s.tail, name->text))
    result = s.tail_bound;
  else if (is(name, "{") && s.bounds.right == ROW && !s.key) {
    Token *field = name->child;
    if (!take_token(&field, "-") || !take_token(&field, "readonly") || !is(field, "["))
      return INVALID_BOUND;
    Token *key = field->child, *domain = key->next;
    if (!local_parameter(c, key) || is(key, s.bounds.first->text) || is(key, s.bounds.second->text) ||
        !take_token(&domain, "in") || !shared_domain(s, &domain) || more(domain, NULL))
      return INVALID_BOUND;
    s.key = key;
    field = field->next;
    if (!take_token(&field, ":") || !symbolic_type(s, &field, depth + 1))
      return INVALID_BOUND;
    take_token(&field, ";");
    if (more(field, NULL))
      return INVALID_BOUND;
    result = ROW;
  } else if (builtin_name(c, name, "Omit") && s.bounds.right == ROW) {
    if (!take_token(&t, "<") || !(take_token(&t, s.bounds.first->text) || take_token(&t, s.bounds.second->text)) ||
        !take_token(&t, ",") || !shared_domain(s, &t) || !take_token(&t, ">"))
      return INVALID_BOUND;
    result = ROW;
  } else if (is(t, "<")) {
    Token *d = type_declaration(c->origin, name);
    if (!is(d, "type") || depth >= 32)
      return INVALID_BOUND;
    Bounds other;
    bool constrained = read_bounds(c, d->next->next, &other);
    if (!constrained) {
      GenericAlias *g = generic_alias(c, d->next, statement_end(d, NULL));
      if (!g || g->pattern != BINARY)
        return INVALID_BOUND;
    } else if (!is(other.body, "=") || other.right == KEY_OF_ROW)
      return INVALID_BOUND;
    t = t->next;
    Bound a = symbolic_type(s, &t, depth + 1);
    if (!a || !take_token(&t, ","))
      return INVALID_BOUND;
    Token *second = t;
    Bound b = symbolic_type(s, &t, depth + 1);
    if (!b || !is(t, ">"))
      return INVALID_BOUND;
    if (constrained) {
      if (a != ROW && a != DYNAMIC_FIELD)
        return INVALID_BOUND;
      if (other.right == ROW_LIST) {
        if (b != ROW_LIST || !s.tail || !is(second, s.tail->text) || second->next != t ||
            !is(s.list, other.ignored->text))
          return INVALID_BOUND;
      } else if (b != ROW && b != DYNAMIC_FIELD)
        return INVALID_BOUND;
      /* A forward edge is guarded by a mapped field. Other references
         must point backwards or consume a strictly shorter tuple. */
      if (!s.key && other.right != ROW_LIST && d->start >= s.bounds.first->start)
        return INVALID_BOUND;
    }
    t = t->next;
    /* A row constraint on the arguments says nothing about the result.
       Only a previously proved declaration can supply a row accumulator. */
    Binding *proven = lookup(c, name->text, true);
    result = proven && c->ir->kinds[proven->type] == PULSEC_TK_NOMINAL &&
             c->ir->a[proven->type] == DECL_ONLY && c->ir->b[proven->type] == ROW ? ROW : UNBOUND;
  } else if (plain_union(c, name))
    result = UNBOUND;
  *cursor = t;
  return result;
}

static Bound symbolic_type(Symbolic s, Token **cursor, unsigned depth) {
  if (depth >= 32 || ++s.c->ir->visits > s.c->ir->visit_limit || !more(*cursor, NULL))
    return INVALID_BOUND;
  Token *subject = *cursor, *t = subject;
  Bound left = symbolic_atom(s, &t, depth);
  if (!left)
    return INVALID_BOUND;
  if (take_token(&t, "extends")) {
    Symbolic yes = s;
    if (is(t, "[") && left == ROW_LIST && !s.head) {
      Token *item = t->child;
      if (!take_token(&item, "infer") || !local_parameter(s.c, item))
        return INVALID_BOUND;
      yes.head = item;
      item = item->next;
      if (!take_token(&item, ",") || !take_token(&item, "...") || !take_token(&item, "infer") ||
          !local_parameter(s.c, item) || is(item, yes.head->text))
        return INVALID_BOUND;
      yes.tail = item;
      item = item->next;
      take_token(&item, ",");
      if (more(item, NULL) || is(yes.tail, s.bounds.first->text) || is(yes.tail, s.bounds.second->text) ||
          is(yes.head, s.bounds.first->text) || is(yes.head, s.bounds.second->text))
        return INVALID_BOUND;
      yes.head_bound = yes.tail_bound = UNBOUND;
      t = t->next;
    } else if (is(s.head, subject->text) && row_name(s.c, t)) {
      yes.head_bound = ROW;
      t = t->next;
    } else if (is(s.tail, subject->text) && is(t, "Array")) {
      if (!list_bound(s.c, &t, &yes.list))
        return INVALID_BOUND;
      yes.tail_bound = ROW_LIST;
    } else if (builtin_name(s.c, t, "Array") || builtin_name(s.c, t, "Promise")) {
      t = t->next;
      if (!take_token(&t, "<") || !take_token(&t, "any") || !take_token(&t, ">"))
        return INVALID_BOUND;
    } else if (row_name(s.c, t) || plain_union(s.c, t) || builtin_name(s.c, t, "RegExp") ||
               builtin_name(s.c, t, "Function") || is(t, "null"))
      t = t->next;
    else if (!symbolic_atom(s, &t, depth))
      return INVALID_BOUND;
    if (!take_token(&t, "?"))
      return INVALID_BOUND;
    Bound a = symbolic_type(yes, &t, depth + 1);
    if (!a || !take_token(&t, ":"))
      return INVALID_BOUND;
    Bound b = symbolic_type(s, &t, depth + 1);
    if (!b)
      return INVALID_BOUND;
    left = a == b ? a : UNBOUND;
  } else if (is(t, "|") || is(t, "&")) {
    bool intersection = is(t, "&");
    t = t->next;
    Bound right = symbolic_type(s, &t, depth + 1);
    if (!right)
      return INVALID_BOUND;
    left = intersection && left == ROW && right == ROW ? ROW : UNBOUND;
  }
  *cursor = t;
  return left;
}

static Bound bounded_alias(Context *c, Token *name, Token *end) {
  Symbolic s = {.c = c};
  if (c->origin != c->m || c->depth != 1 || !read_bounds(c, name->next, &s.bounds) ||
      s.bounds.right == KEY_OF_ROW || !is(s.bounds.body, "="))
    return INVALID_BOUND;
  Token *t = s.bounds.body->next;
  Bound result = symbolic_type(s, &t, 0);
  return t == end ? result : INVALID_BOUND;
}

/* Generic call signatures with a dependent index or a variadic tuple.
   Keep the originating result declaration for assertion compatibility. */
static bool named_arg(Token **cursor, Token **names, unsigned count) {
  Token *name = *cursor;
  if (name->kind != WORD || is(name, "this") || !is(name->next, ":"))
    return false;
  for (unsigned i = 0; i < count; i++)
    if (is(name, names[i]->text))
      return false;
  names[count] = name;
  *cursor = name->next->next;
  return true;
}

static Type open_signature(Context *c, Token *start, Token *end, bool method) {
  Bounds b;
  if (!read_bounds(c, start, &b) || !is(b.body, "("))
    return BAD;
  Token *arg = b.body->child, *names[4], *ret = b.body->next;
  if (!take_token(&ret, method ? ":" : "=>") || !named_arg(&arg, names, 0) || !take_token(&arg, b.first->text))
    return BAD;
  unsigned tag;
  Token *result = NULL;
  if (b.right == KEY_OF_ROW && !method) {
    if (!take_token(&arg, ",") || !named_arg(&arg, names, 1) || !take_token(&arg, "keyof") ||
        !take_token(&arg, b.first->text) || !take_token(&arg, ",") || !named_arg(&arg, names, 2) ||
        !take_token(&arg, b.first->text) || !is(arg, "[") || !is(arg->child, b.second->text) ||
        more(arg->child->next, NULL))
      return BAD;
    arg = arg->next;
    if (!take_token(&arg, ",") || !named_arg(&arg, names, 3) || !take_token(&arg, "string") ||
        !take_token(&ret, "any"))
      return BAD;
    tag = INDEX_CALLBACK;
  } else if (b.right == ROW_LIST) {
    Token *ignored = b.ignored;
    if (method && (!take_token(&arg, "|") || !take_token(&arg, ignored->text)))
      return BAD;
    if (!take_token(&arg, ",") || !take_token(&arg, "...") || !named_arg(&arg, names, 1) ||
        !take_token(&arg, b.second->text))
      return BAD;
    result = type_declaration(c->origin, ret);
    Bounds dest;
    if (!is(result, "type") || !read_bounds(c, result->next->next, &dest) || dest.right != ROW_LIST ||
        !is(dest.ignored, ignored->text) || !is(dest.body, "="))
      return BAD;
    ret = ret->next;
    if (!take_token(&ret, "<") || !take_token(&ret, b.first->text) ||
        !take_token(&ret, ",") || !take_token(&ret, b.second->text) || !take_token(&ret, ">"))
      return BAD;
    tag = method ? OPEN_METHOD : OPEN_REST;
  } else
    return BAD;
  take_token(&arg, ",");
  if (more(arg, NULL) || ret != end)
    return BAD;
  Type id = make(c, PULSEC_TK_NOMINAL, "generic signature", tag, PULSEC_INVALID_ID, 0);
  if (id)
    c->ir->generic[id] = result;
  return id;
}

static bool is_nominal_with_tag(uint8_t kind, uint32_t nominal_id, uint32_t tag)
  _ensures(return == (kind == PULSEC_TK_NOMINAL && nominal_id == tag))
{
  return kind == PULSEC_TK_NOMINAL && nominal_id == tag;
}

static bool tagged(IR *ir, Type type, unsigned tag) {
  return is_nominal_with_tag(ir->kinds[type], ir->a[type], tag);
}

static Type signature_alias(Context *c, Token *name) {
  Token *decl = type_declaration(c->origin, name);
  if (!is(decl, "type") || !is(decl->next->next, "="))
    return BAD;
  return open_signature(c, decl->next->next->next, statement_end(decl, NULL), false);
}

static Type callable_interface(Context *c, Token *body) {
  Token *member = body->child, *semi = find(member, NULL, ";");
  Type sig = open_signature(c, member, semi, true);
  if (!sig)
    return decline(c);
  for (member = semi->next; more(member, NULL); member = semi->next) {
    if (member->kind != WORD)
      return decline(c);
    for (Token *prev = find(body->child, NULL, ";")->next; prev != member; prev = find(prev, NULL, ";")->next)
      if (++c->ir->visits > c->ir->visit_limit || is(prev, member->text))
        return decline(c);
    semi = find(member, NULL, ";");
    Token *colon = member->next;
    if (is(colon, "(")) {
      Token *param = colon->child;
      if (param->kind != WORD || is(param, "this") || !is(param->next, "?") || !is(param->next->next, ":") ||
          more(param->next->next->next->next, NULL) ||
          !tagged(c->ir, signature_alias(c, param->next->next->next), INDEX_CALLBACK))
        return decline(c);
      colon = colon->next;
    }
    if (!is(colon, ":") || colon->next->next != semi)
      return decline(c);
    Type field = signature_alias(c, colon->next);
    if (!tagged(c->ir, field, OPEN_REST) || c->ir->generic[field] != c->ir->generic[sig])
      return decline(c);
  }
  return sig;
}

/* An open callback can only be called with a dynamic receiver here.
   For a concrete receiver we would have to infer its actual key set. */
static Type indexed_call(Context *c, Token *args) {
  Token *at = args->child;
  for (unsigned i = 0; i < 4; i++) {
    Token *comma = find(at, NULL, ",");
    Type value = expression(c, at, comma);
    if ((i == 0 || i == 2) ? value != ANY : value != STR)
      return decline(c);
    at = comma->next;
  }
  return more(at, NULL) ? decline(c) : ANY;
}

static bool contextual_names(Context *inner, Token *params, Type *types, unsigned count) {
  Token *at = params->child;
  inner->scope = inner->env;
  for (unsigned i = 0; i < count; i++) {
    if (at->kind != WORD || is(at, "this") || !types[i])
      return false;
    bind(inner, at, types[i], false, false);
    at = at->next;
    if (i + 1 < count && !take_token(&at, ","))
      return false;
  }
  return !more(at, NULL);
}

static bool indexed_arrow(Context *c, Token *params, Token *end) {
  if (!is(params, "(") || !is(params->next, "=>") || !is(params->next->next, "{") ||
      params->next->next->next != end || c->usage)
    return false;
  Context inner = *c;
  Type row = make(c, PULSEC_TK_NOMINAL, "T", ROW_PARAM, PULSEC_INVALID_ID, 0);
  Type types[] = {row, make(c, PULSEC_TK_NOMINAL, "keyof T", KEY_TYPE, row, 0),
                  make(c, PULSEC_TK_NOMINAL, "T[K]", FIELD_PARAM, row, 0)};
  if (!contextual_names(&inner, params, types, 3))
    return false;
  inner.loop = inner.in_switch = inner.async = false;
  inner.in_function = true;
  inner.inferred = NULL;
  inner.result = ANY;
  inner.function_body = params->next->next->child;
  statements(&inner, inner.function_body, NULL);
  return true;
}

/* A contextual rest tuple has no fixed length. For reduce with an
   explicit any seed, only the accumulator is dynamic. */
static Type rest_reduction(Context *c, Token *args) {
  Token *params = args->child;
  if (!is(params, "(") || !is(params->next, "=>"))
    return decline(c);
  Token *body = params->next->next, *comma = find(body, NULL, ",");
  if (!is(comma, ",") || expression(c, comma->next, NULL) != ANY || is(body, "{"))
    return decline(c);
  Context inner = *c;
  Type types[] = {ANY, UNKNOWN};
  if (!contextual_names(&inner, params, types, 2) || expression(&inner, body, comma) != ANY)
    return decline(c);
  return ANY;
}

static Type variadic_arrow(Context *c, Token *params, Token *end) {
  Token *name = params->child->next;
  if (name->kind != WORD || more(name->next, NULL) || c->usage)
    return decline(c);
  Context inner = *c;
  inner.scope = c->env;
  inner.async = false;
  Type tuple = make(c, PULSEC_TK_NOMINAL, "rest tuple", REST_PARAM, PULSEC_INVALID_ID, 0);
  bind(&inner, name, tuple, false, false);
  return expression(&inner, params->next->next, end) == ANY ? c->result : decline(c);
}

/* Even any fails an impossible constraint. Require a concrete witness
   in a named union before admitting any in a constrained slot. */
static bool inhabited_bound(Module *module, Token *name, unsigned depth) {
  if (is(name, "string") || is(name, "number") || is(name, "boolean") || is(name, "unknown"))
    return true;
  if (!module || depth >= 4)
    return false;
  Module *owner = type_owner(module, name);
  Token *decl = owner ? type_declaration(owner, name) : NULL;
  if (!is(decl, "type") || !is(decl->next->next, "="))
    return false;
  Token *first = decl->next->next->next, *end = statement_end(decl, NULL);
  if (is(first, "|"))
    first = first->next;
  if (first->next != end && !is(first->next, "|"))
    return false;
  return first->kind == STRING || is(first, "{") ||
         (first->kind == WORD && inhabited_bound(owner, first, depth + 1));
}

/* An open interface application is well formed independently of the
   member types checked by its owner. Only unconstrained slots can take
   an arbitrary parameter. Never use this evidence as an instance type. */
static bool open_interface_alias(Context *c, Token *name, Token *end) {
  Token *param = name->next->next, *at = param->next;
  if (!local_parameter(c, param) || is(param, name->text) || !take_token(&at, ">") || !take_token(&at, "="))
    return false;
  bool applied = false;
  do {
    if (is(at, param->text)) {
      at = at->next;
      continue;
    }
    Binding *target = lookup(c, at->text, true);
    if (!target || target->payload || !target->open_params || !is(at->next, "<"))
      return false;
    Token *slot = target->open_params;
    at = at->next->next;
    if (is(at, ">"))
      return false;
    Token *next = type_delimiter(slot, NULL, ">");
    while (!is(slot, ">")) {
      if (slot->kind != WORD || ++c->ir->visits > c->ir->visit_limit)
        return false;
      Token *comma = type_delimiter(slot, next, ",");
      Token *def = type_delimiter(slot, comma, "=");
      if (is(at, ">")) {
        if (def == comma)
          return false;
      } else {
        if (is(slot->next, "extends")) {
          if (!is(at, "any") || slot->next->next->kind != WORD || slot->next->next->next != def ||
              !inhabited_bound(target->module, slot->next->next, 0))
            return false;
        } else if (slot->next != def || !(is(at, param->text) || is(at, "unknown") || is(at, "any")))
          return false;
        at = at->next;
        if (!is(at, ">") && !take_token(&at, ","))
          return false;
      }
      slot = comma == next ? next : comma->next;
    }
    if (!take_token(&at, ">"))
      return false;
    applied = true;
  } while (take_token(&at, "|"));
  return applied && at == end;
}

/* Re-lower members in their lexical environment. Actual arguments are
   evaluated in the caller, before introducing any formal parameters. */
typedef struct FactoryBound {
  Type value, result;
  struct FactoryBound *next;
} FactoryBound;

static bool pending_bound(IR *, Type, Type);

static bool readonly_flag_incompatible(uint8_t value_flags, uint8_t target_flags)
  _ensures(return == (((value_flags & PULSEC_FLAG_READONLY) != 0) && ((target_flags & PULSEC_FLAG_READONLY) == 0)))
{
  return ((value_flags & PULSEC_FLAG_READONLY) != 0) && ((target_flags & PULSEC_FLAG_READONLY) == 0);
}

static bool field_override(Context *c, Type value, Type target) {
  IR *ir = c->ir;
  Type upper = ir->projected_bound[value];
  if (assignable(ir, value, target) || (upper && upper != ANY && assignable(ir, upper, target)))
    return true;
  if (ir->kinds[value] == PULSEC_TK_TUPLE && ir->rest[value]) {
    Type tuple = without_undefined(ir, target);
    if (ir->kinds[tuple] != PULSEC_TK_TUPLE || !ir->rest[tuple] || ir->b[tuple] != ir->b[value] ||
        ir->optional[tuple] != ir->optional[value] ||
        readonly_flag_incompatible(ir->flags[value], ir->flags[tuple]))
      return false;
    for (unsigned i = 0; i < ir->b[value]; i++) {
      Type item = ir->elements[ir->a[value] + i], bound = ir->projected_bound[item];
      Type expected = ir->elements[ir->a[tuple] + i];
      if (bound == ANY || ir->rest[item] ||
          (!assignable(ir, bound ? bound : item, expected) && !pending_bound(ir, item, expected)))
        return false;
    }
    return true;
  }
  if (!returns(ir, target) || !ir->rest[target] || ir->b[target] != 1 || ir->constructor[target] ||
      ir->generic[target] || ir->narrowed[target])
    return false;
  Type args = ir->elements[ir->a[target]];
  if (ir->kinds[args] != PULSEC_TK_ARRAY || ir->a[args] != ANY || !value)
    return false;
  if (ir->kinds[value] == PULSEC_TK_UNION) {
    Type a = ir->elements[ir->a[value]], b = ir->elements[ir->a[value] + 1];
    if (ir->kinds[a] == PULSEC_TK_UNION || ir->kinds[b] == PULSEC_TK_UNION)
      return false;
    return field_override(c, a, target) && field_override(c, b, target);
  }
  FactoryBound *edge = NEW(c->scratch, FactoryBound);
  *edge = (FactoryBound){value, returns(ir, target), ir->factory_bounds};
  ir->factory_bounds = edge;
  return true;
}

static bool optional_override_incompatible(uint8_t prior_flags, uint8_t next_flags)
  _ensures(return == (((prior_flags & PULSEC_FLAG_OPTIONAL) == 0) && ((next_flags & PULSEC_FLAG_OPTIONAL) != 0)))
{
  return ((prior_flags & PULSEC_FLAG_OPTIONAL) == 0) && ((next_flags & PULSEC_FLAG_OPTIONAL) != 0);
}

static bool bounded_depth_exceeded(unsigned depth)
  _ensures(return == (depth >= 32u))
{
  return depth >= 32u;
}

static bool is_dom_event_nominal(uint8_t kind, uint32_t nominal_id)
  _ensures(return == (kind == PULSEC_TK_NOMINAL && nominal_id >= DOM_EVENT_TYPE && nominal_id < DOM_EVENT_REST))
{
  return kind == PULSEC_TK_NOMINAL && nominal_id >= DOM_EVENT_TYPE && nominal_id < DOM_EVENT_REST;
}

static bool event_type(IR *ir, Type id) {
  return (ir->event_fields[id] && !ir->omitted_event[id]) ||
         is_dom_event_nominal(ir->kinds[id], ir->a[id]);
}

static bool event_remainder(IR *ir, Type id) {
  return ir->omitted_event[id];
}

static bool callable_record(IR *ir, Type id) {
  return ir->kinds[id] == PULSEC_TK_INTERSECTION && returns(ir, ir->elements[ir->a[id]]) &&
         ir->kinds[ir->elements[ir->a[id] + 1]] == PULSEC_TK_RECORD;
}

static Type error_record(Context *c, bool options) {
  Field cause = {"cause", UNKNOWN, PULSEC_FLAG_OPTIONAL, NULL};
  Field stack = {"stack", STR, PULSEC_FLAG_OPTIONAL, c->project->error_cause ? &cause : NULL};
  Field message = {"message", STR, 0, &stack};
  Field name = {"name", STR, 0, &message};
  if (!options)
    return fields_record(c, &name, "Error");
  if (!c->ir->error_options)
    c->ir->error_options = fields_record(c, &cause, "ErrorOptions");
  return c->ir->error_options;
}

static bool collect_base_fields(Context *c, Type part, Field **fields, unsigned depth) {
  IR *ir = c->ir;
  if (!part || bounded_depth_exceeded(depth) || ++ir->visits > ir->visit_limit || ir->polymorphic[part] || ir->incomplete[part])
    return false;
  if (ir->kinds[part] == PULSEC_TK_INTERSECTION)
    return collect_base_fields(c, ir->elements[ir->a[part]], fields, depth + 1) &&
           collect_base_fields(c, ir->elements[ir->a[part]+1], fields, depth + 1);
  if (ir->kinds[part] != PULSEC_TK_RECORD)
    return false;
  for (unsigned i = ir->a[part]; i < ir->a[part] + ir->b[part]; i++) {
    if (ir->keys[i] == PULSEC_KEY_INDEX_STRING)
      return false;
    for (Field *p = *fields; p; p = p->next)
      if (eq(p->key, ir->key_names[i]) || ++ir->visits > ir->visit_limit)
        return false;
    Field *field = NEW(c->scratch, Field);
    *field = (Field){ir->key_names[i], ir->props[i], ir->prop_flags[i], *fields};
    *fields = field;
  }
  return true;
}

static Type interface_record(Context *c, Token *head, Token *body) {
  if (!is(body, "{"))
    return decline(c);
  c->guard++;
  Type own = record(c, body, false);
  c->guard--;
  if (head == body)
    return own;
  if (!is(head, "extends") || head->next == body || c->ir->kinds[own] != PULSEC_TK_RECORD)
    return decline(c);
  Field *fields = NULL;
  IR *ir = c->ir;
  Type parent = BAD, call = BAD, dictionary = BAD;
  for (Token *base = head->next;;) {
    Token *comma = type_delimiter(base, body, ",");
    if (base != body && (base->kind != WORD || (base->next != comma && !is(base->next, "<") && !is(base->next, "."))))
      return decline(c);
    Type part = base == body ? own : annotation(c, base, comma);
    if (base == head->next && comma == body)
      parent = part;
    if (base == head->next && comma == body && tagged(ir, part, DOM_EVENT_TYPE)) {
      /* Eventの既存メンバーの上書きやインデックス署名は扱わない。 */
      static const char *const inherited[] = {
        "bubbles", "cancelBubble", "cancelable", "composed", "currentTarget", "defaultPrevented",
        "eventPhase", "isTrusted", "returnValue", "srcElement", "target", "timeStamp", "type",
        "composedPath", "initEvent", "preventDefault", "stopImmediatePropagation", "stopPropagation",
        "NONE", "CAPTURING_PHASE", "AT_TARGET", "BUBBLING_PHASE"
      };
      for (unsigned i = 0; i < sizeof(inherited) / sizeof(inherited[0]); i++)
        if (property(ir, own, inherited[i]))
          return decline(c);
      Type id = make(c, PULSEC_TK_NOMINAL, "Event", LIMIT + ir->count, PULSEC_INVALID_ID, 0);
      if (id) {
        ir->event_fields[id] = own;
        ir->deferred[id] = true;
      }
      return id;
    }
    if (tagged(ir, part, ERROR_INSTANCE))
      part = error_record(c, false);
    if (ir->css_mapping[part]) {
      Type item = ir->css_mapping[part], index = dictionary ? ir->props[ir->a[dictionary]] : BAD;
      if (!index || !primitive_set(ir, index, 0) || !assignable(ir, UNDEFINED, item) ||
          !assignable(ir, index, item) || !assignable(ir, item, index) || comma != body)
        return decline(c);
      base = body;
      continue;
    }
    if (part == parent && callable_record(ir, part) && !ir->polymorphic[part]) {
      call = ir->elements[ir->a[part]];
      part = ir->elements[ir->a[part] + 1];
    }
    if (part == parent && ir->kinds[part] == PULSEC_TK_INTERSECTION && !call) {
      if (!collect_base_fields(c, part, &fields, 0))
        return decline(c);
      base = body;
      continue;
    }
    if (ir->kinds[part] != PULSEC_TK_RECORD || ir->polymorphic[part])
      return decline(c);
    for (unsigned i = ir->a[part]; i < ir->a[part] + ir->b[part]; i++) {
      if (ir->keys[i] == PULSEC_KEY_INDEX_STRING) {
        if (dictionary || ir->b[part] != 1 || ir->prop_flags[i] || ir->props[i] == ANY)
          return decline(c);
        dictionary = part;
        continue;
      }
      Field *prior = fields;
      while (prior && !eq(prior->key, ir->key_names[i]))
        prior = prior->next;
      if (prior) {
        if (base != body || optional_override_incompatible(prior->flags, ir->prop_flags[i]) ||
            !field_override(c, ir->props[i], prior->value))
          return decline(c);
        prior->value = ir->props[i];
        prior->flags = ir->prop_flags[i];
        continue;
      }
      Field *f = NEW(c->scratch, Field);
      *f = (Field){ir->key_names[i], ir->props[i], ir->prop_flags[i], fields};
      fields = f;
    }
    if (base == body)
      break;
    base = comma == body ? body : comma->next;
  }
  Type result = fields_record(c, fields, "interface");
  if (dictionary) {
    Type item = ir->props[ir->a[dictionary]];
    for (Field *f = fields; f; f = f->next)
      if (!assignable(ir, f->value, item) ||
          ((f->flags & PULSEC_FLAG_OPTIONAL) && !assignable(ir, UNDEFINED, item)))
        return decline(c);
    Type indexed = pair(c, result, dictionary, true);
    if (!indexed || call)
      return decline(c);
    ir->indexed_fields[indexed] = result;
    return indexed;
  }
  if (call)
    return pair(c, call, result, true);
  if (result)
    ir->base_record[result] = parent;
  return result;
}
