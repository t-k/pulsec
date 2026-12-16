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
  uint32_t usage, condition;
  TypeId query, pending_type;
  V2Entry *namespace_entries;
  TypeId assignment_type;
  struct IndexedWrite *writes;
  Binding *pending_value, *merged;
  bool non_nullish;
};
typedef struct PendingConstraint {
  TypeId argument, constraint;
  uint32_t syntax;
  struct PendingConstraint *next;
  const TypeMapper *mapper;
  bool forward_parameter;
} PendingConstraint;
typedef struct PendingArrow {
  uint32_t syntax;
  TypeId target;
  struct PendingArrow *next;
} PendingArrow;
typedef struct NamespaceScope {
  uint32_t declaration;
  Binding *types, *outer, *queries, *owner, *value;
  bool exported;
  struct NamespaceScope *next;
} NamespaceScope;
typedef struct Checker {
  NamespaceScope *scopes;
  PendingConstraint *alias_bases, *return_aliases, *inferred_bounds, *constraints, *instantiations, *projections, *input_checks;
  TypeGraph graph;
  Project *project;
  Module *module;
  size_t index;
  V2Exports *modules;
  const V2Ast *ast;
  const V2Snapshot *lib;
  const char *source;
  const char *jsx_factory;
  TypeId jsx_extension;
  const char **spellings;
  Binding *values, *types, *functions, *library_records;
  Signature **signatures, *super_ctor;
  bool *checked, *used;
  uint8_t *heritage;
  uint8_t *tracked;
  FlowNode *flow;
  Report **tail;
  TypeId expected, inferred, self, yielded;
  unsigned depth, loops, switches, open, inferring;
  TypeId contextual_object;
  Binding *scope;
  bool trace, forwarding, forward_alias;
  unsigned annotation_depth;
  uint32_t last_line, last_start;
  bool in_function, terminated, async, switch_break;
  PendingArrow *arrows;
  Signature *inferring_signature;
  struct Checker *inference_owner;
  Binding *module_literals, *function_queries, *namespace_exports;
} Checker;

static V2AstNode node(Checker *c, uint32_t i) { return c->ast->nodes[i]; }
static uint32_t child(Checker *c, uint32_t i, uint32_t j) {
  return c->ast->children[node(c, i).first_child + j];
}
static const char *text(Checker *c, uint32_t i) {
  if (c->spellings && c->spellings[i])
    return c->spellings[i];
  V2Atom a = c->ast->atoms[i];
  char *s = alloc_zero(c->graph.arena, a.length + 1);
  memcpy(s, c->source + a.start, a.length);
  if (c->spellings)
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
enum { LOCAL_VALUE = 1, LOCAL_TYPE, PARAMETER };
static void track(Checker *c, Binding *binding, uint32_t id, uint8_t kind) {
  if (!c->tracked || (kind == PARAMETER ? !c->project->unused_parameters || binding->name[0] == '_' :
      !c->project->unused_locals || (!c->in_function && !c->module->is_module)))
    return;
  binding->usage = id + 1;
  c->tracked[id] = kind;
}

static void use_binding(Checker *c, Binding *b) {
  for (; b && b->usage; b = b->merged)
    c->used[b->usage - 1] = true;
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
    return c->graph.types[id].base == TYPE_STRING ? format(c->graph.arena, "\"%s\"", c->graph.types[id].literal) :
           c->graph.types[id].literal;
  id = widen(c, id);
  if (id < sizeof names / sizeof *names)
    return names[id];
  if (id == TYPE_BIGINT)
    return "bigint";
  V2Type t = c->graph.types[id];
  if (t.kind == TYPE_APPLICATION) {
    const char *list = "";
    for (uint32_t j = 0; j < t.count; j++) {
      const char *arg = display_at(c, t.members[j], depth + 1);
      if (!arg)
        return NULL;
      list = format(c->graph.arena, "%s%s%s", list, j ? ", " : "", arg);
    }
    return format(c->graph.arena, "%s<%s>", c->graph.types[t.base].literal, list);
  }
  if ((t.kind == TYPE_UNION && t.literal) || t.kind == TYPE_ENUM || t.kind == TYPE_LIB || t.kind == TYPE_PARAMETER)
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
  if (c->last_line && c->last_start <= pos) {
    start = c->last_start;
    line = c->last_line;
  }
  for (uint32_t j = start; j < pos; j++)
    if (c->source[j] == '\n' || (c->source[j] == '\r' && c->source[j + 1] != '\n')) {
      line++;
      start = j + 1;
    }
  c->last_start = start;
  c->last_line = line;
  V2Diag *d = NEW(c->graph.arena, V2Diag);
  *d = (V2Diag){.file_name = c->module->path, .line = line,
                .column = 1 + v2_utf16(c->source + start, pos - start)};
  return d;
}

static bool decline(Checker *c, uint32_t i, const char *reason) {
  V2Exports *module = &c->modules[c->index];
  if (module->decline && !*module->decline) {
    V2Diag *at = location(c, i);
    module->decline = format(c->graph.arena, "%s:%u:%u %s %s", at->file_name, at->line, at->column,
                             v2_kind_name(node(c, i).kind), reason);
  }
  return false;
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
static bool resolve_defaults(Checker *, TypeId, uint32_t);
static bool global(Checker *c, const char *name, uint32_t space) {
  return (v2_spaces(c->lib, v2_lookup(c->lib, name), c->project->active_libs) & space) != 0;
}

static bool active_library(Checker *c, const char *name) {
  for (uint32_t k = 0; k < c->lib->header->section[FILES].count; k++)
    if ((c->project->active_libs[k / 64] & (UINT64_C(1) << (k % 64))) && eq(c->lib->strings + c->lib->files[k].name, name))
      return true;
  return false;
}

static TypeId pair(Checker *c, TypeId a, TypeId b) {
  return v2_union(&c->graph, (TypeId[]){a, b}, 2);
}

static TypeId without(Checker *c, TypeId t, TypeId remove) {
  if (t == remove)
    return TYPE_NEVER;
  if (c->graph.types[t].kind == TYPE_INDEXED && c->graph.types[t].default_type && remove == TYPE_UNDEFINED) {
    V2Type projection = c->graph.types[t];
    projection.default_type = without(c, projection.default_type, remove);
    projection.excluded = remove;
    return v2_type(&c->graph, projection);
  }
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

/* Incremental lookup keeps the first interned ID even if an alias
   resolves to a duplicate literal later in declaration order. */
typedef struct NameEntry {
  TypeId id;
  struct NameEntry *next;
} NameEntry;

enum { NAME_BUCKETS = 1024 };
struct NameIndex {
  uint32_t indexed;
  NameEntry *entries[NAME_BUCKETS];
};

static unsigned name_hash(const char *value) {
  unsigned hash = 0;
  while (*value)
    hash = hash * 31u + (unsigned char)*value++;
  return hash % NAME_BUCKETS;
}

static TypeId interned_type(TypeGraph *graph, V2TypeKind kind, const char *name) {
  if (!graph->names || graph->names->indexed > graph->count)
    graph->names = NEW(graph->arena, struct NameIndex);
  struct NameIndex *index = graph->names;
  while (index->indexed < graph->count) {
    TypeId id = index->indexed++;
    const V2Type *type = graph->types + id;
    if (!type->literal || (type->kind != TYPE_LIB &&
        ((type->kind != TYPE_LITERAL && type->kind != TYPE_TEMPLATE) || type->base != TYPE_STRING || type->fresh)))
      continue;
    NameEntry **head = &index->entries[name_hash(type->literal)];
    NameEntry *entry = NEW(graph->arena, NameEntry);
    *entry = (NameEntry){id, *head};
    *head = entry;
  }
  TypeId found = 0;
  for (NameEntry *p = index->entries[name_hash(name)]; p; p = p->next) {
    const V2Type *type = graph->types + p->id;
    if (type->kind == kind && eq(type->literal, name))
      found = p->id;
  }
  return found;
}

static TypeId string_type(Checker *c, V2TypeKind kind, const char *value) {
  TypeId prior = interned_type(&c->graph, kind, value);
  if (prior)
    return prior;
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

static bool builtin(Checker *, uint32_t, const char *);
static TypeId function_type(Checker *, uint32_t);
static bool lib_member(Checker *, const char *, const char *);
static bool declare_function(Checker *, uint32_t, uint32_t);
static const char *literal_key(Checker *, TypeId);
static const char *symbol_key(Checker *c, uint32_t key) {
  if (node(c, key).kind != KComputedPropertyName || node(c, key).child_count != 1)
    return NULL;
  uint32_t ref = child(c, key, 0);
  TypeId type = 0;
  if (node(c, ref).kind == KIdentifier) {
    Binding *b = find(c->values, text(c, ref));
    if (b) {
      use_binding(c, b);
      type = b->type;
    }
  } else if (node(c, ref).kind == KPropertyAccessExpression && node(c, ref).child_count == 2) {
    if (builtin(c, child(c, ref, 0), "Symbol") &&
        (eq(text(c, child(c, ref, 1)), "iterator") || eq(text(c, child(c, ref, 1)), "toStringTag") || eq(text(c, child(c, ref, 1)), "toPrimitive")))
      return format(c->graph.arena, "[Symbol.%s]", text(c, child(c, ref, 1)));
    Binding *ns = find(c->types, text(c, child(c, ref, 0)));
    if (ns) {
      use_binding(c, ns);
      for (V2Entry *e = ns->namespace_entries; e; e = e->next)
        if (eq(e->name, text(c, child(c, ref, 1))))
          type = e->value;
    }
  }
  return c->graph.types[type].kind == TYPE_UNIQUE ? format(c->graph.arena, "[%u]", type) : NULL;
}

static TypeId keys(Checker *c);
static bool suppressed_line(Checker *, uint32_t);
static Property *instance_member(Checker *, TypeId, const char *);
static bool inherits_record(Checker *c, TypeId source, TypeId target) {
  for (unsigned depth = 0; depth < 64; depth++) {
    V2Type record = c->graph.types[source];
    if (record.kind == TYPE_APPLICATION)
      record = c->graph.types[record.base];
    if (record.kind != TYPE_RECORD || record.incomplete || !record.heritage)
      return false;
    source = record.heritage;
    if (source == target)
      return true;
  }
  return false;
}

static TypeId concrete_record(Checker *, TypeId, unsigned);
static void postpone_constraint(Checker *, uint32_t, TypeId, TypeId);

static TypeId record(Checker *c, uint32_t i, uint32_t first) {
  bool readonly_index = false;
  Property *props = NULL, *inherited = NULL;
  TypeId index = 0, number_index = 0, construct = 0;
  bool array_interface = false;
  Signature *callable = NULL;
  for (uint32_t j = first; j < node(c, i).child_count; j++) {
    uint32_t p = child(c, i, j);
    V2AstNode n = node(c, p);
    if (n.kind == KIndexSignature && n.child_count >= 2 && !index) {
      readonly_index = node(c, child(c, p, 0)).kind == KReadonlyKeyword;
      if (n.child_count != 2u + readonly_index)
        return TYPE_POISON;
      uint32_t param = child(c, p, readonly_index);
      if (node(c, param).kind == KParameter && node(c, param).child_count == 2 &&
          node(c, child(c, param, 1)).kind == KNumberKeyword && !number_index) {
        number_index = annotation(c, child(c, p, 1 + readonly_index));
        if (number_index == TYPE_POISON)
          return TYPE_POISON;
        continue;
      }
      if (node(c, param).kind != KParameter || node(c, param).child_count != 2 ||
          (node(c, child(c, param, 1)).kind != KStringKeyword && annotation(c, child(c, param, 1)) != keys(c)))
        return TYPE_POISON;
      index = annotation(c, child(c, p, 1 + readonly_index));
      if (index == TYPE_POISON)
        return TYPE_POISON;
      continue;
    }
    if (n.kind == KHeritageClause && j == first && n.child_count) {
      for (uint32_t k = 0; k < n.child_count; k++) {
        uint32_t syntax = child(c, p, k);
        TypeId parent = annotation(c, syntax);
        V2Type base = c->graph.types[parent];
        if (base.kind == TYPE_DEFERRED && base.parameter && c->graph.types[base.parameter].kind == TYPE_ALIAS &&
            c->self && node(c, i).kind == KInterfaceDeclaration && !c->graph.types[c->self].parameter_count &&
            n.child_count == 1) {
          PendingConstraint *use = NEW(c->graph.arena, PendingConstraint);
          *use = (PendingConstraint){c->self, parent, syntax, c->alias_bases};
          c->alias_bases = use;
          continue;
        }
        if (base.kind == TYPE_ARRAY && !base.readonly && n.child_count == 1) {
          array_interface = true;
          number_index = base.base;
          continue;
        }
        if (base.kind == TYPE_LIB && eq(base.literal, "File") && lib_member(c, "File", "name") &&
            lib_member(c, "File", "lastModified") && lib_member(c, "Blob", "type") && lib_member(c, "Blob", "size")) {
          Property *props = alloc_zero(c->graph.arena, 4 * sizeof *props);
          props[0] = (Property){"name", TYPE_STRING, props + 1, false, true};
          props[1] = (Property){"lastModified", TYPE_NUMBER, props + 2, false, true};
          props[2] = (Property){"type", TYPE_STRING, props + 3, false, true};
          props[3] = (Property){"size", TYPE_NUMBER, NULL, false, true};
          base = (V2Type){.kind = TYPE_RECORD, .properties = props};
        }
        if (parent == TYPE_EXCEPTION) {
          Property *message = NEW(c->graph.arena, Property), *name = NEW(c->graph.arena, Property);
          *message = (Property){"message", TYPE_STRING, name};
          *name = (Property){"name", TYPE_STRING};
          base = (V2Type){.kind = TYPE_RECORD, .properties = message};
        }
        if ((base.kind == TYPE_APPLICATION || base.kind == TYPE_RECORD) && c->self && n.child_count == 1 &&
            node(c, i).kind == KInterfaceDeclaration) {
          c->graph.types[c->self].heritage = parent;
          if (base.kind == TYPE_APPLICATION)
            c->graph.types[c->self].lazy |= c->graph.types[base.base].lazy;
        }
        if (base.kind == TYPE_APPLICATION || (base.kind == TYPE_DEFERRED && base.literal && eq(base.literal, "Omit"))) {
          TypeId body = concrete_record(c, parent, 0);
          base = c->graph.types[body];
        }
        if (base.kind != TYPE_RECORD || base.incomplete || (base.signature && callable) ||
            (index && base.base && index != base.base)) {
          decline(c, syntax, "unsupported interface base");
          return TYPE_POISON;
        }
        if (base.construct) {
          if (construct)
            return TYPE_POISON;
          construct = base.construct;
        }
        if (base.number_index) {
          if (number_index && number_index != base.number_index)
            return TYPE_POISON;
          number_index = base.number_index;
        }
        if (base.signature)
          callable = base.signature;
        if (base.base)
          index = base.base;
        /* Each base has already been checked for duplicate declarations.
           Compare against earlier bases only, never the growing copy. */
        Property *previous = inherited;
        for (Property *field = base.properties; field; field = field->next) {
          Property *other = member((V2Type){.properties = previous}, field->name);
          if (other) {
            /* Keep both obligations when a derived property explicitly
               refines the two bases. The merge below checks each one. */
            bool overridden = false;
            for (uint32_t h = j + 1; h < node(c, i).child_count; h++) {
              uint32_t own = child(c, i, h);
              if (node(c, own).kind == KPropertySignature && node(c, own).child_count >= 2 &&
                  eq(text(c, child(c, own, 0)), field->name)) {
                overridden = true;
                break;
              }
            }
            if (!overridden && (other->optional != field->optional || other->owner != field->owner ||
                (other->type != field->type && (!field->origin || !other->origin || other->readonly != field->readonly ||
                 v2_relate(&c->graph, other->type, field->type) != REL_TRUE ||
                 v2_relate(&c->graph, field->type, other->type) != REL_TRUE))))
              return TYPE_POISON;
            if (!overridden)
              continue;
          }
          Property *copy = NEW(c->graph.arena, Property);
          *copy = *field;
          copy->next = inherited;
          inherited = copy;
        }
      }
      continue;
    }
    if (n.kind == KConstructSignature) {
      TypeId type = function_type(c, p);
      if (type == TYPE_POISON || construct)
        return TYPE_POISON;
      construct = type;
      continue;
    }
    if (n.kind == KCallSignature) {
      TypeId type = function_type(c, p);
      if (type == TYPE_POISON)
        return decline(c, p, "invalid method signature"), TYPE_POISON;
      Signature *sig = c->graph.types[type].signature;
      sig->ambient = true;
      sig->implementation = false;
      sig->overload = callable;
      callable = sig;
      continue;
    }
    if (n.kind == KMethodSignature && n.child_count >= 2) {
      uint32_t key = child(c, p, 0);
      const char *method = node(c, key).kind == KIdentifier ? text(c, key) : symbol_key(c, key);
      if (!method)
        return decline(c, key, "unresolved method key"), TYPE_POISON;
      Property *saved = c->graph.types[c->self].properties;
      if (c->self && node(c, i).kind == KInterfaceDeclaration)
        c->graph.types[c->self].properties = props;
      TypeId type = function_type(c, p);
      if (c->self && node(c, i).kind == KInterfaceDeclaration)
        c->graph.types[c->self].properties = saved;
      if (type == TYPE_POISON)
        return decline(c, p, "invalid method signature"), TYPE_POISON;
      Property *previous = member((V2Type){.properties = props}, method);
      Signature *signature = c->graph.types[type].signature;
      signature->ambient = true;
      signature->implementation = false;
      if (previous) {
        Signature *prior = c->graph.types[previous->type].signature;
        if (!prior || !prior->ambient || previous->optional)
          return TYPE_POISON;
        signature->overload = prior;
        previous->type = type;
        continue;
      }
      Property *prop = NEW(c->graph.arena, Property);
      bool optional = node(c, child(c, p, 1)).kind == KQuestionToken;
      *prop = (Property){method, optional ? pair(c, type, TYPE_UNDEFINED) : type, props, optional};
      props = prop;
      continue;
    }
    if (n.kind != KPropertySignature || n.child_count < 2)
      return decline(c, p, "unsupported record member"), TYPE_POISON;
    bool ro = node(c, child(c, p, 0)).kind == KReadonlyKeyword;
    bool optional = n.child_count == 3u + ro;
    if ((!optional && n.child_count != 2u + ro) ||
        (optional && node(c, child(c, p, ro + 1)).kind != KQuestionToken))
      return TYPE_POISON;
    uint32_t key = child(c, p, ro);
    const char *name = text(c, key);
    if (node(c, key).kind == KComputedPropertyName && node(c, key).child_count == 1) {
      const char *symbol = symbol_key(c, key);
      Binding *constant = find(c->module_literals, text(c, child(c, key, 0)));
      if (symbol)
        name = symbol;
      else if (constant && literal_key(c, constant->type)) {
        name = literal_key(c, constant->type);
        use_binding(c, constant);
      }
      else if (!eq(name, "[Symbol.toStringTag]") || find(c->values, "Symbol") || !global(c, "Symbol", SYM_VALUE))
        return TYPE_POISON;
    } else if (node(c, key).kind == KStringLiteral) {
      name = slice(c, key, 1, 1);
      if (!name)
        return TYPE_POISON;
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
  Property *declared = props;
  for (Property *p = inherited, *next; p; p = next) {
    next = p->next;
    Property *own = member((V2Type){.properties = declared}, p->name);
    if (own) {
      V2Type application = c->graph.types[own->type];
      /* A completed interface has already validated its own overrides. */
      if (!own->optional && c->graph.types[p->type].kind == TYPE_RECORD && inherits_record(c, own->type, p->type))
        continue;
      if (!own->optional && application.kind == TYPE_APPLICATION && application.count &&
          c->graph.types[p->type].kind == TYPE_RECORD) {
        V2Type owner = c->graph.types[application.base];
        if (!owner.incomplete && owner.parameter_count == application.count) {
          TypeId body = concrete_record(c, own->type, 0);
          if (body != TYPE_POISON && v2_relate(&c->graph, body, p->type) == REL_TRUE)
            continue;
        }
        if (owner.heritage && owner.parameter_count == application.count) {
          TypeMapper *map = alloc_zero(c->graph.arena, application.count * sizeof *map);
          for (uint32_t k = 0; k < application.count; k++)
            map[k] = (TypeMapper){owner.parameters[k], application.members[k], k ? map + k - 1 : NULL};
          TypeId base = v2_instantiate(&c->graph, owner.heritage, map[application.count - 1]);
          if (c->graph.types[base].kind == TYPE_APPLICATION)
            base = concrete_record(c, base, 0);
          if (base != TYPE_POISON && v2_relate(&c->graph, base, p->type) == REL_TRUE)
            continue;
        }
      }
      if (!own->optional && application.kind == TYPE_DEFERRED && application.parameter &&
          c->graph.types[p->type].kind == TYPE_RECORD && c->graph.types[p->type].base == TYPE_UNKNOWN &&
          !c->graph.types[p->type].properties) {
        V2Type body = c->graph.types[c->graph.types[application.parameter].base];
        bool indexed = false;
        for (uint32_t k = 0; body.intersection && k < body.aliasCount; k++)
          indexed |= v2_relate(&c->graph, body.aliasTypeArguments[k], p->type) == REL_TRUE;
        if (indexed)
          continue;
      }
      if ((c->open || c->self) && (p->optional || (!own->optional &&
          (c->graph.types[p->type].kind == TYPE_FUNCTION || c->graph.types[p->type].kind == TYPE_APPLICATION ||
           application.incomplete || application.kind == TYPE_UNION || application.kind == TYPE_APPLICATION))) &&
          v2_relate(&c->graph, own->type, p->type) != REL_TRUE) {
        postpone_constraint(c, i, own->type, p->type);
        continue;
      }
      /* skipLibCheck still needs the derived property's declared type. */
      if (!(c->module->declaration && c->project->skip_lib_check) &&
          ((!p->optional && own->optional) || v2_relate(&c->graph, own->type, p->type) != REL_TRUE))
        return decline(c, i, format(c->graph.arena, "incompatible inherited member %s", p->name)), TYPE_POISON;
      continue;
    }
    p->next = props;
    props = p;
  }
  if (index)
    for (Property *p = props; p; p = p->next)
      if (v2_relate(&c->graph, p->type, index) != REL_TRUE)
        return TYPE_POISON;
  if (array_interface) {
    if (index || callable || construct)
      return TYPE_POISON;
    for (Property *p = props; p; p = p->next)
      if (!p->optional || lib_member(c, "Array", p->name))
        return TYPE_POISON;
  }
  return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .array_interface = array_interface, .base = index, .number_index = number_index, .construct = construct, .properties = props, .signature = callable, .readonly = readonly_index});
}

static TypeId template_type(Checker *c, uint32_t i) {
  uint32_t count = node(c, i).child_count;
  if ((count != 2 && count != 3) || !eq(text(c, child(c, i, 0)), "`${"))
    return TYPE_POISON;
  uint32_t first = child(c, i, 1);
  if (node(c, first).child_count != 2)
    return TYPE_POISON;
  TypeId start = annotation(c, child(c, first, 0));
  const char *literal = slice(c, child(c, first, 1), 1, count == 2 ? 1 : 2);
  if (!literal)
    return TYPE_POISON;
  if (count == 2)
    return start == TYPE_NUMBER ? string_type(c, TYPE_TEMPLATE, literal) : TYPE_POISON;
  uint32_t second = child(c, i, 2);
  if (node(c, second).child_count != 2 || !eq(text(c, child(c, second, 1)), "}`"))
    return TYPE_POISON;
  TypeId end = annotation(c, child(c, second, 0));
  if (start == TYPE_NUMBER)
    return map_strings(c, end, NULL, literal);
  V2Type a = c->graph.types[start], b = c->graph.types[end];
  uint32_t rows = a.kind == TYPE_UNION ? a.count : 1, cols = b.kind == TYPE_UNION ? b.count : 1;
  if (!cols || !rows || rows > 4096 / cols)
    return TYPE_POISON;
  TypeId *items = alloc_zero(c->graph.arena, rows * cols * sizeof *items);
  for (uint32_t j = 0; j < rows; j++) {
    const char *left = literal_key(c, a.kind == TYPE_UNION ? a.display[j] : start);
    if (!left)
      return TYPE_POISON;
    for (uint32_t k = 0; k < cols; k++) {
      const char *right = literal_key(c, b.kind == TYPE_UNION ? b.display[k] : end);
      if (!right)
        return TYPE_POISON;
      items[j * cols + k] = string_type(c, TYPE_LITERAL, format(c->graph.arena, "%s%s%s", left, literal, right));
    }
  }
  return v2_union(&c->graph, items, rows * cols);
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

/* Resolve literal unions from the active snapshot so DOM and worker libraries
   retain their own sets of admissible string constants. */
static TypeId library_strings(Checker *c, const char *name) {
  const V2Snapshot *s = c->lib;
  const V2Symbol *sym = v2_lookup(s, name);
  for (uint32_t k = sym ? sym->first_decl : V2_NONE; k != V2_NONE; k = s->decls[k].next) {
    V2Declaration d = s->decls[k];
    if (!(c->project->active_libs[d.file / 64] & (UINT64_C(1) << (d.file % 64))))
      continue;
    V2AstNode decl = s->nodes[d.node];
    if (decl.kind != KTypeAliasDeclaration || decl.child_count != 2)
      continue;
    V2AstNode body = s->nodes[s->children[decl.first_child + 1]];
    if (body.kind != KUnionType)
      continue;
    TypeId *parts = alloc_zero(c->graph.arena, body.child_count * sizeof(TypeId));
    for (uint32_t j = 0; j < body.child_count; j++) {
      V2AstNode part = s->nodes[s->children[body.first_child + j]];
      if (part.kind != KLiteralType || part.child_count != 1)
        return TYPE_POISON;
      uint32_t id = s->children[part.first_child];
      V2Atom atom = s->atoms[id];
      if (s->nodes[id].kind != KStringLiteral || atom.length < 2)
        return TYPE_POISON;
      const char *raw = s->strings + s->files[d.file].source + atom.start;
      if (memchr(raw, '\\', atom.length))
        return TYPE_POISON;
      parts[j] = string_type(c, TYPE_LITERAL, format(c->graph.arena, "%.*s", (int)atom.length - 2, raw + 1));
    }
    TypeId result = v2_union(&c->graph, parts, body.child_count);
    if (c->graph.types[result].kind != TYPE_UNION)
      return TYPE_POISON;
    V2Type named = c->graph.types[result];
    named.literal = name;
    return v2_type(&c->graph, named);
  }
  return TYPE_POISON;
}

static const char *lib_name(Checker *, uint32_t, uint32_t);
static const char *lib_reference(Checker *, uint32_t, uint32_t);

/* Lower a single non-generic ambient interface with the ordinary record
   checker. Snapshot node IDs are absolute, so this borrowed view does not
   use the source module's spelling cache or lexical bindings. */
static TypeId library_record(Checker *c, const char *name) {
  Binding *cached = find(c->library_records, name);
  if (cached)
    return cached->type;
  const V2Snapshot *s = c->lib;
  const V2Symbol *sym = v2_lookup(s, name);
  const V2Declaration *decl = NULL;
  for (uint32_t k = sym ? sym->first_decl : V2_NONE; k != V2_NONE; k = s->decls[k].next) {
    const V2Declaration *d = s->decls + k;
    if (!(c->project->active_libs[d->file / 64] & (UINT64_C(1) << (d->file % 64))) ||
        s->nodes[d->node].kind != KInterfaceDeclaration)
      continue;
    if (decl)
      return TYPE_POISON;
    decl = d;
  }
  if (!decl)
    return TYPE_POISON;
  V2Ast ast = {.nodes = (V2AstNode *)s->nodes, .children = (uint32_t *)s->children,
      .atoms = (V2Atom *)s->atoms, .nodes_len = s->header->section[NODES].count, .root = decl->node};
  V2File file = s->files[decl->file];
  Module module = {.path = format(c->graph.arena, "lib.%s.d.ts", s->strings + file.name), .declaration = true};
  V2Exports exports = {0};
  Checker local = {.graph = c->graph, .lib = s, .project = c->project, .module = &module, .modules = &exports,
      .source = s->strings + file.source, .ast = &ast, .tail = &module.reports, .annotation_depth = c->annotation_depth};
  TypeId slot = v2_type(&local.graph, (V2Type){.kind = TYPE_RECORD, .literal = name, .incomplete = true});
  if (slot == TYPE_POISON)
    return TYPE_POISON;
  local.library_records = c->library_records;
  local.trace = c->trace;
  push(&local, &local.library_records, name, slot, false);
  TypeId type = record(&local, decl->node, 1);
  c->graph = local.graph;
  if (type == TYPE_POISON || module.reports)
    return TYPE_POISON;
  c->graph.types[slot] = c->graph.types[type];
  c->graph.types[slot].literal = name;
  c->library_records = local.library_records;
  return slot;
}

static TypeId global_this_type(Checker *c) {
  TypeId prior = interned_type(&c->graph, TYPE_LIB, "typeof globalThis");
  return prior ? prior : v2_type(&c->graph, (V2Type){.kind = TYPE_LIB, .literal = "typeof globalThis"});
}

static TypeId library_type(Checker *, const char *);

static TypeId dom_exception_constructor(Checker *c) {
  if (!global(c, "DOMException", SYM_VALUE) || !global(c, "DOMException", SYM_TYPE))
    return TYPE_POISON;
  for (TypeId id = TYPE_LITERAL; id < c->graph.count; id++) {
    V2Type type = c->graph.types[id];
    if (type.kind == TYPE_CLASS && type.literal && eq(type.literal, "typeof DOMException"))
      return id;
  }
  TypeId string = pair(c, TYPE_STRING, TYPE_UNDEFINED);
  Signature *sig = NEW(c->graph.arena, Signature);
  sig->result = library_type(c, "DOMException");
  if (sig->result == TYPE_POISON)
    return TYPE_POISON;
  sig->ambient = true;
  sig->count = 2;
  sig->parameters = alloc_zero(c->graph.arena, 2 * sizeof(TypeId));
  sig->parameters[0] = sig->parameters[1] = string;
  return v2_type(&c->graph, (V2Type){.kind = TYPE_CLASS, .literal = "typeof DOMException", .signature = sig});
}

static TypeId library_type(Checker *c, const char *name) {
  if (!global(c, name, SYM_TYPE))
    return TYPE_POISON;
  TypeId prior = interned_type(&c->graph, TYPE_LIB, name);
  if (prior)
    return prior;
  if (eq(name, "KeyAlgorithm") || eq(name, "RsaKeyAlgorithm") || eq(name, "RsaHashedKeyAlgorithm") ||
      eq(name, "EcKeyAlgorithm") || eq(name, "AesKeyAlgorithm") ||
      eq(name, "AesKeyGenParams") || eq(name, "HmacKeyGenParams") || eq(name, "EcKeyGenParams") ||
      eq(name, "RsaHashedKeyGenParams") || eq(name, "RsaKeyGenParams")) {
    const char *parent = eq(name, "RsaHashedKeyAlgorithm") ? "RsaKeyAlgorithm" :
        eq(name, "RsaHashedKeyGenParams") ? "RsaKeyGenParams" : "KeyAlgorithm";
    Property *fields = NULL;
    if (!eq(name, "KeyAlgorithm")) {
      TypeId base = library_type(c, parent);
      if (base == TYPE_POISON)
        return TYPE_POISON;
      fields = c->graph.types[base].properties;
    }
    const V2Snapshot *s = c->lib;
    const V2Symbol *sym = v2_lookup(s, name);
    for (uint32_t k = sym ? sym->first_decl : V2_NONE; k != V2_NONE; k = s->decls[k].next) {
      V2Declaration d = s->decls[k];
      if (!(c->project->active_libs[d.file / 64] & (UINT64_C(1) << (d.file % 64))))
        continue;
      V2AstNode n = s->nodes[d.node];
      if (n.kind != KInterfaceDeclaration)
        continue;
      for (uint32_t j = 0; j < n.child_count; j++) {
        V2AstNode field = s->nodes[s->children[n.first_child + j]];
        if (field.kind != KPropertySignature || (field.child_count != 2 && field.child_count != 3))
          continue;
        const uint32_t *ids = s->children + field.first_child;
        const char *key = lib_name(c, d.file, ids[0]);
        const char *ref = lib_reference(c, d.file, ids[field.child_count - 1]);
        TypeId type = s->nodes[ids[field.child_count - 1]].kind == KStringKeyword ? TYPE_STRING :
            s->nodes[ids[field.child_count - 1]].kind == KNumberKeyword ? TYPE_NUMBER :
            ref && eq(ref, "HashAlgorithmIdentifier") ? pair(c, TYPE_STRING, library_type(c, "KeyAlgorithm")) :
            ref && eq(ref, "NamedCurve") ? TYPE_STRING :
            ref && eq(ref, "BigInteger") ? library_type(c, "Uint8Array") :
            ref && eq(ref, "KeyAlgorithm") && !eq(name, ref) ? library_type(c, ref) : TYPE_POISON;
        if (!key || type == TYPE_POISON)
          return TYPE_POISON;
        Property *p = NEW(c->graph.arena, Property);
        *p = (Property){key, field.child_count == 3 ? pair(c, type, TYPE_UNDEFINED) : type, fields, field.child_count == 3};
        fields = p;
      }
    }
    return fields ? v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = fields, .literal = name}) : TYPE_POISON;
  }
  if (eq(name, "KeyUsage") || eq(name, "KeyType") || eq(name, "KeyFormat"))
    return library_strings(c, name);
  return v2_type(&c->graph, (V2Type){.kind = TYPE_LIB, .literal = name});
}

/* Follow the primary DOM interface chain. Mixins are not implied by a
   matching suffix, and unrelated globals cannot acquire EventTarget. */
static TypeId dom_element(Checker *c, const char *name, unsigned depth) {
  if (depth >= 16)
    return TYPE_POISON;
  TypeId type = library_type(c, name);
  if (type == TYPE_POISON || c->graph.types[type].base || eq(name, "EventTarget"))
    return type;
  const V2Snapshot *s = c->lib;
  const V2Symbol *sym = v2_lookup(s, name);
  for (uint32_t k = sym ? sym->first_decl : V2_NONE; k != V2_NONE; k = s->decls[k].next) {
    V2Declaration d = s->decls[k];
    V2AstNode n = s->nodes[d.node];
    if (n.kind != KInterfaceDeclaration || n.child_count < 2 ||
        !(c->project->active_libs[d.file / 64] & (UINT64_C(1) << (d.file % 64))))
      continue;
    V2AstNode clause = s->nodes[s->children[n.first_child + 1]];
    if (clause.kind != KHeritageClause || !clause.child_count)
      continue;
    const char *parent = lib_reference(c, d.file, s->children[clause.first_child]);
    if (!parent)
      return TYPE_POISON;
    TypeId base = dom_element(c, parent, depth + 1);
    if (base == TYPE_POISON)
      return TYPE_POISON;
    c->graph.types[type].base = base;
    return type;
  }
  return TYPE_POISON;
}

static bool numeric_array(const char *name) {
  return eq(name, "Uint8Array") || eq(name, "Uint8ClampedArray") || eq(name, "Uint16Array") ||
         eq(name, "Uint32Array") || eq(name, "Int8Array") || eq(name, "Int16Array") ||
         eq(name, "Int32Array") || eq(name, "Float32Array") || eq(name, "Float64Array");
}

static bool binary_view(const char *name) {
  return numeric_array(name) || eq(name, "ArrayBuffer");
}

static bool codec(const char *name) {
  return eq(name, "TextEncoder") || eq(name, "TextDecoder");
}

static TypeId promise(Checker *c, TypeId inner) {
  if (inner == TYPE_POISON || !global(c, "Promise", SYM_TYPE))
    return TYPE_POISON;
  return v2_type(&c->graph, (V2Type){.kind = TYPE_PROMISE, .base = inner});
}

static TypeId expand_alias(Checker *, TypeId);
static TypeId expand_union_members(Checker *, TypeId, bool);
static TypeId element_projection(Checker *, TypeId);
static TypeId contextual_union(Checker *, TypeId);
static TypeId resolve_context(Checker *, TypeId);
static TypeId conditional_property(Checker *, V2Type);
static TypeId await_type(Checker *c, TypeId id, TypeId *path, unsigned depth) {
  if (depth >= 128)
    return TYPE_POISON;
  for (unsigned k = 0; k < depth; k++)
    if (path[k] == id)
      return TYPE_POISON;
  path[depth++] = id;
  if (c->graph.types[id].kind == TYPE_PROMISE)
    return await_type(c, c->graph.types[id].base, path, depth);
  V2Type t = c->graph.types[id];
  if (t.kind == TYPE_UNION) {
    TypeId *parts = alloc_zero(c->graph.arena, t.count * sizeof *parts);
    for (uint32_t j = 0; j < t.count; j++)
      parts[j] = await_type(c, t.display[j], path, depth);
    return v2_union(&c->graph, parts, t.count);
  }
  if (t.kind == TYPE_COLLECTION && eq(t.literal, "PromiseLike"))
    return t.members[0];
  if (t.kind == TYPE_APPLICATION && c->graph.types[t.base].thenable) {
    V2Type base = c->graph.types[t.base];
    TypeMapper *map = alloc_zero(c->graph.arena, t.count * sizeof *map);
    for (uint32_t k = 0; k < t.count; k++)
      map[k] = (TypeMapper){base.parameters[k], t.members[k], k ? &map[k - 1] : NULL};
    return expand_alias(c, v2_instantiate(&c->graph, base.thenable, map[t.count - 1]));
  }
  if (t.kind == TYPE_DEFERRED && t.parameter) {
    /* Awaiting an already awaited leaf or a non-thenable tuple projection
       preserves the recursive conditional's identity. */
    V2Type branch = c->graph.types[c->graph.types[t.parameter].base];
    for (unsigned k = 0; k < 16 && branch.conditional; k++) {
      V2Type yes = c->graph.types[branch.aliasTypeArguments[2]];
      if (!yes.literal || !eq(yes.literal, "mutable projection") || yes.aliasCount != 2 ||
          c->graph.types[yes.aliasTypeArguments[1]].parameter != t.parameter)
        break;
      branch = c->graph.types[branch.aliasTypeArguments[3]];
      if (branch.literal && eq(branch.literal, "Awaited"))
        return id;
    }
    if (t.aliasCount == 1 && branch.conditional && branch.aliasTypeArguments[3] == TYPE_UNDEFINED) {
      V2Type pattern = c->graph.types[branch.aliasTypeArguments[1]];
      V2Type choice = c->graph.types[branch.aliasTypeArguments[2]];
      if (choice.conditional && choice.aliasTypeArguments[0] == choice.aliasTypeArguments[2] &&
          c->graph.types[choice.aliasTypeArguments[0]].inferred && pattern.kind == TYPE_UNION) {
        for (uint32_t j = 0; j < pattern.count; j++) {
          V2Type arm = c->graph.types[pattern.members[j]], model = c->graph.types[arm.parameter];
          V2Type body = c->graph.types[model.base];
          if (!body.intersection || body.aliasCount != 2 || arm.aliasCount != 2 || model.aliasCount != 2 ||
              !model.parameters || arm.aliasTypeArguments[1] != choice.aliasTypeArguments[0])
            continue;
          V2Type extra = c->graph.types[body.aliasTypeArguments[1]];
          for (Property *p = extra.properties; p; p = p->next) {
            Property *q = instance_member(c, t.aliasTypeArguments[0], p->name);
            if (p->type == model.parameters[1] && !p->optional && q && !q->optional && q->type == TYPE_UNKNOWN)
              return TYPE_UNKNOWN;
          }
        }
      }
    }
    TypeId property = conditional_property(c, t);
    if (property != TYPE_POISON)
      return await_type(c, property, path, depth);
    V2Type alias = c->graph.types[t.parameter];
    if (alias.kind == TYPE_ALIAS && alias.aliasCount == t.aliasCount && alias.parameters && t.aliasCount) {
      TypeMapper *map = alloc_zero(c->graph.arena, t.aliasCount * sizeof *map);
      for (unsigned k = 0; k < t.aliasCount; k++)
        map[k] = (TypeMapper){alias.parameters[k], t.aliasTypeArguments[k], k ? map + k - 1 : NULL};
      TypeId result = v2_instantiate(&c->graph, alias.base, map[t.aliasCount - 1]);
      if (result != TYPE_POISON && result != id)
        return await_type(c, result, path, depth);
    }
  }
  if (t.kind == TYPE_DEFERRED && t.literal && eq(t.literal, "mapped") && t.aliasCount == 2 &&
      t.aliasTypeArguments[1] == TYPE_UNKNOWN)
    return id;
  if (t.kind == TYPE_DEFERRED || member(t, "then"))
    return TYPE_POISON;
  return id;
}

static TypeId awaited(Checker *c, TypeId id) {
  TypeId path[128];
  return await_type(c, id, path, 0);
}

/* A nullary callable contributes an empty tuple to Parameters<F>.
   An unrestricted rest array already includes that tuple. */
static bool unrestricted_union(Checker *c, TypeId id) {
  V2Type u = c->graph.types[id];
  if (u.kind != TYPE_UNION)
    return false;
  bool rest = false, any_result = false;
  for (uint32_t k = 0; k < u.count; k++) {
    Signature *fn = c->graph.types[u.members[k]].signature;
    if (!fn || fn->generic || fn->overload || fn->this_type || !fn->result || fn->required)
      return false;
    any_result |= fn->result == TYPE_ANY;
    if (fn->count) {
      if (!fn->rest || fn->count != 1 || c->graph.types[fn->parameters[0]].kind != TYPE_ARRAY ||
          c->graph.types[fn->parameters[0]].base != TYPE_ANY)
        return false;
      rest = true;
    }
  }
  return rest && any_result;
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

/* Check negative positions in interface fields, following a generic
   alias through its formal parameter once the alias body is available. */
static bool input_positions(Checker *c, TypeId id, TypeId param, bool negative, unsigned depth) {
  if (id == param)
    return negative;
  if (depth >= 64)
    return false;
  V2Type t = c->graph.types[id];
  if (t.kind == TYPE_FUNCTION && t.signature) {
    for (Signature *sig = t.signature; sig; sig = sig->overload) {
      for (uint32_t k = 0; k < sig->count; k++)
        if (!input_positions(c, sig->parameters[k], param, !negative, depth + 1))
          return false;
      if (!input_positions(c, sig->result, param, negative, depth + 1))
        return false;
    }
  } else if (t.kind == TYPE_UNION || t.kind == TYPE_TUPLE) {
    for (uint32_t k = 0; k < t.count; k++)
      if (!input_positions(c, t.members[k], param, negative, depth + 1))
        return false;
  } else if (t.kind == TYPE_ARRAY)
    return input_positions(c, t.base, param, negative, depth + 1);
  else if (t.kind == TYPE_RECORD) {
    if (t.signature || t.construct || (t.base && !input_positions(c, t.base, param, negative, depth + 1)))
      return false;
    for (Property *p = t.properties; p; p = p->next)
      if (!input_positions(c, p->type, param, negative, depth + 1))
        return false;
  } else if (t.kind == TYPE_DEFERRED) {
    V2Type alias = c->graph.types[t.parameter];
    return alias.kind == TYPE_ALIAS && alias.base && alias.parameter && t.aliasCount == 1 &&
           t.aliasTypeArguments[0] == param && input_positions(c, alias.base, alias.parameter, negative, depth + 1);
  } else if (t.kind == TYPE_APPLICATION || t.kind == TYPE_INDEXED)
    return false;
  return true;
}

/* A parameter in a function input or key query is not a simple output. */
static bool output_positions(Checker *c, uint32_t i, const char *name, bool input, unsigned depth) {
  V2AstNode n = node(c, i);
  if (depth > 128)
    return false;
  if (input && n.kind == KIdentifier && eq(text(c, i), name))
    return false;
  /* A fixed property read is covariant in its receiver. */
  bool fixed = n.kind == KIndexedAccessType && n.child_count == 2 &&
      node(c, child(c, i, 1)).kind == KLiteralType;
  input |= n.kind == KParameter || n.kind == KTypeOperator || n.kind == KConditionalType ||
           (n.kind == KIndexedAccessType && !fixed) || n.kind == KMappedType;
  for (uint32_t k = 0; k < n.child_count; k++)
    if (!output_positions(c, child(c, i, k), name, input, depth + 1))
      return false;
  return true;
}

static TypeId type_parameter(Checker *c, uint32_t i) {
  V2AstNode n = node(c, i);
  uint32_t first = n.child_count && node(c, child(c, i, 0)).kind == KConstKeyword;
  unsigned variance = VAR_DEFAULT;
  if (!first && n.parent != V2_NONE && node(c, n.parent).kind == KInterfaceDeclaration) {
    if (first < n.child_count && node(c, child(c, i, first)).kind == KInKeyword) {
      variance = VAR_IN;
      first++;
    }
    if (first < n.child_count && node(c, child(c, i, first)).kind == KOutKeyword) {
      variance = variance == VAR_IN ? VAR_BOTH : VAR_OUT;
      first++;
    }
    if (variance == VAR_OUT && first < n.child_count &&
        !output_positions(c, n.parent, text(c, child(c, i, first)), false, 0))
      return TYPE_POISON;
  }
  uint32_t count = n.child_count - first;
  if (n.kind != KTypeParameter || !count || count > 3 ||
      node(c, child(c, i, first)).kind != KIdentifier)
    return TYPE_POISON;
  V2LexerState l = {.s = c->source, .size = n.end, .end = node(c, child(c, i, first)).end};
  if (count > 1)
    v2_next(&l);
  /* A mapped constraint can refer to the parameter in its own key domain. */
  if (count == 2 && l.kind == KExtendsKeyword) {
    uint32_t constraint = child(c, i, first + 1);
    const char *name = text(c, child(c, i, first));
    if (node(c, constraint).kind == KIntersectionType && node(c, constraint).child_count == 2 &&
        node(c, child(c, constraint, 0)).kind == KObjectKeyword) {
      uint32_t map = child(c, constraint, 1);
      if (node(c, map).kind == KMappedType && node(c, map).child_count == 2) {
        uint32_t binder = child(c, map, 0);
        if (node(c, binder).kind == KTypeParameter && node(c, binder).child_count == 2) {
          uint32_t domain = child(c, binder, 1);
          if (node(c, domain).kind == KTypeOperator && node(c, domain).child_count == 1 &&
              !strncmp(text(c, domain), "keyof", 5) && eq(text(c, child(c, domain, 0)), name)) {
            TypeId type = v2_type(&c->graph, (V2Type){.kind = TYPE_PARAMETER, .base = TYPE_UNKNOWN, .literal = name});
            if (type == TYPE_POISON)
              return TYPE_POISON;
            push(c, &c->types, name, type, false);
            c->open++;
            TypeId shape = annotation(c, constraint);
            c->open--;
            if (shape == TYPE_POISON)
              return TYPE_POISON;
            c->graph.types[type].base = shape;
            return type;
          }
        }
      }
    }
  }
  TypeId constraint = TYPE_UNKNOWN, fallback = 0;
  if (count > 1) {
    if (l.kind == KExtendsKeyword || l.kind == KInKeyword)
      constraint = annotation(c, child(c, i, first + 1));
    else if (l.kind != KEqualsToken || count != 2)
      return TYPE_POISON;
    if (l.kind == KEqualsToken || count == 3) {
      fallback = annotation(c, child(c, i, n.child_count - 1));
      if (fallback == TYPE_POISON || constraint == TYPE_POISON)
        return TYPE_POISON;
      if (c->graph.types[fallback].incomplete || c->graph.types[constraint].incomplete ||
          (c->open && (c->graph.types[constraint].kind == TYPE_APPLICATION || c->graph.types[fallback].kind == TYPE_APPLICATION ||
                       c->graph.types[fallback].kind == TYPE_DEFERRED || c->graph.types[fallback].kind == TYPE_ARRAY || c->graph.types[fallback].kind == TYPE_UNION))) {
        PendingConstraint *check = NEW(c->graph.arena, PendingConstraint);
        *check = (PendingConstraint){fallback, constraint, i, c->constraints};
        c->constraints = check;
      } else if (v2_relate(&c->graph, fallback, constraint) != REL_TRUE)
        return decline(c, i, "invalid type parameter default"), TYPE_POISON;
    }
  }
  if (constraint == TYPE_POISON)
    return TYPE_POISON;
  TypeId type = v2_type(&c->graph, (V2Type){.kind = TYPE_PARAMETER, .base = constraint, .default_type = fallback, .variance = variance, .literal = text(c, child(c, i, first))});
  V2Type domain = c->graph.types[constraint];
  if (type != TYPE_POISON && domain.kind == TYPE_DEFERRED && domain.literal && eq(domain.literal, "keyof") &&
      domain.aliasCount == 1 && c->graph.types[domain.aliasTypeArguments[0]].kind == TYPE_PARAMETER)
    c->graph.types[type].parameter = domain.aliasTypeArguments[0];
  push(c, &c->types, text(c, child(c, i, first)), type, false);
  return type;
}

/* Each result of a conditional predicate must be a subset of its input.
   A true branch may rely on the extends test that selects it. */
static bool predicate_subset(Checker *c, TypeId result, TypeId input, unsigned depth) {
  if (depth >= 24)
    return false;
  if (result == TYPE_NEVER || result == input)
    return true;
  V2Type t = c->graph.types[result];
  if (t.kind == TYPE_PARAMETER && t.parameter)
    return predicate_subset(c, t.parameter, input, depth + 1);
  if (t.kind != TYPE_DEFERRED)
    return false;
  TypeId *args = t.aliasTypeArguments;
  if (t.literal && t.aliasCount == 2 && (eq(t.literal, "Extract") || eq(t.literal, "Exclude")))
    return predicate_subset(c, args[0], input, depth + 1);
  if (t.conditional && t.aliasCount == 4)
    return (predicate_subset(c, args[2], input, depth + 1) ||
        (predicate_subset(c, args[1], input, depth + 1) && v2_relate(&c->graph, args[2], args[0]) == REL_TRUE)) &&
        predicate_subset(c, args[3], input, depth + 1);
  V2Type alias = c->graph.types[t.parameter];
  return alias.kind == TYPE_ALIAS && t.aliasCount == 1 && alias.parameter && args[0] == input &&
      predicate_subset(c, alias.base, alias.parameter, depth + 1);
}

static TypeId function_type(Checker *c, uint32_t i) {
  bool ctor = node(c, i).kind == KConstructor;
  uint32_t count = node(c, i).child_count + ctor;
  if (!count)
    return TYPE_POISON;
  Signature *sig = NEW(c->graph.arena, Signature);
  sig->parameters = alloc_zero(c->graph.arena, count * sizeof *sig->parameters);
  sig->implementation = true;
  sig->origin = location(c, i);
  Binding *saved = c->types;
  uint32_t j = node(c, i).kind == KMethodSignature ||
      (node(c, i).kind == KConstructorType && node(c, child(c, i, 0)).kind == KAbstractKeyword);
  if (node(c, i).kind == KMethodDeclaration) {
    uint16_t modifier = node(c, child(c, i, 0)).kind;
    j = 1 + (modifier == KStaticKeyword || modifier == KAbstractKeyword);
  }
  if (j && count > j && node(c, child(c, i, j)).kind == KQuestionToken)
    j++;
  for (; j + 1 < count && node(c, child(c, i, j)).kind == KTypeParameter; j++) {
    TypeId t = type_parameter(c, child(c, i, j));
    if (t == TYPE_POISON)
      return TYPE_POISON;
    if (!sig->type_count)
      sig->type_params = alloc_zero(c->graph.arena, count * sizeof *sig->type_params);
    sig->type_params[sig->type_count++] = t;
    sig->generic = true;
    if (sig->type_count == 1)
      sig->constraint = c->graph.types[t].base;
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
    if (!sig->count && !rest && arity == 2 && eq(text(c, child(c, param, 0)), "this")) {
      if (sig->this_type)
        return TYPE_POISON;
      sig->this_type = type;
      continue;
    }
    if (rest) {
      if (c->inferring && c->graph.types[type].inferred && c->graph.types[type].base == TYPE_UNKNOWN) {
        TypeId tail = array_of(c, TYPE_UNKNOWN);
        if (tail == TYPE_POISON)
          return TYPE_POISON;
        c->graph.types[type].base = tail;
      }
      if (type == TYPE_ANY)
        type = array_of(c, TYPE_ANY);
      V2Type seq = c->graph.types[bound(c, type)];
      if (seq.kind != TYPE_ARRAY && seq.kind != TYPE_TUPLE &&
          !(seq.kind == TYPE_DEFERRED && c->graph.types[seq.base].kind == TYPE_ARRAY)) {
        if (!c->open || seq.kind != TYPE_DEFERRED || (!seq.parameter && !seq.conditional))
          return TYPE_POISON;
        TypeId array = array_of(c, TYPE_UNKNOWN);
        if (seq.conditional) {
          postpone_constraint(c, param, seq.aliasTypeArguments[2], array);
          postpone_constraint(c, param, seq.aliasTypeArguments[3], array);
        } else
          postpone_constraint(c, param, type, array);
      }
      sig->rest = true;
    } else if (arity == 3) {
      if (node(c, child(c, param, 1)).kind != KQuestionToken)
        return TYPE_POISON;
      type = pair(c, type, TYPE_UNDEFINED);
    } else if (sig->required++ != sig->count)
      return TYPE_POISON;
    sig->parameters[sig->count++] = type;
  }
  if (ctor) {
    c->types = saved;
    sig->result = c->self;
    sig->ambient = true;
    return v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = sig});
  }
  uint32_t result = child(c, i, count - 1);
  if (node(c, i).kind == KFunctionType && node(c, result).kind == KTypePredicate &&
      node(c, result).child_count == 2 && sig->count && !sig->this_type) {
    uint32_t index = 0;
    while (index < sig->count && !eq(text(c, child(c, result, 0)),
           text(c, child(c, child(c, i, sig->type_count + index), 0))))
      index++;
    if (index == sig->count || (index && !sig->generic))
      return TYPE_POISON;
    sig->predicate = annotation(c, child(c, result, 1));
    V2Type predicate = c->graph.types[sig->predicate];
    if (sig->predicate == TYPE_POISON || (!c->inferring &&
        !(predicate.kind == TYPE_DEFERRED && predicate.base == sig->parameters[0]) &&
        !predicate_subset(c, sig->predicate, sig->parameters[index], 0) &&
        v2_relate(&c->graph, sig->predicate, sig->parameters[index]) != REL_TRUE))
      return TYPE_POISON;
    /* Only predicates on the first argument participate in call narrowing. */
    if (index)
      sig->first_name = NULL;
    sig->result = TYPE_BOOLEAN;
  } else if (node(c, i).kind == KMethodSignature && node(c, result).kind == KTypePredicate &&
      node(c, result).child_count == 3 && node(c, child(c, result, 0)).kind == KAssertsKeyword &&
      sig->first_name && eq(text(c, child(c, result, 1)), sig->first_name)) {
    sig->predicate = annotation(c, child(c, result, 2));
    if (sig->predicate == TYPE_POISON || v2_relate(&c->graph, sig->predicate, sig->parameters[0]) != REL_TRUE)
      return TYPE_POISON;
    sig->result = TYPE_VOID;
  } else if (node(c, i).kind == KMethodSignature && node(c, result).kind == KTypePredicate) {
    if (!c->self || node(c, result).child_count != 2 || node(c, child(c, result, 0)).kind != KThisType)
      return TYPE_POISON;
    sig->predicate = annotation(c, child(c, result, 1));
    if (sig->predicate == TYPE_POISON)
      return TYPE_POISON;
    sig->result = TYPE_BOOLEAN;
  } else
    sig->result = annotation(c, result);
  if (!c->inferring || sig->generic)
    c->types = saved;
  if (sig->result == TYPE_POISON)
    return TYPE_POISON;
  return v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = sig});
}

static bool accepts_argument(Checker *, TypeId, TypeId, unsigned);
static TypeId combine_records(Checker *c, TypeId a, TypeId b, bool omit) {
  V2Type left = c->graph.types[a], right = c->graph.types[b];
  if (!omit && (left.kind == TYPE_UNION || right.kind == TYPE_UNION)) {
    V2Type u = left.kind == TYPE_UNION ? left : right;
    if (left.kind == TYPE_UNION && right.kind == TYPE_UNION)
      return TYPE_POISON;
    TypeId *arms = alloc_zero(c->graph.arena, u.count * sizeof *arms);
    for (uint32_t j = 0; j < u.count; j++) {
      if ((u.members[j] == TYPE_UNDEFINED || u.members[j] == TYPE_NULL) &&
          (left.kind == TYPE_RECORD || right.kind == TYPE_RECORD)) {
        arms[j] = TYPE_NEVER;
        continue;
      }
      if (c->graph.types[u.members[j]].kind != TYPE_RECORD)
        return TYPE_POISON;
      arms[j] = combine_records(c, u.members[j], left.kind == TYPE_UNION ? b : a, false);
    }
    return v2_union(&c->graph, arms, u.count);
  }
  if (left.kind != TYPE_RECORD || (left.base && (omit || left.base != TYPE_UNKNOWN)) || (omit ? v2_relate(&c->graph, b, TYPE_STRING) != REL_TRUE :
      right.kind != TYPE_RECORD || (right.base && right.base != left.base)))
    return TYPE_POISON;
  Property *head = omit ? NULL : right.properties;
  for (Property *p = left.properties; p; p = p->next) {
    if (omit) {
      bool excluded = b == TYPE_STRING;
      for (uint32_t k = 0; k < (right.kind == TYPE_UNION ? right.count : 1); k++) {
        V2Type key = right.kind == TYPE_UNION ? c->graph.types[right.members[k]] : right;
        if (key.kind == TYPE_LITERAL && key.base == TYPE_STRING)
          excluded |= eq(p->name, key.literal);
        else
          excluded |= v2_relate(&c->graph, string_type(c, TYPE_LITERAL, p->name), b) == REL_TRUE;
      }
      if (excluded)
        continue;
    }
    Property *other = omit ? NULL : member(right, p->name);
    if (other) {
      if (other->optional && !p->optional && v2_relate(&c->graph, p->type, other->type) == REL_TRUE) {
        Property *required = NEW(c->graph.arena, Property);
        *required = *p;
        required->next = head;
        head = required;
        continue;
      }
      if (p->optional && v2_relate(&c->graph, other->type, p->type) == REL_TRUE)
        continue;
      if ((!p->optional && other->optional) || (other->readonly && !p->readonly) ||
          (v2_relate(&c->graph, other->type, p->type) != REL_TRUE &&
           !(p->readonly && !other->readonly && accepts_argument(c, other->type, p->type, 0))))
        return TYPE_POISON;
      continue;
    }
    Property *copy = NEW(c->graph.arena, Property);
    *copy = *p;
    copy->next = head;
    head = copy;
  }
  return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .base = left.base, .properties = head,
      .signature = omit ? NULL : left.signature ? left.signature : right.signature});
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
    TypeId narrowed = 0;
    if (node(c, test).kind == KTypeReference && node(c, test).child_count == 1 &&
        c->graph.types[args[0]].kind == TYPE_PARAMETER && args[1] != TYPE_POISON) {
      narrowed = v2_type(&c->graph, (V2Type){.kind = TYPE_PARAMETER, .base = args[1], .parameter = args[0]});
      push(c, &c->types, text(c, child(c, test, 0)), narrowed, false);
    }
    args[2] = annotation(c, child(c, i, 2));
    if (narrowed && narrowed != TYPE_POISON && args[2] == narrowed)
      args[2] = args[0];
    c->types = saved;
    args[3] = annotation(c, child(c, i, 3));
    count = 4;
  } else if (n.kind == KMappedType) {
    uint16_t modifier = node(c, child(c, i, 0)).kind;
    uint32_t j = modifier == KMinusToken || modifier == KReadonlyKeyword;
    if (modifier == KMinusToken && j < n.child_count && node(c, child(c, i, j)).kind == KReadonlyKeyword)
      j++;
    if (n.child_count < j + 2)
      return TYPE_POISON;
    args[0] = type_parameter(c, child(c, i, j++));
    if (j + 1 < n.child_count && node(c, child(c, i, j)).kind == KMinusToken)
      j++;
    if (j + 1 < n.child_count && node(c, child(c, i, j)).kind == KQuestionToken)
      j++;
    count = 1;
    if (j + 3 == n.child_count && node(c, child(c, i, j)).kind == KConditionalType &&
        node(c, child(c, i, j + 1)).kind == KQuestionToken) {
      args[count++] = annotation(c, child(c, i, j));
      j += 2;
    }
    if (j + 2 == n.child_count && (node(c, child(c, i, j)).kind == KConditionalType ||
        node(c, child(c, i, j)).kind == KTypeReference))
      args[count++] = annotation(c, child(c, i, j++));
    if (j + 1 != n.child_count)
      return TYPE_POISON;
    args[count++] = annotation(c, child(c, i, j));
    c->types = saved;
  } else {
    if ((n.kind == KTupleType || n.kind == KRestType) && !c->inferring)
      return TYPE_POISON;
    for (; count < n.child_count; count++)
      args[count] = annotation(c, child(c, i, count));
  }
  TypeId result = deferred(c, i, args, count);
  if (result != TYPE_POISON) {
    if (n.kind == KTupleType) {
      TypeId array = array_of(c, TYPE_UNKNOWN);
      if (array == TYPE_POISON)
        return TYPE_POISON;
      c->graph.types[result].base = array;
    } else if (n.kind == KRestType && count == 1 && c->graph.types[args[0]].inferred &&
               c->graph.types[args[0]].base == TYPE_UNKNOWN) {
      TypeId array = array_of(c, TYPE_UNKNOWN);
      if (array == TYPE_POISON)
        return TYPE_POISON;
      c->graph.types[args[0]].base = array;
    } else if (n.kind == KMappedType) {
      TypeId base = TYPE_OBJECT;
      V2Type domain = c->graph.types[bound(c, args[0])];
      if (count == 2 && node(c, child(c, i, 0)).kind == KMinusToken &&
          node(c, child(c, i, 1)).kind == KTypeParameter && n.child_count == 3 &&
          domain.literal && eq(domain.literal, "keyof") && domain.aliasCount == 1) {
        V2Type item = c->graph.types[args[1]];
        if (item.kind == TYPE_DEFERRED && item.parameter && item.aliasCount == 1) {
          V2Type index = c->graph.types[item.aliasTypeArguments[0]];
          if (index.kind == TYPE_INDEXED && index.base == domain.aliasTypeArguments[0] &&
              index.parameter == args[0] && !index.excluded) {
            c->graph.types[result].literal = "mutable projection";
            c->graph.types[result].default_type = index.base;
          }
        }
      }
      if (count == 2 && n.child_count == 2 && args[0] == args[1]) {
        c->graph.types[result].literal = "identity map";
        args[0] = args[1] = c->graph.types[args[0]].base;
      }
      if (count == 2 && n.child_count == 2 && bound(c, args[0]) == keys(c) && args[1] == TYPE_UNKNOWN) {
        uint32_t key = child(c, i, 0);
        if (node(c, key).child_count == 2 && node(c, child(c, key, 1)).kind == KTypeOperator) {
          TypeId owner = annotation(c, child(c, child(c, key, 1), 0));
          if (c->graph.types[owner].kind == TYPE_PARAMETER) {
            c->graph.types[result].literal = "mapped";
            c->graph.types[result].default_type = owner;
          }
        }
      }
      if (count == 2 && n.child_count == 2 && domain.kind == TYPE_DEFERRED && !domain.parameter &&
          domain.aliasCount == 1 && domain.aliasSymbol < c->ast->nodes_len && node(c, domain.aliasSymbol).kind == KTypeOperator) {
        if (c->graph.types[args[1]].kind == TYPE_PARAMETER && args[1] != args[0]) {
          c->graph.types[result].literal = "mapped";
          c->graph.types[result].default_type = domain.aliasTypeArguments[0];
        }
        /* Normalize { [K in keyof T]: F<T[K]> } independently of its local binder. */
        V2Type item = c->graph.types[args[1]];
        if (item.kind == TYPE_ARRAY) {
          V2Type index = c->graph.types[item.base];
          if (index.kind == TYPE_INDEXED && index.base == domain.aliasTypeArguments[0] &&
              index.parameter == args[0] && !index.excluded)
            c->graph.types[result].literal = "mapped array";
        }
        if (item.kind == TYPE_DEFERRED && item.parameter && item.aliasCount == 1 &&
            c->graph.types[item.parameter].kind == TYPE_ALIAS) {
          V2Type index = c->graph.types[item.aliasTypeArguments[0]];
          if (index.kind == TYPE_INDEXED && index.base == domain.aliasTypeArguments[0] &&
              index.parameter == args[0] && !index.excluded) {
            c->graph.types[result].literal = "mapped projection";
            c->graph.types[result].default_type = index.base;
          }
        }
        V2Type seq = c->graph.types[bound(c, domain.aliasTypeArguments[0])];
        if (seq.kind == TYPE_ARRAY) {
          base = array_of(c, args[1]);
          if (base == TYPE_POISON)
            return TYPE_POISON;
        }
      }
      c->graph.types[result].base = base;
    } else if (n.kind == KIntersectionType) {
      c->graph.types[result].intersection = true;
      for (uint32_t k = 0; k < count; k++)
        if (c->graph.types[args[k]].base == TYPE_OBJECT)
          c->graph.types[result].base = TYPE_OBJECT;
    } else if (n.kind == KConditionalType) {
      c->graph.types[result].conditional = true;
      uint32_t parent = node(c, i).parent;
      while (parent != V2_NONE && node(c, parent).kind == KConditionalType)
        parent = node(c, parent).parent;
      bool objects = true, arrays = true, readonly = false, booleans = true, strings = true;
      for (uint32_t k = 2; k < 4; k++) {
        V2Type branch = c->graph.types[bound(c, args[k])];
        V2Type shape = branch.kind == TYPE_DEFERRED ? c->graph.types[branch.base] : branch;
        arrays &= shape.kind == TYPE_NEVER || shape.kind == TYPE_ARRAY || shape.kind == TYPE_TUPLE ||
            (branch.kind == TYPE_DEFERRED && branch.parameter && c->graph.types[branch.parameter].kind == TYPE_ALIAS &&
             c->graph.types[branch.parameter].aliasSymbol == parent);
        readonly |= shape.readonly;
        strings &= shape.kind == TYPE_STRING || v2_relate(&c->graph, bound(c, args[k]), TYPE_STRING) == REL_TRUE;
        booleans &= widen(c, args[k]) == TYPE_BOOLEAN || (branch.kind == TYPE_DEFERRED && branch.base == TYPE_BOOLEAN);
        if (branch.kind != TYPE_RECORD && !(branch.kind == TYPE_DEFERRED && branch.base == TYPE_OBJECT))
          objects = false;
      }
      if (strings)
        c->graph.types[result].base = TYPE_STRING;
      if (booleans)
        c->graph.types[result].base = TYPE_BOOLEAN;
      if (objects)
        c->graph.types[result].base = TYPE_OBJECT;
      if (arrays) {
        TypeId array = array_of(c, TYPE_UNKNOWN);
        if (array == TYPE_POISON)
          return TYPE_POISON;
        V2Type shape = c->graph.types[array];
        shape.readonly = readonly;
        TypeId constraint = v2_type(&c->graph, shape);
        if (constraint == TYPE_POISON)
          return TYPE_POISON;
        c->graph.types[result].base = constraint;
      }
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
  if (t.kind == TYPE_TUPLE) {
    t.readonly = rule.readonly;
    if (rule.mapping == MAP_DEEP) {
      TypeId *items = alloc_zero(c->graph.arena, (t.count + 1) * sizeof *items);
      for (uint32_t k = 0; k < t.count; k++) {
        items[k] = map_properties(c, t.members[k], rule, path, depth + 1);
        if (items[k] == TYPE_POISON)
          return TYPE_POISON;
      }
      t.members = items;
    }
    return v2_type(&c->graph, t);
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

static void postpone_constraint(Checker *c, uint32_t syntax, TypeId arg, TypeId constraint) {
  PendingConstraint *check = NEW(c->graph.arena, PendingConstraint);
  *check = (PendingConstraint){arg, constraint, syntax, c->constraints};
  c->constraints = check;
}

/* Prove a key projection against the source operands of a union of keyof
   types. Conditional branches may use their own extends assumptions. */
static bool projected_keys(Checker *c, TypeId id, const TypeId *sources, unsigned count, TypeId known, unsigned depth) {
  if (depth >= 24 || !count)
    return false;
  if (id == TYPE_NEVER || (known && id == known))
    return true;
  V2Type t = c->graph.types[id];
  if (t.kind == TYPE_INDEXED) {
    V2Type map = c->graph.types[t.base];
    if (map.kind == TYPE_DEFERRED && map.base == TYPE_OBJECT && map.aliasCount == 2) {
      TypeId key = map.aliasTypeArguments[0];
      return c->graph.types[key].kind == TYPE_PARAMETER &&
             projected_keys(c, c->graph.types[key].base, sources, count, known, depth + 1) &&
             projected_keys(c, map.aliasTypeArguments[1], sources, count, key, depth + 1);
    }
  }
  if (t.kind == TYPE_UNION) {
    for (uint32_t j = 0; j < t.count; j++)
      if (!projected_keys(c, t.members[j], sources, count, known, depth + 1))
        return false;
    return true;
  }
  if (t.kind == TYPE_PARAMETER)
    return t.parameter && projected_keys(c, t.parameter, sources, count, known, depth + 1);
  if (t.kind != TYPE_DEFERRED)
    return false;
  TypeId *args = t.aliasTypeArguments;
  if (t.literal && eq(t.literal, "keyof") && t.aliasCount == 1) {
    TypeId source = args[0];
    V2Type narrowed = c->graph.types[source];
    if (narrowed.kind == TYPE_PARAMETER && narrowed.parameter && narrowed.base == TYPE_ANY)
      source = narrowed.parameter;
    for (unsigned j = 0; j < count; j++)
      if (source == sources[j])
        return true;
    return false;
  }
  if (t.conditional && t.aliasCount == 4) {
    TypeId yes = projected_keys(c, args[1], sources, count, known, depth + 1) ? args[0] : known;
    return projected_keys(c, args[2], sources, count, yes, depth + 1) &&
           projected_keys(c, args[3], sources, count, known, depth + 1);
  }
  if (t.intersection)
    for (unsigned j = 0; j < t.aliasCount; j++)
      if (projected_keys(c, args[j], sources, count, known, depth + 1))
        return true;
  if (t.literal && t.aliasCount == 2 && (eq(t.literal, "Extract") || eq(t.literal, "Exclude")))
    return projected_keys(c, args[0], sources, count, known, depth + 1);
  V2Type alias = c->graph.types[t.parameter];
  if (alias.kind != TYPE_ALIAS || !alias.parameters || t.aliasCount != alias.aliasCount || t.aliasCount > 16)
    return false;
  TypeId mapped[16];
  unsigned n = 0;
  for (unsigned j = 0; j < t.aliasCount; j++)
    for (unsigned k = 0; k < count; k++)
      if (args[j] == sources[k]) {
        mapped[n++] = alias.parameters[j];
        break;
      }
  return projected_keys(c, alias.base, mapped, n, 0, depth + 1);
}

static bool result_bound(Checker *, TypeId, TypeId);
static TypeId projection_domain(Checker *, TypeId, TypeId, unsigned);

/* Resolve an indexed access under its operand's constraint. A mapped
   parameter uses the full key domain, including the array's numeric keys. */
static TypeId indexed_bound(Checker *c, V2Type access) {
  TypeId owner = bound(c, access.base);
  V2Type t = c->graph.types[owner];
  TypeId key = bound(c, access.parameter);
  V2Type k = c->graph.types[key];
  if (k.kind == TYPE_DEFERRED && k.aliasCount == 1 && k.aliasTypeArguments[0] == access.base &&
      c->graph.types[k.parameter].kind == TYPE_ALIAS) {
    V2Type alias = c->graph.types[k.parameter], body = c->graph.types[alias.base];
    if (body.literal && eq(body.literal, "Exclude") && body.aliasCount == 2) {
      V2Type keys = c->graph.types[body.aliasTypeArguments[0]], excluded = c->graph.types[body.aliasTypeArguments[1]];
      if (keys.literal && eq(keys.literal, "keyof") && keys.aliasCount == 1 && keys.aliasTypeArguments[0] == alias.parameter &&
          excluded.literal && eq(excluded.literal, "keyof") && excluded.aliasCount == 1 &&
          c->graph.types[excluded.aliasTypeArguments[0]].kind == TYPE_TUPLE)
        key = TYPE_NUMBER;
    }
  }
  if (k.aliasCount == 1 && k.literal && eq(k.literal, "keyof") && k.aliasTypeArguments[0] == access.base) {
    if (t.kind == TYPE_UNION) {
      TypeId values = TYPE_NEVER;
      for (uint32_t h = 0; h < t.count; h++) {
        V2Type arm = c->graph.types[t.members[h]];
        TypeId value = arm.kind == TYPE_RECORD && arm.base ? arm.base :
            projection_domain(c, t.members[h], TYPE_NUMBER, 0);
        if (value == TYPE_POISON)
          return TYPE_POISON;
        values = pair(c, values, value);
      }
      return values;
    }
    if (t.kind == TYPE_ARRAY || t.kind == TYPE_TUPLE)
      key = TYPE_NUMBER;
    else if (t.kind == TYPE_DEFERRED && c->graph.types[t.base].kind == TYPE_ARRAY)
      return c->graph.types[t.base].base;
  }
  if (t.kind == TYPE_RECORD && t.base && (key == keys(c) || key == TYPE_STRING ||
      (k.literal && eq(k.literal, "keyof") && k.aliasCount == 1 && k.aliasTypeArguments[0] == access.base)))
    return t.base;
  if (key != TYPE_NUMBER && !(k.kind == TYPE_LITERAL && k.base == TYPE_STRING))
    return TYPE_POISON;
  return projection_domain(c, owner, key, 0);
}

/* Only use a projection on the right of a constraint when its receiver
   is concrete. A generic receiver's upper bound is insufficient here. */
static TypeId concrete_projection(Checker *c, TypeId id, unsigned depth) {
  if (depth >= 32)
    return TYPE_POISON;
  V2Type t = c->graph.types[id];
  if (t.kind == TYPE_DEFERRED && t.parameter && c->graph.types[t.parameter].kind == TYPE_ALIAS) {
    V2Type body = c->graph.types[c->graph.types[t.parameter].base];
    if (body.kind != TYPE_INDEXED && !(body.kind == TYPE_DEFERRED && body.parameter))
      return TYPE_POISON;
    TypeId expanded = expand_alias(c, id);
    return expanded != id ? concrete_projection(c, expanded, depth + 1) : TYPE_POISON;
  }
  if (t.kind == TYPE_INDEXED && t.parameter == TYPE_NUMBER) {
    TypeId sequence = expand_alias(c, t.base);
    V2Type source = c->graph.types[sequence];
    for (uint32_t j = 0; j < (source.kind == TYPE_UNION ? source.count : 1); j++) {
      V2Type arm = source.kind == TYPE_UNION ? c->graph.types[source.members[j]] : source;
      if (arm.kind == TYPE_DEFERRED && arm.literal && eq(arm.literal, "Readonly") && arm.aliasCount == 1)
        arm = c->graph.types[arm.aliasTypeArguments[0]];
      if (arm.kind != TYPE_ARRAY)
        return TYPE_POISON;
    }
    return projection_domain(c, sequence, TYPE_NUMBER, 0);
  }
  if (t.kind == TYPE_INDEXED) {
    V2Type key = c->graph.types[t.parameter];
    if (key.literal && eq(key.literal, "keyof") && key.aliasCount == 1 && key.aliasTypeArguments[0] == t.base &&
        c->graph.types[t.base].kind == TYPE_RECORD && !c->graph.types[t.base].properties && c->graph.types[t.base].base)
      return c->graph.types[t.base].base;
    if (key.kind != TYPE_LITERAL || key.base != TYPE_STRING)
      return TYPE_POISON;
    TypeId source = concrete_projection(c, t.base, depth + 1);
    if (source == TYPE_POISON || c->graph.types[source].kind == TYPE_PARAMETER)
      return TYPE_POISON;
    return projection_domain(c, source, t.parameter, 0);
  }
  if (t.kind == TYPE_DEFERRED && t.literal && eq(t.literal, "NonNullable") && t.aliasCount == 1) {
    TypeId operand = concrete_projection(c, t.aliasTypeArguments[0], depth + 1);
    return operand == TYPE_POISON ? TYPE_POISON : without(c, without(c, operand, TYPE_NULL), TYPE_UNDEFINED);
  }
  if (t.kind == TYPE_UNION) {
    for (uint32_t j = 0; j < t.count; j++)
      if (concrete_projection(c, t.members[j], depth + 1) != t.members[j])
        return TYPE_POISON;
    return id;
  }
  return t.kind == TYPE_APPLICATION || (t.kind == TYPE_RECORD && !t.parameter_count) ? id : TYPE_POISON;
}

/* Check a conditional result without evaluating its test. Keep the bindings
   local to each alias, including when an intersection uses an outer argument. */
typedef struct ResultScope {
  V2Type alias, reference;
  const struct ResultScope *outer;
} ResultScope;

static bool object_result(Checker *c, TypeId id, TypeId target, const ResultScope *scope, unsigned depth) {
  if (depth >= 32 || id == TYPE_POISON || !id)
    return false;
  V2Type t = c->graph.types[id];
  if (t.kind == TYPE_PARAMETER) {
    for (const ResultScope *p = scope; p; p = p->outer)
      for (uint32_t j = 0; j < p->alias.aliasCount; j++)
        if (p->alias.parameters[j] == id)
          return object_result(c, p->reference.aliasTypeArguments[j], target, p->outer, depth + 1);
    return object_result(c, t.base, target, scope, depth + 1);
  }
  if (v2_relate(&c->graph, id, target) == REL_TRUE)
    return true;
  if (t.kind != TYPE_DEFERRED)
    return false;
  if (t.conditional)
    return object_result(c, t.aliasTypeArguments[2] == t.aliasTypeArguments[0] ?
                         t.aliasTypeArguments[1] : t.aliasTypeArguments[2], target, scope, depth + 1) &&
           object_result(c, t.aliasTypeArguments[3], target, scope, depth + 1);
  if (t.intersection) {
    for (uint32_t j = 0; j < t.aliasCount; j++)
      if (object_result(c, t.aliasTypeArguments[j], target, scope, depth + 1))
        return true;
    return false;
  }
  V2Type alias = c->graph.types[t.parameter];
  if (alias.kind == TYPE_ALIAS && alias.parameters && alias.aliasCount == t.aliasCount) {
    ResultScope nested = {alias, t, scope};
    return object_result(c, alias.base, target, &nested, depth + 1);
  }
  if (t.aliasCount == 2 && c->graph.types[t.base].kind == TYPE_ARRAY &&
      c->graph.types[t.aliasTypeArguments[0]].kind == TYPE_PARAMETER)
    return v2_relate(&c->graph, t.base, target) == REL_TRUE;
  if (t.base == TYPE_OBJECT && (t.aliasCount == 2 || t.aliasCount == 3) &&
      c->graph.types[t.aliasTypeArguments[0]].kind == TYPE_PARAMETER) {
    V2Type u = c->graph.types[target];
    for (uint32_t j = 0; j < u.count; j++) {
      V2Type arm = c->graph.types[u.members[j]];
      if (arm.kind == TYPE_RECORD && arm.base == TYPE_UNKNOWN && !arm.properties &&
          !arm.signature && !arm.construct && !arm.parameter && !arm.number_index)
        return true;
    }
  }
  return false;
}

/* An intersection of mapped unknown properties, Omit<T,K> and
   Partial<Pick<T,K>> retains only properties from T. For an unrestricted
   unknown index signature the choice of optional keys is immaterial. */
static bool optional_dictionary(Checker *c, V2Type ref) {
  V2Type alias = c->graph.types[ref.parameter], wrapper = c->graph.types[alias.base];
  if (alias.kind != TYPE_ALIAS || !alias.parameter || ref.aliasCount != 1 ||
      wrapper.aliasCount != 2 || wrapper.aliasTypeArguments[0] != alias.parameter)
    return false;
  V2Type helper = c->graph.types[wrapper.parameter], parts = c->graph.types[helper.base];
  if (helper.kind != TYPE_ALIAS || !helper.parameters || helper.aliasCount != 2 ||
      !parts.intersection || parts.aliasCount != 3)
    return false;
  V2Type map = c->graph.types[parts.aliasTypeArguments[0]], omit = c->graph.types[parts.aliasTypeArguments[1]];
  V2Type partial = c->graph.types[parts.aliasTypeArguments[2]];
  if (map.base != TYPE_OBJECT || map.aliasCount != 2 || map.aliasTypeArguments[1] != TYPE_UNKNOWN ||
      !omit.literal || !eq(omit.literal, "Omit") || omit.aliasCount != 2 ||
      !partial.literal || !eq(partial.literal, "Partial") || partial.aliasCount != 1)
    return false;
  V2Type pick = c->graph.types[partial.aliasTypeArguments[0]];
  V2Type keys = c->graph.types[c->graph.types[map.aliasTypeArguments[0]].base];
  return keys.literal && eq(keys.literal, "keyof") && keys.aliasCount == 1 &&
         keys.aliasTypeArguments[0] == helper.parameters[0] && pick.literal && eq(pick.literal, "Pick") &&
         pick.aliasCount == 2 && omit.aliasTypeArguments[0] == helper.parameters[0] &&
         omit.aliasTypeArguments[1] == helper.parameters[1] &&
         pick.aliasTypeArguments[0] == helper.parameters[0] && pick.aliasTypeArguments[1] == helper.parameters[1];
}

/* Resolve only closed projections. In particular, the constraint on a
   parameter is insufficient to determine which union members Extract keeps. */
static TypeId projected_alias(Checker *c, TypeId id) {
  V2Type ref = c->graph.types[id];
  if (ref.kind == TYPE_INDEXED || (ref.kind == TYPE_DEFERRED && ref.parameter))
    return concrete_projection(c, id, 0);
  return id;
}

static bool missing_requirement(Checker *, V2Type, TypeId, unsigned);

static bool excluded_by_shape(Checker *c, TypeId input, TypeId pattern) {
  V2Type options = c->graph.types[input];
  for (uint32_t j = 0; j < (options.kind == TYPE_UNION ? options.count : 1); j++) {
    V2Type part = options.kind == TYPE_UNION ? c->graph.types[options.members[j]] : options;
    V2Type record = c->graph.types[part.base];
    if (part.kind != TYPE_APPLICATION || record.kind != TYPE_RECORD || record.incomplete || record.base ||
        !missing_requirement(c, record, pattern, 0))
      return false;
  }
  return true;
}

/* A broad discriminant cannot extend a literal tag, so Exclude keeps it. */
static TypeId retained_domain(Checker *c, V2Type ref) {
  if (!ref.parameter || ref.aliasCount != 1)
    return TYPE_POISON;
  V2Type alias = c->graph.types[ref.parameter], test = c->graph.types[alias.base];
  if (!test.conditional || !alias.parameter || test.aliasTypeArguments[0] != alias.parameter)
    return TYPE_POISON;
  TypeId input = ref.aliasTypeArguments[0];
  V2Type fallback = c->graph.types[test.aliasTypeArguments[3]];
  if (!fallback.literal || !eq(fallback.literal, "Exclude") || fallback.aliasCount != 2 ||
      !excluded_by_shape(c, input, test.aliasTypeArguments[1]))
    return TYPE_POISON;
  V2Type shape = c->graph.types[fallback.aliasTypeArguments[1]];
  Property *tag = shape.properties;
  if (shape.kind != TYPE_RECORD || !tag || tag->optional || tag->owner)
    return TYPE_POISON;
  V2Type tags = c->graph.types[tag->type];
  for (uint32_t k = 0; k < (tags.kind == TYPE_UNION ? tags.count : 1); k++) {
    V2Type part = tags.kind == TYPE_UNION ? c->graph.types[tags.members[k]] : tags;
    if (part.kind != TYPE_LITERAL || part.base != TYPE_STRING)
      return TYPE_POISON;
  }
  TypeId domain = projected_alias(c, v2_instantiate(&c->graph, fallback.aliasTypeArguments[0],
                                                   (TypeMapper){alias.parameter, input, NULL}));
  V2Type choices = c->graph.types[domain];
  for (uint32_t j = 0; j < (choices.kind == TYPE_UNION ? choices.count : 1); j++) {
    TypeId arm = choices.kind == TYPE_UNION ? choices.members[j] : domain;
    Property *prop = instance_member(c, arm, tag->name);
    if (!prop || prop->type != TYPE_STRING)
      return TYPE_POISON;
  }
  return domain;
}

static bool satisfies_constraint(Checker *c, TypeId arg, TypeId constraint, unsigned depth) {
  if (depth >= 64)
    return false;
  V2Type t = c->graph.types[arg];
  if (t.incomplete || c->graph.types[constraint].incomplete)
    return false;
  if (v2_relate(&c->graph, arg, constraint) == REL_TRUE)
    return true;
  V2Type wanted = c->graph.types[constraint];
  if (wanted.kind == TYPE_RECORD && inherits_record(c, arg, constraint))
    return true;
  if (t.kind == TYPE_DEFERRED && wanted.kind == TYPE_DEFERRED && t.literal && wanted.literal &&
      eq(t.literal, "Awaited") && eq(t.literal, wanted.literal) &&
      t.aliasCount == 1 && wanted.aliasCount == 1 && t.aliasTypeArguments[0] == wanted.aliasTypeArguments[0])
    return true;
  if (wanted.kind == TYPE_UNION && wanted.count == 2 && t.kind == TYPE_DEFERRED && t.parameter &&
      c->graph.types[wanted.members[0]].kind == TYPE_RECORD && c->graph.types[wanted.members[1]].kind == TYPE_RECORD &&
      object_result(c, arg, constraint, NULL, 0))
    return true;
  if (wanted.kind == TYPE_DEFERRED && t.kind == TYPE_DEFERRED && wanted.parameter == t.parameter &&
      t.aliasCount == 1 && optional_dictionary(c, wanted)) {
    V2Type from = c->graph.types[t.aliasTypeArguments[0]], to = c->graph.types[wanted.aliasTypeArguments[0]];
    if (from.kind == TYPE_RECORD && from.base && !from.properties && to.kind == TYPE_RECORD &&
        to.all_keys && to.base == TYPE_UNKNOWN && !to.properties)
      return true;
  }
  if (wanted.kind == TYPE_DEFERRED && wanted.literal && eq(wanted.literal, "keyof") && wanted.aliasCount == 1) {
    TypeId source = wanted.aliasTypeArguments[0];
    if (projected_keys(c, arg, &source, 1, 0, 0))
      return true;
    V2Type ref = c->graph.types[bound(c, source)];
    if (ref.kind == TYPE_RECORD && t.kind == TYPE_LITERAL && t.base == TYPE_STRING) {
      Property *field = member(ref, t.literal);
      if (field && !field->owner)
        return true;
    }
    if (ref.kind == TYPE_DEFERRED && ref.aliasCount == 1 && c->graph.types[ref.parameter].kind == TYPE_ALIAS) {
      V2Type alias = c->graph.types[ref.parameter], map = c->graph.types[alias.base];
      if (map.base == TYPE_OBJECT && map.aliasCount == 2 && alias.parameter) {
        V2Type domain = c->graph.types[c->graph.types[map.aliasTypeArguments[0]].base];
        if (domain.literal && eq(domain.literal, "keyof") && domain.aliasCount == 1 &&
            domain.aliasTypeArguments[0] == alias.parameter && projected_keys(c, arg, ref.aliasTypeArguments, 1, 0, 0))
          return true;
      }
    }
  }
  if (wanted.kind == TYPE_DEFERRED && wanted.literal && eq(wanted.literal, "Readonly") && wanted.aliasCount == 1 &&
      c->graph.types[wanted.aliasTypeArguments[0]].kind == TYPE_ARRAY) {
    V2Type array = c->graph.types[wanted.aliasTypeArguments[0]];
    array.readonly = true;
    return satisfies_constraint(c, arg, v2_type(&c->graph, array), depth + 1);
  }
  if (wanted.kind == TYPE_INDEXED) {
    TypeId projected = concrete_projection(c, constraint, 0);
    if (projected != TYPE_POISON && projected != constraint)
      return satisfies_constraint(c, arg, projected, depth + 1);
  }
  if (wanted.kind == TYPE_INDEXED && wanted.parameter == TYPE_NUMBER &&
      (c->graph.types[wanted.base].kind == TYPE_ARRAY || c->graph.types[wanted.base].kind == TYPE_TUPLE)) {
    TypeId domain = indexed_bound(c, wanted);
    if (domain != TYPE_POISON)
      return satisfies_constraint(c, arg, domain, depth + 1);
  }
  if (t.kind == TYPE_DEFERRED && wanted.kind == TYPE_DEFERRED && t.literal && wanted.literal &&
      eq(t.literal, "Readonly") && eq(wanted.literal, "Readonly") && t.aliasCount == 1 && wanted.aliasCount == 1)
    return satisfies_constraint(c, t.aliasTypeArguments[0], wanted.aliasTypeArguments[0], depth + 1);
  if (t.kind == TYPE_DEFERRED && t.literal && eq(t.literal, "Readonly") && t.aliasCount == 1 &&
      wanted.kind == TYPE_ARRAY && wanted.readonly)
    return satisfies_constraint(c, t.aliasTypeArguments[0], constraint, depth + 1);
  if (t.intersection && wanted.intersection && t.aliasCount == wanted.aliasCount) {
    bool same = true;
    for (uint32_t k = 0; k < wanted.aliasCount; k++)
      same &= satisfies_constraint(c, t.aliasTypeArguments[k], wanted.aliasTypeArguments[k], depth + 1);
    if (same)
      return true;
  }
  if (t.kind == TYPE_DEFERRED && t.intersection)
    for (uint32_t k = 0; k < t.aliasCount; k++)
      if (satisfies_constraint(c, t.aliasTypeArguments[k], constraint, depth + 1))
        return true;
  if (t.kind == TYPE_DEFERRED && t.parameter && c->graph.types[t.parameter].kind == TYPE_ALIAS) {
    V2Type alias = c->graph.types[t.parameter], body = c->graph.types[alias.base];
    if (body.intersection && alias.parameters && alias.aliasCount == t.aliasCount)
      for (uint32_t j = 0; j < alias.aliasCount; j++)
        for (uint32_t k = 0; k < body.aliasCount; k++)
          if (body.aliasTypeArguments[k] == alias.parameters[j] &&
              satisfies_constraint(c, t.aliasTypeArguments[j], constraint, depth + 1))
            return true;
  }
  if (t.kind == TYPE_INDEXED && t.parameter != TYPE_NUMBER) {
    TypeId projected = concrete_projection(c, arg, 0);
    if (projected != TYPE_POISON && projected != arg && satisfies_constraint(c, projected, constraint, depth + 1))
      return true;
  }
  if (t.kind == TYPE_INDEXED && !t.default_type) {
    TypeId projected = indexed_bound(c, t);
    if (projected != TYPE_POISON && projected != arg && satisfies_constraint(c, projected, constraint, depth + 1))
      return true;
  }
  if (t.kind == TYPE_DEFERRED && t.parameter && t.aliasCount &&
      c->graph.types[t.parameter].kind == TYPE_ALIAS) {
    V2Type alias = c->graph.types[t.parameter], body = c->graph.types[alias.base];
    if (body.kind == TYPE_INDEXED && body.base == alias.parameter && t.aliasCount == 1) {
      V2Type sequence = c->graph.types[bound(c, t.aliasTypeArguments[0])];
      if (sequence.literal && eq(sequence.literal, "rest tuple") && sequence.trailing_rest && sequence.aliasCount > 1) {
        V2Type key = c->graph.types[body.parameter];
        TypeId item = key.kind == TYPE_LITERAL && key.literal && eq(key.literal, "0") ?
            sequence.aliasTypeArguments[0] : c->graph.types[sequence.base].base;
        if (satisfies_constraint(c, item, constraint, depth + 1))
          return true;
      }
    }
    if (body.kind == TYPE_DEFERRED && body.literal && eq(body.literal, "rest tuple") &&
        body.trailing_rest && wanted.kind == TYPE_ARRAY && wanted.readonly &&
        satisfies_constraint(c, c->graph.types[body.base].base, wanted.base, depth + 1))
      return true;
    if (body.kind == TYPE_DEFERRED && body.base == TYPE_OBJECT && body.aliasCount == 2 &&
        wanted.kind == TYPE_RECORD && wanted.base && !wanted.properties &&
        c->graph.types[body.aliasTypeArguments[0]].kind == TYPE_PARAMETER &&
        satisfies_constraint(c, body.aliasTypeArguments[1], wanted.base, depth + 1))
      return true;
  }
  if (t.kind == TYPE_DEFERRED && t.literal && eq(t.literal, "rest tuple") &&
      wanted.kind == TYPE_ARRAY && (!t.readonly || wanted.readonly))
    return satisfies_constraint(c, c->graph.types[t.base].base, wanted.base, depth + 1);
  if (t.kind == TYPE_DEFERRED && t.literal && eq(t.literal, "keyof") && t.aliasCount == 1) {
    if (constraint == keys(c))
      return true;
    if (constraint == pair(c, TYPE_STRING, TYPE_NUMBER)) {
      V2Type source = c->graph.types[bound(c, t.aliasTypeArguments[0])];
      if (source.kind == TYPE_INDEXED) {
        TypeId value = source.default_type ? source.default_type : indexed_bound(c, source);
        if (value == TYPE_POISON)
          return false;
        source = c->graph.types[bound(c, value)];
      }
      for (uint32_t j = 0; j < (source.kind == TYPE_UNION ? source.count : 1); j++) {
        V2Type arm = source.kind == TYPE_UNION ? c->graph.types[source.members[j]] : source;
        if (arm.kind != TYPE_RECORD || !arm.base || arm.all_keys)
          return false;
      }
      return true;
    }
  }
  if (t.kind == TYPE_DEFERRED && t.literal && t.aliasCount == 2 &&
      (eq(t.literal, "Pick") || eq(t.literal, "Omit")) && wanted.kind == TYPE_UNION &&
      c->graph.types[bound(c, t.aliasTypeArguments[0])].kind == TYPE_RECORD &&
      c->graph.types[bound(c, t.aliasTypeArguments[0])].base &&
      satisfies_constraint(c, t.aliasTypeArguments[0], constraint, depth + 1))
    return true;
  if (t.kind == TYPE_DEFERRED && t.literal && eq(t.literal, "Extract") && t.aliasCount == 2) {
    V2Type shape = c->graph.types[t.aliasTypeArguments[1]];
    Property *tag = shape.properties;
    if (shape.kind == TYPE_RECORD && !shape.base && tag && !tag->optional && !tag->owner && !tag->next) {
      TypeId key = projected_alias(c, tag->type);
      TypeId input = projected_alias(c, t.aliasTypeArguments[0]);
      V2Type choices = c->graph.types[input];
      if (c->graph.types[key].kind == TYPE_LITERAL && choices.kind == TYPE_UNION) {
        bool valid = true;
        for (uint32_t j = 0; valid && j < choices.count; j++) {
          TypeId item = projected_alias(c, choices.members[j]);
          if (item == TYPE_POISON) {
            V2Type ref = c->graph.types[choices.members[j]];
            item = retained_domain(c, ref);
            V2Type alias = c->graph.types[ref.parameter], body = c->graph.types[alias.base];
            if (item == TYPE_POISON && ref.aliasCount == 1 && alias.parameter && body.literal &&
                eq(body.literal, "Exclude") && body.aliasCount == 2) {
              TypeId input = v2_instantiate(&c->graph, body.aliasTypeArguments[0], (TypeMapper){alias.parameter, ref.aliasTypeArguments[0]});
              item = element_projection(c, input);
            }
          }
          V2Type arm = c->graph.types[item];
          for (uint32_t k = 0; k < (arm.kind == TYPE_UNION ? arm.count : 1); k++) {
            TypeId part = arm.kind == TYPE_UNION ? arm.members[k] : item;
            V2Type branch = c->graph.types[part];
            Property *prop = member(branch.kind == TYPE_APPLICATION ? c->graph.types[branch.base] : branch, tag->name);
            /* Extract excludes a broad string discriminant when the target is a string literal. */
            if (!prop || prop->optional || prop->owner ||
                (prop->type != c->graph.types[key].base && !satisfies_constraint(c, part, constraint, depth + 1))) {
              valid = false;
              break;
            }
          }
        }
        if (valid)
          return true;
      }
    }
  }
  if (t.kind == TYPE_DEFERRED && t.literal && t.aliasCount == 2 &&
      (eq(t.literal, "Extract") || eq(t.literal, "Exclude")) &&
      satisfies_constraint(c, t.aliasTypeArguments[0], constraint, depth + 1))
    return true;
  if (t.kind == TYPE_DEFERRED && t.parameter && c->graph.types[t.parameter].kind == TYPE_ALIAS &&
      wanted.kind == TYPE_DEFERRED && wanted.parameter == t.parameter && t.aliasCount == wanted.aliasCount) {
    bool equal = true;
    for (uint32_t j = 0; equal && j < t.aliasCount; j++) {
      TypeId x = t.aliasTypeArguments[j], y = wanted.aliasTypeArguments[j];
      if (c->graph.types[x].inferred)
        x = bound(c, x);
      if (c->graph.types[y].inferred)
        y = bound(c, y);
      equal = x == y || (v2_relate(&c->graph, x, y) == REL_TRUE && v2_relate(&c->graph, y, x) == REL_TRUE);
    }
    if (equal)
      return true;
  }
  if (t.kind == TYPE_DEFERRED && t.literal && eq(t.literal, "rest tuple") && t.trailing_rest &&
      wanted.kind == TYPE_DEFERRED && wanted.literal && eq(wanted.literal, "rest tuple") && wanted.trailing_rest &&
      t.aliasCount == wanted.aliasCount && (!t.readonly || wanted.readonly)) {
    for (uint32_t k = 0; k < t.aliasCount; k++) {
      TypeId left = t.aliasTypeArguments[k], right = wanted.aliasTypeArguments[k];
      if (k + 1 == t.aliasCount) {
        V2Type a = c->graph.types[bound(c, left)], b = c->graph.types[right];
        if (a.kind == TYPE_ARRAY && b.kind == TYPE_ARRAY) {
          left = a.base;
          right = b.base;
        }
      }
      if (!satisfies_constraint(c, left, right, depth + 1))
        return false;
    }
    return true;
  }
  if (t.kind == TYPE_TUPLE && wanted.kind == TYPE_DEFERRED && wanted.literal && eq(wanted.literal, "rest tuple") &&
      wanted.trailing_rest && wanted.aliasCount == 2 && t.count && (!t.readonly || wanted.readonly)) {
    V2Type rest = c->graph.types[bound(c, wanted.aliasTypeArguments[1])];
    if (rest.kind == TYPE_ARRAY && satisfies_constraint(c, t.members[0], wanted.aliasTypeArguments[0], depth + 1)) {
      for (uint32_t k = 1; k < t.count; k++)
        if (!satisfies_constraint(c, t.members[k], rest.base, depth + 1))
          return false;
      return true;
    }
  }
  if (t.kind == TYPE_ARRAY && wanted.kind == TYPE_ARRAY && (!t.readonly || wanted.readonly))
    return satisfies_constraint(c, t.base, wanted.base, depth + 1);
  if (t.kind == TYPE_DEFERRED && (constraint == TYPE_STRING || wanted.kind == TYPE_ARRAY || wanted.kind == TYPE_RECORD) && result_bound(c, arg, constraint))
    return true;
  if (t.kind == TYPE_PARAMETER && t.parameter && c->graph.types[t.parameter].kind == TYPE_PARAMETER &&
      satisfies_constraint(c, t.parameter, constraint, depth + 1))
    return true;
  if (t.kind == TYPE_PARAMETER && t.base && satisfies_constraint(c, t.base, constraint, depth + 1))
    return true;
  if (t.kind == TYPE_INDEXED && t.default_type && satisfies_constraint(c, t.default_type, constraint, depth + 1))
    return true;
  if (c->graph.types[constraint].kind == TYPE_APPLICATION) {
    V2Type target = c->graph.types[constraint];
    if (t.kind == TYPE_APPLICATION && t.base == target.base && t.count == target.count &&
        t.count == c->graph.types[t.base].parameter_count) {
      for (uint32_t k = 0; k < t.count; k++) {
        unsigned variance = c->graph.types[c->graph.types[t.base].parameters[k]].variance;
        if (variance != VAR_IN && !satisfies_constraint(c, t.members[k], target.members[k], depth + 1))
          return false;
        if ((variance & VAR_IN) && !satisfies_constraint(c, target.members[k], t.members[k], depth + 1))
          return false;
      }
      return true;
    }
    V2Type owner = t.kind == TYPE_APPLICATION ? c->graph.types[t.base] : t;
    TypeId base = owner.heritage;
    if (base && t.kind == TYPE_APPLICATION && t.count && owner.parameter_count == t.count) {
      TypeMapper *map = alloc_zero(c->graph.arena, t.count * sizeof *map);
      for (uint32_t k = 0; k < t.count; k++)
        map[k] = (TypeMapper){owner.parameters[k], t.members[k], k ? map + k - 1 : NULL};
      base = v2_instantiate(&c->graph, base, map[t.count - 1]);
    }
    if (base && base != TYPE_POISON && satisfies_constraint(c, base, constraint, depth + 1))
      return true;
    if (base == TYPE_POISON && owner.heritage && t.kind == TYPE_APPLICATION && owner.parameter_count == t.count) {
      V2Type parent = c->graph.types[owner.heritage];
      if (parent.kind == TYPE_APPLICATION && parent.base == target.base && parent.count == target.count) {
        for (uint32_t j = 0; j < parent.count; j++) {
          if (target.members[j] == TYPE_ANY)
            continue;
          TypeId value = parent.members[j];
          for (uint32_t h = 0; h < t.count; h++)
            if (value == owner.parameters[h]) {
              value = t.members[h];
              break;
            }
          if (c->graph.types[c->graph.types[target.base].parameters[j]].variance != VAR_OUT ||
              !satisfies_constraint(c, value, target.members[j], depth + 1))
            return false;
        }
        return true;
      }
    }
  }
  V2Type requested = c->graph.types[constraint];
  if (t.kind == TYPE_FUNCTION && requested.kind == TYPE_FUNCTION && t.signature && requested.signature) {
    Signature *from = t.signature, *to = requested.signature;
    if (!from->generic && !to->generic && !from->parameter && !to->parameter &&
        !from->overload && !to->overload && !from->rest && !to->rest && !from->this_type && !to->this_type &&
        !from->predicate && !to->predicate && from->required <= to->required && from->result && to->result) {
      for (uint32_t k = 0; k < from->count && k < to->count; k++)
        if (!satisfies_constraint(c, to->parameters[k], from->parameters[k], depth + 1))
          return false;
      return satisfies_constraint(c, from->result, to->result, depth + 1);
    }
  }
  if (t.kind == TYPE_FUNCTION && requested.kind == TYPE_FUNCTION && t.signature && requested.signature &&
      requested.signature->rest && requested.signature->count == 1 &&
      c->graph.types[requested.signature->parameters[0]].kind == TYPE_ARRAY &&
      c->graph.types[requested.signature->parameters[0]].base == TYPE_ANY) {
    for (Signature *sig = t.signature->overload ? t.signature->overload : t.signature; sig; sig = sig->overload)
      if (sig->result && satisfies_constraint(c, sig->result, requested.signature->result, depth + 1))
        return true;
  }
  if (requested.kind == TYPE_DEFERRED && requested.parameter &&
      c->graph.types[requested.parameter].kind == TYPE_ALIAS && depth < 12) {
    V2Type alias = c->graph.types[requested.parameter], body = c->graph.types[alias.base];
    if (body.conditional && alias.parameters && requested.aliasCount == alias.aliasCount)
      for (uint32_t j = 0; j < alias.aliasCount; j++)
        if (body.aliasTypeArguments[0] == alias.parameters[j] &&
            c->graph.types[requested.aliasTypeArguments[j]].kind == TYPE_ARRAY) {
          V2Type pattern = c->graph.types[body.aliasTypeArguments[1]];
          if (pattern.kind == TYPE_DEFERRED && pattern.aliasCount == 2 &&
              c->graph.types[pattern.base].kind == TYPE_ARRAY && c->graph.types[pattern.aliasTypeArguments[0]].inferred)
            for (uint32_t k = 0; k < alias.aliasCount; k++)
              if (body.aliasTypeArguments[3] == alias.parameters[k])
                return satisfies_constraint(c, arg, requested.aliasTypeArguments[k], depth + 1);
        }
    TypeId expanded = expand_alias(c, constraint);
    if (expanded != TYPE_POISON && expanded != constraint && satisfies_constraint(c, arg, expanded, depth + 1))
      return true;
  }
  if (t.kind == TYPE_DEFERRED && t.parameter && c->graph.types[t.parameter].kind == TYPE_ALIAS) {
    V2Type alias = c->graph.types[t.parameter];
    V2Type body = c->graph.types[alias.base];
    if ((body.kind == TYPE_UNION || body.kind == TYPE_APPLICATION) && requested.kind == TYPE_UNION) {
      TypeId expanded = expand_alias(c, arg);
      if (expanded != arg && expanded != TYPE_POISON && satisfies_constraint(c, expanded, constraint, depth + 1))
        return true;
    }
    if (body.kind == TYPE_INDEXED && body.parameter != TYPE_NUMBER) {
      TypeId access = expand_alias(c, arg);
      if (access != arg && access != TYPE_POISON && satisfies_constraint(c, access, constraint, depth + 1))
        return true;
    }
    if (body.kind == TYPE_INDEXED && body.default_type &&
        satisfies_constraint(c, body.default_type, constraint, depth + 1))
      return true;
  }
  if (constraint == TYPE_STRING && t.kind == TYPE_DEFERRED && t.parameter &&
      c->graph.types[t.parameter].kind == TYPE_ALIAS &&
      c->graph.types[c->graph.types[t.parameter].base].base == TYPE_STRING)
    return true;
  V2Type target = c->graph.types[constraint];
  if (target.kind == TYPE_UNION && target.count <= 16) {
    TypeId sources[16];
    unsigned n = 0;
    for (unsigned k = 0; k < target.count; k++) {
      V2Type part = c->graph.types[target.members[k]];
      if (part.literal && eq(part.literal, "keyof") && part.aliasCount == 1)
        sources[n++] = part.aliasTypeArguments[0];
    }
    if (n && projected_keys(c, arg, sources, n, 0, 0))
      return true;
  }
  if (t.parameter && t.kind == TYPE_DEFERRED && target.kind == TYPE_DEFERRED &&
      t.parameter == target.parameter && t.aliasCount == 2 && target.aliasCount == 2 &&
      t.aliasTypeArguments[0] == target.aliasTypeArguments[0] && target.aliasTypeArguments[1] == keys(c)) {
    V2Type alias = c->graph.types[t.parameter], index = c->graph.types[t.aliasTypeArguments[1]];
    V2Type body = c->graph.types[alias.base];
    if (alias.kind == TYPE_ALIAS && alias.parameters && body.kind == TYPE_UNION &&
        index.literal && eq(index.literal, "keyof")) {
      bool covariant = true;
      for (unsigned k = 0; k < body.count; k++) {
        V2Type part = c->graph.types[body.members[k]];
        covariant &= (part.kind == TYPE_ARRAY && part.readonly && part.base == alias.parameters[1]) ||
                     (part.kind == TYPE_DEFERRED && part.parameter && part.aliasCount == 1 &&
                      part.aliasTypeArguments[0] == alias.parameters[0]);
      }
      if (covariant)
        return true;
    }
  }
  if (t.kind == TYPE_DEFERRED && target.kind == TYPE_DEFERRED && t.parameter && target.parameter) {
    TypeId left = expand_alias(c, arg), right = expand_alias(c, constraint);
    if (left != TYPE_POISON && right != TYPE_POISON && (left != arg || right != constraint) &&
        satisfies_constraint(c, left, right, depth + 1))
      return true;
  }
  if (t.kind == TYPE_UNION) {
    for (uint32_t k = 0; k < t.count; k++)
      if (!satisfies_constraint(c, t.members[k], constraint, depth + 1))
        return false;
    return true;
  }
  if (target.kind == TYPE_UNION && t.kind != TYPE_UNION)
    for (uint32_t k = 0; k < target.count; k++) {
      if (t.kind == TYPE_DEFERRED && t.parameter && c->graph.types[target.members[k]].parameter == t.parameter &&
          satisfies_constraint(c, arg, target.members[k], depth + 1))
        return true;
      TypeId arm = expand_alias(c, target.members[k]);
      if (arm != TYPE_POISON && satisfies_constraint(c, arg, arm, depth + 1))
        return true;
    }
  if (t.kind != TYPE_DEFERRED)
    return false;
  if (t.parameter && c->graph.types[t.parameter].kind == TYPE_ALIAS) {
    TypeId body = c->graph.types[t.parameter].base;
    if (c->graph.types[body].kind == TYPE_RECORD) {
      TypeId concrete = expand_alias(c, arg);
      if (concrete != arg && concrete != TYPE_POISON)
        return v2_relate(&c->graph, concrete, constraint) == REL_TRUE;
    }
    return body && satisfies_constraint(c, body, constraint, depth + 1);
  }
  if (t.conditional)
    return satisfies_constraint(c, t.aliasTypeArguments[2] == t.aliasTypeArguments[0] ?
                                t.aliasTypeArguments[1] : t.aliasTypeArguments[2], constraint, depth + 1) &&
           satisfies_constraint(c, t.aliasTypeArguments[3], constraint, depth + 1);
  return t.base && (t.base == TYPE_BOOLEAN || c->graph.types[t.base].kind == TYPE_ARRAY) &&
         v2_relate(&c->graph, t.base, constraint) == REL_TRUE;
}

/* A tail call with the same argument cannot make progress. Resolve the
   selected arm only after forward alias declarations have been completed. */
static bool repeats_conditional(Checker *c, TypeId id, TypeId argument) {
  V2Type alias = c->graph.types[id], body = c->graph.types[alias.base];
  if (!body.conditional || body.aliasCount != 4 || body.aliasTypeArguments[0] != alias.parameter ||
      argument == TYPE_NEVER || argument == TYPE_ANY || c->graph.types[argument].kind == TYPE_PARAMETER)
    return false;
  V2Type arg = c->graph.types[argument];
  if (arg.kind == TYPE_UNION) {
    for (uint32_t k = 0; k < arg.count; k++)
      if (repeats_conditional(c, id, arg.members[k]))
        return true;
    return false;
  }
  Relation test = v2_relate(&c->graph, argument, body.aliasTypeArguments[1]);
  if (test == REL_MAYBE)
    return false;
  V2Type branch = c->graph.types[body.aliasTypeArguments[test == REL_TRUE ? 2 : 3]];
  if (branch.kind != TYPE_DEFERRED || branch.parameter != id || branch.aliasCount != 1)
    return false;
  TypeId next = branch.aliasTypeArguments[0];
  return next == alias.parameter || (c->graph.types[next].kind == TYPE_PARAMETER &&
      c->graph.types[next].parameter == alias.parameter);
}

/* Keep generic overload sets intact until the caller has supplied concrete
   outer arguments. Their own method parameters belong to a separate scope. */
static bool open_overloads(Checker *c, V2Type alias, const TypeId *args) {
  V2Type body = c->graph.types[alias.base];
  if (body.kind != TYPE_RECORD)
    return false;
  for (Property *p = body.properties; p; p = p->next) {
    Signature *sig = c->graph.types[p->type].signature;
    if (sig && sig->overload && sig->type_count)
      for (uint32_t k = 0; k < alias.aliasCount; k++)
        if (c->graph.types[args[k]].kind == TYPE_PARAMETER)
          return true;
  }
  return false;
}

static bool key_subset(Checker *, TypeId, TypeId, unsigned);

/* A string index has infinitely many nonnumeric keys. A finite set of
   literal tests and numeric templates cannot exhaust those keys. */
static TypeId dictionary_values(Checker *c, V2Type alias, TypeId arg) {
  V2Type index = c->graph.types[alias.base], input = c->graph.types[arg], map = c->graph.types[index.base];
  if (input.kind != TYPE_RECORD || !input.base || input.properties || input.number_index || input.incomplete ||
      !alias.aliasTypeArguments || arg != alias.aliasTypeArguments[0] || map.kind != TYPE_DEFERRED ||
      map.aliasCount != 2 || index.parameter != keys(c) || c->graph.types[map.aliasTypeArguments[0]].base != index.parameter)
    return TYPE_POISON;
  TypeId value = map.aliasTypeArguments[1], key = map.aliasTypeArguments[0];
  for (unsigned k = 0; k < 32 && value != input.base; k++) {
    V2Type test = c->graph.types[value];
    if (!test.conditional || test.aliasTypeArguments[0] != key)
      return TYPE_POISON;
    TypeId check = test.aliasTypeArguments[1];
    V2Type pattern = c->graph.types[check];
    for (uint32_t j = 0; j < (pattern.kind == TYPE_UNION ? pattern.count : 1); j++) {
      TypeId id = pattern.kind == TYPE_UNION ? pattern.members[j] : check;
      V2Type arm = c->graph.types[id];
      if (id != TYPE_NUMBER && arm.kind != TYPE_LITERAL &&
          !(arm.kind == TYPE_DEFERRED && arm.base == TYPE_STRING && arm.literal && arm.literal[0] == '`' &&
            arm.aliasCount == 1 && bound(c, arm.aliasTypeArguments[0]) == TYPE_NUMBER))
        return TYPE_POISON;
    }
    value = test.aliasTypeArguments[3];
  }
  if (value != input.base)
    return TYPE_POISON;
  TypeId stack[32] = {map.aliasTypeArguments[1]};
  unsigned count = 1;
  for (unsigned visits = 0; count && visits < 32; visits++) {
    TypeId leaf = stack[--count];
    V2Type test = c->graph.types[leaf];
    if (test.conditional && count < 31) {
      stack[count++] = test.aliasTypeArguments[2];
      stack[count++] = test.aliasTypeArguments[3];
    } else if (leaf != input.base && leaf != TYPE_NEVER)
      return TYPE_POISON;
  }
  return count ? TYPE_POISON : input.base;
}

static bool check_alias(Checker *, uint32_t, uint32_t, TypeId, bool);

/* An omitted argument may need an alias header from a later declaration
   in the same module or from another module in this component. */
static bool alias_defaults(Checker *c, TypeId id) {
  uint32_t decl = c->graph.types[id].aliasSymbol;
  for (size_t k = 0; k <= c->project->count; k++) {
    Checker *owner = k ? c->modules[k - 1].checker : c;
    if (!owner || decl >= owner->ast->nodes_len || node(owner, decl).kind != KTypeAliasDeclaration ||
        node(owner, decl).parent != owner->ast->root)
      continue;
    uint32_t offset = node(owner, child(owner, decl, 0)).kind == KExportKeyword;
    Binding *b = find(owner->types, text(owner, child(owner, decl, offset)));
    if (!b || b->type != id)
      continue;
    Binding *saved = owner->types;
    TypeId self = owner->self;
    owner->graph = c->graph;
    owner->self = 0;
    bool ok = check_alias(owner, decl, offset + 1, id, false);
    owner->types = saved;
    owner->self = self;
    c->graph = owner->graph;
    return ok;
  }
  return false;
}

static TypeId alias_reference(Checker *c, uint32_t i, TypeId id) {
  V2Type alias = c->graph.types[id];
  if (alias.kind != TYPE_ALIAS || node(c, i).child_count > alias.aliasCount + 1)
    return TYPE_POISON;
  if (!alias.parameters && node(c, i).child_count <= alias.aliasCount) {
    if (!alias_defaults(c, id))
      return TYPE_POISON;
    alias = c->graph.types[id];
  }
  TypeId *args = alloc_zero(c->graph.arena, alias.aliasCount * sizeof *args);
  for (uint32_t j = 0; j < alias.aliasCount; j++) {
    TypeId arg = j + 1 < node(c, i).child_count ? annotation(c, child(c, i, j + 1)) :
                 alias.parameters ? c->graph.types[alias.parameters[j]].default_type : 0;
    if (!arg || arg == TYPE_POISON)
      return TYPE_POISON;
    TypeId constraint = alias.aliasTypeArguments[j];
    if (!constraint && c->inferring && c->graph.types[arg].inferred && c->graph.types[arg].base == TYPE_UNKNOWN) {
      PendingConstraint *use = NEW(c->graph.arena, PendingConstraint);
      *use = (PendingConstraint){arg, id, j, c->inferred_bounds};
      c->inferred_bounds = use;
    }
    V2Type domain = c->graph.types[constraint], actual_key = c->graph.types[bound(c, arg)];
    /* Infer the props parameter of a callable or constructible component,
       or index the intrinsic tag map in the false branch. */
    V2Type body = c->graph.types[alias.base];
    if (!c->open && c->jsx_factory && alias.aliasCount == 1 && domain.kind == TYPE_UNION &&
        body.conditional && body.aliasTypeArguments[0] == alias.parameter) {
      V2Type pattern = c->graph.types[body.aliasTypeArguments[1]];
      V2Type fallback = c->graph.types[body.aliasTypeArguments[3]];
      if (pattern.kind == TYPE_DEFERRED && pattern.parameter && pattern.aliasCount == 1 &&
          pattern.aliasTypeArguments[0] == body.aliasTypeArguments[2] &&
          c->graph.types[body.aliasTypeArguments[2]].inferred && fallback.conditional) {
        V2Type index = c->graph.types[fallback.aliasTypeArguments[2]];
        V2Type keys = c->graph.types[fallback.aliasTypeArguments[1]];
        V2Type components = c->graph.types[c->graph.types[pattern.parameter].base];
        if (index.kind == TYPE_INDEXED && keys.aliasCount == 1 && keys.aliasTypeArguments[0] == index.base &&
            components.kind == TYPE_UNION && actual_key.kind == TYPE_LITERAL && actual_key.base == TYPE_STRING) {
          Property *tag = member(c->graph.types[index.base], actual_key.literal);
          if (tag)
            return resolve_context(c, tag->type);
        }
        Signature *sig = actual_key.signature;
        if (components.kind == TYPE_UNION && sig && !sig->generic && !sig->overload && sig->count &&
            (actual_key.kind == TYPE_FUNCTION || actual_key.kind == TYPE_CLASS)) {
          for (uint32_t h = 0; h < components.count; h++) {
            V2Type arm = c->graph.types[components.members[h]];
            if (arm.kind != TYPE_APPLICATION || !arm.count ||
                arm.members[0] != c->graph.types[pattern.parameter].parameter)
              continue;
            V2Type component = c->graph.types[arm.base];
            if ((actual_key.kind == TYPE_FUNCTION && component.signature) ||
                (actual_key.kind == TYPE_CLASS && component.construct))
              return without(c, sig->parameters[0], TYPE_UNDEFINED);
          }
        }
      }
    }
    if (c->open && domain.kind == TYPE_DEFERRED && domain.aliasCount == 1 &&
        actual_key.kind == TYPE_DEFERRED && actual_key.aliasCount == 1 && alias.parameters &&
        actual_key.aliasSymbol < c->ast->nodes_len && node(c, actual_key.aliasSymbol).kind == KTypeOperator) {
      for (uint32_t k = 0; k < j; k++)
        if (domain.aliasTypeArguments[0] == alias.parameters[k] && actual_key.aliasTypeArguments[0] == args[k])
          constraint = 0;
    }
    if (c->open && domain.kind == TYPE_DEFERRED && domain.literal && eq(domain.literal, "keyof") &&
        domain.aliasCount == 1 && alias.parameters)
      for (uint32_t k = 0; k < j; k++)
        if (domain.aliasTypeArguments[0] == alias.parameters[k] && key_subset(c, arg, args[k], 0))
          constraint = 0;
    if (constraint == keys(c) && actual_key.kind == TYPE_DEFERRED && actual_key.literal && eq(actual_key.literal, "keyof"))
      constraint = 0;
    if (constraint && actual_key.intersection)
      for (uint32_t k = 0; k < actual_key.aliasCount; k++)
        if (actual_key.aliasTypeArguments[k] == constraint) {
          constraint = 0;
          break;
        }
    if (constraint && c->inferring && c->graph.types[arg].inferred && c->graph.types[arg].base == TYPE_UNKNOWN)
      c->graph.types[arg].base = constraint;
    if (constraint && j && alias.parameters && c->open && (domain.kind == TYPE_DEFERRED ||
        domain.kind == TYPE_UNION || domain.kind == TYPE_ARRAY || domain.kind == TYPE_INDEXED) &&
        v2_relate(&c->graph, bound(c, arg), constraint) != REL_TRUE) {
      TypeMapper *map = alloc_zero(c->graph.arena, j * sizeof *map);
      for (uint32_t h = 0; h < j; h++)
        map[h] = (TypeMapper){alias.parameters[h], args[h], h ? map + h - 1 : NULL};
      TypeId substituted = v2_instantiate(&c->graph, constraint, map[j - 1]);
      if (substituted != TYPE_POISON && (substituted != constraint ||
          (domain.kind == TYPE_UNION && actual_key.kind == TYPE_DEFERRED && actual_key.parameter))) {
        postpone_constraint(c, i, arg, substituted);
        args[j] = arg;
        continue;
      }
    }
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
      V2Type actual = c->graph.types[arg], expected = c->graph.types[constraint];
      if (actual.kind == TYPE_RECORD && actual.heritage && expected.kind == TYPE_RECORD) {
        postpone_constraint(c, i, arg, constraint);
        args[j] = arg;
        continue;
      }
      if (actual.kind == TYPE_PARAMETER &&
          ((c->graph.types[actual.base].kind == TYPE_INDEXED && constraint == TYPE_OBJECT) ||
           ((c->graph.types[actual.base].kind == TYPE_APPLICATION || c->graph.types[actual.base].heritage) &&
            expected.kind == TYPE_RECORD))) {
        postpone_constraint(c, i, actual.base, constraint);
        args[j] = arg;
        continue;
      }
      if (c->open && actual.kind == TYPE_DEFERRED && actual.base == constraint && !actual.parameter &&
          actual.aliasCount == 2 && actual.aliasSymbol < c->ast->nodes_len && node(c, actual.aliasSymbol).kind == KTypeReference) {
        args[j] = arg;
        continue;
      }
      if (c->open && actual.kind == TYPE_DEFERRED && actual.parameter &&
          c->graph.types[actual.parameter].kind == TYPE_ALIAS &&
          !(actual.base == TYPE_OBJECT && expected.kind == TYPE_RECORD && expected.base == TYPE_ANY)) {
        postpone_constraint(c, i, arg, constraint);
        args[j] = arg;
        continue;
      }
      if (c->open && actual.kind == TYPE_DEFERRED && actual.base == TYPE_OBJECT && constraint == TYPE_OBJECT) {
        args[j] = arg;
        continue;
      }
      if (!c->open && !c->forward_alias && alias.parameters && j && !expected.incomplete) {
        TypeMapper *map = alloc_zero(c->graph.arena, j * sizeof *map);
        for (uint32_t k = 0; k < j; k++)
          map[k] = (TypeMapper){alias.parameters[k], args[k], k ? map + k - 1 : NULL};
        TypeId resolved = v2_instantiate(&c->graph, constraint, map[j - 1]);
        if (resolved != TYPE_POISON)
          constraint = resolved;
      }
      if ((expected.kind == TYPE_APPLICATION || (!c->open && !c->forward_alias)) &&
          (satisfies_constraint(c, arg, constraint, 0) ||
           (actual.kind == TYPE_ARRAY && expected.kind == TYPE_ARRAY && accepts_argument(c, arg, constraint, 0)))) {
        args[j] = arg;
        continue;
      }
      if ((c->open || c->forward_alias || expected.kind == TYPE_APPLICATION) && (actual.incomplete || expected.incomplete || actual.kind == TYPE_INDEXED ||
          (actual.kind == TYPE_DEFERRED && actual.literal && eq(actual.literal, "NonNullable")) ||
          (actual.kind == TYPE_UNION && expected.kind == TYPE_RECORD) ||
          expected.kind == TYPE_APPLICATION || expected.kind == TYPE_UNION ||
          expected.kind == TYPE_DEFERRED || expected.kind == TYPE_INDEXED || expected.kind == TYPE_ARRAY)) {
        postpone_constraint(c, i, arg, constraint);
        args[j] = arg;
        continue;
      }
      if (!c->open || actual.kind != TYPE_DEFERRED || actual.base != TYPE_OBJECT ||
          expected.kind != TYPE_RECORD || expected.base != TYPE_ANY)
        return TYPE_POISON;
    }
    args[j] = arg;
  }
  if (!c->open && alias.aliasCount == 1) {
    if (!alias.base) {
      PendingConstraint *use = NEW(c->graph.arena, PendingConstraint);
      *use = (PendingConstraint){args[0], id, i, c->instantiations};
      c->instantiations = use;
    } else if (repeats_conditional(c, id, args[0]))
      return diagnostic(c, i, 2589, "Type instantiation is excessively deep and possibly infinite.");
  }
  if (alias.base && alias.aliasCount == 1 && args[0] == TYPE_ANY) {
    V2Type body = c->graph.types[alias.base];
    if (body.kind == TYPE_DEFERRED && body.aliasCount == 4 && body.aliasTypeArguments[0] == alias.parameter &&
        body.aliasTypeArguments[2] == alias.parameter)
      return TYPE_ANY;
  }
  if (alias.base && c->graph.types[alias.base].intersection) {
    V2Type body = c->graph.types[alias.base];
    for (uint32_t k = 0; k < body.aliasCount; k++)
      for (uint32_t j = 0; j < alias.aliasCount; j++)
        if (alias.parameters && body.aliasTypeArguments[k] == alias.parameters[j] && args[j] == TYPE_ANY)
          return TYPE_ANY;
  }
  if (!c->open && alias.aliasCount == 1 && c->graph.types[alias.base].kind == TYPE_INDEXED) {
    TypeId value = dictionary_values(c, alias, args[0]);
    if (value != TYPE_POISON)
      return value;
  }
  if (alias.mapping)
    return map_properties(c, args[0], alias, NULL, 0);
  if (alias.base && (!c->open || c->graph.types[alias.base].kind == TYPE_ARRAY) && alias.parameters && c->graph.types[alias.base].kind != TYPE_DEFERRED &&
      !open_overloads(c, alias, args)) {
    TypeMapper *map = alloc_zero(c->graph.arena, alias.aliasCount * sizeof *map);
    for (uint32_t k = 0; k < alias.aliasCount; k++)
      map[k] = (TypeMapper){alias.parameters[k], args[k], k ? &map[k - 1] : NULL};
    return v2_instantiate(&c->graph, alias.base, map[alias.aliasCount - 1]);
  }
  if (!c->open && alias.aliasCount == 1 && alias.base && alias.parameter) {
    V2Type test = c->graph.types[alias.base];
    if (test.conditional && test.aliasTypeArguments[0] == alias.parameter &&
        test.aliasTypeArguments[3] == alias.parameter) {
      V2Type pattern = c->graph.types[test.aliasTypeArguments[1]];
      if (pattern.kind == TYPE_APPLICATION && pattern.count == 1 &&
          pattern.members[0] == test.aliasTypeArguments[2] && c->graph.types[pattern.members[0]].inferred) {
        V2Type target = c->graph.types[pattern.base];
        TypeId argument = contextual_union(c, args[0]);
        V2Type input = c->graph.types[argument];
        uint32_t count = input.kind == TYPE_UNION ? input.count : 1;
        TypeId *parts = alloc_zero(c->graph.arena, count * sizeof *parts);
        for (uint32_t k = 0; k < count; k++) {
          TypeId part = input.kind == TYPE_UNION ? input.members[k] : argument;
          V2Type arm = c->graph.types[part];
          if (arm.kind == TYPE_APPLICATION && arm.base == pattern.base && arm.count == 1)
            part = arm.members[0];
          else if (arm.kind == TYPE_RECORD && arm.parameter == target.parameter && target.parameter) {
            Property *field = target.properties;
            while (field && field->type != target.parameter)
              field = field->next;
            Property *actual = field ? member(arm, field->name) : NULL;
            if (!actual)
              return TYPE_POISON;
            part = actual->type;
          } else if (arm.kind == TYPE_RECORD || arm.kind == TYPE_DEFERRED || arm.kind == TYPE_APPLICATION)
            return TYPE_POISON;
          parts[k] = part;
        }
        return v2_union(&c->graph, parts, count);
      }
    }
    V2Type body = c->graph.types[alias.base];
    if (body.kind == TYPE_DEFERRED && body.aliasCount == 4 && body.aliasTypeArguments[0] == alias.parameter &&
        args[0] != TYPE_ANY && args[0] != TYPE_NEVER && c->graph.types[args[0]].kind != TYPE_UNION &&
        c->graph.types[args[0]].kind != TYPE_PARAMETER) {
      V2Type pattern = c->graph.types[body.aliasTypeArguments[1]], input = c->graph.types[args[0]];
      if (pattern.kind == TYPE_ARRAY && input.kind == TYPE_ARRAY && (!input.readonly || pattern.readonly) &&
          c->graph.types[pattern.base].inferred)
        return v2_relate(&c->graph, input.base, c->graph.types[pattern.base].base) == REL_TRUE ?
            v2_instantiate(&c->graph, body.aliasTypeArguments[2], (TypeMapper){pattern.base, input.base}) : TYPE_POISON;
      if (pattern.kind == TYPE_COLLECTION && input.kind == TYPE_COLLECTION &&
          (!input.readonly || pattern.readonly) && eq(pattern.literal, input.literal) && pattern.count == input.count) {
        TypeMapper *map = alloc_zero(c->graph.arena, pattern.count * sizeof *map);
        for (uint32_t k = 0; k < pattern.count; k++) {
          if (!c->graph.types[pattern.members[k]].inferred ||
              v2_relate(&c->graph, input.members[k], c->graph.types[pattern.members[k]].base) != REL_TRUE)
            return TYPE_POISON;
          map[k] = (TypeMapper){pattern.members[k], input.members[k], k ? &map[k - 1] : NULL};
        }
        return v2_instantiate(&c->graph, body.aliasTypeArguments[2], map[pattern.count - 1]);
      }
      Relation r = v2_relate(&c->graph, args[0], body.aliasTypeArguments[1]);
      if (r != REL_MAYBE) {
        TypeId branch = body.aliasTypeArguments[r == REL_TRUE ? 2 : 3];
        if (c->graph.types[branch].kind != TYPE_PARAMETER)
          return v2_instantiate(&c->graph, branch, (TypeMapper){alias.parameter, args[0]});
      }
    }
  }
  TypeId result = deferred(c, id, args, alias.aliasCount);
  if (result != TYPE_POISON)
    c->graph.types[result].parameter = id;
  if (result != TYPE_POISON && alias.base && (c->graph.types[alias.base].base == TYPE_OBJECT ||
      c->graph.types[alias.base].base == TYPE_BOOLEAN || c->graph.types[alias.base].base == TYPE_STRING ||
      c->graph.types[c->graph.types[alias.base].base].kind == TYPE_ARRAY))
    c->graph.types[result].base = c->graph.types[alias.base].base;
  return result;
}

/* Substitute all parameters together so swapped arguments cannot capture one another. */
static TypeId instantiate_record(Checker *c, TypeId id, uint32_t i, Signature **ctor) {
  V2Type record = c->graph.types[id];
  uint32_t count = record.parameter_count;
  TypeMapper *map = alloc_zero(c->graph.arena, count * sizeof *map);
  const char *list = "";
  bool identity = true;
  PendingConstraint *pending = c->constraints;
  for (uint32_t j = 0; j < count; j++) {
    TypeId param = record.parameters[j];
    bool conditional = ctor && j + 1 < node(c, i).child_count && node(c, child(c, i, j + 1)).kind == KConditionalType;
    c->open += conditional;
    TypeId arg = j + 1 < node(c, i).child_count ? annotation(c, child(c, i, j + 1)) : c->graph.types[param].default_type;
    c->open -= conditional;
    if (!arg || arg == TYPE_POISON)
      return TYPE_POISON;
    TypeId constraint = c->graph.types[param].base;
    if (j + 1 >= node(c, i).child_count)
      for (uint32_t k = 0; k < j; k++)
        if (arg == map[k].parameter)
          arg = map[k].argument;
    if (c->inferring && c->graph.types[arg].inferred && c->graph.types[arg].base == TYPE_UNKNOWN)
      c->graph.types[arg].base = c->graph.types[param].incomplete ? param : constraint;
    bool dependent = false;
    for (uint32_t k = 0; k < j; k++)
      if (constraint == map[k].parameter) {
        constraint = map[k].argument;
        dependent = constraint != map[k].parameter;
        break;
      }
    if ((!identity || arg != param) && c->graph.types[param].incomplete) {
      postpone_constraint(c, i, arg, param);
      c->constraints->forward_parameter = true;
    } else if ((arg != param || dependent) && (c->graph.types[arg].incomplete || c->graph.types[constraint].incomplete ||
             (c->open && c->graph.types[constraint].kind == TYPE_APPLICATION)))
      postpone_constraint(c, i, arg, constraint);
    else if ((arg != param || dependent) && v2_relate(&c->graph, arg, constraint) != REL_TRUE &&
             v2_relate(&c->graph, bound(c, arg), constraint) != REL_TRUE) {
      V2Type union_type = c->graph.types[arg];
      bool compatible = union_type.kind == TYPE_UNION;
      for (uint32_t k = 0; compatible && k < union_type.count; k++) {
        TypeId part = union_type.members[k];
        if (c->graph.types[part].kind == TYPE_PARAMETER)
          part = c->graph.types[part].base;
        compatible = v2_relate(&c->graph, part, constraint) == REL_TRUE;
      }
      if (!compatible) {
        V2Type target = c->graph.types[constraint];
        bool forward = (union_type.kind == TYPE_DEFERRED && c->graph.types[union_type.parameter].kind == TYPE_ALIAS &&
                        !c->graph.types[union_type.parameter].base) ||
                       (target.kind == TYPE_DEFERRED && c->graph.types[target.parameter].kind == TYPE_ALIAS &&
                        !c->graph.types[target.parameter].base);
        if (!c->open && !c->forward_alias && !record.lazy && !forward && !union_type.intersection &&
            !(union_type.kind == TYPE_APPLICATION && target.kind == TYPE_RECORD) &&
            !(j + 1 >= node(c, i).child_count && union_type.kind == TYPE_ARRAY && target.kind == TYPE_ARRAY) &&
            !(union_type.kind == TYPE_DEFERRED && union_type.parameter && c->graph.types[union_type.parameter].kind == TYPE_ALIAS &&
              target.kind == TYPE_RECORD && target.base)) {
          TypeId resolved = constraint;
          if (j) {
            map[j - 1].next = NULL;
            resolved = v2_instantiate(&c->graph, constraint, map[0]);
            map[j - 1].next = &map[j];
          }
          if (resolved == TYPE_POISON || !satisfies_constraint(c, arg, resolved, 0))
            return TYPE_POISON;
        } else
          postpone_constraint(c, i, arg, constraint);
      }
    }
    identity &= arg == param;
    map[j] = (TypeMapper){param, arg, j + 1 < count ? &map[j + 1] : NULL};
    const char *part = display(c, arg);
    list = part && list ? format(c->graph.arena, "%s%s%s", list, j ? ", " : "", part) : NULL;
  }
  for (PendingConstraint *p = c->constraints; p != pending; p = p->next)
    if (p->syntax == i && (p->forward_parameter || c->graph.types[p->constraint].kind != TYPE_PARAMETER))
      p->mapper = map;
  if (identity && !record.lazy)
    return id;
  bool lazy = false;
  for (uint32_t j = 0; c->forward_alias && j < count; j++)
    lazy |= c->graph.types[record.parameters[j]].variance != VAR_DEFAULT ||
            c->graph.types[c->graph.types[record.parameters[j]].base].kind == TYPE_APPLICATION;
  if ((!ctor && record.lazy) || lazy || c->open || record.incomplete || (c->module->declaration && (c->self || node(c, node(c, i).parent).kind == KUnionType)) || (c->self && c->graph.types[c->self].incomplete)) {
    TypeId *args = alloc_zero(c->graph.arena, count * sizeof *args);
    for (uint32_t k = 0; k < count; k++)
      args[k] = map[k].argument;
    return v2_type(&c->graph, (V2Type){.kind = TYPE_APPLICATION, .base = id, .members = args, .count = count});
  }
  TypeId instance = v2_instantiate(&c->graph, id, map[0]);
  if (ctor && instance != TYPE_POISON) {
    Signature *bound = NEW(c->graph.arena, Signature);
    *bound = **ctor;
    bound->parameter = 0;
    bound->result = instance;
    bound->parameters = alloc_zero(c->graph.arena, (bound->count + 1) * sizeof *bound->parameters);
    for (uint32_t k = 0; k < bound->count; k++) {
      bound->parameters[k] = v2_instantiate(&c->graph, (*ctor)->parameters[k], map[0]);
      if (bound->parameters[k] == TYPE_POISON)
        return TYPE_POISON;
    }
    *ctor = bound;
  }
  if (instance != TYPE_POISON && instance != id)
    c->graph.types[instance].parameter_count = 0;
  if (instance != TYPE_POISON && list)
    c->graph.types[instance].literal = format(c->graph.arena, "%s<%s>", record.literal, list);
  return instance;
}

/* Read the type of a global or an interface member from an active library.
   Conditional inference uses the last signature in an overload set. */
static const char *lib_name(Checker *c, uint32_t file, uint32_t id) {
  const V2Snapshot *s = c->lib;
  V2Atom a = s->atoms[id];
  if (s->nodes[id].kind != KIdentifier || !a.length)
    return NULL;
  char *name = alloc_zero(c->graph.arena, a.length + 1);
  memcpy(name, s->strings + s->files[file].source + a.start, a.length);
  return name;
}

static uint32_t lib_annotation(Checker *c, const char *owner, const char *name, uint16_t kind, uint32_t *file) {
  const V2Snapshot *s = c->lib;
  const V2Symbol *sym = v2_lookup(s, owner ? owner : name);
  uint32_t result = V2_NONE;
  for (uint32_t k = sym ? sym->first_decl : V2_NONE; k != V2_NONE; k = s->decls[k].next) {
    V2Declaration d = s->decls[k];
    if (!(c->project->active_libs[d.file / 64] & (UINT64_C(1) << (d.file % 64))))
      continue;
    V2AstNode n = s->nodes[d.node];
    if (!owner && n.kind == KVariableDeclaration && n.child_count == 2) {
      *file = d.file;
      return s->children[n.first_child + 1];
    }
    if (!owner || n.kind != KInterfaceDeclaration)
      continue;
    for (uint32_t j = 0; j < n.child_count; j++) {
      V2AstNode field = s->nodes[s->children[n.first_child + j]];
      if (field.kind != kind || field.child_count < 2)
        continue;
      const uint32_t *kids = s->children + field.first_child;
      const char *key = lib_name(c, d.file, kids[s->nodes[kids[0]].kind == KReadonlyKeyword]);
      if (key && eq(key, name)) {
        *file = d.file;
        result = kids[field.child_count - 1];
      }
    }
  }
  return result;
}

static const char *lib_reference(Checker *c, uint32_t file, uint32_t id) {
  const V2Snapshot *s = c->lib;
  V2AstNode n = s->nodes[id];
  return n.kind == KTypeReference && n.child_count == 1 ? lib_name(c, file, s->children[n.first_child]) : NULL;
}

static TypeId infer_global_promise(Checker *c, TypeId pattern, TypeId *parameter) {
  const V2Snapshot *s = c->lib;
  const char *owner = NULL;
  for (unsigned depth = 0; depth < 32; depth++) {
    V2Type record = c->graph.types[pattern];
    Property *p = record.properties;
    if (record.kind != TYPE_RECORD || record.base || record.signature || !p || p->next || p->optional)
      return TYPE_POISON;
    Signature *sig = c->graph.types[p->type].signature;
    uint32_t file = 0;
    uint32_t id = lib_annotation(c, owner, p->name, sig ? KMethodSignature : KPropertySignature, &file);
    if (id == V2_NONE)
      return TYPE_POISON;
    if (!sig) {
      owner = lib_reference(c, file, id);
      if (!owner)
        return TYPE_POISON;
      pattern = p->type;
      continue;
    }
    V2Type result = c->graph.types[sig->result];
    V2AstNode ret = s->nodes[id];
    if (!sig->rest || sig->count != 1 || c->graph.types[sig->parameters[0]].base != TYPE_ANY ||
        result.kind != TYPE_PROMISE || !c->graph.types[result.base].inferred ||
        ret.kind != KTypeReference || ret.child_count != 2)
      return TYPE_POISON;
    const char *name = lib_name(c, file, s->children[ret.first_child]);
    if (!name || !eq(name, "Promise"))
      return TYPE_POISON;
    *parameter = result.base;
    uint32_t payload = s->children[ret.first_child + 1];
    V2AstNode inner = s->nodes[payload];
    uint32_t count = inner.kind == KUnionType ? inner.child_count : 1;
    TypeId *parts = alloc_zero(c->graph.arena, count * sizeof *parts);
    for (uint32_t j = 0; j < count; j++) {
      const char *part = lib_reference(c, file, inner.kind == KUnionType ? s->children[inner.first_child + j] : payload);
      if (!part)
        return TYPE_POISON;
      parts[j] = library_type(c, part);
    }
    return v2_union(&c->graph, parts, count);
  }
  return TYPE_POISON;
}

static TypeId global_conditional(Checker *c, uint32_t i) {
  if (node(c, i).child_count != 4)
    return TYPE_POISON;
  uint32_t test = child(c, i, 0);
  if (node(c, test).kind != KTypeQuery || node(c, test).child_count != 1 ||
      !eq(text(c, child(c, test, 0)), "globalThis") || find(c->values, "globalThis"))
    return TYPE_POISON;
  Binding *saved = c->types;
  c->inferring++;
  TypeId pattern = annotation(c, child(c, i, 1));
  c->inferring--;
  TypeId parameter = 0;
  /* Match a single global constructor against the active library's
     construct signature, keeping the inferred type scoped to the true arm. */
  V2Type shape = c->graph.types[pattern];
  Property *field = shape.properties;
  if (shape.kind == TYPE_RECORD && !shape.base && !shape.signature && field && !field->next && !field->optional &&
      c->types != saved && c->types->type == field->type && c->graph.types[field->type].inferred) {
    V2Type ctor = c->graph.types[c->graph.types[field->type].base];
    Signature *sig = ctor.signature;
    if (ctor.kind == TYPE_CLASS && sig && sig->rest && sig->count == 1 && sig->result == TYPE_ANY &&
        c->graph.types[sig->parameters[0]].kind == TYPE_ARRAY && c->graph.types[sig->parameters[0]].base == TYPE_ANY) {
      uint32_t file = 0;
      uint32_t decl = lib_annotation(c, NULL, field->name, KPropertySignature, &file);
      const V2Snapshot *lib = c->lib;
      bool present = global(c, field->name, SYM_VALUE);
      if (present) {
        if (decl == V2_NONE || lib->nodes[decl].kind != KTypeLiteral)
          return TYPE_POISON;
        V2AstNode value = lib->nodes[decl];
        const char *instance = NULL;
        for (uint32_t k = 0; k < value.child_count; k++) {
          V2AstNode member = lib->nodes[lib->children[value.first_child + k]];
          if (member.kind == KConstructSignature && member.child_count)
            instance = lib_reference(c, file, lib->children[member.first_child + member.child_count - 1]);
        }
        if (!instance || !eq(instance, field->name))
          return TYPE_POISON;
        Signature *bound = NEW(c->graph.arena, Signature);
        *bound = *sig;
        bound->result = library_type(c, instance);
        if (bound->result == TYPE_POISON)
          return TYPE_POISON;
        ctor.signature = bound;
        c->types->type = v2_type(&c->graph, ctor);
      }
      TypeId yes = annotation(c, child(c, i, 2));
      c->types = saved;
      TypeId no = annotation(c, child(c, i, 3));
      return yes == TYPE_POISON || no == TYPE_POISON ? TYPE_POISON : present ? yes : no;
    }
  }
  TypeId arg = infer_global_promise(c, pattern, &parameter);
  if (arg == TYPE_POISON || c->types == saved || c->types->type != parameter ||
      v2_relate(&c->graph, arg, c->graph.types[parameter].base) != REL_TRUE)
    return TYPE_POISON;
  c->types->type = arg;
  TypeId chosen = annotation(c, child(c, i, 2));
  c->types = saved;
  return annotation(c, child(c, i, 3)) == TYPE_POISON ? TYPE_POISON : chosen;
}

/* Follow only operations that preserve the set of keys: an intersection
   narrows either operand, as do Extract and Exclude on their first input. */
static bool projection_keys(Checker *c, TypeId domain, TypeId source) {
  V2Type keys = c->graph.types[domain], index = c->graph.types[source];
  if (index.kind != TYPE_INDEXED)
    return false;
  for (uint32_t j = 0; j < (keys.kind == TYPE_UNION ? keys.count : 1); j++) {
    V2Type key = keys.kind == TYPE_UNION ? c->graph.types[keys.members[j]] : keys;
    if (!key.literal || !eq(key.literal, "keyof") || key.aliasCount != 1)
      return false;
    V2Type owner = c->graph.types[key.aliasTypeArguments[0]];
    if (owner.kind != TYPE_INDEXED || owner.parameter != index.parameter)
      return false;
    TypeId lhs = owner.base, rhs = index.base;
    while (lhs != rhs) {
      V2Type x = c->graph.types[lhs], y = c->graph.types[rhs];
      if (x.kind != TYPE_INDEXED || y.kind != TYPE_INDEXED || x.parameter != y.parameter || x.excluded || y.excluded)
        return false;
      lhs = x.base;
      rhs = y.base;
    }
  }
  return true;
}

static bool key_subset(Checker *c, TypeId domain, TypeId source, unsigned depth) {
  if (depth >= 24)
    return false;
  V2Type t = c->graph.types[domain];
  if (t.kind == TYPE_PARAMETER)
    return key_subset(c, t.base, source, depth + 1) ||
           (t.parameter && c->graph.types[t.parameter].kind == TYPE_PARAMETER && key_subset(c, t.parameter, source, depth + 1));
  if (t.kind == TYPE_INDEXED && key_subset(c, t.parameter, source, depth + 1))
    return projected_keys(c, domain, &source, 1, 0, depth + 1);
  if (t.kind != TYPE_DEFERRED)
    return false;
  if (t.literal && eq(t.literal, "keyof") && t.aliasCount == 1) {
    if (t.aliasTypeArguments[0] == source)
      return true;
    V2Type projected = c->graph.types[t.aliasTypeArguments[0]];
    if (projected.kind != TYPE_DEFERRED || !projected.aliasCount || projected.aliasTypeArguments[0] != source)
      return false;
    V2Type alias = c->graph.types[projected.parameter];
    if (alias.kind != TYPE_ALIAS || !alias.parameters || !alias.aliasCount)
      return false;
    V2Type body = c->graph.types[alias.base];
    return body.kind == TYPE_DEFERRED && body.literal && eq(body.literal, "Pick") && body.aliasCount == 2 &&
        body.aliasTypeArguments[0] == alias.parameters[0] && key_subset(c, body.aliasTypeArguments[1], alias.parameters[0], depth + 1);
  }
  if (t.literal && (eq(t.literal, "Extract") || eq(t.literal, "Exclude")) && t.aliasCount == 2)
    return key_subset(c, t.aliasTypeArguments[0], source, depth + 1);
  if (t.intersection)
    for (uint32_t k = 0; k < t.aliasCount; k++)
      if (key_subset(c, t.aliasTypeArguments[k], source, depth + 1))
        return true;
  if (t.parameter && t.aliasCount && c->graph.types[t.parameter].kind == TYPE_ALIAS) {
    V2Type alias = c->graph.types[t.parameter];
    for (uint32_t k = 0; alias.parameters && k < alias.aliasCount && k < t.aliasCount; k++)
      if (t.aliasTypeArguments[k] == source && key_subset(c, alias.base, alias.parameters[k], depth + 1))
        return true;
  }
  return false;
}

static TypeId generic_type(Checker *c, uint32_t i) {
  const char *name = text(c, child(c, i, 0));
  if (find(c->types, name) || !global(c, name, SYM_TYPE))
    return TYPE_POISON;
  TypeId a = annotation(c, child(c, i, 1)), b = annotation(c, child(c, i, 2));
  if (a == TYPE_POISON || b == TYPE_POISON)
    return TYPE_POISON;
  if (eq(name, "Exclude") && b == TYPE_SYMBOL && c->graph.types[a].kind == TYPE_UNION) {
    V2Type all = c->graph.types[a];
    TypeId *kept = alloc_zero(c->graph.arena, all.count * sizeof *kept);
    uint32_t count = 0;
    for (uint32_t k = 0; k < all.count; k++) {
      Relation match = v2_relate(&c->graph, all.display[k], b);
      if (match == REL_MAYBE)
        return TYPE_POISON;
      if (match == REL_FALSE)
        kept[count++] = all.display[k];
    }
    return v2_union(&c->graph, kept, count);
  }
  if (eq(name, "Exclude") && b == TYPE_UNDEFINED) {
    V2Type t = c->graph.types[a];
    if (t.kind == TYPE_INDEXED && t.default_type) {
      t.default_type = without(c, t.default_type, TYPE_UNDEFINED);
      t.excluded = TYPE_UNDEFINED;
      return v2_type(&c->graph, t);
    }
    return without(c, a, b);
  }
  if (eq(name, "Exclude") && c->graph.types[a].kind == TYPE_UNION && c->graph.types[b].kind == TYPE_RECORD)
    return without(c, a, b);
  if (eq(name, "Exclude") && c->graph.types[a].kind == TYPE_UNION && c->graph.types[b].kind == TYPE_UNION) {
    V2Type all = c->graph.types[a], remove = c->graph.types[b];
    TypeId *kept = alloc_zero(c->graph.arena, all.count * sizeof *kept);
    uint32_t count = 0;
    bool literals = true;
    for (uint32_t k = 0; k < remove.count; k++)
      literals &= literal_key(c, remove.members[k]) != NULL;
    for (uint32_t k = 0; literals && k < all.count; k++) {
      literals &= literal_key(c, all.display[k]) != NULL;
      if (v2_relate(&c->graph, all.display[k], b) == REL_FALSE)
        kept[count++] = all.display[k];
    }
    if (literals)
      return v2_union(&c->graph, kept, count);
  }
  if (eq(name, "Exclude") && c->graph.types[b].kind == TYPE_UNION) {
    V2Type excluded = c->graph.types[b];
    bool nullable = true;
    for (uint32_t k = 0; k < excluded.count; k++)
      nullable &= excluded.members[k] == TYPE_NULL || excluded.members[k] == TYPE_UNDEFINED;
    if (nullable && c->graph.types[a].kind == TYPE_UNION)
      return without(c, without(c, a, TYPE_NULL), TYPE_UNDEFINED);
  }
  if ((eq(name, "Exclude") || eq(name, "Extract")) && (c->open ||
      (eq(name, "Exclude") && c->graph.types[a].kind == TYPE_PARAMETER &&
       c->graph.types[b].kind == TYPE_PARAMETER && c->graph.types[b].base == a))) {
    TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
    args[0] = a;
    args[1] = b;
    TypeId result = deferred(c, i, args, 2);
    if (result != TYPE_POISON) {
      c->graph.types[result].base = eq(name, "Extract") ? b : a;
      c->graph.types[result].literal = name;
    }
    return result;
  }
  if (eq(name, "Extract") && c->graph.types[b].kind == TYPE_RECORD) {
    Property *p = c->graph.types[b].properties;
    if (!p || p->optional || p->next || p->type != TYPE_STRING || c->graph.types[b].base || c->graph.types[b].signature)
      return TYPE_POISON;
    V2Type input = c->graph.types[a];
    TypeId output = TYPE_NEVER;
    for (uint32_t j = 0; j < (input.kind == TYPE_UNION ? input.count : 1); j++) {
      TypeId item = input.kind == TYPE_UNION ? input.members[j] : a;
      V2Type type = c->graph.types[item];
      if (type.kind != TYPE_LIB)
        return TYPE_POISON;
      uint32_t file = 0;
      uint32_t id = lib_annotation(c, type.literal, p->name, KPropertySignature, &file);
      if (id == V2_NONE)
        continue;
      const char *ref = lib_reference(c, file, id);
      if (c->lib->nodes[id].kind != KStringKeyword && (!ref || !eq(ref, "KeyType")))
        return TYPE_POISON;
      output = pair(c, output, item);
    }
    return output;
  }
  if (!c->open && (eq(name, "Pick") || eq(name, "Omit")) && c->graph.types[a].kind == TYPE_INDEXED &&
      c->graph.types[b].kind == TYPE_INDEXED && c->graph.types[b].parameter == TYPE_NUMBER) {
    if (projection_keys(c, c->graph.types[b].default_type, a)) {
      TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
      args[0] = a;
      args[1] = b;
      return v2_type(&c->graph, (V2Type){.kind = TYPE_DEFERRED, .literal = name, .aliasTypeArguments = args, .aliasCount = 2});
    }
  }
  if (c->open && (eq(name, "Pick") || eq(name, "Omit")) && c->graph.types[a].kind == TYPE_PARAMETER &&
      c->graph.types[b].kind == TYPE_INDEXED && c->graph.types[bound(c, a)].base) {
    TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
    args[0] = a;
    args[1] = b;
    postpone_constraint(c, i, b, eq(name, "Pick") ? pair(c, TYPE_STRING, TYPE_NUMBER) : keys(c));
    TypeId result = deferred(c, i, args, 2);
    if (result != TYPE_POISON)
      c->graph.types[result].literal = name;
    return result;
  }
  if (eq(name, "Pick") && c->graph.types[a].kind == TYPE_PARAMETER) {
    V2Type domain = c->graph.types[bound(c, b)];
    if (domain.intersection)
      for (uint32_t k = 0; k < domain.aliasCount; k++) {
        V2Type part = c->graph.types[domain.aliasTypeArguments[k]];
        if (part.literal && eq(part.literal, "keyof") && part.aliasCount == 1 && part.aliasTypeArguments[0] == a) {
          domain = part;
          break;
        }
      }
    if (domain.kind == TYPE_DEFERRED && domain.aliasCount == 2 &&
        domain.aliasSymbol < c->ast->nodes_len && node(c, domain.aliasSymbol).kind == KTypeReference &&
        (eq(text(c, child(c, domain.aliasSymbol, 0)), "Extract") || eq(text(c, child(c, domain.aliasSymbol, 0)), "Exclude")))
      domain = c->graph.types[domain.aliasTypeArguments[0]];
    if ((c->graph.types[b].kind == TYPE_PARAMETER && c->graph.types[b].parameter &&
        (c->graph.types[b].parameter == a || c->graph.types[b].parameter == c->graph.types[a].parameter)) ||
        key_subset(c, b, a, 0) || (domain.kind == TYPE_DEFERRED && domain.aliasCount == 1 && domain.aliasTypeArguments[0] == a)) {
      TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
      args[0] = a;
      args[1] = b;
      TypeId result = deferred(c, i, args, 2);
      if (result != TYPE_POISON)
        c->graph.types[result].literal = name;
      return result;
    }
  }
  if (eq(name, "Pick") && c->graph.types[a].kind == TYPE_RECORD) {
    V2Type input = c->graph.types[a], keys = c->graph.types[b];
    Property *head = NULL;
    for (uint32_t k = 0; k < (keys.kind == TYPE_UNION ? keys.count : 1); k++) {
      V2Type part = c->graph.types[keys.kind == TYPE_UNION ? keys.members[k] : b];
      Property *p = part.kind == TYPE_LITERAL && part.base == TYPE_STRING ? member(input, part.literal) : NULL;
      if (!p || p->owner)
        return TYPE_POISON;
      Property *copy = NEW(c->graph.arena, Property);
      *copy = *p;
      copy->next = head;
      head = copy;
    }
    return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = head});
  }
  if (eq(name, "Record") && c->open && c->graph.types[a].intersection) {
    V2Type domain = c->graph.types[a];
    for (uint32_t k = 0; k < domain.aliasCount; k++)
      if (domain.aliasTypeArguments[k] == keys(c))
        return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .parameter = a, .base = b});
  }
  if (eq(name, "Record") && c->inferring && (a == TYPE_ANY || c->graph.types[a].inferred)) {
    TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
    args[0] = a;
    args[1] = b;
    return deferred(c, i, args, 2);
  }
  if (eq(name, "Record") && c->open && c->graph.types[a].kind == TYPE_DEFERRED &&
      c->graph.types[a].literal && eq(c->graph.types[a].literal, "Exclude") && c->graph.types[a].aliasCount == 2) {
    V2Type domain = c->graph.types[c->graph.types[a].aliasTypeArguments[0]];
    if (domain.literal && eq(domain.literal, "keyof"))
      return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .parameter = a, .base = b});
  }
  if (eq(name, "Record") && c->open && c->graph.types[a].kind == TYPE_DEFERRED &&
      (c->graph.types[a].base == keys(c) || c->graph.types[a].parameter || c->graph.types[a].conditional)) {
    if (c->graph.types[a].base != keys(c)) {
      postpone_constraint(c, i, a, keys(c));
      return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .parameter = a, .base = b});
    }
    TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
    args[0] = a;
    args[1] = b;
    return deferred(c, i, args, 2);
  }
  if (eq(name, "Record") && c->graph.types[a].kind == TYPE_PARAMETER &&
      ((c->graph.types[bound(c, a)].literal && eq(c->graph.types[bound(c, a)].literal, "keyof")) ||
       bound(c, a) == keys(c) || bound(c, a) == TYPE_STRING || bound(c, a) == TYPE_NUMBER || bound(c, a) == TYPE_SYMBOL))
    return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .parameter = a, .base = b});
  if (eq(name, "Record") && a == TYPE_SYMBOL)
    return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .parameter = a, .base = b});
  if (eq(name, "Record") && a == TYPE_NUMBER)
    return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .number_index = b});
  if (eq(name, "Record") && a == TYPE_NEVER)
    return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD});
  if (eq(name, "Record") && (a == TYPE_ANY || a == TYPE_STRING || a == keys(c) || a == pair(c, TYPE_STRING, TYPE_NUMBER) || a == pair(c, TYPE_STRING, TYPE_SYMBOL))) {
    V2Type record = {.kind = TYPE_RECORD, .base = b, .all_keys = a == keys(c)};
    uint32_t index = child(c, i, 1);
    if (node(c, index).kind == KIndexedAccessType && node(c, index).child_count == 2 &&
        node(c, child(c, index, 1)).kind == KNumberKeyword && node(c, child(c, index, 0)).kind == KTypeReference) {
      Binding *list = find(c->types, text(c, child(c, index, 0)));
      if (list && c->graph.types[list->type].kind == TYPE_PARAMETER && c->graph.types[bound(c, list->type)].kind == TYPE_ARRAY) {
        record.literal = text(c, i);
        record.projected_keys = true;
      }
    }
    return v2_type(&c->graph, record);
  }
  bool key_intersection = c->graph.types[b].intersection && c->graph.types[b].aliasCount > 0;
  for (uint32_t k = 0; key_intersection && k < c->graph.types[b].aliasCount; k++) {
    V2Type part = c->graph.types[c->graph.types[b].aliasTypeArguments[k]];
    key_intersection = part.literal && eq(part.literal, "keyof");
  }
  if (eq(name, "Omit") && c->graph.types[a].kind == TYPE_PARAMETER &&
      (key_intersection || v2_relate(&c->graph, b, keys(c)) == REL_TRUE || (c->graph.types[b].kind == TYPE_PARAMETER && c->graph.types[b].parameter == a) ||
       (c->graph.types[bound(c, b)].literal && eq(c->graph.types[bound(c, b)].literal, "keyof")) ||
       (c->graph.types[b].kind == TYPE_DEFERRED &&
       !c->graph.types[b].parameter && c->graph.types[b].aliasCount == 1 &&
       c->graph.types[b].aliasSymbol < c->ast->nodes_len && node(c, c->graph.types[b].aliasSymbol).kind == KTypeOperator))) {
    TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
    args[0] = a;
    args[1] = b;
    TypeId omit = deferred(c, i, args, 2);
    if (omit != TYPE_POISON)
      c->graph.types[omit].literal = "Omit";
    if (!c->open && omit != TYPE_POISON && c->graph.types[bound(c, a)].kind == TYPE_RECORD &&
        !c->graph.types[bound(c, a)].base) {
      TypeId projection = combine_records(c, bound(c, a), b, true);
      if (projection == TYPE_POISON)
        return TYPE_POISON;
      c->graph.types[omit].base = projection;
      c->graph.types[omit].excluded = b;
    }
    return omit;
  }
  if (eq(name, "Omit") && c->open && c->graph.types[a].kind == TYPE_INDEXED &&
      c->graph.types[b].kind == TYPE_PARAMETER && projection_keys(c, bound(c, b), a)) {
    TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
    args[0] = a;
    args[1] = b;
    return v2_type(&c->graph, (V2Type){.kind = TYPE_DEFERRED, .literal = name, .aliasTypeArguments = args, .aliasCount = 2});
  }
  if (eq(name, "Omit") && c->forward_alias && c->graph.types[a].kind == TYPE_APPLICATION)
    return combine_records(c, concrete_record(c, a, 0), b, true);
  if (eq(name, "Omit") && c->open &&
      (c->graph.types[a].kind == TYPE_APPLICATION || (c->graph.types[a].kind == TYPE_DEFERRED && c->graph.types[a].parameter) ||
       (c->graph.types[a].kind == TYPE_RECORD && c->graph.types[b].kind == TYPE_PARAMETER)) &&
      v2_relate(&c->graph, bound(c, b), keys(c)) == REL_TRUE) {
    TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
    args[0] = a;
    args[1] = b;
    TypeId result = deferred(c, i, args, 2);
    if (result != TYPE_POISON)
      c->graph.types[result].literal = "Omit";
    return result;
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
  if (result == TYPE_POISON)
    decline(c, i, "unsupported annotation");
  if (result == TYPE_POISON && c->trace)
    fprintf(stderr, "Unsupported annotation %s at %u: %.65s\n", v2_kind_name(node(c, i).kind),
            node(c, i).pos, text(c, i));
  return result;
}

static TypeId indexed_properties(Checker *c, V2Type obj, TypeId key) {
  V2Type keys = c->graph.types[bound(c, key)];
  TypeId result = TYPE_NEVER;
  for (uint32_t k = 0; k < (keys.kind == TYPE_UNION ? keys.count : 1); k++) {
    V2Type name = keys.kind == TYPE_UNION ? c->graph.types[keys.members[k]] : keys;
    Property *p = name.kind == TYPE_LITERAL && name.base == TYPE_STRING ? member(obj, name.literal) : NULL;
    if (!p || p->owner)
      return TYPE_POISON;
    result = pair(c, result, p->type);
  }
  return result;
}

static TypeId library_function(Checker *c, TypeId result, uint32_t count, const TypeId *args) {
  Signature *sig = NEW(c->graph.arena, Signature);
  sig->ambient = true;
  sig->result = result;
  sig->required = sig->count = count;
  if (count) {
    sig->parameters = alloc_zero(c->graph.arena, count * sizeof *args);
    memcpy(sig->parameters, args, count * sizeof *args);
  }
  return v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = sig});
}

static TypeId proxy_handler(Checker *c, TypeId target) {
  if (target == TYPE_POISON)
    return TYPE_POISON;
  TypeId key = pair(c, TYPE_STRING, TYPE_SYMBOL);
  TypeId descriptor = library_type(c, "PropertyDescriptor");
  TypeId proto = pair(c, TYPE_OBJECT, TYPE_NULL);
  struct Trap { const char *name; TypeId result; uint32_t count; TypeId third; } traps[] = {
    {"apply", TYPE_ANY, 3, array_of(c, TYPE_ANY)}, {"get", TYPE_ANY, 3, TYPE_ANY}, {"set", TYPE_BOOLEAN, 4, TYPE_ANY},
    {"has", TYPE_BOOLEAN, 2, 0}, {"ownKeys", array_of(c, key), 1, 0},
    {"getPrototypeOf", proto, 1, 0}, {"setPrototypeOf", TYPE_BOOLEAN, 2, 0},
    {"getOwnPropertyDescriptor", pair(c, descriptor, TYPE_UNDEFINED), 2, 0},
    {"defineProperty", TYPE_BOOLEAN, 3, descriptor}, {"deleteProperty", TYPE_BOOLEAN, 2, 0}
  };
  Property *props = NULL;
  for (size_t k = 0; k < sizeof traps / sizeof *traps; k++) {
    struct Trap t = traps[k];
    if (!lib_member(c, "ProxyHandler", t.name))
      return TYPE_POISON;
    TypeId args[] = {target, eq(t.name, "apply") ? TYPE_ANY : eq(t.name, "setPrototypeOf") ? proto : key, t.third, TYPE_ANY};
    TypeId type = library_function(c, t.result, t.count, args);
    Property *p = NEW(c->graph.arena, Property);
    *p = (Property){t.name, pair(c, type, TYPE_UNDEFINED), props, true};
    props = p;
  }
  return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .literal = "ProxyHandler",
      .properties = props, .parameter = target});
}

/* A constant mapped value only needs the names of the library members.
   Walk active interface declarations and bases without loading method bodies. */
static bool mapped_library_keys(Checker *c, const char *name, TypeId omit, TypeId value,
                                V2Type *result, unsigned depth) {
  const V2Snapshot *s = c->lib;
  const V2Symbol *sym = v2_lookup(s, name);
  if (!sym || depth >= 16)
    return false;
  bool found = false;
  for (uint32_t k = sym->first_decl; k != V2_NONE; k = s->decls[k].next) {
    V2Declaration d = s->decls[k];
    V2AstNode n = s->nodes[d.node];
    if (n.kind != KInterfaceDeclaration ||
        !(c->project->active_libs[d.file / 64] & (UINT64_C(1) << (d.file % 64))))
      continue;
    found = true;
    for (uint32_t j = 1; j < n.child_count; j++) {
      V2AstNode field = s->nodes[s->children[n.first_child + j]];
      const uint32_t *kids = s->children + field.first_child;
      if (field.kind == KHeritageClause) {
        for (uint32_t h = 0; h < field.child_count; h++) {
          const char *base = lib_reference(c, d.file, kids[h]);
          if (!base || !mapped_library_keys(c, base, omit, value, result, depth + 1))
            return false;
        }
        continue;
      }
      if (field.kind == KIndexSignature && field.child_count == 2) {
        V2AstNode param = s->nodes[kids[0]];
        if (param.child_count != 2 || s->nodes[s->children[param.first_child + 1]].kind != KNumberKeyword)
          return false;
        result->number_index = value;
        continue;
      }
      if ((field.kind != KPropertySignature && field.kind != KMethodSignature) || field.child_count < 2)
        return false;
      const char *key = lib_name(c, d.file, kids[s->nodes[kids[0]].kind == KReadonlyKeyword]);
      if (!key && s->nodes[kids[0]].kind == KComputedPropertyName) {
        V2Atom atom = s->atoms[kids[0]];
        const char *spelling = s->strings + s->files[d.file].source + atom.start;
        if (atom.length == strlen("[Symbol.iterator]") && !memcmp(spelling, "[Symbol.iterator]", atom.length))
          key = "[Symbol.iterator]";
      }
      if (!key)
        return false;
      V2Type excluded = c->graph.types[omit];
      bool skip = false;
      for (uint32_t h = 0; h < (excluded.kind == TYPE_UNION ? excluded.count : 1); h++) {
        V2Type item = excluded.kind == TYPE_UNION ? c->graph.types[excluded.members[h]] : excluded;
        if (item.kind != TYPE_LITERAL || item.base != TYPE_STRING)
          return false;
        skip |= eq(item.literal, key);
      }
      if (skip || member(*result, key))
        continue;
      Property *p = NEW(c->graph.arena, Property);
      *p = (Property){key, value, result->properties, true};
      result->properties = p;
    }
  }
  return found;
}

static TypeId optional_library_map(Checker *c, uint32_t i) {
  if (node(c, i).child_count != 3 || node(c, child(c, i, 1)).kind != KQuestionToken)
    return TYPE_POISON;
  uint32_t param = child(c, i, 0);
  if (node(c, param).kind != KTypeParameter || node(c, param).child_count != 2)
    return TYPE_POISON;
  uint32_t domain = child(c, param, 1);
  if (node(c, domain).kind == KTypeReference) {
    TypeId key = annotation(c, domain);
    if (c->graph.types[key].kind != TYPE_PARAMETER || bound(c, key) != keys(c))
      return TYPE_POISON;
    Binding *outer = c->types;
    push(c, &c->types, text(c, child(c, param, 0)), TYPE_POISON, false);
    TypeId value = pair(c, annotation(c, child(c, i, 2)), TYPE_UNDEFINED);
    c->types = outer;
    return value == TYPE_POISON ? TYPE_POISON :
        v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .parameter = key, .base = value});
  }
  if (node(c, domain).kind != KTypeOperator || node(c, domain).child_count != 1 || strncmp(text(c, domain), "keyof", 5))
    return TYPE_POISON;
  uint32_t omit = child(c, domain, 0);
  if (node(c, omit).kind != KTypeReference || node(c, omit).child_count != 3 ||
      !eq(text(c, child(c, omit, 0)), "Omit") || find(c->types, "Omit") || !global(c, "Omit", SYM_TYPE))
    return TYPE_POISON;
  uint32_t ref = child(c, omit, 1);
  if (node(c, ref).kind != KTypeReference || node(c, ref).child_count != 1)
    return TYPE_POISON;
  const char *name = text(c, child(c, ref, 0));
  if (find(c->types, name) || !eq(name, "CSSStyleDeclaration"))
    return TYPE_POISON;
  TypeId excluded = annotation(c, child(c, omit, 2));
  Binding *saved = c->types;
  push(c, &c->types, text(c, child(c, param, 0)), TYPE_POISON, false);
  TypeId value = pair(c, annotation(c, child(c, i, 2)), TYPE_UNDEFINED);
  c->types = saved;
  V2Type result = {.kind = TYPE_RECORD};
  if (excluded == TYPE_POISON || value == TYPE_POISON || !mapped_library_keys(c, name, excluded, value, &result, 0))
    return TYPE_POISON;
  return v2_type(&c->graph, result);
}

/* Preserve the original indexed access while deriving a bound from every
   union arm. A missing member must fail even when other arms have it. */
static TypeId projection_domain(Checker *c, TypeId source, TypeId key, unsigned depth) {
  if (depth >= 32)
    return TYPE_POISON;
  TypeId id = bound(c, source);
  V2Type t = c->graph.types[id];
  if (t.kind == TYPE_INDEXED) {
    TypeId inner = t.default_type;
    if (!inner && c->graph.types[t.parameter].literal)
      inner = projection_domain(c, t.base, t.parameter, depth + 1);
    if (inner && inner != TYPE_POISON)
      return projection_domain(c, inner, key, depth + 1);
  }
  if (t.kind == TYPE_UNION) {
    TypeId *parts = alloc_zero(c->graph.arena, t.count * sizeof *parts);
    for (uint32_t j = 0; j < t.count; j++) {
      parts[j] = projection_domain(c, t.members[j], key, depth + 1);
      if (parts[j] == TYPE_POISON)
        return TYPE_POISON;
    }
    return v2_union(&c->graph, parts, t.count);
  }
  if (t.kind == TYPE_DEFERRED) {
    /* A property present in an intersection constituent gives an upper
       bound on that property of the intersection. */
    if (t.intersection)
      for (uint32_t j = 0; j < t.aliasCount; j++) {
        TypeId part = projection_domain(c, t.aliasTypeArguments[j], key, depth + 1);
        if (part != TYPE_POISON)
          return part;
      }
    if (t.parameter && c->graph.types[t.parameter].kind == TYPE_ALIAS) {
      V2Type alias = c->graph.types[t.parameter], body = c->graph.types[alias.base];
      if (body.intersection && alias.parameters && alias.aliasCount == t.aliasCount)
        for (uint32_t j = 0; j < t.aliasCount; j++)
          for (uint32_t k = 0; k < body.aliasCount; k++)
            if (body.aliasTypeArguments[k] == alias.parameters[j]) {
              TypeId result = projection_domain(c, t.aliasTypeArguments[j], key, depth + 1);
              if (result != TYPE_POISON)
                return result;
            }
    }
    /* Keep the key operands of a tuple's fixed and rest elements.
       Its general array bound may have widened keyof to PropertyKey. */
    if (key == TYPE_NUMBER && t.trailing_rest && t.aliasCount && t.literal && eq(t.literal, "rest tuple")) {
      TypeId tail = projection_domain(c, t.aliasTypeArguments[t.aliasCount - 1], key, depth + 1);
      if (tail == TYPE_POISON)
        return TYPE_POISON;
      if (t.aliasCount == 1)
        return tail;
      TypeId fixed = v2_union(&c->graph, t.aliasTypeArguments, t.aliasCount - 1);
      return pair(c, fixed, tail);
    }
    if (key == TYPE_NUMBER && t.parameter && c->graph.types[t.parameter].kind == TYPE_ALIAS) {
      V2Type alias = c->graph.types[t.parameter];
      V2Type body = c->graph.types[alias.base];
      if (alias.parameters && alias.aliasCount && alias.aliasCount == t.aliasCount &&
          body.kind == TYPE_DEFERRED && body.parameter && body.parameter != t.parameter) {
        TypeMapper *map = alloc_zero(c->graph.arena, t.aliasCount * sizeof *map);
        for (uint32_t j = 0; j < t.aliasCount; j++)
          map[j] = (TypeMapper){alias.parameters[j], t.aliasTypeArguments[j], j ? map + j - 1 : NULL};
        TypeId resolved = v2_instantiate(&c->graph, alias.base, map[t.aliasCount - 1]);
        if (resolved != TYPE_POISON)
          return projection_domain(c, resolved, key, depth + 1);
      }
    }
    if (t.literal && eq(t.literal, "keyof") && t.aliasCount == 1 && key == TYPE_NUMBER)
      return TYPE_POISON;
    if (t.literal && t.aliasCount == 1 && eq(t.literal, "Readonly"))
      return projection_domain(c, t.aliasTypeArguments[0], key, depth + 1);
    if (t.literal && t.aliasCount == 1 && eq(t.literal, "NonNullable")) {
      TypeId inner = t.aliasTypeArguments[0];
      if (c->graph.types[inner].kind == TYPE_INDEXED) {
        V2Type field = c->graph.types[inner];
        inner = field.default_type;
        if (!inner && c->graph.types[field.parameter].kind == TYPE_LITERAL)
          inner = projection_domain(c, field.base, field.parameter, depth + 1);
      }
      if (inner)
        return projection_domain(c, without(c, without(c, inner, TYPE_UNDEFINED), TYPE_NULL), key, depth + 1);
    }
    TypeId expanded = expand_alias(c, id);
    if (expanded != id && expanded != TYPE_POISON)
      return projection_domain(c, expanded, key, depth + 1);
    if (key == TYPE_NUMBER && c->graph.types[t.base].kind == TYPE_ARRAY)
      return c->graph.types[t.base].base;
  }
  if (key == TYPE_NUMBER)
    return t.kind == TYPE_ARRAY ? t.base : t.kind == TYPE_TUPLE ? v2_union(&c->graph, t.members, t.count) : TYPE_POISON;
  V2Type owner = t.kind == TYPE_APPLICATION ? c->graph.types[t.base] : t;
  if (owner.kind != TYPE_RECORD || owner.incomplete)
    return TYPE_POISON;
  Property *p = member(owner, c->graph.types[key].literal);
  if (!p || p->owner)
    return TYPE_POISON;
  if (t.kind != TYPE_APPLICATION)
    return p->type;
  if (!t.count || t.count != owner.parameter_count)
    return TYPE_POISON;
  TypeMapper *map = alloc_zero(c->graph.arena, t.count * sizeof *map);
  for (uint32_t j = 0; j < t.count; j++)
    map[j] = (TypeMapper){owner.parameters[j], t.members[j], j ? map + j - 1 : NULL};
  return v2_instantiate(&c->graph, p->type, map[t.count - 1]);
}

static TypeId lower_type(Checker *c, uint32_t i) {
  V2AstNode n = node(c, i);
  switch (n.kind) {
  case KParenthesizedType: return n.child_count == 1 ? annotation(c, child(c, i, 0)) : TYPE_POISON;
  case KObjectKeyword: return TYPE_OBJECT;
  case KTypeQuery: {
    if (n.child_count == 1 && node(c, child(c, i, 0)).kind == KQualifiedName) {
      uint32_t q = child(c, i, 0);
      if (node(c, q).child_count != 2 || node(c, child(c, q, 0)).kind != KIdentifier)
        return TYPE_POISON;
      if (builtin(c, child(c, q, 0), "Object") && eq(text(c, child(c, q, 1)), "prototype"))
        return TYPE_OBJECT;
      Binding *value = find(c->values, text(c, child(c, q, 0)));
      if (eq(text(c, child(c, q, 1)), "DOMException") &&
          (value ? value->type == global_this_type(c) : eq(text(c, child(c, q, 0)), "globalThis"))) {
        use_binding(c, value);
        return dom_exception_constructor(c);
      }
      if (!value) {
        Binding *cls = find(c->types, text(c, child(c, q, 0)));
        if (cls && cls->namespace_entries) {
          for (V2Entry *entry = cls->namespace_entries; entry; entry = entry->next)
            if (eq(entry->name, text(c, child(c, q, 1)))) {
              TypeId target = entry->value;
              if (!target && entry->type) {
                TypeId ctor = c->graph.types[entry->type].construct;
                if (ctor && c->graph.types[ctor].kind == TYPE_CLASS)
                  target = ctor;
              }
              if (!target)
                return TYPE_POISON;
              use_binding(c, cls);
              return target;
            }
        }
        if (!cls || !cls->declaration)
          return TYPE_POISON;
        uint32_t decl = node(c, cls->declaration - 1).parent;
        if (decl == V2_NONE || node(c, decl).kind != KClassDeclaration)
          return TYPE_POISON;
        for (uint32_t k = 0; k < node(c, decl).child_count; k++) {
          uint32_t m = child(c, decl, k);
          if (node(c, m).kind == KGetAccessor && node(c, m).child_count == 4 &&
              node(c, child(c, m, 0)).kind == KStaticKeyword && eq(text(c, child(c, m, 1)), text(c, child(c, q, 1))) &&
              node(c, child(c, m, 2)).kind == KTypeQuery && node(c, child(c, m, 2)).child_count == 1 &&
              node(c, child(c, child(c, m, 2), 0)).kind == KIdentifier)
            return annotation(c, child(c, m, 2));
        }
        return TYPE_POISON;
      }
      use_binding(c, value);
      Property *field = member(c->graph.types[value->type], text(c, child(c, q, 1)));
      return field ? field->type : TYPE_POISON;
    }
    if (n.child_count != 1 || node(c, child(c, i, 0)).kind != KIdentifier)
      return TYPE_POISON;
    Binding *b = find(c->values, text(c, child(c, i, 0)));
    if (!b)
      b = find(c->functions, text(c, child(c, i, 0)));
    if (!b) {
      Binding *only = find(c->types, text(c, child(c, i, 0)));
      if (only && only->query) {
        use_binding(c, only);
        return only->query;
      }
    }
    if (!b)
      b = find(c->module_literals, text(c, child(c, i, 0)));
    if (!b) {
      Binding *type = find(c->types, text(c, child(c, i, 0)));
      if (type && type->type && c->graph.types[type->type].kind == TYPE_RECORD &&
          c->graph.types[type->type].construct && c->graph.types[c->graph.types[type->type].construct].kind == TYPE_CLASS) {
        use_binding(c, type);
        return c->graph.types[type->type].construct;
      }
    }
    if (!b && (c->open || c->self)) {
      const char *name = text(c, child(c, i, 0));
      Binding *query = find(c->function_queries, name);
      if (query)
        return query->type;
    }
    if (!b && eq(text(c, child(c, i, 0)), "globalThis"))
      return global_this_type(c);
    if (!b && builtin(c, child(c, i, 0), "setTimeout") && global(c, "TimerHandler", SYM_TYPE)) {
      TypeId fn = library_function(c, TYPE_NUMBER, 3, (TypeId[]){pair(c, TYPE_STRING, library_type(c, "Function")),
          pair(c, TYPE_NUMBER, TYPE_UNDEFINED), array_of(c, TYPE_ANY)});
      if (fn != TYPE_POISON) {
        c->graph.types[fn].signature->required = 1;
        c->graph.types[fn].signature->rest = true;
      }
      return fn;
    }
    if (!b && builtin(c, child(c, i, 0), "Infinity"))
      return TYPE_NUMBER;
    use_binding(c, b);
    return b ? b->type : TYPE_POISON;
  }
  case KNamedTupleMember: {
    if ((n.child_count != 2 && n.child_count != 3) || node(c, child(c, i, 0)).kind != KIdentifier ||
        (n.child_count == 3 && node(c, child(c, i, 1)).kind != KQuestionToken))
      return TYPE_POISON;
    TypeId member = annotation(c, child(c, i, n.child_count - 1));
    return n.child_count == 3 ? pair(c, member, TYPE_UNDEFINED) : member;
  }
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
  case KBigIntKeyword: return TYPE_BIGINT;
  case KTupleType: {
    if (c->inferring && n.child_count && !(n.child_count == 2 &&
        node(c, child(c, i, 1)).kind == KRestType &&
        node(c, child(c, child(c, i, 1), 0)).kind == KArrayType))
      return open_type(c, i);
    TypeId *items = alloc_zero(c->graph.arena, (n.child_count + 1) * sizeof *items);
    unsigned spread = 0;
    bool trailing_rest = false;
    uint32_t optional_count = 0;
    for (uint32_t j = 0; j < n.child_count; j++) {
      uint32_t part = child(c, i, j);
      bool named_rest = node(c, part).kind == KNamedTupleMember && node(c, part).child_count == 3 &&
          node(c, child(c, part, 0)).kind == KDotDotDotToken && node(c, child(c, part, 1)).kind == KIdentifier;
      if (named_rest || (node(c, part).kind == KRestType && node(c, part).child_count == 1)) {
        TypeId rest = annotation(c, child(c, part, named_rest ? 2 : 0));
        V2Type array = c->graph.types[bound(c, rest)];
        if (array.kind != TYPE_ARRAY && array.kind != TYPE_TUPLE && !(c->open && (array.kind == TYPE_DEFERRED || rest == TYPE_ANY)))
          return TYPE_POISON;
        items[j] = rest;
        spread++;
        trailing_rest = j + 1 == n.child_count;
        continue;
      }
      bool optional = node(c, part).kind == KOptionalType && node(c, part).child_count == 1;
      if (optional || (node(c, part).kind == KNamedTupleMember && node(c, part).child_count == 3))
        optional_count++;
      else if (optional_count)
        return TYPE_POISON;
      items[j] = optional ? pair(c, annotation(c, child(c, part, 0)), TYPE_UNDEFINED) : annotation(c, part);
      if (items[j] == TYPE_POISON)
        return TYPE_POISON;
    }
    if (spread) {
      TypeId tuple = deferred(c, i, items, n.child_count);
      if (tuple != TYPE_POISON) {
        TypeId *elements = alloc_zero(c->graph.arena, n.child_count * sizeof *elements);
        for (uint32_t j = 0; j < n.child_count; j++) {
          V2Type item = c->graph.types[bound(c, items[j])];
          uint32_t part = child(c, i, j);
          if (node(c, part).kind == KRestType || (node(c, part).kind == KNamedTupleMember &&
              node(c, child(c, part, 0)).kind == KDotDotDotToken))
            elements[j] = item.kind == TYPE_ARRAY ? item.base : TYPE_UNKNOWN;
          else {
            elements[j] = items[j];
            if (!item.intersection && item.kind == TYPE_DEFERRED && !item.parameter && item.aliasCount == 1 &&
                item.aliasSymbol < c->ast->nodes_len && node(c, item.aliasSymbol).kind == KTypeOperator &&
                !strncmp(text(c, item.aliasSymbol), "keyof", 5))
              elements[j] = keys(c);
          }
        }
        TypeId element = v2_union(&c->graph, elements, n.child_count);
        TypeId array = array_of(c, element);
        if (array == TYPE_POISON)
          return TYPE_POISON;
        c->graph.types[tuple].base = array;
        c->graph.types[tuple].literal = "rest tuple";
        c->graph.types[tuple].all_spreads = spread == n.child_count;
        c->graph.types[tuple].trailing_rest = spread == 1 && trailing_rest && !optional_count;
        if (n.child_count == 1 && c->graph.types[items[0]].kind == TYPE_PARAMETER &&
            c->graph.types[bound(c, items[0])].kind == TYPE_ARRAY)
          c->graph.types[tuple].literal = "variadic tuple";
      }
      return tuple;
    }
    return v2_type(&c->graph, (V2Type){.kind = TYPE_TUPLE, .members = items, .count = n.child_count, .optional_count = optional_count});
  }
  case KConditionalType: return c->open ? open_type(c, i) : global_conditional(c, i);
  case KMappedType: {
    if (c->open)
      return open_type(c, i);
    if (n.child_count != 2)
      return optional_library_map(c, i);
    c->open++;
    TypeId projected = open_type(c, i);
    c->open--;
    return projected;
  }
  case KRestType: return open_type(c, i);
  case KInferType: {
    if (!c->inferring || n.child_count != 1)
      return TYPE_POISON;
    TypeId param = type_parameter(c, child(c, i, 0));
    if (param != TYPE_POISON)
      c->graph.types[param].inferred = true;
    return param;
  }
  case KArrayType:
    return n.child_count == 1 ? array_of(c, annotation(c, child(c, i, 0))) : TYPE_POISON;
  case KTypeOperator: {
    if (n.child_count == 1 && node(c, child(c, i, 0)).kind == KSymbolKeyword &&
        !strncmp(text(c, i), "unique", 6) && n.parent != V2_NONE && node(c, n.parent).kind == KVariableDeclaration &&
        node(c, n.parent).child_count == 3 && node(c, node(c, n.parent).parent).flags & 2) {
      uint32_t init = child(c, n.parent, 2);
      if (node(c, init).kind == KCallExpression && node(c, init).child_count == 1 && builtin(c, child(c, init, 0), "Symbol"))
        return v2_type(&c->graph, (V2Type){.kind = TYPE_UNIQUE});
    }
    if (n.child_count == 1 && !strncmp(text(c, i), "readonly", 8)) {
      TypeId array = annotation(c, child(c, i, 0));
      V2Type t = c->graph.types[array];
      if (t.kind == TYPE_DEFERRED && c->graph.types[t.base].kind == TYPE_ARRAY) {
        V2Type array_bound = c->graph.types[t.base];
        array_bound.readonly = true;
        t.base = v2_type(&c->graph, array_bound);
        if (t.base == TYPE_POISON)
          return TYPE_POISON;
      } else if (t.kind != TYPE_ARRAY && t.kind != TYPE_TUPLE)
        return TYPE_POISON;
      t.readonly = true;
      return v2_type(&c->graph, t);
    }
    if (n.child_count != 1 || strncmp(text(c, i), "keyof", 5))
      return TYPE_POISON;
    uint32_t operand = child(c, i, 0);
    if (node(c, operand).kind == KTypeQuery && node(c, operand).child_count == 1) {
      uint32_t ref = child(c, operand, 0);
      if (node(c, ref).child_count == 2 && eq(text(c, child(c, ref, 0)), "Array") &&
          eq(text(c, child(c, ref, 1)), "prototype") && global(c, "Array", SYM_VALUE) && !find(c->values, "Array"))
        return keys(c);
    }
    TypeId source = annotation(c, operand);
    if (source == TYPE_ANY || source == TYPE_NEVER)
      return keys(c);
    if (source == TYPE_UNKNOWN || source == TYPE_OBJECT)
      return TYPE_NEVER;
    TypeId t = bound(c, source);
    if ((c->graph.types[source].kind == TYPE_PARAMETER ||
         (c->graph.types[source].kind == TYPE_DEFERRED && c->graph.types[source].parameter) ||
         (c->open && (c->graph.types[source].incomplete || c->graph.types[source].intersection || c->graph.types[source].kind == TYPE_INDEXED ||
                      c->graph.types[source].kind == TYPE_TUPLE))) &&
        (c->graph.types[t].kind != TYPE_RECORD || !c->graph.types[t].base ||
         (c->open && c->graph.types[t].all_keys && c->graph.types[t].base != TYPE_ANY &&
          c->graph.types[source].kind == TYPE_PARAMETER))) {
      TypeId *operand = NEW(c->graph.arena, TypeId);
      *operand = source;
      TypeId result = deferred(c, i, operand, 1);
      if (result != TYPE_POISON)
        c->graph.types[result].literal = "keyof";
      return result;
    }
    if (c->graph.types[t].kind == TYPE_RECORD && !c->graph.types[t].base && !c->graph.types[t].incomplete) {
      TypeId result = c->graph.types[t].number_index ? TYPE_NUMBER : TYPE_NEVER;
      for (Property *p = c->graph.types[t].properties; p; p = p->next)
        if (!p->owner)
          result = pair(c, result, string_type(c, TYPE_LITERAL, p->name));
      return result;
    }
    return c->graph.types[t].kind == TYPE_RECORD && c->graph.types[t].base ? keys(c) : TYPE_POISON;
  }
  case KIndexedAccessType: {
    if (n.child_count != 2)
      return TYPE_POISON;
    uint32_t receiver = child(c, i, 0), index = child(c, i, 1);
    if (node(c, receiver).kind == KTypeReference && node(c, receiver).child_count == 1 &&
        node(c, index).kind == KLiteralType && node(c, index).child_count == 1 &&
        node(c, child(c, index, 0)).kind == KStringLiteral) {
      const char *owner = text(c, receiver), *key = slice(c, child(c, index, 0), 1, 1);
      if (key && !find(c->types, owner) && global(c, owner, SYM_TYPE) && lib_member(c, owner, key)) {
        if (eq(owner, "ObjectConstructor") && eq(key, "keys"))
          return library_function(c, array_of(c, TYPE_STRING), 1, (TypeId[]){TYPE_OBJECT});
        if (eq(owner, "NumberConstructor") && eq(key, "isInteger"))
          return library_function(c, TYPE_BOOLEAN, 1, (TypeId[]){TYPE_UNKNOWN});
      }
    }
    TypeId source = annotation(c, receiver), subscript = annotation(c, index);
    if (source != TYPE_POISON && c->graph.types[subscript].kind == TYPE_PARAMETER &&
        c->graph.types[subscript].parameter == source)
      return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = source, .parameter = subscript});
    if (source == TYPE_ANY && c->graph.types[subscript].kind == TYPE_LITERAL &&
        (c->graph.types[subscript].base == TYPE_STRING || c->graph.types[subscript].base == TYPE_NUMBER))
      return TYPE_ANY;
    if (subscript == TYPE_NEVER && source != TYPE_POISON)
      return TYPE_NEVER;
    TypeId t = bound(c, source), key = bound(c, subscript);
    V2Type constraint = c->graph.types[key];
    if (c->open && constraint.kind == TYPE_DEFERRED && !constraint.parameter &&
        constraint.aliasCount == 2 && constraint.base && constraint.aliasSymbol < c->ast->nodes_len && node(c, constraint.aliasSymbol).kind == KTypeReference)
      constraint = c->graph.types[constraint.base];
    if (c->graph.types[source].kind == TYPE_DEFERRED && constraint.literal && eq(constraint.literal, "keyof") &&
        constraint.aliasCount == 1 && v2_relate(&c->graph, source, constraint.aliasTypeArguments[0]) == REL_TRUE &&
        v2_relate(&c->graph, constraint.aliasTypeArguments[0], source) == REL_TRUE)
      return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = source, .parameter = subscript});
    if ((c->open || c->graph.types[subscript].kind == TYPE_PARAMETER) &&
        (c->graph.types[source].kind == TYPE_PARAMETER || c->graph.types[source].kind == TYPE_DEFERRED || c->graph.types[source].incomplete) &&
        constraint.kind == TYPE_DEFERRED && constraint.aliasCount == 1 && constraint.aliasTypeArguments[0] == source &&
        constraint.aliasSymbol < c->ast->nodes_len && node(c, constraint.aliasSymbol).kind == KTypeOperator)
      return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = source, .parameter = subscript});
    V2Type obj = c->graph.types[t];
    if (c->open && c->graph.types[source].kind == TYPE_PARAMETER) {
      if (constraint.kind == TYPE_LITERAL && constraint.base == TYPE_STRING)
        for (uint32_t arm = i; node(c, arm).parent != V2_NONE; arm = node(c, arm).parent) {
          uint32_t test = node(c, arm).parent;
          if (node(c, test).kind != KConditionalType || node(c, test).child_count != 4 || child(c, test, 2) != arm)
            continue;
          uint32_t domain = child(c, test, 1);
          if (node(c, domain).kind == KTypeOperator && node(c, domain).child_count == 1 &&
              !strncmp(text(c, domain), "keyof", 5) && annotation(c, child(c, domain, 0)) == source &&
              node(c, child(c, test, 0)).kind == KLiteralType && eq(text(c, child(c, test, 0)), text(c, index)))
            return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = source, .parameter = subscript});
        }
    }
    if (!c->open && (subscript == TYPE_NUMBER || (constraint.kind == TYPE_LITERAL && constraint.base == TYPE_STRING)) &&
        c->graph.types[source].kind == TYPE_PARAMETER &&
        obj.kind == TYPE_DEFERRED && obj.parameter) {
      TypeId domain = projection_domain(c, source, subscript, 0);
      if (domain != TYPE_POISON)
        return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = source, .parameter = subscript, .default_type = domain});
    }
    if (!c->open && constraint.kind == TYPE_LITERAL && constraint.base == TYPE_STRING &&
        obj.kind == TYPE_UNION && source == t)
      return projection_domain(c, source, key, 0);
    if (constraint.kind == TYPE_LITERAL && constraint.base == TYPE_STRING &&
        (((c->open || c->self) && obj.incomplete && c->graph.types[source].kind == TYPE_PARAMETER) ||
         (c->self && obj.kind == TYPE_INDEXED && !obj.default_type) ||
         (obj.kind == TYPE_DEFERRED && obj.parameter && c->graph.types[obj.parameter].kind == TYPE_ALIAS &&
          !c->graph.types[obj.parameter].base && c->self))) {
      TypeId projection = v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = source, .parameter = key});
      if (projection == TYPE_POISON)
        return TYPE_POISON;
      PendingConstraint *use = NEW(c->graph.arena, PendingConstraint);
      *use = (PendingConstraint){projection, key, i, c->projections};
      c->projections = use;
      return projection;
    }
    if (!c->open && subscript == TYPE_NUMBER && obj.kind == TYPE_UNION && source == t) {
      TypeId element = projection_domain(c, source, subscript, 0);
      if (element != TYPE_POISON)
        return element;
    }
    if (c->open && obj.kind == TYPE_DEFERRED && obj.base == TYPE_OBJECT && obj.aliasCount == 2 &&
        c->graph.types[obj.aliasTypeArguments[0]].kind == TYPE_PARAMETER &&
        c->graph.types[obj.aliasTypeArguments[0]].base == key)
      return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = source, .parameter = subscript,
          .default_type = obj.aliasTypeArguments[1]});
    if (obj.kind == TYPE_DEFERRED && obj.literal && eq(obj.literal, "Required") && obj.aliasCount == 1) {
      V2Type projected = c->graph.types[obj.aliasTypeArguments[0]];
      if (projected.literal && eq(projected.literal, "Pick") && projected.aliasCount == 2 &&
          projected.aliasTypeArguments[1] == subscript)
        return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = projected.aliasTypeArguments[0],
            .parameter = subscript, .excluded = TYPE_UNDEFINED});
    }
    if (obj.kind == TYPE_DEFERRED && obj.literal && eq(obj.literal, "Required") && obj.aliasCount == 1 &&
        constraint.kind == TYPE_DEFERRED && constraint.aliasCount == 1 && constraint.aliasTypeArguments[0] == obj.aliasTypeArguments[0] &&
        constraint.aliasSymbol < c->ast->nodes_len && node(c, constraint.aliasSymbol).kind == KTypeOperator)
      return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = obj.aliasTypeArguments[0],
          .parameter = subscript, .excluded = TYPE_UNDEFINED});
    if (c->open && obj.kind == TYPE_DEFERRED && obj.aliasCount == 2 && obj.aliasSymbol < c->ast->nodes_len &&
        node(c, obj.aliasSymbol).kind == KMappedType && constraint.literal && eq(constraint.literal, "keyof") && constraint.aliasCount == 1) {
      V2Type domain = c->graph.types[bound(c, obj.aliasTypeArguments[0])];
      if (domain.aliasCount == 1 && domain.aliasTypeArguments[0] == constraint.aliasTypeArguments[0])
        return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = source, .parameter = subscript});
    }
    if (c->open && obj.kind == TYPE_LIB && eq(obj.literal, "typeof globalThis") && key == TYPE_STRING &&
        c->graph.types[subscript].kind == TYPE_PARAMETER) {
      /* A mapped constraint in the true arm supplies the global key. */
      for (uint32_t p = i; node(c, p).parent != V2_NONE; p = node(c, p).parent) {
        uint32_t test = node(c, p).parent;
        if (node(c, test).kind != KConditionalType || node(c, test).child_count != 4 || child(c, test, 2) != p ||
            node(c, child(c, test, 0)).kind != KTypeQuery || !eq(text(c, child(c, test, 0)), "typeof globalThis"))
          continue;
        uint32_t pattern = child(c, test, 1);
        if (node(c, pattern).kind != KMappedType || node(c, pattern).child_count != 2 ||
            node(c, child(c, pattern, 1)).kind != KAnyKeyword)
          continue;
        uint32_t parameter = child(c, pattern, 0);
        if (node(c, parameter).child_count == 2 && annotation(c, child(c, parameter, 1)) == subscript)
          return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = source, .parameter = subscript, .default_type = TYPE_ANY});
      }
    }
    if (c->open && obj.kind == TYPE_INDEXED && key == TYPE_NUMBER) {
      V2Type sequence = c->graph.types[bound(c, obj.base)];
      if (sequence.kind == TYPE_ARRAY && c->graph.types[sequence.base].kind == TYPE_ARRAY)
        return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = source, .parameter = subscript});
    }
    if (obj.kind == TYPE_APPLICATION && obj.base == c->self && obj.count &&
        constraint.kind == TYPE_LITERAL && constraint.base == TYPE_STRING) {
      V2Type owner = c->graph.types[obj.base];
      Binding *binding = owner.literal ? find(c->types, owner.literal) : NULL;
      if (!binding || binding->type != obj.base || !binding->declaration || obj.count != owner.parameter_count)
        return TYPE_POISON;
      uint32_t decl = node(c, binding->declaration - 1).parent;
      if (node(c, decl).kind != KInterfaceDeclaration)
        return TYPE_POISON;
      for (uint32_t j = 0; j < node(c, decl).child_count; j++) {
        uint32_t field = child(c, decl, j);
        if (node(c, field).kind != KPropertySignature || node(c, field).child_count < 2)
          continue;
        uint32_t first = node(c, child(c, field, 0)).kind == KReadonlyKeyword;
        uint32_t name = child(c, field, first);
        if (node(c, name).kind != KIdentifier || !eq(text(c, name), constraint.literal))
          continue;
        Binding *saved = c->types;
        for (uint32_t k = 0; k < obj.count; k++)
          push(c, &c->types, c->graph.types[owner.parameters[k]].literal, obj.members[k], false);
        TypeId result = annotation(c, child(c, field, node(c, field).child_count - 1));
        c->types = saved;
        return node(c, child(c, field, first + 1)).kind == KQuestionToken ? pair(c, result, TYPE_UNDEFINED) : result;
      }
    }
    if (constraint.kind == TYPE_UNIQUE) {
      TypeId expanded = expand_alias(c, t);
      obj = c->graph.types[expanded];
      Property *p = member(obj, format(c->graph.arena, "[%u]", key));
      return p && !p->owner ? p->type : TYPE_POISON;
    }
    if (c->open && c->graph.types[subscript].kind == TYPE_PARAMETER) {
      TypeId original = c->graph.types[subscript].parameter;
      for (unsigned depth = 0; original && depth < 32 && c->graph.types[original].kind == TYPE_PARAMETER; depth++) {
        V2Type domain = c->graph.types[bound(c, original)];
        if (domain.kind == TYPE_DEFERRED && !domain.parameter && domain.aliasCount == 2 && domain.base &&
            domain.aliasSymbol < c->ast->nodes_len && node(c, domain.aliasSymbol).kind == KTypeReference)
          domain = c->graph.types[domain.base];
        if (domain.kind == TYPE_DEFERRED && !domain.parameter && domain.aliasCount == 1 &&
            domain.aliasTypeArguments[0] == source && domain.aliasSymbol < c->ast->nodes_len && node(c, domain.aliasSymbol).kind == KTypeOperator)
          return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = source, .parameter = subscript});
        original = c->graph.types[original].parameter;
      }
    }
    if (c->open && c->graph.types[source].kind == TYPE_PARAMETER &&
        (key_subset(c, subscript, source, 0) || (c->graph.types[t].kind == TYPE_RECORD && c->graph.types[t].base &&
         constraint.intersection)))
      return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = source, .parameter = subscript});
    if (c->open && constraint.intersection) {
      for (uint32_t j = 0; j < constraint.aliasCount; j++) {
        V2Type domain = c->graph.types[constraint.aliasTypeArguments[j]];
        if (domain.kind == TYPE_DEFERRED && domain.aliasCount == 1 && domain.aliasTypeArguments[0] == source &&
            domain.aliasSymbol < c->ast->nodes_len && node(c, domain.aliasSymbol).kind == KTypeOperator)
          return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = source, .parameter = subscript});
      }
      if (obj.kind == TYPE_DEFERRED && obj.aliasCount == 2 && obj.base == TYPE_OBJECT) {
        V2Type domain = c->graph.types[bound(c, obj.aliasTypeArguments[0])];
        if (domain.intersection && domain.aliasCount == constraint.aliasCount) {
          for (uint32_t j = 0; j < constraint.aliasCount; j++) {
            V2Type a = c->graph.types[domain.aliasTypeArguments[j]], b = c->graph.types[constraint.aliasTypeArguments[j]];
            if (a.aliasCount != 1 || b.aliasCount != 1 || a.aliasTypeArguments[0] != b.aliasTypeArguments[0])
              return TYPE_POISON;
          }
          return obj.aliasTypeArguments[1];
        }
      }
    }
    if (c->open && obj.kind == TYPE_DEFERRED && obj.aliasCount == 2 && obj.base == TYPE_OBJECT &&
        constraint.kind == TYPE_DEFERRED && constraint.aliasCount == 1) {
      V2Type domain = c->graph.types[bound(c, obj.aliasTypeArguments[0])];
      if (domain.kind == TYPE_DEFERRED && domain.aliasCount == 1 &&
          domain.aliasTypeArguments[0] == constraint.aliasTypeArguments[0])
        return obj.aliasTypeArguments[1];
    }
    if (c->open && c->graph.types[source].kind == TYPE_PARAMETER && obj.kind == TYPE_DEFERRED &&
        c->graph.types[obj.base].kind == TYPE_ARRAY && ((constraint.kind == TYPE_LITERAL && constraint.base == TYPE_NUMBER) ||
        (constraint.conditional && constraint.aliasCount == 4 && constraint.aliasTypeArguments[3] == TYPE_NEVER &&
         constraint.aliasTypeArguments[2] == TYPE_NUMBER)))
      return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = source, .parameter = subscript});
    if (c->open && key == TYPE_NUMBER && obj.kind == TYPE_DEFERRED && c->graph.types[obj.base].kind == TYPE_ARRAY)
      return c->graph.types[obj.base].base;
    if (c->open && key == TYPE_NUMBER && obj.kind == TYPE_DEFERRED && obj.parameter &&
        c->graph.types[obj.parameter].kind == TYPE_ALIAS && obj.aliasCount == 1 &&
        c->graph.types[bound(c, obj.aliasTypeArguments[0])].kind == TYPE_ARRAY) {
      TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
      args[0] = source;
      args[1] = subscript;
      return deferred(c, i, args, 2);
    }
    if (c->open && obj.intersection && constraint.kind == TYPE_LITERAL && constraint.base == TYPE_STRING) {
      for (uint32_t k = 0; k < obj.aliasCount; k++) {
        TypeId part = bound(c, obj.aliasTypeArguments[k]);
        Property *p = member(c->graph.types[part], constraint.literal);
        if (p && !p->owner)
          return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = source, .parameter = subscript});
      }
    }
    if (obj.kind == TYPE_TUPLE && constraint.kind == TYPE_LITERAL && constraint.base == TYPE_NUMBER &&
        constraint.literal && strspn(constraint.literal, "0123456789") == strlen(constraint.literal)) {
      unsigned long k = strtoul(constraint.literal, NULL, 10);
      return k < obj.count ? obj.members[k] : TYPE_POISON;
    }
    if (obj.kind == TYPE_ARRAY && constraint.kind == TYPE_LITERAL && constraint.base == TYPE_NUMBER)
      return obj.base;
    if (key == TYPE_NUMBER && obj.kind == TYPE_ARRAY)
      return obj.base;
    if (key == TYPE_NUMBER && obj.kind == TYPE_TUPLE)
      return v2_union(&c->graph, obj.members, obj.count);
    if (c->open && obj.kind == TYPE_DEFERRED && c->graph.types[obj.base].kind == TYPE_ARRAY &&
        constraint.kind == TYPE_LITERAL && constraint.base == TYPE_STRING && eq(constraint.literal, "length"))
      return TYPE_NUMBER;
    if (obj.kind == TYPE_ARRAY && c->graph.types[key].kind == TYPE_LITERAL && eq(c->graph.types[key].literal, "length"))
      return TYPE_NUMBER;
    if (obj.kind == TYPE_RECORD && constraint.kind == TYPE_UNION && !obj.base) {
      TypeId projected = indexed_properties(c, obj, key);
      if (projected == TYPE_POISON || subscript == key)
        return projected;
      return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = t,
          .parameter = subscript, .default_type = projected});
    }
    if (obj.kind == TYPE_RECORD && c->graph.types[key].kind == TYPE_LITERAL) {
      Property *p = member(obj, c->graph.types[key].literal);
      if (!p && source == c->self && obj.heritage && node(c, receiver).kind == KThisType)
        p = member(c->graph.types[obj.heritage], c->graph.types[key].literal);
      if (!p && obj.base && (constraint.base == TYPE_STRING || constraint.base == TYPE_NUMBER))
        return obj.base;
      if (!p && obj.literal && !obj.parameter_count && constraint.base == TYPE_STRING && (t == c->self || !obj.properties)) {
        Binding *binding = find(c->types, obj.literal);
        if (binding && binding->type == t && ((!binding->declaration && t != c->self) || (binding->declaration &&
            node(c, node(c, binding->declaration - 1).parent).kind == KInterfaceDeclaration))) {
          TypeId result = v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = t, .parameter = key});
          if (result == TYPE_POISON)
            return result;
          PendingConstraint *use = NEW(c->graph.arena, PendingConstraint);
          *use = (PendingConstraint){result, key, i, c->projections};
          c->projections = use;
          return result;
        }
      }
      if (!p && obj.incomplete && obj.literal && !obj.parameter_count) {
        Binding *binding = find(c->types, obj.literal);
        if (!binding || binding->type != t || !binding->declaration)
          return TYPE_POISON;
        uint32_t cls = node(c, binding->declaration - 1).parent;
        if (node(c, cls).kind != KClassDeclaration)
          return TYPE_POISON;
        for (uint32_t k = 0; k < node(c, cls).child_count; k++) {
          uint32_t method = child(c, cls, k);
          if (node(c, method).kind != KMethodDeclaration || node(c, method).child_count < 3)
            continue;
          uint32_t name = child(c, method, node(c, child(c, method, 0)).kind == KAsyncKeyword);
          if (node(c, name).kind != KIdentifier || !eq(text(c, name), constraint.literal))
            continue;
          Checker local = *c;
          local.self = t;
          local.functions = NULL;
          if (!declare_function(&local, method, 0) || !local.signatures[method]->result)
            return TYPE_POISON;
          c->graph = local.graph;
          return local.functions->type;
        }
      }
      return p && !p->owner ? p->type : TYPE_POISON;
    }
    if (c->open && source != TYPE_POISON && node(c, child(c, i, 0)).kind == KIndexedAccessType &&
        constraint.kind == TYPE_LITERAL && constraint.base == TYPE_STRING) {
      for (uint32_t arm = i; node(c, arm).parent != V2_NONE; arm = node(c, arm).parent) {
        uint32_t test = node(c, arm).parent;
        if (node(c, test).kind != KConditionalType || child(c, test, 2) != arm ||
            !eq(text(c, child(c, test, 0)), text(c, child(c, i, 0))) ||
            (node(c, child(c, test, 1)).kind != KTypeLiteral && node(c, child(c, test, 1)).kind != KTypeReference))
          continue;
        TypeId shape = annotation(c, child(c, test, 1));
        Property *field = member(c->graph.types[shape], constraint.literal);
        if (field)
          return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = source,
              .parameter = subscript, .default_type = field->type});
      }
    }
    if (!c->open && key == TYPE_NUMBER && obj.kind == TYPE_DEFERRED && obj.parameter) {
      TypeId element = projection_domain(c, source, key, 0);
      if (element != TYPE_POISON)
        return element;
    }
    if (c->open && (obj.kind == TYPE_UNION || obj.kind == TYPE_APPLICATION || obj.kind == TYPE_INDEXED || obj.intersection ||
        (obj.kind == TYPE_DEFERRED && obj.parameter && (key == TYPE_NUMBER || c->graph.types[source].kind == TYPE_PARAMETER)) ||
        (obj.kind == TYPE_DEFERRED && obj.literal && eq(obj.literal, "NonNullable")) ||
        (obj.kind == TYPE_UNKNOWN && c->graph.types[source].inferred)) &&
        (key == TYPE_NUMBER || (constraint.kind == TYPE_LITERAL && constraint.base == TYPE_STRING))) {
      TypeId domain = projection_domain(c, source, key, 0);
      TypeId result = v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = source, .parameter = subscript,
          .default_type = domain == TYPE_POISON ? 0 : domain});
      if (domain == TYPE_POISON && result != TYPE_POISON) {
        PendingConstraint *use = NEW(c->graph.arena, PendingConstraint);
        *use = (PendingConstraint){result, key, i, c->projections};
        c->projections = use;
      }
      return result;
    }
    if (obj.kind != TYPE_RECORD || !obj.base || v2_relate(&c->graph, key, keys(c)) != REL_TRUE)
      return TYPE_POISON;
    return obj.base;
  }
  case KConstructorType: {
    TypeId fn = function_type(c, i);
    if (fn == TYPE_POISON || c->graph.types[fn].signature->generic)
      return TYPE_POISON;
    c->graph.types[fn].kind = TYPE_CLASS;
    return fn;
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
    if (n.child_count == 2) {
      uint32_t a = child(c, i, 0), b = child(c, i, 1);
      if ((node(c, a).kind == KTypeLiteral && !node(c, a).child_count && node(c, b).kind == KStringKeyword) ||
          (node(c, b).kind == KTypeLiteral && !node(c, b).child_count && node(c, a).kind == KStringKeyword))
        return TYPE_STRING;
    }
    if (!c->open && n.child_count == 2 && node(c, child(c, i, 1)).kind == KTypeReference &&
        node(c, child(c, i, 1)).child_count == 2 && eq(text(c, child(c, child(c, i, 1), 0)), "ThisType") &&
        !find(c->types, "ThisType") && global(c, "ThisType", SYM_TYPE)) {
      c->open++;
      TypeId result = open_type(c, i);
      c->open--;
      return result;
    }
    if (c->open) {
      TypeId t = open_type(c, i);
      if (t == TYPE_POISON)
        return t;
      for (uint32_t k = 0; k < n.child_count; k++)
        if (c->graph.types[t].aliasTypeArguments[k] != keys(c))
          return t;
      return keys(c);
    }
    if (n.child_count < 2)
      return TYPE_POISON;
    TypeId a = annotation(c, child(c, i, 0)), b = annotation(c, child(c, i, 1));
    if (n.child_count == 2 && b == TYPE_STRING && c->graph.types[a].literal && eq(c->graph.types[a].literal, "keyof")) {
      c->open++;
      TypeId result = open_type(c, i);
      c->open--;
      if (result != TYPE_POISON)
        c->graph.types[result].base = TYPE_STRING;
      return result;
    }
    if (n.child_count == 2 && c->graph.types[a].kind == TYPE_DEFERRED && c->graph.types[a].parameter &&
        c->graph.types[b].kind == TYPE_RECORD && !c->graph.types[b].signature) {
      TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
      args[0] = a;
      args[1] = b;
      return v2_type(&c->graph, (V2Type){.kind = TYPE_DEFERRED, .aliasSymbol = i, .intersection = true,
                                        .aliasTypeArguments = args, .aliasCount = 2});
    }
    if (n.child_count == 2 && c->graph.types[a].kind == TYPE_PARAMETER &&
        (c->graph.types[b].kind == TYPE_PARAMETER || c->graph.types[b].kind == TYPE_APPLICATION ||
         (c->graph.types[b].kind == TYPE_DEFERRED && node(c, child(c, i, 1)).kind == KMappedType) ||
         (c->graph.types[b].kind == TYPE_RECORD && c->graph.types[b].literal &&
          node(c, child(c, i, 1)).kind == KTypeReference))) {
      TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
      args[0] = a;
      args[1] = b;
      return v2_type(&c->graph, (V2Type){.kind = TYPE_DEFERRED, .aliasSymbol = i, .intersection = true,
                                        .aliasTypeArguments = args, .aliasCount = 2});
    }
    if (n.child_count == 2 && a == TYPE_STRING && node(c, child(c, i, 1)).kind == KTypeLiteral && !node(c, child(c, i, 1)).child_count)
      return TYPE_STRING;
    if (n.child_count == 2 && c->graph.types[a].kind == TYPE_COLLECTION && eq(c->graph.types[a].literal, "IteratorObject") &&
        c->graph.types[b].kind == TYPE_RECORD && !c->graph.types[b].base && !c->graph.types[b].signature) {
      V2Type extended = c->graph.types[b], iterator = c->graph.types[a];
      for (Property *p = extended.properties; p; p = p->next) {
        Signature *fn = c->graph.types[p->type].signature;
        if ((!eq(p->name, "next") && !eq(p->name, "return")) || !fn || fn->generic || fn->count || fn->overload)
          return TYPE_POISON;
        V2Type result = c->graph.types[fn->result];
        if (result.kind != TYPE_COLLECTION || !eq(result.literal, "IteratorResult") ||
            result.members[0] != iterator.members[0] || result.members[1] != iterator.members[1])
          return TYPE_POISON;
      }
      extended.base = a;
      return v2_type(&c->graph, extended);
    }
    if (n.child_count == 2 && c->graph.types[a].kind == TYPE_LIB && c->graph.types[b].kind == TYPE_RECORD &&
        !c->graph.types[b].base && !c->graph.types[b].signature) {
      V2Type extended = c->graph.types[b];
      for (Property *p = extended.properties; p; p = p->next)
        if (!p->optional || lib_member(c, c->graph.types[a].literal, p->name))
          return TYPE_POISON;
      extended.base = a;
      return v2_type(&c->graph, extended);
    }
    if (n.child_count == 2 && c->graph.types[bound(c, a)].kind == TYPE_FUNCTION && c->graph.types[b].kind == TYPE_RECORD &&
        !c->graph.types[b].signature && !c->graph.types[b].base) {
      V2Type callable = c->graph.types[b];
      callable.signature = c->graph.types[bound(c, a)].signature;
      return v2_type(&c->graph, callable);
    }
    if (c->graph.types[a].kind == TYPE_APPLICATION && c->graph.types[b].kind == TYPE_RECORD)
      a = concrete_record(c, a, 0);
    TypeId merged = combine_records(c, a, b, false);
    for (uint32_t k = 2; k < n.child_count && merged != TYPE_POISON; k++)
      merged = combine_records(c, merged, annotation(c, child(c, i, k)), false);
    return merged;
  }
  case KTemplateLiteralType: {
    bool generic = c->open || (n.child_count >= 2 && node(c, child(c, i, 1)).child_count == 2 &&
        node(c, child(c, child(c, i, 1), 0)).kind == KStringKeyword);
    for (uint32_t j = 1; !generic && j < n.child_count; j++) {
      uint32_t span = child(c, i, j);
      if (!node(c, span).child_count)
        return TYPE_POISON;
      Binding *b = find(c->types, text(c, child(c, span, 0)));
      generic = b && c->graph.types[b->type].kind == TYPE_PARAMETER;
    }
    if (!generic || n.child_count < 2)
      return template_type(c, i);
    TypeId *parts = alloc_zero(c->graph.arena, (n.child_count - 1) * sizeof *parts);
    for (uint32_t k = 1; k < n.child_count; k++) {
      uint32_t span = child(c, i, k);
      if (node(c, span).kind != KTemplateLiteralTypeSpan || node(c, span).child_count != 2)
        return TYPE_POISON;
      TypeId part = parts[k - 1] = annotation(c, child(c, span, 0));
      if (c->inferring && c->graph.types[part].inferred && c->graph.types[part].base == TYPE_UNKNOWN)
        c->graph.types[part].base = TYPE_STRING;
      TypeId primitive = widen(c, bound(c, part));
      if (c->graph.types[primitive].kind == TYPE_INDEXED && c->graph.types[primitive].default_type)
        primitive = c->graph.types[primitive].default_type;
      V2Type reference = c->graph.types[primitive];
      if (reference.kind == TYPE_DEFERRED && !reference.base && (reference.conditional ||
          (reference.parameter && c->graph.types[reference.parameter].kind == TYPE_ALIAS))) {
        TypeId allowed[] = {TYPE_STRING, TYPE_NUMBER, TYPE_BIGINT, TYPE_BOOLEAN, TYPE_NULL, TYPE_UNDEFINED};
        postpone_constraint(c, span, primitive, v2_union(&c->graph, allowed, 6));
        continue;
      }
      if (c->graph.types[primitive].kind == TYPE_DEFERRED && c->graph.types[primitive].base)
        primitive = c->graph.types[primitive].base;
      if (c->graph.types[primitive].kind == TYPE_UNION &&
          v2_relate(&c->graph, primitive, v2_union(&c->graph, (TypeId[]){TYPE_STRING, TYPE_NUMBER, TYPE_BIGINT}, 3)) == REL_TRUE)
        continue;
      if (primitive != TYPE_STRING && primitive != TYPE_NUMBER && primitive != TYPE_BIGINT &&
          primitive != TYPE_BOOLEAN && primitive != TYPE_NULL && primitive != TYPE_UNDEFINED)
        return TYPE_POISON;
    }
    TypeId result = deferred(c, i, parts, n.child_count - 1);
    if (result != TYPE_POISON) {
      c->graph.types[result].base = TYPE_STRING;
      c->graph.types[result].literal = text(c, i);
    }
    return result;
  }
  case KLiteralType: {
    if (n.child_count == 1 && node(c, child(c, i, 0)).kind == KPrefixUnaryExpression) {
      uint32_t unary = child(c, i, 0);
      if (node(c, unary).child_count == 1 && *text(c, unary) == '-') {
        uint32_t value = child(c, unary, 0);
        uint16_t kind = node(c, value).kind;
        if (kind == KNumericLiteral || kind == KBigIntLiteral)
          return v2_type(&c->graph, (V2Type){.kind = TYPE_LITERAL, .literal = format(c->graph.arena, "-%s", text(c, value)),
              .base = kind == KNumericLiteral ? TYPE_NUMBER : TYPE_BIGINT});
      }
    }
    if (n.child_count == 1 && node(c, child(c, i, 0)).kind == KBigIntLiteral)
      return v2_type(&c->graph, (V2Type){.kind = TYPE_LITERAL, .literal = text(c, child(c, i, 0)), .base = TYPE_BIGINT});
    if (n.child_count == 1 && node(c, child(c, i, 0)).kind == KNumericLiteral)
      return v2_type(&c->graph, (V2Type){.kind = TYPE_LITERAL, .literal = text(c, child(c, i, 0)), .base = TYPE_NUMBER});
    if (n.child_count == 1 && (node(c, child(c, i, 0)).kind == KTrueKeyword ||
                               node(c, child(c, i, 0)).kind == KFalseKeyword))
      return v2_type(&c->graph, (V2Type){.kind = TYPE_LITERAL, .literal = text(c, child(c, i, 0)), .base = TYPE_BOOLEAN});
    if (n.child_count == 1 && node(c, child(c, i, 0)).kind == KNullKeyword)
      return TYPE_NULL;
    if (n.child_count != 1 || (node(c, child(c, i, 0)).kind != KStringLiteral &&
        node(c, child(c, i, 0)).kind != KNoSubstitutionTemplateLiteral))
      return TYPE_POISON;
    const char *value = slice(c, child(c, i, 0), 1, 1);
    return value ? string_type(c, TYPE_LITERAL, value) : TYPE_POISON;
  }
  case KTypeReference: {
    if (!n.child_count)
      return TYPE_POISON;
    uint32_t id = child(c, i, 0);
    const char *ref = text(c, id);
    Binding qualified = {0}, *resolved = NULL;
    if (node(c, id).kind == KQualifiedName && node(c, id).child_count == 2) {
      if (n.child_count == 1 && eq(text(c, child(c, id, 0)), "Intl") && !find(c->types, "Intl") &&
          (eq(ref, "Intl.Segmenter") || eq(ref, "Intl.LocalesArgument")) && active_library(c, "es2022.intl"))
        return v2_type(&c->graph, (V2Type){.kind = TYPE_LIB, .literal = ref});
      if (n.child_count == 1 && eq(text(c, child(c, id, 0)), "Intl") && !find(c->types, "Intl") &&
          eq(text(c, child(c, id, 1)), "NumberFormatOptions") && global(c, "Intl", SYM_VALUE))
        return v2_type(&c->graph, (V2Type){.kind = TYPE_LIB, .literal = "Intl.NumberFormatOptions"});
      if (n.child_count == 2 && eq(text(c, child(c, id, 0)), "globalThis") && !find(c->types, "globalThis") &&
          eq(text(c, child(c, id, 1)), "AsyncIterable") && global(c, "AsyncIterable", SYM_TYPE)) {
        TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
        args[0] = annotation(c, child(c, i, 1));
        args[1] = TYPE_ANY;
        return args[0] == TYPE_POISON ? TYPE_POISON : v2_type(&c->graph, (V2Type){.kind = TYPE_COLLECTION,
            .literal = "AsyncIterable", .members = args, .count = 2});
      }
      Binding *ns = find(c->types, text(c, child(c, id, 0)));
      while (ns && c->graph.types[ns->type].kind == TYPE_PARAMETER)
        ns = find(ns->next, ns->name);
      Binding global_ns = {0};
      if (!ns && c->spellings) {
        for (size_t j = 0; j < c->project->count; j++) {
          V2Exports *m = &c->modules[j];
          if (m->global_name && (j == c->index || m->state == V2_CHECKED) &&
              eq(m->global_name, text(c, child(c, id, 0)))) {
            if (ns)
              return TYPE_POISON;
            global_ns.namespace_entries = m->entries;
            ns = &global_ns;
          }
        }
      }
      if (!ns)
        return TYPE_POISON;
      use_binding(c, ns);
      if (c->graph.types[ns->type].kind == TYPE_ENUM && n.child_count == 1) {
        Binding *value = find(c->values, text(c, child(c, id, 0)));
        if (value && member(c->graph.types[value->type], text(c, child(c, id, 1))))
          return member(c->graph.types[value->type], text(c, child(c, id, 1)))->type;
      }
      for (V2Entry *e = ns->namespace_entries; e; e = e->next)
        if (e->type && eq(e->name, text(c, child(c, id, 1)))) {
          qualified.type = e->type;
          resolved = &qualified;
          break;
        }
      if (!resolved)
        return TYPE_POISON;
    } else if (node(c, id).kind == KIdentifier) {
      resolved = find(c->types, ref);
      use_binding(c, resolved);
      if (resolved && resolved->query)
        return TYPE_POISON;
      if (resolved && resolved->namespace_entries && !c->graph.types[resolved->type].parameters)
        return TYPE_POISON;
    } else
      return TYPE_POISON;
    if (resolved && c->graph.types[resolved->type].kind == TYPE_RECORD && c->graph.types[resolved->type].parameter_count) {
      if (n.child_count > 1 + c->graph.types[resolved->type].parameter_count)
        return TYPE_POISON;
      V2Type target = c->graph.types[resolved->type];
      if (n.child_count <= target.parameter_count &&
          c->graph.types[target.parameters[n.child_count - 1]].incomplete &&
          !resolve_defaults(c, resolved->type, n.child_count - 1))
        return TYPE_POISON;
      return instantiate_record(c, resolved->type, i, NULL);
    }
    if (resolved && c->graph.types[resolved->type].kind == TYPE_ALIAS)
      return alias_reference(c, i, resolved->type);
    if (resolved && n.child_count == 1) {
      V2TypeKind kind = c->graph.types[resolved->type].kind;
      return kind < TYPE_LITERAL ? kind : resolved->type;
    }
    if (!resolved && global(c, ref, SYM_TYPE)) {
      if (n.child_count == 1 && (eq(ref, "BigInt64Array") || eq(ref, "BigUint64Array")))
        return library_type(c, ref);
      if (n.child_count == 1 && (eq(ref, "String") || eq(ref, "Number") || eq(ref, "Boolean") || eq(ref, "Symbol")))
        return library_type(c, ref);
      if (n.child_count == 1 && (eq(ref, "Disposable") || eq(ref, "AsyncDisposable"))) {
        bool async = eq(ref, "AsyncDisposable");
        TypeId result = async ? promise(c, TYPE_VOID) : TYPE_VOID;
        if (result == TYPE_POISON)
          return TYPE_POISON;
        Property *property = NEW(c->graph.arena, Property);
        *property = (Property){async ? "[Symbol.asyncDispose]" : "[Symbol.dispose]", library_function(c, result, 0, NULL)};
        return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = property, .literal = ref});
      }
      if (n.child_count == 1 && eq(ref, "TemplateStringsArray")) {
        TypeId id = array_of(c, TYPE_STRING);
        if (id != TYPE_POISON) {
          c->graph.types[id].readonly = true;
          c->graph.types[id].literal = ref;
        }
        return id;
      }
      if (n.child_count == 1 && eq(ref, "WeakKey"))
        return pair(c, TYPE_OBJECT, TYPE_SYMBOL);
      if (n.child_count == 1 && eq(ref, "ArrayBufferLike"))
        return library_type(c, ref);
      if (n.child_count == 2 && eq(ref, "Required")) {
        TypeId source = annotation(c, child(c, i, 1));
        if (!(c->graph.types[source].kind == TYPE_DEFERRED && c->graph.types[source].literal &&
              eq(c->graph.types[source].literal, "Pick")) && c->graph.types[source].kind != TYPE_PARAMETER)
          return TYPE_POISON;
        TypeId *args = NEW(c->graph.arena, TypeId);
        *args = source;
        TypeId result = deferred(c, i, args, 1);
        if (result != TYPE_POISON)
          c->graph.types[result].literal = ref;
        return result;
      }
      if (n.child_count == 2 && eq(ref, "NoInfer"))
        return annotation(c, child(c, i, 1));
      if (n.child_count == 2 && eq(ref, "Readonly") &&
          (c->open || node(c, child(c, i, 1)).kind == KUnknownKeyword || node(c, child(c, i, 1)).kind == KTypeLiteral ||
           node(c, child(c, i, 1)).kind == KTypeQuery ||
           (node(c, child(c, i, 1)).kind == KTypeReference && node(c, child(c, i, 1)).child_count == 3 &&
            eq(text(c, child(c, child(c, i, 1), 0)), "Record")))) {
        TypeId *arg = NEW(c->graph.arena, TypeId);
        *arg = annotation(c, child(c, i, 1));
        TypeId result = deferred(c, i, arg, 1);
        if (result != TYPE_POISON)
          c->graph.types[result].literal = ref;
        return result;
      }
      if (n.child_count == 3 && eq(ref, "IteratorResult")) {
        TypeId *items = alloc_zero(c->graph.arena, 2 * sizeof *items);
        items[0] = annotation(c, child(c, i, 1));
        items[1] = annotation(c, child(c, i, 2));
        if (items[0] == TYPE_POISON || items[1] == TYPE_POISON)
          return TYPE_POISON;
        return v2_type(&c->graph, (V2Type){.kind = TYPE_COLLECTION, .literal = ref, .members = items, .count = 2});
      }
      if ((n.child_count == 2 || n.child_count == 3 ||
           (n.child_count == 4 && (eq(ref, "Iterator") || eq(ref, "Iterable")) && node(c, child(c, i, 3)).kind == KUndefinedKeyword)) &&
          (eq(ref, "Iterator") || eq(ref, "IteratorObject") || eq(ref, "Iterable") || eq(ref, "IterableIterator") || eq(ref, "AsyncIterable") || eq(ref, "AsyncIterableIterator"))) {
        TypeId *items = alloc_zero(c->graph.arena, 2 * sizeof *items);
        items[0] = annotation(c, child(c, i, 1));
        items[1] = n.child_count >= 3 ? annotation(c, child(c, i, 2)) : TYPE_ANY;
        if (items[0] == TYPE_POISON || items[1] == TYPE_POISON)
          return TYPE_POISON;
        return v2_type(&c->graph, (V2Type){.kind = TYPE_COLLECTION, .literal = ref, .members = items, .count = 2});
      }
      if (n.child_count == 2 && eq(ref, "ProxyHandler"))
        return proxy_handler(c, annotation(c, child(c, i, 1)));
      if (n.child_count == 1 && eq(ref, "Object"))
        return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .literal = ref});
      if (n.child_count == 4 && eq(ref, "Generator") && node(c, child(c, i, 3)).kind == KUndefinedKeyword) {
        TypeId *items = alloc_zero(c->graph.arena, 3 * sizeof *items);
        for (uint32_t k = 0; k < 3; k++) {
          items[k] = annotation(c, child(c, i, k + 1));
          if (items[k] == TYPE_POISON)
            return TYPE_POISON;
        }
        return v2_type(&c->graph, (V2Type){.kind = TYPE_COLLECTION, .literal = ref, .members = items, .count = 3});
      }
      if (n.child_count <= 2 && eq(ref, "Generator")) {
        TypeId *items = alloc_zero(c->graph.arena, 2 * sizeof *items);
        items[0] = n.child_count == 1 ? TYPE_UNKNOWN : annotation(c, child(c, i, 1));
        if (items[0] == TYPE_POISON)
          return TYPE_POISON;
        items[1] = TYPE_ANY;
        return v2_type(&c->graph, (V2Type){.kind = TYPE_COLLECTION, .literal = ref, .members = items, .count = 2});
      }
      if (n.child_count == 3 && eq(ref, "FlatArray") && global(c, ref, SYM_TYPE)) {
        TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
        args[0] = annotation(c, child(c, i, 1));
        args[1] = annotation(c, child(c, i, 2));
        if (c->graph.types[args[0]].kind != TYPE_ARRAY || bound(c, args[1]) != TYPE_NUMBER)
          return TYPE_POISON;
        TypeId result = deferred(c, i, args, 2);
        if (result != TYPE_POISON)
          c->graph.types[result].literal = ref;
        return result;
      }
      if (n.child_count == 1 && eq(ref, "PropertyKey"))
        return keys(c);
      if ((n.child_count == 3 && (eq(ref, "Map") || eq(ref, "ReadonlyMap") || eq(ref, "WeakMap") ||
          eq(ref, "Generator") || eq(ref, "AsyncGenerator"))) ||
          (n.child_count == 2 && (eq(ref, "Set") || eq(ref, "ReadonlySet") || eq(ref, "WeakSet")))) {
        TypeId *items = alloc_zero(c->graph.arena, (n.child_count - 1) * sizeof *items);
        for (uint32_t j = 1; j < n.child_count; j++) {
          items[j - 1] = annotation(c, child(c, i, j));
          if (items[j - 1] == TYPE_POISON)
            return TYPE_POISON;
        }
        bool ro = !strncmp(ref, "Readonly", 8);
        if (!strncmp(ref, "Weak", 4) && items[0] != TYPE_ANY && bound(c, items[0]) != pair(c, TYPE_OBJECT, TYPE_SYMBOL) && bound(c, items[0]) != TYPE_OBJECT &&
            c->graph.types[bound(c, items[0])].kind != TYPE_RECORD &&
            c->graph.types[bound(c, items[0])].kind != TYPE_ARRAY &&
            !(c->graph.types[bound(c, items[0])].kind == TYPE_APPLICATION &&
              c->graph.types[c->graph.types[bound(c, items[0])].base].kind == TYPE_RECORD))
          return TYPE_POISON;
        return v2_type(&c->graph, (V2Type){.kind = TYPE_COLLECTION, .literal = ro ? ref + 8 : ref,
            .members = items, .count = n.child_count - 1, .readonly = ro});
      }
      if (n.child_count == 2 && numeric_array(ref)) {
        TypeId buffer = annotation(c, child(c, i, 1));
        return c->graph.types[buffer].kind == TYPE_LIB && eq(c->graph.types[buffer].literal, "ArrayBuffer") ?
            library_type(c, ref) : TYPE_POISON;
      }
      if (n.child_count == 2 && eq(ref, "ThisType")) {
        TypeId parameter = annotation(c, child(c, i, 1));
        return parameter == TYPE_POISON ? TYPE_POISON :
            v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .literal = "ThisType", .parameter = parameter});
      }
      if (n.child_count == 2 && eq(ref, "Parameters")) {
        TypeId source = expand_alias(c, bound(c, annotation(c, child(c, i, 1))));
        if (unrestricted_union(c, source))
          return array_of(c, TYPE_ANY);
        Signature *sig = c->graph.types[source].signature;
        if (sig && !sig->rest && !sig->generic && !sig->overload && !sig->parameter)
          return v2_type(&c->graph, (V2Type){.kind = TYPE_TUPLE, .members = sig->parameters, .count = sig->count,
              .optional_count = sig->count - sig->required});
        if (!sig || sig->count != 1 || !sig->rest)
          return TYPE_POISON;
        V2Type rest = c->graph.types[sig->parameters[0]];
        if (rest.kind == TYPE_TUPLE || rest.conditional)
          return sig->parameters[0];
        if (rest.kind != TYPE_ARRAY)
          return TYPE_POISON;
        return array_of(c, rest.base);
      }
      if (n.child_count == 2 && eq(ref, "InstanceType")) {
        uint32_t query = child(c, i, 1);
        if (node(c, query).kind == KTypeQuery && node(c, query).child_count == 1) {
          uint32_t id = child(c, query, 0);
          if (node(c, id).kind == KIdentifier && numeric_array(text(c, id)) && builtin(c, id, text(c, id)))
            return library_type(c, text(c, id));
        }
        TypeId arg = annotation(c, child(c, i, 1));
        V2Type constructor = c->graph.types[bound(c, arg)];
        bool open_index = c->open && constructor.kind == TYPE_INDEXED && constructor.default_type == TYPE_ANY;
        if (!open_index && (constructor.kind != TYPE_CLASS || !constructor.signature || !constructor.signature->result))
          return TYPE_POISON;
        if (!open_index && arg == bound(c, arg))
          return constructor.signature->result;
        TypeId *operand = NEW(c->graph.arena, TypeId);
        *operand = arg;
        TypeId result = deferred(c, i, operand, 1);
        if (result != TYPE_POISON)
          c->graph.types[result].literal = ref;
        return result;
      }
      if (n.child_count == 2 && eq(ref, "ReturnType")) {
        TypeId source = bound(c, annotation(c, child(c, i, 1)));
        if (c->open && c->graph.types[source].kind == TYPE_DEFERRED && c->graph.types[source].parameter)
          source = expand_alias(c, source);
        if (unrestricted_union(c, source))
          return TYPE_ANY;
        if (c->open && c->graph.types[source].kind == TYPE_INDEXED) {
          uint32_t parent = node(c, i).parent;
          if (parent != V2_NONE && node(c, parent).kind == KConditionalType && child(c, parent, 2) == i &&
              eq(text(c, child(c, parent, 0)), text(c, child(c, i, 1))) &&
              node(c, child(c, parent, 1)).kind == KFunctionType) {
            TypeId *arg = NEW(c->graph.arena, TypeId);
            *arg = source;
            TypeId result = deferred(c, i, arg, 1);
            if (result != TYPE_POISON)
              c->graph.types[result].literal = "ReturnType";
            return result;
          }
        }
        Signature *sig = c->graph.types[source].signature;
        if (!sig || sig->generic || sig->parameter || !sig->result)
          return TYPE_POISON;
        return sig->overload && sig->implementation ? sig->overload->result : sig->result;
      }
      bool casing = eq(ref, "Lowercase") || eq(ref, "Uppercase") || eq(ref, "Capitalize") || eq(ref, "Uncapitalize");
      if (n.child_count == 2 && ((c->open && eq(ref, "NonNullable")) || casing || eq(ref, "Awaited"))) {
        TypeId source = annotation(c, child(c, i, 1));
        V2Type shape = c->graph.types[source];
        if (shape.kind == TYPE_PARAMETER || shape.kind == TYPE_INDEXED || shape.kind == TYPE_DEFERRED) {
          V2Type domain = c->graph.types[bound(c, source)];
          if (casing && domain.kind != TYPE_STRING && !domain.intersection &&
              !(domain.kind == TYPE_DEFERRED && domain.base == TYPE_STRING)) {
            if (domain.kind != TYPE_DEFERRED || !domain.parameter || c->graph.types[domain.parameter].kind != TYPE_ALIAS ||
                c->graph.types[domain.parameter].base)
              return TYPE_POISON;
            postpone_constraint(c, i, bound(c, source), TYPE_STRING);
          }
          TypeId *args = NEW(c->graph.arena, TypeId);
          *args = source;
          TypeId result = deferred(c, i, args, 1);
          if (result != TYPE_POISON) {
            c->graph.types[result].literal = ref;
            if (casing)
              c->graph.types[result].base = TYPE_STRING;
          }
          return result;
        }
        if (eq(ref, "Awaited"))
          return awaited(c, source);
      }
      if (n.child_count == 2 && eq(ref, "NonNullable")) {
        TypeId source = annotation(c, child(c, i, 1));
        return source == TYPE_UNKNOWN || c->graph.types[source].kind == TYPE_PARAMETER ? TYPE_POISON :
            without(c, without(c, source, TYPE_UNDEFINED), TYPE_NULL);
      }
      if (n.child_count == 2 && eq(ref, "Partial")) {
        TypeId source = annotation(c, child(c, i, 1));
        V2Type record = c->graph.types[source];
        if (record.kind == TYPE_RECORD && record.base && record.parameter && !record.properties) {
          record.base = pair(c, record.base, TYPE_UNDEFINED);
          return record.base == TYPE_POISON ? TYPE_POISON : v2_type(&c->graph, record);
        }
        if (record.kind == TYPE_PARAMETER || (record.kind == TYPE_DEFERRED && (c->open || record.parameter))) {
          TypeId *arg = NEW(c->graph.arena, TypeId);
          *arg = source;
          TypeId result = deferred(c, i, arg, 1);
          if (result != TYPE_POISON) {
            c->graph.types[result].literal = ref;
            V2Type domain = c->graph.types[bound(c, source)];
            if (domain.kind == TYPE_ARRAY) {
              TypeId seq = array_of(c, pair(c, domain.base, TYPE_UNDEFINED));
              if (seq == TYPE_POISON)
                return TYPE_POISON;
              c->graph.types[result].base = seq;
            }
          }
          return result;
        }
        if (record.kind == TYPE_APPLICATION && record.count && c->open) {
          TypeMapper *map = alloc_zero(c->graph.arena, record.count * sizeof *map);
          for (uint32_t k = 0; k < record.count; k++)
            map[k] = (TypeMapper){c->graph.types[record.base].parameters[k], record.members[k], k ? map + k - 1 : NULL};
          source = v2_instantiate(&c->graph, record.base, map[record.count - 1]);
          record = c->graph.types[source];
        }
        if (record.kind != TYPE_RECORD || record.base || record.signature)
          return TYPE_POISON;
        Property *head = NULL;
        for (Property *p = record.properties; p; p = p->next) {
          if (p->owner)
            return TYPE_POISON;
          Property *copy = NEW(c->graph.arena, Property);
          *copy = *p;
          copy->type = pair(c, p->type, TYPE_UNDEFINED);
          if (copy->type == TYPE_POISON)
            return TYPE_POISON;
          copy->optional = true;
          copy->next = head;
          head = copy;
        }
        return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = head});
      }
      if (n.child_count == 2 && eq(ref, "ReadonlyArray")) {
        TypeId element = annotation(c, child(c, i, 1));
        return element == TYPE_POISON ? TYPE_POISON :
            v2_type(&c->graph, (V2Type){.kind = TYPE_ARRAY, .base = element, .readonly = true});
      }
      if (n.child_count == 2 && eq(ref, "ArrayLike")) {
        TypeId item = annotation(c, child(c, i, 1));
        if (item == TYPE_POISON)
          return TYPE_POISON;
        Property *length = NEW(c->graph.arena, Property);
        *length = (Property){"length", TYPE_NUMBER, NULL, false, true};
        return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .number_index = item, .readonly = true, .properties = length});
      }
      if (n.child_count == 2 && eq(ref, "Array"))
        return array_of(c, annotation(c, child(c, i, 1)));
      if (n.child_count == 2 && eq(ref, "PromiseLike")) {
        TypeId *arg = NEW(c->graph.arena, TypeId);
        *arg = annotation(c, child(c, i, 1));
        return *arg == TYPE_POISON ? TYPE_POISON : v2_type(&c->graph, (V2Type){.kind = TYPE_COLLECTION,
            .literal = ref, .members = arg, .count = 1});
      }
      if (n.child_count == 2 && eq(ref, "Promise"))
        return promise(c, annotation(c, child(c, i, 1)));
      if (n.child_count == 1 && eq(ref, "AlgorithmIdentifier")) {
        Property *p = NEW(c->graph.arena, Property);
        *p = (Property){"name", TYPE_STRING};
        TypeId algorithm = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = p});
        return pair(c, TYPE_STRING, algorithm);
      }
      if (n.child_count == 1 && eq(ref, "DOMParser"))
        return library_record(c, ref);
      if (n.child_count == 1 && eq(ref, "DOMParserSupportedType"))
        return library_strings(c, ref);
      if (n.child_count == 1 && eq(ref, "Document"))
        return dom_element(c, ref, 0);
      if (n.child_count == 1 && (eq(ref, "EventInit") || (strlen(ref) >= 5 && eq(ref + strlen(ref) - 5, "Event"))))
        return library_record(c, ref);
      if (!c->spellings && n.child_count == 1 && (eq(ref, "Window") || eq(ref, "WindowProxy") ||
          eq(ref, "DataTransfer") || eq(ref, "FormData") || eq(ref, "TouchList") || eq(ref, "StaticRange") ||
          eq(ref, "PictureInPictureWindow") || eq(ref, "SecurityPolicyViolationEventDisposition")))
        return library_type(c, ref);
      if (n.child_count == 1 && eq(ref, "DOMHighResTimeStamp"))
        return TYPE_NUMBER;
      if (n.child_count == 1 && (eq(ref, "EventTarget") || eq(ref, "Node") ||
          (strlen(ref) >= 7 && eq(ref + strlen(ref) - 7, "Element"))))
        return dom_element(c, ref, 0);
      if (n.child_count == 1 && (eq(ref, "MediaStream") || eq(ref, "MediaSource") || eq(ref, "Blob") || eq(ref, "File")))
        return library_type(c, ref);
      if (n.child_count == 1 && (binary_view(ref) || eq(ref, "DataView") || eq(ref, "SharedArrayBuffer") || codec(ref) || eq(ref, "CryptoKey") ||
          eq(ref, "Headers") || eq(ref, "URL") || eq(ref, "AbortSignal") || eq(ref, "Response") ||
          eq(ref, "CompressionStream") || eq(ref, "DecompressionStream") ||
          eq(ref, "RsaHashedImportParams") || eq(ref, "EcKeyImportParams") ||
          eq(ref, "AesKeyGenParams") || eq(ref, "HmacKeyGenParams") ||
          eq(ref, "RsaHashedKeyGenParams") || eq(ref, "EcKeyGenParams") ||
          eq(ref, "AesKeyAlgorithm") || eq(ref, "EcKeyAlgorithm") || eq(ref, "RsaHashedKeyAlgorithm") ||
          eq(ref, "RsaKeyAlgorithm") || eq(ref, "Crypto") || eq(ref, "SubtleCrypto") || eq(ref, "KeyAlgorithm") || eq(ref, "KeyUsage") ||
          eq(ref, "KeyType") || eq(ref, "KeyFormat") || eq(ref, "ErrorOptions") || eq(ref, "PropertyDescriptor") || eq(ref, "Function")))
        return library_type(c, ref);
      if (n.child_count == 1 && eq(ref, "RegExp"))
        return TYPE_REGEXP;
      if (n.child_count == 1 && (eq(ref, "Error") || eq(ref, "TypeError") || eq(ref, "RangeError")))
        return TYPE_EXCEPTION;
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
static bool implements_methods(Checker *, TypeId, TypeId);

static TypeId concrete_record(Checker *c, TypeId id, unsigned depth) {
  if (depth > 32)
    return TYPE_POISON;
  V2Type t = c->graph.types[id];
  if (t.kind == TYPE_APPLICATION && t.count && c->graph.types[t.base].parameter_count == t.count) {
    TypeMapper *map = alloc_zero(c->graph.arena, t.count * sizeof *map);
    for (uint32_t k = 0; k < t.count; k++)
      map[k] = (TypeMapper){c->graph.types[t.base].parameters[k], t.members[k], k ? &map[k - 1] : NULL};
    return v2_instantiate(&c->graph, t.base, map[t.count - 1]);
  }
  if (t.kind == TYPE_DEFERRED && t.literal && eq(t.literal, "Omit") && t.aliasCount == 2)
    return combine_records(c, concrete_record(c, t.aliasTypeArguments[0], depth + 1), t.aliasTypeArguments[1], true);
  if (t.intersection && t.aliasCount) {
    TypeId result = concrete_record(c, t.aliasTypeArguments[0], depth + 1);
    for (uint32_t j = 1; j < t.aliasCount; j++) {
      TypeId right = concrete_record(c, t.aliasTypeArguments[j], depth + 1);
      result = combine_records(c, result, right, false);
    }
    return result;
  }
  if (t.kind == TYPE_DEFERRED && t.literal && eq(t.literal, "Readonly") && t.aliasCount == 1) {
    TypeId source = concrete_record(c, t.aliasTypeArguments[0], depth + 1);
    V2Type record = c->graph.types[source];
    if (record.kind != TYPE_RECORD)
      return TYPE_POISON;
    Property *head = NULL;
    for (Property *p = record.properties; p; p = p->next) {
      Property *copy = NEW(c->graph.arena, Property);
      *copy = *p;
      copy->readonly = true;
      copy->next = head;
      head = copy;
    }
    record.properties = head;
    record.readonly = true;
    return v2_type(&c->graph, record);
  }
  return id;
}

static TypeId resolve_context(Checker *c, TypeId id) {
  for (unsigned depth = 0; depth < 32; depth++) {
    TypeId next = expand_alias(c, id);
    if (next == id)
      return concrete_record(c, id, 0);
    id = next;
  }
  return TYPE_POISON;
}

static TypeId contextual_union(Checker *c, TypeId id) {
  V2Type t = c->graph.types[id];
  if (t.kind != TYPE_UNION)
    return resolve_context(c, id);
  TypeId *parts = alloc_zero(c->graph.arena, t.count * sizeof *parts);
  bool changed = false;
  for (uint32_t k = 0; k < t.count; k++) {
    TypeId part = t.display[k];
    parts[k] = c->graph.types[part].kind == TYPE_DEFERRED ? resolve_context(c, part) : part;
    changed |= parts[k] != part;
  }
  return changed ? v2_union(&c->graph, parts, t.count) : id;
}

/* Resolve the second property of NonNullable<T[K]>[P] through the
   declared object shape. Keep the direct projection T[K] dependent. */
static TypeId nested_property(Checker *c, TypeId id) {
  V2Type t = c->graph.types[id];
  if (t.kind == TYPE_DEFERRED && t.parameter && c->graph.types[c->graph.types[t.parameter].base].kind == TYPE_INDEXED)
    t = c->graph.types[expand_alias(c, id)];
  if (t.kind != TYPE_INDEXED || t.excluded || c->graph.types[t.parameter].kind != TYPE_LITERAL)
    return TYPE_POISON;
  V2Type wrapper = c->graph.types[t.base];
  if (!wrapper.literal || !eq(wrapper.literal, "NonNullable") || wrapper.aliasCount != 1)
    return TYPE_POISON;
  V2Type field = c->graph.types[wrapper.aliasTypeArguments[0]];
  if (field.kind != TYPE_INDEXED || field.excluded || c->graph.types[field.base].kind != TYPE_PARAMETER ||
      c->graph.types[field.parameter].kind != TYPE_LITERAL)
    return TYPE_POISON;
  return indexed_bound(c, t);
}

static TypeId check_type(Checker *c, uint32_t at, TypeId got, TypeId want, bool argument) {
  if (c->jsx_factory)
    got = resolve_context(c, got);
  if (c->graph.types[got].intersection && c->graph.types[want].kind == TYPE_PARAMETER) {
    V2Type intersection = c->graph.types[got];
    for (uint32_t k = 0; k < intersection.aliasCount; k++)
      if (intersection.aliasTypeArguments[k] == want)
        return got;
  }
  V2Type requested = c->graph.types[want];
  if (requested.all_keys && requested.base == TYPE_ANY && (c->graph.types[got].kind == TYPE_ARRAY ||
      (c->graph.types[got].kind == TYPE_RECORD && !c->graph.types[got].base && !c->graph.types[got].properties &&
       !c->graph.types[got].signature && c->graph.types[got].fresh)))
    return got;
  if (requested.intersection && requested.aliasCount == 2 && c->graph.types[got].kind == TYPE_PARAMETER &&
      (requested.aliasTypeArguments[0] == got || requested.aliasTypeArguments[1] == got)) {
    V2Type a = c->graph.types[requested.aliasTypeArguments[0]], b = c->graph.types[requested.aliasTypeArguments[1]];
    if (a.kind == TYPE_PARAMETER && b.kind == TYPE_PARAMETER && c->graph.types[a.base].all_keys &&
        c->graph.types[b.base].all_keys && c->graph.types[a.base].base == TYPE_ANY && c->graph.types[b.base].base == TYPE_ANY)
      return got;
  }
  if (((requested.kind == TYPE_APPLICATION && c->graph.types[got].kind == TYPE_APPLICATION) ||
       (requested.kind == TYPE_DEFERRED && requested.parameter && got != TYPE_POISON)) &&
      satisfies_constraint(c, got, want, 0))
    return got;
  if (requested.kind == TYPE_DEFERRED && requested.parameter &&
      (c->graph.types[got].kind == TYPE_ARRAY || c->graph.types[got].kind == TYPE_UNION ||
       c->graph.types[got].kind == TYPE_APPLICATION)) {
    TypeId expanded = expand_alias(c, want);
    if (expanded != want && expanded != TYPE_POISON && accepts_argument(c, got, expanded, 0))
      return got;
  }
  if (requested.kind == TYPE_DEFERRED || requested.kind == TYPE_INDEXED) {
    TypeId property = nested_property(c, want);
    if (property != TYPE_POISON && accepts_argument(c, got, property, 0))
      return got;
  }
  if (requested.trailing_rest && c->graph.types[got].trailing_rest && accepts_argument(c, got, want, 0))
    return got;
  if (requested.kind == TYPE_INDEXED) {
    TypeId projected = concrete_projection(c, want, 0);
    if (projected != TYPE_POISON && v2_relate(&c->graph, got, projected) == REL_TRUE)
      return got;
  }
  if (requested.kind == TYPE_FUNCTION && c->graph.types[got].kind == TYPE_FUNCTION) {
    Signature *a = c->graph.types[got].signature, *b = requested.signature;
    if (a && b && a->type_count == 1 && a->count == 1 && a->parameters[0] == a->parameter &&
        a->result == a->parameter && b->count == 1 && b->required && !b->rest && !b->generic &&
        accepts_argument(c, b->parameters[0], a->constraint, 0) &&
        accepts_argument(c, b->parameters[0], b->result, 0))
      return got;
    if (a && b && !a->generic && a->count == 1 && a->parameters[0] == TYPE_ANY &&
        a->result == TYPE_ANY && b->count == 1 && !b->rest)
      return got;
    if (a && b && a->type_count == 1 && b->type_count == 1 && a->count == 1 && b->count == 1 &&
        a->parameters[0] == a->type_params[0] && b->parameters[0] == b->type_params[0] &&
        v2_relate(&c->graph, b->constraint, a->constraint) == REL_TRUE) {
      V2Type x = c->graph.types[a->result], y = c->graph.types[b->result];
      if (x.parameter && x.parameter == y.parameter && x.aliasCount == 2 && y.aliasCount == 2 &&
          x.aliasTypeArguments[0] == y.aliasTypeArguments[0] && x.aliasTypeArguments[1] == TYPE_ANY &&
          y.aliasTypeArguments[1] == b->type_params[0] && c->graph.types[c->graph.types[x.parameter].base].conditional)
        return got;
    }
  }
  if (requested.intersection && c->graph.types[got].intersection && requested.aliasCount &&
      requested.aliasCount == c->graph.types[got].aliasCount &&
      !memcmp(requested.aliasTypeArguments, c->graph.types[got].aliasTypeArguments, requested.aliasCount * sizeof(TypeId)))
    return got;
  if (requested.kind == TYPE_DEFERRED && requested.literal && eq(requested.literal, "Omit") &&
      requested.aliasCount == 2 && requested.aliasTypeArguments[0] == got && got != TYPE_POISON)
    return got;
  if (got == TYPE_ANY && want != TYPE_NEVER && want != TYPE_POISON)
    return got;
  if (c->graph.types[got].kind == TYPE_RECORD && c->graph.types[got].signature &&
      c->graph.types[got].asserted_type &&
      (v2_relate(&c->graph, c->graph.types[got].asserted_type, want) == REL_TRUE ||
       v2_relate(&c->graph, resolve_context(c, c->graph.types[got].asserted_type), resolve_context(c, want)) == REL_TRUE))
    return got;
  V2Type source_type = c->graph.types[got];
  if (requested.literal && eq(requested.literal, "Readonly") && requested.aliasCount == 1 &&
      got == requested.aliasTypeArguments[0] && source_type.trailing_rest)
    return got;
  if (requested.kind == TYPE_ARRAY && source_type.kind == TYPE_ARRAY && (!source_type.readonly || requested.readonly) &&
      c->graph.types[requested.base].kind == TYPE_DEFERRED && expand_alias(c, requested.base) == source_type.base)
    return got;
  if (requested.kind == TYPE_DEFERRED && requested.parameter && requested.aliasCount == 1 &&
      node(c, at).kind == KReturnStatement && suppressed_line(c, at) && got != TYPE_POISON &&
      got != TYPE_NEVER && got != TYPE_ANY && got != want && v2_relate(&c->graph, got, want) != REL_TRUE) {
    V2Type alias = c->graph.types[requested.parameter], branch = c->graph.types[alias.base];
    TypeId arg = requested.aliasTypeArguments[0];
    if (c->graph.types[arg].kind == TYPE_PARAMETER && alias.parameter) {
      for (unsigned k = 0; branch.conditional && k < 16; k++) {
        V2Type yes = c->graph.types[branch.aliasTypeArguments[2]], no = c->graph.types[branch.aliasTypeArguments[3]];
        if (branch.aliasTypeArguments[0] == alias.parameter) {
          bool recursive = yes.literal && eq(yes.literal, "mutable projection") && yes.aliasCount == 2 &&
              c->graph.types[yes.aliasTypeArguments[1]].parameter == requested.parameter;
          if ((recursive && (got == TYPE_UNDEFINED || (source_type.kind == TYPE_DEFERRED && source_type.parameter &&
              c->graph.types[c->graph.types[source_type.parameter].base].conditional))) ||
              (source_type.kind == TYPE_ARRAY && no.kind == TYPE_TUPLE && !no.count) ||
              (source_type.kind == TYPE_RECORD && !source_type.properties && yes.kind == TYPE_DEFERRED &&
               yes.parameter && yes.aliasCount == 1 && c->graph.types[yes.aliasTypeArguments[0]].parameter &&
               c->graph.types[c->graph.types[c->graph.types[yes.aliasTypeArguments[0]].parameter].base].conditional))
            return diagnostic(c, at, 2322, "The return value is incompatible with the unresolved conditional type.");
        }
        branch = no;
      }
    }
    if (branch.intersection && branch.aliasCount == 2 && source_type.kind == TYPE_RECORD && !source_type.properties) {
      V2Type ref = c->graph.types[arg], map = c->graph.types[branch.aliasTypeArguments[0]];
      if (ref.kind == TYPE_DEFERRED && ref.parameter && ref.aliasCount == 1 && map.aliasCount == 2 &&
          c->graph.types[map.aliasTypeArguments[1]].base == alias.parameter) {
        V2Type tuple = c->graph.types[ref.aliasTypeArguments[0]], inner = c->graph.types[ref.parameter];
        V2Type first = c->graph.types[inner.base];
        if (tuple.trailing_rest && tuple.aliasCount == 2 && first.conditional && first.aliasTypeArguments[0] == inner.parameter) {
          V2Type second = c->graph.types[first.aliasTypeArguments[3]];
          if (second.conditional && second.aliasTypeArguments[0] == inner.parameter && second.aliasTypeArguments[3] == TYPE_NEVER)
            return diagnostic(c, at, 2322, "An open tuple cannot guarantee the required tuple length.");
        }
      }
    }
  }
  if (source_type.kind == TYPE_RECORD && source_type.signature && requested.kind == TYPE_APPLICATION) {
    TypeId target = concrete_record(c, want, 0);
    V2Type shape = c->graph.types[target];
    if (shape.kind == TYPE_RECORD && shape.signature && !shape.base && !shape.number_index && !shape.construct) {
      TypeId fn = v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = source_type.signature});
      TypeId other = v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = shape.signature});
      bool ok = accepts_argument(c, fn, other, 0);
      for (Property *p = shape.properties; ok && p; p = p->next) {
        Property *q = member(source_type, p->name);
        ok = q && !p->owner && !q->owner && (!q->optional || p->optional) && accepts_argument(c, q->type, p->type, 0);
      }
      if (ok)
        return got;
    }
  }
  if (source_type.kind == TYPE_CLASS && requested.kind == TYPE_CLASS && source_type.signature &&
      requested.signature && source_type.signature->rest && requested.signature->rest &&
      source_type.signature->count == 1 && requested.signature->count == 1 &&
      source_type.signature->result == TYPE_ANY && requested.signature->result == TYPE_ANY &&
      c->graph.types[source_type.signature->parameters[0]].kind == TYPE_ARRAY &&
      c->graph.types[requested.signature->parameters[0]].kind == TYPE_ARRAY &&
      c->graph.types[source_type.signature->parameters[0]].base == TYPE_ANY &&
      c->graph.types[requested.signature->parameters[0]].base == TYPE_ANY && !requested.properties)
    return got;
  if (source_type.kind == TYPE_COLLECTION && eq(source_type.literal, "Map") && source_type.count == 2 &&
      requested.kind == TYPE_RECORD && requested.properties && !requested.signature && !requested.base &&
      !requested.number_index && !requested.construct) {
    TypeId key = source_type.members[0], value = source_type.members[1];
    for (Property *p = requested.properties; p; p = p->next) {
      if (p->owner || !lib_member(c, "Map", p->name))
        return TYPE_POISON;
      TypeId field = TYPE_POISON;
      if (eq(p->name, "size"))
        field = TYPE_NUMBER;
      else if (eq(p->name, "clear"))
        field = library_function(c, TYPE_VOID, 0, NULL);
      else if (eq(p->name, "set"))
        field = library_function(c, got, 2, (TypeId[]){key, value});
      else if (eq(p->name, "get"))
        field = library_function(c, pair(c, value, TYPE_UNDEFINED), 1, &key);
      else if (eq(p->name, "has") || eq(p->name, "delete"))
        field = library_function(c, TYPE_BOOLEAN, 1, &key);
      if (v2_relate(&c->graph, field, p->type) != REL_TRUE)
        return TYPE_POISON;
    }
    return got;
  }
  if (source_type.kind == TYPE_DEFERRED && source_type.parameter && requested.kind == TYPE_FUNCTION) {
    TypeId resolved = expand_alias(c, got);
    if (resolved != TYPE_POISON && v2_relate(&c->graph, resolved, want) == REL_TRUE)
      return got;
  }
  if (source_type.kind == TYPE_RECORD && requested.kind == TYPE_RECORD && source_type.signature &&
      source_type.signature == requested.signature && !requested.base && !requested.number_index && !requested.construct) {
    for (Property *p = requested.properties; p; p = p->next) {
      Property *q = member(source_type, p->name);
      if (!q || p->owner || q->owner || (q->optional && !p->optional) ||
          v2_relate(&c->graph, q->type, p->type) != REL_TRUE)
        return TYPE_POISON;
    }
    return got;
  }
  if (requested.kind == TYPE_RECORD && source_type.kind == TYPE_RECORD && requested.parameter &&
      requested.parameter == source_type.parameter && accepts_argument(c, got, want, 0))
    return got;
  if (requested.kind == TYPE_COLLECTION && eq(requested.literal, "Iterator") && source_type.kind == TYPE_RECORD) {
    Property *next = member(source_type, "next");
    Signature *call = next && !next->optional ? c->graph.types[next->type].signature : NULL;
    if (!call || call->required || !call->result)
      return TYPE_POISON;
    V2Type result = c->graph.types[call->result];
    if (result.kind == TYPE_COLLECTION && eq(result.literal, "IteratorResult") && result.count == requested.count &&
        v2_relate(&c->graph, result.members[0], requested.members[0]) == REL_TRUE &&
        v2_relate(&c->graph, result.members[1], requested.members[1]) == REL_TRUE)
      return got;
  }
  if (source_type.intersection) {
    for (uint32_t k = 0; k < source_type.aliasCount; k++)
      if (source_type.aliasTypeArguments[k] == want)
        return got;
  }
  if (requested.kind == TYPE_RECORD && requested.base == TYPE_UNKNOWN && !requested.properties && !requested.signature) {
    V2Type source = c->graph.types[got];
    if (source.kind == TYPE_RECORD && !source.literal && !source.signature && !source.base)
      return got;
  }
  if (requested.kind == TYPE_RECORD && requested.properties && c->graph.types[got].kind == TYPE_RECORD &&
      c->graph.types[got].literal && c->graph.types[got].properties && !c->graph.types[got].base &&
      implements_methods(c, got, want))
    return got;
  if (requested.kind == TYPE_CLASS && c->graph.types[got].kind == TYPE_CLASS) {
    Signature *need = requested.signature, *have = c->graph.types[got].signature;
    if (!need || !have || need->parameter || have->parameter || need->rest || have->rest ||
        have->required > need->required || requested.properties)
      return TYPE_POISON;
    for (uint32_t k = 0; k < need->count && k < have->count; k++)
      if (v2_relate(&c->graph, need->parameters[k], have->parameters[k]) != REL_TRUE)
        return TYPE_POISON;
    if (need->result == TYPE_EXCEPTION) {
      V2Type instance = c->graph.types[have->result];
      Property *message = member(instance, "message"), *name = member(instance, "name");
      if (message && name && message->type == TYPE_STRING && name->type == TYPE_STRING)
        return got;
    }
    return v2_relate(&c->graph, have->result, need->result) == REL_TRUE ||
        implements_methods(c, have->result, need->result) ? got : TYPE_POISON;
  }
  if (requested.kind == TYPE_DEFERRED && requested.parameter) {
    if (source_type.kind == TYPE_DEFERRED && accepts_argument(c, got, want, 0))
      return got;
    V2Type alias = c->graph.types[requested.parameter], body = c->graph.types[alias.base];
    if (body.intersection && source_type.kind == TYPE_DEFERRED && source_type.parameter == requested.parameter &&
        alias.parameters && alias.aliasCount == 2 && source_type.aliasCount == 2 && requested.aliasCount == 2 &&
        body.aliasCount == 2) {
      V2Type first = c->graph.types[body.aliasTypeArguments[0]];
      bool direct = body.aliasTypeArguments[0] == alias.parameters[0];
      if (!direct && first.kind == TYPE_DEFERRED && first.parameter && first.aliasCount == 1 &&
          first.aliasTypeArguments[0] == alias.parameters[0]) {
        V2Type wrapper = c->graph.types[first.parameter], shape = c->graph.types[wrapper.base];
        if (shape.intersection && shape.aliasCount == 2 && shape.aliasTypeArguments[0] == wrapper.parameter) {
          V2Type iter = c->graph.types[shape.aliasTypeArguments[1]];
          direct = iter.kind == TYPE_COLLECTION && eq(iter.literal, "Iterable") && iter.members[0] == wrapper.parameter;
        }
      }
      if (!direct && first.kind == TYPE_DEFERRED && first.parameter && first.aliasCount == 2 &&
          first.aliasTypeArguments[0] == alias.parameters[0] && first.aliasTypeArguments[1] == alias.parameters[1]) {
        V2Type wrapper = c->graph.types[first.parameter], shape = c->graph.types[wrapper.base];
        if (shape.intersection && shape.aliasCount == 2 && wrapper.parameters && wrapper.aliasCount == 2 &&
            shape.aliasTypeArguments[0] == wrapper.parameters[0]) {
          V2Type omitted = c->graph.types[shape.aliasTypeArguments[1]];
          direct = omitted.kind == TYPE_DEFERRED && omitted.aliasCount == 2 &&
              omitted.aliasTypeArguments[1] == wrapper.parameters[1];
        }
      }
      V2Type rest = c->graph.types[body.aliasTypeArguments[1]];
      if (direct && rest.kind == TYPE_DEFERRED && rest.aliasCount == 2 && rest.aliasTypeArguments[1] == alias.parameters[1] &&
          source_type.aliasTypeArguments[1] == TYPE_NEVER &&
          accepts_argument(c, source_type.aliasTypeArguments[0], requested.aliasTypeArguments[0], 0))
        return got;
    }
    if (body.intersection && alias.parameters && alias.aliasCount == requested.aliasCount) {
      TypeMapper *map = alloc_zero(c->graph.arena, alias.aliasCount * sizeof *map);
      for (uint32_t k = 0; k < alias.aliasCount; k++)
        map[k] = (TypeMapper){alias.parameters[k], requested.aliasTypeArguments[k], k ? &map[k - 1] : NULL};
      for (uint32_t j = 0; j < body.aliasCount; j++) {
        TypeId arm = v2_instantiate(&c->graph, body.aliasTypeArguments[j], map[alias.aliasCount - 1]);
        if (v2_relate(&c->graph, got, arm) == REL_TRUE)
          continue;
        bool matched = false;
        V2Type shape = c->graph.types[arm];
        for (uint32_t k = 0; source_type.intersection && k < source_type.aliasCount; k++) {
          TypeId part = source_type.aliasTypeArguments[k];
          if (part == arm)
            matched = true;
          if (shape.kind == TYPE_COLLECTION && eq(shape.literal, "Iterable")) {
            Property *iterator = member(c->graph.types[part], "[Symbol.iterator]");
            Signature *fn = iterator ? c->graph.types[iterator->type].signature : NULL;
            if (!fn || fn->required || !fn->result)
              continue;
            V2Type result = c->graph.types[fn->result];
            if (result.kind == TYPE_COLLECTION && eq(result.literal, "Iterator") &&
                v2_relate(&c->graph, result.members[0], shape.members[0]) == REL_TRUE)
              matched = true;
          }
        }
        if (!matched)
          return TYPE_POISON;
      }
      return got;
    }
  }
  Signature *actual = c->graph.types[got].signature, *expected = requested.signature;
  if (actual && expected && actual->type_count == 1 && expected->type_count == 1 &&
      !actual->overload && !expected->overload && actual->count == expected->count &&
      actual->required <= expected->required && actual->rest == expected->rest) {
    TypeMapper map = {actual->type_params[0], expected->type_params[0]};
    if (v2_relate(&c->graph, c->graph.types[map.argument].base, c->graph.types[map.parameter].base) != REL_TRUE)
      return TYPE_POISON;
    for (uint32_t k = 0; k < actual->count; k++) {
      TypeId parameter = v2_instantiate(&c->graph, actual->parameters[k], map);
      if (v2_relate(&c->graph, expected->parameters[k], parameter) != REL_TRUE)
        return TYPE_POISON;
    }
    TypeId result = v2_instantiate(&c->graph, actual->result, map);
    if (result != TYPE_POISON && v2_relate(&c->graph, result, expected->result) == REL_TRUE)
      return got;
  }
  Relation rel = v2_relate(&c->graph, got, want);
  if (rel != REL_TRUE && requested.kind == TYPE_APPLICATION && source_type.kind == TYPE_UNION &&
      node(c, at).kind == KElementAccessExpression && suppressed_line(c, at)) {
    for (uint32_t k = 0; k < source_type.count; k++) {
      V2Type arm = c->graph.types[source_type.members[k]], shape = c->graph.types[requested.base];
      if (arm.kind != TYPE_APPLICATION || c->graph.types[arm.base].incomplete)
        continue;
      for (Property *p = shape.properties; p; p = p->next)
        if (!p->optional && !p->owner && !member(c->graph.types[arm.base], p->name) && !c->graph.types[arm.base].base)
          return diagnostic(c, at, 2322, "A union member is missing a required property.");
    }
  }
  if (rel != REL_TRUE && requested.kind == TYPE_UNION && source_type.kind == TYPE_DEFERRED && source_type.parameter &&
      c->graph.types[c->graph.types[source_type.parameter].base].kind == TYPE_UNION &&
      accepts_argument(c, got, want, 0))
    return got;
  if (requested.kind == TYPE_RECORD && source_type.kind == TYPE_DEFERRED && source_type.parameter &&
      resolve_context(c, got) == want)
    return got;
  if (rel != REL_TRUE && requested.kind == TYPE_UNION && source_type.kind == TYPE_UNION &&
      accepts_argument(c, got, want, 0))
    return got;
  if (requested.kind == TYPE_DEFERRED && requested.parameter &&
      c->graph.types[requested.parameter].kind == TYPE_ALIAS &&
      c->graph.types[c->graph.types[requested.parameter].base].kind == TYPE_UNION &&
      accepts_argument(c, got, want, 0))
    return got;
  if (rel != REL_TRUE && !argument && requested.kind == TYPE_RECORD && (source_type.kind == TYPE_UNION ||
      (source_type.kind == TYPE_DEFERRED && source_type.parameter)) && suppressed_line(c, at)) {
    V2Type choices = c->graph.types[expand_union_members(c, expand_alias(c, got), false)];
    if (choices.kind == TYPE_UNION) {
      for (uint32_t k = 0; k < choices.count; k++)
        for (Property *p = requested.properties; p; p = p->next) {
          Property *q = instance_member(c, choices.members[k], p->name);
          if (q && !q->optional && c->graph.types[q->type].kind == TYPE_LITERAL &&
              v2_relate(&c->graph, q->type, p->type) == REL_FALSE)
            return diagnostic(c, at, 2322, "A union member has an incompatible literal property.");
        }
    }
  }
  if (rel == REL_MAYBE && !c->graph.comparison_overflow && source_type.kind == TYPE_RECORD && requested.kind == TYPE_UNION) {
    for (uint32_t j = 0; j < requested.count; j++) {
      TypeId arm = requested.members[j];
      if (c->graph.types[arm].kind != TYPE_APPLICATION)
        continue;
      TypeId record = concrete_record(c, arm, 0);
      if (record != TYPE_POISON && v2_relate(&c->graph, got, record) == REL_TRUE)
        return got;
    }
  }
  if (rel == REL_MAYBE && c->graph.comparison_overflow) {
    const char *from = source_type.literal, *to = requested.literal;
    for (Binding *b = c->types; b; b = b->next) {
      if (got == b->type)
        from = b->name;
      if (want == b->type)
        to = b->name;
    }
    if (from && to)
      return diagnostic(c, at, 2321, format(c->graph.arena,
          "Excessive stack depth comparing types '%s' and '%s'.", from, to));
    return TYPE_POISON;
  }
  if (c->graph.types[got].kind == TYPE_RECORD && c->graph.types[got].fresh) {
    TypeId defined = without(c, want, TYPE_UNDEFINED);
    V2Type descriptor = c->graph.types[defined];
    if (descriptor.kind == TYPE_LIB && eq(descriptor.literal, "PropertyDescriptor")) {
      for (Property *p = c->graph.types[got].properties; p; p = p->next)
        if (!eq(p->name, "value") && !(eq(p->name, "get") && c->graph.types[p->type].kind == TYPE_FUNCTION &&
            !c->graph.types[p->type].signature->required) && ((!eq(p->name, "configurable") && !eq(p->name, "enumerable") &&
            !eq(p->name, "writable")) || v2_relate(&c->graph, p->type, pair(c, TYPE_BOOLEAN, TYPE_UNDEFINED)) != REL_TRUE))
          return TYPE_POISON;
      return got;
    }
  }
  if (rel == REL_MAYBE && c->graph.types[got].kind == TYPE_FUNCTION && c->graph.types[want].kind == TYPE_RECORD &&
      c->graph.types[want].signature && !c->graph.types[want].properties) {
    Signature *fn = c->graph.types[got].signature;
    for (Signature *s = c->graph.types[want].signature; s; s = s->overload) {
      if (fn->required > s->required || (s->result != TYPE_VOID &&
          v2_relate(&c->graph, fn->result, s->result) != REL_TRUE))
        return TYPE_POISON;
      for (uint32_t j = 0; j < s->count && j < fn->count; j++)
        if (v2_relate(&c->graph, s->parameters[j], fn->parameters[j]) != REL_TRUE)
          return TYPE_POISON;
    }
    return got;
  }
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
  if (source.kind == TYPE_PARAMETER && source.base != TYPE_UNKNOWN && v2_relate(&c->graph, source.base, want) == REL_FALSE) {
    const char *constraint = display(c, source.base);
    if (!constraint)
      return TYPE_POISON;
    message = format(c->graph.arena, "%s\n  Type '%s' is not assignable to type '%s'.", message, constraint, to);
  }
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
      if (v2_relate(&c->graph, source.members[i], want) == REL_FALSE) {
        message = format(c->graph.arena, "%s\n  Type '%s' is not assignable to type '%s'.",
                         message, display(c, source.members[i]), to);
        break;
      }
  return diagnostic(c, at, argument ? 2345 : 2322, message);
}
static bool returns_value(Checker *, uint32_t);
static bool bind_tuple(Checker *, uint32_t, TypeId, bool);
static TypeId typed_arrow(Checker *, uint32_t, bool);
static TypeId contextual_arrow(Checker *, uint32_t, Signature *);

static TypeId check_expr(Checker *, uint32_t, TypeId, uint32_t);

static bool function(Checker *, uint32_t, uint32_t);
static bool contextual_method(Checker *c, uint32_t i, TypeId self, TypeId want) {
  TypeId defined = without(c, want, TYPE_UNDEFINED);
  Signature *sig = c->graph.types[defined].signature;
  Signature merged;
  V2Type methods = c->graph.types[defined];
  if (methods.kind == TYPE_UNION && methods.count) {
    sig = c->graph.types[methods.members[0]].signature;
    if (!sig || sig->generic || sig->overload || sig->rest || sig->this_type)
      return false;
    merged = *sig;
    for (uint32_t k = 1; k < methods.count; k++) {
      Signature *other = c->graph.types[methods.members[k]].signature;
      if (!other || other->count != sig->count || other->required != sig->required ||
          other->generic || other->overload || other->rest || other->this_type)
        return false;
      for (uint32_t j = 0; j < sig->count; j++)
        if (!accepts_argument(c, sig->parameters[j], other->parameters[j], 0) ||
            !accepts_argument(c, other->parameters[j], sig->parameters[j], 0))
          return false;
      merged.result = pair(c, merged.result, other->result);
    }
    sig = &merged;
  }
  uint32_t count = node(c, i).child_count;
  if (!sig || !count || sig->overload || sig->rest)
    return false;
  Checker local = *c;
  if (sig->generic && node(c, i).kind == KMethodDeclaration) {
    local.self = self;
    local.functions = NULL;
    if (!declare_function(&local, i, 0))
      return decline(c, i, "unsupported generic method signature");
    Signature *actual = local.signatures[i];
    if (!actual || !actual->implementation || actual->type_count != sig->type_count ||
        actual->required > sig->required || actual->rest || !actual->result)
      return decline(c, i, "incompatible method parameters");
    TypeMapper *map = alloc_zero(c->graph.arena, sig->type_count * sizeof *map);
    for (uint32_t k = 0; k < sig->type_count; k++) {
      if (v2_relate(&local.graph, local.graph.types[sig->type_params[k]].base,
          local.graph.types[actual->type_params[k]].base) != REL_TRUE)
        return decline(c, i, "incompatible method constraints");
      map[k] = (TypeMapper){sig->type_params[k], actual->type_params[k], k ? map + k - 1 : NULL};
    }
    if (!sig->type_count)
      return false;
    for (uint32_t k = 0; k < sig->count && k < actual->count; k++) {
      TypeId input = v2_instantiate(&local.graph, sig->parameters[k], map[sig->type_count - 1]);
      if (input == TYPE_POISON || !accepts_argument(&local, input, actual->parameters[k], 0))
        return decline(c, i, "incompatible generic method argument");
    }
    TypeId output = v2_instantiate(&local.graph, sig->result, map[sig->type_count - 1]);
    if (!accepts_argument(&local, actual->result, output, 0) || !function(&local, i, 0))
      return decline(c, i, "unsupported generic method result");
    c->graph = local.graph;
    c->tail = local.tail;
    return true;
  }
  local.self = self;
  local.in_function = true;
  local.inferred = TYPE_NEVER;
  local.terminated = false;
  bool method = node(c, i).kind == KMethodDeclaration;
  local.async = method && node(c, child(c, i, 0)).kind == KAsyncKeyword;
  local.expected = sig->result;
  if (local.async) {
    if (local.graph.types[local.expected].kind != TYPE_PROMISE)
      return false;
    local.expected = local.graph.types[local.expected].base;
  }
  local.scope = local.values;
  uint32_t j = method ? 1 + local.async : node(c, child(c, i, 0)).kind == KIdentifier;
  if (j && node(c, i).kind == KFunctionExpression && sig->result == TYPE_ANY && count >= 2 && count - 2 <= sig->required) {
    Signature *recursive = NEW(c->graph.arena, Signature);
    *recursive = *sig;
    recursive->count = recursive->required = count - 2;
    TypeId fn = v2_type(&local.graph, (V2Type){.kind = TYPE_FUNCTION, .signature = recursive});
    push(&local, &local.values, text(c, child(c, i, 0)), fn, false);
  }
  for (uint32_t k = 0; j + 1 < count; j++, k++) {
    uint32_t p = child(c, i, j);
    if (k >= sig->count || node(c, p).kind != KParameter || node(c, p).child_count < 1 ||
        node(c, p).child_count > 2 || node(c, child(c, p, 0)).kind != KIdentifier)
      return false;
    TypeId type = sig->parameters[k];
    if (node(c, p).child_count == 2) {
      TypeId declared = annotation(&local, child(c, p, 1));
      if (v2_relate(&local.graph, type, declared) != REL_TRUE &&
          v2_relate(&local.graph, declared, type) != REL_TRUE)
        return false;
      type = declared;
    }
    push(&local, &local.values, text(c, child(c, p, 0)), type, true);
    track(&local, local.values, child(c, p, 0), PARAMETER);
  }
  uint32_t body = child(c, i, count - 1);
  if (node(c, body).kind != KBlock || !statement(&local, body) ||
      (!local.terminated && sig->result != TYPE_VOID && sig->result != TYPE_ANY))
    return false;
  if (methods.kind == TYPE_UNION) {
    TypeId actual = local.async ? promise(&local, local.inferred) : local.inferred;
    bool matches = false;
    for (uint32_t k = 0; k < methods.count; k++) {
      Signature *arm = local.graph.types[methods.members[k]].signature;
      matches |= accepts_argument(&local, actual, arm->result, 0);
    }
    if (!matches) {
      /* A generic spread keeps the same receiver on both sides of a
         forwarding method. Its dispatch is correlated with the spread. */
      uint32_t object = node(c, i).parent;
      if (object == V2_NONE || !node(c, object).child_count || node(c, child(c, object, 0)).kind != KSpreadAssignment ||
          node(c, body).child_count != 1 || node(c, child(c, body, 0)).kind != KReturnStatement ||
          node(c, child(c, body, 0)).child_count != 1)
        return false;
      uint32_t call = child(c, child(c, body, 0), 0), spread = child(c, child(c, object, 0), 0);
      if (node(c, call).kind != KCallExpression || node(c, spread).kind != KIdentifier)
        return false;
      uint32_t target = child(c, call, 0);
      if (node(c, target).kind != KElementAccessExpression || node(c, target).child_count != 2 ||
          !eq(text(c, child(c, target, 0)), text(c, spread)) || !eq(text(c, child(c, target, 1)), text(c, child(c, i, 0))))
        return false;
    }
  }
  c->graph = local.graph;
  c->tail = local.tail;
  return true;
}

static bool narrow_conjunction(Checker *, uint32_t, unsigned);
static TypeId contextual_call(Checker *, uint32_t, TypeId);

static bool guard(Checker *, uint32_t, const char **, TypeId *, TypeId *);

static TypeId initializer(Checker *c, uint32_t i, TypeId want, uint32_t at, TypeId receiver) {
  V2Type target = c->graph.types[want];
  V2AstNode n = node(c, i);
  if (n.kind == KObjectLiteralExpression && n.child_count == 2 && target.intersection && target.aliasCount == 2 &&
      node(c, child(c, i, 0)).kind == KSpreadAssignment && node(c, child(c, i, 1)).kind == KSpreadAssignment &&
      c->graph.types[target.aliasTypeArguments[0]].kind == TYPE_PARAMETER &&
      c->graph.types[target.aliasTypeArguments[1]].kind == TYPE_PARAMETER) {
    TypeId a = synth_expr(c, child(c, child(c, i, 0), 0));
    TypeId b = synth_expr(c, child(c, child(c, i, 1), 0));
    if ((a == target.aliasTypeArguments[0] && b == target.aliasTypeArguments[1]) ||
        (a == target.aliasTypeArguments[1] && b == target.aliasTypeArguments[0]))
      return want;
    return TYPE_POISON;
  }
  if (n.kind == KObjectLiteralExpression && !n.child_count && target.projected_keys)
    return diagnostic(c, at, 2322, format(c->graph.arena, "Type '{}' is not assignable to type '%s'.", target.literal));
  if (n.kind == KConditionalExpression && n.child_count == 5 &&
      ((target.kind == TYPE_FUNCTION && node(c, child(c, i, 2)).kind == KArrowFunction &&
        node(c, child(c, i, 4)).kind == KArrowFunction) ||
       (target.kind == TYPE_DEFERRED && target.literal && target.literal[0] == '`') ||
       (target.kind == TYPE_RECORD && node(c, child(c, i, 2)).kind == KObjectLiteralExpression &&
        node(c, child(c, i, 0)).kind == KBinaryExpression && node(c, child(c, child(c, i, 0), 0)).kind == KTypeOfExpression))) {
    uint32_t test = child(c, i, 0);
    const char *name = NULL;
    TypeId yes, no;
    if (synth_expr(c, test) == TYPE_POISON || !guard(c, test, &name, &yes, &no))
      return TYPE_POISON;
    Binding *outer = c->values;
    for (uint32_t j = 2; j <= 4; j += 2) {
      if (name)
        push(c, &c->values, name, j == 2 ? yes : no, false);
      TypeId branch = check_expr(c, child(c, i, j), want, at);
      c->values = outer;
      if (branch == TYPE_POISON)
        return TYPE_POISON;
    }
    return want;
  }
  if (n.kind == KTemplateExpression && n.child_count == 2 && target.kind == TYPE_DEFERRED &&
      target.base == TYPE_STRING && target.aliasCount == 1 && target.literal && target.literal[0] == '`') {
    uint32_t span = child(c, i, 1);
    const char *head = text(c, child(c, i, 0));
    const char *start = strstr(target.literal, "${");
    const char *end = start ? strchr(start + 2, '}') : NULL;
    if (end && node(c, span).kind == KTemplateSpan && node(c, span).child_count == 2 &&
        strlen(head) == (size_t)(start + 2 - target.literal) && !strncmp(target.literal, head, strlen(head)) &&
        eq(end, text(c, child(c, span, 1)))) {
      TypeId value = synth_expr(c, child(c, span, 0));
      TypeId expected = target.aliasTypeArguments[0];
      if (c->graph.types[expected].kind == TYPE_INDEXED)
        expected = concrete_projection(c, expected, 0);
      if (value != TYPE_POISON && expected != TYPE_POISON && v2_relate(&c->graph, value, expected) == REL_TRUE)
        return want;
      return TYPE_POISON;
    }
  }
  if (target.kind == TYPE_RECORD && target.base && !target.properties && !target.signature &&
      n.kind == KCallExpression && (n.child_count == 2 || n.child_count == 3) &&
      node(c, child(c, i, 0)).kind == KIdentifier && node(c, child(c, i, n.child_count - 1)).kind == KObjectLiteralExpression) {
    const char *key = text(c, child(c, i, 0));
    Binding *fn = find(c->values, key);
    if (!fn)
      fn = find(c->functions, key);
    Signature *sig = fn ? c->graph.types[fn->type].signature : NULL;
    if (sig && sig->type_count == 1 && sig->count == 1 && !sig->rest && !sig->overload && sig->parameter) {
      V2Type result = c->graph.types[sig->result], input = c->graph.types[sig->parameters[0]];
      V2Type projected = c->graph.types[input.base];
      if (result.kind == TYPE_RECORD && result.base == sig->parameter && !result.properties &&
          input.kind == TYPE_RECORD && !input.properties && projected.kind == TYPE_DEFERRED && projected.excluded &&
          projected.aliasCount == 2 && projected.aliasTypeArguments[0] == sig->parameter) {
        use_binding(c, fn);
        TypeId arg = n.child_count == 3 ? annotation(c, child(c, i, 1)) : target.base;
        if (v2_relate(&c->graph, arg, sig->constraint) != REL_TRUE || v2_relate(&c->graph, arg, target.base) != REL_TRUE)
          return decline(c, i, "incompatible contextual record type argument"), TYPE_POISON;
        TypeId item = combine_records(c, arg, projected.excluded, true);
        if (item == TYPE_POISON)
          return TYPE_POISON;
        TypeId dict = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .base = item});
        uint32_t entries = child(c, i, n.child_count - 1);
        return check_expr(c, entries, dict, entries) == TYPE_POISON ? TYPE_POISON : want;
      }
    }
  }
  if (n.kind == KBinaryExpression && n.child_count == 3 && node(c, child(c, i, 1)).kind == KQuestionQuestionToken &&
      target.kind == TYPE_RECORD && node(c, child(c, i, 2)).kind == KObjectLiteralExpression) {
    TypeId input = synth_expr(c, child(c, i, 0));
    TypeId present = without(c, without(c, input, TYPE_UNDEFINED), TYPE_NULL);
    if (v2_relate(&c->graph, present, want) == REL_TRUE)
      return check_expr(c, child(c, i, 2), want, at);
    return TYPE_POISON;
  }
  if (n.kind == KObjectLiteralExpression && target.kind == TYPE_COLLECTION && eq(target.literal, "IteratorResult")) {
    uint32_t value = V2_NONE;
    bool done = false, seen = false;
    for (uint32_t j = 0; j < n.child_count; j++) {
      uint32_t field = child(c, i, j);
      if (node(c, field).kind == KShorthandPropertyAssignment && node(c, field).child_count == 1 &&
          value == V2_NONE && eq(text(c, child(c, field, 0)), "value")) {
        value = child(c, field, 0);
        continue;
      }
      if (node(c, field).kind != KPropertyAssignment || node(c, field).child_count != 2)
        return TYPE_POISON;
      const char *key = text(c, child(c, field, 0));
      uint32_t expr = child(c, field, 1);
      if (!seen && eq(key, "done") && (node(c, expr).kind == KTrueKeyword || node(c, expr).kind == KFalseKeyword)) {
        done = node(c, expr).kind == KTrueKeyword;
        seen = true;
      } else if (value == V2_NONE && eq(key, "value"))
        value = expr;
      else
        return TYPE_POISON;
    }
    return value != V2_NONE && check_expr(c, value, target.members[done], value) != TYPE_POISON ? want : TYPE_POISON;
  }
  bool method_spread = n.kind == KObjectLiteralExpression && n.child_count > 1 && target.kind == TYPE_RECORD &&
      !target.base && !target.signature && !target.construct && !target.number_index &&
      node(c, child(c, i, n.child_count - 1)).kind == KMethodDeclaration;
  if (n.kind == KObjectLiteralExpression && n.child_count && node(c, child(c, i, 0)).kind == KSpreadAssignment && !method_spread)
    return check_type(c, at, synth_expr(c, i), want, false);
  if (n.kind == KConditionalExpression && target.kind == TYPE_DEFERRED) {
    TypeId expanded = expand_alias(c, want);
    if (expanded != want)
      return check_expr(c, i, expanded, at);
  }
  if (n.kind == KConditionalExpression && (target.kind == TYPE_TUPLE ||
      (target.kind == TYPE_UNION && c->graph.types[target.members[0]].kind == TYPE_RECORD) ||
      (target.kind == TYPE_UNION && c->graph.types[target.members[0]].kind == TYPE_LITERAL)) && n.child_count == 5) {
    if (synth_expr(c, child(c, i, 0)) == TYPE_POISON ||
        check_expr(c, child(c, i, 2), want, at) == TYPE_POISON ||
        check_expr(c, child(c, i, 4), want, at) == TYPE_POISON)
      return TYPE_POISON;
    return want;
  }
  if (n.kind == KConditionalExpression && target.kind == TYPE_RECORD && n.child_count == 5 &&
      node(c, child(c, i, 2)).kind == KObjectLiteralExpression) {
    if (synth_expr(c, child(c, i, 0)) == TYPE_POISON ||
        check_expr(c, child(c, i, 2), want, at) == TYPE_POISON ||
        check_expr(c, child(c, i, 4), want, at) == TYPE_POISON)
      return TYPE_POISON;
    return want;
  }
  if (n.kind == KCallExpression && n.child_count && node(c, child(c, i, 0)).kind == KIdentifier) {
    const char *name = text(c, child(c, i, 0));
    Binding *b = find(c->values, name);
    if (!b)
      b = find(c->functions, name);
    Signature *sig = b ? c->graph.types[b->type].signature : NULL;
    if (sig && sig->overload && target.kind == TYPE_RECORD && target.literal && n.child_count == 2 &&
        node(c, child(c, i, 1)).kind == KArrowFunction)
      return check_type(c, at, contextual_call(c, i, want), want, false);
    if (sig && sig->parameter && sig->result == sig->parameter && sig->constraint == TYPE_UNKNOWN && !sig->overload)
      return check_type(c, at, contextual_call(c, i, want), want, false);
  }
  if (n.kind == KParenthesizedExpression && n.child_count == 1)
    return check_expr(c, child(c, i, 0), want, at);
  if (n.kind == KStringLiteral && (target.kind == TYPE_UNION || target.kind == TYPE_LITERAL)) {
    const char *value = slice(c, i, 1, 1);
    if (value) {
      TypeId literal = string_type(c, TYPE_LITERAL, value);
      if (v2_relate(&c->graph, literal, want) == REL_TRUE)
        return literal;
      if (target.kind == TYPE_UNION) {
        bool literals = true;
        for (uint32_t k = 0; k < target.count; k++)
          literals &= c->graph.types[target.members[k]].kind == TYPE_LITERAL;
        if (target.literal || literals)
          return check_type(c, at, literal, want, false);
      }
    }
  }
  if (n.kind == KIdentifier && target.kind == TYPE_UNION) {
    Binding *b = find(c->values, text(c, i));
    const char *key = b ? literal_key(c, b->type) : NULL;
    if (key && v2_relate(&c->graph, string_type(c, TYPE_LITERAL, key), want) == REL_TRUE) {
      use_binding(c, b);
      return b->type;
    }
  }
  if (n.kind == KArrowFunction && target.kind == TYPE_RECORD && target.signature && !target.signature->overload) {
    for (Property *p = target.properties; p; p = p->next)
      if (!p->optional)
        return TYPE_POISON;
    return contextual_arrow(c, i, target.signature);
  }
  if (n.kind == KArrowFunction && target.kind == TYPE_FUNCTION)
    return contextual_arrow(c, i, target.signature);
  if (n.kind == KArrayLiteralExpression && target.kind == TYPE_UNION && n.child_count &&
      c->graph.types[target.members[0]].kind == TYPE_TUPLE) {
    TypeId selected = TYPE_POISON;
    uint32_t first = child(c, i, 0);
    /* A null slot can select the contextual tuple even when the other slot is generic. */
    for (uint32_t k = 0; k < n.child_count; k++) {
      if (node(c, child(c, i, k)).kind != KNullKeyword)
        continue;
      TypeId match = TYPE_POISON;
      for (uint32_t j = 0; j < target.count; j++) {
        V2Type arm = c->graph.types[target.members[j]];
        if (arm.kind != TYPE_TUPLE || arm.count != n.child_count || arm.members[k] != TYPE_NULL)
          continue;
        if (match != TYPE_POISON) {
          match = TYPE_POISON;
          break;
        }
        match = target.members[j];
      }
      if (match != TYPE_POISON)
        return check_expr(c, i, match, at);
    }
    for (uint32_t j = 0; j < target.count; j++) {
      V2Type arm = c->graph.types[target.members[j]];
      if (arm.kind != TYPE_TUPLE || arm.count < n.child_count || arm.count - n.child_count > arm.optional_count)
        continue;
      if (node(c, first).kind == KIdentifier && arm.members[0] == TYPE_UNDEFINED) {
        Binding *b = find(c->values, text(c, first));
        if (b && v2_relate(&c->graph, b->type, TYPE_UNDEFINED) == REL_FALSE)
          continue;
      }
      if (node(c, first).kind == KObjectLiteralExpression && arm.members[0] == TYPE_UNDEFINED)
        continue;
      if (node(c, first).kind == KIdentifier && eq(text(c, first), "undefined") && !find(c->values, "undefined") &&
          (c->graph.types[arm.members[0]].kind == TYPE_RECORD || v2_relate(&c->graph, TYPE_UNDEFINED, arm.members[0]) == REL_FALSE))
        continue;
      if (selected != TYPE_POISON)
        return TYPE_POISON;
      selected = target.members[j];
    }
    return check_expr(c, i, selected, at);
  }
  if (n.kind == KArrayLiteralExpression && target.kind == TYPE_DEFERRED && target.trailing_rest &&
      target.aliasCount && n.child_count >= target.aliasCount - 1) {
    V2Type rest = c->graph.types[target.aliasTypeArguments[target.aliasCount - 1]];
    if (rest.kind != TYPE_ARRAY)
      return TYPE_POISON;
    for (uint32_t j = 0; j < n.child_count; j++) {
      uint32_t item = child(c, i, j);
      TypeId element = j + 1 < target.aliasCount ? target.aliasTypeArguments[j] : rest.base;
      if (check_expr(c, item, element, item) == TYPE_POISON)
        return TYPE_POISON;
    }
    return want;
  }
  if (n.kind == KArrayLiteralExpression && target.kind == TYPE_TUPLE) {
    if (n.child_count == 1 && node(c, child(c, i, 0)).kind == KSpreadElement) {
      TypeId source = synth_expr(c, child(c, child(c, i, 0), 0));
      return c->graph.types[source].kind == TYPE_TUPLE ? check_type(c, at, source, want, false) : TYPE_POISON;
    }
    if (target.count < n.child_count || target.count - n.child_count > target.optional_count)
      return TYPE_POISON;
    for (uint32_t j = 0; j < n.child_count; j++) {
      uint32_t item = child(c, i, j);
      TypeId element = target.members[j];
      /* A present literal cannot denote an omitted tuple slot. */
      if (j >= target.count - target.optional_count &&
          (node(c, item).kind == KStringLiteral || node(c, item).kind == KNumericLiteral ||
           node(c, item).kind == KTrueKeyword || node(c, item).kind == KFalseKeyword)) {
        TypeId present = without(c, element, TYPE_UNDEFINED);
        if (present != TYPE_NEVER)
          element = present;
      }
      if (check_expr(c, item, element, item) == TYPE_POISON)
        return TYPE_POISON;
    }
    return want;
  }
  if (n.kind == KArrayLiteralExpression && target.kind == TYPE_ARRAY) {
    for (uint32_t j = 0; j < n.child_count; j++) {
      uint32_t item = child(c, i, j);
      if (node(c, item).kind == KSpreadElement && node(c, item).child_count == 1) {
        TypeId source = synth_expr(c, child(c, item, 0));
        if (c->graph.types[source].kind != TYPE_ARRAY || v2_relate(&c->graph, c->graph.types[source].base, target.base) != REL_TRUE)
          return TYPE_POISON;
        continue;
      }
      if (check_expr(c, item, target.base, item) == TYPE_POISON)
        return TYPE_POISON;
    }
    return want;
  }
  if (n.kind == KObjectLiteralExpression && target.kind == TYPE_UNION) {
    TypeId candidate = 0;
    if (n.child_count && node(c, child(c, i, n.child_count - 1)).kind == KPropertyAssignment) {
      uint32_t last = child(c, i, n.child_count - 1);
      if (suppressed_line(c, last) && node(c, child(c, last, 1)).kind == KCallExpression) {
        const char *key = text(c, child(c, last, 0));
        bool nonempty = true;
        for (uint32_t k = 0; k < target.count; k++) {
          Property *p = instance_member(c, target.members[k], key);
          if (!p || (p->type != TYPE_UNDEFINED && !c->graph.types[p->type].trailing_rest))
            nonempty = false;
        }
        if (nonempty) {
          TypeId actual = synth_expr(c, i);
          Property *p = member(c->graph.types[actual], key);
          if (p && c->graph.types[without(c, p->type, TYPE_UNDEFINED)].kind == TYPE_ARRAY)
            return diagnostic(c, last, 2322, "An array may be empty.");
          return TYPE_POISON;
        }
      }
    }
    for (uint32_t k = 0; c->jsx_factory && k < target.count; k++) {
      V2Type option = c->graph.types[target.members[k]];
      if (option.kind != TYPE_RECORD || option.signature)
        continue;
      bool viable = true;
      for (uint32_t j = 0; j < n.child_count; j++) {
        uint32_t field = child(c, i, j);
        if (node(c, field).kind != KPropertyAssignment || node(c, field).child_count != 2 ||
            !member(option, text(c, child(c, field, 0)))) {
          viable = false;
          break;
        }
      }
      if (viable) {
        if (candidate) {
          candidate = 0;
          break;
        }
        candidate = target.members[k];
      }
    }
    if (candidate)
      return check_expr(c, i, candidate, at);

    for (uint32_t j = 0; j < n.child_count; j++) {
      uint32_t field = child(c, i, j);
      if (node(c, field).kind != KPropertyAssignment || node(c, field).child_count != 2)
        continue;
      uint32_t expr = child(c, field, 1);
      if (node(c, expr).kind != KTrueKeyword && node(c, expr).kind != KFalseKeyword &&
          node(c, expr).kind != KStringLiteral && node(c, expr).kind != KNumericLiteral)
        continue;
      const char *key = text(c, child(c, field, 0));
      TypeId tag = synth_expr(c, expr), arm = 0;
      for (uint32_t k = 0; k < target.count; k++) {
        Property *p = instance_member(c, target.members[k], key);
        if (p && p->optional && p->type == TYPE_UNDEFINED)
          continue;
        if (!p || c->graph.types[p->type].kind != TYPE_LITERAL) {
          arm = 0;
          break;
        }
        if (node(c, expr).kind == KStringLiteral && c->graph.types[p->type].base == TYPE_STRING)
          tag = string_type(c, TYPE_LITERAL, slice(c, expr, 1, 1));
        if (v2_relate(&c->graph, tag, p->type) == REL_TRUE) {
          bool missing = false;
          V2Type shape = c->graph.types[concrete_record(c, target.members[k], 0)];
          for (Property *q = shape.properties; q; q = q->next) {
            if (q->optional)
              continue;
            bool found = false;
            for (uint32_t h = 0; h < n.child_count; h++) {
              uint32_t prop = child(c, i, h);
              found |= node(c, prop).child_count && eq(text(c, child(c, prop, 0)), q->name);
            }
            missing |= !found;
          }
          if (missing)
            continue;
          if (arm) {
            arm = 0;
            break;
          }
          arm = target.members[k];
        }
      }
      if (arm)
        return check_expr(c, i, arm, at);
    }
  }
  if (n.kind != KObjectLiteralExpression || target.kind != TYPE_RECORD || target.signature)
    return check_type(c, at, synth_expr(c, i), want, false);
  if (n.child_count && node(c, child(c, i, 0)).kind == KPropertyAssignment &&
      node(c, child(c, child(c, i, 0), 0)).kind == KComputedPropertyName) {
    if (target.literal && (eq(target.literal, "Disposable") || eq(target.literal, "AsyncDisposable")) &&
        n.child_count == 1 && target.properties && !find(c->values, "Symbol") && global(c, "Symbol", SYM_VALUE)) {
      uint32_t field = child(c, i, 0);
      if (node(c, field).child_count != 2 || !eq(text(c, child(c, field, 0)), target.properties->name))
        return TYPE_POISON;
      TypeId actual = synth_expr(c, child(c, field, 1));
      return v2_relate(&c->graph, actual, target.properties->type) == REL_TRUE ? want : TYPE_POISON;
    }
    if (target.base && !target.properties && !target.readonly && n.child_count == 1) {
      uint32_t field = child(c, i, 0), key = child(c, field, 0);
      if (node(c, field).child_count == 2 && node(c, key).child_count == 1 &&
          v2_relate(&c->graph, synth_expr(c, child(c, key, 0)), TYPE_STRING) == REL_TRUE &&
          check_expr(c, child(c, field, 1), target.base, field) != TYPE_POISON)
        return want;
      return TYPE_POISON;
    }
    TypeId prior = c->contextual_object;
    c->contextual_object = want;
    TypeId actual = synth_expr(c, i);
    c->contextual_object = prior;
    return accepts_argument(c, actual, want, 0) ? want : TYPE_POISON;
  }
  Property *seen = NULL;
  TypeId inherited = 0;
  bool excess = false;
  for (uint32_t j = 0; j < n.child_count; j++) {
    uint32_t field = child(c, i, j);
    if (node(c, field).kind == KSpreadAssignment && node(c, field).child_count == 1) {
      uint32_t expr = child(c, field, 0);
      if (!j && method_spread && (node(c, expr).kind == KIdentifier || node(c, expr).kind == KElementAccessExpression)) {
        inherited = bound(c, synth_expr(c, expr));
        V2Type sources = c->graph.types[inherited];
        for (uint32_t k = 0; k < (sources.kind == TYPE_UNION ? sources.count : 1); k++) {
          V2Type from = sources.kind == TYPE_UNION ? c->graph.types[sources.members[k]] : sources;
          if (from.kind == TYPE_APPLICATION)
            from = c->graph.types[from.base];
          if (from.kind != TYPE_RECORD || from.incomplete || from.base || from.signature || from.construct || from.number_index)
            return TYPE_POISON;
        }
        continue;
      }
      while (node(c, expr).kind == KParenthesizedExpression)
        expr = child(c, expr, 0);
      if (node(c, expr).kind != KBinaryExpression || node(c, child(c, expr, 1)).kind != KAmpersandAmpersandToken)
        return TYPE_POISON;
      uint32_t test = child(c, expr, 0), rhs = child(c, expr, 2);
      Binding *saved = c->values;
      if (node(c, rhs).kind != KObjectLiteralExpression || synth_expr(c, test) == TYPE_POISON ||
          !narrow_conjunction(c, test, 0))
        return TYPE_POISON;
      TypeId spread = synth_expr(c, rhs);
      c->values = saved;
      if (c->graph.types[spread].kind != TYPE_RECORD || c->graph.types[spread].base)
        return TYPE_POISON;
      for (Property *p = c->graph.types[spread].properties; p; p = p->next) {
        Property *to = member(target, p->name);
        if (!to || !to->optional || to->owner || v2_relate(&c->graph, p->type, to->type) != REL_TRUE)
          return TYPE_POISON;
      }
      continue;
    }
    if (node(c, field).kind == KMethodDeclaration && node(c, field).child_count >= 2) {
      uint32_t key = child(c, field, node(c, child(c, field, 0)).kind == KAsyncKeyword);
      const char *method = node(c, key).kind == KStringLiteral ? slice(c, key, 1, 1) : text(c, key);
      Property *p = member(target, method);
      if (!p || p->owner || member((V2Type){.properties = seen}, method) ||
          !contextual_method(c, field, receiver ? receiver : want, p->type))
        return TYPE_POISON;
      Property *copy = NEW(c->graph.arena, Property);
      *copy = *p;
      copy->next = seen;
      seen = copy;
      continue;
    }
    bool shorthand = node(c, field).kind == KShorthandPropertyAssignment;
    if ((!shorthand && node(c, field).kind != KPropertyAssignment) || node(c, field).child_count != (shorthand ? 1 : 2))
      return TYPE_POISON;
    uint32_t key = child(c, field, 0), value = shorthand ? key : child(c, field, 1);
    const char *name = node(c, key).kind == KStringLiteral ? slice(c, key, 1, 1) :
        node(c, key).kind == KIdentifier ? text(c, key) : NULL;
    if (!name || member((V2Type){.properties = seen}, name))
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
  if (inherited) {
    for (Property *p = target.properties; p; p = p->next) {
      if (member((V2Type){.properties = seen}, p->name))
        continue;
      V2Type sources = c->graph.types[inherited];
      for (uint32_t k = 0; k < (sources.kind == TYPE_UNION ? sources.count : 1); k++) {
        TypeId part = sources.kind == TYPE_UNION ? sources.members[k] : inherited;
        Property *q = instance_member(c, part, p->name);
        if ((!q && (!p->optional || member(c->graph.types[part], p->name))) || p->owner ||
            (q && (q->owner || (q->optional && !p->optional) || !accepts_argument(c, q->type, p->type, 0))))
          return TYPE_POISON;
      }
    }
    return want;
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
  TypeId contextual = without(c, want, TYPE_UNDEFINED);
  TypeId receiver = 0;
  if (node(c, i).kind == KArrowFunction && c->graph.types[contextual].kind == TYPE_DEFERRED) {
    TypeId callback = expand_alias(c, contextual);
    if (c->graph.types[callback].kind == TYPE_FUNCTION)
      contextual = callback;
  }
  if (c->graph.types[contextual].kind == TYPE_APPLICATION && node(c, i).kind == KObjectLiteralExpression) {
    receiver = contextual;
    TypeId shape = concrete_record(c, contextual, 0);
    if (shape == TYPE_POISON) {
      c->depth--;
      return decline(c, i, "unresolved contextual record"), TYPE_POISON;
    }
    want = want == contextual ? shape : pair(c, shape, TYPE_UNDEFINED);
    contextual = shape;
  }
  if (c->jsx_factory) {
    TypeId expanded = contextual;
    for (unsigned depth = 0; depth < 8; depth++) {
      TypeId next = contextual_union(c, expanded);
      if (next == expanded)
        break;
      expanded = next;
    }
    if (expanded != contextual) {
      want = contextual == want ? expanded : pair(c, expanded, TYPE_UNDEFINED);
      contextual = expanded;
    }
  }
  V2Type target = c->graph.types[contextual];
  TypeId result;
  if (target.kind == TYPE_UNION && node(c, i).kind == KArrowFunction) {
    TypeId callback = 0;
    for (unsigned k = 0; k < target.count; k++)
      if (c->graph.types[target.members[k]].kind == TYPE_FUNCTION) {
        if (callback) {
          callback = 0;
          break;
        }
        callback = target.members[k];
      }
    if (callback) {
      contextual = callback;
      target = c->graph.types[contextual];
    }
  }
  if (target.kind == TYPE_DEFERRED && target.literal && target.aliasCount == 2 &&
      (eq(target.literal, "Pick") || eq(target.literal, "Omit")) &&
      c->graph.types[target.aliasTypeArguments[0]].kind == TYPE_INDEXED &&
      c->graph.types[target.aliasTypeArguments[1]].kind == TYPE_INDEXED &&
      node(c, i).kind == KObjectLiteralExpression && suppressed_line(c, at)) {
    bool pick = eq(target.literal, "Pick");
    bool incompatible = pick && !node(c, i).child_count;
    if (!pick && node(c, i).child_count == 1 && node(c, child(c, i, 0)).kind == KSpreadAssignment) {
      TypeId spread = synth_expr(c, child(c, child(c, i, 0), 0));
      V2Type owner = c->graph.types[target.aliasTypeArguments[0]];
      incompatible = spread != TYPE_POISON && v2_relate(&c->graph, spread, owner.default_type) == REL_TRUE;
    }
    if (incompatible) {
      c->depth--;
      return diagnostic(c, at, 2322, "The initializer cannot supply the properties of the generic projection.");
    }
  }
  if (target.kind == TYPE_DEFERRED && target.parameter && node(c, i).kind == KObjectLiteralExpression) {
    TypeId expanded = expand_alias(c, contextual);
    V2Type shape = c->graph.types[expanded];
    if (shape.kind == TYPE_UNION || shape.kind == TYPE_RECORD) {
      c->depth--;
      return check_expr(c, i, expanded, at);
    }
    if (!node(c, i).child_count && shape.parameter && shape.aliasCount) {
      V2Type alias = c->graph.types[shape.parameter], body = c->graph.types[alias.base];
      V2Type source = c->graph.types[shape.aliasTypeArguments[0]];
      if (body.intersection && body.aliasCount == 2 && alias.aliasCount == 1) {
        V2Type map = c->graph.types[body.aliasTypeArguments[0]], empty = c->graph.types[body.aliasTypeArguments[1]];
        if (map.kind == TYPE_DEFERRED && map.aliasCount == 2 && empty.kind == TYPE_RECORD && !empty.properties &&
            !empty.base && !empty.signature && source.kind == TYPE_RECORD) {
          V2Type item = c->graph.types[map.aliasTypeArguments[1]];
          if (item.kind == TYPE_INDEXED && item.base == alias.parameter && item.parameter == map.aliasTypeArguments[0]) {
            c->depth--;
            return check_expr(c, i, shape.aliasTypeArguments[0], at);
          }
        }
      }
      if (body.kind == TYPE_DEFERRED && body.base == TYPE_OBJECT && body.aliasCount == 2 &&
          body.aliasSymbol < c->ast->nodes_len && node(c, body.aliasSymbol).kind == KMappedType &&
          node(c, body.aliasSymbol).child_count == 2 && alias.parameters && source.kind == TYPE_RECORD &&
          source.base && !source.properties && c->graph.types[body.aliasTypeArguments[0]].base == keys(c)) {
        uint32_t key = child(c, body.aliasSymbol, 0);
        if (node(c, key).child_count == 2 && node(c, child(c, key, 1)).kind == KTypeOperator &&
            c->graph.types[alias.parameters[0]].literal &&
            eq(text(c, child(c, child(c, key, 1), 0)), c->graph.types[alias.parameters[0]].literal)) {
          c->depth--;
          return contextual;
        }
      }
    }
  }
  if (target.kind == TYPE_DEFERRED && target.literal && eq(target.literal, "Partial") && target.aliasCount == 1 &&
      node(c, i).kind == KObjectLiteralExpression && !node(c, i).child_count &&
      c->graph.types[bound(c, target.aliasTypeArguments[0])].kind == TYPE_RECORD)
    result = contextual;
  else if ((target.kind == TYPE_APPLICATION || (target.kind == TYPE_RECORD && target.parameter)) && node(c, i).kind == KNewExpression) {
    TypeId expected = c->expected;
    c->expected = contextual;
    TypeId instance = synth_expr(c, i);
    c->expected = expected;
    result = accepts_argument(c, instance, contextual, 0) ? contextual : check_type(c, at, instance, contextual, false);
  }
  else if (target.kind == TYPE_PROMISE && node(c, i).kind == KNewExpression && node(c, i).child_count == 2 &&
      builtin(c, child(c, i, 0), "Promise")) {
    TypeId expected = c->expected;
    c->expected = contextual;
    result = synth_expr(c, i);
    c->expected = expected;
    result = check_type(c, at, result, want, false);
  } else if (target.kind == TYPE_UNIQUE && node(c, i).kind == KCallExpression && node(c, i).child_count == 1 &&
      builtin(c, child(c, i, 0), "Symbol"))
    result = contextual;
  else if (target.kind == TYPE_FUNCTION && target.signature->this_type && node(c, i).kind == KFunctionExpression)
    result = contextual_method(c, i, target.signature->this_type, contextual) ? contextual : TYPE_POISON;
  else if ((target.kind == TYPE_TUPLE && node(c, i).kind == KConditionalExpression) ||
      ((target.kind == TYPE_ARRAY || target.kind == TYPE_TUPLE || target.trailing_rest) && node(c, i).kind == KArrayLiteralExpression) ||
      (target.kind == TYPE_FUNCTION && node(c, i).kind == KArrowFunction) ||
      (target.kind == TYPE_RECORD && node(c, i).kind == KObjectLiteralExpression))
    result = initializer(c, i, contextual, at, receiver);
  else if (node(c, i).kind == KNewExpression && node(c, i).child_count == 1 &&
      target.kind == TYPE_COLLECTION && !target.readonly &&
      (eq(target.literal, "Set") || eq(target.literal, "Map") || eq(target.literal, "WeakMap")) && builtin(c, child(c, i, 0), target.literal))
    result = contextual;
  else
    result = initializer(c, i, want, at, receiver);
  c->depth--;
  if (result == TYPE_POISON)
    decline(c, i, "unsupported contextual initializer");
  return result;
}

static TypeId contextual_arrow(Checker *c, uint32_t i, Signature *sig) {
  uint32_t n = node(c, i).child_count;
  if (!sig || n < 2 || node(c, child(c, i, n - 2)).kind != KEqualsGreaterThanToken)
    return TYPE_POISON;
  Binding *saved = c->values;
  Signature *context = sig;
  if (sig->rest && sig->count == 1 && n > 3) {
    V2Type rest = c->graph.types[sig->parameters[0]];
    if (rest.kind == TYPE_DEFERRED && rest.parameter && c->graph.types[rest.parameter].kind == TYPE_ALIAS) {
      V2Type shape = c->graph.types[c->graph.types[rest.parameter].base];
      if (shape.conditional && shape.aliasTypeArguments[3] == TYPE_NEVER) {
        V2Type tuple = c->graph.types[shape.aliasTypeArguments[2]];
        if (tuple.kind == TYPE_DEFERRED && tuple.aliasCount == n - 2 && c->graph.types[tuple.base].kind == TYPE_ARRAY) {
          Signature *expanded = NEW(c->graph.arena, Signature);
          *expanded = *sig;
          expanded->count = tuple.aliasCount;
          expanded->parameters = tuple.aliasTypeArguments;
          sig = expanded;
        }
      }
    }
  }
  uint32_t start = node(c, child(c, i, 0)).kind == KAsyncKeyword;
  if (sig->rest && n > start + 2 && node(c, child(c, i, start)).kind == KParameter &&
      node(c, child(c, i, start)).child_count == 3 &&
      node(c, child(c, child(c, i, start), 0)).kind == KDotDotDotToken) {
    TypeId actual = typed_arrow(c, i, false);
    TypeId expected = v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = sig});
    return v2_relate(&c->graph, actual, expected) == REL_TRUE ? actual : TYPE_POISON;
  }
  if (n > 2 && node(c, child(c, i, 0)).kind == KParameter &&
      node(c, child(c, i, 0)).child_count == 2 && sig->count > 1 && !sig->generic && !sig->rest) {
    TypeId fn = synth_expr(c, i);
    TypeId expected = v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = sig});
    return v2_relate(&c->graph, fn, expected) == REL_TRUE ? fn : TYPE_POISON;
  }
  if (n == 3 && sig->count == 1 && sig->first_name && !sig->generic && !sig->rest) {
    uint32_t param = child(c, i, 0);
    if (node(c, param).kind == KParameter && node(c, param).child_count == 2 &&
        node(c, child(c, param, 0)).kind == KIdentifier) {
      TypeId actual = annotation(c, child(c, param, 1)), expected = sig->parameters[0];
      if (actual == TYPE_POISON)
        return TYPE_POISON;
      const char *name = text(c, child(c, param, 0));
      push(c, &c->values, name, actual, true);
      if (node(c, child(c, i, 2)).kind == KBlock) {
        c->values = saved;
        expected = resolve_context(c, expected);
        actual = resolve_context(c, actual);
        if (v2_relate(&c->graph, expected, actual) != REL_TRUE)
          return TYPE_POISON;
        TypeId fn = synth_expr(c, i);
        Signature *impl = c->graph.types[fn].signature;
        return impl && (sig->result == TYPE_VOID || v2_relate(&c->graph, impl->result, sig->result) == REL_TRUE)
            ? fn : TYPE_POISON;
      }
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
  bool async = node(c, child(c, i, 0)).kind == KAsyncKeyword;
  if (async && sig->result != TYPE_ANY && sig->result != TYPE_UNKNOWN && sig->result != TYPE_VOID &&
      c->graph.types[sig->result].kind != TYPE_PROMISE)
    return TYPE_POISON;
  uint32_t param_count = n - 2;
  if (param_count > (uint32_t)async && node(c, child(c, i, param_count - 1)).kind != KParameter) {
    TypeId result = expand_alias(c, annotation(c, child(c, i, --param_count)));
    if (result != sig->result) {
      TypeId expected_result = expand_alias(c, sig->result);
      if (v2_relate(&c->graph, result, expected_result) != REL_TRUE)
        return TYPE_POISON;
      Signature *explicit_sig = NEW(c->graph.arena, Signature);
      *explicit_sig = *sig;
      explicit_sig->result = result;
      sig = explicit_sig;
    }
  }
  param_count -= async;
  for (uint32_t j = 0; j < param_count; j++) {
    uint32_t param = child(c, i, j + async);
    if (node(c, param).kind != KParameter || j >= sig->count)
      return TYPE_POISON;
    uint32_t arity = node(c, param).child_count;
    bool rest = arity == 2 && node(c, child(c, param, 0)).kind == KDotDotDotToken;
    if (!rest && arity == 1 && node(c, child(c, param, 0)).kind == KArrayBindingPattern) {
      if (!bind_tuple(c, child(c, param, 0), sig->parameters[j], false))
        return TYPE_POISON;
      continue;
    }
    if (!rest && arity == 1 && node(c, child(c, param, 0)).kind == KObjectBindingPattern) {
      uint32_t pattern = child(c, param, 0);
      TypeId input = resolve_context(c, sig->parameters[j]);
      V2Type entry = c->graph.types[input];
      if (entry.kind == TYPE_RECORD) {
        for (uint32_t k = 0; k < node(c, pattern).child_count; k++) {
          uint32_t element = child(c, pattern, k);
          if (node(c, element).kind != KBindingElement || node(c, element).child_count != 1)
            return TYPE_POISON;
          uint32_t id = child(c, element, 0);
          Property *p = member(entry, text(c, id));
          if (!p || p->owner || node(c, id).kind != KIdentifier)
            return TYPE_POISON;
          push(c, &c->values, p->name, p->type, false);
          track(c, c->values, id, PARAMETER);
        }
        continue;
      }
      if (entry.kind != TYPE_LIB || !numeric_array(entry.literal) || node(c, pattern).child_count != 1)
        return TYPE_POISON;
      uint32_t element = child(c, pattern, 0);
      if (node(c, element).kind != KBindingElement || node(c, element).child_count != 1)
        return TYPE_POISON;
      uint32_t id = child(c, element, 0);
      if (!eq(text(c, id), "length"))
        return TYPE_POISON;
      push(c, &c->values, text(c, id), TYPE_NUMBER, false);
      track(c, c->values, id, PARAMETER);
      continue;
    }
    bool optional = arity == 2 && node(c, child(c, param, 1)).kind == KQuestionToken;
    if (!rest && !optional && arity == 2 && node(c, child(c, param, 0)).kind == KIdentifier) {
      TypeId type = expand_alias(c, annotation(c, child(c, param, 1)));
      TypeId expected = expand_alias(c, sig->parameters[j]);
      if (type == TYPE_POISON || (v2_relate(&c->graph, expected, type) != REL_TRUE &&
          !(sig->ambient && v2_relate(&c->graph, type, expected) == REL_TRUE)))
        return TYPE_POISON;
      push(c, &c->values, text(c, child(c, param, 0)), type, false);
      track(c, c->values, child(c, param, 0), PARAMETER);
      continue;
    }
    if ((!rest && !optional && arity != 1) || node(c, child(c, param, rest)).kind != KIdentifier)
      return TYPE_POISON;
    TypeId type = sig->parameters[j];
    if (c->jsx_factory)
      type = resolve_context(c, type);
    if (rest && sig->rest && j + 1 == sig->count && param_count == j + 1) {
      V2Type seq = c->graph.types[bound(c, type)];
      if (seq.kind != TYPE_ARRAY && !(seq.kind == TYPE_DEFERRED && c->graph.types[seq.base].kind == TYPE_ARRAY))
        return TYPE_POISON;
    } else if (rest) {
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
    track(c, c->values, child(c, param, rest), PARAMETER);
  }
  uint32_t body = child(c, i, n - 1);
  bool nested = c->in_function, outer_async = c->async;
  c->async = async;
  TypeId expected = c->expected, inferred = c->inferred;
  FlowNode *flow_before = c->flow;
  c->in_function = true;
  c->expected = sig->result == TYPE_VOID ? TYPE_ANY : sig->result;
  if (async)
    c->expected = awaited(c, c->expected);
  c->inferred = TYPE_NEVER;
  bool ok;
  if (node(c, body).kind == KBlock)
    ok = statement(c, body) && (c->terminated || sig->result == TYPE_ANY || sig->result == TYPE_VOID ||
        v2_relate(&c->graph, TYPE_VOID, sig->result) == REL_TRUE);
  else {
    Report **before = c->tail;
    ok = check_expr(c, body, c->expected, body) != TYPE_POISON;
    if (ok && *before && (*before)->code == 2322)
      related(c, *before, sig->origin, 6502, "The expected type comes from the return type of this signature.");
  }
  c->flow = flow_before;
  c->values = saved;
  c->expected = expected;
  c->inferred = inferred;
  c->in_function = nested;
  c->async = outer_async;
  c->terminated = false;
  return ok ? v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = context}) : TYPE_POISON;
}

static TypeId reduce_call(Checker *c, uint32_t i, TypeId array) {
  V2Type t = c->graph.types[array];
  bool explicit_type = node(c, i).child_count == 4;
  uint32_t callback = child(c, i, 1 + explicit_type);
  if (t.kind != TYPE_ARRAY || node(c, callback).kind != KArrowFunction)
    return TYPE_POISON;
  bool seeded = node(c, i).child_count > 2;
  uint32_t init = seeded ? child(c, i, 2 + explicit_type) : callback;
  bool empty = node(c, init).kind == KArrayLiteralExpression && !node(c, init).child_count;
  TypeId seed = !seeded ? t.base : explicit_type ? annotation(c, child(c, i, 1)) :
      empty && c->graph.types[c->expected].kind == TYPE_ARRAY ? c->expected : widen(c, synth_expr(c, init));
  if (explicit_type && check_expr(c, init, seed, init) == TYPE_POISON)
    return TYPE_POISON;
  if (seed == TYPE_POISON)
    return TYPE_POISON;
  Signature *sig = NEW(c->graph.arena, Signature);
  sig->count = sig->required = 4;
  sig->parameters = alloc_zero(c->graph.arena, 4 * sizeof *sig->parameters);
  sig->parameters[2] = TYPE_NUMBER;
  sig->parameters[3] = array;
  sig->parameters[0] = sig->result = seed;
  sig->parameters[1] = t.base;
  return contextual_arrow(c, callback, sig) == TYPE_POISON ? TYPE_POISON : seed;
}

static bool overlaps_branch(Checker *c, TypeId source, TypeId target, unsigned depth) {
  if (depth >= 16)
    return false;
  V2Type a = c->graph.types[source], b = c->graph.types[target];
  if (a.kind == TYPE_UNION || b.kind == TYPE_UNION) {
    bool left = a.kind == TYPE_UNION;
    V2Type u = left ? a : b;
    for (uint32_t k = 0; k < u.count; k++)
      if (overlaps_branch(c, left ? u.members[k] : source, left ? target : u.members[k], depth + 1))
        return true;
    return false;
  }
  if (b.kind == TYPE_DEFERRED && b.literal && eq(b.literal, "mutable projection") &&
      a.kind == TYPE_RECORD && a.base == TYPE_UNKNOWN && !a.properties && !a.signature)
    return true;
  if (a.kind == TYPE_RECORD && !a.base && !a.properties && !a.signature && b.kind == TYPE_DEFERRED && b.base == TYPE_OBJECT)
    return true;
  if (a.kind == TYPE_DEFERRED && b.kind == TYPE_DEFERRED && a.parameter && a.parameter == b.parameter &&
      a.aliasCount == 1 && b.aliasCount == 1 && a.aliasTypeArguments[0] == TYPE_ANY && expand_alias(c, source) == TYPE_ANY)
    return true;
  /* An unknown numeric depth includes the unflattened element. */
  if (a.kind == TYPE_DEFERRED && a.literal && eq(a.literal, "FlatArray") && a.aliasCount == 2 &&
      a.aliasTypeArguments[1] == TYPE_NUMBER && c->graph.types[a.aliasTypeArguments[0]].kind == TYPE_ARRAY)
    return overlaps_branch(c, c->graph.types[a.aliasTypeArguments[0]].base, target, depth + 1);
  if (a.kind == TYPE_ARRAY && b.kind == TYPE_ARRAY)
    return overlaps_branch(c, a.base, b.base, depth + 1);
  if (b.kind == TYPE_DEFERRED && b.parameter) {
    V2Type alias = c->graph.types[b.parameter];
    TypeId body = alias.base;
    if (body && alias.parameters && alias.aliasCount == b.aliasCount && b.aliasCount > 1) {
      TypeMapper *map = alloc_zero(c->graph.arena, b.aliasCount * sizeof *map);
      for (uint32_t j = 0; j < b.aliasCount; j++)
        map[j] = (TypeMapper){alias.parameters[j], b.aliasTypeArguments[j], j ? &map[j - 1] : NULL};
      /* For an unresolved conditional, prove that every alternative fits
         the source array before testing the final array branch. */
      for (unsigned k = depth; k < 16 && c->graph.types[body].conditional; k++) {
        V2Type branch = c->graph.types[body];
        V2Type shape = c->graph.types[branch.aliasTypeArguments[2]];
        if (a.kind != TYPE_ARRAY || shape.kind != TYPE_TUPLE || shape.optional_count)
          return false;
        for (uint32_t j = 0; j < shape.count; j++)
          if (v2_instantiate(&c->graph, shape.members[j], map[b.aliasCount - 1]) != a.base)
            return false;
        body = branch.aliasTypeArguments[3];
      }
      body = v2_instantiate(&c->graph, body, map[b.aliasCount - 1]);
    }
    if (alias.parameter && b.aliasCount == 1 && b.aliasTypeArguments[0] == source &&
        overlaps_branch(c, alias.parameter, body, depth + 1))
      return true;
    return body && overlaps_branch(c, source, body, depth + 1);
  }
  if (a.kind == TYPE_PARAMETER && source == target)
    return true;
  if (b.kind == TYPE_DEFERRED && b.aliasCount == 4)
    return overlaps_branch(c, source, b.aliasTypeArguments[2], depth + 1) ||
           overlaps_branch(c, source, b.aliasTypeArguments[3], depth + 1);
  return a.kind == TYPE_APPLICATION && b.kind == TYPE_APPLICATION && a.base == b.base;
}

/* Reject an assertion against a union only when the other alternatives
   have a conflicting required field. A failed relation alone is inconclusive. */
static bool conflicting_field(Checker *c, V2Type source, V2Type target) {
  if (source.kind != TYPE_APPLICATION || target.kind != TYPE_APPLICATION)
    return false;
  V2Type other = c->graph.types[target.base];
  for (Property *p = c->graph.types[source.base].properties; p; p = p->next) {
    Property *q = member(other, p->name);
    if (!q || q->optional || p->owner || q->owner)
      continue;
    V2Type a = c->graph.types[p->type], b = c->graph.types[q->type];
    if ((a.kind == TYPE_LITERAL && b.kind == TYPE_LITERAL && a.base == b.base && !eq(a.literal, b.literal)) ||
        (p->type == TYPE_UNDEFINED && (b.kind == TYPE_ARRAY || b.kind == TYPE_TUPLE || b.trailing_rest)))
      return true;
  }
  return false;
}

static bool compatible_assertion(Checker *c, TypeId source, TypeId target) {
  V2Type from = c->graph.types[source], to = c->graph.types[target];
  if (from.kind == TYPE_FUNCTION && to.kind == TYPE_FUNCTION && from.signature && to.signature &&
      from.signature->implementation && from.signature->overload && !from.signature->generic &&
      from.signature->rest && to.signature->rest && !to.signature->generic && !to.signature->overload) {
    Signature *implementation = NEW(c->graph.arena, Signature);
    *implementation = *from.signature;
    implementation->overload = NULL;
    TypeId fn = v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = implementation});
    if (v2_relate(&c->graph, fn, target) == REL_TRUE && v2_relate(&c->graph, target, fn) == REL_TRUE)
      return true;
  }
  if (from.kind == TYPE_FUNCTION && to.kind == TYPE_FUNCTION && from.signature && to.signature &&
      from.signature->overload && to.signature->rest && !to.signature->generic && !to.signature->overload &&
      to.signature->count && c->graph.types[to.signature->parameters[to.signature->count - 1]].kind == TYPE_ARRAY &&
      c->graph.types[to.signature->parameters[to.signature->count - 1]].base == TYPE_UNKNOWN) {
    Signature *dst = to.signature;
    for (Signature *src = from.signature->overload; src; src = src->overload) {
      if (src->rest || src->required < dst->required || src->count < dst->count - 1 || !src->result ||
          v2_relate(&c->graph, src->result, dst->result) != REL_TRUE)
        continue;
      bool compatible = true;
      for (uint32_t k = 0; k + 1 < dst->count; k++)
        if (v2_relate(&c->graph, src->parameters[k], dst->parameters[k]) != REL_TRUE)
          compatible = false;
      if (compatible)
        return true;
    }
  }
  if (to.kind == TYPE_DEFERRED && to.literal && eq(to.literal, "FlatArray") && to.aliasCount == 2 &&
      c->graph.types[to.aliasTypeArguments[0]].base == source && from.kind == TYPE_PARAMETER &&
      c->graph.types[to.aliasTypeArguments[1]].kind == TYPE_PARAMETER)
    return true;
  if (from.kind == TYPE_ARRAY && to.kind == TYPE_ARRAY && !from.readonly && from.base == TYPE_STRING &&
      c->graph.types[to.base].kind == TYPE_PARAMETER && compatible_assertion(c, from.base, to.base))
    return true;
  if (source == TYPE_STRING && to.kind == TYPE_PARAMETER) {
    V2Type constraint = c->graph.types[bound(c, target)];
    if (constraint.kind == TYPE_DEFERRED && constraint.literal && eq(constraint.literal, "keyof") &&
        constraint.aliasCount == 1 && c->graph.types[constraint.aliasTypeArguments[0]].kind == TYPE_PARAMETER)
      return true;
  }
  if (from.kind == TYPE_RECORD && !from.properties && !from.base && !from.signature &&
      to.kind == TYPE_RECORD && to.parameter && to.base && !to.properties && !to.signature)
    return true;
  if (from.kind == TYPE_UNION && to.kind == TYPE_FUNCTION && to.signature && to.signature->result == TYPE_UNKNOWN) {
    Signature *dst = to.signature;
    for (uint32_t k = 0; k < from.count; k++) {
      Signature *src = c->graph.types[from.members[k]].signature;
      if (!src || src->rest || src->overload || src->required > dst->required || src->count > dst->count)
        return false;
      for (uint32_t j = 0; j < src->count; j++) {
        TypeId a = src->parameters[j], b = dst->parameters[j];
        if (b == TYPE_UNKNOWN || accepts_argument(c, a, b, 0) || accepts_argument(c, b, a, 0))
          continue;
        Signature *x = c->graph.types[a].signature, *y = c->graph.types[b].signature;
        if (!x || !y || x->count != 1 || y->count != 1 || y->parameters[0] != TYPE_UNKNOWN ||
            y->result != TYPE_UNKNOWN || !accepts_argument(c, x->result, x->parameters[0], 0))
          return false;
      }
    }
    return true;
  }
  if (from.kind == TYPE_RECORD && !from.properties && !from.base && to.kind == TYPE_DEFERRED &&
      to.literal && eq(to.literal, "Pick") && to.aliasCount == 2)
    return true;
  if (from.kind == TYPE_RECORD && !from.properties && !from.base && to.kind == TYPE_PARAMETER &&
      bound(c, target) == TYPE_OBJECT)
    return true;
  if (from.kind == TYPE_RECORD && !from.properties && !from.base && to.kind == TYPE_DEFERRED &&
      to.aliasCount == 2 && to.aliasSymbol < c->ast->nodes_len && node(c, to.aliasSymbol).kind == KMappedType)
    return true;
  if (to.kind == TYPE_DEFERRED && to.literal && eq(to.literal, "Omit") && to.aliasCount == 2 &&
      to.aliasTypeArguments[0] == source)
    return true;
  if (to.kind == TYPE_DEFERRED && !to.parameter && to.aliasCount == 1 && to.aliasSymbol < c->ast->nodes_len &&
      node(c, to.aliasSymbol).kind == KTypeOperator && !strncmp(text(c, to.aliasSymbol), "keyof", 5) &&
      v2_relate(&c->graph, source, keys(c)) == REL_TRUE)
    return true;
  if (from.kind == TYPE_ARRAY && to.kind == TYPE_ARRAY && c->graph.types[to.base].kind == TYPE_DEFERRED &&
      !c->graph.types[to.base].parameter && c->graph.types[to.base].aliasCount == 1)
    return compatible_assertion(c, from.base, to.base);
  if (from.kind == TYPE_ARRAY && to.kind == TYPE_ARRAY && c->graph.types[to.base].kind == TYPE_PARAMETER &&
      bound(c, to.base) == keys(c) && v2_relate(&c->graph, from.base, keys(c)) == REL_TRUE)
    return true;
  if (from.kind == TYPE_RECORD && !from.properties && !from.base && to.kind == TYPE_RECORD &&
      !to.properties && to.parameter && bound(c, to.parameter) == keys(c) && to.base)
    return true;
  if (from.kind == TYPE_ARRAY && to.kind == TYPE_RECORD && to.properties && !to.properties->next &&
      eq(to.properties->name, "length") && to.properties->type == TYPE_NUMBER)
    return true;
  if (from.kind == TYPE_RECORD && !from.properties && !from.base && to.kind == TYPE_RECORD && to.parameter &&
      to.base && v2_relate(&c->graph, TYPE_UNDEFINED, to.base) == REL_TRUE)
    return true;
  if (from.kind == TYPE_ARRAY && to.kind == TYPE_ARRAY && overlaps_branch(c, from.base, to.base, 0))
    return true;
  if (from.kind == TYPE_ARRAY && to.kind == TYPE_PARAMETER && c->graph.types[bound(c, target)].kind == TYPE_ARRAY &&
      v2_relate(&c->graph, source, bound(c, target)) == REL_TRUE)
    return true;
  if (from.kind == TYPE_PARAMETER && to.kind == TYPE_ARRAY && to.readonly) {
    V2Type tuple = c->graph.types[bound(c, source)];
    if (tuple.kind == TYPE_DEFERRED && tuple.readonly && c->graph.types[tuple.base].kind == TYPE_ARRAY) {
      V2Type elements = c->graph.types[c->graph.types[tuple.base].base];
      for (uint32_t k = 0; k < (elements.kind == TYPE_UNION ? elements.count : 1); k++) {
        V2Type element = elements.kind == TYPE_UNION ? c->graph.types[elements.members[k]] : elements;
        V2Type alias = c->graph.types[element.parameter];
        V2Type body = c->graph.types[alias.base];
        if (element.kind != TYPE_DEFERRED || !body.conditional || body.aliasTypeArguments[0] != TYPE_UNKNOWN ||
            body.aliasTypeArguments[2] != to.base)
          return false;
      }
      return true;
    }
  }
  if (from.intersection && from.aliasCount == 2 && to.kind == TYPE_PARAMETER) {
    V2Type rest = c->graph.types[from.aliasTypeArguments[1]];
    if (rest.literal && eq(rest.literal, "Omit") && rest.aliasCount == 2 && rest.aliasTypeArguments[0] == target) {
      V2Type domain = c->graph.types[rest.aliasTypeArguments[1]];
      if (domain.aliasCount == 1 && domain.aliasTypeArguments[0] == from.aliasTypeArguments[0])
        return true;
    }
  }
  if (from.intersection && to.kind == TYPE_DEFERRED && to.parameter && to.aliasCount) {
    V2Type alias = c->graph.types[to.parameter], body = c->graph.types[alias.base];
    if (body.intersection && alias.parameters && alias.aliasCount == to.aliasCount)
      for (uint32_t k = 0; k < body.aliasCount; k++)
        for (uint32_t j = 0; j < alias.aliasCount; j++)
          if (body.aliasTypeArguments[k] == alias.parameters[j] && to.aliasTypeArguments[j] == from.aliasTypeArguments[0])
            return true;
  }
  if (from.kind == TYPE_PROMISE && to.kind == TYPE_PROMISE &&
      c->graph.types[to.base].kind == TYPE_DEFERRED && c->graph.types[from.base].kind == TYPE_ARRAY)
    return compatible_assertion(c, from.base, to.base);
  if (from.kind == TYPE_ARRAY && to.kind == TYPE_DEFERRED && to.parameter) {
    V2Type body = c->graph.types[c->graph.types[to.parameter].base];
    if (body.kind == TYPE_DEFERRED && body.parameter)
      body = c->graph.types[c->graph.types[body.parameter].base];
    if (body.conditional && body.aliasTypeArguments[2] == body.aliasTypeArguments[0]) {
      V2Type test = c->graph.types[body.aliasTypeArguments[1]], fallback = c->graph.types[body.aliasTypeArguments[3]];
      if (test.trailing_rest && fallback.kind == TYPE_TUPLE && !fallback.count &&
          projection_domain(c, body.aliasTypeArguments[1], TYPE_NUMBER, 0) == from.base)
        return true;
    }
    for (unsigned k = 0; k < 16 && body.conditional; k++) {
      V2Type yes = c->graph.types[body.aliasTypeArguments[2]];
      if (yes.literal && eq(yes.literal, "mutable projection") && yes.aliasCount == 2 &&
          c->graph.types[yes.aliasTypeArguments[1]].parameter == to.parameter &&
          c->graph.types[from.base].parameter == to.parameter &&
          projection_domain(c, yes.default_type, TYPE_NUMBER, 0) != TYPE_POISON)
        return true;
      body = c->graph.types[body.aliasTypeArguments[3]];
    }
  }
  if (to.kind == TYPE_DEFERRED && to.parameter && to.aliasCount &&
      c->graph.types[to.aliasTypeArguments[0]].kind == TYPE_PARAMETER && overlaps_branch(c, source, target, 0))
    return true;
  if ((source == TYPE_STRINGS || (from.kind == TYPE_ARRAY && from.base == TYPE_STRING)) && to.kind == TYPE_ARRAY &&
      (v2_relate(&c->graph, to.base, TYPE_STRING) == REL_TRUE || v2_relate(&c->graph, TYPE_STRING, to.base) == REL_TRUE))
    return true;
  if (from.kind == TYPE_UNION && to.kind == TYPE_UNION) {
    bool overlap = false;
    for (uint32_t k = 0; k < from.count; k++) {
      TypeId part = from.members[k];
      if (v2_relate(&c->graph, part, target) == REL_TRUE)
        overlap = true;
      else if (!c->graph.types[part].signature)
        return false;
    }
    if (overlap)
      return true;
  }
  if (from.kind == TYPE_RECORD && from.signature && !from.base && to.kind == TYPE_FUNCTION && to.signature) {
    Signature *a = from.signature, *b = to.signature;
    if (a->rest && b->rest && a->count == 1 && b->count == 1 && !a->generic && !b->generic && !a->overload &&
        !b->overload && a->result == TYPE_UNKNOWN && (!a->this_type || a->this_type == TYPE_UNKNOWN) &&
        v2_relate(&c->graph, bound(c, b->parameters[0]), a->parameters[0]) == REL_TRUE)
      return true;
  }
  if (from.kind == TYPE_RECORD && to.kind == TYPE_RECORD && from.signature && to.signature &&
      from.properties && to.properties && !from.base && !to.base && !to.construct && !to.number_index) {
    for (Property *p = to.properties; p; p = p->next) {
      Property *q = member(from, p->name);
      if (!q || q->owner || p->owner || q->optional || v2_relate(&c->graph, q->type, p->type) != REL_TRUE)
        return false;
    }
    V2Type signature = {.kind = TYPE_FUNCTION, .signature = to.signature};
    return v2_relate(&c->graph, source, v2_type(&c->graph, signature)) == REL_TRUE;
  }
  if (from.kind == TYPE_FUNCTION && to.kind == TYPE_RECORD && to.signature && !to.base) {
    V2Type callable = to;
    callable.properties = NULL;
    TypeId signature = v2_type(&c->graph, callable);
    if (v2_relate(&c->graph, source, signature) == REL_TRUE)
      return true;
  }
  if (from.kind == TYPE_LIB && eq(from.literal, "JsonWebKey") && to.kind == TYPE_RECORD &&
      !to.signature && member(to, "kty") && member(to, "alg")) {
    for (Property *p = to.properties; p; p = p->next)
      if (!p->optional || p->owner)
        return false;
    return true;
  }
  if (from.kind == TYPE_LIB && to.kind == TYPE_RECORD && to.base == source)
    return true;
  if (from.kind == TYPE_UNION && to.kind == TYPE_RECORD && !to.signature) {
    for (uint32_t k = 0; k < from.count; k++)
      if (v2_relate(&c->graph, from.members[k], target) == REL_TRUE ||
          v2_relate(&c->graph, target, from.members[k]) == REL_TRUE)
        return true;
  }
  if (from.kind == TYPE_RECORD && to.kind == TYPE_RECORD && !from.base && !to.base &&
      from.properties && to.properties && !from.signature && !to.signature) {
    bool valid = true;
    for (Property *p = from.properties; valid && p; p = p->next) {
      Property *q = member(to, p->name);
      if (!q || q->owner || p->owner) {
        valid = false;
        break;
      }
      V2Type src = c->graph.types[p->type], dst = c->graph.types[without(c, q->type, TYPE_UNDEFINED)];
      if (src.kind != TYPE_RECORD || !src.base || dst.kind != TYPE_RECORD || !dst.base || !dst.parameter ||
          (!accepts_argument(c, src.base, dst.base, 0) && !(c->graph.types[dst.base].kind == TYPE_UNION &&
            v2_relate(&c->graph, src.base, dst.base) == REL_TRUE))) {
        valid = false;
        break;
      }
      for (Property *field = src.properties; field; field = field->next)
        if (!accepts_argument(c, field->type, dst.base, 0) &&
            !(widen(c, field->type) == TYPE_STRING && ((dst.base == TYPE_STRING) ||
              (literal_key(c, field->type) && accepts_argument(c, string_type(c, TYPE_LITERAL, literal_key(c, field->type)), dst.base, 0)))))
          valid = false;
    }
    if (valid)
      return true;
  }
  if (from.kind == TYPE_RECORD && !from.fresh && to.kind == TYPE_RECORD && !from.signature && !to.signature &&
      !from.base && !to.base && from.properties && to.properties) {
    bool common = false;
    for (Property *p = from.properties; p; p = p->next) {
      Property *q = member(to, p->name);
      if (!q)
        continue;
      if (p->owner != q->owner || (v2_relate(&c->graph, p->type, q->type) != REL_TRUE &&
          v2_relate(&c->graph, q->type, p->type) != REL_TRUE &&
          (!p->optional || v2_relate(&c->graph, without(c, p->type, TYPE_UNDEFINED), q->type) != REL_TRUE)))
        return false;
      common = true;
    }
    if (common)
      return true;
  }
  if (from.kind == TYPE_RECORD && from.fresh && from.properties && to.kind == TYPE_RECORD && !to.signature) {
    for (Property *p = from.properties; p; p = p->next) {
      Property *q = member(to, p->name);
      if (!q || q->owner || v2_relate(&c->graph, p->type, q->type) != REL_TRUE)
        return false;
    }
    return true;
  }
  if (from.kind == TYPE_RECORD && from.fresh && to.kind == TYPE_PARAMETER && c->graph.types[to.base].kind == TYPE_RECORD)
    return v2_relate(&c->graph, source, to.base) == REL_TRUE ||
           v2_relate(&c->graph, to.base, source) == REL_TRUE;
  if (from.kind == TYPE_FUNCTION && to.kind == TYPE_PARAMETER && unrestricted_union(c, to.base) &&
      from.signature && from.signature->rest && from.signature->count == 1 && from.signature->result == TYPE_ANY &&
      c->graph.types[from.signature->parameters[0]].base == TYPE_ANY)
    return true;
  if (source != TYPE_POISON && to.kind == TYPE_PARAMETER && to.base == TYPE_UNKNOWN)
    return true;
  if (from.kind == TYPE_PARAMETER && (from.base == TYPE_UNKNOWN || from.base == TYPE_ANY))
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

/* Resolve T extends Shape ? (T[K] extends Fn ? ReturnType<T[K]> :
   T[K]) : undefined when the property has a concrete non-callable type. */
/* An intersection requires every constituent, a union permits any arm. */
static bool missing_requirement(Checker *c, V2Type source, TypeId pattern, unsigned depth) {
  if (depth >= 16)
    return false;
  V2Type t = c->graph.types[pattern];
  if (t.kind == TYPE_UNION) {
    for (uint32_t j = 0; j < t.count; j++)
      if (!missing_requirement(c, source, t.members[j], depth + 1))
        return false;
    return t.count != 0;
  }
  if (t.kind == TYPE_DEFERRED && t.intersection) {
    for (uint32_t j = 0; j < t.aliasCount; j++)
      if (missing_requirement(c, source, t.aliasTypeArguments[j], depth + 1))
        return true;
  }
  if (t.kind == TYPE_DEFERRED && t.parameter && c->graph.types[t.parameter].kind == TYPE_ALIAS)
    return missing_requirement(c, source, c->graph.types[t.parameter].base, depth + 1);
  if (t.kind == TYPE_APPLICATION)
    t = c->graph.types[t.base];
  if (t.kind == TYPE_RECORD)
    for (Property *p = t.properties; p; p = p->next)
      if (!p->optional && !p->owner && !member(source, p->name))
        return true;
  return false;
}

static TypeId conditional_property(Checker *c, V2Type ref) {
  V2Type alias = c->graph.types[ref.parameter], test = c->graph.types[alias.base];
  if (ref.aliasCount != 1 || !test.conditional || test.aliasTypeArguments[0] != alias.parameter ||
      test.aliasTypeArguments[3] != TYPE_UNDEFINED)
    return TYPE_POISON;
  TypeId source = ref.aliasTypeArguments[0];
  V2Type options = c->graph.types[source];
  if (excluded_by_shape(c, source, test.aliasTypeArguments[1]))
    return TYPE_UNDEFINED;
  V2Type branch = c->graph.types[test.aliasTypeArguments[2]];
  if (!branch.conditional || c->graph.types[branch.aliasTypeArguments[1]].kind != TYPE_FUNCTION)
    return TYPE_POISON;
  V2Type field = c->graph.types[branch.aliasTypeArguments[0]], other = c->graph.types[branch.aliasTypeArguments[3]];
  if (field.kind != TYPE_INDEXED || other.kind != TYPE_INDEXED || field.parameter != other.parameter ||
      field.base != other.base || c->graph.types[field.parameter].kind != TYPE_LITERAL)
    return TYPE_POISON;
  if (c->graph.types[field.parameter].base != TYPE_STRING)
    return TYPE_POISON;
  TypeId result = TYPE_NEVER;
  const char *name = c->graph.types[field.parameter].literal;
  for (uint32_t j = 0; j < (options.kind == TYPE_UNION ? options.count : 1); j++) {
    TypeId part = options.kind == TYPE_UNION ? options.members[j] : source;
    V2Type owner = c->graph.types[part];
    if (owner.kind != TYPE_APPLICATION)
      return TYPE_POISON;
    Property *p = instance_member(c, part, name);
    if (p && v2_relate(&c->graph, part, test.aliasTypeArguments[1]) == REL_TRUE &&
        (p->type == TYPE_UNKNOWN || p->type == TYPE_STRING || p->type == TYPE_NUMBER || p->type == TYPE_BOOLEAN))
      result = pair(c, result, p->type);
    else if (!p && !c->graph.types[owner.base].incomplete && !member(c->graph.types[owner.base], name)) {
      V2Type shapes = c->graph.types[test.aliasTypeArguments[1]];
      for (uint32_t k = 0; k < (shapes.kind == TYPE_UNION ? shapes.count : 1); k++) {
        TypeId shape = shapes.kind == TYPE_UNION ? shapes.members[k] : test.aliasTypeArguments[1];
        Property *required = instance_member(c, shape, name);
        if (!required || required->optional)
          return TYPE_POISON;
      }
      result = pair(c, result, TYPE_UNDEFINED);
    } else
      return TYPE_POISON;
  }
  return result;
}

/* A homomorphic -readonly map over an array projects its numeric
   element, including when the input is a union of readonly and mutable arrays. */
static TypeId mapped_array(Checker *c, V2Type alias, TypeId source) {
  V2Type body = c->graph.types[alias.base], input = c->graph.types[source];
  if (!body.literal || !eq(body.literal, "mutable projection") || !alias.parameters ||
      alias.aliasCount != 1 || body.default_type != alias.parameters[0])
    return TYPE_POISON;
  V2Type op = c->graph.types[body.aliasTypeArguments[1]];
  TypeId result = TYPE_NEVER;
  for (uint32_t k = 0; k < (input.kind == TYPE_UNION ? input.count : 1); k++) {
    V2Type part = input.kind == TYPE_UNION ? c->graph.types[input.members[k]] : input;
    if (part.kind == TYPE_DEFERRED && part.literal && eq(part.literal, "Readonly") && part.aliasCount == 1)
      part = c->graph.types[part.aliasTypeArguments[0]];
    if (part.kind != TYPE_ARRAY)
      return TYPE_POISON;
    op.aliasTypeArguments = NEW(c->graph.arena, TypeId);
    op.aliasTypeArguments[0] = part.base;
    TypeId element = concrete_projection(c, v2_type(&c->graph, op), 0);
    if (element == TYPE_POISON)
      return TYPE_POISON;
    result = pair(c, result, array_of(c, element));
  }
  return result;
}

static TypeId expand_alias(Checker *c, TypeId id) {
  V2Type ref = c->graph.types[id];
  if (ref.kind != TYPE_DEFERRED || !ref.parameter)
    return id;
  V2Type alias = c->graph.types[ref.parameter];
  V2Type body = c->graph.types[alias.base];
  if (ref.aliasCount == 1 && alias.parameter && body.kind == TYPE_DEFERRED && body.parameter &&
      body.aliasCount == 1 && c->graph.types[body.aliasTypeArguments[0]].kind == TYPE_RECORD &&
      ref.aliasTypeArguments[0] == TYPE_UNDEFINED) {
    V2Type wrapper = c->graph.types[body.parameter], shape = c->graph.types[wrapper.base];
    if (shape.intersection && shape.aliasCount == 2) {
      V2Type map = c->graph.types[shape.aliasTypeArguments[0]], empty = c->graph.types[shape.aliasTypeArguments[1]];
      if (map.aliasCount == 2 && empty.kind == TYPE_RECORD && !empty.properties && !empty.base &&
          c->graph.types[map.aliasTypeArguments[1]].kind == TYPE_INDEXED &&
          c->graph.types[map.aliasTypeArguments[1]].base == wrapper.parameter)
        return v2_instantiate(&c->graph, body.aliasTypeArguments[0], (TypeMapper){alias.parameter, TYPE_UNDEFINED});
    }
  }
  if (ref.aliasCount == 1 && alias.parameter && body.kind == TYPE_INDEXED) {
    TypeId value = dictionary_values(c, alias, ref.aliasTypeArguments[0]);
    if (value != TYPE_POISON)
      return value;
  }
  if (ref.aliasCount == 1 && alias.parameter && body.conditional &&
      body.aliasTypeArguments[0] == alias.parameter) {
    TypeId input = ref.aliasTypeArguments[0];
    V2Type pattern = c->graph.types[body.aliasTypeArguments[1]];
    if (body.aliasTypeArguments[2] == TYPE_NEVER && body.aliasTypeArguments[3] == alias.parameter &&
        (body.aliasTypeArguments[1] == TYPE_NULL || body.aliasTypeArguments[1] == TYPE_UNDEFINED ||
         (pattern.kind == TYPE_UNION && pattern.count == 2 &&
          without(c, without(c, body.aliasTypeArguments[1], TYPE_NULL), TYPE_UNDEFINED) == TYPE_NEVER)) &&
        concrete_projection(c, input, 0) == TYPE_UNKNOWN)
      return TYPE_UNKNOWN;
    Signature *test = pattern.signature;
    if (pattern.kind == TYPE_FUNCTION && test && test->predicate && test->count == 1 &&
        test->parameters[0] == TYPE_ANY && c->graph.types[test->predicate].inferred &&
        body.aliasTypeArguments[2] == test->predicate && body.aliasTypeArguments[3] == TYPE_UNKNOWN &&
        c->annotation_depth < 32) {
      c->annotation_depth++;
      TypeId fn = expand_alias(c, input);
      c->annotation_depth--;
      Signature *sig = c->graph.types[fn].signature;
      if (sig && sig->count == 1 && !sig->generic && !sig->overload && sig->predicate)
        return sig->predicate;
    }
    TypeId domain = retained_domain(c, ref);
    if (domain != TYPE_POISON)
      return domain;
    if (pattern.kind == TYPE_ARRAY && pattern.readonly && pattern.base == TYPE_UNKNOWN &&
        body.aliasTypeArguments[2] == TYPE_UNKNOWN && body.aliasTypeArguments[3] == alias.parameter) {
      V2Type values = c->graph.types[input];
      for (uint32_t j = 0; j < (values.kind == TYPE_UNION ? values.count : 1); j++) {
        TypeId item = values.kind == TYPE_UNION ? values.members[j] : input;
        if (c->graph.types[item].kind == TYPE_ARRAY)
          return TYPE_UNKNOWN;
      }
    }
    if (input == TYPE_UNKNOWN && pattern.kind == TYPE_COLLECTION) {
      V2Type test = body;
      for (uint32_t depth = 0; depth < 16 && test.conditional && test.aliasTypeArguments[0] == alias.parameter &&
           c->graph.types[test.aliasTypeArguments[1]].kind == TYPE_COLLECTION; depth++) {
        TypeId fallback = test.aliasTypeArguments[3];
        test = c->graph.types[fallback];
        if (test.literal && eq(test.literal, "Readonly") && test.aliasCount == 1 && test.aliasTypeArguments[0] == alias.parameter)
          return v2_instantiate(&c->graph, fallback, (TypeMapper){alias.parameter, input});
      }
    }
  }
  if (ref.aliasCount == 1 && body.literal && eq(body.literal, "mutable projection") && c->annotation_depth < 32) {
    c->annotation_depth++;
    TypeId list = mapped_array(c, alias, ref.aliasTypeArguments[0]);
    c->annotation_depth--;
    if (list != TYPE_POISON)
      return list;
  }
  if (ref.aliasCount == 1 && ref.aliasTypeArguments[0] == TYPE_ANY && body.kind == TYPE_DEFERRED &&
      body.aliasCount == 4 && body.aliasTypeArguments[0] == alias.parameter && body.aliasTypeArguments[2] == alias.parameter)
    return TYPE_ANY;
  if (alias.kind != TYPE_ALIAS || !alias.base || !alias.parameters || !alias.aliasCount || alias.aliasCount != ref.aliasCount ||
      (body.kind == TYPE_DEFERRED && !body.parameter && !body.intersection &&
       !(body.conditional && body.aliasTypeArguments[0] == TYPE_UNDEFINED &&
         c->graph.types[body.aliasTypeArguments[1]].kind == TYPE_PARAMETER)) || open_overloads(c, alias, ref.aliasTypeArguments))
    return id;
  TypeMapper *map = alloc_zero(c->graph.arena, alias.aliasCount * sizeof *map);
  for (uint32_t k = 0; k < alias.aliasCount; k++)
    map[k] = (TypeMapper){alias.parameters[k], ref.aliasTypeArguments[k], k ? &map[k - 1] : NULL};
  TypeMapper mapper = map[alias.aliasCount - 1];
  if (body.intersection && body.aliasCount == 2) {
    V2Type left = c->graph.types[body.aliasTypeArguments[0]];
    if (left.kind == TYPE_DEFERRED && left.aliasCount == 2 && alias.aliasCount == 1) {
      V2Type index = c->graph.types[left.aliasTypeArguments[1]], empty = c->graph.types[body.aliasTypeArguments[1]];
      if (index.kind == TYPE_INDEXED && index.base == alias.parameter && index.parameter == left.aliasTypeArguments[0] &&
          empty.kind == TYPE_RECORD && !empty.properties && !empty.base && !empty.signature) {
        TypeId arg = ref.aliasTypeArguments[0];
        V2Type input = c->graph.types[arg];
        if (input.kind == TYPE_RECORD)
          return arg;
        if (input.literal && eq(input.literal, "Readonly") && input.aliasCount == 1 &&
            c->graph.types[input.aliasTypeArguments[0]].kind == TYPE_RECORD)
          return concrete_record(c, arg, 0);
      }
    }
    if (left.literal && eq(left.literal, "Omit") && left.aliasCount == 2) {
      TypeId source = v2_instantiate(&c->graph, left.aliasTypeArguments[0], mapper);
      TypeId excluded = v2_instantiate(&c->graph, left.aliasTypeArguments[1], mapper);
      TypeId rest = combine_records(c, source, excluded, true);
      TypeId right = v2_instantiate(&c->graph, body.aliasTypeArguments[1], mapper);
      V2Type alternatives = c->graph.types[right];
      if (alternatives.kind == TYPE_DEFERRED && alternatives.parameter != ref.parameter && c->annotation_depth < 64) {
        c->annotation_depth++;
        right = expand_alias(c, right);
        c->annotation_depth--;
        alternatives = c->graph.types[right];
      }
      if (alternatives.kind == TYPE_UNION) {
        TypeId *arms = alloc_zero(c->graph.arena, alternatives.count * sizeof *arms);
        for (uint32_t j = 0; j < alternatives.count; j++)
          arms[j] = concrete_record(c, alternatives.members[j], 0);
        right = v2_union(&c->graph, arms, alternatives.count);
      }
      return combine_records(c, rest, right, false);
    }
  }
  if (body.intersection && (c->jsx_factory || (body.aliasCount == 2 &&
      c->graph.types[body.aliasTypeArguments[0]].kind == TYPE_APPLICATION &&
      c->graph.types[c->graph.types[body.aliasTypeArguments[0]].base].signature)))
    return v2_instantiate(&c->graph, alias.base, mapper);
  if (body.kind == TYPE_DEFERRED && !body.parameter) {
    if (!body.conditional)
      return id;
    TypeId target = v2_instantiate(&c->graph, body.aliasTypeArguments[1], mapper);
    if (target != TYPE_UNKNOWN && target != TYPE_ANY)
      return id;
  }
  return v2_instantiate(&c->graph, alias.base, mapper);
}

static bool infer_argument(Checker *c, TypeMapper *map, TypeId formal, TypeId actual, unsigned depth) {
  if (actual == TYPE_POISON || formal == TYPE_POISON || depth > 32)
    return false;
  for (TypeMapper *m = map; m; m = m->next ? m + 1 : NULL) {
    if (m->parameter == formal) {
      if (!m->argument || m->argument == TYPE_NEVER)
        m->argument = c->graph.types[actual].fresh ? widen(c, actual) : actual;
      return v2_relate(&c->graph, actual, m->argument) == REL_TRUE;
    }
  }
  /* Identical recursive unions have no new candidates to infer. Expanding
     both sides would retry every arm at each level of the same cycle. */
  if (actual == formal)
    return true;
  V2Type key = c->graph.types[formal];
  if (key.kind == TYPE_DEFERRED && key.literal && eq(key.literal, "keyof") && key.aliasCount == 1)
    for (const TypeMapper *m = map; m; m = m->next)
      if (m->parameter == key.aliasTypeArguments[0] && m->argument && key_subset(c, actual, m->argument, 0))
        return true;
  if (actual == TYPE_ANY)
    return formal != TYPE_NEVER;
  V2Type input = c->graph.types[actual];
  if (input.kind == TYPE_DEFERRED && input.parameter && key.kind == TYPE_DEFERRED && key.parameter == input.parameter &&
      input.aliasCount == key.aliasCount && input.aliasCount) {
    for (uint32_t k = 0; k < key.aliasCount; k++)
      if (!infer_argument(c, map, key.aliasTypeArguments[k], input.aliasTypeArguments[k], depth + 1))
        return false;
    return true;
  }
  actual = expand_alias(c, actual);
  formal = expand_alias(c, formal);
  V2Type x = c->graph.types[formal], y = c->graph.types[actual];
  if (x.kind == TYPE_CLASS && y.kind == TYPE_CLASS && x.signature && y.signature &&
      !x.signature->parameter && !y.signature->parameter && !x.signature->overload && !y.signature->overload) {
    Signature *want = x.signature, *got = y.signature;
    if (got->required > want->required || got->rest || want->rest ||
        v2_relate(&c->graph, got->result, want->result) != REL_TRUE)
      return false;
    for (uint32_t k = 0; k < want->count && k < got->count; k++)
      if (v2_relate(&c->graph, want->parameters[k], got->parameters[k]) != REL_TRUE)
        return false;
    return true;
  }
  if (x.kind == TYPE_DEFERRED && x.parameter && x.parameter == y.parameter && y.kind == TYPE_DEFERRED &&
      x.aliasCount == y.aliasCount) {
    for (uint32_t k = 0; k < x.aliasCount; k++)
      if (!infer_argument(c, map, x.aliasTypeArguments[k], y.aliasTypeArguments[k], depth + 1))
        return false;
    return true;
  }
  if (x.kind == TYPE_DEFERRED && y.kind == TYPE_DEFERRED && x.literal && y.literal &&
      eq(x.literal, "variadic tuple") && eq(y.literal, "variadic tuple") && (x.readonly || !y.readonly))
    return infer_argument(c, map, x.aliasTypeArguments[0], y.aliasTypeArguments[0], depth + 1);
  if (y.kind == TYPE_DEFERRED && c->graph.types[y.base].kind == TYPE_ARRAY)
    return infer_argument(c, map, formal, y.base, depth + 1);
  if (y.kind == TYPE_PARAMETER && x.kind != TYPE_PARAMETER)
    return infer_argument(c, map, formal, bound(c, actual), depth + 1);
  if (x.kind == TYPE_UNION || y.kind == TYPE_UNION) {
    if (y.kind == TYPE_UNION) {
      for (uint32_t k = 0; k < y.count; k++)
        if (!infer_argument(c, map, formal, y.members[k], depth + 1))
          return false;
      return true;
    }
    uint32_t count = 0;
    for (const TypeMapper *m = map; m; m = m->next)
      count++;
    TypeId *saved = alloc_zero(c->graph.arena, count * sizeof *saved);
    for (uint32_t j = 0; j < count; j++)
      saved[j] = map[j].argument;
    for (uint32_t k = 0; k < x.count; k++) {
      if (infer_argument(c, map, x.members[k], actual, depth + 1))
        return true;
      for (uint32_t j = 0; j < count; j++)
        map[j].argument = saved[j];
    }
    return false;
  }
  if (x.kind == TYPE_RECORD && y.kind == TYPE_RECORD && x.base && y.base && !x.properties && !y.properties &&
      x.parameter && y.parameter && c->graph.types[x.parameter].kind == TYPE_PARAMETER) {
    return infer_argument(c, map, x.parameter, y.parameter, depth + 1) &&
           infer_argument(c, map, x.base, y.base, depth + 1);
  }
  if (x.kind == TYPE_RECORD && y.kind == TYPE_RECORD && x.properties && !x.signature && !x.base &&
      v2_relate(&c->graph, actual, formal) != REL_TRUE) {
    for (Property *p = x.properties; p; p = p->next) {
      Property *q = member(y, p->name);
      if (!q ? !p->optional : !infer_argument(c, map, p->type, q->type, depth + 1))
        return false;
    }
    return true;
  }
  if (x.kind == TYPE_FUNCTION && y.kind == TYPE_FUNCTION && x.signature->result == TYPE_VOID &&
      y.signature->count < x.signature->count && !y.signature->generic && !y.signature->overload) {
    for (uint32_t k = 0; k < y.signature->count; k++)
      if (v2_relate(&c->graph, x.signature->parameters[k], y.signature->parameters[k]) != REL_TRUE)
        return false;
    return true;
  }
  if (x.kind == TYPE_FUNCTION && y.kind == TYPE_FUNCTION && !x.signature->overload && !y.signature->overload &&
      (x.signature->count == y.signature->count || (x.signature->count > y.signature->count &&
       !x.signature->rest && !y.signature->rest && y.signature->required <= x.signature->required))) {
    for (uint32_t k = 0; k < y.signature->count; k++) {
      TypeId parameter = x.signature->parameters[k], input = y.signature->parameters[k];
      if (v2_relate(&c->graph, parameter, input) == REL_TRUE)
        continue;
      V2Type param = c->graph.types[parameter], arg = c->graph.types[input];
      if (param.kind == TYPE_DEFERRED && arg.kind == TYPE_DEFERRED && param.literal && arg.literal &&
          eq(param.literal, "FlatArray") && eq(arg.literal, "FlatArray") && param.aliasCount == 2 && arg.aliasCount == 2 &&
          !infer_argument(c, map, param.aliasTypeArguments[1], arg.aliasTypeArguments[1], depth + 1))
        return false;
      TypeId instantiated = v2_instantiate(&c->graph, parameter, map[0]);
      if (instantiated == TYPE_POISON || v2_relate(&c->graph, expand_alias(c, instantiated), expand_alias(c, input)) != REL_TRUE)
        return false;
    }
    return infer_argument(c, map, x.signature->result, y.signature->result, depth + 1);
  }
  if (x.kind == TYPE_RECORD && x.parameter && x.base && actual == TYPE_OBJECT &&
      c->graph.types[x.parameter].kind == TYPE_PARAMETER && bound(c, x.parameter) == keys(c) &&
      c->graph.types[x.base].kind == TYPE_PARAMETER && bound(c, x.base) == TYPE_UNKNOWN)
    return true;
  if (x.kind == TYPE_COLLECTION && eq(x.literal, "Iterator") && y.kind == TYPE_RECORD) {
    Property *next = member(y, "next");
    Signature *fn = next ? c->graph.types[next->type].signature : NULL;
    if (!fn || fn->required || !fn->result)
      return false;
    V2Type step = c->graph.types[fn->result];
    TypeId result = TYPE_NEVER;
    for (uint32_t k = 0; k < (step.kind == TYPE_UNION ? step.count : 1); k++) {
      V2Type arm = step.kind == TYPE_UNION ? c->graph.types[step.members[k]] : step;
      Property *value = member(arm, "value"), *done = member(arm, "done");
      if (!value || (done && v2_relate(&c->graph, done->type, pair(c, TYPE_BOOLEAN, TYPE_UNDEFINED)) != REL_TRUE))
        return false;
      result = pair(c, result, value->type);
    }
    return infer_argument(c, map, x.members[0], result, depth + 1);
  }
  if (x.kind == TYPE_COLLECTION && y.kind == TYPE_COLLECTION && x.count == y.count && eq(x.literal, y.literal)) {
    for (uint32_t k = 0; k < x.count; k++)
      if (!infer_argument(c, map, x.members[k], y.members[k], depth + 1))
        return false;
    return true;
  }
  if (x.kind == TYPE_ARRAY && y.kind == TYPE_ARRAY && (x.readonly || !y.readonly))
    return infer_argument(c, map, x.base, y.base, depth + 1);
  if (x.kind == TYPE_PROMISE && y.kind == TYPE_PROMISE)
    return infer_argument(c, map, x.base, y.base, depth + 1);
  if (x.kind == TYPE_COLLECTION && eq(x.literal, "PromiseLike") && y.kind == TYPE_PROMISE)
    return infer_argument(c, map, x.members[0], y.base, depth + 1);
  if (x.kind == TYPE_APPLICATION && x.base == actual && x.count == y.parameter_count) {
    for (uint32_t k = 0; k < x.count; k++)
      if (!infer_argument(c, map, x.members[k], y.parameters[k], depth + 1))
        return false;
    return true;
  }
  if (x.kind == TYPE_DEFERRED && y.kind == TYPE_DEFERRED && x.literal && y.literal &&
      eq(x.literal, "Readonly") && eq(y.literal, "Readonly") && x.aliasCount == 1 && y.aliasCount == 1 &&
      x.aliasTypeArguments[0] == y.aliasTypeArguments[0])
    return true;
  if (x.kind == TYPE_APPLICATION && y.kind == TYPE_APPLICATION && x.base == y.base && x.count == y.count) {
    for (uint32_t k = 0; k < x.count; k++)
      if (!infer_argument(c, map, x.members[k], y.members[k], depth + 1))
        return false;
    return true;
  }
  return v2_relate(&c->graph, actual, formal) == REL_TRUE;
}

static TypeId callback_result(Checker *, uint32_t, TypeId);
static TypeId element_projection(Checker *c, TypeId subject) {
  V2Type inner = c->graph.types[subject];
  if (inner.kind != TYPE_DEFERRED || !inner.parameter || inner.aliasCount != 1)
    return TYPE_POISON;
  V2Type index = c->graph.types[inner.aliasTypeArguments[0]], type = c->graph.types[inner.parameter];
  if (index.kind != TYPE_INDEXED || index.parameter != TYPE_NUMBER || !type.parameter ||
      c->graph.types[type.base].kind != TYPE_INDEXED) {
    TypeId input = inner.aliasTypeArguments[0];
    if (index.kind == TYPE_DEFERRED && index.parameter && index.aliasCount == 1) {
      V2Type alias = c->graph.types[index.parameter], access = c->graph.types[alias.base];
      V2Type key = c->graph.types[access.parameter], tuple = c->graph.types[index.aliasTypeArguments[0]];
      if (access.kind == TYPE_INDEXED && access.base == alias.parameter && key.kind == TYPE_LITERAL &&
          key.base == TYPE_NUMBER && eq(key.literal, "0") && tuple.trailing_rest && tuple.aliasCount >= 2)
        input = bound(c, tuple.aliasTypeArguments[0]);
      if (access.kind == TYPE_INDEXED && access.base == alias.parameter && key.conditional &&
          key.aliasTypeArguments[0] == alias.parameter && key.aliasTypeArguments[3] == TYPE_NEVER &&
          tuple.trailing_rest && c->graph.types[tuple.base].kind == TYPE_ARRAY) {
        V2Type elements = c->graph.types[c->graph.types[tuple.base].base];
        if (elements.kind == TYPE_UNION) {
          TypeId *parts = alloc_zero(c->graph.arena, elements.count * sizeof *parts);
          for (uint32_t k = 0; k < elements.count; k++)
            parts[k] = bound(c, elements.members[k]);
          input = v2_union(&c->graph, parts, elements.count);
        }
      }
    }
    for (unsigned k = 0; k < 8; k++) {
      TypeId next = expand_union_members(c, input, false);
      if (input == next)
        break;
      input = next;
    }
    if (input != inner.aliasTypeArguments[0] && type.parameter && c->graph.types[type.base].kind == TYPE_INDEXED) {
      TypeId field = v2_instantiate(&c->graph, type.base, (TypeMapper){type.parameter, input});
      return concrete_projection(c, field, 0);
    }
    return concrete_projection(c, subject, 0);
  }
  TypeId element = projection_domain(c, index.base, TYPE_NUMBER, 0);
  V2Type items = c->graph.types[element];
  TypeId result = TYPE_NEVER;
  for (uint32_t j = 0; j < (items.kind == TYPE_UNION ? items.count : 1); j++) {
    TypeId item = expand_alias(c, items.kind == TYPE_UNION ? items.members[j] : element);
    TypeId field = v2_instantiate(&c->graph, type.base, (TypeMapper){type.parameter, item});
    TypeId value = concrete_projection(c, field, 0);
    if (value == TYPE_POISON)
      return TYPE_POISON;
    result = pair(c, result, value);
  }
  return result;
}

/* An intersection supplies all properties of each operand. Resolve just
   enough of the alias to compare that operand to a generic constraint. */
static bool accepts_argument(Checker *c, TypeId source, TypeId target, unsigned depth) {
  if (depth > 24 || source == TYPE_POISON || target == TYPE_POISON)
    return false;
  if (v2_relate(&c->graph, source, target) == REL_TRUE)
    return true;
  V2Type x = c->graph.types[source], y = c->graph.types[target];
  if (y.all_keys && y.base == TYPE_ANY && (x.kind == TYPE_ARRAY || x.kind == TYPE_TUPLE ||
      (x.kind == TYPE_RECORD && x.fresh && !x.signature && !x.construct)))
    return true;
  if (x.kind == TYPE_DEFERRED && x.parameter && x.aliasCount == 1) {
    V2Type alias = c->graph.types[x.parameter], body = c->graph.types[alias.base];
    if (body.literal && eq(body.literal, "Exclude") && body.aliasCount == 2 && alias.parameter) {
      TypeId subject = v2_instantiate(&c->graph, body.aliasTypeArguments[0], (TypeMapper){alias.parameter, x.aliasTypeArguments[0]});
      TypeId projected = element_projection(c, subject);
      if (projected != TYPE_POISON && accepts_argument(c, projected, target, depth + 1))
        return true;
    }
  }
  if (x.kind == TYPE_DEFERRED && x.parameter && x.parameter == y.parameter && y.kind == TYPE_DEFERRED &&
      x.aliasCount == y.aliasCount && x.aliasCount) {
    bool same = true;
    for (uint32_t k = 0; k < x.aliasCount; k++) {
      TypeId a = x.aliasTypeArguments[k], b = y.aliasTypeArguments[k];
      same &= a == b || (v2_relate(&c->graph, a, b) == REL_TRUE && v2_relate(&c->graph, b, a) == REL_TRUE);
    }
    if (same)
      return true;
  }
  if (x.kind == TYPE_DEFERRED && y.kind == TYPE_DEFERRED && x.parameter && x.parameter == y.parameter &&
      x.aliasCount == 1 && y.aliasCount == 1 && c->graph.types[x.aliasTypeArguments[0]].trailing_rest &&
      c->graph.types[y.aliasTypeArguments[0]].trailing_rest &&
      satisfies_constraint(c, x.aliasTypeArguments[0], y.aliasTypeArguments[0], depth + 1) &&
      satisfies_constraint(c, y.aliasTypeArguments[0], x.aliasTypeArguments[0], depth + 1))
    return true;
  if (x.intersection && y.intersection && x.aliasCount == y.aliasCount && x.aliasCount) {
    bool compatible = true;
    for (uint32_t j = 0; compatible && j < x.aliasCount; j++)
      compatible = accepts_argument(c, x.aliasTypeArguments[j], y.aliasTypeArguments[j], depth + 1);
    if (compatible)
      return true;
  }
  if (x.kind == TYPE_RECORD && y.kind == TYPE_RECORD && x.base && y.base && !x.properties && !y.properties &&
      !x.number_index && !y.number_index && !y.signature && !y.construct && x.all_keys == y.all_keys &&
      !x.parameter && !y.parameter && !x.incomplete && !y.incomplete)
    return accepts_argument(c, x.base, y.base, depth + 1);
  if (y.intersection && y.aliasCount) {
    for (uint32_t k = 0; k < y.aliasCount; k++)
      if (!accepts_argument(c, source, y.aliasTypeArguments[k], depth + 1))
        return false;
    return true;
  }
  if (x.intersection && target == TYPE_OBJECT) {
    for (uint32_t k = 0; k < x.aliasCount; k++)
      if (accepts_argument(c, x.aliasTypeArguments[k], target, depth + 1))
        return true;
  }
  if (x.kind == TYPE_APPLICATION && y.kind == TYPE_APPLICATION && x.base == y.base && x.count == y.count) {
    V2Type owner = c->graph.types[x.base];
    bool ok = owner.parameter_count == x.count;
    for (uint32_t j = 0; ok && j < x.count; j++) {
      unsigned variance = c->graph.types[owner.parameters[j]].variance;
      ok = (variance == VAR_IN || accepts_argument(c, x.members[j], y.members[j], depth + 1)) &&
          (variance == VAR_OUT || accepts_argument(c, y.members[j], x.members[j], depth + 1));
    }
    if (ok)
      return true;
  }
  if (x.kind == TYPE_INDEXED && y.kind == TYPE_INDEXED && x.parameter == y.parameter && x.excluded == y.excluded) {
    V2Type a = c->graph.types[x.base], b = c->graph.types[y.base];
    if (a.literal && b.literal && eq(a.literal, "NonNullable") && eq(b.literal, "NonNullable") &&
        a.aliasCount == 1 && b.aliasCount == 1) {
      V2Type u = c->graph.types[a.aliasTypeArguments[0]], v = c->graph.types[b.aliasTypeArguments[0]];
      if (u.kind == TYPE_INDEXED && v.kind == TYPE_INDEXED && u.base == v.base &&
          u.parameter == v.parameter && u.excluded == v.excluded)
        return true;
    }
  }
  if (y.kind == TYPE_INDEXED || (y.kind == TYPE_DEFERRED && y.parameter)) {
    TypeId property = nested_property(c, target);
    if (property != TYPE_POISON && property != target && accepts_argument(c, source, property, depth + 1))
      return true;
  }
  if (x.kind == TYPE_INDEXED || (x.kind == TYPE_DEFERRED && x.parameter)) {
    TypeId projected = concrete_projection(c, source, 0);
    if (projected != TYPE_POISON && projected != source && accepts_argument(c, projected, target, depth + 1))
      return true;
  }
  if (y.kind == TYPE_INDEXED || (y.kind == TYPE_DEFERRED && y.parameter)) {
    TypeId projected = concrete_projection(c, target, 0);
    if (projected != TYPE_POISON && projected != target && accepts_argument(c, source, projected, depth + 1))
      return true;
  }
  if (x.trailing_rest && y.trailing_rest && x.aliasCount == y.aliasCount && (!x.readonly || y.readonly)) {
    for (uint32_t j = 0; j < x.aliasCount; j++)
      if (!accepts_argument(c, x.aliasTypeArguments[j], y.aliasTypeArguments[j], depth + 1))
        return false;
    return true;
  }
  if (x.kind == TYPE_COLLECTION && y.kind == TYPE_COLLECTION && x.count == y.count &&
      (eq(x.literal, "Set") || eq(x.literal, "Map")) && eq(x.literal, y.literal) && (!x.readonly || y.readonly)) {
    for (uint32_t j = 0; j < x.count; j++)
      if (!accepts_argument(c, x.members[j], y.members[j], depth + 1))
        return false;
    return true;
  }
  if (x.kind == TYPE_FUNCTION && y.kind == TYPE_FUNCTION && x.signature->rest && y.signature->rest &&
      x.signature->count == 1 && y.signature->count == 1 && !x.signature->overload && !y.signature->overload &&
      !x.signature->generic && !y.signature->generic && !x.signature->this_type && !y.signature->this_type &&
      !y.signature->predicate && c->graph.types[x.signature->parameters[0]].kind == TYPE_ARRAY &&
      accepts_argument(c, y.signature->parameters[0], x.signature->parameters[0], depth + 1))
    return accepts_argument(c, x.signature->result, y.signature->result, depth + 1);
  if (x.kind == TYPE_DEFERRED && x.literal && eq(x.literal, "rest tuple") && y.kind == TYPE_ARRAY &&
      y.base == TYPE_UNKNOWN && c->graph.types[x.base].kind == TYPE_ARRAY && (!x.readonly || y.readonly))
    return true;
  if (x.kind == TYPE_ARRAY && y.kind == TYPE_DEFERRED && y.literal && eq(y.literal, "rest tuple") &&
      y.aliasCount == 2 && y.all_spreads && (!x.readonly || y.readonly)) {
    TypeId head = expand_alias(c, y.aliasTypeArguments[0]);
    TypeId tail = y.aliasTypeArguments[1];
    if (c->graph.types[head].kind == TYPE_ARRAY && c->graph.types[tail].kind == TYPE_ARRAY &&
        accepts_argument(c, source, tail, depth + 1))
      return true;
  }
  if (y.kind == TYPE_DEFERRED && y.literal && eq(y.literal, "Awaited") && y.aliasCount == 1 &&
      concrete_projection(c, y.aliasTypeArguments[0], 0) == TYPE_UNKNOWN)
    return true;
  if (x.kind == TYPE_PROMISE && y.kind == TYPE_PROMISE)
    return accepts_argument(c, x.base, y.base, depth + 1);
  if (x.kind == TYPE_ARRAY && y.kind == TYPE_ARRAY && (!x.readonly || y.readonly))
    return accepts_argument(c, x.base, y.base, depth + 1);
  if (x.kind == TYPE_DEFERRED && x.parameter && y.kind == TYPE_UNION) {
    TypeId expanded = expand_alias(c, source);
    if (expanded != source && c->graph.types[expanded].kind == TYPE_UNION)
      return accepts_argument(c, expanded, target, depth + 1);
  }
  if (x.kind == TYPE_UNION) {
    for (uint32_t k = 0; k < x.count; k++)
      if (!accepts_argument(c, x.members[k], target, depth + 1))
        return false;
    return true;
  }
  if (x.kind == TYPE_PARAMETER)
    return accepts_argument(c, x.base, target, depth + 1);
  if (x.kind == TYPE_APPLICATION && target == TYPE_OBJECT && c->graph.types[x.base].kind == TYPE_RECORD)
    return true;
  if (y.kind == TYPE_UNION) {
    for (uint32_t k = 0; k < y.count; k++)
      if (accepts_argument(c, source, y.members[k], depth + 1))
        return true;
    return false;
  }
  if (y.kind == TYPE_DEFERRED && y.parameter) {
    V2Type alias = c->graph.types[y.parameter], body = c->graph.types[alias.base];
    if (alias.aliasCount == 1 && y.aliasCount == 1 && alias.parameter) {
      if (body.kind == TYPE_INDEXED && (c->graph.types[y.aliasTypeArguments[0]].kind == TYPE_INDEXED ||
          c->graph.types[y.aliasTypeArguments[0]].kind == TYPE_UNION ||
          c->graph.types[y.aliasTypeArguments[0]].kind == TYPE_DEFERRED)) {
        TypeId projected = element_projection(c, target);
        if (projected != TYPE_POISON && projected != target && accepts_argument(c, source, projected, depth + 1))
          return true;
      }
      if (body.literal && eq(body.literal, "Exclude") && body.aliasCount == 2) {
        TypeId subject = v2_instantiate(&c->graph, body.aliasTypeArguments[0], (TypeMapper){alias.parameter, y.aliasTypeArguments[0]});
        TypeId domain = element_projection(c, subject);
        V2Type pattern = c->graph.types[body.aliasTypeArguments[1]];
        Property *tag = pattern.properties;
        V2Type choices = c->graph.types[domain];
        bool kept = pattern.kind == TYPE_RECORD && tag && !tag->optional && !tag->owner && domain != TYPE_POISON;
        for (uint32_t k = 0; kept && k < (choices.kind == TYPE_UNION ? choices.count : 1); k++) {
          TypeId arm = choices.kind == TYPE_UNION ? choices.members[k] : domain;
          Property *prop = instance_member(c, arm, tag->name);
          if (prop && !prop->optional && v2_relate(&c->graph, prop->type, tag->type) == REL_FALSE &&
              accepts_argument(c, source, arm, depth + 1))
            return true;
        }
      }
    }
    if (body.conditional && alias.aliasCount == 1 && body.aliasTypeArguments[0] == TYPE_UNKNOWN &&
        body.aliasTypeArguments[1] == alias.parameter && y.aliasTypeArguments[0] == TYPE_UNKNOWN)
      return accepts_argument(c, source, body.aliasTypeArguments[2], depth + 1);
  }
  if (x.kind == TYPE_DEFERRED && x.parameter) {
    V2Type alias = c->graph.types[x.parameter], body = c->graph.types[alias.base];
    if (body.intersection && target == TYPE_OBJECT)
      for (uint32_t k = 0; k < body.aliasCount; k++)
        if (c->graph.types[body.aliasTypeArguments[k]].kind == TYPE_RECORD &&
            c->graph.types[body.aliasTypeArguments[k]].properties)
          return true;
    if (body.intersection && alias.parameters && alias.aliasCount == x.aliasCount) {
      for (uint32_t k = 0; k < body.aliasCount; k++)
        for (uint32_t j = 0; j < x.aliasCount; j++)
          if (body.aliasTypeArguments[k] == alias.parameters[j] &&
              accepts_argument(c, x.aliasTypeArguments[j], target, depth + 1))
            return true;
    }
    TypeId expanded = expand_alias(c, source);
    if (expanded != source)
      return accepts_argument(c, expanded, target, depth + 1);
  }
  if (y.kind == TYPE_DEFERRED && y.parameter) {
    TypeId expanded = expand_alias(c, target);
    if (expanded != target)
      return accepts_argument(c, source, expanded, depth + 1);
  }
  if (y.kind == TYPE_APPLICATION && y.count && c->graph.types[y.base].parameter_count == y.count) {
    TypeMapper *map = alloc_zero(c->graph.arena, y.count * sizeof *map);
    for (uint32_t k = 0; k < y.count; k++)
      map[k] = (TypeMapper){c->graph.types[y.base].parameters[k], y.members[k], k ? map + k - 1 : NULL};
    TypeId expanded = v2_instantiate(&c->graph, y.base, map[y.count - 1]);
    return accepts_argument(c, source, expanded, depth + 1);
  }
  if ((x.kind == TYPE_APPLICATION || x.kind == TYPE_RECORD) && y.kind == TYPE_RECORD && !y.base && !y.signature && y.properties) {
    for (Property *p = y.properties; p; p = p->next) {
      Property *q = instance_member(c, source, p->name);
      if (!q && p->optional)
        continue;
      if (!q || p->owner != q->owner || (q->optional && !p->optional) || !accepts_argument(c, q->type, p->type, depth + 1))
        return false;
    }
    return true;
  }
  if (x.kind == TYPE_FUNCTION && y.kind == TYPE_FUNCTION && !x.signature->generic && !y.signature->generic &&
      !x.signature->type_count && !y.signature->type_count && !x.signature->this_type && !y.signature->this_type &&
      !x.signature->overload && !y.signature->overload && !x.signature->rest && !y.signature->rest &&
      x.signature->count == y.signature->count && x.signature->required <= y.signature->required && !y.signature->predicate) {
    for (uint32_t k = 0; k < x.signature->count; k++)
      if (!accepts_argument(c, y.signature->parameters[k], x.signature->parameters[k], depth + 1))
        return false;
    return accepts_argument(c, x.signature->result, y.signature->result, depth + 1);
  }
  if (x.kind == TYPE_FUNCTION && y.kind == TYPE_FUNCTION && !x.signature->type_count &&
      y.signature->type_count == 1 && !x.signature->overload && !y.signature->overload &&
      !x.signature->rest && !y.signature->rest && x.signature->count == y.signature->count &&
      x.signature->required <= y.signature->required && !y.signature->predicate) {
    for (uint32_t k = 0; k < x.signature->count; k++)
      if (!accepts_argument(c, y.signature->parameters[k], x.signature->parameters[k], depth + 1))
        return false;
    return accepts_argument(c, x.signature->result, y.signature->result, depth + 1);
  }
  if (x.kind == TYPE_FUNCTION && y.kind == TYPE_FUNCTION && x.signature->type_count == 1 &&
      y.signature->type_count == 1 && !x.signature->overload && !y.signature->overload &&
      !x.signature->rest && !y.signature->rest && x.signature->count == y.signature->count &&
      x.signature->required <= y.signature->required && !y.signature->predicate) {
    Signature *a = x.signature, *b = y.signature;
    TypeMapper map = {a->type_params[0], b->type_params[0]};
    if (c->graph.types[map.parameter].base != c->graph.types[map.argument].base)
      return false;
    for (uint32_t k = 0; k < a->count; k++) {
      TypeId input = v2_instantiate(&c->graph, a->parameters[k], map);
      if (!accepts_argument(c, b->parameters[k], input, depth + 1))
        return false;
    }
    return accepts_argument(c, v2_instantiate(&c->graph, a->result, map), b->result, depth + 1);
  }
  if (x.kind == TYPE_FUNCTION && y.kind == TYPE_FUNCTION && !x.signature->count && !y.signature->count &&
      !x.signature->overload && !y.signature->overload)
    return accepts_argument(c, x.signature->result, y.signature->result, depth + 1);
  return false;
}

static bool primitive_guard(Checker *, Signature *);
static TypeId generic_call(Checker *c, uint32_t i, Signature *sig, TypeId expected) {
  uint32_t count = node(c, i).child_count - 1;
  TypeId *args = alloc_zero(c->graph.arena, (count + 1) * sizeof *args);
  TypeId selected = TYPE_POISON;
  V2LexerState l = {.s = c->source, .size = node(c, i).end, .end = node(c, child(c, i, 0)).end};
  v2_next(&l);
  /* A nonempty tuple of string literals infers the exact keys of an
     identity mapped type, including when the tuple constraint is generic. */
  if (count == 1 && l.kind != KLessThanToken && !sig->overload && !sig->rest && sig->type_count == 2 &&
      sig->count == 1 && sig->parameters[0] == sig->type_params[1] && node(c, child(c, i, 1)).kind == KArrayLiteralExpression) {
    V2Type tuple = c->graph.types[c->graph.types[sig->parameters[0]].base], result = c->graph.types[sig->result];
    TypeId item = sig->type_params[0];
    if (c->graph.types[item].base == TYPE_STRING && tuple.trailing_rest && tuple.aliasCount == 2 &&
        tuple.aliasTypeArguments[0] == item && c->graph.types[tuple.aliasTypeArguments[1]].kind == TYPE_ARRAY &&
        c->graph.types[tuple.aliasTypeArguments[1]].base == item && result.literal && eq(result.literal, "identity map") &&
        result.aliasCount == 2 && result.aliasTypeArguments[0] == item) {
      uint32_t list = child(c, i, 1);
      V2Type record = {.kind = TYPE_RECORD};
      Property **tail = &record.properties;
      for (uint32_t j = 0; j < node(c, list).child_count; j++) {
        uint32_t expr = child(c, list, j);
        const char *key = node(c, expr).kind == KStringLiteral ? slice(c, expr, 1, 1) : NULL;
        if (!key)
          return TYPE_POISON;
        if (!member(record, key)) {
          Property *p = NEW(c->graph.arena, Property);
          *p = (Property){key, string_type(c, TYPE_LITERAL, key)};
          if (p->type == TYPE_POISON)
            return TYPE_POISON;
          *tail = p;
          tail = &p->next;
        }
      }
      return record.properties ? v2_type(&c->graph, record) : TYPE_POISON;
    }
  }
  for (Signature *s = sig->overload && sig->implementation ? sig->overload : sig; s; s = s->overload) {
    if (s->rest && s->count == 1 && s->type_count && s->parameters[0] == s->type_params[s->type_count - 1]) {
      V2Type tuple = c->graph.types[bound(c, s->parameters[0])];
      if (tuple.kind == TYPE_ARRAY && s->type_count == 1 && !sig->overload && count && l.kind != KLessThanToken) {
        for (uint32_t k = 0; k < count; k++) {
          uint32_t arg = child(c, i, k + 1);
          if (node(c, arg).kind == KSpreadElement)
            return TYPE_POISON;
          args[k] = widen(c, synth_expr(c, arg));
          if (!accepts_argument(c, args[k], tuple.base, 0))
            return TYPE_POISON;
        }
        TypeId actual = v2_type(&c->graph, (V2Type){.kind = TYPE_TUPLE, .members = args, .count = count});
        return v2_instantiate(&c->graph, s->result, (TypeMapper){s->parameters[0], actual});
      }
      if (tuple.kind != TYPE_DEFERRED || tuple.aliasCount != 2 || tuple.parameter ||
          c->graph.types[tuple.base].kind != TYPE_ARRAY || c->graph.types[tuple.aliasTypeArguments[1]].kind != TYPE_ARRAY || !count)
        continue;
      TypeMapper *map = alloc_zero(c->graph.arena, s->type_count * sizeof *map);
      for (uint32_t j = 0; j + 1 < s->type_count; j++) {
        V2Type param = c->graph.types[s->type_params[j]];
        map[j] = (TypeMapper){s->type_params[j], param.default_type ? param.default_type : param.base, j ? map + j - 1 : NULL};
      }
      for (uint32_t k = 0; k < count; k++) {
        TypeId formal = k ? c->graph.types[tuple.aliasTypeArguments[1]].base : tuple.aliasTypeArguments[0];
        if (s->type_count > 1)
          formal = v2_instantiate(&c->graph, formal, map[s->type_count - 2]);
        args[k] = synth_expr(c, child(c, i, k + 1));
        if (!accepts_argument(c, args[k], formal, 0))
          return decline(c, child(c, i, k + 1), "rest argument outside tuple constraint"), TYPE_POISON;
      }
      TypeId actual = v2_type(&c->graph, (V2Type){.kind = TYPE_TUPLE, .members = args, .count = count, .readonly = tuple.readonly});
      uint32_t last = s->type_count - 1;
      map[last] = (TypeMapper){s->parameters[0], actual, last ? map + last - 1 : NULL};
      return v2_instantiate(&c->graph, s->result, map[last]);
    }
    if (!s->type_count && !s->rest && count >= s->required && count <= s->count) {
      bool valid = true;
      for (unsigned k = 0; valid && k < count; k++) {
        if (!args[k])
          args[k] = synth_expr(c, child(c, i, k + 1));
        valid = accepts_argument(c, args[k], s->parameters[k], 0);
      }
      if (valid)
        selected = s->result;
      continue;
    }
    if (s->rest && s->type_count && s->count && !s->overload && !sig->overload &&
        l.kind == KLessThanToken && count == s->type_count + s->count &&
        node(c, child(c, i, count)).kind == KSpreadElement && node(c, child(c, i, count)).child_count == 1 &&
        c->graph.types[s->parameters[s->count - 1]].kind == TYPE_ARRAY) {
      TypeMapper *map = alloc_zero(c->graph.arena, s->type_count * sizeof *map);
      for (uint32_t k = 0; k < s->type_count; k++) {
        TypeId argument = annotation(c, child(c, i, k + 1));
        TypeId constraint = c->graph.types[s->type_params[k]].base;
        if (!accepts_argument(c, argument, constraint, 0))
          return TYPE_POISON;
        map[k] = (TypeMapper){s->type_params[k], argument, k ? map + k - 1 : NULL};
      }
      TypeMapper mapper = map[s->type_count - 1];
      for (uint32_t k = 0; k < s->count; k++) {
        uint32_t arg = child(c, i, s->type_count + k + 1);
        TypeId desired = v2_instantiate(&c->graph, s->parameters[k], mapper);
        TypeId actual = synth_expr(c, k + 1 == s->count ? child(c, arg, 0) : arg);
        if (!accepts_argument(c, actual, desired, 0))
          return TYPE_POISON;
      }
      return v2_instantiate(&c->graph, s->result, mapper);
    }
    if (!s->type_count || s->rest || count < s->required || count > s->count + s->type_count)
      continue;
    uint32_t explicit_count = count > s->count ? count - s->count : 0;
    if (explicit_count && l.kind != KLessThanToken)
      continue;
    TypeMapper *map = alloc_zero(c->graph.arena, s->type_count * sizeof *map);
    bool valid = true;
    for (uint32_t k = 0; k < s->type_count; k++) {
      map[k] = (TypeMapper){s->type_params[k], 0, k + 1 < s->type_count ? &map[k + 1] : NULL};
      if (k < explicit_count) {
        map[k].argument = annotation(c, child(c, i, k + 1));
        if (map[k].argument == TYPE_POISON)
          return TYPE_POISON;
      }
    }
    if (expected != TYPE_POISON && !explicit_count && c->graph.types[expected].kind == TYPE_RECORD) {
      TypeId output = expand_alias(c, s->result);
      V2Type shape = c->graph.types[output];
      for (Property *p = shape.properties; p; p = p->next) {
        Property *q = member(c->graph.types[expected], p->name);
        Signature *a = c->graph.types[p->type].signature, *b = q ? c->graph.types[q->type].signature : NULL;
        if (!a || !b || a->count || b->count)
          continue;
        V2Type left = c->graph.types[a->result], right = c->graph.types[b->result];
        if (!left.parameter || left.parameter != right.parameter || left.aliasCount != right.aliasCount)
          continue;
        for (uint32_t j = 0; j < left.aliasCount; j++)
          for (uint32_t h = 0; h < s->type_count; h++)
            if (left.aliasTypeArguments[j] == map[h].parameter && !map[h].argument)
              map[h].argument = right.aliasTypeArguments[j];
      }
    }
    for (uint32_t k = explicit_count; valid && k < count; k++) {
      uint32_t arg = child(c, i, k + 1);
      if (node(c, arg).kind == KFunctionExpression && s->type_count && node(c, arg).child_count >= 3 &&
          node(c, child(c, arg, 0)).kind == KIdentifier && node(c, child(c, arg, 1)).child_count == 1 &&
          c->graph.types[s->parameters[k - explicit_count]].kind == TYPE_FUNCTION) {
        TypeId context = v2_instantiate(&c->graph, s->parameters[k - explicit_count], map[0]);
        if (context == TYPE_POISON || !contextual_method(c, arg, 0, context))
          return TYPE_POISON;
        continue;
      }
      if (node(c, arg).kind == KArrowFunction && node(c, arg).child_count > 2 &&
          node(c, child(c, arg, 0)).child_count == 1) {
        TypeId formal = s->parameters[k - explicit_count];
        if (c->graph.types[formal].kind == TYPE_PARAMETER && c->graph.types[bound(c, formal)].signature) {
          TypeMapper *defaults = alloc_zero(c->graph.arena, s->type_count * sizeof *defaults);
          for (uint32_t h = 0; h < s->type_count; h++)
            defaults[h] = (TypeMapper){map[h].parameter, map[h].argument ? map[h].argument :
                c->graph.types[map[h].parameter].base, h ? defaults + h - 1 : NULL};
          TypeId context = v2_instantiate(&c->graph, bound(c, formal), defaults[s->type_count - 1]);
          Signature *fn = c->graph.types[context].signature;
          if (!fn || contextual_arrow(c, arg, fn) == TYPE_POISON)
            return TYPE_POISON;
          for (uint32_t h = 0; h < s->type_count; h++)
            if (map[h].parameter == formal)
              map[h].argument = context;
          continue;
        }
        if (c->graph.types[formal].signature && c->graph.types[formal].signature->result == TYPE_BOOLEAN &&
            !c->graph.types[formal].signature->predicate)
          for (uint32_t h = 0; h < s->type_count; h++)
            if (!map[h].argument)
              map[h].argument = c->graph.types[map[h].parameter].base;
        TypeId target = v2_instantiate(&c->graph, formal, map[0]);
        Signature *fn = c->graph.types[target].signature;
        if (!fn || fn->predicate) {
          valid = false;
          continue;
        }
        Signature *pattern = c->graph.types[formal].signature;
        if (pattern && !explicit_count && c->graph.types[pattern->result].kind == TYPE_PARAMETER &&
            node(c, arg).child_count == 4 && fn->count >= 2 && !fn->rest && !fn->generic &&
            node(c, child(c, arg, 0)).kind == KParameter && node(c, child(c, arg, 1)).kind == KParameter &&
            node(c, child(c, arg, 3)).kind != KBlock) {
          Binding *saved = c->values;
          for (uint32_t j = 0; j < 2; j++) {
            uint32_t param = child(c, arg, j);
            if (node(c, param).child_count != 1 || node(c, child(c, param, 0)).kind != KIdentifier || !fn->parameters[j])
              return TYPE_POISON;
            uint32_t id = child(c, param, 0);
            push(c, &c->values, text(c, id), fn->parameters[j], true);
            track(c, c->values, id, PARAMETER);
          }
          TypeId result = synth_expr(c, child(c, arg, 3));
          c->values = saved;
          valid = infer_argument(c, map, pattern->result, result, 0);
        } else if (pattern && pattern->count == 1 && c->graph.types[pattern->result].kind == TYPE_ARRAY &&
            c->graph.types[c->graph.types[pattern->result].base].kind == TYPE_PARAMETER && fn->parameters[0]) {
          TypeId output = callback_result(c, arg, fn->parameters[0]);
          valid = infer_argument(c, map, pattern->result, output, 0);
        } else if (contextual_arrow(c, arg, fn) == TYPE_POISON)
          return TYPE_POISON;
        continue;
      }
      if (!args[k])
        args[k] = node(c, arg).kind == KArrayLiteralExpression && !node(c, arg).child_count ?
            array_of(c, TYPE_NEVER) : synth_expr(c, arg);
      if (args[k] == TYPE_POISON)
        return TYPE_POISON;
      Signature *guard_fn = c->graph.types[args[k]].signature;
      if (primitive_guard(c, guard_fn) && c->graph.types[bound(c, s->parameters[k - explicit_count])].signature) {
        TypeId fn = v2_instantiate(&c->graph, args[k], (TypeMapper){guard_fn->parameter, TYPE_UNKNOWN});
        if (fn == TYPE_POISON)
          return TYPE_POISON;
        Signature *concrete = c->graph.types[fn].signature;
        concrete->type_count = 0;
        concrete->parameter = 0;
        concrete->generic = false;
        args[k] = fn;
      }
      if (explicit_count && node(c, arg).kind == KStringLiteral) {
        const char *key = literal_key(c, args[k]);
        if (key)
          args[k] = string_type(c, TYPE_LITERAL, key);
      }
      Signature *expected = c->graph.types[s->parameters[k - explicit_count]].signature;
      Signature *actual = c->graph.types[args[k]].signature;
      if (expected && expected->predicate && actual && !actual->predicate && !actual->overload &&
          actual->result == TYPE_BOOLEAN) {
        valid = false;
        continue;
      }
      if (expected && expected->rest && expected->count == 1 && !expected->generic && !expected->overload &&
          c->graph.types[expected->parameters[0]].kind == TYPE_PARAMETER && actual && !actual->rest &&
          !actual->generic && !actual->overload && actual->count == actual->required && actual->result) {
        TypeId tuple = v2_type(&c->graph, (V2Type){.kind = TYPE_TUPLE, .members = actual->parameters, .count = actual->count});
        valid = tuple != TYPE_POISON && infer_argument(c, map, expected->parameters[0], tuple, 0) &&
                infer_argument(c, map, expected->result, actual->result, 0);
        continue;
      }
      TypeId formal_type = s->parameters[k - explicit_count];
      if (s->type_count == 1 && map[0].argument && c->graph.types[formal_type].kind == TYPE_UNION) {
        TypeId resolved = v2_instantiate(&c->graph, formal_type, map[0]);
        if (resolved != TYPE_POISON && accepts_argument(c, args[k], resolved, 0))
          continue;
      }
      if (k - explicit_count >= s->required && args[k] != TYPE_UNDEFINED &&
          c->graph.types[formal_type].kind == TYPE_UNION) {
        TypeId present = without(c, formal_type, TYPE_UNDEFINED);
        if (c->graph.types[present].kind == TYPE_PARAMETER)
          formal_type = present;
      }
      valid = infer_argument(c, map, formal_type, args[k], 0);
    }
    for (uint32_t k = 0; valid && k < s->type_count; k++) {
      V2Type param = c->graph.types[map[k].parameter];
      if (!map[k].argument)
        map[k].argument = param.default_type ? param.default_type : param.base;
      TypeId constraint = param.base;
      V2Type domain = c->graph.types[constraint];
      if (domain.conditional && domain.aliasTypeArguments[0] == TYPE_UNKNOWN) {
        TypeId check = v2_instantiate(&c->graph, domain.aliasTypeArguments[1], map[0]);
        if (check == TYPE_UNKNOWN || check == TYPE_ANY)
          constraint = domain.aliasTypeArguments[2];
      } else if (domain.kind == TYPE_UNION) {
        TypeId *parts = alloc_zero(c->graph.arena, domain.count * sizeof *parts);
        for (uint32_t h = 0; h < domain.count; h++) {
          parts[h] = domain.members[h];
          V2Type part = c->graph.types[parts[h]];
          if (part.conditional && part.aliasTypeArguments[0] == TYPE_UNKNOWN) {
            TypeId test = v2_instantiate(&c->graph, part.aliasTypeArguments[1], map[0]);
            if (test == TYPE_UNKNOWN || test == TYPE_ANY)
              parts[h] = part.aliasTypeArguments[2];
          }
        }
        constraint = v2_union(&c->graph, parts, domain.count);
      } else if (domain.kind == TYPE_FUNCTION)
        constraint = v2_instantiate(&c->graph, constraint, map[0]);
      valid = v2_relate(&c->graph, map[k].argument, constraint) == REL_TRUE ||
              v2_relate(&c->graph, bound(c, map[k].argument), constraint) == REL_TRUE ||
              ((domain.kind == TYPE_DEFERRED || domain.kind == TYPE_APPLICATION || domain.kind == TYPE_UNION || domain.all_keys) && accepts_argument(c, map[k].argument, constraint, 0)) ||
              (domain.kind == TYPE_UNION && c->graph.types[map[k].argument].kind == TYPE_DEFERRED &&
               satisfies_constraint(c, map[k].argument, constraint, 0));
    }
    if (valid)
      selected = v2_instantiate(&c->graph, s->result, map[0]);
  }
  return expand_alias(c, selected);
}

static TypeId call(Checker *c, uint32_t i) {
  return contextual_call(c, i, TYPE_POISON);
}

static bool primitive_guard(Checker *c, Signature *sig) {
  if (!sig || !sig->first_name || sig->type_count != 1 || sig->constraint != TYPE_UNKNOWN || !sig->predicate ||
      sig->result != TYPE_BOOLEAN || sig->overload || sig->count != 1 || sig->rest)
    return false;
  V2Type input = c->graph.types[sig->parameters[0]];
  V2Type test = c->graph.types[sig->predicate];
  if (input.kind != TYPE_UNION || (sig->predicate >= TYPE_LITERAL && test.kind != TYPE_UNION))
    return false;
  if (test.kind == TYPE_UNION)
    for (uint32_t k = 0; k < test.count; k++)
      if (test.members[k] >= TYPE_LITERAL)
        return false;
  bool generic = false, tested = false;
  for (uint32_t k = 0; k < input.count; k++) {
    generic |= input.members[k] == sig->parameter;
    tested |= input.members[k] == sig->predicate;
  }
  return generic && (tested || v2_relate(&c->graph, sig->predicate, sig->parameters[0]) == REL_TRUE);
}

static TypeId jsx_call(Checker *, uint32_t, TypeId);

/* Compare a recursive structural DOM container with Node. Every recursive
   edge must use the same target, including the indexed child collection. */
static bool dom_container(Checker *c, TypeId source, TypeId target) {
  V2Type record = c->graph.types[target];
  if (c->graph.types[source].kind != TYPE_LIB || record.kind != TYPE_RECORD ||
      !record.properties || record.base || record.signature || record.construct || record.number_index)
    return false;
  TypeId node_type = dom_element(c, "Node", 0);
  if (v2_relate(&c->graph, source, node_type) != REL_TRUE)
    return false;
  TypeId nullable = pair(c, target, TYPE_NULL);
  for (Property *p = record.properties; p; p = p->next) {
    if (p->owner || !lib_member(c, "Node", p->name))
      return false;
    V2Type type = c->graph.types[p->type];
    if (eq(p->name, "nodeType") && p->type == TYPE_NUMBER)
      continue;
    if ((eq(p->name, "firstChild") || eq(p->name, "parentNode")) && p->type == nullable)
      continue;
    if (eq(p->name, "childNodes") && type.number_index == target && type.readonly &&
        type.properties && !type.properties->next && eq(type.properties->name, "length") &&
        type.properties->type == TYPE_NUMBER)
      continue;
    Signature *sig = type.signature;
    if (!sig || sig->generic || sig->overload || sig->rest || sig->result != target ||
        !sig->count || sig->parameters[0] != target || sig->required != sig->count)
      return false;
    if (sig->count == 1 && (eq(p->name, "appendChild") || eq(p->name, "removeChild")))
      continue;
    if (sig->count != 2 || !eq(p->name, "insertBefore") || sig->parameters[1] != nullable)
      return false;
  }
  return true;
}

static bool structural_container(Checker *c, TypeId source, TypeId target) {
  V2Type from = c->graph.types[source];
  if (from.kind == TYPE_LIB)
    return dom_container(c, source, target);
  if (from.kind != TYPE_RECORD || c->graph.types[target].kind != TYPE_RECORD)
    return false;
  TypeId node_type = dom_element(c, "Node", 0);
  if (node_type == TYPE_POISON || !dom_container(c, node_type, target))
    return false;
  for (Property *p = c->graph.types[target].properties; p; p = p->next) {
    Property *q = member(from, p->name);
    if (!q || q->owner || q->optional)
      return false;
    V2Type t = c->graph.types[q->type];
    if (eq(p->name, "childNodes")) {
      if (t.kind != TYPE_ARRAY || !dom_container(c, t.base, target))
        return false;
    } else if (c->graph.types[p->type].signature) {
      Signature *fn = t.signature;
      if (!fn || fn->generic || fn->overload || fn->rest || !dom_container(c, fn->result, target) ||
          fn->count != c->graph.types[p->type].signature->count || fn->parameters[0] != node_type ||
          (fn->count == 2 && fn->parameters[1] != pair(c, node_type, TYPE_NULL)))
        return false;
    } else if (v2_relate(&c->graph, q->type, p->type) != REL_TRUE &&
               !dom_container(c, without(c, q->type, TYPE_NULL), target))
      return false;
  }
  return true;
}

/* Recognize a factory taking Omit<T, K> & ThisType<T>. Only the literal
   omits K. Methods have the complete contextual result as their receiver. */
static TypeId omitted_keys(Checker *c, TypeId input, TypeId parameter) {
  V2Type t = c->graph.types[input];
  if (!t.intersection || t.aliasCount != 2 || !parameter)
    return 0;
  V2Type omit = c->graph.types[t.aliasTypeArguments[0]], self = c->graph.types[t.aliasTypeArguments[1]];
  if (omit.literal && eq(omit.literal, "Omit") && omit.aliasCount == 2 &&
      omit.aliasTypeArguments[0] == parameter && self.literal && eq(self.literal, "ThisType") &&
      self.parameter == parameter)
    return omit.aliasTypeArguments[1];
  return 0;
}

/* Resolve the record used for contextual method checking without changing
   the identity of the factory's result type. */
static TypeId factory_record(Checker *c, TypeId id, unsigned depth) {
  if (depth >= 16)
    return TYPE_POISON;
  id = bound(c, id);
  V2Type t = c->graph.types[id];
  if (t.kind == TYPE_DEFERRED && t.parameter) {
    V2Type alias = c->graph.types[t.parameter];
    if (alias.kind == TYPE_ALIAS && alias.parameters && t.aliasCount && t.aliasCount == alias.aliasCount) {
      TypeMapper *map = alloc_zero(c->graph.arena, t.aliasCount * sizeof *map);
      for (uint32_t j = 0; j < t.aliasCount; j++)
        map[j] = (TypeMapper){alias.parameters[j], t.aliasTypeArguments[j], j ? map + j - 1 : NULL};
      TypeId body = v2_instantiate(&c->graph, alias.base, map[t.aliasCount - 1]);
      return factory_record(c, body, depth + 1);
    }
  }
  if (t.intersection && t.aliasCount == 2) {
    TypeId left = factory_record(c, t.aliasTypeArguments[0], depth + 1);
    TypeId right = factory_record(c, t.aliasTypeArguments[1], depth + 1);
    return combine_records(c, left, right, false);
  }
  if (t.kind == TYPE_DEFERRED && t.literal && eq(t.literal, "Omit") && t.aliasCount == 2) {
    TypeId source = factory_record(c, t.aliasTypeArguments[0], depth + 1);
    return combine_records(c, source, t.aliasTypeArguments[1], true);
  }
  if (t.kind == TYPE_INDEXED && c->graph.types[t.parameter].literal && eq(c->graph.types[t.parameter].literal, "0")) {
    V2Type tuple = c->graph.types[t.base];
    if (tuple.trailing_rest && tuple.aliasCount > 1 && !tuple.all_spreads)
      return factory_record(c, tuple.aliasTypeArguments[0], depth + 1);
  }
  if (t.kind == TYPE_UNION) {
    /* Omit distributes over the keys shared by all constituents. */
    Property *head = NULL;
    V2Type first = c->graph.types[factory_record(c, t.members[0], depth + 1)];
    if (first.kind != TYPE_RECORD || first.base || first.incomplete)
      return TYPE_POISON;
    for (Property *p = first.properties; p; p = p->next) {
      Property *copy = NEW(c->graph.arena, Property);
      *copy = *p;
      bool shared = true;
      for (uint32_t k = 1; k < t.count; k++) {
        Property *q = instance_member(c, t.members[k], p->name);
        if (!q || p->owner || q->owner) {
          shared = false;
          break;
        }
        copy->optional |= q->optional;
        copy->type = pair(c, copy->type, q->type);
        if (copy->type == TYPE_POISON)
          return TYPE_POISON;
      }
      if (shared) {
        copy->next = head;
        head = copy;
      }
    }
    return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = head});
  }
  return concrete_record(c, id, 0);
}

/* Check a distributive object update of the form
   T extends { p: infer P } ? Omit<T, ...> & { p: F<P, K> } : ... . */
static TypeId conditional_update(Checker *c, uint32_t arg, TypeId context, TypeId omitted) {
  V2Type ref = c->graph.types[context], alias = c->graph.types[ref.parameter];
  if (ref.kind != TYPE_DEFERRED || !ref.parameter || !alias.parameters || ref.aliasCount < 2 ||
      ref.aliasCount != alias.aliasCount || node(c, arg).child_count != 2)
    return TYPE_POISON;
  uint32_t spread = child(c, arg, 0), update = child(c, arg, 1);
  if (node(c, spread).kind != KSpreadAssignment || node(c, update).kind != KShorthandPropertyAssignment ||
      node(c, child(c, spread, 0)).kind != KIdentifier)
    return TYPE_POISON;
  TypeId owner = synth_expr(c, child(c, spread, 0));
  if (owner != ref.aliasTypeArguments[0])
    return TYPE_POISON;
  const char *name = text(c, child(c, update, 0));
  TypeId actual = synth_expr(c, child(c, update, 0));
  V2Type value = c->graph.types[actual];
  TypeId next = alias.base;
  bool generic = c->graph.types[owner].kind == TYPE_PARAMETER;
  for (unsigned depth = 0; depth < 16; depth++) {
    V2Type test = c->graph.types[next];
    if (!test.conditional || test.aliasTypeArguments[0] != alias.parameters[0])
      return TYPE_POISON;
    Property *source = member(c->graph.types[test.aliasTypeArguments[1]], name);
    V2Type branch = c->graph.types[test.aliasTypeArguments[2]];
    if (!source || !c->graph.types[source->type].inferred || !branch.intersection || branch.aliasCount != 2)
      return TYPE_POISON;
    V2Type omit = c->graph.types[branch.aliasTypeArguments[0]], fields = c->graph.types[branch.aliasTypeArguments[1]];
    Property *replacement = member(fields, name);
    if (!replacement || !omit.literal || !eq(omit.literal, "Omit") || omit.aliasCount != 2 ||
        v2_relate(&c->graph, omitted, omit.aliasTypeArguments[1]) != REL_TRUE ||
        v2_relate(&c->graph, string_type(c, TYPE_LITERAL, name), omit.aliasTypeArguments[1]) != REL_TRUE)
      return TYPE_POISON;
    V2Type field = c->graph.types[replacement->type];
    if (generic) {
      if (!value.literal || !field.literal || !eq(value.literal, field.literal) || value.aliasCount != 2 ||
          !(eq(value.literal, "Pick") || eq(value.literal, "Omit")) || field.aliasCount != 2 ||
          c->graph.types[value.aliasTypeArguments[0]].base != owner)
        return TYPE_POISON;
    } else {
      if (!field.parameter || field.parameter != value.parameter || field.aliasCount != value.aliasCount ||
          field.aliasCount != ref.aliasCount || field.aliasTypeArguments[0] != source->type ||
          bound(c, source->type) != value.aliasTypeArguments[0])
        return TYPE_POISON;
      for (uint32_t k = 1; k < field.aliasCount; k++) {
        TypeId want = ref.aliasTypeArguments[k], got = value.aliasTypeArguments[k];
        if (field.aliasTypeArguments[k] != alias.parameters[k] ||
            (!accepts_argument(c, got, want, 0) && !satisfies_constraint(c, got, want, 0)))
          return TYPE_POISON;
      }
    }
    next = test.aliasTypeArguments[3];
    if (next == TYPE_NEVER) {
      if (!generic)
        return context;
      if (suppressed_line(c, arg)) {
        diagnostic(c, arg, 2345, "The projected property cannot satisfy every conditional branch.");
        return context;
      }
      break;
    }
  }
  return TYPE_POISON;
}

static TypeId contextual_call(Checker *c, uint32_t i, TypeId context) {
  TypeId callee = expand_alias(c, synth_expr(c, child(c, i, 0)));
  Signature *sig = c->graph.types[bound(c, callee)].signature;
  uint32_t argc = node(c, i).child_count - 1;
  /* Infer T from the first argument of (value: T & Shape<T>, ...).
     Check the remaining intersection member and every dependent argument. */
  if (sig && sig->type_count == 1 && sig->count && sig->parameter && !sig->overload && !sig->rest &&
      argc && argc >= sig->required && argc <= sig->count && node(c, child(c, i, 1)).kind == KThisKeyword) {
    V2Type first = c->graph.types[sig->parameters[0]];
    if (first.intersection && first.aliasCount == 2 && first.aliasTypeArguments[0] == sig->parameter &&
        c->graph.types[first.aliasTypeArguments[1]].kind == TYPE_RECORD) {
      TypeId self = synth_expr(c, child(c, i, 1));
      TypeMapper map = {sig->parameter, self};
      if (self == TYPE_POISON || !satisfies_constraint(c, self, sig->constraint, 0))
        return decline(c, i, "incompatible receiver constraint"), TYPE_POISON;
      V2Type shape = c->graph.types[first.aliasTypeArguments[1]];
      if (shape.base || shape.signature || shape.number_index || shape.construct)
        return TYPE_POISON;
      for (Property *p = shape.properties; p; p = p->next) {
        Property *q = instance_member(c, self, p->name);
        if (!q && p->optional)
          continue;
        TypeId expected = v2_instantiate(&c->graph, p->type, map);
        if (!q || p->owner || q->owner || (q->optional && !p->optional) || expected == TYPE_POISON ||
            (!satisfies_constraint(c, q->type, expected, 0) && !accepts_argument(c, q->type, expected, 0)))
          return decline(c, i, format(c->graph.arena, "incompatible receiver property %s", p->name)), TYPE_POISON;
      }
      for (uint32_t j = 1; j < argc; j++) {
        uint32_t arg = child(c, i, j + 1);
        TypeId want = v2_instantiate(&c->graph, sig->parameters[j], map);
        if (want == TYPE_POISON)
          return TYPE_POISON;
        if (node(c, arg).kind == KObjectLiteralExpression) {
          if (check_expr(c, arg, want, arg) == TYPE_POISON)
            return TYPE_POISON;
        } else {
          TypeId got = synth_expr(c, arg);
          if (got == TYPE_POISON || (!satisfies_constraint(c, got, want, 0) && !accepts_argument(c, got, want, 0)))
            return decline(c, arg, "incompatible dependent argument"), TYPE_POISON;
        }
      }
      return v2_instantiate(&c->graph, sig->result, map);
    }
  }
  if (sig && sig->type_count == 1 && sig->count == 1 && !sig->overload && !sig->rest &&
      sig->result == sig->parameter && ((argc == 1 && context != TYPE_POISON) ||
      (argc == 2 && node(c, child(c, i, 1)).kind == KIntersectionType)) &&
      node(c, child(c, i, argc)).kind == KObjectLiteralExpression) {
    TypeId omitted = omitted_keys(c, sig->parameters[0], sig->parameter);
    if (omitted) {
      if (argc == 2)
        context = annotation(c, child(c, i, 1));
      V2Type ref = c->graph.types[context];
      if (ref.kind == TYPE_DEFERRED && ref.parameter && c->graph.types[c->graph.types[ref.parameter].base].conditional) {
        TypeId result = conditional_update(c, child(c, i, argc), context, omitted);
        if (result != TYPE_POISON)
          return result;
      }
      TypeId input = factory_record(c, context, 0);
      if (input == TYPE_POISON)
        return decline(c, i, "unresolved contextual factory result"), TYPE_POISON;
      if (!satisfies_constraint(c, bound(c, context), sig->constraint, 0) && !accepts_argument(c, input, sig->constraint, 0))
        return decline(c, i, "incompatible factory result"), TYPE_POISON;
      TypeId shape = combine_records(c, concrete_record(c, input, 0), omitted, true);
      if (shape == TYPE_POISON)
        return decline(c, i, "unresolved factory input"), TYPE_POISON;
      uint32_t arg = child(c, i, argc);
      return initializer(c, arg, shape, arg, c->graph.types[context].kind == TYPE_APPLICATION ? context : input) == TYPE_POISON ? TYPE_POISON : context;
    }
  }
  if (c->jsx_factory && sig && sig->overload && sig->rest && c->graph.types[callee].namespace_entries)
    return jsx_call(c, i, callee);
  if (c->graph.types[callee].kind == TYPE_CLASS && node(c, i).kind != KNewExpression)
    return TYPE_POISON;
  if (c->graph.types[callee].kind == TYPE_UNION) {
    V2Type u = c->graph.types[callee];
    TypeId result = TYPE_NEVER;
    uint32_t maximum = 0;
    for (uint32_t k = 0; k < u.count; k++) {
      V2Type part = c->graph.types[u.members[k]];
      if (part.kind == TYPE_LIB && eq(part.literal, "Function")) {
        result = TYPE_ANY;
        maximum = argc;
        continue;
      }
      Signature *fn = part.signature;
      if (!fn || fn->required > argc || fn->parameter || fn->generic ||
          fn->overload || fn->rest || !fn->result)
        return TYPE_POISON;
      if (fn->count > maximum)
        maximum = fn->count;
      result = pair(c, result, fn->result);
    }
    if (argc > maximum)
      return TYPE_POISON;
    for (uint32_t j = 0; j < argc; j++) {
      uint32_t arg = child(c, i, j + 1);
      TypeId argument = TYPE_POISON;
      if (node(c, arg).kind == KObjectLiteralExpression && node(c, arg).child_count &&
          node(c, child(c, arg, 0)).kind == KPropertyAssignment) {
        Signature *first = c->graph.types[u.members[0]].signature;
        if (!first || j >= first->count)
          return TYPE_POISON;
        argument = check_expr(c, arg, first->parameters[j], arg);
      } else
        argument = synth_expr(c, arg);
      if (argument == TYPE_POISON)
        return TYPE_POISON;
      for (uint32_t k = 0; k < u.count; k++) {
        Signature *fn = c->graph.types[u.members[k]].signature;
        if (fn && j < fn->count && !accepts_argument(c, argument, fn->parameters[j], 0)) {
          V2Type choices = c->graph.types[expand_alias(c, fn->parameters[j])];
          if ((choices.kind != TYPE_UNION && choices.kind != TYPE_APPLICATION) ||
              !suppressed_line(c, arg) || c->graph.types[argument].kind != TYPE_RECORD)
            return TYPE_POISON;
          bool disjoint = true;
          for (uint32_t h = 0; h < (choices.kind == TYPE_UNION ? choices.count : 1); h++) {
            bool conflict = false;
            for (Property *p = c->graph.types[argument].properties; p; p = p->next) {
              Property *q = instance_member(c, choices.kind == TYPE_UNION ? choices.members[h] : fn->parameters[j], p->name);
              if (q && !q->optional && v2_relate(&c->graph, p->type, q->type) == REL_FALSE)
                conflict = true;
            }
            disjoint &= conflict;
          }
          if (!disjoint)
            return TYPE_POISON;
          diagnostic(c, arg, 2345, "The argument is incompatible with a callable union member.");
        }
      }
    }
    return result;
  }
  if (callee == TYPE_ERROR && c->module->reports) {
    for (uint32_t k = 0; k < argc; k++)
      if (synth_expr(c, child(c, i, k + 1)) == TYPE_POISON)
        return TYPE_POISON;
    return TYPE_ERROR;
  }
  if (callee == TYPE_ANY || (c->graph.types[callee].kind == TYPE_LIB && eq(c->graph.types[callee].literal, "Function"))) {
    for (uint32_t k = 0; k < argc; k++)
      if (synth_expr(c, child(c, i, k + 1)) == TYPE_POISON)
        return TYPE_POISON;
    return TYPE_ANY;
  }
  if (argc == 1 && primitive_guard(c, sig))
    return synth_expr(c, child(c, i, 1)) == TYPE_POISON ? TYPE_POISON : TYPE_BOOLEAN;
  if (sig && !sig->rest && !sig->overload && !sig->parameter && argc == 1 &&
      node(c, child(c, i, 1)).kind == KSpreadElement) {
    TypeId source = synth_expr(c, child(c, child(c, i, 1), 0));
    V2Type args = c->graph.types[source];
    if (args.kind != TYPE_TUPLE || args.count > sig->count || args.count - args.optional_count < sig->required)
      return TYPE_POISON;
    for (uint32_t k = 0; k < args.count; k++)
      if (v2_relate(&c->graph, args.members[k], sig->parameters[k]) != REL_TRUE)
        return TYPE_POISON;
    return sig->result;
  }
  if (sig && sig->rest && sig->count == 1 && !sig->parameter && !sig->overload &&
      c->graph.types[sig->parameters[0]].kind == TYPE_TUPLE) {
    V2Type tuple = c->graph.types[sig->parameters[0]];
    if (argc > tuple.count || argc + tuple.optional_count < tuple.count)
      return TYPE_POISON;
    for (unsigned j = 0; j < argc; j++) {
      uint32_t arg = child(c, i, j + 1);
      if (check_expr(c, arg, tuple.members[j], arg) == TYPE_POISON)
        return TYPE_POISON;
    }
    return expand_alias(c, sig->result);
  }
  if (sig && sig->rest && !sig->parameter && !sig->generic && !sig->overload && argc && argc == sig->count &&
      node(c, child(c, i, argc)).kind == KSpreadElement && node(c, child(c, i, argc)).child_count == 1) {
    for (uint32_t k = 0; k + 1 < argc; k++) {
      uint32_t arg = child(c, i, k + 1);
      if (check_expr(c, arg, sig->parameters[k], arg) == TYPE_POISON)
        return TYPE_POISON;
    }
    TypeId array = synth_expr(c, child(c, child(c, i, argc), 0));
    TypeId target = sig->parameters[argc - 1];
    return accepts_argument(c, array, target, 0) ? sig->result : TYPE_POISON;
  }
  if (sig && sig->rest && !sig->overload && sig->count == 1 && sig->type_count == 1 &&
      sig->parameters[0] == sig->parameter && c->graph.types[sig->constraint].kind == TYPE_ARRAY && argc &&
      node(c, child(c, i, 1)).kind != KSpreadElement)
    return generic_call(c, i, sig, context);
  if (sig && sig->parameter && sig->type_count == 1 && !sig->overload && !sig->rest) {
    Signature *constraint = c->graph.types[sig->constraint].signature;
    if (constraint && constraint->rest && constraint->count == 1 && !constraint->this_type &&
        c->graph.types[constraint->parameters[0]].kind == TYPE_ARRAY &&
        c->graph.types[constraint->parameters[0]].base == TYPE_ANY && sig->result == sig->parameter &&
        sig->count == 2 && argc == 2 && sig->parameters[0] == sig->parameter && sig->parameters[1] == TYPE_NUMBER) {
      TypeId fn = synth_expr(c, child(c, i, 1));
      Signature *actual = c->graph.types[fn].signature;
      if (!actual || actual->generic || actual->overload || !actual->result ||
          v2_relate(&c->graph, actual->result, constraint->result) != REL_TRUE ||
          check_expr(c, child(c, i, 2), TYPE_NUMBER, child(c, i, 2)) == TYPE_POISON)
        return TYPE_POISON;
      return fn;
    }
    V2Type result = c->graph.types[sig->result], expected = c->graph.types[context];
    if (result.kind == TYPE_COLLECTION && expected.kind == TYPE_COLLECTION && result.count == 2 &&
        eq(result.literal, "IteratorObject") && eq(expected.literal, result.literal) &&
        result.members[0] == sig->parameter && sig->constraint == TYPE_UNKNOWN &&
        argc && argc >= sig->required && argc <= sig->count && node(c, child(c, i, 1)).kind == KFunctionExpression) {
      TypeMapper map = {sig->parameter, expected.members[0]};
      for (uint32_t j = 0; j < argc; j++) {
        TypeId want = v2_instantiate(&c->graph, sig->parameters[j], map);
        uint32_t arg = child(c, i, j + 1);
        if (want == TYPE_POISON || (node(c, arg).kind == KFunctionExpression ?
            !contextual_method(c, arg, 0, want) : check_expr(c, arg, want, arg) == TYPE_POISON))
          return TYPE_POISON;
      }
      return v2_instantiate(&c->graph, sig->result, map);
    }
    if (argc == 2 && sig->count == 2 && c->graph.types[sig->parameters[0]].kind == TYPE_ARRAY &&
        c->graph.types[sig->parameters[0]].base == sig->parameter && node(c, child(c, i, 2)).kind == KArrowFunction &&
        node(c, child(c, i, 1)).kind == KCallExpression) {
      TypeId input = synth_expr(c, child(c, i, 1));
      V2Type array = c->graph.types[input];
      if (array.kind == TYPE_DEFERRED && array.parameter && array.aliasCount == 1 &&
          c->graph.types[array.base].kind == TYPE_ARRAY && c->graph.types[array.aliasTypeArguments[0]].kind == TYPE_ARRAY) {
        TypeId element = c->graph.types[array.aliasTypeArguments[0]].base;
        TypeMapper map = {sig->parameter, element};
        TypeId fn = v2_instantiate(&c->graph, sig->parameters[1], map);
        if (fn != TYPE_POISON && contextual_arrow(c, child(c, i, 2), c->graph.types[fn].signature) != TYPE_POISON)
          return v2_instantiate(&c->graph, sig->result, map);
      }
    }
    if (sig->count == 3 && argc == 3 && sig->parameters[2] == sig->parameter &&
        node(c, child(c, i, 2)).kind == KArrowFunction && node(c, child(c, i, 3)).kind == KStringLiteral &&
        c->graph.types[sig->parameters[1]].kind == TYPE_FUNCTION && sig->constraint == TYPE_UNKNOWN) {
      TypeMapper map = {sig->parameter, TYPE_STRING};
      for (uint32_t j = 0; j < 3; j++) {
        TypeId expected = v2_instantiate(&c->graph, sig->parameters[j], map);
        uint32_t arg = child(c, i, j + 1);
        if (expected == TYPE_POISON || check_expr(c, arg, expected, arg) == TYPE_POISON)
          return TYPE_POISON;
      }
      return v2_instantiate(&c->graph, sig->result, map);
    }
    if (sig->count == 2 && argc == 2 && sig->parameters[0] == sig->parameter &&
        sig->constraint == TYPE_UNKNOWN && c->graph.types[sig->parameters[1]].kind == TYPE_FUNCTION &&
        node(c, child(c, i, 2)).kind == KIdentifier)
      return generic_call(c, i, sig, context);
    if (sig->count >= 2 && argc == sig->count && sig->parameters[0] == sig->parameter &&
        c->graph.types[sig->constraint].kind == TYPE_FUNCTION && sig->result == sig->parameter)
      return generic_call(c, i, sig, context);
    if (argc == sig->count + 1) {
      uint16_t kind = node(c, child(c, i, 1)).kind;
      if (kind == KTypeReference || kind == KUnionType || kind == KNumberKeyword || kind == KStringKeyword || kind == KVoidKeyword)
        return generic_call(c, i, sig, context);
    }
    for (uint32_t k = 0; k < sig->count && k < argc; k++) {
      V2Type param = c->graph.types[sig->parameters[k]];
      if (param.kind == TYPE_ARRAY && c->graph.types[param.base].literal &&
          eq(c->graph.types[param.base].literal, "variadic tuple"))
        return generic_call(c, i, sig, context);
      if (param.kind == TYPE_COLLECTION && param.count && param.members[0] == sig->parameter &&
          eq(param.literal, "Iterator") && sig->constraint == TYPE_UNKNOWN)
        return generic_call(c, i, sig, context);
      if (param.kind == TYPE_ARRAY && ((param.base == sig->parameter &&
          (node(c, child(c, i, k + 1)).kind == KArrayLiteralExpression ||
           (sig->constraint == TYPE_UNKNOWN && !sig->key_parameter && argc >= sig->required && argc <= sig->count))) ||
          (c->graph.types[param.base].kind == TYPE_ARRAY && c->graph.types[param.base].base == sig->parameter)))
        return generic_call(c, i, sig, context);
      Signature *fn = param.signature;
      if (fn && ((!fn->count && fn->result == sig->parameter) ||
                 (k && c->graph.types[sig->parameters[0]].kind == TYPE_COLLECTION)) &&
          node(c, child(c, i, k + 1)).kind == KArrowFunction)
        return generic_call(c, i, sig, context);
    }
  }
  if (sig && !sig->key_parameter && ((sig->generic && sig->type_count && !sig->parameter) || sig->type_count > 1 || (sig->overload && sig->overload->type_count)))
    return generic_call(c, i, sig, context);
  if (sig && sig->overload) {
    for (Signature *overload = sig->overload; overload; overload = overload->overload)
      if (overload->type_count)
        return generic_call(c, i, sig, context);
    TypeId *args = alloc_zero(c->graph.arena, (argc + 1) * sizeof *args);
    for (uint32_t k = 0; k < argc; k++) {
      args[k] = synth_expr(c, child(c, i, k + 1));
      if (args[k] == TYPE_POISON)
        return TYPE_POISON;
    }
    /* The linked list is in reverse declaration order. */
    TypeId selected = TYPE_POISON;
    bool specialized = false;
    for (Signature *s = sig->implementation ? sig->overload : sig; s; s = s->overload) {
      if (s->generic || s->parameter)
        return TYPE_POISON;
      if (s->rest && s->count && argc < s->count) {
        if (argc < s->required)
          continue;
      } else if (s->rest)
        return TYPE_POISON;
      if (argc < s->required || argc > s->count)
        continue;
      bool matches = true, literal = false;
      for (uint32_t k = 0; k < argc; k++) {
        TypeId actual = args[k];
        V2Type param = c->graph.types[s->parameters[k]];
        if (param.kind == TYPE_LITERAL && param.base == TYPE_STRING) {
          literal = true;
          if (node(c, child(c, i, k + 1)).kind == KStringLiteral) {
            const char *value = slice(c, child(c, i, k + 1), 1, 1);
            if (!value)
              return TYPE_POISON;
            actual = string_type(c, TYPE_LITERAL, value);
          }
        }
        uint32_t arg = child(c, i, k + 1);
        if (param.kind == TYPE_RECORD && !param.base && !param.signature && param.properties &&
            !param.properties->next && !param.properties->optional && !param.properties->owner &&
            node(c, arg).kind == KObjectLiteralExpression && node(c, arg).child_count == 1) {
          uint32_t field = child(c, arg, 0);
          if (node(c, field).kind == KPropertyAssignment && node(c, field).child_count == 2 &&
              eq(text(c, child(c, field, 0)), param.properties->name) && node(c, child(c, field, 1)).kind == KStringLiteral) {
            const char *value = slice(c, child(c, field, 1), 1, 1);
            if (value && v2_relate(&c->graph, string_type(c, TYPE_LITERAL, value), param.properties->type) == REL_TRUE)
              continue;
          }
        }
        Relation r = v2_relate(&c->graph, actual, s->parameters[k]);
        if (r == REL_MAYBE && matches) {
          if (c->graph.types[actual].kind == TYPE_ARRAY && param.kind == TYPE_ARRAY &&
              c->graph.types[actual].base == param.base && !param.readonly && c->graph.types[actual].readonly)
            matches = false;
          else if (actual == TYPE_STRING && param.kind == TYPE_ARRAY)
            matches = false;
          else
            return TYPE_POISON;
        }
        matches &= r == REL_TRUE;
      }
      if (matches && (literal || !specialized)) {
        selected = s->result;
        specialized = literal;
      }
    }
    return selected;
  }
  /* A direct recursive return contributes no new type to the inferred union.
     A nested closure may use the same fact only after the outer result is any. */
  Signature discarded;
  if (sig && !sig->result && sig == c->inferring_signature && c->inference_owner && !sig->async &&
      !sig->generator && !sig->overload && node(c, i).parent != V2_NONE &&
      node(c, node(c, i).parent).kind == KReturnStatement) {
    TypeId prior = c->inference_owner->inferred;
    if (prior == TYPE_ANY || (c == c->inference_owner && prior != TYPE_NEVER && prior != TYPE_POISON)) {
      discarded = *sig;
      discarded.result = prior;
      sig = &discarded;
    }
  }
  if (sig && !sig->result && sig == c->inferring_signature && c == c->inference_owner &&
      !sig->async && !sig->generator && !sig->overload && c->inferred == TYPE_BOOLEAN && node(c, i).parent != V2_NONE) {
    uint32_t parent = node(c, i).parent;
    if (node(c, parent).kind == KBinaryExpression && node(c, parent).parent != V2_NONE &&
        node(c, node(c, parent).parent).kind == KVariableDeclaration &&
        node(c, child(c, parent, 1)).kind == KBarBarToken) {
      discarded = *sig;
      discarded.result = TYPE_BOOLEAN;
      sig->recursive_boolean = true;
      sig = &discarded;
    }
  }
  /* Discarded calls can be checked before the return type is inferred. */
  if (sig && !sig->result && sig->implementation && !sig->generic && node(c, i).parent != V2_NONE &&
      node(c, node(c, i).parent).kind == KExpressionStatement) {
    discarded = *sig;
    discarded.result = TYPE_VOID;
    sig = &discarded;
  }
  if (callee == TYPE_NEVER && suppressed_line(c, i)) {
    for (uint32_t j = 1; j <= argc; j++)
      if (synth_expr(c, child(c, i, j)) == TYPE_POISON)
        return TYPE_POISON;
    diagnostic(c, i, 2349, "This expression is not callable.");
    return TYPE_ANY;
  }
  if (!sig || !sig->result || (sig->generic && sig->ambient) || (!sig->implementation && !sig->ambient))
    return TYPE_POISON;
  if (!argc && sig->required == 1 && sig->count == 1 && !sig->rest && !sig->generic &&
      c->graph.types[sig->parameters[0]].kind == TYPE_UNION &&
      without(c, sig->parameters[0], TYPE_VOID) != sig->parameters[0])
    return sig->result;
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
    if (argc == 2 && sig->count == 2 && sig->parameters[0] == sig->parameter &&
        c->graph.types[sig->parameters[1]].kind == TYPE_ARRAY &&
        c->graph.types[sig->parameters[1]].base == sig->key_parameter) {
      TypeId owner = synth_expr(c, child(c, i, 1));
      TypeId keys_arg = synth_expr(c, child(c, i, 2));
      V2Type list = c->graph.types[keys_arg];
      if (list.kind != TYPE_ARRAY || (list.readonly && !c->graph.types[sig->parameters[1]].readonly) ||
          c->graph.types[list.base].kind != TYPE_PARAMETER || c->graph.types[list.base].parameter != owner ||
          !accepts_argument(c, owner, sig->constraint, 0))
        return TYPE_POISON;
      TypeMapper key = {sig->key_parameter, list.base};
      return v2_instantiate(&c->graph, sig->result, (TypeMapper){sig->parameter, owner, &key});
    }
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
  if (sig->type_count > 1)
    return TYPE_POISON;
  TypeMapper mapper = {sig->parameter, TYPE_POISON};
  if (node(c, i).kind == KNewExpression && sig->parameter && sig->count == 1 && argc == 1) {
    V2Type tuple = c->graph.types[sig->parameters[0]];
    if (tuple.trailing_rest && tuple.aliasCount == 2) {
      TypeId item = tuple.aliasTypeArguments[0];
      V2Type rest = c->graph.types[tuple.aliasTypeArguments[1]], projected = c->graph.types[item];
      if (rest.kind == TYPE_ARRAY && projected.kind == TYPE_INDEXED &&
          c->graph.types[rest.base].kind == TYPE_INDEXED && concrete_projection(c, item, 0) == TYPE_POISON) {
        V2Type param = c->graph.types[sig->parameter];
        mapper.argument = param.default_type ? param.default_type : param.base;
      }
    }
  }
  if (node(c, i).kind == KNewExpression && sig->parameter && c->graph.types[sig->result].parameter_count == 1 &&
      c->graph.types[context].kind == TYPE_RECORD && c->graph.types[context].parameter &&
      c->graph.types[sig->parameter].base == TYPE_UNKNOWN) {
    V2Type model = c->graph.types[context];
    for (Property *p = model.properties; p; p = p->next) {
      Property *q = member(c->graph.types[sig->result], p->name);
      Signature *method = q ? c->graph.types[q->type].signature : NULL;
      Signature *wanted = c->graph.types[p->type].signature;
      if (!method || !wanted || method->count != wanted->count)
        continue;
      for (uint32_t k = 0; k < method->count; k++)
        if (method->parameters[k] == sig->parameter)
          mapper.argument = wanted->parameters[k];
    }
  }
  if (sig->parameter && argc && sig->count && c->graph.types[sig->parameters[0]].kind == TYPE_ARRAY &&
      c->graph.types[sig->parameters[0]].base == sig->parameter && node(c, child(c, i, 1)).kind == KIdentifier) {
    TypeId input = synth_expr(c, child(c, i, 1));
    V2Type list = c->graph.types[input];
    if (list.kind == TYPE_ARRAY && c->graph.types[list.base].kind == TYPE_PARAMETER &&
        accepts_argument(c, list.base, sig->constraint, 0))
      mapper.argument = list.base;
  }
  for (uint32_t j = 0; j < argc; j++) {
    uint32_t arg = child(c, i, j + 1);
    TypeId want = sig->rest && j >= sig->count - 1 ? c->graph.types[sig->parameters[sig->count - 1]].base : sig->parameters[j];
    if (sig->parameter && j >= sig->required && c->graph.types[want].kind == TYPE_UNION &&
        without(c, want, TYPE_UNDEFINED) == sig->parameter && node(c, arg).kind == KIdentifier &&
        c->graph.types[synth_expr(c, arg)].kind == TYPE_PARAMETER)
      want = sig->parameter;
    bool instantiate = c->graph.types[want].kind == TYPE_ARRAY || c->graph.types[want].kind == TYPE_APPLICATION ||
        c->graph.types[want].trailing_rest;
    if (mapper.argument != TYPE_POISON && c->graph.types[want].kind == TYPE_UNION) {
      /* A generic callback binds its own parameters. Preserve its identity. */
      TypeId present = without(c, want, TYPE_UNDEFINED);
      V2Type callback = c->graph.types[present];
      instantiate = callback.kind == TYPE_APPLICATION || (callback.kind == TYPE_FUNCTION && callback.signature &&
                    !callback.signature->generic && !callback.signature->overload);
    }
    if (mapper.argument != TYPE_POISON && instantiate) {
      want = v2_instantiate(&c->graph, want, mapper);
      if (want == TYPE_POISON)
        return TYPE_POISON;
    }
    if (sig->rest && j + 1 == argc && j >= sig->count - 1 && node(c, arg).kind == KSpreadElement &&
        node(c, arg).child_count == 1 && want == sig->parameter && mapper.argument != TYPE_POISON) {
      TypeId spread = synth_expr(c, child(c, arg, 0));
      if (c->graph.types[spread].kind != TYPE_ARRAY ||
          v2_relate(&c->graph, c->graph.types[spread].base, mapper.argument) != REL_TRUE)
        return TYPE_POISON;
      continue;
    }
    V2Type projected = c->graph.types[want];
    if (projected.kind == TYPE_INDEXED && projected.parameter == sig->parameter && projected.default_type &&
        mapper.argument != TYPE_POISON) {
      want = indexed_properties(c, c->graph.types[projected.base], mapper.argument);
      if (node(c, arg).kind == KObjectLiteralExpression)
        want = without(c, want, TYPE_UNDEFINED);
    }
    if (node(c, arg).kind == KArrayLiteralExpression)
      want = without(c, want, TYPE_UNDEFINED);
    if ((node(c, arg).kind == KNewExpression && c->graph.types[want].kind == TYPE_COLLECTION &&
         node(c, arg).child_count == 1) ||
        (node(c, arg).kind == KObjectLiteralExpression && (c->graph.types[want].kind == TYPE_RECORD ||
         c->graph.types[want].kind == TYPE_APPLICATION)) ||
        (node(c, arg).kind == KArrayLiteralExpression && (c->graph.types[want].kind == TYPE_TUPLE || c->graph.types[want].kind == TYPE_ARRAY))) {
      if (check_expr(c, arg, want, arg) == TYPE_POISON)
        return TYPE_POISON;
      continue;
    }
    TypeId got;
    if (node(c, arg).kind == KObjectLiteralExpression && sig->parameter && want == sig->parameter &&
        c->graph.types[sig->constraint].kind == TYPE_APPLICATION) {
      TypeId prior = c->contextual_object;
      c->contextual_object = sig->constraint;
      got = synth_expr(c, arg);
      c->contextual_object = prior;
    } else if (node(c, arg).kind == KArrowFunction) {
      want = without(c, want, TYPE_UNDEFINED);
      got = contextual_arrow(c, arg, c->graph.types[want].signature);
    } else
      got = synth_expr(c, arg);
    if (got == TYPE_POISON)
      return TYPE_POISON;
    if (c->graph.types[want].kind == TYPE_DEFERRED && c->graph.types[want].parameter) {
      V2Type ref = c->graph.types[want];
      V2Type body = c->graph.types[c->graph.types[ref.parameter].base];
      if (body.conditional && ref.aliasCount == 1 &&
          v2_relate(&c->graph, body.aliasTypeArguments[0], ref.aliasTypeArguments[0]) == REL_TRUE &&
          body.aliasTypeArguments[1] == c->graph.types[ref.parameter].parameter)
        want = body.aliasTypeArguments[2];
    }
    if (sig->type_count == 1 && sig->parameter && sig->count == 1 && !sig->required &&
        !sig->rest && c->graph.types[want].kind == TYPE_UNION) {
      V2Type formal = c->graph.types[without(c, want, TYPE_UNDEFINED)];
      V2Type actual = c->graph.types[without(c, got, TYPE_UNDEFINED)];
      if (formal.kind == TYPE_APPLICATION && actual.kind == TYPE_APPLICATION && formal.base == actual.base &&
          formal.count == 1 && actual.count == 1 && formal.members[0] == sig->parameter &&
          satisfies_constraint(c, actual.members[0], sig->constraint, 0)) {
        mapper.argument = actual.members[0];
        want = v2_instantiate(&c->graph, want, mapper);
        if (want == TYPE_POISON)
          return TYPE_POISON;
      }
    }
    if (sig->parameter && want == sig->parameter) {
      TypeId candidate = c->graph.types[got].fresh ? widen(c, got) : got;
      V2Type literal = c->graph.types[got];
      if (literal.kind == TYPE_LITERAL && literal.base == TYPE_STRING && sig->constraint != TYPE_UNKNOWN) {
        const char *key = literal_key(c, got);
        if (!key)
          return TYPE_POISON;
        candidate = got = string_type(c, TYPE_LITERAL, key);
      }
      if (mapper.argument != TYPE_POISON && mapper.argument != candidate) {
        if (c->graph.types[candidate].kind != TYPE_INDEXED || c->graph.types[mapper.argument].kind != TYPE_INDEXED ||
            v2_relate(&c->graph, candidate, mapper.argument) != REL_TRUE ||
            v2_relate(&c->graph, mapper.argument, candidate) != REL_TRUE)
          return TYPE_POISON;
      } else
        mapper.argument = candidate;
      want = sig->constraint;
      if (satisfies_constraint(c, candidate, want, 0))
        continue;
    } else if (sig->generic && c->graph.types[want].kind == TYPE_PARAMETER) {
      if (got != TYPE_ANY)
        return TYPE_POISON;
      want = bound(c, want);
    }
    if (c->graph.types[want].kind == TYPE_DEFERRED && c->graph.types[want].parameter) {
      TypeId actual = resolve_context(c, got), expected = resolve_context(c, want);
      if (expected != TYPE_POISON && actual != TYPE_POISON && v2_relate(&c->graph, actual, expected) == REL_TRUE)
        continue;
    }
    if (node(c, arg).kind == KStringLiteral && (c->graph.types[want].kind == TYPE_UNION ||
        c->graph.types[want].kind == TYPE_LITERAL)) {
      const char *value = slice(c, arg, 1, 1);
      if (value && v2_relate(&c->graph, string_type(c, TYPE_LITERAL, value), want) == REL_TRUE)
        continue;
    }
    if (mapper.argument != TYPE_POISON && c->graph.types[want].kind == TYPE_UNION &&
        satisfies_constraint(c, got, want, 0))
      continue;
    if ((c->graph.types[got].kind == TYPE_PARAMETER && v2_relate(&c->graph, bound(c, got), want) == REL_TRUE) ||
        ((c->graph.types[want].kind == TYPE_APPLICATION || c->graph.types[want].kind == TYPE_FUNCTION) &&
         accepts_argument(c, got, want, 0)))
      continue;
    if (c->jsx_factory && structural_container(c, got, want))
      continue;
    V2Type input = c->graph.types[got], projection = c->graph.types[want];
    if (projection.intersection && input.kind == TYPE_RECORD) {
      TypeId record = concrete_record(c, want, 0);
      if (record != TYPE_POISON && accepts_argument(c, got, record, 0))
        continue;
    }
    if (input.kind == TYPE_INDEXED && projection.kind == TYPE_INDEXED && input.base == projection.base &&
        projection.excluded == TYPE_UNDEFINED && c->graph.types[input.parameter].literal &&
        eq(c->graph.types[input.parameter].literal, "keyof") &&
        v2_relate(&c->graph, input.parameter, projection.parameter) == REL_TRUE)
      continue;
    if ((c->graph.types[want].kind == TYPE_UNION || c->graph.types[want].trailing_rest) && accepts_argument(c, got, want, 0))
      continue;
    if (got == TYPE_UNKNOWN && c->graph.types[want].kind == TYPE_UNION && suppressed_line(c, arg)) {
      V2Type options = c->graph.types[want];
      bool records = options.count != 0;
      for (uint32_t k = 0; k < options.count; k++) {
        V2Type arm = c->graph.types[options.members[k]];
        records &= arm.kind == TYPE_RECORD && (arm.properties || arm.base || arm.number_index);
      }
      if (records) {
        diagnostic(c, arg, 2345, "Argument of type 'unknown' is not assignable to the required object type.");
        continue;
      }
    }
    if (node(c, arg).kind == KThisKeyword && c->graph.types[got].kind == TYPE_APPLICATION &&
        (satisfies_constraint(c, got, want, 0) || accepts_argument(c, got, want, 0)))
      continue;
    if (check_type(c, arg, got, want, true) == TYPE_POISON) {
      return TYPE_POISON;
    }
  }
  V2Type result = c->graph.types[sig->result];
  if (sig->predicate && sig->result == TYPE_BOOLEAN && sig->type_count == 1 &&
      sig->predicate == sig->parameter && c->graph.types[sig->parameter].default_type)
    return TYPE_BOOLEAN;
  if (sig->parameter && result.kind == TYPE_DEFERRED && result.parameter && mapper.argument == TYPE_ANY) {
    V2Type alias = c->graph.types[result.parameter], body = c->graph.types[alias.base];
    if (body.intersection && alias.parameters && alias.aliasCount == result.aliasCount)
      for (uint32_t k = 0; k < body.aliasCount; k++)
        for (uint32_t j = 0; j < alias.aliasCount; j++)
          if (body.aliasTypeArguments[k] == alias.parameters[j] && result.aliasTypeArguments[j] == sig->parameter)
            return TYPE_ANY;
  }
  if (sig->parameter && result.kind == TYPE_INDEXED && result.parameter == sig->parameter && result.default_type) {
    TypeId projected = indexed_properties(c, c->graph.types[result.base], mapper.argument);
    return result.excluded ? without(c, projected, result.excluded) : projected;
  }
  if (sig->parameter && sig->result == sig->parameter && mapper.argument == TYPE_POISON && sig->constraint == TYPE_UNKNOWN)
    return context;
  if (sig->parameter && mapper.argument == TYPE_POISON && sig->type_count == 1 &&
      (!sig->count || (!argc && !sig->required) || (argc < sig->count && c->graph.types[sig->parameter].default_type))) {
    V2Type param = c->graph.types[sig->parameter];
    mapper.argument = param.default_type ? param.default_type : param.base;
  }
  if (node(c, i).kind == KNewExpression && sig->parameter && mapper.argument == TYPE_POISON &&
      result.parameter_count == 1 && c->graph.types[sig->parameter].default_type &&
      sig->count == 1 && c->graph.types[sig->parameters[0]].kind == TYPE_ARRAY &&
      sig->result == c->self && result.incomplete) {
    TypeId *args = NEW(c->graph.arena, TypeId);
    *args = c->graph.types[sig->parameter].default_type;
    return v2_type(&c->graph, (V2Type){.kind = TYPE_APPLICATION, .base = sig->result, .members = args, .count = 1});
  }
  return sig->parameter ? v2_instantiate(&c->graph, sig->result, mapper) : sig->result;
}

/* Materialize only primitive property signatures of the active interface. */
static TypeId property(Checker *c, TypeId base, const char *name) {
  V2Type record = c->graph.types[base];
  if (eq(name, "size") && ((record.kind == TYPE_LIB && eq(record.literal, "Blob")) ||
      (record.kind == TYPE_COLLECTION && (eq(record.literal, "Map") || eq(record.literal, "Set")))) &&
      lib_member(c, record.literal, name))
    return TYPE_NUMBER;
  if (eq(name, "length") && (record.kind == TYPE_ARRAY || (record.kind == TYPE_DEFERRED &&
      record.literal && eq(record.literal, "Readonly") && record.aliasCount == 1 &&
      c->graph.types[record.aliasTypeArguments[0]].kind == TYPE_ARRAY)))
    return TYPE_NUMBER;
  if (record.kind == TYPE_RECORD && record.base && !record.properties && !record.signature)
    return record.base;
  if (c->graph.types[base].kind == TYPE_LIB && eq(c->graph.types[base].literal, "CryptoKey") &&
      eq(name, "type") && lib_member(c, "CryptoKey", name))
    return library_type(c, "KeyType");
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
      if ((member.kind != KPropertySignature && member.kind != KMethodSignature && member.kind != KGetAccessor) || !member.child_count)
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

/* Resolve only the requested member of a recursive generic class. */
static Property *instance_member(Checker *c, TypeId id, const char *name) {
  V2Type t = c->graph.types[id];
  if (t.kind == TYPE_DEFERRED && t.parameter && t.aliasCount == 1) {
    V2Type alias = c->graph.types[t.parameter], body = c->graph.types[alias.base];
    if (alias.parameter && body.intersection && body.aliasCount == 2) {
      V2Type left = c->graph.types[body.aliasTypeArguments[0]], right = c->graph.types[body.aliasTypeArguments[1]];
      Property *p = member(right, name);
      if (p && !p->owner && !p->optional && p->type == alias.parameter && left.literal &&
          eq(left.literal, "Omit") && left.aliasCount == 2 &&
          v2_relate(&c->graph, string_type(c, TYPE_LITERAL, name), left.aliasTypeArguments[1]) == REL_TRUE) {
        Property *result = NEW(c->graph.arena, Property);
        *result = *p;
        result->type = t.aliasTypeArguments[0];
        return result;
      }
    }
  }
  if (t.kind != TYPE_APPLICATION)
    return member(t, name);
  V2Type target = c->graph.types[t.base];
  Property *p = member(target, name);
  if (!p || target.incomplete)
    return NULL;
  TypeMapper *map = alloc_zero(c->graph.arena, (t.count + 1) * sizeof *map);
  map[0] = (TypeMapper){t.base, id};
  for (uint32_t k = 0; k < t.count; k++)
    map[k + 1] = (TypeMapper){target.parameters[k], t.members[k], &map[k]};
  Property *result = NEW(c->graph.arena, Property);
  *result = *p;
  result->type = v2_instantiate(&c->graph, p->type, map[t.count]);
  return result->type == TYPE_POISON ? NULL : result;
}

/* A union call narrows the receiver only when every arm exposes the
   same zero-argument predicate. Compare the instantiated target shapes. */
static TypeId receiver_predicate(Checker *c, V2Type receiver, const char *name) {
  TypeId predicate = 0;
  if (receiver.kind != TYPE_UNION)
    return 0;
  for (uint32_t k = 0; k < receiver.count; k++) {
    Property *p = instance_member(c, receiver.members[k], name);
    if (!p || p->optional || p->owner)
      return 0;
    Signature *sig = c->graph.types[p->type].signature;
    if (!sig || sig->count || sig->overload || !sig->predicate)
      return 0;
    if (predicate && (v2_relate(&c->graph, predicate, sig->predicate) != REL_TRUE ||
                      v2_relate(&c->graph, sig->predicate, predicate) != REL_TRUE))
      return 0;
    predicate = sig->predicate;
  }
  return predicate;
}

static TypeId infer_callback(Checker *c, uint32_t i, TypeId input, bool indexed) {
  V2AstNode n = node(c, i);
  bool expression = n.kind == KFunctionExpression && n.child_count >= 2 &&
      node(c, child(c, i, 0)).kind == KParameter && node(c, child(c, i, n.child_count - 1)).kind == KBlock;
  if (n.kind != KArrowFunction && !expression) {
    TypeId fn = without(c, synth_expr(c, i), TYPE_UNDEFINED);
    Signature *sig = c->graph.types[fn].signature;
    if (sig && sig->implementation && sig->overload)
      sig = sig->overload;
    if (sig && !sig->count && !sig->generic && !sig->overload && sig->result)
      return sig->result;
    if (!sig || sig->count != 1 || sig->overload || !sig->result)
      return TYPE_POISON;
    if (sig->type_count) {
      TypeMapper *map = alloc_zero(c->graph.arena, sig->type_count * sizeof *map);
      for (uint32_t k = 0; k < sig->type_count; k++)
        map[k] = (TypeMapper){sig->type_params[k], 0, k + 1 < sig->type_count ? &map[k + 1] : NULL};
      if (!infer_argument(c, map, sig->parameters[0], input, 0))
        return TYPE_POISON;
      for (uint32_t k = 0; k < sig->type_count; k++)
        if (!map[k].argument || v2_relate(&c->graph, map[k].argument, c->graph.types[map[k].parameter].base) != REL_TRUE)
          return TYPE_POISON;
      return v2_instantiate(&c->graph, sig->result, map[0]);
    }
    return v2_relate(&c->graph, input, sig->parameters[0]) == REL_TRUE ? sig->result : TYPE_POISON;
  }
  if (!expression && (n.child_count < 2 || node(c, child(c, i, n.child_count - 2)).kind != KEqualsGreaterThanToken))
    return TYPE_POISON;
  Checker local = *c;
  local.async = node(c, child(c, i, 0)).kind == KAsyncKeyword;
  if (expression)
    local.self = 0;
  local.in_function = true;
  local.expected = local.yielded = 0;
  local.inferred = TYPE_NEVER;
  local.terminated = false;
  local.scope = local.values;
  uint32_t j = local.async;
  uint32_t first = j;
  while (j + (expression ? 1 : 2) < n.child_count && node(c, child(c, i, j)).kind == KParameter) {
    if (j - first >= (indexed ? 2u : 1u))
      return TYPE_POISON;
    TypeId value = j == first ? input : TYPE_NUMBER;
    uint32_t param = child(c, i, j++);
    uint32_t arity = node(c, param).child_count;
    if (arity != 1 && arity != 2)
      return TYPE_POISON;
    if (arity == 2) {
      TypeId type = annotation(&local, child(c, param, 1));
      if (type == TYPE_POISON || v2_relate(&local.graph, value, type) != REL_TRUE)
        return TYPE_POISON;
      value = type;
    }
    uint32_t id = child(c, param, 0);
    if (node(c, id).kind == KArrayBindingPattern) {
      if (!bind_tuple(&local, id, value, false))
        return TYPE_POISON;
    } else if (node(c, id).kind == KIdentifier) {
      for (Binding *b = local.values; b != local.scope; b = b->next)
        if (eq(b->name, text(c, id)))
          return TYPE_POISON;
      push(&local, &local.values, text(c, id), value, false);
      track(&local, local.values, id, PARAMETER);
    } else
      return TYPE_POISON;
  }
  TypeId declared = 0;
  if (!expression && j + 3 == n.child_count && !local.async) {
    declared = annotation(&local, child(c, i, j++));
    if (declared == TYPE_POISON || node(c, child(c, i, j + 1)).kind == KBlock)
      return TYPE_POISON;
  }
  if (j + (expression ? 1 : 2) != n.child_count)
    return TYPE_POISON;
  uint32_t body = child(c, i, n.child_count - 1);
  TypeId result;
  if (node(c, body).kind == KBlock) {
    if (!statement(&local, body))
      return TYPE_POISON;
    result = local.terminated ? local.inferred : local.inferred == TYPE_NEVER ? TYPE_VOID :
        pair(&local, local.inferred, TYPE_UNDEFINED);
  } else
    result = widen(&local, synth_expr(&local, body));
  c->graph = local.graph;
  c->tail = local.tail;
  if (declared)
    return result != TYPE_POISON && v2_relate(&c->graph, result, declared) == REL_TRUE ? declared : TYPE_POISON;
  return local.async ? promise(c, awaited(c, result)) : result;
}

static TypeId callback_result(Checker *c, uint32_t i, TypeId input) {
  return infer_callback(c, i, input, false);
}

static TypeId access(Checker *, uint32_t);

static bool suppressed_line(Checker *c, uint32_t i) {
  for (Directive *d = c->module->directives; d; d = d->next)
    if (d->target == location(c, i)->line)
      return true;
  return false;
}

static void narrow_binding(Checker *, const char *, TypeId);
static bool typed_array_member(Checker *c, TypeId base, const char *name) {
  V2Type seq = c->graph.types[base];
  uint32_t count = seq.kind == TYPE_UNION ? seq.count : 1;
  for (uint32_t k = 0; k < count; k++) {
    V2Type arm = seq.kind == TYPE_UNION ? c->graph.types[seq.members[k]] : seq;
    if (arm.kind != TYPE_LIB || (!numeric_array(arm.literal) && !eq(arm.literal, "BigInt64Array") &&
        !eq(arm.literal, "BigUint64Array")) || !lib_member(c, arm.literal, name))
      return false;
  }
  return count != 0;
}

static TypeId iterator_object(Checker *c, TypeId item) {
  if (item == TYPE_POISON)
    return TYPE_POISON;
  TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
  args[0] = item;
  args[1] = TYPE_UNDEFINED;
  return v2_type(&c->graph, (V2Type){.kind = TYPE_COLLECTION, .literal = "IteratorObject", .members = args, .count = 2});
}

static TypeId iterator_helper(Checker *c, TypeId item, const char *name, uint32_t argc, TypeId arg, TypeId second) {
  if (!lib_member(c, "IteratorObject", name))
    return TYPE_POISON;
  if (!argc && eq(name, "toArray"))
    return array_of(c, item);
  if (argc == 1 && (eq(name, "take") || eq(name, "drop")))
    return widen(c, arg) == TYPE_NUMBER ? iterator_object(c, item) : TYPE_POISON;
  Signature *fn = c->graph.types[arg].signature;
  bool reduce = eq(name, "reduce");
  if (argc != (reduce ? 2 : 1) || !fn || !fn->result || fn->rest || fn->generic || fn->overload ||
      fn->this_type || fn->count > (reduce ? 3 : 2))
    return TYPE_POISON;
  TypeId inputs[] = {second, item, TYPE_NUMBER};
  for (uint32_t k = 0; k < fn->count; k++)
    if (v2_relate(&c->graph, inputs[k + !reduce], fn->parameters[k]) != REL_TRUE)
      return TYPE_POISON;
  if (reduce)
    return v2_relate(&c->graph, fn->result, second) == REL_TRUE ? second : TYPE_POISON;
  if (eq(name, "map"))
    return iterator_object(c, fn->result);
  if (eq(name, "flatMap")) {
    V2Type result = c->graph.types[fn->result];
    TypeId element = TYPE_NEVER;
    for (uint32_t k = 0; k < (result.kind == TYPE_UNION ? result.count : 1); k++) {
      V2Type arm = result.kind == TYPE_UNION ? c->graph.types[result.members[k]] : result;
      if (arm.kind != TYPE_COLLECTION || !arm.count || (!eq(arm.literal, "Iterator") && !eq(arm.literal, "Iterable")))
        return TYPE_POISON;
      element = pair(c, element, arm.members[0]);
    }
    return iterator_object(c, element);
  }
  if (eq(name, "filter"))
    return iterator_object(c, fn->predicate ? fn->predicate : item);
  if (eq(name, "find"))
    return pair(c, fn->predicate ? fn->predicate : item, TYPE_UNDEFINED);
  if (eq(name, "every") || eq(name, "some"))
    return TYPE_BOOLEAN;
  return eq(name, "forEach") ? TYPE_VOID : TYPE_POISON;
}

/* Both branches of T[] | Readonly<T[]> expose the same element type. */
static TypeId common_array(Checker *c, TypeId id) {
  V2Type choices = c->graph.types[id];
  if (choices.kind != TYPE_UNION || choices.count != 2)
    return TYPE_POISON;
  for (uint32_t j = 0; j < 2; j++) {
    TypeId array = choices.members[j];
    V2Type wrapper = c->graph.types[choices.members[1 - j]];
    if (c->graph.types[array].kind == TYPE_ARRAY && wrapper.kind == TYPE_DEFERRED && wrapper.literal &&
        eq(wrapper.literal, "Readonly") && wrapper.aliasCount == 1 && wrapper.aliasTypeArguments[0] == array)
      return array;
  }
  return TYPE_POISON;
}

typedef struct IndexedWrite {
  uint32_t id;
  TypeId value;
  struct IndexedWrite *next;
} IndexedWrite;

static Binding *empty_list(Checker *c, uint32_t id) {
  if (node(c, id).kind != KIdentifier)
    return NULL;
  Binding *b = find(c->values, text(c, id));
  if (!b || b->writable || !b->declaration)
    return NULL;
  uint32_t decl = node(c, b->declaration - 1).parent;
  if (decl == V2_NONE || node(c, decl).kind != KVariableDeclaration || node(c, decl).child_count != 2)
    return NULL;
  V2AstNode init = node(c, child(c, decl, 1));
  return init.kind == KArrayLiteralExpression && !init.child_count ? b : NULL;
}

/* Only infer a snapshot for direct writes. Reject escapes, nested closures
   and unaccounted references instead of trusting a stale element type. */
static TypeId written_elements(Checker *c, Binding *b, uint32_t read) {
  uint32_t scope = b->declaration - 1;
  while (scope != V2_NONE && node(c, scope).kind != KBlock)
    scope = node(c, scope).parent;
  if (scope == V2_NONE)
    return TYPE_POISON;
  V2AstNode block = node(c, scope);
  TypeId result = TYPE_NEVER;
  for (uint32_t k = 0; k < c->ast->nodes_len; k++) {
    V2AstNode ref = node(c, k);
    if (ref.kind != KIdentifier || ref.pos < block.pos || ref.end > block.end ||
        k + 1 == b->declaration || !eq(text(c, k), b->name))
      continue;
    for (uint32_t p = ref.parent; p != scope; p = node(c, p).parent) {
      if (p == V2_NONE || node(c, p).kind == KFunctionDeclaration || node(c, p).kind == KFunctionExpression ||
          node(c, p).kind == KArrowFunction || node(c, p).kind == KMethodDeclaration)
        return TYPE_POISON;
    }
    if (k == read)
      continue;
    IndexedWrite *w = b->writes;
    while (w && w->id != k)
      w = w->next;
    if (!w || ref.end > node(c, read).pos)
      return TYPE_POISON;
    result = pair(c, result, w->value);
  }
  return result == TYPE_NEVER ? TYPE_POISON : result;
}

static TypeId builtin_call(Checker *c, uint32_t i, uint32_t target) {
  uint32_t argc = node(c, i).child_count - 1;
  if (argc == 1 && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 3 &&
      node(c, child(c, target, 1)).kind == KQuestionDotToken && suppressed_line(c, i)) {
    TypeId base = synth_expr(c, child(c, target, 0));
    if ((base == TYPE_UNDEFINED || base == TYPE_NULL) && synth_expr(c, child(c, i, 1)) != TYPE_POISON) {
      uint32_t key = child(c, target, 2);
      return diagnostic(c, key, 2339, format(c->graph.arena, "Property '%s' does not exist on type 'never'.", text(c, key)));
    }
  }
  if (argc && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      suppressed_line(c, i) && node(c, child(c, target, 0)).kind == KPropertyAccessExpression) {
    uint32_t owner = child(c, target, 0);
    TypeId type = synth_expr(c, owner);
    if (type == TYPE_UNKNOWN || type == TYPE_UNDEFINED || type == TYPE_NULL || type == TYPE_NEVER) {
      for (uint32_t j = 1; j <= argc; j++)
        if (synth_expr(c, child(c, i, j)) == TYPE_POISON)
          return TYPE_POISON;
      if (type == TYPE_NEVER) {
        uint32_t key = child(c, target, 1);
        return diagnostic(c, key, 2339, format(c->graph.arena, "Property '%s' does not exist on type 'never'.", text(c, key)));
      }
      if (type == TYPE_UNKNOWN)
        return diagnostic(c, owner, 18046, format(c->graph.arena, "'%s' is of type 'unknown'.", text(c, owner)));
      return diagnostic(c, owner, type == TYPE_NULL ? 18047 : 18048, format(c->graph.arena,
          "'%s' is possibly '%s'.", text(c, owner), display(c, type)));
    }
  }
  if (argc == 3 && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      builtin(c, child(c, target, 0), "Reflect") && eq(text(c, child(c, target, 1)), "construct")) {
    TypeId ctor = synth_expr(c, child(c, i, 1)), args = synth_expr(c, child(c, i, 2));
    TypeId derived = synth_expr(c, child(c, i, 3));
    if (c->graph.types[ctor].signature && c->graph.types[args].kind == TYPE_ARRAY && c->graph.types[derived].signature)
      return TYPE_ANY;
    return TYPE_POISON;
  }
  if (argc == 2 && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 3 &&
      node(c, child(c, target, 1)).kind == KQuestionDotToken && eq(text(c, child(c, target, 2)), "call") &&
      lib_member(c, "Function", "call")) {
    TypeId receiver = synth_expr(c, child(c, target, 0));
    TypeId fn = resolve_context(c, without(c, receiver, TYPE_UNDEFINED));
    Signature *sig = c->graph.types[fn].signature;
    if (!sig || sig->generic || sig->rest || sig->overload || sig->count != 1)
      return TYPE_POISON;
    TypeId self = synth_expr(c, child(c, i, 1));
    if (self == TYPE_POISON || (sig->this_type && v2_relate(&c->graph, self, sig->this_type) != REL_TRUE))
      return TYPE_POISON;
    uint32_t value = child(c, i, 2);
    if (check_expr(c, value, resolve_context(c, sig->parameters[0]), value) == TYPE_POISON)
      return TYPE_POISON;
    return receiver == fn ? sig->result : pair(c, sig->result, TYPE_UNDEFINED);
  }
  if (node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      builtin(c, child(c, target, 0), "console") && eq(text(c, child(c, target, 1)), "log") &&
      lib_member(c, "Console", "log")) {
    for (uint32_t j = 1; j <= argc; j++)
      if (synth_expr(c, child(c, i, j)) == TYPE_POISON)
        return TYPE_POISON;
    return TYPE_VOID;
  }
  if (argc == 2 && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      builtin(c, child(c, target, 0), "Object") && eq(text(c, child(c, target, 1)), "defineProperties") &&
      lib_member(c, "ObjectConstructor", "defineProperties")) {
    TypeId object = synth_expr(c, child(c, i, 1));
    uint32_t descriptors = child(c, i, 2);
    if (v2_relate(&c->graph, object, TYPE_OBJECT) != REL_TRUE || node(c, descriptors).kind != KObjectLiteralExpression)
      return TYPE_POISON;
    for (uint32_t k = 0; k < node(c, descriptors).child_count; k++) {
      uint32_t entry = child(c, descriptors, k);
      if (node(c, entry).kind != KPropertyAssignment || node(c, entry).child_count != 2)
        return TYPE_POISON;
      uint32_t descriptor = child(c, entry, 1);
      if (check_expr(c, descriptor, library_type(c, "PropertyDescriptor"), descriptor) == TYPE_POISON)
        return TYPE_POISON;
    }
    return object;
  }
  if (argc == 3 && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      builtin(c, child(c, target, 0), "Object") && eq(text(c, child(c, target, 1)), "defineProperty") &&
      lib_member(c, "ObjectConstructor", "defineProperty")) {
    TypeId object = synth_expr(c, child(c, i, 1)), key = synth_expr(c, child(c, i, 2));
    uint32_t descriptor = child(c, i, 3);
    if (v2_relate(&c->graph, object, TYPE_OBJECT) != REL_TRUE || v2_relate(&c->graph, key, keys(c)) != REL_TRUE ||
        check_expr(c, descriptor, library_type(c, "PropertyDescriptor"), descriptor) == TYPE_POISON)
      return TYPE_POISON;
    return object;
  }
  if (argc == 1 && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      (eq(text(c, child(c, target, 1)), "push") || eq(text(c, child(c, target, 1)), "unshift")) &&
      (node(c, child(c, i, 1)).kind == KObjectLiteralExpression || node(c, child(c, i, 1)).kind == KArrayLiteralExpression ||
       node(c, child(c, i, 1)).kind == KConditionalExpression || node(c, child(c, i, 1)).kind == KStringLiteral ||
       node(c, child(c, i, 1)).kind == KIdentifier)) {
    TypeId base = synth_expr(c, child(c, target, 0));
    V2Type array = c->graph.types[base];
    if (array.kind == TYPE_UNION && array.count && (node(c, child(c, i, 1)).kind == KIdentifier ||
        node(c, child(c, i, 1)).kind == KStringLiteral)) {
      TypeId value = synth_expr(c, child(c, i, 1));
      bool compatible = value != TYPE_POISON;
      for (uint32_t k = 0; compatible && k < array.count; k++) {
        V2Type arm = c->graph.types[array.members[k]];
        if (arm.trailing_rest && !arm.readonly)
          arm = c->graph.types[arm.base];
        compatible = arm.kind == TYPE_ARRAY && !arm.readonly && v2_relate(&c->graph, value, arm.base) == REL_TRUE;
      }
      if (compatible)
        return TYPE_NUMBER;
    }
    if (array.trailing_rest && !array.readonly)
      array = c->graph.types[array.base];
    if (array.kind == TYPE_ARRAY && !array.readonly && check_expr(c, child(c, i, 1), array.base, i) != TYPE_POISON)
      return TYPE_NUMBER;
  }
  if (argc == 1 && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      eq(text(c, child(c, target, 1)), "splice") && node(c, child(c, i, 1)).kind == KSpreadElement) {
    TypeId base = synth_expr(c, child(c, target, 0));
    TypeId args = synth_expr(c, child(c, child(c, i, 1), 0));
    V2Type tuple = c->graph.types[args];
    if (c->graph.types[base].kind != TYPE_ARRAY || c->graph.types[base].readonly ||
        tuple.kind != TYPE_DEFERRED || tuple.aliasCount != 3 || tuple.aliasTypeArguments[0] != TYPE_NUMBER ||
        tuple.aliasTypeArguments[1] != TYPE_NUMBER || v2_relate(&c->graph, tuple.aliasTypeArguments[2], base) != REL_TRUE)
      return TYPE_POISON;
    return base;
  }
  if (argc == 1 && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      eq(text(c, child(c, target, 1)), "push") && node(c, child(c, i, 1)).kind == KFunctionExpression) {
    TypeId base = synth_expr(c, child(c, target, 0));
    V2Type array = c->graph.types[base];
    if (array.kind != TYPE_ARRAY || array.readonly)
      return TYPE_POISON;
    return contextual_method(c, child(c, i, 1), 0, array.base) ? TYPE_NUMBER : TYPE_POISON;
  }
  if (node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 3 &&
      !eq(text(c, child(c, target, 2)), "call")) {
    const char *method = text(c, child(c, target, 2));
    if (!argc && eq(method, "clear")) {
      TypeId source = synth_expr(c, child(c, target, 0));
      TypeId present = without(c, without(c, source, TYPE_UNDEFINED), TYPE_NULL);
      V2Type table = c->graph.types[present];
      if (table.kind == TYPE_COLLECTION && !table.readonly && (eq(table.literal, "Map") || eq(table.literal, "Set")))
        return present == source ? TYPE_VOID : pair(c, TYPE_VOID, TYPE_UNDEFINED);
    }
    if (argc == 1 && eq(method, "includes") && lib_member(c, "Array", method)) {
      TypeId source = synth_expr(c, child(c, target, 0));
      TypeId present = without(c, without(c, source, TYPE_UNDEFINED), TYPE_NULL);
      V2Type seq = c->graph.types[present];
      TypeId value = synth_expr(c, child(c, i, 1));
      for (uint32_t k = 0; k < (seq.kind == TYPE_UNION ? seq.count : 1); k++) {
        V2Type arm = seq.kind == TYPE_UNION ? c->graph.types[seq.members[k]] : seq;
        if (arm.trailing_rest && arm.literal && eq(arm.literal, "rest tuple"))
          arm = c->graph.types[arm.base];
        if (arm.kind != TYPE_ARRAY || !accepts_argument(c, value, arm.base, 0))
          return TYPE_POISON;
      }
      return present == source ? TYPE_BOOLEAN : pair(c, TYPE_BOOLEAN, TYPE_UNDEFINED);
    }
    if (argc == 1 && (eq(method, "delete") || eq(method, "get"))) {
      TypeId source = synth_expr(c, child(c, target, 0));
      TypeId present = without(c, without(c, source, TYPE_UNDEFINED), TYPE_NULL);
      V2Type table = c->graph.types[present];
      if (table.kind == TYPE_COLLECTION && table.count == 2 &&
          (eq(table.literal, "Map") || eq(table.literal, "WeakMap"))) {
        TypeId key = synth_expr(c, child(c, i, 1));
        if (!accepts_argument(c, key, table.members[0], 0))
          return TYPE_POISON;
        if (eq(method, "get"))
          return pair(c, table.members[1], TYPE_UNDEFINED);
        return table.readonly ? TYPE_POISON : present == source ? TYPE_BOOLEAN : pair(c, TYPE_BOOLEAN, TYPE_UNDEFINED);
      }
    }
    if ((argc == 2 || (argc == 3 && eq(method, "addEventListener"))) &&
        (eq(method, "addEventListener") || eq(method, "removeEventListener"))) {
      TypeId value = synth_expr(c, child(c, target, 0));
      TypeId present = without(c, without(c, value, TYPE_UNDEFINED), TYPE_NULL);
      V2Type signal = c->graph.types[present];
      if (signal.kind == TYPE_LIB && eq(signal.literal, "AbortSignal") && lib_member(c, signal.literal, method)) {
        if (widen(c, synth_expr(c, child(c, i, 1))) != TYPE_STRING)
          return TYPE_POISON;
        TypeId handler = synth_expr(c, child(c, i, 2));
        Signature *fn = c->graph.types[handler].signature;
        if (!fn || fn->required || fn->this_type || fn->overload || fn->generic)
          return TYPE_POISON;
        if (argc == 3) {
          TypeId options = synth_expr(c, child(c, i, 3));
          V2Type record = c->graph.types[options];
          if (record.kind != TYPE_RECORD || !record.properties || record.base)
            return TYPE_POISON;
          for (Property *p = record.properties; p; p = p->next) {
            if (!lib_member(c, "AddEventListenerOptions", p->name))
              return TYPE_POISON;
            if (eq(p->name, "once") && widen(c, p->type) == TYPE_BOOLEAN)
              continue;
            V2Type field = c->graph.types[p->type];
            if (!eq(p->name, "signal") || field.kind != TYPE_LIB || !eq(field.literal, "AbortSignal"))
              return TYPE_POISON;
          }
        }
        return value == present ? TYPE_VOID : pair(c, TYPE_VOID, TYPE_UNDEFINED);
      }
    }
    if (!argc && eq(text(c, child(c, target, 2)), "toString") && lib_member(c, "Object", "toString")) {
      TypeId value = synth_expr(c, child(c, target, 0));
      if (value == TYPE_ANY)
        return TYPE_ANY;
      TypeId present = without(c, without(c, value, TYPE_UNDEFINED), TYPE_NULL);
      if (value != TYPE_POISON && !member(c->graph.types[present], "toString"))
        return present == value ? TYPE_STRING : pair(c, TYPE_STRING, TYPE_UNDEFINED);
    }
    if (argc == 1 && eq(text(c, child(c, target, 2)), "get")) {
      TypeId base = without(c, without(c, synth_expr(c, child(c, target, 0)), TYPE_UNDEFINED), TYPE_NULL);
      V2Type coll = c->graph.types[base];
      if (coll.kind == TYPE_COLLECTION && eq(coll.literal, "Map") && coll.count == 2) {
        TypeId key = synth_expr(c, child(c, i, 1));
        return v2_relate(&c->graph, key, coll.members[0]) == REL_TRUE ? pair(c, coll.members[1], TYPE_UNDEFINED) : TYPE_POISON;
      }
    }
    if (argc == 1 && eq(text(c, child(c, target, 2)), "map") && lib_member(c, "Array", "map")) {
      TypeId original = synth_expr(c, child(c, target, 0));
      TypeId list = without(c, without(c, original, TYPE_UNDEFINED), TYPE_NULL);
      TypeId element = projection_domain(c, list, TYPE_NUMBER, 0);
      if (element == TYPE_POISON)
        return TYPE_POISON;
      TypeId output = callback_result(c, child(c, i, 1), element);
      TypeId mapped = array_of(c, output);
      return original == list ? mapped : pair(c, mapped, TYPE_UNDEFINED);
    }
    if (argc == 1 && eq(text(c, child(c, target, 2)), "filter") && node(c, child(c, i, 1)).kind == KArrowFunction &&
        lib_member(c, "Array", "filter")) {
      TypeId original = synth_expr(c, child(c, target, 0));
      TypeId array = without(c, without(c, original, TYPE_UNDEFINED), TYPE_NULL);
      if (c->graph.types[array].kind == TYPE_ARRAY) {
        TypeId element = c->graph.types[array].base;
        if (callback_result(c, child(c, i, 1), element) == TYPE_POISON)
          return TYPE_POISON;
        TypeId filtered = array_of(c, element);
        return array == original ? filtered : pair(c, filtered, TYPE_UNDEFINED);
      }
    }
    if (!argc && eq(text(c, child(c, target, 2)), "toLowerCase") &&
        synth_expr(c, child(c, target, 0)) == TYPE_STRING)
      return TYPE_STRING;
    TypeId fn = without(c, access(c, target), TYPE_UNDEFINED);
    Signature *sig = c->graph.types[fn].signature;
    if (!sig || sig->rest || sig->overload || sig->generic || argc < sig->required || argc > sig->count)
      return TYPE_POISON;
    for (uint32_t k = 0; k < argc; k++) {
      uint32_t arg = child(c, i, k + 1);
      if (check_expr(c, arg, sig->parameters[k], arg) == TYPE_POISON)
        return TYPE_POISON;
    }
    return pair(c, sig->result, TYPE_UNDEFINED);
  }
  if (node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 3 &&
      eq(text(c, child(c, target, 2)), "call")) {
    TypeId fn = without(c, synth_expr(c, child(c, target, 0)), TYPE_UNDEFINED);
    if (fn == TYPE_ANY || (c->graph.types[fn].kind == TYPE_LIB && eq(c->graph.types[fn].literal, "Function"))) {
      for (uint32_t k = 1; k <= argc; k++)
        if (synth_expr(c, child(c, i, k)) == TYPE_POISON)
          return TYPE_POISON;
      return TYPE_ANY;
    }
  }
  if (argc && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      eq(text(c, child(c, target, 1)), "bind")) {
    TypeId method = synth_expr(c, child(c, target, 0));
    Signature *fn = c->graph.types[method].signature;
    if (fn && synth_expr(c, child(c, i, 1)) != TYPE_POISON) {
      if (argc == 1)
        return method;
      if (!fn->generic && !fn->overload && !fn->rest && !fn->this_type && argc - 1 <= fn->count) {
        for (uint32_t k = 0; k < argc - 1; k++)
          if (check_expr(c, child(c, i, k + 2), fn->parameters[k], i) == TYPE_POISON)
            return TYPE_POISON;
        TypeId id = library_function(c, fn->result, fn->count - (argc - 1), fn->parameters + (argc - 1));
        c->graph.types[id].signature->required = fn->required >= argc ? fn->required - (argc - 1) : 0;
        return id;
      }
    }
    return TYPE_POISON;
  }
  if (argc > 1 && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      eq(text(c, child(c, target, 1)), "push")) {
    TypeId base = synth_expr(c, child(c, target, 0));
    V2Type array = c->graph.types[base];
    if (array.kind == TYPE_ARRAY && !array.readonly) {
      for (uint32_t k = 1; k <= argc; k++) {
        uint32_t el = child(c, i, k);
        if (check_expr(c, el, array.base, el) == TYPE_POISON)
          return TYPE_POISON;
      }
      return TYPE_NUMBER;
    }
  }
  if (argc > 2 && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      eq(text(c, child(c, target, 1)), "call") && node(c, child(c, target, 0)).kind == KIdentifier) {
    TypeId fn = synth_expr(c, child(c, target, 0));
    Signature *sig = c->graph.types[fn].signature;
    if (sig && !sig->rest && !sig->generic && !sig->overload && argc - 1 == sig->count) {
      if (synth_expr(c, child(c, i, 1)) == TYPE_POISON)
        return TYPE_POISON;
      for (uint32_t k = 0; k < sig->count; k++) {
        uint32_t arg = child(c, i, k + 2);
        if (check_expr(c, arg, sig->parameters[k], arg) == TYPE_POISON)
          return TYPE_POISON;
      }
      return sig->result;
    }
  }
  if (argc > 2 && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      eq(text(c, child(c, target, 1)), "call") && node(c, child(c, target, 0)).kind == KNonNullExpression) {
    TypeId fn = synth_expr(c, child(c, target, 0));
    Signature *sig = c->graph.types[fn].signature;
    if (!sig || sig->generic || sig->overload || argc - 1 > sig->count ||
        synth_expr(c, child(c, i, 1)) == TYPE_POISON)
      return TYPE_POISON;
    for (uint32_t k = 0; k < argc - 1; k++) {
      uint32_t arg = child(c, i, k + 2);
      if (check_expr(c, arg, sig->parameters[k], arg) == TYPE_POISON)
        return TYPE_POISON;
    }
    return sig->result;
  }
  if (argc && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      eq(text(c, child(c, target, 1)), "of") && builtin(c, child(c, target, 0), "Uint8Array") &&
      lib_member(c, "Uint8ArrayConstructor", "of")) {
    for (uint32_t k = 1; k <= argc; k++) {
      uint32_t arg = child(c, i, k);
      if (check_expr(c, arg, TYPE_NUMBER, arg) == TYPE_POISON)
        return TYPE_POISON;
    }
    return library_type(c, "Uint8Array");
  }
  if ((argc == 2 || argc == 3) && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      eq(text(c, child(c, target, 1)), argc == 2 ? "exportKey" : "generateKey")) {
    TypeId receiver = synth_expr(c, child(c, target, 0));
    V2Type t = c->graph.types[receiver];
    if (t.kind == TYPE_RECORD && t.base && c->graph.types[t.base].kind == TYPE_LIB)
      t = c->graph.types[t.base];
    if (t.kind == TYPE_LIB && eq(t.literal, "SubtleCrypto") && lib_member(c, t.literal, text(c, child(c, target, 1)))) {
      TypeId input = synth_expr(c, child(c, i, 1));
      uint32_t second = child(c, i, 2);
      if (argc == 2) {
        TypeId formats = library_type(c, "KeyFormat");
        uint32_t format = child(c, i, 1);
        if (node(c, format).kind == KStringLiteral)
          input = string_type(c, TYPE_LITERAL, slice(c, format, 1, 1));
        if (v2_relate(&c->graph, input, formats) != REL_TRUE ||
            check_expr(c, second, library_type(c, "CryptoKey"), second) == TYPE_POISON)
          return TYPE_POISON;
        TypeId jwk = string_type(c, TYPE_LITERAL, "jwk");
        if (v2_relate(&c->graph, input, jwk) == REL_TRUE)
          return promise(c, library_type(c, "JsonWebKey"));
        return v2_relate(&c->graph, jwk, input) == REL_FALSE ? promise(c, library_type(c, "ArrayBuffer")) : TYPE_POISON;
      }
      uint32_t usages = child(c, i, 3);
      if (check_expr(c, second, TYPE_BOOLEAN, second) == TYPE_POISON ||
          check_expr(c, usages, array_of(c, library_type(c, "KeyUsage")), usages) == TYPE_POISON)
        return TYPE_POISON;
      V2Type alg = c->graph.types[input];
      bool symmetric = true, asymmetric = true;
      for (uint32_t k = 0; k < (alg.kind == TYPE_UNION ? alg.count : 1); k++) {
        V2Type part = alg.kind == TYPE_UNION ? c->graph.types[alg.members[k]] : alg;
        Property *name = member(part, "name");
        if (!name || v2_relate(&c->graph, name->type, TYPE_STRING) != REL_TRUE)
          return TYPE_POISON;
        if (!member(part, "length") && !member(part, "hash"))
          symmetric = false;
        if (!member(part, "namedCurve") && !member(part, "modulusLength"))
          asymmetric = false;
        if (member(part, "modulusLength"))
          symmetric = false;
      }
      TypeId key = library_type(c, "CryptoKey");
      if (symmetric)
        return promise(c, key);
      Property *fields = NULL;
      const char *names[] = {"publicKey", "privateKey"};
      for (unsigned k = 0; k < 2; k++) {
        if (!lib_member(c, "CryptoKeyPair", names[k]))
          return TYPE_POISON;
        Property *field = NEW(c->graph.arena, Property);
        *field = (Property){names[k], key, fields};
        fields = field;
      }
      TypeId keys = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = fields, .literal = "CryptoKeyPair"});
      return promise(c, asymmetric ? keys : pair(c, key, keys));
    }
  }
  if ((argc == 4 || argc == 7) && node(c, target).kind == KPropertyAccessExpression &&
      node(c, target).child_count == 2 && eq(text(c, child(c, target, 1)), argc == 4 ? "wrapKey" : "unwrapKey")) {
    TypeId receiver = synth_expr(c, child(c, target, 0));
    V2Type owner = c->graph.types[receiver];
    if (owner.kind == TYPE_LIB && eq(owner.literal, "SubtleCrypto") && lib_member(c, owner.literal, text(c, child(c, target, 1)))) {
      TypeId key = library_type(c, "CryptoKey");
      uint32_t format = child(c, i, 1), data = child(c, i, 2), wrapping = child(c, i, 3), algorithm = child(c, i, 4);
      if (check_expr(c, format, library_type(c, "KeyFormat"), format) == TYPE_POISON ||
          check_expr(c, wrapping, key, wrapping) == TYPE_POISON || widen(c, synth_expr(c, algorithm)) != TYPE_STRING)
        return TYPE_POISON;
      if (argc == 4)
        return check_expr(c, data, key, data) == TYPE_POISON ? TYPE_POISON : promise(c, library_type(c, "ArrayBuffer"));
      TypeId source = synth_expr(c, data), alg = synth_expr(c, child(c, i, 5));
      uint32_t flag = child(c, i, 6), usages = child(c, i, 7);
      Property *name = member(c->graph.types[alg], "name");
      if (c->graph.types[source].kind != TYPE_LIB || !binary_view(c->graph.types[source].literal) ||
          (!name || v2_relate(&c->graph, name->type, TYPE_STRING) != REL_TRUE) ||
          check_expr(c, flag, TYPE_BOOLEAN, flag) == TYPE_POISON ||
          check_expr(c, usages, array_of(c, library_type(c, "KeyUsage")), usages) == TYPE_POISON)
        return TYPE_POISON;
      return promise(c, key);
    }
  }
  if (argc == 5 && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      eq(text(c, child(c, target, 1)), "importKey")) {
    TypeId receiver = synth_expr(c, child(c, target, 0));
    V2Type t = c->graph.types[receiver];
    if (t.kind == TYPE_LIB && eq(t.literal, "SubtleCrypto") && lib_member(c, t.literal, "importKey")) {
      uint32_t format = child(c, i, 1), data = child(c, i, 2), alg = child(c, i, 3);
      TypeId input = synth_expr(c, data);
      V2Type src = c->graph.types[input];
      const char *kind = node(c, format).kind == KStringLiteral ? slice(c, format, 1, 1) : NULL;
      TypeId format_type = check_expr(c, format, library_type(c, "KeyFormat"), format);
      if (format_type == TYPE_POISON || (!kind &&
          v2_relate(&c->graph, string_type(c, TYPE_LITERAL, "jwk"), format_type) != REL_FALSE))
        return TYPE_POISON;
      if (kind && eq(kind, "jwk")) {
        if (src.kind != TYPE_RECORD || !member(src, "kty") ||
            v2_relate(&c->graph, member(src, "kty")->type, pair(c, TYPE_STRING, TYPE_UNDEFINED)) != REL_TRUE)
          return TYPE_POISON;
      } else if (src.kind != TYPE_LIB || !binary_view(src.literal))
        return TYPE_POISON;
      TypeId algorithm = synth_expr(c, alg);
      V2Type a = c->graph.types[algorithm];
      if (widen(c, algorithm) != TYPE_STRING && (!member(a, "name") ||
          v2_relate(&c->graph, member(a, "name")->type, TYPE_STRING) != REL_TRUE))
        return TYPE_POISON;
      uint32_t flag = child(c, i, 4), usages = child(c, i, 5);
      if (check_expr(c, flag, TYPE_BOOLEAN, flag) == TYPE_POISON ||
          check_expr(c, usages, array_of(c, library_type(c, "KeyUsage")), usages) == TYPE_POISON)
        return TYPE_POISON;
      return promise(c, library_type(c, "CryptoKey"));
    }
  }
  if ((argc == 3 || argc == 4) && node(c, target).kind == KPropertyAccessExpression &&
      node(c, target).child_count == 2) {
    const char *op = text(c, child(c, target, 1));
    bool verify = eq(op, "verify");
    if ((verify && argc == 4) || (argc == 3 && (eq(op, "deriveBits") || eq(op, "sign") || eq(op, "encrypt") || eq(op, "decrypt")))) {
      TypeId receiver = synth_expr(c, child(c, target, 0));
      V2Type owner = c->graph.types[receiver];
      if (owner.kind == TYPE_LIB && eq(owner.literal, "SubtleCrypto") && lib_member(c, owner.literal, op)) {
        TypeId algorithm = synth_expr(c, child(c, i, 1));
        Property *name = member(c->graph.types[algorithm], "name");
        if (widen(c, algorithm) != TYPE_STRING && (!name || v2_relate(&c->graph, name->type, TYPE_STRING) != REL_TRUE))
          return TYPE_POISON;
        uint32_t key = child(c, i, 2);
        if (check_expr(c, key, library_type(c, "CryptoKey"), key) == TYPE_POISON)
          return TYPE_POISON;
        if (eq(op, "deriveBits")) {
          uint32_t length = child(c, i, 3);
          return check_expr(c, length, TYPE_NUMBER, length) == TYPE_POISON ? TYPE_POISON :
              promise(c, library_type(c, "ArrayBuffer"));
        }
        for (uint32_t j = 3; j <= argc; j++) {
          TypeId data = synth_expr(c, child(c, i, j));
          V2Type view = c->graph.types[data];
          if (view.kind != TYPE_LIB || !binary_view(view.literal))
            return TYPE_POISON;
        }
        return promise(c, verify ? TYPE_BOOLEAN : library_type(c, "ArrayBuffer"));
      }
    }
  }
  if (argc <= 2 && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2) {
    uint32_t receiver = child(c, target, 0);
    if (node(c, receiver).kind == KCallExpression && node(c, receiver).child_count == 2) {
      uint32_t from = child(c, receiver, 0);
      if (node(c, from).kind == KPropertyAccessExpression && node(c, from).child_count == 2 &&
          builtin(c, child(c, from, 0), "Iterator") && eq(text(c, child(c, from, 1)), "from") &&
          lib_member(c, "IteratorConstructor", "from")) {
        TypeId input = synth_expr(c, child(c, receiver, 1));
        V2Type source = c->graph.types[input];
        if (source.kind != TYPE_COLLECTION || !source.count ||
            (!eq(source.literal, "Iterator") && !eq(source.literal, "Iterable")))
          return TYPE_POISON;
        TypeId arg = argc ? synth_expr(c, child(c, i, 1)) : TYPE_VOID;
        TypeId second = argc == 2 ? synth_expr(c, child(c, i, 2)) : TYPE_VOID;
        if (arg == TYPE_POISON || second == TYPE_POISON)
          return TYPE_POISON;
        return iterator_helper(c, source.members[0], text(c, child(c, target, 1)), argc, arg, second);
      }
    }
  }
  if ((((argc == 1 || argc == 2) && node(c, child(c, i, 1)).kind == KArrowFunction) ||
       (argc == 3 && node(c, child(c, i, 1)).kind == KArrayType)) &&
      node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      eq(text(c, child(c, target, 1)), "reduce"))
    return reduce_call(c, i, synth_expr(c, child(c, target, 0)));
  if (argc > 2 && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      builtin(c, child(c, target, 0), "Math")) {
    const char *op = text(c, child(c, target, 1));
    if ((eq(op, "min") || eq(op, "max")) && lib_member(c, "Math", op)) {
      for (uint32_t j = 1; j <= argc; j++) {
        uint32_t arg = child(c, i, j);
        if (check_expr(c, arg, TYPE_NUMBER, arg) == TYPE_POISON)
          return TYPE_POISON;
      }
      return TYPE_NUMBER;
    }
  }
  if (argc == 3 && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      builtin(c, child(c, target, 0), "JSON") && eq(text(c, child(c, target, 1)), "stringify") &&
      suppressed_line(c, child(c, i, 2))) {
    TypeId value = synth_expr(c, child(c, i, 1)), replacer = synth_expr(c, child(c, i, 2));
    TypeId space = synth_expr(c, child(c, i, 3));
    V2Type options = c->graph.types[replacer];
    bool array = false, function = false;
    if (options.kind != TYPE_UNION || value == TYPE_POISON || space == TYPE_POISON)
      return TYPE_POISON;
    for (uint32_t j = 0; j < options.count; j++) {
      V2Type arm = c->graph.types[options.members[j]];
      array |= arm.kind == TYPE_ARRAY;
      function |= arm.kind == TYPE_FUNCTION;
    }
    if (array && function) {
      diagnostic(c, child(c, i, 2), 2769, "No overload matches this call.");
      return TYPE_STRING;
    }
    return TYPE_POISON;
  }
  if (argc > 2 && !(argc == 3 && node(c, target).kind == KPropertyAccessExpression &&
      node(c, target).child_count == 2 && builtin(c, child(c, target, 0), "Object") &&
      eq(text(c, child(c, target, 1)), "assign")))
    return call(c, i);
  if (argc && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2) {
    const char *method = text(c, child(c, target, 1));
    if (argc == 2 && eq(method, "replace") && node(c, child(c, i, 2)).kind == KArrowFunction &&
        lib_member(c, "String", method)) {
      TypeId receiver = widen(c, synth_expr(c, child(c, target, 0)));
      TypeId pattern = widen(c, synth_expr(c, child(c, i, 1)));
      if (receiver != TYPE_STRING || (pattern != TYPE_STRING && pattern != TYPE_REGEXP))
        return TYPE_POISON;
      uint32_t cb = child(c, i, 2), count = node(c, cb).child_count;
      TypeId *args = alloc_zero(c->graph.arena, count * sizeof *args);
      for (uint32_t k = 0; k < count; k++)
        args[k] = !k ? TYPE_STRING : TYPE_ANY;
      TypeId fn = library_function(c, TYPE_STRING, count, args);
      Signature *sig = c->graph.types[fn].signature;
      if (count == 4 && node(c, child(c, cb, 1)).kind == KParameter && node(c, child(c, cb, 1)).child_count == 2 &&
          node(c, child(c, child(c, cb, 1), 0)).kind == KDotDotDotToken) {
        sig->count = 2;
        sig->rest = true;
        sig->parameters[1] = array_of(c, TYPE_ANY);
      }
      return contextual_arrow(c, cb, sig) == TYPE_POISON ? TYPE_POISON : TYPE_STRING;
    }
    if (argc == 1 && (eq(method, "map") || eq(method, "filter") || eq(method, "forEach") ||
        eq(method, "every") || eq(method, "some") || eq(method, "find")) &&
        (node(c, child(c, i, 1)).kind == KIdentifier || node(c, child(c, i, 1)).kind == KPropertyAccessExpression) &&
        lib_member(c, "Array", method)) {
      TypeId callback = expand_alias(c, synth_expr(c, child(c, i, 1)));
      Signature *fn = c->graph.types[callback].signature;
      if (fn && !fn->overload && !fn->rest && !fn->generic && !fn->this_type && fn->count <= 3 && fn->result) {
        TypeId source = synth_expr(c, child(c, target, 0));
        V2Type array = c->graph.types[source];
        if (array.kind == TYPE_ARRAY) {
          TypeId args[] = {array.base, TYPE_NUMBER, source};
          for (uint32_t j = 0; j < fn->count; j++)
            if (v2_relate(&c->graph, args[j], fn->parameters[j]) != REL_TRUE)
              return TYPE_POISON;
          if (eq(method, "forEach"))
            return TYPE_VOID;
          if (eq(method, "every") || eq(method, "some"))
            return TYPE_BOOLEAN;
          if (eq(method, "find"))
            return pair(c, fn->predicate ? fn->predicate : array.base, TYPE_UNDEFINED);
          return array_of(c, eq(method, "map") ? fn->result : fn->predicate ? fn->predicate : array.base);
        }
      }
    }
    if (argc == 1 && eq(method, "find") && node(c, child(c, i, 1)).kind == KArrowFunction &&
        node(c, child(c, i, 1)).child_count == 3 && lib_member(c, "Array", method)) {
      TypeId source = synth_expr(c, child(c, target, 0));
      V2Type seq = c->graph.types[source];
      if (seq.kind == TYPE_ARRAY && callback_result(c, child(c, i, 1), seq.base) == TYPE_BOOLEAN)
        return pair(c, seq.base, TYPE_UNDEFINED);
    }
    if (argc == 1 && eq(method, "filter") && node(c, child(c, i, 1)).kind == KArrowFunction) {
      TypeId source = synth_expr(c, child(c, target, 0));
      V2Type seq = c->graph.types[source];
      uint32_t cb = child(c, i, 1);
      if (seq.kind == TYPE_ARRAY && lib_member(c, "Array", method)) {
        if (node(c, cb).child_count == 4 && node(c, child(c, cb, 1)).kind == KTypePredicate) {
          uint32_t param = child(c, cb, 0), predicate = child(c, cb, 1), body = child(c, cb, 3);
          if (node(c, param).child_count != 1 || node(c, predicate).child_count != 2 ||
              !eq(text(c, child(c, param, 0)), text(c, child(c, predicate, 0))))
            return TYPE_POISON;
          TypeId result = annotation(c, child(c, predicate, 1));
          Binding *outer = c->values;
          push(c, &c->values, text(c, child(c, param, 0)), seq.base, false);
          TypeId test = synth_expr(c, body);
          c->values = outer;
          if (test != TYPE_BOOLEAN || v2_relate(&c->graph, result, seq.base) != REL_TRUE)
            return TYPE_POISON;
          return array_of(c, result);
        }
        TypeId args[] = {seq.base, TYPE_NUMBER, source};
        TypeId fn = library_function(c, TYPE_UNKNOWN, 3, args);
        return fn == TYPE_POISON || contextual_arrow(c, cb, c->graph.types[fn].signature) == TYPE_POISON ?
            TYPE_POISON : array_of(c, seq.base);
      }
    }
    if (argc == 1 && eq(method, "map")) {
      TypeId source = synth_expr(c, child(c, target, 0));
      V2Type seq = c->graph.types[source];
      if (seq.kind == TYPE_UNION && (node(c, child(c, i, 1)).kind == KArrowFunction ||
          node(c, child(c, i, 1)).kind == KIdentifier))
        seq = c->graph.types[common_array(c, source)];
      if (seq.kind == TYPE_POISON && c->graph.types[source].kind == TYPE_UNION && node(c, child(c, i, 1)).kind == KIdentifier) {
        TypeId item = projection_domain(c, source, TYPE_NUMBER, 0);
        if (item != TYPE_POISON)
          seq = c->graph.types[array_of(c, item)];
      }
      if (seq.kind == TYPE_PARAMETER && c->graph.types[bound(c, source)].kind == TYPE_ARRAY)
        seq = c->graph.types[bound(c, source)];
      if (seq.kind == TYPE_DEFERRED && seq.trailing_rest && c->graph.types[seq.base].kind == TYPE_ARRAY)
        seq = c->graph.types[seq.base];
      uint32_t fn = child(c, i, 1);
      if (seq.kind == TYPE_ARRAY) {
        if (node(c, fn).kind == KConditionalExpression && node(c, fn).child_count == 5) {
          uint32_t test = child(c, fn, 0), yes = child(c, fn, 2), no = child(c, fn, 4);
          const char *name = NULL;
          TypeId truthy, falsy;
          if (node(c, no).kind == KPropertyAccessExpression && node(c, no).child_count == 2 &&
              builtin(c, child(c, no, 0), "Object") && eq(text(c, child(c, no, 1)), "values") &&
              lib_member(c, "ObjectConstructor", "values") && accepts_argument(c, seq.base, TYPE_OBJECT, 0) &&
              synth_expr(c, test) != TYPE_POISON && guard(c, test, &name, &truthy, &falsy)) {
            Binding *outer = c->values;
            if (name)
              narrow_binding(c, name, truthy);
            TypeId result = callback_result(c, yes, seq.base);
            c->values = outer;
            return result == TYPE_POISON ? result : array_of(c, pair(c, result, array_of(c, TYPE_ANY)));
          }
        }
        if (node(c, fn).kind == KArrowFunction && node(c, fn).child_count == 4 &&
            node(c, child(c, fn, 0)).kind == KParameter && node(c, child(c, fn, 1)).kind == KParameter &&
            node(c, child(c, fn, 2)).kind == KEqualsGreaterThanToken && node(c, child(c, fn, 3)).kind != KBlock) {
          Binding *saved = c->values;
          for (uint32_t k = 0; k < 2; k++) {
            uint32_t param = child(c, fn, k);
            if ((node(c, param).child_count != 1 && node(c, param).child_count != 2) ||
                node(c, child(c, param, 0)).kind != KIdentifier)
              return TYPE_POISON;
            TypeId input = k ? TYPE_NUMBER : seq.base;
            if (node(c, param).child_count == 2) {
              TypeId declared = annotation(c, child(c, param, 1));
              if (v2_relate(&c->graph, input, declared) != REL_TRUE)
                return TYPE_POISON;
              input = declared;
            }
            uint32_t key = child(c, param, 0);
            push(c, &c->values, text(c, key), input, true);
            track(c, c->values, key, PARAMETER);
          }
          TypeId result = widen(c, synth_expr(c, child(c, fn, 3)));
          c->values = saved;
          return result == TYPE_POISON ? result : array_of(c, result);
        }
        V2Type input = c->graph.types[seq.base];
        if (input.kind == TYPE_TUPLE && node(c, fn).kind == KArrowFunction && node(c, fn).child_count == 3 &&
            node(c, child(c, fn, 0)).kind == KParameter && node(c, child(c, fn, 0)).child_count == 1) {
          uint32_t pattern = child(c, child(c, fn, 0), 0), body = child(c, fn, 2);
          if (node(c, pattern).kind == KArrayBindingPattern && node(c, pattern).child_count == input.count &&
              node(c, body).kind == KArrayLiteralExpression) {
            Binding *outer = c->values;
            for (uint32_t k = 0; k < input.count; k++) {
              uint32_t part = child(c, pattern, k);
              if (node(c, part).kind != KBindingElement || node(c, part).child_count != 1)
                return TYPE_POISON;
              push(c, &c->values, text(c, child(c, part, 0)), input.members[k], false);
            }
            uint32_t count = node(c, body).child_count;
            TypeId *members = alloc_zero(c->graph.arena, (count + 1) * sizeof *members);
            for (uint32_t k = 0; k < count; k++) {
              members[k] = synth_expr(c, child(c, body, k));
              if (members[k] == TYPE_POISON)
                return TYPE_POISON;
            }
            c->values = outer;
            return array_of(c, v2_type(&c->graph, (V2Type){.kind = TYPE_TUPLE, .members = members, .count = count}));
          }
        }
        return array_of(c, infer_callback(c, fn, seq.base, true));
      }
    }
    if (argc == 1 && node(c, child(c, i, 1)).kind == KIdentifier &&
        node(c, child(c, target, 0)).kind == KCallExpression) {
      TypeId receiver = synth_expr(c, child(c, target, 0));
      if (c->graph.types[receiver].kind == TYPE_APPLICATION) {
        Property *p = instance_member(c, receiver, method);
        Signature *fn = p && !p->owner ? c->graph.types[p->type].signature : NULL;
        if (fn && fn->overload && fn->overload->type_count > 1 && fn->overload->count == 1) {
          Signature *s = fn->overload;
          Signature *cb = c->graph.types[s->parameters[0]].signature;
          if (!cb || cb->count != 1)
            return TYPE_POISON;
          TypeId got = callback_result(c, child(c, i, 1), cb->parameters[0]);
          TypeMapper *map = alloc_zero(c->graph.arena, s->type_count * sizeof *map);
          for (uint32_t k = 0; k < s->type_count; k++)
            map[k] = (TypeMapper){s->type_params[k], 0, k + 1 < s->type_count ? &map[k + 1] : NULL};
          if (!infer_argument(c, map, cb->result, got, 0))
            return TYPE_POISON;
          for (uint32_t k = 0; k < s->type_count; k++)
            if (!map[k].argument)
              return TYPE_POISON;
          return v2_instantiate(&c->graph, s->result, map[0]);
        }
      }
    }
    if (argc == 1 && node(c, child(c, i, 1)).kind == KArrowFunction &&
        !eq(method, "then") && !eq(method, "catch") && !eq(method, "reduce")) {
      TypeId source = synth_expr(c, child(c, target, 0));
      if (eq(method, "sort") && c->graph.types[source].kind == TYPE_ARRAY &&
          !c->graph.types[source].readonly && lib_member(c, "Array", method)) {
        TypeId item = c->graph.types[source].base;
        TypeId fn = library_function(c, TYPE_NUMBER, 2, (TypeId[]){item, item});
        return contextual_arrow(c, child(c, i, 1), c->graph.types[fn].signature) == TYPE_POISON ? TYPE_POISON : source;
      }
      if ((eq(method, "some") || eq(method, "every") || eq(method, "findIndex")) && c->graph.types[bound(c, source)].kind == TYPE_ARRAY &&
          lib_member(c, "Array", method)) {
        TypeId args[] = {c->graph.types[bound(c, source)].base, TYPE_NUMBER, source};
        uint32_t count = node(c, child(c, i, 1)).child_count;
        TypeId fn = library_function(c, TYPE_BOOLEAN, count > 3 ? 3 : 1, args);
        if (fn == TYPE_POISON)
          return TYPE_POISON;
        c->graph.types[fn].signature->first_name = "value";
        return contextual_arrow(c, child(c, i, 1), c->graph.types[fn].signature) == TYPE_POISON ?
            TYPE_POISON : eq(method, "findIndex") ? TYPE_NUMBER : TYPE_BOOLEAN;
      }
      if (eq(method, "forEach") && source != TYPE_ANY) {
        V2Type seq = c->graph.types[source];
        bool array = seq.kind == TYPE_ARRAY;
        if (!array && (seq.kind != TYPE_COLLECTION || (!eq(seq.literal, "Map") && !eq(seq.literal, "Set"))))
          return TYPE_POISON;
        TypeId args[] = {array ? seq.base : seq.members[seq.count - 1],
                         array ? TYPE_NUMBER : seq.members[0], source};
        uint32_t cb = child(c, i, 1);
        if (node(c, cb).child_count > 2 && node(c, child(c, cb, 0)).child_count == 2) {
          TypeId value = synth_expr(c, cb);
          Signature *callback = c->graph.types[value].signature;
          if (!callback || callback->count > 3)
            return TYPE_POISON;
          for (uint32_t k = 0; k < callback->count; k++)
            if (v2_relate(&c->graph, args[k], callback->parameters[k]) != REL_TRUE)
              return TYPE_POISON;
          return TYPE_VOID;
        }
        TypeId fn = library_function(c, TYPE_VOID, 3, args);
        return contextual_arrow(c, child(c, i, 1), c->graph.types[fn].signature) == TYPE_POISON ? TYPE_POISON : TYPE_VOID;
      }
      if (source == TYPE_ANY && node(c, child(c, i, 1)).child_count > 3)
        return synth_expr(c, child(c, i, 1)) == TYPE_POISON ? TYPE_POISON : TYPE_ANY;
      if (source == TYPE_ANY)
        return callback_result(c, child(c, i, 1), TYPE_ANY) == TYPE_POISON ? TYPE_POISON : TYPE_ANY;
      V2Type receiver = c->graph.types[source];
      if (receiver.kind == TYPE_APPLICATION || receiver.kind == TYPE_UNION) {
        TypeId output = TYPE_NEVER, input = 0, result = 0;
        for (uint32_t k = 0; k < (receiver.kind == TYPE_UNION ? receiver.count : 1); k++) {
          Property *p = instance_member(c, receiver.kind == TYPE_UNION ? receiver.members[k] : source, method);
          Signature *sig = p && !p->owner ? c->graph.types[p->type].signature : NULL;
          if (!sig || sig->count != 1 || !sig->parameter || sig->overload)
            return TYPE_POISON;
          Signature *fn = c->graph.types[sig->parameters[0]].signature;
          if (!fn || fn->count != 1)
            return TYPE_POISON;
          if (!k) {
            input = fn->parameters[0];
            result = callback_result(c, child(c, i, 1), input);
          } else if (v2_relate(&c->graph, fn->parameters[0], input) != REL_TRUE)
            return TYPE_POISON;
          TypeMapper map = {sig->parameter, 0};
          if (!infer_argument(c, &map, fn->result, result, 0) || !map.argument ||
              v2_relate(&c->graph, map.argument, sig->constraint) != REL_TRUE)
            return TYPE_POISON;
          output = pair(c, output, v2_instantiate(&c->graph, sig->result, map));
        }
        return output;
      }
    }
    if (argc == 1 && eq(method, "finally") && lib_member(c, "Promise", method)) {
      TypeId source = synth_expr(c, child(c, target, 0));
      uint32_t cb = child(c, i, 1);
      if (c->graph.types[source].kind == TYPE_PROMISE && node(c, cb).kind == KArrowFunction &&
          node(c, cb).child_count == 2) {
        Binding *outer = c->values;
        uint32_t decl = node(c, i).parent;
        while (decl != V2_NONE && (node(c, decl).kind == KParenthesizedExpression ||
               (node(c, decl).kind == KBinaryExpression && node(c, child(c, decl, 1)).kind == KEqualsToken)))
          decl = node(c, decl).parent;
        if (decl != V2_NONE && node(c, decl).kind == KVariableDeclaration && node(c, decl).child_count == 2 &&
            node(c, child(c, decl, 0)).kind == KIdentifier) {
          uint32_t id = child(c, decl, 0);
          push(c, &c->values, text(c, id), source, false);
          track(c, c->values, id, LOCAL_VALUE);
        }
        TypeId result = callback_result(c, cb, TYPE_VOID);
        c->values = outer;
        return result == TYPE_POISON ? TYPE_POISON : source;
      }
    }
    if (eq(method, "then") || eq(method, "catch")) {
      TypeId source = synth_expr(c, child(c, target, 0));
      V2Type t = c->graph.types[source];
      if (t.kind == TYPE_PROMISE || (t.kind == TYPE_COLLECTION && eq(t.literal, "PromiseLike") && t.count &&
          eq(method, "then"))) {
        bool recover = eq(method, "catch");
        if (recover && argc != 1)
          return TYPE_POISON;
        Binding *outer = c->values;
        uint32_t decl = node(c, i).parent;
        if (recover && decl != V2_NONE && node(c, decl).kind == KVariableDeclaration &&
            node(c, decl).child_count == 2 && node(c, child(c, decl, 0)).kind == KIdentifier) {
          uint32_t id = child(c, decl, 0);
          push(c, &c->values, text(c, id), source, false);
          track(c, c->values, id, LOCAL_VALUE);
        }
        TypeId result = callback_result(c, child(c, i, 1), recover ? TYPE_ANY : t.kind == TYPE_PROMISE ? t.base : t.members[0]);
        c->values = outer;
        if (recover)
          result = pair(c, result, t.base);
        if (argc == 2)
          result = pair(c, result, callback_result(c, child(c, i, 2), TYPE_ANY));
        return promise(c, awaited(c, result));
      }
    }
  }
  if (argc == 1 && node(c, child(c, i, 1)).kind == KSpreadElement &&
      node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      node(c, child(c, child(c, i, 1), 0)).kind == KIdentifier) {
    Binding *args = find(c->values, text(c, child(c, child(c, i, 1), 0)));
    if (args && c->graph.types[args->type].kind == TYPE_TUPLE)
      return call(c, i);
  }
  if (node(c, target).kind == KPropertyAccessExpression && find(c->values, text(c, target)))
    return call(c, i);
  if (argc == 1 && node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
      eq(text(c, child(c, target, 1)), "all") && builtin(c, child(c, target, 0), "Promise") &&
      lib_member(c, "PromiseConstructor", "all") && node(c, child(c, i, 1)).kind == KArrayLiteralExpression) {
    uint32_t list = child(c, i, 1), count = node(c, list).child_count;
    bool fixed = count != 0;
    for (uint32_t k = 0; k < count; k++)
      if (node(c, child(c, list, k)).kind == KSpreadElement)
        fixed = false;
    if (fixed) {
      TypeId *items = alloc_zero(c->graph.arena, count * sizeof *items);
      for (uint32_t k = 0; k < count; k++) {
        items[k] = awaited(c, widen(c, synth_expr(c, child(c, list, k))));
        if (items[k] == TYPE_POISON)
          return TYPE_POISON;
      }
      return promise(c, v2_type(&c->graph, (V2Type){.kind = TYPE_TUPLE, .members = items, .count = count}));
    }
  }
  TypeId arg = argc ? synth_expr(c, child(c, i, 1)) : TYPE_VOID;
  TypeId second = argc == 2 ? synth_expr(c, child(c, i, 2)) : TYPE_VOID;
  if (arg == TYPE_POISON || second == TYPE_POISON)
    return TYPE_POISON;
  if (argc == 2 && builtin(c, target, "setTimeout") && c->graph.types[arg].signature &&
      !c->graph.types[arg].signature->required && widen(c, second) == TYPE_NUMBER)
    return TYPE_NUMBER;
  if (argc == 1 && builtin(c, target, "Array") && widen(c, arg) == TYPE_NUMBER)
    return array_of(c, TYPE_ANY);
  if (argc == 1 && builtin(c, target, "BigInt")) {
    TypeId base = widen(c, arg);
    if (base == TYPE_UNKNOWN && suppressed_line(c, i)) {
      diagnostic(c, child(c, i, 1), 2345, "Argument of type 'unknown' is not assignable to parameter of type 'string | number | bigint | boolean'.");
      return TYPE_BIGINT;
    }
    return base == TYPE_NUMBER || base == TYPE_STRING || base == TYPE_BOOLEAN || base == TYPE_BIGINT ?
        TYPE_BIGINT : TYPE_POISON;
  }
  if (argc == 1 && builtin(c, target, "Number"))
    return TYPE_NUMBER;
  if (argc == 1 && builtin(c, target, "String"))
    return TYPE_STRING;
  if (argc == 1 && (builtin(c, target, "encodeURIComponent") || builtin(c, target, "decodeURIComponent") ||
                    builtin(c, target, "btoa") || builtin(c, target, "atob")))
    return v2_relate(&c->graph, arg, TYPE_STRING) == REL_TRUE ? TYPE_STRING : TYPE_POISON;
  if (builtin(c, target, "parseFloat") && argc == 1)
    return check_type(c, child(c, i, 1), arg, TYPE_STRING, true) == TYPE_POISON ? TYPE_POISON : TYPE_NUMBER;
  if (node(c, target).kind != KPropertyAccessExpression || node(c, target).child_count != 2 ||
      node(c, child(c, target, 1)).kind != KIdentifier)
    return TYPE_POISON;
  uint32_t receiver = child(c, target, 0);
  const char *name = text(c, child(c, target, 1));
  if (eq(name, "fromBase64") && builtin(c, receiver, "Uint8Array") &&
      !lib_member(c, "Uint8ArrayConstructor", name) && suppressed_line(c, target))
    return access(c, target);
  if (argc == 2 && (eq(name, "apply") || eq(name, "call")) && node(c, receiver).kind == KElementAccessExpression &&
      lib_member(c, "Function", name)) {
    TypeId callable = synth_expr(c, receiver);
    Signature *fn = c->graph.types[bound(c, callable)].signature;
    if (fn && fn->rest && fn->count == 1 && !fn->generic && !fn->overload && fn->result &&
        (!fn->this_type || v2_relate(&c->graph, arg, fn->this_type) == REL_TRUE) &&
        c->graph.types[fn->parameters[0]].kind == TYPE_ARRAY &&
        v2_relate(&c->graph, second, eq(name, "call") ? c->graph.types[fn->parameters[0]].base : fn->parameters[0]) == REL_TRUE)
      return fn->result;
  }
  if (argc == 2 && eq(name, "apply") && node(c, receiver).kind == KIdentifier &&
      c->graph.types[second].kind == TYPE_ARRAY && lib_member(c, "Function", name)) {
    Binding *binding = find(c->values, text(c, receiver));
    Signature *fn = binding ? c->graph.types[bound(c, binding->type)].signature : NULL;
    if (binding && unrestricted_union(c, bound(c, binding->type)) && c->graph.types[second].base == TYPE_ANY) {
      use_binding(c, binding);
      return TYPE_ANY;
    }
    if (fn && fn->rest && fn->count == 1 && !fn->generic && !fn->overload && fn->result &&
        (!fn->this_type || v2_relate(&c->graph, arg, fn->this_type) == REL_TRUE) &&
        v2_relate(&c->graph, second, fn->parameters[0]) == REL_TRUE) {
      use_binding(c, binding);
      return fn->result;
    }
  }
  if (argc == 2 && eq(name, "apply") && node(c, receiver).kind == KIdentifier && second == TYPE_ANY) {
    Binding *value = find(c->values, text(c, receiver));
    if (value && c->graph.types[value->type].kind == TYPE_UNION) {
      V2Type alternatives = c->graph.types[value->type];
      TypeId result = TYPE_NEVER;
      for (uint32_t k = 0; k < alternatives.count; k++) {
        Signature *fn = c->graph.types[alternatives.members[k]].signature;
        if (!fn || fn->overload || fn->generic || (fn->this_type && v2_relate(&c->graph, arg, fn->this_type) != REL_TRUE))
          return TYPE_POISON;
        result = pair(c, result, fn->result);
      }
      return result;
    }
    Signature *fn = value ? c->graph.types[value->type].signature : NULL;
    if (fn && !fn->overload && !fn->generic && (!fn->this_type || v2_relate(&c->graph, arg, fn->this_type) == REL_TRUE))
      return fn->result;
  }
  if (argc == 2 && eq(name, "apply") && node(c, receiver).kind == KPropertyAccessExpression &&
      node(c, receiver).child_count == 2 && builtin(c, child(c, receiver, 0), "String") &&
      eq(text(c, child(c, receiver, 1)), "fromCharCode") && lib_member(c, "StringConstructor", "fromCharCode") &&
      arg == TYPE_NULL && c->graph.types[second].kind == TYPE_LIB && numeric_array(c->graph.types[second].literal) &&
      suppressed_line(c, i)) {
    diagnostic(c, child(c, i, 2), 2345, "A typed array is not assignable to number[].");
    return TYPE_STRING;
  }
  if ((argc == 2 || argc == 3) && builtin(c, receiver, "Object") && eq(name, "assign") &&
      lib_member(c, "ObjectConstructor", "assign") && arg != TYPE_ANY) {
    TypeId *parts = alloc_zero(c->graph.arena, argc * sizeof *parts);
    parts[0] = arg;
    for (uint32_t k = 1; k < argc; k++)
      parts[k] = argc == 2 ? second : synth_expr(c, child(c, i, k + 1));
    if (!accepts_argument(c, arg, TYPE_OBJECT, 0))
      return TYPE_POISON;
    if (argc == 2 && c->graph.types[arg].kind == TYPE_RECORD && !c->graph.types[arg].properties &&
        !c->graph.types[arg].base && c->graph.types[second].intersection)
      return second;
    TypeId result = deferred(c, i, parts, argc);
    if (result != TYPE_POISON)
      c->graph.types[result].intersection = true;
    return result;
  }
  if (argc == 1 && builtin(c, receiver, "Promise") && eq(name, "race") && lib_member(c, "PromiseConstructor", name)) {
    V2Type array = c->graph.types[arg];
    return array.kind == TYPE_ARRAY ? promise(c, awaited(c, array.base)) : TYPE_POISON;
  }
  if (argc == 1 && builtin(c, receiver, "Promise") && eq(name, "all") && lib_member(c, "PromiseConstructor", name)) {
    V2Type array = c->graph.types[arg];
    if (array.kind == TYPE_ARRAY && array.base == TYPE_ANY) {
      uint32_t id = child(c, i, 1);
      Binding *list = empty_list(c, id);
      if (list)
        array.base = written_elements(c, list, id);
    }
    return array.kind == TYPE_ARRAY ? promise(c, array_of(c, awaited(c, array.base))) : TYPE_POISON;
  }
  if (argc <= 1 && builtin(c, receiver, "Promise") && eq(name, "reject") && lib_member(c, "PromiseConstructor", name))
    return promise(c, TYPE_NEVER);
  if (argc <= 1 && builtin(c, receiver, "Promise") && eq(name, "resolve") && lib_member(c, "PromiseConstructor", name))
    return promise(c, awaited(c, widen(c, arg)));
  if (argc == 2 && builtin(c, receiver, "Proxy") && eq(name, "revocable") &&
      lib_member(c, "ProxyConstructor", name) && c->graph.types[second].kind == TYPE_RECORD &&
      c->graph.types[second].literal && eq(c->graph.types[second].literal, "ProxyHandler")) {
    Property *p = alloc_zero(c->graph.arena, 2 * sizeof *p);
    p[0] = (Property){"proxy", arg, &p[1]};
    p[1] = (Property){"revoke", library_function(c, TYPE_VOID, 0, NULL), NULL};
    return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = p});
  }
  if (argc == 2 && builtin(c, receiver, "Object") && eq(name, "setPrototypeOf") &&
      lib_member(c, "ObjectConstructor", name) && (arg == TYPE_ANY || c->graph.types[arg].signature) &&
      (second == TYPE_ANY || c->graph.types[second].signature || second == TYPE_EXCEPTION))
    return arg;
  if (argc == 1 && builtin(c, receiver, "Symbol") && eq(name, "for") && widen(c, arg) == TYPE_STRING)
    return TYPE_SYMBOL;
  if (argc == 2 && builtin(c, receiver, "Reflect") && eq(name, "has") && arg == TYPE_OBJECT &&
      (v2_relate(&c->graph, second, keys(c)) == REL_TRUE || (c->graph.types[second].kind == TYPE_DEFERRED &&
       c->graph.types[second].aliasCount == 1 && c->graph.types[second].aliasSymbol < c->ast->nodes_len &&
       node(c, c->graph.types[second].aliasSymbol).kind == KTypeOperator)))
    return TYPE_BOOLEAN;
  if (argc == 1 && builtin(c, receiver, "Reflect") && eq(name, "ownKeys") &&
      v2_relate(&c->graph, arg, TYPE_OBJECT) == REL_TRUE)
    return array_of(c, pair(c, TYPE_STRING, TYPE_SYMBOL));
  if (argc == 1 && eq(name, "forEach") && c->graph.types[arg].kind == TYPE_FUNCTION) {
    TypeId source = synth_expr(c, receiver);
    Signature *callback = c->graph.types[arg].signature;
    if (c->graph.types[source].kind == TYPE_ARRAY && callback->count == 1 &&
        v2_relate(&c->graph, c->graph.types[source].base, callback->parameters[0]) == REL_TRUE)
      return TYPE_VOID;
  }
  if (argc == 2 && builtin(c, receiver, "Array") && eq(name, "from") && lib_member(c, "ArrayConstructor", name)) {
    Property *length = member(c->graph.types[arg], "length");
    Signature *map = c->graph.types[second].signature;
    if (length && length->type == TYPE_NUMBER && map && map->count == 1 && !map->generic && !map->overload)
      return array_of(c, map->result);
  }
  if (argc == 1 && builtin(c, receiver, "Array") && eq(name, "from") && lib_member(c, "ArrayConstructor", name)) {
    V2Type seq = c->graph.types[arg];
    if (widen(c, arg) == TYPE_STRING)
      return array_of(c, TYPE_STRING);
    if (seq.kind == TYPE_COLLECTION && (eq(seq.literal, "IterableIterator") || eq(seq.literal, "Iterable") ||
        eq(seq.literal, "IteratorObject") || eq(seq.literal, "Set")))
      return array_of(c, seq.members[0]);
    if (seq.kind == TYPE_RECORD && seq.number_index) {
      Property *length = member(seq, "length");
      if (length && !length->owner && !length->optional && length->type == TYPE_NUMBER)
        return array_of(c, seq.number_index);
    }
    if (seq.kind == TYPE_ARRAY || arg == TYPE_ANY)
      return array_of(c, arg == TYPE_ANY ? TYPE_UNKNOWN : seq.base);
    return TYPE_POISON;
  }
  if (argc == 1 && builtin(c, receiver, "String") && (eq(name, "fromCodePoint") || eq(name, "fromCharCode")) &&
      widen(c, arg) == TYPE_NUMBER && lib_member(c, "StringConstructor", name))
    return TYPE_STRING;
  if (argc == 1 && builtin(c, receiver, "Array") && eq(name, "isArray"))
    return TYPE_BOOLEAN;
  if (argc == 2 && (builtin(c, receiver, "Object") || builtin(c, receiver, "Reflect")) && eq(name, "getOwnPropertyDescriptor") &&
      lib_member(c, "ObjectConstructor", name) && v2_relate(&c->graph, second, keys(c)) == REL_TRUE)
    return pair(c, library_type(c, "PropertyDescriptor"), TYPE_UNDEFINED);
  if (argc == 2 && builtin(c, receiver, "Object") && eq(name, "hasOwn") && lib_member(c, "ObjectConstructor", name) &&
      (arg == TYPE_ANY || arg == TYPE_OBJECT || c->graph.types[bound(c, arg)].kind == TYPE_RECORD || c->graph.types[arg].kind == TYPE_ARRAY) &&
      (v2_relate(&c->graph, second, keys(c)) == REL_TRUE ||
       (c->graph.types[second].kind == TYPE_PARAMETER && c->graph.types[second].parameter == arg)))
    return TYPE_BOOLEAN;
  if (argc == 1 && builtin(c, receiver, "Object")) {
    if (eq(name, "isFrozen") && lib_member(c, "ObjectConstructor", name))
      return TYPE_BOOLEAN;
    if (eq(name, "freeze") && lib_member(c, "ObjectConstructor", name)) {
      V2Type t = c->graph.types[arg];
      if (t.kind == TYPE_ARRAY) {
        t.readonly = true;
        return v2_type(&c->graph, t);
      }
      if ((t.kind == TYPE_RECORD || arg == TYPE_OBJECT) && node(c, i).parent != V2_NONE &&
          node(c, node(c, i).parent).kind == KExpressionStatement)
        return arg;
    }
    if (eq(name, "getOwnPropertySymbols") && lib_member(c, "ObjectConstructor", name))
      return array_of(c, TYPE_SYMBOL);
    if (eq(name, "getOwnPropertyNames") && bound(c, arg) == TYPE_OBJECT)
      return array_of(c, TYPE_STRING);
    if (eq(name, "getPrototypeOf") && (bound(c, arg) == TYPE_OBJECT || arg == TYPE_ANY ||
        c->graph.types[arg].kind == TYPE_PARAMETER || typed_array_member(c, arg, "length")))
      return TYPE_ANY;
    if (eq(name, "create") && c->graph.types[arg].kind == TYPE_COLLECTION &&
        eq(c->graph.types[arg].literal, "IteratorObject") && lib_member(c, "ObjectConstructor", name))
      return TYPE_ANY;
    if (eq(name, "create") && (arg == TYPE_NULL || arg == TYPE_ANY))
      return TYPE_ANY;
    if (eq(name, "values") && c->graph.types[arg].kind == TYPE_RECORD && c->graph.types[arg].base &&
        lib_member(c, "ObjectConstructor", name))
      return array_of(c, c->graph.types[arg].base);
    if (eq(name, "entries") && (c->graph.types[arg].kind == TYPE_RECORD || arg == TYPE_ANY || bound(c, arg) == TYPE_OBJECT ||
        (c->graph.types[arg].kind == TYPE_UNION && accepts_argument(c, arg, TYPE_OBJECT, 0))) && lib_member(c, "ObjectConstructor", name)) {
      V2Type obj = c->graph.types[arg];
      TypeId value = arg == TYPE_ANY || bound(c, arg) == TYPE_OBJECT ? TYPE_ANY : obj.base ? obj.base : TYPE_NEVER;
      if (obj.kind == TYPE_UNION) {
        for (uint32_t j = 0; j < obj.count; j++) {
          V2Type arm = c->graph.types[obj.members[j]];
          if (arm.kind != TYPE_RECORD || !arm.base || arm.properties) {
            value = TYPE_UNKNOWN;
            break;
          }
          value = pair(c, value, arm.base);
        }
      }
      for (Property *p = obj.properties; p; p = p->next)
        value = pair(c, value, widen(c, p->type));
      TypeId *pair_types = alloc_zero(c->graph.arena, 2 * sizeof *pair_types);
      pair_types[0] = TYPE_STRING;
      pair_types[1] = value == TYPE_NEVER ? TYPE_UNKNOWN : value;
      return array_of(c, v2_type(&c->graph, (V2Type){.kind = TYPE_TUPLE, .members = pair_types, .count = 2}));
    }
    if (eq(name, "keys") && (bound(c, arg) == TYPE_OBJECT || c->graph.types[arg].kind == TYPE_RECORD))
      return array_of(c, TYPE_STRING);
    if (eq(name, "fromEntries") && c->graph.types[arg].kind == TYPE_ARRAY &&
        c->graph.types[c->graph.types[arg].base].kind == TYPE_ARRAY && lib_member(c, "ObjectConstructor", name))
      return TYPE_ANY;
  }
  if (argc == 2 && builtin(c, receiver, "JSON") && eq(name, "parse") && widen(c, arg) == TYPE_STRING &&
      lib_member(c, "JSON", name)) {
    Signature *reviver = c->graph.types[without(c, second, TYPE_UNDEFINED)].signature;
    if (reviver && !reviver->rest && !reviver->generic && !reviver->overload && reviver->count == 2 &&
        reviver->parameters[0] == TYPE_STRING && reviver->parameters[1] == TYPE_ANY && reviver->result == TYPE_ANY &&
        (!reviver->this_type || reviver->this_type == TYPE_ANY))
      return TYPE_ANY;
  }
  if (argc == 1 && builtin(c, receiver, "JSON") && eq(name, "parse") && widen(c, arg) == TYPE_STRING)
    return TYPE_ANY;
  if (argc == 1 && builtin(c, receiver, "URL") && eq(name, "canParse") && global(c, "URL", SYM_TYPE) &&
      widen(c, arg) == TYPE_STRING)
    return TYPE_BOOLEAN;
  if (argc == 1 && builtin(c, receiver, "JSON") && eq(name, "stringify"))
    return TYPE_STRING;
  if (!argc && builtin(c, receiver, "Math") && eq(name, "random") && lib_member(c, "Math", name))
    return TYPE_NUMBER;
  if (builtin(c, receiver, "Math") && (eq(name, "min") || eq(name, "max")) && lib_member(c, "Math", name)) {
    for (uint32_t k = 1; k <= argc; k++) {
      TypeId number = k == 1 ? arg : argc == 2 ? second : synth_expr(c, child(c, i, k));
      if (check_type(c, child(c, i, k), number, TYPE_NUMBER, true) == TYPE_POISON)
        return TYPE_POISON;
    }
    return TYPE_NUMBER;
  }
  if (argc == 2 && builtin(c, receiver, "Math") && eq(name, "pow") && lib_member(c, "Math", name) &&
      widen(c, arg) == TYPE_NUMBER && widen(c, second) == TYPE_NUMBER)
    return TYPE_NUMBER;
  if (argc == 1 && builtin(c, receiver, "Math") && (eq(name, "abs") || eq(name, "trunc") || eq(name, "sign") || eq(name, "round") || eq(name, "ceil") || eq(name, "floor")))
    return check_type(c, child(c, i, 1), arg, TYPE_NUMBER, true) == TYPE_POISON ? TYPE_POISON : TYPE_NUMBER;
  if (argc == 1 && builtin(c, receiver, "ArrayBuffer") && eq(name, "isView") &&
      lib_member(c, "ArrayBufferConstructor", name))
    return TYPE_BOOLEAN;
  if (argc == 1 && builtin(c, receiver, "AbortSignal") && eq(name, "timeout") && widen(c, arg) == TYPE_NUMBER)
    return library_type(c, "AbortSignal");
  if (!argc && builtin(c, receiver, "Date") && eq(name, "now") && lib_member(c, "DateConstructor", name))
    return TYPE_NUMBER;
  if (argc == 1 && builtin(c, receiver, "Number") && (eq(name, "parseInt") || eq(name, "parseFloat")) &&
      lib_member(c, "NumberConstructor", name) && v2_relate(&c->graph, arg, TYPE_STRING) == REL_TRUE)
    return TYPE_NUMBER;
  if (argc == 1 && builtin(c, receiver, "Number") && (eq(name, "isFinite") || eq(name, "isSafeInteger") || eq(name, "isNaN") || eq(name, "isInteger")) &&
      lib_member(c, "NumberConstructor", name))
    return TYPE_BOOLEAN;
  if (argc == 1 && eq(name, "call") && node(c, receiver).kind == KPropertyAccessExpression &&
      node(c, receiver).child_count == 2 && eq(text(c, child(c, receiver, 1)), "slice") && arg == TYPE_ANY) {
    TypeId owner = synth_expr(c, child(c, receiver, 0));
    if (c->graph.types[owner].kind == TYPE_ARRAY)
      return array_of(c, TYPE_ANY);
  }
  if (argc == 1 && eq(name, "call") && node(c, receiver).kind == KPropertyAccessExpression &&
      node(c, receiver).child_count == 2 && eq(text(c, child(c, receiver, 1)), "toString") &&
      (builtin(c, child(c, receiver, 0), "Function") || synth_expr(c, child(c, receiver, 0)) == TYPE_OBJECT))
    return TYPE_STRING;
  if (eq(name, "call") && node(c, receiver).kind == KPropertyAccessExpression && node(c, receiver).child_count == 2) {
    uint32_t owner = child(c, receiver, 0);
    const char *method = text(c, child(c, receiver, 1));
    if (argc == 2 && eq(method, "hasOwnProperty") && lib_member(c, "Object", method)) {
      TypeId obj = synth_expr(c, owner);
      if (obj == TYPE_OBJECT || (c->graph.types[obj].kind == TYPE_LIB && eq(c->graph.types[obj].literal, "ObjectConstructor")))
        return TYPE_BOOLEAN;
    }
  }
  if (argc == 2 && eq(name, "call") && node(c, receiver).kind == KIdentifier) {
    TypeId fn = synth_expr(c, receiver);
    Signature *sig = c->graph.types[bound(c, fn)].signature;
    if (sig && sig->count == 1 && sig->rest && !sig->generic && !sig->overload && !sig->this_type &&
        c->graph.types[sig->parameters[0]].kind == TYPE_ARRAY && lib_member(c, "Function", name) &&
        v2_relate(&c->graph, second, c->graph.types[sig->parameters[0]].base) == REL_TRUE)
      return sig->result;
    if (sig && !sig->rest && sig->count == 1 && !sig->overload && !sig->type_count &&
        v2_relate(&c->graph, second, sig->parameters[0]) == REL_TRUE)
      return sig->result;
  }
  if (argc == 2 && eq(name, "call") && node(c, receiver).kind == KPropertyAccessExpression &&
      node(c, receiver).child_count == 2 && eq(text(c, child(c, receiver, 1)), "propertyIsEnumerable") &&
      synth_expr(c, child(c, receiver, 0)) == TYPE_OBJECT && lib_member(c, "Object", "propertyIsEnumerable"))
    return TYPE_BOOLEAN;
  TypeId base = expand_alias(c, synth_expr(c, receiver));
  if (argc == 1 && eq(name, "includes") && lib_member(c, "Array", name) &&
      (c->graph.types[base].kind == TYPE_DEFERRED || c->graph.types[base].kind == TYPE_UNION)) {
    TypeId element = projection_domain(c, base, TYPE_NUMBER, 0);
    if (element != TYPE_POISON && v2_relate(&c->graph, arg, element) == REL_TRUE)
      return TYPE_BOOLEAN;
    V2Type domain = c->graph.types[element];
    if (arg == TYPE_STRING && domain.kind == TYPE_UNION) {
      bool all = true;
      for (uint32_t k = 0; k < domain.count; k++) {
        V2Type key = c->graph.types[domain.members[k]];
        if (!key.literal || !eq(key.literal, "keyof") || key.aliasCount != 1)
          return TYPE_POISON;
        V2Type owner = c->graph.types[key.aliasTypeArguments[0]];
        if (owner.kind != TYPE_INDEXED || c->graph.types[owner.base].kind == TYPE_PARAMETER)
          return TYPE_POISON;
        TypeId shape = projection_domain(c, owner.base, owner.parameter, 0);
        all &= c->graph.types[shape].kind == TYPE_RECORD && c->graph.types[shape].base;
      }
      if (all)
        return TYPE_BOOLEAN;
    }
  }
  if (argc == 1 && eq(name, "includes") && c->graph.types[base].kind == TYPE_UNION &&
      lib_member(c, "Array", name)) {
    V2Type seq = c->graph.types[common_array(c, base)];
    if (seq.kind == TYPE_ARRAY && check_type(c, child(c, i, 1), arg, seq.base, true) != TYPE_POISON)
      return TYPE_BOOLEAN;
  }
  if (argc == 1 && eq(name, "includes") && expand_alias(c, arg) == TYPE_UNKNOWN && c->graph.types[base].kind == TYPE_UNION &&
      lib_member(c, "String", name) && lib_member(c, "Array", name)) {
    TypeId arrays = without(c, base, TYPE_STRING);
    V2Type seq = c->graph.types[common_array(c, arrays)];
    if (arrays != base && seq.kind == TYPE_ARRAY && seq.base == TYPE_UNKNOWN) {
      diagnostic(c, child(c, i, 1), 2345, "Argument of type 'unknown' is not assignable to parameter of type 'string'.");
      return TYPE_BOOLEAN;
    }
  }
  if (eq(name, "segment") && argc == 1 && widen(c, arg) == TYPE_STRING &&
      c->graph.types[base].kind == TYPE_LIB && eq(c->graph.types[base].literal, "Intl.Segmenter")) {
    Property *word = NEW(c->graph.arena, Property);
    *word = (Property){"isWordLike", TYPE_BOOLEAN, NULL, true};
    TypeId *items = alloc_zero(c->graph.arena, 2 * sizeof *items);
    items[0] = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = word});
    items[1] = TYPE_ANY;
    return v2_type(&c->graph, (V2Type){.kind = TYPE_COLLECTION, .literal = "Iterable", .members = items, .count = 2});
  }
  if (eq(name, "slice") && argc == 1 && widen(c, arg) == TYPE_NUMBER && c->graph.types[base].kind == TYPE_UNION) {
    V2Type seq = c->graph.types[base];
    for (uint32_t j = 0; j < seq.count; j++) {
      V2Type arm = c->graph.types[seq.members[j]];
      if (arm.kind == TYPE_ARRAY && !arm.readonly)
        continue;
      if (arm.kind != TYPE_LIB || (!binary_view(arm.literal) && !eq(arm.literal, "SharedArrayBuffer") &&
          !eq(arm.literal, "BigInt64Array") && !eq(arm.literal, "BigUint64Array")) || !lib_member(c, arm.literal, name))
        return TYPE_POISON;
    }
    return base;
  }
  if (eq(name, "join") && (!argc || (argc == 1 && widen(c, arg) == TYPE_STRING)) && typed_array_member(c, base, name))
    return TYPE_STRING;
  if (!argc && c->graph.types[base].kind == TYPE_LIB && eq(c->graph.types[base].literal, "AbortController") &&
      eq(name, "abort") && lib_member(c, "AbortController", name))
    return TYPE_VOID;
  if (c->graph.types[base].kind == TYPE_UNION && lib_member(c, "String", name)) {
    V2Type u = c->graph.types[base];
    bool strings = true;
    for (uint32_t j = 0; strings && j < u.count; j++) {
      V2Type arm = c->graph.types[u.members[j]];
      strings = (arm.kind == TYPE_DEFERRED && arm.base == TYPE_STRING) ||
                v2_relate(&c->graph, bound(c, u.members[j]), TYPE_STRING) == REL_TRUE;
    }
    if (strings)
      base = TYPE_STRING;
  }
  if (c->graph.types[base].kind == TYPE_PARAMETER && !argc && eq(name, "slice") &&
      c->graph.types[bound(c, base)].kind == TYPE_ARRAY && lib_member(c, "Array", "slice"))
    return array_of(c, c->graph.types[bound(c, base)].base);
  if (eq(name, "splice") && argc == 2 && c->graph.types[base].kind == TYPE_ARRAY &&
      !c->graph.types[base].readonly && widen(c, arg) == TYPE_NUMBER && widen(c, second) == TYPE_NUMBER &&
      lib_member(c, "Array", name))
    return array_of(c, c->graph.types[base].base);
  if (c->graph.types[base].kind == TYPE_LIB && c->graph.types[base].base) {
    if (eq(c->graph.types[base].literal, "Document") && lib_member(c, "Document", name)) {
      if (!argc && eq(name, "createDocumentFragment"))
        return dom_element(c, "DocumentFragment", 0);
      if (argc == 1 && eq(name, "createElement") && widen(c, arg) == TYPE_STRING) {
        const char *tag = literal_key(c, arg);
        uint32_t file;
        uint32_t id = tag ? lib_annotation(c, "HTMLElementTagNameMap", tag, KPropertySignature, &file) : V2_NONE;
        const char *element = id != V2_NONE ? lib_reference(c, file, id) : NULL;
        return dom_element(c, element ? element : "HTMLElement", 0);
      }
    }
    if (lib_member(c, "Node", name)) {
      TypeId node_type = dom_element(c, "Node", 0);
      if (v2_relate(&c->graph, base, node_type) == REL_TRUE) {
        TypeId nullable = pair(c, node_type, TYPE_NULL);
        if (argc == 1 && eq(name, "contains") && v2_relate(&c->graph, arg, nullable) == REL_TRUE)
          return TYPE_BOOLEAN;
        if (v2_relate(&c->graph, arg, node_type) == REL_TRUE &&
            ((argc == 1 && (eq(name, "removeChild") || eq(name, "appendChild"))) ||
             (argc == 2 && eq(name, "insertBefore") && v2_relate(&c->graph, second, nullable) == REL_TRUE)))
          return arg;
      }
    }
  }
  if (argc == 1 && c->graph.types[arg].kind == TYPE_RECORD && c->graph.types[arg].fresh &&
      c->graph.types[arg].base && !c->graph.types[arg].properties) {
    Property *method = instance_member(c, base, name);
    Signature *sig = method && !method->optional && !method->owner ? c->graph.types[method->type].signature : NULL;
    if (sig && sig->required == 1 && sig->type_count == 1 && !sig->overload &&
        !sig->rest && sig->result == TYPE_VOID) {
      V2Type options = c->graph.types[sig->parameters[0]];
      for (uint32_t k = 0; options.kind == TYPE_UNION && k < options.count; k++) {
        V2Type option = c->graph.types[options.members[k]];
        if (option.kind == TYPE_DEFERRED && option.literal && eq(option.literal, "Partial") &&
            option.aliasCount == 1 && c->graph.types[option.aliasTypeArguments[0]].kind == TYPE_RECORD &&
            !c->graph.types[option.aliasTypeArguments[0]].base)
          return TYPE_VOID;
      }
    }
  }
  if (base == TYPE_ANY)
    return TYPE_ANY;
  if (c->graph.types[base].kind == TYPE_PARAMETER && suppressed_line(c, target) &&
      access(c, target) == TYPE_ANY) {
    for (uint32_t j = 3; j <= argc; j++)
      if (synth_expr(c, child(c, i, j)) == TYPE_POISON)
        return TYPE_POISON;
    return TYPE_ANY;
  }
  if (c->graph.types[base].kind == TYPE_APPLICATION) {
    Property *p = instance_member(c, base, name);
    if (p && !p->owner && !p->optional && c->graph.types[p->type].signature)
      return call(c, i);
  }
  if (c->graph.types[base].kind == TYPE_LIB && eq(c->graph.types[base].literal, "Function") &&
      eq(name, "toString") && !argc)
    return TYPE_STRING;
  if (c->graph.types[base].kind == TYPE_LIB && eq(c->graph.types[base].literal, "Function") &&
      (eq(name, "call") || eq(name, "apply")))
    return TYPE_ANY;
  if (c->graph.types[base].kind == TYPE_LIB && eq(c->graph.types[base].literal, "ObjectConstructor") &&
      lib_member(c, "ObjectConstructor", name)) {
    if ((argc == 1 && eq(name, "isFrozen")) || (argc == 2 && eq(name, "is")))
      return TYPE_BOOLEAN;
    if (argc == 1 && eq(name, "getPrototypeOf"))
      return TYPE_ANY;
    if (argc == 1 && eq(name, "getOwnPropertyDescriptors") && arg == TYPE_ANY)
      return TYPE_ANY;
    if (argc == 1 && eq(name, "keys"))
      return array_of(c, TYPE_STRING);
    if (argc == 1 && eq(name, "freeze") && arg == TYPE_ANY)
      return TYPE_ANY;
    if (argc == 2 && (eq(name, "assign") || eq(name, "defineProperties")) && arg == TYPE_ANY)
      return TYPE_ANY;
    if (argc && eq(name, "create") && (arg == TYPE_ANY || arg == TYPE_NULL) &&
        (argc == 1 || second == TYPE_ANY))
      return TYPE_ANY;
  }
  V2Type collection = c->graph.types[base];
  if (collection.kind == TYPE_UNION && ((argc == 1 && eq(name, "has")) || (argc == 2 && eq(name, "set")))) {
    for (uint32_t k = 0; k < collection.count; k++) {
      V2Type part = c->graph.types[collection.members[k]];
      if (part.kind != TYPE_COLLECTION || part.count != 2 || !(eq(part.literal, "Map") || eq(part.literal, "WeakMap")) ||
          v2_relate(&c->graph, arg, part.members[0]) != REL_TRUE ||
          (argc == 2 && v2_relate(&c->graph, second, part.members[1]) != REL_TRUE))
        return TYPE_POISON;
    }
    return argc == 1 ? TYPE_BOOLEAN : base;
  }
  if (collection.kind == TYPE_UNION && argc == 1 && eq(name, "get")) {
    TypeId result = TYPE_NEVER;
    for (uint32_t k = 0; k < collection.count; k++) {
      V2Type part = c->graph.types[collection.members[k]];
      if (part.kind == TYPE_RECORD && part.base == TYPE_ANY && !member(part, name))
        result = TYPE_ANY;
      else if (part.kind == TYPE_COLLECTION && (eq(part.literal, "Map") || eq(part.literal, "WeakMap")) && part.count == 2 &&
               v2_relate(&c->graph, arg, part.members[0]) == REL_TRUE)
        result = pair(c, result, pair(c, part.members[1], TYPE_UNDEFINED));
      else
        return TYPE_POISON;
    }
    return result;
  }
  if (collection.kind == TYPE_COLLECTION && collection.count && lib_member(c, collection.literal, name)) {
    if (!argc && (eq(name, "keys") || eq(name, "values") || eq(name, "entries")) &&
        (eq(collection.literal, "Set") || eq(collection.literal, "Map"))) {
      TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
      args[0] = collection.members[eq(name, "keys") ? 0 : collection.count - 1];
      if (eq(name, "entries")) {
        TypeId *entry = alloc_zero(c->graph.arena, 2 * sizeof *entry);
        entry[0] = collection.members[0];
        entry[1] = args[0];
        args[0] = v2_type(&c->graph, (V2Type){.kind = TYPE_TUPLE, .members = entry, .count = 2});
      }
      args[1] = TYPE_ANY;
      return v2_type(&c->graph, (V2Type){.kind = TYPE_COLLECTION, .literal = "IterableIterator",
          .members = args, .count = 2});
    }
    if (argc && v2_relate(&c->graph, arg, collection.members[0]) != REL_TRUE)
      return TYPE_POISON;
    if (argc == 1 && (eq(name, "has") || (!collection.readonly && eq(name, "delete"))))
      return TYPE_BOOLEAN;
    if (argc == 1 && eq(name, "get") && collection.count == 2)
      return pair(c, collection.members[1], TYPE_UNDEFINED);
    if (!collection.readonly) {
      if (argc == 1 && eq(name, "add"))
        return base;
      if (argc == 2 && eq(name, "set") && collection.count == 2 &&
          c->graph.types[collection.members[1]].kind == TYPE_TUPLE &&
          node(c, child(c, i, 2)).kind == KArrayLiteralExpression)
        return check_expr(c, child(c, i, 2), collection.members[1], i) == TYPE_POISON ? TYPE_POISON : base;
      if (argc == 2 && eq(name, "set") && collection.count == 2 &&
          (v2_relate(&c->graph, second, collection.members[1]) == REL_TRUE ||
           ((c->graph.types[collection.members[1]].kind == TYPE_DEFERRED || c->graph.types[second].kind == TYPE_DEFERRED) &&
            accepts_argument(c, second, collection.members[1], 0)) ||
           (node(c, child(c, i, 2)).kind == KObjectLiteralExpression && !node(c, child(c, i, 2)).child_count &&
            c->graph.types[collection.members[1]].kind == TYPE_RECORD && c->graph.types[collection.members[1]].base &&
            !c->graph.types[collection.members[1]].properties && !c->graph.types[collection.members[1]].signature)))
        return base;
      if (!argc && eq(name, "clear"))
        return TYPE_VOID;
    }
  }
  if (!argc && eq(name, "next")) {
    V2Type u = c->graph.types[base];
    TypeId result = TYPE_NEVER;
    for (uint32_t k = 0; k < (u.kind == TYPE_UNION ? u.count : 1); k++) {
      V2Type iter = u.kind == TYPE_UNION ? c->graph.types[u.members[k]] : u;
      if (iter.kind != TYPE_COLLECTION || (!eq(iter.literal, "Generator") && !eq(iter.literal, "AsyncGenerator") &&
          !eq(iter.literal, "Iterator") && !eq(iter.literal, "IterableIterator")))
        return TYPE_POISON;
      Property *value = NEW(c->graph.arena, Property);
      Property *done = NEW(c->graph.arena, Property);
      *done = (Property){"done", pair(c, TYPE_BOOLEAN, TYPE_UNDEFINED), NULL, true};
      *value = (Property){"value", pair(c, iter.members[0], iter.members[1]), done};
      TypeId step = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = value});
      if (eq(iter.literal, "AsyncGenerator"))
        step = promise(c, step);
      result = pair(c, result, step);
    }
    return result;
  }
  if (!argc && receiver_predicate(c, c->graph.types[base], name))
    return TYPE_BOOLEAN;
  if (c->graph.types[base].kind == TYPE_UNION && v2_relate(&c->graph, base, TYPE_STRING) != REL_TRUE) {
    V2Type u = c->graph.types[base];
    TypeId result = TYPE_NEVER;
    for (uint32_t k = 0; k < u.count; k++) {
      Property *p = instance_member(c, u.members[k], name);
      Signature *sig = p && !p->owner && !p->optional ? c->graph.types[p->type].signature : NULL;
      if (!sig || (!sig->type_count && (argc || sig->required || sig->overload)))
        return TYPE_POISON;
      TypeId arm = sig->type_count ? generic_call(c, i, sig, TYPE_POISON) : sig->result;
      if (arm == TYPE_POISON)
        return TYPE_POISON;
      if (v2_relate(&c->graph, arm, result) != REL_TRUE)
        result = pair(c, result, arm);
    }
    return result;
  }
  if (c->graph.types[base].kind == TYPE_LIB) {
    const char *owner = c->graph.types[base].literal;
    V2Type input = c->graph.types[arg];
    if (!argc && eq(owner, "ReadableStreamDefaultReader") && eq(name, "cancel") &&
        lib_member(c, "ReadableStreamGenericReader", name))
      return promise(c, TYPE_VOID);
    if (eq(owner, "Uint8Array") && eq(name, "toBase64") && !lib_member(c, owner, name) && suppressed_line(c, target))
      return access(c, target);
    if (eq(owner, "Headers") && lib_member(c, owner, name) && widen(c, arg) == TYPE_STRING) {
      if (argc == 1 && eq(name, "has"))
        return TYPE_BOOLEAN;
      if (argc == 2 && eq(name, "set") && widen(c, second) == TYPE_STRING)
        return TYPE_VOID;
    }
    if (eq(owner, "Response") && eq(name, "json") && !argc && lib_member(c, "Body", name))
      return promise(c, TYPE_ANY);
    if (!lib_member(c, owner, name))
      return TYPE_POISON;
    if (eq(owner, "DataView") && widen(c, arg) == TYPE_NUMBER) {
      if (argc == 1 && (eq(name, "getInt32") || eq(name, "getUint32")))
        return TYPE_NUMBER;
      if (argc == 2 && (eq(name, "setUint32") || eq(name, "setInt32")) && widen(c, second) == TYPE_NUMBER)
        return TYPE_VOID;
    }
    if (!argc && eq(owner, "ReadableStream") && eq(name, "getReader"))
      return library_type(c, "ReadableStreamDefaultReader");
    if (!argc && eq(owner, "WritableStream") && eq(name, "getWriter"))
      return library_type(c, "WritableStreamDefaultWriter");
    if (eq(owner, "WritableStreamDefaultWriter") && ((!argc && eq(name, "close")) ||
        (argc == 1 && eq(name, "write") && input.kind == TYPE_LIB && binary_view(input.literal))))
      return promise(c, TYPE_VOID);
    if (!argc && eq(owner, "ReadableStreamDefaultReader") && eq(name, "read")) {
      Property *props = alloc_zero(c->graph.arena, 2 * sizeof(Property));
      props[0] = (Property){"done", TYPE_BOOLEAN, props + 1};
      props[1] = (Property){"value", pair(c, library_type(c, "Uint8Array"), TYPE_UNDEFINED), NULL, true};
      if (props[1].type == TYPE_POISON)
        return TYPE_POISON;
      return promise(c, v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = props, .literal = "ReadableStreamReadResult"}));
    }
    if (numeric_array(owner) && eq(name, "set") && argc &&
        ((input.kind == TYPE_ARRAY && input.base == TYPE_NUMBER) ||
         (input.kind == TYPE_LIB && numeric_array(input.literal))) &&
        (argc == 1 || v2_relate(&c->graph, second, pair(c, TYPE_NUMBER, TYPE_UNDEFINED)) == REL_TRUE))
      return TYPE_VOID;
    if (!argc && eq(name, "valueOf") && lib_member(c, owner, name)) {
      if (eq(owner, "Number"))
        return TYPE_NUMBER;
      if (eq(owner, "Boolean"))
        return TYPE_BOOLEAN;
      if (eq(owner, "String"))
        return TYPE_STRING;
    }
    if (eq(owner, "ArrayBuffer") && eq(name, "slice") && argc && widen(c, arg) == TYPE_NUMBER &&
        (argc == 1 || widen(c, second) == TYPE_NUMBER))
      return base;
    if (numeric_array(owner) && (eq(name, "subarray") || eq(name, "slice")) && (!argc || widen(c, arg) == TYPE_NUMBER) &&
        (argc < 2 || widen(c, second) == TYPE_NUMBER))
      return base;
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
  if (c->graph.types[base].kind == TYPE_ARRAY) {
    V2Type array = c->graph.types[base];
    if (argc == 1 && (eq(name, "find") || eq(name, "findIndex")) && lib_member(c, "Array", name)) {
      V2Type callbacks = c->graph.types[expand_alias(c, arg)];
      if (callbacks.kind == TYPE_UNION) {
        TypeId inputs[] = {array.base, TYPE_NUMBER, base};
        for (uint32_t k = 0; k < callbacks.count; k++) {
          Signature *cb = c->graph.types[callbacks.members[k]].signature;
          if (!cb || cb->overload || cb->rest || cb->generic || cb->this_type || cb->count > 3)
            return TYPE_POISON;
          for (uint32_t j = 0; j < cb->count; j++)
            if (!accepts_argument(c, inputs[j], cb->parameters[j], 0))
              return TYPE_POISON;
        }
        return eq(name, "findIndex") ? TYPE_NUMBER : pair(c, array.base, TYPE_UNDEFINED);
      }
      Signature *fn = c->graph.types[arg].signature;
      if (!fn || !fn->result || fn->overload || fn->rest || fn->generic || fn->this_type || fn->count > 3)
        return TYPE_POISON;
      TypeId args[] = {array.base, TYPE_NUMBER, base};
      for (uint32_t j = 0; j < fn->count; j++)
        if (v2_relate(&c->graph, args[j], fn->parameters[j]) != REL_TRUE)
          return TYPE_POISON;
      return eq(name, "findIndex") ? TYPE_NUMBER : pair(c, fn->predicate ? fn->predicate : array.base, TYPE_UNDEFINED);
    }
    if (argc == 1 && eq(name, "every") && lib_member(c, "Array", name)) {
      Signature *fn = c->graph.types[arg].signature;
      if (fn && fn->count == 1 && !fn->overload && !fn->rest && fn->result == TYPE_BOOLEAN &&
          v2_relate(&c->graph, array.base, fn->parameters[0]) == REL_TRUE)
        return TYPE_BOOLEAN;
    }
    if (argc == 1 && eq(name, "includes") && arg == TYPE_UNKNOWN && suppressed_line(c, i) &&
        lib_member(c, "Array", name) && expand_alias(c, array.base) == pair(c, TYPE_STRING, TYPE_NUMBER)) {
      diagnostic(c, child(c, i, 1), 2345, "Argument of type 'unknown' is not assignable to type 'string | number'.");
      return TYPE_BOOLEAN;
    }
    if (argc == 1 && eq(name, "includes") && node(c, child(c, i, 1)).kind == KStringLiteral &&
        lib_member(c, "Array", name)) {
      const char *value = slice(c, child(c, i, 1), 1, 1);
      if (value && v2_relate(&c->graph, string_type(c, TYPE_LITERAL, value), array.base) == REL_TRUE)
        return TYPE_BOOLEAN;
    }
    if (argc == 1 && eq(name, "includes") && lib_member(c, "Array", name) &&
        v2_relate(&c->graph, arg, array.base) == REL_TRUE)
      return TYPE_BOOLEAN;
    if (argc == 1 && eq(name, "indexOf") && v2_relate(&c->graph, arg, array.base) == REL_TRUE)
      return TYPE_NUMBER;
    if (!argc && eq(name, "reverse") && !array.readonly)
      return base;
    if (eq(name, "join") && (!argc || (argc == 1 &&
        v2_relate(&c->graph, arg, pair(c, TYPE_STRING, TYPE_UNDEFINED)) == REL_TRUE)))
      return TYPE_STRING;
    if (eq(name, "concat") && argc == 1 && (v2_relate(&c->graph, arg, pair(c, array.base, base)) == REL_TRUE || v2_relate(&c->graph, arg, array.base) == REL_TRUE ||
        (c->graph.types[arg].kind == TYPE_ARRAY && v2_relate(&c->graph, c->graph.types[arg].base, array.base) == REL_TRUE) ||
        v2_relate(&c->graph, arg, base) == REL_TRUE))
      return array_of(c, array.base);
  }
  if (c->graph.types[base].kind == TYPE_ARRAY && eq(name, "keys") && !argc && lib_member(c, "Array", name)) {
    TypeId *items = alloc_zero(c->graph.arena, 2 * sizeof *items);
    items[0] = TYPE_NUMBER;
    items[1] = TYPE_UNDEFINED;
    return v2_type(&c->graph, (V2Type){.kind = TYPE_COLLECTION, .literal = "IterableIterator",
        .members = items, .count = 2});
  }
  if (c->graph.types[base].kind == TYPE_ARRAY && lib_member(c, "Array", name)) {
    V2Type array = c->graph.types[base];
    if (argc == 1 && eq(name, "findIndex")) {
      Signature *fn = c->graph.types[arg].signature;
      if (fn && !fn->rest && !fn->generic && !fn->overload && fn->count <= 2 &&
          (!fn->count || v2_relate(&c->graph, array.base, fn->parameters[0]) == REL_TRUE) &&
          (fn->count < 2 || v2_relate(&c->graph, TYPE_NUMBER, fn->parameters[1]) == REL_TRUE))
        return TYPE_NUMBER;
    }
    if (!argc && eq(name, "sort") && !array.readonly && lib_member(c, "Array", name))
      return base;
    if (argc == 2 && eq(name, "reduce") && lib_member(c, "Array", name)) {
      Signature *callback = c->graph.types[expand_alias(c, arg)].signature;
      if (!callback || callback->generic || callback->overload || callback->rest || callback->this_type ||
          callback->count > 4 || !callback->result || !accepts_argument(c, second, callback->result, 0))
        return TYPE_POISON;
      TypeId inputs[] = {callback->result, array.base, TYPE_NUMBER, base};
      for (uint32_t j = 0; j < callback->count; j++)
        if (!accepts_argument(c, inputs[j], callback->parameters[j], 0))
          return TYPE_POISON;
      return callback->result;
    }
    if (argc == 1 && (eq(name, "reduce") || (eq(name, "sort") && !array.readonly))) {
      V2Type callbacks = c->graph.types[arg];
      bool sorting = eq(name, "sort");
      for (uint32_t j = 0; j < (callbacks.kind == TYPE_UNION ? callbacks.count : 1); j++) {
        if (sorting && (callbacks.kind == TYPE_UNION ? callbacks.members[j] : arg) == TYPE_UNDEFINED)
          continue;
        TypeId callback = callbacks.kind == TYPE_UNION ? callbacks.members[j] : arg;
        Signature *compare = c->graph.types[expand_alias(c, callback)].signature;
        if (!compare || compare->generic || compare->rest || compare->overload || compare->count > 2 ||
            v2_relate(&c->graph, compare->result, sorting ? TYPE_NUMBER : array.base) != REL_TRUE)
          return TYPE_POISON;
        for (uint32_t k = 0; k < compare->count; k++)
          if (v2_relate(&c->graph, array.base, compare->parameters[k]) != REL_TRUE)
            return TYPE_POISON;
      }
      return sorting ? base : array.base;
    }
    if (!argc && eq(name, "entries")) {
      TypeId *tuple = alloc_zero(c->graph.arena, 2 * sizeof *tuple);
      tuple[0] = TYPE_NUMBER;
      tuple[1] = array.base;
      TypeId *item = NEW(c->graph.arena, TypeId);
      *item = v2_type(&c->graph, (V2Type){.kind = TYPE_TUPLE, .members = tuple, .count = 2});
      return *item == TYPE_POISON ? TYPE_POISON : v2_type(&c->graph, (V2Type){
          .kind = TYPE_COLLECTION, .literal = "IterableIterator", .members = item, .count = 1});
    }
  }
  if (c->graph.types[base].kind == TYPE_ARRAY && eq(name, "at") && argc == 1 &&
      widen(c, arg) == TYPE_NUMBER && lib_member(c, "Array", name))
    return pair(c, c->graph.types[base].base, TYPE_UNDEFINED);
  if (c->graph.types[base].kind == TYPE_ARRAY && eq(name, "slice") &&
      (!argc || widen(c, arg) == TYPE_NUMBER) && (argc < 2 || widen(c, second) == TYPE_NUMBER))
    return array_of(c, c->graph.types[base].base);
  if (c->graph.types[base].kind == TYPE_ARRAY && !c->graph.types[base].readonly &&
      (eq(name, "pop") || eq(name, "shift")) && !argc && lib_member(c, "Array", name))
    return pair(c, c->graph.types[base].base, TYPE_UNDEFINED);
  V2Type tuple = c->graph.types[base];
  if (tuple.trailing_rest && !tuple.readonly && tuple.aliasCount == 2 && eq(name, "push") && argc == 1 &&
      lib_member(c, "Array", name)) {
    V2Type tail = c->graph.types[tuple.aliasTypeArguments[1]];
    if (tail.kind == TYPE_ARRAY && tail.base == tuple.aliasTypeArguments[0])
      return check_type(c, child(c, i, 1), arg, tail.base, true) == TYPE_POISON ? TYPE_POISON : TYPE_NUMBER;
  }
  if (c->graph.types[base].array_interface && eq(name, "push") && argc == 1 && lib_member(c, "Array", name))
    return check_type(c, child(c, i, 1), arg, c->graph.types[base].number_index, true) == TYPE_POISON ? TYPE_POISON : TYPE_NUMBER;
  if (c->graph.types[base].kind == TYPE_ARRAY && !c->graph.types[base].readonly &&
      eq(name, "push") && argc == 1 && lib_member(c, "Array", name))
    return check_type(c, child(c, i, 1), arg, c->graph.types[base].base, true) == TYPE_POISON ? TYPE_POISON : TYPE_NUMBER;
  if (c->graph.types[base].kind == TYPE_ARRAY && c->graph.types[base].readonly &&
      lib_member(c, "Array", name) && !lib_member(c, "ReadonlyArray", name)) {
    const char *owner = display(c, base);
    return owner ? diagnostic(c, child(c, target, 1), 2339, format(c->graph.arena,
        "Property '%s' does not exist on type '%s'.", name, owner)) : TYPE_POISON;
  }
  if (c->graph.types[base].kind == TYPE_APPLICATION && instance_member(c, base, name))
    return call(c, i);
  if ((c->graph.types[base].kind == TYPE_RECORD || c->graph.types[base].kind == TYPE_CLASS) && member(c->graph.types[base], name))
    return call(c, i);
  if (!argc && eq(name, "toString") && (base == TYPE_STRING || base == TYPE_NUMBER))
    return TYPE_STRING;
  if (base == TYPE_REGEXP && argc == 1 && (eq(name, "exec") || eq(name, "test")) &&
      check_type(c, child(c, i, 1), arg, TYPE_STRING, true) != TYPE_POISON)
    return eq(name, "test") ? TYPE_BOOLEAN : pair(c, TYPE_MATCH, TYPE_NULL);
  if (base == TYPE_REGEXP && !argc && eq(name, "toString"))
    return TYPE_STRING;
  if (base == TYPE_DATE && !argc) {
    if (eq(name, "valueOf") || eq(name, "getUTCFullYear") || eq(name, "getTime"))
      return TYPE_NUMBER;
    if (eq(name, "toUTCString") || eq(name, "toISOString") || (eq(name, "toJSON") && lib_member(c, "Date", name)))
      return TYPE_STRING;
  }
  if (base == TYPE_STRING && eq(name, "replace") && argc == 2 && lib_member(c, "String", name) &&
      (arg == TYPE_REGEXP || widen(c, arg) == TYPE_STRING) && c->graph.types[second].kind == TYPE_FUNCTION) {
    Signature *callback = c->graph.types[second].signature;
    if (!callback->generic && !callback->overload && !callback->rest && callback->count == 1 &&
        v2_relate(&c->graph, TYPE_STRING, callback->parameters[0]) == REL_TRUE &&
        v2_relate(&c->graph, callback->result, TYPE_STRING) == REL_TRUE)
      return TYPE_STRING;
  }
  if (base == TYPE_STRING && eq(name, "replace") && argc == 2 &&
      (arg == TYPE_REGEXP || widen(c, arg) == TYPE_STRING) && widen(c, second) == TYPE_STRING)
    return TYPE_STRING;
  if (v2_relate(&c->graph, base, TYPE_STRING) == REL_TRUE && eq(name, "split") && argc == 1 && (widen(c, arg) == TYPE_STRING || arg == TYPE_REGEXP) &&
      lib_member(c, "String", name))
    return array_of(c, TYPE_STRING);
  if (bound(c, base) == TYPE_STRING && (eq(name, "includes") || eq(name, "startsWith") || eq(name, "endsWith")) && argc == 1 && widen(c, bound(c, arg)) == TYPE_STRING &&
      lib_member(c, "String", name))
    return TYPE_BOOLEAN;
  if ((argc == 1 || argc == 2) && (eq(name, "padStart") || eq(name, "padEnd")) &&
      bound(c, base) == TYPE_STRING && widen(c, arg) == TYPE_NUMBER &&
      (argc == 1 || widen(c, second) == TYPE_STRING) && lib_member(c, "String", name))
    return TYPE_STRING;
  if (v2_relate(&c->graph, bound(c, base), TYPE_STRING) != REL_TRUE || (argc == 2 && v2_relate(&c->graph, second, TYPE_NUMBER) != REL_TRUE))
    return TYPE_POISON;
  if (argc == 1 && eq(name, "localeCompare") && widen(c, arg) == TYPE_STRING && lib_member(c, "String", name))
    return TYPE_NUMBER;
  if (argc == 1 && eq(name, "normalize") &&
      v2_relate(&c->graph, arg, pair(c, TYPE_STRING, TYPE_UNDEFINED)) == REL_TRUE && lib_member(c, "String", name))
    return TYPE_STRING;
  if (argc == 1 && (eq(name, "charAt") || eq(name, "repeat")) && widen(c, arg) == TYPE_NUMBER && lib_member(c, "String", name))
    return TYPE_STRING;
  if (argc && eq(name, "substring") && widen(c, arg) == TYPE_NUMBER && lib_member(c, "String", name))
    return TYPE_STRING;
  if (argc == 1 && eq(name, "match") && v2_relate(&c->graph, bound(c, arg), pair(c, TYPE_STRING, TYPE_REGEXP)) == REL_TRUE && lib_member(c, "String", name))
    return pair(c, array_of(c, TYPE_STRING), TYPE_NULL);
  if (!argc && (eq(name, "trimStart") || eq(name, "trimEnd")) && lib_member(c, "String", name))
    return TYPE_STRING;
  if (!argc && (eq(name, "toLowerCase") || eq(name, "toUpperCase") || eq(name, "trim")))
    return TYPE_STRING;
  if (argc && (eq(name, "indexOf") || eq(name, "lastIndexOf")) && widen(c, arg) == TYPE_STRING)
    return TYPE_NUMBER;
  if (argc == 1 && eq(name, "codePointAt") && widen(c, arg) == TYPE_NUMBER && lib_member(c, "String", name))
    return pair(c, TYPE_NUMBER, TYPE_UNDEFINED);
  if (argc == 1 && eq(name, "charCodeAt") && widen(c, arg) == TYPE_NUMBER)
    return TYPE_NUMBER;
  if (argc && eq(name, "slice") && v2_relate(&c->graph, arg, TYPE_NUMBER) == REL_TRUE)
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
    if (type == TYPE_POISON || type == TYPE_VOID || type == TYPE_ERROR || type == TYPE_SYMBOL)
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

static TypeId expand_union_members(Checker *c, TypeId base, bool project) {
  if (c->graph.types[base].kind == TYPE_UNION) {
    V2Type choices = c->graph.types[base];
    TypeId *parts = NULL;
    for (uint32_t j = 0; j < choices.count; j++) {
      TypeId arm = choices.display[j];
      V2Type t = c->graph.types[arm];
      bool alias = t.kind == TYPE_DEFERRED && t.parameter && c->graph.types[c->graph.types[t.parameter].base].kind == TYPE_UNION;
      if (!alias && (!project || t.kind != TYPE_INDEXED))
        continue;
      if (!parts) {
        parts = alloc_zero(c->graph.arena, choices.count * sizeof *parts);
        memcpy(parts, choices.display, choices.count * sizeof *parts);
      }
      parts[j] = alias ? expand_alias(c, arm) : indexed_bound(c, t);
    }
    if (parts)
      base = v2_union(&c->graph, parts, choices.count);
  }
  return base;
}

static TypeId access(Checker *c, uint32_t i) {
  uint32_t n = node(c, i).child_count;
  if ((n != 2 && n != 3) || (node(c, child(c, i, n - 1)).kind != KIdentifier &&
      node(c, child(c, i, n - 1)).kind != KPrivateIdentifier) ||
      (n == 3 && node(c, child(c, i, 1)).kind != KQuestionDotToken))
    return TYPE_POISON;
  Binding *narrowed = find(c->values, text(c, i));
  if (narrowed)
    return narrowed->type;
  const char *name = text(c, child(c, i, n - 1));
  if (n == 2 && builtin(c, child(c, i, 0), "Object") && eq(name, "keys") && lib_member(c, "ObjectConstructor", name))
    return library_function(c, array_of(c, TYPE_STRING), 1, (TypeId[]){TYPE_OBJECT});
  if (n == 2 && builtin(c, child(c, i, 0), "Math") &&
      (eq(name, "round") || eq(name, "floor") || eq(name, "ceil")) && lib_member(c, "Math", name))
    return library_function(c, TYPE_NUMBER, 1, (TypeId[]){TYPE_NUMBER});
  if (n == 2 && builtin(c, child(c, i, 0), "URL") && eq(name, "canParse") && global(c, "URL", SYM_TYPE))
    return library_function(c, TYPE_BOOLEAN, 1, (TypeId[]){TYPE_STRING});
  if (n == 2 && builtin(c, child(c, i, 0), "Number") &&
      (eq(name, "NaN") || eq(name, "NEGATIVE_INFINITY") || eq(name, "POSITIVE_INFINITY")) && lib_member(c, "NumberConstructor", name))
    return TYPE_NUMBER;
  if (n == 2 && builtin(c, child(c, i, 0), "Iterator") && eq(name, "prototype") &&
      lib_member(c, "IteratorConstructor", "from"))
    return iterator_object(c, TYPE_UNKNOWN);
  if (n == 2 && builtin(c, child(c, i, 0), "Function") && eq(name, "prototype") && lib_member(c, "FunctionConstructor", name))
    return TYPE_OBJECT;
  if (n == 2 && builtin(c, child(c, i, 0), "Number") &&
      (eq(name, "isInteger") || eq(name, "isSafeInteger") || eq(name, "isFinite") || eq(name, "isNaN")) && lib_member(c, "NumberConstructor", name))
    return library_function(c, TYPE_BOOLEAN, 1, (TypeId[]){TYPE_UNKNOWN});
  if (n == 2 && eq(name, "fromBase64") && builtin(c, child(c, i, 0), "Uint8Array") &&
      !lib_member(c, "Uint8ArrayConstructor", name) && suppressed_line(c, i))
    return diagnostic(c, child(c, i, 1), 2339, "Property 'fromBase64' does not exist on type 'Uint8ArrayConstructor'.");
  if (n == 2 && (eq(name, "prototype") || eq(name, "BYTES_PER_ELEMENT"))) {
    uint32_t target = child(c, i, 0);
    const char *array = text(c, target);
    if (numeric_array(array) && builtin(c, target, array) &&
        lib_member(c, format(c->graph.arena, "%sConstructor", array), name))
      return eq(name, "prototype") ? library_type(c, array) : TYPE_NUMBER;
  }
  if (n == 2 && builtin(c, child(c, i, 0), "Object") && eq(name, "prototype"))
    return TYPE_OBJECT;
  if (n == 2 && builtin(c, child(c, i, 0), "Symbol") && lib_member(c, "SymbolConstructor", name) &&
      (eq(name, "iterator") || eq(name, "toStringTag")))
    return TYPE_SYMBOL;
  TypeId receiver = synth_expr(c, child(c, i, 0));
  TypeId base = widen(c, c->jsx_factory ? resolve_context(c, receiver) : expand_alias(c, receiver));
  bool optional = n == 3;
  if (base != TYPE_POISON && c->graph.types[base].kind == TYPE_LIB && eq(c->graph.types[base].literal, "typeof globalThis")) {
    if (eq(name, "DOMException"))
      return dom_exception_constructor(c);
    if (!global(c, name, SYM_VALUE) && suppressed_line(c, i))
      return TYPE_ANY;
  }
  if (c->graph.types[bound(c, base)].kind == TYPE_DEFERRED && c->graph.types[bound(c, base)].parameter) {
    TypeId projected = projection_domain(c, base, string_type(c, TYPE_LITERAL, name), 0);
    if (projected != TYPE_POISON)
      return projected;
  }
  if (c->graph.types[base].intersection) {
    V2Type t = c->graph.types[base];
    TypeId property_type = 0;
    for (uint32_t k = 0; k < t.aliasCount; k++) {
      TypeId part = t.aliasTypeArguments[k];
      TypeId projected = projection_domain(c, part, string_type(c, TYPE_LITERAL, name), 0);
      if (projected == TYPE_POISON)
        continue;
      if (property_type && !accepts_argument(c, property_type, projected, 0)) {
        if (!accepts_argument(c, projected, property_type, 0))
          return TYPE_POISON;
        property_type = projected;
      } else if (!property_type)
        property_type = projected;
    }
    if (property_type)
      return property_type;
  }
  if (c->graph.types[base].kind == TYPE_PARAMETER && suppressed_line(c, i) && !lib_member(c, "Object", name)) {
    V2Type options = c->graph.types[bound(c, base)];
    bool missing = options.kind == TYPE_UNION && options.count;
    for (uint32_t j = 0; missing && j < options.count; j++) {
      V2Type arm = c->graph.types[options.members[j]];
      V2Type owner = arm.kind == TYPE_APPLICATION ? c->graph.types[arm.base] : arm;
      missing = owner.kind == TYPE_RECORD && !owner.incomplete && !owner.base && !owner.signature &&
          !member(owner, name);
    }
    if (missing) {
      diagnostic(c, child(c, i, n - 1), 2339, "Property does not exist on the constrained type.");
      return TYPE_ANY;
    }
  }
  if (base == TYPE_ANY)
    return TYPE_ANY;
  if (c->graph.types[base].kind == TYPE_ARRAY && c->graph.types[base].base == TYPE_ANY &&
      !lib_member(c, "Array", name) && !lib_member(c, "Object", name) && suppressed_line(c, i))
    return diagnostic(c, child(c, i, 1), 2339, format(c->graph.arena, "Property '%s' does not exist on type 'any[]'.", name));
  if (base == TYPE_UNKNOWN && eq(name, "constructor") && node(c, child(c, i, 0)).kind == KIdentifier) {
    Binding *value = find(c->values, text(c, child(c, i, 0)));
    if (value && value->non_nullish)
      return library_type(c, "Function");
  }
  if ((base == TYPE_OBJECT || (base == c->self && c->self)) && eq(name, "constructor") && !member(c->graph.types[base], name))
    return library_type(c, "Function");
  if (base == TYPE_REGEXP && lib_member(c, "RegExp", name)) {
    if (eq(name, "source") || eq(name, "flags"))
      return TYPE_STRING;
    if (eq(name, "lastIndex"))
      return TYPE_NUMBER;
  }
  if (base == TYPE_OBJECT && eq(name, "hasOwnProperty") && lib_member(c, "Object", name))
    return library_function(c, TYPE_BOOLEAN, 1, (TypeId[]){keys(c)});
  if (c->graph.types[base].kind == TYPE_FUNCTION && c->graph.types[base].properties) {
    Property *field = member(c->graph.types[base], name);
    if (field && !field->owner)
      return field->type;
  }
  if (c->graph.types[base].kind == TYPE_PARAMETER && c->graph.types[bound(c, base)].kind == TYPE_APPLICATION) {
    Property *p = instance_member(c, bound(c, base), name);
    if (p && !p->owner)
      return p->optional ? pair(c, p->type, TYPE_UNDEFINED) : p->type;
  }
  if (c->graph.types[base].kind == TYPE_PARAMETER && c->graph.types[bound(c, base)].kind == TYPE_RECORD) {
    Property *p = member(c->graph.types[bound(c, base)], name);
    if (p && !p->owner && !p->optional)
      return p->type;
  }
  if (eq(name, "name") && c->graph.types[bound(c, base)].kind == TYPE_CLASS && lib_member(c, "Function", name))
    return TYPE_STRING;
  if (eq(name, "length") && c->graph.types[base].array_interface)
    return TYPE_NUMBER;
  if (eq(name, "length") && c->graph.types[bound(c, base)].kind == TYPE_FUNCTION && lib_member(c, "Function", name))
    return TYPE_NUMBER;
  if (eq(name, "prototype") && c->graph.types[base].kind == TYPE_PARAMETER &&
      c->graph.types[bound(c, base)].kind == TYPE_FUNCTION && lib_member(c, "Function", name))
    return TYPE_ANY;
  if (eq(name, "prototype") && c->graph.types[base].signature &&
      (c->graph.types[base].kind == TYPE_FUNCTION || c->graph.types[base].kind == TYPE_CLASS))
    return c->graph.types[base].kind == TYPE_FUNCTION ? TYPE_ANY : c->graph.types[base].signature->result;
  if (c->graph.types[base].kind == TYPE_COLLECTION && eq(c->graph.types[base].literal, "Iterator") &&
      eq(name, "return") && lib_member(c, "Iterator", name)) {
    V2Type iterator = c->graph.types[base];
    TypeId result = v2_type(&c->graph, (V2Type){.kind = TYPE_COLLECTION, .literal = "IteratorResult",
        .members = iterator.members, .count = 2});
    TypeId fn = library_function(c, result, 1, &iterator.members[1]);
    if (fn == TYPE_POISON)
      return TYPE_POISON;
    c->graph.types[fn].signature->required = 0;
    return pair(c, fn, TYPE_UNDEFINED);
  }
  if (c->graph.types[base].kind == TYPE_COLLECTION && eq(c->graph.types[base].literal, "IteratorResult")) {
    V2Type iter = c->graph.types[base];
    if (eq(name, "value"))
      return pair(c, iter.members[0], iter.members[1]);
    if (eq(name, "done"))
      return pair(c, TYPE_BOOLEAN, TYPE_UNDEFINED);
  }
  if (base == TYPE_SYMBOL && eq(name, "description") && lib_member(c, "Symbol", name))
    return pair(c, TYPE_STRING, TYPE_UNDEFINED);
  if (base == TYPE_EXCEPTION && eq(name, "cause") && lib_member(c, "Error", name))
    return TYPE_UNKNOWN;
  if (base == TYPE_EXCEPTION && eq(name, "constructor") && lib_member(c, "Object", name))
    return library_type(c, "Function");
  if (base == TYPE_EXCEPTION && (eq(name, "message") || eq(name, "name")) && lib_member(c, "Error", name))
    return TYPE_STRING;
  if (base == TYPE_EXCEPTION && eq(name, "stack") && lib_member(c, "Error", name))
    return pair(c, TYPE_STRING, TYPE_UNDEFINED);
  if (c->graph.types[base].kind == TYPE_APPLICATION) {
    Property *p = instance_member(c, base, name);
    V2Type owner = c->graph.types[c->graph.types[base].base];
    if (!p && owner.kind == TYPE_RECORD && !owner.incomplete && !owner.base && !owner.signature &&
        !member(owner, name) && !lib_member(c, "Object", name) && suppressed_line(c, i)) {
      diagnostic(c, child(c, i, n - 1), 2339, format(c->graph.arena, "Property '%s' does not exist on this type.", name));
      return TYPE_ANY;
    }
    return p && (!p->owner || p->owner == c->self) ? p->type : TYPE_POISON;
  }
  if (optional) {
    TypeId present = without(c, without(c, base, TYPE_UNDEFINED), TYPE_NULL);
    if (present == TYPE_STRING && eq(name, "startsWith") && lib_member(c, "String", name))
      return library_function(c, TYPE_BOOLEAN, 1, (TypeId[]){TYPE_STRING});
    V2Type t = c->graph.types[present];
    if (t.kind == TYPE_APPLICATION) {
      Property *p = instance_member(c, present, name);
      return p && (!p->owner || p->owner == c->self) ? pair(c, p->type, TYPE_UNDEFINED) : TYPE_POISON;
    }
    if (t.kind == TYPE_LIB && eq(t.literal, "AbortSignal") && eq(name, "aborted") && lib_member(c, t.literal, name))
      return base == present ? TYPE_BOOLEAN : pair(c, TYPE_BOOLEAN, TYPE_UNDEFINED);
    if (t.kind == TYPE_LIB && binary_view(t.literal) && (eq(name, "byteLength") || eq(name, "length")) &&
        lib_member(c, t.literal, name))
      return base == present ? TYPE_NUMBER : pair(c, TYPE_NUMBER, TYPE_UNDEFINED);
    base = present;
  }
  if (!optional && (eq(name, "readable") || eq(name, "writable"))) {
    V2Type stream = c->graph.types[base];
    for (uint32_t k = 0; k < (stream.kind == TYPE_UNION ? stream.count : 1); k++) {
      V2Type part = stream.kind == TYPE_UNION ? c->graph.types[stream.members[k]] : stream;
      if (part.kind != TYPE_LIB || (!eq(part.literal, "CompressionStream") && !eq(part.literal, "DecompressionStream")) ||
          !lib_member(c, part.literal, name))
        break;
      if (stream.kind != TYPE_UNION || k + 1 == stream.count)
        return library_type(c, eq(name, "readable") ? "ReadableStream" : "WritableStream");
    }
  }
  if (c->graph.types[base].kind == TYPE_COLLECTION && eq(name, "size") &&
      lib_member(c, c->graph.types[base].literal, name))
    return optional ? pair(c, TYPE_NUMBER, TYPE_UNDEFINED) : TYPE_NUMBER;
  if (optional && c->graph.types[base].kind == TYPE_LIB && eq(c->graph.types[base].literal, "Function") &&
      eq(name, "name") && lib_member(c, "Function", "name"))
    return TYPE_STRING;
  if (c->graph.types[base].kind == TYPE_LIB && (!optional || eq(c->graph.types[base].literal, "PropertyDescriptor"))) {
    const char *owner = c->graph.types[base].literal;
    if (eq(owner, "Uint8Array") && eq(name, "toBase64") && !lib_member(c, owner, name) && suppressed_line(c, i))
      return diagnostic(c, child(c, i, 1), 2339, "Property 'toBase64' does not exist on type 'Uint8Array'.");
    if (eq(owner, "AggregateError")) {
      if (eq(name, "errors") && lib_member(c, owner, name))
        return array_of(c, TYPE_ANY);
      if (eq(name, "message") && lib_member(c, "Error", name))
        return TYPE_STRING;
      if (eq(name, "cause") && lib_member(c, "Error", name))
        return TYPE_UNKNOWN;
    }
    if (eq(owner, "DataView") && lib_member(c, owner, name) && (eq(name, "byteLength") || eq(name, "byteOffset")))
      return TYPE_NUMBER;
    if (eq(owner, "File") && lib_member(c, owner, name) && (eq(name, "name") || eq(name, "lastModified")))
      return eq(name, "name") ? TYPE_STRING : TYPE_NUMBER;
    if ((eq(owner, "File") || eq(owner, "Blob")) && eq(name, "type") && lib_member(c, "Blob", name))
      return TYPE_STRING;
    if ((numeric_array(owner) || eq(owner, "DataView")) && eq(name, "buffer") && lib_member(c, owner, name))
      return library_type(c, "ArrayBuffer");
    if (eq(owner, "Navigator") && eq(name, "userAgent") && lib_member(c, "NavigatorID", name))
      return TYPE_STRING;
    if (eq(name, "nextSibling") && lib_member(c, "Node", name) &&
        v2_relate(&c->graph, base, dom_element(c, "Node", 0)) == REL_TRUE)
      return pair(c, dom_element(c, "Node", 0), TYPE_NULL);
    if (eq(name, "shadowRoot") && lib_member(c, "Element", name) &&
        v2_relate(&c->graph, base, dom_element(c, "Element", 0)) == REL_TRUE)
      return pair(c, dom_element(c, "ShadowRoot", 0), TYPE_NULL);
    if (eq(name, "style") && lib_member(c, "ElementCSSInlineStyle", name)) {
      for (TypeId t = base; t && c->graph.types[t].kind == TYPE_LIB; t = c->graph.types[t].base)
        if (eq(c->graph.types[t].literal, "HTMLElement") || eq(c->graph.types[t].literal, "SVGElement"))
          return library_type(c, "CSSStyleDeclaration");
    }
    if (c->graph.types[base].base || eq(owner, "CSSStyleDeclaration")) {
      for (TypeId t = base; t && c->graph.types[t].kind == TYPE_LIB; t = c->graph.types[t].base) {
        uint32_t file;
        uint32_t id = lib_annotation(c, c->graph.types[t].literal, name, KPropertySignature, &file);
        if (id == V2_NONE && eq(owner, "CSSStyleDeclaration"))
          id = lib_annotation(c, "CSSStyleProperties", name, KPropertySignature, &file);
        if (id == V2_NONE)
          continue;
        switch (c->lib->nodes[id].kind) {
        case KTypeReference: {
          const char *ref = lib_reference(c, file, id);
          if (!ref || !global(c, ref, SYM_TYPE))
            return TYPE_POISON;
          return library_type(c, ref);
        }
        case KStringKeyword: return TYPE_STRING;
        case KBooleanKeyword: return TYPE_BOOLEAN;
        case KNumberKeyword: return TYPE_NUMBER;
        default: return TYPE_POISON;
        }
      }
    }
    if (!lib_member(c, owner, name))
      return TYPE_POISON;
    if (eq(owner, "Function") && eq(name, "name"))
      return TYPE_STRING;
    if (eq(owner, "PropertyDescriptor")) {
      if (eq(name, "value"))
        return TYPE_ANY;
      if (eq(name, "get") || eq(name, "set"))
        return pair(c, library_type(c, "Function"), TYPE_UNDEFINED);
      return pair(c, TYPE_BOOLEAN, TYPE_UNDEFINED);
    }
    if ((eq(owner, "ObjectConstructor") && eq(name, "getPrototypeOf")) ||
        (eq(owner, "ArrayConstructor") && eq(name, "isArray"))) {
      Signature *sig = NEW(c->graph.arena, Signature);
      sig->ambient = true;
      sig->count = sig->required = 1;
      sig->parameters = NEW(c->graph.arena, TypeId);
      sig->parameters[0] = TYPE_ANY;
      sig->result = eq(name, "isArray") ? TYPE_BOOLEAN : TYPE_ANY;
      return v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = sig});
    }
    if (eq(owner, "AbortController") && eq(name, "signal"))
      return library_type(c, "AbortSignal");
    if (eq(owner, "Response") && eq(name, "status"))
      return TYPE_NUMBER;
    if (eq(owner, "AbortSignal") && eq(name, "aborted"))
      return TYPE_BOOLEAN;
    if (eq(owner, "URL") && eq(name, "href"))
      return TYPE_STRING;
    if (eq(owner, "Crypto") && eq(name, "subtle"))
      return library_type(c, "SubtleCrypto");
    if (eq(owner, "CryptoKey") && eq(name, "algorithm"))
      return library_type(c, "KeyAlgorithm");
    if (eq(owner, "KeyAlgorithm") && eq(name, "name"))
      return TYPE_STRING;
    if (eq(owner, "CryptoKey") && eq(name, "usages"))
      return array_of(c, library_type(c, "KeyUsage"));
    if (eq(owner, "CryptoKey") && eq(name, "type"))
      return library_type(c, "KeyType");
    if (eq(owner, "CryptoKey") && eq(name, "extractable"))
      return TYPE_BOOLEAN;
    if (eq(owner, "IArguments") && eq(name, "length"))
      return TYPE_NUMBER;
    if (binary_view(owner) && (eq(name, "length") || eq(name, "byteLength") || eq(name, "byteOffset")))
      return TYPE_NUMBER;
    if (codec(owner) && eq(name, "encoding"))
      return TYPE_STRING;
    return TYPE_POISON;
  }
  if (eq(name, "length") && c->graph.types[base].kind == TYPE_DEFERRED &&
      c->graph.types[c->graph.types[base].base].kind == TYPE_ARRAY)
    return TYPE_NUMBER;
  if (!optional && eq(name, "length") && typed_array_member(c, base, name))
    return TYPE_NUMBER;
  if (c->graph.types[base].kind == TYPE_TUPLE && eq(name, "length")) {
    V2Type tuple = c->graph.types[base];
    TypeId sizes = TYPE_NEVER;
    for (uint32_t k = 0; k <= tuple.optional_count; k++) {
      TypeId size = v2_type(&c->graph, (V2Type){.kind = TYPE_LITERAL, .base = TYPE_NUMBER,
          .literal = format(c->graph.arena, "%u", tuple.count - k)});
      sizes = pair(c, sizes, size);
    }
    return sizes;
  }
  if ((base == TYPE_STRINGS || bound(c, base) == TYPE_STRING || c->graph.types[bound(c, base)].kind == TYPE_ARRAY) && eq(name, "length"))
    return TYPE_NUMBER;
  if (!optional && c->graph.types[base].kind == TYPE_PARAMETER &&
      c->graph.types[bound(c, base)].kind == TYPE_UNION) {
    TypeId key = string_type(c, TYPE_LITERAL, name);
    TypeId domain = projection_domain(c, base, key, 0);
    if (domain != TYPE_POISON)
      return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = base, .parameter = key, .default_type = domain});
  }
  if (c->graph.types[base].kind == TYPE_INDEXED && !optional) {
    TypeId projected = indexed_bound(c, c->graph.types[base]);
    if (projected != TYPE_POISON && projected != base)
      base = projected;
  }
  base = expand_union_members(c, base, true);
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
      Property *p = instance_member(c, part, name);
      if (p && p->owner)
        return TYPE_POISON;
      if (!p && suppressed_line(c, i) && c->graph.types[part].kind == TYPE_APPLICATION &&
          !lib_member(c, "Object", name)) {
        V2Type owner = c->graph.types[c->graph.types[part].base];
        if (!owner.incomplete && !owner.base && !member(owner, name)) {
          diagnostic(c, child(c, i, n - 1), 2339, "Property does not exist on every union member.");
          return TYPE_ANY;
        }
      }
      if (!p && c->graph.types[part].kind == TYPE_APPLICATION && display(c, base) && display(c, part) &&
          !member(c->graph.types[c->graph.types[part].base], name))
        return diagnostic(c, child(c, i, n - 1), 2339, format(c->graph.arena,
            "Property '%s' does not exist on type '%s'.\n  Property '%s' does not exist on type '%s'.",
            name, display(c, base), name, display(c, part)));
      if (!p && c->graph.types[part].trailing_rest && eq(name, "length"))
        parts[count++] = TYPE_NUMBER;
      else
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
  if (t.kind == TYPE_RECORD && t.base && !lib_member(c, "Object", name))
    return optional ? pair(c, t.base, TYPE_UNDEFINED) : t.base;
  if (t.kind == TYPE_RECORD && !t.base && !t.signature && !optional && !lib_member(c, "Object", name)) {
    const char *owner = display(c, base);
    if (owner)
      return diagnostic(c, child(c, i, 1), 2339, format(c->graph.arena, "Property '%s' does not exist on type '%s'.", name, owner));
  }
  return property(c, base, name);
}


static TypeId typed_arrow(Checker *c, uint32_t i, bool header) {
  uint32_t n = node(c, i).child_count, j = 0;
  bool arrow = node(c, i).kind == KArrowFunction;
  bool async = n && node(c, child(c, i, 0)).kind == KAsyncKeyword;
  j += async;
  uint32_t end = arrow ? 2 : 1;
  if (n < end || (arrow && node(c, child(c, i, n - 2)).kind != KEqualsGreaterThanToken))
    return TYPE_POISON;
  Checker local = *c;
  local.scope = local.values;
  if (!arrow) {
    local.self = 0;
    uint32_t cast = node(c, i).parent;
    if (cast != V2_NONE && node(c, cast).kind == KAsExpression && node(c, cast).parent != V2_NONE &&
        node(c, node(c, cast).parent).kind == KVariableDeclaration && node(c, child(c, cast, 1)).kind == KIntersectionType) {
      uint32_t id = child(c, node(c, cast).parent, 0);
      TypeId target = annotation(&local, child(c, cast, 1));
      if (node(c, id).kind == KIdentifier && local.graph.types[target].signature) {
        push(&local, &local.values, text(c, id), target, false);
        local.self = local.graph.types[target].signature->this_type;
      }
    }
    if (j < n - end && node(c, child(c, i, j)).kind == KIdentifier)
      j++;
  }
  Signature *sig = NEW(c->graph.arena, Signature);
  sig->implementation = true;
  sig->parameters = alloc_zero(c->graph.arena, n * sizeof *sig->parameters);
  sig->type_params = alloc_zero(c->graph.arena, n * sizeof *sig->type_params);
  while (j < n - end && node(c, child(c, i, j)).kind == KTypeParameter) {
    local.open++;
    TypeId t = type_parameter(&local, child(c, i, j++));
    local.open--;
    if (t == TYPE_POISON)
      return TYPE_POISON;
    sig->type_params[sig->type_count++] = t;
  }
  sig->parameter = sig->type_params[0];
  sig->constraint = local.graph.types[sig->parameter].base;
  while (j < n - end && node(c, child(c, i, j)).kind == KParameter) {
    uint32_t param = child(c, i, j++);
    V2AstNode p = node(c, param);
    if (p.child_count != 2 && p.child_count != 3)
      return TYPE_POISON;
    bool rest = node(c, child(c, param, 0)).kind == KDotDotDotToken;
    uint32_t key = child(c, param, rest);
    if (node(c, key).kind != KIdentifier || (rest && p.child_count != 3))
      return TYPE_POISON;
    bool optional = node(c, child(c, param, 1)).kind == KQuestionToken;
    uint32_t syntax = child(c, param, rest || optional ? 2 : 1);
    bool inferred = node(c, syntax).kind == KCallExpression || node(c, syntax).kind == KIdentifier ||
        node(c, syntax).kind == KStringLiteral || node(c, syntax).kind == KNumericLiteral;
    TypeId t = inferred ? widen(&local, synth_expr(&local, syntax)) : annotation(&local, syntax);
    if (t == TYPE_POISON)
      return TYPE_POISON;
    if (!arrow && !sig->count && eq(text(c, key), "this")) {
      local.self = t;
      continue;
    }
    if (rest) {
      if (local.graph.types[bound(&local, t)].kind != TYPE_ARRAY && t != TYPE_ANY)
        return TYPE_POISON;
      sig->rest = true;
    } else if (optional) {
      t = pair(&local, t, TYPE_UNDEFINED);
    } else if (p.child_count == 3) {
      uint32_t init = child(c, param, 2);
      if (!header && check_expr(&local, init, t, init) == TYPE_POISON)
        return TYPE_POISON;
    } else if (!inferred && sig->required++ != sig->count)
      return TYPE_POISON;
    sig->parameters[sig->count++] = !rest && (p.child_count == 3 || inferred) ? pair(&local, t, TYPE_UNDEFINED) : t;
    push(&local, &local.values, text(c, key), t, true);
    track(&local, local.values, key, PARAMETER);
  }
  if (j + end + 1 == n) {
    uint32_t ret = child(c, i, j);
    if (node(c, ret).kind == KTypePredicate && node(c, ret).child_count == 2 && sig->count &&
        eq(text(c, child(c, ret, 0)), text(c, child(c, child(c, i, sig->type_count), 0)))) {
      sig->predicate = annotation(&local, child(c, ret, 1));
      sig->first_name = text(c, child(c, ret, 0));
      if (sig->predicate == TYPE_POISON)
        return TYPE_POISON;
      sig->result = TYPE_BOOLEAN;
    } else
      sig->result = annotation(&local, ret);
  } else if (j + end != n)
    return TYPE_POISON;
  if (sig->result == TYPE_POISON)
    return TYPE_POISON;
  sig->async = async;
  if (async && sig->result && local.graph.types[sig->result].kind != TYPE_PROMISE)
    return TYPE_POISON;
  if (header && !sig->result && node(c, child(c, i, n - 1)).kind == KBlock &&
      !returns_value(c, child(c, i, n - 1)))
    sig->result = TYPE_VOID;
  if (!header) {
    /* Recursive calls need a signature before checking the body. */
    uint32_t parent = node(c, i).parent;
    uint32_t name = !arrow && async < n - end && node(c, child(c, i, async)).kind == KIdentifier ? child(c, i, async) :
        arrow && parent != V2_NONE && node(c, parent).kind == KVariableDeclaration &&
        node(c, parent).child_count == 2 ? child(c, parent, 0) : V2_NONE;
    if (name != V2_NONE && node(c, name).kind == KIdentifier && node(c, child(c, i, n - 1)).kind == KBlock) {
      Signature *forward = NEW(c->graph.arena, Signature);
      *forward = *sig;
      if (!forward->result && !returns_value(c, child(c, i, n - 1)))
        forward->result = TYPE_VOID;
      if (!forward->result && !arrow && sig->count) {
        uint32_t block = child(c, i, n - 1);
        uint32_t last = node(c, block).child_count ? child(c, block, node(c, block).child_count - 1) : block;
        if (node(c, last).kind == KReturnStatement && node(c, last).child_count == 1 &&
            node(c, child(c, last, 0)).kind == KIdentifier) {
          Binding *returned = find(local.values, text(c, child(c, last, 0)));
          if (returned)
            forward->result = returned->type;
        }
      }
      if (forward->result) {
        TypeId fn = v2_type(&local.graph, (V2Type){.kind = TYPE_FUNCTION, .signature = forward});
        push(&local, &local.values, text(c, name), fn, false);
      }
    }
    local.expected = async && sig->result ? awaited(&local, sig->result) : sig->result;
    local.in_function = true;
    local.inferred = TYPE_NEVER;
    local.terminated = false;
    local.async = async;
    uint32_t body = child(c, i, n - 1);
    if (node(c, body).kind == KBlock) {
      if (!statement(&local, body) || (!local.terminated && sig->result && sig->result != TYPE_VOID && sig->result != TYPE_ANY))
        return TYPE_POISON;
      if (!sig->result)
        sig->result = local.terminated ? local.inferred : local.inferred == TYPE_NEVER ? TYPE_VOID :
            pair(&local, local.inferred, TYPE_UNDEFINED);
    } else if (!sig->result)
      sig->result = widen(&local, synth_expr(&local, body));
    else if (check_expr(&local, body, local.expected, body) == TYPE_POISON)
      return TYPE_POISON;
    if (sig->result == TYPE_POISON)
      return TYPE_POISON;
  }
  if (async && sig->result && local.graph.types[sig->result].kind != TYPE_PROMISE)
    sig->result = promise(&local, awaited(&local, sig->result));
  c->graph = local.graph;
  c->tail = local.tail;
  return v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = sig, .fresh = !arrow});
}

static TypeId closure(Checker *c, uint32_t i) {
  uint32_t count = node(c, i).child_count;
  bool arrow = node(c, i).kind == KArrowFunction;
  if (arrow && count == 3 && node(c, child(c, i, 0)).kind == KAsyncKeyword &&
      node(c, i).parent != V2_NONE && node(c, node(c, i).parent).kind == KVariableDeclaration)
    return typed_arrow(c, i, false);
  if (arrow && count == 3 && node(c, child(c, i, 0)).kind == KAsyncKeyword &&
      node(c, child(c, i, 1)).kind == KEqualsGreaterThanToken && node(c, child(c, i, 2)).kind == KBlock) {
    Checker local = *c;
    local.self = c->self;
    local.async = local.in_function = true;
    local.expected = c->expected ? awaited(c, c->expected) : 0;
    local.graph = c->graph;
    local.inferred = TYPE_NEVER;
    if (!statement(&local, child(c, i, 2)))
      return TYPE_POISON;
    if (!local.terminated)
      local.inferred = local.inferred == TYPE_NEVER ? TYPE_VOID : pair(&local, local.inferred, TYPE_UNDEFINED);
    c->graph = local.graph;
    c->tail = local.tail;
    Signature *sig = NEW(c->graph.arena, Signature);
    sig->implementation = sig->async = true;
    sig->result = promise(c, local.inferred);
    return sig->result == TYPE_POISON ? TYPE_POISON :
        v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = sig});
  }
  if (!arrow && count == 3 && node(c, child(c, i, 0)).kind == KIdentifier && node(c, child(c, i, 1)).kind == KParameter &&
      node(c, child(c, i, 1)).child_count == 2 && node(c, child(c, child(c, i, 1), 0)).kind == KDotDotDotToken &&
      node(c, i).parent != V2_NONE && (node(c, node(c, i).parent).kind == KAsExpression ||
       node(c, node(c, i).parent).kind == KReturnStatement)) {
    TypeId context = node(c, node(c, i).parent).kind == KReturnStatement ? c->expected :
        annotation(c, child(c, node(c, i).parent, 1));
    Signature *sig = c->graph.types[context].signature;
    if (!sig || !sig->rest || sig->count != 1 || sig->generic || sig->overload)
      return TYPE_POISON;
    Checker local = *c;
    local.in_function = true;
    local.terminated = local.async = false;
    local.expected = sig->result;
    local.inferred = TYPE_NEVER;
    uint32_t name = child(c, child(c, i, 1), 1);
    push(&local, &local.values, text(c, name), sig->parameters[0], false);
    track(&local, local.values, name, PARAMETER);
    if (!statement(&local, child(c, i, 2)) || !local.terminated)
      return TYPE_POISON;
    c->graph = local.graph;
    c->tail = local.tail;
    return context;
  }
  if (!arrow && count == 2 && node(c, child(c, i, 0)).kind == KAsteriskToken &&
      node(c, child(c, i, 1)).kind == KBlock) {
    V2Type iter = c->graph.types[c->expected];
    if (iter.kind != TYPE_COLLECTION || !eq(iter.literal, "Generator"))
      return TYPE_POISON;
    Checker local = *c;
    local.async = false;
    local.in_function = true;
    local.expected = iter.members[1];
    local.yielded = iter.members[0];
    local.inferred = TYPE_NEVER;
    local.self = 0;
    if (!statement(&local, child(c, i, 1)) || !local.terminated)
      return TYPE_POISON;
    c->graph = local.graph;
    c->tail = local.tail;
    Signature *sig = NEW(c->graph.arena, Signature);
    sig->implementation = true;
    sig->result = c->expected;
    return v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = sig});
  }
  if (count && (arrow || count > 1))
    return typed_arrow(c, i, false);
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

static const char *literal_key(Checker *c, TypeId id) {
  V2Type t = c->graph.types[id];
  if (t.kind != TYPE_LITERAL || t.base != TYPE_STRING)
    return NULL;
  if (!t.fresh)
    return t.literal;
  size_t n = strlen(t.literal);
  return n >= 2 && !strchr(t.literal, '\\') ?
      format(c->graph.arena, "%.*s", (int)n - 2, t.literal + 1) : NULL;
}

static bool function(Checker *, uint32_t, uint32_t);
static TypeId object_literal(Checker *c, uint32_t i) {
  TypeId index = 0;
  Property *props = NULL;
  if (node(c, i).child_count == 2 && node(c, child(c, i, 0)).kind == KSpreadAssignment &&
      node(c, child(c, i, 1)).kind == KSpreadAssignment) {
    TypeId left = synth_expr(c, child(c, child(c, i, 0), 0));
    TypeId right = synth_expr(c, child(c, child(c, i, 1), 0));
    if (c->graph.types[left].kind == TYPE_APPLICATION)
      left = concrete_record(c, left, 0);
    if (c->graph.types[right].kind == TYPE_APPLICATION)
      right = concrete_record(c, right, 0);
    if (left == TYPE_UNKNOWN && right == TYPE_UNKNOWN) {
      for (unsigned j = 0; j < 2; j++) {
        uint32_t source = child(c, child(c, i, j), 0);
        Binding *value = node(c, source).kind == KIdentifier ? find(c->values, text(c, source)) : NULL;
        if (!value || !value->non_nullish)
          return TYPE_POISON;
      }
      return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD});
    }
    if (left == TYPE_OBJECT && right == TYPE_OBJECT)
      return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD});
    V2Type partial = c->graph.types[without(c, right, TYPE_UNDEFINED)];
    if (partial.kind == TYPE_RECORD && partial.properties && !partial.base && !partial.signature &&
        c->graph.types[left].kind == TYPE_RECORD && !c->graph.types[left].signature) {
      bool compatible = true;
      for (Property *p = partial.properties; p; p = p->next) {
        Property *original = member(c->graph.types[left], p->name);
        if (!p->optional || !original || p->owner || original->owner ||
            without(c, p->type, TYPE_UNDEFINED) != original->type)
          compatible = false;
      }
      if (compatible)
        return left;
    }
    if (partial.literal && eq(partial.literal, "Partial") && partial.aliasCount == 1 &&
        partial.aliasTypeArguments[0] == left && c->graph.types[left].kind == TYPE_RECORD)
      return left;
    V2Type omit = c->graph.types[right];
    if (omit.literal && eq(omit.literal, "Omit") && omit.aliasCount == 2) {
      V2Type keys = c->graph.types[omit.aliasTypeArguments[1]];
      if (keys.aliasCount == 1 && keys.aliasTypeArguments[0] == left && keys.aliasSymbol < c->ast->nodes_len &&
          node(c, keys.aliasSymbol).kind == KTypeOperator) {
        TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
        args[0] = left;
        args[1] = right;
        TypeId result = deferred(c, i, args, 2);
        if (result != TYPE_POISON)
          c->graph.types[result].intersection = true;
        return result;
      }
    }
  }
  for (uint32_t j = 0; j < node(c, i).child_count; j++) {
    uint32_t p = child(c, i, j);
    if (!j && node(c, p).kind == KPropertyAssignment && node(c, p).child_count == 2 &&
        eq(text(c, child(c, p, 0)), "__proto__") && node(c, child(c, p, 1)).kind == KNullKeyword)
      continue;
    if (node(c, p).kind == KSpreadAssignment && node(c, p).child_count == 1) {
      TypeId source = synth_expr(c, child(c, p, 0));
      if ((source == TYPE_ANY || c->graph.types[source].kind == TYPE_PARAMETER) && node(c, i).child_count == 1)
        return source;
      TypeId present = without(c, without(c, source, TYPE_UNDEFINED), TYPE_NULL);
      TypeId spread_type = bound(c, present);
      if (c->graph.types[spread_type].kind == TYPE_APPLICATION)
        spread_type = concrete_record(c, spread_type, 0);
      V2Type spread = c->graph.types[spread_type];
      if (spread.kind == TYPE_DEFERRED && c->graph.types[spread.base].kind == TYPE_RECORD)
        spread = c->graph.types[spread.base];
      if (spread.kind == TYPE_RECORD && spread.base && !spread.properties && !spread.signature &&
          (!index || spread.base == index)) {
        index = spread.base;
        continue;
      }
      if (spread.kind != TYPE_RECORD || (spread.base && spread.base != TYPE_UNKNOWN) ||
          (index && index != TYPE_UNKNOWN) || spread.signature)
        return TYPE_POISON;
      index = spread.base ? spread.base : index;
      for (Property *q = spread.properties; q; q = q->next) {
        if (q->owner || (spread.literal && c->graph.types[q->type].kind == TYPE_FUNCTION))
          return TYPE_POISON;
        Property *copy = NEW(c->graph.arena, Property);
        *copy = *q;
        copy->readonly = false;
        if (source != present) {
          copy->optional = true;
          copy->type = pair(c, copy->type, TYPE_UNDEFINED);
        }
        Property *old = member((V2Type){.properties = props}, q->name);
        if (old) {
          if (copy->optional) {
            copy->type = pair(c, old->type, without(c, copy->type, TYPE_UNDEFINED));
            copy->optional = old->optional;
          }
          copy->next = old->next;
          *old = *copy;
        } else {
          copy->next = props;
          props = copy;
        }
      }
      continue;
    }
    if (node(c, p).kind == KMethodDeclaration && node(c, p).child_count >= 2) {
      uint32_t key = child(c, p, node(c, child(c, p, 0)).kind == KAsyncKeyword);
      const char *name = node(c, key).kind == KIdentifier ? text(c, key) :
          node(c, key).kind == KStringLiteral ? slice(c, key, 1, 1) : symbol_key(c, key);
      if (!name && eq(text(c, key), "[Symbol.iterator]") && !find(c->values, "Symbol") &&
          lib_member(c, "SymbolConstructor", "iterator"))
        name = text(c, key);
      if (!name || member((V2Type){.properties = props}, name))
        return decline(c, key, "invalid object method key"), TYPE_POISON;
      Checker local = *c;
      if (local.contextual_object) {
        Property *field = instance_member(&local, local.contextual_object, name);
        Signature *context = field ? local.graph.types[field->type].signature : NULL;
        local.contextual_object = context ? expand_alias(&local, context->result) : 0;
      }
      local.self = 0;
      if (!declare_function(&local, p, 0) || !function(&local, p, 0))
        return decline(c, p, "invalid object method"), TYPE_POISON;
      c->graph = local.graph;
      c->tail = local.tail;
      Property *prop = NEW(c->graph.arena, Property);
      *prop = (Property){name, local.functions->type, props};
      props = prop;
      continue;
    }
    bool shorthand = node(c, p).kind == KShorthandPropertyAssignment;
    if ((!shorthand && node(c, p).kind != KPropertyAssignment) ||
        node(c, p).child_count != (shorthand ? 1 : 2))
      return TYPE_POISON;
    uint32_t key = child(c, p, 0);
    const char *name = node(c, key).kind == KIdentifier ? text(c, key) :
        node(c, key).kind == KStringLiteral ? slice(c, key, 1, 1) :
        node(c, key).kind == KComputedPropertyName && node(c, key).child_count == 1 ?
        literal_key(c, synth_expr(c, child(c, key, 0))) : NULL;
    if (!name && node(c, key).kind == KComputedPropertyName && node(c, key).child_count == 1 &&
        node(c, i).child_count == 1 && !shorthand) {
      TypeId keys = synth_expr(c, child(c, key, 0));
      if (c->graph.types[keys].kind == TYPE_UNION && v2_relate(&c->graph, keys, TYPE_STRING) == REL_TRUE) {
        TypeId value = widen(c, synth_expr(c, child(c, p, 1)));
        if (value == TYPE_POISON)
          return TYPE_POISON;
        return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .base = value, .fresh = true});
      }
    }
    if (!name)
      name = symbol_key(c, key);
    if (!name)
      return TYPE_POISON;
    for (Property **q = &props; *q; q = &(*q)->next) {
      if (!eq((*q)->name, name))
        continue;
      if (node(c, child(c, i, 0)).kind != KSpreadAssignment)
        return TYPE_POISON;
      *q = (*q)->next;
      break;
    }
    if (index && index != TYPE_UNKNOWN)
      return TYPE_POISON;
    TypeId parent = c->contextual_object;
    Property *field = parent ? instance_member(c, parent, name) : NULL;
    Signature *context = field ? c->graph.types[without(c, field->type, TYPE_UNDEFINED)].signature : NULL;
    uint32_t value = child(c, p, !shorthand);
    c->contextual_object = context ? expand_alias(c, context->result) : 0;
    TypeId type;
    if (context && context->count == 1 && node(c, value).kind == KArrowFunction &&
        node(c, value).child_count == 3 && node(c, child(c, value, 0)).child_count == 1) {
      TypeId input = context->parameters[0];
      TypeId output = callback_result(c, value, input);
      type = output == TYPE_POISON ? TYPE_POISON : library_function(c, output, 1, &input);
    } else if (context && !context->count && node(c, value).kind == KArrowFunction &&
               node(c, value).child_count == 2 && node(c, child(c, value, 1)).kind == KArrayLiteralExpression &&
               !node(c, child(c, value, 1)).child_count)
      type = contextual_arrow(c, value, context);
    else
      type = synth_expr(c, value);
    c->contextual_object = parent;
    if (type == TYPE_POISON)
      return TYPE_POISON;
    Property *prop = NEW(c->graph.arena, Property);
    const char *literal = c->contextual_object ? literal_key(c, type) : NULL;
    *prop = (Property){name, literal ? string_type(c, TYPE_LITERAL, literal) :
        c->graph.types[type].kind == TYPE_LITERAL && !c->graph.types[type].fresh ? type : widen(c, type), props, false,
        false, c->return_aliases ? location(c, key) : NULL};
    props = prop;
  }
  return v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .base = index, .properties = props, .fresh = true});
}

static bool mutable_number(Checker *c, uint32_t i) {
  if (node(c, i).kind == KElementAccessExpression && node(c, i).child_count == 2) {
    TypeId id = synth_expr(c, child(c, i, 0));
    V2Type array = c->graph.types[id];
    return array.kind == TYPE_ARRAY && !array.readonly && (array.base == TYPE_NUMBER || array.base == TYPE_ANY) &&
        widen(c, synth_expr(c, child(c, i, 1))) == TYPE_NUMBER;
  }
  if (node(c, i).kind == KPropertyAccessExpression && node(c, i).child_count == 2) {
    TypeId base = synth_expr(c, child(c, i, 0));
    Property *p = member(c->graph.types[base], text(c, child(c, i, 1)));
    return p && p->type == TYPE_NUMBER && (!p->owner || p->owner == c->self) && !p->readonly;
  }
  if (node(c, i).kind != KIdentifier)
    return false;
  Binding *b = find(c->values, text(c, i));
  use_binding(c, b);
  return b && b->writable && b->type == TYPE_NUMBER;
}

/* Project only the requested property through unions and intersection aliases.
   The other operands may refer back to the containing interface. */
static TypeId project_property(Checker *c, TypeId base, const char *name, unsigned depth) {
  if (depth >= 32)
    return TYPE_POISON;
  V2Type t = c->graph.types[base];
  if (base == TYPE_ANY)
    return TYPE_ANY;
  if (t.kind == TYPE_UNION) {
    TypeId result = TYPE_NEVER;
    for (uint32_t k = 0; k < t.count; k++)
      result = pair(c, result, project_property(c, t.members[k], name, depth + 1));
    return result;
  }
  if (t.kind == TYPE_DEFERRED && t.parameter) {
    V2Type alias = c->graph.types[t.parameter], body = c->graph.types[alias.base];
    if (!body.intersection || !alias.parameters || alias.aliasCount != t.aliasCount)
      return TYPE_POISON;
    TypeId result = TYPE_POISON;
    for (uint32_t k = 0; k < body.aliasCount; k++) {
      Property *p = member(c->graph.types[body.aliasTypeArguments[k]], name);
      if (!p)
        continue;
      if (result != TYPE_POISON || p->owner)
        return TYPE_POISON;
      result = p->type;
      for (uint32_t j = 0; j < alias.aliasCount; j++)
        if (alias.parameters[j] == p->type)
          result = t.aliasTypeArguments[j];
    }
    return result;
  }
  Property *p = member(t, name);
  if (!p && t.kind == TYPE_RECORD && t.base == TYPE_UNKNOWN)
    return TYPE_UNKNOWN;
  return p && !p->owner ? p->type : TYPE_POISON;
}

static TypeId indexed_intersection(Checker *c, TypeId base) {
  V2Type obj = c->graph.types[base];
  if (obj.kind == TYPE_DEFERRED && obj.parameter) {
    V2Type alias = c->graph.types[obj.parameter], body = c->graph.types[alias.base];
    if (body.intersection && alias.aliasCount == 1 && alias.parameter && obj.aliasCount == 1) {
      TypeId result = TYPE_UNKNOWN;
      for (uint32_t j = 0; j < body.aliasCount; j++) {
        TypeId part = v2_instantiate(&c->graph, body.aliasTypeArguments[j], (TypeMapper){alias.parameter, obj.aliasTypeArguments[0]});
        V2Type record = c->graph.types[part];
        if (record.kind != TYPE_RECORD || !record.base || record.properties ||
            (record.parameter && bound(c, record.parameter) != TYPE_STRING))
          return TYPE_POISON;
        if (accepts_argument(c, record.base, result, 0))
          result = record.base;
        else if (!accepts_argument(c, result, record.base, 0))
          return TYPE_POISON;
      }
      return result;
    }
  }
  return TYPE_POISON;
}

static TypeId element(Checker *c, uint32_t i) {
  uint32_t count = node(c, i).child_count;
  if (count != 2 && (count != 3 || node(c, child(c, i, 1)).kind != KQuestionDotToken))
    return TYPE_POISON;
  TypeId base = expand_alias(c, synth_expr(c, child(c, i, 0)));
  uint32_t index = child(c, i, count - 1);
  if (eq(text(c, index), "Symbol.iterator") && !find(c->values, "Symbol") &&
      lib_member(c, "SymbolConstructor", "iterator")) {
    V2Type source = c->graph.types[base];
    if (source.kind == TYPE_COLLECTION && eq(source.literal, "Iterable") && source.count == 2) {
      TypeId iterator = v2_type(&c->graph, (V2Type){.kind = TYPE_COLLECTION, .literal = "Iterator",
          .members = source.members, .count = 2});
      return iterator == TYPE_POISON ? TYPE_POISON : library_function(c, iterator, 0, NULL);
    }
    Property *p = member(c->graph.types[base], "[Symbol.iterator]");
    if (p && !p->owner)
      return p->optional ? pair(c, p->type, TYPE_UNDEFINED) : p->type;
  }
  if (eq(text(c, index), "Symbol.asyncIterator") && !find(c->values, "Symbol") &&
      lib_member(c, "SymbolConstructor", "asyncIterator")) {
    Property *p = member(c->graph.types[base], "[Symbol.asyncIterator]");
    if (p && !p->owner && !p->readonly)
      return p->type;
  }
  if (eq(text(c, index), "Symbol.toStringTag") && !find(c->values, "Symbol") &&
      lib_member(c, "SymbolConstructor", "toStringTag")) {
    Property *tag = member(c->graph.types[base], "[Symbol.toStringTag]");
    if (tag)
      return tag->type;
    if (base == TYPE_UNKNOWN && count == 3 && suppressed_line(c, i))
      return diagnostic(c, i, 7053, "Element implicitly has an 'any' type because the symbol cannot index '{}'.");
  }
  if (count == 2 && node(c, index).kind == KStringLiteral) {
    const char *name = slice(c, index, 1, 1);
    TypeId owner = bound(c, base);
    for (unsigned depth = 0; depth < 8 && c->graph.types[owner].kind == TYPE_UNION; depth++) {
      TypeId next = expand_union_members(c, owner, false);
      if (owner == next)
        break;
      owner = next;
    }
    if (name && c->graph.types[owner].kind == TYPE_UNION) {
      V2Type choices = c->graph.types[owner];
      TypeId result = TYPE_NEVER;
      for (uint32_t j = 0; j < choices.count; j++) {
        Property *field = instance_member(c, choices.members[j], name);
        if (!field || field->owner) {
          result = TYPE_POISON;
          break;
        }
        result = pair(c, result, field->optional ? pair(c, field->type, TYPE_UNDEFINED) : field->type);
      }
      if (result != TYPE_POISON)
        return result;
    }
    if (name && c->graph.types[owner].kind == TYPE_APPLICATION) {
      Property *field = instance_member(c, owner, name);
      if (field && !field->owner)
        return field->optional ? pair(c, field->type, TYPE_UNDEFINED) : field->type;
    }
  }
  TypeId raw_key = synth_expr(c, index);
  if (count == 2 && widen(c, raw_key) == TYPE_NUMBER && c->graph.types[base].kind == TYPE_UNION) {
    TypeId array = common_array(c, base);
    if (array != TYPE_POISON)
      return c->graph.types[array].base;
    V2Type choices = c->graph.types[base];
    bool tuples = node(c, index).kind == KIdentifier && raw_key == TYPE_NUMBER;
    for (uint32_t j = 0; tuples && j < choices.count; j++)
      tuples = c->graph.types[choices.members[j]].trailing_rest;
    if (tuples)
      return projection_domain(c, base, TYPE_NUMBER, 0);
  }
  if (base == TYPE_UNKNOWN && count == 2 && raw_key != TYPE_POISON && suppressed_line(c, i)) {
    uint32_t owner = child(c, i, 0);
    diagnostic(c, owner, 18046, format(c->graph.arena, "'%s' is of type 'unknown'.", text(c, owner)));
    return TYPE_ANY;
  }
  if ((base == TYPE_OBJECT || (c->graph.types[base].kind == TYPE_RECORD && !c->graph.types[base].base &&
       !c->graph.types[base].properties && !c->graph.types[base].number_index)) &&
      count == 2 && raw_key == TYPE_STRING && suppressed_line(c, i)) {
    diagnostic(c, i, 7053, "A string cannot index type '{}'.");
    return TYPE_ANY;
  }
  if (count == 2 && c->graph.types[base].kind == TYPE_UNION && c->graph.types[raw_key].kind == TYPE_UNION &&
      suppressed_line(c, i)) {
    V2Type choices = c->graph.types[base], names = c->graph.types[raw_key];
    for (uint32_t j = 0; j < choices.count; j++) {
      V2Type arm = c->graph.types[choices.members[j]];
      if (arm.kind != TYPE_APPLICATION)
        continue;
      V2Type owner = c->graph.types[arm.base];
      if (owner.incomplete || owner.base)
        continue;
      for (uint32_t k = 0; k < names.count; k++) {
        V2Type key = c->graph.types[names.members[k]];
        if (key.kind == TYPE_LITERAL && key.base == TYPE_STRING && !member(owner, key.literal) &&
            !lib_member(c, "Object", key.literal)) {
          diagnostic(c, i, 7053, "The key cannot be used to index every union member.");
          return TYPE_ANY;
        }
      }
    }
  }
  if (raw_key == TYPE_NEVER && base != TYPE_POISON && base != TYPE_UNKNOWN && base != TYPE_NULL && base != TYPE_UNDEFINED)
    return TYPE_NEVER;
  if (count == 3 && widen(c, raw_key) == TYPE_NUMBER) {
    TypeId present = without(c, without(c, base, TYPE_NULL), TYPE_UNDEFINED);
    if (c->graph.types[present].kind == TYPE_ARRAY)
      return present == base ? c->graph.types[present].base : pair(c, c->graph.types[present].base, TYPE_UNDEFINED);
  }
  if (count == 3 && widen(c, bound(c, raw_key)) == TYPE_STRING) {
    V2Type dict = c->graph.types[without(c, without(c, base, TYPE_UNDEFINED), TYPE_NULL)];
    if (dict.kind == TYPE_RECORD && dict.base)
      return pair(c, dict.base, TYPE_UNDEFINED);
  }
  if (count == 3 && widen(c, raw_key) == TYPE_NUMBER && without(c, base, TYPE_NULL) == TYPE_MATCH)
    return pair(c, TYPE_STRING, TYPE_UNDEFINED);
  if (node(c, index).kind == KIdentifier) {
    Binding *binding = find(c->values, text(c, index));
    if (binding && binding->condition && node(c, binding->condition - 1).kind == KConditionalExpression)
      index = binding->condition - 1;
  }
  if (c->graph.types[without(c, without(c, base, TYPE_UNDEFINED), TYPE_NULL)].kind == TYPE_TUPLE &&
      node(c, index).kind == KConditionalExpression && node(c, index).child_count == 5) {
    V2Type tuple = c->graph.types[without(c, without(c, base, TYPE_UNDEFINED), TYPE_NULL)];
    if (tuple.kind != TYPE_TUPLE || raw_key == TYPE_POISON)
      return TYPE_POISON;
    TypeId result = count == 3 ? TYPE_UNDEFINED : TYPE_NEVER;
    for (uint32_t j = 2; j <= 4; j += 2) {
      uint32_t key = child(c, index, j);
      if (node(c, key).kind != KNumericLiteral || strspn(text(c, key), "0123456789") != strlen(text(c, key)))
        return TYPE_POISON;
      unsigned long position = strtoul(text(c, key), NULL, 10);
      if (position >= tuple.count)
        return TYPE_POISON;
      result = pair(c, result, tuple.members[position]);
    }
    return result;
  }
  if (count == 3 && base != TYPE_ANY && c->graph.types[raw_key].kind != TYPE_UNIQUE)
    return TYPE_POISON;
  TypeId key = widen(c, raw_key);
  const char *literal = literal_key(c, raw_key);
  if (literal && c->graph.types[base].kind == TYPE_LIB) {
    const char *owner = c->graph.types[base].literal;
    if (eq(literal, "prototype") && eq(owner, "ArrayConstructor"))
      return array_of(c, TYPE_ANY);
    if (eq(literal, "prototype") && eq(owner, "ObjectConstructor"))
      return TYPE_OBJECT;
    if (eq(owner, "PropertyDescriptor") && eq(literal, "value"))
      return TYPE_ANY;
    if (eq(owner, "PropertyDescriptor") && (eq(literal, "writable") || eq(literal, "enumerable") || eq(literal, "configurable")))
      return pair(c, TYPE_BOOLEAN, TYPE_UNDEFINED);
  }
  if (raw_key == TYPE_NEVER && (base == TYPE_OBJECT || without(c, base, TYPE_NULL) == TYPE_OBJECT))
    return TYPE_NEVER;
  if (base == TYPE_OBJECT && literal && eq(literal, "constructor"))
    return library_type(c, "Function");
  if (c->graph.types[base].kind == TYPE_ARRAY && key == TYPE_SYMBOL &&
      node(c, child(c, i, 1)).kind == KPropertyAccessExpression &&
      eq(text(c, child(c, child(c, i, 1), 1)), "iterator"))
    return library_type(c, "Function");
  if (node(c, child(c, i, 1)).kind == KStringLiteral && c->graph.types[base].kind == TYPE_RECORD) {
    const char *name = slice(c, child(c, i, 1), 1, 1);
    Property *p = name ? member(c->graph.types[base], name) : NULL;
    if (p)
      return p->owner ? TYPE_POISON : p->type;
  }
  V2Type obj = c->graph.types[base];
  if (key == TYPE_NUMBER && obj.kind == TYPE_UNION && count == 2 && suppressed_line(c, i) &&
      without(c, base, TYPE_UNDEFINED) != base) {
    TypeId present = without(c, base, TYPE_UNDEFINED);
    TypeId item = projection_domain(c, present, TYPE_NUMBER, 0);
    if (item != TYPE_POISON) {
      uint32_t id = child(c, i, 0);
      diagnostic(c, id, 18048, format(c->graph.arena, "'%s' is possibly 'undefined'.", text(c, id)));
      return item;
    }
  }
  if (obj.kind == TYPE_UNION && key == keys(c)) {
    const char *owner = NULL;
    bool missing = false;
    for (uint32_t j = 0; j < obj.count; j++) {
      V2Type part = c->graph.types[obj.display[j]];
      if (part.kind == TYPE_COLLECTION && eq(part.literal, "Map"))
        missing = true;
      else if (part.kind != TYPE_RECORD || !part.base)
        return TYPE_POISON;
      Binding *alias = c->types;
      while (alias && alias->type != obj.display[j])
        alias = alias->next;
      if (!alias)
        return TYPE_POISON;
      owner = owner ? format(c->graph.arena, "%s | %s", owner, alias->name) : alias->name;
    }
    if (missing)
      return diagnostic(c, i, 7053, format(c->graph.arena,
          "Element implicitly has an 'any' type because expression of type 'PropertyKey' can't be used to index type '%s'.\n  No index signature with a parameter of type 'string' was found on type '%s'.", owner, owner));
  }
  if (obj.kind == TYPE_DEFERRED && obj.parameter && c->graph.types[key].literal &&
      eq(c->graph.types[key].literal, "keyof") && c->graph.types[key].aliasCount == 1) {
    TypeId operand = c->graph.types[key].aliasTypeArguments[0];
    if (v2_relate(&c->graph, operand, base) == REL_TRUE && v2_relate(&c->graph, base, operand) == REL_TRUE)
      return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = base, .parameter = key});
  }
  if (obj.intersection && obj.aliasCount == 2 && count == 2 && node(c, child(c, i, 1)).kind == KStringLiteral) {
    V2Type omit = c->graph.types[obj.aliasTypeArguments[0]];
    TypeId excluded = omitted_keys(c, base, omit.aliasCount ? omit.aliasTypeArguments[0] : 0);
    if (excluded && c->graph.types[excluded].kind == TYPE_LITERAL) {
      const char *name = slice(c, child(c, i, 1), 1, 1);
      if (!eq(c->graph.types[excluded].literal, name))
        return projection_domain(c, omit.aliasTypeArguments[0], string_type(c, TYPE_LITERAL, name), 0);
      if (!suppressed_line(c, i))
        return TYPE_POISON;
      diagnostic(c, i, 7053, "The key is excluded from the mapped type.");
      return TYPE_ANY;
    }
  }
  if (obj.intersection && widen(c, key) == TYPE_STRING) {
    TypeId projection = TYPE_POISON;
    for (uint32_t j = 0; j < obj.aliasCount; j++) {
      V2Type part = c->graph.types[bound(c, obj.aliasTypeArguments[j])];
      if (part.kind == TYPE_FUNCTION)
        continue;
      if (part.kind != TYPE_RECORD || !part.base || part.properties || projection != TYPE_POISON)
        return TYPE_POISON;
      projection = part.base;
    }
    return projection;
  }
  if (obj.kind == TYPE_PARAMETER && c->graph.types[obj.base].kind == TYPE_ARRAY && widen(c, key) == TYPE_NUMBER)
    return c->graph.types[obj.base].base;
  if (obj.kind == TYPE_RECORD && obj.number_index && widen(c, key) == TYPE_NUMBER)
    return obj.number_index;
  if (obj.kind == TYPE_RECORD && obj.base && obj.parameter && !obj.properties)
    return key == obj.parameter ? obj.base : TYPE_POISON;
  if (obj.kind == TYPE_RECORD && obj.base && v2_relate(&c->graph, key, TYPE_STRING) == REL_TRUE) {
    if (!obj.properties)
      return obj.base;
    TypeId projected = indexed_properties(c, obj, key);
    return projected == TYPE_POISON ? obj.base : projected;
  }
  if (obj.kind == TYPE_RECORD && !obj.base && c->graph.types[key].kind == TYPE_UNION)
    return indexed_properties(c, obj, key);
  if (obj.kind == TYPE_RECORD && !obj.base && c->graph.types[key].kind == TYPE_PARAMETER) {
    TypeId projected = indexed_properties(c, obj, key);
    return projected == TYPE_POISON ? TYPE_POISON : v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED,
        .base = base, .parameter = key, .default_type = projected});
  }
  if (obj.kind == TYPE_DEFERRED && !obj.parameter && obj.aliasCount == 2 && obj.aliasSymbol < c->ast->nodes_len &&
      node(c, obj.aliasSymbol).kind == KMappedType && c->graph.types[key].kind == TYPE_DEFERRED &&
      c->graph.types[key].aliasCount == 1 && c->graph.types[key].aliasSymbol < c->ast->nodes_len &&
      node(c, c->graph.types[key].aliasSymbol).kind == KTypeOperator) {
    V2Type domain = c->graph.types[bound(c, obj.aliasTypeArguments[0])];
    if (domain.aliasCount == 1 && domain.aliasTypeArguments[0] == c->graph.types[key].aliasTypeArguments[0])
      return v2_instantiate(&c->graph, obj.aliasTypeArguments[1], (TypeMapper){obj.aliasTypeArguments[0], key, NULL});
  }
  if ((obj.kind == TYPE_PARAMETER || (obj.kind == TYPE_DEFERRED && obj.parameter)) &&
      c->graph.types[key].kind == TYPE_DEFERRED && c->graph.types[key].aliasCount == 1 && c->graph.types[key].aliasTypeArguments[0] == base &&
      c->graph.types[key].aliasSymbol < c->ast->nodes_len && node(c, c->graph.types[key].aliasSymbol).kind == KTypeOperator)
    return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = base, .parameter = key});
  if (base == TYPE_OBJECT && node(c, child(c, i, 0)).kind == KIdentifier && c->graph.types[key].literal &&
      eq(c->graph.types[key].literal, "keyof") && c->graph.types[key].aliasCount == 1) {
    Binding *binding = find(c->values, text(c, child(c, i, 0)));
    if (binding && binding->assignment_type == c->graph.types[key].aliasTypeArguments[0])
      return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = binding->assignment_type, .parameter = key});
  }
  if (obj.kind == TYPE_DEFERRED && !obj.parameter && obj.aliasCount == 2 && key == keys(c) &&
      obj.aliasSymbol < c->ast->nodes_len && node(c, obj.aliasSymbol).kind == KMappedType) {
    V2Type binder = c->graph.types[obj.aliasTypeArguments[0]];
    if (binder.kind == TYPE_PARAMETER && binder.base == key && obj.aliasTypeArguments[1] == TYPE_UNKNOWN)
      return TYPE_UNKNOWN;
  }
  if (obj.kind == TYPE_PARAMETER && c->graph.types[key].intersection && c->graph.types[key].aliasCount == 2 &&
      c->graph.types[key].aliasTypeArguments[1] == TYPE_STRING) {
    V2Type domain = c->graph.types[c->graph.types[key].aliasTypeArguments[0]];
    V2Type shape = c->graph.types[obj.base];
    if (domain.literal && eq(domain.literal, "keyof") && domain.aliasCount == 1 && domain.aliasTypeArguments[0] == base &&
        shape.intersection && shape.aliasCount == 2 && shape.aliasTypeArguments[0] == TYPE_OBJECT) {
      V2Type map = c->graph.types[shape.aliasTypeArguments[1]];
      if (map.aliasCount == 2 && c->graph.types[map.aliasTypeArguments[0]].parameter == base &&
          c->graph.types[map.aliasTypeArguments[1]].kind == TYPE_UNION)
        return map.aliasTypeArguments[1];
    }
  }
  if (obj.kind == TYPE_PARAMETER && key == keys(c)) {
    V2Type record = c->graph.types[bound(c, base)];
    if (record.kind == TYPE_RECORD && record.base && !record.properties)
      return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = base, .parameter = key, .default_type = record.base});
  }
  if (obj.kind == TYPE_DEFERRED && obj.literal && eq(obj.literal, "Partial") && obj.aliasCount == 1) {
    V2Type domain = c->graph.types[key];
    TypeId owner = obj.aliasTypeArguments[0];
    V2Type record = c->graph.types[bound(c, owner)];
    if (record.kind == TYPE_RECORD && record.base && !record.properties && key == keys(c)) {
      TypeId value = v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = owner, .parameter = key});
      return pair(c, value, TYPE_UNDEFINED);
    }
    if (domain.kind == TYPE_DEFERRED && domain.literal && eq(domain.literal, "keyof") &&
        domain.aliasCount == 1 && domain.aliasTypeArguments[0] == owner && c->graph.types[owner].kind == TYPE_PARAMETER) {
      TypeId value = v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = owner, .parameter = key});
      return pair(c, value, TYPE_UNDEFINED);
    }
  }
  if (obj.kind == TYPE_DEFERRED && obj.literal && obj.aliasCount == 2 &&
      (eq(obj.literal, "Pick") || eq(obj.literal, "Omit")) && suppressed_line(c, i)) {
    V2Type keys = c->graph.types[obj.aliasTypeArguments[1]];
    if (keys.kind == TYPE_INDEXED && keys.parameter == TYPE_NUMBER && keys.default_type &&
        projection_keys(c, key, obj.aliasTypeArguments[0])) {
      diagnostic(c, i, 2536, "The projected key cannot index the mapped type.");
      return TYPE_ANY;
    }
  }
  if (obj.kind == TYPE_DEFERRED && obj.literal && eq(obj.literal, "Pick") &&
      obj.aliasCount == 2 && obj.aliasTypeArguments[1] == key)
    return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = obj.aliasTypeArguments[0], .parameter = key});
  if (obj.kind == TYPE_PARAMETER && c->graph.types[key].kind == TYPE_PARAMETER &&
      c->graph.types[key].parameter == base)
    return v2_type(&c->graph, (V2Type){.kind = TYPE_INDEXED, .base = base, .parameter = key});
  if (obj.kind == TYPE_UNION && count == 2 && node(c, index).kind == KNumericLiteral) {
    char *end;
    unsigned long k = strtoul(text(c, index), &end, 10);
    if (!*end) {
      TypeId value = TYPE_NEVER;
      for (uint32_t j = 0; j < obj.count; j++) {
        V2Type part = c->graph.types[expand_alias(c, obj.members[j])];
        if (part.kind != TYPE_TUPLE || k >= part.count) {
          value = TYPE_POISON;
          break;
        }
        value = pair(c, value, part.members[k]);
      }
      if (value != TYPE_POISON)
        return value;
    }
  }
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
  if (key == TYPE_NUMBER && obj.kind == TYPE_UNION && typed_array_member(c, base, "length")) {
    TypeId result = TYPE_NEVER;
    for (uint32_t k = 0; k < obj.count; k++)
      result = pair(c, result, numeric_array(c->graph.types[obj.members[k]].literal) ? TYPE_NUMBER : TYPE_BIGINT);
    return result;
  }
  if (obj.kind == TYPE_LIB && numeric_array(obj.literal) && key == TYPE_NUMBER)
    return TYPE_NUMBER;
  if (obj.kind == TYPE_ARRAY && (key == TYPE_NUMBER || key == TYPE_ANY))
    return obj.base;
  if (obj.trailing_rest && key == TYPE_NUMBER && c->graph.types[obj.base].kind == TYPE_ARRAY) {
    if (node(c, index).kind == KNumericLiteral && !strcmp(text(c, index), "0") && obj.aliasCount > 1)
      return obj.aliasTypeArguments[0];
    return c->graph.types[obj.base].base;
  }
  if (obj.kind == TYPE_DEFERRED && !obj.parameter && key == TYPE_NUMBER && obj.aliasSymbol < c->ast->nodes_len &&
      node(c, obj.aliasSymbol).kind == KTupleType && c->graph.types[obj.base].kind == TYPE_ARRAY)
    return c->graph.types[obj.base].base;
  if (obj.kind == TYPE_DEFERRED && obj.parameter && key == TYPE_STRING && suppressed_line(c, i)) {
    V2Type body = c->graph.types[c->graph.types[obj.parameter].base];
    if (body.kind == TYPE_DEFERRED && body.aliasCount == 2 && body.base == TYPE_OBJECT &&
        c->graph.types[body.aliasTypeArguments[1]].conditional && obj.aliasCount >= 2 &&
        c->graph.types[obj.aliasTypeArguments[0]].kind == TYPE_RECORD && c->graph.types[obj.aliasTypeArguments[0]].base) {
      V2Type item = c->graph.types[body.aliasTypeArguments[1]];
      V2Type nested = c->graph.types[item.aliasTypeArguments[2]];
      TypeId check = nested.conditional ? nested.aliasTypeArguments[1] : item.aliasTypeArguments[1];
      if (check == keys(c) || c->graph.types[check].kind == TYPE_INDEXED)
        return c->graph.types[nested.conditional ? nested.aliasTypeArguments[2] : item.aliasTypeArguments[2]].kind == TYPE_APPLICATION ?
            (nested.conditional ? nested.aliasTypeArguments[2] : item.aliasTypeArguments[2]) : TYPE_POISON;
    }
  }
  if (obj.kind == TYPE_UNION && c->graph.types[key].kind == TYPE_UNION && suppressed_line(c, i)) {
    V2Type keys = c->graph.types[key];
    V2Type first = c->graph.types[keys.members[0]];
    if (first.literal && eq(first.literal, "keyof") && first.aliasCount == 1 &&
        projection_keys(c, key, first.aliasTypeArguments[0])) {
      V2Type projection = c->graph.types[first.aliasTypeArguments[0]];
      if (c->graph.types[projection.base].kind == TYPE_PARAMETER) {
        for (uint32_t j = 0; j < obj.count; j++) {
          V2Type arm = c->graph.types[obj.members[j]];
          if (arm.kind != TYPE_RECORD || !arm.base || arm.all_keys)
            return TYPE_POISON;
        }
        diagnostic(c, i, 2536, "The generic key may not be a string.");
        return TYPE_ANY;
      }
    }
  }
  if (obj.kind == TYPE_UNION && key == TYPE_STRING) {
    TypeId values = TYPE_NEVER;
    for (uint32_t k = 0; k < obj.count; k++) {
      TypeId value = indexed_intersection(c, obj.members[k]);
      if (value == TYPE_POISON)
        return TYPE_POISON;
      values = pair(c, values, value);
    }
    return values;
  }
  if (obj.kind == TYPE_DEFERRED && obj.parameter && key == TYPE_STRING)
    return indexed_intersection(c, base);
  if (obj.kind == TYPE_DEFERRED && obj.parameter && key == TYPE_NUMBER) {
    V2Type alias = c->graph.types[obj.parameter], body = c->graph.types[alias.base];
    if (body.literal && eq(body.literal, "mapped array") && alias.parameters && alias.aliasCount == 1 &&
        obj.aliasCount == 1 && body.aliasCount == 2 && c->graph.types[c->graph.types[body.aliasTypeArguments[1]].base].base == alias.parameters[0]) {
      V2Type seq = c->graph.types[bound(c, obj.aliasTypeArguments[0])];
      if (seq.kind == TYPE_ARRAY)
        return array_of(c, seq.base);
    }
    if (body.intersection && alias.parameters && alias.aliasCount == obj.aliasCount)
      for (uint32_t k = 0; k < body.aliasCount; k++)
        for (uint32_t j = 0; j < alias.aliasCount; j++) {
          V2Type arg = c->graph.types[obj.aliasTypeArguments[j]];
          if (body.aliasTypeArguments[k] == alias.parameters[j] && arg.kind == TYPE_ARRAY)
            return arg.base;
        }
  }
  if (c->graph.types[key].kind == TYPE_UNIQUE)
    return project_property(c, base, format(c->graph.arena, "[%u]", key), 0);
  if ((base == TYPE_STRINGS || base == TYPE_MATCH || widen(c, base) == TYPE_STRING) && key == TYPE_NUMBER)
    return TYPE_STRING;
  V2Type t = c->graph.types[base];
  if (base == TYPE_ANY && key != TYPE_POISON)
    return TYPE_ANY;
  if (t.kind == TYPE_PARAMETER)
    t = c->graph.types[bound(c, base)];
  if (t.kind == TYPE_RECORD && t.number_index && key == TYPE_NUMBER)
    return t.number_index;
  if (t.kind == TYPE_RECORD && t.base && !t.properties && !t.parameter && !t.number_index &&
      c->graph.types[key].kind == TYPE_UNION && v2_relate(&c->graph, key, pair(c, TYPE_STRING, TYPE_NUMBER)) == REL_TRUE)
    return t.base;
  if (t.kind == TYPE_RECORD && t.base && (key == TYPE_STRING || key == keys(c) || key == pair(c, TYPE_STRING, TYPE_SYMBOL) ||
      (c->graph.types[key].kind == TYPE_DEFERRED && c->graph.types[key].base == TYPE_STRING)))
    return t.base;
  return TYPE_POISON;
}

static TypeId assignment(Checker *c, uint32_t i, uint32_t left, uint32_t right, bool plus) {
  TypeId target = TYPE_POISON;
  if (node(c, left).kind == KIdentifier) {
    Binding *b = find(c->values, text(c, left));
    if (b && b->writable)
      target = b->assignment_type ? b->assignment_type : b->type;
    else if (b && !plus && b->type != TYPE_POISON && c->graph.types[b->type].fresh &&
             synth_expr(c, right) != TYPE_POISON)
      return diagnostic(c, left, 2588, format(c->graph.arena, "Cannot assign to '%s' because it is a constant.", b->name));
  } else if (node(c, left).kind == KElementAccessExpression) {
    TypeId object = synth_expr(c, child(c, left, 0));
    V2Type index = c->graph.types[expand_alias(c, object)];
    if (!plus && index.kind == TYPE_RECORD && index.base && index.readonly && suppressed_line(c, left) &&
        node(c, left).child_count == 2 && widen(c, synth_expr(c, child(c, left, 1))) == TYPE_STRING &&
        synth_expr(c, right) != TYPE_POISON)
      return diagnostic(c, left, 2542, "Index signature only permits reading.");
    if (object == TYPE_STRINGS || index.readonly)
      return TYPE_POISON;
    target = element(c, left);
    if (!plus && target == TYPE_ANY && node(c, left).child_count == 2 &&
        c->graph.types[object].kind == TYPE_ARRAY && c->graph.types[object].base == TYPE_ANY) {
      uint32_t id = child(c, left, 0);
      Binding *list = empty_list(c, id);
      if (list && widen(c, synth_expr(c, child(c, left, 1))) == TYPE_NUMBER) {
        TypeId value = synth_expr(c, right);
        if (value == TYPE_POISON)
          return TYPE_POISON;
        IndexedWrite *w = NEW(c->graph.arena, IndexedWrite);
        *w = (IndexedWrite){id, widen(c, value), list->writes};
        list->writes = w;
        return value;
      }
    }
  } else if (node(c, left).kind == KPropertyAccessExpression && node(c, left).child_count == 2) {
    TypeId base = synth_expr(c, child(c, left, 0));
    if (c->graph.types[base].kind == TYPE_DEFERRED && c->graph.types[base].parameter) {
      TypeId shape = expand_alias(c, base);
      if (c->graph.types[shape].kind == TYPE_RECORD)
        base = shape;
    }
    const char *name = text(c, child(c, left, 1));
    if (!c->in_function && !plus && c->graph.types[base].kind == TYPE_FUNCTION &&
        node(c, child(c, left, 0)).kind == KIdentifier && node(c, right).kind == KIdentifier &&
        node(c, i).parent != V2_NONE && node(c, node(c, i).parent).kind == KExpressionStatement &&
        node(c, node(c, i).parent).parent == c->ast->root && !lib_member(c, "Function", name)) {
      Binding *fn = find(c->functions, text(c, child(c, left, 0)));
      TypeId value = synth_expr(c, right);
      if (!fn || fn->type != base || !fn->declaration || !c->graph.types[base].signature->implementation ||
          c->graph.types[value].kind != TYPE_UNIQUE || member(c->graph.types[base], name))
        return TYPE_POISON;
      Property *prop = NEW(c->graph.arena, Property);
      *prop = (Property){name, value, c->graph.types[base].properties};
      c->graph.types[base].properties = prop;
      return value;
    }
    if (c->graph.types[base].kind == TYPE_FUNCTION && c->graph.types[base].fresh && eq(name, "prototype"))
      target = TYPE_ANY;
    else if (base == TYPE_EXCEPTION && (eq(name, "message") || eq(name, "name") || eq(name, "cause") ||
             eq(name, "stack") || eq(name, "constructor")))
      target = access(c, left);
    else if (base == TYPE_REGEXP && eq(name, "lastIndex") && lib_member(c, "RegExp", name))
      target = TYPE_NUMBER;
    else if (c->graph.types[base].kind == TYPE_ARRAY && !c->graph.types[base].readonly && eq(name, "length"))
      target = TYPE_NUMBER;
    else if (base == TYPE_ANY)
      target = TYPE_ANY;
    else if (c->graph.types[base].kind == TYPE_LIB && eq(c->graph.types[base].literal, "PropertyDescriptor") &&
             eq(name, "value") && lib_member(c, "PropertyDescriptor", name))
      target = TYPE_ANY;
    else if (c->graph.types[base].kind == TYPE_UNION) {
      V2Type choices = c->graph.types[base];
      for (uint32_t k = 0; k < choices.count; k++) {
        Property *field = instance_member(c, choices.members[k], name);
        if (field && field->readonly) {
          if (synth_expr(c, right) == TYPE_POISON)
            return TYPE_POISON;
          return diagnostic(c, child(c, left, 1), 2540, format(c->graph.arena,
              "Cannot assign to '%s' because it is a read-only property.", name));
        }
      }
      target = access(c, left);
    }
    else if (c->graph.types[base].kind == TYPE_RECORD || c->graph.types[base].kind == TYPE_APPLICATION) {
      Property *p = instance_member(c, base, name);
      if (p && p->readonly && !(base == c->self && node(c, child(c, left, 0)).kind == KThisKeyword &&
          node(c, i).parent != V2_NONE && node(c, node(c, i).parent).parent != V2_NONE &&
          node(c, node(c, node(c, i).parent).parent).kind == KBlock &&
          node(c, node(c, node(c, i).parent).parent).parent != V2_NONE &&
          node(c, node(c, node(c, node(c, i).parent).parent).parent).kind == KConstructor)) {
        if (synth_expr(c, right) == TYPE_POISON)
          return TYPE_POISON;
        return diagnostic(c, child(c, left, 1), 2540, format(c->graph.arena,
            "Cannot assign to '%s' because it is a read-only property.", name));
      }
      /* Flow narrowing affects reads, while writes use the declared field type. */
      target = p && !p->optional && (!p->owner || p->owner == c->self) ? p->type : access(c, left);
    }
  }
  if (target == TYPE_POISON || (plus && target != TYPE_STRING && target != TYPE_NUMBER && target != TYPE_BIGINT))
    return TYPE_POISON;
  flow(c, FLOW_ASSIGN, i, NULL);
  if (!plus && (target == TYPE_UNKNOWN || target == TYPE_ANY) && node(c, right).kind == KArrayLiteralExpression &&
      !node(c, right).child_count)
    return array_of(c, TYPE_NEVER);
  if (node(c, right).kind == KFunctionExpression && node(c, right).child_count == 3 &&
      node(c, child(c, right, 0)).kind == KAsyncKeyword && node(c, child(c, right, 1)).kind == KAsteriskToken &&
      node(c, child(c, right, 2)).kind == KBlock) {
    Signature *fn = c->graph.types[target].signature;
    if (!fn || fn->count || fn->overload)
      return TYPE_POISON;
    V2Type iter = c->graph.types[fn->result];
    if (iter.kind != TYPE_COLLECTION || !eq(iter.literal, "AsyncIterableIterator") || iter.count != 2)
      return TYPE_POISON;
    Checker local = *c;
    local.scope = local.values;
    local.async = local.in_function = true;
    local.terminated = false;
    local.yielded = iter.members[0];
    local.expected = iter.members[1];
    local.inferred = TYPE_NEVER;
    if (!statement(&local, child(c, right, 2)))
      return TYPE_POISON;
    c->graph = local.graph;
    c->tail = local.tail;
    return target;
  }
  if (node(c, right).kind == KFunctionExpression && node(c, left).kind == KPropertyAccessExpression) {
    TypeId self = synth_expr(c, child(c, left, 0));
    return contextual_method(c, right, self, target) ? target : TYPE_POISON;
  }
  Binding *before = c->values;
  if (node(c, right).kind == KArrowFunction && node(c, i).parent != V2_NONE &&
      node(c, node(c, i).parent).kind == KParenthesizedExpression) {
    uint32_t decl = node(c, node(c, i).parent).parent;
    if (decl != V2_NONE && node(c, decl).kind == KVariableDeclaration && node(c, decl).child_count == 2 &&
        node(c, child(c, decl, 0)).kind == KIdentifier && c->graph.types[target].signature)
      push(c, &c->values, text(c, child(c, decl, 0)), target, false);
  }
  if (!plus && suppressed_line(c, left) && node(c, left).kind == KPropertyAccessExpression &&
      (target == TYPE_UNDEFINED || c->graph.types[target].kind == TYPE_PARAMETER)) {
    TypeId value = synth_expr(c, right);
    V2Type source = c->graph.types[value];
    bool tuple = source.trailing_rest;
    if (target == TYPE_UNDEFINED && source.kind == TYPE_UNION) {
      tuple = source.count != 0;
      for (uint32_t k = 0; k < source.count; k++)
        tuple &= c->graph.types[source.members[k]].trailing_rest;
    }
    if ((target == TYPE_UNDEFINED && tuple) ||
        (c->graph.types[target].kind == TYPE_PARAMETER && bound(c, target) == TYPE_UNKNOWN &&
         (value == TYPE_BOOLEAN || value == TYPE_STRING || value == TYPE_NUMBER ||
          (source.kind == TYPE_PARAMETER && source.base == TYPE_UNKNOWN && value != target))))
      return diagnostic(c, left, 2322, "The assigned value is incompatible with the declared property type.");
  }
  TypeId present = without(c, target, TYPE_UNDEFINED);
  TypeId result = !plus && node(c, left).kind == KIdentifier && node(c, right).kind == KArrayLiteralExpression &&
      !node(c, right).child_count && c->graph.types[present].array_interface ? present : check_expr(c, right, target, left);
  c->values = before;
  if (result != TYPE_POISON && result != TYPE_ERROR && node(c, left).kind == KIdentifier && !plus) {
    Binding *b = find(c->values, text(c, left));
    if (b && b->assignment_type && c->graph.types[b->assignment_type].kind == TYPE_UNION &&
        (v2_relate(&c->graph, result, b->assignment_type) == REL_TRUE ||
         (c->graph.types[result].kind == TYPE_DEFERRED && accepts_argument(c, result, b->assignment_type, 0))))
      b->type = widen(c, result);
    else if (b && !b->assignment_type && c->graph.types[target].kind == TYPE_UNION &&
             (without(c, target, TYPE_UNDEFINED) == result ||
              (c->graph.types[result].kind == TYPE_PARAMETER && v2_relate(&c->graph, result, target) == REL_TRUE))) {
      push(c, &c->values, b->name, result, true);
      c->values->assignment_type = target;
      c->values->usage = b->usage;
    }
  }
  return result;
}

static void narrow_binding(Checker *c, const char *name, TypeId type) {
  Binding *outer = find(c->values, name);
  push(c, &c->values, name, type, outer && outer->writable);
  if (outer)
    c->values->assignment_type = outer->assignment_type ? outer->assignment_type : outer->type;
}

static bool narrow_conjunction(Checker *c, uint32_t i, unsigned depth) {
  if (depth > 32)
    return false;
  V2AstNode n = node(c, i);
  if (n.kind == KParenthesizedExpression && n.child_count == 1)
    return narrow_conjunction(c, child(c, i, 0), depth + 1);
  if (n.kind == KIdentifier) {
    Binding *b = find(c->values, text(c, i));
    if (b && b->type == TYPE_UNKNOWN) {
      narrow_binding(c, b->name, TYPE_UNKNOWN);
      c->values->non_nullish = true;
      return true;
    }
    if (b && b->condition && node(c, b->condition - 1).kind == KBinaryExpression)
      return narrow_conjunction(c, b->condition - 1, depth + 1);
  }
  if (n.kind == KBinaryExpression && n.child_count == 3 && node(c, child(c, i, 1)).kind == KEqualsEqualsEqualsToken &&
      node(c, child(c, i, 0)).kind == KPropertyAccessExpression && builtin(c, child(c, i, 2), "Object")) {
    uint32_t prop = child(c, i, 0), id = child(c, prop, 0);
    if (node(c, id).kind == KIdentifier && eq(text(c, child(c, prop, 1)), "constructor")) {
      Binding *binding = find(c->values, text(c, id));
      if (binding && binding->non_nullish)
        narrow_binding(c, binding->name, TYPE_OBJECT);
    }
  }
  if (n.kind == KBinaryExpression && n.child_count == 3 && node(c, child(c, i, 1)).kind == KEqualsToken &&
      node(c, child(c, i, 0)).kind == KIdentifier) {
    const char *name = text(c, child(c, i, 0));
    Binding *b = find(c->values, name);
    if (b && b->writable)
      narrow_binding(c, name, without(c, without(c, b->type, TYPE_UNDEFINED), TYPE_NULL));
  }
  if (n.kind == KBinaryExpression && n.child_count == 3 && node(c, child(c, i, 1)).kind == KAmpersandAmpersandToken) {
    uint32_t left = child(c, i, 0), right = child(c, i, 2);
    if (!narrow_conjunction(c, left, depth + 1) || !narrow_conjunction(c, right, depth + 1))
      return false;
    /* A preceding truthiness check excludes null from typeof x === "object". */
    if (node(c, left).kind == KIdentifier && node(c, right).kind == KBinaryExpression &&
        node(c, right).child_count == 3 && node(c, child(c, right, 1)).kind == KEqualsEqualsEqualsToken &&
        node(c, child(c, right, 0)).kind == KTypeOfExpression &&
        eq(text(c, child(c, child(c, right, 0), 0)), text(c, left))) {
      Binding *binding = find(c->values, text(c, left));
      if (binding)
        narrow_binding(c, binding->name, without(c, binding->type, TYPE_NULL));
    }
    return true;
  }
  if (n.kind == KBinaryExpression && n.child_count == 3 && node(c, child(c, i, 1)).kind == KExclamationEqualsEqualsToken &&
      eq(text(c, child(c, i, 2)), "undefined") && !find(c->values, "undefined")) {
    uint32_t prop = child(c, i, 0);
    if (node(c, prop).kind == KPropertyAccessExpression && node(c, prop).child_count == 3 &&
        node(c, child(c, prop, 0)).kind == KIdentifier) {
      uint32_t object = child(c, prop, 0);
      TypeId t = synth_expr(c, object);
      narrow_binding(c, text(c, object), without(c, without(c, t, TYPE_UNDEFINED), TYPE_NULL));
    }
  }
  if (n.kind == KBinaryExpression && n.child_count == 3 && node(c, child(c, i, 1)).kind == KBarBarToken) {
    const char *key1 = NULL, *key2 = NULL;
    TypeId yes1, no1, yes2, no2;
    if (guard(c, child(c, i, 0), &key1, &yes1, &no1) && key1 &&
        guard(c, child(c, i, 2), &key2, &yes2, &no2) && key2 && eq(key1, key2))
      narrow_binding(c, key1, pair(c, yes1, yes2));
  }
  const char *key = NULL;
  TypeId yes, no;
  if (guard(c, i, &key, &yes, &no) && key)
    narrow_binding(c, key, yes);
  return true;
}

static bool narrow_disjunction_false(Checker *c, uint32_t i, unsigned depth) {
  if (depth > 32)
    return false;
  V2AstNode n = node(c, i);
  const char *key = NULL;
  TypeId yes, no;
  if (guard(c, i, &key, &yes, &no) && key)
    narrow_binding(c, key, no);
  else if (n.kind == KBinaryExpression && n.child_count == 3 && node(c, child(c, i, 1)).kind == KBarBarToken)
    return narrow_disjunction_false(c, child(c, i, 0), depth + 1) &&
        narrow_disjunction_false(c, child(c, i, 2), depth + 1);
  return true;
}

static TypeId conditional(Checker *c, uint32_t i, TypeId expected) {
  if (node(c, i).child_count != 5)
    return TYPE_POISON;
  uint32_t test = child(c, i, 0);
  const char *name = NULL;
  TypeId yes, no;
  if (synth_expr(c, test) == TYPE_POISON)
    return TYPE_POISON;
  if (node(c, test).kind == KIdentifier) {
    Binding *condition = find(c->values, text(c, test));
    if (condition && condition->condition && node(c, condition->condition - 1).kind == KBinaryExpression)
      test = condition->condition - 1;
  }
  if (!guard(c, test, &name, &yes, &no))
    return TYPE_POISON;
  Binding *saved = c->values;
  if (name)
    narrow_binding(c, name, yes);
  if (node(c, test).kind == KBinaryExpression && node(c, test).child_count == 3 &&
      node(c, child(c, test, 1)).kind == KAmpersandAmpersandToken && !narrow_conjunction(c, test, 0))
    return TYPE_POISON;
  if (name && node(c, test).kind == KPropertyAccessExpression && node(c, test).child_count == 3 &&
      node(c, child(c, test, 0)).kind == KIdentifier && node(c, child(c, test, 1)).kind == KQuestionDotToken) {
    TypeId field = synth_expr(c, test);
    if (field != TYPE_POISON)
      push(c, &c->values, format(c->graph.arena, "%s.%s", name, text(c, child(c, test, 2))),
           without(c, without(c, field, TYPE_UNDEFINED), TYPE_NULL), false);
  }
  uint32_t consequent = child(c, i, 2);
  TypeId a = node(c, consequent).kind == KArrayLiteralExpression && !node(c, consequent).child_count ?
      array_of(c, TYPE_NEVER) : expected && node(c, consequent).kind == KObjectLiteralExpression ?
      check_expr(c, consequent, expected, consequent) : synth_expr(c, consequent);
  c->values = saved;
  if (name)
    narrow_binding(c, name, no);
  if (!name && node(c, test).kind == KBinaryExpression && node(c, child(c, test, 1)).kind == KBarBarToken &&
      !narrow_disjunction_false(c, test, 0))
    return TYPE_POISON;
  uint32_t alternate = child(c, i, 4);
  TypeId b = expected && c->graph.types[expected].kind == TYPE_FUNCTION && node(c, alternate).kind == KArrowFunction ?
      contextual_arrow(c, alternate, c->graph.types[expected].signature) :
      expected && node(c, alternate).kind == KConditionalExpression ? conditional(c, alternate, expected) :
      c->graph.types[a].kind == TYPE_ARRAY && node(c, alternate).kind == KArrayLiteralExpression &&
      !node(c, alternate).child_count ? array_of(c, TYPE_NEVER) :
      expected && node(c, alternate).kind == KCallExpression ? check_expr(c, alternate, expected, alternate) : synth_expr(c, alternate);
  c->values = saved;
  if (expected) {
    if (check_type(c, child(c, i, 2), a, expected, false) == TYPE_POISON) {
      decline(c, child(c, i, 2), "unsupported true branch relation");
      return TYPE_POISON;
    }
    if (check_type(c, child(c, i, 4), b, expected, false) == TYPE_POISON) {
      decline(c, alternate, "unsupported false branch relation");
      return TYPE_POISON;
    }
    return expected;
  }
  if (c->graph.types[a].kind == TYPE_ARRAY && c->graph.types[b].kind == TYPE_ARRAY && c->graph.types[a].base == TYPE_NEVER)
    return b;
  const char *left_literal = literal_key(c, a), *right_literal = literal_key(c, b);
  if (left_literal)
    a = string_type(c, TYPE_LITERAL, left_literal);
  if (right_literal)
    b = string_type(c, TYPE_LITERAL, right_literal);
  if (c->graph.types[a].kind == TYPE_ARRAY && c->graph.types[b].kind == TYPE_ARRAY) {
    if (v2_relate(&c->graph, a, b) == REL_TRUE)
      return b;
    if (v2_relate(&c->graph, b, a) == REL_TRUE)
      return a;
  }
  return pair(c, a, b);
}

static Signature *error_constructor(Checker *c) {
  Signature *sig = NEW(c->graph.arena, Signature);
  sig->result = TYPE_EXCEPTION;
  sig->implementation = true;
  sig->parameters = alloc_zero(c->graph.arena, 2 * sizeof(TypeId));
  sig->parameters[sig->count++] = pair(c, TYPE_STRING, TYPE_UNDEFINED);
  if (lib_member(c, "ErrorOptions", "cause")) {
    Property *cause = NEW(c->graph.arena, Property);
    *cause = (Property){"cause", TYPE_UNKNOWN, NULL, true};
    TypeId options = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = cause});
    sig->parameters[sig->count++] = pair(c, options, TYPE_UNDEFINED);
  }
  return sig;
}

#include "jsx.h"

static TypeId synth(Checker *c, uint32_t i) {
  V2AstNode n = node(c, i);
  switch (n.kind) {
  case KJsxElement: case KJsxSelfClosingElement: case KJsxFragment:
    return jsx_element(c, i);
  case KBigIntLiteral:
    if (!c->project->bigint_literals)
      return TYPE_POISON;
    return v2_type(&c->graph, (V2Type){.kind = TYPE_LITERAL, .literal = text(c, i), .fresh = true, .base = TYPE_BIGINT});
  case KNumericLiteral: case KStringLiteral: case KTrueKeyword: case KFalseKeyword:
    return v2_type(&c->graph, (V2Type){.kind = TYPE_LITERAL, .literal = text(c, i), .fresh = true,
      .base = n.kind == KNumericLiteral ? TYPE_NUMBER : n.kind == KStringLiteral ? TYPE_STRING : TYPE_BOOLEAN});
  case KNoSubstitutionTemplateLiteral: return TYPE_STRING;
  case KMetaProperty:
    if (c->in_function && eq(text(c, i), "new.target")) {
      for (uint32_t parent = n.parent; parent != V2_NONE; parent = node(c, parent).parent) {
        if (node(c, parent).kind == KFunctionDeclaration && c->signatures[parent]) {
          TypeId fn = v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = c->signatures[parent]});
          return pair(c, fn, TYPE_UNDEFINED);
        }
        if (node(c, parent).kind == KFunctionExpression || node(c, parent).kind == KMethodDeclaration)
          break;
      }
    }
    return TYPE_POISON;
  case KThisKeyword: return c->self ? c->self : TYPE_POISON;
  case KNullKeyword: return TYPE_NULL;
  case KIdentifier: {
    const char *name = text(c, i);
    Binding *b = find(c->values, name);
    if (!b)
      b = find(c->functions, name);
    if (!b && c->in_function)
      b = find(c->module_literals, name);
    use_binding(c, b);
    if (!b && builtin(c, i, "Function") && global(c, "FunctionConstructor", SYM_TYPE))
      return library_type(c, "FunctionConstructor");
    if (!b && c->in_function && eq(name, "arguments") && global(c, "IArguments", SYM_TYPE))
      return library_type(c, "IArguments");
    if (!b && (eq(name, "Error") || eq(name, "TypeError") || eq(name, "RangeError")) && builtin(c, i, name)) {
      Signature *sig = error_constructor(c);
      return v2_type(&c->graph, (V2Type){.kind = TYPE_CLASS, .signature = sig});
    }
    if (!b && (eq(name, "Map") || eq(name, "Set")) && global(c, name, SYM_VALUE))
      return library_type(c, eq(name, "Map") ? "MapConstructor" : "SetConstructor");
    if (!b && eq(name, "Symbol") && global(c, "Symbol", SYM_VALUE))
      return library_type(c, "SymbolConstructor");
    if (!b && (eq(name, "Object") || eq(name, "Array")) && global(c, name, SYM_VALUE))
      return library_type(c, eq(name, "Object") ? "ObjectConstructor" : "ArrayConstructor");
    if (!b && eq(name, "globalThis") && node(c, i).parent != V2_NONE &&
        node(c, node(c, i).parent).kind == KAsExpression)
      return TYPE_OBJECT;
    if (!b && eq(name, "globalThis"))
      return global_this_type(c);
    if (!b && (eq(name, "window") || eq(name, "self")) && global(c, name, SYM_VALUE))
      return v2_type(&c->graph, (V2Type){.kind = TYPE_LIB, .literal = "Window & typeof globalThis", .base = global_this_type(c)});
    if (!b && eq(name, "fetch") && global(c, name, SYM_VALUE)) {
      TypeId args[] = {TYPE_STRING, TYPE_OBJECT};
      TypeId fn = library_function(c, promise(c, library_type(c, "Response")), 2, args);
      if (fn != TYPE_POISON)
        c->graph.types[fn].signature->required = 1;
      return fn;
    }
    if (!b && builtin(c, i, "document"))
      return dom_element(c, "Document", 0);
    if (!b && eq(name, "navigator") && global(c, name, SYM_VALUE))
      return library_type(c, "Navigator");
    if (!b && eq(name, "undefined"))
      return TYPE_UNDEFINED;
    if (!b && suppressed_line(c, i) && !global(c, name, SYM_VALUE | SYM_TYPE))
      return diagnostic(c, i, 2304, format(c->graph.arena, "Cannot find name '%s'.", name));
    if (!b && eq(name, "crypto") && global(c, name, SYM_VALUE))
      return library_type(c, "Crypto");
    if (!b && (eq(name, "NaN") || eq(name, "Infinity")) && global(c, name, SYM_VALUE))
      return TYPE_NUMBER;
    return b ? b->type : TYPE_POISON;
  }
  case KYieldExpression: {
    if (!c->yielded || !n.child_count || n.child_count > 2)
      return TYPE_POISON;
    TypeId value = synth_expr(c, child(c, i, n.child_count - 1));
    TypeId result = TYPE_UNKNOWN;
    if (n.child_count == 2) {
      V2Type iter = c->graph.types[value];
      if (iter.kind != TYPE_COLLECTION || (!eq(iter.literal, "Generator") && !(c->async && eq(iter.literal, "AsyncGenerator"))))
        return TYPE_POISON;
      value = iter.members[0];
      result = iter.members[1];
    }
    if (c->async)
      value = awaited(c, value);
    return check_type(c, i, value, c->yielded, false) == TYPE_POISON ? TYPE_POISON : result;
  }
  case KSpreadElement: {
    if (n.parent == V2_NONE || node(c, n.parent).kind != KCallExpression)
      return TYPE_POISON;
    TypeId source = synth_expr(c, child(c, i, 0));
    V2Type seq = c->graph.types[bound(c, source)];
    return source == TYPE_ANY ? TYPE_ANY : seq.kind == TYPE_ARRAY ? seq.base : TYPE_POISON;
  }
  case KAwaitExpression:
    return c->async && n.child_count == 1 ? awaited(c, synth_expr(c, child(c, i, 0))) : TYPE_POISON;
  case KFunctionExpression: case KArrowFunction: return closure(c, i);
  case KObjectLiteralExpression: return object_literal(c, i);
  case KArrayLiteralExpression:
    if (!n.child_count)
      return n.parent != V2_NONE && (node(c, n.parent).kind == KReturnStatement ||
          node(c, n.parent).kind == KConditionalExpression || node(c, n.parent).kind == KArrayLiteralExpression || node(c, n.parent).kind == KAsExpression) ? array_of(c, TYPE_NEVER) : TYPE_POISON;
    {
      TypeId element = TYPE_NEVER;
      for (uint32_t j = 0; j < n.child_count; j++) {
        uint32_t expr = child(c, i, j);
        TypeId item;
        if (node(c, expr).kind == KSpreadElement && node(c, expr).child_count == 1) {
          TypeId spread = synth_expr(c, child(c, expr, 0));
          V2Type seq = c->graph.types[bound(c, spread)];
          if (seq.kind == TYPE_DEFERRED && c->graph.types[seq.base].kind == TYPE_ARRAY)
            seq = c->graph.types[seq.base];
          if (spread == TYPE_ANY)
            item = TYPE_ANY;
          else if (seq.kind == TYPE_ARRAY)
            item = seq.base;
          else if (seq.kind == TYPE_UNION)
            item = projection_domain(c, spread, TYPE_NUMBER, 0);
          else if (seq.kind == TYPE_COLLECTION && eq(seq.literal, "Map") && seq.count == 2)
            item = v2_type(&c->graph, (V2Type){.kind = TYPE_TUPLE, .members = seq.members, .count = 2});
          else if (seq.kind == TYPE_COLLECTION && ((eq(seq.literal, "Set") && seq.count == 1) ||
                   (eq(seq.literal, "Iterable") && seq.count)))
            item = seq.members[0];
          else if (seq.kind == TYPE_TUPLE)
            item = v2_union(&c->graph, seq.members, seq.count);
          else
            return TYPE_POISON;
        } else
          item = widen(c, synth_expr(c, expr));
        element = pair(c, element, item);
        if (element == TYPE_POISON)
          return TYPE_POISON;
      }
      return array_of(c, element);
    }
  case KElementAccessExpression: {
    Binding *narrowed = find(c->values, text(c, i));
    return narrowed ? narrowed->type : element(c, i);
  }
  case KNonNullExpression:
    return without(c, without(c, synth_expr(c, child(c, i, 0)), TYPE_UNDEFINED), TYPE_NULL);
  case KParenthesizedExpression: return synth_expr(c, child(c, i, 0));
  case KCallExpression: {
    uint32_t target = child(c, i, 0);
    if (n.child_count == 1 && node(c, target).kind == KParenthesizedExpression && node(c, target).child_count == 1) {
      uint32_t arrow = child(c, target, 0);
      if (node(c, arrow).kind == KArrowFunction && node(c, arrow).child_count == 2 &&
          node(c, child(c, arrow, 0)).kind == KEqualsGreaterThanToken &&
          node(c, child(c, arrow, 1)).kind == KPropertyAccessExpression)
        return synth_expr(c, child(c, arrow, 1));
    }
    if (node(c, target).kind == KSuperKeyword && c->super_ctor) {
      Signature *sig = c->super_ctor;
      if (n.child_count <= sig->required || n.child_count > sig->count + 1)
        return decline(c, i, "unsupported super argument count"), TYPE_POISON;
      for (uint32_t k = 1; k < n.child_count; k++) {
        uint32_t arg = child(c, i, k);
        TypeId expected = sig->parameters[k - 1];
        if (node(c, arg).kind == KObjectLiteralExpression)
          expected = without(c, expected, TYPE_UNDEFINED);
        if (check_expr(c, arg, expected, arg) == TYPE_POISON)
          return TYPE_POISON;
      }
      return TYPE_VOID;
    }
    if (n.child_count >= 2 && node(c, child(c, i, 1)).kind == KQuestionDotToken) {
      TypeId fn = without(c, synth_expr(c, target), TYPE_UNDEFINED);
      Signature *sig = c->graph.types[fn].signature;
      if (!sig || sig->generic || sig->overload || sig->rest || n.child_count - 2 < sig->required ||
          n.child_count - 2 > sig->count)
        return TYPE_POISON;
      for (uint32_t k = 2; k < n.child_count; k++) {
        uint32_t arg = child(c, i, k);
        if (check_expr(c, arg, sig->parameters[k - 2], arg) == TYPE_POISON)
          return TYPE_POISON;
      }
      return pair(c, sig->result, TYPE_UNDEFINED);
    }
    if (node(c, target).kind == KSuperKeyword && c->self && n.child_count == 1 &&
        c->graph.types[c->graph.types[c->self].base].kind == TYPE_COLLECTION)
      return c->self;
    if (n.child_count == 2 && builtin(c, target, "clearTimeout")) {
      TypeId id = synth_expr(c, child(c, i, 1));
      return v2_relate(&c->graph, id, pair(c, TYPE_NUMBER, TYPE_UNDEFINED)) == REL_TRUE ? TYPE_VOID : TYPE_POISON;
    }
    if (n.child_count == 3 && builtin(c, target, "setTimeout"))
      return builtin_call(c, i, target);
    if (n.child_count == 2 && builtin(c, target, "structuredClone"))
      return synth_expr(c, child(c, i, 1));
    if (n.child_count == 3 && builtin(c, target, "parseInt")) {
      uint32_t input = child(c, i, 1), radix = child(c, i, 2);
      if (check_expr(c, input, TYPE_STRING, input) == TYPE_POISON || check_expr(c, radix, TYPE_NUMBER, radix) == TYPE_POISON)
        return TYPE_POISON;
      return TYPE_NUMBER;
    }
    if (n.child_count == 2 && builtin(c, target, "isNaN") && suppressed_line(c, i) &&
        node(c, child(c, i, 1)).kind == KPropertyAccessExpression &&
        synth_expr(c, child(c, i, 1)) == TYPE_DATE) {
      diagnostic(c, child(c, i, 1), 2345, "Argument of type 'Date' is not assignable to parameter of type 'number'.");
      return TYPE_BOOLEAN;
    }
    if (n.child_count == 2 && (builtin(c, target, "isNaN") || builtin(c, target, "parseInt"))) {
      bool parse = eq(text(c, target), "parseInt");
      if (check_expr(c, child(c, i, 1), parse ? TYPE_STRING : TYPE_NUMBER, i) == TYPE_POISON)
        return TYPE_POISON;
      return parse ? TYPE_NUMBER : TYPE_BOOLEAN;
    }
    if ((n.child_count == 2 || n.child_count == 3) && builtin(c, target, "RegExp")) {
      TypeId pattern = widen(c, synth_expr(c, child(c, i, 1)));
      if ((pattern == TYPE_STRING || pattern == TYPE_REGEXP) &&
          (n.child_count == 2 || widen(c, synth_expr(c, child(c, i, 2))) == TYPE_STRING))
        return TYPE_REGEXP;
      return TYPE_POISON;
    }
    if (n.child_count == 2 && builtin(c, target, "Boolean"))
      return synth_expr(c, child(c, i, 1)) != TYPE_POISON ? TYPE_BOOLEAN : TYPE_POISON;
    if (node(c, target).kind == KPropertyAccessExpression || builtin(c, target, "parseFloat") ||
        builtin(c, target, "BigInt") || builtin(c, target, "Array") ||
        builtin(c, target, "String") || builtin(c, target, "Number") || builtin(c, target, "encodeURIComponent") ||
        builtin(c, target, "decodeURIComponent") || builtin(c, target, "btoa") || builtin(c, target, "atob"))
      return builtin_call(c, i, target);
    return call(c, i);
  }
  case KRegularExpressionLiteral:
    return global(c, "RegExp", SYM_TYPE) ? TYPE_REGEXP : TYPE_POISON;
  case KTemplateExpression: return template_expr(c, i);
  case KNewExpression:
    if (n.child_count && node(c, child(c, i, 0)).kind == KIdentifier) {
      Binding *alias = find(c->values, text(c, child(c, i, 0)));
      if (alias && c->graph.types[alias->type].kind == TYPE_LIB &&
          eq(c->graph.types[alias->type].literal, "FunctionConstructor")) {
        use_binding(c, alias);
        for (uint32_t j = 1; j < n.child_count; j++) {
          uint32_t arg = child(c, i, j);
          if (node(c, arg).kind == KSpreadElement) {
            TypeId type = synth_expr(c, child(c, arg, 0));
            if (c->graph.types[type].kind != TYPE_ARRAY || c->graph.types[type].base != TYPE_STRING)
              return TYPE_POISON;
          } else if (check_expr(c, arg, TYPE_STRING, arg) == TYPE_POISON)
            return TYPE_POISON;
        }
        return library_type(c, "Function");
      }
    }
    if (n.child_count && node(c, child(c, i, 0)).kind == KPropertyAccessExpression &&
        eq(text(c, child(c, i, 0)), "Intl.Segmenter") && !find(c->values, "Intl") && active_library(c, "es2022.intl")) {
      if (n.child_count > 3)
        return TYPE_POISON;
      if (n.child_count > 1) {
        TypeId locales = widen(c, synth_expr(c, child(c, i, 1)));
        V2Type type = c->graph.types[locales];
        if (locales != TYPE_STRING && (type.kind != TYPE_LIB || !eq(type.literal, "Intl.LocalesArgument")))
          return TYPE_POISON;
      }
      if (n.child_count == 3) {
        uint32_t options = child(c, i, 2);
        if (node(c, options).kind != KObjectLiteralExpression || node(c, options).child_count != 1)
          return TYPE_POISON;
        uint32_t prop = child(c, options, 0);
        if (node(c, prop).kind != KPropertyAssignment || !eq(text(c, child(c, prop, 0)), "granularity"))
          return TYPE_POISON;
        const char *unit = literal_key(c, synth_expr(c, child(c, prop, 1)));
        if (!unit || (!eq(unit, "word") && !eq(unit, "sentence") && !eq(unit, "grapheme")))
          return TYPE_POISON;
      }
      return v2_type(&c->graph, (V2Type){.kind = TYPE_LIB, .literal = "Intl.Segmenter"});
    }
    if (n.child_count && (node(c, child(c, i, 0)).kind == KPropertyAccessExpression ||
        node(c, child(c, i, 0)).kind == KParenthesizedExpression ||
        (node(c, child(c, i, 0)).kind == KIdentifier && find(c->values, text(c, child(c, i, 0))))) &&
        synth_expr(c, child(c, i, 0)) == TYPE_ANY) {
      for (uint32_t k = 1; k < n.child_count; k++)
        if (synth_expr(c, child(c, i, k)) == TYPE_POISON)
          return TYPE_POISON;
      return TYPE_ANY;
    }
    if (n.child_count && node(c, child(c, i, 0)).kind == KIdentifier) {
      const char *name = text(c, child(c, i, 0));
      if (builtin(c, child(c, i, 0), name)) {
        if (eq(name, "AbortController") && n.child_count == 1)
          return library_type(c, name);
        if (eq(name, "Proxy") && n.child_count == 3 && node(c, child(c, i, 2)).kind == KObjectLiteralExpression) {
          TypeId target = synth_expr(c, child(c, i, 1));
          if (!accepts_argument(c, target, TYPE_OBJECT, 0))
            return TYPE_POISON;
          TypeId handler = proxy_handler(c, target);
          uint32_t value = child(c, i, 2);
          return check_expr(c, value, handler, value) == TYPE_POISON ? TYPE_POISON : target;
        }
        if (eq(name, "Promise") && n.child_count == 2 && node(c, child(c, i, 1)).kind == KIdentifier) {
          TypeId executor = synth_expr(c, child(c, i, 1));
          Signature *fn = c->graph.types[executor].signature;
          if (fn && !fn->generic && !fn->rest && !fn->overload && fn->count == 1) {
            Signature *resolve = c->graph.types[fn->parameters[0]].signature;
            if (resolve && !resolve->generic && !resolve->rest && !resolve->overload && resolve->count == 1 &&
                resolve->result == TYPE_VOID)
              return promise(c, resolve->parameters[0]);
          }
        }
        if (eq(name, "Promise") && (n.child_count == 2 || n.child_count == 3) &&
            node(c, child(c, i, n.child_count - 1)).kind == KArrowFunction) {
          TypeId result = n.child_count == 3 ? annotation(c, child(c, i, 1)) :
              c->graph.types[c->expected].kind == TYPE_PROMISE ? c->graph.types[c->expected].base : TYPE_UNKNOWN;
          if (result == TYPE_POISON)
            return TYPE_POISON;
          TypeId resolve = library_function(c, TYPE_VOID, 1, &result);
          TypeId reject = library_function(c, TYPE_VOID, 1, (TypeId[]){TYPE_ANY});
          c->graph.types[reject].signature->required = 0;
          if (result == TYPE_VOID)
            c->graph.types[resolve].signature->required = 0;
          TypeId executor = library_function(c, TYPE_VOID, 2, (TypeId[]){resolve, reject});
          Binding *outer = c->values;
          TypeId output = promise(c, result);
          if (n.child_count == 3 && n.parent != V2_NONE && node(c, n.parent).kind == KVariableDeclaration &&
              node(c, n.parent).child_count == 2 && node(c, child(c, n.parent, 0)).kind == KIdentifier)
            push(c, &c->values, text(c, child(c, n.parent, 0)), output, false);
          TypeId fn = contextual_arrow(c, child(c, i, n.child_count - 1), c->graph.types[executor].signature);
          c->values = outer;
          return fn == TYPE_POISON ? TYPE_POISON : output;
        }
        if (eq(name, "RegExp") && (n.child_count == 2 || n.child_count == 3)) {
          TypeId pattern = widen(c, synth_expr(c, child(c, i, 1)));
          if ((pattern == TYPE_STRING || pattern == TYPE_REGEXP) &&
              (n.child_count == 2 || widen(c, synth_expr(c, child(c, i, 2))) == TYPE_STRING))
            return TYPE_REGEXP;
          return TYPE_POISON;
        }
        if (eq(name, "Array") && n.child_count == 3 &&
            (node(c, child(c, i, 1)).kind == KTypeReference || node(c, child(c, i, 1)).kind == KArrayType ||
             node(c, child(c, i, 1)).kind == KBigIntKeyword || node(c, child(c, i, 1)).kind == KNumberKeyword ||
             node(c, child(c, i, 1)).kind == KStringKeyword || node(c, child(c, i, 1)).kind == KBooleanKeyword) &&
            widen(c, synth_expr(c, child(c, i, 2))) == TYPE_NUMBER)
          return array_of(c, annotation(c, child(c, i, 1)));
        if (eq(name, "Array") && n.child_count == 2 && widen(c, synth_expr(c, child(c, i, 1))) == TYPE_NUMBER)
          return array_of(c, TYPE_ANY);
        if (eq(name, "Set") && n.child_count == 3 && node(c, child(c, i, 2)).kind == KArrayLiteralExpression) {
          TypeId *item = NEW(c->graph.arena, TypeId);
          *item = annotation(c, child(c, i, 1));
          if (*item == TYPE_POISON)
            return TYPE_POISON;
          uint32_t list = child(c, i, 2);
          for (uint32_t k = 0; k < node(c, list).child_count; k++) {
            uint32_t el = child(c, list, k);
            TypeId actual;
            if (node(c, el).kind == KSpreadElement) {
              TypeId source = synth_expr(c, child(c, el, 0));
              V2Type set = c->graph.types[source];
              if (set.kind != TYPE_COLLECTION || !eq(set.literal, "Set"))
                return TYPE_POISON;
              actual = set.members[0];
            } else {
              actual = synth_expr(c, el);
              const char *value = literal_key(c, actual);
              if (value)
                actual = string_type(c, TYPE_LITERAL, value);
            }
            if (check_type(c, el, actual, *item, false) == TYPE_POISON)
              return TYPE_POISON;
          }
          return v2_type(&c->graph, (V2Type){.kind = TYPE_COLLECTION, .literal = name, .members = item, .count = 1});
        }
        if ((eq(name, "Map") || eq(name, "WeakMap")) && (n.child_count == 3 || n.child_count == 4) &&
            (node(c, child(c, i, 1)).kind == KAnyKeyword || node(c, child(c, i, 1)).kind == KUnknownKeyword ||
             node(c, child(c, i, 1)).kind == KTypeReference || node(c, child(c, i, 1)).kind == KUnionType ||
             node(c, child(c, i, 1)).kind == KStringKeyword || node(c, child(c, i, 1)).kind == KNumberKeyword)) {
          TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
          args[0] = annotation(c, child(c, i, 1));
          args[1] = annotation(c, child(c, i, 2));
          if (args[0] == TYPE_POISON || args[1] == TYPE_POISON ||
              (eq(name, "WeakMap") && v2_relate(&c->graph, args[0], TYPE_OBJECT) != REL_TRUE))
            return TYPE_POISON;
          if (n.child_count == 4 && node(c, child(c, i, 3)).kind == KArrayLiteralExpression) {
            TypeId entry = v2_type(&c->graph, (V2Type){.kind = TYPE_TUPLE, .members = args, .count = 2});
            uint32_t list = child(c, i, 3);
            if (entry == TYPE_POISON || check_expr(c, list, array_of(c, entry), list) == TYPE_POISON)
              return TYPE_POISON;
          } else if (n.child_count == 4) {
            TypeId entries = synth_expr(c, child(c, i, 3));
            V2Type list = c->graph.types[entries], item = c->graph.types[list.base];
            if (list.kind != TYPE_ARRAY || item.kind != TYPE_TUPLE || item.count != 2 ||
                v2_relate(&c->graph, item.members[0], args[0]) != REL_TRUE ||
                v2_relate(&c->graph, item.members[1], args[1]) != REL_TRUE)
              return TYPE_POISON;
          }
          return v2_type(&c->graph, (V2Type){.kind = TYPE_COLLECTION, .literal = name, .members = args, .count = 2});
        }
        if ((eq(name, "Set") || eq(name, "Map") || eq(name, "WeakMap") || eq(name, "WeakSet")) &&
            n.child_count <= 2) {
          uint32_t count = eq(name, "Set") || eq(name, "WeakSet") ? 1 : 2;
          TypeId *args = alloc_zero(c->graph.arena, count * sizeof *args);
          args[0] = count == 1 ? TYPE_UNKNOWN : TYPE_ANY;
          if (count == 2)
            args[1] = TYPE_ANY;
          if (n.child_count == 2 && count == 1 && eq(name, "Set") &&
              (node(c, child(c, i, 1)).kind == KStringKeyword || node(c, child(c, i, 1)).kind == KNumberKeyword ||
               node(c, child(c, i, 1)).kind == KTypeReference || node(c, child(c, i, 1)).kind == KUnionType)) {
            args[0] = annotation(c, child(c, i, 1));
            if (args[0] == TYPE_POISON)
              return TYPE_POISON;
          } else if (n.child_count == 2) {
            TypeId input = synth_expr(c, child(c, i, 1));
            V2Type src = c->graph.types[input];
            if (src.kind == TYPE_ARRAY && count == 1)
              args[0] = src.base;
            else if (src.kind == TYPE_ARRAY && count == 2 && c->graph.types[src.base].kind == TYPE_TUPLE &&
                     c->graph.types[src.base].count == 2)
              args = c->graph.types[src.base].members;
            else if (src.kind == TYPE_COLLECTION && eq(src.literal, name))
              args = src.members;
            else if (input != TYPE_ANY)
              return TYPE_POISON;
          }
          return v2_type(&c->graph, (V2Type){.kind = TYPE_COLLECTION, .literal = name,
              .members = args, .count = count});
        }
        if (n.child_count == 2 && (eq(name, "CompressionStream") || eq(name, "DecompressionStream"))) {
          uint32_t arg = child(c, i, 1);
          TypeId format = library_strings(c, "CompressionFormat");
          return check_expr(c, arg, format, arg) == TYPE_POISON ? TYPE_POISON : library_type(c, name);
        }
        if (eq(name, "URL") && n.child_count == 2 && widen(c, synth_expr(c, child(c, i, 1))) == TYPE_STRING)
          return library_type(c, name);
        if (eq(name, "Headers") && n.child_count == 2) {
          TypeId input = without(c, synth_expr(c, child(c, i, 1)), TYPE_UNDEFINED);
          V2Type dict = c->graph.types[input];
          if (dict.kind == TYPE_RECORD && dict.base == TYPE_STRING)
            return library_type(c, name);
          return TYPE_POISON;
        }
        if (codec(name) && n.child_count == 1)
          return library_type(c, name);
        if (eq(name, "TextDecoder") && (n.child_count == 2 || n.child_count == 3)) {
          if (widen(c, synth_expr(c, child(c, i, 1))) != TYPE_STRING)
            return TYPE_POISON;
          if (n.child_count == 3) {
            TypeId options = synth_expr(c, child(c, i, 2));
            if (c->graph.types[options].kind != TYPE_RECORD)
              return TYPE_POISON;
            for (Property *p = c->graph.types[options].properties; p; p = p->next)
              if (p->type != TYPE_BOOLEAN || (!eq(p->name, "fatal") && !eq(p->name, "ignoreBOM")))
                return TYPE_POISON;
          }
          return library_type(c, name);
        }
        if (n.child_count == 2 && (eq(name, "Number") || eq(name, "Boolean") || eq(name, "String"))) {
          TypeId arg = widen(c, synth_expr(c, child(c, i, 1)));
          if ((arg == TYPE_NUMBER && eq(name, "Number")) || (arg == TYPE_BOOLEAN && eq(name, "Boolean")) ||
              (arg == TYPE_STRING && eq(name, "String")))
            return library_type(c, name);
        }
        if ((eq(name, "File") && n.child_count == 4) || (eq(name, "Blob") && n.child_count == 3)) {
          TypeId parts = synth_expr(c, child(c, i, 1));
          V2Type list = c->graph.types[parts], item = c->graph.types[list.base];
          if (list.kind != TYPE_ARRAY || item.kind != TYPE_LIB || (!eq(item.literal, "File") && !eq(item.literal, "Blob")) ||
              (n.child_count == 4 && widen(c, synth_expr(c, child(c, i, 2))) != TYPE_STRING))
            return TYPE_POISON;
          TypeId options = synth_expr(c, child(c, i, n.child_count - 1));
          Property *field = member(c->graph.types[options], "type");
          if (field && !field->next && field == c->graph.types[options].properties && widen(c, field->type) == TYPE_STRING)
            return library_type(c, name);
          return TYPE_POISON;
        }
        if (eq(name, "DataView") && n.child_count >= 2 && n.child_count <= 4) {
          for (uint32_t k = 2; k < n.child_count; k++)
            if (widen(c, synth_expr(c, child(c, i, k))) != TYPE_NUMBER)
              return TYPE_POISON;
          TypeId buffer = synth_expr(c, child(c, i, 1));
          return c->graph.types[buffer].kind == TYPE_LIB && eq(c->graph.types[buffer].literal, "ArrayBuffer") ?
              library_type(c, name) : TYPE_POISON;
        }
        if (numeric_array(name) && n.child_count == 1)
          return library_type(c, name);
        if (binary_view(name) && n.child_count == 2) {
          TypeId arg = widen(c, synth_expr(c, child(c, i, 1)));
          if (arg == TYPE_NUMBER || arg == TYPE_ANY || (numeric_array(name) && c->graph.types[arg].kind == TYPE_ARRAY &&
              v2_relate(&c->graph, c->graph.types[arg].base, TYPE_NUMBER) == REL_TRUE) || (eq(name, "Uint8Array") && c->graph.types[arg].kind == TYPE_LIB &&
              binary_view(c->graph.types[arg].literal)))
            return library_type(c, name);
          return TYPE_POISON;
        }
      }
      Binding *value = find(c->values, name);
      if (value && c->graph.types[value->type].construct) {
        use_binding(c, value);
        Signature *sig = c->graph.types[c->graph.types[value->type].construct].signature;
        if (!sig || sig->generic || sig->overload || sig->rest || n.child_count <= sig->required ||
            n.child_count > sig->count + 1)
          return TYPE_POISON;
        for (uint32_t k = 1; k < n.child_count; k++) {
          TypeId actual = synth_expr(c, child(c, i, k));
          TypeId expected = sig->parameters[k - 1];
          V2Type domain = c->graph.types[expected], input = c->graph.types[actual];
          if (input.kind == TYPE_ARRAY && domain.kind == TYPE_COLLECTION && eq(domain.literal, "Iterable") &&
              domain.count && accepts_argument(c, input.base, domain.members[0], 0))
            continue;
          if (!accepts_argument(c, actual, expected, 0))
            return TYPE_POISON;
        }
        return sig->result;
      }
      if (value && c->graph.types[value->type].kind == TYPE_UNION) {
        use_binding(c, value);
        V2Type choices = c->graph.types[value->type];
        TypeId result = TYPE_NEVER;
        for (uint32_t k = 0; k < choices.count; k++) {
          V2Type ctor = c->graph.types[choices.members[k]];
          Signature *sig = ctor.signature;
          if (ctor.kind != TYPE_CLASS || !sig || sig->overload || sig->parameter || sig->rest ||
              n.child_count <= sig->required || n.child_count > sig->count + 1)
            return TYPE_POISON;
          for (uint32_t j = 1; j < n.child_count; j++) {
            uint32_t arg = child(c, i, j);
            if (check_expr(c, arg, sig->parameters[j - 1], arg) == TYPE_POISON)
              return TYPE_POISON;
          }
          result = pair(c, result, sig->result);
        }
        return result;
      }
      if (value && c->graph.types[value->type].kind == TYPE_CLASS) {
        use_binding(c, value);
        Signature *ctor = c->graph.types[value->type].signature;
        if (ctor->abstract)
          return decline(c, i, "abstract class construction"), TYPE_POISON;
        V2Type cls = c->graph.types[ctor->result];
        if (cls.parameter_count && n.child_count == 1 + cls.parameter_count + ctor->count) {
          TypeId instance = instantiate_record(c, ctor->result, i, NULL);
          if (instance == TYPE_POISON)
            return TYPE_POISON;
          for (uint32_t k = 0; k < ctor->count; k++) {
            uint32_t arg = child(c, i, 1 + cls.parameter_count + k);
            TypeId expected = ctor->parameters[k];
            for (uint32_t j = 0; j < cls.parameter_count; j++)
              if (expected == cls.parameters[j]) {
                expected = annotation(c, child(c, i, j + 1));
                break;
              }
            if (check_expr(c, arg, expected, arg) == TYPE_POISON)
              return TYPE_POISON;
          }
          return instance;
        }
        if (cls.parameter_count > 1 && n.child_count == ctor->count + 1) {
          TypeMapper *map = alloc_zero(c->graph.arena, cls.parameter_count * sizeof *map);
          V2Type context = c->graph.types[c->expected];
          if (context.kind == TYPE_UNION)
            for (uint32_t k = 0; k < context.count; k++) {
              V2Type arm = c->graph.types[context.members[k]];
              if (arm.kind == TYPE_APPLICATION && arm.base == ctor->result) {
                context = arm;
                break;
              }
            }
          for (uint32_t j = 0; j < cls.parameter_count; j++)
            map[j] = (TypeMapper){cls.parameters[j],
                c->expected == ctor->result ? cls.parameters[j] :
                context.kind == TYPE_APPLICATION && context.base == ctor->result ? context.members[j] : 0,
                j + 1 < cls.parameter_count ? &map[j + 1] : NULL};
          for (uint32_t k = 0; k < ctor->count; k++) {
            TypeId actual = synth_expr(c, child(c, i, k + 1));
            if (actual == TYPE_POISON || !infer_argument(c, map, ctor->parameters[k], actual, 0)) {
              return TYPE_POISON;
            }
          }
          TypeId *args = alloc_zero(c->graph.arena, cls.parameter_count * sizeof *args);
          for (uint32_t j = 0; j < cls.parameter_count; j++) {
            if (!map[j].argument)
              map[j].argument = context.kind == TYPE_APPLICATION && context.base == ctor->result ?
                  context.members[j] : TYPE_UNKNOWN;
            args[j] = map[j].argument;
          }
          bool identity = true;
          for (uint32_t j = 0; j < cls.parameter_count; j++)
            identity &= args[j] == cls.parameters[j];
          if (identity)
            return ctor->result;
          return cls.lazy ? v2_type(&c->graph, (V2Type){.kind = TYPE_APPLICATION, .base = ctor->result,
              .members = args, .count = cls.parameter_count}) : v2_instantiate(&c->graph, ctor->result, map[0]);
        }
        if (cls.parameter_count > 1)
          return TYPE_POISON;
        if (n.child_count > ctor->count + 1 || n.child_count <= ctor->required)
          return TYPE_POISON;
        return contextual_call(c, i, c->expected);
      }
    }
    if (n.child_count == 3 && (builtin(c, child(c, i, 0), "Error") || builtin(c, child(c, i, 0), "TypeError") ||
        builtin(c, child(c, i, 0), "RangeError"))) {
      Signature *sig = error_constructor(c);
      uint32_t msg = child(c, i, 1), opts = child(c, i, 2);
      if (sig->count != 2 || check_expr(c, msg, sig->parameters[0], msg) == TYPE_POISON ||
          check_expr(c, opts, node(c, opts).kind == KObjectLiteralExpression ?
              without(c, sig->parameters[1], TYPE_UNDEFINED) : sig->parameters[1], opts) == TYPE_POISON)
        return TYPE_POISON;
      return TYPE_EXCEPTION;
    }
    if (n.child_count == 1 && builtin(c, child(c, i, 0), "Error"))
      return TYPE_EXCEPTION;
    if (n.child_count == 1 && builtin(c, child(c, i, 0), "Date"))
      return TYPE_DATE;
    if (n.child_count == 1 && synth_expr(c, child(c, i, 0)) == TYPE_CONSTRUCTOR)
      return TYPE_ANY;
    if (n.child_count == 2 && builtin(c, child(c, i, 0), "Date")) {
      TypeId arg = widen(c, synth_expr(c, child(c, i, 1)));
      if (arg == TYPE_UNKNOWN && suppressed_line(c, i)) {
        diagnostic(c, i, 2769, "No overload matches this call.");
        return TYPE_DATE;
      }
      return arg == TYPE_STRING || arg == TYPE_NUMBER || arg == TYPE_ANY ? TYPE_DATE : TYPE_POISON;
    }
    if (n.child_count == 2 && (builtin(c, child(c, i, 0), "Error") || builtin(c, child(c, i, 0), "TypeError") ||
        builtin(c, child(c, i, 0), "RangeError")) &&
        check_expr(c, child(c, i, 1), TYPE_STRING, child(c, i, 1)) != TYPE_POISON)
      return TYPE_EXCEPTION;
    return TYPE_POISON;
  case KDeleteExpression: {
    uint32_t target = child(c, i, 0);
    if (node(c, target).kind != KElementAccessExpression && node(c, target).kind != KPropertyAccessExpression)
      return TYPE_POISON;
    TypeId value = synth_expr(c, target);
    V2Type entry = c->graph.types[value];
    if (value != TYPE_POISON && node(c, target).kind == KElementAccessExpression && node(c, target).child_count == 2) {
      TypeId base = synth_expr(c, child(c, target, 0));
      V2Type dict = c->graph.types[expand_alias(c, base)];
      if (dict.kind == TYPE_ARRAY && !dict.readonly)
        return TYPE_BOOLEAN;
      if (dict.kind == TYPE_RECORD && dict.base && !dict.properties && !dict.readonly && !dict.signature)
        return TYPE_BOOLEAN;
    }
    if (entry.kind == TYPE_INDEXED && c->graph.types[entry.parameter].kind == TYPE_PARAMETER &&
        c->graph.types[entry.parameter].parameter == entry.base)
      return TYPE_BOOLEAN;
    if (entry.kind == TYPE_INDEXED && entry.default_type)
      value = entry.default_type;
    return v2_relate(&c->graph, TYPE_UNDEFINED, value) == REL_TRUE ? TYPE_BOOLEAN : TYPE_POISON;
  }
  case KVoidExpression:
    return n.child_count == 1 && synth_expr(c, child(c, i, 0)) != TYPE_POISON ? TYPE_UNDEFINED : TYPE_POISON;
  case KTypeOfExpression: {
    uint32_t operand = child(c, i, 0);
    if (node(c, operand).kind == KIdentifier && builtin(c, operand, text(c, operand)))
      return TYPE_STRING;
    if (node(c, operand).kind == KElementAccessExpression && node(c, operand).child_count == 2 &&
        eq(text(c, child(c, operand, 0)), "globalThis") && !find(c->values, "globalThis")) {
      TypeId key = synth_expr(c, child(c, operand, 1));
      V2Type names = c->graph.types[key];
      for (uint32_t k = 0; k < (names.kind == TYPE_UNION ? names.count : 1); k++) {
        const char *name = literal_key(c, names.kind == TYPE_UNION ? names.members[k] : key);
        if (!name || !global(c, name, SYM_VALUE))
          return TYPE_POISON;
      }
      return TYPE_STRING;
    }
    return synth_expr(c, child(c, i, 0)) == TYPE_POISON ? TYPE_POISON : TYPE_STRING;
  }
  case KPostfixUnaryExpression:
    return mutable_number(c, child(c, i, 0)) ? TYPE_NUMBER : TYPE_POISON;
  case KPrefixUnaryExpression:
    if (!strncmp(text(c, i), "++", 2) || !strncmp(text(c, i), "--", 2))
      return mutable_number(c, child(c, i, 0)) ? TYPE_NUMBER : TYPE_POISON;
    if (*text(c, i) == '+' && text(c, i)[1] != '+') {
      TypeId value = synth_expr(c, child(c, i, 0));
      if (value == TYPE_DATE || v2_relate(&c->graph, value, pair(c, TYPE_STRING, TYPE_NUMBER)) == REL_TRUE)
        return TYPE_NUMBER;
    }
    if (*text(c, i) == '~') {
      TypeId base = widen(c, synth_expr(c, child(c, i, 0)));
      return base == TYPE_NUMBER || base == TYPE_BIGINT ? base : TYPE_POISON;
    }
    if (*text(c, i) == '-') {
      uint32_t value = child(c, i, 0);
      TypeId base = widen(c, synth_expr(c, value));
      if (base != TYPE_NUMBER && base != TYPE_BIGINT)
        return TYPE_POISON;
      if (node(c, value).kind == KNumericLiteral || node(c, value).kind == KBigIntLiteral)
        return v2_type(&c->graph, (V2Type){.kind = TYPE_LITERAL, .literal = format(c->graph.arena, "-%s", text(c, value)),
            .fresh = true, .base = base});
      return base;
    }
    return *text(c, i) == '!' && synth_expr(c, child(c, i, 0)) != TYPE_POISON ? TYPE_BOOLEAN : TYPE_POISON;
  case KConditionalExpression: return conditional(c, i, 0);
  case KAsExpression: case KSatisfiesExpression: {
    if (n.child_count != 2)
      return TYPE_POISON;
    uint32_t operand = child(c, i, 0);
    if (n.kind == KAsExpression && eq(text(c, child(c, i, 1)), "const") &&
        node(c, operand).kind == KObjectLiteralExpression) {
      V2Type shape = {.kind = TYPE_RECORD};
      Property **tail = &shape.properties;
      for (uint32_t k = 0; k < node(c, operand).child_count; k++) {
        uint32_t prop = child(c, operand, k);
        if (node(c, prop).kind != KPropertyAssignment || node(c, prop).child_count != 2 ||
            node(c, child(c, prop, 0)).kind != KIdentifier)
          return TYPE_POISON;
        uint32_t init = child(c, prop, 1);
        const char *name = text(c, child(c, prop, 0));
        if (member(shape, name) || (node(c, init).kind != KStringLiteral && node(c, init).kind != KNumericLiteral &&
            node(c, init).kind != KTrueKeyword && node(c, init).kind != KFalseKeyword &&
            node(c, init).kind != KAsExpression))
          return TYPE_POISON;
        const char *str = node(c, init).kind == KStringLiteral ? slice(c, init, 1, 1) : NULL;
        TypeId type = str ? string_type(c, TYPE_LITERAL, str) : synth_expr(c, init);
        if (type == TYPE_POISON || (node(c, init).kind != KAsExpression && c->graph.types[type].kind != TYPE_LITERAL))
          return TYPE_POISON;
        Property *p = NEW(c->graph.arena, Property);
        *p = (Property){.name = name, .type = type, .readonly = true};
        *tail = p;
        tail = &p->next;
      }
      return v2_type(&c->graph, shape);
    }
    if (n.kind == KAsExpression && eq(text(c, child(c, i, 1)), "const") &&
        (node(c, operand).kind == KTrueKeyword || node(c, operand).kind == KFalseKeyword ||
         node(c, operand).kind == KStringLiteral || node(c, operand).kind == KNumericLiteral)) {
      if (node(c, operand).kind == KStringLiteral) {
        const char *value = slice(c, operand, 1, 1);
        return value ? string_type(c, TYPE_LITERAL, value) : TYPE_POISON;
      }
      TypeId literal = synth_expr(c, operand);
      if (literal == TYPE_POISON)
        return literal;
      c->graph.types[literal].fresh = false;
      return literal;
    }
    if (n.kind == KAsExpression && eq(text(c, child(c, i, 1)), "const") &&
        node(c, child(c, i, 0)).kind == KArrayLiteralExpression) {
      uint32_t list = child(c, i, 0);
      uint32_t count = node(c, list).child_count;
      TypeId *items = alloc_zero(c->graph.arena, (count + 1) * sizeof *items);
      bool strings = true;
      for (uint32_t k = 0; k < count; k++) {
        uint32_t item = child(c, list, k);
        if (node(c, item).kind == KStringLiteral) {
          const char *value = slice(c, item, 1, 1);
          if (!value)
            return TYPE_POISON;
          items[k] = string_type(c, TYPE_LITERAL, value);
        } else {
          strings = false;
          if (node(c, item).kind == KSpreadElement || node(c, item).kind == KObjectLiteralExpression ||
              node(c, item).kind == KArrayLiteralExpression)
            return TYPE_POISON;
          items[k] = synth_expr(c, item);
        }
        if (items[k] == TYPE_POISON)
          return TYPE_POISON;
      }
      if (!strings)
        return v2_type(&c->graph, (V2Type){.kind = TYPE_TUPLE, .readonly = true, .members = items, .count = count});
      TypeId type = count ? v2_union(&c->graph, items, count) : TYPE_NEVER;
      return type == TYPE_POISON ? TYPE_POISON :
          v2_type(&c->graph, (V2Type){.kind = TYPE_ARRAY, .readonly = true, .base = type});
    }
    if (n.kind == KAsExpression && builtin(c, child(c, i, 0), "Error") &&
        node(c, child(c, i, 1)).kind == KTypeLiteral) {
      TypeId asserted = annotation(c, child(c, i, 1));
      if (asserted == TYPE_POISON || c->graph.types[asserted].base || c->graph.types[asserted].signature)
        return TYPE_POISON;
      for (Property *p = c->graph.types[asserted].properties; p; p = p->next)
        if (!p->optional || lib_member(c, "ErrorConstructor", p->name))
          return TYPE_POISON;
      return asserted;
    }
    if (n.kind == KAsExpression && n.parent != V2_NONE && node(c, n.parent).kind == KVariableDeclaration &&
        node(c, n.parent).child_count == 2 && node(c, child(c, n.parent, 0)).kind == KIdentifier &&
        node(c, operand).kind == KParenthesizedExpression && node(c, operand).child_count == 1 &&
        node(c, child(c, operand, 0)).kind == KArrowFunction && node(c, child(c, i, 1)).kind == KTypeReference) {
      TypeId asserted = annotation(c, child(c, i, 1));
      TypeId target = resolve_context(c, asserted);
      Signature *sig = c->graph.types[target].signature;
      if (sig && sig->rest && c->graph.types[target].kind == TYPE_RECORD) {
        Binding *outer = c->values;
        push(c, &c->values, text(c, child(c, n.parent, 0)), target, false);
        TypeId actual = synth_expr(c, operand);
        c->values = outer;
        Signature *fn = c->graph.types[actual].signature;
        if (!fn || !fn->rest || fn->count != 1 || sig->count != 1 ||
            !accepts_argument(c, sig->parameters[0], fn->parameters[0], 0) ||
            (sig->result != TYPE_VOID && !accepts_argument(c, fn->result, sig->result, 0)))
          return TYPE_POISON;
        c->graph.types[target].asserted_type = asserted;
        return target;
      }
    }
    if (n.kind == KAsExpression && node(c, child(c, i, 1)).kind == KIntersectionType &&
        node(c, operand).kind == KParenthesizedExpression && n.parent != V2_NONE &&
        node(c, n.parent).kind == KVariableDeclaration && node(c, child(c, n.parent, 0)).kind == KIdentifier) {
      uint32_t expr = child(c, operand, 0);
      if (node(c, expr).kind == KBinaryExpression && node(c, child(c, expr, 1)).kind == KQuestionQuestionToken &&
          node(c, child(c, expr, 2)).kind == KObjectLiteralExpression) {
        TypeId target = concrete_record(c, annotation(c, child(c, i, 1)), 0);
        TypeId input = synth_expr(c, child(c, expr, 0));
        TypeId present = without(c, without(c, input, TYPE_UNDEFINED), TYPE_NULL);
        if (target == TYPE_POISON || !compatible_assertion(c, present, target))
          return TYPE_POISON;
        Binding *outer = c->values;
        push(c, &c->values, text(c, child(c, n.parent, 0)), target, false);
        TypeId result = check_expr(c, child(c, expr, 2), target, i);
        c->values = outer;
        return result == TYPE_POISON ? result : target;
      }
    }
    TypeId value = synth_expr(c, child(c, i, 0)), target = annotation(c, child(c, i, 1));
    if (value == TYPE_POISON || target == TYPE_POISON)
      return TYPE_POISON;
    if (n.kind == KAsExpression && c->graph.types[value].kind == TYPE_DEFERRED &&
        c->graph.types[value].parameter && expand_alias(c, value) == TYPE_ANY)
      return target;
    if (n.kind == KAsExpression && node(c, operand).kind == KStringLiteral) {
      const char *key = literal_key(c, value);
      if (key && v2_relate(&c->graph, string_type(c, TYPE_LITERAL, key), target) == REL_TRUE)
        return target;
    }
    if (n.kind == KAsExpression && c->graph.types[target].kind == TYPE_PARAMETER &&
        bound(c, target) == TYPE_UNKNOWN && (value == TYPE_NUMBER || value == TYPE_STRING || value == TYPE_BOOLEAN))
      return target;
    if (n.kind == KAsExpression && c->graph.types[target].kind == TYPE_PARAMETER &&
        bound(c, target) == keys(c) && v2_relate(&c->graph, value, keys(c)) == REL_TRUE)
      return target;
    if (n.kind == KAsExpression && c->graph.types[value].kind == TYPE_FUNCTION &&
        c->graph.types[target].kind == TYPE_FUNCTION) {
      Signature *from = c->graph.types[value].signature, *to = c->graph.types[target].signature;
      if (from->count == 1 && to->count == 1 && from->parameters[0] == TYPE_ANY &&
          from->result == TYPE_BOOLEAN && to->result == TYPE_BOOLEAN && to->predicate)
        return target;
    }
    if (n.kind == KAsExpression && c->graph.types[value].kind == TYPE_RECORD &&
        c->graph.types[target].kind == TYPE_RECORD && (accepts_argument(c, value, target, 0) ||
        accepts_argument(c, target, value, 0)))
      return target;
    if (n.kind == KAsExpression && c->graph.types[value].kind == TYPE_RECORD &&
        c->graph.types[target].kind == TYPE_DEFERRED && c->graph.types[target].parameter) {
      V2Type alias = c->graph.types[c->graph.types[target].parameter];
      V2Type body = c->graph.types[alias.base];
      if (body.base == TYPE_OBJECT && !c->graph.types[value].properties &&
          (!c->graph.types[value].base || c->graph.types[value].base == TYPE_UNKNOWN))
        return target;
    }
    if (n.kind == KAsExpression && c->graph.types[value].kind == TYPE_PARAMETER &&
        c->graph.types[target].kind == TYPE_DEFERRED && c->graph.types[target].parameter) {
      V2Type ref = c->graph.types[target];
      V2Type alias = c->graph.types[ref.parameter];
      if (alias.kind == TYPE_ALIAS && alias.parameters && ref.aliasCount == 2 && ref.aliasTypeArguments[1] == TYPE_ANY &&
          c->graph.types[alias.base].conditional)
        return target;
    }
    if (n.kind == KAsExpression && value == TYPE_UNDEFINED && c->graph.types[target].kind == TYPE_PARAMETER &&
        bound(c, target) == TYPE_UNKNOWN)
      return target;
    if (n.kind == KAsExpression && c->graph.types[target].kind == TYPE_PARAMETER &&
        v2_relate(&c->graph, value, bound(c, target)) == REL_TRUE &&
        v2_relate(&c->graph, bound(c, target), widen(c, value)) == REL_TRUE)
      return target;
    if (n.kind == KAsExpression && c->graph.types[target].kind == TYPE_PARAMETER && omitted_keys(c, value, target))
      return target;
    if (n.kind == KAsExpression && (c->graph.types[value].kind == TYPE_APPLICATION ||
        c->graph.types[target].kind == TYPE_APPLICATION || c->graph.types[target].kind == TYPE_UNION)) {
      V2Type from = c->graph.types[value], dest = c->graph.types[target];
      if (from.kind == TYPE_APPLICATION && from.count == 1 && dest.kind == TYPE_UNION &&
          c->graph.types[from.members[0]].kind == TYPE_PARAMETER && bound(c, from.members[0]) == TYPE_UNKNOWN &&
          suppressed_line(c, i)) {
        bool unrelated = false, overlap = false;
        for (uint32_t j = 0; j < dest.count; j++) {
          V2Type arm = c->graph.types[dest.members[j]];
          if (arm.kind == TYPE_APPLICATION && arm.base == from.base && arm.count == 1 &&
              c->graph.types[arm.members[0]].kind == TYPE_PARAMETER && bound(c, arm.members[0]) == TYPE_UNKNOWN &&
              arm.members[0] != from.members[0] && c->graph.types[c->graph.types[from.base].parameters[0]].variance == VAR_OUT)
            unrelated = true;
          else if (!conflicting_field(c, from, arm))
            overlap = true;
        }
        if (unrelated && !overlap) {
          diagnostic(c, i, 2352, "Conversion between unrelated type parameters.");
          return target;
        }
      }
      if (from.kind == TYPE_APPLICATION && dest.kind == TYPE_APPLICATION && from.base == dest.base &&
          from.count == 1 && dest.count == 1 && c->graph.types[from.members[0]].kind == TYPE_PARAMETER &&
          c->graph.types[c->graph.types[from.base].parameters[0]].variance == VAR_OUT) {
        TypeId arg = from.members[0], result = dest.members[0];
        V2Type out = c->graph.types[result];
        if ((bound(c, arg) == TYPE_UNKNOWN && (result == TYPE_BOOLEAN || result == TYPE_STRING || result == TYPE_NUMBER)) ||
            (out.kind == TYPE_DEFERRED && out.literal && eq(out.literal, "Awaited") && out.aliasCount == 1 &&
             out.aliasTypeArguments[0] == arg))
          return target;
        if (arg != result && out.kind == TYPE_PARAMETER && out.base == TYPE_UNKNOWN && bound(c, arg) == TYPE_UNKNOWN &&
            suppressed_line(c, i)) {
          diagnostic(c, i, 2352, "Conversion between unrelated type parameters.");
          return target;
        }
      }
      if (accepts_argument(c, value, target, 0) || satisfies_constraint(c, value, target, 0))
        return target;
      V2Type to = c->graph.types[expand_alias(c, target)];
      bool disjoint = to.kind == TYPE_APPLICATION || to.kind == TYPE_UNION;
      for (uint32_t j = 0; j < (to.kind == TYPE_UNION ? to.count : 1); j++) {
        TypeId part = to.kind == TYPE_UNION ? to.members[j] : target;
        if (accepts_argument(c, part, value, 0) || satisfies_constraint(c, part, value, 0))
          return target;
        bool conflict = false;
        V2Type source = c->graph.types[value];
        for (Property *p = source.properties; p; p = p->next) {
          Property *q = instance_member(c, part, p->name);
          if (!q || q->optional || q->owner || p->owner)
            continue;
          V2Type left = c->graph.types[without(c, p->type, TYPE_UNDEFINED)], right = c->graph.types[q->type];
          if ((left.kind == TYPE_LITERAL && right.kind == TYPE_LITERAL && left.base == right.base && !eq(left.literal, right.literal)) ||
              (p->type == TYPE_UNDEFINED && right.kind == TYPE_DEFERRED && right.trailing_rest))
            conflict = true;
        }
        disjoint &= conflict;
      }
      if (disjoint && suppressed_line(c, i)) {
        diagnostic(c, i, 2352, "Conversion between types with incompatible required properties.");
        return target;
      }
    }
    if (n.kind == KAsExpression && target == TYPE_NEVER)
      return target;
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
    if (op == KCommaToken && node(c, i).parent != V2_NONE && node(c, node(c, i).parent).kind == KForStatement &&
        node(c, left).kind == KPostfixUnaryExpression && synth_expr(c, left) != TYPE_POISON)
      return synth_expr(c, right);
    if (op == KEqualsToken && node(c, left).kind == KObjectLiteralExpression) {
      TypeId source = synth_expr(c, right);
      for (uint32_t k = 0; k < node(c, left).child_count; k++) {
        uint32_t prop = child(c, left, k);
        if (node(c, prop).kind != KShorthandPropertyAssignment || node(c, prop).child_count != 1)
          return TYPE_POISON;
        uint32_t id = child(c, prop, 0);
        Binding *b = find(c->values, text(c, id));
        TypeId value = project_property(c, source, text(c, id), 0);
        if (!b || !b->writable || check_type(c, id, value, b->assignment_type ? b->assignment_type : b->type, false) == TYPE_POISON)
          return TYPE_POISON;
        flow(c, FLOW_ASSIGN, i, NULL);
      }
      return source;
    }
    if (op == KEqualsToken && node(c, left).kind == KArrayLiteralExpression &&
        (node(c, right).kind == KIdentifier || node(c, right).kind == KAsExpression ||
         node(c, right).kind == KAwaitExpression || node(c, right).kind == KCallExpression)) {
      TypeId source = synth_expr(c, right);
      V2Type array = c->graph.types[source];
      if (array.kind != TYPE_ARRAY && (array.kind != TYPE_TUPLE || array.count < node(c, left).child_count))
        return TYPE_POISON;
      for (uint32_t k = 0; k < node(c, left).child_count; k++) {
        uint32_t target = child(c, left, k);
        Binding *b = find(c->values, text(c, target));
        if (node(c, target).kind != KIdentifier || !b || !b->writable ||
            check_type(c, target, array.kind == TYPE_TUPLE ? array.members[k] : array.base, b->type, false) == TYPE_POISON)
          return TYPE_POISON;
        flow(c, FLOW_ASSIGN, i, NULL);
      }
      return source;
    }
    if (op == KEqualsToken && node(c, left).kind == KArrayLiteralExpression && node(c, right).kind == KArrayLiteralExpression &&
        node(c, left).child_count == node(c, right).child_count) {
      for (uint32_t k = 0; k < node(c, left).child_count; k++)
        if (assignment(c, i, child(c, left, k), child(c, right, k), false) == TYPE_POISON)
          return TYPE_POISON;
      return synth_expr(c, right);
    }
    if ((op == KBarEqualsToken || op == KMinusEqualsToken || op == KAsteriskEqualsToken ||
         op == KSlashEqualsToken || op == KPercentEqualsToken) && mutable_number(c, left)) {
      TypeId bits = synth_expr(c, right);
      return v2_relate(&c->graph, bits, TYPE_NUMBER) == REL_TRUE ? TYPE_NUMBER : TYPE_POISON;
    }
    if (op == KMinusEqualsToken && node(c, left).kind == KPropertyAccessExpression &&
        node(c, left).child_count == 2 && node(c, child(c, left, 0)).kind == KThisKeyword) {
      Property *p = member(c->graph.types[c->self], text(c, child(c, left, 1)));
      if (p && p->type == TYPE_NUMBER && p->readonly)
        return assignment(c, i, left, right, true);
    }
    if (op == KCaretEqualsToken && node(c, left).kind == KIdentifier) {
      Binding *b = find(c->values, text(c, left));
      if (b && b->writable && (b->type == TYPE_NUMBER || b->type == TYPE_BIGINT) &&
          widen(c, synth_expr(c, right)) == b->type) {
        use_binding(c, b);
        flow(c, FLOW_ASSIGN, i, NULL);
        return b->type;
      }
      return TYPE_POISON;
    }
    if (op == KEqualsToken || op == KPlusEqualsToken)
      return assignment(c, i, left, right, op == KPlusEqualsToken);
    TypeId a = widen(c, synth_expr(c, left));
    if (a == TYPE_POISON)
      return TYPE_POISON;
    if (op == KBarBarToken && c->graph.types[a].kind == TYPE_UNION) {
      TypeId present = without(c, without(c, a, TYPE_NULL), TYPE_UNDEFINED);
      if (c->graph.types[present].kind == TYPE_LIB && c->graph.types[present].base)
        return pair(c, present, synth_expr(c, right));
    }
    if (op == KBarBarEqualsToken && node(c, right).kind == KNewExpression && node(c, right).child_count == 1 &&
        c->graph.types[a].kind == TYPE_COLLECTION && builtin(c, child(c, right, 0), c->graph.types[a].literal)) {
      Binding *b = find(c->values, text(c, left));
      if (!b || !b->writable)
        return TYPE_POISON;
      flow(c, FLOW_ASSIGN, i, NULL);
      return a;
    }
    if (op == KQuestionQuestionEqualsToken) {
      TypeId assigned = assignment(c, i, left, right, false);
      if (assigned == TYPE_POISON)
        return TYPE_POISON;
      TypeId present = without(c, without(c, a, TYPE_UNDEFINED), TYPE_NULL);
      TypeId result = v2_relate(&c->graph, assigned, present) == REL_TRUE ? present : pair(c, present, assigned);
      if ((node(c, left).kind == KIdentifier || (node(c, left).kind == KPropertyAccessExpression &&
           node(c, child(c, left, 0)).kind == KThisKeyword)) && result != TYPE_POISON && assigned != TYPE_ERROR)
        narrow_binding(c, text(c, left), result);
      return result;
    }
    if (op == KInstanceOfKeyword && ((a == TYPE_EXCEPTION && builtin(c, right, "AggregateError")) ||
        (a == TYPE_ANY && (builtin(c, right, "Boolean") || builtin(c, right, "Number") || builtin(c, right, "String")))))
      return TYPE_BOOLEAN;
    if (op == KInstanceOfKeyword && (builtin(c, right, "Error") || builtin(c, right, "RegExp") || builtin(c, right, "Date")) &&
        (c->graph.types[a].kind == TYPE_PARAMETER || c->graph.types[a].kind == TYPE_UNION || a == TYPE_UNKNOWN || a == TYPE_ANY))
      return TYPE_BOOLEAN;
    if (op == KInstanceOfKeyword && (builtin(c, right, "Date") || builtin(c, right, "URL") || builtin(c, right, "CryptoKey")) &&
        (a == TYPE_UNKNOWN || a == TYPE_ANY || a == TYPE_OBJECT || c->graph.types[a].kind == TYPE_UNION || c->graph.types[a].kind == TYPE_LIB))
      return TYPE_BOOLEAN;
    if (op == KInstanceOfKeyword && numeric_array(text(c, right)) && builtin(c, right, text(c, right)) &&
        a != TYPE_POISON)
      return TYPE_BOOLEAN;
    if (op == KInstanceOfKeyword && (builtin(c, right, "Set") || builtin(c, right, "Map")) &&
        (a == TYPE_ANY || a == TYPE_UNKNOWN || a == TYPE_OBJECT || c->graph.types[a].kind == TYPE_UNION ||
         c->graph.types[a].kind == TYPE_PARAMETER || c->graph.types[a].kind == TYPE_COLLECTION))
      return TYPE_BOOLEAN;
    if (op == KInstanceOfKeyword && (builtin(c, right, "Promise") || builtin(c, right, "WeakMap") ||
        builtin(c, right, "WeakSet") || builtin(c, right, "DataView") || builtin(c, right, "File") || builtin(c, right, "ArrayBuffer") || builtin(c, right, "SharedArrayBuffer") || builtin(c, right, "Blob")) &&
        (a == TYPE_ANY || a == TYPE_UNKNOWN || c->graph.types[a].kind == TYPE_PARAMETER || c->graph.types[a].kind == TYPE_UNION || c->graph.types[a].kind == TYPE_LIB))
      return TYPE_BOOLEAN;
    Binding *saved = c->values;
    if (op == KBarBarToken && !narrow_disjunction_false(c, left, 0))
      return TYPE_POISON;
    if (op == KAmpersandAmpersandToken && !narrow_conjunction(c, left, 0))
      return TYPE_POISON;
    TypeId b = (op == KQuestionQuestionToken || op == KBarBarToken) && node(c, right).kind == KArrayLiteralExpression && !node(c, right).child_count ?
        array_of(c, TYPE_NEVER) : widen(c, synth_expr(c, right));
    c->values = saved;
    if (b == TYPE_POISON)
      return TYPE_POISON;
    if (op == KInstanceOfKeyword && c->graph.types[bound(c, b)].kind == TYPE_CLASS &&
        (a == TYPE_UNKNOWN || a == TYPE_ANY || c->graph.types[a].kind == TYPE_RECORD))
      return TYPE_BOOLEAN;
    if (op == KInKeyword && (a == TYPE_ANY || a == TYPE_SYMBOL || a == TYPE_STRING || a == TYPE_NUMBER ||
        v2_relate(&c->graph, a, keys(c)) == REL_TRUE) &&
        (b == TYPE_OBJECT || b == TYPE_ANY || accepts_argument(c, b, TYPE_OBJECT, 0) || c->graph.types[b].kind == TYPE_LIB || c->graph.types[b].kind == TYPE_ARRAY || c->graph.types[b].kind == TYPE_RECORD))
      return TYPE_BOOLEAN;
    if (op == KQuestionQuestionToken) {
      TypeId present = without(c, without(c, a, TYPE_UNDEFINED), TYPE_NULL);
      if (c->graph.types[present].signature && c->graph.types[present].signature == c->graph.types[b].signature)
        return present;
      return v2_relate(&c->graph, b, present) == REL_TRUE ? present : pair(c, present, b);
    }
    if (op == KAmpersandAmpersandToken && (c->graph.types[a].kind == TYPE_FUNCTION ||
        c->graph.types[a].kind == TYPE_ARRAY || c->graph.types[a].kind == TYPE_TUPLE ||
        (c->graph.types[a].kind == TYPE_RECORD && c->graph.types[a].properties)))
      return b;
    if (op == KAmpersandAmpersandToken && a == TYPE_BOOLEAN && c->graph.types[b].kind == TYPE_LIB) {
      TypeId falsy = v2_type(&c->graph, (V2Type){.kind = TYPE_LITERAL, .literal = "false", .base = TYPE_BOOLEAN});
      return pair(c, falsy, b);
    }
    if (op == KAmpersandAmpersandToken && b == TYPE_ANY)
      return TYPE_ANY;
    if (op == KAmpersandAmpersandToken && c->graph.types[a].kind == TYPE_UNION) {
      TypeId present = without(c, a, TYPE_UNDEFINED);
      if (present != a && c->graph.types[present].kind == TYPE_RECORD)
        return pair(c, TYPE_UNDEFINED, b);
    }
    if (op == KAmpersandAmpersandToken)
      return a == TYPE_BOOLEAN && b == TYPE_BOOLEAN ? TYPE_BOOLEAN : pair(c, a, b);
    if (op == KEqualsEqualsToken || op == KExclamationEqualsToken ||
        op == KEqualsEqualsEqualsToken || op == KExclamationEqualsEqualsToken) {
      if (c->graph.types[a].kind == TYPE_UNION && node(c, right).kind == KStringLiteral) {
        const char *literal = slice(c, right, 1, 1);
        if (literal && v2_relate(&c->graph, string_type(c, TYPE_LITERAL, literal), a) == REL_TRUE)
          return TYPE_BOOLEAN;
      }
      if (c->graph.types[a].kind == TYPE_LIB && c->graph.types[b].kind == TYPE_LIB &&
          eq(c->graph.types[a].literal, "Function") && eq(c->graph.types[b].literal, "ObjectConstructor"))
        return TYPE_BOOLEAN;
      if (a == TYPE_NULL || b == TYPE_NULL || a == TYPE_UNDEFINED || b == TYPE_UNDEFINED ||
          v2_relate(&c->graph, a, b) == REL_TRUE || v2_relate(&c->graph, b, a) == REL_TRUE)
        return TYPE_BOOLEAN;
      return TYPE_POISON;
    }
    if (op == KBarBarToken) {
      TypeId present = without(c, without(c, a, TYPE_UNDEFINED), TYPE_NULL);
      V2Type choices = c->graph.types[present];
      if (choices.kind == TYPE_UNION)
        for (uint32_t j = 0; j < choices.count; j++) {
          V2Type t = c->graph.types[choices.members[j]];
          if (t.kind == TYPE_LITERAL && t.base == TYPE_BOOLEAN && eq(t.literal, "false"))
            present = without(c, present, choices.members[j]);
        }
      return v2_relate(&c->graph, b, present) == REL_TRUE ? present : pair(c, present, b);
    }
    if ((op == KEqualsEqualsEqualsToken || op == KExclamationEqualsEqualsToken) &&
        a == b && (a == TYPE_STRING || a == TYPE_NUMBER || a == TYPE_BOOLEAN))
      return TYPE_BOOLEAN;
    if (op == KPlusToken && (a == TYPE_STRING || b == TYPE_STRING) &&
        (v2_relate(&c->graph, a, pair(c, TYPE_BOOLEAN, TYPE_STRING)) == REL_TRUE &&
         v2_relate(&c->graph, b, pair(c, TYPE_BOOLEAN, TYPE_STRING)) == REL_TRUE))
      return TYPE_STRING;
    if (op == KPlusToken && (a == TYPE_STRING || b == TYPE_STRING) &&
        v2_relate(&c->graph, a, pair(c, TYPE_STRING, TYPE_NUMBER)) == REL_TRUE &&
        v2_relate(&c->graph, b, pair(c, TYPE_STRING, TYPE_NUMBER)) == REL_TRUE)
      return TYPE_STRING;
    if (op == KPlusToken && (a == TYPE_STRING || b == TYPE_STRING)) {
      TypeId other = a == TYPE_STRING ? b : a;
      if (other == TYPE_UNDEFINED || other == TYPE_NULL || other == TYPE_BOOLEAN ||
          v2_relate(&c->graph, other, pair(c, pair(c, TYPE_STRING, TYPE_BOOLEAN), TYPE_UNDEFINED)) == REL_TRUE)
        return TYPE_STRING;
    }
    if (op == KPlusToken && (a == TYPE_ANY || b == TYPE_ANY))
      return TYPE_ANY;
    if (op == KPlusToken && a == TYPE_NUMBER && b == TYPE_BOOLEAN)
      return diagnostic(c, i, 2365, "Operator '+' cannot be applied to types 'number' and 'boolean'.");
    if (c->graph.types[a].kind == TYPE_ENUM)
      a = TYPE_NUMBER;
    if (c->graph.types[b].kind == TYPE_ENUM)
      b = TYPE_NUMBER;
    if ((op == KGreaterThanToken || op == KLessThanToken || op == KGreaterThanEqualsToken || op == KLessThanEqualsToken) &&
        ((bound(c, a) == bound(c, b) && (bound(c, a) == TYPE_DATE ||
          (c->graph.types[bound(c, a)].kind == TYPE_UNION && v2_relate(&c->graph, bound(c, a),
           v2_union(&c->graph, (TypeId[]){TYPE_NUMBER, TYPE_BIGINT, TYPE_DATE, TYPE_BOOLEAN, TYPE_STRING}, 5)) == REL_TRUE))) ||
         (a == TYPE_STRING && b == TYPE_STRING) || (a == TYPE_ANY && b != TYPE_UNKNOWN) || (b == TYPE_ANY && a != TYPE_UNKNOWN) ||
         (bound(c, a) == TYPE_BIGINT && (bound(c, b) == TYPE_BIGINT || bound(c, b) == TYPE_NUMBER)) ||
         (bound(c, b) == TYPE_BIGINT && bound(c, a) == TYPE_NUMBER) ||
         (a == b && a == pair(c, TYPE_NUMBER, TYPE_BIGINT))))
      return TYPE_BOOLEAN;
    if (op == KPercentToken && c->graph.types[a].kind == TYPE_UNION && c->graph.types[b].kind == TYPE_UNION &&
        c->graph.types[a].count == 2 && c->graph.types[b].count == 2 &&
        without(c, a, TYPE_NUMBER) == TYPE_BIGINT && without(c, b, TYPE_NUMBER) == TYPE_BIGINT && suppressed_line(c, i)) {
      diagnostic(c, i, 2365, "Operator '%' cannot be applied to types 'number | bigint' and 'number | bigint'.");
      return a;
    }
    if (bound(c, a) == TYPE_NUMBER || (c->graph.types[a].kind == TYPE_UNION && v2_relate(&c->graph, a, TYPE_NUMBER) == REL_TRUE))
      a = TYPE_NUMBER;
    if (bound(c, b) == TYPE_NUMBER || (c->graph.types[b].kind == TYPE_UNION && v2_relate(&c->graph, b, TYPE_NUMBER) == REL_TRUE))
      b = TYPE_NUMBER;
    if ((a == TYPE_ANY || a == TYPE_NUMBER) && (b == TYPE_ANY || b == TYPE_NUMBER)) {
      a = b = TYPE_NUMBER;
    }
    if (bound(c, a) == TYPE_BIGINT && bound(c, b) == TYPE_BIGINT)
      a = b = TYPE_BIGINT;
    if (a != b || (a != TYPE_NUMBER && a != TYPE_BIGINT))
      return TYPE_POISON;
    switch (op) {
    case KLessThanLessThanToken: case KGreaterThanGreaterThanToken: case KBarToken:
    case KGreaterThanGreaterThanGreaterThanToken: return a == TYPE_NUMBER ? TYPE_NUMBER : TYPE_POISON;
    case KAsteriskAsteriskToken: case KAmpersandToken: case KCaretToken:
    case KPlusToken: case KMinusToken: case KAsteriskToken: case KSlashToken: case KPercentToken:
      return a;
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
  if (result == TYPE_POISON)
    decline(c, i, "unsupported expression");
  if (result == TYPE_POISON && c->trace)
    fprintf(stderr, "Unsupported expression %s at %u: %.70s\n", v2_kind_name(node(c, i).kind),
            node(c, i).pos, text(c, i));
  c->depth--;
  return result;
}

static bool reference(Checker *c, uint32_t i) {
  while (node(c, i).kind == KPropertyAccessExpression && node(c, i).child_count == 2)
    i = child(c, i, 0);
  return node(c, i).kind == KIdentifier || node(c, i).kind == KThisKeyword || node(c, i).kind == KNonNullExpression;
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
  if (node(c, subject).kind == KParenthesizedExpression && node(c, subject).child_count == 1)
    return guard(c, child(c, subject, 0), name, negated ? no : yes, negated ? yes : no);
  if (node(c, subject).kind == KPropertyAccessExpression && node(c, subject).child_count == 2 &&
      builtin(c, child(c, subject, 0), "URL") && eq(text(c, child(c, subject, 1)), "canParse"))
    return true;
  if (node(c, subject).kind == KPropertyAccessExpression && node(c, subject).child_count == 2) {
    uint32_t receiver = child(c, subject, 0);
    V2Type type = c->graph.types[expand_union_members(c, expand_alias(c, synth_expr(c, receiver)), false)];
    if (type.kind == TYPE_UNION) {
      const char *key = text(c, child(c, subject, 1));
      TypeId truthy = TYPE_NEVER, falsy = TYPE_NEVER;
      for (uint32_t k = 0; k < type.count; k++) {
        Property *p = instance_member(c, type.members[k], key);
        if (!p || p->owner)
          break;
        V2Type field = c->graph.types[p->type];
        bool boolean = field.kind == TYPE_LITERAL && field.base == TYPE_BOOLEAN;
        if (p->type == TYPE_UNDEFINED || p->type == TYPE_NULL || (boolean && eq(field.literal, "false")))
          falsy = pair(c, falsy, type.members[k]);
        else if (!p->optional && (boolean || field.kind == TYPE_TUPLE || field.trailing_rest))
          truthy = pair(c, truthy, type.members[k]);
        else
          break;
        if (k + 1 == type.count) {
          *name = text(c, receiver);
          *yes = negated ? falsy : truthy;
          *no = negated ? truthy : falsy;
          return true;
        }
      }
    }
  }
  if (node(c, subject).kind == KPropertyAccessExpression && node(c, subject).child_count == 3 &&
      node(c, child(c, subject, 0)).kind == KIdentifier) {
    uint32_t id = child(c, subject, 0);
    TypeId original = synth_expr(c, id);
    TypeId present = without(c, without(c, original, TYPE_UNDEFINED), TYPE_NULL);
    if (present == TYPE_MATCH && eq(text(c, child(c, subject, 2)), "groups"))
      present = TYPE_MATCH_GROUPS;
    *name = text(c, id);
    *yes = negated ? original : present;
    *no = negated ? present : original;
    return present != TYPE_POISON;
  }
  if (node(c, subject).kind == KElementAccessExpression && node(c, subject).child_count == 2 &&
      node(c, child(c, subject, 0)).kind == KIdentifier && node(c, child(c, subject, 1)).kind == KNumericLiteral) {
    TypeId original = synth_expr(c, subject);
    TypeId present = without(c, without(c, original, TYPE_UNDEFINED), TYPE_NULL);
    *name = text(c, subject);
    *yes = negated ? original : present;
    *no = negated ? present : original;
    return present != TYPE_POISON;
  }
  if (node(c, subject).kind == KElementAccessExpression && node(c, subject).child_count == 3 &&
      node(c, child(c, subject, 0)).kind == KIdentifier) {
    uint32_t id = child(c, subject, 0);
    TypeId original = synth_expr(c, id);
    TypeId present = without(c, without(c, original, TYPE_UNDEFINED), TYPE_NULL);
    *name = text(c, id);
    *yes = negated ? original : present;
    *no = negated ? present : original;
    return present != TYPE_POISON;
  }
  if (node(c, subject).kind == KCallExpression && node(c, subject).child_count == 2) {
    uint32_t target = child(c, subject, 0), arg = child(c, subject, 1);
    if (node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 &&
        builtin(c, child(c, target, 0), "Array") && eq(text(c, child(c, target, 1)), "isArray") && reference(c, arg)) {
      TypeId original = synth_expr(c, arg);
      TypeId array = without(c, without(c, original, TYPE_UNDEFINED), TYPE_NULL);
      if (c->graph.types[original].kind == TYPE_UNION) {
        TypeId arrays = TYPE_NEVER, rest = TYPE_NEVER;
        V2Type parts = c->graph.types[original];
        for (uint32_t k = 0; k < parts.count; k++) {
          TypeId id = parts.members[k];
          V2Type arm = c->graph.types[id];
          if (arm.kind == TYPE_ARRAY || (arm.kind == TYPE_DEFERRED && arm.parameter &&
              projection_domain(c, id, TYPE_NUMBER, 0) != TYPE_POISON))
            arrays = pair(c, arrays, id);
          else if (arm.kind == TYPE_DEFERRED && arm.parameter && c->graph.types[expand_alias(c, id)].kind == TYPE_UNION &&
                   without(c, expand_alias(c, id), TYPE_STRING) != expand_alias(c, id) &&
                   c->graph.types[without(c, expand_alias(c, id), TYPE_STRING)].kind == TYPE_FUNCTION)
            rest = pair(c, rest, id);
          else if (id == TYPE_STRING || id == TYPE_UNDEFINED || id == TYPE_NULL || id == TYPE_NUMBER ||
                   id == TYPE_BOOLEAN || id == TYPE_BIGINT)
            rest = pair(c, rest, id);
          else
            return true;
        }
        *name = text(c, arg);
        *yes = negated ? rest : arrays;
        *no = negated ? arrays : rest;
        return true;
      }
      if (c->graph.types[original].kind == TYPE_COLLECTION && eq(c->graph.types[original].literal, "Iterable")) {
        TypeId list = array_of(c, TYPE_ANY);
        *name = text(c, arg);
        *yes = negated ? original : list;
        *no = negated ? list : original;
        return list != TYPE_POISON;
      }
      if (original == TYPE_UNKNOWN || original == TYPE_ANY || original == TYPE_OBJECT ||
          (c->graph.types[original].kind == TYPE_PARAMETER && bound(c, original) == TYPE_UNKNOWN) ||
          (c->graph.types[original].kind == TYPE_RECORD && c->graph.types[original].literal &&
           eq(c->graph.types[original].literal, "Object"))) {
        *name = text(c, arg);
        *yes = negated ? original : array_of(c, TYPE_ANY);
        *no = negated ? array_of(c, TYPE_ANY) : original;
        return true;
      }
      if (c->graph.types[array].kind == TYPE_ARRAY) {
        *name = text(c, arg);
        *yes = negated ? without(c, original, array) : array;
        *no = negated ? array : without(c, original, array);
        return true;
      }
    }
  }
  if (node(c, subject).kind == KCallExpression && node(c, subject).child_count) {
    uint32_t callee = child(c, subject, 0);
    if (node(c, callee).kind == KPropertyAccessExpression && node(c, callee).child_count == 3 &&
        node(c, child(c, callee, 0)).kind == KIdentifier) {
      TypeId original = synth_expr(c, child(c, callee, 0));
      *name = text(c, child(c, callee, 0));
      TypeId present = without(c, without(c, original, TYPE_UNDEFINED), TYPE_NULL);
      *yes = negated ? original : present;
      *no = negated ? present : original;
      return present != TYPE_POISON;
    }
  }
  if (node(c, subject).kind == KCallExpression && node(c, subject).child_count == 3 &&
      node(c, child(c, subject, 0)).kind == KIdentifier && node(c, child(c, subject, 1)).kind == KTypeReference &&
      node(c, child(c, subject, 2)).kind == KIdentifier) {
    const char *fn = text(c, child(c, subject, 0));
    Binding *b = find(c->values, fn);
    if (!b)
      b = find(c->functions, fn);
    Signature *s = b ? c->graph.types[b->type].signature : NULL;
    if (s && s->predicate && s->result == TYPE_BOOLEAN && s->predicate == s->parameter && s->type_count == 1 &&
        !s->overload && s->count == 1) {
      *name = text(c, child(c, subject, 2));
      TypeId original = synth_expr(c, child(c, subject, 2));
      TypeId asserted = annotation(c, child(c, subject, 1));
      *yes = negated ? original : asserted;
      *no = negated ? asserted : original;
      return asserted != TYPE_POISON && original != TYPE_POISON;
    }
  }
  if (node(c, subject).kind == KCallExpression && node(c, subject).child_count == 2 &&
      node(c, child(c, subject, 0)).kind == KIdentifier) {
    uint32_t arg = child(c, subject, 1);
    const char *fn = text(c, child(c, subject, 0));
    Binding *b = find(c->values, fn);
    if (!b)
      b = find(c->functions, fn);
    Signature *s = b ? c->graph.types[b->type].signature : NULL;
    if (s && s->predicate && s->count == 1 && s->type_count == 1 && s->parameters[0] == s->type_params[0] &&
        !s->overload && reference(c, arg)) {
      V2Type pred = c->graph.types[s->predicate];
      V2Type body = c->graph.types[c->graph.types[pred.parameter].base];
      if (pred.kind == TYPE_DEFERRED && pred.aliasCount == 1 && body.conditional &&
          body.aliasTypeArguments[1] == TYPE_ANY && body.aliasTypeArguments[3] == TYPE_NEVER) {
        V2Type branch = c->graph.types[body.aliasTypeArguments[2]];
        V2Type result = branch.conditional ? c->graph.types[branch.aliasTypeArguments[2]] : (V2Type){0};
        if (result.literal && eq(result.literal, "Extract") && c->graph.types[result.base].kind == TYPE_ARRAY) {
          TypeId original = synth_expr(c, arg);
          V2Type parts = c->graph.types[contextual_union(c, original)];
          TypeId arrays = TYPE_NEVER, rest = TYPE_NEVER;
          for (uint32_t j = 0; j < (parts.kind == TYPE_UNION ? parts.count : 1); j++) {
            TypeId arm = parts.kind == TYPE_UNION ? parts.members[j] : original;
            if (arm == TYPE_OBJECT) {
              arrays = pair(c, arrays, array_of(c, TYPE_UNKNOWN));
              rest = pair(c, rest, arm);
            } else if (c->graph.types[arm].kind == TYPE_ARRAY || c->graph.types[arm].kind == TYPE_TUPLE)
              arrays = pair(c, arrays, arm);
            else
              rest = pair(c, rest, arm);
          }
          if (arrays == TYPE_NEVER && (original == TYPE_ANY || original == TYPE_UNKNOWN))
            arrays = array_of(c, original);
          if (arrays != TYPE_NEVER) {
            *name = text(c, arg);
            *yes = negated ? rest : arrays;
            *no = negated ? arrays : rest;
            return true;
          }
        }
      }
    }
    if (s && s->first_name && s->result == TYPE_BOOLEAN && s->predicate && s->predicate == s->parameter &&
        s->type_count == 1 && c->graph.types[c->graph.types[s->parameter].default_type].kind == TYPE_RECORD &&
        node(c, arg).kind == KIdentifier && synth_expr(c, arg) == TYPE_UNKNOWN) {
      *name = text(c, arg);
      TypeId asserted = c->graph.types[s->parameter].default_type;
      *yes = negated ? TYPE_UNKNOWN : asserted;
      *no = negated ? asserted : TYPE_UNKNOWN;
      return true;
    }
    if (s && s->first_name && s->result == TYPE_BOOLEAN && s->predicate && s->predicate == s->parameter &&
        s->type_count == 1 && c->graph.types[s->parameter].default_type == TYPE_OBJECT && reference(c, arg)) {
      TypeId original = synth_expr(c, arg);
      TypeId target = without(c, without(c, original, TYPE_UNDEFINED), TYPE_NULL);
      if (target == TYPE_UNKNOWN)
        target = TYPE_OBJECT;
      if (v2_relate(&c->graph, target, TYPE_OBJECT) == REL_TRUE) {
        *name = text(c, arg);
        *yes = negated ? original : target;
        *no = negated ? target : original;
        return true;
      }
    }
    if (s && s->predicate && !s->type_count && s->count == 1 && !s->overload && reference(c, arg) &&
        c->graph.types[s->predicate].kind == TYPE_LIB && eq(c->graph.types[s->predicate].literal, "Function")) {
      TypeId original = synth_expr(c, arg);
      V2Type parts = c->graph.types[contextual_union(c, bound(c, original))];
      if (parts.kind == TYPE_UNION) {
        TypeId callable = TYPE_NEVER, rest = TYPE_NEVER;
        for (uint32_t k = 0; k < parts.count; k++) {
          TypeId part = parts.members[k];
          if (c->graph.types[part].kind == TYPE_FUNCTION)
            callable = pair(c, callable, part);
          else
            rest = pair(c, rest, part);
        }
        if (callable != TYPE_NEVER) {
          *name = text(c, arg);
          *yes = negated ? rest : callable;
          if (c->graph.types[original].kind == TYPE_PARAMETER) {
            if (negated)
              *yes = original;
            else
              rest = original;
          }
          *no = negated ? callable : rest;
          return true;
        }
      }
    }
    bool shared_predicate = s && s->overload && s->count == 1 && s->first_name && s->predicate;
    for (Signature *alt = shared_predicate ? s->overload : NULL; alt; alt = alt->overload) {
      if (!alt->first_name || alt->count != 1 || alt->result != TYPE_BOOLEAN || alt->predicate != s->predicate) {
        shared_predicate = false;
        break;
      }
    }
    if (s && s->first_name && s->predicate && s->result == TYPE_BOOLEAN &&
        (!s->type_count || primitive_guard(c, s)) && (!s->overload || shared_predicate) &&
        (node(c, arg).kind == KIdentifier || node(c, arg).kind == KPropertyAccessExpression)) {
      TypeId original = synth_expr(c, arg);
      *name = text(c, arg);
      if (node(c, arg).kind == KPropertyAccessExpression && node(c, arg).child_count == 3 &&
          node(c, child(c, arg, 0)).kind == KIdentifier && v2_relate(&c->graph, TYPE_UNDEFINED, s->predicate) == REL_FALSE)
        *name = format(c->graph.arena, "%s!.%s", text(c, child(c, arg, 0)), text(c, child(c, arg, 2)));
      TypeId remainder = original;
      V2Type match = c->graph.types[s->predicate];
      if (original == TYPE_ANY && match.kind == TYPE_RECORD && match.literal && eq(match.literal, "Object")) {
        *name = NULL;
        return true;
      }
      if (c->graph.types[original].kind == TYPE_UNION) {
        if (match.kind == TYPE_UNION) {
          for (uint32_t k = 0; k < match.count; k++)
            remainder = without(c, remainder, match.members[k]);
        } else
          remainder = without(c, original, s->predicate);
      }
      *yes = negated ? remainder : s->predicate;
      *no = negated ? s->predicate : remainder;
      return original != TYPE_POISON;
    }
  }
  if (node(c, subject).kind == KCallExpression && node(c, subject).child_count == 1) {
    uint32_t method = child(c, subject, 0);
    if (node(c, method).kind == KPropertyAccessExpression && node(c, method).child_count == 2 &&
        node(c, child(c, method, 0)).kind == KIdentifier) {
      const char *key = text(c, child(c, method, 0));
      Binding *b = find(c->values, key);
      if (b) {
        V2Type receiver = c->graph.types[b->type];
        TypeId predicate = receiver_predicate(c, receiver, text(c, child(c, method, 1)));
        if (predicate) {
          TypeId match = TYPE_NEVER, rest = TYPE_NEVER;
          for (uint32_t k = 0; k < receiver.count; k++) {
            TypeId arm = receiver.members[k];
            Relation r = v2_relate(&c->graph, arm, predicate);
            if (r == REL_MAYBE)
              return false;
            TypeId *side = r == REL_TRUE ? &match : &rest;
            *side = pair(c, *side, arm);
            if (*side == TYPE_POISON)
              return false;
          }
          if (match == TYPE_NEVER)
            return false;
          *name = key;
          *yes = negated ? rest : match;
          *no = negated ? match : rest;
          return true;
        }
      }
    }
  }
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
  if (node(c, test).kind != KBinaryExpression || node(c, test).child_count != 3)
    return true;
  uint32_t lhs = child(c, test, 0), rhs = child(c, test, 2);
  uint16_t op = node(c, child(c, test, 1)).kind;
  if (op == KAmpersandAmpersandToken && node(c, lhs).kind == KPrefixUnaryExpression &&
      node(c, rhs).kind == KPrefixUnaryExpression && *text(c, lhs) == '!' && *text(c, rhs) == '!') {
    const char *first = NULL, *second = NULL;
    TypeId left_true, left_false, right_true, right_false;
    if (!guard(c, lhs, &first, &left_true, &left_false) || !guard(c, rhs, &second, &right_true, &right_false))
      return false;
    if (first && second && eq(first, second) && left_true == TYPE_UNKNOWN && right_true == TYPE_UNKNOWN) {
      *name = first;
      *yes = TYPE_UNKNOWN;
      *no = pair(c, left_false, right_false);
      return *no != TYPE_POISON;
    }
  }
  if (op == KAmpersandAmpersandToken && node(c, lhs).kind == KIdentifier) {
    TypeId ignored;
    if (!guard(c, lhs, name, yes, &ignored))
      return false;
    *no = synth_expr(c, lhs);
    return *no != TYPE_POISON;
  }
  if (op == KBarBarToken && node(c, lhs).kind == KBinaryExpression && node(c, lhs).child_count == 3 &&
      node(c, child(c, lhs, 1)).kind == KEqualsEqualsEqualsToken && node(c, child(c, lhs, 0)).kind == KIdentifier &&
      node(c, child(c, lhs, 2)).kind == KIdentifier && eq(text(c, child(c, lhs, 2)), "undefined") &&
      !find(c->values, "undefined")) {
    TypeId original = synth_expr(c, child(c, lhs, 0));
    TypeId present = without(c, original, TYPE_UNDEFINED);
    if (present != original && c->graph.types[present].array_interface) {
      *name = text(c, child(c, lhs, 0));
      *yes = original;
      *no = present;
      return true;
    }
  }
  if (op == KBarBarToken && (node(c, lhs).kind == KCallExpression || node(c, lhs).kind == KBinaryExpression)) {
    uint32_t part = rhs;
    if (node(c, part).kind == KParenthesizedExpression)
      part = child(c, part, 0);
    if (node(c, part).kind == KBinaryExpression && node(c, child(c, part, 1)).kind == KAmpersandAmpersandToken)
      part = child(c, part, 2);
    if ((node(c, part).kind == KBinaryExpression && node(c, child(c, part, 1)).kind == KInstanceOfKeyword) ||
        (node(c, part).kind == KCallExpression && node(c, part).child_count == 2)) {
      const char *a = NULL, *b = NULL;
      TypeId x, y, rest, other;
      if (guard(c, lhs, &a, &x, &rest) && a && guard(c, part, &b, &y, &other) && b && eq(a, b)) {
        *name = a;
        *yes = pair(c, x, y);
        /* A false disjunction still excludes the cases removed by its left operand. */
        *no = rest;
        return *yes != TYPE_POISON && *no != TYPE_POISON;
      }
    }
  }
  if (op == KBarBarToken && node(c, lhs).kind == KCallExpression && node(c, rhs).kind == KBinaryExpression &&
      node(c, rhs).child_count == 3 && node(c, child(c, rhs, 1)).kind == KEqualsEqualsEqualsToken &&
      node(c, child(c, rhs, 2)).kind == KStringLiteral) {
    if (!guard(c, lhs, name, yes, no))
      return false;
    if (*name && eq(*name, text(c, child(c, rhs, 0)))) {
      const char *value = slice(c, child(c, rhs, 2), 1, 1);
      if (!value)
        return false;
      *yes = pair(c, *yes, string_type(c, TYPE_LITERAL, value));
      return true;
    }
    *name = NULL;
  }
  if (op == KAmpersandAmpersandToken && node(c, lhs).kind == KBinaryExpression && node(c, rhs).kind == KBinaryExpression &&
      node(c, lhs).child_count == 3 && node(c, rhs).child_count == 3 &&
      node(c, child(c, lhs, 1)).kind == KExclamationEqualsEqualsToken &&
      node(c, child(c, rhs, 1)).kind == KExclamationEqualsEqualsToken &&
      eq(text(c, child(c, lhs, 2)), "undefined") && node(c, child(c, rhs, 0)).kind == KTypeOfExpression &&
      eq(text(c, child(c, lhs, 0)), text(c, child(c, child(c, rhs, 0), 0)))) {
    const char *key = NULL;
    TypeId match, rest;
    if (guard(c, rhs, &key, &rest, &match) && key) {
      *name = key;
      *yes = rest;
      *no = pair(c, match, TYPE_UNDEFINED);
      return *no != TYPE_POISON;
    }
  }
  if (op == KEqualsEqualsEqualsToken && node(c, lhs).kind == KPropertyAccessExpression &&
      node(c, lhs).child_count == 3 && node(c, child(c, lhs, 0)).kind == KIdentifier &&
      node(c, rhs).kind == KNumericLiteral && eq(text(c, child(c, lhs, 2)), "length")) {
    uint32_t id = child(c, lhs, 0);
    TypeId original = synth_expr(c, id);
    TypeId present = without(c, without(c, original, TYPE_NULL), TYPE_UNDEFINED);
    if (c->graph.types[present].kind == TYPE_ARRAY) {
      *name = text(c, id);
      *yes = present;
      *no = original;
      return true;
    }
  }
  if (op == KInKeyword && node(c, lhs).kind == KStringLiteral && node(c, rhs).kind == KIdentifier) {
    TypeId original = synth_expr(c, rhs);
    const char *key = slice(c, lhs, 1, 1);
    V2Type union_type = c->graph.types[bound(c, original)];
    if (key && union_type.kind == TYPE_UNION) {
      TypeId present = TYPE_NEVER, absent = TYPE_NEVER;
      for (uint32_t j = 0; j < union_type.count; j++) {
        TypeId arm = union_type.members[j];
        V2Type t = c->graph.types[arm];
        Property *p = instance_member(c, arm, key);
        if ((!p && t.kind != TYPE_APPLICATION && t.kind != TYPE_RECORD) || (t.base && t.kind == TYPE_RECORD))
          return false;
        if (p)
          present = pair(c, present, arm);
        if (!p || p->optional)
          absent = pair(c, absent, arm);
      }
      if (present != TYPE_NEVER && absent != TYPE_NEVER) {
        *name = text(c, rhs);
        *yes = present;
        *no = absent;
        return true;
      }
    }
    if (original == TYPE_OBJECT && key) {
      *name = text(c, rhs);
      Property *p = NEW(c->graph.arena, Property);
      *p = (Property){key, TYPE_UNKNOWN};
      *yes = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = p});
      *no = original;
      return *yes != TYPE_POISON;
    }
  }
  if (op == KInstanceOfKeyword && node(c, lhs).kind == KPropertyAccessExpression && builtin(c, rhs, "Date")) {
    TypeId original = synth_expr(c, lhs);
    *name = text(c, lhs);
    *yes = TYPE_DATE;
    *no = without(c, original, TYPE_DATE);
    return original != TYPE_POISON && *no != TYPE_POISON;
  }
  if (op == KInstanceOfKeyword && node(c, lhs).kind == KIdentifier && node(c, rhs).kind == KIdentifier) {
    if (builtin(c, rhs, "AggregateError") && synth_expr(c, lhs) == TYPE_EXCEPTION) {
      *name = text(c, lhs);
      *yes = library_type(c, "AggregateError");
      *no = TYPE_EXCEPTION;
      return *yes != TYPE_POISON;
    }
    if ((builtin(c, rhs, "Number") || builtin(c, rhs, "Boolean") || builtin(c, rhs, "String")) && synth_expr(c, lhs) == TYPE_ANY) {
      *name = text(c, lhs);
      *yes = library_type(c, text(c, rhs));
      *no = TYPE_ANY;
      return *yes != TYPE_POISON;
    }
    if (builtin(c, rhs, "Error") || builtin(c, rhs, "RegExp")) {
      *name = text(c, lhs);
      TypeId original = synth_expr(c, lhs);
      *yes = builtin(c, rhs, "Error") ? TYPE_EXCEPTION : TYPE_REGEXP;
      *no = without(c, original, *yes);
      return *no != TYPE_POISON;
    }
    if ((eq(text(c, rhs), "DataView") || eq(text(c, rhs), "File") || eq(text(c, rhs), "Blob") ||
         eq(text(c, rhs), "ArrayBuffer") || eq(text(c, rhs), "SharedArrayBuffer") ||
         numeric_array(text(c, rhs)) || eq(text(c, rhs), "URL") || eq(text(c, rhs), "Date") || eq(text(c, rhs), "CryptoKey")) &&
        builtin(c, rhs, text(c, rhs))) {
      *name = text(c, lhs);
      TypeId original = synth_expr(c, lhs);
      *yes = eq(text(c, rhs), "Date") ? TYPE_DATE : library_type(c, text(c, rhs));
      *no = without(c, original, *yes);
      return *yes != TYPE_POISON && *no != TYPE_POISON;
    }
    Binding *ctor = find(c->values, text(c, rhs));
    Binding *subject = find(c->values, text(c, lhs));
    if (subject && (builtin(c, rhs, "Map") || builtin(c, rhs, "Set"))) {
      V2Type original = c->graph.types[subject->type];
      if (original.kind == TYPE_UNION || original.kind == TYPE_PARAMETER || subject->type == TYPE_UNKNOWN) {
        TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
        args[0] = args[1] = TYPE_ANY;
        *name = subject->name;
        *no = subject->type;
        *yes = v2_type(&c->graph, (V2Type){.kind = TYPE_COLLECTION, .literal = text(c, rhs),
            .members = args, .count = builtin(c, rhs, "Map") ? 2 : 1});
      }
      return true;
    }
    if (subject && builtin(c, rhs, "Promise") && subject->type == TYPE_ANY) {
      *name = NULL;
      return true;
    }
    if (subject && builtin(c, rhs, "Promise") && c->graph.types[subject->type].kind == TYPE_UNION) {
      *name = subject->name;
      *yes = *no = TYPE_NEVER;
      V2Type u = c->graph.types[subject->type];
      for (uint32_t k = 0; k < u.count; k++) {
        TypeId *side = c->graph.types[u.members[k]].kind == TYPE_PROMISE ? yes : no;
        *side = pair(c, *side, u.members[k]);
      }
      return *yes != TYPE_POISON && *no != TYPE_POISON;
    }
    if (!ctor || !subject || c->graph.types[ctor->type].kind != TYPE_CLASS ||
        (subject->type != TYPE_UNKNOWN && subject->type != TYPE_ANY))
      return false;
    *name = subject->name;
    *yes = c->graph.types[ctor->type].signature->result;
    *no = subject->type;
    return true;
  }
  if (op == KEqualsEqualsEqualsToken && reference(c, lhs) && node(c, lhs).kind == KPropertyAccessExpression &&
      node(c, rhs).kind == KPropertyAccessExpression) {
    TypeId tag = synth_expr(c, rhs);
    const char *id = text(c, child(c, lhs, 0));
    Binding *binding = find(c->values, id);
    if (binding && c->graph.types[tag].kind == TYPE_ENUM && c->graph.types[binding->type].kind == TYPE_UNION) {
      V2Type u = c->graph.types[binding->type];
      *yes = *no = TYPE_NEVER;
      for (uint32_t k = 0; k < u.count; k++) {
        Property *p = member(c->graph.types[u.members[k]], text(c, child(c, lhs, 1)));
        if (!p || c->graph.types[p->type].parameter != c->graph.types[tag].parameter)
          return true;
        TypeId *side = p->type == tag ? yes : no;
        *side = pair(c, *side, u.members[k]);
      }
      *name = id;
      return *yes != TYPE_POISON && *no != TYPE_POISON;
    }
  }
  if ((op == KEqualsEqualsEqualsToken || op == KExclamationEqualsEqualsToken) &&
      node(c, lhs).kind == KPropertyAccessExpression && node(c, lhs).child_count == 2 &&
      node(c, child(c, lhs, 0)).kind == KIdentifier && node(c, rhs).kind == KStringLiteral) {
    const char *tag = slice(c, rhs, 1, 1);
    const char *key = text(c, child(c, lhs, 1));
    const char *id = text(c, child(c, lhs, 0));
    Binding *binding = find(c->values, id);
    if (binding && tag && c->graph.types[binding->type].kind == TYPE_UNION) {
      V2Type u = c->graph.types[expand_union_members(c, binding->type, false)];
      if (u.kind != TYPE_UNION)
        return false;
      TypeId *parts = alloc_zero(c->graph.arena, u.count * sizeof *parts);
      uint32_t a = 0, b = u.count;
      for (uint32_t j = 0; j < u.count; j++) {
        Property *p = instance_member(c, u.display[j], key);
        if (!p || p->optional || v2_relate(&c->graph, p->type, TYPE_STRING) != REL_TRUE)
          return false;
        TypeId literal = string_type(c, TYPE_LITERAL, tag);
        if (v2_relate(&c->graph, p->type, literal) == REL_TRUE)
          parts[a++] = u.display[j];
        else if (v2_relate(&c->graph, literal, p->type) == REL_FALSE)
          parts[--b] = u.display[j];
        else
          return true;
      }
      *name = id;
      TypeId match = v2_union(&c->graph, parts, a);
      TypeId rest = v2_union(&c->graph, parts + b, u.count - b);
      *yes = op == KEqualsEqualsEqualsToken ? match : rest;
      *no = op == KEqualsEqualsEqualsToken ? rest : match;
      return *yes != TYPE_POISON && *no != TYPE_POISON;
    }
  }
  if (op == KBarBarToken && node(c, lhs).kind == KBinaryExpression && node(c, rhs).kind == KBinaryExpression &&
      node(c, lhs).child_count == 3 && node(c, rhs).child_count == 3 &&
      node(c, child(c, lhs, 1)).kind == KEqualsEqualsEqualsToken &&
      node(c, child(c, rhs, 1)).kind == KEqualsEqualsEqualsToken &&
      node(c, child(c, lhs, 2)).kind == KPropertyAccessExpression &&
      node(c, child(c, rhs, 2)).kind == KPropertyAccessExpression) {
    const char *a = NULL, *b = NULL;
    TypeId first, rest, second, other;
    if (!guard(c, lhs, &a, &first, &rest) || !guard(c, rhs, &b, &second, &other))
      return false;
    if (a && b && eq(a, b)) {
      *name = a;
      *yes = pair(c, first, second);
      *no = without(c, rest, second);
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
      return *yes == TYPE_UNKNOWN || (c->graph.types[*yes].kind == TYPE_PARAMETER && bound(c, *yes) == TYPE_UNKNOWN);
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
    if (node(c, rhs).kind == KIdentifier && c->graph.types[original].kind == TYPE_UNION)
      narrowed = without(c, narrowed, TYPE_VOID);
    if (op == KEqualsEqualsToken || op == KExclamationEqualsToken)
      narrowed = without(c, without(c, narrowed, TYPE_NULL), TYPE_UNDEFINED);
    if (c->graph.types[original].kind == TYPE_PARAMETER && node(c, rhs).kind == KIdentifier &&
        (op == KEqualsEqualsEqualsToken || op == KExclamationEqualsEqualsToken))
      narrowed = v2_type(&c->graph, (V2Type){.kind = TYPE_PARAMETER, .base = original, .excluded = TYPE_UNDEFINED});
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
  if (node(c, id).kind == KElementAccessExpression) {
    if (node(c, id).child_count == 2 && node(c, child(c, id, 1)).kind == KNumericLiteral &&
        synth_expr(c, id) == TYPE_UNKNOWN) {
      const char *tag = slice(c, rhs, 1, 1);
      if (tag && eq(tag, "string")) {
        *name = text(c, id);
        *yes = op == KEqualsEqualsEqualsToken ? TYPE_STRING : TYPE_UNKNOWN;
        *no = op == KEqualsEqualsEqualsToken ? TYPE_UNKNOWN : TYPE_STRING;
      }
    }
    return true;
  }
  if (node(c, id).kind == KIdentifier && builtin(c, id, text(c, id)) &&
      (eq(text(c, rhs), "'undefined'") || eq(text(c, rhs), "\"undefined\"")))
    return true;
  if (node(c, id).kind == KPropertyAccessExpression) {
    TypeId field = synth_expr(c, id);
    if (field == TYPE_ANY || (field != TYPE_POISON && !reference(c, id)))
      return true;
  }
  if (!reference(c, id))
    return false;
  *name = text(c, id);
  TypeId original = synth_expr(c, id);
  const char *tag = slice(c, rhs, 1, 1);
  if (tag && eq(tag, "undefined") && c->graph.types[original].kind == TYPE_CLASS) {
    *name = NULL;
    return true;
  }
  if (tag && eq(tag, "function") && c->graph.types[original].kind == TYPE_UNION) {
    V2Type union_type = c->graph.types[original];
    TypeId callable = TYPE_NEVER, other = TYPE_NEVER;
    for (uint32_t k = 0; k < union_type.count; k++) {
      TypeId arm = union_type.members[k];
      V2Type part = c->graph.types[arm];
      if (part.kind == TYPE_FUNCTION || part.kind == TYPE_CLASS || part.signature)
        callable = pair(c, callable, arm);
      else if (arm == TYPE_UNKNOWN || arm == TYPE_ANY || part.kind == TYPE_PARAMETER)
        return false;
      else
        other = pair(c, other, arm);
    }
    *yes = op == KEqualsEqualsEqualsToken ? callable : other;
    *no = op == KEqualsEqualsEqualsToken ? other : callable;
    return *yes != TYPE_POISON && *no != TYPE_POISON;
  }
  if (tag && eq(tag, "function") && (original == TYPE_ANY || c->graph.types[original].kind == TYPE_FUNCTION)) {
    *name = NULL;
    return true;
  }
  if (tag && eq(tag, "object") && c->graph.types[original].kind == TYPE_PARAMETER && bound(c, original) == TYPE_UNKNOWN) {
    TypeId part = pair(c, TYPE_OBJECT, TYPE_NULL);
    *yes = op == KEqualsEqualsEqualsToken ? part : original;
    *no = op == KEqualsEqualsEqualsToken ? original : part;
    return part != TYPE_POISON;
  }
  if (tag && original == TYPE_UNKNOWN && (eq(tag, "function") || eq(tag, "object"))) {
    TypeId part = eq(tag, "function") ? library_type(c, "Function") : pair(c, TYPE_OBJECT, TYPE_NULL);
    *yes = op == KEqualsEqualsEqualsToken ? part : original;
    *no = op == KEqualsEqualsEqualsToken ? original : part;
    return part != TYPE_POISON;
  }
  if (tag && eq(tag, "object") && c->graph.types[original].kind == TYPE_UNION) {
    V2Type u = c->graph.types[original];
    TypeId object = TYPE_NEVER, other = TYPE_NEVER;
    for (uint32_t k = 0; k < u.count; k++) {
      TypeId arm = u.members[k];
      if (c->graph.types[arm].kind == TYPE_RECORD && !c->graph.types[arm].signature)
        object = pair(c, object, arm);
      else if (arm == TYPE_UNDEFINED)
        other = pair(c, other, arm);
      else
        return false;
    }
    *yes = op == KEqualsEqualsEqualsToken ? object : other;
    *no = op == KEqualsEqualsEqualsToken ? other : object;
    return true;
  }
  if (tag && eq(tag, "object") && (original == TYPE_ANY || original == TYPE_OBJECT || (c->graph.types[original].kind == TYPE_LIB &&
      (eq(c->graph.types[original].literal, "typeof globalThis") || eq(c->graph.types[original].literal, "Window & typeof globalThis"))))) {
    *name = NULL;
    return true;
  }
  if (original == TYPE_POISON || !tag)
    return false;
  TypeId want = eq(tag, "string") ? TYPE_STRING : eq(tag, "boolean") ? TYPE_BOOLEAN :
                eq(tag, "bigint") ? TYPE_BIGINT : eq(tag, "symbol") ? TYPE_SYMBOL :
                eq(tag, "number") ? TYPE_NUMBER : TYPE_POISON;
  if (want == TYPE_POISON)
    return false;
  if (original == TYPE_UNKNOWN) {
    *yes = op == KEqualsEqualsEqualsToken ? want : original;
    *no = op == KEqualsEqualsEqualsToken ? original : want;
    return true;
  }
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
  if (node(c, test).kind == KBinaryExpression && node(c, test).child_count == 3 &&
      node(c, child(c, test, 1)).kind == KAmpersandAmpersandToken) {
    if (!narrow_conjunction(c, test, 0))
      return false;
  } else if (node(c, test).kind == KIdentifier) {
    if (!narrow_conjunction(c, test, 0))
      return false;
  } else if (name)
    narrow_binding(c, name, yes);
  uint32_t access_test = test;
  if (node(c, test).kind == KBinaryExpression && node(c, test).child_count == 3 &&
      node(c, child(c, test, 1)).kind == KExclamationEqualsToken && node(c, child(c, test, 2)).kind == KNullKeyword)
    access_test = child(c, test, 0);
  if (node(c, access_test).kind == KPropertyAccessExpression && node(c, access_test).child_count == 3 &&
      node(c, child(c, access_test, 0)).kind == KIdentifier) {
    TypeId field = synth_expr(c, access_test);
    if (field == TYPE_POISON)
      return false;
    const char *receiver = text(c, child(c, access_test, 0));
    Binding *b = find(c->values, receiver);
    if (b)
      narrow_binding(c, receiver, without(c, without(c, b->type, TYPE_UNDEFINED), TYPE_NULL));
    const char *key = format(c->graph.arena, "%s.%s", receiver, text(c, child(c, access_test, 2)));
    narrow_binding(c, key, without(c, without(c, field, TYPE_UNDEFINED), TYPE_NULL));
  }
  if (node(c, i).child_count == 3) {
    for (Binding *b = before; b; b = b->next)
      if (b->assignment_type && b->writable && find(c->values, b->name) == b)
        narrow_binding(c, b->name, b->type);
  }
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
    narrow_binding(c, name, no);
  if (!name && exits && node(c, test).kind == KBinaryExpression && node(c, test).child_count == 3 &&
      node(c, child(c, test, 1)).kind == KBarBarToken && !narrow_disjunction_false(c, test, 0))
    return false;
  if (node(c, i).child_count == 3 && !statement(c, child(c, i, 2)))
    return false;
  if (exits && node(c, test).kind == KIdentifier) {
    Binding *done = find(before, text(c, test));
    Binding *value = done ? done->pending_value : NULL;
    if (value && find(before, value->name) == value)
      narrow_binding(c, value->name, done->pending_type ? done->pending_type : without(c, value->type, TYPE_UNDEFINED));
  }
  if (!exits) {
    Binding *from = name ? find(truthy, name) : NULL;
    Binding *other = name ? find(c->values, name) : NULL;
    bool agreed = from && other && from->assignment_type && from->type == other->type;
    if (!agreed && from && other && from->assignment_type && c->graph.types[from->type].kind == TYPE_LIB &&
        v2_relate(&c->graph, from->type, other->type) == REL_TRUE && v2_relate(&c->graph, other->type, from->type) == REL_TRUE)
      agreed = true;
    if (!agreed && from && other && from->assignment_type && c->graph.types[from->type].kind == TYPE_RECORD &&
        c->graph.types[other->type].kind == TYPE_RECORD && accepts_argument(c, from->type, other->type, 0)) {
      from->type = other->type;
      agreed = true;
    }
    c->values = c->terminated ? truthy : before;
    if (agreed && !c->terminated)
      narrow_binding(c, name, from->type);
  }
  if (!exits && name && node(c, i).child_count == 2 && node(c, test).kind == KPrefixUnaryExpression &&
      *text(c, test) == '!' && node(c, child(c, test, 0)).kind == KIdentifier) {
    Binding *from = find(truthy, name);
    if (from && from->assignment_type && (c->graph.types[no].kind == TYPE_DEFERRED || c->graph.types[no].kind == TYPE_PROMISE) && from->type != yes && from->type != TYPE_POISON &&
        (c->graph.types[from->type].kind == TYPE_PROMISE ||
         (c->graph.types[from->type].kind == TYPE_DEFERRED && c->graph.types[expand_alias(c, from->type)].kind == TYPE_UNION &&
          without(c, expand_alias(c, from->type), TYPE_UNDEFINED) == expand_alias(c, from->type))) &&
        without(c, from->assignment_type, TYPE_UNDEFINED) == no)
      narrow_binding(c, name, no);
  }
  /* After a guarded initialization both paths contain the property. */
  if (!exits && name && node(c, i).child_count == 2 && node(c, test).kind == KPrefixUnaryExpression &&
      *text(c, test) == '!' && node(c, child(c, test, 0)).kind == KPropertyAccessExpression) {
    for (FlowNode *f = then; f && f != start && f->kind != FLOW_JOIN; f = f->before) {
      if (f->kind != FLOW_ASSIGN || node(c, f->syntax).kind != KBinaryExpression)
        continue;
      if (eq(text(c, child(c, f->syntax, 0)), name)) {
        if (node(c, child(c, f->syntax, 2)).kind == KNewExpression)
          narrow_binding(c, name, no);
        break;
      }
    }
  }
  c->terminated &= exits;
  flow(c, FLOW_JOIN, i, then);
  return true;
}

static bool breaks_loop(Checker *c, uint32_t i) {
  V2AstNode n = node(c, i);
  switch (n.kind) {
  case KBreakStatement: return true;
  case KForStatement: case KForInStatement: case KForOfStatement: case KWhileStatement: case KDoStatement:
  case KSwitchStatement: case KFunctionExpression: case KArrowFunction: case KFunctionDeclaration: case KClassDeclaration:
    return false;
  default:
    for (uint32_t j = 0; j < n.child_count; j++)
      if (breaks_loop(c, child(c, i, j)))
        return true;
    return false;
  }
}

static bool loop(Checker *c, uint32_t i) {
  V2AstNode n = node(c, i);
  bool counted = n.kind == KForStatement;
  if (counted && n.child_count == 1 && node(c, child(c, i, 0)).kind == KBlock) {
    c->loops++;
    bool ok = statement(c, child(c, i, 0));
    c->loops--;
    c->terminated = false;
    return ok;
  }
  bool omitted_init = false, omitted_update = false;
  if (counted && n.child_count == 3) {
    V2LexerState l = {.s = c->source, .size = n.end, .end = n.pos};
    v2_next(&l);
    v2_next(&l);
    v2_next(&l);
    omitted_init = l.kind == KSemicolonToken;
    if (!omitted_init) {
      l.end = node(c, child(c, i, 0)).end;
      v2_next(&l);
      if (l.kind == KSemicolonToken) {
        v2_next(&l);
        omitted_update = l.kind != KSemicolonToken;
      }
    }
  }
  if (n.child_count != (counted ? 4 - omitted_init - omitted_update : 2))
    return false;
  Binding *saved = c->values;
  if (counted) {
    uint32_t init = child(c, i, 0);
    if ((!omitted_init && !(node(c, init).kind == KVariableDeclarationList ? statement(c, init) : synth_expr(c, init) != TYPE_POISON)) ||
        (!omitted_update && synth_expr(c, child(c, i, 2 - omitted_init)) == TYPE_POISON))
      return false;
  }
  uint32_t condition = child(c, i, n.kind == KWhileStatement ? 0 : 1 - omitted_init);
  uint32_t body = child(c, i, counted ? 3 - omitted_init - omitted_update : n.kind == KWhileStatement ? 1 : 0);
  c->loops++;
  TypeId test = synth_expr(c, condition);
  bool ok = test != TYPE_POISON && test != TYPE_VOID &&
      (n.kind != KWhileStatement || narrow_conjunction(c, condition, 0)) && statement(c, body);
  c->loops--;
  c->terminated = ok && node(c, condition).kind == KTrueKeyword && !breaks_loop(c, body);
  c->values = saved;
  return ok;
}

static bool try_statement(Checker *c, uint32_t i) {
  if (node(c, i).child_count != 2)
    return false;
  uint32_t clause = child(c, i, 1);
  if (node(c, clause).kind == KBlock) {
    if (!statement(c, child(c, i, 0)))
      return false;
    bool exits = c->terminated;
    c->terminated = false;
    if (!statement(c, clause))
      return false;
    c->terminated |= exits;
    return true;
  }
  if (node(c, clause).kind == KCatchClause && node(c, clause).child_count == 1) {
    if (!statement(c, child(c, i, 0)))
      return false;
    bool exits = c->terminated;
    c->terminated = false;
    bool ok = statement(c, child(c, clause, 0));
    c->terminated &= exits;
    return ok;
  }
  if (node(c, clause).kind != KCatchClause || node(c, clause).child_count != 2 ||
      !statement(c, child(c, i, 0)))
    return false;
  uint32_t decl = child(c, clause, 0);
  if (node(c, decl).kind != KVariableDeclaration || node(c, decl).child_count != 1 ||
      node(c, child(c, decl, 0)).kind != KIdentifier)
    return false;
  Binding *saved = c->values;
  bool exits = c->terminated;
  push(c, &c->values, text(c, child(c, decl, 0)), c->project->catch_any ? TYPE_ANY : TYPE_UNKNOWN, true);
  c->terminated = false;
  bool ok = statement(c, child(c, clause, 1));
  c->terminated &= exits;
  c->values = saved;
  return ok;
}

static bool broad_switch(Checker *c, uint32_t block, TypeId subject) {
  Binding *saved = c->values;
  bool outer_break = c->switch_break, fallback = false, exits = true;
  uint32_t test = child(c, node(c, block).parent, 0);
  const char *operand = NULL;
  unsigned covered = 0;
  TypeId group = TYPE_NEVER, remaining = TYPE_UNKNOWN;
  if (node(c, test).kind == KTypeOfExpression && node(c, child(c, test, 0)).kind == KIdentifier) {
    Binding *b = find(c->values, text(c, child(c, test, 0)));
    if (b && b->type == TYPE_UNKNOWN)
      operand = b->name;
    if (b && c->graph.types[b->type].kind == TYPE_UNION) {
      V2Type u = c->graph.types[b->type];
      bool supported = true;
      for (uint32_t j = 0; j < u.count; j++) {
        V2Type arm = c->graph.types[u.members[j]];
        supported &= u.members[j] == TYPE_STRING || arm.kind == TYPE_ARRAY || arm.kind == TYPE_FUNCTION;
      }
      if (supported) {
        operand = b->name;
        remaining = b->type;
      }
    }
  }
  c->switch_break = false;
  c->switches++;
  for (uint32_t j = 0; j < node(c, block).child_count; j++) {
    uint32_t clause = child(c, block, j);
    V2AstNode n = node(c, clause);
    uint32_t k = 0;
    if (n.kind == KCaseClause) {
      TypeId label = synth_expr(c, child(c, clause, k++));
      const char *literal = literal_key(c, label);
      if (literal)
        label = string_type(c, TYPE_LITERAL, literal);
      if (v2_relate(&c->graph, label, subject) != REL_TRUE)
        return false;
    } else if (n.kind != KDefaultClause)
      return false;
    else
      fallback = true;
    c->values = saved;
    c->terminated = false;
    if (operand && n.kind == KCaseClause) {
      uint32_t label = child(c, clause, 0);
      if (node(c, label).kind != KStringLiteral)
        return false;
      const char *tag = slice(c, label, 1, 1);
      static const char *const names[] = {"string", "number", "boolean", "bigint", "symbol", "undefined", "function", "object"};
      static const TypeId primitives[] = {TYPE_STRING, TYPE_NUMBER, TYPE_BOOLEAN, TYPE_BIGINT, TYPE_SYMBOL, TYPE_UNDEFINED};
      unsigned index = 0;
      while (index < 8 && tag && !eq(tag, names[index]))
        index++;
      if (!tag || index == 8)
        return false;
      covered |= 1u << index;
      TypeId part = index < 6 ? primitives[index] : index == 6 ? library_type(c, "Function") : pair(c, TYPE_OBJECT, TYPE_NULL);
      if (remaining != TYPE_UNKNOWN) {
        V2Type u = c->graph.types[find(saved, operand)->type];
        part = TYPE_NEVER;
        for (uint32_t h = 0; h < u.count; h++) {
          TypeId arm = u.members[h];
          unsigned kind = arm == TYPE_STRING ? 0 : c->graph.types[arm].kind == TYPE_FUNCTION ? 6 : 7;
          if (kind == index) {
            part = pair(c, part, arm);
            remaining = without(c, remaining, arm);
          }
        }
        if (part == TYPE_NEVER || remaining == TYPE_POISON)
          return false;
      }
      group = pair(c, group, part);
      if (group == TYPE_POISON)
        return false;
      if (n.child_count == 1)
        continue;
      narrow_binding(c, operand, group);
      group = TYPE_NEVER;
    } else if (operand && remaining != TYPE_UNKNOWN && j + 1 == node(c, block).child_count) {
      TypeId rest = pair(c, remaining, group);
      if (rest == TYPE_POISON)
        return false;
      narrow_binding(c, operand, rest);
    }
    for (; k < n.child_count; k++)
      if (!statement(c, child(c, clause, k)))
        return false;
    if (n.child_count > (uint32_t)(n.kind == KCaseClause) && !c->terminated) {
      if (operand && j + 1 < node(c, block).child_count)
        return false;
      exits = false;
    }
  }
  c->switches--;
  c->values = saved;
  c->terminated = (fallback || covered == 0xff) && exits && c->terminated && !c->switch_break;
  c->switch_break = outer_break;
  return true;
}

static bool switch_statement(Checker *c, uint32_t i) {
  uint32_t id = child(c, i, 0), block = child(c, i, 1);
  if (node(c, block).kind != KCaseBlock)
    return false;
  const char *name = text(c, id);
  TypeId remaining = synth_expr(c, id);
  V2Type subject = c->graph.types[remaining];
  if (subject.kind == TYPE_UNION && subject.count && c->graph.types[subject.members[0]].kind == TYPE_ENUM) {
    TypeId owner = c->graph.types[subject.members[0]].parameter;
    for (uint32_t k = 1; k < subject.count; k++)
      if (c->graph.types[subject.members[k]].parameter != owner)
        return false;
    if (!owner || !reference(c, id) || node(c, id).kind != KPropertyAccessExpression)
      return owner && broad_switch(c, block, owner);
    for (uint32_t k = 0; k < node(c, block).child_count; k++)
      if (node(c, child(c, block, k)).kind == KDefaultClause)
        return broad_switch(c, block, owner);
    const char *key = text(c, child(c, id, 1));
    const char *receiver = text(c, child(c, id, 0));
    Binding *b = find(c->values, receiver);
    if (!b || c->graph.types[b->type].kind != TYPE_UNION)
      return broad_switch(c, block, owner);
    V2Type variants = c->graph.types[b->type];
    Binding *saved = c->values;
    TypeId group = TYPE_NEVER;
    c->switches++;
    for (uint32_t k = 0; k < node(c, block).child_count; k++) {
      uint32_t clause = child(c, block, k);
      if (node(c, clause).kind != KCaseClause)
        return false;
      TypeId tag = synth_expr(c, child(c, clause, 0));
      if (v2_relate(&c->graph, tag, owner) != REL_TRUE)
        return false;
      for (uint32_t m = 0; m < variants.count; m++) {
        Property *p = member(c->graph.types[variants.members[m]], key);
        if (p && p->type == tag)
          group = pair(c, group, variants.members[m]);
      }
      if (node(c, clause).child_count == 1)
        continue;
      if (group == TYPE_NEVER || group == TYPE_POISON)
        return false;
      narrow_binding(c, receiver, group);
      for (uint32_t j = 1; j < node(c, clause).child_count; j++)
        if (!statement(c, child(c, clause, j)))
          return false;
      if (!c->terminated)
        return false;
      c->values = saved;
      c->terminated = false;
      group = TYPE_NEVER;
    }
    c->switches--;
    return true;
  }
  if (subject.kind == TYPE_UNION && v2_relate(&c->graph, remaining, TYPE_STRING) == REL_TRUE &&
      node(c, block).child_count && node(c, child(c, block, 0)).kind == KCaseClause &&
      node(c, child(c, child(c, block, 0), 0)).kind == KIdentifier)
    return broad_switch(c, block, remaining);
  if (c->graph.types[remaining].kind == TYPE_ENUM ||
      v2_relate(&c->graph, TYPE_STRING, remaining) == REL_TRUE)
    return broad_switch(c, block, remaining);
  if (subject.kind == TYPE_UNION && node(c, id).kind == KPropertyAccessExpression &&
      v2_relate(&c->graph, remaining, TYPE_STRING) == REL_TRUE)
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

static bool bind_object(Checker *c, uint32_t pattern, TypeId source, bool writable) {
  TypeId excluded = TYPE_NEVER;
  for (uint32_t j = 0; j < node(c, pattern).child_count; j++) {
    uint32_t part = child(c, pattern, j);
    uint32_t count = node(c, part).child_count;
    if (node(c, part).kind != KBindingElement || !count || count > 2)
      return decline(c, part, "unsupported object binding");
    uint32_t key = child(c, part, 0), id = child(c, part, count - 1);
    if (node(c, id).kind != KIdentifier)
      return decline(c, id, "unsupported nested target");
    TypeId type;
    if (node(c, key).kind == KDotDotDotToken && j + 1 == node(c, pattern).child_count) {
      type = combine_records(c, source, excluded, true);
    } else {
      if (node(c, key).kind != KIdentifier)
        return false;
      if (count == 2) {
        V2LexerState l = {.s = c->source, .size = node(c, part).end, .end = node(c, key).end};
        v2_next(&l);
        if (l.kind != KColonToken)
          return false;
      }
      type = project_property(c, source, text(c, key), 0);
      excluded = pair(c, excluded, string_type(c, TYPE_LITERAL, text(c, key)));
    }
    if (type == TYPE_POISON)
      return decline(c, part, "unsupported destructuring projection");
    push(c, &c->values, text(c, id), type, writable);
    track(c, c->values, id, LOCAL_VALUE);
  }
  return true;
}

static bool bind_tuple(Checker *c, uint32_t pattern, TypeId value, bool writable) {
  V2Type t = c->graph.types[value];
  Binding *first = NULL;
  for (uint32_t j = 0; j < node(c, pattern).child_count; j++) {
    uint32_t el = child(c, pattern, j);
    if (node(c, el).kind == KBindingElement && !node(c, el).child_count)
      continue;
    bool rest = t.kind == TYPE_ARRAY && node(c, el).child_count == 2 &&
        node(c, child(c, el, 0)).kind == KDotDotDotToken && j + 1 == node(c, pattern).child_count;
    if (node(c, el).kind != KBindingElement || (!rest && node(c, el).child_count != 1))
      return decline(c, el, "unsupported tuple binding");
    TypeId entry = TYPE_NEVER;
    for (uint32_t k = 0; k < (t.kind == TYPE_UNION ? t.count : 1); k++) {
      V2Type arm = t.kind == TYPE_UNION ? c->graph.types[t.members[k]] : t;
      if (arm.kind == TYPE_ANY)
        entry = TYPE_ANY;
      else if (arm.kind == TYPE_ARRAY)
        entry = pair(c, entry, arm.base);
      else if (arm.kind == TYPE_TUPLE && arm.count > j)
        entry = pair(c, entry, arm.members[j]);
      else
        return decline(c, el, "missing tuple binding element");
    }
    if (entry == TYPE_POISON)
      return false;
    if (rest)
      entry = array_of(c, entry);
    uint32_t target = child(c, el, rest);
    if (node(c, target).kind == KObjectBindingPattern) {
      if (!bind_object(c, target, entry, writable))
        return false;
      continue;
    }
    if (node(c, target).kind == KArrayBindingPattern) {
      if (!bind_tuple(c, target, entry, writable))
        return false;
      continue;
    }
    if (node(c, target).kind != KIdentifier)
      return false;
    push(c, &c->values, text(c, target), entry, writable);
    track(c, c->values, child(c, el, 0), LOCAL_VALUE);
    if (!writable && !j)
      first = c->values;
    if (j == 1 && first && t.kind == TYPE_UNION && t.count == 2) {
      V2Type a = c->graph.types[t.members[0]], b = c->graph.types[t.members[1]];
      if (a.kind == TYPE_TUPLE && b.kind == TYPE_TUPLE && a.count == 2 && b.count == 2) {
        if (b.members[0] == TYPE_UNDEFINED) {
          V2Type tmp = a;
          a = b;
          b = tmp;
        }
        if (a.members[0] == TYPE_UNDEFINED && b.members[1] == TYPE_UNDEFINED &&
            a.members[1] != TYPE_UNDEFINED && v2_relate(&c->graph, b.members[0], TYPE_EXCEPTION) == REL_TRUE) {
          first->pending_value = c->values;
          first->pending_type = a.members[1];
        }
      }
    }
  }
  return true;
}

static bool destructure(Checker *c, uint32_t pattern, uint32_t init) {
  bool fallback = node(c, init).kind == KBinaryExpression && node(c, init).child_count == 3 &&
      node(c, child(c, init, 1)).kind == KQuestionQuestionToken &&
      node(c, child(c, init, 2)).kind == KObjectLiteralExpression && !node(c, child(c, init, 2)).child_count;
  TypeId type = fallback ? without(c, without(c, synth_expr(c, child(c, init, 0)), TYPE_UNDEFINED), TYPE_NULL) :
      synth_expr(c, init);
  V2Type source = c->graph.types[type];
  if (source.kind == TYPE_RECORD && !fallback && node(c, pattern).child_count) {
    uint32_t last = child(c, pattern, node(c, pattern).child_count - 1);
    if (node(c, last).child_count == 2 && node(c, child(c, last, 0)).kind == KDotDotDotToken)
      return bind_object(c, pattern, type, node(c, node(c, node(c, pattern).parent).parent).flags & 1);
  }
  if (source.kind == TYPE_ARRAY && !fallback) {
    for (uint32_t k = 0; k < node(c, pattern).child_count; k++) {
      uint32_t part = child(c, pattern, k);
      if (node(c, part).kind != KBindingElement || !node(c, part).child_count || node(c, part).child_count > 2)
        return false;
      uint32_t key = child(c, part, 0), id = child(c, part, node(c, part).child_count - 1);
      if (node(c, id).kind != KIdentifier || find(c->values, text(c, id)))
        return false;
      bool length = eq(text(c, key), "length") && key == id;
      if (!length && (node(c, key).kind != KNumericLiteral || strspn(text(c, key), "0123456789") != strlen(text(c, key))))
        return false;
      push(c, &c->values, text(c, id), length ? TYPE_NUMBER : source.base, false);
      track(c, c->values, id, LOCAL_VALUE);
    }
    return true;
  }
  if (source.kind != TYPE_RECORD && source.kind != TYPE_UNION && type != TYPE_ANY)
    return false;
  for (uint32_t j = 0; j < node(c, pattern).child_count; j++) {
    uint32_t part = child(c, pattern, j);
    V2AstNode n = node(c, part);
    if (n.kind != KBindingElement || !n.child_count || n.child_count > 2 ||
        node(c, child(c, part, 0)).kind != KIdentifier)
      return false;
    const char *name = text(c, child(c, part, 0));
    TypeId value = project_property(c, type, name, 0);
    if (fallback)
      value = pair(c, value, TYPE_UNDEFINED);
    if (value == TYPE_POISON)
      return decline(c, part, "unsupported binding property");
    if (n.child_count == 2) {
      uint32_t def = child(c, part, 1);
      V2LexerState l = {.s = c->source, .size = n.end, .end = node(c, child(c, part, 0)).end};
      v2_next(&l);
      if (l.kind == KColonToken && node(c, def).kind == KIdentifier) {
        name = text(c, def);
        if (find(c->values, name))
          return false;
        push(c, &c->values, name, value, false);
        continue;
      }
      value = without(c, value, TYPE_UNDEFINED);
      if (node(c, def).kind == KIdentifier || check_expr(c, def, value, def) == TYPE_POISON)
        return false;
    }
    if (find(c->values, name))
      return decline(c, part, "unsupported shadowed binding");
    push(c, &c->values, name, value, node(c, node(c, node(c, pattern).parent).parent).flags & 1);
  }
  if (source.kind == TYPE_RECORD && source.literal && eq(source.literal, "ReadableStreamReadResult") &&
      node(c, pattern).child_count == 2 && node(c, child(c, pattern, 0)).child_count == 1 &&
      node(c, child(c, pattern, 1)).child_count == 1) {
    Binding *done = find(c->values, "done"), *value = find(c->values, "value");
    if (done && value && !done->writable && !value->writable &&
        ((done == c->values && value == done->next) || (value == c->values && done == value->next)))
      done->pending_value = value;
  }
  return true;
}

/* Conditional aliases can be recursive. Every terminating arm must meet
   the bound, and a recursive edge alone is not evidence for it. */
static bool check_result_arms(Checker *c, TypeId id, TypeId target, const TypeMapper *path, unsigned depth, bool *witness) {
  if (depth >= 96 || !id || id == TYPE_POISON)
    return false;
  if (v2_relate(&c->graph, id, target) == REL_TRUE) {
    *witness = true;
    return true;
  }
  V2Type t = c->graph.types[id], expected = c->graph.types[target];
  if (t.kind == TYPE_UNION) {
    for (uint32_t k = 0; k < t.count; k++)
      if (!check_result_arms(c, t.members[k], target, path, depth + 1, witness))
        return false;
    return true;
  }
  if (t.kind == TYPE_PARAMETER)
    return check_result_arms(c, t.base, target, path, depth + 1, witness);
  if (t.kind == TYPE_INDEXED) {
    if (t.default_type)
      return check_result_arms(c, t.default_type, target, path, depth + 1, witness);
    V2Type map = c->graph.types[t.base];
    if (map.kind == TYPE_DEFERRED && map.base == TYPE_OBJECT && map.aliasCount == 2 &&
        c->graph.types[map.aliasTypeArguments[0]].kind == TYPE_PARAMETER)
      return check_result_arms(c, map.aliasTypeArguments[1], target, path, depth + 1, witness);
  }
  if (t.kind != TYPE_DEFERRED)
    return false;
  if (t.conditional)
    return check_result_arms(c, t.aliasTypeArguments[2], target, path, depth + 1, witness) &&
           check_result_arms(c, t.aliasTypeArguments[3], target, path, depth + 1, witness);
  if (t.parameter && c->graph.types[t.parameter].kind == TYPE_ALIAS) {
    for (const TypeMapper *p = path; p; p = p->next)
      if (p->parameter == t.parameter && p->argument == target)
        return true;
    TypeMapper current = {t.parameter, target, path};
    return check_result_arms(c, c->graph.types[t.parameter].base, target, &current, depth + 1, witness);
  }
  if (t.aliasCount == 2 && t.base == TYPE_OBJECT && expected.kind == TYPE_ARRAY && expected.readonly &&
      c->graph.types[t.aliasTypeArguments[0]].kind == TYPE_PARAMETER) {
    V2Type keys = c->graph.types[c->graph.types[t.aliasTypeArguments[0]].base];
    if (keys.literal && eq(keys.literal, "keyof") && keys.aliasCount == 1) {
      V2Type sequence = c->graph.types[bound(c, keys.aliasTypeArguments[0])];
      if (sequence.kind == TYPE_ARRAY || c->graph.types[sequence.base].kind == TYPE_ARRAY) {
        return check_result_arms(c, t.aliasTypeArguments[1], expected.base, path, depth + 1, witness);
      }
    }
  }
  return false;
}

static bool result_bound(Checker *c, TypeId id, TypeId target) {
  bool witness = false;
  return check_result_arms(c, id, target, NULL, 0, &witness) && witness;
}

/* Erasing a homomorphic mapped tuple replaces the input type parameter
   with any. For a distributive test of the form X extends Y ? X : Y,
   the resulting union contains any. Keep this rule local to overloads. */
static bool erased_tuple_map(Checker *c, V2Type application, V2Type target) {
  if (target.kind != TYPE_ARRAY || !target.readonly || application.kind != TYPE_DEFERRED ||
      !application.parameter || c->graph.types[application.parameter].kind != TYPE_ALIAS)
    return false;
  V2Type alias = c->graph.types[application.parameter], map = c->graph.types[alias.base];
  if (map.base != TYPE_OBJECT || map.aliasCount != 2 || !alias.parameters ||
      alias.aliasCount != application.aliasCount)
    return false;
  TypeId key = map.aliasTypeArguments[0];
  V2Type domain = c->graph.types[c->graph.types[key].base];
  if (!domain.literal || !eq(domain.literal, "keyof") || domain.aliasCount != 1)
    return false;
  TypeId input = domain.aliasTypeArguments[0];
  bool erased = false;
  for (uint32_t k = 0; k < alias.aliasCount; k++)
    if (alias.parameters[k] == input && c->graph.types[application.aliasTypeArguments[k]].kind == TYPE_PARAMETER)
      erased = true;
  V2Type item = c->graph.types[map.aliasTypeArguments[1]];
  if (!erased || !item.parameter || c->graph.types[item.parameter].kind != TYPE_ALIAS)
    return false;
  V2Type op = c->graph.types[item.parameter], body = c->graph.types[op.base];
  if (!body.conditional || body.aliasCount != 4 || body.aliasTypeArguments[0] != body.aliasTypeArguments[2] ||
      !op.parameters || op.aliasCount != item.aliasCount)
    return false;
  V2Type yes = c->graph.types[body.aliasTypeArguments[1]], no = c->graph.types[body.aliasTypeArguments[3]];
  if (!yes.parameter || yes.parameter != no.parameter || yes.aliasCount != no.aliasCount)
    return false;
  for (uint32_t j = 0; j < yes.aliasCount; j++)
    if (yes.aliasTypeArguments[j] != no.aliasTypeArguments[j])
      return false;
  for (uint32_t j = 0; j < op.aliasCount; j++) {
    V2Type indexed = c->graph.types[item.aliasTypeArguments[j]];
    if (body.aliasTypeArguments[0] == op.parameters[j] && indexed.kind == TYPE_INDEXED &&
        indexed.base == input && indexed.parameter == key && c->graph.types[op.parameters[j]].base == target.base)
      return true;
  }
  return false;
}

/* Overload compatibility uses erased signatures. Keep the original parameters
   for overload selection and for checking the implementation body. */
static bool overload_related(Checker *c, TypeId a, TypeId b, unsigned depth) {
  if (depth >= 64 || a == TYPE_POISON || b == TYPE_POISON)
    return false;
  if (v2_relate(&c->graph, a, b) == REL_TRUE)
    return true;
  V2Type x = c->graph.types[a], y = c->graph.types[b];
  if (erased_tuple_map(c, x, y))
    return true;
  if (x.kind == TYPE_DEFERRED && y.kind == TYPE_UNION && x.parameter)
    for (uint32_t k = 0; k < y.count; k++)
      if (y.members[k] == TYPE_STRING && result_bound(c, a, TYPE_STRING))
        return true;
  if (x.kind == TYPE_DEFERRED && (b == TYPE_STRING || y.kind == TYPE_ARRAY) &&
      result_bound(c, a, b))
    return true;
  if (x.kind == TYPE_TUPLE && y.kind == TYPE_DEFERRED && y.literal && eq(y.literal, "rest tuple") &&
      y.trailing_rest && y.aliasCount == 2 && x.count && (!x.readonly || y.readonly)) {
    V2Type tail = c->graph.types[bound(c, y.aliasTypeArguments[1])];
    if (tail.kind != TYPE_ARRAY || !overload_related(c, x.members[0], y.aliasTypeArguments[0], depth + 1))
      return false;
    for (uint32_t k = 1; k < x.count; k++)
      if (!overload_related(c, x.members[k], tail.base, depth + 1))
        return false;
    return true;
  }
  if (x.kind == TYPE_DEFERRED && y.kind == TYPE_DEFERRED && x.literal && y.literal &&
      eq(x.literal, "rest tuple") && eq(y.literal, "rest tuple") && x.trailing_rest && y.trailing_rest && x.aliasCount == y.aliasCount &&
      (y.readonly || !x.readonly)) {
    for (uint32_t j = 0; j < x.aliasCount; j++)
      if (!overload_related(c, x.aliasTypeArguments[j], y.aliasTypeArguments[j], depth + 1))
        return false;
    return true;
  }
  if (x.kind == TYPE_TUPLE && y.kind == TYPE_TUPLE && x.count == y.count &&
      x.optional_count == y.optional_count && (!x.readonly || y.readonly)) {
    for (uint32_t j = 0; j < x.count; j++)
      if (!overload_related(c, x.members[j], y.members[j], depth + 1))
        return false;
    return true;
  }
  if (x.kind == TYPE_DEFERRED && x.literal && eq(x.literal, "Exclude") && x.aliasCount == 2)
    return overload_related(c, x.aliasTypeArguments[0], b, depth + 1);
  if (y.all_keys && y.base == TYPE_ANY && (x.kind == TYPE_ARRAY || x.kind == TYPE_TUPLE ||
      (x.kind == TYPE_DEFERRED && c->graph.types[x.base].kind == TYPE_ARRAY)))
    return true;
  if (x.kind == TYPE_DEFERRED && x.base == TYPE_OBJECT && y.all_keys && y.base == TYPE_ANY)
    return true;
  if (x.kind == TYPE_DEFERRED && x.base == TYPE_OBJECT && b == TYPE_OBJECT)
    return true;
  if (x.kind == TYPE_DEFERRED && x.literal && eq(x.literal, "keyof") && b == keys(c))
    return true;
  if (x.kind == TYPE_DEFERRED && y.kind == TYPE_DEFERRED && x.parameter && x.parameter == y.parameter && x.aliasCount == y.aliasCount) {
    for (uint32_t k = 0; k < x.aliasCount; k++)
      if (!overload_related(c, x.aliasTypeArguments[k], y.aliasTypeArguments[k], depth + 1))
        return false;
    return true;
  }
  if (y.kind == TYPE_DEFERRED && y.parameter && c->graph.types[y.parameter].kind == TYPE_ALIAS) {
    V2Type alias = c->graph.types[y.parameter];
    if (alias.base && c->graph.types[alias.base].kind == TYPE_FUNCTION && x.kind == TYPE_FUNCTION)
      return overload_related(c, a, alias.base, depth + 1);
    if (alias.base && (c->graph.types[alias.base].kind == TYPE_UNION ||
        c->graph.types[alias.base].kind == TYPE_DEFERRED)) {
      TypeId expanded = expand_alias(c, b);
      if (expanded != b && expanded != TYPE_POISON)
        return overload_related(c, a, expanded, depth + 1);
    }
    if (alias.base && alias.parameters && alias.aliasCount == y.aliasCount &&
        c->graph.types[alias.base].kind == TYPE_APPLICATION) {
      V2Type shape = c->graph.types[alias.base];
      TypeId *args = alloc_zero(c->graph.arena, shape.count * sizeof *args);
      for (uint32_t k = 0; k < shape.count; k++) {
        args[k] = shape.members[k];
        for (uint32_t j = 0; j < y.aliasCount; j++)
          if (args[k] == alias.parameters[j])
            args[k] = y.aliasTypeArguments[j];
      }
      shape.members = args;
      return overload_related(c, a, v2_type(&c->graph, shape), depth + 1);
    }
  }
  if (x.kind == TYPE_APPLICATION && y.kind == TYPE_RECORD && !y.signature && !y.base) {
    V2Type shape = c->graph.types[x.base];
    if (shape.kind != TYPE_RECORD || shape.base || shape.signature)
      return false;
    for (Property *p = shape.properties; p; p = p->next) {
      Property *q = member(y, p->name);
      if (!q && p->optional)
        continue;
      if (!q || q->owner != p->owner ||
          !overload_related(c, p->type, q->type, depth + 1))
        return false;
    }
    return true;
  }
  if (x.kind == TYPE_DEFERRED && x.intersection) {
    if (y.all_keys && y.base == TYPE_ANY)
      for (uint32_t k = 0; k < x.aliasCount; k++)
        if (overload_related(c, x.aliasTypeArguments[k], b, depth + 1))
          return true;
    for (uint32_t k = 0; k < x.aliasCount; k++)
      if (x.aliasTypeArguments[k] == b)
        return true;
    if (y.kind == TYPE_RECORD && !y.signature && !y.base && y.properties) {
      for (Property *p = y.properties; p; p = p->next) {
        bool found = false;
        for (uint32_t k = 0; k < x.aliasCount; k++) {
          TypeId arm = x.aliasTypeArguments[k];
          V2Type shape = c->graph.types[arm];
          if (shape.kind == TYPE_DEFERRED && shape.parameter) {
            V2Type alias = c->graph.types[shape.parameter];
            V2Type body = c->graph.types[alias.base];
            if (body.intersection && body.aliasCount == 2 && shape.aliasCount && alias.parameters) {
              V2Type omit = c->graph.types[body.aliasTypeArguments[0]];
              if (omit.kind == TYPE_DEFERRED && omit.aliasCount == 2 && omit.aliasTypeArguments[0] == alias.parameters[0]) {
                TypeId source = shape.aliasTypeArguments[0];
                if (c->graph.types[source].kind == TYPE_APPLICATION)
                  source = c->graph.types[source].base;
                shape = c->graph.types[source];
                if (v2_relate(&c->graph, string_type(c, TYPE_LITERAL, p->name), omit.aliasTypeArguments[1]) == REL_TRUE)
                  shape = c->graph.types[body.aliasTypeArguments[1]];
              }
            }
          }
          if (shape.kind == TYPE_DEFERRED && shape.parameter && overload_related(c, arm, b, depth + 1)) {
            found = true;
            break;
          }
          Property *q = member(shape.kind == TYPE_APPLICATION ? c->graph.types[shape.base] : shape, p->name);
          if (q && q->owner == p->owner && (!q->optional || p->optional) &&
              overload_related(c, q->type, p->type, depth + 1))
            found = true;
        }
        if (!found && !p->optional)
          return false;
      }
      return true;
    }
  }
  if (x.kind == TYPE_DEFERRED && x.parameter && c->graph.types[x.parameter].kind == TYPE_ALIAS &&
      c->graph.types[x.parameter].base) {
    V2Type alias = c->graph.types[x.parameter];
    V2Type body = c->graph.types[alias.base];
    if (body.intersection && body.aliasCount == 2 && x.aliasCount && alias.parameters) {
      V2Type omit = c->graph.types[body.aliasTypeArguments[0]];
      if (omit.kind == TYPE_DEFERRED && omit.aliasCount == 2 && omit.aliasTypeArguments[0] == alias.parameters[0]) {
        TypeId source = x.aliasTypeArguments[0];
        if (c->graph.types[source].kind == TYPE_APPLICATION)
          source = c->graph.types[source].base;
        TypeId rest = combine_records(c, source, omit.aliasTypeArguments[1], true);
        if (rest != TYPE_POISON) {
          body.aliasTypeArguments = alloc_zero(c->graph.arena, 2 * sizeof(TypeId));
          body.aliasTypeArguments[0] = rest;
          body.aliasTypeArguments[1] = c->graph.types[alias.base].aliasTypeArguments[1];
          return overload_related(c, v2_type(&c->graph, body), b, depth + 1);
        }
      }
    }
    return overload_related(c, alias.base, b, depth + 1);
  }
  if (x.kind == TYPE_DEFERRED && x.literal && eq(x.literal, "NonNullable") && x.aliasCount == 1) {
    TypeId domain = bound(c, x.aliasTypeArguments[0]);
    return overload_related(c, without(c, without(c, domain, TYPE_NULL), TYPE_UNDEFINED), b, depth + 1);
  }
  if (x.kind == TYPE_DEFERRED && x.conditional)
    return overload_related(c, x.aliasTypeArguments[2], b, depth + 1) &&
           overload_related(c, x.aliasTypeArguments[3], b, depth + 1);
  if (x.kind == TYPE_PARAMETER || y.kind == TYPE_PARAMETER)
    return true;
  if (y.kind == TYPE_APPLICATION && y.base == a && y.count == x.parameter_count)
    return !memcmp(x.parameters, y.members, y.count * sizeof(TypeId));
  if (x.kind == TYPE_UNION) {
    for (uint32_t k = 0; k < x.count; k++)
      if (!overload_related(c, x.members[k], b, depth + 1))
        return false;
    return true;
  }
  if (y.kind == TYPE_UNION) {
    for (uint32_t k = 0; k < y.count; k++)
      if (overload_related(c, a, y.members[k], depth + 1))
        return true;
    return false;
  }
  if (x.kind == TYPE_TUPLE && y.kind == TYPE_ARRAY && (!x.readonly || y.readonly)) {
    for (uint32_t k = 0; k < x.count; k++)
      if (!overload_related(c, x.members[k], y.base, depth + 1))
        return false;
    return true;
  }
  if (x.kind == TYPE_DEFERRED && c->graph.types[x.base].kind == TYPE_ARRAY && y.kind == TYPE_ARRAY && (!x.readonly || y.readonly))
    return overload_related(c, x.base, b, depth + 1);
  if (x.kind == TYPE_ARRAY && y.kind == TYPE_ARRAY && (!x.readonly || y.readonly))
    return overload_related(c, x.base, y.base, depth + 1);
  if (x.kind == TYPE_PROMISE && y.kind == TYPE_PROMISE)
    return overload_related(c, x.base, y.base, depth + 1);
  if (x.kind == TYPE_COLLECTION && eq(x.literal, "PromiseLike") && y.kind == TYPE_PROMISE)
    return overload_related(c, x.members[0], y.base, depth + 1);
  if (x.signature && y.signature && (x.kind == TYPE_FUNCTION || (x.kind == TYPE_RECORD && !x.properties)) &&
      (y.kind == TYPE_FUNCTION || (y.kind == TYPE_RECORD && !y.properties))) {
    Signature *left = x.signature, *right = y.signature;
    if (!left->overload && !right->overload && right->rest && right->count == 1 &&
        c->graph.types[right->parameters[0]].kind == TYPE_ARRAY && c->graph.types[right->parameters[0]].base == TYPE_ANY)
      return overload_related(c, left->result, right->result, depth + 1);
    if (left->overload || right->overload || left->rest != right->rest)
      return false;
    if (left->count != right->count || left->required > right->required)
      return false;
    for (uint32_t k = 0; k < left->count; k++)
      if (!overload_related(c, right->parameters[k], left->parameters[k], depth + 1))
        return false;
    return overload_related(c, left->result, right->result, depth + 1);
  }
  if ((x.kind == TYPE_APPLICATION && y.kind == TYPE_APPLICATION && x.base == y.base) ||
      (x.kind == TYPE_COLLECTION && y.kind == TYPE_COLLECTION && eq(x.literal, y.literal))) {
    if (x.count != y.count)
      return false;
    for (uint32_t k = 0; k < x.count; k++) {
      V2Type owner = c->graph.types[x.base];
      unsigned variance = x.kind == TYPE_APPLICATION && k < owner.parameter_count ?
          c->graph.types[owner.parameters[k]].variance : VAR_DEFAULT;
      if ((variance != VAR_IN && !overload_related(c, x.members[k], y.members[k], depth + 1)) ||
          ((variance & VAR_IN) && !overload_related(c, y.members[k], x.members[k], depth + 1)))
        return false;
    }
    return true;
  }
  return false;
}

static bool implements_methods(Checker *c, TypeId source, TypeId target) {
  V2Type actual = c->graph.types[source], expected = c->graph.types[target];
  if (expected.kind == TYPE_COLLECTION && eq(expected.literal, "Iterable") && expected.count == 2) {
    Property *method = member(actual, "[Symbol.iterator]");
    Signature *fn = method && !method->owner && !method->optional ? c->graph.types[method->type].signature : NULL;
    if (!fn || fn->required || fn->generic || fn->overload)
      return false;
    V2Type result = c->graph.types[fn->result];
    return result.kind == TYPE_COLLECTION && result.count >= 2 && eq(result.literal, "Generator") &&
        v2_relate(&c->graph, result.members[0], expected.members[0]) == REL_TRUE &&
        v2_relate(&c->graph, result.members[1], expected.members[1]) == REL_TRUE;
  }
  if (expected.kind != TYPE_RECORD || expected.signature || expected.base)
    return false;
  for (Property *p = expected.properties; p; p = p->next) {
    Property *q = member(actual, p->name);
    if (!q || q->owner || q->optional)
      return false;
    Signature *need = c->graph.types[p->type].signature;
    Signature *have = c->graph.types[q->type].signature;
    if (!need || !have) {
      if (v2_relate(&c->graph, q->type, p->type) != REL_TRUE)
        return false;
      continue;
    }
    if (have->overload && have->implementation)
      have = have->overload;
    for (; need; need = need->overload) {
      bool found = false;
      for (Signature *s = have; s; s = s->overload) {
        if (s->rest && s->count == 1 && c->graph.types[s->parameters[0]].kind == TYPE_TUPLE) {
          V2Type tuple = c->graph.types[s->parameters[0]];
          bool matches = tuple.count == need->count && tuple.count - tuple.optional_count <= need->required;
          for (uint32_t k = 0; matches && k < tuple.count; k++)
            matches = overload_related(c, need->parameters[k], tuple.members[k], 0);
          if (matches && (!s->result || overload_related(c, s->result, need->result, 0)))
            found = true;
          continue;
        }
        if (s->type_count != need->type_count || s->count != need->count || s->required > need->required ||
            (!(s->result == source && need->result == target) && !overload_related(c, s->result, need->result, 0)) ||
            (need->predicate && (!s->predicate || !overload_related(c, s->predicate, need->predicate, 0))))
          continue;
        bool match = true;
        for (uint32_t k = 0; k < need->count; k++)
          match &= overload_related(c, need->parameters[k], s->parameters[k], 0);
        found |= match;
      }
      if (!found) {
        if (c->trace)
          fprintf(stderr, "Incompatible method %s\n", p->name);
        return false;
      }
    }
  }
  return true;
}

static bool returns_value(Checker *c, uint32_t i) {
  V2AstNode n = node(c, i);
  switch (n.kind) {
  case KReturnStatement: return n.child_count != 0;
  case KFunctionExpression: case KArrowFunction: case KFunctionDeclaration: case KClassDeclaration:
    return false;
  default:
    for (uint32_t k = 0; k < n.child_count; k++)
      if (returns_value(c, child(c, i, k)))
        return true;
    return false;
  }
}

static bool reverse_parameters(Checker *c, uint32_t i, uint32_t first, uint32_t count) {
  bool reverse = false;
  if (count == 2) {
    uint32_t left = child(c, i, first), right = child(c, i, first + 1);
    uint32_t a = node(c, child(c, left, 0)).kind == KConstKeyword;
    uint32_t b = node(c, child(c, right, 0)).kind == KConstKeyword;
    if (node(c, left).child_count == a + 2 && node(c, right).child_count > b) {
      uint32_t constraint = child(c, left, a + 1);
      if (node(c, constraint).kind == KIndexedAccessType && node(c, constraint).child_count == 2 &&
          reference_to(c, child(c, constraint, 0), text(c, child(c, right, b))))
        return true;
    }
    if (node(c, left).child_count == 2 && node(c, right).child_count) {
      uint32_t constraint = child(c, left, 1);
      V2LexerState lexer = {.s = c->source, .size = node(c, left).end, .end = node(c, child(c, left, 0)).end};
      v2_next(&lexer);
      if (lexer.kind == KExtendsKeyword && node(c, constraint).kind == KTypeReference)
        for (uint32_t j = 1; j < node(c, constraint).child_count; j++)
          reverse |= reference_to(c, child(c, constraint, j), text(c, child(c, right, 0)));
    }
  }
  return reverse;
}

/* Erasing the generic receiver does not erase the optional configuration
   carried by a rebuilt result. Check the omitted configuration separately
   from the ordinary covariant comparison of alias arguments. */
static bool omitted_configuration(Checker *c, Signature *overload, Signature *impl) {
  if (overload->overload || overload->count != 1 || overload->type_count != 1 ||
      impl->required != 1 || impl->count < 2 || impl->type_count || !impl->result)
    return false;
  V2Type a = c->graph.types[overload->result], b = c->graph.types[impl->result];
  if (a.kind != TYPE_DEFERRED || b.kind != TYPE_DEFERRED || !a.parameter || a.parameter != b.parameter ||
      a.aliasCount != impl->count || a.aliasCount != b.aliasCount ||
      a.aliasTypeArguments[0] != overload->parameters[0] || !overload_related(c, b.aliasTypeArguments[0], impl->parameters[0], 0))
    return false;
  V2Type alias = c->graph.types[a.parameter], body = c->graph.types[alias.base];
  if (body.conditional && alias.parameters && body.aliasTypeArguments[0] == alias.parameters[0])
    body = c->graph.types[body.aliasTypeArguments[2]];
  if (!body.intersection || body.aliasCount != 2)
    return false;
  V2Type omit = c->graph.types[body.aliasTypeArguments[0]], record = c->graph.types[body.aliasTypeArguments[1]];
  if (!omit.literal || !eq(omit.literal, "Omit") || record.kind != TYPE_RECORD)
    return false;
  uint32_t last = impl->count - 1;
  TypeId option = b.aliasTypeArguments[last];
  if (a.aliasTypeArguments[last] != TYPE_UNDEFINED || c->graph.types[option].kind != TYPE_UNION ||
      !overload_related(c, option, impl->parameters[last], 0) || !alias.parameters || alias.aliasCount != impl->count)
    return false;
  V2Type value = c->graph.types[without(c, option, TYPE_UNDEFINED)];
  if (value.kind != TYPE_RECORD && !(value.parameter && c->graph.types[c->graph.types[value.parameter].base].kind == TYPE_UNION))
    return false;
  for (Property *p = record.properties; p; p = p->next) {
    V2Type field = c->graph.types[p->type];
    if (p->type == alias.parameters[last] || (field.kind == TYPE_DEFERRED && field.parameter &&
        field.aliasCount && field.aliasTypeArguments[field.aliasCount - 1] == alias.parameters[last]))
      return true;
  }
  return false;
}

static bool declare_function(Checker *c, uint32_t i, uint32_t j) {
  uint32_t count = node(c, i).child_count;
  bool async = j < count && node(c, child(c, i, j)).kind == KAsyncKeyword;
  j += async;
  bool generator = j < count && node(c, child(c, i, j)).kind == KAsteriskToken;
  j += generator;
  /* An anonymous default function has no local name. The binder exports
     it under the default keyword, which occupies the name slot here. */
  bool anonymous = node(c, i).kind == KFunctionDeclaration && j == 1 && count > 2 &&
      node(c, child(c, i, 0)).kind == KExportKeyword && node(c, child(c, i, j)).kind == KDefaultKeyword &&
      node(c, child(c, i, j + 1)).kind != KIdentifier;
  if (j >= count || (!anonymous && node(c, child(c, i, j)).kind != KIdentifier &&
                     !(node(c, i).kind == KMethodDeclaration && (node(c, child(c, i, j)).kind == KComputedPropertyName ||
                       node(c, child(c, i, j)).kind == KStringLiteral))))
    return false;
  const char *name = text(c, child(c, i, j++));
  Signature *sig = NEW(c->graph.arena, Signature);
  sig->parameters = alloc_zero(c->graph.arena, count * sizeof *sig->parameters);
  sig->async = async;
  sig->generator = generator;
  sig->parameters_at = alloc_zero(c->graph.arena, count * sizeof *sig->parameters_at);
  Binding *types = c->types;
  uint32_t first = j;
  while (j < count && node(c, child(c, i, j)).kind == KTypeParameter)
    j++;
  sig->type_count = j - first;
  if (sig->type_count) {
    sig->type_params = alloc_zero(c->graph.arena, sig->type_count * sizeof *sig->type_params);
    bool reverse = reverse_parameters(c, i, first, sig->type_count);
    for (uint32_t pos = 0; pos < sig->type_count; pos++) {
      uint32_t k = reverse ? j - 1 - pos : first + pos;
      uint32_t param = child(c, i, k);
      uint32_t constraint = node(c, param).child_count == 2 ? child(c, param, 1) : i;
      TypeId type;
      if (k == first + 1 && j == first + 2 && node(c, constraint).kind == KTypeOperator &&
          node(c, constraint).child_count == 1 && !strncmp(text(c, constraint), "keyof", 5) &&
          reference_to(c, child(c, constraint, 0), c->types->name)) {
        type = v2_type(&c->graph, (V2Type){.kind = TYPE_PARAMETER, .base = TYPE_UNKNOWN, .parameter = sig->parameter});
        sig->key_parameter = type;
        push(c, &c->types, text(c, child(c, param, 0)), type, false);
      } else {
        c->open++;
        type = type_parameter(c, param);
        c->open--;
      }
      if (type == TYPE_POISON)
        return false;
      sig->type_params[k - first] = type;
      if (k == first) {
        sig->parameter = type;
        sig->constraint = c->graph.types[type].base;
      }
    }
  }
  while (j < count && node(c, child(c, i, j)).kind == KParameter) {
    uint32_t param = child(c, i, j++);
    uint32_t arity = node(c, param).child_count;
    if (arity == 2 && !sig->count && !sig->this_type && eq(text(c, child(c, param, 0)), "this")) {
      sig->this_type = annotation(c, child(c, param, 1));
      if (sig->this_type == TYPE_POISON)
        return false;
      continue;
    }
    if (arity == 3 && node(c, child(c, param, 0)).kind == KDotDotDotToken &&
        node(c, child(c, param, 1)).kind == KIdentifier) {
      bool conditional = sig->type_count && node(c, child(c, param, 2)).kind == KConditionalType;
      c->open += conditional;
      TypeId rest = annotation(c, child(c, param, 2));
      c->open -= conditional;
      V2Type shape = c->graph.types[bound(c, rest)];
      if (shape.kind == TYPE_DEFERRED && c->graph.types[shape.base].kind == TYPE_ARRAY)
        shape = c->graph.types[shape.base];
      if (shape.kind != TYPE_ARRAY && (sig->count || shape.kind != TYPE_TUPLE))
        return decline(c, param, "non-array rest parameter");
      sig->rest = true;
      sig->parameters[sig->count++] = rest;
      break;
    }
    if (arity == 1 && node(c, child(c, param, 0)).kind == KObjectBindingPattern &&
        !node(c, child(c, param, 0)).child_count) {
      sig->parameters[sig->count++] = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD});
      sig->required = sig->count;
      continue;
    }
    if ((arity != 2 && arity != 3) || (node(c, child(c, param, 0)).kind != KIdentifier &&
        !(node(c, child(c, param, 0)).kind == KObjectBindingPattern && (arity == 2 ||
          (node(c, child(c, param, 2)).kind == KObjectLiteralExpression && !node(c, child(c, param, 2)).child_count)))))
      return false;
    sig->parameters_at[sig->count] = *location(c, child(c, param, 0));
    sig->parameters_at[sig->count].message = text(c, child(c, param, 0));
    uint32_t syntax = child(c, param, arity - 1);
    uint16_t kind = node(c, syntax).kind;
    bool initial = kind == KStringLiteral || kind == KTrueKeyword || kind == KFalseKeyword ||
        kind == KNumericLiteral || kind == KBigIntLiteral || builtin(c, syntax, "Infinity") ||
        (arity == 2 && kind == KNewExpression) ||
        (kind == KAsExpression && node(c, syntax).child_count == 2 && node(c, child(c, syntax, 0)).kind == KNumericLiteral);
    bool typed_default = arity == 3 && node(c, child(c, param, 1)).kind != KQuestionToken;
    if (typed_default && kind == KNullKeyword)
      initial = true;
    if (typed_default && (kind == KArrayLiteralExpression || kind == KObjectLiteralExpression) && !node(c, syntax).child_count)
      initial = true;
    if (typed_default && kind == KNewExpression && node(c, syntax).child_count == 1 &&
        builtin(c, child(c, syntax, 0), "Uint8Array"))
      initial = true;
    bool delayed = typed_default && ((kind == KObjectLiteralExpression && node(c, syntax).child_count) || kind == KCallExpression || kind == KIdentifier || kind == KArrowFunction ||
          kind == KRegularExpressionLiteral || kind == KPropertyAccessExpression);
    if (delayed)
      initial = true;
    if (typed_default && !initial)
      return decline(c, syntax, "unsupported parameter default");
    TypeId type = TYPE_POISON;
    if (arity == 2 && kind == KBinaryExpression && node(c, syntax).child_count == 3 &&
        node(c, child(c, syntax, 1)).kind == KMinusToken && node(c, child(c, syntax, 2)).kind == KNumericLiteral &&
        node(c, child(c, syntax, 0)).kind == KPropertyAccessExpression && node(c, child(c, syntax, 0)).child_count == 2 &&
        eq(text(c, child(c, child(c, syntax, 0), 1)), "length")) {
      uint32_t receiver = child(c, child(c, syntax, 0), 0);
      for (uint32_t k = 0; k < sig->count; k++)
        if (sig->parameters_at[k].message && eq(sig->parameters_at[k].message, text(c, receiver)) &&
            c->graph.types[bound(c, sig->parameters[k])].kind == TYPE_FUNCTION) {
          initial = true;
          type = TYPE_NUMBER;
        }
    } else if (arity == 2 && kind == KPropertyAccessExpression && node(c, syntax).child_count == 2 &&
        node(c, child(c, syntax, 0)).kind == KIdentifier && eq(text(c, child(c, syntax, 1)), "length")) {
      for (uint32_t k = 0; k < sig->count; k++)
        if (sig->parameters_at[k].message && eq(sig->parameters_at[k].message, text(c, child(c, syntax, 0))) &&
            c->graph.types[sig->parameters[k]].kind == TYPE_ARRAY) {
          initial = true;
          type = TYPE_NUMBER;
        }
    } else if (arity == 2 && kind == KIdentifier && !initial && node(c, i).kind == KMethodDeclaration) {
      Binding *value = find(c->values, text(c, syntax));
      if (value && c->graph.types[value->type].kind == TYPE_FUNCTION) {
        use_binding(c, value);
        initial = true;
        type = value->type;
      }
      uint32_t root = c->ast->root;
      for (uint32_t k = 0; k < node(c, root).child_count; k++) {
        uint32_t fn = child(c, root, k);
        if (node(c, fn).kind != KFunctionDeclaration || !node(c, fn).child_count ||
            !eq(text(c, child(c, fn, 0)), text(c, syntax)))
          continue;
        Checker local = *c;
        local.functions = NULL;
        local.self = 0;
        local.types = types;
        if (initial || !declare_function(&local, fn, 0) || !local.signatures[fn]->result)
          return decline(c, syntax, "ambiguous default function");
        c->graph = local.graph;
        type = local.functions->type;
        initial = true;
      }
    } else if ((arity == 2 || (arity == 3 && !typed_default)) && sig->type_count &&
               (kind == KConditionalType || (kind == KIndexedAccessType && node(c, syntax).child_count == 2 &&
                node(c, child(c, syntax, 0)).kind == KIndexedAccessType))) {
      c->open++;
      type = annotation(c, syntax);
      c->open--;
    } else if (arity == 2 && kind == KArrowFunction) {
      initial = true;
      type = typed_arrow(c, syntax, false);
    } else
      type = typed_default ? annotation(c, child(c, param, 1)) :
             initial ? widen(c, synth_expr(c, syntax)) : annotation(c, syntax);
    if (typed_default && !delayed && check_expr(c, syntax, type, syntax) == TYPE_POISON)
      return false;
    if (initial) {
      type = pair(c, type, TYPE_UNDEFINED);
      if (type == TYPE_POISON)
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
  sig->ambient = c->module->declaration || (node(c, i).kind == KFunctionDeclaration &&
      node(c, child(c, i, node(c, child(c, i, 0)).kind == KExportKeyword)).kind == KDeclareKeyword);
  if (sig->ambient && sig->implementation)
    return false;
  count -= sig->implementation;
  if (count < j || count - j > 1 || (j == count && !sig->implementation))
    return false;
  if (j < count && node(c, child(c, i, j)).kind == KTypePredicate) {
    uint32_t predicate = child(c, i, j);
    bool asserts = node(c, predicate).child_count >= 2 && node(c, child(c, predicate, 0)).kind == KAssertsKeyword;
    bool truth = asserts && node(c, predicate).child_count == 2;
    if (!truth && node(c, predicate).child_count != 2u + asserts)
      return decline(c, predicate, "unsupported predicate shape");
    uint32_t subject = child(c, predicate, asserts);
    if (node(c, subject).kind == KIdentifier) {
      uint32_t k = 0;
      while (k < sig->count && (!sig->parameters_at[k].message || !eq(text(c, subject), sig->parameters_at[k].message)))
        k++;
      if (k == sig->count)
        return decline(c, subject, "unbound predicate subject");
      if (!k)
        sig->first_name = text(c, subject);
    } else if (!c->self || node(c, subject).kind != KThisType)
      return false;
    c->open += !!sig->type_count;
    sig->predicate = truth ? 0 : annotation(c, child(c, predicate, 1 + asserts));
    c->open -= !!sig->type_count;
    if (sig->predicate == TYPE_POISON)
      return false;
    sig->result = asserts ? TYPE_VOID : TYPE_BOOLEAN;
  } else if (j < count && (node(c, child(c, i, j)).kind == KConditionalType ||
             (node(c, child(c, i, j)).kind == KTypeReference && (!sig->implementation || find(c->functions, name))) ||
             (node(c, child(c, i, j)).kind == KFunctionType && (!sig->implementation ||
              (node(c, child(c, i, j)).child_count && node(c, child(c, child(c, i, j), 0)).kind == KTypeParameter))) ||
             (node(c, child(c, i, j)).kind == KIntersectionType && !sig->implementation)) && sig->type_count) {
    c->open++;
    sig->result = annotation(c, child(c, i, j));
    c->open--;
  } else
    sig->result = j != count ? annotation(c, child(c, i, j)) :
        !sig->generator && !sig->async && !returns_value(c, child(c, i, count)) ? TYPE_VOID : TYPE_ERROR;
  c->types = types;
  if (sig->result == TYPE_POISON)
    return false;
  Binding *old = find(c->functions, name);
  if (old) {
    sig->overload = c->graph.types[old->type].signature;
    if (sig->overload->implementation || (!sig->result && !sig->implementation))
      return false;
    if (sig->implementation)
      for (Signature *s = sig->overload; s; s = s->overload) {
        if (omitted_configuration(c, s, sig)) {
          Binding *first = old;
          while (first && c->graph.types[first->type].signature != s)
            first = find(first->next, name);
          if (first && first->declaration && suppressed_line(c, first->declaration - 1))
            diagnostic(c, first->declaration - 1, 2394, "This overload signature is not compatible with its implementation signature.");
        }
        if (sig->result && !overload_related(c, s->result, sig->result, 0))
          return decline(c, i, "incompatible overload result");
        if (sig->rest && sig->count == 1 && c->graph.types[sig->parameters[0]].kind == TYPE_DEFERRED) {
          V2Type tuple = c->graph.types[sig->parameters[0]];
          if (tuple.literal && eq(tuple.literal, "rest tuple") && tuple.trailing_rest && tuple.aliasCount == 2 &&
              c->graph.types[bound(c, tuple.aliasTypeArguments[1])].kind == TYPE_ARRAY) {
            TypeId element = c->graph.types[bound(c, tuple.aliasTypeArguments[1])].base;
            if (!s->required || !overload_related(c, s->parameters[0], tuple.aliasTypeArguments[0], 0))
              return decline(c, i, "incompatible tuple head");
            for (uint32_t h = 1; h < s->count; h++) {
              TypeId part = s->parameters[h];
              if (s->rest && h + 1 == s->count && c->graph.types[bound(c, part)].kind == TYPE_ARRAY)
                part = c->graph.types[bound(c, part)].base;
              if (!overload_related(c, part, element, 0))
                return decline(c, i, "incompatible tuple tail");
            }
            continue;
          }
        }
        if (sig->rest && sig->count == 1 && c->graph.types[sig->parameters[0]].kind == TYPE_TUPLE) {
          V2Type tuple = c->graph.types[sig->parameters[0]];
          if (s->count > tuple.count || s->required < tuple.count - tuple.optional_count)
            return decline(c, i, "overload outside tuple rest arity");
          for (uint32_t k = 0; k < s->count; k++)
            if (!overload_related(c, s->parameters[k], tuple.members[k], 0))
              return decline(c, i, "incompatible tuple rest overload");
          continue;
        }
        if (sig->rest && sig->count && c->graph.types[sig->parameters[sig->count - 1]].kind == TYPE_ARRAY) {
          TypeId element = c->graph.types[sig->parameters[sig->count - 1]].base;
          if (s->required < sig->required)
            return decline(c, i, "incompatible overload arity");
          for (uint32_t k = 0; k < s->count; k++) {
            TypeId part = s->parameters[k];
            if (s->rest && k + 1 == s->count && c->graph.types[part].kind == TYPE_ARRAY)
              part = c->graph.types[part].base;
            TypeId target = k + 1 < sig->count ? sig->parameters[k] : element;
            if (!overload_related(c, part, target, 0) &&
                (k + 1 >= sig->count || !overload_related(c, target, part, 0)))
              return decline(c, i, "incompatible rest overload");
          }
          continue;
        }
        if (s->required > sig->count || s->required < sig->required)
          return decline(c, i, "incompatible overload arity");
        for (uint32_t k = 0; k < s->count && k < sig->count; k++)
          if (!(sig->rest && k + 1 == sig->count && !s->rest &&
                c->graph.types[sig->parameters[k]].kind == TYPE_ARRAY &&
                overload_related(c, s->parameters[k], c->graph.types[sig->parameters[k]].base, 0)) &&
              !overload_related(c, s->parameters[k], sig->parameters[k], 0) &&
              !overload_related(c, sig->parameters[k], s->parameters[k], 0))
            return decline(c, child(c, i, 1 + sig->async + sig->generator + sig->type_count + k), "unsupported overload parameter relation");
      }
  }
  c->signatures[i] = sig;
  TypeId type = v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = sig});
  push(c, &c->functions, name, type, false);
  c->functions->declaration = i + 1;
  return type != TYPE_POISON;
}

static bool function(Checker *c, uint32_t i, uint32_t j) {
  Signature *sig = c->signatures[i];
  if (!sig)
    return false;
  if (c->in_function) {
    Checker local = *c;
    local.in_function = local.terminated = local.async = false;
    local.loops = local.switches = local.yielded = 0;
    if (node(c, i).kind == KFunctionDeclaration)
      local.self = 0;
    if (!function(&local, i, j))
      return false;
    c->graph = local.graph;
    c->tail = local.tail;
    return true;
  }
  if (sig->result && !sig->implementation)
    return true;

  uint32_t function_name = child(c, i, j + sig->async + sig->generator);
  j += 1 + sig->async + sig->generator;
  Binding *outer = c->values, *types = c->types;
  for (uint32_t k = 0; k < sig->type_count; k++) {
    uint32_t param = child(c, i, j++);
    push(c, &c->types, c->graph.types[sig->type_params[k]].literal ? c->graph.types[sig->type_params[k]].literal :
        text(c, child(c, param, 0)), sig->type_params[k], false);
  }
  TypeId saved_self = c->self;
  if (sig->this_type) {
    c->self = sig->this_type;
    j++;
  }
  for (uint32_t k = 0; k < sig->count; k++) {
    uint32_t param = child(c, i, j++);
    const char *key = text(c, child(c, param, sig->rest && k + 1 == sig->count));
    for (Binding *b = c->values; b != outer; b = b->next)
      if (eq(key, b->name))
        return false;
    TypeId type = sig->parameters[k];
    if (k >= sig->required && !sig->rest) {
      uint32_t value = child(c, param, node(c, param).child_count - 1);
      uint16_t kind = node(c, value).kind;
      if ((node(c, param).child_count == 3 || (node(c, param).child_count == 2 && (kind == KIdentifier || kind == KPropertyAccessExpression))) &&
          node(c, child(c, param, 1)).kind != KQuestionToken && (kind == KCallExpression || kind == KIdentifier || kind == KArrowFunction ||
          kind == KRegularExpressionLiteral || kind == KPropertyAccessExpression ||
          (kind == KObjectLiteralExpression && node(c, value).child_count))) {
        if (kind != KIdentifier || !eq(text(c, value), "undefined") || find(c->values, "undefined"))
          type = without(c, type, TYPE_UNDEFINED);
        Signature *expected = c->graph.types[type].signature;
        Binding *binding = kind == KIdentifier ? find(c->values, text(c, value)) : NULL;
        Signature *overload = binding ? c->graph.types[binding->type].signature : NULL;
        bool identity = false;
        if (expected && expected->count == 1 && !expected->generic && !expected->rest && !expected->overload)
          for (Signature *fn = overload ? overload->overload : NULL; fn; fn = fn->overload)
            if (fn->count == 1 && fn->parameter && fn->parameters[0] == fn->parameter &&
                fn->result == fn->parameter && fn->constraint == TYPE_UNKNOWN &&
                v2_relate(&c->graph, expected->parameters[0], expected->result) == REL_TRUE)
              identity = true;
        if (identity)
          use_binding(c, binding);
        else if (check_expr(c, value, type, value) == TYPE_POISON)
          return decline(c, value, "unsupported parameter initializer");
      }
      if (kind == KStringLiteral || kind == KTrueKeyword || kind == KFalseKeyword || kind == KNumericLiteral || kind == KBigIntLiteral || kind == KBinaryExpression ||
          kind == KArrayLiteralExpression || kind == KObjectLiteralExpression || kind == KNewExpression ||
          kind == KAsExpression || builtin(c, value, "Infinity"))
        type = without(c, type, TYPE_UNDEFINED);
    }
    uint32_t pattern = child(c, param, 0);
    if (node(c, pattern).kind == KObjectBindingPattern) {
      for (uint32_t l = 0; l < node(c, pattern).child_count; l++) {
        uint32_t part = child(c, pattern, l);
        if (node(c, part).kind != KBindingElement || (node(c, part).child_count != 1 &&
            !(node(c, part).child_count == 2 && (node(c, child(c, part, 1)).kind == KNumericLiteral ||
              node(c, child(c, part, 1)).kind == KStringLiteral ||
              node(c, child(c, part, 1)).kind == KFalseKeyword || node(c, child(c, part, 1)).kind == KTrueKeyword ||
              node(c, child(c, part, 1)).kind == KArrayLiteralExpression))))
          return false;
        uint32_t name = child(c, part, 0);
        Property *field = instance_member(c, type, text(c, name));
        if (!field || field->owner || node(c, name).kind != KIdentifier)
          return false;
        TypeId value = field->optional ? pair(c, field->type, TYPE_UNDEFINED) : field->type;
        if (node(c, part).child_count == 2) {
          value = without(c, value, TYPE_UNDEFINED);
          if (check_expr(c, child(c, part, 1), value, part) == TYPE_POISON)
            return false;
        }
        push(c, &c->values, field->name, value, true);
        track(c, c->values, name, PARAMETER);
      }
      continue;
    }
    push(c, &c->values, key, type, true);
    track(c, c->values, child(c, param, sig->rest && k + 1 == sig->count), PARAMETER);
  }
  uint32_t count = node(c, i).child_count;
  bool explicit_type = sig->result != TYPE_ERROR;
  c->expected = expand_alias(c, sig->result);
  if ((c->expected == TYPE_POISON && c->graph.types[sig->result].kind == TYPE_DEFERRED) ||
      (c->graph.types[c->expected].intersection && c->graph.types[resolve_context(c, c->expected)].signature))
    c->expected = sig->result;
  c->async = sig->async;
  if (sig->generator) {
    V2Type iter = c->graph.types[sig->result];
    if (iter.kind != TYPE_COLLECTION || !eq(iter.literal, sig->async ? "AsyncGenerator" : "Generator"))
      return false;
    c->yielded = iter.members[0];
    c->expected = iter.members[1];
  } else if (c->async && explicit_type) {
    if (c->graph.types[sig->result].kind != TYPE_PROMISE)
      return false;
    c->expected = c->graph.types[sig->result].base;
    if (c->graph.types[c->expected].kind == TYPE_UNION)
      c->expected = contextual_union(c, c->expected);
  }
  c->in_function = true;
  c->inferred = TYPE_NEVER;
  FlowNode *outer_flow = c->flow;
  flow(c, FLOW_START, i, NULL);
  Signature *saved_signature = c->inferring_signature;
  Checker *saved_owner = c->inference_owner;
  c->inferring_signature = explicit_type ? NULL : sig;
  c->inference_owner = c;
  bool checked = statement(c, child(c, i, count - 1));
  c->inferring_signature = saved_signature;
  c->inference_owner = saved_owner;
  if (!checked)
    return false;
  bool partial = !c->terminated && c->inferred != TYPE_NEVER;
  if (partial) {
    if (explicit_type && v2_relate(&c->graph, TYPE_UNDEFINED, c->expected) == REL_FALSE)
      diagnostic(c, child(c, i, j), 2366, "Function lacks ending return statement and return type does not include 'undefined'.");
    else if (c->project->implicit_returns && (!explicit_type ||
             (c->expected != TYPE_ANY && v2_relate(&c->graph, TYPE_VOID, c->expected) == REL_FALSE)))
      diagnostic(c, explicit_type ? child(c, i, j) : function_name, 7030, "Not all code paths return a value.");
  }
  if (!partial && !c->terminated && explicit_type && c->expected != TYPE_VOID && c->expected != TYPE_UNDEFINED && c->expected != TYPE_ANY)
    diagnostic(c, child(c, i, j), 2355, "A function whose declared type is neither 'undefined', 'void', nor 'any' must return a value.");
  if (!explicit_type) {
    TypeId inferred = partial ? pair(c, c->inferred, TYPE_UNDEFINED) : !c->terminated ? TYPE_VOID : c->inferred;
    if (sig->recursive_boolean && inferred != TYPE_BOOLEAN)
      return decline(c, i, "unstable recursive return");
    sig->result = c->async ? promise(c, inferred) : inferred;
    for (Signature *s = sig->overload; s; s = s->overload)
      if (!overload_related(c, s->result, sig->result, 0))
        return decline(c, i, "unsupported overload return relation");
    if (sig->result == TYPE_POISON)
      return false;
    c->graph.relations = NULL;
  }
  c->async = false;
  c->yielded = 0;
  c->self = saved_self;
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
    if (eq(entry->name, name)) {
      if (!entry->value && entry->type == type && (c->graph.types[value].kind == TYPE_DEFERRED ||
          c->graph.types[value].kind == TYPE_FUNCTION || c->graph.types[type].namespace_entries ||
          (c->graph.types[value].kind == TYPE_UNIQUE && c->graph.types[type].kind == TYPE_ALIAS) ||
          (c->graph.types[value].kind == TYPE_CLASS &&
          c->graph.types[value].signature->result == type) ||
          ((c->graph.types[type].kind == TYPE_ALIAS || c->graph.types[type].kind == TYPE_UNION) &&
           c->graph.types[value].kind == TYPE_RECORD)))
        entry->value = value;
      return entry->type == type && entry->value == value;
    }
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
  use_binding(c, value);
  use_binding(c, type);
  if (!value && node(c, b.node).kind == KVariableDeclaration && c->modules[c->index].state == V2_CHECKING)
    return true;
  return publish(c, name, value ? value->type : 0, type ? type->type : 0) ||
      decline(c, b.node, format(c->graph.arena, "unresolved or conflicting export %s", name));
}

static bool type_only(Checker *c, uint32_t i) {
  V2LexerState l = {.s = c->source, .size = node(c, i).end, .end = c->ast->atoms[i].start};
  v2_next(&l);
  if (l.kind == KImportKeyword || l.kind == KExportKeyword)
    v2_next(&l);
  return l.kind == KTypeKeyword;
}

static void check_type_export(Checker *c, uint32_t item, TypeId value, bool only) {
  if (!only && !value && (c->project->verbatim || c->project->isolated))
    diagnostic(c, item, 1205, format(c->graph.arena,
        "Re-exporting a type when '%s' is enabled requires using 'export type'.",
        c->project->verbatim ? "verbatimModuleSyntax" : "isolatedModules"));
}

static bool link_module(Checker *c, uint32_t i) {
  V2AstNode n = node(c, i);
  bool importing = n.kind == KImportDeclaration;
  if (!n.child_count)
    return false;
  uint32_t spec = child(c, i, n.child_count - 1);
  if (!importing && n.child_count == 1 && node(c, spec).kind == KNamedExports) {
    if (c->modules[c->index].state == V2_CHECKING && !c->forwarding)
      return true;
    for (uint32_t j = 0; j < node(c, spec).child_count; j++) {
      uint32_t item = child(c, spec, j), count = node(c, item).child_count;
      if (!count || count > 2)
        return false;
      const char *name = text(c, child(c, item, 0));
      Binding *type = find(c->types, name), *value = find(c->values, name);
      if (!value)
        value = find(c->functions, name);
      bool only = type_only(c, i) || type_only(c, item);
      if (only)
        value = NULL;
      if (c->forwarding && !(only && type) && (!value || (c->graph.types[value->type].kind != TYPE_UNIQUE &&
          c->graph.types[value->type].kind != TYPE_CLASS)))
        continue;
      check_type_export(c, item, value ? value->type : 0, only);
      use_binding(c, value);
      use_binding(c, type);
      if (!publish(c, text(c, child(c, item, count - 1)), value ? value->type : 0, type ? type->type : 0))
        return false;
    }
    return true;
  }
  if (node(c, spec).kind != KStringLiteral)
    return false;
  const char *path = slice(c, spec, 1, 1);
  if (!path)
    return false;
  Edge *edge = c->module->edges;
  while (edge && !eq(edge->spec, path))
    edge = edge->next;
  if (!edge || !edge->target)
    return decline(c, spec, "unresolved module specifier");
  size_t k = 0;
  while (k < c->project->count && c->project->files[k] != edge->target)
    k++;
  if (k == c->project->count || c->modules[k].state == V2_UNCHECKED)
    return decline(c, spec, format(c->graph.arena, "dependency declined: %s", path));
  bool pending = c->modules[k].state != V2_CHECKED;
  if (importing && c->forwarding && pending && c->modules[k].state != V2_DECLARED)
    return true;
  bool early = c->modules[c->index].state == V2_CHECKING || c->forwarding;
  c->checked[i] = !pending || !early;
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
  if (!importing && node(c, list).kind == KNamespaceExport && node(c, list).child_count == 1) {
    const char *name = text(c, child(c, list, 0));
    Binding *binding = find(c->namespace_exports, name);
    if (!binding) {
      TypeId id = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .literal = name});
      if (id == TYPE_POISON || !publish(c, name, types ? 0 : id, id))
        return false;
      push(c, &c->namespace_exports, name, id, false);
      binding = c->namespace_exports;
      binding->declaration = list + 1;
    }
    if (binding->declaration != list + 1)
      return false;
    /* Barrels can be revisited as a cycle acquires new value exports. */
    V2Type *ns = &c->graph.types[binding->type];
    ns->namespace_entries = entries;
    for (V2Entry *e = entries; e && !types; e = e->next) {
      if (!e->value || member(*ns, e->name))
        continue;
      Property *p = NEW(c->graph.arena, Property);
      *p = (Property){.name = e->name, .type = e->value, .next = ns->properties, .readonly = true};
      ns->properties = p;
      c->graph.relations = NULL;
    }
    return true;
  }
  if (importing && node(c, list).kind == KNamespaceImport && node(c, list).child_count == 1) {
    const char *name = text(c, child(c, list, 0));
    if (!c->checked[list]) {
      if (find(c->values, name) || find(c->types, name))
        return decline(c, list, "duplicate namespace import");
      push(c, &c->types, name, 0, false);
      track(c, c->types, child(c, list, 0), types ? LOCAL_TYPE : LOCAL_VALUE);
      c->checked[list] = true;
    }
    Binding *ns_type = find(c->types, name);
    ns_type->namespace_entries = entries;
    if (types || (pending && early))
      return true;
    Property *head = NULL;
    for (V2Entry *e = entries; e; e = e->next)
      if (e->value) {
        Property *p = NEW(c->graph.arena, Property);
        *p = (Property){e->name, e->value, head, false, true};
        head = p;
      }
    TypeId ns = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = head});
    if (ns == TYPE_POISON)
      return false;
    push(c, &c->values, name, ns, false);
    c->values->usage = ns_type->usage;
    return true;
  }
  bool def = importing && node(c, list).kind == KIdentifier;
  if (!def && node(c, list).kind != (importing ? KNamedImports : KNamedExports))
    return false;
  for (uint32_t j = 0; j < (def ? 1 : node(c, list).child_count); j++) {
    uint32_t item = def ? list : child(c, list, j);
    bool linked = importing && c->checked[item];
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
    if (!e && early && pending)
      continue;
    if (!e)
      return decline(c, item, "unresolved module binding");
    bool only = types || (!def && type_only(c, item));
    TypeId value = only ? 0 : e->value;
    if (importing && only && !e->type && e->value) {
      if (!linked) {
        /* A type-only value import is usable in typeof, never as a value. */
        if (find(c->types, alias) || find(c->values, alias))
          return false;
        push(c, &c->types, alias, 0, false);
        c->types->query = e->value;
        track(c, c->types, def ? list : child(c, item, count - 1), LOCAL_TYPE);
        c->checked[item] = true;
      }
      continue;
    }
    if (!value && !e->type)
      return false;
    /* A class may have published only its type during cycle linkage. */
    if (importing && !only && !value && e->type && c->project->verbatim && c->checked[i])
      diagnostic(c, item, 1484, format(c->graph.arena,
          "'%s' is a type and must be imported using a type-only import when 'verbatimModuleSyntax' is enabled.", alias));
    if (linked) {
      if (value && !find(c->values, alias))
        push(c, &c->values, alias, value, false);
      continue;
    }
    if (!importing) {
      if (c->checked[i] && !c->forwarding)
        check_type_export(c, item, value, only);
      if (!publish(c, alias, value, e->type))
        return false;
    } else {
      if (find(c->types, alias) || find(c->values, alias))
        return false;
      c->checked[item] = true;
      uint32_t local = def ? list : child(c, item, count - 1);
      if (e->type) {
        push(c, &c->types, alias, e->type, false);
        c->types->namespace_entries = c->graph.types[e->type].namespace_entries;
        track(c, c->types, local, only ? LOCAL_TYPE : LOCAL_VALUE);
      }
      if (value) {
        push(c, &c->values, alias, value, false);
        track(c, c->values, local, LOCAL_VALUE);
      }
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
    track(c, c->types, child(c, i, j - 1), LOCAL_TYPE);
  }
  return true;
}

static bool check_alias(Checker *c, uint32_t i, uint32_t first, TypeId id, bool body) {
  V2Type alias = c->graph.types[id];
  if (alias.kind != TYPE_ALIAS || alias.aliasSymbol != i)
    return false;
  Binding *saved = c->types;
  bool reverse = reverse_parameters(c, i, first, alias.aliasCount);
  c->graph.types[id].parameters = alloc_zero(c->graph.arena, alias.aliasCount * sizeof(TypeId));
  for (uint32_t pos = 0; pos < alias.aliasCount; pos++) {
    uint32_t k = reverse ? alias.aliasCount - 1 - pos : pos;
    uint32_t param = child(c, i, first + k);
    c->open++;
    TypeId type = type_parameter(c, param);
    c->open--;
    if (type == TYPE_POISON)
      return false;
    alias.aliasTypeArguments[k] = c->graph.types[type].base;
    c->graph.types[id].parameters[k] = type;
    if (body && alias.aliasCount == 1)
      c->graph.types[id].parameter = type;
  }
  uint32_t syntax = child(c, i, first + alias.aliasCount);
  if (alias.aliasCount == 1 && mapped_alias(c, i, first, id, syntax)) {
    c->types = saved;
    return true;
  }
  if (body || node(c, syntax).kind == KFunctionType) {
    switch (node(c, syntax).kind) {
    case KConditionalType: case KIndexedAccessType: case KIntersectionType: case KUnionType:
    case KTupleType: case KTypeOperator: case KMappedType: case KFunctionType: case KConstructorType: case KTypeLiteral:
    case KTypeReference: case KArrayType: case KParenthesizedType: case KTemplateLiteralType:
      break;
    default: return decline(c, syntax, "unsupported generic alias body");
    }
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

static bool needs_super(Checker *c, uint32_t i, unsigned depth) {
  V2AstNode n = node(c, i);
  if (depth >= 128 || n.kind == KThisKeyword || n.kind == KSuperKeyword || n.kind == KReturnStatement)
    return true;
  if (n.kind == KFunctionDeclaration || n.kind == KFunctionExpression || n.kind == KClassDeclaration)
    return false;
  for (uint32_t k = 0; k < n.child_count; k++)
    if (needs_super(c, child(c, i, k), depth + 1))
      return true;
  return false;
}

/* Read omitted defaults in the declaring module, before its body is
   checked. Keep the original parameter IDs for forward constraints. */
static bool resolve_defaults(Checker *c, TypeId id, uint32_t first) {
  V2Type type = c->graph.types[id];
  if (!type.literal || c->annotation_depth >= 64)
    return false;
  for (size_t k = 0; k <= c->project->count; k++) {
    Checker *owner = k ? c->modules[k - 1].checker : c;
    if (!owner)
      continue;
    Binding *binding = find(owner->types, type.literal);
    if (!binding || binding->type != id || !binding->declaration)
      continue;
    uint32_t decl = node(owner, binding->declaration - 1).parent;
    if (node(owner, decl).kind != KInterfaceDeclaration && node(owner, decl).kind != KClassDeclaration)
      return false;
    uint32_t pos = 0;
    while (pos < node(owner, decl).child_count && child(owner, decl, pos) != binding->declaration - 1)
      pos++;
    if (++pos + type.parameter_count > node(owner, decl).child_count)
      return false;
    Binding *saved = owner->types;
    TypeId self = owner->self;
    unsigned depth = owner->annotation_depth;
    owner->graph = c->graph;
    owner->annotation_depth = c->annotation_depth + 1;
    owner->self = 0;
    owner->open++;
    bool ok = true;
    for (uint32_t j = 0; j < type.parameter_count; j++) {
      uint32_t param = child(owner, decl, pos + j);
      TypeId slot = type.parameters[j];
      if (j >= first && !owner->graph.types[slot].default_type) {
        TypeId actual = type_parameter(owner, param);
        if (actual == TYPE_POISON || !owner->graph.types[actual].default_type) {
          ok = false;
          break;
        }
        owner->graph.types[slot] = owner->graph.types[actual];
        owner->types->type = slot;
      } else {
        const char *name = owner->graph.types[slot].literal;
        if (!name)
          name = text(owner, child(owner, param, 0));
        push(owner, &owner->types, name, slot, false);
      }
    }
    owner->open--;
    owner->self = self;
    owner->annotation_depth = depth;
    owner->types = saved;
    c->graph = owner->graph;
    return ok;
  }
  return false;
}

static bool nominal_declaration(Checker *c, uint32_t i, uint32_t j) {
  V2AstNode n = node(c, i);
  bool cls = n.kind == KClassDeclaration;
  bool ambient = cls && j < n.child_count && node(c, child(c, i, j)).kind == KDeclareKeyword;
  j += ambient;
  bool abstract = cls && j < n.child_count && node(c, child(c, i, j)).kind == KAbstractKeyword;
  j += abstract;
  if (j >= n.child_count || node(c, child(c, i, j)).kind != KIdentifier)
    return false;
  const char *name = text(c, child(c, i, j++));
  Binding *header = find(c->types, name);
  if ((header && (header->declaration != child(c, i, j - 1) + 1 || !c->graph.types[header->type].parameters)) || (cls && find(c->values, name)))
    return false;
  TypeId id = header ? header->type : v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .literal = name});
  if (id == TYPE_POISON)
    return false;
  if (!header) {
    push(c, &c->types, name, id, false);
    c->types->declaration = child(c, i, j - 1) + 1;
    track(c, c->types, child(c, i, j - 1), LOCAL_TYPE);
  }
  Binding *saved = c->types;
  uint32_t first = j;
  while (j < n.child_count && node(c, child(c, i, j)).kind == KTypeParameter)
    j++;
  TypeId *params = header ? c->graph.types[id].parameters : alloc_zero(c->graph.arena, (j - first + 1) * sizeof *params);
  for (uint32_t k = first; k < j; k++) {
    if (header && c->graph.types[params[k - first]].incomplete) {
      c->open++;
      TypeId resolved = type_parameter(c, child(c, i, k));
      c->open--;
      if (resolved == TYPE_POISON)
        return decline(c, child(c, i, k), "invalid interface parameter");
      c->graph.types[params[k - first]] = c->graph.types[resolved];
      c->types->type = params[k - first];
      continue;
    }
    if (header) {
      push(c, &c->types, c->graph.types[params[k - first]].literal, params[k - first], false);
      continue;
    }
    c->open += cls;
    params[k - first] = type_parameter(c, child(c, i, k));
    c->open -= cls;
    if (params[k - first] == TYPE_POISON)
      return decline(c, child(c, i, k), "invalid type parameter or default");
  }
  TypeId param = params[0];
  c->graph.types[id].parameters = params;
  c->graph.types[id].parameter_count = j - first;
  for (uint32_t k = 0; k < j - first; k++)
    c->graph.types[id].lazy |= c->graph.types[params[k]].variance != VAR_DEFAULT;
  c->graph.types[id].parameter = param;
  c->self = id;
  if (!cls) {
    c->open++;
    TypeId body = record(c, i, j);
    c->open--;
    if (body == TYPE_POISON)
      return decline(c, i, "invalid generic interface member");
    for (uint32_t k = 0; k < j - first; k++)
      if (c->graph.types[params[k]].variance == VAR_IN) {
        PendingConstraint *check = NEW(c->graph.arena, PendingConstraint);
        *check = (PendingConstraint){body, params[k], i, c->input_checks};
        c->input_checks = check;
      }
    c->graph.types[id].properties = c->graph.types[body].properties;
    c->graph.types[id].signature = c->graph.types[body].signature;
    c->graph.types[id].base = c->graph.types[body].base;
    c->graph.types[id].number_index = c->graph.types[body].number_index;
    c->graph.types[id].construct = c->graph.types[body].construct;
  } else {
    Signature *ctor = NEW(c->graph.arena, Signature);
    ctor->result = id;
    ctor->abstract = abstract;
    ctor->implementation = true;
    ctor->parameter = param;
    ctor->constraint = param ? c->graph.types[param].base : 0;
    TypeId constructor = abstract && c->graph.types[id].construct ? c->graph.types[id].construct :
        v2_type(&c->graph, (V2Type){.kind = TYPE_CLASS, .signature = ctor});
    if (constructor == TYPE_POISON)
      return false;
    c->graph.types[constructor].signature = ctor;
    c->graph.types[constructor].incomplete = false;
    push(c, &c->values, name, constructor, false);
    c->values->usage = header ? header->usage : saved->usage;
    bool extends_error = false;
    TypeId parent = 0, parent_static = 0;
    while (j < n.child_count && node(c, child(c, i, j)).kind == KHeritageClause) {
      uint32_t clause = child(c, i, j++);
      if (!node(c, clause).child_count)
        return false;
      uint32_t base = child(c, clause, 0);
      if (node(c, base).kind == KExpressionWithTypeArguments) {
        if (extends_error || parent || node(c, clause).child_count != 1 || !node(c, base).child_count)
          return false;
        if (builtin(c, child(c, base, 0), "Map") || builtin(c, child(c, base, 0), "Set")) {
          const char *collection = text(c, child(c, base, 0));
          TypeId *args = alloc_zero(c->graph.arena, 2 * sizeof *args);
          args[0] = args[1] = TYPE_ANY;
          TypeId inherited = v2_type(&c->graph, (V2Type){.kind = TYPE_COLLECTION, .literal = collection,
              .members = args, .count = eq(collection, "Map") ? 2 : 1});
          if (inherited == TYPE_POISON)
            return false;
          c->graph.types[id].base = inherited;
          continue;
        }
        if (!builtin(c, child(c, base, 0), "Error")) {
          Binding *base_class = find(c->values, text(c, child(c, base, 0)));
          if (!base_class || c->graph.types[base_class->type].kind != TYPE_CLASS)
            return false;
          use_binding(c, base_class);
          Signature *inherited = c->graph.types[base_class->type].signature;
          parent = inherited->result;
          if (c->graph.types[parent].parameter_count) {
            TypeId saved = c->self;
            c->self = 0;
            parent = instantiate_record(c, parent, base, &inherited);
            c->self = saved;
            if (c->graph.types[parent].kind != TYPE_RECORD)
              return decline(c, base, "cannot instantiate base class");
          } else if (node(c, base).child_count != 1 || inherited->parameter)
            return false;
          if (parent == id)
            return false;
          parent_static = base_class->type;
          c->signatures[i] = inherited;
          continue;
        }
        extends_error = true;
        const char *keys[] = {"message", "name"};
        for (unsigned k = 0; k < 2; k++) {
          if (!lib_member(c, "Error", keys[k]))
            return false;
          Property *p = NEW(c->graph.arena, Property);
          *p = (Property){keys[k], TYPE_STRING, c->graph.types[id].properties};
          c->graph.types[id].properties = p;
        }
        c->signatures[i] = error_constructor(c);
      } else if (node(c, base).kind == KTypeLiteral && node(c, clause).child_count == 1) {
        if (annotation(c, base) == TYPE_POISON)
          return false;
        diagnostic(c, base, 2500, "A class can only implement an identifier/qualified-name with optional type arguments.");
      } else if (node(c, base).kind != KTypeReference)
        return false;
      else if (node(c, base).child_count == 2 && eq(text(c, child(c, base, 0)), "PromiseLike")) {
        TypeId promise_type = annotation(c, base);
        V2Type ref = c->graph.types[promise_type];
        if (ref.kind != TYPE_COLLECTION || !eq(ref.literal, "PromiseLike"))
          return false;
        c->graph.types[id].thenable = ref.members[0];
      }
    }
    c->self = id;
    if (parent)
      c->graph.types[id].heritage = parent;
    Binding *functions = c->functions;
    c->functions = NULL;
    Property *uninitialized = NULL;
    bool static_side = false, explicit_ctor = false;
    bool check_body = c->signatures[i] != NULL;
    for (uint32_t k = j; k < n.child_count; k++) {
      uint32_t m = child(c, i, k);
      if (node(c, m).kind == KConstructor && node(c, m).child_count > 2)
        check_body = true;
      if (node(c, m).kind == KConstructor && node(c, m).child_count >= 2 &&
          (node(c, child(c, m, 0)).child_count == 2 ||
           (node(c, child(c, m, 0)).child_count == 3 && node(c, child(c, child(c, m, 0), 1)).kind == KQuestionToken) ||
           (node(c, child(c, m, 0)).child_count == 3 && node(c, child(c, child(c, m, 0), 0)).kind == KReadonlyKeyword)) &&
          node(c, child(c, m, node(c, m).child_count - 1)).child_count > 1)
        check_body = true;
    }
    for (uint32_t k = j; k < n.child_count; k++) {
      uint32_t m = child(c, i, k);
      V2AstNode field = node(c, m);
      bool parameter = field.kind == KConstructor;
      if (parameter && abstract && field.child_count == 2 && node(c, child(c, m, 0)).kind == KParameter &&
          node(c, child(c, m, 0)).child_count == 3 && node(c, child(c, child(c, m, 0), 0)).kind == KDotDotDotToken &&
          node(c, child(c, m, 1)).kind == KBlock && !node(c, child(c, m, 1)).child_count) {
        TypeId rest = annotation(c, child(c, child(c, m, 0), 2));
        if (explicit_ctor || c->signatures[i] || c->graph.types[rest].kind != TYPE_ARRAY)
          return false;
        explicit_ctor = true;
        ctor->rest = true;
        ctor->count = 1;
        ctor->parameters = NEW(c->graph.arena, TypeId);
        ctor->parameters[0] = rest;
        continue;
      }
      if (parameter && (check_body || (field.child_count > 2 && node(c, child(c, m, 0)).kind == KParameter) ||
          (field.child_count == 2 &&
          node(c, child(c, m, 0)).kind == KParameter && node(c, child(c, m, 0)).child_count == 3 &&
          node(c, child(c, child(c, m, 0), 2)).kind == KObjectLiteralExpression))) {
        if (explicit_ctor || !field.child_count || node(c, child(c, m, field.child_count - 1)).kind != KBlock)
          return decline(c, m, "unsupported derived constructor");
        explicit_ctor = true;
        uint32_t body = child(c, m, field.child_count - 1);
        if (c->signatures[i]) {
          bool found = false;
          for (uint32_t k = 0; k < node(c, body).child_count; k++) {
            uint32_t stmt = child(c, body, k);
            if (node(c, stmt).kind == KExpressionStatement) {
              uint32_t call = child(c, stmt, 0);
              if (node(c, call).kind == KCallExpression && node(c, child(c, call, 0)).kind == KSuperKeyword) {
                if (found)
                  return decline(c, call, "duplicate super call");
                found = true;
                continue;
              }
            }
            if (!found && needs_super(c, stmt, 0))
              return decline(c, stmt, "possible receiver access before super");
          }
          if (!found)
            return decline(c, body, "expected super call");
        }
        ctor->parameters = alloc_zero(c->graph.arena, field.child_count * sizeof(TypeId));
        for (uint32_t h = 0; h + 1 < field.child_count; h++) {
          uint32_t arg = child(c, m, h), count = node(c, arg).child_count;
          if (node(c, arg).kind == KParameter && count == 3 &&
              (node(c, child(c, arg, 0)).kind == KPublicKeyword || node(c, child(c, arg, 0)).kind == KPrivateKeyword ||
               node(c, child(c, arg, 0)).kind == KReadonlyKeyword) &&
              node(c, child(c, arg, 1)).kind == KIdentifier) {
            const char *name = text(c, child(c, arg, 1));
            TypeId type = annotation(c, child(c, arg, 2));
            if (type == TYPE_POISON || member(c->graph.types[id], name))
              return decline(c, arg, "invalid parameter property");
            if (c->project->erasable && !c->module->declaration)
              diagnostic(c, arg, 1294, "This syntax is not allowed when 'erasableSyntaxOnly' is enabled.");
            Property *p = NEW(c->graph.arena, Property);
            *p = (Property){.name = name, .type = type, .next = c->graph.types[id].properties};
            p->readonly = node(c, child(c, arg, 0)).kind == KReadonlyKeyword;
            if (node(c, child(c, arg, 0)).kind == KPrivateKeyword)
              p->owner = id;
            c->graph.types[id].properties = p;
            ctor->parameters[ctor->count++] = type;
            ctor->required = h + 1;
            continue;
          }
          if (node(c, arg).kind != KParameter || (count != 2 && count != 3) ||
              (node(c, child(c, arg, 0)).kind != KIdentifier && !(count == 2 && node(c, child(c, arg, 0)).kind == KObjectBindingPattern)))
            return decline(c, arg, "unsupported constructor parameter");
          uint32_t last = child(c, arg, count - 1);
          bool optional = count == 3 && node(c, child(c, arg, 1)).kind == KQuestionToken;
          bool initial = node(c, last).kind == KStringLiteral || node(c, last).kind == KNumericLiteral ||
              node(c, last).kind == KTrueKeyword || node(c, last).kind == KFalseKeyword ||
              (count == 3 && (node(c, last).kind == KObjectLiteralExpression || node(c, last).kind == KArrayLiteralExpression));
          TypeId type = initial ? (count == 3 ? annotation(c, child(c, arg, 1)) : widen(c, synth_expr(c, last))) :
              annotation(c, last);
          if (type == TYPE_POISON || (initial && check_expr(c, last, type, last) == TYPE_POISON) ||
              (count == 3 && !optional && !initial))
            return decline(c, arg, "unsupported constructor default");
          if (!optional && !initial)
            ctor->required = h + 1;
          ctor->parameters[ctor->count++] = optional || initial ? pair(c, type, TYPE_UNDEFINED) : type;
        }
        c->signatures[m] = ctor;
        continue;
      }
      if (parameter && c->graph.types[c->graph.types[id].base].kind == TYPE_COLLECTION && field.child_count >= 1) {
        if (ctor->count || node(c, child(c, m, field.child_count - 1)).kind != KBlock)
          return false;
        ctor->parameters = alloc_zero(c->graph.arena, field.child_count * sizeof *ctor->parameters);
        for (uint32_t h = 0; h + 1 < field.child_count; h++) {
          uint32_t param_node = child(c, m, h);
          uint32_t arity = node(c, param_node).child_count;
          if (node(c, param_node).kind != KParameter || (arity != 2 && arity != 3) ||
              (arity == 3 && node(c, child(c, param_node, 1)).kind != KQuestionToken))
            return false;
          TypeId type = annotation(c, child(c, param_node, arity - 1));
          if (type == TYPE_POISON)
            return false;
          ctor->parameters[ctor->count++] = arity == 3 ? pair(c, type, TYPE_UNDEFINED) : type;
          ctor->required += arity == 2;
        }
        c->signatures[m] = ctor;
        uninitialized = NULL;
        continue;
      }
      if (parameter) {
        if (ctor->count || field.child_count != 2 || node(c, child(c, m, 0)).kind != KParameter ||
            node(c, child(c, m, 1)).kind != KBlock)
          return decline(c, m, "unsupported constructor");
        uint32_t block = child(c, m, 1);
        uint32_t arg_node = child(c, m, 0);
        if (node(c, arg_node).child_count == 3 && node(c, child(c, arg_node, 0)).kind == KIdentifier &&
            node(c, child(c, arg_node, 1)).kind == KQuestionToken) {
          TypeId arg = annotation(c, child(c, arg_node, 2));
          if (arg == TYPE_POISON)
            return false;
          ctor->parameters = NEW(c->graph.arena, TypeId);
          ctor->parameters[0] = pair(c, arg, TYPE_UNDEFINED);
          ctor->count = 1;
          c->signatures[m] = ctor;
          continue;
        }
        if (node(c, block).child_count) {
          uint32_t param = child(c, m, 0), stmt = child(c, block, 0);
          if (!uninitialized || node(c, block).child_count != 1 || node(c, param).child_count != 2 ||
              node(c, child(c, param, 0)).kind != KIdentifier || node(c, stmt).kind != KExpressionStatement)
            return decline(c, m, "unsupported constructor body");
          uint32_t assign = child(c, stmt, 0);
          if (node(c, assign).kind != KBinaryExpression || node(c, child(c, assign, 1)).kind != KEqualsToken)
            return false;
          uint32_t left = child(c, assign, 0), right = child(c, assign, 2);
          if (node(c, left).kind != KPropertyAccessExpression || node(c, left).child_count != 2 ||
              node(c, child(c, left, 0)).kind != KThisKeyword || !eq(text(c, child(c, left, 1)), uninitialized->name) ||
              node(c, right).kind != KIdentifier || !eq(text(c, right), text(c, child(c, param, 0))))
            return false;
          TypeId arg = annotation(c, child(c, param, 1));
          if (check_type(c, left, arg, uninitialized->type, false) == TYPE_POISON)
            return decline(c, assign, "unsupported initializer assignment");
          ctor->parameters = NEW(c->graph.arena, TypeId);
          ctor->parameters[0] = arg;
          ctor->count = ctor->required = 1;
          uninitialized = NULL;
          continue;
        }
        m = child(c, m, 0);
        field = node(c, m);
      }
      uint32_t index = 0;
      uint16_t access = field.child_count ? node(c, child(c, m, 0)).kind : 0;
      if (access == KPrivateKeyword || access == KProtectedKeyword || access == KPublicKeyword)
        index++;
      bool abstract_method = abstract && field.kind == KMethodDeclaration && access == KAbstractKeyword;
      index += abstract_method;
      bool is_static = (field.kind == KMethodDeclaration || field.kind == KGetAccessor || field.kind == KPropertyDeclaration) && access == KStaticKeyword;
      index += is_static;
      if (is_static != static_side) {
        c->functions = NULL;
        static_side = is_static;
      }
      TypeId owner = is_static ? constructor : id;
      bool declared = access == KDeclareKeyword && field.kind == KPropertyDeclaration;
      index += declared;
      if (ambient) {
        if (field.kind != KPropertyDeclaration || field.child_count != index + 2)
          return false;
        declared = true;
      }
      if (declared && index < field.child_count && node(c, child(c, m, index)).kind == KPrivateKeyword) {
        access = KPrivateKeyword;
        index++;
      }
      bool override = index < field.child_count && node(c, child(c, m, index)).kind == KOverrideKeyword;
      index += override;
      bool ro = index < field.child_count && node(c, child(c, m, index)).kind == KReadonlyKeyword;
      index += ro;
      uint32_t name_index = index;
      if (field.kind == KMethodDeclaration && name_index < field.child_count && node(c, child(c, m, name_index)).kind == KAsyncKeyword)
        name_index++;
      if (field.kind == KMethodDeclaration && name_index < field.child_count && node(c, child(c, m, name_index)).kind == KAsteriskToken)
        name_index++;
      if (name_index >= field.child_count)
        return false;
      uint32_t key = child(c, m, name_index);
      Binding *symbol = node(c, key).kind == KComputedPropertyName && node(c, key).child_count == 1 ?
          find(c->values, text(c, child(c, key, 0))) : NULL;
      if (symbol && c->graph.types[symbol->type].kind != TYPE_UNIQUE)
        return false;
      if (!symbol && node(c, key).kind != KIdentifier && !((field.kind == KPropertyDeclaration || field.kind == KMethodDeclaration) && node(c, key).kind == KStringLiteral) && node(c, key).kind != KPrivateIdentifier && !(node(c, key).kind == KComputedPropertyName &&
          (eq(text(c, key), "[Symbol.iterator]") || eq(text(c, key), "[Symbol.asyncIterator]")) && global(c, "Symbol", SYM_VALUE)))
        return decline(c, m, "unsupported member name or modifier");
      const char *prop = symbol ? format(c->graph.arena, "[%u]", symbol->type) :
          node(c, key).kind == KStringLiteral ? slice(c, key, 1, 1) : text(c, key);
      if (!prop)
        return false;
      TypeId base_side = is_static ? parent_static : parent;
      Property *inherited = base_side ? member(c->graph.types[base_side], prop) : NULL;
      bool error_override = extends_error && !is_static && override &&
          ((field.kind == KGetAccessor && eq(prop, "message")) ||
           (field.kind == KMethodDeclaration && eq(prop, "toString")));
      if ((override && !inherited && !error_override) || (inherited && inherited->owner))
        return false;
      if (inherited && !override && !declared && c->project->implicit_override)
        diagnostic(c, key, 4114, format(c->graph.arena,
            "This member must have an 'override' modifier because it overrides a member in the base class '%s'.",
            c->graph.types[parent].literal));
      Property *previous = member(c->graph.types[owner], prop);
      if (error_override && previous && !previous->origin && field.kind == KGetAccessor && field.child_count == index + 2) {
        if (!declare_function(c, m, index) || c->signatures[m]->count || c->signatures[m]->result)
          return false;
        c->signatures[m]->result = TYPE_STRING;
        previous->origin = location(c, key);
        previous->readonly = true;
        continue;
      }
      if (previous && extends_error && field.kind == KPropertyDeclaration && !previous->origin &&
          (eq(prop, "name") || eq(prop, "message")) && field.child_count == index + 2 &&
          node(c, child(c, m, index + 1)).kind == KStringLiteral) {
        previous->origin = location(c, key);
        continue;
      }
      if (previous && field.kind == KSetAccessor && !index && k > j && field.child_count == 3 &&
          node(c, child(c, i, k - 1)).kind == KGetAccessor && previous->readonly &&
          eq(text(c, child(c, child(c, i, k - 1), 0)), prop)) {
        Binding *methods = c->functions;
        c->functions = NULL;
        if (!declare_function(c, m, 0) || c->signatures[m]->count != 1 || c->signatures[m]->result != TYPE_VOID)
          return decline(c, m, "unsupported setter");
        c->functions = methods;
        previous->readonly = false;
        continue;
      }
      if (previous && (field.kind != KMethodDeclaration || k == j ||
          node(c, child(c, i, k - 1)).kind != KMethodDeclaration ||
          !c->functions || !eq(c->functions->name, prop)))
        return false;
      TypeId type;
      if (field.kind == KGetAccessor && (field.child_count == 3 + index ||
          (!index && field.child_count == 2 && node(c, child(c, m, 1)).kind == KBlock))) {
        if (!declare_function(c, m, index))
          return decline(c, m, "unsupported getter");
        type = c->signatures[m]->result;
        if (!type)
          type = v2_type(&c->graph, (V2Type){.kind = TYPE_DEFERRED, .incomplete = true});
        ro = true;
      } else if (field.kind == KMethodDeclaration) {
        if (index != override + is_static + abstract_method + (access == KProtectedKeyword || access == KPrivateKeyword || access == KPublicKeyword) || !declare_function(c, m, index))
          return decline(c, m, "unsupported method signature");
        Signature *method = c->signatures[m];
        if (abstract_method && method->implementation)
          return false;
        method->abstract = abstract_method;
        method->returns_this = field.child_count > method->implementation &&
            node(c, child(c, m, field.child_count - 1 - method->implementation)).kind == KThisType;
        type = c->functions->type;
        if (c->signatures[m]->parameter || !c->signatures[m]->result)
          c->graph.types[id].lazy = true;
        if (previous) {
          previous->type = type;
          continue;
        }
      } else if (parameter && index && field.child_count == index + 2) {
        if (c->project->erasable && !c->module->declaration)
          diagnostic(c, m, 1294, "This syntax is not allowed when 'erasableSyntaxOnly' is enabled.");
        type = annotation(c, child(c, m, index + 1));
        ctor->parameters = NEW(c->graph.arena, TypeId);
        ctor->parameters[0] = type;
        ctor->count = ctor->required = 1;
      } else if (field.kind == KPropertyDeclaration && field.child_count == index + 3 &&
                 node(c, child(c, m, index + 1)).kind == KQuestionToken) {
        type = pair(c, annotation(c, child(c, m, index + 2)), TYPE_UNDEFINED);
      } else if (field.kind == KPropertyDeclaration && field.child_count == index + 3 &&
                 node(c, child(c, m, index + 1)).kind == KExclamationToken) {
        type = annotation(c, child(c, m, index + 2));
      } else if (field.kind == KPropertyDeclaration && field.child_count == index + 3) {
        type = annotation(c, child(c, m, index + 1));
        uint32_t init = child(c, m, index + 2);
        if (node(c, init).kind == KFunctionExpression && node(c, init).child_count == 3 &&
            node(c, child(c, init, 0)).kind == KAsyncKeyword && node(c, child(c, init, 1)).kind == KAsteriskToken &&
            node(c, child(c, init, 2)).kind == KBlock && !node(c, child(c, init, 2)).child_count) {
          Signature *sig = c->graph.types[type].signature;
          if (!sig || sig->count || c->graph.types[sig->result].kind != TYPE_COLLECTION ||
              !eq(c->graph.types[sig->result].literal, "AsyncIterableIterator") ||
              v2_relate(&c->graph, TYPE_VOID, c->graph.types[sig->result].members[1]) != REL_TRUE)
            return decline(c, init, "incompatible empty async generator");
        } else if (node(c, init).kind == KArrowFunction ||
                   (node(c, init).kind == KArrayLiteralExpression && c->graph.types[type].incomplete)) {
          c->signatures[m] = NEW(c->graph.arena, Signature);
          c->signatures[m]->result = type;
        } else if (type == TYPE_POISON || check_expr(c, child(c, m, index + 2), type, key) == TYPE_POISON)
          return false;
      } else if (field.kind == KPropertyDeclaration && field.child_count == index + 2 &&
                 (node(c, child(c, m, index + 1)).kind == KTypeReference ||
                  node(c, child(c, m, index + 1)).kind == KUnionType || node(c, child(c, m, index + 1)).kind == KTupleType ||
                  node(c, child(c, m, index + 1)).kind == KBooleanKeyword || node(c, child(c, m, index + 1)).kind == KAnyKeyword ||
                  node(c, child(c, m, index + 1)).kind == KArrayType || node(c, child(c, m, index + 1)).kind == KNumberKeyword || declared || node(c, child(c, m, index + 1)).kind == KStringKeyword)) {
        if (!declared && !check_body && uninitialized)
          return false;
        type = annotation(c, child(c, m, index + 1));
      } else if (field.kind == KPropertyDeclaration && field.child_count == index + 2) {
        uint32_t value = child(c, m, index + 1);
        bool constant = node(c, value).kind == KAsExpression && node(c, value).child_count == 2 &&
            eq(text(c, child(c, value, 1)), "const");
        if (!constant && node(c, value).kind != KNumericLiteral && node(c, value).kind != KStringLiteral &&
            node(c, value).kind != KTrueKeyword && node(c, value).kind != KFalseKeyword &&
            node(c, value).kind != KCallExpression && node(c, value).kind != KArrowFunction &&
            node(c, value).kind != KNewExpression && node(c, value).kind != KObjectLiteralExpression &&
            !(node(c, value).kind == KPropertyAccessExpression && node(c, value).child_count == 2 &&
              node(c, child(c, value, 0)).kind == KThisKeyword && !is_static))
          return false;
        if (node(c, value).kind == KArrowFunction && (!is_static || (node(c, value).child_count > 2 &&
            node(c, child(c, value, node(c, value).child_count - 3)).kind == KTypeReference))) {
          type = typed_arrow(c, value, true);
          if (type == TYPE_POISON || !c->graph.types[type].signature->result)
            return decline(c, value, "unsupported field arrow signature");
          c->signatures[m] = NEW(c->graph.arena, Signature);
          c->signatures[m]->result = type;
          c->signatures[m]->implementation = true;
        } else
          type = constant ? synth_expr(c, value) : widen(c, synth_expr(c, value));
      } else
        return false;
      if (type == TYPE_POISON)
        return false;
      Property *p = NEW(c->graph.arena, Property);
      *p = (Property){prop, type, c->graph.types[owner].properties, false, ro, location(c, key)};
      if (!declared && field.kind == KPropertyDeclaration && field.child_count == index + 2 &&
          ((check_body && (node(c, child(c, m, index + 1)).kind == KBooleanKeyword ||
                           node(c, child(c, m, index + 1)).kind == KTupleType ||
                           (node(c, child(c, m, index + 1)).kind == KUnionType && v2_relate(&c->graph, TYPE_UNDEFINED, type) != REL_TRUE))) ||
           node(c, child(c, m, index + 1)).kind == KTypeReference || node(c, child(c, m, index + 1)).kind == KArrayType || node(c, child(c, m, index + 1)).kind == KStringKeyword)) {
        if (check_body) {
          bool assigned = false;
          for (uint32_t h = k + 1; h < n.child_count; h++) {
            uint32_t init = child(c, i, h);
            if (node(c, init).kind != KConstructor || !node(c, init).child_count)
              continue;
            uint32_t block = child(c, init, node(c, init).child_count - 1);
            for (uint32_t l = 0; l < node(c, block).child_count; l++) {
              uint32_t stmt = child(c, block, l);
              if (node(c, stmt).kind != KExpressionStatement)
                continue;
              uint32_t expr = child(c, stmt, 0);
              if (node(c, expr).kind == KBinaryExpression && node(c, expr).child_count == 3 &&
                  node(c, child(c, expr, 1)).kind == KEqualsToken &&
                  eq(text(c, child(c, expr, 0)), symbol || node(c, key).kind == KStringLiteral ? format(c->graph.arena, node(c, key).kind == KStringLiteral ? "this[%s]" : "this%s", text(c, key)) :
                      format(c->graph.arena, "this.%s", prop)))
                assigned = true;
            }
          }
          if (!assigned)
            return decline(c, m, "missing constructor assignment");
        } else
          uninitialized = p;
      }
      if (access == KPrivateKeyword || access == KProtectedKeyword) {
        p->owner = id;
        p->protected_member = access == KProtectedKeyword;
      }
      c->graph.types[owner].properties = p;
    }
    if (uninitialized)
      return false;
    if (!explicit_ctor && c->signatures[i]) {
      ctor->count = c->signatures[i]->count;
      ctor->required = c->signatures[i]->required;
      ctor->parameters = c->signatures[i]->parameters;
    }
    for (Property *p = c->graph.types[constructor].properties; p; p = p->next)
      if (c->graph.types[p->type].signature && !c->graph.types[p->type].signature->implementation)
        return false;
    for (Property *p = c->graph.types[id].properties; p; p = p->next) {
      Signature *sig = c->graph.types[p->type].signature;
      if (sig && !sig->implementation && !sig->ambient && !sig->abstract)
        return false;
    }
    if (parent) {
      for (Property *p = c->graph.types[parent].properties; p; p = p->next) {
        Property *own = member(c->graph.types[id], p->name);
        if (own) {
          Signature *method = c->graph.types[own->type].signature;
          TypeId required = p->optional ? without(c, p->type, TYPE_UNDEFINED) : p->type;
          if (method && method->implementation && c->graph.types[required].signature)
            method->overridden = required;
          else if (v2_relate(&c->graph, own->type, p->type) != REL_TRUE)
            return decline(c, i, "unsupported override");
          continue;
        }
        Property *copy = NEW(c->graph.arena, Property);
        *copy = *p;
        V2Type inherited = c->graph.types[p->type];
        if (inherited.signature && inherited.signature->abstract && !abstract)
          return decline(c, i, "missing abstract method");
        if (inherited.signature && inherited.signature->returns_this) {
          Signature *method = NEW(c->graph.arena, Signature);
          *method = *inherited.signature;
          method->result = id;
          inherited.signature = method;
          copy->type = v2_type(&c->graph, inherited);
          if (copy->type == TYPE_POISON)
            return false;
        }
        copy->next = c->graph.types[id].properties;
        c->graph.types[id].properties = copy;
      }
    }
    c->functions = functions;
  }
  c->graph.types[id].incomplete = false;
  c->self = 0;
  c->types = saved;
  c->graph.relations = NULL;
  return true;
}

static TypeId ambient_constructor(Checker *c, uint32_t i) {
  if (node(c, i).kind != KTypeLiteral || node(c, i).child_count != 2)
    return TYPE_POISON;
  uint32_t field = child(c, i, 0), ctor = child(c, i, 1);
  if (node(c, field).kind != KPropertySignature || node(c, field).child_count != 2 ||
      !eq(text(c, child(c, field, 0)), "prototype") || node(c, ctor).kind != KConstructSignature)
    return TYPE_POISON;
  TypeId prototype = annotation(c, child(c, field, 1));
  TypeId fn = function_type(c, ctor);
  Signature *sig = c->graph.types[fn].signature;
  if (!sig || sig->generic || sig->rest || sig->result != prototype || c->graph.types[prototype].kind != TYPE_RECORD)
    return TYPE_POISON;
  Property *prop = NEW(c->graph.arena, Property);
  *prop = (Property){"prototype", prototype};
  sig->ambient = true;
  sig->implementation = false;
  return v2_type(&c->graph, (V2Type){.kind = TYPE_CLASS, .signature = sig, .properties = prop});
}

/* Resolve the base before copying inherited members, including when the
   owner is an ambient module in the same import component. */
static bool declare_interface(Checker *c, uint32_t i, unsigned depth) {
  if (!c->heritage)
    c->heritage = alloc_zero(c->graph.arena, c->ast->nodes_len);
  if (c->heritage[i] == 2)
    return true;
  if (c->heritage[i] || depth >= 128)
    return decline(c, i, "circular or deeply nested interface heritage");
  c->heritage[i] = 1;
  uint32_t start = node(c, child(c, i, 0)).kind == KExportKeyword;
  uint32_t key = child(c, i, start);
  for (uint32_t j = start + 1; j < node(c, i).child_count; j++) {
    uint32_t clause = child(c, i, j);
    if (node(c, clause).kind != KHeritageClause)
      continue;
    for (uint32_t k = 0; k < node(c, clause).child_count; k++) {
      uint32_t ref = child(c, clause, k);
      if (node(c, ref).kind != KTypeReference || !node(c, ref).child_count)
        continue;
      uint32_t ident = child(c, ref, 0);
      const char *name = text(c, ident);
      Binding qualified = {0}, *import = find(c->types, name);
      if (node(c, ident).kind == KQualifiedName && node(c, ident).child_count == 2) {
        Binding *ns = find(c->types, text(c, child(c, ident, 0)));
        for (V2Entry *e = ns ? ns->namespace_entries : NULL; e; e = e->next)
          if (e->type && eq(e->name, text(c, child(c, ident, 1)))) {
            qualified.type = e->type;
            import = &qualified;
            break;
          }
        if (!qualified.type || !c->graph.types[qualified.type].incomplete)
          continue;
      } else if (node(c, ident).kind != KIdentifier)
        continue;
      Checker *owner = c;
      if (import && !import->declaration && c->graph.types[import->type].incomplete && c->graph.types[import->type].literal) {
        for (size_t h = 0; h < c->project->count; h++) {
          Checker *source = c->modules[h].checker;
          if (!source)
            continue;
          Binding *b = find(source->types, c->graph.types[import->type].literal);
          if (b && b->type == import->type && b->declaration) {
            owner = source;
            name = b->name;
            break;
          }
        }
      }
      owner->graph = c->graph;
      uint32_t root = owner->ast->root;
      for (uint32_t h = 0; h < node(owner, root).child_count; h++) {
        uint32_t base = child(owner, root, h);
        if (node(owner, base).kind != KInterfaceDeclaration || !node(owner, base).child_count)
          continue;
        uint32_t offset = node(owner, child(owner, base, 0)).kind == KExportKeyword;
        if (offset < node(owner, base).child_count && eq(text(owner, child(owner, base, offset)), name) &&
            !declare_interface(owner, base, depth + 1))
          return false;
      }
      c->graph = owner->graph;
    }
  }
  if (start + 1 < node(c, i).child_count && node(c, child(c, i, start + 1)).kind == KTypeParameter) {
    if (!nominal_declaration(c, i, start))
      return decline(c, i, "unsupported generic interface");
  } else {
    Binding *b = find(c->types, text(c, key));
    if (!b || b->declaration != key + 1)
      return decline(c, i, "conflicting ambient interface");
    c->self = b->type;
    TypeId body = record(c, i, start + 1);
    c->self = 0;
    if (body == TYPE_POISON)
      return decline(c, i, "unsupported ambient interface");
    c->graph.types[b->type] = c->graph.types[body];
    c->graph.types[b->type].literal = b->name;
    c->graph.relations = NULL;
  }
  c->heritage[i] = 2;
  return true;
}

/* Reserve the exported interface identities before following cyclic imports.
   The namespace body is evaluated in the declaring module's lexical scope. */
static bool reserve_namespace(Checker *c, uint32_t i) {
  bool local = node(c, i).child_count == 3 && node(c, child(c, i, 0)).kind == KDeclareKeyword;
  if (node(c, i).child_count != 3 || (!local && node(c, child(c, i, 0)).kind != KExportKeyword) ||
      node(c, child(c, i, 1)).kind != KIdentifier || node(c, child(c, i, 2)).kind != KModuleBlock)
    return true;
  uint32_t block = child(c, i, 2);
  V2Entry *members = NULL;
  for (uint32_t j = 0; j < node(c, block).child_count; j++) {
    uint32_t decl = child(c, block, j);
    uint16_t kind = node(c, decl).kind;
    if (kind != KInterfaceDeclaration && kind != KTypeAliasDeclaration)
      return true;
    uint32_t offset = node(c, decl).child_count && node(c, child(c, decl, 0)).kind == KExportKeyword;
    if (node(c, decl).child_count < 2 || (!offset && !local))
      return false;
    const char *field = text(c, child(c, decl, offset));
    for (V2Entry *e = members; e; e = e->next)
      if (eq(e->name, field))
        return false;
    TypeId id = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .literal = field, .incomplete = true});
    if (id == TYPE_POISON)
      return false;
    V2Entry *e = NEW(c->graph.arena, V2Entry);
    *e = (V2Entry){field, 0, id, members};
    members = e;
  }
  if (!members)
    return true;
  const char *name = text(c, child(c, i, 1));
  if (find(c->types, name))
    return false;
  TypeId id = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .literal = name, .namespace_entries = members});
  if (id == TYPE_POISON || (!local && !publish(c, name, 0, id)))
    return false;
  push(c, &c->types, name, id, false);
  c->types->namespace_entries = members;
  return true;
}

static bool ambient_namespace(Checker *c, uint32_t i) {
  if (node(c, i).child_count != 3 || (node(c, child(c, i, 0)).kind != KExportKeyword &&
      node(c, child(c, i, 0)).kind != KDeclareKeyword))
    return true;
  uint32_t block = child(c, i, 2);
  if (node(c, block).kind != KModuleBlock)
    return true;
  const char *name = text(c, child(c, i, 1));
  if (node(c, block).child_count == 1) {
    uint32_t alias = child(c, block, 0);
    if (node(c, alias).kind == KImportEqualsDeclaration && node(c, alias).child_count == 3 &&
        node(c, child(c, alias, 0)).kind == KExportKeyword && eq(text(c, child(c, alias, 1)), "JSX")) {
      Binding *target = find(c->types, text(c, child(c, alias, 2)));
      Binding *factory = find(c->functions, name);
      if (!target || !target->namespace_entries || !factory)
        return false;
      c->graph.types[factory->type].namespace_entries = target->namespace_entries;
      c->checked[i] = true;
      return true;
    }
  }
  Binding *ns = find(c->types, name);
  if (!ns || !ns->namespace_entries)
    return true;
  Binding *saved = c->types;
  if (!register_aliases(c, block))
    return false;
  for (V2Entry *e = ns->namespace_entries; e; e = e->next) {
    Binding *b = find(c->types, e->name);
    if (b && b->type && c->graph.types[b->type].kind == TYPE_ALIAS)
      e->type = b->type;
    else
      push(c, &c->types, e->name, e->type, false);
  }
  for (uint32_t j = 0; j < node(c, block).child_count; j++) {
    uint32_t decl = child(c, block, j);
    uint32_t first = 1 + (node(c, child(c, decl, 0)).kind == KExportKeyword);
    const char *field = text(c, child(c, decl, first - 1));
    TypeId id = jsx_type(ns, field);
    if (!id)
      return false;
    if (c->graph.types[id].kind == TYPE_ALIAS) {
      if (!check_alias(c, decl, first, id, true))
        return false;
      continue;
    }
    /* Delay generic attributes until a tag actually requests them. */
    c->open++;
    TypeId body = node(c, decl).kind == KInterfaceDeclaration ? record(c, decl, first) :
        node(c, decl).child_count == first + 1 ? annotation(c, child(c, decl, first)) : TYPE_POISON;
    c->open--;
    if (body == TYPE_POISON || c->graph.types[body].incomplete)
      return decline(c, decl, "unsupported namespace type");
    c->graph.types[id] = c->graph.types[body];
    if (c->graph.types[id].kind == TYPE_RECORD)
      c->graph.types[id].literal = field;
  }
  c->types = saved;
  c->checked[i] = true;
  return true;
}

static bool merged_ambient_class(Checker *c, uint32_t i, uint32_t j) {
  uint32_t count = node(c, i).child_count;
  if (j >= count || node(c, child(c, i, j)).kind != KIdentifier)
    return false;
  const char *name = text(c, child(c, i, j++));
  Binding *saved = c->types, *binding = find(saved, name);
  if (!binding || !binding->declaration || find(c->values, name) ||
      node(c, node(c, binding->declaration - 1).parent).kind != KInterfaceDeclaration)
    return false;
  TypeId id = binding->type;
  V2Type instance = c->graph.types[id];
  for (uint32_t k = 0; k < instance.parameter_count; k++) {
    if (j == count)
      return false;
    uint32_t param = child(c, i, j++);
    const char *key = c->graph.types[instance.parameters[k]].literal;
    if (node(c, param).kind != KTypeParameter || node(c, param).child_count != 1 ||
        !eq(text(c, child(c, param, 0)), key))
      return false;
    push(c, &c->types, key, instance.parameters[k], false);
  }
  V2Type cls = {.kind = TYPE_CLASS};
  c->self = id;
  c->open++;
  for (; j < count; j++) {
    uint32_t m = child(c, i, j);
    V2AstNode field = node(c, m);
    if (field.kind == KConstructor) {
      if (cls.signature)
        return false;
      TypeId fn = function_type(c, m);
      if (fn == TYPE_POISON)
        return decline(c, m, "invalid ambient constructor");
      cls.signature = c->graph.types[fn].signature;
      cls.signature->parameter = instance.parameter;
      continue;
    }
    if ((field.kind != KMethodDeclaration && field.kind != KPropertyDeclaration) || field.child_count < 2)
      return false;
    uint16_t modifier = node(c, child(c, m, 0)).kind;
    bool stat = modifier == KStaticKeyword;
    uint32_t start = stat || modifier == KAbstractKeyword;
    uint32_t key = child(c, m, start);
    if (node(c, key).kind != KIdentifier || start + 1 >= field.child_count)
      return false;
    bool optional = node(c, child(c, m, start + 1)).kind == KQuestionToken;
    if (field.kind == KPropertyDeclaration && field.child_count != start + optional + 2)
      return false;
    TypeId type = field.kind == KMethodDeclaration ? function_type(c, m) :
        annotation(c, child(c, m, field.child_count - 1));
    if (optional)
      type = pair(c, type, TYPE_UNDEFINED);
    V2Type *owner = stat ? &cls : c->graph.types + id;
    if (type == TYPE_POISON || member(*owner, text(c, key)))
      return decline(c, m, "invalid merged class member");
    Property *p = NEW(c->graph.arena, Property);
    *p = (Property){text(c, key), type, owner->properties, optional, false, location(c, key)};
    owner->properties = p;
  }
  c->open--;
  c->types = saved;
  c->self = 0;
  if (!cls.signature)
    return false;
  TypeId constructor = v2_type(&c->graph, cls);
  if (constructor == TYPE_POISON)
    return false;
  push(c, &c->values, name, constructor, false);
  c->graph.relations = NULL;
  c->checked[i] = true;
  return true;
}

/* A class and its exported ambient namespace share one type binding.
   Reserve the member identities before linking imports in a cycle. */
static bool class_namespace(Checker *c, uint32_t i, bool complete) {
  if (node(c, i).kind != KModuleDeclaration || node(c, i).child_count != 4 ||
      node(c, child(c, i, 0)).kind != KExportKeyword || node(c, child(c, i, 1)).kind != KDeclareKeyword ||
      node(c, child(c, i, 2)).kind != KIdentifier || node(c, child(c, i, 3)).kind != KModuleBlock)
    return true;
  Binding *ns = find(c->types, text(c, child(c, i, 2)));
  if (!ns || !ns->declaration || c->graph.types[ns->type].kind != TYPE_RECORD)
    return false;
  uint32_t block = child(c, i, 3);
  Binding *saved = c->types;
  if (!complete && !register_aliases(c, block))
    return false;
  if (complete)
    for (V2Entry *e = ns->namespace_entries; e; e = e->next)
      push(c, &c->types, e->name, e->type, false);
  for (uint32_t j = 0; j < node(c, block).child_count; j++) {
    uint32_t decl = child(c, block, j);
    if (node(c, decl).kind != KTypeAliasDeclaration || node(c, decl).child_count < 4 ||
        node(c, child(c, decl, 0)).kind != KExportKeyword)
      return false;
    const char *field = text(c, child(c, decl, 1));
    Binding *b = find(c->types, field);
    if (!b)
      return false;
    if (complete) {
      if (!check_alias(c, decl, 2, b->type, true))
        return false;
    } else {
      V2Entry *e = NEW(c->graph.arena, V2Entry);
      *e = (V2Entry){field, 0, b->type, ns->namespace_entries};
      c->graph.types[ns->type].namespace_entries = ns->namespace_entries = e;
    }
  }
  c->types = saved;
  c->checked[i] = complete;
  return true;
}

static bool source_namespace(Checker *, uint32_t, bool);

/* Function-only namespaces need the enclosing module's complete overload
   set before checking their bodies. Ambient declarations have no bodies. */
static bool scoped_namespace(Checker *c, uint32_t i) {
  uint32_t n = node(c, i).child_count;
  if (c->module->declaration || c->jsx_factory || n < 2 ||
      (n == 3 && node(c, child(c, i, 0)).kind == KDeclareKeyword))
    return false;
  uint32_t block = child(c, i, n - 1);
  if (node(c, block).kind != KModuleBlock)
    return false;
  for (uint32_t k = 0; k < node(c, block).child_count; k++)
    if (node(c, child(c, block, k)).kind != KFunctionDeclaration)
      return true;
  uint32_t root = c->ast->root;
  for (uint32_t k = 0; k < node(c, root).child_count; k++) {
    uint32_t other = child(c, root, k);
    if (other != i && node(c, other).kind == KModuleDeclaration && node(c, other).child_count == n &&
        eq(text(c, child(c, i, n - 2)), text(c, child(c, other, n - 2))))
      return true;
  }
  return false;
}

static bool declarations(Checker *c, bool forward) {
  uint32_t root = c->ast->root;
  c->signatures = alloc_zero(c->graph.arena, c->ast->nodes_len * sizeof *c->signatures);
  for (uint32_t k = 0; k < node(c, root).child_count; k++) {
    uint32_t i = child(c, root, k);
    uint16_t kind = node(c, i).kind;
    if (!c->checked[i] && (kind == KImportDeclaration || kind == KExportDeclaration) && !link_module(c, i))
      return decline(c, i, "unsupported import or re-export");
  }
  /* Enum member types are visible in annotations before their declaration. */
  for (uint32_t k = 0; k < node(c, root).child_count; k++) {
    uint32_t i = child(c, root, k);
    V2AstNode n = node(c, i);
    uint32_t j = n.child_count && node(c, child(c, i, 0)).kind == KExportKeyword;
    if (n.kind == KEnumDeclaration) {
      if (c->project->erasable && !c->module->declaration && j < n.child_count)
        diagnostic(c, child(c, i, j), 1294, "This syntax is not allowed when 'erasableSyntaxOnly' is enabled.");
      if (j < n.child_count && node(c, child(c, i, j)).kind == KConstKeyword)
        j++;
      if (j >= n.child_count || node(c, child(c, i, j)).kind != KIdentifier)
        return false;
      const char *name = text(c, child(c, i, j++));
      if (find(c->types, name) || find(c->values, name))
        return false;
      TypeId primitive = TYPE_NUMBER;
      if (j < n.child_count && node(c, child(c, i, j)).child_count == 2 &&
          node(c, child(c, child(c, i, j), 1)).kind == KStringLiteral)
        primitive = TYPE_STRING;
      TypeId type = v2_type(&c->graph, (V2Type){.kind = TYPE_ENUM, .literal = name, .base = primitive});
      if (type == TYPE_POISON)
        return false;
      Property *head = NULL;
      for (; j < n.child_count; j++) {
        uint32_t item = child(c, i, j);
        uint32_t arity = node(c, item).child_count;
        if (node(c, item).kind != KEnumMember || !arity || arity > 2 ||
            node(c, child(c, item, 0)).kind != KIdentifier ||
            (primitive == TYPE_STRING ? arity != 2 || node(c, child(c, item, 1)).kind != KStringLiteral :
             arity == 2 && node(c, child(c, item, 1)).kind != KNumericLiteral))
          return false;
        const char *key = text(c, child(c, item, 0));
        if (member((V2Type){.properties = head}, key))
          return false;
        Property *p = NEW(c->graph.arena, Property);
        TypeId tag = v2_type(&c->graph, (V2Type){.kind = TYPE_ENUM, .base = primitive, .parameter = type,
            .literal = format(c->graph.arena, "%s.%s", name, key)});
        if (tag == TYPE_POISON)
          return false;
        *p = (Property){key, tag, head, false, true};
        head = p;
      }
      TypeId value = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = head});
      if (value == TYPE_POISON)
        return false;
      push(c, &c->types, name, type, false);
      push(c, &c->values, name, value, false);
    }
  }
  if (c->jsx_factory) {
    for (uint32_t k = 0; k < node(c, root).child_count; k++) {
      uint32_t i = child(c, root, k);
      if (node(c, i).kind != KModuleDeclaration || !node(c, i).child_count)
        continue;
      uint32_t j = node(c, child(c, i, 0)).kind == KExportKeyword;
      if (j < node(c, i).child_count && node(c, child(c, i, j)).kind == KDeclareKeyword) {
        if (node(c, i).child_count == j + 3 && node(c, child(c, i, j + 1)).kind == KStringLiteral)
          continue;
        if (!jsx_namespace(c, i, j + 1))
          return decline(c, i, "unsupported ambient namespace");
      }
    }
  }
  /* Literal constants can be queried from an earlier static getter annotation. */
  for (uint32_t k = 0; k < node(c, root).child_count; k++) {
    uint32_t i = child(c, root, k);
    if (node(c, i).kind != KVariableStatement || !node(c, i).child_count)
      continue;
    uint32_t offset = node(c, child(c, i, 0)).kind == KExportKeyword;
    if (node(c, i).child_count != offset + 1)
      continue;
    uint32_t list = child(c, i, offset);
    if (node(c, list).kind != KVariableDeclarationList || !(node(c, list).flags & 2))
      continue;
    for (uint32_t h = 0; h < node(c, list).child_count; h++) {
      uint32_t d = child(c, list, h);
      if (node(c, d).child_count != 2 || node(c, child(c, d, 0)).kind != KIdentifier)
        continue;
      uint32_t init = child(c, d, 1);
      if (!offset && (node(c, init).kind == KNumericLiteral || node(c, init).kind == KStringLiteral)) {
        TypeId value = synth_expr(c, init);
        if (value == TYPE_POISON)
          return false;
        uint32_t name = child(c, d, 0);
        push(c, &c->module_literals, text(c, name), value, false);
        track(c, c->module_literals, name, LOCAL_VALUE);
      }
      bool queried = offset && find(c->types, text(c, child(c, d, 0)));
      bool call = queried && node(c, init).kind == KCallExpression && node(c, init).child_count == 2 &&
          node(c, child(c, init, 0)).kind == KPropertyAccessExpression && node(c, child(c, init, 1)).kind == KArrayLiteralExpression;
      if (!call && (node(c, init).kind != KAsExpression || node(c, init).child_count != 2 ||
          !eq(text(c, child(c, init, 1)), "const") || node(c, child(c, init, 0)).kind != KObjectLiteralExpression ||
          (offset && !queried)))
        continue;
      if (!statement(c, d))
        return decline(c, d, "unsupported early constant");
      c->checked[d] = true;
    }
  }
  for (uint32_t k = 0; k < node(c, root).child_count; k++) {
    uint32_t i = child(c, root, k);
    if (!c->module->declaration && !c->jsx_factory && node(c, i).kind == KModuleDeclaration &&
        node(c, i).child_count == 4 && !c->checked[i]) {
      Binding *owner = find(c->types, text(c, child(c, i, 2)));
      if (owner && owner->declaration && node(c, node(c, owner->declaration - 1).parent).kind == KInterfaceDeclaration &&
          !source_namespace(c, i, true))
        return decline(c, i, "unsupported merged namespace");
    }
    if (c->module->declaration && node(c, i).kind == KImportEqualsDeclaration &&
        node(c, i).child_count == 3 && node(c, child(c, i, 0)).kind == KExportKeyword) {
      Binding *alias = find(c->types, text(c, child(c, i, 2)));
      const char *name = text(c, child(c, i, 1));
      if (!alias || !alias->namespace_entries || find(c->types, name) || !publish(c, name, 0, alias->type))
        return decline(c, i, "unresolved namespace alias");
      push(c, &c->types, name, alias->type, false);
      c->types->namespace_entries = alias->namespace_entries;
      c->checked[i] = true;
    }
    if (node(c, i).kind == KInterfaceDeclaration && (c->module->declaration ||
        (node(c, i).child_count > 2 && node(c, child(c, i, 0)).kind == KExportKeyword &&
         node(c, child(c, i, 2)).kind == KTypeParameter))) {
      if (!declare_interface(c, i, 0))
        return false;
      continue;
    }
    V2AstNode n = node(c, i);
    uint32_t j = n.child_count && node(c, child(c, i, 0)).kind == KExportKeyword;
    if (n.kind == KVariableStatement && n.child_count == j + 2 && node(c, child(c, i, j)).kind == KDeclareKeyword) {
      uint32_t list = child(c, i, j + 1);
      bool writable = !(node(c, list).flags & 2);
      if (node(c, list).kind != KVariableDeclarationList)
        return decline(c, list, "unsupported ambient variable");
      for (uint32_t h = 0; h < node(c, list).child_count; h++) {
        uint32_t d = child(c, list, h);
        if (node(c, d).child_count != 2 || node(c, child(c, d, 0)).kind != KIdentifier)
          return decline(c, d, "invalid ambient declaration");
        uint32_t op = child(c, d, 1), key = child(c, d, 0);
        TypeId type = writable ? ambient_constructor(c, op) : node(c, op).kind == KTypeOperator && node(c, op).child_count == 1 &&
            node(c, child(c, op, 0)).kind == KSymbolKeyword && !strncmp(text(c, op), "unique", 6) ?
            v2_type(&c->graph, (V2Type){.kind = TYPE_UNIQUE}) : annotation(c, op);
        if (writable && type == TYPE_POISON)
          type = annotation(c, op);
        if (type == TYPE_POISON || find(c->values, text(c, key)))
          return decline(c, d, "invalid ambient binding");
        push(c, &c->values, text(c, key), type, writable);
        c->checked[d] = true;
      }
    }
    if (n.kind == KVariableStatement && n.child_count == j + 1) {
      uint32_t list = child(c, i, j);
      if (node(c, list).kind == KVariableDeclarationList && (node(c, list).flags & 2) && node(c, list).child_count == 1) {
        uint32_t d = child(c, list, 0);
        if (node(c, d).child_count == 2 && node(c, child(c, d, 0)).kind == KIdentifier) {
          uint32_t init = child(c, d, 1);
          if (node(c, init).kind == KCallExpression && node(c, init).child_count == 2 &&
              node(c, child(c, init, 1)).kind == KStringLiteral) {
            uint32_t fn = child(c, init, 0);
            if (node(c, fn).kind == KPropertyAccessExpression && node(c, fn).child_count == 2 &&
                builtin(c, child(c, fn, 0), "Symbol") && eq(text(c, child(c, fn, 1)), "for") &&
                lib_member(c, "SymbolConstructor", "for")) {
              TypeId type = v2_type(&c->graph, (V2Type){.kind = TYPE_UNIQUE});
              const char *name = text(c, child(c, d, 0));
              if (type == TYPE_POISON || find(c->values, name))
                return decline(c, d, "invalid symbol binding");
              push(c, &c->values, name, type, false);
              c->checked[d] = true;
            }
          }
        }
        if (node(c, d).child_count == 3 &&
            ((node(c, child(c, d, 1)).kind == KConstructorType && node(c, child(c, d, 2)).kind == KIdentifier) ||
             (node(c, child(c, d, 1)).kind == KTypeQuery && node(c, child(c, d, 2)).kind == KPropertyAccessExpression &&
              node(c, child(c, d, 2)).child_count == 2 &&
              node(c, child(c, child(c, d, 2), 0)).kind == KIdentifier &&
              eq(text(c, child(c, child(c, d, 2), 0)), "globalThis") &&
              eq(text(c, child(c, child(c, d, 2), 1)), "DOMException") &&
              !find(c->values, "globalThis") && !find(c->functions, "globalThis")))) {
          if (!statement(c, d))
            return decline(c, d, "invalid constructor alias");
          c->checked[d] = true;
        }
        if (j && node(c, d).child_count == 2 && node(c, child(c, d, 0)).kind == KIdentifier) {
          uint16_t kind = node(c, child(c, d, 1)).kind;
          if (c->module->declaration && kind == KTypeReference) {
            TypeId type = annotation(c, child(c, d, 1));
            const char *name = text(c, child(c, d, 0));
            if (type == TYPE_POISON || find(c->values, name))
              return decline(c, d, "invalid exported constant");
            push(c, &c->values, name, type, false);
            c->checked[d] = true;
          } else if (kind == KStringLiteral || kind == KNumericLiteral || kind == KTrueKeyword || kind == KFalseKeyword) {
            if (!statement(c, d))
              return false;
            c->checked[d] = true;
          }
        }
        if (node(c, d).child_count == 3 && node(c, child(c, d, 0)).kind == KIdentifier &&
            node(c, child(c, d, 1)).kind == KTypeLiteral && node(c, child(c, d, 2)).kind == KCallExpression &&
            !find(c->values, text(c, child(c, d, 0)))) {
          TypeId type = annotation(c, child(c, d, 1));
          if (type == TYPE_POISON)
            return false;
          push(c, &c->module_literals, text(c, child(c, d, 0)), type, false);
        }
        if (node(c, d).child_count == 3 && node(c, child(c, d, 0)).kind == KIdentifier &&
            node(c, child(c, d, 1)).kind == KTypeLiteral &&
            node(c, child(c, d, 2)).kind == KObjectLiteralExpression && !node(c, child(c, d, 2)).child_count) {
          if (!statement(c, d))
            return false;
          c->checked[d] = true;
        }
        if (node(c, d).child_count == 3 && node(c, child(c, d, 0)).kind == KIdentifier &&
            node(c, child(c, d, 1)).kind == KTypeOperator && !strncmp(text(c, child(c, d, 1)), "unique", 6)) {
          uint32_t op = child(c, d, 1), init = child(c, d, 2);
          if (node(c, op).child_count != 1 || node(c, child(c, op, 0)).kind != KSymbolKeyword ||
              node(c, init).kind != KCallExpression || !node(c, init).child_count || node(c, init).child_count > 2 ||
              (node(c, init).child_count == 2 && node(c, child(c, init, 1)).kind != KStringLiteral))
            return decline(c, init, "unsupported unique symbol initializer");
          uint32_t fn = child(c, init, 0);
          if (!builtin(c, fn, "Symbol") && !(node(c, fn).kind == KPropertyAccessExpression &&
              node(c, init).child_count == 2 && node(c, fn).child_count == 2 && builtin(c, child(c, fn, 0), "Symbol") &&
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
    if (n.kind == KEnumDeclaration)
      continue;
    if (c->module->declaration && n.kind == KClassDeclaration && j < n.child_count &&
        node(c, child(c, i, j)).kind == KAbstractKeyword) {
      if (!merged_ambient_class(c, i, j + 1))
        return decline(c, i, "unresolved ambient class merge");
    } else if (n.kind == KClassDeclaration || (n.kind == KInterfaceDeclaration && j + 1 < n.child_count &&
        node(c, child(c, i, j + 1)).kind == KTypeParameter)) {
      if (n.kind == KClassDeclaration && j < n.child_count)
        for (uint32_t h = 0; h < node(c, root).child_count; h++) {
          uint32_t ns = child(c, root, h);
          if (node(c, ns).kind == KModuleDeclaration && node(c, ns).child_count == 4 &&
              eq(text(c, child(c, ns, 2)), text(c, child(c, i, j))) && !class_namespace(c, ns, true))
            return decline(c, ns, "unsupported class namespace");
        }
      if (!nominal_declaration(c, i, j))
        return decline(c, i, "unsupported nominal declaration");
    } else if (n.kind == KTypeAliasDeclaration || n.kind == KInterfaceDeclaration) {
      if (j >= n.child_count || node(c, child(c, i, j)).kind != KIdentifier)
        return false;
      const char *name = text(c, child(c, i, j++));
      Binding *existing = find(c->types, name);
      if (existing && n.kind == KInterfaceDeclaration && existing->declaration == child(c, i, j - 1) + 1) {
        c->self = existing->type;
        bool open = forward && j < n.child_count && node(c, child(c, i, j)).kind == KIndexSignature;
        c->open += open;
        TypeId body = record(c, i, j);
        c->open -= open;
        c->self = 0;
        if (body == TYPE_POISON)
          return decline(c, i, "unsupported interface");
        TypeId heritage = c->graph.types[existing->type].heritage;
        c->graph.types[existing->type] = c->graph.types[body];
        c->graph.types[existing->type].heritage = heritage;
        c->graph.types[existing->type].literal = name;
        c->graph.relations = NULL;
        continue;
      }
      if (existing && n.kind == KInterfaceDeclaration && existing->interface_decl) {
        if (existing->usage) {
          Binding *merged = NEW(c->graph.arena, Binding);
          merged->name = name;
          merged->merged = existing->merged;
          existing->merged = merged;
          track(c, merged, child(c, i, j - 1), LOCAL_TYPE);
          if (c->used[existing->usage - 1])
            use_binding(c, merged);
        }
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
      if (existing && n.kind == KTypeAliasDeclaration && existing->declaration == child(c, i, j - 1) + 1) {
        uint32_t rhs = child(c, i, j);
        /* An inferred local result becomes available during the body pass. */
        if (node(c, rhs).kind == KTypeReference && node(c, rhs).child_count == 2 &&
            eq(text(c, child(c, rhs, 0)), "ReturnType") && !find(c->types, "ReturnType") &&
            global(c, "ReturnType", SYM_TYPE)) {
          uint32_t query = child(c, rhs, 1);
          if (node(c, query).kind == KTypeQuery && node(c, query).child_count == 1 &&
              node(c, child(c, query, 0)).kind == KIdentifier && !find(c->values, text(c, child(c, query, 0)))) {
            PendingConstraint *use = NEW(c->graph.arena, PendingConstraint);
            *use = (PendingConstraint){existing->type, 0, child(c, query, 0), c->return_aliases};
            c->return_aliases = use;
            continue;
          }
        }
        /* A projection needs the completed fields of its operand. */
        if (node(c, rhs).kind == KTypeReference && node(c, rhs).child_count == 3 &&
            (eq(text(c, child(c, rhs, 0)), "Omit") || eq(text(c, child(c, rhs, 0)), "Pick"))) {
          uint32_t ref = child(c, rhs, 1);
          Binding *dep = find(c->types, text(c, ref));
          if (dep && ((dep->interface_decl && dep->declaration && node(c, dep->declaration - 1).pos > n.pos) ||
              (forward && !dep->declaration && c->graph.types[dep->type].kind == TYPE_RECORD &&
               !c->graph.types[dep->type].properties)))
            continue;
        }
        c->forward_alias = forward;
        TypeId body = annotation(c, rhs);
        c->forward_alias = false;
        if (body == TYPE_POISON || body == existing->type || c->graph.types[body].incomplete)
          return decline(c, i, "unresolved alias body");
        V2Type resolved = c->graph.types[body];
        if (resolved.kind == TYPE_UNION)
          for (uint32_t k = 0; k < resolved.count; k++)
            if (resolved.members[k] == existing->type)
              return decline(c, i, "circular union alias");
        if (resolved.kind == TYPE_UNION)
          c->graph.unions = NULL;
        if (resolved.kind == TYPE_LITERAL || resolved.kind == TYPE_TEMPLATE || resolved.kind == TYPE_LIB)
          c->graph.names = NULL;
        c->graph.types[existing->type] = resolved;
        c->graph.relations = NULL;
        continue;
      }
      if (existing) {
        if (n.kind != KTypeAliasDeclaration || !check_alias(c, i, j, existing->type, false))
          return decline(c, i, "invalid alias parameters");
        continue;
      }
      TypeId type = n.kind == KInterfaceDeclaration ? record(c, i, j) :
                    n.child_count == j + 1 ? annotation(c, child(c, i, j)) : TYPE_POISON;
      if (type == TYPE_POISON) {
        decline(c, i, "unsupported type");
        if (c->trace)
          fprintf(stderr, "Unsupported type at %u: %.70s\n", n.pos, text(c, i));
        return false;
      }
      push(c, &c->types, name, type, false);
      c->types->declaration = child(c, i, j - 1) + 1;
      track(c, c->types, child(c, i, j - 1), LOCAL_TYPE);
      c->types->interface_decl = n.kind == KInterfaceDeclaration;
      if (c->types->interface_decl)
        c->graph.types[type].literal = name;
    }
  }
  return true;
}

static bool alias_bodies(Checker *c, bool defer_imports, bool projections_only) {
  uint32_t root = c->ast->root;
  for (uint32_t k = 0; k < node(c, root).child_count; k++) {
    uint32_t i = child(c, root, k);
    if (node(c, i).kind == KTypeAliasDeclaration) {
      uint32_t j = node(c, child(c, i, 0)).kind == KExportKeyword;
      Binding *b = find(c->types, text(c, child(c, i, j)));
      if (b && c->graph.types[b->type].incomplete && c->graph.types[b->type].kind == TYPE_DEFERRED) {
        uint32_t rhs = child(c, i, j + 1);
        if (node(c, rhs).kind == KTypeReference && node(c, rhs).child_count == 2 &&
            eq(text(c, child(c, rhs, 0)), "ReturnType") && c->return_aliases)
          continue;
        if (defer_imports && node(c, rhs).kind == KTypeReference && node(c, rhs).child_count == 3) {
          Binding *dep = find(c->types, text(c, child(c, rhs, 1)));
          if (dep && !dep->declaration && c->graph.types[dep->type].kind == TYPE_RECORD &&
              !c->graph.types[dep->type].properties)
            continue;
        }
        TypeId body = annotation(c, rhs);
        if (c->graph.types[body].kind != TYPE_RECORD)
          return decline(c, i, "unresolved forward projection");
        c->graph.types[b->type] = c->graph.types[body];
        c->graph.relations = NULL;
      }
      if (!projections_only && b && c->graph.types[b->type].kind == TYPE_ALIAS && !check_alias(c, i, j + 1, b->type, true))
        return false;
    }
  }
  for (PendingConstraint *use = c->instantiations; use; use = use->next)
    if (repeats_conditional(c, use->constraint, use->argument))
      diagnostic(c, use->syntax, 2589, "Type instantiation is excessively deep and possibly infinite.");
  c->instantiations = NULL;
  return true;
}

static bool declare_values(Checker *c) {
  uint32_t root = c->ast->root;
  bool pending = false;
  const char *last = NULL;
  for (uint32_t k = 0; k < node(c, root).child_count; k++) {
    uint32_t i = child(c, root, k);
    V2AstNode n = node(c, i);
    uint32_t j = n.child_count && node(c, child(c, i, 0)).kind == KExportKeyword;
    if (pending && !c->module->declaration && n.kind != KFunctionDeclaration)
      return false;
    if (n.kind == KModuleDeclaration && !c->checked[i] && scoped_namespace(c, i)) {
      if (!source_namespace(c, i, true))
        return decline(c, i, "unsupported namespace body");
      continue;
    }
    if (n.kind == KModuleDeclaration && (c->module->declaration || !c->jsx_factory) && !ambient_namespace(c, i))
      return decline(c, i, "unsupported declaration namespace");
    if (n.kind == KModuleDeclaration && c->jsx_factory && n.child_count == 3 &&
        node(c, child(c, i, 0)).kind == KDeclareKeyword && node(c, child(c, i, 1)).kind == KStringLiteral &&
        !jsx_augment(c, i))
      return decline(c, i, "unsupported JSX module augmentation");
    if (n.kind == KModuleDeclaration && !c->checked[i]) {
      if (n.child_count != j + 2 || node(c, child(c, i, j)).kind != KIdentifier ||
          node(c, child(c, i, j + 1)).kind != KModuleBlock)
        return decline(c, i, "unsupported namespace");
      uint32_t block = child(c, i, j + 1);
      const char *name = text(c, child(c, i, j));
      if (find(c->values, name))
        return false;
      Binding *outer = c->functions;
      c->functions = NULL;
      Property *props = NULL;
      for (uint32_t m = 0; m < node(c, block).child_count; m++) {
        uint32_t fn = child(c, block, m);
        if (node(c, fn).kind != KFunctionDeclaration || node(c, child(c, fn, 0)).kind != KExportKeyword ||
            !declare_function(c, fn, 1))
          return decline(c, fn, "unsupported namespace function");
        if (c->signatures[fn]->implementation) {
          Property *p = NEW(c->graph.arena, Property);
          *p = (Property){c->functions->name, c->functions->type, props};
          props = p;
        }
      }
      c->functions = outer;
      TypeId type = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = props});
      if (type == TYPE_POISON)
        return false;
      push(c, &c->values, name, type, false);
    }
    if (n.kind == KFunctionDeclaration) {
      if (j < n.child_count && node(c, child(c, i, j)).kind == KDeclareKeyword)
        j++;
      bool open = c->module->declaration;
      for (Binding *b = c->types; !open && b; b = b->next) {
        V2Type record = c->graph.types[b->type];
        open = record.kind == TYPE_RECORD && record.lazy && record.parameter_count &&
               c->graph.types[record.parameter].variance != VAR_DEFAULT;
      }
      c->open += open;
      bool declared = declare_function(c, i, j);
      c->open -= open;
      if (!declared) {
        decline(c, i, "unsupported signature");
        if (c->trace)
          fprintf(stderr, "Unsupported signature at %u: %.70s\n", n.pos, text(c, i));
        return false;
      }
      if (pending && !c->module->declaration && !eq(last, c->functions->name))
        return false;
      pending = !c->signatures[i]->implementation && !c->signatures[i]->ambient;
      last = c->functions->name;
      if (!pending) {
        Binding *query = find(c->function_queries, last);
        if (query) {
          c->graph.types[query->type] = c->graph.types[c->functions->type];
          c->graph.types[query->type].module_function = true;
          c->functions->type = query->type;
          c->graph.relations = NULL;
        }
        track(c, c->functions, child(c, i, j + c->signatures[i]->async), LOCAL_VALUE);
      }
    }
  }
  if (pending && !c->module->declaration)
    return false;
  for (uint32_t k = 0; k < node(c, root).child_count; k++) {
    uint32_t i = child(c, root, k);
    if (node(c, i).kind != KVariableStatement || !node(c, i).child_count)
      continue;
    uint32_t list = child(c, i, node(c, i).child_count - 1);
    if (!(node(c, list).flags & 3) || node(c, list).child_count != 1)
      continue;
    uint32_t d = child(c, list, 0);
    if (node(c, d).child_count == 3 && node(c, child(c, d, 0)).kind == KIdentifier &&
        (node(c, child(c, d, 2)).kind == KArrowFunction ||
         (node(c, child(c, d, 1)).kind == KIndexedAccessType && node(c, child(c, d, 2)).kind == KConditionalExpression) ||
         (node(c, child(c, d, 2)).kind == KCallExpression && node(c, child(c, d, 1)).kind == KTypeReference &&
          node(c, i).child_count == 2 && node(c, child(c, i, 0)).kind == KExportKeyword &&
          !c->checked[d] && find(c->types, text(c, child(c, d, 1)))) ||
         (node(c, child(c, d, 1)).kind == KTypeReference && node(c, child(c, d, 1)).child_count == 2 &&
          eq(text(c, child(c, child(c, d, 1), 0)), "ProxyHandler")))) {
      TypeId type = annotation(c, child(c, d, 1));
      if (type == TYPE_POISON)
        return false;
      push(c, &c->values, text(c, child(c, d, 0)), type, false);
      c->values->declaration = child(c, d, 0) + 1;
      track(c, c->values, child(c, d, 0), LOCAL_VALUE);
    }
    if (node(c, d).child_count != 2 || node(c, child(c, d, 0)).kind != KIdentifier)
      continue;
    uint32_t expr = child(c, d, 1);
    bool constructor_alias = builtin(c, expr, "Object") || builtin(c, expr, "Array");
    if (node(c, expr).kind == KPropertyAccessExpression && node(c, expr).child_count == 2) {
      uint32_t base = child(c, expr, 0);
      Binding *b = find(c->values, text(c, base));
      constructor_alias = builtin(c, base, "Array") || (b && c->graph.types[b->type].kind == TYPE_LIB &&
          eq(c->graph.types[b->type].literal, "ObjectConstructor"));
    }
    if (node(c, list).flags & 1) {
      V2LexerState l = {.s = c->source, .size = node(c, d).end, .end = node(c, child(c, d, 0)).end};
      v2_next(&l);
      if (l.kind == KColonToken)
        constructor_alias = true;
    }
    if (constructor_alias) {
      if (!statement(c, d))
        return false;
      c->checked[d] = true;
    }
    bool exported = node(c, i).child_count == 2 && node(c, child(c, i, 0)).kind == KExportKeyword;
    if (exported && node(c, expr).kind == KAsExpression && node(c, expr).child_count == 2 &&
        node(c, child(c, expr, 1)).kind == KFunctionType && node(c, child(c, expr, 0)).kind == KCallExpression) {
      if (!statement(c, d))
        return decline(c, expr, "unsupported exported function assertion");
      c->checked[d] = true;
    }
    if (!exported && (node(c, expr).kind != KArrowFunction || node(c, expr).child_count < 4 ||
        node(c, child(c, expr, 0)).kind != KTypeParameter ||
        node(c, child(c, expr, node(c, expr).child_count - 3)).kind != KTypeReference))
      continue;
    if (node(c, expr).kind == KArrowFunction && node(c, expr).child_count >= 2 &&
        node(c, child(c, expr, 0)).kind != KAsyncKeyword) {
      TypeId type = typed_arrow(c, expr, true);
      const char *name = text(c, child(c, d, 0));
      if (type == TYPE_POISON || find(c->values, name))
        return decline(c, expr, "unsupported arrow signature");
      push(c, &c->values, name, type, false);
      c->values->declaration = child(c, d, 0) + 1;
      if (!exported)
        track(c, c->values, child(c, d, 0), LOCAL_VALUE);
      c->signatures[d] = c->graph.types[type].signature;
    }
  }
  return true;
}

/* Visit local callees before inferring a return type. Cycles with no
   signature remain unresolved and are declined by call(). */
static bool infer_dependencies(Checker *c, uint32_t i, unsigned depth) {
  if (depth > 256)
    return false;
  if (node(c, i).kind == KCallExpression && node(c, i).child_count &&
      node(c, child(c, i, 0)).kind == KIdentifier) {
    Binding *b = find(c->functions, text(c, child(c, i, 0)));
    if (b && b->declaration) {
      uint32_t fn = b->declaration - 1;
      if (!c->checked[fn] && !c->signatures[fn]->result) {
        c->checked[fn] = true;
        if (!infer_dependencies(c, fn, depth + 1) ||
            !function(c, fn, node(c, child(c, fn, 0)).kind == KExportKeyword))
          return false;
      }
    }
  }
  for (uint32_t k = 0; k < node(c, i).child_count; k++)
    if (!infer_dependencies(c, child(c, i, k), depth + 1))
      return false;
  return true;
}

static bool bodies(Checker *c) {
  uint32_t root = c->ast->root;
  for (uint32_t k = 0; k < node(c, root).child_count; k++) {
    uint32_t i = child(c, root, k);
    if (!c->checked[i] && node(c, i).kind == KImportDeclaration && !link_module(c, i))
      return false;
  }
  for (uint32_t k = 0; k < node(c, root).child_count; k++) {
    uint32_t i = child(c, root, k);
    if (node(c, i).kind == KVariableStatement) {
      uint32_t list = child(c, i, node(c, i).child_count - 1);
      if (node(c, list).kind == KVariableDeclarationList && (node(c, list).flags & 2) && node(c, list).child_count == 1) {
        uint32_t d = child(c, list, 0);
        if (!c->checked[d] && node(c, d).child_count == 3 && node(c, child(c, d, 2)).kind == KObjectLiteralExpression) {
          uint32_t obj = child(c, d, 2);
          bool literals = true;
          for (uint32_t x = 0; literals && x < node(c, obj).child_count; x++) {
            uint32_t field = child(c, obj, x);
            if (node(c, field).kind != KPropertyAssignment || node(c, field).child_count != 2)
              literals = false;
            else {
              uint16_t kind = node(c, child(c, field, 1)).kind;
              literals = kind == KStringLiteral || kind == KNumericLiteral || kind == KNullKeyword;
            }
          }
          if (literals && c->return_aliases && node(c, child(c, d, 1)).kind == KTypeReference) {
            Binding *type = find(c->types, text(c, child(c, d, 1)));
            if (type && c->graph.types[type->type].incomplete)
              continue;
          }
          if (literals) {
            if (!statement(c, d))
              return false;
            c->checked[d] = true;
          }
        }
        if (!c->checked[d] && node(c, d).child_count == 2) {
          uint32_t expr = child(c, d, 1);
          bool function_table = node(c, expr).kind == KObjectLiteralExpression && node(c, expr).child_count;
          for (uint32_t m = 0; function_table && m < node(c, expr).child_count; m++) {
            uint32_t field = child(c, expr, m);
            function_table = node(c, field).kind == KPropertyAssignment && node(c, field).child_count == 2 &&
                node(c, child(c, field, 1)).kind == KIdentifier && find(c->functions, text(c, child(c, field, 1)));
          }
          if (function_table || node(c, expr).kind == KStringLiteral || (node(c, expr).kind == KElementAccessExpression && node(c, expr).child_count == 2 &&
               node(c, child(c, expr, 0)).kind == KElementAccessExpression &&
               builtin(c, child(c, child(c, expr, 0), 0), "Array")) ||
              (node(c, expr).kind == KBinaryExpression && node(c, expr).child_count == 3 &&
              node(c, child(c, expr, 0)).kind == KNumericLiteral && node(c, child(c, expr, 2)).kind == KNumericLiteral)) {
            if (!statement(c, d))
              return false;
            c->checked[d] = true;
          }
        }
      }
    }
    if (node(c, i).kind == KVariableStatement && node(c, i).child_count == 1) {
      uint32_t list = child(c, i, 0);
      if (node(c, list).child_count == 1) {
        uint32_t d = child(c, list, 0);
        if (!c->checked[d] && node(c, d).child_count == 2 && node(c, child(c, d, 1)).kind == KArrowFunction &&
            node(c, child(c, d, 1)).child_count >= 3) {
          if (!statement(c, d))
            return false;
          c->checked[d] = true;
        }
      }
    }
  }
  for (uint32_t k = 0; k < node(c, root).child_count; k++) {
    uint32_t i = child(c, root, k);
    if (node(c, i).kind == KVariableStatement && node(c, i).child_count == 2) {
      uint32_t list = child(c, i, 1);
      if (node(c, list).child_count == 1) {
        uint32_t d = child(c, list, 0);
        if (c->signatures[d] && !c->signatures[d]->result && !c->checked[d]) {
          if (!statement(c, d))
            return false;
          c->checked[d] = true;
        }
      }
    }
    if (c->signatures[i] && !c->checked[i] && !c->signatures[i]->result) {
      c->checked[i] = true;
      if (!infer_dependencies(c, i, 0) || !function(c, i, node(c, child(c, i, 0)).kind == KExportKeyword))
        return false;
    }
  }
  for (PendingConstraint *use = c->return_aliases; use; use = use->next) {
    Binding *fn = find(c->functions, text(c, use->syntax));
    Signature *sig = fn ? c->graph.types[fn->type].signature : NULL;
    if (!sig || sig->generic || sig->parameter || sig->overload || !sig->result ||
        sig->result == TYPE_POISON || c->graph.types[sig->result].incomplete)
      return decline(c, use->syntax, "unresolved local function result");
    use_binding(c, fn);
    c->graph.types[use->argument] = c->graph.types[sig->result];
    c->graph.relations = NULL;
  }
  return true;
}
static bool check_statement(Checker *, uint32_t);
/* A local function can acquire required properties through subsequent
   assignments. Only accept direct, unconditional writes in the same block. */
static bool assigned_properties(Checker *c, uint32_t block, uint32_t id, Property *properties) {
  if (block == V2_NONE || node(c, block).kind != KBlock)
    return false;
  for (Property *p = properties; p; p = p->next) {
    if (p->optional)
      continue;
    bool found = false;
    for (uint32_t j = 0; j < node(c, block).child_count; j++) {
      uint32_t stmt = child(c, block, j);
      if (node(c, stmt).pos <= node(c, id).pos)
        continue;
      if (node(c, stmt).kind == KReturnStatement || node(c, stmt).kind == KThrowStatement)
        break;
      if (node(c, stmt).kind == KVariableStatement && node(c, stmt).child_count == 1) {
        uint32_t list = child(c, stmt, 0);
        if (node(c, list).child_count != 1 || node(c, child(c, list, 0)).child_count != 2)
          continue;
        stmt = child(c, child(c, list, 0), 1);
      }
      if ((node(c, stmt).kind != KExpressionStatement && node(c, stmt).kind != KParenthesizedExpression) ||
          node(c, stmt).child_count != 1)
        continue;
      uint32_t assign = child(c, stmt, 0);
      if (node(c, assign).kind != KBinaryExpression || node(c, assign).child_count != 3 ||
          node(c, child(c, assign, 1)).kind != KEqualsToken)
        continue;
      uint32_t left = child(c, assign, 0);
      if (node(c, left).kind == KPropertyAccessExpression && node(c, left).child_count == 2 &&
          eq(text(c, child(c, left, 0)), text(c, id)) && eq(text(c, child(c, left, 1)), p->name)) {
        found = true;
        break;
      }
    }
    if (!found)
      return false;
  }
  return true;
}

static bool statement(Checker *c, uint32_t i) {
  bool ok = check_statement(c, i);
  if (!ok)
    decline(c, i, "unsupported statement");
  if (!ok && c->trace)
    fprintf(stderr, "Unsupported statement %s at %u: %.70s\n", v2_kind_name(node(c, i).kind),
            node(c, i).pos, text(c, i));
  return ok;
}
static bool check_statement(Checker *c, uint32_t i) {
  V2AstNode n = node(c, i);
  uint32_t j = n.child_count && node(c, child(c, i, 0)).kind == KExportKeyword;
  if (c->terminated && n.kind != KEndOfFile) {
    if (!c->project->reject_unreachable)
      return false;
    diagnostic(c, i, 7027, "Unreachable code detected.");
    c->terminated = false;
    TypeId inferred = c->inferred;
    bool ok = check_statement(c, i);
    c->inferred = inferred;
    c->terminated = true;
    return ok;
  }
  switch (n.kind) {
  case KEndOfFile: case KEmptyStatement: return true;
  case KLabeledStatement:
    if (n.child_count != 2 || node(c, child(c, i, 0)).kind != KIdentifier)
      return false;
    if (c->project->reject_labels)
      diagnostic(c, child(c, i, 0), 7028, "Unused label.");
    return statement(c, child(c, i, 1));
  case KBlock: case KSourceFile: case KVariableStatement: case KVariableDeclarationList: {
    Binding *saved = c->values, *outer = c->scope;
    Binding *functions = c->functions, *types = c->types;
    PendingArrow *delayed = c->arrows;
    if (n.kind == KBlock) {
      c->arrows = NULL;
      c->scope = saved;
      const char *pending = NULL;
      for (uint32_t k = 0; k < n.child_count; k++) {
        uint32_t fn = child(c, i, k);
        if (node(c, fn).kind != KFunctionDeclaration) {
          if (pending)
            return false;
          continue;
        }
        if (!declare_function(c, fn, 0) || (pending && !eq(pending, c->functions->name)))
          return decline(c, fn, "unsupported nested function signature");
        pending = c->signatures[fn]->implementation ? NULL : c->functions->name;
      }
      if (pending)
        return false;
    }
    if (n.kind == KVariableStatement && j < n.child_count && node(c, child(c, i, j)).kind == KDeclareKeyword) {
      if (n.parent != c->ast->root || n.child_count != j + 2)
        return false;
      uint32_t list = child(c, i, j + 1);
      for (uint32_t k = 0; k < node(c, list).child_count; k++)
        if (!c->checked[child(c, list, k)])
          return false;
      return true;
    }
    if (n.kind == KVariableDeclarationList && (!(n.flags & 3) || (n.flags & 4)))
      return false;
    for (; j < n.child_count; j++)
      if (!statement(c, child(c, i, j)))
        return false;
    if (n.kind == KBlock) {
      for (PendingArrow *arrow = c->arrows; arrow; arrow = arrow->next) {
        Checker local = *c;
        local.terminated = false;
        local.arrows = NULL;
        if ((arrow->target ? contextual_arrow(&local, arrow->syntax, c->graph.types[arrow->target].signature) :
             typed_arrow(&local, arrow->syntax, false)) == TYPE_POISON)
          return decline(c, arrow->syntax, "unsupported callable body");
        c->graph = local.graph;
        c->tail = local.tail;
      }
      c->arrows = delayed;
      c->values = saved;
      c->scope = outer;
      c->functions = functions;
      c->types = types;
    }
    return true;
  }
  case KVariableDeclaration: {
    if (c->checked[i])
      return true;
    if (n.child_count == 1 && (node(c, n.parent).flags & 1) && node(c, child(c, i, 0)).kind == KIdentifier) {
      uint32_t id = child(c, i, 0);
      push(c, &c->values, text(c, id), TYPE_ANY, true);
      c->values->declaration = id + 1;
      track(c, c->values, id, LOCAL_VALUE);
      return true;
    }
    if (n.child_count < 2 || n.child_count > 3)
      return false;
    uint32_t id = child(c, i, 0), init = child(c, i, n.child_count - 1);
    if (node(c, id).kind == KArrayBindingPattern && n.child_count == 2)
      return bind_tuple(c, id, synth_expr(c, init), node(c, n.parent).flags & 1);
    if (node(c, id).kind == KObjectBindingPattern && n.child_count == 2)
      return destructure(c, id, init);
    if (node(c, id).kind != KIdentifier)
      return false;
    const char *name = text(c, id);
    if (c->signatures[i]) {
      TypeId type = typed_arrow(c, init, false);
      if (type == TYPE_POISON)
        return decline(c, init, "unsupported arrow body");
      *c->signatures[i] = *c->graph.types[type].signature;
      return true;
    }
    for (Binding *b = c->values; b && b != c->scope; b = b->next)
      if (eq(b->name, name)) {
        if (b->declaration == id + 1 && n.child_count == 3)
          return check_expr(c, init, b->type, id) != TYPE_POISON;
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
    if (writable && n.child_count == 3 && node(c, child(c, i, 1)).kind == KExclamationToken) {
      TypeId declared = annotation(c, init);
      if (declared == TYPE_POISON)
        return false;
      push(c, &c->values, name, declared, true);
      c->values->declaration = id + 1;
      track(c, c->values, id, LOCAL_VALUE);
      return true;
    }
    if (writable && n.child_count == 2) {
      V2LexerState l = {.s = c->source, .size = n.end, .end = node(c, id).end};
      v2_next(&l);
      if (l.kind == KColonToken) {
        TypeId declared = annotation(c, init);
        if (declared == TYPE_POISON)
          return false;
        push(c, &c->values, name, declared, true);
        c->values->declaration = id + 1;
        track(c, c->values, id, LOCAL_VALUE);
        return true;
      }
    }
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
            track(c, c->values, id, LOCAL_VALUE);
            return true;
          }
        }
      }
    }
    TypeId type;
    if (n.child_count == 3) {
      type = annotation(c, child(c, i, 1));
      V2Type declared = c->graph.types[type];
      if (declared.kind == TYPE_COLLECTION && eq(declared.literal, "IterableIterator") &&
          node(c, init).kind == KObjectLiteralExpression && node(c, init).child_count == 2) {
        uint32_t spread = child(c, init, 0), method = child(c, init, 1);
        if (node(c, spread).kind != KSpreadAssignment || node(c, method).kind != KPropertyAssignment ||
            node(c, method).child_count != 2 || node(c, child(c, method, 0)).kind != KComputedPropertyName ||
            !eq(text(c, child(c, method, 0)), "[Symbol.iterator]") || !global(c, "Symbol", SYM_VALUE))
          return false;
        TypeId src = synth_expr(c, child(c, spread, 0));
        V2Type iter = c->graph.types[src];
        if (iter.kind != TYPE_COLLECTION || !eq(iter.literal, "Iterator") ||
            v2_relate(&c->graph, iter.members[0], declared.members[0]) != REL_TRUE)
          return false;
        push(c, &c->values, name, type, writable);
        uint32_t fn = child(c, method, 1);
        return node(c, fn).kind == KArrowFunction &&
            check_expr(c, fn, library_function(c, type, 0, NULL), fn) != TYPE_POISON;
      }
      if (c->in_function && !writable && declared.kind == TYPE_RECORD && declared.signature &&
          !declared.signature->overload && declared.properties && node(c, init).kind == KArrowFunction &&
          node(c, n.parent).parent != V2_NONE &&
          assigned_properties(c, node(c, node(c, n.parent).parent).parent, id, declared.properties)) {
        PendingArrow *arrow = NEW(c->graph.arena, PendingArrow);
        *arrow = (PendingArrow){init, type, c->arrows};
        c->arrows = arrow;
      } else if (type == TYPE_POISON || check_expr(c, init, type, id) == TYPE_POISON)
        return false;
    } else if (c->in_function && !writable && node(c, init).kind == KArrowFunction &&
               ((node(c, init).child_count >= 3 && node(c, child(c, init, node(c, init).child_count - 3)).kind != KParameter) ||
                (node(c, init).child_count == 2 && node(c, child(c, init, 1)).kind == KBlock &&
                 !returns_value(c, child(c, init, 1)))) &&
               (type = typed_arrow(c, init, true)) != TYPE_POISON && c->graph.types[type].signature->result) {
      /* Check closures with a known return type after binding their captured locals. */
      PendingArrow *arrow = NEW(c->graph.arena, PendingArrow);
      *arrow = (PendingArrow){init, 0, c->arrows};
      c->arrows = arrow;
    } else {
      type = c->in_function && node(c, init).kind == KArrayLiteralExpression && !node(c, init).child_count ?
          array_of(c, TYPE_ANY) : synth_expr(c, init);
      if (writable)
        type = widen(c, type);
      if (c->in_function && !writable && c->expected && node(c, init).kind == KFunctionExpression &&
          c->graph.types[type].kind == TYPE_FUNCTION && node(c, n.parent).parent != V2_NONE) {
        TypeId result = resolve_context(c, c->expected);
        V2Type record = c->graph.types[result];
        if (record.kind == TYPE_RECORD && record.signature && record.properties && !record.signature->overload &&
            !record.construct && !record.base && !record.number_index &&
            assigned_properties(c, node(c, node(c, n.parent).parent).parent, id, record.properties)) {
          TypeId target = v2_type(&c->graph, (V2Type){.kind = TYPE_FUNCTION, .signature = record.signature});
          if (v2_relate(&c->graph, type, target) != REL_TRUE)
            return TYPE_POISON;
          type = result;
        }
      }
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
    track(c, c->values, id, LOCAL_VALUE);
    if (!writable && (node(c, init).kind == KConditionalExpression ||
        (node(c, init).kind == KBinaryExpression && node(c, init).child_count == 3 &&
         (node(c, child(c, init, 1)).kind == KAmpersandAmpersandToken ||
          (node(c, child(c, init, 1)).kind == KEqualsEqualsEqualsToken &&
           node(c, child(c, init, 0)).kind == KTypeOfExpression &&
           node(c, child(c, child(c, init, 0), 0)).kind == KIdentifier &&
           find(c->values, text(c, child(c, child(c, init, 0), 0))) &&
           !find(c->values, text(c, child(c, child(c, init, 0), 0)))->writable)))))
      c->values->condition = init + 1;
    flow(c, FLOW_ASSIGN, i, NULL);
    return true;
  }
  case KExpressionStatement: {
    TypeId type = synth_expr(c, child(c, i, 0));
    uint32_t call = child(c, i, 0);
    if (type == TYPE_VOID && node(c, call).kind == KCallExpression && node(c, call).child_count >= 2 &&
        node(c, child(c, call, 0)).kind == KIdentifier && node(c, child(c, call, 1)).kind == KIdentifier) {
      const char *name = text(c, child(c, call, 0));
      Binding *fn = find(c->values, name);
      if (!fn)
        fn = find(c->functions, name);
      Signature *sig = fn ? c->graph.types[fn->type].signature : NULL;
      if (sig && sig->predicate && sig->first_name && !sig->generic && !sig->overload)
        narrow_binding(c, text(c, child(c, call, 1)), sig->predicate);
    }
    if (type == TYPE_NEVER && node(c, child(c, i, 0)).kind == KCallExpression)
      c->terminated = true;
    return type != TYPE_POISON;
  }
  case KExportAssignment: {
    V2LexerState l = {.s = c->source, .size = n.end, .end = c->ast->atoms[i].start};
    v2_next(&l);
    v2_next(&l);
    if (n.child_count != 1 || l.kind != KDefaultKeyword)
      return false;
    return publish(c, "default", synth_expr(c, child(c, i, 0)), 0);
  }
  case KImportEqualsDeclaration: case KNamespaceExportDeclaration: return c->checked[i];
  case KImportDeclaration: case KExportDeclaration: return n.parent == c->ast->root;
  case KClassDeclaration: {
    if (j < n.child_count && node(c, child(c, i, j)).kind == KAbstractKeyword)
      j++;
    if (j < n.child_count && node(c, child(c, i, j)).kind == KDeclareKeyword)
      return n.parent == c->ast->root;
    if (c->module->declaration && c->checked[i])
      return true;
    if (n.parent != c->ast->root && !nominal_declaration(c, i, j))
      return decline(c, i, "unsupported local class");
    Binding *binding = find(c->types, text(c, child(c, i, j++)));
    if (!binding)
      return false;
    c->self = binding->type;
    V2Type cls = c->graph.types[c->self];
    Binding *saved = c->types;
    for (uint32_t k = 0; k < cls.parameter_count; k++)
      push(c, &c->types, text(c, child(c, child(c, i, j++), 0)), cls.parameters[k], false);
    for (; j < n.child_count; j++) {
      uint32_t m = child(c, i, j);
      if (node(c, m).kind == KHeritageClause) {
        for (uint32_t k = 0; k < node(c, m).child_count; k++) {
          uint32_t base = child(c, m, k);
          if (node(c, base).kind != KTypeReference)
            continue;
          TypeId target = annotation(c, base);
          if (cls.thenable && c->graph.types[target].kind == TYPE_COLLECTION &&
              eq(c->graph.types[target].literal, "PromiseLike")) {
            Property *then = member(cls, "then");
            Signature *sig = then && !then->owner ? c->graph.types[then->type].signature : NULL;
            if (!sig || sig->count != 2 || sig->required || !sig->implementation)
              return false;
            continue;
          }
          if (v2_relate(&c->graph, c->self, target) != REL_TRUE && !implements_methods(c, c->self, target))
            return decline(c, base, "incompatible heritage");
        }
      }
      if (node(c, m).kind == KConstructor && c->signatures[m]) {
        Binding *outer = c->values;
        for (uint32_t k = 0; k < c->signatures[m]->count; k++) {
          uint32_t param = child(c, m, k);
          TypeId type = c->signatures[m]->parameters[k];
          uint32_t last = child(c, param, node(c, param).child_count - 1);
          if (node(c, last).kind == KStringLiteral || node(c, last).kind == KNumericLiteral ||
              node(c, last).kind == KTrueKeyword || node(c, last).kind == KFalseKeyword ||
              node(c, last).kind == KObjectLiteralExpression || node(c, last).kind == KArrayLiteralExpression)
            type = without(c, type, TYPE_UNDEFINED);
          bool property = node(c, child(c, param, 0)).kind == KPublicKeyword ||
              node(c, child(c, param, 0)).kind == KPrivateKeyword || node(c, child(c, param, 0)).kind == KReadonlyKeyword;
          if (!property && node(c, child(c, param, 0)).kind == KObjectBindingPattern) {
            uint32_t pattern = child(c, param, 0);
            type = expand_alias(c, type);
            for (unsigned k = 0; k < node(c, pattern).child_count; k++) {
              uint32_t part = child(c, pattern, k);
              if (node(c, part).kind != KBindingElement || node(c, part).child_count != 1 ||
                  node(c, child(c, part, 0)).kind != KIdentifier)
                return false;
              uint32_t name = child(c, part, 0);
              Property *field = member(c->graph.types[type], text(c, name));
              if (!field || field->owner)
                return false;
              push(c, &c->values, field->name, field->optional ? pair(c, field->type, TYPE_UNDEFINED) : field->type, true);
              track(c, c->values, name, PARAMETER);
            }
            continue;
          }
          push(c, &c->values, text(c, child(c, param, property)), type, true);
          if (!property)
            track(c, c->values, child(c, param, 0), PARAMETER);
        }
        c->super_ctor = c->signatures[i];
        if (!statement(c, child(c, m, c->signatures[m]->count)))
          return false;
        c->super_ctor = NULL;
        c->values = outer;
      }
      if (node(c, m).kind == KPropertyDeclaration && c->signatures[m]) {
        uint32_t init = child(c, m, node(c, m).child_count - 1);
        TypeId expected = c->signatures[m]->result;
        if (c->signatures[m]->implementation) {
          TypeId fn = typed_arrow(c, init, false);
          if (fn == TYPE_POISON || v2_relate(&c->graph, fn, expected) != REL_TRUE)
            return decline(c, init, "unsupported field arrow body");
        } else if (check_expr(c, init, expected, m) == TYPE_POISON)
          return decline(c, init, "unsupported field initializer");
      }
      if ((node(c, m).kind == KMethodDeclaration || node(c, m).kind == KGetAccessor || node(c, m).kind == KSetAccessor) &&
          !function(c, m, node(c, child(c, m, 0)).kind == KOverrideKeyword ||
                          node(c, child(c, m, 0)).kind == KStaticKeyword ||
                          node(c, child(c, m, 0)).kind == KProtectedKeyword || node(c, child(c, m, 0)).kind == KPrivateKeyword ||
                          node(c, child(c, m, 0)).kind == KPublicKeyword))
        return decline(c, m, "unsupported method body");
      if (node(c, m).kind == KSetAccessor) {
        Property *field = member(cls, text(c, child(c, m, 0)));
        if (!field || field->type != c->signatures[m]->parameters[0])
          return decline(c, m, "different accessor types");
      }
      if (node(c, m).kind == KGetAccessor && node(c, m).child_count == 2) {
        Property *field = member(cls, text(c, child(c, m, 0)));
        TypeId result = c->signatures[m]->result;
        if (!field || !result || result == TYPE_POISON || !c->graph.types[field->type].incomplete)
          return decline(c, m, "unresolved getter result");
        field->type = result;
        c->graph.relations = NULL;
      }
      if (node(c, m).kind == KMethodDeclaration && c->signatures[m] && c->signatures[m]->overridden) {
        Signature *sig = c->signatures[m];
        Signature *base = c->graph.types[sig->overridden].signature;
        if (sig->generic || base->generic || sig->rest || base->rest || sig->overload || base->overload ||
            sig->required > base->count || (base->result != TYPE_VOID &&
            v2_relate(&c->graph, sig->result, base->result) != REL_TRUE))
          return decline(c, m, "unsupported inferred override");
        /* Method parameters are bivariant. */
        for (uint32_t k = 0; k < sig->count && k < base->count; k++) {
          TypeId expected = resolve_context(c, without(c, base->parameters[k], TYPE_UNDEFINED));
          if (v2_relate(&c->graph, expected, sig->parameters[k]) != REL_TRUE &&
              v2_relate(&c->graph, sig->parameters[k], expected) != REL_TRUE)
            return decline(c, m, "unsupported override parameter");
        }
      }
    }
    c->types = saved;
    c->self = 0;
    return true;
  }
  case KTypeAliasDeclaration:
    if (n.parent != c->ast->root && node(c, n.parent).kind == KBlock && n.child_count == 2 &&
        node(c, child(c, i, 0)).kind == KIdentifier) {
      uint32_t name = child(c, i, 0);
      c->open++;
      TypeId type = annotation(c, child(c, i, 1));
      c->open--;
      if (type == TYPE_POISON || find(c->types, text(c, name)))
        return false;
      push(c, &c->types, text(c, name), type, false);
      track(c, c->types, name, LOCAL_TYPE);
      return true;
    }
    return n.parent == c->ast->root;
  case KEnumDeclaration: case KInterfaceDeclaration:
    return n.parent == c->ast->root;
  case KModuleDeclaration: {
    if (c->checked[i])
      return true;
    if (n.parent != c->ast->root)
      return false;
    uint32_t block = child(c, i, j + 1);
    for (uint32_t m = 0; m < node(c, block).child_count; m++)
      if (!function(c, child(c, block, m), 1))
        return false;
    return true;
  }
  case KFunctionDeclaration:
    if (c->checked[i])
      return true;
    if (c->in_function && !c->signatures[i]->result) {
      c->checked[i] = true;
      if (!infer_dependencies(c, i, 0))
        return false;
    }
    return function(c, i, j);
  case KBreakStatement: case KContinueStatement:
    if (n.child_count || (!c->loops && !(c->switches && n.kind == KBreakStatement)))
      return false;
    if (n.kind == KBreakStatement && c->switches)
      c->switch_break = true;
    c->terminated = true;
    return true;
  case KForInStatement: case KForOfStatement: {
    if (n.child_count != 3)
      return false;
    TypeId source = synth_expr(c, child(c, i, 1));
    TypeId collection = bound(c, source);
    if (n.kind == KForOfStatement && c->graph.types[collection].kind == TYPE_DEFERRED) {
      for (unsigned depth = 0; depth < 16; depth++) {
        TypeId next = expand_alias(c, collection);
        if (next == collection || next == TYPE_POISON)
          break;
        collection = next;
      }
    }
    V2Type iterable = c->graph.types[collection];
    if (iterable.kind == TYPE_DEFERRED && c->graph.types[iterable.base].kind == TYPE_ARRAY)
      iterable = c->graph.types[iterable.base];
    TypeId item = TYPE_STRING;
    if (n.kind == KForInStatement) {
      Binding *value = source == TYPE_UNKNOWN && node(c, child(c, i, 1)).kind == KIdentifier ?
          find(c->values, text(c, child(c, i, 1))) : NULL;
      if (source != TYPE_ANY && source != TYPE_OBJECT && !(value && value->non_nullish) &&
          (iterable.kind != TYPE_RECORD || !iterable.base))
        return false;
    } else if (iterable.kind == TYPE_TUPLE && !iterable.optional_count) {
      item = projection_domain(c, collection, TYPE_NUMBER, 0);
      if (item == TYPE_POISON)
        return false;
    } else if (iterable.kind == TYPE_UNION && projection_domain(c, collection, TYPE_NUMBER, 0) != TYPE_POISON) {
      item = projection_domain(c, collection, TYPE_NUMBER, 0);
    } else if (iterable.kind == TYPE_UNION) {
      item = TYPE_NEVER;
      for (uint32_t k = 0; k < iterable.count; k++) {
        V2Type arm = c->graph.types[iterable.members[k]];
        if (arm.kind == TYPE_DEFERRED && arm.literal && eq(arm.literal, "Readonly") && arm.aliasCount == 1)
          arm = c->graph.types[arm.aliasTypeArguments[0]];
        if (arm.kind == TYPE_DEFERRED && arm.trailing_rest)
          arm = c->graph.types[arm.base];
        if (arm.kind == TYPE_ARRAY)
          item = pair(c, item, arm.base);
        else if (arm.kind == TYPE_COLLECTION && arm.count && (eq(arm.literal, "Iterable") || eq(arm.literal, "Set")))
          item = pair(c, item, arm.members[0]);
        else
          return false;
      }
    } else if (iterable.kind == TYPE_ARRAY)
      item = iterable.base;
    else if (iterable.kind == TYPE_LIB && numeric_array(iterable.literal))
      item = TYPE_NUMBER;
    else if (source == TYPE_ANY)
      item = TYPE_ANY;
    else if (iterable.kind == TYPE_COLLECTION && (eq(iterable.literal, "Generator") || eq(iterable.literal, "Set") || eq(iterable.literal, "IterableIterator") ||
             eq(iterable.literal, "Iterable")))
      item = iterable.members[0];
    else if (iterable.kind == TYPE_COLLECTION && eq(iterable.literal, "Map"))
      item = v2_type(&c->graph, (V2Type){.kind = TYPE_TUPLE, .members = iterable.members, .count = 2});
    else if (source != TYPE_STRINGS)
      return false;
    uint32_t list = child(c, i, 0);
    if (node(c, list).kind != KVariableDeclarationList || node(c, list).child_count != 1)
      return false;
    uint32_t decl = child(c, list, 0);
    if (node(c, decl).child_count != 1 || item == TYPE_POISON)
      return false;
    Binding *saved = c->values;
    uint32_t pattern = child(c, decl, 0);
    if (node(c, pattern).kind == KIdentifier) {
      if (c->graph.types[item].kind == TYPE_UNION) {
        V2Type choices = c->graph.types[item];
        TypeId *parts = alloc_zero(c->graph.arena, choices.count * sizeof *parts);
        for (uint32_t j = 0; j < choices.count; j++)
          parts[j] = bound(c, choices.members[j]);
        item = v2_union(&c->graph, parts, choices.count);
        for (unsigned depth = 0; depth < 8; depth++) {
          TypeId next = expand_union_members(c, item, false);
          if (next == item || next == TYPE_POISON)
            break;
          item = next;
        }
      }
      TypeId expanded = expand_alias(c, item);
      if (c->graph.types[expanded].kind == TYPE_UNION)
        item = expanded;
      push(c, &c->values, text(c, pattern), item, false);
    }
    else if (node(c, pattern).kind == KObjectBindingPattern) {
      if (!bind_object(c, pattern, item, false))
        return false;
    } else if (node(c, pattern).kind != KArrayBindingPattern || !bind_tuple(c, pattern, item, false))
      return decline(c, pattern, "unsupported iteration binding");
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
    if (!c->in_function)
      return false;
    if (!n.child_count) {
      if (c->expected && v2_relate(&c->graph, TYPE_UNDEFINED, c->expected) != REL_TRUE)
        return false;
      c->inferred = pair(c, c->inferred, TYPE_UNDEFINED);
      flow(c, FLOW_RETURN, i, NULL);
      c->terminated = true;
      return true;
    }
    uint32_t expression = child(c, i, 0);
    TypeId expected = c->expected;
    Report **before = c->tail;
    bool application = node(c, expression).kind == KObjectLiteralExpression &&
        (c->graph.types[expected].kind == TYPE_APPLICATION ||
         (c->graph.types[expected].kind == TYPE_UNION && node(c, expression).child_count &&
          suppressed_line(c, child(c, expression, node(c, expression).child_count - 1))) ||
         (c->graph.types[expected].kind == TYPE_UNION && node(c, expression).child_count == 1 &&
          node(c, child(c, expression, 0)).kind == KPropertyAssignment &&
          node(c, child(c, child(c, expression, 0), 1)).kind == KTrueKeyword));
    TypeId result = application ? check_expr(c, expression, expected, expression) :
        ((node(c, expression).kind == KArrayLiteralExpression &&
        (c->graph.types[without(c, expected, TYPE_UNDEFINED)].kind == TYPE_TUPLE ||
         (c->graph.types[expected].kind == TYPE_UNION &&
          c->graph.types[c->graph.types[expected].members[0]].kind == TYPE_TUPLE))) ||
        (node(c, expression).kind == KObjectLiteralExpression &&
         ((c->graph.types[expected].kind == TYPE_RECORD && !c->graph.types[expected].signature) ||
          (c->graph.types[expected].intersection && node(c, expression).child_count == 2 &&
           node(c, child(c, expression, 0)).kind == KSpreadAssignment &&
           node(c, child(c, expression, 1)).kind == KSpreadAssignment) ||
          (c->graph.types[expected].kind == TYPE_COLLECTION && eq(c->graph.types[expected].literal, "IteratorResult"))))) ?
        check_expr(c, expression, expected, expression) :
        node(c, expression).kind == KCallExpression && node(c, expression).child_count &&
        node(c, child(c, expression, 0)).kind == KIdentifier &&
        ((c->graph.types[expected].kind == TYPE_COLLECTION && eq(c->graph.types[expected].literal, "IteratorObject")) ||
         (expected && node(c, expression).child_count == 2 && node(c, child(c, expression, 1)).kind == KObjectLiteralExpression)) ?
        contextual_call(c, expression, expected) :
        node(c, expression).kind == KConditionalExpression && expected &&
        (!c->async || (c->graph.types[expected].kind == TYPE_DEFERRED && c->graph.types[expand_alias(c, expected)].kind == TYPE_UNION)) ?
        conditional(c, expression, expected) : node(c, expression).kind == KArrowFunction && c->graph.types[expected].signature ?
        contextual_arrow(c, expression, c->graph.types[expected].signature) : synth_expr(c, expression);
    if (c->async && result != expected)
      result = awaited(c, result);
    if (!c->async && result != TYPE_POISON && c->graph.types[expected].kind == TYPE_PARAMETER &&
        node(c, expression).kind == KIdentifier) {
      Binding *binding = find(c->values, text(c, expression));
      if (binding && binding->assignment_type == expected)
        result = expected;
    }
    bool diagnosed = node(c, expression).kind == KAsExpression && *before && (*before)->code == 2352 &&
        (*before)->diagnostic->line == location(c, i)->line && suppressed_line(c, i);
    if (result == TYPE_POISON || (!application && !diagnosed && expected && check_type(c, i, result, expected, false) == TYPE_POISON)) {
      return decline(c, expression, "unsupported return type relation");
    }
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

/* Reserve record identities before following any import in the component. */
static bool reserve_types(Checker *c) {
  uint32_t root = c->ast->root;
  if (!register_aliases(c, root))
    return false;
  /* The overload set is completed after all interface members are bound. */
  for (uint32_t k = 0; k < node(c, root).child_count; k++) {
    uint32_t i = child(c, root, k);
    V2AstNode n = node(c, i);
    if (n.kind != KFunctionDeclaration || n.child_count < 2 || node(c, child(c, i, 0)).kind != KExportKeyword)
      continue;
    uint32_t j = 1 + (node(c, child(c, i, 1)).kind == KAsyncKeyword);
    if (j >= n.child_count || node(c, child(c, i, j)).kind != KIdentifier)
      continue;
    const char *name = text(c, child(c, i, j));
    if (find(c->function_queries, name) || find(c->types, name))
      continue;
    TypeId id = v2_type(&c->graph, (V2Type){.kind = TYPE_DEFERRED, .incomplete = true});
    if (id == TYPE_POISON)
      return false;
    push(c, &c->function_queries, name, id, false);
  }
  for (uint32_t k = 0; k < node(c, root).child_count; k++) {
    uint32_t i = child(c, root, k);
    V2AstNode n = node(c, i);
    if (c->module->declaration && n.kind == KNamespaceExportDeclaration && n.child_count == 1) {
      if (c->modules[c->index].global_name)
        return false;
      c->modules[c->index].global_name = text(c, child(c, i, 0));
      c->checked[i] = true;
    }
    if (n.kind == KModuleDeclaration && (c->module->declaration || !c->jsx_factory) &&
        !scoped_namespace(c, i) && !reserve_namespace(c, i))
      return false;
    bool generic = n.kind == KInterfaceDeclaration && n.child_count > 1 &&
        node(c, child(c, i, 1)).kind == KIdentifier && node(c, child(c, i, 0)).kind == KExportKeyword &&
        n.child_count > 2 && node(c, child(c, i, 2)).kind == KTypeParameter;
    if ((n.kind == KClassDeclaration || generic) && n.child_count) {
      uint32_t j = node(c, child(c, i, 0)).kind == KExportKeyword;
      bool abstract = !c->module->declaration && j < n.child_count && node(c, child(c, i, j)).kind == KAbstractKeyword;
      j += abstract;
      if (j >= n.child_count || node(c, child(c, i, j)).kind != KIdentifier)
        continue;
      uint32_t key = child(c, i, j++), first = j;
      const char *name = text(c, key);
      /* Reserve the identity before imports are linked. Bounds may refer
         to another interface in this component, including through a barrel. */
      while (j < n.child_count && node(c, child(c, i, j)).kind == KTypeParameter)
        j++;
      /* Keep simple class bounds available to merged namespaces. Reserve
         dependent defaults until their declaring imports have been linked. */
      bool dependent = false;
      for (uint32_t k = first; !generic && k < j; k++) {
        uint32_t param = child(c, i, k);
        if (node(c, param).child_count < 2)
          continue;
        uint32_t bound = child(c, param, 1);
        uint16_t kind = node(c, bound).kind;
        dependent |= !(kind == KStringKeyword || kind == KAnyKeyword || kind == KVoidKeyword ||
            (kind == KArrayType && node(c, child(c, bound, 0)).kind == KAnyKeyword)) ||
            (node(c, param).child_count == 3 && node(c, child(c, param, 2)).kind != KAnyKeyword &&
             node(c, child(c, param, 2)).kind != KNeverKeyword);
      }
      Binding *saved = c->types;
      TypeId *params = alloc_zero(c->graph.arena, (j - first + 1) * sizeof *params);
      for (uint32_t k = first; k < j; k++) {
        if ((generic || dependent) && node(c, child(c, i, k)).child_count > 1)
          params[k - first] = v2_type(&c->graph, (V2Type){.kind = TYPE_PARAMETER, .base = TYPE_UNKNOWN, .incomplete = true});
        else
          params[k - first] = type_parameter(c, child(c, i, k));
        if (params[k - first] == TYPE_POISON)
          return false;
      }
      c->types = saved;
      TypeId id = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .literal = name, .incomplete = true,
          .parameter = params[0], .parameters = params, .parameter_count = j - first});
      if (id == TYPE_POISON || find(c->types, name))
        return false;
      push(c, &c->types, name, id, false);
      c->types->declaration = key + 1;
      track(c, c->types, key, LOCAL_TYPE);
      if (abstract) {
        Signature *ctor = NEW(c->graph.arena, Signature);
        ctor->result = id;
        ctor->abstract = true;
        TypeId value = v2_type(&c->graph, (V2Type){.kind = TYPE_CLASS, .signature = ctor, .incomplete = true});
        if (value == TYPE_POISON)
          return false;
        c->graph.types[id].construct = value;
      }
      if (first == 2 + abstract && !publish(c, name, 0, id))
        return false;
      continue;
    }
    if (n.kind != KInterfaceDeclaration && n.kind != KTypeAliasDeclaration)
      continue;
    uint32_t j = node(c, child(c, i, 0)).kind == KExportKeyword;
    if (j >= n.child_count || node(c, child(c, i, j)).kind != KIdentifier)
      return false;
    uint32_t key = child(c, i, j);
    const char *name = text(c, key);
    Binding *b = find(c->types, name);
    if (n.kind == KTypeAliasDeclaration && !b && j + 2 == n.child_count) {
      uint16_t kind = node(c, child(c, i, j + 1)).kind;
      if (kind == KConditionalType || kind == KTypeLiteral || kind == KUnionType || kind == KFunctionType ||
          kind == KArrayType || kind == KTypeOperator || (j && (kind == KIntersectionType || kind == KTemplateLiteralType)) ||
          (kind == KTypeReference && node(c, child(c, i, j + 1)).child_count > 1)) {
        uint32_t rhs = child(c, i, j + 1);
        bool literals = kind == KUnionType && j && node(c, rhs).child_count > 1;
        for (uint32_t k = 0; literals && k < node(c, rhs).child_count; k++) {
          uint32_t part = child(c, rhs, k);
          literals = node(c, part).kind == KLiteralType && node(c, part).child_count == 1 &&
              node(c, child(c, part, 0)).kind == KStringLiteral;
        }
        V2Type slot = {.kind = TYPE_DEFERRED, .incomplete = true, .aliasSymbol = i};
        if (literals) {
          TypeId body = annotation(c, rhs);
          if (body == TYPE_POISON)
            return false;
          slot = c->graph.types[body];
        }
        TypeId id = v2_type(&c->graph, slot);
        if (id == TYPE_POISON)
          return false;
        push(c, &c->types, name, id, false);
        b = c->types;
        b->declaration = key + 1;
        track(c, b, key, LOCAL_TYPE);
      }
    }
    if (n.kind == KInterfaceDeclaration && !b &&
        (j + 1 == n.child_count || node(c, child(c, i, j + 1)).kind != KTypeParameter)) {
      TypeId id = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .literal = name, .incomplete = c->module->declaration});
      if (id == TYPE_POISON)
        return false;
      push(c, &c->types, name, id, false);
      b = c->types;
      b->interface_decl = true;
      b->declaration = key + 1;
      track(c, b, key, LOCAL_TYPE);
    }
    if (j && b && !publish(c, name, 0, b->type))
      return false;
  }
  for (uint32_t k = 0; k < node(c, root).child_count; k++) {
    uint32_t i = child(c, root, k);
    if (node(c, i).kind != KModuleDeclaration)
      continue;
    if (scoped_namespace(c, i)) {
      if (!source_namespace(c, i, false))
        return false;
    } else if (!class_namespace(c, i, false))
      return false;
  }
  return true;
}

/* Check a source namespace using the ordinary declaration passes. Only its
   exported bindings are visible through the containing module. */
static bool source_namespace(Checker *c, uint32_t i, bool complete) {
  uint32_t count = node(c, i).child_count;
  if (count < 2 || node(c, c->ast->root).kind != KSourceFile)
    return false;
  bool exported = node(c, child(c, i, 0)).kind == KExportKeyword;
  bool ambient = node(c, child(c, i, exported)).kind == KDeclareKeyword;
  uint32_t key = child(c, i, count - 2), block = child(c, i, count - 1);
  if (count != 2 + exported + ambient || node(c, key).kind != KIdentifier || node(c, block).kind != KModuleBlock)
    return false;
  const char *name = text(c, key);
  Binding *owner = find(c->types, name);
  if (owner && owner->declaration && node(c, node(c, owner->declaration - 1).parent).kind == KClassDeclaration)
    return complete ? c->checked[i] : class_namespace(c, i, false);
  NamespaceScope *scope = c->scopes;
  if (!complete) {
    if (owner)
      for (NamespaceScope *prior = scope; prior; prior = prior->next)
        if (prior->owner == owner && prior->exported != exported)
          return false;
    if (!owner) {
      TypeId id = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .literal = name});
      if (id == TYPE_POISON || (exported && !publish(c, name, 0, id)))
        return false;
      push(c, &c->types, name, id, false);
      owner = c->types;
    }
    scope = NEW(c->graph.arena, NamespaceScope);
    *scope = (NamespaceScope){.declaration = i, .outer = c->types, .owner = owner, .exported = exported, .next = c->scopes};
    c->scopes = scope;
  } else {
    while (scope && scope->declaration != i)
      scope = scope->next;
    if (!scope || owner != scope->owner)
      return false;
  }
  V2Ast ast = *c->ast;
  ast.root = block;
  const V2Ast *outer_ast = c->ast;
  Binding *types = c->types, *values = c->values, *functions = c->functions, *queries = c->function_queries;
  Binding *literals = c->module_literals;
  Signature **signatures = c->signatures;
  V2Exports *module = &c->modules[c->index];
  V2Entry *entries = module->entries;
  module->entries = owner->namespace_entries;
  c->ast = &ast;
  c->function_queries = scope->queries;
  bool ok = true;
  Property *props = NULL;
  if (!complete) {
    ok = reserve_types(c);
    scope->types = c->types;
    scope->queries = c->function_queries;
  } else {
    for (V2Entry *e = owner->namespace_entries; e; e = e->next) {
      if (e->type)
        push(c, &c->types, e->name, e->type, false);
      if (e->value)
        push(c, &c->values, e->name, e->value, false);
    }
    for (Binding *b = scope->types; b != scope->outer; b = b->next) {
      Binding *local = NEW(c->graph.arena, Binding);
      *local = *b;
      local->next = c->types;
      c->types = local;
    }
    ok = declarations(c, false) && alias_bodies(c, false, false) && declare_values(c) && bodies(c);
    for (uint32_t k = 0; ok && k < node(c, block).child_count; k++) {
      uint32_t decl = child(c, block, k);
      ok = statement(c, decl);
      if (!ok || !node(c, decl).child_count || node(c, child(c, decl, 0)).kind != KExportKeyword)
        continue;
      uint16_t kind = node(c, decl).kind;
      if (kind == KInterfaceDeclaration || kind == KTypeAliasDeclaration) {
        const char *field = text(c, child(c, decl, 1));
        Binding *type = find(c->types, field);
        ok = type && publish(c, field, 0, type->type);
      } else if (kind == KFunctionDeclaration || kind == KVariableStatement) {
        uint32_t id = child(c, decl, 1);
        if (kind == KVariableStatement) {
          if (node(c, id).child_count != 1 || !(node(c, id).flags & 2)) {
            ok = false;
            break;
          }
          id = child(c, child(c, id, 0), 0);
        }
        const char *field = text(c, id);
        Binding *value = find(kind == KFunctionDeclaration ? c->functions : c->values, field);
        if (!value || ambient || !publish(c, field, value->type, 0)) {
          ok = false;
          break;
        }
        Property *p = NEW(c->graph.arena, Property);
        *p = (Property){.name = field, .type = value->type, .next = props, .readonly = true};
        props = p;
      } else
        ok = false;
    }
    c->checked[i] = ok;
  }
  owner->namespace_entries = c->graph.types[owner->type].namespace_entries = module->entries;
  module->entries = entries;
  c->ast = outer_ast;
  c->signatures = signatures;
  c->types = types;
  c->values = values;
  c->functions = functions;
  c->function_queries = queries;
  c->module_literals = literals;
  if (ok && props) {
    Binding *previous = find(values, name);
    if (previous) {
      NamespaceScope *prior = scope->next;
      while (prior && (prior->owner != owner || !prior->value))
        prior = prior->next;
      if (!prior || previous != prior->value)
        return false;
      Property *last = props;
      while (last->next)
        last = last->next;
      last->next = c->graph.types[previous->type].properties;
      c->graph.types[previous->type].properties = props;
      c->graph.relations = NULL;
    } else {
      TypeId value = v2_type(&c->graph, (V2Type){.kind = TYPE_RECORD, .properties = props});
      if (value == TYPE_POISON)
        return false;
      push(c, &c->values, name, value, false);
      scope->value = c->values;
    }
  }
  return ok;
}

/* A redundant library directive does not change the active snapshot. */
static bool active_references(const Project *p, const V2Snapshot *lib, const char *source) {
  const char *prefix = "/// <reference lib=";
  while ((source = strstr(source, "/// <reference"))) {
    if (strncmp(source, prefix, strlen(prefix)))
      return false;
    source += strlen(prefix);
    char quote = *source;
    if (quote != '\'' && quote != '"')
      return false;
    const char *end = strchr(++source, quote);
    char name[128];
    if (!end || end == source || end - source >= sizeof name)
      return false;
    memcpy(name, source, end - source);
    name[end - source] = 0;
    source = end + 1;
    while (*source == ' ' || *source == '\t')
      source++;
    uint64_t mask[2] = {0};
    if (strncmp(source, "/>", 2) || !v2_activate(lib, name, mask) ||
        (mask[0] & ~p->active_libs[0]) || (mask[1] & ~p->active_libs[1]))
      return false;
  }
  return true;
}

bool v2_prepare_module(Project *p, size_t index, V2Exports *modules, TypeGraph *graph,
                       const V2Ast *ast, const V2Snapshot *lib) {
  Module *m = p->files[index];
  if (getenv("PULSEC_V2_TRACE"))
    fprintf(stderr, "Checking %s (unresolved %u)\n", m->path, m->unresolved);
  if (strstr(m->source, "@ts-nocheck") || !active_references(p, lib, m->source))
    return false;
  if (p->lint || m->unresolved || (m->tsx && !p->jsx_factory) || !p->strict || (!p->active_libs[0] && !p->active_libs[1]))
    return false;
  Checker c = {.project = p, .module = m, .ast = ast, .lib = lib, .source = m->source, .tail = &m->reports};
  if (!strncmp(c.source, "\xef\xbb\xbf", 3))
    c.source += 3;
  c.jsx_factory = m->tsx ? jsx_factory(graph->arena, c.source, p->jsx_factory) : NULL;
  if (m->tsx && !c.jsx_factory)
    return false;
  c.trace = getenv("PULSEC_V2_TRACE") != NULL;
  if (!global(&c, "Array", SYM_TYPE) || !global(&c, "String", SYM_TYPE) || !global(&c, "Object", SYM_TYPE))
    return false;
  if (!m->declaration && (p->unused_locals || p->unused_parameters)) {
    c.tracked = alloc_zero(graph->arena, ast->nodes_len * sizeof *c.tracked);
    c.used = alloc_zero(graph->arena, ast->nodes_len * sizeof *c.used);
  }
  if (strstr(m->source, "@ts-ignore") || strstr(m->source, "@ts-expect-error")) {
    /* Reuse the trivia scanner without adding legacy exports to the v2 module. */
    Module trivia = {.tsx = m->tsx, .source = m->source, .size = m->size, .path = m->path, .declaration = m->declaration};
    scan_directives(&trivia);
    bool valid = !trivia.syntax_error && !trivia.unsupported;
    Directive **tail = &m->directives;
    for (Directive *d = trivia.directives; d; d = d->next) {
      *tail = NEW(graph->arena, Directive);
      **tail = *d;
      tail = &(*tail)->next;
    }
    release(&trivia.arena);
    if (!valid)
      return false;
  }
  c.graph = *graph;
  c.checked = alloc_zero(graph->arena, ast->nodes_len * sizeof *c.checked);
  c.spellings = alloc_zero(graph->arena, ast->nodes_len * sizeof *c.spellings);
  c.modules = modules;
  c.index = index;
  flow(&c, FLOW_START, ast->root, NULL);
  bool ok;
  modules[index].state = V2_CHECKING;
  if (m->declaration && !m->is_module)
    ok = ambient_constants(&c);
  else {
    for (size_t j = 0; j < p->count; j++)
      if (p->files[j]->declaration && !p->files[j]->is_module && modules[j].state == V2_CHECKED)
        for (V2Entry *e = modules[j].entries; e; e = e->next)
          push(&c, &c.values, e->name, e->value, false);
    c.scope = c.values;
    ok = reserve_types(&c);
  }
  *graph = c.graph;
  if (!ok)
    return false;
  modules[index].checker = NEW(graph->arena, Checker);
  *modules[index].checker = c;
  return true;
}

static void finish_diagnostics(Checker *c) {
  Module *m = c->module;
  if (!c->tracked && !m->directives && (!m->reports || !m->reports->next))
    return;
  if (c->tracked)
    for (uint32_t i = 0; i < c->ast->nodes_len; i++) {
      if (!c->tracked[i] || c->used[i])
        continue;
      bool type = c->tracked[i] == LOCAL_TYPE;
      diagnostic(c, i, type ? 6196 : 6133, format(c->graph.arena, type ?
          "'%s' is declared but never used." : "'%s' is declared but its value is never read.", text(c, i)));
    }
  for (Directive *d = m->directives; d; d = d->next) {
    Report **cursor = &m->reports;
    while (*cursor) {
      if ((*cursor)->at->line == d->target) {
        d->used = true;
        *cursor = (*cursor)->next;
      } else
        cursor = &(*cursor)->next;
    }
    if (d->expect && !d->used) {
      Report *unused = NEW(c->graph.arena, Report);
      *unused = (Report){&d->at, 2578, NULL, "Unused '@ts-expect-error' directive.", m->reports};
      m->reports = unused;
    }
  }
  /* Declaration and body diagnostics may have been produced in different passes. */
  Report *pending = m->reports;
  m->reports = NULL;
  while (pending) {
    Report *r = pending;
    pending = r->next;
    Report **at = &m->reports;
    while (*at && ((*at)->at->line < r->at->line ||
           ((*at)->at->line == r->at->line && (*at)->at->column <= r->at->column)))
      at = &(*at)->next;
    r->next = *at;
    *at = r;
  }
}

static bool validate_pending(Checker *c, bool tracing) {
  bool failed = false;
  /* An infer variable can be bound by an alias declared later in the component. */
  for (PendingConstraint *use = c->inferred_bounds; use; use = use->next) {
    TypeId bound = c->graph.types[use->constraint].aliasTypeArguments[use->syntax];
    if (bound && c->graph.types[use->argument].base == TYPE_UNKNOWN) {
      c->graph.types[use->argument].base = bound;
      c->graph.relations = NULL;
    }
  }
  c->inferred_bounds = NULL;
  for (PendingConstraint *use = c->alias_bases; use; use = use->next) {
    TypeId id = resolve_context(c, use->constraint);
    V2Type base = c->graph.types[id];
    if (base.kind != TYPE_RECORD || base.incomplete || base.base || base.signature || base.construct || base.number_index)
      return decline(c, use->syntax, "unresolved interface alias base");
    for (Property *p = base.properties; p; p = p->next) {
      Property *own = member(c->graph.types[use->argument], p->name);
      if (own) {
        if ((!p->optional && own->optional) || v2_relate(&c->graph, own->type, p->type) != REL_TRUE)
          return decline(c, use->syntax, "incompatible alias member");
        continue;
      }
      Property *copy = NEW(c->graph.arena, Property);
      *copy = *p;
      copy->next = c->graph.types[use->argument].properties;
      c->graph.types[use->argument].properties = copy;
    }
    c->graph.relations = NULL;
  }
  for (PendingConstraint *p = c->input_checks; p; p = p->next)
    if (!input_positions(c, p->argument, p->constraint, false, 0))
      return decline(c, p->syntax, "invalid input variance");
  c->input_checks = NULL;
  for (PendingConstraint *p = c->projections; p; p = p->next) {
    TypeId domain = projection_domain(c, c->graph.types[p->argument].base, p->constraint, 0);
    if (domain == TYPE_POISON) {
      decline(c, p->syntax, "unresolved forward index");
      if (!tracing)
        return false;
      failed = true;
      continue;
    }
    c->graph.types[p->argument].default_type = domain;
  }
  for (PendingConstraint *p = c->constraints; p; p = p->next) {
    TypeId constraint = p->forward_parameter ? c->graph.types[p->constraint].base : p->constraint;
    if (p->mapper && constraint >= TYPE_LITERAL && (p->forward_parameter ||
        c->graph.types[constraint].kind == TYPE_ARRAY || c->graph.types[constraint].kind == TYPE_UNION ||
        c->graph.types[constraint].kind == TYPE_DEFERRED || c->graph.types[constraint].kind == TYPE_INDEXED)) {
      constraint = v2_instantiate(&c->graph, constraint, *p->mapper);
    }
    if (constraint == TYPE_POISON || !satisfies_constraint(c, p->argument, constraint, 0)) {
      decline(c, p->syntax, "unsatisfied forward type constraint");
      if (!tracing)
        return false;
      failed = true;
      break;
    }
  }
  c->projections = c->constraints = NULL;
  return !failed;
}

static bool finish_module(V2Exports *module, TypeGraph *graph) {
  Checker *c = module->checker;
  if (c->module->declaration && !c->module->is_module)
    return true;
  c->graph = *graph;
  bool ok = statement(c, c->ast->root) && v2_bind(c->ast, c->module->source, export_binding, c) &&
            validate_pending(c, false);
  for (uint32_t k = 0; ok && k < node(c, c->ast->root).child_count; k++) {
    uint32_t i = child(c, c->ast->root, k);
    if (!c->checked[i] && node(c, i).kind == KExportDeclaration)
      ok = link_module(c, i);
  }
  if (ok)
    finish_diagnostics(c);
  *graph = c->graph;
  return ok;
}

/* A chain of barrels can carry an export through at most count - 1
   other modules. Stop as soon as no new entries are published. */
static bool forward_exports(V2Exports *modules, const size_t *indices, size_t count, TypeGraph *graph) {
  for (size_t pass = 0; pass < count; pass++) {
    bool changed = false;
    for (size_t k = 0; k < count; k++) {
      V2Exports *module = &modules[indices[k]];
      Checker *c = module->checker;
      V2Entry *before = module->entries;
      c->graph = *graph;
      c->forwarding = true;
      uint32_t root = c->ast->root;
      for (uint32_t j = 0; j < node(c, root).child_count; j++) {
        uint32_t i = child(c, root, j);
        V2AstNode n = node(c, i);
        if (module->state == V2_CHECKING && n.kind == KImportDeclaration && !c->checked[i] && !link_module(c, i))
          return decline(c, i, "unresolved import in component");
        if (n.kind == KExportDeclaration && n.child_count &&
            (node(c, child(c, i, n.child_count - 1)).kind == KStringLiteral ||
             (module->state == V2_CHECKING && n.child_count == 1)) && !link_module(c, i))
          return decline(c, i, "unresolved forwarded export");
      }
      c->forwarding = false;
      *graph = c->graph;
      changed |= before != module->entries;
    }
    if (!changed)
      break;
  }
  return true;
}

/* Modules containing only type declarations and enums can supply base
   interfaces before the classes and derived interfaces in the same cycle. */
static bool type_module(Checker *c) {
  uint32_t root = c->ast->root;
  for (uint32_t k = 0; k < node(c, root).child_count; k++) {
    switch (node(c, child(c, root, k)).kind) {
    case KImportDeclaration: case KInterfaceDeclaration: case KTypeAliasDeclaration:
    case KEnumDeclaration: case KEndOfFile: break;
    case KModuleDeclaration:
      if (node(c, child(c, root, k)).child_count != 4)
        return false;
      break;
    case KClassDeclaration: {
      uint32_t decl = child(c, root, k);
      if (node(c, decl).child_count < 2 || node(c, child(c, decl, 0)).kind != KExportKeyword)
        return false;
      Binding *cls = find(c->types, text(c, child(c, decl, 1)));
      if (!cls || !cls->namespace_entries)
        return false;
      for (uint32_t j = 2; j < node(c, decl).child_count; j++)
        if (node(c, child(c, decl, j)).kind == KHeritageClause)
          return false;
      break;
    }
    default: return false;
    }
  }
  return true;
}

bool v2_check_component(V2Exports *modules, const size_t *indices, size_t count, TypeGraph *graph) {
  if (count > 1)
    for (size_t k = 0; k < count; k++) {
      Checker *owner = modules[indices[k]].checker;
      owner->graph = *graph;
      for (Binding *query = owner->function_queries; query; query = query->next) {
        Binding *type = find(owner->types, query->name);
        if (!publish(owner, query->name, query->type, type ? type->type : 0))
          return decline(owner, owner->ast->root, "conflicting function export");
      }
    }
  if (count > 1 && !forward_exports(modules, indices, count, graph))
    return false;
  /* A derived interface can force its base before the owner's declaration
     pass. Make imports visible in every owner before following heritage. */
  if (count > 1)
    for (size_t k = 0; k < count; k++) {
      Checker *owner = modules[indices[k]].checker;
      owner->graph = *graph;
      uint32_t root = owner->ast->root;
      for (uint32_t j = 0; j < node(owner, root).child_count; j++) {
        uint32_t i = child(owner, root, j);
        if (owner->checked[i] || node(owner, i).kind != KImportDeclaration)
          continue;
        uint32_t clause = child(owner, i, 0);
        bool ns = node(owner, clause).kind == KImportClause && node(owner, clause).child_count == 1 &&
            node(owner, child(owner, clause, 0)).kind == KNamespaceImport;
        if ((type_only(owner, i) || ns) && !link_module(owner, i))
          return decline(owner, i, "unsupported type import");
      }
      *graph = owner->graph;
    }
  bool tracing = count > 1 && getenv("PULSEC_C_V2_TRACE_DECLINE");
  bool failed = false;
  /* Complete the type-only component's headers, then its aliases. Publish
     them before loading namespaces into the value-bearing modules. */
  for (int phase = count > 1 ? 0 : 2; phase < 4; phase++) {
    if (phase >= 2 && count > 1 && !forward_exports(modules, indices, count, graph))
      return false;
    for (size_t k = 0; k < count; k++) {
      V2Exports *module = &modules[indices[k]];
      Checker *c = module->checker;
      if (module->state == V2_DECLARED || (phase < 2 && !type_module(c)))
        continue;
      if (!c->module->declaration || c->module->is_module) {
        c->graph = *graph;
        if (phase == 3) {
          uint32_t root = c->ast->root;
          for (uint32_t h = 0; h < node(c, root).child_count; h++) {
            uint32_t i = child(c, root, h);
            if (node(c, i).kind == KImportDeclaration && !c->checked[i] && !link_module(c, i))
              return decline(c, i, "unresolved signature import");
          }
        }
        bool declared = phase == 1 || phase == 3 || declarations(c, count > 1 && !c->module->declaration);
        if (declared && !phase && !c->module->declaration) {
          *graph = c->graph;
          continue;
        }
        if (declared && (phase != 3 || (count > 1 && !c->module->declaration)))
          declared = alias_bodies(c, phase == 2 && count > 1 && !c->module->declaration, phase == 3);
        if (declared && phase == 2 && count > 1 && !c->module->declaration) {
          uint32_t root = c->ast->root;
          for (uint32_t h = 0; h < node(c, root).child_count; h++) {
            uint32_t i = child(c, root, h);
            if (node(c, i).kind != KClassDeclaration || node(c, i).child_count < 2 ||
                node(c, child(c, i, 0)).kind != KExportKeyword || node(c, child(c, i, 1)).kind != KIdentifier)
              continue;
            const char *name = text(c, child(c, i, 1));
            Binding *cls = find(c->types, name);
            Binding *value = find(c->values, name);
            if (cls && value && !publish(c, name, value->type, cls->type))
              return decline(c, i, "conflicting class export");
          }
          *graph = c->graph;
          continue;
        }
        declared = declared && declare_values(c);
        bool ok = declared && v2_bind(c->ast, c->module->source, export_binding, c);
        *graph = c->graph;
        if (!ok) {
          decline(c, c->ast->root, declared ? "export binding failed" : "declaration pass failed");
          if (!tracing)
            return false;
          failed = true;
          continue;
        }
      }
      module->state = V2_DECLARED;
    }
    if (failed)
      return false;
  }
  if (count > 1 && !forward_exports(modules, indices, count, graph))
    return false;
  /* Infer exported function results before checking consumers in the cycle. */
  for (size_t k = 0; k < count; k++) {
    Checker *c = modules[indices[k]].checker;
    if (c->module->declaration && !c->module->is_module)
      continue;
    c->graph = *graph;
    if (!validate_pending(c, tracing)) {
      if (!tracing)
        return false;
      failed = true;
    }
    bool ok = bodies(c);
    *graph = c->graph;
    if (!ok) {
      decline(c, c->ast->root, "unsupported inferred function or import");
      if (!tracing)
        return false;
      failed = true;
    }
  }
  if (failed)
    return false;
  for (size_t k = 0; k < count; k++)
    if (!finish_module(&modules[indices[k]], graph)) {
      if (!tracing)
        return false;
      failed = true;
    }
  if (failed)
    return false;
  /* Initializers can add exports after a barrel in the same cycle has run. */
  return count < 2 || forward_exports(modules, indices, count, graph);
}

TypeId v2_check_module(Project *p, size_t index, V2Exports *modules, TypeGraph *graph,
                       const V2Ast *ast, const V2Snapshot *lib) {
  return v2_prepare_module(p, index, modules, graph, ast, lib) &&
         v2_check_component(modules, &index, 1, graph) ? TYPE_VOID : TYPE_POISON;
}
