/* Module buckets are immutable after parsing. Resolve import aliases to
   their source module before combining the type and value declarations. */
typedef struct {
  Token *type, *function, *space, *enumeration;
  unsigned interfaces;
  bool conflict;
} Symbol;

static Symbol module_symbol(Module *owner, Token *name) {
  Symbol s = {0};
  for (TokenRef *r = owner->types[type_bucket(name->text)]; r; r = r->next) {
    Token *d = r->token;
    if (!is(d->next, name->text))
      continue;
    if (is(d, "namespace"))
      s.space = d;
    else if (is(d, "function"))
      s.function = d;
    else if (is(d, "interface")) {
      s.interfaces++;
      if (!s.type || is(s.type, "interface"))
        s.type = d;
      else if (!is(s.type, "class"))
        s.conflict = true;
    } else {
      if (s.type && !(is(s.type, "interface") && is(d, "class")))
        s.conflict = true;
      if (is(d, "enum"))
        s.enumeration = d;
      if (!s.type || is(d, "class") || is(s.type, "interface"))
        s.type = d;
    }
  }
  return s;
}

static Token *type_declaration(Module *owner, Token *name) {
  return module_symbol(owner, name).type;
}

static bool merged_record(Symbol s) {
  return s.interfaces > 1 || (s.interfaces && is(s.type, "class"));
}

/* Only identical headers may share a substitution. Complex defaults
   with nested token lists require structural equivalence checking. */
static bool matching_parameters(Token *a, Token *b) {
  if (!is(a, "<") || !is(b, "<"))
    return !is(a, "<") && !is(b, "<");
  Token *end = type_delimiter(a->next, NULL, ">");
  Token *other = type_delimiter(b->next, NULL, ">");
  for (; a != end && b != other; a = a->next, b = b->next)
    if (!is(a, b->text) || a->child || b->child)
      return false;
  return a == end && b == other && is(end, ">") && is(other, ">");
}

/* With explicit class arguments a single interface may add trailing
   defaults without changing the substitution. Only accept empty objects. */
static bool adds_empty_defaults(Token *base, Token *extra) {
  if (!is(base, "<") || !is(extra, "<"))
    return false;
  bool defaults = false;
  for (Token *a = base->next, *b = extra->next; a->kind == WORD && b->kind == WORD; a = a->next, b = b->next) {
    if (!is(b, a->text))
      return false;
    a = a->next;
    b = b->next;
    if (is(b, "=") && is(b->next, "{") && !more(b->next->child, NULL)) {
      defaults = true;
      b = b->next->next;
    } else if (defaults)
      return false;
    if (is(a, ">"))
      return defaults && is(b, ">");
    if (!is(a, ",") || !is(b, ","))
      return false;
  }
  return false;
}

static bool public_declaration(Module *owner, Token *decl) {
  for (Token *t = owner->tokens; more(t, NULL); t = t->next) {
    if (!is(t, "export"))
      continue;
    Token *d = t->next;
    if (is(d, "declare"))
      d = d->next;
    if (is(d, "abstract") || is(d, "async"))
      d = d->next;
    if (d == decl)
      return true;
  }
  return false;
}

static Type interface_record(Context *, Token *, Token *);

static Type merge_interfaces(Context *c, Token *name, Type own) {
  Symbol s = module_symbol(c->origin, name);
  if (!merged_record(s))
    return own;
  if (!own || s.conflict || c->ir->kinds[own] != PULSEC_TK_RECORD || c->ir->polymorphic[own])
    return decline(c);
  IR *ir = c->ir;
  Field *fields = NULL;
  bool published = public_declaration(c->origin, s.type);
  TokenRef *r = c->origin->types[type_bucket(name->text)];
  Type part = own;
  for (;;) {
    for (unsigned i = ir->a[part]; i < ir->a[part] + ir->b[part]; i++) {
      if (ir->keys[i] == PULSEC_KEY_INDEX_STRING)
        return decline(c);
      Field *prior = fields;
      while (prior && !eq(prior->key, ir->key_names[i]))
        prior = prior->next;
      if (prior) {
        if (prior->flags != ir->prop_flags[i] || prior->value != ir->props[i])
          return decline(c);
        continue;
      }
      Field *f = NEW(c->scratch, Field);
      *f = (Field){ir->key_names[i], ir->props[i], ir->prop_flags[i], fields};
      fields = f;
    }
    while (r && (!is(r->token, "interface") || !is(r->token->next, name->text) || r->token == s.type))
      r = r->next;
    if (!r)
      break;
    Token *head = r->token->next->next;
    Token *base = s.type->next->next;
    if (published != public_declaration(c->origin, r->token) ||
        (!matching_parameters(base, head) && !(c->origin->declaration && s.interfaces == 1 &&
          is(s.type, "class") && adds_empty_defaults(base, head))))
      return decline(c);
    if (is(head, "<"))
      head = type_delimiter(head->next, NULL, ">")->next;
    part = interface_record(c, head, type_delimiter(head, NULL, "{"));
    if (ir->kinds[part] != PULSEC_TK_RECORD || ir->polymorphic[part])
      return decline(c);
    r = r->next;
  }
  Type result = fields_record(c, fields, name->text);
  if (result)
    ir->constructor_arg[result] = ir->constructor_arg[own];
  return result;
}

/* Keep enum identity distinct from the primitive representation. Only
   literal initializers and implicit integer successors are evaluated. */
static Type enum_type(Context *c, Token *decl) {
  IR *ir = c->ir;
  Token *name = decl->next, *body = name->next;
  for (Type i = FIRST_LOCAL; i < ir->count; i++)
    if (ir->enum_decl[i] == decl)
      return i;
  if (!is(body, "{") || !more(body->child, NULL))
    return decline(c);
  Type id = make(c, PULSEC_TK_NOMINAL, name->text, LIMIT + ir->count, PULSEC_INVALID_ID, 0);
  if (!id)
    return BAD;
  Field *fields = NULL;
  unsigned long next = 0;
  for (Token *key = body->child; more(key, NULL);) {
    Token *stop = find(key, NULL, ","), *value = key->next;
    if (key->kind != WORD)
      return decline(c);
    for (Field *f = fields; f; f = f->next)
      if (eq(key->text, f->key))
        return decline(c);
    Type base = NUMBER_TYPE;
    if (value != stop) {
      if (!is(value, "=") || value->next->next != stop)
        return decline(c);
      value = value->next;
      if (value->kind == STRING && !strchr(value->text, '\\'))
        base = STR;
      else if (value->kind == NUMBER && (value->text[0] != '0' || !value->text[1]) &&
               strspn(value->text, "0123456789") == strlen(value->text))
        next = strtoul(value->text, NULL, 10);
      else
        return decline(c);
    } else if (fields && ir->enum_base[id] == STR)
      return decline(c);
    if ((fields && ir->enum_base[id] != base) || next > INT32_MAX)
      return decline(c);
    const char *literal = base == STR ? format(c->scratch, "%.*s", (int)strlen(value->text) - 2, value->text + 1)
                                      : format(c->scratch, "%lu", next++);
    Type member = BAD;
    for (Field *f = fields; f; f = f->next)
      if (eq(literal, ir->enum_value[f->value]))
        member = f->value;
    if (!member) {
      member = make(c, PULSEC_TK_NOMINAL, format(c->scratch, "%s.%s", name->text, key->text),
                    LIMIT + ir->count, PULSEC_INVALID_ID, 0);
      if (!member)
        return BAD;
      ir->enum_base[id] = ir->enum_base[member] = base;
      ir->enum_owner[member] = id;
      ir->enum_value[member] = literal;
    }
    Field *f = NEW(c->scratch, Field);
    *f = (Field){key->text, member, PULSEC_FLAG_READONLY, fields};
    fields = f;
    key = stop->next;
  }
  ir->enum_decl[id] = decl;
  ir->static_fields[id] = fields_record(c, fields, name->text);
  if (ir->static_fields[id])
    ir->enum_object[ir->static_fields[id]] = true;
  return id;
}

static Type enum_number(IR *ir, Type expected, Token *value) {
  Type owner = ir->enum_owner[expected] ? ir->enum_owner[expected] : expected;
  Type fields = ir->static_fields[owner];
  for (unsigned i = ir->a[fields]; i < ir->a[fields] + ir->b[fields]; i++) {
    Type member = ir->props[i];
    if (is(value, ir->enum_value[member]))
      return member;
  }
  return NUMBER_TYPE;
}
