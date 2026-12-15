#include "check.h"
#include "stmt-check.h"
#include "type-ir.h"
#include "type-ops.h"
#include "type-flow.h"
#include <ctype.h>

/* Type zero is local poison. Never submit it to the verified relation. */
typedef uint32_t Type;
enum {
  BAD,
  VOID,
  UNDEFINED,
  NULL_TYPE,
  BOOLEAN,
  NUMBER_TYPE,
  STR,
  SYMBOL_TYPE,
  BIGINT,
  OBJECT,
  UNKNOWN,
  ANY,
  NEVER,
  DATE,
  REGEXP,
  BYTES,
  PARAM,
  FIRST_LOCAL
};
enum { LIMIT = 2048, PROMISE = 100, MAP, SET };
typedef struct {
  uint8_t kinds[LIMIT], flags[LIMIT], prop_flags[LIMIT];
  uint64_t masks[LIMIT];
  uint32_t a[LIMIT], b[LIMIT], elements[LIMIT], keys[LIMIT], props[LIMIT];
  const char *names[LIMIT], *key_names[LIMIT];
  uint32_t count, ne, np;
  unsigned visits;
} IR;

static const IR library = {
    .count = FIRST_LOCAL,
    .kinds = {0, PULSEC_TK_PRIM, PULSEC_TK_PRIM, PULSEC_TK_PRIM, PULSEC_TK_PRIM, PULSEC_TK_PRIM, PULSEC_TK_PRIM,
              PULSEC_TK_PRIM, PULSEC_TK_PRIM, PULSEC_TK_PRIM, PULSEC_TK_UNKNOWN, PULSEC_TK_ANY, PULSEC_TK_NEVER,
              PULSEC_TK_NOMINAL, PULSEC_TK_NOMINAL, PULSEC_TK_NOMINAL, PULSEC_TK_TYPE_PARAM},
    .masks = {0, 1, 2, 4, 8, 16, 32, 64, 128, 256},
    .a = {[DATE] = DATE, [REGEXP] = REGEXP, [BYTES] = BYTES},
    .b = {[PARAM] = PULSEC_INVALID_ID,
          [DATE] = PULSEC_INVALID_ID,
          [REGEXP] = PULSEC_INVALID_ID,
          [BYTES] = PULSEC_INVALID_ID},
    .names = {"", "void", "undefined", "null", "boolean", "number", "string", "symbol", "bigint", "object", "unknown",
              "any", "never", "Date", "RegExp", "Uint8Array", "<parameter>"}};

typedef struct Binding Binding;
struct Binding {
  const char *name;
  Type type;
  bool alias, mutable;
  Binding *next;
};
typedef struct {
  const Project *project;
  Module *m;
  Arena *scratch;
  IR *ir;
  Binding *env;
  Type result, *inferred;
  bool *failed_return;
  bool in_function, async;
  unsigned depth;
} Context;

static bool is(Token *t, const char *s) {
  return t && eq(t->text, s);
}
static bool more(Token *t, Token *end) {
  return t && t != end && t->kind != END;
}
static Token *find(Token *t, Token *end, const char *s) {
  while (more(t, end) && !is(t, s))
    t = t->next;
  return t;
}
static Token *last(Token *t, Token *end) {
  while (more(t, end) && more(t->next, end))
    t = t->next;
  return t;
}
static Type decline(Context *c) {
  c->m->unsupported = true;
  return BAD;
}
static Type unmodeled(Context *c) {
  return c->project->lint ? BAD : decline(c);
}
static void diagnostic(Context *c, Token *at, int code, const char *rule, const char *message) {
  Report **tail = &c->m->reports;
  while (*tail && (*tail)->at->start < at->start)
    tail = &(*tail)->next;
  if (*tail && (*tail)->at == at && (*tail)->code == code)
    return;
  Report *r = NEW(&c->m->arena, Report);
  *r = (Report){at, code, rule, message, *tail};
  *tail = r;
}
static Binding *lookup(Context *c, const char *name, bool alias) {
  for (Binding *b = c->env; b; b = b->next)
    if (b->alias == alias && eq(b->name, name))
      return b;
  return NULL;
}
static Binding *bind(Context *c, Token *name, Type type, bool alias, bool mutable) {
  if (!name || name->kind != WORD) {
    unmodeled(c);
    return NULL;
  }
  if (lookup(c, name->text, alias))
    unmodeled(c);
  Binding *b = NEW(c->scratch, Binding);
  *b = (Binding){name->text, type, alias, mutable, c->env};
  c->env = b;
  return b;
}
static Type make(Context *c, uint8_t kind, const char *name, uint32_t a, uint32_t b, uint64_t mask) {
  IR *ir = c->ir;
  if (ir->count >= LIMIT)
    return decline(c);
  Type id = ir->count++;
  ir->kinds[id] = kind;
  ir->a[id] = a;
  ir->b[id] = b;
  ir->masks[id] = mask;
  ir->names[id] = name;
  return id;
}
static Type container(Context *c, unsigned symbol, Type inner) {
  if (!inner)
    return BAD;
  if (!symbol)
    return make(c, PULSEC_TK_ARRAY, "Array", inner, 0, 0);
  return make(c, PULSEC_TK_NOMINAL,
              symbol == PROMISE ? "Promise"
              : symbol == SET   ? "Set"
                                : "Map",
              symbol, PULSEC_INVALID_ID, inner);
}
static Type pair(Context *c, Type a, Type b, bool intersection) {
  if (!a || !b)
    return BAD;
  if (a == b)
    return a;
  IR *ir = c->ir;
  if (ir->ne > LIMIT - 2)
    return decline(c);
  uint32_t start = ir->ne;
  ir->elements[ir->ne++] = a;
  ir->elements[ir->ne++] = b;
  return make(c, intersection ? PULSEC_TK_INTERSECTION : PULSEC_TK_UNION, intersection ? "intersection" : "union",
              start, 2, 0);
}
static Type callable(Context *c, Type ret, Type *args, unsigned count) {
  IR *ir = c->ir;
  if (!ret)
    return BAD;
  if (count >= LIMIT - ir->ne)
    return decline(c);
  uint32_t start = ir->ne;
  for (unsigned i = 0; i < count; i++) {
    if (!args[i])
      return BAD;
    ir->elements[ir->ne++] = args[i];
  }
  ir->elements[ir->ne++] = ret;
  return make(c, PULSEC_TK_FUNCTION, "function", start, count, count);
}
static Type returns(IR *ir, Type id) {
  return ir->kinds[id] == PULSEC_TK_FUNCTION ? ir->elements[ir->a[id] + ir->b[id]] : BAD;
}
static Type property(IR *ir, Type id, const char *key) {
  if (ir->kinds[id] != PULSEC_TK_RECORD)
    return BAD;
  for (unsigned i = ir->a[id]; i < ir->a[id] + ir->b[id]; i++) {
    if (!eq(ir->key_names[i], key) && ir->keys[i] != PULSEC_KEY_INDEX_STRING)
      continue;
    uint32_t value, n = ir->count;
    uint8_t flags;
    if (pulsec_check_lookup_prop(ir->kinds, n, ir->flags, n, ir->masks, n, ir->a, n, ir->b, n, ir->elements, ir->ne,
                                 ir->keys, ir->np, ir->props, ir->np, ir->prop_flags, ir->np, n, ir->ne, ir->np, id,
                                 ir->keys[i], 128, &value, &flags) &&
        value < n)
      return value;
  }
  return BAD;
}
static bool thenable(IR *ir, Type id, unsigned depth) {
  if (depth > 64)
    return false;
  if (ir->kinds[id] == PULSEC_TK_NOMINAL)
    return ir->a[id] == PROMISE;
  if (ir->kinds[id] == PULSEC_TK_UNION || ir->kinds[id] == PULSEC_TK_INTERSECTION)
    return thenable(ir, ir->elements[ir->a[id]], depth + 1) || thenable(ir, ir->elements[ir->a[id] + 1], depth + 1);
  Type method = property(ir, id, "then");
  return returns(ir, method) && ir->b[method] && returns(ir, ir->elements[ir->a[method]]);
}
static bool promise_like(IR *ir, Type id) {
  if (ir->kinds[id] == PULSEC_TK_TUPLE || ir->kinds[id] == PULSEC_TK_UNION) {
    for (unsigned i = 0; i < ir->b[id]; i++) {
      Type item = ir->elements[ir->a[id] + i];
      if (ir->kinds[id] == PULSEC_TK_UNION ? promise_like(ir, item) : thenable(ir, item, 0))
        return true;
    }
    return false;
  }
  return thenable(ir, id, 0) || (ir->kinds[id] == PULSEC_TK_ARRAY && thenable(ir, ir->a[id], 0));
}
static bool assignable(IR *ir, Type from, Type to) _requires(from < LIMIT && to < LIMIT) {
  uint8_t op = PULSEC_OP_CHECK_SUBTYPE;
  uint32_t allow_never = 1, n = ir->count;
  return from && to &&
         pulsec_check_stmts(ir->kinds, n, ir->flags, n, ir->masks, n, ir->a, n, ir->b, n, ir->elements, ir->ne,
                            ir->keys, ir->np, ir->props, ir->np, ir->prop_flags, ir->np, &op, 1, &from, 1, &to, 1,
                            &allow_never, 1, NULL, 0, NULL, 0, NULL, 0, NULL, 0, n, ir->ne, ir->np, 1, 0, 128);
}
static void check(Context *c, Token *at, Type from, Type to) {
  if (c->project->lint)
    return;
  if (!from || !to) {
    decline(c);
    return;
  }
  IR *ir = c->ir;
  if (ir->kinds[from] == PULSEC_TK_RECORD && ir->kinds[to] == PULSEC_TK_RECORD &&
      (!ir->b[to] || ir->keys[ir->a[to]] != PULSEC_KEY_INDEX_STRING)) {
    for (unsigned i = ir->a[from]; i < ir->a[from] + ir->b[from]; i++)
      if (!property(ir, to, ir->key_names[i])) {
        decline(c);
        return;
      }
  }
  if (assignable(ir, from, to))
    return;
  if (from > OBJECT || to > OBJECT) {
    decline(c);
    return;
  }
  diagnostic(c, at, 2322, NULL,
             format(&c->m->arena, "Type '%s' is not assignable to type '%s'.", c->ir->names[from], c->ir->names[to]));
}

static Type annotation(Context *, Token *, Token *);
static Type expression(Context *, Token *, Token *);
static bool statements(Context *, Token *, Token *);
static Type function(Context *, Token *, Token *, Token *, bool, bool);
typedef struct Field Field;
struct Field {
  const char *key;
  Type value;
  bool optional;
  Field *next;
};
static Type record(Context *c, Token *token, bool literal) {
  Field *fields = NULL;
  for (Token *t = token->child; more(t, NULL);) {
    Token *name = t;
    t = t->next;
    if (name->kind != WORD)
      return unmodeled(c);
    bool optional = is(t, "?");
    if (optional)
      t = t->next;
    Token *params = is(t, "(") ? t : NULL;
    if (params)
      t = t->next;
    if (!is(t, ":"))
      return unmodeled(c);
    Token *end = t->next;
    while (more(end, NULL) && !is(end, ",") && !is(end, ";"))
      end = end->next;
    Type type = literal ? expression(c, t->next, end) : annotation(c, t->next, end);
    if (params)
      type = function(c, params, type ? t->next : NULL, end, false, true);
    if (!type)
      return unmodeled(c);
    for (Field *f = fields; f; f = f->next)
      if (eq(f->key, name->text))
        return unmodeled(c);
    Field *f = NEW(c->scratch, Field);
    *f = (Field){name->text, type, optional, fields};
    fields = f;
    t = end->next;
  }
  IR *ir = c->ir;
  unsigned start = ir->np;
  for (Field *f = fields; f; f = f->next) {
    if (ir->np >= LIMIT)
      return decline(c);
    unsigned i = ir->np++;
    ir->key_names[i] = f->key;
    ir->keys[i] = i + 1;
    ir->props[i] = f->value;
    ir->prop_flags[i] = f->optional ? PULSEC_FLAG_OPTIONAL : 0;
    for (unsigned j = 0; j < i; j++)
      if (eq(f->key, ir->key_names[j])) {
        ir->keys[i] = ir->keys[j];
        break;
      }
  }
  return make(c, PULSEC_TK_RECORD, "object", start, ir->np - start, 0);
}

static Type literal_type(Context *c, Token *t, const char *operation) {
  size_t len = strlen(t->text);
  if (len < 2 || strchr(t->text, '\\'))
    return unmodeled(c);
  char *s = format(c->scratch, "%.*s", (int)(len - 2), t->text + 1);
  if (operation) {
    bool all = eq(operation, "Uppercase") || eq(operation, "Lowercase");
    bool upper = eq(operation, "Uppercase") || eq(operation, "Capitalize");
    for (size_t i = 0; s[i] && (all || !i); i++) {
      if ((unsigned char)s[i] >= 128)
        return unmodeled(c);
      s[i] = (char)(upper ? toupper(s[i]) : tolower(s[i]));
    }
  }
  for (Type i = FIRST_LOCAL; i < c->ir->count; i++)
    if (c->ir->kinds[i] == PULSEC_TK_LITERAL && eq(c->ir->names[i], s))
      return i;
  return make(c, PULSEC_TK_LITERAL, s, c->ir->count, 0, 32);
}
static Type read_type(Context *c, Token *t, Token *end) {
  if (!more(t, end))
    return unmodeled(c);
  if (is(t, "(") && more(t->next, end) && is(t->next, "=>"))
    return function(c, t, t->next->next, end, false, true);
  int depth = 0;
  for (Token *n = t; more(n, end); n = n->next) {
    if (is(n, "<"))
      depth++;
    if (is(n, ">"))
      depth--;
    if (!depth && (is(n, "|") || is(n, "&"))) {
      Type left = annotation(c, t, n);
      Type right = annotation(c, n->next, end);
      return pair(c, left, right, is(n, "&"));
    }
  }
  if (!more(t->next, end)) {
    if (is(t, "("))
      return annotation(c, t->child, NULL);
    if (is(t, "{"))
      return record(c, t, false);
    if (t->kind == STRING)
      return literal_type(c, t, NULL);
    if (is(t, "[")) {
      Type items[64];
      unsigned count = 0;
      for (Token *p = t->child; more(p, NULL);) {
        Token *comma = find(p, NULL, ",");
        if (count >= 64)
          return unmodeled(c);
        Type item = annotation(c, p, comma);
        if (!item)
          return unmodeled(c);
        items[count++] = item;
        p = comma->next;
      }
      IR *ir = c->ir;
      if (count > LIMIT - ir->ne)
        return decline(c);
      unsigned start = ir->ne;
      for (unsigned i = 0; i < count; i++)
        ir->elements[ir->ne++] = items[i];
      return make(c, PULSEC_TK_TUPLE, "tuple", start, count, count);
    }
    for (Type i = VOID; i < PARAM; i++)
      if (is(t, library.names[i]))
        return i;
    Binding *b = lookup(c, t->text, true);
    return b ? b->type : unmodeled(c);
  }
  Token *tail = last(t, end);
  if (is(tail, "[") && tail->child->kind == END)
    return container(c, 0, annotation(c, t, tail));
  if (is(t->next, "<") && is(tail, ">")) {
    Token *arg = t->next->next;
    if (is(t, "Lowercase") || is(t, "Uppercase") || is(t, "Capitalize") || is(t, "Uncapitalize")) {
      if (arg->kind == STRING && arg->next == tail)
        return literal_type(c, arg, t->text);
      return c->project->lint ? STR : unmodeled(c);
    }
    if (is(t, "Map")) {
      Token *comma = find(arg, tail, ",");
      if (!is(comma, ","))
        return unmodeled(c);
      Type key = annotation(c, arg, comma), value = annotation(c, comma->next, tail);
      IR *ir = c->ir;
      if (!key || !value || ir->ne > LIMIT - 2)
        return unmodeled(c);
      unsigned first = ir->ne;
      ir->elements[ir->ne++] = key;
      ir->elements[ir->ne++] = value;
      return container(c, MAP, make(c, PULSEC_TK_TUPLE, "tuple", first, 2, 2));
    }
    if (is(t, "Record") && is(arg, "string") && is(arg->next, ",")) {
      Type value = annotation(c, arg->next->next, tail);
      IR *ir = c->ir;
      if (!value || ir->np >= LIMIT)
        return unmodeled(c);
      unsigned i = ir->np++;
      ir->keys[i] = PULSEC_KEY_INDEX_STRING;
      ir->key_names[i] = "[string]";
      ir->props[i] = value;
      return make(c, PULSEC_TK_RECORD, "Record", i, 1, 0);
    }
    if (is(t, "PromiseLike"))
      unmodeled(c);
    if (is(t, "Promise") || is(t, "PromiseLike"))
      return container(c, PROMISE, annotation(c, arg, tail));
    if (is(t, "Array") || is(t, "ReadonlyArray") || is(t, "Set")) {
      Type id = container(c, is(t, "Set") ? SET : 0, annotation(c, arg, tail));
      if (id && is(t, "ReadonlyArray"))
        c->ir->flags[id] = PULSEC_FLAG_READONLY;
      return id;
    }
    if (is(t, "Partial") || is(t, "Required") || is(t, "Readonly") || is(t, "Pick") || is(t, "Omit")) {
      Token *comma = find(arg, tail, ",");
      Type base = annotation(c, arg, comma);
      IR *ir = c->ir;
      if (ir->kinds[base] != PULSEC_TK_RECORD)
        return unmodeled(c);
      unsigned start = ir->np;
      bool select = is(t, "Pick") || is(t, "Omit");
      if (select && (!is(comma, ",") || comma->next->kind != STRING || comma->next->next != tail))
        return unmodeled(c);
      bool found = false;
      for (unsigned i = ir->a[base]; i < ir->a[base] + ir->b[base]; i++) {
        if (select) {
          const char *s = comma->next->text;
          size_t n = strlen(s);
          bool hit = n >= 2 && strlen(ir->key_names[i]) == n - 2 && !strncmp(s + 1, ir->key_names[i], n - 2);
          found |= hit;
          if (hit != is(t, "Pick"))
            continue;
        }
        if (ir->np >= LIMIT)
          return decline(c);
        unsigned j = ir->np++;
        ir->keys[j] = ir->keys[i];
        ir->key_names[j] = ir->key_names[i];
        ir->props[j] = ir->props[i];
        ir->prop_flags[j] = ir->prop_flags[i];
        if (is(t, "Partial"))
          ir->prop_flags[j] |= PULSEC_FLAG_OPTIONAL;
        if (is(t, "Required"))
          ir->prop_flags[j] &= ~PULSEC_FLAG_OPTIONAL;
        if (is(t, "Readonly"))
          ir->prop_flags[j] |= PULSEC_FLAG_READONLY;
      }
      if (is(t, "Pick") && !found)
        return unmodeled(c);
      return make(c, PULSEC_TK_RECORD, t->text, start, ir->np - start, 0);
    }
  }
  return unmodeled(c);
}
static Type annotation(Context *c, Token *t, Token *end) {
  if (c->depth >= 64 || ++c->ir->visits > 8192)
    return decline(c);
  c->depth++;
  Type id = read_type(c, t, end);
  c->depth--;
  return id;
}

static bool parameters(Context *inner, Token *params, Type *args, unsigned *count) {
  if (!is(params, "("))
    return false;
  for (Token *p = params->child; more(p, NULL);) {
    if (*count == 32)
      return false;
    Token *comma = find(p, NULL, ",");
    Type type = is(p->next, ":") ? annotation(inner, p->next->next, comma) : unmodeled(inner);
    if (!type && inner->project->lint)
      type = UNKNOWN;
    args[(*count)++] = type;
    bind(inner, p, type, false, false);
    p = comma->next;
  }
  return true;
}

static Type function(Context *c, Token *params, Token *result, Token *end, bool async, bool signature) {
  Context inner = *c;
  inner.async = async;
  inner.in_function = true;
  Type args[32];
  unsigned count = 0;
  if (!parameters(&inner, params, args, &count))
    return unmodeled(c);
  Type ret = more(result, end) ? annotation(c, result, end) : VOID;
  if (!signature) {
    if (!is(end, "{"))
      return unmodeled(c);
    bool failed = false;
    inner.failed_return = &failed;
    Type inferred = BAD;
    inner.inferred = result ? NULL : &inferred;
    inner.result = ret;
    if (async && result) {
      if (c->ir->kinds[ret] != PULSEC_TK_NOMINAL || c->ir->a[ret] != PROMISE)
        unmodeled(c);
      else
        inner.result = (Type)c->ir->masks[ret];
    }
    bool complete = statements(&inner, end->child, NULL);
    if (!complete && inner.result != VOID)
      unmodeled(c);
    if (failed && !async)
      return unmodeled(c);
    if (!result && inferred) {
      if (!complete && inferred != VOID)
        unmodeled(c);
      ret = inferred;
    }
  }
  if (async && !thenable(c->ir, ret, 0))
    ret = container(c, PROMISE, ret);
  return callable(c, ret, args, count);
}

static Type call(Context *c, Type fn, Token *args) {
  IR *ir = c->ir;
  Type ret = returns(ir, fn);
  if (!ret)
    return unmodeled(c);
  Type inferred = BAD;
  unsigned i = 0;
  for (Token *t = args->child; more(t, NULL);) {
    Token *comma = find(t, NULL, ",");
    Type arg = expression(c, t, comma);
    if (i >= ir->b[fn])
      return unmodeled(c);
    Type expected = ir->elements[ir->a[fn] + i++];
    if (expected == PARAM) {
      if (inferred && arg != inferred)
        return unmodeled(c);
      inferred = arg;
    } else if (!assignable(ir, arg, expected))
      unmodeled(c);
    t = comma->next;
  }
  if (i != ir->b[fn])
    unmodeled(c);
  return ret == PARAM ? inferred : ret;
}
static Type atom(Context *c, Token *t, Token **rest, Token *end) {
  *rest = t->next;
  if (t->kind == NUMBER)
    return t->text[strlen(t->text) - 1] == 'n' ? BIGINT : NUMBER_TYPE;
  if (t->kind == STRING)
    return STR;
  if (t->kind == TEMPLATE)
    return strstr(t->text, "${") ? unmodeled(c) : STR;
  if (t->kind == REGEX)
    return REGEXP;
  if (is(t, "true") || is(t, "false"))
    return BOOLEAN;
  if (is(t, "null"))
    return NULL_TYPE;
  if (is(t, "("))
    return expression(c, t->child, NULL);
  if (is(t, "{"))
    return record(c, t, true);
  if (is(t, "[")) {
    Type element = BAD;
    for (Token *a = t->child; more(a, NULL);) {
      Token *comma = find(a, NULL, ",");
      Type v = expression(c, a, comma);
      if (!v)
        return unmodeled(c);
      element = element ? pair(c, element, v, false) : v;
      a = comma->next;
    }
    return element ? container(c, 0, element) : unmodeled(c);
  }
  Binding *b = lookup(c, t->text, false);
  if (b)
    return b->type;
  if (is(t, "undefined"))
    return UNDEFINED;
  if (is(t, "NaN") || is(t, "Infinity"))
    return NUMBER_TYPE;
  if (is(t, "new")) {
    Token *name = t->next, *args = name->next;
    if (is(args, "<") && (is(name, "Map") || is(name, "Set") || is(name, "Promise"))) {
      args = find(args, end, "(");
      if (!is(args, "("))
        return unmodeled(c);
      *rest = args->next;
      if (more(args->child, NULL) || is(name, "Promise"))
        unmodeled(c);
      return annotation(c, name, args);
    }
    if (!is(args, "("))
      return unmodeled(c);
    *rest = args->next;
    if (is(name, "Promise")) {
      unmodeled(c);
      return container(c, PROMISE, UNKNOWN);
    }
    if (is(name, "Date") || is(name, "Uint8Array") || is(name, "RegExp")) {
      Type v = more(args->child, NULL) ? expression(c, args->child, NULL) : BAD;
      if (more(args->child, NULL) && v != NUMBER_TYPE && v != STR)
        unmodeled(c);
      if ((is(name, "Uint8Array") && v == STR) || (is(name, "RegExp") && v == NUMBER_TYPE))
        unmodeled(c);
      return is(name, "Date") ? DATE : is(name, "RegExp") ? REGEXP : BYTES;
    }
    if (is(name, "Set") && !more(args->child, NULL))
      return container(c, SET, UNKNOWN);
    if (is(name, "Map") && !more(args->child, NULL))
      return container(c, MAP, ANY);
    return unmodeled(c);
  }
  if (c->project->lint && is(t, "console") && is(t->next, ".") &&
      (is(t->next->next, "error") || is(t->next->next, "log"))) {
    *rest = t->next->next->next;
    return callable(c, VOID, NULL, 0);
  }
  if (is(t, "fetch") && is(t->next, "(")) {
    *rest = t->next->next;
    unmodeled(c);
    return container(c, PROMISE, UNKNOWN);
  }
  if (is(t->next, ".") && more(t->next, end)) {
    Token *method = t->next->next, *args = method->next;
    Type explicit_type = BAD;
    if (is(t, "Promise") && is(args, "<")) {
      Token *close = find(args, end, ">");
      if (!is(close, ">"))
        return unmodeled(c);
      explicit_type = annotation(c, args->next, close);
      args = close->next;
    }
    if (is(args, "(")) {
      *rest = args->next;
      bool empty = !more(args->child, NULL);
      Type v = empty ? VOID : expression(c, args->child, NULL);
      if (is(t, "Promise")) {
        if (is(method, "resolve") && explicit_type) {
          if (!assignable(c->ir, v, explicit_type))
            unmodeled(c);
          return container(c, PROMISE, explicit_type);
        }
        if (is(method, "resolve"))
          return thenable(c->ir, v, 0) ? v : container(c, PROMISE, v ? v : UNKNOWN);
        if (is(method, "reject"))
          return container(c, PROMISE, NEVER);
        if (is(method, "all") || is(method, "race") || is(method, "allSettled") || is(method, "any")) {
          unmodeled(c);
          return container(c, PROMISE, UNKNOWN);
        }
      }
      if (is(t, "Math") && (is(method, "abs") || is(method, "round") || is(method, "floor") || is(method, "ceil")) &&
          v == NUMBER_TYPE)
        return NUMBER_TYPE;
      if (is(t, "Date") && is(method, "now") && empty)
        return NUMBER_TYPE;
      if (is(t, "Number") && (is(method, "isFinite") || is(method, "isInteger") || is(method, "isSafeInteger")) &&
          !empty)
        return BOOLEAN;
      if (is(t, "Array") && is(method, "isArray") && !empty)
        return BOOLEAN;
    }
  }
  return unmodeled(c);
}
static Type expr(Context *c, Token *t, Token *end) {
  if (!more(t, end))
    return unmodeled(c);
  IR *ir = c->ir;
  Token *params = is(t, "async") ? t->next : t;
  Token *arrow = params->next;
  if (is(params, "(") && is(arrow, ":"))
    arrow = find(arrow, end, "=>");
  if (more(arrow, end) && is(arrow, "=>")) {
    Token *body = arrow->next;
    bool async = params != t;
    Context inner = *c;
    inner.in_function = true;
    inner.async = async;
    Type args[32];
    unsigned count = 0;
    if (!is(params, "(")) {
      unmodeled(c);
      if (!c->project->lint)
        return BAD;
      args[count++] = UNKNOWN;
      bind(&inner, params, UNKNOWN, false, false);
    } else if (!parameters(&inner, params, args, &count))
      return unmodeled(c);
    bool annotated = params->next != arrow;
    Type expected = annotated ? annotation(c, params->next->next, arrow) : BAD;
    if (async && annotated) {
      if (ir->kinds[expected] != PULSEC_TK_NOMINAL || ir->a[expected] != PROMISE)
        return unmodeled(c);
      expected = (Type)ir->masks[expected];
    }
    Type ret = BAD;
    if (is(body, "{")) {
      if (more(body->next, end))
        return unmodeled(c);
      bool failed = false;
      inner.inferred = annotated ? NULL : &ret;
      inner.failed_return = &failed;
      inner.result = expected;
      bool complete = statements(&inner, body->child, NULL);
      if (failed && !async)
        return unmodeled(c);
      if (annotated)
        ret = expected;
      if (!ret)
        ret = VOID;
      if (!complete && ret != VOID)
        unmodeled(c);
    } else {
      ret = expression(&inner, body, end);
      if (annotated) {
        if (!assignable(ir, ret, expected))
          unmodeled(c);
        ret = expected;
      }
    }
    if (!ret && c->project->lint)
      ret = UNKNOWN;
    if (async && !thenable(ir, ret, 0))
      ret = container(c, PROMISE, ret);
    return callable(c, ret, args, count);
  }
  Token *assertion = find(t, end, "as");
  if (more(assertion, end) && assertion != t) {
    unmodeled(c);
    return annotation(c, assertion->next, end);
  }
  Token *op = NULL;
  int precedence = 10;
  for (Token *n = t->next; more(n, end); n = n->next) {
    if (is(n, "<")) {
      Token *close = find(n, end, ">");
      if (!is(close, ">") || !is(close->next, "("))
        return unmodeled(c);
      n = close;
      continue;
    }
    if (is(n, "?") || is(n, "&&") || is(n, "||") || is(n, "??") || is(n, "=") || is(n, ","))
      return unmodeled(c);
    int rank = is(n, "===") || is(n, "!==") ? 1 : is(n, "+") || is(n, "-") ? 2 : is(n, "*") || is(n, "/") ? 3 : 11;
    if (rank <= precedence) {
      precedence = rank;
      op = n;
    }
  }
  if (op) {
    Type a = expression(c, t, op);
    Type b = expression(c, op->next, end);
    if (!a || !b)
      return unmodeled(c);
    if (precedence == 1)
      return a == b ? BOOLEAN : unmodeled(c);
    if (is(op, "+") && (a == STR || b == STR) && a >= BOOLEAN && b >= BOOLEAN && a <= STR && b <= STR)
      return STR;
    return a == NUMBER_TYPE && b == a ? NUMBER_TYPE : unmodeled(c);
  }
  if (is(t, "await") || is(t, "void") || is(t, "typeof") || is(t, "!")) {
    Type v = expression(c, t->next, end);
    if (is(t, "await")) {
      if (!c->async)
        unmodeled(c);
      return thenable(ir, v, 0) ? (Type)ir->masks[v] : v;
    }
    return is(t, "void") ? VOID : is(t, "typeof") ? STR : BOOLEAN;
  }
  Token *at = NULL;
  Type v = atom(c, t, &at, end);
  while (more(at, end) && v) {
    if (is(at, "<")) {
      Token *close = find(at, end, ">");
      if (!is(close, ">") || !is(close->next, "(") || returns(ir, v) != PARAM || ir->b[v] != 1 ||
          ir->elements[ir->a[v]] != PARAM)
        return unmodeled(c);
      Type arg = annotation(c, at->next, close);
      v = callable(c, arg, &arg, 1);
      at = close->next;
      continue;
    }
    if (is(at, "(")) {
      v = call(c, v, at);
      at = at->next;
      continue;
    }
    if (!is(at, ".") || !more(at->next, end))
      return unmodeled(c);
    Token *key = at->next;
    at = key->next;
    if (is(key, "length") && (v == STR || v == BYTES || ir->kinds[v] == PULSEC_TK_ARRAY)) {
      v = NUMBER_TYPE;
      continue;
    }
    if (is(at, "(")) {
      if (thenable(ir, v, 0) && (is(key, "catch") || is(key, "then") || is(key, "finally"))) {
        unmodeled(c);
        at = at->next;
        continue;
      }
      if (v == DATE && !more(at->child, NULL)) {
        if (is(key, "getTime") || is(key, "getUTCFullYear"))
          v = NUMBER_TYPE;
        else if (is(key, "toISOString") || is(key, "toUTCString"))
          v = STR;
        else
          return unmodeled(c);
        at = at->next;
        continue;
      }
      if (v == REGEXP && is(key, "test") && expression(c, at->child, NULL) == STR) {
        v = BOOLEAN;
        at = at->next;
        continue;
      }
      if (v == STR && (is(key, "toLowerCase") || is(key, "toUpperCase") || is(key, "trim")) && !more(at->child, NULL)) {
        at = at->next;
        continue;
      }
    }
    Type member = property(ir, v, key->text);
    if (!member)
      return unmodeled(c);
    for (unsigned i = ir->a[v]; i < ir->a[v] + ir->b[v]; i++)
      if (eq(ir->key_names[i], key->text) && (ir->prop_flags[i] & PULSEC_FLAG_OPTIONAL))
        unmodeled(c);
    v = member;
  }
  return v;
}
static Type expression(Context *c, Token *t, Token *end) {
  if (c->depth >= 64 || ++c->ir->visits > 8192)
    return decline(c);
  c->depth++;
  Type result = expr(c, t, end);
  c->depth--;
  return result;
}

static bool floating(Context *c, Token *t, Token *end) {
  if (!more(t, end))
    return false;
  if (c->depth >= 64 || ++c->ir->visits > 8192) {
    decline(c);
    return false;
  }
  Context inner = *c;
  inner.depth++;
  if (is(t, "(") && !more(t->next, end))
    return floating(&inner, t->child, NULL);
  for (Token *op = t; more(op, end); op = op->next) {
    if (is(op, "=") || is(op, "+=") || is(op, "-=") || is(op, "*=") || is(op, "/=") ||
        is(op, "?"
               "?=") ||
        is(op, "&&=") || is(op, "||="))
      return false;
    if (is(op, ",") || is(op, "&&") || is(op, "||") || is(op, "??"))
      return floating(&inner, t, op) || floating(&inner, op->next, end);
    if (is(op, "?")) {
      Token *colon = find(op->next, end, ":");
      if (!is(colon, ":")) {
        decline(c);
        return false;
      }
      return floating(&inner, op->next, colon) || floating(&inner, colon->next, end);
    }
  }
  Token *tail = last(t, end);
  if (is(t, "void") || is(t, "typeof") || is(t, "delete") || is(t, "++") || is(t, "--") || is(tail, "++") ||
      is(tail, "--"))
    return false;
  if (more(t->next, end) && is(t->next, "satisfies"))
    return floating(&inner, t, t->next);
  Type type = expression(c, t, end);
  if (!type) {
    decline(c);
    return false;
  }
  if (!promise_like(c->ir, type))
    return false;
  if (is(tail, "(")) {
    Token *dot = NULL;
    for (Token *n = t; n != tail; n = n->next)
      if (is(n, "."))
        dot = n;
    if (dot && dot->next->next == tail) {
      Token *method = dot->next;
      if (!thenable(c->ir, expression(c, t, dot), 0))
        return true;
      if (is(method, "finally"))
        return floating(&inner, t, dot);
      if (is(method, "catch") || is(method, "then")) {
        Token *arg = tail->child;
        if (is(method, "then"))
          arg = find(arg, NULL, ",")->next;
        if (!more(arg, NULL))
          return true;
        Type handler = expression(c, arg, find(arg, NULL, ","));
        if (!handler)
          decline(c);
        return !returns(c->ir, handler);
      }
    }
  }
  return true;
}

static Token *semicolon(Token *t, Token *end) {
  if (is(t, "return") && t->next->line > t->line)
    return t->next;
  while (more(t, end) && !is(t, ";")) {
    Token *next = t->next;
    if (next->line > t->line && (is(next, "const") || is(next, "let") || is(next, "export") || is(next, "function") ||
                                 is(next, "import") || is(next, "return") || is(next, "debugger")))
      return next;
    if (next->line > t->line && (t->kind == STRING || t->kind == NUMBER || t->child || t->kind == WORD) &&
        next->kind == WORD && !is(next, "as") && !is(next, "satisfies") && !is(next, "from") && !is(next, "extends") &&
        !is(t, "return") && !is(t, "throw") && !is(t, "const") && !is(t, "let") && !is(t, "new") && !is(t, "await") &&
        !is(t, "void"))
      return next;
    t = next;
  }
  return t;
}
static Token *after(Token *t) {
  return is(t, ";") ? t->next : t;
}
static Token *body_end(Token *t, Token *end) {
  if (is(t, "{"))
    return t->next;
  return after(find(t, end, ";"));
}
static Type exported(Context *c, Module *m, Token *name, bool alias) {
  if (!m || m->syntax_error || !m->tokens)
    return unmodeled(c);
  Context sub = *c;
  sub.env = NULL;
  for (Token *t = m->tokens; more(t, NULL); t = t->next) {
    if (!is(t, "export"))
      continue;
    Token *n = t->next;
    if (is(n, "declare"))
      n = n->next;
    bool async = is(n, "async");
    if (async)
      n = n->next;
    if (!is(n->next, name->text))
      continue;
    Token *tail = n->next->next;
    if (alias && is(n, "type") && is(tail, "="))
      return annotation(&sub, tail->next, find(tail, NULL, ";"));
    if (alias && is(n, "interface") && is(tail, "{"))
      return record(&sub, tail, false);
    if (!alias && is(n, "const")) {
      Token *end = semicolon(tail, NULL), *init = find(tail, end, "=");
      if (is(tail, ":"))
        return annotation(&sub, tail->next, init);
      if (is(init, "="))
        return expression(&sub, init->next, end);
    }
    if (!alias && is(n, "function") && is(tail, "(")) {
      Token *ret = tail->next, *end = ret;
      while (more(end, NULL) && !is(end, ";") && !is(end, "{"))
        end = end->next;
      if (!is(ret, ":") && !async)
        return unmodeled(c);
      return function(&sub, tail, is(ret, ":") ? ret->next : NULL, end, async, true);
    }
  }
  return unmodeled(c);
}
static void imports(Context *c, Token *t, Token *end) {
  bool alias = is(t, "type");
  if (alias)
    t = t->next;
  if (!is(t, "{") || !is(t->next, "from") || t->next->next->kind != STRING) {
    unmodeled(c);
    return;
  }
  Token *source = t->next->next;
  size_t size = strlen(source->text);
  if (size < 2 || more(source->next, end)) {
    unmodeled(c);
    return;
  }
  Edge *e = c->m->edges;
  while (e && (strlen(e->spec) != size - 2 || strncmp(e->spec, source->text + 1, size - 2)))
    e = e->next;
  if (!e || !e->target) {
    unmodeled(c);
    return;
  }
  for (Token *n = t->child; more(n, NULL);) {
    bool type = alias || is(n, "type");
    if (is(n, "type"))
      n = n->next;
    Token *local = is(n->next, "as") ? n->next->next : n;
    Type value = exported(c, e->target, n, type);
    bind(c, local, value, type, false);
    n = local->next;
    if (is(n, ","))
      n = n->next;
  }
}
static void narrow(Context *c, Token *test) {
  Token *name = test->next, *op = name->next, *literal = op->next;
  Binding *b = lookup(c, name->text, false);
  if (!b || !is(test, "typeof") || (!is(op, "===") && !is(op, "!==")) || literal->kind != STRING ||
      more(literal->next, NULL)) {
    unmodeled(c);
    return;
  }
  IR *ir = c->ir;
  if (ir->kinds[b->type] != PULSEC_TK_UNION) {
    unmodeled(c);
    return;
  }
  Type a = ir->elements[ir->a[b->type]], d = ir->elements[ir->a[b->type] + 1];
  if (a > STR || d > STR || a < BOOLEAN || d < BOOLEAN) {
    unmodeled(c);
    return;
  }
  uint64_t input = ir->masks[a] | ir->masks[d], guard = 0, out = 0;
  size_t n = strlen(literal->text);
  for (Type i = BOOLEAN; i <= STR; i++)
    if (n == strlen(ir->names[i]) + 2 && !strncmp(literal->text + 1, ir->names[i], n - 2))
      guard = ir->masks[i];
  if (!guard || !pulsec_check_join_batch(&input, 1, &guard, 1, &out, 1, 1, is(op, "==="), is(op, "!==")) || !out) {
    unmodeled(c);
    return;
  }
  Binding *narrowed = NEW(c->scratch, Binding);
  *narrowed = (Binding){name->text, out == ir->masks[a] ? a : d, false, false, c->env};
  c->env = narrowed;
}
static void nested(Context *c, Token *t, Token *end) {
  if (c->depth > 80 || ++c->ir->visits > 8192) {
    decline(c);
    return;
  }
  Context local = *c;
  local.depth++;
  local.inferred = NULL;
  local.failed_return = NULL;
  bool return_type = false;
  for (Token *prev = NULL; more(t, end); prev = t, t = t->next) {
    if (is(prev, "(") && is(t, ":"))
      return_type = true;
    if (is(t, ";") || is(t, "=") || is(t, ","))
      return_type = false;
    if (is(t, "{") && (is(prev, "=>") || is(prev, "(") || is(prev, "static") || return_type)) {
      return_type = false;
      statements(&local, t->child, NULL);
    } else if (t->child)
      nested(&local, t->child, NULL);
    else if (t->kind == TEMPLATE && strstr(t->text, "${") && strchr(t->text, '{') &&
             (strstr(t->text, "=>") || strstr(t->text, "function") || strstr(t->text, "debugger")))
      decline(c);
  }
}
static Token *declaration(Context *c, Token *t, Token *end, bool ambient) {
  bool async = is(t, "async");
  if (async)
    t = t->next;
  Token *name = t->next, *params = name->next;
  Context local = *c;
  if (is(params, "<")) {
    Token *stop = find(params, end, ">");
    if (params->next->next == stop)
      bind(&local, params->next, PARAM, true, false);
    else
      unmodeled(c);
    params = stop->next;
  }
  if (!is(params, "(")) {
    decline(c);
    return after(find(t, end, ";"));
  }
  Token *ret = params->next, *body = ret;
  while (more(body, end) && !is(body, "{") && !is(body, ";"))
    body = body->next;
  if (!is(ret, ":") && ret != body)
    unmodeled(c);
  bool signature = !is(body, "{");
  if (signature && !ambient)
    unmodeled(c);
  Type type = function(&local, params, is(ret, ":") ? ret->next : NULL, body, async, signature);
  bind(c, name, type, false, false);
  return body->next;
}

/* Each recursive call owns a lexical scope. A failed lowering is sticky for
   the module; later independent statements can still produce diagnostics. */
static bool statements(Context *outer, Token *t, Token *end) {
  if (outer->depth >= 64 || ++outer->ir->visits > 8192) {
    decline(outer);
    return false;
  }
  Context block = *outer, *c = &block;
  c->depth++;
  bool exits = false;
  const Project *p = c->project;
  while (more(t, end)) {
    if (is(t, ";")) {
      t = t->next;
      continue;
    }
    bool exported_decl = is(t, "export");
    if (exported_decl)
      t = t->next;
    if (is(t, "default") && exported_decl) {
      unmodeled(c);
      t = t->next;
    }
    bool ambient = is(t, "declare");
    if (ambient)
      t = t->next;
    if (!more(t, end)) {
      decline(c);
      break;
    }
    Token *name = t->next;
    if (is(t, "import")) {
      Token *stop = semicolon(t, end);
      imports(c, name, stop);
      t = after(stop);
      continue;
    }
    if (is(t, "interface") || is(t, "class")) {
      Token *body = find(name, end, "{");
      if (is(t, "class") || body != name->next || !is(body, "{")) {
        unmodeled(c);
        if (p->lint && is(body, "{"))
          nested(c, body->child, NULL);
      } else
        bind(c, name, record(c, body, false), true, false);
      t = body->next;
      continue;
    }
    if (is(t, "type")) {
      Token *stop = semicolon(t, end);
      if (is(name->next, "="))
        bind(c, name, annotation(c, name->next->next, stop), true, false);
      else
        unmodeled(c);
      t = after(stop);
      continue;
    }
    if (is(t, "function") || (is(t, "async") && is(name, "function"))) {
      t = declaration(c, t, end, ambient);
      continue;
    }
    if (exported_decl && is(t, "{")) {
      unmodeled(c);
      t = after(semicolon(t, end));
      continue;
    }
    if (is(t, "{")) {
      exits |= statements(c, t->child, NULL);
      t = t->next;
      continue;
    }
    if (is(t, "if") && is(name, "(")) {
      Token *body = name->next, *stop = body_end(body, end);
      Context yes = *c;
      if (!p->lint)
        narrow(&yes, name->child);
      else
        nested(c, name->child, NULL);
      bool done = statements(&yes, body, stop);
      t = stop;
      if (is(t, "else")) {
        body = t->next;
        if (is(body, "if")) {
          unmodeled(c);
          t = body;
          continue;
        }
        stop = body_end(body, end);
        bool other = statements(c, body, stop);
        exits |= done && other;
        t = stop;
      }
      continue;
    }
    if (is(t, "for") || is(t, "switch") || is(t, "while") || is(t, "catch") || is(t, "do") || is(t, "try") ||
        is(t, "finally")) {
      unmodeled(c);
      if (is(name, "(")) {
        if (p->lint)
          nested(c, name->child, NULL);
        name = name->next;
      }
      t = name;
      continue;
    }
    if (is(t, "case") || is(t, "default")) {
      unmodeled(c);
      t = find(t, end, ":")->next;
      continue;
    }
    Token *stop = semicolon(t, end);
    if (is(t, "debugger")) {
      if (p->debugger)
        diagnostic(c, t, 0, "no-debugger", "Unexpected debugger statement.");
      t = name;
      continue;
    }
    if (is(t, "const") || is(t, "let")) {
      Token *init = find(name, stop, "=");
      Type expected = is(name->next, ":") ? annotation(c, name->next->next, init) : BAD;
      if (name->kind != WORD || (!is(name->next, ":") && name->next != init))
        unmodeled(c);
      Type actual = BAD;
      if (is(init, "=")) {
        actual = expression(c, init->next, stop);
        if (p->lint)
          nested(c, init->next, stop);
        if (c->ir->kinds[expected] == PULSEC_TK_LITERAL && init->next->kind == STRING && !more(init->next->next, stop))
          actual = literal_type(c, init->next, NULL);
        if (expected)
          check(c, name, actual, expected);
      } else if (!ambient || !expected)
        unmodeled(c);
      bind(c, name, expected ? expected : actual, false, is(t, "let"));
    } else if (is(t, "return")) {
      if (!c->in_function)
        unmodeled(c);
      if (p->lint)
        nested(c, name, stop);
      if (!p->lint || c->inferred) {
        Type value = more(name, stop) ? expression(c, name, stop) : VOID;
        if (c->async && thenable(c->ir, value, 0))
          value = (Type)c->ir->masks[value];
        if (c->inferred) {
          if (!value) {
            *c->failed_return = true;
            unmodeled(c);
          } else
            *c->inferred = *c->inferred ? pair(c, *c->inferred, value, false) : value;
        } else
          check(c, t, value, c->result);
      }
      exits = true;
    } else if (is(t, "break") || is(t, "continue") || is(t, "throw") || exported_decl) {
      unmodeled(c);
      if (p->lint)
        nested(c, t, stop);
    } else if (p->lint) {
      if (p->floating && floating(c, t, stop))
        diagnostic(c, t, 0, "no-floating-promises", "Handle this promise or explicitly discard it with void.");
      nested(c, t, stop);
    } else if (is(name, "=")) {
      Binding *b = lookup(c, t->text, false);
      if (!b || !b->mutable)
        decline(c);
      else
        check(c, t, expression(c, name->next, stop), b->type);
    } else if (!expression(c, t, stop))
      decline(c);
    if (stop == t) {
      decline(c);
      break;
    }
    t = after(stop);
  }
  return exits;
}
void check_module(const Project *p, Module *m, Arena *scratch) {
  if (m->syntax_error)
    return;
  if (!p->lint && (m->unresolved || strstr(m->source, "@ts-expect-error") || strstr(m->source, "@ts-ignore") ||
                   strstr(m->source, "@ts-nocheck") || strstr(m->source, "<reference ")))
    m->unsupported = true;
  if (p->lint && !p->floating && !strstr(m->source, "debugger"))
    return;
  Context c = {.project = p, .m = m, .scratch = scratch, .ir = NEW(scratch, IR)};
  /* Only the builtin prefix is live. Local entries start zeroed in scratch. */
  c.ir->count = library.count;
#define COPY_PREFIX(field) memcpy(c.ir->field, library.field, FIRST_LOCAL * sizeof(library.field[0]))
  COPY_PREFIX(kinds);
  COPY_PREFIX(a);
  COPY_PREFIX(b);
  COPY_PREFIX(masks);
  COPY_PREFIX(names);
#undef COPY_PREFIX
  statements(&c, m->tokens, NULL);
}
