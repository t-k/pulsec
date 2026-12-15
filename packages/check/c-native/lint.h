/* Read-only projection of a generic union of classes. Keep the nominal
   identity and the argument list separate from the structural IR. */
typedef struct {
  Module *module;
  Token *alias, *args;
} ClassUnion;

static Token *class_body(Module *module, Token *name) {
  for (Token *t = module->tokens; more(t, NULL); t = t->next) {
    if (!is(t, "class") || !is(t->next, name->text))
      continue;
    Token *body = type_delimiter(t->next->next, NULL, "{");
    if (!is(body, "{") || more(type_delimiter(t->next->next, body, "extends"), body))
      return NULL;
    for (Token *p = body->child; more(p, NULL); p = p->next)
      if (is(p, "then") || p->kind == STRING ||
          (is(p, "[") && !(is(p->child, "Symbol") && is(p->child->next, ".") &&
                            is(p->child->next->next, "iterator") && !more(p->child->next->next->next, NULL))) ||
          (is(p, "constructor") && is(p->next, "(") && more(find(p->next->child, NULL, "then"), NULL)))
        return NULL;
    return body;
  }
  return NULL;
}

static Type class_union(Context *c, Binding *b, Token *args) {
  if (!b || !b->module || !b->declaration)
    return BAD;
  Token *name = b->declaration, *params = name->next;
  if (!is(params, "<"))
    return BAD;
  Token *equals = type_delimiter(params->next, NULL, ">")->next;
  if (!is(equals, "="))
    return BAD;
  Token *end = statement_end(equals, NULL);
  for (Token *t = equals->next; more(t, end);) {
    if (!is(t->next, "<") || !class_body(b->module, t))
      return BAD;
    Token *p = params->next, *a = t->next->next;
    while (more(p, equals) && !is(p, ">") && is(a, p->text)) {
      a = a->next;
      p = p->next;
    }
    if (!is(p, ">") || !is(a, ">"))
      return BAD;
    t = a->next;
    if (more(t, end)) {
      if (!is(t, "|"))
        return BAD;
      t = t->next;
    }
  }
  Type id = make(c, PULSEC_TK_NOMINAL, name->text, CLASS_UNION, PULSEC_INVALID_ID, 0);
  if (id) {
    ClassUnion *u = NEW(c->scratch, ClassUnion);
    *u = (ClassUnion){b->module, name, args};
    c->ir->classes[id] = u;
  }
  return id;
}

static Type union_member(Context *c, Type receiver, Token *key) {
  ClassUnion *u = c->ir->classes[receiver];
  Token *equals = type_delimiter(u->alias->next->next, NULL, ">")->next;
  Token *end = statement_end(equals, NULL);
  Type value = BAD;
  for (Token *t = equals->next; more(t, end);) {
    Token *body = class_body(u->module, t);
    if (!body)
      return BAD;
    Type member = BAD;
    for (Token *p = body->child; more(p, NULL); p = p->next) {
      if (is(p, "constructor") && is(p->next, "(")) {
        for (Token *f = p->next->child; more(f, NULL); f = f->next) {
          if (!is(f, "readonly") || !is(f->next, key->text) || !is(f->next->next, ":"))
            continue;
          Token *field = f->next->next->next, *arg = u->args;
          for (Token *param = t->next->next; more(param, NULL) && !is(param, ">"); param = param->next) {
            if (is(param, ",")) {
              arg = type_delimiter(arg, NULL, ",")->next;
              continue;
            }
            if (is(param, field->text)) {
              Token *close = type_delimiter(arg, NULL, ">");
              member = annotation(c, arg, type_delimiter(arg, close, ","));
            }
          }
        }
      }
      if (is(p, key->text)) {
        Token *params = p->next;
        if (is(params, "<"))
          params = type_delimiter(params->next, NULL, ">")->next;
        if (!is(params, "(") || !is(params->next, ":"))
          return BAD;
        Token *ret = params->next->next, *stop = signature_end(params->next, NULL);
        Type result = is(ret, u->alias->text) && is(ret->next, "<") &&
                      type_delimiter(ret->next->next, stop, ">")->next == stop
                        ? receiver : annotation(c, ret, stop);
        member = callable(c, result, NULL, 0);
      }
    }
    if (member)
      value = value ? pair(c, value, member, false) : member;
    t = type_delimiter(t->next->next, end, ">")->next;
    if (is(t, "|"))
      t = t->next;
  }
  return value;
}

/* Return false for ambiguous receiver shapes. In particular, a method
   named push or set on an opaque object need not be a library method. */
static bool array_type(IR *ir, Type id) {
  return ir->kinds[id] == PULSEC_TK_ARRAY || ir->kinds[id] == PULSEC_TK_TUPLE;
}

static Type lint_call_result(Context *c, Type id, unsigned depth) {
  IR *ir = c->ir;
  if (depth > 48 || ++ir->visits > 8192)
    return BAD;
  if (ir->kinds[id] == PULSEC_TK_UNION) {
    Type a = ir->elements[ir->a[id]], b = ir->elements[ir->a[id] + 1];
    if (a == NULL_TYPE || a == UNDEFINED)
      return lint_call_result(c, b, depth + 1);
    if (b == NULL_TYPE || b == UNDEFINED)
      return lint_call_result(c, a, depth + 1);
    Type left = lint_call_result(c, a, depth + 1);
    Type right = lint_call_result(c, b, depth + 1);
    return pair(c, left, right, false);
  }
  return id == ANY ? ANY : returns(ir, id);
}

/* Only infer void when every return in the body is bare. A value-return
   in a nested closure can prevent the optimization, never enable it. */
static bool bare_returns(Token *t) {
  for (; more(t, NULL); t = t->next) {
    if (is(t, "return") && more(t->next, NULL) && !is(t->next, ";") && t->next->line == t->line)
      return false;
    if (t->child && !bare_returns(t->child))
      return false;
  }
  return true;
}

static Type callback_input(Context *c, Type fn, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 24 || ++ir->visits > 8192)
    return BAD;
  if (ir->kinds[fn] == PULSEC_TK_UNION) {
    Type a = callback_input(c, ir->elements[ir->a[fn]], depth + 1);
    Type b = callback_input(c, ir->elements[ir->a[fn] + 1], depth + 1);
    return pair(c, a, b, false);
  }
  return returns(ir, fn) && ir->b[fn] ? ir->elements[ir->a[fn]] : BAD;
}

/* Limit recursive inference to a single, unshadowed return identifier. */
static bool returns_argument(Token *t, Token *arg) {
  for (; more(t, NULL); t = t->next) {
    if (is(t, "return") && (!is(t->next, arg->text) || t->next->line != t->line ||
        (more(t->next->next, NULL) && !is(t->next->next, ";"))))
      return false;
    if (is(t, arg->text) && (is(t->next, "=") || is(t->next, ":")))
      return false;
    if (t->child && !returns_argument(t->child, arg))
      return false;
  }
  return true;
}

static Type lint_signature(Context *c, Token *params, bool async) {
  Token *generic = is(params, "<") && is(params->next->next, ">") ? params->next : NULL;
  if (is(params, "<"))
    params = type_delimiter(params->next, NULL, ">")->next;
  if (!is(params, "("))
    return BAD;
  Token *end = signature_end(params->next, NULL);
  Type ret = BAD;
  if (is(params->next, ":"))
    ret = annotation(c, params->next->next, end);
  else if (is(end, "{") && bare_returns(end->child))
    ret = VOID;
  else if (is(end, "{") && is(params->child->next, ":") && returns_argument(end->child, params->child)) {
    Token *type = params->child->next->next;
    ret = annotation(c, type, type_delimiter(type, NULL, ","));
  }
  if (async && !thenable(c->ir, ret, 0))
    ret = container(c, PROMISE, ret ? ret : UNKNOWN);
  if (generic && !ret && is(params->next, ":") && is(params->next->next, generic->text) &&
      params->next->next->next == end && is(params->child->next, ":") && is(params->child->next->next, generic->text)) {
    Type argument = PARAM;
    return callable(c, PARAM, &argument, 1);
  }
  Type fn = callable(c, ret, NULL, 0);
  if (generic && fn) {
    c->ir->generic[fn] = generic;
    c->ir->owner[fn] = c->origin;
  }
  return fn;
}

static bool direct_export(Module *m, Token *name) {
  for (Token *t = m->tokens; more(t, NULL); t = t->next) {
    if (!is(t, "export"))
      continue;
    Token *n = t->next;
    if (is(n, "declare"))
      n = n->next;
    if (is(n, "async"))
      n = n->next;
    if (is(n->next, name->text))
      return true;
  }
  return false;
}

static Module *star_source(Module *module, Token *name) {
  Module *result = NULL;
  if (direct_export(module, name))
    return module;
  for (Edge *e = module->edges; e; e = e->next) {
    if (!e->reexport || !e->target || e->target->syntax_error || !direct_export(e->target, name))
      continue;
    for (Token *t = module->tokens; more(t, NULL); t = t->next) {
      if (!is(t, "export") || !is(t->next, "*") || !is(t->next->next, "from"))
        continue;
      Token *path = t->next->next->next;
      size_t n = strlen(e->spec);
      if (path->kind != STRING || strlen(path->text) != n + 2 || strncmp(path->text + 1, e->spec, n))
        continue;
      if (result && result != e->target)
        return NULL;
      result = e->target;
    }
  }
  return result;
}
