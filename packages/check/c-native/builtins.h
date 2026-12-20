/* Private library signatures for the expression lowerer. Callers resolve
   lexical bindings before consulting these tables. */
static bool arguments(Context *c, Token *args, Type *values, unsigned *count, unsigned capacity) {
  *count = 0;
  for (Token *t = args->child; more(t, NULL);) {
    if (*count >= capacity)
      return false;
    Token *comma = find(t, NULL, ",");
    Type v = expression(c, t, comma);
    if (!v)
      return false;
    values[(*count)++] = v;
    t = comma->next;
  }
  return true;
}

/* The standard single numeric length overload returns any[]. */
static Type array_length_call(Context *c, Token *name, Token *args) {
  Type arg[1];
  unsigned count;
  if (lexical_declaration(c, name) || type_owner(c->origin, name) ||
      !arguments(c, args, arg, &count, 1) || count != 1 || arg[0] != NUMBER_TYPE)
    return decline(c);
  return container(c, 0, ANY);
}

static Type construct(Context *c, Token *name, Token *args) {
  Type v[7] = {0};
  unsigned n;
  if (!arguments(c, args, v, &n, 7))
    return unmodeled(c);
  if (is(name, "Date")) {
    if (!n || (n == 1 && (v[0] == STR || v[0] == DATE)))
      return DATE;
    for (unsigned i = 0; i < n; i++)
      if (v[i] != NUMBER_TYPE)
        return unmodeled(c);
    return DATE;
  }
  if (is(name, "RegExp") && n >= 1 && n <= 2 && (v[0] == STR || v[0] == REGEXP) && (n == 1 || v[1] == STR))
    return REGEXP;
  if (is(name, "Uint8Array") && (n == 0 || (n == 1 && (v[0] == NUMBER_TYPE || v[0] == BYTES ||
      (c->ir->kinds[v[0]] == PULSEC_TK_ARRAY && c->ir->a[v[0]] == NUMBER_TYPE)))))
    return BYTES;
  return unmodeled(c);
}

static bool is_readonly_flag(uint8_t flags)
  _ensures(return == ((flags & PULSEC_FLAG_READONLY) != 0))
{
  return (flags & PULSEC_FLAG_READONLY) != 0;
}

static bool is_number_array_kind(uint8_t kind, Type elem)
  _ensures(return == (kind == PULSEC_TK_ARRAY && elem == NUMBER_TYPE))
{
  return kind == PULSEC_TK_ARRAY && elem == NUMBER_TYPE;
}

static bool is_pair_tuple_kind(uint8_t kind, uint32_t arity)
  _ensures(return == (kind == PULSEC_TK_TUPLE && arity == 2u))
{
  return kind == PULSEC_TK_TUPLE && arity == 2u;
}

static bool is_typed_array_arg_compatible(Type arg, uint8_t arg_kind, Type arg_elem)
  _ensures(return == (arg == BYTES || (arg_kind == PULSEC_TK_ARRAY && arg_elem == NUMBER_TYPE)))
{
  return arg == BYTES || is_number_array_kind(arg_kind, arg_elem);
}

static Type math_call(Context *c, Token *key, Token *args) {
  bool variadic = is(key, "max") || is(key, "min") || is(key, "hypot");
  bool unary = is(key, "abs") || is(key, "floor") || is(key, "ceil") || is(key, "round") ||
               is(key, "trunc") || is(key, "sqrt") || is(key, "sign") || is(key, "log") || is(key, "exp");
  bool binary = is(key, "pow") || is(key, "imul") || is(key, "atan2");
  Type v[32];
  unsigned n;
  if (!arguments(c, args, v, &n, 32) ||
      !(variadic || (unary && n == 1) || (binary && n == 2) || (is(key, "random") && !n)))
    return unmodeled(c);
  for (unsigned i = 0; i < n; i++)
    if (v[i] != NUMBER_TYPE && (c->project->lint || c->ir->kinds[v[i]] != PULSEC_TK_TYPE_PARAM ||
                                !assignable(c->ir, v[i], NUMBER_TYPE)))
      return unmodeled(c);
  return NUMBER_TYPE;
}

/* Structural subtyping alone cannot check excess properties on fresh
   object arguments, including records nested in arrays. */
static bool collection_argument(IR *ir, Type arg, Type item) {
  return arg == item || (arg <= UNKNOWN && assignable(ir, arg, item));
}

static Type builtin_method(Context *c, Type self, Token *key, Token *args) {
  if (!c->project->lint && c->ir->kinds[self] == PULSEC_TK_ARRAY && (is(key, "sort") || is(key, "reduce")) &&
      is(args->child, "(") && is(args->child->next, "=>")) {
    IR *ir = c->ir;
    bool sort = is(key, "sort");
    if ((sort && is_readonly_flag(ir->flags[self])) || more(find(args->child, NULL, ","), NULL))
      return decline(c);
    Type inputs[] = {ir->a[self], ir->a[self]};
    Context callback = *c;
    callback.arrow_site = args->child;
    callback.arrow_type = callable(c, sort ? NUMBER_TYPE : ir->a[self], inputs, 2);
    Type fn = expression(&callback, args->child, NULL);
    if (!returns(ir, fn) || ir->rest[fn] || ir->optional[fn] || ir->b[fn] != 2 ||
        !assignable(ir, fn, callback.arrow_type))
      return decline(c);
    return sort ? self : ir->a[self];
  }
  if (!c->project->lint && c->ir->kinds[self] == PULSEC_TK_ARRAY &&
      (is(key, "map") || is(key, "some") || is(key, "every")) && is(args->child->next, "=>")) {
    Token *param = args->child, *body = param->next->next;
    Token *stop = NULL;
    if (is(body, "{")) {
      Token *ret = body->child;
      if (more(body->next, NULL) || !is(ret, "return") || ret->next->line != ret->line)
        return decline(c);
      stop = statement_end(ret, NULL);
      if (!is(stop, ";") || more(stop->next, NULL))
        return decline(c);
      body = ret->next;
    }
    Token *index = NULL;
    if (is(key, "map") && c->ir->a[self] != UNKNOWN && c->ir->a[self] != ANY &&
        is(param, "(") && is(param->child->next, ",") &&
        param->child->next->next->kind == WORD && !more(param->child->next->next->next, NULL)) {
      index = param->child->next->next;
      if (is(index, "this") || is(index, param->child->text))
        return decline(c);
      param = param->child;
    } else if (is(param, "(") && !more(param->child->next, NULL))
      param = param->child;
    if (param->kind != WORD || is(param, "this") || more(find(body, stop, ","), stop))
      return decline(c);
    Context callback = *c;
    callback.scope = c->env;
    callback.in_function = true;
    callback.async = callback.generator = false;
    callback.context_object = callback.return_call = NULL;
    Binding *arg = bind(&callback, param, c->ir->a[self], false, false);
    if (!arg)
      return decline(c);
    track_usage(&callback, arg, param, true);
    if (index) {
      Binding *position = bind(&callback, index, NUMBER_TYPE, false, false);
      if (!position)
        return decline(c);
      track_usage(&callback, position, index, true);
    }
    Type result = expression(&callback, body, stop);
    if (!result)
      return decline(c);
    return is(key, "map") ? container(c, 0, result) : BOOLEAN;
  }
  if (!c->project->lint && c->ir->kinds[self] == PULSEC_TK_ARRAY &&
      (!is(args->child->next, "=>") || (is(key, "findIndex") && is(args->child, "("))) &&
      (is(key, "map") || is(key, "filter") || is(key, "some") || is(key, "every") || is(key, "find") ||
       is(key, "findIndex") || is(key, "forEach"))) {
    IR *ir = c->ir;
    Type slots[] = {ir->a[self], NUMBER_TYPE, self};
    Context callback = *c;
    if (is(args->child->next, "=>")) {
      if (more(find(args->child, NULL, ","), NULL))
        return decline(c);
      callback.arrow_site = args->child;
      callback.arrow_type = callable(c, UNKNOWN, slots, 3);
    }
    Type fn = expression(&callback, args->child, NULL);
    if (!returns(ir, fn) || ir->constructor[fn] || ir->generic[fn] || ir->slots[fn] || ir->overload[fn] ||
        ir->rest[fn] || ir->optional[fn] || ir->narrowed[fn] || ir->b[fn] > 3)
      return decline(c);
    for (unsigned i = 0; i < ir->b[fn]; i++) {
      Type expected = ir->elements[ir->a[fn] + i];
      if ((i == 2 && !(ir->flags[expected] & PULSEC_FLAG_READONLY) && (ir->flags[self] & PULSEC_FLAG_READONLY)) ||
          !assignable(ir, slots[i], expected))
        return decline(c);
    }
    if (is(key, "findIndex"))
      return NUMBER_TYPE;
    if (is(key, "forEach"))
      return VOID;
    if (is(key, "map"))
      return container(c, 0, returns(ir, fn));
    if (is(key, "filter"))
      return container(c, 0, slots[0]);
    if (is(key, "find"))
      return pair(c, slots[0], UNDEFINED, false);
    return BOOLEAN;
  }
  if (!c->project->lint && c->ir->kinds[self] == PULSEC_TK_ARRAY && is(key, "filter")) {
    Token *param = args->child, *body = param->next->next;
    if (param->kind != WORD || !is(param->next, "=>") || more(find(body, NULL, ","), NULL))
      return decline(c);
    if (is(body, "{")) {
      Token *ret = body->child, *stop = statement_end(ret, NULL);
      if (more(body->next, NULL) || !is(ret, "return") || ret->next->line != ret->line ||
          !is(stop, ";") || more(stop->next, NULL))
        return decline(c);
      Token *value = ret->next, *receiver = is(value, "!") ? value->next : value;
      Token *method = receiver->next->next;
      if (receiver->kind != WORD || !is(receiver->next, ".") || !is(method->next, "(") ||
          method->next->next != stop || (!is(method, "every") && !is(method, "some") && !is(method, "has")))
        return decline(c);
      Context callback = *c;
      callback.scope = c->env;
      callback.in_function = true;
      callback.async = callback.generator = false;
      callback.context_object = callback.return_call = NULL;
      Binding *arg = bind(&callback, param, c->ir->a[self], false, false);
      track_usage(&callback, arg, param, true);
      if (!arg || expression(&callback, value, stop) != BOOLEAN)
        return decline(c);
      return container(c, 0, c->ir->a[self]);
    }
    /* General filter callbacks can infer a type predicate. Membership
       tests on a Set always yield a plain boolean. */
    Token *receiver = is(body, "!") ? body->next : body;
    Binding *set = lookup(c, receiver->text, false);
    Token *call = receiver->next->next->next;
    if (!set || !tagged(c->ir, set->type, SET) || is(receiver, param->text) || !is(receiver->next, ".") ||
        !is(receiver->next->next, "has") || !is(call, "(") || more(call->next, NULL))
      return decline(c);
    Context callback = *c;
    callback.scope = c->env;
    callback.async = false;
    Type item = c->ir->a[self];
    Binding *arg = bind(&callback, param, item, false, false);
    track_usage(&callback, arg, param, true);
    if (expression(&callback, body, NULL) != BOOLEAN)
      return decline(c);
    return container(c, 0, item);
  }
  if (!c->project->lint && self == STR && is(key, "replace")) {
    Token *comma = find(args->child, NULL, ","), *param = comma->next;
    if (is(comma, ",") && param->kind == WORD && is(param->next, "=>")) {
      Type pattern = expression(c, args->child, comma);
      if ((pattern != STR && pattern != REGEXP) || is(param->next->next, "{") ||
          more(find(param->next->next, NULL, ","), NULL))
        return decline(c);
      Context callback = *c;
      callback.scope = c->env;
      callback.async = false;
      Binding *arg = bind(&callback, param, STR, false, false);
      track_usage(&callback, arg, param, true);
      return expression(&callback, param->next->next, NULL) == STR ? STR : decline(c);
    }
  }
  Type v[3] = {0};
  unsigned n;
  if (!arguments(c, args, v, &n, 3))
    return unmodeled(c);
  if (tagged(c->ir, self, SET) || tagged(c->ir, self, MAP)) {
    IR *ir = c->ir;
    Type item = (Type)ir->masks[self], index = item;
    bool map = tagged(ir, self, MAP);
    if (map) {
      if (!is_pair_tuple_kind(ir->kinds[item], ir->b[item]))
        return decline(c);
      index = ir->elements[ir->a[item]];
      item = ir->elements[ir->a[item] + 1];
    }
    if (!n && (is(key, "values") || is(key, "keys")))
      return make(c, PULSEC_TK_NOMINAL, "Iterable", ITERABLE, PULSEC_INVALID_ID, is(key, "keys") ? index : item);
    if (!n && is(key, "clear"))
      return VOID;
    if (!n || !collection_argument(ir, v[0], index))
      return decline(c);
    if (n == 1 && (is(key, "has") || is(key, "delete")))
      return BOOLEAN;
    if (map && n == 1 && is(key, "get"))
      return pair(c, item, UNDEFINED, false);
    if ((!map && n == 1 && is(key, "add")) ||
        (map && n == 2 && is(key, "set") && collection_argument(ir, v[1], item)))
      return self;
    return decline(c);
  }
  if (c->ir->kinds[self] == PULSEC_TK_ARRAY) {
    Type item = c->ir->a[self];
    if (!c->project->lint && is(key, "reverse") && !n && !is_readonly_flag(c->ir->flags[self]))
      return self;
    if (is(key, "concat") && n == 1 && c->ir->kinds[v[0]] == PULSEC_TK_ARRAY && c->ir->a[v[0]] == item)
      return container(c, 0, item);
    if (is(key, "push") && !is_readonly_flag(c->ir->flags[self])) {
      for (unsigned i = 0; i < n; i++)
        if (!collection_argument(c->ir, v[i], item))
          return decline(c);
      return NUMBER_TYPE;
    }
    if (is(key, "slice") && n <= 2 && (!n || v[0] == NUMBER_TYPE) && (n < 2 || v[1] == NUMBER_TYPE))
      return container(c, 0, item);
    if ((is(key, "indexOf") || is(key, "lastIndexOf")) && (n == 1 || (n == 2 && v[1] == NUMBER_TYPE)) &&
        collection_argument(c->ir, v[0], item))
      return NUMBER_TYPE;
    if (is(key, "includes") && n == 1 && collection_argument(c->ir, v[0], item))
      return BOOLEAN;
    if (is(key, "join") && (!n || (n == 1 && v[0] == STR)))
      return STR;
    return decline(c);
  }
  if (self == DATE && is(key, "setUTCFullYear") && n >= 1 && n <= 3) {
    if (!c->project->lint)
      for (unsigned i = 0; i < n; i++)
        if (v[i] != NUMBER_TYPE)
          return unmodeled(c);
    return NUMBER_TYPE;
  }
  if (self == DATE && !n) {
    if (is(key, "getTime") || is(key, "getUTCFullYear") || is(key, "valueOf") || is(key, "getFullYear") ||
        is(key, "getMonth") || is(key, "getDate") || is(key, "getDay") || is(key, "getUTCMilliseconds"))
      return NUMBER_TYPE;
    if (is(key, "toISOString") || is(key, "toUTCString") || is(key, "toString"))
      return STR;
  }
  if (self == REGEXP && n == 1 && v[0] == STR && is(key, "test"))
    return BOOLEAN;
  if (self == BYTES) {
    if (is(key, "set") && (n == 1 || (n == 2 && v[1] == NUMBER_TYPE)) &&
        is_typed_array_arg_compatible(v[0], c->ir->kinds[v[0]], c->ir->a[v[0]]))
      return VOID;
    for (unsigned i = 0; i < n; i++)
      if (v[i] != NUMBER_TYPE)
        return unmodeled(c);
    if (((is(key, "slice") || is(key, "subarray")) && n <= 2) || (is(key, "fill") && n >= 1))
      return BYTES;
  }
  if (self == STR || c->ir->literals[self]) {
    if (!c->project->lint) {
      if (self == STR && is(key, "normalize") && (!n || (n == 1 && assignable(c->ir, v[0], pair(c, STR, UNDEFINED, false)))))
        return STR;
      if (is(key, "substring") && (n == 1 || (n == 2 && v[1] == NUMBER_TYPE)) && v[0] == NUMBER_TYPE)
        return STR;
      if (is(key, "charAt") && n == 1 && v[0] == NUMBER_TYPE)
        return STR;
      if (is(key, "replace") && n == 2 && (v[0] == STR || v[0] == REGEXP) && v[1] == STR)
        return STR;
    }
    if (!c->project->lint && !n && (is(key, "trimStart") || is(key, "trimEnd")))
      return STR;
    if (!n && (is(key, "toLowerCase") || is(key, "toUpperCase") || is(key, "trim") || is(key, "toString")))
      return STR;
    if (n <= 2 && (n < 2 || v[1] == NUMBER_TYPE)) {
      if ((v[0] == STR || (c->project->lint && v[0] == REGEXP)) && is(key, "split"))
        return container(c, 0, STR);
      if (v[0] == STR && (is(key, "indexOf") || is(key, "lastIndexOf")))
        return NUMBER_TYPE;
      if (v[0] == STR && (is(key, "includes") || is(key, "startsWith") || is(key, "endsWith")))
        return BOOLEAN;
      if ((!n || v[0] == NUMBER_TYPE) && is(key, "slice"))
        return STR;
      if (n == 1 && v[0] == NUMBER_TYPE && is(key, "charCodeAt"))
        return NUMBER_TYPE;
    }
  }
  return unmodeled(c);
}

static Type object_builtin(Context *c, Token *name, Token **rest, Token *end) {
  Token *member = name->next->next;
  if (is(member, "getPrototypeOf") && is(member->next, "(")) {
    Token *args = member->next;
    Type value = expression(c, args->child, NULL);
    *rest = args->next;
    return value && value != VOID ? ANY : unmodeled(c);
  }
  if (!is(member, "prototype"))
    return unmodeled(c);
  Token *dot = member->next;
  *rest = dot;
  if (!more(dot, end) || !is(dot, "."))
    return c->project->lint ? OBJECT : make(c, PULSEC_TK_NOMINAL, "Object.prototype", OBJECT_PROTOTYPE, PULSEC_INVALID_ID, 0);
  Token *fn = dot->next, *call = fn->next->next;
  if (!is(fn, "toString") || !is(fn->next, ".") || !is(call, "call") || !is(call->next, "("))
    return unmodeled(c);
  Token *args = call->next;
  *rest = args->next;
  return expression(c, args->child, NULL) ? STR : unmodeled(c);
}

/* The DOM insertion methods preserve the argument type. In particular
   their return cannot be certified from the receiver alone. */
static Type platform_member(Context *c, Type self, Token *key, Token **rest) {
  Token *args = *rest;
  if (self == DOM_DOCUMENT && (is(key, "head") || is(key, "body")))
    return DOM_ELEMENT;
  if (self == DOM_ELEMENT && is(key, "form"))
    return DOM_ELEMENT;
  if (!is(args, "("))
    return BAD;
  *rest = args->next;
  if (self == DOM_DOCUMENT && is(key, "createElement"))
    return DOM_ELEMENT;
  if (self == DOM_ELEMENT && (is(key, "setAttribute") || is(key, "removeAttribute") || is(key, "remove")))
    return VOID;
  if (self == DOM_ELEMENT || self == DOM_FRAGMENT) {
    if (is(key, "replaceChildren"))
      return VOID;
    if (is(key, "insertBefore") || is(key, "appendChild"))
      return expression(c, args->child, find(args->child, NULL, ","));
  }
  if (self == DOM_ELEMENT || self == DOM_FRAGMENT || self == EVENT_SOURCE || self == DOM_DOCUMENT) {
    if (is(key, "addEventListener") || is(key, "removeEventListener") || is(key, "postMessage"))
      return VOID;
    if (is(key, "dispatchEvent"))
      return BOOLEAN;
  }
  if (self == EVENT_SOURCE && is(key, "close"))
    return VOID;
  if (self == DOM_EVENT && is(key, "preventDefault"))
    return VOID;
  if (self == DOM_SHEET && is(key, "insertRule"))
    return NUMBER_TYPE;
  if (self == CACHE_STORAGE && is(key, "open"))
    return container(c, PROMISE, WEB_CACHE);
  if ((self == WEB_CACHE && is(key, "put")) || (self == READ_STREAM && is(key, "pipeTo")) ||
      ((self == READ_STREAM || self == STREAM_READER) && is(key, "cancel")) ||
      ((self == WRITE_STREAM || self == STREAM_WRITER) && (is(key, "close") || is(key, "abort"))) ||
      (self == STREAM_WRITER && is(key, "write")))
    return container(c, PROMISE, VOID);
  if (self == READ_STREAM && is(key, "pipeThrough") && is(args->child, "new")) {
    Token *ctor = args->child->next, *call = ctor->next;
    if (is(ctor, "TransformStream") && is(call, "<"))
      call = type_delimiter(call->next, NULL, ">")->next;
    if ((is(ctor, "TransformStream") || is(ctor, "TextDecoderStream") || is(ctor, "TextEncoderStream")) &&
        !lookup(c, ctor->text, false) && !type_owner(c->origin, ctor) && !lexical_declaration(c, ctor) &&
        is(call, "(") && (!more(call->next, NULL) || is(call->next, ",")))
      return READ_STREAM;
    return BAD;
  }
  if (self == READ_STREAM && is(key, "getReader") && !more(args->child, NULL))
    return STREAM_READER;
  if (self == WRITE_STREAM && is(key, "getWriter"))
    return STREAM_WRITER;
  if ((self == STREAM_READER || self == STREAM_WRITER) && is(key, "releaseLock"))
    return VOID;
  return BAD;
}

/* The type of these library methods is independent of argument inference.
   Check validates the supported overloads separately from typed lint. */
static Type web_member(Context *c, Type self, Token *key, Token **rest) {
  Token *args = *rest;
  bool lint = c->project->lint;
  if (self == CRYPTO && is(key, "subtle"))
    return SUBTLE;
  if (self == CRYPTO_KEY && is(key, "extractable"))
    return BOOLEAN;
  if (self == ABORT_CONTROLLER && is(key, "signal"))
    return ABORT_SIGNAL;
  if (self == ABORT_SIGNAL && is(key, "aborted"))
    return BOOLEAN;
  if (self == RESPONSE || self == REQUEST) {
    if (lint && is(key, "body"))
      return READ_STREAM;
    if (is(key, "headers"))
      return HEADERS;
    if (is(key, "url"))
      return STR;
    if (self == RESPONSE && is(key, "status"))
      return NUMBER_TYPE;
    if (self == RESPONSE && is(key, "ok"))
      return BOOLEAN;
    if (self == REQUEST && is(key, "signal"))
      return ABORT_SIGNAL;
  }
  if (!is(args, "("))
    return unmodeled(c);
  *rest = args->next;
  Type v[4] = {0};
  unsigned n = 0;
  if (!lint && !arguments(c, args, v, &n, 4))
    return decline(c);
  if (self == TEXT_ENCODER && is(key, "encode") && (lint || !n || (n == 1 && v[0] == STR)))
    return BYTES;
  if (self == TEXT_DECODER && is(key, "decode") &&
      (lint || !n || (n == 1 && (v[0] == BYTES || v[0] == BUFFER_TYPE))))
    return STR;
  if (self == ABORT_CONTROLLER && is(key, "abort") && (lint || n <= 1))
    return VOID;
  if (self == ABORT_SIGNAL && is(key, "throwIfAborted") && (lint || !n))
    return VOID;
  if (lint && self == ABORT_SIGNAL && (is(key, "addEventListener") || is(key, "removeEventListener")))
    return VOID;
  if (lint && self == CRYPTO && is(key, "getRandomValues"))
    return expression(c, args->child, find(args->child, NULL, ","));
  if (self == SUBTLE) {
    if (is(key, "digest") && (lint || (n == 2 && v[0] == STR && (v[1] == BYTES || v[1] == BUFFER_TYPE))))
      return container(c, PROMISE, BUFFER_TYPE);
    if (lint && (is(key, "encrypt") || is(key, "decrypt") || is(key, "sign") || is(key, "deriveBits") ||
                 is(key, "wrapKey")))
      return container(c, PROMISE, BUFFER_TYPE);
    if (lint && (is(key, "deriveKey") || is(key, "importKey") || is(key, "unwrapKey")))
      return container(c, PROMISE, CRYPTO_KEY);
    if (lint && is(key, "verify"))
      return container(c, PROMISE, BOOLEAN);
    if (lint && (is(key, "exportKey") || is(key, "generateKey")))
      return container(c, PROMISE, UNKNOWN);
  }
  if ((self == RESPONSE || self == REQUEST) && (lint || !n)) {
    if (is(key, "text") || is(key, "json") || is(key, "arrayBuffer") || is(key, "bytes"))
      return container(c, PROMISE, is(key, "text") ? STR : is(key, "json") ? ANY :
                       is(key, "bytes") ? BYTES : BUFFER_TYPE);
    if (lint && is(key, "formData"))
      return container(c, PROMISE, web_object(c, &(Token){.text = "FormData"}));
    if (lint && is(key, "blob"))
      return container(c, PROMISE, UNKNOWN);
    if (is(key, "clone"))
      return self;
  }
  if (self == HEADERS) {
    if (lint && is(key, "get"))
      return pair(c, STR, NULL_TYPE, false);
    if ((is(key, "set") || is(key, "append")) && (lint || (n == 2 && v[0] == STR && v[1] == STR)))
      return VOID;
    if (is(key, "delete") && (lint || (n == 1 && v[0] == STR)))
      return VOID;
    if (lint && is(key, "forEach"))
      return VOID;
  }
  if (lint && (self == READ_CONTROLLER || self == TRANSFORM_CONTROLLER) &&
      (is(key, "enqueue") || is(key, "error") || is(key, self == READ_CONTROLLER ? "close" : "terminate")))
    return VOID;
  if (lint && self == DATA_VIEW && (is(key, "setUint32") || is(key, "setInt32")))
    return VOID;
  return unmodeled(c);
}

/* Iterator.from(source) followed by one helper. The completion value of
   a derived iterator is undefined, independently of the source. */
static Type iterator_helper(Context *c, Token *from, Token *end) {
  IR *ir = c->ir;
  Token *method = from->next->next, *args = method->next;
  if (!is(from, "(") || !is(from->next, ".") || !is(args, "(") || more(args->next, end) ||
      !more(from->child, NULL) || more(find(from->child, NULL, ","), NULL))
    return decline(c);
  Type source = expression(c, from->child, NULL);
  if (!tagged(ir, source, ITERATOR_TYPE) && !tagged(ir, source, ITERATOR_OBJECT))
    return decline(c);
  Type item = (Type)ir->masks[source];
  if (!more(args->child, NULL))
    return is(method, "toArray") ? container(c, 0, item) : decline(c);
  Type values[2];
  unsigned count;
  if (!arguments(c, args, values, &count, 2) || count != (is(method, "reduce") ? 2u : 1u))
    return decline(c);
  Type arg = values[0];
  if (is(method, "drop") || is(method, "take")) {
    if (arg != NUMBER_TYPE)
      return decline(c);
  } else {
    unsigned offset = count - 1;
    if (!returns(ir, arg) || ir->constructor[arg] || ir->generic[arg] || ir->overload[arg] || ir->rest[arg] ||
        ir->optional[arg] || ir->b[arg] != 2 + offset || !assignable(ir, item, ir->elements[ir->a[arg] + offset]) ||
        !assignable(ir, NUMBER_TYPE, ir->elements[ir->a[arg] + offset + 1]))
      return decline(c);
    if (is(method, "reduce")) {
      Type accumulator = ir->elements[ir->a[arg]];
      return accumulator == values[1] && accumulator == returns(ir, arg) ? accumulator : decline(c);
    }
    if (is(method, "every") || is(method, "some"))
      return BOOLEAN;
    if (is(method, "forEach"))
      return VOID;
    if (is(method, "find") && !ir->narrowed[arg])
      return pair(c, item, UNDEFINED, false);
    if (!is(method, "map"))
      return decline(c);
    item = returns(ir, arg);
  }
  return make(c, PULSEC_TK_NOMINAL, "IteratorObject", ITERATOR_OBJECT, PULSEC_INVALID_ID, item);
}
