/* Read-only projection of a generic union of classes. Keep the nominal
   identity and the argument list separate from the structural IR. */
typedef struct {
  Module *module;
  Token *alias, *args;
} ClassUnion;

static bool mentions(Token *, Token *, Token *);

static Token *class_body(Module *module, Token *name) {
  for (Token *t = module->tokens; more(t, NULL); t = t->next) {
    if (!is(t, "class") || !is(t->next, name->text))
      continue;
    Token *body = type_delimiter(t->next->next, NULL, "{");
    if (!is(body, "{"))
      return NULL;
    Token *base = type_delimiter(t->next->next, body, "extends");
    bool error = more(base, body) && is(base->next, "Error") && base->next->next == body;
    if (more(base, body)) {
      if (!error)
        return NULL;
      for (Token *d = module->tokens; more(d, NULL); d = d->next)
        if (((is(d, "class") || is(d, "function") || is(d, "interface") || is(d, "var") ||
              is(d, "const") || is(d, "let") || is(d, "namespace")) && is(d->next, "Error")) ||
            (is(d, "interface") && is(d->next, name->text)) ||
            (is(d, "import") && mentions(d, statement_end(d, NULL), base->next)))
          return NULL;
    }
    Token *prev = NULL, *before = NULL;
    for (Token *p = body->child; more(p, NULL); before = prev, prev = p, p = p->next) {
      /* An indexed access type is not a computed class member. */
      if (is(p, "[") && prev && prev->kind == WORD && prev->line == p->line &&
          (is(before, ":") || is(before, "<") || is(before, ",")) &&
          p->child->kind == STRING && !more(p->child->next, NULL))
        continue;
      if (is(p, "[") && is(prev, "<") && before && before->kind == WORD && is(p->next, ">"))
        continue;
      if (is(p, "then") || (p->kind == STRING && !((is(prev, ",") || is(prev, "<")) && is(p->next, ">")) &&
          !((is(prev, "=") || is(prev, "<") || is(prev, ",")) && !is(p, "'then'") && !is(p, "\"then\""))) ||
          (is(p, "[") && more(p->child, NULL) && !(error && is(p->child->next, ":") && is(p->child->next->next, "string") &&
                            !more(p->child->next->next->next, NULL) && is(p->next, ":") && is(p->next->next, "unknown")) &&
                          !(is(p->child, "Symbol") && is(p->child->next, ".") &&
                            is(p->child->next->next, "iterator") && !more(p->child->next->next->next, NULL))) ||
          (is(p, "constructor") && is(p->next, "(") && more(find(p->next->child, NULL, "then"), NULL)))
        return NULL;
    }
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

static bool is_array_or_tuple_kind(uint8_t kind)
  _ensures(return == (kind == PULSEC_TK_ARRAY || kind == PULSEC_TK_TUPLE))
{
  return kind == PULSEC_TK_ARRAY || kind == PULSEC_TK_TUPLE;
}

/* Return false for ambiguous receiver shapes. In particular, a method
   named push or set on an opaque object need not be a library method. */
static bool array_type(IR *ir, Type id) {
  return is_array_or_tuple_kind(ir->kinds[id]);
}

static Type lint_call_result(Context *c, Type id, unsigned depth) {
  IR *ir = c->ir;
  if (depth > 48 || ++ir->visits > ir->visit_limit)
    return BAD;
  if (ir->kinds[id] == PULSEC_TK_UNION) {
    Type a = ir->elements[ir->a[id]], b = ir->elements[ir->a[id] + 1];
    if (a == NULL_TYPE || a == UNDEFINED || a == NEVER)
      return lint_call_result(c, b, depth + 1);
    if (b == NULL_TYPE || b == UNDEFINED || b == NEVER)
      return lint_call_result(c, a, depth + 1);
    Type left = lint_call_result(c, a, depth + 1);
    Type right = lint_call_result(c, b, depth + 1);
    if (ir->kinds[left] == PULSEC_TK_NOMINAL && ir->kinds[right] == PULSEC_TK_NOMINAL &&
        ir->a[left] == SEARCH_PARAMS && ir->a[right] == SEARCH_PARAMS)
      return left;
    return pair(c, left, right, false);
  }
  return id == ANY ? ANY : returns(ir, id);
}

/* Returns inside an arrow block belong to the nested function. */
static bool bare_returns(Token *t) {
  for (Token *prev = NULL; more(t, NULL); prev = t, t = t->next) {
    if (is(t, "{") && is(prev, "=>"))
      continue;
    if (is(t, "return") && more(t->next, NULL) && !is(t->next, ";") && t->next->line == t->line)
      return false;
    if (t->child && !bare_returns(t->child))
      return false;
  }
  return true;
}

static Type callback_input(Context *c, Type fn, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 24 || ++ir->visits > ir->visit_limit)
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
  for (; more(t, end); t = t->next) {
    if (is(t, name->text) || (t->child && mentions(t->child, NULL, name)))
      return true;
    for (Token *part = t->parts; part; part = part->next)
      if (mentions(part->child, NULL, name))
        return true;
  }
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

static Module *module_edge(Module *owner, Token *path, bool reexport) {
  for (Edge *edge = owner->edges; edge; edge = edge->next) {
    size_t n = strlen(edge->spec);
    if (edge->reexport == reexport && strlen(path->text) == n + 2 && !strncmp(path->text + 1, edge->spec, n))
      return edge->target;
  }
  return NULL;
}

static Module *value_import(Module *owner, Token **name) {
  for (TokenRef *r = owner->imports; r; r = r->next) {
    Token *list = r->token->next;
    if (!is(list, "{") || !is(list->next, "from"))
      continue;
    for (Token *item = list->child; more(item, NULL); item = find(item, NULL, ",")->next) {
      Token *local = is(item->next, "as") ? item->next->next : item;
      if (!is(local, (*name)->text) || (more(local->next, NULL) && !is(local->next, ",")))
        continue;
      *name = item;
      return module_edge(owner, list->next->next, false);
    }
  }
  return NULL;
}

/* Lint projections only follow unchanged spellings. */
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
  for (TokenRef *r = module->named_exports; r; r = r->next) {
    Token *list = r->token->next;
    for (Token *item = list->child; more(item, NULL); item = find(item, NULL, ",")->next) {
      bool renamed = is(item->next, "as");
      Token *published = renamed ? item->next->next : item;
      if (!is(published, name->text))
        continue;
      if (!is(list->next, "from") || renamed)
        return false;
      if (more(published->next, NULL) && !is(published->next, ","))
        continue;
      Module *target = module_edge(module, list->next->next, true);
      return star_search(target, item, stack, depth + 1, budget, result);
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

/* Each checked file owns its traversal stack and completed resolutions.
   A null owner is a miss, which is distinct from an invalid path. */
typedef struct SourceEntry {
  Module *module, *owner;
  Token *name, *source;
  Export *remaining;
  bool allow_type, done, invalid, required;
  struct SourceEntry *parent, *next;
} SourceEntry;

static unsigned source_entry_bucket(uint64_t module_addr_shifted, unsigned name_bucket)
  _ensures(return < 256u)
{
  return ((unsigned)(module_addr_shifted ^ (uint64_t)name_bucket)) % 256u;
}

static SourceEntry *source_entry(Context *c, Module *m, Token *name, bool allow_type, SourceEntry *parent) {
  unsigned hash = source_entry_bucket((uint64_t)((uintptr_t)m >> 4), type_bucket(name->text));
  SourceEntry **bucket = &c->ir->sources[hash];
  for (SourceEntry *e = *bucket; e; e = e->next)
    if (e->module == m && e->allow_type == allow_type && is(e->name, name->text))
      return e->done ? e : NULL;
  if (!m || m->syntax_error || ++c->ir->visits > c->ir->visit_limit)
    return NULL;
  SourceEntry *e = NEW(c->scratch, SourceEntry);
  *e = (SourceEntry){.module = m, .name = name, .allow_type = allow_type, .parent = parent, .next = *bucket};
  *bucket = e;
  return e;
}

/* Explicit exports shadow stars. Only local export lists can expose a
   private declaration, and then only by its actual declaration token. */
static Module *explicit_source(SourceEntry *e, Token **source) {
  Module *m = e->module;
  for (Export *entry = m->exports; entry; entry = entry->next)
    if (is(e->name, entry->name)) {
      e->owner = m;
      e->source = e->name;
      return NULL;
    }
  for (TokenRef *r = m->named_exports; r; r = r->next) {
    bool type_list = is(r->token->next, "type");
    Token *list = type_list ? r->token->next->next : r->token->next;
    for (Token *item = list->child; more(item, NULL); item = find(item, NULL, ",")->next) {
      bool type = is(item, "type") && item->next->kind == WORD && !is(item->next, "as");
      Token *key = type ? item->next : item;
      Token *published = is(key->next, "as") ? key->next->next : key;
      if (!is(published, e->name->text))
        continue;
      e->required = true;
      if (((type_list || type) && !e->allow_type) || (more(published->next, NULL) && !is(published->next, ",")))
        return NULL;
      *source = key;
      if (is(list->next, "from"))
        return module_edge(m, list->next->next, true);
      if (e->allow_type)
        return NULL;
      Module *imported = value_import(m, source);
      if (imported)
        return imported;
      bool function_group = false;
      for (Token *d = m->tokens; more(d, NULL); d = d->next) {
        if (!(is(d, "const") || is(d, "function") || is(d, "class")) || !is(d->next, key->text))
          continue;
        if (e->source) {
          if (!function_group || !is(d, "function"))
            return NULL;
          /* The signature lowerer validates the entire overload group. */
          continue;
        }
        function_group = is(d, "function");
        e->source = d->next;
      }
      if (e->source) {
        e->owner = m;
        e->required = false;
      }
      return NULL;
    }
  }
  if (!is(e->name, "default"))
    e->remaining = m->stars;
  return NULL;
}

static void merge_source(SourceEntry *e, SourceEntry *child) {
  /* An explicit edge must resolve. A star may legitimately miss. */
  if (!child || child->invalid || (!child->owner && e->required)) {
    e->invalid = true;
    return;
  }
  if (!child->owner)
    return;
  e->invalid = e->owner && (e->owner != child->owner || !is(e->source, child->source->text));
  e->owner = child->owner;
  e->source = child->source;
}

static Module *check_source(Context *c, Module *module, Token **name, bool allow_type) {
  SourceEntry *e = source_entry(c, module, *name, allow_type, NULL);
  bool entering = true;
  while (e && !e->done) {
    Token *key = e->name;
    Module *next = entering ? explicit_source(e, &key) : NULL;
    if (entering && !next && e->required)
      e->invalid = true;
    if (next || (!e->invalid && e->remaining)) {
      if (!next) {
        next = e->remaining->target;
        e->remaining = e->remaining->next;
      }
      SourceEntry *child = source_entry(c, next, key, allow_type, e);
      if (child && !child->done) {
        e = child;
        entering = true;
        continue;
      }
      merge_source(e, child);
    }
    entering = false;
    if (!e->invalid && e->remaining)
      continue;
    e->done = true;
    if (!e->parent)
      break;
    merge_source(e->parent, e);
    e = e->parent;
  }
  if (!e || e->invalid || !e->owner)
    return NULL;
  *name = e->source;
  return e->owner;
}

static bool is_promise_nominal(uint8_t kind, uint32_t nominal_id)
  _ensures(return == (kind == PULSEC_TK_NOMINAL && (nominal_id == PROMISE || nominal_id == PROMISE_LIKE)))
{
  return kind == PULSEC_TK_NOMINAL && (nominal_id == PROMISE || nominal_id == PROMISE_LIKE);
}

static Type awaited(Context *c, Type value, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 48 || ++ir->visits > ir->visit_limit)
    return BAD;
  if (ir->kinds[value] == PULSEC_TK_UNION) {
    Type left = awaited(c, ir->elements[ir->a[value]], depth + 1);
    Type right = awaited(c, ir->elements[ir->a[value] + 1], depth + 1);
    return pair(c, left, right, false);
  }
  if (is_promise_nominal(ir->kinds[value], ir->a[value]))
    return awaited(c, (Type)ir->masks[value], depth + 1);
  /* An open slot can itself be a thenable. */
  if (!c->project->lint && ir->kinds[value] == PULSEC_TK_TYPE_PARAM) {
    Type bound = ir->b[value];
    return bound == STR || bound == NUMBER_TYPE || bound == BOOLEAN ? value : decline(c);
  }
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
  if (!is(params, "("))
    return BAD;
  Token *first = params->child;
  if (is(first, "this") && is(first->next, ":"))
    first = type_delimiter(first, NULL, ",")->next;
  if (!is(first->next, ":"))
    return BAD;
  Token *type = first->next->next;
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
    if (!more(arg->next, NULL) || is(arg->next, ",")) {
      Type type = ir->elements[ir->a[callback] + i];
      if (arg->kind == WORD)
        bind(c, arg, type, false, false);
      if (is(arg, "{")) {
        for (Token *key = arg->child; more(key, NULL); key = find(key, NULL, ",")->next) {
          if (is(key, "...") && key->next->kind == WORD && !more(key->next->next, NULL)) {
            bind(c, key->next, BAD, false, false);
            break;
          }
          Token *name = is(key->next, ":") ? key->next->next : key;
          if (is(key, "[") && is(key->next, ":") && name->kind == WORD &&
              (!more(name->next, NULL) || is(name->next, ","))) {
            bind(c, name, BAD, false, false);
            continue;
          }
          if (key->kind != WORD || name->kind != WORD || (more(name->next, NULL) && !is(name->next, ","))) {
            decline(c);
            break;
          }
          bind(c, name, projected_member(c, type, key, 0), false, false);
        }
      }
      if (is(arg, "[")) {
        unsigned index = 0;
        for (Token *slot = arg->child; more(slot, NULL); slot = find(slot, NULL, ",")->next) {
          if (is(slot, ",")) {
            index++;
            continue;
          }
          if (slot->kind != WORD || (more(slot->next, NULL) && !is(slot->next, ","))) {
            decline(c);
            break;
          }
          bind(c, slot, tuple_slot(c, type, index++, 0), false, false);
        }
      }
    }
    i++;
  }
}

/* Only a direct property of the constructor's source object can supply
   a controller context. Nested callbacks do not inherit this hint. */
static void stream_parameter(Context *c, Token *object, Type controller, Token *params) {
  for (Token *key = object->child; more(key, NULL); key = find(key, NULL, ",")->next) {
    Token *name = is(key, "async") ? key->next : key;
    Token *list = name->next;
    if (is(list, ":")) {
      list = list->next;
      if (is(list, "async"))
        list = list->next;
      if (!is(list->next, "=>"))
        continue;
    }
    if (list != params)
      continue;
    Token *arg = list->child;
    if (controller == TRANSFORM_CONTROLLER && is(name, "transform"))
      arg = type_delimiter(arg, NULL, ",")->next;
    else if (!is(name, "start") && !is(name, controller == READ_CONTROLLER ? "pull" : "flush"))
      return;
    if (arg->kind == WORD && (!more(arg->next, NULL) || is(arg->next, ",")))
      bind(c, arg, controller, false, false);
    return;
  }
}

static bool is_iterator_nominal(uint8_t kind, uint32_t nominal_id)
  _ensures(return == (kind == PULSEC_TK_NOMINAL && nominal_id == ITERATOR))
{
  return kind == PULSEC_TK_NOMINAL && nominal_id == ITERATOR;
}

static Type iteration_element(Context *c, Type source, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 32 || ++ir->visits > ir->visit_limit)
    return BAD;
  if (source == ANY)
    return ANY;
  if (is_iterator_nominal(ir->kinds[source], ir->a[source]))
    return (Type)ir->masks[source];
  if (ir->kinds[source] == PULSEC_TK_ARRAY)
    return ir->a[source];
  if (ir->kinds[source] == PULSEC_TK_UNION) {
    Type a = ir->elements[ir->a[source]], b = ir->elements[ir->a[source] + 1];
    if (a == UNDEFINED || b == UNDEFINED)
      return iteration_element(c, a == UNDEFINED ? b : a, depth + 1);
    Type left = iteration_element(c, a, depth + 1);
    Type right = iteration_element(c, b, depth + 1);
    return pair(c, left, right, false);
  }
  if (ir->kinds[source] != PULSEC_TK_TUPLE)
    return BAD;
  Type item = NEVER;
  for (unsigned i = 0; i < ir->b[source]; i++) {
    Type value = ir->elements[ir->a[source] + i];
    item = item == NEVER ? value : pair(c, item, value, false);
  }
  return item;
}

static Type platform_type(Token *name) {
  for (Type i = DOM_DOCUMENT; i < FIRST_LOCAL; i++)
    if (is(name, library.names[i]))
      return i;
  if (is(name, "Text") || is(name, "HTMLElement") || is(name, "SVGElement") || is(name, "MathMLElement") || is(name, "HTMLHeadElement") ||
      is(name, "HTMLFormElement") || is(name, "HTMLInputElement") || is(name, "HTMLButtonElement"))
    return DOM_ELEMENT;
  if (is(name, "MouseEvent") || is(name, "SubmitEvent") || is(name, "CustomEvent"))
    return DOM_EVENT;
  return BAD;
}

static Type web_object(Context *c, Token *name) {
  Type symbol = is(name, "URL") ? WEB_URL : is(name, "FormData") ? FORM_DATA : SEARCH_PARAMS;
  return make(c, PULSEC_TK_NOMINAL, name->text, symbol, PULSEC_INVALID_ID, 0);
}

static bool lexical_declaration(Context *c, Token *name) {
  for (const Context *scope = c; scope; scope = scope->parent)
    for (Token *t = scope->block; more(t, NULL); t = t->next)
      if (((is(t, "const") || is(t, "let") || is(t, "var") || is(t, "function") || is(t, "class")) &&
           (is(t->next, name->text) || (t->next->child && mentions(t->next->child, NULL, name)))) ||
          (is(t, "import") && mentions(t, statement_end(t, NULL), name)))
        return true;
  return false;
}

/* Infer the result without evaluating statements in the imported module.
   Require a fresh, unshadowed constructor and a single final return. */
static Type web_factory(Context *c, Token *params) {
  Token *body = params->next->next->child;
  if (c->project->no_dom || !is(body, "const") || body->next->kind != WORD || !is(body->next->next, "="))
    return BAD;
  Token *init = body->next->next->next, *ctor = init->next;
  if (!is(init, "new") || !is(ctor, "URLSearchParams") || !is(ctor->next, "(") ||
      more(ctor->next->child, NULL) || ctor->next->next != statement_end(body, NULL) ||
      mentions(params->child, NULL, ctor) || type_owner(c->origin, ctor))
    return BAD;
  Context module = *c;
  module.parent = NULL;
  module.block = c->origin->tokens;
  Token ret = {.text = "return"};
  Token *last_return = find(body, NULL, "return");
  if (!is(last_return, "return") || !is(last_return->next, body->next->text) ||
      last_return->line != last_return->next->line || mentions(body, last_return, &ret) ||
      lexical_declaration(&module, ctor))
    return BAD;
  Token *end = last_return->next->next;
  if (more(end, NULL) && (!is(end, ";") || more(end->next, NULL)))
    return BAD;
  module.block = body;
  return lexical_declaration(&module, ctor) ? BAD : callable(c, web_object(c, ctor), NULL, 0);
}

static bool tuple_elements_fit(uint32_t count, uint32_t ne)
  _ensures(return == (ne <= LIMIT && count <= LIMIT - ne))
{
  return ne <= LIMIT && count <= LIMIT - ne;
}

/* Tuple slots are evaluated before publication. A missing slot must not
   borrow the promise classification of another element. */
static Type tuple_values(Context *c, Token *array, bool unwrap) {
  Type values[64];
  unsigned count = 0;
  for (Token *p = array->child; more(p, NULL);) {
    if (count == 64 || is(p, "..."))
      return BAD;
    Token *comma = find(p, NULL, ",");
    Type value = expression(c, p, comma);
    if (unwrap && value)
      value = awaited(c, value, 0);
    if (!value)
      value = make(c, PULSEC_TK_NOMINAL, "unresolved slot", OPAQUE, PULSEC_INVALID_ID, 0);
    if (!value)
      return BAD;
    values[count++] = value;
    p = comma->next;
  }
  IR *ir = c->ir;
  if (!tuple_elements_fit(count, ir->ne))
    return decline(c);
  unsigned start = ir->ne;
  for (unsigned i = 0; i < count; i++)
    ir->elements[ir->ne++] = values[i];
  return make(c, PULSEC_TK_TUPLE, "tuple", start, count, count);
}

static Type array_callback(Context *c, Type array) {
  Type args[] = {iteration_element(c, array, 0), NUMBER_TYPE, array};
  return callable(c, VOID, args, 3);
}
