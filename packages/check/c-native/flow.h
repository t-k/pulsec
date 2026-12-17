static bool flow_union_budget_exhausted(unsigned depth, unsigned visits)
  _ensures(return == (depth >= 64u || visits > 8192u))
{
  return depth >= 64u || visits > 8192u;
}

static bool flow_branch_depth_exhausted(unsigned depth, unsigned visits, unsigned visit_limit)
  _ensures(return == (depth >= 24u || visits > visit_limit))
{
  return depth >= 24u || visits > visit_limit;
}

static bool is_optional_flag(uint8_t flags)
  _ensures(return == ((flags & PULSEC_FLAG_OPTIONAL) != 0))
{
  return (flags & PULSEC_FLAG_OPTIONAL) != 0;
}

static unsigned make_member_flags(bool is_readonly, bool is_optional)
  _ensures(return <= 3u)
  _ensures((!is_readonly && !is_optional) ==> return == 0u)
  _ensures((is_readonly && !is_optional) ==> return == PULSEC_FLAG_READONLY)
  _ensures((!is_readonly && is_optional) ==> return == PULSEC_FLAG_OPTIONAL)
  _ensures((is_readonly && is_optional) ==> return == PULSEC_FLAG_READONLY + PULSEC_FLAG_OPTIONAL)
{
  return (is_readonly ? PULSEC_FLAG_READONLY : 0u) + (is_optional ? PULSEC_FLAG_OPTIONAL : 0u);
}

static bool is_record_pair(uint8_t kind_a, uint8_t kind_b)
  _ensures(return == (kind_a == PULSEC_TK_RECORD && kind_b == PULSEC_TK_RECORD))
{
  return kind_a == PULSEC_TK_RECORD && kind_b == PULSEC_TK_RECORD;
}

/* Check finite literal exhaustiveness without widening the default arm. */
static bool covered(IR *ir, Type type, Type *cases, unsigned count, unsigned depth) {
  if (flow_union_budget_exhausted(depth, ++ir->visits))
    return false;
  if (ir->kinds[type] == PULSEC_TK_UNION)
    return covered(ir, ir->elements[ir->a[type]], cases, count, depth + 1) &&
           covered(ir, ir->elements[ir->a[type] + 1], cases, count, depth + 1);
  for (unsigned i = 0; i < count; i++)
    if (cases[i] == type)
      return true;
  return false;
}

static bool switch_arms(Context *c, Token *test, Token *body) {
  Type value = expression(c, test, NULL), cases[128];
  unsigned count = 0;
  bool has_default = false, returns_all = true, direct = true;
  if (!value)
    decline(c);
  for (Token *arm = body->child; more(arm, NULL);) {
    Context branch = *c;
    branch.in_switch = true;
    Token *colon = arm->next;
    if (is(arm, "case")) {
      Token *item = arm->next;
      if (count == 128 || (item->kind != STRING && !is(item, "true") && !is(item, "false"))) {
        decline(c);
        return false;
      }
      Type literal = item->kind == STRING ? literal_type(c, item, NULL) : BOOLEAN;
      if (!assignable(c->ir, literal, value))
        decline(c);
      if (direct && item->kind == STRING && test->kind == WORD && is(test->next, ".") &&
          test->next->next->kind == WORD && !more(test->next->next->next, NULL))
        narrow_tag(&branch, test, test->next->next, literal);
      cases[count++] = literal;
      colon = item->next;
    } else if (is(arm, "default") && !has_default) {
      has_default = true;
      if (!more(test->next, NULL) && c->ir->literals[value] && covered(c->ir, value, cases, count, 0)) {
        branch.scope = c->env;
        bind(&branch, test, NEVER, false, false);
      }
    } else {
      decline(c);
      return false;
    }
    if (!is(colon, ":")) {
      decline(c);
      return false;
    }
    arm = colon->next;
    while (more(arm, NULL) && !is(arm, "case") && !is(arm, "default"))
      arm = arm->next;
    direct = false;
    if (colon->next != arm || !more(arm, NULL)) {
      direct = statements(&branch, colon->next, arm);
      returns_all &= direct;
    }
  }
  return has_default && returns_all;
}

static void destructure(Context *c, Token *pattern, Type source) {
  IR *ir = c->ir;
  for (Token *p = pattern->child; more(p, NULL);) {
    Token *comma = find(p, NULL, ",");
    Type field = property_type(c, source, p->text, false);
    if (!field)
      unmodeled(c);
    if (is(p->next, "=")) {
      Type fallback = expression(c, p->next->next, comma);
      if (ir->kinds[field] != PULSEC_TK_UNION || ir->elements[ir->a[field] + 1] != UNDEFINED)
        unmodeled(c);
      else {
        field = ir->elements[ir->a[field]];
        if (!assignable(ir, fallback, field))
          unmodeled(c);
      }
    } else if (p->next != comma)
      unmodeled(c);
    bind(c, p, field, false, false);
    p = comma->next;
  }
}

/* An overload may return a more specific instance from a callback.
   Compare the private storage only after proving identical brands and
   callback inputs. Opaque imported brands have no such evidence. */
static bool private_callback(IR *ir, Type from, Type to) {
  Type source = returns(ir, from), target = returns(ir, to);
  if (!source || !target || ir->narrowed[to] || ir->assertion[to] ||
      ir->constructor[from] || ir->constructor[to] || ir->generic[from] || ir->generic[to] ||
      ir->rest[from] || ir->rest[to] || ir->optional[from] != ir->optional[to] || ir->b[from] != ir->b[to])
    return false;
  for (unsigned i = 0; i < ir->b[from]; i++)
    if (ir->elements[ir->a[from] + i] != ir->elements[ir->a[to] + i])
      return false;
  if (ir->kinds[source] == PULSEC_TK_TYPE_PARAM && ir->b[source] == target)
    return true;
  PrivateField *a = ir->private_fields[source], *b = ir->private_fields[target];
  return a && b && a->owner == b->owner && !a->methods && !b->methods &&
         satisfies_bound(ir, a->type, b->type);
}

static bool compatible_signature(IR *ir, Type sig, Type impl) {
  if (ir->rest[impl] || !returns(ir, sig) || !returns(ir, impl) || ir->b[sig] > ir->b[impl] ||
      ir->b[sig] - ir->optional[sig] < ir->b[impl] - ir->optional[impl] ||
      (!assignable(ir, returns(ir, sig), returns(ir, impl)) &&
       !(primitive_set(ir, returns(ir, sig), 0) && primitive_set(ir, returns(ir, impl), 0) &&
         assignable(ir, returns(ir, impl), returns(ir, sig)))))
    return false;
  for (unsigned i = 0; i < ir->b[sig]; i++) {
    Type from = ir->elements[ir->a[sig] + i], to = ir->elements[ir->a[impl] + i];
    if (!assignable(ir, from, to) && !private_callback(ir, from, to))
      return false;
  }
  return true;
}

/* A non-generic implementation can expose the common upper bound of a
   family of records. Re-evaluate dependent bounds from left to right,
   without changing the public slots used by call inference. */
static bool bounded_implementation(Context *c, Type sig, Type impl) {
  IR *ir = c->ir;
  FunctionSlots *slots = ir->slots[sig];
  if (!slots || ir->generic[impl] || !is_record_pair(ir->kinds[returns(ir, sig)], ir->kinds[returns(ir, impl)]))
    return false;
  Context local = *c;
  local.origin = slots->owner;
  local.scope = local.env = slots->env;
  bool unconstrained = false;
  for (Token *p = slots->start; more(p, slots->stop);) {
    Token *comma = type_delimiter(p, slots->stop, ",");
    if (is(p, "const"))
      p = p->next;
    if ((p->next != comma && !is(p->next, "extends")) || more(type_delimiter(p, comma, "="), comma))
      return false;
    unconstrained |= p->next == comma;
    Type upper = p->next == comma ? UNKNOWN : annotation(&local, p->next->next, comma);
    if (!upper || upper == ANY || upper == NEVER || !bind(&local, p, upper, true, false))
      return false;
    local.env->type_param = true;
    p = comma == slots->stop ? comma : comma->next;
  }
  Token *params = slots->stop->next;
  Type concrete = function(&local, params, params->next->next, slots->result_end, false, true);
  if (!concrete || !compatible_signature(ir, concrete, impl))
    return false;
  /* A callback accepting unknown can be passed to a narrower callback
     slot. Require the reverse check too before exposing this overload. */
  if (unconstrained) {
    for (unsigned i = 0; i < ir->b[concrete]; i++) {
      Type arg = ir->elements[ir->a[concrete] + i];
      if (returns(ir, arg) && !assignable(ir, ir->elements[ir->a[impl] + i], arg))
        return false;
    }
  }
  return true;
}

/* Restrict inheritance to resolved instance records with
   implicit zero-argument constructors. Do not guess a base from its name. */
static Type class_instance(Context *c, Token *name, bool signature) {
  if (is(name->next, "{") && !c->origin->declaration) {
    Token *field = name->next->child;
    if (is(field, "readonly"))
      field = field->next;
    if (field->kind == WORD && field->text[0] == '#' && !merged_record(module_symbol(c->origin, name)))
      return private_constructor(c, name, field, signature);
  }
  Type own = class_members(c, name, signature, BAD, NULL);
  Type result = merge_interfaces(c, name, own);
  if (is(name->next, "implements")) {
    Token *base = name->next->next;
    Type contract = annotation(c, base, base->next);
    if (!result || c->ir->kinds[contract] != PULSEC_TK_RECORD || c->ir->polymorphic[contract] ||
        !assignable(c->ir, result, contract))
      return decline(c);
  }
  return result;
}

/* Error has no standard stack capture method. A local assertion may
   describe an optional hook. Check its signature and both arguments,
   without exposing that assertion as a property of every Error. */
static bool error_stack_hook(Context *c, Token *t) {
  if (!is(t, "(") || !is(t->child, "Error") || !is(t->child->next, "as") ||
      !is(t->child->next->next, "{") || more(t->child->next->next->next, NULL) ||
      !is(t->next, ".") || !is(t->next->next, "captureStackTrace") || !is(t->next->next->next, "?."))
    return false;
  Token *args = t->next->next->next->next;
  if (!is(args, "(") || more(after(args->next), NULL) || !is(args->child, "this") || !is(args->child->next, ","))
    return false;
  Token *ctor = args->child->next->next;
  if (!is(ctor, "this") || !is(ctor->next, ".") || !is(ctor->next->next, "constructor") || more(ctor->next->next->next, NULL))
    return false;
  IR *ir = c->ir;
  Type source = expression(c, t->child, t->child->next);
  Type shape = annotation(c, t->child->next->next, NULL);
  if (!tagged(ir, source, ERROR_CTOR) || ir->kinds[shape] != PULSEC_TK_RECORD ||
      ir->b[shape] != 1 || !is_optional_flag(ir->prop_flags[ir->a[shape]]))
    return false;
  Type fn = property(ir, shape, "captureStackTrace");
  if (returns(ir, fn) != VOID || ir->b[fn] != 2 || ir->constructor[fn] || ir->generic[fn] || ir->rest[fn] ||
      ir->assertion[fn] || ir->optional[fn] != 1 || ir->elements[ir->a[fn]] != OBJECT)
    return false;
  return tagged(ir, without_undefined(ir, ir->elements[ir->a[fn]+1]), FUNCTION_VALUE);
}

static Type class_members(Context *c, Token *name, bool signature, Type receiver, Token *methods) {
  Field *fields = NULL;
  IR *ir = c->ir;
  Instance *application = !receiver && c->application && c->application->name == name ? c->application : NULL;
  Token *body = application ? type_delimiter(name->next, NULL, "{") : name->next;
  if (!application && is(body, "implements") && body->next->kind == WORD && is(body->next->next, "{"))
    body = body->next->next;
  Token *parent = NULL;
  Token *contract = is(name->next, "<") ? type_delimiter(name->next->next, NULL, ">")->next : NULL;
  bool promise_like = is(contract, "implements") && builtin_name(c, contract->next, "PromiseLike");
  Type base = BAD;
  if (is(body, "extends")) {
    parent = body->next;
    body = parent->next;
    Binding *ctor = lookup(c, parent->text, false);
    if (!is(body, "{"))
      return decline(c);
    if (!ctor && builtin_name(c, parent, "Error") && !lexical_declaration(c, parent)) {
      base = error_record(c, false);
    } else if (ctor && ctor->local_class && !ir->b[ctor->type] && !ir->static_fields[ctor->type])
      base = returns(ir, ctor->type);
    else
      return decline(c);
    if (ir->kinds[base] != PULSEC_TK_RECORD || ir->constructor_arg[base])
      return decline(c);
  }
  Token *first = receiver ? methods : body->child;
  Type argument = BAD, inputs[32];
  unsigned input_count = 0, assigned = 0;
  Token *ctor = NULL, *param = NULL, *write = NULL, *empty_ctor = NULL;
  if (!receiver && !base && is(first, "constructor") && is(first->next, "(") &&
      is(first->next->next, ";") && application && c->origin->declaration) {
    /* Ambient generic instance queries do not expose a construction signature. */
    Context local = *c;
    local.scope = c->env;
    Type args[32];
    unsigned count = 0, optional = 0;
    if (!parameters(&local, first->next, args, &count, &optional))
      return decline(c);
    first = first->next->next->next;
  } else if (!receiver && !base && is(first, "constructor") && is(first->next, "(") &&
             is(first->next->next, "{") && is(first->next->child, "readonly") && !c->origin->declaration) {
    Token *params = first->next, *block = params->next, *modifier = params->child;
    Token *key = modifier->next;
    if (!is(modifier, "readonly") || key->kind != WORD || is(key, "constructor") || is(key, "this") ||
        key->text[0] == '#' || !is(key->next, ":") || more(block->child, NULL) || c->usage)
      return decline(c);
    argument = annotation(c, key->next->next, NULL);
    if (!argument)
      return decline(c);
    if (!signature && c->project->erasable)
      diagnostic(c, modifier, 1294, NULL, "This syntax is not allowed when 'erasableSyntaxOnly' is enabled.");
    fields = NEW(c->scratch, Field);
    *fields = (Field){key->text, argument, PULSEC_FLAG_READONLY, NULL};
    first = block->next;
  }
  if (first == body->child && !receiver && !base && !c->origin->declaration) {
    Token *candidate = find(first, NULL, "constructor");
    if (is(candidate, "constructor") && is(candidate->next, "(") && is(candidate->next->next, "{") &&
        !more(candidate->next->child, NULL) && !more(candidate->next->next->child, NULL)) {
      empty_ctor = candidate;
    } else if (is(candidate, "constructor") && is(candidate->next, "(") && is(candidate->next->next, "{")) {
      ctor = candidate;
      Context local = *c;
      local.scope = c->env;
      unsigned optional = 0;
      if (c->usage || !parameters(&local, ctor->next, inputs, &input_count, &optional) ||
          !input_count || optional || (input_count > 1 && (application || merged_record(module_symbol(c->origin, name)))))
        return decline(c);
      argument = inputs[0];
      param = ctor->next->child;
      write = ctor->next->next->child;
    }
  }
  if (application && application->placeholder)
    ir->constructor_arg[application->placeholder] = argument;
  Field *statics = NULL;
  Type overloads[32];
  unsigned signatures = 0;
  bool iterator = false;
  /* Only straight-line assignments to preceding uninitialized fields
     can discharge constructor obligations. */
  Field *uninitialized = NULL;
  bool error_ctor = false;
  unsigned optional_inputs = 0;
  for (Token *key = first; more(key, NULL);) {
    if (base && is(parent, "Error") && !lookup(c, "Error", false) && is(key, "constructor") &&
        is(key->next, "(") && is(key->next->next, "{") && !error_ctor && !signatures) {
      Token *params = key->next, *call = params->next->child;
      if (!is(call, "super") || !is(call->next, "(") || more(find(params->child, NULL, "..."), NULL) ||
          more(find(params->child, NULL, "this"), NULL) || mentions(call->next->child, NULL, &(Token){.text = "this"}))
        return decline(c);
      Context local = *c;
      local.scope = c->env;
      local.block = call;
      local.parent = c;
      local.self = BAD;
      for (Token *p = params->child; more(p, NULL);) {
        Token *comma = type_delimiter(p, NULL, ",");
        Token *init = type_delimiter(p, comma, "=");
        if (p->kind != WORD || (!is(p->next, ":") && !is(p->next, "?")) ||
            (init != comma && (init->next->kind != NUMBER || init->next->next != comma)))
          return decline(c);
        p = comma->next;
      }
      if (!read_parameters(&local, params, inputs, &input_count, &optional_inputs, true, BAD) || input_count > 2)
        return decline(c);
      if (!signature)
        track_parameters(&local, params);
      Type args[2];
      unsigned count;
      if (!arguments(&local, call->next, args, &count, c->project->error_cause ? 2 : 1))
        return decline(c);
      if (count && (args[0] == ANY || !assignable(ir, args[0], pair(c, STR, UNDEFINED, false))))
        return decline(c);
      if (count == 2) {
        Token *second = find(call->next->child, NULL, ",")->next;
        Type options = error_record(c, true);
        if (!options || !argument_fits(ir, second, args[1], pair(c, options, UNDEFINED, false)))
          return decline(c);
      }
      bool named = false;
      for (Token *tail = after(call->next->next); more(tail, NULL);) {
        if (is(tail, "(") && !more(params->next->next, NULL) && error_stack_hook(&local, tail))
          break;
        if (!is(tail, "this") || !is(tail->next, ".") || !is(tail->next->next->next, "="))
          return decline(c);
        Token *member = tail->next->next, *stop = statement_end(tail, NULL);
        Type target = BAD;
        if (is(member, "name") && !named && !more(params->next->next, NULL)) {
          for (Field *f = fields; f; f = f->next)
            if (eq(f->key, "name"))
              return decline(c);
          named = true;
          target = STR;
        } else {
          Field **slot = &uninitialized;
          while (*slot && !eq((*slot)->key, member->text))
            slot = &(*slot)->next;
          if (!*slot)
            return decline(c);
          target = (*slot)->value;
          *slot = (*slot)->next;
        }
        Token *rhs = member->next->next;
        bool ctor_name = is(rhs, "this") && is(rhs->next, ".") && is(rhs->next->next, "constructor") &&
                         is(rhs->next->next->next, ".") && is(rhs->next->next->next->next, "name") &&
                         rhs->next->next->next->next->next == stop;
        Type value = ctor_name ? STR : expression(&local, rhs, stop);
        if (!value || value == ANY || !argument_fits(ir, rhs, value, target))
          return decline(c);
        tail = after(stop);
      }
      for (Field *f = uninitialized; f; f = f->next)
        if (!(f->flags & PULSEC_FLAG_OPTIONAL))
          return decline(c);
      error_ctor = true;
      argument = input_count ? inputs[0] : BAD;
      key = key->next->next->next;
      continue;
    }
    if (key == empty_ctor) {
      key = key->next->next->next;
      continue;
    }
    if (application)
      application->known_fields = fields;
    /* 非公開状態を持つクラスでは、宣言時と具体化時に同じ公開シグネチャが必要。 */
    if (receiver && is(key, "static") && key->next->kind == WORD && c->application &&
        c->application->name == name && !signatures) {
      Token *member = key->next, *head = member->next;
      Token *params = is(head, "<") ? type_delimiter(head->next, NULL, ">")->next : head;
      if (!is(params, "(") || !is(params->next, ":") || is(member, "prototype") || is(member, "constructor") ||
          is(member, "name") || is(member, "length") || is(member, "caller") || is(member, "arguments"))
        return decline(c);
      for (Field *f = statics; f; f = f->next)
        if (is(member, f->key))
          return decline(c);
      Token *block = signature_end(params->next, NULL);
      Context outer = *c;
      outer.env = c->application->env;
      for (unsigned i = 0; i < c->application->args.count; i++) {
        if (!outer.env || !outer.env->type_param)
          return decline(c);
        outer.env = outer.env->next;
      }
      outer.scope = outer.env;
      outer.application = NULL;
      outer.method_self = outer.self = BAD;
      outer.function_name = member;
      if (is(head, "<")) {
        Token *boundary = type_delimiter(params->next->next, block, "static");
        if (is(block, ";") || (boundary != block && is(boundary, "static") && boundary->line > params->line)) {
          Token *next = after(boundary);
          if (!is(next, "static") || !is(next->next, member->text) || !is(next->next->next, "<"))
            return decline(c);
          Type public = generic_signature(&outer, head, boundary, true, true);
          if (!public || ir->rest[public] || ir->narrowed[public])
            return decline(c);
          head = next->next->next;
          Token *stop = type_delimiter(head->next, NULL, ">");
          params = stop->next;
          if (!is(stop, ">") || !is(params, "(") || !is(params->next, ":"))
            return decline(c);
          block = signature_end(params->next, NULL);
          Context aligned = outer;
          FunctionSlots *slots = ir->slots[public];
          if (!is(block, "{") || !slots ||
              !bind_types(&aligned, head->next, stop, slots->params, false, CONST_PARAM))
            return decline(c);
          Type impl = function(&aligned, params, params->next->next, block, false, true);
          if (!impl || ir->narrowed[impl] || !compatible_signature(ir, public, impl))
            return decline(c);
        }
      }
      if (!is(block, "{"))
        return decline(c);
      Type type = head == params ? function(&outer, params, params->next->next, block, false, signature)
                                 : generic_signature(&outer, head, block, true, signature);
      if (!type)
        return decline(c);
      Field *field = NEW(c->scratch, Field);
      *field = (Field){member->text, type, 0, statics};
      statics = field;
      key = block->next;
      continue;
    }
    if (is(key, "*") && is(key->next, "[") && !receiver && !signatures && !iterator && !base) {
      Token *symbol = key->next->child, *list = key->next->next;
      if (!is(symbol, "Symbol") || !is(symbol->next, ".") || !is(symbol->next->next, "iterator") ||
          more(symbol->next->next->next, NULL) || lookup(c, "Symbol", false) || lexical_declaration(c, symbol) ||
          !is(list, "(") || more(list->child, NULL) || !is(list->next, ":"))
        return decline(c);
      Token *block = signature_end(list->next, NULL);
      if (!is(block, "{"))
        return decline(c);
      Context method = *c;
      method.guard++;
      method.in_function = true;
      method.self = application ? application->placeholder : BAD;
      Type result = annotation(&method, list->next->next, block);
      ProtocolArgs *protocol = ir->protocol[result];
      if (!protocol || protocol->tag != GENERATOR_TYPE)
        return decline(c);
      if (!signature) {
        Token *stmt = block->child;
        while (is(stmt, "yield") || is(stmt, "return")) {
          Token *stop = statement_end(stmt, NULL);
          Type expected = is(stmt, "yield") ? protocol->item : protocol->completion;
          if (stmt->next == stop || stmt->next->line != stmt->line ||
              !argument_fits(ir, stmt->next, expression(&method, stmt->next, stop), expected))
            return decline(c);
          if (is(stmt, "return"))
            break;
          stmt = after(stop);
        }
        if (!is(stmt, "return") || more(after(statement_end(stmt, NULL)), NULL))
          return decline(c);
      }
      /* Invalid UTF-8 keeps the symbol distinct from every text key. */
      Type fn = callable(c, result, NULL, 0);
      if (!fn)
        return decline(c);
      Field *field = NEW(c->scratch, Field);
      *field = (Field){"\xff" "iterator", fn, 0, fields};
      fields = field;
      iterator = true;
      key = block->next;
      continue;
    }
    if (receiver && ((is(key, "then") && !promise_like) || is(key, ir->private_fields[receiver]->field->text) ||
                     (!is(key->next, "(") && !is(key->next, "<"))))
      return decline(c);
    /* Keep concrete static fields on the constructor, outside the instance
       shape. Only accept literal initializers with an explicit contract. */
    if (!application && !receiver && !c->origin->declaration && is(key, "static") && key->next->kind == WORD) {
      Token *member = key->next, *start = member->next->next;
      Token *stop = statement_end(member, NULL), *init = type_delimiter(start, stop, "=");
      Token *rhs = init->next;
      Symbol symbol = module_symbol(c->origin, name);
      if (signatures || merged_record(symbol) || symbol.space ||
          is(member, "prototype") || is(member, "constructor") || is(member, "length") || is(member, "name") ||
          is(member, "arguments") || is(member, "caller") || member->text[0] == '#' ||
          !is(member->next, ":") || init == stop || rhs->next != stop ||
          (rhs->kind != STRING && rhs->kind != NUMBER && !is(rhs, "true") && !is(rhs, "false")))
        return decline(c);
      for (Field *f = statics; f; f = f->next)
        if (is(member, f->key))
          return decline(c);
      Type expected = annotation(c, start, init), actual = expression(c, rhs, stop);
      if (!actual || !expected || !argument_fits(ir, rhs, actual, expected))
        return decline(c);
      Field *field = NEW(c->scratch, Field);
      *field = (Field){member->text, expected, 0, statics};
      statics = field;
      key = after(stop);
      continue;
    }
    /* Ambient generic instance queries never expose the constructor side.
       Validate each static signature in the enclosing lexical scope. */
    if (application && c->origin->declaration && is(key, "static") && key->next->kind == WORD) {
      Token *member = key->next;
      Token *suffix = is(member->next, "?") ? member->next->next : member->next;
      Token *end = type_delimiter(suffix, NULL, ";");
      if (!is(end, ";") || is(member, "prototype") || is(member, "constructor") ||
          more(type_delimiter(suffix, end, "="), end))
        return decline(c);
      for (Field *f = statics; f; f = f->next)
        if (is(member, f->key))
          return decline(c);
      Context outer = *c;
      outer.env = application->env;
      for (unsigned i = 0; i < application->args.count; i++) {
        if (!outer.env || !outer.env->type_param)
          return decline(c);
        outer.env = outer.env->next;
      }
      outer.scope = outer.env;
      outer.application = NULL;
      outer.method_self = BAD;
      Type type = is(suffix, ":") ? annotation(&outer, suffix->next, end) :
                  is(suffix, "(") && is(suffix->next, ":") && more(suffix->next->next, end)
                    ? function(&outer, suffix, suffix->next->next, end, false, true) : BAD;
      if (!type)
        return decline(c);
      Field *field = NEW(c->scratch, Field);
      *field = (Field){member->text, type, 0, statics};
      statics = field;
      key = end->next;
      continue;
    }
    if (application && c->origin->declaration && is(key, "abstract") && key->next->kind == WORD) {
      Token *modifier = c->origin->tokens;
      while (more(modifier, NULL) && modifier->next->next != name)
        modifier = modifier->next;
      if (!is(modifier, "abstract") || !is(modifier->next, "class") || !is(key->next->next, "("))
        return decline(c);
      key = key->next;
    }
    bool declared = is(key, "declare") && key->next->kind == WORD;
    if (declared)
      key = key->next;
    if (is(key, "public") && key->next->kind == WORD)
      key = key->next;
    bool override = is(key, "override") && key->next->kind == WORD;
    if (override)
      key = key->next;
    bool readonly = is(key, "readonly") && key->next->kind == WORD;
    if (readonly)
      key = key->next;
    bool async = is(key, "async") && key->next->line == key->line && key->next->kind == WORD &&
                 is(key->next->next, "(");
    if (async) {
      if (readonly || declared || signatures || c->origin->declaration || !is(key->next->next->next, ":"))
        return decline(c);
      key = key->next;
    }
    unsigned flags = make_member_flags(readonly, false);
    if ((declared && override) || ((readonly || declared) && (is(key->next, "(") || is(key->next, "<"))))
      return decline(c);
    if (key->kind != WORD || is(key, "constructor") || key->text[0] == '#')
      return decline(c);
    for (Field *prev = fields; prev; prev = prev->next)
      if (eq(prev->key, key->text))
        return decline(c);
    Token *params = key->next, *next;
    Type value;
    if (is(params, "<")) {
      Token *stop = type_delimiter(params->next, NULL, ">");
      if (!is(stop, ">") || !is(stop->next, "(") || !is(stop->next->next, ":"))
        return decline(c);
      Token *block = signature_end(stop->next->next, NULL);
      if (c->usage)
        return decline(c);
      Context method = *c;
      method.function_name = key;
      method.method_self = application ? application->placeholder : receiver;
      method.guard++;
      Token *boundary = field_end(stop->next->next->next);
      if (!c->origin->declaration && boundary && boundary->start <= block->start &&
          is(after(boundary), key->text) && (is(after(boundary)->next, "<") || is(after(boundary)->next, "("))) {
        if (signatures == 32)
          return decline(c);
        Type sig = generic_signature(&method, params, boundary, true, true);
        if (!sig || ir->rest[sig] || ir->narrowed[sig])
          return decline(c);
        overloads[signatures++] = sig;
        key = after(boundary);
        continue;
      }
      bool ambient = application && c->origin->declaration && is(block, ";");
      if ((!is(block, "{") && !ambient) || signatures)
        return decline(c);
      value = generic_signature(&method, params, block, true, signature || ambient);
      next = block->next;
    } else if (is(params, "(")) {
      Token *block = signature_end(params->next, NULL);
      bool ambient = application && c->origin->declaration && is(block, ";");
      if ((!ambient && !is(block, "{")) || (params->next != block && !is(params->next, ":")) ||
          ((signature || receiver || ambient) && params->next == block))
        return decline(c);
      Context method = *c;
      method.function_name = key;
      method.method_self = application ? application->placeholder : receiver;
      method.guard++;
      Token *result = params->next == block ? NULL : params->next->next;
      if (is(result, "this") && is(result->next, "is"))
        value = receiver_method(&method, params, result, block, signature);
      else
        value = function(&method, params, result, block, async, signature || ambient);
      if (async && (!tagged(ir, returns(ir, value), PROMISE) || ir->narrowed[value] || ir->assertion[value]))
        return decline(c);
      if (signatures) {
        /* Keep only public signatures on the instance. */
        if (!value || !result || ir->narrowed[value])
          return decline(c);
        Type surface = BAD;
        for (unsigned i = 0; i < signatures; i++) {
          if (!compatible_signature(ir, overloads[i], value))
            return decline(c);
          surface = i ? pair(c, surface, overloads[i], true) : overloads[i];
          if (!surface)
            return decline(c);
        }
        signatures = 0;
        value = surface;
      }
      next = block->next;
    } else {
      bool definite = is(params, "!"), optional = is(params, "?");
      flags = make_member_flags(readonly, optional);
      if (optional || definite)
        params = params->next;
      Token *stop = statement_end(key, NULL), *init = type_delimiter(params, stop, "=");
      bool initialized = init != stop;
      if ((params != init && !is(params, ":")) || (params == init && !initialized) ||
          (initialized && (declared || definite || c->origin->declaration)) ||
          (definite && (declared || c->origin->declaration)))
        return decline(c);
      /* Only the owner checks the initializer. Imports use the declared type. */
      value = params == init ? BAD : annotation(c, params->next, init);
      Type actual = BAD;
      if (initialized && params == init && (readonly || signature)) {
        Token *rhs = init->next;
        if (rhs->next != stop || (rhs->kind != STRING && rhs->kind != NUMBER && !is(rhs, "true") && !is(rhs, "false")))
          return decline(c);
        actual = expression(c, rhs, stop);
        if (!actual)
          return decline(c);
        value = readonly ? (rhs->kind == STRING ? literal_type(c, rhs, NULL) : scalar_literal(c, rhs)) : actual;
        actual = value;
      } else if (initialized && !signature) {
        Token *rhs = init->next;
        if (ir->weak_value[value] && is(rhs, "new") && is(rhs->next, "WeakMap") && is(rhs->next->next, "(") &&
            !more(rhs->next->next->child, NULL) && rhs->next->next->next == stop &&
            !lookup(c, "WeakMap", false) && !lexical_declaration(c, rhs->next))
          actual = value;
        else
          actual = ir->kinds[value] == PULSEC_TK_ARRAY && is(rhs, "[") && !more(rhs->child, NULL) && rhs->next == stop
                     ? container(c, 0, NEVER) : expression(c, rhs, stop);
        if (params == init)
          value = actual;
      }
      if (!value)
        return decline(c);
      if (initialized && !signature) {
        Type target = optional ? pair(c, value, UNDEFINED, false) : value;
        if (!target || !actual || !argument_fits(ir, init->next, actual, target))
          return decline(c);
      }
      next = after(stop);
      if (ctor && !initialized && !declared && !definite) {
        /* Consume exactly one direct assignment per field and parameter.
           No conditional or nested write proves definite initialization. */
        if (assigned >= input_count || param->kind != WORD || is(param, "this") || !is(param->next, ":") ||
            !is(write, "this") || !is(write->next, ".") || !is(write->next->next, key->text))
          return decline(c);
        Token *op = write->next->next->next;
        Type target = optional ? pair(c, value, UNDEFINED, false) : value;
        if (!target || !is(op, "=") || !is(op->next, param->text) ||
            statement_end(write, NULL) != op->next->next || !assignable(ir, inputs[assigned], target))
          return decline(c);
        assigned++;
        param = type_delimiter(param, NULL, ",")->next;
        write = after(op->next->next);
        if (next == ctor) {
          if (assigned != input_count || more(write, NULL))
            return decline(c);
          next = ctor->next->next->next;
          ctor = NULL;
        }
      } else if (base && is(parent, "Error") && !error_ctor && !initialized && !declared && !definite &&
                 more(find(next, NULL, "constructor"), NULL)) {
        Field *pending = NEW(c->scratch, Field);
        *pending = (Field){key->text, optional ? pair(c, value, UNDEFINED, false) : value, flags, uninitialized};
        uninitialized = pending;
      } else if (!initialized && !signature && !declared && !optional && !definite && !c->origin->declaration &&
          (c->project->property_init_set ? c->project->property_init : c->project->strict) &&
          !assignable(ir, UNDEFINED, value)) {
        if (!empty_ctor && more(find(first, NULL, "constructor"), NULL))
          return decline(c);
        diagnostic(c, key, 2564, NULL, format(&c->m->arena,
            "Property '%s' has no initializer and is not definitely assigned in the constructor.", key->text));
      }
      if (base && (optional || (!initialized && !declared)) && property(ir, base, key->text))
        return decline(c);
    }
    Type inherited = property(ir, base, key->text);
    if (!value || (override && !inherited))
      return decline(c);
    if (inherited) {
      if (!!returns(ir, inherited) != !!returns(ir, value) || !assignable(ir, value, inherited))
        return decline(c);
      if (!signature && !override && c->project->implicit_override)
        diagnostic(c, key, 4114, NULL, format(&c->m->arena,
            "This member must have an 'override' modifier because it overrides a member in the base class '%s'.",
            parent->text));
    }
    Field *field = NEW(c->scratch, Field);
    *field = (Field){key->text, value, flags, fields};
    fields = field;
    key = next;
  }
  if (base) {
    for (unsigned i = ir->a[base]; i < ir->a[base] + ir->b[base]; i++) {
      Field *f = fields;
      while (f && !eq(f->key, ir->key_names[i]))
        f = f->next;
      if (!f) {
        f = NEW(c->scratch, Field);
        *f = (Field){ir->key_names[i], ir->props[i], ir->prop_flags[i], fields};
        fields = f;
      }
    }
  }
  if (ctor || signatures || (uninitialized && !error_ctor))
    return decline(c);
  Type instance = fields_record(c, fields, name->text);
  if (instance && (input_count > 1 || error_ctor || (statics && !application))) {
    Type signature_id = argument && !input_count ? callable(c, instance, &argument, 1) : callable(c, instance, inputs, input_count);
    if (!signature_id)
      return decline(c);
    ir->constructor[signature_id] = true;
    ir->optional[signature_id] = optional_inputs;
    if (statics && !application)
      ir->static_fields[signature_id] = fields_record(c, statics, "static fields");
    ir->constructor_signature[instance] = signature_id;
  }
  if (instance)
    ir->constructor_arg[instance] = argument;
  return instance;
}

/* A write points back to its original declaration. Merge only the newest
   write per visible binding, never a same-named block-local declaration. */
static Binding *latest_write(Binding *list, Binding *base, Binding *variable) {
  for (; list && list != base; list = list->next)
    if (!list->refinement && list->variable == variable)
      return list;
  return NULL;
}

static void join_assignments(Context *c, Binding *left, Binding *right) {
  Binding *base = c->env;
  for (unsigned side = 0; side < 2; side++) {
    Binding *list = side ? right : left;
    for (Binding *b = list; b && b != base; b = b->next) {
      Binding *var = b->variable;
      if (!var || var == b || !var->mutable || latest_write(list, base, var) != b)
        continue;
      Binding *previous = lookup(c, b->name, false);
      if (!previous || previous->variable != var)
        continue;
      Binding *other = latest_write(side ? left : right, base, var);
      if (side && other)
        continue;
      Type value = pair(c, b->type, other ? other->type : previous->type, false);
      Binding *joined = NEW(c->scratch, Binding);
      *joined = *previous;
      joined->next = c->env;
      joined->type = value;
      joined->refinement = false;
      c->env = joined;
    }
  }
}

/* A named re-export introduces no local binding. Its source is checked
   separately. Restrict resolution to actual top-level declarations. */
static bool direct_export(Module *module, Token *name) {
  for (Token *t = module->tokens; more(t, NULL); t = t->next) {
    if (!is(t, "export"))
      continue;
    Token *kind = t->next;
    if (is(name, "default") && is(kind, "default"))
      return true;
    if (is(kind, "declare"))
      kind = kind->next;
    if (is(kind, "async") || is(kind, "abstract"))
      kind = kind->next;
    if (is(kind, "const") && is(kind->next, "enum"))
      kind = kind->next;
    if (is(kind->next, name->text) && (is(kind, "enum") || is(kind, "type") || is(kind, "interface") || is(kind, "class") ||
        is(kind, "const") || is(kind, "let") || is(kind, "function") || is(kind, "namespace")))
      return true;
  }
  return false;
}

/* Validate the entire star closure, even for names that have no consumer.
   A repeated declaration in one owner can be an overload. */
typedef struct PublicName PublicName;
struct PublicName {
  const char *name;
  Module *owner;
  PublicName *next;
};

static bool collect_stars(Context *c, Export *stars, PublicName **names, unsigned depth, unsigned *budget) {
  if (depth == 32)
    return false;
  for (Export *s = stars; s; s = s->next) {
    Module *m = s->target;
    if (!*budget || !m || m == c->origin || m->syntax_error || !m->is_module || !m->tokens)
      return false;
    (*budget)--;
    if (m->stars && !collect_stars(c, m->stars, names, depth + 1, budget))
      return false;
    for (Token *t = m->tokens; more(t, NULL); t = t->next) {
      if (!is(t, "export"))
        continue;
      Token *kind = t->next;
      if (is(kind, "*") && is(kind->next, "from"))
        continue;
      if (is(kind, "declare"))
        kind = kind->next;
      if (is(kind, "async") || is(kind, "abstract"))
        kind = kind->next;
      if (is(kind, "const") && is(kind->next, "enum"))
        kind = kind->next;
      Token *name = kind->next;
      if (name->kind != WORD || !direct_export(m, name))
        return false;
      if (is(kind, "const") || is(kind, "let") || is(kind, "var")) {
        Token *stop = statement_end(kind, NULL);
        if (more(type_delimiter(name, stop, ","), stop))
          return false;
      }
      PublicName **bucket = &names[type_bucket(name->text)];
      PublicName *prior = *bucket;
      while (prior && !eq(prior->name, name->text))
        prior = prior->next;
      if (prior) {
        if (prior->owner != m || depth)
          return false;
        continue;
      }
      PublicName *entry = NEW(c->scratch, PublicName);
      *entry = (PublicName){name->text, m, *bucket};
      *bucket = entry;
    }
  }
  return true;
}

static bool distinct_stars(Context *c, Export *stars) {
  PublicName *names[TYPE_BUCKETS] = {0};
  unsigned budget = 1024;
  return collect_stars(c, stars, names, 0, &budget);
}

static void check_reexport(Context *c, Token *name, bool explicit_type) {
  if (!explicit_type && (c->project->verbatim || c->project->isolated))
    diagnostic(c, name, 1205, NULL, format(&c->m->arena,
        "Re-exporting a type when '%s' is enabled requires using 'export type'.",
        c->project->verbatim ? "verbatimModuleSyntax" : "isolatedModules"));
}

static bool reexports(Context *c, Token *list, Token *stop, Binding **names, bool type_list) {
  if (list->next == stop && more(list->child, NULL)) {
    Context published = *c;
    published.env = *names;
    published.scope = NULL;
    for (Token *n = list->child; more(n, NULL);) {
      bool inline_type = is(n, "type") && n->next->kind == WORD && !is(n->next, "as");
      if (inline_type) {
        if (type_list)
          return false;
        n = n->next;
      }
      Binding *ns = lookup(c, n->text, false);
      Binding *type = lookup(c, n->text, true);
      if (ns)
        ns->read = true;
      if (type)
        type->read = true;
      if (!ns && type && type->type_only_value && !type_list && !inline_type)
        return false;
      if (!ns && type)
        check_reexport(c, n, type_list || inline_type);
      Token *alias = is(n->next, "as") ? n->next->next : n;
      bool available = ns ? ns->namespace_import || (ns->type && !ns->mutable && !type_list && !inline_type) : type != NULL;
      if (!available || alias->kind != WORD || direct_export(c->origin, alias) ||
          (more(alias->next, NULL) && !is(alias->next, ",")))
        return false;
      bind(&published, alias, BAD, false, false);
      n = alias->next->next;
    }
    *names = published.env;
    return true;
  }
  Token *path = list->next->next;
  if (!is(list->next, "from") || path->kind != STRING || path->next != stop)
    return false;
  Edge *e = c->origin->edges;
  while (e && (!e->reexport || strlen(e->spec) + 2 != strlen(path->text) ||
               strncmp(path->text + 1, e->spec, strlen(e->spec))))
    e = e->next;
  if (!e || !e->target || e->target == c->origin || e->target->syntax_error)
    return false;
  Context published = *c;
  published.env = *names;
  published.scope = NULL;
  for (Token *n = list->child; more(n, NULL);) {
    bool inline_type = is(n, "type") && n->next->kind == WORD && !is(n->next, "as");
    if (inline_type) {
      if (type_list)
        return false;
      n = n->next;
    }
    Token *source = n;
    Module *owner = check_source(c, e->target, &source, type_list || inline_type);
    if (!owner)
      return false;
    if ((c->project->verbatim || c->project->isolated) && type_only_export(owner, source))
      check_reexport(c, n, type_list || inline_type);
    Token *alias = is(n->next, "as") ? n->next->next : n;
    bool local = false;
    if (source != n && !type_list && !inline_type)
      for (Token *d = owner->tokens; more(d, NULL); d = d->next)
        if ((is(d, "const") || is(d, "function") || is(d, "class")) && d->next == source)
          local = true;
    if (n->kind != WORD || alias->kind != WORD || (!local && !direct_export(owner, source)) ||
        direct_export(c->origin, alias) || (more(alias->next, NULL) && !is(alias->next, ",")))
      return false;
    bind(&published, alias, BAD, false, false);
    n = alias->next->next;
  }
  *names = published.env;
  return true;
}

/* A property declared unknown can be initialized with a fresh collection.
   Reject a second direct or computed write, including in a branch or a
   closure. Do not infer the element type from the empty initializer. */
static bool stable_receiver(Token *t, Token *end, Token *name, Token *field, unsigned *budget) {
  for (; more(t, end); t = t->next) {
    if (!*budget)
      return false;
    (*budget)--;
    if (is(t, name->text)) {
      Token *next = t->next;
      if (is(next, "["))
        return false;
      if (is(next, ".") && is(next->next, field->text))
        next = next->next->next;
      if (assignment_operator(next) || is(next, "++") || is(next, "--") || is(next, "!"))
        return false;
    }
    if (t->child && !stable_receiver(t->child, NULL, name, field, budget))
      return false;
    if (t->parts)
      return false;
  }
  return true;
}

/* A record literal rules out primitives and arrays. Keep the declared
   record type so its methods cannot be replaced by initializer types. */
static bool select_record(IR *ir, Type type, Type *selected, unsigned depth) {
  if (flow_branch_depth_exhausted(depth, ++ir->visits, ir->visit_limit))
    return false;
  if (ir->kinds[type] == PULSEC_TK_UNION)
    return select_record(ir, ir->elements[ir->a[type]], selected, depth + 1) &&
           select_record(ir, ir->elements[ir->a[type] + 1], selected, depth + 1);
  if (type == UNDEFINED || type == NULL_TYPE || type == BOOLEAN || array_type(ir, type))
    return true;
  if (*selected || !type)
    return false;
  *selected = type;
  return true;
}

static void fresh_collection(Context *c, Token *name, Token *stop, Token *end) {
  Token *field = name->next->next, *value = field->next->next;
  /* A fresh literal can select a record from a union. Limit this fact
     to one exact read after a side-effect-free guard, before any writes. */
  if (is(value, "{") && value->next == stop && is(stop, ";") && is(stop->next, "if") &&
      is(stop->next->next, "(") && stop->next->next->child->kind == WORD &&
      !more(stop->next->next->child->next, NULL)) {
    Token *read = stop->next->next->next, *key = value->child;
    Binding *base = lookup(c, name->text, false);
    if (base && base->type && is(read, name->text) && is(read->next, ".") && is(read->next->next, field->text) &&
        key->kind == WORD && !is(key, "__proto__") && is(key->next, ":") &&
        key->next->next->kind == WORD && !more(key->next->next->next, NULL)) {
      Binding *item = lookup(c, key->next->next->text, false);
      Type declared = projected_member(c, base->type, field, 0), selected = BAD;
      if (item && array_type(c->ir, item->type) && c->ir->kinds[declared] == PULSEC_TK_UNION &&
          select_record(c->ir, declared, &selected, 0) && selected &&
          array_type(c->ir, without_undefined(c->ir, projected_member(c, selected, key, 0)))) {
        c->fresh_value = selected;
        c->fresh_read = read->next;
      }
    }
    return;
  }
  bool array = is(value, "[") && !more(value->child, NULL) && value->next == stop;
  if (!array && !(is(value, "new") && (is(value->next, "Set") || is(value->next, "Map")) &&
                  is(value->next->next, "(") && !more(value->next->next->child, NULL) &&
                  value->next->next->next == stop && !lookup(c, value->next->text, false) &&
                  !lexical_declaration(c, value->next)))
    return;
  Binding *base = lookup(c, name->text, false);
  if (!base || projected_member(c, base->type, field, 0) != UNKNOWN)
    return;
  unsigned budget = 4096;
  if (!stable_receiver(stop, end, name, field, &budget))
    return;
  Type collection = expression(c, value, stop);
  if (!collection)
    return;
  Refinement *r = NEW(c->scratch, Refinement);
  *r = (Refinement){base, field->text, collection, c->collections};
  c->collections = r;
}

/* A single loop write followed immediately by Promise.all can determine
   the awaited element without modeling arbitrary evolving array types. */
static void indexed_batch(Context *loop, Token *statement, Token *index, Token *end) {
  Token *header = statement->next, *body = header->next, *name = body->child;
  if (name->kind != WORD || is(name, index->text) || !is(name->next, "[") ||
      !is(name->next->child, index->text) || more(name->next->child->next, NULL) ||
      !is(name->next->next, "=") || mentions(header->child, NULL, name))
    return;
  Binding *list = lookup(loop, name->text, false);
  if (!list || !list->declaration || list->declaration->next->next->next->next != statement)
    return;
  Token *rhs = name->next->next->next, *stop = statement_end(rhs, NULL);
  if (more(after(stop), NULL) || mentions(rhs, stop, name))
    return;
  Token *consumer = body->next;
  if (!is(consumer, "const") || consumer->next->kind != WORD || !is(consumer->next->next, "="))
    return;
  Token *await = consumer->next->next->next, *call = await->next;
  if (!is(await, "await") || !is(call, "Promise") || !is(call->next, ".") || !is(call->next->next, "all"))
    return;
  Token *args = call->next->next->next;
  if (!is(args, "(") || !is(args->child, name->text) || more(args->child->next, NULL) ||
      !is(args->next, ";") || mentions(args->next, end, name))
    return;
  Type item = expression(loop, rhs, stop);
  if (item)
    list->type = container(loop, 0, item);
}

/* Definite assignment for a straight-line initializer with nested
   fallback expressions. Each path writes the same local exactly once. */
static Type assigned_value(Context *c, Token *local, Token *t, Token *end, unsigned depth) {
  if (depth >= 24 || !more(t, end))
    return BAD;
  if (is(t, "try") && is(t->next, "{") && is(t->next->next, "catch")) {
    Token *arg = t->next->next->next;
    Token *handler = is(arg, "(") ? arg->next : arg;
    if (!is(handler, "{") || more(handler->next, end))
      return BAD;
    Context caught = *c;
    if (is(arg, "(")) {
      Token *ex = arg->child;
      if (ex->kind != WORD || more(ex->next, NULL) || is(ex, local->text))
        return BAD;
      caught.scope = c->env;
      bind(&caught, ex, c->project->catch_any ? ANY : UNKNOWN, false, false);
    }
    Type normal = assigned_value(c, local, t->next->child, NULL, depth + 1);
    Type fallback = assigned_value(&caught, local, handler->child, NULL, depth + 1);
    return pair(c, normal, fallback, false);
  }
  if (!is(t, local->text) || !is(t->next, "=") || mentions(t->next->next, end, local))
    return BAD;
  Token *stop = statement_end(t, end);
  if (more(stop, end) && (!is(stop, ";") || more(stop->next, end)))
    return BAD;
  return expression(c, t->next->next, stop);
}

static bool dom_error_constructor(Context *c, Token *name) {
  Token *base = name->next->next, *member = base->next->child;
  Binding *ctor = lookup(c, base->text, false);
  if (!ctor || !tagged(c->ir, ctor->type, DOM_EXCEPTION_CTOR) || ctor->mutable || ctor->type_only_value ||
      merged_record(module_symbol(c->origin, name)) || !is(member, "constructor") ||
      !is(member->next, "(") || !is(member->next->next, "{") || more(member->next->next->next, NULL))
    return false;
  Token *param = member->next->child, *call = member->next->next->child;
  if (param->kind != WORD || is(param, "this") || !is(param->next, "=") ||
      param->next->next->kind != STRING || more(param->next->next->next, NULL) ||
      !is(call, "super") || !is(call->next, "(") || more(after(call->next->next), NULL))
    return false;
  Context local = *c;
  local.scope = c->env;
  ctor->read = true;
  return bind(&local, param, STR, false, false) && is(call->next->child, param->text) &&
         !more(call->next->child->next, NULL) && expression(&local, call->next->child, NULL) == STR;
}

static bool special_error_body(Token *first) {
  return is(first, "constructor") && is(first->next, "(") &&
         (is(first->next->child, "public") || (is(first->next->next, "{") && is(first->next->next->child, "let")));
}

static bool error_constructor(Context *c, Token *name, Token *body) {
  Token *member = body->child, *params = member->next, *block = params->next;
  Token *base = name->next->next;
  if (!is(member, "constructor") || !is(params, "(") || !is(block, "{") || more(block->next, NULL) ||
      type_owner(c->origin, base) || lexical_declaration(c, base) || lookup(c, "Error", false))
    return false;
  Token *param = params->child;
  if (is(param, "public")) {
    if (c->project->erasable)
      diagnostic(c, param, 1294, NULL, "This syntax is not allowed when 'erasableSyntaxOnly' is enabled.");
    param = param->next;
  }
  if (param->kind != WORD || !is(param->next, ":") || more(param->next->next->next, NULL) ||
      (!is(param->next->next, "unknown") && !is(param->next->next, "string")) ||
      is(param, "name") || is(param, "message") || is(param, "stack") || is(param, "constructor"))
    return false;
  Context local = *c;
  local.scope = c->env;
  local.block = block->child;
  local.parent = c;
  bind(&local, param, annotation(c, param->next->next, NULL), false, false);
  Token *call = block->child;
  if (is(call, "let") && call->next->kind == WORD && is(call->next->next, ";")) {
    Token *variable = call->next, *init = variable->next->next;
    call = find(init, NULL, "super");
    Type value = assigned_value(&local, variable, init, call, 0);
    if (!value)
      return false;
    bind(&local, variable, value, false, true);
  }
  if (!is(call, "super") || !is(call->next, "(") || more(after(call->next->next), NULL))
    return false;
  Type arg = expression(&local, call->next->child, NULL);
  return arg && assignable(c->ir, arg, STR);
}
