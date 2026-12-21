static bool v2_jsx_is_factory_ident_char(uint8_t ch)
  _ensures(return == ((ch >= 48u && ch <= 57u) || (ch >= 65u && ch <= 90u) ||
                      (ch >= 97u && ch <= 122u) || ch == 36u || ch == 95u))
{
  return (ch >= '0' && ch <= '9') || (ch >= 'A' && ch <= 'Z') ||
         (ch >= 'a' && ch <= 'z') || ch == '$' || ch == '_';
}

static bool v2_jsx_is_ascii_space(uint8_t ch)
  _ensures(return == (ch == 32u || ch == 9u || ch == 10u || ch == 13u))
{
  return ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r';
}

static bool v2_jsx_is_intrinsic_tag_name(_array const uint8_t *name, size_t len)
  _requires(name._length >= len)
  _ensures((len == 0u ==> !return) &&
           ((len > 0u && name[0] >= 97u && name[0] <= 122u) ==> return))
{
  if (len == 0u)
    return false;
  if (name[0] >= 'a' && name[0] <= 'z')
    return true;
  size_t i = 0;
  while (i < len)
    _invariant(_live(i))
    _invariant(i <= len && name._length >= len)
    _decreases(len - i)
  {
    if (name[i] == '-')
      return true;
    i++;
  }
  return false;
}

static bool v2_jsx_is_attr_value_kind(uint16_t k)
  _ensures(return == (k == KStringLiteral || k == KNumericLiteral ||
                      k == KCallExpression || k == KConditionalExpression ||
                      k == KTrueKeyword || k == KFalseKeyword))
{
  return k == KStringLiteral || k == KNumericLiteral ||
         k == KCallExpression || k == KConditionalExpression ||
         k == KTrueKeyword || k == KFalseKeyword;
}

static bool v2_jsx_is_tag_kind(uint16_t k)
  _ensures(return == (k == KIdentifier || k == KPropertyAccessExpression))
{
  return k == KIdentifier || k == KPropertyAccessExpression;
}

static bool v2_jsx_is_blank_multiline_text(_array const uint8_t *s, size_t len)
  _requires(s._length >= len)
  _ensures(len == 0u ==> !return)
{
  bool has_newline = false;
  size_t i = 0;
  while (i < len)
    _invariant(_live(i) && _live(has_newline))
    _invariant(i <= len && s._length >= len)
    _invariant(i == 0u ==> !has_newline)
    _decreases(len - i)
  {
    uint8_t ch = s[i];
    if (!v2_jsx_is_ascii_space(ch))
      return false;
    if (ch == '\n' || ch == '\r')
      has_newline = true;
    i++;
  }
  return has_newline;
}

static const char *jsx_factory(Arena *arena, const char *source, const char *fallback, const char *import_source) {
  while (true) {
    source += strspn(source, " \t\r\n");
    if (!strncmp(source, "//", 2)) {
      const char *line_end = source + strcspn(source, "\r\n");
      for (const char *p = source + 2; p < line_end; p++) {
        if (strncmp(p, "@jsxImportSource", 16) || (p + 16 < line_end && !isspace((unsigned char)p[16])))
          continue;
        p += 16;
        while (p < line_end && (*p == ' ' || *p == '\t'))
          p++;
        const char *start = p;
        while (p < line_end && !isspace((unsigned char)*p))
          p++;
        size_t len = (size_t)(p - start);
        if (!len || !import_source || strlen(import_source) != len || strncmp(start, import_source, len) != 0)
          return NULL;
      }
      source = line_end;
      continue;
    }
    if (strncmp(source, "/*", 2))
      break;
    const char *end = strstr(source + 2, "*/");
    if (!end)
      return NULL;
    for (const char *p = source + 2; p < end; p++) {
      if (!strncmp(p, "@jsxImportSource", 16) && (p + 16 == end || isspace((unsigned char)p[16]))) {
        p += 16;
        while (p < end && (*p == ' ' || *p == '\t'))
          p++;
        const char *start = p;
        while (p < end && !isspace((unsigned char)*p))
          p++;
        size_t len = (size_t)(p - start);
        if (!len || !import_source || strlen(import_source) != len || strncmp(start, import_source, len) != 0)
          return NULL;
        continue;
      }
      if (strncmp(p, "@jsx", 4) || !isspace((unsigned char)p[4]))
        continue;
      p += 4;
      p += strspn(p, " \t");
      const char *start = p;
      while (p < end && v2_jsx_is_factory_ident_char((uint8_t)*p))
        p++;
      if (p == start || (p < end && !isspace((unsigned char)*p)))
        return NULL;
      fallback = format(arena, "%.*s", (int)(p - start), start);
    }
    source = end + 2;
  }
  return fallback;
}

/* Classic JSX uses the factory's JSX namespace before the global namespace. */
static TypeId jsx_type(Binding *ns, const char *name) {
  for (V2Entry *e = ns ? ns->namespace_entries : NULL; e; e = e->next)
    if (eq(e->name, name))
      return e->type;
  return 0;
}

static bool jsx_namespace(Checker *c, uint32_t i, uint32_t first) {
  if (node(c, i).child_count != first + 2)
    return false;
  uint32_t key = child(c, i, first), body = child(c, i, first + 1);
  if (node(c, key).kind != KIdentifier)
    return false;
  const char *name = text(c, key);
  bool global_scope = eq(name, "global");
  if (global_scope || eq(name, c->jsx_factory)) {
    if (node(c, body).kind == KModuleBlock && node(c, body).child_count == 1)
      body = child(c, body, 0);
    if (node(c, body).kind != KModuleDeclaration || node(c, body).child_count < 2)
      return false;
    uint32_t offset = node(c, child(c, body, 0)).kind == KExportKeyword;
    if (node(c, body).child_count != offset + 2 || !eq(text(c, child(c, body, offset)), "JSX"))
      return false;
    body = child(c, body, offset + 1);
    name = global_scope ? "JSX" : format(c->graph.arena, "%s.JSX", name);
  } else if (!eq(name, "JSX"))
    return false;
  if (node(c, body).kind != KModuleBlock || find(c->types, name))
    return false;
  push(c, &c->types, name, TYPE_OBJECT, false);
  Binding *ns = c->types;
  for (uint32_t j = 0; j < node(c, body).child_count; j++) {
    uint32_t decl = child(c, body, j);
    if (node(c, decl).kind != KInterfaceDeclaration || !node(c, decl).child_count)
      return false;
    uint32_t start = node(c, child(c, decl, 0)).kind == KExportKeyword;
    if (node(c, decl).child_count <= start)
      return false;
    const char *field = text(c, child(c, decl, start));
    if (jsx_type(ns, field))
      return false;
    TypeId type = record(c, decl, start + 1);
    if (type == TYPE_POISON)
      return false;
    c->graph.types[type].literal = field;
    V2Entry *entry = NEW(c->graph.arena, V2Entry);
    *entry = (V2Entry){field, 0, type, ns->namespace_entries};
    ns->namespace_entries = entry;
    push(c, &c->types, field, type, false);
  }
  c->types = ns;
  c->checked[i] = true;
  return true;
}

static Binding *jsx_value(Checker *c, const char *name) {
  Binding *value = find(c->values, name);
  if (!value)
    value = find(c->functions, name);
  use_binding(c, value);
  return value;
}

static bool jsx_augment(Checker *c, uint32_t i) {
  const char *path = slice(c, child(c, i, 1), 1, 1);
  Edge *edge = c->module->edges;
  while (edge && path && !eq(edge->spec, path))
    edge = edge->next;
  if (!path || !edge || !edge->target || c->jsx_extension)
    return false;
  uint32_t block = child(c, i, 2);
  if (node(c, block).kind != KModuleBlock || node(c, block).child_count != 1)
    return false;
  uint32_t ns = child(c, block, 0);
  if (node(c, ns).kind != KModuleDeclaration || node(c, ns).child_count != 2 ||
      !eq(text(c, child(c, ns, 0)), c->jsx_factory))
    return false;
  Binding *factory = jsx_value(c, c->jsx_factory);
  bool found = false;
  for (size_t k = 0; factory && k < c->project->count; k++)
    if (c->project->files[k] == edge->target)
      for (V2Entry *e = c->modules[k].entries; e; e = e->next)
        if (eq(e->name, c->jsx_factory) && factory->type == e->value)
          found = true;
  if (!found || !jsx_namespace(c, ns, 0))
    return false;
  Binding *ext = c->types;
  c->types = ext->next;
  if (!ext->namespace_entries || ext->namespace_entries->next)
    return false;
  c->jsx_extension = jsx_type(ext, "IntrinsicElements");
  c->checked[i] = true;
  return c->jsx_extension != 0;
}

/* Prefer the arm that satisfies every discriminant. Keep a structurally
   compatible arm for reporting an incompatible attribute value. */
static TypeId jsx_alternative(Checker *c, V2Type options, uint32_t attrs) {
  uint32_t count = node(c, attrs).child_count;
  Property *values = NULL;
  for (uint32_t j = 0; j < count; j++) {
    uint32_t attr = child(c, attrs, j);
    if ((node(c, attr).kind != KJsxAttribute && node(c, attr).kind != KPropertyAssignment) ||
        !node(c, attr).child_count)
      return TYPE_POISON;
    Property *p = NEW(c->graph.arena, Property);
    *p = (Property){text(c, child(c, attr, 0)), TYPE_BOOLEAN, values};
    values = p;
    if (node(c, attr).child_count > 1) {
      uint32_t value = child(c, attr, 1);
      if (node(c, value).kind == KJsxExpression && node(c, value).child_count == 1)
        value = child(c, value, 0);
      if (!v2_jsx_is_attr_value_kind((uint16_t)node(c, value).kind))
        p->type = 0;
      else {
        p->type = synth_expr(c, value);
        const char *key = literal_key(c, p->type);
        if (key)
          p->type = string_type(c, TYPE_LITERAL, key);
      }
    }
  }
  /* A conditional discriminant may select different arms. Each possible
     value must admit the other attributes. */
  Property *split = NULL;
  for (Property *p = values; p; p = p->next)
    if (c->graph.types[p->type].kind == TYPE_UNION) {
      if (split)
        return TYPE_POISON;
      split = p;
    }
  V2Type domain = c->graph.types[split ? split->type : 0];
  TypeId best = TYPE_POISON;
  for (uint32_t k = 0; k < (split ? domain.count : 1); k++) {
    if (split)
      split->type = domain.members[k];
    uint32_t score = 0;
    for (uint32_t j = 0; j < options.count; j++) {
      V2Type arm = c->graph.types[options.members[j]];
      if (arm.kind != TYPE_RECORD || arm.base)
        return TYPE_POISON;
      bool missing = false;
      for (Property *p = arm.properties; p; p = p->next)
        if (!p->optional && !member((V2Type){.properties = values}, p->name))
          missing = true;
      if (missing)
        continue;
      uint32_t matches = 1;
      for (Property *p = values; p; p = p->next) {
        Property *field = member(arm, p->name);
        if (!field) {
          matches = 0;
          break;
        }
        TypeId expected = resolve_context(c, without(c, field->type, TYPE_UNDEFINED));
        if (p->type && v2_relate(&c->graph, p->type, expected) == REL_TRUE)
          matches++;
      }
      if (matches > score) {
        score = matches;
        best = options.members[j];
      }
    }
    if (!split || score != count + 1)
      return best;
  }
  if (split) {
    V2Type arm = c->graph.types[best];
    Property *copy = NEW(c->graph.arena, Property);
    *copy = *member(arm, split->name);
    copy->type = v2_union(&c->graph, domain.members, domain.count);
    copy->next = arm.properties;
    arm.properties = copy;
    return v2_type(&c->graph, arm);
  }
  return best;
}

/* Classic factory overloads accept a tag, props and a rest array of
   children. Infer intrinsic attributes from the associated JSX namespace. */
static TypeId jsx_call(Checker *c, uint32_t i, TypeId callee) {
  Binding ns = {.namespace_entries = c->graph.types[callee].namespace_entries};
  Signature *sig = c->graph.types[callee].signature;
  TypeId result = jsx_type(&ns, "Element");
  uint32_t count = node(c, i).child_count;
  if (!result || count < 3 || sig->count != 3 || sig->required != 2 ||
      c->graph.types[sig->parameters[2]].kind != TYPE_ARRAY)
    return TYPE_POISON;
  uint32_t offset = node(c, child(c, i, 1)).kind == KTypeReference;
  if (count < 3 + offset)
    return TYPE_POISON;
  uint32_t tag = child(c, i, 1 + offset), attrs = child(c, i, 2 + offset);
  bool intrinsic = node(c, tag).kind == KStringLiteral;
  TypeId props = 0;
  /* A string overload with props of the form A & P can infer additional
     properties from the literal. Only A constrains their declared names. */
  TypeId inferred_base = 0;
  if (intrinsic && !offset) {
    for (Signature *s = sig; s; s = s->overload) {
      if (!s->rest || s->count != 3 || s->type_count != 1 || !s->parameter ||
          s->constraint != TYPE_UNKNOWN || v2_relate(&c->graph, TYPE_STRING, s->parameters[0]) != REL_TRUE)
        continue;
      TypeId input = without(c, s->parameters[1], TYPE_NULL);
      V2Type t = c->graph.types[input];
      if (t.intersection && t.aliasCount == 2 && t.aliasTypeArguments[1] == s->parameter &&
          c->graph.types[t.aliasTypeArguments[0]].kind == TYPE_RECORD)
        inferred_base = t.aliasTypeArguments[0];
    }
  }
  if (intrinsic) {
    const char *name = slice(c, tag, 1, 1);
    if (!name)
      return TYPE_POISON;
    Property *p = member(c->graph.types[jsx_type(&ns, "IntrinsicElements")], name);
    if (!p)
      return TYPE_POISON;
    props = resolve_context(c, offset ? annotation(c, child(c, i, 1)) : p->type);
  } else {
    TypeId component = synth_expr(c, tag);
    V2Type type = c->graph.types[component];
    if (offset || !type.signature || type.signature->generic || type.signature->overload)
      return TYPE_POISON;
    Signature *fn = type.signature;
    if (type.kind == TYPE_CLASS) {
      Property *key = c->graph.types[jsx_type(&ns, "ElementAttributesProperty")].properties;
      Property *field = key ? member(c->graph.types[fn->result], key->name) : NULL;
      if (!field)
        return TYPE_POISON;
      props = resolve_context(c, field->type);
    } else {
      if (fn->required > 1 || v2_relate(&c->graph, fn->result, result) != REL_TRUE)
        return TYPE_POISON;
      props = fn->count ? resolve_context(c, fn->parameters[0]) : v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD});
    }
  }
  if (node(c, attrs).kind != KObjectLiteralExpression)
    return TYPE_POISON;
  V2Type record = c->graph.types[props];
  if (record.kind == TYPE_UNION) {
    props = jsx_alternative(c, record, attrs);
    record = c->graph.types[props];
  }
  if (record.kind != TYPE_RECORD)
    return TYPE_POISON;
  Property *seen = NULL;
  for (uint32_t j = 0; j < node(c, attrs).child_count; j++) {
    uint32_t attr = child(c, attrs, j);
    if (node(c, attr).kind != KPropertyAssignment || node(c, attr).child_count != 2)
      return TYPE_POISON;
    uint32_t key = child(c, attr, 0), value = child(c, attr, 1);
    const char *name = text(c, key);
    if (member((V2Type){.properties = seen}, name))
      return TYPE_POISON;
    Property *field = member(record, name);
    if (inferred_base && node(c, value).kind != KArrowFunction && node(c, value).kind != KFunctionExpression)
      field = member(c->graph.types[inferred_base], name);
    if (!field)
      field = member(c->graph.types[jsx_type(&ns, "IntrinsicAttributes")], name);
    if (field) {
      if (check_expr(c, value, field->type, key) == TYPE_POISON)
        return TYPE_POISON;
    } else if ((!inferred_base && !eq(name, "ref")) || synth_expr(c, value) == TYPE_POISON)
      return TYPE_POISON;
    Property *item = NEW(c->graph.arena, Property);
    *item = (Property){name, 0, seen};
    seen = item;
  }
  for (Property *p = record.properties; p; p = p->next)
    if (!p->optional && !member((V2Type){.properties = seen}, p->name))
      return TYPE_POISON;
  for (uint32_t j = 3 + offset; j < count; j++) {
    uint32_t value = child(c, i, j);
    if (check_expr(c, value, c->graph.types[sig->parameters[2]].base, value) == TYPE_POISON)
      return TYPE_POISON;
  }
  return result;
}

static TypeId jsx_defaults(Checker *c, TypeId props, V2Type defaults) {
  V2Type type = c->graph.types[props];
  if (type.kind == TYPE_UNION) {
    TypeId *arms = alloc_zero(c->graph.arena, type.count * sizeof *arms);
    for (uint32_t k = 0; k < type.count; k++) {
      if (c->graph.types[type.members[k]].kind != TYPE_RECORD)
        return TYPE_POISON;
      arms[k] = jsx_defaults(c, type.members[k], defaults);
    }
    return v2_union(&c->graph, arms, type.count);
  }
  if (type.kind != TYPE_RECORD || defaults.kind != TYPE_RECORD || defaults.base)
    return TYPE_POISON;
  Property *head = NULL;
  for (Property *p = type.properties; p; p = p->next) {
    Property *copy = NEW(c->graph.arena, Property);
    *copy = *p;
    if (member(defaults, p->name)) {
      copy->optional = true;
      copy->type = pair(c, p->type, TYPE_UNDEFINED);
    }
    copy->next = head;
    head = copy;
  }
  type.properties = head;
  return v2_type(&c->graph, type);
}

static TypeId jsx_element(Checker *c, uint32_t i) {
  const char *factory = c->jsx_factory;
  if (factory && !*factory && c->project->jsx_preserve &&
      c->project->jsx_import_source && eq(c->project->jsx_import_source, "solid-js")) {
    Binding *jsx_ns = find(c->types, "JSX");
    TypeId element = jsx_ns ? jsx_type(jsx_ns, "Element") : 0;
    if (!element)
      element = v2_type(&c->graph, (V2Type){.kind = TYPE_LIB, .literal = "JSX.Element"});
    if (element == TYPE_POISON)
      return TYPE_POISON;
    bool fragment = node(c, i).kind == KJsxFragment;
    bool single = node(c, i).kind == KJsxSelfClosingElement;
    uint32_t opening = single ? i : child(c, i, 0);
    if (fragment) {
      for (uint32_t j = 1; j + 1 < node(c, i).child_count; j++) {
        uint32_t value = child(c, i, j);
        if (node(c, value).kind == KJsxText) {
          const char *t = text(c, value);
          if (v2_jsx_is_blank_multiline_text((const uint8_t *)t, strlen(t)))
            continue;
        }
        if (node(c, value).kind == KJsxTextAllWhiteSpaces)
          continue;
        if (node(c, value).kind == KJsxExpression) {
          if (!node(c, value).child_count)
            continue;
          if (node(c, value).child_count != 1)
            return TYPE_POISON;
          value = child(c, value, 0);
        }
        if (node(c, value).kind != KJsxText && synth_expr(c, value) == TYPE_POISON)
          return TYPE_POISON;
      }
      return element;
    }
    if (node(c, opening).child_count != 2)
      return TYPE_POISON;
    uint32_t tag = child(c, opening, 0), attrs = child(c, opening, 1);
    if (!v2_jsx_is_tag_kind((uint16_t)node(c, tag).kind) || node(c, attrs).kind != KJsxAttributes)
      return TYPE_POISON;
    const char *name = text(c, tag);
    Property *seen = NULL;
    TypeId props = 0;
    if (node(c, tag).kind == KIdentifier && v2_jsx_is_intrinsic_tag_name((const uint8_t *)name, strlen(name))) {
      Binding *jsx_ns = find(c->types, "JSX");
      TypeId intrinsic = jsx_ns ? jsx_type(jsx_ns, "IntrinsicElements") : 0;
      Property *el_prop = intrinsic ? member(c->graph.types[intrinsic], name) : NULL;
      Property *extension = c->jsx_extension ? member(c->graph.types[c->jsx_extension], name) : NULL;
      if (extension && el_prop)
        return decline(c, tag, "conflicting intrinsic element"), TYPE_POISON;
      if (extension)
        el_prop = extension;
      if (!el_prop)
        return decline(c, tag, "unresolved intrinsic element"), TYPE_POISON;
      props = resolve_context(c, el_prop->type);
    } else {
      Binding qualified = {0};
      if (node(c, tag).kind == KPropertyAccessExpression) {
        qualified.type = synth_expr(c, tag);
        if (qualified.type == TYPE_POISON)
          return TYPE_POISON;
      }
      Binding *comp = qualified.type ? &qualified : jsx_value(c, name);
      Signature *sig = comp ? c->graph.types[comp->type].signature : NULL;
      if (!sig || sig->generic || sig->overload || sig->rest)
        return decline(c, tag, "unsupported component signature"), TYPE_POISON;
      if (c->graph.types[comp->type].kind == TYPE_CLASS)
        return decline(c, tag, "unsupported class component"), TYPE_POISON;
      if (sig->required > 1 || v2_relate(&c->graph, sig->result, element) != REL_TRUE)
        return decline(c, tag, "unsupported component result"), TYPE_POISON;
      props = sig->count ? resolve_context(c, sig->parameters[0])
                         : v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD});
    }
    V2Type target = c->graph.types[props];
    if (target.kind == TYPE_UNION) {
      props = jsx_alternative(c, target, attrs);
      target = c->graph.types[props];
    }
    if (target.kind != TYPE_RECORD || target.base)
      return decline(c, tag, "unsupported JSX attributes type"), TYPE_POISON;
    for (uint32_t j = 0; j < node(c, attrs).child_count; j++) {
      uint32_t attr = child(c, attrs, j);
      if (node(c, attr).kind != KJsxAttribute || !node(c, attr).child_count)
        return TYPE_POISON;
      uint32_t key = child(c, attr, 0);
      const char *field = text(c, key);
      Property *p = member(target, field);
      if (!p || member((V2Type){.properties = seen}, field))
        return decline(c, key, "unknown or duplicate JSX attribute"), TYPE_POISON;
      if (node(c, attr).child_count == 1) {
        if (v2_relate(&c->graph, TYPE_BOOLEAN, expand_alias(c, without(c, p->type, TYPE_UNDEFINED))) != REL_TRUE)
          return TYPE_POISON;
      } else {
        uint32_t value = child(c, attr, 1);
        if (node(c, value).kind == KJsxExpression) {
          if (node(c, value).child_count != 1)
            return TYPE_POISON;
          value = child(c, value, 0);
        }
        Report **before = c->tail;
        TypeId want = p->forbids_undefined ? p->exact_type : p->type;
        TypeId actual = check_expr(c, value, want, key);
        if (actual == TYPE_POISON)
          return TYPE_POISON;
        if (actual == TYPE_ERROR && *before && (*before)->code == 2322) {
          const char *type = display(c, props);
          if (type)
            related(c, *before, p->origin, 6500, format(c->graph.arena,
              "The expected type comes from property '%s' which is declared here on type '%s'", field, type));
        }
      }
      Property *item = NEW(c->graph.arena, Property);
      *item = (Property){field, p->type, seen};
      seen = item;
    }
    uint32_t child_count = 0, first_child = 0, second_child = 0;
    for (uint32_t j = 1; !single && j + 1 < node(c, i).child_count; j++) {
      uint32_t value = child(c, i, j);
      if (node(c, value).kind == KJsxText) {
        const char *t = text(c, value);
        if (v2_jsx_is_blank_multiline_text((const uint8_t *)t, strlen(t)))
          continue;
      }
      if (node(c, value).kind == KJsxTextAllWhiteSpaces)
        continue;
      if (node(c, value).kind == KJsxExpression) {
        if (!node(c, value).child_count)
          continue;
        if (node(c, value).child_count != 1)
          return TYPE_POISON;
        value = child(c, value, 0);
      }
      if (!child_count)
        first_child = value;
      else if (child_count == 1)
        second_child = value;
      child_count++;
    }
    bool supplied = child_count > 0;
    if (supplied) {
      Property *p = member(c->graph.types[props], "children");
      if (!p || member((V2Type){.properties = seen}, "children"))
        return decline(c, first_child, "unexpected JSX child"), TYPE_POISON;
      TypeId child_want = p->forbids_undefined ? p->exact_type : p->type;
      if (child_count > 1) {
        TypeId expanded = expand_alias(c, child_want);
        if (expanded == TYPE_POISON)
          return TYPE_POISON;
        V2Type type = c->graph.types[expanded];
        TypeId elem_want = TYPE_NEVER;
        for (uint32_t k = 0; k < (type.kind == TYPE_UNION ? type.count : 1); k++) {
          TypeId arm_id = type.kind == TYPE_UNION ? expand_alias(c, type.members[k]) : expanded;
          if (arm_id == TYPE_POISON)
            continue;
          V2Type arm = c->graph.types[arm_id];
          if (arm.kind == TYPE_ARRAY)
            elem_want = pair(c, elem_want, arm.base);
          else if (arm.kind == TYPE_UNION)
            for (uint32_t m = 0; m < arm.count; m++) {
              TypeId sub_id = expand_alias(c, arm.members[m]);
              if (sub_id != TYPE_POISON && c->graph.types[sub_id].kind == TYPE_ARRAY)
                elem_want = pair(c, elem_want, c->graph.types[sub_id].base);
            }
        }
        if (elem_want == TYPE_NEVER)
          return decline(c, second_child, "non-array JSX children"), TYPE_POISON;
        child_want = elem_want;
      }
      for (uint32_t j = 1; !single && j + 1 < node(c, i).child_count; j++) {
        uint32_t value = child(c, i, j);
        if (node(c, value).kind == KJsxText) {
          const char *t = text(c, value);
          if (v2_jsx_is_blank_multiline_text((const uint8_t *)t, strlen(t)))
            continue;
        }
        if (node(c, value).kind == KJsxTextAllWhiteSpaces)
          continue;
        if (node(c, value).kind == KJsxExpression) {
          if (!node(c, value).child_count)
            continue;
          value = child(c, value, 0);
        }
        if (node(c, value).kind == KJsxText) {
          if (v2_relate(&c->graph, TYPE_STRING, child_want) != REL_TRUE)
            return TYPE_POISON;
        } else if (check_expr(c, value, child_want, value) == TYPE_POISON)
          return TYPE_POISON;
      }
    }
    for (Property *p = target.properties; p; p = p->next)
      if (!p->optional && !(supplied && eq(p->name, "children")) && !member((V2Type){.properties = seen}, p->name))
        return decline(c, opening, "missing required JSX attribute"), TYPE_POISON;
    return element;
  }
  Binding *fn = factory ? jsx_value(c, factory) : NULL;
  if (!fn)
    return TYPE_POISON;
  Binding imported = {.namespace_entries = c->graph.types[fn->type].namespace_entries};
  Binding *ns = imported.namespace_entries ? &imported : find(c->types, format(c->graph.arena, "%s.JSX", factory));
  if (!ns)
    ns = find(c->types, "JSX");
  TypeId element = jsx_type(ns, "Element");
  if (!element)
    return TYPE_POISON;
  bool fragment = node(c, i).kind == KJsxFragment;
  bool single = node(c, i).kind == KJsxSelfClosingElement;
  uint32_t opening = single ? i : child(c, i, 0);
  Report **first = c->tail;
  const char *eopt_prop_name = NULL;
  TypeId eopt_owner_type = TYPE_POISON;
  TypeId props = 0, extra = 0;
  Property *seen = NULL;
  if (fragment) {
    if (!c->project->jsx_fragment || !jsx_value(c, c->project->jsx_fragment))
      return TYPE_POISON;
  } else {
    if (node(c, opening).child_count != 2)
      return TYPE_POISON;
    uint32_t tag = child(c, opening, 0), attrs = child(c, opening, 1);
    if (!v2_jsx_is_tag_kind((uint16_t)node(c, tag).kind) || node(c, attrs).kind != KJsxAttributes)
      return TYPE_POISON;
    const char *name = text(c, tag);
    if (node(c, tag).kind == KIdentifier && v2_jsx_is_intrinsic_tag_name((const uint8_t *)name, strlen(name))) {
      TypeId intrinsic = jsx_type(ns, "IntrinsicElements");
      Property *p = member(c->graph.types[intrinsic], name);
      Property *extension = member(c->graph.types[c->jsx_extension], name);
      if (extension && p)
        return decline(c, tag, "conflicting intrinsic element"), TYPE_POISON;
      if (extension)
        p = extension;
      if (!p)
        return decline(c, tag, "unresolved intrinsic element"), TYPE_POISON;
      props = resolve_context(c, p->type);
    } else {
      Binding qualified = {0};
      if (node(c, tag).kind == KPropertyAccessExpression)
        qualified.type = synth_expr(c, tag);
      Binding *fn = qualified.type ? &qualified : jsx_value(c, name);
      Signature *sig = fn ? c->graph.types[fn->type].signature : NULL;
      if (!sig || sig->generic || sig->overload || sig->rest)
        return decline(c, tag, "unsupported component signature"), TYPE_POISON;
      if (c->graph.types[fn->type].kind == TYPE_CLASS) {
        Property *key = c->graph.types[jsx_type(ns, "ElementAttributesProperty")].properties;
        Property *p = key && !key->next ? member(c->graph.types[sig->result], key->name) : NULL;
        if (!p)
          return TYPE_POISON;
        props = resolve_context(c, p->type);
        Property *defaults = member(c->graph.types[fn->type], "defaultProps");
        if (defaults && jsx_type(ns, "LibraryManagedAttributes"))
          props = jsx_defaults(c, props, c->graph.types[defaults->type]);
      } else {
        if (!sig->count || sig->required > 1 || (v2_relate(&c->graph, sig->result, element) != REL_TRUE &&
            !(jsx_type(ns, "ElementType") && v2_relate(&c->graph, element, sig->result) == REL_TRUE)))
          return decline(c, tag, "unsupported component result"), TYPE_POISON;
        props = resolve_context(c, sig->parameters[0]);
      }
      extra = jsx_type(ns, "IntrinsicAttributes");
    }
    V2Type target = c->graph.types[props];
    if (target.kind == TYPE_UNION) {
      props = jsx_alternative(c, target, attrs);
      target = c->graph.types[props];
    }
    if (target.kind != TYPE_RECORD || target.base)
      return decline(c, tag, "unsupported JSX attributes type"), TYPE_POISON;
    for (uint32_t j = 0; j < node(c, attrs).child_count; j++) {
      uint32_t attr = child(c, attrs, j);
      if (node(c, attr).kind != KJsxAttribute || !node(c, attr).child_count)
        return TYPE_POISON;
      uint32_t key = child(c, attr, 0);
      const char *field = text(c, key);
      Property *p = member(target, field);
      TypeId owner = p ? props : extra;
      if (!p)
        p = member(c->graph.types[extra], field);
      if (!p || member((V2Type){.properties = seen}, field))
        return decline(c, key, "unknown or duplicate JSX attribute"), TYPE_POISON;
      if (node(c, attr).child_count == 1) {
        if (v2_relate(&c->graph, TYPE_BOOLEAN, expand_alias(c, without(c, p->type, TYPE_UNDEFINED))) != REL_TRUE)
          return TYPE_POISON;
      } else {
        uint32_t value = child(c, attr, 1);
        if (node(c, value).kind == KJsxExpression) {
          if (node(c, value).child_count != 1)
            return TYPE_POISON;
          value = child(c, value, 0);
        }
        Report **before = c->tail;
        if (jsx_check_prop(c, value, key, p, owner, &eopt_prop_name, &eopt_owner_type) == TYPE_POISON)
          return TYPE_POISON;
        if (*before && (*before)->code == 2322) {
          const char *type = display(c, owner);
          if (!type && !suppressed_line(c, key))
            return TYPE_POISON;
          if (type)
            related(c, *before, p->origin, 6500, format(c->graph.arena,
              "The expected type comes from property '%s' which is declared here on type '%s'", field, type));
        }
      }
      Property *item = NEW(c->graph.arena, Property);
      *item = (Property){field, p->type, seen};
      seen = item;
    }
  }
  Property *children = c->graph.types[jsx_type(ns, "ElementChildrenAttribute")].properties;
  if (children && children->next)
    return TYPE_POISON;
  bool supplied = false;
  for (uint32_t j = 1; !single && j + 1 < node(c, i).child_count; j++) {
    uint32_t value = child(c, i, j);
    if (node(c, value).kind == KJsxText) {
      const char *t = text(c, value);
      if (v2_jsx_is_blank_multiline_text((const uint8_t *)t, strlen(t)))
        continue;
    }
    if (node(c, value).kind == KJsxTextAllWhiteSpaces)
      continue;
    if (node(c, value).kind == KJsxExpression) {
      if (!node(c, value).child_count)
        continue;
      if (node(c, value).child_count != 1)
        return TYPE_POISON;
      value = child(c, value, 0);
    }
    if (fragment || !children) {
      if (node(c, value).kind != KJsxText && synth_expr(c, value) == TYPE_POISON)
        return TYPE_POISON;
      continue;
    }
    Property *p = member(c->graph.types[props], children->name);
    if (!p || member((V2Type){.properties = seen}, children->name))
      return decline(c, value, "unexpected JSX child"), TYPE_POISON;
    if (supplied) {
      TypeId expanded = expand_alias(c, p->type);
      if (expanded == TYPE_POISON)
        return TYPE_POISON;
      V2Type type = c->graph.types[expanded];
      bool array = type.kind == TYPE_ARRAY;
      for (uint32_t k = 0; type.kind == TYPE_UNION && k < type.count; k++) {
        TypeId arm_id = expand_alias(c, type.members[k]);
        if (arm_id == TYPE_POISON)
          continue;
        V2Type arm = c->graph.types[arm_id];
        array |= arm.kind == TYPE_ARRAY;
        if (arm.kind == TYPE_UNION)
          for (uint32_t m = 0; m < arm.count; m++) {
            TypeId sub_id = expand_alias(c, arm.members[m]);
            array |= sub_id != TYPE_POISON && c->graph.types[sub_id].kind == TYPE_ARRAY;
          }
      }
      if (!array)
        return decline(c, value, "non-array JSX children"), TYPE_POISON;
    }
    supplied = true;
    if (node(c, value).kind == KJsxText) {
      if (v2_relate(&c->graph, TYPE_STRING, v2_eopt_expected_type(p->forbids_undefined, p->exact_type, p->type)) != REL_TRUE)
        return TYPE_POISON;
    } else if (jsx_check_prop(c, value, child(c, i, j), p, props, &eopt_prop_name, &eopt_owner_type) == TYPE_POISON)
      return TYPE_POISON;
  }
  for (unsigned j = 0; j < 2; j++)
    for (Property *p = c->graph.types[j ? extra : props].properties; p; p = p->next)
      if (!p->optional && !(supplied && eq(p->name, children->name)) && !member((V2Type){.properties = seen}, p->name))
        return decline(c, opening, "missing required JSX attribute"), TYPE_POISON;
  if (!*first && eopt_prop_name && eopt_mismatch(c, child(c, opening, 0), eopt_owner_type, eopt_prop_name, NULL) == TYPE_POISON)
    return TYPE_POISON;
  return element;
}
