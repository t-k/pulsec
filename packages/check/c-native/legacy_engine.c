#include "check.h"
#include "stmt-check.h"
#include "type-ir.h"
#include "type-ops.h"
#include "type-flow.h"
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>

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
  TEXT_ENCODER, TEXT_DECODER, ABORT_CONTROLLER, ABORT_SIGNAL, CRYPTO, SUBTLE, CRYPTO_KEY, HEADERS, RESPONSE, REQUEST,
  READ_CONTROLLER, TRANSFORM_CONTROLLER, BUFFER_TYPE, DATA_VIEW,
  PARAM, FALSE_TYPE,
  DOM_DOCUMENT, DOM_ELEMENT, DOM_FRAGMENT, DOM_EVENT, DOM_SHEET, EVENT_SOURCE,
  READ_STREAM, WRITE_STREAM, STREAM_READER, STREAM_WRITER, WEB_CACHE, CACHE_STORAGE,
  TRUE_TYPE, FIRST_LOCAL
};
/* Scratch allocates IR in a zeroed heap chunk. Keep stable addresses for
   element slices passed to the core and reserve disjoint nominal ID ranges. */
enum { LIMIT = 32768, PROMISE = 100, MAP, SET, CLASS_UNION, MATCH, CAPTURES, PROJECTION, OBJECT_CTOR, FUNCTION_VALUE, DESCRIPTOR, ACCESSOR, OPAQUE, OPEN_OBJECT, ITERATOR, KEY_TYPE, ASYNC_ITERABLE, ASYNC_ITERATOR, WEB_URL, SEARCH_PARAMS, FORM_DATA, DISPOSABLE, ASYNC_DISPOSABLE, PROMISE_LIKE, LOCAL_STORAGE_CTOR, LOCAL_STORAGE, CALLBACK_RESULT, RESOURCE_FACTORY, FUNCTION_CTOR, PROMISE_RESULT,
       INDEX_CALLBACK, OPEN_METHOD, OPEN_REST, DECL_ONLY, ROW_PARAM, FIELD_PARAM, REST_PARAM, GUARDED_CALL, ARRAY_LIKE, ITERABLE, ERROR_INSTANCE,
       ITERATOR_TYPE, ASYNC_ITERATOR_TYPE, ITERABLE_ITERATOR_TYPE, ASYNC_ITERABLE_ITERATOR_TYPE,
       GENERATOR_TYPE, ASYNC_GENERATOR_TYPE, ASYNC_ITERABLE_TYPE, ITERATOR_OBJECT, DOM_PARSER, BUFFER_BYTES, DOM_FILE, BLOB, WEAK_MAP, WEAK_SET, WEAK_MAP_ANY, WEAK_SET_ANY, WEAK_KEY, GLOBAL_OBJECT, DOM_EXCEPTION_CTOR, ERROR_CTOR, INTL_LOCALE, INTL_SEGMENTER, INTL_SEGMENTS, OBJECT_PROTOTYPE, READONLY_MAP, READONLY_SET, CSS_STYLE, DOM_SVG, DOM_INPUT, DOM_DIV, DOM_HTML, DOM_BASE_ELEMENT, DOM_TARGET,
       DOM_EVENT_TYPE, DOM_EVENT_REST = DOM_EVENT_TYPE + 32, TYPED_ARRAY_BASE = DOM_EVENT_REST + 32 };
typedef struct LegacyIR {
  uint8_t kinds[LIMIT], flags[LIMIT], prop_flags[LIMIT];
  uint64_t masks[LIMIT];
  uint32_t a[LIMIT], b[LIMIT], elements[LIMIT], keys[LIMIT], props[LIMIT];
  const char *names[LIMIT], *key_names[LIMIT];
  uint32_t count, ne, np;
  struct ProtocolArgs *protocol[LIMIT];
  Type error_options, constructor_signature[LIMIT], weak_key[LIMIT], weak_value[LIMIT];
  Type css_mapping[LIMIT], indexed_fields[LIMIT], constructor_arg[LIMIT], array_input[LIMIT], mapped_from[LIMIT];
  Type constraint[LIMIT], prefix[LIMIT], suffix[LIMIT], overload[LIMIT], narrowed[LIMIT];
  bool assertion[LIMIT], const_object[LIMIT], deferred[LIMIT], indexed_slot[LIMIT];
  Token *generic[LIMIT], *receiver_target[LIMIT];
  Module *owner[LIMIT];
  struct FunctionSlots *slots[LIMIT];
  bool strings[LIMIT], literals[LIMIT], array_guard[LIMIT];
  bool space[LIMIT], constructor[LIMIT], prototype[LIMIT], rest[LIMIT];
  void *classes[LIMIT], *projections[LIMIT], *aliases[LIMIT], *omissions[LIMIT];
  uint8_t modifier[LIMIT], optional[LIMIT], promise_flags[LIMIT];
  struct NamespaceScope *namespaces;
  struct Instance *instances[1024], *interfaces[LIMIT], *pending[LIMIT];
  bool polymorphic[LIMIT], parameter_tuple[LIMIT];
  struct PrivateField *private_fields[LIMIT];
  struct PendingBound *bounds;
  struct IndexMemo *indices[256], *flat_arrays[256];
  struct Mapping *mappings[256], *open_records[LIMIT];
  Type conditional_arms[LIMIT];
  bool mapped_array[LIMIT];
  Type projected_bound[LIMIT], template_strings, variadic_items[LIMIT];
  bool incomplete[LIMIT];
  struct FactoryBound *factory_bounds;
  bool enum_object[LIMIT];
  Token *enum_decl[LIMIT];
  const char *enum_value[LIMIT];
  Type promise_contract[LIMIT];
  Type enum_base[LIMIT], enum_owner[LIMIT], static_fields[LIMIT];
  Type base_record[LIMIT], event_fields[LIMIT];
  bool omitted_event[LIMIT];
  struct SourceEntry *sources[256];
  struct ValueEntry *values[TYPE_BUCKETS];
  struct Forward *forwards[TYPE_BUCKETS];
  unsigned visits, visit_limit;
} IR;

static const struct {
  uint8_t kinds[FIRST_LOCAL];
  uint64_t masks[FIRST_LOCAL];
  uint32_t b[FIRST_LOCAL];
  const char *names[FIRST_LOCAL];
} library = {
    .kinds = {0, PULSEC_TK_PRIM, PULSEC_TK_PRIM, PULSEC_TK_PRIM, PULSEC_TK_PRIM, PULSEC_TK_PRIM, PULSEC_TK_PRIM,
              PULSEC_TK_PRIM, PULSEC_TK_PRIM, PULSEC_TK_PRIM, PULSEC_TK_UNKNOWN, PULSEC_TK_ANY, PULSEC_TK_NEVER,
              [PARAM] = PULSEC_TK_TYPE_PARAM, [FALSE_TYPE] = PULSEC_TK_PRIM, [TRUE_TYPE] = PULSEC_TK_PRIM},
    .masks = {0, 1, 2, 4, 8, 16, 32, 64, 128, 256, [FALSE_TYPE] = 8, [TRUE_TYPE] = 8},
    .b = {[PARAM] = PULSEC_INVALID_ID},
    .names = {"", "void", "undefined", "null", "boolean", "number", "string", "symbol", "bigint", "object", "unknown",
              "any", "never", "Date", "RegExp", "Uint8Array",
              "TextEncoder", "TextDecoder", "AbortController", "AbortSignal", "Crypto", "SubtleCrypto", "CryptoKey", "Headers", "Response", "Request",
              "ReadableStreamDefaultController", "TransformStreamDefaultController", "ArrayBuffer", "DataView", "<parameter>", "false",
              "Document", "Element", "DocumentFragment", "Event", "CSSStyleSheet", "EventSource",
              "ReadableStream", "WritableStream", "ReadableStreamDefaultReader", "WritableStreamDefaultWriter",
              "Cache", "CacheStorage", "true"}};

typedef struct Binding Binding;
struct Binding {
  const char *name;
  Type type, bound, truthy;
  bool type_param, alias, mutable, declared, refinement, read, fixed_key, free_parameter, open_table, loop_key;
  Binding *tracked;
  Binding *next, *variable, *type_env;
  Module *module;
  Token *type_name, *declaration, *import_keyword, *literal, *open_params, *payload, *alias_end;
  bool namespace_import, binary_import, local_class, type_only_value, optional_number;
  /* 型注釈を持つ宣言。推論した型は欠けることがあるので指摘の根拠にしない。 */
  bool annotated, overloaded;
  struct Field *methods;
};
typedef struct Refinement Refinement;
struct Refinement {
  Binding *base;
  const char *field;
  Type type;
  Refinement *next;
};
typedef struct Expansion Expansion;
struct Expansion {
  Token *decl;
  Expansion *parent;
};
typedef struct Context Context;
struct Context {
  const Context *parent;
  Expansion *expanding;
  struct Captures *captures;
  struct Instance *receiver, *application;
  const Project *project;
  Module *m, *origin;
  Arena *scratch;
  IR *ir;
  Binding *env, *scope, *globals;
  Binding **usage;
  Token *block, *stream_object, *method_object, *function_body;
  bool opaque_names, in_object;
  Token *callee, *call_args, *contextual_member;
  Type call_context;
  bool catch_scope;
  Type controller;
  Type self, super_type, callback, method_self;
  Token *arrow_site, *key_template;
  Binding *key_left, *key_right;
  Type guarded_key;
  Type arrow_type, return_hint;
  Refinement *refinements, *collections;
  Token *fresh_read;
  Type fresh_value;
  Type result, *inferred, pending_overload;
  bool *failed_return, *saw_return;
  Token *function_name;
  bool has_arguments, in_function, async, loop, generator, derived, in_switch;
  unsigned depth, guard;
  unsigned projections;
  Token *return_call, *context_object;
};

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
static bool trace_decline_enabled(void) {
  static int enabled = -1;
  if (enabled < 0)
    enabled = getenv("PULSEC_C_TRACE_DECLINE") != NULL;
  return enabled != 0;
}
static Type decline_at(Context *c, const char *file, int line) {
  if (!c->m->unsupported && trace_decline_enabled())
    fprintf(stderr, "DECLINE %s <- %s:%d\n", c->m->path, file, line);
  c->m->unsupported = true;
  return BAD;
}
#define decline(c) decline_at((c), __FILE__, __LINE__)
#define unmodeled(c) ((c)->project->lint ? BAD : decline_at((c), __FILE__, __LINE__))
static void diagnostic(Context *c, Token *at, int code, const char *rule, const char *message) {
  Report **tail = &c->m->reports;
  while (*tail && (*tail)->at->start < at->start)
    tail = &(*tail)->next;
  /* lintの指摘はcodeが共通なので、ルール名が違えば同じトークンでも残す。 */
  if (!rule && *tail && (*tail)->at == at && (*tail)->code == code)
    return;
  for (Report *same = *tail; rule && same && same->at == at; same = same->next)
    if (same->rule && eq(same->rule, rule))
      return;
  Report *r = NEW(&c->m->arena, Report);
  *r = (Report){at, code, rule, message, *tail};
  *tail = r;
}
static Binding *lookup(const Context *c, const char *name, bool alias) {
  for (Binding *b = c->env; b; b = b->next)
    if (b->alias == alias && eq(b->name, name))
      return b;
  return NULL;
}
static Binding *bind(Context *c, Token *name, Type type, bool alias, bool mutable) {
  if (!name || name->kind != WORD) {
    /* 束縛できない分割パターンの名前は、外側の名前に解決されてしまう。 */
    c->opaque_names = true;
    unmodeled(c);
    return NULL;
  }
  for (Binding *it = c->env; it && it != c->scope; it = it->next)
    if (it->alias == alias && eq(it->name, name->text))
      unmodeled(c);
  Binding *b = NEW(c->scratch, Binding);
  *b = (Binding){.name = name->text, .type = type, .alias = alias, .mutable = mutable, .next = c->env};
  b->variable = b;
  c->env = b;
  return b;
}
/* Only declarations enter this list. Assignment targets, refinements and
   references resolved while inspecting another module are not reads. */
static void track_usage(Context *c, Binding *b, Token *name, bool parameter) {
  if (!b || !c->usage || c->origin != c->m)
    return;
  if (parameter ? (!c->project->unused_parameters || name->text[0] == '_') :
      (!c->project->unused_locals || (!c->m->is_module && c->depth == 1)))
    return;
  if (b->declaration) {
    decline(c);
    return;
  }
  b->declaration = name;
  b->tracked = *c->usage;
  *c->usage = b;
}

static void track_parameters(Context *inner, Token *params) {
  if (!inner->usage || !inner->project->unused_parameters)
    return;
  for (Token *arg = params->child; more(arg, NULL); arg = type_delimiter(arg, NULL, ",")->next) {
    Token *name = is(arg, "...") ? arg->next : arg;
    Binding *b = lookup(inner, name->text, false);
    if (!b || b->declaration || name->kind != WORD || is(name, "this"))
      decline(inner);
    else
      track_usage(inner, b, name, true);
  }
}

static bool ir_has_type_room(uint32_t count)
  _ensures(return == (count < LIMIT))
{
  return count < LIMIT;
}

static bool ir_has_element_room(uint32_t ne, uint32_t needed)
  _ensures(return == (ne <= LIMIT && needed <= LIMIT - ne))
{
  return ne <= LIMIT && needed <= LIMIT - ne;
}

static bool ir_has_prop_room(uint32_t np, uint32_t needed)
  _ensures(return == (np <= LIMIT && needed <= LIMIT - np))
{
  return np <= LIMIT && needed <= LIMIT - np;
}

static bool is_unique_symbol_nominal(uint8_t kind, uint32_t nominal_id)
  _ensures(return == (kind == PULSEC_TK_NOMINAL && nominal_id >= LIMIT))
{
  return kind == PULSEC_TK_NOMINAL && nominal_id >= LIMIT;
}

static bool is_string_literal_mask(uint8_t kind, uint64_t mask)
  _ensures(return == (kind == PULSEC_TK_LITERAL && mask == 32ULL))
{
  return kind == PULSEC_TK_LITERAL && mask == 32ULL;
}

static Type make(Context *c, uint8_t kind, const char *name, uint32_t a, uint32_t b, uint64_t mask) {
  IR *ir = c->ir;
  if (!ir_has_type_room(ir->count))
    return decline(c);
  Type id = ir->count++;
  ir->kinds[id] = kind;
  ir->a[id] = a;
  ir->b[id] = b;
  ir->masks[id] = mask;
  ir->names[id] = name;
  if (is_string_literal_mask(kind, mask))
    ir->strings[id] = ir->literals[id] = true;
  if (kind == PULSEC_TK_UNION) {
    Type left = ir->elements[a], right = ir->elements[a + 1];
    ir->strings[id] = ir->strings[left] && ir->strings[right];
    ir->literals[id] = ir->literals[left] && ir->literals[right];
  }
  return id;
}
static Type container(Context *c, unsigned symbol, Type inner) {
  if (!inner)
    return BAD;
  if (!symbol)
    return make(c, PULSEC_TK_ARRAY, "Array", inner, 0, 0);
  return make(c, PULSEC_TK_NOMINAL,
              symbol == PROMISE_LIKE ? "PromiseLike"
              : symbol == PROMISE ? "Promise"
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
  if (!ir_has_element_room(ir->ne, 2u))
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
  if (count >= LIMIT || !ir_has_element_room(ir->ne, count + 1u))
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
/* Indexed records pair their named fields with a single dictionary. */
static Type dictionary_item(IR *ir, Type indexed) {
  Type dictionary = ir->elements[ir->a[indexed] + 1];
  return ir->props[ir->a[dictionary]];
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
/* Children precede parents in the append-only IR. Cache both the
   thenable bit and the array-of-thenables bit for shared union DAGs. */
enum { COMPUTED = 1, THENABLE = 2, COLLECTION = 4, UNKNOWN_THEN = 8, UNKNOWN_ITEMS = 16, INCOMPLETE = UNKNOWN_THEN | UNKNOWN_ITEMS };

static bool is_nullish_type(Type id)
  _ensures(return == (id == NULL_TYPE || id == UNDEFINED))
{
  return id == NULL_TYPE || id == UNDEFINED;
}

static bool maybe_callable_param(IR *ir, Type id, unsigned depth) {
  if (!id || depth > 16)
    return false;
  if (returns(ir, id))
    return true;
  if (ir->kinds[id] != PULSEC_TK_UNION || !ir->b[id])
    return false;
  bool found = false;
  for (unsigned i = 0; i < ir->b[id]; i++) {
    Type arm = ir->elements[ir->a[id] + i];
    if (is_nullish_type(arm))
      continue;
    if (!maybe_callable_param(ir, arm, depth + 1))
      return false;
    found = true;
  }
  return found;
}

static bool all_callable_handler(IR *ir, Type id, unsigned depth) {
  if (!id || depth > 16)
    return false;
  if (returns(ir, id))
    return true;
  if (ir->kinds[id] != PULSEC_TK_UNION || !ir->b[id])
    return false;
  for (unsigned i = 0; i < ir->b[id]; i++)
    if (!all_callable_handler(ir, ir->elements[ir->a[id] + i], depth + 1))
      return false;
  return true;
}

static unsigned nominal_promise_flags(uint32_t nominal_id)
  _ensures((nominal_id == PROMISE || nominal_id == PROMISE_LIKE) ==> return == (COMPUTED | THENABLE))
  _ensures((nominal_id == OPAQUE || nominal_id == PROJECTION) ==> return == (COMPUTED | INCOMPLETE))
  _ensures((nominal_id != PROMISE && nominal_id != PROMISE_LIKE && nominal_id != OPAQUE && nominal_id != PROJECTION) ==> return == COMPUTED)
{
  if (nominal_id == PROMISE || nominal_id == PROMISE_LIKE)
    return COMPUTED | THENABLE;
  if (nominal_id == OPAQUE || nominal_id == PROJECTION)
    return COMPUTED | INCOMPLETE;
  return COMPUTED;
}

/* 型を見るlintルールの判定表。maskは型の構成要素の種類の和。
   判断できない要素(any・unknown・型パラメータなど)はARM_UNSUREに入れる。 */
enum { ARM_PRIMITIVE = 1, ARM_NULLISH = 2, ARM_THENABLE = 4, ARM_PLAIN = 8, ARM_UNSURE = 16 };
enum { SITE_DECLINE, SITE_CLEAN, SITE_REPORT };

/* narrowableは、対象が識別子で、フロー解析により型が絞られ得ることを表す。
   絞り込みで結果が変わり得る型はSITE_DECLINEにしてTSの実装へ戻す。 */
static unsigned await_verdict(unsigned mask, bool narrowable)
  _ensures(mask == 0u || mask >= 16u ==> return == 0u)
  _ensures(mask > 0u && mask < 16u && (mask & 4u) != 0u ==> return == ((narrowable && mask != 4u) ? 0u : 1u))
  _ensures(mask > 0u && mask < 16u && (mask & 4u) == 0u ==> return == ((narrowable && (mask & 8u) != 0u) ? 0u : 2u))
{
  if (mask == 0u || mask >= 16u)
    return 0u;
  if ((mask & 4u) != 0u)
    return (narrowable && mask != 4u) ? 0u : 1u;
  return (narrowable && (mask & 8u) != 0u) ? 0u : 2u;
}

/* strictNullChecksがないとnullishがunionから落ちるので、混在型を判定しない。 */
static unsigned condition_verdict(unsigned mask, bool narrowable, bool loose_null)
  _ensures(mask == 0u || mask >= 16u ==> return == 0u)
  _ensures(mask == 4u ==> return == 2u)
  _ensures(mask > 0u && mask < 16u && (mask & 4u) == 0u ==> return == ((narrowable && (mask & 8u) != 0u) ? 0u : 1u))
  _ensures(mask > 4u && mask < 16u && (mask & 4u) != 0u ==> return == ((narrowable || loose_null) ? 0u : 1u))
{
  if (mask == 0u || mask >= 16u)
    return 0u;
  if (mask == 4u)
    return 2u;
  if ((mask & 4u) == 0u)
    return (narrowable && (mask & 8u) != 0u) ? 0u : 1u;
  return (narrowable || loose_null) ? 0u : 1u;
}

/* void戻り値が期待される関数位置に、戻り値マスクactual_ret_maskの関数を渡したときの判定。 */
static unsigned void_return_verdict(bool expected_void, unsigned actual_ret_mask)
  _ensures(!expected_void ==> return == 1u)
  _ensures(expected_void && (actual_ret_mask == 0u || actual_ret_mask >= 16u) ==> return == 0u)
  _ensures(expected_void && actual_ret_mask > 0u && actual_ret_mask < 16u && (actual_ret_mask & 4u) != 0u ==> return == 2u)
  _ensures(expected_void && actual_ret_mask > 0u && actual_ret_mask < 16u && (actual_ret_mask & 4u) == 0u ==> return == 1u)
{
  if (!expected_void)
    return 1u;
  if (actual_ret_mask == 0u || actual_ret_mask >= 16u)
    return 0u;
  return (actual_ret_mask & 4u) != 0u ? 2u : 1u;
}

/* switch網羅性の判定表。narrowableな識別子で欠落がある場合は事前絞り込みの可能性があるためdeclineする。 */
static unsigned switch_exhaustiveness_verdict(uint32_t expected_mask, uint32_t matched_mask,
                                              bool has_default, bool incomplete, bool narrowable)
  _ensures(has_default ==> return == 1u)
  _ensures(!has_default && (incomplete || expected_mask == 0u) ==> return == 0u)
  _ensures(!has_default && !incomplete && expected_mask != 0u &&
           (expected_mask & ~matched_mask) == 0u ==> return == 1u)
  _ensures(!has_default && !incomplete && expected_mask != 0u &&
           (expected_mask & ~matched_mask) != 0u ==> return == (narrowable ? 0u : 2u))
{
  if (has_default)
    return 1u;
  if (incomplete || expected_mask == 0u)
    return 0u;
  if ((expected_mask & ~matched_mask) == 0u)
    return 1u;
  return narrowable ? 0u : 2u;
}

/* 条件式の真偽値/nullish不要判定。
   mask: TRUTH_FALSY=1, TRUTH_TRUTHY=2, TRUTH_NULLISH=4, TRUTH_UNSURE=8 */
enum { TRUTH_FALSY = 1, TRUTH_TRUTHY = 2, TRUTH_NULLISH = 4, TRUTH_UNSURE = 8 };
static unsigned unnecessary_condition_verdict(unsigned mask, bool is_nullish_op,
                                              bool narrowable, bool loose_null)
  _ensures(loose_null ==> return == 1u)
  _ensures(!loose_null && (mask == 0u || mask >= 8u) ==> return == 0u)
  _ensures(!loose_null && mask > 0u && mask < 8u && is_nullish_op &&
           (mask & 4u) != 0u && (mask & 3u) != 0u ==> return == (narrowable ? 0u : 1u))
  _ensures(!loose_null && mask > 0u && mask < 8u && is_nullish_op &&
           ((mask & 4u) == 0u || (mask & 3u) == 0u) ==> return == 2u)
  _ensures(!loose_null && mask > 0u && mask < 8u && !is_nullish_op &&
           (mask & 2u) != 0u && (mask & 5u) != 0u ==> return == (narrowable ? 0u : 1u))
  _ensures(!loose_null && mask > 0u && mask < 8u && !is_nullish_op &&
           ((mask & 2u) == 0u || (mask & 5u) == 0u) ==> return == 2u)
{
  if (loose_null)
    return 1u;
  if (mask == 0u || mask >= 8u)
    return 0u;
  if (is_nullish_op) {
    if ((mask & 4u) != 0u && (mask & 3u) != 0u)
      return narrowable ? 0u : 1u;
    return 2u;
  }
  if ((mask & 2u) != 0u && (mask & 5u) != 0u)
    return narrowable ? 0u : 1u;
  return 2u;
}

static unsigned merge_collection_promise_flags(unsigned base_flags, unsigned child_flags)
  _ensures(return == (base_flags | ((child_flags & 8u) != 0u ? 16u : 0u) |
                      ((child_flags & 2u) != 0u ? 4u : 0u)))
{
  return base_flags | ((child_flags & 8u) != 0u ? 16u : 0u) |
         ((child_flags & 2u) != 0u ? 4u : 0u);
}

static unsigned promise_flags(IR *ir, Type id, unsigned depth) {
  if (ir->incomplete[id])
    return INCOMPLETE;
  if (ir->promise_flags[id])
    return ir->promise_flags[id];
  if (depth > 64)
    return INCOMPLETE;
  unsigned flags = COMPUTED;
  switch (ir->kinds[id]) {
  case PULSEC_TK_NOMINAL:
    flags = nominal_promise_flags(ir->a[id]);
    break;
  case PULSEC_TK_RECORD: {
    Type method = property(ir, id, "then");
    if (returns(ir, method) && ir->b[method] && maybe_callable_param(ir, ir->elements[ir->a[method]], 0)) {
      flags |= THENABLE;
      for (unsigned i = ir->a[id]; i < ir->a[id] + ir->b[id]; i++)
        if (eq(ir->key_names[i], "then") && (ir->prop_flags[i] & PULSEC_FLAG_OPTIONAL))
          flags = COMPUTED | INCOMPLETE;
    }
    break;
  }
  case PULSEC_TK_ARRAY:
  case PULSEC_TK_TUPLE:
  case PULSEC_TK_UNION:
  case PULSEC_TK_INTERSECTION: {
    bool array = ir->kinds[id] == PULSEC_TK_ARRAY;
    for (unsigned i = 0; i < (array ? 1 : ir->b[id]); i++) {
      Type item = array ? ir->a[id] : ir->elements[ir->a[id] + i];
      unsigned child = promise_flags(ir, item, depth + 1);
      if (array || ir->kinds[id] == PULSEC_TK_TUPLE) {
        /* Only immediate thenables make an array a floating collection. */
        flags = merge_collection_promise_flags(flags, child);
      } else
        flags |= child;
    }
    break;
  }
  }
  ir->promise_flags[id] = (uint8_t)flags;
  return flags;
}

static bool thenable(IR *ir, Type id, unsigned depth) {
  return (promise_flags(ir, id, depth) & THENABLE) != 0;
}
static Type without_undefined(IR *, Type);

static bool assignable(IR *ir, Type from, Type to) _requires(from < LIMIT && to < LIMIT) {
  /* ErrorOptions is a weak type. The structural relation alone accepts
     an unrelated variable when every destination property is optional. */
  if (ir->error_options && without_undefined(ir, to) == ir->error_options) {
    Type value = without_undefined(ir, from);
    if (value != UNDEFINED && value != NEVER && (ir->kinds[value] != PULSEC_TK_RECORD ||
        (ir->b[value] && !property(ir, value, "cause"))))
      return false;
  }
  if (ir->promise_contract[from] && ir->kinds[to] == PULSEC_TK_NOMINAL && ir->a[to] == PROMISE_LIKE)
    return assignable(ir, ir->promise_contract[from], (Type)ir->masks[to]);
  if (to && ir->enum_base[from] && (to == ir->enum_base[from] || to == ir->enum_owner[from]))
    from = to;
  /* The structural bridge is one-way. Delegate the payload comparison
     to the same subtype checker as a direct primitive assignment. */
  if (ir->kinds[to] == PULSEC_TK_NOMINAL && ir->a[to] == PROMISE_LIKE &&
      ir->kinds[from] == PULSEC_TK_NOMINAL && ir->a[from] == PROMISE)
    return assignable(ir, (Type)ir->masks[from], (Type)ir->masks[to]);
  if (ir->kinds[from] == PULSEC_TK_NOMINAL && ir->a[from] == DOM_SVG &&
      ir->kinds[to] == PULSEC_TK_NOMINAL && (ir->a[to] == DOM_BASE_ELEMENT || ir->a[to] == DOM_TARGET))
    return true;
  if (ir->kinds[from] == PULSEC_TK_NOMINAL && ir->kinds[to] == PULSEC_TK_NOMINAL &&
      ir->a[from] >= DOM_INPUT && ir->a[from] <= DOM_TARGET &&
      ir->a[to] >= DOM_HTML && ir->a[to] <= DOM_TARGET)
    return ir->a[from] <= ir->a[to];
  if (ir->narrowed[to] && ir->narrowed[from] != ir->narrowed[to])
    return false;
  if (ir->variadic_items[from] && ir->kinds[to] == PULSEC_TK_ARRAY) {
    if ((ir->flags[from] & PULSEC_FLAG_READONLY) && !(ir->flags[to] & PULSEC_FLAG_READONLY))
      return false;
    from = ir->variadic_items[from];
  }
  if (ir->rest[from] && ir->kinds[from] == PULSEC_TK_TUPLE) {
    if (ir->kinds[to] == PULSEC_TK_UNION) {
      Type a = ir->elements[ir->a[to]], b = ir->elements[ir->a[to] + 1];
      if (a == UNDEFINED || b == UNDEFINED)
        to = a == UNDEFINED ? b : a;
    }
    bool array = ir->kinds[to] == PULSEC_TK_ARRAY;
    if (!array && (ir->kinds[to] != PULSEC_TK_TUPLE || !ir->rest[to] || ir->b[from] != ir->b[to]))
      return false;
    if (((ir->flags[from] & PULSEC_FLAG_READONLY) && !(ir->flags[to] & PULSEC_FLAG_READONLY)) ||
        ++ir->visits > ir->visit_limit)
      return false;
    for (unsigned i = 0; i < ir->b[from]; i++) {
      Type item = ir->elements[ir->a[from] + i];
      Type expected = array ? ir->a[to] : ir->elements[ir->a[to] + i];
      if (ir->rest[item] || !assignable(ir, item, expected))
        return false;
    }
    return true;
  }
  if ((ir->rest[from] || ir->rest[to]) && from != to)
    return false;
  if (ir->suffix[from] && ++ir->visits > ir->visit_limit)
    return false;
  if (ir->suffix[from] && ir->kinds[to] == PULSEC_TK_UNION)
    return assignable(ir, from, ir->elements[ir->a[to]]) || assignable(ir, from, ir->elements[ir->a[to] + 1]);
  if (ir->suffix[from] && ir->suffix[to])
    return ir->prefix[from] == ir->prefix[to] && ir->space[from] == ir->space[to] && assignable(ir, ir->suffix[from], ir->suffix[to]);
  uint8_t op = PULSEC_OP_CHECK_SUBTYPE;
  uint32_t allow_never = 1, n = ir->count;
  return from && to &&
         pulsec_check_stmts(ir->kinds, n, ir->flags, n, ir->masks, n, ir->a, n, ir->b, n, ir->elements, ir->ne,
                            ir->keys, ir->np, ir->props, ir->np, ir->prop_flags, ir->np, &op, 1, &from, 1, &to, 1,
                            &allow_never, 1, NULL, 0, NULL, 0, NULL, 0, NULL, 0, n, ir->ne, ir->np, 1, 0, 128);
}
static bool known_fields(IR *ir, Type from, Type to) {
  if (ir->kinds[from] != PULSEC_TK_RECORD || ir->kinds[to] != PULSEC_TK_RECORD ||
      (ir->b[to] && ir->keys[ir->a[to]] == PULSEC_KEY_INDEX_STRING))
    return true;
  for (unsigned i = ir->a[from]; i < ir->a[from] + ir->b[from]; i++)
    if (!property(ir, to, ir->key_names[i]))
      return false;
  return true;
}

static bool argument_fits(IR *ir, Token *arg, Type value, Type expected) {
  while (is(arg, "("))
    arg = arg->child;
  return (!is(arg, "{") || known_fields(ir, value, without_undefined(ir, expected))) &&
         assignable(ir, value, expected);
}

/* Without exactOptionalPropertyTypes, a present optional property may
   contain undefined. Recheck the entire return against a temporary type
   so required fields and every other union arm still use the core. */
static bool optional_return(Context *c, Type from, Type to) {
  IR *ir = c->ir;
  if (ir->kinds[from] != PULSEC_TK_RECORD || ir->kinds[to] != PULSEC_TK_RECORD ||
      !ir_has_prop_room(ir->np, ir->b[to]) || ir->incomplete[from] || ir->incomplete[to])
    return false;
  unsigned first = ir->a[to], end = first + ir->b[to], start = ir->np;
  unsigned i = first;
  while (i < end && !(ir->prop_flags[i] & PULSEC_FLAG_OPTIONAL))
    i++;
  if (i == end)
    return false;
  for (i = first; i < end; i++) {
    unsigned j = ir->np++;
    ir->keys[j] = ir->keys[i];
    ir->key_names[j] = ir->key_names[i];
    ir->prop_flags[j] = ir->prop_flags[i];
    ir->props[j] = ir->prop_flags[i] & PULSEC_FLAG_OPTIONAL ? pair(c, ir->props[i], UNDEFINED, false) : ir->props[i];
    if (!ir->props[j])
      return false;
  }
  Type target = make(c, PULSEC_TK_RECORD, ir->names[to], start, ir->b[to], 0);
  return target && assignable(ir, from, target);
}

static void check(Context *c, Token *at, Type from, Type to) {
  if (c->project->lint)
    return;
  if (!from || !to || c->ir->const_object[to]) {
    decline(c);
    return;
  }
  IR *ir = c->ir;
  if (!known_fields(ir, from, to)) {
    decline(c);
    return;
  }
  if (assignable(ir, from, to) || (is(at, "return") && optional_return(c, from, to)))
    return;
  /* A contextually typed method reports a signature mismatch at the
     property with related information, not a primitive return error. */
  bool members = ir->enum_owner[from] && ir->enum_owner[from] == ir->enum_owner[to];
  if ((c->self && !ir->pending[c->self] && is(at, "return")) || (!members && (from > UNKNOWN || to > OBJECT))) {
    decline(c);
    return;
  }
  diagnostic(c, at, 2322, NULL,
             format(&c->m->arena, "Type '%s' is not assignable to type '%s'.", c->ir->names[from], c->ir->names[to]));
}

static Type exported(Context *, Module *, Token *, bool);
static Type annotation(Context *, Token *, Token *);
static Type literal_type(Context *, Token *, const char *);
static Type expression(Context *, Token *, Token *);
static bool statements(Context *, Token *, Token *);
static Type function(Context *, Token *, Token *, Token *, bool, bool);
static Type tuple_slot(Context *, Type, unsigned, unsigned);
static Type projected_member(Context *, Type, Token *, unsigned);
static bool parameters(Context *, Token *, Type *, unsigned *, unsigned *);
static Module *type_owner(Module *, Token *);
#include "lint.h"

typedef struct Field Field;
struct Field {
  const char *key;
  Type value;
  uint8_t flags;
  Field *next;
};
static Type fields_record(Context *c, Field *fields, const char *name) {
  IR *ir = c->ir;
  unsigned start = ir->np;
  for (Field *f = fields; f; f = f->next) {
    if (!ir_has_prop_room(ir->np, 1))
      return decline(c);
    unsigned i = ir->np++;
    ir->key_names[i] = f->key;
    ir->keys[i] = i + 1;
    ir->props[i] = f->value;
    ir->prop_flags[i] = f->flags;
    for (unsigned j = 0; j < i; j++)
      if (eq(f->key, ir->key_names[j])) {
        ir->keys[i] = ir->keys[j];
        break;
      }
  }
  return make(c, PULSEC_TK_RECORD, name, start, ir->np - start, 0);
}

#include "symtab.h"
#include "members.h"

/* A closure can refer back to its containing const. Publish only methods
   whose result follows from the arrow syntax alone during initialization. */
static Type recursive_methods(Context *c, Token *object) {
  Field *fields = NULL;
  for (Token *key = object->child; more(key, NULL); key = find(key, NULL, ",")->next) {
    if (key->kind != WORD || !is(key->next, ":") || is(key, "then") || is(key, "__proto__"))
      return BAD;
    for (Field *f = fields; f; f = f->next)
      if (eq(f->key, key->text))
        return BAD;
    Token *value = key->next->next;
    bool async = is(value, "async");
    Token *args = async ? value->next : value;
    Token *body = args->next->next;
    Type method = BAD;
    if (is(args, "(") && is(args->next, "=>") && is(body, "{") &&
        (!more(body->next, NULL) || is(body->next, ",")) && (async || bare_returns(body->child)))
      method = callable(c, async ? container(c, PROMISE, UNKNOWN) : VOID, NULL, 0);
    if (!method)
      method = make(c, PULSEC_TK_NOMINAL, "unresolved field", OPAQUE, PULSEC_INVALID_ID, 0);
    if (!method)
      return BAD;
    Field *f = NEW(c->scratch, Field);
    *f = (Field){key->text, method, false, fields};
    fields = f;
  }
  return fields_record(c, fields, "recursive object");
}

static Type callable_interface(Context *, Token *);
static Type generic_signature(Context *, Token *, Token *, bool, bool);
static Type class_instance(Context *, Token *, bool);
static Type class_members(Context *, Token *, bool, Type, Token *);
static Type mapped_record(Context *, Token *, Type, Type, unsigned);

static Token *after(Token *);
static Type uniform_mapping(Context *, Token *, Token *, Token *);
static Type selected_record(Context *, Token *, Type, Type, Type);

static Type string_dictionary(Context *c, Type value) {
  IR *ir = c->ir;
  if (!value || !ir_has_prop_room(ir->np, 1))
    return unmodeled(c);
  unsigned i = ir->np++;
  ir->keys[i] = PULSEC_KEY_INDEX_STRING;
  ir->key_names[i] = "[string]";
  ir->props[i] = value;
  return make(c, PULSEC_TK_RECORD, "Record", i, 1, 0);
}

static Token *contextual_method(Context *, Token *, Type, bool);
static Type scalar_literal(Context *, Token *);
static Type factory_reference(Context *, Token *, bool);

static Type template_type(Context *, Token *, bool, Type);

static Type mutable_projection(Context *, Token *);

/* 述語の対象型を戻り値の識別子に含め、構造比較で通常のbooleanと区別する。呼び出し時だけbooleanに戻す。 */
enum { RECEIVER_RESULT = 2 * LIMIT };
static Type receiver_method(Context *c, Token *params, Token *result, Token *end, bool signature) {
  if (more(params->child, NULL))
    return decline(c);
  Context inner = *c;
  inner.guard++;
  Type target = annotation(&inner, result->next->next, end);
  if (!target)
    return decline(c);
  if (!signature) {
    Token *boolean = NEW(c->scratch, Token);
    *boolean = *result;
    boolean->text = "boolean";
    boolean->next = end;
    if (!function(c, params, boolean, end, false, false))
      return decline(c);
  }
  Type marker = make(c, PULSEC_TK_NOMINAL, "this is", RECEIVER_RESULT + target, PULSEC_INVALID_ID, 0);
  return callable(c, marker, NULL, 0);
}

static Type member_mapping(Context *, Token *);

static bool receiver_name(Context *, Token *);
static bool local_parameter(Context *, Token *);

/* Each fixed call signature has its own parameter scope. A following
   parameter list starts a new signature only at a member boundary. */
static Token *call_member_end(Token *result) {
  Token *prev = NULL;
  for (Token *t = result; more(t, NULL); prev = t, t = t->next) {
    if (is(t, ";") || is(t, ","))
      return t;
    if (prev && t->line > prev->line && is(t, "(") && is(t->next, ":") &&
        !is(prev, "|") && !is(prev, "&") && !is(prev, "=>") && !is(prev, "?") && !is(prev, ":"))
      return t;
    if (is(t, "<")) {
      t = type_delimiter(t->next, NULL, ">");
      if (!is(t, ">"))
        return t;
    }
  }
  return NULL;
}

static Type call_members(Context *c, Token *params) {
  IR *ir = c->ir;
  Type group = BAD, prior = BAD;
  unsigned count = 0;
  while (more(params, NULL)) {
    if (!is(params, "(") || !is(params->next, ":") || ++count > 32)
      return decline(c);
    Token *result = params->next->next, *stop = call_member_end(result);
    if (!more(result, stop))
      return decline(c);
    Type fn = function(c, params, result, stop, false, true);
    if (!fn || ir->rest[fn] || ir->narrowed[fn] || ir->assertion[fn])
      return decline(c);
    group = prior ? pair(c, group, fn, true) : fn;
    if (!group)
      return decline(c);
    ir->overload[fn] = prior;
    prior = fn;
    params = is(stop, ";") || is(stop, ",") ? stop->next : stop;
  }
  if (count < 2)
    return decline(c);
  ir->overload[group] = prior;
  return group;
}

static Type module_signature(Context *, Token *);

/* Invalid UTF-8 separates symbol identities from every source string. */
static const char *symbol_field(Context *c, Type id) {
  IR *ir = c->ir;
  if (!is_unique_symbol_nominal(ir->kinds[id], ir->a[id]) || !ir->receiver_target[id] ||
      !eq(ir->names[id], "unique symbol"))
    return NULL;
  return format(c->scratch, "\xffsymbol%u", id);
}

/* Alias expansion may run in a function whose bindings do not include
   the declaring module's imports. Resolve only an actual symbol key. */
static const char *computed_symbol(Context *c, Token *key, Binding *binding) {
  if (binding)
    return symbol_field(c, binding->type);
  if (c->application && !c->usage && c->depth < 48) {
    Token *source = key;
    Module *target = value_import(c->origin, &source);
    if (target) {
      Module *owner = check_source(c, target, &source, false);
      return owner ? symbol_field(c, exported(c, owner, source, false)) : NULL;
    }
  }
  return symbol_field(c, module_signature(c, key));
}

static bool well_known_key(Context *c, Token *key, const char *name) {
  return is(key, "Symbol") && is(key->next, ".") && is(key->next->next, name) &&
         !more(key->next->next->next, NULL) && !lookup(c, "Symbol", false) &&
         !lexical_declaration(c, key) && !type_owner(c->origin, key);
}

static bool iterator_key(Context *c, Token *key) {
  return well_known_key(c, key, "iterator");
}

static Type record(Context *c, Token *token, bool literal) {
  if (!literal && !c->project->lint) {
    Token *first = token->child;
    if (is(first, "[") && c->project->async_iteration && well_known_key(c, first->child, "asyncIterator")) {
      Token *params = first->next;
      if (!is(params, "(") || !is(params->next, ":"))
        return decline(c);
      Token *result = params->next->next, *end = type_delimiter(result, NULL, ";");
      if (more(end->next, NULL))
        return decline(c);
      Type fn = function(c, params, result, end, false, true);
      Field member = {"\xff" "asyncIterator", fn, 0, NULL};
      return fn ? fields_record(c, &member, "async iterator method") : decline(c);
    }
    Token *prefix = is(first, "+") || is(first, "-") ? first->next : first;
    Token *index = is(prefix, "readonly") ? prefix->next : prefix;
    if (is(index, "[") && index->child->kind == WORD &&
        (!more(index->child->next, NULL) || iterator_key(c, index->child)) && !is(first, "+") && !is(first, "-")) {
      Token *key = index->child, *colon = index->next;
      unsigned flags = is(prefix, "readonly") ? PULSEC_FLAG_READONLY : 0;
      if (is(colon, "?")) {
        flags |= PULSEC_FLAG_OPTIONAL;
        colon = colon->next;
      }
      Token *end = type_delimiter(colon->next, NULL, ";");
      if (!is(colon, ":") || more(end->next, NULL))
        return decline(c);
      Binding *binding = lookup(c, key->text, false);
      if (binding && (binding->mutable || binding->type_only_value))
        return decline(c);
      const char *field = more(key->next, NULL) ? "\xff" "iterator" :
                          computed_symbol(c, key, binding);
      if (!field)
        return decline(c);
      if (binding)
        binding->read = true;
      Type item = annotation(c, colon->next, end);
      Field member = {field, item, flags, NULL};
      return item ? fields_record(c, &member, "symbol property") : decline(c);
    }
    if (is(index, "[") && is(index->child->next, "in") && is(index->child->next->next, "keyof") &&
        (is(first, "+") || is(first, "readonly") || is(index->next, "+") ||
         is(index->child->next->next->next->next, "as") ||
         (is(first, "-") && !is(index->next->next->next, "<"))))
      return member_mapping(c, first);
  }
  if (!literal && !c->project->lint && is(token->child, "-") && is(token->child->next, "readonly") &&
      is(token->child->next->next, "["))
    return mutable_projection(c, token->child->next->next);
  if (!literal && !c->project->lint && is(token->child, "[")) {
    Token *index = token->child, *key = index->child, *colon = index->next;
    const char *operation = "Copy";
    if (is(colon, "?")) {
      operation = "Partial";
      colon = colon->next;
    } else if (is(colon, "-") && is(colon->next, "?")) {
      operation = "Required";
      colon = colon->next->next;
    }
    if (key->kind != WORD || !is(colon, ":"))
      return decline(c);
    Token *value = colon->next;
    Token *end = type_delimiter(value, NULL, ";");
    bool newline = is(value, "unknown") && value->next->kind == WORD &&
                   value->next->line > value->line && field_end(value) == value->next;
    if (newline || more(end->next, NULL)) {
      Token *member = newline ? value->next : end->next;
      if (colon != index->next || !is(key->next, ":") || !is(key->next->next, "string") ||
          more(key->next->next->next, NULL) || !is(value, "unknown") ||
          (!newline && (value->next != end || !is(end, ";"))) || member->kind != WORD)
        return decline(c);
      /* Keep both obligations in the IR. Only an unknown index accepts
         every declared member, including optional properties. */
      Token named = *token;
      named.child = member;
      Type fields = record(c, &named, false);
      if (c->ir->kinds[fields] != PULSEC_TK_RECORD)
        return decline(c);
      Type result = pair(c, fields, string_dictionary(c, UNKNOWN), true);
      if (result)
        c->ir->indexed_fields[result] = fields;
      return result;
    }
    if (is(index->next, "?") && is(key->next, "in") && !is(key->next->next, "keyof") &&
        local_parameter(c, key) && !mentions(value, end, key) && more(find(key->next->next, NULL, "|"), NULL)) {
      Type domain = annotation(c, key->next->next, NULL);
      if (domain != STR)
        return member_mapping(c, token->child);
      Type item = annotation(c, value, end);
      return string_dictionary(c, pair(c, item, UNDEFINED, false));
    }
    if (colon == index->next && is(key->next, ":") && is(key->next->next, "string") && !more(key->next->next->next, NULL))
      return string_dictionary(c, annotation(c, value, end));
    if (colon == index->next && is(key->next, "in") && key->next->next->kind == STRING &&
        local_parameter(c, key) && !mentions(value, end, key)) {
      Type keys = annotation(c, key->next->next, NULL);
      Type item = annotation(c, value, end);
      Token operation = {.text = "Record"};
      return keys && item ? selected_record(c, &operation, BAD, keys, item) : decline(c);
    }
    if (colon == index->next && is(key->next, "in") && !more(key->next->next->next, NULL) &&
        value->next == end && !is(value, key->text)) {
      Binding *domain = lookup(c, key->next->next->text, true), *item = lookup(c, value->text, true);
      if (domain && domain->type_param && item && item->type_param)
        return uniform_mapping(c, key, key->next->next, value);
    }
    /* Reuse the utility mapper to retain flags not explicitly changed. */
    Token *base = key->next->next->next, *slot = value->next;
    if (is(key->next, "in") && is(key->next->next, "keyof") && base->kind == WORD &&
        !more(base->next, NULL) && !is(key, base->text) && is(value, base->text) &&
        is(slot, "[") && is(slot->child, key->text) && !more(slot->child->next, NULL) && (slot->next == end ||
        (eq(operation, "Partial") && is(slot->next, "|") && is(slot->next->next, "undefined") &&
         slot->next->next->next == end))) {
      Token copy = {.text = operation};
      return mapped_record(c, &copy, annotation(c, base, NULL), BAD, 0);
    }
    return member_mapping(c, token->child);
  }
  if (!literal && !c->project->lint && (is(token->child, "<") || is(token->child, "("))) {
    Token *first = token->child, *semi = type_delimiter(first, NULL, ";");
    Token *params = is(first, "<") ? type_delimiter(first->next, semi, ">")->next : first;
    if (is(first, "(") && is(first->next, ":")) {
      Token *stop = call_member_end(first->next->next);
      if (is(stop, "(") || ((is(stop, ";") || is(stop, ",")) && is(stop->next, "(")))
        return call_members(c, first);
    }
    Token *boundary = is(params, "(") && is(params->next, ":") ? field_end(params->next->next) : NULL;
    bool newline = boundary && boundary->kind == WORD && boundary->start < semi->start;
    if (newline || more(semi->next, NULL)) {
      if (!newline && is(first, "<"))
        return callable_interface(c, token);
      Token *stop = newline ? boundary : semi;
      Token members = *token;
      members.child = newline ? boundary : semi->next;
      if (!is(params->next, ":") || !more(params->next->next, stop) || members.child->kind != WORD)
        return decline(c);
      Type call = first == params ? function(c, params, params->next->next, stop, false, true)
                                  : generic_signature(c, first, stop, true, true);
      Type fields = record(c, &members, false);
      if (!call || c->ir->kinds[fields] != PULSEC_TK_RECORD)
        return decline(c);
      return pair(c, call, fields, true);
    }
    if (is(first, "("))
      return is(first->next, ":") ? function(c, first, first->next->next, semi, false, true) : decline(c);
    return generic_signature(c, first, semi, true, true);
  }
  typedef struct SelfIndex {
    Field *field;
    const char *key;
    struct SelfIndex *next;
  } SelfIndex;
  SelfIndex *indices = NULL;
  Field *fields = NULL, *previous_method = NULL;
  Field *spread = NULL;
  Type lint_spread = BAD;
  bool trailing_index = false;
  for (Token *t = token->child; more(t, NULL);) {
    if (!literal && !c->project->lint && fields && is(t, "[") && t->child->kind == WORD &&
        is(t->child->next, ":") && is(t->child->next->next, "string") && !more(t->child->next->next->next, NULL) &&
        is(t->next, ":") && is(t->next->next, "unknown") && !more(after(t->next->next->next), NULL)) {
      trailing_index = true;
      break;
    }
    Token *name = t;
    t = t->next;
    if (literal && token == c->context_object && is(name, "...")) {
      if (t->kind != WORD || (more(t->next, NULL) && !is(t->next, ",")))
        return decline(c);
      Type part = expression(c, t, t->next);
      IR *ir = c->ir;
      if (ir->kinds[part] != PULSEC_TK_RECORD)
        return decline(c);
      for (unsigned i = ir->a[part]; i < ir->a[part] + ir->b[part]; i++) {
        if (ir->keys[i] == PULSEC_KEY_INDEX_STRING)
          return decline(c);
        Field *f = fields;
        while (f && !eq(f->key, ir->key_names[i]))
          f = f->next;
        if (f) {
          if (f->value != ir->props[i] || f->flags != (ir->prop_flags[i] & PULSEC_FLAG_OPTIONAL))
            return decline(c);
          continue;
        }
        f = NEW(c->scratch, Field);
        *f = (Field){ir->key_names[i], ir->props[i], ir->prop_flags[i] & PULSEC_FLAG_OPTIONAL, fields};
        fields = f;
      }
      if (name == token->child)
        spread = fields;
      t = t->next->next;
      continue;
    }
    if (literal && c->project->lint && is(name, "...")) {
      if (fields) {
        Type flushed = fields_record(c, fields, "object");
        if (!flushed)
          return unmodeled(c);
        lint_spread = lint_spread ? pair(c, flushed, lint_spread, true) : flushed;
        fields = NULL;
      }
      Token *comma = find(t, NULL, ",");
      Type part = expression(c, t, comma);
      if (!part)
        return unmodeled(c);
      lint_spread = lint_spread ? pair(c, part, lint_spread, true) : part;
      t = is(comma, ",") ? comma->next : NULL;
      continue;
    }
    bool readonly = !literal && is(name, "readonly") && (c->project->lint || t->kind == WORD || t->kind == STRING);
    if (!literal && !c->project->lint && is(name, "get") && t->kind == WORD && is(t->next, "(")) {
      if (more(t->next->child, NULL) || !is(t->next->next, ":"))
        return decline(c);
      readonly = true;
      name = t;
      t = t->next->next;
    } else if (readonly) {
      name = t;
      t = t->next;
    }
    if (literal && c->project->lint && is(name, "[") && name == token->child &&
        is(t, ":") && t->next->kind == WORD && !more(t->next->next, NULL) &&
        name->child->kind == WORD && !more(name->child->next, NULL)) {
      Binding *key = lookup(c, name->child->text, false);
      Binding *value = lookup(c, t->next->text, false);
      if (key && key->type == STR && value && value->type == UNKNOWN)
        return OBJECT;
    }
    bool async_method = literal && !c->project->lint && is(name, "async") && t->line == name->line &&
                        (t->kind == WORD || t->kind == STRING) && is(t->next, "(");
    if (async_method) {
      name = t;
      t = t->next;
    }
    Token quoted;
    if (!c->project->lint && name->kind == STRING) {
      Type key = literal_type(c, name, NULL);
      if (!key)
        return decline(c);
      if (literal && ((!is(t, ":") && !is(t, "(")) || eq(c->ir->names[key], "__proto__")))
        return decline(c);
      quoted = (Token){.kind = WORD, .text = c->ir->names[key]};
      name = &quoted;
    }
    if (name->kind != WORD)
      return unmodeled(c);
    if (literal && (is(t, ",") || !more(t, NULL))) {
      Binding *b = lookup(c, name->text, false);
      if (!b || !b->type || (!c->project->lint && (b->namespace_import || b->payload)))
        return unmodeled(c);
      if (c->usage)
        b->read = true;
      for (Field *f = fields; f; f = f->next)
        if (eq(f->key, name->text))
          return unmodeled(c);
      Field *f = NEW(c->scratch, Field);
      *f = (Field){name->text, b->type, false, fields};
      fields = f;
      t = t->next;
      continue;
    }
    bool optional = is(t, "?");
    if (optional)
      t = t->next;
    Token *generics = !literal && !c->project->lint && is(t, "<") ? t : NULL;
    if (generics) {
      Token *close = type_delimiter(t->next, NULL, ">");
      if (!is(close, ">") || !is(close->next, "(") || readonly)
        return decline(c);
      t = close->next;
    }
    Token *params = is(t, "(") ? t : NULL;
    if (params && literal && !c->project->lint) {
      if (optional || token != c->context_object)
        return decline(c);
      Type fn = property(c->ir, c->result, name->text);
      Token *body = contextual_method(c, params, fn, async_method);
      if (!body)
        return decline(c);
      for (Field *f = fields; f; f = f->next)
        if (eq(f->key, name->text))
          return decline(c);
      Field *field = NEW(c->scratch, Field);
      *field = (Field){name->text, fn, 0, fields};
      fields = field;
      t = body->next->next;
      continue;
    }
    if (params)
      t = t->next;
    if (!is(t, ":"))
      return unmodeled(c);
    Token *end = t->next, *previous = t;
    while (more(end, NULL) && !is(end, ",") && !is(end, ";")) {
      if (!literal && !c->project->lint && end != t->next && is(end, "[") && more(end->child, NULL) &&
          end->line > previous->line && is(end->next, ":"))
        break;
      if (!literal && end != t->next && end->line > t->line &&
          (end->kind == WORD || (!c->project->lint && end->kind == STRING && end->line > previous->line)) &&
          (c->project->lint || (!is(previous, "=>") && !is(previous, "|") && !is(previous, "&") &&
           !is(previous, "is") && !is(previous, "?") && !is(previous, ":") && !is(previous, "extends"))) &&
          (is(end->next, ":") || is(end->next, "?") || is(end->next, "(") || is(end->next, "<") || is(end, "readonly") ||
           (!c->project->lint && is(end, "get") && end->next->kind == WORD && is(end->next->next, "("))))
        break;
      if (is(end, "<")) {
        Token *close = type_delimiter(end->next, NULL, ">");
        if (!literal || (is(close, ">") && is(close->next, "(")))
          end = close;
      }
      previous = end;
      end = end->next;
    }
    Type expected = literal && token == c->context_object ? property(c->ir, c->result, name->text) : BAD;
    Type reference = BAD;
    if (!c->project->lint && !params && !literal && readonly && is(t->next, "typeof") &&
        t->next->next->kind == WORD && t->next->next->next == end)
      reference = factory_reference(c, t->next->next, true);
    if (!c->project->lint && !literal && readonly && !params && is(t->next, "typeof") &&
        t->next->next->kind == WORD && is(t->next->next->next, "|") &&
        is(t->next->next->next->next, "typeof")) {
      Token *left = t->next->next, *right = left->next->next->next;
      if (right->kind == WORD && right->next == end) {
        Type a = factory_reference(c, left, true);
        Type b = factory_reference(c, right, true);
        reference = pair(c, a, b, false);
      }
    }
    if (expected && t->next->kind == WORD && t->next->next == end)
      reference = factory_reference(c, t->next, false);
    /* Resolve direct self indices after the field list is complete.
       Never publish a placeholder or follow a projection cycle. */
    Token *root = t->next, *index = root->next;
    Type self_key = BAD;
    if (!literal && !params && !c->project->lint && receiver_name(c, root) &&
        is(index, "[") && index->next == end && index->child->kind == STRING &&
        !more(index->child->next, NULL) && !lookup(c, root->text, true))
      self_key = literal_type(c, index->child, NULL);
    Type type = self_key ? BAD : reference ? reference : generics ? generic_signature(c, generics, end, true, true)
                         : params && !c->project->lint && c->receiver && is(t->next, "this") && is(t->next->next, "is")
                             ? receiver_method(c, params, t->next, end, true)
                         : params && !c->project->lint ? function(c, params, t->next, end, false, true)
                         : expected && t->next->kind == TEMPLATE && t->next->next == end
                             ? template_type(c, t->next, false, expected)
                         : literal ? expression(c, t->next, end) : annotation(c, t->next, end);
    if (expected && t->next->next == end) {
      if (t->next->kind == STRING && c->ir->literals[expected])
        type = literal_type(c, t->next, NULL);
      if ((is(t->next, "true") || is(t->next, "false")) && c->ir->kinds[expected] == PULSEC_TK_LITERAL)
        type = scalar_literal(c, t->next);
    }
    if (!type && literal && c->project->lint && !is(name, "then") && !is(name, "__proto__") &&
        is(t->next, "(") && is(t->next->next, "=>"))
      type = callable(c, make(c, PULSEC_TK_NOMINAL, "unresolved return", OPAQUE, PULSEC_INVALID_ID, 0), NULL, 0);
    if (params && type && !generics && c->project->lint)
      type = function(c, params, t->next, end, false, true);
    if (!type && !self_key)
      return unmodeled(c);
    /* Consecutive generic methods form an intersection. Do not expose
       any individual candidate as the implementation of the set. */
    if (generics && !optional && previous_method && eq(previous_method->key, name->text)) {
      previous_method->value = pair(c, previous_method->value, type, true);
      if (!previous_method->value)
        return decline(c);
      t = is(end, ",") || is(end, ";") ? end->next : end;
      continue;
    }
    /* A later initializer replaces a spread property. Keep explicit
       keys in the duplicate check even after replacing a spread key. */
    if (spread && !optional && !eq(name->text, "__proto__")) {
      Field **link = &fields;
      while (*link && *link != spread)
        link = &(*link)->next;
      while (*link && !eq((*link)->key, name->text))
        link = &(*link)->next;
      if (*link) {
        if (*link == spread)
          spread = spread->next;
        *link = (*link)->next;
      }
    }
    for (Field *f = fields; f; f = f->next)
      if (eq(f->key, name->text))
        return unmodeled(c);
    Field *f = NEW(c->scratch, Field);
    previous_method = generics && !optional ? f : NULL;
    if (readonly && params && !c->project->lint)
      return decline(c);
    uint8_t flags = (optional ? PULSEC_FLAG_OPTIONAL : 0) |
                    (readonly && !c->project->lint ? PULSEC_FLAG_READONLY : 0);
    *f = (Field){name->text, type, flags, fields};
    if (self_key) {
      SelfIndex *pending = NEW(c->scratch, SelfIndex);
      *pending = (SelfIndex){f, c->ir->names[self_key], indices};
      indices = pending;
    }
    fields = f;
    t = is(end, ",") || is(end, ";") ? end->next : end;
  }
  for (SelfIndex *it = indices; it; it = it->next) {
    Field *f = fields;
    while (f && !eq(f->key, it->key))
      f = f->next;
    if (!f || !f->value)
      return decline(c);
    it->field->value = f->flags & PULSEC_FLAG_OPTIONAL ? pair(c, f->value, UNDEFINED, false) : f->value;
    if (!it->field->value)
      return decline(c);
  }
  Type result = fields ? fields_record(c, fields, "object") : BAD;
  if (c->project->lint && lint_spread)
    return result ? pair(c, result, lint_spread, true) : lint_spread;
  if (!result)
    result = fields_record(c, fields, "object");
  if (!trailing_index || !result)
    return result;
  Type indexed = pair(c, result, string_dictionary(c, UNKNOWN), true);
  if (indexed)
    c->ir->indexed_fields[indexed] = result;
  return indexed;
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
    if (c->ir->kinds[i] == PULSEC_TK_LITERAL && c->ir->strings[i] && eq(c->ir->names[i], s))
      return i;
  return make(c, PULSEC_TK_LITERAL, s, c->ir->count, 0, 32);
}
static Type scalar_literal(Context *c, Token *t) {
  IR *ir = c->ir;
  bool number = t->kind == NUMBER;
  if (number && (strlen(t->text) > 9 || (t->text[0] == '0' && t->text[1]) ||
                 t->text[strspn(t->text, "0123456789")]))
    return decline(c);
  uint64_t mask = ir->masks[number ? NUMBER_TYPE : BOOLEAN];
  for (Type i = FIRST_LOCAL; i < ir->count; i++)
    if (ir->kinds[i] == PULSEC_TK_LITERAL && ir->masks[i] == mask && eq(ir->names[i], t->text))
      return i;
  unsigned value = number ? (unsigned)strtoul(t->text, NULL, 10) : is(t, "true");
  return make(c, PULSEC_TK_LITERAL, t->text, value, 0, mask);
}

static Type const_fields(Context *c, Token *object) {
  Type id = record(c, object, true);
  IR *ir = c->ir;
  if (!id || ir->kinds[id] != PULSEC_TK_RECORD)
    return decline(c);
  ir->const_object[id] = true;
  for (unsigned i = ir->a[id]; i < ir->a[id] + ir->b[id]; i++) {
    if (ir->props[i] < BOOLEAN || ir->props[i] > STR)
      return decline(c);
    ir->prop_flags[i] |= PULSEC_FLAG_READONLY;
  }
  return id;
}

static Type negative_literal(Context *c, Token *digits) {
  Type positive = scalar_literal(c, digits);
  if (!positive || !c->ir->a[positive])
    return positive;
  unsigned value = 0u - c->ir->a[positive];
  for (Type i = FIRST_LOCAL; i < c->ir->count; i++)
    if (c->ir->kinds[i] == PULSEC_TK_LITERAL && c->ir->masks[i] == c->ir->masks[NUMBER_TYPE] && c->ir->a[i] == value)
      return i;
  return make(c, PULSEC_TK_LITERAL, format(c->scratch, "-%s", digits->text), value, 0, c->ir->masks[NUMBER_TYPE]);
}

static Type transform(Context *c, Type id, const char *op, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 64 || ++ir->visits > ir->visit_limit)
    return decline(c);
  if (ir->kinds[id] == PULSEC_TK_UNION) {
    Type a = transform(c, ir->elements[ir->a[id]], op, depth + 1);
    Type b = transform(c, ir->elements[ir->a[id] + 1], op, depth + 1);
    return pair(c, a, b, false);
  }
  if (ir->kinds[id] != PULSEC_TK_LITERAL || !ir->strings[id])
    return unmodeled(c);
  Token literal = {.text = format(c->scratch, "'%s'", ir->names[id])};
  return literal_type(c, &literal, op);
}

#include "templates.h"
#include "generics.h"
#include "bounded.h"
#include "inst.h"

static bool receiver_name(Context *c, Token *name) {
  return c->receiver && !c->receiver->args.count && c->receiver->owner == c->origin &&
         is(name, c->receiver->name->text);
}

static bool member_owner(IR *, Type, const char *, Type *, unsigned);
#include "type_eval.h"
#include "mapped.h"

/* Lower the readonly constructor property, direct accessors, identity
   methods and receiver predicates. Keep constructors out of value calls. */
static bool payload_class(Context *c, Token *name, Token *body) {
  Token *first = name->next->next, *last_param = first;
  if (is(first->next, ","))
    last_param = first->next->next;
  if (!local_parameter(c, first) || !local_parameter(c, last_param) ||
      (first != last_param && is(first, last_param->text)) || !is(last_param->next, ">") ||
      last_param->next->next != body || !is(body, "{"))
    return false;
  Token *ctor = body->child, *args = ctor->next;
  if (!is(ctor, "constructor") || !is(args, "(") || !is(args->next, "{") ||
      more(args->next->child, NULL) || !is(args->child, "readonly"))
    return false;
  Token *field = args->child->next, *param = field->next->next;
  if (field->kind != WORD || is(field, "constructor") || field->text[0] == '#' || !is(field->next, ":") ||
      (!is(param, first->text) && !is(param, last_param->text)) || more(param->next, NULL))
    return false;
  Field *methods = NULL;
  for (Token *key = args->next->next; more(key, NULL);) {
    if (key->kind != WORD || is(key, "constructor") || is(key, field->text) || key->text[0] == '#')
      return false;
    for (Field *prev = methods; prev; prev = prev->next)
      if (eq(prev->key, key->text))
        return false;
    Token *params = key->next, *generic = NULL;
    if (is(params, "<")) {
      generic = params->next;
      if (!local_parameter(c, generic) || is(generic, first->text) || is(generic, last_param->text) ||
          !is(generic->next, ">"))
        return false;
      params = generic->next->next;
    }
    if (!is(params, "(") || !is(params->next, ":"))
      return false;
    Token *ret = params->next->next, *block = signature_end(params->next, NULL);
    if (!is(block, "{"))
      return false;
    Type fn;
    if (generic) {
      Context method = *c;
      method.scope = c->env;
      bind(&method, generic, PARAM, true, false);
      if (!is(ret, generic->text) || ret->next != block || params->child->kind != WORD ||
          !is(params->child->next, ":") || !is(params->child->next->next, generic->text) ||
          more(params->child->next->next->next, NULL))
        return false;
      fn = function(&method, params, ret, block, false, false);
      if (fn && !c->project->lint)
        c->ir->generic[fn] = generic;
    } else {
      if (more(params->child, NULL) || !is(block->child, "return"))
        return false;
      Token *expr = block->child->next, *stop = statement_end(block->child, NULL);
      if (more(stop, NULL) && (!is(stop, ";") || more(stop->next, NULL)))
        return false;
      if (is(ret, param->text) && ret->next == block && is(expr, "this") && is(expr->next, ".") &&
          is(expr->next->next, field->text) && expr->next->next->next == stop)
        fn = PARAM;
      else if (is(ret, "this") && is(ret->next, "is") && is(ret->next->next->next, "<")) {
        Token *target = ret->next->next;
        Binding *other = lookup(c, target->text, true);
        if (is(target, first->text) || is(target, last_param->text) ||
            (!is(target, name->text) && (!other || !other->payload ||
             is(other->open_params->next, ",") != (first != last_param))))
          return false;
        Token *arg = ret->next->next->next->next;
        if (!is(arg, first->text))
          return false;
        if (first != last_param) {
          if (!is(arg->next, ",") || !is(arg->next->next, last_param->text))
            return false;
          arg = arg->next->next;
        }
        if (!is(arg->next, ">") || arg->next->next != block)
          return false;
        if (is(expr, "!") && is(expr->next, "this") && is(expr->next->next, ".")) {
          Token *method = expr->next->next->next, *call = method->next;
          Field *known = methods;
          while (known && !eq(known->key, method->text))
            known = known->next;
          if (!known || !c->ir->receiver_target[known->value] || !is(call, "(") ||
              more(call->child, NULL) || call->next != stop)
            return false;
        } else if (expression(c, expr, stop) != BOOLEAN)
          return false;
        fn = callable(c, BOOLEAN, NULL, 0);
        if (fn)
          c->ir->receiver_target[fn] = is(target, name->text) ? field : other->payload;
      } else
        return false;
    }
    if (!fn)
      return false;
    Field *member = NEW(c->scratch, Field);
    *member = (Field){key->text, fn, false, methods};
    methods = member;
    key = block->next;
  }
  Binding *alias = bind(c, name, BAD, true, false);
  Binding *value = bind(c, name, BAD, false, false);
  if (!alias || !value)
    return false;
  alias->methods = value->methods = methods;
  alias->payload = value->payload = field;
  alias->open_params = value->open_params = first;
  return true;
}

static Type payload_instance(Context *c, Binding *cls, Token *start, Token *end, Token *args) {
  Token *field = cls->payload, *first = cls->open_params;
  Type payload = BAD;
  if (start) {
    Token *comma = type_delimiter(start, end, ",");
    if (is(first->next, ",") != (comma != end))
      return decline(c);
    Type a = annotation(c, start, comma);
    Type b = comma == end ? a : annotation(c, comma->next, end);
    if (!a || !b || a == PARAM || b == PARAM)
      return decline(c);
    payload = is(field->next->next, first->text) ? a : b;
  }
  if (args) {
    if (!is(args, "(") || !more(args->child, NULL) || more(find(args->child, NULL, ","), NULL))
      return decline(c);
    Type actual = expression(c, args->child, NULL);
    if (!actual || (payload && !assignable(c->ir, actual, payload)))
      return decline(c);
    if (!payload)
      payload = actual;
  }
  if (payload < BOOLEAN || payload > STR)
    return decline(c);
  Field *methods = NULL;
  for (Field *f = cls->methods; f; f = f->next) {
    Type fn = f->value == PARAM ? callable(c, payload, NULL, 0) : f->value;
    Field *member = NEW(c->scratch, Field);
    *member = (Field){f->key, fn, false, methods};
    methods = member;
  }
  Type id = fields_record(c, &(Field){field->text, payload, false, methods}, cls->name);
  if (id) {
    c->ir->prop_flags[c->ir->a[id]] |= PULSEC_FLAG_READONLY;
    c->ir->receiver_target[id] = field;
  }
  return id;
}

static Type iterator_result(Context *c, Type item, Type completion) {
  if (!item || !completion)
    return decline(c);
  Token no = {.text = "false"}, yes = {.text = "true"};
  Field yield = {"value", item, 0, NULL}, done = {"value", completion, 0, NULL};
  Field next = {"done", scalar_literal(c, &no), PULSEC_FLAG_OPTIONAL, &yield};
  Field last = {"done", scalar_literal(c, &yes), 0, &done};
  Type a = fields_record(c, &next, "IteratorYieldResult");
  Type b = fields_record(c, &last, "IteratorReturnResult");
  return pair(c, a, b, false);
}

static Type string_tuple(Context *c, Token *items) {
  if (!more(items->child, NULL))
    return decline(c);
  for (Token *item = items->child; more(item, NULL); item = item->next->next)
    if (item->kind != STRING || (more(item->next, NULL) && !is(item->next, ",")))
      return decline(c);
  Type tuple = annotation(c, items, items->next);
  if (!tuple || c->ir->kinds[tuple] != PULSEC_TK_TUPLE)
    return decline(c);
  c->ir->flags[tuple] |= PULSEC_FLAG_READONLY;
  return tuple;
}

/* Preserve open payload slots by identity. Awaiting one requires a concrete substitution. */
static bool promise_like_payload(IR *ir, Type id, unsigned depth) {
  if (!id || depth >= 48 || ++ir->visits > ir->visit_limit)
    return false;
  if (ir->kinds[id] == PULSEC_TK_UNION)
    return promise_like_payload(ir, ir->elements[ir->a[id]], depth + 1) &&
           promise_like_payload(ir, ir->elements[ir->a[id] + 1], depth + 1);
  if (ir->kinds[id] == PULSEC_TK_RECORD)
    return !property(ir, id, "then");
  return id <= UNKNOWN || id == NEVER || ir->kinds[id] == PULSEC_TK_LITERAL || ir->kinds[id] == PULSEC_TK_TYPE_PARAM;
}

static Type property_type(Context *, Type, const char *, bool);

static bool global_object_name(Context *c, Token *name) {
  if (!is(name, "globalThis") || type_owner(c->origin, name))
    return false;
  Context scope = *c;
  if (c->origin != c->m) {
    scope.block = c->origin->tokens;
    scope.parent = NULL;
  }
  return !lexical_declaration(&scope, name);
}

static Type builtin_constructor(Context *c, const char *name, unsigned tag) {
  Type id = make(c, PULSEC_TK_NOMINAL, name, tag, PULSEC_INVALID_ID, 0);
  if (id)
    c->ir->deferred[id] = true;
  return id;
}

static bool segmenter_name(Context *c, Token *t) {
  return !c->project->lint && c->project->segmenter && is(t, "Intl") && is(t->next, ".") &&
         is(t->next->next, "Segmenter") && !lookup(c, "Intl", false) && !lookup(c, "Intl", true) &&
         !lexical_declaration(c, t) && !type_owner(c->origin, t);
}

static Type read_type(Context *c, Token *t, Token *end) {
  if (!more(t, end))
    return unmodeled(c);
  if (c->captures && is(t, "infer") && more(t->next, end))
    return capture_type(c, t->next, end);
  if (!c->project->lint && (is(t, "|") || is(t, "&"))) {
    t = t->next;
    if (!more(t, end) || is(t, "|") || is(t, "&"))
      return decline(c);
  }
  if (!c->project->lint && is(t, "<")) {
    Type sig = open_signature(c, t, end, false);
    return sig ? sig : generic_signature(c, t, end, false, true);
  }
  if (!c->project->lint && is(t, "typeof") && t->next->kind == WORD && !more(t->next->next, end)) {
    Binding *value = lookup(c, t->next->text, false);
    if (!value && global_object_name(c, t->next))
      return make(c, PULSEC_TK_NOMINAL, "globalThis", GLOBAL_OBJECT, PULSEC_INVALID_ID, 0);
    if (!value || (!c->in_function && !value->mutable && !value->declared && c->ir->kinds[value->type] == PULSEC_TK_ARRAY)) {
      Token *decl = unique_declaration(c->origin->tokens, "const", t->next, false);
      if (decl && is(decl->next->next, "=") && is(decl->next->next->next, "[")) {
        Token *items = decl->next->next->next;
        if (is(items->next, "as") && is(items->next->next, "const") &&
            items->next->next->next == statement_end(decl, NULL) && !c->usage)
          return string_tuple(c, items);
        if (items->next != statement_end(decl, NULL) || !more(items->child, NULL) || c->usage)
          return decline(c);
        for (Token *item = items->child; more(item, NULL); item = item->next->next)
          if (item->kind != STRING || (more(item->next, NULL) && !is(item->next, ",")))
            return decline(c);
        return container(c, 0, STR);
      }
    }
    if (!value) {
      Type fn = module_signature(c, t->next);
      return fn && !c->ir->generic[fn] && !c->ir->overload[fn] ? fn : decline(c);
    }
    if (value->mutable)
      return decline(c);
    if (c->usage)
      value->read = true;
    if (value->literal)
      return literal_type(c, value->literal, NULL);
    if (c->ir->kinds[value->type] == PULSEC_TK_LITERAL && c->ir->strings[value->type])
      return value->type;
    if (c->ir->kinds[value->type] == PULSEC_TK_TUPLE && (c->ir->flags[value->type] & PULSEC_FLAG_READONLY))
      return value->type;
    if (returns(c->ir, value->type) && !c->ir->generic[value->type] && !c->ir->overload[value->type])
      return value->type;
    if (value->declared && (value->type <= UNKNOWN || c->ir->kinds[value->type] == PULSEC_TK_RECORD ||
                            c->ir->kinds[value->type] == PULSEC_TK_ARRAY))
      return value->type;
    if (c->ir->kinds[value->type] == PULSEC_TK_NOMINAL && c->ir->a[value->type] >= LIMIT)
      return value->type;
    return decline(c);
  }
  if (c->project->lint && t->kind == WORD && more(t->next, end) &&
      (is(t->next, "[") || is(t->next, ".") || is(t->next, "<")) &&
      type_delimiter(t, end, "|") == end && type_delimiter(t, end, "&") == end) {
    Token *index = last(t, end);
    if (is(index, "[") && more(t->next, end) && index != end && !more(index->next, end) &&
        index->child->kind == STRING && !more(index->child->next, NULL)) {
      Type key = literal_type(c, index->child, NULL);
      if (!key)
        return BAD;
      Token field = {.kind = WORD, .text = c->ir->names[key]};
      return projected_member(c, annotation(c, t, index), &field, 0);
    }
  }
  if (!c->project->lint && is(t->next, ".") && more(t->next, end) &&
      more(t->next->next, end) && (!more(t->next->next->next, end) ||
      (is(t->next->next->next, "<") && type_delimiter(t->next->next->next->next, end, ">")->next == end))) {
    Binding *ns = lookup(c, t->text, true);
    if (ns && c->ir->enum_decl[ns->type] && !more(t->next->next->next, end)) {
      ns->read = true;
      Type member = property(c->ir, c->ir->static_fields[ns->type], t->next->next->text);
      return member ? member : decline(c);
    }
    Module *module = ns ? (ns->namespace_import ? ns->module : NULL) : namespace_module(c->origin, t, true);
    if (module) {
      if (ns)
        ns->variable->read = true;
      Token *key = t->next->next;
      Token *args = key->next;
      Module *owner = check_source(c, module, &key, true);
      if (owner && (more(args, end) || !is(type_declaration(owner, key), "class")))
        return named_type(c, owner, key, more(args, end) ? args->next : NULL, more(args, end) ? last(args, end) : NULL);
      return exported(c, owner, key, true);
    }
    if (!ns && !c->origin->declaration && !type_owner(c->origin, t) && !lookup(c, t->text, false)) {
      /* Only follow a directly imported UMD declaration. A namespace
         advertised by multiple modules needs a merged export table. */
      Module *owner = NULL;
      for (Edge *edge = c->origin->edges; edge; edge = edge->next) {
        Module *target = edge->target;
        if (!target || !target->declaration || !target->tokens || edge->reexport)
          continue;
        Token *head = target->tokens;
        if (is(head, "export") && is(head->next, "as") && is(head->next->next, "namespace") &&
            is(head->next->next->next, t->text) && is(head->next->next->next->next, ";")) {
          if (owner && owner != target)
            return decline(c);
          owner = target;
        }
      }
      if (owner) {
        Token *key = t->next->next, *args = key->next;
        Token *decl = type_declaration(owner, key);
        if (!decl || !public_declaration(owner, decl) || module_symbol(owner, key).conflict)
          return decline(c);
        return named_type(c, owner, key, more(args, end) ? args->next : NULL, more(args, end) ? last(args, end) : NULL);
      }
    }
    if (!ns && c->origin->declaration) {
      Token *head = c->origin->tokens, *key = t->next->next;
      if (is(head, "export") && is(head->next, "as") && is(head->next->next, "namespace") &&
          is(head->next->next->next, t->text) && is(head->next->next->next->next, ";") &&
          !type_owner(c->origin, t) && public_declaration(c->origin, type_declaration(c->origin, key))) {
        Token *args = key->next;
        return named_type(c, c->origin, key, more(args, end) ? args->next : NULL, more(args, end) ? last(args, end) : NULL);
      }
    }
    if (!ns && !more(t->next->next->next, end)) {
      Module *owner = type_owner(c->origin, t);
      if (owner && is(type_declaration(owner, t), "enum")) {
        Type id = named_type(c, c->origin, t, NULL, NULL);
        Type member = property(c->ir, c->ir->static_fields[id], t->next->next->text);
        return member ? member : decline(c);
      }
    }
    if (!ns || ns->type_name) {
      Token *key = t->next->next, *args = key->next;
      Module *source = ns ? ns->module : type_owner(c->origin, t);
      Module *scope = ambient_types(c, source ? source : c->origin, ns ? ns->type_name : t, key);
      if (scope)
        return named_type(c, scope, key, more(args, end) ? args->next : NULL, more(args, end) ? last(args, end) : NULL);
    }
  }
  if (c->project->lint && is(t->next, ".") && more(t->next, end) &&
      (!more(t->next->next->next, end) || (is(t->next->next->next, "<") &&
      !more(type_delimiter(t->next->next->next->next, end, ">")->next, end)))) {
    Binding *ns = lookup(c, t->text, true);
    Projection *scope = ns ? c->ir->projections[ns->type] : NULL;
    if (scope && is(scope->decl, "namespace") && !more(t->next->next->next, end))
      return namespace_constructor(c, scope, t->next->next);
    Module *module = namespace_module(c->origin, t, true);
    Token *name = t->next->next;
    Module *owner = module ? star_source(module, name) : NULL;
    if (!module) {
      Module *source = type_owner(c->origin, t);
      Token *decl = source ? namespace_interface(source, t, name) : NULL;
      if (decl && plain_interface(source, decl, 0))
        return projection(c, source, decl);
    }
    if (!owner)
      return BAD;
    if (!more(name->next, end))
      return resolve_type_in(c, owner, name, NULL, NULL);
    Token *close = last(name, end);
    if (is(name->next, "<") && is(close, ">"))
      return resolve_type_in(c, owner, name, name->next->next, close);
    return BAD;
  }
  if (c->project->lint && t->kind == WORD && is(t->next, "[") && more(t->next, end) &&
      !more(t->next->next, end) && is(t->next->child, "0") && !more(t->next->child->next, NULL)) {
    Binding *base = lookup(c, t->text, true);
    if (base)
      return tuple_slot(c, base->type, 0, 0);
  }
  if (c->project->lint && is(t, "{") && is(t->next, "[") && !more(t->next->next, end)) {
    Token *index = t->next->child;
    if (index->kind == STRING && !more(index->next, NULL)) {
      Type key = literal_type(c, index, NULL);
      const char *kname = key && c->ir->kinds[key] == PULSEC_TK_LITERAL ? c->ir->names[key] : NULL;
      if (kname) {
        Type prop = property(c->ir, record(c, t, false), kname);
        if (prop)
          return prop;
        Type ret = BAD;
        for (Token *m = t->child; more(m, NULL);) {
          if (is(m, kname) && is(m->next, "(") && is(m->next->next, ":")) {
            Token *rstart = m->next->next->next;
            Token *rstop = field_end(rstart);
            Type r = annotation(c, rstart, rstop);
            if (!r)
              return BAD;
            ret = ret ? pair(c, ret, r, false) : r;
            m = is(rstop, ";") || is(rstop, ",") ? rstop->next : rstop;
            continue;
          }
          m = m->next;
        }
        if (ret)
          return callable(c, ret, NULL, 0);
      }
    }
  }
  if (c->project->lint && is(t, "keyof") && is(t->next->next, "extends") && is(t->next->next->next, "never")) {
    Token *question = t->next->next->next->next, *yes = question->next;
    Binding *param = lookup(c, t->next->text, true);
    if (param && param->type == UNKNOWN && is(question, "?") && is(yes, "{") && is(yes->next, ":") &&
        is(yes->next->next, "{") && !more(yes->next->next->next, end))
      return annotation(c, yes, yes->next);
    return BAD;
  }
  if (c->project->lint && is(t, "keyof") && !more(t->next->next, end)) {
    Binding *base = lookup(c, t->next->text, true);
    if (base && base->type == PARAM)
      return make(c, PULSEC_TK_NOMINAL, "keyof", KEY_TYPE, PULSEC_INVALID_ID, 0);
  }
  if (c->project->lint && is(t, "keyof") && is(t->next, "any") && !more(t->next->next, end))
    return pair(c, STR, pair(c, NUMBER_TYPE, SYMBOL_TYPE, false), false);
  if (c->project->lint && is(t, "readonly"))
    return annotation(c, t->next, end);
  if (is(t, "|"))
    return annotation(c, t->next, end);
  /* Keep very long literal unions shallow. The type of each member
     remains available for projection, narrowing and assignment. */
  if (t->kind == STRING && is(t->next, "|")) {
    Token *mid = t, *at = t;
    unsigned n = 0;
    while (more(at, end) && at->kind == STRING && more(at->next, end) && is(at->next, "|")) {
      at = at->next->next;
      if (++n % 2 == 0)
        mid = mid->next->next;
    }
    if (n >= 16 && (c->project->lint || (at->kind == STRING && !more(at->next, end)))) {
      Type left = annotation(c, t, mid->next);
      Type right = annotation(c, mid->next->next, end);
      return pair(c, left, right, false);
    }
  }
  if (c->project->lint && is(t, "<") && is(t->next->next, ">") && is(t->next->next->next, "(") &&
      is(t->next->next->next->next, "=>") && is(t->next->next->next->next->next, t->next->text) &&
      !more(t->next->next->next->next->next->next, end)) {
    Token *arg = t->next->next->next->child;
    Token *colon = is(arg->next, "?") ? arg->next->next : arg->next;
    if (is(colon, ":") && is(colon->next, "(") && !more(colon->next->child, NULL) &&
        is(colon->next->next, "=>") && is(colon->next->next->next, t->next->text) &&
        !more(colon->next->next->next->next, NULL)) {
      Type id = make(c, PULSEC_TK_NOMINAL, "callback result", CALLBACK_RESULT, PULSEC_INVALID_ID, 0);
      if (id)
        c->ir->optional[id] = is(arg->next, "?");
      return id;
    }
  }
  if (c->project->lint && is(t, "<")) {
    Token *close = type_delimiter(t->next, end, ">");
    if (is(close, ">") && is(close->next, "(") && is(close->next->next, "=>") && more(close->next->next->next, end)) {
      Context sig = *c;
      Type slot = make(c, PULSEC_TK_NOMINAL, "type argument", OPAQUE, PULSEC_INVALID_ID, 0);
      for (Token *p = t->next; more(p, close);) {
        Token *comma = type_delimiter(p, close, ",");
        if (p->kind == WORD)
          bind(&sig, p, slot, true, false);
        p = is(comma, ",") ? comma->next : close;
      }
      return function(&sig, close->next, close->next->next->next, end, false, true);
    }
  }
  if (c->project->lint && is(t, "new") && is(t->next, "(") && !more(t->next->child, NULL) &&
      is(t->next->next, "=>") && more(t->next->next->next, end)) {
    Type fn = callable(c, annotation(c, t->next->next->next, end), NULL, 0);
    if (fn)
      c->ir->constructor[fn] = true;
    return fn;
  }
  if (is(t, "{") && is(t->child, "new") && is(t->child->next, "(") && is(t->child->next->next, ":") &&
      !more(t->next, end)) {
    Token *args = t->child->next;
    Token *stop = find(args->next->next, NULL, ";");
    if (is(stop, ";") && more(stop->next, NULL))
      return unmodeled(c);
    Type fn = function(c, args, args->next->next, stop, false, true);
    if (fn)
      c->ir->constructor[fn] = true;
    return fn;
  }
  if (!c->project->lint && is(t, "new") && is(t->next, "<")) {
    /* Keep construct signatures distinct from callable types. Only new
       may instantiate the checked signature and access its result. */
    IR *ir = c->ir;
    Type signature = generic_signature(c, t->next, end, false, true);
    if (!signature || ir->narrowed[signature] || ir->assertion[signature])
      return decline(c);
    Type id = make(c, PULSEC_TK_NOMINAL, "generic constructor", LIMIT + ir->count, PULSEC_INVALID_ID, 0);
    if (id) {
      ir->constructor[id] = ir->deferred[id] = true;
      ir->constructor_signature[id] = signature;
    }
    return id;
  }
  Token *params = !c->project->lint && is(t, "new") ? t->next : t;
  if (is(params, "(") && more(params->next, end) && is(params->next, "=>")) {
    c->guard++;
    Type fn = function(c, params, params->next->next, end, false, true);
    c->guard--;
    if (fn && params != t)
      c->ir->constructor[fn] = true;
    return fn;
  }
  if (!c->project->lint && is(t, "{") && is(t->child, "[") && is(t->next, "[") &&
      is(t->child->next, ":")) {
    Token *value = t->child->next->next, *tail = t->next->next;
    if ((is(value, "keyof") && is(tail, "&") && is(tail->next, "string") && tail->next->next == end) ||
        (value->kind == TEMPLATE && tail == end))
      return mapped_row_keys(c, t->child, t->next);
  }
  if (!c->project->lint && is(t, "typeof") && t->next->kind == WORD && is(t->next->next, "extends") &&
      more(t->next->next, end)) {
    Token *bound = t->next->next->next;
    Type input = annotation(c, t, t->next->next);
    if (c->ir->kinds[input] != PULSEC_TK_RECORD || c->ir->incomplete[input])
      return decline(c);
    Token *question = type_delimiter(bound, end, "?");
    if (!more(question, end) || has_capture(bound, question, 0))
      return decline(c);
    Token *colon = conditional_colon(question->next, end);
    if (!more(colon, end))
      return decline(c);
    Type test = annotation(c, bound, question);
    Type yes = annotation(c, question->next, colon);
    Type no = annotation(c, colon->next, end);
    if (!test || !yes || !no || c->ir->kinds[test] != PULSEC_TK_RECORD || open_graph(c, input) || open_graph(c, test))
      return decline(c);
    return assignable(c->ir, input, test) ? yes : no;
  }
  if (!c->project->lint && (is(t, "(") || is(t, "{") || (t->kind == WORD && is(t->next, "[")))) {
    Token *ext = type_delimiter(t, end, "extends");
    if (more(ext, end) && more(ext->next, end)) {
      Token *question = type_delimiter(ext->next, end, "?");
      return match_conditional(c, annotation(c, t, ext), ext->next, question, end);
    }
  }
  if (!c->project->lint && t->kind == TEMPLATE && is(t->next, "extends") && more(t->next, end)) {
    Token *bound = t->next->next, *question = type_delimiter(bound, end, "?");
    Type input = template_type(c, t, true, BAD);
    if (!input || (!c->ir->literals[input] && !c->ir->deferred[input]))
      return decline(c);
    /* A template proven to extend K extends keyof D is a valid index
       only in the true branch and only for the same interpolations. */
    Token *first = t->parts, *second = first ? first->next : NULL;
    if (more(question, end) && c->ir->deferred[input] && second && !second->next && bound->next == question &&
        !more(first->child->next, NULL) && !more(second->child->next, NULL)) {
      Binding *keys = lookup(c, bound->text, true);
      if (keys && keys->type_param && c->ir->kinds[keys->type] == PULSEC_TK_TYPE_PARAM &&
          c->ir->b[keys->type] < c->ir->count && tagged(c->ir, c->ir->b[keys->type], KEY_TYPE)) {
        Context yes = *c;
        yes.key_template = t;
        yes.key_left = lookup(c, first->child->text, true);
        yes.key_right = lookup(c, second->child->text, true);
        yes.guarded_key = make(c, PULSEC_TK_TYPE_PARAM, t->text, c->ir->count, c->ir->b[keys->type], 0);
        Token *colon = conditional_colon(question->next, end);
        if (!yes.key_left || !yes.key_right || !yes.guarded_key || !colon ||
            !annotation(&yes, question->next, colon) || !annotation(c, colon->next, end))
          return decline(c);
        return deferred_conditional(c);
      }
    }
    return match_conditional(c, input, bound, question, end);
  }
  /* A singleton tuple suppresses distribution, even for never. */
  if (!c->project->lint && is(t, "[") && more(t->next, end) && is(t->next, "extends") && is(t->next->next, "[")) {
    Token *key = t->child, *test = t->next->next, *yes = test->next->next;
    Binding *slot = lookup(c, key->text, true);
    if (slot && slot->type_param && !more(key->next, NULL) && is(test->child, "unknown") &&
        !more(test->child->next, NULL) && is(test->next, "?")) {
      Token *colon = type_delimiter(yes, end, ":");
      if (more(colon, end) && is(colon->next, "never") && colon->next->next == end &&
          !more(type_delimiter(yes, colon, "?"), colon))
        return annotation(c, yes, colon);
    }
    if (is(test->next, "?") && !is(test->child, "never"))
      return match_conditional(c, annotation(c, t, t->next), test, test->next, end);
    if (!slot || !slot->type_param || more(key->next, NULL) || !is(test->child, "never") ||
        more(test->child->next, NULL) || !is(test->next, "?") || !is(yes, "true") ||
        !is(yes->next, ":") || !is(yes->next->next, "false") || yes->next->next->next != end)
      return decline(c);
    Type input = slot->type;
    if (c->ir->kinds[input] == PULSEC_TK_TYPE_PARAM || c->ir->projected_bound[input] || c->ir->deferred[input])
      return deferred_conditional(c);
    if (input != NEVER && input != ANY && input != UNKNOWN && !primitive_set(c->ir, input, 0))
      return decline(c);
    return scalar_literal(c, input == NEVER ? yes : yes->next->next);
  }
  /* Either operand order distinguishes any without distributing over T. */
  if (!c->project->lint && is(t, "0") && is(t->next, "extends") && is(t->next->next->next, "&")) {
    Token *left = t->next->next, *right = left->next->next, *yes = right->next->next;
    Token *param = is(left, "1") ? right : left;
    Binding *slot = lookup(c, param->text, true);
    if ((!is(left, "1") && !is(right, "1")) || !slot || !slot->type_param || !is(right->next, "?") ||
        !is(yes, "true") || !is(yes->next, ":") || !is(yes->next->next, "false") || yes->next->next->next != end)
      return decline(c);
    Type input = slot->type;
    if (c->ir->kinds[input] == PULSEC_TK_TYPE_PARAM)
      return deferred_conditional(c);
    if (input != ANY && input != UNKNOWN && !primitive_set(c->ir, input, 0))
      return decline(c);
    return scalar_literal(c, input == ANY ? yes : yes->next->next);
  }
  if (!c->project->lint && t->kind == WORD && is(t->next, "<") && more(t->next, end)) {
    Token *close = type_delimiter(t->next->next, end, ">");
    if (more(close, end) && more(close->next, end) && is(close->next, "extends") &&
        builtin_name(c, t, "Exclude") && builtin_name(c, close->next->next, "ReadonlyArray") &&
        is(close->next->next->next, "<") && is(close->next->next->next->next, "infer")) {
      Token *bound = close->next->next;
      Type input = annotation(c, t, close->next);
      return match_conditional(c, input, bound, type_delimiter(bound, end, "?"), end);
    }
    if (more(close, end) && more(close->next, end) && is(close->next, "extends") &&
        (is(close->next->next, "true") || is(close->next->next, "false")) && is(close->next->next->next, "?")) {
      Type input = annotation(c, t, close->next);
      if (!input || (c->ir->kinds[input] != PULSEC_TK_LITERAL && !c->ir->deferred[input] && input != BOOLEAN))
        return decline(c);
      return match_conditional(c, input, close->next->next, close->next->next->next, end);
    }
  }
  if (!c->project->lint && t->kind == WORD && is(t->next, "extends") && more(t->next, end)) {
    if (is(t, "undefined") || is(t, "null") || is(t, "unknown"))
      return constant_conditional(c, t, end);
    Binding *slot = lookup(c, t->text, true);
    if (!slot || !slot->type_param)
      return decline(c);
    return conditional_value(c, t, slot->type, end, 0);
  }
  int depth = 0;
  for (Token *n = t; more(n, end); n = n->next) {
    if (is(n, "<"))
      depth++;
    if (is(n, ">"))
      depth--;
    if (!depth && !c->project->lint && is(n, "&") && more(type_delimiter(n->next, end, "|"), end))
      continue;
    if (!depth && (is(n, "|") || is(n, "&"))) {
      Type left = annotation(c, t, n);
      Type right = annotation(c, n->next, end);
      if (!c->project->lint && is(n, "&") && left == STR && is(n->next, "{") &&
          !more(n->next->child, NULL) && !more(n->next->next, end) && right)
        return STR;
      if (!c->project->lint && is(n, "&") && right == STR) {
        if (c->ir->strings[left])
          return left;
        if (c->ir->kinds[left] == PULSEC_TK_TYPE_PARAM && c->ir->b[left] < c->ir->count &&
            tagged(c->ir, c->ir->b[left], KEY_TYPE))
          return project_bound(c, STR);
      }
      if (!c->project->lint && left && right && is(n, "|")) {
        if (left == NEVER || right == NEVER)
          return left == NEVER ? right : left;
        if ((left == STR && c->ir->strings[right]) || (right == STR && c->ir->strings[left]))
          return STR;
        if (left == ANY || right == ANY)
          return ANY;
        if (left == UNKNOWN || right == UNKNOWN)
          return UNKNOWN;
      }
      if (c->project->lint && is(n, "&") && left && right &&
          c->ir->kinds[left] == PULSEC_TK_FUNCTION && c->ir->kinds[right] == PULSEC_TK_RECORD &&
          !property(c->ir, right, "then"))
        return left;
      return pair(c, left, right, is(n, "&"));
    }
  }
  if (c->project->lint && is(t, "(") && is(t->child, "typeof") && t->child->next->kind == WORD &&
      !more(t->child->next->next, NULL) && more(t->next, end) && is(t->next, "[") &&
      is(t->next->child, "number") && !more(t->next->child->next, NULL) && !more(t->next->next, end)) {
    Binding *array = lookup(c, t->child->next->text, false);
    return array && c->ir->kinds[array->type] == PULSEC_TK_ARRAY ? c->ir->a[array->type] : BAD;
  }
  if (segmenter_name(c, t) && !more(t->next->next->next, end))
    return make(c, PULSEC_TK_NOMINAL, "Intl.Segmenter", INTL_SEGMENTER, PULSEC_INVALID_ID, 0);
  if (!c->project->lint && is(t, "Intl") && is(t->next, ".") && is(t->next->next, "LocalesArgument") &&
      !more(t->next->next->next, end) && !lookup(c, "Intl", true) && !lookup(c, "Intl", false) &&
      !lexical_declaration(c, t) && !type_owner(c->origin, t)) {
    Type locale = make(c, PULSEC_TK_NOMINAL, "Intl.Locale", INTL_LOCALE, PULSEC_INVALID_ID, 0);
    Type item = pair(c, STR, locale, false);
    return pair(c, pair(c, item, container(c, 0, item), false), UNDEFINED, false);
  }
  if (!c->project->lint && is(t, "typeof") && t->next->kind == WORD && is(t->next->next, ".") &&
      t->next->next->next->kind == WORD && is(t->next->next->next->next, ".")) {
    Binding *base = lookup(c, t->next->text, false);
    if (!base || base->mutable || base->refinement || base->type_only_value)
      return decline(c);
    Type path = base->type;
    for (Token *dot = t->next->next; more(dot, end); dot = dot->next->next) {
      if (!is(dot, ".") || !more(dot->next, end) || dot->next->kind != WORD ||
          c->ir->kinds[path] != PULSEC_TK_RECORD || !property(c->ir, path, dot->next->text))
        return decline(c);
      path = property_type(c, path, dot->next->text, false);
    }
    base->read = true;
    return path;
  }
  if (!c->project->lint && is(t, "typeof") && is(t->next, "Object") && is(t->next->next, ".") &&
      is(t->next->next->next, "prototype") && !more(t->next->next->next->next, end) &&
      !lookup(c, "Object", false) && !lexical_declaration(c, t->next) && !type_owner(c->origin, t->next))
    return make(c, PULSEC_TK_NOMINAL, "Object.prototype", OBJECT_PROTOTYPE, PULSEC_INVALID_ID, 0);
  if (!c->project->lint && is(t, "typeof") && t->next->kind == WORD && is(t->next->next, ".") &&
      t->next->next->next->kind == WORD && !more(t->next->next->next->next, end)) {
    Binding *base = lookup(c, t->next->text, false);
    if (!c->project->no_dom && is(t->next->next->next, "DOMException")) {
      Type object = base && !base->mutable && !base->refinement && !base->type_only_value ? base->type : BAD;
      if (!base && c->origin != c->m) {
        Token *source = t->next;
        Module *module = value_import(c->origin, &source);
        if (module) {
          Module *owner = check_source(c, module, &source, false);
          object = exported(c, owner, source, false);
        }
      }
      if (tagged(c->ir, object, GLOBAL_OBJECT) || (!base && global_object_name(c, t->next))) {
        if (base)
          base->read = true;
        return builtin_constructor(c, "typeof DOMException", DOM_EXCEPTION_CTOR);
      }
    }
    if (!base && !c->usage && !c->in_function && c->block == c->origin->tokens) {
      Token *decl = unique_declaration(c->origin->tokens, "const", t->next, false);
      if (decl && is(decl->next->next, ":") && c->depth < 48) {
        Token *start = decl->next->next->next, *stop = statement_end(decl, NULL);
        Type object = annotation(c, start, type_delimiter(start, stop, "="));
        if (c->ir->kinds[object] == PULSEC_TK_RECORD)
          return property_type(c, object, t->next->next->next->text, false);
        return decline(c);
      }
      if (decl && is(decl->next->next, "=")) {
        Token *object = decl->next->next->next;
        if (is(object, "{") && is(object->next, "as") && is(object->next->next, "const") &&
            object->next->next->next == statement_end(decl, NULL)) {
          Type found = BAD;
          for (Token *key = object->child; more(key, NULL);) {
            Token *item = key->next->next;
            if (key->kind != WORD || is(key, "__proto__") || !is(key->next, ":") || more(item->parts, NULL) ||
                (more(item->next, NULL) && !is(item->next, ",")) ||
                (item->kind != STRING && item->kind != NUMBER && !is(item, "true") && !is(item, "false")))
              return decline(c);
            if (is(key, t->next->next->next->text)) {
              if (found)
                return decline(c);
              found = item->kind == STRING ? literal_type(c, item, NULL) : scalar_literal(c, item);
            }
            key = item->next->next;
          }
          return found ? found : decline(c);
        }
      }
    }
    if (base && !base->mutable && !base->refinement && !base->type_only_value &&
        c->ir->kinds[base->type] == PULSEC_TK_INTERSECTION &&
        event_remainder(c->ir, c->ir->elements[c->ir->a[base->type]])) {
      base->read = true;
      return property_type(c, base->type, t->next->next->next->text, false);
    }
    if (base && !base->mutable && !base->refinement && !base->type_only_value && c->ir->kinds[base->type] == PULSEC_TK_RECORD) {
      Token text = {.text = format(c->scratch, "'%s'", t->next->next->next->text)};
      base->read = true;
      return indexed_value(c, base->type, literal_type(c, &text, NULL), 0);
    }
  }
  if (!c->project->lint && is(t, "-") && t->next->kind == NUMBER && !more(t->next->next, end))
    return negative_literal(c, t->next);
  if (!c->project->lint && is(t, "keyof")) {
    Token *space = t->next;
    if (space->kind == WORD && is(space->next, ".") && space->next->next->kind == WORD &&
        !more(space->next->next->next, end)) {
      Binding *binding = lookup(c, space->text, true);
      Module *owner = binding ? binding->module : type_owner(c->origin, space);
      if (owner && owner->declaration && !type_declaration(owner, space) &&
          namespace_interface(owner, space, space->next->next))
        return namespace_key_set(c, owner, space, space->next->next);
    }
    return key_set(c, annotation(c, space, end));
  }
  if (!c->project->lint && is(t, "readonly") && is(t->next, "[") && t->next->next == end) {
    Type tuple = annotation(c, t->next, end);
    if (c->ir->kinds[tuple] == PULSEC_TK_TYPE_PARAM)
      return decline(c);
    if (c->ir->kinds[tuple] == PULSEC_TK_UNION) {
      Token readonly = {.text = "Readonly"};
      return mapped_record(c, &readonly, tuple, BAD, 0);
    }
    if (tuple)
      c->ir->flags[tuple] |= PULSEC_FLAG_READONLY;
    return tuple;
  }
  if (!more(t->next, end)) {
    if (is(t, "("))
      return annotation(c, t->child, NULL);
    if (is(t, "{")) {
      c->guard++;
      Context nested_type = *c;
      nested_type.receiver = NULL;
      Type rec = record(&nested_type, t, false);
      c->guard--;
      return rec || !c->project->lint ? rec : projection(c, c->origin, t);
    }
    if (t->kind == TEMPLATE)
      return template_type(c, t, true, BAD);
    if (!c->project->lint && (t->kind == NUMBER || is(t, "true") || is(t, "false")))
      return scalar_literal(c, t);
    if (c->project->lint && (is(t, "true") || is(t, "false")))
      return is(t, "false") ? FALSE_TYPE : TRUE_TYPE;
    if (c->project->lint && t->kind == NUMBER)
      return NUMBER_TYPE;
    if (t->kind == STRING)
      return literal_type(c, t, NULL);
    if (is(t, "[")) {
      Type items[64];
      bool rest = false, middle = false, capture = false;
      unsigned count = 0, optional = 0;
      for (Token *p = t->child; more(p, NULL);) {
        Token *comma = type_delimiter(p, NULL, ",");
        if (count >= 64)
          return unmodeled(c);
        if (!c->project->lint && is(p, "...")) {
          if (optional)
            return decline(c);
          Token *item = p->next;
          if (item->kind == WORD && is(item->next, ":"))
            item = item->next->next;
          Type spread = annotation(c, item, comma);
          if (c->ir->kinds[spread] == PULSEC_TK_TUPLE && !c->ir->rest[spread]) {
            unsigned width = c->ir->b[spread];
            if (width > 64 - count)
              return decline(c);
            for (unsigned i = 0; i < width; i++)
              items[count++] = c->ir->elements[c->ir->a[spread] + i];
            p = comma->next;
            continue;
          }
          if (!rest && c->ir->mapped_array[spread]) {
            /* The item transform was checked in map_elements. Its concrete
               positions are only available when the alias is replayed. */
            Type slot = symbolic_index(c);
            if (!slot)
              return decline(c);
            items[count++] = slot;
            rest = middle = true;
            p = comma->next;
            continue;
          }
          if (!rest && c->ir->kinds[spread] == PULSEC_TK_TYPE_PARAM) {
            Type bound = c->ir->b[spread];
            if (c->captures && c->captures->tuple == t && is(item, "infer") && !c->captures->substitute) {
              Captures *set = c->captures;
              if (!set->count || set->names[set->count - 1] != item->next)
                return decline(c);
              set->rest_name = item->next;
              if (bound == PULSEC_INVALID_ID)
                c->ir->b[spread] = bound = container(c, 0, UNKNOWN);
              if (!array_constraint(c->ir, bound, 0))
                return decline(c);
              set->rest = count + 1;
              capture = true;
              items[count++] = spread;
            } else {
              if (!array_constraint(c->ir, bound, 0))
                return decline(c);
              if (!count && !more(comma->next, NULL))
                return spread;
              /* Keep an open spread opaque until the alias is instantiated. */
              items[count++] = indexed_value(c, spread, NUMBER_TYPE, 0);
              if (!items[count - 1])
                return decline(c);
              middle = true;
            }
            rest = true;
            p = comma->next;
            continue;
          }
          if (rest || c->ir->kinds[spread] != PULSEC_TK_ARRAY)
            return decline(c);
          items[count++] = c->ir->a[spread];
          rest = true;
          middle = more(comma->next, NULL);
          p = comma->next;
          continue;
        }
        if (c->project->lint && is(p, "...") && !count && more(comma->next, NULL)) {
          Type prefix = annotation(c, p->next, comma);
          int width = tuple_width(c->ir, prefix, 0);
          if (width < 0)
            return BAD;
          for (int i = 0; i < width; i++) {
            Type slot = tuple_slot(c, prefix, (unsigned)i, 0);
            if (!slot)
              return BAD;
            items[count++] = slot;
          }
          p = comma->next;
          continue;
        }
        if (c->project->lint && is(p, "...") && count == 1 && !more(comma->next, NULL)) {
          Token *a = t->child, *b = p->next;
          while (a->next != p && is(b, a->text) && !a->child && !b->child) {
            a = a->next;
            b = b->next;
          }
          if (is(a, ",") && a->next == p && is(b, "[") && !more(b->child, NULL) && b->next == comma)
            return container(c, 0, items[0]);
        }
        if (c->project->lint && is(p, "...") && count && !more(comma->next, NULL)) {
          Type spread = annotation(c, p->next, comma);
          if (c->ir->kinds[spread] != PULSEC_TK_ARRAY)
            return BAD;
          items[count++] = c->ir->a[spread];
          rest = true;
          break;
        }
        bool suffix = !c->project->lint && p->kind == WORD && is(p->next, "?") && is(p->next->next, ":");
        if (suffix) {
          if (rest)
            return decline(c);
          optional++;
          p = p->next->next->next;
        } else if (optional)
          return decline(c);
        else if (p->kind == WORD && is(p->next, ":"))
          p = p->next->next;
        Type item = annotation(c, p, comma);
        if (suffix)
          item = pair(c, item, UNDEFINED, false);
        if (!item && c->project->lint)
          item = make(c, PULSEC_TK_NOMINAL, "unresolved", OPAQUE, PULSEC_INVALID_ID, 0);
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
      Type tuple = make(c, PULSEC_TK_TUPLE, "tuple", start, count, count);
      if (tuple)
        ir->rest[tuple] = rest && !capture;
      /* The core tuple has a fixed width. Keep middle spreads opaque
         except for the universal element check against an array. */
      if (middle && tuple) {
        Type id = make(c, PULSEC_TK_NOMINAL, "variadic tuple", LIMIT + ir->count, PULSEC_INVALID_ID, 0);
        if (id) {
          ir->variadic_items[id] = tuple;
          ir->deferred[id] = true;
        }
        return id;
      }
      /* Each admissible length is a fixed tuple over the same prefix. */
      for (unsigned i = 1; i <= optional; i++) {
        Type prefix = make(c, PULSEC_TK_TUPLE, "tuple", start, count - i, count - i);
        tuple = pair(c, prefix, tuple, false);
      }
      return tuple;
    }
    if (!c->project->lint && is(t, "this") && c->receiver) {
      Type self = recursive_reference(c, c->receiver);
      if (self)
        c->ir->polymorphic[self] = true;
      return self;
    }
    Binding *shadow = lookup(c, t->text, true);
    if (shadow && c->usage)
      shadow->read = true;
    if (shadow && (shadow->payload || shadow->namespace_import))
      return decline(c);
    if (!c->project->lint && shadow && shadow->type_name)
      return open_instance(c, shadow, NULL, NULL);
    if (!c->project->lint && shadow && c->ir->aliases[shadow->type]) {
      GenericAlias *def = c->ir->aliases[shadow->type];
      if (def->pattern == TRANSPARENT)
        return open_instance(c, def->arms[0], NULL, NULL);
    }
    if (shadow && (c->ir->aliases[shadow->type] || tagged(c->ir, shadow->type, DECL_ONLY)))
      return unmodeled(c);
    if (shadow && (shadow->type || !c->project->lint))
      return shadow->type;
    if (c->project->lint && !shadow && !c->project->no_dom) {
      Type platform = platform_type(t);
      if (platform && !type_owner(c->origin, t))
        return platform;
    }
    if (c->project->lint && !shadow && is(t, "Function") && !type_owner(c->origin, t))
      return callable(c, ANY, NULL, 0);
    if (c->project->lint && !c->project->no_dom && !shadow && is(t, "MessagePort") && !type_owner(c->origin, t))
      return DOM_ELEMENT;
    if (c->project->lint && !c->project->no_dom && !shadow &&
        (is(t, "URL") || is(t, "URLSearchParams") || is(t, "FormData")) && !type_owner(c->origin, t))
      return web_object(c, t);
    if (c->project->disposable && !shadow &&
        (is(t, "Disposable") || is(t, "AsyncDisposable")) && !type_owner(c->origin, t))
      return make(c, PULSEC_TK_NOMINAL, t->text, is(t, "Disposable") ? DISPOSABLE : ASYNC_DISPOSABLE, PULSEC_INVALID_ID, 0);
    if (c->project->lint && !shadow && is(t, "PropertyDescriptor"))
      return make(c, PULSEC_TK_NOMINAL, t->text, DESCRIPTOR, PULSEC_INVALID_ID, 0);
    for (Type i = VOID; i < PARAM; i++)
      if (is(t, library.names[i])) {
        if (!c->project->lint && (i == READ_CONTROLLER || i == TRANSFORM_CONTROLLER))
          return decline(c);
        if (i >= TEXT_ENCODER && (shadow || type_owner(c->origin, t) ||
            (c->project->no_dom && i < BUFFER_TYPE)))
          return c->project->lint ? resolve_type(c, t, NULL, NULL) : unmodeled(c);
        return i;
      }
    if (!c->project->lint) {
      if (builtin_name(c, t, "WeakKey")) {
        /* Its full domain depends on the library version. Preserve the
           constraint without deciding membership of arbitrary symbols. */
        Type id = make(c, PULSEC_TK_NOMINAL, "WeakKey", WEAK_KEY, PULSEC_INVALID_ID, 0);
        if (id)
          c->ir->deferred[id] = true;
        return id;
      }
      if (builtin_name(c, t, "Generator"))
        return make(c, PULSEC_TK_NOMINAL, "Generator", GENERATOR_TYPE, PULSEC_INVALID_ID, UNKNOWN);
      if (builtin_name(c, t, "Function"))
        return make(c, PULSEC_TK_NOMINAL, "Function", FUNCTION_VALUE, PULSEC_INVALID_ID, 0);
      if (builtin_name(c, t, "TemplateStringsArray")) {
        IR *ir = c->ir;
        if (!ir->template_strings) {
          Type strings = container(c, 0, STR);
          if (!strings)
            return decline(c);
          ir->flags[strings] = PULSEC_FLAG_READONLY;
          Field length = {"length", NUMBER_TYPE, PULSEC_FLAG_READONLY, NULL};
          Field raw = {"raw", strings, PULSEC_FLAG_READONLY, &length};
          ir->template_strings = pair(c, strings, fields_record(c, &raw, "template properties"), true);
        }
        return ir->template_strings;
      }
      /* DOM型を区別し、未定義のメンバーを推測しない。 */
      if (!c->project->no_dom) {
        if (builtin_name(c, t, "CSSStyleDeclaration") || builtin_name(c, t, "SVGElement")) {
          unsigned tag = is(t, "SVGElement") ? DOM_SVG : CSS_STYLE;
          Type id = make(c, PULSEC_TK_NOMINAL, t->text, tag, PULSEC_INVALID_ID, 0);
          if (id)
            c->ir->deferred[id] = true;
          return id;
        }
        if (builtin_name(c, t, "ReadableStream") || builtin_name(c, t, "WritableStream"))
          return platform_type(t);
        if (builtin_name(c, t, "KeyUsage")) {
          static const char *const usages[] = {
            "decrypt", "deriveBits", "deriveKey", "encrypt", "sign", "unwrapKey", "verify", "wrapKey"
          };
          Type result = NEVER;
          for (unsigned i = 0; i < sizeof(usages) / sizeof(usages[0]); i++) {
            Token text = {.text = format(c->scratch, "'%s'", usages[i])};
            Type item = literal_type(c, &text, NULL);
            result = i ? pair(c, result, item, false) : item;
          }
          return result;
        }
        static const char *const elements[] = {
          "HTMLInputElement", "HTMLDivElement", "HTMLElement", "Element", "EventTarget", "Event",
          "AnimationEvent", "ClipboardEvent", "CompositionEvent", "DragEvent", "FocusEvent", "FormDataEvent",
          "InputEvent", "KeyboardEvent", "MouseEvent", "PointerEvent", "SecurityPolicyViolationEvent",
          "SubmitEvent", "TouchEvent", "TransitionEvent", "UIEvent", "WheelEvent", "PictureInPictureEvent"
        };
        _Static_assert(sizeof(elements) / sizeof(elements[0]) <= DOM_EVENT_REST - DOM_INPUT, "DOM event tags");
        for (unsigned i = 0; i < sizeof(elements) / sizeof(elements[0]); i++)
          if (is(t, elements[i]) && !type_owner(c->origin, t)) {
            Type id = make(c, PULSEC_TK_NOMINAL, elements[i], DOM_INPUT + i, PULSEC_INVALID_ID, 0);
            if (id)
              c->ir->deferred[id] = true;
            return id;
          }
      }
      static const char *const arrays[] = {
        "Int8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array",
        "Uint32Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array"
      };
      for (unsigned i = 0; i < sizeof(arrays) / sizeof(arrays[0]); i++)
        if (is(t, arrays[i]) && !type_owner(c->origin, t))
          return make(c, PULSEC_TK_NOMINAL, arrays[i], TYPED_ARRAY_BASE + i, PULSEC_INVALID_ID, 0);
      if (c->project->error_cause && builtin_name(c, t, "ErrorOptions"))
        return error_record(c, true);
      if ((is(t, "Error") || is(t, "TypeError") || is(t, "RangeError") || is(t, "SyntaxError")) &&
          !type_owner(c->origin, t))
        return make(c, PULSEC_TK_NOMINAL, t->text, ERROR_INSTANCE, PULSEC_INVALID_ID, 0);
      if (is(t, "DOMParser") && !c->project->no_dom && !type_owner(c->origin, t))
        return make(c, PULSEC_TK_NOMINAL, "DOMParser", DOM_PARSER, PULSEC_INVALID_ID, 0);
      if (is(t, "File") && !c->project->no_dom && !type_owner(c->origin, t))
        return make(c, PULSEC_TK_NOMINAL, "File", DOM_FILE, PULSEC_INVALID_ID, 0);
      if (is(t, "Blob") && !c->project->no_dom && !type_owner(c->origin, t))
        return make(c, PULSEC_TK_NOMINAL, "Blob", BLOB, PULSEC_INVALID_ID, 0);
      if (is(t, "PropertyKey") && !type_owner(c->origin, t))
        return pair(c, STR, pair(c, NUMBER_TYPE, SYMBOL_TYPE, false), false);
      Type value = named_type(c, c->origin, t, NULL, NULL);
      return value ? value : decline(c);
    }
    return resolve_type(c, t, NULL, NULL);
  }
  Token *tail = last(t, end);
  if (!c->project->lint && is(tail, "[") && more(tail->child, NULL)) {
    Context inner = *c;
    inner.projections++;
    if (c->origin->declaration && c->receiver && c->receiver->owner == c->origin &&
        is(t, c->receiver->name->text) && t->next == tail && tail->child->kind == STRING &&
        !more(tail->child->next, NULL) && !lookup(c, t->text, true))
      return default_member(&inner, c->receiver->name, tail->child);
    Type base = annotation(&inner, t, tail);
    Token *key = tail->child;
    if (key->kind == NUMBER && !more(key->next, NULL) && c->ir->kinds[base] == PULSEC_TK_TUPLE) {
      char *stop;
      unsigned long index = strtoul(key->text, &stop, 10);
      return !*stop && index < LIMIT && (index < c->ir->b[base] || c->ir->rest[base]) ? tuple_slot(c, base, (unsigned)index, 0) : decline(c);
    }
    Type index = annotation(&inner, key, NULL);
    /* Only a checked type-level key preserves an explicit any receiver. */
    if (base == ANY && index != NEVER && (index == ANY || c->ir->strings[index] || dynamic_index_key(c->ir, index, 0)))
      return base;
    if (index && c->key_template && key->kind == TEMPLATE && !more(key->next, NULL) &&
        is(key, c->key_template->text) && lookup(c, c->key_left->name, true) == c->key_left &&
        lookup(c, c->key_right->name, true) == c->key_right)
      index = c->guarded_key;
    return indexed_value(c, base, index, 0);
  }
  if (c->project->lint && is(tail, "[") && tail->child->kind == STRING && !more(tail->child->next, NULL)) {
    Type lit = literal_type(c, tail->child, NULL);
    const char *kname = lit && c->ir->kinds[lit] == PULSEC_TK_LITERAL ? c->ir->names[lit] : NULL;
    if (kname) {
      Type base = annotation(c, t, tail);
      if (base) {
        Type prop = property(c->ir, base, kname);
        if (!prop && (c->ir->projections[base] || c->ir->kinds[base] == PULSEC_TK_INTERSECTION ||
                      c->ir->kinds[base] == PULSEC_TK_UNION)) {
          Token ktok = {.kind = WORD, .text = kname};
          prop = projected_member(c, base, &ktok, 0);
        }
        if (prop)
          return prop;
      }
    }
  }
  if (is(tail, "[") && tail->child->kind == END) {
    if (!c->project->lint && is(t, "readonly")) {
      Type array = container(c, 0, annotation(c, t->next, tail));
      if (array)
        c->ir->flags[array] = PULSEC_FLAG_READONLY;
      return array;
    }
    c->guard++;
    Type element = annotation(c, t, tail);
    c->guard--;
    if (!element && c->project->lint)
      return container(c, 0, make(c, PULSEC_TK_NOMINAL, "unresolved", OPAQUE, PULSEC_INVALID_ID, 0));
    return container(c, 0, element);
  }
  if (is(t->next, "<") && is(tail, ">")) {
    Token *arg = t->next->next;
    Binding *alias = lookup(c, t->text, true);
    if (alias) {
      if (alias->payload)
        return payload_instance(c, alias, arg, tail, NULL);
      if (!c->project->lint && alias->module && alias->open_params)
        return open_instance(c, alias, arg, tail);
      if (!c->project->lint && c->ir->aliases[alias->type]) {
        GenericAlias *def = c->ir->aliases[alias->type];
        Token *comma = type_delimiter(arg, tail, ",");
        if (def->pattern == TRANSPARENT)
          return open_instance(c, def->arms[0], arg, tail);
        if (def->pattern == PAYLOAD_UNION) {
          Type a = payload_instance(c, def->arms[0], arg, tail, NULL);
          Type b = payload_instance(c, def->arms[1], arg, tail, NULL);
          Type family = pair(c, a, b, false);
          if (family)
            c->ir->receiver_target[family] = def->name;
          return family;
        }
        if (def->pattern == BINARY || def->pattern == SHARED_KEYS) {
          if (comma == tail || type_delimiter(comma->next, tail, ",") != tail)
            return decline(c);
          Type a = annotation(c, arg, comma), b = annotation(c, comma->next, tail);
          if (!a || !b || a == PARAM || b == PARAM)
            return decline(c);
          if (def->pattern == SHARED_KEYS)
            return common_fields(c, a, b);
          return evaluate_alias(c, def->expression, def->expression, (TypeArgs){{a, b}}, 0);
        }
        if (comma != tail)
          return decline(c);
        return instantiate(c, def, annotation(c, arg, tail), 0);
      }
      if (!c->project->lint)
        return unmodeled(c);
      Type family = class_union(c, alias, arg);
      return family ? family : resolve_type(c, t, arg, tail);
    }
    if (!c->project->lint) {
      Type value = named_type(c, c->origin, t, arg, tail);
      if (value)
        return value;
    }
    if (!c->project->lint && (is(t, "WeakSet") || is(t, "WeakMap")) && !type_owner(c->origin, t)) {
      bool map = is(t, "WeakMap");
      if (!is(arg, "WeakKey") && !is(arg, "any")) {
        Token *comma = type_delimiter(arg, tail, ",");
        if (map ? comma == tail || type_delimiter(comma->next, tail, ",") != tail : comma != tail)
          return decline(c);
        IR *ir = c->ir;
        Type key = annotation(c, arg, comma), item = map ? annotation(c, comma->next, tail) : BAD;
        Type bound = ir->kinds[key] == PULSEC_TK_TYPE_PARAM ? ir->b[key] : key;
        if (!key || (map && !item) || bound >= ir->count || (bound != OBJECT && !tagged(ir, bound, WEAK_KEY) && !array_type(ir, bound) &&
            !(ir->kinds[bound] == PULSEC_TK_RECORD && ir->b[bound] && assignable(ir, bound, OBJECT))))
          return decline(c);
        /* Only maps have a payload. Neither weak collection is iterable. */
        for (Type id = FIRST_LOCAL; id < ir->count; id++)
          if (ir->weak_key[id] == key && ir->weak_value[id] == item)
            return id;
        Type id = make(c, PULSEC_TK_NOMINAL, t->text, LIMIT + ir->count, PULSEC_INVALID_ID, 0);
        if (id) {
          ir->weak_key[id] = key;
          ir->weak_value[id] = item;
        }
        return id;
      }
      if ((!is(arg, "WeakKey") && !is(arg, "any")) || type_owner(c->origin, arg) || lookup(c, arg->text, true) ||
          (map ? !is(arg->next, ",") || !is(arg->next->next, "any") || arg->next->next->next != tail
               : arg->next != tail))
        return decline(c);
      unsigned tag = is(arg, "any") ? (map ? WEAK_MAP_ANY : WEAK_SET_ANY) : (map ? WEAK_MAP : WEAK_SET);
      return make(c, PULSEC_TK_NOMINAL, t->text, tag, PULSEC_INVALID_ID, 0);
    }
    if (!c->project->lint && builtin_name(c, t, "FlatArray"))
      return flat_array(c, arg, tail);
    if (!c->project->lint && (is(t, "Exclude") || is(t, "Extract") || is(t, "NonNullable") ||
        is(t, "Awaited") || is(t, "ReturnType") || is(t, "Parameters") || is(t, "NoInfer") ||
        is(t, "ConstructorParameters") || is(t, "InstanceType")))
      return utility_type(c, t, arg, tail);
    if (c->project->lint && !c->project->no_dom && platform_type(t) >= READ_STREAM &&
        platform_type(t) <= STREAM_WRITER && !type_owner(c->origin, t) && type_delimiter(arg, tail, ",") == tail)
      return platform_type(t);
    if (c->project->lint && !c->project->no_dom &&
        (is(t, "ReadableStreamDefaultController") || is(t, "TransformStreamDefaultController")) &&
        !type_owner(c->origin, t) && type_delimiter(arg, tail, ",") == tail)
      return is(t, "ReadableStreamDefaultController") ? READ_CONTROLLER : TRANSFORM_CONTROLLER;
    if (c->project->lint && (is(t, "AsyncIterableIterator") || is(t, "AsyncIterable") ||
        is(t, "AsyncIterator") || is(t, "AsyncGenerator")) && !type_owner(c->origin, t)) {
      Token *comma = type_delimiter(arg, tail, ",");
      Type item = annotation(c, arg, comma);
      Type completion = comma == tail && is(t, "AsyncIterableIterator") ? ANY : BAD;
      if (comma != tail)
        completion = annotation(c, comma->next, type_delimiter(comma->next, tail, ","));
      return make(c, PULSEC_TK_NOMINAL, t->text, is(t, "AsyncIterable") ? ASYNC_ITERABLE : ASYNC_ITERATOR,
                  completion, item);
    }
    if (!c->project->lint && is(t, "IteratorResult") && !type_owner(c->origin, t)) {
      Token *comma = type_delimiter(arg, tail, ",");
      if (comma == tail || type_delimiter(comma->next, tail, ",") != tail)
        return decline(c);
      Type item = annotation(c, arg, comma), completion = annotation(c, comma->next, tail);
      return iterator_result(c, item, completion);
    }
    if (!c->project->lint && c->project->iterator_helpers && is(t, "IteratorObject") && !type_owner(c->origin, t)) {
      Token *comma = type_delimiter(arg, tail, ",");
      if (comma == tail || !is(comma->next, "undefined") || comma->next->next != tail)
        return decline(c);
      Type item = annotation(c, arg, comma);
      return item ? make(c, PULSEC_TK_NOMINAL, t->text, ITERATOR_OBJECT, PULSEC_INVALID_ID, item) : decline(c);
    }
    if (!c->project->lint && !type_owner(c->origin, t)) {
      /* Explicit completion and next-input types are part of the identity. */
      static const struct { const char *name; unsigned tag; } protocols[] = {
        {"ArrayLike", ARRAY_LIKE}, {"Iterable", ITERABLE}, {"AsyncIterable", ASYNC_ITERABLE_TYPE},
        {"Iterator", ITERATOR_TYPE}, {"AsyncIterator", ASYNC_ITERATOR_TYPE},
        {"IterableIterator", ITERABLE_ITERATOR_TYPE}, {"AsyncIterableIterator", ASYNC_ITERABLE_ITERATOR_TYPE},
        {"Generator", GENERATOR_TYPE}, {"AsyncGenerator", ASYNC_GENERATOR_TYPE}
      };
      for (unsigned i = 0; i < sizeof(protocols) / sizeof(protocols[0]); i++)
        if (is(t, protocols[i].name)) {
          Token *comma = type_delimiter(arg, tail, ",");
          if (comma != tail) {
            if (protocols[i].tag == ARRAY_LIKE || lookup(c, t->text, true))
              return decline(c);
            return protocol_type(c, t, protocols[i].tag, arg, comma, tail);
          }
          Type item = annotation(c, arg, tail);
          return item ? make(c, PULSEC_TK_NOMINAL, t->text, protocols[i].tag, PULSEC_INVALID_ID, item) : decline(c);
        }
      if (is(t, "ThisType") && type_delimiter(arg, tail, ",") == tail && annotation(c, arg, tail))
        return fields_record(c, NULL, "ThisType");
    }
    if (c->project->lint && is(t, "Iterator") && !type_owner(c->origin, t))
      return make(c, PULSEC_TK_NOMINAL, "Iterator", ITERATOR, PULSEC_INVALID_ID, 0);
    if (!c->project->lint && builtin_name(c, t, "Uint8Array") && builtin_name(c, arg, "ArrayBuffer") &&
        arg->next == tail && annotation(c, arg, tail) == BUFFER_TYPE)
      return make(c, PULSEC_TK_NOMINAL, "Uint8Array<ArrayBuffer>", BUFFER_BYTES, PULSEC_INVALID_ID, 0);
    if (c->project->lint && is(t, "Uint8Array") && !type_owner(c->origin, t) &&
        is(arg, "ArrayBuffer") && arg->next == tail)
      return BYTES;
    if (c->project->lint && is(t, "Set") && type_declaration(c->origin, t))
      return resolve_type(c, t, arg, tail);
    if (c->project->lint && is(t, "InstanceType") && !type_owner(c->origin, t) &&
        !lookup(c, t->text, true) && is(arg->next, "[") && arg->next->next == tail &&
        arg->next->child->kind == STRING && !more(arg->next->child->next, NULL)) {
      Binding *param = lookup(c, arg->text, true);
      Type literal = literal_type(c, arg->next->child, NULL);
      if (!param || !param->bound || !literal)
        return BAD;
      Token key = {.kind = WORD, .text = c->ir->names[literal]};
      Type ctor = projected_member(c, param->bound, &key, 0);
      return c->ir->constructor[ctor] ? returns(c->ir, ctor) : BAD;
    }
    if (c->project->lint && is(t, "ReturnType") && is(arg, "typeof") &&
        arg->next->kind == WORD && !type_owner(c->origin, t) && !lookup(c, t->text, true)) {
      Token *name = arg->next, *rest = name->next;
      if (is(rest, "<") && rest != tail)
        rest = type_delimiter(rest->next, tail, ">")->next;
      Binding *fn = lookup(c, name->text, false);
      Type result = fn && !fn->mutable ? returns(c->ir, fn->type) : BAD;
      return rest == tail && (c->ir->kinds[result] == PULSEC_TK_RECORD ||
          (c->ir->kinds[result] == PULSEC_TK_NOMINAL && c->ir->a[result] == CALLBACK_RESULT)) ? result : BAD;
    }
    if (c->project->lint && is(t, "ReturnType"))
      return returns(c->ir, annotation(c, arg, tail));
    if (is(t, "Lowercase") || is(t, "Uppercase") || is(t, "Capitalize") || is(t, "Uncapitalize")) {
      if (arg->kind == STRING && arg->next == tail)
        return literal_type(c, arg, t->text);
      return transform(c, annotation(c, arg, tail), t->text, 0);
    }
    if (c->project->lint && !c->project->no_dom && is(t, "NodeListOf") && !type_owner(c->origin, t) &&
        is(arg, "ChildNode") && arg->next == tail && !type_owner(c->origin, arg) && !lookup(c, arg->text, true))
      return container(c, 0, DOM_ELEMENT);
    if (!c->project->lint && builtin_name(c, t, "ReadonlySet")) {
      Type item = annotation(c, arg, tail);
      Type id = item ? make(c, PULSEC_TK_NOMINAL, t->text, READONLY_SET, PULSEC_INVALID_ID, item) : BAD;
      if (id)
        c->ir->deferred[id] = true;
      return id;
    }
    bool readonly_map = !c->project->lint && builtin_name(c, t, "ReadonlyMap");
    if (readonly_map || is(t, "Map") || (c->project->lint && is(t, "WeakMap"))) {
      Token *comma = type_delimiter(arg, tail, ",");
      if (!is(comma, ","))
        return unmodeled(c);
      Type key = annotation(c, arg, comma), value = annotation(c, comma->next, tail);
      IR *ir = c->ir;
      /* Resolve a forward ReturnType only at reads in the same lexical
         environment. An earlier read or a shadow cannot use this result. */
      Token *rhs = comma->next;
      if (c->project->lint && !value && is(t, "Map") && is(rhs, "ReturnType") && is(rhs->next, "<") &&
          is(rhs->next->next, "typeof") && !type_owner(c->origin, rhs) && !lookup(c, rhs->text, true)) {
        Token *name = rhs->next->next->next;
        if (name->kind == WORD && is(name->next, ">") && name->next->next == tail && !lookup(c, name->text, false)) {
          Token *decl = NULL;
          for (Token *d = c->block; more(d, NULL); d = d->next)
            if (is(d, "function") && is(d->next, name->text)) {
              if (decl)
                return BAD;
              decl = d->next;
            }
          if (decl && is(decl->next, "(") && is(decl->next->next, "{")) {
            value = make(c, PULSEC_TK_NOMINAL, "forward result", OPAQUE, PULSEC_INVALID_ID, 0);
            if (value)
              c->ir->generic[value] = decl;
          }
        }
      }
      if (c->project->lint && (!key || !value))
        return container(c, MAP, UNKNOWN);
      if (!key || !value || ir->ne > LIMIT - 2)
        return unmodeled(c);
      unsigned first = ir->ne;
      ir->elements[ir->ne++] = key;
      ir->elements[ir->ne++] = value;
      Type entries = make(c, PULSEC_TK_TUPLE, "tuple", first, 2, 2);
      if (readonly_map) {
        Type id = entries ? make(c, PULSEC_TK_NOMINAL, t->text, READONLY_MAP, PULSEC_INVALID_ID, entries) : BAD;
        if (id)
          ir->deferred[id] = true;
        return id;
      }
      Type map = container(c, MAP, entries);
      if (map && c->project->lint)
        ir->generic[map] = t;
      return map;
    }
    if (!c->project->lint && is(t, "Record") && !is(arg, "string")) {
      Token *comma = type_delimiter(arg, tail, ",");
      if (comma == tail)
        return decline(c);
      Type keys = annotation(c, arg, comma);
      Type value = annotation(c, comma->next, tail);
      if (value && (c->ir->kinds[keys] == PULSEC_TK_TYPE_PARAM || tagged(c->ir, keys, KEY_TYPE) ||
                    (is(arg, "PropertyKey") && arg->next == comma && !lookup(c, arg->text, true) &&
                     !type_owner(c->origin, arg))) &&
          property_keys(c->ir, keys, 0))
        return mapped_record(c, t, value, keys, 0);
      return selected_record(c, t, BAD, keys, value);
    }
    if (is(t, "Record") && (is(arg, "string") || c->project->lint)) {
      Token *comma = type_delimiter(arg, tail, ",");
      if (comma == tail || type_delimiter(comma->next, tail, ",") != tail)
        return unmodeled(c);
      Type value = annotation(c, comma->next, tail);
      /* A computed key may include "then". Project only invariant array
         values, which cannot supply a callable member under that key. */
      if (!c->project->lint && is(arg->next, "|") && is(arg->next->next, "number") && arg->next->next->next == comma)
        return string_dictionary(c, value);
      if (comma != arg->next && (!c->project->lint || !array_type(c->ir, value)))
        return unmodeled(c);
      return string_dictionary(c, value);
    }
    if (is(t, "PromiseLike") && !c->project->lint) {
      Type item = annotation(c, arg, tail);
      if (!promise_like_payload(c->ir, item, 0) || type_owner(c->origin, t) || lookup(c, t->text, true))
        return decline(c);
      return container(c, PROMISE_LIKE, item);
    }
    if ((is(t, "Promise") || is(t, "PromiseLike")) && !type_owner(c->origin, t) && !lookup(c, t->text, true)) {
      Type item = annotation(c, arg, tail);
      return container(c, PROMISE, !item && c->project->lint ? UNKNOWN : item);
    }
    if (is(t, "Array") || is(t, "ReadonlyArray") || is(t, "Set") || (c->project->lint && is(t, "WeakSet"))) {
      bool guarded = !c->project->lint && !is(t, "Set");
      c->guard += guarded;
      Type item = annotation(c, arg, tail);
      c->guard -= guarded;
      if (!item && c->project->lint && is(t, "Set"))
        item = UNKNOWN;
      Type id = container(c, is(t, "Set") || is(t, "WeakSet") ? SET : 0, item);
      if (id && is(t, "ReadonlyArray"))
        c->ir->flags[id] = PULSEC_FLAG_READONLY;
      return id;
    }
    if (is(t, "Partial") || is(t, "Required") || is(t, "Readonly") || is(t, "Pick") || is(t, "Omit")) {
      Token *comma = type_delimiter(arg, tail, ",");
      Type base = annotation(c, arg, comma);
      IR *ir = c->ir;
      if (c->project->lint && is(t, "Pick") && comma != tail && comma->next->kind == STRING &&
          comma->next->next == tail && ir->projections[base] && !type_owner(c->origin, t) &&
          !lookup(c, t->text, true)) {
        Type literal = literal_type(c, comma->next, NULL);
        if (!literal || eq(ir->names[literal], "then"))
          return BAD;
        Token key = {.kind = WORD, .text = ir->names[literal]};
        Type value = projected_member(c, base, &key, 0);
        Field field = {key.text, value, false, NULL};
        return value ? fields_record(c, &field, "Pick") : BAD;
      }
      if (c->project->lint && is(t, "Pick") && comma != tail && ir->projections[base] &&
          !type_owner(c->origin, t) && !lookup(c, t->text, true))
        return filter_projection(c, base, comma->next, tail, true);
      if (c->project->lint && is(t, "Omit") && comma != tail && ir->kinds[base] != PULSEC_TK_RECORD &&
          !type_owner(c->origin, t) && !lookup(c, t->text, true))
        return filter_projection(c, base, comma->next, tail, false);
      if (c->project->lint && is(t, "Readonly") && comma == tail && array_type(ir, base) &&
          !type_owner(c->origin, t) && !lookup(c, t->text, true))
        return base;
      if (c->project->lint && is(t, "Partial") && comma == tail &&
          (ir->projections[base] || (ir->kinds[base] == PULSEC_TK_NOMINAL &&
           (ir->a[base] == DISPOSABLE || ir->a[base] == ASYNC_DISPOSABLE))) &&
          !type_owner(c->origin, t) && !lookup(c, t->text, true))
        return base;
      bool select = is(t, "Pick") || is(t, "Omit");
      if (!c->project->lint) {
        if (select != (comma != tail))
          return decline(c);
        return mapped_record(c, t, base, select ? annotation(c, comma->next, tail) : BAD, 0);
      }
      if (ir->kinds[base] != PULSEC_TK_RECORD)
        return unmodeled(c);
      unsigned start = ir->np;
      if ((select && (!is(comma, ",") || comma->next->kind != STRING ||
                      (is(t, "Pick") && comma->next->next != tail))) || (!select && comma != tail))
        return unmodeled(c);
      bool found = false;
      for (unsigned i = ir->a[base]; i < ir->a[base] + ir->b[base]; i++) {
        if (select) {
          bool hit = false;
          for (Token *key = comma->next; more(key, tail);) {
            if (key->kind != STRING || strchr(key->text, '\\'))
              return unmodeled(c);
            size_t n = strlen(key->text);
            hit |= n >= 2 && strlen(ir->key_names[i]) == n - 2 && !strncmp(key->text + 1, ir->key_names[i], n - 2);
            key = key->next;
            if (key != tail) {
              if (!is(key, "|") || key->next == tail)
                return unmodeled(c);
              key = key->next;
            }
          }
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
    if (c->project->lint)
      return resolve_type(c, t, arg, tail);
  }
  return unmodeled(c);
}
static Type annotation(Context *c, Token *t, Token *end) {
  if (c->depth >= 64 || ++c->ir->visits > c->ir->visit_limit)
    return decline(c);
  c->depth++;
  Type id = read_type(c, t, end);
  c->depth--;
  return id;
}

/* A mapped parameter over a free type variable has no statically
   known keys. Keep this fact local to the body, never to a call result. */
static bool open_table_parameter(Context *c, Token *name, Token *end) {
  Token *arg = name->next->next;
  if (!is(name->next, "<") || arg->kind != WORD || !is(arg->next, ">") || arg->next->next != end)
    return false;
  Binding *input = lookup(c, arg->text, true);
  if (!input || !input->free_parameter || lookup(c, "ThisType", true) || type_owner(c->origin, name) != c->origin)
    return false;
  Token *alias = type_declaration(c->origin, name);
  if (!is(alias, "type") || !is(alias->next->next, "<"))
    return false;
  Token *param = alias->next->next->next, *body = param->next->next->next;
  if (param->kind != WORD || !is(param->next, ">") || !is(param->next->next, "=") || !is(body, "{") ||
      !is(body->child, "[") || !is(body->child->next, "?") || !is(body->child->next->next, ":"))
    return false;
  Token *key = body->child->child, *marker = body->next->next;
  return key->kind == WORD && is(key->next, "in") && is(key->next->next, "keyof") &&
         is(key->next->next->next, param->text) && !more(key->next->next->next->next, NULL) &&
         !more(find(body->child, NULL, ";")->next, NULL) && !more(find(body->child, NULL, ","), NULL) &&
         is(body->next, "&") && is(marker, "ThisType") && !type_owner(c->origin, marker) &&
         is(marker->next, "<") && is(marker->next->next, param->text) && is(marker->next->next->next, ">") &&
         marker->next->next->next->next == statement_end(alias, NULL);
}

static void destructure(Context *, Token *, Type);
static void nested(Context *, Token *, Token *);

static bool read_parameters(Context *inner, Token *params, Type *args, unsigned *count, unsigned *optional, bool defaults, Type context) {
  if (!is(params, "("))
    return false;
  for (Token *p = params->child; more(p, NULL);) {
    if (*count == 32)
      return false;
    bool rest = is(p, "...");
    if (rest)
      p = p->next;
    Token *comma = type_delimiter(p, NULL, ",");
    Token *colon = p->next;
    bool opt = is(colon, "?");
    if (opt) {
      (*optional)++;
      colon = colon->next;
    }
    Token *init = type_delimiter(colon, comma, "=");
    if (!inner->project->lint && !rest && !opt && *optional && init == comma)
      return false;
    Type type = is(colon, ":") ? annotation(inner, colon->next, init) : BAD;
    if (context && !rest && !opt && colon == comma && p->kind == WORD && !is(p, "this") &&
        *count < inner->ir->b[context]) {
      type = inner->ir->elements[inner->ir->a[context] + *count];
      if (type == ANY || type == PARAM)
        return false;
    }
    bool open_table = false;
    if (!type && inner->project->lint && is(colon, ":")) {
      Token *name = colon->next, *index = name->next;
      open_table = open_table_parameter(inner, name, init);
      if (is(index, "[") && index->next == init && is(index->child, "typeof") &&
          index->child->next->kind == WORD && !more(index->child->next->next, NULL)) {
        Binding *base = lookup(inner, name->text, true);
        Binding *key = lookup(inner, index->child->next->text, false);
        if (base && base->free_parameter && key && key->loop_key && is(params->child, "this"))
          type = UNKNOWN;
      }
    }
    if (!inner->project->lint && is(p, "{") && !rest && !opt && is(init, "=") && is(init->next, "{") &&
        !more(init->next->child, NULL) && init->next->next == comma && inner->ir->kinds[type] == PULSEC_TK_RECORD) {
      if (inner->usage || !is(signature_end(params->next, NULL), "{") || !more(p->child, NULL))
        return false;
      for (unsigned i = inner->ir->a[type]; i < inner->ir->a[type] + inner->ir->b[type]; i++)
        if (!(inner->ir->prop_flags[i] & PULSEC_FLAG_OPTIONAL))
          return false;
      for (Token *key = p->child; more(key, NULL);) {
        Token *next = key->next;
        if (is(next, "=") && (is(next->next, "true") || is(next->next, "false") || next->next->kind == STRING))
          next = next->next->next;
        if (key->kind != WORD || (more(next, NULL) && !is(next, ",")))
          return false;
        key = next->next;
      }
      destructure(inner, p, type);
      args[(*count)++] = type;
      (*optional)++;
      p = comma->next;
      continue;
    }
    Token *literal = is(init, "=") ? init->next : NULL;
    bool asserted = !inner->project->lint && literal && literal->kind == NUMBER &&
                    is(literal->next, "as") && literal->next->next->kind == WORD && literal->next->next->next == comma;
    if (is(init, "=") && (init == colon || (defaults && type && asserted)) && !rest && !opt) {
      if (!inner->project->lint && !defaults && !is(signature_end(params->next, NULL), "{"))
        return false;
      if (asserted) {
        Binding *slot = lookup(inner, literal->next->next->text, true);
        if (!slot || !slot->type_param || (type && type != slot->type) ||
            inner->ir->kinds[slot->type] != PULSEC_TK_TYPE_PARAM || inner->ir->b[slot->type] != NUMBER_TYPE ||
            expression(inner, literal, literal->next) != NUMBER_TYPE)
          return false;
        type = slot->type;
        (*optional)++;
      } else {
        type = expression(inner, init->next, comma);
        if (!inner->project->lint) {
          if (type != STR && type != BOOLEAN && type != NUMBER_TYPE && type != BIGINT)
            return false;
          (*optional)++;
        }
      }
    } else if (!inner->project->lint && defaults && type && is(init, "=") && !rest && !opt) {
      Token *value = init->next;
      if (value->next != comma || is(value, p->text) || mentions(comma->next, NULL, value) ||
          (value->kind != WORD && value->kind != STRING && value->kind != NUMBER))
        return false;
      Type initial = expression(inner, value, comma);
      bool literal_union = inner->ir->kinds[type] == PULSEC_TK_UNION &&
          ((value->kind == NUMBER && initial == NUMBER_TYPE && assignable(inner->ir, scalar_literal(inner, value), type)) ||
           (value->kind == STRING && initial == STR && assignable(inner->ir, literal_type(inner, value, NULL), type)));
      if (!initial || (!literal_union && initial != type && !(type >= BOOLEAN && type <= STR && assignable(inner->ir, initial, type))))
        return false;
      (*optional)++;
    } else if (!inner->project->lint && (!type || init != comma))
      return false;
    if (!inner->project->lint && rest) {
      IR *ir = inner->ir;
      bool open_array = ir->kinds[type] == PULSEC_TK_TYPE_PARAM && array_constraint(ir, ir->b[type], 0);
      bool capture = inner->captures && is(colon->next, "infer") && ir->kinds[type] == PULSEC_TK_TYPE_PARAM;
      if (opt || more(comma, NULL) || (!array_type(ir, type) && !open_array && !capture && !ir->parameter_tuple[type] && type != ANY))
        return false;
      (*optional)++;
    }
    if (opt && type && (inner->project->lint || type != UNKNOWN))
      type = pair(inner, type, UNDEFINED, false);
    /* 配列・入れ子・改名の分割パターンや、修飾子の付いた仮引数は一部の名前を束縛しない。 */
    if (is(p, "[") || (p->kind == WORD && p->next->kind == WORD))
      inner->opaque_names = true;
    else if (is(p, "{"))
      for (Token *key = p->child; more(key, NULL); key = key->next)
        if (is(key, ":") || is(key, "{") || is(key, "["))
          inner->opaque_names = true;
    if (inner->project->lint && is(p, "{") && type) {
      for (Token *key = p->child; more(key, NULL); key = find(key, NULL, ",")->next)
        bind(inner, key, projected_member(inner, type, key, 0), false, false);
    }
    if (!type && inner->project->lint)
      type = is(colon, ":") ? make(inner, PULSEC_TK_NOMINAL, "unresolved", OPAQUE, PULSEC_INVALID_ID, 0) : UNKNOWN;
    if (inner->project->lint && is(p, "this") && !*count && is(colon, ":")) {
      inner->self = type;
      p = comma->next;
      continue;
    }
    args[(*count)++] = type;
    bool writable = !inner->project->lint && defaults && (type == NUMBER_TYPE || type == STR || type == BIGINT);
    Binding *arg = bind(inner, p, type, false, writable);
    if (arg) {
      arg->open_table = open_table;
      arg->annotated = is(colon, ":");
      Type plain = without_undefined(inner->ir, type);
      arg->optional_number = defaults && opt && (plain == NUMBER_TYPE || plain == BIGINT);
    }
    if (arg && type == PARAM && is(colon, ":") && colon->next->next == comma) {
      Binding *param = lookup(inner, colon->next->text, true);
      if (param) {
        arg->bound = param->bound;
        arg->free_parameter = param->free_parameter;
      }
    }
    if (inner->project->lint) {
      if (is(init, "="))
        nested(inner, init->next, comma);
      if (is(p, "{") || is(p, "["))
        nested(inner, p->child, NULL);
    }
    p = comma->next;
  }
  return true;
}

static bool parameters(Context *inner, Token *params, Type *args, unsigned *count, unsigned *optional) {
  return read_parameters(inner, params, args, count, optional, false, BAD);
}

static void fallthrough(Context *c, Token *at, Type result, bool annotated, bool saw_return) {
  if (result == VOID)
    return;
  if (!c->project->implicit_returns || !at || !result || result == NEVER || c->generator) {
    unmodeled(c);
    return;
  }
  if (result == ANY || result == UNDEFINED ||
      (c->ir->kinds[result] == PULSEC_TK_UNION && assignable(c->ir, VOID, result)))
    return;
  if (annotated && !saw_return)
    diagnostic(c, at, 2355, NULL, "A function whose declared type is neither 'undefined', 'void', nor 'any' must return a value.");
  else if (annotated && !assignable(c->ir, UNDEFINED, result))
    diagnostic(c, at, 2366, NULL, "Function lacks ending return statement and return type does not include 'undefined'.");
  else
    diagnostic(c, at, 7030, NULL, "Not all code paths return a value.");
}

static Type function(Context *c, Token *params, Token *result, Token *end, bool async, bool signature) {
  Context inner = *c;
  inner.scope = c->env;
  if (!c->project->lint)
    inner.self = c->method_self;
  inner.method_self = BAD;
  if (c->project->lint) {
    inner.parent = c;
    inner.block = NULL;
  }
  inner.in_switch = false;
  inner.loop = false;
  inner.async = async;
  inner.in_function = true;
  Type args[32];
  unsigned count = 0, optional = 0;
  if (!read_parameters(&inner, params, args, &count, &optional, !signature, BAD))
    return unmodeled(c);
  Type predicate = BAD, ret;
  bool assertion = !c->project->lint && more(result, end) && is(result, "asserts");
  if (assertion) {
    Token *subject = result->next;
    if (async || !count || !is(subject, params->child->text) || !is(params->child->next, ":"))
      return decline(c);
    if (subject->next != end) {
      if (!is(subject->next, "is"))
        return decline(c);
      predicate = annotation(c, subject->next->next, end);
      if (!predicate || !assignable(c->ir, predicate, args[0]))
        return decline(c);
    }
    ret = VOID;
  } else if (!c->project->lint && c->method_self && is(result, "this") && result->next == end && !async) {
    /* Only the actual receiver proves a polymorphic return in a body. */
    if (!signature) {
      if (!is(end, "{"))
        return decline(c);
      Token *stmt = end->child;
      /* A direct callback statement cannot return from this method.
         The normal statement pass below checks its callee and arguments. */
      if (stmt->kind == WORD && !is(stmt, "return") && is(stmt->next, "(") && is(stmt->next->next, ";") &&
          is(stmt, params->child->text) && count == 1 && returns(c->ir, args[0]) == VOID)
        stmt = stmt->next->next->next;
      if (!is(stmt, "return") || !is(stmt->next, "this") || more(after(stmt->next->next), NULL))
        return decline(c);
    }
    ret = c->method_self;
    c->ir->polymorphic[ret] = true;
  } else if (!c->project->lint && more(result, end) && is(result->next, "is")) {
    if (async || !count || (optional && (count != 1 || !is(params->child->next, "?"))) || !is(result, params->child->text))
      return decline(c);
    predicate = annotation(c, result->next->next, end);
    if (!predicate || (args[0] != ANY && !assignable(c->ir, predicate, args[0])))
      return decline(c);
    ret = BOOLEAN;
  } else
    ret = more(result, end) ? signature_result(c, result, end) : VOID;
  if (signature && c->project->lint && !ret && !async && more(result, end))
    ret = make(c, PULSEC_TK_NOMINAL, "unresolved return", OPAQUE, PULSEC_INVALID_ID, 0);
  if (!signature) {
    track_parameters(&inner, params);
    if (!is(end, "{"))
      return unmodeled(c);
    bool failed = false, saw_return = false;
    inner.saw_return = &saw_return;
    inner.failed_return = &failed;
    Type inferred = BAD;
    inner.inferred = result ? NULL : &inferred;
    inner.result = ret;
    if (async && result && !inner.generator) {
      if (c->ir->kinds[ret] != PULSEC_TK_NOMINAL || c->ir->a[ret] != PROMISE)
        unmodeled(c);
      else
        inner.result = (Type)c->ir->masks[ret];
    }
    inner.return_hint = BAD;
    inner.has_arguments = true;
    inner.function_body = end->child;
    bool complete = statements(&inner, end->child, NULL);
    if (!complete && result)
      fallthrough(&inner, result, inner.result, true, saw_return);
    if (failed && !async)
      return unmodeled(c);
    if (!result && inferred) {
      if (!complete && inferred != VOID) {
        fallthrough(&inner, c->function_name, inferred, false, saw_return);
        if (c->project->implicit_returns && inferred != UNDEFINED)
          inferred = pair(c, inferred, UNDEFINED, false);
      }
      ret = inferred;
    }
  }
  if (async && !inner.generator && !thenable(c->ir, ret, 0))
    ret = container(c, PROMISE, ret);
  Type fn = callable(c, ret, args, count);
  if (fn) {
    c->ir->assertion[fn] = assertion;
    if (predicate)
      c->ir->narrowed[fn] = predicate;
    if (c->project->lint && result && !async)
      remember_predicate(c, fn, params, result, end);
    c->ir->optional[fn] = (uint8_t)optional;
    c->ir->rest[fn] = more(find(params->child, NULL, "..."), NULL);
  }
  return fn;
}

/* Only infer array elements for signatures whose entire substitution fits the call lowerer.
   In particular, never leak an uninstantiated T inside a nested result. */
static bool array_signature(IR *ir, Type fn) {
  Type result = returns(ir, fn);
  if (ir->rest[fn] || ir->optional[fn] || !ir->b[fn] ||
      (result != PARAM && !(ir->kinds[result] == PULSEC_TK_ARRAY && ir->a[result] == PARAM)))
    return false;
  bool array = false;
  for (unsigned i = 0; i < ir->b[fn]; i++) {
    Type arg = ir->elements[ir->a[fn] + i];
    if (ir->kinds[arg] == PULSEC_TK_ARRAY && ir->a[arg] == PARAM)
      array = true;
    else if (arg < BOOLEAN || arg > STR)
      return false;
  }
  return array;
}

static Type call(Context *c, Type fn, Token *args) {
  /* A call needs both assertion-target validation and flow narrowing. */
  if (!c->project->lint && c->ir->assertion[fn])
    return decline(c);
  if (!c->project->lint && tagged(c->ir, fn, INDEX_CALLBACK))
    return indexed_call(c, args);
  if (!c->project->lint && tagged(c->ir, fn, GUARDED_CALL)) {
    Token *arg = args->child;
    return expression(c, arg, NULL) ? ANY : decline(c);
  }
  IR *ir = c->ir;
  if (c->project->lint && ir->kinds[fn] == PULSEC_TK_NOMINAL && ir->a[fn] == RESOURCE_FACTORY) {
    Token *object = args->child;
    if (!is(object, "{") || !is(object->next, ","))
      return BAD;
    Field *fields = NULL;
    for (Token *t = object->child; more(t, NULL);) {
      bool async = is(t, "async");
      Token *name = async ? t->next : t, *body = name->next->next;
      if (name->kind != WORD || is(name, "then") || !is(name->next, "(") || !is(body, "{") ||
          (more(body->next, NULL) && !is(body->next, ",")))
        return BAD;
      for (Field *f = fields; f; f = f->next)
        if (eq(f->key, name->text))
          return BAD;
      Type ret = bare_returns(body->child) ? VOID : make(c, PULSEC_TK_NOMINAL, "method result", OPAQUE, PULSEC_INVALID_ID, 0);
      Type method = callable(c, async ? container(c, PROMISE, ret) : ret, NULL, 0);
      if (!method)
        return BAD;
      Field *f = NEW(c->scratch, Field);
      *f = (Field){name->text, method, false, fields};
      fields = f;
      t = body->next->next;
    }
    return fields_record(c, fields, "resource methods");
  }
  if (c->project->lint && ir->array_input[fn]) {
    Token *arg = args->child;
    for (unsigned i = 1; i < ir->b[fn]; i++) {
      if (is(arg, "..."))
        return BAD;
      arg = find(arg, NULL, ",")->next;
    }
    Projection *formal = ir->projections[ir->array_input[fn]];
    Projection *actual = ir->projections[expression(c, arg, NULL)];
    if (formal && actual && formal->decl == actual->decl && is(actual->decl, "interface") &&
        is(actual->decl->next->next, "<") && is(actual->decl->next->next->next->next, ">")) {
      Context target = *c;
      target.env = actual->env;
      Binding *value = lookup(&target, actual->decl->next->next->next->text, true);
      if (value && value->type)
        return container(c, 0, value->type);
    }
    return BAD;
  }
  if (c->project->lint && ir->kinds[fn] == PULSEC_TK_NOMINAL && ir->a[fn] == PROMISE_RESULT) {
    Type arg = expression(c, args->child, NULL);
    return ir->kinds[arg] == PULSEC_TK_NOMINAL && ir->a[arg] == PROMISE ? (Type)ir->masks[arg] : BAD;
  }
  if (c->project->lint && ir->kinds[fn] == PULSEC_TK_NOMINAL && ir->a[fn] == CALLBACK_RESULT) {
    Token *arg = args->child;
    if (!more(arg, NULL) && ir->optional[fn])
      return UNKNOWN;
    for (unsigned i = 0; i < ir->masks[fn]; i++) {
      if (is(arg, "...") || !is(find(arg, NULL, ","), ","))
        return BAD;
      arg = find(arg, NULL, ",")->next;
    }
    if (is(arg, "...") || more(find(arg, NULL, ","), NULL))
      return BAD;
    Type callback = expression(c, arg, NULL);
    if (ir->kinds[callback] == PULSEC_TK_UNION) {
      Type a = ir->elements[ir->a[callback]], b = ir->elements[ir->a[callback] + 1];
      callback = a == VOID ? b : b == VOID ? a : callback;
    }
    Type result = returns(ir, callback);
    return result == PARAM || ir->overload[callback] || ir->generic[callback] ? BAD : result;
  }
  if (c->project->lint && ir->kinds[fn] == PULSEC_TK_NOMINAL && ir->a[fn] == ACCESSOR) {
    Token *arg = args->child;
    if (more(arg->next, NULL))
      return BAD;
    Type key = arg->kind == STRING ? literal_type(c, arg, NULL) : expression(c, arg, NULL);
    if (ir->kinds[key] != PULSEC_TK_LITERAL)
      return BAD;
    Token field = {.kind = WORD, .text = ir->names[key]};
    return projected_member(c, (Type)ir->masks[fn], &field, 0);
  }
  if (c->project->lint && ir->projections[fn] && is(((Projection *)ir->projections[fn])->decl, "{"))
    return tuple_callbacks(c, ir->projections[fn]);
  if (c->project->lint && void_signatures(ir->projections[fn]))
    return VOID;
  if (c->project->lint && ir->projections[fn])
    return augmented_result(c, ir->projections[fn], args);
  Type ret = c->project->lint ? lint_call_result(c, fn, 0) : returns(ir, fn);
  if (!c->project->lint && ir->kinds[fn] == PULSEC_TK_INTERSECTION && ir->overload[fn]) {
    Type selected = select_overload(c, fn, args, false);
    if (!selected)
      return decline(c);
    if (ir->slots[selected])
      return infer_slots(c, selected, args, ir->slots[selected], NULL, NULL);
    /* Dispatch the selected signature without its overload chain. */
    Type single = callable(c, returns(ir, selected), ir->elements + ir->a[selected], ir->b[selected]);
    if (!single)
      return decline(c);
    ir->optional[single] = ir->optional[selected];
    return call(c, single, args);
  }
  if (!c->project->lint && ir->kinds[ret] == PULSEC_TK_NOMINAL && ir->a[ret] >= RECEIVER_RESULT &&
      ir->a[ret] < RECEIVER_RESULT + LIMIT)
    ret = BOOLEAN;
  if (!ret)
    return unmodeled(c);
  if (!c->project->lint && ir->constructor[fn])
    return unmodeled(c);
  if (!c->project->lint && !ir->slots[fn] && !ir->overload[fn] && ir->rest[fn] && ir->b[fn] == 1) {
    Type tuple = ir->elements[ir->a[fn]];
    if (ir->kinds[tuple] == PULSEC_TK_TUPLE && !ir->rest[tuple] && !ir->optional[tuple]) {
      fn = callable(c, ret, ir->elements + ir->a[tuple], ir->b[tuple]);
      if (!fn)
        return decline(c);
    }
  }
  if (!c->project->lint && !ir->slots[fn] && ir->rest[fn] &&
      (!ir->b[fn] || ir->kinds[ir->elements[ir->a[fn] + ir->b[fn] - 1]] != PULSEC_TK_ARRAY))
    return decline(c);
  if (!c->project->lint && ir->overload[fn]) {
    for (Type sig = ir->overload[fn]; sig; sig = ir->overload[sig]) {
      if (!ir->slots[sig])
        continue;
      Type selected = select_overload(c, fn, args, false);
      if (!selected)
        return decline(c);
      if (!ir->slots[selected])
        break;
      return infer_slots(c, selected, args, ir->slots[selected], NULL, NULL);
    }
  }
  if (!c->project->lint && ir->slots[fn] && !ir->overload[fn])
    return infer_slots(c, fn, args, ir->slots[fn], NULL, NULL);
  if (!c->project->lint && ir->overload[fn]) {
    Type values[32];
    Token *sites[32];
    unsigned count = 0;
    for (Token *arg = args->child; more(arg, NULL);) {
      Token *stop = find(arg, NULL, ",");
      if (count == 32 || !(values[count] = expression(c, arg, stop)))
        return decline(c);
      sites[count++] = arg;
      arg = stop->next;
    }
    Type selected = BAD;
    for (Type sig = ir->overload[fn]; sig; sig = ir->overload[sig]) {
      if ((!ir->rest[sig] && count > ir->b[sig]) || count + ir->optional[sig] < ir->b[sig])
        continue;
      if (count == 1 && ir->b[sig] == 1 && ir->elements[ir->a[sig]] == PARAM && returns(ir, sig) == PARAM) {
        if (!ir->constraint[sig] || assignable(ir, values[0], ir->constraint[sig]))
          selected = values[0];
        continue;
      }
      unsigned i = 0;
      while (i < count) {
        bool rest = ir->rest[sig] && i + 1 >= ir->b[sig];
        Type input = ir->elements[ir->a[sig] + (rest ? ir->b[sig] - 1 : i)];
        if (rest && ir->kinds[input] != PULSEC_TK_ARRAY)
          return decline(c);
        if (!argument_fits(ir, sites[i], values[i], rest ? ir->a[input] : input))
          break;
        i++;
      }
      if (i == count)
        selected = returns(ir, sig);
    }
    return selected ? selected : decline(c);
  }
  if (c->project->lint) {
    if (ret != PARAM)
      return ret;
    Token *selected = NULL, *stop = NULL, *arg = args->child;
    for (unsigned i = 0; i < ir->b[fn]; i++) {
      Token *comma = find(arg, NULL, ",");
      if (ir->elements[ir->a[fn] + i] == PARAM) {
        if (selected || arg == comma || is(arg, "..."))
          return BAD;
        selected = arg;
        stop = comma;
      }
      if (!selected && is(arg, "..."))
        return BAD;
      arg = comma->next;
    }
    return selected ? expression(c, selected, stop) : BAD;
  }
  bool infer_array = ir->generic[fn] && !ir->constraint[fn] && array_signature(ir, fn);
  Type inferred = BAD;
  unsigned i = 0;
  for (Token *t = args->child; more(t, NULL);) {
    Token *comma = find(t, NULL, ",");
    if (i < ir->b[fn] && is(t, "(") && is(t->next, "=>") &&
        tagged(ir, without_undefined(ir, ir->elements[ir->a[fn] + i]), INDEX_CALLBACK)) {
      if (!indexed_arrow(c, t, comma))
        return decline(c);
      i++;
      t = comma->next;
      continue;
    }
    Context argument = *c;
    argument.arrow_site = t;
    argument.arrow_type = !ir->generic[fn] && i < ir->b[fn] && (!ir->rest[fn] || i + 1 < ir->b[fn])
                              ? ir->elements[ir->a[fn] + i] : BAD;
    Type arg = expression(&argument, t, comma);
    if (ir->rest[fn] && i + 1 >= ir->b[fn]) {
      Type array = ir->elements[ir->a[fn] + ir->b[fn] - 1];
      if (!assignable(ir, arg, ir->a[array]))
        return decline(c);
      t = comma->next;
      continue;
    }
    if (i >= ir->b[fn])
      return unmodeled(c);
    Type expected = ir->elements[ir->a[fn] + i++];
    if (arg == STR && t->kind == STRING && t->next == comma && ir->literals[expected])
      arg = literal_type(c, t, NULL);
    if (infer_array && ir->kinds[expected] == PULSEC_TK_ARRAY && ir->a[expected] == PARAM) {
      if (ir->kinds[arg] != PULSEC_TK_ARRAY || (inferred && inferred != ir->a[arg]))
        return decline(c);
      inferred = ir->a[arg];
      Type instantiated = container(c, 0, inferred);
      if (!instantiated)
        return decline(c);
      ir->flags[instantiated] = ir->flags[expected];
      if (!assignable(ir, arg, instantiated))
        return decline(c);
    } else if (expected == PARAM && ir->generic[fn]) {
      if (!arg || (ir->constraint[fn] && !assignable(ir, arg, ir->constraint[fn])) || (inferred && arg != inferred))
        return unmodeled(c);
      inferred = arg;
    } else if (!argument_fits(ir, t, arg, expected))
      unmodeled(c);
    t = comma->next;
  }
  if (i + ir->optional[fn] < ir->b[fn])
    unmodeled(c);
  if (infer_array && ir->kinds[ret] == PULSEC_TK_ARRAY && ir->a[ret] == PARAM) {
    Type result = container(c, 0, inferred);
    if (!result)
      return decline(c);
    ir->flags[result] = ir->flags[ret];
    return result;
  }
  return ret == PARAM && ir->generic[fn] ? inferred : ret;
}
#include "builtins.h"

/* Index declaration heads before walking statements. Materialize annotated
   signatures on demand in module scope, never in the caller's local scope. */
typedef struct Forward Forward;
struct Forward {
  Token *name, *params, *body;
  bool async, busy;
  Type type, identity;
  Module *owner;
  Forward *next;
};

static void index_functions(Context *, Token *);

/* A readonly typeof field may refer to a polymorphic factory whose
   result contains that very field. Preserve declaration identity only.
   Calls still require a concrete signature and bodies are checked normally. */
static Type factory_reference(Context *c, Token *name, bool create) {
  if (c->usage || lookup(c, name->text, false) || (create && !c->guard))
    return BAD;
  Context foreign;
  bool overloaded = false;
  Forward *found = NULL;
  if (create) {
    for (TokenRef *ref = c->origin->imports; ref; ref = ref->next) {
      Token *list = ref->token->next;
      if (!is(list, "type") || !is(list->next, "{") || !is(list->next->next, "from"))
        continue;
      list = list->next;
      for (Token *item = list->child; more(item, NULL); item = find(item, NULL, ",")->next) {
        Token *local = is(item->next, "as") ? item->next->next : item;
        if (!is(local, name->text))
          continue;
        Module *target = module_edge(c->origin, list->next->next, false);
        if (!target)
          return BAD;
        name = item;
        foreign = *c;
        foreign.origin = check_source(c, target, &name, false);
        if (!foreign.origin)
          return BAD;
        foreign.env = foreign.scope = NULL;
        c = &foreign;
        goto resolved_factory;
      }
    }
  }
resolved_factory:
  for (Forward *f = c->ir->forwards[type_bucket(name->text)]; f; f = f->next) {
    if (f->owner != c->origin || !is(f->name, name->text))
      continue;
    if (!found)
      found = f;
    else if (!overload_boundary(f->body, f->name))
      return BAD;
    else
      overloaded = true;
  }
  if (!found && create && c->origin != c->m) {
    index_functions(c, name);
    Forward *head = c->ir->forwards[type_bucket(name->text)];
    if (head && head->owner == c->origin && is(head->name, name->text))
      return factory_reference(c, name, true);
  }
  if (!found || !is(found->body, "{") || !is(found->params->next, ":"))
    return BAD;
  if (create && !found->identity && (overloaded || is(found->name->next, "<")))
    found->identity = make(c, PULSEC_TK_NOMINAL, name->text, LIMIT + c->ir->count, PULSEC_INVALID_ID, 0);
  return found->identity;
}

/* The owner checks output variance on the open declaration. For two
   instances of that declaration, a projected output can be compared
   through its upper bound. This does not authorize the reverse edge. */
static bool factory_base(IR *ir, Type base, Type target) {
  if (assignable(ir, base, target))
    return true;
  Instance *from = ir->interfaces[base], *to = ir->interfaces[target];
  if (!from || !to || from->name != to->name || from->owner != to->owner ||
      from->owner->declaration || !from->args.count || from->args.count != to->args.count)
    return false;
  Token *param = from->name->next->next;
  Token *stop = type_delimiter(param, NULL, ">");
  for (unsigned i = 0; i < from->args.count; i++) {
    if (!is(param, "out") || param->next->kind != WORD || is(param->next, "extends"))
      return false;
    Type value = from->args.ids[i], expected = to->args.ids[i];
    if (ir->projected_bound[value])
      value = ir->projected_bound[value];
    if (value == ANY || ir->incomplete[value] || ir->incomplete[expected] || !assignable(ir, value, expected))
      return false;
    param = type_delimiter(param, stop, ",")->next;
  }
  return true;
}

static bool factory_contracts(Context *c) {
  IR *ir = c->ir;
  /* Expanding a foreign signature can discover more contracts. Drain
     the work list before returning, including newly prepended entries. */
  while (ir->factory_bounds) {
    FactoryBound *b = ir->factory_bounds;
    ir->factory_bounds = b->next;
    Type fn = b->value;
    if (!returns(ir, fn)) {
      if (!ir->names[fn])
        return false;
      Forward *f = ir->forwards[type_bucket(ir->names[fn])];
      while (f && f->identity != fn)
        f = f->next;
      if (f && !f->type && f->owner != c->m)
        f->type = exported(c, f->owner, f->name, false);
      if (!f || !f->type)
        return false;
      fn = f->type;
    }
    /* A variadic any[] target accepts the public parameters. Prove the
       covariant result through the validated, single extends edge. */
    for (Type sig = ir->overload[fn] ? ir->overload[fn] : fn; sig; sig = ir->overload[sig]) {
      Type result = force_instance(c, returns(ir, sig));
      Type base = force_instance(c, ir->base_record[result]);
      Type target = force_instance(c, b->result);
      if (ir->constructor[sig] || !base || !target || !factory_base(ir, base, target))
        return false;
    }
  }
  return true;
}

static void index_functions(Context *c, Token *only) {
  Token *prev = NULL, *before = NULL;
  for (Token *t = c->origin->tokens; more(t, NULL); before = prev, prev = t, t = t->next) {
    if (!is(t, "function") || t->next->kind != WORD || (only && !is(t->next, only->text)))
      continue;
    bool async = is(prev, "async");
    Token *prefix = async ? before : prev;
    if (prefix && !is(prefix, ";") && !is(prefix, "{") && !is(prefix, "export") &&
        !is(prefix, "default") && !(prefix->child && is(prefix, "(") && prefix->line < (async ? prev : t)->line))
      continue;
    Token *name = t->next, *list = name->next;
    Token *params = is(list, "<") ? type_delimiter(list->next, NULL, ">")->next : list;
    if (!is(params, "("))
      continue;
    Token *body = signature_end(params->next, NULL);
    Forward **head = &c->ir->forwards[type_bucket(name->text)];
    Forward *entry = NEW(c->scratch, Forward);
    *entry = (Forward){.owner = c->origin, .name = name, .params = params, .body = body, .async = async, .next = *head};
    *head = entry;
  }
}

static bool registry_symbol(Context *, Token *, Token *);
static Type registry_symbol_type(Context *, Token *);

static Type module_signature(Context *c, Token *name) {
  if (c->origin != c->m && !c->usage && c->depth < 48) {
    Token *source = name;
    Module *target = value_import(c->origin, &source);
    if (target) {
      Module *owner = check_source(c, target, &source, false);
      return exported(c, owner, source, false);
    }
    Token *decl = unique_declaration(c->origin->tokens, "function", name, false);
    if (!decl)
      decl = unique_declaration(c->origin->tokens, "const", name, false);
    if (decl)
      return exported(c, c->origin, decl->next, false);
  }
  if (c->usage || c->origin != c->m || c->depth >= 48)
    return decline(c);
  Forward *found = NULL;
  bool overloaded = false;
  for (Forward *f = c->ir->forwards[type_bucket(name->text)]; f; f = f->next) {
    if (f->owner != c->origin || !is(f->name, name->text))
      continue;
    if (!found)
      found = f;
    else if (found->async || f->async || !overload_boundary(f->body, f->name))
      return decline(c);
    else
      overloaded = true;
  }
  if (!found && c->in_function) {
    Token *decl = unique_declaration(c->origin->tokens, "const", name, false);
    if (decl && (is(decl->next->next, ":") || is(decl->next->next, "="))) {
      for (const Context *scope = c; scope; scope = scope->parent) {
        if (scope->block == c->origin->tokens)
          break;
        Context block = *scope;
        block.parent = NULL;
        if (lexical_declaration(&block, name))
          return decline(c);
      }
      Token *start = decl->next->next->next, *stop = statement_end(decl, NULL);
      if (is(decl->next->next, "=")) {
        if (start->next == stop && (start->kind == STRING || start->kind == NUMBER ||
                                    is(start, "true") || is(start, "false")))
          return start->kind == STRING ? literal_type(c, start, NULL) : scalar_literal(c, start);
        if (!is(start, "<") && (!is(start, "(") || !is(start->next, ":") ||
                                type_delimiter(start->next->next, stop, "=>") == stop))
          return decline(c);
        return exported(c, c->origin, decl->next, false);
      }
      Token *init = type_delimiter(start, stop, "=");
      if (init != stop) {
        Context local = *c;
        local.depth++;
        local.env = local.scope = c->globals;
        if (is(start, "unique") && is(start->next, "symbol") && start->next->next == init &&
            registry_symbol(&local, init->next, stop))
          return registry_symbol_type(c, decl->next);
        return annotation(&local, start, init);
      }
    }
  }
  if (!found || found->busy || !is(found->body, "{"))
    return decline(c);
  if (found->type)
    return found->type;
  Context local = *c;
  local.depth++;
  local.env = local.scope = c->in_function ? c->globals : c->env;
  local.refinements = NULL;
  local.function_name = found->name;
  Token *list = found->name->next, *params = found->params;
  bool annotated = is(params->next, ":");
  if (!annotated && (!c->in_function || found->async || list != params))
    return decline(c);
  found->busy = true;
  if (overloaded) {
    found->type = overload_signatures(&local, name);
    found->busy = false;
    return found->type;
  }
  FunctionSlots *slots = list == params ? NULL : function_slots(&local, list->next, type_delimiter(list->next, NULL, ">"));
  Type fn = BAD;
  if (list == params || (slots && !found->async))
    fn = function(&local, params, annotated ? params->next->next : NULL, found->body, found->async, annotated);
  found->busy = false;
  if (!fn)
    return decline(c);
  if (slots) {
    c->ir->slots[fn] = slots;
    c->ir->generic[fn] = list->next;
  }
  if (annotated)
    found->type = fn;
  return fn;
}

static Type forward_signature(Context *c, Token *name) {
  if (c->depth >= 48)
    return unmodeled(c);
  if (c->project->lint) {
    for (const Context *scope = c; scope; scope = scope->parent) {
      Token *prev = NULL;
      for (Token *t = scope->block; more(t, NULL); prev = t, t = t->next) {
        if (is(t, "const") && is(t->next, "[") && is(t->next->next, "=") && is(t->next->next->next->next, "(") &&
            t->next->next->next->next->next == statement_end(t, NULL)) {
          Token *factory = t->next->next->next;
          Binding *fn = lookup(scope, factory->text, false);
          unsigned index = 0;
          for (Token *slot = t->next->child; more(slot, NULL); slot = find(slot, NULL, ",")->next, index++)
            if (fn && is(slot, name->text) && (!more(slot->next, NULL) || is(slot->next, ",")))
              return tuple_slot(c, tuple_callbacks(c, c->ir->projections[fn->type]), index, 0);
        }
        if (is(t, "const") && is(t->next, name->text) && is(t->next->next, ":")) {
          Context local = *scope;
          local.depth = c->depth + 1;
          Token *type = t->next->next->next;
          return annotation(&local, type, type_delimiter(type, statement_end(t, NULL), "="));
        }
        if (is(t, "const") && is(t->next, name->text) && is(t->next->next, "=") && is(t->next->next->next, "<")) {
          Token *init = t->next->next->next;
          Context local = *scope;
          local.depth = c->depth + 1;
          return expression(&local, init, statement_end(t, NULL));
        }
        if (is(t, "function") && is(t->next, name->text))
          return lint_signature(c, t->next->next, is(prev, "async"));
        if ((is(t, "const") || is(t, "let")) && is(t->next, name->text) && is(t->next->next, "=")) {
          Token *init = t->next->next->next;
          if (is(t, "const") && is(init, "(") && is(init->next, ":")) {
            Token *arrow = type_delimiter(init->next, statement_end(t, NULL), "=>");
            if (is(arrow, "=>")) {
              Context local = *scope;
              local.depth = c->depth + 1;
              return callable(c, annotation(&local, init->next->next, arrow), NULL, 0);
            }
          }
          if (is(t, "const") && init->kind == WORD && is(init->next, ".") &&
              init->next->next->kind == WORD && is(init->next->next->next, "(") &&
              init->next->next->next->next == statement_end(t, NULL)) {
            Binding *receiver = lookup(scope, init->text, false);
            if (receiver && receiver->type && !receiver->mutable) {
              Context local = *scope;
              local.depth = c->depth + 1;
              return expression(&local, init, init->next->next->next->next);
            }
          }
          if (is(init, "async") && is(init->next, "(") && is(init->next->next, "=>") &&
              is(init->next->next->next, "{") && init->next->next->next->next == statement_end(t, NULL))
            return callable(c, container(c, PROMISE, UNKNOWN), NULL, 0);
          if (is(init, "(") && !is(init->next, "=>")) {
            Token *set = find(init->child, NULL, "=");
            if (is(set, "="))
              init = set->next;
          }
          if (is(init, "(") && is(init->next, "=>") && is(init->next->next, "{") &&
              bare_returns(init->next->next->child))
            return callable(c, VOID, NULL, 0);
        }
      }
    }
    return BAD;
  }
  return module_signature(c, name);
}

/* Empty handlers preserve the target surface. Traps require contextual
   signatures and cannot be treated as ordinary object properties. */
static Type proxy_target(Context *c, Token *args, bool revocable) {
  Token *comma = find(args->child, NULL, ","), *handler = comma->next;
  if (!is(comma, ",") || !is(handler, "{") || more(handler->child, NULL) || more(handler->next, NULL))
    return decline(c);
  Type target = expression(c, args->child, comma);
  if (c->ir->kinds[target] != PULSEC_TK_RECORD)
    return decline(c);
  if (!revocable)
    return target;
  Field revoke = {"revoke", callable(c, VOID, NULL, 0), false, NULL};
  return fields_record(c, &(Field){"proxy", target, false, &revoke}, "Revocable");
}

static Type atom(Context *c, Token *t, Token **rest, Token *end) {
  *rest = t->next;
  if (t->kind == NUMBER) {
    size_t n = strlen(t->text);
    if (t->text[n - 1] != 'n')
      return NUMBER_TYPE;
    if (!c->project->lint && (!c->project->bigint_literals || (n > 2 && t->text[0] == '0') ||
        strspn(t->text, "0123456789") != n - 1))
      return decline(c);
    return BIGINT;
  }
  if (t->kind == STRING)
    return STR;
  if (t->kind == TEMPLATE)
    return template_type(c, t, false, BAD);
  if (t->kind == JSX)
    return c->project->lint ? OBJECT : decline(c);
  if (t->kind == REGEX)
    return REGEXP;
  if (is(t, "this") && (c->project->lint || c->self))
    return c->self;
  if (c->project->lint && c->derived && is(t, "super") && c->super_type)
    return c->super_type;
  if (is(t, "true") || is(t, "false"))
    return BOOLEAN;
  if (is(t, "null"))
    return NULL_TYPE;
  if (is(t, "("))
    return expression(c, t->child, NULL);
  if (!c->project->lint && is(t, "{") && is(t->child, "...") && t->child->next->kind == WORD &&
      !more(t->child->next->next, NULL) && expression(c, t->child->next, NULL) == ANY)
    return ANY;
  if (!c->project->lint && c->project->disposable && is(t, "{") && is(t->child, "[") &&
      is(t->child->child, "Symbol") && is(t->child->child->next, ".")) {
    Token *key = t->child->child->next->next, *params = t->child->next->next;
    bool async = is(params, "async");
    if (async)
      params = params->next;
    Token *body = params->next->next;
    if (!is(key, async ? "asyncDispose" : "dispose") || more(key->next, NULL) ||
        !is(t->child->next, ":") || !is(params, "(") || more(params->child, NULL) ||
        !is(params->next, "=>") || !is(body, "{") || more(is(body->next, ",") ? body->next->next : body->next, NULL) ||
        lookup(c, "Symbol", false) || lexical_declaration(c, t->child->child) || type_owner(c->origin, t->child->child))
      return decline(c);
    Type ret = returns(c->ir, function(c, params, NULL, body, async, false));
    if (async ? !tagged(c->ir, ret, PROMISE) || c->ir->masks[ret] != VOID : ret != VOID)
      return decline(c);
    return make(c, PULSEC_TK_NOMINAL, async ? "AsyncDisposable" : "Disposable",
                async ? ASYNC_DISPOSABLE : DISPOSABLE, PULSEC_INVALID_ID, 0);
  }
  if (is(t, "{"))
    return record(c, t, true);
  if (is(t, "[")) {
    if (c->project->lint && is(t->child, "...") && !more(find(t->child, NULL, ","), NULL)) {
      Type source = expression(c, t->child->next, NULL);
      if (c->ir->kinds[source] == PULSEC_TK_NOMINAL &&
          (c->ir->a[source] == SET || c->ir->a[source] == MAP))
        return container(c, 0, (Type)c->ir->masks[source]);
      return container(c, 0, iteration_element(c, source, 0));
    }
    Type element = BAD;
    bool had_unknown = false;
    for (Token *a = t->child; more(a, NULL);) {
      Token *comma = find(a, NULL, ",");
      bool spread = is(a, "...");
      Type v = expression(c, spread ? a->next : a, comma);
      if (spread && c->project->lint)
        v = iteration_element(c, v, 0);
      else if (spread && tagged(c->ir, v, SET))
        v = (Type)c->ir->masks[v];
      else if (spread && v != ANY) {
        if (c->ir->kinds[v] != PULSEC_TK_ARRAY)
          return decline(c);
        v = c->ir->a[v];
      }
      if (!v) {
        if (c->project->lint) {
          had_unknown = true;
          v = UNKNOWN;
        } else
          return unmodeled(c);
      }
      if (had_unknown && c->project->lint && (promise_flags(c->ir, v, 0) & (THENABLE | COLLECTION)))
        return unmodeled(c);
      element = element ? pair(c, element, v, false) : v;
      a = comma->next;
    }
    if (had_unknown && element && c->project->lint && (promise_flags(c->ir, element, 0) & (THENABLE | COLLECTION)))
      return unmodeled(c);
    if (!element && c->project->lint)
      return container(c, 0, NEVER);
    return element ? container(c, 0, element) : unmodeled(c);
  }
  Binding *b = lookup(c, t->text, false);
  if (b) {
    if (c->usage)
      b->read = true;
    if (b->namespace_import && is(t->next, ".") && more(t->next, end) && more(t->next->next, end)) {
      Token *key = t->next->next;
      *rest = key->next;
      Module *owner = check_source(c, b->module, &key, false);
      return exported(c, owner, key, false);
    }
    if (b->type_name && !b->alias && (!is(t->next, ".") || !more(t->next, end)))
      return decline(c);
    if (b->payload || b->namespace_import)
      return decline(c);
    if (!c->project->lint && b->type == PARAM && is(t->next, ".") && more(t->next, end) &&
        is(t->next->next, "length") && more(t->next->next, end) && array_constraint(c->ir, b->bound, 0)) {
      *rest = t->next->next->next;
      return NUMBER_TYPE;
    }
    if (c->project->lint && b->bound && is(t->next, ".") && more(t->next, end))
      return b->bound;
    return b->type;
  }
  if (global_object_name(c, t))
    return make(c, PULSEC_TK_NOMINAL, "globalThis", GLOBAL_OBJECT, PULSEC_INVALID_ID, 0);
  if (!c->project->lint && !c->project->no_dom && builtin_name(c, t, "performance") &&
      !lexical_declaration(c, t) && is(t->next, ".") && is(t->next->next, "now")) {
    *rest = t->next->next->next;
    return callable(c, NUMBER_TYPE, NULL, 0);
  }
  if (!c->project->lint && c->has_arguments && is(t, "arguments") && is(t->next, ".") &&
      is(t->next->next, "length") && !lexical_declaration(c, t)) {
    *rest = t->next->next->next;
    return NUMBER_TYPE;
  }
  if (!c->project->lint && is(t, "Error") && !more(t->next, end) &&
      !lexical_declaration(c, t) && !type_owner(c->origin, t))
    return builtin_constructor(c, "typeof Error", ERROR_CTOR);
  if (c->project->lint && is(t->next, ".") && more(t->next, end)) {
    Module *module = namespace_module(c->origin, t, false);
    if (module) {
      Token *key = t->next->next;
      *rest = key->next;
      return exported(c, star_source(module, key), key, false);
    }
  }
  if (c->project->lint && is(t, "Function") && !more(t->next, end) && !lexical_declaration(c, t) &&
      !type_owner(c->origin, t))
    return make(c, PULSEC_TK_NOMINAL, "FunctionConstructor", FUNCTION_CTOR, PULSEC_INVALID_ID, 0);
  if (c->project->lint && is(t, "Object") && !more(t->next, end))
    return make(c, PULSEC_TK_NOMINAL, "ObjectConstructor", OBJECT_CTOR, PULSEC_INVALID_ID, 0);
  if (c->project->lint && !c->project->no_dom && (is(t, "document") || is(t, "caches")) && !lexical_declaration(c, t))
    return is(t, "document") ? DOM_DOCUMENT : CACHE_STORAGE;
  if (is(t, "crypto") && !c->project->no_dom && (!c->project->lint || !lexical_declaration(c, t)))
    return CRYPTO;
  if (is(t, "undefined"))
    return UNDEFINED;
  if (is(t, "NaN") || is(t, "Infinity"))
    return NUMBER_TYPE;
  if (!c->project->lint && is(t, "Boolean") && more(t->next, end) && is(t->next, "(") &&
      !lexical_declaration(c, t) && !type_owner(c->origin, t)) {
    Type arg[1];
    unsigned n;
    *rest = t->next->next;
    return arguments(c, t->next, arg, &n, 1) ? BOOLEAN : decline(c);
  }
  if (!c->project->lint && is(t, "String") && more(t->next, end) && is(t->next, ".") &&
      (is(t->next->next, "fromCharCode") || is(t->next->next, "fromCodePoint")) &&
      is(t->next->next->next, "(") && !lexical_declaration(c, t) && !type_owner(c->origin, t)) {
    Type codes[32];
    unsigned count;
    Token *args = t->next->next->next;
    if (!arguments(c, args, codes, &count, 32))
      return decline(c);
    for (unsigned i = 0; i < count; i++)
      if (!assignable(c->ir, codes[i], NUMBER_TYPE))
        return decline(c);
    *rest = args->next;
    return STR;
  }
  if (!c->project->lint && !c->project->no_dom && is(t, "URL") && more(t->next, end) &&
      is(t->next, ".") && is(t->next->next, "canParse") && !lexical_declaration(c, t) && !type_owner(c->origin, t)) {
    *rest = t->next->next->next;
    Type input = pair(c, STR, web_object(c, t), false);
    Type args[] = {input, pair(c, input, UNDEFINED, false)};
    Type fn = callable(c, BOOLEAN, args, 2);
    if (fn)
      c->ir->optional[fn] = 1;
    return fn;
  }
  if (!c->project->lint && is(t, "String") && is(t->next, "(") && !lexical_declaration(c, t) &&
      !type_owner(c->origin, t) && !more(find(t->next->child, NULL, ","), NULL)) {
    *rest = t->next->next;
    return expression(c, t->next->child, NULL) ? STR : decline(c);
  }
  if (!c->project->lint && is(t, "function") && (t->next->kind == WORD || is(t->next->next, ":"))) {
    Token *name = t->next->kind == WORD ? t->next : NULL;
    Token *list = name ? name->next : t->next;
    if (!is(list, "(") || !is(list->next, ":"))
      return decline(c);
    Token *body = signature_end(list->next, end);
    if (!is(body, "{") || (name && (c->usage || mentions(list, body->next, name))))
      return decline(c);
    *rest = body->next;
    Context local = *c;
    local.function_name = name;
    local.self = BAD;
    return function(&local, list, list->next->next, body, false, false);
  }
  if (is(t, "function") && is(t->next, "(") && is(t->next->next, "{")) {
    Type fn = function(c, t->next, NULL, t->next->next, false, false);
    *rest = t->next->next->next;
    if (fn)
      c->ir->prototype[fn] = true;
    return fn;
  }
  if (!c->project->lint && is(t, "Proxy") && is(t->next, ".") && is(t->next->next, "revocable") &&
      is(t->next->next->next, "(") && !lexical_declaration(c, t)) {
    Token *args = t->next->next->next;
    *rest = args->next;
    return proxy_target(c, args, true);
  }
  if (is(t, "new")) {
    Token *name = t->next, *args = name->next;
    if (c->project->lint && is(name, "globalThis") && is(args, ".") && args->next->kind == WORD) {
      name = args->next;
      args = name->next;
    }
    if (segmenter_name(c, name) && is(args->next->next, "(") && !more(args->next->next->child, NULL)) {
      *rest = args->next->next->next;
      return make(c, PULSEC_TK_NOMINAL, "Intl.Segmenter", INTL_SEGMENTER, PULSEC_INVALID_ID, 0);
    }
    if (!c->project->lint && is(name, "Proxy") && is(args, "(") && !lookup(c, name->text, false) &&
        !lexical_declaration(c, name)) {
      *rest = args->next;
      return proxy_target(c, args, false);
    }
    Binding *ctor = lookup(c, name->text, false);
    if (!c->project->lint && ctor && c->ir->constructor[ctor->type] && c->ir->constructor_signature[ctor->type]) {
      Type signature = c->ir->constructor_signature[ctor->type];
      Token *close = is(args, "<") ? type_delimiter(args->next, end, ">") : NULL;
      Token *call = close ? close->next : args;
      if (ctor->type_only_value || (close && !is(close, ">")) || !is(call, "(") || !c->ir->slots[signature])
        return decline(c);
      if (c->usage)
        ctor->read = true;
      *rest = call->next;
      return infer_slots(c, signature, call, c->ir->slots[signature], close ? args->next : NULL, close);
    }
    if (!c->project->lint && ctor && ctor->type_name) {
      if (ctor->module && ctor->module->declaration)
        return decline(c);
      Token *close = is(args, "<") ? type_delimiter(args->next, end, ">") : NULL;
      Token *call = close ? close->next : args;
      if ((close && !is(close, ">")) || !is(call, "("))
        return decline(c);
      *rest = call->next;
      Type instance = open_instance(c, ctor, close ? args->next : NULL, close);
      Instance *pending = c->ir->pending[instance];
      if (pending && pending->state == INST_LAZY)
        instance = force_instance(c, instance);
      if (!instance)
        return decline(c);
      Type expected = c->ir->constructor_arg[instance];
      Token *arg = call->child;
      if (expected && close && more(arg, NULL) && !more(find(arg, NULL, ","), NULL)) {
        Type actual = expression(c, arg, NULL);
        if (!argument_fits(c->ir, arg, actual, expected)) {
          if (actual < BOOLEAN || actual > STR || expected < BOOLEAN || expected > STR ||
              more(arg->next, NULL) || (arg->kind != NUMBER && arg->kind != STRING && !is(arg, "true") && !is(arg, "false")))
            return decline(c);
          diagnostic(c, arg, 2345, NULL, format(&c->m->arena,
              "Argument of type '%s' is not assignable to parameter of type '%s'.",
              c->ir->names[actual], c->ir->names[expected]));
        }
        return instance;
      }
      return expected || more(arg, NULL) || c->ir->deferred[instance] ? decline(c) : instance;
    }
    if (ctor && ctor->payload) {
      Token *close = is(args, "<") ? type_delimiter(args->next, end, ">") : NULL;
      Token *call = close ? close->next : args;
      if ((close && !is(close, ">")) || !more(call, end) || !is(call, "("))
        return decline(c);
      *rest = call->next;
      return payload_instance(c, ctor, close ? args->next : NULL, close, call);
    }
    if (c->project->lint && ctor && c->ir->kinds[ctor->type] == PULSEC_TK_NOMINAL &&
        c->ir->a[ctor->type] == LOCAL_STORAGE_CTOR) {
      if (is(args, "<"))
        args = type_delimiter(args->next, end, ">")->next;
      if (!is(args, "(") || more(args->child, NULL))
        return BAD;
      *rest = args->next;
      return make(c, PULSEC_TK_NOMINAL, "AsyncLocalStorage", LOCAL_STORAGE, PULSEC_INVALID_ID, 0);
    }
    if (c->project->lint && (!ctor || !ctor->type)) {
      Token *stop = is(args, "<") ? type_delimiter(args->next, end, ">") : NULL;
      Token *call_args = stop ? stop->next : args;
      Module *owner = type_owner(c->origin, name);
      Token *decl = owner ? type_declaration(owner, name) : NULL;
      if (!ctor && !owner && is(name, "Uint8Array") && stop && is(args->next, "ArrayBuffer") &&
          args->next->next == stop && is(call_args, "(") && !lexical_declaration(c, name)) {
        *rest = call_args->next;
        return BYTES;
      }
      if (!ctor && !owner && !c->project->no_dom && is(call_args, "(") &&
          (is(name, "ReadableStream") || is(name, "WritableStream") || is(name, "TransformStream") ||
           is(name, "EventSource")) && !lexical_declaration(c, name)) {
        *rest = call_args->next;
        return is(name, "TransformStream") ? OBJECT : platform_type(name);
      }
      if (is(decl, "class") && is(call_args, "(")) {
        *rest = call_args->next;
        return resolve_type(c, name, stop ? args->next : NULL, stop);
      }
    }
    if (c->project->lint && ctor && c->ir->kinds[ctor->type] == PULSEC_TK_NOMINAL &&
        c->ir->a[ctor->type] == FUNCTION_CTOR && is(args, "(")) {
      *rest = args->next;
      return callable(c, ANY, NULL, 0);
    }
    if (c->project->lint && ctor && ctor->type == ANY && is(args, "(")) {
      *rest = args->next;
      return ANY;
    }
    if (c->project->lint && ctor && is(args, "(") && c->ir->projections[ctor->type]) {
      Projection *p = c->ir->projections[ctor->type];
      Token *body = type_delimiter(p->decl->next, NULL, "{");
      if (is(p->decl, "interface") && is(body, "{") && is(body->child, "new") &&
          !more(find(body->child->next, NULL, "new"), NULL)) {
        *rest = args->next;
        return returns(c->ir, projected_member(c, ctor->type, body->child, 0));
      }
    }
    if (c->project->lint && ctor && c->ir->constructor[ctor->type] && is(args, "<")) {
      Projection *instance = c->ir->projections[returns(c->ir, ctor->type)];
      if (instance && is(instance->decl, "class") && is(instance->decl->next, "<"))
        args = type_delimiter(args->next, end, ">")->next;
    }
    if (ctor && !c->project->lint && is(args, "(") && c->ir->constructor[ctor->type]) {
      Type instance = returns(c->ir, ctor->type);
      instance = force_instance(c, instance);
      Type signature = c->ir->constructor_signature[instance];
      if (signature) {
        Token *arg = args->child;
        for (unsigned i = 0; i < c->ir->b[signature]; i++) {
          if (!more(arg, NULL)) {
            if (i + c->ir->optional[signature] >= c->ir->b[signature])
              break;
            return decline(c);
          }
          Token *comma = find(arg, NULL, ",");
          Type expected = c->ir->elements[c->ir->a[signature] + i];
          Type actual = expression(c, arg, comma);
          if (actual == NUMBER_TYPE && arg->kind == NUMBER && arg->next == comma && c->ir->kinds[expected] == PULSEC_TK_UNION)
            actual = scalar_literal(c, arg);
          if (!actual || !argument_fits(c->ir, arg, actual, expected))
            return decline(c);
          arg = comma->next;
        }
        *rest = args->next;
        return more(arg, NULL) ? decline(c) : instance;
      }
      Type expected = c->ir->constructor_arg[instance];
      if (expected) {
        Token *arg = args->child;
        if (!more(arg, NULL) || more(find(arg, NULL, ","), NULL) ||
            !argument_fits(c->ir, arg, expression(c, arg, NULL), expected))
          return decline(c);
        *rest = args->next;
        return instance;
      }
    }
    if (ctor) {
      if (!c->ir->constructor[ctor->type] || !is(args, "(") || more(args->child, NULL) || c->ir->b[ctor->type])
        return unmodeled(c);
      *rest = args->next;
      return returns(c->ir, ctor->type);
    }
    if (!c->project->lint && is(name, "Array") && is(args, "<")) {
      Token *close = type_delimiter(args->next, end, ">");
      if (!is(close, ">") || !is(close->next, "(") || !array_length_call(c, name, close->next))
        return decline(c);
      *rest = close->next->next;
      return container(c, 0, annotation(c, args->next, close));
    }
    if (!c->project->lint && is(args, "<") && is(name, "WeakMap") &&
        !lexical_declaration(c, name) && !type_owner(c->origin, name)) {
      Token *close = type_delimiter(args->next, end, ">");
      if (!is(close, ">") || !is(close->next, "(") || more(close->next->child, NULL))
        return decline(c);
      *rest = close->next->next;
      Type id = annotation(c, name, close->next);
      return c->ir->weak_key[id] ? id : decline(c);
    }
    if (is(args, "<") && (is(name, "Map") || is(name, "Set") ||
        (is(name, "Promise") && !lookup(c, name->text, false) && !lexical_declaration(c, name)) ||
        (c->project->lint && (is(name, "WeakMap") || is(name, "WeakSet"))))) {
      Token *close = type_delimiter(args->next, end, ">");
      args = is(close, ">") ? close->next : find(args, end, "(");
      if (!is(args, "("))
        return unmodeled(c);
      *rest = args->next;
      if (more(args->child, NULL) || is(name, "Promise"))
        unmodeled(c);
      Type constructed = annotation(c, name, args);
      if (!constructed && c->project->lint)
        return container(c, is(name, "Promise") ? PROMISE : is(name, "Map") || is(name, "WeakMap") ? MAP : SET, UNKNOWN);
      return constructed;
    }
    if (!is(args, "("))
      return unmodeled(c);
    *rest = args->next;
    if (is(name, "Promise") && !lookup(c, name->text, false) && !lexical_declaration(c, name)) {
      unmodeled(c);
      return container(c, PROMISE, UNKNOWN);
    }
    if (is(name, "Error") || is(name, "TypeError") ||
        (!c->project->lint && (is(name, "RangeError") || is(name, "SyntaxError")))) {
      if (!c->project->lint && (lexical_declaration(c, name) || type_owner(c->origin, name)))
        return decline(c);
      Type arg[1];
      unsigned n;
      if (arguments(c, args, arg, &n, 1) && (!n || c->ir->strings[arg[0]]))
        return make(c, PULSEC_TK_NOMINAL, name->text, c->project->lint ? (is(name, "Error") ? 200 : 201) : ERROR_INSTANCE, PULSEC_INVALID_ID, 0);
      return unmodeled(c);
    }
    if (!c->project->lint && !c->project->no_dom && is(name, "URL") && !ctor &&
        !type_owner(c->origin, name) && !lexical_declaration(c, name)) {
      Type values[2];
      unsigned n;
      if (!arguments(c, args, values, &n, 2) || !n)
        return decline(c);
      for (unsigned i = 0; i < n; i++)
        if (!assignable(c->ir, values[i], STR) && !tagged(c->ir, values[i], WEB_URL))
          return decline(c);
      return web_object(c, name);
    }
    if (!c->project->no_dom && (c->project->lint || !more(args->child, NULL))) {
      if (c->project->lint && (is(name, "URL") || is(name, "URLSearchParams") || is(name, "FormData")) &&
          !type_owner(c->origin, name) && !lexical_declaration(c, name))
        return web_object(c, name);
      if (is(name, "TextEncoder")) {
        if (!c->project->lint && (ctor || lexical_declaration(c, name) || type_owner(c->origin, name)))
          return decline(c);
        return TEXT_ENCODER;
      }
      if (is(name, "TextDecoder"))
        return TEXT_DECODER;
      if (is(name, "AbortController"))
        return ABORT_CONTROLLER;
      if (is(name, "Headers"))
        return HEADERS;
      if (is(name, "Response"))
        return RESPONSE;
      if (c->project->lint && is(name, "Request"))
        return REQUEST;
    }
    if (c->project->lint && is(name, "DataView"))
      return DATA_VIEW;
    if (c->project->lint && is(name, "Uint8Array"))
      return BYTES;
    if (!c->project->lint && is(name, "Array"))
      return array_length_call(c, name, args);
    if (is(name, "Date") || is(name, "Uint8Array") || is(name, "RegExp"))
      return construct(c, name, args);
    if (!c->project->lint && is(name, "Set") && more(args->child, NULL)) {
      if (lexical_declaration(c, name) || type_owner(c->origin, name))
        return decline(c);
      Type source = expression(c, args->child, NULL);
      if (c->ir->kinds[source] != PULSEC_TK_ARRAY)
        return decline(c);
      return container(c, SET, c->ir->a[source]);
    }
    if (is(name, "Set") && (!more(args->child, NULL) || c->project->lint))
      return container(c, SET, UNKNOWN);
    if ((is(name, "Map") || (c->project->lint && is(name, "WeakMap"))) && !more(args->child, NULL))
      return container(c, MAP, ANY);
    return unmodeled(c);
  }
  if (!c->project->lint && !c->project->no_dom && is(t, "console") && is(t->next, ".") &&
      (is(t->next->next, "log") || is(t->next->next, "warn") || is(t->next->next, "error")) &&
      is(t->next->next->next, "(") && !lexical_declaration(c, t) && !type_owner(c->origin, t)) {
    Token *args = t->next->next->next;
    Type values[32];
    unsigned count;
    *rest = args->next;
    return arguments(c, args, values, &count, 32) ? VOID : decline(c);
  }
  if (c->project->lint && is(t, "console") && is(t->next, ".") &&
      (is(t->next->next, "error") || is(t->next->next, "warn") || is(t->next->next, "log"))) {
    *rest = t->next->next->next;
    return callable(c, VOID, NULL, 0);
  }
  if (c->project->lint && !c->project->no_dom && is(t->next, "(") &&
      (is(t, "queueMicrotask") || is(t, "requestAnimationFrame") || is(t, "atob") || is(t, "btoa"))) {
    if (lexical_declaration(c, t))
      return forward_signature(c, t);
    *rest = t->next->next;
    return is(t, "queueMicrotask") ? VOID : is(t, "requestAnimationFrame") ? NUMBER_TYPE : STR;
  }
  if (c->project->lint && (is(t, "setTimeout") || is(t, "setInterval")) && is(t->next, "(")) {
    *rest = t->next->next;
    return NUMBER_TYPE;
  }
  if (c->project->lint && (is(t, "clearTimeout") || is(t, "clearInterval") || is(t, "queueMicrotask")) && is(t->next, "(")) {
    *rest = t->next->next;
    return VOID;
  }
  if (!c->project->lint && is(t, "Array") && is(t->next, "(")) {
    *rest = t->next->next;
    return array_length_call(c, t, t->next);
  }
  if (!c->project->lint && (is(t, "BigInt") || is(t, "isNaN")) && is(t->next, "(") &&
      !lexical_declaration(c, t) && !type_owner(c->origin, t)) {
    Type arg[1];
    unsigned count;
    *rest = t->next->next;
    if (!arguments(c, t->next, arg, &count, 1) || count != 1 || !arg[0])
      return decline(c);
    if (is(t, "isNaN"))
      return assignable(c->ir, arg[0], NUMBER_TYPE) ? BOOLEAN : decline(c);
    return arg[0] == STR || arg[0] == NUMBER_TYPE || arg[0] == BIGINT || arg[0] == BOOLEAN ? BIGINT : decline(c);
  }
  if (!c->project->lint && is(t, "parseInt") && is(t->next, "(") &&
      !lookup(c, t->text, false) && !lexical_declaration(c, t) && !type_owner(c->origin, t)) {
    Type values[2];
    unsigned count;
    *rest = t->next->next;
    if (!arguments(c, t->next, values, &count, 2) || !count || !assignable(c->ir, values[0], STR) ||
        (count == 2 && !assignable(c->ir, values[1], NUMBER_TYPE)))
      return decline(c);
    return NUMBER_TYPE;
  }
  if (is(t, "Number") && is(t->next, "(")) {
    *rest = t->next->next;
    Type arg[1];
    unsigned count;
    return arguments(c, t->next, arg, &count, 1) ? NUMBER_TYPE : unmodeled(c);
  }
  if (is(t->next, "(") && (is(t, "parseFloat") || is(t, "encodeURIComponent") || is(t, "decodeURIComponent"))) {
    Type arg[1];
    unsigned n;
    *rest = t->next->next;
    if (!arguments(c, t->next, arg, &n, 1) || n != 1 || arg[0] != STR)
      return unmodeled(c);
    return is(t, "parseFloat") ? NUMBER_TYPE : STR;
  }
  if (is(t, "fetch") && is(t->next, "(") && !lookup(c, t->text, false) && !lexical_declaration(c, t)) {
    *rest = t->next->next;
    unmodeled(c);
    return container(c, PROMISE, RESPONSE);
  }
  if (is(t->next, ".") && more(t->next, end)) {
    if (is(t, "Object") && (is(t->next->next, "getPrototypeOf") || is(t->next->next, "prototype")))
      return object_builtin(c, t, rest, end);
    if (is(t, "Symbol") && (is(t->next->next, "iterator") || is(t->next->next, "toStringTag"))) {
      *rest = t->next->next->next;
      return SYMBOL_TYPE;
    }
    Token *method = t->next->next, *args = method->next;
    if (!c->project->lint && is(t, "Number") && !lexical_declaration(c, t) && !type_owner(c->origin, t) &&
        (is(method, "NaN") || is(method, "POSITIVE_INFINITY") || is(method, "NEGATIVE_INFINITY") ||
         is(method, "MAX_VALUE") || is(method, "MIN_VALUE"))) {
      *rest = args;
      return NUMBER_TYPE;
    }
    if (!c->project->lint && is(t, "Number") && !more(args, end) &&
        (is(method, "isFinite") || is(method, "isInteger") || is(method, "isSafeInteger") || is(method, "isNaN")) &&
        !lexical_declaration(c, t) && !type_owner(c->origin, t)) {
      *rest = args;
      return callable(c, BOOLEAN, (Type[]){UNKNOWN}, 1);
    }
    Type explicit_type = BAD;
    if (is(t, "Promise") && is(args, "<") && !lookup(c, t->text, false) && !lexical_declaration(c, t)) {
      Token *close = type_delimiter(args->next, end, ">");
      if (!is(close, ">"))
        return unmodeled(c);
      explicit_type = annotation(c, args->next, close);
      args = close->next;
    }
    if (is(args, "(")) {
      *rest = args->next;
      if (c->project->lint && is(t, "JSON") && is(method, "parse"))
        return ANY;
      if (c->project->lint && is(t, "Iterator") && is(method, "from"))
        return make(c, PULSEC_TK_NOMINAL, "Iterator", ITERATOR, PULSEC_INVALID_ID, 0);
      if (!c->project->lint && is(t, "Array") && is(method, "from") && !lexical_declaration(c, t) &&
          !type_owner(c->origin, t) && !more(find(args->child, NULL, ","), NULL)) {
        Type src = expression(c, args->child, NULL);
        if (src == STR || c->ir->kinds[src] == PULSEC_TK_ARRAY)
          return container(c, 0, src == STR ? STR : c->ir->a[src]);
        return decline(c);
      }
      if (c->project->lint && is(t, "Array") && is(method, "from") && !more(find(args->child, NULL, ","), NULL)) {
        Type src = expression(c, args->child, NULL);
        if (src == ANY)
          return container(c, 0, UNKNOWN);
        if (c->ir->kinds[src] == PULSEC_TK_NOMINAL && c->ir->a[src] == ITERATOR && c->ir->masks[src])
          return container(c, 0, (Type)c->ir->masks[src]);
        if (c->ir->kinds[src] == PULSEC_TK_ARRAY)
          return src;
        return BAD;
      }
      if (!c->project->lint && is(t, "ArrayBuffer") && is(method, "isView") &&
          !lookup(c, t->text, false) && !lexical_declaration(c, t) && !type_owner(c->origin, t)) {
        Type input[1];
        unsigned count;
        return arguments(c, args, input, &count, 1) && count == 1 ? BOOLEAN : decline(c);
      }
      if (!c->project->lint && is(t, "Number") && (is(method, "parseInt") || is(method, "parseFloat")) &&
          !lookup(c, "Number", false) && !lexical_declaration(c, t) && !type_owner(c->origin, t)) {
        Type values[2];
        unsigned count;
        if (!arguments(c, args, values, &count, is(method, "parseInt") ? 2 : 1) || !count ||
            !assignable(c->ir, values[0], STR) || (count == 2 && !assignable(c->ir, values[1], NUMBER_TYPE)))
          return decline(c);
        return NUMBER_TYPE;
      }
      if (is(t, "Math"))
        return math_call(c, method, args);
      if (!c->project->lint && c->project->object_has_own && is(t, "Object") && is(method, "hasOwn") &&
          !lexical_declaration(c, t) && !type_owner(c->origin, t)) {
        Type inputs[2];
        unsigned count;
        if (!arguments(c, args, inputs, &count, 2) || count != 2 || !c->ir->open_records[inputs[0]] ||
            !property_keys(c->ir, inputs[1], 0))
          return decline(c);
        return BOOLEAN;
      }
      if (is(t, "Object") && (is(method, "entries") || is(method, "values")) && !lexical_declaration(c, t)) {
        Type source = expression(c, args->child, NULL);
        IR *ir = c->ir;
        Type value = BAD;
        if (ir->projections[source])
          value = string_index(c, ir->projections[source]);
        if (ir->kinds[source] == PULSEC_TK_RECORD && ir->b[source] &&
            ir->keys[ir->a[source]] == PULSEC_KEY_INDEX_STRING)
          value = ir->props[ir->a[source]];
        if (!c->project->lint) {
          if (type_owner(c->origin, t) || more(find(args->child, NULL, ","), NULL))
            return decline(c);
          if (!value || ir->b[source] != 1)
            return decline(c);
        }
        if (is(method, "values"))
          return container(c, 0, value);
        if (!value)
          value = make(c, PULSEC_TK_NOMINAL, "unknown entry", OPAQUE, PULSEC_INVALID_ID, 0);
        if (!value || ir->ne > LIMIT - 2)
          return BAD;
        unsigned first = ir->ne;
        ir->elements[ir->ne++] = STR;
        ir->elements[ir->ne++] = value;
        return container(c, 0, make(c, PULSEC_TK_TUPLE, "tuple", first, 2, 2));
      }
      if (c->project->lint && is(t, "Object") && is(method, "getOwnPropertyDescriptors") &&
          !lexical_declaration(c, t) && args->child->kind == WORD && !more(args->child->next, NULL)) {
        Type src = expression(c, args->child, NULL);
        if (c->ir->kinds[src] == PULSEC_TK_RECORD && c->ir->b[src] &&
            c->ir->keys[c->ir->a[src]] == PULSEC_KEY_INDEX_STRING)
          return OBJECT;
        return BAD;
      }
      if (c->project->lint && is(t, "Object") && is(method, "assign")) {
        Token *comma = find(args->child, NULL, ",");
        Type target = expression(c, args->child, comma);
        if (!is(comma, ",") || !target)
          return BAD;
        Type result = target;
        while (is(comma, ",")) {
          Token *value = comma->next;
          if (!more(value, NULL))
            break;
          comma = find(value, NULL, ",");
          Type source = expression(c, value, comma);
          if (!source && is(value, "{") && value->next == comma) {
            Token *field = value->child;
            while (field->kind == WORD && !is(field, "then") && !is(field, "__proto__") &&
                   (!more(field->next, NULL) || is(field->next, ",")))
              field = field->next->next;
            if (!more(field, NULL))
              source = OBJECT;
          }
          /* A property missing from a union arm produces an error type.
             Only accept the call when all declared sources and the target
             are independently plain. An unresolved member is not absent. */
          if (!source && result == target && !more(comma, NULL) && value->kind == WORD &&
              is(value->next, ".") && value->next->next->kind == WORD && value->next->next->next == comma &&
              promise_flags(c->ir, target, 0) == COMPUTED) {
            Binding *base = lookup(c, value->text, false);
            if (base && c->ir->kinds[base->type] == PULSEC_TK_UNION) {
              Token *key = value->next->next;
              Type rest = present_arm(c, base->type, key, 0);
              Type field = projected_member(c, rest, key, 0);
              if (field && promise_flags(c->ir, field, 0) == COMPUTED)
                source = field;
            }
          }
          if (!source)
            return BAD;
          result = pair(c, result, source, true);
        }
        return result;
      }
      if (c->project->lint && is(t, "Object") &&
          (is(method, "defineProperty") || is(method, "defineProperties") || is(method, "setPrototypeOf") || is(method, "freeze"))) {
        Token *target = args->child;
        Type base = expression(c, target, find(target, NULL, ","));
        return is(method, "setPrototypeOf") ? ANY : base;
      }
      if (c->project->lint && is(t, "Reflect") && is(method, "construct"))
        return ANY;
      if (c->project->lint && is(t, "Object") && is(method, "keys"))
        return container(c, 0, STR);
      if (c->project->lint && is(t, "Promise") && is(method, "all") && !explicit_type &&
          !lexical_declaration(c, t) && is(args->child, "[") && !more(args->child->next, NULL)) {
        Type tuple = tuple_values(c, args->child, true);
        if (!tuple)
          tuple = make(c, PULSEC_TK_NOMINAL, "unresolved tuple", OPAQUE, PULSEC_INVALID_ID, 0);
        return container(c, PROMISE, tuple);
      }
      bool empty = !more(args->child, NULL);
      Type v = empty ? VOID : expression(c, args->child, NULL);
      if (is(t, "Object") && is(method, "keys") && !c->project->lint &&
          !lookup(c, "Object", false) && !lexical_declaration(c, t) && !type_owner(c->origin, t)) {
        IR *ir = c->ir;
        Type bound = ir->kinds[v] == PULSEC_TK_TYPE_PARAM && ir->b[v] < ir->count ? ir->b[v] : v;
        if (v == PARAM && !more(args->child->next, NULL)) {
          Binding *parameter = lookup(c, args->child->text, false);
          if (parameter && parameter->type == PARAM)
            bound = parameter->bound;
        }
        if (bound == OBJECT || ir->kinds[bound] == PULSEC_TK_RECORD || ir->open_records[bound] ||
            ir->kinds[bound] == PULSEC_TK_ARRAY || ir->kinds[bound] == PULSEC_TK_TUPLE)
          return container(c, 0, STR);
        return decline(c);
      }
      if (is(t, "Object") && is(method, "create") && v == NULL_TYPE)
        return ANY;
      if (is(t, "JSON") && is(method, "stringify") && v)
        return STR;
      if (is(t, "Promise") && !lookup(c, t->text, false) && !lexical_declaration(c, t)) {
        if (is(method, "resolve") && explicit_type) {
          if (!assignable(c->ir, v, explicit_type))
            unmodeled(c);
          return container(c, PROMISE, awaited(c, explicit_type, 0));
        }
        if (is(method, "resolve") && c->ir->kinds[v] == PULSEC_TK_NOMINAL && c->ir->a[v] == PROMISE_LIKE)
          return container(c, PROMISE, (Type)c->ir->masks[v]);
        if (is(method, "resolve"))
          return thenable(c->ir, v, 0) ? v : container(c, PROMISE, v ? v : UNKNOWN);
        if (is(method, "reject"))
          return container(c, PROMISE, NEVER);
        if (c->project->lint && is(method, "all") && !explicit_type && !lexical_declaration(c, t) &&
            c->ir->kinds[v] == PULSEC_TK_ARRAY) {
          Type item = awaited(c, c->ir->a[v], 0);
          if (item)
            return container(c, PROMISE, container(c, 0, item));
        }
        if (is(method, "all") || is(method, "race") || is(method, "allSettled") || is(method, "any")) {
          unmodeled(c);
          return container(c, PROMISE, UNKNOWN);
        }
      }
      if (is(t, "Date") && ((is(method, "now") && empty) || (c->project->lint && is(method, "UTC"))))
        return NUMBER_TYPE;
      if (!c->project->lint && is(t, "Number") && is(method, "isNaN") && !lexical_declaration(c, t) &&
          !empty && v && !more(find(args->child, NULL, ","), NULL))
        return BOOLEAN;
      if (is(t, "Number") && (is(method, "isFinite") || is(method, "isInteger") || is(method, "isSafeInteger")) &&
          !empty)
        return BOOLEAN;
      if (is(t, "Array") && is(method, "isArray") && !empty)
        return BOOLEAN;
      if (c->project->lint && is(t, "AbortSignal") && (is(method, "any") || is(method, "timeout") || is(method, "abort")))
        return ABORT_SIGNAL;
    }
  }
  if (t->kind == WORD) {
    *rest = t->next;
    return forward_signature(c, t);
  }
  return unmodeled(c);
}
/* A branch refinement belongs to a single binding and (optionally) a
   single field. Branch contexts never mutate the parent's binding list. */
static bool element_or_nullish(IR *ir, Type type, unsigned depth) {
  if (depth > 16)
    return false;
  if (ir->kinds[type] == PULSEC_TK_UNION)
    return element_or_nullish(ir, ir->elements[ir->a[type]], depth + 1) &&
           element_or_nullish(ir, ir->elements[ir->a[type] + 1], depth + 1);
  return type == DOM_ELEMENT || type == UNDEFINED || type == NULL_TYPE;
}

static Type without_undefined(IR *ir, Type type) {
  if (ir->kinds[type] == PULSEC_TK_UNION) {
    Type a = ir->elements[ir->a[type]], b = ir->elements[ir->a[type] + 1];
    if (a == UNDEFINED || b == UNDEFINED)
      return without_undefined(ir, a == UNDEFINED ? b : a);
  }
  return type;
}

/* Only project a unique owner. Overlapping members require a separate
   intersection of their value types and optionality. */
static bool member_owner(IR *ir, Type id, const char *key, Type *owner, unsigned depth) {
  if (depth >= 48 || ++ir->visits > ir->visit_limit)
    return false;
  if (ir->kinds[id] == PULSEC_TK_INTERSECTION)
    return member_owner(ir, ir->elements[ir->a[id]], key, owner, depth + 1) &&
           member_owner(ir, ir->elements[ir->a[id]+1], key, owner, depth + 1);
  if (ir->kinds[id] != PULSEC_TK_RECORD)
    return false;
  if (property(ir, id, key)) {
    if (*owner)
      return false;
    *owner = id;
  }
  return true;
}

static bool readonly_event_field(IR *ir, Type id, const char *key) {
  if (ir->kinds[id] != PULSEC_TK_INTERSECTION || eq(key, "currentTarget"))
    return false;
  Type left = ir->elements[ir->a[id]], right = ir->elements[ir->a[id] + 1];
  if (!event_remainder(ir, left) || ir->kinds[right] != PULSEC_TK_RECORD || property(ir, right, key))
    return false;
  Type fields = ir->event_fields[left];
  if (ir->kinds[fields] == PULSEC_TK_RECORD)
    for (unsigned i = ir->a[fields]; i < ir->a[fields] + ir->b[fields]; i++)
      if (eq(ir->key_names[i], key))
        return (ir->prop_flags[i] & PULSEC_FLAG_READONLY) != 0;
  return false;
}

static Type property_type(Context *c, Type record_id, const char *key, bool write) {
  IR *ir = c->ir;
  if (c->project->lint && !write && tagged(ir, record_id, GLOBAL_OBJECT) && eq(key, "process"))
    return ANY;
  if (!c->project->lint && !write) {
    if (tagged(ir, record_id, INTL_SEGMENTER) && eq(key, "segment")) {
      Type parts = make(c, PULSEC_TK_NOMINAL, "Intl.Segments", INTL_SEGMENTS, PULSEC_INVALID_ID, 0);
      return callable(c, parts, (Type[]){STR}, 1);
    }
    if (tagged(ir, record_id, GLOBAL_OBJECT) && eq(key, "DOMException") && !c->project->no_dom)
      return builtin_constructor(c, "typeof DOMException", DOM_EXCEPTION_CTOR);
    if (eq(key, "length") && ir->kinds[record_id] == PULSEC_TK_TYPE_PARAM &&
        array_constraint(ir, ir->b[record_id], 0))
      return NUMBER_TYPE;
    if (eq(key, "length") && (returns(ir, record_id) || tagged(ir, record_id, FUNCTION_VALUE)))
      return NUMBER_TYPE;
    if (callable_record(ir, record_id))
      record_id = ir->elements[ir->a[record_id] + 1];
    if (ir->kinds[record_id] == PULSEC_TK_INTERSECTION) {
      Type left = ir->elements[ir->a[record_id]], right = ir->elements[ir->a[record_id] + 1];
      Type owner = BAD;
      if (member_owner(ir, record_id, key, &owner, 0) && owner)
        return property_type(c, owner, key, false);
      if (event_remainder(ir, left) && ir->kinds[right] == PULSEC_TK_RECORD) {
        if (eq(key, "currentTarget"))
          return property_type(c, right, key, false);
        if (property(ir, right, key))
          return decline(c);
        record_id = left;
      }
    }
    if (event_remainder(ir, record_id) || event_type(ir, record_id)) {
      if (property(ir, ir->event_fields[record_id], key))
        return property_type(c, ir->event_fields[record_id], key, false);
      if (eq(key, "type"))
        return STR;
      if (eq(key, "bubbles") || eq(key, "cancelable") || eq(key, "defaultPrevented"))
        return BOOLEAN;
      if (eq(key, "timeStamp"))
        return NUMBER_TYPE;
    }
  }
  if (!c->project->lint && !write && ir->kinds[record_id] == PULSEC_TK_UNION) {
    Token text = {.text = format(c->scratch, "'%s'", key)};
    return indexed_value(c, record_id, literal_type(c, &text, NULL), 0);
  }
  if (ir->indexed_fields[record_id]) {
    Type fields = ir->indexed_fields[record_id];
    if (!property(ir, fields, key))
      return write ? decline(c) : dictionary_item(ir, record_id);
    record_id = fields;
  }
  if (record_id && record_id == ir->template_strings)
    record_id = ir->elements[ir->a[record_id] + 1];
  Type value = property(ir, record_id, key);
  if (!value)
    return unmodeled(c);
  for (unsigned i = ir->a[record_id]; i < ir->a[record_id] + ir->b[record_id]; i++) {
    if (!eq(ir->key_names[i], key))
      continue;
    if (write && (ir->prop_flags[i] & PULSEC_FLAG_READONLY))
      return unmodeled(c);
    if (ir->prop_flags[i] & PULSEC_FLAG_OPTIONAL)
      return pair(c, value, UNDEFINED, false);
  }
  return value;
}

static Type refined_property(Context *c, Binding *base, Token *key) {
  for (Refinement *r = c->refinements; r; r = r->next)
    if (r->base == base && is(key, r->field))
      return r->type;
  return BAD;
}

/* A typeof test can partition closed unions of callbacks and records.
   An opaque or callable interface cannot be assigned to either side. */
static Type function_arm(Context *c, Type value, bool yes, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 24 || ++ir->visits > ir->visit_limit)
    return BAD;
  if (ir->kinds[value] == PULSEC_TK_UNION) {
    Type a = function_arm(c, ir->elements[ir->a[value]], yes, depth + 1);
    Type b = function_arm(c, ir->elements[ir->a[value] + 1], yes, depth + 1);
    return a == NEVER ? b : b == NEVER ? a : pair(c, a, b, false);
  }
  if (returns(ir, value))
    return yes ? value : NEVER;
  if (value == VOID || value == NULL_TYPE || value == UNDEFINED || ir->strings[value])
    return yes ? NEVER : value;
  Projection *p = ir->projections[value];
  if (p && is(p->decl, "{") && p->decl->child->kind == WORD && is(p->decl->child->next, ":") &&
      !more(find(p->decl->child, NULL, "("), NULL))
    return yes ? NEVER : value;
  if (p && is(p->decl, "interface") && ir->promise_flags[value] == COMPUTED) {
    Token *body = type_delimiter(p->decl->next, NULL, "{");
    for (Token *m = body->child; more(m, NULL); m = m->next) {
      if (m->kind != WORD || !is(m->next, "(") || !is(m->next->next, ":"))
        return BAD;
      m = field_end(m->next->next->next);
      if (!is(m, ";") && more(m, NULL))
        return BAD;
      if (!m)
        break;
    }
  } else if (ir->kinds[value] != PULSEC_TK_RECORD)
    return BAD;
  return yes ? NEVER : value;
}

static bool only_field_reads(Token *t, Token *base, Token *key) {
  for (; more(t, NULL); t = t->next) {
    if ((is(t, base->text) && (!is(t->next, ".") || !is(t->next->next, key->text) || !is(t->next->next->next, "."))) ||
        (t->child && !only_field_reads(t->child, base, key)) || t->parts)
      return false;
  }
  return true;
}

/* Remove only string arms. An unresolved arm may itself be a tuple
   with a different element type, so it must prevent selection. */
static Type nonstring_tuple(Context *c, Type value, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 24 || ++ir->visits > ir->visit_limit)
    return BAD;
  if (ir->strings[value])
    return NEVER;
  if (ir->kinds[value] == PULSEC_TK_TUPLE)
    return value;
  if (ir->kinds[value] != PULSEC_TK_UNION)
    return BAD;
  Type left = nonstring_tuple(c, ir->elements[ir->a[value]], depth + 1);
  Type right = nonstring_tuple(c, ir->elements[ir->a[value] + 1], depth + 1);
  return left == NEVER ? right : right == NEVER ? left : pair(c, left, right, false);
}

static void after_string_continue(Context *c, Token *guard, Token *body) {
  if (!is(guard, "typeof") || !is(guard->next->next, "===") || !is(body, "{"))
    return;
  Token *tag = guard->next->next->next;
  if ((!is(tag, "'string'") && !is(tag, "\"string\"")) || more(tag->next, NULL))
    return;
  Binding *b = lookup(c, guard->next->text, false);
  if (!b || b->mutable || c->ir->kinds[b->type] != PULSEC_TK_UNION)
    return;
  Token *jump = body->child;
  while (is(jump, "if") && is(jump->next, "(") && is(jump->next->next, "{"))
    jump = jump->next->next->next;
  if (!is(jump, "continue") || more(is(jump->next, ";") ? jump->next->next : jump->next, NULL))
    return;
  Type rest = nonstring_tuple(c, b->type, 0);
  if (rest && rest != NEVER)
    bind(c, guard->next, rest, false, false);
}

static void lint_guard(Context *yes, Context *no, Token *guard, Token *body) {
  Token *name = guard->next, *op = name->next, *tag = op->next;
  if (is(guard, "typeof") && is(op, "===") && (is(tag, "'number'") || is(tag, "\"number\"")) &&
      !more(tag->next, NULL) && lookup(yes, name->text, false))
    bind(yes, name, NUMBER_TYPE, false, false);
  if (is(name, "!==") && is(op, "true") && !more(tag, NULL)) {
    Binding *b = lookup(yes, guard->text, false);
    IR *ir = yes->ir;
    if (b && !b->mutable && ir->kinds[b->type] == PULSEC_TK_UNION) {
      Type a = ir->elements[ir->a[b->type]], other = ir->elements[ir->a[b->type] + 1];
      if ((a == TRUE_TYPE && other == REGEXP) || (other == TRUE_TYPE && a == REGEXP))
        bind(yes, guard, REGEXP, false, false);
    }
  }
  if (is(guard, "typeof") && is(op, "===") && (is(tag, "'function'") || is(tag, "\"function\"")) &&
      !more(tag->next, NULL)) {
    Binding *b = lookup(yes, name->text, false);
    if (b && yes->ir->kinds[b->type] == PULSEC_TK_UNION) {
      Type a = function_arm(yes, b->type, true, 0), d = function_arm(no, b->type, false, 0);
      if (a && d && a != NEVER && d != NEVER) {
        bind(yes, name, a, false, false);
        bind(no, name, d, false, false);
      }
    }
  }
  if (!more(name, NULL) && guard->kind == WORD) {
    Binding *b = lookup(yes, guard->text, false);
    if (b && yes->ir->kinds[b->type] == PULSEC_TK_UNION) {
      Type value = without_undefined(yes->ir, b->type);
      if (yes->ir->kinds[value] == PULSEC_TK_UNION) {
        Type a = yes->ir->elements[yes->ir->a[value]], d = yes->ir->elements[yes->ir->a[value]+1];
        a = without_undefined(yes->ir, a);
        d = without_undefined(yes->ir, d);
        if ((a == FALSE_TYPE && returns(yes->ir, d)) || (d == FALSE_TYPE && returns(yes->ir, a)))
          bind(yes, guard, a == FALSE_TYPE ? d : a, false, false);
      }
    }
  }
  if (!is(name, ".") || op->kind != WORD || more(tag, NULL) || !is(body, "{"))
    return;
  Binding *b = lookup(yes, guard->text, false);
  if (!b || projected_member(yes, b->type, op, 0) != UNDEFINED)
    return;
  /* The field is never in the truthy arm. Keep visiting other statements
     and do not extend the fact across a replacement of the receiver. */
  if (!only_field_reads(body->child, guard, op))
    return;
  Refinement *r = NEW(yes->scratch, Refinement);
  *r = (Refinement){b, op->text, NEVER, yes->refinements};
  yes->refinements = r;
}

/* An optional false tag is falsy both when absent and when present. */
static Type boolean_arm(Context *c, Type value, const char *key, bool yes, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 32 || ++ir->visits > ir->visit_limit)
    return BAD;
  if (ir->kinds[value] == PULSEC_TK_UNION) {
    Type left = boolean_arm(c, ir->elements[ir->a[value]], key, yes, depth + 1);
    Type right = boolean_arm(c, ir->elements[ir->a[value]+1], key, yes, depth + 1);
    if (!left || !right)
      return BAD;
    return left == NEVER ? right : right == NEVER ? left : pair(c, left, right, false);
  }
  if (ir->kinds[value] != PULSEC_TK_RECORD)
    return BAD;
  for (unsigned i = ir->a[value]; i < ir->a[value] + ir->b[value]; i++) {
    Type tag = ir->props[i];
    if (eq(ir->key_names[i], key) && ir->kinds[tag] == PULSEC_TK_LITERAL &&
        ir->masks[tag] == ir->masks[BOOLEAN] && (!ir->a[tag] || !(ir->prop_flags[i] & PULSEC_FLAG_OPTIONAL)))
      return ir->a[tag] == yes ? value : NEVER;
  }
  return BAD;
}

/* Retain every variant with the requested tag. Open discriminants
   disable narrowing because they can overlap any case. */
static Type tagged_arm(Context *c, Type type, Token *key, Type tag, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 48 || ++ir->visits > ir->visit_limit)
    return BAD;
  if (ir->kinds[type] == PULSEC_TK_UNION) {
    Type a = tagged_arm(c, ir->elements[ir->a[type]], key, tag, depth + 1);
    Type b = tagged_arm(c, ir->elements[ir->a[type] + 1], key, tag, depth + 1);
    return !a || !b ? BAD : a == NEVER ? b : b == NEVER ? a : pair(c, a, b, false);
  }
  Type fields = ir->indexed_fields[type] ? ir->indexed_fields[type] : type;
  if (ir->kinds[fields] != PULSEC_TK_RECORD)
    return BAD;
  for (unsigned i = ir->a[fields]; i < ir->a[fields] + ir->b[fields]; i++) {
    Type field = ir->props[i];
    if (eq(ir->key_names[i], key->text) && ir->literals[field] && ir->strings[field])
      return assignable(ir, tag, field) ? type : NEVER;
  }
  return BAD;
}

static void narrow_tag(Context *c, Token *name, Token *key, Type tag) {
  Binding *b = lookup(c, name->text, false);
  if (!b || b->mutable || c->ir->kinds[b->type] != PULSEC_TK_UNION || !tag)
    return;
  Type arm = tagged_arm(c, b->type, key, tag, 0);
  if (arm && arm != NEVER) {
    c->scope = c->env;
    bind(c, name, arm, false, false);
  }
}

/* An explicit assertion can refine an unknown string index to a closed
   record. Verify every named requirement against every target branch. */
static bool indexed_refinement(Context *c, Type fields, Type target, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 48 || ++ir->visits > ir->visit_limit)
    return false;
  if (ir->kinds[target] == PULSEC_TK_UNION)
    return indexed_refinement(c, fields, ir->elements[ir->a[target]], depth + 1) &&
           indexed_refinement(c, fields, ir->elements[ir->a[target] + 1], depth + 1);
  if (ir->kinds[target] != PULSEC_TK_RECORD || ir->kinds[fields] != PULSEC_TK_RECORD)
    return false;
  for (unsigned i = ir->a[fields]; i < ir->a[fields] + ir->b[fields]; i++) {
    unsigned j = ir->a[target], end = j + ir->b[target];
    while (j < end && !eq(ir->key_names[i], ir->key_names[j]))
      j++;
    bool optional = ir->prop_flags[i] & PULSEC_FLAG_OPTIONAL;
    if (j == end) {
      if (!optional)
        return false;
      continue;
    }
    if ((!optional && (ir->prop_flags[j] & PULSEC_FLAG_OPTIONAL) && !assignable(ir, UNDEFINED, ir->props[i])) ||
        !assignable(ir, ir->props[j], ir->props[i]))
      return false;
  }
  return true;
}

static bool numeric_value(Type type)
  _ensures(return == (type == NUMBER_TYPE || type == BIGINT))
{
  return type == NUMBER_TYPE || type == BIGINT;
}

/* The guard proves array shape only. Keep unknown elements opaque
   across both the remaining conjuncts and the true branch. */
static void refine_array_field(Context *c, Token *test, Token *end) {
  Token *key = test->next->next;
  if (test->kind != WORD || !is(test->next, ".") || key->kind != WORD || !is(key->next, "&&") ||
      !more(key->next, end))
    return;
  Token *array = key->next->next, *call = array->next->next->next;
  if (!is(array, "Array") || !is(array->next, ".") || !is(array->next->next, "isArray") || !is(call, "(") ||
      !is(call->child, test->text) || !is(call->child->next, ".") || !is(call->child->next->next, key->text) ||
      more(call->child->next->next->next, NULL) || lookup(c, "Array", false) || lexical_declaration(c, array) ||
      type_owner(c->origin, array))
    return;
  /* Only continue through a conjunction of direct field reads. */
  for (Token *tail = call->next; more(tail, end);) {
    Token *base = tail->next;
    if (!is(tail, "&&") || !is(base, test->text) || !is(base->next, ".") || !is(base->next->next, key->text))
      return;
    tail = base->next->next->next;
    while (more(tail, end) && is(tail, ".") && tail->next->kind == WORD)
      tail = tail->next->next;
    if (more(tail, end) && (is(tail, ">") || is(tail, "<") || is(tail, "===")) && tail->next->kind == NUMBER)
      tail = tail->next->next;
  }
  Binding *b = lookup(c, test->text, false);
  if (!b || b->mutable)
    return;
  Type value = property_type(c, b->type, key->text, false);
  if (value != UNKNOWN && !(c->ir->kinds[value] == PULSEC_TK_UNION &&
      (c->ir->elements[c->ir->a[value]] == UNKNOWN || c->ir->elements[c->ir->a[value]+1] == UNKNOWN)))
    return;
  Refinement *r = NEW(c->scratch, Refinement);
  *r = (Refinement){b, key->text, container(c, 0, UNKNOWN), c->refinements};
  c->refinements = r;
}

/* Keep the positive array arm only when all other alternatives are
   known non-arrays. A structural object may itself be an array. */
static Type array_alternative(Context *c, Type type, unsigned depth) {
  IR *ir = c->ir;
  if (depth >= 32 || ++ir->visits > ir->visit_limit)
    return BAD;
  if (ir->kinds[type] == PULSEC_TK_ARRAY)
    return type;
  if (type == STR || type == NUMBER_TYPE || type == BOOLEAN || type == NULL_TYPE || type == UNDEFINED || type == REGEXP)
    return NEVER;
  if (ir->kinds[type] != PULSEC_TK_UNION)
    return BAD;
  Type a = array_alternative(c, ir->elements[ir->a[type]], depth + 1);
  Type b = array_alternative(c, ir->elements[ir->a[type] + 1], depth + 1);
  return a == NEVER ? b : b == NEVER ? a : BAD;
}

static void refine(Context *c, Token *test, Token *end, bool yes) {
  IR *ir = c->ir;
  bool negated = is(test, "!");
  bool kind = is(test, "typeof");
  Token *name = negated || kind ? test->next : test;
  if (!more(name, end) || name->kind != WORD)
    return;
  Binding *b = lookup(c, name->text, false);
  if (!b || !b->type)
    return;
  Token *op = name->next, *key = NULL;
  Type value = b->type;
  /* The condition has already checked the call. Only an unknown input
     can be replaced directly without computing an intersection. */
  if (!c->project->lint && yes && !kind && !negated && !b->mutable && !ir->generic[value] &&
      !ir->overload[value] && !ir->assertion[value] && ir->kinds[ir->narrowed[value]] == PULSEC_TK_RECORD &&
      is(op, "(") && op->next == end && (is(end, "&&") || is(end, "?"))) {
    Token *arg = op->child;
    Binding *input = lookup(c, arg->text, false);
    if (arg->kind == WORD && !more(arg->next, NULL) && input && !input->mutable && input->type == UNKNOWN) {
      c->scope = c->env;
      bind(c, arg, ir->narrowed[value], false, false);
    }
    return;
  }
  if (more(op, end) && is(op, ".")) {
    key = op->next;
    if (!c->project->lint && yes && !kind && !negated && is(key->next, "===") &&
        key->next->next->kind == STRING && !more(key->next->next->next, end) && ir->kinds[value] == PULSEC_TK_UNION) {
      narrow_tag(c, name, key, literal_type(c, key->next->next, NULL));
      return;
    }
    if (!c->project->lint && !kind && !b->mutable && !more(key->next, end) && ir->kinds[value] == PULSEC_TK_UNION) {
      Type arm = boolean_arm(c, value, key->text, yes != negated, 0);
      if (arm && arm != NEVER) {
        c->scope = c->env;
        bind(c, name, arm, false, false);
      }
      return;
    }
    if (ir->kinds[b->type] != PULSEC_TK_RECORD)
      return;
    op = key->next;
    value = refined_property(c, b, key);
    if (!value)
      value = property_type(c, b->type, key->text, false);
  }
  Type target = BAD;
  if (!more(op, end)) {
    if (yes != negated) {
      target = without_undefined(ir, value);
      if (!c->project->lint && ir->kinds[target] == PULSEC_TK_UNION) {
        Type a = ir->elements[ir->a[target]], b = ir->elements[ir->a[target] + 1];
        if (a == NULL_TYPE || b == NULL_TYPE)
          target = a == NULL_TYPE ? b : a;
      }
    }
  } else if (kind && is(op, "===") && !more(op->next->next, end) &&
             (is(op->next, "\"string\"") || is(op->next, "'string'"))) {
    if (ir->strings[value])
      target = yes ? value : NEVER;
    else if (ir->kinds[value] == PULSEC_TK_UNION) {
      Type a = ir->elements[ir->a[value]], btype = ir->elements[ir->a[value] + 1];
      if (ir->strings[a] != ir->strings[btype])
        target = ir->strings[a] == yes ? a : btype;
    }
  } else if (!more(op->next->next, end) &&
             ((is(op->next, "undefined") && (is(op, "===") || is(op, "!=="))) ||
              (is(op->next, "null") && (is(op, "==") || is(op, "!="))))) {
    if (yes == (is(op, "!==") || is(op, "!=")))
      target = without_undefined(ir, value);
  } else if (yes && value == STR && !key && !negated && !kind && is(op, "===")) {
    for (Token *p = name; more(p, end);) {
      if (!is(p, name->text) || !is(p->next, "===") || p->next->next->kind != STRING)
        return;
      Type item = literal_type(c, p->next->next, NULL);
      target = target ? pair(c, target, item, false) : item;
      p = p->next->next->next;
      if (more(p, end)) {
        if (!is(p, "||"))
          return;
        p = p->next;
      }
    }
  }
  if (!target || target == value)
    return;
  if (key) {
    Refinement *r = NEW(c->scratch, Refinement);
    *r = (Refinement){b, key->text, target, c->refinements};
    c->refinements = r;
  } else {
    Binding *copy = NEW(c->scratch, Binding);
    *copy = (Binding){.name = name->text, .type = target, .next = c->env};
    c->env = copy;
  }
}

/* A static mapper with a single final assertion exposes its nominal
   return type. Reject overloads, shadowing and other return paths. */
static Type mapper_result(Context *c, Token *base) {
  Type result = BAD;
  if (base->kind != WORD)
    return BAD;
  if (!more(base->next, NULL)) {
    Type fn = expression(c, base, NULL);
    result = returns(c->ir, fn);
    if (!c->ir->overload[fn] && !c->ir->generic[fn] &&
        (result == VOID || thenable(c->ir, result, 0)))
      return result;
  } else {
    Projection *self = c->ir->projections[c->self];
    if (!self || !is(self->decl, "class") || !is(self->decl->next, base->text) || self->owner != c->origin ||
        lookup(c, base->text, false) || !is(base->next, ".") || more(base->next->next->next, NULL))
      return BAD;
    Token *body = type_delimiter(self->decl->next, NULL, "{");
    for (Token *t = body->child; more(t, NULL); t = t->next) {
      if (!is(t, "static") || !is(t->next, base->next->next->text))
        continue;
      Token *params = t->next->next;
      if (is(params, "<"))
        params = type_delimiter(params->next, NULL, ">")->next;
      if (result || !is(params, "(") || !is(params->next, "{"))
        return BAD;
      Token *ret = params->next->child;
      while (is(ret, "const")) {
        Token *stop = statement_end(ret, NULL);
        if (!is(stop, ";"))
          return BAD;
        ret = stop->next;
      }
      if (!is(ret, "return") || ret->line != ret->next->line || ret->next->kind != WORD)
        return BAD;
      Token *cast = ret->next->next;
      while (is(cast, ".") && cast->next->kind == WORD && is(cast->next->next, "("))
        cast = cast->next->next->next;
      Token *stop = statement_end(ret, NULL);
      if (!is(cast, "as") || !is(stop, ";") || more(stop->next, NULL))
        return BAD;
      result = annotation(c, cast->next, stop);
      if (!result)
        return BAD;
    }
  }
  return c->ir->projections[result] && thenable(c->ir, result, 0) ? result : BAD;
}

static Token *generic_arrow(Token *t, Token *end) {
  if (!is(t, "<") || t->next->kind != WORD)
    return NULL;
  Token *close = type_delimiter(t->next, end, ">");
  if (!is(close, ">") || !is(close->next, "(") || type_delimiter(t->next, close, ",") != close ||
      (t->next->next != close && !is(t->next->next, "extends")))
    return NULL;
  Token *list = close->next;
  if (is(list->next, "=>") || (is(list->next, ":") && is(type_delimiter(list->next, end, "=>"), "=>")))
    return list;
  return NULL;
}

/* Instantiate the public signature in the declaring environment. Only
   the owner visits the initializer body, including its return checks. */
static Type checked_arrow(Context *c, Token *start, Token *end, bool signature) {
  Token *close = type_delimiter(start->next, end, ">"), *params = close->next;
  if (!is(close, ">") || !is(params, "(") || !is(params->next, ":"))
    return decline(c);
  Token *arrow = type_delimiter(params->next->next, end, "=>");
  if (!more(arrow, end) || !more(arrow->next, end) || !is(arrow, "=>") || c->usage)
    return decline(c);
  Context local = *c;
  local.scope = c->env;
  FunctionSlots *slots = function_slots(&local, start->next, close);
  if (!slots)
    return decline(c);
  slots->result_end = arrow;
  Type fn = signature ? function(&local, params, params->next->next, arrow, false, true)
                      : expression(&local, params, end);
  if (!fn || !returns(c->ir, fn) || c->ir->narrowed[fn])
    return decline(c);
  c->ir->slots[fn] = slots;
  c->ir->generic[fn] = start->next;
  return fn;
}

static bool boolean_literal(IR *ir, Type id) {
  return ir->kinds[id] == PULSEC_TK_LITERAL && ir->masks[id] == ir->masks[BOOLEAN];
}

/* A missing optional field can overlap another optional field. Require
   a contradictory required target field on every possible target arm. */
static bool disjoint_records(IR *ir, Type source, Type target, unsigned depth) {
  if (depth >= 48 || ++ir->visits > ir->visit_limit || ir->kinds[source] != PULSEC_TK_RECORD)
    return false;
  if (ir->b[source] && ir->keys[ir->a[source]] == PULSEC_KEY_INDEX_STRING)
    return false;
  if (ir->kinds[target] == PULSEC_TK_UNION)
    return disjoint_records(ir, source, ir->elements[ir->a[target]], depth + 1) &&
           disjoint_records(ir, source, ir->elements[ir->a[target] + 1], depth + 1);
  if (ir->kinds[target] != PULSEC_TK_RECORD)
    return false;
  for (unsigned i = ir->a[target]; i < ir->a[target] + ir->b[target]; i++) {
    if ((ir->prop_flags[i] & PULSEC_FLAG_OPTIONAL) || ir->keys[i] == PULSEC_KEY_INDEX_STRING)
      continue;
    Type from = property(ir, source, ir->key_names[i]), to = ir->props[i];
    if ((boolean_literal(ir, from) && boolean_literal(ir, to) && !assignable(ir, from, to)) ||
        (from == UNDEFINED && ir->kinds[to] == PULSEC_TK_TUPLE))
      return true;
  }
  return false;
}

static Type expr(Context *c, Token *t, Token *end) {
  if (!more(t, end))
    return unmodeled(c);
  IR *ir = c->ir;
  /* Commas and angle brackets in a return annotation are not operators. */
  if (!c->project->lint && is(t, "function") && (t->next->kind == WORD || (is(t->next, "(") && is(t->next->next, ":")))) {
    Token *rest = t;
    Type value = atom(c, t, &rest, end);
    return value && !more(rest, end) ? value : decline(c);
  }
  if (!c->project->lint && c->project->iterator_helpers && is(t, "Iterator") && is(t->next, ".") &&
      is(t->next->next, "from") && !lookup(c, t->text, false) && !lexical_declaration(c, t) && !type_owner(c->origin, t))
    return iterator_helper(c, t->next->next->next, end);
  if (c->project->lint && is(t, "class") && is(t->next, "<") && is(t->next->next->next, ">") &&
      is(t->next->next->next->next, "extends")) {
    Token *parent = t->next->next->next->next->next;
    Token *body = type_delimiter(parent, end, "{");
    if (is(body, "{") && !more(body->next, end) && is(parent->next, "<") &&
        is(parent->next->next, t->next->next->text) && is(parent->next->next->next, ">") &&
        parent->next->next->next->next == body && !more(find(body->child, NULL, "constructor"), NULL)) {
      Type instance = projection(c, c->origin, t);
      Type ctor = callable(c, instance, NULL, 0);
      if (ctor)
        c->ir->constructor[ctor] = true;
      return ctor;
    }
  }
  Token *params = is(t, "async") ? t->next : t;
  if (c->project->lint && is(params, "function") && is(params->next, "*") && is(params->next->next, "(") &&
      is(params->next->next->next, "{") && !more(params->next->next->next->next, end))
    return make(c, PULSEC_TK_NOMINAL, "generator function", FUNCTION_VALUE, PULSEC_INVALID_ID, 0);
  if (!c->project->lint && is(t, "<"))
    return checked_arrow(c, t, end, false);
  if (c->project->lint && is(params, "<") && params->next->kind == WORD) {
    Token *close = type_delimiter(params->next, end, ">");
    if (is(close, ">") && is(close->next, "(") && is(close->next->next, "=>") &&
        is(close->next->next->next, "(") && is(close->next->next->next->next, ":")) {
      Token *inner_params = close->next->next->next;
      Token *inner_arrow = type_delimiter(inner_params->next->next, end, "=>");
      if (is(inner_arrow, "=>")) {
        Context sig = *c;
        Type slot = make(c, PULSEC_TK_NOMINAL, "type argument", OPAQUE, PULSEC_INVALID_ID, 0);
        for (Token *p = params->next; more(p, close);) {
          Token *comma = type_delimiter(p, close, ",");
          if (p->kind == WORD)
            bind(&sig, p, slot, true, false);
          p = is(comma, ",") ? comma->next : close;
        }
        Type inner = function(&sig, inner_params, inner_params->next->next, inner_arrow, false, true);
        if (inner)
          return callable(c, inner, NULL, 0);
      }
    }
  }
  Token *list = c->project->lint ? generic_arrow(params, end) : NULL;
  if (list) {
    /* nested_call checks the body with the declared parameter. At a call
       site a type argument can itself be a promise. */
    if (!is(list->next, ":")) {
      if (is(list->next, "=>") && is(params->next->next, "extends")) {
        Token *close = type_delimiter(params->next, list, ">");
        Type bound = is(close, ">") ? annotation(c, params->next->next->next, close) : BAD;
        if (bound) {
          Context sig = *c;
          bind(&sig, params->next, bound, true, false);
          Type ret = expression(&sig, list->next->next, end);
          if (ret)
            return callable(c, ret, NULL, 0);
        }
      }
      return BAD;
    }
    Context sig = *c;
    Type slot = make(c, PULSEC_TK_NOMINAL, "type argument", OPAQUE, PULSEC_INVALID_ID, 0);
    bind(&sig, params->next, slot, true, false);
    Token *result = list->next->next;
    if (params == t && is(params->next->next, ">") && is(result, params->next->text) && is(result->next, "=>")) {
      unsigned index = 0;
      for (Token *p = list->child; more(p, NULL); index++) {
        Token *comma = type_delimiter(p, NULL, ",");
        Token *fn = p->next->next;
        if (is(p->next, ":") && is(fn, "(") && !more(fn->child, NULL) && is(fn->next, "=>") &&
            is(fn->next->next, params->next->text) && !more(fn->next->next->next, NULL))
          return make(c, PULSEC_TK_NOMINAL, "callback result", CALLBACK_RESULT, PULSEC_INVALID_ID, index);
        if (mentions(p, comma, params->next))
          break;
        p = comma->next;
      }
    }
    Type fn = function(&sig, list, result, type_delimiter(result, end, "=>"), params != t, true);
    if (fn && params == t && is(params->next->next, ">") && is(result, params->next->text) &&
        is(result->next, "[") && !more(result->next->child, NULL) && is(result->next->next, "=>")) {
      Token *last_param = list->child;
      while (more(type_delimiter(last_param, NULL, ","), NULL))
        last_param = type_delimiter(last_param, NULL, ",")->next;
      Token *type = last_param->next->next;
      if (is(last_param->next, ":") && is(type->next, "<") && is(type->next->next, params->next->text) &&
          is(type->next->next->next, ">") && !more(type->next->next->next->next, NULL) &&
          !mentions(list->child, last_param, params->next) && ir->b[fn])
        ir->array_input[fn] = ir->elements[ir->a[fn] + ir->b[fn] - 1];
    }
    return fn;
  }
  Token *arrow = params->next;
  if (is(params, "(") && is(arrow, ":"))
    arrow = find(arrow, end, "=>");
  if (more(arrow, end) && is(arrow, "=>")) {
    Token *body = arrow->next;
    bool async = params != t;
    Context inner = *c;
    inner.scope = c->env;
    inner.in_function = true;
    inner.in_switch = false;
    inner.loop = false;
    inner.async = async;
    Type args[32];
    unsigned count = 0, optional = 0;
    /* Only the designated arrow consumes the contextual signature. Its
       inferred result still goes through the ordinary assignment check. */
    Type context = !c->project->lint && c->arrow_site == t ? without_undefined(ir, c->arrow_type) : BAD;
    if (!returns(ir, context) || ir->overload[context] || ir->generic[context] || ir->slots[context] ||
        ir->constructor[context] || ir->rest[context] || ir->narrowed[context])
      context = BAD;
    if (!is(params, "(")) {
      Type input = context && ir->b[context] ? ir->elements[ir->a[context]] : BAD;
      if (!c->project->lint && (!input || input == ANY || input == PARAM || params->kind != WORD || is(params, "this")))
        return decline(c);
      args[count++] = c->project->lint ? UNKNOWN : input;
      bind(&inner, params, args[0], false, false);
    } else if (!read_parameters(&inner, params, args, &count, &optional, false, context))
      return unmodeled(c);
    if (is(params, "("))
      track_parameters(&inner, params);
    bool annotated = params->next != arrow;
    bool lint_pred = annotated && c->project->lint && is(params->next->next->next, "is");
    Type expected = lint_pred ? BOOLEAN : annotated ? annotation(c, params->next->next, arrow) : BAD;
    if (c->project->lint && is(params, "(") && c->callback)
      bind_contextual(&inner, params, c->callback);
    inner.callback = c->project->lint && !annotated ? returns(ir, c->callback) : BAD;
    if (async && annotated) {
      if (ir->kinds[expected] != PULSEC_TK_NOMINAL || ir->a[expected] != PROMISE)
        return unmodeled(c);
      expected = (Type)ir->masks[expected];
    }
    inner.return_hint = async ? BAD : annotated ? expected : returns(ir, context);
    inner.arrow_site = body;
    inner.arrow_type = inner.return_hint;
    Type ret = BAD;
    if (is(body, "{")) {
      if (more(body->next, end))
        return unmodeled(c);
      bool failed = false, saw_return = false;
      inner.saw_return = &saw_return;
      inner.inferred = annotated ? NULL : &ret;
      inner.failed_return = &failed;
      inner.result = expected;
      inner.function_body = body->child;
      bool complete = statements(&inner, body->child, NULL);
      if (failed && !async)
        return unmodeled(c);
      if (annotated)
        ret = expected;
      if (!ret && !annotated)
        ret = VOID;
      if (!complete && ret != VOID) {
        fallthrough(&inner, annotated ? params->next->next : params, ret, annotated, saw_return);
        if (!annotated && c->project->implicit_returns && ret != UNDEFINED)
          ret = pair(c, ret, UNDEFINED, false);
      }
    } else {
      ret = expression(&inner, body, end);
      if (annotated && c->project->lint && is(params->next->next->next, "is"))
        expected = BOOLEAN;
      if (annotated) {
        if (!assignable(ir, ret, expected))
          unmodeled(c);
        ret = expected;
      }
    }
    if (async && ir->kinds[ret] == PULSEC_TK_NOMINAL && ir->a[ret] == PROMISE_LIKE)
      ret = (Type)ir->masks[ret];
    if (!ret && c->project->lint && async)
      ret = UNKNOWN;
    if (async && !thenable(ir, ret, 0))
      ret = container(c, PROMISE, ret);
    Type fn = callable(c, ret, args, count);
    if (fn) {
      ir->optional[fn] = (uint8_t)optional;
      ir->rest[fn] = is(params, "(") && more(find(params->child, NULL, "..."), NULL);
      if (c->project->lint && annotated && !async && is(params, "(") && is(params->next->next->next, "is"))
        remember_predicate(c, fn, params, params->next->next, arrow);
    }
    return fn;
  }
  if (c->project->lint) {
    if (t->kind == WORD && is(t->next, "[") && more(t->next, end) && is(t->next->next, "||=") &&
        is(t->next->next->next, "[") && !more(t->next->next->next->child, NULL) &&
        !more(t->next->next->next->next, end)) {
      Binding *b = lookup(c, t->text, false);
      if (b && ir->kinds[b->type] == PULSEC_TK_ARRAY && ir->kinds[ir->a[b->type]] == PULSEC_TK_ARRAY &&
          expression(c, t->next->child, NULL) == NUMBER_TYPE)
        return ir->a[b->type];
    }
    for (Token *assign = t; more(assign, end); assign = assign->next) {
      if (is(assign, "||=")) {
        Type lhs = without_undefined(ir, expression(c, t, assign));
        Token *value = assign->next;
        if (is(value, "[") && !more(value->child, NULL) && !more(value->next, end) &&
            (lhs == ANY || array_type(ir, lhs) || (ir->kinds[lhs] == PULSEC_TK_UNION &&
             array_type(ir, ir->elements[ir->a[lhs]]) && array_type(ir, ir->elements[ir->a[lhs] + 1]))))
          return lhs;
        Type rhs = expression(c, value, end);
        if (ir->kinds[lhs] == PULSEC_TK_NOMINAL && ir->a[lhs] == CALLBACK_RESULT &&
            ir->kinds[rhs] == PULSEC_TK_NOMINAL && ir->a[rhs] == CALLBACK_RESULT && ir->masks[lhs] == ir->masks[rhs])
          return lhs;
        if (ir->kinds[lhs] == PULSEC_TK_NOMINAL && ir->a[lhs] == PROMISE &&
            ir->kinds[rhs] == PULSEC_TK_NOMINAL && ir->a[rhs] == PROMISE)
          return container(c, PROMISE, pair(c, (Type)ir->masks[lhs], (Type)ir->masks[rhs], false));
        return pair(c, lhs, rhs, false);
      }
      if (is(assign, "=") || is(assign, "?" "?=")) {
        Type rhs = expression(c, assign->next, end);
        if (is(assign, "=") && (!is(assign->next, "new") || !is(assign->next->next->next, "(")))
          return rhs;
        Type lhs = without_undefined(ir, expression(c, t, assign));
        if (lhs && rhs && ir->kinds[lhs] == PULSEC_TK_NOMINAL && ir->a[lhs] == ir->a[rhs] &&
            (ir->a[lhs] == SET || ir->a[lhs] == MAP))
          return lhs;
        return is(assign, "=") ? rhs : pair(c, lhs, rhs, false);
      }
    }
  }
  if (!c->project->lint && t->kind == STRING && is(t->next, "as") && is(t->next->next, "const") &&
      !more(t->next->next->next, end))
    return literal_type(c, t, NULL);
  if (is(t, "[") && is(t->next, "as") && is(t->next->next, "const") && !more(t->next->next->next, end))
    return c->project->lint ? tuple_values(c, t, false) : string_tuple(c, t);
  Token *assertion = find(t, end, "as");
  if (more(assertion, end) && assertion != t) {
    if ((is(assertion->next, "unknown") || (c->project->lint && is(assertion->next, "any"))) &&
        is(assertion->next->next, "as")) {
      Type source = expression(c, t, assertion);
      Type to = annotation(c, assertion->next->next->next, end);
      if (c->project->lint || (source && ir->constructor[to]) ||
          (tagged(ir, source, ERROR_CTOR) && tagged(ir, to, DOM_EXCEPTION_CTOR)))
        return to;
      return unmodeled(c);
    }
    Type target = annotation(c, assertion->next, end);
    if (c->project->lint)
      return target;
    Type source = expression(c, t, assertion);
    /* A direct record assertion may narrow an existing payload. Prove
       the reverse assignment before exposing the refined record. */
    if (t->kind == WORD && t->next == assertion && ir->kinds[source] == PULSEC_TK_RECORD &&
        ir->kinds[target] == PULSEC_TK_RECORD && !ir->incomplete[source] && !ir->incomplete[target] &&
        ir->b[source] && ir->b[source] == ir->b[target] && known_fields(ir, target, source) &&
        assignable(ir, target, source))
      return target;
    if (source == UNKNOWN && t->kind == WORD && t->next == assertion &&
        ir->kinds[target] == PULSEC_TK_TYPE_PARAM && target != PARAM)
      return target;
    if (source == UNKNOWN && ir->kinds[target] == PULSEC_TK_RECORD && ir->b[target] == 1 &&
        eq(ir->key_names[ir->a[target]], "\xff" "iterator") && ir->props[ir->a[target]] == UNKNOWN)
      return target;
    if (target && ir->indexed_fields[source] && dictionary_item(ir, source) == UNKNOWN &&
        indexed_refinement(c, ir->indexed_fields[source], target, 0))
      return target;
    if (without_undefined(ir, source) == ANY && target && (target == NUMBER_TYPE || target == STR || target == BOOLEAN ||
        (ir->kinds[target] == PULSEC_TK_UNION && tagged(ir, ir->elements[ir->a[target]], OBJECT_PROTOTYPE) &&
         ir->elements[ir->a[target] + 1] == NULL_TYPE)))
      return target;
    /* TS2352 includes source-level type names and related information.
       Only consume a directive when the incompatibility is proven. */
    if (c->origin == c->m && t->kind == WORD && t->next == assertion && c->m->directives &&
        disjoint_records(ir, source, target, 0)) {
      for (Directive *d = c->m->directives; d; d = d->next)
        if (d->target == t->line) {
          d->used = true;
          return target;
        }
    }
    if (source && (target == ANY || ir->open_records[target]) && is(t, "{") && !more(t->child, NULL) && t->next == assertion)
      return target;
    if (tagged(ir, source, OPEN_REST) && tagged(ir, target, OPEN_METHOD) && ir->generic[source] == ir->generic[target])
      return target;
    if (source == PARAM && t->kind == WORD && t->next == assertion &&
        ir->kinds[target] == PULSEC_TK_RECORD && ir->b[target] == 1 &&
        ir->keys[ir->a[target]] == PULSEC_KEY_INDEX_STRING && ir->props[ir->a[target]] == ANY) {
      Binding *input = lookup(c, t->text, false);
      if (input && input->free_parameter)
        return target;
    }
    if (ir->kinds[source] == PULSEC_TK_ARRAY && ir->kinds[target] == PULSEC_TK_ARRAY &&
        ir->a[source] == ir->a[target])
      return target;
    if (source == target && source >= BOOLEAN && source <= STR)
      return target;
    if (ir->strings[target] && source == STR)
      return target;
    if (ir->kinds[source] == PULSEC_TK_NOMINAL && ir->a[source] == CAPTURES && ir->kinds[target] == PULSEC_TK_RECORD) {
      for (unsigned i = ir->a[target]; i < ir->a[target] + ir->b[target]; i++)
        if (!assignable(ir, STR, ir->props[i]))
          return unmodeled(c);
      return target;
    }
    return unmodeled(c);
  }
  if (is(t->next, "satisfies") && more(t->next, end)) {
    Type source = expression(c, t, t->next);
    return assignable(ir, source, annotation(c, t->next->next, end)) ? source : unmodeled(c);
  }
  Token *question = find(t, end, "?");
  if (more(question, end)) {
    Token *colon = find(question->next, end, ":");
    if (!more(colon, end) || (!c->project->lint && !expression(c, t, question)))
      return unmodeled(c);
    if (c->project->lint && is(t, "Array") && is(t->next, ".") && is(t->next->next, "isArray") &&
        is(t->next->next->next, "(") && t->next->next->next->next == question &&
        !lookup(c, "Array", false) && !lexical_declaration(c, t)) {
      Token *arg = t->next->next->next->child, *fallback = colon->next;
      if (arg->kind == WORD && !more(arg->next, NULL) && is(question->next, arg->text) &&
          question->next->next == colon && is(fallback, "[") && !more(fallback->next, end) &&
          ((is(fallback->child, arg->text) && !more(fallback->child->next, NULL)) ||
           (is(fallback->child, "...") && is(fallback->child->next, arg->text) && !more(fallback->child->next->next, NULL))) &&
          lookup(c, arg->text, false))
        return container(c, 0, make(c, PULSEC_TK_NOMINAL, "array element", OPAQUE, PULSEC_INVALID_ID, 0));
    }
    if (c->project->lint && is(t, "typeof") && t->next->kind == WORD && is(t->next->next, ".")) {
      Token *key = t->next->next->next, *tag = key->next->next;
      Token *yes = question->next, *no = colon->next;
      if (key->kind == WORD && is(key->next, "===") && (is(tag, "'function'") || is(tag, "\"function\"")) &&
          tag->next == question && is(yes, t->next->text) && is(yes->next, ".") && is(yes->next->next, key->text) &&
          is(yes->next->next->next, "(") && yes->next->next->next->next == colon &&
          is(no, t->next->text) && is(no->next, ".") && is(no->next->next, key->text) && !more(no->next->next->next, end)) {
        Type field = expression(c, no, end);
        Type fn = function_arm(c, field, true, 0), other = function_arm(c, field, false, 0);
        if (ir->strings[other] && returns(ir, fn))
          return pair(c, call(c, fn, yes->next->next->next), other, false);
      }
    }
    Context when_true = *c, when_false = *c;
    if (!c->project->lint && builtin_name(c, t, "Array") && !lookup(c, "Array", false) &&
        !lexical_declaration(c, t) && is(t->next, ".") && is(t->next->next, "isArray") &&
        is(t->next->next->next, "(") && t->next->next->next->next == question) {
      Token *arg = t->next->next->next->child;
      Binding *input = lookup(c, arg->text, false);
      if (input && !input->mutable && arg->kind == WORD && !more(arg->next, NULL)) {
        Type array = array_alternative(c, input->type, 0);
        if (array && array != NEVER) {
          when_true.scope = c->env;
          bind(&when_true, arg, array, false, false);
        }
      }
    }
    refine(&when_true, t, question, true);
    refine(&when_false, t, question, false);
    Type yes = expression(&when_true, question->next, colon);
    Type no = expression(&when_false, colon->next, end);
    return pair(c, yes, no, false);
  }
  Token *coalesce = find(t, end, "??");
  if (more(coalesce, end)) {
    Type left = expression(c, t, coalesce);
    Type right = expression(c, coalesce->next, end);
    Type plain = without_undefined(ir, left);
    if (!c->project->lint && ir->kinds[plain] == PULSEC_TK_UNION) {
      Type a = ir->elements[ir->a[plain]], b = ir->elements[ir->a[plain] + 1];
      if (a == NULL_TYPE || b == NULL_TYPE)
        plain = without_undefined(ir, a == NULL_TYPE ? b : a);
    }
    if (c->project->lint && left && right)
      return pair(c, plain, right, false);
    /* An indexed access can miss at runtime even when its declared
       type is a non-null record. Both operands were checked above. */
    if (!c->project->lint && right && ir->kinds[left] == PULSEC_TK_RECORD && ir->b[left] &&
        is(t->next, "[") && t->next->next == coalesce)
      return left;
    if (left == NUMBER_TYPE && right == NUMBER_TYPE && is(t->next, "[") && t->next->next == coalesce)
      return NUMBER_TYPE;
    if (ir->strings[left] && right == STR && t->kind == WORD &&
        (is(t->next, ".") || is(t->next, "[") || (t->next == coalesce && lookup(c, t->text, false))))
      return left;
    if (plain == left || !right)
      return unmodeled(c);
    return assignable(ir, right, plain) ? plain : pair(c, plain, right, false);
  }
  Token *op = NULL;
  int precedence = 10;
  for (Token *n = t->next; more(n, end); n = n->next) {
    if (is(n, "<")) {
      Token *close = type_delimiter(n->next, end, ">");
      if (is(close, ">") && is(close->next, "(")) {
        n = close;
        continue;
      }
    }
    if (is(n, "&&") || is(n, "||")) {
      precedence = 0;
      op = n;
      continue;
    }
    if (is(n, "?") || is(n, "??") || is(n, "=") || is(n, ","))
      return unmodeled(c);
    if (is(n, "-") && op && op->next == n)
      continue;
    int rank = is(n, "in") || is(n, "==") || is(n, "!=") || is(n, "===") || is(n, "!==") || is(n, "<") || is(n, ">") || is(n, "<=") || is(n, ">=") ? 1 : is(n, "+") || is(n, "-") ? 2 : is(n, "*") || is(n, "/") ? 3 : 11;
    if (!c->project->lint && is(n, "%"))
      rank = 3;
    if (!c->project->lint && is(n, "**")) {
      if (is(t, "-") && precedence >= 4)
        return decline(c);
      rank = 4;
    }
    if (rank < precedence || (rank == precedence && rank != 4)) {
      precedence = rank;
      op = n;
    }
  }
  if (op) {
    Type a = expression(c, t, op);
    Context rhs = *c;
    if (is(op, "&&")) {
      refine(&rhs, t, op, true);
      if (!c->project->lint)
        refine_array_field(&rhs, t, op);
    }
    Type b = expression(&rhs, op->next, end);
    if (!a || !b)
      return unmodeled(c);
    if (c->project->lint && is(op, "||") && ir->kinds[a] == PULSEC_TK_ARRAY &&
        ir->kinds[b] == PULSEC_TK_ARRAY && ir->a[b] == NEVER)
      return a;
    if (precedence == 0)
      return a == BOOLEAN && b == BOOLEAN ? BOOLEAN : pair(c, a, b, false);
    if (precedence == 1) {
      if (is(op, "in"))
        return (a == SYMBOL_TYPE || a == STR) && (b == OBJECT || b == ANY) ? BOOLEAN : unmodeled(c);
      bool equality = is(op, "===") || is(op, "!==") || is(op, "==") || is(op, "!=");
      if (!c->project->lint && equality && b == BOOLEAN && (is(op->next, "true") || is(op->next, "false")) &&
          !more(op->next->next, end) && assignable(ir, scalar_literal(c, op->next), a))
        return BOOLEAN;
      if (!c->project->lint && a == ANY && b == ANY && (is(op, "<") || is(op, ">") || is(op, "<=") || is(op, ">=")))
        return BOOLEAN;
      if (equality && (b == NULL_TYPE || b == UNDEFINED || assignable(ir, a, b) || assignable(ir, b, a)))
        return BOOLEAN;
      return a == b && (equality || a == STR || a == NUMBER_TYPE || (!c->project->lint && a == BIGINT)) ? BOOLEAN : unmodeled(c);
    }
    if (is(op, "+") && (a == STR || b == STR) && a >= BOOLEAN && b >= BOOLEAN && a <= STR && b <= STR)
      return STR;
    return (a == NUMBER_TYPE || (!c->project->lint && a == BIGINT)) && b == a ? a : unmodeled(c);
  }
  if (!c->project->lint && t->kind == WORD && more(t->next, end) && is(t->next, "instanceof") && !more(t->next->next->next, end)) {
    Token *ctor = t->next->next;
    if (!((!c->project->no_dom && (is(ctor, "Blob") || is(ctor, "File"))) ||
          is(ctor, "DataView") || is(ctor, "WeakMap") || is(ctor, "WeakSet") ||
          is(ctor, "Date") || is(ctor, "RegExp") || is(ctor, "ArrayBuffer") || is(ctor, "Error") ||
          is(ctor, "TypeError") || is(ctor, "RangeError") || is(ctor, "SyntaxError") || is(ctor, "Map") || is(ctor, "Set") || is(ctor, "Promise")) ||
        lookup(c, ctor->text, false) || lexical_declaration(c, ctor) || type_owner(c->origin, ctor))
      return decline(c);
    Type input = expression(c, t, t->next);
    return input == UNKNOWN || input == ANY || input == OBJECT ? BOOLEAN : decline(c);
  }
  if (is(t, "-") && expression(c, t->next, end) == NUMBER_TYPE)
    return NUMBER_TYPE;
  if (c->project->lint && is(t->next, "[") && more(t->next, end)) {
    Token *post = last(t, end);
    if (is(post, "++") || is(post, "--")) {
      Type value = expression(c, t, post);
      return value == NUMBER_TYPE || value == ANY ? NUMBER_TYPE : BAD;
    }
  }
  if (!c->project->lint && !c->project->no_dom && is(t, "typeof") &&
      (is(t->next, "File") || is(t->next, "Blob") || is(t->next, "performance")) && !more(t->next->next, end) &&
      !lookup(c, t->next->text, false) && !lexical_declaration(c, t->next) && !type_owner(c->origin, t->next))
    return STR;
  if (!c->project->lint && is(t, "~")) {
    Type operand = expression(c, t->next, end);
    return operand == NUMBER_TYPE || operand == BIGINT ? operand : decline(c);
  }
  if (is(t, "await") || is(t, "void") || is(t, "typeof") || is(t, "!")) {
    Type v = expression(c, t->next, end);
    if (is(t, "await")) {
      if (!c->async)
        unmodeled(c);
      if (ir->promise_contract[v])
        return awaited(c, ir->promise_contract[v], 0);
      if (!c->project->lint && ir->kinds[v] == PULSEC_TK_UNION && thenable(ir, v, 0)) {
        Type a = ir->elements[ir->a[v]], b = ir->elements[ir->a[v] + 1];
        if (((tagged(ir, a, PROMISE) || tagged(ir, a, PROMISE_LIKE)) && (b == VOID || primitive_set(ir, b, 0))) ||
            ((tagged(ir, b, PROMISE) || tagged(ir, b, PROMISE_LIKE)) && (a == VOID || primitive_set(ir, a, 0))))
          return awaited(c, v, 0);
      }
      if (c->project->lint || (ir->kinds[v] == PULSEC_TK_NOMINAL &&
          (ir->a[v] == PROMISE || ir->a[v] == PROMISE_LIKE)))
        return awaited(c, v, 0);
      return thenable(ir, v, 0) ? unmodeled(c) : v;
    }
    return is(t, "void") ? VOID : is(t, "typeof") ? STR : BOOLEAN;
  }
  if (more(t->next, end) && !more(t->next->next, end)) {
    Token *key = is(t, "++") || is(t, "--") ? t->next : is(t->next, "++") || is(t->next, "--") ? t : NULL;
    if (key) {
      Binding *binding = lookup(c, key->text, false);
      if (binding && c->usage)
        binding->read = true;
      return binding && binding->mutable && binding->type == NUMBER_TYPE ? NUMBER_TYPE : unmodeled(c);
    }
  }
  Token *at = NULL;
  Type v = atom(c, t, &at, end);
  if (ir->enum_object[v] && (!more(at, end) || !is(at, ".")))
    return decline(c);
  while (more(at, end) && v) {
    if (ir->pending[v] && v == c->self && is(t, "this") && at == t->next && is(at, ".")) {
      Field *field = ir->pending[v]->known_fields;
      while (field && !is(at->next, field->key))
        field = field->next;
      if (!field)
        return decline(c);
      v = field->value;
      at = at->next->next;
      continue;
    }
    if (ir->pending[v] && !(v = force_instance(c, v)))
      return BAD;
    if (is(at, "<")) {
      Token *close = type_delimiter(at->next, end, ">");
      if (!c->project->lint && ir->overload[v]) {
        if (!is(close, ">") || !is(close->next, "("))
          return decline(c);
        v = select_overload(c, v, close->next, true);
        if (!v)
          return decline(c);
      }
      if (!c->project->lint && ir->slots[v] && is(close, ">") && is(close->next, "(")) {
        v = infer_slots(c, v, close->next, ir->slots[v], at->next, close);
        at = close->next->next;
        continue;
      }
      if (c->project->lint && is(close, ">") && is(close->next, "(") && at == t->next &&
          is(close->next->child, "null") && !more(close->next->child->next, NULL)) {
        Binding *b = lookup(c, t->text, false);
        if (b && b->declaration && b->module == c->origin && ir->kinds[v] == PULSEC_TK_NOMINAL && ir->a[v] == OPAQUE) {
          v = nullable_overload(c, b->declaration, at->next, close);
          at = close->next->next;
          continue;
        }
      }
      if (c->project->lint && is(close, ">") && is(close->next, "(") && ir->projections[v] &&
          is(((Projection *)ir->projections[v])->decl, "{")) {
        v = tuple_callbacks(c, ir->projections[v]);
        at = close->next->next;
        continue;
      }
      if (c->project->lint && is(close, ">") && is(close->next, "(") &&
          ((ir->owner[v] && !ir->generic[v]) || (returns(ir, v) && !ir->generic[v] && returns(ir, v) != PARAM))) {
        at = close->next;
        continue;
      }
      if (c->project->lint && is(close, ">") && is(close->next, "(") && returns(ir, v) && ir->generic[v]) {
        if (type_delimiter(at->next, close, ",") != close)
          return BAD;
        Token *param = ir->generic[v];
        Context local = *c;
        local.origin = ir->owner[v];
        local.env = NULL;
        Token *param_close = type_delimiter(param, NULL, ">");
        Type arg = annotation(c, at->next, close);
        if (!arg && is(param->next, "extends") && is(param_close, ">"))
          arg = annotation(&local, param->next->next, param_close);
        if (!arg)
          return BAD;
        bind(&local, param, arg, true, false);
        v = lint_signature(&local, is(param_close, ">") ? param_close->next : param->next->next, false);
        at = close->next;
        continue;
      }
      if ((!c->project->lint && !ir->generic[v]) || !is(close, ">") || !is(close->next, "(") || returns(ir, v) != PARAM || ir->b[v] != 1 ||
          ir->elements[ir->a[v]] != PARAM)
        return unmodeled(c);
      Type arg = annotation(c, at->next, close);
      if (ir->constraint[v] && !assignable(ir, arg, ir->constraint[v]))
        return unmodeled(c);
      v = callable(c, arg, &arg, 1);
      at = close->next;
      continue;
    }
    if (c->project->lint && at == t->next && is(at, ".") &&
        refined_property(c, lookup(c, t->text, false), at->next) == NEVER &&
        is(at->next->next, ".") && at->next->next->next->kind == WORD &&
        is(at->next->next->next->next, "(") && !more(at->next->next->next->next->next, end))
      return NEVER;
    if (!c->project->lint && tagged(ir, v, REST_PARAM) && is(at, ".") && is(at->next, "reduce") &&
        is(at->next->next, "(") && !more(at->next->next->next, end))
      return rest_reduction(c, at->next->next);
    if (!c->project->lint && tagged(ir, v, ROW_PARAM) && is(at, "[")) {
      Type key = expression(c, at->child, NULL);
      if (!tagged(ir, key, KEY_TYPE) || ir->b[key] != v)
        return decline(c);
      v = make(c, PULSEC_TK_NOMINAL, "T[keyof T]", FIELD_PARAM, v, 0);
      at = at->next;
      continue;
    }
    if (!c->project->lint && v == ANY && is(at, "[")) {
      Type index = expression(c, at->child, NULL);
      if (index != STR && index != NUMBER_TYPE && index != SYMBOL_TYPE)
        return decline(c);
      at = at->next;
      continue;
    }
    if (c->project->lint && v == ANY && (is(at, ".") || is(at, "[" ) || is(at, "?."))) {
      at = is(at, "[") ? at->next : at->next->next;
      continue;
    }
    if (c->project->lint && (v == UNDEFINED || v == NULL_TYPE) && is(at, "?.") &&
        at->next->kind == WORD && is(at->next->next, "(") && at->next->next->next == end)
      return UNDEFINED;
    if (c->project->lint && is(at, "?.") && is(at->next, "(")) {
      v = without_undefined(ir, v);
      while (ir->kinds[v] == PULSEC_TK_UNION) {
        Type a = ir->elements[ir->a[v]], b = ir->elements[ir->a[v] + 1];
        if (a == VOID || a == UNDEFINED || a == NULL_TYPE)
          v = b;
        else if (b == VOID || b == UNDEFINED || b == NULL_TYPE)
          v = a;
        else
          break;
      }
      v = call(c, without_undefined(ir, v), at->next);
      at = at->next->next;
      continue;
    }
    if (is(at, "(")) {
      v = call(c, v, at);
      at = at->next;
      continue;
    }
    if (c->project->lint && (is(at, ".") || is(at, "?.")) && more(at->next, end)) {
      if (is(at->next, "prototype") && (returns(ir, v) || (ir->kinds[v] == PULSEC_TK_NOMINAL && ir->a[v] == FUNCTION_VALUE))) {
        at = at->next->next;
        v = ANY;
        continue;
      }
      if (at == c->fresh_read) {
        v = c->fresh_value;
        at = at->next->next;
        continue;
      }
      if (c->collections && at == t->next && is(at, ".") && is(at->next->next, ".") &&
          is(at->next->next->next->next, "(") && !more(at->next->next->next->next->next, end)) {
        Token *method = at->next->next->next;
        Type receiver = BAD;
        Binding *base = lookup(c, t->text, false);
        for (Refinement *r = c->collections; r; r = r->next)
          if (r->base == base && is(at->next, r->field)) {
            receiver = r->type;
            break;
          }
        if (receiver && (is(method, "push") || is(method, "unshift") || is(method, "set") || is(method, "add"))) {
          v = receiver;
          at = at->next->next;
          continue;
        }
      }
      v = without_undefined(ir, v);
      while (ir->kinds[v] == PULSEC_TK_UNION) {
        Type a = ir->elements[ir->a[v]], b = ir->elements[ir->a[v] + 1];
        Type left = without_undefined(ir, a), right = without_undefined(ir, b);
        if (left && left == right)
          v = left;
        else if (left == VOID || left == NULL_TYPE || left == UNDEFINED)
          v = b;
        else if (right == VOID || right == NULL_TYPE || right == UNDEFINED)
          v = a;
        else
          break;
      }
      if (ir->kinds[v] == PULSEC_TK_UNION) {
        Type a = ir->elements[ir->a[v]], b = ir->elements[ir->a[v] + 1];
        if ((a == DOM_ELEMENT && b == DOM_FRAGMENT) || (a == DOM_FRAGMENT && b == DOM_ELEMENT))
          v = DOM_FRAGMENT;
      }
      if (is(at, "?.") && is(at->next, "remove") && ir->kinds[v] == PULSEC_TK_UNION &&
          element_or_nullish(ir, v, 0))
        v = DOM_ELEMENT;
      if (ir->projections[v] || ir->omissions[v] || ir->kinds[v] == PULSEC_TK_INTERSECTION || ir->kinds[v] == PULSEC_TK_UNION) {
        Type selected = projected_member(c, v, at->next, 0);
        if (selected) {
          v = selected;
          at = at->next->next;
          continue;
        }
      }
    }
    if (!c->project->lint && is(at, "!") && !more(at->next, end) && ir->kinds[v] == PULSEC_TK_UNION) {
      Type plain = without_undefined(ir, v);
      if (plain == NUMBER_TYPE || plain == STR || plain == BOOLEAN || plain == BIGINT)
        return plain;
    }
    if (c->project->lint && is(at, "!")) {
      v = without_undefined(ir, v);
      at = at->next;
      continue;
    }
    if (c->project->lint && c->project->disposable && is(at, "[") && is(at->child, "Symbol") &&
        is(at->child->next, ".") && !more(at->child->next->next->next, NULL) &&
        !lookup(c, "Symbol", false) && !lexical_declaration(c, at->child)) {
      Type resource = v;
      if (ir->kinds[v] == PULSEC_TK_INTERSECTION && ir->elements[ir->a[v]] == PARAM)
        resource = ir->elements[ir->a[v] + 1];
      Token *key = at->child->next->next;
      if (ir->kinds[resource] == PULSEC_TK_NOMINAL &&
          ((ir->a[resource] == DISPOSABLE && is(key, "dispose")) ||
           (ir->a[resource] == ASYNC_DISPOSABLE && is(key, "asyncDispose")))) {
        v = callable(c, is(key, "dispose") ? VOID : container(c, PROMISE, VOID), NULL, 0);
        at = at->next;
        continue;
      }
    }
    if (c->project->lint && is(at, "[") && ir->kinds[v] == PULSEC_TK_NOMINAL &&
        ir->a[v] == ASYNC_ITERABLE && is(at->child, "Symbol") && is(at->child->next, ".") &&
        is(at->child->next->next, "asyncIterator") && !more(at->child->next->next->next, NULL) &&
        !lookup(c, "Symbol", false) && !type_owner(c->origin, at->child) && is(at->next, "(")) {
      v = make(c, PULSEC_TK_NOMINAL, "AsyncIterator", ASYNC_ITERATOR, PULSEC_INVALID_ID, ir->masks[v]);
      at = at->next->next;
      continue;
    }
    if (c->project->lint && is(at, "[") && ir->kinds[v] == PULSEC_TK_UNION &&
        at->child->kind == STRING && !more(at->child->next, NULL)) {
      v = projected_member(c, v, at->child, 0);
      at = at->next;
      continue;
    }
    if (c->project->lint && is(at, "[") && ir->kinds[v] == PULSEC_TK_UNION) {
      Type a = ir->elements[ir->a[v]], b = ir->elements[ir->a[v] + 1];
      if (ir->kinds[a] == PULSEC_TK_ARRAY && ir->kinds[b] == PULSEC_TK_ARRAY)
        v = container(c, 0, pair(c, ir->a[a], ir->a[b], false));
      else if (ir->kinds[b] == PULSEC_TK_RECORD && !ir->b[b] && is(at->next, "||="))
        v = a;
    }
    if (c->project->lint && is(at, "[") && ir->kinds[v] == PULSEC_TK_INTERSECTION &&
        at->child->kind == WORD && !more(at->child->next, NULL)) {
      Binding *symbol = lookup(c, at->child->text, false);
      if (symbol && symbol->type == SYMBOL_TYPE) {
        v = projected_member(c, v, at, 0);
        at = at->next;
        continue;
      }
    }
    if (c->project->lint && is(at, "[") && ir->projections[v] && !more(at->child->next, NULL)) {
      Token *key = at->child;
      if (key->kind == WORD) {
        Binding *symbol = lookup(c, key->text, false);
        if (symbol && symbol->type == SYMBOL_TYPE)
          v = projected_member(c, v, at, 0);
        else if (symbol && symbol->type == STR) {
          Projection *p = ir->projections[v];
          Context scope = *c;
          scope.env = p->env;
          if (symbol->fixed_key && lookup(&scope, key->text, false) == symbol)
            v = projected_member(c, v, at, 0);
          else
            v = string_index(c, p);
        }
        else
          return BAD;
      } else if (key->kind == STRING)
        v = projected_member(c, v, key, 0);
      else
        return BAD;
      at = at->next;
      continue;
    }
    if (c->project->lint && is(at, "[") && ir->kinds[v] == PULSEC_TK_UNION) {
      Type a = ir->elements[ir->a[v]], b = ir->elements[ir->a[v] + 1];
      Type list = a == NULL_TYPE ? b : b == NULL_TYPE ? a : BAD;
      if (ir->kinds[list] == PULSEC_TK_ARRAY)
        v = list;
    }
    if (c->project->lint && is(at, "[") && ir->kinds[v] == PULSEC_TK_NOMINAL && ir->a[v] == MATCH &&
        is(at->child, "0") && !more(at->child->next, NULL)) {
      v = STR;
      at = at->next;
      continue;
    }
    if ((c->project->lint || ir->kinds[v] == PULSEC_TK_TUPLE) && is(at, "[") && at->child->kind == NUMBER &&
        !more(at->child->next, NULL) && (ir->kinds[v] == PULSEC_TK_TUPLE || ir->kinds[v] == PULSEC_TK_UNION)) {
      char *tail;
      unsigned long index = strtoul(at->child->text, &tail, 10);
      if (*tail || index >= LIMIT)
        return BAD;
      if (ir->kinds[v] == PULSEC_TK_UNION) {
        Type a = ir->elements[ir->a[v]], b = ir->elements[ir->a[v] + 1];
        v = a == NULL_TYPE ? b : b == NULL_TYPE ? a : v;
      }
      v = tuple_slot(c, v, (unsigned)index, 0);
      at = at->next;
      continue;
    }
    if (c->project->lint && is(at, "[") && ir->kinds[v] == PULSEC_TK_TUPLE) {
      Type element = BAD;
      for (unsigned i = 0; i < ir->b[v]; i++) {
        Type item = ir->elements[ir->a[v] + i];
        if (ir->kinds[item] != PULSEC_TK_ARRAY)
          return BAD;
        element = element ? pair(c, element, ir->a[item], false) : ir->a[item];
      }
      v = container(c, 0, element);
      at = at->next;
      continue;
    }
    if (!c->project->lint && is(at, "[") && c->project->async_iteration &&
        ir->kinds[v] == PULSEC_TK_RECORD && well_known_key(c, at->child, "asyncIterator")) {
      v = property_type(c, v, "\xff" "asyncIterator", false);
      at = at->next;
      continue;
    }
    if (!c->project->lint && is(at, "[") && ir->kinds[v] == PULSEC_TK_RECORD &&
        ir->b[v] == 1 && iterator_key(c, at->child) && eq(ir->key_names[ir->a[v]], "\xff" "iterator")) {
      v = property_type(c, v, "\xff" "iterator", false);
      at = at->next;
      continue;
    }
    if (!c->project->lint && is(at, "[") && at->child->kind == STRING && !more(at->child->next, NULL) &&
        ir->kinds[v] == PULSEC_TK_RECORD && ir->b[v] && ir->keys[ir->a[v]] != PULSEC_KEY_INDEX_STRING) {
      Type key = literal_type(c, at->child, NULL);
      if (!key)
        return decline(c);
      v = property_type(c, v, ir->names[key], false);
      at = at->next;
      continue;
    }
    if (!c->project->lint && is(at, "[") && ir->kinds[v] == PULSEC_TK_RECORD && ir->b[v] &&
        ir->keys[ir->a[v]] != PULSEC_KEY_INDEX_STRING && !ir->open_records[v] &&
        at->child->kind == WORD && !more(at->child->next, NULL)) {
      Type key = expression(c, at->child, NULL);
      if ((!ir->literals[key] || !ir->strings[key]) && !symbol_field(c, key))
        return decline(c);
      v = indexed_value(c, v, key, 0);
      at = at->next;
      continue;
    }
    if (!c->project->lint && is(at, "[") && ir->open_records[v]) {
      Mapping *record = ir->open_records[v];
      Type key = expression(c, at->child, NULL);
      if (ir->kinds[record->keys] == PULSEC_TK_UNION ? !property_keys(ir, key, 0) : key != record->keys)
        return decline(c);
      v = record->base;
      at = at->next;
      continue;
    }
    if (is(at, "[") && ir->kinds[v] == PULSEC_TK_RECORD && ir->b[v] && ir->keys[ir->a[v]] == PULSEC_KEY_INDEX_STRING) {
      if (!c->project->lint) {
        Type key = expression(c, at->child, NULL);
        if (!ir->strings[key] && key != NUMBER_TYPE)
          return decline(c);
      }
      v = ir->props[ir->a[v]];
      at = at->next;
      continue;
    }
    if (c->project->lint && v == PARAM && is(at, "[")) {
      Type key = expression(c, at->child, NULL);
      if (ir->kinds[key] != PULSEC_TK_NOMINAL || ir->a[key] != KEY_TYPE)
        return BAD;
      v = UNKNOWN;
      at = at->next;
      continue;
    }
    if (!c->project->lint && is(at, "[") && tagged(ir, v, ARRAY_LIKE)) {
      if (expression(c, at->child, NULL) != NUMBER_TYPE)
        return decline(c);
      v = (Type)ir->masks[v];
      at = at->next;
      continue;
    }
    if (v && v == ir->template_strings && is(at, "["))
      v = ir->elements[ir->a[v]];
    if (is(at, "[") && (v == BYTES || v == STR || ir->kinds[v] == PULSEC_TK_ARRAY)) {
      if (expression(c, at->child, NULL) != NUMBER_TYPE)
        return unmodeled(c);
      v = v == BYTES ? NUMBER_TYPE : v == STR ? STR : ir->a[v];
      at = at->next;
      continue;
    }
    if (is(at, "?.") && ir->kinds[v] == PULSEC_TK_UNION) {
      Type base = ir->elements[ir->a[v]];
      if (c->project->lint && ir->elements[ir->a[v] + 1] == UNDEFINED && more(at->next->next, end)) {
        v = base;
        continue;
      }
      Type other = ir->elements[ir->a[v] + 1];
      if (!c->project->lint && (base == NULL_TYPE || base == UNDEFINED)) {
        other = base;
        base = ir->elements[ir->a[v] + 1];
      }
      if (!c->project->lint && (other == UNDEFINED || other == NULL_TYPE) && is(at->next, "(") &&
          !more(at->next->next, end) && returns(ir, base) && !ir->constructor[base])
        return pair(c, call(c, base, at->next), UNDEFINED, false);
      if ((other != UNDEFINED && (c->project->lint || other != NULL_TYPE)) ||
          at->next->kind != WORD || more(at->next->next, end))
        return unmodeled(c);
      Type member = tagged(ir, base, ERROR_INSTANCE) && (is(at->next, "message") || is(at->next, "name") ||
                    is(at->next, "stack")) ? STR : property(ir, base, at->next->text);
      return member ? pair(c, member, UNDEFINED, false) : unmodeled(c);
    }
    if ((!is(at, ".") && !(c->project->lint && is(at, "?."))) || !more(at->next, end))
      return unmodeled(c);
    Token *key = at->next;
    at = key->next;
    if (c->project->lint && ir->kinds[v] == PULSEC_TK_NOMINAL && ir->a[v] == LOCAL_STORAGE &&
        is(key, "run") && is(at, "(") && !is(at->child, "...")) {
      Token *comma = find(at->child, NULL, ",");
      if (!is(comma, ",") || comma->next->kind != WORD || more(comma->next->next, NULL))
        return BAD;
      Type callback = expression(c, comma->next, NULL);
      v = returns(ir, callback);
      if (v == PARAM || ir->generic[callback] || ir->overload[callback])
        return BAD;
      at = at->next;
      continue;
    }
    if (c->project->lint && ir->kinds[v] == PULSEC_TK_NOMINAL && ir->a[v] == WEB_URL && is(key, "searchParams")) {
      v = make(c, PULSEC_TK_NOMINAL, "URLSearchParams", SEARCH_PARAMS, PULSEC_INVALID_ID, 0);
      continue;
    }
    if (c->project->lint && ir->kinds[v] == PULSEC_TK_INTERSECTION) {
      Type ia = ir->elements[ir->a[v]], ib = ir->elements[ir->a[v] + 1];
      if (ir->kinds[ia] == PULSEC_TK_NOMINAL && (ir->a[ia] == FORM_DATA || ir->a[ia] == SEARCH_PARAMS)) {
        Type owner = BAD;
        if (member_owner(ir, ib, key->text, &owner, 0) && owner)
          v = owner;
        else if (is(at, "(") && (is(key, "append") || is(key, "set") || is(key, "delete") || is(key, "forEach") ||
                                 (ir->a[ia] == SEARCH_PARAMS && is(key, "sort"))))
          v = ia;
      } else if (ir->kinds[ib] == PULSEC_TK_NOMINAL && (ir->a[ib] == FORM_DATA || ir->a[ib] == SEARCH_PARAMS)) {
        Type owner = BAD;
        if (member_owner(ir, ia, key->text, &owner, 0) && owner)
          v = owner;
        else if (is(at, "(") && (is(key, "append") || is(key, "set") || is(key, "delete") || is(key, "forEach") ||
                                 (ir->a[ib] == SEARCH_PARAMS && is(key, "sort"))))
          v = ib;
      } else if (is(key, "postMessage") && (ia == DOM_ELEMENT || ib == DOM_ELEMENT))
        v = DOM_ELEMENT;
    }
    if (c->project->lint && ir->kinds[v] == PULSEC_TK_NOMINAL && (ir->a[v] == FORM_DATA || ir->a[v] == SEARCH_PARAMS) &&
        is(at, "(") && (is(key, "append") || is(key, "set") || is(key, "delete") || is(key, "forEach") ||
                        (ir->a[v] == SEARCH_PARAMS && is(key, "sort")))) {
      v = VOID;
      at = at->next;
      continue;
    }
    if (c->project->lint && v >= DOM_DOCUMENT && v < FIRST_LOCAL) {
      v = platform_member(c, v, key, &at);
      continue;
    }
    if (c->project->lint && v == c->self && c->super_type >= DOM_DOCUMENT && c->super_type < FIRST_LOCAL &&
        (is(key, "addEventListener") || is(key, "removeEventListener") || is(key, "dispatchEvent"))) {
      v = platform_member(c, c->super_type, key, &at);
      continue;
    }
    if (v >= TEXT_ENCODER && v <= DATA_VIEW) {
      v = web_member(c, v, key, &at);
      continue;
    }
    if (c->project->lint && ir->kinds[v] == PULSEC_TK_UNION) {
      Type wu = v;
      while (ir->kinds[wu] == PULSEC_TK_UNION) {
        Type ua = ir->elements[ir->a[wu]], ub = ir->elements[ir->a[wu] + 1];
        if (ua == UNDEFINED || ua == NULL_TYPE)
          wu = ub;
        else if (ub == UNDEFINED || ub == NULL_TYPE)
          wu = ua;
        else
          break;
      }
      if (wu >= TEXT_ENCODER && wu <= DATA_VIEW) {
        v = web_member(c, wu, key, &at);
        continue;
      }
    }
    if (c->project->lint && ir->kinds[v] == PULSEC_TK_NOMINAL && ir->a[v] == ASYNC_ITERATOR) {
      v = is(key, "return") || is(key, "next") ? callable(c, container(c, PROMISE, OBJECT), NULL, 0) : BAD;
      continue;
    }
    if (c->project->lint && ir->kinds[v] == PULSEC_TK_NOMINAL && ir->a[v] == ITERATOR) {
      v = is(key, "return") || is(key, "next") ? callable(c, OBJECT, NULL, 0) :
          is(key, "forEach") ? callable(c, VOID, NULL, 0) : BAD;
      continue;
    }
    if (ir->kinds[v] == PULSEC_TK_NOMINAL && ir->a[v] == MATCH && is(key, "groups") &&
        ir->b[v] == OBJECT) {
      v = make(c, PULSEC_TK_NOMINAL, "groups", CAPTURES, PULSEC_INVALID_ID, 0);
      continue;
    }
    if (c->project->lint && ir->kinds[v] == PULSEC_TK_NOMINAL && ir->a[v] == DESCRIPTOR && is(key, "set")) {
      v = callable(c, VOID, NULL, 0);
      continue;
    }
    if (c->project->lint && (is(key, "call") || is(key, "apply")) && returns(ir, v) && is(at, "(")) {
      v = returns(ir, v);
      at = at->next;
      continue;
    }
    if (c->project->lint && ir->kinds[v] == PULSEC_TK_NOMINAL && ir->a[v] == OBJECT_CTOR &&
        is(at, "(") && (is(key, "defineProperties") || is(key, "defineProperty") || is(key, "freeze"))) {
      v = expression(c, at->child, find(at->child, NULL, ","));
      at = at->next;
      continue;
    }
    if (ir->classes[v]) {
      v = union_member(c, v, key);
      continue;
    }
    if (tagged(ir, v, ERROR_INSTANCE)) {
      if (is(key, "name") || is(key, "message"))
        v = STR;
      else if (is(key, "stack"))
        v = pair(c, STR, UNDEFINED, false);
      else
        return decline(c);
      continue;
    }
    if (!c->project->lint && c->project->iterator_helpers &&
        (tagged(ir, v, ITERATOR_TYPE) || tagged(ir, v, ITERATOR_OBJECT))) {
      Type item = (Type)ir->masks[v], completion = tagged(ir, v, ITERATOR_TYPE) ? ANY : UNDEFINED;
      if (is(key, "next") && is(at, "(") && !more(at->child, NULL)) {
        v = iterator_result(c, item, completion);
        at = at->next;
        continue;
      }
      if (is(key, "return") && is(at, "?.") && is(at->next, "(") && !more(at->next->child, NULL) &&
          !more(at->next->next, end))
        return pair(c, iterator_result(c, item, completion), UNDEFINED, false);
      return decline(c);
    }
    if (!c->project->lint && is(key, "size") && (tagged(ir, v, BLOB) || tagged(ir, v, MAP) || tagged(ir, v, SET) ||
        tagged(ir, v, READONLY_MAP) || tagged(ir, v, READONLY_SET))) {
      v = NUMBER_TYPE;
      continue;
    }
    if (is(key, "length") && (v == STR || v == BYTES || tagged(ir, v, BUFFER_BYTES) || tagged(ir, v, ARRAY_LIKE) || ir->kinds[v] == PULSEC_TK_ARRAY)) {
      v = NUMBER_TYPE;
      continue;
    }
    if (c->project->lint && ir->kinds[v] == PULSEC_TK_ARRAY && is(key, "filter") && is(at, "<")) {
      Token *close = type_delimiter(at->next, end, ">");
      if (!is(close, ">") || !is(close->next, "(") || type_delimiter(at->next, close, ",") != close)
        return BAD;
      Token *predicate = close->next->child;
      if (!is(predicate, "Boolean") || !is(predicate->next, "as") || !is(predicate->next->next, "any") ||
          more(predicate->next->next->next, NULL) || lookup(c, "Boolean", false) || lexical_declaration(c, predicate))
        return BAD;
      v = container(c, 0, annotation(c, at->next, close));
      at = close->next->next;
      continue;
    }
    if (is(at, "(")) {
      if (!c->project->lint && is(key, "toString") && !more(at->child, NULL) &&
          (numeric_value(v) || (ir->kinds[v] == PULSEC_TK_UNION &&
           numeric_value(ir->elements[ir->a[v]]) && numeric_value(ir->elements[ir->a[v] + 1])))) {
        v = STR;
        at = at->next;
        continue;
      }
      if (!c->project->lint && is(key, "map") && ir->kinds[v] == PULSEC_TK_UNION) {
        Type a = ir->elements[ir->a[v]], b = ir->elements[ir->a[v] + 1];
        /* Both signatures have the same element. Use the readonly
           receiver whenever either alternative forbids mutation. */
        if (ir->kinds[a] == PULSEC_TK_ARRAY && ir->kinds[b] == PULSEC_TK_ARRAY && ir->a[a] == ir->a[b])
          v = ir->flags[a] & PULSEC_FLAG_READONLY ? a : b;
      }
      if (c->project->lint && is(key, "map") && ir->kinds[v] == PULSEC_TK_UNION) {
        Type a = ir->elements[ir->a[v]], b = ir->elements[ir->a[v] + 1];
        if (ir->kinds[a] == PULSEC_TK_TUPLE && !ir->b[a] && ir->kinds[b] == PULSEC_TK_ARRAY)
          v = b;
        else if (ir->kinds[b] == PULSEC_TK_TUPLE && !ir->b[b] && ir->kinds[a] == PULSEC_TK_ARRAY)
          v = a;
      }
      if (c->project->lint && (ir->kinds[v] == PULSEC_TK_ARRAY || ir->kinds[v] == PULSEC_TK_TUPLE)) {
        if (is(key, "push") || is(key, "unshift"))
          v = NUMBER_TYPE;
        else if (is(key, "filter") && ir->kinds[v] == PULSEC_TK_ARRAY) {
          Token *params = at->child;
          if (!(is(params, "Boolean") && !more(params->next, NULL) && !lookup(c, "Boolean", false) &&
                !lexical_declaration(c, params)) &&
              (!is(params, "(") || !is(params->next, "=>") || is(params->next->next, "{")))
            return BAD;
        } else if (is(key, "map") && at->child->kind == WORD && !is(at->child, "async") && !is(at->child->next, "=>")) {
          v = container(c, 0, mapper_result(c, at->child));
        } else if (is(key, "map")) {
          Token *params = is(at->child, "async") ? at->child->next : at->child;
          Token *arrow = is(params->next, ":") ? type_delimiter(params->next->next, NULL, "=>") : params->next;
          if ((!is(params, "(") && params->kind != WORD) || !is(arrow, "=>") || more(find(arrow, NULL, ","), NULL))
            return BAD;
          Context callback = *c;
          callback.callback = array_callback(c, v);
          Type fn = expression(&callback, at->child, NULL);
          Type result = returns(ir, fn);
          if (!result)
            result = make(c, PULSEC_TK_NOMINAL, "map result", OPAQUE, PULSEC_INVALID_ID, 0);
          v = container(c, 0, result);
        } else if (is(key, "forEach"))
          v = VOID;
        else if (is(key, "pop") || is(key, "shift"))
          v = ir->kinds[v] == PULSEC_TK_ARRAY ? ir->a[v] : BAD;
        else if (!is(key, "slice") && !is(key, "reverse") && !is(key, "splice") && !is(key, "sort"))
          return BAD;
        at = at->next;
        continue;
      }
      if (c->project->lint && ir->kinds[v] == PULSEC_TK_UNION && (is(key, "set") || is(key, "add"))) {
        Type left = ir->elements[ir->a[v]], right = ir->elements[ir->a[v] + 1];
        unsigned kind = is(key, "set") ? MAP : SET;
        if (ir->kinds[left] == PULSEC_TK_NOMINAL && ir->a[left] == kind &&
            ir->kinds[right] == PULSEC_TK_NOMINAL && ir->a[right] == kind) {
          at = at->next;
          continue;
        }
      }
      if (c->project->lint && ir->kinds[v] == PULSEC_TK_UNION &&
          (is(key, "keys") || is(key, "values"))) {
        Type elem = BAD;
        bool all_ms = ir->b[v] > 0;
        for (unsigned k = 0; all_ms && k < ir->b[v]; k++) {
          Type arm = ir->elements[ir->a[v] + k];
          if (ir->kinds[arm] != PULSEC_TK_NOMINAL || (ir->a[arm] != MAP && ir->a[arm] != SET)) {
            all_ms = false;
            break;
          }
          Type item = BAD;
          if (ir->a[arm] == SET)
            item = (Type)ir->masks[arm];
          else {
            Type tuple = (Type)ir->masks[arm];
            if (ir->kinds[tuple] == PULSEC_TK_TUPLE && ir->b[tuple] >= 2)
              item = ir->elements[ir->a[tuple] + (is(key, "values") ? 1 : 0)];
          }
          if (!item) {
            all_ms = false;
            break;
          }
          elem = elem ? pair(c, elem, item, false) : item;
        }
        if (all_ms && elem) {
          v = make(c, PULSEC_TK_NOMINAL, "Iterator", ITERATOR, PULSEC_INVALID_ID, elem);
          at = at->next;
          continue;
        }
      }
      if (c->project->lint && ir->kinds[v] == PULSEC_TK_NOMINAL && (ir->a[v] == MAP || ir->a[v] == SET)) {
        if (is(key, "delete") || is(key, "has"))
          v = BOOLEAN;
        else if (is(key, "forEach") || is(key, "clear"))
          v = VOID;
        else if (is(key, "keys")) {
          Type item = ir->a[v] == SET ? (Type)ir->masks[v] :
              (ir->kinds[(Type)ir->masks[v]] == PULSEC_TK_TUPLE ? ir->elements[ir->a[(Type)ir->masks[v]]] : BAD);
          v = item ? make(c, PULSEC_TK_NOMINAL, "Iterator", ITERATOR, PULSEC_INVALID_ID, item) : BAD;
        }
        else if (is(key, "values") && ir->a[v] == SET && ir->masks[v] != UNKNOWN)
          v = make(c, PULSEC_TK_NOMINAL, "Iterator", ITERATOR, PULSEC_INVALID_ID, ir->masks[v]);
        else if ((is(key, "get") || (is(key, "values") && is(ir->generic[v], "Map"))) && ir->a[v] == MAP) {
          Type tuple = (Type)ir->masks[v];
          v = ir->kinds[tuple] == PULSEC_TK_TUPLE ? ir->elements[ir->a[tuple] + 1] : BAD;
          if (ir->kinds[v] == PULSEC_TK_NOMINAL && ir->a[v] == OPAQUE && ir->generic[v]) {
            Token *decl = ir->generic[v];
            Binding *binding = lookup(c, decl->text, false);
            v = binding && binding->declaration == decl ? returns(ir, binding->type) : BAD;
          }
          if (is(key, "values"))
            v = v ? make(c, PULSEC_TK_NOMINAL, "Iterator", ITERATOR, PULSEC_INVALID_ID, v) : BAD;
        } else if (!(ir->a[v] == MAP ? is(key, "set") : is(key, "add")))
          return BAD;
        at = at->next;
        continue;
      }
      if (!c->project->lint && tagged(ir, v, PROMISE) && is(key, "then") && tagged(ir, c->result, PROMISE_LIKE)) {
        v = forward_then(c, v, at);
        at = at->next;
        continue;
      }
      if (thenable(ir, v, 0) && (is(key, "catch") || is(key, "then") || is(key, "finally"))) {
        unmodeled(c);
        at = at->next;
        continue;
      }
      if (c->project->lint && v == STR && is(key, "match") && at->child->kind == REGEX &&
          !more(at->child->next, NULL) && is(at->next, "?.") && is(at->next->next, "length")) {
        v = pair(c, NUMBER_TYPE, UNDEFINED, false);
        at = at->next->next->next;
        continue;
      }
      if (v == REGEXP && is(key, "exec")) {
        Type arg[1];
        unsigned n;
        if (!arguments(c, at, arg, &n, 1) || n != 1 || arg[0] != STR)
          return unmodeled(c);
        v = make(c, PULSEC_TK_NOMINAL, "RegExpExecArray | null", MATCH, PULSEC_INVALID_ID, 0);
        at = at->next;
        continue;
      }
      if (c->project->lint && v == BYTES && is(key, "set")) {
        v = VOID;
        at = at->next;
        continue;
      }
      if ((!c->project->lint && (ir->kinds[v] == PULSEC_TK_ARRAY || tagged(ir, v, SET) || tagged(ir, v, MAP))) ||
          v == DATE || v == REGEXP || v == STR || v == BYTES || ir->literals[v]) {
        v = builtin_method(c, v, key, at);
        at = at->next;
        continue;
      }
    }
    if (ir->static_fields[v] && returns(ir, v))
      v = ir->static_fields[v];
    PrivateField *hidden = ir->private_fields[v];
    if (hidden && is(key, hidden->field->text)) {
      if (v == c->self && is(t, "this")) {
        v = hidden->type;
        continue;
      }
      if (key->text[0] == '#')
        return decline(c);
      Token *param = hidden->owner->next->next;
      if (!is(param->next, ">"))
        return decline(c);
      diagnostic(c, key, 2341, NULL, format(&c->m->arena,
          "Property '%s' is private and only accessible within class '%s<%s>'.",
          key->text, hidden->owner->text, param->text));
      v = hidden->type;
      continue;
    }
    if (hidden)
      v = hidden->methods;
    Type member = key == t->next->next ? refined_property(c, lookup(c, t->text, false), key) : BAD;
    if (!member)
      member = property_type(c, v, key->text, false);
    v = member;
  }
  return v;
}
static Type expression(Context *c, Token *t, Token *end) {
  if (c->depth >= 64 || ++c->ir->visits > c->ir->visit_limit)
    return decline(c);
  c->depth++;
  Type result = expr(c, t, end);
  c->depth--;
  return result;
}

static bool assignment_operator(Token *op) {
  return is(op, "=") || is(op, "+=") || is(op, "-=") || is(op, "*=") || is(op, "/=") ||
         is(op, "?" "?=") || is(op, "&&=") || is(op, "||=") || is(op, "<<=") || is(op, ">>=") ||
         is(op, ">>>=") || is(op, "**=") || is(op, "%=") || is(op, "&=") || is(op, "|=") || is(op, "^=");
}

static bool floating(Context *c, Token *t, Token *end) {
  if (!more(t, end))
    return false;
  if (c->depth >= 64 || ++c->ir->visits > c->ir->visit_limit) {
    decline(c);
    return false;
  }
  Context inner = *c;
  inner.depth++;
  if (is(t, "(") && !more(t->next, end))
    return floating(&inner, t->child, NULL);
  Token *prev_op = NULL;
  for (Token *op = t; more(op, end); prev_op = op, op = op->next) {
    if (is(op, "<") && prev_op && (prev_op->kind == WORD || is(prev_op, "]") || is(prev_op, ">"))) {
      Token *close = type_delimiter(op->next, end, ">");
      if (more(close, end) && is(close, ">") &&
          (!more(close->next, end) ||
           (close->next->kind == SYMBOL && !is(close->next, "-") && !is(close->next, "+") &&
            !is(close->next, "!") && !is(close->next, "~")))) {
        op = close;
        continue;
      }
    }
    if (is(op, ","))
      return floating(&inner, t, op) || floating(&inner, op->next, end);
  }
  for (Token *op = t; more(op, end); op = op->next) {
    if (assignment_operator(op))
      return false;
    if (is(op, "&&") || is(op, "||") || is(op, "??"))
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
  /* A comparison returns boolean. The right operand of && is checked separately. */
  if (is(end, "&&")) {
    for (Token *op = t; more(op, end); op = op->next)
      if ((is(op, "<") || is(op, ">") || is(op, ">=") || is(op, "<=")) &&
          more(op->next, end) && (op->next->kind == WORD || op->next->kind == NUMBER) &&
          (op->next == tail || (op->next->next == tail && is(tail, "("))))
        return false;
  }
  Type type = BAD;
  if (c->generator && is(t, "yield") && is(t->next, "*")) {
    Type source = expression(c, t->next->next, end);
    if (array_type(c->ir, source))
      return false;
    /* Delegation evaluates to the completion value, not the yielded item. */
    if (c->ir->kinds[source] == PULSEC_TK_NOMINAL &&
        (c->ir->a[source] == ASYNC_ITERATOR || c->ir->a[source] == ASYNC_ITERABLE) &&
        c->ir->b[source] != PULSEC_INVALID_ID)
      type = c->ir->b[source];
  }
  if ((c->derived && is(t, "super") && is(t->next, "(") && !more(t->next->next, end)) ||
      (c->generator && is(t, "yield") && !is(t->next, "*")))
    return false;
  if (is(t, "void") || is(t, "typeof") || is(t, "delete") || is(t, "++") || is(t, "--") || is(tail, "++") ||
      is(tail, "--"))
    return false;
  if (more(t->next, end) && is(t->next, "satisfies"))
    return floating(&inner, t, t->next);
  if (!type)
    type = expression(c, t, end);
  if (!type) {
    if (!c->m->unsupported && trace_decline_enabled())
      fprintf(stderr, "DECLINE_EXPR %s:%u '%s'\n", c->m->path, t->line, t->text);
    decline(c);
    return false;
  }
  if (is(t, "Object") && is(t->next, ".") && is(t->next->next, "defineProperty") &&
      t->next->next->next == tail && is(tail, "(") && is(tail->child->next, ",") &&
      !lookup(c, t->text, false) && !lexical_declaration(c, t)) {
    Binding *target = lookup(c, tail->child->text, false);
    /* Use the apparent target only for this discarded result. An
       escaping table can acquire a then member through instantiation. */
    if (target && target->open_table && target->type == type)
      type = OBJECT;
  }
  unsigned flags = promise_flags(c->ir, type, 0);
  if (flags & INCOMPLETE) {
    if (c->project->lint && !(flags & (THENABLE | COLLECTION)) && is(t, "Object") &&
        is(t->next, ".") && is(t->next->next, "assign") && !lookup(c, t->text, false) &&
        !lexical_declaration(c, t) && c->ir->kinds[type] == PULSEC_TK_INTERSECTION) {
      Type work[16];
      unsigned wn = 0;
      work[wn++] = type;
      bool all_known = true;
      while (wn && all_known) {
        Type arm = work[--wn];
        if (c->ir->kinds[arm] == PULSEC_TK_INTERSECTION && c->ir->b[arm] == 2 && wn + 2 <= 16) {
          work[wn++] = c->ir->elements[c->ir->a[arm]];
          work[wn++] = c->ir->elements[c->ir->a[arm] + 1];
        } else if (c->ir->omissions[arm]) {
          continue;
        } else if (c->ir->projections[arm] && is(((Projection *)c->ir->projections[arm])->decl, "{")) {
          for (Token *prev = NULL, *f = ((Projection *)c->ir->projections[arm])->decl->child; more(f, NULL); prev = f, f = f->next)
            if ((is(f, "[") && (!prev || is(prev, ";") || is(prev, ",") || is(prev, "readonly"))) ||
                is(f, "then") || is(f, "\"then\"") || is(f, "'then'")) {
              all_known = false;
              break;
            }
          continue;
        } else if (c->ir->kinds[arm] != PULSEC_TK_NOMINAL && !(promise_flags(c->ir, arm, 0) & (INCOMPLETE | THENABLE))) {
          continue;
        } else {
          all_known = false;
        }
      }
      Token then_key = {.kind = WORD, .text = "then"};
      if (all_known && !projected_member(c, type, &then_key, 0))
        flags &= ~INCOMPLETE;
    }
    if (flags & INCOMPLETE)
      decline(c);
  }
  if (!(flags & (THENABLE | COLLECTION)))
    return false;
  if (is(tail, "(")) {
    Token *dot = NULL;
    for (Token *n = t; n != tail; n = n->next)
      if (is(n, ".") || is(n, "?."))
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
        return !all_callable_handler(c->ir, handler, 0);
      }
    }
  }
  return true;
}

static Token *after(Token *t) {
  return is(t, ";") ? t->next : t;
}
static Token *body_end(Token *t, Token *end) {
  if (is(t, "{"))
    return t->next;
  return after(statement_end(t, end));
}
static Type class_constructor(Context *c, Type instance) {
  if (c->ir->constructor_signature[instance])
    return c->ir->constructor_signature[instance];
  Type arg = c->ir->constructor_arg[instance];
  Type constructor = callable(c, instance, &arg, arg ? 1 : 0);
  if (constructor)
    c->ir->constructor[constructor] = true;
  return constructor;
}
static Type alias_type(Context *c, Token *name, Token *end, bool imported) {
  GenericAlias *alias = generic_alias(c, name, end);
  if (!alias) {
    Bound result = bounded_alias(c, name, end);
    if (result)
      return make(c, PULSEC_TK_NOMINAL, name->text, DECL_ONLY, result, 0);
    Token *param = name->next->next;
    Binding *decl = NEW(c->scratch, Binding);
    decl->type_name = name;
    decl->open_params = param;
    decl->module = c->origin;
    decl->type_env = c->env;
    decl->alias_end = end;
    bool forwarded = open_interface_alias(c, name, end);
    /* Source modules validate open aliases once. Importers still lower
       every application with the actual arguments and declared bounds. */
    if (!imported && !forwarded && !resolve_declared_type(c, c->origin, name, c->env, end, NULL, NULL, true))
      return decline(c);
    alias = NEW(c->scratch, GenericAlias);
    alias->pattern = TRANSPARENT;
    alias->parameter = forwarded ? param : NULL;
    alias->name = name;
    alias->arms[0] = decl;
  }
  Type id = make(c, PULSEC_TK_NOMINAL, name->text, OPAQUE, PULSEC_INVALID_ID, 0);
  if (id)
    c->ir->aliases[id] = alias;
  return id;
}

/* Recover an exported deferred record without executing the foreign
   function. Each field must name an annotated local or a new promise. */
static Type deferred_record(Context *c, Token *head) {
  Token *params = is(head, "<") ? type_delimiter(head->next, NULL, ">")->next : head;
  if (!is(params, "(") || more(params->child, NULL) || !is(params->next, "{"))
    return BAD;
  Context local = *c;
  local.env = local.scope = NULL;
  Token *t = params->next->child;
  while (is(t, "let") && t->next->kind == WORD && is(t->next->next, ":")) {
    Token *start = t->next->next->next, *stop = statement_end(start, NULL);
    if (!is(start, "(") || !is(start->next, "=>") || !is(stop, ";"))
      return BAD;
    Type fn = annotation(&local, start, stop);
    Type ret = returns(c->ir, fn);
    if (ret != VOID && !(c->ir->kinds[ret] == PULSEC_TK_NOMINAL && c->ir->a[ret] == PROMISE))
      return BAD;
    bind(&local, t->next, fn, false, false);
    t = stop->next;
  }
  if (!local.env || !is(t, "const") || t->next->kind != WORD || !is(t->next->next, "="))
    return BAD;
  Token *init = t->next->next->next, *stop = statement_end(init, NULL);
  if (!is(init, "new") || !is(init->next, "Promise") || lexical_declaration(&local, init->next) ||
      !is(stop, ";") || !is(stop->next, "return") || !is(stop->next->next, "{"))
    return BAD;
  Type promise = expression(&local, init, stop);
  if (c->ir->kinds[promise] != PULSEC_TK_NOMINAL || c->ir->a[promise] != PROMISE)
    return BAD;
  bind(&local, t->next, promise, false, false);
  Token *result = stop->next->next;
  for (Token *key = result->child; more(key, NULL); key = find(key, NULL, ",")->next) {
    Token *value = is(key->next, ":") ? key->next->next : key;
    Token *next = is(value->next, "!") ? value->next->next : value->next;
    if (!lookup(&local, value->text, false) || (more(next, NULL) && !is(next, ",")))
      return BAD;
  }
  Type fn = callable(c, record(&local, result, true), NULL, 0);
  if (fn && is(head, "<"))
    c->ir->owner[fn] = c->origin;
  return fn;
}

static Type registry_symbol_type(Context *c, Token *declaration) {
  IR *ir = c->ir;
  for (Type i = FIRST_LOCAL; i < ir->count; i++)
    if (is_unique_symbol_nominal(ir->kinds[i], ir->a[i]) && ir->receiver_target[i] == declaration)
      return i;
  Type id = make(c, PULSEC_TK_NOMINAL, "unique symbol", LIMIT + ir->count, PULSEC_INVALID_ID, 0);
  if (id)
    ir->receiver_target[id] = declaration;
  return id;
}

static Token *declaration(Context *, Token *, Token *, bool);

/* The owner checks each implementation. A consumer can only import an
   explicit signature, evaluated in the source module's lexical scope. */
static Type namespace_value(Context *c, Token *name, bool imported) {
  if (!is(name->next, "{"))
    return decline(c);
  Context scope = *c;
  scope.scope = c->env;
  scope.depth++;
  scope.block = name->next->child;
  Field *members = NULL;
  for (Token *part = scope.block; more(part, NULL);) {
    if (!is(part, "export") || !is(part->next, "function") || part->next->next->kind != WORD)
      return decline(c);
    Token *key = part->next->next;
    Type value;
    if (imported) {
      Token *head = key->next;
      Token *params = is(head, "<") ? type_delimiter(head->next, NULL, ">")->next : head;
      Token *body = signature_end(params->next, NULL);
      if (!is(params, "(") || !is(params->next, ":") || !is(body, "{"))
        return decline(c);
      value = head == params ? function(&scope, params, params->next->next, body, false, true)
                             : generic_signature(&scope, head, body, true, true);
      bind(&scope, key, value, false, false);
      part = body->next;
    } else {
      part = declaration(&scope, part->next, NULL, false);
      if (scope.pending_overload)
        continue;
      Binding *member = lookup(&scope, key->text, false);
      value = member ? member->type : BAD;
    }
    if (!value)
      return decline(c);
    Field *field = NEW(c->scratch, Field);
    *field = (Field){key->text, value, PULSEC_FLAG_READONLY, members};
    members = field;
  }
  return members && !scope.pending_overload ? fields_record(c, members, name->text) : decline(c);
}

static Type lower_export(Context *c, Module *m, Token *name, bool alias) {
  if (!m || m->syntax_error || !m->tokens)
    return unmodeled(c);
  Context sub = *c;
  sub.env = NULL;
  sub.origin = m;
  if (!c->project->lint && m->declaration) {
    unsigned matches = 0;
    for (Export *e = m->exports; e; e = e->next)
      if (e->name && is(name, e->name))
        matches++;
    if (matches > 1 && alias && merged_record(module_symbol(m, name)))
      return named_type(c, m, name, NULL, NULL);
    if (matches > 1)
      return alias ? decline(c) : ambient_overloads(&sub, name, matches);
  }
  for (Token *t = m->tokens; more(t, NULL); t = t->next) {
    bool local = !c->project->lint && !alias && t->next == name && (is(t, "const") || is(t, "function") || is(t, "class"));
    if (!local && !is(t, "export"))
      continue;
    Token *n = local ? t : t->next;
    if (is(n, "declare"))
      n = n->next;
    bool async = is(n, "async");
    if (async)
      n = n->next;
    if (c->project->lint && is(name, "default") && is(n, "default") &&
        ((is(n->next, "class") && n->next->next->kind == WORD) ||
         (is(n->next, "function") && n->next->next->kind == WORD) ||
         (is(n->next, "async") && is(n->next->next, "function") && n->next->next->next->kind == WORD))) {
      n = n->next;
      if (is(n, "async")) {
        async = true;
        n = n->next;
      }
    } else if (!c->project->lint && !alias && is(name, "default") && is(n, "default")) {
      n = n->next;
      if (is(n, "function") && is(n->next, "(") && is(n->next->next, ":")) {
        Token *ret = n->next->next, *body = signature_end(ret, NULL);
        return is(body, "{") ? function(&sub, n->next, ret->next, body, false, true) : decline(c);
      }
      if (n->kind == WORD && is(n->next, ";")) {
        Token *decl = unique_declaration(m->tokens, "const", n, false);
        if (!decl)
          decl = unique_declaration(m->tokens, "class", n, false);
        if (!decl)
          decl = unique_declaration(m->tokens, "function", n, false);
        return decl ? exported(c, m, decl->next, false) : decline(c);
      }
      if ((!is(n, "class") && !is(n, "function")) || n->next->kind != WORD)
        return decline(c);
    } else if (!is(n->next, name->text))
      continue;
    Token *tail = n->next->next;
    if (c->project->lint && !alias && is(n, "const") && is(tail, "=") && is(tail->next, "{"))
      return BAD;
    if (!c->project->lint && is(n, "class") &&
        (is(tail, "{") || ((is(tail, "extends") || is(tail, "implements")) && is(tail->next->next, "{")))) {
      if (is(tail, "extends")) {
        Token *parent = tail->next;
        Module *source = m;
        Symbol symbol = module_symbol(m, parent);
        if (!symbol.type) {
          source = direct_value_source(m, parent);
          if (source) {
            source = check_source(c, source, &parent, false);
            if (!source)
              return decline(c);
            symbol = module_symbol(source, parent);
          }
        }
        if (source) {
          Token *base = symbol.type;
          if (symbol.conflict || !is(base, "class") || (source == m && base->start >= n->start) ||
              (!is(base->next->next, "{") && !is(base->next->next, "extends")))
            return decline(c);
          Type ctor = exported(c, source, base->next, false);
          if (!ctor || !c->ir->constructor[ctor])
            return decline(c);
          Binding *binding = bind(&sub, tail->next, ctor, false, false);
          if (!binding)
            return decline(c);
          binding->local_class = true;
        } else if (!is(parent, "Error"))
          return decline(c);
      }
      Type instance = class_instance(&sub, n->next, true);
      return alias ? instance : class_constructor(&sub, instance);
    }
    if (!c->project->lint && alias && is(n, "type") && is(tail, "<"))
      return alias_type(&sub, n->next, statement_end(n, NULL), m != c->m && !m->declaration);
    if (!c->project->lint && alias && is(n, "interface") && is(tail, "extends"))
      return named_type(c, m, name, NULL, NULL);
    if (!c->project->lint && alias && is(n, "type") && is(tail, "="))
      return named_type(c, m, name, NULL, NULL);
    if (alias && is(n, "type") && is(tail, "="))
      return annotation(&sub, tail->next, statement_end(tail, NULL));
    if (!c->project->lint && alias && is(n, "interface") && is(tail, "{"))
      return named_type(c, m, name, NULL, NULL);
    if (alias && is(n, "interface") && is(tail, "{")) {
      Type type = record(&sub, tail, false);
      return type || !c->project->lint ? type : projection(&sub, m, n);
    }
    if (c->project->lint && alias && is(n, "class"))
      return projection(&sub, m, n);
    if (!alias && c->project->lint && is(n, "const") && is(tail, ":") && is(tail->next, "unique") &&
        is(tail->next->next, "symbol") && is(tail->next->next->next, "="))
      return SYMBOL_TYPE;
    if (c->project->lint && is(n, "namespace") && is(tail, "{")) {
      for (Token *part = m->tokens; more(part, NULL); part = part->next)
        if (part != n && is(part, "namespace") && is(part->next, name->text))
          return BAD;
      return projection(&sub, m, n);
    }
    if (c->project->lint && !alias && is(n, "function")) {
      if (!async && is(tail, "<") && is(tail->next->next, "extends")) {
        Type accessor = registry_accessor(&sub, tail);
        if (accessor)
          return accessor;
      }
      if (!async && c->project->disposable && is(tail, "<") && is(tail->next->next, ">")) {
        Token *list = tail->next->next->next, *first = list->child, *result = list->next->next;
        if (is(list, "(") && first->kind == WORD && !is(first, "this") && is(first->next, ":") &&
            is(first->next->next, tail->next->text) && is(first->next->next->next, ",") &&
            is(list->next, ":") && is(result, tail->next->text) && is(result->next, "&") &&
            is(result->next->next, "AsyncDisposable") && is(result->next->next->next, "{") &&
            !type_owner(m, result->next->next) && unique_declaration(m->tokens, "function", name, false) == n)
          return make(c, PULSEC_TK_NOMINAL, "resource factory", RESOURCE_FACTORY, PULSEC_INVALID_ID, 0);
      }
      Type fn = lint_signature(&sub, tail, async);
      if (!fn && !async)
        fn = deferred_record(&sub, tail);
      /* Explicit type arguments can select another overload. Reuse a
         projection only if every overload returns the same closed shape. */
      Projection *shape = c->ir->projections[returns(c->ir, fn)];
      if (shape && promise_flags(c->ir, returns(c->ir, fn), 0) == COMPUTED) {
        bool generic = false;
        unsigned signatures = 0;
        for (Token *d = m->tokens; more(d, NULL); d = d->next) {
          if (!is(d, "function") || !is(d->next, name->text))
            continue;
          Token *list = d->next->next;
          signatures++;
          generic |= is(list, "<");
          Type other = lint_signature(&sub, list, false);
          Projection *candidate = c->ir->projections[returns(c->ir, other)];
          if (!candidate || candidate->decl != shape->decl)
            return BAD;
        }
        if (signatures > 1) {
          /* Only the outer non-thenable fact is shared by all signatures. */
          fn = callable(c, OBJECT, NULL, 0);
          if (fn && generic)
            c->ir->owner[fn] = m;
        }
      }
      return fn;
    }
    if (!c->project->lint && !alias && !async && is(n, "function") && (is(tail, "<") || is(tail, "(")) &&
        !unique_declaration(m->tokens, "function", n->next, false))
      return overload_signatures(&sub, n->next);
    if (!c->project->lint && !alias && is(n, "function") && is(tail, "<")) {
      Token *stop = type_delimiter(tail->next, NULL, ">");
      Token *params = stop->next;
      if (!is(stop, ">") || !is(params, "(") || !is(params->next, ":"))
        return decline(c);
      FunctionSlots *slots = function_slots(&sub, tail->next, stop);
      Token *body = signature_end(params->next, NULL);
      if (!slots || (!is(body, "{") && !m->declaration) ||
          (async && (!m->root || unique_declaration(m->tokens, "function", n->next, false) != n)))
        return decline(c);
      Type fn = function(&sub, params, params->next->next, body, false, true);
      if (!fn || (async && !tagged(c->ir, returns(c->ir, fn), PROMISE)))
        return decline(c);
      c->ir->slots[fn] = slots;
      c->ir->generic[fn] = tail->next;
      return fn;
    }
    if (!alias && !c->project->lint && is(n, "let") && is(tail, "=") && is(tail->next, "(") &&
        is(tail->next->next, ":")) {
      Token *params = tail->next, *result = params->next->next, *end = statement_end(n, NULL);
      Token *arrow = type_delimiter(result, end, "=>");
      if (!more(arrow, end) || !more(arrow->next, end))
        return decline(c);
      return function(&sub, params, result, arrow, false, true);
    }
    if (!alias && (is(n, "const") || (c->project->lint && is(n, "let")))) {
      Token *end = statement_end(tail, NULL), *init = find(tail, end, "=");
      if (!c->project->lint && (m->declaration || is(t->next, "declare")) && init == end &&
          is(tail, ":") && is(tail->next, "unique") && is(tail->next->next, "symbol") && tail->next->next->next == end)
        return registry_symbol_type(c, n->next);
      if (!c->project->lint && is(init, "=") && (tail == init ||
          (is(tail, ":") && is(tail->next, "unique") && is(tail->next->next, "symbol") && tail->next->next->next == init)) &&
          registry_symbol(&sub, init->next, end))
        return registry_symbol_type(c, n->next);
      if (is(tail, ":"))
        return annotation(&sub, tail->next, init);
      if (is(init, "=")) {
        Token *params = init->next;
        if (!c->project->lint && is(params, "<"))
          return checked_arrow(&sub, params, end, true);
        if (c->project->lint && is(n, "const") && is(params, "<") && is(params->next->next, "extends") &&
            is(params->next->next->next, "Function") && is(params->next->next->next->next, ">") &&
            !type_owner(m, params->next->next->next)) {
          Token *list = params->next->next->next->next->next;
          if (is(list, "(") && is(list->next, ":") && is(list->next->next, params->next->text) &&
              is(list->next->next->next, "=>"))
            return identity_signature(&sub, list, params->next);
        }
        if (c->project->lint && is(n, "const") && is(params, "Symbol") && is(params->next, "(") &&
            params->next->next == end && !lexical_declaration(&sub, params) && !type_owner(m, params))
          return SYMBOL_TYPE;
        if (c->project->lint && is(n, "const") && is(params, "<") && is(params->next->next, ">") &&
            is(params->next->next->next, "(")) {
          Token *list = params->next->next->next, *arg = list->child->next->next;
          if (is(list->child->next, ":") && is(arg, "Promise") && !type_owner(m, arg) &&
              is(arg->next, "<") && is(arg->next->next, params->next->text) && is(arg->next->next->next, ">") &&
              !more(arg->next->next->next->next, NULL) && is(list->next, ":") &&
              is(list->next->next, params->next->text) && is(list->next->next->next, "=>"))
            return make(c, PULSEC_TK_NOMINAL, "promise result", PROMISE_RESULT, PULSEC_INVALID_ID, 0);
        }
        if (c->project->lint && is(n, "const") && is(params, "<") && params->next->kind == WORD &&
            is(params->next->next, ">") && is(params->next->next->next, "(")) {
          Token *list = params->next->next->next, *arg = list->child, *result = list->next;
          if (arg->kind == WORD && is(arg->next, ":") && is(arg->next->next, "(") &&
              !more(arg->next->next->child, NULL) && is(arg->next->next->next, "=>") &&
              is(arg->next->next->next->next, params->next->text) && !more(arg->next->next->next->next->next, NULL) &&
              is(result, ":") && is(result->next, params->next->text) && is(result->next->next, "=>"))
            return make(c, PULSEC_TK_NOMINAL, "callback result", CALLBACK_RESULT, PULSEC_INVALID_ID, 0);
        }
        if (c->project->lint && is(params, "async")) {
          Token *list = params->next;
          if (is(list, "<"))
            list = type_delimiter(list->next, end, ">")->next;
          if ((is(list, "(") || list->kind == WORD) && (is(list->next, "=>") ||
              (is(list->next, ":") && more(type_delimiter(list->next, end, "=>"), end))))
            return callable(c, container(c, PROMISE, UNKNOWN), NULL, 0);
        }
        if (c->project->lint && is(n, "const") && params->kind == STRING &&
            (!more(params->next, end) || (is(params->next, "as") && is(params->next->next, "const") && !more(params->next->next->next, end))))
          return literal_type(&sub, params, NULL);
        if (c->project->lint && is(params, "(") && !more(params->child, NULL) && is(params->next, "=>") &&
            is(params->next->next->next, "!") && !more(params->next->next->next->next, end)) {
          Token *ref = params->next->next;
          for (Token *d = m->tokens; more(d, NULL); d = d->next) {
            if ((is(d, "let") || is(d, "const")) && is(d->next, ref->text) && is(d->next->next, ":")) {
              Token *start = d->next->next->next;
              Type value = annotation(&sub, start, type_delimiter(start, statement_end(d, NULL), "="));
              return callable(c, without_undefined(c->ir, value), NULL, 0);
            }
          }
        }
        if (c->project->lint && is(params, "(") && is(params->child, "(") &&
            is(params->child->next, "=>") && is(params->child->next->next, "Array") &&
            is(params->child->next->next->next, ".") && is(params->child->next->next->next->next, "isArray") &&
            !more(params->child->next->next->next->next->next, NULL) && is(params->next, "(")) {
          Type guard = callable(c, BOOLEAN, NULL, 0);
          if (guard)
            c->ir->array_guard[guard] = true;
          return guard;
        }
        if (c->project->lint && is(last(params, end), "[") && is(find(params, end, "?")->next, "[") &&
            is(find(params, end, ":")->next, "["))
          return container(c, 0, UNKNOWN);
        if (is(params, "<"))
          params = type_delimiter(params->next, end, ">")->next;
        if (c->project->lint && is(n, "const") && is(params, "(") && is(params->next, "=>") &&
            is(params->next->next, "{") && !more(params->next->next->next, end)) {
          Type factory = web_factory(&sub, params);
          if (factory)
            return factory;
        }
        if (c->project->lint && is(params, "(") && is(params->next, "=>") && is(params->next->next, "{") &&
            bare_returns(params->next->next->child))
          return callable(c, VOID, NULL, 0);
        /* The defining root checks the body. Resolve an explicit async
           signature here so its diagnostics keep their source location. */
        bool async_arrow = !c->project->lint && m != c->m && m->root && is(params, "async") &&
                           is(params->next, "(") && is(params->next->next, ":") &&
                           is(params->next->next->next, "Promise") && is(params->next->next->next->next, "<");
        if (async_arrow)
          params = params->next;
        if (is(params, "(") && is(params->next, ":")) {
          Token *arrow = type_delimiter(params->next->next, end, "=>");
          if (is(arrow, "=>"))
            return function(&sub, params, params->next->next, arrow, async_arrow, true);
        }
        if (!c->project->lint && is(n, "const") && is(init->next, "{") && is(init->next->next, "as") &&
            is(init->next->next->next, "const") && init->next->next->next->next == end)
          return const_fields(&sub, init->next);
        /* Never visit a dependency's executable body in the importing module. */
        if (c->project->lint && more(find(init, end, "=>"), end))
          return BAD;
        return expression(&sub, init->next, end);
      }
    }
    if (!alias && is(n, "function") && is(tail, "(")) {
      Token *ret = tail->next, *end = ret;
      if (!c->project->lint) {
        if (!is(ret, ":") || unique_declaration(m->tokens, "function", n->next, false) != n)
          return decline(c);
        end = signature_end(ret, NULL);
      } else
        while (more(end, NULL) && !is(end, ";") && !is(end, "{"))
          end = end->next;
      if (!is(ret, ":") && !async)
        return unmodeled(c);
      return function(&sub, tail, is(ret, ":") ? ret->next : NULL, end, async, true);
    }
  }
  return unmodeled(c);
}
/* Type IDs belong to the current IR. Never publish them in a shared Module.
   An entry with no result also breaks initializer cycles. */
typedef struct ValueEntry {
  Module *owner;
  const char *name;
  Type result;
  struct ValueEntry *next;
} ValueEntry;

static Type exported(Context *c, Module *m, Token *name, bool alias) {
  if (alias || c->project->lint || !m || m->syntax_error || !m->tokens)
    return lower_export(c, m, name, alias);
  ValueEntry **bucket = &c->ir->values[type_bucket(name->text)];
  for (ValueEntry *v = *bucket; v; v = v->next)
    if (v->owner == m && is(name, v->name))
      return v->result ? v->result : decline(c);
  if (c->depth >= 48)
    return decline(c);
  ValueEntry *entry = NEW(c->scratch, ValueEntry);
  *entry = (ValueEntry){m, name->text, BAD, *bucket};
  *bucket = entry;
  Context owner = {.project = c->project, .m = c->m, .origin = m, .scratch = c->scratch,
                   .ir = c->ir, .depth = c->depth + 1, .usage = c->usage};
  Symbol symbol = module_symbol(m, name);
  if (symbol.enumeration)
    return entry->result = c->ir->static_fields[enum_type(c, symbol.enumeration)];
  if (symbol.space && !m->declaration && !public_declaration(m, symbol.space))
    return decline(c);
  if (symbol.space && !m->declaration && is(symbol.type, "type"))
    return entry->result = namespace_value(&owner, symbol.space->next, true);
  Type value = lower_export(&owner, m, name, false);
  if (value && symbol.space && !m->declaration && (symbol.function || is(symbol.type, "class")))
    c->ir->static_fields[value] = namespace_value(&owner, symbol.space->next, true);
  return entry->result = value;
}

static bool direct_export(Module *, Token *);

/* Class and value declarations may share the type's public name. */
static bool type_only_export(Module *m, Token *name) {
  bool type = false;
  for (Token *t = m->tokens; more(t, NULL); t = t->next) {
    if (!is(t, "export"))
      continue;
    Token *kind = t->next;
    if (is(kind, "declare"))
      kind = kind->next;
    if (is(kind, "async") || is(kind, "abstract"))
      kind = kind->next;
    if (!is(kind->next, name->text))
      continue;
    if (!is(kind, "type") && !is(kind, "interface"))
      return false;
    type = true;
  }
  return type;
}
static void imports(Context *c, Token *keyword, Token *end) {
  Token *t = keyword->next;
  bool alias = is(t, "type");
  if (alias)
    t = t->next;
  if (!c->project->lint && is(t, "*") && is(t->next, "as")) {
    Token *name = t->next->next, *path = name->next->next;
    Module *target = namespace_module(c->origin, name, alias);
    if (c->depth != 1 || !is(name->next, "from") || path->kind != STRING || path->next != end ||
        !target || target == c->origin || !target->is_module || lookup(c, name->text, true)) {
      decline(c);
      return;
    }
    Binding *ns = bind(c, name, BAD, true, false);
    Binding *value = alias ? NULL : bind(c, name, BAD, false, false);
    if (ns) {
      ns->namespace_import = true;
      ns->type_only_value = alias;
      ns->module = target;
      if (value) {
        value->namespace_import = true;
        value->module = target;
        ns->variable = value;
      }
      track_usage(c, ns->variable, name, false);
    }
    return;
  }
  bool default_import = !alias && t->kind == WORD && !c->usage;
  if ((!default_import && !is(t, "{")) || !is(t->next, "from") || t->next->next->kind != STRING) {
    unmodeled(c);
    return;
  }
  Token *source = t->next->next;
  size_t size = strlen(source->text);
  if (size < 2 || more(source->next, end)) {
    unmodeled(c);
    return;
  }
  if (c->project->lint && !alias && (is(source, "'node:async_hooks'") || is(source, "\"node:async_hooks\"")) &&
      is(t->child, "AsyncLocalStorage") && !more(t->child->next, NULL)) {
    Type ctor = make(c, PULSEC_TK_NOMINAL, "AsyncLocalStorage constructor", LOCAL_STORAGE_CTOR, PULSEC_INVALID_ID, 0);
    bind(c, t->child, ctor, false, false);
    return;
  }
  Edge *e = c->m->edges;
  while (e && (e->reexport || strlen(e->spec) != size - 2 || strncmp(e->spec, source->text + 1, size - 2)))
    e = e->next;
  if (!e || !e->target) {
    unmodeled(c);
    return;
  }
  if (default_import) {
    Token *source_name = NEW(c->scratch, Token);
    *source_name = (Token){.kind = WORD, .text = "default"};
    Module *owner = c->project->lint ? e->target : check_source(c, e->target, &source_name, false);
    if (!owner) {
      if (!c->project->lint)
        decline(c);
    } else {
      bind(c, t, exported(c, owner, source_name, false), false, false);
      if (c->project->lint) {
        Type type = exported(c, owner, source_name, true);
        if (type)
          bind(c, t, type, true, false);
      }
    }
    return;
  }
  for (Token *n = t->child; more(n, NULL);) {
    if (!c->project->lint && alias && is(n, "type")) {
      decline(c);
      return;
    }
    bool type = alias || is(n, "type");
    if (is(n, "type"))
      n = n->next;
    Token *local = is(n->next, "as") ? n->next->next : n;
    Token *site = n;
    Module *source_module = c->project->lint ? star_source(e->target, n) : check_source(c, e->target, &n, type);
    if (!c->project->lint && !source_module) {
      decline(c);
      return;
    }
    if (!c->project->lint && !source_module->syntax_error && type_only_export(source_module, n)) {
      if (c->project->verbatim && !type)
        diagnostic(c, site, 1484, NULL, format(&c->m->arena,
            "'%s' is a type and must be imported using a type-only import when 'verbatimModuleSyntax' is enabled.", site->text));
      if (c->project->verbatim || c->project->isolated || is(type_declaration(source_module, n), "interface"))
        type = true;
    }
    if (!c->project->lint && !c->usage && !source_module->syntax_error) {
      Token *decl = type_declaration(source_module, n);
      if (decl && direct_export(source_module, n)) {
        Token *params = decl->next->next, *a = params->next, *b = a->next->next;
        if (is(decl, "enum")) {
          Type id = enum_type(c, decl);
          bind(c, local, id, true, false);
          if (!type)
            bind(c, local, c->ir->static_fields[id], false, false);
          n = local->next;
          if (is(n, ","))
            n = n->next;
          else if (more(n, NULL))
            decline(c);
          continue;
        }
        bool with_namespace = !type && is(decl, "type") && module_symbol(source_module, n).space;
        if (with_namespace) {
          bind(c, local, exported(c, source_module, n, false), false, false);
          type = true;
        }
        bool binary = !type && is(decl, "type") && is(params, "<") && a->kind == WORD &&
                      is(a->next, ",") && b->kind == WORD && is(b->next, ">") &&
                      is(b->next->next, "=") && !is(a, b->text);
        /* A merged class has one constructor declaration and additional
           instance members. Resolve both through the same type arguments.
           Ambient constructors still cannot be invoked through this path. */
        Symbol symbol = module_symbol(source_module, n);
        bool generic_class = is(decl, "class") && is(params, "<") &&
                             (!source_module->declaration || (merged_record(symbol) && !symbol.conflict &&
                              !symbol.space && !symbol.function && public_declaration(source_module, decl)));
        if (binary || generic_class || (type && is(decl, "interface") && is(params, "<"))) {
          /* The owner checks the body. Record the signature for use in
             open aliases without claiming a concrete instance type. */
          Type id = make(c, PULSEC_TK_NOMINAL, local->text, DECL_ONLY, UNBOUND, 0);
          Binding *open = bind(c, local, id, true, false);
          if (open) {
            open->module = source_module;
            open->binary_import = binary;
            open->type_name = decl->next;
            open->alias_end = binary ? statement_end(decl, NULL) : NULL;
            open->open_params = a;
            if (generic_class && !type) {
              Binding *ctor = bind(c, local, BAD, false, false);
              if (ctor) {
                ctor->type_name = decl->next;
                ctor->module = source_module;
                Token *space = module_symbol(source_module, n).space;
                if (space && !public_declaration(source_module, space))
                  decline(c);
                else if (space) {
                  Context owner = *c;
                  owner.origin = source_module;
                  owner.env = owner.scope = NULL;
                  ctor->type = namespace_value(&owner, space->next, true);
                }
              }
            }
          }
          n = local->next;
          if (is(n, ","))
            n = n->next;
          else if (more(n, NULL))
            decline(c);
          continue;
        }
        if (is(decl, "type") && (is(params, "=") || is(params, "<")) && type_only_export(source_module, n))
          type = true;
      }
    }
    /* A type-only function import is available to typeof, but is
       neither a type alias nor a callable value in this module. */
    bool namespace_only = !c->project->lint && type && local == n && source_module->declaration &&
                          !type_declaration(source_module, n) && module_symbol(source_module, n).space &&
                          direct_export(source_module, n);
    bool query_only = namespace_only;
    if (!c->project->lint && alias && !c->usage && !type_declaration(source_module, n) &&
        direct_export(source_module, n)) {
      for (Token *d = source_module->tokens; more(d, NULL); d = d->next) {
        if (is(d, "export") && is(d->next, "function") && is(d->next->next, n->text)) {
          query_only = true;
          break;
        }
      }
    }
    Type value = query_only ? make(c, PULSEC_TK_NOMINAL, local->text, DECL_ONLY, UNBOUND, 0)
                            : exported(c, source_module, n, type);
    Binding *imported = bind(c, local, value, type, false);
    if (imported && namespace_only)
      imported->module = source_module;
    if (imported && type && (c->project->verbatim || c->project->isolated))
      imported->type_only_value = !type_only_export(source_module, n);
    if (imported && c->usage && c->project->unused_locals) {
      if (c->ir->constructor[value] || c->ir->aliases[value] || lookup(c, local->text, !type))
        decline(c);
      track_usage(c, imported, local, false);
      imported->import_keyword = keyword;
      imported->read = local->text[0] == '_';
    }
    if (!c->project->lint && !type && c->ir->constructor[value] && !c->ir->b[value] && source_module) {
      for (Token *d = source_module->tokens; more(d, NULL); d = d->next)
        if ((is(d, "export") && is(d->next, "class") && is(d->next->next, n->text)) ||
            (is(d, "class") && d->next == n)) {
          if (imported && !c->ir->static_fields[value])
            imported->local_class = true;
          bind(c, local, returns(c->ir, value), true, false);
          break;
        }
    }
    if (imported && !type && c->project->lint && source_module && value == SYMBOL_TYPE) {
      imported->module = source_module;
      imported->declaration = n;
    } else if (imported && !type && c->project->lint && source_module) {
      for (Token *fn = source_module->tokens; more(fn, NULL); fn = fn->next) {
        if (!is(fn, "function") || !is(fn->next, n->text))
          continue;
        if (imported->declaration) {
          imported->declaration = NULL;
          break;
        }
        imported->module = source_module;
        imported->declaration = fn->next;
      }
    }
    if (c->project->lint && source_module && !source_module->syntax_error) {
      for (Token *decl = source_module->tokens; more(decl, NULL); decl = decl->next) {
        if (!is(decl, "export") || !is(decl->next, "type") || !is(decl->next->next, n->text))
          continue;
        Binding *alias = type ? lookup(c, local->text, true) : bind(c, local, BAD, true, false);
        if (alias) {
          alias->module = source_module;
          alias->declaration = decl->next->next;
        }
      }
    }
    n = local->next;
    if (is(n, ","))
      n = n->next;
  }
}
static void narrow(Context *c, Token *test, bool yes) {
  /* Only a common zero-argument predicate on both variants can split
     the receiver. Match declarations by identity, not by method name. */
  if (is(test->next, ".") && test->next->next->kind == WORD && is(test->next->next->next, "(") &&
      !more(test->next->next->next->child, NULL) && !more(test->next->next->next->next, NULL)) {
    Binding *input = lookup(c, test->text, false);
    IR *ir = c->ir;
    if (input && !input->mutable && ir->kinds[input->type] == PULSEC_TK_UNION && ir->receiver_target[input->type]) {
      Type a = ir->elements[ir->a[input->type]], b = ir->elements[ir->a[input->type] + 1];
      const char *key = test->next->next->text;
      Token *target = ir->receiver_target[property(ir, a, key)];
      if (target && target == ir->receiver_target[property(ir, b, key)] &&
          (target == ir->receiver_target[a] || target == ir->receiver_target[b])) {
        input->read = true;
        c->scope = c->env;
        bind(c, test, yes == (target == ir->receiver_target[a]) ? a : b, false, false);
        return;
      }
    }
  }
  /* Only split a closed two-member primitive union. A general predicate
     needs intersection and exclusion, not replacement of the argument. */
  if (is(test->next, "(") && !more(test->next->next, NULL)) {
    Binding *fn = lookup(c, test->text, false);
    Token *arg = test->next->child;
    Binding *input = lookup(c, arg->text, false);
    IR *ir = c->ir;
    if (yes && !c->project->lint && fn && !fn->mutable && !ir->overload[fn->type] &&
        !ir->generic[fn->type] && ir->literals[ir->narrowed[fn->type]] && input && input->type == STR &&
        arg->kind == WORD && !more(arg->next, NULL) && expression(c, test, NULL) == BOOLEAN) {
      c->scope = c->env;
      bind(c, arg, ir->narrowed[fn->type], false, false);
      return;
    }
    if (fn && ir->narrowed[fn->type] && !ir->overload[fn->type] && !fn->mutable && input &&
        !input->mutable && arg->kind == WORD && (!more(arg->next, NULL) || is(arg->next, ",")) && ir->kinds[input->type] == PULSEC_TK_UNION) {
      Type a = ir->elements[ir->a[input->type]], b = ir->elements[ir->a[input->type] + 1];
      Type target = ir->narrowed[fn->type];
      if (a >= BOOLEAN && a <= STR && b >= BOOLEAN && b <= STR && (target == a || target == b)) {
        if (yes && expression(c, test, NULL) != BOOLEAN)
          decline(c);
        c->scope = c->env;
        bind(c, arg, yes ? target : target == a ? b : a, false, false);
        return;
      }
    }
  }
  Token *name = test->next, *op = name->next, *literal = op->next;
  Binding *b = lookup(c, name->text, false);
  Token *join = op->next, *subject = join->next->next, *kind = subject->next->next;
  if (is(name, "===") && is(op, "null") && is(join, "||") && is(join->next, "typeof") &&
      is(subject, test->text) && is(subject->next, "!==") &&
      (is(kind, "\"object\"") || is(kind, "'object'")) && !more(kind->next, NULL)) {
    Binding *base = lookup(c, test->text, false);
    if (base && base->type == UNKNOWN) {
      base->read = true;
      if (!yes) {
        c->scope = c->env;
        bind(c, test, OBJECT, false, false);
      }
      return;
    }
  }
  if (b && is(test, "!") && is(op, "?.") && is(literal, "groups") && !more(literal->next, NULL) &&
      c->ir->kinds[b->type] == PULSEC_TK_NOMINAL && c->ir->a[b->type] == MATCH) {
    b->read = true;
    if (!yes) {
      c->scope = c->env;
      bind(c, name, make(c, PULSEC_TK_NOMINAL, "RegExpExecArray", MATCH, OBJECT, 0), false, false);
    }
    return;
  }
  if (!b || !is(test, "typeof") || (!is(op, "===") && !is(op, "!==")) || literal->kind != STRING ||
      more(literal->next, NULL)) {
    if (yes && !expression(c, test, NULL))
      decline(c);
    Token *and = find(test, NULL, "&&");
    Token *guard = and->next;
    if (yes && is(and, "&&") && !more(find(test, and, "||"), and) &&
        is(guard, "typeof") && is(guard->next->next, "===") &&
        (is(guard->next->next->next, "\"function\"") || is(guard->next->next->next, "'function'")) &&
        !more(guard->next->next->next->next, NULL)) {
      Binding *field = lookup(c, guard->next->text, false);
      if (field && tagged(c->ir, field->type, FIELD_PARAM)) {
        c->scope = c->env;
        bind(c, guard->next, make(c, PULSEC_TK_NOMINAL, "function", GUARDED_CALL, PULSEC_INVALID_ID, 0), false, false);
      }
    }
    /* A disjunction or conditional can enter the branch without the tag. */
    if (yes && is(test->next, ".") && test->next->next->next == and && is(and, "&&") &&
        !more(find(guard, NULL, "||"), NULL) && !more(find(guard, NULL, "?"), NULL))
      refine(c, test, and, true);
    else
      refine(c, test, NULL, yes);
    return;
  }
  b->read = true;
  IR *ir = c->ir;
  uint64_t guard = 0, out = 0;
  Type primitive = BAD;
  size_t n = strlen(literal->text);
  for (Type i = BOOLEAN; i <= STR; i++)
    if (n == strlen(ir->names[i]) + 2 && !strncmp(literal->text + 1, ir->names[i], n - 2)) {
      guard = ir->masks[i];
      primitive = i;
    }
  if (b->type == UNKNOWN && !b->mutable && primitive) {
    /* The complement of a primitive is still open. Keep unknown there. */
    if (yes == is(op, "===")) {
      c->scope = c->env;
      bind(c, name, primitive, false, false);
    }
    return;
  }
  if (ir->kinds[b->type] != PULSEC_TK_UNION) {
    if (b->type < BOOLEAN || b->type > STR)
      unmodeled(c);
    return;
  }
  Type a = ir->elements[ir->a[b->type]], d = ir->elements[ir->a[b->type] + 1];
  if (primitive == STR && !b->mutable &&
      ((a == STR && tagged(ir, d, ERROR_INSTANCE)) || (d == STR && tagged(ir, a, ERROR_INSTANCE)))) {
    c->scope = c->env;
    bind(c, name, yes == is(op, "===") ? STR : a == STR ? d : a, false, false);
    return;
  }
  Type x = ir->strings[a] ? STR : a, y = ir->strings[d] ? STR : d;
  if (x > STR || y > STR || x < BOOLEAN || y < BOOLEAN || x == y) {
    unmodeled(c);
    return;
  }
  uint64_t input = ir->masks[x] | ir->masks[y];
  if (!guard || !pulsec_check_join_batch(&input, 1, &guard, 1, &out, 1, 1, yes == is(op, "==="), yes != is(op, "===")) || !out) {
    unmodeled(c);
    return;
  }
  Binding *narrowed = NEW(c->scratch, Binding);
  *narrowed = (Binding){.name = name->text, .type = out == ir->masks[x] ? a : d, .next = c->env};
  c->env = narrowed;
}
static void nested_call(Context *c, Token *t, Token *end, Type initial, bool executor);
static void nested(Context *c, Token *t, Token *end) {
  nested_call(c, t, end, BAD, false);
}
static void nested_call(Context *c, Token *t, Token *end, Type initial, bool executor) {
  if (c->depth > 80 || ++c->ir->visits > c->ir->visit_limit) {
    decline(c);
    return;
  }
  Context local = *c;
  local.depth++;
  local.inferred = NULL;
  local.callback = BAD;
  local.stream_object = NULL;
  local.method_object = NULL;
  local.callee = local.call_args = NULL;
  local.call_context = BAD;
  local.failed_return = NULL;
  bool return_type = false, generator = false, recursive_async = false;
  Token *generic = NULL, *recursive = NULL, *start = t, *dot = NULL;
  Token *list = generic_arrow(t, end);
  if (list) {
    Type constraint = PARAM;
    if (is(t->next->next, "extends")) {
      Token *bound = t->next->next->next, *stop = type_delimiter(bound, end, ">");
      constraint = annotation(c, bound, type_delimiter(bound, stop, "="));
      if (!constraint)
        constraint = make(c, PULSEC_TK_NOMINAL, "constraint", OPAQUE, PULSEC_INVALID_ID, 0);
    }
    bind(&local, t->next, constraint, true, false);
    start = list;
    Token *arrow = type_delimiter(list->next, end, "=>");
    if (is(arrow, "=>") && arrow->next->kind == WORD && is(arrow->next->next, "(") &&
        arrow->next->next->next == end) {
      Type args[32];
      unsigned count = 0, optional = 0;
      if (!parameters(&local, list, args, &count, &optional))
        decline(c);
    }
  }
  /* A function expression passed to the returned call closes over the
     generic arrow's parameters. Do not borrow any caller bindings. */
  if (is(t, "<") && !list) {
    Token *close = type_delimiter(t->next, end, ">"), *outer = close->next;
    Token *call = outer->next->next->next;
    if (is(close, ">") && is(outer, "(") && is(outer->next, "=>") && outer->next->next->kind == WORD &&
        is(call, "(") && is(call->child, "function") && (!more(call->next, end) || is(call->next, "as"))) {
      local.scope = local.env;
      for (Token *param = t->next; more(param, close);) {
        Token *comma = type_delimiter(param, close, ",");
        Type slot = make(c, PULSEC_TK_NOMINAL, "type parameter", OPAQUE, PULSEC_INVALID_ID, 0);
        bind(&local, param, slot, true, false);
        param = comma == close ? close : comma->next;
      }
      Type args[32];
      unsigned count = 0, optional = 0;
      if (!parameters(&local, outer, args, &count, &optional))
        decline(c);
    }
  }
  Token *stream_args = NULL;
  Type controller = BAD;
  Token *params = NULL, *before_arrow = NULL, *promise_args = NULL;
  Token *prev2 = NULL, *prev3 = NULL;
  for (Token *prev = NULL; more(t, end); prev3 = prev2, prev2 = prev, prev = t, t = t->next) {
    /* 束縛されない仮引数は外側の名前に解決されるので、以後の識別子は判定しない。 */
    if (is(t, "=>") && !(prev && is(prev, "(") && !more(prev->child, NULL)) &&
        (!is(t->next, "{") || (prev && prev->kind == WORD && !params)))
      local.opaque_names = true;
    /* await-thenableとno-misused-promisesの判定。ここで判定できなかった候補は、
       check_moduleの最後でモジュール全体をunsupportedにする。 */
    const Project *p = local.project;
    bool await_site = p->await_thenable && is(t, "await");
    bool spread_site = p->misused_promises && is(t, "...") && local.in_object;
    bool logical = (p->misused_promises || p->unnecessary_condition) && (is(t, "&&") || is(t, "||"));
    bool nullish_op = p->unnecessary_condition && (is(t, "?" "?") || is(t, "?."));
    bool ternary = (p->misused_promises || p->unnecessary_condition) && is(t, "?");
    bool negation = p->misused_promises && is(t, "!");
    bool statement = (p->misused_promises || p->unnecessary_condition) && (is(t, "if") || is(t, "while") || is(t, "for"));
    if (p->misused_promises && (is(t, "=>") || is(t, "function") || is(t, "async") || is(t, "=") ||
                                is(t, "?" "?=") || is(t, "||=") || is(t, "&&=")))
      decline(&local);
    if (!t->judged && !(prev && (is(prev, ".") || is(prev, "?."))) &&
        (await_site || spread_site || logical || nullish_op || ternary || negation || statement)) {
      Token *from = NULL, *to = NULL;
      /* operandは単項演算子の直後の1個。それ以外は[from, to)の条件式。 */
      bool operand = false, known = false;
      if (await_site) {
        if (is(prev, "for") || (is(t->next, "using") && t->next->next->kind == WORD))
          known = true;
        else
          from = t->next, operand = true;
      } else if (spread_site) {
        from = t->next, operand = true;
      } else if (negation) {
        bool postfix = prev && prev->line == t->line &&
            ((prev->kind == WORD && !is(prev, "return") && !is(prev, "typeof") && !is(prev, "void") &&
              !is(prev, "await") && !is(prev, "case") && !is(prev, "else") && !is(prev, "throw") &&
              !is(prev, "delete") && !is(prev, "in") && !is(prev, "of") && !is(prev, "yield") &&
              !is(prev, "new") && !is(prev, "do")) ||
             ((is(prev, "(") || is(prev, "[")) && !is(prev2, "if") && !is(prev2, "while") && !is(prev2, "for")));
        if (postfix)
          known = true;
        else if (is(t->next, "(")) {
          Token *after = t->next->next;
          if (!more(after, NULL) ||
              (after->kind == SYMBOL && !is(after, ".") && !is(after, "?.") && !is(after, "[") &&
               !is(after, "(") && !is(after, "<") && !is(after, "!")))
            from = t->next->child;
        } else
          from = t->next, operand = true;
      } else if (statement) {
        Token *group = t->next;
        if (is(group, "(")) {
          from = group->child;
          if (is(t, "for")) {
            Token *first = find(from, NULL, ";");
            if (is(first, ";")) {
              from = first->next;
              to = find(from, NULL, ";");
              known = from == to;
            } else
              known = true, from = NULL;
          }
          /* while (true) / for (; true; ) は定数ループとして許容。 */
          if (from && (is(t, "while") || is(t, "for")) && is(from, "true") &&
              (to ? from->next == to : !more(from->next, NULL))) {
            known = true;
            from = NULL;
          }
        }
      } else if (ternary && (!more(t->next, NULL) || is(t->next, ":") || is(t->next, ",") || is(t->next, ")") ||
                             is(t->next, ";") || is(t->next, "="))) {
        known = true;
      } else if (prev) {
        bool call = is(prev, "(") && prev2 && prev2->kind == WORD;
        Token *head = call ? prev2 : prev, *boundary = call ? prev3 : prev2;
        if (!nullish_op && boundary &&
            (is(boundary, "!") || is(boundary, "===") || is(boundary, "!==") || is(boundary, "==") ||
             is(boundary, "!=") || is(boundary, "<=") || is(boundary, ">=") || is(boundary, "instanceof")))
          known = !p->unnecessary_condition;
        else if (!boundary || is(boundary, "=") || is(boundary, "return") || is(boundary, ";") ||
                 is(boundary, ",") || is(boundary, "=>") || is(boundary, "?") || is(boundary, ":") ||
                 (!p->unnecessary_condition && logical && (is(boundary, "&&") || is(boundary, "||"))))
          from = head, to = t;
      }
      if (from) {
        known = true;
        for (Token *x = from; known && (operand ? x == from : more(x, to));) {
          Token *stop = x;
          bool compared = false;
          if (operand)
            stop = x->next;
          else
            while (more(stop, to) && !is(stop, "&&") && !is(stop, "||")) {
              if (is(stop, "===") || is(stop, "!==") || is(stop, "==") || is(stop, "!=") ||
                  is(stop, "<=") || is(stop, ">=") || is(stop, "instanceof"))
                compared = true;
              if (is(stop, "?") || is(stop, "??") || is(stop, "=") || is(stop, ",")) {
                known = false;
                break;
              }
              stop = stop->next;
            }
          if (!known)
            break;
          /* 比較の結果はboolean。条件式の`!`はその`!`で判定するが、`await !expr`はスキップしない。 */
          if (!compared && (!is(x, "!") || await_site)) {
            /* 後ろで宣言される同名の束縛はまだ環境にないので、外側の名前に解決されてしまう。 */
            bool hoisted = false;
            for (const Context *scope = &local; x->kind == WORD && scope && !hoisted; scope = scope->parent)
              for (Token *later = scope->block; more(later, NULL) && !hoisted; later = later->next)
                if ((is(later, "const") || is(later, "let") || is(later, "var") || is(later, "class") ||
                     is(later, "function")) && later->start > x->start &&
                    (is(later->next, x->text) || (later->next->child && mentions(later->next->child, NULL, x))))
                  hoisted = true;
            bool narrowable = false;
            unsigned mask = 0;
            unsigned tmask = 0;
            Token *tail = x->next;
            bool literal = x->kind == NUMBER || x->kind == STRING ||
                x->kind == TEMPLATE || is(x, "true") || is(x, "false") || is(x, "null") ||
                (is(x, "undefined") && !lookup(&local, "undefined", false));
            if (literal) {
              mask = is(x, "null") || is(x, "undefined") ? ARM_NULLISH : ARM_PRIMITIVE;
              if (is(x, "null") || is(x, "undefined"))
                tmask = TRUTH_NULLISH;
              else if (is(x, "true"))
                tmask = TRUTH_TRUTHY;
              else if (is(x, "false"))
                tmask = TRUTH_FALSY;
              else
                tmask = TRUTH_UNSURE;
            } else if (is(x, "{") && !more(x->child, NULL)) {
              mask = ARM_PLAIN;
              tmask = TRUTH_TRUTHY;
            } else if (x->kind == WORD && !local.opaque_names && !hoisted && !is(x, "this") && !is(x, "super") &&
                     !is(x, "new") && !is(x, "async") && !is(x, "function") && !is(x, "class") &&
                     !is(x, "await") && !is(x, "yield")) {
              narrowable = !is(tail, "(");
              if (!narrowable)
                tail = tail->next;
              Type work[16];
              unsigned wn = 0;
              work[wn++] = expression(&local, x, tail);
              while (wn) {
                Type arm = work[--wn];
                IR *ir = local.ir;
                if (!arm) {
                  mask |= ARM_UNSURE;
                  tmask |= TRUTH_UNSURE;
                } else if (ir->kinds[arm] == PULSEC_TK_UNION && wn + ir->b[arm] <= 16) {
                  for (unsigned i = 0; i < ir->b[arm]; i++)
                    work[wn++] = ir->elements[ir->a[arm] + i];
                } else if (is_nullish_type(arm)) {
                  mask |= ARM_NULLISH;
                  tmask |= TRUTH_NULLISH;
                } else if (arm == VOID) {
                  mask |= ARM_PRIMITIVE;
                  tmask |= TRUTH_UNSURE;
                } else if (arm == OBJECT) {
                  mask |= ARM_PLAIN;
                  tmask |= TRUTH_TRUTHY;
                } else if (arm == TRUE_TYPE) {
                  mask |= ARM_PRIMITIVE;
                  tmask |= TRUTH_TRUTHY;
                } else if (arm == FALSE_TYPE) {
                  mask |= ARM_PRIMITIVE;
                  tmask |= TRUTH_FALSY;
                } else if (arm == BOOLEAN || arm == STR || arm == NUMBER_TYPE || arm == BIGINT) {
                  mask |= ARM_PRIMITIVE;
                  tmask |= TRUTH_FALSY | TRUTH_TRUTHY;
                } else if (ir->kinds[arm] == PULSEC_TK_PRIM || ir->kinds[arm] == PULSEC_TK_LITERAL) {
                  mask |= ARM_PRIMITIVE;
                  tmask |= TRUTH_UNSURE;
                } else {
                  unsigned flags = promise_flags(ir, arm, 0);
                  if (flags & INCOMPLETE) {
                    mask |= ARM_UNSURE;
                    tmask |= TRUTH_UNSURE;
                  } else if (flags & THENABLE) {
                    mask |= ir->kinds[arm] == PULSEC_TK_UNION ? ARM_UNSURE : ARM_THENABLE;
                    tmask |= ir->kinds[arm] == PULSEC_TK_UNION ? TRUTH_UNSURE : TRUTH_TRUTHY;
                  } else if ((ir->kinds[arm] == PULSEC_TK_RECORD && !property(ir, arm, "then")) ||
                           ir->kinds[arm] == PULSEC_TK_ARRAY || ir->kinds[arm] == PULSEC_TK_TUPLE ||
                           ir->kinds[arm] == PULSEC_TK_FUNCTION) {
                    mask |= ARM_PLAIN;
                    if (ir->kinds[arm] == PULSEC_TK_RECORD && ir->b[arm] == 0)
                      tmask |= TRUTH_FALSY | TRUTH_TRUTHY;
                    else if (ir->kinds[arm] == PULSEC_TK_RECORD) {
                      bool prim_like = false, has_required = false;
                      for (unsigned k = ir->a[arm]; k < ir->a[arm] + ir->b[arm]; k++) {
                        Type pt = ir->props[k];
                        if (!(ir->prop_flags[k] & PULSEC_FLAG_OPTIONAL))
                          has_required = true;
                        if (ir->keys[k] == PULSEC_KEY_INDEX_STRING ||
                            (ir->key_names[k] && (eq(ir->key_names[k], "length") || eq(ir->key_names[k], "constructor") ||
                                                  eq(ir->key_names[k], "toString") || eq(ir->key_names[k], "valueOf") ||
                                                  eq(ir->key_names[k], "toLocaleString"))) ||
                            (pt && ir->kinds[pt] == PULSEC_TK_FUNCTION)) {
                          prim_like = true;
                          break;
                        }
                      }
                      tmask |= (prim_like || !has_required) ? TRUTH_UNSURE : TRUTH_TRUTHY;
                    } else
                      tmask |= TRUTH_TRUTHY;
                  } else {
                    mask |= ARM_UNSURE;
                    tmask |= TRUTH_UNSURE;
                  }
                }
              }
            } else {
              mask = ARM_UNSURE;
              tmask = TRUTH_UNSURE;
            }
            /* 項が1個の式でなければ(改行を挟むメンバー参照・呼び出し・タグ付きテンプレート等が続けば)判定しない。 */
            if (spread_site
                    ? !(!more(tail, NULL) || is(tail, ","))
                    : operand
                    ? !(!more(tail, NULL) || is(tail, "as") || is(tail, "satisfies") ||
                        is(tail, "instanceof") || is(tail, "in") ||
                        (tail->kind == SYMBOL && !is(tail, ".") && !is(tail, "?.") && !is(tail, "[") &&
                         !is(tail, "(") && !is(tail, "<") && !is(tail, "!")) ||
                        (tail->line > x->line && tail->kind != TEMPLATE &&
                         !is(tail, ".") && !is(tail, "?.") && !is(tail, "[") &&
                         !is(tail, "(") && !is(tail, "<") && !is(tail, "!")))
                    : tail != stop && !(is(tail, ";") && !more(tail->next, to))) {
              mask = ARM_UNSURE;
              tmask = TRUTH_UNSURE;
            }
            bool check_mp = !nullish_op && (await_site || (p->misused_promises && (spread_site || logical || ternary || negation || statement)));
            bool check_uc = p->unnecessary_condition && (nullish_op || logical || ternary || statement);
            if (check_mp) {
              unsigned verdict = await_site ? await_verdict(mask, narrowable)
                                            : condition_verdict(mask, narrowable, p->loose_null);
              /* 識別子を指摘する根拠は型注釈に限る。 */
              if (verdict == SITE_REPORT && narrowable) {
                Binding *named = lookup(&local, x->text, false);
                if (!named || !named->annotated)
                  verdict = SITE_DECLINE;
              }
              if (verdict == SITE_DECLINE)
                known = false;
              else if (verdict == SITE_REPORT) {
                if (await_site)
                  diagnostic(&local, t, 0, "await-thenable",
                             "Unexpected `await` of a non-Promise (non-\"Thenable\") value.");
                else if (spread_site)
                  diagnostic(&local, x, 0, "no-misused-promises",
                             "Expected a non-Promise value to be spread in an object.");
                else
                  diagnostic(&local, x, 0, "no-misused-promises",
                             "Expected non-Promise value in a boolean conditional.");
              }
            }
            if (check_uc) {
              /* 論理演算子を含む複合条件式(if (a && b))は左辺/右辺の二重判定を避けてdecline。 */
              if (statement && more(stop, to)) {
                known = false;
              } else {
                unsigned uverdict = unnecessary_condition_verdict(tmask, nullish_op, narrowable, p->loose_null);
                if (uverdict == SITE_REPORT && narrowable) {
                  Binding *named = lookup(&local, x->text, false);
                  if (!named || !named->annotated)
                    uverdict = SITE_DECLINE;
                }
                /* ?. で純粋な always-nullish は TS では報告しないため clean とする。 */
                if (is(t, "?.") && tmask == TRUTH_NULLISH)
                  uverdict = SITE_CLEAN;
                if (uverdict == SITE_DECLINE)
                  known = false;
                else if (uverdict == SITE_REPORT)
                  diagnostic(&local, is(t, "?.") ? t : x, 0, "no-unnecessary-condition",
                             is(t, "?.") ? "Unnecessary optional chain on a non-nullish value."
                                         : "Unnecessary conditional.");
              }
            }
          } else if (p->unnecessary_condition && (compared || is(x, "!"))) {
            known = false;
          }
          if (operand)
            break;
          x = more(stop, to) ? stop->next : stop;
        }
      }
      if (known)
        t->judged = true;
    }
    if (is(t, "function") && t->next->kind == WORD && is(t->next->next, "(")) {
      recursive = t->next;
      recursive_async = is(prev, "async");
    }
    if (!list && is(t, "<") && is(t->next->next, "extends"))
      generic = t->next;
    if (is(t, ".") || is(t, "?."))
      dot = t;
    if (is(t, "=>")) {
      before_arrow = prev;
      Token *next = is(t->next, "async") ? t->next->next : t->next;
      if (params && params != start && c->callee && c->call_args && is(next, "(") &&
          is(next->next, "=>") && is(next->next->next, "{")) {
        Token *arg = start;
        while (more(arg, end) && arg != params) {
          Token *comma = find(arg, end, ",");
          if (!more(comma, end))
            break;
          arg = comma->next;
        }
        if (arg == params) {
          Context outer = local;
          Type args[32];
          unsigned count = 0, optional = 0;
          if (!parameters(&outer, params, args, &count, &optional))
            decline(c);
          bind_contextual(&outer, params, argument_context(c, c->callee, c->call_args, params, c->call_context));
          nested(&outer, t->next, next->next->next->next);
          t = next->next->next;
          params = NULL;
          continue;
        }
      }
      if (params && params == start && ((is(next, "(") && is(next->next, "=>")) || is(next, "function"))) {
        Type args[32];
        unsigned count = 0, optional = 0;
        if (!parameters(&local, params, args, &count, &optional))
          decline(c);
        bind_contextual(&local, params, c->callback);
        local.callback = is(params->next, ":") ? annotation(c, params->next->next, t) : returns(c->ir, c->callback);
        nested(&local, t->next, end);
        return;
      }
    }
    if (is(prev, "new") && (is(t, "ReadableStream") || is(t, "TransformStream")) &&
        !c->project->no_dom && !lookup(c, t->text, false) && !type_owner(c->origin, t) && !lexical_declaration(c, t)) {
      stream_args = t->next;
      if (is(stream_args, "<"))
        stream_args = type_delimiter(stream_args->next, end, ">")->next;
      controller = is(t, "ReadableStream") ? READ_CONTROLLER : TRANSFORM_CONTROLLER;
    }
    if (is(t, "Promise") && is(prev, "new") && !lookup(c, "Promise", false) && !lexical_declaration(c, t)) {
      promise_args = t->next;
      if (is(promise_args, "<"))
        promise_args = type_delimiter(promise_args->next, end, ">")->next;
    }
    if (is(t, "*") && (is(prev, "function") || is(prev, "async") || is(t->next, "[")))
      generator = true;
    if (is(t, "(") && (!return_type || (is(t->next, ":") && prev && (prev->kind == WORD || is(prev, ">"))))) {
      params = t;
      return_type = false;
    }
    if (is(prev, "(") && is(t, ":"))
      return_type = true;
    if (is(t, ";") || is(t, "=") || is(t, ","))
      return_type = false;
    if (return_type && is(t, "<")) {
      Token *close = type_delimiter(t->next, end, ">");
      if (is(close, ">")) {
        t = close;
        continue;
      }
    }
    if (return_type && is(t, "{") && (is(prev, ":") || is(prev, "|") || is(prev, "&") || is(prev, "?") || is(prev, "is")))
      continue;
    if (is(t, "{") && (is(prev, "=>") || is(prev, "(") || is(prev, "static") || return_type)) {
      return_type = false;
      Context body = local;
      body.generator = generator;
      generator = false;
      if (params && generic) {
        Token *bound = generic->next->next, *close = type_delimiter(bound, end, ">");
        if (is(close, ">") && close->next == params)
          bind(&body, generic, annotation(c, bound, close), true, false);
        generic = NULL;
      }
      if (recursive && recursive->next == params) {
        bind(&body, recursive, lint_signature(c, params, recursive_async), false, false);
        recursive = NULL;
      }
      if (params) {
        Type args[32];
        unsigned count = 0, optional = 0;
        if (!parameters(&body, params, args, &count, &optional))
          decline(c);
      }
      if (params && c->method_object) {
        for (Token *field = c->method_object->child; more(field, NULL); field = find(field, NULL, ",")->next) {
          Token *key = is(field, "async") ? field->next : field;
          if (key->next == params && (key->kind == WORD || key->kind == STRING)) {
            body.self = c->callback;
            Context hint = *c;
            hint.contextual_member = key;
            bind_contextual(&body, params, projected_member(&hint, body.self, key, 0));
            break;
          }
        }
      }
      if (params && c->stream_object)
        stream_parameter(&body, c->stream_object, c->controller, params);
      body.result = BAD;
      if (params && is(params->next, ":") && is(prev, "=>"))
        body.result = annotation(&body, params->next->next, prev);
      Token *first = is(start, "async") ? start->next : start;
      if (is(first, "function")) {
        first = first->next->kind == WORD ? first->next->next : first->next;
        if (is(first, "<"))
          first = type_delimiter(first->next, t, ">")->next;
        if (params == first && is(params->next, ":") && signature_end(params->next, end) == t)
          body.result = annotation(&body, params->next->next, t);
      }
      if (params && params == first) {
        bind_contextual(&body, params, c->callback);
        if (is(params->next, "=>") && is(params->child, "..."))
          body.result = factory_handler(c, c->ir->projections[c->callback]);
      }
      if (params && c->callee && (params == start || is(prev, "=>"))) {
        for (Token *arg = start; more(arg, end); arg = find(arg, end, ",")->next) {
          if (arg == params && (arg != first || !c->callback)) {
            Type cb = argument_context(c, c->callee, c->call_args, params, c->call_context);
            bind_contextual(&body, params, cb);
            break;
          }
        }
      }
      if (params && is(prev, "=>") && is(start->next, ".")) {
        Token *eq = start->next;
        Context hint = *c;
        while (is(eq, ".") && eq->next->kind == WORD) {
          hint.contextual_member = eq->next;
          eq = eq->next->next;
        }
        if ((is(eq, "=") || is(eq, "?" "?=")) && eq->next == params)
          bind_contextual(&body, params, expression(&hint, start, eq));
      }
      if (!params && executor && is(prev, "=>") && before_arrow && before_arrow->kind == WORD) {
        bind(&body, before_arrow, callable(c, VOID, NULL, 0), false, false);
        executor = false;
      }
      if (params && (initial || executor)) {
        Token *first = params->child;
        if (first->kind == WORD && !is(first->next, ":"))
          bind(&body, first, executor ? callable(c, VOID, NULL, 0) : initial, false, false);
        if (executor && is(first->next, ",") && first->next->next->kind == WORD)
          bind(&body, first->next->next, callable(c, VOID, NULL, 0), false, false);
        executor = false;
        if (is(prev, "=>") || recursive || is(start, "function"))
          initial = BAD;
      }
      body.in_object = false;
      body.function_body = t->child;
      statements(&body, t->child, NULL);
      params = NULL;
    } else if (is(t, "(") && (is(t->next, "=>") || (is(t->next, ":") && !is(prev, "?")) || is(t->next, "{"))) {
      /* A type literal after a callback arrow in a parameter annotation
         is not a block. Only initializers can contain executable code. */
      for (Token *p = t->child; more(p, NULL);) {
        Token *comma = type_delimiter(p, NULL, ",");
        Token *eq = type_delimiter(p, comma, "=");
        if (more(eq, comma))
          nested(&local, eq->next, comma);
        if (is(t->next, ":") && !more(eq, comma) && !is(p->next, ":") && !is(p->next, "?"))
          nested(&local, p, comma);
        else if (is(p, "{") || is(p, "["))
          nested(&local, p->child, NULL);
        p = comma->next;
      }
    } else if (is(t, "{") && is(prev, ",") && c->callee && c->call_args && c->call_context) {
      Context method = local;
      method.in_object = true;
      method.callback = argument_context(c, c->callee, c->call_args, t, c->call_context);
      method.method_object = method.callback ? t : NULL;
      if (p->misused_promises && more(t->child, NULL) && !is(t->child, "..."))
        decline(&local);
      nested(&method, t->child, NULL);
    } else if (c->callback && ((t == start && is(t, "{") && t->next == end) ||
               (t == start->next && contextual_wrapper(c, start, end)))) {
      Context method = local;
      method.in_object = true;
      method.method_object = t == start ? t : t->child;
      method.callback = c->callback;
      if (p->misused_promises && more(method.method_object->child, NULL) && !is(method.method_object->child, "..."))
        decline(&local);
      nested(&method, method.method_object->child, NULL);
    } else if (t == stream_args && is(t, "(") && is(t->child, "{") &&
               (!more(t->child->next, NULL) || is(t->child->next, ","))) {
      if (p->misused_promises)
        decline(&local);
      Context source = local;
      source.stream_object = t->child;
      source.controller = controller;
      nested(&source, t->child->child, NULL);
      nested(&local, t->child->next, NULL);
    } else if (is(t, "(") && t == promise_args) {
      if (p->misused_promises && more(t->child, NULL))
        decline(&local);
      nested_call(&local, t->child, NULL, BAD, true);
    } else if (is(t, "(") && is(prev, "push") && dot && dot->next == prev) {
      if (p->misused_promises && more(t->child, NULL))
        decline(&local);
      Type list = expression(c, start, dot);
      Type item = c->ir->kinds[list] == PULSEC_TK_ARRAY ? c->ir->a[list] : BAD;
      nested_call(&local, t->child, NULL, callback_input(c, item, 0), false);
    } else if (is(t, "(") && is(prev, "reduce")) {
      if (p->misused_promises && more(t->child, NULL))
        decline(&local);
      Token *comma = find(t->child, NULL, ",");
      Type init = is(comma, ",") ? expression(c, comma->next, NULL) : BAD;
      nested_call(&local, t->child, NULL, array_type(c->ir, init) ? init : BAD, false);
    } else if (t->child) {
      Context child = local;
      child.in_object = is(t, "{");
      if (p->misused_promises && is(t, "{") && more(t->child, NULL)) {
        for (Token *prop = t->child; more(prop, NULL); prop = find(prop, NULL, ",")->next)
          if (!is(prop, "..."))
            decline(&local);
      }
      if (p->misused_promises && is(t, "(") && more(t->child, NULL) && prev && prev->kind == WORD &&
          !is(prev, "if") && !is(prev, "while") && !is(prev, "for") && !is(prev, "switch") && !is(prev, "catch")) {
        /* 直接呼び出しの1引数で期待型・実引数型がともに単一関数型（オーバーロードなし）ならPAL証明済み判定を適用。 */
        bool handled_call = false;
        bool is_member_call = dot && dot->next == prev;
        Token *arg = t->child;
        if (!is_member_call && arg->kind == WORD && !more(arg->next, NULL) && !local.opaque_names) {
          Binding *cb_bind = lookup(&local, prev->text, false);
          Binding *arg_bind = lookup(&local, arg->text, false);
          bool overloaded = (cb_bind && cb_bind->overloaded) || (arg_bind && arg_bind->overloaded);
          if (cb_bind && !overloaded)
            for (Binding *other = cb_bind->next; other; other = other->next)
              if (eq(other->name, prev->text)) {
                overloaded = true;
                break;
              }
          if (arg_bind && !overloaded)
            for (Binding *other = arg_bind->next; other; other = other->next)
              if (eq(other->name, arg->text)) {
                overloaded = true;
                break;
              }
          if (cb_bind && !overloaded && cb_bind->type && local.ir->kinds[cb_bind->type] == PULSEC_TK_FUNCTION &&
              local.ir->b[cb_bind->type] >= 1 && arg_bind && arg_bind->type) {
            Type param0 = local.ir->elements[local.ir->a[cb_bind->type]];
            if (local.ir->kinds[arg_bind->type] == PULSEC_TK_FUNCTION &&
                local.ir->kinds[param0] == PULSEC_TK_FUNCTION) {
              Type expected_ret = returns(local.ir, param0);
              if (expected_ret && expected_ret != ANY && expected_ret != UNKNOWN) {
                Type ret = returns(local.ir, arg_bind->type);
                unsigned rmask = 0;
                if (ret == VOID || local.ir->kinds[ret] == PULSEC_TK_PRIM || local.ir->kinds[ret] == PULSEC_TK_LITERAL)
                  rmask = ARM_PRIMITIVE;
                else if (is_nullish_type(ret))
                  rmask = ARM_NULLISH;
                else if (ret) {
                  unsigned fl = promise_flags(local.ir, ret, 0);
                  if (fl & INCOMPLETE)
                    rmask = ARM_UNSURE;
                  else if (fl & THENABLE)
                    rmask = local.ir->kinds[ret] == PULSEC_TK_UNION ? ARM_UNSURE : ARM_THENABLE;
                  else
                    rmask = ARM_PLAIN;
                }
                unsigned v = void_return_verdict(expected_ret == VOID, rmask);
                if (v == SITE_REPORT) {
                  diagnostic(&local, arg, 0, "no-misused-promises",
                             "Promise-returning function provided to argument where a void return was expected.");
                  handled_call = true;
                } else if (v == SITE_CLEAN) {
                  handled_call = true;
                }
              }
            } else if (local.ir->kinds[arg_bind->type] != PULSEC_TK_FUNCTION &&
                       local.ir->kinds[arg_bind->type] != PULSEC_TK_UNION &&
                       arg_bind->type != ANY && arg_bind->type != UNKNOWN) {
              handled_call = true;
            }
          }
        }
        if (!handled_call)
          decline(&local);
      }
      if (is(t, "(")) {
        child.callback = contextual_callback(c, start, t);
        if (t == start && is(t->next, "as") && is(t->child, "(") && is(t->child->child, "...") &&
            is(t->child->next, "=>") && is(t->child->next->next, "{") && !more(t->child->next->next->next, NULL))
          child.callback = annotation(c, t->next->next, end);
        if (start->kind == WORD && (start->next == t || is(start->next, ".") || is(start->next, "<"))) {
          child.callee = start;
          child.call_args = t;
          child.call_context = t->next == end ? c->callback : BAD;
        } else if (prev && prev->kind == WORD && !is(prev, "return") && !is(prev, "new") &&
                   !is(prev, "typeof") && !is(prev, "void") && !is(prev, "await") && !(dot && dot->next == prev)) {
          child.callee = prev;
          child.call_args = t;
          child.call_context = BAD;
        }
      }
      Token *arrow_params = is(t, "(") && is(t->child, "async") ? t->child->next : t->child;
      if (!child.callback && is(t, "(") && dot && dot->next == prev && (is(prev, "forEach") || is(prev, "map")) &&
          is(arrow_params, "(") && is(arrow_params->next, "=>")) {
        Type list = expression(c, start, dot);
        list = without_undefined(c->ir, list);
        if (c->ir->kinds[list] == PULSEC_TK_UNION) {
          Type a = c->ir->elements[c->ir->a[list]], b = c->ir->elements[c->ir->a[list]+1];
          list = a == NULL_TYPE || a == UNDEFINED ? b : b == NULL_TYPE || b == UNDEFINED ? a : list;
        }
        if (array_type(c->ir, list))
          child.callback = array_callback(c, list);
      }
      if (!child.callback && is(t, "(") && is(t->child, "(") && is(t->child->next, "=>") &&
          is(start->next, ".") && start->next->next->next == t)
        child.callback = method_callback(c, start, start->next->next);
      if (!child.callback && is(t, "(") && is(t->child, "(") && is(t->child->next, "=>") &&
          dot && dot->next == prev && is(dot, ".") && prev->kind == WORD) {
        Token *base = is(start->next, "=") ? start->next->next : start;
        if (base->kind == WORD && (base->next == dot ||
            (is(base->next, ".") && is(base->next->next->next, "(") && base->next->next->next->next == dot)))
          child.callback = rest_callback(c, expression(c, base, dot), prev);
        if (!child.callback)
          child.callback = inherited_callback(c, base, prev);
      }
      nested(&child, t->child, NULL);
    }
    else if (t->kind == TEMPLATE || t->kind == JSX)
      for (Token *part = t->parts; part; part = part->next)
        nested(&local, part->child, NULL);
  }
}
#include "flow.h"

static bool nullable_string(IR *ir, Type type) {
  if (ir->kinds[type] != PULSEC_TK_UNION)
    return false;
  Type a = ir->elements[ir->a[type]], b = ir->elements[ir->a[type] + 1];
  return (a == STR && b == NULL_TYPE) || (a == NULL_TYPE && b == STR);
}

static bool fixed_tuple_target(IR *ir, Type id, unsigned depth) {
  if (depth >= 32 || ++ir->visits > ir->visit_limit)
    return false;
  if (ir->kinds[id] == PULSEC_TK_UNION)
    return fixed_tuple_target(ir, ir->elements[ir->a[id]], depth + 1) &&
           fixed_tuple_target(ir, ir->elements[ir->a[id] + 1], depth + 1);
  return ir->kinds[id] == PULSEC_TK_TUPLE && !ir->rest[id];
}

static Token *declaration(Context *c, Token *t, Token *end, bool ambient) {
  bool async = is(t, "async");
  if (async)
    t = t->next;
  bool generator = is(t->next, "*");
  Token *name = generator ? t->next->next : t->next, *params = name->next;
  Context local = *c;
  local.generator = generator;
  local.function_name = name;
  if (!c->in_function)
    local.globals = c->env;
  if (generator)
    unmodeled(c);
  FunctionSlots *slots = NULL;
  Type constraint = BAD;
  if (is(params, "<")) {
    Token *stop = type_delimiter(params->next, end, ">");
    Token *param = params->next;
    Token *key = param->next->next;
    bool dependent = c->project->lint && is(param->next, ",") && key->kind == WORD && !is(key, param->text) &&
                     is(key->next, "extends") && is(key->next->next, "keyof") &&
                     is(key->next->next->next, param->text) && key->next->next->next->next == stop;
    Token *comma = type_delimiter(param, stop, ",");
    bool callback = param->next == stop && is(stop->next, "(") && is(stop->next->child->next, ":") &&
                    is(stop->next->child->next->next, "(");
    if (!c->project->lint && is(stop, ">") &&
        (is(param, "const") || (comma != stop && comma->next != stop) || more(type_delimiter(param, stop, "="), stop) ||
         (!async && is(stop->next, "(") && is(stop->next->next, ":") &&
          (more(find(stop->next->child, NULL, "..."), NULL) || more(find(stop->next->child, NULL, "{"), NULL) ||
           (is(stop->next->child->next->next, "[") && is(stop->next->child->next->next->child, "...")))) ||
         ((callback || is(param->next, "extends")) && is(stop->next->next, ":") &&
          overload_boundary(signature_end(stop->next->next, end), name)) ||
         (!async && is(stop->next, "(") && is(stop->next->next, ":") &&
          (more(find(stop->next->child, NULL, "Iterator"), NULL) || more(find(stop->next->child, NULL, "IteratorObject"), NULL))))) {
      slots = function_slots(&local, param, stop);
      if (!slots || (async && (!is(stop->next, "(") || !is(stop->next->next, ":") ||
                               !builtin_name(&local, stop->next->next->next, "Promise") ||
                               !is(stop->next->next->next->next, "<"))))
        decline(c);
    } else if (param->kind == WORD && is(stop, ">") && (param->next == stop || is(param->next, "extends") || dependent)) {
      if (param->next != stop && !dependent) {
        Token *bound_end = c->project->lint ? type_delimiter(param->next->next, stop, ",") : stop;
        constraint = annotation(c, param->next->next, bound_end);
        if (!constraint)
          unmodeled(c);
      }
      Type parameter = PARAM;
      if (c->project->lint && constraint == OBJECT)
        parameter = make(c, PULSEC_TK_NOMINAL, "object parameter", OPEN_OBJECT, PULSEC_INVALID_ID, 0);
      else if (c->project->lint && (array_type(c->ir, constraint) || returns(c->ir, constraint) || thenable(c->ir, constraint, 0)))
        parameter = constraint;
      local.scope = local.env;
      Binding *generic = bind(&local, param, parameter, true, false);
      if (generic)
        generic->free_parameter = param->next == stop || dependent;
      if (generic)
        generic->bound = constraint;
      if (generic && c->project->lint) {
        if (dependent)
          bind(&local, key, annotation(&local, key->next->next, stop), true, false);
      }
    } else if (c->project->lint && is(stop, ">")) {
      local.scope = local.env;
      for (Token *tp = param; more(tp, stop);) {
        Token *tp_comma = type_delimiter(tp, stop, ",");
        if (tp->kind == WORD) {
          Type slot = make(c, PULSEC_TK_NOMINAL, "type argument", OPAQUE, PULSEC_INVALID_ID, 0);
          if (is(tp->next, "extends")) {
            Token *eq = type_delimiter(tp->next->next, tp_comma, "=");
            Type bound = annotation(&local, tp->next->next, eq);
            if (bound == OBJECT)
              slot = make(c, PULSEC_TK_NOMINAL, "object parameter", OPEN_OBJECT, PULSEC_INVALID_ID, 0);
            else if (array_type(c->ir, bound) || returns(c->ir, bound) || thenable(c->ir, bound, 0))
              slot = bound;
          }
          bind(&local, tp, slot, true, false);
        }
        tp = is(tp_comma, ",") ? tp_comma->next : stop;
      }
    } else
      unmodeled(c);
    params = stop->next;
  }
  if (!is(params, "(")) {
    decline(c);
    return after(find(t, end, ";"));
  }
  Token *ret = params->next, *body = signature_end(ret, end);
  if (!is(ret, ":") && ret != body)
    unmodeled(c);
  bool signature = !is(body, "{");
  Token *next = signature ? after(body) : body->next;
  /* Once the overload result is opaque no further declaration can
     restore agreement. Always traverse the implementation itself. */
  if (signature && !ambient && c->project->lint && c->pending_overload &&
      !returns(c->ir, c->pending_overload))
    return next;
  /* Publish a recursive signature only inside its own implementation.
     The ordinary declaration below still checks the complete body. */
  if (!c->project->lint && !signature && !async && !slots && !constraint && !c->pending_overload &&
      is(name->next, "<") && is(ret, ":") && is(ret->next, name->next->next->text) && ret->next->next == body) {
    Type self = function(&local, params, ret->next, body, false, true);
    if (self && !c->ir->rest[self] && c->ir->b[self] && c->ir->elements[c->ir->a[self]] == PARAM) {
      c->ir->generic[self] = name->next->next;
      bind(&local, name, self, false, false);
    }
  }
  Type type = function(&local, params, is(ret, ":") ? ret->next : NULL, body, async, signature);
  if (generator && c->project->lint && !is(ret, ":"))
    type = BAD;
  if (type) {
    c->ir->slots[type] = slots;
    c->ir->constraint[type] = constraint;
    if (!c->project->lint && is(name->next, "<"))
      c->ir->generic[type] = name->next->next;
  }
  if (signature && !ambient && c->project->lint) {
    Type prior = returns(c->ir, c->pending_overload), next_type = returns(c->ir, type);
    if (prior && next_type && prior != next_type &&
        ((prior == STR && nullable_string(c->ir, next_type)) || (next_type == STR && nullable_string(c->ir, prior))))
      type = prior == STR ? type : c->pending_overload;
    else if (!type || (c->pending_overload && returns(c->ir, c->pending_overload) != returns(c->ir, type)))
      type = make(c, PULSEC_TK_NOMINAL, "unresolved overload", OPAQUE, PULSEC_INVALID_ID, 0);
    c->pending_overload = type;
    return next;
  }
  bool had_overload = c->project->lint && c->pending_overload != BAD;
  if (c->project->lint && c->pending_overload) {
    type = c->pending_overload;
    c->pending_overload = BAD;
  }
  if (signature && !ambient && !c->project->lint) {
    Token *following = is(next, "export") ? next->next : next;
    if (!type || c->ir->rest[type] || !is(ret, ":") || !is(following, "function") || !is(following->next, name->text))
      decline(c);
    else {
      c->ir->overload[type] = c->pending_overload;
      c->pending_overload = type;
    }
  } else {
    for (Type sig = c->pending_overload; sig; sig = c->ir->overload[sig]) {
      Type impl = type;
      if (slots) {
        FunctionSlots *public = c->ir->slots[sig];
        Context aligned = *c;
        if (!public || public->params.count != slots->params.count || !is(ret, ":") ||
            !bind_types(&aligned, slots->start, slots->stop, public->params, false, CONST_PARAM)) {
          decline(c);
          break;
        }
        impl = function(&aligned, params, ret->next, body, false, true);
      }
      if (!compatible_signature(c->ir, sig, impl) && (slots || !bounded_implementation(c, sig, impl)))
        decline(c);
    }
    if (type)
      c->ir->overload[type] = c->pending_overload;
    c->pending_overload = BAD;
    if (!type && c->project->lint && !signature)
      type = make(c, PULSEC_TK_NOMINAL, "function", FUNCTION_VALUE, PULSEC_INVALID_ID, 0);
    if (!c->project->lint && c->depth == 1)
      for (Forward *f = c->ir->forwards[type_bucket(name->text)]; f; f = f->next)
        if (f->name == name && f->identity)
          f->type = type;
    Binding *fn = bind(c, name, type, false, false);
    if (fn && c->project->lint) {
      fn->overloaded = had_overload;
      if (c->depth == 1)
        fn->module = c->origin;
      if (type && is(name->next, "<") && is(name->next->next->next, ">")) {
        if (returns(c->ir, type) == READ_STREAM)
          c->ir->owner[type] = c->origin;
        if (returns(c->ir, type) == PARAM && is(ret, ":") && is(ret->next, name->next->next->text) &&
            ret->next->next == body) {
          c->ir->owner[type] = c->origin;
          c->ir->generic[type] = name->next->next;
        }
      }
      fn->declaration = name;
    }
  }
  return next;
}

/* Each recursive call owns a lexical scope. A failed lowering is sticky for
   the module; later independent statements can still produce diagnostics. */
static bool branch(Context *context, Token *body, Token *end, Binding **out);

static bool registry_symbol(Context *c, Token *ctor, Token *stop) {
  if (!is(ctor, "Symbol") || lookup(c, ctor->text, false) || lexical_declaration(c, ctor))
    return false;
  if (is(ctor->next, "(") && ctor->next->next == stop) {
    Token *arg = ctor->next->child;
    return !more(arg, NULL) || (arg->kind == STRING && !more(arg->next, NULL));
  }
  if (!is(ctor->next, ".") || !is(ctor->next->next, "for"))
    return false;
  Token *args = ctor->next->next->next;
  return is(args, "(") && args->next == stop && args->child->kind == STRING &&
         (!more(args->child->next, NULL) || (is(args->child->next, ",") && !more(args->child->next->next, NULL)));
}

static void bind_tuple(Context *c, Token *name, Type tuple, Token *source, Token *stop) {
  unsigned index = 0;
  for (Token *slot = name->child; more(slot, NULL); slot = slot->next->next) {
    if (slot->kind != WORD || (more(slot->next, NULL) && !is(slot->next, ",")) ||
        mentions(source, stop, slot) || c->ir->kinds[tuple] != PULSEC_TK_TUPLE ||
        c->ir->rest[tuple] || index >= c->ir->b[tuple]) {
      decline(c);
      break;
    }
    bind(c, slot, tuple_slot(c, tuple, index++, 0), false, false);
  }
  if (!index)
    decline(c);
}

/* Prove initialization syntactically for module services. Every reader
   must start with the guard. The ordinary statement pass checks the
   condition, constructor, assignment and all subsequent expressions. */
static bool guarded_service(Context *c, Token *name, Token *start, Token *end) {
  bool guarded = false;
  for (Token *p = start; more(p, end);) {
    if (++c->ir->visits > c->ir->visit_limit)
      return false;
    if (is(p, "export") || is(p, ";")) {
      p = p->next;
      continue;
    }
    if (!is(p, "function") || p->next->kind != WORD || !is(p->next->next, "("))
      return false;
    Token *body = signature_end(p->next->next->next, end);
    if (!is(body, "{") || mentions(p, body, name))
      return false;
    if (mentions(body->child, NULL, name)) {
      Token *first = body->child, *test = first->next, *block = test->next;
      if (!is(first, "if") || !is(test, "(") || !is(test->child, "!") ||
          !is(test->child->next, name->text) || more(test->child->next->next, NULL) || !is(block, "{"))
        return false;
      Token *write = block->child;
      if (!is(write, name->text) || !is(write->next, "=") || !is(write->next->next, "new") ||
          mentions(write->next->next, NULL, name) || more(after(statement_end(write, NULL)), NULL))
        return false;
      guarded = true;
    }
    p = body->next;
  }
  return guarded;
}

static bool block_statements(Context *outer, Token *t, Token *end, Binding **out) {
  if (outer->depth >= 64 || ++outer->ir->visits > outer->ir->visit_limit) {
    decline(outer);
    return false;
  }
  Context block = *outer, *c = &block;
  c->parent = outer;
  c->block = t;
  c->pending_overload = BAD;
  if (outer->depth && !outer->catch_scope)
    c->scope = outer->env;
  c->catch_scope = false;
  c->depth++;
  bool exits = false;
  Binding *published = NULL;
  bool checked_stars = false;
  const Project *p = c->project;
  while (more(t, end)) {
    if (is(t, ";")) {
      t = t->next;
      continue;
    }
    if (p->reject_unreachable && exits) {
      if (!is(t, "return") && !is(t, "throw"))
        decline(c);
      else
        diagnostic(c, t, 7027, NULL, "Unreachable code detected.");
    }
    if (p->reject_unreachable && (is(t, "break") || is(t, "continue") || is(t, "while") || is(t, "do") ||
        (is(t, "if") && is(t->next, "(") && (is(t->next->child, "true") || is(t->next->child, "false")))))
      decline(c);
    if (p->reject_labels && t->kind == WORD && is(t->next, ":") && is(t->next->next, "{")) {
      Token *body = t->next->next;
      if (mentions(body->child, NULL, t))
        decline(c);
      else
        diagnostic(c, t, 7028, NULL, "Unused label.");
      exits |= statements(c, body->child, NULL);
      t = body->next;
      continue;
    }
    bool exported_decl = is(t, "export");
    if (exported_decl)
      t = t->next;
    if (!p->lint && exported_decl && is(t, "default") && !outer->depth &&
        t->next->kind == WORD && is(t->next->next, ";") && expression(c, t->next, t->next->next)) {
      Context exports = *c;
      exports.env = published;
      exports.scope = NULL;
      published = bind(&exports, t, BAD, false, false);
      t = t->next->next->next;
      continue;
    }
    if (is(t, "default") && exported_decl) {
      if (!p->lint && !outer->depth && ((is(t->next, "function") &&
          (t->next->next->kind == WORD || is(t->next->next, "("))) ||
          (is(t->next, "class") && t->next->next->kind == WORD))) {
        Context exports = *c;
        exports.env = published;
        exports.scope = NULL;
        published = bind(&exports, t, BAD, false, false);
        if (is(t->next, "function") && is(t->next->next, "(")) {
          Token *params = t->next->next, *ret = params->next, *body = signature_end(ret, end);
          if (!is(ret, ":") || !is(body, "{") || !function(c, params, ret->next, body, false, false))
            decline(c);
          t = is(body, "{") ? body->next : after(body);
          continue;
        }
      } else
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
    bool tracked_error = false;
    if (c->usage && exported_decl && is(t, "class") && is(name->next, "extends") &&
        is(name->next->next, "Error") && is(name->next->next->next, "{") &&
        builtin_name(c, name->next->next, "Error") && !lookup(c, "Error", false)) {
      Token *first = name->next->next->next->child;
      tracked_error = is(first, "constructor") && is(first->next, "(") && is(first->next->next, "{") &&
                      !more(first->next->next->next, NULL) && !special_error_body(first);
    }
    if (c->usage && (ambient || (is(t, "class") && !tracked_error) || is(t, "for") ||
        (is(t, "type") && is(name->next, "<")) || ((is(t, "let") || is(t, "const")) && name->kind != WORD)))
      decline(c);
    if (!p->lint && exported_decl && c->origin->declaration && t == c->origin->tokens->next &&
        is(t, "as") && is(name, "namespace") && name->next->kind == WORD && is(name->next->next, ";")) {
      t = name->next->next->next;
      continue;
    }
    if (!p->lint && exported_decl && !ambient && is(t, "*")) {
      Token *stop = statement_end(t, end);
      Export *star = c->origin->stars;
      Module *target = star ? star->target : NULL;
      if (c->parent->depth || !is(name, "from") || name->next->kind != STRING || name->next->next != stop ||
          !target || (star->next && !checked_stars && !distinct_stars(c, star)) || target == c->origin || !target->is_module || target->syntax_error)
        decline(c);
      else
        for (Token *d = target->tokens; more(d, NULL); d = d->next)
          if (is(d, "export") && is(d->next, "="))
            decline(c);
      checked_stars = true;
      t = after(stop);
      continue;
    }
    if (!p->lint && exported_decl && (is(t, "{") || (is(t, "type") && is(name, "{")))) {
      Token *stop = statement_end(t, end);
      if (c->parent->depth || !reexports(c, is(t, "{") ? t : name, stop, &published, is(t, "type")))
        decline(c);
      t = after(stop);
      continue;
    }
    if (is(t, "import")) {
      Token *stop = statement_end(t, end);
      imports(c, t, stop);
      t = after(stop);
      continue;
    }
    if (!p->lint && c->origin->declaration && is(t, "abstract") && is(name, "class") &&
        is(name->next->next, "<")) {
      Token *key = name->next, *body = type_delimiter(key->next, end, "{");
      Binding *env = c->env;
      if (!is(body, "{") || !resolve_declared_type(c, c->origin, key, env, NULL, NULL, NULL, true))
        decline(c);
      Binding *decl = bind(c, key, BAD, true, false);
      if (decl) {
        decl->type_name = key;
        decl->module = c->origin;
        decl->type_env = env;
        decl->open_params = key->next->next;
      }
      t = body->next;
      continue;
    }
    if (p->lint && is(t, "abstract") && is(name, "class")) {
      t = name;
      name = t->next;
    }
    if (p->lint && ambient && ((is(t, "global") && is(name, "{")) ||
        (is(t, "module") && name->kind == STRING && is(name->next, "{")))) {
      Token *body = is(t, "global") ? name : name->next;
      nested(c, body->child, NULL);
      t = body->next;
      continue;
    }
    if (!p->lint && (is(t, "enum") || (is(t, "const") && is(name, "enum")))) {
      Token *decl = is(t, "enum") ? t : name;
      name = decl->next;
      Type id = enum_type(c, decl);
      if (!id || ambient || c->usage || (is(t, "const") && p->isolated))
        decline(c);
      if (p->erasable)
        diagnostic(c, name, 1294, NULL, "This syntax is not allowed when 'erasableSyntaxOnly' is enabled.");
      bind(c, name, id, true, false);
      bind(c, name, c->ir->static_fields[id], false, false);
      t = name->next->next;
      continue;
    }
    if (p->lint && is(t, "enum") && is(name->next, "{")) {
      nested(c, name->next->child, NULL);
      bind(c, name, BAD, false, false);
      t = name->next->next;
      continue;
    }
    if (!p->lint && ambient && exported_decl && !outer->depth && is(t, "namespace") && is(name->next, "{")) {
      Context local = *c;
      local.origin = ambient_types(c, c->origin, name, NULL);
      if (!local.origin)
        decline(c);
      else
        statements(&local, name->next->child, NULL);
      t = name->next->next;
      continue;
    }
    if (!p->lint && !ambient && is(t, "namespace") && is(name->next, "{")) {
      if (c->depth != 1 || c->usage || ((p->verbatim || p->isolated) && !c->origin->is_module))
        decline(c);
      if (p->erasable)
        diagnostic(c, name, 1294, NULL, "This syntax is not allowed when 'erasableSyntaxOnly' is enabled.");
      Type ns = namespace_value(c, name, false);
      Symbol symbol = module_symbol(c->origin, name);
      Binding *prior = lookup(c, name->text, false);
      if (prior && prior->type_name && !prior->type && is(symbol.type, "class"))
        prior->type = ns;
      else if (prior && (symbol.function || is(symbol.type, "class")) && returns(c->ir, prior->type) &&
          !c->ir->static_fields[prior->type])
        c->ir->static_fields[prior->type] = ns;
      else
        bind(c, name, ns, false, false);
      t = name->next->next;
      continue;
    }
    if (p->lint && is(t, "namespace") && is(name->next, "{")) {
      statements(c, name->next->child, NULL);
      t = name->next->next;
      continue;
    }
    if (!p->lint && !ambient && is(t, "class") && is(name->next, "extends") &&
        name->next->next->kind == WORD && is(name->next->next->next, "{") &&
        dom_error_constructor(c, name)) {
      /* Constructor use and instance queries require a full DOM surface. */
      bind(c, name, BAD, true, false);
      bind(c, name, BAD, false, false);
      t = name->next->next->next->next;
      continue;
    }
    if (!p->lint && !ambient && is(t, "class") && is(name->next, "extends") &&
        is(name->next->next, "Error") && is(name->next->next->next, "{") &&
        more(name->next->next->next->child, NULL) && !lookup(c, "Error", false) &&
        (special_error_body(name->next->next->next->child) ||
         merged_record(module_symbol(c->origin, name)))) {
      Token *body = name->next->next->next;
      if (merged_record(module_symbol(c->origin, name)) || !error_constructor(c, name, body))
        decline(c);
      /* Instance construction and inherited member reads still require
         a complete instance type. Never publish a partial record. */
      bind(c, name, BAD, true, false);
      bind(c, name, BAD, false, false);
      t = body->next;
      continue;
    }
    if (!p->lint && !ambient && is(t, "class") && is(name->next, "<")) {
      Token *body = type_delimiter(name->next, end, "{");
      if (merged_record(module_symbol(c->origin, name)) || !payload_class(c, name, body)) {
        Binding *env = c->env;
        if (!is(body, "{") || !resolve_declared_type(c, c->origin, name, env, NULL, NULL, NULL, true))
          decline(c);
        Binding *type = bind(c, name, BAD, true, false);
        Binding *ctor = bind(c, name, BAD, false, false);
        if (type && ctor) {
          type->type_name = ctor->type_name = name;
          type->module = ctor->module = c->origin;
          type->type_env = ctor->type_env = env;
          type->open_params = name->next->next;
        }
      } else if (p->erasable)
        diagnostic(c, body->child->next->child, 1294, NULL, "This syntax is not allowed when 'erasableSyntaxOnly' is enabled.");
      t = body->next;
      continue;
    }
    if (!p->lint && !ambient && is(t, "class") && (is(name->next, "{") ||
        ((is(name->next, "extends") || is(name->next, "implements")) && is(name->next->next->next, "{")))) {
      Type instance = class_instance(c, name, false);
      bind(c, name, instance, true, false);
      Binding *ctor = bind(c, name, class_constructor(c, instance), false, false);
      if (ctor && instance)
        ctor->local_class = true;
      t = is(name->next, "{") ? name->next->next : name->next->next->next->next;
      continue;
    }
    if (is(t, "interface") || is(t, "class")) {
      Token *body = type_delimiter(name, end, "{");
      Symbol symbol = module_symbol(c->origin, name);
      bool merge = !p->lint && !outer->depth && is(t, "interface") && merged_record(symbol);
      if (merge && (symbol.conflict || !is(body, "{")))
        decline(c);
      if (merge && t != symbol.type) {
        /* The canonical declaration checks every interface body. */
        t = body->next;
        continue;
      }
      if (!p->lint && is(t, "interface") && is(body, "{") && is(name->next, "<")) {
        Binding *env = c->env;
        Type id = make(c, PULSEC_TK_NOMINAL, name->text, DECL_ONLY, UNBOUND, 0);
        Binding *decl = bind(c, name, id, true, false);
        if (decl) {
          decl->type_name = name;
          decl->open_params = name->next->next;
          decl->type_env = env;
          decl->module = c->origin;
          if (!resolve_declared_type(c, c->origin, name, env, NULL, NULL, NULL, true) || c->usage)
            decline(c);
        }
      } else if (!p->lint && is(t, "interface") && is(body, "{") &&
                 (merge || is(name->next, "extends") || (c->depth == 1 && name->next == body &&
                  (more(find(body->child, NULL, "typeof"), NULL) || more(find(body->child, NULL, "this"), NULL))))) {
        Type type = resolve_declared_type(c, c->origin, name, c->env, NULL, NULL, NULL, false);
        Binding *decl = bind(c, name, type, true, false);
        if (!exported_decl)
          track_usage(c, decl, name, false);
      } else if (is(t, "class") || body != name->next || !is(body, "{")) {
        unmodeled(c);
        if (p->lint && is(t, "class") && is(body, "{")) {
          Context local = *c;
          if (is(name->next, "<")) {
            Token *close = type_delimiter(name->next->next, body, ">");
            for (Token *tp = name->next->next; more(tp, close); ) {
              Token *comma = type_delimiter(tp, close, ",");
              if (tp->kind == WORD)
                bind(&local, tp, make(&local, PULSEC_TK_NOMINAL, tp->text, OPAQUE, PULSEC_INVALID_ID, 0), true, false);
              tp = more(comma, close) ? comma->next : close;
            }
            for (Token *tp = name->next->next; more(tp, close); ) {
              Token *comma = type_delimiter(tp, close, ",");
              if (tp->kind == WORD) {
                Token *ext = type_delimiter(tp->next, comma, "extends");
                Token *eq = type_delimiter(tp->next, comma, "=");
                Type bound = BAD;
                if (more(ext, comma))
                  bound = annotation(&local, ext->next, more(eq, comma) ? eq : comma);
                else if (more(eq, comma))
                  bound = annotation(&local, eq->next, comma);
                if (bound)
                  bind(&local, tp, bound, true, false);
              }
              tp = more(comma, close) ? comma->next : close;
            }
          }
          Token *ext = type_delimiter(name, body, "extends");
          local.derived = more(ext, body);
          if (local.derived)
            local.super_type = is(ext->next, "EventTarget") ? DOM_ELEMENT : annotation(&local, ext->next, body);
          if (is(t, "class"))
            local.self = projection(&local, c->origin, t);
          nested(&local, body->child, NULL);
        }
      } else {
        Binding *decl = bind(c, name, record(c, body, false), true, false);
        if (!exported_decl)
          track_usage(c, decl, name, false);
      }
      t = body->next;
      continue;
    }
    if (is(t, "type")) {
      if (!p->lint && !outer->depth && !c->origin->is_module &&
          (is(name, "Function") || is(name, "TemplateStringsArray") || is(name, "Exclude") || is(name, "Extract")))
        decline(c);
      Token *stop = statement_end(t, end);
      if (!p->lint && is(name->next, "<")) {
        Type id = alias_type(c, name, stop, false);
        Binding *binding = bind(c, name, id, true, false);
        GenericAlias *alias = c->ir->aliases[id];
        if (binding && alias && alias->pattern == TRANSPARENT)
          binding->open_params = alias->parameter;
      } else if (is(name->next, "=")) {
        Type type;
        if (!p->lint && c->depth == 1 && (row_name(c, name) || plain_union(c, name)) &&
            more(find(name->next->next, stop, "Record"), stop))
          type = make(c, PULSEC_TK_NOMINAL, name->text, DECL_ONLY, UNBOUND, 0);
        else
          type = annotation(c, name->next->next, stop);
        Binding *decl = bind(c, name, type, true, false);
        if (!exported_decl)
          track_usage(c, decl, name, false);
      } else
        unmodeled(c);
      t = after(stop);
      continue;
    }
    if (p->lint && exported_decl && is(t, "function") && is(name, "(")) {
      Token *body = signature_end(name->next, end);
      if (!is(body, "{"))
        decline(c);
      else
        function(c, name, is(name->next, ":") ? name->next->next : NULL, body, false, false);
      t = body->next;
      continue;
    }
    if (is(t, "function") || (is(t, "async") && is(name, "function"))) {
      Token *fn = is(t, "async") ? name->next : name;
      t = declaration(c, t, end, ambient);
      if (c->usage && (is(fn->next, "<") || c->pending_overload))
        decline(c);
      else if (!exported_decl && c->usage)
        track_usage(c, lookup(c, fn->text, false), fn, false);
      continue;
    }
    if (exported_decl && is(t, "{")) {
      unmodeled(c);
      t = after(statement_end(t, end));
      continue;
    }
    if (is(t, "{")) {
      exits |= statements(c, t->child, NULL);
      t = t->next;
      continue;
    }
    if (is(t, "if") && is(name, "(")) {
      Token *body = name->next, *stop = body_end(body, end);
      /* On fallthrough the parameter is defined on both paths. Require
         an unconditional first write from a distinct numeric binding. */
      Token *test = name->child;
      if (!p->lint && test->kind == WORD && is(test->next, "==") && is(test->next->next, "null") &&
          !more(test->next->next->next, NULL) && is(body, "{") && !is(stop, "else") &&
          is(body->child, test->text) && is(body->child->next, "=")) {
        Token *rhs = body->child->next->next;
        Binding *param = lookup(c, test->text, false), *source = lookup(c, rhs->text, false);
        Token *tail = rhs->next->next;
        bool reset_source = is(tail, rhs->text) && is(tail->next, "=") && tail->next->next->kind == NUMBER &&
                            is(tail->next->next->next, ";") && !more(tail->next->next->next->next, NULL);
        if (param && param->optional_number && source && rhs->kind == WORD && is(rhs->next, ";") &&
            (!more(tail, NULL) || reset_source) && source->type == without_undefined(c->ir, param->type)) {
          param->read = true;
          Context after = *c;
          after.scope = c->env;
          bind(&after, test, source->type, false, true);
          branch(&after, body, stop, NULL);
          c->env = after.env;
          t = stop;
          continue;
        }
      }
      if (p->misused_promises || p->unnecessary_condition)
        nested(c, t, body);
      Context yes = *c, no = *c;
      if (!p->lint) {
        narrow(&yes, name->child, true);
        refine_array_field(&yes, name->child, NULL);
        narrow(&no, name->child, false);
      } else {
        Token *guard = name->child;
        Binding *tested = lookup(c, guard->text, false);
        if (tested && tested->truthy && !more(guard->next, NULL))
          bind(&yes, guard, tested->truthy, false, false);
        discriminate(&yes, guard);
        narrow_present(&yes, guard);
        lint_guard(&yes, &no, guard, body);
        bool negated = is(guard, "!") && is(guard->next, "(") && !more(guard->next->next, NULL);
        Token *test = negated ? guard->next->child : guard;
        if (test->kind == WORD && is(test->next, "instanceof") && test->next->next->kind == WORD &&
            !more(test->next->next->next, NULL) && !lookup(c, test->next->next->text, false)) {
          Token *key = test->next->next;
          Token *decl = type_declaration(c->origin, key);
          Binding *input = lookup(c, test->text, false);
          if (input && is(decl, "class") && !is(decl->next->next, "<") &&
              (input->type == UNKNOWN || !input->type || c->ir->kinds[input->type] == PULSEC_TK_UNION) &&
              class_body(c->origin, key)) {
            Type value = projection(c, c->origin, decl);
            bind(negated ? &no : &yes, test, value, false, false);
          }
        }
        if (test->kind == WORD && is(test->next, "instanceof") && is(test->next->next, "Promise") &&
            !more(test->next->next->next, NULL) && !lookup(c, "Promise", false) &&
            !lexical_declaration(c, test->next->next) && !type_owner(c->origin, test->next->next))
          bind(negated ? &no : &yes, test, container(c, PROMISE, UNKNOWN), false, false);
        if (test->kind == WORD && is(test->next, "instanceof") &&
            (is(test->next->next, "Set") || is(test->next->next, "Map")) && !more(test->next->next->next, NULL) &&
            !lookup(c, test->next->next->text, false) && !lexical_declaration(c, test->next->next)) {
          Binding *input = lookup(c, test->text, false);
          if (input && input->type == UNKNOWN) {
            Type opaque = make(c, PULSEC_TK_NOMINAL, "unknown element", OPAQUE, PULSEC_INVALID_ID, 0);
            bind(negated ? &no : &yes, test, container(c, is(test->next->next, "Set") ? SET : MAP, opaque), false, false);
          }
        }
        apply_predicate(negated ? &no : &yes, test, NULL, false);
        if (is(guard, "!") && guard->next->kind == WORD && is(guard->next->next, "(") &&
            !more(guard->next->next->next, NULL)) {
          Token *arg = guard->next->next->child;
          Binding *input = lookup(c, arg->text, false);
          apply_predicate(&no, guard->next, NULL, false);
          Binding *narrowed = lookup(&no, arg->text, false);
          if (input && narrowed != input && c->ir->kinds[input->type] == PULSEC_TK_UNION) {
            Type a = c->ir->elements[c->ir->a[input->type]], b = c->ir->elements[c->ir->a[input->type] + 1];
            if (a == narrowed->type || b == narrowed->type)
              bind(&yes, arg, a == narrowed->type ? b : a, false, false);
          }
        }
        if (is(guard, "typeof") && is(guard->next->next, ".") && is(guard->next->next->next->next, "===")) {
          Token *key = guard->next->next->next, *tag = key->next->next;
          Binding *input = lookup(c, guard->next->text, false);
          if (input && c->ir->kinds[input->type] == PULSEC_TK_UNION &&
              (is(tag, "'function'") || is(tag, "\"function\"")) && !more(tag->next, NULL)) {
            Type a = c->ir->elements[c->ir->a[input->type]], b = c->ir->elements[c->ir->a[input->type] + 1];
            Type x = projected_member(c, a, key, 0), y = projected_member(c, b, key, 0);
            if (x == UNDEFINED || y == UNDEFINED)
              bind(&yes, guard->next, x == UNDEFINED ? b : a, false, false);
          }
        }
        Binding *guard_fn = lookup(c, guard->text, false);
        if (guard_fn && c->ir->array_guard[guard_fn->type] && is(guard->next, "(") && !more(guard->next->next, NULL)) {
          Token *arg = guard->next->child;
          if (arg->kind == WORD && !more(arg->next, NULL))
            bind(&yes, arg, container(c, 0, ANY), false, false);
        }
        if (is(guard, "!") && is(guard->next, "Array") && !lookup(c, "Array", false) &&
            !lexical_declaration(c, guard->next) && is(guard->next->next, ".") &&
            is(guard->next->next->next, "isArray") && is(guard->next->next->next->next, "(") &&
            !more(guard->next->next->next->next->next, NULL)) {
          Token *arg = guard->next->next->next->next->child;
          Binding *input = lookup(c, arg->text, false);
          if (arg->kind == WORD && !more(arg->next, NULL) && input && c->ir->kinds[input->type] == PULSEC_TK_UNION) {
            Type a = c->ir->elements[c->ir->a[input->type]], b = c->ir->elements[c->ir->a[input->type] + 1];
            if ((returns(c->ir, a) && array_type(c->ir, b)) || (returns(c->ir, b) && array_type(c->ir, a)))
              bind(&no, arg, returns(c->ir, a) ? b : a, false, false);
          }
        }
        if (is(guard, "Array") && !lookup(c, "Array", false) && is(guard->next, ".") &&
            is(guard->next->next, "isArray") && is(guard->next->next->next, "(") &&
            !more(guard->next->next->next->next, NULL)) {
          Token *arg = guard->next->next->next->child;
          if (arg->kind == WORD && !more(arg->next, NULL))
            bind(&yes, arg, container(c, 0, ANY), false, false);
        }
        nested(c, name->child, NULL);
      }
      Binding *left = NULL, *right = NULL;
      bool done = branch(&yes, body, stop, &left);
      bool constant = p->implicit_returns && !more(name->child->next, NULL);
      bool always = constant && is(name->child, "true"), never = constant && is(name->child, "false");
      bool jumps = !p->lint && ((c->loop && is(body, "continue")) ||
                               ((c->in_switch || c->loop) && is(body, "break")));
      t = stop;
      if (is(t, "else")) {
        body = t->next;
        if (p->lint && is(body, "if") && no.env != c->env && is(body->next, "(") &&
            is(body->next->next, "{") && !is(body->next->next->next, "else")) {
          t = body->next->next->next;
          branch(&no, body, t, &right);
          join_assignments(c, left, right);
          continue;
        }
        if (!p->lint && !done && is(body, "if") && is(body->next, "(") && is(body->next->next, "{")) {
          /* The first arm falls through, so a returning else-if chain
             cannot establish a return or narrow the following scope. */
          stop = body->next->next->next;
          while (is(stop, "else") && is(stop->next, "if") && is(stop->next->next, "(") &&
                 is(stop->next->next->next, "{"))
            stop = stop->next->next->next->next;
          if (is(stop, "else")) {
            if (!is(stop->next, "{"))
              decline(c);
            stop = body_end(stop->next, end);
          }
          branch(&no, body, stop, &right);
          t = stop;
          continue;
        }
        if (is(body, "if")) {
          if (!done)
            unmodeled(c);
          else
            c->env = no.env;
          t = body;
          continue;
        }
        stop = body_end(body, end);
        bool other = branch(&no, body, stop, &right);
        if (p->lint && !done && !other)
          join_assignments(c, left, right);
        exits |= always ? done : never ? other : done && other;
        if (done != other)
          c->env = done ? no.env : yes.env;
        t = stop;
      } else if (done || jumps) {
        exits |= always && done;
        c->env = no.env;
        c->refinements = no.refinements;
      } else if (p->lint) {
        join_assignments(c, left, c->env);
        after_string_continue(c, name->child, body);
      }
      continue;
    }
    if (p->lint && t->kind == WORD && is(name, ":") && !is(t, "default")) {
      t = name->next;
      continue;
    }
    if (p->lint && is(t, "{")) {
      statements(c, t->child, NULL);
      t = name;
      continue;
    }
    if (is(t, "for") && is(name, "(") && is(name->next, "{") && is(name->child, "let") &&
        is(name->child->next->next, "=")) {
      Token *var = name->child->next, *semi = find(var, NULL, ";"), *second = find(semi->next, NULL, ";");
      Context loop = *c;
      loop.loop = true;
      loop.scope = c->env;
      if (!is(var->next, "=") || !is(semi, ";") || !is(second, ";"))
        decline(c);
      else {
        Type init = expression(c, var->next->next, semi);
        bind(&loop, var, init, false, true);
        if (p->lint)
          nested(&loop, name->child, NULL);
        else if (!init || !expression(&loop, semi->next, second) || !expression(&loop, second->next, NULL))
          decline(c);
        statements(&loop, name->next->child, NULL);
        if (p->lint && init == NUMBER_TYPE)
          indexed_batch(&loop, t, var, end);
      }
      t = name->next->next;
      continue;
    }
    if (!p->lint && is(t, "try") && is(name, "{") && is(name->next, "finally") && is(name->next->next, "{")) {
      bool normal = statements(c, name->child, NULL);
      bool cleanup = statements(c, name->next->next->child, NULL);
      exits |= normal || cleanup;
      t = name->next->next->next;
      continue;
    }
    if (!p->lint && is(t, "try") && is(name, "{") && is(name->next, "catch")) {
      Token *arg = name->next->next;
      Context handler = *c;
      if (is(arg, "(")) {
        Token *param = arg->child, *colon = param->next;
        Type type = p->catch_any ? ANY : UNKNOWN;
        if (more(colon, NULL)) {
          if (!is(colon, ":") || more(colon->next->next, NULL) ||
              !(is(colon->next, "any") || is(colon->next, "unknown")))
            decline(c);
          type = is(colon->next, "any") ? ANY : UNKNOWN;
        }
        handler.scope = c->env;
        handler.catch_scope = true;
        /* Writes require assignment flow to replace the declared type. */
        bind(&handler, param, type, false, false);
        arg = arg->next;
      }
      if (!is(arg, "{")) {
        decline(c);
        break;
      }
      bool normal = statements(c, name->child, NULL);
      bool caught = statements(&handler, arg->child, NULL);
      exits |= normal && caught;
      t = arg->next;
      if (is(t, "finally") && is(t->next, "{")) {
        exits |= statements(c, t->next->child, NULL);
        t = t->next->next;
      }
      continue;
    }
    if (!p->lint && is(t, "switch") && is(name, "(") && is(name->next, "{")) {
      exits |= switch_arms(c, name->child, name->next);
      t = name->next->next;
      continue;
    }
    if (is(t, "while") || is(t, "do")) {
      bool post = is(t, "do");
      Token *body = post ? name : name->next;
      Token *stop = body_end(body, end);
      Token *condition = post ? stop->next : name;
      if ((post && !is(stop, "while")) || !is(condition, "(") || !more(body, stop)) {
        decline(c);
        break;
      }
      Context loop = *c;
      loop.loop = true;
      statements(&loop, body, stop);
      if (p->misused_promises || p->unnecessary_condition)
        nested(c, post ? stop : t, condition->next);
      else if (p->lint)
        nested(c, condition->child, NULL);
      else if (!expression(c, condition->child, NULL))
        decline(c);
      t = post ? after(condition->next) : stop;
      continue;
    }
    if (!p->lint && is(t, "for") && is(name, "(") && is(name->child, "const") &&
        (name->child->next->kind == WORD || is(name->child->next, "[")) && (is(name->child->next->next, "of") ||
        is(name->child->next->next, "in")) && is(name->next, "{")) {
      Token *item = name->child->next, *source = item->next->next;
      Type list = expression(c, source, NULL);
      Context loop = *c;
      loop.scope = c->env;
      loop.loop = true;
      bool keys = is(item->next, "in");
      IR *ir = c->ir;
      Type element = BAD;
      if (keys) {
        if (ir->kinds[list] == PULSEC_TK_ARRAY || ir->kinds[list] == PULSEC_TK_RECORD)
          element = STR;
      } else if (ir->kinds[list] == PULSEC_TK_ARRAY)
        element = ir->a[list];
      else if (tagged(ir, list, INTL_SEGMENTS)) {
        Field word = {"isWordLike", BOOLEAN, PULSEC_FLAG_OPTIONAL, NULL};
        Field input = {"input", STR, 0, &word};
        Field index = {"index", NUMBER_TYPE, 0, &input};
        element = fields_record(c, &(Field){"segment", STR, 0, &index}, "Intl.SegmentData");
      } else if (tagged(ir, list, SET) || tagged(ir, list, ITERABLE) || tagged(ir, list, MAP) ||
               tagged(ir, list, ITERABLE_ITERATOR_TYPE) || tagged(ir, list, GENERATOR_TYPE))
        element = (Type)ir->masks[list];
      if (!element)
        decline(c);
      else if (tagged(ir, list, MAP) && ir->kinds[element] != PULSEC_TK_TUPLE)
        decline(c);
      else if (is(item, "["))
        bind_tuple(&loop, item, element, source, NULL);
      else if (mentions(source, NULL, item))
        decline(c);
      else
        bind(&loop, item, element, false, false);
      /* A possibly empty iteration never proves a return after the loop. */
      statements(&loop, name->next->child, NULL);
      t = name->next->next;
      continue;
    }
    bool for_await = p->lint && is(t, "for") && is(name, "await") && is(name->next, "(");
    if (for_await) {
      name->judged = true;
      name = name->next;
    }
    if (p->lint && is(t, "for") && is(name, "(") && (is(name->child, "const") || is(name->child, "let")) &&
        is(name->child->next->next, "of") && (is(name->next, "{") ||
          (name->child->next->kind == WORD && is(name->next, name->child->next->text) &&
           is(name->next->next, "(") && is(name->next->next->next, ";")))) {
      t->judged = true;
      Token *item = name->child->next;
      Type src = expression(c, item->next->next, NULL);
      Context local = *c;
      Type element = iteration_element(c, src, 0);
      if (c->ir->kinds[src] == PULSEC_TK_NOMINAL && c->ir->a[src] == MAP && is(c->ir->generic[src], "Map"))
        element = (Type)c->ir->masks[src];
      if (!element && c->ir->kinds[src] == PULSEC_TK_NOMINAL &&
          (c->ir->a[src] == SET || c->ir->a[src] == ITERABLE || c->ir->a[src] == ITERABLE_ITERATOR_TYPE ||
           c->ir->a[src] == GENERATOR_TYPE))
        element = (Type)c->ir->masks[src];
      if (for_await) {
        if (c->ir->kinds[src] == PULSEC_TK_NOMINAL && (c->ir->a[src] == ASYNC_ITERATOR || c->ir->a[src] == ASYNC_ITERABLE))
          element = (Type)c->ir->masks[src];
        element = awaited(c, element, 0);
      }
      if (is(item, "[")) {
        unsigned index = 0;
        for (Token *slot = item->child; more(slot, NULL); slot = find(slot, NULL, ",")->next)
          bind(&local, slot, tuple_slot(c, element, index++, 0), false, false);
      } else
        bind(&local, item, element, false, false);
      nested(c, name->child, NULL);
      Token *next = body_end(name->next, end);
      branch(&local, name->next, next, NULL);
      t = next;
      continue;
    }
    if (p->lint && is(t, "for") && is(name, "(") && (is(name->child, "const") || is(name->child, "let")) &&
        name->child->next->kind == WORD && is(name->child->next->next, "in") && is(name->next, "{")) {
      t->judged = true;
      Context local = *c;
      Binding *key = bind(&local, name->child->next, STR, false, false);
      if (key)
        key->loop_key = true;
      nested(c, name->child, NULL);
      statements(&local, name->next->child, NULL);
      t = name->next->next;
      continue;
    }
    if (is(t, "for") || is(t, "switch") || is(t, "catch") || is(t, "try") ||
        is(t, "finally")) {
      if (p->lint && p->switch_exhaustiveness && is(t, "switch") && !t->judged &&
          is(name, "(") && is(name->next, "{")) {
        bool has_default = false, ambiguous_default = false;
        Token *body = name->next->child;
        unsigned tern = 0;
        Token *prev_cl = NULL;
        for (Token *cl = body; more(cl, NULL); prev_cl = cl, cl = cl->next) {
          if (is(cl, "?"))
            tern++;
          else if (is(cl, ":") && tern > 0)
            tern--;
          else if (tern == 0 && is(cl, "default") && is(cl->next, ":") &&
                   !(prev_cl && (is(prev_cl, ".") || is(prev_cl, "?.")))) {
            if (!prev_cl || is(prev_cl, ";") || is(prev_cl, ":") || is(prev_cl, "}") ||
                prev_cl->line < cl->line) {
              has_default = true;
              break;
            }
            ambiguous_default = true;
          }
        }
        if (has_default) {
          if (switch_exhaustiveness_verdict(0u, 0u, true, false, false) == SITE_CLEAN)
            t->judged = true;
        } else if (!ambiguous_default && more(name->child, NULL) && !c->opaque_names) {
          Token *cond = name->child;
          bool hoisted = false;
          for (const Context *scope = c; cond->kind == WORD && scope && !hoisted; scope = scope->parent)
            for (Token *later = scope->block; more(later, NULL) && !hoisted; later = later->next)
              if ((is(later, "const") || is(later, "let") || is(later, "var") || is(later, "class") ||
                   is(later, "function")) && later->start > cond->start &&
                  (is(later->next, cond->text) || (later->next->child && mentions(later->next->child, NULL, cond))))
                hoisted = true;
          bool narrowable = false;
          Token *cond_end = NULL;
          if (!hoisted && cond->kind == WORD && !more(cond->next, NULL)) {
            Binding *b = lookup(c, cond->text, false);
            if (b && b->annotated) {
              narrowable = true;
              cond_end = cond->next;
            }
          } else if (!hoisted && cond->kind == WORD && is(cond->next, "(") && !more(cond->next->child, NULL) &&
                     !more(cond->next->next, NULL)) {
            Binding *fb = lookup(c, cond->text, false);
            bool ov = !fb || fb->overloaded;
            if (!ov)
              for (Binding *other = fb->next; other; other = other->next)
                if (eq(other->name, cond->text)) {
                  ov = true;
                  break;
                }
            if (!ov) {
              narrowable = false;
              cond_end = cond->next->next;
            }
          }
          if (cond_end) {
            Type dt = expression(c, cond, cond_end);
            Type arms[32];
            unsigned n_arms = 0;
            bool incomplete = false;
            if (dt == BOOLEAN) {
              arms[0] = FALSE_TYPE;
              arms[1] = TRUE_TYPE;
              n_arms = 2;
            } else if (dt && c->ir->kinds[dt] == PULSEC_TK_UNION) {
              Type work[32];
              unsigned wn = 0;
              work[wn++] = dt;
              while (wn && !incomplete) {
                Type cur = work[--wn];
                if (!cur)
                  incomplete = true;
                else if (c->ir->kinds[cur] == PULSEC_TK_UNION) {
                  if (wn + c->ir->b[cur] > 32)
                    incomplete = true;
                  else
                    for (unsigned i = 0; i < c->ir->b[cur]; i++)
                      work[wn++] = c->ir->elements[c->ir->a[cur] + i];
                } else if (n_arms >= 32) {
                  incomplete = true;
                } else if (c->ir->kinds[cur] == PULSEC_TK_LITERAL && c->ir->strings[cur]) {
                  arms[n_arms++] = cur;
                } else if (cur == TRUE_TYPE || cur == FALSE_TYPE) {
                  arms[n_arms++] = cur;
                } else {
                  incomplete = true;
                }
              }
            } else {
              incomplete = true;
            }
            uint32_t expected_mask = (!incomplete && n_arms >= 2 && n_arms <= 32)
                                         ? (n_arms == 32 ? 0xffffffffu : ((1u << n_arms) - 1u))
                                         : 0u;
            uint32_t matched_mask = 0u;
            if (!incomplete && expected_mask != 0u) {
              for (Token *cl = body; more(cl, NULL) && !incomplete; cl = cl->next) {
                if (!is(cl, "case"))
                  continue;
                Token *val = cl->next;
                if (!more(val, NULL) || !is(val->next, ":")) {
                  incomplete = true;
                  break;
                }
                Type ct = BAD;
                if (val->kind == STRING) {
                  ct = literal_type(c, val, NULL);
                  if (!ct) {
                    incomplete = true;
                    break;
                  }
                } else if (is(val, "true"))
                  ct = TRUE_TYPE;
                else if (is(val, "false"))
                  ct = FALSE_TYPE;
                else {
                  incomplete = true;
                  break;
                }
                for (unsigned i = 0; i < n_arms; i++)
                  if (arms[i] == ct)
                    matched_mask |= (1u << i);
              }
            }
            unsigned v = switch_exhaustiveness_verdict(expected_mask, matched_mask, false, incomplete, narrowable);
            if (v == SITE_CLEAN) {
              t->judged = true;
            } else if (v == SITE_REPORT) {
              diagnostic(c, cond, 0, "switch-exhaustiveness-check",
                         "Switch is not exhaustive.");
              t->judged = true;
            }
          }
        }
      }
      unmodeled(c);
      /* ここで導入される名前は束縛しないので、以後の識別子は判定しない。 */
      if (is(t, "switch") || (is(t, "catch") && is(name, "(")) ||
          (is(t, "for") && (is(name->child, "const") || is(name->child, "let") || is(name->child, "var"))))
        c->opaque_names = true;
      if (is(name, "(")) {
        if (p->lint && (p->misused_promises || p->unnecessary_condition) && is(t, "for"))
          nested(c, t, name->next);
        else if (p->lint)
          nested(c, name->child, NULL);
        name = name->next;
      }
      t = name;
      continue;
    }
    if (is(t, "case") || is(t, "default")) {
      unmodeled(c);
      unsigned q = 0;
      Token *colon = t->next;
      for (; more(colon, end); colon = colon->next) {
        if (is(colon, "?"))
          q++;
        else if (is(colon, ":")) {
          if (!q)
            break;
          q--;
        }
      }
      t = is(colon, ":") ? colon->next : end;
      continue;
    }
    Token *stop = statement_end(t, end);
    if (is(t, "debugger")) {
      if (p->debugger)
        diagnostic(c, t, 0, "no-debugger", "Unexpected debugger statement.");
      t = name;
      continue;
    }
    if (!p->lint && ambient && !outer->depth && is(t, "var") && name->kind == WORD && is(name->next, ":")) {
      Token *start = name->next->next;
      if (type_delimiter(start, stop, "=") != stop || type_delimiter(start, stop, ",") != stop)
        return decline(c);
      Type type = annotation(c, start, stop);
      Binding *var = type ? bind(c, name, type, false, true) : NULL;
      if (!var)
        return decline(c);
      var->declared = true;
    } else if (p->lint && is(t, "var")) {
      if (c->depth != 1 && c->block != c->function_body)
        decline(c);
      for (Token *item = name; more(item, stop);) {
        Token *comma = type_delimiter(item, stop, ",");
        Token *init = type_delimiter(item, comma, "=");
        if (item->kind != WORD || (item->next != init && !is(item->next, ":")) || more(init, comma)) {
          decline(c);
          nested(c, item, stop);
          break;
        }
        Type type = is(item->next, ":") ? annotation(c, item->next->next, init) : BAD;
        Binding *var = bind(c, item, type, false, true);
        if (var)
          var->declared = is(item->next, ":");
        item = comma == stop ? stop : comma->next;
      }
    } else if (p->lint && p->disposable && is(t, "await") && is(name, "using") &&
               name->next->kind == WORD && is(name->next->next, "=")) {
      Token *init = name->next->next->next;
      Type resource = expression(c, init, stop);
      nested(c, init, stop);
      bind(c, name->next, resource, false, false);
    } else if (p->lint && (is(t, "const") || is(t, "let")) && name->kind == WORD &&
               more(type_delimiter(name, stop, ","), stop)) {
      for (Token *item = name; more(item, stop);) {
        Token *comma = type_delimiter(item, stop, ",");
        Token *colon = is(item->next, "!") ? item->next->next : item->next;
        Token *init = is(colon, ":") ? type_delimiter(colon, comma, "=") : find(item, comma, "=");
        Type expected = is(colon, ":") ? annotation(c, colon->next, init) : BAD;
        Type actual = is(init, "=") ? expression(c, init->next, comma) : BAD;
        if (is(init, "="))
          nested(c, init->next, comma);
        if (item->kind == WORD)
          bind(c, item, expected ? expected : actual, false, is(t, "let"));
        item = comma == stop ? stop : comma->next;
      }
    } else if (is(t, "const") || is(t, "let")) {
      Token *init = is(name->next, ":") ? type_delimiter(name->next, stop, "=") : find(name, stop, "=");
      bool unique = is(t, "const") && is(name->next, ":") && is(name->next->next, "unique") &&
                    is(name->next->next->next, "symbol") && name->next->next->next->next == init;
      bool registry = !p->lint && !ambient && is(t, "const") && (unique || name->next == init) &&
                      is(init, "=") && registry_symbol(c, init->next, stop);
      Token *colon = p->lint && is(name->next, "!") ? name->next->next : name->next;
      Type expected = unique && p->lint ? SYMBOL_TYPE : BAD;
      if (registry || (!p->lint && ambient && unique && init == stop)) {
        /* Unique symbol identity belongs to the declaration, even when
           two calls use identical registry keys. Reserve a disjoint range. */
        expected = registry_symbol_type(c, name);
      } else if (!expected && is(colon, ":"))
        expected = annotation(c, colon->next, init);
      if (p->lint && expected && is(init, "=") && is(init->next, "async") && is(init->next->next, "(") &&
          is(init->next->next->child, "{") && c->ir->projections[expected]) {
        Projection *p = c->ir->projections[expected];
        Token *sig = p->decl->child;
        if (is(p->decl, "{") && is(sig, "(") && is(sig->next, ":") && is(sig->child->next, ":") &&
            !more(find(sig->next, NULL, "("), NULL)) {
          Context local = *c;
          local.env = p->env;
          local.origin = p->owner;
          Token *ret = sig->next->next;
          Type signature = function(&local, sig, ret, field_end(ret), false, true);
          if (signature)
            expected = signature;
        }
      }
      if (!p->lint && is(t, "const") && is(name, "[") && name->next == init && is(init, "=")) {
        Type tuple = expression(c, init->next, stop);
        bind_tuple(c, name, tuple, init->next, stop);
        t = after(stop);
        continue;
      }
      if (p->lint && is(name, "[") && name->next == init && is(init, "=")) {
        Type tuple = expression(c, init->next, stop);
        nested(c, init->next, stop);
        unsigned index = 0;
        for (Token *slot = name->child; more(slot, NULL); slot = find(slot, NULL, ",")->next)
          bind(c, slot, tuple_slot(c, tuple, index++, 0), false, is(t, "let"));
        t = after(stop);
        continue;
      }
      if (is(name, "{") && name->next == init && is(init, "=")) {
        Token *fallback = init->next->next;
        bool empty_default = p->lint && (is(fallback, "||") || is(fallback, "??")) &&
                             is(fallback->next, "{") && !more(fallback->next->child, NULL) && !more(fallback->next->next, stop);
        Type src = expression(c, init->next, empty_default ? fallback : stop);
        if (p->lint) {
          nested(c, init->next, stop);
          for (Token *field = name->child; more(field, NULL); field = find(field, NULL, ",")->next) {
            Token *var = is(field->next, ":") ? field->next->next : field;
            if (is(field, "...") && field->next->kind == WORD && !more(field->next->next, NULL)) {
              bind(c, field->next, src && promise_flags(c->ir, src, 0) == COMPUTED ? OBJECT : BAD, false, false);
              break;
            }
            Type member = projected_member(c, src, field, 0);
            bind(c, var, member, false, false);
          }
        } else
          destructure(c, name, src);
        t = after(stop);
        continue;
      }
      if (name->kind != WORD || (!is(name->next, ":") && name->next != init))
        unmodeled(c);
      Type actual = BAD;
      if (is(init, "=")) {
        Context initializer = *c;
        initializer.arrow_site = init->next;
        initializer.arrow_type = expected;
        if (p->lint && name->kind == WORD && is(init->next, "async") && is(init->next->next, "(") &&
            is(init->next->next->next, "=>") && is(init->next->next->next->next, "{") &&
            init->next->next->next->next->next == stop && !expected && mentions(init->next, stop, name))
          bind(&initializer, name, callable(c, container(c, PROMISE, UNKNOWN), NULL, 0), false, false);
        if (p->lint && is(t, "const") && !expected && is(init->next, "{") &&
            init->next->next == stop && mentions(init->next->child, NULL, name))
          bind(&initializer, name, recursive_methods(c, init->next), false, false);
        if (p->lint && expected) {
          initializer.callback = expected;
          if (is(init->next, "(") && is(init->next->next, "=>") && c->ir->projections[expected]) {
            Token *body = init->next->next->next;
            if (is(body, "async"))
              body = body->next;
            if (is(body, "(") && is(body->next, "=>"))
              initializer.callback = factory_context(c, expected);
          }
        }
        Token *value = init->next;
        if (!p->lint && tagged(c->ir, expected, SET) && is(value, "new") && builtin_name(c, value->next, "Set") &&
            !lookup(c, "Set", false) && !lexical_declaration(c, value->next) && is(value->next->next, "(") &&
            !more(value->next->next->child, NULL) && value->next->next->next == stop)
          actual = expected;
        else if (!p->lint && c->ir->kinds[expected] == PULSEC_TK_ARRAY && is(value, "[") &&
            !more(value->child, NULL) && value->next == stop)
          actual = container(c, 0, NEVER);
        else if (!p->lint && value->kind == TEMPLATE && value->next == stop && c->ir->strings[expected])
          actual = template_type(c, value, false, expected);
        else if (registry)
          actual = expected;
        else if (!p->lint && is(t, "const") && name->next == init && is(value, "{") && is(value->next, "as") &&
            is(value->next->next, "const") && value->next->next->next == stop) {
          actual = const_fields(c, value);
        } else
          actual = expression(&initializer, value, stop);
        if (p->lint) {
          Context inside = *c;
          inside.callback = initializer.callback;
          if (name->kind == WORD && (expected || actual))
            bind(&inside, name, expected ? expected : actual, false, false);
          Token *hint = name->next->next;
          if (is(name->next, ":") && is(hint, "ProxyHandler") && !lookup(c, hint->text, true) &&
              is(hint->next, "<") && is(init->next, "{")) {
            Token *arg = hint->next->next;
            nested_call(&inside, init->next->child, NULL, annotation(c, arg, type_delimiter(arg, init, ">")), false);
          } else
            nested(&inside, init->next, stop);
        }
        if (!p->lint && c->ir->enum_base[expected] == NUMBER_TYPE && actual == NUMBER_TYPE &&
            value->kind == NUMBER && value->next == stop)
          actual = enum_number(c->ir, expected, value);
        if (!p->lint && c->ir->kinds[expected] == PULSEC_TK_LITERAL && !c->ir->strings[expected] &&
            !more(init->next->next, stop) && (init->next->kind == NUMBER || is(init->next, "true") || is(init->next, "false")))
          actual = scalar_literal(c, init->next);
        if (!p->lint && c->ir->kinds[expected] == PULSEC_TK_LITERAL && is(value, "-") &&
            value->next->kind == NUMBER && value->next->next == stop)
          actual = negative_literal(c, value->next);
        if (c->ir->literals[expected] && init->next->kind == STRING && !more(init->next->next, stop))
          actual = literal_type(c, init->next, NULL);
        if (!p->lint && expected == NEVER && init->next->next == stop &&
            ((actual == NUMBER_TYPE && init->next->kind == NUMBER && strlen(init->next->text) <= 15 &&
              (init->next->text[0] != '0' || !init->next->text[1]) &&
              !init->next->text[strspn(init->next->text, "0123456789")]) ||
             (actual == STR && init->next->kind == STRING && init->next->text[0] == '"' &&
              !strchr(init->next->text, '\\'))) && !assignable(c->ir, actual, NEVER))
          diagnostic(c, name, 2322, NULL, format(&c->m->arena, "Type '%s' is not assignable to type 'never'.", init->next->text));
        else if (expected)
          check(c, name, actual, expected);
      } else if (!ambient || !expected) {
        if (p->lint || outer->depth || exported_decl || !is(t, "let") ||
            !(expected == TEXT_ENCODER || tagged(c->ir, expected, INTL_SEGMENTER)) ||
            !guarded_service(c, name, stop, end))
          unmodeled(c);
      }
      if (p->lint && p->misused_promises && is(init, "=")) {
        if ((expected && c->ir->kinds[expected] == PULSEC_TK_FUNCTION) ||
            (actual && c->ir->kinds[actual] == PULSEC_TK_FUNCTION)) {
          bool handled_var = false;
          if (expected && c->ir->kinds[expected] == PULSEC_TK_FUNCTION &&
              init->next->kind == WORD && init->next->next == stop && !c->opaque_names) {
            Binding *rhs = lookup(c, init->next->text, false);
            bool rhs_overloaded = rhs && rhs->overloaded;
            if (rhs && !rhs_overloaded)
              for (Binding *other = rhs->next; other; other = other->next)
                if (eq(other->name, init->next->text)) {
                  rhs_overloaded = true;
                  break;
                }
            if (rhs && !rhs_overloaded && rhs->type && c->ir->kinds[rhs->type] == PULSEC_TK_FUNCTION) {
              Type expected_ret = returns(c->ir, expected);
              if (expected_ret && expected_ret != ANY && expected_ret != UNKNOWN) {
                Type ret = returns(c->ir, rhs->type);
                unsigned rmask = 0;
                if (ret == VOID || c->ir->kinds[ret] == PULSEC_TK_PRIM || c->ir->kinds[ret] == PULSEC_TK_LITERAL)
                  rmask = ARM_PRIMITIVE;
                else if (is_nullish_type(ret))
                  rmask = ARM_NULLISH;
                else if (ret) {
                  unsigned fl = promise_flags(c->ir, ret, 0);
                  if (fl & INCOMPLETE)
                    rmask = ARM_UNSURE;
                  else if (fl & THENABLE)
                    rmask = c->ir->kinds[ret] == PULSEC_TK_UNION ? ARM_UNSURE : ARM_THENABLE;
                  else
                    rmask = ARM_PLAIN;
                }
                unsigned v = void_return_verdict(expected_ret == VOID, rmask);
                if (v == SITE_REPORT) {
                  diagnostic(c, init->next, 0, "no-misused-promises",
                             "Promise-returning function provided to variable where a void return was expected.");
                  handled_var = true;
                } else if (v == SITE_CLEAN) {
                  handled_var = true;
                }
              }
            }
          }
          if (!handled_var)
            decline(c);
        }
      }
      Binding *var = bind(c, name, expected ? expected : actual, false, is(t, "let"));
      if (var) {
        var->declared = var->annotated = is(colon, ":");
        if (!p->lint && is(t, "const") && name->next == init && is(init, "=") &&
            init->next->kind == STRING && init->next->next == stop)
          var->literal = init->next;
        /* In a direct truthiness guard the falsy left operand of a
           conjunction cannot have supplied this immutable value. */
        if (p->lint && is(t, "const") && name->next == init && is(init, "=") && init->next->kind == WORD &&
            is(init->next->next, "&&") && is(init->next->next->next, "new") &&
            c->ir->kinds[actual] == PULSEC_TK_UNION) {
          Token *ctor = init->next->next->next->next, *args = ctor->next;
          if (is(args, "<"))
            args = type_delimiter(args->next, stop, ">")->next;
          Type rhs = c->ir->elements[c->ir->a[actual] + 1];
          if (ctor->kind == WORD && is(args, "(") && args->next == stop &&
              (c->ir->projections[rhs] || (c->ir->kinds[rhs] == PULSEC_TK_NOMINAL && c->ir->a[rhs] == SET)))
            var->truthy = rhs;
        }
        var->fixed_key = p->lint && is(t, "const") && name->next == init && is(init, "=") &&
                         init->next->kind == STRING && init->next->next == stop;
      }
      if (p->lint && var && is(t, "const") && name->next == init && is(init, "=") &&
          is(init->next, "[") && !more(init->next->child, NULL) && init->next->next == stop && is(stop, ";"))
        var->declaration = name;
      if (!exported_decl)
        track_usage(c, var, name, false);
    } else if (is(t, "return")) {
      if (c->saw_return)
        *c->saw_return = true;
      if (!c->in_function)
        unmodeled(c);
      if (p->lint) {
        if (p->misused_promises && more(name, stop)) {
          if (c->result && c->ir->kinds[c->result] == PULSEC_TK_FUNCTION)
            decline(c);
          else if (name->kind == WORD && name->next == stop) {
            Binding *rb = lookup(c, name->text, false);
            if (!rb || !rb->type || c->ir->kinds[rb->type] == PULSEC_TK_FUNCTION)
              decline(c);
          }
        }
        Context hint = *c;
        hint.callback = c->result;
        nested(&hint, name, stop);
      }
      if (!p->lint || c->inferred) {
        Type value;
        if (!p->lint && is(name, "[") && name->next == stop && fixed_tuple_target(c->ir, c->result, 0))
          value = mentions(name->child, NULL, &(Token){.text = "{"}) || mentions(name->child, NULL, &(Token){.text = "["})
                    ? decline(c) : tuple_argument(c, name);
        else if (!p->lint && c->ir->kinds[c->result] == PULSEC_TK_UNION && name->next == stop &&
                 (name->kind == NUMBER || name->kind == STRING))
          value = name->kind == STRING ? literal_type(c, name, NULL) : scalar_literal(c, name);
        else if (!p->lint && c->ir->kinds[c->result] == PULSEC_TK_UNION && is(name, "-") &&
                 name->next->kind == NUMBER && name->next->next == stop)
          value = negative_literal(c, name->next);
        else if (!p->lint && c->ir->kinds[c->result] == PULSEC_TK_ARRAY && is(name, "[") &&
            !more(name->child, NULL) && name->next == stop)
          value = container(c, 0, NEVER);
        else if (!p->lint && name->kind == TEMPLATE && name->next == stop && c->ir->strings[c->result])
          value = template_type(c, name, false, c->result);
        else if (!p->lint && tagged(c->ir, c->result, OPEN_REST) && is(name, "(") && is(name->child, "...") &&
            is(name->next, "=>"))
          value = variadic_arrow(c, name, stop);
        else {
          Context ret = *c;
          ret.arrow_site = name;
          ret.arrow_type = c->inferred ? c->return_hint : c->result;
          if (!p->lint && is(name, "{") && name->next == stop && c->ir->kinds[c->result] == PULSEC_TK_RECORD)
            ret.context_object = name;
          if (!p->lint && name->kind == WORD && is(name->next, "(") && name->next->next == stop &&
              c->ir->kinds[c->result] == PULSEC_TK_RECORD)
            ret.return_call = name->next;
          value = more(name, stop) ? expression(&ret, name, stop)
                                   : c->result && c->result != VOID && !c->inferred ? UNDEFINED : VOID;
        }
        if (c->async && thenable(c->ir, value, 0))
          value = c->ir->kinds[value] == PULSEC_TK_NOMINAL ? awaited(c, value, 0) : unmodeled(c);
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
    } else if (is(t, "break") || is(t, "continue")) {
      if ((!c->loop && !(c->in_switch && is(t, "break"))) || more(name, stop))
        unmodeled(c);
    } else if (is(t, "throw") && !p->lint) {
      if (!expression(c, name, stop))
        decline(c);
      exits = true;
    } else if (is(t, "throw") || exported_decl) {
      if (is(t, "throw"))
        exits = true;
      unmodeled(c);
      if (p->lint)
        nested(c, t, stop);
    } else if (p->lint) {
      if (is(name, ".") && is(name->next->next, "="))
        fresh_collection(c, t, stop, end);
      if (is(name, "=")) {
        Binding *var = lookup(c, t->text, false);
        if (p->misused_promises && (!var || !var->type || c->ir->kinds[var->type] == PULSEC_TK_FUNCTION ||
                                    c->ir->kinds[var->type] == PULSEC_TK_UNION ||
                                    var->type == ANY || var->type == UNKNOWN))
          decline(c);
        if (var && var->mutable && !var->declared) {
          Type value = expression(c, name->next, stop);
          Binding *write = bind(c, t, value, false, true);
          if (write)
            write->variable = var->variable;
        }
      }
      if (p->floating && floating(c, t, stop))
        diagnostic(c, t, 0, "no-floating-promises", "Handle this promise or explicitly discard it with void.");
      nested(c, t, stop);
      apply_predicate(c, t, stop, true);
    } else if ((is(name, ".") && is(name->next->next, "=")) || (is(name, "[") && is(name->next, "="))) {
      Binding *base = lookup(c, t->text, false);
      Token *op = is(name, ".") ? name->next->next : name->next;
      Type target = BAD;
      bool readonly_event = false;
      if (base && c->usage)
        base->read = true;
      if (base && is(name, ".")) {
        if (refined_property(c, base, name->next))
          decline(c);
        if (c->ir->prototype[base->type] && is(name->next, "prototype"))
          target = ANY;
        else if (readonly_event_field(c->ir, base->type, name->next->text)) {
          readonly_event = true;
          target = property_type(c, base->type, name->next->text, false);
          diagnostic(c, name->next, 2540, NULL, format(&c->m->arena,
                     "Cannot assign to '%s' because it is a read-only property.", name->next->text));
        } else
          target = property_type(c, base->type, name->next->text, true);
      } else if (base && c->ir->kinds[base->type] == PULSEC_TK_ARRAY &&
                 !(c->ir->flags[base->type] & PULSEC_FLAG_READONLY)) {
        if (expression(c, name->child, NULL) == NUMBER_TYPE)
          target = c->ir->a[base->type];
      } else if (base && (base->type == ANY || c->ir->open_records[base->type] || (c->ir->kinds[base->type] == PULSEC_TK_RECORD &&
                 c->ir->b[base->type] && c->ir->keys[c->ir->a[base->type]] == PULSEC_KEY_INDEX_STRING)))
        target = expression(c, t, op);
      Token *rhs = op->next;
      Type value = c->ir->kinds[target] == PULSEC_TK_ARRAY && is(rhs, "[") && !more(rhs->child, NULL) && rhs->next == stop
                     ? container(c, 0, NEVER) : expression(c, rhs, stop);
      if (base && is(name, "[") && tagged(c->ir, base->type, ROW_PARAM)) {
        target = expression(c, t, op);
        if (value != ANY)
          decline(c);
      }
      Type field = without_undefined(c->ir, target);
      if (readonly_event) {
        if (!value || !target || !assignable(c->ir, value, target))
          decline(c);
      } else if (is(name, ".") && rhs->next == stop && (is(rhs, "true") || is(rhs, "false")) &&
          boolean_literal(c->ir, field)) {
        value = scalar_literal(c, rhs);
        if (value && !assignable(c->ir, value, target))
          diagnostic(c, t, 2322, NULL, format(&c->m->arena, "Type '%s' is not assignable to type '%s'.",
                                             rhs->text, c->ir->names[field]));
      } else
        check(c, t, value, target);
    } else if (is(name, "+=") || is(name, "-=") || is(name, "*=") || is(name, "/=") || is(name, "%=") ||
               (!c->project->lint && is(name, "^="))) {
      Binding *b = lookup(c, t->text, false);
      Type rhs = expression(c, name->next, stop);
      bool string_add = b && b->type == STR && is(name, "+=") && rhs >= BOOLEAN && rhs <= STR;
      if (!b || !b->mutable || (!string_add && !((b->type == NUMBER_TYPE || b->type == BIGINT) && rhs == b->type)))
        decline(c);
    } else if (is(name, "=")) {
      Binding *b = lookup(c, t->text, false);
      if (!b || !b->mutable)
        decline(c);
      else
        check(c, t, expression(c, name->next, stop), b->type);
    } else if (is(t, "JSON") && is(name, ".") && is(name->next, "parse") &&
               is(name->next->next, "(") && name->next->next->next == stop &&
               !lookup(c, t->text, false) && !type_owner(c->origin, t) && !lexical_declaration(c, t)) {
      /* The result is discarded. Do not introduce a dynamic value into the IR. */
      Type arg[1];
      unsigned count;
      if (!arguments(c, name->next->next, arg, &count, 1) || count != 1 || !assignable(c->ir, arg[0], STR))
        decline(c);
    } else if (!expression(c, t, stop))
      decline(c);
    if (stop == t) {
      decline(c);
      break;
    }
    t = after(stop);
  }
  if (out)
    *out = c->env;
  return exits;
}
static bool branch(Context *context, Token *body, Token *end, Binding **out) {
  if (context->project->lint && is(body, "{"))
    return block_statements(context, body->child, NULL, out);
  return block_statements(context, body, end, out);
}
static bool statements(Context *outer, Token *t, Token *end) {
  return block_statements(outer, t, end, NULL);
}
/* Imports are tracked consecutively in reverse declaration order. For
   a wholly unused multi-import the diagnostic belongs to the keyword. */
static void unused_diagnostics(Context *c, Binding *first) {
  while (first) {
    Token *keyword = first->import_keyword;
    Binding *end = first->tracked;
    bool used = first->read;
    while (keyword && end && end->import_keyword == keyword) {
      used |= end->read;
      end = end->tracked;
    }
    if (keyword && first->tracked != end && !used)
      diagnostic(c, keyword, 6192, NULL, "All imports in import declaration are unused.");
    else {
      for (Binding *b = first; b != end; b = b->tracked) {
        if (b->read)
          continue;
        bool type = keyword ? is(keyword->next, "type") : b->alias;
        diagnostic(c, b->declaration, type ? 6196 : 6133, NULL,
                   format(&c->m->arena, type ? "'%s' is declared but never used." :
                          "'%s' is declared but its value is never read.", b->name));
      }
    }
    first = end;
  }
}

static bool unsupported_reference(const Project *p, Module *m) {
  const char *ref = strstr(m->source, "<reference ");
  if (!ref)
    return false;
  const char dom[] = "<reference lib=\"dom\" />";
  return !m->declaration || p->no_dom || strncmp(ref, dom, sizeof(dom) - 1) ||
         strstr(ref + sizeof(dom) - 1, "<reference ");
}

static void check_module(const Project *p, Module *m, Arena *scratch, IR *ir) {
  if (m->syntax_error)
    return;
  if (!p->lint && (m->unresolved ||
                   strstr(m->source, "@ts-nocheck") || unsupported_reference(p, m)))
    m->unsupported = true;
  /* skipLibCheck affects declaration diagnostics only. Discovery and
     parsing have already run, and imports still lower at the use site. */
  if (!p->lint && p->skip_lib_check && m->declaration && m->is_module) {
    for (Token *t = m->tokens; more(t, NULL); t = t->next)
      if (is(t, "declare") && (is(t->next, "global") || is(t->next, "module")))
        m->unsupported = true;
    return;
  }
  if (p->lint && !(p->typed || p->floating || p->await_thenable || p->misused_promises || p->switch_exhaustiveness || p->unnecessary_condition) &&
      !strstr(m->source, "debugger"))
    return;
  Context c = {.project = p, .m = m, .origin = m, .scratch = scratch, .ir = ir};
  /* Only the builtin prefix is live. Local entries start zeroed in scratch. */
  c.ir->count = FIRST_LOCAL;
  c.ir->visit_limit = 4 * LIMIT;
  if (!p->lint)
    index_functions(&c, NULL);
  c.ir->strings[STR] = true;
#define COPY_PREFIX(field) memcpy(c.ir->field, library.field, FIRST_LOCAL * sizeof(library.field[0]))
  COPY_PREFIX(kinds);
  COPY_PREFIX(b);
  COPY_PREFIX(masks);
  COPY_PREFIX(names);
#undef COPY_PREFIX
  for (Type i = DATE; i < FIRST_LOCAL; i++) {
    if (i == PARAM || i == FALSE_TYPE || i == TRUE_TYPE)
      continue;
    c.ir->kinds[i] = PULSEC_TK_NOMINAL;
    c.ir->a[i] = i;
    c.ir->b[i] = PULSEC_INVALID_ID;
  }
  Binding *usage = NULL;
  if (!p->lint && !p->unsupported_config && (p->unused_locals || p->unused_parameters))
    c.usage = &usage;
  if (p->root_dir || p->consistent_case) {
    for (Edge *e = m->edges; e; e = e->next) {
      if (!e->target)
        continue;
      bool outside = p->root_dir && !e->target->declaration &&
                     strncmp(e->target->path, p->root_dir, strlen(p->root_dir));
      if (!outside && !e->case_path)
        continue;
      Token *path = m->tokens;
      while (more(path, NULL) && path->start != e->start)
        path = path->next;
      if (path->kind != STRING || (e->case_path && (outside || e->target->incoming != 1 || m->unsupported)))
        decline(&c);
      else if (e->case_path)
        diagnostic(&c, path, 1149, NULL, format(&m->arena,
            "File name '%s' differs from already included file name '%s' only in casing.\n"
            "  The file is in the program because:\n    Matched by default include pattern '**/*'\n"
            "    Imported via %s from file '%s'", e->case_path, e->target->path, path->text, m->path));
      else
        diagnostic(&c, path, 6059, NULL, format(&m->arena,
            "File '%s' is not under 'rootDir' '%.*s'. 'rootDir' is expected to contain all source files.",
            e->target->path, (int)strlen(p->root_dir) - 1, p->root_dir));
    }
  }
  if (p->lint && p->misused_promises && m->path) {
    size_t plen = strlen(m->path);
    if (plen >= 4 && eq(m->path + plen - 4, ".tsx"))
      decline(&c);
  }
  statements(&c, m->tokens, NULL);
  /* 走査が届かなかった条件式やawaitがあれば、指摘漏れを避けてTSの実装へ戻す。 */
  for (TokenRef *site = m->sites; site; site = site->next) {
    Token *t = site->token, *next = t->next;
    bool need_uc = p->unnecessary_condition && !p->loose_null;
    bool need = is(t, "await") ? p->await_thenable :
                is(t, "switch") ? p->switch_exhaustiveness :
                (is(t, "?" "?") || is(t, "?.")) ? need_uc :
                (is(t, "!") || is(t, "...")) ? p->misused_promises :
                (p->misused_promises || need_uc);
    if (t->judged || !need)
      continue;
    /* 省略可能を表す`?`と、非nullアサーションの`!`。 */
    if (is(t, "?") && (!more(next, NULL) || is(next, ":") || is(next, ",") || is(next, ")") || is(next, ";") ||
                       is(next, "=")))
      continue;
    if (is(t, "!") && (!more(next, NULL) || is(next, ".") || is(next, "?.") || is(next, ":") || is(next, ";") ||
                       is(next, ",") || is(next, "=") || is(next, ")")))
      continue;
    decline(&c);
  }
  if (!factory_contracts(&c))
    decline(&c);
  for (PendingBound *b = c.ir->bounds; b; b = b->next)
    if (c.ir->incomplete[b->value] || c.ir->incomplete[b->bound] || !satisfies_bound(c.ir, b->value, b->bound))
      decline(&c);
  if (!m->unsupported)
    unused_diagnostics(&c, usage);
  if (!p->lint && m->directives) {
    Report **cursor = &m->reports;
    for (Directive *d = m->directives; d; d = d->next) {
      if (!d->target)
        continue;
      while (*cursor && (*cursor)->at->line < d->target)
        cursor = &(*cursor)->next;
      while (*cursor && (*cursor)->at->line == d->target) {
        d->used = true;
        *cursor = (*cursor)->next;
      }
    }
    if (!m->unsupported && !p->unsupported_config) {
      cursor = &m->reports;
      for (Directive *d = m->directives; d; d = d->next) {
        if (!d->expect || d->used)
          continue;
        while (*cursor && (*cursor)->at->start < d->at.start)
          cursor = &(*cursor)->next;
        Report *unused = NEW(&m->arena, Report);
        *unused = (Report){&d->at, 2578, NULL, "Unused '@ts-expect-error' directive.", *cursor};
        *cursor = unused;
      }
    }
  }
}

void legacy_check_module(Project *p, Module *m, Arena *arena, struct LegacyIR **workspace) {
  Arena scratch = {0};
  if (!*workspace)
    *workspace = NEW(arena, IR);
  IR *ir = *workspace;
  check_module(p, m, &scratch, ir);
  /* ワーカー内で領域を再利用する。型・要素・プロパティの添字は単調に増える。 */
  uint32_t used = ir->count;
  if (used < ir->ne)
    used = ir->ne;
  if (used < ir->np)
    used = ir->np;
#define CLEAR(field) memset(ir->field, 0, used * sizeof(ir->field[0]))
  CLEAR(kinds); CLEAR(flags); CLEAR(prop_flags); CLEAR(masks);
  CLEAR(a); CLEAR(b); CLEAR(elements); CLEAR(keys);
  CLEAR(props); CLEAR(names); CLEAR(key_names); CLEAR(protocol);
  CLEAR(constructor_signature); CLEAR(weak_key); CLEAR(weak_value); CLEAR(css_mapping);
  CLEAR(indexed_fields); CLEAR(constructor_arg); CLEAR(array_input); CLEAR(mapped_from);
  CLEAR(constraint); CLEAR(prefix); CLEAR(suffix); CLEAR(overload);
  CLEAR(narrowed); CLEAR(assertion); CLEAR(const_object); CLEAR(deferred);
  CLEAR(indexed_slot); CLEAR(generic); CLEAR(receiver_target); CLEAR(owner);
  CLEAR(slots); CLEAR(strings); CLEAR(literals); CLEAR(array_guard);
  CLEAR(space); CLEAR(constructor); CLEAR(prototype); CLEAR(rest);
  CLEAR(classes); CLEAR(projections); CLEAR(aliases); CLEAR(omissions);
  CLEAR(modifier); CLEAR(optional); CLEAR(promise_flags); CLEAR(interfaces);
  CLEAR(pending); CLEAR(polymorphic); CLEAR(parameter_tuple); CLEAR(private_fields);
  CLEAR(open_records); CLEAR(conditional_arms); CLEAR(mapped_array); CLEAR(projected_bound);
  CLEAR(variadic_items); CLEAR(incomplete); CLEAR(enum_object); CLEAR(enum_decl);
  CLEAR(enum_value); CLEAR(promise_contract); CLEAR(enum_base); CLEAR(enum_owner);
  CLEAR(static_fields); CLEAR(base_record); CLEAR(event_fields); CLEAR(omitted_event);
#undef CLEAR
  ir->count = ir->ne = ir->np = ir->visits = ir->visit_limit = 0;
  ir->error_options = ir->template_strings = 0;
  ir->namespaces = NULL;
  ir->bounds = NULL;
  ir->factory_bounds = NULL;
#define CLEAR_TABLE(field) memset(ir->field, 0, sizeof(ir->field))
  CLEAR_TABLE(instances); CLEAR_TABLE(indices); CLEAR_TABLE(flat_arrays);
  CLEAR_TABLE(mappings); CLEAR_TABLE(sources); CLEAR_TABLE(values); CLEAR_TABLE(forwards);
#undef CLEAR_TABLE
  release(&scratch);
}
