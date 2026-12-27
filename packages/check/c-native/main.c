#include "check.h"
#include "cache.h"
#include "json.h"
#ifndef PULSEC_LINT_ONLY
#include "v2/v2.h"
#include "v2/diag.h"
#endif
#include <stdio.h>
#include <stdlib.h>

static uint32_t script_name_bucket(_array const uint8_t *s, size_t n)
  _requires(s._length == n)
  _ensures(return < 512u)
  _ensures(n == 0 ==> return == 0u)
{
  uint32_t h = 0u;
  size_t i = 0;
  while (i < n)
    _invariant(i <= n && s._length == n && (i == 0 ==> h == 0u))
    _decreases(n - i)
  {
    h = h * 31u + (uint32_t)s[i];
    i++;
  }
  return h % 512u;
}

/* Global declarations in scripts share a scope across files. Detect
   overlaps before checking bodies, including type/value collisions. */
static void script_conflicts(Project *p) {
  typedef struct Global Global;
  struct Global {
    Module *owner;
    const char *name;
    Global *next;
  };
  Global *names[512] = {0};
  for (size_t i = 0; i < p->count; i++) {
    Module *m = p->files[i];
    if (m->is_module || m->syntax_error)
      continue;
    for (Token *t = m->tokens; t && t->kind != END; t = t->next) {
      if (!eq(t->text, "const") && !eq(t->text, "let") && !eq(t->text, "function") && !eq(t->text, "type") &&
          !eq(t->text, "interface"))
        continue;
      const char *name = t->next->text;
      Global **slot = &names[script_name_bucket((const uint8_t *)name, strlen(name))];
      for (Global *g = *slot; g; g = g->next)
        if (g->owner != m && eq(g->name, name)) {
          m->unsupported = true;
          if (!m->unsupported_reason)
            m->unsupported_reason = format(&p->arena, "conflicting global script binding '%s'", name);
          g->owner->unsupported = true;
          if (!g->owner->unsupported_reason)
            g->owner->unsupported_reason = format(&p->arena, "conflicting global script binding '%s'", name);
        }
      Global *g = NEW(&p->arena, Global);
      *g = (Global){m, name, *slot};
      *slot = g;
    }
  }
}
void run(Project *p) {
  /* Publish immutable token trees before following import edges. */
  run_phase(p, PARSE);
  for (size_t i = 0; i < p->count; i++) {
    Module *m = p->files[i];
    if (m->unsupported && !m->syntax_error && !m->unsupported_reason)
      m->unsupported_reason = "unsupported syntax in parser";
  }
  if (!p->lint)
    script_conflicts(p);
  run_phase(p, CHECK);
  for (size_t i = 0; i < p->count; i++) {
    Module *m = p->files[i];
    if (!m->unsupported || m->syntax_error || m->unsupported_reason)
      continue;
    if (m->unresolved && m->unresolved_spec) {
      unsigned line = 1, col = 1;
      if (m->source && m->unresolved_offset <= m->size) {
        for (size_t k = 0; k < m->unresolved_offset; k++) {
          if (m->source[k] == '\n') {
            line++;
            col = 1;
          } else {
            col++;
          }
        }
      }
      m->unsupported_reason = format(&p->arena, "%s:%u:%u unresolved import '%s'",
                                     m->path, line, col, m->unresolved_spec);
    } else if (m->unresolved) {
      m->unsupported_reason = "unresolved import";
    } else if (p->lint && p->typed) {
      m->unsupported_reason = "unresolved or unmodeled expression in a type-aware lint rule";
    } else if (p->lint) {
      m->unsupported_reason = "unsupported lint syntax";
    } else {
      m->unsupported_reason = "unsupported expression or type";
    }
  }
}
static void quoted(FILE *out, const char *s) {
  fputc('"', out);
  json_fragment(out, s, false);
  fputc('"', out);
}
static void report(FILE *out, bool json, const char *file, const Report *r) {
#ifndef PULSEC_LINT_ONLY
  if (json && r->diagnostic) {
    v2_emit_diag_json(out, r->diagnostic);
    return;
  }
#endif
  if (json) {
    fputc('{', out);
    if (file) {
      fputs("\"fileName\":", out);
      quoted(out, file);
      fprintf(out, ",\"line\":%u,\"column\":%u,", r->at->line, r->at->column);
    }
    if (r->rule)
      fprintf(out, "\"ruleId\":\"%s\",", r->rule);
    if (r->code)
      fprintf(out, "\"code\":%d,\"category\":\"error\",", r->code);
    fputs("\"message\":", out);
    quoted(out, r->message);
    fputc('}', out);
  } else {
    if (file)
      fprintf(out, "%s:%u:%u ", file, r->at->line, r->at->column);
    if (r->code)
      fprintf(out, "TS%d ", r->code);
    fprintf(out, "%s %s\n", r->rule ? r->rule : "", r->message);
  }
}
#ifndef PULSEC_CACHE_VERSION
#define PULSEC_CACHE_VERSION "pulsec-c-cache-3"
#endif
static uint64_t pack_module_cache_flags(bool root, bool tsx, bool declaration, bool unsupported, bool unresolved,
                                        bool disallow_import_meta, bool is_module)
  _ensures(return < 128ULL)
  _ensures((return >= 64ULL) == is_module)
  _ensures((!root && !tsx && !declaration && !unsupported && !unresolved && !disallow_import_meta && !is_module) ==> return == 0ULL)
{
  return (root ? 1ULL : 0ULL) + (tsx ? 2ULL : 0ULL) + (declaration ? 4ULL : 0ULL) +
         (unsupported ? 8ULL : 0ULL) + (unresolved ? 16ULL : 0ULL) + (disallow_import_meta ? 32ULL : 0ULL) +
         (is_module ? 64ULL : 0ULL);
}

static void compute_cache_key(Project *p, bool explicit_v2, uint8_t key[32]) {
  PulsecSha256 ctx;
  pulsec_sha256_init(&ctx);
  pulsec_sha256_str(&ctx, PULSEC_CACHE_VERSION);
  uint64_t flags =
      ((uint64_t)p->lint << 0) | ((uint64_t)p->debugger << 1) | ((uint64_t)p->floating << 2) |
      ((uint64_t)p->json << 3) | ((uint64_t)p->unsupported_config << 4) | ((uint64_t)p->skip_lib_check << 5) |
      ((uint64_t)p->no_dom << 6) | ((uint64_t)p->disposable << 7) | ((uint64_t)p->catch_any << 8) |
      ((uint64_t)p->unused_locals << 9) | ((uint64_t)p->unused_parameters << 10) | ((uint64_t)p->verbatim << 11) |
      ((uint64_t)p->isolated << 12) | ((uint64_t)p->implicit_returns << 13) | ((uint64_t)p->implicit_override << 14) |
      ((uint64_t)p->consistent_case << 15) | ((uint64_t)p->object_has_own << 16) | ((uint64_t)p->bigint_literals << 17) |
      ((uint64_t)p->iterator_helpers << 18) | ((uint64_t)p->erasable << 19) | ((uint64_t)p->reject_unreachable << 20) |
      ((uint64_t)p->reject_labels << 21) | ((uint64_t)p->async_iteration << 22) | ((uint64_t)p->segmenter << 23) |
      ((uint64_t)p->check_v2 << 24) | ((uint64_t)p->strict << 25) | ((uint64_t)p->property_init << 26) |
      ((uint64_t)p->property_init_set << 27) | ((uint64_t)p->error_cause << 28) |
      ((uint64_t)p->explicit_types << 29) | ((uint64_t)p->node_types << 30) |
      ((uint64_t)p->no_fallthrough << 31) |
      ((uint64_t)p->no_unchecked_indexed_access << 32) |
      ((uint64_t)p->exact_optional_property_types << 33) |
      ((uint64_t)p->jsx_preserve << 34) | ((uint64_t)p->await_thenable << 35) |
      ((uint64_t)p->misused_promises << 36) | ((uint64_t)p->loose_null << 37) |
      ((uint64_t)p->switch_exhaustiveness << 38) | ((uint64_t)p->unnecessary_condition << 39) |
      ((uint64_t)(p->lint && p->typed && explicit_v2) << 40) |
      /* path・util・globalsの宣言は中身をハッシュしない。判定に使うのは、対応する宣言があったかどうかだけになる。 */
      ((uint64_t)p->node_path << 41) | ((uint64_t)p->node_util << 42) | ((uint64_t)p->node_stream << 43) |
      ((uint64_t)p->force_modules << 44);
  pulsec_sha256_u64(&ctx, flags);
  pulsec_sha256_str(&ctx, p->root_dir);
  pulsec_sha256_str(&ctx, p->target);
  pulsec_sha256_str(&ctx, p->jsx_factory);
  pulsec_sha256_str(&ctx, p->jsx_fragment);
  pulsec_sha256_str(&ctx, p->jsx_import_source);
  pulsec_sha256_str(&ctx, p->node_index_path);
  pulsec_sha256_u64(&ctx, (uint64_t)p->node_index_size);
  if (p->node_index_source && p->node_index_size > 0)
    pulsec_sha256_update(&ctx, p->node_index_source, p->node_index_size);
  pulsec_sha256_str(&ctx, p->node_async_path);
  pulsec_sha256_u64(&ctx, (uint64_t)p->node_async_size);
  if (p->node_async_source && p->node_async_size > 0)
    pulsec_sha256_update(&ctx, p->node_async_source, p->node_async_size);
  pulsec_sha256_str(&ctx, p->node_undici_path);
  pulsec_sha256_u64(&ctx, (uint64_t)p->node_undici_size);
  if (p->node_undici_source && p->node_undici_size > 0)
    pulsec_sha256_update(&ctx, p->node_undici_source, p->node_undici_size);
  pulsec_sha256_u64(&ctx, (uint64_t)p->lib_count);
  for (size_t i = 0; i < p->lib_count; i++)
    pulsec_sha256_str(&ctx, p->libs ? p->libs[i] : NULL);
  pulsec_sha256_u64(&ctx, p->active_libs[0]);
  pulsec_sha256_u64(&ctx, p->active_libs[1]);
  pulsec_sha256_u64(&ctx, (uint64_t)p->count);
  for (size_t i = 0; i < p->count; i++) {
    const Module *m = p->files[i];
    pulsec_sha256_str(&ctx, m->path);
    uint64_t mf = pack_module_cache_flags(m->root, m->tsx, m->declaration, m->unsupported, m->unresolved,
                                         m->disallow_import_meta, m->is_module);
    pulsec_sha256_u64(&ctx, mf);
    pulsec_sha256_u64(&ctx, (uint64_t)m->size);
    if (m->source && m->size > 0)
      pulsec_sha256_update(&ctx, m->source, m->size);
    for (const Edge *e = m->edges; e; e = e->next) {
      pulsec_sha256_str(&ctx, e->spec);
      uint64_t edge = (uint64_t)e->reexport;
#ifndef PULSEC_LINT_ONLY
      /* v2のlintは、@types/nodeがあるときだけnode:async_hooksのimportを受け付ける。ファイルの中身では区別できない。 */
      if (p->lint && eq(e->spec, "node:async_hooks") && has_node_declarations(&p->arena, m->path))
        edge |= 2u;
#endif
      pulsec_sha256_u64(&ctx, edge);
      pulsec_sha256_str(&ctx, e->target ? e->target->path : NULL);
      pulsec_sha256_str(&ctx, e->case_path);
    }
    pulsec_sha256_u64(&ctx, UINT64_MAX);
  }
  pulsec_sha256_final(&ctx, key);
}
typedef enum { LEGACY, V2, SHADOW } Mode;
typedef struct {
  int status;
  size_t independent, unsupported, diagnostics;
} Summary;

static void release_project(Project *p) {
  for (size_t i = 0; i < p->count; i++)
    release(&p->files[i]->arena);
  release(&p->arena);
}

static bool stats_enabled(void) {
  const char *stats = getenv("PULSEC_NATIVE_STATS");
  return stats && eq(stats, "1");
}

static void emit_stats(const Project *p, int status, size_t independent, size_t unsupported, size_t count,
                       const Summary *shadow) {
  fprintf(stderr,
          "{\"Reused\":0,\"Independent\":%zu,\"Ambient\":0,\"Augmentations\":0,\"Forwarded\":0,\"Semantic\":0,"
          "\"Shared\":0,\"FullFallback\":0,\"LocalInitializers\":0,\"TypedLint\":%zu,\"SyntaxOnly\":%zu,"
          "\"Unsupported\":%zu,\"Diagnostics\":%zu",
          independent, p->typed ? independent : 0, p->lint && !p->typed ? independent : 0, unsupported, count);
  if (unsupported > 0) {
    fputs(",\"DeclineReasons\":[", stderr);
    if (p->unsupported_config) {
      quoted(stderr, p->unsupported_reason ? p->unsupported_reason : "unsupported tsconfig");
    } else {
      size_t emitted = 0;
      for (size_t i = 0; i < p->count && emitted < 8; i++) {
        const Module *m = p->files[i];
        if (p->lint && !m->root)
          continue;
        if (!m->unsupported && !m->syntax_error)
          continue;
        if (emitted++)
          fputc(',', stderr);
        const char *reason = m->unsupported_reason ? m->unsupported_reason
                           : m->syntax_error ? "parse failed" : "unsupported";
        size_t plen = strlen(m->path);
        if (!strncmp(reason, m->path, plen) && reason[plen] == ':') {
          quoted(stderr, reason);
        } else {
          fputc('"', stderr);
          json_fragment(stderr, m->path, false);
          fputs(": ", stderr);
          json_fragment(stderr, reason, false);
          fputc('"', stderr);
        }
      }
    }
    fputc(']', stderr);
  }
  if (shadow)
    fprintf(stderr, ",\"Shadow\":{\"V1Status\":%d,\"V2Status\":%d,\"V2Independent\":%zu,"
                    "\"V2Unsupported\":%zu,\"V2Diagnostics\":%zu}",
            status, shadow->status, shadow->independent, shadow->unsupported, shadow->diagnostics);
  fputs("}\n", stderr);
}

static int compute_exit_status(size_t unsupported, size_t count)
  _ensures(return == 0 || return == 1 || return == 2)
  _ensures(unsupported > 0 ==> return == 2)
  _ensures((unsupported == 0 && count > 0) ==> return == 1)
  _ensures((unsupported == 0 && count == 0) ==> return == 0)
{
  return unsupported ? 2 : count ? 1 : 0;
}

static bool cache_capture_eligible(bool has_dir, bool has_key, int error, bool unsupported_config)
  _ensures(return == (has_dir && has_key && error == 0 && !unsupported_config))
{
  return has_dir && has_key && !error && !unsupported_config;
}

static bool cache_write_eligible(bool stream_ok, size_t unsupported, int status)
  _ensures(return == (stream_ok && unsupported == 0 && status <= 1))
{
  return stream_ok && unsupported == 0 && status <= 1;
}

static int emit_impl(const Project *p, const char *cache_dir, const uint8_t *cache_key,
                     Summary *silent, const Summary *shadow) {
  size_t unsupported = 0, independent = 0, count = 0;
  bool statistics = stats_enabled();
  char *buf = NULL;
  size_t buf_len = 0;
  FILE *out = stdout;
  bool capture = cache_capture_eligible(cache_dir && *cache_dir, cache_key != NULL, p->error, p->unsupported_config);
  if (capture) {
    out = open_memstream(&buf, &buf_len);
    if (!out) {
      out = stdout;
      capture = false;
    }
  }
  if (!silent && p->json)
    fputc('[', out);
  if (p->error) {
    if (!silent)
      report(out, p->json, NULL, &(Report){.code = p->error, .message = p->message});
    count++;
  }
  for (size_t i = 0; i < p->count; i++) {
    Module *m = p->files[i];
    if (p->lint && !m->root)
      continue;
    if (m->unsupported || m->syntax_error || p->unsupported_config) {
      if (!silent && !statistics && !p->unsupported_config) {
        const char *reason = m->unsupported_reason ? m->unsupported_reason
                           : m->syntax_error ? "parse failed" : NULL;
        if (reason)
          fprintf(stderr, "%s: unsupported %s (%s)\n", m->path, p->lint ? "lint" : "check", reason);
        else
          fprintf(stderr, "%s: unsupported %s\n", m->path, p->lint ? "lint" : "check");
      }
      unsupported++;
    } else
      independent++;
    for (Report *r = m->reports; r; r = r->next) {
      if (!silent) {
        if (count && p->json)
          fputc(',', out);
        report(out, p->json, m->path, r);
      }
      count++;
    }
  }
  if (!silent && !statistics && p->unsupported_config && unsupported > 0) {
    if (p->unsupported_reason)
      fprintf(stderr, "unsupported %s (%s; %zu %s skipped)\n",
              p->lint ? "lint" : "check", p->unsupported_reason, unsupported,
              unsupported == 1 ? "file" : "files");
    else
      fprintf(stderr, "unsupported %s (unsupported tsconfig; %zu %s skipped)\n",
              p->lint ? "lint" : "check", unsupported,
              unsupported == 1 ? "file" : "files");
  }
  int status = compute_exit_status(unsupported, count);
  if (silent) {
    *silent = (Summary){status, independent, unsupported, count};
    return status;
  }
  if (p->json)
    fputs("]\n", out);
  if (capture) {
    bool stream_ok = !ferror(out) && fclose(out) == 0;
    if (buf) {
      if (buf_len > 0)
        (void)fwrite(buf, 1, buf_len, stdout);
      if (cache_write_eligible(stream_ok, unsupported, status))
        (void)pulsec_cache_write(cache_dir, cache_key, status, (uint64_t)independent, (uint64_t)count, buf, buf_len);
      free(buf);
    }
  }
  if (statistics)
    emit_stats(p, status, independent, unsupported, count, shadow);
  return status;
}
int emit(const Project *p) {
  return emit_impl(p, NULL, NULL, NULL, NULL);
}
static int usage(int code) {
  fputs("pulsec-check-c "
#ifdef PULSEC_LINT_ONLY
        "lint "
#else
        "check|lint [--v2|--v2-shadow|--v2-dump-ast|--v2-dump-symbols] "
#endif
        "[-p tsconfig.json] [--rule no-debugger|no-floating-promises|await-thenable|no-misused-promises|switch-exhaustiveness-check|no-unnecessary-condition[,...]]... [--json] [--cache-dir path]\n",
        code ? stderr : stdout);
  return code;
}
int main(int argc, char **argv) {
  if (argc == 2 && eq(argv[1], "--help"))
    return usage(0);
  if (argc < 2 || (!eq(argv[1], "check") && !eq(argv[1], "lint")))
    return usage(2);
  Project p = {.lint = eq(argv[1], "lint")};
  Mode mode = LEGACY;
#ifndef PULSEC_LINT_ONLY
  bool dump_ast = false, dump_symbols = false;
#endif
  const char *env = getenv("PULSEC_C_V2");
#ifdef PULSEC_LINT_ONLY
  if (!p.lint || (env && eq(env, "1")))
    return usage(2);
#endif
  const char *project = "tsconfig.json", *cache_dir = NULL;
  bool selected = false;
  for (int i = 2; i < argc; i++) {
    char *flag = argv[i];
    if (*flag++ != '-')
      return usage(2);
    if (*flag == '-')
      flag++;
    char *arg = strchr(flag, '=');
    if (arg)
      *arg++ = 0;
#ifndef PULSEC_LINT_ONLY
    if (eq(flag, "v2-dump-symbols") && !arg) {
      dump_symbols = true;
      continue;
    }
    if (eq(flag, "v2-dump-ast") && !arg) {
      dump_ast = true;
      continue;
    }
    if (eq(flag, "v2") || eq(flag, "v2-shadow")) {
      Mode requested = eq(flag, "v2") ? V2 : SHADOW;
      if (arg || (mode != LEGACY && mode != requested))
        return usage(2);
      mode = requested;
      continue;
    }
#endif
    if (eq(flag, "json")) {
      if (arg && !eq(arg, "true") && !eq(arg, "false"))
        return usage(2);
      p.json = !arg || eq(arg, "true");
      continue;
    }
    if (!arg && i + 1 < argc)
      arg = argv[++i];
    if (!arg)
      return usage(2);
    if (eq(flag, "p") || eq(flag, "project"))
      project = arg;
    else if (eq(flag, "rule")) {
      /* 繰り返し指定とカンマ区切りを受け付ける。 */
      selected = true;
      for (char *name = arg;;) {
        char *comma = strchr(name, ',');
        if (comma)
          *comma = 0;
        if (eq(name, "no-debugger"))
          p.debugger = true;
        else if (eq(name, "no-floating-promises"))
          p.floating = true;
        else if (eq(name, "await-thenable"))
          p.await_thenable = true;
        else if (eq(name, "no-misused-promises"))
          p.misused_promises = true;
        else if (eq(name, "switch-exhaustiveness-check"))
          p.switch_exhaustiveness = true;
        else if (eq(name, "no-unnecessary-condition"))
          p.unnecessary_condition = true;
        else
          return usage(2);
        if (!comma)
          break;
        name = comma + 1;
      }
    }
    else if (eq(flag, "cache-dir"))
      cache_dir = arg;
    else
      return usage(2);
  }
  if (selected && !p.lint)
    return usage(2);
  if (!selected)
    p.debugger = p.floating = p.lint;
  p.typed = p.floating || p.await_thenable || p.misused_promises || p.switch_exhaustiveness || p.unnecessary_condition;
  const Summary *shadow = NULL;
#ifndef PULSEC_LINT_ONLY
  Summary comparison;
  if (dump_ast || dump_symbols) {
    if (dump_ast && dump_symbols)
      return usage(2);
    if (p.lint || mode != LEGACY)
      return usage(2);
    p.keep_sources = true;
    int result = load_project(&p, project) ? (dump_ast ? v2_dump_ast(&p) : v2_dump_symbols(&p)) : 2;
    release_project(&p);
    return result;
  }
  bool explicit_v2 = (mode == V2) || (env && eq(env, "1"));
  if (mode == LEGACY && (!p.lint || (p.typed && (!env || !eq(env, "0"))) || (env && eq(env, "1"))))
    mode = V2;
  p.check_v2 = mode == V2;
  if (mode == SHADOW) {
    /* Reload from CLI options only. No modules, arenas or reports cross engines. */
    Project other = {.check_v2 = true, .lint = p.lint, .debugger = p.debugger, .floating = p.floating,
                     .await_thenable = p.await_thenable, .misused_promises = p.misused_promises,
                     .switch_exhaustiveness = p.switch_exhaustiveness,
                     .unnecessary_condition = p.unnecessary_condition, .typed = p.typed, .json = p.json};
    shadow = &comparison;
    if (load_project(&other, project)) {
      if (!other.declined)
        v2_run_project(&other);
      emit_impl(&other, NULL, NULL, &comparison, NULL);
    } else
      comparison = (Summary){.status = other.error ? 1 : 2, .diagnostics = other.error != 0};
    release_project(&other);
  }
#endif
  int status;
  if (load_project(&p, project)) {
    uint8_t cache_key[32];
    bool use_cache = mode != SHADOW && cache_dir && *cache_dir && !p.unsupported_config;
    bool hit = false;
    if (use_cache) {
#ifndef PULSEC_LINT_ONLY
      compute_cache_key(&p, explicit_v2, cache_key);
#else
      compute_cache_key(&p, false, cache_key);
#endif
      uint64_t indep = 0, diags = 0;
      char *payload = NULL;
      size_t plen = 0;
      if (pulsec_cache_read(cache_dir, cache_key, &status, &indep, &diags, &payload, &plen)) {
        if (plen > 0)
          (void)fwrite(payload, 1, plen, stdout);
        free(payload);
        if (stats_enabled())
          fprintf(stderr,
                  "{\"Reused\":%llu,\"Independent\":0,\"Ambient\":0,\"Augmentations\":0,\"Forwarded\":0,\"Semantic\":0,"
                  "\"Shared\":0,\"FullFallback\":0,\"LocalInitializers\":0,\"TypedLint\":0,\"SyntaxOnly\":0,"
                  "\"Unsupported\":0,\"Diagnostics\":%llu}\n",
                  (unsigned long long)indep, (unsigned long long)diags);
        hit = true;
      }
    }
    if (p.declined)
      status = emit_impl(&p, NULL, NULL, NULL, shadow);
    else if (!hit) {
#ifndef PULSEC_LINT_ONLY
      if (mode == V2) {
        v2_run_project(&p);
        bool v2_declined = p.unsupported_config;
        for (size_t i = 0; !v2_declined && i < p.count; i++)
          if ((!p.lint || p.files[i]->root) && (p.files[i]->unsupported || p.files[i]->syntax_error))
            v2_declined = true;
        if (v2_declined && p.lint && p.typed && !explicit_v2) {
          Project fallback = {.lint = true, .debugger = p.debugger, .floating = p.floating,
                              .await_thenable = p.await_thenable, .misused_promises = p.misused_promises,
                              .switch_exhaustiveness = p.switch_exhaustiveness,
                              .unnecessary_condition = p.unnecessary_condition, .typed = true, .json = p.json};
          if (load_project(&fallback, project)) {
            run(&fallback);
            bool fb_declined = fallback.unsupported_config;
            for (size_t i = 0; !fb_declined && i < fallback.count; i++)
              if (fallback.files[i]->root && (fallback.files[i]->unsupported || fallback.files[i]->syntax_error))
                fb_declined = true;
            if (!fb_declined) {
              status = emit_impl(&fallback, use_cache ? cache_dir : NULL, use_cache ? cache_key : NULL, NULL, shadow);
              release_project(&fallback);
              hit = true;
            }
          }
          if (!hit)
            release_project(&fallback);
        }
      } else
#endif
        run(&p);
      if (!hit)
        status = emit_impl(&p, use_cache ? cache_dir : NULL, use_cache ? cache_key : NULL, NULL, shadow);
    }
  } else if (p.error)
    status = emit_impl(&p, NULL, NULL, NULL, shadow);
  else {
    bool fallback_ok = false;
#ifndef PULSEC_LINT_ONLY
    if (mode == V2 && p.lint && p.typed && !explicit_v2) {
      Project fallback = {.lint = true, .debugger = p.debugger, .floating = p.floating,
                          .await_thenable = p.await_thenable, .misused_promises = p.misused_promises,
                          .switch_exhaustiveness = p.switch_exhaustiveness,
                          .unnecessary_condition = p.unnecessary_condition, .typed = true, .json = p.json};
      if (load_project(&fallback, project)) {
        run(&fallback);
        bool fb_declined = fallback.unsupported_config;
        for (size_t i = 0; !fb_declined && i < fallback.count; i++)
          if (fallback.files[i]->root && (fallback.files[i]->unsupported || fallback.files[i]->syntax_error))
            fb_declined = true;
        if (!fb_declined) {
          status = emit_impl(&fallback, NULL, NULL, NULL, shadow);
          fallback_ok = true;
        }
      }
      release_project(&fallback);
    }
#endif
    if (!fallback_ok) {
      if (p.load_error)
        fprintf(stderr, "Unsupported or unreadable project: %s (%s)\n", project, p.load_error);
      else
        fprintf(stderr, "Unsupported or unreadable project: %s\n", project);
      status = 2;
      if (shadow && stats_enabled())
        emit_stats(&p, status, 0, 0, 0, shadow);
    }
  }
#if defined(PULSEC_SANITIZE) || defined(__SANITIZE_ADDRESS__) || defined(__SANITIZE_UNDEFINED__)
  release_project(&p);
#else
  fflush(stdout);
  fflush(stderr);
#endif
  return status;
}
