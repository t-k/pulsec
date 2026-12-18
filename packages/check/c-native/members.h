/* Resolve just the selected field when a declaration contains unlowered
   members. A projection is not itself evidence of a non-thenable type. */
typedef struct {
  Module *owner;
  Token *decl;
  Binding *env;
} Projection;

static bool members_depth_exceeded(uint32_t depth, uint32_t visits, uint32_t visit_limit)
  _ensures(return == (depth >= 24u || visits > visit_limit))
{
  return depth >= 24u || visits > visit_limit;
}

static bool is_fixed_tuple_kind(uint8_t kind, bool has_rest)
  _ensures(return == (kind == PULSEC_TK_TUPLE && !has_rest))
{
  return kind == PULSEC_TK_TUPLE && !has_rest;
}

static uint32_t tuple_slot_resolved_index(uint32_t index, uint32_t count, bool has_rest)
  _ensures(return <= count)
  _ensures((has_rest && count > 0u && index >= count - 1u) ==> return == count - 1u)
  _ensures((!(has_rest && count > 0u && index >= count - 1u) && index >= count) ==> return == count)
  _ensures((!(has_rest && count > 0u && index >= count - 1u) && index < count) ==> return == index)
{
  if (has_rest && count > 0u && index >= count - 1u)
    return count - 1u;
  if (index >= count)
    return count;
  return index;
}

static bool is_map_tuple_pair(uint32_t nominal_id, uint8_t left_kind, uint8_t right_kind)
  _ensures(return == (nominal_id == MAP && left_kind == PULSEC_TK_TUPLE && right_kind == PULSEC_TK_TUPLE))
{
  return nominal_id == MAP && left_kind == PULSEC_TK_TUPLE && right_kind == PULSEC_TK_TUPLE;
}

static bool is_array_pair(uint8_t left_kind, uint8_t right_kind)
  _ensures(return == (left_kind == PULSEC_TK_ARRAY && right_kind == PULSEC_TK_ARRAY))
{
  return left_kind == PULSEC_TK_ARRAY && right_kind == PULSEC_TK_ARRAY;
}

static bool is_same_collection_nominal(uint8_t kind_a, uint32_t nom_a, uint8_t kind_b, uint32_t nom_b)
  _ensures(return == (kind_a == PULSEC_TK_NOMINAL && kind_b == PULSEC_TK_NOMINAL && nom_a == nom_b &&
                      (nom_a == MAP || nom_a == SET)))
{
  return kind_a == PULSEC_TK_NOMINAL && kind_b == PULSEC_TK_NOMINAL && nom_a == nom_b &&
         (nom_a == MAP || nom_a == SET);
}

static Module *namespace_module(Module *owner, Token *name, bool type) {
  for (TokenRef *r = owner->imports; r; r = r->next) {
    Token *t = r->token;
    Token *star = type && is(t->next, "type") ? t->next->next : t->next;
    if (!is(star, "*") || !is(star->next, "as") || !is(star->next->next, name->text))
      continue;
    Token *path = star->next->next->next->next;
    for (Edge *e = owner->edges; e; e = e->next) {
      size_t n = strlen(e->spec);
      if (e->target && !e->target->syntax_error && path->kind == STRING &&
          strlen(path->text) == n + 2 && !strncmp(path->text + 1, e->spec, n))
        return e->target;
    }
  }
  return NULL;
}

static Module *type_owner(Module *owner, Token *name) {
  if (type_declaration(owner, name))
    return owner;
  for (TokenRef *r = owner->imports; r; r = r->next) {
    Token *t = r->token;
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

static bool unique_symbol(Module *owner, Token *key) {
  if (key->kind != WORD || more(key->next, NULL))
    return false;
  for (Token *t = owner->tokens; more(t, NULL); t = t->next) {
    if (!is(t, "const") || !is(t->next, key->text) || !is(t->next->next, ":"))
      continue;
    Token *type = t->next->next->next;
    return is(type, "unique") && is(type->next, "symbol") && is(type->next->next, "=");
  }
  return false;
}

static Token *namespace_interface(Module *owner, Token *ns, Token *name) {
  Token *found = NULL;
  for (Token *t = owner->tokens; more(t, NULL); t = t->next) {
    if (!is(t, "namespace") || !is(t->next, ns->text) || !is(t->next->next, "{"))
      continue;
    for (Token *m = t->next->next->child; more(m, NULL); m = m->next)
      if (is(m, "export") && is(m->next, "interface") && is(m->next->next, name->text)) {
        if (found)
          return NULL;
        found = m->next;
      }
  }
  return found;
}

/* Every base must have a closed set of named members. */
static bool plain_interface(Module *owner, Token *decl, unsigned depth) {
  if (depth >= 16 || !is(decl, "interface"))
    return false;
  Token *body = type_delimiter(decl->next, NULL, "{");
  if (!is(body, "{"))
    return false;
  for (TokenRef *r = owner->types[type_bucket(decl->next->text)]; r; r = r->next)
    if (r->token != decl && is(r->token->next, decl->next->text))
      return false;
  for (Token *prev = NULL, *m = body->child; more(m, NULL); prev = m, m = m->next) {
    if (is(m, "then") || (m->kind == STRING && (is(m, "\"then\"") || is(m, "'then'") || strchr(m->text, '\\'))))
      return false;
    if (is(m, "[") && more(m->child, NULL)) {
      Token *key = m->child;
      if (is(prev, "<") && is(m->next, ">"))
        continue;
      if (prev && (prev->kind == WORD || is(prev, "[")) && prev->line == m->line &&
          key->kind == STRING && !more(key->next, NULL) && !is(m->next, ":") && !is(m->next, "(") &&
          !is(m->next, "?") && !is(m->next, "<"))
        continue;
      if (!unique_symbol(owner, key) && !(key->kind == WORD && is(key->next, ":") && is(key->next->next, "string") &&
            !more(key->next->next->next, NULL) && is(m->next, ":")))
        return false;
    }
  }
  Token *base = type_delimiter(decl->next, body, "extends");
  if (base == body)
    return true;
  while (more(base, body)) {
    Token *name = base->next, *tail = name->next;
    Module *parent = type_owner(owner, name);
    Token *ancestor = parent ? type_declaration(parent, name) : NULL;
    if (is(tail, ".")) {
      Token *member = tail->next;
      Module *ns = namespace_module(owner, name, true);
      parent = ns ? star_source(ns, member) : parent;
      ancestor = parent ? (ns ? type_declaration(parent, member) : namespace_interface(parent, name, member)) : NULL;
      tail = member->next;
    }
    if (is(tail, "<"))
      tail = type_delimiter(tail->next, body, ">")->next;
    if (name->kind != WORD || (tail != body && !is(tail, ",")))
      return false;
    if (parent) {
      if (!plain_interface(parent, ancestor, depth + 1))
        return false;
    } else {
      if (!is(name, "Error") || name->next != body)
        return false;
      for (TokenRef *r = owner->imports; r; r = r->next)
        if (mentions(r->token, statement_end(r->token, NULL), name))
          return false;
    }
    base = tail;
  }
  return true;
}

/* A recursive member of the form then?: boolean | Self is data.
   Require the exact local alias and a non-callable record body. */
static bool recursive_data(Module *owner, Token *body) {
  bool found = false;
  for (Token *m = body->child; more(m, NULL); m = m->next) {
    if (is(m, "(") || (m->kind == STRING && (is(m->next, ":") || is(m->next, "?"))))
      return false;
    if (is(m, "[") && more(m->child, NULL) && !(m->child->kind == WORD && is(m->child->next, ":") &&
        is(m->child->next->next, "string") && !more(m->child->next->next->next, NULL) && is(m->next, ":")))
      return false;
    if (!is(m, "then"))
      continue;
    Token *name = m->next->next->next;
    if (found || !is(m->next, "?") || !is(m->next->next, ":") || name->kind != WORD ||
        (more(name->next, NULL) && !is(name->next, ";")))
      return false;
    Token *alias = type_declaration(owner, name);
    if (!is(alias, "type") || !is(alias->next->next, "="))
      return false;
    Token *rhs = alias->next->next->next;
    Token *decl = type_declaration(owner, rhs->next->next);
    if (!is(decl, "type") || !is(decl->next->next, "=") || decl->next->next->next != body ||
        body->next != statement_end(decl, NULL) || !is(rhs, "boolean") || !is(rhs->next, "|") ||
        rhs->next->next->next != statement_end(rhs, NULL))
      return false;
    found = true;
  }
  return found;
}

/* Resolve only one direct value import. An aliased import can have a
   different local name from the declaration that supplies the proof. */
static Module *direct_value_source(Module *owner, Token *key) {
  Module *source = NULL;
  for (TokenRef *r = owner->imports; r; r = r->next) {
    Token *list = r->token->next;
    if (!is(list, "{") || !is(list->next, "from"))
      continue;
    Token *path = list->next->next;
    for (Token *p = list->child; more(p, NULL); p = find(p, NULL, ",")->next) {
      if (!is(p, key->text) || (more(p->next, NULL) && !is(p->next, ",")))
        continue;
      for (Edge *e = owner->edges; e; e = e->next) {
        size_t n = strlen(e->spec);
        if (e->target && !e->target->syntax_error && strlen(path->text) == n + 2 &&
            !strncmp(path->text + 1, e->spec, n)) {
          if (source && source != e->target)
            return NULL;
          source = e->target;
        }
      }
    }
  }
  return source;
}

/* A fresh symbol cannot introduce a string-valued "then" key. */
static bool imported_symbol_key(Module *owner, Token *key) {
  if (key->kind != WORD || more(key->next, NULL))
    return false;
  Module *source = direct_value_source(owner, key);
  if (!source || source == owner)
    return false;
  for (Token *t = source->tokens; more(t, NULL); t = t->next) {
    if (!is(t, "export") || !is(t->next, "const") || !is(t->next->next, key->text))
      continue;
    Token *assign = t->next->next->next, *ctor = assign->next;
    Context scope = {.block = source->tokens};
    if (is(assign, ":") && is(assign->next, "unique") && is(assign->next->next, "symbol") &&
        is(assign->next->next->next, "=") && is(assign->next->next->next->next, "Symbol") &&
        !lexical_declaration(&scope, assign->next->next->next->next))
      return true;
    return is(assign, "=") && is(ctor, "Symbol") && is(ctor->next, "(") &&
           ctor->next->next == statement_end(t, NULL) && !lexical_declaration(&scope, ctor);
  }
  return false;
}

static bool plain_fields(Module *owner, Token *body) {
  if (body->child->kind != WORD)
    return false;
  for (Token *prev = NULL, *t = body->child; more(t, NULL); prev = t, t = t->next) {
    if (is(t, "then") || t->kind == STRING || t->kind == TEMPLATE)
      return false;
    if (is(t, "[") && more(t->child, NULL) && !is(prev, ":") && !is(prev, "|") &&
        !(is(t->next, ":") && imported_symbol_key(owner, t->child)))
      return false;
  }
  return true;
}

static bool promise_interface(Module *owner, Token *decl) {
  if (!is(decl, "interface"))
    return false;
  Token *body = type_delimiter(decl->next, NULL, "{");
  Token *base = type_delimiter(decl->next, body, "extends");
  /* Only the invariant form Wrapper<T> extends Promise<T> is modeled. */
  Token *param = decl->next->next;
  if (!is(param, "<") || param->next->kind != WORD || !is(param->next->next, ">") ||
      param->next->next->next != base || !is(body, "{") || !is(base, "extends") || !is(base->next, "Promise") ||
      !is(base->next->next, "<") || !is(base->next->next->next, param->next->text) ||
      !is(base->next->next->next->next, ">") || base->next->next->next->next->next != body ||
      type_owner(owner, base->next))
    return false;
  for (TokenRef *r = owner->imports; r; r = r->next)
    if (mentions(r->token, statement_end(r->token, NULL), base->next))
      return false;
  for (TokenRef *r = owner->types[type_bucket(decl->next->text)]; r; r = r->next)
    if (r->token != decl && is(r->token->next, decl->next->text))
      return false;
  for (Token *t = body->child; more(t, NULL); t = t->next)
    if (is(t, "then") || t->kind == STRING || is(t, "["))
      return false;
  return true;
}

static Type projection(Context *c, Module *owner, Token *decl) {
  if (!decl || !owner)
    return BAD;
  Type id = make(c, PULSEC_TK_NOMINAL, decl->text, PROJECTION, PULSEC_INVALID_ID, 0);
  if (id) {
    Projection *p = NEW(c->scratch, Projection);
    *p = (Projection){owner, decl, c->env};
    c->ir->projections[id] = p;
    if (plain_interface(owner, decl, 0) || (is(decl, "class") && decl->next->kind == WORD && class_body(owner, decl->next)) ||
        (is(decl, "{") && (plain_fields(owner, decl) || recursive_data(owner, decl))))
      c->ir->promise_flags[id] = COMPUTED;
    else if (promise_interface(owner, decl))
      c->ir->promise_flags[id] = COMPUTED | THENABLE;
  }
  return id;
}

/* Lint needs the apparent receiver of a conditional. When every non-never
   leaf constructs the same generic class, keep only invariant arguments.
   Different or unresolved arguments remain opaque to member lookup. */
static Type common_class(Context *c, Token *start, Token *end, unsigned depth) {
  if (depth >= 16 || ++c->ir->visits > c->ir->visit_limit)
    return BAD;
  Token *question = type_delimiter(start, end, "?");
  if (!more(question, end)) {
    if (is(start, "never") && !more(start->next, end))
      return NEVER;
    if (!is(start->next, "<") || !more(start->next, end))
      return BAD;
    Token *close = type_delimiter(start->next->next, end, ">");
    if (!is(close, ">") || more(close->next, end))
      return BAD;
    Module *owner = type_owner(c->origin, start);
    if (!owner || !is(type_declaration(owner, start), "class"))
      return BAD;
    return annotation(c, start, end);
  }
  Token *extends = type_delimiter(start, question, "extends");
  if (!more(extends, question))
    return BAD;
  unsigned level = 0;
  Token *colon = question->next;
  for (; more(colon, end); colon = colon->next) {
    if (is(colon, "<")) {
      colon = type_delimiter(colon->next, end, ">");
      if (!more(colon, end))
        return BAD;
    } else if (is(colon, "?"))
      level++;
    else if (is(colon, ":")) {
      if (!level)
        break;
      level--;
    }
  }
  if (!more(colon, end))
    return BAD;
  Type a = common_class(c, question->next, colon, depth + 1);
  Type b = common_class(c, colon->next, end, depth + 1);
  if (!a || !b)
    return BAD;
  if (a == NEVER || b == NEVER)
    return a == NEVER ? b : a;
  IR *ir = c->ir;
  Projection *x = ir->projections[a], *y = ir->projections[b];
  if (!x || !y || x->decl != y->decl)
    return BAD;
  Context local = *c;
  local.env = local.scope = NULL;
  local.origin = x->owner;
  Token *params = x->decl->next->next;
  if (!is(params, "<"))
    return BAD;
  Token *stop = type_delimiter(params->next, NULL, ">");
  for (Token *p = params->next; more(p, stop);) {
    while (is(p, "out") || is(p, "in"))
      p = p->next;
    Context left = local, right = local;
    left.env = x->env;
    right.env = y->env;
    Binding *l = lookup(&left, p->text, true), *r = lookup(&right, p->text, true);
    Type chosen = BAD;
    if (l && r && l->type && r->type) {
      Projection *lp = ir->projections[l->type], *rp = ir->projections[r->type];
      if (l->type == r->type || (lp && rp && lp->decl == rp->decl && is(lp->decl, "class") &&
                                !is(lp->decl->next->next, "<")))
        chosen = l->type;
    }
    if (!chosen)
      chosen = make(c, PULSEC_TK_NOMINAL, "unresolved argument", OPAQUE, PULSEC_INVALID_ID, 0);
    bind(&local, p, chosen, true, false);
    Token *comma = type_delimiter(p, stop, ",");
    p = comma == stop ? stop : comma->next;
  }
  return projection(&local, local.origin, x->decl);
}

static Type projected_member(Context *, Type, Token *, unsigned);

static Type resolve_type_in(Context *c, Module *owner, Token *name, Token *args, Token *end) {
  if (c->depth > 40 || name->kind != WORD)
    return BAD;
  Token *decl = owner ? type_declaration(owner, name) : NULL;
  if (!decl)
    return BAD;
  Expansion expansion = {decl, c->expanding};
  if (is(decl, "type")) {
    for (Expansion *e = c->expanding; e; e = e->parent)
      if (e->decl == decl && is(decl->next->next, "=") && is(decl->next->next->next, "{") &&
          decl->next->next->next->next == statement_end(decl, NULL))
        return projection(c, owner, decl->next->next->next);
      else if (e->decl == decl)
        return make(c, PULSEC_TK_NOMINAL, "recursive", OPAQUE, PULSEC_INVALID_ID, 0);
  }
  Context local = *c;
  local.expanding = &expansion;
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
      while (is(param, "in") || is(param, "out") || is(param, "const"))
        param = param->next;
      if (!more(arg, end)) {
        Token *init = type_delimiter(param->next, comma, "=");
        if (more(init, comma))
          value = annotation(&local, init->next, comma);
      }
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
    /* A homomorphic map with an optional empty intersection preserves
       non-null record members. Do not erase key remapping or modifiers. */
    if (is(rhs, "{") && is(rhs->child, "[") && (!more(rhs->next, stop) ||
        (is(rhs->next, "&") && is(rhs->next->next, "{") && !more(rhs->next->next->child, NULL) &&
         !more(rhs->next->next->next, stop)))) {
      Token *key = rhs->child->child, *source = key->next->next->next;
      Token *value = rhs->child->next->next, *index = value->next;
      if (key->kind == WORD && is(key->next, "in") && is(key->next->next, "keyof") &&
          source->kind == WORD && !is(key, source->text) && !more(source->next, NULL) &&
          is(rhs->child->next, ":") && is(value, source->text) && is(index, "[") &&
          is(index->child, key->text) && !more(index->child->next, NULL) && !more(index->next, NULL)) {
        Binding *base = lookup(&local, source->text, true);
        if (base && (c->ir->kinds[base->type] == PULSEC_TK_RECORD || c->ir->projections[base->type]))
          return base->type;
      }
    }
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
    if (is(rhs, name->text))
      return BAD;
    if (more(type_delimiter(rhs, stop, "extends"), stop)) {
      /* K extends keyof T ? T[K] : F in lint mode. */
      if (c->project->lint && input && is(rhs->next, "extends") && is(rhs->next->next, "keyof") &&
          rhs->next->next->next->kind == WORD) {
        Token *question = type_delimiter(rhs->next->next->next->next, stop, "?");
        Token *colon = is(question, "?") ? type_delimiter(question->next, stop, ":") : stop;
        Binding *owner_b = lookup(&local, rhs->next->next->next->text, true);
        if (is(question, "?") && is(colon, ":") && owner_b &&
            c->ir->kinds[input->type] == PULSEC_TK_LITERAL && c->ir->names[input->type]) {
          const char *kname = c->ir->names[input->type];
          Type prop = property(c->ir, owner_b->type, kname);
          if (!prop && c->ir->projections[owner_b->type]) {
            Token ktok = {.kind = WORD, .text = kname};
            prop = projected_member(&local, owner_b->type, &ktok, 0);
          }
          if (prop) {
            if (is(question->next, rhs->next->next->next->text) && is(question->next->next, "[") &&
                is(question->next->next->child, rhs->text) && !more(question->next->next->child->next, NULL) &&
                question->next->next->next == colon)
              return prop;
            return annotation(&local, question->next, colon);
          }
          return annotation(&local, colon->next, stop);
        }
      }
      /* number extends Ms['length' & keyof Ms] ? S : Ms extends [] ? S : ... in lint mode. */
      if (c->project->lint && is(rhs, "number") && is(rhs->next, "extends")) {
        Token *question = type_delimiter(rhs->next->next, stop, "?");
        Token *colon = is(question, "?") ? type_delimiter(question->next, stop, ":") : stop;
        if (is(question, "?") && is(colon, ":") && colon->next->kind == WORD &&
            is(colon->next->next, "extends") && is(colon->next->next->next, "[") &&
            !more(colon->next->next->next->child, NULL) && is(colon->next->next->next->next, "?")) {
          Binding *ms = lookup(&local, colon->next->text, true);
          if (ms && c->ir->kinds[ms->type] == PULSEC_TK_TUPLE && !c->ir->b[ms->type])
            return annotation(&local, question->next, colon);
        }
      }
      /* A declared class is always assignable to itself. Match the
         declaration, not the spelling of a potentially shadowed name. */
      if (input && is(rhs->next, "extends") && c->ir->projections[input->type]) {
        Projection *value = c->ir->projections[input->type];
        Token *question = type_delimiter(rhs->next->next, stop, "?");
        if (is(question, "?") && is(question->next, rhs->text) && is(question->next->next, ":") &&
            is(value->decl, "class") && !is(value->decl->next->next, "<")) {
          for (Token *arm = rhs->next->next; more(arm, question); arm = arm->next->next) {
            if (arm->kind != WORD || !(arm->next == question || is(arm->next, "|")))
              break;
            Module *candidate = type_owner(owner, arm);
            if (candidate == value->owner && type_declaration(candidate, arm) == value->decl)
              return input->type;
            if (arm->next == question)
              break;
          }
        }
      }
      return common_class(&local, rhs, stop, 0);
    }
    return annotation(&local, rhs, stop);
  }
  return projection(&local, owner, decl);
}

static Type resolve_type(Context *c, Token *name, Token *args, Token *end) {
  Module *owner = type_owner(c->origin, name);
  if (!owner) {
    for (TokenRef *r = c->origin->imports; r; r = r->next) {
      Token *list = is(r->token->next, "type") ? r->token->next->next : r->token->next;
      if (!is(list, "{") || !is(list->next, "from") || !more(find(list->child, NULL, name->text), NULL))
        continue;
      Token *path = list->next->next;
      for (Edge *e = c->origin->edges; e; e = e->next)
        if (!e->reexport && e->target && !e->target->syntax_error && strlen(path->text) == strlen(e->spec) + 2 &&
            !strncmp(path->text + 1, e->spec, strlen(e->spec)) && !type_declaration(e->target, name))
          owner = e->target;
    }
  }
  if (owner && !type_declaration(owner, name)) {
    Module *star = NULL;
    for (Token *t = owner->tokens; more(t, NULL); t = t->next) {
      if (!is(t, "export") || !is(t->next, "type") || !is(t->next->next, "*") || !is(t->next->next->next, "from"))
        continue;
      Token *path = t->next->next->next->next;
      for (Edge *e = owner->edges; e; e = e->next)
        if (e->target && strlen(path->text) == strlen(e->spec) + 2 && !strncmp(path->text + 1, e->spec, strlen(e->spec))) {
          if (star)
            return BAD;
          star = e->target;
        }
    }
    if (star && !owner->stars)
      owner = star;
    if (type_declaration(owner, name))
      return resolve_type_in(c, owner, name, args, end);
    for (Token *t = owner->tokens; more(t, NULL); t = t->next) {
      if (!is(t, "export"))
        continue;
      Token *list = is(t->next, "type") ? t->next->next : t->next;
      if (!is(list, "{"))
        continue;
      for (Token *n = list->child; more(n, NULL); n = find(n, NULL, ",")->next) {
        Token *local = is(n->next, "as") ? n->next->next : n;
        if (!is(local, name->text))
          continue;
        if (!is(list->next, "from"))
          return resolve_type_in(c, owner, n, args, end);
        Token *path = list->next->next;
        for (Edge *e = owner->edges; e; e = e->next)
          if (e->reexport && e->target && strlen(path->text) == strlen(e->spec) + 2 &&
              !strncmp(path->text + 1, e->spec, strlen(e->spec)))
            return resolve_type_in(c, star_source(e->target, n), n, args, end);
      }
    }
  }
  if (!owner || !type_declaration(owner, name)) {
    for (TokenRef *r = c->origin->imports; r; r = r->next) {
      Token *list = is(r->token->next, "type") ? r->token->next->next : r->token->next;
      if (!is(list, "{") || !is(list->next, "from"))
        continue;
      for (Token *n = list->child; more(n, NULL); n = find(n, NULL, ",")->next)
        if (is(n->next, "as") && is(n->next->next, name->text)) {
          Token *path = list->next->next;
          for (Edge *e = c->origin->edges; e; e = e->next)
            if (!e->reexport && e->target && strlen(path->text) == strlen(e->spec) + 2 &&
                !strncmp(path->text + 1, e->spec, strlen(e->spec)))
              return resolve_type_in(c, star_source(e->target, n), n, args, end);
        }
    }
  }
  return resolve_type_in(c, owner, name, args, end);
}

static Token *field_end(Token *type) {
  Token *prev = NULL;
  for (Token *t = type; more(t, NULL); prev = t, t = t->next) {
    if (is(t, ";") || is(t, ","))
      return t;
    if (prev && t->line > prev->line && is(t, "[") && more(t->child, NULL) && is(t->next, ":"))
      return t;
    if (prev && t->line > prev->line && t->kind == WORD &&
        (is(t->next, ":") || is(t->next, "(") || is(t->next, "?") || is(t->next, "<") || is(t, "readonly") ||
         is(t, "get") || is(t, "async") || is(t, "protected") || is(t, "private")))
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
  if (is_map_tuple_pair(ir->a[a], ir->kinds[left], ir->kinds[right])) {
    Type x = ir->elements[ir->a[left] + 1], y = ir->elements[ir->a[right] + 1];
    Type value = is_array_pair(ir->kinds[x], ir->kinds[y])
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

typedef struct {
  Type base;
  Token *keys, *end;
  bool pick;
} KeyFilter;

static Type filter_projection(Context *c, Type base, Token *keys, Token *end, bool pick) {
  if (!base || keys == end)
    return BAD;
  for (Token *t = keys; more(t, end); t = t->next->next) {
    if (t->kind != STRING || strchr(t->text, '\\'))
      return BAD;
    if (t->next == end)
      break;
    if (!is(t->next, "|") || t->next->next == end)
      return BAD;
  }
  Type id = make(c, PULSEC_TK_NOMINAL, pick ? "Pick" : "Omit", OPAQUE, PULSEC_INVALID_ID, 0);
  if (id) {
    KeyFilter *o = NEW(c->scratch, KeyFilter);
    *o = (KeyFilter){base, keys, end, pick};
    c->ir->omissions[id] = o;
  }
  return id;
}

static Type projected_member(Context *c, Type receiver, Token *key, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 24 || members_depth_exceeded(depth, ++ir->visits, ir->visit_limit))
    return BAD;
  if (receiver == ANY)
    return ANY;
  KeyFilter *omit = ir->omissions[receiver];
  if (omit) {
    if (key->kind != WORD)
      return BAD;
    size_t len = strlen(key->text);
    bool selected = false;
    for (Token *t = omit->keys; more(t, omit->end); t = t->next->next) {
      if (strlen(t->text) == len + 2 && !strncmp(t->text + 1, key->text, len))
        selected = true;
      if (t->next == omit->end)
        break;
    }
    if (selected != omit->pick)
      return BAD;
    return projected_member(c, omit->base, key, depth + 1);
  }
  if (ir->kinds[receiver] == PULSEC_TK_UNION || ir->kinds[receiver] == PULSEC_TK_INTERSECTION) {
    Type a = ir->elements[ir->a[receiver]], b = ir->elements[ir->a[receiver] + 1];
    Type left = projected_member(c, a, key, depth + 1);
    Type right = projected_member(c, b, key, depth + 1);
    if (ir->kinds[receiver] == PULSEC_TK_INTERSECTION || a == VOID || b == VOID || a == UNDEFINED || b == UNDEFINED || a == NULL_TYPE || b == NULL_TYPE)
      return left ? left : right;
    if (left == right)
      return left;
    Projection *l = ir->projections[left], *r = ir->projections[right];
    if (l && r && l->decl == r->decl && is(l->decl, "interface") && !is(l->decl->next->next, "<"))
      return left;
    if (ir->kinds[left] == PULSEC_TK_UNION && ir->kinds[right] == PULSEC_TK_UNION &&
        ir->elements[ir->a[left] + 1] == UNDEFINED && ir->elements[ir->a[right] + 1] == UNDEFINED) {
      Type a = ir->elements[ir->a[left]], b = ir->elements[ir->a[right]];
      if (is_same_collection_nominal(ir->kinds[a], ir->a[a], ir->kinds[b], ir->a[b]))
        return pair(c, merge_collection(c, a, b), UNDEFINED, false);
    }
    if (left && right && is_same_collection_nominal(ir->kinds[left], ir->a[left], ir->kinds[right], ir->a[right]))
      return merge_collection(c, left, right);
    if (array_type(ir, left) && array_type(ir, right) && ir->kinds[left] == PULSEC_TK_ARRAY && ir->kinds[right] == PULSEC_TK_ARRAY)
      return container(c, 0, pair(c, ir->a[left], ir->a[right], false));
    return pair(c, left, right, false);
  }
  if (is(key, "length") && (receiver == STR || receiver == BYTES || ir->kinds[receiver] == PULSEC_TK_ARRAY))
    return NUMBER_TYPE;
  if (array_type(ir, receiver)) {
    if (is(key, "push") || is(key, "unshift"))
      return callable(c, NUMBER_TYPE, NULL, 0);
    if (is(key, "forEach"))
      return callable(c, VOID, NULL, 0);
  }
  Projection *p = ir->projections[receiver];
  if (!p)
    return property(ir, receiver, key->text);
  Context local = *c;
  local.env = p->env;
  local.origin = p->owner;
  Token *decl = p->decl;
  Token *body = is(decl, "{") ? decl : type_delimiter(decl->next, NULL, "{");
  if (!is(body, "{"))
    return BAD;
  if (is(decl, "namespace")) {
    Type fn = BAD;
    for (Token *t = body->child; more(t, NULL); t = t->next) {
      if (!is(t, "export"))
        continue;
      bool async = is(t->next, "async");
      Token *member = async ? t->next->next : t->next;
      if (!is(member->next, key->text))
        continue;
      if (!fn && is(member, "const") && is(member->next->next, "=") && is(member->next->next->next, "(")) {
        Token *params = member->next->next->next;
        Token *arrow = type_delimiter(params->next, statement_end(member, NULL), "=>");
        if (!is(arrow, "=>"))
          return BAD;
        fn = expression(&local, params, statement_end(member, NULL));
        if (!fn)
          return BAD;
        continue;
      }
      if (fn || !is(member, "function"))
        return BAD;
      fn = lint_signature(&local, member->next->next, async);
      if (!fn)
        return BAD;
    }
    return fn;
  }
  for (Token *prev = NULL, *t = body->child; more(t, NULL); prev = t, t = t->next) {
    if (is(t, "constructor") && is(t->next, "(")) {
      for (Token *f = t->next->child; more(f, NULL); f = f->next) {
        if ((is(f, "readonly") || is(f, "public") || is(f, "protected")) &&
            is(f->next, key->text) && is(f->next->next, ":")) {
          Token *start = f->next->next->next;
          return annotation(&local, start, type_delimiter(start, NULL, ","));
        }
      }
    }
    if (!is(t, key->text) && !(t->kind == STRING && strlen(t->text) == strlen(key->text) + 2 &&
        !strncmp(t->text + 1, key->text, strlen(key->text))))
      continue;
    if (is(prev, ".") || is(prev, "?."))
      continue;
    if (is(key, "[")) {
      if (!key->child || !t->child || !is(t->child, key->child->text) || more(t->child->next, NULL))
        continue;
      if (p->owner != c->origin) {
        Binding *symbol = lookup(c, key->child->text, false);
        if (!symbol || symbol->type != SYMBOL_TYPE || (symbol->module != p->owner && symbol->module != direct_value_source(p->owner, key->child)) ||
            !is(symbol->declaration, key->child->text))
          continue;
      }
    }
    Token *type = is(t->next, "?") || is(t->next, "!") ? t->next->next : t->next;
    if (is(type, "(") || is(type, "<")) {
      Token *params = is(type, "<") ? type_delimiter(type->next, NULL, ">")->next : type;
      if (is(params, "(") && is(params->next, ":")) {
        Token *ret = params->next->next;
        Token *stop = field_end(ret);
        Token *code = type_delimiter(is(ret, "{") ? ret->next : ret, stop, "{");
        Type result = is(ret, "this") && !more(ret->next, code) ? receiver : signature_result(&local, ret, code);
        if (is(prev, "get"))
          return result;
        Type args[32];
        unsigned count = 0, optional = 0;
        if (c->contextual_member == key && is(type, "<") && is(type->next->next, "extends")) {
          Token *param = type->next, *bound = param->next->next;
          Token *close = type_delimiter(bound, params, ">");
          if (close->next == params && type_delimiter(bound, close, ",") == close)
            bind(&local, param, annotation(&local, bound, close), true, false);
        }
        if (c->contextual_member == key && !parameters(&local, params, args, &count, &optional))
          return BAD;
        Type fn = callable(c, result, args, count);
        if (fn && c->contextual_member == key && is(params->child, "...") && is(decl, "interface")) {
          if (more(find(t->next, NULL, key->text), NULL))
            return BAD;
          ir->rest[fn] = true;
        }
        if (fn && is(type, "<") && ir->kinds[result] == PULSEC_TK_NOMINAL && (ir->a[result] == PROMISE || ir->a[result] == ASYNC_ITERATOR))
          ir->owner[fn] = p->owner;
        return fn;
      }
      return lint_signature(&local, type, is(prev, "async"));
    }
    if (is(type, "=") && is(decl, "class") && is(type->next, "(") && is(type->next->next, "=>") &&
        is(type->next->next->next, "{")) {
      Token *block = type->next->next->next;
      if (bare_returns(block->child))
        return callable(c, VOID, NULL, 0);
      if (is(block->child, "return") && is(block->child->next, "Promise") &&
          !lexical_declaration(&local, block->child->next) && is(statement_end(block->child, NULL), ";") && !more(statement_end(block->child, NULL)->next, NULL))
        return expression(&local, type->next, block->next);
    }
    if (is(type, "=") && is(decl, "class") && is(type->next, "(") && is(type->next->next, ":")) {
      Token *result = type->next->next->next;
      Token *arrow = type_delimiter(result, field_end(result), "=>");
      if (is(arrow, "=>"))
        return callable(c, annotation(&local, result, arrow), NULL, 0);
    }
    if (is(type, "=") && is(decl, "class") && is(type->next, "new")) {
      Token *init = type->next, *args = init->next->next;
      if (is(args, "<"))
        args = type_delimiter(args->next, NULL, ">")->next;
      if (is(args, "(") && (is(args->next, ";") || !more(args->next, NULL) || args->next->line > args->line))
        return expression(&local, init, args->next);
    }
    if (is(type, ":")) {
      Token *start = type->next, *stop = field_end(start);
      return annotation(&local, start, type_delimiter(start, stop, "="));
    }
  }
  if (is(decl, "{") && key->kind == WORD) {
    /* An explicit member always wins. Accept only a trailing dynamic
       string index after simple named properties, never computed keys. */
    Token *t = body->child;
    while (t->kind == WORD && is(t->next, ":") && !is(t, key->text)) {
      Token *stop = field_end(t->next->next);
      if (!is(stop, ";") && !is(stop, ","))
        return BAD;
      t = stop->next;
    }
    if (is(t, "[") && t->child->kind == WORD && is(t->child->next, ":") &&
        is(t->child->next->next, "string") && !more(t->child->next->next->next, NULL) &&
        is(t->next, ":") && is(t->next->next, "any")) {
      Token *stop = t->next->next->next;
      if (!more(stop, NULL) || ((is(stop, ";") || is(stop, ",")) && !more(stop->next, NULL)))
        return ANY;
    }
    return BAD;
  }
  if (is(decl, "class"))
    body = type_delimiter(decl->next, body, "implements");
  Token *base = type_delimiter(decl->next, body, "extends");
  while (more(base, body)) {
    Token *comma = type_delimiter(base->next, body, ",");
    Type parent = annotation(&local, base->next, comma);
    if (ir->kinds[parent] == PULSEC_TK_ARRAY && (is(key, "push") || is(key, "unshift")))
      return callable(c, NUMBER_TYPE, NULL, 0);
    Type member = projected_member(&local, parent, key, depth + 1);
    if (member)
      return member;
    base = comma;
  }
  return BAD;
}

static Token *unique_declaration(Token *body, const char *kind, Token *name, bool exported) {
  Token *result = NULL;
  for (Token *prev = NULL, *t = body; more(t, NULL); prev = t, t = t->next) {
    if (!is(t, kind) || !is(t->next, name->text))
      continue;
    if (result || (exported && !is(prev, "export")))
      return NULL;
    result = t;
  }
  return result;
}

/* Resolve a namespace alias of a constructor with a fixed, local result.
   Its type argument may affect the constructor inputs but not the instance. */
static Type namespace_constructor(Context *c, Projection *ns, Token *key) {
  Token *body = ns->decl->next->next->child;
  Token *alias = unique_declaration(body, "type", key, true);
  if (!alias || !is(alias->next->next, "="))
    return BAD;
  Token *rhs = alias->next->next->next;
  if (rhs->kind != WORD || !is(rhs->next, "<") || !is(rhs->next->next, "any") ||
      !is(rhs->next->next->next, ">") || rhs->next->next->next->next != statement_end(alias, NULL))
    return BAD;
  Token *maker = unique_declaration(body, "type", rhs, false);
  if (!maker || !is(maker->next->next, "<"))
    return BAD;
  Token *param = maker->next->next->next, *close = type_delimiter(param, NULL, ">");
  Token *ctor = close->next->next, *result = ctor->next->next->next;
  if (!is(close, ">") || type_delimiter(param, close, ",") != close || !is(close->next, "=") ||
      !is(ctor, "new") || !is(ctor->next, "(") || !is(ctor->next->next, "=>") ||
      result->kind != WORD || is(result, param->text) || result->next != statement_end(maker, NULL))
    return BAD;
  Token *decl = unique_declaration(body, "interface", result, true);
  if (!decl || !is(decl->next->next, "{"))
    return BAD;
  Context local = *c;
  local.env = local.scope = NULL;
  local.origin = ns->owner;
  /* Namespace members shadow the module index. Keep their types opaque
     until a namespace-local declaration can be instantiated. */
  for (Token *d = body; more(d, NULL); d = d->next)
    if ((is(d, "type") || is(d, "interface") || is(d, "class")) && d->next->kind == WORD)
      bind(&local, d->next, make(c, PULSEC_TK_NOMINAL, "namespace type", OPAQUE, PULSEC_INVALID_ID, 0), true, false);
  Type fn = callable(c, projection(&local, ns->owner, decl), NULL, 0);
  if (fn)
    c->ir->constructor[fn] = true;
  return fn;
}

/* Resolve the callback at its argument position. A contextual result
   supplies T only for a direct, invariant Factory<T> return in the same
   module. Explicit type arguments take precedence. */
static Type argument_context(Context *c, Token *start, Token *args, Token *actual, Type result) {
  if ((!is(actual, "{") && (!is(actual, "(") || (!is(actual->next, "=>") && !is(actual->next, ":")))) ||
      start->kind != WORD)
    return BAD;
  Token *name = start, *decl = NULL;
  Module *owner = NULL;
  Binding *b = lookup(c, start->text, false);
  if (is(start->next, ".")) {
    if (b)
      return BAD;
    Module *ns = namespace_module(c->origin, start, false);
    name = start->next->next;
    owner = ns ? star_source(ns, name) : NULL;
  } else if (b && b->module && b->declaration) {
    owner = b->module;
    name = b->declaration;
  } else if (!b) {
    owner = c->origin;
    for (const Context *scope = c; scope && scope->depth > 1; scope = scope->parent)
      for (Token *t = scope->block; more(t, NULL); t = t->next)
        if (is(t->next, name->text) && (is(t, "function") || is(t, "const") || is(t, "let") || is(t, "var")))
          return BAD;
  }
  if (!owner)
    return BAD;
  Token *types = is(start->next, ".") ? start->next->next->next : start->next;
  if (types != args && (!is(types, "<") || type_delimiter(types->next, args, ">")->next != args))
    return BAD;
  for (Token *t = owner->tokens; more(t, NULL); t = t->next) {
    if (!is(t, "function") || !is(t->next, name->text))
      continue;
    if (decl)
      return BAD;
    decl = t->next;
  }
  if (!decl)
    return BAD;
  Token *params = decl->next, *generic = NULL;
  if (is(params, "<")) {
    generic = params->next;
    params = type_delimiter(generic, NULL, ">")->next;
  }
  if (!is(params, "("))
    return BAD;
  Token *param = params->child;
  if (is(param, "this") && is(param->next, ":"))
    param = type_delimiter(param, NULL, ",")->next;
  for (Token *arg = args->child; arg != actual;) {
    Token *comma = find(arg, actual, ",");
    if (!is(comma, ",") || !more(param, NULL) || is(param, "...") || is(arg, "..."))
      return BAD;
    param = type_delimiter(param, NULL, ",")->next;
    arg = comma->next;
  }
  Token *colon = is(param->next, "?") ? param->next->next : param->next;
  if (!is(colon, ":"))
    return BAD;
  Context local = *c;
  local.origin = owner;
  if (owner != c->origin)
    local.env = local.scope = NULL;
  if (generic) {
    Type inferred = BAD;
    Projection *p = c->ir->projections[result];
    Token *ret = params->next->next;
    if (types != args) {
      Token *close = type_delimiter(types->next, args, ">");
      inferred = annotation(c, types->next, type_delimiter(types->next, close, ","));
    } else if (p && p->owner == owner && is(p->decl, "interface") && is(params->next, ":") &&
               is(ret, p->decl->next->text) && is(ret->next, "<") && is(ret->next->next, generic->text) &&
               (is(ret->next->next->next, ">") || is(ret->next->next->next, ",")) &&
               type_delimiter(ret->next->next, NULL, ">")->next == signature_end(params->next, NULL) &&
               is(p->decl->next->next, "<")) {
      Context target = local;
      target.env = p->env;
      Binding *arg = lookup(&target, p->decl->next->next->next->text, true);
      inferred = arg ? arg->type : BAD;
    }
    if (inferred) {
      bind(&local, generic, inferred, true, false);
      Token *second = type_delimiter(generic, params, ",");
      if (is(second, ",") && is(second->next->next, "=") && types == args && p) {
        Context target = local;
        target.env = p->env;
        Token *params_start = p->decl->next->next;
        Token *other = type_delimiter(params_start->next, NULL, ",")->next;
        Binding *slot = lookup(&target, other->text, true);
        if (slot && is(ret->next->next->next, ",") && is(ret->next->next->next->next, second->next->text))
          bind(&local, second->next, slot->type, true, false);
      }
    }
  }
  if (is(actual, "{")) {
    Token *map = colon->next;
    if (!generic || !is(map->next, "<") || !is(map->next->next, generic->text) ||
        !is(map->next->next->next, ">") || map->next->next->next->next != type_delimiter(map, NULL, ","))
      return BAD;
    Module *source = type_owner(owner, map);
    Token *alias = source ? type_declaration(source, map) : NULL;
    if (!is(alias, "type") || !is(alias->next->next, "<"))
      return BAD;
    Token *param = alias->next->next->next, *body = param->next->next->next;
    if (!is(param->next, ">") || !is(param->next->next, "=") || !is(body, "{") ||
        !is(body->child, "[") || !is(body->child->next, "?") || !is(body->child->next->next, ":"))
      return BAD;
    Token *key = body->child->child, *marker = body->next->next;
    if (!is(key->next, "in") || !is(key->next->next, "keyof") || !is(key->next->next->next, param->text) ||
        more(key->next->next->next->next, NULL) || !is(body->next, "&") || !is(marker, "ThisType") ||
        type_owner(source, marker) || !is(marker->next, "<") || !is(marker->next->next, param->text) ||
        !is(marker->next->next->next, ">") || marker->next->next->next->next != statement_end(alias, NULL))
      return BAD;
    Token *value = body->child->next->next->next;
    if (!is(value, "(") || !is(value->child, param->text) || !is(value->child->next, "[") ||
        !is(value->child->next->child, key->text) || more(value->child->next->child->next, NULL) ||
        !is(value->child->next->next, "extends") || !is(value->next, "|") || !is(value->next->next, "undefined") ||
        !is(value->next->next->next, ";") || more(value->next->next->next->next, NULL))
      return BAD;
    /* Only accept a mapped signature that preserves the original
       argument tuple, result and non-callable alternative. */
    Token *args = value->child->next->next->next, *result = args->next->next;
    if (!is(args, "(") || !is(args->child, "...") || !is(args->child->next->next, ":") ||
        !is(args->child->next->next->next, "infer") || !is(args->next, "=>") || !is(result, "infer") ||
        !is(result->next->next, "?"))
      return BAD;
    Token *copy = result->next->next->next, *fallback = copy->next->next->next->next;
    if (!is(copy, "(") || !is(copy->child, "...") || !is(copy->child->next->next, ":") ||
        !is(copy->child->next->next->next, args->child->next->next->next->next->text) ||
        more(copy->child->next->next->next->next, NULL) || !is(copy->next, "=>") ||
        !is(copy->next->next, result->next->text) || !is(copy->next->next->next, ":") ||
        !is(fallback, param->text) || !is(fallback->next, "[") || !is(fallback->next->child, key->text) ||
        more(fallback->next->child->next, NULL) || more(fallback->next->next, NULL))
      return BAD;
    Binding *target = lookup(&local, generic->text, true);
    return target ? target->type : BAD;
  }
  return annotation(&local, colon->next, type_delimiter(colon->next, NULL, ","));
}

/* Only one arm may supply a call signature. Limit the other arm to a
   single data property without bases, overloads or merged declarations. */
static Type rest_callback(Context *c, Type receiver, Token *key) {
  IR *ir = c->ir;
  Projection *p = ir->projections[receiver];
  if (!p || !is(p->decl, "interface"))
    return BAD;
  Context local = *c;
  local.contextual_member = key;
  Type method = projected_member(&local, receiver, key, 0);
  if (!returns(ir, method) || !ir->rest[method] || ir->b[method] != 1)
    return BAD;
  Type array = ir->elements[ir->a[method]];
  if (ir->kinds[array] != PULSEC_TK_ARRAY)
    return BAD;
  Type union_type = ir->a[array];
  if (ir->kinds[union_type] != PULSEC_TK_UNION)
    return BAD;
  Type a = ir->elements[ir->a[union_type]], b = ir->elements[ir->a[union_type] + 1];
  Type fn = returns(ir, a) ? a : b;
  Projection *other = ir->projections[fn == a ? b : a];
  if (!returns(ir, fn) || !other || !is(other->decl, "interface"))
    return BAD;
  Token *name = other->decl->next, *body = name->next;
  if (is(body, "<"))
    body = type_delimiter(body->next, NULL, ">")->next;
  if (!is(body, "{") || body->child->kind != WORD || !is(body->child->next, ":") ||
      unique_declaration(other->owner->tokens, "interface", name, false) != other->decl)
    return BAD;
  Token *end = field_end(body->child->next->next);
  return !more(end, NULL) || ((is(end, ";") || is(end, ",")) && !more(end->next, NULL)) ? fn : BAD;
}

/* A static factory returning its own class may inherit overloaded
   methods. Use only identical callback inputs across every signature. */
static Type inherited_callback(Context *c, Token *base, Token *key) {
  if (lookup(c, base->text, false) || !is(base->next, ".") || !is(base->next->next->next, "(") ||
      !is(base->next->next->next->next, ".") || base->next->next->next->next->next != key)
    return BAD;
  Token *decl = type_declaration(c->origin, base);
  if (!is(decl, "class") || !is(decl->next->next, "extends"))
    return BAD;
  Token *parent = decl->next->next->next, *body = type_delimiter(parent, NULL, "{");
  if (!is(body, "{") || more(find(body->child, NULL, key->text), NULL))
    return BAD;
  Token *factory = find(body->child, NULL, base->next->next->text);
  if (!is(factory->next, "=") || !is(factory->next->next, "(") || !is(factory->next->next->next, ":") ||
      !is(factory->next->next->next->next, base->text) || !is(factory->next->next->next->next->next, "=>"))
    return BAD;
  Token *ancestor = type_declaration(c->origin, parent);
  if (!is(ancestor, "class"))
    return BAD;
  Token *members = type_delimiter(ancestor->next, NULL, "{");
  Token *common = NULL;
  if (!is(members, "{"))
    return BAD;
  for (Token *m = members->child; more(m, NULL); m = m->next) {
    if (!is(m, key->text))
      continue;
    Token *params = is(m->next, "<") ? type_delimiter(m->next->next, NULL, ">")->next : m->next;
    if (!is(params, "(") || !is(params->child->next, ":"))
      return BAD;
    Token *fn = params->child->next->next;
    if (!is(fn, "(") || !is(fn->next, "=>"))
      return BAD;
    if (common) {
      Token *a = common->child, *b = fn->child;
      for (; more(a, NULL) && more(b, NULL); a = a->next, b = b->next)
        if (a->child || b->child || !is(a, b->text))
          return BAD;
      if (more(a, NULL) || more(b, NULL))
        return BAD;
    }
    common = fn;
  }
  if (!common)
    return BAD;
  Context local = *c;
  local.env = local.scope = NULL;
  return annotation(&local, common, NULL);
}

/* Bind the first callback of a uniquely declared method, using the
   class environment rather than the caller's local type aliases. */
static Type method_callback(Context *c, Token *base, Token *key) {
  Binding *b = lookup(c, base->text, false);
  Type receiver = is(base, "this") ? c->self : b ? b->type : BAD;
  Projection *p = c->ir->projections[receiver];
  if (!p || !is(p->decl, "class"))
    return BAD;
  Token *body = type_delimiter(p->decl->next, NULL, "{");
  if (!is(body, "{"))
    return BAD;
  Token *params = NULL;
  for (Token *t = body->child; more(t, NULL); t = t->next) {
    if (!is(t, key->text))
      continue;
    if (params || !is(t->next, "("))
      return BAD;
    params = t->next;
  }
  if (!params || !is(params->child->next, ":"))
    return BAD;
  Context local = *c;
  local.env = p->env;
  local.origin = p->owner;
  Token *start = params->child->next->next;
  return annotation(&local, start, type_delimiter(start, NULL, ","));
}

/* A failed projection can mean either absence or an unresolved type.
   Only a proven absence may remove an arm of an in-test. */
static bool absent_field(Context *c, Type value, Token *key, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 16 || ++ir->visits > ir->visit_limit)
    return false;
  if (ir->kinds[value] == PULSEC_TK_RECORD) {
    for (unsigned i = ir->a[value]; i < ir->a[value] + ir->b[value]; i++)
      if (ir->keys[i] == PULSEC_KEY_INDEX_STRING || is(key, ir->key_names[i]))
        return false;
    return true;
  }
  KeyFilter *omit = ir->omissions[value];
  if (omit)
    return absent_field(c, omit->base, key, depth + 1);
  Projection *p = ir->projections[value];
  if (!p || !is(p->decl, "interface"))
    return false;
  Token *body = type_delimiter(p->decl->next, NULL, "{");
  if (!is(body, "{"))
    return false;
  for (Token *d = p->owner->tokens; more(d, NULL); d = d->next)
    if (d != p->decl && is(d, "interface") && is(d->next, p->decl->next->text))
      return false;
  for (Token *prev = NULL, *t = body->child; more(t, NULL); prev = t, t = t->next)
    if (is(t, key->text) || is(t, "[") || (t->kind == STRING && !is(prev, ":") &&
        (strchr(t->text, '\\') || (strlen(t->text) == strlen(key->text) + 2 &&
         !strncmp(t->text + 1, key->text, strlen(key->text))))))
      return false;
  Token *base = type_delimiter(p->decl->next, body, "extends");
  if (!more(base, body))
    return true;
  Context local = *c;
  local.env = p->env;
  local.origin = p->owner;
  return absent_field(&local, annotation(&local, base->next, body), key, depth + 1);
}

static Type present_arm(Context *c, Type type, Token *key, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 24 || members_depth_exceeded(depth, ++ir->visits, ir->visit_limit))
    return BAD;
  if (ir->kinds[type] == PULSEC_TK_UNION) {
    Type a = present_arm(c, ir->elements[ir->a[type]], key, depth + 1);
    Type b = present_arm(c, ir->elements[ir->a[type] + 1], key, depth + 1);
    return a == NEVER ? b : b == NEVER ? a : pair(c, a, b, false);
  }
  return absent_field(c, type, key, 0) ? NEVER : type;
}

static void narrow_present(Context *c, Token *test) {
  Token *name = test->next->next;
  if (test->kind != STRING || !is(test->next, "in") || name->kind != WORD || more(name->next, NULL) ||
      strchr(test->text, '\\') || strlen(test->text) < 3)
    return;
  Binding *b = lookup(c, name->text, false);
  if (!b || c->ir->kinds[b->type] != PULSEC_TK_UNION)
    return;
  Token key = {.kind = WORD, .text = format(c->scratch, "%.*s", (int)strlen(test->text) - 2, test->text + 1)};
  Type selected = present_arm(c, b->type, &key, 0);
  if (selected && selected != NEVER)
    bind(c, name, selected, false, false);
}

/* A tuple of string literals passed to a key-preserving mapped factory
   gives each property its own name as a literal type. Verify the signature
   at the declaration site before using typeof Table.member as a tag. */
static const char *mapped_tag(Projection *p, Token *key) {
  if (!p || !is(p->decl, "interface"))
    return NULL;
  Token *body = type_delimiter(p->decl->next, NULL, "{");
  if (!is(body, "{"))
    return NULL;
  Token *field = body->child;
  while (more(field, NULL) && !is(field, key->text)) {
    if (field->kind != WORD || !is(field->next, ":"))
      return NULL;
    field = field_end(field->next->next);
    if (is(field, ";") || is(field, ","))
      field = field->next;
  }
  if (!more(field, NULL))
    return NULL;
  Token *query = field->next->next;
  if (!is(field->next, ":") || !is(query, "typeof"))
    return NULL;
  Token *table = query->next, *member = table->next->next;
  if (!is(table->next, ".") || member->kind != WORD || more(member->next, field_end(query)))
    return NULL;
  Token *decl = unique_declaration(p->owner->tokens, "const", table, false);
  if (!decl || !is(decl->next->next, "="))
    return NULL;
  Token *ns = decl->next->next->next, *method = ns->next->next, *args = method->next;
  if (!is(ns->next, ".") || !is(args, "(") || !is(args->child, "[") ||
      more(args->child->next, NULL) || args->next != statement_end(decl, NULL))
    return NULL;
  Module *source = direct_value_source(p->owner, ns);
  Token *space = source ? unique_declaration(source->tokens, "namespace", ns, true) : NULL;
  if (!space || !is(space->next->next, "{"))
    return NULL;
  Token *fn = unique_declaration(space->next->next->child, "const", method, true);
  if (!fn || !is(fn->next->next, "=") || !is(fn->next->next->next, "<"))
    return NULL;
  Token *s = fn->next->next->next->next, *a = s->next->next->next->next;
  if (s->kind != WORD || !is(s->next, "extends") || !is(s->next->next, "string") ||
      !is(s->next->next->next, ",") || a->kind != WORD || !is(a->next, "extends") || !is(a->next->next, "["))
    return NULL;
  Token *head = a->next->next->child, *rest = head->next->next, *params = a->next->next->next->next;
  if (!is(head, s->text) || !is(head->next, ",") || !is(rest, "...") || !is(rest->next, s->text) ||
      !is(rest->next->next, "[") || more(rest->next->next->child, NULL) || more(rest->next->next->next, NULL) ||
      !is(a->next->next->next, ">") || !is(params, "(") || !is(params->child->next, ":") ||
      !is(params->child->next->next, a->text) || more(params->child->next->next->next, NULL) ||
      !is(params->next, ":") || !is(params->next->next, "{") || !is(params->next->next->next, "=>"))
    return NULL;
  Token *index = params->next->next->child;
  if (!is(index, "[") || !is(index->next, ":") || !is(index->next->next, index->child->text) ||
      more(index->next->next->next, NULL) || !is(index->child->next, "in") || !is(index->child->next->next, a->text))
    return NULL;
  Token *slot = index->child->next->next->next;
  if (!is(slot, "[") || !is(slot->child, "number") || more(slot->child->next, NULL) || more(slot->next, NULL))
    return NULL;
  bool present = false;
  size_t n = strlen(member->text);
  for (Token *item = args->child->child; more(item, NULL); item = item->next->next) {
    if (item->kind != STRING || (more(item->next, NULL) && !is(item->next, ",")))
      return NULL;
    if (strlen(item->text) == n + 2 && !strncmp(item->text + 1, member->text, n))
      present = true;
  }
  return present ? member->text : NULL;
}

/* Narrow a union only if every variant declares the same qualified tag. */
static Type matching_variants(Context *c, Type type, Token *key, Token *tag, bool *known, unsigned depth) {
  IR *ir = c->ir;
  if (depth < 24 && ++ir->visits < ir->visit_limit && ir->kinds[type] == PULSEC_TK_UNION) {
    Type a = matching_variants(c, ir->elements[ir->a[type]], key, tag, known, depth + 1);
    Type b = matching_variants(c, ir->elements[ir->a[type] + 1], key, tag, known, depth + 1);
    return a && b ? pair(c, a, b, false) : a ? a : b;
  }
  if (tag->kind == STRING && type && depth < 24) {
    size_t n = strlen(tag->text);
    const char *mapped = mapped_tag(ir->projections[type], key);
    if (mapped && n >= 2 && !strchr(tag->text, '\\'))
      return strlen(mapped) == n - 2 && !strncmp(mapped, tag->text + 1, n - 2) ? type : BAD;
    Type value = projected_member(c, type, key, 0);
    if (ir->kinds[value] == PULSEC_TK_LITERAL && n >= 2 && !strchr(tag->text, '\\'))
      return strlen(ir->names[value]) == n - 2 && !strncmp(ir->names[value], tag->text + 1, n - 2) ? type : BAD;
    *known = false;
    return BAD;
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
  if (!b)
    return;
  IR *ir = c->ir;
  Type variants = b->type, metadata = BAD;
  if (ir->kinds[variants] == PULSEC_TK_INTERSECTION) {
    metadata = ir->elements[ir->a[variants] + 1];
    variants = ir->elements[ir->a[variants]];
    if (ir->kinds[metadata] != PULSEC_TK_RECORD ||
        (ir->b[metadata] && ir->keys[ir->a[metadata]] == PULSEC_KEY_INDEX_STRING))
      return;
  }
  if (ir->kinds[variants] != PULSEC_TK_UNION)
    return;
  Type result = BAD;
  for (Token *t = guard; more(t, NULL);) {
    Token *key = t->next->next, *tag = key->next->next;
    if (!is(t, guard->text) || !is(t->next, ".") || !is(key->next, "===") || (tag->kind != STRING && !is(tag->next, ".")))
      return;
    bool known = true;
    if (metadata && property(ir, metadata, key->text))
      return;
    Type selected = matching_variants(c, variants, key, tag, &known, 0);
    if (!known || !selected)
      return;
    result = result ? pair(c, result, selected, false) : selected;
    t = tag->kind == STRING ? tag->next : tag->next->next->next;
    if (!more(t, NULL))
      break;
    if (is(t, "&&") && !more(find(t, NULL, "||"), NULL) && !more(find(t, NULL, "?"), NULL))
      break;
    if (!is(t, "||"))
      return;
    t = t->next;
  }
  bind(c, guard, metadata ? pair(c, result, metadata, true) : result, false, false);
}

/* A spread prefix can be flattened slot by slot only when every
   alternative places the suffix at the same offset. */
static int tuple_width(IR *ir, Type type, unsigned depth) {
  if (depth >= 24 || members_depth_exceeded(depth, ++ir->visits, ir->visit_limit))
    return -1;
  if (is_fixed_tuple_kind(ir->kinds[type], ir->rest[type]))
    return (int)ir->b[type];
  if (ir->kinds[type] != PULSEC_TK_UNION)
    return -1;
  int left = tuple_width(ir, ir->elements[ir->a[type]], depth + 1);
  return left >= 0 && left == tuple_width(ir, ir->elements[ir->a[type] + 1], depth + 1) ? left : -1;
}

/* An overloaded factory supplies a context to its returned arrow only
   when every signature returns the same Handler<T> for its own T. */
static Type factory_context(Context *c, Type type) {
  Projection *p = c->ir->projections[type];
  if (!p || !is(p->decl, "interface") || !is(p->decl->next->next, "{"))
    return BAD;
  Token *name = p->decl->next;
  for (TokenRef *r = p->owner->types[type_bucket(name->text)]; r; r = r->next)
    if (r->token != p->decl && is(r->token->next, name->text))
      return BAD;
  Token *first = NULL;
  for (Token *t = name->next->child; more(t, NULL);) {
    if (!is(t, "<") || t->next->kind != WORD)
      return BAD;
    Token *close = type_delimiter(t->next, NULL, ">"), *args = close->next;
    if (!is(close, ">") || type_delimiter(t->next, close, ",") != close || !is(args, "(") || !is(args->next, ":"))
      return BAD;
    Token *result = args->next->next, *end = result->next->next->next;
    if (result->kind != WORD || (first && !is(result, first->text)) || is(result, t->next->text) ||
        !is(result->next, "<") || !is(result->next->next, t->next->text) || !is(end, ">"))
      return BAD;
    first = result;
    t = end->next;
    if (is(t, ";") || is(t, ","))
      t = t->next;
    else if (more(t, NULL) && t->line <= end->line)
      return BAD;
  }
  if (!first)
    return BAD;
  Context local = *c;
  local.env = local.scope = p->env;
  local.origin = p->owner;
  Type opaque = make(c, PULSEC_TK_NOMINAL, "factory parameter", OPAQUE, PULSEC_INVALID_ID, 0);
  bind(&local, first->next->next, opaque, true, false);
  Type callback = annotation(&local, first, first->next->next->next->next);
  return returns(c->ir, callback) ? callable(c, callback, NULL, 0) : BAD;
}

static Type tuple_slot(Context *c, Type type, unsigned index, unsigned depth) {
  IR *ir = c->ir;
  if (depth > 24 || ++ir->visits > ir->visit_limit)
    return BAD;
  if (type == ANY)
    return ANY;
  if (ir->kinds[type] == PULSEC_TK_UNION) {
    Type x = ir->elements[ir->a[type]], y = ir->elements[ir->a[type] + 1];
    if (x == UNDEFINED || y == UNDEFINED)
      return tuple_slot(c, x == UNDEFINED ? y : x, index, depth + 1);
    Type a = tuple_slot(c, ir->elements[ir->a[type]], index, depth + 1);
    Type b = tuple_slot(c, ir->elements[ir->a[type] + 1], index, depth + 1);
    return pair(c, a, b, false);
  }
  if (ir->kinds[type] == PULSEC_TK_ARRAY)
    return ir->a[type];
  if (ir->kinds[type] != PULSEC_TK_TUPLE)
    return BAD;
  uint32_t slot = tuple_slot_resolved_index(index, ir->b[type], ir->rest[type]);
  if (slot >= ir->b[type])
    return UNDEFINED;
  return ir->elements[ir->a[type] + slot];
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

/* A tuple-returning call interface can expose a fixed callback slot even
   when overload selection and the other tuple slots are unresolved. */
static Type tuple_callbacks(Context *c, Projection *p) {
  if (!p || !is(p->decl, "{") || !is(p->decl->child, "<"))
    return BAD;
  Type slots[16] = {0};
  unsigned count = 0;
  Context local = *c;
  local.origin = p->owner;
  local.env = p->env;
  for (Token *t = p->decl->child; more(t, NULL);) {
    if (!is(t, "<"))
      return BAD;
    Token *param = t->next, *close = type_delimiter(param, NULL, ">"), *list = close->next;
    if (param->kind != WORD || !is(close, ">") || !is(list, "(") || !is(list->next, ":") ||
        !is(list->next->next, "[") || type_delimiter(param, close, ",") != close)
      return BAD;
    Token *tuple = list->next->next;
    Context sig = local;
    Type unresolved = make(c, PULSEC_TK_NOMINAL, "generic slot", OPAQUE, PULSEC_INVALID_ID, 0);
    if (!unresolved)
      return BAD;
    bind(&sig, param, unresolved, true, false);
    unsigned n = 0;
    for (Token *item = tuple->child; more(item, NULL);) {
      if (n == 16 || is(item, "..."))
        return BAD;
      Token *comma = type_delimiter(item, NULL, ",");
      Type fn = annotation(&sig, item, comma);
      Type ret = returns(c->ir, fn);
      if (ret && (ret == VOID || (c->ir->kinds[ret] == PULSEC_TK_NOMINAL && c->ir->a[ret] == PROMISE))) {
        if (!count)
          slots[n] = fn;
        else if (returns(c->ir, slots[n]) != ret &&
                 !(c->ir->kinds[returns(c->ir, slots[n])] == PULSEC_TK_NOMINAL &&
                   c->ir->a[returns(c->ir, slots[n])] == PROMISE && c->ir->a[ret] == PROMISE &&
                   c->ir->masks[ret] == c->ir->masks[returns(c->ir, slots[n])]))
          return BAD;
      } else {
        if (count && returns(c->ir, slots[n]))
          return BAD;
        slots[n] = unresolved;
      }
      n++;
      item = comma->next;
    }
    if (!n || (count && n != count))
      return BAD;
    count = n;
    t = tuple->next;
    if (is(t, ";") || is(t, ","))
      t = t->next;
    else if (more(t, NULL) && t->line <= tuple->line)
      return BAD;
  }
  if (c->ir->ne > LIMIT - count)
    return decline(c);
  unsigned start = c->ir->ne;
  for (unsigned i = 0; i < count; i++)
    c->ir->elements[c->ir->ne++] = slots[i];
  return make(c, PULSEC_TK_TUPLE, "tuple", start, count, count);
}

/* In a rest-parameter implementation of two overloads, only the
   callable result can supply context to a returned function expression. */
static Type factory_handler(Context *c, Projection *p) {
  if (!p || !is(p->decl, "interface") ||
      unique_declaration(p->owner->tokens, "interface", p->decl->next, false) != p->decl)
    return BAD;
  Token *start = p->decl->next->next, *body = type_delimiter(start, NULL, "{");
  if (!is(body, "{") || more(type_delimiter(start, body, "extends"), body))
    return BAD;
  Context scope = *c;
  scope.origin = p->owner;
  scope.env = p->env;
  Type handler = BAD;
  bool promise = false;
  for (Token *sig = body->child; more(sig, NULL);) {
    Token *name = sig->next->next;
    if (!is(sig, "(") || !is(sig->next, ":") || name->kind != WORD || !is(name->next, "<"))
      return BAD;
    Token *close = type_delimiter(name->next->next, NULL, ">");
    if (!is(close, ">"))
      return BAD;
    Type result = annotation(&scope, name, close->next);
    if (!handler && returns(c->ir, result))
      handler = result;
    else if (!promise && c->ir->kinds[result] == PULSEC_TK_NOMINAL && c->ir->a[result] == PROMISE)
      promise = true;
    else
      return BAD;
    sig = close->next;
    if (is(sig, ";") || is(sig, ","))
      sig = sig->next;
    else if (more(sig, NULL) && sig->line == close->line)
      return BAD;
  }
  return promise ? handler : BAD;
}

/* A closed set of call signatures has a known result even when overload
   selection depends on types that are not represented in the lint IR. */
static bool void_signatures(Projection *p) {
  if (!p || !is(p->decl, "interface"))
    return false;
  Token *name = p->decl->next, *body = type_delimiter(name->next, NULL, "{");
  if (!is(body, "{") || more(type_delimiter(name->next, body, "extends"), body))
    return false;
  for (Token *t = p->owner->tokens; more(t, NULL); t = t->next)
    if (t != p->decl && is(t, "interface") && is(t->next, name->text))
      return false;
  bool found = false;
  for (Token *t = body->child; more(t, NULL);) {
    if (is(t, "<"))
      t = type_delimiter(t->next, NULL, ">")->next;
    if (!is(t, "(") || !is(t->next, ":") || !is(t->next->next, "void"))
      return false;
    Token *result = t->next->next;
    t = result->next;
    if (is(t, ";") || is(t, ","))
      t = t->next;
    else if (more(t, NULL) && t->line == result->line)
      return false;
    found = true;
  }
  return found;
}

/* In a direct return, Omit<T, "key"> & ThisType<T> contextually types
   the object's methods with the same T returned by the wrapper. */
static bool contextual_wrapper(Context *c, Token *start, Token *end) {
  if (start->kind != WORD || !is(start->next, "(") || start->next->next != end ||
      !is(start->next->child, "{") || more(start->next->child->next, NULL))
    return false;
  Binding *b = lookup(c, start->text, false);
  if (!b || !b->declaration || !b->module || !is(b->declaration->next, "<"))
    return false;
  Token *param = b->declaration->next->next, *stop = type_delimiter(param, NULL, ">");
  Token *comma = type_delimiter(param, stop, ","), *params = stop->next;
  if ((comma != stop && comma->next != stop) || !is(params, "(") || !is(params->next, ":") ||
      !is(params->next->next, param->text) || signature_end(params->next, NULL) != params->next->next->next)
    return false;
  Token *arg = params->child, *omit = arg->next->next;
  if (!is(arg->next, ":") || !is(omit, "Omit") || !is(omit->next, "<") ||
      !is(omit->next->next, param->text) || !is(omit->next->next->next, ","))
    return false;
  Token *key = omit->next->next->next->next, *self = key->next->next->next;
  return key->kind == STRING && is(key->next, ">") && is(key->next->next, "&") &&
         is(self, "ThisType") && is(self->next, "<") && is(self->next->next, param->text) &&
         is(self->next->next->next, ">") && !more(self->next->next->next->next, NULL) &&
         !type_owner(b->module, self) && !type_owner(b->module, omit);
}

/* No named exceptions or inherited properties may change the result of
   a dynamic string lookup. */
static Type string_index(Context *c, Projection *p) {
  if (!is(p->decl, "interface") || !is(p->decl->next->next, "{"))
    return BAD;
  Token *index = p->decl->next->next->child;
  if (!is(index, "[") || !is(index->child->next, ":") || !is(index->child->next->next, "string") ||
      more(index->child->next->next->next, NULL) || !is(index->next, ":"))
    return BAD;
  Token *start = index->next->next, *stop = field_end(start);
  if (more(stop, NULL) && (!(is(stop, ";") || is(stop, ",")) || more(stop->next, NULL)))
    return BAD;
  for (Token *t = p->owner->tokens; more(t, NULL); t = t->next)
    if (t != p->decl && is(t, "interface") && is(t->next, p->decl->next->text))
      return BAD;
  Context local = *c;
  local.env = p->env;
  local.origin = p->owner;
  return annotation(&local, start, stop);
}

/* Select a null argument only when every overload wraps its input
   unchanged in the same generic record. */
static Type nullable_overload(Context *c, Token *name, Token *arg, Token *close) {
  Token *wrapper = NULL;
  Type selected = BAD;
  for (Token *t = c->origin->tokens; more(t, NULL); t = t->next) {
    if (!is(t, "function") || !is(t->next, name->text))
      continue;
    Token *generic = t->next->next, *list = generic->next->next->next;
    if (!is(generic, "<") || !is(generic->next->next, ">") || !is(list, "(") || !is(list->next, ":"))
      return BAD;
    Token *param = generic->next, *ret = list->next->next;
    Token *input = list->child->next;
    if (is(input, "?"))
      input = input->next;
    if (!is(input, ":") || !is(input->next, param->text) || !is(ret->next, "<") ||
        !is(ret->next->next, param->text) || (wrapper && !is(ret, wrapper->text)))
      return BAD;
    wrapper = ret;
    if (is(signature_end(list->next, NULL), "{"))
      continue;
    Token *a = input->next->next, *b = ret->next->next->next;
    if (is(a, "|") && is(b, "|") && (is(a->next, "null") || is(a->next, "undefined")) && is(b->next, a->next->text)) {
      if (is(a->next, "null")) {
        Context local = *c;
        Type value = annotation(c, arg, close);
        if (!value || selected)
          return BAD;
        local.env = local.scope = NULL;
        bind(&local, param, value, true, false);
        selected = annotation(&local, ret, b->next->next->next);
      }
      a = a->next->next;
      b = b->next->next;
    }
    if (more(a, NULL) || !is(b, ">") || b->next != signature_end(list->next, NULL))
      return BAD;
  }
  return selected;
}

/* Resolve the literal key of a <K extends keyof Table>(k: K): Table[K]
   signature through a module augmentation of an empty exported interface. */
static Type augmented_result(Context *c, Projection *sig, Token *args) {
  if (!sig || !is(sig->decl, "interface") || args->child->kind != STRING || more(args->child->next, NULL))
    return BAD;
  Token *body = type_delimiter(sig->decl->next, NULL, "{");
  if (!is(body, "{"))
    return BAD;
  Token *table = NULL;
  for (Token *t = body->child; more(t, NULL); t = t->next) {
    if (!is(t, "<") || !is(t->next->next, "extends") || !is(t->next->next->next, "keyof"))
      continue;
    Token *base = t->next->next->next->next, *params = base->next->next;
    if (!is(base->next, ">") || !is(params, "(") || !is(params->child->next, ":") ||
        !is(params->child->next->next, t->next->text) || more(params->child->next->next->next, NULL) ||
        !is(params->next, ":") || !is(params->next->next, base->text))
      continue;
    Token *index = params->next->next->next;
    if (table || !is(index, "[") || !is(index->child, t->next->text) || more(index->child->next, NULL) ||
        more(index->next, NULL))
      return BAD;
    table = base;
  }
  if (!table)
    return BAD;
  Token *decl = type_declaration(sig->owner, table);
  if (!is(decl, "interface") || !is(decl->next->next, "{") || more(decl->next->next->child, NULL))
    return BAD;
  Type literal = literal_type(c, args->child, NULL);
  if (!literal)
    return BAD;
  Token field = {.text = c->ir->names[literal], .kind = WORD};
  Type result = BAD;
  for (size_t i = 0; i < c->project->count; i++) {
    Module *m = c->project->files[i];
    if (!m->tokens || m->syntax_error || !strstr(m->source, table->text))
      continue;
    for (Token *t = m->tokens; more(t, NULL); t = t->next) {
      if (!is(t, "module") || t->next->kind != STRING || !is(t->next->next, "{"))
        continue;
      Token *part = t->next->next->child;
      if (!is(part, "interface") || !is(part->next, table->text) || !is(part->next->next, "extends"))
        continue;
      Token *base = part->next->next->next;
      Module *owner = type_owner(m, base);
      Token *alias = owner ? type_declaration(owner, base) : NULL;
      if (!is(alias, "type") || !is(alias->next->next, "=") || !is(alias->next->next->next, "{") ||
          !more(find(alias->next->next->next->child, NULL, field.text), NULL))
        continue;
      Module *target = augmentation_target(c->project, c->scratch, m, t->next->text);
      if (!target)
        return BAD;
      if (target != sig->owner) {
        bool linked = false;
        for (Token *e = target->tokens; more(e, NULL); e = e->next) {
          if (!is(e, "export") || !is(e->next, "type") || !is(e->next->next, "{"))
            continue;
          Token *list = e->next->next;
          if (is(list->next, "from") && more(find(list->child, NULL, table->text), NULL) &&
              augmentation_target(c->project, c->scratch, target, list->next->next->text) == sig->owner)
            linked = true;
        }
        if (!linked)
          continue;
      }
      if (result || !is(base->next, "{") || more(base->next->child, NULL))
        return BAD;
      Context local = *c;
      local.env = local.scope = NULL;
      local.origin = owner;
      result = projected_member(&local, projection(&local, owner, alias->next->next->next), &field, 0);
      if (!result)
        return BAD;
    }
  }
  return result;
}
