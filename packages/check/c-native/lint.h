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

static bool mentions(Token *t, Token *end, Token *name) {
  for (; more(t, end); t = t->next)
    if (is(t, name->text) || (t->child && mentions(t->child, NULL, name)))
      return true;
  return false;
}

static Type identity_signature(Context *c, Token *params, Token *generic) {
  Type args[32];
  unsigned count = 0;
  bool matched = false;
  for (Token *p = params->child; more(p, NULL);) {
    Token *comma = type_delimiter(p, NULL, ",");
    if (count == 32 || is(p, "..."))
      return BAD;
    if (is(p->next, ":") && is(p->next->next, generic->text) && p->next->next->next == comma) {
      if (matched || is(p, "this"))
        return BAD;
      matched = true;
      args[count++] = PARAM;
    } else if (mentions(p->next, comma, generic))
      return BAD;
    else if (!is(p, "this"))
      args[count++] = UNKNOWN;
    p = comma->next;
  }
  return matched ? callable(c, PARAM, args, count) : BAD;
}

static Type signature_result(Context *c, Token *first, Token *end) {
  if (c->project->lint && first->kind == WORD && more(first->next, end)) {
    if (is(first, "asserts") && first->next->kind == WORD &&
        (first->next->next == end || is(first->next->next, "is")))
      return VOID;
    if (is(first->next, "is"))
      return BOOLEAN;
  }
  return annotation(c, first, end);
}

/* Preserve a predicate independently of the ordinary call result. Only
   refine a direct, single-variable argument in the corresponding scope. */
static void remember_predicate(Context *c, Type fn, Token *params, Token *first, Token *end) {
  bool assertion = is(first, "asserts");
  Token *subject = assertion ? first->next : first;
  if (!is(subject, params->child->text) || !is(subject->next, "is") || !more(subject->next->next, end))
    return;
  Type target = annotation(c, subject->next->next, end);
  c->ir->narrowed[fn] = target ? target : make(c, PULSEC_TK_NOMINAL, "predicate", OPAQUE, PULSEC_INVALID_ID, 0);
  c->ir->assertion[fn] = assertion;
}

static void apply_predicate(Context *c, Token *call, Token *end, bool assertion) {
  if (!more(call, end) || !is(call->next, "(") || more(call->next->next, end))
    return;
  Binding *fn = lookup(c, call->text, false);
  if (!fn || !c->ir->narrowed[fn->type] || c->ir->assertion[fn->type] != assertion)
    return;
  Token *arg = call->next->child;
  if (arg->kind != WORD || more(arg->next, NULL))
    return;
  Binding *original = lookup(c, arg->text, false);
  if (!original)
    return;
  Type target = c->ir->narrowed[fn->type];
  if (target == UNKNOWN || target == ANY || (target == OBJECT && thenable(c->ir, original->type, 0)))
    return;
  Binding *local = NEW(c->scratch, Binding);
  *local = *original;
  local->type = target;
  local->refinement = true;
  local->next = c->env;
  c->env = local;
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
    ret = signature_result(c, params->next->next, end);
  else if (is(end, "{") && bare_returns(end->child))
    ret = VOID;
  else if (is(end, "{") && is(params->child->next, ":") && returns_argument(end->child, params->child)) {
    Token *type = params->child->next->next;
    ret = annotation(c, type, type_delimiter(type, NULL, ","));
  }
  if (async && !thenable(c->ir, ret, 0))
    ret = container(c, PROMISE, ret ? ret : UNKNOWN);
  if (!async && generic && (!ret || ret == PARAM) && is(params->next, ":") &&
      is(params->next->next, generic->text) && params->next->next->next == end)
    return identity_signature(c, params, generic);
  Type fn = callable(c, ret, NULL, 0);
  if (fn && !async && is(params->next, ":"))
    remember_predicate(c, fn, params, params->next->next, end);
  if (generic && fn) {
    c->ir->generic[fn] = generic;
    c->ir->owner[fn] = c->origin;
  }
  return fn;
}

/* Follow only actual star exports. Bound cycles and reject ambiguity
   across the entire graph, including conflicts below intermediate barrels. */
static bool star_search(Module *module, Token *name, Module **stack, unsigned depth,
                        unsigned *budget, Module **result) {
  if (!module || module->syntax_error || depth == 32 || !*budget)
    return false;
  for (unsigned i = 0; i < depth; i++)
    if (stack[i] == module)
      return true;
  (*budget)--;
  stack[depth] = module;
  for (Export *entry = module->exports; entry; entry = entry->next) {
    if (eq(entry->name, name->text)) {
      if (*result && *result != module)
        return false;
      *result = module;
      return true;
    }
  }
  for (Export *star = module->stars; star; star = star->next)
    if (!star_search(star->target, name, stack, depth + 1, budget, result))
      return false;
  return true;
}

static Module *star_source(Module *module, Token *name) {
  Module *stack[32], *result = NULL;
  unsigned budget = 512;
  return star_search(module, name, stack, 0, &budget, &result) ? result : NULL;
}

static Type awaited(Context *c, Type value, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 48 || ++ir->visits > 8192)
    return BAD;
  if (ir->kinds[value] == PULSEC_TK_UNION) {
    Type left = awaited(c, ir->elements[ir->a[value]], depth + 1);
    Type right = awaited(c, ir->elements[ir->a[value] + 1], depth + 1);
    return pair(c, left, right, false);
  }
  if (ir->kinds[value] == PULSEC_TK_NOMINAL && ir->a[value] == PROMISE)
    return awaited(c, (Type)ir->masks[value], depth + 1);
  return thenable(ir, value, 0) ? BAD : value;
}

/* Infer a callback's parameter types in the declaring module. A local
   shadow or an overload without a unique declaration has no such hint. */
static Type contextual_callback(Context *c, Token *start, Token *args) {
  if (start->kind != WORD || !is(args->child, "(") || !is(args->child->next, "=>"))
    return BAD;
  Token *actual = start->next;
  if (is(actual, "<"))
    actual = type_delimiter(actual->next, args, ">")->next;
  if (actual != args)
    return BAD;
  Binding *b = lookup(c, start->text, false);
  if (!b || !b->declaration || !b->module)
    return BAD;
  Token *params = b->declaration->next;
  if (is(params, "<"))
    params = type_delimiter(params->next, NULL, ">")->next;
  if (!is(params, "(") || !is(params->child->next, ":"))
    return BAD;
  Token *type = params->child->next->next;
  if (!is(type, "(") || !is(type->next, "=>"))
    return BAD;
  Context local = *c;
  local.env = local.scope = NULL;
  local.origin = b->module;
  return annotation(&local, type, type_delimiter(type, NULL, ","));
}

static void bind_contextual(Context *c, Token *params, Type callback) {
  IR *ir = c->ir;
  if (!returns(ir, callback))
    return;
  unsigned i = 0;
  for (Token *arg = params->child; more(arg, NULL) && i < ir->b[callback]; arg = find(arg, NULL, ",")->next) {
    if (arg->kind == WORD && (!more(arg->next, NULL) || is(arg->next, ",")))
      bind(c, arg, ir->elements[ir->a[callback] + i], false, false);
    i++;
  }
}
