#include "types.h"
#include "diag.h"
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>

typedef struct Binding Binding;
struct Binding {
  const char *name;
  TypeId type;
  bool writable;
  Binding *next;
  bool interface_decl;
  uint32_t declaration;
};
typedef struct {
  TypeGraph graph;
  Project *project;
  Module *module;
  size_t index;
  V2Exports *modules;
  const V2Ast *ast;
  const V2Snapshot *lib;
  const char *source;
  const char **spellings;
  Binding *values, *types, *functions;
  Signature **signatures;
  bool *checked;
  FlowNode *flow;
  Report **tail;
  TypeId expected, inferred, self;
  unsigned depth, loops, switches, open, inferring;
  Binding *scope;
  bool trace;
  unsigned annotation_depth;
  bool in_function, terminated, async;
} Checker;

static V2AstNode node(Checker *c, uint32_t i) { return c->ast->nodes[i]; }
static uint32_t child(Checker *c, uint32_t i, uint32_t j) {
  return c->ast->children[node(c, i).first_child + j];
}
static const char *text(Checker *c, uint32_t i) {
  if (c->spellings[i])
    return c->spellings[i];
  V2Atom a = c->ast->atoms[i];
  char *s = alloc_zero(c->graph.arena, a.length + 1);
  memcpy(s, c->source + a.start, a.length);
  c->spellings[i] = s;
  return s;
}
static Binding *find(Binding *list, const char *name) {
  for (; list; list = list->next)
    if (eq(list->name, name))
      return list;
  return NULL;
}
static void push(Checker *c, Binding **list, const char *name, TypeId type, bool writable) {
  Binding *b = NEW(c->graph.arena, Binding);
  *b = (Binding){name, type, writable, *list, false};
  *list = b;
}
static void flow(Checker *c, FlowKind kind, uint32_t i, FlowNode *other) {
  FlowNode *next = NEW(c->graph.arena, FlowNode);
  *next = (FlowNode){kind, i, c->flow, other};
  c->flow = next;
}
static TypeId widen(Checker *c, TypeId t) {
  V2Type type = c->graph.types[t];
  return type.kind == TYPE_LITERAL ? type.base : t;
}
static Property *member(V2Type type, const char *name) {
  for (Property *p = type.properties; p; p = p->next)
    if (eq(p->name, name))
      return p;
  return NULL;
}

static const char *display_at(Checker *c, TypeId id, unsigned depth) {
  if (depth > 16)
    return NULL;
  static const char *const names[] = {NULL, NULL, "never", "unknown", "void", "undefined", "null",
                                     "boolean", "number", "string"};
  if (c->graph.types[id].kind == TYPE_LITERAL && !c->graph.types[id].fresh)
    return format(c->graph.arena, "\"%s\"", c->graph.types[id].literal);
  id = widen(c, id);
  if (id < sizeof names / sizeof *names)
    return names[id];
  V2Type t = c->graph.types[id];
  if (t.kind == TYPE_ENUM || t.kind == TYPE_LIB)
    return t.literal;
  if (t.kind == TYPE_TUPLE) {
    const char *list = "";
    for (uint32_t k = 0; k < t.count; k++) {
      const char *part = display_at(c, t.members[k], depth + 1);
      if (!part)
        return NULL;
      list = format(c->graph.arena, "%s%s%s", list, k ? ", " : "", part);
    }
    return format(c->graph.arena, "[%s]", list);
  }
  if (t.kind == TYPE_PROMISE || t.kind == TYPE_ARRAY) {
    const char *inner = display_at(c, t.base, depth + 1);
    return inner ? format(c->graph.arena, t.kind == TYPE_PROMISE ? "Promise<%s>" : t.readonly ? "readonly %s[]" : "%s[]", inner) : NULL;
  }
  if (t.kind == TYPE_RECORD && !t.base && !t.signature) {
    if (t.literal)
      return t.literal;
    const char *body = "";
    for (Property *p = t.properties; p; p = p->next) {
      const char *part = display_at(c, p->type, depth + 1);
      if (!part)
        return NULL;
      body = format(c->graph.arena, "%s%s%s: %s; %s", p->readonly ? "readonly " : "",
                    p->name, p->optional ? "?" : "", part, body);
    }
    return *body ? format(c->graph.arena, "{ %s}", body) : "{}";
  }
  if (t.kind != TYPE_UNION)
    return NULL;
  const char *result = NULL;
  for (uint32_t i = 0; i < t.count; i++) {
    const char *part = display_at(c, t.display[i], depth + 1);
    if (!part)
      return NULL;
    result = result ? format(c->graph.arena, "%s | %s", result, part) : part;
  }
  return result;
}
static const char *display(Checker *c, TypeId id) { return display_at(c, id, 0); }

static V2Diag *location(Checker *c, uint32_t i) {
  uint32_t pos = c->ast->atoms[i].start, start = 0, line = 1;
  for (uint32_t j = 0; j < pos; j++)
    if (c->source[j] == '\n' || (c->source[j] == '\r' && c->source[j + 1] != '\n')) {
      line++;
      start = j + 1;
    }
  V2Diag *d = NEW(c->graph.arena, V2Diag);
  *d = (V2Diag){.file_name = c->module->path, .line = line,
                .column = 1 + v2_utf16(c->source + start, pos - start)};
  return d;
}

static void related(Checker *c, Report *r, const V2Diag *origin, int code, const char *message) {
  if (!origin || !r || !r->diagnostic || r->diagnostic->related_count)
    return;
  V2Diag *note = NEW(c->graph.arena, V2Diag);
  *note = *origin;
  note->category = V2_CAT_MESSAGE;
  note->code = code;
  note->message = message;
  r->diagnostic->related = note;
  r->diagnostic->related_count = 1;
}

static TypeId diagnostic(Checker *c, uint32_t i, int code, const char *message) {
  V2Diag *d = location(c, i);
  d->code = code;
  d->message = message;
  Token *at = NEW(c->graph.arena, Token);
  at->line = d->line;
  at->column = d->column;
  Report *r = NEW(c->graph.arena, Report);
  *r = (Report){.at = at, .code = code, .message = message, .diagnostic = d};
  *c->tail = r;
  c->tail = &r->next;
  return TYPE_ERROR;
}

static TypeId annotation(Checker *, uint32_t);
static bool global(Checker *c, const char *name, uint32_t space) {
  return (v2_spaces(c->lib, v2_lookup(c->lib, name), c->project->active_libs) & space) != 0;
}

static TypeId pair(Checker *c, TypeId a, TypeId b) {
  return v2_union(&c->graph, (TypeId[]){a, b}, 2);
}

static TypeId without(Checker *c, TypeId t, TypeId remove) {
  if (t == remove)
    return TYPE_NEVER;
  V2Type type = c->graph.types[t];
  if (type.kind != TYPE_UNION)
    return t;
  TypeId *items = alloc_zero(c->graph.arena, type.count * sizeof *items);
  uint32_t n = 0;
  for (uint32_t j = 0; j < type.count; j++)
    if (type.display[j] != remove)
      items[n++] = type.display[j];
  return v2_union(&c->graph, items, n);
}

static TypeId string_type(Checker *c, V2TypeKind kind, const char *value) {
  for (uint32_t j = TYPE_LITERAL; j < c->graph.count; j++) {
    V2Type t = c->graph.types[j];
    if (t.kind == kind && t.base == TYPE_STRING && !t.fresh && eq(t.literal, value))
      return j;
  }
  return v2_type(&c->graph, (V2Type){.kind = kind, .base = TYPE_STRING, .literal = value});
}

static const char *slice(Checker *c, uint32_t i, unsigned left, unsigned right) {
  V2Atom a = c->ast->atoms[i];
  if (a.length < left + right)
    return NULL;
  size_t length = a.length - left - right;
  char *s = alloc_zero(c->graph.arena, length + 1);
  memcpy(s, c->source + a.start + left, length);
  return strchr(s, '\\') ? NULL : s;
}

/* Apply a case intrinsic or append a finite suffix to a numeric placeholder. */
static TypeId map_strings(Checker *c, TypeId input, const char *intrinsic, const char *prefix) {
  bool upper = intrinsic && eq(intrinsic, "Uppercase"), lower = intrinsic && eq(intrinsic, "Lowercase");
  if (intrinsic && ((!upper && !lower && !eq(intrinsic, "Capitalize")) ||
                    !global(c, intrinsic, SYM_TYPE) || find(c->types, intrinsic)))
    return TYPE_POISON;
  V2Type t = c->graph.types[input];
  uint32_t count = t.kind == TYPE_UNION ? t.count : 1;
  TypeId *items = alloc_zero(c->graph.arena, count * sizeof *items);
  size_t length = prefix ? strlen(prefix) : 0;
  for (uint32_t j = 0; j < count; j++) {
    V2Type part = c->graph.types[t.kind == TYPE_UNION ? t.display[j] : input];
    if (part.kind != TYPE_LITERAL || part.base != TYPE_STRING)
      return TYPE_POISON;
    char *s = alloc_zero(c->graph.arena, length + strlen(part.literal) + 1);
    if (prefix)
      memcpy(s, prefix, length);
    strcpy(s + length, part.literal);
    if (intrinsic)
      for (size_t k = 0; s[k]; k++) {
        if ((unsigned char)s[k] > 127)
          return TYPE_POISON;
        if (lower)
          s[k] = tolower((unsigned char)s[k]);
        else if (upper || k == 0)
          s[k] = toupper((unsigned char)s[k]);
      }
    items[j] = string_type(c, intrinsic ? TYPE_LITERAL : TYPE_TEMPLATE, s);
  }
  return v2_union(&c->graph, items, count);
}

static TypeId function_type(Checker *, uint32_t);
static TypeId record(Checker *c, uint32_t i, uint32_t first) {
  Property *props = NULL;
  Signature *callable = NULL;
  for (uint32_t j = first; j < node(c, i).child_count; j++) {
    uint32_t p = child(c, i, j);
    V2AstNode n = node(c, p);
    if (n.kind == KCallSignature) {
      TypeId type = function_type(c, p);
      if (callable || type == TYPE_POISON)
        return TYPE_POISON;
      callable = c->graph.types[type].signature;
      continue;
    }
    if (n.kind == KMethodSignature && n.child_count >= 2 && node(c, child(c, p, 0)).kind == KIdentifier) {
      TypeId type = function_type(c, p);
      if (type == TYPE_POISON)
        return TYPE_POISON;
      Property *prop = NEW(c->graph.arena, Property);
      *prop = (Property){text(c, child(c, p, 0)), type, props, false};
      props = prop;
      continue;
    }
    if (n.kind != KPropertySignature || n.child_count < 2)
      return TYPE_POISON;
    bool ro = node(c, child(c, p, 0)).kind == KReadonlyKeyword;
    bool optional = n.child_count == 3u + ro;
    if ((!optional && n.child_count != 2u + ro) ||
        (optional && node(c, child(c, p, ro + 1)).kind != KQuestionToken))
      return TYPE_POISON;
    uint32_t key = child(c, p, ro);
    const char *name = text(c, key);
    if (node(c, key).kind == KComputedPropertyName && node(c, key).child_count == 1) {
      Binding *b = find(c->values, text(c, child(c, key, 0)));
      if (!b || c->graph.types[b->type].kind != TYPE_UNIQUE)
        return TYPE_POISON;
      name = format(c->graph.arena, "[%u]", b->type);
    } else if (node(c, key).kind != KIdentifier)
      return TYPE_POISON;
    for (Property *q = props; q; q = q->next)
      if (eq(q->name, name))
        return TYPE_POISON;
    TypeId type = annotation(c, child(c, p, n.child_count - 1));
    if (optional)
      type = pair(c, type, TYPE_UNDEFINED);
    if (type == TYPE_POISON)
      return TYPE_POISON;
    Property *prop = NEW(c->graph.arena, Property);
    *prop = (Property){name, type, props, optional, ro, location(c, child(c, p, ro))};
    props = prop;
  }
  return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = props, .signature = callable});
}

static TypeId template_type(Checker *c, uint32_t i) {
  uint32_t count = node(c, i).child_count;
  if ((count != 2 && count != 3) || !eq(text(c, child(c, i, 0)), "`${"))
    return TYPE_POISON;
  uint32_t first = child(c, i, 1);
  if (node(c, first).child_count != 2 || annotation(c, child(c, first, 0)) != TYPE_NUMBER)
    return TYPE_POISON;
  const char *literal = slice(c, child(c, first, 1), 1, count == 2 ? 1 : 2);
  if (!literal)
    return TYPE_POISON;
  if (count == 2)
    return string_type(c, TYPE_TEMPLATE, literal);
  uint32_t second = child(c, i, 2);
  if (node(c, second).child_count != 2 || !eq(text(c, child(c, second, 1)), "}`"))
    return TYPE_POISON;
  return map_strings(c, annotation(c, child(c, second, 0)), NULL, literal);
}

static TypeId keys(Checker *c) {
  return v2_union(&c->graph, (TypeId[]){TYPE_STRING, TYPE_NUMBER, TYPE_SYMBOL}, 3);
}

static TypeId array_of(Checker *c, TypeId element) {
  if (element == TYPE_POISON)
    return TYPE_POISON;
  for (uint32_t j = TYPE_LITERAL; j < c->graph.count; j++)
    if (c->graph.types[j].kind == TYPE_ARRAY && !c->graph.types[j].readonly && c->graph.types[j].base == element)
      return j;
  return v2_type(&c->graph, (V2Type){.kind = TYPE_ARRAY, .base = element});
}

static TypeId library_type(Checker *c, const char *name) {
  if (!global(c, name, SYM_TYPE))
    return TYPE_POISON;
  for (uint32_t i = TYPE_LITERAL; i < c->graph.count; i++)
    if (c->graph.types[i].kind == TYPE_LIB && eq(c->graph.types[i].literal, name))
      return i;
  return v2_type(&c->graph, (V2Type){.kind = TYPE_LIB, .literal = name});
}

static bool binary_view(const char *name) {
  return eq(name, "Uint8Array") || eq(name, "ArrayBuffer");
}

static bool codec(const char *name) {
  return eq(name, "TextEncoder") || eq(name, "TextDecoder");
}

static TypeId promise(Checker *c, TypeId inner) {
  if (inner == TYPE_POISON || !global(c, "Promise", SYM_TYPE))
    return TYPE_POISON;
  return v2_type(&c->graph, (V2Type){.kind = TYPE_PROMISE, .base = inner});
}

static TypeId awaited(Checker *c, TypeId id) {
  while (c->graph.types[id].kind == TYPE_PROMISE)
    id = c->graph.types[id].base;
  V2Type t = c->graph.types[id];
  if (t.kind == TYPE_UNION) {
    TypeId *parts = alloc_zero(c->graph.arena, t.count * sizeof *parts);
    for (uint32_t j = 0; j < t.count; j++)
      parts[j] = awaited(c, t.display[j]);
    return v2_union(&c->graph, parts, t.count);
  }
  if (t.kind == TYPE_PARAMETER || t.kind == TYPE_DEFERRED || member(t, "then"))
    return TYPE_POISON;
  return id;
}

static TypeId bound(Checker *c, TypeId id) {
  for (unsigned depth = 0; depth < 32; depth++) {
    V2Type type = c->graph.types[id];
    if (type.kind != TYPE_PARAMETER)
      return id;
    id = type.base;
  }
  return TYPE_POISON;
}

static TypeId type_parameter(Checker *c, uint32_t i) {
  V2AstNode n = node(c, i);
  if (n.kind != KTypeParameter || (n.child_count != 1 && n.child_count != 2) ||
      node(c, child(c, i, 0)).kind != KIdentifier)
    return TYPE_POISON;
  if (n.child_count == 2) {
    V2LexerState l = {.s = c->source, .size = n.end, .end = node(c, child(c, i, 0)).end};
    v2_next(&l);
    if (l.kind != KExtendsKeyword && l.kind != KInKeyword)
      return TYPE_POISON;
  }
  TypeId constraint = n.child_count == 2 ? annotation(c, child(c, i, 1)) : TYPE_UNKNOWN;
  if (constraint == TYPE_POISON)
    return TYPE_POISON;
  TypeId type = v2_type(&c->graph, (V2Type){.kind = TYPE_PARAMETER, .base = constraint});
  push(c, &c->types, text(c, child(c, i, 0)), type, false);
  return type;
}

static TypeId function_type(Checker *c, uint32_t i) {
  uint32_t count = node(c, i).child_count;
  if (!count)
    return TYPE_POISON;
  Signature *sig = NEW(c->graph.arena, Signature);
  sig->parameters = alloc_zero(c->graph.arena, count * sizeof *sig->parameters);
  sig->implementation = true;
  sig->origin = location(c, i);
  Binding *saved = c->types;
  uint32_t j = node(c, i).kind == KMethodSignature;
  for (; j + 1 < count && node(c, child(c, i, j)).kind == KTypeParameter; j++) {
    TypeId t = type_parameter(c, child(c, i, j));
    if (t == TYPE_POISON)
      return TYPE_POISON;
    sig->generic = true;
  }
  for (; j + 1 < count; j++) {
    uint32_t param = child(c, i, j);
    uint32_t arity = node(c, param).child_count;
    if (node(c, param).kind != KParameter || (arity != 2 && arity != 3))
      return TYPE_POISON;
    bool rest = node(c, child(c, param, 0)).kind == KDotDotDotToken;
    if ((rest && (arity != 3 || j + 2 != count)) || node(c, child(c, param, rest)).kind != KIdentifier)
      return TYPE_POISON;
    if (!sig->count)
      sig->first_name = text(c, child(c, param, rest));
    TypeId type = annotation(c, child(c, param, arity - 1));
    if (type == TYPE_POISON)
      return TYPE_POISON;
    if (rest) {
      if (c->graph.types[bound(c, type)].kind != TYPE_ARRAY)
        return TYPE_POISON;
      sig->rest = true;
    } else if (arity == 3) {
      if (node(c, child(c, param, 1)).kind != KQuestionToken)
        return TYPE_POISON;
      type = pair(c, type, TYPE_UNDEFINED);
    } else if (sig->required++ != sig->count)
      return TYPE_POISON;
    sig->parameters[sig->count++] = type;
  }
  sig->result = annotation(c, child(c, i, count - 1));
  c->types = saved;
  if (sig->result == TYPE_POISON)
    return TYPE_POISON;
  return v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = sig});
}

static TypeId combine_records(Checker *c, TypeId a, TypeId b, bool omit) {
  V2Type left = c->graph.types[a], right = c->graph.types[b];
  if (left.kind != TYPE_RECORD || left.base || (omit ? v2_relate(&c->graph, b, TYPE_STRING) != REL_TRUE :
      right.kind != TYPE_RECORD || right.base))
    return TYPE_POISON;
  Property *head = omit ? NULL : right.properties;
  for (Property *p = left.properties; p; p = p->next) {
    if (omit && v2_relate(&c->graph, string_type(c, TYPE_LITERAL, p->name), b) == REL_TRUE)
      continue;
    for (Property *q = head; q; q = q->next)
      if (eq(p->name, q->name))
        return TYPE_POISON;
    Property *copy = NEW(c->graph.arena, Property);
    *copy = *p;
    copy->next = head;
    head = copy;
  }
  return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = head});
}

/* Keep open conditional types as syntax with checked operands. An operation
   requiring their concrete value must first resolve the substitution. */
static TypeId deferred(Checker *c, uint32_t i, TypeId *args, uint32_t count) {
  for (uint32_t k = 0; k < count; k++)
    if (args[k] == TYPE_POISON)
      return TYPE_POISON;
  return v2_type(&c->graph, (V2Type){.kind = TYPE_DEFERRED, .aliasSymbol = i,
      .aliasTypeArguments = args, .aliasCount = count});
}

static TypeId open_type(Checker *c, uint32_t i) {
  V2AstNode n = node(c, i);
  if (!c->open || !n.child_count)
    return TYPE_POISON;
  Binding *saved = c->types;
  TypeId *args = alloc_zero(c->graph.arena, n.child_count * sizeof *args);
  uint32_t count = 0;
  if (n.kind == KConditionalType) {
    if (n.child_count != 4)
      return TYPE_POISON;
    args[0] = annotation(c, child(c, i, 0));
    c->inferring++;
    args[1] = annotation(c, child(c, i, 1));
    c->inferring--;
    uint32_t test = child(c, i, 0);
    if (node(c, test).kind == KTypeReference && node(c, test).child_count == 1 &&
        c->graph.types[args[0]].kind == TYPE_PARAMETER && args[1] != TYPE_POISON) {
      TypeId narrowed = v2_type(&c->graph, (V2Type){.kind = TYPE_PARAMETER, .base = args[1]});
      push(c, &c->types, text(c, child(c, test, 0)), narrowed, false);
    }
    args[2] = annotation(c, child(c, i, 2));
    c->types = saved;
    args[3] = annotation(c, child(c, i, 3));
    count = 4;
  } else if (n.kind == KMappedType) {
    uint32_t j = node(c, child(c, i, 0)).kind == KMinusToken;
    if (n.child_count != j + 2)
      return TYPE_POISON;
    args[0] = type_parameter(c, child(c, i, j));
    args[1] = annotation(c, child(c, i, j + 1));
    count = 2;
    c->types = saved;
  } else {
    if ((n.kind == KTupleType || n.kind == KRestType) && !c->inferring)
      return TYPE_POISON;
    for (; count < n.child_count; count++)
      args[count] = annotation(c, child(c, i, count));
  }
  TypeId result = deferred(c, i, args, count);
  if (result != TYPE_POISON) {
    if (n.kind == KMappedType)
      c->graph.types[result].base = TYPE_OBJECT;
    else if (n.kind == KIntersectionType) {
      for (uint32_t k = 0; k < count; k++)
        if (c->graph.types[args[k]].base == TYPE_OBJECT)
          c->graph.types[result].base = TYPE_OBJECT;
    } else if (n.kind == KConditionalType) {
      bool objects = true;
      for (uint32_t k = 2; k < 4; k++) {
        V2Type branch = c->graph.types[bound(c, args[k])];
        if (branch.kind != TYPE_RECORD && !(branch.kind == TYPE_DEFERRED && branch.base == TYPE_OBJECT))
          objects = false;
      }
      if (objects)
        c->graph.types[result].base = TYPE_OBJECT;
    }
  }
  return result;
}

/* Recognize homomorphic transforms by their bound names and AST shape.
   Only the identity and recursive indexed access bodies are reduced here. */
static bool reference_to(Checker *c, uint32_t i, const char *name) {
  return node(c, i).kind == KTypeReference && node(c, i).child_count == 1 &&
         node(c, child(c, i, 0)).kind == KIdentifier && eq(text(c, child(c, i, 0)), name);
}

static bool mapped_alias(Checker *c, uint32_t i, uint32_t first, TypeId id, uint32_t body) {
  uint32_t parameter = child(c, i, first);
  if (node(c, parameter).child_count != 1)
    return false;
  const char *name = text(c, child(c, parameter, 0));
  bool recursive = node(c, body).kind == KConditionalType;
  if (recursive) {
    if (node(c, body).child_count != 4 || !reference_to(c, child(c, body, 0), name) ||
        node(c, child(c, body, 1)).kind != KObjectKeyword || !reference_to(c, child(c, body, 3), name))
      return false;
    body = child(c, body, 2);
  }
  if (node(c, body).kind != KMappedType || node(c, body).child_count != 3)
    return false;
  uint16_t modifier = node(c, child(c, body, 0)).kind;
  if (modifier != KReadonlyKeyword && modifier != KMinusToken)
    return false;
  uint32_t key = child(c, body, 1), value = child(c, body, 2);
  if (node(c, key).kind != KTypeParameter || node(c, key).child_count != 2)
    return false;
  const char *index = text(c, child(c, key, 0));
  uint32_t keys = child(c, key, 1);
  if (eq(name, index) || node(c, keys).kind != KTypeOperator || strncmp(text(c, keys), "keyof", 5) ||
      node(c, keys).child_count != 1 || !reference_to(c, child(c, keys, 0), name))
    return false;
  if (recursive) {
    if (node(c, value).kind != KTypeReference || node(c, value).child_count != 2 ||
        !eq(text(c, child(c, value, 0)), text(c, child(c, i, first - 1))))
      return false;
    value = child(c, value, 1);
  }
  if (node(c, value).kind != KIndexedAccessType || node(c, value).child_count != 2 ||
      !reference_to(c, child(c, value, 0), name) || !reference_to(c, child(c, value, 1), index))
    return false;
  c->graph.types[id].mapping = recursive ? MAP_DEEP : MAP_SHALLOW;
  c->graph.types[id].readonly = modifier == KReadonlyKeyword;
  return true;
}

typedef struct Mapping Mapping;
struct Mapping { TypeId source, result; Mapping *outer; };

static TypeId map_properties(Checker *c, TypeId source, V2Type rule, Mapping *path, unsigned depth) {
  if (depth >= 64 || source == TYPE_POISON)
    return TYPE_POISON;
  V2Type t = c->graph.types[source];
  if (source <= TYPE_STRING || t.kind == TYPE_LITERAL)
    return source;
  for (Mapping *m = path; m; m = m->outer)
    if (m->source == source)
      return m->result;
  if (t.kind == TYPE_UNION) {
    TypeId *items = alloc_zero(c->graph.arena, t.count * sizeof *items);
    for (uint32_t k = 0; k < t.count; k++)
      items[k] = map_properties(c, t.display[k], rule, path, depth + 1);
    return v2_union(&c->graph, items, t.count);
  }
  if (t.kind == TYPE_ARRAY) {
    t.readonly = rule.readonly;
    if (rule.mapping == MAP_DEEP)
      t.base = map_properties(c, t.base, rule, path, depth + 1);
    return t.base == TYPE_POISON ? TYPE_POISON : v2_type(&c->graph, t);
  }
  if (t.kind != TYPE_RECORD || t.base || t.signature)
    return TYPE_POISON;
  TypeId result = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD});
  if (result == TYPE_POISON)
    return TYPE_POISON;
  Mapping current = {source, result, path};
  Property *head = NULL, **tail = &head;
  for (Property *p = t.properties; p; p = p->next) {
    if (p->owner)
      return TYPE_POISON;
    Property *copy = NEW(c->graph.arena, Property);
    *copy = *p;
    copy->readonly = rule.readonly;
    if (rule.mapping == MAP_DEEP)
      copy->type = map_properties(c, p->type, rule, &current, depth + 1);
    if (copy->type == TYPE_POISON)
      return TYPE_POISON;
    *tail = copy;
    tail = &copy->next;
  }
  c->graph.types[result].properties = head;
  return result;
}

static TypeId alias_reference(Checker *c, uint32_t i, TypeId id) {
  V2Type alias = c->graph.types[id];
  if (alias.kind != TYPE_ALIAS || node(c, i).child_count != alias.aliasCount + 1)
    return TYPE_POISON;
  TypeId *args = alloc_zero(c->graph.arena, alias.aliasCount * sizeof *args);
  for (uint32_t j = 0; j < alias.aliasCount; j++) {
    TypeId arg = annotation(c, child(c, i, j + 1));
    if (arg == TYPE_POISON)
      return TYPE_POISON;
    TypeId constraint = alias.aliasTypeArguments[j];
    if (constraint && v2_relate(&c->graph, bound(c, arg), constraint) != REL_TRUE) {
      if (!c->open && alias.aliasCount == 1) {
        V2Type source = c->graph.types[arg], target = c->graph.types[constraint];
        Property *p = target.properties;
        Property *q = p ? member(source, p->name) : NULL;
        if (p && q && !p->next && !source.base && !target.base && display(c, arg) && display(c, constraint) &&
            display(c, q->type) && display(c, p->type) && v2_relate(&c->graph, q->type, p->type) == REL_FALSE)
          return diagnostic(c, child(c, i, j + 1), 2344, format(c->graph.arena,
              "Type '%s' does not satisfy the constraint '%s'.\n  Types of property '%s' are incompatible.\n    Type '%s' is not assignable to type '%s'.",
              display(c, arg), display(c, constraint), p->name, display(c, q->type), display(c, p->type)));
      }
      /* Both branches must be object types to satisfy an open any-valued index signature. */
      V2Type actual = c->graph.types[arg], expected = c->graph.types[constraint];
      if (!c->open || actual.kind != TYPE_DEFERRED || actual.base != TYPE_OBJECT ||
          expected.kind != TYPE_RECORD || expected.base != TYPE_ANY)
        return TYPE_POISON;
    }
    args[j] = arg;
  }
  if (alias.mapping)
    return map_properties(c, args[0], alias, NULL, 0);
  if (!c->open && alias.aliasCount == 1 && alias.base && alias.parameter) {
    V2Type body = c->graph.types[alias.base];
    if (body.kind == TYPE_DEFERRED && body.aliasCount == 4 && body.aliasTypeArguments[0] == alias.parameter &&
        args[0] != TYPE_ANY && args[0] != TYPE_NEVER && c->graph.types[args[0]].kind != TYPE_UNION) {
      Relation r = v2_relate(&c->graph, args[0], body.aliasTypeArguments[1]);
      if (r != REL_MAYBE) {
        TypeId branch = body.aliasTypeArguments[r == REL_TRUE ? 2 : 3];
        if (c->graph.types[branch].kind != TYPE_PARAMETER)
          return v2_instantiate(&c->graph, branch, (TypeMapper){alias.parameter, args[0]});
      }
    }
  }
  TypeId result = deferred(c, id, args, alias.aliasCount);
  if (result != TYPE_POISON && alias.base && c->graph.types[alias.base].base == TYPE_OBJECT)
    c->graph.types[result].base = TYPE_OBJECT;
  return result;
}

static TypeId generic_type(Checker *c, uint32_t i) {
  const char *name = text(c, child(c, i, 0));
  if (find(c->types, name) || !global(c, name, SYM_TYPE))
    return TYPE_POISON;
  TypeId a = annotation(c, child(c, i, 1)), b = annotation(c, child(c, i, 2));
  if (a == TYPE_POISON || b == TYPE_POISON)
    return TYPE_POISON;
  if (eq(name, "Record") && a == TYPE_NEVER)
    return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD});
  if (eq(name, "Record") && (a == TYPE_STRING || a == keys(c)))
    return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .base = b});
  if (eq(name, "Omit") && c->open && c->graph.types[a].kind == TYPE_PARAMETER &&
      v2_relate(&c->graph, b, keys(c)) == REL_TRUE) {
    TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
    args[0] = a;
    args[1] = b;
    return deferred(c, i, args, 2);
  }
  if (eq(name, "Omit"))
    return combine_records(c, a, b, true);
  return TYPE_POISON;
}

static TypeId lower_type(Checker *, uint32_t);
static TypeId annotation(Checker *c, uint32_t i) {
  if (c->annotation_depth >= 128)
    return TYPE_POISON;
  c->annotation_depth++;
  TypeId result = lower_type(c, i);
  c->annotation_depth--;
  if (result == TYPE_POISON && c->trace)
    fprintf(stderr, "Unsupported annotation %s at %u: %.65s\n", v2_kind_name(node(c, i).kind),
            node(c, i).pos, text(c, i));
  return result;
}

static TypeId lower_type(Checker *c, uint32_t i) {
  V2AstNode n = node(c, i);
  switch (n.kind) {
  case KThisType: return c->self ? c->self : TYPE_POISON;
  case KStringKeyword: return TYPE_STRING;
  case KNumberKeyword: return TYPE_NUMBER;
  case KBooleanKeyword: return TYPE_BOOLEAN;
  case KUnknownKeyword: return TYPE_UNKNOWN;
  case KNeverKeyword: return TYPE_NEVER;
  case KVoidKeyword: return TYPE_VOID;
  case KUndefinedKeyword: return TYPE_UNDEFINED;
  case KAnyKeyword: return TYPE_ANY;
  case KSymbolKeyword: return TYPE_SYMBOL;
  case KTupleType: {
    if (c->open)
      return open_type(c, i);
    TypeId *items = alloc_zero(c->graph.arena, (n.child_count + 1) * sizeof *items);
    for (uint32_t j = 0; j < n.child_count; j++) {
      items[j] = annotation(c, child(c, i, j));
      if (items[j] == TYPE_POISON)
        return TYPE_POISON;
    }
    return v2_type(&c->graph, (V2Type){.kind = TYPE_TUPLE, .members = items, .count = n.child_count});
  }
  case KConditionalType: case KMappedType: case KRestType: return open_type(c, i);
  case KInferType:
    return c->inferring && n.child_count == 1 ? type_parameter(c, child(c, i, 0)) : TYPE_POISON;
  case KArrayType:
    return n.child_count == 1 ? array_of(c, annotation(c, child(c, i, 0))) : TYPE_POISON;
  case KTypeOperator: {
    if (n.child_count == 1 && !strncmp(text(c, i), "readonly", 8)) {
      TypeId array = annotation(c, child(c, i, 0));
      V2Type t = c->graph.types[array];
      if (t.kind != TYPE_ARRAY)
        return TYPE_POISON;
      t.readonly = true;
      return v2_type(&c->graph, t);
    }
    if (n.child_count != 1 || strncmp(text(c, i), "keyof", 5))
      return TYPE_POISON;
    TypeId t = bound(c, annotation(c, child(c, i, 0)));
    return c->graph.types[t].kind == TYPE_RECORD && c->graph.types[t].base ? keys(c) : TYPE_POISON;
  }
  case KIndexedAccessType: {
    if (n.child_count != 2)
      return TYPE_POISON;
    TypeId t = bound(c, annotation(c, child(c, i, 0)));
    TypeId key = bound(c, annotation(c, child(c, i, 1)));
    V2Type obj = c->graph.types[t];
    if (obj.kind == TYPE_RECORD && c->graph.types[key].kind == TYPE_LITERAL) {
      Property *p = member(obj, c->graph.types[key].literal);
      return p && !p->owner ? p->type : TYPE_POISON;
    }
    if (obj.kind != TYPE_RECORD || !obj.base || v2_relate(&c->graph, key, keys(c)) != REL_TRUE)
      return TYPE_POISON;
    return obj.base;
  }
  case KFunctionType: return function_type(c, i);
  case KTypeLiteral:
    if (n.child_count == 1) {
      uint32_t sig = child(c, i, 0);
      if (node(c, sig).kind == KConstructSignature && node(c, sig).child_count == 1 &&
          node(c, child(c, sig, 0)).kind == KAnyKeyword)
        return TYPE_CONSTRUCTOR;
    }
    return record(c, i, 0);
  case KIntersectionType: {
    if (c->open) {
      TypeId t = open_type(c, i);
      if (t == TYPE_POISON)
        return t;
      for (uint32_t k = 0; k < n.child_count; k++)
        if (c->graph.types[t].aliasTypeArguments[k] != keys(c))
          return t;
      return keys(c);
    }
    if (n.child_count != 2)
      return TYPE_POISON;
    TypeId a = annotation(c, child(c, i, 0)), b = annotation(c, child(c, i, 1));
    return combine_records(c, a, b, false);
  }
  case KTemplateLiteralType: return template_type(c, i);
  case KLiteralType: {
    if (n.child_count == 1 && node(c, child(c, i, 0)).kind == KNullKeyword)
      return TYPE_NULL;
    if (n.child_count != 1 || node(c, child(c, i, 0)).kind != KStringLiteral)
      return TYPE_POISON;
    const char *value = slice(c, child(c, i, 0), 1, 1);
    return value ? string_type(c, TYPE_LITERAL, value) : TYPE_POISON;
  }
  case KTypeReference: {
    if (!n.child_count || node(c, child(c, i, 0)).kind != KIdentifier)
      return TYPE_POISON;
    const char *ref = text(c, child(c, i, 0));
    Binding *resolved = find(c->types, ref);
    if (resolved && c->graph.types[resolved->type].kind == TYPE_RECORD && c->graph.types[resolved->type].parameter) {
      if (n.child_count != 2)
        return TYPE_POISON;
      TypeId param = c->graph.types[resolved->type].parameter;
      TypeId arg = annotation(c, child(c, i, 1));
      if (arg == param)
        return resolved->type;
      if (arg == TYPE_POISON || v2_relate(&c->graph, arg, c->graph.types[param].base) != REL_TRUE)
        return TYPE_POISON;
      TypeId instance = v2_instantiate(&c->graph, resolved->type, (TypeMapper){param, arg});
      const char *actual = display(c, arg);
      if (instance != TYPE_POISON && actual)
        c->graph.types[instance].literal = format(c->graph.arena, "%s<%s>", ref, actual);
      return instance;
    }
    if (resolved && c->graph.types[resolved->type].kind == TYPE_ALIAS)
      return alias_reference(c, i, resolved->type);
    if (!resolved && global(c, ref, SYM_TYPE)) {
      if (n.child_count == 2 && eq(ref, "Array"))
        return array_of(c, annotation(c, child(c, i, 1)));
      if (n.child_count == 2 && eq(ref, "Promise") && !c->open)
        return promise(c, annotation(c, child(c, i, 1)));
      if (n.child_count == 2 && eq(ref, "Promise") && c->open) {
        TypeId *arg = NEW(c->graph.arena, TypeId);
        *arg = annotation(c, child(c, i, 1));
        return deferred(c, i, arg, 1);
      }
      if (n.child_count == 1 && (binary_view(ref) || codec(ref) || eq(ref, "CryptoKey") ||
          eq(ref, "Crypto") || eq(ref, "SubtleCrypto")))
        return library_type(c, ref);
      if (n.child_count == 1 && eq(ref, "RegExp"))
        return TYPE_REGEXP;
      if (n.child_count == 1 && eq(ref, "Function") && c->open)
        return deferred(c, i, NULL, 0);
    }
    if (n.child_count == 3 && node(c, child(c, i, 0)).kind == KIdentifier)
      return generic_type(c, i);
    if (n.child_count == 2 && node(c, child(c, i, 0)).kind == KIdentifier)
      return map_strings(c, annotation(c, child(c, i, 1)), text(c, child(c, i, 0)), NULL);
    if (n.child_count != 1 || node(c, child(c, i, 0)).kind != KIdentifier)
      return TYPE_POISON;
    const char *name = text(c, child(c, i, 0));
    Binding *b = find(c->types, name);
    if (!b && eq(name, "Date") && global(c, name, SYM_TYPE))
      return TYPE_DATE;
    return b ? b->type : TYPE_POISON;
  }
  case KUnionType: {
    TypeId *items = alloc_zero(c->graph.arena, n.child_count * sizeof *items);
    for (uint32_t j = 0; j < n.child_count; j++)
      items[j] = annotation(c, child(c, i, j));
    return v2_union(&c->graph, items, n.child_count);
  }
  default: return TYPE_POISON;
  }
}

static bool statement(Checker *, uint32_t);
static TypeId synth_expr(Checker *, uint32_t);
static TypeId check_type(Checker *c, uint32_t at, TypeId got, TypeId want, bool argument) {
  Relation rel = v2_relate(&c->graph, got, want);
  if (rel == REL_MAYBE)
    return TYPE_POISON;
  if (rel == REL_TRUE)
    return got;
  const char *from = display(c, got), *to = display(c, want);
  if (argument && c->graph.types[got].kind == TYPE_LITERAL &&
      (want == TYPE_NEVER || c->graph.types[want].kind == TYPE_UNION))
    from = c->graph.types[got].literal;
  if (!from || !to)
    return TYPE_POISON;
  const char *message = format(c->graph.arena, argument ?
      "Argument of type '%s' is not assignable to parameter of type '%s'." :
      "Type '%s' is not assignable to type '%s'.", from, to);
  V2Type source = c->graph.types[got];
  V2Type target = c->graph.types[want];
  if (source.kind == TYPE_PROMISE && target.kind == TYPE_PROMISE)
    message = format(c->graph.arena, "%s\n  Type '%s' is not assignable to type '%s'.",
                     message, display(c, source.base), display(c, target.base));
  if (source.kind == TYPE_RECORD && target.kind == TYPE_RECORD && !source.fresh && source.properties && target.properties) {
    bool weak = true;
    for (Property *p = target.properties; p; p = p->next)
      if (!p->optional || member(source, p->name))
        weak = false;
    if (weak)
      return diagnostic(c, at, 2559, format(c->graph.arena, "Type '%s' has no properties in common with type '%s'.", from, to));
  }
  if (source.kind == TYPE_UNION)
    for (uint32_t i = 0; i < source.count; i++)
      if (v2_relate(&c->graph, source.display[i], want) == REL_FALSE) {
        message = format(c->graph.arena, "%s\n  Type '%s' is not assignable to type '%s'.",
                         message, display(c, source.display[i]), to);
        break;
      }
  return diagnostic(c, at, argument ? 2345 : 2322, message);
}
static TypeId contextual_arrow(Checker *, uint32_t, Signature *);

static TypeId check_expr(Checker *, uint32_t, TypeId, uint32_t);
static TypeId initializer(Checker *c, uint32_t i, TypeId want, uint32_t at) {
  V2Type target = c->graph.types[want];
  V2AstNode n = node(c, i);
  if (n.kind == KArrowFunction && target.kind == TYPE_FUNCTION)
    return contextual_arrow(c, i, target.signature);
  if (n.kind == KArrayLiteralExpression && target.kind == TYPE_TUPLE) {
    if (target.count != n.child_count)
      return TYPE_POISON;
    for (uint32_t j = 0; j < n.child_count; j++) {
      uint32_t item = child(c, i, j);
      if (check_expr(c, item, target.members[j], item) == TYPE_POISON)
        return TYPE_POISON;
    }
    return want;
  }
  if (n.kind == KArrayLiteralExpression && target.kind == TYPE_ARRAY) {
    for (uint32_t j = 0; j < n.child_count; j++) {
      uint32_t item = child(c, i, j);
      if (check_expr(c, item, target.base, item) == TYPE_POISON)
        return TYPE_POISON;
    }
    return want;
  }
  if (n.kind != KObjectLiteralExpression || target.kind != TYPE_RECORD || target.signature)
    return check_type(c, at, synth_expr(c, i), want, false);
  Property *seen = NULL;
  bool excess = false;
  for (uint32_t j = 0; j < n.child_count; j++) {
    uint32_t field = child(c, i, j);
    if (node(c, field).kind != KPropertyAssignment || node(c, field).child_count != 2)
      return TYPE_POISON;
    uint32_t key = child(c, field, 0), value = child(c, field, 1);
    const char *name = text(c, key);
    if (node(c, key).kind != KIdentifier || member((V2Type){.properties = seen}, name))
      return TYPE_POISON;
    Property *p = member(target, name);
    if (p && p->owner)
      return TYPE_POISON;
    TypeId actual;
    if (!p && !target.base) {
      const char *to = display(c, want);
      if (!target.properties || !to || excess)
        return TYPE_POISON;
      actual = synth_expr(c, value);
      diagnostic(c, key, 2353, format(c->graph.arena,
          "Object literal may only specify known properties, and '%s' does not exist in type '%s'.", name, to));
      excess = true;
    } else {
      Report **before = c->tail;
      actual = check_expr(c, value, p ? p->type : target.base, key);
      if (actual == TYPE_ERROR && p && *before && (*before)->code == 2322) {
        const char *owner = display(c, want);
        if (!owner)
          return TYPE_POISON;
        related(c, *before, p->origin, 6500, format(c->graph.arena,
            "The expected type comes from property '%s' which is declared here on type '%s'", name, owner));
      }
    }
    if (actual == TYPE_POISON)
      return TYPE_POISON;
    Property *q = NEW(c->graph.arena, Property);
    *q = (Property){name, widen(c, actual), seen};
    seen = q;
  }
  Property *missing = NULL;
  for (Property *p = target.properties; p; p = p->next)
    if (!p->optional && !member((V2Type){.properties = seen}, p->name)) {
      if (missing || excess)
        return TYPE_POISON;
      missing = p;
    }
  if (missing) {
    const char *from = display(c, v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = seen}));
    const char *to = display(c, want);
    if (!from || !to)
      return TYPE_POISON;
    Report **before = c->tail;
    diagnostic(c, at, 2741, format(c->graph.arena,
        "Property '%s' is missing in type '%s' but required in type '%s'.", missing->name, from, to));
    related(c, *before, missing->origin, 2728, format(c->graph.arena, "'%s' is declared here.", missing->name));
    return TYPE_ERROR;
  }
  return want;
}

static TypeId check_expr(Checker *c, uint32_t i, TypeId want, uint32_t at) {
  if (c->depth >= 128 || want == TYPE_POISON)
    return TYPE_POISON;
  c->depth++;
  TypeId result = initializer(c, i, want, at);
  c->depth--;
  return result;
}

static TypeId contextual_arrow(Checker *c, uint32_t i, Signature *sig) {
  uint32_t n = node(c, i).child_count;
  if (!sig || n < 2 || node(c, child(c, i, n - 2)).kind != KEqualsGreaterThanToken)
    return TYPE_POISON;
  Binding *saved = c->values;
  if (n == 3 && sig->count == 1 && sig->first_name && !sig->generic && !sig->rest) {
    uint32_t param = child(c, i, 0);
    if (node(c, param).kind == KParameter && node(c, param).child_count == 2 &&
        node(c, child(c, param, 0)).kind == KIdentifier) {
      TypeId actual = annotation(c, child(c, param, 1)), expected = sig->parameters[0];
      if (actual == TYPE_POISON)
        return TYPE_POISON;
      const char *name = text(c, child(c, param, 0));
      push(c, &c->values, name, actual, true);
      TypeId result = widen(c, synth_expr(c, child(c, i, 2)));
      c->values = saved;
      if (result == TYPE_POISON || v2_relate(&c->graph, result, sig->result) != REL_TRUE)
        return TYPE_POISON;
      Relation r = v2_relate(&c->graph, expected, actual);
      if (r == REL_TRUE)
        return v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = sig});
      const char *a = display(c, actual), *b = display(c, expected);
      const char *x = display(c, result), *y = display(c, sig->result);
      if (r == REL_MAYBE || !a || !b || !x || !y || node(c, node(c, i).parent).kind != KCallExpression)
        return TYPE_POISON;
      return diagnostic(c, i, 2345, format(c->graph.arena,
          "Argument of type '(%s: %s) => %s' is not assignable to parameter of type '(%s: %s) => %s'.\n  Types of parameters '%s' and '%s' are incompatible.\n    Type '%s' is not assignable to type '%s'.",
          name, a, x, sig->first_name, b, y, name, sig->first_name, b, a));
    }
  }
  for (uint32_t j = 0; j < n - 2; j++) {
    uint32_t param = child(c, i, j);
    if (node(c, param).kind != KParameter || j >= sig->count)
      return TYPE_POISON;
    uint32_t arity = node(c, param).child_count;
    bool rest = arity == 2 && node(c, child(c, param, 0)).kind == KDotDotDotToken;
    if ((!rest && arity != 1) || node(c, child(c, param, rest)).kind != KIdentifier)
      return TYPE_POISON;
    TypeId type = sig->parameters[j];
    if (rest) {
      if (!sig->rest || j || n != 3 || sig->count != 2)
        return TYPE_POISON;
      V2Type tail = c->graph.types[bound(c, sig->parameters[1])];
      if (tail.kind != TYPE_ARRAY)
        return TYPE_POISON;
      type = array_of(c, pair(c, type, tail.base));
    }
    const char *name = text(c, child(c, param, rest));
    for (Binding *b = c->values; b != saved; b = b->next)
      if (eq(b->name, name))
        return TYPE_POISON;
    push(c, &c->values, name, type, false);
  }
  uint32_t body = child(c, i, n - 1);
  bool nested = c->in_function;
  TypeId expected = c->expected, inferred = c->inferred;
  FlowNode *flow_before = c->flow;
  c->in_function = true;
  c->expected = sig->result;
  c->inferred = TYPE_NEVER;
  bool ok;
  if (node(c, body).kind == KBlock)
    ok = statement(c, body) && (c->terminated || sig->result == TYPE_ANY || sig->result == TYPE_VOID);
  else {
    Report **before = c->tail;
    ok = check_expr(c, body, sig->result, body) != TYPE_POISON;
    if (ok && *before && (*before)->code == 2322)
      related(c, *before, sig->origin, 6502, "The expected type comes from the return type of this signature.");
  }
  c->flow = flow_before;
  c->values = saved;
  c->expected = expected;
  c->inferred = inferred;
  c->in_function = nested;
  c->terminated = false;
  return ok ? v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = sig}) : TYPE_POISON;
}

static TypeId reduce_call(Checker *c, uint32_t i, TypeId array) {
  V2Type t = c->graph.types[array];
  uint32_t callback = child(c, i, 1);
  if (t.kind != TYPE_ARRAY || node(c, callback).kind != KArrowFunction)
    return TYPE_POISON;
  TypeId seed = synth_expr(c, child(c, i, 2));
  if (seed == TYPE_POISON)
    return TYPE_POISON;
  Signature *sig = NEW(c->graph.arena, Signature);
  sig->count = sig->required = 2;
  sig->parameters = alloc_zero(c->graph.arena, 2 * sizeof *sig->parameters);
  sig->parameters[0] = sig->result = seed;
  sig->parameters[1] = t.base;
  return contextual_arrow(c, callback, sig) == TYPE_POISON ? TYPE_POISON : seed;
}

static bool compatible_assertion(Checker *c, TypeId source, TypeId target) {
  V2Type from = c->graph.types[source], to = c->graph.types[target];
  if (from.kind == TYPE_PARAMETER && from.base == TYPE_UNKNOWN)
    return true;
  if (from.kind != TYPE_FUNCTION || to.kind != TYPE_RECORD || !to.signature)
    return false;
  Signature *a = from.signature, *b = to.signature;
  if (!a->generic || !b->generic || !a->rest || !b->rest || a->count != 2 || b->count != 2 ||
      bound(c, a->parameters[1]) != bound(c, b->parameters[1]))
    return false;
  V2Type x = c->graph.types[a->result], y = c->graph.types[b->result];
  if (x.kind != TYPE_DEFERRED || y.kind != TYPE_DEFERRED || x.aliasSymbol != y.aliasSymbol ||
      x.aliasCount != 2 || y.aliasCount != 2 || x.aliasTypeArguments[0] != a->parameters[0] ||
      x.aliasTypeArguments[1] != a->parameters[1] || y.aliasTypeArguments[1] != b->parameters[1] ||
      bound(c, x.aliasTypeArguments[0]) != bound(c, y.aliasTypeArguments[0]))
    return false;
  return v2_relate(&c->graph, y.aliasTypeArguments[0], b->parameters[0]) == REL_TRUE;
}

static TypeId call(Checker *c, uint32_t i) {
  TypeId callee = synth_expr(c, child(c, i, 0));
  Signature *sig = c->graph.types[callee].signature;
  uint32_t argc = node(c, i).child_count - 1;
  if (c->graph.types[callee].kind == TYPE_CLASS && node(c, i).kind != KNewExpression)
    return TYPE_POISON;
  if (callee == TYPE_ANY) {
    for (uint32_t k = 0; k < argc; k++)
      if (synth_expr(c, child(c, i, k + 1)) == TYPE_POISON)
        return TYPE_POISON;
    return TYPE_ANY;
  }
  if (!sig || !sig->result || !sig->implementation || sig->overload)
    return TYPE_POISON;
  if (argc < sig->required || (!sig->rest && argc > sig->count)) {
    if (sig->required != sig->count)
      return TYPE_POISON;
    for (uint32_t j = 0; j < argc; j++)
      if (synth_expr(c, child(c, i, j + 1)) == TYPE_POISON)
        return TYPE_POISON;
    Report **before = c->tail;
    diagnostic(c, argc > sig->count ? child(c, i, sig->count + 1) : child(c, i, 0), 2554,
        format(c->graph.arena, "Expected %u arguments, but got %u.", sig->count, argc));
    if (argc < sig->required && sig->parameters_at) {
      V2Diag *param = sig->parameters_at + argc;
      related(c, *before, param, 6210, format(c->graph.arena, "An argument for '%s' was not provided.", param->message));
    }
    return TYPE_ERROR;
  }
  if (sig->key_parameter) {
    if (argc != 2 || sig->count != 2 || sig->parameters[0] != sig->parameter ||
        sig->parameters[1] != sig->key_parameter || sig->constraint != TYPE_UNKNOWN)
      return TYPE_POISON;
    uint32_t key = child(c, i, 2);
    TypeId arg = synth_expr(c, child(c, i, 1));
    V2Type object = c->graph.types[arg];
    if (object.kind != TYPE_RECORD || object.base || !object.properties || node(c, key).kind != KStringLiteral)
      return TYPE_POISON;
    const char *name = slice(c, key, 1, 1);
    if (!name)
      return TYPE_POISON;
    Property *p = member(object, name);
    if (!p) {
      Property *only = object.properties;
      if (only->next || only->owner || *only->name == '[')
        return TYPE_POISON;
      return diagnostic(c, key, 2345, format(c->graph.arena,
          "Argument of type '\"%s\"' is not assignable to parameter of type '\"%s\"'.", name, only->name));
    }
    V2Type result = c->graph.types[sig->result];
    return !p->owner && result.kind == TYPE_INDEXED && result.base == sig->parameter &&
           result.parameter == sig->key_parameter ? p->type : TYPE_POISON;
  }
  TypeMapper mapper = {sig->parameter, TYPE_POISON};
  for (uint32_t j = 0; j < argc; j++) {
    uint32_t arg = child(c, i, j + 1);
    TypeId want = sig->rest && j >= sig->count - 1 ? c->graph.types[sig->parameters[sig->count - 1]].base : sig->parameters[j];
    if ((node(c, arg).kind == KObjectLiteralExpression && c->graph.types[want].kind == TYPE_RECORD) ||
        (node(c, arg).kind == KArrayLiteralExpression && c->graph.types[want].kind == TYPE_TUPLE)) {
      if (check_expr(c, arg, want, arg) == TYPE_POISON)
        return TYPE_POISON;
      continue;
    }
    TypeId got;
    if (node(c, arg).kind == KArrowFunction) {
      want = without(c, want, TYPE_UNDEFINED);
      got = contextual_arrow(c, arg, c->graph.types[want].signature);
    } else
      got = synth_expr(c, arg);
    if (got == TYPE_POISON)
      return TYPE_POISON;
    if (sig->parameter && want == sig->parameter) {
      TypeId candidate = widen(c, got);
      if (mapper.argument != TYPE_POISON && mapper.argument != candidate)
        return TYPE_POISON;
      mapper.argument = candidate;
      want = sig->constraint;
    } else if (sig->generic && c->graph.types[want].kind == TYPE_PARAMETER) {
      if (got != TYPE_ANY)
        return TYPE_POISON;
      want = bound(c, want);
    }
    if (check_type(c, arg, got, want, true) == TYPE_POISON)
      return TYPE_POISON;
  }
  return sig->parameter ? v2_instantiate(&c->graph, sig->result, mapper) : sig->result;
}

/* Materialize only primitive property signatures of the active interface. */
static TypeId property(Checker *c, TypeId base, const char *name) {
  const char *owner = base == TYPE_STRING ? "String" : base == TYPE_NUMBER ? "Number" : NULL;
  if (!owner)
    return TYPE_POISON;
  const V2Snapshot *s = c->lib;
  const V2Symbol *sym = v2_lookup(s, owner);
  TypeId result = TYPE_POISON;
  for (uint32_t k = sym ? sym->first_decl : V2_NONE; k != V2_NONE; k = s->decls[k].next) {
    V2Declaration d = s->decls[k];
    if (!(c->project->active_libs[d.file / 64] & (UINT64_C(1) << (d.file % 64))))
      continue;
    V2AstNode n = s->nodes[d.node];
    if (n.kind != KInterfaceDeclaration)
      continue;
    for (uint32_t j = 0; j < n.child_count; j++) {
      V2AstNode member = s->nodes[s->children[n.first_child + j]];
      if (member.kind != KPropertySignature || member.child_count < 2)
        continue;
      const uint32_t *kids = s->children + member.first_child;
      uint32_t id = kids[member.child_count - 2];
      V2Atom atom = s->atoms[id];
      const char *src = s->strings + s->files[d.file].source;
      if (s->nodes[id].kind == KIdentifier && strlen(name) == atom.length &&
          !memcmp(name, src + atom.start, atom.length)) {
        if (result != TYPE_POISON || s->nodes[kids[member.child_count - 1]].kind != KNumberKeyword)
          return TYPE_POISON;
        result = TYPE_NUMBER;
      }
    }
  }
  return result;
}

static bool lib_member(Checker *c, const char *owner, const char *name) {
  const V2Snapshot *s = c->lib;
  const V2Symbol *sym = v2_lookup(s, owner);
  for (uint32_t k = sym ? sym->first_decl : V2_NONE; k != V2_NONE; k = s->decls[k].next) {
    V2Declaration d = s->decls[k];
    if (!(c->project->active_libs[d.file / 64] & (UINT64_C(1) << (d.file % 64))))
      continue;
    V2AstNode n = s->nodes[d.node];
    if (n.kind != KInterfaceDeclaration)
      continue;
    for (uint32_t j = 0; j < n.child_count; j++) {
      V2AstNode member = s->nodes[s->children[n.first_child + j]];
      if ((member.kind != KPropertySignature && member.kind != KMethodSignature) || !member.child_count)
        continue;
      uint32_t id = s->children[member.first_child];
      if (member.child_count > 1 && s->nodes[id].kind == KReadonlyKeyword)
        id = s->children[member.first_child + 1];
      V2Atom atom = s->atoms[id];
      const char *src = s->strings + s->files[d.file].source;
      if (s->nodes[id].kind == KIdentifier && strlen(name) == atom.length &&
          !memcmp(name, src + atom.start, atom.length))
        return true;
    }
  }
  return false;
}

static bool builtin(Checker *c, uint32_t id, const char *name) {
  return node(c, id).kind == KIdentifier && eq(text(c, id), name) && !find(c->values, name) &&
         !find(c->functions, name) && global(c, name, SYM_VALUE);
}

static TypeId builtin_call(Checker *c, uint32_t i, uint32_t target) {
  uint32_t argc = node(c, i).child_count - 1;
  if (argc > 2)
    return TYPE_POISON;
  if (argc == 2 && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      eq(text(c, child(c, target, 1)), "reduce"))
    return reduce_call(c, i, synth_expr(c, child(c, target, 0)));
  TypeId arg = argc ? synth_expr(c, child(c, i, 1)) : TYPE_VOID;
  TypeId second = argc == 2 ? synth_expr(c, child(c, i, 2)) : TYPE_VOID;
  if (arg == TYPE_POISON || second == TYPE_POISON)
    return TYPE_POISON;
  if (argc == 1 && builtin(c, target, "Number"))
    return TYPE_NUMBER;
  if (argc == 1 && builtin(c, target, "String"))
    return TYPE_STRING;
  if (argc == 1 && (builtin(c, target, "encodeURIComponent") || builtin(c, target, "decodeURIComponent")))
    return v2_relate(&c->graph, arg, TYPE_STRING) == REL_TRUE ? TYPE_STRING : TYPE_POISON;
  if (builtin(c, target, "parseFloat") && argc == 1)
    return check_type(c, child(c, i, 1), arg, TYPE_STRING, true) == TYPE_POISON ? TYPE_POISON : TYPE_NUMBER;
  if (node(c, target).kind != KPropertyAccessExpression || node(c, target).child_count != 2 ||
      node(c, child(c, target, 1)).kind != KIdentifier)
    return TYPE_POISON;
  uint32_t receiver = child(c, target, 0);
  const char *name = text(c, child(c, target, 1));
  if (argc <= 1 && builtin(c, receiver, "Promise") && eq(name, "resolve") && lib_member(c, "PromiseConstructor", name))
    return promise(c, awaited(c, widen(c, arg)));
  if (argc == 1 && builtin(c, receiver, "Array") && eq(name, "isArray"))
    return TYPE_BOOLEAN;
  if (argc == 1 && builtin(c, receiver, "Object")) {
    if (eq(name, "getPrototypeOf") && (arg == TYPE_OBJECT || arg == TYPE_ANY))
      return TYPE_ANY;
    if (eq(name, "create") && arg == TYPE_NULL)
      return TYPE_ANY;
    if (eq(name, "keys") && c->graph.types[arg].kind == TYPE_RECORD)
      return TYPE_STRINGS;
  }
  if (argc == 1 && builtin(c, receiver, "JSON") && eq(name, "stringify"))
    return TYPE_STRING;
  if (argc == 1 && builtin(c, receiver, "Math") && (eq(name, "abs") || eq(name, "round")))
    return check_type(c, child(c, i, 1), arg, TYPE_NUMBER, true) == TYPE_POISON ? TYPE_POISON : TYPE_NUMBER;
  if (argc == 1 && builtin(c, receiver, "Number") && (eq(name, "isFinite") || eq(name, "isSafeInteger")) &&
      lib_member(c, "NumberConstructor", name))
    return TYPE_BOOLEAN;
  if (argc == 1 && eq(name, "call") && node(c, receiver).kind == KPropertyAccessExpression &&
      node(c, receiver).child_count == 2 && eq(text(c, child(c, receiver, 1)), "toString") &&
      synth_expr(c, child(c, receiver, 0)) == TYPE_OBJECT)
    return TYPE_STRING;
  TypeId base = synth_expr(c, receiver);
  if (c->graph.types[base].kind == TYPE_LIB) {
    const char *owner = c->graph.types[base].literal;
    V2Type input = c->graph.types[arg];
    if (!lib_member(c, owner, name))
      return TYPE_POISON;
    if (eq(owner, "TextEncoder") && eq(name, "encode") && (!argc || (argc == 1 && widen(c, arg) == TYPE_STRING)))
      return library_type(c, "Uint8Array");
    if (eq(owner, "TextDecoder") && eq(name, "decode") && (!argc || (argc == 1 && input.kind == TYPE_LIB && binary_view(input.literal))))
      return TYPE_STRING;
    if (eq(owner, "SubtleCrypto") && eq(name, "digest") && argc == 2 && widen(c, arg) == TYPE_STRING &&
        c->graph.types[second].kind == TYPE_LIB && binary_view(c->graph.types[second].literal))
      return promise(c, library_type(c, "ArrayBuffer"));
    if (eq(owner, "Crypto") && eq(name, "getRandomValues") && argc == 1 && input.kind == TYPE_LIB && eq(input.literal, "Uint8Array"))
      return arg;
    return TYPE_POISON;
  }
  if (c->graph.types[base].kind == TYPE_ARRAY && c->graph.types[base].readonly &&
      lib_member(c, "Array", name) && !lib_member(c, "ReadonlyArray", name)) {
    const char *owner = display(c, base);
    return owner ? diagnostic(c, child(c, target, 1), 2339, format(c->graph.arena,
        "Property '%s' does not exist on type '%s'.", name, owner)) : TYPE_POISON;
  }
  if (c->graph.types[base].kind == TYPE_RECORD && member(c->graph.types[base], name))
    return call(c, i);
  if (!argc && eq(name, "toString") && base == TYPE_STRING)
    return TYPE_STRING;
  if (base == TYPE_REGEXP && argc == 1 && (eq(name, "exec") || eq(name, "test")) &&
      check_type(c, child(c, i, 1), arg, TYPE_STRING, true) != TYPE_POISON)
    return eq(name, "test") ? TYPE_BOOLEAN : pair(c, TYPE_MATCH, TYPE_NULL);
  if (base == TYPE_DATE && !argc) {
    if (eq(name, "valueOf") || eq(name, "getUTCFullYear"))
      return TYPE_NUMBER;
    if (eq(name, "toUTCString"))
      return TYPE_STRING;
  }
  if (v2_relate(&c->graph, base, TYPE_STRING) != REL_TRUE || (argc == 2 && widen(c, second) != TYPE_NUMBER))
    return TYPE_POISON;
  if (!argc && eq(name, "toLowerCase"))
    return TYPE_STRING;
  if (argc && (eq(name, "indexOf") || eq(name, "lastIndexOf")) && widen(c, arg) == TYPE_STRING)
    return TYPE_NUMBER;
  if (argc == 1 && eq(name, "charCodeAt") && widen(c, arg) == TYPE_NUMBER)
    return TYPE_NUMBER;
  if (argc && eq(name, "slice") && widen(c, arg) == TYPE_NUMBER)
    return TYPE_STRING;
  return TYPE_POISON;
}

static TypeId template_expr(Checker *c, uint32_t i) {
  uint32_t count = node(c, i).child_count;
  TypeId result = TYPE_STRING;
  for (uint32_t j = 1; j < count; j++) {
    uint32_t span = child(c, i, j);
    if (node(c, span).kind != KTemplateSpan || node(c, span).child_count != 2)
      return TYPE_POISON;
    TypeId type = widen(c, synth_expr(c, child(c, span, 0)));
    if (type == TYPE_POISON || type == TYPE_UNKNOWN || type == TYPE_VOID || type == TYPE_ERROR)
      return TYPE_POISON;
    if (count == 2 && type == TYPE_NUMBER && eq(text(c, child(c, i, 0)), "`${")) {
      const char *suffix = slice(c, child(c, span, 1), 1, 1);
      if (!suffix)
        return TYPE_POISON;
      result = string_type(c, TYPE_TEMPLATE, suffix);
    }
  }
  return result;
}

static TypeId access(Checker *c, uint32_t i) {
  uint32_t n = node(c, i).child_count;
  if ((n != 2 && n != 3) || node(c, child(c, i, n - 1)).kind != KIdentifier ||
      (n == 3 && node(c, child(c, i, 1)).kind != KQuestionDotToken))
    return TYPE_POISON;
  Binding *narrowed = find(c->values, text(c, i));
  if (narrowed)
    return narrowed->type;
  const char *name = text(c, child(c, i, n - 1));
  if (n == 2 && builtin(c, child(c, i, 0), "Object") && eq(name, "prototype"))
    return TYPE_OBJECT;
  if (n == 2 && builtin(c, child(c, i, 0), "Symbol") && lib_member(c, "SymbolConstructor", name) &&
      (eq(name, "iterator") || eq(name, "toStringTag")))
    return TYPE_SYMBOL;
  TypeId base = widen(c, synth_expr(c, child(c, i, 0)));
  bool optional = n == 3;
  if (!optional && c->graph.types[base].kind == TYPE_LIB) {
    const char *owner = c->graph.types[base].literal;
    if (!lib_member(c, owner, name))
      return TYPE_POISON;
    if (eq(owner, "Crypto") && eq(name, "subtle"))
      return library_type(c, "SubtleCrypto");
    if (eq(owner, "CryptoKey") && eq(name, "extractable"))
      return TYPE_BOOLEAN;
    if (binary_view(owner) && (eq(name, "length") || eq(name, "byteLength") || eq(name, "byteOffset")))
      return TYPE_NUMBER;
    if (codec(owner) && eq(name, "encoding"))
      return TYPE_STRING;
    return TYPE_POISON;
  }
  if (optional)
    base = without(c, without(c, base, TYPE_UNDEFINED), TYPE_NULL);
  if ((base == TYPE_STRINGS || c->graph.types[base].kind == TYPE_ARRAY) && eq(name, "length"))
    return TYPE_NUMBER;
  if (c->graph.types[base].kind == TYPE_UNION) {
    V2Type u = c->graph.types[base];
    TypeId *parts = alloc_zero(c->graph.arena, u.count * sizeof *parts);
    uint32_t count = 0;
    for (uint32_t j = 0; j < u.count; j++) {
      TypeId part = u.display[j];
      if (part == TYPE_NULL || part == TYPE_UNDEFINED) {
        if (!optional && node(c, child(c, i, 0)).kind == KIdentifier)
          diagnostic(c, child(c, i, 0), part == TYPE_NULL ? 18047 : 18048, format(c->graph.arena,
              "'%s' is possibly '%s'.", text(c, child(c, i, 0)), display(c, part)));
        else
          return TYPE_POISON;
        continue;
      }
      Property *p = member(c->graph.types[part], name);
      if (p && p->owner)
        return TYPE_POISON;
      parts[count++] = p ? p->type : property(c, part, name);
    }
    TypeId result = v2_union(&c->graph, parts, count);
    return optional ? pair(c, result, TYPE_UNDEFINED) : result;
  }
  if (base == TYPE_MATCH_GROUPS && eq(name, "groups"))
    return TYPE_GROUPS;
  if (base == TYPE_MATCH && eq(name, "groups") && lib_member(c, "RegExpExecArray", name))
    return pair(c, TYPE_GROUPS, TYPE_UNDEFINED);
  for (Property *p = c->graph.types[base].properties; p; p = p->next)
    if (eq(p->name, name)) {
      if (p->owner && p->owner != c->self) {
        const char *owner = c->graph.types[p->owner].literal;
        return diagnostic(c, child(c, i, n - 1), p->protected_member ? 2445 : 2341, format(c->graph.arena,
            p->protected_member ? "Property '%s' is protected and only accessible within class '%s' and its subclasses." :
            "Property '%s' is private and only accessible within class '%s'.", name, owner));
      }
      return optional ? pair(c, p->type, TYPE_UNDEFINED) : p->type;
    }
  V2Type t = c->graph.types[base];
  if (t.kind == TYPE_RECORD && !t.base && !t.signature && !optional && !lib_member(c, "Object", name)) {
    const char *owner = display(c, base);
    if (owner)
      return diagnostic(c, child(c, i, 1), 2339, format(c->graph.arena, "Property '%s' does not exist on type '%s'.", name, owner));
  }
  return property(c, base, name);
}

static bool guard(Checker *, uint32_t, const char **, TypeId *, TypeId *);

static TypeId closure(Checker *c, uint32_t i) {
  uint32_t count = node(c, i).child_count;
  bool arrow = node(c, i).kind == KArrowFunction;
  if (count != (arrow ? 2 : 1) || (arrow && node(c, child(c, i, 0)).kind != KEqualsGreaterThanToken))
    return TYPE_POISON;
  uint32_t body = child(c, i, count - 1);
  if (node(c, body).kind != KBlock)
    return TYPE_POISON;
  bool nested = c->in_function;
  TypeId expected = c->expected, inferred = c->inferred;
  c->in_function = true;
  c->expected = TYPE_ERROR;
  c->inferred = TYPE_NEVER;
  FlowNode *before = c->flow;
  if (!statement(c, body))
    return TYPE_POISON;
  c->flow = before;
  Signature *sig = NEW(c->graph.arena, Signature);
  sig->result = c->terminated ? c->inferred : TYPE_VOID;
  sig->implementation = true;
  c->in_function = nested;
  c->terminated = false;
  c->expected = expected;
  c->inferred = inferred;
  return v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = sig, .fresh = !arrow});
}

static TypeId object_literal(Checker *c, uint32_t i) {
  Property *props = NULL;
  for (uint32_t j = 0; j < node(c, i).child_count; j++) {
    uint32_t p = child(c, i, j);
    if (node(c, p).kind == KSpreadAssignment && node(c, i).child_count == 1 && node(c, p).child_count == 1)
      return synth_expr(c, child(c, p, 0)) == TYPE_ANY ? TYPE_ANY : TYPE_POISON;
    if (node(c, p).kind != KPropertyAssignment || node(c, p).child_count != 2 ||
        node(c, child(c, p, 0)).kind != KIdentifier)
      return TYPE_POISON;
    const char *name = text(c, child(c, p, 0));
    for (Property *q = props; q; q = q->next)
      if (eq(q->name, name))
        return TYPE_POISON;
    TypeId type = synth_expr(c, child(c, p, 1));
    if (type == TYPE_POISON)
      return TYPE_POISON;
    Property *prop = NEW(c->graph.arena, Property);
    *prop = (Property){name, widen(c, type), props, false};
    props = prop;
  }
  return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = props, .fresh = true});
}

static bool mutable_number(Checker *c, uint32_t i) {
  if (node(c, i).kind != KIdentifier)
    return false;
  Binding *b = find(c->values, text(c, i));
  return b && b->writable && b->type == TYPE_NUMBER;
}

static TypeId element(Checker *c, uint32_t i) {
  if (node(c, i).child_count != 2)
    return TYPE_POISON;
  TypeId base = synth_expr(c, child(c, i, 0));
  TypeId key = widen(c, synth_expr(c, child(c, i, 1)));
  if (node(c, child(c, i, 1)).kind == KStringLiteral && c->graph.types[base].kind == TYPE_RECORD) {
    const char *name = slice(c, child(c, i, 1), 1, 1);
    Property *p = name ? member(c->graph.types[base], name) : NULL;
    if (p)
      return p->owner ? TYPE_POISON : p->type;
  }
  V2Type obj = c->graph.types[base];
  if (obj.kind == TYPE_PARAMETER && c->graph.types[key].kind == TYPE_PARAMETER &&
      c->graph.types[key].parameter == base)
    return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = base, .parameter = key});
  if (obj.kind == TYPE_TUPLE && node(c, child(c, i, 1)).kind == KNumericLiteral) {
    const char *index = text(c, child(c, i, 1));
    char *end;
    unsigned long k = strtoul(index, &end, 10);
    if (*end || k > UINT32_MAX)
      return TYPE_POISON;
    if (k < obj.count)
      return obj.members[k];
    const char *tuple = display(c, base);
    return tuple ? diagnostic(c, child(c, i, 1), 2493, format(c->graph.arena,
        "Tuple type '%s' of length '%u' has no element at index '%lu'.", tuple, obj.count, k)) : TYPE_POISON;
  }
  if (obj.kind == TYPE_ARRAY && key == TYPE_NUMBER)
    return obj.base;
  if (obj.kind == TYPE_RECORD && c->graph.types[key].kind == TYPE_UNIQUE) {
    Property *p = member(obj, format(c->graph.arena, "[%u]", key));
    return p ? p->type : TYPE_POISON;
  }
  if (base == TYPE_STRINGS && key == TYPE_NUMBER)
    return TYPE_STRING;
  V2Type t = c->graph.types[base];
  if (base == TYPE_ANY && key != TYPE_POISON)
    return TYPE_ANY;
  if (t.kind == TYPE_PARAMETER)
    t = c->graph.types[bound(c, base)];
  return t.kind == TYPE_RECORD && t.base && (key == TYPE_STRING || key == keys(c)) ? t.base : TYPE_POISON;
}

static TypeId assignment(Checker *c, uint32_t i, uint32_t left, uint32_t right, bool plus) {
  TypeId target = TYPE_POISON;
  if (node(c, left).kind == KIdentifier) {
    Binding *b = find(c->values, text(c, left));
    if (b && b->writable)
      target = b->type;
    else if (b && !plus && b->type != TYPE_POISON && c->graph.types[b->type].fresh &&
             synth_expr(c, right) != TYPE_POISON)
      return diagnostic(c, left, 2588, format(c->graph.arena, "Cannot assign to '%s' because it is a constant.", b->name));
  } else if (node(c, left).kind == KElementAccessExpression) {
    TypeId object = synth_expr(c, child(c, left, 0));
    if (object == TYPE_STRINGS || c->graph.types[object].readonly)
      return TYPE_POISON;
    target = element(c, left);
  } else if (node(c, left).kind == KPropertyAccessExpression && node(c, left).child_count == 2) {
    TypeId base = synth_expr(c, child(c, left, 0));
    const char *name = text(c, child(c, left, 1));
    if (c->graph.types[base].kind == TYPE_FUNCTION && c->graph.types[base].fresh && eq(name, "prototype"))
      target = TYPE_ANY;
    else if (c->graph.types[base].kind == TYPE_RECORD) {
      Property *p = member(c->graph.types[base], name);
      if (p && p->readonly) {
        if (synth_expr(c, right) == TYPE_POISON)
          return TYPE_POISON;
        return diagnostic(c, child(c, left, 1), 2540, format(c->graph.arena,
            "Cannot assign to '%s' because it is a read-only property.", name));
      }
      target = access(c, left);
    }
  }
  if (target == TYPE_POISON || (plus && target != TYPE_STRING))
    return TYPE_POISON;
  flow(c, FLOW_ASSIGN, i, NULL);
  return check_expr(c, right, target, left);
}

static TypeId conditional(Checker *c, uint32_t i, TypeId expected) {
  if (node(c, i).child_count != 5)
    return TYPE_POISON;
  uint32_t test = child(c, i, 0);
  const char *name = NULL;
  TypeId yes, no;
  if (synth_expr(c, test) == TYPE_POISON || !guard(c, test, &name, &yes, &no))
    return TYPE_POISON;
  Binding *saved = c->values;
  if (name)
    push(c, &c->values, name, yes, false);
  TypeId a = synth_expr(c, child(c, i, 2));
  c->values = saved;
  if (name)
    push(c, &c->values, name, no, false);
  TypeId b = synth_expr(c, child(c, i, 4));
  c->values = saved;
  if (expected) {
    if (check_type(c, child(c, i, 2), a, expected, false) == TYPE_POISON ||
        check_type(c, child(c, i, 4), b, expected, false) == TYPE_POISON)
      return TYPE_POISON;
    return expected;
  }
  return pair(c, a, b);
}

static TypeId synth(Checker *c, uint32_t i) {
  V2AstNode n = node(c, i);
  switch (n.kind) {
  case KNumericLiteral: case KStringLiteral: case KTrueKeyword: case KFalseKeyword:
    return v2_type(&c->graph, (V2Type){.kind = TYPE_LITERAL, .literal = text(c, i), .fresh = true,
      .base = n.kind == KNumericLiteral ? TYPE_NUMBER : n.kind == KStringLiteral ? TYPE_STRING : TYPE_BOOLEAN});
  case KThisKeyword: return c->self ? c->self : TYPE_POISON;
  case KNullKeyword: return TYPE_NULL;
  case KIdentifier: {
    const char *name = text(c, i);
    Binding *b = find(c->values, name);
    if (!b)
      b = find(c->functions, name);
    if (!b && eq(name, "crypto") && global(c, name, SYM_VALUE))
      return library_type(c, "Crypto");
    if (!b && eq(name, "undefined"))
      return TYPE_UNDEFINED;
    if (!b && eq(name, "NaN") && global(c, name, SYM_VALUE))
      return TYPE_NUMBER;
    return b ? b->type : TYPE_POISON;
  }
  case KAwaitExpression:
    return c->async && n.child_count == 1 ? awaited(c, synth_expr(c, child(c, i, 0))) : TYPE_POISON;
  case KFunctionExpression: case KArrowFunction: return closure(c, i);
  case KObjectLiteralExpression: return object_literal(c, i);
  case KArrayLiteralExpression:
    if (!n.child_count)
      return TYPE_POISON;
    for (uint32_t j = 0; j < n.child_count; j++) {
      uint32_t item = child(c, i, j);
      if (node(c, item).kind != KSpreadElement || node(c, item).child_count != 1 ||
          synth_expr(c, child(c, item, 0)) != TYPE_ANY)
        return TYPE_POISON;
    }
    return array_of(c, TYPE_ANY);
  case KElementAccessExpression: return element(c, i);
  case KParenthesizedExpression: return synth_expr(c, child(c, i, 0));
  case KCallExpression: {
    uint32_t target = child(c, i, 0);
    if (node(c, target).kind == KPropertyAccessExpression || builtin(c, target, "parseFloat") ||
        builtin(c, target, "String") || builtin(c, target, "Number") || builtin(c, target, "encodeURIComponent") ||
        builtin(c, target, "decodeURIComponent"))
      return builtin_call(c, i, target);
    return call(c, i);
  }
  case KRegularExpressionLiteral:
    return global(c, "RegExp", SYM_TYPE) ? TYPE_REGEXP : TYPE_POISON;
  case KTemplateExpression: return template_expr(c, i);
  case KNewExpression:
    if (n.child_count && node(c, child(c, i, 0)).kind == KIdentifier) {
      const char *name = text(c, child(c, i, 0));
      if (builtin(c, child(c, i, 0), name)) {
        if (codec(name) && n.child_count == 1)
          return library_type(c, name);
        if (binary_view(name) && n.child_count == 2) {
          TypeId arg = widen(c, synth_expr(c, child(c, i, 1)));
          if (arg == TYPE_NUMBER || (eq(name, "Uint8Array") && c->graph.types[arg].kind == TYPE_LIB &&
              binary_view(c->graph.types[arg].literal)))
            return library_type(c, name);
          return TYPE_POISON;
        }
      }
      Binding *value = find(c->values, name);
      if (value && c->graph.types[value->type].kind == TYPE_CLASS) {
        Signature *ctor = c->graph.types[value->type].signature;
        if (ctor->parameter && n.child_count == 3 && ctor->count == 1 && ctor->parameters[0] == ctor->parameter) {
          TypeId arg = annotation(c, child(c, i, 1));
          if (arg == TYPE_POISON || v2_relate(&c->graph, arg, ctor->constraint) != REL_TRUE ||
              check_expr(c, child(c, i, 2), arg, child(c, i, 2)) == TYPE_POISON)
            return TYPE_POISON;
          return v2_instantiate(&c->graph, ctor->result, (TypeMapper){ctor->parameter, arg});
        }
        if (n.child_count > ctor->count + 1 || n.child_count <= ctor->required)
          return TYPE_POISON;
        return call(c, i);
      }
    }
    if (n.child_count == 1 && synth_expr(c, child(c, i, 0)) == TYPE_CONSTRUCTOR)
      return TYPE_ANY;
    if (n.child_count == 2 && builtin(c, child(c, i, 0), "Date") &&
        check_expr(c, child(c, i, 1), TYPE_STRING, child(c, i, 1)) != TYPE_POISON)
      return TYPE_DATE;
    if (n.child_count == 2 && (builtin(c, child(c, i, 0), "Error") || builtin(c, child(c, i, 0), "TypeError")) &&
        check_expr(c, child(c, i, 1), TYPE_STRING, child(c, i, 1)) != TYPE_POISON)
      return TYPE_EXCEPTION;
    return TYPE_POISON;
  case KTypeOfExpression:
    return synth_expr(c, child(c, i, 0)) == TYPE_POISON ? TYPE_POISON : TYPE_STRING;
  case KPostfixUnaryExpression:
    return mutable_number(c, child(c, i, 0)) ? TYPE_NUMBER : TYPE_POISON;
  case KPrefixUnaryExpression:
    if (!strncmp(text(c, i), "++", 2) || !strncmp(text(c, i), "--", 2))
      return mutable_number(c, child(c, i, 0)) ? TYPE_NUMBER : TYPE_POISON;
    if (*text(c, i) == '-' && widen(c, synth_expr(c, child(c, i, 0))) == TYPE_NUMBER)
      return TYPE_NUMBER;
    return *text(c, i) == '!' && synth_expr(c, child(c, i, 0)) != TYPE_POISON ? TYPE_BOOLEAN : TYPE_POISON;
  case KConditionalExpression: return conditional(c, i, 0);
  case KAsExpression: case KSatisfiesExpression: {
    if (n.child_count != 2)
      return TYPE_POISON;
    TypeId value = synth_expr(c, child(c, i, 0)), target = annotation(c, child(c, i, 1));
    if (value == TYPE_POISON || target == TYPE_POISON)
      return TYPE_POISON;
    if (n.kind == KAsExpression && compatible_assertion(c, value, target))
      return target;
    if (n.kind == KAsExpression && value == TYPE_GROUPS && c->graph.types[target].kind == TYPE_RECORD) {
      for (Property *p = c->graph.types[target].properties; p; p = p->next)
        if (without(c, p->type, TYPE_UNDEFINED) != TYPE_STRING)
          return TYPE_POISON;
      return target;
    }
    if (v2_relate(&c->graph, value, target) == REL_TRUE)
      return n.kind == KAsExpression ? target : value;
    if (n.kind == KAsExpression && v2_relate(&c->graph, target, value) == REL_TRUE)
      return target;
    return TYPE_POISON;
  }
  case KPropertyAccessExpression: return access(c, i);
  case KBinaryExpression: {
    if (n.child_count != 3)
      return TYPE_POISON;
    uint32_t left = child(c, i, 0), right = child(c, i, 2);
    uint16_t op = node(c, child(c, i, 1)).kind;
    if (op == KEqualsToken || op == KPlusEqualsToken)
      return assignment(c, i, left, right, op == KPlusEqualsToken);
    TypeId a = widen(c, synth_expr(c, left));
    if (a == TYPE_POISON)
      return TYPE_POISON;
    Binding *saved = c->values;
    if (op == KAmpersandAmpersandToken && node(c, left).kind == KIdentifier)
      push(c, &c->values, text(c, left), without(c, a, TYPE_UNDEFINED), false);
    TypeId b = widen(c, synth_expr(c, right));
    c->values = saved;
    if (b == TYPE_POISON)
      return TYPE_POISON;
    if (op == KInstanceOfKeyword && c->graph.types[b].kind == TYPE_CLASS &&
        (a == TYPE_UNKNOWN || a == TYPE_ANY || c->graph.types[a].kind == TYPE_RECORD))
      return TYPE_BOOLEAN;
    if (op == KInKeyword && a == TYPE_SYMBOL && b == TYPE_OBJECT)
      return TYPE_BOOLEAN;
    if (op == KQuestionQuestionToken) {
      TypeId present = without(c, without(c, a, TYPE_UNDEFINED), TYPE_NULL);
      return v2_relate(&c->graph, b, present) == REL_TRUE ? present : pair(c, present, b);
    }
    if (op == KAmpersandAmpersandToken && b == TYPE_ANY)
      return TYPE_ANY;
    if (op == KAmpersandAmpersandToken && b == TYPE_BOOLEAN)
      return a == TYPE_BOOLEAN ? TYPE_BOOLEAN : pair(c, a, b);
    if (op == KEqualsEqualsToken || op == KExclamationEqualsToken ||
        op == KEqualsEqualsEqualsToken || op == KExclamationEqualsEqualsToken) {
      if (c->graph.types[a].kind == TYPE_UNION && b == TYPE_STRING && v2_relate(&c->graph, a, b) == REL_TRUE)
        return TYPE_BOOLEAN;
      if (a == TYPE_NULL || b == TYPE_NULL || a == TYPE_UNDEFINED || b == TYPE_UNDEFINED ||
          v2_relate(&c->graph, a, b) == REL_TRUE || v2_relate(&c->graph, b, a) == REL_TRUE)
        return TYPE_BOOLEAN;
      return TYPE_POISON;
    }
    if (op == KBarBarToken && a == TYPE_BOOLEAN && b == TYPE_BOOLEAN)
      return TYPE_BOOLEAN;
    if ((op == KEqualsEqualsEqualsToken || op == KExclamationEqualsEqualsToken) &&
        a == b && (a == TYPE_STRING || a == TYPE_NUMBER || a == TYPE_BOOLEAN))
      return TYPE_BOOLEAN;
    if (op == KPlusToken && (a == TYPE_STRING || b == TYPE_STRING) &&
        (a == TYPE_NUMBER || a == TYPE_STRING) && (b == TYPE_NUMBER || b == TYPE_STRING))
      return TYPE_STRING;
    if (op == KPlusToken && a == TYPE_NUMBER && b == TYPE_BOOLEAN)
      return diagnostic(c, i, 2365, "Operator '+' cannot be applied to types 'number' and 'boolean'.");
    if (a != TYPE_NUMBER || b != TYPE_NUMBER)
      return TYPE_POISON;
    switch (op) {
    case KPlusToken: case KMinusToken: case KAsteriskToken: case KSlashToken: case KPercentToken:
      return TYPE_NUMBER;
    case KLessThanToken: case KGreaterThanToken: case KLessThanEqualsToken: case KGreaterThanEqualsToken:
      return TYPE_BOOLEAN;
    default: return TYPE_POISON;
    }
  }
  default: return TYPE_POISON;
  }
}

static TypeId synth_expr(Checker *c, uint32_t i) {
  if (c->depth >= 128)
    return TYPE_POISON;
  c->depth++;
  TypeId result = synth(c, i);
  if (result == TYPE_POISON && c->trace)
    fprintf(stderr, "Unsupported expression %s at %u: %.70s\n", v2_kind_name(node(c, i).kind),
            node(c, i).pos, text(c, i));
  c->depth--;
  return result;
}

static bool reference(Checker *c, uint32_t i) {
  return node(c, i).kind == KIdentifier || (node(c, i).kind == KPropertyAccessExpression &&
      node(c, i).child_count == 2 && node(c, child(c, i, 0)).kind == KIdentifier);
}

static TypeId literal_guard(Checker *c, uint32_t test, const char **subject) {
  if (node(c, test).kind != KBinaryExpression || node(c, test).child_count != 3)
    return TYPE_POISON;
  uint32_t left = child(c, test, 0), right = child(c, test, 2);
  uint16_t op = node(c, child(c, test, 1)).kind;
  if (op == KBarBarToken) {
    TypeId a = literal_guard(c, left, subject);
    TypeId b = literal_guard(c, right, subject);
    return pair(c, a, b);
  }
  if (op != KEqualsEqualsEqualsToken || !reference(c, left) || node(c, right).kind != KStringLiteral)
    return TYPE_POISON;
  const char *name = text(c, left);
  if (*subject && !eq(*subject, name))
    return TYPE_POISON;
  *subject = name;
  const char *s = slice(c, right, 1, 1);
  return s ? string_type(c, TYPE_LITERAL, s) : TYPE_POISON;
}

static bool guard(Checker *c, uint32_t test, const char **name, TypeId *yes, TypeId *no) {
  bool negated = node(c, test).kind == KPrefixUnaryExpression && *text(c, test) == '!';
  uint32_t subject = negated ? child(c, test, 0) : test;
  if (reference(c, subject)) {
    *name = text(c, subject);
    TypeId original = synth_expr(c, subject);
    if (original == TYPE_POISON)
      return false;
    TypeId narrowed = without(c, without(c, original, TYPE_UNDEFINED), TYPE_NULL);
    if (narrowed == original)
      *name = NULL;
    *yes = negated ? original : narrowed;
    *no = negated ? narrowed : original;
    return true;
  }
  if (negated) {
    uint32_t expr = child(c, test, 0);
    if (node(c, expr).kind == KPropertyAccessExpression && node(c, expr).child_count == 3 &&
        node(c, child(c, expr, 0)).kind == KIdentifier && eq(text(c, child(c, expr, 2)), "groups")) {
      *name = text(c, child(c, expr, 0));
      Binding *b = find(c->values, *name);
      if (!b || without(c, b->type, TYPE_NULL) != TYPE_MATCH)
        return false;
      *yes = b->type;
      *no = TYPE_MATCH_GROUPS;
    }
  }
  if (node(c, test).kind != KBinaryExpression || node(c, test).child_count != 3)
    return true;
  uint32_t lhs = child(c, test, 0), rhs = child(c, test, 2);
  uint16_t op = node(c, child(c, test, 1)).kind;
  if (op == KInstanceOfKeyword && node(c, lhs).kind == KIdentifier && node(c, rhs).kind == KIdentifier) {
    Binding *ctor = find(c->values, text(c, rhs));
    Binding *subject = find(c->values, text(c, lhs));
    if (!ctor || !subject || c->graph.types[ctor->type].kind != TYPE_CLASS ||
        (subject->type != TYPE_UNKNOWN && subject->type != TYPE_ANY))
      return false;
    *name = subject->name;
    *yes = c->graph.types[ctor->type].signature->result;
    *no = subject->type;
    return true;
  }
  if (op == KEqualsEqualsEqualsToken && node(c, lhs).kind == KPropertyAccessExpression &&
      node(c, lhs).child_count == 2 && node(c, child(c, lhs, 0)).kind == KIdentifier &&
      node(c, rhs).kind == KStringLiteral) {
    const char *tag = slice(c, rhs, 1, 1);
    const char *key = text(c, child(c, lhs, 1));
    const char *id = text(c, child(c, lhs, 0));
    Binding *binding = find(c->values, id);
    if (binding && tag && c->graph.types[binding->type].kind == TYPE_UNION) {
      V2Type u = c->graph.types[binding->type];
      TypeId *parts = alloc_zero(c->graph.arena, u.count * sizeof *parts);
      uint32_t a = 0, b = u.count;
      for (uint32_t j = 0; j < u.count; j++) {
        Property *p = member(c->graph.types[u.display[j]], key);
        if (!p || c->graph.types[p->type].kind != TYPE_LITERAL || c->graph.types[p->type].base != TYPE_STRING)
          return false;
        parts[eq(c->graph.types[p->type].literal, tag) ? a++ : --b] = u.display[j];
      }
      *name = id;
      *yes = v2_union(&c->graph, parts, a);
      *no = v2_union(&c->graph, parts + b, u.count - b);
      return *yes != TYPE_POISON && *no != TYPE_POISON;
    }
  }
  if (op == KBarBarToken && node(c, lhs).kind == KBinaryExpression && node(c, rhs).kind == KBinaryExpression &&
      node(c, lhs).child_count == 3 && node(c, rhs).child_count == 3) {
    uint32_t id = child(c, lhs, 0), query = child(c, rhs, 0), tag = child(c, rhs, 2);
    if (node(c, id).kind == KIdentifier && node(c, child(c, lhs, 1)).kind == KEqualsEqualsEqualsToken &&
        node(c, child(c, lhs, 2)).kind == KNullKeyword && node(c, query).kind == KTypeOfExpression &&
        node(c, child(c, rhs, 1)).kind == KExclamationEqualsEqualsToken &&
        eq(text(c, id), text(c, child(c, query, 0))) && node(c, tag).kind == KStringLiteral &&
        (eq(text(c, tag), "\"object\"") || eq(text(c, tag), "'object'"))) {
      *name = text(c, id);
      *yes = synth_expr(c, id);
      *no = TYPE_OBJECT;
      return *yes == TYPE_UNKNOWN;
    }
  }
  if (op == KBarBarToken || op == KEqualsEqualsEqualsToken) {
    const char *subject = NULL;
    TypeId narrowed = literal_guard(c, test, &subject);
    if (narrowed != TYPE_POISON && subject) {
      Binding *b = find(c->values, subject);
      if (b && b->type == TYPE_STRING) {
        *name = subject;
        *yes = narrowed;
        *no = b->type;
        return true;
      }
    }
  }
  if (reference(c, lhs) && (node(c, rhs).kind == KNullKeyword ||
      (node(c, rhs).kind == KIdentifier && eq(text(c, rhs), "undefined"))) &&
      (op == KEqualsEqualsEqualsToken || op == KExclamationEqualsEqualsToken ||
       op == KEqualsEqualsToken || op == KExclamationEqualsToken)) {
    TypeId original = synth_expr(c, lhs);
    TypeId narrowed = without(c, original, node(c, rhs).kind == KNullKeyword ? TYPE_NULL : TYPE_UNDEFINED);
    if (op == KEqualsEqualsToken || op == KExclamationEqualsToken)
      narrowed = without(c, without(c, narrowed, TYPE_NULL), TYPE_UNDEFINED);
    bool positive = op == KExclamationEqualsToken || op == KExclamationEqualsEqualsToken;
    *name = text(c, lhs);
    *yes = positive ? narrowed : original;
    *no = positive ? original : narrowed;
    return original != TYPE_POISON;
  }
  if (node(c, lhs).kind != KTypeOfExpression || node(c, rhs).kind != KStringLiteral ||
      (op != KEqualsEqualsEqualsToken && op != KExclamationEqualsEqualsToken))
    return true;
  uint32_t id = child(c, lhs, 0);
  if (!reference(c, id))
    return false;
  *name = text(c, id);
  TypeId original = synth_expr(c, id);
  const char *tag = slice(c, rhs, 1, 1);
  if (original == TYPE_POISON || !tag || (!eq(tag, "string") && !eq(tag, "number")))
    return false;
  TypeId want = eq(tag, "string") ? TYPE_STRING : TYPE_NUMBER;
  V2Type t = c->graph.types[original];
  uint32_t count = t.kind == TYPE_UNION ? t.count : 1;
  TypeId *positive = alloc_zero(c->graph.arena, count * sizeof *positive);
  TypeId *negative = alloc_zero(c->graph.arena, count * sizeof *negative);
  uint32_t np = 0, nn = 0;
  for (uint32_t j = 0; j < count; j++) {
    TypeId part = t.kind == TYPE_UNION ? t.display[j] : original;
    if (part == TYPE_UNKNOWN || c->graph.types[part].kind == TYPE_PARAMETER)
      return false;
    if ((v2_relate(&c->graph, part, want) == REL_TRUE) == (op == KEqualsEqualsEqualsToken))
      positive[np++] = part;
    else
      negative[nn++] = part;
  }
  *yes = v2_union(&c->graph, positive, np);
  *no = v2_union(&c->graph, negative, nn);
  return *yes != TYPE_POISON && *no != TYPE_POISON;
}

static bool branch(Checker *c, uint32_t i) {
  uint32_t test = child(c, i, 0);
  const char *name = NULL;
  TypeId yes = TYPE_NEVER, no = TYPE_NEVER;
  if (synth_expr(c, test) == TYPE_POISON || !guard(c, test, &name, &yes, &no))
    return false;
  Binding *before = c->values;
  FlowNode *start = c->flow;
  flow(c, FLOW_TRUE, test, NULL);
  if (name)
    push(c, &c->values, name, yes, false);
  Binding *truthy = c->values;
  if (!statement(c, child(c, i, 1)))
    return false;
  bool exits = c->terminated;
  FlowNode *then = c->flow;
  c->values = before;
  c->terminated = false;
  c->flow = start;
  flow(c, FLOW_FALSE, test, NULL);
  if (name)
    push(c, &c->values, name, no, false);
  if (node(c, i).child_count == 3 && !statement(c, child(c, i, 2)))
    return false;
  if (!exits)
    c->values = c->terminated ? truthy : before;
  c->terminated &= exits;
  flow(c, FLOW_JOIN, i, then);
  return true;
}

static bool loop(Checker *c, uint32_t i) {
  V2AstNode n = node(c, i);
  bool counted = n.kind == KForStatement;
  if (n.child_count != (counted ? 4 : 2))
    return false;
  Binding *saved = c->values;
  if (counted && (!statement(c, child(c, i, 0)) || synth_expr(c, child(c, i, 2)) == TYPE_POISON))
    return false;
  uint32_t condition = child(c, i, n.kind == KWhileStatement ? 0 : 1);
  uint32_t body = child(c, i, counted ? 3 : n.kind == KWhileStatement ? 1 : 0);
  c->loops++;
  bool ok = synth_expr(c, condition) == TYPE_BOOLEAN && statement(c, body);
  c->loops--;
  c->terminated = false;
  c->values = saved;
  return ok;
}

static bool try_statement(Checker *c, uint32_t i) {
  if (node(c, i).child_count != 2)
    return false;
  uint32_t clause = child(c, i, 1);
  if (node(c, clause).kind != KCatchClause || node(c, clause).child_count != 2 ||
      !statement(c, child(c, i, 0)))
    return false;
  uint32_t decl = child(c, clause, 0);
  if (node(c, decl).kind != KVariableDeclaration || node(c, decl).child_count != 1 ||
      node(c, child(c, decl, 0)).kind != KIdentifier)
    return false;
  Binding *saved = c->values;
  bool exits = c->terminated;
  push(c, &c->values, text(c, child(c, decl, 0)), TYPE_UNKNOWN, true);
  c->terminated = false;
  bool ok = statement(c, child(c, clause, 1));
  c->terminated &= exits;
  c->values = saved;
  return ok;
}

static bool broad_switch(Checker *c, uint32_t block, TypeId subject) {
  Binding *saved = c->values;
  c->switches++;
  for (uint32_t j = 0; j < node(c, block).child_count; j++) {
    uint32_t clause = child(c, block, j);
    V2AstNode n = node(c, clause);
    uint32_t k = 0;
    if (n.kind == KCaseClause) {
      TypeId label = synth_expr(c, child(c, clause, k++));
      if (v2_relate(&c->graph, label, subject) != REL_TRUE)
        return false;
    } else if (n.kind != KDefaultClause)
      return false;
    c->values = saved;
    c->terminated = false;
    for (; k < n.child_count; k++)
      if (!statement(c, child(c, clause, k)))
        return false;
  }
  c->switches--;
  c->values = saved;
  c->terminated = false;
  return true;
}

static bool switch_statement(Checker *c, uint32_t i) {
  uint32_t id = child(c, i, 0), block = child(c, i, 1);
  if (node(c, block).kind != KCaseBlock)
    return false;
  const char *name = text(c, id);
  TypeId remaining = synth_expr(c, id);
  if (v2_relate(&c->graph, TYPE_STRING, remaining) == REL_TRUE)
    return broad_switch(c, block, remaining);
  if (remaining == TYPE_POISON || node(c, id).kind != KIdentifier)
    return false;
  Binding *before = c->values;
  bool fallback = false;
  TypeId group = TYPE_NEVER;
  for (uint32_t j = 0; j < node(c, block).child_count; j++) {
    uint32_t clause = child(c, block, j);
    V2AstNode n = node(c, clause);
    uint32_t k = 0;
    if (n.kind == KCaseClause) {
      uint32_t label = child(c, clause, k++);
      if (node(c, label).kind != KStringLiteral)
        return false;
      const char *literal = slice(c, label, 1, 1);
      if (!literal)
        return false;
      TypeId type = string_type(c, TYPE_LITERAL, literal);
      if (v2_relate(&c->graph, type, remaining) != REL_TRUE)
        return false;
      remaining = without(c, remaining, type);
      group = pair(c, group, type);
    } else if (n.kind == KDefaultClause && j + 1 == node(c, block).child_count) {
      fallback = true;
      group = pair(c, group, remaining);
    } else
      return false;
    if (k == n.child_count)
      continue;
    c->values = before;
    push(c, &c->values, name, group, false);
    c->terminated = false;
    for (; k < n.child_count; k++)
      if (!statement(c, child(c, clause, k)))
        return false;
    if (!c->terminated)
      return false;
    group = TYPE_NEVER;
  }
  c->values = before;
  return fallback && c->terminated && group == TYPE_NEVER;
}

static bool destructure(Checker *c, uint32_t pattern, uint32_t init) {
  TypeId type = synth_expr(c, init);
  if (c->graph.types[type].kind != TYPE_RECORD)
    return false;
  for (uint32_t j = 0; j < node(c, pattern).child_count; j++) {
    uint32_t part = child(c, pattern, j);
    V2AstNode n = node(c, part);
    if (n.kind != KBindingElement || !n.child_count || n.child_count > 2 ||
        node(c, child(c, part, 0)).kind != KIdentifier)
      return false;
    const char *name = text(c, child(c, part, 0));
    Property *p = c->graph.types[type].properties;
    while (p && !eq(p->name, name))
      p = p->next;
    if (!p || find(c->values, name))
      return false;
    TypeId value = p->type;
    if (n.child_count == 2) {
      uint32_t def = child(c, part, 1);
      if (node(c, def).kind == KIdentifier || v2_relate(&c->graph, synth_expr(c, def), value) != REL_TRUE)
        return false;
      value = without(c, value, TYPE_UNDEFINED);
    }
    push(c, &c->values, name, value, false);
  }
  return true;
}

static bool declare_function(Checker *c, uint32_t i, uint32_t j) {
  uint32_t count = node(c, i).child_count;
  bool async = j < count && node(c, child(c, i, j)).kind == KAsyncKeyword;
  j += async;
  if (j >= count || node(c, child(c, i, j)).kind != KIdentifier)
    return false;
  const char *name = text(c, child(c, i, j++));
  Signature *sig = NEW(c->graph.arena, Signature);
  sig->parameters = alloc_zero(c->graph.arena, count * sizeof *sig->parameters);
  sig->async = async;
  sig->parameters_at = alloc_zero(c->graph.arena, count * sizeof *sig->parameters_at);
  Binding *types = c->types;
  if (j < count && node(c, child(c, i, j)).kind == KTypeParameter) {
    uint32_t param = child(c, i, j++);
    uint32_t arity = node(c, param).child_count;
    if ((arity != 1 && arity != 2) || node(c, child(c, param, 0)).kind != KIdentifier)
      return false;
    if (arity == 2) {
      V2LexerState l = {.s = c->source, .size = node(c, param).end, .end = node(c, child(c, param, 0)).end};
      v2_next(&l);
      if (l.kind != KExtendsKeyword)
        return false;
    }
    sig->constraint = arity == 2 ? annotation(c, child(c, param, 1)) : TYPE_UNKNOWN;
    if (sig->constraint == TYPE_POISON)
      return false;
    sig->parameter = v2_type(&c->graph, (V2Type){.kind = TYPE_PARAMETER, .base = sig->constraint});
    if (sig->parameter == TYPE_POISON)
      return false;
    push(c, &c->types, text(c, child(c, param, 0)), sig->parameter, false);
    if (j < count && node(c, child(c, i, j)).kind == KTypeParameter) {
      uint32_t key = child(c, i, j++);
      if (node(c, key).child_count != 2 || node(c, child(c, key, 0)).kind != KIdentifier)
        return false;
      uint32_t constraint = child(c, key, 1);
      V2LexerState l = {.s = c->source, .size = node(c, key).end, .end = node(c, child(c, key, 0)).end};
      v2_next(&l);
      if (l.kind != KExtendsKeyword || node(c, constraint).kind != KTypeOperator ||
          node(c, constraint).child_count != 1 || strncmp(text(c, constraint), "keyof", 5) ||
          !reference_to(c, child(c, constraint, 0), c->types->name))
        return false;
      sig->key_parameter = v2_type(&c->graph, (V2Type){.kind = TYPE_PARAMETER, .base = TYPE_UNKNOWN, .parameter = sig->parameter});
      if (sig->key_parameter == TYPE_POISON)
        return false;
      push(c, &c->types, text(c, child(c, key, 0)), sig->key_parameter, false);
    }
  }
  while (j < count && node(c, child(c, i, j)).kind == KParameter) {
    uint32_t param = child(c, i, j++);
    uint32_t arity = node(c, param).child_count;
    if (arity == 3 && node(c, child(c, param, 0)).kind == KDotDotDotToken &&
        node(c, child(c, param, 1)).kind == KIdentifier) {
      TypeId rest = annotation(c, child(c, param, 2));
      if (c->graph.types[rest].kind != TYPE_ARRAY)
        return false;
      sig->rest = true;
      sig->parameters[sig->count++] = rest;
      break;
    }
    if ((arity != 2 && arity != 3) || node(c, child(c, param, 0)).kind != KIdentifier ||
        (arity == 3 && node(c, child(c, param, 1)).kind != KQuestionToken))
      return false;
    sig->parameters_at[sig->count] = *location(c, child(c, param, 0));
    sig->parameters_at[sig->count].message = text(c, child(c, param, 0));
    uint32_t syntax = child(c, param, arity - 1);
    bool initial = arity == 2 && node(c, syntax).kind == KStringLiteral;
    TypeId type = initial ? widen(c, synth_expr(c, syntax)) : annotation(c, syntax);
    if (initial) {
      if (type != TYPE_STRING)
        return false;
    } else if (arity == 3)
      type = pair(c, type, TYPE_UNDEFINED);
    else if (sig->required++ != sig->count)
      return false;
    if (type == TYPE_POISON)
      return false;
    sig->parameters[sig->count++] = type;
  }
  sig->implementation = node(c, child(c, i, count - 1)).kind == KBlock;
  count -= sig->implementation;
  if (count < j || count - j > 1 || (j == count && !sig->implementation))
    return false;
  sig->result = j == count ? TYPE_ERROR : annotation(c, child(c, i, j));
  c->types = types;
  if (sig->result == TYPE_POISON)
    return false;
  Binding *old = find(c->functions, name);
  if (old) {
    sig->overload = c->graph.types[old->type].signature;
    if (sig->overload->implementation || sig->parameter || !sig->result)
      return false;
    if (sig->implementation)
      for (Signature *s = sig->overload; s; s = s->overload) {
        if (s->count != sig->count || s->required != sig->required || s->parameter ||
            v2_relate(&c->graph, s->result, sig->result) != REL_TRUE)
          return false;
        for (uint32_t k = 0; k < sig->count; k++)
          if (v2_relate(&c->graph, s->parameters[k], sig->parameters[k]) != REL_TRUE)
            return false;
      }
  }
  c->signatures[i] = sig;
  TypeId type = v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = sig});
  push(c, &c->functions, name, type, false);
  return type != TYPE_POISON;
}

static bool function(Checker *c, uint32_t i, uint32_t j) {
  Signature *sig = c->signatures[i];
  if (!sig || c->in_function)
    return false;
  if (sig->result && !sig->implementation)
    return true;

  j += 1 + sig->async;
  Binding *outer = c->values, *types = c->types;
  if (sig->parameter) {
    uint32_t param = child(c, i, j++);
    push(c, &c->types, text(c, child(c, param, 0)), sig->parameter, false);
    if (sig->key_parameter) {
      uint32_t key = child(c, i, j++);
      push(c, &c->types, text(c, child(c, key, 0)), sig->key_parameter, false);
    }
  }
  for (uint32_t k = 0; k < sig->count; k++) {
    uint32_t param = child(c, i, j++);
    const char *key = text(c, child(c, param, sig->rest && k + 1 == sig->count));
    for (Binding *b = c->values; b != outer; b = b->next)
      if (eq(key, b->name))
        return false;
    push(c, &c->values, key, sig->parameters[k], true);
  }
  uint32_t count = node(c, i).child_count;
  bool explicit_type = sig->result != TYPE_ERROR;
  c->expected = sig->result;
  c->async = sig->async;
  if (c->async && explicit_type) {
    if (c->graph.types[sig->result].kind != TYPE_PROMISE)
      return false;
    c->expected = c->graph.types[sig->result].base;
  }
  c->in_function = true;
  c->inferred = TYPE_NEVER;
  FlowNode *outer_flow = c->flow;
  flow(c, FLOW_START, i, NULL);
  if (!statement(c, child(c, i, count - 1)))
    return false;
  if (!c->terminated && c->inferred != TYPE_NEVER)
    return false;
  if (!c->terminated && explicit_type && c->expected != TYPE_VOID && c->expected != TYPE_UNDEFINED)
    diagnostic(c, child(c, i, j), 2355, "A function whose declared type is neither 'undefined', 'void', nor 'any' must return a value.");
  if (!explicit_type) {
    TypeId inferred = !c->terminated ? TYPE_VOID : c->inferred;
    sig->result = c->async ? promise(c, inferred) : inferred;
    if (sig->result == TYPE_POISON)
      return false;
    c->graph.relations = NULL;
  }
  c->async = false;
  c->flow = outer_flow;
  c->values = outer;
  c->types = types;
  c->terminated = c->in_function = false;
  return true;
}

static bool publish(Checker *c, const char *name, TypeId value, TypeId type) {
  if ((!type && !value) || value == TYPE_POISON || type == TYPE_POISON)
    return false;
  V2Exports *out = c->modules + c->index;
  for (V2Entry *entry = out->entries; entry; entry = entry->next)
    if (eq(entry->name, name))
      return entry->type == type && entry->value == value;
  V2Entry *e = NEW(c->graph.arena, V2Entry);
  *e = (V2Entry){name, value, type, out->entries};
  out->entries = e;
  return true;
}

static bool export_binding(void *data, V2Binding b) {
  Checker *c = data;
  if (!b.exported || b.flags == 2097152 || node(c, b.node).kind == KExportAssignment)
    return true;
  char *name = alloc_zero(c->graph.arena, b.length + 1);
  memcpy(name, b.name, b.length);
  Binding *type = find(c->types, name), *value = find(c->values, name);
  if (!value)
    value = find(c->functions, name);
  return publish(c, name, value ? value->type : 0, type ? type->type : 0);
}

static bool type_only(Checker *c, uint32_t i) {
  V2LexerState l = {.s = c->source, .size = node(c, i).end, .end = c->ast->atoms[i].start};
  v2_next(&l);
  if (l.kind == KImportKeyword || l.kind == KExportKeyword)
    v2_next(&l);
  return l.kind == KTypeKeyword;
}

static bool link_module(Checker *c, uint32_t i) {
  V2AstNode n = node(c, i);
  bool importing = n.kind == KImportDeclaration;
  if (!n.child_count)
    return false;
  uint32_t spec = child(c, i, n.child_count - 1);
  if (node(c, spec).kind != KStringLiteral)
    return false;
  const char *path = slice(c, spec, 1, 1);
  if (!path)
    return false;
  Edge *edge = c->module->edges;
  while (edge && !eq(edge->spec, path))
    edge = edge->next;
  if (!edge || !edge->target)
    return false;
  size_t k = 0;
  while (k < c->project->count && c->project->files[k] != edge->target)
    k++;
  if (k == c->project->count || c->modules[k].state != V2_CHECKED)
    return false;
  V2Entry *entries = c->modules[k].entries;
  bool types = type_only(c, i);
  if (c->trace)
    fprintf(stderr, "Linking %s (type-only %u)\n", path, types);
  if (n.child_count == 1) {
    if (!importing)
      for (V2Entry *e = entries; e; e = e->next)
        if (!eq(e->name, "default") && (!types || e->type) && !publish(c, e->name, types ? 0 : e->value, e->type))
          return false;
    return true;
  }
  if (n.child_count != 2)
    return false;
  uint32_t list = child(c, i, 0);
  if (importing) {
    if (node(c, list).kind != KImportClause || node(c, list).child_count != 1)
      return false;
    list = child(c, list, 0);
  }
  bool def = importing && node(c, list).kind == KIdentifier;
  if (!def && node(c, list).kind != (importing ? KNamedImports : KNamedExports))
    return false;
  for (uint32_t j = 0; j < (def ? 1 : node(c, list).child_count); j++) {
    uint32_t item = def ? list : child(c, list, j);
    uint32_t count = node(c, item).child_count;
    if (!def && (count < 1 || count > 2))
      return false;
    const char *name = def ? "default" : text(c, child(c, item, 0));
    const char *alias = text(c, def ? list : child(c, item, count - 1));
    V2Entry *e = entries;
    while (e && !eq(e->name, name))
      e = e->next;
    if (c->trace)
      fprintf(stderr, "Resolving %s as %s: %u/%u\n", name, alias, e ? e->value : 0, e ? e->type : 0);
    if (!e)
      return false;
    bool only = types || (!def && type_only(c, item));
    TypeId value = only ? 0 : e->value;
    if (!value && !e->type)
      return false;
    if (!importing) {
      if (!publish(c, alias, value, e->type))
        return false;
    } else {
      if (find(c->types, alias) || find(c->values, alias))
        return false;
      if (e->type)
        push(c, &c->types, alias, e->type, false);
      if (value)
        push(c, &c->values, alias, value, false);
    }
  }
  return true;
}

static bool register_aliases(Checker *c, uint32_t root) {
  for (uint32_t k = 0; k < node(c, root).child_count; k++) {
    uint32_t i = child(c, root, k);
    V2AstNode n = node(c, i);
    if (n.kind != KTypeAliasDeclaration)
      continue;
    uint32_t j = node(c, child(c, i, 0)).kind == KExportKeyword;
    if (n.child_count <= j + 2)
      continue;
    if (node(c, child(c, i, j)).kind != KIdentifier)
      return false;
    const char *name = text(c, child(c, i, j++));
    if (find(c->types, name))
      return false;
    uint32_t count = n.child_count - j - 1;
    TypeId *constraints = alloc_zero(c->graph.arena, count * sizeof *constraints);
    TypeId id = v2_type(&c->graph, (V2Type){.kind = TYPE_ALIAS, .aliasSymbol = i,
        .aliasCount = count, .aliasTypeArguments = constraints});
    if (id == TYPE_POISON)
      return false;
    push(c, &c->types, name, id, false);
  }
  return true;
}

static bool check_alias(Checker *c, uint32_t i, uint32_t first, TypeId id, bool body) {
  V2Type alias = c->graph.types[id];
  if (alias.kind != TYPE_ALIAS || alias.aliasSymbol != i)
    return false;
  Binding *saved = c->types;
  for (uint32_t k = 0; k < alias.aliasCount; k++) {
    uint32_t param = child(c, i, first + k);
    TypeId type = type_parameter(c, param);
    if (type == TYPE_POISON)
      return false;
    alias.aliasTypeArguments[k] = c->graph.types[type].base;
    if (body && alias.aliasCount == 1)
      c->graph.types[id].parameter = type;
  }
  uint32_t syntax = child(c, i, first + alias.aliasCount);
  if (alias.aliasCount == 1 && mapped_alias(c, i, first, id, syntax)) {
    c->types = saved;
    return true;
  }
  if (body) {
    if (node(c, syntax).kind != KConditionalType && node(c, syntax).kind != KIndexedAccessType)
      return false;
    c->open++;
    TypeId result = annotation(c, syntax);
    c->open--;
    if (result == TYPE_POISON)
      return false;
    c->graph.types[id].base = result;
  }
  c->types = saved;
  return true;
}

static bool nominal_declaration(Checker *c, uint32_t i, uint32_t j) {
  V2AstNode n = node(c, i);
  bool cls = n.kind == KClassDeclaration;
  if (j >= n.child_count || node(c, child(c, i, j)).kind != KIdentifier)
    return false;
  const char *name = text(c, child(c, i, j++));
  if (find(c->types, name) || (cls && find(c->values, name)))
    return false;
  TypeId id = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .literal = name});
  if (id == TYPE_POISON)
    return false;
  push(c, &c->types, name, id, false);
  Binding *saved = c->types;
  TypeId param = 0;
  if (j < n.child_count && node(c, child(c, i, j)).kind == KTypeParameter) {
    param = type_parameter(c, child(c, i, j++));
    if (param == TYPE_POISON)
      return false;
    c->graph.types[id].parameter = param;
  }
  if (!cls) {
    TypeId body = record(c, i, j);
    if (body == TYPE_POISON || c->graph.types[body].signature)
      return false;
    c->graph.types[id].properties = c->graph.types[body].properties;
  } else {
    Signature *ctor = NEW(c->graph.arena, Signature);
    ctor->result = id;
    ctor->implementation = true;
    ctor->parameter = param;
    ctor->constraint = param ? c->graph.types[param].base : 0;
    TypeId constructor = v2_type(&c->graph, (V2Type){.kind = TYPE_CLASS, .signature = ctor});
    if (constructor == TYPE_POISON)
      return false;
    push(c, &c->values, name, constructor, false);
    uint32_t heritage = j;
    bool extends_error = false;
    while (j < n.child_count && node(c, child(c, i, j)).kind == KHeritageClause) {
      uint32_t clause = child(c, i, j++);
      if (!node(c, clause).child_count)
        return false;
      uint32_t base = child(c, clause, 0);
      if (node(c, base).kind == KExpressionWithTypeArguments) {
        if (extends_error || node(c, clause).child_count != 1 || node(c, base).child_count != 1 ||
            !builtin(c, child(c, base, 0), "Error"))
          return false;
        extends_error = true;
        const char *keys[] = {"message", "name"};
        for (unsigned k = 0; k < 2; k++) {
          if (!lib_member(c, "Error", keys[k]))
            return false;
          Property *p = NEW(c->graph.arena, Property);
          *p = (Property){keys[k], TYPE_STRING, c->graph.types[id].properties};
          c->graph.types[id].properties = p;
        }
        ctor->parameters = NEW(c->graph.arena, TypeId);
        ctor->parameters[0] = pair(c, TYPE_STRING, TYPE_UNDEFINED);
        if (ctor->parameters[0] == TYPE_POISON)
          return false;
        ctor->count = 1;
      } else if (node(c, base).kind == KTypeLiteral && node(c, clause).child_count == 1) {
        if (annotation(c, base) == TYPE_POISON)
          return false;
        diagnostic(c, base, 2500, "A class can only implement an identifier/qualified-name with optional type arguments.");
      } else if (node(c, base).kind != KTypeReference)
        return false;
    }
    c->self = id;
    Binding *functions = c->functions;
    c->functions = NULL;
    for (uint32_t k = j; k < n.child_count; k++) {
      uint32_t m = child(c, i, k);
      V2AstNode field = node(c, m);
      bool parameter = field.kind == KConstructor;
      if (parameter) {
        if (ctor->count || field.child_count != 2 || node(c, child(c, m, 0)).kind != KParameter ||
            node(c, child(c, m, 1)).kind != KBlock || node(c, child(c, m, 1)).child_count)
          return false;
        m = child(c, m, 0);
        field = node(c, m);
      }
      uint32_t index = 0;
      uint16_t access = field.child_count ? node(c, child(c, m, 0)).kind : 0;
      if (access == KPrivateKeyword || access == KProtectedKeyword || access == KPublicKeyword)
        index++;
      bool ro = index < field.child_count && node(c, child(c, m, index)).kind == KReadonlyKeyword;
      index += ro;
      if (index >= field.child_count || node(c, child(c, m, index)).kind != KIdentifier)
        return false;
      uint32_t key = child(c, m, index);
      const char *prop = text(c, key);
      if (member(c->graph.types[id], prop))
        return false;
      TypeId type;
      if (field.kind == KMethodDeclaration) {
        if (index || !declare_function(c, m, 0) || !c->signatures[m]->implementation)
          return false;
        type = c->functions->type;
      } else if (parameter && index && field.child_count == index + 2) {
        type = annotation(c, child(c, m, index + 1));
        ctor->parameters = NEW(c->graph.arena, TypeId);
        ctor->parameters[0] = type;
        ctor->count = ctor->required = 1;
      } else if (field.kind == KPropertyDeclaration && field.child_count == index + 2) {
        uint32_t value = child(c, m, index + 1);
        if (node(c, value).kind != KNumericLiteral && node(c, value).kind != KStringLiteral &&
            node(c, value).kind != KTrueKeyword && node(c, value).kind != KFalseKeyword)
          return false;
        type = widen(c, synth_expr(c, value));
      } else
        return false;
      if (type == TYPE_POISON)
        return false;
      Property *p = NEW(c->graph.arena, Property);
      *p = (Property){prop, type, c->graph.types[id].properties, false, ro, location(c, key)};
      if (access == KPrivateKeyword || access == KProtectedKeyword) {
        p->owner = id;
        p->protected_member = access == KProtectedKeyword;
      }
      c->graph.types[id].properties = p;
    }
    c->functions = functions;
    for (uint32_t k = j; k < n.child_count; k++) {
      uint32_t m = child(c, i, k);
      if (node(c, m).kind == KMethodDeclaration && !function(c, m, 0))
        return false;
    }
    for (; heritage < j; heritage++) {
      uint32_t clause = child(c, i, heritage);
      for (uint32_t k = 0; k < node(c, clause).child_count; k++) {
        uint32_t base = child(c, clause, k);
        if (node(c, base).kind == KExpressionWithTypeArguments || node(c, base).kind == KTypeLiteral)
          continue;
        TypeId target = annotation(c, base);
        if (c->graph.types[target].kind != TYPE_RECORD || v2_relate(&c->graph, id, target) != REL_TRUE)
          return false;
      }
    }
    c->self = 0;
  }
  c->types = saved;
  c->graph.relations = NULL;
  return true;
}

static bool declarations(Checker *c) {
  uint32_t root = c->ast->root;
  c->checked = alloc_zero(c->graph.arena, c->ast->nodes_len * sizeof *c->checked);
  c->signatures = alloc_zero(c->graph.arena, c->ast->nodes_len * sizeof *c->signatures);
  for (uint32_t k = 0; k < node(c, root).child_count; k++) {
    uint32_t i = child(c, root, k);
    uint16_t kind = node(c, i).kind;
    if ((kind == KImportDeclaration || kind == KExportDeclaration) && !link_module(c, i))
      return false;
  }
  if (!register_aliases(c, root))
    return false;
  bool pending = false;
  const char *last = NULL;
  for (uint32_t k = 0; k < node(c, root).child_count; k++) {
    uint32_t i = child(c, root, k);
    V2AstNode n = node(c, i);
    uint32_t j = n.child_count && node(c, child(c, i, 0)).kind == KExportKeyword;
    if (pending && n.kind != KFunctionDeclaration)
      return false;
    if (n.kind == KVariableStatement && n.child_count == j + 1) {
      uint32_t list = child(c, i, j);
      if (node(c, list).kind == KVariableDeclarationList && (node(c, list).flags & 2) && node(c, list).child_count == 1) {
        uint32_t d = child(c, list, 0);
        if (node(c, d).child_count == 3 && node(c, child(c, d, 0)).kind == KIdentifier &&
            node(c, child(c, d, 1)).kind == KTypeOperator && !strncmp(text(c, child(c, d, 1)), "unique", 6)) {
          uint32_t op = child(c, d, 1), init = child(c, d, 2);
          if (node(c, op).child_count != 1 || node(c, child(c, op, 0)).kind != KSymbolKeyword ||
              node(c, init).kind != KCallExpression || node(c, init).child_count != 2 ||
              node(c, child(c, init, 1)).kind != KStringLiteral)
            return false;
          uint32_t fn = child(c, init, 0);
          if (!builtin(c, fn, "Symbol") && !(node(c, fn).kind == KPropertyAccessExpression &&
              node(c, fn).child_count == 2 && builtin(c, child(c, fn, 0), "Symbol") &&
              eq(text(c, child(c, fn, 1)), "for") && lib_member(c, "SymbolConstructor", "for")))
            return false;
          TypeId id = v2_type(&c->graph, (V2Type){.kind = TYPE_UNIQUE});
          const char *name = text(c, child(c, d, 0));
          if (id == TYPE_POISON || find(c->values, name))
            return false;
          push(c, &c->values, name, id, false);
          c->checked[d] = true;
        }
      }
    }
    if (n.kind == KEnumDeclaration) {
      if (j < n.child_count && node(c, child(c, i, j)).kind == KConstKeyword)
        j++;
      if (j >= n.child_count || node(c, child(c, i, j)).kind != KIdentifier)
        return false;
      const char *name = text(c, child(c, i, j++));
      if (find(c->types, name) || find(c->values, name))
        return false;
      TypeId type = v2_type(&c->graph, (V2Type){.kind = TYPE_ENUM, .literal = name, .base = TYPE_NUMBER});
      if (type == TYPE_POISON)
        return false;
      Property *head = NULL;
      for (; j < n.child_count; j++) {
        uint32_t item = child(c, i, j);
        uint32_t arity = node(c, item).child_count;
        if (node(c, item).kind != KEnumMember || !arity || arity > 2 ||
            node(c, child(c, item, 0)).kind != KIdentifier ||
            (arity == 2 && node(c, child(c, item, 1)).kind != KNumericLiteral))
          return false;
        const char *key = text(c, child(c, item, 0));
        if (member((V2Type){.properties = head}, key))
          return false;
        Property *p = NEW(c->graph.arena, Property);
        *p = (Property){key, type, head, false, true};
        head = p;
      }
      TypeId value = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = head});
      if (value == TYPE_POISON)
        return false;
      push(c, &c->types, name, type, false);
      push(c, &c->values, name, value, false);
    } else if (n.kind == KClassDeclaration || (n.kind == KInterfaceDeclaration && j + 1 < n.child_count &&
        node(c, child(c, i, j + 1)).kind == KTypeParameter)) {
      if (!nominal_declaration(c, i, j))
        return false;
    } else if (n.kind == KFunctionDeclaration) {
      if (!declare_function(c, i, j)) {
        if (c->trace)
          fprintf(stderr, "Unsupported signature at %u: %.70s\n", n.pos, text(c, i));
        return false;
      }
      if (pending && !eq(last, c->functions->name))
        return false;
      pending = !c->signatures[i]->implementation;
      last = c->functions->name;
    } else if (n.kind == KTypeAliasDeclaration || n.kind == KInterfaceDeclaration) {
      if (j >= n.child_count || node(c, child(c, i, j)).kind != KIdentifier)
        return false;
      const char *name = text(c, child(c, i, j++));
      Binding *existing = find(c->types, name);
      if (existing && n.kind == KInterfaceDeclaration && existing->interface_decl) {
        TypeId other = record(c, i, j);
        V2Type left = c->graph.types[existing->type];
        if (other == TYPE_POISON || left.signature || c->graph.types[other].signature)
          return false;
        Property *added = c->graph.types[other].properties;
        Property *old = added ? member(left, added->name) : NULL;
        if (old && !added->next && old->type != added->type && old->type < TYPE_LITERAL && added->type < TYPE_LITERAL &&
            !added->optional && !old->optional && display(c, old->type) && display(c, added->type)) {
          Report **before = c->tail;
          diagnostic(c, child(c, child(c, i, j), added->readonly), 2717, format(c->graph.arena,
              "Subsequent property declarations must have the same type.  Property '%s' must be of type '%s', but here has type '%s'.",
              old->name, display(c, old->type), display(c, added->type)));
          related(c, *before, old->origin, 6203, format(c->graph.arena, "'%s' was also declared here.", old->name));
          continue;
        }
        TypeId merged = combine_records(c, existing->type, other, false);
        if (merged == TYPE_POISON)
          return false;
        c->graph.relations = NULL;
        c->graph.types[existing->type].properties = c->graph.types[merged].properties;
        continue;
      }
      if (existing) {
        if (n.kind != KTypeAliasDeclaration || !check_alias(c, i, j, existing->type, false))
          return false;
        continue;
      }
      TypeId type = n.kind == KInterfaceDeclaration ? record(c, i, j) :
                    n.child_count == j + 1 ? annotation(c, child(c, i, j)) : TYPE_POISON;
      if (type == TYPE_POISON) {
        if (c->trace)
          fprintf(stderr, "Unsupported type at %u: %.70s\n", n.pos, text(c, i));
        return false;
      }
      push(c, &c->types, name, type, false);
      c->types->declaration = child(c, i, j - 1) + 1;
      c->types->interface_decl = n.kind == KInterfaceDeclaration;
      if (c->types->interface_decl)
        c->graph.types[type].literal = name;
    }
  }
  if (pending)
    return false;
  for (uint32_t k = 0; k < node(c, root).child_count; k++) {
    uint32_t i = child(c, root, k);
    if (node(c, i).kind == KTypeAliasDeclaration) {
      uint32_t j = node(c, child(c, i, 0)).kind == KExportKeyword;
      Binding *b = find(c->types, text(c, child(c, i, j)));
      if (b && c->graph.types[b->type].kind == TYPE_ALIAS && !check_alias(c, i, j + 1, b->type, true))
        return false;
    }
    if (c->signatures[i] && !c->signatures[i]->result) {
      if (!function(c, i, node(c, child(c, i, 0)).kind == KExportKeyword))
        return false;
      c->checked[i] = true;
    }
  }
  return true;
}
static bool check_statement(Checker *, uint32_t);
static bool statement(Checker *c, uint32_t i) {
  bool ok = check_statement(c, i);
  if (!ok && c->trace)
    fprintf(stderr, "Unsupported statement %s at %u: %.70s\n", v2_kind_name(node(c, i).kind),
            node(c, i).pos, text(c, i));
  return ok;
}
static bool check_statement(Checker *c, uint32_t i) {
  V2AstNode n = node(c, i);
  uint32_t j = n.child_count && node(c, child(c, i, 0)).kind == KExportKeyword;
  if (c->terminated && n.kind != KEndOfFile)
    return false;
  switch (n.kind) {
  case KEndOfFile: case KEmptyStatement: return true;
  case KBlock: case KSourceFile: case KVariableStatement: case KVariableDeclarationList: {
    Binding *saved = c->values, *outer = c->scope;
    if (n.kind == KBlock)
      c->scope = saved;
    if (n.kind == KVariableDeclarationList && (!(n.flags & 3) || (n.flags & 4)))
      return false;
    for (; j < n.child_count; j++)
      if (!statement(c, child(c, i, j)))
        return false;
    if (n.kind == KBlock) {
      c->values = saved;
      c->scope = outer;
    }
    return true;
  }
  case KVariableDeclaration: {
    if (c->checked[i])
      return true;
    if (n.child_count < 2 || n.child_count > 3)
      return false;
    uint32_t id = child(c, i, 0), init = child(c, i, n.child_count - 1);
    if (node(c, id).kind == KObjectBindingPattern && n.child_count == 2)
      return destructure(c, id, init);
    if (node(c, id).kind != KIdentifier)
      return false;
    const char *name = text(c, id);
    for (Binding *b = c->values; b && b != c->scope; b = b->next)
      if (eq(b->name, name)) {
        if (!b->declaration || (n.child_count == 3 && annotation(c, child(c, i, 1)) == TYPE_POISON) ||
            synth_expr(c, init) == TYPE_POISON)
          return false;
        const char *message = format(c->graph.arena, "Cannot redeclare block-scoped variable '%s'.", name);
        diagnostic(c, b->declaration - 1, 2451, message);
        diagnostic(c, id, 2451, message);
        return true;
      }
    if (!c->in_function && find(c->functions, name))
      return false;
    bool writable = node(c, n.parent).flags & 1;
    /* Resolve isolated, bare initializer names only after declarations have
       been collected. Repeated spellings can denote forward references. */
    if (!c->in_function && (c->module->is_module || c->project->count == 1)) {
      bool type_use = n.child_count == 3;
      uint32_t use = type_use ? child(c, i, 1) : init;
      if (type_use && node(c, use).kind == KTypeReference && node(c, use).child_count == 1)
        use = child(c, use, 0);
      if (node(c, use).kind == KIdentifier) {
        const char *ref = text(c, use);
        Binding *t = find(c->types, ref);
        if (!find(c->values, ref) && !find(c->functions, ref) && !global(c, ref, SYM_VALUE | SYM_TYPE) &&
            !eq(ref, "undefined") && (!t || (!type_use && t->declaration))) {
          bool single = true;
          for (uint32_t k = 0; k < c->ast->nodes_len; k++)
            if (k != use && node(c, k).kind == KIdentifier && eq(text(c, k), ref) &&
                (!t || k + 1 != t->declaration))
              single = false;
          if (single) {
            if (type_use && synth_expr(c, init) == TYPE_POISON)
              return false;
            diagnostic(c, use, t ? 2693 : 2304, format(c->graph.arena, t ?
                "'%s' only refers to a type, but is being used as a value here." : "Cannot find name '%s'.", ref));
            push(c, &c->values, name, TYPE_ERROR, writable);
            return true;
          }
        }
      }
    }
    TypeId type;
    if (n.child_count == 3) {
      type = annotation(c, child(c, i, 1));
      if (type == TYPE_POISON || check_expr(c, init, type, id) == TYPE_POISON)
        return false;
    } else {
      type = synth_expr(c, init);
      if (writable)
        type = widen(c, type);
    }
    if (type == TYPE_POISON)
      return false;
    if (node(c, n.parent).parent != V2_NONE) {
      uint32_t stmt = node(c, n.parent).parent;
      uint32_t block = node(c, stmt).parent;
      if (block != V2_NONE && node(c, block).kind == KBlock) {
        uint32_t fn = node(c, block).parent;
        if (fn != V2_NONE && node(c, fn).kind == KFunctionDeclaration)
          for (uint32_t k = 0; k < node(c, fn).child_count; k++) {
            uint32_t param = child(c, fn, k);
            if (node(c, param).kind == KParameter && eq(text(c, child(c, param, 0)), name))
              return false;
          }
      }
    }
    push(c, &c->values, name, type, writable);
    c->values->declaration = id + 1;
    flow(c, FLOW_ASSIGN, i, NULL);
    return true;
  }
  case KExpressionStatement: return synth_expr(c, child(c, i, 0)) != TYPE_POISON;
  case KExportAssignment: {
    V2LexerState l = {.s = c->source, .size = n.end, .end = c->ast->atoms[i].start};
    v2_next(&l);
    v2_next(&l);
    if (n.child_count != 1 || l.kind != KDefaultKeyword)
      return false;
    return publish(c, "default", synth_expr(c, child(c, i, 0)), 0);
  }
  case KImportDeclaration: case KExportDeclaration:
  case KEnumDeclaration: case KClassDeclaration: case KTypeAliasDeclaration: case KInterfaceDeclaration:
    return n.parent == c->ast->root;
  case KFunctionDeclaration: return c->checked[i] || function(c, i, j);
  case KBreakStatement: case KContinueStatement:
    if (n.child_count || (!c->loops && !(c->switches && n.kind == KBreakStatement)))
      return false;
    c->terminated = true;
    return true;
  case KForOfStatement: {
    if (n.child_count != 3 || synth_expr(c, child(c, i, 1)) != TYPE_STRINGS)
      return false;
    uint32_t list = child(c, i, 0);
    if (node(c, list).kind != KVariableDeclarationList || node(c, list).child_count != 1)
      return false;
    uint32_t decl = child(c, list, 0);
    if (node(c, decl).child_count != 1 || node(c, child(c, decl, 0)).kind != KIdentifier)
      return false;
    Binding *saved = c->values;
    push(c, &c->values, text(c, child(c, decl, 0)), TYPE_STRING, false);
    c->loops++;
    bool ok = statement(c, child(c, i, 2));
    c->loops--;
    c->terminated = false;
    c->values = saved;
    return ok;
  }
  case KWhileStatement: case KDoStatement: case KForStatement: return loop(c, i);
  case KTryStatement: return try_statement(c, i);
  case KSwitchStatement: return switch_statement(c, i);
  case KIfStatement: return branch(c, i);
  case KReturnStatement: {
    if (!c->in_function || !n.child_count)
      return false;
    uint32_t expression = child(c, i, 0);
    TypeId result = node(c, expression).kind == KConditionalExpression && !c->async && c->expected ?
        conditional(c, expression, c->expected) : node(c, expression).kind == KArrowFunction && c->expected ?
        contextual_arrow(c, expression, c->graph.types[c->expected].signature) : synth_expr(c, expression);
    if (c->async)
      result = awaited(c, result);
    if (result == TYPE_POISON || (c->expected && check_type(c, i, result, c->expected, false) == TYPE_POISON))
      return false;
    c->inferred = v2_union(&c->graph, (TypeId[]){c->inferred, widen(c, result)}, 2);
    flow(c, FLOW_RETURN, i, NULL);
    c->terminated = true;
    return c->inferred != TYPE_POISON;
  }
  case KThrowStatement:
    if (!n.child_count || synth_expr(c, child(c, i, 0)) == TYPE_POISON)
      return false;
    flow(c, FLOW_THROW, i, NULL);
    c->terminated = true;
    return true;
  default: return false;
  }
}

/* Ambient constants have no initializer. Validate the annotation and
   expose the value only after its entire declaration file checks. */
static bool ambient_constants(Checker *c) {
  uint32_t root = c->ast->root;
  for (uint32_t k = 0; k < node(c, root).child_count; k++) {
    uint32_t stmt = child(c, root, k);
    if (node(c, stmt).kind == KEndOfFile)
      continue;
    if (node(c, stmt).kind != KVariableStatement || node(c, stmt).child_count != 2 ||
        node(c, child(c, stmt, 0)).kind != KDeclareKeyword)
      return false;
    uint32_t list = child(c, stmt, 1);
    if (node(c, list).kind != KVariableDeclarationList || !(node(c, list).flags & 2))
      return false;
    for (uint32_t j = 0; j < node(c, list).child_count; j++) {
      uint32_t decl = child(c, list, j);
      if (node(c, decl).kind != KVariableDeclaration || node(c, decl).child_count != 2 ||
          node(c, child(c, decl, 0)).kind != KIdentifier)
        return false;
      const char *name = text(c, child(c, decl, 0));
      TypeId type = annotation(c, child(c, decl, 1));
      if (find(c->values, name) || type == TYPE_POISON || !publish(c, name, type, 0))
        return false;
      push(c, &c->values, name, type, false);
    }
  }
  return true;
}

TypeId v2_check_module(Project *p, size_t index, V2Exports *modules, TypeGraph *graph,
                       const V2Ast *ast, const V2Snapshot *lib) {
  Module *m = p->files[index];
  if (getenv("PULSEC_V2_TRACE"))
    fprintf(stderr, "Checking %s (unresolved %u)\n", m->path, m->unresolved);
  if (strstr(m->source, "@ts-") || strstr(m->source, "/// <reference"))
    return TYPE_POISON;
  if (p->lint || m->unresolved || (m->declaration && m->is_module) || p->unused_locals || p->unused_parameters ||
      m->tsx || !p->strict || m->directives || (!p->active_libs[0] && !p->active_libs[1]))
    return TYPE_POISON;
  Checker c = {.project = p, .module = m, .ast = ast, .lib = lib, .source = m->source, .tail = &m->reports};
  if (!strncmp(c.source, "\xef\xbb\xbf", 3))
    c.source += 3;
  c.trace = getenv("PULSEC_V2_TRACE") != NULL;
  if (!global(&c, "Array", SYM_TYPE) || !global(&c, "String", SYM_TYPE) || !global(&c, "Object", SYM_TYPE))
    return TYPE_POISON;
  c.graph = *graph;
  c.spellings = alloc_zero(graph->arena, ast->nodes_len * sizeof *c.spellings);
  c.modules = modules;
  c.index = index;
  flow(&c, FLOW_START, ast->root, NULL);
  bool ok;
  if (m->declaration)
    ok = ambient_constants(&c);
  else {
    for (size_t j = 0; j < p->count; j++)
      if (p->files[j]->declaration && !p->files[j]->is_module && modules[j].state == V2_CHECKED)
        for (V2Entry *e = modules[j].entries; e; e = e->next)
          push(&c, &c.values, e->name, e->value, false);
    c.scope = c.values;
    ok = declarations(&c) && statement(&c, ast->root) && v2_bind(ast, m->source, export_binding, &c);
  }
  *graph = c.graph;
  return ok ? TYPE_VOID : TYPE_POISON;
}
