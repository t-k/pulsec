/* Resolve just the selected field when a declaration contains unlowered
   members. A projection is not itself evidence of a non-thenable type. */
typedef struct {
  Module *owner;
  Token *decl;
  Binding *env;
} Projection;

static Token *type_declaration(Module *owner, Token *name) {
  for (Token *t = owner->tokens; more(t, NULL); t = t->next)
    if ((is(t, "interface") || is(t, "type") || is(t, "class")) && is(t->next, name->text))
      return t;
  return NULL;
}

static Module *type_owner(Module *owner, Token *name) {
  if (type_declaration(owner, name))
    return owner;
  for (Token *t = owner->tokens; more(t, NULL); t = t->next) {
    if (!is(t, "import"))
      continue;
    Token *list = is(t->next, "type") ? t->next->next : t->next;
    if (!is(list, "{") || !is(list->next, "from") || !more(find(list->child, NULL, name->text), NULL))
      continue;
    Token *path = list->next->next;
    for (Edge *e = owner->edges; e; e = e->next) {
      size_t n = strlen(e->spec);
      if (e->target && !e->target->syntax_error && strlen(path->text) == n + 2 && !strncmp(path->text + 1, e->spec, n))
        return star_source(e->target, name);
    }
  }
  return NULL;
}

static Type projection(Context *c, Module *owner, Token *decl) {
  if (!decl || !owner)
    return BAD;
  Type id = make(c, PULSEC_TK_NOMINAL, decl->text, PROJECTION, PULSEC_INVALID_ID, 0);
  if (id) {
    Projection *p = NEW(c->scratch, Projection);
    *p = (Projection){owner, decl, c->env};
    c->ir->projections[id] = p;
    if (is(decl, "class") && class_body(owner, decl->next))
      c->ir->promise_flags[id] = COMPUTED;
  }
  return id;
}

static Type resolve_type(Context *c, Token *name, Token *args, Token *end) {
  if (c->depth > 40 || name->kind != WORD)
    return BAD;
  Module *owner = type_owner(c->origin, name);
  Token *decl = owner ? type_declaration(owner, name) : NULL;
  if (!decl)
    return BAD;
  Context local = *c;
  local.depth++;
  if (owner != c->origin)
    local.env = NULL;
  local.origin = owner;
  Token *body = decl->next->next;
  if (is(body, "<")) {
    Token *stop = type_delimiter(body->next, NULL, ">");
    if (!is(stop, ">"))
      return BAD;
    Token *arg = args;
    for (Token *param = body->next; more(param, stop);) {
      Token *comma = type_delimiter(param, stop, ",");
      Token *arg_end = type_delimiter(arg, end, ",");
      Type value = more(arg, end) ? annotation(c, arg, arg_end) : BAD;
      bind(&local, param, value, true, false);
      arg = is(arg_end, ",") ? arg_end->next : end;
      param = is(comma, ",") ? comma->next : stop;
    }
    body = stop->next;
  }
  if (is(decl, "type")) {
    if (!is(body, "="))
      return BAD;
    Token *rhs = body->next, *stop = statement_end(body, NULL);
    if (is(rhs, "{") && !more(rhs->next, stop))
      return projection(&local, owner, rhs);
    /* For an open object parameter the array test is deferred. Its
       string-indexed branch has no named then member, so neither does
       the apparent conditional type. Never apply this to concrete T. */
    Binding *input = lookup(&local, rhs->text, true);
    if (input && c->ir->kinds[input->type] == PULSEC_TK_NOMINAL && c->ir->a[input->type] == OPEN_OBJECT &&
        is(rhs->next, "extends") && is(rhs->next->next, "readonly")) {
      Token *elem = rhs->next->next->next, *branch = elem->next->next->next;
      if (is(elem, "(") && is(elem->child, "infer") && is(elem->next, "[") && !more(elem->next->child, NULL) &&
          is(elem->next->next, "?") && is(branch, "Record") && !type_owner(owner, branch) &&
          !lookup(&local, "Record", true) && is(branch->next, "<") && is(branch->next->next, "string") &&
          is(branch->next->next->next, ",") && is(type_delimiter(branch->next->next, stop, ">")->next, ":"))
        return OBJECT;
    }
    if (is(rhs, name->text) || more(find(rhs, stop, "extends"), stop))
      return BAD;
    return annotation(&local, rhs, stop);
  }
  return projection(&local, owner, decl);
}

static Token *field_end(Token *type) {
  Token *prev = NULL;
  for (Token *t = type; more(t, NULL); prev = t, t = t->next) {
    if (is(t, ";") || is(t, ","))
      return t;
    if (prev && t->line > prev->line && t->kind == WORD &&
        (is(t->next, ":") || is(t->next, "(") || is(t->next, "?") || is(t->next, "<") || is(t, "readonly")))
      return t;
    if (is(t, "<")) {
      t = type_delimiter(t->next, NULL, ">");
      if (!is(t, ">"))
        return t;
    }
  }
  return NULL;
}

static Type merge_collection(Context *c, Type a, Type b) {
  IR *ir = c->ir;
  Type left = (Type)ir->masks[a], right = (Type)ir->masks[b];
  if (left == right)
    return a;
  if (ir->a[a] == MAP && ir->kinds[left] == PULSEC_TK_TUPLE && ir->kinds[right] == PULSEC_TK_TUPLE) {
    Type x = ir->elements[ir->a[left] + 1], y = ir->elements[ir->a[right] + 1];
    Type value = ir->kinds[x] == PULSEC_TK_ARRAY && ir->kinds[y] == PULSEC_TK_ARRAY
                   ? container(c, 0, pair(c, ir->a[x], ir->a[y], false)) : pair(c, x, y, false);
    if (!value || ir->ne > LIMIT - 2)
      return BAD;
    unsigned start = ir->ne;
    ir->elements[ir->ne++] = UNKNOWN;
    ir->elements[ir->ne++] = value;
    return container(c, MAP, make(c, PULSEC_TK_TUPLE, "tuple", start, 2, 2));
  }
  return container(c, ir->a[a], UNKNOWN);
}

static Type projected_member(Context *c, Type receiver, Token *key, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 24 || ++ir->visits > 8192)
    return BAD;
  if (receiver == ANY)
    return ANY;
  if (ir->kinds[receiver] == PULSEC_TK_UNION || ir->kinds[receiver] == PULSEC_TK_INTERSECTION) {
    Type a = ir->elements[ir->a[receiver]], b = ir->elements[ir->a[receiver] + 1];
    Type left = projected_member(c, a, key, depth + 1);
    Type right = projected_member(c, b, key, depth + 1);
    if (ir->kinds[receiver] == PULSEC_TK_INTERSECTION || a == UNDEFINED || b == UNDEFINED || a == NULL_TYPE || b == NULL_TYPE)
      return left ? left : right;
    if (left == right)
      return left;
    Projection *l = ir->projections[left], *r = ir->projections[right];
    if (l && r && l->decl == r->decl && is(l->decl, "interface") && !is(l->decl->next->next, "<"))
      return left;
    if (ir->kinds[left] == PULSEC_TK_UNION && ir->kinds[right] == PULSEC_TK_UNION &&
        ir->elements[ir->a[left] + 1] == UNDEFINED && ir->elements[ir->a[right] + 1] == UNDEFINED) {
      Type a = ir->elements[ir->a[left]], b = ir->elements[ir->a[right]];
      if (ir->kinds[a] == PULSEC_TK_NOMINAL && ir->kinds[b] == PULSEC_TK_NOMINAL && ir->a[a] == ir->a[b] &&
          (ir->a[a] == MAP || ir->a[a] == SET))
        return pair(c, merge_collection(c, a, b), UNDEFINED, false);
    }
    if (left && right && ir->kinds[left] == PULSEC_TK_NOMINAL && ir->kinds[right] == PULSEC_TK_NOMINAL &&
        ir->a[left] == ir->a[right] && (ir->a[left] == MAP || ir->a[left] == SET))
      return merge_collection(c, left, right);
    if (array_type(ir, left) && array_type(ir, right) && ir->kinds[left] == PULSEC_TK_ARRAY && ir->kinds[right] == PULSEC_TK_ARRAY)
      return container(c, 0, pair(c, ir->a[left], ir->a[right], false));
    return pair(c, left, right, false);
  }
  Projection *p = ir->projections[receiver];
  if (!p)
    return property(ir, receiver, key->text);
  Context local = *c;
  local.env = p->env;
  local.origin = p->owner;
  Token *decl = p->decl;
  Token *body = is(decl, "{") ? decl : type_delimiter(decl->next->next, NULL, "{");
  if (!is(body, "{"))
    return BAD;
  for (Token *t = body->child; more(t, NULL); t = t->next) {
    if (is(t, "constructor") && is(t->next, "(")) {
      for (Token *f = t->next->child; more(f, NULL); f = f->next) {
        if ((is(f, "readonly") || is(f, "public") || is(f, "protected")) &&
            is(f->next, key->text) && is(f->next->next, ":")) {
          Token *start = f->next->next->next;
          return annotation(&local, start, type_delimiter(start, NULL, ","));
        }
      }
    }
    if (!is(t, key->text))
      continue;
    Token *type = is(t->next, "?") ? t->next->next : t->next;
    if (is(type, "(") || is(type, "<")) {
      Token *params = is(type, "<") ? type_delimiter(type->next, NULL, ">")->next : type;
      if (is(params, "(") && is(params->next, ":")) {
        Token *ret = params->next->next;
        Token *stop = field_end(ret);
        Token *code = find(ret, stop, "{");
        return callable(c, annotation(&local, ret, code), NULL, 0);
      }
      return lint_signature(&local, type, false);
    }
    if (is(type, ":")) {
      Token *start = type->next, *stop = field_end(start);
      return annotation(&local, start, type_delimiter(start, stop, "="));
    }
  }
  Token *base = type_delimiter(decl->next, body, "extends");
  if (more(base, body))
    return projected_member(&local, resolve_type(&local, base->next, NULL, NULL), key, depth + 1);
  return BAD;
}

/* Narrow a union only if every variant declares the same qualified tag. */
static Type matching_variants(Context *c, Type type, Token *key, Token *tag, bool *known, unsigned depth) {
  IR *ir = c->ir;
  if (depth < 24 && ++ir->visits < 8192 && ir->kinds[type] == PULSEC_TK_UNION) {
    Type a = matching_variants(c, ir->elements[ir->a[type]], key, tag, known, depth + 1);
    Type b = matching_variants(c, ir->elements[ir->a[type] + 1], key, tag, known, depth + 1);
    return a && b ? pair(c, a, b, false) : a ? a : b;
  }
  Projection *p = ir->projections[type];
  if (p && is(p->decl, "interface")) {
    Token *body = type_delimiter(p->decl->next, NULL, "{");
    if (is(body, "{")) {
      Token *field = find(body->child, NULL, key->text);
      Token *value = field->next->next;
      if (is(field->next, ":") && is(value, tag->text) && is(value->next, ".") &&
          value->next->next->kind == WORD && !more(value->next->next->next, field_end(value)))
        return is(value->next->next, tag->next->next->text) ? type : BAD;
    }
  }
  *known = false;
  return BAD;
}

static void discriminate(Context *c, Token *guard) {
  Binding *b = lookup(c, guard->text, false);
  if (!b || c->ir->kinds[b->type] != PULSEC_TK_UNION)
    return;
  Type result = BAD;
  for (Token *t = guard; more(t, NULL);) {
    Token *key = t->next->next, *tag = key->next->next;
    if (!is(t, guard->text) || !is(t->next, ".") || !is(key->next, "===") || !is(tag->next, "."))
      return;
    bool known = true;
    Type selected = matching_variants(c, b->type, key, tag, &known, 0);
    if (!known || !selected)
      return;
    result = result ? pair(c, result, selected, false) : selected;
    t = tag->next->next->next;
    if (!more(t, NULL))
      break;
    if (is(t, "&&") && !more(find(t, NULL, "||"), NULL))
      break;
    if (!is(t, "||"))
      return;
    t = t->next;
  }
  bind(c, guard, result, false, false);
}

static Type tuple_slot(Context *c, Type type, unsigned index, unsigned depth) {
  IR *ir = c->ir;
  if (depth > 24 || ++ir->visits > 8192)
    return BAD;
  if (ir->kinds[type] == PULSEC_TK_UNION) {
    Type a = tuple_slot(c, ir->elements[ir->a[type]], index, depth + 1);
    Type b = tuple_slot(c, ir->elements[ir->a[type] + 1], index, depth + 1);
    return pair(c, a, b, false);
  }
  if (ir->kinds[type] != PULSEC_TK_TUPLE || index >= ir->b[type])
    return BAD;
  return ir->elements[ir->a[type] + index];
}

/* Recognize the result of a keyed registry accessor. Only a literal
   argument can select an individual property of the declared registry. */
static Type registry_accessor(Context *c, Token *params) {
  Token *k = params->next, *base = k->next->next->next, *list = base->next->next;
  if (!is(k->next, "extends") || !is(k->next->next, "keyof") || !is(base->next, ">") ||
      !is(list, "(") || !is(list->child->next, ":") || !is(list->child->next->next, k->text) ||
      !is(list->next, ":"))
    return BAD;
  Token *ret = list->next->next, *index = ret->next->next->next;
  if (!is(ret, "Exclude") || !is(ret->next, "<") || !is(ret->next->next, base->text) ||
      !is(index, "[") || !is(index->child, k->text) || more(index->child->next, NULL) ||
      !is(index->next, ",") || !is(index->next->next, "undefined") || !is(index->next->next->next, ">") ||
      signature_end(list->next, NULL) != index->next->next->next->next)
    return BAD;
  Token *decl = type_declaration(c->origin, base);
  if (!is(decl, "type") || !is(decl->next->next, "=") || !is(decl->next->next->next, "typeof"))
    return BAD;
  Token *name = decl->next->next->next->next;
  for (Token *t = c->origin->tokens; more(t, NULL); t = t->next) {
    if (is(t, "const") && is(t->next, name->text) && is(t->next->next, ":") && is(t->next->next->next, "{")) {
      Type target = projection(c, c->origin, t->next->next->next);
      return make(c, PULSEC_TK_NOMINAL, "accessor", ACCESSOR, PULSEC_INVALID_ID, target);
    }
  }
  return BAD;
}
