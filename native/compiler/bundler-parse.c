#include "bundler-internal.h"
#include "lowering.h"
#include "tmt_simd_scan.h"

#include <stdio.h>

/* -------------------------------------------------------------------------
 * Memory cleanup for bnd_mod_t
 * ------------------------------------------------------------------------- */

void bnd_mod_free(bnd_mod_t *m) {
  if (!m) return;
  free(m->path);
  free(m->raw_src);
  free(m->js);
  free(m->destr_memo.outcome);
  free(m->destr_memo.path);
  free(m->esc_ident_starts);
  free(m->ts_runs);
  free(m->parse_error);
  free(m->aux_ns_exp_name);
  free(m->aux_ns_get_name);
  free(m->dyn_ns_chunk_name);
  free(m->ext_star_same_keys_js);
  for (uint32_t i = 0; i < m->req_count; i++) {
    free(m->reqs[i].specifier);
    free(m->reqs[i].ns_alias);
    free(m->reqs[i].resolved_path);
    free(m->reqs[i].ext_reexp_holder);
    free(m->reqs[i].ext_ns_canon_spec);
  }
  free(m->reqs);
  for (uint32_t i = 0; i < m->import_count; i++) {
    free(m->imports[i].local_name);
    free(m->imports[i].imported_name);
    free(m->imports[i].origin_export_name);
    free(m->imports[i].cjs_imp_name);
  }
  free(m->imports);
  for (uint32_t i = 0; i < m->decl_count; i++) {
    free(m->decls[i].name);
    free(m->decls[i].canonical_name);
    free(m->decls[i].ext_reexp_val_name);
  }
  free(m->decls);
  for (uint32_t i = 0; i < m->export_count; i++) {
    free(m->exports[i].exported_name);
    free(m->exports[i].local_name);
    free(m->exports[i].reexport_imported);
  }
  free(m->exports);
  for (uint32_t i = 0; i < m->stmt_count; i++) {
    free(m->stmts[i].ref_decls);
    free(m->stmts[i].ref_imports);
  }
  free(m->stmts);
  free(m->refs);
  bnd_u64_set_free(&m->inner_and_global_names);
  bnd_u64_set_free(&m->runtime_names_in_source);
  tmt_min_buf_free(&m->emitted);
  free(m->emitted_orig_lines);
  free(m->emitted_orig_cols);
  free(m->emitted_anchors);
  free(m->resolved_exports);
  memset(m, 0, sizeof(*m));
}

/* -------------------------------------------------------------------------
 * Dynamic push helpers for module IR arrays
 * ------------------------------------------------------------------------- */

/* Appends to a vector of module `m`. Out of memory sets `m->parse_failed`, so that a record that went missing
 * fails the parse instead of leaving a declaration, export or reference out of the bundle. */
#define BND_PUSH_VEC(arr, count, cap, elem_t, out_ptr)                       \
  do {                                                                       \
    if ((count) >= (cap)) {                                                  \
      uint32_t _nc = (cap) ? (cap) * 2U : 16U;                               \
      if (_nc < (cap) || _nc > (uint32_t)(0x3FFFFFFFU / sizeof(elem_t))) { m->parse_failed = true; return -1; } \
      elem_t *_na = (elem_t *)realloc((arr), (size_t)_nc * sizeof(elem_t));  \
      if (!_na) { m->parse_failed = true; return -1; }                       \
      (arr) = _na;                                                           \
      (cap) = _nc;                                                           \
    }                                                                        \
    (out_ptr) = &(arr)[(count)++];                                           \
    memset((out_ptr), 0, sizeof(elem_t));                                    \
  } while (0)

static int32_t mod_add_req(bnd_mod_t *m, bnd_req_kind_t kind, const char *spec,
                           uint32_t start, uint32_t end, uint32_t spec_start, uint32_t spec_end) {
  bnd_req_t *r;
  BND_PUSH_VEC(m->reqs, m->req_count, m->req_cap, bnd_req_t, r);
  r->kind = kind;
  r->specifier = bnd_strdup(spec);
  if (!r->specifier) {
    m->req_count--;
    m->parse_failed = true;
    return -1;
  }
  r->start = start;
  r->end = end;
  r->spec_start = spec_start;
  r->spec_end = spec_end;
  r->target_mod = -1;
  return (int32_t)(m->req_count - 1U);
}

static int32_t mod_add_import(bnd_mod_t *m, const char *local, const char *imported,
                              uint32_t req_idx, bool is_ns, bool is_def) {
  bnd_import_binding_t *b;
  BND_PUSH_VEC(m->imports, m->import_count, m->import_cap, bnd_import_binding_t, b);
  b->local_name = bnd_strdup(local);
  b->imported_name = bnd_strdup(imported);
  if (!b->local_name || !b->imported_name) {
    free(b->local_name);
    free(b->imported_name);
    m->import_count--;
    m->parse_failed = true;
    return -1;
  }
  b->local_len = (uint32_t)strlen(local);
  b->local_hash = bnd_fnv1a((const uint8_t *)local, b->local_len);
  b->req_idx = req_idx;
  b->is_namespace = is_ns;
  b->is_default = is_def;
  b->origin_mod = -1;
  b->origin_decl_sym = -1;
  return (int32_t)(m->import_count - 1U);
}

static int32_t mod_add_decl(bnd_mod_t *m, const char *name, bnd_decl_kind_t kind,
                            uint32_t stmt_idx, uint32_t name_start, uint32_t name_len, bool exported) {
  bnd_decl_t *d;
  BND_PUSH_VEC(m->decls, m->decl_count, m->decl_cap, bnd_decl_t, d);
  d->name = bnd_strdup(name);
  if (!d->name) {
    m->decl_count--;
    m->parse_failed = true;
    return -1;
  }
  d->name_hash = bnd_fnv1a_cstr(name);
  d->kind = kind;
  d->stmt_idx = stmt_idx;
  d->name_start = name_start;
  d->name_len = name_len;
  d->is_exported = exported;
  return (int32_t)(m->decl_count - 1U);
}

static int32_t mod_push_export(bnd_mod_t *m, const char *exported_name, const char *local_name,
                               int32_t decl_idx, int32_t reexport_req, const char *reexport_imported,
                               bool is_default) {
  bnd_export_t *e;
  BND_PUSH_VEC(m->exports, m->export_count, m->export_cap, bnd_export_t, e);
  e->exported_name = bnd_strdup(exported_name);
  e->local_name = local_name ? bnd_strdup(local_name) : NULL;
  e->reexport_imported = reexport_imported ? bnd_strdup(reexport_imported) : NULL;
  if (!e->exported_name || (local_name && !e->local_name) || (reexport_imported && !e->reexport_imported)) {
    free(e->exported_name);
    free(e->local_name);
    free(e->reexport_imported);
    m->export_count--;
    m->parse_failed = true;
    return -1;
  }
  e->decl_idx = decl_idx;
  e->reexport_req = reexport_req;
  e->is_default = is_default;
  return (int32_t)(m->export_count - 1U);
}

/* An export that could not be recorded makes the module's export list incomplete, so that the link check
 * never reports a name as missing only because it was not collected. */
static int32_t mod_add_export(bnd_mod_t *m, const char *exported_name, const char *local_name,
                              int32_t decl_idx, int32_t reexport_req, const char *reexport_imported,
                              bool is_default) {
  int32_t r = exported_name ? mod_push_export(m, exported_name, local_name, decl_idx, reexport_req,
                                              reexport_imported, is_default) : -1;
  if (r < 0) {
    m->exports_incomplete = true;
    if (!exported_name) m->parse_failed = true; /* the caller's copy of the name ran out of memory */
  }
  return r;
}

static int32_t mod_add_stmt(bnd_mod_t *m, bnd_stmt_kind_t kind, uint32_t start, uint32_t end,
                            bool has_side_effect) {
  bnd_stmt_t *s;
  BND_PUSH_VEC(m->stmts, m->stmt_count, m->stmt_cap, bnd_stmt_t, s);
  s->kind = kind;
  s->start = start;
  s->end = end;
  /* A JSON module holds only data and reads of its own properties, which the expression scan cannot tell are pure. */
  s->has_side_effect = has_side_effect && !m->is_json;
  return (int32_t)(m->stmt_count - 1U);
}

static int32_t mod_add_ref(bnd_mod_t *m, uint32_t start, uint32_t len, uint32_t stmt_idx,
                           uint32_t target_idx, uint32_t flags) {
  bnd_ref_t *r;
  BND_PUSH_VEC(m->refs, m->ref_count, m->ref_cap, bnd_ref_t, r);
  r->start = start;
  r->len = len;
  r->stmt_idx = stmt_idx;
  r->target_idx = target_idx;
  r->flags = flags;
  return (int32_t)(m->ref_count - 1U);
}

static bool stmt_add_ref_decl(bnd_stmt_t *st, uint32_t decl_idx, uint32_t *decl_gen, uint32_t cur_gen) {
  if (decl_gen) {
    if (decl_gen[decl_idx] == cur_gen) return true;
    decl_gen[decl_idx] = cur_gen;
  } else {
    for (uint32_t i = 0; i < st->ref_decl_count; i++) {
      if (st->ref_decls[i] == decl_idx) return true;
    }
  }
  if (st->ref_decl_count >= st->ref_decl_cap) {
    uint32_t nc = st->ref_decl_cap ? st->ref_decl_cap * 2U : 4U;
    if (nc < st->ref_decl_cap || nc > (uint32_t)(0x3FFFFFFFU / sizeof(uint32_t))) return false;
    uint32_t *na = (uint32_t *)realloc(st->ref_decls, (size_t)nc * sizeof(uint32_t));
    if (!na) return false;
    st->ref_decls = na;
    st->ref_decl_cap = nc;
  }
  st->ref_decls[st->ref_decl_count++] = decl_idx;
  return true;
}

static bool stmt_add_ref_import(bnd_stmt_t *st, uint32_t imp_idx, uint32_t *imp_gen, uint32_t cur_gen) {
  if (imp_gen) {
    if (imp_gen[imp_idx] == cur_gen) return true;
    imp_gen[imp_idx] = cur_gen;
  } else {
    for (uint32_t i = 0; i < st->ref_import_count; i++) {
      if (st->ref_imports[i] == imp_idx) return true;
    }
  }
  if (st->ref_import_count >= st->ref_import_cap) {
    uint32_t nc = st->ref_import_cap ? st->ref_import_cap * 2U : 4U;
    if (nc < st->ref_import_cap || nc > (uint32_t)(0x3FFFFFFFU / sizeof(uint32_t))) return false;
    uint32_t *na = (uint32_t *)realloc(st->ref_imports, (size_t)nc * sizeof(uint32_t));
    if (!na) return false;
    st->ref_imports = na;
    st->ref_import_cap = nc;
  }
  st->ref_imports[st->ref_import_count++] = imp_idx;
  return true;
}

/* -------------------------------------------------------------------------
 * Extension check & TS/TSX fast-strip into an immutable module-owned buffer
 * ------------------------------------------------------------------------- */

/* True when `s[0..n)` ends with `suf[0..m)`, where an ASCII letter matches its other case. */
static bool b_ends_with_ci_n(_array const uint8_t *s, size_t n, _array const uint8_t *suf, size_t m)
  _requires(s._length >= n && suf._length >= m)
  _ensures(m > n ==> !return)
  _ensures(m == 0U ==> return)
  _ensures((return && m <= n) ==>
           _forall(size_t j, j < m ==> (s[n - m + j] == suf[j] ||
                                        (uint32_t)s[n - m + j] + 32U == (uint32_t)suf[j] ||
                                        (uint32_t)suf[j] + 32U == (uint32_t)s[n - m + j])))
{
  if (m > n) return false;
  const size_t from = n - m;
  for (size_t i = 0; i < m; i++)
    _invariant(_live(i) && _live(from) && i <= m && m <= n && from == n - m && s._length >= n && suf._length >= m)
    _invariant(_forall(size_t j, (j < m && j < i) ==> (s[n - m + j] == suf[j] ||
                                                      (uint32_t)s[n - m + j] + 32U == (uint32_t)suf[j] ||
                                                      (uint32_t)suf[j] + 32U == (uint32_t)s[n - m + j])))
    _decreases(m - i)
  {
    if (bnd_ascii_lower(s[from + i]) != bnd_ascii_lower(suf[i])) return false;
  }
  return true;
}

static bool ends_with_ci(const char *s, const char *suf) {
  return b_ends_with_ci_n((const uint8_t *)s, strlen(s), (const uint8_t *)suf, strlen(suf));
}

/* The full native TypeScript compiler (its proved parser takes at most 1 MiB). Returns 1 and sets `m->js` on success,
 * 0 when it cannot strip the file or the file is not of a kind it may take (a script unless `accept_script`, a module
 * when `script_only`), -1 when out of memory. */
static int bnd_ts_full_strip(bnd_mod_t *m, bool want_sm, bool accept_script, bool script_only) {
  if (m->raw_len > 1048576U) return 0;
  void *ws = tmt_workspace_alloc();
  if (!ws) return -1;
  (void)tmt_workspace_out_buf(ws, (size_t)m->raw_len + 64U);
  bool checked = false, complete = false, script = false, owned_out = false;
  tmt_parameter_route prop = TMT_PARAMETER_NONE;
  tmt_run_log runs = { NULL, 0, 0, false };
  size_t fb_len = 0;
  char *fb = tmt_emit_annotated_module_ws(ws, m->raw_src, m->raw_len,
    TMT_ENUMS_UNKNOWN, !script_only, accept_script, &fb_len, &checked, &complete, &script, &prop,
    want_sm ? &runs : NULL, &owned_out, UINT32_MAX);
  int res = 0;
  if (fb && complete && (!script || accept_script) && (script || !script_only)) {
    uint8_t *owned = (uint8_t *)malloc(fb_len + 1U);
    if (owned) {
      if (fb_len > 0) memcpy(owned, fb, fb_len);
      owned[fb_len] = '\0';
      m->js = owned;
      m->js_len = (uint32_t)fb_len;
      if (!runs.failed && runs.count > 0 && runs.items) {
        bnd_ts_run_t *cr = (bnd_ts_run_t *)malloc(runs.count * sizeof(bnd_ts_run_t));
        if (cr) {
          for (size_t ri = 0; ri < runs.count; ri++) {
            cr[ri] = (bnd_ts_run_t){ runs.items[ri].out, runs.items[ri].src, runs.items[ri].length };
          }
          m->ts_runs = cr;
          m->ts_run_count = (uint32_t)runs.count;
        }
      }
      res = 1;
    } else {
      res = -1;
    }
  }
  free(runs.items);
  if (owned_out) free(fb);
  tmt_workspace_free(ws);
  return res;
}

/* Checks that `s[from..len)` is one JSON text (RFC 8259) and appends it to `out` as the inside of a double-quoted
 * JavaScript string, without the white space between its tokens. Returns false, with `*err` at the first byte that does
 * not fit, when the text is anything else; the caller checks `out->oom`. Nesting is unbounded: `open` holds the brackets. */
static bool bnd_json_to_js_string(const uint8_t *s, size_t len, size_t from, tmt_min_buf_t *out, size_t *err) {
  enum { want_value, want_value_or_end, want_key, want_key_or_end, want_colon, want_comma_or_end, want_nothing };
  int want = want_value;
  tmt_min_buf_t open;
  tmt_min_buf_init(&open);
  size_t p = from;
  bool ok = true;
  while (ok && !out->oom && !open.oom) {
    while (p < len && (s[p] == ' ' || s[p] == '\t' || s[p] == '\n' || s[p] == '\r')) p++;
    if (p >= len) break;
    const uint8_t c = s[p];
    const bool in_value = want == want_value || want == want_value_or_end;
    if (c == '"' && (in_value || want == want_key || want == want_key_or_end)) {
      tmt_min_buf_append(out, (const uint8_t *)"\\\"", 2U);
      p++;
      for (;;) {
        size_t run = p;
        while (run < len && s[run] >= 0x20U && s[run] != '"' && s[run] != '\\' && s[run] != 0xE2U) run++;
        if (run > p) tmt_min_buf_append(out, s + p, run - p);
        p = run;
        if (p >= len || s[p] < 0x20U) { ok = false; break; }
        if (s[p] == '"') break;
        if (s[p] == 0xE2U) {
          /* U+2028 and U+2029 end a line of JavaScript source in engines before ES2019. */
          if (len - p >= 3U && s[p + 1U] == 0x80U && (s[p + 2U] == 0xA8U || s[p + 2U] == 0xA9U)) {
            tmt_min_buf_append(out, (const uint8_t *)(s[p + 2U] == 0xA8U ? "\\u2028" : "\\u2029"), 6U);
            p += 3U;
          } else {
            tmt_min_buf_push(out, s[p++]);
          }
          continue;
        }
        if (len - p < 2U) { ok = false; break; }
        const uint8_t esc = s[p + 1U];
        size_t width = 2U;
        if (esc == 'u') {
          width = 6U;
          if (len - p < 6U) ok = false;
          for (size_t h = 2U; ok && h < 6U; h++) ok = json_hex_val((char)s[p + h]) >= 0;
        } else if (memchr("\"\\/bfnrt", esc, 8U) == NULL) {
          ok = false;
        }
        if (!ok) break;
        /* `\n` becomes `\\n`, and `\"` becomes `\\\"`. */
        tmt_min_buf_append(out, (const uint8_t *)"\\\\", 2U);
        if (esc == '"' || esc == '\\') tmt_min_buf_push(out, '\\');
        tmt_min_buf_append(out, s + p + 1U, width - 1U);
        p += width;
      }
      if (!ok) break;
      tmt_min_buf_append(out, (const uint8_t *)"\\\"", 2U);
      p++;
      want = in_value ? (open.len ? want_comma_or_end : want_nothing) : want_colon;
      continue;
    }
    if (in_value && (c == '{' || c == '[')) {
      tmt_min_buf_push(&open, c);
      want = c == '{' ? want_key_or_end : want_value_or_end;
    } else if ((c == '}' && (want == want_key_or_end || (want == want_comma_or_end && open.data[open.len - 1U] == '{'))) ||
               (c == ']' && (want == want_value_or_end || (want == want_comma_or_end && open.data[open.len - 1U] == '[')))) {
      open.len--;
      want = open.len ? want_comma_or_end : want_nothing;
    } else if (c == ',' && want == want_comma_or_end) {
      want = open.data[open.len - 1U] == '{' ? want_key : want_value;
    } else if (c == ':' && want == want_colon) {
      want = want_value;
    } else if (in_value) {
      /* `true`, `false`, `null` or a number: -? (0 | [1-9][0-9]*) (. [0-9]+)? ([eE] [+-]? [0-9]+)? */
      size_t e = p;
      if (len - p >= 4U && (memcmp(s + p, "true", 4U) == 0 || memcmp(s + p, "null", 4U) == 0)) {
        e = p + 4U;
      } else if (len - p >= 5U && memcmp(s + p, "false", 5U) == 0) {
        e = p + 5U;
      } else {
        if (s[e] == '-') e++;
        const size_t int_at = e;
        while (e < len && s[e] >= '0' && s[e] <= '9') e++;
        ok = e > int_at && (s[int_at] != '0' || e == int_at + 1U);
        if (ok && e < len && s[e] == '.') {
          const size_t frac_at = ++e;
          while (e < len && s[e] >= '0' && s[e] <= '9') e++;
          ok = e > frac_at;
        }
        if (ok && e < len && (s[e] == 'e' || s[e] == 'E')) {
          e++;
          if (e < len && (s[e] == '+' || s[e] == '-')) e++;
          const size_t exp_at = e;
          while (e < len && s[e] >= '0' && s[e] <= '9') e++;
          ok = e > exp_at;
        }
        if (!ok) break;
      }
      tmt_min_buf_append(out, s + p, e - p);
      p = e;
      want = open.len ? want_comma_or_end : want_nothing;
      continue;
    } else {
      ok = false;
      break;
    }
    tmt_min_buf_push(out, c);
    p++;
  }
  if (open.oom) out->oom = true;
  tmt_min_buf_free(&open);
  *err = p;
  return ok && want == want_nothing;
}

static bool strip_to_owned_js(bnd_mod_t *m, bool want_sm, const tmt_bnd_options_t *opts) {
  if (ends_with_ci(m->path, ".json")) {
    m->is_json = true;
    m->has_esm = true;
    /* The value is the default export. The file is data: it is checked to be JSON and handed to `JSON.parse` as a string,
     * so that nothing in it runs and a `__proto__` key is a property like any other. When the root is an object, every
     * top-level key that is an identifier and not a reserved word is also a named export that reads the value. Other keys
     * export nothing: the link check then reports an import of such a name. */
#define BND_JSON_LIT(b, lit) tmt_min_buf_append((b), (const uint8_t *)(lit), sizeof(lit) - 1U)
    static const char def_name[] = "__pulsec_json_default";
    /* Words that cannot name a binding in an ES module, and `__proto__`, which never becomes a named export. */
    static const char *const unexportable[] = {
      "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else",
      "enum", "export", "extends", "false", "finally", "for", "function", "if", "implements", "import", "in",
      "instanceof", "interface", "let", "new", "null", "package", "private", "protected", "public", "return", "static",
      "super", "switch", "this", "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield", "__proto__"
    };
    /* Valid export names that get a local of another name: contextual keywords, names that are special in strict or
     * CommonJS code, and globals that code reads without a declaration (`JSON` by the first statement below). */
    static const char *const aliased[] = {
      "as", "async", "from", "get", "meta", "of", "set", "target", "arguments", "eval", "undefined", "NaN", "Infinity",
      "exports", "module", "require", "JSON"
    };
    const char *s = (const char *)m->raw_src;
    const size_t len = (size_t)m->raw_len;
    tmt_min_buf_t out, key;
    tmt_min_buf_init(&out);
    tmt_min_buf_init(&key);
    bnd_u64_set_t seen = { NULL, 0, 0 };
    bnd_ts_run_t *runs = NULL;
    uint32_t run_count = 0U, run_cap = 0U, alias_count = 0U;
    size_t pos = (len >= 3U && m->raw_src[0] == 0xEFU && m->raw_src[1] == 0xBBU && m->raw_src[2] == 0xBFU) ? 3U : 0U;
    BND_JSON_LIT(&out, "var __pulsec_json_default = JSON.parse(\"");
    if (want_sm) {
      runs = (bnd_ts_run_t *)malloc(16U * sizeof(bnd_ts_run_t));
      if (!runs) { tmt_min_buf_free(&out); return false; }
      run_cap = 16U;
      runs[run_count++] = (bnd_ts_run_t){ (uint32_t)out.len, (uint32_t)pos, 1U };
    }
    size_t bad = 0;
    if (!bnd_json_to_js_string(m->raw_src, len, pos, &out, &bad)) {
      if (!out.oom) {
        uint32_t line = 1U;
        size_t line_at = pos;
        for (size_t i = pos; i < bad; i++) {
          if (s[i] == '\n') { line++; line_at = i + 1U; }
        }
        const size_t need = strlen(m->path) + 80U;
        m->parse_error = (char *)malloc(need);
        if (m->parse_error) {
          snprintf(m->parse_error, need, "%s:%u:%zu: Invalid JSON: %s", m->path, line, bad - line_at + 1U,
                   bad < len ? "unexpected character" : "unexpected end of file");
        }
        m->parse_failed = true;
      }
      tmt_min_buf_free(&out);
      free(runs);
      return false;
    }
    BND_JSON_LIT(&out, "\");\nexport { __pulsec_json_default as default };\n");

    bool ok = bnd_u64_set_add(&seen, bnd_fnv1a_cstr(def_name));
    bool more = json_skip_ws(s, len, &pos) && s[pos] == '{';
    if (more) {
      pos++;
      if (json_skip_ws(s, len, &pos) && s[pos] == '}') more = false; /* `{}` */
    }
    while (more && ok && json_skip_ws(s, len, &pos) && s[pos] == '"') {
      /* `"key" : value` and then `,` or the `}` that ends the file */
      const size_t key_start = pos;
      json_skip_string(s, len, &pos);
      if (pos - key_start < 2U || s[pos - 1U] != '"') break;
      const size_t key_end = pos - 1U;
      if (!json_skip_ws(s, len, &pos) || s[pos] != ':') break;
      pos++;
      if (!json_skip_ws(s, len, &pos)) break;
      const size_t value_start = pos;
      json_skip_value(s, len, &pos);
      if (pos == value_start || !json_skip_ws(s, len, &pos)) break;
      if (s[pos] == '}') {
        more = false;
      } else if (s[pos] == ',') {
        pos++;
      } else {
        break;
      }

      /* Decode the key. The only escape that can spell an identifier character is `\uXXXX`. Characters outside ASCII
       * count as identifier characters, as in the tokenizer; such a name is only ever written as a string. */
      bool exportable = key_end > key_start + 1U;
      bool ascii = true;
      key.len = 0;
      for (size_t p = key_start + 1U; exportable && p < key_end;) {
        uint32_t c = (uint8_t)s[p++];
        if (c == '\\') {
          exportable = key_end - p >= 5U && s[p] == 'u';
          c = 0U;
          for (size_t h = 1U; exportable && h <= 4U; h++) {
            const int hv = json_hex_val(s[p + h]);
            if (hv < 0) exportable = false;
            else c = (c << 4) | (uint32_t)hv;
          }
          if (!exportable || (c >= 0xD800U && c <= 0xDFFFU)) { exportable = false; break; }
          p += 5U;
          if (c >= 0x80U) {
            ascii = false;
            if (c >= 0x800U) {
              tmt_min_buf_push(&key, (uint8_t)(0xE0U | (c >> 12)));
              tmt_min_buf_push(&key, (uint8_t)(0x80U | ((c >> 6) & 0x3FU)));
            } else {
              tmt_min_buf_push(&key, (uint8_t)(0xC0U | (c >> 6)));
            }
            tmt_min_buf_push(&key, (uint8_t)(0x80U | (c & 0x3FU)));
            continue;
          }
        }
        if (c >= 0x80U) ascii = false;
        else if ((tmt_id_lut[c] & (key.len == 0U ? 1U : 2U)) == 0U) { exportable = false; break; }
        tmt_min_buf_push(&key, (uint8_t)c);
      }
      if (key.oom) { ok = false; break; }
      for (size_t i = 0; exportable && i < sizeof(unexportable) / sizeof(unexportable[0]); i++) {
        if (strlen(unexportable[i]) == key.len && memcmp(key.data, unexportable[i], key.len) == 0) exportable = false;
      }
      if (!exportable) continue;
      /* A repeated key has one export, which reads the last value, as `JSON.parse` does. */
      const uint64_t kh = bnd_fnv1a(key.data, key.len);
      if (bnd_u64_set_has(&seen, kh)) continue;
      if (!bnd_u64_set_add(&seen, kh)) { ok = false; break; }

      if (want_sm) {
        if (run_count >= run_cap) {
          bnd_ts_run_t *nr = run_cap > UINT32_MAX / 2U ? NULL
            : (bnd_ts_run_t *)realloc(runs, (size_t)run_cap * 2U * sizeof(bnd_ts_run_t));
          if (!nr) { ok = false; break; }
          runs = nr;
          run_cap *= 2U;
        }
        runs[run_count++] = (bnd_ts_run_t){ (uint32_t)out.len, (uint32_t)key_start, 1U };
      }
      bool direct = ascii;
      for (size_t i = 0; direct && i < sizeof(aliased) / sizeof(aliased[0]); i++) {
        if (strlen(aliased[i]) == key.len && memcmp(key.data, aliased[i], key.len) == 0) direct = false;
      }
      if (direct) {
        BND_JSON_LIT(&out, "export var ");
        tmt_min_buf_append(&out, key.data, key.len);
        BND_JSON_LIT(&out, " = __pulsec_json_default.");
        tmt_min_buf_append(&out, key.data, key.len);
        BND_JSON_LIT(&out, ";\n");
      } else {
        char local[32];
        int ll;
        uint64_t lh;
        do { /* apart from the keys read so far; a later key of this spelling then exports nothing */
          ll = snprintf(local, sizeof(local), "__pulsec_json_%u", alias_count++);
          lh = bnd_fnv1a((const uint8_t *)local, (size_t)ll);
        } while (bnd_u64_set_has(&seen, lh));
        if (!bnd_u64_set_add(&seen, lh)) { ok = false; break; }
        BND_JSON_LIT(&out, "var ");
        tmt_min_buf_append(&out, (const uint8_t *)local, (size_t)ll);
        BND_JSON_LIT(&out, " = __pulsec_json_default[\"");
        tmt_min_buf_append(&out, key.data, key.len);
        BND_JSON_LIT(&out, "\"];\nexport { ");
        tmt_min_buf_append(&out, (const uint8_t *)local, (size_t)ll);
        BND_JSON_LIT(&out, " as \"");
        tmt_min_buf_append(&out, key.data, key.len);
        BND_JSON_LIT(&out, "\" };\n");
      }
    }
#undef BND_JSON_LIT
    tmt_min_buf_push(&out, '\0');
    tmt_min_buf_free(&key);
    bnd_u64_set_free(&seen);
    if (!ok || out.oom || out.len > (size_t)UINT32_MAX) {
      tmt_min_buf_free(&out);
      free(runs);
      return false;
    }
    m->js = out.data;
    m->js_len = (uint32_t)(out.len - 1U);
    m->ts_runs = runs;
    m->ts_run_count = run_count;
    return true;
  }

  bool is_tsx = ends_with_ci(m->path, ".tsx") || ends_with_ci(m->path, ".jsx");
  bool is_typed_tsx = ends_with_ci(m->path, ".tsx");
  bool is_ts = is_tsx || ends_with_ci(m->path, ".ts") || ends_with_ci(m->path, ".mts") || ends_with_ci(m->path, ".cts");

  if (is_tsx && opts && opts->jsx_error && opts->jsx_error[0]) {
    size_t need = strlen(m->path) + strlen(opts->jsx_error) + 4U;
    char *msg = (char *)malloc(need);
    if (msg) {
      snprintf(msg, need, "%s: %s", m->path, opts->jsx_error);
      m->parse_error = msg;
    }
    m->parse_failed = true;
    return false;
  }

  if (!is_ts || m->raw_len == 0) {
    /* Pure JS: take an immutable owned copy of raw_src */
    uint8_t *copy = (uint8_t *)malloc((size_t)m->raw_len + 1U);
    if (!copy) return false;
    if (m->raw_len > 0) memcpy(copy, m->raw_src, m->raw_len);
    copy[m->raw_len] = '\0';
    m->js = copy;
    m->js_len = m->raw_len;
    return true;
  }

  const bool is_solid_jsx = is_tsx && opts && opts->jsx_mode == TMT_BND_JSX_SOLID;
  const bool is_classic_jsx = is_tsx && opts && opts->jsx_mode == TMT_BND_JSX_CLASSIC;
  const char *jsx_src = (is_tsx && opts && opts->jsx_import_source && opts->jsx_import_source[0])
    ? opts->jsx_import_source : NULL;
  const bool custom_jsx_src = (jsx_src != NULL && strcmp(jsx_src, "react") != 0);

  /* Run fast-strip into local worker scratch and copy out to immutable `m->js` (Astra Must Fix #1). */
  size_t scratch_cap = (size_t)m->raw_len + 64U;
  char *out_buf = (char *)malloc(scratch_cap);
  if (!out_buf) return false;

  fs_lower_buf_t lower_buf;
  memset(&lower_buf, 0, sizeof(lower_buf));
  lower_buf.record_runs = want_sm;
  size_t out_len = 0;
  bool edited = false;

  char *emitted = NULL;
  if (!is_classic_jsx && !is_solid_jsx) {
    emitted = is_tsx
      ? tmt_fast_strip_tsx(m->raw_src, m->raw_len, 0, is_typed_tsx, out_buf, &out_len, &edited, &lower_buf)
      : tmt_fast_strip_module_ex(m->raw_src, m->raw_len, 0, true, out_buf, &out_len, &edited, &lower_buf);
  }

  /* Without `import` or `export`, a TypeScript file is a script (as TypeScript emits it and Node runs it), but the fast
   * path ends it with `export {};` to make it a module. Ask the full compiler, and keep a script a script. An `.mts`
   * file, or one in a `"type": "module"` package, is a module whatever its syntax. */
  static const char marker[] = "export {};\n";
  const size_t mlen = sizeof(marker) - 1U;
  const bool may_be_script = !is_tsx && !m->has_esm && !ends_with_ci(m->path, ".mts");
  const bool marker_added = may_be_script && emitted && !lower_buf.failed && out_len >= mlen &&
                            memcmp(emitted + out_len - mlen, marker, mlen) == 0 &&
                            !(m->raw_len >= mlen && memcmp(m->raw_src + m->raw_len - mlen, marker, mlen) == 0);
  if (marker_added) {
    /* Only a script answer replaces the fast path's module. */
    int r = bnd_ts_full_strip(m, want_sm, true, true);
    if (r != 0) {
      free(out_buf);
      free(lower_buf.data);
      free(lower_buf.runs);
      return r > 0;
    }
  }
  if (emitted && !lower_buf.failed) {
    int64_t jsx_run_shift = 0;
    bool rewrote_jsx_src = false;
    if (is_tsx && custom_jsx_src && out_len >= 37U && memcmp(emitted, "import {", 8U) == 0) {
      size_t scan_lim = out_len < 128U ? out_len : 128U;
      const char *nl = (const char *)memchr(emitted, '\n', scan_lim);
      static const char react_tail[] = " } from \"react/jsx-runtime\";";
      const size_t rt_len = sizeof(react_tail) - 1U;
      if (nl && (size_t)(nl - emitted) >= rt_len &&
          memcmp(nl - rt_len, react_tail, rt_len) == 0) {
        size_t pkg_pos = (size_t)(nl - emitted) - 19U; /* "react" before "/jsx-runtime\";" */
        size_t jsx_src_len = strlen(jsx_src);
        size_t new_len = out_len - 5U + jsx_src_len;
        uint8_t *owned = (uint8_t *)malloc(new_len + 1U);
        if (!owned) {
          free(out_buf);
          free(lower_buf.data);
          free(lower_buf.runs);
          return false;
        }
        memcpy(owned, emitted, pkg_pos);
        memcpy(owned + pkg_pos, jsx_src, jsx_src_len);
        memcpy(owned + pkg_pos + jsx_src_len, emitted + pkg_pos + 5U, out_len - (pkg_pos + 5U));
        owned[new_len] = '\0';
        m->js = owned;
        m->js_len = (uint32_t)new_len;
        jsx_run_shift = (int64_t)jsx_src_len - 5;
        rewrote_jsx_src = true;
      }
    }
    if (!rewrote_jsx_src) {
      /* Zero-copy ownership transfer when emitted points to out_buf or lower_buf.data! */
      if (emitted == out_buf && out_len < scratch_cap) {
        out_buf[out_len] = '\0';
        m->js = (uint8_t *)out_buf;
        out_buf = NULL;
      } else if (emitted == lower_buf.data && lower_buf.data && out_len < lower_buf.cap) {
        lower_buf.data[out_len] = '\0';
        m->js = (uint8_t *)lower_buf.data;
        lower_buf.data = NULL;
      } else {
        uint8_t *owned = (uint8_t *)malloc(out_len + 1U);
        if (!owned) {
          free(out_buf);
          free(lower_buf.data);
          free(lower_buf.runs);
          return false;
        }
        if (out_len > 0) memcpy(owned, emitted, out_len);
        owned[out_len] = '\0';
        m->js = owned;
      }
      m->js_len = (uint32_t)out_len;
    }
    if (want_sm && lower_buf.run_count > 0 && lower_buf.runs) {
      bnd_ts_run_t *runs = (bnd_ts_run_t *)malloc((size_t)lower_buf.run_count * sizeof(bnd_ts_run_t));
      if (runs) {
        for (uint32_t ri = 0; ri < lower_buf.run_count; ri++) {
          int64_t adj_out = (int64_t)lower_buf.runs[ri].out + jsx_run_shift;
          uint32_t out_off = adj_out > 0 ? (uint32_t)adj_out : 0U;
          runs[ri] = (bnd_ts_run_t){ out_off, lower_buf.runs[ri].src, lower_buf.runs[ri].length };
        }
        m->ts_runs = runs;
        m->ts_run_count = lower_buf.run_count;
      }
    }
    free(out_buf);
    free(lower_buf.data);
    free(lower_buf.runs);
    return true;
  }

  uint32_t err_pos = lower_buf.error_pos <= m->raw_len ? lower_buf.error_pos : m->raw_len;
  free(out_buf);
  free(lower_buf.data);
  free(lower_buf.runs);

  if (is_tsx) {
    /* A file containing only whitespace and comments is valid empty TSX/JSX. */
    {
      uint32_t ci = 0U;
      bool trivia_only = true;
      while (ci < m->raw_len) {
        uint8_t ch = m->raw_src[ci];
        if (ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n') { ci++; continue; }
        if (ch == '/' && ci + 1U < m->raw_len && m->raw_src[ci + 1U] == '/') {
          ci += 2U;
          while (ci < m->raw_len && m->raw_src[ci] != '\n' && m->raw_src[ci] != '\r') ci++;
          continue;
        }
        if (ch == '/' && ci + 1U < m->raw_len && m->raw_src[ci + 1U] == '*') {
          ci += 2U;
          bool closed = false;
          while (ci + 1U < m->raw_len) {
            if (m->raw_src[ci] == '*' && m->raw_src[ci + 1U] == '/') { ci += 2U; closed = true; break; }
            ci++;
          }
          if (!closed) { trivia_only = false; break; }
          continue;
        }
        trivia_only = false;
        break;
      }
      if (trivia_only) {
        uint8_t *copy = (uint8_t *)malloc((size_t)m->raw_len + 1U);
        if (!copy) return false;
        memcpy(copy, m->raw_src, m->raw_len);
        copy[m->raw_len] = '\0';
        m->js = copy;
        m->js_len = m->raw_len;
        return true;
      }
    }
    /* Fallback to the full native JSX/TSX lowerer (handles HTML entities, multiline attrs,
     * classic mode, empty/type-only TSX, non-module scripts, directives, etc.). */
    if (m->raw_len <= 1048576U) {
      void *ws = tmt_workspace_alloc();
      if (!ws) return false;
      uint8_t *lower_in = m->raw_src;
      uint32_t lower_in_len = m->raw_len;
      uint8_t *prefixed = NULL;
      uint32_t prefix_len = 0U;
      uint32_t prefix_at = 0U;
      if (custom_jsx_src && !is_classic_jsx && !is_solid_jsx) {
        uint32_t pf = 0U, pl = 0U;
        bool has_pragma = (memchr(m->raw_src, '@', m->raw_len) != NULL &&
          tmt_jsx_pragma(m->raw_src, m->raw_len, &pf, &pl) != TMT_JSX_PRAGMA_ABSENT);
        size_t slen = strlen(jsx_src);
        if (!has_pragma && slen <= 128U) {
          char pragma_buf[192];
          int plen = snprintf(pragma_buf, sizeof(pragma_buf), "/** @jsxImportSource %s */\n", jsx_src);
          if (plen > 0 && (size_t)plen < sizeof(pragma_buf) && m->raw_len + (uint32_t)plen <= 1048576U) {
            if (m->raw_len >= 2U && m->raw_src[0] == '#' && m->raw_src[1] == '!') {
              const uint8_t *nl = (const uint8_t *)memchr(m->raw_src, '\n', m->raw_len);
              prefix_at = nl ? (uint32_t)(nl - m->raw_src) + 1U : m->raw_len;
            }
            prefixed = (uint8_t *)malloc((size_t)m->raw_len + (size_t)plen + 1U);
            if (!prefixed) {
              tmt_workspace_free(ws);
              return false;
            }
            if (prefix_at > 0U) memcpy(prefixed, m->raw_src, prefix_at);
            memcpy(prefixed + prefix_at, pragma_buf, (size_t)plen);
            if (prefix_at < m->raw_len) memcpy(prefixed + prefix_at + plen, m->raw_src + prefix_at, m->raw_len - prefix_at);
            lower_in = prefixed;
            lower_in_len = m->raw_len + (uint32_t)plen;
            prefixed[lower_in_len] = '\0';
            prefix_len = (uint32_t)plen;
          }
        }
      }
      tmt_run_log runs = { NULL, 0, 0, false };
      size_t fb_len = 0;
      bool complete = false;
      char *fb = tmt_lower_runtime_ws(ws, lower_in, lower_in_len, true, is_typed_tsx,
        is_solid_jsx ? 3U : is_classic_jsx ? 1U : 0U, true, &fb_len, &complete, want_sm ? &runs : NULL);
      if (fb && (complete || !is_typed_tsx)) {
        uint8_t *owned = (uint8_t *)malloc(fb_len + 1U);
        if (owned) {
          if (fb_len > 0) memcpy(owned, fb, fb_len);
          owned[fb_len] = '\0';
          m->js = owned;
          m->js_len = (uint32_t)fb_len;
          if (complete && want_sm && !runs.failed && runs.count > 0 && runs.items) {
            bnd_ts_run_t *cr = (bnd_ts_run_t *)malloc(runs.count * sizeof(bnd_ts_run_t));
            if (cr) {
              uint32_t cr_count = 0U;
              for (size_t ri = 0; ri < runs.count; ri++) {
                uint32_t rsrc = runs.items[ri].src;
                if (prefix_len > 0U) {
                  if (rsrc >= prefix_at && rsrc < prefix_at + prefix_len) continue;
                  if (rsrc >= prefix_at + prefix_len) rsrc -= prefix_len;
                }
                cr[cr_count++] = (bnd_ts_run_t){ runs.items[ri].out, rsrc, runs.items[ri].length };
              }
              m->ts_runs = cr;
              m->ts_run_count = cr_count;
            }
          }
          free(runs.items);
          free(fb);
          free(prefixed);
          tmt_workspace_free(ws);
          return true;
        }
        free(runs.items);
        free(fb);
        free(prefixed);
        tmt_workspace_free(ws);
        return false;
      }
      if (fb && !complete && is_typed_tsx) {
        /* JSX was lowered (or absent, e.g. type-only / non-module TSX); strip remaining TS types. */
        free(runs.items);
        runs = (tmt_run_log){ NULL, 0, 0, false };
        bool ts_ok = false;
        if (fb_len == 0U) {
          uint8_t *empty_js = (uint8_t *)malloc(1U);
          if (empty_js) {
            empty_js[0] = '\0';
            m->js = empty_js;
            m->js_len = 0U;
            ts_ok = true;
          }
        } else if (fb_len <= 1048576U) {
          /* First try fast-strip in module mode (handles type-only modules like `import type {A} from "x";`). */
          char *ts_scratch = (char *)malloc(fb_len + 64U);
          if (ts_scratch) {
            fs_lower_buf_t ts_lb;
            memset(&ts_lb, 0, sizeof(ts_lb));
            size_t ts_out_len = 0;
            bool ts_edited = false;
            char *ts_emitted = tmt_fast_strip_module_ex((const uint8_t *)fb, (uint32_t)fb_len, 0, true,
              ts_scratch, &ts_out_len, &ts_edited, &ts_lb);
            if (ts_emitted && !ts_lb.failed) {
              uint8_t *owned = (uint8_t *)malloc(ts_out_len + 1U);
              if (owned) {
                if (ts_out_len > 0) memcpy(owned, ts_emitted, ts_out_len);
                owned[ts_out_len] = '\0';
                m->js = owned;
                m->js_len = (uint32_t)ts_out_len;
                ts_ok = true;
              }
            }
            free(ts_scratch);
            free(ts_lb.data);
            free(ts_lb.runs);
          }
          if (!ts_ok) {
            (void)tmt_workspace_out_buf(ws, fb_len + 64U);
            for (int attempt = 0; attempt < 2 && !ts_ok; attempt++) {
              bool accept_script = (attempt == 0 && !m->has_esm);
              bool script_only = accept_script;
              if (attempt == 0 && m->has_esm) continue;
              bool checked = false, ts_complete = false, script = false, owned_out = false;
              tmt_parameter_route prop = TMT_PARAMETER_NONE;
              size_t ts_len = 0;
              char *ts_fb = tmt_emit_annotated_module_ws(ws, (uint8_t *)fb, (uint32_t)fb_len,
                TMT_ENUMS_UNKNOWN, !script_only, accept_script, &ts_len, &checked, &ts_complete,
                &script, &prop, NULL, &owned_out, UINT32_MAX);
              if (ts_fb && ts_complete && (!script || accept_script) && (script || !script_only)) {
                uint8_t *owned = (uint8_t *)malloc(ts_len + 1U);
                if (owned) {
                  if (ts_len > 0) memcpy(owned, ts_fb, ts_len);
                  owned[ts_len] = '\0';
                  m->js = owned;
                  m->js_len = (uint32_t)ts_len;
                  ts_ok = true;
                }
              }
              if (owned_out) free(ts_fb);
            }
          }
          if (!ts_ok) {
            char *blanked = (char *)malloc(fb_len + 1U);
            if (blanked) {
              if (tmt_blank_type_only_chunk_ws(ws, (uint8_t *)fb, (uint32_t)fb_len, blanked, false)) {
                blanked[fb_len] = '\0';
                m->js = (uint8_t *)blanked;
                m->js_len = (uint32_t)fb_len;
                ts_ok = true;
              } else {
                free(blanked);
              }
            }
          }
        }
        free(fb);
        free(prefixed);
        tmt_workspace_free(ws);
        if (ts_ok) return true;
      } else {
        free(runs.items);
        free(fb);
        free(prefixed);
        tmt_workspace_free(ws);
      }
    }
    uint32_t line = 1U, col = 1U;
    for (uint32_t i = 0; i < err_pos; i++) {
      if (m->raw_src[i] == '\n') { line++; col = 1U; }
      else col++;
    }
    size_t need = strlen(m->path) + 80U;
    char *msg = (char *)malloc(need);
    if (msg) {
      snprintf(msg, need, "%s:%u:%u: Unsupported TSX/JSX syntax", m->path, line, col);
      m->parse_error = msg;
    } else {
      m->parse_error = bnd_strdup("Unsupported TSX/JSX syntax");
    }
    m->parse_failed = true;
    return false;
  }

  /* A file containing only whitespace and comments is valid empty TypeScript. */
  {
    uint32_t ci = 0U;
    bool trivia_only = true;
    while (ci < m->raw_len) {
      uint8_t ch = m->raw_src[ci];
      if (ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n') { ci++; continue; }
      if (ch == '/' && ci + 1U < m->raw_len && m->raw_src[ci + 1U] == '/') {
        ci += 2U;
        while (ci < m->raw_len && m->raw_src[ci] != '\n' && m->raw_src[ci] != '\r') ci++;
        continue;
      }
      if (ch == '/' && ci + 1U < m->raw_len && m->raw_src[ci + 1U] == '*') {
        ci += 2U;
        bool closed = false;
        while (ci + 1U < m->raw_len) {
          if (m->raw_src[ci] == '*' && m->raw_src[ci + 1U] == '/') { ci += 2U; closed = true; break; }
          ci++;
        }
        if (!closed) { trivia_only = false; break; }
        continue;
      }
      trivia_only = false;
      break;
    }
    if (trivia_only) {
      uint8_t *copy = (uint8_t *)malloc((size_t)m->raw_len + 1U);
      if (!copy) return false;
      memcpy(copy, m->raw_src, m->raw_len);
      copy[m->raw_len] = '\0';
      m->js = copy;
      m->js_len = m->raw_len;
      return true;
    }
  }

  /* Fallback to the full native TypeScript compiler. A script stays a script (see `may_be_script`). */
  int fr = 0;
  if (!m->has_esm && !ends_with_ci(m->path, ".mts")) fr = bnd_ts_full_strip(m, want_sm, true, true);
  if (fr == 0) fr = bnd_ts_full_strip(m, want_sm, false, false);
  if (fr != 0) return fr > 0;

  uint32_t line = 1U, col = 1U;
  for (uint32_t i = 0; i < err_pos; i++) {
    if (m->raw_src[i] == '\n') { line++; col = 1U; }
    else col++;
  }
  size_t need = strlen(m->path) + 96U;
  char *msg = (char *)malloc(need);
  if (msg) {
    snprintf(msg, need, "%s:%u:%u: Unsupported TypeScript syntax in bundler native compiler", m->path, line, col);
    m->parse_error = msg;
  } else {
    m->parse_error = bnd_strdup("Unsupported TypeScript syntax in bundler native compiler");
  }
  m->parse_failed = true;
  return false;
}

/* -------------------------------------------------------------------------
 * Lightweight JS Tokenizer for Module-Level Statement & Scope Extraction
 * ------------------------------------------------------------------------- */

typedef enum {
  BT_IDENT = 1,
  BT_NUMBER,
  BT_STRING,
  BT_REGEX,
  BT_TEMPLATE,
  BT_PUNCT,
} bnd_tok_kind_t;

enum {
  BTF_HAD_NL      = 1U << 0,
  BTF_PROP_ACCESS = 1U << 1,
  BTF_PURE_BEFORE = 1U << 2, /* preceded by #__PURE__ or @__PURE__ annotation */
  BTF_EXPR_VALUE  = 1U << 3,
  BTF_OBJ_BRACE   = 1U << 4,
  BTF_DECL_NAME   = 1U << 5,
};

typedef struct {
  uint32_t start;
  uint32_t len;
  uint16_t kind;
  uint16_t flags;
} bnd_tok_t;

static inline bool b_is_id_start(uint8_t c)
  _ensures(return == ((tmt_id_lut[c] & 1U) != 0 || c >= 0x80U))
{
  return (tmt_id_lut[c] & 1U) != 0 || c >= 0x80U;
}

static inline bool b_is_id_cont(uint8_t c)
  _ensures(return == ((tmt_id_lut[c] & 2U) != 0 || c >= 0x80U))
{
  return (tmt_id_lut[c] & 2U) != 0 || c >= 0x80U;
}

static inline bool b_tok_eq(_array const uint8_t *s, const bnd_tok_t *t, _array const char *lit, uint32_t len)
  _requires(lit._length >= len && t->start <= s._length && t->len <= s._length - t->start)
  _ensures(return ==> (t->len == len && (len == 0U || s[t->start] == (uint8_t)lit[0])))
  _ensures(t->len != len ==> !return)
{
  return t->len == len &&
         (len == 0U || (s[t->start] == (uint8_t)lit[0] &&
                        (len == 1U || memcmp(s + t->start + 1U, lit + 1U, len - 1U) == 0)));
}

static inline bool b_is_p(_array const uint8_t *s, const bnd_tok_t *t, uint8_t ch)
  _requires(t->start <= s._length && t->len <= s._length - t->start)
  _ensures(return ==> (t->kind == BT_PUNCT && t->len == 1U && s[t->start] == ch))
  _ensures((t->kind == BT_PUNCT && t->len == 1U && s[t->start] == ch) ==> return)
  _ensures((t->kind != BT_PUNCT || t->len != 1U) ==> !return)
{
  return t->kind == BT_PUNCT && t->len == 1U && s[t->start] == ch;
}

/* True when `w[0..wl)`, which is not empty, occurs in `s[0..len)`. */
static bool b_bytes_have_n(_array const uint8_t *s, uint32_t len, _array const char *w, uint32_t wl)
  _requires(s._length >= len && w._length >= wl && wl > 0U)
  _ensures(wl > len ==> !return)
  _ensures(return ==> _exists(uint32_t j, j < len && s[j] == (uint8_t)w[0]))
{
  if (wl > len) return false;
  const uint32_t starts = len - wl + 1U;
  for (uint32_t i = 0; i < starts; i++)
    _invariant(_live(i) && _live(starts) && i <= starts && wl > 0U && wl <= len && starts == len - wl + 1U)
    _invariant(s._length >= len && w._length >= wl)
    _decreases(starts - i)
  {
    if (s[i] == (uint8_t)w[0] && memcmp(s + i, w, wl) == 0) return true;
  }
  return false;
}

static bool b_bytes_have(const uint8_t *s, uint32_t len, const char *w) {
  return b_bytes_have_n(s, len, w, (uint32_t)strlen(w));
}

static inline bool b_is_obj_prop_or_method_key(const uint8_t *src, const bnd_tok_t *toks, uint32_t min_k, uint32_t pk, uint32_t cp) {
  if (pk <= min_k || pk + 1U >= cp) return false;
  if (b_is_p(src, &toks[pk + 1U], ':')) {
    return b_is_p(src, &toks[pk - 1U], '{') || b_is_p(src, &toks[pk - 1U], ',');
  }
  if (b_is_p(src, &toks[pk + 1U], '(')) {
    uint32_t q = pk;
    if (q > min_k && b_is_p(src, &toks[q - 1U], '*')) q--;
    if (q > min_k && toks[q - 1U].kind == BT_IDENT) {
      const bnd_tok_t *mt = &toks[q - 1U];
      if ((mt->len == 5U && memcmp(src + mt->start, "async", 5U) == 0) ||
          (mt->len == 3U && (memcmp(src + mt->start, "get", 3U) == 0 || memcmp(src + mt->start, "set", 3U) == 0))) {
        q--;
      }
    }
    if (q > min_k && (b_is_p(src, &toks[q - 1U], '{') || b_is_p(src, &toks[q - 1U], ','))) return true;
  }
  return false;
}

/* Only typeof applied directly to an identifier tolerates an absent binding. Parentheses
 * preserve that reference, whereas a member access, call or tagged template first reads it. */
static const bnd_tok_t *bnd_arguments_typeof_operator(const uint8_t *src, const bnd_tok_t *toks,
                                                      uint32_t start, uint32_t ident, uint32_t end) {
  uint32_t left = ident, right = ident;
  while (left > start && right < end && b_is_p(src, &toks[left - 1U], '(') && b_is_p(src, &toks[right + 1U], ')')) {
    left--;
    right++;
  }
  if (left == start || (toks[left - 1U].flags & BTF_PROP_ACCESS) ||
      !b_tok_eq(src, &toks[left - 1U], "typeof", 6U)) return NULL;
  if (right == end) return &toks[left - 1U];
  const bnd_tok_t *next = &toks[right + 1U];
  if (b_is_p(src, next, '.') || b_is_p(src, next, '[') || b_is_p(src, next, '(') ||
      b_tok_eq(src, next, "?.", 2U) || (next->kind == BT_TEMPLATE && src[next->start] == '`')) return NULL;
  return &toks[left - 1U];
}

/* Inspect tokens strictly before `tok_idx` (unwrapping enclosing `(`) in O(1) using the already-lexed token stream,
 * immune to line/block comments and regex literals (e.g. `/[//]/.test(""); ++x`, `delete ( // c\n ns.x)`). */
static uint32_t b_ref_prev_flags(const uint8_t *src, const bnd_tok_t *toks, uint32_t min_idx, uint32_t tok_idx) {
  uint32_t flags = 0U;
  uint32_t p = tok_idx;
  if (p > min_idx && (b_is_p(src, &toks[p - 1U], '(') || b_is_p(src, &toks[p - 1U], ']') || b_is_p(src, &toks[p - 1U], '}'))) {
    flags |= BND_REF_PREV_LPAREN;
  }
  while (p > min_idx && b_is_p(src, &toks[p - 1U], '(')) p--;
  if (p > min_idx) {
    const bnd_tok_t *pt = &toks[p - 1U];
    if (pt->kind == BT_PUNCT && pt->len == 2U &&
        ((src[pt->start] == '+' && src[pt->start + 1U] == '+') ||
         (src[pt->start] == '-' && src[pt->start + 1U] == '-'))) {
      flags |= BND_REF_PREV_UPDATE;
    } else if (pt->kind == BT_IDENT && b_tok_eq(src, pt, "delete", 6U)) {
      flags |= BND_REF_PREV_DELETE;
    } else if (p == tok_idx && pt->kind == BT_IDENT && b_tok_eq(src, pt, "new", 3U)) {
      /* Only direct `new ns.Ctor()`, NOT `new (ns.getCtor())()` where `new` applies to the call result! */
      flags |= BND_REF_PREV_NEW;
    } else if (b_is_p(src, pt, '(') || b_is_p(src, pt, ']') || b_is_p(src, pt, '}')) {
      flags |= BND_REF_PREV_LPAREN;
    }
  }
  return flags;
}

static bool b_is_regex_kw(_array const uint8_t *s, uint32_t st, uint32_t len)
  _requires(st <= s._length && len <= s._length - st)
  _ensures((len < 2U || len == 9U || len > 10U) ==> !return)
{
  switch (len) {
    case 2U:
      if (memcmp(s + st, "in", 2U) == 0) return true;
      if (memcmp(s + st, "do", 2U) == 0) return true;
      return false;
    case 3U:
      if (memcmp(s + st, "new", 3U) == 0) return true;
      return false;
    case 4U:
      if (memcmp(s + st, "case", 4U) == 0) return true;
      if (memcmp(s + st, "else", 4U) == 0) return true;
      if (memcmp(s + st, "void", 4U) == 0) return true;
      return false;
    case 5U:
      if (memcmp(s + st, "throw", 5U) == 0) return true;
      if (memcmp(s + st, "yield", 5U) == 0) return true;
      if (memcmp(s + st, "await", 5U) == 0) return true;
      return false;
    case 6U:
      if (memcmp(s + st, "return", 6U) == 0) return true;
      if (memcmp(s + st, "typeof", 6U) == 0) return true;
      if (memcmp(s + st, "delete", 6U) == 0) return true;
      if (memcmp(s + st, "export", 6U) == 0) return true;
      return false;
    case 7U:
      if (memcmp(s + st, "default", 7U) == 0) return true;
      if (memcmp(s + st, "extends", 7U) == 0) return true;
      return false;
    case 8U:
      if (memcmp(s + st, "debugger", 8U) == 0) return true;
      return false;
    case 10U:
      if (memcmp(s + st, "instanceof", 10U) == 0) return true;
      return false;
    default:
      return false;
  }
}

static bool b_is_ctrl_kw(_array const uint8_t *s, uint32_t st, uint32_t len)
  _requires(st <= s._length && len <= s._length - st)
  _ensures(return ==> (len == 2U || len == 3U || len == 4U || len == 5U))
{
  if (len == 2U) return s[st] == 'i' && s[st + 1U] == 'f';
  if (len == 3U) return s[st] == 'f' && s[st + 1U] == 'o' && s[st + 2U] == 'r';
  if (len == 4U) return s[st] == 'w' && s[st + 1U] == 'i' && s[st + 2U] == 't' && s[st + 3U] == 'h';
  if (len == 5U) return s[st] == 'w' && s[st + 1U] == 'h' && s[st + 2U] == 'i' && s[st + 3U] == 'l' && s[st + 4U] == 'e';
  return false;
}

static bool b_is_pure_comment(_array const uint8_t *s, uint32_t cs, uint32_t ce)
  _requires(cs <= ce && ce <= s._length)
  _ensures((ce - cs < 11U) ==> !return)
{
  if (ce - cs < 11U) return false;
  uint32_t limit = ce - 9U;
  for (uint32_t i = cs + 2U; i <= limit; i++)
    _invariant(i >= cs + 2U && i <= limit + 1U && limit == ce - 9U && ce <= s._length)
    _decreases(limit + 1U - i)
  {
    if (s[i] == '#' || s[i] == '@') {
      if (memcmp(s + i + 1U, "__PURE__", 8U) == 0) return true;
    }
  }
  return false;
}

static inline uint32_t b_uni_ws_len(_array const uint8_t *s, uint32_t len, uint32_t p, _nullable bool *is_nl)
  _requires(s._length == len && p < len)
  _ensures(return == 0U || return == 2U || return == 3U)
  _ensures(return <= len - p)
  _ensures((s[p] < 0xC2U) ==> return == 0U)
{
  uint8_t c = s[p];
  if (c == 0xC2U && len - p > 1U && s[p + 1U] == 0xA0U) return 2U;
  if (c == 0xEFU && len - p > 2U && s[p + 1U] == 0xBBU && s[p + 2U] == 0xBFU) return 3U;
  if (c == 0xE1U && len - p > 2U && s[p + 1U] == 0x9AU && s[p + 2U] == 0x80U) return 3U;
  if (c == 0xE3U && len - p > 2U && s[p + 1U] == 0x80U && s[p + 2U] == 0x80U) return 3U;
  if (c == 0xE2U && len - p > 2U) {
    if (s[p + 1U] == 0x80U) {
      uint8_t t = s[p + 2U];
      if (t == 0xA8U || t == 0xA9U) { if (is_nl) *is_nl = true; return 3U; }
      if ((t >= 0x80U && t <= 0x8AU) || t == 0xAFU) return 3U;
    } else if (s[p + 1U] == 0x81U && s[p + 2U] == 0x9FU) {
      return 3U;
    }
  }
  return 0U;
}

/* True when a `{` that would become token `count` opens the body of a function expression: `function [*] [name]
 * (...)` stands before it, and the `function` (or its `async`) is where an operand is expected. The `}` of such a
 * body ends an operand, as that of a class expression does: a `/` after it divides, and a `(` calls. */
static bool b_fn_expr_body_opens(const uint8_t *src, const bnd_tok_t *toks, uint32_t count, bool in_object, bool colon_is_ternary) {
  if (count < 3U || !b_is_p(src, &toks[count - 1U], ')')) return false;
  uint32_t pd = 1U, oi = count - 1U;
  while (oi > 0U && pd > 0U) {
    oi--;
    if (b_is_p(src, &toks[oi], ')')) pd++;
    else if (b_is_p(src, &toks[oi], '(')) pd--;
  }
  if (pd != 0U || oi == 0U) return false;
  uint32_t fi = oi - 1U;
  if (toks[fi].kind == BT_IDENT && !b_tok_eq(src, &toks[fi], "function", 8U) && fi > 0U) fi--; /* name */
  if (b_is_p(src, &toks[fi], '*') && fi > 0U) fi--;
  if (toks[fi].kind != BT_IDENT || (toks[fi].flags & BTF_PROP_ACCESS) || !b_tok_eq(src, &toks[fi], "function", 8U)) return false;
  if (fi > 0U && toks[fi - 1U].kind == BT_IDENT && !(toks[fi - 1U].flags & BTF_PROP_ACCESS) &&
      b_tok_eq(src, &toks[fi - 1U], "async", 5U) && !(toks[fi].flags & BTF_HAD_NL)) fi--;
  if (fi == 0U) return false; /* a declaration at the start of the file */
  const bnd_tok_t *pv = &toks[fi - 1U];
  if (pv->kind == BT_TEMPLATE) {
    /* `${function () {} / x}` */
    return pv->len >= 2U && src[pv->start + pv->len - 2U] == '$' && src[pv->start + pv->len - 1U] == '{';
  }
  if (pv->kind == BT_IDENT) {
    /* `await` is read as the operator, which it is in a module and in an async function: a line break after it
     * ends nothing. */
    static const char *const kw[] = { "typeof", "void", "new", "delete", "in", "instanceof", "case", "await" };
    static const char *const asi_kw[] = { "return", "throw", "yield" };
    if (pv->flags & BTF_PROP_ACCESS) return false;
    /* The `of` of `for (x of ...)` (the tokenizer tells it from a plain name, which ends an operand). */
    if (b_tok_eq(src, pv, "of", 2U)) return (pv->flags & BTF_EXPR_VALUE) == 0;
    for (size_t i = 0; i < sizeof(kw) / sizeof(kw[0]); i++) if (b_tok_eq(src, pv, kw[i], (uint32_t)strlen(kw[i]))) return true;
    /* A line break after `return` or `yield` ends the statement: a declaration follows. */
    if (toks[fi].flags & BTF_HAD_NL) return false;
    for (size_t i = 0; i < sizeof(asi_kw) / sizeof(asi_kw[0]); i++) if (b_tok_eq(src, pv, asi_kw[i], (uint32_t)strlen(asi_kw[i]))) return true;
    return false;
  }
  if (pv->kind != BT_PUNCT) return false;
  uint8_t c = src[pv->start];
  if (pv->len == 1U) {
    if (c == ':') return in_object || colon_is_ternary;
    return c == '=' || c == '(' || c == '[' || c == ',' || c == '?' || c == '!' || c == '+' || c == '-' || c == '*' ||
           c == '%' || c == '&' || c == '|' || c == '^' || c == '~' || c == '<' || c == '>' || c == '/';
  }
  /* `=>`, `&&`, `||`, `??`, `==`, `+=`, `...`, `**`, `<<`, ...: an operand follows. `++`/`--`/`?.`/`)`... do not. */
  if (pv->len == 2U && (c == '+' || c == '-') && src[pv->start + 1U] == c) return false;
  if (pv->len == 2U && c == '?' && src[pv->start + 1U] == '.') return false;
  return true;
}

static bool b_tokenize(const uint8_t *src, uint32_t len, bnd_tok_t **out_toks, uint32_t *out_count) {
  uint32_t cap = len / 4U + 32U;
  bnd_tok_t *toks = (bnd_tok_t *)malloc((size_t)cap * sizeof(bnd_tok_t));
  if (!toks) return false;
  uint32_t count = 0;

  uint32_t pos = 0;
  if (len >= 3U && src[0] == 0xEFU && src[1] == 0xBBU && src[2] == 0xBFU) pos = 3U;
  if (pos + 1U < len && src[pos] == '#' && src[pos + 1U] == '!') {
    while (pos < len && src[pos] != '\n' && src[pos] != '\r') pos++;
  }

  bool regex_allowed = true;
  uint8_t next_paren_ctrl = 0;
  uint32_t brace_depth = 0;

  uint8_t paren_ctrl[256];
  uint32_t paren_brace[256];
  uint32_t paren_sp = 0;
  uint32_t tmpl_braces[128];
  uint32_t tmpl_sp = 0;
  uint8_t brace_obj_buf[256];
  uint8_t *brace_obj = brace_obj_buf;
  uint32_t brace_obj_cap = 256U;
  uint32_t brace_sp = 0;
  uint32_t tern_buf[256];
  uint32_t *tern_cnt = tern_buf;
  uint32_t tern_cap = 256U;
  uint32_t tern_sp = 0;
  tern_cnt[0] = 0U;
  bool last_colon_ternary = false;
  #define TERN_PUSH() do { \
    tern_sp++; \
    if (tern_sp >= tern_cap) { \
      uint32_t _nc = tern_cap * 2U; \
      uint32_t *_na = (tern_cnt == tern_buf) \
        ? (uint32_t *)malloc((size_t)_nc * sizeof(uint32_t)) \
        : (uint32_t *)realloc(tern_cnt, (size_t)_nc * sizeof(uint32_t)); \
      if (!_na) goto fail; \
      if (tern_cnt == tern_buf) memcpy(_na, tern_buf, sizeof(tern_buf)); \
      tern_cnt = _na; \
      tern_cap = _nc; \
    } \
    tern_cnt[tern_sp] = 0U; \
  } while (0)
  uint32_t bracket_depth = 0U;
  uint32_t class_expr_buf[64U * 3U];
  uint32_t *class_expr_stk = class_expr_buf;
  uint32_t class_expr_sp = 0U;
  uint32_t class_expr_cap = 64U;

  while (pos < len) {
    bool had_nl = false;
    bool pure_before = false;
    while (pos < len) {
      uint8_t c = src[pos];
      if (__builtin_expect(c > ' ' && c < 0x80U && c != '/', 1)) break;
      if (c == ' ' || c == '\t' || c == '\v' || c == '\f' || c == '\n' || c == '\r') {
#if defined(TMT_HAS_NEON_SCAN) || defined(TMT_HAS_SSE2_SCAN)
        if (len - pos >= 16U) {
          unsigned adv = tmt_space_run(src + pos, &had_nl);
          if (adv > 0U) { pos += adv; continue; }
        }
#endif
        if (c == '\n' || c == '\r') had_nl = true;
        pos++;
        continue;
      }
      if (c >= 0x80U) {
        bool uni_nl = false;
        uint32_t wl = b_uni_ws_len(src, len, pos, &uni_nl);
        if (wl > 0U) { if (uni_nl) had_nl = true; pos += wl; continue; }
      }
      if (c == '/' && pos + 1U < len) {
        if (src[pos + 1U] == '/') {
          pos += 2U;
#if defined(TMT_HAS_NEON_SCAN)
          {
            uint8x16_t vnl = vdupq_n_u8('\n'), vcr = vdupq_n_u8('\r'), ve2 = vdupq_n_u8(0xE2U);
            while (len - pos >= 16U) {
              uint8x16_t v = vld1q_u8(src + pos);
              uint8x16_t m = vorrq_u8(vorrq_u8(vceqq_u8(v, vnl), vceqq_u8(v, vcr)), vceqq_u8(v, ve2));
              if (vmaxvq_u8(m) != 0) break;
              pos += 16U;
            }
          }
#elif defined(TMT_HAS_SSE2_SCAN)
          {
            __m128i vnl = _mm_set1_epi8('\n'), vcr = _mm_set1_epi8('\r'), ve2 = _mm_set1_epi8((char)0xE2U);
            while (len - pos >= 16U) {
              __m128i v = _mm_loadu_si128((const __m128i *)(src + pos));
              __m128i m = _mm_or_si128(_mm_or_si128(_mm_cmpeq_epi8(v, vnl), _mm_cmpeq_epi8(v, vcr)),
                                       _mm_cmpeq_epi8(v, ve2));
              if (_mm_movemask_epi8(m) != 0) break;
              pos += 16U;
            }
          }
#endif
          while (pos < len) {
            uint8_t lc = src[pos];
            if (lc == '\n' || lc == '\r') break;
            if (lc == 0xE2U && pos + 2U < len && src[pos + 1U] == 0x80U &&
                (src[pos + 2U] == 0xA8U || src[pos + 2U] == 0xA9U)) break;
            pos++;
          }
          continue;
        }
        if (src[pos + 1U] == '*') {
          uint32_t cs = pos;
          pos += 2U;
#if defined(TMT_HAS_NEON_SCAN)
          {
            uint8x16_t vst = vdupq_n_u8('*'), vnl = vdupq_n_u8('\n'), vcr = vdupq_n_u8('\r'), ve2 = vdupq_n_u8(0xE2U);
            while (len - pos >= 17U) {
              uint8x16_t v = vld1q_u8(src + pos);
              uint8x16_t m = vorrq_u8(vceqq_u8(v, vst),
                                      vorrq_u8(vorrq_u8(vceqq_u8(v, vnl), vceqq_u8(v, vcr)), vceqq_u8(v, ve2)));
              if (vmaxvq_u8(m) != 0) break;
              pos += 16U;
            }
          }
#elif defined(TMT_HAS_SSE2_SCAN)
          {
            __m128i vst = _mm_set1_epi8('*'), vnl = _mm_set1_epi8('\n'), vcr = _mm_set1_epi8('\r'), ve2 = _mm_set1_epi8((char)0xE2U);
            while (len - pos >= 17U) {
              __m128i v = _mm_loadu_si128((const __m128i *)(src + pos));
              __m128i m = _mm_or_si128(_mm_cmpeq_epi8(v, vst),
                                       _mm_or_si128(_mm_or_si128(_mm_cmpeq_epi8(v, vnl), _mm_cmpeq_epi8(v, vcr)),
                                                    _mm_cmpeq_epi8(v, ve2)));
              if (_mm_movemask_epi8(m) != 0) break;
              pos += 16U;
            }
          }
#endif
          while (pos + 1U < len && !(src[pos] == '*' && src[pos + 1U] == '/')) {
            uint8_t bc = src[pos];
            if (bc == '\n' || bc == '\r') had_nl = true;
            else if (bc == 0xE2U && pos + 2U < len && src[pos + 1U] == 0x80U &&
                     (src[pos + 2U] == 0xA8U || src[pos + 2U] == 0xA9U)) {
              had_nl = true;
              pos += 3U;
              continue;
            }
            pos++;
          }
          if (pos + 1U < len) pos += 2U; else pos = len;
          if (b_is_pure_comment(src, cs, pos)) pure_before = true;
          continue;
        }
      }
      break;
    }
    if (pos >= len) break;

    if (count >= cap) {
      uint32_t ncap = cap * 2U;
      if (ncap < cap || ncap > (uint32_t)(0x3FFFFFFFU / sizeof(bnd_tok_t))) goto fail;
      bnd_tok_t *nt = (bnd_tok_t *)realloc(toks, (size_t)ncap * sizeof(bnd_tok_t));
      if (!nt) goto fail;
      toks = nt;
      cap = ncap;
    }

    uint8_t c = src[pos];
    uint16_t flags = (had_nl ? BTF_HAD_NL : 0) | (pure_before ? BTF_PURE_BEFORE : 0);

    /* Template continuation */
    if (c == '}' && tmpl_sp > 0 && brace_depth == tmpl_braces[tmpl_sp - 1U]) {
      uint32_t s = pos++;
      while (pos < len) {
        if (src[pos] == '\\') { pos += (pos + 1U < len) ? 2U : 1U; continue; }
        if (src[pos] == '`') { pos++; tmpl_sp--; break; }
        if (src[pos] == '$' && pos + 1U < len && src[pos + 1U] == '{') { pos += 2U; break; }
        pos++;
      }
      toks[count++] = (bnd_tok_t){ s, pos - s, BT_TEMPLATE, flags | BTF_EXPR_VALUE };
      regex_allowed = (src[pos - 1U] == '{');
      next_paren_ctrl = false;
      continue;
    }

    if (c == '`') {
      uint32_t s = pos++;
      bool opens = false;
      while (pos < len) {
        if (src[pos] == '\\') { pos += (pos + 1U < len) ? 2U : 1U; continue; }
        if (src[pos] == '`') { pos++; break; }
        if (src[pos] == '$' && pos + 1U < len && src[pos + 1U] == '{') {
          pos += 2U;
          opens = true;
          if (tmpl_sp < 128U) tmpl_braces[tmpl_sp++] = brace_depth;
          break;
        }
        pos++;
      }
      toks[count++] = (bnd_tok_t){ s, pos - s, BT_TEMPLATE, flags | BTF_EXPR_VALUE };
      regex_allowed = opens;
      next_paren_ctrl = false;
      continue;
    }

    if (c == '\'' || c == '"') {
      uint32_t s = pos++;
      while (pos < len) {
        while (len - pos >= 16U) {
          unsigned adv = tmt_simd_scan(src + pos, c, '\\');
          pos += adv;
          if (adv < 16U) break;
        }
        if (pos >= len) break;
        if (src[pos] == c) { pos++; break; }
        if (src[pos] == '\\') {
          /* A line continuation may be CR LF: both belong to it. */
          pos += (pos + 2U < len && src[pos + 1U] == '\r' && src[pos + 2U] == '\n') ? 3U : (pos + 1U < len) ? 2U : 1U;
          continue;
        }
        if (src[pos] == '\n' || src[pos] == '\r') break;
        pos++;
      }
      toks[count++] = (bnd_tok_t){ s, pos - s, BT_STRING, flags | BTF_EXPR_VALUE };
      regex_allowed = false;
      next_paren_ctrl = false;
      continue;
    }

    if (b_is_id_start(c)) {
      uint32_t s = pos++;
#if defined(TMT_HAS_NEON_SCAN) || defined(TMT_HAS_SSE2_SCAN)
      uint32_t s0 = pos;
      while (pos < len && src[pos] < 0x80U && b_is_id_cont(src[pos])) {
        pos++;
        if (pos - s0 == 4U) {
          while (len - pos >= 16U) {
            unsigned run = tmt_ident_run(src + pos);
            pos += run;
            if (run < 16U) goto b_id_tail;
          }
          break;
        }
      }
b_id_tail:
#endif
      while (pos < len && b_is_id_cont(src[pos])) {
        if (src[pos] >= 0x80U && b_uni_ws_len(src, len, pos, NULL) > 0U) break;
        pos++;
      }
      uint32_t tlen = pos - s;
      bool prev_dot = (count > 0 && toks[count - 1U].kind == BT_PUNCT &&
                       ((toks[count - 1U].len == 1U && (src[toks[count - 1U].start] == '.' || src[toks[count - 1U].start] == '#')) ||
                        (toks[count - 1U].len == 2U && src[toks[count - 1U].start] == '?' &&
                         src[toks[count - 1U].start + 1U] == '.')));
      if (prev_dot) flags |= BTF_PROP_ACCESS;
      bool ppi_is_var = (count >= 2U && toks[count - 2U].kind == BT_IDENT &&
                         !(toks[count - 2U].flags & BTF_PROP_ACCESS) && b_tok_eq(src, &toks[count - 2U], "var", 3U));
      bool prev_decl_kw = (count > 0U && toks[count - 1U].kind == BT_IDENT &&
                           !(toks[count - 1U].flags & BTF_PROP_ACCESS) &&
                           (b_tok_eq(src, &toks[count - 1U], "var", 3U) || b_tok_eq(src, &toks[count - 1U], "const", 5U) ||
                            (b_tok_eq(src, &toks[count - 1U], "let", 3U) && !ppi_is_var)));
      bool prev_for_of_lhs = (count > 0U && !prev_decl_kw &&
                              ((toks[count - 1U].flags & BTF_EXPR_VALUE) != 0U ||
                               (toks[count - 1U].kind == BT_PUNCT && toks[count - 1U].len == 1U &&
                                (src[toks[count - 1U].start] == '}' || src[toks[count - 1U].start] == ']'))));
      bool is_for_of = (!prev_dot && tlen == 2U && memcmp(src + s, "of", 2U) == 0 &&
                        paren_sp > 0U && paren_sp <= 256U && paren_ctrl[paren_sp - 1U] == 2U &&
                        brace_depth == paren_brace[paren_sp - 1U] && prev_for_of_lhs);
      if (!prev_dot && (b_is_regex_kw(src, s, tlen) || is_for_of)) {
        regex_allowed = true;
      } else {
        flags |= BTF_EXPR_VALUE;
        regex_allowed = false;
      }
      if (!prev_dot && tlen == 5U && memcmp(src + s, "class", 5U) == 0 && count > 0U) {
        uint32_t np = pos;
        while (np < len) {
          uint8_t nc = src[np];
          if (nc == ' ' || nc == '\t' || nc == '\n' || nc == '\r' || nc == '\f' || nc == '\v') { np++; continue; }
          if (nc >= 0x80U) { uint32_t uw = b_uni_ws_len(src, len, np, NULL); if (uw > 0U) { np += uw; continue; } }
          if (nc == '/' && np + 1U < len && src[np + 1U] == '/') {
            np += 2U;
            while (np < len && src[np] != '\n' && src[np] != '\r') {
              if (src[np] == 0xE2U && np + 2U < len && src[np + 1U] == 0x80U &&
                  (src[np + 2U] == 0xA8U || src[np + 2U] == 0xA9U)) break;
              np++;
            }
            continue;
          }
          if (nc == '/' && np + 1U < len && src[np + 1U] == '*') {
            np += 2U;
            while (np + 1U < len && !(src[np] == '*' && src[np + 1U] == '/')) np++;
            if (np + 1U < len) np += 2U; else np = len;
            continue;
          }
          break;
        }
        bool class_follow_ok = (np < len && (src[np] == '{' || b_is_id_start(src[np]) || src[np] == '\\'));
        const bnd_tok_t *pp = &toks[count - 1U];
        bool colon_expr = (pp->kind == BT_PUNCT && pp->len == 1U && src[pp->start] == ':' &&
                           (last_colon_ternary || (brace_sp > 0U && brace_obj[brace_sp - 1U] == 1U)));
        bool restrict_nl = (pp->kind == BT_IDENT && !(pp->flags & BTF_PROP_ACCESS) && had_nl &&
                            (b_tok_eq(src, pp, "return", 6U) || b_tok_eq(src, pp, "throw", 5U) ||
                             b_tok_eq(src, pp, "yield", 5U)));
        if (class_follow_ok && ((!restrict_nl && pp->kind == BT_IDENT && !(pp->flags & BTF_PROP_ACCESS) &&
             (b_tok_eq(src, pp, "return", 6U) || b_tok_eq(src, pp, "throw", 5U) ||
              b_tok_eq(src, pp, "yield", 5U) || b_tok_eq(src, pp, "await", 5U) ||
              b_tok_eq(src, pp, "in", 2U) || b_tok_eq(src, pp, "instanceof", 10U) ||
              (b_tok_eq(src, pp, "of", 2U) && !(pp->flags & BTF_EXPR_VALUE)) || b_tok_eq(src, pp, "typeof", 6U) ||
              b_tok_eq(src, pp, "new", 3U) || b_tok_eq(src, pp, "void", 4U) ||
              b_tok_eq(src, pp, "delete", 6U) || b_tok_eq(src, pp, "extends", 7U) ||
              b_tok_eq(src, pp, "case", 4U))) ||
            colon_expr ||
            (pp->kind == BT_TEMPLATE && pp->len >= 2U &&
             src[pp->start + pp->len - 2U] == '$' && src[pp->start + pp->len - 1U] == '{') ||
            (pp->kind == BT_PUNCT &&
             ((pp->len == 3U && src[pp->start] == '.' && src[pp->start + 1U] == '.' && src[pp->start + 2U] == '.') ||
              (!(pp->len == 2U && (src[pp->start] == '+' || src[pp->start] == '-') && src[pp->start + 1U] == src[pp->start]) &&
               (src[pp->start] == '=' || src[pp->start] == '(' || src[pp->start] == '[' ||
                src[pp->start] == ',' || src[pp->start] == '?' ||
                src[pp->start] == '+' || src[pp->start] == '-' || src[pp->start] == '*' ||
                src[pp->start] == '/' || src[pp->start] == '%' || src[pp->start] == '<' ||
                src[pp->start] == '>' || src[pp->start] == '^' || src[pp->start] == '&' ||
                src[pp->start] == '|' || src[pp->start] == '!' || src[pp->start] == '~')))))) {
          if (class_expr_sp >= class_expr_cap) {
            uint32_t ncap = class_expr_cap * 2U;
            if (ncap < class_expr_cap) goto fail;
            uint32_t *ns = (class_expr_stk == class_expr_buf)
              ? (uint32_t *)malloc((size_t)ncap * 3U * sizeof(uint32_t))
              : (uint32_t *)realloc(class_expr_stk, (size_t)ncap * 3U * sizeof(uint32_t));
            if (!ns) goto fail;
            if (class_expr_stk == class_expr_buf) memcpy(ns, class_expr_buf, (size_t)class_expr_sp * 3U * sizeof(uint32_t));
            class_expr_stk = ns;
            class_expr_cap = ncap;
          }
          class_expr_stk[class_expr_sp * 3U + 0U] = paren_sp;
          class_expr_stk[class_expr_sp * 3U + 1U] = brace_depth;
          class_expr_stk[class_expr_sp * 3U + 2U] = bracket_depth;
          class_expr_sp++;
        }
      }
      bool is_for_await = (next_paren_ctrl == 2U && !prev_dot && tlen == 5U && memcmp(src + s, "await", 5U) == 0 &&
                           count > 0U && toks[count - 1U].kind == BT_IDENT &&
                           b_tok_eq(src, &toks[count - 1U], "for", 3U));
      if (is_for_await || (!prev_dot && tlen == 3U && memcmp(src + s, "for", 3U) == 0)) {
        next_paren_ctrl = 2U;
      } else if (!prev_dot && b_is_ctrl_kw(src, s, tlen)) {
        next_paren_ctrl = 1U;
      } else {
        next_paren_ctrl = 0U;
      }
      toks[count++] = (bnd_tok_t){ s, tlen, BT_IDENT, flags };
      continue;
    }

    if ((c >= '0' && c <= '9') || (c == '.' && pos + 1U < len && src[pos + 1U] >= '0' && src[pos + 1U] <= '9')) {
      uint32_t s = pos;
      if (c == '0' && pos + 1U < len && (src[pos + 1U] == 'x' || src[pos + 1U] == 'X' ||
          src[pos + 1U] == 'b' || src[pos + 1U] == 'B' || src[pos + 1U] == 'o' || src[pos + 1U] == 'O')) {
        pos += 2U;
        while (pos < len && (b_is_id_cont(src[pos]) || src[pos] == '_')) pos++;
      } else {
        while (pos < len && ((src[pos] >= '0' && src[pos] <= '9') || src[pos] == '_')) pos++;
        if (pos < len && src[pos] == '.' && !(pos + 1U < len && src[pos + 1U] == '.')) {
          pos++;
          while (pos < len && ((src[pos] >= '0' && src[pos] <= '9') || src[pos] == '_')) pos++;
        }
        if (pos < len && (src[pos] == 'e' || src[pos] == 'E')) {
          pos++;
          if (pos < len && (src[pos] == '+' || src[pos] == '-')) pos++;
          while (pos < len && ((src[pos] >= '0' && src[pos] <= '9') || src[pos] == '_')) pos++;
        }
        if (pos < len && src[pos] == 'n') pos++;
      }
      toks[count++] = (bnd_tok_t){ s, pos - s, BT_NUMBER, flags | BTF_EXPR_VALUE };
      regex_allowed = false;
      next_paren_ctrl = false;
      continue;
    }

    if (c == '/' && regex_allowed) {
      uint32_t s = pos++;
      bool in_cls = false;
      while (pos < len) {
        if (src[pos] == '\\') { pos += (pos + 1U < len) ? 2U : 1U; continue; }
        if (src[pos] == '[') in_cls = true;
        else if (src[pos] == ']') in_cls = false;
        else if (src[pos] == '/' && !in_cls) {
          pos++;
          while (pos < len && b_is_id_cont(src[pos])) pos++;
          break;
        } else if (src[pos] == '\n' || src[pos] == '\r') break;
        pos++;
      }
      toks[count++] = (bnd_tok_t){ s, pos - s, BT_REGEX, flags | BTF_EXPR_VALUE };
      regex_allowed = false;
      next_paren_ctrl = false;
      continue;
    }

    uint32_t s = pos;
    uint32_t plen = 1U;
    uint8_t n1 = (pos + 1U < len) ? src[pos + 1U] : 0;
    uint8_t n2 = (pos + 2U < len) ? src[pos + 2U] : 0;
    if ((c == '.' && n1 == '.' && n2 == '.') ||
        (c == '=' && n1 == '=' && n2 == '=') ||
        (c == '!' && n1 == '=' && n2 == '=')) {
      plen = 3U;
    } else if ((c == '=' && (n1 == '>' || n1 == '=')) ||
               (c == '?' && (n1 == '?' || (n1 == '.' && !(n2 >= '0' && n2 <= '9')))) ||
               (c == '+' && (n1 == '+' || n1 == '=')) ||
               (c == '-' && (n1 == '-' || n1 == '=')) ||
               (c == '&' && n1 == '&') || (c == '|' && n1 == '|') ||
               (c == '!' && n1 == '=') || (c == '<' && n1 == '=') || (c == '>' && n1 == '=')) {
      plen = 2U;
    }
    pos += plen;

    if (plen == 1U) {
      if (c == '(') {
        if (paren_sp < 256U) {
          paren_ctrl[paren_sp] = next_paren_ctrl;
          paren_brace[paren_sp] = brace_depth;
        }
        paren_sp++;
        TERN_PUSH();
        regex_allowed = true;
      } else if (c == ')') {
        bool wc = false;
        if (paren_sp > 0) { paren_sp--; if (paren_sp < 256U) wc = (paren_ctrl[paren_sp] != 0); }
        if (tern_sp > 0U) tern_sp--;
        regex_allowed = wc;
        if (!wc) flags |= BTF_EXPR_VALUE;
      } else if (c == '{') {
        bool is_obj = false;
        bool is_cls_expr = false;
        if (class_expr_sp > 0U &&
            paren_sp == class_expr_stk[(class_expr_sp - 1U) * 3U + 0U] &&
            brace_depth == class_expr_stk[(class_expr_sp - 1U) * 3U + 1U] &&
            bracket_depth == class_expr_stk[(class_expr_sp - 1U) * 3U + 2U]) {
          bool is_fn_body = false;
          if (count > 0U) {
            const bnd_tok_t *pv = &toks[count - 1U];
            if (pv->kind == BT_PUNCT && pv->len == 2U && src[pv->start] == '=' && src[pv->start + 1U] == '>') {
              is_fn_body = true;
            } else if (pv->kind == BT_PUNCT && pv->len == 1U && src[pv->start] == ')') {
              uint32_t pd = 1U, oi = count - 1U;
              while (oi > 0U && pd > 0U) {
                oi--;
                if (toks[oi].kind == BT_PUNCT && toks[oi].len == 1U) {
                  if (src[toks[oi].start] == ')') pd++;
                  else if (src[toks[oi].start] == '(') pd--;
                }
              }
              if (pd == 0U && oi > 0U) {
                uint32_t fi = oi - 1U;
                if (toks[fi].kind == BT_IDENT && !(toks[fi].flags & BTF_PROP_ACCESS) && b_tok_eq(src, &toks[fi], "function", 8U)) is_fn_body = true;
                else if (fi > 0U && toks[fi].kind == BT_IDENT && toks[fi - 1U].kind == BT_IDENT &&
                         !(toks[fi - 1U].flags & BTF_PROP_ACCESS) && b_tok_eq(src, &toks[fi - 1U], "function", 8U)) is_fn_body = true;
                else if (fi > 0U && toks[fi].kind == BT_PUNCT && toks[fi].len == 1U && src[toks[fi].start] == '*' &&
                         toks[fi - 1U].kind == BT_IDENT && !(toks[fi - 1U].flags & BTF_PROP_ACCESS) && b_tok_eq(src, &toks[fi - 1U], "function", 8U)) is_fn_body = true;
                else if (fi > 1U && toks[fi].kind == BT_IDENT && toks[fi - 1U].kind == BT_PUNCT &&
                         toks[fi - 1U].len == 1U && src[toks[fi - 1U].start] == '*' &&
                         toks[fi - 2U].kind == BT_IDENT && !(toks[fi - 2U].flags & BTF_PROP_ACCESS) && b_tok_eq(src, &toks[fi - 2U], "function", 8U)) is_fn_body = true;
              }
            }
          }
          if (!is_fn_body) {
            is_cls_expr = true;
            class_expr_sp--;
          }
        }
        if (!is_cls_expr && count > 0) {
          const bnd_tok_t *prev = &toks[count - 1U];
          if (prev->kind == BT_PUNCT && !(prev->len == 2U && src[prev->start] == '=' && src[prev->start + 1U] == '>')) {
            uint8_t pc = src[prev->start];
            /* A `{` right after a postfix `++`/`--` is only valid on a new line (ASI): a block. */
            const bool is_update = prev->len == 2U && (pc == '+' || pc == '-') && src[prev->start + 1U] == pc;
            if (is_update) {
              is_obj = false;
            } else if (pc == '(' || pc == '[' || pc == ',' || pc == '=' || pc == '?' || pc == '!' || pc == '+' || pc == '-' ||
                       /* binary operators (`||`, `&&`, `|`, `&`, `^`, `*`, `/`, `%`, `<`, `>`, `**`, `<<`, ...),
                        * `~` and the spread `...`: an expression follows */
                       pc == '|' || pc == '&' || pc == '^' || pc == '*' || pc == '/' || pc == '%' || pc == '<' || pc == '>' ||
                       pc == '~' || pc == '.') {
              is_obj = true;
            } else if (pc == ':') {
              if (last_colon_ternary || (brace_sp > 0U && brace_obj[brace_sp - 1U] == 1U)) {
                is_obj = true;
              }
            }
          } else if (prev->kind == BT_IDENT && !(prev->flags & BTF_PROP_ACCESS) &&
                     (b_tok_eq(src, prev, "default", 7U) || b_tok_eq(src, prev, "typeof", 6U) ||
                      b_tok_eq(src, prev, "void", 4U) || b_tok_eq(src, prev, "delete", 6U) ||
                      b_tok_eq(src, prev, "in", 2U) || b_tok_eq(src, prev, "instanceof", 10U) ||
                      b_tok_eq(src, prev, "new", 3U) || b_tok_eq(src, prev, "case", 4U))) {
            /* Operators and clauses that an expression follows */
            is_obj = true;
          } else if (prev->kind == BT_IDENT && !(prev->flags & BTF_PROP_ACCESS) && !had_nl &&
                     (b_tok_eq(src, prev, "return", 6U) || b_tok_eq(src, prev, "throw", 5U) ||
                      b_tok_eq(src, prev, "yield", 5U) || b_tok_eq(src, prev, "await", 5U) ||
                      b_tok_eq(src, prev, "of", 2U))) {
            /* The same on one line; a line break ends `return`/`yield` (ASI), and `await`, `yield` or `of`
             * may also be a plain name that ends an expression statement before a block. */
            is_obj = true;
          } else if (prev->kind == BT_TEMPLATE && prev->len >= 2U && src[prev->start + prev->len - 1U] == '{' &&
                     src[prev->start + prev->len - 2U] == '$') {
            /* A template substitution holds an expression: `${{ x }.x}` */
            is_obj = true;
          }
        }
        if (brace_sp >= brace_obj_cap) {
          uint32_t ncap = brace_obj_cap * 2U;
          if (ncap < brace_obj_cap) goto fail;
          uint8_t *nb = (brace_obj == brace_obj_buf)
            ? (uint8_t *)malloc((size_t)ncap)
            : (uint8_t *)realloc(brace_obj, (size_t)ncap);
          if (!nb) goto fail;
          if (brace_obj == brace_obj_buf) memcpy(nb, brace_obj_buf, brace_sp);
          brace_obj = nb;
          brace_obj_cap = ncap;
        }
        const bool is_fn_expr = !is_obj && !is_cls_expr && b_fn_expr_body_opens(src, toks, count, brace_sp > 0U && brace_obj[brace_sp - 1U] == 1U, last_colon_ternary);
        brace_obj[brace_sp] = is_obj ? 1U : (is_cls_expr ? 2U : (is_fn_expr ? 3U : 0U));
        brace_sp++;
        TERN_PUSH();
        if (is_obj) flags |= BTF_OBJ_BRACE;
        brace_depth++;
        regex_allowed = true;
      } else if (c == '}') {
        uint8_t wo = 0U;
        if (brace_sp > 0) { brace_sp--; wo = brace_obj[brace_sp]; }
        if (tern_sp > 0U) tern_sp--;
        if (brace_depth > 0) brace_depth--;
        if (wo == 1U) { flags |= BTF_OBJ_BRACE | BTF_EXPR_VALUE; regex_allowed = false; }
        else if (wo == 2U || wo == 3U) { flags |= BTF_EXPR_VALUE; regex_allowed = false; } /* class or function expression */
        else regex_allowed = true;
      } else if (c == '[') {
        bracket_depth++;
        TERN_PUSH();
        regex_allowed = true;
      } else if (c == ']') {
        if (bracket_depth > 0U) bracket_depth--;
        if (tern_sp > 0U) tern_sp--;
        regex_allowed = false;
        flags |= BTF_EXPR_VALUE;
      } else if (c == '?') {
        tern_cnt[tern_sp]++;
        regex_allowed = true;
      } else if (c == ':') {
        if (tern_cnt[tern_sp] > 0U) {
          tern_cnt[tern_sp]--;
          last_colon_ternary = true;
        } else {
          last_colon_ternary = false;
        }
        regex_allowed = true;
      } else if (c == ';') {
        tern_cnt[tern_sp] = 0U;
        regex_allowed = true;
      } else {
        regex_allowed = true;
      }
    } else if (plen == 2U && (c == '+' || c == '-') && n1 == c) {
      /* `++`/`--` right after an operand on the same line is postfix: a `/` after it divides (`n++ / 2`). */
      regex_allowed = regex_allowed || had_nl;
      if (!regex_allowed) flags |= BTF_EXPR_VALUE;
    } else {
      regex_allowed = true;
    }
    next_paren_ctrl = false;
    toks[count++] = (bnd_tok_t){ s, plen, BT_PUNCT, flags };
  }

  #undef TERN_PUSH
  if (brace_obj != brace_obj_buf) free(brace_obj);
  if (class_expr_stk != class_expr_buf) free(class_expr_stk);
  if (tern_cnt != tern_buf) free(tern_cnt);
  *out_toks = toks;
  *out_count = count;
  return true;
fail:
  if (brace_obj != brace_obj_buf) free(brace_obj);
  if (class_expr_stk != class_expr_buf) free(class_expr_stk);
  if (tern_cnt != tern_buf) free(tern_cnt);
  free(toks);
  return false;
}

/* Rewrites, in place, every identifier token `arguments` of the statement `code` that names a binding (not a
 * private name `#arguments` or a property after `.`) to a name of the same length that no identifier of the
 * statement uses (`$` and 8 base-36 digits). For the caller that asks a JavaScript parser what `await` means in
 * a statement of an ES module: `arguments` is an ordinary free identifier there, but a SyntaxError in the class
 * contexts used for that question, and no other token of the statement depends on its spelling. Strings,
 * templates, comments and regular expressions are left alone. Returns false when out of memory. */
static uint32_t b_base36_digit(uint8_t c)
  _ensures(return <= 36U)
  _ensures((c >= 48 && c <= 57) ==> return == (uint32_t)(c - 48))
  _ensures((c >= 97 && c <= 122) ==> return == (uint32_t)(c - 97) + 10U)
  _ensures((return == 36U) == !((c >= 48 && c <= 57) || (c >= 97 && c <= 122)))
{
  if (c >= '0' && c <= '9') return (uint32_t)(c - '0');
  if (c >= 'a' && c <= 'z') return (uint32_t)(c - 'a') + 10U;
  return 36U;
}

bool bnd_neutralize_arguments_identifiers(uint8_t *code, uint32_t len) {
  static const char name[] = "arguments";
  const uint32_t name_len = (uint32_t)(sizeof(name) - 1U);
  bnd_tok_t *toks = NULL;
  uint32_t n = 0;
  if (len < name_len) return true;
  if (!b_tokenize(code, len, &toks, &n)) return false;
  /* Candidate `i` is `$` followed by `i` in 8 base-36 digits; one of the first n + 1 is unused. */
  uint8_t *used = (uint8_t *)calloc((size_t)n + 1U, 1U);
  if (!used) { free(toks); return false; }
  for (uint32_t i = 0; i < n; i++) {
    const bnd_tok_t *t = &toks[i];
    if (t->kind != BT_IDENT || t->len != name_len || code[t->start] != '$') continue;
    uint64_t v = 0;
    uint32_t j = 1U;
    for (; j < name_len; j++) {
      uint32_t d = b_base36_digit(code[t->start + j]);
      if (d >= 36U) break;
      v = v * 36U + d;
    }
    if (j == name_len && v <= (uint64_t)n) used[v] = 1U;
  }
  uint32_t pick = 0;
  while (pick < n && used[pick]) pick++;
  free(used);
  char repl[16];
  uint32_t v = pick;
  repl[0] = '$';
  for (uint32_t j = name_len - 1U; j >= 1U; j--) {
    uint32_t d = v % 36U;
    repl[j] = (char)(d < 10U ? '0' + d : 'a' + (d - 10U));
    v /= 36U;
  }
  for (uint32_t i = 0; i < n; i++) {
    const bnd_tok_t *t = &toks[i];
    if (t->kind != BT_IDENT || t->len != name_len || t->start > len || len - t->start < name_len) continue;
    if (memcmp(code + t->start, name, name_len) != 0) continue;
    if (t->start > 0U && code[t->start - 1U] == '#') continue;
    if (t->flags & BTF_PROP_ACCESS) continue;
    if (i > 0U && toks[i - 1U].kind == BT_PUNCT &&
        ((toks[i - 1U].len == 1U && code[toks[i - 1U].start] == '.') ||
         (toks[i - 1U].len == 2U && code[toks[i - 1U].start] == '?' && code[toks[i - 1U].start + 1U] == '.'))) continue;
    memcpy(code + t->start, repl, name_len);
  }
  free(toks);
  return true;
}

static int bnd_hex_val(uint8_t c)
  _ensures(return >= -1 && return <= 15)
  _ensures((c >= 48 && c <= 57) ==> return == (int)(c - 48))
  _ensures((c >= 97 && c <= 102) ==> return == (int)(c - 87))
  _ensures((c >= 65 && c <= 70) ==> return == (int)(c - 55))
  _ensures((return == -1) == !((c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70)))
{
  if (c >= '0' && c <= '9') return (int)(c - '0');
  if (c >= 'a' && c <= 'f') return (int)(c - 'a' + 10);
  if (c >= 'A' && c <= 'F') return (int)(c - 'A' + 10);
  return -1;
}

static size_t bnd_encode_utf8(uint32_t cp, _array char out[4])
  _requires(out._length >= 4U)
  _ensures(return <= 4U)
  _ensures((cp <= 0x7FU) ==> return == 1U)
  _ensures((cp > 0x7FU && cp <= 0x7FFU) ==> return == 2U)
  _ensures((cp > 0x7FFU && cp <= 0xFFFFU) ==> return == 3U)
  _ensures((cp > 0xFFFFU && cp <= 0x10FFFFU) ==> return == 4U)
  _ensures((cp > 0x10FFFFU) ==> return == 0U)
{
  if (cp <= 0x7FU) { out[0] = (char)cp; return 1U; }
  if (cp <= 0x7FFU) {
    out[0] = (char)(0xC0U | (cp >> 6));
    out[1] = (char)(0x80U | (cp & 0x3FU));
    return 2U;
  }
  if (cp <= 0xFFFFU) {
    out[0] = (char)(0xE0U | (cp >> 12));
    out[1] = (char)(0x80U | ((cp >> 6) & 0x3FU));
    out[2] = (char)(0x80U | (cp & 0x3FU));
    return 3U;
  }
  if (cp <= 0x10FFFFU) {
    out[0] = (char)(0xF0U | (cp >> 18));
    out[1] = (char)(0x80U | ((cp >> 12) & 0x3FU));
    out[2] = (char)(0x80U | ((cp >> 6) & 0x3FU));
    out[3] = (char)(0x80U | (cp & 0x3FU));
    return 4U;
  }
  return 0U;
}

static char *unquote_str(const uint8_t *src, const bnd_tok_t *t) {
  if (t->len < 2U) return bnd_strdup("");
  const uint8_t *s = src + t->start + 1U;
  uint32_t len = t->len - 2U;
  char *out = (char *)malloc((size_t)len + 4U);
  if (!out) return NULL;
  size_t w = 0;
  for (uint32_t i = 0; i < len; ) {
    if (s[i] != '\\' || i + 1U >= len) {
      out[w++] = (char)s[i++];
      continue;
    }
    i++; /* skip '\\' */
    uint8_t esc = s[i++];
    if (esc == 'n') { out[w++] = '\n'; }
    else if (esc == 'r') { out[w++] = '\r'; }
    else if (esc == 't') { out[w++] = '\t'; }
    else if (esc == 'b') { out[w++] = '\b'; }
    else if (esc == 'f') { out[w++] = '\f'; }
    else if (esc == 'v') { out[w++] = '\v'; }
    else if (esc == '0' && (i >= len || s[i] < '0' || s[i] > '9')) { out[w++] = '\0'; }
    else if (esc == '\n') { /* a line continuation stands for nothing */ }
    else if (esc == '\r') { if (i < len && s[i] == '\n') i++; }
    else if (esc == 0xE2U && i + 1U < len && s[i] == 0x80U && (s[i + 1U] == 0xA8U || s[i + 1U] == 0xA9U)) { i += 2U; }
    else if (esc == 'x' && i + 1U < len) {
      int h0 = bnd_hex_val(s[i]), h1 = bnd_hex_val(s[i + 1U]);
      if (h0 >= 0 && h1 >= 0) {
        char u8[4];
        size_t ul = bnd_encode_utf8((uint32_t)((h0 << 4) | h1), u8);
        memcpy(out + w, u8, ul);
        w += ul;
        i += 2U;
      } else {
        out[w++] = 'x';
      }
    } else if (esc == 'u' && i < len && s[i] == '{') {
      uint32_t j = i + 1U;
      uint32_t cp = 0;
      bool ok = (j < len && s[j] != '}');
      while (j < len && s[j] != '}') {
        int hv = bnd_hex_val(s[j++]);
        if (hv < 0 || cp > 0x10FFFFU) { ok = false; break; }
        cp = (cp << 4) | (uint32_t)hv;
      }
      if (ok && j < len && s[j] == '}' && cp <= 0x10FFFFU) {
        char u8[4];
        size_t ul = bnd_encode_utf8(cp, u8);
        memcpy(out + w, u8, ul);
        w += ul;
        i = j + 1U;
      } else {
        out[w++] = 'u';
      }
    } else if (esc == 'u' && i + 3U < len) {
      int h0 = bnd_hex_val(s[i]), h1 = bnd_hex_val(s[i + 1U]);
      int h2 = bnd_hex_val(s[i + 2U]), h3 = bnd_hex_val(s[i + 3U]);
      if (h0 >= 0 && h1 >= 0 && h2 >= 0 && h3 >= 0) {
        uint32_t cp = (uint32_t)((h0 << 12) | (h1 << 8) | (h2 << 4) | h3);
        char u8[4];
        size_t ul = bnd_encode_utf8(cp, u8);
        memcpy(out + w, u8, ul);
        w += ul;
        i += 4U;
      } else {
        out[w++] = 'u';
      }
    } else {
      out[w++] = (char)esc;
    }
  }
  out[w] = '\0';
  return out;
}

static uint32_t find_close(_array const uint8_t *src, _array const bnd_tok_t *toks, uint32_t n,
                           uint32_t open_i, uint8_t op, uint8_t cl)
  _requires(toks._length >= n && open_i <= n && n <= 0x7ffffffeU)
  _requires(_forall(uint32_t j, j < n ==> (toks[j].start <= src._length && toks[j].len <= src._length - toks[j].start)))
  _ensures(return >= open_i && return <= n)
{
  uint32_t d = 0U;
  for (uint32_t i = open_i; i < n; i++)
    _invariant(_live(i) && _live(d) && i >= open_i && i <= n)
    _invariant(toks._length >= n && _forall(uint32_t j, j < n ==> (toks[j].start <= src._length && toks[j].len <= src._length - toks[j].start)))
    _decreases(n - i)
  {
    bnd_tok_t tok = toks[i];
    if (b_is_p(src, &tok, op)) d++;
    else if (b_is_p(src, &tok, cl)) {
      if (d == 0U) return n;
      d--;
      if (d == 0U) return i;
    }
  }
  return n;
}

/* After the end of an operand (`prev`), the token `cur` on a new line can only start a statement: no expression goes
 * on with a name, a literal, a block or a prefix operator. */
static bool bnd_asi_after_operand(_array const uint8_t *src, const bnd_tok_t *prev, const bnd_tok_t *cur)
  _requires(cur->start <= src._length && cur->len <= src._length - cur->start)
  _ensures((cur->kind == BT_STRING || cur->kind == BT_NUMBER || cur->kind == BT_REGEX) ==> return)
  _ensures((cur->kind != BT_IDENT && cur->kind != BT_STRING && cur->kind != BT_NUMBER &&
            cur->kind != BT_REGEX && cur->kind != BT_PUNCT) ==> !return)
  _ensures((cur->kind == BT_IDENT && (cur->flags & BTF_PROP_ACCESS) != 0U) ==> !return)
{
  (void)prev;
  uint32_t st = cur->start;
  uint32_t n = cur->len;
  if (cur->kind == BT_IDENT) {
    if ((cur->flags & BTF_PROP_ACCESS) != 0U) return false;
    if (n == 2U) {
      if (memcmp(src + st, "in", 2U) == 0) return false;
    }
    if (n == 7U) {
      if (memcmp(src + st, "extends", 7U) == 0) return false; /* `class A <newline> extends B {}` */
    }
    if (n == 10U) {
      if (memcmp(src + st, "instanceof", 10U) == 0) return false;
    }
    return true;
  }
  if (cur->kind == BT_STRING || cur->kind == BT_NUMBER || cur->kind == BT_REGEX) return true;
  if (cur->kind != BT_PUNCT) return false; /* a template tags the operand */
  if (n == 1U) {
    uint8_t c = src[st];
    return c == '{' || c == '}' || c == ';' || c == '!' || c == '~' || c == '@' || c == '#';
  }
  if (n == 2U) {
    if (memcmp(src + st, "++", 2U) == 0) return true;
    if (memcmp(src + st, "--", 2U) == 0) return true;
  }
  return false;
}

/* True when the statement goes on after the token `tp` whatever the next line starts with. A statement ends after an
 * operand (the tokenizer marks its last token, a postfix `++` included) or after `debugger`. It does not end after an
 * operator, after the head of `if`/`for`/`while`/`with`, or after a word that a declaration goes on from. */
static bool bnd_is_asi_prev_cont(_array const uint8_t *src, const bnd_tok_t *tp)
  _requires(tp->start <= src._length && tp->len <= src._length - tp->start)
  _ensures(((tp->flags & BTF_EXPR_VALUE) == 0U && tp->kind != BT_IDENT) ==> return)
  _ensures(((tp->flags & BTF_EXPR_VALUE) == 0U && tp->len != 8U) ==> return)
  _ensures(((tp->flags & BTF_EXPR_VALUE) != 0U && tp->kind != BT_IDENT) ==> !return)
  _ensures(((tp->flags & BTF_EXPR_VALUE) != 0U && (tp->flags & BTF_PROP_ACCESS) != 0U) ==> !return)
{
  if ((tp->flags & BTF_EXPR_VALUE) == 0U) {
    if (tp->kind != BT_IDENT) return true;
    if (b_tok_eq(src, tp, "debugger", 8U)) return false;
    return true;
  }
  if (tp->kind != BT_IDENT) return false;
  if ((tp->flags & BTF_PROP_ACCESS) != 0U) return false;
  if (b_tok_eq(src, tp, "var", 3U)) return true;
  if (b_tok_eq(src, tp, "let", 3U)) return true;
  if (b_tok_eq(src, tp, "const", 5U)) return true;
  if (b_tok_eq(src, tp, "class", 5U)) return true;
  if (b_tok_eq(src, tp, "async", 5U)) return true;
  if (b_tok_eq(src, tp, "import", 6U)) return true;
  if (b_tok_eq(src, tp, "function", 8U)) return true;
  return false;
}

/*
 * Determine if a `const/let/var` initializer token slice `[s, e)` is provably side-effect-free.
 * Uses a strict allowlist: unknown expressions, BigInt arithmetic, `undefined` (which can be shadowed),
 * spreads, compound assignments, getters, and unannotated calls return false.
 */
static bool expr_is_pure_depth(const uint8_t *src, const bnd_tok_t *toks, uint32_t s, uint32_t e, uint32_t rec_depth) {
  if (rec_depth > 8U) return false;
  if (s >= e) return true;
  /* Strip at most 4 outer grouping paren pairs iteratively (O(N), no quadratic recursion) */
  for (uint32_t pd = 0; pd < 4U && s + 1U < e && b_is_p(src, &toks[s], '(') && b_is_p(src, &toks[e - 1U], ')') &&
       !(toks[s].flags & BTF_PURE_BEFORE); pd++) {
    uint32_t cp = find_close(src, toks, e, s, '(', ')');
    if (cp == e - 1U) { s++; e--; }
    else break;
  }
  if (s >= e) return true;
  /* `void <literal>` or `void (<pure_expr>)` when it spans the entire `[s, e)` (never `void 0 + /re/`) */
  if (toks[s].kind == BT_IDENT && !(toks[s].flags & BTF_PROP_ACCESS) &&
      b_tok_eq(src, &toks[s], "void", 4U) && s + 1U < e) {
    if (s + 2U == e) {
      return expr_is_pure_depth(src, toks, s + 1U, e, rec_depth + 1U);
    }
    if (b_is_p(src, &toks[s + 1U], '(') && find_close(src, toks, e, s + 1U, '(', ')') == e - 1U) {
      return expr_is_pure_depth(src, toks, s + 2U, e - 1U, rec_depth + 1U);
    }
    return false;
  }
  /* Function or class expression is pure ONLY when it spans the entire `[s, e)` slice (not `(fn(){}, sideEffect())`) */
  if (toks[s].kind == BT_IDENT && (b_tok_eq(src, &toks[s], "function", 8U) ||
      b_tok_eq(src, &toks[s], "class", 5U) ||
      (b_tok_eq(src, &toks[s], "async", 5U) && s + 1U < e && b_tok_eq(src, &toks[s + 1U], "function", 8U)))) {
    uint32_t body_open = e;
    bool is_cls = b_tok_eq(src, &toks[s], "class", 5U);
    for (uint32_t k = s + 1U; k < e; k++) {
      if (b_is_p(src, &toks[k], '(') && !is_cls) {
        uint32_t cp = find_close(src, toks, e, k, '(', ')');
        if (cp < e) k = cp;
        continue;
      }
      if (b_is_p(src, &toks[k], '{')) { body_open = k; break; }
      if (is_cls && toks[k].kind == BT_IDENT && b_tok_eq(src, &toks[k], "extends", 7U)) return false;
      if (is_cls && b_is_p(src, &toks[k], '@')) return false;
    }
    if (body_open >= e) return false;
    uint32_t body_close = find_close(src, toks, e, body_open, '{', '}');
    if (body_close != e - 1U) return false; /* Trailing tokens (e.g. `, sideEffect()` or `()` IIFE) -> NOT pure! */
    if (is_cls) {
      uint32_t depth = 0, pdepth = 0;
      for (uint32_t k = body_open; k <= body_close; k++) {
        if (b_is_p(src, &toks[k], '{')) { depth++; continue; }
        if (b_is_p(src, &toks[k], '}')) { if (depth > 0) depth--; continue; }
        if (b_is_p(src, &toks[k], '(')) { pdepth++; continue; }
        if (b_is_p(src, &toks[k], ')')) { if (pdepth > 0) pdepth--; continue; }
        if (depth == 1U && pdepth == 0) {
          if (toks[k].kind == BT_IDENT && b_tok_eq(src, &toks[k], "static", 6U)) return false;
          if (b_is_p(src, &toks[k], '[')) return false;
          if (b_is_p(src, &toks[k], '@')) return false;
        }
      }
    }
    return true;
  }
  /* Arrow function `(a, b) => ...`, `x => ...`, `async (a, b) => ...`, `async x => ...`
   * Must span the entire `[s, e)` slice (no top-level `,` after arrow body)! */
  uint32_t arrow_body = e;
  {
    uint32_t as = s;
    if (toks[as].kind == BT_IDENT && b_tok_eq(src, &toks[as], "async", 5U) && as + 1U < e) as++;
    if (b_is_p(src, &toks[as], '(')) {
      uint32_t cp = find_close(src, toks, e, as, '(', ')');
      if (cp + 1U < e && toks[cp + 1U].kind == BT_PUNCT && toks[cp + 1U].len == 2U &&
          src[toks[cp + 1U].start] == '=' && src[toks[cp + 1U].start + 1U] == '>') {
        arrow_body = cp + 2U;
      }
    } else if (toks[as].kind == BT_IDENT && as + 1U < e &&
               toks[as + 1U].kind == BT_PUNCT && toks[as + 1U].len == 2U &&
               src[toks[as + 1U].start] == '=' && src[toks[as + 1U].start + 1U] == '>') {
      arrow_body = as + 2U;
    }
  }
  if (arrow_body < e) {
    if (b_is_p(src, &toks[arrow_body], '{')) {
      return find_close(src, toks, e, arrow_body, '{', '}') == e - 1U;
    }
    /* Concise arrow: the body must reach the end of the slice. Not so with a top-level comma (`() => 1, sideEffect()`),
     * or when a line break or the block body of an inner arrow ends the expression and more tokens follow. */
    uint32_t pd = 0, bd = 0, cd = 0;
    for (uint32_t k = arrow_body; k < e; k++) {
      if (pd == 0 && bd == 0 && cd == 0) {
        if (b_is_p(src, &toks[k], ',')) return false;
        if (k > arrow_body) {
          const bnd_tok_t *pv = &toks[k - 1U];
          if (b_is_p(src, pv, '}') && !(pv->flags & BTF_EXPR_VALUE)) return false;
          if ((toks[k].flags & BTF_HAD_NL) && bnd_asi_after_operand(src, pv, &toks[k]) && !bnd_is_asi_prev_cont(src, pv)) return false;
        }
      }
      if (b_is_p(src, &toks[k], '(')) pd++;
      else if (b_is_p(src, &toks[k], ')') && pd > 0) pd--;
      else if (b_is_p(src, &toks[k], '[')) bd++;
      else if (b_is_p(src, &toks[k], ']') && bd > 0) bd--;
      else if (b_is_p(src, &toks[k], '{')) cd++;
      else if (b_is_p(src, &toks[k], '}') && cd > 0) cd--;
    }
    return true;
  }
  /* PURE-annotated fn(args...), new Ctor(args...), or pure-callee IIFE `(#__PURE__ (() => { ... })(args...))` */
  if (toks[s].flags & BTF_PURE_BEFORE) {
    uint32_t k = s;
    if (toks[k].kind == BT_IDENT && b_tok_eq(src, &toks[k], "new", 3U)) k++;
    if (k < e && b_is_p(src, &toks[k], '(')) {
      /* PURE IIFE: `#__PURE__ (fn)(args...)` — callee `(fn)` itself must be pure (no comma-expr side effects!) */
      uint32_t fn_cp = find_close(src, toks, e, k, '(', ')');
      if (fn_cp + 1U < e && b_is_p(src, &toks[fn_cp + 1U], '(') &&
          k + 1U < fn_cp && expr_is_pure_depth(src, toks, k + 1U, fn_cp, rec_depth + 1U)) {
        k = fn_cp + 1U;
      } else {
        k = e;
      }
    } else if (k < e && toks[k].kind == BT_IDENT && !(toks[k].flags & BTF_PROP_ACCESS)) {
      /* Callee must be a simple identifier before `(` (property access `obj.method()` may invoke a getter). */
      k++;
    } else {
      k = e;
    }
    if (k < e && b_is_p(src, &toks[k], '(')) {
      uint32_t cp = find_close(src, toks, e, k, '(', ')');
      if (cp == e - 1U) {
        /* Split argument list on top-level commas and verify every argument is provably pure. */
        uint32_t arg_s = k + 1U;
        uint32_t pd = 0, bd = 0, cd = 0;
        for (uint32_t a = k + 1U; a <= cp; a++) {
          if (a == cp || (pd == 0 && bd == 0 && cd == 0 && b_is_p(src, &toks[a], ','))) {
            if (a > arg_s) {
              if (!expr_is_pure_depth(src, toks, arg_s, a, rec_depth + 1U)) return false;
            } else if (a < cp) {
              /* Empty argument before comma is invalid syntax */
              return false;
            }
            arg_s = a + 1U;
            continue;
          }
          if (b_is_p(src, &toks[a], '(')) pd++;
          else if (b_is_p(src, &toks[a], ')')) { if (pd == 0) return false; pd--; }
          else if (b_is_p(src, &toks[a], '[')) bd++;
          else if (b_is_p(src, &toks[a], ']')) { if (bd == 0) return false; bd--; }
          else if (b_is_p(src, &toks[a], '{')) cd++;
          else if (b_is_p(src, &toks[a], '}')) { if (cd == 0) return false; cd--; }
        }
        if (pd != 0 || bd != 0 || cd != 0) return false;
        return true;
      }
    }
  }
  /* Array literal `[elem, ...]` — every element must be pure (no spread `...`) */
  if (b_is_p(src, &toks[s], '[') && find_close(src, toks, e, s, '[', ']') == e - 1U) {
    uint32_t elem_s = s + 1U;
    uint32_t pd = 0, bd = 0, cd = 0;
    for (uint32_t k = s + 1U; k < e; k++) {
      if (k == e - 1U || (pd == 0 && bd == 0 && cd == 0 && b_is_p(src, &toks[k], ','))) {
        if (k > elem_s && !expr_is_pure_depth(src, toks, elem_s, k, rec_depth + 1U)) return false;
        elem_s = k + 1U;
        continue;
      }
      if (b_is_p(src, &toks[k], '(')) pd++;
      else if (b_is_p(src, &toks[k], ')')) { if (pd == 0) return false; pd--; }
      else if (b_is_p(src, &toks[k], '[')) bd++;
      else if (b_is_p(src, &toks[k], ']')) { if (bd == 0) return false; bd--; }
      else if (b_is_p(src, &toks[k], '{')) cd++;
      else if (b_is_p(src, &toks[k], '}')) { if (cd == 0) return false; cd--; }
    }
    return pd == 0 && bd == 0 && cd == 0;
  }
  /* Object literal `{ key: val, ... }` — only static non-computed key:pureVal entries (no spread, getters, shorthand) */
  if (b_is_p(src, &toks[s], '{') && find_close(src, toks, e, s, '{', '}') == e - 1U) {
    uint32_t prop_s = s + 1U;
    uint32_t pd = 0, bd = 0, cd = 0;
    for (uint32_t k = s + 1U; k < e; k++) {
      if (k == e - 1U || (pd == 0 && bd == 0 && cd == 0 && b_is_p(src, &toks[k], ','))) {
        if (k > prop_s) {
          /* Require `key : value` where key is a single IDENT/STRING/NUMBER token */
          if (prop_s + 2U >= k) return false;
          if (toks[prop_s].kind != BT_IDENT && toks[prop_s].kind != BT_STRING && toks[prop_s].kind != BT_NUMBER) return false;
          if (!b_is_p(src, &toks[prop_s + 1U], ':')) return false;
          if (!expr_is_pure_depth(src, toks, prop_s + 2U, k, rec_depth + 1U)) return false;
        }
        prop_s = k + 1U;
        continue;
      }
      if (b_is_p(src, &toks[k], '(')) pd++;
      else if (b_is_p(src, &toks[k], ')')) { if (pd == 0) return false; pd--; }
      else if (b_is_p(src, &toks[k], '[')) bd++;
      else if (b_is_p(src, &toks[k], ']')) { if (bd == 0) return false; bd--; }
      else if (b_is_p(src, &toks[k], '{')) cd++;
      else if (b_is_p(src, &toks[k], '}')) { if (cd == 0) return false; cd--; }
    }
    return pd == 0 && bd == 0 && cd == 0;
  }
  /* Standalone BigInt literal (no operators; BigInt arithmetic can throw RangeError/TypeError) */
  if (e == s + 1U && toks[s].kind == BT_NUMBER) return true;
  if (e == s + 1U && (toks[s].kind == BT_STRING || toks[s].kind == BT_REGEX)) return true;
  /* Pure primitive literal expressions: non-BigInt numbers, strings, true/false/null with safe operators (never regex/object coercion) */
  bool has_bigint = false;
  bool has_op = false;
  uint32_t pdep = 0;
  for (uint32_t k = s; k < e; k++) {
    if (toks[k].kind == BT_NUMBER) {
      if (toks[k].len > 0U && src[toks[k].start + toks[k].len - 1U] == 'n') has_bigint = true;
      continue;
    }
    if (toks[k].kind == BT_STRING) continue;
    if (toks[k].kind == BT_IDENT) {
      if (toks[k].flags & BTF_PROP_ACCESS) return false;
      /* Only keyword literals (`true`, `false`, `null`); NEVER `undefined` (can be shadowed by a local binding) */
      if (b_tok_eq(src, &toks[k], "true", 4U) || b_tok_eq(src, &toks[k], "false", 5U) ||
          b_tok_eq(src, &toks[k], "null", 4U)) continue;
      return false;
    }
    if (toks[k].kind == BT_PUNCT && toks[k].len == 1U) {
      uint8_t c = src[toks[k].start];
      if (c == '(') {
        if (k > s && (toks[k - 1U].kind == BT_IDENT || toks[k - 1U].kind == BT_NUMBER ||
                      toks[k - 1U].kind == BT_STRING || toks[k - 1U].kind == BT_REGEX ||
                      b_is_p(src, &toks[k - 1U], ')') || b_is_p(src, &toks[k - 1U], ']'))) {
          return false;
        }
        pdep++;
        continue;
      }
      if (c == ')') {
        if (pdep == 0) return false;
        pdep--;
        continue;
      }
      if (c == '+' || c == '-' || c == '*' || c == '/' || c == '%' || c == '!' || c == '~') {
        has_op = true;
        continue;
      }
      return false;
    }
    return false;
  }
  if (pdep != 0) return false;
  if (has_bigint && has_op) return false;
  return true;
}

static bool expr_is_pure(const uint8_t *src, const bnd_tok_t *toks, uint32_t s, uint32_t e) {
  return expr_is_pure_depth(src, toks, s, e, 0U);
}

/* Find top-level statement end token index (inclusive). */
/* Net template-substitution depth change of a token: a template chunk ending in `${` opens one
 * substitution and a chunk starting with `}` closes one. */
static inline int32_t bnd_tmpl_depth_delta(_array const uint8_t *src, const bnd_tok_t *t)
  _requires(t->start <= src._length && t->len <= src._length - t->start)
  _ensures(return >= -1 && return <= 1)
  _ensures((t->kind != BT_TEMPLATE || t->len == 0U) ==> return == 0)
{
  if (t->kind != BT_TEMPLATE || t->len == 0U) return 0;
  int32_t open_d = (t->len >= 2U && src[t->start + t->len - 2U] == '$' && src[t->start + t->len - 1U] == '{') ? 1 : 0;
  int32_t close_d = (src[t->start] == '}') ? 1 : 0;
  return open_d - close_d;
}

/* True for a token that can only continue an expression and never begins a statement: the line break before it
 * ends nothing (`c ? () => { ... } <newline> : other`, `function () {} <newline> .bind(x)`). */
static bool bnd_tok_only_continues(_array const uint8_t *src, const bnd_tok_t *t)
  _requires(t->start <= src._length && t->len <= src._length - t->start)
  _ensures((t->kind != BT_IDENT && t->kind != BT_PUNCT) ==> !return)
  _ensures((t->kind == BT_IDENT && ((t->flags & BTF_PROP_ACCESS) != 0U || (t->len != 2U && t->len != 10U))) ==> !return)
  _ensures((t->kind == BT_PUNCT && (t->len == 0U || t->len > 4U)) ==> !return)
{
  uint32_t st = t->start;
  uint32_t n = t->len;
  if (t->kind == BT_IDENT) {
    if ((t->flags & BTF_PROP_ACCESS) != 0U) return false;
    if (n == 2U) {
      if (memcmp(src + st, "in", 2U) == 0) return true;
    }
    if (n == 10U) {
      if (memcmp(src + st, "instanceof", 10U) == 0) return true;
    }
    return false;
  }
  if (t->kind != BT_PUNCT) return false;
  switch (n) {
    case 1U: {
      uint8_t c = src[st];
      return c == ':' || c == '?' || c == ',' || c == '.' || c == ')' || c == ']' || c == '=' ||
             c == '*' || c == '%' || c == '|' || c == '&' || c == '^' || c == '<' || c == '>';
    }
    case 2U: {
      uint8_t c0 = src[st], c1 = src[st + 1U];
      return (c0 == '?' && (c1 == '.' || c1 == '?')) ||
             (c0 == '&' && (c1 == '&' || c1 == '=')) ||
             (c0 == '|' && (c1 == '|' || c1 == '=')) ||
             (c0 == '<' && (c1 == '=' || c1 == '<')) ||
             (c0 == '>' && (c1 == '=' || c1 == '>')) ||
             (c0 == '=' && (c1 == '=' || c1 == '>')) ||
             (c0 == '!' && c1 == '=') ||
             (c0 == '*' && (c1 == '*' || c1 == '=')) ||
             ((c0 == '+' || c0 == '-' || c0 == '/' || c0 == '%' || c0 == '^') && c1 == '=');
    }
    case 3U: {
      uint8_t c0 = src[st], c1 = src[st + 1U], c2 = src[st + 2U];
      if (c2 == '=') {
        return (c0 == '=' && c1 == '=') || (c0 == '!' && c1 == '=') ||
               (c0 == '*' && c1 == '*') || (c0 == '<' && c1 == '<') ||
               (c0 == '>' && c1 == '>') || (c0 == '&' && c1 == '&') ||
               (c0 == '|' && c1 == '|') || (c0 == '?' && c1 == '?');
      }
      return c0 == '>' && c1 == '>' && c2 == '>';
    }
    case 4U:
      if (memcmp(src + st, ">>>=", 4U) == 0) return true;
      return false;
    default:
      return false;
  }
}

static bool bnd_is_stmt_decl_start(_array const uint8_t *src, _array const bnd_tok_t *toks, uint32_t n, uint32_t start)
  _requires(toks._length >= n && start < n && n <= 0x7ffffffeU)
  _requires(_forall(uint32_t j, j < n ==> (toks[j].start <= src._length && toks[j].len <= src._length - toks[j].start)))
  _ensures(toks[start].kind != BT_IDENT ==> !return)
{
  bnd_tok_t tstart = toks[start];
  if (tstart.kind != BT_IDENT) return false;
  if (b_tok_eq(src, &tstart, "function", 8U)) return true;
  if (b_tok_eq(src, &tstart, "class", 5U)) return true;
  if (b_tok_eq(src, &tstart, "if", 2U)) return true;
  if (b_tok_eq(src, &tstart, "for", 3U)) return true;
  if (b_tok_eq(src, &tstart, "while", 5U)) return true;
  if (b_tok_eq(src, &tstart, "switch", 6U)) return true;
  if (b_tok_eq(src, &tstart, "try", 3U)) return true;
  if (start + 1U < n && b_tok_eq(src, &tstart, "export", 6U)) {
    bnd_tok_t ts1 = toks[start + 1U];
    if (b_tok_eq(src, &ts1, "function", 8U)) return true;
    if (b_tok_eq(src, &ts1, "class", 5U)) return true;
    if (b_tok_eq(src, &ts1, "async", 5U)) return true;
    if (start + 2U < n && b_tok_eq(src, &ts1, "default", 7U)) {
      bnd_tok_t ts2 = toks[start + 2U];
      if (b_tok_eq(src, &ts2, "function", 8U)) return true;
      if (b_tok_eq(src, &ts2, "class", 5U)) return true;
    }
  }
  return false;
}

static bool bnd_is_asi_stmt_kw(_array const uint8_t *src, const bnd_tok_t *ti, const bnd_tok_t *tp)
  _requires(ti->start <= src._length && ti->len <= src._length - ti->start)
  _requires(tp->start <= src._length && tp->len <= src._length - tp->start)
  _ensures(ti->kind != BT_IDENT ==> !return)
{
  if (ti->kind != BT_IDENT) return false;
  if (b_tok_eq(src, ti, "import", 6U)) return true;
  if (b_tok_eq(src, ti, "export", 6U)) return true;
  if (b_tok_eq(src, ti, "const", 5U)) return true;
  if (b_tok_eq(src, ti, "let", 3U)) return true;
  if (b_tok_eq(src, ti, "var", 3U)) return true;
  if (b_tok_eq(src, ti, "function", 8U)) return true;
  if (b_tok_eq(src, ti, "class", 5U)) return true;
  if (b_tok_eq(src, ti, "if", 2U)) return true;
  if (b_tok_eq(src, ti, "for", 3U)) return true;
  if (b_tok_eq(src, ti, "while", 5U)) return true;
  if (b_tok_eq(src, ti, "try", 3U)) return true;
  if (b_tok_eq(src, ti, "switch", 6U)) return true;
  if (b_tok_eq(src, ti, "else", 4U) && !b_is_p(src, tp, '}')) return true;
  return false;
}

/* If a static `import ... 'spec'` statement starts at `start`, return its end token index in [start, n); else `n`. */
static uint32_t bnd_find_import_stmt_end(_array const uint8_t *src, _array const bnd_tok_t *toks, uint32_t n, uint32_t start)
  _requires(toks._length >= n && start < n && n <= 0x7ffffffeU)
  _requires(_forall(uint32_t j, j < n ==> (toks[j].start <= src._length && toks[j].len <= src._length - toks[j].start)))
  _ensures(return >= start && return <= n)
  _ensures(start + 1U == n ==> return == n)
  _ensures(toks[start].kind != BT_IDENT ==> return == n)
{
  bnd_tok_t tstart = toks[start];
  if (tstart.kind != BT_IDENT || start + 1U >= n) return n;
  if (!b_tok_eq(src, &tstart, "import", 6U)) return n;
  bnd_tok_t tnext0 = toks[start + 1U];
  if (b_is_p(src, &tnext0, '(')) return n;
  if (b_is_p(src, &tnext0, '.')) return n;
  uint32_t k = start + 1U;
  if (tnext0.kind != BT_STRING) {
    uint32_t cdep = 0U;
    while (k < n)
      _invariant(_live(k) && _live(cdep) && k >= start + 1U && k <= n)
      _invariant(toks._length >= n && _forall(uint32_t j, j < n ==> (toks[j].start <= src._length && toks[j].len <= src._length - toks[j].start)))
      _decreases(n - k)
    {
      bnd_tok_t tk = toks[k];
      if (b_is_p(src, &tk, '{')) {
        cdep += 1U;
        k += 1U;
        continue;
      }
      if (b_is_p(src, &tk, '}')) {
        if (cdep > 0U) cdep -= 1U;
        k += 1U;
        continue;
      }
      if (cdep == 0U && tk.kind == BT_IDENT && k + 1U < n) {
        if (b_tok_eq(src, &tk, "from", 4U) && toks[k + 1U].kind == BT_STRING) {
          k = k + 1U;
          break;
        }
      }
      k += 1U;
    }
  }
  if (k < start || k >= n) return n;
  if (k + 2U < n && toks[k + 1U].kind == BT_IDENT) {
    bnd_tok_t tk1 = toks[k + 1U];
    bnd_tok_t tk2 = toks[k + 2U];
    bool kw_attr = b_tok_eq(src, &tk1, "with", 4U);
    if (!kw_attr) kw_attr = b_tok_eq(src, &tk1, "assert", 6U);
    if (kw_attr && b_is_p(src, &tk2, '{')) {
      uint32_t cb = find_close(src, toks, n, k + 2U, '{', '}');
      if (cb < n && cb >= start) k = cb;
    }
  }
  if (k < start || k >= n) return n;
  if (k + 1U < n) {
    bnd_tok_t tk1 = toks[k + 1U];
    if (b_is_p(src, &tk1, ';')) return k + 1U;
  }
  return k;
}

static uint32_t find_stmt_end_flat(_array const uint8_t *src, _array const bnd_tok_t *toks, uint32_t n, uint32_t start)
  _requires(toks._length >= n && start < n && n <= 0x7ffffffeU)
  _requires(_forall(uint32_t j, j < n ==> (toks[j].start <= src._length && toks[j].len <= src._length - toks[j].start)))
  _ensures(return >= start && return < n)
  _ensures(start + 1U == n ==> return == start)
  _ensures((toks[start].kind == BT_PUNCT && toks[start].len == 1U && src[toks[start].start] == 59U) ==> return == start)
{
  /* Static `import ... 'spec'` terminates right after specifier (plus optional `with {...}` and `;`). */
  uint32_t imp_end = bnd_find_import_stmt_end(src, toks, n, start);
  if (imp_end < n) return imp_end;
  if (toks[start].kind == BT_PUNCT && toks[start].len == 1U && src[toks[start].start] == ';') return start;

  bnd_tok_t tstart = toks[start];
  /* A decorator ends at the declaration that it decorates; the lines in between belong to it. */
  const bool decorated = b_is_p(src, &tstart, '@');
  /* `export * as ns <newline> from "x" <newline> with {}`: the words of a re-export are no statements. */
  bool reexport = false;
  if (start + 1U < n) {
    bnd_tok_t tnext = toks[start + 1U];
    if (b_tok_eq(src, &tstart, "export", 6U)) {
      if (b_is_p(src, &tnext, '*')) reexport = true;
      if (b_is_p(src, &tnext, '{')) reexport = true;
    }
  }

  /* The `var`, `let` or `const` of a variable statement; `n` in any other statement. */
  uint32_t var_kw = n;
  if (tstart.kind == BT_IDENT && start + 1U < n) {
    bnd_tok_t tk = tstart;
    uint32_t kw = start;
    if (b_tok_eq(src, &tstart, "export", 6U)) { kw = start + 1U; tk = toks[start + 1U]; }
    if (b_tok_eq(src, &tk, "var", 3U) || b_tok_eq(src, &tk, "let", 3U) || b_tok_eq(src, &tk, "const", 5U)) var_kw = kw;
  }

  uint32_t pdep = 0U, bdep = 0U, cdep = 0U;
  /* Open template substitutions: nothing inside `${ ... }` ends the statement (`${\nfunction () {}()\n}`). */
  int32_t tdep = 0;
  for (uint32_t i = start; i < n; i++)
    _invariant(_live(i) && _live(pdep) && _live(bdep) && _live(cdep) && _live(tdep))
    _invariant(i >= start && i <= n)
    _invariant((int64_t)tdep <= (int64_t)i - (int64_t)start && (int64_t)tdep >= (int64_t)start - (int64_t)i)
    _invariant(toks._length >= n && _forall(uint32_t j, j < n ==> (toks[j].start <= src._length && toks[j].len <= src._length - toks[j].start)))
    _decreases(n - i)
  {
    bnd_tok_t ti = toks[i];
    if (var_kw < n && (ti.flags & BTF_HAD_NL) && pdep == 0U && bdep == 0U && cdep == 0U && tdep <= 0) {
      if (i > start + 1U) {
        /* A declared name without an initializer is no operand: `let x <newline> (f)()` is two statements. */
        bnd_tok_t tname = toks[i - 1U];
        bnd_tok_t tbefore = toks[i - 2U];
        if (tname.kind == BT_IDENT && (i - 2U == var_kw || b_is_p(src, &tbefore, ',')) && !bnd_tok_only_continues(src, &ti)) {
          return i - 1U;
        }
      }
    }
    if (ti.kind == BT_TEMPLATE) {
      tdep += bnd_tmpl_depth_delta(src, &ti);
      continue;
    }
    if (b_is_p(src, &ti, '(')) { pdep++; continue; }
    if (b_is_p(src, &ti, ')')) { if (pdep > 0U) pdep--; continue; }
    if (b_is_p(src, &ti, '[')) { bdep++; continue; }
    if (b_is_p(src, &ti, ']')) { if (bdep > 0U) bdep--; continue; }
    if (b_is_p(src, &ti, '{')) { cdep++; continue; }
    if (b_is_p(src, &ti, '}')) {
      if (cdep > 0U) cdep--;
      if (pdep == 0U && bdep == 0U && cdep == 0U && tdep <= 0) {
        /* If block closes a declaration/control statement, check if followed by `else`/`catch`/`finally` or `;` */
        if (i + 1U < n) {
          bnd_tok_t ti1 = toks[i + 1U];
          if (b_is_p(src, &ti1, ';')) return i + 1U;
          if (ti1.kind == BT_IDENT) {
            bool cont_kw = b_tok_eq(src, &ti1, "else", 4U);
            if (!cont_kw) cont_kw = b_tok_eq(src, &ti1, "catch", 5U);
            if (!cont_kw) cont_kw = b_tok_eq(src, &ti1, "finally", 7U);
            if (!cont_kw) cont_kw = b_tok_eq(src, &ti1, "from", 4U);
            if (cont_kw) continue;
          }
          if (!(ti.flags & BTF_OBJ_BRACE) && (ti.flags & BTF_EXPR_VALUE) && (ti1.flags & BTF_HAD_NL)) {
            if (!bnd_asi_after_operand(src, &ti, &ti1)) {
              /* The body of a function expression or class expression ends an operand: the next line goes on with the
               * expression unless it can only start a statement (`function () {} <newline> (1)` calls). */
              continue;
            }
          }
          if (!(ti.flags & BTF_OBJ_BRACE)) {
            /* Statement-ending block (function/class/if/for/while/try/export {}) */
            if ((ti1.flags & BTF_HAD_NL) && !bnd_tok_only_continues(src, &ti1)) return i;
            if (bnd_is_stmt_decl_start(src, toks, n, start)) return i;
          }
        } else {
          if (!(ti.flags & BTF_OBJ_BRACE)) return i;
        }
      }
      continue;
    }
    if (pdep == 0U && bdep == 0U && cdep == 0U && tdep <= 0) {
      if (b_is_p(src, &ti, ';')) return i;
      /* A line break ends the statement (automatic semicolon insertion) when the statement can end before it and no
       * expression goes on with the token after it. */
      if (i > start && (ti.flags & BTF_HAD_NL)) {
        bnd_tok_t tp = toks[i - 1U];
        if (!bnd_is_asi_prev_cont(src, &tp)) {
          if (decorated) {
            if (bnd_is_asi_stmt_kw(src, &ti, &tp)) return i - 1U;
          } else if (!reexport || (tp.kind == BT_STRING && !b_tok_eq(src, &ti, "with", 4U))) {
            if (bnd_asi_after_operand(src, &tp, &ti)) return i - 1U;
          }
        }
      }
    }
  }
  return n - 1U;
}

/* The statement that starts at `start`, including the bodies of `if`/`else`, `for`, `while`, `with`, `do ...
 * while` and labels when they are not blocks (`if (c) a; else b;` is one statement). Nesting is unbounded:
 * an explicit stack of the open `if` (1) and `do` (2) heads. When a head is not well formed, or out of memory,
 * the statement ends where `find_stmt_end_flat` says. */
static uint32_t find_stmt_end(const uint8_t *src, const bnd_tok_t *toks, uint32_t n, uint32_t start) {
  uint8_t stack_heads[64];
  uint8_t *heads = stack_heads;
  uint32_t sp = 0, cap = 64U;
  uint32_t pos = start;
  uint32_t end = 0;
  bool ok = true;
  bool any_head = false;
  for (;;) {
    /* Heads in front of the next statement */
    while (ok && pos < n) {
      const bnd_tok_t *t = &toks[pos];
      if (t->kind != BT_IDENT || (t->flags & BTF_PROP_ACCESS)) break;
      uint8_t head = 0;
      if (b_tok_eq(src, t, "if", 2U)) head = 1U;
      else if (b_tok_eq(src, t, "do", 2U)) head = 2U;
      else if (b_tok_eq(src, t, "for", 3U) || b_tok_eq(src, t, "while", 5U) || b_tok_eq(src, t, "with", 4U)) head = 3U;
      else if (pos + 1U < n && b_is_p(src, &toks[pos + 1U], ':') && !b_tok_eq(src, t, "default", 7U) &&
               !b_tok_eq(src, t, "case", 4U)) head = 4U;
      if (head == 0U) break;
      any_head = true;
      if (head == 4U) { pos += 2U; continue; }
      if (head == 2U) {
        pos++;
      } else {
        uint32_t op = pos + 1U;
        if (head == 3U && op < n && toks[op].kind == BT_IDENT && b_tok_eq(src, &toks[op], "await", 5U)) op++;
        if (op >= n || !b_is_p(src, &toks[op], '(')) { ok = false; break; }
        uint32_t cp = find_close(src, toks, n, op, '(', ')');
        if (cp >= n || !b_is_p(src, &toks[cp], ')')) { ok = false; break; }
        pos = cp + 1U;
      }
      if (head == 1U || head == 2U) {
        if (sp >= cap) {
          uint8_t *nh = (cap <= UINT32_MAX / 2U)
            ? (heads == stack_heads ? (uint8_t *)malloc((size_t)cap * 2U) : (uint8_t *)realloc(heads, (size_t)cap * 2U))
            : NULL;
          if (!nh) { ok = false; break; }
          if (heads == stack_heads) memcpy(nh, stack_heads, sp);
          heads = nh;
          cap *= 2U;
        }
        heads[sp++] = head;
      }
    }
    if (!any_head) break;
    if (!ok || pos >= n) { ok = false; break; }
    /* The innermost statement: a block, or what the flat scan finds */
    if (b_is_p(src, &toks[pos], '{')) {
      end = find_close(src, toks, n, pos, '{', '}');
      if (end >= n) { ok = false; break; }
    } else {
      end = find_stmt_end_flat(src, toks, n, pos);
    }
    /* Close the heads that this statement completes */
    bool more = false;
    while (sp > 0U) {
      uint8_t head = heads[--sp];
      if (head == 1U) {
        if (end + 1U < n && toks[end + 1U].kind == BT_IDENT && b_tok_eq(src, &toks[end + 1U], "else", 4U)) {
          pos = end + 2U;
          more = true;
          break;
        }
      } else {
        uint32_t w = end + 1U;
        if (w >= n || toks[w].kind != BT_IDENT || !b_tok_eq(src, &toks[w], "while", 5U) ||
            w + 1U >= n || !b_is_p(src, &toks[w + 1U], '(')) { ok = false; break; }
        uint32_t cp = find_close(src, toks, n, w + 1U, '(', ')');
        if (cp >= n || !b_is_p(src, &toks[cp], ')')) { ok = false; break; }
        end = (cp + 1U < n && b_is_p(src, &toks[cp + 1U], ';')) ? cp + 1U : cp;
      }
    }
    if (!ok || !more) break;
    if (pos >= n) { ok = false; break; }
  }
  if (heads != stack_heads) free(heads);
  if (!ok || !any_head) return find_stmt_end_flat(src, toks, n, start);
  return end;
}

/* Open-addressing hash index for O(1) decl/import lookup in Pass 2 (preserves first-match semantics). */
typedef struct {
  int32_t *slots;
  uint32_t cap;
} bnd_name_ht_t;

static void bnd_name_ht_build_decls(const bnd_mod_t *m, bnd_name_ht_t *ht) {
  ht->slots = NULL;
  ht->cap = 0;
  if (m->decl_count <= 16U) return;
  uint32_t cap = 64U;
  while (cap < m->decl_count * 2U && cap < 0x10000000U) cap *= 2U;
  int32_t *slots = (int32_t *)malloc((size_t)cap * sizeof(int32_t));
  if (!slots) return;
  for (uint32_t i = 0; i < cap; i++) slots[i] = -1;
  uint32_t mask = cap - 1U;
  for (uint32_t i = 0; i < m->decl_count; i++) {
    uint64_t h = m->decls[i].name_hash;
    uint32_t idx = (uint32_t)h & mask;
    while (slots[idx] >= 0) {
      int32_t ex = slots[idx];
      if (m->decls[ex].name_hash == h && m->decls[ex].name_len == m->decls[i].name_len &&
          memcmp(m->decls[ex].name, m->decls[i].name, m->decls[i].name_len) == 0) {
        goto next_decl; /* preserve first-match semantics */
      }
      idx = (idx + 1U) & mask;
    }
    slots[idx] = (int32_t)i;
next_decl:;
  }
  ht->slots = slots;
  ht->cap = cap;
}

static inline int32_t find_decl_by_name_h(const bnd_mod_t *m, const bnd_name_ht_t *ht,
                                          const uint8_t *src, uint32_t start, uint32_t len, uint64_t h);

/* `var x = 1; var x = 2;` declares one variable. References and exports name its first declaration, so whatever keeps
 * the statement of one keeps that of the next. Returns false when out of memory. */
static bool bnd_link_redeclarations(bnd_mod_t *m, const bnd_name_ht_t *ht) {
  bool found = false;
  for (uint32_t d = 1; d < m->decl_count; d++) {
    bnd_decl_t *dc = &m->decls[d];
    if (dc->name_start == UINT32_MAX) continue;
    int32_t first = find_decl_by_name_h(m, ht, (const uint8_t *)dc->name, 0, dc->name_len, dc->name_hash);
    if (first < 0 || (uint32_t)first >= d) continue;
    bnd_decl_t *fd = &m->decls[first];
    uint32_t prev = fd->redecl_last_plus1 ? fd->redecl_last_plus1 - 1U : (uint32_t)first;
    dc->redecl_prev_plus1 = prev + 1U;
    fd->redecl_last_plus1 = d + 1U;
    fd->has_write_ref = true;
    if (dc->is_exported) fd->is_exported = true;
    if (m->decls[prev].stmt_idx != dc->stmt_idx && !stmt_add_ref_decl(&m->stmts[m->decls[prev].stmt_idx], d, NULL, 0)) return false;
    found = true;
  }
  for (uint32_t e = 0; found && e < m->export_count; e++) {
    bnd_export_t *ex = &m->exports[e];
    while (ex->decl_idx >= 0 && m->decls[ex->decl_idx].redecl_prev_plus1 != 0U) {
      ex->decl_idx = (int32_t)m->decls[ex->decl_idx].redecl_prev_plus1 - 1;
    }
  }
  return true;
}

static void bnd_name_ht_build_imports(const bnd_mod_t *m, bnd_name_ht_t *ht) {
  ht->slots = NULL;
  ht->cap = 0;
  if (m->import_count <= 16U) return;
  uint32_t cap = 64U;
  while (cap < m->import_count * 2U && cap < 0x10000000U) cap *= 2U;
  int32_t *slots = (int32_t *)malloc((size_t)cap * sizeof(int32_t));
  if (!slots) return;
  for (uint32_t i = 0; i < cap; i++) slots[i] = -1;
  uint32_t mask = cap - 1U;
  for (uint32_t i = 0; i < m->import_count; i++) {
    uint64_t h = m->imports[i].local_hash;
    uint32_t idx = (uint32_t)h & mask;
    while (slots[idx] >= 0) {
      int32_t ex = slots[idx];
      if (m->imports[ex].local_hash == h && m->imports[ex].local_len == m->imports[i].local_len &&
          memcmp(m->imports[ex].local_name, m->imports[i].local_name, m->imports[i].local_len) == 0) {
        goto next_imp; /* preserve first-match semantics */
      }
      idx = (idx + 1U) & mask;
    }
    slots[idx] = (int32_t)i;
next_imp:;
  }
  ht->slots = slots;
  ht->cap = cap;
}

static inline int32_t find_decl_by_name_h(const bnd_mod_t *m, const bnd_name_ht_t *ht,
                                          const uint8_t *src, uint32_t start, uint32_t len, uint64_t h) {
  if (ht && ht->slots) {
    uint32_t mask = ht->cap - 1U;
    uint32_t idx = (uint32_t)h & mask;
    for (;;) {
      int32_t di = ht->slots[idx];
      if (di < 0) return -1;
      if (m->decls[di].name_hash == h && m->decls[di].name_len == len &&
          memcmp(m->decls[di].name, src + start, len) == 0) {
        return di;
      }
      idx = (idx + 1U) & mask;
    }
  }
  for (uint32_t i = 0; i < m->decl_count; i++) {
    if (m->decls[i].name_hash == h && m->decls[i].name_len == len &&
        memcmp(m->decls[i].name, src + start, len) == 0) {
      return (int32_t)i;
    }
  }
  return -1;
}

static int32_t find_decl_by_name(const bnd_mod_t *m, const uint8_t *src, uint32_t start, uint32_t len) {
  uint64_t h = bnd_fnv1a(src + start, len);
  for (uint32_t i = 0; i < m->decl_count; i++) {
    if (m->decls[i].name_hash == h && m->decls[i].name_len == len &&
        memcmp(m->decls[i].name, src + start, len) == 0) {
      return (int32_t)i;
    }
  }
  return -1;
}

static inline int32_t find_import_by_local_h(const bnd_mod_t *m, const bnd_name_ht_t *ht,
                                             const uint8_t *src, uint32_t start, uint32_t len, uint64_t h) {
  if (ht && ht->slots) {
    uint32_t mask = ht->cap - 1U;
    uint32_t idx = (uint32_t)h & mask;
    for (;;) {
      int32_t ii = ht->slots[idx];
      if (ii < 0) return -1;
      if (m->imports[ii].local_hash == h && m->imports[ii].local_len == len &&
          memcmp(m->imports[ii].local_name, src + start, len) == 0) {
        return ii;
      }
      idx = (idx + 1U) & mask;
    }
  }
  for (uint32_t i = 0; i < m->import_count; i++) {
    if (m->imports[i].local_hash == h && m->imports[i].local_len == len &&
        memcmp(m->imports[i].local_name, src + start, len) == 0) {
      return (int32_t)i;
    }
  }
  return -1;
}

/* -------------------------------------------------------------------------
 * Parse & Strip Entry Point (thread-safe per module)
 * ------------------------------------------------------------------------- */

/* Collect top-level destructuring bindings from `{ a, b: c = 1, ...rest }` or `[x, y]`, at any nesting
 * depth (an explicit stack, no recursion). Marks shorthand object bindings (`{ isArray }`) with
 * `is_shorthand = true` so Scope Hoisting expands `{ isArray }` -> `{ isArray: isArray$1 }` instead of
 * breaking the property name! Returns the index of the pattern's last token. Out of memory marks the
 * module's exports incomplete. */
static void collect_destr_add(bnd_mod_t *m, const uint8_t *src, bnd_tok_t *tok, bnd_decl_kind_t dkind,
                              uint32_t st_idx, bool is_export, bool shorthand) {
  tok->flags |= BTF_DECL_NAME;
  char *dname = bnd_strndup((const char *)(src + tok->start), tok->len);
  int32_t di = dname ? mod_add_decl(m, dname, dkind, st_idx, tok->start, tok->len, is_export) : -1;
  if (!dname) m->parse_failed = true;
  if (di >= 0) {
    m->decls[di].is_shorthand = shorthand;
    /* Share the pattern marker with block var emission, including const defaults. */
    m->decls[di].block_var_is_destr = true;
    if (is_export) mod_add_export(m, dname, dname, di, -1, NULL, false);
  } else if (is_export) {
    m->exports_incomplete = true;
  }
  free(dname);
}

static uint32_t collect_destr_bindings(
  bnd_mod_t *m, const uint8_t *src, bnd_tok_t *toks, uint32_t start, uint32_t se,
  bnd_decl_kind_t dkind, uint32_t st_idx, bool is_export
) {
  if (start > se) return start;
  /* Even an empty pattern can throw or acquire an iterator independently of RHS purity. */
  m->stmts[st_idx].has_side_effect = true;
  /* One entry per open pattern: 1 for `{`, 0 for `[`. */
  uint8_t stack_kinds[64];
  uint8_t *kinds = stack_kinds;
  uint32_t sp = 0, cap = 64U;
  uint32_t k = start;
  uint32_t result = se;
  bool need_target = true;
  while (k <= se) {
    if (need_target) {
      need_target = false;
      if (toks[k].kind == BT_IDENT) {
        collect_destr_add(m, src, &toks[k], dkind, st_idx, is_export, false);
        if (sp == 0) { result = k; break; }
        k++;
      } else if (b_is_p(src, &toks[k], '{') || b_is_p(src, &toks[k], '[')) {
        if (sp >= cap) {
          uint8_t *nk = (cap <= UINT32_MAX / 2U)
            ? (kinds == stack_kinds ? (uint8_t *)malloc((size_t)cap * 2U) : (uint8_t *)realloc(kinds, (size_t)cap * 2U))
            : NULL;
          if (!nk) { if (is_export) m->exports_incomplete = true; m->parse_failed = true; break; }
          if (kinds == stack_kinds) memcpy(nk, stack_kinds, sp);
          kinds = nk;
          cap *= 2U;
        }
        kinds[sp++] = b_is_p(src, &toks[k], '{') ? 1U : 0U;
        k++;
        continue;
      } else {
        /* Not a binding target: the top-level caller moves on by one token. */
        if (sp == 0) { result = k; break; }
        k++;
      }
    } else {
      const bool is_obj = kinds[sp - 1U] != 0U;
      if (b_is_p(src, &toks[k], is_obj ? '}' : ']')) {
        sp--;
        if (sp == 0) { result = k; break; }
        k++;
      } else if (b_is_p(src, &toks[k], ',')) {
        k++;
        continue;
      } else if (toks[k].kind == BT_PUNCT && toks[k].len == 3U && memcmp(src + toks[k].start, "...", 3U) == 0) {
        k++;
        need_target = true;
        continue;
      } else if (!is_obj) {
        need_target = true;
        continue;
      } else if (b_is_p(src, &toks[k], '[')) {
        /* Object entry `[computed]: pattern [= def]` */
        uint32_t bd = 1U; k++;
        while (k <= se && bd > 0U) {
          if (b_is_p(src, &toks[k], '[')) bd++;
          else if (b_is_p(src, &toks[k], ']')) bd--;
          k++;
        }
        if (k <= se && b_is_p(src, &toks[k], ':')) { k++; need_target = true; }
        continue;
      } else if (k + 1U <= se && b_is_p(src, &toks[k + 1U], ':')) {
        /* Object entry `key: pattern [= def]` */
        if (toks[k].kind == BT_IDENT) toks[k].flags |= BTF_PROP_ACCESS;
        k += 2U;
        need_target = true;
        continue;
      } else if (toks[k].kind == BT_IDENT) {
        /* Shorthand `ident [= def]` */
        collect_destr_add(m, src, &toks[k], dkind, st_idx, is_export, true);
        k++;
      } else {
        k++;
        continue;
      }
    }
    /* An element ended: skip its optional `= default_expr` until `,` or the enclosing pattern's close at
     * depth 0, also outside every template substitution (`${`${0, x}`, x}`) */
    if (sp > 0 && k <= se && b_is_p(src, &toks[k], '=')) {
      const char close_ch = kinds[sp - 1U] ? '}' : ']';
      uint32_t pd = 0, bd = 0, cd = 0;
      int32_t td = 0;
      k++;
      while (k <= se) {
        if (pd == 0 && bd == 0 && cd == 0 && td <= 0 && (b_is_p(src, &toks[k], ',') || b_is_p(src, &toks[k], close_ch))) break;
        if (b_is_p(src, &toks[k], '(')) pd++;
        else if (b_is_p(src, &toks[k], ')') && pd > 0) pd--;
        else if (b_is_p(src, &toks[k], '[')) bd++;
        else if (b_is_p(src, &toks[k], ']') && bd > 0) bd--;
        else if (b_is_p(src, &toks[k], '{')) cd++;
        else if (b_is_p(src, &toks[k], '}') && cd > 0) cd--;
        else td += bnd_tmpl_depth_delta(src, &toks[k]);
        k++;
      }
    }
  }
  if (kinds != stack_kinds) free(kinds);
  return result;
}

/* Words that must keep their escaped spelling: an escaped keyword is not that keyword (`l\u0065t`, `\u0061wait`).
 * `eval` is not one of them: `\u0065val(x)` is a direct eval like `eval(x)`. */
static bool b_is_keyword_like(_array const uint8_t *w, uint32_t len)
  _requires(w._length >= len)
  _ensures((len < 2U || len > 10U) ==> !return)
{
  switch (len) {
    case 2U:
      if (memcmp(w, "as", 2U) == 0) return true;
      if (memcmp(w, "do", 2U) == 0) return true;
      if (memcmp(w, "if", 2U) == 0) return true;
      if (memcmp(w, "in", 2U) == 0) return true;
      if (memcmp(w, "of", 2U) == 0) return true;
      return false;
    case 3U:
      if (memcmp(w, "for", 3U) == 0) return true;
      if (memcmp(w, "get", 3U) == 0) return true;
      if (memcmp(w, "let", 3U) == 0) return true;
      if (memcmp(w, "new", 3U) == 0) return true;
      if (memcmp(w, "set", 3U) == 0) return true;
      if (memcmp(w, "try", 3U) == 0) return true;
      if (memcmp(w, "var", 3U) == 0) return true;
      return false;
    case 4U:
      if (memcmp(w, "case", 4U) == 0) return true;
      if (memcmp(w, "else", 4U) == 0) return true;
      if (memcmp(w, "enum", 4U) == 0) return true;
      if (memcmp(w, "from", 4U) == 0) return true;
      if (memcmp(w, "meta", 4U) == 0) return true;
      if (memcmp(w, "null", 4U) == 0) return true;
      if (memcmp(w, "this", 4U) == 0) return true;
      if (memcmp(w, "true", 4U) == 0) return true;
      if (memcmp(w, "void", 4U) == 0) return true;
      if (memcmp(w, "with", 4U) == 0) return true;
      return false;
    case 5U:
      if (memcmp(w, "async", 5U) == 0) return true;
      if (memcmp(w, "await", 5U) == 0) return true;
      if (memcmp(w, "break", 5U) == 0) return true;
      if (memcmp(w, "catch", 5U) == 0) return true;
      if (memcmp(w, "class", 5U) == 0) return true;
      if (memcmp(w, "const", 5U) == 0) return true;
      if (memcmp(w, "false", 5U) == 0) return true;
      if (memcmp(w, "super", 5U) == 0) return true;
      if (memcmp(w, "throw", 5U) == 0) return true;
      if (memcmp(w, "while", 5U) == 0) return true;
      if (memcmp(w, "yield", 5U) == 0) return true;
      return false;
    case 6U:
      if (memcmp(w, "delete", 6U) == 0) return true;
      if (memcmp(w, "export", 6U) == 0) return true;
      if (memcmp(w, "import", 6U) == 0) return true;
      if (memcmp(w, "public", 6U) == 0) return true;
      if (memcmp(w, "return", 6U) == 0) return true;
      if (memcmp(w, "static", 6U) == 0) return true;
      if (memcmp(w, "switch", 6U) == 0) return true;
      if (memcmp(w, "target", 6U) == 0) return true;
      if (memcmp(w, "typeof", 6U) == 0) return true;
      return false;
    case 7U:
      if (memcmp(w, "default", 7U) == 0) return true;
      if (memcmp(w, "extends", 7U) == 0) return true;
      if (memcmp(w, "finally", 7U) == 0) return true;
      if (memcmp(w, "package", 7U) == 0) return true;
      if (memcmp(w, "private", 7U) == 0) return true;
      return false;
    case 8U:
      if (memcmp(w, "continue", 8U) == 0) return true;
      if (memcmp(w, "debugger", 8U) == 0) return true;
      if (memcmp(w, "function", 8U) == 0) return true;
      return false;
    case 9U:
      if (memcmp(w, "interface", 9U) == 0) return true;
      if (memcmp(w, "protected", 9U) == 0) return true;
      if (memcmp(w, "undefined", 9U) == 0) return true;
      return false;
    case 10U:
      if (memcmp(w, "implements", 10U) == 0) return true;
      if (memcmp(w, "instanceof", 10U) == 0) return true;
      return false;
    default:
      return false;
  }
}

/* Parse `\uXXXX` / `\u{X...}` at `js[p]` and return the Unicode scalar value (or `0xFFFFFFFFU` if invalid).
 * On success, `*out_q` holds the end offset (`p < *out_q && *out_q <= len`). */
static uint32_t b_parse_ident_escape_cp(_array const uint8_t *js, uint32_t p, uint32_t len, uint32_t *out_q)
  _requires(js._length == len && p <= len)
  _ensures(return == 0xFFFFFFFFU || (return <= 0x10FFFFU && p < *out_q && *out_q <= len))
{
  *out_q = p;
  if (len - p <= 2U || js[p] != '\\' || js[p + 1U] != 'u') return 0xFFFFFFFFU;
  uint32_t q = p + 2U, cpt = 0U, digits = 0U;
  bool braced = js[q] == '{';
  if (braced) q++;
  while (q < len)
    _invariant(_live(q) && _live(cpt) && _live(digits) && p + 2U <= q && q <= len && cpt <= 0x10FFFFU && js._length == len)
    _decreases(len - q)
  {
    uint8_t c = js[q];
    uint32_t v = 0U;
    if (c >= '0' && c <= '9') v = (uint32_t)(c - '0');
    else if (c >= 'a' && c <= 'f') v = (uint32_t)(c - 'a') + 10U;
    else if (c >= 'A' && c <= 'F') v = (uint32_t)(c - 'A') + 10U;
    else break;
    cpt = (cpt << 4) | v;
    if (digits < 8U) digits++;
    q++;
    if (cpt > 0x10FFFFU) return 0xFFFFFFFFU;
    if (!braced && digits == 4U) break;
  }
  if (braced) {
    if (digits == 0U || q >= len || js[q] != '}') return 0xFFFFFFFFU;
    q++;
  } else if (digits != 4U) {
    return 0xFFFFFFFFU;
  }
  if (cpt >= 0xD800U && cpt <= 0xDFFFU) return 0xFFFFFFFFU;
  *out_q = q;
  return cpt;
}

/* Decode `\uXXXX` / `\u{X...}` at `js[p]` into UTF-8. Returns the number of source bytes consumed (0 if it is
 * not a well-formed identifier escape) and stores the encoded bytes in `out` (`*out_len` <= 4). */
static uint32_t b_decode_ident_escape(_array const uint8_t *js, uint32_t p, uint32_t len, _array uint8_t *out, uint32_t *out_len)
  _requires(js._length == len && out._length >= 4U && p <= len)
  _ensures(return <= len - p)
  _ensures(return == 0U || (*out_len >= 1U && *out_len <= 4U))
{
  uint32_t q = p;
  uint32_t cpt = b_parse_ident_escape_cp(js, p, len, &q);
  if (cpt > 0x10FFFFU) return 0U;
  if (cpt < 0x80U) {
    /* only ASCII characters that can be part of an identifier */
    if (!((cpt >= 'a' && cpt <= 'z') || (cpt >= 'A' && cpt <= 'Z') || (cpt >= '0' && cpt <= '9') || cpt == '_' || cpt == '$')) return 0U;
    out[0] = (uint8_t)cpt;
    *out_len = 1U;
  } else if (cpt < 0x800U) {
    out[0] = (uint8_t)(0xC0U | (cpt >> 6)); out[1] = (uint8_t)(0x80U | (cpt & 0x3FU));
    *out_len = 2U;
  } else if (cpt < 0x10000U) {
    out[0] = (uint8_t)(0xE0U | (cpt >> 12)); out[1] = (uint8_t)(0x80U | ((cpt >> 6) & 0x3FU));
    out[2] = (uint8_t)(0x80U | (cpt & 0x3FU));
    *out_len = 3U;
  } else {
    out[0] = (uint8_t)(0xF0U | (cpt >> 18)); out[1] = (uint8_t)(0x80U | ((cpt >> 12) & 0x3FU));
    out[2] = (uint8_t)(0x80U | ((cpt >> 6) & 0x3FU)); out[3] = (uint8_t)(0x80U | (cpt & 0x3FU));
    *out_len = 4U;
  }
  return q - p;
}

/* An identifier written with Unicode escapes names the same binding as its decoded spelling (`\u0061` is `a`).
 * Rewrite such identifiers to the decoded spelling so that reference resolution, tree shaking and renaming see
 * one name. The word is padded with spaces to its original length: every source offset stays valid.
 * `toks` locates escapes outside strings, templates, regular expressions and comments. Returns true if `js`
 * changed (the token stream is then stale). The start of every rewritten identifier is appended to
 * `m->esc_ident_starts`: Node does not read an escaped name as an export of a CommonJS module. `*oom` is set if
 * that list cannot grow. */
static bool b_normalize_escaped_idents(bnd_mod_t *m, uint8_t *js, uint32_t len, const bnd_tok_t *toks, uint32_t n, bool *oom) {
  bool changed = false;
  uint32_t esc_cap = 0;
  uint32_t done_until = 0;
  for (uint32_t i = 0; i + 1U < n; i++) {
    const bnd_tok_t *t = &toks[i];
    if (t->kind != BT_PUNCT || t->len != 1U || js[t->start] != '\\' || t->start < done_until) continue;
    if (toks[i + 1U].kind != BT_IDENT || toks[i + 1U].start != t->start + 1U || js[t->start + 1U] != 'u') continue;
    uint32_t ws = t->start;
    while (ws > done_until && b_is_id_cont(js[ws - 1U])) ws--;
    uint8_t word[256];
    uint32_t wl = 0, r = ws;
    bool ok = true, any = false;
    while (r < len) {
      if (b_is_id_cont(js[r])) {
        if (wl >= sizeof(word)) { ok = false; break; }
        word[wl++] = js[r++];
        continue;
      }
      if (js[r] != '\\') break;
      uint8_t enc[4];
      uint32_t el = 0;
      uint32_t used = b_decode_ident_escape(js, r, len, enc, &el);
      if (used == 0U || wl + el > sizeof(word)) { ok = false; break; }
      memcpy(word + wl, enc, el);
      wl += el;
      r += used;
      any = true;
    }
    if (ok && any && wl > 0U && !(word[0] >= '0' && word[0] <= '9') && !b_is_keyword_like(word, wl)) {
      if (m->esc_ident_count >= esc_cap) {
        uint32_t nc = esc_cap ? esc_cap * 2U : 8U;
        uint32_t *na = (uint32_t *)realloc(m->esc_ident_starts, (size_t)nc * sizeof(uint32_t));
        if (!na) { *oom = true; return changed; }
        m->esc_ident_starts = na;
        esc_cap = nc;
      }
      m->esc_ident_starts[m->esc_ident_count++] = ws;
      memcpy(js + ws, word, wl);
      memset(js + ws + wl, ' ', (size_t)(r - ws - wl));
      changed = true;
    }
    done_until = r > t->start ? r : t->start + 1U;
  }
  return changed;
}

typedef struct {
  uint64_t *names;
  uint32_t count;
  uint32_t cap;
  bool is_fn_frame;
} bnd_local_frame_t;

static bool bnd_ensure_frames(bnd_local_frame_t **frames, uint32_t *fcap, uint32_t need) {
  if (need <= *fcap) return true;
  uint32_t nc = *fcap ? *fcap : 128U;
  while (nc < need) {
    if (nc > (UINT32_MAX >> 1)) return false;
    nc <<= 1;
  }
  bnd_local_frame_t *nf = (bnd_local_frame_t *)realloc(*frames, (size_t)nc * sizeof(bnd_local_frame_t));
  if (!nf) return false;
  memset(nf + *fcap, 0, (size_t)(nc - *fcap) * sizeof(bnd_local_frame_t));
  *frames = nf;
  *fcap = nc;
  return true;
}

/* Records a name that hides top-level names (`inner_and_global_names`). Out of memory sets `m->parse_failed`,
 * which fails the parse at the end of the statement: a name that went missing would let a top-level binding
 * be renamed to it, or an inner binding resolve to an import. */
static bool bnd_note_inner_name(bnd_mod_t *m, uint64_t h) {
  if (bnd_u64_set_add(&m->inner_and_global_names, h)) return true;
  m->parse_failed = true;
  return false;
}

/* Binds `h` in frame `cf`. Out of memory sets `m->parse_failed` (see `bnd_note_inner_name`): callers that
 * ignore the result still fail the parse. */
static bool bnd_frame_add(bnd_mod_t *m, bnd_local_frame_t *cf, uint64_t h) {
  if (!bnd_note_inner_name(m, h)) return false;
  for (uint32_t i = 0; i < cf->count; i++) {
    if (cf->names[i] == h) return true;
  }
  if (cf->count >= cf->cap) {
    if (cf->cap > (UINT32_MAX >> 1)) { m->parse_failed = true; return false; }
    uint32_t nc = cf->cap ? cf->cap * 2U : 8U;
    uint64_t *na = (uint64_t *)realloc(cf->names, (size_t)nc * sizeof(uint64_t));
    if (!na) { m->parse_failed = true; return false; }
    cf->names = na;
    cf->cap = nc;
  }
  cf->names[cf->count++] = h;
  return true;
}

/* Skip an initializer expression starting at `pk`: returns the index of the token that ends it, or
 * `end` when it runs to the end of the range. A `,` ends it, and so does `close_ch` (pass 0 for none),
 * unless they are inside `()`, `[]`, `{}` or a template substitution (`${a, b}`) of the initializer. */
static uint32_t bnd_skip_initializer(_array const uint8_t *src, _array const bnd_tok_t *toks, uint32_t pk, uint32_t end, uint8_t close_ch)
  _requires(toks._length >= end && pk <= end && end <= 0x7ffffffeU)
  _requires(_forall(uint32_t i, i < end ==> (toks[i].start <= src._length && toks[i].len <= src._length - toks[i].start)))
  _ensures(return >= pk && return <= end)
{
  uint32_t pd = 0, bd = 0, cd = 0;
  int32_t td = 0;
  while (pk < end)
    _invariant(_live(pk) && _live(pd) && _live(bd) && _live(cd) && _live(td))
    _invariant(pk >= _old(pk) && pk <= end)
    _invariant((int64_t)td <= (int64_t)pk - (int64_t)_old(pk) && (int64_t)td >= (int64_t)_old(pk) - (int64_t)pk)
    _decreases(end - pk)
  {
    bnd_tok_t tok = toks[pk];
    int32_t d = bnd_tmpl_depth_delta(src, &tok);
    uint8_t ch = 0U;
    if (tok.kind == BT_PUNCT && tok.len == 1U) ch = src[tok.start];
    if (pd == 0 && bd == 0 && cd == 0 && td <= 0 &&
        (ch == ',' || (close_ch != 0U && ch == close_ch))) return pk;
    if (ch == '(') pd += 1U;
    if (ch == ')' && pd > 0U) pd -= 1U;
    if (ch == '[') bd += 1U;
    if (ch == ']' && bd > 0U) bd -= 1U;
    if (ch == '{') cd += 1U;
    if (ch == '}' && cd > 0U) cd -= 1U;
    if (d == 1) td += 1;
    if (d == -1) td -= 1;
    pk += 1U;
  }
  return pk;
}

/* Skip a parameter default initializer starting at `pk`: returns the index of the `,` that ends it,
 * or `end` when the initializer runs to the end of the list. */
static uint32_t bnd_skip_param_default(_array const uint8_t *src, _array const bnd_tok_t *toks, uint32_t pk, uint32_t end)
  _requires(toks._length >= end && pk <= end && end <= 0x7ffffffeU)
  _requires(_forall(uint32_t i, i < end ==> (toks[i].start <= src._length && toks[i].len <= src._length - toks[i].start)))
  _ensures(return >= pk && return <= end)
{
  return bnd_skip_initializer(src, toks, pk, end, 0U);
}

/* Collect all binding identifiers from a destructuring/identifier pattern into `cf`,
 * and mark non-computed object pattern keys (`{ key: binding }`) with `BTF_PROP_ACCESS`.
 * Returns the index of the last token of the pattern (`se` when it does not end in the range).
 *
 * Patterns nest without limit, so this walks them with an explicit stack of the open patterns (1 = object,
 * 0 = array) instead of recursing. If the stack cannot grow, `m->parse_failed` is set and the caller's
 * statement scan fails the module: a pattern is never left half collected without an error. */
static uint32_t bnd_collect_pat_to_frame(
  bnd_mod_t *m, const uint8_t *src, bnd_tok_t *toks, uint32_t start, uint32_t se,
  bnd_local_frame_t *cf
) {
  if (start > se) return start;
  if (toks[start].kind == BT_IDENT) {
    /* A name after `.` is a property, never a binding. */
    if (!(toks[start].flags & BTF_PROP_ACCESS)) bnd_frame_add(m, cf, bnd_fnv1a(src + toks[start].start, toks[start].len));
    return start;
  }
  if (!b_is_p(src, &toks[start], '{') && !b_is_p(src, &toks[start], '[')) return start;

  uint8_t inline_kinds[64];
  uint8_t *kinds = inline_kinds;
  uint32_t cap = (uint32_t)sizeof(inline_kinds), sp = 0;
  uint32_t k = start;
  uint32_t result = se;
  for (;;) {
    /* `toks[k]` (k <= se) is a binding target: a name, a nested pattern, or something that is neither. */
    if (toks[k].kind == BT_IDENT) {
      if (!(toks[k].flags & BTF_PROP_ACCESS)) bnd_frame_add(m, cf, bnd_fnv1a(src + toks[k].start, toks[k].len));
      k++;
    } else if (b_is_p(src, &toks[k], '{') || b_is_p(src, &toks[k], '[')) {
      if (sp == cap) {
        uint8_t *nk = NULL;
        if (cap <= (UINT32_MAX >> 1)) {
          nk = (uint8_t *)((kinds == inline_kinds) ? malloc((size_t)cap * 2U) : realloc(kinds, (size_t)cap * 2U));
        }
        if (!nk) {
          m->parse_failed = true;
          goto done;
        }
        if (kinds == inline_kinds) memcpy(nk, inline_kinds, sizeof(inline_kinds));
        kinds = nk;
        cap *= 2U;
      }
      kinds[sp++] = b_is_p(src, &toks[k], '{') ? 1U : 0U;
      k++;
      goto members;
    } else {
      k++;
    }
  after_target:
    /* A default initializer is an expression: nothing in it is a binding of this pattern. */
    if (k <= se && b_is_p(src, &toks[k], '=')) {
      k = bnd_skip_initializer(src, toks, k + 1U, se + 1U, (uint8_t)(kinds[sp - 1U] ? '}' : ']'));
    }
  members:
    /* Inside the innermost open pattern (sp > 0): advance to its next binding target or close it. */
    for (;;) {
      if (k > se) goto done;
      const bool is_obj = (kinds[sp - 1U] != 0U);
      if (b_is_p(src, &toks[k], is_obj ? '}' : ']')) {
        if (--sp == 0U) { result = k; goto done; }
        k++;
        goto after_target; /* the closed pattern was a target of its parent */
      }
      if (b_is_p(src, &toks[k], ',')) { k++; continue; }
      if (toks[k].kind == BT_PUNCT && toks[k].len == 3U && memcmp(src + toks[k].start, "...", 3U) == 0) {
        k++;
        if (k > se) goto done;
        break;
      }
      if (!is_obj) break;
      if (b_is_p(src, &toks[k], '[')) {
        /* Computed key `[expr]: target` */
        uint32_t bd = 1U; k++;
        while (k <= se && bd > 0U) {
          if (b_is_p(src, &toks[k], '[')) bd++;
          else if (b_is_p(src, &toks[k], ']')) bd--;
          k++;
        }
        if (k <= se && b_is_p(src, &toks[k], ':')) {
          k++;
          if (k > se) goto done;
          break;
        }
        goto after_target;
      }
      if (k + 1U <= se && b_is_p(src, &toks[k + 1U], ':')) {
        if (toks[k].kind == BT_IDENT) toks[k].flags |= BTF_PROP_ACCESS;
        k += 2U;
        if (k > se) goto done;
        break;
      }
      if (toks[k].kind == BT_IDENT && !(toks[k].flags & BTF_PROP_ACCESS)) {
        bnd_frame_add(m, cf, bnd_fnv1a(src + toks[k].start, toks[k].len));
      }
      k++;
      goto after_target;
    }
  }
done:
  if (kinds != inline_kinds) free(kinds);
  return result;
}

/* Function scopes of the statement being scanned that are not delimited by a `{ }` body alone.
 *
 * `params`: parameter lists `(...)` that have been entered and not left yet, of arrows, functions and
 * methods alike. The parameter frame is pushed at the `(`, so that the default initializers of the list
 * (and the functions nested in them) see the parameters, and the tokens of the list are scanned like
 * any other expression. A function or method hands the frame to its body at the `)`, an arrow at the `=>`.
 *
 * `concise`: arrows whose expression body is being scanned. `base_nest` is the bracket nesting depth
 * (`(`, `[`, `{` and template substitutions) at which the body started; the body ends at the first `,`,
 * `;`, unpaired `:` or statement end at that depth, or at the bracket that closes a lower depth.
 *
 * Both are stacks, because parameter defaults and bodies nest arrows without limit; each entry restores
 * the frame depth that was current before its arrow, so an arrow can never leave a frame behind. */
typedef struct {
  uint32_t close_tok;    /* index of the `)` that ends the parameter list */
  uint32_t saved_fdepth; /* frame depth outside the function or catch clause */
  bool has_block_body;   /* function, method, or catch: `{` follows the `)`; false for an arrow (`=>` follows) */
  bool is_catch_list;    /* true for `catch (...) { ... }` (lexical block scope, not a function scope) */
} bnd_arrow_params_t;

typedef struct {
  uint32_t base_nest;
  uint32_t saved_fdepth;
  uint32_t ternaries;    /* `?` seen at `base_nest` inside the body and not yet paired with a `:` */
} bnd_concise_arrow_t;

typedef struct {
  bnd_arrow_params_t *params;
  uint32_t params_sp;
  uint32_t params_cap;
  bnd_concise_arrow_t *concise;
  uint32_t concise_sp;
  uint32_t concise_cap;
} bnd_arrow_scopes_t;

static bool bnd_arrow_push_params(bnd_arrow_scopes_t *a, uint32_t close_tok, uint32_t saved_fdepth, bool has_block_body, bool is_catch_list) {
  if (a->params_sp >= a->params_cap) {
    if (a->params_cap > (UINT32_MAX >> 1) / (uint32_t)sizeof(bnd_arrow_params_t)) return false;
    uint32_t nc = a->params_cap ? a->params_cap * 2U : 16U;
    bnd_arrow_params_t *na = (bnd_arrow_params_t *)realloc(a->params, (size_t)nc * sizeof(bnd_arrow_params_t));
    if (!na) return false;
    a->params = na;
    a->params_cap = nc;
  }
  a->params[a->params_sp++] = (bnd_arrow_params_t){ close_tok, saved_fdepth, has_block_body, is_catch_list };
  return true;
}

static bool bnd_arrow_push_concise(bnd_arrow_scopes_t *a, uint32_t base_nest, uint32_t saved_fdepth) {
  if (a->concise_sp >= a->concise_cap) {
    if (a->concise_cap > (UINT32_MAX >> 1) / (uint32_t)sizeof(bnd_concise_arrow_t)) return false;
    uint32_t nc = a->concise_cap ? a->concise_cap * 2U : 16U;
    bnd_concise_arrow_t *na = (bnd_concise_arrow_t *)realloc(a->concise, (size_t)nc * sizeof(bnd_concise_arrow_t));
    if (!na) return false;
    a->concise = na;
    a->concise_cap = nc;
  }
  a->concise[a->concise_sp++] = (bnd_concise_arrow_t){ base_nest, saved_fdepth, 0U };
  return true;
}

/* End the innermost concise arrow: its parameters go out of scope. */
static inline void bnd_arrow_pop_concise(bnd_arrow_scopes_t *a, uint32_t *fdepth) {
  const bnd_concise_arrow_t *c = &a->concise[--a->concise_sp];
  if (*fdepth > c->saved_fdepth) *fdepth = c->saved_fdepth;
}

/* A bracket closed and the nesting depth is now `nest`: every concise body that began deeper has ended. */
static inline void bnd_arrow_leave_bracket(bnd_arrow_scopes_t *a, uint32_t nest, uint32_t *fdepth) {
  while (a->concise_sp > 0U && a->concise[a->concise_sp - 1U].base_nest > nest) bnd_arrow_pop_concise(a, fdepth);
}

/* The expression at depth `nest` ended (`,`, `;`, a statement boundary): so did the concise bodies there. */
static inline void bnd_arrow_end_expr(bnd_arrow_scopes_t *a, uint32_t nest, uint32_t *fdepth) {
  while (a->concise_sp > 0U && a->concise[a->concise_sp - 1U].base_nest >= nest) bnd_arrow_pop_concise(a, fdepth);
}

/* A block-bodied arrow function ended at depth `nest`. Nothing can continue an arrow function, so a
 * concise body that ends with it (`a => b => { }`) is complete as well, unless that body still waits
 * for the `:` of a conditional (`a => c ? b => { } : d`). */
static inline void bnd_arrow_end_tail(bnd_arrow_scopes_t *a, uint32_t nest, uint32_t *fdepth) {
  while (a->concise_sp > 0U && a->concise[a->concise_sp - 1U].base_nest >= nest &&
         a->concise[a->concise_sp - 1U].ternaries == 0U) {
    bnd_arrow_pop_concise(a, fdepth);
  }
}

/* A `:` at depth `nest`: it pairs with a `?` of the innermost concise body there, or else it ends that
 * body (`c ? x => x : y`, where the `?` came before the arrow) and is offered to the next one. */
static inline void bnd_arrow_colon(bnd_arrow_scopes_t *a, uint32_t nest, uint32_t *fdepth) {
  while (a->concise_sp > 0U && a->concise[a->concise_sp - 1U].base_nest >= nest) {
    if (a->concise[a->concise_sp - 1U].ternaries > 0U) {
      a->concise[a->concise_sp - 1U].ternaries--;
      return;
    }
    bnd_arrow_pop_concise(a, fdepth);
  }
}

/* True when the line break before `cur` certainly ends the expression that `prev` completes (automatic
 * semicolon insertion): `prev` ends an operand and `cur` can only begin a new statement or operand.
 * False whenever that is not certain. The caller must rule out that `cur` is the `{` of a body whose
 * header `prev` ends (`function g() <newline> {`, `class K <newline> {`): a header is never complete. */
static bool bnd_asi_ends_expr(const uint8_t *src, const bnd_tok_t *prev, const bnd_tok_t *cur) {
  if (!(cur->flags & BTF_HAD_NL)) return false;
  if (cur->kind == BT_IDENT) {
    if ((cur->flags & BTF_PROP_ACCESS) || b_tok_eq(src, cur, "in", 2U) || b_tok_eq(src, cur, "instanceof", 10U) ||
        b_tok_eq(src, cur, "of", 2U) || b_tok_eq(src, cur, "as", 2U) || b_tok_eq(src, cur, "satisfies", 9U)) return false;
  } else if (cur->kind != BT_STRING && cur->kind != BT_NUMBER &&
             !b_is_p(src, cur, '{') && !b_is_p(src, cur, '!') && !b_is_p(src, cur, '~')) {
    return false;
  }
  if (prev->kind == BT_NUMBER || prev->kind == BT_STRING || prev->kind == BT_REGEX) return true;
  if (prev->kind == BT_TEMPLATE) return prev->len > 0U && src[prev->start + prev->len - 1U] == '`';
  if (b_is_p(src, prev, ')') || b_is_p(src, prev, ']') || b_is_p(src, prev, '}')) return true;
  /* `a++ <newline> b`, or `a <newline> ++ <newline> b` where the expression ended even earlier. */
  if (prev->kind == BT_PUNCT && (b_tok_eq(src, prev, "++", 2U) || b_tok_eq(src, prev, "--", 2U))) return true;
  if (prev->kind != BT_IDENT) return false;
  if (prev->flags & BTF_PROP_ACCESS) return true;
  static const char *const expects_operand[] = {
    "typeof", "void", "delete", "new", "in", "instanceof", "await", "yield", "return", "throw",
    "case", "else", "do", "extends", "of", "as", "satisfies",
  };
  for (size_t i = 0; i < sizeof(expects_operand) / sizeof(expects_operand[0]); i++) {
    if (b_tok_eq(src, prev, expects_operand[i], (uint32_t)strlen(expects_operand[i]))) return false;
  }
  return true;
}

/* True when the `function` or `class` keyword at `kw` (for `async function`, the `async`) begins an
 * expression, false when it begins a declaration. Decided from the token before it: an operand can only
 * follow an operator, an opening bracket, a `,` or the `${` of a template, and a statement can only follow
 * `;`, `{`, `}`, `)`, a keyword such as `else`, or a line break after a complete expression. A `:` is
 * read as that of a property or conditional, not of a label or `case`, like before. */
static bool bnd_kw_begins_expression(_array const uint8_t *src, _array const bnd_tok_t *toks, uint32_t ts, uint32_t kw)
  _requires(kw <= ts || (kw < toks._length && toks[kw - 1U].start <= src._length && toks[kw - 1U].len <= src._length - toks[kw - 1U].start))
  _ensures(kw <= ts ==> !return)
  _ensures((kw > ts && toks[kw - 1U].kind != BT_TEMPLATE && toks[kw - 1U].kind != BT_PUNCT && toks[kw - 1U].kind != BT_IDENT) ==> !return)
  _ensures((kw > ts && toks[kw - 1U].kind == BT_IDENT && (toks[kw - 1U].flags & BTF_PROP_ACCESS) != 0U) ==> !return)
{
  if (kw <= ts) return false;
  bnd_tok_t prev = toks[kw - 1U];
  uint32_t st = prev.start;
  uint32_t n = prev.len;
  if (prev.kind == BT_TEMPLATE) {
    return n >= 2U && src[st + n - 2U] == '$' && src[st + n - 1U] == '{';
  }
  if (prev.kind == BT_PUNCT) {
    if (n == 1U) {
      uint8_t c = src[st];
      if (c == ';' || c == '{' || c == '}' || c == ')' || c == ']') return false;
    }
    /* `a++ <newline> function f() {}` */
    if (n == 2U) {
      if (memcmp(src + st, "++", 2U) == 0) return false;
      if (memcmp(src + st, "--", 2U) == 0) return false;
    }
    return true;
  }
  if (prev.kind != BT_IDENT || (prev.flags & BTF_PROP_ACCESS) != 0U) return false;
  if ((toks[kw].flags & BTF_HAD_NL) == 0U) {
    if (n == 6U) {
      if (memcmp(src + st, "return", 6U) == 0) return true;
    }
    if (n == 5U) {
      if (memcmp(src + st, "throw", 5U) == 0) return true;
      if (memcmp(src + st, "yield", 5U) == 0) return true;
    }
  }
  switch (n) {
    case 2U:
      if (memcmp(src + st, "in", 2U) == 0) return true;
      return false;
    case 3U:
      if (memcmp(src + st, "new", 3U) == 0) return true;
      return false;
    case 4U:
      if (memcmp(src + st, "void", 4U) == 0) return true;
      if (memcmp(src + st, "case", 4U) == 0) return true;
      return false;
    case 5U:
      if (memcmp(src + st, "await", 5U) == 0) return true;
      return false;
    case 6U:
      if (memcmp(src + st, "typeof", 6U) == 0) return true;
      if (memcmp(src + st, "delete", 6U) == 0) return true;
      return false;
    case 7U:
      if (memcmp(src + st, "extends", 7U) == 0) return true;
      return false;
    case 10U:
      if (memcmp(src + st, "instanceof", 10U) == 0) return true;
      return false;
    default:
      return false;
  }
}

/* True when the `:` at `colon` certainly is that of a conditional `a ? b : c` in the block opened at
 * `blk_open`: its `?` is found before the start of the statement, looking backwards over balanced
 * brackets. False for a label or a `case`, and whenever that is not certain. */
static bool bnd_colon_is_conditional_from(const uint8_t *src, const bnd_tok_t *toks, uint32_t start_tok, uint32_t colon, bool allow_case) {
  uint32_t depth = 0;
  /* `:` of conditionals passed on the way back, each closing a `?` further back (`case c ? 0 : 1:`) */
  uint32_t closed = 0;
  for (uint32_t i = colon; i-- > start_tok; ) {
    const bnd_tok_t *t = &toks[i];
    if (t->kind == BT_TEMPLATE) {
      /* Backwards, a chunk that closes a substitution (`}...`) enters one and `...${` leaves it. */
      if (t->len > 0U && src[t->start + t->len - 1U] == '{' && t->len >= 2U && src[t->start + t->len - 2U] == '$') {
        if (depth == 0U) return false;
        depth--;
      }
      if (t->len > 0U && src[t->start] == '}') depth++;
      continue;
    }
    if (b_is_p(src, t, ')') || b_is_p(src, t, ']') || b_is_p(src, t, '}')) { depth++; continue; }
    if (b_is_p(src, t, '(') || b_is_p(src, t, '[') || b_is_p(src, t, '{')) {
      if (depth == 0U) return false;
      depth--;
      continue;
    }
    if (depth != 0U) continue;
    if (b_is_p(src, t, ':')) { closed++; continue; }
    if (b_is_p(src, t, '?')) {
      if (closed == 0U) return true;
      closed--;
      continue;
    }
    if (b_is_p(src, t, ';')) return false;
    if (t->kind == BT_IDENT && !(t->flags & BTF_PROP_ACCESS)) {
      if (b_tok_eq(src, t, "case", 4U)) return allow_case && closed == 0U;
      if (b_tok_eq(src, t, "default", 7U)) return false;
    }
  }
  return false;
}

static bool bnd_colon_is_conditional(const uint8_t *src, const bnd_tok_t *toks, uint32_t blk_open, uint32_t colon) {
  return bnd_colon_is_conditional_from(src, toks, blk_open + 1U, colon, false);
}

/* keepNames: records on declaration `di` whether the initializer of the declarator named at `toks[name_tk]` is an
 * anonymous function, arrow function or class definition and nothing else (`f = () => 0`, not `f = function () {}()`
 * or `f = function () {}.bind(x)`): only then does the definition take the name of the binding. `se` is the last
 * token of the statement. */
static void bnd_note_anon_init(bnd_mod_t *m, int32_t di, const uint8_t *src, const bnd_tok_t *toks,
                               uint32_t name_tk, uint32_t se) {
  if (di < 0 || name_tk + 2U > se || !b_is_p(src, &toks[name_tk + 1U], '=')) return;
  uint32_t init = name_tk + 2U;
  /* The last token of the initializer: before the `,` or `;` outside every bracket. */
  uint32_t pd = 0, bd = 0, cd = 0, e = init;
  int32_t td = 0;
  for (; e <= se; e++) {
    if (toks[e].kind == BT_TEMPLATE) { td += bnd_tmpl_depth_delta(src, &toks[e]); continue; }
    if (td > 0) continue;
    if (pd == 0 && bd == 0 && cd == 0 && e > init && (toks[e].flags & BTF_HAD_NL) && !b_is_p(src, &toks[e], ';')) {
      /* A line break outside every bracket: the statement may end here without a `;`. */
      const bnd_tok_t *pv = &toks[e - 1U];
      /* `() => function () <newline> { }`: the `{` opens the body of the header before it. */
      if (b_is_p(src, &toks[e], '{')) {
        /* The body of the arrow function, function or class whose header stands before it, or an object after an
         * operator; else a block, and the statement ended. */
        uint32_t close = find_close(src, toks, se + 1U, e, '{', '}');
        if (!b_tok_eq(src, pv, "=>", 2U) && (close > se || !(toks[close].flags & BTF_EXPR_VALUE))) break;
      } else if (bnd_asi_ends_expr(src, pv, &toks[e])) break;
      else {
      bool pv_wants_operand = pv->kind == BT_PUNCT && !b_is_p(src, pv, ')') && !b_is_p(src, pv, ']') &&
                              !b_is_p(src, pv, '}') && !b_tok_eq(src, pv, "++", 2U) && !b_tok_eq(src, pv, "--", 2U);
      if (!pv_wants_operand && !bnd_tok_only_continues(src, &toks[e])) return; /* not certain either way */
      }
    }
    if (b_is_p(src, &toks[e], '(')) pd++;
    else if (b_is_p(src, &toks[e], '[')) bd++;
    else if (b_is_p(src, &toks[e], '{')) cd++;
    else if (b_is_p(src, &toks[e], ')')) { if (pd == 0) return; pd--; }
    else if (b_is_p(src, &toks[e], ']')) { if (bd == 0) return; bd--; }
    else if (b_is_p(src, &toks[e], '}')) { if (cd == 0) return; cd--; }
    else if (pd == 0 && bd == 0 && cd == 0 && (b_is_p(src, &toks[e], ',') || b_is_p(src, &toks[e], ';'))) break;
  }
  if (pd != 0 || bd != 0 || cd != 0 || td != 0 || e == init) return;
  e--;
  uint32_t lim = e + 1U;
  uint32_t p = init;
  uint8_t kind = 0;
  if (toks[p].kind == BT_IDENT && !(toks[p].flags & BTF_PROP_ACCESS) && b_tok_eq(src, &toks[p], "class", 5U)) {
    /* `class {` or `class extends <expression> {`, and the body closes the initializer. */
    uint32_t q = p + 1U;
    if (q < lim && toks[q].kind == BT_IDENT && !b_tok_eq(src, &toks[q], "extends", 7U)) return; /* named */
    while (q < lim && !b_is_p(src, &toks[q], '{')) {
      if (b_is_p(src, &toks[q], '(')) q = find_close(src, toks, lim, q, '(', ')');
      else if (b_is_p(src, &toks[q], '[')) q = find_close(src, toks, lim, q, '[', ']');
      if (q < lim) q++;
    }
    if (q >= lim || find_close(src, toks, lim, q, '{', '}') != e) return;
    kind = 2;
  } else {
    if (toks[p].kind == BT_IDENT && b_tok_eq(src, &toks[p], "async", 5U) && p + 1U < lim &&
        !(toks[p + 1U].flags & BTF_HAD_NL) &&
        (toks[p + 1U].kind == BT_IDENT || b_is_p(src, &toks[p + 1U], '('))) p++;
    if (toks[p].kind == BT_IDENT && b_tok_eq(src, &toks[p], "function", 8U)) {
      uint32_t q = p + 1U;
      if (q < lim && b_is_p(src, &toks[q], '*')) q++;
      if (q >= lim || !b_is_p(src, &toks[q], '(')) return; /* named */
      q = find_close(src, toks, lim, q, '(', ')');
      if (q + 1U >= lim || !b_is_p(src, &toks[q + 1U], '{')) return;
      if (find_close(src, toks, lim, q + 1U, '{', '}') != e) return;
      kind = 1;
    } else {
      /* An arrow function reaches to the end of the initializer. */
      uint32_t q;
      if (b_is_p(src, &toks[p], '(')) q = find_close(src, toks, lim, p, '(', ')');
      else if (toks[p].kind == BT_IDENT) q = p;
      else return;
      if (q + 1U >= lim || !b_tok_eq(src, &toks[q + 1U], "=>", 2U)) return;
      kind = 1;
    }
  }
  m->decls[di].anon_init_kind = kind;
  m->decls[di].anon_init_end = toks[e].start + toks[e].len;
}

/* The text of an identifier token, with its Unicode escapes decoded. */
static char *b_ident_text(const uint8_t *src, const bnd_tok_t *t) {
  uint8_t *q = (uint8_t *)malloc((size_t)t->len + 3U);
  if (!q) return NULL;
  q[0] = '"';
  memcpy(q + 1U, src + t->start, t->len);
  q[t->len + 1U] = '"';
  bnd_tok_t fake = { 0U, t->len + 2U, BT_STRING, 0U };
  char *out = unquote_str(q, &fake);
  free(q);
  return out;
}

/* A direct eval outside every function, called at the `(` token `open`. The wrapper of a cjs or iife bundle does not
 * give its code the `this` and the missing `arguments` of an ES module. Note what the code is seen to read. The code
 * is known when the first argument is a string literal or a template without substitutions, in any number of
 * parentheses; its escapes are decoded and it is read as tokens, so a word inside a string of that code does not
 * count. Code built at run time is not known; reading either word at the top level of an ES module has no use, so
 * such an eval is let through. */
/* True when the string or template token holds an escape for U+0000: the decoded text, a C string, would end
 * there and hide the code after it. */
static bool b_literal_escapes_nul_range(_array const uint8_t *src, size_t st, size_t n)
  _requires(st <= src._length && n <= src._length - st)
  _ensures(n < 2U ==> !return)
{
  if (n < 2U) return false;
  size_t i = 0U;
  while (n - i > 1U)
    _invariant(_live(i) && i <= n)
    _decreases(n - i)
  {
    uint8_t c = src[st + i];
    if (c == 0U) return true;
    if (c == '\\') {
      i++;
      uint8_t e = src[st + i];
      if (e == '0') return true; /* `\0`, and a legacy octal escape that a module rejects anyway */
      if (e == 'x') {
        if (n - i > 2U && src[st + i + 1U] == '0' && src[st + i + 2U] == '0') return true;
      } else if (e == 'u' && i + 1U < n) {
        size_t j0 = i + 1U;
        bool braced = (src[st + j0] == '{');
        size_t j = braced ? (j0 + 1U) : j0;
        size_t digits = 0U;
        while (j < n && src[st + j] == '0')
          _invariant(_live(j) && _live(digits) && j <= n)
          _decreases(n - j)
        {
          j++;
          digits++;
        }
        if (braced) {
          if (digits > 0U && j < n && src[st + j] == '}') return true;
        } else {
          if (digits >= 4U) return true;
        }
      }
    }
    i++;
  }
  return false;
}

static bool b_literal_escapes_nul(_array const uint8_t *src, const bnd_tok_t *t)
  _requires(t->start <= src._length && t->len <= src._length - t->start)
  _ensures(t->len < 2U ==> !return)
{
  return b_literal_escapes_nul_range(src, t->start, t->len);
}

static void b_note_top_eval(bnd_mod_t *m, const uint8_t *src, const bnd_tok_t *toks, uint32_t open, uint32_t te) {
  m->has_top_direct_eval = true;
  uint32_t p = open + 1U, wraps = 0;
  while (p <= te && b_is_p(src, &toks[p], '(')) { p++; wraps++; }
  if (p > te) return;
  const bnd_tok_t *lit = &toks[p];
  if (lit->kind == BT_TEMPLATE) {
    if (lit->len < 2U || src[lit->start] != '`' || src[lit->start + lit->len - 1U] != '`') return;
  } else if (lit->kind != BT_STRING) {
    return;
  }
  p++;
  for (; wraps > 0U; wraps--, p++) {
    if (p > te || !b_is_p(src, &toks[p], ')')) return;
  }
  if (p > te || (!b_is_p(src, &toks[p], ')') && !b_is_p(src, &toks[p], ','))) return;
  bool reads_this = true, reads_arguments = true; /* when the code cannot be read here */
  char *code = b_literal_escapes_nul(src, lit) ? NULL : unquote_str(src, lit);
  bnd_tok_t *ct = NULL;
  uint32_t cn = 0;
  if (code && b_tokenize((const uint8_t *)code, (uint32_t)strlen(code), &ct, &cn)) {
    bool nested_eval = false;
    /* A name written with an escape in the code (`\u0061rguments`) is not read here: any name may be meant. */
    reads_this = reads_arguments = strstr(code, "\\u") != NULL;
    for (uint32_t i = 0; i < cn; i++) {
      if (ct[i].kind != BT_IDENT || (ct[i].flags & BTF_PROP_ACCESS)) continue;
      char *w = b_ident_text((const uint8_t *)code, &ct[i]);
      if (!w) { reads_this = reads_arguments = true; break; }
      if (strcmp(w, "this") == 0) reads_this = true;
      else if (strcmp(w, "arguments") == 0) reads_arguments = true;
      else if (strcmp(w, "eval") == 0 || strcmp(w, "Function") == 0) nested_eval = true;
      free(w);
    }
    if (nested_eval) {
      /* Code that evaluates code again: any mention counts. */
      uint32_t cl = (uint32_t)strlen(code);
      if (b_bytes_have((const uint8_t *)code, cl, "this") || b_bytes_have((const uint8_t *)code, cl, "\\")) reads_this = true;
      if (b_bytes_have((const uint8_t *)code, cl, "arguments") || b_bytes_have((const uint8_t *)code, cl, "\\")) reads_arguments = true;
    }
  }
  free(ct);
  free(code);
  if (reads_this) m->top_eval_reads_this = true;
  if (reads_arguments) m->top_eval_reads_arguments = true;
}

/* True when the file starts with a `"use strict"` directive. */
static bool bnd_has_use_strict_directive(const uint8_t *src, const bnd_tok_t *toks, uint32_t n) {
  for (uint32_t i = 0; i < n && toks[i].kind == BT_STRING; i++) {
    /* A directive is a whole statement: `'use strict'.length` or `'use strict' <newline> (f)()` is not. */
    if (i + 1U < n && !b_is_p(src, &toks[i + 1U], ';')) {
      const bnd_tok_t *nx = &toks[i + 1U];
      if (!(nx->flags & BTF_HAD_NL)) return false;
      if (nx->kind == BT_IDENT) {
        if (b_tok_eq(src, nx, "in", 2U) || b_tok_eq(src, nx, "instanceof", 10U)) return false;
      } else if (nx->kind != BT_STRING && nx->kind != BT_NUMBER && !b_is_p(src, nx, '{') && !b_is_p(src, nx, '}')) {
        return false;
      }
    }
    if (toks[i].len == 12U && memcmp(src + toks[i].start + 1U, "use strict", 10U) == 0) return true;
    if (i + 1U < n && b_is_p(src, &toks[i + 1U], ';')) i++;
  }
  return false;
}

/* Collect the binding names of the parameter list `( ... )` between `open_tok` and `close_tok` into `pf`
 * and mark the binding identifiers, so that they are never rewritten as outer imports or declarations.
 * Default initializers are skipped: they are expressions, scanned later with the parameters in scope. */
static void bnd_collect_params_to_frame(bnd_mod_t *m, const uint8_t *src, bnd_tok_t *toks,
                                        uint32_t open_tok, uint32_t close_tok, bnd_local_frame_t *pf) {
  uint32_t pk = open_tok + 1U;
  while (pk < close_tok) {
    if (toks[pk].kind == BT_IDENT || b_is_p(src, &toks[pk], '{') || b_is_p(src, &toks[pk], '[')) {
      uint32_t pe = bnd_collect_pat_to_frame(m, src, toks, pk, close_tok - 1U, pf);
      for (uint32_t ti = pk; ti <= pe; ti++) {
        if (toks[ti].kind != BT_IDENT || (toks[ti].flags & BTF_PROP_ACCESS)) continue;
        uint64_t th = bnd_fnv1a(src + toks[ti].start, toks[ti].len);
        for (uint32_t fi = 0; fi < pf->count; fi++) {
          if (pf->names[fi] == th) { toks[ti].flags |= BTF_DECL_NAME; break; }
        }
      }
      pk = pe + 1U;
    } else if (b_is_p(src, &toks[pk], '(')) {
      /* Nothing in a parenthesized group is a parameter. */
      uint32_t gc = find_close(src, toks, close_tok, pk, '(', ')');
      pk = (gc < close_tok) ? gc + 1U : close_tok;
    } else {
      pk++; /* `,`, `...` */
    }
    if (pk < close_tok && b_is_p(src, &toks[pk], '=')) pk = bnd_skip_param_default(src, toks, pk + 1U, close_tok);
  }
}

/* Collect all comma-separated declarators following `const`/`let`/`var` into `cf`. */
static uint32_t bnd_collect_decl_list_to_frame(
  bnd_mod_t *m, const uint8_t *src, bnd_tok_t *toks, uint32_t start, uint32_t se,
  bnd_local_frame_t *cf
) {
  uint32_t k = start;
  while (k <= se) {
    if (toks[k].kind == BT_IDENT || b_is_p(src, &toks[k], '{') || b_is_p(src, &toks[k], '[')) {
      k = bnd_collect_pat_to_frame(m, src, toks, k, se, cf) + 1U;
    } else {
      break;
    }
    if (k <= se && b_is_p(src, &toks[k], '=')) {
      uint32_t pd = 0, bd = 0, cd = 0;
      int32_t td = 0;
      k++;
      while (k <= se) {
        if (pd == 0 && bd == 0 && cd == 0 && td <= 0) {
          if (b_is_p(src, &toks[k], ',') || b_is_p(src, &toks[k], ';') ||
              b_is_p(src, &toks[k], ')') || b_is_p(src, &toks[k], '}')) break;
          if ((toks[k].flags & BTF_HAD_NL) && k > start &&
              !b_is_p(src, &toks[k - 1U], '=') && !b_is_p(src, &toks[k - 1U], '+') &&
              !b_is_p(src, &toks[k - 1U], '-') && !b_is_p(src, &toks[k - 1U], '*') &&
              !b_is_p(src, &toks[k - 1U], '/') && !b_is_p(src, &toks[k - 1U], '?') &&
              !b_is_p(src, &toks[k - 1U], ':') && !b_tok_eq(src, &toks[k - 1U], "&&", 2U) &&
              !b_tok_eq(src, &toks[k - 1U], "||", 2U) && !b_tok_eq(src, &toks[k - 1U], "??", 2U) &&
              !b_tok_eq(src, &toks[k - 1U], "=>", 2U)) {
            if (toks[k].kind == BT_IDENT && !(toks[k].flags & BTF_PROP_ACCESS) &&
                !b_tok_eq(src, &toks[k], "in", 2U) && !b_tok_eq(src, &toks[k], "instanceof", 10U)) break;
          }
        }
        if (b_is_p(src, &toks[k], '(')) pd++;
        else if (b_is_p(src, &toks[k], ')') && pd > 0) pd--;
        else if (b_is_p(src, &toks[k], '[')) bd++;
        else if (b_is_p(src, &toks[k], ']') && bd > 0) bd--;
        else if (b_is_p(src, &toks[k], '{')) cd++;
        else if (b_is_p(src, &toks[k], '}') && cd > 0) cd--;
        else td += bnd_tmpl_depth_delta(src, &toks[k]);
        k++;
      }
    }
    if (k <= se && b_is_p(src, &toks[k], ',')) { k++; continue; }
    break;
  }
  return (k > start) ? (k - 1U) : start;
}

/* Pre-scan a block/function `{ ... blk_close }` on entry so hoisted `function`/`var` and
 * multi-declarator/destructured `let`/`const` bindings are visible throughout their scope. */
static void bnd_prescan_block_decls(
  bnd_mod_t *m, const uint8_t *src, bnd_tok_t *toks,
  uint32_t blk_open, uint32_t blk_close,
  bnd_local_frame_t *blk_frame, bnd_local_frame_t *fn_frame, bool scan_var_hoist, bool is_sloppy
) {
  uint32_t cdep = 0, pdep = 0;
  for (uint32_t k = blk_open + 1U; k < blk_close; k++) {
    if (b_is_p(src, &toks[k], '(')) { pdep++; continue; }
    if (b_is_p(src, &toks[k], ')')) { if (pdep > 0) pdep--; continue; }
    if (b_is_p(src, &toks[k], '{')) {
      if ((toks[k].flags & BTF_OBJ_BRACE) != 0U || !scan_var_hoist) {
        k = find_close(src, toks, blk_close + 1U, k, '{', '}');
        continue;
      }
      /* Check if this `{` is a nested function/arrow/class body (stop var-hoisting into it!) */
      bool is_nested_fn = false;
      if (k > blk_open + 1U) {
        if (toks[k - 1U].kind == BT_PUNCT && toks[k - 1U].len == 2U &&
            src[toks[k - 1U].start] == '=' && src[toks[k - 1U].start + 1U] == '>') {
          is_nested_fn = true;
        } else if (b_is_p(src, &toks[k - 1U], ')')) {
          uint32_t pd2 = 1U, j = k - 1U;
          while (j > blk_open + 1U && pd2 > 0U) {
            j--;
            if (b_is_p(src, &toks[j], ')')) pd2++;
            else if (b_is_p(src, &toks[j], '(')) pd2--;
          }
          if (j > blk_open + 1U) {
            uint32_t pj = j - 1U;
            if (toks[pj].kind == BT_IDENT && b_tok_eq(src, &toks[pj], "function", 8U)) is_nested_fn = true;
            else if (pj > blk_open + 1U && toks[pj - 1U].kind == BT_IDENT && b_tok_eq(src, &toks[pj - 1U], "function", 8U)) is_nested_fn = true;
            else if (pj > blk_open + 2U && b_is_p(src, &toks[pj - 1U], '*') &&
                     toks[pj - 2U].kind == BT_IDENT && b_tok_eq(src, &toks[pj - 2U], "function", 8U)) is_nested_fn = true;
          }
        }
      }
      if (is_nested_fn) {
        k = find_close(src, toks, blk_close + 1U, k, '{', '}');
        continue;
      }
      cdep++;
      continue;
    }
    if (b_is_p(src, &toks[k], '}')) { if (cdep > 0) cdep--; continue; }
    if (toks[k].kind != BT_IDENT || (toks[k].flags & BTF_PROP_ACCESS)) continue;

    if (b_tok_eq(src, &toks[k], "class", 5U)) {
      /* A class expression (`f = class x {}`, `-class x {}`) binds its name inside itself only. After a
       * `:` it is taken for a declaration (label, `case`), like before, unless the `:` is certainly
       * that of a conditional. */
      if (cdep == 0 && pdep == 0 && k + 1U < blk_close && toks[k + 1U].kind == BT_IDENT &&
          !b_tok_eq(src, &toks[k + 1U], "extends", 7U) &&
          (b_is_p(src, &toks[k - 1U], ':') ? !bnd_colon_is_conditional(src, toks, blk_open, k - 1U)
                                           : !bnd_kw_begins_expression(src, toks, blk_open + 1U, k))) {
        bnd_frame_add(m, blk_frame, bnd_fnv1a(src + toks[k + 1U].start, toks[k + 1U].len));
      }
      /* Skip class body */
      uint32_t j = k + 1U;
      while (j < blk_close && !b_is_p(src, &toks[j], '{')) j++;
      if (j < blk_close) k = find_close(src, toks, blk_close + 1U, j, '{', '}');
      continue;
    }
    if (b_tok_eq(src, &toks[k], "function", 8U)) {
      uint32_t ni = k + 1U;
      if (ni < blk_close && b_is_p(src, &toks[ni], '*')) ni++;
      /* A declaration starts a statement: at the start of the block, after `;`, `{`, `}` or `:` (a
       * label or `case`; not the `:` of a conditional), or on a new line that does not continue an
       * expression (`f = <newline> function x() {}`). For `async function` the same holds for the `async`. */
      uint32_t kw = k;
      if (kw > blk_open + 1U && toks[kw - 1U].kind == BT_IDENT && !(toks[kw - 1U].flags & BTF_PROP_ACCESS) &&
          b_tok_eq(src, &toks[kw - 1U], "async", 5U) && !(toks[kw].flags & BTF_HAD_NL)) kw--;
      bool is_decl = (pdep == 0 && (kw == blk_open + 1U ||
                      b_is_p(src, &toks[kw - 1U], ';') || b_is_p(src, &toks[kw - 1U], '{') ||
                      b_is_p(src, &toks[kw - 1U], '}') ||
                      (b_is_p(src, &toks[kw - 1U], ':') && !bnd_colon_is_conditional(src, toks, blk_open, kw - 1U)) ||
                      ((toks[kw].flags & BTF_HAD_NL) != 0U && !b_is_p(src, &toks[kw - 1U], ':') &&
                       !bnd_kw_begins_expression(src, toks, blk_open + 1U, kw))));
      if (is_decl && ni < blk_close && toks[ni].kind == BT_IDENT) {
        uint64_t fh = bnd_fnv1a(src + toks[ni].start, toks[ni].len);
        /* Strict code (every ES module): a function declared in a nested block is scoped to that block,
         * and the main scan registers it when it enters the block. Only this block's own declarations
         * bind here. Sloppy code (CommonJS without `"use strict"`) also binds the name in the enclosing
         * function, like a `var`. */
        if (cdep == 0) bnd_frame_add(m, blk_frame, fh);
        if (is_sloppy && scan_var_hoist && fn_frame) bnd_frame_add(m, fn_frame, fh);
      }
      /* Skip function params + body */
      uint32_t j = ni;
      while (j < blk_close && !b_is_p(src, &toks[j], '(')) j++;
      if (j < blk_close) j = find_close(src, toks, blk_close + 1U, j, '(', ')') + 1U;
      if (j < blk_close && b_is_p(src, &toks[j], '{')) k = find_close(src, toks, blk_close + 1U, j, '{', '}');
      continue;
    }
    if (b_tok_eq(src, &toks[k], "var", 3U)) {
      if (fn_frame && k + 1U < blk_close) {
        k = bnd_collect_decl_list_to_frame(m, src, toks, k + 1U, blk_close - 1U, fn_frame);
      }
      continue;
    }
    if (cdep == 0 && pdep == 0 && (b_tok_eq(src, &toks[k], "let", 3U) || b_tok_eq(src, &toks[k], "const", 5U))) {
      if (k + 1U < blk_close) {
        k = bnd_collect_decl_list_to_frame(m, src, toks, k + 1U, blk_close - 1U, blk_frame);
      }
      continue;
    }
  }
}

bool bnd_parse_and_strip_module(bnd_mod_t *m, bool want_sm, const tmt_bnd_options_t *opts) {
  if (!strip_to_owned_js(m, want_sm, opts)) {
    m->parse_failed = true;
    /* Every failure but an allocation failure sets its own message. */
    if (!m->parse_error) m->parse_error = bnd_strdup("Out of memory stripping module source");
    return false;
  }

  const uint8_t *src = m->js;
  uint32_t len = m->js_len;
  bnd_tok_t *toks = NULL;
  uint32_t n = 0;
  if (!b_tokenize(src, len, &toks, &n)) {
    m->parse_failed = true;
    m->parse_error = bnd_strdup("Out of memory tokenizing module");
    return false;
  }
  bool esc_oom = false;
  m->esc_ident_count = 0;
  bool normalized = len > 0U && memchr(src, '\\', len) != NULL &&
                    b_normalize_escaped_idents(m, m->js, len, toks, n, &esc_oom);
  if (esc_oom) {
    free(toks);
    m->parse_failed = true;
    m->parse_error = bnd_strdup("Out of memory normalizing escaped identifiers");
    return false;
  }
  if (normalized) {
    free(toks);
    toks = NULL;
    n = 0;
    if (!b_tokenize(src, len, &toks, &n)) {
      m->parse_failed = true;
      m->parse_error = bnd_strdup("Out of memory tokenizing module");
      return false;
    }
  }

  /* Track statement token spans (exact upper bound is `n + 1`: every statement has >= 1 token). */
  typedef struct { uint32_t ts; uint32_t te; uint32_t stmt_idx; } stmt_span_t;
  bnd_name_ht_t decl_ht = { NULL, 0 }, imp_ht = { NULL, 0 };
  uint32_t decl_gen_stk[128], imp_gen_stk[128];
  uint32_t *decl_gen = NULL;
  uint32_t *imp_gen = NULL;
  uint32_t fcap = 128U;
  bnd_local_frame_t *frames = (bnd_local_frame_t *)calloc(fcap, sizeof(bnd_local_frame_t));
  bnd_arrow_scopes_t arrows = { NULL, 0U, 0U, NULL, 0U, 0U };
  /* Stacks of the reference scan (pass 2), allocated there. */
  uint8_t *obj_stack = NULL;
  uint8_t *fn_brace_stack = NULL;
  uint8_t *cls_named_stack = NULL;
  uint32_t *for_lex_close_stk = NULL;
  uint32_t for_lex_cap = 0;
  if (!frames) { free(toks); return false; }

  stmt_span_t *spans = (stmt_span_t *)malloc((size_t)(n + 1U) * sizeof(stmt_span_t));
  uint32_t span_count = 0;
  if (!spans) { free(frames); free(toks); return false; }

  /* Generated calls can occur in any scope, including CommonJS code emitted verbatim.
   * Keep every identifier with a runtime-helper prefix, even if it is never referenced. */
  bool has_arguments_name = false;
  for (uint32_t ti = 0; ti < n; ti++) {
    const bnd_tok_t *t = &toks[ti];
    if (t->kind != BT_IDENT || t->len < 6U) continue;
    const uint8_t *name = src + t->start;
    if (b_tok_eq(src, t, "arguments", 9U)) has_arguments_name = true;
    if (name[0] != '_' || name[1] != '_') continue;
    if ((t->len > 8U && memcmp(name, "__load_m", 8U) == 0) ||
        (t->len > 10U && memcmp(name, "__import_m", 10U) == 0) ||
        (t->len > 10U && memcmp(name, "__get_ns_m", 10U) == 0) ||
        (t->len > 8U && memcmp(name, "__args_m", 8U) == 0) ||
        (t->len > 11U && memcmp(name, "__require_m", 11U) == 0) ||
        (t->len > 11U && memcmp(name, "__lazy_ns_m", 11U) == 0) ||
        (t->len > 10U && memcmp(name, "__ns_ext_m", 10U) == 0) ||
        /* Namespace import locals `__ns_m<mid>_<import>` */
        (t->len > 6U && memcmp(name, "__ns_m", 6U) == 0)) {
      if (!bnd_u64_set_add(&m->runtime_names_in_source, bnd_fnv1a(name, t->len))) goto oom;
    }
    /* Identifiers that start like a fixed helper (`__esmR`, `__esmNS`, `__commonJS`, `__toESM`) or a hoisted function
     * (`__hfn_`): the bundle names its helpers apart from all of them (a free one reads a global). */
    static const char *const fixed[] = { "__esmR", "__esmNS", "__commonJS", "__toESM", "__hfn_" };
    for (size_t fi = 0; fi < sizeof(fixed) / sizeof(fixed[0]); fi++) {
      const uint32_t fl = (uint32_t)strlen(fixed[fi]);
      if (t->len >= fl && memcmp(name, fixed[fi], fl) == 0) {
        if (!bnd_u64_set_add(&m->runtime_names_in_source, bnd_fnv1a(name, t->len))) goto oom;
      }
    }
    /* `__reexp_ns_m<id>_<n>`, `__reexp_lazy_m<id>_<n>`, `__cstar_m<id>_<n>`: keep `<prefix><id>`, which then names
     * no helper of the bundle (any `<n>` would clash otherwise). */
    static const char *const indexed[] = { "__reexp_ns_m", "__reexp_lazy_m", "__cstar_m", "__cjs_m", "__ns_exp_m", "__cjs_exp_m",
                                           "__ext_chk_m", "__ext_chk_e", "__ext_star_m", "__ext_nsx_m", "__fin_ns_m",
                                           "__import_m", "__load_m", "__get_ns_m", "__args_m", "__require_m", "__lazy_ns_m", "__ns_ext_m" };
    for (size_t pi = 0; pi < sizeof(indexed) / sizeof(indexed[0]); pi++) {
      const uint32_t pl = (uint32_t)strlen(indexed[pi]);
      if (t->len <= pl || memcmp(name, indexed[pi], pl) != 0) continue;
      uint32_t de = pl;
      while (de < t->len && name[de] >= '0' && name[de] <= '9') de++;
      if (de > pl && !bnd_u64_set_add(&m->runtime_names_in_source, bnd_fnv1a(name, de))) goto oom;
    }
  }

  /* Detect `import.meta` anywhere in the module as explicit ESM syntax */
  for (uint32_t ti = 0; ti + 2U < n; ti++) {
    if (toks[ti].kind == BT_IDENT && !(toks[ti].flags & BTF_PROP_ACCESS) &&
        b_tok_eq(src, &toks[ti], "import", 6U) &&
        b_is_p(src, &toks[ti + 1U], '.') &&
        toks[ti + 2U].kind == BT_IDENT && b_tok_eq(src, &toks[ti + 2U], "meta", 4U)) {
      m->has_esm = true;
      m->has_import_meta = true;
      break;
    }
  }

  /* Pass 1: Partition top-level statements, imports, exports, re-exports, declarations. */
  uint32_t i = 0;
  while (i < n) {
    uint32_t se = find_stmt_end(src, toks, n, i);
    uint32_t byte_s = toks[i].start;
    uint32_t byte_e = toks[se].start + toks[se].len;

    /* 1. Static `import ...` */
    if (toks[i].kind == BT_IDENT && b_tok_eq(src, &toks[i], "import", 6U) &&
        i + 1U < n && !b_is_p(src, &toks[i + 1U], '(') && !b_is_p(src, &toks[i + 1U], '.')) {
      m->has_esm = true;
      int32_t st_idx = mod_add_stmt(m, BND_STMT_IMPORT, byte_s, byte_e, false);
      if (st_idx < 0) goto oom;
      spans[span_count++] = (stmt_span_t){ i, se, (uint32_t)st_idx };

      /* Locate specifier string */
      uint32_t spec_tok = UINT32_MAX;
      if (i + 1U <= se && toks[i + 1U].kind == BT_STRING) {
        spec_tok = i + 1U;
      } else {
        for (uint32_t k = i + 1U; k <= se; k++) {
          if (toks[k].kind == BT_IDENT && b_tok_eq(src, &toks[k], "from", 4U) &&
              k + 1U <= se && toks[k + 1U].kind == BT_STRING) {
            spec_tok = k + 1U;
            break;
          }
        }
      }
      if (spec_tok != UINT32_MAX) {
        char *spec = unquote_str(src, &toks[spec_tok]);
        int32_t req_i = mod_add_req(m, BND_REQ_IMPORT, spec, byte_s, byte_e,
                                    toks[spec_tok].start, toks[spec_tok].start + toks[spec_tok].len);
        free(spec);
        if (req_i < 0) goto oom;

        /* Parse import clause bindings between `i+1` and `from` */
        if (spec_tok > i + 1U) {
          uint32_t k = i + 1U;
          uint32_t clause_end = spec_tok - 1U; /* `from` token */
          if (k < clause_end && toks[k].kind == BT_IDENT &&
              !b_tok_eq(src, &toks[k], "type", 4U)) {
            char *loc = bnd_strndup((const char *)(src + toks[k].start), toks[k].len);
            mod_add_import(m, loc, "default", (uint32_t)req_i, false, true);
            free(loc);
            k++;
            if (k < clause_end && b_is_p(src, &toks[k], ',')) k++;
          }
          if (k < clause_end && b_is_p(src, &toks[k], '*') && k + 2U < clause_end &&
              b_tok_eq(src, &toks[k + 1U], "as", 2U) && toks[k + 2U].kind == BT_IDENT) {
            char *loc = bnd_strndup((const char *)(src + toks[k + 2U].start), toks[k + 2U].len);
            mod_add_import(m, loc, "*", (uint32_t)req_i, true, false);
            free(loc);
          } else if (k < clause_end && b_is_p(src, &toks[k], '{')) {
            uint32_t cb = find_close(src, toks, clause_end, k, '{', '}');
            uint32_t p = k + 1U;
            while (p < cb) {
              if (b_is_p(src, &toks[p], ',')) { p++; continue; }
              if (toks[p].kind == BT_IDENT || toks[p].kind == BT_STRING) {
                char *imp_name = toks[p].kind == BT_STRING
                  ? unquote_str(src, &toks[p])
                  : bnd_strndup((const char *)(src + toks[p].start), toks[p].len);
                char *loc_name = NULL;
                p++;
                if (p + 1U < cb && toks[p].kind == BT_IDENT && b_tok_eq(src, &toks[p], "as", 2U) &&
                    toks[p + 1U].kind == BT_IDENT) {
                  loc_name = bnd_strndup((const char *)(src + toks[p + 1U].start), toks[p + 1U].len);
                  p += 2U;
                } else {
                  loc_name = bnd_strdup(imp_name);
                }
                mod_add_import(m, loc_name, imp_name, (uint32_t)req_i, false, imp_name && strcmp(imp_name, "default") == 0);
                free(imp_name);
                free(loc_name);
              } else {
                p++;
              }
            }
          }
        }
      }
      i = se + 1U;
      continue;
    }

    /* 2. `export ...` */
    if (toks[i].kind == BT_IDENT && b_tok_eq(src, &toks[i], "export", 6U) && i + 1U <= se) {
      m->has_esm = true;
      uint32_t k = i + 1U;

      /* 2a. `export * [as ns] from '...'` */
      if (b_is_p(src, &toks[k], '*')) {
        int32_t st_idx = mod_add_stmt(m, BND_STMT_REEXPORT, byte_s, byte_e, false);
        if (st_idx < 0) goto oom;
        spans[span_count++] = (stmt_span_t){ i, se, (uint32_t)st_idx };
        char *ns_alias = NULL;
        uint32_t p = k + 1U;
        if (p + 1U <= se && toks[p].kind == BT_IDENT && b_tok_eq(src, &toks[p], "as", 2U) &&
            toks[p + 1U].kind == BT_IDENT) {
          ns_alias = bnd_strndup((const char *)(src + toks[p + 1U].start), toks[p + 1U].len);
          if (!ns_alias) m->parse_failed = true;
          p += 2U;
        }
        if (p + 1U <= se && toks[p].kind == BT_IDENT && b_tok_eq(src, &toks[p], "from", 4U) &&
            toks[p + 1U].kind == BT_STRING) {
          char *spec = unquote_str(src, &toks[p + 1U]);
          int32_t req_i = mod_add_req(m, BND_REQ_REEXPORT, spec, byte_s, byte_e,
                                      toks[p + 1U].start, toks[p + 1U].start + toks[p + 1U].len);
          free(spec);
          if (req_i >= 0) {
            m->reqs[req_i].is_star_reexport = (ns_alias == NULL);
            m->reqs[req_i].ns_alias = ns_alias;
            if (ns_alias) {
              mod_add_export(m, ns_alias, NULL, -1, req_i, "*", false);
            }
          } else {
            free(ns_alias);
          }
        } else {
          free(ns_alias);
        }
        i = se + 1U;
        continue;
      }

      /* 2b. `export { ... } [from '...']` */
      if (b_is_p(src, &toks[k], '{')) {
        uint32_t cb = find_close(src, toks, se + 1U, k, '{', '}');
        bool is_reexport = (cb + 2U <= se && toks[cb + 1U].kind == BT_IDENT &&
                            b_tok_eq(src, &toks[cb + 1U], "from", 4U) && toks[cb + 2U].kind == BT_STRING);
        int32_t st_idx = mod_add_stmt(m, is_reexport ? BND_STMT_REEXPORT : BND_STMT_EXPORT_LIST,
                                      byte_s, byte_e, false);
        if (st_idx < 0) goto oom;
        spans[span_count++] = (stmt_span_t){ i, se, (uint32_t)st_idx };

        int32_t req_i = -1;
        if (is_reexport) {
          char *spec = unquote_str(src, &toks[cb + 2U]);
          req_i = mod_add_req(m, BND_REQ_REEXPORT, spec, byte_s, byte_e,
                              toks[cb + 2U].start, toks[cb + 2U].start + toks[cb + 2U].len);
          free(spec);
        }

        uint32_t p = k + 1U;
        while (p < cb) {
          if (b_is_p(src, &toks[p], ',')) { p++; continue; }
          if (toks[p].kind == BT_IDENT || toks[p].kind == BT_STRING) {
            char *loc = toks[p].kind == BT_STRING
              ? unquote_str(src, &toks[p])
              : bnd_strndup((const char *)(src + toks[p].start), toks[p].len);
            char *exp = NULL;
            p++;
            if (p + 1U < cb && toks[p].kind == BT_IDENT && b_tok_eq(src, &toks[p], "as", 2U) &&
                (toks[p + 1U].kind == BT_IDENT || toks[p + 1U].kind == BT_STRING)) {
              exp = toks[p + 1U].kind == BT_STRING
                ? unquote_str(src, &toks[p + 1U])
                : bnd_strndup((const char *)(src + toks[p + 1U].start), toks[p + 1U].len);
              p += 2U;
            } else {
              exp = bnd_strdup(loc);
            }
            if (!loc || !exp) m->parse_failed = true;
            else if (is_reexport) {
              mod_add_export(m, exp, NULL, -1, req_i, loc, strcmp(exp, "default") == 0);
            } else {
              mod_add_export(m, exp, loc, -1, -1, NULL, strcmp(exp, "default") == 0);
            }
            free(loc);
            free(exp);
          } else {
            p++;
          }
        }
        i = se + 1U;
        continue;
      }

      /* 2c. `export default ...` */
      if (toks[k].kind == BT_IDENT && b_tok_eq(src, &toks[k], "default", 7U)) {
        uint32_t expr_tok = k + 1U;
        bool is_fn = (expr_tok <= se && toks[expr_tok].kind == BT_IDENT &&
                      (b_tok_eq(src, &toks[expr_tok], "function", 8U) ||
                       (b_tok_eq(src, &toks[expr_tok], "async", 5U) && expr_tok + 1U <= se &&
                        b_tok_eq(src, &toks[expr_tok + 1U], "function", 8U))));
        bool is_cls = (expr_tok <= se && toks[expr_tok].kind == BT_IDENT &&
                       b_tok_eq(src, &toks[expr_tok], "class", 5U));
        uint32_t name_tok = UINT32_MAX;
        if (is_fn) {
          uint32_t nt = b_tok_eq(src, &toks[expr_tok], "async", 5U) ? expr_tok + 2U : expr_tok + 1U;
          if (nt <= se && b_is_p(src, &toks[nt], '*')) nt++;
          if (nt <= se && toks[nt].kind == BT_IDENT) name_tok = nt;
        } else if (is_cls && expr_tok + 1U <= se && toks[expr_tok + 1U].kind == BT_IDENT &&
                   !b_tok_eq(src, &toks[expr_tok + 1U], "extends", 7U)) {
          name_tok = expr_tok + 1U;
        }

        bool pure = is_fn || (expr_tok <= se && expr_is_pure(src, toks, expr_tok, se + 1U));
        int32_t st_idx = mod_add_stmt(m, BND_STMT_EXPORT_DEFAULT, byte_s, byte_e, !pure);
        if (st_idx < 0) goto oom;
        m->stmts[st_idx].strip_prefix_end = (expr_tok <= se) ? toks[expr_tok].start : byte_e;
        m->stmts[st_idx].default_expr_start = (expr_tok <= se) ? toks[expr_tok].start : byte_e;
        m->stmts[st_idx].is_default_fn_or_class = (name_tok != UINT32_MAX);
        spans[span_count++] = (stmt_span_t){ i, se, (uint32_t)st_idx };

        if (name_tok != UINT32_MAX) {
          toks[name_tok].flags |= BTF_DECL_NAME;
          char *dname = bnd_strndup((const char *)(src + toks[name_tok].start), toks[name_tok].len);
          int32_t di = mod_add_decl(m, dname, is_fn ? BND_DECL_FUNCTION : BND_DECL_CLASS,
                                    (uint32_t)st_idx, toks[name_tok].start, toks[name_tok].len, true);
          mod_add_export(m, "default", dname, di, -1, NULL, true);
          free(dname);
        } else {
          /* Anonymous default function is hoistable (`function __default(...) {}`); expressions use `let` (TDZ). */
          m->stmts[st_idx].is_anon_default_fn = is_fn;
          char syn[32];
          snprintf(syn, sizeof(syn), "__default");
          int32_t di = mod_add_decl(m, syn, is_fn ? BND_DECL_FUNCTION : BND_DECL_DEFAULT_EXPR,
                                    (uint32_t)st_idx, UINT32_MAX, 0, true);
          mod_add_export(m, "default", syn, di, -1, NULL, true);
        }
        i = se + 1U;
        continue;
      }

      /* 2d. `export [async] function / class / const / let / var` */
      uint32_t dk = k;
      if (toks[dk].kind == BT_IDENT && b_tok_eq(src, &toks[dk], "async", 5U) && dk + 1U <= se) dk++;
      bool is_var = b_tok_eq(src, &toks[dk], "var", 3U);
      bool is_let = b_tok_eq(src, &toks[dk], "let", 3U);
      bool is_const = b_tok_eq(src, &toks[dk], "const", 5U);
      bool is_fn = b_tok_eq(src, &toks[dk], "function", 8U);
      bool is_cls = b_tok_eq(src, &toks[dk], "class", 5U);

      bool has_se = true;
      if (is_fn) has_se = false;
      else if (is_cls) has_se = !expr_is_pure(src, toks, dk, se + 1U);
      else if (is_var || is_let || is_const) {
        /* Check initializer purity */
        uint32_t eq = dk + 2U;
        while (eq <= se && !b_is_p(src, &toks[eq], '=')) eq++;
        has_se = (eq < se) ? !expr_is_pure(src, toks, eq + 1U, b_is_p(src, &toks[se], ';') ? se : se + 1U) : false;
      }

      int32_t st_idx = mod_add_stmt(m, BND_STMT_EXPORT_DECL, byte_s, byte_e, has_se);
      if (st_idx < 0) goto oom;
      m->stmts[st_idx].strip_prefix_end = toks[k].start;
      spans[span_count++] = (stmt_span_t){ i, se, (uint32_t)st_idx };

      uint32_t name_t = dk + 1U;
      if (is_fn && name_t <= se && b_is_p(src, &toks[name_t], '*')) name_t++;
      if ((is_var || is_let || is_const) && name_t <= se) {
        /* Support comma-separated multi-declarators: `export const a = 1, b = 2;` */
        uint32_t pd = 0, bd = 0, cd = 0;
        /* Open template substitutions: a `,` in `${0, x}` separates no declarators. */
        int32_t td = 0;
        bool expect_name = true;
        bnd_decl_kind_t dkind = is_const ? BND_DECL_CONST : is_let ? BND_DECL_LET : BND_DECL_VAR;
        for (uint32_t tk = name_t; tk <= se; tk++) {
          if (toks[tk].kind == BT_TEMPLATE) { td += bnd_tmpl_depth_delta(src, &toks[tk]); continue; }
          if (pd == 0 && bd == 0 && cd == 0 && td <= 0 && expect_name &&
              (b_is_p(src, &toks[tk], '{') || b_is_p(src, &toks[tk], '['))) {
            tk = collect_destr_bindings(m, src, toks, tk, se, dkind, (uint32_t)st_idx, true);
            expect_name = false;
            continue;
          }
          if (b_is_p(src, &toks[tk], '(')) { pd++; expect_name = false; continue; }
          if (b_is_p(src, &toks[tk], ')')) { if (pd > 0) pd--; continue; }
          if (b_is_p(src, &toks[tk], '[')) { bd++; expect_name = false; continue; }
          if (b_is_p(src, &toks[tk], ']')) { if (bd > 0) bd--; continue; }
          if (b_is_p(src, &toks[tk], '{')) { cd++; expect_name = false; continue; }
          if (b_is_p(src, &toks[tk], '}')) { if (cd > 0) cd--; continue; }
          if (pd == 0 && bd == 0 && cd == 0 && td <= 0) {
            if (expect_name && toks[tk].kind == BT_IDENT) {
              toks[tk].flags |= BTF_DECL_NAME;
              char *dname = bnd_strndup((const char *)(src + toks[tk].start), toks[tk].len);
              int32_t di = mod_add_decl(m, dname, dkind, (uint32_t)st_idx, toks[tk].start, toks[tk].len, true);
              bnd_note_anon_init(m, di, src, toks, tk, se);
              mod_add_export(m, dname, dname, di, -1, NULL, false);
              free(dname);
              expect_name = false;
            } else if (b_is_p(src, &toks[tk], ',')) {
              expect_name = true;
            }
          }
        }
      } else if (name_t <= se && toks[name_t].kind == BT_IDENT &&
                 !(is_cls && b_tok_eq(src, &toks[name_t], "extends", 7U))) {
        toks[name_t].flags |= BTF_DECL_NAME;
        char *dname = bnd_strndup((const char *)(src + toks[name_t].start), toks[name_t].len);
        bnd_decl_kind_t dkind = is_fn ? BND_DECL_FUNCTION : BND_DECL_CLASS;
        int32_t di = mod_add_decl(m, dname, dkind, (uint32_t)st_idx, toks[name_t].start, toks[name_t].len, true);
        mod_add_export(m, dname, dname, di, -1, NULL, false);
        free(dname);
      }
      i = se + 1U;
      continue;
    }

    /* 3. Non-exported top-level declaration: `[async] function / class / const / let / var` */
    uint32_t dk = i;
    if (toks[dk].kind == BT_IDENT && b_tok_eq(src, &toks[dk], "async", 5U) && dk + 1U <= se &&
        b_tok_eq(src, &toks[dk + 1U], "function", 8U)) dk++;
    bool is_var = toks[dk].kind == BT_IDENT && b_tok_eq(src, &toks[dk], "var", 3U);
    bool is_let = toks[dk].kind == BT_IDENT && b_tok_eq(src, &toks[dk], "let", 3U);
    bool is_const = toks[dk].kind == BT_IDENT && b_tok_eq(src, &toks[dk], "const", 5U);
    bool is_fn = toks[dk].kind == BT_IDENT && b_tok_eq(src, &toks[dk], "function", 8U);
    bool is_cls = toks[dk].kind == BT_IDENT && b_tok_eq(src, &toks[dk], "class", 5U);

    if (is_var || is_let || is_const || is_fn || is_cls) {
      bool has_se = true;
      if (is_fn) has_se = false;
      else if (is_cls) has_se = !expr_is_pure(src, toks, dk, se + 1U);
      else {
        /* Multi-declarator check: if comma at depth 0, conservatively mark side-effect if any init impure */
        uint32_t eq = dk + 2U;
        while (eq <= se && !b_is_p(src, &toks[eq], '=')) eq++;
        has_se = (eq < se) ? !expr_is_pure(src, toks, eq + 1U, b_is_p(src, &toks[se], ';') ? se : se + 1U) : false;
      }

      int32_t st_idx = mod_add_stmt(m, BND_STMT_DECL, byte_s, byte_e, has_se);
      if (st_idx < 0) goto oom;
      spans[span_count++] = (stmt_span_t){ i, se, (uint32_t)st_idx };

      uint32_t name_t = dk + 1U;
      if (is_fn && name_t <= se && b_is_p(src, &toks[name_t], '*')) name_t++;
      if ((is_var || is_let || is_const) && name_t <= se) {
        uint32_t pd = 0, bd = 0, cd = 0;
        /* Open template substitutions: a `,` in `${0, x}` separates no declarators. */
        int32_t td = 0;
        bool expect_name = true;
        bnd_decl_kind_t dkind = is_const ? BND_DECL_CONST : is_let ? BND_DECL_LET : BND_DECL_VAR;
        for (uint32_t tk = name_t; tk <= se; tk++) {
          if (toks[tk].kind == BT_TEMPLATE) { td += bnd_tmpl_depth_delta(src, &toks[tk]); continue; }
          if (pd == 0 && bd == 0 && cd == 0 && td <= 0 && expect_name &&
              (b_is_p(src, &toks[tk], '{') || b_is_p(src, &toks[tk], '['))) {
            tk = collect_destr_bindings(m, src, toks, tk, se, dkind, (uint32_t)st_idx, false);
            expect_name = false;
            continue;
          }
          if (b_is_p(src, &toks[tk], '(')) { pd++; expect_name = false; continue; }
          if (b_is_p(src, &toks[tk], ')')) { if (pd > 0) pd--; continue; }
          if (b_is_p(src, &toks[tk], '[')) { bd++; expect_name = false; continue; }
          if (b_is_p(src, &toks[tk], ']')) { if (bd > 0) bd--; continue; }
          if (b_is_p(src, &toks[tk], '{')) { cd++; expect_name = false; continue; }
          if (b_is_p(src, &toks[tk], '}')) { if (cd > 0) cd--; continue; }
          if (pd == 0 && bd == 0 && cd == 0 && td <= 0) {
            if (expect_name && toks[tk].kind == BT_IDENT) {
              toks[tk].flags |= BTF_DECL_NAME;
              char *dname = bnd_strndup((const char *)(src + toks[tk].start), toks[tk].len);
              bnd_note_anon_init(m, mod_add_decl(m, dname, dkind, (uint32_t)st_idx, toks[tk].start, toks[tk].len, false),
                                 src, toks, tk, se);
              free(dname);
              expect_name = false;
            } else if (b_is_p(src, &toks[tk], ',')) {
              expect_name = true;
            }
          }
        }
      } else if (name_t <= se && toks[name_t].kind == BT_IDENT &&
                 !(is_cls && b_tok_eq(src, &toks[name_t], "extends", 7U))) {
        toks[name_t].flags |= BTF_DECL_NAME;
        char *dname = bnd_strndup((const char *)(src + toks[name_t].start), toks[name_t].len);
        bnd_decl_kind_t dkind = is_fn ? BND_DECL_FUNCTION : BND_DECL_CLASS;
        mod_add_decl(m, dname, dkind, (uint32_t)st_idx, toks[name_t].start, toks[name_t].len, false);
        free(dname);
      }
      i = se + 1U;
      continue;
    }

    /* 4. Any other top-level statement (conservatively has side effects) */
    int32_t st_idx = mod_add_stmt(m, BND_STMT_OTHER, byte_s, byte_e, true);
    if (st_idx < 0) goto oom;
    spans[span_count++] = (stmt_span_t){ i, se, (uint32_t)st_idx };

    /* Collect function-scoped `var` declarations inside top-level blocks (`{ var x = 1; }`,
     * `if/for/try/switch/while/with`), skipping function, arrow, class, and object method bodies. */
    {
      uint8_t brace_is_obj[64];
      uint32_t brace_depth = 0;
      uint32_t for_hdr_close = 0;
      uint32_t catch_blk_close[32];
      uint64_t catch_param_hash[32];
      uint32_t catch_sp = 0;
      for (uint32_t vk = i; vk <= se; vk++) {
        if (for_hdr_close && vk > for_hdr_close) for_hdr_close = 0;
        while (catch_sp > 0 && vk > catch_blk_close[catch_sp - 1U]) catch_sp--;
        bool in_obj = (brace_depth > 0 && brace_depth <= 64U && brace_is_obj[brace_depth - 1U] != 0U);
        if (b_is_p(src, &toks[vk], '{')) {
          if (brace_depth < 64U) brace_is_obj[brace_depth] = (toks[vk].flags & BTF_OBJ_BRACE) ? 1U : 0U;
          brace_depth++;
          continue;
        }
        if (b_is_p(src, &toks[vk], '}')) {
          if (brace_depth > 0) brace_depth--;
          continue;
        }
        if (toks[vk].kind == BT_IDENT && !(toks[vk].flags & BTF_PROP_ACCESS)) {
          if (b_tok_eq(src, &toks[vk], "function", 8U) &&
              !(vk + 1U <= se && b_is_p(src, &toks[vk + 1U], ':'))) {
            uint32_t lp = vk + 1U;
            while (lp <= se && !b_is_p(src, &toks[lp], '(')) lp++;
            if (lp <= se) {
              uint32_t rp = find_close(src, toks, se + 1U, lp, '(', ')');
              if (rp + 1U <= se && b_is_p(src, &toks[rp + 1U], '{')) {
                vk = find_close(src, toks, se + 1U, rp + 1U, '{', '}');
                continue;
              }
            }
          } else if (b_tok_eq(src, &toks[vk], "class", 5U) &&
                     !(vk + 1U <= se && b_is_p(src, &toks[vk + 1U], ':'))) {
            uint32_t lb = vk + 1U;
            uint32_t pd = 0, bd = 0;
            while (lb <= se) {
              if (b_is_p(src, &toks[lb], '(')) pd++;
              else if (b_is_p(src, &toks[lb], ')')) { if (pd > 0) pd--; }
              else if (b_is_p(src, &toks[lb], '[')) bd++;
              else if (b_is_p(src, &toks[lb], ']')) { if (bd > 0) bd--; }
              else if (pd == 0 && bd == 0 && b_is_p(src, &toks[lb], '{')) break;
              lb++;
            }
            if (lb <= se && b_is_p(src, &toks[lb], '{')) {
              vk = find_close(src, toks, se + 1U, lb, '{', '}');
              continue;
            }
          } else if (!in_obj && b_tok_eq(src, &toks[vk], "for", 3U)) {
            uint32_t fp = vk + 1U;
            if (fp <= se && toks[fp].kind == BT_IDENT && b_tok_eq(src, &toks[fp], "await", 5U)) fp++;
            if (fp <= se && b_is_p(src, &toks[fp], '(')) {
              for_hdr_close = find_close(src, toks, se + 1U, fp, '(', ')');
            }
          } else if (!in_obj && b_tok_eq(src, &toks[vk], "catch", 5U) &&
                     vk + 3U <= se && b_is_p(src, &toks[vk + 1U], '(') &&
                     toks[vk + 2U].kind == BT_IDENT && b_is_p(src, &toks[vk + 3U], ')') &&
                     vk + 4U <= se && b_is_p(src, &toks[vk + 4U], '{')) {
            if (catch_sp < 32U) {
              catch_param_hash[catch_sp] = bnd_fnv1a(src + toks[vk + 2U].start, toks[vk + 2U].len);
              catch_blk_close[catch_sp] = find_close(src, toks, se + 1U, vk + 4U, '{', '}');
              catch_sp++;
            }
          } else if (!in_obj && b_tok_eq(src, &toks[vk], "var", 3U) &&
                     vk + 1U <= se && !b_is_p(src, &toks[vk + 1U], ':')) {
            const bool in_for_var = (for_hdr_close != 0U && vk < for_hdr_close);
            const uint32_t var_kw_off = toks[vk].start;
            uint32_t pd = 0, bd = 0, cd = 0;
            int32_t td = 0;
            bool expect_name = true;
            uint32_t dt = vk + 1U;
            for (; dt <= se; dt++) {
              if (toks[dt].kind == BT_TEMPLATE) { td += bnd_tmpl_depth_delta(src, &toks[dt]); continue; }
              if (pd == 0 && bd == 0 && cd == 0 && td <= 0) {
                if (b_is_p(src, &toks[dt], ';') || b_is_p(src, &toks[dt], '}') || b_is_p(src, &toks[dt], ')')) break;
                if (in_for_var && !expect_name && toks[dt].kind == BT_IDENT &&
                    (b_tok_eq(src, &toks[dt], "in", 2U) || b_tok_eq(src, &toks[dt], "of", 2U))) break;
                if (!expect_name && (toks[dt].flags & BTF_HAD_NL) && dt > vk + 1U &&
                    ((b_is_p(src, &toks[dt - 1U], '}') && !(toks[dt - 1U].flags & (BTF_OBJ_BRACE | BTF_EXPR_VALUE)) &&
                      !bnd_tok_only_continues(src, &toks[dt])) ||
                     (bnd_asi_after_operand(src, &toks[dt - 1U], &toks[dt]) &&
                      !bnd_is_asi_prev_cont(src, &toks[dt - 1U])))) {
                  break;
                }
                if (expect_name && (b_is_p(src, &toks[dt], '{') || b_is_p(src, &toks[dt], '['))) {
                  uint32_t before_dc = m->decl_count;
                  dt = collect_destr_bindings(m, src, toks, dt, se, BND_DECL_VAR, (uint32_t)st_idx, false);
                  for (uint32_t di = before_dc; di < m->decl_count; di++) {
                    m->decls[di].block_var_kw_start_plus1 = var_kw_off + 1U;
                  }
                  expect_name = false;
                  continue;
                }
                if (expect_name && toks[dt].kind == BT_IDENT) {
                  uint64_t nh = bnd_fnv1a(src + toks[dt].start, toks[dt].len);
                  bool shadowed_by_catch = false;
                  for (uint32_t ci = 0; ci < catch_sp; ci++) {
                    if (catch_param_hash[ci] == nh) { shadowed_by_catch = true; break; }
                  }
                  if (!shadowed_by_catch) {
                    toks[dt].flags |= BTF_DECL_NAME;
                    char *dname = bnd_strndup((const char *)(src + toks[dt].start), toks[dt].len);
                    if (dname) {
                      int32_t di = mod_add_decl(m, dname, BND_DECL_VAR, (uint32_t)st_idx,
                                                toks[dt].start, toks[dt].len, false);
                      if (di >= 0) m->decls[di].block_var_kw_start_plus1 = var_kw_off + 1U;
                      bnd_note_anon_init(m, di, src, toks, dt, se);
                      free(dname);
                    } else {
                      m->parse_failed = true;
                    }
                  }
                  expect_name = false;
                  continue;
                }
                if (b_is_p(src, &toks[dt], ',')) { expect_name = true; continue; }
              }
              if (b_is_p(src, &toks[dt], '(')) { pd++; expect_name = false; }
              else if (b_is_p(src, &toks[dt], ')')) { if (pd > 0) pd--; }
              else if (b_is_p(src, &toks[dt], '[')) { bd++; expect_name = false; }
              else if (b_is_p(src, &toks[dt], ']')) { if (bd > 0) bd--; }
              else if (b_is_p(src, &toks[dt], '{')) { cd++; expect_name = false; }
              else if (b_is_p(src, &toks[dt], '}')) { if (cd > 0) cd--; }
            }
            if (dt > vk) vk = dt - 1U;
            continue;
          }
        } else if (toks[vk].kind == BT_PUNCT && toks[vk].len == 2U &&
                   src[toks[vk].start] == '=' && src[toks[vk].start + 1U] == '>' &&
                   vk + 1U <= se && b_is_p(src, &toks[vk + 1U], '{')) {
          vk = find_close(src, toks, se + 1U, vk + 1U, '{', '}');
          continue;
        } else if (in_obj && b_is_p(src, &toks[vk], ')') &&
                   vk + 1U <= se && b_is_p(src, &toks[vk + 1U], '{')) {
          /* Object literal method / getter / setter body (even when named `catch`, `if`, etc.): skip its body. */
          vk = find_close(src, toks, se + 1U, vk + 1U, '{', '}');
          continue;
        }
      }
    }
    i = se + 1U;
  }

  /* Link `export { local as exported }` to local `decl_idx` */
  for (uint32_t ei = 0; ei < m->export_count; ei++) {
    bnd_export_t *ex = &m->exports[ei];
    if (ex->reexport_req >= 0 || ex->decl_idx >= 0 || !ex->local_name) continue;
    int32_t di = find_decl_by_name(m, (const uint8_t *)ex->local_name, 0, (uint32_t)strlen(ex->local_name));
    if (di >= 0) {
      ex->decl_idx = di;
      m->decls[di].is_exported = true;
    }
  }

  /* Pass 2: Scope-aware reference scan, dynamic `import()`, free `require()`, CJS detection,
   * and inner/global name collection (Astra Must Fix #3, #6). */
  uint32_t fdepth = 0;
  bool pending_fn_params = false;
  /* One entry per open bracket: 1 = object literal `{`, 2 = class body `{`, 3 = `[` of a computed member
   * key whose expression runs at the module's top level, 0 = anything else. Every entry is pushed by a
   * token of its own, so the token count bounds the depth and no nesting is ever left untracked. */
  const uint32_t nest_cap = n + 1U;
  uint32_t obj_sp = 0;
  /* Track function/class brace depth separately from plain blocks (`if`/`try`/`for`) for exact TLA detection */
  uint32_t fn_brace_sp = 0;
  uint32_t fn_depth = 0;
  /* Function and method bodies (not arrow or class bodies) open around the current token: `this` inside none of them
   * is the module's own `this`. Bit 0x10 of `fn_brace_stack` marks such a body. */
  uint32_t this_fn_depth = 0;
  bool pending_fn_brace = false;
  /* Classes whose header has been entered and whose body `{` has not: they nest (a class in the
   * heritage of another), and the innermost body comes first. `cls_named_stack[i]` is 1 when the
   * i-th of them is a named class expression, whose name has a scope frame of its own around the
   * heritage and the body. */
  uint32_t pending_class_bodies = 0;
  obj_stack = (uint8_t *)malloc((size_t)nest_cap);
  fn_brace_stack = (uint8_t *)malloc((size_t)nest_cap);
  cls_named_stack = (uint8_t *)malloc((size_t)nest_cap);
  if (!obj_stack || !fn_brace_stack || !cls_named_stack) goto oom;

  /* Build O(1) hash indices for decls/imports and generation arrays for O(1) edge deduplication! */
  bnd_name_ht_build_decls(m, &decl_ht);
  if (!bnd_link_redeclarations(m, &decl_ht)) goto oom;
  bnd_name_ht_build_imports(m, &imp_ht);
  if (m->decl_count > 0) {
    if (m->decl_count <= 128U) { memset(decl_gen_stk, 0, (size_t)m->decl_count * sizeof(uint32_t)); decl_gen = decl_gen_stk; }
    else decl_gen = (uint32_t *)calloc(m->decl_count, sizeof(uint32_t));
  }
  if (m->import_count > 0) {
    if (m->import_count <= 128U) { memset(imp_gen_stk, 0, (size_t)m->import_count * sizeof(uint32_t)); imp_gen = imp_gen_stk; }
    else imp_gen = (uint32_t *)calloc(m->import_count, sizeof(uint32_t));
  }

  /* Explicit ESM files (`.mjs`/`.mts`, `type: "module"`, `export {}`, or any static import/re-export)
   * must never be misclassified as CJS (computed once outside the token loop). */
  bool is_explicit_esm = (m->has_esm || m->import_count > 0U || m->export_count > 0U);
  if (!is_explicit_esm && m->path) {
    size_t plen = strlen(m->path);
    if (plen >= 4U && (strcmp(m->path + plen - 4U, ".mjs") == 0 || strcmp(m->path + plen - 4U, ".mts") == 0)) {
      is_explicit_esm = true;
    }
  }
  if (!is_explicit_esm) {
    for (uint32_t rq_i = 0; rq_i < m->req_count; rq_i++) {
      if (m->reqs[rq_i].kind == BND_REQ_IMPORT || m->reqs[rq_i].kind == BND_REQ_REEXPORT) {
        is_explicit_esm = true;
        break;
      }
    }
  }

  /* Only an ES module or a file with a `"use strict"` directive is known to be strict. Function-level
   * directives are not tracked: such a function is scanned as sloppy code, as it always was. */
  const bool is_sloppy = !is_explicit_esm && !bnd_has_use_strict_directive(src, toks, n);

  for (uint32_t si = 0; si < span_count; si++) {
    uint32_t cur_gen = si + 1U;
    uint32_t ts = spans[si].ts;
    uint32_t te = spans[si].te;
    uint32_t stmt_idx = spans[si].stmt_idx;
    bnd_stmt_t *st = &m->stmts[stmt_idx];

    /* Skip scanning import/reexport/export-list clauses as value references */
    if (st->kind == BND_STMT_IMPORT || st->kind == BND_STMT_REEXPORT || st->kind == BND_STMT_EXPORT_LIST) {
      continue;
    }

    arrows.params_sp = 0U;
    arrows.concise_sp = 0U;
    /* Open template substitutions (`${`): together with `obj_sp` this is the bracket nesting depth. */
    uint32_t tmpl_depth = 0;
    #define BND_NEST() (obj_sp + tmpl_depth)
    /* `obj_sp` when each open substitution began, for the outermost `BND_TMPL_OPEN_CAP` of them. */
    #define BND_TMPL_OPEN_CAP 64U
    uint32_t tmpl_open_obj_sp[BND_TMPL_OPEN_CAP];
    /* Set by a block-bodied arrow's `=>` for the `{` that follows it. */
    bool pending_arrow_body = false;
    /* Set by the `function` handler: index of the `(` that opens the function's parameter list, and the
     * hash of the name a function expression binds inside itself (0 = none). */
    uint32_t fn_params_open = UINT32_MAX;
    uint32_t catch_params_open = UINT32_MAX;
    uint64_t fn_params_self_h = 0;
    /* Set by the `)` that ends a function's or method's parameter list for the `{` that follows it. */
    bool pending_fn_body = false;
    /* The `fn_depth` at which code runs as part of the module's top level: 0, or the depth inside the
     * computed member key (`[` tagged 3) of a class whose definition itself runs at the top level. The
     * key expression is evaluated with the class definition, so an `await` in it is top-level await,
     * however deep such classes nest (`class C { [class D { [await p]() {} }]() {} }`). */
    uint32_t tla_fn_depth = 0;
    pending_fn_brace = false;
    pending_class_bodies = 0;
    /* `import.meta` anywhere in the statement, parameter lists included. */
    for (uint32_t mk = ts; mk + 2U <= te; mk++) {
      if (toks[mk].kind == BT_IDENT && !(toks[mk].flags & BTF_PROP_ACCESS) && b_tok_eq(src, &toks[mk], "import", 6U) &&
          b_is_p(src, &toks[mk + 1U], '.') && toks[mk + 2U].kind == BT_IDENT && b_tok_eq(src, &toks[mk + 2U], "meta", 4U)) {
        st->has_import_meta = true;
        break;
      }
    }
    bool pending_for_paren = false;
    uint32_t for_paren_depth = 0;
    bool seen_for_of_kw = false;
    uint32_t for_lex_sp = 0;
    bool for_body_reuses_frame = false;
    bool for_single_stmt_pop = false;

    for (uint32_t k = ts; k <= te; k++) {
      if (this_fn_depth == 0U && toks[k].kind == BT_IDENT && !(toks[k].flags & BTF_PROP_ACCESS) && b_tok_eq(src, &toks[k], "this", 4U)) {
        m->may_use_top_this = true;
      }
      /* A line break that ends the expression statement a concise arrow body belongs to ends the body.
       * Not while a body is still due: the `{` after a function's or method's `)` or a block arrow's
       * `=>`, and everything up to the `{` of a class body, continue the header whatever the line breaks. */
      if (arrows.concise_sp > 0U && k > ts && (toks[k].flags & BTF_HAD_NL) &&
          !pending_fn_brace && pending_class_bodies == 0U &&
          arrows.concise[arrows.concise_sp - 1U].base_nest == BND_NEST() &&
          bnd_asi_ends_expr(src, &toks[k - 1U], &toks[k])) {
        bnd_arrow_end_expr(&arrows, BND_NEST(), &fdepth);
      }
      if (b_is_p(src, &toks[k], '(')) {
        if (pending_for_paren) {
          pending_for_paren = false;
          for_paren_depth = 1U;
          seen_for_of_kw = false;
          /* `for (let/const ...)` gets a dedicated lexical frame so loop bindings never leak past the loop body */
          if (k + 1U <= te && toks[k + 1U].kind == BT_IDENT &&
              (b_tok_eq(src, &toks[k + 1U], "let", 3U) || b_tok_eq(src, &toks[k + 1U], "const", 5U))) {
            uint32_t fcp = find_close(src, toks, te + 1U, k, '(', ')');
            if (fcp <= te && fcp > k + 1U) {
              if (for_lex_sp >= for_lex_cap) {
                if (for_lex_cap > (UINT32_MAX >> 1) / (uint32_t)sizeof(uint32_t)) goto oom;
                const uint32_t nc = for_lex_cap ? for_lex_cap * 2U : 32U;
                uint32_t *ns = (uint32_t *)realloc(for_lex_close_stk, (size_t)nc * sizeof(uint32_t));
                if (!ns) goto oom;
                for_lex_close_stk = ns;
                for_lex_cap = nc;
              }
              if (!bnd_ensure_frames(&frames, &fcap, fdepth + 2U)) goto oom;
              fdepth++;
              frames[fdepth].count = 0;
              frames[fdepth].is_fn_frame = false;
              bnd_collect_decl_list_to_frame(m, src, toks, k + 2U, fcp - 1U, &frames[fdepth]);
              for_lex_close_stk[for_lex_sp++] = fcp;
            }
          }
          if (obj_sp < nest_cap) obj_stack[obj_sp] = 0U;
          obj_sp++;
          continue;
        }
        /* Parameter list of a function (`function f(...) {`, announced by the `function` handler), of an
         * arrow (`(...) =>`) or of an object or class method (`foo(a, b) {`, `[sym](a, b) {`): the
         * parameters are in scope from here on, for the default initializers of the same list
         * (`(x, y = x) =>`, also inside functions nested in them) and for the body. Enter the scope
         * frame now; the list is then scanned like any expression, and the `)` (function, method) or
         * the `=>` (arrow) finds the frame through `arrows.params` and hands it to the body. */
        {
          const bool is_fn_list = (fn_params_open == k);
          const bool is_catch_list = (!is_fn_list && catch_params_open == k);
          fn_params_open = UINT32_MAX;
          catch_params_open = UINT32_MAX;
          uint32_t pcp = find_close(src, toks, te + 1U, k, '(', ')');
          const bool is_arrow_list = !is_fn_list && !is_catch_list && pcp + 1U <= te && toks[pcp + 1U].kind == BT_PUNCT &&
            toks[pcp + 1U].len == 2U && src[toks[pcp + 1U].start] == '=' && src[toks[pcp + 1U].start + 1U] == '>';
          const bool is_method_list = !is_fn_list && !is_catch_list && !is_arrow_list && pcp + 1U <= te && b_is_p(src, &toks[pcp + 1U], '{') &&
            obj_sp > 0 && obj_sp <= nest_cap && (obj_stack[obj_sp - 1U] == 1U || obj_stack[obj_sp - 1U] == 2U) &&
            k > ts && (b_is_p(src, &toks[k - 1U], ']') || toks[k - 1U].kind == BT_IDENT ||
                       toks[k - 1U].kind == BT_STRING || toks[k - 1U].kind == BT_NUMBER);
          if (pcp <= te && (is_fn_list || is_catch_list || is_arrow_list || is_method_list)) {
            if (!bnd_ensure_frames(&frames, &fcap, fdepth + 2U)) goto oom;
            bnd_local_frame_t *paf = &frames[fdepth + 1U];
            paf->count = 0;
            paf->is_fn_frame = !is_catch_list;
            if (has_arguments_name && !is_arrow_list && !is_catch_list && !bnd_frame_add(m, paf, bnd_fnv1a_cstr("arguments"))) goto oom;
            /* A named function expression binds its own name inside itself only. */
            if (is_fn_list && fn_params_self_h) bnd_frame_add(m, paf, fn_params_self_h);
            bnd_collect_params_to_frame(m, src, toks, k, pcp, paf);
            if (!bnd_arrow_push_params(&arrows, pcp, fdepth, !is_arrow_list, is_catch_list)) goto oom;
            fdepth++;
          }
        }
        if (obj_sp < nest_cap) obj_stack[obj_sp] = 0U;
        obj_sp++;
        if (pending_for_paren) {
          pending_for_paren = false;
          for_paren_depth = 1U;
          seen_for_of_kw = false;
        } else if (for_paren_depth > 0) {
          for_paren_depth++;
        }
      } else if (b_is_p(src, &toks[k], ')')) {
        if (obj_sp > 0) obj_sp--;
        bnd_arrow_leave_bracket(&arrows, BND_NEST(), &fdepth);
        if (arrows.params_sp > 0U && arrows.params[arrows.params_sp - 1U].close_tok == k &&
            arrows.params[arrows.params_sp - 1U].has_block_body) {
          /* End of a function's, method's, or catch clause's parameter list: its frame becomes the frame of the body. */
          const bnd_arrow_params_t popped = arrows.params[--arrows.params_sp];
          if (k + 1U <= te && b_is_p(src, &toks[k + 1U], '{')) {
            if (!popped.is_catch_list) {
              pending_fn_brace = true;
              pending_fn_body = true;
            }
            for_body_reuses_frame = true;
          } else if (fdepth > popped.saved_fdepth) {
            fdepth = popped.saved_fdepth;
          }
        }
        if (for_paren_depth > 0) {
          for_paren_depth--;
          if (for_paren_depth == 0) seen_for_of_kw = false;
        }
        if (for_lex_sp > 0U && for_lex_close_stk[for_lex_sp - 1U] == k) {
          for_lex_sp--;
          if (k + 1U <= te && b_is_p(src, &toks[k + 1U], '{')) {
            for_body_reuses_frame = true;
          } else {
            for_single_stmt_pop = true;
          }
        }
      } else if (b_is_p(src, &toks[k], '[')) {
        /* Directly in the body of a class whose definition runs at the top level: a computed key. */
        const bool is_top_key = (obj_sp > 0 && obj_sp <= nest_cap && obj_stack[obj_sp - 1U] == 2U &&
                                 fn_depth == tla_fn_depth + 1U && arrows.concise_sp == 0U && arrows.params_sp == 0U);
        if (is_top_key) tla_fn_depth = fn_depth;
        if (obj_sp < nest_cap) obj_stack[obj_sp] = is_top_key ? 3U : 0U;
        obj_sp++;
      } else if (b_is_p(src, &toks[k], ']')) {
        if (obj_sp > 0) {
          obj_sp--;
          if (obj_sp < nest_cap && obj_stack[obj_sp] == 3U && tla_fn_depth > 0U) tla_fn_depth--;
        }
        bnd_arrow_leave_bracket(&arrows, BND_NEST(), &fdepth);
      } else if (b_is_p(src, &toks[k], ';')) {
        bnd_arrow_end_expr(&arrows, BND_NEST(), &fdepth);
        if (for_single_stmt_pop && fdepth > 0) { fdepth--; for_single_stmt_pop = false; }
        if (for_paren_depth == 1U) seen_for_of_kw = true;
        pending_for_paren = false;
      } else if (b_is_p(src, &toks[k], ',')) {
        bnd_arrow_end_expr(&arrows, BND_NEST(), &fdepth);
      } else if (b_is_p(src, &toks[k], '?')) {
        if (arrows.concise_sp > 0U && arrows.concise[arrows.concise_sp - 1U].base_nest == BND_NEST()) {
          arrows.concise[arrows.concise_sp - 1U].ternaries++;
        }
      } else if (b_is_p(src, &toks[k], ':')) {
        bnd_arrow_colon(&arrows, BND_NEST(), &fdepth);
      } else if (toks[k].kind == BT_TEMPLATE) {
        /* `}...` continues a template after a substitution, `...${` opens one. */
        if (toks[k].len > 0U && src[toks[k].start] == '}') {
          if (tmpl_depth > 0U) tmpl_depth--;
          bnd_arrow_leave_bracket(&arrows, BND_NEST(), &fdepth);
        }
        if (toks[k].len >= 2U && src[toks[k].start + toks[k].len - 2U] == '$' && src[toks[k].start + toks[k].len - 1U] == '{') {
          if (tmpl_depth < BND_TMPL_OPEN_CAP) tmpl_open_obj_sp[tmpl_depth] = obj_sp;
          tmpl_depth++;
        }
        continue;
      }
      if (toks[k].kind == BT_PUNCT && toks[k].len == 2U && src[toks[k].start] == '=' && src[toks[k].start + 1U] == '>') {
        bool is_blk_arrow = (k + 1U <= te && b_is_p(src, &toks[k + 1U], '{'));
        if (arrows.params_sp > 0U && k > ts && arrows.params[arrows.params_sp - 1U].close_tok == k - 1U) {
          /* The parameter frame was entered at `(` and is the current frame: the body continues in it. */
          const uint32_t saved_fdepth = arrows.params[--arrows.params_sp].saved_fdepth;
          if (is_blk_arrow) {
            pending_fn_brace = true;
            pending_arrow_body = true;
            for_body_reuses_frame = true;
          } else if (!bnd_arrow_push_concise(&arrows, BND_NEST(), saved_fdepth)) {
            goto oom;
          }
          continue;
        }
        /* Register arrow function parameters (`x => ...` or `(a, { b: c }) => ...`) into arrow scope */
        if (!bnd_ensure_frames(&frames, &fcap, fdepth + 2U)) goto oom;
        bnd_local_frame_t *af = &frames[fdepth + 1U];
        af->count = 0;
        af->is_fn_frame = true;
        if (k > ts && toks[k - 1U].kind == BT_IDENT) {
          bnd_frame_add(m, af, bnd_fnv1a(src + toks[k - 1U].start, toks[k - 1U].len));
        } else if (k > ts && b_is_p(src, &toks[k - 1U], ')')) {
          uint32_t pd2 = 1U, ap = k - 1U;
          while (ap > ts && pd2 > 0U) {
            ap--;
            if (b_is_p(src, &toks[ap], ')')) pd2++;
            else if (b_is_p(src, &toks[ap], '(')) pd2--;
          }
          if (pd2 == 0U && ap + 1U < k - 1U) {
            uint32_t pk = ap + 1U;
            while (pk < k - 1U) {
              if (b_is_p(src, &toks[pk], ',')) { pk++; continue; }
              if (toks[pk].kind == BT_PUNCT && toks[pk].len == 3U && memcmp(src + toks[pk].start, "...", 3U) == 0) {
                pk++;
                if (pk < k - 1U) pk = bnd_collect_pat_to_frame(m, src, toks, pk, k - 2U, af) + 1U;
                continue;
              }
              if (toks[pk].kind == BT_IDENT || b_is_p(src, &toks[pk], '{') || b_is_p(src, &toks[pk], '[')) {
                pk = bnd_collect_pat_to_frame(m, src, toks, pk, k - 2U, af) + 1U;
              } else {
                pk++;
              }
              if (pk < k - 1U && b_is_p(src, &toks[pk], '=')) pk = bnd_skip_param_default(src, toks, pk + 1U, k - 1U);
            }
          }
        }
        if (is_blk_arrow) {
          pending_fn_brace = true;
          pending_arrow_body = true;
          pending_fn_params = true;
        } else {
          if (!bnd_arrow_push_concise(&arrows, BND_NEST(), fdepth)) goto oom;
          if (af->count > 0U) fdepth++;
        }
        continue;
      }
      if (b_is_p(src, &toks[k], '{')) {
        bool is_obj = (toks[k].flags & BTF_OBJ_BRACE) != 0;
        /* The body of a function or arrow in a class heritage (`class A extends (() => { ... })() {`)
         * comes before the class body it is waited for. */
        bool is_cls = (!is_obj && pending_class_bodies > 0U && !pending_fn_body && !pending_arrow_body);
        bool cls_has_name_frame = false;
        if (is_cls) {
          pending_class_bodies--;
          cls_has_name_frame = (pending_class_bodies < nest_cap && cls_named_stack[pending_class_bodies] != 0U);
        }
        if (obj_sp < nest_cap) obj_stack[obj_sp] = is_obj ? 1U : (is_cls ? 2U : 0U);
        obj_sp++;
        bool is_fn_blk = (!is_obj && (pending_fn_brace || pending_fn_params || is_cls));
        pending_fn_brace = false;
        pending_fn_body = false;
        /* 3 = body of a named class expression, 2 = body of a block-bodied arrow function, 1 = any other
         * function or class body */
        if (fn_brace_sp < nest_cap) {
          fn_brace_stack[fn_brace_sp] = !is_fn_blk ? 0U : (cls_has_name_frame ? 3U : ((!is_cls && pending_arrow_body) ? 2U : 1U));
          if (is_fn_blk && !is_cls && !pending_arrow_body) {
            fn_brace_stack[fn_brace_sp] |= 0x10U;
            this_fn_depth++;
          }
        }
        pending_arrow_body = false;
        fn_brace_sp++;
        if (is_fn_blk) fn_depth++;
        if (!is_obj) {
          if (for_body_reuses_frame) {
            for_body_reuses_frame = false;
          } else {
            if (!bnd_ensure_frames(&frames, &fcap, fdepth + 2U)) goto oom;
            fdepth++;
            if (pending_fn_params) {
              pending_fn_params = false;
            } else {
              frames[fdepth].count = 0;
            }
            frames[fdepth].is_fn_frame = is_fn_blk;
          }
          if (fdepth > 0 && !is_cls) {
            uint32_t blk_end = find_close(src, toks, te + 1U, k, '{', '}');
            if (blk_end <= te) {
              bnd_local_frame_t *enclosing_fn = NULL;
              for (uint32_t fi = fdepth; fi > 0; fi--) {
                if (frames[fi].is_fn_frame) { enclosing_fn = &frames[fi]; break; }
              }
              bnd_prescan_block_decls(m, src, toks, k, blk_end, &frames[fdepth], enclosing_fn, is_fn_blk, is_sloppy);
            }
          }
        }
        continue;
      }
      if (b_is_p(src, &toks[k], '}')) {
        bool was_obj = false;
        if (obj_sp > 0) { obj_sp--; if (obj_sp < nest_cap) was_obj = (obj_stack[obj_sp] == 1U); }
        bool was_arrow_body = false;
        bool had_name_frame = false;
        if (fn_brace_sp > 0) {
          fn_brace_sp--;
          if (fn_brace_sp < nest_cap && (fn_brace_stack[fn_brace_sp] & 0x10U) && this_fn_depth > 0U) this_fn_depth--;
          if (fn_brace_sp < nest_cap && (fn_brace_stack[fn_brace_sp] & 0x0FU)) {
            was_arrow_body = ((fn_brace_stack[fn_brace_sp] & 0x0FU) == 2U);
            had_name_frame = ((fn_brace_stack[fn_brace_sp] & 0x0FU) == 3U);
            if (fn_depth > 0) fn_depth--;
          }
        }
        /* Concise bodies that began inside the braces end first, then the block's own frame. */
        bnd_arrow_leave_bracket(&arrows, BND_NEST(), &fdepth);
        if (!was_obj && fdepth > 0) fdepth--;
        if (had_name_frame && fdepth > 0) fdepth--; /* the frame of the class expression's own name */
        if (was_arrow_body) bnd_arrow_end_tail(&arrows, BND_NEST(), &fdepth);
        continue;
      }

      if (toks[k].kind != BT_IDENT || (toks[k].flags & BTF_PROP_ACCESS)) continue;

      /* `catch (...) { ... }` binds a lexical block parameter frame without creating a function scope */
      if (b_tok_eq(src, &toks[k], "catch", 5U) &&
          !(obj_sp > 0 && obj_sp <= nest_cap && (obj_stack[obj_sp - 1U] == 1U || obj_stack[obj_sp - 1U] == 2U))) {
        if (k + 1U <= te && b_is_p(src, &toks[k + 1U], '(')) catch_params_open = k + 1U;
        continue;
      }

      /* `break <label>` / `continue <label>`: the label is in the label namespace, never a value reference */
      if ((b_tok_eq(src, &toks[k], "break", 5U) || b_tok_eq(src, &toks[k], "continue", 8U)) &&
          !(obj_sp > 0 && obj_sp <= nest_cap && (obj_stack[obj_sp - 1U] == 1U || obj_stack[obj_sp - 1U] == 2U))) {
        if (k + 1U <= te && !(toks[k + 1U].flags & BTF_HAD_NL) && toks[k + 1U].kind == BT_IDENT) {
          k++;
        }
        continue;
      }

      /* `for` / `for await` header tracking for contextual `of` keyword */
      if (b_tok_eq(src, &toks[k], "for", 3U)) {
        /* In a member list, for(...) is a method with its own parameter frame. */
        pending_for_paren = !(obj_sp && (obj_stack[obj_sp - 1U] == 1U || obj_stack[obj_sp - 1U] == 2U));
        continue;
      }
      if (pending_for_paren && !b_tok_eq(src, &toks[k], "await", 5U)) {
        pending_for_paren = false;
      }
      if (for_paren_depth == 1U && !seen_for_of_kw && b_tok_eq(src, &toks[k], "of", 2U) && k > ts) {
        const bnd_tok_t *prev = &toks[k - 1U];
        if (b_is_p(src, prev, ']') || b_is_p(src, prev, '}') ||
            (prev->kind == BT_IDENT &&
             !b_tok_eq(src, prev, "in", 2U) && !b_tok_eq(src, prev, "typeof", 6U) &&
             !b_tok_eq(src, prev, "void", 4U) && !b_tok_eq(src, prev, "new", 3U) &&
             !b_tok_eq(src, prev, "await", 5U) && !b_tok_eq(src, prev, "yield", 5U) &&
             !b_tok_eq(src, prev, "delete", 6U))) {
          seen_for_of_kw = true;
          continue;
        }
      }

      /* Contextual `async` keyword before `function` or arrow expression (`async () =>`, `async x =>`) */
      if (b_tok_eq(src, &toks[k], "async", 5U) && k + 1U <= te && !(toks[k + 1U].flags & BTF_HAD_NL)) {
        if (b_tok_eq(src, &toks[k + 1U], "function", 8U)) continue;
        if (toks[k + 1U].kind == BT_IDENT && k + 2U <= te &&
            toks[k + 2U].kind == BT_PUNCT && toks[k + 2U].len == 2U &&
            src[toks[k + 2U].start] == '=' && src[toks[k + 2U].start + 1U] == '>') {
          continue;
        }
        if (b_is_p(src, &toks[k + 1U], '(')) {
          uint32_t cp = find_close(src, toks, te + 1U, k + 1U, '(', ')');
          if (cp + 1U <= te && toks[cp + 1U].kind == BT_PUNCT && toks[cp + 1U].len == 2U &&
              src[toks[cp + 1U].start] == '=' && src[toks[cp + 1U].start + 1U] == '>') {
            continue;
          }
        }
      }

      /* Class bodies (`class C { ... }`) are non-TLA scopes (methods/static blocks handled inside) */
      /* The keyword is followed by the class name, `extends` or the body; anything else (`{ class: 1 }`,
       * a member named `class`) is a property name. */
      if (b_tok_eq(src, &toks[k], "class", 5U) && k + 1U <= te &&
          (toks[k + 1U].kind == BT_IDENT || b_is_p(src, &toks[k + 1U], '{'))) {
        pending_fn_brace = true;
        bool has_name_frame = false;
        if (toks[k + 1U].kind == BT_IDENT && !b_tok_eq(src, &toks[k + 1U], "extends", 7U)) {
          /* No declaration stands directly in a parameter list. */
          const bool is_cls_expr = bnd_kw_begins_expression(src, toks, ts, k) ||
            (arrows.params_sp > 0U && fdepth == arrows.params[arrows.params_sp - 1U].saved_fdepth + 1U);
          const uint64_t ch = bnd_fnv1a(src + toks[k + 1U].start, toks[k + 1U].len);
          if (is_cls_expr && (fdepth > 0 || find_decl_by_name_h(m, &decl_ht, src, toks[k + 1U].start, toks[k + 1U].len, ch) < 0)) {
            /* A named class expression binds its name inside itself only (heritage and body), never in
             * the scope around it (Sol R2 #4). Its frame is entered here and left with the class body.
             * A top-level `var X = class X {}` stays as it was, like the function expression below. */
            if (!bnd_ensure_frames(&frames, &fcap, fdepth + 2U)) goto oom;
            fdepth++;
            frames[fdepth].count = 0;
            frames[fdepth].is_fn_frame = false;
            bnd_frame_add(m, &frames[fdepth], ch);
            has_name_frame = true;
            k++;
          } else if (fdepth > 0) {
            /* A declaration (an expression only at the top level, see above, never reaches this). */
            bnd_note_inner_name(m, ch);
            bnd_frame_add(m, &frames[fdepth], ch);
            k++;
          }
        }
        if (pending_class_bodies < nest_cap) cls_named_stack[pending_class_bodies] = has_name_frame ? 1U : 0U;
        pending_class_bodies++;
        continue;
      }

      /* Top-level `await`: outside every function, arrow and class body (but inside a computed member
       * key that runs at the top level, see `tla_fn_depth`). `await` is a reserved word in a module, so
       * there it is the operator unless it names a property: after `.` (skipped above) or as a key or
       * method name of an object literal. No parameter list may await (outside the functions nested in
       * it), so inside one the word can only be such a name. */
      if (b_tok_eq(src, &toks[k], "await", 5U) && arrows.concise_sp == 0U && arrows.params_sp == 0U &&
          fn_depth == tla_fn_depth) {
        bool is_obj_key = (k + 1U <= te && b_is_p(src, &toks[k + 1U], ':')) ||
                          (obj_sp > 0 && obj_sp <= nest_cap && obj_stack[obj_sp - 1U] == 1U &&
                           b_is_obj_prop_or_method_key(src, toks, ts, k, te + 1U));
        if (!is_obj_key) {
          m->has_tla = true;
          st->has_tla = true;
        }
      }

      /* Dynamic `import('...')` */
      if (!(toks[k].flags & BTF_PROP_ACCESS) && b_tok_eq(src, &toks[k], "import", 6U) && k + 3U <= te &&
          b_is_p(src, &toks[k + 1U], '(') &&
          (toks[k + 2U].kind == BT_STRING ||
           (toks[k + 2U].kind == BT_TEMPLATE && toks[k + 2U].len >= 2U &&
            src[toks[k + 2U].start] == '`' && src[toks[k + 2U].start + toks[k + 2U].len - 1U] == '`')) &&
          (b_is_p(src, &toks[k + 3U], ')') || b_is_p(src, &toks[k + 3U], ','))) {
        uint32_t close = find_close(src, toks, te + 1U, k + 1U, '(', ')');
        if (close > te) continue;
        char *spec = unquote_str(src, &toks[k + 2U]);
        mod_add_req(m, BND_REQ_DYNAMIC_IMPORT, spec, toks[k].start,
                    toks[close].start + toks[close].len,
                    toks[k + 2U].start, toks[k + 2U].start + toks[k + 2U].len);
        free(spec);
        /* Continue scanning options for references and nested imports. */
        if (close == k + 3U) k = close;
        continue;
      }

      /* Detect `eval` or `with` */
      if (b_tok_eq(src, &toks[k], "eval", 4U) || b_tok_eq(src, &toks[k], "with", 4U)) {
        m->has_eval_or_with = true;
        /* A direct `eval(...)` reads any name in scope, including import bindings, by its spelling. */
        /* `(eval)(...)` and `((eval))(...)` are direct too: a parenthesized name is still a reference to it. */
        uint32_t ev_close = 0U, ev_open = 0U;
        while (k + ev_close + 1U <= te && b_is_p(src, &toks[k + ev_close + 1U], ')')) ev_close++;
        while (ev_open < k - ts && b_is_p(src, &toks[k - ev_open - 1U], '(')) ev_open++;
        const bool paren_call = ev_close > 0U && ev_open >= ev_close && k + ev_close + 1U <= te &&
                                b_is_p(src, &toks[k + ev_close + 1U], '(');
        if (paren_call && toks[k].len == 4U && src[toks[k].start] == 'e' && !(toks[k].flags & BTF_PROP_ACCESS)) {
          m->has_direct_eval = true;
          if (this_fn_depth == 0U) b_note_top_eval(m, src, toks, k + ev_close + 1U, te);
        } else if (toks[k].len == 4U && src[toks[k].start] == 'e' && !(toks[k].flags & BTF_PROP_ACCESS) && k < te &&
            b_is_p(src, &toks[k + 1U], '(')) {
          const uint8_t ctx = (obj_sp > 0 && obj_sp <= nest_cap) ? obj_stack[obj_sp - 1U] : 0U;
          const bnd_tok_t *pv = k > ts ? &toks[k - 1U] : NULL;
          /* not `function eval(`, nor a method `eval(){}` of an object literal or a class body */
          const bool is_name = pv && pv->kind == BT_IDENT && b_tok_eq(src, pv, "function", 8U);
          const bool is_obj_method = ctx == 1U && b_is_obj_prop_or_method_key(src, toks, ts, k, te + 1U);
          const bool is_cls_method = ctx == 2U && pv &&
            (b_is_p(src, pv, '{') || b_is_p(src, pv, ';') || b_is_p(src, pv, '}') || b_is_p(src, pv, '*') ||
             (pv->kind == BT_IDENT && (b_tok_eq(src, pv, "static", 6U) || b_tok_eq(src, pv, "async", 5U) ||
                                       b_tok_eq(src, pv, "get", 3U) || b_tok_eq(src, pv, "set", 3U))));
          if (!is_name && !is_obj_method && !is_cls_method) {
            m->has_direct_eval = true;
            if (this_fn_depth == 0U) b_note_top_eval(m, src, toks, k + 1U, te);
          }
        }
      }

      /* Collect inner function parameter names & inner local declarations so they shadow top-level names */
      if (b_tok_eq(src, &toks[k], "function", 8U)) {
        uint32_t pk_before = k;
        /* `async` modifies `function` only on the same line: `q = async <newline> function x() {}` is the
         * identifier `async`, then a declaration. */
        if (pk_before > ts && b_tok_eq(src, &toks[pk_before - 1U], "async", 5U) && !(toks[k].flags & BTF_HAD_NL) &&
            !(toks[pk_before - 1U].flags & BTF_PROP_ACCESS)) pk_before--;
        /* No declaration stands directly in a parameter list. */
        const bool is_fn_expr = bnd_kw_begins_expression(src, toks, ts, pk_before) ||
          (arrows.params_sp > 0U && fdepth == arrows.params[arrows.params_sp - 1U].saved_fdepth + 1U);
        uint32_t j = k + 1U;
        if (j <= te && b_is_p(src, &toks[j], '*')) j++;
        uint64_t fn_expr_name_h = 0;
        if (j <= te && toks[j].kind == BT_IDENT) {
          const uint64_t fh = bnd_fnv1a(src + toks[j].start, toks[j].len);
          if (is_fn_expr && (fdepth > 0 || find_decl_by_name_h(m, &decl_ht, src, toks[j].start, toks[j].len, fh) < 0)) {
            /* A named function expression binds its name inside itself only, never in the scope around
             * it (Sol R2 #4): also at the top level of a statement, where no frame surrounds it. The one
             * exception stays as it was: a top-level `var X = function X() {}` whose name is a top-level
             * declaration of the module too. Both names hold the same function, the references inside
             * keep resolving to the declaration, and the declaration is not renamed away from them. */
            bnd_note_inner_name(m, fh);
            fn_expr_name_h = fh;
          } else if (!is_fn_expr && fdepth > 0) {
            bnd_note_inner_name(m, fh);
            bnd_frame_add(m, &frames[fdepth], fh);
          }
          j++;
        }
        if (j <= te && b_is_p(src, &toks[j], '(') && find_close(src, toks, te + 1U, j, '(', ')') <= te) {
          /* The `(` handler enters the parameter scope (with the self-name of a function expression). */
          fn_params_open = j;
          fn_params_self_h = fn_expr_name_h;
          k = j - 1U;
        }
        continue;
      }

      /* Inner `const`/`let`/`var` binding (also marks destructuring property keys even when pre-scanned) */
      if (fdepth > 0 && (b_tok_eq(src, &toks[k], "const", 5U) ||
                         b_tok_eq(src, &toks[k], "let", 3U) ||
                         b_tok_eq(src, &toks[k], "var", 3U))) {
        if (k + 1U <= te) {
          bnd_local_frame_t *tf = &frames[fdepth];
          if (b_tok_eq(src, &toks[k], "var", 3U)) {
            tf = NULL;
            for (uint32_t fi = fdepth; fi > 0; fi--) {
              if (frames[fi].is_fn_frame) { tf = &frames[fi]; break; }
            }
          }
          if (tf) bnd_collect_decl_list_to_frame(m, src, toks, k + 1U, te, tf);
        }
        continue;
      }

      /* Skip single-identifier arrow parameter `x => ...` */
      if (k + 1U <= te && toks[k + 1U].kind == BT_PUNCT && toks[k + 1U].len == 2U &&
          src[toks[k + 1U].start] == '=' && src[toks[k + 1U].start + 1U] == '>') {
        continue;
      }

      /* Check if shadowed by an inner local frame */
      uint64_t ih = bnd_fnv1a(src + toks[k].start, toks[k].len);
      bool shadowed = false;
      for (uint32_t f = fdepth; f > 0; f--) {
        for (uint32_t fi = 0; fi < frames[f].count; fi++) {
          if (frames[f].names[fi] == ih) { shadowed = true; break; }
        }
        if (shadowed) break;
      }
      if (shadowed) continue;

      /* Object literal key `{ key: val }` vs shorthand `{ key }`, plus contextual method modifiers
       * (`get`/`set`/`async`/`static` before ident/string/number/`[`/`*` in object or class bodies) */
      bool is_shorthand = false;
      const bnd_tok_t *mprev = k > ts ? &toks[k - 1U] : NULL;
      /* `*` stands before a member name only in a generator method, `*name(...) {`. Elsewhere in an object or class
       * body it multiplies (`area = W * H`), and the name behind it is a reference. */
      const bool after_gen_star = mprev && b_is_p(src, mprev, '*') && obj_sp > 0 && obj_sp <= nest_cap &&
        (obj_stack[obj_sp - 1U] == 1U || obj_stack[obj_sp - 1U] == 2U) && k + 1U <= te && b_is_p(src, &toks[k + 1U], '(');
      bool is_gen_name = false;
      if (after_gen_star) {
        const uint32_t gcp = find_close(src, toks, te + 1U, k + 1U, '(', ')');
        is_gen_name = gcp + 1U <= te && b_is_p(src, &toks[gcp + 1U], '{');
      }
      bool at_member_start = is_gen_name ||
        (mprev && (b_is_p(src, mprev, '{') || b_is_p(src, mprev, ',') ||
                   b_is_p(src, mprev, ';') || b_is_p(src, mprev, '}') ||
                   (mprev->kind == BT_IDENT &&
                    (b_tok_eq(src, mprev, "get", 3U) || b_tok_eq(src, mprev, "set", 3U) ||
                     b_tok_eq(src, mprev, "async", 5U) || b_tok_eq(src, mprev, "static", 6U)))));
      /* The token before still waits for an operand: every operator, an opening bracket, and `${`. */
      bool prev_continues_expr = mprev &&
        ((mprev->kind == BT_PUNCT && !b_is_p(src, mprev, ';') && !b_is_p(src, mprev, '{') && !b_is_p(src, mprev, '}') &&
          !b_is_p(src, mprev, ')') && !b_is_p(src, mprev, ']') &&
          !b_tok_eq(src, mprev, "++", 2U) && !b_tok_eq(src, mprev, "--", 2U)) ||
         (mprev->kind == BT_TEMPLATE && mprev->len >= 2U && src[mprev->start + mprev->len - 1U] == '{') ||
         (mprev->kind == BT_IDENT && !(mprev->flags & BTF_PROP_ACCESS) &&
          (b_tok_eq(src, mprev, "new", 3U) || b_tok_eq(src, mprev, "typeof", 6U) || b_tok_eq(src, mprev, "void", 4U) ||
           b_tok_eq(src, mprev, "await", 5U) || b_tok_eq(src, mprev, "in", 2U) || b_tok_eq(src, mprev, "instanceof", 10U))));
      bool in_cls_nl = (obj_sp > 0 && obj_sp <= nest_cap && obj_stack[obj_sp - 1U] == 2U &&
                        (toks[k].flags & BTF_HAD_NL) && !prev_continues_expr);
      if ((at_member_start || in_cls_nl) && k + 1U <= te) {
        if ((b_tok_eq(src, &toks[k], "get", 3U) || b_tok_eq(src, &toks[k], "set", 3U) ||
             b_tok_eq(src, &toks[k], "async", 5U) || b_tok_eq(src, &toks[k], "static", 6U)) &&
            (toks[k + 1U].kind == BT_IDENT || toks[k + 1U].kind == BT_STRING ||
             toks[k + 1U].kind == BT_NUMBER || b_is_p(src, &toks[k + 1U], '[') ||
             b_is_p(src, &toks[k + 1U], '*'))) {
          continue;
        }
      }
      if (obj_sp > 0 && obj_sp <= nest_cap && obj_stack[obj_sp - 1U] == 1U) {
        if (b_is_obj_prop_or_method_key(src, toks, ts, k, te + 1U)) continue;
        bool at_prop = (k > ts && (b_is_p(src, &toks[k - 1U], '{') || b_is_p(src, &toks[k - 1U], ',')));
        if (at_prop && k + 1U <= te) {
          if (b_is_p(src, &toks[k + 1U], ',') || b_is_p(src, &toks[k + 1U], '}') ||
              b_is_p(src, &toks[k + 1U], '=')) is_shorthand = true;
        }
      } else if (obj_sp > 0 && obj_sp <= nest_cap && obj_stack[obj_sp - 1U] == 2U &&
                 (at_member_start || in_cls_nl) &&
                 (k == te || b_is_p(src, &toks[k + 1U], '=') || b_is_p(src, &toks[k + 1U], ';') ||
                  b_is_p(src, &toks[k + 1U], '}') || (toks[k + 1U].flags & BTF_HAD_NL))) {
        /* Class field property name (`class C { match = match; }` — never rename the field key!) */
        continue;
      } else if ((at_member_start || in_cls_nl) && k + 1U <= te && b_is_p(src, &toks[k + 1U], '(')) {
        /* Class method declaration `foo(...) { ... }` (not a call expression!) */
        uint32_t cp = find_close(src, toks, te + 1U, k + 1U, '(', ')');
        if (cp + 1U <= te && b_is_p(src, &toks[cp + 1U], '{')) continue;
      }

      /* Statement label `label: ...` (distinct from ternary `cond ? a : b` and `case x:`) */
      if (k + 1U <= te && b_is_p(src, &toks[k + 1U], ':') &&
          !(obj_sp > 0 && obj_sp <= nest_cap && obj_stack[obj_sp - 1U] == 1U)) {
        const bnd_tok_t *prev_lbl = k > ts ? &toks[k - 1U] : NULL;
        bool is_val_colon = bnd_colon_is_conditional_from(src, toks, ts, k + 1U, true) ||
                            (prev_lbl && b_is_p(src, prev_lbl, ':')
                               ? bnd_colon_is_conditional_from(src, toks, ts, k - 1U, false)
                               : bnd_kw_begins_expression(src, toks, ts, k));
        if (!is_val_colon) continue;
      }

      /* Free `require('...')` detection (skip `require.resolve`, skip shadowed/declared `require`, skip explicit ESM) */
      if (!is_explicit_esm && b_tok_eq(src, &toks[k], "require", 7U) &&
          find_decl_by_name_h(m, &decl_ht, src, toks[k].start, toks[k].len, ih) < 0 &&
          find_import_by_local_h(m, &imp_ht, src, toks[k].start, toks[k].len, ih) < 0) {
        if (k + 3U <= te && b_is_p(src, &toks[k + 1U], '(') &&
            toks[k + 2U].kind == BT_STRING && (b_is_p(src, &toks[k + 3U], ')') ||
             (k + 4U <= te && b_is_p(src, &toks[k + 3U], ',') && b_is_p(src, &toks[k + 4U], ')')))) {
          uint32_t close = k + (b_is_p(src, &toks[k + 3U], ',') ? 4U : 3U);
          m->is_cjs = true;
          char *spec = unquote_str(src, &toks[k + 2U]);
          mod_add_req(m, BND_REQ_REQUIRE, spec, toks[k].start,
                      toks[close].start + toks[close].len,
                      toks[k + 2U].start, toks[k + 2U].start + toks[k + 2U].len);
          free(spec);
          k = close;
          continue;
        }
      }

      /* CJS `module.exports`, `module["exports"]` or `exports.foo` detection */
      if (!is_explicit_esm && b_tok_eq(src, &toks[k], "module", 6U) && k + 2U <= te) {
        const bnd_tok_t *key = &toks[k + 2U];
        bool dotted = b_is_p(src, &toks[k + 1U], '.') && b_tok_eq(src, key, "exports", 7U);
        bool indexed = b_is_p(src, &toks[k + 1U], '[') && k + 3U <= te && b_is_p(src, &toks[k + 3U], ']') &&
                       (b_tok_eq(src, key, "'exports'", 9U) || b_tok_eq(src, key, "\"exports\"", 9U)) &&
                       find_decl_by_name_h(m, &decl_ht, src, toks[k].start, toks[k].len, ih) < 0;
        if (dotted || indexed) {
          m->is_cjs = true;
          continue;
        }
      }
      if (!is_explicit_esm && b_tok_eq(src, &toks[k], "exports", 7U) &&
          find_decl_by_name_h(m, &decl_ht, src, toks[k].start, toks[k].len, ih) < 0 &&
          find_import_by_local_h(m, &imp_ht, src, toks[k].start, toks[k].len, ih) < 0 &&
          ((k + 1U <= te && b_is_p(src, &toks[k + 1U], '.')) ||
           !(toks[k].flags & BTF_DECL_NAME))) {
        m->is_cjs = true;
        continue;
      }

      /* O(1) declaration name skip */
      if (toks[k].flags & BTF_DECL_NAME) continue;

      /* Resolve against top-level imports or declarations (O(1) hash index!) */
      uint32_t pflags = b_ref_prev_flags(src, toks, ts, k);
      /* Inside a template substitution: how many brackets lie between the reference and the `}` that ends
       * the substitution. Nothing outside it can be an assignment target holding the reference. */
      if (tmpl_depth > 0U && tmpl_depth <= BND_TMPL_OPEN_CAP && obj_sp >= tmpl_open_obj_sp[tmpl_depth - 1U]) {
        uint32_t rel = obj_sp - tmpl_open_obj_sp[tmpl_depth - 1U];
        if (rel < BND_REF_TMPL_REL_MASK) pflags |= (rel + 1U) << BND_REF_TMPL_REL_SHIFT;
      }
      int32_t imp_i = find_import_by_local_h(m, &imp_ht, src, toks[k].start, toks[k].len, ih);
      if (imp_i >= 0) {
        uint32_t rflags = BND_REF_IS_IMPORT | (is_shorthand ? BND_REF_SHORTHAND : 0U) | pflags;
        /* Detect `ns.f()` method call to preserve `this` (Astra Must Fix #3) */
        if (m->imports[imp_i].is_namespace && k + 3U <= te &&
            b_is_p(src, &toks[k + 1U], '.') && toks[k + 2U].kind == BT_IDENT &&
            b_is_p(src, &toks[k + 3U], '(')) {
          rflags |= BND_REF_NS_CALL;
        }
        if (mod_add_ref(m, toks[k].start, toks[k].len, stmt_idx, (uint32_t)imp_i, rflags) < 0 ||
            !stmt_add_ref_import(st, (uint32_t)imp_i, imp_gen, cur_gen)) goto oom;
        continue;
      }

      int32_t dec_i = find_decl_by_name_h(m, &decl_ht, src, toks[k].start, toks[k].len, ih);
      if (dec_i >= 0) {
        uint32_t rflags = (is_shorthand ? BND_REF_SHORTHAND : 0U) | pflags;
        if (mod_add_ref(m, toks[k].start, toks[k].len, stmt_idx, (uint32_t)dec_i, rflags) < 0 ||
            !stmt_add_ref_decl(st, (uint32_t)dec_i, decl_gen, cur_gen)) goto oom;
        continue;
      }

      if (b_tok_eq(src, &toks[k], "arguments", 9U)) {
        const bnd_tok_t *prev = k > ts ? &toks[k - 1U] : NULL;
        if (prev && !(toks[k].flags & BTF_HAD_NL) &&
            (b_tok_eq(src, prev, "break", 5U) || b_tok_eq(src, prev, "continue", 8U))) continue;
        if (k < te && b_is_p(src, &toks[k + 1U], ':')) {
          /* A labelled statement can start here only if no preceding operator takes this name. */
          bool operand = prev && b_is_p(src, prev, ':') ? bnd_colon_is_conditional(src, toks, ts, k - 1U) :
                         bnd_kw_begins_expression(src, toks, ts, k);
          if (!operand) continue;
        }
        uint32_t flags = BND_REF_FREE_ARGUMENTS | (is_shorthand ? BND_REF_SHORTHAND : 0U);
        const bnd_tok_t *op = bnd_arguments_typeof_operator(src, toks, ts, k, te);
        if (op) {
          if (mod_add_ref(m, op->start, op->len, stmt_idx, UINT32_MAX,
                          BND_REF_FREE_ARGUMENTS | BND_REF_ARGUMENTS_TYPEOF_OPERATOR) < 0) goto oom;
          flags |= BND_REF_TYPEOF_ARGUMENTS;
        }
        if (mod_add_ref(m, toks[k].start, toks[k].len, stmt_idx, UINT32_MAX, flags) < 0) goto oom;
      }

      /* Unbound global identifier: record so scope hoisting never collides with it */
      bnd_note_inner_name(m, ih);
    }
    #undef BND_NEST
    #undef BND_TMPL_OPEN_CAP
    if (m->parse_failed) goto oom; /* a pattern stack could not grow (`bnd_collect_pat_to_frame`) */
    fdepth = 0;
    obj_sp = 0;
    fn_brace_sp = 0;
    fn_depth = 0;
    this_fn_depth = 0;
  }
  if (m->parse_failed) goto oom;

  if (!m->is_cjs && m->path && !m->has_esm && m->import_count == 0U && m->export_count == 0U) {
    bool has_imp_req = false;
    for (uint32_t rq_i = 0; rq_i < m->req_count; rq_i++) {
      if (m->reqs[rq_i].kind == BND_REQ_IMPORT || m->reqs[rq_i].kind == BND_REQ_REEXPORT) { has_imp_req = true; break; }
    }
    size_t plen = strlen(m->path);
    if (!has_imp_req && plen >= 4U && (strcmp(m->path + plen - 4U, ".cjs") == 0 || strcmp(m->path + plen - 4U, ".cts") == 0)) {
      m->is_cjs = true;
    }
  }

  if (decl_gen && decl_gen != decl_gen_stk) free(decl_gen);
  if (imp_gen && imp_gen != imp_gen_stk) free(imp_gen);
  free(decl_ht.slots);
  free(imp_ht.slots);
  for (uint32_t f = 0; f < fcap; f++) free(frames[f].names);
  free(frames);
  free(arrows.params);
  free(arrows.concise);
  free(obj_stack);
  free(fn_brace_stack);
  free(cls_named_stack);
  free(for_lex_close_stk);
  free(spans);
  free(toks);
  return true;

oom:
  if (decl_gen && decl_gen != decl_gen_stk) free(decl_gen);
  if (imp_gen && imp_gen != imp_gen_stk) free(imp_gen);
  free(decl_ht.slots);
  free(imp_ht.slots);
  for (uint32_t f = 0; f < fcap; f++) free(frames[f].names);
  free(frames);
  free(arrows.params);
  free(arrows.concise);
  free(obj_stack);
  free(fn_brace_stack);
  free(cls_named_stack);
  free(for_lex_close_stk);
  free(spans);
  free(toks);
  m->parse_failed = true;
  m->parse_error = bnd_strdup("Out of memory while parsing module");
  return false;
}

/* -------------------------------------------------------------------------
 * Static export names of a CommonJS module, as Node's cjs-module-lexer reads them
 * ------------------------------------------------------------------------- */

void bnd_cjs_names_free(bnd_cjs_names_t *n) {
  if (!n) return;
  for (uint32_t i = 0; i < n->count; i++) free(n->names[i]);
  free(n->names);
  free(n->reexport_starts);
  memset(n, 0, sizeof(*n));
}

static void cjs_names_add(bnd_cjs_names_t *out, char *name) {
  if (!name) { out->oom = true; return; }
  for (uint32_t i = 0; i < out->count; i++) {
    if (strcmp(out->names[i], name) == 0) { free(name); return; }
  }
  if (out->count >= out->cap) {
    uint32_t nc = out->cap ? out->cap * 2U : 8U;
    char **na = (char **)realloc(out->names, (size_t)nc * sizeof(char *));
    if (!na) { free(name); out->oom = true; return; }
    out->names = na;
    out->cap = nc;
  }
  out->names[out->count++] = name;
}

/* First position of the ascending `list[0..n)` whose value is not below `v`, or `n`. */
static uint32_t b_u32_lower_bound(_array const uint32_t *list, uint32_t n, uint32_t v)
  _requires(list._length >= n)
  _ensures(return <= n)
  _ensures((return > 0U && return <= n) ==> list[return - 1U] < v)
  _ensures(return < n ==> list[return] >= v)
{
  uint32_t lo = 0, hi = n;
  while (lo < hi)
    _invariant(_live(lo) && _live(hi) && lo <= hi && hi <= n && list._length >= n)
    _invariant((lo > 0U && lo <= n) ==> list[lo - 1U] < v)
    _invariant(hi < n ==> list[hi] >= v)
    _decreases(hi - lo)
  {
    const uint32_t mid = lo + (hi - lo) / 2U;
    if (list[mid] < v) lo = mid + 1U;
    else hi = mid;
  }
  return lo;
}

/* Was the identifier at `start` written with a Unicode escape? */
static bool cjs_ident_was_escaped(const bnd_mod_t *m, uint32_t start) {
  const uint32_t at = b_u32_lower_bound(m->esc_ident_starts, m->esc_ident_count, start);
  return at < m->esc_ident_count && m->esc_ident_starts[at] == start;
}

/* The kind that bnd_scan_cjs_export_names gives an identifier written with an escape. */
#define CJS_TOK_ESCAPED ((uint16_t)0xFFFFU)

static void cjs_names_add_tok(bnd_cjs_names_t *out, const uint8_t *src, const bnd_tok_t *t) {
  if (t->kind == BT_STRING) { cjs_names_add(out, unquote_str(src, t)); return; }
  /* Node's lexer does not read a name written with an escape (`exports.\u0061 = 1`): no static name. */
  if (out->mod && cjs_ident_was_escaped(out->mod, t->start)) return;
  char *s = (char *)malloc((size_t)t->len + 1U);
  if (s) { memcpy(s, src + t->start, t->len); s[t->len] = '\0'; }
  cjs_names_add(out, s);
}

static void cjs_names_add_reexport(bnd_cjs_names_t *out, uint32_t require_start) {
  if (out->reexport_count >= out->reexport_cap) {
    uint32_t nc = out->reexport_cap ? out->reexport_cap * 2U : 4U;
    uint32_t *na = (uint32_t *)realloc(out->reexport_starts, (size_t)nc * sizeof(uint32_t));
    if (!na) { out->oom = true; return; }
    out->reexport_starts = na;
    out->reexport_cap = nc;
  }
  out->reexport_starts[out->reexport_count++] = require_start;
}

static inline bool cjs_tok_is(const uint8_t *src, const bnd_tok_t *toks, uint32_t n, uint32_t i, const char *lit) {
  return i < n && (toks[i].kind == BT_PUNCT || toks[i].kind == BT_IDENT) &&
         b_tok_eq(src, &toks[i], lit, (uint32_t)strlen(lit));
}

static inline bool cjs_tok_kind(_array const bnd_tok_t *toks, uint32_t n, uint32_t i, uint16_t kind)
  _requires(toks._length >= n)
  _ensures(return == (i < n && toks[i].kind == kind))
{
  return i < n && toks[i].kind == kind;
}

/* `require("x")` at `i` (four tokens). */
static bool cjs_is_require_call(const uint8_t *src, const bnd_tok_t *toks, uint32_t n, uint32_t i) {
  return cjs_tok_is(src, toks, n, i, "require") && cjs_tok_is(src, toks, n, i + 1U, "(") &&
         cjs_tok_kind(toks, n, i + 2U, BT_STRING) && cjs_tok_is(src, toks, n, i + 3U, ")");
}

/* `exports` or `module.exports` at `i`, not a property (`o.exports`): the index after it, or 0. */
static uint32_t cjs_exports_ref_end(const uint8_t *src, const bnd_tok_t *toks, uint32_t n, uint32_t i) {
  if (i > 0U && (cjs_tok_is(src, toks, n, i - 1U, ".") || cjs_tok_is(src, toks, n, i - 1U, "?."))) return 0U;
  if (cjs_tok_is(src, toks, n, i, "exports") && toks[i].kind == BT_IDENT) return i + 1U;
  if (cjs_tok_is(src, toks, n, i, "module") && toks[i].kind == BT_IDENT && cjs_tok_is(src, toks, n, i + 1U, ".") &&
      cjs_tok_is(src, toks, n, i + 2U, "exports")) return i + 3U;
  return 0U;
}

/* The descriptor of `Object.defineProperty(exports, "a", <descriptor>)` from its `{` at `i`, in the forms the
 * lexer reads: `{ [enumerable: true,] value: ...` or `{ [enumerable: true,] get[: function [name]]() { return
 * a[.b | ["b"]][;] }[,] })`. */
static bool cjs_descriptor_is_readable(const uint8_t *src, const bnd_tok_t *toks, uint32_t n, uint32_t i) {
  if (!cjs_tok_is(src, toks, n, i, "{")) return false;
  i++;
  if (cjs_tok_is(src, toks, n, i, "enumerable")) {
    if (!cjs_tok_is(src, toks, n, i + 1U, ":") || !cjs_tok_is(src, toks, n, i + 2U, "true") ||
        !cjs_tok_is(src, toks, n, i + 3U, ",")) return false;
    i += 4U;
  }
  if (cjs_tok_is(src, toks, n, i, "value")) return cjs_tok_is(src, toks, n, i + 1U, ":");
  if (!cjs_tok_is(src, toks, n, i, "get")) return false;
  i++;
  if (cjs_tok_is(src, toks, n, i, ":")) {
    if (!cjs_tok_is(src, toks, n, i + 1U, "function")) return false;
    i += 2U;
    if (cjs_tok_kind(toks, n, i, BT_IDENT)) i++;
  }
  if (!cjs_tok_is(src, toks, n, i, "(") || !cjs_tok_is(src, toks, n, i + 1U, ")") || !cjs_tok_is(src, toks, n, i + 2U, "{") ||
      !cjs_tok_is(src, toks, n, i + 3U, "return") || !cjs_tok_kind(toks, n, i + 4U, BT_IDENT)) return false;
  i += 5U;
  if (cjs_tok_is(src, toks, n, i, ".")) {
    if (!cjs_tok_kind(toks, n, i + 1U, BT_IDENT)) return false;
    i += 2U;
  } else if (cjs_tok_is(src, toks, n, i, "[")) {
    if (!cjs_tok_kind(toks, n, i + 1U, BT_STRING) || !cjs_tok_is(src, toks, n, i + 2U, "]")) return false;
    i += 3U;
  }
  if (cjs_tok_is(src, toks, n, i, ";")) i++;
  if (!cjs_tok_is(src, toks, n, i, "}")) return false;
  i++;
  if (cjs_tok_is(src, toks, n, i, ",")) i++;
  return cjs_tok_is(src, toks, n, i, "}") && cjs_tok_is(src, toks, n, i + 1U, ")");
}

/* `module.exports = { a, b: c, "d": e, ...require("x") }` from its `{` at `i`, as the lexer reads it: the names
 * up to the first member of another form. True when every member has one of these forms. */
static bool cjs_scan_object_literal(const uint8_t *src, const bnd_tok_t *toks, uint32_t n, uint32_t i, bnd_cjs_names_t *out) {
  i++;
  for (;;) {
    if (cjs_tok_is(src, toks, n, i, "}")) return true;
    if (cjs_tok_kind(toks, n, i, BT_IDENT) || cjs_tok_kind(toks, n, i, BT_STRING)) {
      uint32_t key = i++;
      if (cjs_tok_is(src, toks, n, i, ":")) {
        if (!cjs_tok_kind(toks, n, i + 1U, BT_IDENT)) return false;
        i += 2U;
      } else if (toks[key].kind == BT_STRING) {
        return false;
      }
      cjs_names_add_tok(out, src, &toks[key]);
    } else if (cjs_tok_is(src, toks, n, i, "...") && cjs_is_require_call(src, toks, n, i + 1U)) {
      cjs_names_add_reexport(out, toks[i + 1U].start);
      i += 5U;
    } else {
      return false;
    }
    if (cjs_tok_is(src, toks, n, i, "}")) return true;
    if (!cjs_tok_is(src, toks, n, i, ",")) return false;
    i++;
  }
}

static bool cjs_tok_is_assign_op(_array const uint8_t *src, const bnd_tok_t *t)
  _requires(t->start <= src._length && t->len <= src._length - t->start)
  _ensures(return ==> (t->kind == BT_PUNCT && t->len >= 1U && src[t->start + t->len - 1U] == 61))
  _ensures((t->kind == BT_PUNCT && t->len == 1U && src[t->start] == 61) ==> return)
{
  if (t->kind != BT_PUNCT || t->len == 0U || src[t->start + t->len - 1U] != '=') return false;
  if (t->len == 1U) return true;
  /* `==`, `===`, `!=`, `!==`, `<=`, `>=` compare; `=>` does not end in `=`. */
  uint8_t c0 = src[t->start];
  if (c0 == '=' || c0 == '!') return false;
  if (t->len == 2U && (c0 == '<' || c0 == '>')) return false;
  return true;
}

void bnd_scan_cjs_export_names(const bnd_mod_t *m, bnd_cjs_names_t *out) {
  memset(out, 0, sizeof(*out));
  out->mod = m;
  if (!m->js) return;
  const uint8_t *src = m->js;
  bnd_tok_t *toks = NULL;
  uint32_t n = 0;
  if (!b_tokenize(src, m->js_len, &toks, &n)) { out->oom = true; return; }
  /* Node's lexer reads no word that is written with an escape, as a name or as part of a pattern
   * (`module.\u0065xports.a = 1`, `{ \u0062: k, a: k }`, `r\u0065quire("./x")`): such a token matches nothing here,
   * and a pattern stops at it. */
  for (uint32_t k = 0, x = 0; k < n && x < m->esc_ident_count; k++) {
    while (x < m->esc_ident_count && m->esc_ident_starts[x] < toks[k].start) x++;
    if (x < m->esc_ident_count && m->esc_ident_starts[x] == toks[k].start && toks[k].kind == BT_IDENT) toks[k].kind = CJS_TOK_ESCAPED;
  }
  for (uint32_t k = 0; k < n && !out->oom; k++) {
    if (toks[k].kind != BT_IDENT) continue;
    bool after_dot = k > 0U && (cjs_tok_is(src, toks, n, k - 1U, ".") || cjs_tok_is(src, toks, n, k - 1U, "?."));
    if (after_dot) continue;
    /* `Object.defineProperty(exports, "a", { ... })` */
    if (cjs_tok_is(src, toks, n, k, "Object") && cjs_tok_is(src, toks, n, k + 1U, ".") &&
        cjs_tok_is(src, toks, n, k + 2U, "defineProperty") && cjs_tok_is(src, toks, n, k + 3U, "(")) {
      uint32_t e = cjs_exports_ref_end(src, toks, n, k + 4U);
      if (e == 0U) continue;
      if (cjs_tok_is(src, toks, n, e, ",") && cjs_tok_kind(toks, n, e + 1U, BT_STRING) && cjs_tok_is(src, toks, n, e + 2U, ",")) {
        if (cjs_descriptor_is_readable(src, toks, n, e + 3U)) cjs_names_add_tok(out, src, &toks[e + 1U]);
        else if (!out->dynamic_reason) out->dynamic_reason = "it defines a property of exports with a descriptor whose name Node does not read";
      } else if (!out->dynamic_reason) {
        out->dynamic_reason = "it defines a property of exports whose name is computed";
      }
      k = e - 1U;
      continue;
    }
    bool is_module = cjs_tok_is(src, toks, n, k, "module");
    bool is_exports = cjs_tok_is(src, toks, n, k, "exports");
    if (!is_module && !is_exports) continue;
    if (cjs_ident_was_escaped(m, toks[k].start)) continue; /* `\u0065xports.a = 1`: Node reads no name here */
    bool after_typeof = k > 0U && cjs_tok_is(src, toks, n, k - 1U, "typeof");
    bool is_key = k > 0U && cjs_tok_is(src, toks, n, k + 1U, ":") &&
                  (cjs_tok_is(src, toks, n, k - 1U, "{") || cjs_tok_is(src, toks, n, k - 1U, ","));
    if (after_typeof || is_key) continue;
    uint32_t e = cjs_exports_ref_end(src, toks, n, k);
    if (e == 0U) {
      /* `module` itself, not `module.exports` */
      if (cjs_tok_is(src, toks, n, k + 1U, ".") &&
          (cjs_tok_kind(toks, n, k + 2U, BT_IDENT) || cjs_tok_kind(toks, n, k + 2U, CJS_TOK_ESCAPED))) { k += 2U; continue; }
      if (!out->dynamic_reason) out->dynamic_reason = "it passes module to other code";
      continue;
    }
    k = e - 1U;
    if (e >= n) continue;
    if (cjs_tok_is(src, toks, n, e, ".")) {
      if (cjs_tok_kind(toks, n, e + 1U, BT_IDENT)) {
        if (cjs_tok_is(src, toks, n, e + 2U, "=")) cjs_names_add_tok(out, src, &toks[e + 1U]);
        k = e + 1U;
      }
      continue;
    }
    if (cjs_tok_is(src, toks, n, e, "?.")) continue;
    if (cjs_tok_is(src, toks, n, e, "[")) {
      if (cjs_tok_kind(toks, n, e + 1U, BT_STRING) && cjs_tok_is(src, toks, n, e + 2U, "]")) {
        if (cjs_tok_is(src, toks, n, e + 3U, "=")) cjs_names_add_tok(out, src, &toks[e + 1U]);
        k = e + 2U;
        continue;
      }
      uint32_t close = find_close(src, toks, n, e, '[', ']');
      if (close + 1U < n && cjs_tok_is_assign_op(src, &toks[close + 1U]) && !out->dynamic_reason) {
        out->dynamic_reason = "it assigns a property of exports whose name is computed";
      }
      continue;
    }
    if (cjs_tok_is(src, toks, n, e, "=")) {
      /* `exports = ...` rebinds the parameter only (`exports = module.exports = f` goes on to `module.exports`). */
      if (is_exports) continue;
      uint32_t r = e + 1U;
      if (cjs_is_require_call(src, toks, n, r) &&
          (r + 4U >= n || cjs_tok_is(src, toks, n, r + 4U, ";") || cjs_tok_is(src, toks, n, r + 4U, "}") ||
           (toks[r + 4U].flags & BTF_HAD_NL))) {
        cjs_names_add_reexport(out, toks[r].start);
        k = r + 3U;
      } else if (cjs_tok_is(src, toks, n, r, "{")) {
        /* Node keeps the names before a member it cannot read, and so does the bundle. */
        (void)cjs_scan_object_literal(src, toks, n, r, out);
      }
      /* Any other value: Node gives an importer its `default` and the names found elsewhere only, and so does the
       * bundle (`module.exports = function () {}`, `= new Proxy(...)`). */
      continue;
    }
    if (!out->dynamic_reason) out->dynamic_reason = "it passes exports to other code";
  }
  free(toks);
}
