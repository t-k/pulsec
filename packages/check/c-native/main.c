#include "check.h"
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

typedef struct {
  Project *project;
  atomic_size_t next;
  bool parsing;
} Pool;
static void *worker(void *data) {
  Pool *pool = data;
  Project *p = pool->project;
  Arena scratch = {0};
  for (;;) {
    size_t i = atomic_fetch_add_explicit(&pool->next, 1, memory_order_relaxed);
    if (i >= p->count)
      break;
    Module *m = p->files[i];
    if (pool->parsing)
      parse(m, p->lint);
    else if (!p->lint || m->root)
      check_module(p, m, &scratch);
    release(&scratch);
  }
  return NULL;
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
      uint32_t h = 0;
      for (const char *s = name; *s; s++)
        h = h * 31u + (unsigned char)*s;
      Global **slot = &names[h % 512];
      for (Global *g = *slot; g; g = g->next)
        if (g->owner != m && eq(g->name, name)) {
          m->unsupported = true;
          g->owner->unsupported = true;
        }
      Global *g = NEW(&p->arena, Global);
      *g = (Global){m, name, *slot};
      *slot = g;
    }
  }
}
void run(Project *p) {
  long cpus = sysconf(_SC_NPROCESSORS_ONLN);
  size_t n = cpus < 1 ? 1 : cpus > 8 ? 8 : (size_t)cpus;
  if (n > p->count)
    n = p->count;
  /* Publish immutable token trees before following import edges. */
  for (int phase = 0; phase < 2; phase++) {
    Pool pool = {.project = p, .parsing = phase == 0};
    atomic_init(&pool.next, 0);
    pthread_t threads[8];
    size_t count = 0;
    /* The recursive parser can exceed Darwin's default worker stack on
       nested type expressions, particularly under ASan. Fall back to the
       caller if an equivalent stack cannot be reserved. */
    pthread_attr_t attr;
    if (n > 1 && !pthread_attr_init(&attr)) {
      if (!pthread_attr_setstacksize(&attr, 8 * 1024 * 1024))
        while (count + 1 < n && !pthread_create(&threads[count], &attr, worker, &pool))
          count++;
      pthread_attr_destroy(&attr);
    }
    worker(&pool);
    while (count)
      pthread_join(threads[--count], NULL);
    if (phase == 0 && !p->lint)
      script_conflicts(p);
  }
}
static void quoted(const char *s) {
  putchar('"');
  for (; *s; s++) {
    unsigned char c = *s;
    if (c == '"' || c == '\\') {
      putchar('\\');
      putchar(c);
    } else if (c == '\n')
      fputs("\\n", stdout);
    else if (c == '\r')
      fputs("\\r", stdout);
    else if (c == '\t')
      fputs("\\t", stdout);
    else if (c < 32 || c == '<' || c == '>' || c == '&')
      printf("\\u%04x", c);
    else if (c == 0xe2 && (unsigned char)s[1] == 0x80 && ((unsigned char)s[2] == 0xa8 || (unsigned char)s[2] == 0xa9)) {
      printf("\\u202%d", s[2] & 15);
      s += 2;
    } else
      putchar(c);
  }
  putchar('"');
}
static void report(bool json, const char *file, const Report *r) {
  if (json) {
    putchar('{');
    if (file) {
      fputs("\"fileName\":", stdout);
      quoted(file);
      printf(",\"line\":%u,\"column\":%u,", r->at->line, r->at->column);
    }
    if (r->rule)
      printf("\"ruleId\":\"%s\",", r->rule);
    if (r->code)
      printf("\"code\":%d,\"category\":\"error\",", r->code);
    fputs("\"message\":", stdout);
    quoted(r->message);
    putchar('}');
  } else {
    if (file)
      printf("%s:%u:%u ", file, r->at->line, r->at->column);
    if (r->code)
      printf("TS%d ", r->code);
    printf("%s %s\n", r->rule ? r->rule : "", r->message);
  }
}
int emit(const Project *p) {
  size_t unsupported = 0, independent = 0, count = 0;
  const char *stats = getenv("PULSEC_NATIVE_STATS");
  bool statistics = stats && eq(stats, "1");
  if (p->json)
    putchar('[');
  if (p->error) {
    report(p->json, NULL, &(Report){.code = p->error, .message = p->message});
    count++;
  }
  for (size_t i = 0; i < p->count; i++) {
    Module *m = p->files[i];
    if (p->lint && !m->root)
      continue;
    if (m->unsupported || m->syntax_error || p->unsupported_config) {
      if (!statistics)
        fprintf(stderr, "%s: unsupported %s\n", m->path, p->lint ? "lint" : "check");
      unsupported++;
    } else
      independent++;
    for (Report *r = m->reports; r; r = r->next) {
      if (count && p->json)
        putchar(',');
      report(p->json, m->path, r);
      count++;
    }
  }
  if (p->json)
    puts("]");
  if (statistics)
    fprintf(stderr,
            "{\"Reused\":0,\"Independent\":%zu,\"Ambient\":0,\"Augmentations\":0,\"Forwarded\":0,\"Semantic\":0,"
            "\"Shared\":0,\"FullFallback\":0,\"LocalInitializers\":0,\"TypedLint\":%zu,\"SyntaxOnly\":%zu,"
            "\"Unsupported\":%zu,\"Diagnostics\":%zu}\n",
            independent, p->floating ? independent : 0, p->lint && !p->floating ? independent : 0, unsupported, count);
  return unsupported ? 2 : count ? 1 : 0;
}
static int usage(int code) {
  fputs("pulsec-native check|lint [-p tsconfig.json] [--rule no-debugger|no-floating-promises] [--json] [--cache-dir "
        "path] [--reference]\n",
        code ? stderr : stdout);
  return code;
}
int main(int argc, char **argv) {
  if (argc == 2 && eq(argv[1], "--help"))
    return usage(0);
  if (argc < 2 || (!eq(argv[1], "check") && !eq(argv[1], "lint")))
    return usage(2);
  Project p = {.lint = eq(argv[1], "lint")};
  const char *project = "tsconfig.json", *rule = "";
  for (int i = 2; i < argc; i++) {
    char *flag = argv[i];
    if (*flag++ != '-')
      return usage(2);
    if (*flag == '-')
      flag++;
    char *arg = strchr(flag, '=');
    if (arg)
      *arg++ = 0;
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
    else if (eq(flag, "rule"))
      rule = arg;
    else if (!eq(flag, "cache-dir"))
      return usage(2);
  }
  p.debugger = p.lint && (!*rule || eq(rule, "no-debugger"));
  p.floating = p.lint && (!*rule || eq(rule, "no-floating-promises"));
  if (*rule && !p.debugger && !p.floating)
    return usage(2);
  int status;
  if (load_project(&p, project)) {
    run(&p);
    status = emit(&p);
  } else if (p.error)
    status = emit(&p);
  else {
    fprintf(stderr, "Unsupported or unreadable project: %s\n", project);
    status = 2;
  }
  for (size_t i = 0; i < p.count; i++)
    release(&p.files[i]->arena);
  release(&p.arena);
  return status;
}
