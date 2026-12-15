/* Each application is memoized by resolve_declared_type. Keep the member
   environment local so the next key cannot inherit the previous binding. */
typedef struct {
  Token *key, *source, *remap, *value, *end;
  unsigned add, remove;
} MemberMap;

static bool mapped_modifier(Token **cursor, const char *word, unsigned flag, MemberMap *map) {
  Token *t = *cursor;
  bool sign = is(t, "+") || is(t, "-");
  Token *modifier = sign ? t->next : t;
  if (!is(modifier, word))
    return !sign;
  if (is(t, "-"))
    map->remove |= flag;
  else
    map->add |= flag;
  *cursor = modifier->next;
  return true;
}

static bool emit_keys(Context *c, Field **fields, Type keys, Type value, unsigned flags, unsigned depth) {
  IR *ir = c->ir;
  if (!keys || !value || depth >= 64 || ++ir->visits > ir->visit_limit)
    return false;
  if (keys == NEVER)
    return true;
  if (ir->kinds[keys] == PULSEC_TK_UNION)
    return emit_keys(c, fields, ir->elements[ir->a[keys]], value, flags, depth + 1) &&
           emit_keys(c, fields, ir->elements[ir->a[keys]+1], value, flags, depth + 1);
  if (!ir->strings[keys] || ir->kinds[keys] != PULSEC_TK_LITERAL)
    return false;
  for (Field *f = *fields; f; f = f->next)
    if (eq(f->key, ir->names[keys])) {
      if (f->flags != flags)
        return false;
      f->value = pair(c, f->value, value, false);
      return f->value != BAD;
    }
  Field *f = NEW(c->scratch, Field);
  *f = (Field){ir->names[keys], value, flags, *fields};
  *fields = f;
  return true;
}

static Type map_members(Context *c, MemberMap *map, Type base, unsigned depth) {
  IR *ir = c->ir;
  if (!base || depth >= 48 || ++ir->visits > ir->visit_limit)
    return decline(c);
  if (ir->kinds[base] == PULSEC_TK_UNION) {
    Type a = map_members(c, map, ir->elements[ir->a[base]], depth + 1);
    Type b = map_members(c, map, ir->elements[ir->a[base]+1], depth + 1);
    return pair(c, a, b, false);
  }
  bool open = ir->kinds[base] == PULSEC_TK_TYPE_PARAM;
  if (!open && ir->kinds[base] != PULSEC_TK_RECORD)
    return decline(c);
  Field *fields = NULL;
  unsigned count = open ? 1 : ir->b[base];
  if (count > 64)
    return decline(c);
  for (unsigned i = 0; i < count; i++) {
    unsigned j = ir->a[base] + i;
    if (!open && (unsigned char)ir->key_names[j][0] == 0xff)
      return decline(c);
    bool dictionary = !open && ir->keys[j] == PULSEC_KEY_INDEX_STRING;
    if (dictionary) {
      if (count != 1 || map->remap || map->add || map->remove || ir->prop_flags[j])
        return decline(c);
      /* A single evaluation represents all keys only when K occurs
         exclusively as the index of the source dictionary. */
      for (Token *p = map->value; more(p, map->end); p = p->next) {
        if (is(p, map->source->text) && is(p->next, "[") && is(p->next->child, map->key->text) &&
            !more(p->next->child->next, NULL))
          p = p->next;
        else if (mentions(p, p->next, map->key))
          return decline(c);
      }
    }
    Context local = *c;
    local.scope = local.env;
    Binding *source = bind(&local, map->source, base, true, false);
    if (!source)
      return decline(c);
    source->type_param = true;
    Type key;
    if (dictionary)
      key = STR;
    else if (open) {
      Type domain = key_set(c, base);
      key = make(c, PULSEC_TK_TYPE_PARAM, map->key->text, ir->count, domain, 0);
    } else {
      Token literal = {.text = format(c->scratch, "'%s'", ir->key_names[j])};
      key = literal_type(c, &literal, NULL);
    }
    Binding *slot = bind(&local, map->key, key, true, false);
    if (!key || !slot)
      return decline(c);
    slot->type_param = true;
    Type keys = map->remap ? annotation(&local, map->remap, NULL) : key;
    Token *v = map->value;
    bool direct = is(v, map->source->text) && is(v->next, "[") && v->next->next == map->end &&
                  is(v->next->child, map->key->text) && !more(v->next->child->next, NULL);
    Type value = direct && !open ? ir->props[j] : annotation(&local, v, map->end);
    if (!keys || !value)
      return decline(c);
    if (open) {
      if (map->remap && !ir->strings[keys] && keys != key && keys != NEVER && !ir->deferred[keys])
        return decline(c);
      return deferred_conditional(c);
    }
    unsigned flags = (ir->prop_flags[j] | map->add) & ~map->remove;
    if (dictionary)
      return string_dictionary(c, value);
    if (!emit_keys(c, &fields, keys, value, flags, 0))
      return decline(c);
  }
  return fields_record(c, fields, "mapped");
}

/* A finite domain need not come from keyof. Bind each literal before
   evaluating the value so dependent values retain their correlation. */
static bool finite_members(Context *c, MemberMap *map, Type domain, Field **fields, unsigned depth) {
  IR *ir = c->ir;
  if (!domain || depth >= 64 || ++ir->visits > ir->visit_limit)
    return false;
  if (ir->kinds[domain] == PULSEC_TK_UNION)
    return finite_members(c, map, ir->elements[ir->a[domain]], fields, depth + 1) &&
           finite_members(c, map, ir->elements[ir->a[domain] + 1], fields, depth + 1);
  if (ir->kinds[domain] != PULSEC_TK_LITERAL || !ir->strings[domain])
    return false;
  Context local = *c;
  local.scope = local.env;
  Binding *slot = bind(&local, map->key, domain, true, false);
  if (!slot)
    return false;
  slot->type_param = true;
  Type value = annotation(&local, map->value, map->end);
  return emit_keys(c, fields, domain, value, map->add, 0);
}

static Type member_mapping(Context *c, Token *first) {
  MemberMap map = {0};
  Token *index = first;
  if (!mapped_modifier(&index, "readonly", PULSEC_FLAG_READONLY, &map) || !is(index, "["))
    return decline(c);
  Token *key = index->child, *source = key->next->next->next;
  if (local_parameter(c, key) && is(key->next, "in") && !is(key->next->next, "keyof")) {
    Token *colon = index->next;
    if (!mapped_modifier(&colon, "?", PULSEC_FLAG_OPTIONAL, &map) || !is(colon, ":"))
      return decline(c);
    map.key = key;
    map.value = colon->next;
    map.end = type_delimiter(map.value, NULL, ";");
    if (!more(map.value, map.end) || more(map.end->next, NULL))
      return decline(c);
    Type domain = annotation(c, key->next->next, NULL);
    if (c->ir->kinds[domain] == PULSEC_TK_TYPE_PARAM && domain != PARAM) {
      /* Validate the member with a fresh key constrained to this domain.
         Concrete applications re-evaluate it separately for each key. */
      if (!property_keys(c->ir, domain, 0))
        return decline(c);
      Context local = *c;
      local.scope = c->env;
      Type id = make(c, PULSEC_TK_TYPE_PARAM, key->text, c->ir->count, domain, 0);
      Binding *slot = bind(&local, key, id, true, false);
      if (!id || !slot)
        return decline(c);
      slot->type_param = true;
      return annotation(&local, map.value, map.end) ? deferred_conditional(c) : decline(c);
    }
    Field *fields = NULL;
    return finite_members(c, &map, domain, &fields, 0) ? fields_record(c, fields, "mapped") : decline(c);
  }
  if (!local_parameter(c, key) || !is(key->next, "in") || !is(key->next->next, "keyof") ||
      source->kind != WORD || is(source, key->text))
    return decline(c);
  /* For a concrete utility result the keys and modifiers are already
     materialized. Validate the uniform value even for an empty key set. */
  if (is(source->next, "<") && (builtin_name(c, source, "Omit") || builtin_name(c, source, "Pick")) &&
      is(index->next, "?") && is(index->next->next, ":")) {
    Token *value = index->next->next->next, *end = type_delimiter(value, NULL, ";");
    if (more(end->next, NULL) || mentions(value, end, key))
      return decline(c);
    /* Keep the DOM key set opaque. Only an enclosing string dictionary
       with the same optional value domain can absorb this mapping. */
    Token *arg = source->next->next;
    if (is(source, "Omit") && builtin_name(c, arg, "CSSStyleDeclaration") && is(arg->next, ",") &&
        !c->project->no_dom && !map.add && !map.remove) {
      Token *stop = type_delimiter(arg->next->next, NULL, ">");
      if (!is(stop, ">") || more(stop->next, NULL) || !tagged(c->ir, annotation(c, arg, arg->next), CSS_STYLE))
        return decline(c);
      Type keys = annotation(c, arg->next->next, stop), item = annotation(c, value, end);
      if (!keys || !property_keys(c->ir, keys, 0) || !primitive_set(c->ir, item, 0))
        return decline(c);
      Type id = deferred_conditional(c);
      if (id)
        c->ir->css_mapping[id] = item;
      return id;
    }
    Type base = annotation(c, source, NULL), item = annotation(c, value, end);
    IR *ir = c->ir;
    if (!item || ir->kinds[base] != PULSEC_TK_RECORD)
      return decline(c);
    Field *fields = NULL;
    for (unsigned i = ir->a[base]; i < ir->a[base] + ir->b[base]; i++) {
      if (ir->keys[i] == PULSEC_KEY_INDEX_STRING)
        return decline(c);
      Field *f = NEW(c->scratch, Field);
      *f = (Field){ir->key_names[i], item, ir->prop_flags[i] | PULSEC_FLAG_OPTIONAL, fields};
      fields = f;
    }
    return fields_record(c, fields, "mapped");
  }
  if (more(source->next, NULL)) {
    if (!is(source->next, "as") || !more(source->next->next, NULL))
      return decline(c);
    map.remap = source->next->next;
  }
  Token *colon = index->next;
  if (!mapped_modifier(&colon, "?", PULSEC_FLAG_OPTIONAL, &map) || !is(colon, ":"))
    return decline(c);
  map.key = key;
  map.source = source;
  map.value = colon->next;
  map.end = type_delimiter(map.value, NULL, ";");
  Binding *slot = lookup(c, source->text, true);
  if (map.value == map.end || more(map.end->next, NULL))
    return decline(c);
  if (slot && slot->type_param)
    return map_members(c, &map, slot->type, 0);
  /* A named concrete record has a fixed key set. Distributing over a
     union here would expose keys absent from one of its alternatives. */
  Type base = annotation(c, source, source->next);
  if (c->ir->kinds[base] != PULSEC_TK_RECORD || !c->ir->b[base] || c->ir->incomplete[base])
    return decline(c);
  return map_members(c, &map, base, 0);
}
