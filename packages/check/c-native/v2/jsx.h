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

static bool v2_jsx_is_attr_node_kind(uint16_t k)
  _ensures(return == (k == KJsxAttribute || k == KJsxSpreadAttribute))
{
  return k == KJsxAttribute || k == KJsxSpreadAttribute;
}

static bool v2_jsx_is_attr_name_kind(uint16_t k)
  _ensures(return == (k == KIdentifier || k == KJsxNamespacedName))
{
  return k == KIdentifier || k == KJsxNamespacedName;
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
    bool alias = node(c, decl).kind == KTypeAliasDeclaration;
    if ((!alias && node(c, decl).kind != KInterfaceDeclaration) || !node(c, decl).child_count)
      return false;
    uint32_t start = node(c, child(c, decl, 0)).kind == KExportKeyword;
    if (node(c, decl).child_count <= start)
      return false;
    const char *field = text(c, child(c, decl, start));
    if (jsx_type(ns, field))
      return false;
    if (alias && (!eq(field, "ElementType") || node(c, decl).child_count != start + 2))
      return false;
    TypeId type = alias ? annotation(c, child(c, decl, start + 1)) : record(c, decl, start + 1);
    if (type == TYPE_POISON)
      return false;
    if (!alias)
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
  bool required_runtime = !c->project->jsx_preserve && c->project->jsx_factory && !*c->project->jsx_factory;
  bool automatic = required_runtime || (factory && !*factory) ||
                   (c->project->jsx_preserve && c->project->jsx_import_source);
  Binding *ns = find(c->types, "JSX");
  Binding imported = {0};
  Edge *runtime = c->module->edges;
  bool resolved = runtime && runtime->start == UINT32_MAX && runtime->target;
  if (required_runtime && !resolved)
    return decline(c, i, "unresolved JSX runtime"), TYPE_POISON;
  if (automatic && resolved) {
    for (size_t k = 0; k < c->project->count; k++)
      if (c->project->files[k] == runtime->target)
        for (V2Entry *e = c->modules[k].entries; e; e = e->next)
          if (eq(e->name, "JSX")) {
            imported.namespace_entries = c->graph.types[e->type].namespace_entries;
            if (!imported.namespace_entries)
              return decline(c, i, "unsupported JSX runtime namespace"), TYPE_POISON;
            ns = &imported;
          }
  }
  if (!automatic) {
    Binding *fn = factory ? jsx_value(c, factory) : NULL;
    if (!fn)
      return TYPE_POISON;
    imported.namespace_entries = c->graph.types[fn->type].namespace_entries;
    Binding *local = imported.namespace_entries ? &imported : find(c->types, format(c->graph.arena, "%s.JSX", factory));
    if (local)
      ns = local;
  }
  TypeId element = jsx_type(ns, "Element");
  if (!element && automatic && (ns || (c->project->jsx_import_source && eq(c->project->jsx_import_source, "solid-js"))))
    element = v2_type(&c->graph, (V2Type){.kind = TYPE_LIB, .literal = "JSX.Element"});
  if (!element || element == TYPE_POISON)
    return TYPE_POISON;
  Property *children = c->graph.types[jsx_type(ns, "ElementChildrenAttribute")].properties;
  if (children && children->next)
    return TYPE_POISON;
  /* TSの自動ランタイムはグローバルJSXの指定にかかわらずchildrenを渡す。 */
  const char *child_name = children && (!automatic || c->project->jsx_preserve) ? children->name : "children";
  bool fragment = node(c, i).kind == KJsxFragment;
  bool single = node(c, i).kind == KJsxSelfClosingElement;
  uint32_t opening = single ? i : child(c, i, 0);
  Report **first = c->tail;
  const char *eopt_prop_name = NULL;
  TypeId eopt_owner_type = TYPE_POISON;
  TypeId props = 0, extra = 0;
  Property *seen = NULL;
  bool supplied = false;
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

  if (fragment) {
    if (!automatic && (!c->project->jsx_fragment || !jsx_value(c, c->project->jsx_fragment)))
      return TYPE_POISON;
  } else {
    if (node(c, opening).child_count < 2)
      return TYPE_POISON;
    uint32_t tag = child(c, opening, 0), attrs = child(c, opening, node(c, opening).child_count - 1);
    uint32_t argc = node(c, opening).child_count - 2;
    if (!v2_jsx_is_tag_kind((uint16_t)node(c, tag).kind) || node(c, attrs).kind != KJsxAttributes)
      return TYPE_POISON;
    TypeId raw_elem_type = jsx_type(ns, "ElementType");
    bool generic_elem_type = raw_elem_type &&
      (c->graph.types[raw_elem_type].parameter || c->graph.types[raw_elem_type].parameter_count);
    TypeId elem_type = generic_elem_type ? 0 : raw_elem_type;
    const char *name = text(c, tag);
    if (node(c, tag).kind == KIdentifier && v2_jsx_is_intrinsic_tag_name((const uint8_t *)name, strlen(name))) {
      if (argc)
        return TYPE_POISON;
      if (elem_type && v2_relate(&c->graph, string_type(c, TYPE_LITERAL, name), elem_type) != REL_TRUE)
        return decline(c, tag, "unsupported JSX.ElementType"), TYPE_POISON;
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
      if (!sig || sig->overload || sig->rest || (argc && !sig->type_count))
        return decline(c, tag, "unsupported component signature"), TYPE_POISON;
      if (elem_type && v2_relate(&c->graph, fn->type, elem_type) != REL_TRUE)
        return decline(c, tag, "unsupported JSX.ElementType"), TYPE_POISON;
      if (c->graph.types[fn->type].kind == TYPE_CLASS) {
        if (automatic || sig->generic || sig->type_count)
          return decline(c, tag, "unsupported class component"), TYPE_POISON;
        Property *key = c->graph.types[jsx_type(ns, "ElementAttributesProperty")].properties;
        Property *p = key && !key->next ? member(c->graph.types[sig->result], key->name) : NULL;
        if (!p)
          return TYPE_POISON;
        props = resolve_context(c, p->type);
        Property *defaults = member(c->graph.types[fn->type], "defaultProps");
        if (defaults && jsx_type(ns, "LibraryManagedAttributes"))
          props = jsx_defaults(c, props, c->graph.types[defaults->type]);
      } else {
        TypeId result = sig->result;
        props = sig->count ? sig->parameters[0] : v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD});
        if (sig->generic || sig->type_count) {
          if (child_count > 1 || !sig->count || !sig->type_count || !sig->type_params || sig->type_count > 16 || (argc && argc != sig->type_count))
            return decline(c, tag, "unsupported component signature"), TYPE_POISON;
          TypeMapper maps[16] = {0};
          for (unsigned k = 0; k < sig->type_count; k++)
            maps[k] = (TypeMapper){sig->type_params[k], argc ? annotation(c, child(c, opening, k + 1)) : 0, k + 1 < sig->type_count ? &maps[k + 1] : NULL};
          TypeMapper *map = maps;
          if (!argc) {
            V2Type formal = c->graph.types[resolve_context(c, props)];
            uint32_t n = node(c, attrs).child_count;
            TypeId *sources = n ? alloc_zero(c->graph.arena, n * sizeof *sources) : NULL;
            for (uint32_t k = 0; k < n; k++) {
              uint32_t attr = child(c, attrs, k);
              if (node(c, attr).kind != KJsxSpreadAttribute || node(c, attr).child_count != 1)
                continue;
              sources[k] = expand_alias(c, synth_expr(c, child(c, attr, 0)));
              V2Type record = c->graph.types[sources[k]];
              if (record.kind != TYPE_RECORD || record.base || record.incomplete)
                return decline(c, attr, "unsupported JSX spread"), TYPE_POISON;
            }
            for (uint32_t k = 0; k < n + child_count; k++) {
              uint32_t attr = k < n ? child(c, attrs, k) : first_child;
              if (k < n && sources[k]) {
                V2Type record = c->graph.types[sources[k]];
                for (Property *q = record.properties; q; q = q->next) {
                  if (child_count && eq(q->name, child_name))
                    continue;
                  bool overridden = false;
                  for (uint32_t j = k + 1; j < n; j++) {
                    uint32_t later = child(c, attrs, j);
                    Property *replacement = sources[j] ? member(c->graph.types[sources[j]], q->name) : NULL;
                    if (replacement && !replacement->optional) {
                      overridden = true;
                      break;
                    }
                    if (node(c, later).kind == KJsxAttribute && node(c, later).child_count &&
                        eq(text(c, child(c, later, 0)), q->name)) {
                      overridden = true;
                      break;
                    }
                  }
                  if (overridden)
                    continue;
                  Property *p = member(formal, q->name);
                  if (p && !q->optional)
                    infer_argument(c, map, p->type, q->type, 0);
                }
                continue;
              }
              if (k < n && (node(c, attr).kind != KJsxAttribute || node(c, attr).child_count != 2))
                continue;
              uint32_t key = k < n ? child(c, attr, 0) : attr;
              const char *name = k < n ? text(c, key) : child_name;
              if (k < n && node(c, key).kind == KJsxNamespacedName && node(c, key).child_count == 2)
                name = format(c->graph.arena, "%s:%s", text(c, child(c, key, 0)), text(c, child(c, key, 1)));
              Property *field = member(formal, name);
              uint32_t value = k < n ? child(c, attr, 1) : attr;
              if (node(c, value).kind == KJsxExpression && node(c, value).child_count == 1)
                value = child(c, value, 0);
              if (!field || node(c, value).kind == KArrowFunction || node(c, value).kind == KFunctionExpression ||
                  node(c, value).kind == KJsxExpression || node(c, value).kind == KJsxTextAllWhiteSpaces)
                continue;
              TypeId actual = node(c, value).kind == KJsxText ? TYPE_STRING : synth_expr(c, value);
              if (actual <= TYPE_POISON)
                return TYPE_POISON;
              infer_argument(c, map, field->type, actual, 0);
            }
          }
          for (unsigned k = 0; k < sig->type_count; k++) {
            TypeId limit = c->graph.types[maps[k].parameter].base;
            if (maps[k].argument <= TYPE_POISON || (limit && limit != TYPE_UNKNOWN &&
                v2_relate(&c->graph, maps[k].argument, v2_instantiate(&c->graph, limit, *map)) != REL_TRUE))
              return decline(c, tag, "unsupported component signature"), TYPE_POISON;
          }
          props = v2_instantiate(&c->graph, props, *map);
          result = v2_instantiate(&c->graph, result, *map);
        }
        if (sig->required > 1 || (!elem_type && v2_relate(&c->graph, result, element) != REL_TRUE &&
            !(generic_elem_type && v2_relate(&c->graph, element, result) == REL_TRUE)))
          return decline(c, tag, "unsupported component result"), TYPE_POISON;
        props = resolve_context(c, props);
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
    /* 後続の明示属性または必須プロパティで上書きされるまでspreadの検査を保留する。 */
    Property *spread = NULL;
    for (uint32_t j = 0; j < node(c, attrs).child_count; j++) {
      uint32_t attr = child(c, attrs, j);
      if (!v2_jsx_is_attr_node_kind(node(c, attr).kind) || !node(c, attr).child_count)
        return TYPE_POISON;
      uint32_t key = child(c, attr, 0);
      if (node(c, attr).kind == KJsxSpreadAttribute) {
        TypeId source = expand_alias(c, synth_expr(c, key));
        V2Type record = c->graph.types[source];
        if (record.kind != TYPE_RECORD || record.base || record.incomplete)
          return decline(c, attr, "unsupported JSX spread"), TYPE_POISON;
        for (Property *q = record.properties; q; q = q->next) {
          Property *old = member((V2Type){.properties = spread}, q->name);
          if (member((V2Type){.properties = seen}, q->name) || (old && q->optional))
            return decline(c, attr, "ambiguous JSX spread"), TYPE_POISON;
          if (!old) {
            old = NEW(c->graph.arena, Property);
            old->next = spread;
            spread = old;
          }
          Property *next = old->next;
          *old = *q;
          old->next = next;
        }
        continue;
      }
      if (!v2_jsx_is_attr_name_kind(node(c, key).kind))
        return TYPE_POISON;
      const char *field = text(c, key);
      if (node(c, key).kind == KJsxNamespacedName) {
        if (node(c, key).child_count != 2)
          return TYPE_POISON;
        field = format(c->graph.arena, "%s:%s", text(c, child(c, key, 0)), text(c, child(c, key, 1)));
      }
      Property *p = member(target, field);
      TypeId owner = p ? props : extra;
      Property *ep = member(c->graph.types[extra], field);
      if (!p)
        p = ep;
      if (!p && single && !extra && !spread && !*first && !eopt_prop_name &&
          j + 1 == node(c, attrs).child_count && !strchr(field, '-') && !member((V2Type){.properties = seen}, field)) {
        TypeId actual = TYPE_BOOLEAN;
        if (node(c, attr).child_count == 2) {
          uint32_t value = child(c, attr, 1);
          if (node(c, value).kind == KJsxExpression && node(c, value).child_count == 1)
            value = child(c, value, 0);
          actual = widen(c, synth_expr(c, value));
        }
        if (actual <= TYPE_POISON || *first)
          return TYPE_POISON;
        Property *item = NEW(c->graph.arena, Property);
        *item = (Property){field, actual, seen};
        const char *from = display(c, v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = item}));
        const char *to = display(c, props);
        if (!from || !to)
          return TYPE_POISON;
        diagnostic(c, key, 2322, format(c->graph.arena,
          "Type '%s' is not assignable to type '%s'.\n  Property '%s' does not exist on type '%s'.", from, to, field, to));
        return element;
      }
      if (!p || member((V2Type){.properties = seen}, field))
        return decline(c, key, "unknown or duplicate JSX attribute"), TYPE_POISON;
      TypeId supplied_type = TYPE_BOOLEAN;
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
        supplied_type = jsx_check_prop(c, value, key, p, owner, &eopt_prop_name, &eopt_owner_type);
        if (supplied_type == TYPE_POISON)
          return TYPE_POISON;
        if (*before && (*before)->code == 2322) {
          const char *type = display(c, owner);
          if (!automatic && !type && !suppressed_line(c, key))
            return TYPE_POISON;
          if (type)
            related(c, *before, p->origin, 6500, format(c->graph.arena,
              "The expected type comes from property '%s' which is declared here on type '%s'", field, type));
        }
      }
      if (ep && ep != p && v2_relate(&c->graph, supplied_type, ep->forbids_undefined ? ep->exact_type : ep->type) != REL_TRUE)
        return decline(c, key, "incompatible JSX.IntrinsicAttributes"), TYPE_POISON;
      Property *item = NEW(c->graph.arena, Property);
      *item = (Property){field, widen(c, supplied_type), seen};
      seen = item;
    }
    bool overlap = false;
    for (Property *q = spread; q; q = q->next) {
      if (child_count && (automatic || children) && eq(q->name, child_name)) {
        overlap = true;
        continue;
      }
      if (member((V2Type){.properties = seen}, q->name))
        continue;
      Property *p = member(target, q->name);
      Property *ep = member(c->graph.types[extra], q->name);
      if (!p)
        p = ep;
      if (!p)
        continue;
      overlap = true;
      if (!p->optional && q->optional)
        return decline(c, tag, "optional JSX spread"), TYPE_POISON;
      TypeId got = q->forbids_undefined ? q->exact_type : q->type;
      if (ep && ep != p && ((!ep->optional && q->optional) ||
          v2_relate(&c->graph, got, ep->forbids_undefined ? ep->exact_type : ep->type) != REL_TRUE))
        return decline(c, tag, "incompatible JSX.IntrinsicAttributes"), TYPE_POISON;
      TypeId want = p->forbids_undefined ? p->exact_type : p->type;
      Relation relation = v2_relate(&c->graph, got, want);
      if (relation != REL_TRUE) {
        if (relation != REL_FALSE)
          return TYPE_POISON;
        if (extra || seen || spread->next || *first)
          return TYPE_POISON;
        bool exact = p->forbids_undefined && v2_relate(&c->graph, got, p->type) == REL_TRUE;
        const char *from = display(c, v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = spread}));
        const char *to = display(c, props), *x = display(c, got), *y = display(c, want);
        if (!from || !to || !x || !y)
          return TYPE_POISON;
        diagnostic(c, tag, exact ? 2375 : 2322, format(c->graph.arena,
          "Type '%s' is not assignable to type '%s'%s.\n  Types of property '%s' are incompatible.\n    Type '%s' is not assignable to type '%s'.",
          from, to, exact ? " with 'exactOptionalPropertyTypes: true'. Consider adding 'undefined' to the types of the target's properties" : "",
          q->name, x, y));
      }
      if (!q->optional) {
        Property *item = NEW(c->graph.arena, Property);
        *item = (Property){q->name, got, seen};
        seen = item;
      }
    }
    if (spread && !overlap && !seen && target.properties)
      return decline(c, tag, "no common JSX spread property"), TYPE_POISON;
  }
  if (automatic && !fragment) {
    supplied = child_count > 0;
    if (supplied) {
      if (extra && member(c->graph.types[extra], child_name))
        return decline(c, first_child, "conflicting IntrinsicAttributes children"), TYPE_POISON;
      Property *p = member(c->graph.types[props], child_name);
      if (!p || member((V2Type){.properties = seen}, child_name))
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
          if (arm.kind == TYPE_ARRAY) {
            if (elem_want != TYPE_NEVER && elem_want != arm.base)
              return decline(c, second_child, "ambiguous JSX children"), TYPE_POISON;
            elem_want = arm.base;
          }
          else if (arm.kind == TYPE_UNION)
            for (uint32_t m = 0; m < arm.count; m++) {
              TypeId sub_id = expand_alias(c, arm.members[m]);
              if (sub_id != TYPE_POISON && c->graph.types[sub_id].kind == TYPE_ARRAY) {
                if (elem_want != TYPE_NEVER && elem_want != c->graph.types[sub_id].base)
                  return decline(c, second_child, "ambiguous JSX children"), TYPE_POISON;
                elem_want = c->graph.types[sub_id].base;
              }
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
        } else if ((child_count == 1 && runtime && runtime->start == UINT32_MAX ? jsx_check_prop(c, value, value, p, props, &eopt_prop_name, &eopt_owner_type)
                                     : check_expr(c, value, child_want, value)) == TYPE_POISON)
          return TYPE_POISON;
      }
    }
  } else {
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
  }
  Property *missing = NULL;
  for (unsigned j = 0; j < 2; j++)
    for (Property *p = c->graph.types[j ? extra : props].properties; p; p = p->next)
      if (!p->optional && !(supplied && eq(p->name, child_name)) && !member((V2Type){.properties = seen}, p->name)) {
        if (missing || supplied || *first || eopt_prop_name || (extra && member(c->graph.types[extra], p->name)))
          return decline(c, opening, "missing required JSX attribute"), TYPE_POISON;
        missing = p;
      }
  if (missing) {
    const char *to = display(c, props);
    const char *from = display(c, v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = seen}));
    if (!to || !from)
      return TYPE_POISON;
    diagnostic(c, child(c, opening, 0), 2741, format(c->graph.arena,
      "Property '%s' is missing in type '%s' but required in type '%s'.", missing->name, from, to));
    related(c, *first, missing->origin, 2728, format(c->graph.arena, "'%s' is declared here.", missing->name));
  }
  if (!*first && supplied && !seen && eopt_prop_name && eq(eopt_prop_name, child_name)) {
    Property *p = member(c->graph.types[props], child_name);
    const char *to = display(c, props), *x = display(c, c->assignment_source), *y = display(c, p->exact_type);
    if (!to || !x || !y)
      return TYPE_POISON;
    diagnostic(c, child(c, opening, 0), 2375, format(c->graph.arena,
      "Type '{ %s: %s; }' is not assignable to type '%s' with 'exactOptionalPropertyTypes: true'. Consider adding 'undefined' to the types of the target's properties.\n  Types of property '%s' are incompatible.\n    Type '%s' is not assignable to type '%s'.",
      child_name, x, to, child_name, x, y));
  }
  if (!*first && eopt_prop_name && eopt_mismatch(c, child(c, opening, 0), eopt_owner_type, eopt_prop_name, NULL) == TYPE_POISON)
    return TYPE_POISON;
  return element;
}
