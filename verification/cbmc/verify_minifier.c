#include <assert.h>
#include <stdint.h>
#include <stdlib.h>

#define TMT_SCALAR_SCANS 1
#ifdef MIN_VERIFY_SCOPE
/* The scope proofs give the tables enough room, so no path allocates; sym_ht_grow has a proof of its own.
 * Failing here keeps the checker from exploring growth it can never reach. */
#include <string.h>
static int p_memcmp(const void *a, const void *b, size_t n) {
  for (size_t i = 0; i < n; i++) {
    if (((const uint8_t *)a)[i] != ((const uint8_t *)b)[i]) return ((const uint8_t *)a)[i] < ((const uint8_t *)b)[i] ? -1 : 1;
  }
  return 0;
}
#define memcmp(a, b, n) p_memcmp(a, b, n)
#define malloc(n) ((void)(n), (void *)NULL)
#define realloc(p, n) ((void)(p), (void)(n), (void *)NULL)
#include "minifier.c"
#undef memcmp
#undef malloc
#undef realloc
#else
#include "minifier.c"
#endif

void proof_min_buf_lifecycle(void) {
  tmt_min_buf_t b;
  tmt_min_buf_init(&b);

  uint8_t chunk[4];
  for (uint32_t i = 0; i < 4U; i++) {
    chunk[i] = (uint8_t)('a' + i);
  }

  for (uint32_t step = 0; step < 3U; step++) {
    uint32_t n;
    __CPROVER_assume(n <= 4U);
    size_t prev_len = b.len;
    bool ok = tmt_min_buf_append(&b, chunk, n);
    if (ok) {
      assert(!b.oom);
      assert(b.len == prev_len + n);
      assert(b.len <= b.cap);
    } else {
      assert(b.oom);
    }
  }

  /* Test overflow guard on huge extra request */
  size_t huge = SIZE_MAX - b.len + 1U;
  if (b.len > 0) {
    bool ok_huge = tmt_min_buf_reserve(&b, huge);
    assert(!ok_huge);
    assert(b.oom);
  }

  tmt_min_buf_free(&b);
  assert(b.data == NULL);
  assert(b.len == 0);
  assert(b.cap == 0);
}

#ifdef MIN_VERIFY_SCOPE
/* Bounded scope tree: scope 1 is in scope 0; scope 2 is in scope 1 (nested) or in scope 0 (sibling). */
#define P_SCOPES 3U
/* Two families of runs, so that each stays small: lexical declarations of two names (P_VARS 0), and lexical and `var`
 * declarations of one name (P_VARS 1). */
#ifndef P_VARS
#define P_VARS 0
#endif
#if P_VARS
#define P_NAMES 1U
#else
#define P_NAMES 2U
#endif
#ifndef P_DECLS
#define P_DECLS 3U
#endif
static const uint8_t p_names[2] = { 'a', 'b' };

static void push_scope_tree(min_scope_ctx_t *sc, const int32_t parent[P_SCOPES], const bool is_fn[P_SCOPES]) {
  for (uint32_t i = 0; i < P_SCOPES; i++) assert(scope_push(sc, parent[i], is_fn[i]) == (int32_t)i);
}

/* Any P_DECLS declarations (scope, name, `var` or not, pinned or not), then any lookup. The loops over fixed values
 * with an `if` on the arbitrary one keep hashes and table slots constants for the checker. */
static void check_shadowing(int32_t parent2, bool fn1, bool fn2) {
  const int32_t parent[P_SCOPES] = { -1, 0, parent2 };
  const bool is_fn[P_SCOPES] = { true, fn1, fn2 };
  bool declared[P_SCOPES][P_NAMES] = { 0 };
  min_scope_t scopes[P_SCOPES];
  min_sym_t syms[P_DECLS];
  sym_ht_slot_t slots[8] = { { 0, 0, -1 }, { 0, 0, -1 }, { 0, 0, -1 }, { 0, 0, -1 },
                             { 0, 0, -1 }, { 0, 0, -1 }, { 0, 0, -1 }, { 0, 0, -1 } };
  min_scope_ctx_t sc = { 0 };
  sc.scopes = scopes;
  sc.scope_cap = P_SCOPES;
  sc.syms = syms;
  sc.sym_cap = P_DECLS;
  sc.sym_ht = slots;
  sc.sym_ht_cap = 8U;
  push_scope_tree(&sc, parent, is_fn);

  for (uint32_t k = 0; k < P_DECLS; k++) {
    uint8_t pick_at, pick_name;
    bool pick_var, pinned;
    __CPROVER_assume(pick_at < P_SCOPES && pick_name < P_NAMES && (P_VARS || !pick_var));
    for (uint32_t at = 0; at < P_SCOPES; at++) {
      for (uint32_t name = 0; name < P_NAMES; name++) {
        for (uint32_t var = 0; var < 1U + P_VARS; var++) {
          if (pick_at != at || pick_name != name || pick_var != (var != 0U)) continue;
          uint32_t home = at;
          while (var != 0U && home > 0U && !is_fn[home]) home = (uint32_t)parent[home];
          int32_t id = scope_declare_impl(&sc, p_names, (int32_t)at, &p_names[name], name, 1U, false, var != 0U, pinned);
          assert(id >= 0 && !sc.oom);
          assert(sc.syms[id].scope_id == (int32_t)home);
          declared[home][name] = true;
        }
      }
    }
  }

  for (uint32_t use = 0; use < P_SCOPES; use++) {
    for (uint32_t name = 0; name < P_NAMES; name++) {
      int32_t expect = (int32_t)use;
      for (uint32_t up = 0; up < P_SCOPES; up++) {
        if (expect >= 0 && !declared[expect][name]) expect = parent[expect];
      }
      int32_t got = scope_lookup_bytes(&sc, p_names, (int32_t)use, fnv1a_bytes(&p_names[name], 1U), &p_names[name], 1U);
      assert((got >= 0) == (expect >= 0));
      if (got >= 0) {
        assert(sc.syms[got].scope_id == expect);
        assert(sc.syms[got].name_len == 1U && sc.syms[got].name_start == name);
      }
    }
  }
}

/* A lookup returns the binding of the nearest scope around the use that declares the name: an inner binding is never
 * passed over for an outer one, and a `var` lands in its function scope. */
#ifndef P_PARENT2
#define P_PARENT2 1
#define P_FN1 false
#define P_FN2 false
#endif
void proof_min_scope_shadowing(void) { check_shadowing(P_PARENT2, P_FN1, P_FN2); }

/* A mark taints the scope and its function, every descendant of either, and nothing else. */
void proof_min_scope_taint(void) {
  min_scope_ctx_t sc = { 0 };
  uint8_t up;
  bool fn1, fn2;
  const int32_t parent[P_SCOPES] = { -1, 0, (int32_t)(up & 1U) };
  const bool is_fn[P_SCOPES] = { true, fn1, fn2 };
  min_scope_t scopes[P_SCOPES];
  sc.scopes = scopes;
  sc.scope_cap = P_SCOPES;
  push_scope_tree(&sc, parent, is_fn);

  uint8_t at, use;
  __CPROVER_assume(at < P_SCOPES && use < P_SCOPES);
  assert(!scope_chain_tainted(&sc, (int32_t)use));
  scope_mark_taint(&sc, (int32_t)at);

  int32_t fn = (int32_t)at;
  for (uint32_t up = 0; up < P_SCOPES; up++) {
    if (fn > 0 && !is_fn[fn]) fn = parent[fn];
  }
  bool under = false;
  for (int32_t s = (int32_t)use; s >= 0; s = parent[s]) {
    if (s == (int32_t)at || s == fn) under = true;
  }
  assert(scope_chain_tainted(&sc, (int32_t)use) == under);
  scope_mark_taint(&sc, -1);
  assert(scope_chain_tainted(&sc, (int32_t)use) == under);
}
#else

/* Rehashing keeps every binding findable; a failed allocation leaves the old table as it was. Two bindings of the same
 * name in scopes 4 apart share a slot, so a find must also tell scopes apart while probing. */
void proof_min_sym_ht_grow(void) {
  bool same_name;
  const uint8_t names[2] = { 'a', same_name ? 'a' : 'b' };
  min_scope_ctx_t sc = { 0 };
  min_sym_t syms[2] = { 0 };
  sc.syms = syms;
  sc.sym_count = 2U;
  sc.sym_ht_cap = 4U;
  sc.sym_ht = (sym_ht_slot_t *)malloc(4U * sizeof(sym_ht_slot_t));
  __CPROVER_assume(sc.sym_ht != NULL);
  for (uint32_t i = 0; i < 4U; i++) sc.sym_ht[i].sym_id = -1;
  for (uint32_t i = 0; i < 2U; i++) {
    uint8_t scope;
    scope &= 7U;
    syms[i].name_start = i;
    syms[i].name_len = 1U;
    syms[i].scope_id = scope;
    uint64_t h = fnv1a_bytes(&names[i], 1U);
    uint32_t idx = (uint32_t)mix_scope_name(scope, h) & 3U;
    if (sc.sym_ht[idx].sym_id >= 0) idx = (idx + 1U) & 3U;
    sc.sym_ht[idx].scope_id = scope;
    sc.sym_ht[idx].hash = h;
    sc.sym_ht[idx].sym_id = (int32_t)i;
  }
  __CPROVER_assume(!same_name || syms[0].scope_id != syms[1].scope_id);
  bool ok = sym_ht_grow(&sc);
  assert(ok == !sc.oom);
  assert(sc.sym_ht_cap == (ok ? 8U : 4U));
  for (uint32_t i = 0; i < 2U; i++) {
    assert(scope_find_in_one_bytes(&sc, names, syms[i].scope_id, fnv1a_bytes(&names[i], 1U), &names[i], 1U) == (int32_t)i);
  }
  free(sc.sym_ht);
}

/* Names of different ordinals differ. P_MAX_ORD covers every 1- and 2-character name and the first 3-character ones. */
#define P_MAX_ORD 4096U
void proof_min_mangled_injective(void) {
  uint32_t a, b;
  __CPROVER_assume(a < P_MAX_ORD && b < P_MAX_ORD && a != b);
  char na[16], nb[16];
  uint32_t la = encode_mangled_name(a, na);
  uint32_t lb = encode_mangled_name(b, nb);
  assert(la >= 1U && la <= 3U && na[la] == '\0');
  bool same = la == lb;
  for (uint32_t i = 0; i < 3U; i++) {
    if (i < la && i < lb && na[i] != nb[i]) same = false;
  }
  assert(!same);
}

/* encode_mangled_name does spell reserved words ("do", "if", ...); assign_mangled_names drops a candidate when
 * is_js_reserved holds. So that filter must hold for every word that cannot be a binding: checked for all strings. */
void proof_min_mangled_reserved(void) {
  assert(is_js_reserved("let", 3U));
  assert(is_js_reserved("static", 6U));
  assert(is_js_reserved("yield", 5U));
  assert(is_js_reserved("await", 5U));
  assert(is_js_reserved("eval", 4U));
  assert(is_js_reserved("arguments", 9U));
  char name[10];
  uint32_t len;
  __CPROVER_assume(len >= 1U && len <= 10U);
  for (uint32_t i = 0; i < 10U; i++) {
    char c;
    name[i] = c;
  }
  bool accepted = !is_js_reserved(name, len);
  if (accepted) {
    assert(!is_js_never_binding((const uint8_t *)name, len));
    assert(!is_always_reserved_word((const uint8_t *)name, 0U, len));
  }
}

/* Every pair of boundary bytes, token kinds and number shapes. The word class is written out here, not read from
 * MIN_LUT, so a wrong table entry fails too. */
static bool spec_word_byte(uint8_t c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '$' || c >= 0x80U;
}
void proof_min_token_separation(void) {
  uint8_t prev, next;
  uint16_t prev_kind, next_kind;
  bool has_dot;
  bool space = needs_space_between(prev, next, prev_kind, has_dot, next_kind);
  if (spec_word_byte(prev) && spec_word_byte(next)) assert(space);
  if (prev == '+' && next == '+') assert(space);
  if (prev == '-' && next == '-') assert(space);
  if (prev == '/' && (next == '/' || next == '*')) assert(space);
  if (prev == '<' && next == '!') assert(space);
  if (prev_kind == MT_REGEX && next_kind == MT_IDENT) assert(space);
  if (prev_kind == MT_NUMBER && !has_dot && next == '.') assert(space);
  /* No space where nothing can fuse: a closed punctuator next to a word. */
  if (prev_kind == MT_PUNCT && (prev == '(' || prev == ')' || prev == ';' || prev == ',')) assert(!space);
}
#endif

#ifdef MIN_VERIFY_CAPTURE
void proof_min_capture(void) {
  min_scope_t scopes[3];
  min_sym_t syms[4] = { 0 };
  sym_ht_slot_t slots[4] = { 0 };
  min_scope_ctx_t ctx = { .scopes = scopes, .scope_cap = 3U, .syms = syms, .sym_cap = 4U };
  min_scope_ctx_t *sc = &ctx;
  assert(scope_push(sc, -1, true) == 0);
  assert(scope_push(sc, 0, false) == 1);
  assert(scope_push(sc, 1, false) == 2);
  sc->sym_count = 2U;
  syms[0].scope_id = 0;
  syms[1].scope_id = 1;
  /* 内側の束縛と同じスコープ、またはその子から外側の束縛を参照する。 */
  bool deeper;
  const int32_t sym_ref_head[2] = { 0, -1 };
  const int32_t ref_sid[1] = { deeper ? 2 : 1 }, ref_next[1] = { -1 };
  int32_t scope_mark[3] = { -1, -1, -1 };
  const uint64_t blocked_mask = 0ULL;
  for (uint32_t sid = 0; sid < 2U; sid++) {
    int32_t idx = (int32_t)sid;
    min_sym_t *sym = &syms[idx];
#include "minifier-mangle.c"
    assert(0);
  }
  assert(!sc->oom);
  assert(syms[0].mangled_len == 1U && syms[1].mangled_len == 1U);
  assert(syms[0].mangled[0] != syms[1].mangled[0]);
  assert((scopes[1].used_mask & 1ULL) != 0ULL);

  /* catch (x) { var x }では両方の束縛の名前を固定する。 */
  sc->sym_count = 0U;
  sc->sym_ht = slots;
  sc->sym_ht_cap = 4U;
  for (uint32_t i = 0; i < 4U; i++) slots[i].sym_id = -1;
  const uint8_t x[] = "x";
  assert(scope_declare_impl(sc, x, 1, x, 0U, 1U, false, false, false) == 0);
  assert(scope_declare_impl(sc, x, 1, x, 0U, 1U, false, true, false) == 1);
  assert(syms[0].pinned && syms[1].pinned);
}
#endif
