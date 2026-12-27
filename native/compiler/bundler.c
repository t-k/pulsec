#include "bundler-internal.h"

#include <errno.h>
#include <stdio.h>
#include <sys/stat.h>

#if defined(_WIN32)
#include <windows.h>
#ifndef S_ISREG
#define S_ISREG(m) (((m) & _S_IFMT) == _S_IFREG)
#endif
#else
#include <fcntl.h>
#include <pthread.h>
#include <unistd.h>
#endif

/* -------------------------------------------------------------------------
 * Result Init / Free
 * ------------------------------------------------------------------------- */

void tmt_bnd_result_init(tmt_bnd_result_t *res) {
  memset(res, 0, sizeof(*res));
}

void tmt_bnd_result_free(tmt_bnd_result_t *res) {
  if (!res) return;
  for (uint32_t i = 0; i < res->chunk_count; i++) {
    tmt_bnd_chunk_t *c = &res->chunks[i];
    free(c->file_name);
    free(c->entry_point);
    free(c->code);
    free(c->map);
    for (uint32_t j = 0; j < c->import_count; j++) free(c->imports[j]);
    free(c->imports);
    for (uint32_t j = 0; j < c->export_count; j++) free(c->exports[j]);
    free(c->exports);
  }
  free(res->chunks);
  free(res->error_message);
  for (uint32_t i = 0; i < res->format_suspect_count; i++) {
    free(res->format_suspects[i].message);
    free(res->format_suspects[i].code);
  }
  free(res->format_suspects);
  memset(res, 0, sizeof(*res));
}

/* -------------------------------------------------------------------------
 * Path Normalization & Runtime-Only Native Resolver (excludes .d.ts!)
 * ------------------------------------------------------------------------- */

static bool bnd_path_is_abs_n(_array const uint8_t *p, size_t len)
  _requires(p._length >= len)
  _ensures(len == 0U ==> !return)
  _ensures((len > 0U && (p[0] == '/' || p[0] == '\\')) ==> return)
  _ensures((len < 3U && (len == 0U || (p[0] != '/' && p[0] != '\\'))) ==> !return)
{
  if (len == 0U) return false;
  if (p[0] == '/' || p[0] == '\\') return true;
  if (len >= 3U && ((p[0] >= 'A' && p[0] <= 'Z') || (p[0] >= 'a' && p[0] <= 'z')) &&
      p[1] == ':' && (p[2] == '/' || p[2] == '\\')) return true;
  return false;
}

static bool path_is_abs(const char *p) {
  if (!p) return false;
  return bnd_path_is_abs_n((const uint8_t *)p, strlen(p));
}

/* True for a path that ends in .d.ts, .d.mts or .d.cts. */
static bool bnd_path_is_decl_file_n(_array const uint8_t *p, size_t n)
  _requires(p._length >= n)
  _ensures(n < 5U ==> !return)
  _ensures((n >= 5U && (p[n - 1U] != 's' || p[n - 2U] != 't')) ==> !return)
  _ensures((n >= 5U && p[n - 5U] == '.' && p[n - 4U] == 'd' && p[n - 3U] == '.' && p[n - 2U] == 't' &&
            p[n - 1U] == 's') ==> return)
{
  if (n < 5U || p[n - 1U] != 's' || p[n - 2U] != 't') return false;
  if (p[n - 3U] == '.') return p[n - 4U] == 'd' && p[n - 5U] == '.';
  return n >= 6U && (p[n - 3U] == 'm' || p[n - 3U] == 'c') && p[n - 4U] == '.' && p[n - 5U] == 'd' && p[n - 6U] == '.';
}

static bool path_is_decl_file(const char *p) {
  return bnd_path_is_decl_file_n((const uint8_t *)p, strlen(p));
}

static char *normalize_posix_path(const char *in) {
  size_t n = strlen(in);
  char *tmp = (char *)malloc(n + 2U);
  if (!tmp) return NULL;
  for (size_t i = 0; i < n; i++) tmp[i] = (in[i] == '\\') ? '/' : in[i];
  tmp[n] = '\0';

  bool abs = (tmp[0] == '/');
  /* Split segments and resolve `.` and `..` */
  const char **segs = (const char **)malloc((n / 2U + 4U) * sizeof(const char *));
  size_t *seglens = (size_t *)malloc((n / 2U + 4U) * sizeof(size_t));
  if (!segs || !seglens) { free(tmp); free(segs); free(seglens); return NULL; }
  size_t sc = 0;

  size_t i = 0;
  while (i < n) {
    while (i < n && tmp[i] == '/') i++;
    if (i >= n) break;
    size_t s = i;
    while (i < n && tmp[i] != '/') i++;
    size_t sl = i - s;
    if (sl == 1U && tmp[s] == '.') continue;
    if (sl == 2U && tmp[s] == '.' && tmp[s + 1U] == '.') {
      if (sc > 0 && !(seglens[sc - 1U] == 2U && segs[sc - 1U][0] == '.' && segs[sc - 1U][1] == '.')) {
        sc--;
      } else if (!abs) {
        segs[sc] = tmp + s;
        seglens[sc] = sl;
        sc++;
      }
      continue;
    }
    segs[sc] = tmp + s;
    seglens[sc] = sl;
    sc++;
  }

  size_t out_len = abs ? 1U : 0U;
  for (size_t k = 0; k < sc; k++) out_len += seglens[k] + (k > 0 ? 1U : 0U);
  if (out_len == 0) out_len = 1U;

  char *out = (char *)malloc(out_len + 1U);
  if (!out) { free(tmp); free(segs); free(seglens); return NULL; }
  size_t pos = 0;
  if (abs) out[pos++] = '/';
  for (size_t k = 0; k < sc; k++) {
    if (k > 0) out[pos++] = '/';
    memcpy(out + pos, segs[k], seglens[k]);
    pos += seglens[k];
  }
  if (pos == 0) out[pos++] = '.';
  out[pos] = '\0';

  free(tmp);
  free(segs);
  free(seglens);
  return out;
}

static char *path_dirname(const char *p) {
  bool is_drive = ((p[0] >= 'A' && p[0] <= 'Z') || (p[0] >= 'a' && p[0] <= 'z')) && p[1] == ':';
  const char *slash = strrchr(p, '/');
  if (!slash) {
    if (is_drive && p[2] == '\0') return bnd_strdup(p);
    return bnd_strdup(".");
  }
  if (slash == p) return bnd_strdup("/");
  if (is_drive && slash == p + 2) return bnd_strndup(p, 3U);
  return bnd_strndup(p, (size_t)(slash - p));
}

static char *path_join_norm(const char *dir, const char *rel) {
  if (rel[0] == '/') return normalize_posix_path(rel);
  size_t dl = strlen(dir);
  size_t rl = strlen(rel);
  char *buf = (char *)malloc(dl + rl + 2U);
  if (!buf) return NULL;
  if (dl == 1U && dir[0] == '.') {
    memcpy(buf, rel, rl + 1U);
  } else {
    memcpy(buf, dir, dl);
    buf[dl] = '/';
    memcpy(buf + dl + 1U, rel, rl + 1U);
  }
  char *norm = normalize_posix_path(buf);
  free(buf);
  return norm;
}

static char *path_basename_no_ext(const char *p) {
  const char *slash = strrchr(p, '/');
  const char *base = slash ? slash + 1 : p;
  const char *dot = strrchr(base, '.');
  size_t n = (dot && dot > base) ? (size_t)(dot - base) : strlen(base);
  if (n == 0) return bnd_strdup("chunk");
  return bnd_strndup(base, n);
}

static bool bnd_is_relative_spec_n(_array const uint8_t *spec, size_t len)
  _requires(spec._length >= len)
  _ensures(len == 0U ==> !return)
  _ensures((len > 0U && spec[0] != '.') ==> !return)
  _ensures((len == 1U && spec[0] == '.') ==> return)
  _ensures((len == 2U && spec[0] == '.' && (spec[1] == '/' || spec[1] == '.')) ==> return)
{
  if (len == 0U || spec[0] != '.') return false;
  if (len == 1U || spec[1] == '/') return true;
  return spec[1] == '.' && (len == 2U || spec[2] == '/');
}

/* Inspect the last component before normalization erases directory syntax. */
#define BND_DIRECTORY_SPEC(path) \
  ((path)[0] && ((path)[strlen(path) - 1U] == '/' || !strcmp((path), ".") || !strcmp((path), "..") || \
   (strlen(path) >= 2U && !strcmp((path) + strlen(path) - 2U, "/.")) || \
   (strlen(path) >= 3U && !strcmp((path) + strlen(path) - 3U, "/.."))))

static bool is_relative_spec(const char *spec) {
  return bnd_is_relative_spec_n((const uint8_t *)spec, strlen(spec));
}

/* True for a specifier that names a module of Node: anything after `node:`, or one of the names below. */
static bool bnd_is_node_builtin_n(_array const uint8_t *s, size_t len)
  _requires(s._length >= len)
  _ensures(len < 2U ==> !return)
  _ensures((len > 5U && s[0] == 'n' && s[1] == 'o' && s[2] == 'd' && s[3] == 'e' && s[4] == ':') ==> return)
  _ensures((len == 5U && s[0] == 'n' && s[1] == 'o' && s[2] == 'd' && s[3] == 'e' && s[4] == ':') ==> !return)
  _ensures((len > 19U && s[0] != 'n') ==> !return)
{
  if (len >= 5U && s[0] == 'n' && s[1] == 'o' && s[2] == 'd' && s[3] == 'e' && s[4] == ':') return len > 5U;
  switch (len) {
    case 2U:
      if (memcmp(s, "fs", 2U) == 0) return true;
      if (memcmp(s, "os", 2U) == 0) return true;
      if (memcmp(s, "vm", 2U) == 0) return true;
      if (memcmp(s, "v8", 2U) == 0) return true;
      return false;
    case 3U:
      if (memcmp(s, "dns", 3U) == 0) return true;
      if (memcmp(s, "net", 3U) == 0) return true;
      if (memcmp(s, "sys", 3U) == 0) return true;
      if (memcmp(s, "tls", 3U) == 0) return true;
      if (memcmp(s, "tty", 3U) == 0) return true;
      if (memcmp(s, "url", 3U) == 0) return true;
      return false;
    case 4U:
      if (memcmp(s, "http", 4U) == 0) return true;
      if (memcmp(s, "path", 4U) == 0) return true;
      if (memcmp(s, "repl", 4U) == 0) return true;
      if (memcmp(s, "util", 4U) == 0) return true;
      if (memcmp(s, "wasi", 4U) == 0) return true;
      if (memcmp(s, "zlib", 4U) == 0) return true;
      return false;
    case 5U:
      if (memcmp(s, "dgram", 5U) == 0) return true;
      if (memcmp(s, "http2", 5U) == 0) return true;
      if (memcmp(s, "https", 5U) == 0) return true;
      return false;
    case 6U:
      if (memcmp(s, "assert", 6U) == 0) return true;
      if (memcmp(s, "buffer", 6U) == 0) return true;
      if (memcmp(s, "crypto", 6U) == 0) return true;
      if (memcmp(s, "domain", 6U) == 0) return true;
      if (memcmp(s, "events", 6U) == 0) return true;
      if (memcmp(s, "module", 6U) == 0) return true;
      if (memcmp(s, "stream", 6U) == 0) return true;
      if (memcmp(s, "timers", 6U) == 0) return true;
      return false;
    case 7U:
      if (memcmp(s, "cluster", 7U) == 0) return true;
      if (memcmp(s, "console", 7U) == 0) return true;
      if (memcmp(s, "process", 7U) == 0) return true;
      return false;
    case 8U:
      if (memcmp(s, "punycode", 8U) == 0) return true;
      if (memcmp(s, "readline", 8U) == 0) return true;
      return false;
    case 9U:
      if (memcmp(s, "constants", 9U) == 0) return true;
      if (memcmp(s, "inspector", 9U) == 0) return true;
      return false;
    case 10U:
      if (memcmp(s, "path/posix", 10U) == 0) return true;
      if (memcmp(s, "path/win32", 10U) == 0) return true;
      if (memcmp(s, "perf_hooks", 10U) == 0) return true;
      if (memcmp(s, "stream/web", 10U) == 0) return true;
      if (memcmp(s, "util/types", 10U) == 0) return true;
      return false;
    case 11U:
      if (memcmp(s, "async_hooks", 11U) == 0) return true;
      if (memcmp(s, "fs/promises", 11U) == 0) return true;
      if (memcmp(s, "querystring", 11U) == 0) return true;
      return false;
    case 12U:
      if (memcmp(s, "dns/promises", 12U) == 0) return true;
      if (memcmp(s, "trace_events", 12U) == 0) return true;
      return false;
    case 13U:
      if (memcmp(s, "assert/strict", 13U) == 0) return true;
      if (memcmp(s, "child_process", 13U) == 0) return true;
      return false;
    case 14U:
      if (memcmp(s, "string_decoder", 14U) == 0) return true;
      if (memcmp(s, "worker_threads", 14U) == 0) return true;
      return false;
    case 15U:
      if (memcmp(s, "stream/promises", 15U) == 0) return true;
      if (memcmp(s, "timers/promises", 15U) == 0) return true;
      return false;
    case 16U:
      if (memcmp(s, "stream/consumers", 16U) == 0) return true;
      return false;
    case 17U:
      if (memcmp(s, "readline/promises", 17U) == 0) return true;
      return false;
    case 18U:
      if (memcmp(s, "inspector/promises", 18U) == 0) return true;
      return false;
    case 19U:
      if (memcmp(s, "diagnostics_channel", 19U) == 0) return true;
      return false;
    default:
      return false;
  }
}

static bool is_node_builtin(const char *spec) {
  if (!spec) return false;
  return bnd_is_node_builtin_n((const uint8_t *)spec, strlen(spec));
}

/* Virtual file lookup table */
typedef struct {
  char *norm_path;
  uint64_t hash;
  const uint8_t *data;
  uint32_t data_len;
} vfile_entry_t;

typedef struct {
  uint64_t hash;
  int8_t val; /* -1 = empty, 0 = false, 1 = true */
} bnd_bool_cache_slot_t;

typedef struct {
  bnd_bool_cache_slot_t *slots;
  uint32_t count;
  uint32_t cap;
} bnd_bool_cache_t;

static void bool_cache_free(bnd_bool_cache_t *c) {
  free(c->slots);
  c->slots = NULL;
  c->count = 0;
  c->cap = 0;
}

/* The value stored for hash `h`, or -1. */
static int8_t bnd_bool_cache_probe(_array const bnd_bool_cache_slot_t *slots, uint32_t cap, uint64_t h)
  _requires(slots._length >= cap && cap > 0U)
  _ensures(return >= -1)
  _ensures(return >= 0 ==> _exists(uint32_t j, j < cap && slots[j].hash == (h ? h : 1ULL) && slots[j].val == return))
{
  const uint64_t key = h ? h : 1ULL;
  const uint32_t mask = cap - 1U;
  uint32_t idx = (uint32_t)key & mask;
  if (idx >= cap) idx = 0U;
  for (uint32_t probe = 0; probe < cap; probe++)
    _invariant(_live(probe) && _live(idx) && _live(key))
    _invariant(probe <= cap && idx < cap && key == (h ? h : 1ULL) && slots._length >= cap)
    _decreases(cap - probe)
  {
    const int8_t val = slots[idx].val;
    if (val < 0) return -1;
    if (slots[idx].hash == key) return val;
    idx = (idx + 1U) & mask;
    if (idx >= cap) idx = 0U;
  }
  return -1;
}

static int8_t bool_cache_get(const bnd_bool_cache_t *c, uint64_t h) {
  if (!c->slots || !c->cap) return -1;
  return bnd_bool_cache_probe(c->slots, c->cap, h);
}

static void bool_cache_set(bnd_bool_cache_t *c, uint64_t h, bool v) {
  if (!h) h = 1ULL;
  if (c->count * 2U >= c->cap) {
    uint32_t ncap = c->cap ? c->cap * 2U : 256U;
    bnd_bool_cache_slot_t *ns = (bnd_bool_cache_slot_t *)malloc((size_t)ncap * sizeof(bnd_bool_cache_slot_t));
    if (!ns) return;
    for (uint32_t i = 0; i < ncap; i++) { ns[i].hash = 0; ns[i].val = -1; }
    uint32_t mask = ncap - 1U;
    for (uint32_t i = 0; i < c->cap; i++) {
      if (c->slots[i].val < 0) continue;
      uint32_t idx = (uint32_t)c->slots[i].hash & mask;
      while (ns[idx].val >= 0) idx = (idx + 1U) & mask;
      ns[idx] = c->slots[i];
    }
    free(c->slots);
    c->slots = ns;
    c->cap = ncap;
  }
  uint32_t mask = c->cap - 1U;
  uint32_t idx = (uint32_t)h & mask;
  for (uint32_t p = 0; p < c->cap; p++) {
    if (c->slots[idx].val < 0) {
      c->slots[idx].hash = h;
      c->slots[idx].val = v ? 1 : 0;
      c->count++;
      return;
    }
    if (c->slots[idx].hash == h) {
      c->slots[idx].val = v ? 1 : 0;
      return;
    }
    idx = (idx + 1U) & mask;
  }
}

typedef struct {
  vfile_entry_t *entries;
  uint32_t count;
  int32_t *ht;
  uint32_t ht_cap;
  bnd_bool_cache_t stat_cache; /* file path -> exists (eliminates repeated stat() syscalls) */
  bnd_bool_cache_t se_cache;   /* directory path -> sideEffects (eliminates repeated package.json scans!) */
  bnd_bool_cache_t type_mod_cache; /* directory path -> package.json "type":"module" */
  const tmt_bnd_options_t *opts;
  /* The last resolution ended at a package whose `exports` or `imports` does not offer the path (main thread only) */
  bool not_exported;
  /* An allocation failed while resolving (main thread only): a NULL result then means out of memory, not "not found" */
  bool oom;
} bnd_resolver_t;

static bool resolver_init(bnd_resolver_t *r, const tmt_bnd_options_t *opts) {
  memset(r, 0, sizeof(*r));
  r->opts = opts;
  if (opts->vfile_count == 0) return true;
  r->entries = (vfile_entry_t *)calloc(opts->vfile_count, sizeof(vfile_entry_t));
  uint32_t hcap = 64U;
  while (hcap < opts->vfile_count * 2U) hcap *= 2U;
  r->ht = (int32_t *)malloc((size_t)hcap * sizeof(int32_t));
  if (!r->entries || !r->ht) return false;
  r->ht_cap = hcap;
  for (uint32_t i = 0; i < hcap; i++) r->ht[i] = -1;
  uint32_t mask = hcap - 1U;
  for (uint32_t i = 0; i < opts->vfile_count; i++) {
    char *np = normalize_posix_path(opts->vfiles[i].path);
    if (!np) return false;
    uint64_t h = bnd_fnv1a_cstr(np);
    r->entries[i].norm_path = np;
    r->entries[i].hash = h;
    r->entries[i].data = opts->vfiles[i].data;
    r->entries[i].data_len = opts->vfiles[i].data_len;
    uint32_t idx = (uint32_t)h & mask;
    while (r->ht[idx] >= 0) idx = (idx + 1U) & mask;
    r->ht[idx] = (int32_t)i;
  }
  r->count = opts->vfile_count;
  return true;
}

static void resolver_free(bnd_resolver_t *r) {
  for (uint32_t i = 0; i < r->count; i++) free(r->entries[i].norm_path);
  free(r->entries);
  free(r->ht);
  bool_cache_free(&r->stat_cache);
  bool_cache_free(&r->se_cache);
  bool_cache_free(&r->type_mod_cache);
}

static const vfile_entry_t *resolver_find_vfile(const bnd_resolver_t *r, const char *norm_path) {
  if (!r->ht || !r->ht_cap) return NULL;
  uint64_t h = bnd_fnv1a_cstr(norm_path);
  uint32_t mask = r->ht_cap - 1U;
  uint32_t idx = (uint32_t)h & mask;
  for (;;) {
    int32_t ei = r->ht[idx];
    if (ei < 0) return NULL;
    if (r->entries[ei].hash == h && strcmp(r->entries[ei].norm_path, norm_path) == 0) {
      return &r->entries[ei];
    }
    idx = (idx + 1U) & mask;
  }
}

static bool resolver_file_exists(bnd_resolver_t *r, const char *p) {
  if (path_is_decl_file(p)) return false; /* Runtime-only policy: NEVER resolve .d.ts! */
  if (r->count > 0 && !(r->opts->flags & TMT_BND_OPT_DISK_OVERLAY)) return resolver_find_vfile(r, p) != NULL;
  uint64_t h = bnd_fnv1a_cstr(p);
  int8_t cached = bool_cache_get(&r->stat_cache, h);
  if (cached >= 0) return cached != 0;
  struct stat st;
  bool ok = (stat(p, &st) == 0 && S_ISREG(st.st_mode));
  bool_cache_set(&r->stat_cache, h, ok);
  return ok;
}

static uint8_t *resolver_read_file(const bnd_resolver_t *r, const char *p, uint32_t *out_len) {
  const vfile_entry_t *ve = r->count ? resolver_find_vfile(r, p) : NULL;
  if (ve || (r->count && !(r->opts->flags & TMT_BND_OPT_DISK_OVERLAY))) {
    if (!ve) return NULL;
    uint8_t *buf = (uint8_t *)malloc((size_t)ve->data_len + 1U);
    if (!buf) return NULL;
    if (ve->data_len > 0) memcpy(buf, ve->data, ve->data_len);
    buf[ve->data_len] = '\0';
    *out_len = ve->data_len;
    return buf;
  }
#if !defined(_WIN32)
  /* Use O_NONBLOCK + S_ISREG check so special files (e.g., FIFOs) never block the build (Sol R4 #5) */
  int fd = open(p, O_RDONLY | O_NONBLOCK);
  if (fd < 0) return NULL;
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size < 0 || (uint64_t)st.st_size > 0x3FFFFFFFULL) {
    close(fd);
    return NULL;
  }
  size_t sz = (size_t)st.st_size;
  uint8_t *buf = (uint8_t *)malloc(sz + 1U);
  if (!buf) { close(fd); return NULL; }
  size_t got = 0;
  while (got < sz) {
    ssize_t n = read(fd, buf + got, sz - got);
    if (n <= 0) {
      if (n < 0 && errno == EINTR) continue;
      break;
    }
    got += (size_t)n;
  }
  close(fd);
  buf[got] = '\0';
  *out_len = (uint32_t)got;
  return buf;
#else
  FILE *fp = fopen(p, "rb");
  if (!fp) return NULL;
  if (fseek(fp, 0, SEEK_END) != 0) { fclose(fp); return NULL; }
  long sz = ftell(fp);
  if (sz < 0 || (uint64_t)sz > 0x3FFFFFFFULL) { fclose(fp); return NULL; }
  if (fseek(fp, 0, SEEK_SET) != 0) { fclose(fp); return NULL; }
  uint8_t *buf = (uint8_t *)malloc((size_t)sz + 1U);
  if (!buf) { fclose(fp); return NULL; }
  size_t got = (sz > 0) ? fread(buf, 1, (size_t)sz, fp) : 0;
  fclose(fp);
  buf[got] = '\0';
  *out_len = (uint32_t)got;
  return buf;
#endif
}

/* `resolver_read_file` for the resolver on the main thread: a file that is there but cannot be read for want of memory
 * (a virtual file always is in memory) sets `r->oom`. */
static uint8_t *resolver_read_file_m(bnd_resolver_t *r, const char *p, uint32_t *out_len) {
  errno = 0;
  uint8_t *d = resolver_read_file(r, p, out_len);
  if (!d && (errno == ENOMEM || (r->count > 0 && resolver_find_vfile(r, p)))) r->oom = true;
  return d;
}

static char *json_read_string(const char *s, size_t len, size_t *pos);

static bool resolver_check_side_effects(bnd_resolver_t *r, const char *mod_path) {
  char *dir = path_dirname(mod_path);
  if (!dir) return true;
  /* The innermost dependency owns its metadata, including a missing manifest. */
  size_t floor = 0;
  for (const char *part = mod_path; (part = strstr(part, "node_modules/")); part += 13) {
    if (part != mod_path && part[-1] != '/') continue;
    const char *pkg = part + 13;
    const char *end = strchr(pkg, '/');
    if (*pkg == '@' && end) end = strchr(end + 1, '/');
    /* A single file has no package directory. Neither node_modules nor a scope owns it. */
    if (!end) { free(dir); return true; }
    floor = (size_t)(end - mod_path);
  }
  uint64_t dh = bnd_fnv1a_cstr(dir);
  int8_t cached = bool_cache_get(&r->se_cache, dh);
  if (cached >= 0) {
    free(dir);
    return cached != 0;
  }

  /* Walk up looking for nearest package.json, stopping early if ANY parent directory
   * is already cached in `se_cache`, and memoizing every visited intermediate directory! */
  uint64_t visited_hashes[64];
  int visited_count = 0;
  char *cur = dir;
  bool has_se = true;
  for (int depth = 0; depth < 64 && cur; depth++) {
    uint64_t ch = (depth == 0) ? dh : bnd_fnv1a_cstr(cur);
    if (depth > 0) {
      int8_t pc = bool_cache_get(&r->se_cache, ch);
      if (pc >= 0) {
        has_se = (pc != 0);
        break;
      }
    }
    visited_hashes[visited_count++] = ch;
    char *pkg = path_join_norm(cur, "package.json");
    if (pkg) {
      uint32_t plen = 0;
      uint8_t *pdata = resolver_read_file(r, pkg, &plen);
      free(pkg);
      if (pdata) {
        /* Only the key of the package itself counts, not one of a nested object (`"nx": { "sideEffects": false }`). */
        const char *js = (const char *)pdata;
        size_t jp = 0;
        if (json_skip_ws(js, plen, &jp) && js[jp] == '{') {
          jp++;
          while (json_skip_ws(js, plen, &jp) && js[jp] == '"') {
            char *key = json_read_string(js, plen, &jp);
            if (!key) break;
            const bool is_se = strcmp(key, "sideEffects") == 0;
            free(key);
            if (!json_skip_ws(js, plen, &jp) || js[jp] != ':') break;
            jp++;
            if (!json_skip_ws(js, plen, &jp)) break;
            if (is_se) has_se = !(plen - jp >= 5U && memcmp(js + jp, "false", 5U) == 0);
            json_skip_value(js, plen, &jp);
            if (!json_skip_ws(js, plen, &jp) || js[jp] != ',') break;
            jp++;
          }
        }
        free(pdata);
        break;
      }
    }
    if (floor && strlen(cur) <= floor) break;
    char *parent = path_dirname(cur);
    if (!parent || strcmp(parent, cur) == 0) { free(parent); break; }
    free(cur);
    cur = parent;
  }
  free(cur);
  for (int i = 0; i < visited_count; i++) {
    bool_cache_set(&r->se_cache, visited_hashes[i], has_se);
  }
  return has_se;
}

static bool resolver_is_external(const bnd_resolver_t *r, const char *spec, bool allow_builtin_mapping) {
  if (!allow_builtin_mapping && is_node_builtin(spec)) return true;
  for (uint32_t i = 0; i < r->opts->external_count; i++) {
    const char *ext = r->opts->externals[i];
    size_t el = strlen(ext);
    if (strcmp(spec, ext) == 0 || (strncmp(spec, ext, el) == 0 && spec[el] == '/')) return true;
  }
  return false;
}

static inline bool buf_cstr(tmt_min_buf_t *b, const char *s) {
  return s ? tmt_min_buf_append(b, (const uint8_t *)s, strlen(s)) : true;
}

static inline bool bnd_ident_byte(uint8_t c)
  _ensures(return == ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c == 95 || c == 36 || c >= 0x80U))
{
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '$' || c >= 0x80;
}

/* Append generated code `s` (`n` bytes), writing the fixed helper names as the bundle names them (`hn`). */
static bool bnd_rt_n(tmt_min_buf_t *b, const bnd_helper_names_t *hn, const char *s, size_t n) {
  if (!hn || !hn->renamed) return tmt_min_buf_append(b, (const uint8_t *)s, n);
  static const char *const fixed[] = { "__esmR", "__esmNS", "__commonJS", "__toESM" };
  const char *const named[] = { hn->esmR, hn->esmNS, hn->commonJS, hn->toESM };
  size_t from = 0;
  for (size_t i = 0; i + 2U <= n; i++) {
    if (s[i] != '_' || s[i + 1] != '_' || (i > 0 && bnd_ident_byte((uint8_t)s[i - 1]))) continue;
    for (size_t k = 0; k < 4U; k++) {
      size_t fl = strlen(fixed[k]);
      if (i + fl > n || memcmp(s + i, fixed[k], fl) != 0 || (i + fl < n && bnd_ident_byte((uint8_t)s[i + fl]))) continue;
      tmt_min_buf_append(b, (const uint8_t *)s + from, i - from);
      buf_cstr(b, named[k]);
      from = i + fl;
      i = from - 1U;
      break;
    }
  }
  return tmt_min_buf_append(b, (const uint8_t *)s + from, n - from);
}

static inline bool bnd_rt(tmt_min_buf_t *b, const bnd_helper_names_t *hn, const char *s) {
  return bnd_rt_n(b, hn, s, strlen(s));
}

static const char *const JSX_REMAPS[] = { ".tsx", ".ts", ".jsx", ".js" };

static char *resolver_probe(bnd_resolver_t *r, const char *base, bool directory_only) {
  static const char *const EXTS[] = { ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json" };
  size_t bl = strlen(base);

  if (directory_only) goto directory_index;
  /* 1. TS ESM extension remap (.js -> .ts/.tsx/.js, .mjs -> .mts/.mjs, .cjs -> .cts/.cjs) */
  if (bl >= 3U && strcmp(base + bl - 3U, ".js") == 0) {
    static const char *const REMAPS[] = { ".ts", ".tsx", ".js" };
    for (size_t i = 0; i < 3U; i++) {
      char *cand = (char *)malloc(bl + 4U);
      if (!cand) { r->oom = true; return NULL; }
      memcpy(cand, base, bl - 3U);
      strcpy(cand + bl - 3U, REMAPS[i]);
      if (resolver_file_exists(r, cand)) return cand;
      free(cand);
    }
  } else if (bl >= 4U && strcmp(base + bl - 4U, ".jsx") == 0) {
    for (size_t i = 0; i < sizeof(JSX_REMAPS) / sizeof(JSX_REMAPS[0]); i++) {
      char *cand = (char *)malloc(bl + 2U);
      if (!cand) { r->oom = true; return NULL; }
      memcpy(cand, base, bl - 4U);
      strcpy(cand + bl - 4U, JSX_REMAPS[i]);
      if (resolver_file_exists(r, cand)) return cand;
      free(cand);
    }
  } else if (bl >= 4U && strcmp(base + bl - 4U, ".mjs") == 0) {
    static const char *const REMAPS[] = { ".mts", ".mjs" };
    for (size_t i = 0; i < 2U; i++) {
      char *cand = (char *)malloc(bl + 2U);
      if (!cand) { r->oom = true; return NULL; }
      memcpy(cand, base, bl - 4U);
      strcpy(cand + bl - 4U, REMAPS[i]);
      if (resolver_file_exists(r, cand)) return cand;
      free(cand);
    }
  } else if (bl >= 4U && strcmp(base + bl - 4U, ".cjs") == 0) {
    static const char *const REMAPS[] = { ".cts", ".cjs" };
    for (size_t i = 0; i < 2U; i++) {
      char *cand = (char *)malloc(bl + 2U);
      if (!cand) { r->oom = true; return NULL; }
      memcpy(cand, base, bl - 4U);
      strcpy(cand + bl - 4U, REMAPS[i]);
      if (resolver_file_exists(r, cand)) return cand;
      free(cand);
    }
  } else if (resolver_file_exists(r, base)) {
    char *dup = bnd_strdup(base);
    if (!dup) r->oom = true;
    return dup;
  }

  /* 2. Append runtime extensions */
  for (size_t i = 0; i < sizeof(EXTS) / sizeof(EXTS[0]); i++) {
    char *cand = (char *)malloc(bl + strlen(EXTS[i]) + 1U);
    if (!cand) { r->oom = true; return NULL; }
    memcpy(cand, base, bl);
    strcpy(cand + bl, EXTS[i]);
    if (resolver_file_exists(r, cand)) return cand;
    free(cand);
  }

directory_index:
  /* Avoid "./index" and "//index" keys in the normalized virtual table. */
  if (bl == 1U && (base[0] == '.' || base[0] == '/')) bl = 0;
  /* 3. Directory index.* */
  for (size_t i = 0; i < sizeof(EXTS) / sizeof(EXTS[0]); i++) {
    char *cand = (char *)malloc(bl + 7U + strlen(EXTS[i]));
    if (!cand) { r->oom = true; return NULL; }
    memcpy(cand, base, bl);
    size_t offset = !bl && base[0] == '.' ? 1U : 0U;
    memcpy(cand + bl, &"/index"[offset], 6U - offset);
    strcpy(cand + bl + 6U - offset, EXTS[i]);
    if (resolver_file_exists(r, cand)) return cand;
    free(cand);
  }
  return NULL;
}

static void json_append_utf8(tmt_min_buf_t *out, uint32_t cp) {
  if (cp == 0U) {
    /* Encode embedded NUL as modified UTF-8 (`\xC0\x80`, invalid in standard UTF-8) so C strings never truncate
     * before `strcmp`, while file-path validation rejects it. */
    tmt_min_buf_push(out, 0xC0U);
    tmt_min_buf_push(out, 0x80U);
  } else if (cp <= 0x7FU) {
    tmt_min_buf_push(out, (uint8_t)cp);
  } else if (cp <= 0x7FFU) {
    tmt_min_buf_push(out, (uint8_t)(0xC0U | (cp >> 6)));
    tmt_min_buf_push(out, (uint8_t)(0x80U | (cp & 0x3FU)));
  } else if (cp <= 0xFFFFU) {
    tmt_min_buf_push(out, (uint8_t)(0xE0U | (cp >> 12)));
    tmt_min_buf_push(out, (uint8_t)(0x80U | ((cp >> 6) & 0x3FU)));
    tmt_min_buf_push(out, (uint8_t)(0x80U | (cp & 0x3FU)));
  } else if (cp <= 0x10FFFFU) {
    tmt_min_buf_push(out, (uint8_t)(0xF0U | (cp >> 18)));
    tmt_min_buf_push(out, (uint8_t)(0x80U | ((cp >> 12) & 0x3FU)));
    tmt_min_buf_push(out, (uint8_t)(0x80U | ((cp >> 6) & 0x3FU)));
    tmt_min_buf_push(out, (uint8_t)(0x80U | (cp & 0x3FU)));
  }
}

static char *json_read_string(const char *s, size_t len, size_t *pos) {
  if (*pos >= len || s[*pos] != '"') return NULL;
  (*pos)++;
  tmt_min_buf_t out;
  tmt_min_buf_init(&out);
  while (*pos < len && s[*pos] != '"') {
    if (s[*pos] == '\\' && *pos + 1U < len) {
      (*pos)++;
      char c = s[*pos];
      if (c == 'n') tmt_min_buf_push(&out, '\n');
      else if (c == 'r') tmt_min_buf_push(&out, '\r');
      else if (c == 't') tmt_min_buf_push(&out, '\t');
      else if (c == 'b') tmt_min_buf_push(&out, '\b');
      else if (c == 'f') tmt_min_buf_push(&out, '\f');
      else if (c == 'u' && *pos + 4U < len) {
        int h0 = json_hex_val(s[*pos + 1U]), h1 = json_hex_val(s[*pos + 2U]),
            h2 = json_hex_val(s[*pos + 3U]), h3 = json_hex_val(s[*pos + 4U]);
        if (h0 >= 0 && h1 >= 0 && h2 >= 0 && h3 >= 0) {
          uint32_t cp = ((uint32_t)h0 << 12) | ((uint32_t)h1 << 8) | ((uint32_t)h2 << 4) | (uint32_t)h3;
          *pos += 4U;
          if (cp >= 0xD800U && cp <= 0xDBFFU && *pos + 6U < len && s[*pos + 1U] == '\\' && s[*pos + 2U] == 'u') {
            int l0 = json_hex_val(s[*pos + 3U]), l1 = json_hex_val(s[*pos + 4U]),
                l2 = json_hex_val(s[*pos + 5U]), l3 = json_hex_val(s[*pos + 6U]);
            if (l0 >= 0 && l1 >= 0 && l2 >= 0 && l3 >= 0) {
              uint32_t lo = ((uint32_t)l0 << 12) | ((uint32_t)l1 << 8) | ((uint32_t)l2 << 4) | (uint32_t)l3;
              if (lo >= 0xDC00U && lo <= 0xDFFFU) {
                cp = 0x10000U + (((cp - 0xD800U) << 10) | (lo - 0xDC00U));
                *pos += 6U;
              }
            }
          }
          json_append_utf8(&out, cp);
        } else {
          tmt_min_buf_push(&out, (uint8_t)c);
        }
      } else {
        tmt_min_buf_push(&out, (uint8_t)c);
      }
    } else {
      tmt_min_buf_push(&out, (uint8_t)s[*pos]);
    }
    (*pos)++;
  }
  if (*pos < len && s[*pos] == '"') (*pos)++;
  tmt_min_buf_push(&out, '\0');
  if (out.oom) { tmt_min_buf_free(&out); return NULL; }
  return (char *)out.data;
}

static bool bnd_is_env_condition_n(_array const uint8_t *s, size_t len)
  _requires(s._length >= len)
  _ensures((len < 3U || len == 5U || len == 6U || len == 8U || len == 9U || len > 12U) ==> !return)
{
  switch (len) {
    case 3U:
      if (memcmp(s, "bun", 3U) == 0) return true;
      return false;
    case 4U:
      if (memcmp(s, "node", 4U) == 0) return true;
      if (memcmp(s, "deno", 4U) == 0) return true;
      return false;
    case 7U:
      if (memcmp(s, "browser", 7U) == 0) return true;
      if (memcmp(s, "workerd", 7U) == 0) return true;
      return false;
    case 10U:
      if (memcmp(s, "production", 10U) == 0) return true;
      return false;
    case 11U:
      if (memcmp(s, "development", 11U) == 0) return true;
      return false;
    case 12U:
      if (memcmp(s, "react-native", 12U) == 0) return true;
      return false;
    default:
      return false;
  }
}

static bool is_env_condition_key(const char *key) {
  return bnd_is_env_condition_n((const uint8_t *)key, strlen(key));
}

/* True when the build takes the branch of an `exports` or `imports` object under the condition `key`: `default`, the
 * kind of request, the ones of the platform and those that the caller added. */
static bool bnd_condition_active(const tmt_bnd_options_t *opts, const char *key, bool is_require) {
  if (strcmp(key, "default") == 0 || strcmp(key, is_require ? "require" : "import") == 0) return true;
  if (opts->platform == TMT_BND_PLATFORM_NODE && strcmp(key, "node") == 0) return true;
  if (opts->platform == TMT_BND_PLATFORM_BROWSER && strcmp(key, "browser") == 0) return true;
  if (opts->platform != TMT_BND_PLATFORM_NEUTRAL && !is_require && strcmp(key, "module") == 0) return true;
  for (uint32_t i = 0; i < opts->condition_count; i++) {
    if (strcmp(key, opts->conditions[i]) == 0) return true;
  }
  return false;
}

/* Extract first matching target path string from an exports value (string or conditional object).
 * Honors Node.js key-order precedence and separates `import` vs `require` conditions.
 * `*out_blocked` is set when the value is decided but gives no target: `null`, or a path that leaves the package. The
 * conditions after it are then not tried, as in Node.js. `is_imports` allows the bare specifiers of an `imports` field. */
static char *json_extract_export_target(const tmt_bnd_options_t *opts, const char *s, size_t len, size_t *pos, int depth, bool is_require, bool is_imports,
                                        bool *out_blocked, bool *out_env_cond, bool *out_oom) {
  *out_blocked = false;
  if (!json_skip_ws(s, len, pos)) return NULL;
  if (depth > 8) {
    json_skip_value(s, len, pos);
    return NULL;
  }
  if (s[*pos] == '"') {
    char *t = json_read_string(s, len, pos);
    if (!t) {
      if (out_env_cond) *out_env_cond = true;
      if (out_oom) *out_oom = true;
      return NULL;
    }
    /* A target names a file of the package (`./...`) or, in `imports`, another package. It never leaves the package:
     * a file outside it would end up in the bundle. */
    bool valid = strstr(t, "\xC0\x80") == NULL &&
      ((t[0] == '.' && t[1] == '/') || (is_imports && t[0] != '\0' && t[0] != '.' && t[0] != '/' && t[0] != '\\'));
    for (const char *seg = t; valid && seg;) {
      if (seg[0] == '.' && seg[1] == '.' && (seg[2] == '\0' || seg[2] == '/' || seg[2] == '\\')) valid = false;
      seg = strpbrk(seg, "/\\");
      if (seg) seg++;
    }
    if (!valid) { free(t); *out_blocked = true; return NULL; }
    return t;
  }
  if (s[*pos] == '[') {
    (*pos)++;
    char *best = NULL;
    bool any_blocked = false;
    while (json_skip_ws(s, len, pos) && s[*pos] != ']') {
      size_t before = *pos;
      bool el_blocked = false;
      if (!best && !(out_oom && *out_oom)) best = json_extract_export_target(opts, s, len, pos, depth + 1, is_require, is_imports, &el_blocked, out_env_cond, out_oom);
      else json_skip_value(s, len, pos);
      if (el_blocked) any_blocked = true;
      if (*pos == before) json_skip_value(s, len, pos);
      if (*pos == before) break;
      json_skip_ws(s, len, pos);
      if (*pos < len && s[*pos] == ',') (*pos)++;
    }
    if (*pos < len && s[*pos] == ']') (*pos)++;
    if (out_oom && *out_oom) { free(best); return NULL; }
    if (!best && any_blocked) *out_blocked = true;
    return best;
  }
  if (s[*pos] != '{') {
    *out_blocked = true; /* `null` (or no target at all, which Node.js rejects) */
    json_skip_value(s, len, pos);
    return NULL;
  }
  (*pos)++;
  char *res = NULL;
  bool blocked = false;
  bool saw_env = false;
  bool all_same = true;
  bool hit_default = false;
  char *ref_target = NULL;
  while (json_skip_ws(s, len, pos) && s[*pos] != '}') {
    if (s[*pos] != '"') break;
    char *key = json_read_string(s, len, pos);
    if (!key) { saw_env = true; all_same = false; if (out_oom) *out_oom = true; break; }
    json_skip_ws(s, len, pos);
    if (*pos < len && s[*pos] == ':') (*pos)++;
    if (hit_default) {
      json_skip_value(s, len, pos);
      free(key);
      json_skip_ws(s, len, pos);
      if (*pos < len && s[*pos] == ',') (*pos)++;
      continue;
    }
    bool is_known_non_env = (strcmp(key, "import") == 0 ||
                             strcmp(key, "require") == 0 || strcmp(key, "default") == 0 ||
                             strcmp(key, "types") == 0);
    bool is_env = is_env_condition_key(key) || !is_known_non_env;
    bool is_def = (strcmp(key, "default") == 0);
    if (is_env) saw_env = true;
    bool match = bnd_condition_active(opts, key, is_require);
    bool ignored_branch = !match && ((strcmp(key, "types") == 0) ||
                          (is_require && (strcmp(key, "import") == 0 || strcmp(key, "module") == 0)) ||
                          (!is_require && strcmp(key, "require") == 0));
    bool def_is_str = (is_def && json_skip_ws(s, len, pos) && s[*pos] == '"');
    if (out_env_cond && !ignored_branch) {
      bool branch_env = false;
      bool br_blocked = false;
      char *br = json_extract_export_target(opts, s, len, pos, depth + 1, is_require, is_imports, &br_blocked, &branch_env, out_oom);
      if (branch_env) { saw_env = true; all_same = false; }
      if (!br) {
        if (is_env || is_def) all_same = false;
      } else {
        if (!ref_target) {
          ref_target = bnd_strdup(br);
          if (!ref_target) { saw_env = true; all_same = false; if (out_oom) *out_oom = true; }
        } else if (strcmp(ref_target, br) != 0) all_same = false;
      }
      if (!res && !blocked && match && br_blocked) blocked = true;
      if (!res && !blocked && match && br && !(out_oom && *out_oom)) res = br;
      else free(br);
    } else if (!res && !blocked && match && !(out_oom && *out_oom)) {
      res = json_extract_export_target(opts, s, len, pos, depth + 1, is_require, is_imports, &blocked, out_env_cond, out_oom);
    } else {
      json_skip_value(s, len, pos);
    }
    if (is_def && def_is_str) hit_default = true;
    free(key);
    if (out_oom && *out_oom) break;
    json_skip_ws(s, len, pos);
    if (*pos < len && s[*pos] == ',') (*pos)++;
  }
  free(ref_target);
  if (out_oom && *out_oom) {
    free(res);
    if (out_env_cond) *out_env_cond = true;
    return NULL;
  }
  if (out_env_cond && ((saw_env && (!all_same || !res)) || (!all_same && !res))) {
    *out_env_cond = true;
  }
  if (*pos < len && s[*pos] == '}') (*pos)++;
  if (!res && blocked) *out_blocked = true;
  return res;
}

static void json_collect_export_targets(const char *s, size_t len, size_t *pos, int depth, bool is_require,
                                        const char *cond_pfx, char **out_targets, char **out_conds,
                                        uint32_t *out_cnt, uint32_t max_targets, bool *out_overflow) {
  if (depth > 32 || !json_skip_ws(s, len, pos)) return;
  if (s[*pos] == '"') {
    char *t = json_read_string(s, len, pos);
    if (!t) { if (out_overflow) *out_overflow = true; return; }
    /* Node.js exports targets must stay inside the package (`./...`, no `..` traversal, backslashes, or embedded NUL) */
    if (t[0] != '.' || t[1] != '/' || strchr(t, '\\') != NULL || strstr(t, "\xC0\x80") != NULL ||
        strstr(t, "/../") != NULL || (strlen(t) >= 3U && strcmp(t + strlen(t) - 3U, "/..") == 0)) {
      free(t);
      if (out_overflow) *out_overflow = true;
      return;
    }
    const char *cp = cond_pfx ? cond_pfx : "";
    for (uint32_t i = 0; i < *out_cnt; i++) {
      if (strcmp(out_targets[i], t) == 0 && (!out_conds || strcmp(out_conds[i] ? out_conds[i] : "", cp) == 0)) {
        free(t);
        return;
      }
    }
    if (*out_cnt < max_targets) {
      char *cdup = out_conds ? bnd_strdup(cp) : NULL;
      if (out_conds && !cdup) { free(t); if (out_overflow) *out_overflow = true; return; }
      out_targets[*out_cnt] = t;
      if (out_conds) out_conds[*out_cnt] = cdup;
      (*out_cnt)++;
    } else { free(t); if (out_overflow) *out_overflow = true; }
    return;
  }
  if (s[*pos] == '[') {
    (*pos)++;
    while (json_skip_ws(s, len, pos) && s[*pos] != ']') {
      size_t before = *pos;
      json_collect_export_targets(s, len, pos, depth + 1, is_require, cond_pfx, out_targets, out_conds, out_cnt, max_targets, out_overflow);
      if (*pos == before) json_skip_value(s, len, pos);
      if (*pos == before) break;
      json_skip_ws(s, len, pos);
      if (*pos < len && s[*pos] == ',') (*pos)++;
    }
    if (*pos < len && s[*pos] == ']') (*pos)++;
    return;
  }
  if (s[*pos] != '{') { json_skip_value(s, len, pos); return; }
  (*pos)++;
  bool hit_default = false;
  while (json_skip_ws(s, len, pos) && s[*pos] != '}') {
    if (s[*pos] != '"') break;
    char *key = json_read_string(s, len, pos);
    if (!key) { if (out_overflow) *out_overflow = true; break; }
    json_skip_ws(s, len, pos);
    if (*pos < len && s[*pos] == ':') (*pos)++;
    bool is_def = (strcmp(key, "default") == 0);
    bool ignored_branch = hit_default || (strcmp(key, "types") == 0) ||
                          (is_require && (strcmp(key, "import") == 0 || strcmp(key, "module") == 0)) ||
                          (!is_require && strcmp(key, "require") == 0);
    bool def_is_str = (is_def && json_skip_ws(s, len, pos) && s[*pos] == '"');
    if (!ignored_branch) {
      bool transport_only = (!is_require && strcmp(key, "import") == 0) ||
                            (is_require && strcmp(key, "require") == 0);
      if (transport_only) {
        json_collect_export_targets(s, len, pos, depth + 1, is_require, cond_pfx, out_targets, out_conds, out_cnt, max_targets, out_overflow);
      } else {
        size_t pl = cond_pfx ? strlen(cond_pfx) : 0U;
        size_t kl = strlen(key);
        char lenbuf[32];
        int ll = snprintf(lenbuf, sizeof(lenbuf), "%zu:", kl);
        char *child_pfx = (ll > 0) ? (char *)malloc(pl + (size_t)ll + kl + 2U) : NULL;
        if (!child_pfx) {
          if (out_overflow) *out_overflow = true;
          json_skip_value(s, len, pos);
        } else {
          if (pl) memcpy(child_pfx, cond_pfx, pl);
          memcpy(child_pfx + pl, lenbuf, (size_t)ll);
          memcpy(child_pfx + pl + (size_t)ll, key, kl);
          child_pfx[pl + (size_t)ll + kl] = ';';
          child_pfx[pl + (size_t)ll + kl + 1U] = '\0';
          json_collect_export_targets(s, len, pos, depth + 1, is_require, child_pfx, out_targets, out_conds, out_cnt, max_targets, out_overflow);
          free(child_pfx);
        }
      }
    } else {
      json_skip_value(s, len, pos);
    }
    if (is_def && def_is_str) hit_default = true;
    free(key);
    json_skip_ws(s, len, pos);
    if (*pos < len && s[*pos] == ',') (*pos)++;
  }
  if (*pos < len && s[*pos] == '}') (*pos)++;
}

static void pkg_json_push_legacy_target(const char *raw, const char *cond,
                                        char **out_targets, char **out_conds,
                                        uint32_t *cnt, uint32_t max_targets, bool *out_overflow) {
  if (!raw || !raw[0]) return;
  while (raw[0] == '.' && raw[1] == '/') raw += 2;
  if (!raw[0] || strchr(raw, '\\') != NULL || strstr(raw, "..") != NULL) return;
  size_t rl = strlen(raw);
  char *norm = (char *)malloc(rl + 3U);
  if (!norm) { if (out_overflow) *out_overflow = true; return; }
  norm[0] = '.';
  norm[1] = '/';
  memcpy(norm + 2, raw, rl + 1U);
  for (uint32_t i = 0; i < *cnt; i++) {
    if (strcmp(out_targets[i], norm) == 0 && (!out_conds || strcmp(out_conds[i] ? out_conds[i] : "", cond) == 0)) {
      free(norm);
      return;
    }
  }
  if (*cnt >= max_targets) { free(norm); if (out_overflow) *out_overflow = true; return; }
  char *cdup = out_conds ? bnd_strdup(cond) : NULL;
  if (out_conds && !cdup) { free(norm); if (out_overflow) *out_overflow = true; return; }
  out_targets[*cnt] = norm;
  if (out_conds) out_conds[*cnt] = cdup;
  (*cnt)++;
}

static uint32_t pkg_json_collect_export_targets(const char *s, size_t len, const char *subpath, bool is_require,
                                                char **out_targets, char **out_conds, uint32_t max_targets, bool *out_overflow) {
  uint32_t cnt = 0;
  if (out_overflow) *out_overflow = false;
  size_t pos = 0;
  if (!json_skip_ws(s, len, &pos) || s[pos] != '{') return 0;
  pos++;
  bool is_root = (strcmp(subpath, ".") == 0);
  bool has_exports = false;
  char *f_main = NULL, *f_module = NULL, *f_browser = NULL;
  while (json_skip_ws(s, len, &pos) && s[pos] != '}') {
    if (s[pos] != '"') break;
    char *key = json_read_string(s, len, &pos);
    if (!key) { if (out_overflow) *out_overflow = true; break; }
    json_skip_ws(s, len, &pos);
    if (pos < len && s[pos] == ':') pos++;
    if (strcmp(key, "exports") == 0) {
      has_exports = true;
      if (json_skip_ws(s, len, &pos)) {
        if ((s[pos] == '"' || s[pos] == '[') && is_root) {
          json_collect_export_targets(s, len, &pos, 0, is_require, "", out_targets, out_conds, &cnt, max_targets, out_overflow);
        } else if (s[pos] == '{') {
          size_t saved = pos;
          pos++;
          bool saw_sub = false;
          while (json_skip_ws(s, len, &pos) && s[pos] != '}') {
            if (s[pos] != '"') break;
            char *ek = json_read_string(s, len, &pos);
            if (!ek) { if (out_overflow) *out_overflow = true; break; }
            if (ek[0] == '.') saw_sub = true;
            json_skip_ws(s, len, &pos);
            if (pos < len && s[pos] == ':') pos++;
            if (strcmp(ek, subpath) == 0) {
              json_collect_export_targets(s, len, &pos, 0, is_require, "", out_targets, out_conds, &cnt, max_targets, out_overflow);
            } else {
              json_skip_value(s, len, &pos);
            }
            free(ek);
            json_skip_ws(s, len, &pos);
            if (pos < len && s[pos] == ',') pos++;
          }
          if (pos < len && s[pos] == '}') pos++;
          if (!saw_sub && is_root && cnt == 0U && !(out_overflow && *out_overflow)) {
            size_t p2 = saved;
            json_collect_export_targets(s, len, &p2, 0, is_require, "", out_targets, out_conds, &cnt, max_targets, out_overflow);
          }
        } else {
          json_skip_value(s, len, &pos);
        }
      }
      free(key);
      break;
    } else if (is_root && strcmp(key, "main") == 0 && json_skip_ws(s, len, &pos) && s[pos] == '"') {
      free(f_main); f_main = json_read_string(s, len, &pos);
      if (!f_main && out_overflow) *out_overflow = true;
    } else if (is_root && strcmp(key, "module") == 0 && json_skip_ws(s, len, &pos) && s[pos] == '"') {
      free(f_module); f_module = json_read_string(s, len, &pos);
      if (!f_module && out_overflow) *out_overflow = true;
    } else if (is_root && strcmp(key, "browser") == 0 && json_skip_ws(s, len, &pos) && s[pos] == '"') {
      free(f_browser); f_browser = json_read_string(s, len, &pos);
      if (!f_browser && out_overflow) *out_overflow = true;
    } else {
      json_skip_value(s, len, &pos);
    }
    free(key);
    json_skip_ws(s, len, &pos);
    if (pos < len && s[pos] == ',') pos++;
  }
  if (!has_exports && is_root && !(out_overflow && *out_overflow)) {
    const char *eff_main = (f_main && f_main[0]) ? f_main : "./index";
    pkg_json_push_legacy_target(eff_main, "4:node;", out_targets, out_conds, &cnt, max_targets, out_overflow);
    if (!is_require && f_module && f_module[0] && strcmp(f_module, eff_main) != 0) {
      pkg_json_push_legacy_target(f_module, "6:module;", out_targets, out_conds, &cnt, max_targets, out_overflow);
    }
    if (f_browser && f_browser[0] && strcmp(f_browser, eff_main) != 0 && (!f_module || strcmp(f_browser, f_module) != 0)) {
      pkg_json_push_legacy_target(f_browser, "7:browser;", out_targets, out_conds, &cnt, max_targets, out_overflow);
    }
  }
  free(f_main); free(f_module); free(f_browser);
  return cnt;
}

/* Match Node.js subpath pattern (`prefix*suffix`) against `subpath`.
 * Returns `strlen(prefix)` on match (setting `*out_cap` / `*out_cap_len`), or -1 on mismatch.
 * Of several patterns that match, the one with the longest prefix, then the longest key, decides. */
static int match_subpath_pattern(const char *pat, const char *subpath, const char **out_cap, size_t *out_cap_len) {
  const char *star = strchr(pat, '*');
  if (!star || strchr(star + 1, '*') != NULL) return -1;
  size_t plen = (size_t)(star - pat);
  size_t slen = strlen(star + 1);
  size_t len = strlen(subpath);
  if (len <= plen + slen) return -1; /* `*` stands for at least one character */
  if (memcmp(subpath, pat, plen) != 0) return -1;
  if (slen > 0 && memcmp(subpath + len - slen, star + 1, slen) != 0) return -1;
  if (out_cap) *out_cap = subpath + plen;
  if (out_cap_len) *out_cap_len = len - plen - slen;
  return (int)plen;
}

static char *subst_pattern_target(const char *target, const char *cap, size_t cap_len, bool *out_blocked) {
  if (!target) return NULL;
  const char *star = strchr(target, '*');
  if (!star) return bnd_strdup(target);
  /* The captured part must not climb out of the directory of the target: `pkg/a/../../x`. */
  for (size_t i = 0; i + 1U < cap_len; i++) {
    if (cap[i] == '.' && cap[i + 1U] == '.' && (i == 0 || cap[i - 1U] == '/' || cap[i - 1U] == '\\') &&
        (i + 2U == cap_len || cap[i + 2U] == '/' || cap[i + 2U] == '\\')) {
      *out_blocked = true;
      return NULL;
    }
  }
  size_t tlen = strlen(target);
  size_t cnt = 0;
  for (const char *p = target; *p; p++) if (*p == '*') cnt++;
  size_t out_len = tlen - cnt + cnt * cap_len;
  char *out = (char *)malloc(out_len + 1U);
  if (!out) return NULL;
  char *w = out;
  for (const char *p = target; *p; p++) {
    if (*p == '*') {
      if (cap_len > 0) { memcpy(w, cap, cap_len); w += cap_len; }
    } else {
      *w++ = *p;
    }
  }
  *w = '\0';
  return out;
}

/* Resolve package.json `imports` (`#...` subpath imports, supporting exact keys and `*` patterns). */
static char *pkg_json_resolve_imports(const tmt_bnd_options_t *opts, const char *s, size_t len, const char *spec, bool is_require, bool *out_env_cond, bool *out_oom) {
  size_t pos = 0;
  if (out_env_cond) *out_env_cond = false;
  if (!json_skip_ws(s, len, &pos) || s[pos] != '{') return NULL;
  pos++;
  char *exact_match = NULL;
  char *pat_match = NULL;
  bool exact_env = false;
  bool pat_env = false;
  bool exact_seen = false; /* the exact key decides, also when it gives no target */
  int best_plen = -1;
  size_t best_klen = 0;
  bool oom = false;
  while (json_skip_ws(s, len, &pos) && s[pos] != '}') {
    if (s[pos] != '"') break;
    char *key = json_read_string(s, len, &pos);
    if (!key) { oom = true; break; }
    json_skip_ws(s, len, &pos);
    if (pos < len && s[pos] == ':') pos++;
    if (strcmp(key, "imports") == 0 && json_skip_ws(s, len, &pos) && s[pos] == '{') {
      pos++;
      while (json_skip_ws(s, len, &pos) && s[pos] != '}') {
        if (s[pos] != '"') break;
        char *ik = json_read_string(s, len, &pos);
        if (!ik) { oom = true; break; }
        json_skip_ws(s, len, &pos);
        if (pos < len && s[pos] == ':') pos++;
        if (strcmp(ik, spec) == 0) {
          free(exact_match);
          exact_env = false;
          exact_seen = true;
          bool blocked = false;
          exact_match = json_extract_export_target(opts, s, len, &pos, 0, is_require, true, &blocked, &exact_env, &oom);
        } else {
          const char *cap = NULL;
          size_t cap_len = 0;
          int plen = match_subpath_pattern(ik, spec, &cap, &cap_len);
          if (plen > best_plen || (plen >= 0 && plen == best_plen && strlen(ik) > best_klen)) {
            bool cur_env = false, blocked = false;
            char *raw = json_extract_export_target(opts, s, len, &pos, 0, is_require, true, &blocked, &cur_env, &oom);
            free(pat_match);
            pat_match = NULL;
            best_plen = plen;
            best_klen = strlen(ik);
            pat_env = cur_env;
            if (raw) {
              pat_match = subst_pattern_target(raw, cap, cap_len, &blocked);
              free(raw);
              if (!pat_match && !blocked) oom = true;
            }
          } else {
            json_skip_value(s, len, &pos);
          }
        }
        free(ik);
        if (oom) break;
        json_skip_ws(s, len, &pos);
        if (pos < len && s[pos] == ',') pos++;
      }
      if (pos < len && s[pos] == '}') pos++;
      free(key);
      break;
    } else {
      json_skip_value(s, len, &pos);
    }
    free(key);
    json_skip_ws(s, len, &pos);
    if (pos < len && s[pos] == ',') pos++;
  }
  if (oom) { free(exact_match); free(pat_match); if (out_oom) *out_oom = true; return NULL; }
  if (exact_seen) { free(pat_match); if (out_env_cond && exact_env) *out_env_cond = true; return exact_match; }
  if (pat_match && out_env_cond && pat_env) *out_env_cond = true;
  return pat_match;
}

/* Resolve package.json `exports`, else the main fields, for `subpath` ("." or "./sub"). The main fields are `module` then
 * `main` for an import and `main` then `module` for a require, after `browser` when the platform is the browser.
 * If `exports` is present and blocks/omits `subpath` (e.g. `"./internal": null`), sets `*exports_blocked = true`. */
static char *pkg_json_resolve_entry(const tmt_bnd_options_t *opts, const char *s, size_t len, const char *subpath, bool is_require,
                                    bool *exports_blocked, bool *out_has_exports, bool *out_env_cond, bool *out_oom) {
  *exports_blocked = false;
  *out_has_exports = false;
  if (out_env_cond) *out_env_cond = false;
  size_t pos = 0;
  if (!json_skip_ws(s, len, &pos) || s[pos] != '{') return NULL;
  pos++;
  bool has_exports = false;
  bool oom = false;
  char *exp_match = NULL, *pat_match = NULL, *f_module = NULL, *f_browser = NULL, *f_main = NULL;
  int best_plen = -1;
  size_t best_klen = 0;
  bool exact_seen = false; /* the exact key decides, also when it gives no target */
  bool target_blocked = false;
  bool is_root = (strcmp(subpath, ".") == 0);
  while (json_skip_ws(s, len, &pos) && s[pos] != '}') {
    if (s[pos] != '"') break;
    char *key = json_read_string(s, len, &pos);
    if (!key) { oom = true; break; }
    json_skip_ws(s, len, &pos);
    if (pos < len && s[pos] == ':') pos++;
    if (strcmp(key, "exports") == 0) {
      has_exports = true;
      if (json_skip_ws(s, len, &pos)) {
        if ((s[pos] == '"' || s[pos] == '[') && is_root) {
          free(exp_match); exp_match = json_extract_export_target(opts, s, len, &pos, 0, is_require, false, &target_blocked, out_env_cond, &oom);
        } else if (s[pos] == '{') {
          size_t saved = pos;
          pos++;
          bool saw_subpath_keys = false;
          while (json_skip_ws(s, len, &pos) && s[pos] != '}') {
            if (s[pos] != '"') break;
            char *ek = json_read_string(s, len, &pos);
            if (!ek) { oom = true; break; }
            if (ek[0] == '.') saw_subpath_keys = true;
            json_skip_ws(s, len, &pos);
            if (pos < len && s[pos] == ':') pos++;
            if (strcmp(ek, subpath) == 0) {
              free(exp_match);
              exact_seen = true;
              exp_match = json_extract_export_target(opts, s, len, &pos, 0, is_require, false, &target_blocked, out_env_cond, &oom);
            } else if (ek[0] == '.' && strchr(ek, '*') != NULL) {
              const char *cap = NULL;
              size_t cap_len = 0;
              int plen = match_subpath_pattern(ek, subpath, &cap, &cap_len);
              if (plen > best_plen || (plen >= 0 && plen == best_plen && strlen(ek) > best_klen)) {
                bool pat_blocked = false;
                char *raw = json_extract_export_target(opts, s, len, &pos, 0, is_require, false, &pat_blocked, out_env_cond, &oom);
                free(pat_match);
                pat_match = NULL;
                best_plen = plen;
                best_klen = strlen(ek);
                if (raw) {
                  pat_match = subst_pattern_target(raw, cap, cap_len, &pat_blocked);
                  free(raw);
                  if (!pat_match && !pat_blocked) oom = true;
                }
              } else {
                json_skip_value(s, len, &pos);
              }
            } else {
              json_skip_value(s, len, &pos);
            }
            free(ek);
            if (oom) break;
            json_skip_ws(s, len, &pos);
            if (pos < len && s[pos] == ',') pos++;
          }
          if (pos < len && s[pos] == '}') pos++;
          if (!oom && !saw_subpath_keys && !exp_match && !pat_match && is_root && !(out_env_cond && *out_env_cond)) {
            pos = saved;
            exp_match = json_extract_export_target(opts, s, len, &pos, 0, is_require, false, &target_blocked, out_env_cond, &oom);
          }
        } else {
          json_skip_value(s, len, &pos);
        }
      }
    } else if (is_root && strcmp(key, "module") == 0 && json_skip_ws(s, len, &pos) && s[pos] == '"') {
      free(f_module); f_module = json_read_string(s, len, &pos);
      if (!f_module) oom = true;
    } else if (is_root && strcmp(key, "browser") == 0 && json_skip_ws(s, len, &pos) && s[pos] == '"') {
      free(f_browser); f_browser = json_read_string(s, len, &pos);
      if (!f_browser) oom = true;
    } else if (is_root && strcmp(key, "main") == 0 && json_skip_ws(s, len, &pos) && s[pos] == '"') {
      free(f_main); f_main = json_read_string(s, len, &pos);
      if (!f_main) oom = true;
    } else {
      json_skip_value(s, len, &pos);
    }
    free(key);
    if (oom) break;
    json_skip_ws(s, len, &pos);
    if (pos < len && s[pos] == ',') pos++;
  }
  if (oom) {
    free(exp_match); free(pat_match); free(f_module); free(f_browser); free(f_main);
    if (out_oom) *out_oom = true;
    *exports_blocked = true;
    if (out_env_cond) *out_env_cond = true;
    return NULL;
  }
  *out_has_exports = has_exports;
  if (has_exports) {
    free(f_module); free(f_browser); free(f_main);
    char *chosen = exp_match || exact_seen ? exp_match : pat_match;
    if (chosen != pat_match) free(pat_match);
    if (!chosen) *exports_blocked = true;
    return chosen;
  }
  free(pat_match);
  if (out_env_cond && is_root) {
    const char *eff_main = (f_main && f_main[0]) ? f_main : "./index";
    if ((f_browser && strcmp(f_browser, eff_main) != 0) ||
        (!is_require && f_module && strcmp(f_module, eff_main) != 0)) {
      *out_env_cond = true;
    }
  }
  /* `browser` names the build for browsers: first for that platform, and never read for another one. */
  char *res = opts->platform == TMT_BND_PLATFORM_BROWSER ? f_browser : NULL;
  if (!res) res = is_require ? (f_main ? f_main : f_module) : (f_module ? f_module : f_main);
  if (f_module && f_module != res) free(f_module);
  if (f_browser && f_browser != res) free(f_browser);
  if (f_main && f_main != res) free(f_main);
  return res;
}

static bool pkg_json_is_type_module(const char *s, size_t len) {
  size_t pos = 0;
  if (!json_skip_ws(s, len, &pos) || s[pos] != '{') return false;
  pos++;
  while (json_skip_ws(s, len, &pos) && s[pos] != '}') {
    if (s[pos] != '"') break;
    char *key = json_read_string(s, len, &pos);
    if (!key) break;
    json_skip_ws(s, len, &pos);
    if (pos < len && s[pos] == ':') pos++;
    if (strcmp(key, "type") == 0 && json_skip_ws(s, len, &pos) && s[pos] == '"') {
      char *val = json_read_string(s, len, &pos);
      bool is_mod = (val && strcmp(val, "module") == 0);
      free(val);
      free(key);
      return is_mod;
    } else {
      json_skip_value(s, len, &pos);
    }
    free(key);
    json_skip_ws(s, len, &pos);
    if (pos < len && s[pos] == ',') pos++;
  }
  return false;
}

/* True when the last segment of the path `p[0..n)` is `node_modules`. */
static bool bnd_path_is_node_modules_n(_array const uint8_t *p, size_t n)
  _requires(p._length >= n)
  _ensures(n < 12U ==> !return)
  _ensures((n > 12U && p[n - 13U] != '/') ==> !return)
  _ensures((n >= 12U && (p[n - 12U] != 'n' || p[n - 1U] != 's')) ==> !return)
{
  if (n < 12U || p[n - 12U] != 'n' || p[n - 1U] != 's') return false;
  if (n > 12U && p[n - 13U] != '/') return false;
  return memcmp(p + (n - 12U), "node_modules", 12U) == 0;
}

static bool path_is_node_modules_dir(const char *p) {
  if (!p) return false;
  return bnd_path_is_node_modules_n((const uint8_t *)p, strlen(p));
}

static bool resolver_check_pkg_type_module(bnd_resolver_t *r, const char *mod_path) {
  if (!mod_path) return false;
  size_t plen = strlen(mod_path);
  if (plen >= 4U && (strcmp(mod_path + plen - 4U, ".cjs") == 0 || strcmp(mod_path + plen - 4U, ".cts") == 0)) return false;
  if (plen >= 4U && (strcmp(mod_path + plen - 4U, ".mjs") == 0 || strcmp(mod_path + plen - 4U, ".mts") == 0)) return true;
  char *dir = path_dirname(mod_path);
  if (!dir) return false;
  uint64_t dh = bnd_fnv1a_cstr(dir);
  int8_t cached = bool_cache_get(&r->type_mod_cache, dh);
  if (cached >= 0) {
    free(dir);
    return cached != 0;
  }
  uint64_t visited_hashes[64];
  int visited_count = 0;
  char *cur = dir;
  bool is_mod = false;
  for (int depth = 0; cur; depth++) {
    if (path_is_node_modules_dir(cur)) {
      is_mod = false;
      break;
    }
    uint64_t ch = (depth == 0) ? dh : bnd_fnv1a_cstr(cur);
    if (depth > 0) {
      int8_t pc = bool_cache_get(&r->type_mod_cache, ch);
      if (pc >= 0) { is_mod = (pc != 0); break; }
    }
    if (visited_count < 64) visited_hashes[visited_count++] = ch;
    char *pkg = path_join_norm(cur, "package.json");
    if (pkg) {
      uint32_t jlen = 0;
      uint8_t *pdata = resolver_read_file(r, pkg, &jlen);
      free(pkg);
      if (pdata) {
        is_mod = pkg_json_is_type_module((const char *)pdata, (size_t)jlen);
        free(pdata);
        break;
      }
    }
    char *parent = path_dirname(cur);
    if (!parent || strcmp(parent, cur) == 0) { free(parent); break; }
    free(cur);
    cur = parent;
  }
  free(cur);
  for (int i = 0; i < visited_count; i++) {
    bool_cache_set(&r->type_mod_cache, visited_hashes[i], is_mod);
  }
  return is_mod;
}

static char *resolver_resolve_path(bnd_resolver_t *r, const char *from_file, const char *spec, bool is_require,
                                   bool *out_blocked, bool *out_env_cond) {
  if (out_blocked) *out_blocked = false;
  if (out_env_cond) *out_env_cond = false;
  if (!spec || !spec[0]) return NULL;
  if (is_relative_spec(spec)) {
    char *dir = path_dirname(from_file);
    if (!dir) { r->oom = true; return NULL; }
    char *joined = path_join_norm(dir, spec);
    free(dir);
    if (!joined) { r->oom = true; return NULL; }
    char *found = resolver_probe(r, joined, BND_DIRECTORY_SPEC(spec));
    free(joined);
    return found;
  }
  if (spec[0] == '#') {
    /* Subpath imports (`package.json` `"imports"`): walk up to nearest package.json */
    char *cur = path_dirname(from_file);
    if (!cur) r->oom = true;
    for (int depth = 0; depth < 64 && cur; depth++) {
      char *pkg_json = path_join_norm(cur, "package.json");
      if (!pkg_json) r->oom = true;
      if (pkg_json) {
        uint32_t plen = 0;
        uint8_t *pdata = resolver_read_file_m(r, pkg_json, &plen);
        if (pdata) {
          bool imp_oom = false;
          bool imp_env = false;
          char *target = pkg_json_resolve_imports(r->opts, (const char *)pdata, (size_t)plen, spec, is_require, &imp_env, &imp_oom);
          if (out_env_cond && imp_env) *out_env_cond = true;
          free(pdata);
          if (imp_oom) r->oom = true;
          if (target) {
            char *found = NULL;
            if (is_relative_spec(target)) {
              char *joined = path_join_norm(cur, target);
              if (joined) { found = resolver_probe(r, joined, BND_DIRECTORY_SPEC(target)); free(joined); }
              else r->oom = true;
            } else if (target[0] != '#') {
              bool rec_env = false;
              found = resolver_resolve_path(r, pkg_json, target, is_require, out_blocked, &rec_env);
              if (out_env_cond && (imp_env || rec_env)) *out_env_cond = true;
            }
            free(target);
            free(pkg_json);
            free(cur);
            return found;
          }
          if (out_blocked) *out_blocked = true;
          free(pkg_json);
          free(cur);
          return NULL;
        }
        free(pkg_json);
      }
      char *parent = path_dirname(cur);
      if (!parent) r->oom = true;
      if (!parent || strcmp(parent, cur) == 0) { free(parent); break; }
      free(cur);
      cur = parent;
    }
    free(cur);
    return NULL;
  }
  /* Bare specifier: try node_modules (with package.json exports/module/main) if enabled */
  if (r->opts->flags & TMT_BND_OPT_RESOLVE_NM) {
    /* Split bare spec into package name (`pkg` or `@scope/pkg`) and subpath (`.` or `./sub`) */
    const char *slash = strchr(spec, '/');
    if (spec[0] == '@' && slash) slash = strchr(slash + 1, '/');
    char *pkg_name = slash ? bnd_strndup(spec, (size_t)(slash - spec)) : bnd_strdup(spec);
    char *subpath = NULL;
    if (slash && slash[1] != '\0') {
      size_t sl = strlen(slash);
      subpath = (char *)malloc(sl + 2U);
      if (subpath) { subpath[0] = '.'; memcpy(subpath + 1, slash, sl + 1U); }
    } else {
      subpath = bnd_strdup(".");
    }

    char *cur = path_dirname(from_file);
    if (!pkg_name || !subpath || !cur) r->oom = true;
    for (int depth = 0; depth < 64 && cur; depth++) {
      char *nm = path_join_norm(cur, "node_modules");
      if (!nm) r->oom = true;
      if (nm) {
        if (pkg_name && subpath) {
          char *pkg_dir = path_join_norm(nm, pkg_name);
          if (!pkg_dir) r->oom = true;
          if (pkg_dir) {
            char *pkg_json = path_join_norm(pkg_dir, "package.json");
            if (!pkg_json) r->oom = true;
            if (pkg_json) {
              uint32_t plen = 0;
              uint8_t *pdata = resolver_read_file_m(r, pkg_json, &plen);
              free(pkg_json);
              if (pdata) {
                bool exports_blocked = false, has_exports = false, entry_oom = false;
                char *target = pkg_json_resolve_entry(r->opts, (const char *)pdata, (size_t)plen, subpath, is_require, &exports_blocked, &has_exports, out_env_cond,
                                                      &entry_oom);
                if (entry_oom) r->oom = true;
                free(pdata);
                if (exports_blocked) {
                  /* Package `exports` explicitly restricts/omits this subpath: do NOT fall back to direct probe! */
                  if (out_blocked) *out_blocked = true;
                  free(target); free(pkg_dir); free(nm); free(cur); free(pkg_name); free(subpath);
                  return NULL;
                }
                if (target) {
                  char *joined = path_join_norm(pkg_dir, target);
                  bool directory_only = BND_DIRECTORY_SPEC(target);
                  free(target);
                  if (!joined) r->oom = true;
                  if (joined) {
                    char *found = resolver_probe(r, joined, directory_only);
                    free(joined);
                    if (found) { free(pkg_dir); free(nm); free(cur); free(pkg_name); free(subpath); return found; }
                  }
                }
                if (has_exports) {
                  if (out_blocked) *out_blocked = true;
                  free(pkg_dir); free(nm); free(cur); free(pkg_name); free(subpath);
                  return NULL;
                }
              }
            }
            free(pkg_dir);
          }
        }
        char *pkg_base = path_join_norm(nm, spec);
        free(nm);
        if (!pkg_base) r->oom = true;
        if (pkg_base) {
          char *found = resolver_probe(r, pkg_base, BND_DIRECTORY_SPEC(spec));
          free(pkg_base);
          if (found) { free(cur); free(pkg_name); free(subpath); return found; }
        }
      }
      char *parent = path_dirname(cur);
      if (!parent) r->oom = true;
      if (!parent || strcmp(parent, cur) == 0) { free(parent); break; }
      free(cur);
      cur = parent;
    }
    free(cur);
    free(pkg_name);
    free(subpath);
  }
  return NULL;
}

static uint32_t resolver_collect_export_paths(bnd_resolver_t *r, const char *from_file, const char *spec,
                                              bool is_require, char **out_paths, char **out_conds,
                                              uint32_t max_paths, uint64_t *out_pkg_key) {
  if (out_pkg_key) *out_pkg_key = 0ULL;
  if (!from_file || !spec || !spec[0] || is_relative_spec(spec)) return 0;
  const char *slash = strchr(spec, '/');
  if (spec[0] == '@' && slash) slash = strchr(slash + 1, '/');
  char *pkg_name = slash ? bnd_strndup(spec, (size_t)(slash - spec)) : bnd_strdup(spec);
  char *subpath = NULL;
  if (slash && slash[1] != '\0') {
    size_t sl = strlen(slash);
    subpath = (char *)malloc(sl + 2U);
    if (subpath) { subpath[0] = '.'; memcpy(subpath + 1, slash, sl + 1U); }
  } else {
    subpath = bnd_strdup(".");
  }
  if (!pkg_name || !subpath) { free(pkg_name); free(subpath); return 0; }
  char *cur = path_dirname(from_file);
  uint32_t out_cnt = 0;
  for (int up = 0; cur && up < 32 && out_cnt == 0U; up++) {
    char *nm = path_join_norm(cur, "node_modules");
    if (nm) {
      char *pkg_dir = path_join_norm(nm, pkg_name);
      free(nm);
      if (pkg_dir) {
        char *pj = path_join_norm(pkg_dir, "package.json");
        if (pj) {
          uint32_t pj_len = 0;
          uint8_t *pj_data = resolver_read_file(r, pj, &pj_len);
          free(pj);
          if (pj_data) {
            char *raw_targets[16];
            char *raw_conds[16];
            memset(raw_conds, 0, sizeof(raw_conds));
            bool overflow = false;
            uint32_t raw_cnt = pkg_json_collect_export_targets((const char *)pj_data, pj_len, subpath, is_require, raw_targets, out_conds ? raw_conds : NULL, 16U, &overflow);
            free(pj_data);
            if (overflow) {
              for (uint32_t i = 0; i < raw_cnt; i++) { free(raw_targets[i]); free(raw_conds[i]); }
              free(pkg_dir);
              break;
            }
            size_t pkg_dir_len = strlen(pkg_dir);
            for (uint32_t i = 0; i < raw_cnt; i++) {
              char *joined = path_join_norm(pkg_dir, raw_targets[i]);
              bool directory_only = BND_DIRECTORY_SPEC(raw_targets[i]);
              free(raw_targets[i]);
              if (!joined || strncmp(joined, pkg_dir, pkg_dir_len) != 0 ||
                  (joined[pkg_dir_len] != '/' && joined[pkg_dir_len] != '\\')) {
                free(joined);
                free(raw_conds[i]);
                for (uint32_t k = 0; k < out_cnt; k++) { free(out_paths[k]); if (out_conds) free(out_conds[k]); }
                out_cnt = 0;
                for (uint32_t k = i + 1U; k < raw_cnt; k++) { free(raw_targets[k]); free(raw_conds[k]); }
                break;
              }
              char *found = resolver_probe(r, joined, directory_only);
              free(joined);
              if (!found) {
                free(raw_conds[i]);
                for (uint32_t k = 0; k < out_cnt; k++) { free(out_paths[k]); if (out_conds) free(out_conds[k]); }
                out_cnt = 0;
                for (uint32_t k = i + 1U; k < raw_cnt; k++) { free(raw_targets[k]); free(raw_conds[k]); }
                break;
              }
              if (out_cnt < max_paths) {
                out_paths[out_cnt] = found;
                if (out_conds) out_conds[out_cnt] = raw_conds[i];
                else free(raw_conds[i]);
                out_cnt++;
              } else { free(found); free(raw_conds[i]); }
            }
            if (out_pkg_key && out_cnt > 0U) {
              uint64_t pk = bnd_fnv1a((const uint8_t *)pkg_dir, pkg_dir_len);
              pk ^= (bnd_fnv1a_cstr(subpath) * 0x9E3779B97F4A7C15ULL);
              *out_pkg_key = pk ? pk : 1ULL;
            }
            free(pkg_dir);
            break;
          }
        }
        free(pkg_dir);
      }
    }
    char *parent = path_dirname(cur);
    if (!parent || strcmp(parent, cur) == 0) { free(parent); break; }
    free(cur);
    cur = parent;
  }
  free(cur);
  free(pkg_name);
  free(subpath);
  return out_cnt;
}

static char *resolver_resolve(bnd_resolver_t *r, const char *from_file, const char *spec, bool is_require, bool *is_external) {
  *is_external = false;
  r->not_exported = false;
  if (!spec || !spec[0]) return NULL;
  /* tsconfig `paths` and `baseUrl` belong to the project, not to the packages it installed */
  const bool mapped = r->opts->path_pair_count > 0 && !is_relative_spec(spec) &&
    strncmp(from_file, "node_modules/", 13) != 0 && !strstr(from_file, "/node_modules/");
  /* A file of the project may carry the name of a Node module (`constants`, `events`) */
  const bool builtin_name = mapped && strncmp(spec, "node:", 5) != 0 && is_node_builtin(spec);
  if (resolver_is_external(r, spec, builtin_name)) {
    *is_external = true;
    return NULL;
  }
  const char *matched = NULL; /* the first pattern that fits is the only one tried, as in TypeScript */
  bool has_declaration = false;
  const size_t spec_len = strlen(spec);
  for (uint32_t i = 0; mapped && i < r->opts->path_pair_count; i++) {
    const char *key = r->opts->path_pairs[2U * i], *target = r->opts->path_pairs[2U * i + 1U];
    if (matched && strcmp(matched, key) != 0) break;
    const char *star = strchr(key, '*');
    const size_t before = star ? (size_t)(star - key) : strlen(key);
    const size_t after = star ? strlen(star + 1) : 0;
    if (star ? spec_len < before + after || memcmp(spec, key, before) != 0 || strcmp(spec + spec_len - after, star + 1) != 0
             : strcmp(spec, key) != 0) continue;
    matched = key;
    const char *hole = strchr(target, '*');
    const size_t head = hole ? (size_t)(hole - target) : strlen(target);
    const size_t fill = hole && star ? spec_len - before - after : 0;
    char *joined = (char *)malloc(strlen(target) + fill + 1U);
    if (!joined) { r->oom = true; return NULL; }
    memcpy(joined, target, head);
    memcpy(joined + head, spec + before, fill);
    strcpy(joined + head + fill, hole ? hole + 1 : "");
    bool directory_only = BND_DIRECTORY_SPEC(joined);
    char *base = normalize_posix_path(joined);
    free(joined);
    if (!base) { r->oom = true; return NULL; }
    /* Only a literal extension in the mapping overrides normal TS substitution. */
    const char *ext = strrchr(target, '.');
    bool exact = !directory_only && ext && !strpbrk(ext, "/*") && resolver_file_exists(r, base);
    char *file = exact ? bnd_strdup(base) : resolver_probe(r, base, directory_only);
    if (exact && !file) r->oom = true;
    if (!file && !r->oom) {
      /* Declarations alone describe a module that exists elsewhere */
      if (path_is_decl_file(base)) has_declaration = true;
      static const char *const decls[] = { ".d.ts", "/index.d.ts" };
      for (size_t k = 0; k < 2U && !has_declaration; k++) {
        const size_t bl = strlen(base);
        char *decl = (char *)malloc(bl + 12U);
        if (!decl) { r->oom = true; break; }
        memcpy(decl, base, bl);
        strcpy(decl + bl, decls[k]);
        uint32_t len = 0;
        uint8_t *data = resolver_read_file(r, decl, &len);
        if (data) has_declaration = true;
        free(data);
        free(decl);
      }
    }
    free(base);
    if (file || r->oom) return file;
  }
  if (builtin_name) {
    *is_external = true;
    return NULL;
  }
  bool blocked = false;
  char *found = resolver_resolve_path(r, from_file, spec, is_require, &blocked, NULL);
  r->not_exported = !found && blocked;
  /* An alias that names no file is a mistake in the project: left external it would fail only when the bundle runs */
  if (!found && matched && strcmp(matched, "*") != 0 && !has_declaration) return NULL;
  /* (Out of memory is no reason to keep a bare specifier external: the caller reports it.) */
  if (!found && !blocked && !r->oom && !is_relative_spec(spec)) *is_external = true;
  return found;
}

/* Lightweight on-demand cache for inspecting external ESM export graphs when a module has multiple external `export *`.
 * Distinguishes same-origin diamond re-exports from separate same-value declarations without bundling external files.
 * Each cached module carries an O(1) open-addressing hash index over `exports[]`. */
typedef struct {
  int32_t *slots; /* export index, or -1 */
  uint32_t cap;   /* power of 2 */
} ext_exp_ht_t;

typedef struct {
  uint32_t bcnt;
  int32_t mods[16];
  char *names[16];
  char *conds[16];
} ext_pkg_origin_t;

typedef struct {
  bnd_mod_t *mods;
  ext_exp_ht_t *hts;
  uint32_t count;
  uint32_t cap;
  bool oom;
  bool is_cjs_output;
  ext_pkg_origin_t *pkg_origins;
  uint32_t pkg_origin_cnt;
  uint32_t pkg_origin_cap;
  char **interned;
  uint32_t intern_cnt;
  uint32_t intern_cap;
} ext_exp_cache_t;

typedef enum {
  EXT_EXP_NOT_FOUND = 0,
  EXT_EXP_FOUND = 1,
  EXT_EXP_AMBIGUOUS = 2,
  EXT_EXP_UNKNOWN = 3,
} ext_exp_status_t;

static const char *ext_exp_intern_str(ext_exp_cache_t *c, const char *s) {
  if (!s) return "";
  for (uint32_t i = 0; i < c->intern_cnt; i++) {
    if (strcmp(c->interned[i], s) == 0) return c->interned[i];
  }
  if (c->intern_cnt >= c->intern_cap) {
    uint32_t ncap = c->intern_cap ? c->intern_cap * 2U : 32U;
    char **na = (char **)realloc(c->interned, (size_t)ncap * sizeof(char *));
    if (!na) { c->oom = true; return NULL; }
    c->interned = na;
    c->intern_cap = ncap;
  }
  char *dup = bnd_strdup(s);
  if (!dup) { c->oom = true; return NULL; }
  c->interned[c->intern_cnt++] = dup;
  return dup;
}

static void ext_exp_cache_free(ext_exp_cache_t *c) {
  for (uint32_t i = 0; i < c->count; i++) {
    bnd_mod_free(&c->mods[i]);
    free(c->hts[i].slots);
  }
  for (uint32_t i = 0; i < c->pkg_origin_cnt; i++) {
    for (uint32_t b = 0; b < c->pkg_origins[i].bcnt; b++) {
      free(c->pkg_origins[i].names[b]);
      free(c->pkg_origins[i].conds[b]);
    }
  }
  for (uint32_t i = 0; i < c->intern_cnt; i++) free(c->interned[i]);
  free(c->mods);
  free(c->hts);
  free(c->pkg_origins);
  free(c->interned);
  c->mods = NULL;
  c->hts = NULL;
  c->pkg_origins = NULL;
  c->interned = NULL;
  c->count = c->cap = 0U;
  c->pkg_origin_cnt = c->pkg_origin_cap = 0U;
  c->intern_cnt = c->intern_cap = 0U;
}

static int32_t ext_exp_ht_find(const bnd_mod_t *m, const ext_exp_ht_t *ht, const char *name) {
  if (!ht->slots || ht->cap == 0U) return -1;
  uint32_t mask = ht->cap - 1U;
  uint32_t idx = (uint32_t)bnd_fnv1a_cstr(name) & mask;
  for (;;) {
    int32_t ei = ht->slots[idx];
    if (ei < 0) return -1;
    if (m->exports[ei].exported_name && strcmp(m->exports[ei].exported_name, name) == 0) return ei;
    idx = (idx + 1U) & mask;
  }
}

static int32_t ext_exp_load_file(ext_exp_cache_t *c, bnd_resolver_t *r, char *resolved) {
  if (!resolved) return -1;
  for (uint32_t i = 0; i < c->count; i++) {
    if (c->mods[i].path && strcmp(c->mods[i].path, resolved) == 0) {
      free(resolved);
      return (int32_t)i;
    }
  }
  if (c->count >= 16384U) { free(resolved); return -1; }
  if (c->count >= c->cap) {
    uint32_t ncap = c->cap ? c->cap * 2U : 16U;
    bnd_mod_t *na = (bnd_mod_t *)realloc(c->mods, (size_t)ncap * sizeof(bnd_mod_t));
    if (!na) { free(resolved); c->oom = true; return -1; }
    c->mods = na;
    ext_exp_ht_t *nh = (ext_exp_ht_t *)realloc(c->hts, (size_t)ncap * sizeof(ext_exp_ht_t));
    if (!nh) { free(resolved); c->oom = true; return -1; }
    c->hts = nh;
    c->cap = ncap;
  }
  uint32_t flen = 0;
  uint8_t *fdata = resolver_read_file(r, resolved, &flen);
  if (!fdata) { free(resolved); return -1; }
  uint32_t idx = c->count++;
  bnd_mod_t *m = &c->mods[idx];
  memset(m, 0, sizeof(*m));
  c->hts[idx] = (ext_exp_ht_t){ NULL, 0U };
  m->path = resolved;
  m->raw_src = fdata;
  m->raw_len = flen;
  if (resolver_check_pkg_type_module(r, m->path)) m->has_esm = true;
  if (!bnd_parse_and_strip_module(m, false, NULL)) m->parse_failed = true;
  if (!m->parse_failed && !m->is_cjs && m->export_count > 0U) {
    uint32_t hcap = 16U;
    while (hcap < m->export_count * 2U) hcap <<= 1U;
    int32_t *slots = (int32_t *)malloc((size_t)hcap * sizeof(int32_t));
    if (!slots) { c->oom = true; }
    else {
      for (uint32_t k = 0; k < hcap; k++) slots[k] = -1;
      uint32_t mask = hcap - 1U;
      for (uint32_t e = 0; e < m->export_count; e++) {
        const char *en = m->exports[e].exported_name;
        if (!en) continue;
        uint32_t hi = (uint32_t)bnd_fnv1a_cstr(en) & mask;
        while (slots[hi] >= 0) {
          if (strcmp(m->exports[slots[hi]].exported_name, en) == 0) break;
          hi = (hi + 1U) & mask;
        }
        if (slots[hi] < 0) slots[hi] = (int32_t)e;
      }
      c->hts[idx] = (ext_exp_ht_t){ slots, hcap };
    }
  }
  return (int32_t)idx;
}

static uint32_t ext_exp_load_branches(ext_exp_cache_t *c, bnd_resolver_t *r, const char *from_file, const char *spec,
                                      bool is_cjs_req, int32_t out_mods[16], char *out_conds[16], uint64_t *out_pkg_key) {
  if (out_pkg_key) *out_pkg_key = 0ULL;
  if (out_conds) memset(out_conds, 0, 16U * sizeof(char *));
  if (!from_file || !spec) return 0;
  bool env_cond = false;
  char *resolved = resolver_resolve_path(r, from_file, spec, is_cjs_req, NULL, &env_cond);
  if (resolved && !env_cond) {
    int32_t m = ext_exp_load_file(c, r, resolved);
    if (m < 0) return 0;
    out_mods[0] = m;
    return 1U;
  }
  free(resolved);
  if (!env_cond) return 0;
  char *paths[16];
  char *conds[16];
  memset(conds, 0, sizeof(conds));
  uint32_t pcnt = resolver_collect_export_paths(r, from_file, spec, is_cjs_req, paths, out_conds ? conds : NULL, 16U, out_pkg_key);
  if (pcnt == 0U) return 0;
  uint32_t loaded = 0;
  for (uint32_t i = 0; i < pcnt; i++) {
    int32_t m = ext_exp_load_file(c, r, paths[i]);
    if (m < 0) {
      free(conds[i]);
      for (uint32_t k = 0; k < loaded; k++) { if (out_conds) { free(out_conds[k]); out_conds[k] = NULL; } }
      for (uint32_t k = i + 1U; k < pcnt; k++) { free(paths[k]); free(conds[k]); }
      return 0;
    }
    out_mods[loaded] = m;
    if (out_conds) out_conds[loaded] = conds[i];
    else free(conds[i]);
    loaded++;
  }
  return loaded;
}

static ext_exp_status_t ext_exp_resolve_spec_rec(ext_exp_cache_t *c, bnd_resolver_t *r,
                                                 const char *from_file, const char *spec,
                                                 bool is_cjs_req, bool explicit_ref, const char *name,
                                                 uint32_t depth, uint64_t *stack_keys, uint32_t sp, uint32_t *budget,
                                                 int32_t *out_mod, const char **out_name);

static bool ext_origin_is_known_esm(const ext_exp_cache_t *c, int32_t om) {
  if (om >= 0 && (uint32_t)om < c->count) return !c->mods[om].is_cjs;
  if (om <= -100000) return true;
  if (om <= -2) {
    uint32_t oid = (uint32_t)(-(om + 2));
    if (oid >= c->pkg_origin_cnt) return false;
    const ext_pkg_origin_t *po = &c->pkg_origins[oid];
    for (uint32_t b = 0; b < po->bcnt; b++) {
      if (!ext_origin_is_known_esm(c, po->mods[b])) return false;
    }
    return po->bcnt > 0U;
  }
  return false;
}

static ext_exp_status_t ext_exp_resolve_origin_rec(ext_exp_cache_t *c, bnd_resolver_t *r, int32_t mod_idx,
                                                   const char *name, uint32_t depth,
                                                   uint64_t *stack_keys, uint32_t sp, uint32_t *budget,
                                                   int32_t *out_mod, const char **out_name) {
  if (mod_idx < 0 || (uint32_t)mod_idx >= c->count || depth > 32U || sp >= 64U) return EXT_EXP_UNKNOWN;
  if (budget) {
    if (*budget == 0U) return EXT_EXP_UNKNOWN;
    (*budget)--;
  }
  uint64_t skey = (((uint64_t)(uint32_t)mod_idx + 1ULL) << 32) ^ bnd_fnv1a_cstr(name);
  for (uint32_t si = 0; si < sp; si++) {
    if (stack_keys[si] == skey) return EXT_EXP_NOT_FOUND; /* cyclic export* path (ECMA-262 ResolveExport) */
  }
  stack_keys[sp] = skey;
  const bnd_mod_t *m = &c->mods[mod_idx];
  if (m->parse_failed || m->is_cjs) return EXT_EXP_UNKNOWN;
  int32_t ei = ext_exp_ht_find(m, &c->hts[mod_idx], name);
  if (ei >= 0) {
    const bnd_export_t *ex = &m->exports[ei];
    if (ex->decl_idx >= 0) {
      *out_mod = mod_idx;
      *out_name = m->decls[ex->decl_idx].name;
      return EXT_EXP_FOUND;
    }
    if (ex->reexport_req >= 0 && (uint32_t)ex->reexport_req < m->req_count) {
      const bnd_req_t *rq = &m->reqs[ex->reexport_req];
      if (rq->ns_alias) {
        *out_mod = mod_idx;
        *out_name = ex->exported_name;
        return EXT_EXP_FOUND;
      }
      if (!rq->specifier || !ex->reexport_imported) return EXT_EXP_UNKNOWN;
      char *from_dup = bnd_strdup(m->path);
      char *spec_dup = bnd_strdup(rq->specifier);
      char *imp_dup = bnd_strdup(ex->reexport_imported);
      if (!from_dup || !spec_dup || !imp_dup) { free(from_dup); free(spec_dup); free(imp_dup); c->oom = true; return EXT_EXP_UNKNOWN; }
      ext_exp_status_t st = ext_exp_resolve_spec_rec(c, r, from_dup, spec_dup, false, true, imp_dup, depth + 1U, stack_keys, sp + 1U, budget, out_mod, out_name);
      free(from_dup); free(spec_dup); free(imp_dup);
      return (st == EXT_EXP_NOT_FOUND) ? EXT_EXP_UNKNOWN : st;
    }
    /* `import { x } from './u'; export { x };` */
    if (ex->local_name) {
      for (uint32_t ii = 0; ii < m->import_count; ii++) {
        const bnd_import_binding_t *ib = &m->imports[ii];
        if (!ib->local_name || strcmp(ib->local_name, ex->local_name) != 0) continue;
        if (ib->is_namespace) {
          *out_mod = mod_idx;
          *out_name = ex->exported_name;
          return EXT_EXP_FOUND;
        }
        if (ib->req_idx >= m->req_count || !m->reqs[ib->req_idx].specifier || !ib->imported_name) return EXT_EXP_UNKNOWN;
        char *from_dup = bnd_strdup(m->path);
        char *spec_dup = bnd_strdup(m->reqs[ib->req_idx].specifier);
        char *imp_dup = bnd_strdup(ib->imported_name);
        if (!from_dup || !spec_dup || !imp_dup) { free(from_dup); free(spec_dup); free(imp_dup); c->oom = true; return EXT_EXP_UNKNOWN; }
        ext_exp_status_t st = ext_exp_resolve_spec_rec(c, r, from_dup, spec_dup, false, true, imp_dup, depth + 1U, stack_keys, sp + 1U, budget, out_mod, out_name);
        free(from_dup); free(spec_dup); free(imp_dup);
        return (st == EXT_EXP_NOT_FOUND) ? EXT_EXP_UNKNOWN : st;
      }
      return EXT_EXP_UNKNOWN;
    }
  }
  if (strcmp(name, "default") == 0) return EXT_EXP_NOT_FOUND;
  bool any_found = false, any_unknown = false;
  int32_t hit_mod = -1;
  const char *hit_name = NULL;
  uint32_t req_cnt = m->req_count;
  for (uint32_t ri = 0; ri < req_cnt; ri++) {
    m = &c->mods[mod_idx]; /* re-index after possible realloc in ext_exp_load */
    const bnd_req_t *rq = &m->reqs[ri];
    if (!rq->is_star_reexport || rq->ns_alias || !rq->specifier) continue;
    char *from_dup = bnd_strdup(m->path);
    char *spec_dup = bnd_strdup(rq->specifier);
    if (!from_dup || !spec_dup) { free(from_dup); free(spec_dup); c->oom = true; any_unknown = true; continue; }
    int32_t sm = -1;
    const char *sn = NULL;
    ext_exp_status_t st = ext_exp_resolve_spec_rec(c, r, from_dup, spec_dup, false, false, name, depth + 1U, stack_keys, sp + 1U, budget, &sm, &sn);
    free(from_dup); free(spec_dup);
    if (st == EXT_EXP_AMBIGUOUS) return EXT_EXP_AMBIGUOUS;
    if (st == EXT_EXP_UNKNOWN) { any_unknown = true; continue; }
    if (st == EXT_EXP_FOUND) {
      if (!any_found) { any_found = true; hit_mod = sm; hit_name = sn; }
      else if (hit_mod != sm || !hit_name || !sn || strcmp(hit_name, sn) != 0) return EXT_EXP_AMBIGUOUS;
    }
  }
  if (any_unknown) return EXT_EXP_UNKNOWN;
  if (any_found) { *out_mod = hit_mod; *out_name = hit_name; return EXT_EXP_FOUND; }
  return EXT_EXP_NOT_FOUND;
}

static bool ext_cond_is_subset(const char *sub, const char *sup) {
  if (!sub || !sub[0]) return true;
  const char *p = sub;
  while (*p) {
    const char *colon = strchr(p, ':');
    if (!colon) return false;
    size_t clen = (size_t)strtoul(p, NULL, 10);
    const char *cstr = colon + 1;
    if (strlen(cstr) < clen || cstr[clen] != ';') return false;
    if (!(clen == 7U && memcmp(cstr, "default", 7U) == 0)) {
      bool found = false;
      const char *q = sup ? sup : "";
      while (*q) {
        const char *qc = strchr(q, ':');
        if (!qc) break;
        size_t qlen = (size_t)strtoul(q, NULL, 10);
        const char *qstr = qc + 1;
        if (strlen(qstr) < qlen || qstr[qlen] != ';') break;
        if (qlen == clen && memcmp(qstr, cstr, clen) == 0) { found = true; break; }
        q = qstr + qlen + 1;
      }
      if (!found) return false;
    }
    p = cstr + clen + 1;
  }
  return true;
}

static bool ext_pkg_origins_equiv(const ext_pkg_origin_t *po, const int32_t *tup_mods,
                                  const char *const *tup_names, char *const *bconds, uint32_t bcnt) {
  if (po->bcnt == bcnt) {
    bool exact = true;
    for (uint32_t b = 0; b < bcnt; b++) {
      if (po->mods[b] != tup_mods[b] ||
          strcmp(po->names[b] ? po->names[b] : "", tup_names[b]) != 0 ||
          strcmp(po->conds[b] ? po->conds[b] : "", bconds[b] ? bconds[b] : "") != 0) {
        exact = false;
        break;
      }
    }
    if (exact) return true;
  }
  /* Semantic equivalence over all non-`default` condition atoms occurring in either table. */
  const char *atoms[16];
  size_t atom_lens[16];
  uint32_t natoms = 0U;
  int32_t imp_idx = -1, req_idx = -1;
  for (uint32_t side = 0; side < 2U; side++) {
    uint32_t n = side == 0U ? po->bcnt : bcnt;
    for (uint32_t b = 0; b < n; b++) {
      const char *p = side == 0U ? (po->conds[b] ? po->conds[b] : "") : (bconds[b] ? bconds[b] : "");
      while (*p) {
        const char *colon = strchr(p, ':');
        if (!colon) break;
        size_t clen = (size_t)strtoul(p, NULL, 10);
        const char *cstr = colon + 1;
        if (strlen(cstr) < clen || cstr[clen] != ';') break;
        if (!(clen == 7U && memcmp(cstr, "default", 7U) == 0)) {
          bool dup = false;
          for (uint32_t a = 0; a < natoms; a++) {
            if (atom_lens[a] == clen && memcmp(atoms[a], cstr, clen) == 0) { dup = true; break; }
          }
          if (!dup) {
            if (natoms >= 12U) return false;
            if (clen == 6U && memcmp(cstr, "import", 6U) == 0) imp_idx = (int32_t)natoms;
            else if (clen == 7U && memcmp(cstr, "require", 7U) == 0) req_idx = (int32_t)natoms;
            atoms[natoms] = cstr;
            atom_lens[natoms] = clen;
            natoms++;
          }
        }
        p = cstr + clen + 1;
      }
    }
  }
  uint32_t po_masks[16], cur_masks[16];
  for (uint32_t side = 0; side < 2U; side++) {
    uint32_t n = side == 0U ? po->bcnt : bcnt;
    uint32_t *masks = side == 0U ? po_masks : cur_masks;
    for (uint32_t b = 0; b < n; b++) {
      uint32_t m = 0U;
      const char *p = side == 0U ? (po->conds[b] ? po->conds[b] : "") : (bconds[b] ? bconds[b] : "");
      while (*p) {
        const char *colon = strchr(p, ':');
        if (!colon) break;
        size_t clen = (size_t)strtoul(p, NULL, 10);
        const char *cstr = colon + 1;
        if (strlen(cstr) < clen || cstr[clen] != ';') break;
        if (!(clen == 7U && memcmp(cstr, "default", 7U) == 0)) {
          for (uint32_t a = 0; a < natoms; a++) {
            if (atom_lens[a] == clen && memcmp(atoms[a], cstr, clen) == 0) { m |= (1U << a); break; }
          }
        }
        p = cstr + clen + 1;
      }
      masks[b] = m;
    }
  }
  uint32_t total = 1U << natoms;
  for (uint32_t env = 0; env < total; env++) {
    if (imp_idx >= 0 && req_idx >= 0) {
      bool has_imp = (env & (1U << (uint32_t)imp_idx)) != 0U;
      bool has_req = (env & (1U << (uint32_t)req_idx)) != 0U;
      if (has_imp == has_req) continue; /* runtime is either ESM (`import`) or CJS (`require`), never both/neither */
    }
    int32_t m1 = -1, m2 = -1;
    const char *n1 = NULL, *n2 = NULL;
    for (uint32_t b = 0; b < po->bcnt; b++) {
      if ((env & po_masks[b]) == po_masks[b]) {
        m1 = po->mods[b];
        n1 = po->names[b] ? po->names[b] : "";
        break;
      }
    }
    for (uint32_t b = 0; b < bcnt; b++) {
      if ((env & cur_masks[b]) == cur_masks[b]) {
        m2 = tup_mods[b];
        n2 = tup_names[b] ? tup_names[b] : "";
        break;
      }
    }
    if (m1 != m2) return false;
    if (m1 != -1 && strcmp(n1, n2) != 0) return false;
  }
  return true;
}

static ext_exp_status_t ext_exp_resolve_spec_rec(ext_exp_cache_t *c, bnd_resolver_t *r,
                                                 const char *from_file, const char *spec,
                                                 bool is_cjs_req, bool explicit_ref, const char *name,
                                                 uint32_t depth, uint64_t *stack_keys, uint32_t sp, uint32_t *budget,
                                                 int32_t *out_mod, const char **out_name) {
  if (spec && is_node_builtin(spec)) {
    if (!explicit_ref || !name) return EXT_EXP_UNKNOWN;
    const char *canon = (strncmp(spec, "node:", 5U) == 0) ? (spec + 5U) : spec;
    size_t cl = strlen(canon), nl = strlen(name);
    char *key = (char *)malloc(cl + nl + 2U);
    if (!key) { c->oom = true; return EXT_EXP_UNKNOWN; }
    memcpy(key, canon, cl);
    key[cl] = '\x1f';
    memcpy(key + cl + 1U, name, nl + 1U);
    const char *interned = ext_exp_intern_str(c, key);
    free(key);
    if (!interned) return EXT_EXP_UNKNOWN;
    *out_mod = -100000;
    *out_name = interned;
    return EXT_EXP_FOUND;
  }
  int32_t bmods[16];
  char *bconds[16];
  uint64_t pkg_key = 0ULL;
  uint32_t bcnt = ext_exp_load_branches(c, r, from_file, spec, is_cjs_req, bmods, bconds, &pkg_key);
  if (bcnt == 0U) return EXT_EXP_UNKNOWN;
  if (bcnt == 1U) {
    free(bconds[0]);
    return ext_exp_resolve_origin_rec(c, r, bmods[0], name, depth, stack_keys, sp, budget, out_mod, out_name);
  }
  uint32_t found_cnt = 0U;
  bool same_origin = true;
  int32_t first_m = -1;
  const char *first_n = NULL;
  int32_t tup_mods[16];
  const char *tup_names[16];
  for (uint32_t i = 0; i < bcnt; i++) {
    int32_t bm = -1;
    const char *bn = NULL;
    ext_exp_status_t st = ext_exp_resolve_origin_rec(c, r, bmods[i], name, depth, stack_keys, sp, budget, &bm, &bn);
    if (st == EXT_EXP_AMBIGUOUS || st == EXT_EXP_UNKNOWN) {
      for (uint32_t k = 0; k < bcnt; k++) free(bconds[k]);
      return st;
    }
    if (st == EXT_EXP_FOUND) {
      while (bm <= -2 && bm > -100000 && bconds[i] && bconds[i][0]) {
        uint32_t sub_oid = (uint32_t)(-(bm + 2));
        if (sub_oid >= c->pkg_origin_cnt) break;
        const ext_pkg_origin_t *spo = &c->pkg_origins[sub_oid];
        int32_t pick = -1;
        for (uint32_t sb = 0; sb < spo->bcnt; sb++) {
          if (spo->conds[sb] && ext_cond_is_subset(spo->conds[sb], bconds[i])) {
            pick = (int32_t)sb;
            break;
          }
        }
        if (pick < 0) break;
        bool earlier_diff = false;
        for (uint32_t eb = 0; eb < (uint32_t)pick; eb++) {
          if (spo->mods[eb] != spo->mods[pick] ||
              !spo->names[eb] || !spo->names[pick] ||
              strcmp(spo->names[eb], spo->names[pick]) != 0) {
            earlier_diff = true;
            break;
          }
        }
        if (earlier_diff) {
          break;
        }
        bm = spo->mods[pick];
        bn = spo->names[pick];
      }
      if (found_cnt == 0U) { first_m = bm; first_n = bn; }
      else if (first_m != bm || !first_n || !bn || strcmp(first_n, bn) != 0) same_origin = false;
      tup_mods[found_cnt] = bm;
      tup_names[found_cnt] = bn ? bn : "";
      found_cnt++;
    }
  }
  if (found_cnt == 0U) {
    for (uint32_t k = 0; k < bcnt; k++) free(bconds[k]);
    return EXT_EXP_NOT_FOUND;
  }
  if (found_cnt < bcnt) {
    for (uint32_t k = 0; k < bcnt; k++) free(bconds[k]);
    return EXT_EXP_UNKNOWN;
  }
  if (same_origin) {
    for (uint32_t k = 0; k < bcnt; k++) free(bconds[k]);
    *out_mod = first_m;
    *out_name = first_n;
    return EXT_EXP_FOUND;
  }
  /* Intern exact per-branch (condition_path, origin_mod, origin_name) tuple across all reachable branches
   * so distinct subpaths with identical condition-to-declaration mapping match while swapped or distinct
   * conditions (e.g. `{browser, node}` vs `{node, browser}` or `{custom, node}`) never collide. */
  (void)pkg_key;
  int32_t oid = -1;
  for (uint32_t k = 0; k < c->pkg_origin_cnt; k++) {
    const ext_pkg_origin_t *po = &c->pkg_origins[k];
    if (ext_pkg_origins_equiv(po, tup_mods, tup_names, bconds, found_cnt)) {
      oid = (int32_t)k;
      break;
    }
  }
  if (oid < 0) {
    if (c->pkg_origin_cnt >= c->pkg_origin_cap) {
      uint32_t ncap = c->pkg_origin_cap ? c->pkg_origin_cap * 2U : 64U;
      ext_pkg_origin_t *na = (ext_pkg_origin_t *)realloc(c->pkg_origins, (size_t)ncap * sizeof(ext_pkg_origin_t));
      if (!na) {
        for (uint32_t k = 0; k < bcnt; k++) free(bconds[k]);
        c->oom = true;
        return EXT_EXP_UNKNOWN;
      }
      c->pkg_origins = na;
      c->pkg_origin_cap = ncap;
    }
    ext_pkg_origin_t entry;
    memset(&entry, 0, sizeof(entry));
    entry.bcnt = found_cnt;
    for (uint32_t b = 0; b < found_cnt; b++) {
      entry.mods[b] = tup_mods[b];
      entry.names[b] = bnd_strdup(tup_names[b]);
      entry.conds[b] = bconds[b];
      bconds[b] = NULL;
      if (!entry.names[b]) {
        for (uint32_t j = 0; j <= b; j++) { free(entry.names[j]); free(entry.conds[j]); }
        for (uint32_t k = b + 1U; k < bcnt; k++) free(bconds[k]);
        c->oom = true;
        return EXT_EXP_UNKNOWN;
      }
    }
    oid = (int32_t)c->pkg_origin_cnt++;
    c->pkg_origins[oid] = entry;
  } else {
    for (uint32_t k = 0; k < bcnt; k++) free(bconds[k]);
  }
  *out_mod = -(oid + 2);
  *out_name = "";
  return EXT_EXP_FOUND;
}

static ext_exp_status_t ext_exp_resolve_origin_branches(ext_exp_cache_t *c, bnd_resolver_t *r,
                                                        const char *from_file, const char *spec, bool is_cjs_req,
                                                        const char *name, int32_t *out_mod, const char **out_name,
                                                        bool *out_pkg_only) {
  *out_mod = -1;
  *out_name = NULL;
  if (out_pkg_only) *out_pkg_only = false;
  uint64_t stack_keys[64];
  uint32_t budget = 256U;
  return ext_exp_resolve_spec_rec(c, r, from_file, spec, is_cjs_req, false, name, 0U, stack_keys, 0U, &budget, out_mod, out_name);
}

typedef struct {
  const uint8_t **srcs;
  uint32_t *lens;
  uint32_t count;
  uint32_t cap;
} bnd_ext_cjs_srcs_t;

static void ext_exp_collect_names_rec(ext_exp_cache_t *c, bnd_resolver_t *r, int32_t mod_idx, bnd_u64_set_t *vis_mods,
                                      bnd_u64_set_t *seen, const char ***names, uint32_t *cnt, uint32_t *cap,
                                      bnd_ext_cjs_srcs_t *out_cjs, uint32_t depth) {
  (void)depth;
  if (mod_idx < 0 || (uint32_t)mod_idx >= c->count) return;
  uint32_t qcap = 64U, qh = 0U, qt = 0U;
  int32_t *q = (int32_t *)malloc((size_t)qcap * sizeof(int32_t));
  if (!q) { c->oom = true; return; }
  uint64_t mk0 = (uint64_t)(uint32_t)mod_idx + 1ULL;
  if (!bnd_u64_set_has(vis_mods, mk0)) {
    if (!bnd_u64_set_add(vis_mods, mk0)) { free(q); c->oom = true; return; }
    q[qt++] = mod_idx;
  }
  while (qh < qt && !c->oom) {
    int32_t cur_idx = q[qh++];
    if (cur_idx < 0 || (uint32_t)cur_idx >= c->count) continue;
    const bnd_mod_t *m = &c->mods[cur_idx];
    if (m->parse_failed) continue;
    if (m->is_cjs) {
      if (out_cjs && m->raw_src && m->raw_len > 0U) {
        if (out_cjs->count >= out_cjs->cap) {
          uint32_t nc = out_cjs->cap ? out_cjs->cap * 2U : 4U;
          const uint8_t **ns = (const uint8_t **)realloc(out_cjs->srcs, (size_t)nc * sizeof(const uint8_t *));
          uint32_t *nl = (uint32_t *)realloc(out_cjs->lens, (size_t)nc * sizeof(uint32_t));
          if (!ns || !nl) {
            free(ns ? ns : out_cjs->srcs);
            free(nl ? nl : out_cjs->lens);
            out_cjs->srcs = NULL; out_cjs->lens = NULL; out_cjs->count = out_cjs->cap = 0U;
            c->oom = true;
            break;
          }
          out_cjs->srcs = ns; out_cjs->lens = nl; out_cjs->cap = nc;
        }
        out_cjs->srcs[out_cjs->count] = m->raw_src;
        out_cjs->lens[out_cjs->count] = m->raw_len;
        out_cjs->count++;
      }
      continue;
    }
    for (uint32_t e = 0; e < m->export_count; e++) {
      const char *en = m->exports[e].exported_name;
      if (!en || strcmp(en, "default") == 0) continue;
      uint64_t h = bnd_fnv1a_cstr(en);
      if (bnd_u64_set_has(seen, h)) continue;
      if (!bnd_u64_set_add(seen, h)) { c->oom = true; break; }
      if (*cnt >= *cap) {
        uint32_t ncap = *cap ? *cap * 2U : 16U;
        const char **na = (const char **)realloc(*names, (size_t)ncap * sizeof(const char *));
        if (!na) { c->oom = true; break; }
        *names = na;
        *cap = ncap;
      }
      (*names)[(*cnt)++] = en;
    }
    if (c->oom) break;
    uint32_t req_cnt = m->req_count;
    for (uint32_t ri = 0; ri < req_cnt && !c->oom; ri++) {
      m = &c->mods[cur_idx];
      const bnd_req_t *rq = &m->reqs[ri];
      if (!rq->is_star_reexport || rq->ns_alias || !rq->specifier) continue;
      char *from_dup = bnd_strdup(m->path);
      char *spec_dup = bnd_strdup(rq->specifier);
      if (!from_dup || !spec_dup) { free(from_dup); free(spec_dup); c->oom = true; break; }
      int32_t bmods[16];
      uint32_t bcnt = ext_exp_load_branches(c, r, from_dup, spec_dup, false, bmods, NULL, NULL);
      free(from_dup); free(spec_dup);
      for (uint32_t bi = 0; bi < bcnt; bi++) {
        int32_t bm = bmods[bi];
        if (bm < 0 || (uint32_t)bm >= c->count) continue;
        uint64_t bmk = (uint64_t)(uint32_t)bm + 1ULL;
        if (bnd_u64_set_has(vis_mods, bmk)) continue;
        if (!bnd_u64_set_add(vis_mods, bmk)) { c->oom = true; break; }
        if (qt >= qcap) {
          uint32_t nqc = qcap * 2U;
          int32_t *nq = (int32_t *)realloc(q, (size_t)nqc * sizeof(int32_t));
          if (!nq) { c->oom = true; break; }
          q = nq; qcap = nqc;
        }
        q[qt++] = bm;
      }
    }
  }
  free(q);
}

/* -------------------------------------------------------------------------
 * Parallel Worker Pool Helper (for Stage 1 Load+Parse and Stage 5 Emit)
 * ------------------------------------------------------------------------- */

typedef void (*par_fn_t)(void *ctx, uint32_t idx);

typedef struct {
  par_fn_t fn;
  void *ctx;
  uint32_t start;
  uint32_t end;
} par_slice_t;

#if defined(_WIN32)
typedef struct {
  par_fn_t fn;
  void *ctx;
  uint32_t end;
  volatile LONG next;
} par_job_t;

static DWORD WINAPI par_worker_proc(LPVOID arg) {
  par_job_t *job = (par_job_t *)arg;
  for (;;) {
    LONG idx = InterlockedIncrement(&job->next) - 1;
    if (idx < 0 || (uint32_t)idx >= job->end) break;
    job->fn(job->ctx, (uint32_t)idx);
  }
  return 0;
}
#else
#include <stdatomic.h>
typedef struct {
  par_fn_t fn;
  void *ctx;
  uint32_t end;
  atomic_uint next;
} par_job_t;

static void *par_worker_proc(void *arg) {
  par_job_t *job = (par_job_t *)arg;
  for (;;) {
    uint32_t idx = atomic_fetch_add_explicit(&job->next, 1U, memory_order_relaxed);
    if (idx >= job->end) break;
    job->fn(job->ctx, idx);
  }
  return NULL;
}
#endif

/* A worker lowers and parses whole modules, which recurses on nested code. The default stack of a thread that is not
 * the main one is 512 KiB on macOS and 1 MiB on Windows. */
#define BND_WORKER_STACK_BYTES (8U * 1024U * 1024U)

static void run_parallel_range(uint32_t start, uint32_t end, uint32_t concurrency, par_fn_t fn, void *ctx) {
  uint32_t total = (end > start) ? (end - start) : 0;
  if (total == 0) return;
  if (concurrency <= 1U || total < 4U) {
    for (uint32_t i = start; i < end; i++) fn(ctx, i);
    return;
  }
  uint32_t nw = concurrency < total ? concurrency : total;
  if (nw > 16U) nw = 16U;
#if defined(_WIN32)
  par_job_t job = { fn, ctx, end, (LONG)start };
  HANDLE threads[16];
  for (uint32_t w = 1; w < nw; w++) {
    threads[w] = CreateThread(NULL, BND_WORKER_STACK_BYTES, par_worker_proc, &job, STACK_SIZE_PARAM_IS_A_RESERVATION, NULL);
  }
  par_worker_proc(&job);
  for (uint32_t w = 1; w < nw; w++) {
    if (threads[w]) { WaitForSingleObject(threads[w], INFINITE); CloseHandle(threads[w]); }
  }
#else
  par_job_t job;
  job.fn = fn;
  job.ctx = ctx;
  job.end = end;
  atomic_init(&job.next, start);
  pthread_t threads[16];
  bool started[16] = { false };
  /* Without the explicit stack size no worker starts, and this thread does all the work. */
  pthread_attr_t attr;
  if (pthread_attr_init(&attr) == 0) {
    if (pthread_attr_setstacksize(&attr, BND_WORKER_STACK_BYTES) == 0) {
      for (uint32_t w = 1; w < nw; w++) {
        if (pthread_create(&threads[w], &attr, par_worker_proc, &job) == 0) started[w] = true;
      }
    }
    pthread_attr_destroy(&attr);
  }
  par_worker_proc(&job);
  for (uint32_t w = 1; w < nw; w++) {
    if (started[w]) pthread_join(threads[w], NULL);
  }
#endif
}

/* -------------------------------------------------------------------------
 * Graph State
 * ------------------------------------------------------------------------- */

typedef struct {
  bnd_mod_t *mods;
  uint32_t mod_count;
  uint32_t mod_cap;
  /* Path -> mod_idx open-addressing hash map */
  int32_t *path_ht;
  uint32_t path_ht_cap;
  bnd_resolver_t resolver;
  const tmt_bnd_options_t *opts;
  char *link_error;
  bnd_u64_set_t cjs_snap_pairs; /* ((chunk_id + 1) << 32) | (cjs_mod_id + 1) needing eager __toESM snapshot */
  /* Late import slots of CommonJS modules (Stage 3, see `late_slot_before` there): owned arrays */
  uint32_t *late_slot_buf;
  uint8_t *late_slot_has;
  bnd_helper_names_t hn; /* see `bnd_helper_names_t` */
  bnd_u64_set_t src_names; /* `hn.src_names` */
  ext_exp_cache_t *ext_cache;
} bnd_graph_t;

#include "bundler-split-order.h"

static void graph_free(bnd_graph_t *g) {
  for (uint32_t i = 0; i < g->mod_count; i++) bnd_mod_free(&g->mods[i]);
  free(g->mods);
  free(g->path_ht);
  free(g->link_error);
  bnd_u64_set_free(&g->cjs_snap_pairs);
  bnd_u64_set_free(&g->src_names);
  free(g->late_slot_buf);
  free(g->late_slot_has);
  resolver_free(&g->resolver);
}

static bool graph_path_ht_grow(bnd_graph_t *g) {
  uint32_t ncap = g->path_ht_cap ? g->path_ht_cap * 2U : 128U;
  int32_t *nt = (int32_t *)malloc((size_t)ncap * sizeof(int32_t));
  if (!nt) return false;
  for (uint32_t i = 0; i < ncap; i++) nt[i] = -1;
  uint32_t mask = ncap - 1U;
  for (uint32_t i = 0; i < g->mod_count; i++) {
    uint64_t h = bnd_fnv1a_cstr(g->mods[i].path);
    uint32_t idx = (uint32_t)h & mask;
    while (nt[idx] >= 0) idx = (idx + 1U) & mask;
    nt[idx] = (int32_t)i;
  }
  free(g->path_ht);
  g->path_ht = nt;
  g->path_ht_cap = ncap;
  return true;
}

static int32_t graph_find_mod(const bnd_graph_t *g, const char *norm_path) {
  if (!g->path_ht || !g->path_ht_cap) return -1;
  uint64_t h = bnd_fnv1a_cstr(norm_path);
  uint32_t mask = g->path_ht_cap - 1U;
  uint32_t idx = (uint32_t)h & mask;
  for (;;) {
    int32_t mi = g->path_ht[idx];
    if (mi < 0) return -1;
    if (strcmp(g->mods[mi].path, norm_path) == 0) return mi;
    idx = (idx + 1U) & mask;
  }
}

static int32_t graph_intern_mod(bnd_graph_t *g, const char *norm_path) {
  int32_t existing = graph_find_mod(g, norm_path);
  if (existing >= 0) return existing;
  if (g->mod_count >= g->mod_cap) {
    uint32_t nc = g->mod_cap ? g->mod_cap * 2U : 64U;
    bnd_mod_t *nm = (bnd_mod_t *)realloc(g->mods, (size_t)nc * sizeof(bnd_mod_t));
    if (!nm) return -1;
    g->mods = nm;
    g->mod_cap = nc;
  }
  if (g->mod_count * 2U >= g->path_ht_cap) {
    if (!graph_path_ht_grow(g)) return -1;
  }
  uint32_t id = g->mod_count++;
  bnd_mod_t *m = &g->mods[id];
  memset(m, 0, sizeof(*m));
  m->id = id;
  m->path = bnd_strdup(norm_path);
  if (!m->path) { g->mod_count--; return -1; }
  m->chunk_id = -1;
  m->side_effects = true; /* populated in parallel after Stage 1 */

  uint64_t h = bnd_fnv1a_cstr(norm_path);
  uint32_t mask = g->path_ht_cap - 1U;
  uint32_t idx = (uint32_t)h & mask;
  while (g->path_ht[idx] >= 0) idx = (idx + 1U) & mask;
  g->path_ht[idx] = (int32_t)id;
  return (int32_t)id;
}

/* Thread-safe disk probe (no shared-state mutation) for parallel Stage 1 relative import resolution. */
static bool disk_file_exists_ro(const char *p) {
  if (path_is_decl_file(p)) return false;
  struct stat st;
  return stat(p, &st) == 0 && S_ISREG(st.st_mode);
}

static char *resolver_probe_disk_ro(const char *base, bool directory_only) {
  static const char *const EXTS[] = { ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json" };
  size_t bl = strlen(base);
  char sbuf[1024];
  char *cand = (bl + 20U < sizeof(sbuf)) ? sbuf : (char *)malloc(bl + 20U);
  if (!cand) return NULL;
  char *found = NULL;
  if (directory_only) { memcpy(cand, base, bl); goto directory_index; }

  if (bl >= 3U && strcmp(base + bl - 3U, ".js") == 0) {
    static const char *const REMAPS[] = { ".ts", ".tsx", ".js" };
    memcpy(cand, base, bl - 3U);
    for (size_t i = 0; i < 3U; i++) {
      strcpy(cand + bl - 3U, REMAPS[i]);
      if (disk_file_exists_ro(cand)) { found = bnd_strdup(cand); goto done; }
    }
  } else if (bl >= 4U && strcmp(base + bl - 4U, ".jsx") == 0) {
    memcpy(cand, base, bl - 4U);
    for (size_t i = 0; i < sizeof(JSX_REMAPS) / sizeof(JSX_REMAPS[0]); i++) {
      strcpy(cand + bl - 4U, JSX_REMAPS[i]);
      if (disk_file_exists_ro(cand)) { found = bnd_strdup(cand); goto done; }
    }
  } else if (bl >= 4U && strcmp(base + bl - 4U, ".mjs") == 0) {
    static const char *const REMAPS[] = { ".mts", ".mjs" };
    memcpy(cand, base, bl - 4U);
    for (size_t i = 0; i < 2U; i++) {
      strcpy(cand + bl - 4U, REMAPS[i]);
      if (disk_file_exists_ro(cand)) { found = bnd_strdup(cand); goto done; }
    }
  } else if (bl >= 4U && strcmp(base + bl - 4U, ".cjs") == 0) {
    static const char *const REMAPS[] = { ".cts", ".cjs" };
    memcpy(cand, base, bl - 4U);
    for (size_t i = 0; i < 2U; i++) {
      strcpy(cand + bl - 4U, REMAPS[i]);
      if (disk_file_exists_ro(cand)) { found = bnd_strdup(cand); goto done; }
    }
  } else if (disk_file_exists_ro(base)) {
    found = bnd_strdup(base);
    goto done;
  }

  memcpy(cand, base, bl);
  for (size_t i = 0; i < sizeof(EXTS) / sizeof(EXTS[0]); i++) {
    strcpy(cand + bl, EXTS[i]);
    if (disk_file_exists_ro(cand)) { found = bnd_strdup(cand); goto done; }
  }
directory_index:
  memcpy(cand + bl, "/index", 6U);
  for (size_t i = 0; i < sizeof(EXTS) / sizeof(EXTS[0]); i++) {
    strcpy(cand + bl + 6U, EXTS[i]);
    if (disk_file_exists_ro(cand)) { found = bnd_strdup(cand); goto done; }
  }
done:
  if (cand != sbuf) free(cand);
  return found;
}

/* The final name of the variable that `dc` declares again, from the nearest declaration before it that has one. */
static const char *bnd_prior_decl_name(const bnd_mod_t *m, const bnd_decl_t *dc) {
  while (dc->redecl_prev_plus1 != 0U) {
    dc = &m->decls[dc->redecl_prev_plus1 - 1U];
    if (dc->canonical_name) return dc->canonical_name;
  }
  return NULL;
}

/* A variable that is declared at the top of the chunk must not be declared again inside its module: every statement
 * that declares it becomes an assignment, and with it the other variables of that statement. */
static void bnd_hoist_redeclarations(bnd_mod_t *m) {
  for (bool changed = true; changed;) {
    changed = false;
    for (uint32_t d = 0; d < m->decl_count; d++) {
      if (m->decls[d].redecl_prev_plus1 == 0U) continue;
      const uint32_t p = m->decls[d].redecl_prev_plus1 - 1U;
      if (m->decls[d].hoist_to_chunk_top == m->decls[p].hoist_to_chunk_top) continue;
      const uint32_t s = m->decls[m->decls[d].hoist_to_chunk_top ? p : d].stmt_idx;
      for (uint32_t k = 0; k < m->decl_count; k++) {
        if (m->decls[k].stmt_idx == s) m->decls[k].hoist_to_chunk_top = true;
      }
      changed = true;
    }
  }
}

/* Where the assignment starts in `var x = <init>` when an earlier statement of the bundle already declares `x`, else
 * `cur`. Left as `var`, the minifier would join both declarations and could then fold `x = x + 1` inside the list. */
static uint32_t bnd_redeclaration_assign_start(const bnd_mod_t *m, uint32_t stmt, uint32_t cur) {
  const bnd_decl_t *only = NULL;
  for (uint32_t d = 0; d < m->decl_count; d++) {
    if (m->decls[d].stmt_idx != stmt) continue;
    if (only || m->decls[d].hoist_to_chunk_top) return cur;
    only = &m->decls[d];
  }
  if (!only || only->kind != BND_DECL_VAR || only->name_start == UINT32_MAX || only->name_start < cur) return cur;
  bool declared = false;
  for (const bnd_decl_t *dc = only; !declared && dc->redecl_prev_plus1 != 0U;) {
    dc = &m->decls[dc->redecl_prev_plus1 - 1U];
    declared = dc->stmt_idx != stmt && m->stmts[dc->stmt_idx].is_live;
  }
  if (!declared) return cur;
  uint32_t k = cur + 3U;
  while (k < only->name_start && (m->js[k] == ' ' || m->js[k] == '\t' || m->js[k] == '\n' || m->js[k] == '\r')) k++;
  if (k != only->name_start) return cur; /* a pattern or a comment */
  k += only->name_len;
  while (k < m->stmts[stmt].end && (m->js[k] == ' ' || m->js[k] == '\t' || m->js[k] == '\n' || m->js[k] == '\r')) k++;
  return k < m->stmts[stmt].end && m->js[k] == '=' ? only->name_start : cur;
}

static void stage1_load_and_parse_worker(void *ctx, uint32_t idx) {
  bnd_graph_t *g = (bnd_graph_t *)ctx;
  bnd_mod_t *m = &g->mods[idx];
  errno = 0;
  m->raw_src = resolver_read_file(&g->resolver, m->path, &m->raw_len);
  if (!m->raw_src) {
    m->parse_failed = true;
    /* A virtual file the resolver found is in memory: only an allocation can fail to copy it. */
    m->parse_error = bnd_strdup(g->resolver.count > 0 || errno == ENOMEM ? "Out of memory reading module file" : "Failed to read module file");
    return;
  }
  if (!bnd_parse_and_strip_module(m, (g->opts->flags & TMT_BND_OPT_SOURCEMAP) != 0, g->opts)) {
    m->parse_failed = true;
    if (!m->parse_error) m->parse_error = bnd_strdup("Out of memory while parsing module");
  }
  /* Parallel relative-import disk probing: eliminates sequential stat() syscalls on main thread! */
  if (!m->parse_failed && (g->resolver.count == 0 || (g->opts->flags & TMT_BND_OPT_DISK_OVERLAY)) && m->req_count > 0) {
    char *dir = path_dirname(m->path);
    if (dir) {
      for (uint32_t r = 0; r < m->req_count; r++) {
        const char *spec = m->reqs[r].specifier;
        if (!spec || !is_relative_spec(spec) || resolver_is_external(&g->resolver, spec, false)) continue;
        /* Deduplicate identical specifiers within the same module */
        bool dup = false;
        for (uint32_t k = 0; k < r; k++) {
          if (m->reqs[k].resolved_path && strcmp(m->reqs[k].specifier, spec) == 0) {
            m->reqs[r].resolved_path = bnd_strdup(m->reqs[k].resolved_path);
            dup = true;
            break;
          }
        }
        if (dup) continue;
        char *joined = path_join_norm(dir, spec);
        if (joined) {
          m->reqs[r].resolved_path = resolver_probe_disk_ro(joined, BND_DIRECTORY_SPEC(spec));
          free(joined);
        }
      }
      free(dir);
    }
  }
}

/* Lowering a `.jsx` file outside the fast path has V8 check the result, which only the thread of the caller can do. What
 * a worker had to decline is read again here. */
static void stage1_retry_on_caller(bnd_graph_t *g, uint32_t idx) {
  bnd_mod_t *m = &g->mods[idx];
  if (!m->parse_failed || !m->raw_src || m->js) return;
  free(m->raw_src);
  m->raw_src = NULL;
  free(m->parse_error);
  m->parse_error = NULL;
  m->parse_failed = false;
  stage1_load_and_parse_worker(g, idx);
}

/* -------------------------------------------------------------------------
 * Stage 2: Export Resolution (with `export *` diamond & ambiguity detection)
 * ------------------------------------------------------------------------- */

typedef struct {
  int32_t mod_id;
  int32_t decl_idx;
  bool found;
  bool ambiguous;
  bool is_namespace;
  bool oom;
} export_target_t;

static bool bnd_same_ext_reexport(const bnd_graph_t *g, int32_t m1, int32_t d1, int32_t m2, int32_t d2) {
  if (m1 < 0 || d1 < 0 || m2 < 0 || d2 < 0) return false;
  const bnd_mod_t *mod1 = &g->mods[m1];
  const bnd_mod_t *mod2 = &g->mods[m2];
  if ((uint32_t)d1 >= mod1->decl_count || (uint32_t)d2 >= mod2->decl_count) return false;
  /* Two synthetic declarations re-exporting the same binding from one internal CJS module are the same binding */
  if (mod1->decls[d1].cjs_reexport_idx_plus1 != 0U && mod2->decls[d2].cjs_reexport_idx_plus1 != 0U) {
    const bnd_export_t *e1 = &mod1->exports[mod1->decls[d1].cjs_reexport_idx_plus1 - 1U];
    const bnd_export_t *e2 = &mod2->exports[mod2->decls[d2].cjs_reexport_idx_plus1 - 1U];
    if (e1->reexport_req >= 0 && e2->reexport_req >= 0 && e1->reexport_imported && e2->reexport_imported &&
        mod1->reqs[e1->reexport_req].target_mod == mod2->reqs[e2->reexport_req].target_mod &&
        strcmp(e1->reexport_imported, e2->reexport_imported) == 0) {
      return true;
    }
  }
  const bnd_export_t *ex1 = (mod1->decls[d1].ext_reexport_idx_plus1 != 0U &&
                             mod1->decls[d1].ext_reexport_idx_plus1 <= mod1->export_count)
    ? &mod1->exports[mod1->decls[d1].ext_reexport_idx_plus1 - 1U] : NULL;
  const bnd_export_t *ex2 = (mod2->decls[d2].ext_reexport_idx_plus1 != 0U &&
                             mod2->decls[d2].ext_reexport_idx_plus1 <= mod2->export_count)
    ? &mod2->exports[mod2->decls[d2].ext_reexport_idx_plus1 - 1U] : NULL;
  if (!ex1 || !ex2 || ex1->reexport_req < 0 || ex2->reexport_req < 0) return false;
  const bnd_req_t *rq1 = &mod1->reqs[ex1->reexport_req];
  const bnd_req_t *rq2 = &mod2->reqs[ex2->reexport_req];
  if (!rq1->is_external || !rq1->specifier || !rq2->is_external || !rq2->specifier) return false;
  if (!ex1->reexport_imported || !ex2->reexport_imported) return false;
  bool ns1 = (rq1->ns_alias != NULL) || ex1->is_ns_reexport;
  bool ns2 = (rq2->ns_alias != NULL) || ex2->is_ns_reexport;
  if (ns1 != ns2) return false;
  if (strcmp(rq1->specifier, rq2->specifier) == 0 &&
      (ns1 || strcmp(ex1->reexport_imported, ex2->reexport_imported) == 0)) {
    return true;
  }
  if (!ns1 && g->ext_cache) {
    bnd_graph_t *mg = (bnd_graph_t *)g;
    uint64_t sk1[64], sk2[64];
    uint32_t bg1 = 256U, bg2 = 256U;
    int32_t om1 = -1, om2 = -1;
    const char *on1 = NULL, *on2 = NULL;
    ext_exp_status_t st1 = ext_exp_resolve_spec_rec(mg->ext_cache, &mg->resolver, mod1->path, rq1->specifier,
                                                    mg->ext_cache->is_cjs_output, true, ex1->reexport_imported,
                                                    0U, sk1, 0U, &bg1, &om1, &on1);
    ext_exp_status_t st2 = ext_exp_resolve_spec_rec(mg->ext_cache, &mg->resolver, mod2->path, rq2->specifier,
                                                    mg->ext_cache->is_cjs_output, true, ex2->reexport_imported,
                                                    0U, sk2, 0U, &bg2, &om2, &on2);
    if (st1 == EXT_EXP_FOUND && st2 == EXT_EXP_FOUND && om1 == om2 && on1 && on2 && strcmp(on1, on2) == 0) {
      return true;
    }
  }
  return false;
}

typedef struct {
  uint32_t mod_id;
  const char *name;
  bool via_star;
  bool used;
} res_vis_slot_t;

typedef struct {
  res_vis_slot_t *slots;
  uint32_t cap;
  uint32_t count;
  bool heap;
} res_vis_t;

static uint64_t res_vis_hash(uint32_t mod_id, const char *name, bool via_star) {
  return bnd_fnv1a_cstr(name) ^ ((uint64_t)mod_id * 0x9E3779B97F4A7C15ULL) ^ (via_star ? 0x517CC1B727220A95ULL : 0ULL);
}

static bool res_vis_grow(res_vis_t *rv) {
  uint32_t ncap = rv->cap ? rv->cap * 2U : 64U;
  res_vis_slot_t *ns = (res_vis_slot_t *)calloc(ncap, sizeof(res_vis_slot_t));
  if (!ns) return false;
  uint32_t mask = ncap - 1U;
  for (uint32_t i = 0; i < rv->cap; i++) {
    if (!rv->slots[i].used) continue;
    uint32_t idx = (uint32_t)res_vis_hash(rv->slots[i].mod_id, rv->slots[i].name, rv->slots[i].via_star) & mask;
    while (ns[idx].used) idx = (idx + 1U) & mask;
    ns[idx] = rv->slots[i];
  }
  if (rv->heap) free(rv->slots);
  rv->slots = ns;
  rv->cap = ncap;
  rv->heap = true;
  return true;
}

/* Returns 1 if newly inserted, 0 if already visited, -1 on OOM */
static int res_vis_insert(res_vis_t *rv, uint32_t mod_id, const char *name, bool via_star) {
  if ((rv->count + 1U) * 2U >= rv->cap) {
    if (!res_vis_grow(rv)) return -1;
  }
  uint32_t mask = rv->cap - 1U;
  uint32_t idx = (uint32_t)res_vis_hash(mod_id, name, via_star) & mask;
  while (rv->slots[idx].used) {
    if (rv->slots[idx].mod_id == mod_id && rv->slots[idx].via_star == via_star &&
        strcmp(rv->slots[idx].name, name) == 0) {
      return 0;
    }
    idx = (idx + 1U) & mask;
  }
  rv->slots[idx].mod_id = mod_id;
  rv->slots[idx].name = name;
  rv->slots[idx].via_star = via_star;
  rv->slots[idx].used = true;
  rv->count++;
  return 1;
}

typedef struct {
  uint32_t mod_id;
  const char *name;
  bool via_star;
} res_node_t;

/* Iterative O(V + E) export resolution via single-visit BFS over (mod_id, name, via_star):
 * - Zero recursion / zero 4096 depth limit (handles arbitrarily deep chains without stack overflow).
 * - Strictly O(V + E) on ALL graphs: acyclic diamonds, cyclic diamonds, renamed diamonds, and arbitrary cycles.
 * - Ignores synthetic star exports (`ex->is_star_synth`) whenever reached via `export *` (`via_star == true`)
 *   when `ignore_synth_star` is set or for `from_ns_prop` declarations. */
static export_target_t resolve_export_rec_ex(const bnd_graph_t *g, uint32_t mod_id, const char *name,
                                             uint8_t *visiting, uint32_t depth, bool ignore_synth_star) {
  (void)visiting;
  (void)depth;
  export_target_t none = { -1, -1, false, false, false, false };
  if (!g || mod_id >= g->mod_count || !name) return none;

  /* O(1) zero-allocation fast path for direct local exports on `mod_id` */
  const bnd_mod_t *m0 = &g->mods[mod_id];
  for (uint32_t i = 0; i < m0->export_count; i++) {
    const bnd_export_t *ex = &m0->exports[i];
    if (strcmp(ex->exported_name, name) != 0) continue;
    if (ex->decl_idx >= 0) {
      return (export_target_t){ (int32_t)mod_id, ex->decl_idx, true, false, false, false };
    }
    break;
  }

  res_vis_slot_t stack_slots[64];
  memset(stack_slots, 0, sizeof(stack_slots));
  res_vis_t rv = { stack_slots, 64U, 0U, false };

  res_node_t stack_q[64];
  res_node_t *q = stack_q;
  uint32_t qh = 0U, qt = 0U, qcap = 64U;
  bool q_heap = false;

  int ins0 = res_vis_insert(&rv, mod_id, name, false);
  if (ins0 < 0) return (export_target_t){ -1, -1, false, false, false, true };
  if (ins0 == 0) return none;
  q[qt++] = (res_node_t){ mod_id, name, false };

  export_target_t found = none;
  bool ambiguous = false;
  bool oom = false;

  while (qh < qt && !ambiguous && !oom) {
    res_node_t cur = q[qh++];
    const bnd_mod_t *m = &g->mods[cur.mod_id];
    bool matched_explicit = false;

    for (uint32_t i = 0; i < m->export_count; i++) {
      const bnd_export_t *ex = &m->exports[i];
      if (strcmp(ex->exported_name, cur.name) != 0) continue;
      if (ex->is_star_synth && cur.via_star &&
          (ignore_synth_star || (ex->decl_idx >= 0 && m->decls[ex->decl_idx].from_ns_prop))) continue;
      matched_explicit = true;
      if (ex->decl_idx >= 0) {
        export_target_t cand = { (int32_t)cur.mod_id, ex->decl_idx, true, false, false, false };
        if (!found.found) found = cand;
        else if ((found.mod_id != cand.mod_id || found.decl_idx != cand.decl_idx) &&
                 !bnd_same_ext_reexport(g, found.mod_id, found.decl_idx, cand.mod_id, cand.decl_idx)) {
          ambiguous = true;
        }
        break;
      }
      if (ex->reexport_req >= 0) {
        const bnd_req_t *rq = &m->reqs[ex->reexport_req];
        if (rq->target_mod >= 0) {
          if (ex->reexport_imported && strcmp(ex->reexport_imported, "*") == 0 &&
              (rq->ns_alias != NULL || ex->is_ns_reexport)) {
            export_target_t cand = { rq->target_mod, -1, true, false, true, false };
            if (!found.found) found = cand;
            else if (found.mod_id != cand.mod_id || found.decl_idx != cand.decl_idx) ambiguous = true;
            break;
          }
          uint32_t cmid = (uint32_t)rq->target_mod;
          const char *cname = ex->reexport_imported;
          int ins = res_vis_insert(&rv, cmid, cname, false);
          if (ins < 0) { oom = true; goto done; }
          if (ins > 0) {
            if (qt >= qcap) {
              uint32_t ncap = qcap * 2U;
              res_node_t *nq = q_heap
                ? (res_node_t *)realloc(q, (size_t)ncap * sizeof(res_node_t))
                : (res_node_t *)malloc((size_t)ncap * sizeof(res_node_t));
              if (!nq) { oom = true; goto done; }
              if (!q_heap) memcpy(nq, q, (size_t)qt * sizeof(res_node_t));
              q = nq; qcap = ncap; q_heap = true;
            }
            q[qt++] = (res_node_t){ cmid, cname, false };
          }
        }
        break;
      }
      if (ex->local_name) {
        for (uint32_t ii = 0; ii < m->import_count; ii++) {
          if (strcmp(m->imports[ii].local_name, ex->local_name) == 0) {
            const bnd_req_t *rq = &m->reqs[m->imports[ii].req_idx];
            if (rq->target_mod >= 0) {
              if (m->imports[ii].is_namespace) {
                /* A named import that was linked to a namespace export (`export * as p from`) holds the
                 * namespace of that module, not of the one the import names. */
                export_target_t cand = { m->imports[ii].origin_mod >= 0 ? m->imports[ii].origin_mod : rq->target_mod,
                                         -1, true, false, true, false };
                if (!found.found) found = cand;
                else if (found.mod_id != cand.mod_id || found.decl_idx != cand.decl_idx) ambiguous = true;
                break;
              }
              uint32_t cmid = (uint32_t)rq->target_mod;
              const char *cname = m->imports[ii].imported_name;
              int ins = res_vis_insert(&rv, cmid, cname, false);
              if (ins < 0) { oom = true; goto done; }
              if (ins > 0) {
                if (qt >= qcap) {
                  uint32_t ncap = qcap * 2U;
                  res_node_t *nq = q_heap
                    ? (res_node_t *)realloc(q, (size_t)ncap * sizeof(res_node_t))
                    : (res_node_t *)malloc((size_t)ncap * sizeof(res_node_t));
                  if (!nq) { oom = true; goto done; }
                  if (!q_heap) memcpy(nq, q, (size_t)qt * sizeof(res_node_t));
                  q = nq; qcap = ncap; q_heap = true;
                }
                q[qt++] = (res_node_t){ cmid, cname, false };
              }
            }
            break;
          }
        }
        break;
      }
    }

    if (!matched_explicit && !ambiguous && strcmp(cur.name, "default") != 0) {
      for (uint32_t r = 0; r < m->req_count; r++) {
        const bnd_req_t *rq = &m->reqs[r];
        if (!rq->is_star_reexport || rq->target_mod < 0) continue;
        uint32_t cmid = (uint32_t)rq->target_mod;
        int ins = res_vis_insert(&rv, cmid, cur.name, true);
        if (ins < 0) { oom = true; goto done; }
        if (ins > 0) {
          if (qt >= qcap) {
            uint32_t ncap = qcap * 2U;
            res_node_t *nq = q_heap
              ? (res_node_t *)realloc(q, (size_t)ncap * sizeof(res_node_t))
              : (res_node_t *)malloc((size_t)ncap * sizeof(res_node_t));
            if (!nq) { oom = true; goto done; }
            if (!q_heap) memcpy(nq, q, (size_t)qt * sizeof(res_node_t));
            q = nq; qcap = ncap; q_heap = true;
          }
          q[qt++] = (res_node_t){ cmid, cur.name, true };
        }
      }
    }
  }

done:
  if (q_heap) free(q);
  if (rv.heap) free(rv.slots);
  if (oom) return (export_target_t){ -1, -1, false, false, false, true };
  if (ambiguous) return (export_target_t){ -1, -1, false, true, false, false };
  return found;
}

static export_target_t resolve_export_rec(const bnd_graph_t *g, uint32_t mod_id, const char *name,
                                          uint8_t *visiting, uint32_t depth) {
  return resolve_export_rec_ex(g, mod_id, name, visiting, depth, false);
}

static bool bnd_mod_is_known_esm(const bnd_mod_t *m);

static bool res_queue_push(res_node_t **q, uint32_t *qt, uint32_t *qcap, res_node_t *stack_q, res_node_t node) {
  if (*qt >= *qcap) {
    if (*qcap > UINT32_MAX / 2U / (uint32_t)sizeof(res_node_t)) return false;
    uint32_t ncap = *qcap * 2U;
    res_node_t *nq = (*q != stack_q)
      ? (res_node_t *)realloc(*q, (size_t)ncap * sizeof(res_node_t))
      : (res_node_t *)malloc((size_t)ncap * sizeof(res_node_t));
    if (!nq) return false;
    if (*q == stack_q) memcpy(nq, stack_q, (size_t)*qt * sizeof(res_node_t));
    *q = nq;
    *qcap = ncap;
  }
  (*q)[(*qt)++] = node;
  return true;
}

/* For a name that `resolve_export_rec` did not find: 1 when no module can provide it, so that linking the
 * importer fails in every ES module implementation; 0 when it may still exist at run time or nothing is
 * known (the search reaches a CommonJS or external module, or a file that is only treated as an ES module); -1
 * when out of memory. The names of a JSON module are its identifier keys, all known here. Follows the same edges
 * as the resolver, over (module, name) pairs. */
static int bnd_export_is_provably_missing(const bnd_graph_t *g, uint32_t mod_id, const char *name) {
  if (!g || mod_id >= g->mod_count || !name) return 0;
  res_vis_slot_t stack_slots[64];
  memset(stack_slots, 0, sizeof(stack_slots));
  res_vis_t rv = { stack_slots, 64U, 0U, false };
  res_node_t stack_q[64];
  res_node_t *q = stack_q;
  uint32_t qh = 0U, qt = 0U, qcap = 64U;
  int result = 1;

  if (res_vis_insert(&rv, mod_id, name, false) < 0) { result = -1; goto done; }
  q[qt++] = (res_node_t){ mod_id, name, false };

  while (qh < qt && result == 1) {
    res_node_t cur = q[qh++];
    const bnd_mod_t *m = &g->mods[cur.mod_id];
    bool is_default_q = (strcmp(cur.name, "default") == 0);
    if (m->is_cjs || m->parse_failed || m->exports_incomplete || !m->js ||
        (!is_default_q && (m->has_int_cjs_star || m->has_ext_star)) || !bnd_mod_is_known_esm(m)) {
      result = 0;
      break;
    }
    bool matched_explicit = false;
    for (uint32_t i = 0; i < m->export_count && result == 1; i++) {
      const bnd_export_t *ex = &m->exports[i];
      if (strcmp(ex->exported_name, cur.name) != 0) continue;
      matched_explicit = true;
      uint32_t next_mod = 0;
      const char *next_name = NULL;
      if (ex->decl_idx < 0 && ex->reexport_req >= 0 && (uint32_t)ex->reexport_req < m->req_count) {
        const bnd_req_t *rq = &m->reqs[ex->reexport_req];
        bool is_ns = ex->is_ns_reexport || rq->ns_alias != NULL ||
                     (ex->reexport_imported && strcmp(ex->reexport_imported, "*") == 0);
        if (rq->target_mod >= 0 && (uint32_t)rq->target_mod < g->mod_count && !is_ns && ex->reexport_imported) {
          next_mod = (uint32_t)rq->target_mod;
          next_name = ex->reexport_imported;
        }
      } else if (ex->decl_idx < 0 && ex->local_name) {
        for (uint32_t ii = 0; ii < m->import_count; ii++) {
          const bnd_import_binding_t *ib = &m->imports[ii];
          if (strcmp(ib->local_name, ex->local_name) != 0) continue;
          const bnd_req_t *rq = &m->reqs[ib->req_idx];
          if (rq->target_mod >= 0 && (uint32_t)rq->target_mod < g->mod_count && !ib->is_namespace && ib->imported_name) {
            next_mod = (uint32_t)rq->target_mod;
            next_name = ib->imported_name;
          }
          break;
        }
      }
      /* Anything else is an export that exists: a declaration, a namespace, or a name of an external module. */
      if (!next_name) { result = 0; break; }
      int ins = res_vis_insert(&rv, next_mod, next_name, false);
      if (ins < 0 || (ins > 0 && !res_queue_push(&q, &qt, &qcap, stack_q, (res_node_t){ next_mod, next_name, false }))) result = -1;
    }
    if (matched_explicit || result != 1 || strcmp(cur.name, "default") == 0) continue;
    for (uint32_t r = 0; r < m->req_count && result == 1; r++) {
      const bnd_req_t *rq = &m->reqs[r];
      if (!rq->is_star_reexport || rq->ns_alias) continue;
      if (rq->target_mod < 0 || (uint32_t)rq->target_mod >= g->mod_count) { result = 0; break; }
      int ins = res_vis_insert(&rv, (uint32_t)rq->target_mod, cur.name, false);
      if (ins < 0 || (ins > 0 && !res_queue_push(&q, &qt, &qcap, stack_q, (res_node_t){ (uint32_t)rq->target_mod, cur.name, false }))) result = -1;
    }
  }

done:
  if (q != stack_q) free(q);
  if (rv.heap) free(rv.slots);
  return result;
}

static bool bnd_path_is_typescript_n(_array const uint8_t *p, size_t n)
  _requires(p._length >= n)
  _ensures(n < 3U ==> !return)
  _ensures((n == 3U && (p[0] != '.' || p[1] != 't' || p[2] != 's')) ==> !return)
{
  if (n >= 3U && p[n - 3U] == '.' && p[n - 2U] == 't' && p[n - 1U] == 's') return true;
  if (n >= 4U && p[n - 4U] == '.') {
    if (p[n - 3U] == 't' && p[n - 2U] == 's' && p[n - 1U] == 'x') return true;
    if ((p[n - 3U] == 'm' || p[n - 3U] == 'c') && p[n - 2U] == 't' && p[n - 1U] == 's') return true;
  }
  return false;
}

static bool bnd_path_is_typescript(const char *p) {
  if (!p) return false;
  return bnd_path_is_typescript_n((const uint8_t *)p, strlen(p));
}

/* True when one of `refs[0..n)` reads import `import_idx` outside an `export { ... }` list. */
static bool bnd_stmt_is_export_list(_array const bnd_stmt_t *stmts, uint32_t stmt_count, uint32_t idx)
  _requires(stmts._length >= stmt_count)
  _ensures(return == (idx < stmt_count && stmts[idx].kind == BND_STMT_EXPORT_LIST))
{
  if (idx >= stmt_count) return false;
  return stmts[idx].kind == BND_STMT_EXPORT_LIST;
}

static bool bnd_refs_read_import(_array const bnd_ref_t *refs, uint32_t n, _array const bnd_stmt_t *stmts,
                                 uint32_t stmt_count, uint32_t import_idx)
  _requires(refs._length >= n && stmts._length >= stmt_count)
  _ensures(return ==> _exists(uint32_t j, j < n && refs[j].target_idx == import_idx &&
                                          (refs[j].flags & BND_REF_IS_IMPORT) != 0U))
  _ensures(!return ==> _forall(uint32_t j, (j < n && refs[j].target_idx == import_idx &&
                                            (refs[j].flags & BND_REF_IS_IMPORT) != 0U) ==>
                                           (refs[j].stmt_idx < stmt_count &&
                                            stmts[refs[j].stmt_idx].kind == BND_STMT_EXPORT_LIST)))
{
  for (uint32_t i = 0; i < n; i++)
    _invariant(_live(i) && i <= n && refs._length >= n && stmts._length >= stmt_count)
    _invariant(_forall(uint32_t j, (j < n && j < i && refs[j].target_idx == import_idx &&
                                    (refs[j].flags & BND_REF_IS_IMPORT) != 0U) ==>
                                   (refs[j].stmt_idx < stmt_count &&
                                    stmts[refs[j].stmt_idx].kind == BND_STMT_EXPORT_LIST)))
    _decreases(n - i)
  {
    if (refs[i].target_idx == import_idx && (refs[i].flags & BND_REF_IS_IMPORT) != 0U) {
      if (!bnd_stmt_is_export_list(stmts, stmt_count, refs[i].stmt_idx)) return true;
    }
  }
  return false;
}

/* TypeScript imports types and values with the same syntax, and a type has no export after lowering.
 * Only a name that the module's code reads can be told to be a value. */
static bool bnd_import_is_read_as_value(const bnd_mod_t *m, uint32_t import_idx) {
  return bnd_refs_read_import(m->refs, m->ref_count, m->stmts, m->stmt_count, import_idx);
}

/* Sets the error for an import or re-export of `name` that can never link. Returns false when it did
 * (or ran out of memory, with the matching message), true when the build goes on. */
static bool bnd_check_export_exists(const bnd_graph_t *g, const bnd_mod_t *importer, uint32_t target_mod,
                                    const char *name, tmt_bnd_result_t *out) {
  int missing = bnd_export_is_provably_missing(g, target_mod, name);
  if (missing == 0) return true;
  if (missing < 0) {
    out->error_message = bnd_strdup("Out of memory during export resolution");
    return false;
  }
  const char *tpath = g->mods[target_mod].path ? g->mods[target_mod].path : "<unknown>";
  const char *ipath = importer->path ? importer->path : "<unknown>";
  size_t need = strlen(tpath) + strlen(name) + strlen(ipath) + 64U;
  char *err = (char *)malloc(need);
  if (err) snprintf(err, need, "'%s' does not provide an export named '%s' (imported by '%s')", tpath, name, ipath);
  out->error_message = err ? err : bnd_strdup("Out of memory during export resolution");
  return false;
}

/* -------------------------------------------------------------------------
 * Stage 3: O(V+E) Tree Shaking (separates module eval vs symbol usage)
 * ------------------------------------------------------------------------- */

typedef struct {
  uint32_t mod_id;
  uint32_t stmt_idx;
} work_item_t;

/* A namespace check may move to the top of the chunk only in ESM output and only when its target is evaluated
 * eagerly, gets no names from a CommonJS `export *` (known only at run time) and has an external `export *`. */
static bool bnd_can_hoist_ns_check(bool is_esm_fmt, bool is_lazy, bool has_int_cjs_star, bool has_ext_star)
  _ensures(return == (is_esm_fmt && !is_lazy && !has_int_cjs_star && has_ext_star))
{
  return is_esm_fmt && !is_lazy && !has_int_cjs_star && has_ext_star;
}

/* `kind` is a `bnd_decl_kind_t` (2 = LET, 5 = CLASS). The chunk-top slot of such a declaration starts as
 * `__esmR.tdz` and every read of it goes through `__esmR.g`; `var` and `function` have no TDZ. */
static bool bnd_hoisted_kind_has_tdz(uint32_t kind)
  _ensures(return == (kind == 2U || kind == 5U))
{
  return kind == 2U || kind == 5U;
}

/* Kinds a (possibly multi-binding) declaration list may hoist (1 = VAR, 2 = LET). `const` stays in place: hoisting
 * it to a `let` slot would lose the TypeError on reassignment. */
static bool bnd_hoist_list_kind_ok(uint32_t kind)
  _ensures(return == (kind == 1U || kind == 2U))
{
  return kind == 1U || kind == 2U;
}

/* JSON strings include their delimiters. Chunk names go inside an existing single-quoted JS specifier. */
static void bnd_json_append_escaped(tmt_min_buf_t *b, const uint8_t *data, size_t len, bool chunk) {
  if (!chunk) tmt_min_buf_push(b, '"');
  for (size_t i = 0; i < len; i++) {
    uint8_t c = data[i];
    if (chunk && (c == '#' || c == '?' || c == '%' || c <= 0x20U)) {
      static const char hex[] = "0123456789ABCDEF";
      tmt_min_buf_push(b, '%');
      tmt_min_buf_push(b, hex[c >> 4]);
      tmt_min_buf_push(b, hex[c & 15U]);
    } else if ((chunk && c == '\'') || c == '"' || c == '\\') { tmt_min_buf_push(b, '\\'); tmt_min_buf_push(b, c); }
    else if (c == '\n') tmt_min_buf_append(b, (const uint8_t *)"\\n", 2U);
    else if (c == '\r') tmt_min_buf_append(b, (const uint8_t *)"\\r", 2U);
    else if (c == '\t') tmt_min_buf_append(b, (const uint8_t *)"\\t", 2U);
    else if (c < 0x20U) {
      char esc[8];
      snprintf(esc, sizeof(esc), "\\u%04x", (unsigned)c);
      tmt_min_buf_append(b, (const uint8_t *)esc, 6U);
    } else {
      tmt_min_buf_push(b, c);
    }
  }
  if (!chunk) tmt_min_buf_push(b, '"');
}

#define BND_CHUNK_TEXT(b, name) (bnd_json_append_escaped)(b, (const uint8_t *)(name), strlen(name), true)
#define bnd_json_append_escaped(b, data, len) bnd_json_append_escaped(b, data, len, false)

static int cmp_ns_export_entry(const void *a, const void *b) {
  const bnd_ns_export_t *ea = (const bnd_ns_export_t *)a;
  const bnd_ns_export_t *eb = (const bnd_ns_export_t *)b;
  return strcmp(ea->ename, eb->ename);
}

/* Collect all direct and transitively `export *`-forwarded named exports of `root_mod`
 * (excluding ambiguous names and `default` from `export *`). */
static bool collect_all_exports_rec(const bnd_graph_t *g, uint32_t root_mod, uint32_t cur_mod,
                                    uint8_t *star_vis, uint8_t *res_vis, bnd_u64_set_t *seen,
                                    bnd_ns_export_t **out_entries, uint32_t *out_count, uint32_t *out_cap) {
  if (star_vis[cur_mod]) return true;
  star_vis[cur_mod] = 1U;
  const bnd_mod_t *cm = &g->mods[cur_mod];
  bool is_root = (cur_mod == root_mod);
  for (uint32_t e = 0; e < cm->export_count; e++) {
    if (!is_root && cm->exports[e].is_default) continue;
    const char *ename = cm->exports[e].exported_name;
    uint64_t eh = bnd_fnv1a_cstr(ename);
    if (bnd_u64_set_has(seen, eh)) continue;
    export_target_t t = resolve_export_rec(g, root_mod, ename, res_vis, 0);
    if (t.oom) return false;
    if (!t.found || t.ambiguous || t.mod_id < 0 || (t.decl_idx < 0 && !t.is_namespace)) continue;
    if (!bnd_u64_set_add(seen, eh)) return false;
    if (*out_count >= *out_cap) {
      uint32_t nc = *out_cap ? *out_cap * 2U : 16U;
      bnd_ns_export_t *na = (bnd_ns_export_t *)realloc(*out_entries, (size_t)nc * sizeof(bnd_ns_export_t));
      if (!na) return false;
      *out_entries = na;
      *out_cap = nc;
    }
    (*out_entries)[(*out_count)++] = (bnd_ns_export_t){ ename, t.mod_id, t.is_namespace ? -1 : t.decl_idx };
  }
  for (uint32_t r = 0; r < cm->req_count; r++) {
    if (!cm->reqs[r].is_star_reexport || cm->reqs[r].target_mod < 0) continue;
    if (!collect_all_exports_rec(g, root_mod, (uint32_t)cm->reqs[r].target_mod, star_vis, res_vis, seen,
                                 out_entries, out_count, out_cap)) {
      return false;
    }
  }
  return true;
}

/* Fast O(V+E) bottom-up merge for acyclic `export *` graphs (eliminates O(Exports * Modules)
 * repeated tree walks on barrel-heavy repos like Valibot & Zod); falls back to `collect_all_exports_rec`
 * if an `export *` cycle is encountered. */
typedef struct {
  const char *name;
  uint64_t hash;
  int32_t origin_mod;
  int32_t origin_decl;
  uint8_t state; /* 0=empty, 1=explicit, 2=star, 3=ambiguous */
} exp_merge_slot_t;

static bool exp_merge_put(const bnd_graph_t *g, exp_merge_slot_t **slots_io, uint32_t *cap_io, uint32_t *cnt_io,
                          const char *name, uint64_t h, int32_t omod, int32_t odecl, bool is_explicit) {
  if (!h) h = 1ULL;
  if (*cnt_io * 2U >= *cap_io) {
    uint32_t ncap = *cap_io ? *cap_io * 2U : 32U;
    exp_merge_slot_t *ns = (exp_merge_slot_t *)calloc(ncap, sizeof(exp_merge_slot_t));
    if (!ns) return false;
    uint32_t nmask = ncap - 1U;
    for (uint32_t i = 0; i < *cap_io; i++) {
      if ((*slots_io)[i].state == 0) continue;
      uint32_t idx = (uint32_t)(*slots_io)[i].hash & nmask;
      while (ns[idx].state != 0) idx = (idx + 1U) & nmask;
      ns[idx] = (*slots_io)[i];
    }
    free(*slots_io);
    *slots_io = ns;
    *cap_io = ncap;
  }
  uint32_t mask = *cap_io - 1U;
  uint32_t idx = (uint32_t)h & mask;
  for (;;) {
    exp_merge_slot_t *s = &(*slots_io)[idx];
    if (s->state == 0) {
      s->name = name;
      s->hash = h;
      s->origin_mod = omod;
      s->origin_decl = odecl;
      s->state = is_explicit ? 1U : 2U;
      (*cnt_io)++;
      return true;
    }
    if (s->hash == h && strcmp(s->name, name) == 0) {
      if (is_explicit) return true; /* first explicit export wins */
      if (s->state == 1U) return true; /* explicit export shadows star re-export */
      if (s->state == 2U && (s->origin_mod != omod || s->origin_decl != odecl) &&
          !bnd_same_ext_reexport(g, s->origin_mod, s->origin_decl, omod, odecl)) {
        s->state = 3U; /* conflicting star re-export -> ambiguous */
      }
      return true;
    }
    idx = (idx + 1U) & mask;
  }
}

static int ensure_resolved_exports_dag(bnd_graph_t *g, uint32_t mid, uint8_t *in_stack, uint8_t *res_vis) {
  /* Returns: 1 = ok, 0 = OOM, -1 = cycle detected (caller should fall back to collect_all_exports_rec) */
  bnd_mod_t *m = &g->mods[mid];
  if (m->resolved_exports_ready) return 1;
  if (m->is_cjs) { m->resolved_exports_ready = true; return 1; }
  if (in_stack[mid]) return -1;
  in_stack[mid] = 1U;

  /* 1. Ensure all `export *` targets are resolved first (bottom-up). */
  uint32_t star_count = 0;
  for (uint32_t r = 0; r < m->req_count; r++) {
    if (!m->reqs[r].is_star_reexport || m->reqs[r].target_mod < 0) continue;
    star_count++;
    int rc = ensure_resolved_exports_dag(g, (uint32_t)m->reqs[r].target_mod, in_stack, res_vis);
    if (rc <= 0) { in_stack[mid] = 0U; return rc; }
  }

  /* Fast path: leaf module with no `export *` and only direct exports! */
  if (star_count == 0) {
    bnd_ns_export_t *ents = NULL;
    uint32_t ecnt = 0;
    if (m->export_count > 0) {
      ents = (bnd_ns_export_t *)malloc((size_t)m->export_count * sizeof(bnd_ns_export_t));
      if (!ents) { in_stack[mid] = 0U; return 0; }
      for (uint32_t e = 0; e < m->export_count; e++) {
        const bnd_export_t *ex = &m->exports[e];
        if (ex->decl_idx >= 0) {
          ents[ecnt++] = (bnd_ns_export_t){ ex->exported_name, (int32_t)mid, ex->decl_idx };
        } else {
          export_target_t t = resolve_export_rec(g, mid, ex->exported_name, res_vis, 0);
          if (t.oom) { free(ents); in_stack[mid] = 0U; return 0; }
          if (t.found && !t.ambiguous && t.mod_id >= 0 && (t.decl_idx >= 0 || t.is_namespace)) {
            ents[ecnt++] = (bnd_ns_export_t){ ex->exported_name, t.mod_id, t.is_namespace ? -1 : t.decl_idx };
          }
        }
      }
      if (ecnt > 1U) qsort(ents, ecnt, sizeof(bnd_ns_export_t), cmp_ns_export_entry);
    }
    m->resolved_exports = ents;
    m->resolved_export_count = ecnt;
    m->resolved_exports_ready = true;
    in_stack[mid] = 0U;
    return 1;
  }

  /* Barrel module: merge own explicit exports + children's resolved_exports in O(sum(child_exports)). */
  exp_merge_slot_t *slots = NULL;
  uint32_t scap = 0, scnt = 0;
  for (uint32_t e = 0; e < m->export_count; e++) {
    const bnd_export_t *ex = &m->exports[e];
    int32_t omod = -1, odecl = -1;
    if (ex->decl_idx >= 0) {
      omod = (int32_t)mid;
      odecl = ex->decl_idx;
    } else {
      export_target_t t = resolve_export_rec(g, mid, ex->exported_name, res_vis, 0);
      if (t.oom) { free(slots); in_stack[mid] = 0U; return 0; }
      if (!t.found || t.ambiguous || t.mod_id < 0 || (t.decl_idx < 0 && !t.is_namespace)) continue;
      omod = t.mod_id;
      odecl = t.is_namespace ? -1 : t.decl_idx;
    }
    if (!exp_merge_put(g, &slots, &scap, &scnt, ex->exported_name, bnd_fnv1a_cstr(ex->exported_name), omod, odecl, true)) {
      free(slots); in_stack[mid] = 0U; return 0;
    }
  }
  for (uint32_t r = 0; r < m->req_count; r++) {
    if (!m->reqs[r].is_star_reexport || m->reqs[r].target_mod < 0) continue;
    const bnd_mod_t *cm = &g->mods[m->reqs[r].target_mod];
    for (uint32_t i = 0; i < cm->resolved_export_count; i++) {
      const bnd_ns_export_t *ce = &cm->resolved_exports[i];
      if (strcmp(ce->ename, "default") == 0) continue;
      if (!exp_merge_put(g, &slots, &scap, &scnt, ce->ename, bnd_fnv1a_cstr(ce->ename),
                         ce->mod_id, ce->decl_idx, false)) {
        free(slots); in_stack[mid] = 0U; return 0;
      }
    }
  }

  bnd_ns_export_t *ents = NULL;
  uint32_t ecnt = 0;
  if (scnt > 0) {
    ents = (bnd_ns_export_t *)malloc((size_t)scnt * sizeof(bnd_ns_export_t));
    if (!ents) { free(slots); in_stack[mid] = 0U; return 0; }
    for (uint32_t i = 0; i < scap; i++) {
      if (slots[i].state == 1U || slots[i].state == 2U) {
        ents[ecnt++] = (bnd_ns_export_t){ slots[i].name, slots[i].origin_mod, slots[i].origin_decl };
      }
    }
    if (ecnt > 1U) qsort(ents, ecnt, sizeof(bnd_ns_export_t), cmp_ns_export_entry);
  }
  free(slots);
  m->resolved_exports = ents;
  m->resolved_export_count = ecnt;
  m->resolved_exports_ready = true;
  in_stack[mid] = 0U;
  return 1;
}

/* Build and cache a module's sorted resolved export table ONCE, reused across Tree Shaking,
 * Module Namespace Objects, Cross-Chunk Linking, and Entry Exports (avoids O(S * E) re-walks on barrel-heavy repos like Zod & Valibot). */
static bool ensure_resolved_exports(bnd_graph_t *g, uint32_t mid, uint8_t *star_vis, uint8_t *res_vis) {
  bnd_mod_t *m = &g->mods[mid];
  if (m->resolved_exports_ready) return true;
  if (m->is_cjs) { m->resolved_exports_ready = true; return true; }
  memset(star_vis, 0, g->mod_count ? g->mod_count : 1U);
  memset(res_vis, 0, g->mod_count ? g->mod_count : 1U);
  int dag_rc = ensure_resolved_exports_dag(g, mid, star_vis, res_vis);
  if (dag_rc == 1) return true;
  if (dag_rc == 0) return false;
  /* Cycle in `export *`: fall back to cycle-safe DFS collector. */
  memset(star_vis, 0, g->mod_count ? g->mod_count : 1U);
  memset(res_vis, 0, g->mod_count ? g->mod_count : 1U);
  bnd_u64_set_t seen = { NULL, 0, 0 };
  bnd_ns_export_t *ents = NULL;
  uint32_t ecnt = 0, ecap = 0;
  bool ok = collect_all_exports_rec(g, mid, mid, star_vis, res_vis, &seen, &ents, &ecnt, &ecap);
  bnd_u64_set_free(&seen);
  if (!ok) { free(ents); return false; }
  if (ecnt > 1U) qsort(ents, ecnt, sizeof(bnd_ns_export_t), cmp_ns_export_entry);
  m->resolved_exports = ents;
  m->resolved_export_count = ecnt;
  m->resolved_exports_ready = true;
  return true;
}

/* Byte length of a non-ASCII white space / line terminator at `p` (0 if none); `*is_nl` is set for U+2028/U+2029. */
static inline uint32_t bnd_uni_ws_len(_array const uint8_t *js, uint32_t limit, uint32_t p, _nullable bool *is_nl)
  _requires(js._length == limit && p < limit)
  _ensures(return == 0U || return == 2U || return == 3U)
  _ensures(return <= limit - p)
  _ensures((js[p] < 0xC2U) ==> return == 0U)
{
  uint8_t c = js[p];
  if (c == 0xC2U && limit - p > 1U && js[p + 1U] == 0xA0U) return 2U;
  if (c == 0xEFU && limit - p > 2U && js[p + 1U] == 0xBBU && js[p + 2U] == 0xBFU) return 3U;
  if (c == 0xE1U && limit - p > 2U && js[p + 1U] == 0x9AU && js[p + 2U] == 0x80U) return 3U;
  if (c == 0xE3U && limit - p > 2U && js[p + 1U] == 0x80U && js[p + 2U] == 0x80U) return 3U;
  if (c == 0xE2U && limit - p > 2U) {
    if (js[p + 1U] == 0x80U) {
      uint8_t t = js[p + 2U];
      if (t == 0xA8U || t == 0xA9U) { if (is_nl) *is_nl = true; return 3U; }
      if ((t >= 0x80U && t <= 0x8AU) || t == 0xAFU) return 3U;
    } else if (js[p + 1U] == 0x81U && js[p + 2U] == 0x9FU) {
      return 3U;
    }
  }
  return 0U;
}

static inline uint32_t bnd_skip_ws_and_comments(_array const uint8_t *js, uint32_t js_len, uint32_t p)
  _requires(js._length == js_len && p <= js_len)
  _ensures(return >= p && return <= js_len)
  _ensures((return < js_len) ==> (js[return] != 32 && js[return] != 9 && js[return] != 13 && js[return] != 10 && js[return] != 11 && js[return] != 12))
{
  while (p < js_len)
    _invariant(_live(p) && p >= _old(p) && p <= js_len && js._length == js_len)
    _decreases(js_len - p)
  {
    if (js[p] == ' ' || js[p] == '\t' || js[p] == '\r' || js[p] == '\n' || js[p] == '\v' || js[p] == '\f') {
      p++;
    } else if (js[p] >= 0x80U) {
      uint32_t wl = bnd_uni_ws_len(js, js_len, p, NULL);
      if (wl > 0U) p += wl;
      else return p;
    } else if (js[p] == '/' && js_len - p > 1U && js[p + 1U] == '/') {
      p += 2U;
      while (p < js_len && js[p] != '\n' && js[p] != '\r')
        _invariant(_live(p) && p >= _old(p) && p <= js_len && js._length == js_len)
        _decreases(js_len - p)
      {
        if (js[p] == 0xE2U && js_len - p > 2U && js[p + 1U] == 0x80U && (js[p + 2U] == 0xA8U || js[p + 2U] == 0xA9U)) break;
        p++;
      }
    } else if (js[p] == '/' && js_len - p > 1U && js[p + 1U] == '*') {
      p += 2U;
      while (js_len - p > 1U && !(js[p] == '*' && js[p + 1U] == '/'))
        _invariant(_live(p) && p >= _old(p) && p <= js_len && js._length == js_len)
        _decreases(js_len - p)
      {
        p++;
      }
      if (js_len - p > 1U) p += 2U;
    } else {
      return p;
    }
  }
  return p;
}

static inline bool bnd_is_call_ref(_array const uint8_t *js, uint32_t js_len, uint32_t ref_end, uint32_t ref_flags)
  _requires(js._length == js_len && ref_end <= js_len)
  _ensures((ref_end >= js_len) ==> !return)
{
  if (!js) return false;
  uint32_t op = bnd_skip_ws_and_comments(js, js_len, ref_end);
  if (ref_flags & BND_REF_PREV_LPAREN) {
    while (op < js_len && js[op] == ')')
      _invariant(_live(op) && op >= ref_end && op <= js_len && js._length == js_len)
      _decreases(js_len - op)
    {
      op = bnd_skip_ws_and_comments(js, js_len, op + 1U);
    }
  }
  if (op >= js_len) return false;
  if (js[op] == '`') return true; /* `new f`x`` still calls tag `f` with `this === undefined` */
  if (ref_flags & BND_REF_PREV_NEW) return false;
  return js[op] == '(' || (js_len - op > 1U && js[op] == '?' && js[op + 1U] == '.');
}

static bool bnd_is_write_or_update_ref(bnd_destr_memo_t *memo, const uint8_t *js, uint32_t js_len, uint32_t start, uint32_t end,
                                       uint32_t ref_flags);
static bool bnd_is_destructuring_target_from(bnd_destr_memo_t *memo, const uint8_t *js, uint32_t js_len, uint32_t ref_start,
                                             uint32_t q, uint32_t ref_flags);
static uint32_t bnd_skip_balanced(const uint8_t *js, uint32_t limit, uint32_t pos, uint8_t open_ch, uint8_t close_ch);

/* Check if a namespace reference at `[ref_start, ref_end)` is a direct, non-mutating `ns.prop` access. */
static bool bnd_parse_ns_prop_access(bnd_destr_memo_t *memo, const uint8_t *js, uint32_t js_len, uint32_t ref_start,
                                     uint32_t ref_end, uint32_t ref_flags,
                                     uint32_t *out_prop_start, uint32_t *out_prop_end, bool *out_is_call) {
  if (!js || ref_end >= js_len) return false;
  /* Disallow `delete ns.prop`, `delete ( // c\n ns.prop)`, prefix `++`/`--` (computed O(1) from token stream!). */
  if (ref_flags & (BND_REF_PREV_UPDATE | BND_REF_PREV_DELETE)) return false;
  uint32_t p = bnd_skip_ws_and_comments(js, js_len, ref_end);
  if (p >= js_len || js[p] != '.') return false;
  if (p + 1U < js_len && js[p + 1U] == '.') return false; /* `...` */
  p = bnd_skip_ws_and_comments(js, js_len, p + 1U);
  if (p >= js_len) return false;
  uint8_t c0 = js[p];
  if (!((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z') || c0 == '_' || c0 == '$')) return false;
  uint32_t ps = p++;
  while (p < js_len) {
    uint8_t c = js[p];
    if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '$') p++;
    else break;
  }
  /* Reject non-ASCII or unicode-escaped property names (e.g. `ns.a\u00e9` / `ns.aé`) so we never match a prefix! */
  if (p < js_len && (js[p] >= 0x80U || js[p] == '\\')) return false;
  uint32_t pe = p;
  p = bnd_skip_ws_and_comments(js, js_len, pe);
  /* Unwrap enclosing closing parentheses `(ns.x)` / `((ns.x))` so `(ns.x) = 42` / `((ns.x))++` are rejected! */
  uint32_t op = p;
  if (ref_flags & BND_REF_PREV_LPAREN) {
    while (op < js_len && js[op] == ')') {
      op = bnd_skip_ws_and_comments(js, js_len, op + 1U);
    }
  }
  /* Disallow assignment / update / destructuring / for-of target to `ns.prop` or `(ns.prop)` (must throw TypeError on frozen MNO) */
  if (op < js_len) {
    if (op + 1U < js_len && ((js[op] == '+' && js[op + 1U] == '+') || (js[op] == '-' && js[op + 1U] == '-'))) return false;
    if (js[op] == '=' && !(op + 1U < js_len && (js[op + 1U] == '=' || js[op + 1U] == '>'))) return false;
    if (op + 1U < js_len && js[op + 1U] == '=' &&
        (js[op] == '+' || js[op] == '-' || js[op] == '*' || js[op] == '/' || js[op] == '%' ||
         js[op] == '&' || js[op] == '|' || js[op] == '^')) return false;
    if (op + 2U < js_len && js[op + 2U] == '=' &&
        ((js[op] == '*' && js[op + 1U] == '*') || (js[op] == '<' && js[op + 1U] == '<') ||
         (js[op] == '>' && js[op + 1U] == '>') || (js[op] == '&' && js[op + 1U] == '&') ||
         (js[op] == '|' && js[op + 1U] == '|') || (js[op] == '?' && js[op + 1U] == '?'))) return false;
    if (op + 3U < js_len && js[op] == '>' && js[op + 1U] == '>' && js[op + 2U] == '>' && js[op + 3U] == '=') return false;
    /* Inside `[ns.x, other] = ...` or `{ a: ns.x } = ...` destructuring target (lexically aware: a string, template
     * or regular expression beside it must not end the scan early) */
    if ((js[op] == ']' || js[op] == '}' || js[op] == ',') && bnd_is_destructuring_target_from(memo, js, js_len, ref_start, op, ref_flags)) return false;
    if (op + 2U <= js_len && (memcmp(js + op, "of", 2U) == 0 || memcmp(js + op, "in", 2U) == 0) &&
        (op + 2U == js_len || !((js[op + 2U] >= 'a' && js[op + 2U] <= 'z') || (js[op + 2U] >= 'A' && js[op + 2U] <= 'Z') ||
                                (js[op + 2U] >= '0' && js[op + 2U] <= '9') || js[op + 2U] == '_' || js[op + 2U] == '$'))) {
      if (ref_flags & BND_REF_PREV_LPAREN) return false;
    }
  }
  if (out_prop_start) *out_prop_start = ps;
  if (out_prop_end) *out_prop_end = pe;
  if (out_is_call) {
    bool is_new = (ref_flags & BND_REF_PREV_NEW) != 0;
    bool direct_call = op < js_len && js[op] == '(';
    bool opt_call = (op + 1U < js_len && js[op] == '?' && js[op + 1U] == '.');
    *out_is_call = (op < js_len && js[op] == '`') || (!is_new && (direct_call || opt_call));
  }
  return true;
}

/* Identifier bytes for the lightweight expression scanners: ASCII word characters, `\uXXXX` escapes and every
 * non-ASCII UTF-8 byte (`値 / 2` is a division, exactly like `v / 2`). Unicode white space is filtered first by
 * `bnd_uni_ws_len`. */
static inline bool bnd_is_id_start_byte(uint8_t c)
  _ensures(return == ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c == 95 || c == 36 || c == 92 || c >= 0x80U))
{
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' || c == '$' || c == '\\' || c >= 0x80U;
}

static inline bool bnd_is_id_byte(uint8_t c)
  _ensures(return == ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c == 95 || c == 36 || c == 92 || c >= 0x80U))
{
  return bnd_is_id_start_byte(c) || (c >= '0' && c <= '9');
}

static uint32_t bnd_skip_regex_literal(_array const uint8_t *js, uint32_t limit, uint32_t p)
  _requires(js._length == limit && p < limit)
  _ensures(return > p && return <= limit)
{
  uint32_t i = p + 1U; /* skip opening `/` */
  bool in_cc = false;
  while (i < limit)
    _invariant(_live(i) && _live(in_cc) && p < i && i <= limit && js._length == limit)
  {
    if (js[i] == '\\' && limit - i > 1U) { i += 2U; continue; }
    if (js[i] == '[') in_cc = true;
    else if (js[i] == ']') in_cc = false;
    else if (js[i] == '/' && !in_cc) { i++; break; }
    else if (js[i] == '\n' || js[i] == '\r') break;
    i++;
  }
  while (i < limit && ((js[i] >= 'a' && js[i] <= 'z') || (js[i] >= 'A' && js[i] <= 'Z')))
    _invariant(_live(i) && p < i && i <= limit && js._length == limit)
  {
    i++;
  }
  return i;
}

static inline uint32_t bnd_id_end(_array const uint8_t *js, uint32_t p, uint32_t limit)
  _requires(js._length == limit && p <= limit)
  _ensures(return >= p && return <= limit);
static bool bnd_is_regex_prefix_kw(_array const uint8_t *js, uint32_t s, uint32_t l)
  _requires(s <= js._length && l <= js._length - s)
  _ensures((l < 2U || l == 7U || l == 9U || l > 10U) ==> !return);

static bool bnd_decl_call_may_use_this(const bnd_mod_t *m, uint32_t decl_idx) {
  if (m->has_direct_eval || !m->js || decl_idx >= m->decl_count) return true;
  const bnd_decl_t *dc = &m->decls[decl_idx];
  /* Only immutable `const` or non-reassigned `function` declarations can be proven `this`-free when called as `ns.fn()`! */
  if (dc->kind != BND_DECL_CONST && dc->kind != BND_DECL_FUNCTION) return true;
  if (dc->kind == BND_DECL_FUNCTION && dc->has_write_ref) return true;
  uint32_t stmt_idx = dc->stmt_idx;
  if (stmt_idx >= m->stmt_count) return true;
  const bnd_stmt_t *st = &m->stmts[stmt_idx];
  uint32_t p = st->start, e = st->end;
  if (e > m->js_len) e = m->js_len;
  uint32_t scan = bnd_skip_ws_and_comments(m->js, e, p);
  if (scan + 6U < e && memcmp(m->js + scan, "export", 6U) == 0 && (m->js[scan + 6U] == ' ' || m->js[scan + 6U] == '\t' || m->js[scan + 6U] == '\n')) {
    scan = bnd_skip_ws_and_comments(m->js, e, scan + 6U);
    if (scan + 7U < e && memcmp(m->js + scan, "default", 7U) == 0 && (m->js[scan + 7U] == ' ' || m->js[scan + 7U] == '\t' || m->js[scan + 7U] == '\n')) {
      scan = bnd_skip_ws_and_comments(m->js, e, scan + 7U);
    }
  }
  bool is_direct_fn = false;
  if (scan + 5U < e && memcmp(m->js + scan, "async", 5U) == 0 && (m->js[scan + 5U] == ' ' || m->js[scan + 5U] == '\t')) {
    scan = bnd_skip_ws_and_comments(m->js, e, scan + 5U);
  }
  if (dc->kind == BND_DECL_FUNCTION && scan + 8U <= e && memcmp(m->js + scan, "function", 8U) == 0) {
    is_direct_fn = true;
  } else if (dc->kind == BND_DECL_CONST) {
    /* A pattern default says nothing about the function supplied by the RHS. */
    if (dc->block_var_is_destr) return true;
    /* Locate `=` right after this declarator's name */
    uint32_t eq = bnd_skip_ws_and_comments(m->js, e, dc->name_start + dc->name_len);
    if (eq >= e || m->js[eq] != '=' || (eq + 1U < e && m->js[eq + 1U] == '=')) return true;
    uint32_t r = bnd_skip_ws_and_comments(m->js, e, eq + 1U);
    /* Only accept unparenthesized direct arrow functions (`(...) =>`, `async (...) =>`, `x =>`)
     * or direct `function` expressions (with no trailing binary/comma/call operators like `(() => 0, fn)` or `fn()`). */
    bool is_arrow = false;
    uint32_t arrow_pos = e;
    if (r < e && m->js[r] == '(') {
      uint32_t cp = bnd_skip_balanced(m->js, e, r, '(', ')');
      uint32_t after_cp = bnd_skip_ws_and_comments(m->js, e, cp);
      if (after_cp + 1U < e && m->js[after_cp] == '=' && m->js[after_cp + 1U] == '>') {
        is_arrow = true;
        arrow_pos = after_cp + 2U;
      } else {
        return true; /* Parenthesized expression like `(() => 0, fn)` or `(() => fn)()`: conservatively keep `ns.f()` */
      }
    } else if (r + 5U < e && memcmp(m->js + r, "async", 5U) == 0 &&
               (m->js[r + 5U] == ' ' || m->js[r + 5U] == '\t' || m->js[r + 5U] == '(')) {
      uint32_t ar = bnd_skip_ws_and_comments(m->js, e, r + 5U);
      if (ar < e && m->js[ar] == '(') {
        uint32_t cp = bnd_skip_balanced(m->js, e, ar, '(', ')');
        uint32_t after_cp = bnd_skip_ws_and_comments(m->js, e, cp);
        if (after_cp + 1U < e && m->js[after_cp] == '=' && m->js[after_cp + 1U] == '>') {
          is_arrow = true;
          arrow_pos = after_cp + 2U;
        } else {
          return true;
        }
      } else {
        r = ar;
      }
    }
    if (is_arrow) {
      /* Verify the arrow body is not followed by a comma/operator outside its body */
      uint32_t body = bnd_skip_ws_and_comments(m->js, e, arrow_pos);
      if (body < e && m->js[body] == '{') {
        uint32_t rb = bnd_skip_balanced(m->js, e, body, '{', '}');
        uint32_t after_rb = bnd_skip_ws_and_comments(m->js, e, rb);
        if (after_rb < e && m->js[after_rb] != ';' && m->js[after_rb] != ',') return true;
      }
      return false; /* Direct arrow function: lexical `this`, never bound to namespace receiver! */
    }
    if (r + 8U <= e && memcmp(m->js + r, "function", 8U) == 0 &&
        (r + 8U == e || !((m->js[r + 8U] >= 'a' && m->js[r + 8U] <= 'z') || (m->js[r + 8U] >= 'A' && m->js[r + 8U] <= 'Z') ||
                          (m->js[r + 8U] >= '0' && m->js[r + 8U] <= '9') || m->js[r + 8U] == '_' || m->js[r + 8U] == '$'))) {
      scan = r;
      is_direct_fn = true;
    } else if (r < e && ((m->js[r] >= 'a' && m->js[r] <= 'z') || (m->js[r] >= 'A' && m->js[r] <= 'Z') ||
                         m->js[r] == '_' || m->js[r] == '$')) {
      /* Single-param arrow function `x => ...` */
      uint32_t id_end = r + 1U;
      while (id_end < e && ((m->js[id_end] >= 'a' && m->js[id_end] <= 'z') || (m->js[id_end] >= 'A' && m->js[id_end] <= 'Z') ||
                            (m->js[id_end] >= '0' && m->js[id_end] <= '9') || m->js[id_end] == '_' || m->js[id_end] == '$')) id_end++;
      uint32_t after_id = bnd_skip_ws_and_comments(m->js, e, id_end);
      if (after_id + 1U < e && m->js[after_id] == '=' && m->js[after_id + 1U] == '>') {
        uint32_t body = bnd_skip_ws_and_comments(m->js, e, after_id + 2U);
        if (body < e && m->js[body] == '{') {
          uint32_t rb = bnd_skip_balanced(m->js, e, body, '{', '}');
          uint32_t after_rb = bnd_skip_ws_and_comments(m->js, e, rb);
          if (after_rb < e && m->js[after_rb] != ';' && m->js[after_rb] != ',') return true;
        }
        return false;
      }
      return true;
    } else {
      return true;
    }
  }
  if (!is_direct_fn) return true;
  /* Scan BOTH the parameter list `(...)` (default params like `f(x = this?.x)`) AND the direct function body!
   * Template substitutions are code at any nesting depth, so they go through this same loop (`tmpl_open` holds the
   * brace depth at which each open substitution began); template text and regular expressions are skipped. Where a
   * `/` cannot be told to start a regular expression or a division (after `)` or `}`), the answer is "may use `this`". */
  while (scan < e) {
    scan = bnd_skip_ws_and_comments(m->js, e, scan);
    if (scan == e || m->js[scan] == '(') break;
    if (m->js[scan] == '/') return true;
    scan++;
  }
  if (scan >= e) return true;
  if (dc->kind == BND_DECL_CONST) {
    /* Reject IIFEs and chained expressions using the same parameter start as the receiver scan. */
    uint32_t fp = bnd_skip_ws_and_comments(m->js, e, bnd_skip_balanced(m->js, e, scan, '(', ')'));
    if (fp >= e || m->js[fp] != '{') return true;
    uint32_t rb = bnd_skip_balanced(m->js, e, fp, '{', '}');
    uint32_t after_fn = bnd_skip_ws_and_comments(m->js, e, rb);
    if (after_fn < e && m->js[after_fn] != ';' && m->js[after_fn] != ',') return true;
  }
  uint32_t cur = scan;
  uint32_t depth = 0U;
  uint32_t paren_depth = 0U;
  uint32_t fn_paren_depth = 0U;
  uint32_t nested_this_depth = 0U;
  bool next_brace_binds_this = false;
  uint8_t prev_non_ws = 0U;
  bool prev_can_div = false;
  uint32_t tmpl_open[64];
  uint32_t tmpl_sp = 0U;
  bool in_tmpl_text = false;
  while (cur < e) {
    if (in_tmpl_text) {
      /* Template text up to its end or to the next substitution */
      while (cur < e && m->js[cur] != '`' && !(m->js[cur] == '$' && cur + 1U < e && m->js[cur + 1U] == '{')) {
        cur += (m->js[cur] == '\\' && cur + 1U < e) ? 2U : 1U;
      }
      if (cur >= e) break;
      in_tmpl_text = false;
      if (m->js[cur] == '`') {
        cur++;
        prev_can_div = true;
        prev_non_ws = '`';
      } else {
        if (tmpl_sp >= 64U) return true;
        tmpl_open[tmpl_sp++] = depth;
        depth++;
        cur += 2U;
        prev_can_div = false;
        prev_non_ws = '{';
      }
      continue;
    }
    uint8_t c = m->js[cur];
    if (c == ' ' || c == '\t' || c == '\v' || c == '\f' || c == '\r' || c == '\n') { cur++; continue; }
    if (c == '"' || c == '\'') {
      uint8_t q = c; cur++;
      while (cur < e && m->js[cur] != q) { if (m->js[cur] == '\\' && cur + 1U < e) cur += 2U; else cur++; }
      if (cur < e) cur++;
      prev_non_ws = '"';
      prev_can_div = true;
      continue;
    }
    if (c == '`') {
      cur++;
      in_tmpl_text = true;
      continue;
    }
    if (c == '/' && cur + 1U < e && m->js[cur + 1U] == '/') {
      cur += 2U;
      while (cur < e && m->js[cur] != '\n' && m->js[cur] != '\r') {
        bool newline = false;
        uint32_t width = bnd_uni_ws_len(m->js, e, cur, &newline);
        if (newline) { cur += width; break; }
        cur++;
      }
      continue;
    }
    if (c == '/' && cur + 1U < e && m->js[cur + 1U] == '*') {
      cur += 2U; while (cur + 1U < e && !(m->js[cur] == '*' && m->js[cur + 1U] == '/')) cur++;
      if (cur + 1U < e) cur += 2U;
      continue;
    }
    if (c == '/') {
      /* After `++`/`--` a `/` divides (`n++ / 2`) or starts a regular expression (`++ /a/.lastIndex`). */
      if (prev_non_ws == ')' || prev_non_ws == '}' || prev_non_ws == 'I') return true;
      if (!prev_can_div) {
        cur = bnd_skip_regex_literal(m->js, e, cur);
        prev_non_ws = '"';
        prev_can_div = true;
        continue;
      }
    }
    if (c == '.' && cur + 2U < e && m->js[cur + 1U] == '.' && m->js[cur + 2U] == '.') {
      prev_non_ws = 's';
      prev_can_div = false;
      cur += 3U;
      continue;
    }
    if (c >= '0' && c <= '9') {
      /* Skip entire numeric literal (including trailing decimal dot `1.`) so `.` is never mistaken for member access */
      while (cur < e && ((m->js[cur] >= '0' && m->js[cur] <= '9') || m->js[cur] == '.' || m->js[cur] == '_' ||
                         (m->js[cur] >= 'a' && m->js[cur] <= 'z') || (m->js[cur] >= 'A' && m->js[cur] <= 'Z'))) cur++;
      prev_non_ws = '0';
      prev_can_div = true;
      continue;
    }
    if (c == '(') {
      paren_depth++;
      prev_non_ws = '(';
      prev_can_div = false;
      cur++; continue;
    }
    if (c == ')') {
      if (paren_depth > 0U) paren_depth--;
      prev_non_ws = ')';
      prev_can_div = true;
      cur++; continue;
    }
    if (c == '{') {
      depth++;
      if (next_brace_binds_this && nested_this_depth == 0U && paren_depth == fn_paren_depth && prev_non_ws == ')') {
        nested_this_depth = depth;
        next_brace_binds_this = false;
      }
      prev_non_ws = '{';
      prev_can_div = false;
      cur++; continue;
    }
    if (c == '}') {
      if (tmpl_sp > 0U && depth == tmpl_open[tmpl_sp - 1U] + 1U) {
        /* End of a substitution: the template text goes on */
        tmpl_sp--;
        depth--;
        cur++;
        in_tmpl_text = true;
        continue;
      }
      if (depth == nested_this_depth) nested_this_depth = 0U;
      if (depth > 0U) depth--;
      prev_non_ws = '}';
      prev_can_div = false;
      cur++; continue;
    }
    /* Non-ASCII code is Unicode whitespace (`0+\u00a0this`) or part of a name: not worth telling apart. */
    if (c >= 0x80U || c == '\\') return true;
    if ((c == '+' || c == '-') && cur + 1U < e && m->js[cur + 1U] == c) {
      prev_non_ws = 'I';
      prev_can_div = false;
      cur += 2U;
      continue;
    }
    if (bnd_is_id_start_byte(c)) {
      uint32_t ws = cur;
      uint32_t we = bnd_id_end(m->js, cur, e);
      if (we == ws) we = ws + 1U;
      uint32_t wl = we - ws;
      bool prev_is_member_dot = (prev_non_ws == '.');
      if (nested_this_depth == 0U && !prev_is_member_dot) {
        if (wl == 8U && memcmp(m->js + ws, "function", 8U) == 0) {
          uint32_t nx = bnd_skip_ws_and_comments(m->js, e, we);
          if (nx < e && m->js[nx] == '*') nx = bnd_skip_ws_and_comments(m->js, e, nx + 1U);
          if (nx < e && (m->js[nx] == '(' || bnd_is_id_start_byte(m->js[nx]))) {
            next_brace_binds_this = true;
            fn_paren_depth = paren_depth;
          }
        } else if ((wl == 5U && memcmp(m->js + ws, "class", 5U) == 0) ||
                   (wl == 4U && memcmp(m->js + ws, "this", 4U) == 0)) {
          return true;
        }
      }
      bool is_ctx_kw = !prev_is_member_dot &&
        ((wl == 2U && memcmp(m->js + ws, "of", 2U) == 0) ||
         (wl == 5U && (memcmp(m->js + ws, "await", 5U) == 0 || memcmp(m->js + ws, "yield", 5U) == 0)));
      prev_can_div = prev_is_member_dot || !bnd_is_regex_prefix_kw(m->js, ws, wl);
      prev_non_ws = is_ctx_kw ? 'I' : 'a';
      cur = we;
      continue;
    }
    prev_can_div = (c == ')' || c == ']');
    prev_non_ws = c;
    cur++;
  }
  return false;
}

/* Binary search `resolved_exports` of `target_mod` for `prop[0..prop_len)`. */
static const bnd_ns_export_t *bnd_find_resolved_export(const bnd_mod_t *tm, const uint8_t *prop, uint32_t prop_len) {
  if (!tm || !tm->resolved_exports_ready || tm->resolved_export_count == 0) return NULL;
  uint32_t lo = 0, hi = tm->resolved_export_count;
  while (lo < hi) {
    uint32_t mid = lo + (hi - lo) / 2U;
    const char *en = tm->resolved_exports[mid].ename;
    size_t el = strlen(en);
    size_t ml = el < prop_len ? el : prop_len;
    int cmp = memcmp(en, prop, ml);
    if (cmp == 0) cmp = (el < prop_len) ? -1 : (el > prop_len ? 1 : 0);
    if (cmp == 0) return &tm->resolved_exports[mid];
    if (cmp < 0) lo = mid + 1U;
    else hi = mid;
  }
  return NULL;
}

static bool run_tree_shaking(bnd_graph_t *g, const uint32_t *entry_mods, uint32_t entry_count, bool enabled) {
  if (!enabled) {
    for (uint32_t m = 0; m < g->mod_count; m++) {
      g->mods[m].eval_live = true;
      g->mods[m].any_live = true;
      for (uint32_t s = 0; s < g->mods[m].stmt_count; s++) g->mods[m].stmts[s].is_live = true;
    }
    return true;
  }

  bool oom = false;
  uint32_t wcap = 256U;
  work_item_t *wq = (work_item_t *)malloc((size_t)wcap * sizeof(work_item_t));
  uint32_t wlen = 0;
  if (!wq) return false;

  #define PUSH_STMT(mid, sidx) do {                                        \
    bnd_mod_t *_mm = &g->mods[(mid)];                                      \
    if ((sidx) < _mm->stmt_count && !_mm->stmts[(sidx)].is_live) {         \
      _mm->stmts[(sidx)].is_live = true;                                   \
      _mm->any_live = true;                                                \
      if (wlen >= wcap) {                                                  \
        if (wcap > 0x20000000U) { oom = true; break; }                     \
        uint32_t _nwcap = bnd_ts_next_wq_cap(wcap);                        \
        work_item_t *_nw = (_nwcap <= (uint32_t)(0x3FFFFFFFU / sizeof(work_item_t))) \
          ? (work_item_t *)realloc(wq, (size_t)_nwcap * sizeof(work_item_t)) : NULL; \
        if (!_nw) { oom = true; break; }                                   \
        wq = _nw; wcap = _nwcap;                                           \
      }                                                                    \
      wq[wlen++] = (work_item_t){ (mid), (sidx) };                         \
    }                                                                      \
  } while (0)

  /* The first use of a module keeps what its evaluation does: `sideEffects: false` lets go of a module nothing is used
   * from, never of a part of a module that is in the bundle. */
  #define EVAL_MOD(mid) do {                                               \
    bnd_mod_t *_em = &g->mods[(mid)];                                      \
    if (!_em->eval_live) {                                                 \
      _em->eval_live = true;                                               \
      _em->any_live = true;                                                \
      for (uint32_t _es = 0; _es < _em->stmt_count && !oom; _es++) {       \
        if (_em->has_eval_or_with || _em->stmts[_es].has_side_effect || _em->stmts[_es].is_external_import) PUSH_STMT((mid), _es); \
      }                                                                    \
    }                                                                      \
  } while (0)

  /* 1. Propagate module-level side-effect evaluation along static edges (Astra Must Fix #4).
   *    Entry modules always evaluate their side-effecting statements even if package.json has sideEffects:false. */
  uint8_t *is_entry_mod = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
  uint32_t *mq = (uint32_t *)malloc((size_t)(g->mod_count + 1U) * sizeof(uint32_t));
  uint8_t *mseen = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
  uint32_t mq_len = 0;
  if (!is_entry_mod || !mq || !mseen) {
    free(is_entry_mod); free(mq); free(mseen); free(wq);
    return false;
  }
  for (uint32_t i = 0; i < entry_count; i++) is_entry_mod[entry_mods[i]] = 1U;
  for (uint32_t i = 0; i < entry_count; i++) {
    uint32_t em = entry_mods[i];
    if (bnd_ts_mark_live_bit(mseen, g->mod_count, em)) mq[mq_len++] = em;
  }
  for (uint32_t qi = 0; qi < mq_len && !oom; qi++) {
    uint32_t mid = mq[qi];
    bnd_mod_t *m = &g->mods[mid];
    bool force_eval = is_entry_mod[mid] || m->side_effects || m->is_cjs;
    if (force_eval) {
      EVAL_MOD(mid);
      for (uint32_t ii = 0; ii < m->import_count && !oom; ii++) {
        const bnd_import_binding_t *ib = &m->imports[ii];
        if (ib->origin_mod >= 0 && ib->origin_decl_sym >= 0) {
          const bnd_decl_t *od = &g->mods[ib->origin_mod].decls[ib->origin_decl_sym];
          if (od->from_ns_prop || od->ext_multi_star || od->ext_needs_ns_check) {
            PUSH_STMT((uint32_t)ib->origin_mod, od->stmt_idx);
          }
        }
      }
    }
    for (uint32_t r = 0; r < m->req_count; r++) {
      bnd_req_t *rq = &m->reqs[r];
      if (rq->target_mod < 0) continue;
      if (rq->kind == BND_REQ_IMPORT || rq->kind == BND_REQ_REEXPORT || rq->kind == BND_REQ_REQUIRE ||
          rq->kind == BND_REQ_DYNAMIC_IMPORT) {
        uint32_t tm = (uint32_t)rq->target_mod;
        if (bnd_ts_mark_live_bit(mseen, g->mod_count, tm)) mq[mq_len++] = tm;
      }
    }
  }
  free(is_entry_mod);
  free(mq);
  free(mseen);
  if (oom) { free(wq); return false; }

  /* 2. Mark all exports of entry modules AND dynamic import target modules as live */
  uint8_t *vis = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
  uint8_t *root_marked = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
  if (!vis || !root_marked) {
    free(vis); free(root_marked); free(wq);
    return false;
  }
  for (uint32_t i = 0; i < entry_count; i++) root_marked[entry_mods[i]] = 1U;
  for (uint32_t mid = 0; mid < g->mod_count; mid++) {
    for (uint32_t r = 0; r < g->mods[mid].req_count; r++) {
      if ((g->mods[mid].reqs[r].kind == BND_REQ_DYNAMIC_IMPORT ||
           (g->mods[mid].reqs[r].kind == BND_REQ_REQUIRE && g->mods[mid].reqs[r].target_mod >= 0 &&
            !g->mods[g->mods[mid].reqs[r].target_mod].is_cjs)) &&
          g->mods[mid].reqs[r].target_mod >= 0) {
        root_marked[g->mods[mid].reqs[r].target_mod] = 1U;
      }
    }
    for (uint32_t ei = 0; ei < g->mods[mid].export_count; ei++) {
      const bnd_export_t *ex = &g->mods[mid].exports[ei];
      if (ex->reexport_req >= 0 && ex->reexport_imported && strcmp(ex->reexport_imported, "*") == 0) {
        int32_t tm = g->mods[mid].reqs[ex->reexport_req].target_mod;
        if (tm >= 0 && !g->mods[tm].is_cjs) root_marked[tm] = 1U;
      }
    }
  }
  /* In splitting mode, keep non-default exports of promoted internal `export *` split points & their
   * children alive (recursively for nested split points, without cascading on linear chains!). */
  if ((g->opts->flags & TMT_BND_OPT_SPLITTING) != 0U && g->mod_count > 0U) {
    uint32_t *pq = (uint32_t *)malloc((size_t)g->mod_count * sizeof(uint32_t));
    uint8_t *pwalked = (uint8_t *)calloc(g->mod_count, 1U);
    if (!pq || !pwalked) {
      free(pq); free(pwalked); free(root_marked); free(vis); free(wq); return false;
    }
    uint32_t pqh = 0U, pqt = 0U;
    for (uint32_t mid = 0; mid < g->mod_count; mid++) {
      if (root_marked[mid] == 1U && !g->mods[mid].is_cjs && g->mods[mid].has_ext_star && !g->mods[mid].has_int_cjs_star) {
        pwalked[mid] = 1U;
        pq[pqt++] = mid;
      }
    }
    while (pqh < pqt) {
      uint32_t start = pq[pqh++];
      uint32_t u = start;
      uint32_t steps = 0U;
      while (steps < g->mod_count) {
        steps++;
        bool has_direct_ext = false;
        uint32_t star_cnt = 0U;
        int32_t single_int = -1;
        for (uint32_t r = 0; r < g->mods[u].req_count; r++) {
          const bnd_req_t *rq = &g->mods[u].reqs[r];
          if (!rq->is_star_reexport || rq->ns_alias) continue;
          star_cnt++;
          if (rq->is_external) has_direct_ext = true;
          else if (rq->target_mod >= 0 && !g->mods[rq->target_mod].is_cjs) single_int = rq->target_mod;
        }
        if (has_direct_ext || star_cnt >= 2U) {
          if (u != start && root_marked[u] == 0U) root_marked[u] = 2U;
          for (uint32_t r = 0; r < g->mods[u].req_count; r++) {
            const bnd_req_t *rq = &g->mods[u].reqs[r];
            if (!rq->is_star_reexport || rq->ns_alias || rq->is_external || rq->target_mod < 0) continue;
            uint32_t tm = (uint32_t)rq->target_mod;
            if (!g->mods[tm].is_cjs) {
              if (root_marked[tm] == 0U) root_marked[tm] = 2U;
              if (g->mods[tm].has_ext_star && !g->mods[tm].has_int_cjs_star && !pwalked[tm]) {
                pwalked[tm] = 1U;
                pq[pqt++] = tm;
              }
            }
          }
          break;
        }
        if (star_cnt == 1U && single_int >= 0 && !pwalked[single_int]) {
          u = (uint32_t)single_int;
          pwalked[u] = 1U;
        } else {
          break;
        }
      }
    }
    free(pq);
    free(pwalked);
  }
  uint8_t *star_vis = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
  uint8_t *ns_visited = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
  uint32_t *ns_wq = (uint32_t *)malloc((size_t)(g->mod_count ? g->mod_count : 1U) * sizeof(uint32_t));
  if (!star_vis || !ns_visited || !ns_wq) {
    free(ns_wq); free(star_vis); free(ns_visited); free(root_marked); free(vis); free(wq); return false;
  }
  uint32_t ns_wlen = 0, ns_wi = 0;
  #define DRAIN_NS_WQ() do { \
    while (ns_wi < ns_wlen && !oom) { \
      uint32_t _cur_ns = ns_wq[ns_wi++]; \
      bnd_mod_t *_nsmod = &g->mods[_cur_ns]; \
      EVAL_MOD(_cur_ns); \
      if (!ensure_resolved_exports(g, _cur_ns, star_vis, vis)) { oom = true; break; } \
      for (uint32_t _nk = 0; _nk < _nsmod->resolved_export_count && !oom; _nk++) { \
        const bnd_ns_export_t *_nre = &_nsmod->resolved_exports[_nk]; \
        if (_nre->decl_idx >= 0) { \
          PUSH_STMT((uint32_t)_nre->mod_id, g->mods[_nre->mod_id].decls[_nre->decl_idx].stmt_idx); \
        } else if (_nre->mod_id >= 0 && !ns_visited[_nre->mod_id]) { \
          ns_visited[_nre->mod_id] = 1U; \
          ns_wq[ns_wlen++] = (uint32_t)_nre->mod_id; \
        } \
      } \
    } \
  } while (0)

  for (uint32_t em = 0; em < g->mod_count && !oom; em++) {
    if (!root_marked[em]) continue;
    bnd_mod_t *m = &g->mods[em];
    EVAL_MOD(em);
    if (!ensure_resolved_exports(g, em, star_vis, vis)) {
      oom = true;
    } else {
      for (uint32_t k = 0; k < m->resolved_export_count && !oom; k++) {
        const bnd_ns_export_t *re = &m->resolved_exports[k];
        if (root_marked[em] == 2U && re->ename && strcmp(re->ename, "default") == 0) continue;
        if (re->decl_idx >= 0) {
          PUSH_STMT((uint32_t)re->mod_id, g->mods[re->mod_id].decls[re->decl_idx].stmt_idx);
        } else if (re->mod_id >= 0 && !ns_visited[re->mod_id]) {
          /* Re-exported namespace `export * as ns from './target'` keeps all target exports transitively live */
          ns_visited[re->mod_id] = 1U;
          ns_wq[ns_wlen++] = (uint32_t)re->mod_id;
          DRAIN_NS_WQ();
        }
      }
    }
  }
  free(root_marked);
  if (oom) { free(ns_wq); free(star_vis); free(ns_visited); free(vis); free(wq); return false; }

  /* Precompute per-decl `has_write_ref` in O(total refs) so `bnd_decl_call_may_use_this` stays O(1)! */
  for (uint32_t mid = 0; mid < g->mod_count; mid++) {
    bnd_mod_t *m = &g->mods[mid];
    for (uint32_t ri = 0; ri < m->ref_count; ri++) {
      const bnd_ref_t *rf = &m->refs[ri];
      if ((rf->flags & BND_REF_IS_IMPORT) || rf->target_idx >= m->decl_count) continue;
      if (m->decls[rf->target_idx].kind == BND_DECL_FUNCTION && !m->decls[rf->target_idx].has_write_ref &&
          bnd_is_write_or_update_ref(&m->destr_memo, m->js, m->js_len, rf->start, rf->start + rf->len, rf->flags)) {
        m->decls[rf->target_idx].has_write_ref = true;
      }
    }
  }

  /* 2b. Classify non-escaping `import * as ns from './esm'` bindings (property-only reads)
   *     so unused namespace exports can be tree-shaken and `ns.prop` rewritten directly to canonical names! */
  for (uint32_t mid = 0; mid < g->mod_count && !oom; mid++) {
    bnd_mod_t *m = &g->mods[mid];
    for (uint32_t ii = 0; ii < m->import_count && !oom; ii++) {
      bnd_import_binding_t *ib = &m->imports[ii];
      /* A direct `eval` may read the namespace object itself. */
      if (!ib->is_namespace || m->has_direct_eval) continue;
      int32_t tm = (ib->origin_mod >= 0) ? ib->origin_mod : m->reqs[ib->req_idx].target_mod;
      if (tm < 0 || g->mods[tm].is_cjs || g->mods[tm].has_tla || g->mods[tm].has_int_cjs_star || g->mods[tm].has_ext_star) continue;
      if (!ensure_resolved_exports(g, (uint32_t)tm, star_vis, vis)) { oom = true; break; }
      bool ok = true;
      for (uint32_t ri = 0; ri < m->ref_count; ri++) {
        const bnd_ref_t *rf = &m->refs[ri];
        if (!(rf->flags & BND_REF_IS_IMPORT) || rf->target_idx != ii) continue;
        if (rf->flags & BND_REF_SHORTHAND) { ok = false; break; }
        uint32_t ps = 0, pe = 0;
        bool is_call = false;
        if (!bnd_parse_ns_prop_access(&m->destr_memo, m->js, m->js_len, rf->start, rf->start + rf->len, rf->flags, &ps, &pe, &is_call)) {
          ok = false; break;
        }
        const bnd_ns_export_t *re = bnd_find_resolved_export(&g->mods[tm], m->js + ps, pe - ps);
        if (!re || re->decl_idx < 0 || re->mod_id < 0 || g->mods[re->mod_id].is_cjs || g->mods[re->mod_id].has_tla) {
          ok = false; break;
        }
        if (is_call && (g->mods[re->mod_id].decls[re->decl_idx].ext_multi_star ||
                        g->mods[re->mod_id].decls[re->decl_idx].from_ns_prop ||
                        g->mods[re->mod_id].decls[re->decl_idx].ext_reexport_idx_plus1 != 0U ||
                        bnd_decl_call_may_use_this(&g->mods[re->mod_id], (uint32_t)re->decl_idx))) {
          ok = false; break;
        }
      }
      if (ok) ib->ns_direct_only = true;
    }
  }

  /* 3. Worklist propagation: live stmt -> referenced local decls & imported origin decls */
  for (uint32_t wi = 0; wi < wlen && !oom; wi++) {
    uint32_t mid = wq[wi].mod_id;
    uint32_t sidx = wq[wi].stmt_idx;
    bnd_mod_t *m = &g->mods[mid];
    bnd_stmt_t *st = &m->stmts[sidx];

    EVAL_MOD(mid);
    for (uint32_t i = 0; i < st->ref_decl_count && !oom; i++) {
      uint32_t di = st->ref_decls[i];
      if (di < m->decl_count) PUSH_STMT(mid, m->decls[di].stmt_idx);
    }
    /* A direct `eval` may read any import binding of the module, referenced elsewhere or not. */
    const uint32_t imp_n = m->has_direct_eval ? m->import_count : st->ref_import_count;
    for (uint32_t i = 0; i < imp_n && !oom; i++) {
      uint32_t ii = m->has_direct_eval ? i : st->ref_imports[i];
      if (ii >= m->import_count) continue;
      bnd_import_binding_t *ib = &m->imports[ii];
      if (ib->is_namespace) {
        int32_t tm = (ib->origin_mod >= 0) ? ib->origin_mod : m->reqs[ib->req_idx].target_mod;
        if (ib->ns_direct_only && tm >= 0) {
          /* Property-only namespace import: binary-search refs for `sidx` in O(log R + k) and mark ONLY referenced exports live! */
          uint32_t rlo = 0, rhi = m->ref_count;
          while (rlo < rhi) {
            uint32_t rmid = rlo + (rhi - rlo) / 2U;
            if (m->refs[rmid].stmt_idx < sidx) rlo = rmid + 1U;
            else rhi = rmid;
          }
          for (uint32_t ri = rlo; ri < m->ref_count && m->refs[ri].stmt_idx == sidx && !oom; ri++) {
            const bnd_ref_t *rf = &m->refs[ri];
            if (!(rf->flags & BND_REF_IS_IMPORT) || rf->target_idx != ii) continue;
            uint32_t ps = 0, pe = 0;
            if (bnd_parse_ns_prop_access(&m->destr_memo, m->js, m->js_len, rf->start, rf->start + rf->len, rf->flags, &ps, &pe, NULL)) {
              const bnd_ns_export_t *re = bnd_find_resolved_export(&g->mods[tm], m->js + ps, pe - ps);
              if (re && re->decl_idx >= 0 && re->mod_id >= 0) {
                PUSH_STMT((uint32_t)re->mod_id, g->mods[re->mod_id].decls[re->decl_idx].stmt_idx);
              }
            }
          }
        } else if (tm >= 0 && !ns_visited[tm]) {
          /* Escaped namespace import keeps all resolved exports transitively live */
          ns_visited[tm] = 1U;
          ns_wq[ns_wlen++] = (uint32_t)tm;
          DRAIN_NS_WQ();
        }
      } else if (ib->origin_mod >= 0 && ib->origin_decl_sym >= 0) {
        PUSH_STMT((uint32_t)ib->origin_mod, g->mods[ib->origin_mod].decls[ib->origin_decl_sym].stmt_idx);
      } else if (ib->origin_mod >= 0 && g->mods[ib->origin_mod].is_cjs) {
        EVAL_MOD((uint32_t)ib->origin_mod);
      }
    }
  }
  #undef DRAIN_NS_WQ
  free(ns_wq);
  free(star_vis);
  free(ns_visited);
  free(vis);

  #undef EVAL_MOD
  #undef PUSH_STMT
  free(wq);
  return !oom;
}

/* -------------------------------------------------------------------------
 * Stage 5: Scope Hoisting Rename & Parallel Module Emit
 * ------------------------------------------------------------------------- */

typedef struct {
  uint32_t start;
  uint32_t end;
  const char *replacement;
  bool is_shorthand;
  int32_t sort_tie; /* tie-breaker for zero-width insert patches at identical offsets (LIFO nesting!) */
} patch_t;

/* Order of two patches by (start, end, tie): -1, 0 or 1. 0 only when all three are the same. */
static int bnd_patch_order(uint32_t a_start, uint32_t a_end, int32_t a_tie, uint32_t b_start, uint32_t b_end, int32_t b_tie)
  _ensures(return >= -1 && return <= 1)
  _ensures((return == 0) == (a_start == b_start && a_end == b_end && a_tie == b_tie))
  _ensures((return == -1) == (a_start < b_start || (a_start == b_start && a_end < b_end) ||
                              (a_start == b_start && a_end == b_end && a_tie < b_tie)))
{
  if (a_start < b_start) return -1;
  if (a_start > b_start) return 1;
  if (a_end < b_end) return -1;
  if (a_end > b_end) return 1;
  if (a_tie < b_tie) return -1;
  if (a_tie > b_tie) return 1;
  return 0;
}

static int cmp_patch(const void *a, const void *b) {
  const patch_t *pa = (const patch_t *)a;
  const patch_t *pb = (const patch_t *)b;
  return bnd_patch_order(pa->start, pa->end, pa->sort_tie, pb->start, pb->end, pb->sort_tie);
}

/* Advance 0-based (line, UTF-16 column) monotonically from `*pos` to `target` in O(N) total time
 * across a module (handles LF, CRLF, standalone CR & UTF-16 surrogate pairs). */
static void advance_line_and_utf16_col(_array const uint8_t *buf, uint32_t *pos, uint32_t target,
                                       uint32_t *line, uint32_t *col)
  _requires(buf._length >= target && *pos <= target && (int64_t)target - (int64_t)*pos <= 0x3fffffffLL && *line <= 0x7fffffffU && *col <= 0x7fffffffU)
  _ensures(*pos == target)
  _ensures(*line >= _old(*line) && (int64_t)*line <= (int64_t)_old(*line) + ((int64_t)target - (int64_t)_old(*pos)))
  _ensures((int64_t)*col <= (int64_t)_old(*col) + 2LL * ((int64_t)target - (int64_t)_old(*pos)))
{
  uint32_t i = *pos;
  uint32_t l = *line;
  uint32_t c = *col;
  while (i < target)
    _invariant(_live(i) && _live(l) && _live(c))
    _invariant(i >= _old(*pos) && i <= target)
    _invariant(l >= _old(*line) && (int64_t)l <= (int64_t)_old(*line) + ((int64_t)i - (int64_t)_old(*pos)))
    _invariant((int64_t)c <= (int64_t)_old(*col) + 2LL * ((int64_t)i - (int64_t)_old(*pos)))
    _decreases(target - i)
  {
    uint8_t b = buf[i];
    if (b == '\n') { l += 1U; c = 0U; i += 1U; }
    else if (b == '\r' && target - i > 1U && buf[i + 1U] == '\n') { l += 1U; c = 0U; i += 2U; }
    else if (b == '\r') { l += 1U; c = 0U; i += 1U; }
    else {
      uint32_t dc = 1U;
      if (b >= 0xF0U) dc = 2U;
      else if (b >= 0x80U && b < 0xC0U) dc = 0U;
      c += dc;
      i += 1U;
    }
  }
  *pos = i;
  *line = l;
  *col = c;
}

static void mod_push_emitted_line(bnd_mod_t *m, uint32_t orig_line, uint32_t orig_col) {
  if (m->emitted_line_count >= m->emitted_line_cap) {
    uint32_t nc = m->emitted_line_cap ? m->emitted_line_cap * 2U : 64U;
    uint32_t *na = (uint32_t *)realloc(m->emitted_orig_lines, (size_t)nc * sizeof(uint32_t));
    if (!na) { m->emit_failed = true; return; }
    m->emitted_orig_lines = na;
    uint32_t *nc_arr = (uint32_t *)realloc(m->emitted_orig_cols, (size_t)nc * sizeof(uint32_t));
    if (!nc_arr) { m->emit_failed = true; return; }
    m->emitted_orig_cols = nc_arr;
    m->emitted_line_cap = nc;
  }
  m->emitted_orig_lines[m->emitted_line_count] = orig_line;
  m->emitted_orig_cols[m->emitted_line_count] = orig_col;
  m->emitted_line_count++;
}

static void mod_record_emitted_lines(bnd_mod_t *m, size_t start_off, uint32_t orig_line_start, uint32_t orig_col_first) {
  uint32_t cur_orig = orig_line_start;
  bool first = true;
  for (size_t p = start_off; p < m->emitted.len; p++) {
    uint8_t b = m->emitted.data[p];
    if (b == '\n' || b == '\r') {
      if (b == '\r' && p + 1U < m->emitted.len && m->emitted.data[p + 1U] == '\n') p++;
      mod_push_emitted_line(m, cur_orig++, first ? orig_col_first : 0U);
      if (m->emit_failed) return;
      first = false;
    }
  }
}

/* Number of runs that start at or before output offset `off`. Runs are in order of `out`: the one before the result
 * starts at or before `off`, and the one at the result after it. */
static uint32_t bnd_ts_runs_upto(_array const bnd_ts_run_t *runs, uint32_t n, uint32_t off)
  _requires(runs._length >= n)
  _ensures(return <= n)
  _ensures((return > 0U && return <= n) ==> runs[return - 1U].out <= off)
  _ensures(return < n ==> runs[return].out > off)
{
  uint32_t lo = 0, hi = n;
  while (lo < hi)
    _invariant(_live(lo) && _live(hi) && lo <= hi && hi <= n && runs._length >= n)
    _invariant((lo > 0U && lo <= n) ==> runs[lo - 1U].out <= off)
    _invariant(hi < n ==> runs[hi].out > off)
    _decreases(hi - lo)
  {
    const uint32_t mid = lo + (hi - lo) / 2U;
    if (runs[mid].out <= off) lo = mid + 1U;
    else hi = mid;
  }
  return lo;
}

/* Map a byte offset in `m->js` back to its exact byte offset in `m->raw_src` using TS/TSX lowering runs. */
static uint32_t ts_map_js_offset_to_raw(const bnd_mod_t *m, uint32_t js_off) {
  if (!m->ts_runs || m->ts_run_count == 0) return js_off;
  const uint32_t upto = bnd_ts_runs_upto(m->ts_runs, m->ts_run_count, js_off);
  if (upto == 0U) return m->ts_runs[0].src;
  const bnd_ts_run_t *r = &m->ts_runs[upto - 1U];
  return r->src + (js_off < r->out + r->length ? js_off - r->out : r->length);
}

static void mod_js_off_to_orig_lc(const bnd_mod_t *m, uint32_t js_off,
                                  uint32_t *pos, uint32_t *line, uint32_t *col) {
  if (m->ts_run_count > 0 && m->raw_src) {
    uint32_t raw_off = ts_map_js_offset_to_raw(m, js_off);
    if (raw_off > m->raw_len) raw_off = m->raw_len;
    if (raw_off < *pos) { *pos = 0; *line = 0; *col = 0; }
    advance_line_and_utf16_col(m->raw_src, pos, raw_off, line, col);
  } else {
    advance_line_and_utf16_col(m->js, pos, js_off, line, col);
  }
}

static void mod_push_sm_anchor(bnd_mod_t *m, uint32_t eline, uint32_t ecol,
                               uint32_t oline, uint32_t ocol, uint8_t is_patch);
static void advance_emit_line_col(_array const uint8_t *buf, size_t *pos, size_t target,
                                  uint32_t *line, uint32_t *col)
  _requires(buf._length >= target && *pos <= target && target <= 0x7fffffffU && (int64_t)target - (int64_t)*pos <= 0x3fffffffLL && *line <= 0x7fffffffU && *col <= 0x7fffffffU)
  _ensures(*pos == target)
  _ensures(*line >= _old(*line) && (int64_t)*line <= (int64_t)_old(*line) + ((int64_t)target - (int64_t)_old(*pos)))
  _ensures((int64_t)*col <= (int64_t)_old(*col) + 2LL * ((int64_t)target - (int64_t)_old(*pos)))
{
  size_t i = *pos;
  uint32_t l = *line;
  uint32_t c = *col;
  while (i < target)
    _invariant(_live(i) && _live(l) && _live(c))
    _invariant(i >= _old(*pos) && i <= target)
    _invariant(l >= _old(*line) && (int64_t)l <= (int64_t)_old(*line) + ((int64_t)i - (int64_t)_old(*pos)))
    _invariant((int64_t)c <= (int64_t)_old(*col) + 2LL * ((int64_t)i - (int64_t)_old(*pos)))
    _decreases(target - i)
  {
    uint8_t b = buf[i];
    if (b == '\n') { l += 1U; c = 0U; }
    else if (b == '\r' && target - i > 1U && buf[i + 1U] == '\n') { l += 1U; c = 0U; i += 1U; }
    else if (b == '\r') { l += 1U; c = 0U; }
    else {
      uint32_t dc = 1U;
      if (b >= 0xF0U) dc = 2U;
      else if (b >= 0x80U && b < 0xC0U) dc = 0U;
      c += dc;
    }
    i += 1U;
  }
  *pos = i;
  *line = l;
  *col = c;
}

/* Push intra-line column anchors for every TS/TSX lowering run intersecting `[js_start, js_end)` so
 * columns inside lowered `enum`, parameter properties, and JSX expressions map to exact UTF-16 columns in `raw_src`. */
static void mod_push_ts_span_anchors(bnd_mod_t *m, uint32_t js_start, uint32_t js_end,
                                     size_t emit_base_off, uint32_t emit_base_line, uint32_t emit_base_col,
                                     uint32_t *io_src_pos, uint32_t *io_src_line, uint32_t *io_src_col) {
  if (!m->ts_runs || m->ts_run_count == 0 || !m->raw_src || js_start >= js_end) return;
  uint32_t lo = 0, hi = m->ts_run_count;
  while (lo < hi) {
    uint32_t mid = lo + (hi - lo) / 2U;
    if (m->ts_runs[mid].out + m->ts_runs[mid].length <= js_start) lo = mid + 1U;
    else hi = mid;
  }
  size_t epos = emit_base_off;
  uint32_t eline = emit_base_line, ecol = emit_base_col;
  for (uint32_t ri = lo; ri < m->ts_run_count; ri++) {
    const bnd_ts_run_t *r = &m->ts_runs[ri];
    if (r->out >= js_end) break;
    uint32_t jp = (r->out > js_start) ? r->out : js_start;
    size_t target_epos = emit_base_off + (size_t)(jp - js_start);
    if (target_epos > m->emitted.len) target_epos = m->emitted.len;
    advance_emit_line_col(m->emitted.data, &epos, target_epos, &eline, &ecol);
    mod_js_off_to_orig_lc(m, jp, io_src_pos, io_src_line, io_src_col);
    mod_push_sm_anchor(m, eline, ecol, *io_src_line, *io_src_col, 0U);
  }
}

/* Record line mappings for an unpatched source span `[src_start, src_end)` being copied into `m->emitted`,
 * keeping `cur_line_orig` synchronized across both multi-line patches and TS/TSX lowering runs. */
static void mod_record_unpatched_span_lines(bnd_mod_t *m, const uint8_t *js, uint32_t src_start, uint32_t src_end,
                                            uint32_t *io_src_pos, uint32_t *io_src_line, uint32_t *io_src_col,
                                            uint32_t *io_cur_line_orig, uint32_t *io_cur_line_col) {
  bool has_ts_runs = (m->ts_run_count > 0 && m->raw_src != NULL);
  uint32_t sline = *io_src_line;
  for (uint32_t p = src_start; p < src_end; p++) {
    uint8_t b = js[p];
    if (b == '\n' || b == '\r') {
      if (b == '\r' && p + 1U < src_end && js[p + 1U] == '\n') p++;
      mod_push_emitted_line(m, *io_cur_line_orig, *io_cur_line_col);
      if (m->emit_failed) return;
      if (has_ts_runs) {
        mod_js_off_to_orig_lc(m, p + 1U, io_src_pos, io_src_line, io_src_col);
        *io_cur_line_orig = *io_src_line;
        *io_cur_line_col = *io_src_col;
      } else {
        sline++;
        *io_cur_line_orig = sline;
        *io_cur_line_col = 0U;
      }
    }
  }
}

static void mod_push_sm_anchor(bnd_mod_t *m, uint32_t eline, uint32_t ecol,
                               uint32_t oline, uint32_t ocol, uint8_t is_patch) {
  if (m->emitted_anchor_count > 0) {
    bnd_sm_anchor_t *prev = &m->emitted_anchors[m->emitted_anchor_count - 1U];
    if (prev->emitted_line == eline && prev->emitted_col == ecol) {
      prev->orig_line = oline;
      prev->orig_col = ocol;
      prev->is_patch = is_patch;
      return;
    }
  }
  if (m->emitted_anchor_count >= m->emitted_anchor_cap) {
    uint32_t nc = m->emitted_anchor_cap ? m->emitted_anchor_cap * 2U : 64U;
    bnd_sm_anchor_t *na = (bnd_sm_anchor_t *)realloc(m->emitted_anchors, (size_t)nc * sizeof(bnd_sm_anchor_t));
    if (!na) { m->emit_failed = true; return; }
    m->emitted_anchors = na;
    m->emitted_anchor_cap = nc;
  }
  m->emitted_anchors[m->emitted_anchor_count++] = (bnd_sm_anchor_t){ eline, ecol, oline, ocol, is_patch };
}

/* Position of the first of `exports[0..n)` that exports declaration `decl_idx`, or `n`. */
static uint32_t bnd_export_of_decl(_array const bnd_export_t *exports, uint32_t n, int32_t decl_idx)
  _requires(exports._length >= n)
  _ensures(return <= n)
  _ensures(return < n ==> exports[return].decl_idx == decl_idx)
  _ensures(_forall(uint32_t j, (j < n && j < return) ==> exports[j].decl_idx != decl_idx))
{
  for (uint32_t i = 0; i < n; i++)
    _invariant(_live(i) && i <= n && exports._length >= n)
    _invariant(_forall(uint32_t j, (j < n && j < i) ==> exports[j].decl_idx != decl_idx))
    _decreases(n - i)
  {
    if (exports[i].decl_idx == decl_idx) return i;
  }
  return n;
}

static const char *find_mod_export_name_for_decl(const bnd_mod_t *m, int32_t decl_idx) {
  const uint32_t e = bnd_export_of_decl(m->exports, m->export_count, decl_idx);
  return e < m->export_count ? m->exports[e].exported_name : NULL;
}

/* Standard ECMA-262 §10.4.6 Module Namespace Exotic Object emitter (O(E), read-only on `g`):
 * Reads the pre-computed `em->resolved_exports` table when cached (zero heap allocations in parallel workers!). */
static const bnd_export_t *bnd_find_ext_named_reexport(const bnd_mod_t *em, int32_t decl_idx);
static void emit_ext_reexp_cjs_read(tmt_min_buf_t *buf, const bnd_mod_t *em, uint32_t mid, uint32_t req_idx, const char *imp, bool is_ns);

static void emit_ext_multi_star_read(tmt_min_buf_t *buf, const bnd_mod_t *m, int32_t decl_idx) {
  const bnd_decl_t *dc = &m->decls[decl_idx];
  const char *ename = find_mod_export_name_for_decl(m, decl_idx);
  if (!ename) ename = dc->name;
  buf_cstr(buf, dc->canonical_name);
  buf_cstr(buf, "[");
  bnd_json_append_escaped(buf, (const uint8_t *)ename, strlen(ename));
  buf_cstr(buf, "]");
}

static void emit_esm_ns_getters(tmt_min_buf_t *buf, const bnd_graph_t *g, uint32_t mid, const uint8_t *lazy_mods,
                                bool is_cjs_output, bool splitting, const int32_t *mod_to_chunk,
                                const bnd_chunk_plan_t *cplans, int32_t cur_chunk) {
  const bnd_mod_t *em = &g->mods[mid];
  const bnd_ns_export_t *entries = em->resolved_exports;
  uint32_t count = em->resolved_export_count;
  bnd_ns_export_t *tmp_entries = NULL;
  if (!em->resolved_exports_ready) {
    uint8_t *star_vis = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
    uint8_t *res_vis = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
    if (!star_vis || !res_vis) { free(star_vis); free(res_vis); buf->oom = true; return; }
    bnd_u64_set_t emitted_exps = { NULL, 0, 0 };
    uint32_t cap = 0;
    count = 0;
    bool ok = collect_all_exports_rec(g, mid, mid, star_vis, res_vis, &emitted_exps, &tmp_entries, &count, &cap);
    bnd_u64_set_free(&emitted_exps);
    free(star_vis);
    free(res_vis);
    if (!ok) { free(tmp_entries); buf->oom = true; return; }
    if (count > 1U) qsort(tmp_entries, count, sizeof(bnd_ns_export_t), cmp_ns_export_entry);
    entries = tmp_entries;
  }

  /* Precompute reachable external star specifiers and intermediate explicit export names ONCE in O(V+E)
   * when `em->has_ext_star` so duplicate named+star external re-export checks are O(1) in the common case. */
  bnd_u64_set_t ext_star_spec_set = { NULL, 0, 0 };
  bnd_u64_set_t inter_exp_set = { NULL, 0, 0 };
  bnd_u64_set_t em_explicit_set = { NULL, 0, 0 };
  uint8_t *dv = NULL;
  uint32_t *dq = NULL;
  if ((em->has_ext_star || em->has_int_cjs_star) && count > 0U) {
    for (uint32_t ee = 0; ee < em->export_count; ee++) {
      if (!em->exports[ee].is_star_synth && em->exports[ee].exported_name) {
        if (!bnd_u64_set_add(&em_explicit_set, bnd_fnv1a_cstr(em->exports[ee].exported_name))) { buf->oom = true; break; }
      }
    }
  }
  if (!buf->oom && em->has_ext_star && count > 0U) {
    dv = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
    dq = (uint32_t *)malloc((size_t)(g->mod_count ? g->mod_count : 1U) * sizeof(uint32_t));
    if (!dv || !dq) {
      buf->oom = true;
    } else {
      uint32_t dqh = 0U, dqt = 0U;
      dv[mid] = 1U; dq[dqt++] = mid;
      while (dqh < dqt && !buf->oom) {
        uint32_t du = dq[dqh++];
        const bnd_mod_t *dum = &g->mods[du];
        if (du != mid) {
          for (uint32_t be = 0; be < dum->export_count; be++) {
            if (!dum->exports[be].is_star_synth && dum->exports[be].exported_name) {
              if (!bnd_u64_set_add(&inter_exp_set, bnd_fnv1a_cstr(dum->exports[be].exported_name))) { buf->oom = true; break; }
            }
          }
        }
        for (uint32_t dr = 0; dr < dum->req_count && !buf->oom; dr++) {
          const bnd_req_t *drq = &dum->reqs[dr];
          if (!drq->is_star_reexport || drq->ns_alias) continue;
          if (drq->is_external && drq->specifier) {
            if (!bnd_u64_set_add(&ext_star_spec_set, bnd_fnv1a_cstr(drq->specifier))) { buf->oom = true; break; }
          } else if (drq->target_mod >= 0 && !g->mods[drq->target_mod].is_cjs && !dv[drq->target_mod]) {
            dv[drq->target_mod] = 1U;
            dq[dqt++] = (uint32_t)drq->target_mod;
          }
        }
      }
    }
  }

  buf_cstr(buf, "{ ");
  bool first = true;
  for (uint32_t i = 0; i < count && !buf->oom; i++) {
    const char *ename = entries[i].ename;
    int32_t tmod = entries[i].mod_id;
    int32_t dIdx = entries[i].decl_idx;
    if (dIdx < 0) {
      /* Re-exported Module Namespace Object (`export * as ns from './target'`) */
      if (!first) buf_cstr(buf, ", ");
      first = false;
      tmt_min_buf_push(buf, '[');
      bnd_json_append_escaped(buf, (const uint8_t *)ename, strlen(ename));
      buf_cstr(buf, "]: () => ");
      char nsref[64];
      int rl = (lazy_mods && lazy_mods[tmod])
        ? snprintf(nsref, sizeof(nsref), "__lazy_ns_m%u", g->mods[tmod].runtime_name_id)
        : snprintf(nsref, sizeof(nsref), "__get_ns_m%u()", g->mods[tmod].runtime_name_id);
      if (rl > 0 && (size_t)rl < sizeof(nsref)) tmt_min_buf_append(buf, (const uint8_t *)nsref, (size_t)rl);
      continue;
    }
    const char *cn = g->mods[tmod].decls[dIdx].canonical_name;
    if (!cn) continue;
    bool em_explicit = false;
    bool is_synth_star_decl = g->mods[tmod].decls[dIdx].is_star_synth;
    const bnd_export_t *named_ext_ex = (!is_synth_star_decl &&
                                        g->mods[tmod].decls[dIdx].ext_reexport_idx_plus1 != 0U &&
                                        g->mods[tmod].decls[dIdx].ext_reexport_idx_plus1 <= g->mods[tmod].export_count)
      ? &g->mods[tmod].exports[g->mods[tmod].decls[dIdx].ext_reexport_idx_plus1 - 1U] : NULL;
    bool check_dup_ext_star = (named_ext_ex && named_ext_ex->reexport_req >= 0 &&
                               g->mods[tmod].reqs[named_ext_ex->reexport_req].is_external &&
                               g->mods[tmod].reqs[named_ext_ex->reexport_req].specifier &&
                               !g->mods[tmod].reqs[named_ext_ex->reexport_req].ns_alias &&
                               named_ext_ex->reexport_imported &&
                               strcmp(named_ext_ex->reexport_imported, ename) == 0 &&
                               em->has_ext_star);
    if ((is_synth_star_decl && !(lazy_mods && lazy_mods[mid] && !em->has_int_cjs_star && !em->has_ext_star)) ||
        check_dup_ext_star) {
      em_explicit = bnd_u64_set_has(&em_explicit_set, bnd_fnv1a_cstr(ename));
      if (!em_explicit && is_synth_star_decl && !(lazy_mods && lazy_mods[mid] && !em->has_int_cjs_star && !em->has_ext_star)) {
        continue;
      }
      if (!em_explicit && check_dup_ext_star) {
        /* Star-derived `export { x } from 'pkg'` alongside an unshadowed `export * from 'pkg'` refers to the
         * exact same external binding: skip duplicating it in `g` so `ext_ns_list` provides it without self-conflict. */
        const char *same_spec = g->mods[tmod].reqs[named_ext_ex->reexport_req].specifier;
        bool dup_on_star = false;
        if (bnd_u64_set_has(&ext_star_spec_set, bnd_fnv1a_cstr(same_spec))) {
          if (!bnd_u64_set_has(&inter_exp_set, bnd_fnv1a_cstr(ename))) {
            dup_on_star = true;
          } else if (dv && dq) {
            memset(dv, 0, g->mod_count ? g->mod_count : 1U);
            uint32_t dqh = 0U, dqt = 0U;
            dv[mid] = 1U; dq[dqt++] = mid;
            while (dqh < dqt && !dup_on_star) {
              uint32_t du = dq[dqh++];
              const bnd_mod_t *dum = &g->mods[du];
              for (uint32_t dr = 0; dr < dum->req_count; dr++) {
                const bnd_req_t *drq = &dum->reqs[dr];
                if (!drq->is_star_reexport || drq->ns_alias) continue;
                if (drq->is_external && drq->specifier) {
                  if (strcmp(drq->specifier, same_spec) == 0) { dup_on_star = true; break; }
                } else if (drq->target_mod >= 0 && !g->mods[drq->target_mod].is_cjs && !dv[drq->target_mod]) {
                  uint32_t dtm = (uint32_t)drq->target_mod;
                  dv[dtm] = 1U;
                  bool blk = false;
                  for (uint32_t be = 0; be < g->mods[dtm].export_count; be++) {
                    if (!g->mods[dtm].exports[be].is_star_synth && g->mods[dtm].exports[be].exported_name &&
                        strcmp(g->mods[dtm].exports[be].exported_name, ename) == 0) { blk = true; break; }
                  }
                  if (!blk) dq[dqt++] = dtm;
                }
              }
            }
          }
        }
        if (dup_on_star) continue;
      }
    }
    if (!first) buf_cstr(buf, ", ");
    first = false;
    tmt_min_buf_push(buf, '[');
    bnd_json_append_escaped(buf, (const uint8_t *)ename, strlen(ename));
    buf_cstr(buf, "]: () => ");
    if (lazy_mods && (uint32_t)tmod != mid && lazy_mods[tmod]) {
      const char *oexp = find_mod_export_name_for_decl(&g->mods[tmod], dIdx);
      const char *prop = oexp ? oexp : ename;
      char pfx[48];
      int pl = snprintf(pfx, sizeof(pfx), "__lazy_ns_m%u[", g->mods[tmod].runtime_name_id);
      if (pl > 0 && (size_t)pl < sizeof(pfx)) tmt_min_buf_append(buf, (const uint8_t *)pfx, (size_t)pl);
      else { buf->oom = true; break; }
      bnd_json_append_escaped(buf, (const uint8_t *)prop, strlen(prop));
      tmt_min_buf_push(buf, ']');
    } else if (g->mods[tmod].decls[dIdx].hoist_to_chunk_top &&
               bnd_hoisted_kind_has_tdz((uint32_t)g->mods[tmod].decls[dIdx].kind)) {
      bnd_rt(buf, &g->hn, "__esmR.g(");
      buf_cstr(buf, cn);
      buf_cstr(buf, ", ");
      bnd_json_append_escaped(buf, (const uint8_t *)ename, strlen(ename));
      tmt_min_buf_push(buf, ')');
    } else if (g->mods[tmod].decls[dIdx].ext_multi_star || g->mods[tmod].decls[dIdx].from_ns_prop) {
      bool cross_entry_val = (splitting && mod_to_chunk && cplans &&
                              mod_to_chunk[tmod] >= 0 && mod_to_chunk[tmod] != cur_chunk &&
                              cplans[mod_to_chunk[tmod]].entry_mod == tmod);
      if (cross_entry_val) buf_cstr(buf, cn);
      else emit_ext_multi_star_read(buf, &g->mods[tmod], dIdx);
    } else if (is_cjs_output) {
      const bnd_export_t *ext_ex = bnd_find_ext_named_reexport(&g->mods[tmod], dIdx);
      if (ext_ex) emit_ext_reexp_cjs_read(buf, &g->mods[tmod], (uint32_t)tmod, (uint32_t)ext_ex->reexport_req, ext_ex->reexport_imported, ext_ex->is_ns_reexport);
      else buf_cstr(buf, cn);
    } else {
      buf_cstr(buf, cn);
    }
  }
  buf_cstr(buf, " }");
  bnd_u64_set_free(&em_explicit_set);
  bnd_u64_set_free(&ext_star_spec_set);
  bnd_u64_set_free(&inter_exp_set);
  free(dv);
  free(dq);
  free(tmp_entries);
}

static size_t bnd_cjs_skip_trivia(_array const uint8_t *js, size_t jl, size_t p)
  _requires(js._length == jl && p <= jl)
  _ensures(return >= p && return <= jl)
  _ensures((return < jl) ==> (js[return] != 32 && js[return] != 9 && js[return] != 13 && js[return] != 10))
{
  while (p < jl)
    _invariant(_live(p) && p >= _old(p) && p <= jl && js._length == jl)
    _decreases(jl - p)
  {
    if (js[p] == ' ' || js[p] == '\t' || js[p] == '\r' || js[p] == '\n') {
      p++;
    } else if (js[p] == '/' && jl - p > 1U && js[p + 1U] == '/') {
      p += 2U;
      while (p < jl && js[p] != '\n' && js[p] != '\r')
        _invariant(_live(p) && p >= _old(p) && p <= jl && js._length == jl)
        _decreases(jl - p)
      {
        p++;
      }
    } else if (js[p] == '/' && jl - p > 1U && js[p + 1U] == '*') {
      p += 2U;
      while (jl - p > 1U && !(js[p] == '*' && js[p + 1U] == '/'))
        _invariant(_live(p) && p >= _old(p) && p <= jl && js._length == jl)
        _decreases(jl - p)
      {
        p++;
      }
      p = (jl - p > 1U) ? p + 2U : jl;
    } else {
      return p;
    }
  }
  return p;
}

static bool bnd_is_static_only_cjs(const uint8_t *js, size_t jl) {
  if (!js || jl == 0U) return true;
  uint32_t brace_depth = 0U;
  uint32_t paren_depth = 0U;
  uint32_t bracket_depth = 0U;
  uint32_t fn_paren_depth = 0U;
  bool expect_fn_paren = false;
  bool cond_seen = false;
  bool in_concise_arrow = false;
  bool prev_was_incdec = false;
  uint8_t prev_sig = ';';
  size_t i = 0U;
  while (i < jl) {
    uint8_t c = js[i];
    if (c == ' ' || c == '\t') { i++; continue; }
    if (c == '\r' || c == '\n') {
      if (brace_depth == 0U && paren_depth == 0U &&
          (prev_sig == 'I' || prev_sig == ')' || prev_sig == ']' || prev_sig == '}' || prev_sig == '0' || prev_sig == '"')) {
        size_t p = i + 1U;
        while (p < jl && (js[p] == ' ' || js[p] == '\t' || js[p] == '\r' || js[p] == '\n')) p++;
        uint8_t nc = p < jl ? js[p] : 0U;
        if (nc != '.' && nc != '[' && nc != '(' && nc != '?' && nc != ':' && nc != '&' && nc != '|' &&
            nc != '+' && nc != '-' && nc != '*' && nc != '/' && nc != '=' && nc != ',') {
          in_concise_arrow = false;
        }
      }
      i++;
      continue;
    }
    if (c == '/' && i + 1U < jl && js[i + 1U] == '/') {
      i += 2U;
      while (i < jl && js[i] != '\n' && js[i] != '\r') i++;
      continue;
    }
    if (c == '/' && i + 1U < jl && js[i + 1U] == '*') {
      i += 2U;
      while (i + 1U < jl && !(js[i] == '*' && js[i + 1U] == '/')) i++;
      i = (i + 1U < jl) ? i + 2U : jl;
      continue;
    }
    if (c == '/' && (prev_sig == ';' || prev_sig == '{' || prev_sig == '(' || prev_sig == '[' ||
                     prev_sig == ',' || prev_sig == '=' || prev_sig == ':' || prev_sig == '?' ||
                     prev_sig == '!' || prev_sig == '&' || prev_sig == '|' || prev_sig == '+' ||
                     prev_sig == '-' || prev_sig == '*' || prev_sig == '%' || prev_sig == '^' ||
                     prev_sig == '~' || prev_sig == '<' || prev_sig == '>')) {
      i++;
      bool in_cls = false;
      while (i < jl) {
        if (js[i] == '\\' && i + 1U < jl) { i += 2U; continue; }
        if (js[i] == '[') in_cls = true;
        else if (js[i] == ']') in_cls = false;
        else if (js[i] == '/' && !in_cls) { i++; break; }
        else if (js[i] == '\n' || js[i] == '\r') break;
        i++;
      }
      while (i < jl && ((js[i] >= 'a' && js[i] <= 'z') || (js[i] >= 'A' && js[i] <= 'Z'))) i++;
      prev_sig = 'R';
      continue;
    }
    if (c == '\'' || c == '"' || c == '`') {
      uint8_t q = c;
      i++;
      while (i < jl && js[i] != q) {
        if (js[i] == '\\' && i + 1U < jl) { i += 2U; continue; }
        if (q == '`' && js[i] == '$' && i + 1U < jl && js[i + 1U] == '{') return false;
        i++;
      }
      if (i < jl) i++;
      prev_sig = '"';
      continue;
    }
    if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' || c == '$') {
      size_t s = i++;
      while (i < jl && ((js[i] >= 'a' && js[i] <= 'z') || (js[i] >= 'A' && js[i] <= 'Z') ||
                        (js[i] >= '0' && js[i] <= '9') || js[i] == '_' || js[i] == '$')) i++;
      size_t len = i - s;
      if (prev_sig != '.') {
        if ((len == 6U && memcmp(js + s, "module", 6U) == 0) ||
            (len == 4U && memcmp(js + s, "this", 4U) == 0) ||
            (len == 6U && memcmp(js + s, "Object", 6U) == 0) ||
            (len == 7U && memcmp(js + s, "Reflect", 7U) == 0) ||
            (len == 5U && memcmp(js + s, "Proxy", 5U) == 0) ||
            (len == 4U && memcmp(js + s, "eval", 4U) == 0) ||
            (len == 4U && memcmp(js + s, "with", 4U) == 0) ||
            (len == 6U && memcmp(js + s, "delete", 6U) == 0) ||
            (len == 9U && memcmp(js + s, "arguments", 9U) == 0)) {
          return false;
        }
        if (brace_depth == 0U &&
            ((len == 2U && memcmp(js + s, "if", 2U) == 0) ||
             (len == 3U && memcmp(js + s, "try", 3U) == 0) ||
             (len == 3U && memcmp(js + s, "for", 3U) == 0) ||
             (len == 5U && memcmp(js + s, "while", 5U) == 0) ||
             (len == 6U && memcmp(js + s, "switch", 6U) == 0))) {
          cond_seen = true;
        }
        if (brace_depth == 0U && len == 8U && memcmp(js + s, "function", 8U) == 0) {
          expect_fn_paren = true;
        }
        if (len == 7U && memcmp(js + s, "exports", 7U) == 0) {
          if (brace_depth > 0U || bracket_depth > 0U || fn_paren_depth > 0U || cond_seen || in_concise_arrow || prev_was_incdec) return false;
          if (paren_depth > 0U) {
            /* Reject arrow default parameters at any paren nesting like `((a = exports.extra = 1) => {})`. */
            uint32_t pd = paren_depth;
            size_t scan = i;
            while (scan < jl && pd > 0U) {
              scan = bnd_cjs_skip_trivia(js, jl, scan);
              if (scan >= jl) break;
              if (js[scan] == '(') {
                pd++;
                scan++;
              } else if (js[scan] == ')') {
                pd--;
                scan++;
                size_t after = bnd_cjs_skip_trivia(js, jl, scan);
                if (after + 1U < jl && js[after] == '=' && js[after + 1U] == '>') return false;
              } else if (js[scan] == '\'' || js[scan] == '"' || js[scan] == '`') {
                uint8_t q = js[scan++];
                while (scan < jl && js[scan] != q) { if (js[scan] == '\\') scan++; if (scan < jl) scan++; }
                if (scan < jl) scan++;
              } else {
                scan++;
              }
            }
          }
          size_t p = bnd_cjs_skip_trivia(js, jl, i);
          if (p >= jl || js[p] != '.') return false;
          p = bnd_cjs_skip_trivia(js, jl, p + 1U);
          if (p >= jl || !((js[p] >= 'a' && js[p] <= 'z') || (js[p] >= 'A' && js[p] <= 'Z') || js[p] == '_' || js[p] == '$')) return false;
          while (p < jl && ((js[p] >= 'a' && js[p] <= 'z') || (js[p] >= 'A' && js[p] <= 'Z') ||
                            (js[p] >= '0' && js[p] <= '9') || js[p] == '_' || js[p] == '$')) p++;
          p = bnd_cjs_skip_trivia(js, jl, p);
          bool wrapped_paren = false;
          while (p < jl && js[p] == ')') {
            wrapped_paren = true;
            p = bnd_cjs_skip_trivia(js, jl, p + 1U);
          }
          if (p < jl) {
            uint8_t ac = js[p];
            if (ac == '(' || ac == '`') {
              /* Method call `exports.x()` / tagged template `exports.x`...`` binds `this = exports` and may mutate `exports`. */
              return false;
            } else if (ac == '=') {
              /* Reject `(exports.extra) = 2` (parenthesized LHS assignment), while allowing plain `exports.n = 1` and `==` / `===` reads. */
              if (wrapped_paren && (p + 1U >= jl || js[p + 1U] != '=')) return false;
            } else if ((ac == '+' && p + 1U < jl && (js[p + 1U] == '+' || js[p + 1U] == '=')) ||
                       (ac == '-' && p + 1U < jl && (js[p + 1U] == '-' || js[p + 1U] == '=')) ||
                       ((ac == '*' || ac == '/' || ac == '%' || ac == '^' || ac == '&' || ac == '|') && p + 1U < jl && js[p + 1U] == '=') ||
                       ((ac == '*' || ac == '&' || ac == '|' || ac == '?' || ac == '<' || ac == '>') && p + 2U < jl && js[p + 1U] == ac && js[p + 2U] == '=') ||
                       (ac == '>' && p + 3U < jl && js[p + 1U] == '>' && js[p + 2U] == '>' && js[p + 3U] == '=')) {
              /* Compound/logical/update assignment (`**=`, `||=`, `+=`, `++`, `(exports.x)++`, etc.) is dynamic. */
              return false;
            }
          }
        }
      }
      prev_was_incdec = false;
      prev_sig = 'I';
      continue;
    }
    if (c == '{') { brace_depth++; expect_fn_paren = false; prev_was_incdec = false; prev_sig = '{'; i++; continue; }
    if (c == '}') { if (brace_depth > 0U) brace_depth--; prev_was_incdec = false; prev_sig = '}'; i++; continue; }
    if (c == '[') { bracket_depth++; prev_was_incdec = false; prev_sig = '['; i++; continue; }
    if (c == ']') { if (bracket_depth > 0U) bracket_depth--; prev_was_incdec = false; prev_sig = ']'; i++; continue; }
    if (c == '(') {
      paren_depth++;
      if (expect_fn_paren && fn_paren_depth == 0U) { fn_paren_depth = paren_depth; expect_fn_paren = false; }
      prev_sig = '(';
      i++;
      continue;
    }
    if (c == ')') {
      if (fn_paren_depth > 0U && paren_depth == fn_paren_depth) fn_paren_depth = 0U;
      if (paren_depth > 0U) paren_depth--;
      prev_was_incdec = false;
      prev_sig = ')';
      i++;
      continue;
    }
    if ((c == '+' && i + 1U < jl && js[i + 1U] == '+') || (c == '-' && i + 1U < jl && js[i + 1U] == '-')) {
      prev_was_incdec = true;
      prev_sig = c;
      i += 2U;
      continue;
    }
    if (c == ';') {
      if (brace_depth == 0U && paren_depth == 0U) in_concise_arrow = false;
      prev_was_incdec = false;
      prev_sig = ';';
      i++;
      continue;
    }
    if (c == '=' && i + 1U < jl && js[i + 1U] == '>') {
      if (brace_depth == 0U) {
        size_t p = bnd_cjs_skip_trivia(js, jl, i + 2U);
        if (p < jl && js[p] != '{') in_concise_arrow = true;
      }
      prev_was_incdec = false;
      prev_sig = '>';
      i += 2U;
      continue;
    }
    if (c == '?' || (c == '&' && i + 1U < jl && js[i + 1U] == '&') || (c == '|' && i + 1U < jl && js[i + 1U] == '|')) {
      if (brace_depth == 0U) cond_seen = true;
    }
    prev_was_incdec = false;
    prev_sig = c;
    i++;
  }
  return true;
}

static void emit_esm_ns_object(tmt_min_buf_t *buf, const bnd_graph_t *g, uint32_t mid, const uint8_t *lazy_mods,
                               bool is_cjs_output, bool splitting, const int32_t *mod_to_chunk,
                               const bnd_chunk_plan_t *cplans, int32_t cur_chunk) {
  const bnd_mod_t *em = &g->mods[mid];
  if (em->is_cjs) {
    /* Determine if this CJS module has only top-level unconditional `exports.<id>` assignments.
     * Static-only CJS namespaces can be frozen (`configurable: false`, `Object.preventExtensions`)
     * from link time so pre-eval cycle reflection matches Node exactly. */
    bool static_only_cjs = bnd_is_static_only_cjs(em->js, em->js_len);
    char part1[1536];
    uint32_t rid = em->runtime_name_id;
    int l1 = snprintf(part1, sizeof(part1),
      "(() => { var _r, _t, _m = () => { if (_r) return _r; if (typeof __require_m%u !== \"function\" || !__require_m%u(3)) return 0; "
      "var m = __require_m%u(2), g = Object.create(null); for (var k of Object.keys(m)) g[k] = ((k) => () => m[k])(k); _r = __esmNS(g); "
      "if (_t && Object.isExtensible(_t)) { for (var k of Reflect.ownKeys(_t)) if (k !== Symbol.toStringTag && !(k in _r)) delete _t[k]; "
      "for (var k of Reflect.ownKeys(_r)) if (k !== Symbol.toStringTag) Object.defineProperty(_t, k, { __proto__: null, value: void 0, writable: true, enumerable: true, configurable: false }); Object.preventExtensions(_t); } "
      "return _r; }; if (_m()) return _r; "
      "_t = Object.create(null); Object.defineProperty(_t, Symbol.toStringTag, { __proto__: null, value: \"Module\" }); "
      "for (var _k of [\"default\"",
      rid, rid, rid);
    if (l1 <= 0 || (size_t)l1 >= sizeof(part1)) { buf->oom = true; return; }
    bnd_rt_n(buf, &g->hn, part1, (size_t)l1);
    bnd_cjs_names_t cnames;
    memset(&cnames, 0, sizeof(cnames));
    bnd_scan_cjs_export_names(em, &cnames);
    if (cnames.oom) {
      bnd_cjs_names_free(&cnames);
      buf->oom = true;
      return;
    }
    for (uint32_t ci = 0; ci < cnames.count; ci++) {
      const char *nm = cnames.names[ci];
      if (!nm || !nm[0] || strcmp(nm, "default") == 0) continue;
      tmt_min_buf_push(buf, ',');
      bnd_json_append_escaped(buf, (const uint8_t *)nm, strlen(nm));
    }
    bnd_cjs_names_free(&cnames);
    if (static_only_cjs) {
      static const char part2_frozen[] =
        "].sort()) Object.defineProperty(_t, _k, { __proto__: null, value: void 0, writable: true, enumerable: true, configurable: false }); "
        "Object.preventExtensions(_t); "
        "return new Proxy(_t, { __proto__: null, "
        "get(o, p, r) { var x = _m(); if (!x) return p === Symbol.toStringTag ? \"Module\" : void 0; return !Reflect.getOwnPropertyDescriptor(o, p) ? void 0 : Reflect.get(x, p, x); }, "
        "getOwnPropertyDescriptor(o, p) { var x = _m(); if (!x) return Reflect.getOwnPropertyDescriptor(o, p); var od = Reflect.getOwnPropertyDescriptor(o, p); if (!od) return void 0; var d = Reflect.getOwnPropertyDescriptor(x, p); return d || od; }, "
        "has(o, p) { _m(); return p in o; }, "
        "ownKeys(o) { _m(); return Reflect.ownKeys(o); }, "
        "isExtensible() { return false; }, "
        "set() { return false; }, "
        "defineProperty(o, p, d) { var x = _m(); if (x) return Reflect.defineProperty(x, p, d); var h = Object.prototype.hasOwnProperty; if (p === Symbol.toStringTag) return !h.call(d, \"get\") && !h.call(d, \"set\") && d.configurable !== true && d.enumerable !== true && d.writable !== true && (!h.call(d, \"value\") || d.value === \"Module\"); if (!(p in o)) return false; return !h.call(d, \"get\") && !h.call(d, \"set\") && d.configurable !== true && d.enumerable !== false && d.writable !== false && (!h.call(d, \"value\") || Object.is(d.value, void 0)); }, "
        "deleteProperty(o, p) { var x = _m(); return x ? Reflect.deleteProperty(x, p) : !(p in o); }, "
        "setPrototypeOf(_, v) { return v === null; } }); })()";
      bnd_rt_n(buf, &g->hn, part2_frozen, sizeof(part2_frozen) - 1U);
    } else {
      static const char part2_dyn[] =
        "]) Object.defineProperty(_t, _k, { __proto__: null, value: void 0, writable: true, enumerable: true, configurable: true }); "
        "return new Proxy(_t, { __proto__: null, "
        "get(o, p, r) { var x = _m(); if (!x) return p === Symbol.toStringTag ? \"Module\" : void 0; return (!Object.isExtensible(o) && !Reflect.getOwnPropertyDescriptor(o, p)) ? void 0 : Reflect.get(x, p, x); }, "
        "getOwnPropertyDescriptor(o, p) { var x = _m(); if (!x) return Reflect.getOwnPropertyDescriptor(o, p); var d = Reflect.getOwnPropertyDescriptor(x, p); if (!Object.isExtensible(o)) { var od = Reflect.getOwnPropertyDescriptor(o, p); if (!od) return void 0; if (!d) return od; return od.configurable ? { __proto__: null, value: d.value, writable: d.writable, enumerable: d.enumerable, configurable: true } : d; } return d; }, "
        "has(o, p) { var x = _m(); if (!x) return p in o; return !Object.isExtensible(o) ? (p in o) : (p in x); }, "
        "ownKeys(o) { var x = _m(); if (!x) return Reflect.ownKeys(o); return Object.isExtensible(o) ? Reflect.ownKeys(x) : Reflect.ownKeys(o); }, "
        "isExtensible(o) { _m(); return Reflect.isExtensible(o); }, "
        "set() { return false; }, "
        "defineProperty(o, p, d) { var x = _m(); if (x) return Reflect.defineProperty(x, p, d); var h = Object.prototype.hasOwnProperty; if (p === Symbol.toStringTag) return !h.call(d, \"get\") && !h.call(d, \"set\") && d.configurable !== true && d.enumerable !== true && d.writable !== true && (!h.call(d, \"value\") || d.value === \"Module\"); if (!(p in o)) return false; return !h.call(d, \"get\") && !h.call(d, \"set\") && d.configurable !== true && d.enumerable !== false && d.writable !== false && (!h.call(d, \"value\") || Object.is(d.value, void 0)); }, "
        "deleteProperty(o, p) { var x = _m(); return x ? Reflect.deleteProperty(x, p) : !(p in o); }, "
        "setPrototypeOf(_, v) { return v === null; } }); })()";
      bnd_rt_n(buf, &g->hn, part2_dyn, sizeof(part2_dyn) - 1U);
    }
    return;
  }
  bnd_rt(buf, &g->hn, "__esmNS(");
  emit_esm_ns_getters(buf, g, mid, lazy_mods, is_cjs_output, splitting, mod_to_chunk, cplans, cur_chunk);
  tmt_min_buf_push(buf, ')');
}

static bool bnd_is_simple_ident(const char *s);
static void emit_external_reexport_attrs(tmt_min_buf_t *buf, const bnd_mod_t *em, const bnd_req_t *erq);

/* Collect the namespaces of every external module that module `mid` re-exports with `export *`, directly or
 * through internal `export *` chains (first occurrence of each specifier, BFS order). `list` receives the
 * comma-separated namespace expressions. ESM output binds `__ext_nsx_m<mid>_<k>` with import declarations written
 * to `decls`, which the caller appends after every other import of the chunk so the evaluation order of the
 * external modules stays the one the module bodies define. CommonJS output lists `require()` calls, evaluated
 * when the namespace object is first requested. Returns the number of namespaces. */
typedef struct {
  uint8_t kind; /* 0 = module body, 1 = external BND_REQ_IMPORT, 2 = external BND_REQ_REEXPORT, 4 = internal CJS req bindings */
  uint32_t mid;
  uint32_t idx; /* chunk mod index for kind==0, req_idx for kind==1/2/4 */
} cjs_action_t;

static void collect_cjs_actions_iter(const bnd_graph_t *g, uint32_t start_mid,
                                     const int32_t *mod_chunk_idx, const uint8_t *lazy_mods, bool emit_ext_acts,
                                     uint8_t *vis, cjs_action_t **acts, uint32_t *cnt, uint32_t *cap, bool *oom) {
  if (*oom || start_mid >= g->mod_count || vis[start_mid] || mod_chunk_idx[start_mid] < 0 || (lazy_mods && lazy_mods[start_mid])) return;
  typedef struct { uint32_t mid; uint32_t r; } dfs_fr_t;
  uint32_t scap = 64U, ssp = 0U;
  dfs_fr_t *stk = (dfs_fr_t *)malloc((size_t)scap * sizeof(dfs_fr_t));
  if (!stk) { *oom = true; return; }
  vis[start_mid] = 1U;
  stk[ssp++] = (dfs_fr_t){ start_mid, 0U };
  while (ssp > 0U && !*oom) {
    dfs_fr_t *top = &stk[ssp - 1U];
    uint32_t mid = top->mid;
    const bnd_mod_t *m = &g->mods[mid];
    if (top->r >= m->req_count) {
      ssp--;
      if (mod_chunk_idx[mid] >= 0 && !(lazy_mods && lazy_mods[mid])) {
        if (*cnt >= *cap) {
          uint32_t nc = *cap ? *cap * 2U : 32U;
          cjs_action_t *na = (cjs_action_t *)realloc(*acts, (size_t)nc * sizeof(cjs_action_t));
          if (!na) { *oom = true; break; }
          *acts = na;
          *cap = nc;
        }
        (*acts)[(*cnt)++] = (cjs_action_t){ 0U, mid, (uint32_t)mod_chunk_idx[mid] };
      }
      continue;
    }
    uint32_t r = top->r++;
    const bnd_req_t *rq = &m->reqs[r];
    if (rq->kind == BND_REQ_DYNAMIC_IMPORT) continue;
    /* The calls of a CommonJS module run inside it. What its `require` calls reach, through any number of CommonJS
     * modules, is placed before it: an ES module or a JSON file there has to be evaluated by the time of the call. */
    if (m->is_cjs && (rq->kind != BND_REQ_REQUIRE || rq->is_external)) continue;
    if (!rq->is_external) {
      if (rq->target_mod < 0) continue;
      uint32_t tm = (uint32_t)rq->target_mod;
      bool descend = !vis[tm] && (g->mods[tm].is_cjs || !(lazy_mods && lazy_mods[tm]));
      if (g->mods[tm].is_cjs) {
        if (!g->mods[tm].any_live || (!m->any_live && rq->kind != BND_REQ_REEXPORT)) continue;
        /* The edge is read again when `tm` is placed, to bind what the importer takes from it. */
        if (descend) top->r--;
        else if (rq->kind == BND_REQ_IMPORT || rq->kind == BND_REQ_REEXPORT) {
          bool already_bound = false;
          if (rq->kind == BND_REQ_IMPORT) {
            for (uint32_t pr = 0; pr < r; pr++) {
              if (m->reqs[pr].kind == BND_REQ_IMPORT && !m->reqs[pr].is_external && m->reqs[pr].target_mod == (int32_t)tm) {
                already_bound = true;
                break;
              }
            }
          }
          if (!already_bound) {
            if (*cnt >= *cap) {
              uint32_t nc = *cap ? *cap * 2U : 32U;
              cjs_action_t *na = (cjs_action_t *)realloc(*acts, (size_t)nc * sizeof(cjs_action_t));
              if (!na) { *oom = true; break; }
              *acts = na;
              *cap = nc;
            }
            (*acts)[(*cnt)++] = (cjs_action_t){ 4U, mid, r };
            /* Also bind any subsequent static imports of the same already-evaluated CJS module in `m`
             * so circular dependencies reached between two imports of `./x.cjs` see all bindings initialized. */
            if (rq->kind == BND_REQ_IMPORT) {
              for (uint32_t nr = r + 1U; nr < m->req_count && !*oom; nr++) {
                if (m->reqs[nr].kind == BND_REQ_IMPORT && !m->reqs[nr].is_external && m->reqs[nr].target_mod == (int32_t)tm) {
                  if (*cnt >= *cap) {
                    uint32_t nc = *cap ? *cap * 2U : 32U;
                    cjs_action_t *na = (cjs_action_t *)realloc(*acts, (size_t)nc * sizeof(cjs_action_t));
                    if (!na) { *oom = true; break; }
                    *acts = na;
                    *cap = nc;
                  }
                  (*acts)[(*cnt)++] = (cjs_action_t){ 4U, mid, nr };
                }
              }
            }
          }
        }
      }
      if (descend) {
        if (ssp >= scap) {
          uint32_t nsc = scap * 2U;
          dfs_fr_t *ns = (dfs_fr_t *)realloc(stk, (size_t)nsc * sizeof(dfs_fr_t));
          if (!ns) { *oom = true; break; }
          stk = ns;
          scap = nsc;
        }
        vis[tm] = 1U;
        stk[ssp++] = (dfs_fr_t){ tm, 0U };
      }
      continue;
    }
    if (!emit_ext_acts) continue;
    if ((rq->kind != BND_REQ_IMPORT && rq->kind != BND_REQ_REEXPORT) || !rq->specifier) continue;
    bool live = false;
    for (uint32_t s = 0; s < m->stmt_count; s++) {
      if (m->stmts[s].is_external_import && m->stmts[s].start == rq->start &&
          ((rq->kind == BND_REQ_IMPORT && m->stmts[s].kind == BND_STMT_IMPORT) ||
           (rq->kind == BND_REQ_REEXPORT && m->stmts[s].kind == BND_STMT_REEXPORT))) {
        live = m->stmts[s].is_live;
        break;
      }
    }
    if (!live) continue;
    if (*cnt >= *cap) {
      uint32_t nc = *cap ? *cap * 2U : 32U;
      cjs_action_t *na = (cjs_action_t *)realloc(*acts, (size_t)nc * sizeof(cjs_action_t));
      if (!na) { *oom = true; break; }
      *acts = na;
      *cap = nc;
    }
    (*acts)[(*cnt)++] = (cjs_action_t){ rq->kind == BND_REQ_IMPORT ? 1U : 2U, mid, r };
  }
  free(stk);
}

static bool cjs_ext_imp_binding_used(const bnd_mod_t *m, uint32_t mid, uint32_t r, uint32_t ii,
                                     const bnd_mod_t *entry_mod) {
  (void)r;
  const bnd_import_binding_t *ib = &m->imports[ii];
  for (uint32_t rfi = 0; rfi < m->ref_count; rfi++) {
    if ((m->refs[rfi].flags & BND_REF_IS_IMPORT) && m->refs[rfi].target_idx == ii &&
        m->stmts[m->refs[rfi].stmt_idx].is_live) {
      return true;
    }
  }
  for (uint32_t e = 0; e < m->export_count; e++) {
    if (ib->is_namespace && m->exports[e].is_ns_reexport && m->exports[e].reexport_req == (int32_t)r &&
        m->exports[e].decl_idx >= 0 && m->decls[m->exports[e].decl_idx].stmt_idx < m->stmt_count &&
        m->stmts[m->decls[m->exports[e].decl_idx].stmt_idx].is_live) {
      return true;
    }
  }
  if (entry_mod) {
    if (m == entry_mod) {
      for (uint32_t e = 0; e < m->export_count; e++) {
        if (m->exports[e].local_name && strcmp(m->exports[e].local_name, ib->local_name) == 0) return true;
      }
    } else {
      for (uint32_t k = 0; k < entry_mod->resolved_export_count; k++) {
        const bnd_ns_export_t *re = &entry_mod->resolved_exports[k];
        if (re->decl_idx >= 0 || re->mod_id != (int32_t)mid) continue;
        for (uint32_t e = 0; e < m->export_count; e++) {
          if (m->exports[e].local_name && strcmp(m->exports[e].local_name, ib->local_name) == 0 &&
              m->exports[e].exported_name && re->ename && strcmp(m->exports[e].exported_name, re->ename) == 0) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

static bool cjs_ext_import_needs_snap(const bnd_mod_t *m, uint32_t mid, uint32_t r, const bnd_mod_t *entry_mod) {
  for (uint32_t ii = 0; ii < m->import_count; ii++) {
    const bnd_import_binding_t *ib = &m->imports[ii];
    if (ib->req_idx != r || !ib->local_name || ib->is_namespace) continue;
    if (cjs_ext_imp_binding_used(m, mid, r, ii, entry_mod)) return true;
  }
  for (uint32_t e = 0; e < m->export_count; e++) {
    const bnd_export_t *ex = &m->exports[e];
    if (ex->reexport_req == (int32_t)r && ex->decl_idx >= 0 && !ex->is_ns_reexport &&
        m->decls[ex->decl_idx].ext_reexport_idx_plus1 != 0U &&
        m->decls[ex->decl_idx].canonical_name != NULL && ex->reexport_imported != NULL) {
      return true;
    }
  }
  return false;
}

static bool cjs_ext_reexport_needs_snap(const bnd_mod_t *em, uint32_t req_idx) {
  const bnd_req_t *erq = &em->reqs[req_idx];
  if (!erq->specifier || erq->ns_alias) return false;
  for (uint32_t e = 0; e < em->export_count; e++) {
    const bnd_export_t *ex = &em->exports[e];
    if (ex->reexport_req != (int32_t)req_idx || ex->decl_idx < 0) continue;
    if (em->decls[ex->decl_idx].canonical_name && ex->reexport_imported) return true;
  }
  return false;
}

static bool bnd_cjs_req_has_prior_cycle(const bnd_graph_t *g, const bnd_mod_t *m, uint32_t mid, uint32_t r);

static void emit_cjs_ext_import_stmt(tmt_min_buf_t *buf, const bnd_graph_t *g, bnd_mod_t *m, uint32_t mid, uint32_t r,
                                     const char *req_fn, const char *ext_snap_fn, const bnd_mod_t *entry_mod) {
  const bnd_req_t *rq = &m->reqs[r];
  if (!rq->specifier) return;
  bool any_bind = false;
  for (uint32_t ii = 0; ii < m->import_count; ii++) {
    const bnd_import_binding_t *ib = &m->imports[ii];
    if (ib->req_idx != r || !ib->local_name) continue;
    if (cjs_ext_imp_binding_used(m, mid, r, ii, entry_mod)) {
      any_bind = true;
      break;
    }
  }
  bool any_reexp_holder = false;
  for (uint32_t e = 0; e < m->export_count; e++) {
    const bnd_export_t *ex = &m->exports[e];
    if (ex->reexport_req == (int32_t)r && ex->decl_idx >= 0 &&
        m->decls[ex->decl_idx].ext_reexport_idx_plus1 != 0U &&
        m->decls[ex->decl_idx].canonical_name != NULL) {
      any_reexp_holder = true;
      break;
    }
  }
  if (!any_bind && !any_reexp_holder) {
    buf_cstr(buf, req_fn);
    buf_cstr(buf, "(");
    bnd_json_append_escaped(buf, (const uint8_t *)rq->specifier, strlen(rq->specifier));
    buf_cstr(buf, ");\n");
    return;
  }
  char hbuf[64];
  const char *hnm = rq->ext_reexp_holder;
  if (!hnm) {
    snprintf(hbuf, sizeof(hbuf), "__ext_imp_m%u_%u", mid, r);
    hnm = hbuf;
  }
  bool any_non_ns_imp = cjs_ext_import_needs_snap(m, mid, r, entry_mod);
  bool any_ns_imp = false;
  for (uint32_t ii = 0; ii < m->import_count; ii++) {
    const bnd_import_binding_t *ib = &m->imports[ii];
    if (ib->req_idx != r || !ib->local_name || !ib->is_namespace) continue;
    if (cjs_ext_imp_binding_used(m, mid, r, ii, entry_mod)) { any_ns_imp = true; break; }
  }
  bool has_prior_cycle = g ? bnd_cjs_req_has_prior_cycle(g, m, mid, r) : false;
  bool use_lazy_ext_ns = (any_ns_imp && has_prior_cycle);
  bool pre_ext_cjs = (!rq->ext_is_esm && rq->ext_reexp_holder && (any_non_ns_imp || use_lazy_ext_ns));
  if (any_non_ns_imp && !any_ns_imp) {
    m->uses_ext_snap = true;
    if (!pre_ext_cjs) buf_cstr(buf, "let ");
    buf_cstr(buf, hnm);
    buf_cstr(buf, " = ");
    buf_cstr(buf, ext_snap_fn ? ext_snap_fn : "__extSnap");
    buf_cstr(buf, "(");
    buf_cstr(buf, req_fn);
    buf_cstr(buf, "(");
    bnd_json_append_escaped(buf, (const uint8_t *)rq->specifier, strlen(rq->specifier));
    buf_cstr(buf, "), [");
  } else {
    if (!pre_ext_cjs) buf_cstr(buf, "let ");
    buf_cstr(buf, hnm);
    buf_cstr(buf, " = ");
    buf_cstr(buf, req_fn);
    buf_cstr(buf, "(");
    bnd_json_append_escaped(buf, (const uint8_t *)rq->specifier, strlen(rq->specifier));
    buf_cstr(buf, ")");
  }
  for (uint32_t ii = 0; any_ns_imp && ii < m->import_count; ii++) {
    const bnd_import_binding_t *ib = &m->imports[ii];
    if (ib->req_idx != r || !ib->local_name || !ib->is_namespace) continue;
    if (!cjs_ext_imp_binding_used(m, mid, r, ii, entry_mod)) continue;
    const char *bname = ib->cjs_imp_name ? ib->cjs_imp_name : ib->local_name;
    if (pre_ext_cjs && use_lazy_ext_ns) {
      /* Materialize pre-declared lazy `__esmNS.l` wrapper immediately after `require()` so initial data
       * properties snapshot before subsequent mutations and before `__extSnap` overwrites `hnm`. */
      buf_cstr(buf, "; void ");
      buf_cstr(buf, bname);
      buf_cstr(buf, "[Symbol.toStringTag]");
      continue;
    }
    /* Wrap external namespace in shared frozen `__esmNS.x` Proxy so multiple imports share identity */
    const char *ns_key = rq->ext_ns_canon_spec ? rq->ext_ns_canon_spec : rq->specifier;
    buf_cstr(buf, "; const ");
    buf_cstr(buf, bname);
    bnd_rt(buf, m->hn, " = __esmNS.x(");
    buf_cstr(buf, hnm);
    buf_cstr(buf, ", ");
    bnd_json_append_escaped(buf, (const uint8_t *)ns_key, strlen(ns_key));
    buf_cstr(buf, ")");
  }
  if (any_non_ns_imp) {
    if (any_ns_imp) {
      m->uses_ext_snap = true;
      buf_cstr(buf, "; ");
      buf_cstr(buf, hnm);
      buf_cstr(buf, " = ");
      buf_cstr(buf, ext_snap_fn ? ext_snap_fn : "__extSnap");
      buf_cstr(buf, "(");
      buf_cstr(buf, hnm);
      buf_cstr(buf, ", [");
    }
    bool first_prop = true;
    for (uint32_t ii = 0; ii < m->import_count; ii++) {
      const bnd_import_binding_t *ib = &m->imports[ii];
      if (ib->req_idx != r || !ib->local_name || ib->is_namespace) continue;
      if (!cjs_ext_imp_binding_used(m, mid, r, ii, entry_mod)) continue;
      const char *ip = ib->is_default ? "default" : (ib->imported_name ? ib->imported_name : "default");
      if (strcmp(ip, "default") == 0) continue;
      bool dup_prop = false;
      for (uint32_t pi = 0; pi < ii; pi++) {
        const bnd_import_binding_t *pib = &m->imports[pi];
        if (pib->req_idx != r || !pib->local_name || pib->is_namespace) continue;
        if (!cjs_ext_imp_binding_used(m, mid, r, pi, entry_mod)) continue;
        const char *pip = pib->is_default ? "default" : (pib->imported_name ? pib->imported_name : "default");
        if (strcmp(pip, ip) == 0) { dup_prop = true; break; }
      }
      if (dup_prop) continue;
      if (!first_prop) buf_cstr(buf, ", ");
      bnd_json_append_escaped(buf, (const uint8_t *)ip, strlen(ip));
      first_prop = false;
    }
    for (uint32_t e = 0; e < m->export_count; e++) {
      const bnd_export_t *ex = &m->exports[e];
      if (ex->reexport_req != (int32_t)r || ex->decl_idx < 0 || ex->is_ns_reexport ||
          m->decls[ex->decl_idx].ext_reexport_idx_plus1 == 0U ||
          m->decls[ex->decl_idx].canonical_name == NULL || !ex->reexport_imported) continue;
      const char *ip = ex->reexport_imported;
      if (strcmp(ip, "default") == 0) continue;
      bool dup_prop = false;
      for (uint32_t ii = 0; ii < m->import_count; ii++) {
        const bnd_import_binding_t *pib = &m->imports[ii];
        if (pib->req_idx != r || !pib->local_name || pib->is_namespace) continue;
        if (!cjs_ext_imp_binding_used(m, mid, r, ii, entry_mod)) continue;
        const char *pip = pib->is_default ? "default" : (pib->imported_name ? pib->imported_name : "default");
        if (strcmp(pip, ip) == 0) { dup_prop = true; break; }
      }
      for (uint32_t pe = 0; !dup_prop && pe < e; pe++) {
        const bnd_export_t *pex = &m->exports[pe];
        if (pex->reexport_req != (int32_t)r || pex->decl_idx < 0 || pex->is_ns_reexport ||
            m->decls[pex->decl_idx].ext_reexport_idx_plus1 == 0U ||
            m->decls[pex->decl_idx].canonical_name == NULL || !pex->reexport_imported) continue;
        if (strcmp(pex->reexport_imported, ip) == 0) dup_prop = true;
      }
      if (dup_prop) continue;
      if (!first_prop) buf_cstr(buf, ", ");
      bnd_json_append_escaped(buf, (const uint8_t *)ip, strlen(ip));
      first_prop = false;
    }
    /* Also snapshot named imports/re-exports of the same external module from sibling requests/modules
     * so an early `import { bump } from "pkg"` snapshots `v` before side effects, without touching unimported getters. */
    if (g && rq->specifier) {
      const char *my_key = rq->ext_ns_canon_spec ? rq->ext_ns_canon_spec : rq->specifier;
      const char **emitted_extra = NULL;
      uint32_t emitted_extra_cnt = 0U, emitted_extra_cap = 0U;
      for (uint32_t om = 0; om < g->mod_count; om++) {
        const bnd_mod_t *omm = &g->mods[om];
        if (!omm->any_live) continue;
        for (uint32_t or2 = 0; or2 < omm->req_count; or2++) {
          if (om == mid && or2 == r) continue;
          const bnd_req_t *orq = &omm->reqs[or2];
          if (!orq->is_external || !orq->specifier) continue;
          const char *okey = orq->ext_ns_canon_spec ? orq->ext_ns_canon_spec : orq->specifier;
          if (strcmp(okey, my_key) != 0) continue;
          for (uint32_t ii = 0; ii < omm->import_count; ii++) {
            const bnd_import_binding_t *ib = &omm->imports[ii];
            if (ib->req_idx != or2 || !ib->local_name || ib->is_namespace || ib->is_default || !ib->imported_name) continue;
            if (!cjs_ext_imp_binding_used(omm, om, or2, ii, entry_mod)) continue;
            const char *ip = ib->imported_name;
            if (strcmp(ip, "default") == 0) continue;
            bool dup = false;
            for (uint32_t pi = 0; !dup && pi < m->import_count; pi++) {
              const bnd_import_binding_t *pib = &m->imports[pi];
              if (pib->req_idx != r || !pib->local_name || pib->is_namespace || pib->is_default || !pib->imported_name) continue;
              if (strcmp(pib->imported_name, ip) == 0) dup = true;
            }
            for (uint32_t pe = 0; !dup && pe < m->export_count; pe++) {
              const bnd_export_t *pex = &m->exports[pe];
              if (pex->reexport_req == (int32_t)r && pex->reexport_imported && strcmp(pex->reexport_imported, ip) == 0) dup = true;
            }
            for (uint32_t ei = 0; !dup && ei < emitted_extra_cnt; ei++) {
              if (strcmp(emitted_extra[ei], ip) == 0) dup = true;
            }
            if (dup) continue;
            if (emitted_extra_cnt == emitted_extra_cap) {
              uint32_t ncap = emitted_extra_cap ? emitted_extra_cap * 2U : 16U;
              const char **ne = (const char **)realloc(emitted_extra, (size_t)ncap * sizeof(const char *));
              if (ne) { emitted_extra = ne; emitted_extra_cap = ncap; }
            }
            if (emitted_extra_cnt < emitted_extra_cap) emitted_extra[emitted_extra_cnt++] = ip;
            if (!first_prop) buf_cstr(buf, ", ");
            bnd_json_append_escaped(buf, (const uint8_t *)ip, strlen(ip));
            first_prop = false;
          }
          for (uint32_t oe = 0; oe < omm->export_count; oe++) {
            const bnd_export_t *ex = &omm->exports[oe];
            if (ex->reexport_req != (int32_t)or2 || ex->decl_idx < 0 || ex->is_ns_reexport || !ex->reexport_imported) continue;
            const char *ip = ex->reexport_imported;
            if (strcmp(ip, "default") == 0) continue;
            bool dup = false;
            for (uint32_t pi = 0; !dup && pi < m->import_count; pi++) {
              const bnd_import_binding_t *pib = &m->imports[pi];
              if (pib->req_idx != r || !pib->local_name || pib->is_namespace || pib->is_default || !pib->imported_name) continue;
              if (strcmp(pib->imported_name, ip) == 0) dup = true;
            }
            for (uint32_t pe = 0; !dup && pe < m->export_count; pe++) {
              const bnd_export_t *pex = &m->exports[pe];
              if (pex->reexport_req == (int32_t)r && pex->reexport_imported && strcmp(pex->reexport_imported, ip) == 0) dup = true;
            }
            for (uint32_t ei = 0; !dup && ei < emitted_extra_cnt; ei++) {
              if (strcmp(emitted_extra[ei], ip) == 0) dup = true;
            }
            if (dup) continue;
            if (emitted_extra_cnt == emitted_extra_cap) {
              uint32_t ncap = emitted_extra_cap ? emitted_extra_cap * 2U : 16U;
              const char **ne = (const char **)realloc(emitted_extra, (size_t)ncap * sizeof(const char *));
              if (ne) { emitted_extra = ne; emitted_extra_cap = ncap; }
            }
            if (emitted_extra_cnt < emitted_extra_cap) emitted_extra[emitted_extra_cnt++] = ip;
            if (!first_prop) buf_cstr(buf, ", ");
            bnd_json_append_escaped(buf, (const uint8_t *)ip, strlen(ip));
            first_prop = false;
          }
        }
      }
      free(emitted_extra);
    }
    buf_cstr(buf, "])");
  }
  buf_cstr(buf, ";\n");
}

/* O(V + E) reverse BFS precomputation of `has_int_cjs_star` and `has_ext_star`, plus O(total_exports)
 * indexing of `ext_reexport_idx_plus1` for O(1) `bnd_same_ext_reexport` comparisons. */
static void emit_runtime_cond_flag_check(tmt_min_buf_t *buf, const char *atom, size_t alen) {
  buf_cstr(buf, "((() => { if (typeof process!==\"object\"||!process) return false; var _a = Array.isArray(process.execArgv) ? process.execArgv.slice() : []; var _no = process.env && typeof process.env.NODE_OPTIONS === \"string\" ? process.env.NODE_OPTIONS.match(/(?:[^\\s\"']+|\"[^\"]*\"|'[^']*')+/g) : null; if (_no) for (var _j = 0; _j < _no.length; _j++) _a.push(_no[_j].replace(/[\"']/g, \"\")); var _c = ");
  bnd_json_append_escaped(buf, (const uint8_t *)atom, alen);
  buf_cstr(buf, "; for (var _i = 0; _i < _a.length; _i++) { var _x = _a[_i]; if (_x === \"--conditions=\" + _c || _x === \"-C=\" + _c || ((_x === \"--conditions\" || _x === \"-C\") && _a[_i + 1] === _c)) return true; } return false; })())");
}

static void emit_runtime_cond_atom(tmt_min_buf_t *buf, const char *atom, size_t alen) {
  if (alen == 4U && memcmp(atom, "node", 4U) == 0) {
    buf_cstr(buf, "(typeof process===\"object\"&&!!(process&&process.versions&&process.versions.node))");
  } else if (alen == 11U && memcmp(atom, "node-addons", 11U) == 0) {
    buf_cstr(buf, "((typeof process===\"object\"&&!!(process&&process.versions&&process.versions.node)&&!(Array.isArray(process.execArgv)&&process.execArgv.includes(\"--no-addons\"))&&!(process.env&&typeof process.env.NODE_OPTIONS===\"string\"&&/(?:^|\\s)[\"']?--no-addons[\"']?(?:\\s|$)/.test(process.env.NODE_OPTIONS)))||");
    emit_runtime_cond_flag_check(buf, atom, alen);
    buf_cstr(buf, ")");
  } else if (alen == 11U && memcmp(atom, "module-sync", 11U) == 0) {
    buf_cstr(buf, "((typeof process===\"object\"&&!!(process&&process.versions&&process.versions.node)&&(() => { var _v = String(process.versions.node).split(\".\").map(Number); return (_v[0] > 22 || (_v[0] === 22 && _v[1] >= 12) || (_v[0] === 20 && _v[1] >= 19)); })()&&!(Array.isArray(process.execArgv)&&process.execArgv.includes(\"--no-experimental-require-module\"))&&!(process.env&&typeof process.env.NODE_OPTIONS===\"string\"&&/(?:^|\\s)[\"']?--no-experimental-require-module[\"']?(?:\\s|$)/.test(process.env.NODE_OPTIONS)))||");
    emit_runtime_cond_flag_check(buf, atom, alen);
    buf_cstr(buf, ")");
  } else if (alen == 7U && memcmp(atom, "browser", 7U) == 0) {
    buf_cstr(buf, "((typeof process===\"object\"&&!!(process&&process.versions&&process.versions.node))?");
    emit_runtime_cond_flag_check(buf, atom, alen);
    buf_cstr(buf, ":(typeof window!==\"undefined\"&&typeof document!==\"undefined\"))");
  } else {
    emit_runtime_cond_flag_check(buf, atom, alen);
  }
}

static void emit_cond_same_key_entry(tmt_min_buf_t *same_keys, const ext_exp_cache_t *ext_cache,
                                     const char *kn, const int32_t *hit_oms, const char *const *hit_ons,
                                     const uint32_t *hit_xidxs, uint32_t fcnt) {
  const char *atoms[8];
  size_t atom_lens[8];
  uint32_t natoms = 0U;
  bool any_pkg = false;
  for (uint32_t hi = 0; hi < fcnt; hi++) {
    if (hit_oms[hi] > -2) continue;
    any_pkg = true;
    uint32_t oid = (uint32_t)(-(hit_oms[hi] + 2));
    if (oid >= ext_cache->pkg_origin_cnt) return;
    const ext_pkg_origin_t *po = &ext_cache->pkg_origins[oid];
    for (uint32_t b = 0; b < po->bcnt; b++) {
      const char *p = po->conds[b] ? po->conds[b] : "";
      while (*p) {
        const char *colon = strchr(p, ':');
        if (!colon) break;
        size_t clen = (size_t)strtoul(p, NULL, 10);
        const char *cstr = colon + 1;
        if (strlen(cstr) < clen || cstr[clen] != ';') break;
        if (!(clen == 7U && memcmp(cstr, "default", 7U) == 0) &&
            !(clen == 6U && memcmp(cstr, "import", 6U) == 0) &&
            !(clen == 7U && memcmp(cstr, "require", 7U) == 0)) {
          bool dup = false;
          for (uint32_t a = 0; a < natoms; a++) {
            if (atom_lens[a] == clen && memcmp(atoms[a], cstr, clen) == 0) { dup = true; break; }
          }
          if (!dup) {
            if (natoms >= 8U) return;
            atoms[natoms] = cstr;
            atom_lens[natoms] = clen;
            natoms++;
          }
        }
        p = cstr + clen + 1;
      }
    }
  }
  if (!any_pkg) return;
  uint32_t total = 1U << natoms;
  uint8_t match_tbl[256];
  uint32_t match_cnt = 0U;
  for (uint32_t env = 0; env < total; env++) {
    int32_t ref_m = -1;
    const char *ref_n = NULL;
    bool ok = true;
    for (uint32_t hi = 0; hi < fcnt; hi++) {
      int32_t m_cur = -1;
      const char *n_cur = NULL;
      if (hit_oms[hi] >= 0) {
        m_cur = hit_oms[hi];
        n_cur = hit_ons[hi] ? hit_ons[hi] : "";
      } else {
        uint32_t oid = (uint32_t)(-(hit_oms[hi] + 2));
        const ext_pkg_origin_t *po = &ext_cache->pkg_origins[oid];
        for (uint32_t b = 0; b < po->bcnt; b++) {
          const char *p = po->conds[b] ? po->conds[b] : "";
          bool bmatch = true;
          while (*p) {
            const char *colon = strchr(p, ':');
            if (!colon) break;
            size_t clen = (size_t)strtoul(p, NULL, 10);
            const char *cstr = colon + 1;
            if (strlen(cstr) < clen || cstr[clen] != ';') break;
            if (clen == 6U && memcmp(cstr, "import", 6U) == 0) {
              if (ext_cache->is_cjs_output) { bmatch = false; break; }
            } else if (clen == 7U && memcmp(cstr, "require", 7U) == 0) {
              if (!ext_cache->is_cjs_output) { bmatch = false; break; }
            } else if (!(clen == 7U && memcmp(cstr, "default", 7U) == 0)) {
              bool bit = false;
              for (uint32_t a = 0; a < natoms; a++) {
                if (atom_lens[a] == clen && memcmp(atoms[a], cstr, clen) == 0) {
                  bit = (env & (1U << a)) != 0U;
                  break;
                }
              }
              if (!bit) { bmatch = false; break; }
            }
            p = cstr + clen + 1;
          }
          if (bmatch) {
            m_cur = po->mods[b];
            n_cur = po->names[b] ? po->names[b] : "";
            break;
          }
        }
      }
      if (m_cur < 0) { ok = false; break; }
      if (hi == 0U) { ref_m = m_cur; ref_n = n_cur; }
      else if (ref_m != m_cur || strcmp(ref_n ? ref_n : "", n_cur ? n_cur : "") != 0) { ok = false; break; }
    }
    match_tbl[env] = ok ? 1U : 0U;
    if (ok) match_cnt++;
  }
  if (match_cnt == 0U) return;
  if (same_keys->len > 0U) buf_cstr(same_keys, ", ");
  if (match_cnt == total) {
    buf_cstr(same_keys, "[");
    bnd_json_append_escaped(same_keys, (const uint8_t *)kn, strlen(kn));
    buf_cstr(same_keys, "]: [");
    for (uint32_t hi = 0; hi < fcnt; hi++) {
      char ibuf[24];
      int il = snprintf(ibuf, sizeof(ibuf), hi == 0U ? "%u" : ", %u", hit_xidxs[hi]);
      if (il > 0 && (size_t)il < sizeof(ibuf)) tmt_min_buf_append(same_keys, (const uint8_t *)ibuf, (size_t)il);
    }
    buf_cstr(same_keys, "]");
    return;
  }
  /* Emit `...((<runtime_cond>) ? { [kn]: [i0, i1, ...] } : {})` */
  bool negate = (total - match_cnt) < match_cnt;
  buf_cstr(same_keys, "...((");
  if (negate) buf_cstr(same_keys, "!(");
  bool first_term = true;
  for (uint32_t env = 0; env < total; env++) {
    bool want = negate ? (match_tbl[env] == 0U) : (match_tbl[env] != 0U);
    if (!want) continue;
    if (!first_term) buf_cstr(same_keys, "||");
    first_term = false;
    buf_cstr(same_keys, "(");
    for (uint32_t a = 0; a < natoms; a++) {
      if (a > 0U) buf_cstr(same_keys, "&&");
      if ((env & (1U << a)) == 0U) buf_cstr(same_keys, "!");
      emit_runtime_cond_atom(same_keys, atoms[a], atom_lens[a]);
    }
    buf_cstr(same_keys, ")");
  }
  if (negate) buf_cstr(same_keys, ")");
  buf_cstr(same_keys, ")?{[");
  bnd_json_append_escaped(same_keys, (const uint8_t *)kn, strlen(kn));
  buf_cstr(same_keys, "]:[");
  for (uint32_t hi = 0; hi < fcnt; hi++) {
    char ibuf[24];
    int il = snprintf(ibuf, sizeof(ibuf), hi == 0U ? "%u" : ", %u", hit_xidxs[hi]);
    if (il > 0 && (size_t)il < sizeof(ibuf)) tmt_min_buf_append(same_keys, (const uint8_t *)ibuf, (size_t)il);
  }
  buf_cstr(same_keys, "]}:{})");
}

static void emit_ext_star_same_keys(tmt_min_buf_t *same_keys, bnd_graph_t *g, uint32_t mid, ext_exp_cache_t *ext_cache) {
  uint8_t *evis = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
  uint32_t *eq = (uint32_t *)malloc((size_t)(g->mod_count ? g->mod_count : 1U) * sizeof(uint32_t));
  uint32_t ext_mcap = 32U, ext_mc = 0U;
  const char **ext_froms = (const char **)malloc((size_t)ext_mcap * sizeof(const char *));
  const char **ext_specs = (const char **)malloc((size_t)ext_mcap * sizeof(const char *));
  int32_t (*ext_bmods)[16] = (int32_t (*)[16])malloc((size_t)ext_mcap * sizeof(int32_t[16]));
  uint32_t *ext_bcnt = (uint32_t *)malloc((size_t)ext_mcap * sizeof(uint32_t));
  uint32_t *ext_xidx = (uint32_t *)malloc((size_t)ext_mcap * sizeof(uint32_t));
  bnd_u64_set_t ext_seen = { NULL, 0, 0 };
  uint32_t cur_xidx = 0U;
  bool all_ext_resolved = true;
  if (!evis || !eq || !ext_froms || !ext_specs || !ext_bmods || !ext_bcnt || !ext_xidx) {
    same_keys->oom = true;
    all_ext_resolved = false;
  } else {
    uint32_t eqh = 0, eqt = 0;
    evis[mid] = 1U; eq[eqt++] = mid;
    while (eqh < eqt && all_ext_resolved) {
      uint32_t umid = eq[eqh++];
      const bnd_mod_t *um = &g->mods[umid];
      for (uint32_t r = 0; r < um->req_count; r++) {
        const bnd_req_t *rq = &um->reqs[r];
        if (!rq->is_star_reexport || rq->ns_alias) continue;
        if (rq->is_external && rq->specifier) {
          uint64_t sh = bnd_fnv1a_cstr(rq->specifier);
          if (bnd_u64_set_has(&ext_seen, sh)) continue;
          if (!bnd_u64_set_add(&ext_seen, sh)) { same_keys->oom = true; all_ext_resolved = false; break; }
          uint32_t this_xidx = cur_xidx++;
          if (ext_mc >= ext_mcap) {
            uint32_t nc = ext_mcap * 2U;
            const char **nf = (const char **)realloc(ext_froms, (size_t)nc * sizeof(const char *));
            const char **ns = nf ? (const char **)realloc(ext_specs, (size_t)nc * sizeof(const char *)) : NULL;
            int32_t (*nb)[16] = ns ? (int32_t (*)[16])realloc(ext_bmods, (size_t)nc * sizeof(int32_t[16])) : NULL;
            uint32_t *nbc = nb ? (uint32_t *)realloc(ext_bcnt, (size_t)nc * sizeof(uint32_t)) : NULL;
            uint32_t *nxi = nbc ? (uint32_t *)realloc(ext_xidx, (size_t)nc * sizeof(uint32_t)) : NULL;
            if (nf) ext_froms = nf;
            if (ns) ext_specs = ns;
            if (nb) ext_bmods = nb;
            if (nbc) ext_bcnt = nbc;
            if (nxi) ext_xidx = nxi;
            if (!nf || !ns || !nb || !nbc || !nxi) { same_keys->oom = true; all_ext_resolved = false; break; }
            ext_mcap = nc;
          }
          uint32_t bc = ext_exp_load_branches(ext_cache, &g->resolver, um->path, rq->specifier,
                                              ext_cache->is_cjs_output, ext_bmods[ext_mc], NULL, NULL);
          if (bc == 0U) continue;
          ext_froms[ext_mc] = um->path;
          ext_specs[ext_mc] = rq->specifier;
          ext_bcnt[ext_mc] = bc;
          ext_xidx[ext_mc] = this_xidx;
          ext_mc++;
        } else if (rq->target_mod >= 0 && !evis[rq->target_mod] && !g->mods[rq->target_mod].is_cjs) {
          evis[rq->target_mod] = 1U;
          eq[eqt++] = (uint32_t)rq->target_mod;
        }
      }
    }
  }
  bnd_u64_set_free(&ext_seen);
  free(evis); free(eq);
  if (ext_cache->oom) same_keys->oom = true;
  if (all_ext_resolved && !ext_cache->oom && ext_mc >= 2U) {
    bnd_u64_set_t seen_once = { NULL, 0, 0 };
    bnd_u64_set_t dup_seen = { NULL, 0, 0 };
    const char **dup_names = NULL;
    uint32_t dcnt = 0, dcap = 0;
    for (uint32_t ei = 0; ei < ext_mc && !ext_cache->oom; ei++) {
      bnd_u64_set_t per_mod_seen = { NULL, 0, 0 };
      bnd_u64_set_t vis_mods = { NULL, 0, 0 };
      const char **mnames = NULL;
      uint32_t mcnt = 0, mcap = 0;
      for (uint32_t bi = 0; bi < ext_bcnt[ei] && !ext_cache->oom; bi++) {
        ext_exp_collect_names_rec(ext_cache, &g->resolver, ext_bmods[ei][bi], &vis_mods, &per_mod_seen, &mnames, &mcnt, &mcap, NULL, 0U);
      }
      bnd_u64_set_free(&vis_mods);
      for (uint32_t ki = 0; ki < mcnt && !ext_cache->oom; ki++) {
        const char *kn = mnames[ki];
        uint64_t kh = bnd_fnv1a_cstr(kn);
        if (bnd_u64_set_has(&seen_once, kh)) {
          if (!bnd_u64_set_has(&dup_seen, kh)) {
            if (!bnd_u64_set_add(&dup_seen, kh)) { ext_cache->oom = true; break; }
            if (dcnt >= dcap) {
              uint32_t ncap = dcap ? dcap * 2U : 16U;
              const char **na = (const char **)realloc(dup_names, (size_t)ncap * sizeof(const char *));
              if (!na) { ext_cache->oom = true; break; }
              dup_names = na;
              dcap = ncap;
            }
            dup_names[dcnt++] = kn;
          }
        } else if (!bnd_u64_set_add(&seen_once, kh)) {
          ext_cache->oom = true;
          break;
        }
      }
      free(mnames);
      bnd_u64_set_free(&per_mod_seen);
    }
    bnd_u64_set_free(&seen_once);
    bnd_u64_set_free(&dup_seen);
    uint32_t *hit_xidxs = (uint32_t *)malloc((size_t)ext_mc * sizeof(uint32_t));
    int32_t *hit_oms = (int32_t *)malloc((size_t)ext_mc * sizeof(int32_t));
    const char **hit_ons = (const char **)malloc((size_t)ext_mc * sizeof(const char *));
    if (!hit_xidxs || !hit_oms || !hit_ons) ext_cache->oom = true;
    for (uint32_t ki = 0; ki < dcnt && !ext_cache->oom; ki++) {
      const char *kn = dup_names[ki];
      bool any_u = false, any_inner_a = false, any_diff = false;
      uint32_t fcnt = 0;
      int32_t hm = -1;
      const char *hn = NULL;
      for (uint32_t ei = 0; ei < ext_mc; ei++) {
        int32_t om = -1;
        const char *on = NULL;
        bool pkg_only = false;
        ext_exp_status_t st = ext_exp_resolve_origin_branches(ext_cache, &g->resolver, ext_froms[ei], ext_specs[ei],
                                                              ext_cache->is_cjs_output, kn, &om, &on, &pkg_only);
        (void)pkg_only;
        if (st == EXT_EXP_AMBIGUOUS) { any_inner_a = true; break; }
        if (st == EXT_EXP_UNKNOWN) continue;
        if (st == EXT_EXP_FOUND) {
          if (fcnt == 0U) { hm = om; hn = on; }
          else if (hm != om || !hn || !on || strcmp(hn, on) != 0) { any_diff = true; }
          hit_oms[fcnt] = om;
          hit_ons[fcnt] = on;
          hit_xidxs[fcnt++] = ext_xidx[ei];
        }
      }
      if (!any_u && !any_inner_a && fcnt >= 2U) {
        if (!any_diff) {
          if (same_keys->len > 0U) buf_cstr(same_keys, ", ");
          buf_cstr(same_keys, "[");
          bnd_json_append_escaped(same_keys, (const uint8_t *)kn, strlen(kn));
          buf_cstr(same_keys, "]: [");
          for (uint32_t hi = 0; hi < fcnt; hi++) {
            char ibuf[24];
            int il = snprintf(ibuf, sizeof(ibuf), hi == 0U ? "%u" : ", %u", hit_xidxs[hi]);
            if (il > 0 && (size_t)il < sizeof(ibuf)) tmt_min_buf_append(same_keys, (const uint8_t *)ibuf, (size_t)il);
          }
          buf_cstr(same_keys, "]");
        } else {
          emit_cond_same_key_entry(same_keys, ext_cache, kn, hit_oms, hit_ons, hit_xidxs, fcnt);
        }
      }
    }
    free(hit_xidxs);
    free(hit_oms);
    free(hit_ons);
    free(dup_names);
    if (ext_cache->oom) same_keys->oom = true;
  }
  free(ext_froms); free(ext_specs); free(ext_bmods); free(ext_bcnt); free(ext_xidx);
}

/* mode: 0 = emit all checks, 1 = emit only hoisted ESM ext-star-only checks, 2 = emit only non-hoisted checks */
static void emit_consumer_ns_checks(tmt_min_buf_t *buf, const bnd_graph_t *g, const bnd_mod_t *m,
                                    bool splitting, const uint8_t *lazy_mods, const char *indent,
                                    int mode, bool is_esm_fmt, const bnd_chunk_plan_t *cplans,
                                    const int32_t *mod_to_chunk, int32_t cur_chunk) {
  if (!m || m->is_cjs) return;
  for (uint32_t ii = 0; ii < m->import_count; ii++) {
    const bnd_import_binding_t *ib = &m->imports[ii];
    if (!ib->needs_ns_check || !ib->imported_name) continue;
    int32_t tm = m->reqs[ib->req_idx].target_mod;
    if (tm < 0 || (uint32_t)tm >= g->mod_count) continue;
    /* Cross-chunk split entry barrel with native `export *` is checked at ESM link time via `import { x as __ext_chk_N }`,
     * unless `ib` resolved to a star-synthesized binding with `ext_needs_ns_check` (whose explicit export on `tm`
     * would hide a conflicting unknown star). */
    bool target_has_synth_ns_chk = (ib->origin_mod >= 0 && ib->origin_decl_sym >= 0 &&
                                    g->mods[ib->origin_mod].decls[ib->origin_decl_sym].ext_needs_ns_check);
    if (!target_has_synth_ns_chk && splitting && is_esm_fmt && mod_to_chunk && cplans && mod_to_chunk[tm] >= 0 &&
        mod_to_chunk[tm] != cur_chunk && cplans[mod_to_chunk[tm]].entry_mod == tm &&
        g->mods[tm].has_ext_star && !g->mods[tm].has_int_cjs_star) continue;
    bool is_lazy = (!splitting && lazy_mods && lazy_mods[tm]);
    bool can_hoist = bnd_can_hoist_ns_check(is_esm_fmt, is_lazy, g->mods[tm].has_int_cjs_star, g->mods[tm].has_ext_star);
    if ((mode == 1 && !can_hoist) || (mode == 2 && can_hoist)) continue;
    char hdr[160];
    int hl = is_lazy
      ? snprintf(hdr, sizeof(hdr), " in __lazy_ns_m%u)) throw new SyntaxError(\"The requested module does not provide an export named '\" + ", g->mods[tm].runtime_name_id)
      : snprintf(hdr, sizeof(hdr), " in __get_ns_m%u())) throw new SyntaxError(\"The requested module does not provide an export named '\" + ", g->mods[tm].runtime_name_id);
    buf_cstr(buf, indent);
    buf_cstr(buf, "if (!(");
    bnd_json_append_escaped(buf, (const uint8_t *)ib->imported_name, strlen(ib->imported_name));
    if (hl > 0 && (size_t)hl < sizeof(hdr)) tmt_min_buf_append(buf, (const uint8_t *)hdr, (size_t)hl);
    bnd_json_append_escaped(buf, (const uint8_t *)ib->imported_name, strlen(ib->imported_name));
    buf_cstr(buf, " + \"'\");\n");
  }
  for (uint32_t ei = 0; ei < m->export_count; ei++) {
    const bnd_export_t *ex = &m->exports[ei];
    if (!ex->needs_ns_check || ex->reexport_req < 0 || !ex->reexport_imported) continue;
    int32_t tm = m->reqs[ex->reexport_req].target_mod;
    if (tm < 0 || (uint32_t)tm >= g->mod_count) continue;
    bool reexp_has_synth_ns_chk = false;
    for (uint32_t sd = 0; sd < g->mods[tm].decl_count; sd++) {
      if (g->mods[tm].decls[sd].ext_needs_ns_check) { reexp_has_synth_ns_chk = true; break; }
    }
    if (!reexp_has_synth_ns_chk && splitting && is_esm_fmt && mod_to_chunk && cplans && mod_to_chunk[tm] >= 0 &&
        mod_to_chunk[tm] != cur_chunk && cplans[mod_to_chunk[tm]].entry_mod == tm &&
        g->mods[tm].has_ext_star && !g->mods[tm].has_int_cjs_star) continue;
    bool is_lazy = (!splitting && lazy_mods && lazy_mods[tm]);
    bool can_hoist = bnd_can_hoist_ns_check(is_esm_fmt, is_lazy, g->mods[tm].has_int_cjs_star, g->mods[tm].has_ext_star);
    if ((mode == 1 && !can_hoist) || (mode == 2 && can_hoist)) continue;
    char hdr[160];
    int hl = is_lazy
      ? snprintf(hdr, sizeof(hdr), " in __lazy_ns_m%u)) throw new SyntaxError(\"The requested module does not provide an export named '\" + ", g->mods[tm].runtime_name_id)
      : snprintf(hdr, sizeof(hdr), " in __get_ns_m%u())) throw new SyntaxError(\"The requested module does not provide an export named '\" + ", g->mods[tm].runtime_name_id);
    buf_cstr(buf, indent);
    buf_cstr(buf, "if (!(");
    bnd_json_append_escaped(buf, (const uint8_t *)ex->reexport_imported, strlen(ex->reexport_imported));
    if (hl > 0 && (size_t)hl < sizeof(hdr)) tmt_min_buf_append(buf, (const uint8_t *)hdr, (size_t)hl);
    bnd_json_append_escaped(buf, (const uint8_t *)ex->reexport_imported, strlen(ex->reexport_imported));
    buf_cstr(buf, " + \"'\");\n");
  }
}

static bool bnd_precompute_internal_cjs_star(bnd_graph_t *g) {
  if (!g || g->mod_count == 0U) return true;
  uint32_t n = g->mod_count;
  uint32_t *rev_off = (uint32_t *)calloc((size_t)n + 1U, sizeof(uint32_t));
  uint32_t *q = (uint32_t *)malloc((size_t)n * sizeof(uint32_t));
  if (!rev_off || !q) { free(rev_off); free(q); return false; }

  uint32_t total_edges = 0U;
  for (uint32_t mid = 0; mid < n; mid++) {
    bnd_mod_t *m = &g->mods[mid];
    m->has_int_cjs_star = false;
    m->has_ext_star = false;
    for (uint32_t e = 0; e < m->export_count; e++) {
      const bnd_export_t *ex = &m->exports[e];
      if (ex->decl_idx >= 0 && (uint32_t)ex->decl_idx < m->decl_count && ex->reexport_req >= 0) {
        const bnd_req_t *rq = &m->reqs[ex->reexport_req];
        if (rq->is_external && rq->specifier && m->decls[ex->decl_idx].ext_reexport_idx_plus1 == 0U) {
          m->decls[ex->decl_idx].ext_reexport_idx_plus1 = e + 1U;
        }
      }
    }
    if (m->is_cjs) continue;
    for (uint32_t r = 0; r < m->req_count; r++) {
      const bnd_req_t *rq = &m->reqs[r];
      if (!rq->is_star_reexport || rq->ns_alias) continue;
      if (rq->is_external && rq->specifier) {
        m->has_ext_star = true;
      } else if (!rq->is_external && rq->target_mod >= 0 && (uint32_t)rq->target_mod < n) {
        rev_off[(uint32_t)rq->target_mod + 1U]++;
        total_edges++;
      }
    }
  }
  uint32_t *rev_cur = (uint32_t *)malloc((size_t)n * sizeof(uint32_t));
  uint32_t *rev_src = (total_edges > 0U) ? (uint32_t *)malloc((size_t)total_edges * sizeof(uint32_t)) : NULL;
  if (!rev_cur || (total_edges > 0U && !rev_src)) {
    free(rev_off); free(q); free(rev_cur); free(rev_src);
    return false;
  }
  for (uint32_t i = 0; i < n; i++) {
    rev_off[i + 1U] += rev_off[i];
    rev_cur[i] = rev_off[i];
  }
  for (uint32_t mid = 0; mid < n; mid++) {
    const bnd_mod_t *m = &g->mods[mid];
    if (m->is_cjs) continue;
    for (uint32_t r = 0; r < m->req_count; r++) {
      const bnd_req_t *rq = &m->reqs[r];
      if (!rq->is_star_reexport || rq->ns_alias || rq->is_external || rq->target_mod < 0) continue;
      uint32_t tmod = (uint32_t)rq->target_mod;
      if (tmod < n) rev_src[rev_cur[tmod]++] = mid;
    }
  }
  free(rev_cur);

  /* Reverse BFS 1: propagate `has_int_cjs_star` backwards from all CJS modules */
  uint32_t qh = 0U, qt = 0U;
  for (uint32_t mid = 0; mid < n; mid++) {
    if (g->mods[mid].is_cjs) q[qt++] = mid;
  }
  while (qh < qt) {
    uint32_t u = q[qh++];
    for (uint32_t ei = rev_off[u]; ei < rev_off[u + 1U]; ei++) {
      uint32_t p = rev_src[ei];
      if (!g->mods[p].has_int_cjs_star) {
        g->mods[p].has_int_cjs_star = true;
        q[qt++] = p;
      }
    }
  }

  /* Reverse BFS 2: propagate `has_ext_star` backwards from all modules with direct external `export *` */
  qh = 0U; qt = 0U;
  for (uint32_t mid = 0; mid < n; mid++) {
    if (!g->mods[mid].is_cjs && g->mods[mid].has_ext_star) q[qt++] = mid;
  }
  while (qh < qt) {
    uint32_t u = q[qh++];
    for (uint32_t ei = rev_off[u]; ei < rev_off[u + 1U]; ei++) {
      uint32_t p = rev_src[ei];
      if (!g->mods[p].has_ext_star) {
        g->mods[p].has_ext_star = true;
        q[qt++] = p;
      }
    }
  }

  free(rev_off);
  free(rev_src);
  free(q);
  return true;
}

static bool bnd_buf_contains_cstr(const uint8_t *hay, uint32_t hlen, const char *needle, bool *out_oom) {
  size_t nlen = strlen(needle);
  if (nlen == 0U || hlen < nlen) return false;
  for (uint32_t i = 0; i + nlen <= hlen; i++) {
    if (hay[i] == (uint8_t)needle[0] && memcmp(hay + i, needle, nlen) == 0) return true;
  }
  /* Also scan with JS `\uXXXX`, `\u{X}`, and `\xXX` escapes decoded so escaped CJS export keys
   * like `exports["\u005f_ns_exp_m1"]` cannot collide with auxiliary export names. */
  if (memchr(hay, '\\', hlen) == NULL) return false;
  uint8_t *dec = (uint8_t *)malloc((size_t)hlen + 1U);
  if (!dec) { if (out_oom) *out_oom = true; return false; }
  uint32_t dl = 0U;
  for (uint32_t i = 0; i < hlen; ) {
    if (hay[i] == '\\' && i + 1U < hlen) {
      if (hay[i + 1U] == 'x' && i + 3U < hlen) {
        int h1 = json_hex_val((char)hay[i + 2U]), h2 = json_hex_val((char)hay[i + 3U]);
        if (h1 >= 0 && h2 >= 0) { dec[dl++] = (uint8_t)((h1 << 4) | h2); i += 4U; continue; }
      } else if (hay[i + 1U] == 'u' && i + 5U < hlen && hay[i + 2U] != '{') {
        int h1 = json_hex_val((char)hay[i + 2U]), h2 = json_hex_val((char)hay[i + 3U]),
            h3 = json_hex_val((char)hay[i + 4U]), h4 = json_hex_val((char)hay[i + 5U]);
        if (h1 >= 0 && h2 >= 0 && h3 >= 0 && h4 >= 0) {
          uint32_t cp = (uint32_t)((h1 << 12) | (h2 << 8) | (h3 << 4) | h4);
          if (cp < 0x80U) dec[dl++] = (uint8_t)cp;
          i += 6U; continue;
        }
      } else if (hay[i + 1U] == 'u' && i + 3U < hlen && hay[i + 2U] == '{') {
        uint32_t j = i + 3U, cp = 0U;
        bool ok = true;
        while (j < hlen && hay[j] != '}') {
          int hv = json_hex_val((char)hay[j]);
          if (hv < 0 || cp > 0x10FFFFU) { ok = false; break; }
          cp = (cp << 4) | (uint32_t)hv;
          j++;
        }
        if (ok && j < hlen && hay[j] == '}' && j > i + 3U) {
          if (cp < 0x80U) dec[dl++] = (uint8_t)cp;
          i = j + 1U; continue;
        }
      }
    }
    dec[dl++] = hay[i++];
  }
  bool hit = false;
  for (uint32_t i = 0; i + nlen <= dl; i++) {
    if (dec[i] == (uint8_t)needle[0] && memcmp(dec + i, needle, nlen) == 0) { hit = true; break; }
  }
  free(dec);
  return hit;
}

static bool bnd_entry_exports_name(const bnd_mod_t *em, const bnd_u64_set_t *ext_names,
                                   const bnd_ext_cjs_srcs_t *ext_cjs, const char *name, bool *out_oom) {
  if (!name) return false;
  if (ext_names && bnd_u64_set_has(ext_names, bnd_fnv1a_cstr(name))) return true;
  if (ext_cjs) {
    for (uint32_t i = 0; i < ext_cjs->count; i++) {
      if (bnd_buf_contains_cstr(ext_cjs->srcs[i], ext_cjs->lens[i], name, out_oom)) return true;
      if (out_oom && *out_oom) return false;
    }
  }
  if (!em) return false;
  for (uint32_t e = 0; e < em->export_count; e++) {
    if (em->exports[e].exported_name && strcmp(em->exports[e].exported_name, name) == 0) return true;
  }
  for (uint32_t k = 0; k < em->resolved_export_count; k++) {
    if (em->resolved_exports[k].ename && strcmp(em->resolved_exports[k].ename, name) == 0) return true;
  }
  return false;
}

static char *bnd_pick_aux_export_name_set(const bnd_mod_t *entry_mod, const bnd_u64_set_t *ext_names,
                                          const bnd_ext_cjs_srcs_t *ext_cjs,
                                          const char *prefix, uint32_t mid) {
  char out[64];
  bool oom = false;
  snprintf(out, sizeof(out), "%s%u", prefix, mid);
  if (!bnd_entry_exports_name(entry_mod, ext_names, ext_cjs, out, &oom)) return oom ? NULL : bnd_strdup(out);
  for (uint32_t s = 1U; s != 0U; s++) {
    snprintf(out, sizeof(out), "%s%u_%u", prefix, mid, s);
    if (!bnd_entry_exports_name(entry_mod, ext_names, ext_cjs, out, &oom)) return oom ? NULL : bnd_strdup(out);
  }
  return NULL;
}

static bool bnd_precompute_aux_ns_names(bnd_graph_t *g, ext_exp_cache_t *ext_cache,
                                        const int32_t *mod_to_chunk, const bnd_chunk_plan_t *cplans,
                                        uint32_t cplan_count) {
  if (!g || g->mod_count == 0U || !cplans || cplan_count == 0U) return true;
  bnd_u64_set_t *chunk_ext = (bnd_u64_set_t *)calloc(cplan_count, sizeof(bnd_u64_set_t));
  bnd_ext_cjs_srcs_t *chunk_cjs = (bnd_ext_cjs_srcs_t *)calloc(cplan_count, sizeof(bnd_ext_cjs_srcs_t));
  uint8_t *vis = (uint8_t *)malloc((size_t)g->mod_count);
  uint32_t *q = (uint32_t *)malloc((size_t)g->mod_count * sizeof(uint32_t));
  if (!chunk_ext || !chunk_cjs || !vis || !q) { free(chunk_ext); free(chunk_cjs); free(vis); free(q); return false; }
  bool ok = true;
  for (uint32_t ci = 0; ci < cplan_count && ok; ci++) {
    int32_t emid = cplans[ci].entry_mod;
    if (emid < 0 || g->mods[emid].is_cjs) continue;
    memset(vis, 0, (size_t)g->mod_count);
    uint32_t qh = 0, qt = 0;
    vis[emid] = 1U;
    q[qt++] = (uint32_t)emid;
    while (qh < qt && ok) {
      uint32_t cur = q[qh++];
      const bnd_mod_t *cm = &g->mods[cur];
      for (uint32_t r = 0; r < cm->req_count && ok; r++) {
        const bnd_req_t *rq = &cm->reqs[r];
        if (!rq->is_star_reexport || rq->ns_alias) continue;
        if (rq->is_external && rq->specifier && ext_cache) {
          int32_t bmods[16];
          uint32_t bc = ext_exp_load_branches(ext_cache, &g->resolver, cm->path, rq->specifier,
                                              ext_cache->is_cjs_output, bmods, NULL, NULL);
          if (ext_cache->oom) { ok = false; break; }
          for (uint32_t bi = 0; bi < bc && ok; bi++) {
            bnd_u64_set_t vm = { NULL, 0, 0 };
            bnd_u64_set_t seen = { NULL, 0, 0 };
            const char **names = NULL;
            uint32_t ncnt = 0, ncap = 0;
            ext_exp_collect_names_rec(ext_cache, &g->resolver, bmods[bi], &vm, &seen, &names, &ncnt, &ncap, &chunk_cjs[ci], 0U);
            if (ext_cache->oom) ok = false;
            for (uint32_t ki = 0; ki < ncnt && ok; ki++) {
              if (!bnd_u64_set_add(&chunk_ext[ci], bnd_fnv1a_cstr(names[ki]))) ok = false;
            }
            free(names);
            bnd_u64_set_free(&vm);
            bnd_u64_set_free(&seen);
          }
        } else if (!rq->is_external && rq->target_mod >= 0 && !g->mods[rq->target_mod].is_cjs) {
          uint32_t tm = (uint32_t)rq->target_mod;
          if (!vis[tm]) { vis[tm] = 1U; q[qt++] = tm; }
        }
      }
    }
  }
  uint8_t *dyn_target_flags = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
  bnd_u64_set_t used_chunk_names = { NULL, 0, 0 };
  if (!dyn_target_flags) ok = false;
  if (ok) {
    for (uint32_t ck = 0; ck < cplan_count; ck++) {
      if (cplans[ck].file_name && !bnd_u64_set_add(&used_chunk_names, bnd_fnv1a_cstr(cplans[ck].file_name))) {
        ok = false;
        break;
      }
    }
  }
  if (ok) {
    for (uint32_t sm = 0; sm < g->mod_count; sm++) {
      for (uint32_t sr = 0; sr < g->mods[sm].req_count; sr++) {
        if (g->mods[sm].reqs[sr].kind == BND_REQ_DYNAMIC_IMPORT &&
            g->mods[sm].reqs[sr].target_mod >= 0 &&
            (uint32_t)g->mods[sm].reqs[sr].target_mod < g->mod_count) {
          dyn_target_flags[g->mods[sm].reqs[sr].target_mod] = 1U;
        }
      }
    }
  }
  for (uint32_t mid = 0; mid < g->mod_count && ok; mid++) {
    int32_t ci = mod_to_chunk ? mod_to_chunk[mid] : -1;
    const bnd_mod_t *ce = (ci >= 0 && (uint32_t)ci < cplan_count && cplans[ci].entry_mod >= 0)
      ? &g->mods[cplans[ci].entry_mod] : NULL;
    const bnd_u64_set_t *eset = (ci >= 0 && (uint32_t)ci < cplan_count) ? &chunk_ext[ci] : NULL;
    const bnd_ext_cjs_srcs_t *cset = (ci >= 0 && (uint32_t)ci < cplan_count) ? &chunk_cjs[ci] : NULL;
    free(g->mods[mid].aux_ns_exp_name);
    free(g->mods[mid].aux_ns_get_name);
    free(g->mods[mid].dyn_ns_chunk_name);
    g->mods[mid].dyn_ns_chunk_name = NULL;
    g->mods[mid].aux_ns_exp_name = bnd_pick_aux_export_name_set(ce, eset, cset, "__ns_exp_m", g->mods[mid].runtime_name_id);
    g->mods[mid].aux_ns_get_name = bnd_pick_aux_export_name_set(ce, eset, cset, "__get_ns_m", g->mods[mid].runtime_name_id);
    if (!g->mods[mid].aux_ns_exp_name || !g->mods[mid].aux_ns_get_name) { ok = false; break; }
    bool is_dyn_target = ((g->mods[mid].is_cjs || g->mods[mid].has_int_cjs_star) && dyn_target_flags[mid] != 0U);
    if (is_dyn_target) {
      char dname[96];
      uint64_t dh = 0ULL;
      for (uint32_t dtry = 0U; ; dtry++) {
        if (dtry == 0U) snprintf(dname, sizeof(dname), "chunk-dyn-ns-%u.js", mid);
        else snprintf(dname, sizeof(dname), "chunk-dyn-ns-%u-%u.js", mid, dtry);
        dh = bnd_fnv1a_cstr(dname);
        if (!bnd_u64_set_has(&used_chunk_names, dh)) break;
      }
      if (!bnd_u64_set_add(&used_chunk_names, dh)) { ok = false; break; }
      g->mods[mid].dyn_ns_chunk_name = bnd_strdup(dname);
      if (!g->mods[mid].dyn_ns_chunk_name) ok = false;
    }
  }
  bnd_u64_set_free(&used_chunk_names);
  free(dyn_target_flags);
  for (uint32_t ci = 0; ci < cplan_count; ci++) {
    bnd_u64_set_free(&chunk_ext[ci]);
    free(chunk_cjs[ci].srcs);
    free(chunk_cjs[ci].lens);
  }
  free(chunk_ext);
  free(chunk_cjs);
  free(vis);
  free(q);
  return ok;
}

static void emit_star_esm_keys_obj(tmt_min_buf_t *buf, const bnd_mod_t *m) {
  bool any = false;
  for (uint32_t k = 0; k < m->resolved_export_count; k++) {
    const char *en = m->resolved_exports[k].ename;
    if (!en) continue;
    bool is_explicit = false;
    for (uint32_t e = 0; e < m->export_count; e++) {
      if (m->exports[e].is_star_synth) continue;
      if (m->exports[e].exported_name && strcmp(m->exports[e].exported_name, en) == 0) {
        is_explicit = true;
        break;
      }
    }
    if (is_explicit) continue;
    if (!any) { buf_cstr(buf, "{"); any = true; }
    else buf_cstr(buf, ",");
    tmt_min_buf_push(buf, '[');
    bnd_json_append_escaped(buf, (const uint8_t *)en, strlen(en));
    buf_cstr(buf, "]:1");
  }
  if (any) buf_cstr(buf, "}");
  else buf_cstr(buf, "0");
}

static void emit_star_esm_ambig_obj(tmt_min_buf_t *buf, const bnd_graph_t *g, uint32_t mid) {
  uint8_t *vis = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
  uint8_t *rvis = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
  uint32_t *q = (uint32_t *)malloc((size_t)(g->mod_count ? g->mod_count : 1U) * sizeof(uint32_t));
  bnd_u64_set_t checked = { NULL, 0, 0 };
  if (!vis || !rvis || !q) {
    buf->oom = true;
    free(vis); free(rvis); free(q);
    buf_cstr(buf, "0");
    return;
  }
  bool any = false;
  uint32_t qh = 0, qt = 0;
  vis[mid] = 1U;
  q[qt++] = mid;
  while (qh < qt) {
    uint32_t cur = q[qh++];
    const bnd_mod_t *cm = &g->mods[cur];
    if (cur != mid) {
      for (uint32_t e = 0; e < cm->export_count; e++) {
        const char *en = cm->exports[e].exported_name;
        if (!en || strcmp(en, "default") == 0) continue;
        uint64_t h = bnd_fnv1a_cstr(en);
        if (bnd_u64_set_has(&checked, h)) continue;
        if (!bnd_u64_set_add(&checked, h)) { buf->oom = true; break; }
        memset(rvis, 0, (size_t)g->mod_count);
        export_target_t et = resolve_export_rec(g, mid, en, rvis, 0U);
        if (et.oom) { buf->oom = true; break; }
        if (et.ambiguous) {
          if (!any) { buf_cstr(buf, "{"); any = true; }
          else buf_cstr(buf, ",");
          tmt_min_buf_push(buf, '[');
          bnd_json_append_escaped(buf, (const uint8_t *)en, strlen(en));
          buf_cstr(buf, "]:1");
        }
      }
    }
    for (uint32_t r = 0; r < cm->req_count; r++) {
      const bnd_req_t *rq = &cm->reqs[r];
      if (!rq->is_star_reexport || rq->ns_alias || rq->is_external || rq->target_mod < 0) continue;
      uint32_t tm = (uint32_t)rq->target_mod;
      if (!g->mods[tm].is_cjs && !vis[tm]) { vis[tm] = 1U; q[qt++] = tm; }
    }
  }
  if (any) buf_cstr(buf, "}");
  else buf_cstr(buf, "0");
  bnd_u64_set_free(&checked);
  free(vis); free(rvis); free(q);
}

typedef struct {
  const char **keys;
  uint32_t *vals;
  uint32_t cap;
  uint32_t count;
} bnd_str_idx_map_t;

static void bnd_str_idx_map_free(bnd_str_idx_map_t *m) {
  free(m->keys);
  free(m->vals);
  m->keys = NULL;
  m->vals = NULL;
  m->cap = 0U;
  m->count = 0U;
}

static bool bnd_str_idx_map_grow(bnd_str_idx_map_t *m) {
  uint32_t ncap = m->cap ? m->cap * 2U : 32U;
  const char **nk = (const char **)calloc(ncap, sizeof(const char *));
  uint32_t *nv = (uint32_t *)malloc((size_t)ncap * sizeof(uint32_t));
  if (!nk || !nv) { free(nk); free(nv); return false; }
  uint32_t mask = ncap - 1U;
  for (uint32_t i = 0; i < m->cap; i++) {
    if (!m->keys[i]) continue;
    uint32_t slot = (uint32_t)bnd_fnv1a_cstr(m->keys[i]) & mask;
    while (nk[slot]) slot = (slot + 1U) & mask;
    nk[slot] = m->keys[i];
    nv[slot] = m->vals[i];
  }
  free(m->keys);
  free(m->vals);
  m->keys = nk;
  m->vals = nv;
  m->cap = ncap;
  return true;
}

static bool bnd_str_idx_map_find(const bnd_str_idx_map_t *m, const char *key, uint32_t *out_val) {
  if (!m->cap || !key) return false;
  uint32_t mask = m->cap - 1U;
  uint32_t slot = (uint32_t)bnd_fnv1a_cstr(key) & mask;
  while (m->keys[slot]) {
    if (strcmp(m->keys[slot], key) == 0) {
      if (out_val) *out_val = m->vals[slot];
      return true;
    }
    slot = (slot + 1U) & mask;
  }
  return false;
}

static bool bnd_str_idx_map_put(bnd_str_idx_map_t *m, const char *key, uint32_t val) {
  if ((m->count + 1U) * 2U >= m->cap) {
    if (!bnd_str_idx_map_grow(m)) return false;
  }
  uint32_t mask = m->cap - 1U;
  uint32_t slot = (uint32_t)bnd_fnv1a_cstr(key) & mask;
  while (m->keys[slot]) {
    if (strcmp(m->keys[slot], key) == 0) { m->vals[slot] = val; return true; }
    slot = (slot + 1U) & mask;
  }
  m->keys[slot] = key;
  m->vals[slot] = val;
  m->count++;
  return true;
}

/* -------------------------------------------------------------------------
 * Names that an entry gets from CommonJS modules through `export *`
 *
 * Node gives an ES module that writes `export * from "./c.cjs"` the names its CommonJS lexer finds in `c.cjs`
 * (`bnd_scan_cjs_export_names`), except `default`. The export resolution of the graph knows ES module names only,
 * so the names of an entry are computed again here, by the rules of `export *`: an own export hides a star
 * name, and a name that two stars give with different bindings is ambiguous and not exported.
 * ------------------------------------------------------------------------- */

enum { BND_CSTAR_ESM = 1, BND_CSTAR_CJS = 2, BND_CSTAR_AMBIG = 3 };

typedef struct {
  const char *name;
  uint8_t kind;      /* BND_CSTAR_* */
  int32_t mod;       /* CommonJS module of a BND_CSTAR_CJS name */
  const char *prop;  /* its property in that module's exports */
} bnd_cstar_ent_t;

typedef struct {
  bnd_cstar_ent_t *ents;
  uint32_t count;
  uint32_t cap;
  bnd_str_idx_map_t index;
  uint8_t state;     /* 0 not computed, 1 in progress, 2 done */
} bnd_cstar_set_t;

typedef struct {
  const bnd_graph_t *g;
  bnd_cstar_set_t *sets;
  bnd_cjs_names_t *scans;
  uint8_t *scanned;
  uint8_t *cjs_visiting;
  /* CommonJS modules whose names are known only at run time, the module with the `export *` that reaches
   * each, and the reason. */
  int32_t *dyn_mods;
  int32_t *dyn_via;
  const char **dyn_reason;
  uint32_t dyn_count;
  /* The first module whose names Node reads in a way the bundle cannot repeat before it runs (a re-export of a module
   * outside the bundle). Other dynamic modules only have names that Node does not detect either. */
  int32_t hard_mod, hard_via;
  const char *hard_reason;
  uint32_t dyn_cap;
  bool oom;
} bnd_cstar_ctx_t;

static bool bnd_cstar_ctx_init(bnd_cstar_ctx_t *c, const bnd_graph_t *g) {
  memset(c, 0, sizeof(*c));
  c->g = g;
  c->hard_via = -1;
  uint32_t n = g->mod_count ? g->mod_count : 1U;
  c->sets = (bnd_cstar_set_t *)calloc(n, sizeof(bnd_cstar_set_t));
  c->scans = (bnd_cjs_names_t *)calloc(n, sizeof(bnd_cjs_names_t));
  c->scanned = (uint8_t *)calloc(n, 1U);
  c->cjs_visiting = (uint8_t *)calloc(n, 1U);
  if (!c->sets || !c->scans || !c->scanned || !c->cjs_visiting) c->oom = true;
  return !c->oom;
}

static void bnd_cstar_ctx_free(bnd_cstar_ctx_t *c) {
  uint32_t n = c->g ? c->g->mod_count : 0U;
  for (uint32_t i = 0; i < n; i++) {
    if (c->sets) { free(c->sets[i].ents); bnd_str_idx_map_free(&c->sets[i].index); }
    if (c->scans) bnd_cjs_names_free(&c->scans[i]);
  }
  free(c->sets);
  free(c->scans);
  free(c->scanned);
  free(c->cjs_visiting);
  free(c->dyn_mods);
  free(c->dyn_via);
  free(c->dyn_reason);
  memset(c, 0, sizeof(*c));
}

static const bnd_cjs_names_t *bnd_cstar_scan(bnd_cstar_ctx_t *c, uint32_t mid) {
  if (!c->scanned[mid]) {
    bnd_scan_cjs_export_names(&c->g->mods[mid], &c->scans[mid]);
    c->scanned[mid] = 1U;
    if (c->scans[mid].oom) c->oom = true;
  }
  return &c->scans[mid];
}

static void bnd_cstar_add_dyn(bnd_cstar_ctx_t *c, int32_t mod, int32_t via, const char *reason) {
  for (uint32_t i = 0; i < c->dyn_count; i++) if (c->dyn_mods[i] == mod) return;
  if (c->dyn_count >= c->dyn_cap) {
    uint32_t nc = c->dyn_cap ? c->dyn_cap * 2U : 4U;
    int32_t *nm = (int32_t *)realloc(c->dyn_mods, (size_t)nc * sizeof(int32_t));
    if (nm) c->dyn_mods = nm;
    int32_t *nv = (int32_t *)realloc(c->dyn_via, (size_t)nc * sizeof(int32_t));
    if (nv) c->dyn_via = nv;
    const char **nr = (const char **)realloc((void *)c->dyn_reason, (size_t)nc * sizeof(const char *));
    if (nr) c->dyn_reason = nr;
    if (!nm || !nv || !nr) { c->oom = true; return; }
    c->dyn_cap = nc;
  }
  c->dyn_mods[c->dyn_count] = mod;
  c->dyn_via[c->dyn_count] = via;
  c->dyn_reason[c->dyn_count] = reason;
  c->dyn_count++;
}

/* Adds `name` to `set`, or merges it with the binding it already has there. */
static void bnd_cstar_put(bnd_cstar_ctx_t *c, bnd_cstar_set_t *set, const char *name, uint8_t kind, int32_t mod, const char *prop) {
  uint32_t at;
  if (bnd_str_idx_map_find(&set->index, name, &at)) {
    bnd_cstar_ent_t *e = &set->ents[at];
    bool same = (e->kind == BND_CSTAR_ESM && kind == BND_CSTAR_ESM) ||
                (e->kind == BND_CSTAR_CJS && kind == BND_CSTAR_CJS && e->mod == mod && strcmp(e->prop, prop) == 0);
    if (!same) e->kind = BND_CSTAR_AMBIG;
    return;
  }
  if (set->count >= set->cap) {
    uint32_t nc = set->cap ? set->cap * 2U : 8U;
    bnd_cstar_ent_t *na = (bnd_cstar_ent_t *)realloc(set->ents, (size_t)nc * sizeof(bnd_cstar_ent_t));
    if (!na) { c->oom = true; return; }
    set->ents = na;
    set->cap = nc;
  }
  set->ents[set->count] = (bnd_cstar_ent_t){ name, kind, mod, prop };
  if (!bnd_str_idx_map_put(&set->index, name, set->count)) { c->oom = true; return; }
  set->count++;
}

/* The names of CommonJS module `mid`, given the bindings of module `owner` (its own exports object). */
static void bnd_cstar_cjs_names(bnd_cstar_ctx_t *c, bnd_cstar_set_t *set, uint32_t mid, uint32_t owner, int32_t via) {
  if (c->cjs_visiting[mid]) return;
  c->cjs_visiting[mid] = 1U;
  const bnd_mod_t *m = &c->g->mods[mid];
  const bnd_cjs_names_t *sc = bnd_cstar_scan(c, mid);
  if (sc->dynamic_reason) bnd_cstar_add_dyn(c, (int32_t)owner, via, sc->dynamic_reason);
  for (uint32_t i = 0; i < sc->count && !c->oom; i++) {
    if (strcmp(sc->names[i], "default") != 0) bnd_cstar_put(c, set, sc->names[i], BND_CSTAR_CJS, (int32_t)owner, sc->names[i]);
  }
  for (uint32_t i = 0; i < sc->reexport_count && !c->oom; i++) {
    int32_t target = -1;
    for (uint32_t r = 0; r < m->req_count; r++) {
      if (m->reqs[r].kind == BND_REQ_REQUIRE && m->reqs[r].start == sc->reexport_starts[i]) { target = m->reqs[r].target_mod; break; }
    }
    if (target >= 0 && c->g->mods[target].is_cjs) bnd_cstar_cjs_names(c, set, (uint32_t)target, owner, via);
    else if (target >= 0) {
      /* `require()` of an ES module returns its namespace object: Node detects no names in it (cjs and iife still
       * copy them at run time, as for the other names Node does not detect). */
      bnd_cstar_add_dyn(c, (int32_t)owner, via, "it re-exports an ES module");
    } else {
      bnd_cstar_add_dyn(c, (int32_t)owner, via, "it re-exports a module that is not a bundled CommonJS module");
      if (!c->hard_reason) {
        c->hard_mod = (int32_t)owner;
        c->hard_via = via;
        c->hard_reason = "it re-exports a module that is not a bundled CommonJS module, whose names Node reads when it runs";
      }
    }
  }
  c->cjs_visiting[mid] = 0U;
}

/* The CommonJS module and property that an own export of ES module `m` binds to, if it binds to one. */
static bool bnd_cstar_own_cjs_binding(const bnd_graph_t *g, const bnd_mod_t *m, const bnd_export_t *ex, int32_t *out_mod, const char **out_prop) {
  int32_t req = -1;
  const char *imported = NULL;
  if (ex->reexport_req >= 0 && !ex->is_ns_reexport) {
    req = ex->reexport_req;
    imported = ex->reexport_imported;
  } else if (ex->reexport_req < 0 && ex->local_name) {
    for (uint32_t i = 0; i < m->import_count; i++) {
      const bnd_import_binding_t *ib = &m->imports[i];
      if (!ib->is_namespace && ib->local_name && strcmp(ib->local_name, ex->local_name) == 0) {
        req = (int32_t)ib->req_idx;
        imported = ib->imported_name;
        break;
      }
    }
  }
  if (req < 0 || (uint32_t)req >= m->req_count || !imported || strcmp(imported, "default") == 0 || strcmp(imported, "*") == 0) return false;
  const bnd_req_t *rq = &m->reqs[req];
  if (rq->is_external || rq->target_mod < 0 || !g->mods[rq->target_mod].is_cjs) return false;
  *out_mod = rq->target_mod;
  *out_prop = imported;
  return true;
}

static bnd_cstar_set_t *bnd_cstar_names(bnd_cstar_ctx_t *c, uint32_t mid) {
  bnd_cstar_set_t *set = &c->sets[mid];
  if (set->state != 0U) return set; /* done, or a cycle of `export *`: it adds nothing more */
  set->state = 1U;
  const bnd_mod_t *m = &c->g->mods[mid];
  if (m->is_cjs) {
    bnd_cstar_cjs_names(c, set, mid, mid, -1);
    set->state = 2U;
    return set;
  }
  bnd_str_idx_map_t own = { NULL, NULL, 0, 0 };
  for (uint32_t i = 0; i < m->export_count && !c->oom; i++) {
    const bnd_export_t *ex = &m->exports[i];
    if (ex->is_star_synth || !ex->exported_name) continue;
    int32_t cm;
    const char *prop;
    if (bnd_cstar_own_cjs_binding(c->g, m, ex, &cm, &prop)) bnd_cstar_put(c, set, ex->exported_name, BND_CSTAR_CJS, cm, prop);
    else bnd_cstar_put(c, set, ex->exported_name, BND_CSTAR_ESM, -1, NULL);
    if (!bnd_str_idx_map_put(&own, ex->exported_name, 1U)) c->oom = true;
  }
  for (uint32_t r = 0; r < m->req_count && !c->oom; r++) {
    const bnd_req_t *rq = &m->reqs[r];
    if (!rq->is_star_reexport || rq->ns_alias || rq->is_external || rq->target_mod < 0) continue;
    uint32_t t = (uint32_t)rq->target_mod;
    if (c->g->mods[t].is_cjs) {
      /* Who re-exports a dynamic CommonJS module matters for the message: the scan of `t` happens once. */
      const bnd_cjs_names_t *sc = bnd_cstar_scan(c, t);
      if (sc->dynamic_reason) bnd_cstar_add_dyn(c, (int32_t)t, (int32_t)mid, sc->dynamic_reason);
    }
    bnd_cstar_set_t *sub = bnd_cstar_names(c, t);
    for (uint32_t i = 0; i < sub->count && !c->oom; i++) {
      const bnd_cstar_ent_t *e = &sub->ents[i];
      if (strcmp(e->name, "default") == 0 || bnd_str_idx_map_find(&own, e->name, NULL)) continue;
      bnd_cstar_put(c, set, e->name, e->kind, e->mod, e->prop);
    }
    /* A dynamic module reached through a re-exported CommonJS module is reported for that module. */
    for (uint32_t i = 0; i < c->dyn_count; i++) if (c->dyn_via[i] < 0) c->dyn_via[i] = (int32_t)mid;
    if (c->hard_reason && c->hard_via < 0) c->hard_via = (int32_t)mid;
  }
  bnd_str_idx_map_free(&own);
  set->state = 2U;
  return set;
}


typedef struct {
  uint32_t ci;
  uint32_t mid;
} bnd_cand_mod_pair_t;

/* Iterative O(total_exports + (V + E) * K) exact shadow intersection for all CJS modules reachable from `mid` via `export *`.
 * A name `e` is shadowed on ALL paths from `mid` to `cjs_tm` iff `cjs_tm` is unreachable from `mid` when
 * every intermediate non-CJS module (`u != mid`) explicitly exporting `e` is blocked.
 * Pre-indexes candidate->blocking-modules in CSR so Pass 2 never linearly scans `um->exports`. */
static uint32_t emit_cjs_star_entries_all_paths(tmt_min_buf_t *cjs_list, const bnd_graph_t *g, uint32_t mid,
                                                bool *out_found) {
  if (out_found) *out_found = false;
  if (!g || mid >= g->mod_count) return 0U;
  uint32_t n = g->mod_count;
  uint8_t *vis = (uint8_t *)calloc(n ? n : 1U, 1U);
  uint32_t *q = (uint32_t *)malloc((size_t)(n ? n : 1U) * sizeof(uint32_t));
  uint32_t *cjs_mods = (uint32_t *)malloc((size_t)(n ? n : 1U) * sizeof(uint32_t));
  if (!vis || !q || !cjs_mods) {
    if (cjs_list) cjs_list->oom = true;
    free(vis); free(q); free(cjs_mods);
    return 0U;
  }

  /* Pass 1: iterative BFS to find all reachable CJS targets and pre-index (candidate_name, blocking_mod) pairs */
  uint32_t qh = 0, qt = 0, cjs_cnt = 0;
  const char **cand_names = NULL;
  uint32_t cand_cnt = 0, cand_cap = 0;
  bnd_str_idx_map_t cand_map = { NULL, NULL, 0, 0 };
  bnd_cand_mod_pair_t *pairs = NULL;
  uint32_t pair_cnt = 0, pair_cap = 0;
  bool oom = false;
  vis[mid] = 1U;
  q[qt++] = mid;
  while (qh < qt && !oom) {
    uint32_t cur = q[qh++];
    const bnd_mod_t *um = &g->mods[cur];
    if (cur != mid) {
      for (uint32_t e = 0; e < um->export_count; e++) {
        if (um->exports[e].is_star_synth) continue;
        const char *en = um->exports[e].exported_name;
        if (!en || strcmp(en, "default") == 0) continue;
        uint32_t ci = 0U;
        if (!bnd_str_idx_map_find(&cand_map, en, &ci)) {
          ci = cand_cnt;
          if (!bnd_str_idx_map_put(&cand_map, en, ci)) { oom = true; break; }
          if (cand_cnt >= cand_cap) {
            uint32_t nc = cand_cap ? cand_cap * 2U : 16U;
            const char **na = (const char **)realloc(cand_names, (size_t)nc * sizeof(const char *));
            if (!na) { oom = true; break; }
            cand_names = na;
            cand_cap = nc;
          }
          cand_names[cand_cnt++] = en;
        }
        if (pair_cnt >= pair_cap) {
          uint32_t nc = pair_cap ? pair_cap * 2U : 32U;
          bnd_cand_mod_pair_t *np = (bnd_cand_mod_pair_t *)realloc(pairs, (size_t)nc * sizeof(bnd_cand_mod_pair_t));
          if (!np) { oom = true; break; }
          pairs = np;
          pair_cap = nc;
        }
        pairs[pair_cnt++] = (bnd_cand_mod_pair_t){ ci, cur };
      }
    }
    for (uint32_t r = 0; r < um->req_count; r++) {
      const bnd_req_t *rq = &um->reqs[r];
      if (!rq->is_star_reexport || rq->ns_alias || rq->is_external || rq->target_mod < 0) continue;
      uint32_t tm = (uint32_t)rq->target_mod;
      if (vis[tm]) continue;
      vis[tm] = 1U;
      if (g->mods[tm].is_cjs) {
        cjs_mods[cjs_cnt++] = tm;
      } else {
        q[qt++] = tm;
      }
    }
  }
  bnd_str_idx_map_free(&cand_map);
  if (oom && cjs_list) cjs_list->oom = true;

  if (cjs_cnt == 0U || oom) {
    free(pairs); free(cand_names); free(vis); free(q); free(cjs_mods);
    return oom ? cjs_cnt : 0U;
  }
  if (out_found) *out_found = true;

  /* Pass 2: build CSR of blocking modules per candidate name, then run one O(V+E) BFS per candidate */
  tmt_min_buf_t *sh_bufs = NULL;
  if (cjs_list) {
    sh_bufs = (tmt_min_buf_t *)calloc(cjs_cnt, sizeof(tmt_min_buf_t));
    uint32_t *blk_off = (cand_cnt > 0U) ? (uint32_t *)calloc((size_t)cand_cnt + 1U, sizeof(uint32_t)) : NULL;
    uint32_t *blk_mods = (pair_cnt > 0U) ? (uint32_t *)malloc((size_t)pair_cnt * sizeof(uint32_t)) : NULL;
    uint32_t *blk_cur = (cand_cnt > 0U) ? (uint32_t *)malloc((size_t)cand_cnt * sizeof(uint32_t)) : NULL;
    if (!sh_bufs || (cand_cnt > 0U && (!blk_off || !blk_cur)) || (pair_cnt > 0U && !blk_mods)) {
      cjs_list->oom = true;
      free(sh_bufs); free(blk_off); free(blk_mods); free(blk_cur);
      free(pairs); free(cand_names); free(vis); free(q); free(cjs_mods);
      return cjs_cnt;
    }
    if (cand_cnt > 0U) {
      for (uint32_t pi = 0; pi < pair_cnt; pi++) blk_off[pairs[pi].ci + 1U]++;
      for (uint32_t ci = 0; ci < cand_cnt; ci++) {
        blk_off[ci + 1U] += blk_off[ci];
        blk_cur[ci] = blk_off[ci];
      }
      for (uint32_t pi = 0; pi < pair_cnt; pi++) {
        blk_mods[blk_cur[pairs[pi].ci]++] = pairs[pi].mid;
      }
    }
    for (uint32_t ci = 0; ci < cand_cnt; ci++) {
      const char *en = cand_names[ci];
      memset(vis, 0, (size_t)n);
      for (uint32_t bi = blk_off[ci]; bi < blk_off[ci + 1U]; bi++) vis[blk_mods[bi]] = 2U;
      qh = 0; qt = 0;
      vis[mid] = 1U;
      q[qt++] = mid;
      while (qh < qt) {
        uint32_t cur = q[qh++];
        const bnd_mod_t *um = &g->mods[cur];
        for (uint32_t r = 0; r < um->req_count; r++) {
          const bnd_req_t *rq = &um->reqs[r];
          if (!rq->is_star_reexport || rq->ns_alias || rq->is_external || rq->target_mod < 0) continue;
          uint32_t tm = (uint32_t)rq->target_mod;
          if (vis[tm]) continue;
          vis[tm] = 1U;
          if (!g->mods[tm].is_cjs) q[qt++] = tm;
        }
      }
      for (uint32_t cj = 0; cj < cjs_cnt; cj++) {
        if (vis[cjs_mods[cj]] != 1U) {
          if (sh_bufs[cj].len == 0U) buf_cstr(&sh_bufs[cj], "{");
          else buf_cstr(&sh_bufs[cj], ",");
          tmt_min_buf_push(&sh_bufs[cj], '[');
          bnd_json_append_escaped(&sh_bufs[cj], (const uint8_t *)en, strlen(en));
          buf_cstr(&sh_bufs[cj], "]:1");
        }
      }
    }
    free(blk_off); free(blk_mods); free(blk_cur);
    for (uint32_t cj = 0; cj < cjs_cnt; cj++) {
      uint32_t tm = cjs_mods[cj];
      if (cj > 0U) buf_cstr(cjs_list, ", ");
      char cnb[192];
      int cl = snprintf(cnb, sizeof(cnb),
                        "[() => (typeof __require_m%u === 'function' && __require_m%u(3) ? __require_m%u(2) : null), ",
                        g->mods[tm].runtime_name_id, g->mods[tm].runtime_name_id, g->mods[tm].runtime_name_id);
      if (cl > 0 && (size_t)cl < sizeof(cnb)) {
        tmt_min_buf_append(cjs_list, (const uint8_t *)cnb, (size_t)cl);
        if (sh_bufs[cj].len > 0U) {
          buf_cstr(&sh_bufs[cj], "}");
          tmt_min_buf_append(cjs_list, sh_bufs[cj].data, sh_bufs[cj].len);
        } else {
          buf_cstr(cjs_list, "0");
        }
        buf_cstr(cjs_list, "]");
      }
      if (sh_bufs[cj].oom) cjs_list->oom = true;
      tmt_min_buf_free(&sh_bufs[cj]);
    }
    free(sh_bufs);
  }
  free(pairs);
  free(cand_names);
  free(vis);
  free(q);
  free(cjs_mods);
  return cjs_cnt;
}

static uint32_t emit_ext_star_ns_for_namespace(tmt_min_buf_t *decls, tmt_min_buf_t *list, tmt_min_buf_t *cjs_list,
                                               const bnd_graph_t *g, uint32_t mid, bool cjs, const char *cjs_req_fn,
                                               bnd_u64_set_t *chunk_declared, bool *out_has_internal_cjs) {
  if (out_has_internal_cjs) *out_has_internal_cjs = false;
  bool any_star = false;
  for (uint32_t r = 0; r < g->mods[mid].req_count && !any_star; r++) any_star = g->mods[mid].reqs[r].is_star_reexport;
  if (!any_star) return 0U;
  uint32_t n = g->mod_count;
  uint8_t *vis = (uint8_t *)calloc(n ? n : 1U, 1U);
  uint32_t *q = (uint32_t *)malloc((size_t)(n ? n : 1U) * sizeof(uint32_t));
  bnd_str_idx_map_t spec_map = { NULL, NULL, 0, 0 };
  bnd_str_idx_map_t cand_map = { NULL, NULL, 0, 0 };
  const char **cand_names = NULL;
  uint32_t cand_cnt = 0, cand_cap = 0;
  bnd_cand_mod_pair_t *pairs = NULL;
  uint32_t pair_cnt = 0, pair_cap = 0;
  const char **ext_specs = NULL;
  uint32_t *ext_mids = NULL;
  uint32_t *ext_reqs = NULL;
  uint32_t ext_count = 0, ext_cap = 0;
  uint32_t count = 0;
  if (!vis || !q) {
    decls->oom = true; list->oom = true;
  } else {
    uint32_t qh = 0, qt = 0;
    vis[mid] = 1U;
    q[qt++] = mid;
    while (qh < qt && !list->oom) {
      uint32_t umid = q[qh++];
      const bnd_mod_t *um = &g->mods[umid];
      if (umid != mid) {
        for (uint32_t e = 0; e < um->export_count; e++) {
          if (um->exports[e].is_star_synth) continue;
          const char *en = um->exports[e].exported_name;
          if (!en || strcmp(en, "default") == 0) continue;
          uint32_t ci = 0U;
          if (!bnd_str_idx_map_find(&cand_map, en, &ci)) {
            ci = cand_cnt;
            if (!bnd_str_idx_map_put(&cand_map, en, ci)) { list->oom = true; break; }
            if (cand_cnt >= cand_cap) {
              uint32_t nc = cand_cap ? cand_cap * 2U : 16U;
              const char **na = (const char **)realloc(cand_names, (size_t)nc * sizeof(const char *));
              if (!na) { list->oom = true; break; }
              cand_names = na; cand_cap = nc;
            }
            cand_names[cand_cnt++] = en;
          }
          if (pair_cnt >= pair_cap) {
            uint32_t nc = pair_cap ? pair_cap * 2U : 32U;
            bnd_cand_mod_pair_t *np = (bnd_cand_mod_pair_t *)realloc(pairs, (size_t)nc * sizeof(bnd_cand_mod_pair_t));
            if (!np) { list->oom = true; break; }
            pairs = np; pair_cap = nc;
          }
          pairs[pair_cnt++] = (bnd_cand_mod_pair_t){ ci, umid };
        }
      }
      for (uint32_t r = 0; r < um->req_count && !list->oom; r++) {
        const bnd_req_t *rq = &um->reqs[r];
        if (!rq->is_star_reexport || rq->ns_alias) continue;
        if (rq->is_external && rq->specifier) {
          if (bnd_str_idx_map_find(&spec_map, rq->specifier, NULL)) continue;
          if (!bnd_str_idx_map_put(&spec_map, rq->specifier, ext_count)) { decls->oom = true; list->oom = true; break; }
          if (ext_count >= ext_cap) {
            uint32_t nc = ext_cap ? ext_cap * 2U : 8U;
            const char **ns = (const char **)realloc(ext_specs, (size_t)nc * sizeof(const char *));
            uint32_t *nm = (uint32_t *)realloc(ext_mids, (size_t)nc * sizeof(uint32_t));
            uint32_t *nr = (uint32_t *)realloc(ext_reqs, (size_t)nc * sizeof(uint32_t));
            if (!ns || !nm || !nr) {
              if (ns) ext_specs = ns;
              if (nm) ext_mids = nm;
              if (nr) ext_reqs = nr;
              decls->oom = true; list->oom = true; break;
            }
            ext_specs = ns; ext_mids = nm; ext_reqs = nr; ext_cap = nc;
          }
          ext_specs[ext_count] = rq->specifier;
          ext_mids[ext_count] = umid;
          ext_reqs[ext_count] = r;
          ext_count++;
          count++;
        } else if (rq->target_mod >= 0 && !g->mods[rq->target_mod].is_cjs && !vis[rq->target_mod]) {
          vis[rq->target_mod] = 1U;
          q[qt++] = (uint32_t)rq->target_mod;
        }
      }
    }
    if (ext_count > 0U && !list->oom) {
      tmt_min_buf_t *sh_bufs = (tmt_min_buf_t *)calloc(ext_count, sizeof(tmt_min_buf_t));
      uint8_t *reached = (uint8_t *)malloc(ext_count);
      uint32_t *blk_off = (cand_cnt > 0U) ? (uint32_t *)calloc((size_t)cand_cnt + 1U, sizeof(uint32_t)) : NULL;
      uint32_t *blk_mods = (pair_cnt > 0U) ? (uint32_t *)malloc((size_t)pair_cnt * sizeof(uint32_t)) : NULL;
      uint32_t *blk_cur = (cand_cnt > 0U) ? (uint32_t *)malloc((size_t)cand_cnt * sizeof(uint32_t)) : NULL;
      if (!sh_bufs || !reached || (cand_cnt > 0U && (!blk_off || !blk_cur)) || (pair_cnt > 0U && !blk_mods)) {
        list->oom = true;
      } else {
        if (cand_cnt > 0U) {
          for (uint32_t pi = 0; pi < pair_cnt; pi++) blk_off[pairs[pi].ci + 1U]++;
          for (uint32_t ci = 0; ci < cand_cnt; ci++) {
            blk_off[ci + 1U] += blk_off[ci];
            blk_cur[ci] = blk_off[ci];
          }
          for (uint32_t pi = 0; pi < pair_cnt; pi++) {
            blk_mods[blk_cur[pairs[pi].ci]++] = pairs[pi].mid;
          }
        }
        for (uint32_t ci = 0; ci < cand_cnt; ci++) {
          const char *en = cand_names[ci];
          memset(vis, 0, (size_t)n);
          for (uint32_t bi = blk_off[ci]; bi < blk_off[ci + 1U]; bi++) vis[blk_mods[bi]] = 2U;
          memset(reached, 0, ext_count);
          qh = 0; qt = 0;
          vis[mid] = 1U;
          q[qt++] = mid;
          while (qh < qt) {
            uint32_t cur = q[qh++];
            const bnd_mod_t *um = &g->mods[cur];
            for (uint32_t r = 0; r < um->req_count; r++) {
              const bnd_req_t *rq = &um->reqs[r];
              if (!rq->is_star_reexport || rq->ns_alias) continue;
              if (rq->is_external && rq->specifier) {
                uint32_t ei = 0U;
                if (bnd_str_idx_map_find(&spec_map, rq->specifier, &ei)) reached[ei] = 1U;
              } else if (rq->target_mod >= 0 && !g->mods[rq->target_mod].is_cjs) {
                uint32_t tm = (uint32_t)rq->target_mod;
                if (vis[tm]) continue;
                vis[tm] = 1U;
                q[qt++] = tm;
              }
            }
          }
          for (uint32_t ei = 0; ei < ext_count; ei++) {
            if (!reached[ei]) {
              if (sh_bufs[ei].len == 0U) buf_cstr(&sh_bufs[ei], "{");
              else buf_cstr(&sh_bufs[ei], ",");
              tmt_min_buf_push(&sh_bufs[ei], '[');
              bnd_json_append_escaped(&sh_bufs[ei], (const uint8_t *)en, strlen(en));
              buf_cstr(&sh_bufs[ei], "]:1");
            }
          }
        }
        for (uint32_t ei = 0; ei < ext_count; ei++) {
          uint32_t umid = ext_mids[ei];
          uint32_t r = ext_reqs[ei];
          const bnd_mod_t *um = &g->mods[umid];
          const bnd_req_t *rq = &um->reqs[r];
          if (ei > 0U) buf_cstr(list, ", ");
          buf_cstr(list, "[");
          if (cjs) {
            buf_cstr(list, cjs_req_fn ? cjs_req_fn : "require");
            buf_cstr(list, "(");
            bnd_json_append_escaped(list, (const uint8_t *)rq->specifier, strlen(rq->specifier));
            buf_cstr(list, ")");
          } else {
            char nm[64];
            int nl = snprintf(nm, sizeof(nm), "__ext_nsx_m%u_%u", um->runtime_name_id, r);
            if (nl > 0 && (size_t)nl < sizeof(nm)) {
              tmt_min_buf_append(list, (const uint8_t *)nm, (size_t)nl);
              uint64_t nh = bnd_fnv1a((const uint8_t *)nm, (size_t)nl);
              if (!bnd_u64_set_has(chunk_declared, nh)) {
                if (!bnd_u64_set_add(chunk_declared, nh)) list->oom = true;
                buf_cstr(decls, "import * as ");
                tmt_min_buf_append(decls, (const uint8_t *)nm, (size_t)nl);
                buf_cstr(decls, " from ");
                bnd_json_append_escaped(decls, (const uint8_t *)rq->specifier, strlen(rq->specifier));
                emit_external_reexport_attrs(decls, um, rq);
                buf_cstr(decls, ";\n");
              }
            }
          }
          buf_cstr(list, ", ");
          if (sh_bufs[ei].len > 0U) {
            buf_cstr(&sh_bufs[ei], "}");
            tmt_min_buf_append(list, sh_bufs[ei].data, sh_bufs[ei].len);
          } else {
            buf_cstr(list, "0");
          }
          buf_cstr(list, "]");
          if (sh_bufs[ei].oom) list->oom = true;
          tmt_min_buf_free(&sh_bufs[ei]);
        }
      }
      free(blk_off); free(blk_mods); free(blk_cur);
      free(reached);
      free(sh_bufs);
    }
  }
  free(ext_specs); free(ext_mids); free(ext_reqs);
  free(pairs);
  free(cand_names);
  bnd_str_idx_map_free(&cand_map);
  bnd_str_idx_map_free(&spec_map);
  free(vis);
  free(q);
  count += emit_cjs_star_entries_all_paths(cjs_list, g, mid, out_has_internal_cjs);
  return count;
}

static void emit_external_reexport_attrs(tmt_min_buf_t *buf, const bnd_mod_t *em, const bnd_req_t *erq) {
  if (em->js && erq->spec_end < erq->end && erq->end <= em->js_len) {
    uint32_t attr_e = erq->end;
    while (attr_e > erq->spec_end && (em->js[attr_e - 1U] == ';' || em->js[attr_e - 1U] == ' ' ||
                                      em->js[attr_e - 1U] == '\t' || em->js[attr_e - 1U] == '\r' || em->js[attr_e - 1U] == '\n')) {
      attr_e--;
    }
    if (attr_e > erq->spec_end) {
      tmt_min_buf_append(buf, em->js + erq->spec_end, attr_e - erq->spec_end);
    }
  }
}

static void emit_ext_star_ns_name(tmt_min_buf_t *buf, const bnd_mod_t *em, uint32_t req_idx) {
  char nm[64];
  int nl = snprintf(nm, sizeof(nm), "__ext_star_m%u_%u", em->runtime_name_id, req_idx);
  if (nl > 0 && (size_t)nl < sizeof(nm)) tmt_min_buf_append(buf, (const uint8_t *)nm, (size_t)nl);
}

/* Bind the namespace of the external `export *` request `req_idx` when it is needed at runtime. Each binding is
 * emitted at its own statement so the external modules keep their evaluation order. */
static void emit_ext_star_ns_bindings(tmt_min_buf_t *buf, const bnd_mod_t *em, uint32_t mid, uint32_t req_idx, bool cjs, const char *req_fn) {
  (void)mid; /* the names take `em->runtime_name_id` */
  const bnd_req_t *rq = &em->reqs[req_idx];
  if (!rq->ext_star_ns || !rq->specifier) return;
  buf_cstr(buf, cjs ? "const " : "import * as ");
  emit_ext_star_ns_name(buf, em, req_idx);
  if (cjs) {
    buf_cstr(buf, " = ");
    buf_cstr(buf, req_fn ? req_fn : "require");
    buf_cstr(buf, "(");
    bnd_json_append_escaped(buf, (const uint8_t *)rq->specifier, strlen(rq->specifier));
    buf_cstr(buf, ");\n");
  } else {
    buf_cstr(buf, " from ");
    bnd_json_append_escaped(buf, (const uint8_t *)rq->specifier, strlen(rq->specifier));
    emit_external_reexport_attrs(buf, em, rq);
    buf_cstr(buf, ";\n");
  }
}

/* Pick each name imported through several external `export *` of module `em` from the namespace that provides
 * it (only known at runtime). Emitted with the last of those statements (the one starting at `stmt_start`), once
 * every namespace is bound. */
static void emit_ext_multi_star_decls(tmt_min_buf_t *buf, const bnd_mod_t *em, uint32_t mid, uint32_t stmt_start) {
  (void)mid;
  uint32_t last = UINT32_MAX;
  for (uint32_t r = 0; r < em->req_count; r++) if (em->reqs[r].ext_star_ns) last = r;
  if (last == UINT32_MAX || em->reqs[last].start != stmt_start) return;
  const char *sk_js = em->ext_star_same_keys_js;
  for (uint32_t d = 0; d < em->decl_count; d++) {
    const bnd_decl_t *dc = &em->decls[d];
    if (!dc->ext_multi_star || !dc->canonical_name) continue;
    const char *ename = NULL;
    for (uint32_t e = 0; e < em->export_count; e++) {
      if (em->exports[e].decl_idx == (int32_t)d) { ename = em->exports[e].exported_name; break; }
    }
    if (!ename) continue;
    /* Native ESM rejects a name that no `export *` target provides, and one that several distinct targets provide.
     * Store the providing namespace object so every consumer reads `f[n]` live rather than a stale snapshot. */
    buf_cstr(buf, "const ");
    buf_cstr(buf, dc->canonical_name);
    buf_cstr(buf, " = ((x, n, k) => { var f, c = 0, si = -1, sk = k && k[n]; for (var i = 0; i < x.length; i++) { var s = x[i]; if (s && (typeof s === \"object\" || typeof s === \"function\") && n in s) { if (!c++) { f = s; si = i; } "
                  "else if (f !== s && !(sk && sk.includes(si) && sk.includes(i))) throw new SyntaxError(\"The requested module contains conflicting star exports for name '\" + n + \"'\"); } } "
                  "if (!c) throw new SyntaxError(\"The requested module does not provide an export named '\" + n + \"'\"); "
                  "return f; })([");
    bool first = true;
    for (uint32_t r = 0; r < em->req_count; r++) {
      if (!em->reqs[r].ext_star_ns) continue;
      bool dup_spec = false;
      for (uint32_t pr = 0; pr < r; pr++) {
        if (em->reqs[pr].ext_star_ns && em->reqs[pr].specifier && em->reqs[r].specifier &&
            strcmp(em->reqs[pr].specifier, em->reqs[r].specifier) == 0) {
          dup_spec = true;
          break;
        }
      }
      if (dup_spec) continue;
      if (!first) buf_cstr(buf, ", ");
      first = false;
      emit_ext_star_ns_name(buf, em, r);
    }
    buf_cstr(buf, "], ");
    bnd_json_append_escaped(buf, (const uint8_t *)ename, strlen(ename));
    if (sk_js && sk_js[0]) {
      buf_cstr(buf, ", {");
      buf_cstr(buf, sk_js);
      buf_cstr(buf, "}");
    }
    buf_cstr(buf, ");\n");
  }
}

/* Globals and helpers that generated code reads by name at the top level: no top-level binding of the bundle may
 * take one of these names. */
/* Minify a chunk. The minifier fails only when out of memory or when the chunk is larger than it takes; either way
 * the build fails with that cause (an unminified chunk is not what was asked for). On failure returns a message for
 * the chunk `name` (or NULL when even that cannot be allocated) and leaves `*io` as it was. */
static bool bnd_minify_chunk(tmt_min_buf_t *io, const tmt_minify_opts_t *mopts, tmt_min_map_t *map, const char *name,
                             char **err) {
  *err = NULL;
  const char *cname = name ? name : "<chunk>";
  if (io->len > (size_t)TMT_MIN_MAX_SOURCE_SIZE) {
    size_t need = strlen(cname) + 128U;
    char *msg = (char *)malloc(need);
    if (msg) snprintf(msg, need, "Cannot minify chunk '%s': it is %zu bytes, more than the minifier takes (%u bytes)",
                      cname, io->len, (unsigned)TMT_MIN_MAX_SOURCE_SIZE);
    *err = msg;
    return false;
  }
  tmt_min_buf_t min_out;
  tmt_min_buf_init(&min_out);
  if (tmt_minify_js_mapped(io->data, (uint32_t)io->len, mopts, &min_out, map) && !min_out.oom && !(map && map->oom)) {
    tmt_min_buf_free(io);
    *io = min_out;
    return true;
  }
  tmt_min_buf_free(&min_out);
  size_t need = strlen(cname) + 64U;
  char *msg = (char *)malloc(need);
  if (msg) snprintf(msg, need, "Out of memory minifying chunk '%s'", cname);
  *err = msg;
  return false;
}

static const char *const bnd_builtin_reserved[] = {
  "Object", "Symbol", "Promise", "Reflect", "Proxy", "globalThis", "SyntaxError", "TypeError",
  "__esmNS", "__esmR", "__commonJS", "__toESM"
};

static bool bnd_is_builtin_reserved_n(_array const uint8_t *s, size_t len)
  _requires(s._length >= len)
  _ensures((len < 5U || len == 8U || len > 11U) ==> !return)
{
  switch (len) {
    case 5U:
      if (memcmp(s, "Proxy", 5U) == 0) return true;
      return false;
    case 6U:
      if (memcmp(s, "Object", 6U) == 0) return true;
      if (memcmp(s, "Symbol", 6U) == 0) return true;
      if (memcmp(s, "__esmR", 6U) == 0) return true;
      return false;
    case 7U:
      if (memcmp(s, "Promise", 7U) == 0) return true;
      if (memcmp(s, "Reflect", 7U) == 0) return true;
      if (memcmp(s, "__esmNS", 7U) == 0) return true;
      if (memcmp(s, "__toESM", 7U) == 0) return true;
      return false;
    case 9U:
      if (memcmp(s, "TypeError", 9U) == 0) return true;
      return false;
    case 10U:
      if (memcmp(s, "globalThis", 10U) == 0) return true;
      if (memcmp(s, "__commonJS", 10U) == 0) return true;
      return false;
    case 11U:
      if (memcmp(s, "SyntaxError", 11U) == 0) return true;
      return false;
    default:
      return false;
  }
}

static bool bnd_is_builtin_reserved(const char *name) {
  return bnd_is_builtin_reserved_n((const uint8_t *)name, strlen(name));
}

/* An external import statement of esm output. It is kept as written unless one of its bindings was renamed (its
 * local takes a name in `bnd_builtin_reserved`, see `cjs_imp_name`): then it is written again from its bindings,
 * `import { default as Object$1, "x" as y } from "ext"` and `import * as Symbol$1 from "ext"`, with the import
 * attributes and the rest of the statement after the specifier as written. */
static void emit_external_import_stmt_esm(tmt_min_buf_t *buf, const bnd_mod_t *m, const bnd_stmt_t *st) {
  int32_t req = -1;
  for (uint32_t r = 0; r < m->req_count; r++) {
    if (m->reqs[r].kind == BND_REQ_IMPORT && m->reqs[r].is_external && m->reqs[r].start == st->start) { req = (int32_t)r; break; }
  }
  bool renamed = false;
  for (uint32_t i = 0; req >= 0 && i < m->import_count; i++) {
    const bnd_import_binding_t *ib = &m->imports[i];
    if (ib->req_idx == (uint32_t)req && ib->local_name && ib->cjs_imp_name && strcmp(ib->cjs_imp_name, ib->local_name) != 0) renamed = true;
  }
  const bnd_req_t *rq = req >= 0 ? &m->reqs[req] : NULL;
  if (!renamed || !rq || rq->spec_end > st->end || rq->spec_start >= rq->spec_end) {
    tmt_min_buf_append(buf, m->js + st->start, st->end - st->start);
    tmt_min_buf_push(buf, '\n');
    return;
  }
  bool any_named = false;
  for (uint32_t i = 0; i < m->import_count; i++) {
    const bnd_import_binding_t *ib = &m->imports[i];
    if (ib->req_idx != (uint32_t)req || !ib->local_name || ib->is_namespace) continue;
    buf_cstr(buf, any_named ? ", " : "import { ");
    any_named = true;
    const char *imp = ib->is_default ? "default" : (ib->imported_name ? ib->imported_name : "default");
    bnd_json_append_escaped(buf, (const uint8_t *)imp, strlen(imp));
    buf_cstr(buf, " as ");
    buf_cstr(buf, ib->cjs_imp_name ? ib->cjs_imp_name : ib->local_name);
  }
  if (any_named) {
    buf_cstr(buf, " } from ");
    tmt_min_buf_append(buf, m->js + rq->spec_start, st->end - rq->spec_start);
    tmt_min_buf_push(buf, '\n');
  }
  for (uint32_t i = 0; i < m->import_count; i++) {
    const bnd_import_binding_t *ib = &m->imports[i];
    if (ib->req_idx != (uint32_t)req || !ib->local_name || !ib->is_namespace) continue;
    buf_cstr(buf, "import * as ");
    buf_cstr(buf, ib->cjs_imp_name ? ib->cjs_imp_name : ib->local_name);
    buf_cstr(buf, " from ");
    tmt_min_buf_append(buf, m->js + rq->spec_start, st->end - rq->spec_start);
    tmt_min_buf_push(buf, '\n');
  }
}

static void emit_external_reexport_stmt(tmt_min_buf_t *buf, const bnd_mod_t *em, uint32_t mid, uint32_t req_idx) {
  const bnd_req_t *erq = &em->reqs[req_idx];
  if (!erq->specifier) return;
  emit_ext_star_ns_bindings(buf, em, mid, req_idx, false, NULL);
  if (erq->ns_alias) {
    const char *cn = NULL;
    for (uint32_t e = 0; e < em->export_count; e++) {
      if (em->exports[e].reexport_req == (int32_t)req_idx && em->exports[e].decl_idx >= 0) {
        cn = em->decls[em->exports[e].decl_idx].canonical_name;
        break;
      }
    }
    if (cn) {
      buf_cstr(buf, "import * as ");
      buf_cstr(buf, cn);
      buf_cstr(buf, " from ");
      bnd_json_append_escaped(buf, (const uint8_t *)erq->specifier, strlen(erq->specifier));
      emit_external_reexport_attrs(buf, em, erq);
      buf_cstr(buf, ";\n");
      return;
    }
  }
  {
    bool any = false;
    for (uint32_t e = 0; e < em->export_count; e++) {
      const bnd_export_t *ex = &em->exports[e];
      if (ex->reexport_req != (int32_t)req_idx || ex->decl_idx < 0) continue;
      const char *cn = em->decls[ex->decl_idx].canonical_name;
      const char *imp = ex->reexport_imported;
      if (!cn || !imp) continue;
      if (!any) { buf_cstr(buf, "import { "); any = true; }
      else buf_cstr(buf, ", ");
      if (bnd_is_simple_ident(imp)) buf_cstr(buf, imp);
      else bnd_json_append_escaped(buf, (const uint8_t *)imp, strlen(imp));
      if (strcmp(imp, cn) != 0) {
        buf_cstr(buf, " as ");
        buf_cstr(buf, cn);
      }
    }
    if (any) {
      buf_cstr(buf, " } from ");
      bnd_json_append_escaped(buf, (const uint8_t *)erq->specifier, strlen(erq->specifier));
      emit_external_reexport_attrs(buf, em, erq);
      buf_cstr(buf, ";\n");
      return;
    }
  }
  buf_cstr(buf, "import ");
  bnd_json_append_escaped(buf, (const uint8_t *)erq->specifier, strlen(erq->specifier));
  emit_external_reexport_attrs(buf, em, erq);
  buf_cstr(buf, ";\n");
}

typedef struct {
  bnd_graph_t *g;
  const char *const *chunk_file_names; /* for dynamic import rewriting */
  const int32_t *mod_to_chunk;
  bool splitting;
  const uint8_t *lazy_mods;
  bool want_sm;
  bool hoist_split_ext_imports;
  const int32_t *facade_of_mod; /* per module: entry chunk that runs a CommonJS wrapper defined elsewhere, or -1 */
  bool is_cjs_output;
  const bnd_chunk_plan_t *cplans;
  const char *val_helper_name;
  const char *write_trap_name;
  const char *ext_snap_name;
  const int32_t *stub_of_mod;
  const char *args_read;
  const char *args_helper;
  bool esm_in_function;          /* cjs/iife: ES module code runs inside a function that has `arguments` */
  uint32_t cplan_count;
  bool hoisted_eager_cjs;
} emit_ctx_t;

/* CommonJS output runs inside Node's module function, whose `arguments` hides the global one, so a
 * fixed global reader is compiled on first use (indirect eval runs in the global scope); hosts which
 * disable string compilation use the reader supplied by the output format. IIFE output never uses
 * this: it passes SCRIPT_ARGS from the script's top level instead. */
static const char *const ARGS_READER =
  "(fallback => { let read; return soft => { if (!read) { try {"
  " read = (0, eval)('soft => soft ? typeof arguments : arguments');"
  " } catch { read = fallback; } } return read(soft); }; })";
static const char *const SCRIPT_ARGS = "(soft => soft ? typeof arguments : arguments)";

static void bnd_pick_hfn_name(const bnd_mod_t *m, uint32_t di, char *out, size_t out_cap) {
  for (uint32_t salt = 0; salt < 10000U; salt++) {
    int l = (salt == 0U)
      ? snprintf(out, out_cap, "__hfn_%u", di)
      : snprintf(out, out_cap, "__hfn_%u_%u", di, salt);
    if (l <= 0 || (size_t)l >= out_cap) { out[0] = '\0'; return; }
    /* Apart from every identifier of the bundle (an import of this module reads another module's name) and from
     * any text of this module (a direct `eval` reads names from strings). */
    if (m->hn && m->hn->src_names && bnd_u64_set_has(m->hn->src_names, bnd_fnv1a_cstr(out))) continue;
    if (!m->js || strstr((const char *)m->js, out) == NULL) return;
  }
}

static bool bnd_is_js_reserved_n(_array const uint8_t *s, size_t len)
  _requires(s._length >= len)
  _ensures((len < 2U || len > 10U) ==> !return)
{
  switch (len) {
    case 2U:
      if (memcmp(s, "do", 2U) == 0) return true;
      if (memcmp(s, "if", 2U) == 0) return true;
      if (memcmp(s, "in", 2U) == 0) return true;
      return false;
    case 3U:
      if (memcmp(s, "for", 3U) == 0) return true;
      if (memcmp(s, "let", 3U) == 0) return true;
      if (memcmp(s, "new", 3U) == 0) return true;
      if (memcmp(s, "try", 3U) == 0) return true;
      if (memcmp(s, "var", 3U) == 0) return true;
      return false;
    case 4U:
      if (memcmp(s, "case", 4U) == 0) return true;
      if (memcmp(s, "else", 4U) == 0) return true;
      if (memcmp(s, "enum", 4U) == 0) return true;
      if (memcmp(s, "eval", 4U) == 0) return true;
      if (memcmp(s, "null", 4U) == 0) return true;
      if (memcmp(s, "this", 4U) == 0) return true;
      if (memcmp(s, "true", 4U) == 0) return true;
      if (memcmp(s, "void", 4U) == 0) return true;
      if (memcmp(s, "with", 4U) == 0) return true;
      return false;
    case 5U:
      if (memcmp(s, "await", 5U) == 0) return true;
      if (memcmp(s, "break", 5U) == 0) return true;
      if (memcmp(s, "catch", 5U) == 0) return true;
      if (memcmp(s, "class", 5U) == 0) return true;
      if (memcmp(s, "const", 5U) == 0) return true;
      if (memcmp(s, "false", 5U) == 0) return true;
      if (memcmp(s, "super", 5U) == 0) return true;
      if (memcmp(s, "throw", 5U) == 0) return true;
      if (memcmp(s, "while", 5U) == 0) return true;
      if (memcmp(s, "yield", 5U) == 0) return true;
      return false;
    case 6U:
      if (memcmp(s, "delete", 6U) == 0) return true;
      if (memcmp(s, "export", 6U) == 0) return true;
      if (memcmp(s, "import", 6U) == 0) return true;
      if (memcmp(s, "module", 6U) == 0) return true;
      if (memcmp(s, "public", 6U) == 0) return true;
      if (memcmp(s, "return", 6U) == 0) return true;
      if (memcmp(s, "static", 6U) == 0) return true;
      if (memcmp(s, "switch", 6U) == 0) return true;
      if (memcmp(s, "typeof", 6U) == 0) return true;
      return false;
    case 7U:
      if (memcmp(s, "default", 7U) == 0) return true;
      if (memcmp(s, "exports", 7U) == 0) return true;
      if (memcmp(s, "extends", 7U) == 0) return true;
      if (memcmp(s, "finally", 7U) == 0) return true;
      if (memcmp(s, "package", 7U) == 0) return true;
      if (memcmp(s, "private", 7U) == 0) return true;
      if (memcmp(s, "require", 7U) == 0) return true;
      return false;
    case 8U:
      if (memcmp(s, "continue", 8U) == 0) return true;
      if (memcmp(s, "debugger", 8U) == 0) return true;
      if (memcmp(s, "function", 8U) == 0) return true;
      return false;
    case 9U:
      if (memcmp(s, "arguments", 9U) == 0) return true;
      if (memcmp(s, "interface", 9U) == 0) return true;
      if (memcmp(s, "protected", 9U) == 0) return true;
      return false;
    case 10U:
      if (memcmp(s, "implements", 10U) == 0) return true;
      if (memcmp(s, "instanceof", 10U) == 0) return true;
      return false;
    default:
      return false;
  }
}

static bool bnd_is_js_reserved(const char *s) {
  return bnd_is_js_reserved_n((const uint8_t *)s, strlen(s));
}

static void emit_ext_reexp_cjs_holder(tmt_min_buf_t *buf, const bnd_mod_t *em, uint32_t mid, uint32_t req_idx) {
  if (em && req_idx < em->req_count && em->reqs[req_idx].ext_reexp_holder) {
    buf_cstr(buf, em->reqs[req_idx].ext_reexp_holder);
    return;
  }
  char nm[64];
  int nl = snprintf(nm, sizeof(nm), "__ext_reexp_m%u_%u", mid, req_idx);
  if (nl > 0 && (size_t)nl < sizeof(nm)) tmt_min_buf_append(buf, (const uint8_t *)nm, (size_t)nl);
}

/* Expression reading export `imp` of the `require()`d external module held for request `req_idx`.
 * `default` follows the usual interop: the `default` member of an ES module (namespace object or `__esModule`),
 * otherwise `module.exports` itself. Reading through the holder keeps the value live. */
static void emit_ext_reexp_cjs_read(tmt_min_buf_t *buf, const bnd_mod_t *em, uint32_t mid, uint32_t req_idx, const char *imp, bool is_ns) {
  if (is_ns) {
    if (em) {
      for (uint32_t ii = 0; ii < em->import_count; ii++) {
        const bnd_import_binding_t *ib = &em->imports[ii];
        if (ib->req_idx == req_idx && ib->is_namespace && ib->local_name) {
          buf_cstr(buf, ib->cjs_imp_name ? ib->cjs_imp_name : ib->local_name);
          return;
        }
      }
    }
    emit_ext_reexp_cjs_holder(buf, em, mid, req_idx);
    return;
  }
  if (strcmp(imp, "default") == 0) {
    buf_cstr(buf, "(");
    emit_ext_reexp_cjs_holder(buf, em, mid, req_idx);
    buf_cstr(buf, " && (");
    emit_ext_reexp_cjs_holder(buf, em, mid, req_idx);
    buf_cstr(buf, "[Symbol.toStringTag] === \"Module\" || ");
    emit_ext_reexp_cjs_holder(buf, em, mid, req_idx);
    buf_cstr(buf, ".__esModule) ? ");
    emit_ext_reexp_cjs_holder(buf, em, mid, req_idx);
    buf_cstr(buf, ".default : ");
    emit_ext_reexp_cjs_holder(buf, em, mid, req_idx);
    buf_cstr(buf, ")");
    return;
  }
  buf_cstr(buf, "(");
  emit_ext_reexp_cjs_holder(buf, em, mid, req_idx);
  buf_cstr(buf, " != null ? ");
  emit_ext_reexp_cjs_holder(buf, em, mid, req_idx);
  buf_cstr(buf, "[");
  bnd_json_append_escaped(buf, (const uint8_t *)imp, strlen(imp));
  buf_cstr(buf, "] : void 0)");
}

/* Export entry of `em` that re-exports a named binding of an external module through declaration `decl_idx` (O(1)) */
static const bnd_export_t *bnd_find_ext_named_reexport(const bnd_mod_t *em, int32_t decl_idx) {
  if (decl_idx < 0 || (uint32_t)decl_idx >= em->decl_count) return NULL;
  uint32_t e1 = em->decls[decl_idx].ext_reexport_idx_plus1;
  if (e1 == 0U || e1 - 1U >= em->export_count) return NULL;
  const bnd_export_t *ex = &em->exports[e1 - 1U];
  if (ex->reexport_req < 0 || !ex->reexport_imported) return NULL;
  const bnd_req_t *rq = &em->reqs[ex->reexport_req];
  return (rq->is_external && !rq->ns_alias) ? ex : NULL;
}

static void emit_external_reexport_cjs(tmt_min_buf_t *buf, const bnd_mod_t *em, uint32_t mid, uint32_t req_idx,
                                       const char *req_fn, const char *ext_snap_fn) {
  const bnd_req_t *erq = &em->reqs[req_idx];
  if (!erq->specifier) return;
  if (!req_fn) req_fn = "require";
  emit_ext_star_ns_bindings(buf, em, mid, req_idx, true, req_fn);
  if (erq->ns_alias) {
    const char *cn = NULL;
    for (uint32_t e = 0; e < em->export_count; e++) {
      if (em->exports[e].reexport_req == (int32_t)req_idx && em->exports[e].decl_idx >= 0) {
        cn = em->decls[em->exports[e].decl_idx].canonical_name;
        break;
      }
    }
    if (cn) {
      const char *ns_key = erq->ext_ns_canon_spec ? erq->ext_ns_canon_spec : erq->specifier;
      buf_cstr(buf, "const ");
      buf_cstr(buf, cn);
      bnd_rt(buf, em->hn, " = __esmNS.x(");
      buf_cstr(buf, req_fn);
      buf_cstr(buf, "(");
      bnd_json_append_escaped(buf, (const uint8_t *)erq->specifier, strlen(erq->specifier));
      buf_cstr(buf, "), ");
      bnd_json_append_escaped(buf, (const uint8_t *)ns_key, strlen(ns_key));
      buf_cstr(buf, ");\n");
      return;
    }
  }
  /* Hold the module object; for plain CommonJS externals, snapshot own data properties at `require()` time
   * while forwarding getters lazily and keeping external ES modules (`Module`) live. */
  if (cjs_ext_reexport_needs_snap(em, req_idx)) {
    buf_cstr(buf, "const ");
    emit_ext_reexp_cjs_holder(buf, em, mid, req_idx);
    buf_cstr(buf, " = ");
    buf_cstr(buf, ext_snap_fn ? ext_snap_fn : "__extSnap");
    buf_cstr(buf, "(");
    buf_cstr(buf, req_fn);
    buf_cstr(buf, "(");
    bnd_json_append_escaped(buf, (const uint8_t *)erq->specifier, strlen(erq->specifier));
    buf_cstr(buf, "), [");
    bool first_prop = true;
    for (uint32_t e = 0; e < em->export_count; e++) {
      const bnd_export_t *ex = &em->exports[e];
      if (ex->reexport_req != (int32_t)req_idx || ex->decl_idx < 0 || ex->is_ns_reexport) continue;
      if (!em->decls[ex->decl_idx].canonical_name || !ex->reexport_imported) continue;
      const char *ip = ex->reexport_imported;
      if (strcmp(ip, "default") == 0) continue;
      bool dup_prop = false;
      for (uint32_t pe = 0; pe < e; pe++) {
        const bnd_export_t *pex = &em->exports[pe];
        if (pex->reexport_req != (int32_t)req_idx || pex->decl_idx < 0 || pex->is_ns_reexport) continue;
        if (!em->decls[pex->decl_idx].canonical_name || !pex->reexport_imported) continue;
        if (strcmp(pex->reexport_imported, ip) == 0) { dup_prop = true; break; }
      }
      if (dup_prop) continue;
      if (!first_prop) buf_cstr(buf, ", ");
      bnd_json_append_escaped(buf, (const uint8_t *)ip, strlen(ip));
      first_prop = false;
    }
    buf_cstr(buf, "]);\n");
    return;
  }
  buf_cstr(buf, req_fn);
  buf_cstr(buf, "(");
  bnd_json_append_escaped(buf, (const uint8_t *)erq->specifier, strlen(erq->specifier));
  buf_cstr(buf, ");\n");
}

static bool bnd_is_regex_prefix_kw(_array const uint8_t *js, uint32_t s, uint32_t l)
  _requires(s <= js._length && l <= js._length - s)
  _ensures((l < 2U || l == 7U || l == 9U || l > 10U) ==> !return)
{
  switch (l) {
    case 2U:
      if (memcmp(js + s, "in", 2U) == 0) return true;
      if (memcmp(js + s, "of", 2U) == 0) return true;
      if (memcmp(js + s, "do", 2U) == 0) return true;
      return false;
    case 3U:
      if (memcmp(js + s, "new", 3U) == 0) return true;
      return false;
    case 4U:
      if (memcmp(js + s, "void", 4U) == 0) return true;
      if (memcmp(js + s, "case", 4U) == 0) return true;
      if (memcmp(js + s, "else", 4U) == 0) return true;
      return false;
    case 5U:
      if (memcmp(js + s, "throw", 5U) == 0) return true;
      if (memcmp(js + s, "await", 5U) == 0) return true;
      if (memcmp(js + s, "yield", 5U) == 0) return true;
      if (memcmp(js + s, "class", 5U) == 0) return true;
      return false;
    case 6U:
      if (memcmp(js + s, "return", 6U) == 0) return true;
      if (memcmp(js + s, "typeof", 6U) == 0) return true;
      if (memcmp(js + s, "delete", 6U) == 0) return true;
      return false;
    case 8U:
      if (memcmp(js + s, "function", 8U) == 0) return true;
      return false;
    case 10U:
      if (memcmp(js + s, "instanceof", 10U) == 0) return true;
      return false;
    default:
      return false;
  }
}

/* End of the identifier starting at `p`, including `\u{...}` code point escapes */
static inline uint32_t bnd_id_end(_array const uint8_t *js, uint32_t p, uint32_t limit)
  _requires(js._length == limit && p <= limit)
  _ensures(return >= p && return <= limit)
{
  uint32_t cur = p;
  while (cur < limit)
    _invariant(_live(cur) && cur >= p && cur <= limit && js._length == limit)
    _decreases(limit - cur)
  {
    if (js[cur] == '\\' && limit - cur > 2U && js[cur + 1U] == 'u' && js[cur + 2U] == '{') {
      cur += 3U;
      while (cur < limit && js[cur] != '}')
        _invariant(_live(cur) && cur >= p && cur <= limit && js._length == limit)
        _decreases(limit - cur)
      {
        cur++;
      }
      if (cur < limit) cur++;
      continue;
    }
    if (js[cur] >= 0x80U && bnd_uni_ws_len(js, limit, cur, NULL) > 0U) break;
    if (!bnd_is_id_byte(js[cur])) break;
    cur++;
  }
  return cur;
}

/* `{` after these keywords opens a statement/class body, never an object literal */
static inline bool bnd_is_block_prefix_kw(_array const uint8_t *js, uint32_t s, uint32_t l)
  _requires(s <= js._length && l <= js._length - s)
  _ensures((l != 2U && l != 3U && l != 4U && l != 5U && l != 7U) ==> !return)
{
  switch (l) {
    case 2U: if (memcmp(js + s, "do", 2U) == 0) return true; return false;
    case 3U: if (memcmp(js + s, "try", 3U) == 0) return true; return false;
    case 4U: if (memcmp(js + s, "else", 4U) == 0) return true; return false;
    case 5U: if (memcmp(js + s, "class", 5U) == 0) return true; return false;
    case 7U: if (memcmp(js + s, "finally", 7U) == 0) return true; return false;
    default: return false;
  }
}

/* Skip balanced delimiters (`()`, `[]`, `{}`) starting at `pos` inside `[0, limit)`.
 * Handles strings, template literal `${...}` interpolations (bounded recursion), comments,
 * control-condition `)` (`if (x) /}/`), and regex literals (`/}/`). */
static uint32_t bnd_skip_balanced_rec(const uint8_t *js, uint32_t limit, uint32_t pos, uint8_t open_ch, uint8_t close_ch, uint32_t rec_depth, bool expr_ctx) {
  if (pos >= limit || js[pos] != open_ch || rec_depth > 128U) return limit;
  uint32_t d = 1U;
  uint32_t p = pos + 1U;
  bool prev_can_div = false;
  bool prev_was_dot = false;
  bool prev_is_ctrl_cond_kw = false;
  uint32_t paren_d = 0U;
  uint8_t paren_is_ctrl[128];
  /* Last significant token: a punctuator byte, 'i' = operand, 'k' = operator-like keyword (`return`, `typeof`),
   * 'e' = block-prefix keyword, 'c' = `)` of a control header, 'A' = `=>`. Decides whether `{` opens an object
   * literal, so that the matching `}` is an operand end (`{ valueOf() {} } / 2` is a division). */
  uint8_t prev_sig = (open_ch == '{' && expr_ctx) ? (uint8_t)'(' : open_ch;
  bool top_is_expr = (open_ch != '{') || expr_ctx;
  uint32_t brace_d = 0U;
  uint8_t brace_is_obj[128];
  /* Pending conditional `?` per brace level, so the `:` of `a ? b : {…}` is told apart from a label / `case` */
  uint8_t tern_pending[129];
  tern_pending[0] = 0U;
  while (p < limit && d > 0U) {
    uint8_t c = js[p];
    if (c == ' ' || c == '\t' || c == '\r' || c == '\n') { p++; continue; }
    if (c >= 0x80U) {
      uint32_t wl = bnd_uni_ws_len(js, limit, p, NULL);
      if (wl) { p += wl; continue; }
    }
    if (c == '"' || c == '\'' || c == '`') {
      uint8_t q = c; p++;
      while (p < limit && js[p] != q) {
        if (js[p] == '\\' && p + 1U < limit) p += 2U;
        else if (q == '`' && js[p] == '$' && p + 1U < limit && js[p + 1U] == '{') {
          p = bnd_skip_balanced_rec(js, limit, p + 1U, '{', '}', rec_depth + 1U, true);
        } else p++;
      }
      if (p < limit) p++;
      prev_can_div = true;
      prev_was_dot = false;
      prev_is_ctrl_cond_kw = false;
      prev_sig = 'i';
      continue;
    }
    if (c == '/' && p + 1U < limit && js[p + 1U] == '/') {
      p += 2U;
      while (p < limit && js[p] != '\n' && js[p] != '\r') p++;
      continue;
    }
    if (c == '/' && p + 1U < limit && js[p + 1U] == '*') {
      p += 2U;
      while (p + 1U < limit && !(js[p] == '*' && js[p + 1U] == '/')) p++;
      p = (p + 1U < limit) ? (p + 2U) : limit;
      continue;
    }
    if (c == '/' && !prev_can_div) {
      p = bnd_skip_regex_literal(js, limit, p);
      prev_can_div = true;
      prev_was_dot = false;
      prev_is_ctrl_cond_kw = false;
      prev_sig = 'i';
      continue;
    }
    if ((c == '+' || c == '-') && p + 1U < limit && js[p + 1U] == c) {
      /* Preserve `prev_can_div`: postfix `v++` can be followed by `/`, prefix `++v` cannot */
      p += 2U;
      prev_was_dot = false;
      prev_is_ctrl_cond_kw = false;
      continue;
    }
    if (c == '(') {
      if (paren_d < 128U) paren_is_ctrl[paren_d] = prev_is_ctrl_cond_kw ? 1U : 0U;
      paren_d++;
      if (c == open_ch) d++;
      prev_can_div = false;
      prev_was_dot = false;
      prev_is_ctrl_cond_kw = false;
      prev_sig = '(';
      p++;
      continue;
    }
    if (c == ')') {
      bool was_ctrl = false;
      if (paren_d > 0U) {
        paren_d--;
        if (paren_d < 128U) was_ctrl = (paren_is_ctrl[paren_d] != 0U);
      }
      if (c == close_ch) d--;
      prev_can_div = !was_ctrl;
      prev_was_dot = false;
      prev_is_ctrl_cond_kw = false;
      prev_sig = was_ctrl ? 'c' : ')';
      p++;
      continue;
    }
    if (c == '{') {
      bool is_obj;
      switch (prev_sig) {
        case '(': case ',': case '=': case '[': case '?': case '!': case '&': case '|': case '+': case '-':
        case '*': case '/': case '%': case '<': case '>': case '~': case '^': case '.': case 'k':
          is_obj = true;
          break;
        case 'T': /* `:` of a conditional expression */
          is_obj = true;
          break;
        case ':':
          /* Property value inside an object literal; label or `case` inside a block */
          is_obj = brace_d > 0U ? (brace_d <= 128U && brace_is_obj[brace_d - 1U] != 0U) : top_is_expr;
          break;
        default:
          is_obj = false;
          break;
      }
      if (brace_d < 128U) brace_is_obj[brace_d] = is_obj ? 1U : 0U;
      brace_d++;
      if (brace_d <= 128U) tern_pending[brace_d] = 0U;
      if (c == open_ch) d++;
      prev_can_div = false; prev_was_dot = false; prev_is_ctrl_cond_kw = false; prev_sig = '{';
      p++;
      continue;
    }
    if (c == '}') {
      bool was_obj = false;
      if (brace_d > 0U) {
        brace_d--;
        if (brace_d < 128U) was_obj = brace_is_obj[brace_d] != 0U;
      }
      if (c == close_ch) d--;
      prev_can_div = was_obj; prev_was_dot = false; prev_is_ctrl_cond_kw = false; prev_sig = was_obj ? 'i' : '}';
      p++;
      continue;
    }
    if (c == open_ch) { d++; prev_can_div = false; prev_was_dot = false; prev_is_ctrl_cond_kw = false; prev_sig = c; p++; continue; }
    if (c == close_ch) { d--; prev_can_div = true; prev_was_dot = false; prev_is_ctrl_cond_kw = false; prev_sig = 'i'; p++; continue; }
    if (c == '[') { prev_can_div = false; prev_was_dot = false; prev_is_ctrl_cond_kw = false; prev_sig = '['; p++; continue; }
    if (c == ']') { prev_can_div = true; prev_was_dot = false; prev_is_ctrl_cond_kw = false; prev_sig = 'i'; p++; continue; }
    if (c == '=' && p + 1U < limit && js[p + 1U] == '>') {
      prev_can_div = false; prev_was_dot = false; prev_is_ctrl_cond_kw = false; prev_sig = 'A';
      p += 2U;
      continue;
    }
    if (bnd_is_id_start_byte(c)) {
      uint32_t s = p;
      p = bnd_id_end(js, p, limit);
      uint32_t l = p - s;
      if (prev_is_ctrl_cond_kw && !prev_was_dot && l == 5U && memcmp(js + s, "await", 5U) == 0) {
        /* Keep `prev_is_ctrl_cond_kw` across `for await (...)` */
      } else {
        prev_is_ctrl_cond_kw = !prev_was_dot &&
                               ((l == 2U && memcmp(js + s, "if", 2U) == 0) ||
                                (l == 3U && memcmp(js + s, "for", 3U) == 0) ||
                                (l == 4U && memcmp(js + s, "with", 4U) == 0) ||
                                (l == 5U && memcmp(js + s, "while", 5U) == 0));
      }
      prev_can_div = prev_was_dot || !bnd_is_regex_prefix_kw(js, s, l);
      prev_sig = prev_can_div ? 'i' : (bnd_is_block_prefix_kw(js, s, l) ? 'e' : 'k');
      prev_was_dot = false;
      continue;
    }
    if (c >= '0' && c <= '9') {
      while (p < limit && ((js[p] >= '0' && js[p] <= '9') || js[p] == '.' || js[p] == '_' ||
                           (js[p] >= 'a' && js[p] <= 'z') || (js[p] >= 'A' && js[p] <= 'Z'))) p++;
      prev_can_div = true;
      prev_was_dot = false;
      prev_is_ctrl_cond_kw = false;
      prev_sig = 'i';
      continue;
    }
    prev_sig = c;
    {
      uint32_t lvl = brace_d <= 128U ? brace_d : 128U;
      if (c == '?') {
        if (p + 1U < limit && (js[p + 1U] == '?' || (js[p + 1U] == '.' && !(p + 2U < limit && js[p + 2U] >= '0' && js[p + 2U] <= '9')))) {
          /* `??` / `?.` are not conditional operators */
          prev_was_dot = (js[p + 1U] == '.');
          prev_can_div = false;
          prev_is_ctrl_cond_kw = false;
          p += 2U;
          continue;
        }
        if (tern_pending[lvl] < 255U) tern_pending[lvl]++;
      } else if (c == ':' && tern_pending[lvl] > 0U) {
        tern_pending[lvl]--;
        prev_sig = 'T';
      }
    }
    prev_was_dot = (c == '.' && !(p + 1U < limit && js[p + 1U] == '.'));
    prev_can_div = false;
    prev_is_ctrl_cond_kw = false;
    p++;
  }
  return (d == 0U) ? p : limit;
}

static uint32_t bnd_skip_balanced(const uint8_t *js, uint32_t limit, uint32_t pos, uint8_t open_ch, uint8_t close_ch) {
  return bnd_skip_balanced_rec(js, limit, pos, open_ch, close_ch, 0U, false);
}

/* Skip a template literal substitution `${ expr }` starting at its `{` (the contents are an expression) */
static uint32_t bnd_skip_template_subst(const uint8_t *js, uint32_t limit, uint32_t pos) {
  return bnd_skip_balanced_rec(js, limit, pos, '{', '}', 0U, true);
}

/* Scan the end of a concise arrow expression body (`(...) => expr` / `x => expr`), skipping strings,
 * templates, comments, regex literals (`/a,b/`), ternary `:` at depth 0, balanced delimiters, and ASI newlines! */
static uint32_t bnd_skip_arrow_expr_body(const uint8_t *js, uint32_t stmt_end, uint32_t body) {
  if (body < stmt_end && js[body] == '{') return bnd_skip_balanced(js, stmt_end, body, '{', '}');
  uint32_t p = body, pd = 0, bd = 0, cd = 0, qdep = 0;
  uint32_t last_tok_end = body;
  bool prev_can_div = false;
  bool prev_was_dot = false;
  bool saw_newline = false;
  /* `function`/`class` keywords at depth 0 whose body `{` has not been consumed yet: a line break before that body
   * never ends the expression (`() => function ()\n{ ... }`, `() => class extends Base\n{ ... }`). */
  uint32_t pending_bodies = 0;
  while (p < stmt_end) {
    uint8_t c = js[p];
    if (c == ' ' || c == '\t') { p++; continue; }
    if (c == '\r' || c == '\n') { saw_newline = true; p++; continue; }
    if (c == 0xE2U && p + 2U < stmt_end && js[p + 1U] == 0x80U && (js[p + 2U] == 0xA8U || js[p + 2U] == 0xA9U)) {
      saw_newline = true; p += 3U; continue;
    }
    if (c >= 0x80U) {
      uint32_t wl = bnd_uni_ws_len(js, stmt_end, p, NULL);
      if (wl) { p += wl; continue; }
    }
    if (c == '/' && p + 1U < stmt_end && js[p + 1U] == '/') {
      p += 2U;
      while (p < stmt_end && js[p] != '\n' && js[p] != '\r') {
        if (js[p] == 0xE2U && p + 2U < stmt_end && js[p + 1U] == 0x80U &&
            (js[p + 2U] == 0xA8U || js[p + 2U] == 0xA9U)) break;
        p++;
      }
      continue;
    }
    if (c == '/' && p + 1U < stmt_end && js[p + 1U] == '*') {
      p += 2U;
      while (p + 1U < stmt_end && !(js[p] == '*' && js[p + 1U] == '/')) {
        if (js[p] == '\n' || js[p] == '\r') saw_newline = true;
        else if (js[p] == 0xE2U && p + 2U < stmt_end && js[p + 1U] == 0x80U &&
                 (js[p + 2U] == 0xA8U || js[p + 2U] == 0xA9U)) { saw_newline = true; p += 2U; }
        p++;
      }
      p = (p + 1U < stmt_end) ? (p + 2U) : stmt_end;
      continue;
    }
    /* ASI check at depth 0 after a complete expression followed by a line terminator */
    if (pd == 0 && bd == 0 && cd == 0 && saw_newline && prev_can_div && pending_bodies == 0U) {
      bool continues = false;
      if (c == '.' && !(p + 2U < stmt_end && js[p + 1U] == '.' && js[p + 2U] == '.')) continues = true;
      else if (c == '(' || c == '[' || c == '`' || c == '?' || c == ':' || c == '*' || c == '/' || c == '%' ||
               c == '&' || c == '|' || c == '^' || c == '<' || c == '>' || c == '=') continues = true;
      else if ((c == '+' || c == '-') && !(p + 1U < stmt_end && js[p + 1U] == c)) continues = true;
      else if (c == '!' && p + 1U < stmt_end && js[p + 1U] == '=') continues = true;
      else if (bnd_is_id_start_byte(c)) {
        uint32_t ie = p;
        ie = bnd_id_end(js, ie, stmt_end);
        uint32_t il = ie - p;
        if ((il == 2U && memcmp(js + p, "in", 2U) == 0) || (il == 10U && memcmp(js + p, "instanceof", 10U) == 0)) {
          continues = true;
        }
      }
      if (!continues) return last_tok_end;
    }
    saw_newline = false;
    if (c == '"' || c == '\'' || c == '`') {
      uint8_t qc = c; p++;
      while (p < stmt_end && js[p] != qc) {
        if (js[p] == '\\' && p + 1U < stmt_end) p += 2U;
        else if (qc == '`' && js[p] == '$' && p + 1U < stmt_end && js[p + 1U] == '{') {
          p = bnd_skip_template_subst(js, stmt_end, p + 1U);
        } else p++;
      }
      if (p < stmt_end) p++;
      prev_can_div = true;
      prev_was_dot = false;
      last_tok_end = p;
      continue;
    }
    if (c == '/' && !prev_can_div) {
      p = bnd_skip_regex_literal(js, stmt_end, p);
      prev_can_div = true;
      prev_was_dot = false;
      last_tok_end = p;
      continue;
    }
    if ((c == '+' || c == '-') && p + 1U < stmt_end && js[p + 1U] == c) {
      /* Postfix `v++` keeps `prev_can_div = true` so `v++ / 2` is division, not regex! */
      p += 2U;
      prev_was_dot = false;
      last_tok_end = p;
      continue;
    }
    if (c == '?') {
      /* `a ?.5 : b` is a conditional with the number `.5`, not optional chaining */
      if (p + 1U < stmt_end && (js[p + 1U] == '?' ||
                                (js[p + 1U] == '.' && !(p + 2U < stmt_end && js[p + 2U] >= '0' && js[p + 2U] <= '9')))) {
        prev_was_dot = (js[p + 1U] == '.');
        p += 2U;
        prev_can_div = false;
        last_tok_end = p;
        continue;
      }
      if (pd == 0 && bd == 0 && cd == 0) qdep++;
      prev_can_div = false;
      prev_was_dot = false;
      p++;
      last_tok_end = p;
      continue;
    }
    if (pd == 0 && bd == 0 && cd == 0) {
      if (c == ',' || c == ';' || c == ')' || c == ']' || c == '}') break;
      if (c == ':') {
        if (qdep == 0) break; /* Enclosing ternary `:` terminates arrow expression body! */
        qdep--; prev_can_div = false; prev_was_dot = false; p++; last_tok_end = p; continue;
      }
    }
    if (c == '(') { pd++; prev_can_div = false; prev_was_dot = false; p++; last_tok_end = p; continue; }
    if (c == ')') { if (pd > 0) pd--; prev_can_div = true; prev_was_dot = false; p++; last_tok_end = p; continue; }
    if (c == '[') { bd++; prev_can_div = false; prev_was_dot = false; p++; last_tok_end = p; continue; }
    if (c == ']') { if (bd > 0) bd--; prev_can_div = true; prev_was_dot = false; p++; last_tok_end = p; continue; }
    if (c == '{' && pd == 0 && bd == 0 && cd == 0 && pending_bodies > 0U) {
      /* Function/class body: skip it as a unit; the function/class expression is then a complete operand */
      pending_bodies--;
      p = bnd_skip_balanced(js, stmt_end, p, '{', '}');
      prev_can_div = true;
      prev_was_dot = false;
      last_tok_end = p;
      continue;
    }
    if (c == '{') { cd++; prev_can_div = false; prev_was_dot = false; p++; last_tok_end = p; continue; }
    if (c == '}') { if (cd > 0) cd--; prev_can_div = true; prev_was_dot = false; p++; last_tok_end = p; continue; }
    if (bnd_is_id_start_byte(c)) {
      uint32_t s = p;
      p = bnd_id_end(js, p, stmt_end);
      if (pd == 0 && bd == 0 && cd == 0 && !prev_was_dot &&
          ((p - s == 8U && memcmp(js + s, "function", 8U) == 0) || (p - s == 5U && memcmp(js + s, "class", 5U) == 0))) {
        pending_bodies++;
      }
      prev_can_div = prev_was_dot || !bnd_is_regex_prefix_kw(js, s, p - s);
      prev_was_dot = false;
      last_tok_end = p;
      continue;
    }
    if (c >= '0' && c <= '9') {
      while (p < stmt_end && ((js[p] >= '0' && js[p] <= '9') || js[p] == '.' || js[p] == '_' ||
                              (js[p] >= 'a' && js[p] <= 'z') || (js[p] >= 'A' && js[p] <= 'Z'))) p++;
      prev_can_div = true;
      prev_was_dot = false;
      last_tok_end = p;
      continue;
    }
    prev_was_dot = (c == '.' && !(p + 1U < stmt_end && js[p + 1U] == '.'));
    prev_can_div = false;
    p++;
    last_tok_end = p;
  }
  return p;
}

/* Locate `[out_start, out_end)` of an anonymous function/class RHS after `[end]` for ECMA-262 NamedEvaluation
 * (`({["x"]: <anon>})["x"]`) so `static observed = this.name`, `static get name()`, and unused destructuring defaults
 * match native ESM identically! */
static bool bnd_find_anon_fn_rhs_span(const uint8_t *js, uint32_t stmt_end, uint32_t end,
                                      uint32_t *out_start, uint32_t *out_end) {
  uint32_t q = bnd_skip_ws_and_comments(js, stmt_end, end);
  while (q < stmt_end && js[q] == ')') q = bnd_skip_ws_and_comments(js, stmt_end, q + 1U);
  if (q >= stmt_end) return false;
  uint32_t rhs = stmt_end;
  if (js[q] == '=' && !(q + 1U < stmt_end && (js[q + 1U] == '=' || js[q + 1U] == '>'))) {
    rhs = bnd_skip_ws_and_comments(js, stmt_end, q + 1U);
  } else if (q + 2U < stmt_end && js[q + 2U] == '=' &&
             ((js[q] == '&' && js[q + 1U] == '&') || (js[q] == '|' && js[q + 1U] == '|') ||
              (js[q] == '?' && js[q + 1U] == '?'))) {
    rhs = bnd_skip_ws_and_comments(js, stmt_end, q + 3U);
  } else {
    return false;
  }
  uint32_t expr_start = rhs;
  uint32_t wrap_end = 0U;
  /* Handle parenthesized anonymous function/class `((() => 1))` vs arrow params `() => 1` */
  while (rhs < stmt_end && js[rhs] == '(') {
    uint32_t cp = bnd_skip_balanced(js, stmt_end, rhs, '(', ')');
    if (cp >= stmt_end && (cp == 0U || js[cp - 1U] != ')')) return false;
    uint32_t after_cp = bnd_skip_ws_and_comments(js, stmt_end, cp);
    if (after_cp + 1U < stmt_end && js[after_cp] == '=' && js[after_cp + 1U] == '>') {
      uint32_t body = bnd_skip_ws_and_comments(js, stmt_end, after_cp + 2U);
      uint32_t bend = bnd_skip_arrow_expr_body(js, stmt_end, body);
      *out_start = expr_start;
      *out_end = wrap_end ? wrap_end : bend;
      return (*out_end > *out_start);
    }
    if (after_cp < stmt_end && (js[after_cp] == '(' || js[after_cp] == '`' ||
                                js[after_cp] == '.' || js[after_cp] == '[' || js[after_cp] == '?')) {
      return false; /* Invoked/member expression like `(() => 1)()` is NOT an anonymous function definition */
    }
    if (!wrap_end) wrap_end = cp;
    rhs = bnd_skip_ws_and_comments(js, stmt_end, rhs + 1U);
  }
  if (rhs >= stmt_end) return false;
  uint32_t p = rhs;
  if (p + 5U < stmt_end && memcmp(js + p, "async", 5U) == 0 &&
      (js[p + 5U] == ' ' || js[p + 5U] == '\t' || js[p + 5U] == '(')) {
    uint32_t ar = bnd_skip_ws_and_comments(js, stmt_end, p + 5U);
    if (ar < stmt_end && js[ar] == '(') {
      uint32_t cp = bnd_skip_balanced(js, stmt_end, ar, '(', ')');
      uint32_t after_cp = bnd_skip_ws_and_comments(js, stmt_end, cp);
      if (after_cp + 1U < stmt_end && js[after_cp] == '=' && js[after_cp + 1U] == '>') {
        uint32_t body = bnd_skip_ws_and_comments(js, stmt_end, after_cp + 2U);
        uint32_t bend = bnd_skip_arrow_expr_body(js, stmt_end, body);
        *out_start = expr_start;
        *out_end = wrap_end ? wrap_end : bend;
        return (*out_end > *out_start);
      }
    }
    p = ar;
  }
  if (p + 8U <= stmt_end && memcmp(js + p, "function", 8U) == 0) {
    uint32_t af = bnd_skip_ws_and_comments(js, stmt_end, p + 8U);
    if (af < stmt_end && js[af] == '*') af = bnd_skip_ws_and_comments(js, stmt_end, af + 1U);
    if (af < stmt_end && js[af] == '(') {
      uint32_t cp = bnd_skip_balanced(js, stmt_end, af, '(', ')');
      uint32_t lb = bnd_skip_ws_and_comments(js, stmt_end, cp);
      if (lb < stmt_end && js[lb] == '{') {
        uint32_t rb = bnd_skip_balanced(js, stmt_end, lb, '{', '}');
        uint32_t after_rb = bnd_skip_ws_and_comments(js, stmt_end, rb);
        if (!wrap_end && after_rb < stmt_end && (js[after_rb] == '(' || js[after_rb] == '`' || js[after_rb] == '.' || js[after_rb] == '[')) {
          return false;
        }
        *out_start = expr_start;
        *out_end = wrap_end ? wrap_end : rb;
        return (*out_end > *out_start);
      }
    }
    return false;
  }
  if (p + 5U <= stmt_end && memcmp(js + p, "class", 5U) == 0) {
    uint32_t ac = bnd_skip_ws_and_comments(js, stmt_end, p + 5U);
    if (ac < stmt_end && (js[ac] == '{' || (ac + 7U <= stmt_end && memcmp(js + ac, "extends", 7U) == 0))) {
      uint32_t lb = ac;
      /* Find depth-0 outer class body `{`, skipping `(...)`/`[...]`/strings/comments AND nested `class {}`/`function() {}` in heritage (ignoring `.class`/`.function` property access!). */
      uint32_t pd = 0, bd = 0, skip_nested_bodies = 0;
      bool prev_was_dot = false;
      bool prev_can_div = false;
      while (lb < stmt_end) {
        uint8_t c = js[lb];
        if (c == ' ' || c == '\t' || c == '\r' || c == '\n') { lb++; continue; }
        if (c == '"' || c == '\'' || c == '`') {
          uint8_t qc = c; lb++;
          while (lb < stmt_end && js[lb] != qc) {
            if (js[lb] == '\\' && lb + 1U < stmt_end) lb += 2U;
            else if (qc == '`' && js[lb] == '$' && lb + 1U < stmt_end && js[lb + 1U] == '{') {
              lb = bnd_skip_template_subst(js, stmt_end, lb + 1U);
            } else lb++;
          }
          if (lb < stmt_end) lb++;
          prev_was_dot = false;
          prev_can_div = true;
          continue;
        }
        if (c == '/' && lb + 1U < stmt_end && js[lb + 1U] == '/') {
          lb += 2U; while (lb < stmt_end && js[lb] != '\n' && js[lb] != '\r') lb++; continue;
        }
        if (c == '/' && lb + 1U < stmt_end && js[lb + 1U] == '*') {
          lb += 2U; while (lb + 1U < stmt_end && !(js[lb] == '*' && js[lb + 1U] == '/')) lb++;
          lb = (lb + 1U < stmt_end) ? (lb + 2U) : stmt_end; continue;
        }
        if (c == '/' && !prev_can_div) {
          lb = bnd_skip_regex_literal(js, stmt_end, lb);
          prev_was_dot = false;
          prev_can_div = true;
          continue;
        }
        if ((c == '+' || c == '-') && lb + 1U < stmt_end && js[lb + 1U] == c) {
          lb += 2U;
          prev_was_dot = false;
          continue;
        }
        if (c >= 0x80U) {
          uint32_t wl = bnd_uni_ws_len(js, stmt_end, lb, NULL);
          if (wl) { lb += wl; continue; }
        }
        if (bnd_is_id_start_byte(c)) {
          uint32_t s = lb;
          lb = bnd_id_end(js, lb, stmt_end);
          uint32_t l = lb - s;
          if (pd == 0 && bd == 0 && !prev_was_dot &&
              ((l == 5U && memcmp(js + s, "class", 5U) == 0) || (l == 8U && memcmp(js + s, "function", 8U) == 0))) {
            skip_nested_bodies++;
          }
          prev_can_div = prev_was_dot || !bnd_is_regex_prefix_kw(js, s, l);
          prev_was_dot = false;
          continue;
        }
        if (c >= '0' && c <= '9') {
          while (lb < stmt_end && ((js[lb] >= '0' && js[lb] <= '9') || js[lb] == '.' || js[lb] == '_' ||
                                   (js[lb] >= 'a' && js[lb] <= 'z') || (js[lb] >= 'A' && js[lb] <= 'Z'))) lb++;
          prev_was_dot = false;
          prev_can_div = true;
          continue;
        }
        if (pd == 0 && bd == 0 && c == '{') {
          if (skip_nested_bodies > 0U) {
            skip_nested_bodies--;
            lb = bnd_skip_balanced(js, stmt_end, lb, '{', '}');
            prev_was_dot = false;
            prev_can_div = true;
            continue;
          }
          break;
        }
        if (c == '(') { pd++; prev_can_div = false; }
        else if (c == ')' && pd > 0) { pd--; prev_can_div = true; }
        else if (c == '[') { bd++; prev_can_div = false; }
        else if (c == ']' && bd > 0) { bd--; prev_can_div = true; }
        else prev_can_div = false;
        prev_was_dot = (c == '.' && !(lb + 1U < stmt_end && js[lb + 1U] == '.'));
        lb++;
      }
      if (lb < stmt_end && js[lb] == '{') {
        uint32_t rb = bnd_skip_balanced(js, stmt_end, lb, '{', '}');
        *out_start = expr_start;
        *out_end = wrap_end ? wrap_end : rb;
        return (*out_end > *out_start);
      }
    }
    return false;
  }
  if (bnd_is_id_start_byte(js[p])) {
    uint32_t ie = p + 1U;
    ie = bnd_id_end(js, ie, stmt_end);
    uint32_t ai = bnd_skip_ws_and_comments(js, stmt_end, ie);
    if (ai + 1U < stmt_end && js[ai] == '=' && js[ai + 1U] == '>') {
      uint32_t body = bnd_skip_ws_and_comments(js, stmt_end, ai + 2U);
      uint32_t bend = bnd_skip_arrow_expr_body(js, stmt_end, body);
      *out_start = expr_start;
      *out_end = wrap_end ? wrap_end : bend;
      return (*out_end > *out_start);
    }
  }
  return false;
}

static uint32_t bnd_uni_ws_len_at(_array const uint8_t *s, uint32_t len, uint32_t p)
  _requires(s._length == len && p < len)
  _ensures(return == 0U || return == 2U || return == 3U)
  _ensures(return <= len - p)
{
  uint8_t c = s[p];
  if (c == 0xC2U && len - p > 1U && s[p + 1U] == 0xA0U) return 2U;
  if (c == 0xEFU && len - p > 2U && s[p + 1U] == 0xBBU && s[p + 2U] == 0xBFU) return 3U;
  if (c == 0xE1U && len - p > 2U && s[p + 1U] == 0x9AU && s[p + 2U] == 0x80U) return 3U;
  if (c == 0xE3U && len - p > 2U && s[p + 1U] == 0x80U && s[p + 2U] == 0x80U) return 3U;
  if (c == 0xE2U && len - p > 2U) {
    if (s[p + 1U] == 0x80U) {
      uint8_t t = s[p + 2U];
      if ((t >= 0x80U && t <= 0x8AU) || t == 0xA8U || t == 0xA9U || t == 0xAFU) return 3U;
    } else if (s[p + 1U] == 0x81U && s[p + 2U] == 0x9FU) {
      return 3U;
    }
  }
  return 0U;
}

/* Bytes at which a backward scan of code stops: brackets, and every byte that may end a comment, a template, a
 * regular expression, an escape or a line (0xE2 leads U+2028 and U+2029). */
static inline bool bnd_is_scan_stop(uint8_t c)
  _ensures(return == (c == 40 || c == 41 || c == 91 || c == 93 || c == 123 || c == 125 || c == 96 || c == 47 ||
                      c == 92 || c == 10 || c == 13 || c == 0xE2U))
{
  return c == '(' || c == ')' || c == '[' || c == ']' || c == '{' || c == '}' || c == '`' || c == '/' ||
         c == '\\' || c == '\n' || c == '\r' || c == 0xE2U;
}

/* 1 + the position of the last stop byte before `p`, which must be a position in code. 0 when there is none, or when
 * it may lie inside a string: a string is stepped over only if it holds no stop byte itself. */
static uint32_t bnd_code_stop_before(_array const uint8_t *js, uint32_t p)
  _requires(p <= js._length)
  _ensures(return <= p)
  _ensures(return > 0U ==>
           (js[return - 1U] == 40 || js[return - 1U] == 41 || js[return - 1U] == 91 || js[return - 1U] == 93 ||
            js[return - 1U] == 123 || js[return - 1U] == 125 || js[return - 1U] == 96 || js[return - 1U] == 47 ||
            js[return - 1U] == 92 || js[return - 1U] == 10 || js[return - 1U] == 13 || js[return - 1U] == 0xE2U))
  _ensures(return > 0U ==> _forall(uint32_t i, (return <= i && i < p) ==>
           !(js[i] == 40 || js[i] == 41 || js[i] == 91 || js[i] == 93 || js[i] == 123 || js[i] == 125 ||
             js[i] == 96 || js[i] == 47 || js[i] == 92 || js[i] == 10 || js[i] == 13 || js[i] == 0xE2U)))
{
  uint32_t cur = p;
  uint8_t quote = 0U; /* the quote of the string the scan is in, or 0 */
  while (cur > 0U)
    _invariant(_live(cur) && _live(quote) && cur <= p && p <= js._length)
    _invariant(_forall(uint32_t i, (cur <= i && i < p) ==>
               !(js[i] == 40 || js[i] == 41 || js[i] == 91 || js[i] == 93 || js[i] == 123 || js[i] == 125 ||
                 js[i] == 96 || js[i] == 47 || js[i] == 92 || js[i] == 10 || js[i] == 13 || js[i] == 0xE2U)))
    _decreases(cur)
  {
    const uint8_t c = js[cur - 1U];
    if (bnd_is_scan_stop(c)) return quote == 0U ? cur : 0U;
    if (quote != 0U) quote = c == quote ? 0U : quote;
    else quote = (c == '"' || c == '\'') ? c : 0U;
    cur--;
  }
  return 0U;
}

/* Start of the run of ASCII identifier bytes that ends before `p`. */
static uint32_t bnd_word_start(_array const uint8_t *js, uint32_t p)
  _requires(p <= js._length)
  _ensures(return <= p)
  _ensures(_forall(uint32_t i, (return <= i && i < p) ==>
           ((js[i] >= 97 && js[i] <= 122) || (js[i] >= 65 && js[i] <= 90) || (js[i] >= 48 && js[i] <= 57) ||
            js[i] == 95 || js[i] == 36)))
  _ensures(return > 0U ==>
           !((js[return - 1U] >= 97 && js[return - 1U] <= 122) || (js[return - 1U] >= 65 && js[return - 1U] <= 90) ||
             (js[return - 1U] >= 48 && js[return - 1U] <= 57) || js[return - 1U] == 95 || js[return - 1U] == 36))
{
  uint32_t cur = p;
  while (cur > 0U && ((js[cur - 1U] >= 'a' && js[cur - 1U] <= 'z') || (js[cur - 1U] >= 'A' && js[cur - 1U] <= 'Z') ||
                      (js[cur - 1U] >= '0' && js[cur - 1U] <= '9') || js[cur - 1U] == '_' || js[cur - 1U] == '$'))
    _invariant(_live(cur) && cur <= p && p <= js._length)
    _invariant(_forall(uint32_t i, (cur <= i && i < p) ==>
               ((js[i] >= 97 && js[i] <= 122) || (js[i] >= 65 && js[i] <= 90) || (js[i] >= 48 && js[i] <= 57) ||
                js[i] == 95 || js[i] == 36)))
    _decreases(cur)
  {
    cur--;
  }
  return cur;
}

/* End of the code before `p`, without the ASCII blanks between, and with `lines` without line breaks too. */
static uint32_t bnd_trim_blank_before(_array const uint8_t *js, uint32_t p, bool lines)
  _requires(p <= js._length)
  _ensures(return <= p)
  _ensures(_forall(uint32_t i, (return <= i && i < p) ==>
           (js[i] == 32 || js[i] == 9 || js[i] == 11 || js[i] == 12 || (lines && (js[i] == 10 || js[i] == 13)))))
  _ensures(return > 0U ==> !(js[return - 1U] == 32 || js[return - 1U] == 9 || js[return - 1U] == 11 || js[return - 1U] == 12 ||
                             (lines && (js[return - 1U] == 10 || js[return - 1U] == 13))))
{
  uint32_t cur = p;
  while (cur > 0U && (js[cur - 1U] == ' ' || js[cur - 1U] == '\t' || js[cur - 1U] == '\v' || js[cur - 1U] == '\f' ||
                      (lines && (js[cur - 1U] == '\n' || js[cur - 1U] == '\r'))))
    _invariant(_live(cur) && cur <= p && p <= js._length)
    _invariant(_forall(uint32_t i, (cur <= i && i < p) ==>
               (js[i] == 32 || js[i] == 9 || js[i] == 11 || js[i] == 12 || (lines && (js[i] == 10 || js[i] == 13)))))
    _decreases(cur)
  {
    cur--;
  }
  return cur;
}

/* 1 + the position of the last `/` or line break before `p`, or 0. */
static uint32_t bnd_slash_or_break_before(_array const uint8_t *js, uint32_t p)
  _requires(p <= js._length)
  _ensures(return <= p)
  _ensures(_forall(uint32_t i, (return <= i && i < p) ==> !(js[i] == 47 || js[i] == 10 || js[i] == 13)))
  _ensures(return > 0U ==> (js[return - 1U] == 47 || js[return - 1U] == 10 || js[return - 1U] == 13))
{
  uint32_t cur = p;
  while (cur > 0U && !(js[cur - 1U] == '/' || js[cur - 1U] == '\n' || js[cur - 1U] == '\r'))
    _invariant(_live(cur) && cur <= p && p <= js._length)
    _invariant(_forall(uint32_t i, (cur <= i && i < p) ==> !(js[i] == 47 || js[i] == 10 || js[i] == 13)))
    _decreases(cur)
  {
    cur--;
  }
  return cur;
}

/* Whether a `)` whose `(` follows the word `js[s, s + l)` ends the header of a statement (`await` is that of
 * `for await (`). */
static bool bnd_is_header_kw(_array const uint8_t *js, uint32_t s, uint32_t l)
  _requires(s <= js._length && l <= js._length - s)
  _ensures((l < 2U || l > 5U) ==> !return)
{
  switch (l) {
    case 2U:
      if (memcmp(js + s, "if", 2U) == 0) return true;
      return false;
    case 3U:
      if (memcmp(js + s, "for", 3U) == 0) return true;
      return false;
    case 4U:
      if (memcmp(js + s, "with", 4U) == 0) return true;
      return false;
    case 5U:
      if (memcmp(js + s, "while", 5U) == 0) return true;
      if (memcmp(js + s, "await", 5U) == 0) return true;
      return false;
    default:
      return false;
  }
}

/* Whether the word that starts at `s` is a property name (`o.if`, `#if`), so never a keyword. `...of` is not. */
static bool bnd_is_prop_word(_array const uint8_t *js, uint32_t s)
  _requires(s <= js._length)
  _ensures(return == (s > 0U && (js[s - 1U] == 35 || (js[s - 1U] == 46 && !(s > 1U && js[s - 2U] == 46)))))
{
  if (s == 0U) return false;
  if (js[s - 1U] == '#') return true;
  if (js[s - 1U] != '.') return false;
  if (s > 1U && js[s - 2U] == '.') return false;
  return true;
}

/* Whether the parentheses that open at `lp` hold arguments or an expression, not the header of a statement. False
 * when a comment or a byte outside ASCII before them leaves that open. */
static bool bnd_paren_is_operand(_array const uint8_t *js, uint32_t lp)
  _requires(lp <= js._length)
  _ensures(lp == 0U ==> return)
  _ensures((lp > 0U && (js[lp - 1U] == 47 || js[lp - 1U] >= 0x80U)) ==> !return)
{
  if (lp == 0U) return true;
  if (js[lp - 1U] == '/' || js[lp - 1U] >= 0x80U) return false;
  const uint32_t same = bnd_trim_blank_before(js, lp, false);
  const uint32_t e = bnd_trim_blank_before(js, lp, true);
  if (e == 0U) return true;
  if (js[e - 1U] == '/' || js[e - 1U] >= 0x80U) return false;
  /* Across a line break, a `/` on the line of `e` may start a comment that holds what is read there */
  const uint32_t mark = bnd_slash_or_break_before(js, e);
  if (e != same && mark > 0U) {
    if (js[mark - 1U] == '/') return false;
  }
  const uint32_t w = bnd_word_start(js, e);
  if (w > 0U && js[w - 1U] >= 0x80U) return false;
  if (bnd_is_prop_word(js, w)) return true;
  return !bnd_is_header_kw(js, w, e - w);
}

/* Whether the `[` at `lb` reads or writes a member (`o[k]`, `f()[k]`, `o.p[k]`) and starts no array or pattern. It
 * says so only for an operand on the same line, because after a line break `let x` or `import "m"` may end there. */
static bool bnd_bracket_is_member(_array const uint8_t *js, uint32_t lb)
  _requires(lb <= js._length)
  _ensures(lb == 0U ==> !return)
  _ensures((lb > 0U && js[lb - 1U] == 93) ==> return)
  _ensures((lb > 0U && !(js[lb - 1U] == 93 || js[lb - 1U] == 41 || js[lb - 1U] == 32 || js[lb - 1U] == 9 || js[lb - 1U] == 11 || js[lb - 1U] == 12 ||
                         (js[lb - 1U] >= 97 && js[lb - 1U] <= 122) || (js[lb - 1U] >= 65 && js[lb - 1U] <= 90) ||
                         (js[lb - 1U] >= 48 && js[lb - 1U] <= 57) || js[lb - 1U] == 95 || js[lb - 1U] == 36)) ==>
           !return)
{
  if (lb == 0U) return false;
  if (js[lb - 1U] == ']') return true;
  const uint32_t e = bnd_trim_blank_before(js, lb, false);
  if (e == 0U) return false;
  if (js[e - 1U] == ']') return true;
  if (js[e - 1U] == ')') {
    const uint32_t open = bnd_code_stop_before(js, e - 1U);
    if (open == 0U) return false;
    if (js[open - 1U] != '(') return false;
    return bnd_paren_is_operand(js, open - 1U);
  }
  const uint32_t w = bnd_word_start(js, e);
  if (w == e) return false;
  if (w > 0U && js[w - 1U] >= 0x80U) return false;
  if (bnd_is_prop_word(js, w)) return true;
  /* `export default [k] = v`. After `let`, `const` or `extends` nothing in the brackets is assigned either way. */
  if (e - w == 7U) {
    if (memcmp(js + w, "default", 7U) == 0) return false;
  }
  return !bnd_is_regex_prefix_kw(js, w, e - w);
}

/* 1 + the position of a `[` of a member access (`o[k]`) that encloses `start`, looking at the `levels + 1` innermost
 * enclosing brackets, or 0. What such a `[` encloses is a key, so no pattern outside it can assign to a reference
 * there. 0 also stands for not known: the caller then keeps its safe path. */
static uint32_t bnd_member_bracket_around(_array const uint8_t *js, uint32_t start, uint32_t levels)
  _requires(start <= js._length)
  _ensures(return <= start)
  _ensures(return > 0U ==> js[return - 1U] == 91)
{
  uint32_t cur = start;
  uint32_t left = levels;
  while (cur > 0U)
    _invariant(_live(cur) && _live(left) && cur <= start && start <= js._length)
    _decreases(cur)
  {
    const uint32_t open = bnd_code_stop_before(js, cur);
    if (open == 0U) return 0U;
    const uint8_t c = js[open - 1U];
    if (c != '[' && c != '(') return 0U;
    if (c == '[') {
      if (bnd_bracket_is_member(js, open - 1U)) return open;
      if (left == 0U) return 0U;
      left--;
    }
    cur = open - 1U;
  }
  return 0U;
}

/* Whether the reference whose next significant byte is `js[q]` (`]`, `}` or `,`) is an element of a destructuring
 * assignment target: `[x] = ...`, `[a, x] = ...`, `({ x } = ...)`, `({ a: x } = ...)`, `for ([x] of ...)`. Strings,
 * templates (nested substitutions included), comments and regular expressions after the reference are skipped.
 * `ref_flags` carries where the reference sits inside a template substitution (`BND_REF_TMPL_REL_*`). Too deep a
 * nesting of templates answers true, which keeps the caller on its safe path. The reference starts at `ref_start`: as
 * (part of) the key of a member access (`o[x] = ...`, `[o[x]] = ...`) it is read, not assigned.
 *
 * At a `,`, `]` or `}` at its own depth the scan is in the state it would start in there, so its answer holds for every
 * such byte it passed. `memo` keeps them: a later scan stops at the first one it meets, and no code is read again for
 * every reference of a long literal. Without memory for the memo the answers stay the same, only slower. */
static bool bnd_is_destructuring_target_from(bnd_destr_memo_t *memo, const uint8_t *js, uint32_t js_len, uint32_t ref_start,
                                             uint32_t q, uint32_t ref_flags) {
  uint32_t s = q;
  uint32_t dep = 0U;
  /* For a reference inside a template substitution: the brackets left to close before the `}` that ends
   * it. That `}` is followed by template text, not code, and no target can lie outside it. */
  const uint32_t tmpl_rel = (ref_flags >> BND_REF_TMPL_REL_SHIFT) & BND_REF_TMPL_REL_MASK;
  uint32_t closed_outward = 0U;
  uint32_t found = BND_DESTR_NO;
  uint32_t path_len = 0U;
  if (!memo->outcome) memo->outcome = (uint8_t *)calloc((size_t)js_len + 1U, 1U);
  uint32_t tmpl_stack[64];
  uint32_t tmpl_sp = 0U;
  uint8_t brk_kind[128]; /* 0 = normal/expr, 1 = control-header paren, 2 = statement/arrow block, 3 = fn-decl param paren */
  uint8_t prev_sig = js[q];
  uint8_t decl_at[128]; /* per-depth: 0 = none, 1 = async at stmt start, 2 = fn decl waiting for '(', 3 = class decl waiting for '{' */
  uint16_t cls_hnest[128];
  memset(decl_at, 0, sizeof(decl_at));
  memset(cls_hnest, 0, sizeof(cls_hnest));
  bool seen_nl_since_tok = false;
  bool stmt_start_id = false;
  while (s < js_len) {
    uint8_t sc = js[s];
    if (sc == ' ' || sc == '\t') { s++; continue; }
    if (sc == '\r' || sc == '\n') { seen_nl_since_tok = true; s++; continue; }
    if (sc >= 0x80U) {
      uint32_t uw = bnd_uni_ws_len_at(js, js_len, s);
      if (uw > 0U) {
        if (uw == 3U && js[s] == 0xE2U && js[s + 1U] == 0x80U && (js[s + 2U] == 0xA8U || js[s + 2U] == 0xA9U)) {
          seen_nl_since_tok = true;
        }
        s += uw;
        continue;
      }
    }
    if (sc == '\'' || sc == '"') {
      s++;
      while (s < js_len && js[s] != sc) {
        if (js[s] == '\\' && s + 1U < js_len) s += 2U;
        else s++;
      }
      if (s < js_len) s++;
      seen_nl_since_tok = false;
      stmt_start_id = false;
      if (dep < 128U && decl_at[dep] == 1U) decl_at[dep] = 0U;
      prev_sig = '"';
      continue;
    }
    if (sc == '`') {
      s++;
      while (s < js_len && js[s] != '`') {
        if (js[s] == '\\' && s + 1U < js_len) { s += 2U; continue; }
        if (js[s] == '$' && s + 1U < js_len && js[s + 1U] == '{') {
          s += 2U;
          if (tmpl_sp >= 64U || dep >= 128U) { found = BND_DESTR_DEEP; goto decided; }
          tmpl_stack[tmpl_sp++] = dep;
          brk_kind[dep++] = 0U;
          if (dep < 128U) { decl_at[dep] = 0U; cls_hnest[dep] = 0U; }
          seen_nl_since_tok = false;
          stmt_start_id = false;
          prev_sig = '{';
          goto next_destr_char;
        }
        s++;
      }
      if (s < js_len) s++;
      seen_nl_since_tok = false;
      stmt_start_id = false;
      if (dep < 128U && decl_at[dep] == 1U) decl_at[dep] = 0U;
      prev_sig = '`';
      continue;
    }
    if (sc == '/' && s + 1U < js_len && (js[s + 1U] == '/' || js[s + 1U] == '*')) {
      uint32_t cs = s;
      s = bnd_skip_ws_and_comments(js, js_len, s);
      for (uint32_t k = cs; k < s; k++) {
        uint8_t ch = js[k];
        if (ch == '\n' || ch == '\r' ||
            (ch == 0xE2U && k + 2U < s && js[k + 1U] == 0x80U && (js[k + 2U] == 0xA8U || js[k + 2U] == 0xA9U))) {
          seen_nl_since_tok = true;
          break;
        }
      }
      continue;
    }
    if (sc == '/' && (prev_sig == '=' || prev_sig == 'K' || prev_sig == ',' || prev_sig == '(' || prev_sig == '[' ||
                      prev_sig == '{' || prev_sig == ':' || prev_sig == '?' || prev_sig == '!' ||
                      prev_sig == '+' || prev_sig == '-' || prev_sig == '*' || prev_sig == '/' ||
                      prev_sig == '%' || prev_sig == '&' || prev_sig == '|' || prev_sig == '^' ||
                      prev_sig == '~' || prev_sig == '<' || prev_sig == '>' || prev_sig == ';' ||
                      prev_sig == 'A' || prev_sig == 'W' || prev_sig == 'B' || prev_sig == 'S')) {
      s++;
      bool in_cls = false;
      while (s < js_len) {
        if (js[s] == '\\' && s + 1U < js_len) { s += 2U; continue; }
        if (js[s] == '[') in_cls = true;
        else if (js[s] == ']') in_cls = false;
        else if (js[s] == '/' && !in_cls) { s++; break; }
        else if (js[s] == '\n' || js[s] == '\r') break;
        s++;
      }
      while (s < js_len && ((js[s] >= 'a' && js[s] <= 'z') || (js[s] >= 'A' && js[s] <= 'Z'))) s++;
      seen_nl_since_tok = false;
      stmt_start_id = false;
      if (dep < 128U && decl_at[dep] == 1U) decl_at[dep] = 0U;
      prev_sig = 'R';
      continue;
    }
    if (sc >= '0' && sc <= '9') {
      while (s < js_len && ((js[s] >= '0' && js[s] <= '9') || (js[s] >= 'a' && js[s] <= 'z') ||
                            (js[s] >= 'A' && js[s] <= 'Z') || js[s] == '_' || js[s] == '.')) s++;
      seen_nl_since_tok = false;
      stmt_start_id = false;
      if (dep < 128U && decl_at[dep] == 1U) decl_at[dep] = 0U;
      prev_sig = 'I';
      continue;
    }
    if (sc == '=' && s + 1U < js_len && js[s + 1U] == '>') {
      s += 2U;
      prev_sig = 'A';
      continue;
    }
    if (sc == '}' && tmpl_sp > 0U && dep == tmpl_stack[tmpl_sp - 1U] + 1U) {
      tmpl_sp--;
      dep--;
      s++;
      while (s < js_len && js[s] != '`') {
        if (js[s] == '\\' && s + 1U < js_len) { s += 2U; continue; }
        if (js[s] == '$' && s + 1U < js_len && js[s + 1U] == '{') {
          s += 2U;
          if (tmpl_sp >= 64U || dep >= 128U) { found = BND_DESTR_DEEP; goto decided; }
          tmpl_stack[tmpl_sp++] = dep;
          brk_kind[dep++] = 0U;
          prev_sig = '{';
          goto next_destr_char;
        }
        s++;
      }
      if (s < js_len) s++;
      prev_sig = '`';
      continue;
    }
    if ((sc >= 'a' && sc <= 'z') || (sc >= 'A' && sc <= 'Z') || sc == '_' || sc == '$' || sc >= 0x80U) {
      uint32_t id_s = s++;
      while (s < js_len && ((js[s] >= 'a' && js[s] <= 'z') || (js[s] >= 'A' && js[s] <= 'Z') ||
                            (js[s] >= '0' && js[s] <= '9') || js[s] == '_' || js[s] == '$' ||
                            (js[s] >= 0x80U && bnd_uni_ws_len_at(js, js_len, s) == 0U))) s++;
      uint32_t id_len = s - id_s;
      bool non_prop = (prev_sig != '.' && prev_sig != '#');
      bool in_stmt_ctx = (dep == 0U || brk_kind[dep - 1U] == 2U);
      bool at_stmt_start = non_prop && in_stmt_ctx &&
                           (prev_sig == '{' || prev_sig == ';' || prev_sig == 'B' || prev_sig == 'S' ||
                            prev_sig == 'W' || prev_sig == 'L' ||
                            (seen_nl_since_tok && (prev_sig == 'I' || prev_sig == '"' || prev_sig == '`' ||
                                                   prev_sig == 'R' || prev_sig == 'K' || prev_sig == ')' || prev_sig == ']')));
      bool kw_ctrl = non_prop && (
        (id_len == 2U && memcmp(js + id_s, "if", 2U) == 0) ||
        (id_len == 3U && memcmp(js + id_s, "for", 3U) == 0) ||
        (id_len == 4U && memcmp(js + id_s, "with", 4U) == 0) ||
        (id_len == 5U && (memcmp(js + id_s, "while", 5U) == 0 || memcmp(js + id_s, "catch", 5U) == 0 ||
                          (prev_sig == 'C' && memcmp(js + id_s, "await", 5U) == 0))) ||
        (id_len == 6U && memcmp(js + id_s, "switch", 6U) == 0));
      bool kw_stmt = non_prop && !kw_ctrl && (
        (id_len == 2U && memcmp(js + id_s, "do", 2U) == 0) ||
        (id_len == 3U && memcmp(js + id_s, "try", 3U) == 0) ||
        (id_len == 4U && memcmp(js + id_s, "else", 4U) == 0) ||
        (id_len == 7U && memcmp(js + id_s, "finally", 7U) == 0));
      bool kw_debugger = non_prop && id_len == 8U && memcmp(js + id_s, "debugger", 8U) == 0;
      bool kw_asi_ret = non_prop && !kw_ctrl && !kw_stmt && !kw_debugger && (
        (id_len == 5U && (memcmp(js + id_s, "yield", 5U) == 0 || memcmp(js + id_s, "break", 5U) == 0)) ||
        (id_len == 6U && memcmp(js + id_s, "return", 6U) == 0) ||
        (id_len == 8U && memcmp(js + id_s, "continue", 8U) == 0));
      bool kw_regex = non_prop && !kw_ctrl && !kw_stmt && !kw_debugger && !kw_asi_ret && (
        (id_len == 2U && memcmp(js + id_s, "in", 2U) == 0) ||
        (id_len == 3U && memcmp(js + id_s, "new", 3U) == 0) ||
        (id_len == 4U && (memcmp(js + id_s, "case", 4U) == 0 || memcmp(js + id_s, "void", 4U) == 0)) ||
        (id_len == 5U && (memcmp(js + id_s, "throw", 5U) == 0 || memcmp(js + id_s, "await", 5U) == 0)) ||
        (id_len == 6U && (memcmp(js + id_s, "typeof", 6U) == 0 || memcmp(js + id_s, "delete", 6U) == 0)) ||
        (id_len == 10U && memcmp(js + id_s, "instanceof", 10U) == 0));
      bool is_fn_kw = non_prop && id_len == 8U && memcmp(js + id_s, "function", 8U) == 0;
      bool is_cls_kw = non_prop && id_len == 5U && memcmp(js + id_s, "class", 5U) == 0;
      bool is_async_kw = non_prop && id_len == 5U && memcmp(js + id_s, "async", 5U) == 0;
      if (dep < 128U) {
        if (is_fn_kw && (at_stmt_start || (decl_at[dep] == 1U && !seen_nl_since_tok))) {
          decl_at[dep] = 2U;
        } else if (is_cls_kw && at_stmt_start) {
          decl_at[dep] = 3U;
          cls_hnest[dep] = 0U;
        } else if (is_cls_kw && decl_at[dep] == 3U) {
          cls_hnest[dep]++;
        } else if (is_async_kw && at_stmt_start) {
          decl_at[dep] = 1U;
        } else if (decl_at[dep] == 1U) {
          decl_at[dep] = 0U;
        }
      }
      stmt_start_id = at_stmt_start && !kw_ctrl && !kw_stmt && !kw_debugger && !is_fn_kw && !is_cls_kw;
      seen_nl_since_tok = false;
      prev_sig = kw_debugger ? ';' : (kw_ctrl ? 'C' : (kw_stmt ? 'S' : (kw_asi_ret ? 'K' : (kw_regex ? '=' : 'I'))));
      continue;
    }
    if ((sc == '+' || sc == '-') && s + 1U < js_len && js[s + 1U] == sc) {
      s += 2U;
      seen_nl_since_tok = false;
      stmt_start_id = false;
      if (dep < 128U && decl_at[dep] == 1U) decl_at[dep] = 0U;
      prev_sig = 'I';
      continue;
    }
    if (sc == ':' && stmt_start_id) {
      s++;
      seen_nl_since_tok = false;
      stmt_start_id = false;
      if (dep < 128U) decl_at[dep] = 0U;
      prev_sig = 'L';
      continue;
    }
    seen_nl_since_tok = false;
    stmt_start_id = false;
    if (dep == 0U && memo->outcome && (sc == ',' ? decl_at[0] != 3U : (sc == ']' || sc == '}') && decl_at[0] == 0U)) {
      if (memo->outcome[s] != 0U) {
        found = memo->outcome[s];
        if (found >= BND_DESTR_TARGET) closed_outward += found - BND_DESTR_TARGET + 1U;
        goto decided;
      }
      if (path_len == memo->path_cap) {
        const uint32_t cap = path_len < 64U ? 64U : path_len * 2U;
        uint32_t *grown = cap <= 0x20000000U ? (uint32_t *)realloc(memo->path, (size_t)cap * sizeof(uint32_t)) : NULL;
        if (grown) { memo->path = grown; memo->path_cap = cap; }
      }
      if (path_len < memo->path_cap) {
        memo->path[path_len++] = s;
        memo->path[path_len++] = closed_outward;
      }
    }
    if (sc == '(') {
      if (dep >= 128U) { found = BND_DESTR_DEEP; goto decided; }
      uint8_t pk = 0U;
      if (prev_sig == 'C') pk = 1U;
      else if (decl_at[dep] == 2U) { pk = 3U; decl_at[dep] = 0U; }
      else if (decl_at[dep] == 1U) decl_at[dep] = 0U;
      brk_kind[dep++] = pk;
      if (dep < 128U) { decl_at[dep] = 0U; cls_hnest[dep] = 0U; }
    } else if (sc == '{') {
      if (dep >= 128U) { found = BND_DESTR_DEEP; goto decided; }
      bool is_cls_decl_body = false;
      if (decl_at[dep] == 3U) {
        if (cls_hnest[dep] > 0U) {
          cls_hnest[dep]--;
        } else {
          is_cls_decl_body = true;
          decl_at[dep] = 0U;
        }
      } else if (decl_at[dep] == 1U || decl_at[dep] == 2U) {
        decl_at[dep] = 0U;
      }
      bool is_stmt_blk = is_cls_decl_body || (prev_sig == '{' || prev_sig == ';' || prev_sig == 'A' ||
                          prev_sig == 'W' || prev_sig == 'B' || prev_sig == 'S' || prev_sig == 'C' ||
                          prev_sig == 'L' || prev_sig == 'F');
      brk_kind[dep++] = is_stmt_blk ? 2U : 0U;
      if (dep < 128U) { decl_at[dep] = 0U; cls_hnest[dep] = 0U; }
    } else if (sc == '[') {
      if (dep >= 128U) { found = BND_DESTR_DEEP; goto decided; }
      if (decl_at[dep] == 1U) decl_at[dep] = 0U;
      brk_kind[dep++] = 0U;
      if (dep < 128U) { decl_at[dep] = 0U; cls_hnest[dep] = 0U; }
    } else if (sc == ']' || sc == '}') {
      if (dep == 0U) {
        if (tmpl_rel > 0U && closed_outward + 1U == tmpl_rel) goto decided;
        closed_outward++;
        uint32_t after = bnd_skip_ws_and_comments(js, js_len, s + 1U);
        if (after < js_len && js[after] == '=' && !(after + 1U < js_len && (js[after + 1U] == '=' || js[after + 1U] == '>'))) {
          found = BND_DESTR_TARGET;
          goto decided;
        }
        if (after + 2U <= js_len && (memcmp(js + after, "of", 2U) == 0 || memcmp(js + after, "in", 2U) == 0) &&
            (after + 2U == js_len || !((js[after + 2U] >= 'a' && js[after + 2U] <= 'z') || (js[after + 2U] >= 'A' && js[after + 2U] <= 'Z') ||
                                       (js[after + 2U] >= '0' && js[after + 2U] <= '9') || js[after + 2U] == '_' || js[after + 2U] == '$'))) {
          found = BND_DESTR_TARGET;
          goto decided;
        }
        /* In a pattern, an element is followed by `,`, its default `=` (handled above) or the end of the
         * enclosing pattern. Anything else (`{ x }.x`, `[x][0]`, `[x]: v`) makes it an expression. */
        if (after >= js_len || !(js[after] == ',' || js[after] == ']' || js[after] == '}')) goto decided;
        prev_sig = sc;
        s++;
        continue;
      }
      uint8_t knd = brk_kind[--dep];
      if (sc == '}' && knd == 2U) {
        prev_sig = 'B';
        s++;
        continue;
      }
    } else if (sc == ')' && dep > 0U) {
      uint8_t knd = brk_kind[--dep];
      if (knd == 1U) {
        prev_sig = 'W';
        s++;
        continue;
      }
      if (knd == 3U) {
        prev_sig = 'F';
        s++;
        continue;
      }
    } else if (dep == 0U && (sc == ';' || sc == ')')) break;
    if (dep < 128U && (decl_at[dep] == 1U || (decl_at[dep] == 2U && sc != '*'))) decl_at[dep] = 0U;
    prev_sig = sc;
    s++;
  next_destr_char:;
  }
decided:
  for (uint32_t i = 0U; i < path_len; i += 2U) {
    const uint32_t outward = found < BND_DESTR_TARGET ? 0U : closed_outward - memo->path[i + 1U] - 1U;
    if (outward <= UINT8_MAX - BND_DESTR_TARGET) memo->outcome[memo->path[i]] = (uint8_t)((found < BND_DESTR_TARGET ? found : (uint32_t)BND_DESTR_TARGET) + outward);
  }
  if (found < BND_DESTR_TARGET) return found == BND_DESTR_DEEP;
  return bnd_member_bracket_around(js, ref_start, closed_outward - 1U) == 0U;
}

static bool bnd_is_write_or_update_ref(bnd_destr_memo_t *memo, const uint8_t *js, uint32_t js_len, uint32_t start, uint32_t end,
                                       uint32_t ref_flags) {
  if (!js || start >= end || end > js_len) return false;
  if (ref_flags & BND_REF_PREV_UPDATE) return true;
  uint32_t q = bnd_skip_ws_and_comments(js, js_len, end);
  /* Unwrap closing parens of parenthesized LHS `(x) = 4` / `((x))++` */
  if (ref_flags & BND_REF_PREV_LPAREN) {
    while (q < js_len && js[q] == ')') q = bnd_skip_ws_and_comments(js, js_len, q + 1U);
  }
  if (q >= js_len) return false;
  if (q + 1U < js_len && ((js[q] == '+' && js[q + 1U] == '+') || (js[q] == '-' && js[q + 1U] == '-'))) return true;
  if (js[q] == '=') {
    if (q + 1U < js_len && (js[q + 1U] == '=' || js[q + 1U] == '>')) return false;
    return true;
  }
  if (q + 1U < js_len && js[q + 1U] == '=' &&
      (js[q] == '+' || js[q] == '-' || js[q] == '*' || js[q] == '/' || js[q] == '%' ||
       js[q] == '&' || js[q] == '|' || js[q] == '^')) {
    return true;
  }
  if (q + 2U < js_len && js[q + 2U] == '=' &&
      ((js[q] == '*' && js[q + 1U] == '*') || (js[q] == '<' && js[q + 1U] == '<') ||
       (js[q] == '>' && js[q + 1U] == '>') || (js[q] == '&' && js[q + 1U] == '&') ||
       (js[q] == '|' && js[q + 1U] == '|') || (js[q] == '?' && js[q + 1U] == '?'))) {
    return true;
  }
  if (q + 3U < js_len && js[q] == '>' && js[q + 1U] == '>' && js[q + 2U] == '>' && js[q + 3U] == '=') return true;
  /* `for (x of ...)` / `for (x in ...)` */
  if (q + 2U <= js_len && (memcmp(js + q, "of", 2U) == 0 || memcmp(js + q, "in", 2U) == 0) &&
      (q + 2U == js_len || !((js[q + 2U] >= 'a' && js[q + 2U] <= 'z') || (js[q + 2U] >= 'A' && js[q + 2U] <= 'Z') ||
                             (js[q + 2U] >= '0' && js[q + 2U] <= '9') || js[q + 2U] == '_' || js[q + 2U] == '$'))) {
    if (ref_flags & BND_REF_PREV_LPAREN) return true;
  }
  /* Destructuring assignment target `[x] = ...` / `[a, x] = ...` / `({ x } = ...)` / `({ a: x } = ...)` */
  if (js[q] == ']' || js[q] == '}' || js[q] == ',') return bnd_is_destructuring_target_from(memo, js, js_len, start, q, ref_flags);
  return false;
}

static bool bnd_let_decl_has_init(const bnd_mod_t *m, uint32_t d) {
  const bnd_decl_t *dc = &m->decls[d];
  const bnd_stmt_t *st = &m->stmts[dc->stmt_idx];
  if (!m->js || dc->name_start == UINT32_MAX) return true;
  /* Check whether THIS specific declarator `dc` sits inside a destructuring pattern (`[` or `{` still open at `dc->name_start`) */
  uint32_t stmt_start = (st->kind == BND_STMT_EXPORT_DECL) ? st->strip_prefix_end : st->start;
  uint32_t depth = 0U;
  uint8_t prev_sig = '=';
  for (uint32_t k = stmt_start; k < dc->name_start; ) {
    k = bnd_skip_ws_and_comments(m->js, dc->name_start, k);
    if (k >= dc->name_start) break;
    uint8_t c = m->js[k];
    if (c == '"' || c == '\'' || c == '`') {
      uint8_t q = c; k++;
      while (k < dc->name_start && m->js[k] != q) {
        if (m->js[k] == '\\' && k + 1U < dc->name_start) k += 2U;
        /* A substitution is code that may hold templates of its own (`${`(`}`) */
        else if (q == '`' && m->js[k] == '$' && k + 1U < dc->name_start && m->js[k + 1U] == '{') {
          k = bnd_skip_template_subst(m->js, dc->name_start, k + 1U);
        } else k++;
      }
      if (k < dc->name_start) k++;
      prev_sig = '0';
      continue;
    }
    /* Skip regex literals `/.../` (including character classes `[...]`) so `/[(]/` never alters `depth`! */
    if (c == '/' && (prev_sig == '=' || prev_sig == ',' || prev_sig == '(' || prev_sig == '[' ||
                     prev_sig == '{' || prev_sig == ':' || prev_sig == '?' || prev_sig == '!' ||
                     prev_sig == '&' || prev_sig == '|' || prev_sig == ';')) {
      k++;
      bool in_cls = false;
      while (k < dc->name_start) {
        if (m->js[k] == '\\' && k + 1U < dc->name_start) { k += 2U; continue; }
        if (m->js[k] == '[') in_cls = true;
        else if (m->js[k] == ']') in_cls = false;
        else if (m->js[k] == '/' && !in_cls) { k++; break; }
        k++;
      }
      prev_sig = '0';
      continue;
    }
    if (c == '[' || c == '{' || c == '(') depth++;
    else if ((c == ']' || c == '}' || c == ')') && depth > 0U) depth--;
    prev_sig = c;
    k++;
  }
  if (depth > 0U) return true; /* `dc` is inside a destructuring pattern, which always has an initializer */
  uint32_t scan_end = st->end;
  for (uint32_t dj = 0; dj < m->decl_count; dj++) {
    if (m->decls[dj].stmt_idx == dc->stmt_idx && m->decls[dj].name_start > dc->name_start &&
        m->decls[dj].name_start < scan_end) {
      scan_end = m->decls[dj].name_start;
    }
  }
  uint32_t p = bnd_skip_ws_and_comments(m->js, scan_end, dc->name_start + dc->name_len);
  return (p < scan_end && m->js[p] == '=');
}

static uint8_t *bnd_build_mod_imp_live(const bnd_mod_t *m);

/* Key of `cjs_snap_pairs`: no two pairs share one, and it is never 0 (the empty slot of the set). `chunk_plus1` is below
 * UINT32_MAX because chunk ids are non-negative `int32_t`, or -1. */
static inline uint64_t bnd_snap_pair_key(uint32_t chunk_plus1, uint32_t mod_id)
  _ensures(chunk_plus1 < 0xffffffffU ==>
           (return != 0ULL && return == (uint64_t)chunk_plus1 * 4294967296ULL + (uint64_t)mod_id + 1ULL))
{
  return (uint64_t)chunk_plus1 * 4294967296ULL + (uint64_t)mod_id + 1ULL;
}

static inline bool bnd_chunk_needs_cjs_snap(const bnd_graph_t *g, int32_t ci, uint32_t tm) {
  return bnd_u64_set_has(&g->cjs_snap_pairs, bnd_snap_pair_key((uint32_t)(ci + 1), tm));
}

/* True when the only `export *` of `m` is of a CommonJS module whose source shows `name`. No other star can
 * provide the name, and it is a name of the star even when the object lacks it at run time (it reads as
 * `undefined`, as in Node), so nothing is left to check when the bundle runs. */
static bool bnd_only_star_is_cjs_showing(const bnd_graph_t *g, const bnd_mod_t *m, const char *name) {
  int32_t only = -1;
  for (uint32_t r = 0; r < m->req_count; r++) {
    if (!m->reqs[r].is_star_reexport || m->reqs[r].ns_alias != NULL) continue;
    if (only >= 0 || m->reqs[r].is_external || m->reqs[r].target_mod < 0) return false;
    only = m->reqs[r].target_mod;
  }
  if (only < 0 || !g->mods[only].is_cjs) return false;
  bnd_cjs_names_t shown;
  memset(&shown, 0, sizeof(shown));
  bnd_scan_cjs_export_names(&g->mods[only], &shown);
  bool found = false;
  for (uint32_t i = 0; i < shown.count && !found; i++) found = strcmp(shown.names[i], name) == 0;
  bnd_cjs_names_free(&shown);
  return found;
}

static bool bnd_precompute_cjs_snap_needed(bnd_graph_t *g, const int32_t *mod_to_chunk, const uint8_t *lazy_mods) {
  /* ns_read[t]: the names that module t gets through its own `export *` are read when the bundle starts. Starts
   * with the modules that a live namespace import names and those that take a name through a star; an `export *`
   * of t in such a module then passes it on to t. The namespace that `import()` or `require()` returns is built
   * when that call runs, and reads the keys then. */
  uint8_t *ns_read = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
  if (!ns_read) return false;
  for (uint32_t i = 0; i < g->mod_count; i++) {
    const bnd_mod_t *pm = &g->mods[i];
    if (pm->import_count > 0U && !pm->is_cjs) {
      uint8_t *ns_live = bnd_build_mod_imp_live(pm);
      if (!ns_live) { free(ns_read); return false; }
      for (uint32_t ii = 0; ii < pm->import_count; ii++) {
        const bnd_import_binding_t *ib = &pm->imports[ii];
        if (!ib->is_namespace || !ns_live[ii] || ib->req_idx >= pm->req_count) continue;
        const int32_t nm = ib->origin_mod >= 0 ? ib->origin_mod : pm->reqs[ib->req_idx].target_mod;
        if (nm >= 0) ns_read[nm] = 1U;
      }
      free(ns_live);
    }
  }
  for (uint32_t i = 0; i < g->mod_count; i++) {
    const bnd_mod_t *cm = &g->mods[i];
    if (cm->is_cjs || !cm->any_live) continue;
    /* Split chunks hand the names of a star to each other through the namespace of the module. */
    if ((g->opts->flags & TMT_BND_OPT_SPLITTING) != 0) ns_read[i] = 1U;
    for (uint32_t d = 0; !ns_read[i] && d < cm->decl_count; d++) {
      if (cm->decls[d].is_star_synth || cm->decls[d].from_ns_prop) ns_read[i] = 1U;
    }
    for (uint32_t e = 0; !ns_read[i] && e < cm->export_count; e++) {
      if (cm->exports[e].is_star_synth) ns_read[i] = 1U;
    }
  }
  for (bool changed = true; changed;) {
    changed = false;
    for (uint32_t i = 0; i < g->mod_count; i++) {
      const bnd_mod_t *pm = &g->mods[i];
      if (!ns_read[i] || pm->is_cjs) continue;
      for (uint32_t r = 0; r < pm->req_count; r++) {
        const bnd_req_t *rq = &pm->reqs[r];
        if (rq->is_star_reexport && rq->target_mod >= 0 && !ns_read[rq->target_mod]) { ns_read[rq->target_mod] = 1U; changed = true; }
      }
    }
  }
  for (uint32_t i = 0; i < g->mod_count; i++) {
    const bnd_mod_t *cm = &g->mods[i];
    if (cm->is_cjs || (lazy_mods && lazy_mods[i])) continue;
    int32_t ci = mod_to_chunk ? mod_to_chunk[i] : 0;
    if (ci < 0) continue;
    if (cm->import_count > 0U) {
      uint8_t *imp_live = bnd_build_mod_imp_live(cm);
      if (!imp_live) { free(ns_read); return false; }
      for (uint32_t ii = 0; ii < cm->import_count; ii++) {
        const bnd_import_binding_t *ib = &cm->imports[ii];
        if (!imp_live[ii] || ib->is_default || ib->req_idx >= cm->req_count) continue;
        int32_t tm = (ib->is_namespace && ib->origin_mod >= 0) ? ib->origin_mod : cm->reqs[ib->req_idx].target_mod;
        if (tm >= 0 && g->mods[tm].is_cjs) {
          uint64_t k = bnd_snap_pair_key((uint32_t)(ci + 1), (uint32_t)tm);
          if (!bnd_u64_set_add(&g->cjs_snap_pairs, k)) { free(imp_live); free(ns_read); return false; }
          g->mods[tm].cjs_names_live = true;
        }
      }
      free(imp_live);
    }
    for (uint32_t e = 0; e < cm->export_count; e++) {
      const bnd_export_t *ex = &cm->exports[e];
      if (ex->reexport_req < 0 || ex->decl_idx < 0 || !ex->reexport_imported) continue;
      if (strcmp(ex->reexport_imported, "default") == 0) continue;
      int32_t tm = cm->reqs[ex->reexport_req].target_mod;
      if (tm < 0 || !g->mods[tm].is_cjs) continue;
      const bnd_decl_t *dc = &cm->decls[ex->decl_idx];
      if (!dc->cjs_reexport_idx_plus1 || !dc->canonical_name) continue;
      if (dc->stmt_idx < cm->stmt_count && cm->stmts[dc->stmt_idx].is_live) {
        uint64_t k = bnd_snap_pair_key((uint32_t)(ci + 1), (uint32_t)tm);
        if (!bnd_u64_set_add(&g->cjs_snap_pairs, k)) { free(ns_read); return false; }
        g->mods[tm].cjs_names_live = true;
      }
    }
    /* `export *` of a CommonJS module lists its names when a name of this module comes through the star, or when
     * the namespace of this module may be read. When every name is hidden by an export of this module and nothing
     * reads the namespace, the CommonJS module is only evaluated. */
    if (cm->any_live) {
      bool star_used = ns_read[i] != 0U;
      for (uint32_t r = 0; star_used && r < cm->req_count; r++) {
        const bnd_req_t *rq = &cm->reqs[r];
        if (rq->is_star_reexport && rq->target_mod >= 0 && g->mods[rq->target_mod].is_cjs) g->mods[rq->target_mod].cjs_names_live = true;
      }
    }
  }
  free(ns_read);
  return true;
}

static uint8_t *bnd_build_mod_imp_live(const bnd_mod_t *m) {
  if (!m->import_count) return NULL;
  uint8_t *imp_live = (uint8_t *)calloc(m->import_count, 1U);
  if (!imp_live) return NULL;
  /* A direct `eval` may read any import binding. */
  if (m->has_direct_eval) memset(imp_live, 1, m->import_count);
  for (uint32_t rfi = 0; rfi < m->ref_count; rfi++) {
    if ((m->refs[rfi].flags & BND_REF_IS_IMPORT) && m->refs[rfi].target_idx < m->import_count &&
        m->stmts[m->refs[rfi].stmt_idx].is_live) {
      imp_live[m->refs[rfi].target_idx] = 1U;
    }
  }
  return imp_live;
}

/* Whether the namespace object of import `ii` (`import * as ns`) is read: by a live reference (the predicate that
 * decides which named imports of CommonJS take their snapshot, `bnd_build_mod_imp_live`), or by an export of the local.
 * An unread namespace is not built, so its module's keys are not listed (no `ownKeys` call, as in Node). */
static bool bnd_ns_import_read(const bnd_mod_t *m, const uint8_t *imp_live, uint32_t ii) {
  const bnd_import_binding_t *ib = &m->imports[ii];
  if (!imp_live || imp_live[ii]) return true;
  if (!ib->local_name) return true;
  for (uint32_t e = 0; e < m->export_count; e++) {
    if (m->exports[e].local_name && strcmp(m->exports[e].local_name, ib->local_name) == 0) return true;
  }
  return false;
}

static bool bnd_req_can_reach_mod(const bnd_graph_t *g, uint32_t start_mod, uint32_t target_mod) {
  if (start_mod >= g->mod_count || target_mod >= g->mod_count) return false;
  if (start_mod == target_mod) return true;
  uint8_t stack_vis[256];
  uint32_t stack_q[256];
  uint8_t *vis = (g->mod_count <= 256U) ? stack_vis : (uint8_t *)calloc(g->mod_count, 1U);
  uint32_t *q = (g->mod_count <= 256U) ? stack_q : (uint32_t *)malloc((size_t)g->mod_count * sizeof(uint32_t));
  if (!vis || !q) {
    if (vis && vis != stack_vis) free(vis);
    if (q && q != stack_q) free(q);
    return true;
  }
  if (vis == stack_vis) memset(stack_vis, 0, g->mod_count);
  uint32_t qh = 0, qt = 0;
  vis[start_mod] = 1U;
  q[qt++] = start_mod;
  bool found = false;
  while (qh < qt && !found) {
    const bnd_mod_t *um = &g->mods[q[qh++]];
    for (uint32_t r = 0; r < um->req_count; r++) {
      const bnd_req_t *rq = &um->reqs[r];
      if (rq->kind == BND_REQ_DYNAMIC_IMPORT || rq->target_mod < 0) continue;
      uint32_t tm = (uint32_t)rq->target_mod;
      if (tm == target_mod) { found = true; break; }
      if (!vis[tm]) { vis[tm] = 1U; q[qt++] = tm; }
    }
  }
  if (vis != stack_vis) free(vis);
  if (q != stack_q) free(q);
  return found;
}

static bool bnd_cjs_req_has_prior_cycle(const bnd_graph_t *g, const bnd_mod_t *m, uint32_t mid, uint32_t r) {
  for (uint32_t k = 0; k < r && k < m->req_count; k++) {
    const bnd_req_t *krq = &m->reqs[k];
    if (krq->kind == BND_REQ_DYNAMIC_IMPORT || krq->target_mod < 0) continue;
    if (bnd_req_can_reach_mod(g, (uint32_t)krq->target_mod, mid)) return true;
  }
  return false;
}

static void emit_esm_cjs_req_bindings(tmt_min_buf_t *dst, const bnd_graph_t *g, const bnd_mod_t *m, uint32_t mid,
                                      uint32_t r, bool splitting, const int32_t *stub_of_mod, const int32_t *mod_to_chunk,
                                      const uint8_t *imp_live, bool emit_cjs_ns) {
  const bnd_req_t *rq = &m->reqs[r];
  if ((rq->kind != BND_REQ_IMPORT && rq->kind != BND_REQ_REEXPORT) ||
      rq->target_mod < 0 || !g->mods[rq->target_mod].is_cjs) return;
  bool has_cjs_reexp_decl = false;
  for (uint32_t e = 0; e < m->export_count; e++) {
    if (m->exports[e].reexport_req == (int32_t)r && m->exports[e].decl_idx >= 0 &&
        m->decls[m->exports[e].decl_idx].cjs_reexport_idx_plus1 != 0U &&
        m->decls[m->exports[e].decl_idx].canonical_name) {
      has_cjs_reexp_decl = true;
      break;
    }
  }
  bool handled_by_stub = (splitting && stub_of_mod && stub_of_mod[rq->target_mod] >= 0 &&
                          mod_to_chunk && mod_to_chunk[rq->target_mod] != mod_to_chunk[mid] &&
                          bnd_cjs_import_needs_stub(g, m, r));
  if (handled_by_stub) return;
  const char *bkw = (m->has_direct_eval && !bnd_cjs_req_has_prior_cycle(g, m, mid, r)) ? "const " : "var ";
  char line[256];
  if (rq->kind == BND_REQ_IMPORT) {
    bool has_cjs_imp_binding = false;
    if (imp_live) {
      for (uint32_t ii = 0; ii < m->import_count; ii++) {
        if (m->imports[ii].req_idx != r || m->imports[ii].is_namespace) continue;
        if (imp_live[ii]) { has_cjs_imp_binding = true; break; }
      }
    }
    bool need_local_reexp = has_cjs_reexp_decl;
    if (has_cjs_imp_binding || need_local_reexp) {
      /* Snapshot ONLY live-referenced CJS default/named imports (and local `export { n as result }` re-exports)
       * ONCE per import binding at evaluation time (matches Node ESM-CJS interop, avoids unused throwing getters). */
      bool emitted_req = false;
      for (uint32_t ii = 0; ii < m->import_count; ii++) {
        const bnd_import_binding_t *ib = &m->imports[ii];
        if (ib->req_idx != r || ib->is_namespace) continue;
        bool imp_used = (imp_live && imp_live[ii]);
        bool imp_reexp = false;
        if (ib->local_name) {
          for (uint32_t e = 0; e < m->export_count; e++) {
            const bnd_export_t *ex = &m->exports[e];
            if (ex->reexport_req == (int32_t)r && ex->decl_idx >= 0 && ex->local_name &&
                strcmp(ex->local_name, ib->local_name) == 0 &&
                m->decls[ex->decl_idx].cjs_reexport_idx_plus1 != 0U &&
                m->decls[ex->decl_idx].canonical_name) {
              imp_reexp = true;
              break;
            }
          }
        }
        if (!imp_used && !imp_reexp) continue;
        const char *iname = ib->cjs_imp_name;
        char fbuf[48];
        if (!iname) { snprintf(fbuf, sizeof(fbuf), "__cjs_imp_m%u_%u", mid, ii); iname = fbuf; }
        if (ib->is_default && !bnd_chunk_needs_cjs_snap(g, mod_to_chunk ? mod_to_chunk[mid] : 0, (uint32_t)rq->target_mod)) {
          buf_cstr(dst, bkw);
          buf_cstr(dst, iname);
          int ll = snprintf(line, sizeof(line), " = __require_m%u(1);\n", g->mods[rq->target_mod].runtime_name_id);
          if (ll > 0 && (size_t)ll < sizeof(line)) tmt_min_buf_append(dst, (const uint8_t *)line, (size_t)ll);
        } else if (ib->is_default) {
          if (!emitted_req) {
            emitted_req = true;
            int ll = snprintf(line, sizeof(line), "var __cjs_m%u_%u = __require_m%u(2);\n", g->mods[mid].runtime_name_id, r, g->mods[rq->target_mod].runtime_name_id);
            if (ll > 0 && (size_t)ll < sizeof(line)) tmt_min_buf_append(dst, (const uint8_t *)line, (size_t)ll);
          }
          buf_cstr(dst, bkw);
          buf_cstr(dst, iname);
          int ll = snprintf(line, sizeof(line), " = __cjs_m%u_%u.default;\n", g->mods[mid].runtime_name_id, r);
          if (ll > 0 && (size_t)ll < sizeof(line)) tmt_min_buf_append(dst, (const uint8_t *)line, (size_t)ll);
        } else if (ib->imported_name) {
          buf_cstr(dst, bkw);
          buf_cstr(dst, iname);
          int ll = snprintf(line, sizeof(line), " = __require_m%u(5, ", g->mods[rq->target_mod].runtime_name_id);
          if (ll > 0 && (size_t)ll < sizeof(line)) tmt_min_buf_append(dst, (const uint8_t *)line, (size_t)ll);
          bnd_json_append_escaped(dst, (const uint8_t *)ib->imported_name, strlen(ib->imported_name));
          buf_cstr(dst, ");\n");
        }
      }
      if (need_local_reexp) {
        for (uint32_t e = 0; e < m->export_count; e++) {
          const bnd_export_t *ex = &m->exports[e];
          if (ex->reexport_req != (int32_t)r || ex->decl_idx < 0) continue;
          const bnd_decl_t *dc = &m->decls[ex->decl_idx];
          if (!dc->cjs_reexport_idx_plus1 || !dc->canonical_name || !ex->reexport_imported) continue;
          const char *src_imp = NULL;
          if (ex->local_name) {
            for (uint32_t ii = 0; ii < m->import_count; ii++) {
              const bnd_import_binding_t *ib = &m->imports[ii];
              if (ib->req_idx == r && !ib->is_namespace && ib->local_name &&
                  strcmp(ib->local_name, ex->local_name) == 0) {
                src_imp = ib->cjs_imp_name;
                break;
              }
            }
          }
          buf_cstr(dst, bkw);
          buf_cstr(dst, dc->canonical_name);
          if (src_imp) {
            buf_cstr(dst, " = ");
            buf_cstr(dst, src_imp);
            buf_cstr(dst, ";\n");
          } else {
            if (strcmp(ex->reexport_imported, "default") == 0) {
              if (!emitted_req) {
                emitted_req = true;
                int ll = snprintf(line, sizeof(line), "var __cjs_m%u_%u = __require_m%u(2);\n", g->mods[mid].runtime_name_id, r, g->mods[rq->target_mod].runtime_name_id);
                if (ll > 0 && (size_t)ll < sizeof(line)) tmt_min_buf_append(dst, (const uint8_t *)line, (size_t)ll);
              }
              int ll = snprintf(line, sizeof(line), " = __cjs_m%u_%u.default;\n", g->mods[mid].runtime_name_id, r);
              if (ll > 0 && (size_t)ll < sizeof(line)) tmt_min_buf_append(dst, (const uint8_t *)line, (size_t)ll);
            } else {
              int ll = snprintf(line, sizeof(line), " = __require_m%u(5, ", g->mods[rq->target_mod].runtime_name_id);
              if (ll > 0 && (size_t)ll < sizeof(line)) tmt_min_buf_append(dst, (const uint8_t *)line, (size_t)ll);
              bnd_json_append_escaped(dst, (const uint8_t *)ex->reexport_imported, strlen(ex->reexport_imported));
              buf_cstr(dst, ");\n");
            }
          }
        }
      }
    } else {
      int ll = snprintf(line, sizeof(line), "__require_m%u(4);\n", g->mods[rq->target_mod].runtime_name_id);
      if (ll > 0 && (size_t)ll < sizeof(line)) tmt_min_buf_append(dst, (const uint8_t *)line, (size_t)ll);
    }
    if (emit_cjs_ns || splitting) {
      bool materialized_ns = false;
      for (uint32_t ii = 0; ii < m->import_count; ii++) {
        const bnd_import_binding_t *ib = &m->imports[ii];
        if (ib->req_idx != r || !ib->is_namespace || ib->ns_direct_only) continue;
        if (ib->origin_mod >= 0 && ib->origin_mod != rq->target_mod) continue;
        if (!bnd_ns_import_read(m, imp_live, ii)) continue;
        if (ib->ns_hoisted || !emit_cjs_ns) {
          if (!materialized_ns) {
            materialized_ns = true;
            int nl = snprintf(line, sizeof(line), "void %s[Symbol.toStringTag];\n", ib->ns_local_name);
            if (nl > 0 && (size_t)nl < sizeof(line)) tmt_min_buf_append(dst, (const uint8_t *)line, (size_t)nl);
          }
          continue;
        }
        int nl = snprintf(line, sizeof(line), "%s%s = __get_ns_m%u();\n", bkw, ib->ns_local_name, g->mods[rq->target_mod].runtime_name_id);
        if (nl > 0 && (size_t)nl < sizeof(line)) tmt_min_buf_append(dst, (const uint8_t *)line, (size_t)nl);
      }
    }
  } else if (has_cjs_reexp_decl) {
    /* Read from the CJS module's shared `__toESM` snapshot (`fn.s`) for named re-exports,
     * or `.d()` for default-only re-exports so Proxy `ownKeys` is never invoked unnecessarily. */
    bool emitted_reexp_snap = false;
    bool need_snap = bnd_chunk_needs_cjs_snap(g, mod_to_chunk ? mod_to_chunk[mid] : 0, (uint32_t)rq->target_mod);
    for (uint32_t e = 0; e < m->export_count; e++) {
      const bnd_export_t *ex = &m->exports[e];
      if (ex->reexport_req != (int32_t)r || ex->decl_idx < 0) continue;
      const bnd_decl_t *dc = &m->decls[ex->decl_idx];
      if (!dc->cjs_reexport_idx_plus1 || !dc->canonical_name || !ex->reexport_imported) continue;
      if (strcmp(ex->reexport_imported, "default") == 0 && !need_snap) {
        buf_cstr(dst, bkw);
        buf_cstr(dst, dc->canonical_name);
        int ll = snprintf(line, sizeof(line), " = __require_m%u(1);\n", g->mods[rq->target_mod].runtime_name_id);
        if (ll > 0 && (size_t)ll < sizeof(line)) tmt_min_buf_append(dst, (const uint8_t *)line, (size_t)ll);
      } else if (strcmp(ex->reexport_imported, "default") == 0) {
        if (!emitted_reexp_snap) {
          emitted_reexp_snap = true;
          int ll = snprintf(line, sizeof(line), "var __cjs_m%u_%u = __require_m%u(2);\n", g->mods[mid].runtime_name_id, r, g->mods[rq->target_mod].runtime_name_id);
          if (ll > 0 && (size_t)ll < sizeof(line)) tmt_min_buf_append(dst, (const uint8_t *)line, (size_t)ll);
        }
        buf_cstr(dst, bkw);
        buf_cstr(dst, dc->canonical_name);
        int ll = snprintf(line, sizeof(line), " = __cjs_m%u_%u.default;\n", g->mods[mid].runtime_name_id, r);
        if (ll > 0 && (size_t)ll < sizeof(line)) tmt_min_buf_append(dst, (const uint8_t *)line, (size_t)ll);
      } else {
        buf_cstr(dst, bkw);
        buf_cstr(dst, dc->canonical_name);
        int ll = snprintf(line, sizeof(line), " = __require_m%u(5, ", g->mods[rq->target_mod].runtime_name_id);
        if (ll > 0 && (size_t)ll < sizeof(line)) tmt_min_buf_append(dst, (const uint8_t *)line, (size_t)ll);
        bnd_json_append_escaped(dst, (const uint8_t *)ex->reexport_imported, strlen(ex->reexport_imported));
        buf_cstr(dst, ");\n");
      }
    }
  } else {
    int ll = snprintf(line, sizeof(line), "__require_m%u(4);\n", g->mods[rq->target_mod].runtime_name_id);
    if (ll > 0 && (size_t)ll < sizeof(line)) tmt_min_buf_append(dst, (const uint8_t *)line, (size_t)ll);
  }
}

/* The call that replaces `import(...)` of module `target` when it is bundled: `__import_m<target>()`, a helper
 * that the chunk defines outside user code, so a local `Promise` cannot change it and code on either side of
 * the strict function reaches it. With `keep_breaks`, line breaks of the replaced span `js[s, e)` follow the
 * call, so that every later line keeps its number (CommonJS code, whose lines map one to one; ES module code
 * maps its lines through the patches instead). Returns NULL when out of memory; the caller frees the result. */
static char *bnd_dyn_import_call(const uint8_t *js, uint32_t s, uint32_t e, uint32_t helper_id, bool keep_breaks) {
  size_t breaks = 0;
  for (uint32_t i = s; keep_breaks && i < e; i++) {
    if (js[i] == '\n' || js[i] == '\r') breaks++;
  }
  size_t cap = 48U + breaks;
  char *out = (char *)malloc(cap);
  if (!out) return NULL;
  int l = snprintf(out, cap, "__import_m%u()", helper_id);
  if (l < 0 || (size_t)l >= cap) { free(out); return NULL; }
  size_t o = (size_t)l;
  for (uint32_t i = s; keep_breaks && i < e; i++) {
    if (js[i] == '\n' || js[i] == '\r') out[o++] = (char)js[i];
  }
  out[o] = '\0';
  return out;
}


/* -------------------------------------------------------------------------
 * keepNames: the `.name` of a declaration that the bundle renames
 *
 * A function or class gets its `.name` from its declaration, or from the binding that an anonymous function or
 * class initializes. Renaming the binding (`helper` -> `helper$1`) changes it. With `keepNames`, a renamed
 * declaration gets its name back: a function declaration at the start of its module (it is hoisted), a class in
 * a static block before any other static code runs, and an anonymous function after its statement.
 * ------------------------------------------------------------------------- */

/* Skips white space and comments from `p`. */
static uint32_t bnd_kn_skip_ws(_array const uint8_t *js, uint32_t p, uint32_t end)
  _requires(js._length >= end && p <= end)
  _ensures(return >= p && return <= end)
  _ensures((return < end) ==> (js[return] != 32 && js[return] != 9 && js[return] != 10 && js[return] != 13 && js[return] != 12 && js[return] != 11))
  _ensures((end - p > 1U && js[p] == 47 && (js[p + 1U] == 47 || js[p + 1U] == 42)) ==> return > p)
{
  while (p < end)
    _invariant(_live(p) && p >= _old(p) && p <= end && js._length >= end)
    _decreases(end - p)
  {
    if (js[p] == ' ' || js[p] == '\t' || js[p] == '\n' || js[p] == '\r' || js[p] == '\f' || js[p] == '\v') {
      p++;
    } else if (js[p] == '/' && end - p > 1U && js[p + 1U] == '/') {
      p += 2U;
      while (p < end && js[p] != '\n' && js[p] != '\r')
        _invariant(_live(p) && p > _old(p) && p <= end && js._length >= end)
        _decreases(end - p)
      {
        p++;
      }
    } else if (js[p] == '/' && end - p > 1U && js[p + 1U] == '*') {
      p += 2U;
      while (end - p > 1U && !(js[p] == '*' && js[p + 1U] == '/'))
        _invariant(_live(p) && p > _old(p) && p <= end && js._length >= end)
        _decreases(end - p)
      {
        p++;
      }
      p = (end - p > 1U) ? p + 2U : end;
    } else {
      return p;
    }
  }
  return p;
}

static inline bool bnd_kn_id_byte(uint8_t c)
  _ensures(return == ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c == 95 || c == 36 || c >= 0x80U))
{
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '$' || c >= 0x80U;
}

/* True when the word `w[0..n)` stands at `p` and no identifier byte follows it before `end`. */
static bool bnd_kn_word_at_n(_array const uint8_t *js, uint32_t p, uint32_t end, _array const char *w, uint32_t n)
  _requires(js._length >= end && p <= end && w._length >= n)
  _ensures(n > end - p ==> !return)
  _ensures((n < end - p && ((js[p + n] >= 97 && js[p + n] <= 122) || (js[p + n] >= 65 && js[p + n] <= 90) ||
                            (js[p + n] >= 48 && js[p + n] <= 57) || js[p + n] == 95 || js[p + n] == 36 ||
                            js[p + n] >= 0x80U)) ==> !return)
{
  if (n > end - p) return false;
  if (n < end - p && bnd_kn_id_byte(js[p + n])) return false;
  return memcmp(js + p, w, n) == 0;
}

static bool bnd_kn_word_at(const uint8_t *js, uint32_t p, uint32_t end, const char *w) {
  return bnd_kn_word_at_n(js, p, end, w, (uint32_t)strlen(w));
}

/* From an opening bracket at `p`, the index after its closing bracket (strings, templates and comments skipped),
 * or `end`. */
static uint32_t bnd_kn_skip_group(_array const uint8_t *js, uint32_t p, uint32_t end)
  _requires(js._length >= end && p <= end)
  _ensures(return >= p && return <= end)
  _ensures((p < end) ==> return > p)
{
  uint32_t depth = 0;
  while (p < end)
    _invariant(_live(p) && _live(depth) && p >= _old(p) && p <= end && js._length >= end)
    _decreases(end - p)
  {
    if (js[p] == '"' || js[p] == '\'' || js[p] == '`') {
      uint8_t q = js[p];
      p++;
      while (p < end && js[p] != q)
        _invariant(_live(p) && p > _old(p) && p <= end && js._length >= end)
        _decreases(end - p)
      {
        if (js[p] == '\\' && end - p > 1U) p++;
        p++;
      }
      if (p < end) p++;
    } else if (js[p] == '/' && end - p > 1U && (js[p + 1U] == '/' || js[p + 1U] == '*')) {
      p = bnd_kn_skip_ws(js, p, end);
    } else if (js[p] == '(' || js[p] == '[' || js[p] == '{') {
      depth++;
      p++;
    } else if (js[p] == ')' || js[p] == ']' || js[p] == '}') {
      if (depth == 0U) return end;
      if (--depth == 0U) return p + 1U;
      p++;
    } else {
      p++;
    }
  }
  return end;
}

/* An anonymous function or class expression at `p`: 1 for a function or an arrow function, 2 for a class (with
 * `*out_lbrace` at the `{` of its body), 0 otherwise (a named one keeps its own name). */
static int bnd_kn_anon_fn_at(const uint8_t *js, uint32_t p, uint32_t end, uint32_t *out_lbrace) {
  p = bnd_kn_skip_ws(js, p, end);
  if (p >= end) return 0;
  if (bnd_kn_word_at(js, p, end, "class")) {
    uint32_t q = bnd_kn_skip_ws(js, p + 5U, end);
    if (q < end && js[q] == '{') { *out_lbrace = q; return 2; }
    if (!bnd_kn_word_at(js, q, end, "extends")) return 0;
    q += 7U;
    while (q < end) {
      q = bnd_kn_skip_ws(js, q, end);
      if (q >= end) return 0;
      uint8_t c = js[q];
      if (c == '{') { *out_lbrace = q; return 2; }
      if (c == '(' || c == '[') { q = bnd_kn_skip_group(js, q, end); continue; }
      if (bnd_kn_word_at(js, q, end, "class") || bnd_kn_word_at(js, q, end, "function")) return 0; /* not worth reading */
      q++;
    }
    return 0;
  }
  bool is_async = false;
  if (bnd_kn_word_at(js, p, end, "async")) {
    uint32_t q = bnd_kn_skip_ws(js, p + 5U, end);
    if (q < end && (bnd_kn_id_byte(js[q]) || js[q] == '(')) { is_async = true; p = q; }
  }
  if (bnd_kn_word_at(js, p, end, "function")) {
    uint32_t q = bnd_kn_skip_ws(js, p + 8U, end);
    if (q < end && js[q] == '*') q = bnd_kn_skip_ws(js, q + 1U, end);
    return (q < end && js[q] == '(') ? 1 : 0;
  }
  uint32_t q;
  if (js[p] == '(') {
    q = bnd_kn_skip_group(js, p, end);
  } else if (bnd_kn_id_byte(js[p]) && !(js[p] >= '0' && js[p] <= '9')) {
    q = p;
    while (q < end && bnd_kn_id_byte(js[q])) q++;
  } else {
    return 0;
  }
  (void)is_async;
  q = bnd_kn_skip_ws(js, q, end);
  return (q + 1U < end && js[q] == '=' && js[q + 1U] == '>') ? 1 : 0;
}

/* The `{` of the body of a class declaration whose name ends at `p`, or `end`. */
static uint32_t bnd_kn_class_decl_lbrace(const uint8_t *js, uint32_t p, uint32_t end) {
  uint32_t q = bnd_kn_skip_ws(js, p, end);
  if (q < end && js[q] == '{') return q;
  if (!bnd_kn_word_at(js, q, end, "extends")) return end;
  q += 7U;
  while (q < end) {
    q = bnd_kn_skip_ws(js, q, end);
    if (q >= end) return end;
    uint8_t c = js[q];
    if (c == '{') return q;
    if (c == '(' || c == '[') { q = bnd_kn_skip_group(js, q, end); continue; }
    if (bnd_kn_word_at(js, q, end, "class") || bnd_kn_word_at(js, q, end, "function")) return end;
    q++;
  }
  return end;
}

/* True when the class body from `lbrace` may define its own static `name` (`static name`, `static get name`,
 * `static ["name"]`, ...): its own name then stays. Reads every `static` word of the body, also in nested code,
 * so it may answer true for a body without one. */
static bool bnd_kn_class_has_static_name(const uint8_t *js, uint32_t lbrace, uint32_t end) {
  uint32_t close = bnd_kn_skip_group(js, lbrace, end);
  for (uint32_t p = lbrace + 1U; p + 6U <= close; p++) {
    if ((p > 0U && bnd_kn_id_byte(js[p - 1U])) || !bnd_kn_word_at(js, p, close, "static")) continue;
    uint32_t q = bnd_kn_skip_ws(js, p + 6U, close);
    for (int i = 0; i < 2; i++) {
      if (bnd_kn_word_at(js, q, close, "get") || bnd_kn_word_at(js, q, close, "set") || bnd_kn_word_at(js, q, close, "async")) {
        uint32_t r = bnd_kn_skip_ws(js, q + (js[q] == 'a' ? 5U : 3U), close);
        if (r < close && (bnd_kn_id_byte(js[r]) || js[r] == '[' || js[r] == '"' || js[r] == '\'' || js[r] == '*')) q = r;
      }
      if (q < close && js[q] == '*') q = bnd_kn_skip_ws(js, q + 1U, close);
    }
    if (bnd_kn_word_at(js, q, close, "name") || (q < close && js[q] == '[')) return true;
    if (q + 6U <= close && (js[q] == '"' || js[q] == '\'') && memcmp(js + q + 1U, "name", 4U) == 0 && js[q + 5U] == js[q]) return true;
  }
  return false;
}

/* `Object.defineProperty(<target>, "name", { value: "<name>", configurable: true });` */
static void bnd_kn_append_name_arg(tmt_min_buf_t *b, const char *name) {
  buf_cstr(b, ", \"name\", { __proto__: null, value: ");
  bnd_json_append_escaped(b, (const uint8_t *)name, strlen(name));
  buf_cstr(b, ", configurable: true })");
}

static void bnd_kn_append_fix(tmt_min_buf_t *b, const char *target, const char *name) {
  buf_cstr(b, "Object.defineProperty(");
  buf_cstr(b, target);
  buf_cstr(b, ", \"name\", { __proto__: null, value: ");
  bnd_json_append_escaped(b, (const uint8_t *)name, strlen(name));
  buf_cstr(b, ", configurable: true });");
}

static void emit_module_worker(void *vctx, uint32_t mid) {
  emit_ctx_t *ectx = (emit_ctx_t *)vctx;
  bnd_graph_t *g = ectx->g;
  bnd_mod_t *m = &g->mods[mid];
  if (!m->any_live) return;

  tmt_min_buf_init(&m->emitted);

  /* CJS module: wrap in `__commonJS((exports, module) => { ... })` (Astra Must Fix #6) */
  if (m->is_cjs) {
    char hdr[96];
    bool is_lazy_cjs = (!ectx->splitting && ectx->lazy_mods && ectx->lazy_mods[mid]);
    int hlen = is_lazy_cjs
      ? snprintf(hdr, sizeof(hdr), "__require_m%u = __commonJS(function(exports, module) {\n", m->runtime_name_id)
      : snprintf(hdr, sizeof(hdr), "var __require_m%u = __commonJS(function(exports, module) {\n", m->runtime_name_id);
    bnd_rt_n(&m->emitted, m->hn, hdr, (size_t)hlen);

    /* Rewrite internal `require('...')` calls to `__require_mK()`, and internal dynamic `import('...')`
     * the same way as in an ES module (see `emit_module_worker` step 3 below): the target is part of
     * the bundle, so the original specifier must not reach the output. */
    /* Defer wrapper suffixes until all nested requests in import options have been emitted. */
    uint32_t *wrapper_ends = NULL;
    uint32_t depth = 0, cursor = 0;
    for (uint32_t r = 0; r < m->req_count; r++) {
      bnd_req_t *rq = &m->reqs[r];
      if ((rq->kind != BND_REQ_REQUIRE && rq->kind != BND_REQ_DYNAMIC_IMPORT) || rq->target_mod < 0) continue;
      /* Requests are recorded in source order; never copy backwards if one is not. */
      if (rq->start < cursor || rq->end < rq->start || rq->end > m->js_len) continue;
      while (depth && wrapper_ends[depth - 1U] <= rq->start) {
        uint32_t end = wrapper_ends[--depth];
        if (end < cursor) { m->emitted.oom = true; break; }
        tmt_min_buf_append(&m->emitted, m->js + cursor, end - cursor);
        buf_cstr(&m->emitted, ".then((__m) => __m.default())");
        cursor = end;
      }
      if (rq->kind == BND_REQ_DYNAMIC_IMPORT) {
        const char *chunk_name = NULL;
        uint32_t rep_start = rq->start, rep_end = rq->end;
        if (ectx->splitting && ectx->chunk_file_names && ectx->mod_to_chunk) {
          int32_t cid = ectx->mod_to_chunk[rq->target_mod];
          if (ectx->facade_of_mod && ectx->facade_of_mod[rq->target_mod] >= 0) cid = ectx->facade_of_mod[rq->target_mod];
          if (cid < 0 || !ectx->chunk_file_names[cid]) continue;
          if (rq->spec_start < rq->start || rq->spec_end < rq->spec_start || rq->spec_end > rq->end) continue;
          if ((g->mods[rq->target_mod].is_cjs || g->mods[rq->target_mod].has_int_cjs_star) &&
              g->mods[rq->target_mod].dyn_ns_chunk_name) {
            if (!wrapper_ends) wrapper_ends = calloc(m->req_count, sizeof(*wrapper_ends));
            if (!wrapper_ends) { m->emitted.oom = true; break; }
            wrapper_ends[depth++] = rq->end;
            chunk_name = g->mods[rq->target_mod].dyn_ns_chunk_name;
          } else {
            chunk_name = ectx->chunk_file_names[cid];
          }
          rep_start = rq->spec_start;
          rep_end = rq->spec_end;
        } else if (ectx->splitting) {
          continue;
        }
        char *dyn = chunk_name ? NULL : bnd_dyn_import_call(m->js, rep_start, rep_end, g->mods[rq->target_mod].runtime_name_id, true);
        if (!chunk_name && !dyn) {
          m->emitted.oom = true;
          continue;
        }
        if (rep_start > cursor) tmt_min_buf_append(&m->emitted, m->js + cursor, rep_start - cursor);
        if (chunk_name) {
          buf_cstr(&m->emitted, "'./");
          BND_CHUNK_TEXT(&m->emitted, chunk_name);
          buf_cstr(&m->emitted, "'");
          /* CommonJS lines map one to one: keep the line breaks of a replaced multi-line `import(...)` after the
           * replacement (`bnd_dyn_import_call` does the same), so that later lines keep their numbers. */
          for (uint32_t bi = rep_start; bi < rep_end; bi++) {
            if (m->js[bi] == '\n' || m->js[bi] == '\r') tmt_min_buf_append(&m->emitted, m->js + bi, 1U);
          }
        } else buf_cstr(&m->emitted, dyn);
        cursor = rep_end;
        free(dyn);
        continue;
      }
      if (rq->start > cursor && rq->start <= m->js_len) {
        tmt_min_buf_append(&m->emitted, m->js + cursor, rq->start - cursor);
      }
      char call[64];
      int clen = 0;
      if (g->mods[rq->target_mod].is_cjs) {
        clen = snprintf(call, sizeof(call), "__require_m%u()", g->mods[rq->target_mod].runtime_name_id);
      } else if (!ectx->splitting && ectx->lazy_mods && ectx->lazy_mods[rq->target_mod]) {
        clen = snprintf(call, sizeof(call), g->mods[rq->target_mod].is_json ? "__lazy_ns_m%u.default" : "__lazy_ns_m%u", g->mods[rq->target_mod].runtime_name_id);
      } else if (ectx->splitting && ectx->mod_to_chunk && ectx->cplans &&
                 ectx->mod_to_chunk[rq->target_mod] >= 0 &&
                 ectx->mod_to_chunk[rq->target_mod] != ectx->mod_to_chunk[mid] &&
                 ectx->cplans[ectx->mod_to_chunk[rq->target_mod]].entry_mod == rq->target_mod &&
                 !g->mods[rq->target_mod].has_int_cjs_star) {
        clen = snprintf(call, sizeof(call), g->mods[rq->target_mod].is_json ? "__ns_ext_m%u.default" : "__ns_ext_m%u", g->mods[rq->target_mod].runtime_name_id);
      } else {
        clen = snprintf(call, sizeof(call), g->mods[rq->target_mod].is_json ? "__get_ns_m%u().default" : "__get_ns_m%u()", g->mods[rq->target_mod].runtime_name_id);
      }
      tmt_min_buf_append(&m->emitted, (const uint8_t *)call, (size_t)clen);
      cursor = rq->end;
    }
    while (depth) {
      uint32_t end = wrapper_ends[--depth];
      if (end < cursor) { m->emitted.oom = true; break; }
      tmt_min_buf_append(&m->emitted, m->js + cursor, end - cursor);
      buf_cstr(&m->emitted, ".then((__m) => __m.default())");
      cursor = end;
    }
    free(wrapper_ends);
    if (cursor < m->js_len) {
      tmt_min_buf_append(&m->emitted, m->js + cursor, m->js_len - cursor);
    }
    bool emitted_names = false;
    if (m->cjs_names_live) {
      /* Pass statically-visible export names to `__commonJS(cb, names)` so `snap(m)` at first ESM evaluation
       * records present/absent keys without invoking Proxy `ownKeys` and prevents post-eval additions from leaking. */
      bnd_cjs_names_t names;
      memset(&names, 0, sizeof(names));
      bnd_scan_cjs_export_names(m, &names);
      if (!names.oom && names.count > 0U) {
        bool has_named = false;
        for (uint32_t ni = 0; ni < names.count; ni++) {
          const char *nm = names.names[ni];
          if (strcmp(nm, "default") != 0 && strcmp(nm, "__esModule") != 0) { has_named = true; break; }
        }
        if (has_named) {
          tmt_min_buf_append(&m->emitted, (const uint8_t *)"\n}, [", 5U);
          bool first = true;
          for (uint32_t ni = 0; ni < names.count; ni++) {
            const char *nm = names.names[ni];
            /* `default` and `__esModule` are resolved lazily by `gd` / `__toESM`, never pre-read into `sv`. */
            if (strcmp(nm, "default") == 0 || strcmp(nm, "__esModule") == 0) continue;
            if (!first) tmt_min_buf_append(&m->emitted, (const uint8_t *)", ", 2U);
            first = false;
            bnd_json_append_escaped(&m->emitted, (const uint8_t *)nm, strlen(nm));
          }
          tmt_min_buf_append(&m->emitted, (const uint8_t *)"]);\n", 4U);
          emitted_names = true;
        }
      }
      bnd_cjs_names_free(&names);
    }
    if (!emitted_names) {
      const char *ftr = "\n});\n";
      tmt_min_buf_append(&m->emitted, (const uint8_t *)ftr, strlen(ftr));
    }
    return;
  }

  /* ESM module: emit live statements with minimal scope-hoisted patches */
  /* First, if any static import/re-export targets a CJS module, run its wrapper (and bind re-exported names).
   * In non-split ESM-entry CJS output, Stage 5c emits these at the exact DFS dependency edge instead so named
   * bindings are snapshotted before any subsequent dependency mutates the CJS module's exports. */
  int32_t my_ci = ectx->mod_to_chunk ? ectx->mod_to_chunk[mid] : 0;
  bool defer_cjs_dep = (!ectx->splitting && !ectx->hoisted_eager_cjs &&
                        !(ectx->lazy_mods && ectx->lazy_mods[mid]) &&
                        ectx->cplans && my_ci >= 0 &&
                        !(ectx->cplans[my_ci].entry_mod >= 0 && g->mods[ectx->cplans[my_ci].entry_mod].is_cjs));
  if (!defer_cjs_dep) {
    const bnd_mod_t *my_entry = (ectx->cplans && my_ci >= 0 && ectx->cplans[my_ci].entry_mod >= 0)
      ? &g->mods[ectx->cplans[my_ci].entry_mod] : NULL;
    uint8_t *mod_imp_live = NULL;
    bool mod_imp_live_ready = false;
    for (uint32_t r = 0; r < m->req_count; r++) {
      if (!ectx->splitting && ectx->is_cjs_output && m->reqs[r].is_external && m->reqs[r].kind == BND_REQ_IMPORT) {
        bool live_ext = false;
        for (uint32_t s = 0; s < m->stmt_count; s++) {
          if (m->stmts[s].is_external_import && m->stmts[s].kind == BND_STMT_IMPORT &&
              m->stmts[s].start == m->reqs[r].start) {
            live_ext = m->stmts[s].is_live;
            break;
          }
        }
        if (live_ext) emit_cjs_ext_import_stmt(&m->emitted, g, m, mid, r, "require", ectx->ext_snap_name, my_entry);
        continue;
      }
      if (!mod_imp_live_ready && m->import_count > 0U && m->reqs[r].kind == BND_REQ_IMPORT &&
          m->reqs[r].target_mod >= 0 && g->mods[m->reqs[r].target_mod].is_cjs) {
        mod_imp_live = bnd_build_mod_imp_live(m);
        if (!mod_imp_live) { m->emitted.oom = true; break; }
        mod_imp_live_ready = true;
      }
      emit_esm_cjs_req_bindings(&m->emitted, g, m, mid, r, ectx->splitting, ectx->stub_of_mod, ectx->mod_to_chunk, mod_imp_live, false);
    }
    free(mod_imp_live);
  }

  /* Materialize namespace objects `import * as ns from './target'` as shared spec-compliant MNOs.
   * For lazy modules (!splitting && lazy_mods[mid]), these bindings are emitted BEFORE `yield;` in
   * the lazy generator header so hoisted functions can read them during link/cyclic eval! */
  if (ectx->splitting || !ectx->lazy_mods || !ectx->lazy_mods[mid]) {
    uint8_t *ns_live = m->import_count ? bnd_build_mod_imp_live(m) : NULL;
    if (m->import_count && !ns_live) m->emitted.oom = true;
    for (uint32_t ii = 0; ii < m->import_count && ns_live; ii++) {
      bnd_import_binding_t *ib = &m->imports[ii];
      if (!ib->is_namespace || ib->ns_direct_only) continue;
      if (!bnd_ns_import_read(m, ns_live, ii)) continue;
      int32_t tm = (ib->origin_mod >= 0) ? ib->origin_mod : m->reqs[ib->req_idx].target_mod;
      if (tm < 0) continue;
      if (!ectx->splitting && ectx->lazy_mods && ectx->lazy_mods[tm]) continue; /* uses __lazy_ns_mK directly */
      if ((ib->origin_mod < 0 || ib->origin_mod == tm) && ib->req_idx < m->req_count &&
          m->reqs[ib->req_idx].target_mod == tm && g->mods[tm].is_cjs) continue;
      char ns_hdr[128];
      int nl = snprintf(ns_hdr, sizeof(ns_hdr), "const %s = __get_ns_m%u();\n", ib->ns_local_name, g->mods[tm].runtime_name_id);
      if (nl > 0 && (size_t)nl < sizeof(ns_hdr)) {
        tmt_min_buf_append(&m->emitted, (const uint8_t *)ns_hdr, (size_t)nl);
      }
    }
    free(ns_live);
  }

  /* Collect all byte patches for live statements */
  bool keep_names = (g->opts->flags & TMT_BND_OPT_KEEP_NAMES) != 0;
  uint32_t pcap = m->decl_count * 3U + m->ref_count * 3U + m->req_count * 2U + 16U;
  uint32_t tcap = pcap;
  patch_t *patches = (patch_t *)malloc((size_t)pcap * sizeof(patch_t));
  char **temp_strs = (char **)calloc(tcap, sizeof(char *));
  uint32_t pcount = 0;
  uint32_t tcount = 0;
  if (!patches || !temp_strs) {
    free(patches);
    free(temp_strs);
    m->emit_failed = true;
    return;
  }

  /* 1. Declaration name renames (only when canonical_name differs from original name),
   *    or rename hoisted `export function f()` to `__hfn_<d>` so JS hoists it before `yield;`
   *    while link-time `<canon> = __hfn_<d>` binds the mutable chunk-top `let <canon>;` (Sol R3 #1 & #3) */
  uint32_t last_stripped_var_kw_plus1 = 0;
  for (uint32_t d = 0; d < m->decl_count; d++) {
    bnd_decl_t *dc = &m->decls[d];
    if (!m->stmts[dc->stmt_idx].is_live) continue;
    if (dc->name_start == UINT32_MAX || !dc->canonical_name) continue;
    if (dc->hoist_to_chunk_top && m->stmts[dc->stmt_idx].kind == BND_STMT_OTHER &&
        dc->kind == BND_DECL_VAR && dc->block_var_kw_start_plus1 != 0U) {
      if (dc->block_var_is_destr) {
        m->emit_failed = true;
        if (!m->parse_error) m->parse_error = bnd_strdup("Destructuring `var` inside a block in a hoisted/TLA module is not supported");
        break;
      }
      if (dc->block_var_kw_start_plus1 != last_stripped_var_kw_plus1) {
        uint32_t kw_start = dc->block_var_kw_start_plus1 - 1U;
        if (kw_start + 3U <= m->js_len) {
          patches[pcount++] = (patch_t){ kw_start, kw_start + 3U, "   ", false, 0 };
        }
        last_stripped_var_kw_plus1 = dc->block_var_kw_start_plus1;
      }
      /* If this uninitialized `var v` ends with ASI before `(`, `[`, template, regex `/`, `+`, or `-` on the next line,
       * stripping `var` leaves `v` as an expression statement that would merge with the next line. Terminate with `;`. */
      uint32_t after = dc->name_start + dc->name_len;
      uint32_t st_end = m->stmts[dc->stmt_idx].end <= m->js_len ? m->stmts[dc->stmt_idx].end : m->js_len;
      bool saw_nl = false;
      while (after < st_end) {
        uint8_t ch = m->js[after];
        if (ch == ' ' || ch == '\t' || ch == '\f' || ch == '\v') { after++; continue; }
        if (ch == '\n' || ch == '\r') { saw_nl = true; after++; continue; }
        if (ch == 0xE2U && after + 2U < st_end && m->js[after + 1U] == 0x80U &&
            (m->js[after + 2U] == 0xA8U || m->js[after + 2U] == 0xA9U)) {
          saw_nl = true;
          after += 3U;
          continue;
        }
        if (ch == '/' && after + 1U < st_end && m->js[after + 1U] == '/') {
          after += 2U;
          while (after < st_end && m->js[after] != '\n' && m->js[after] != '\r') {
            if (m->js[after] == 0xE2U && after + 2U < st_end && m->js[after + 1U] == 0x80U &&
                (m->js[after + 2U] == 0xA8U || m->js[after + 2U] == 0xA9U)) break;
            after++;
          }
          continue;
        }
        if (ch == '/' && after + 1U < st_end && m->js[after + 1U] == '*') {
          after += 2U;
          while (after + 1U < st_end && !(m->js[after] == '*' && m->js[after + 1U] == '/')) {
            if (m->js[after] == '\n' || m->js[after] == '\r') saw_nl = true;
            else if (m->js[after] == 0xE2U && after + 2U < st_end && m->js[after + 1U] == 0x80U &&
                     (m->js[after + 2U] == 0xA8U || m->js[after + 2U] == 0xA9U)) saw_nl = true;
            after++;
          }
          if (after + 1U < st_end) after += 2U;
          continue;
        }
        break;
      }
      if (saw_nl && after < st_end &&
          (m->js[after] == '(' || m->js[after] == '[' || m->js[after] == '`' ||
           m->js[after] == '/' || m->js[after] == '+' || m->js[after] == '-')) {
        patches[pcount++] = (patch_t){ dc->name_start + dc->name_len, dc->name_start + dc->name_len, ";", false, 0 };
      }
    }
    if (dc->hoist_to_chunk_top && dc->kind == BND_DECL_FUNCTION) {
      char hfn[48];
      bnd_pick_hfn_name(m, d, hfn, sizeof(hfn));
      if (hfn[0]) {
        char *dup = bnd_strdup(hfn);
        if (dup) {
          temp_strs[tcount++] = dup;
          patches[pcount++] = (patch_t){ dc->name_start, dc->name_start + dc->name_len, dup, false, 0 };
        }
      }
    } else if (dc->hoist_to_chunk_top && dc->kind == BND_DECL_CLASS) {
      /* Keep the original class name inside `<canon> = (class OrigName { ... })` so `C.name`
       * and internal immutable self-references inside class methods match ECMA-262! */
    } else if (dc->hoist_to_chunk_top && dc->kind == BND_DECL_LET && !bnd_let_decl_has_init(m, d)) {
      /* Uninitialized hoisted `let x;` -> emit `<canon> = void 0` so chunk-top `__esmR.tdz` is overwritten! */
      size_t need = strlen(dc->canonical_name) + 12U;
      char *dup = (char *)malloc(need);
      if (!dup) { m->emit_failed = true; break; }
      snprintf(dup, need, "%s = void 0", dc->canonical_name);
      temp_strs[tcount++] = dup;
      patches[pcount++] = (patch_t){ dc->name_start, dc->name_start + dc->name_len, dup, false, 0 };
    } else if (strcmp(dc->name, dc->canonical_name) != 0) {
      patches[pcount++] = (patch_t){ dc->name_start, dc->name_start + dc->name_len, dc->canonical_name, dc->is_shorthand, 0 };
    }
  }

  /* keepNames (see bnd_kn_anon_fn_at): fixes for function declarations go before the statements, fixes for
   * anonymous functions after their statement (`kn_after[s]`), and a class gets a static block. */
  tmt_min_buf_t kn_pre;
  tmt_min_buf_init(&kn_pre);
  tmt_min_buf_t *kn_after = NULL;
  if (keep_names && m->js && !m->emit_failed) {
    kn_after = (tmt_min_buf_t *)calloc(m->stmt_count ? m->stmt_count : 1U, sizeof(tmt_min_buf_t));
    if (!kn_after) m->emit_failed = true;
  }
  for (uint32_t d = 0; kn_after && d < m->decl_count; d++) {
    bnd_decl_t *dc = &m->decls[d];
    if (!m->stmts[dc->stmt_idx].is_live || !dc->canonical_name || dc->hoist_to_chunk_top || dc->is_shorthand) continue;
    const bnd_stmt_t *st = &m->stmts[dc->stmt_idx];
    uint32_t st_end = st->end <= m->js_len ? st->end : m->js_len;
    /* An anonymous `export default` takes the name "default". */
    const char *orig = dc->name_start == UINT32_MAX ? "default" : dc->name;
    if (!orig || strcmp(orig, dc->canonical_name) == 0) continue;
    uint32_t lbrace = UINT32_MAX;
    uint32_t init_eq = UINT32_MAX;
    int anon = 0;
    if (dc->kind == BND_DECL_FUNCTION) {
      if (dc->name_start == UINT32_MAX && !st->is_anon_default_fn) continue;
      bnd_kn_append_fix(&kn_pre, dc->canonical_name, orig);
      tmt_min_buf_push(&kn_pre, '\n');
      continue;
    }
    if (dc->kind == BND_DECL_CLASS) {
      if (dc->name_start == UINT32_MAX) continue;
      lbrace = bnd_kn_class_decl_lbrace(m->js, dc->name_start + dc->name_len, st_end);
      if (lbrace >= st_end) continue;
      anon = 2;
    } else if (dc->kind == BND_DECL_DEFAULT_EXPR) {
      if (st->kind != BND_STMT_EXPORT_DEFAULT || st->default_expr_start >= st_end) continue;
      anon = bnd_kn_anon_fn_at(m->js, st->default_expr_start, st_end, &lbrace);
    } else if (dc->name_start != UINT32_MAX) {
      /* `const/let/var name = <anonymous function or class>` */
      uint32_t q = bnd_kn_skip_ws(m->js, dc->name_start + dc->name_len, st_end);
      if (dc->anon_init_kind != 0 && dc->anon_init_end > q && dc->anon_init_end <= st_end && q < st_end && m->js[q] == '=') {
        anon = bnd_kn_anon_fn_at(m->js, q + 1U, st_end, &lbrace);
        if (anon != (int)dc->anon_init_kind) anon = 0;
        init_eq = q;
      }
    }
    if (anon == 1 && init_eq != UINT32_MAX) {
      /* `f = () => 0` -> `f = Object.defineProperty(() => 0, "name", { ... })`: the name is set where the function
       * is created, before a later declarator of the statement reads it, freezes the function or assigns the
       * binding. */
      tmt_min_buf_t fix;
      tmt_min_buf_init(&fix);
      bnd_kn_append_name_arg(&fix, orig);
      char *tail = fix.oom ? NULL : bnd_strndup((const char *)fix.data, fix.len);
      tmt_min_buf_free(&fix);
      if (!tail) { m->emit_failed = true; break; }
      temp_strs[tcount++] = tail;
      patches[pcount++] = (patch_t){ init_eq, init_eq + 1U, "= Object.defineProperty(", false, 0 };
      patches[pcount++] = (patch_t){ dc->anon_init_end, dc->anon_init_end, tail, false, 0 };
    } else if (anon == 1) {
      bnd_kn_append_fix(&kn_after[dc->stmt_idx], dc->canonical_name, orig);
    } else if (anon == 2 && !bnd_kn_class_has_static_name(m->js, lbrace, st_end)) {
      tmt_min_buf_t fix;
      tmt_min_buf_init(&fix);
      buf_cstr(&fix, " static { ");
      bnd_kn_append_fix(&fix, "this", orig);
      buf_cstr(&fix, " }");
      char *dup = fix.oom ? NULL : bnd_strndup((const char *)fix.data, fix.len);
      tmt_min_buf_free(&fix);
      if (!dup) { m->emit_failed = true; break; }
      temp_strs[tcount++] = dup;
      patches[pcount++] = (patch_t){ lbrace + 1U, lbrace + 1U, dup, false, 0 };
    }
  }
  if (kn_pre.oom) m->emit_failed = true;

  /* 2. Reference patches (local decl renames & cross-module import rewrites) */
  for (uint32_t r = 0; r < m->ref_count; r++) {
    bnd_ref_t *rf = &m->refs[r];
    if (!m->stmts[rf->stmt_idx].is_live) continue;
    if (rf->flags & BND_REF_FREE_ARGUMENTS) {
      if (!ectx->splitting && (ectx->lazy_mods[mid] || (ectx->esm_in_function && bnd_mod_is_known_esm(m)))) {
        const char *read = ectx->args_read;
        if (rf->flags & BND_REF_ARGUMENTS_TYPEOF_OPERATOR) read = ectx->args_helper;
        if (rf->flags & BND_REF_TYPEOF_ARGUMENTS) read = "(1)";
        patches[pcount++] = (patch_t){ rf->start, rf->start + rf->len, read, (rf->flags & BND_REF_SHORTHAND) != 0, 0 };
        m->uses_args_helper = true;
      }
      continue;
    }
    if (rf->flags & BND_REF_IS_IMPORT) {
      bnd_import_binding_t *ib = &m->imports[rf->target_idx];
      const char *rep = NULL;
      /* A namespace is that of the module it was made from, which `import { z } from "./barrel"` with `export * as z
       * from "./impl"` reaches through the barrel. Any other name is read from the module that the import names. */
      int32_t tm = (ib->is_namespace && ib->origin_mod >= 0) ? ib->origin_mod : m->reqs[ib->req_idx].target_mod;
      if (!ectx->splitting && ectx->lazy_mods && tm >= 0 && ectx->lazy_mods[tm]) {
        /* Target module is a lazily-evaluated/promoted module: read live binding through its shared `__lazy_ns_mK`.
         * Always wrap non-namespace bindings as `(0, __lazy_ns_mK["f"])` so EVERY call form (`f()`, `(f)()`,
         * comment-separated `f ()`, `f?. ()`, tagged templates) preserves `this === undefined` in strict mode! (Sol R3 #4) */
        tmt_min_buf_t rtmp;
        tmt_min_buf_init(&rtmp);
        if (!ib->is_namespace) buf_cstr(&rtmp, "(0, ");
        char pfx[48];
        int pl = snprintf(pfx, sizeof(pfx), "__lazy_ns_m%u", g->mods[tm].runtime_name_id);
        if (pl > 0 && (size_t)pl < sizeof(pfx)) tmt_min_buf_append(&rtmp, (const uint8_t *)pfx, (size_t)pl);
        if (!ib->is_namespace) {
          const char *pname = ib->is_default ? "default" : (ib->imported_name ? ib->imported_name : "");
          tmt_min_buf_push(&rtmp, '[');
          bnd_json_append_escaped(&rtmp, (const uint8_t *)pname, strlen(pname));
          buf_cstr(&rtmp, "])");
        }
        if (!rtmp.oom) {
          char *dup = bnd_strndup((const char *)rtmp.data, rtmp.len);
          if (dup) { temp_strs[tcount++] = dup; rep = dup; }
        }
        tmt_min_buf_free(&rtmp);
      } else if (ib->is_namespace && ib->ns_direct_only && tm >= 0) {
        uint32_t ps = 0, pe = 0;
        if (bnd_parse_ns_prop_access(&m->destr_memo, m->js, m->js_len, rf->start, rf->start + rf->len, rf->flags, &ps, &pe, NULL)) {
          const bnd_ns_export_t *re = bnd_find_resolved_export(&g->mods[tm], m->js + ps, pe - ps);
          if (re && re->decl_idx >= 0 && re->mod_id >= 0) {
            const bnd_mod_t *om = &g->mods[re->mod_id];
            const bnd_decl_t *od = &om->decls[re->decl_idx];
            const bnd_export_t *ext_ex = ectx->is_cjs_output ? bnd_find_ext_named_reexport(om, re->decl_idx) : NULL;
            bool cross_entry_val = (ectx->splitting && ectx->mod_to_chunk && ectx->cplans &&
                                    ectx->mod_to_chunk[re->mod_id] >= 0 &&
                                    ectx->mod_to_chunk[re->mod_id] != ectx->mod_to_chunk[mid] &&
                                    ectx->cplans[ectx->mod_to_chunk[re->mod_id]].entry_mod == re->mod_id);
            if ((od->ext_multi_star || od->from_ns_prop) && od->canonical_name && !cross_entry_val) {
              tmt_min_buf_t rtmp;
              tmt_min_buf_init(&rtmp);
              emit_ext_multi_star_read(&rtmp, om, re->decl_idx);
              char *dup = (!rtmp.oom) ? bnd_strndup((const char *)rtmp.data, rtmp.len) : NULL;
              tmt_min_buf_free(&rtmp);
              if (!dup) { m->emit_failed = true; break; }
              temp_strs[tcount++] = dup;
              patches[pcount++] = (patch_t){ rf->start, pe, dup, false, 0 };
              continue;
            } else if (ext_ex) {
              bool wrap_val = !(rf->flags & BND_REF_PREV_NEW) && strcmp(ext_ex->reexport_imported, "default") == 0;
              tmt_min_buf_t rtmp;
              tmt_min_buf_init(&rtmp);
              if (wrap_val) { buf_cstr(&rtmp, ectx->val_helper_name); tmt_min_buf_push(&rtmp, '('); m->uses_val_helper = true; }
              emit_ext_reexp_cjs_read(&rtmp, om, (uint32_t)re->mod_id, (uint32_t)ext_ex->reexport_req, ext_ex->reexport_imported, ext_ex->is_ns_reexport);
              if (wrap_val) tmt_min_buf_push(&rtmp, ')');
              char *dup = (!rtmp.oom) ? bnd_strndup((const char *)rtmp.data, rtmp.len) : NULL;
              tmt_min_buf_free(&rtmp);
              if (!dup) { m->emit_failed = true; break; }
              temp_strs[tcount++] = dup;
              patches[pcount++] = (patch_t){ rf->start, pe, dup, false, 0 };
              continue;
            }
            const char *cn = od->canonical_name;
            if (cn) {
              patches[pcount++] = (patch_t){ rf->start, pe, cn, false, 0 };
              continue;
            }
          }
        }
      } else if (ib->is_namespace && tm >= 0) {
        rep = ib->ns_local_name;
        /* A receiver-sensitive use can keep the namespace object alive, while ordinary property reads can
         * still use the same live binding directly in an unsplit, synchronous ESM chunk. */
        const bnd_mod_t *target = &g->mods[tm];
        if (!ectx->splitting && g->opts->format == TMT_BND_FMT_ESM && !m->has_direct_eval &&
            (ib->origin_mod < 0 || ib->origin_mod == tm) && !m->has_tla && !ectx->lazy_mods[mid] && !target->is_cjs && !target->has_tla &&
            !target->has_int_cjs_star && !target->has_ext_star && !(rf->flags & (BND_REF_SHORTHAND | BND_REF_PREV_NEW))) {
          uint32_t start = 0, end = 0;
          bool is_call = false;
          if (bnd_parse_ns_prop_access(&m->destr_memo, m->js, m->js_len, rf->start, rf->start + rf->len, rf->flags, &start, &end, &is_call) && !is_call) {
            const bnd_ns_export_t *re = bnd_find_resolved_export(target, m->js + start, end - start);
            if (re && re->decl_idx >= 0 && re->mod_id >= 0 && !ectx->lazy_mods[re->mod_id]) {
              const bnd_mod_t *origin = &g->mods[re->mod_id];
              const bnd_decl_t *decl = &origin->decls[re->decl_idx];
              if (!origin->is_cjs && !origin->has_tla && !decl->ext_multi_star && !decl->from_ns_prop &&
                  decl->ext_reexport_idx_plus1 == 0U && decl->canonical_name) {
                patches[pcount++] = (patch_t){ rf->start, end, decl->canonical_name, false, 0 };
                continue;
              }
            }
          }
        }
      } else if (ib->origin_mod >= 0 && ib->origin_decl_sym >= 0) {
        const bnd_mod_t *om = &g->mods[ib->origin_mod];
        const bnd_decl_t *od = &om->decls[ib->origin_decl_sym];
        const bnd_export_t *ext_ex = ectx->is_cjs_output ? bnd_find_ext_named_reexport(om, ib->origin_decl_sym) : NULL;
        bool cross_entry_val = (ectx->splitting && ectx->mod_to_chunk && ectx->cplans &&
                                ectx->mod_to_chunk[ib->origin_mod] >= 0 &&
                                ectx->mod_to_chunk[ib->origin_mod] != ectx->mod_to_chunk[mid] &&
                                ectx->cplans[ectx->mod_to_chunk[ib->origin_mod]].entry_mod == ib->origin_mod);
        if ((od->ext_multi_star || od->from_ns_prop) && od->canonical_name && !cross_entry_val) {
          bool is_write = bnd_is_write_or_update_ref(&m->destr_memo, m->js, m->js_len, rf->start, rf->start + rf->len, rf->flags);
          tmt_min_buf_t rtmp;
          tmt_min_buf_init(&rtmp);
          if (is_write) {
            /* Imported bindings are read-only: trap writes with top-level TypeError (immune to local shadowing) */
            buf_cstr(&rtmp, ectx->write_trap_name);
            buf_cstr(&rtmp, "(() => ");
            emit_ext_multi_star_read(&rtmp, om, ib->origin_decl_sym);
            buf_cstr(&rtmp, ").v");
            m->uses_write_trap = true;
          } else {
            bool is_call = bnd_is_call_ref(m->js, m->js_len, rf->start + rf->len, rf->flags);
            bool is_new_tag = is_call && ((rf->flags & BND_REF_PREV_NEW) != 0);
            if (is_new_tag) buf_cstr(&rtmp, "(0, ");
            else if (is_call) { buf_cstr(&rtmp, ectx->val_helper_name); tmt_min_buf_push(&rtmp, '('); m->uses_val_helper = true; }
            emit_ext_multi_star_read(&rtmp, om, ib->origin_decl_sym);
            if (is_call) tmt_min_buf_push(&rtmp, ')');
          }
          char *dup = (!rtmp.oom) ? bnd_strndup((const char *)rtmp.data, rtmp.len) : NULL;
          tmt_min_buf_free(&rtmp);
          if (!dup) { m->emit_failed = true; break; }
          temp_strs[tcount++] = dup;
          rep = dup;
        } else if (ext_ex) {
          bool is_write = bnd_is_write_or_update_ref(&m->destr_memo, m->js, m->js_len, rf->start, rf->start + rf->len, rf->flags);
          tmt_min_buf_t rtmp;
          tmt_min_buf_init(&rtmp);
          if (is_write) {
            buf_cstr(&rtmp, ectx->write_trap_name);
            buf_cstr(&rtmp, "(() => ");
            emit_ext_reexp_cjs_read(&rtmp, om, (uint32_t)ib->origin_mod, (uint32_t)ext_ex->reexport_req, ext_ex->reexport_imported, ext_ex->is_ns_reexport);
            buf_cstr(&rtmp, ").v");
            m->uses_write_trap = true;
          } else {
            bool is_call = bnd_is_call_ref(m->js, m->js_len, rf->start + rf->len, rf->flags);
            bool is_prev_new = (rf->flags & BND_REF_PREV_NEW) != 0;
            bool is_new_tag = is_call && is_prev_new;
            bool wrap_val = !is_prev_new && (is_call || strcmp(ext_ex->reexport_imported, "default") == 0);
            if (is_new_tag) buf_cstr(&rtmp, "(0, ");
            else if (wrap_val) { buf_cstr(&rtmp, ectx->val_helper_name); tmt_min_buf_push(&rtmp, '('); m->uses_val_helper = true; }
            emit_ext_reexp_cjs_read(&rtmp, om, (uint32_t)ib->origin_mod, (uint32_t)ext_ex->reexport_req, ext_ex->reexport_imported, ext_ex->is_ns_reexport);
            if (is_new_tag || wrap_val) tmt_min_buf_push(&rtmp, ')');
          }
          char *dup = (!rtmp.oom) ? bnd_strndup((const char *)rtmp.data, rtmp.len) : NULL;
          tmt_min_buf_free(&rtmp);
          if (!dup) { m->emit_failed = true; break; }
          temp_strs[tcount++] = dup;
          rep = dup;
        } else if (od->canonical_name && bnd_is_write_or_update_ref(&m->destr_memo, m->js, m->js_len, rf->start, rf->start + rf->len, rf->flags)) {
          /* Imported bindings are always read-only in ESM (even if declared `export let` in the origin module) */
          tmt_min_buf_t rtmp;
          tmt_min_buf_init(&rtmp);
          buf_cstr(&rtmp, ectx->write_trap_name);
          buf_cstr(&rtmp, "(() => ");
          buf_cstr(&rtmp, od->canonical_name);
          buf_cstr(&rtmp, ").v");
          m->uses_write_trap = true;
          char *dup = (!rtmp.oom) ? bnd_strndup((const char *)rtmp.data, rtmp.len) : NULL;
          tmt_min_buf_free(&rtmp);
          if (!dup) { m->emit_failed = true; break; }
          temp_strs[tcount++] = dup;
          rep = dup;
        } else {
          rep = od->canonical_name;
        }
      } else if (ib->origin_mod >= 0 && g->mods[ib->origin_mod].is_cjs) {
        const char *cname = ib->cjs_imp_name;
        char cbuf[48];
        if (!cname) {
          snprintf(cbuf, sizeof(cbuf), "__cjs_imp_m%u_%u", mid, rf->target_idx);
          cname = cbuf;
        }
        if (bnd_is_write_or_update_ref(&m->destr_memo, m->js, m->js_len, rf->start, rf->start + rf->len, rf->flags)) {
          tmt_min_buf_t rtmp;
          tmt_min_buf_init(&rtmp);
          buf_cstr(&rtmp, ectx->write_trap_name);
          buf_cstr(&rtmp, "(() => ");
          buf_cstr(&rtmp, cname);
          buf_cstr(&rtmp, ").v");
          m->uses_write_trap = true;
          char *dup = (!rtmp.oom) ? bnd_strndup((const char *)rtmp.data, rtmp.len) : NULL;
          tmt_min_buf_free(&rtmp);
          if (!dup) { m->emit_failed = true; break; }
          temp_strs[tcount++] = dup;
          rep = dup;
        } else if (ib->cjs_imp_name) {
          rep = ib->cjs_imp_name;
        } else {
          char *dup = bnd_strdup(cname);
          if (dup) {
            temp_strs[tcount++] = dup;
            rep = dup;
          }
        }
      } else if (ectx->is_cjs_output && ib->req_idx < m->req_count && m->reqs[ib->req_idx].is_external && !ib->is_namespace) {
        const char *imp_prop = ib->is_default ? "default" : (ib->imported_name ? ib->imported_name : "default");
        bool is_write = bnd_is_write_or_update_ref(&m->destr_memo, m->js, m->js_len, rf->start, rf->start + rf->len, rf->flags);
        tmt_min_buf_t rtmp;
        tmt_min_buf_init(&rtmp);
        if (is_write) {
          buf_cstr(&rtmp, ectx->write_trap_name);
          buf_cstr(&rtmp, "(() => ");
          emit_ext_reexp_cjs_read(&rtmp, m, mid, ib->req_idx, imp_prop, false);
          buf_cstr(&rtmp, ").v");
          m->uses_write_trap = true;
        } else {
          bool is_call = bnd_is_call_ref(m->js, m->js_len, rf->start + rf->len, rf->flags);
          bool is_prev_new = (rf->flags & BND_REF_PREV_NEW) != 0;
          bool is_new_tag = is_call && is_prev_new;
          bool wrap_val = !is_prev_new && (is_call || ib->is_default);
          if (is_new_tag) buf_cstr(&rtmp, "(0, ");
          else if (wrap_val) { buf_cstr(&rtmp, ectx->val_helper_name); tmt_min_buf_push(&rtmp, '('); m->uses_val_helper = true; }
          emit_ext_reexp_cjs_read(&rtmp, m, mid, ib->req_idx, imp_prop, false);
          if (is_new_tag || wrap_val) tmt_min_buf_push(&rtmp, ')');
        }
        char *dup = (!rtmp.oom) ? bnd_strndup((const char *)rtmp.data, rtmp.len) : NULL;
        tmt_min_buf_free(&rtmp);
        if (!dup) { m->emit_failed = true; break; }
        temp_strs[tcount++] = dup;
        rep = dup;
      } else if (ib->cjs_imp_name && ib->req_idx < m->req_count && m->reqs[ib->req_idx].is_external) {
        rep = ib->cjs_imp_name;
      }
      if (rep && (strlen(rep) != rf->len || memcmp(m->js + rf->start, rep, rf->len) != 0)) {
        patches[pcount++] = (patch_t){ rf->start, rf->start + rf->len, rep, (rf->flags & BND_REF_SHORTHAND) != 0, 0 };
      }
    } else {
      bnd_decl_t *dc = &m->decls[rf->target_idx];
      if (dc->hoist_to_chunk_top && bnd_hoisted_kind_has_tdz((uint32_t)dc->kind) && dc->canonical_name) {
        /* Inside a hoisted class expression body, self-reference `C` refers to the inner immutable class binding. */
        bool is_inner_class_self = false;
        if (dc->kind == BND_DECL_CLASS && rf->stmt_idx == dc->stmt_idx && m->js) {
          uint32_t body_lbrace = m->stmts[dc->stmt_idx].end;
          for (uint32_t k = dc->name_start + dc->name_len; k < m->stmts[dc->stmt_idx].end; k++) {
            if (m->js[k] == '{') { body_lbrace = k; break; }
          }
          if (rf->start > body_lbrace) is_inner_class_self = true;
        }
        if (is_inner_class_self) {
          /* Keep original inner class binding name untouched */
        } else if (!bnd_is_write_or_update_ref(&m->destr_memo, m->js, m->js_len, rf->start, rf->start + rf->len, rf->flags)) {
          /* Unified TDZ-checked read for hoisted `let` / `class` bindings */
          tmt_min_buf_t gtmp;
          tmt_min_buf_init(&gtmp);
          bnd_rt(&gtmp, m->hn, "(__esmR.g(");
          buf_cstr(&gtmp, dc->canonical_name);
          buf_cstr(&gtmp, ", ");
          bnd_json_append_escaped(&gtmp, (const uint8_t *)dc->name, strlen(dc->name));
          buf_cstr(&gtmp, "))");
          char *dup = (!gtmp.oom) ? bnd_strndup((const char *)gtmp.data, gtmp.len) : NULL;
          tmt_min_buf_free(&gtmp);
          if (!dup) { m->emit_failed = true; break; }
          temp_strs[tcount++] = dup;
          patches[pcount++] = (patch_t){ rf->start, rf->start + rf->len, dup, (rf->flags & BND_REF_SHORTHAND) != 0, 0 };
        } else {
          /* Unified TDZ-checked write/update/destructuring/for-of target via `__esmR.ref(...).v` */
          const char *vparam = (strcmp(dc->canonical_name, "_v") == 0) ? "__v" : "_v";
          tmt_min_buf_t rtmp;
          tmt_min_buf_init(&rtmp);
          bnd_rt(&rtmp, m->hn, "__esmR.ref(() => ");
          buf_cstr(&rtmp, dc->canonical_name);
          buf_cstr(&rtmp, ", (");
          buf_cstr(&rtmp, vparam);
          buf_cstr(&rtmp, ") => { ");
          buf_cstr(&rtmp, dc->canonical_name);
          buf_cstr(&rtmp, " = ");
          buf_cstr(&rtmp, vparam);
          buf_cstr(&rtmp, "; }, ");
          bnd_json_append_escaped(&rtmp, (const uint8_t *)dc->name, strlen(dc->name));
          buf_cstr(&rtmp, ").v");
          char *dup = (!rtmp.oom) ? bnd_strndup((const char *)rtmp.data, rtmp.len) : NULL;
          tmt_min_buf_free(&rtmp);
          if (!dup) { m->emit_failed = true; break; }
          temp_strs[tcount++] = dup;
          patches[pcount++] = (patch_t){ rf->start, rf->start + rf->len, dup, (rf->flags & BND_REF_SHORTHAND) != 0, 0 };
          /* Preserve ECMA-262 NamedEvaluation on anonymous function/class RHS (`({["x"]: <anon>})["x"]`) */
          uint32_t st_e = (rf->stmt_idx < m->stmt_count) ? m->stmts[rf->stmt_idx].end : m->js_len;
          uint32_t rhs_s = 0, rhs_e = 0;
          if (bnd_find_anon_fn_rhs_span(m->js, st_e, rf->start + rf->len, &rhs_s, &rhs_e)) {
            tmt_min_buf_t pfx, sfx;
            tmt_min_buf_init(&pfx);
            tmt_min_buf_init(&sfx);
            buf_cstr(&pfx, "({[");
            bnd_json_append_escaped(&pfx, (const uint8_t *)dc->name, strlen(dc->name));
            buf_cstr(&pfx, "]: ");
            buf_cstr(&sfx, "})[");
            bnd_json_append_escaped(&sfx, (const uint8_t *)dc->name, strlen(dc->name));
            buf_cstr(&sfx, "]");
            char *dp = (!pfx.oom) ? bnd_strndup((const char *)pfx.data, pfx.len) : NULL;
            char *ds = (!sfx.oom) ? bnd_strndup((const char *)sfx.data, sfx.len) : NULL;
            tmt_min_buf_free(&pfx);
            tmt_min_buf_free(&sfx);
            if (!dp || !ds) { free(dp); free(ds); m->emit_failed = true; break; }
            temp_strs[tcount++] = dp;
            temp_strs[tcount++] = ds;
            patches[pcount++] = (patch_t){ rhs_s, rhs_s, dp, false, (int32_t)rhs_s + 1 };
            patches[pcount++] = (patch_t){ rhs_e, rhs_e, ds, false, -(int32_t)rhs_s - 1 };
          }
        }
      } else if (dc->canonical_name && strcmp(dc->name, dc->canonical_name) != 0) {
        patches[pcount++] = (patch_t){ rf->start, rf->start + rf->len, dc->canonical_name, (rf->flags & BND_REF_SHORTHAND) != 0, 0 };
      }
    }
  }

  /* 3. Dynamic `import('./lazy')`:
   *    - when splitting: rewrite specifier to `'./lazy-hash.js'`
   *    - when !splitting: rewrite whole `import('./lazy')` to `Promise.resolve().then(() => __load_mK())`
   *      so module evaluation stays strictly lazy and resolves to a frozen Module Namespace Object! */
  for (uint32_t r = 0; r < m->req_count; r++) {
    bnd_req_t *rq = &m->reqs[r];
    if (rq->kind != BND_REQ_DYNAMIC_IMPORT || rq->target_mod < 0) continue;
    if (ectx->splitting && ectx->chunk_file_names && ectx->mod_to_chunk) {
      int32_t cid = ectx->mod_to_chunk[rq->target_mod];
      /* A CommonJS target whose wrapper lives in a definition chunk is loaded through its facade chunk, the
       * one that runs the wrapper and exports `default` */
      if (ectx->facade_of_mod && ectx->facade_of_mod[rq->target_mod] >= 0) cid = ectx->facade_of_mod[rq->target_mod];
      if (cid >= 0 && ectx->chunk_file_names[cid]) {
        const bnd_mod_t *target = &g->mods[rq->target_mod];
        bool wrapper = (target->is_cjs || target->has_int_cjs_star) && target->dyn_ns_chunk_name;
        const char *name = wrapper ? target->dyn_ns_chunk_name : ectx->chunk_file_names[cid];
        tmt_min_buf_t quoted;
        tmt_min_buf_init(&quoted);
        buf_cstr(&quoted, "'./");
        BND_CHUNK_TEXT(&quoted, name);
        buf_cstr(&quoted, "'");
        tmt_min_buf_push(&quoted, 0);
        if (quoted.oom) {
          tmt_min_buf_free(&quoted);
          m->emitted.oom = true;
        } else {
          char *q = (char *)quoted.data;
          temp_strs[tcount++] = q;
          patches[pcount++] = (patch_t){ rq->spec_start, rq->spec_end, q, false, 0 };
          if (wrapper) patches[pcount++] = (patch_t){ rq->end, rq->end, ".then((__m) => __m.default())", false, 0 };
        }
      }
    } else if (!ectx->splitting) {
      char *q = bnd_dyn_import_call(m->js, rq->start, rq->end, g->mods[rq->target_mod].runtime_name_id, false);
      if (!q) {
        m->emitted.oom = true;
      } else {
        temp_strs[tcount++] = q;
        patches[pcount++] = (patch_t){ rq->start, rq->end, q, false, 0 };
      }
    }
  }

  if (pcount > 1U) qsort(patches, pcount, sizeof(patch_t), cmp_patch);

  if (kn_pre.len > 0U) tmt_min_buf_append(&m->emitted, kn_pre.data, kn_pre.len);
  tmt_min_buf_free(&kn_pre);

  /* Emit each live statement applying sorted patches in a single linear pass (O(N) monotonic SourceMap cursor) */
  uint32_t pi = 0;
  uint32_t sm_src_pos = 0, sm_src_line = 0, sm_src_col = 0;
  size_t sm_emit_pos = 0;
  uint32_t sm_emit_line = 0, sm_emit_col = 0;
  if (ectx->want_sm && m->emitted.len > 0) {
    mod_record_emitted_lines(m, 0, 0, 0);
    advance_emit_line_col(m->emitted.data, &sm_emit_pos, m->emitted.len, &sm_emit_line, &sm_emit_col);
  }
  bool has_redecl = false;
  for (uint32_t d = 0; d < m->decl_count; d++) {
    if (m->decls[d].redecl_prev_plus1 != 0U) {
      has_redecl = true;
      break;
    }
  }
  for (uint32_t s = 0; s < m->stmt_count; s++) {
    bnd_stmt_t *st = &m->stmts[s];
    if (!st->is_live) continue;
    size_t stmt_emit_start = m->emitted.len;
    if (st->kind == BND_STMT_IMPORT) {
      /* Keep external imports intact in ESM output (CJS output hoists them in DFS order at chunk top) */
      bool is_lazy_mod = (!ectx->splitting && ectx->lazy_mods && ectx->lazy_mods[mid]);
      if (st->is_external_import && g->opts->format == TMT_BND_FMT_ESM && !is_lazy_mod && !ectx->hoist_split_ext_imports) {
        if (ectx->want_sm && m->js) mod_js_off_to_orig_lc(m, st->start, &sm_src_pos, &sm_src_line, &sm_src_col);
        emit_external_import_stmt_esm(&m->emitted, m, st);
        if (ectx->want_sm) {
          mod_record_emitted_lines(m, stmt_emit_start, sm_src_line, sm_src_col);
          advance_emit_line_col(m->emitted.data, &sm_emit_pos, m->emitted.len, &sm_emit_line, &sm_emit_col);
        }
      }
      continue;
    }
    if (st->kind == BND_STMT_REEXPORT) {
      bool is_lazy_mod = (!ectx->splitting && ectx->lazy_mods && ectx->lazy_mods[mid]);
      if (st->is_external_import && !is_lazy_mod &&
          g->opts->format == TMT_BND_FMT_ESM && !ectx->hoist_split_ext_imports) {
        for (uint32_t r = 0; r < m->req_count; r++) {
          if (m->reqs[r].kind == BND_REQ_REEXPORT && m->reqs[r].is_external && m->reqs[r].start == st->start) {
            if (ectx->want_sm && m->js) mod_js_off_to_orig_lc(m, st->start, &sm_src_pos, &sm_src_line, &sm_src_col);
            emit_external_reexport_stmt(&m->emitted, m, mid, r);
            if (ectx->want_sm) {
              mod_record_emitted_lines(m, stmt_emit_start, sm_src_line, sm_src_col);
              advance_emit_line_col(m->emitted.data, &sm_emit_pos, m->emitted.len, &sm_emit_line, &sm_emit_col);
            }
            break;
          }
        }
      }
      if (st->is_external_import && !is_lazy_mod && g->opts->format == TMT_BND_FMT_ESM) {
        emit_ext_multi_star_decls(&m->emitted, m, mid, st->start);
      }
      continue;
    }
    if (st->kind == BND_STMT_EXPORT_LIST) {
      continue;
    }

    uint32_t cur = st->start;
    uint32_t st_emit_end = st->end;
    bool wrap_destruct_assign = false;
    bool inserted_prefix = false;
    if (st->kind == BND_STMT_EXPORT_DECL) {
      cur = st->strip_prefix_end;
    }
    if (st->kind == BND_STMT_EXPORT_DECL || st->kind == BND_STMT_DECL ||
        (st->kind == BND_STMT_EXPORT_DEFAULT && st->is_default_fn_or_class)) {
      const char *hoist_class_cn = NULL;
      uint32_t min_hoist_ns = UINT32_MAX;
      for (uint32_t d = 0; d < m->decl_count; d++) {
        if (m->decls[d].stmt_idx != s || !m->decls[d].hoist_to_chunk_top) continue;
        if (m->decls[d].kind == BND_DECL_CLASS && m->decls[d].canonical_name) {
          hoist_class_cn = m->decls[d].canonical_name;
          break;
        }
        if (m->decls[d].kind != BND_DECL_FUNCTION && m->decls[d].name_start >= cur) {
          if (m->decls[d].name_start < min_hoist_ns) min_hoist_ns = m->decls[d].name_start;
        }
      }
      if (hoist_class_cn) {
        if (st->kind == BND_STMT_EXPORT_DEFAULT) cur = st->strip_prefix_end;
        while (st_emit_end > cur && (m->js[st_emit_end - 1U] == ' ' || m->js[st_emit_end - 1U] == '\t' ||
                                     m->js[st_emit_end - 1U] == '\r' || m->js[st_emit_end - 1U] == '\n')) {
          st_emit_end--;
        }
        if (st_emit_end > cur && m->js[st_emit_end - 1U] == ';') st_emit_end--;
        buf_cstr(&m->emitted, hoist_class_cn);
        buf_cstr(&m->emitted, " = (");
        wrap_destruct_assign = true;
        inserted_prefix = true;
      } else if (min_hoist_ns != UINT32_MAX) {
        /* Check if this hoisted `let`/`var` statement is a destructuring declaration (`let [x] = ...` / `let { a } = ...`),
         * skipping comments so a comment containing '[' before `x = 1` is never misclassified! (Sol R2 #2) */
        uint32_t dpos = UINT32_MAX;
        uint32_t k = cur;
        while (k < min_hoist_ns) {
          if (m->js[k] == '/' && k + 1U < min_hoist_ns && m->js[k + 1U] == '/') {
            k += 2U; while (k < min_hoist_ns && m->js[k] != '\n' && m->js[k] != '\r') k++; continue;
          }
          if (m->js[k] == '/' && k + 1U < min_hoist_ns && m->js[k + 1U] == '*') {
            k += 2U; while (k + 1U < min_hoist_ns && !(m->js[k] == '*' && m->js[k + 1U] == '/')) k++;
            if (k + 1U < min_hoist_ns) k += 2U;
            continue;
          }
          if (m->js[k] == '[' || m->js[k] == '{') { dpos = k; break; }
          k++;
        }
        if (dpos != UINT32_MAX) {
          cur = dpos;
          wrap_destruct_assign = true;
          while (st_emit_end > cur && (m->js[st_emit_end - 1U] == ' ' || m->js[st_emit_end - 1U] == '\t' ||
                                       m->js[st_emit_end - 1U] == '\r' || m->js[st_emit_end - 1U] == '\n')) {
            st_emit_end--;
          }
          if (st_emit_end > cur && m->js[st_emit_end - 1U] == ';') st_emit_end--;
          tmt_min_buf_push(&m->emitted, '(');
        } else {
          cur = min_hoist_ns;
        }
      }
      if (has_redecl && st->kind != BND_STMT_EXPORT_DEFAULT) cur = bnd_redeclaration_assign_start(m, s, cur);
    }
    if (st->kind == BND_STMT_EXPORT_DEFAULT) {
      if (st->is_default_fn_or_class) {
        cur = st->strip_prefix_end;
      } else if (st->is_anon_default_fn) {
        /* Hoistable named function declaration `function __default(...) {}` (Astra P1: no spurious TDZ!) */
        const char *def_name = "__default";
        for (uint32_t d = 0; d < m->decl_count; d++) {
          if (m->decls[d].stmt_idx == s && m->decls[d].canonical_name) {
            def_name = m->decls[d].canonical_name;
            break;
          }
        }
        /* Find `(` after `function` / `async function` */
        uint32_t fn_pos = st->default_expr_start;
        uint32_t lp = fn_pos;
        while (lp < st->end && m->js[lp] != '(') lp++;
        tmt_min_buf_append(&m->emitted, m->js + fn_pos, lp - fn_pos);
        tmt_min_buf_push(&m->emitted, ' ');
        buf_cstr(&m->emitted, def_name);
        cur = lp;
        inserted_prefix = true;
      } else {
        /* Emit `let <canonical_default> = <expr>` to preserve TDZ! (Astra Must Fix #2) */
        const char *def_name = "__default";
        for (uint32_t d = 0; d < m->decl_count; d++) {
          if (m->decls[d].stmt_idx == s && m->decls[d].canonical_name) {
            def_name = m->decls[d].canonical_name;
            break;
          }
        }
        buf_cstr(&m->emitted, "let ");
        buf_cstr(&m->emitted, def_name);
        buf_cstr(&m->emitted, " = ");
        cur = st->default_expr_start;
        inserted_prefix = true;
      }
    }

    uint32_t stmt_map_pos = cur;
    uint32_t cur_line_orig = 0, cur_line_col = 0;
    if (ectx->want_sm && m->js) {
      mod_js_off_to_orig_lc(m, stmt_map_pos, &sm_src_pos, &sm_src_line, &sm_src_col);
      cur_line_orig = sm_src_line;
      cur_line_col = sm_src_col;
      if (inserted_prefix) {
        mod_push_sm_anchor(m, sm_emit_line, sm_emit_col, cur_line_orig, cur_line_col, 1U);
        advance_emit_line_col(m->emitted.data, &sm_emit_pos, m->emitted.len, &sm_emit_line, &sm_emit_col);
        mod_push_sm_anchor(m, sm_emit_line, sm_emit_col, cur_line_orig, cur_line_col, 0U);
      }
    }
    while (pi < pcount && patches[pi].end <= cur && !(patches[pi].start == cur && patches[pi].end == cur)) pi++;
    while (pi < pcount && (patches[pi].start < st_emit_end || (patches[pi].start == st_emit_end && patches[pi].end == st_emit_end))) {
      if (patches[pi].start > cur) {
        size_t span_emit_base = m->emitted.len;
        uint32_t span_el = sm_emit_line, span_ec = sm_emit_col;
        if (ectx->want_sm && m->js) {
          advance_emit_line_col(m->emitted.data, &sm_emit_pos, span_emit_base, &sm_emit_line, &sm_emit_col);
          span_el = sm_emit_line; span_ec = sm_emit_col;
          mod_js_off_to_orig_lc(m, cur, &sm_src_pos, &sm_src_line, &sm_src_col);
          mod_record_unpatched_span_lines(m, m->js, cur, patches[pi].start, &sm_src_pos, &sm_src_line, &sm_src_col, &cur_line_orig, &cur_line_col);
        }
        tmt_min_buf_append(&m->emitted, m->js + cur, patches[pi].start - cur);
        if (ectx->want_sm && m->ts_run_count > 0) {
          mod_push_ts_span_anchors(m, cur, patches[pi].start, span_emit_base, span_el, span_ec, &sm_src_pos, &sm_src_line, &sm_src_col);
        }
      }
      if (ectx->want_sm && m->js) {
        advance_emit_line_col(m->emitted.data, &sm_emit_pos, m->emitted.len, &sm_emit_line, &sm_emit_col);
        mod_js_off_to_orig_lc(m, patches[pi].start, &sm_src_pos, &sm_src_line, &sm_src_col);
        mod_push_sm_anchor(m, sm_emit_line, sm_emit_col, sm_src_line, sm_src_col, 1U);
      }
      if (patches[pi].is_shorthand) {
        /* A bare __proto__: value sets the prototype instead of creating an own property. */
        const uint8_t *key = m->js + patches[pi].start;
        size_t key_len = patches[pi].end - patches[pi].start;
        if (key_len == 9U && memcmp(key, "__proto__", 9U) == 0) {
          tmt_min_buf_append(&m->emitted, (const uint8_t *)"[\"__proto__\"]", 13U);
        } else {
          tmt_min_buf_append(&m->emitted, key, key_len);
        }
        tmt_min_buf_append(&m->emitted, (const uint8_t *)": ", 2U);
      }
      tmt_min_buf_append(&m->emitted, (const uint8_t *)patches[pi].replacement, strlen(patches[pi].replacement));
      cur = patches[pi].end;
      if (ectx->want_sm && m->js) {
        advance_emit_line_col(m->emitted.data, &sm_emit_pos, m->emitted.len, &sm_emit_line, &sm_emit_col);
        mod_js_off_to_orig_lc(m, cur, &sm_src_pos, &sm_src_line, &sm_src_col);
        mod_push_sm_anchor(m, sm_emit_line, sm_emit_col, sm_src_line, sm_src_col, 0U);
      }
      pi++;
    }
    if (cur < st_emit_end) {
      size_t span_emit_base = m->emitted.len;
      uint32_t span_el = sm_emit_line, span_ec = sm_emit_col;
      if (ectx->want_sm && m->js) {
        advance_emit_line_col(m->emitted.data, &sm_emit_pos, span_emit_base, &sm_emit_line, &sm_emit_col);
        span_el = sm_emit_line; span_ec = sm_emit_col;
        mod_js_off_to_orig_lc(m, cur, &sm_src_pos, &sm_src_line, &sm_src_col);
        mod_record_unpatched_span_lines(m, m->js, cur, st_emit_end, &sm_src_pos, &sm_src_line, &sm_src_col, &cur_line_orig, &cur_line_col);
      }
      tmt_min_buf_append(&m->emitted, m->js + cur, st_emit_end - cur);
      if (ectx->want_sm && m->ts_run_count > 0) {
        mod_push_ts_span_anchors(m, cur, st_emit_end, span_emit_base, span_el, span_ec, &sm_src_pos, &sm_src_line, &sm_src_col);
      }
    }
    if (wrap_destruct_assign) buf_cstr(&m->emitted, ");");
    else if ((st->kind == BND_STMT_EXPORT_DEFAULT && !st->is_default_fn_or_class && !st->is_anon_default_fn) ||
             st->kind == BND_STMT_OTHER || st->kind == BND_STMT_DECL || st->kind == BND_STMT_EXPORT_DECL) {
      size_t k = m->emitted.len;
      while (k > stmt_emit_start && (m->emitted.data[k - 1U] == ' ' || m->emitted.data[k - 1U] == '\t' ||
                                     m->emitted.data[k - 1U] == '\r' || m->emitted.data[k - 1U] == '\n')) k--;
      bool is_fn_or_cls_decl = ((st->kind == BND_STMT_DECL || st->kind == BND_STMT_EXPORT_DECL) &&
                                k > stmt_emit_start && m->emitted.data[k - 1U] == '}' &&
                                ((m->emitted.len - stmt_emit_start >= 8U && memcmp(m->emitted.data + stmt_emit_start, "function", 8U) == 0) ||
                                 (m->emitted.len - stmt_emit_start >= 5U && memcmp(m->emitted.data + stmt_emit_start, "class", 5U) == 0) ||
                                 (m->emitted.len - stmt_emit_start >= 5U && memcmp(m->emitted.data + stmt_emit_start, "async", 5U) == 0)));
      if (k > stmt_emit_start && m->emitted.data[k - 1U] != ';' && !is_fn_or_cls_decl) {
        /* If the statement ends with a `//` line comment, emit `\n;` so `;` isn't commented out */
        size_t ls = k;
        while (ls > stmt_emit_start && m->emitted.data[ls - 1U] != '\n' && m->emitted.data[ls - 1U] != '\r') ls--;
        bool in_line_comment = false;
        for (size_t ci2 = ls; ci2 + 1U < k; ci2++) {
          if (m->emitted.data[ci2] == '/' && m->emitted.data[ci2 + 1U] == '/') { in_line_comment = true; break; }
        }
        if (in_line_comment) tmt_min_buf_push(&m->emitted, '\n');
        tmt_min_buf_push(&m->emitted, ';');
      }
    }
    tmt_min_buf_push(&m->emitted, '\n');
    if (ectx->want_sm && m->js) {
      mod_push_emitted_line(m, cur_line_orig, cur_line_col);
      advance_emit_line_col(m->emitted.data, &sm_emit_pos, m->emitted.len, &sm_emit_line, &sm_emit_col);
    }
    if (kn_after && kn_after[s].len > 0U) {
      /* On a line of its own: the statement may end with a line comment. */
      tmt_min_buf_append(&m->emitted, kn_after[s].data, kn_after[s].len);
      tmt_min_buf_push(&m->emitted, '\n');
      if (kn_after[s].oom) m->emitted.oom = true;
      if (ectx->want_sm && m->js) {
        mod_push_emitted_line(m, cur_line_orig, cur_line_col);
        advance_emit_line_col(m->emitted.data, &sm_emit_pos, m->emitted.len, &sm_emit_line, &sm_emit_col);
      }
    }
  }

  if (kn_after) {
    for (uint32_t i = 0; i < m->stmt_count; i++) tmt_min_buf_free(&kn_after[i]);
    free(kn_after);
  }
  for (uint32_t i = 0; i < tcount; i++) free(temp_strs[i]);
  free(temp_strs);
  free(patches);
  if (m->emitted.oom) m->emit_failed = true;
}

/* -------------------------------------------------------------------------
 * SourceMap v3 Generator (real VLQ line-accurate mappings + sourcesContent)
 * ------------------------------------------------------------------------- */

typedef struct {
  int32_t src_idx;       /* -1 for unmapped synthetic/wrapper lines */
  int32_t orig_line;     /* 0-based line in original module source */
  int32_t orig_col;      /* 0-based UTF-16 column offset in original line */
  int32_t mod_emit_line; /* 0-based line within module's emitted buffer, or -1 */
} sm_line_map_t;

/* Number of anchors at or before `(line, col)`. Anchors are in order of position: the one before the result is the last
 * that does not come after `(line, col)`, and the one at the result comes after it. */
static uint32_t bnd_sm_anchors_upto(_array const bnd_sm_anchor_t *anchors, uint32_t n, uint32_t line, uint32_t col)
  _requires(anchors._length >= n)
  _ensures(return <= n)
  _ensures((return > 0U && return <= n) ==>
           (anchors[return - 1U].emitted_line < line ||
            (anchors[return - 1U].emitted_line == line && anchors[return - 1U].emitted_col <= col)))
  _ensures(return < n ==>
           (anchors[return].emitted_line > line ||
            (anchors[return].emitted_line == line && anchors[return].emitted_col > col)))
{
  uint32_t lo = 0, hi = n;
  while (lo < hi)
    _invariant(_live(lo) && _live(hi) && lo <= hi && hi <= n && anchors._length >= n)
    _invariant((lo > 0U && lo <= n) ==>
               (anchors[lo - 1U].emitted_line < line ||
                (anchors[lo - 1U].emitted_line == line && anchors[lo - 1U].emitted_col <= col)))
    _invariant(hi < n ==>
               (anchors[hi].emitted_line > line ||
                (anchors[hi].emitted_line == line && anchors[hi].emitted_col > col)))
    _decreases(hi - lo)
  {
    const uint32_t mid = lo + (hi - lo) / 2U;
    if (anchors[mid].emitted_line < line ||
        (anchors[mid].emitted_line == line && anchors[mid].emitted_col <= col)) lo = mid + 1U;
    else hi = mid;
  }
  return lo;
}

/* Binary-search patch-delta column anchors on `(mod_emit_line, emit_col)` to undo Scope Hoisting
 * identifier rename / shorthand expansion / default-prefix column drift. */
static void sm_resolve_patch_col(const bnd_mod_t *m, int32_t mod_emit_line, uint32_t emit_col,
                                 int32_t *io_orig_line, int32_t *io_orig_col) {
  if (!m || mod_emit_line < 0 || m->emitted_anchor_count == 0) return;
  const uint32_t el = (uint32_t)mod_emit_line;
  const uint32_t upto = bnd_sm_anchors_upto(m->emitted_anchors, m->emitted_anchor_count, el, emit_col);
  if (upto == 0U || m->emitted_anchors[upto - 1U].emitted_line != el) return;
  const bnd_sm_anchor_t *a = &m->emitted_anchors[upto - 1U];
  *io_orig_line = (int32_t)a->orig_line;
  *io_orig_col = (int32_t)a->orig_col + (a->is_patch ? 0 : (int32_t)(emit_col - a->emitted_col));
}

static void bnd_vlq_append(tmt_min_buf_t *b, int64_t value) {
  static const char digits[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  uint64_t bits = value < 0 ? (((uint64_t)(-(value + 1)) + 1ULL) << 1) | 1ULL : (uint64_t)value << 1;
  do {
    unsigned d = (unsigned)(bits & 31U);
    bits >>= 5;
    if (bits) d |= 32U;
    tmt_min_buf_push(b, (uint8_t)digits[d]);
  } while (bits);
}

static bool build_sourcemap_v3(const char *chunk_name, const bnd_graph_t *g,
                               const uint32_t *mod_ids, uint32_t mod_count,
                               const sm_line_map_t *line_maps, uint32_t line_count,
                               const tmt_min_map_t *min_map,
                               uint8_t **out_map, size_t *out_len) {
  tmt_min_buf_t sm;
  tmt_min_buf_init(&sm);
  buf_cstr(&sm, "{\"version\":3,\"file\":");
  bnd_json_append_escaped(&sm, (const uint8_t *)chunk_name, strlen(chunk_name));
  buf_cstr(&sm, ",\"sources\":[");
  for (uint32_t i = 0; i < mod_count; i++) {
    if (i > 0) tmt_min_buf_push(&sm, ',');
    const char *p = g->mods[mod_ids[i]].path;
    bnd_json_append_escaped(&sm, (const uint8_t *)p, strlen(p));
  }
  buf_cstr(&sm, "],\"sourcesContent\":[");
  for (uint32_t i = 0; i < mod_count; i++) {
    if (i > 0) tmt_min_buf_push(&sm, ',');
    const bnd_mod_t *m = &g->mods[mod_ids[i]];
    const uint8_t *src = m->raw_src ? m->raw_src : m->js;
    size_t slen = m->raw_src ? (size_t)m->raw_len : (size_t)m->js_len;
    if (src) bnd_json_append_escaped(&sm, src, slen);
    else buf_cstr(&sm, "null");
  }
  buf_cstr(&sm, "],\"names\":[],\"mappings\":\"");

  int32_t prev_src = 0;
  int32_t prev_orig_line = 0;
  int32_t prev_orig_col = 0;
  if (min_map && min_map->count > 0 && line_maps && line_count > 0) {
    /* Full SourceMap v3 Composition (ECMA-426):
     * - User code tokens map (gen_line, gen_col) -> (src_idx, orig_line, orig_col_offset + chunk_col)
     * - Synthetic/wrapper regions (`src_idx < 0`) emit a 1-field unmapped segment so synthetic code
     *   such as trailing `export{...}` is never misattributed to the preceding user statement. */
    uint32_t cur_gen_line = 0;
    int32_t prev_gen_col = 0;
    bool seg_on_line = false;
    bool in_unmapped = false;
    for (uint32_t k = 0; k < min_map->count; k++) {
      const tmt_min_map_entry_t *e = &min_map->entries[k];
      int32_t sidx = (e->src_line < line_count) ? line_maps[e->src_line].src_idx : -1;
      while (cur_gen_line < e->gen_line) {
        tmt_min_buf_push(&sm, ';');
        cur_gen_line++;
        prev_gen_col = 0;
        seg_on_line = false;
        in_unmapped = false;
      }
      if (sidx < 0) {
        if (!in_unmapped && seg_on_line) {
          tmt_min_buf_push(&sm, ',');
          bnd_vlq_append(&sm, (int64_t)e->gen_col - (int64_t)prev_gen_col);
          prev_gen_col = (int32_t)e->gen_col;
          in_unmapped = true;
        }
        continue;
      }
      int32_t oline = line_maps[e->src_line].orig_line;
      int32_t ocol = (line_maps[e->src_line].mod_emit_line == -2)
        ? line_maps[e->src_line].orig_col
        : (line_maps[e->src_line].orig_col + (int32_t)e->src_col);
      if (line_maps[e->src_line].mod_emit_line >= 0 && (uint32_t)sidx < mod_count) {
        sm_resolve_patch_col(&g->mods[mod_ids[sidx]], line_maps[e->src_line].mod_emit_line, e->src_col, &oline, &ocol);
      }
      if (seg_on_line) tmt_min_buf_push(&sm, ',');
      bnd_vlq_append(&sm, (int64_t)e->gen_col - (int64_t)prev_gen_col);
      bnd_vlq_append(&sm, (int64_t)sidx - (int64_t)prev_src);
      bnd_vlq_append(&sm, (int64_t)oline - (int64_t)prev_orig_line);
      bnd_vlq_append(&sm, (int64_t)ocol - (int64_t)prev_orig_col);
      prev_gen_col = (int32_t)e->gen_col;
      prev_src = sidx;
      prev_orig_line = oline;
      prev_orig_col = ocol;
      seg_on_line = true;
      in_unmapped = false;
    }
  } else {
    for (uint32_t l = 0; l < line_count; l++) {
      if (l > 0) tmt_min_buf_push(&sm, ';');
      if (line_maps[l].src_idx >= 0) {
        int32_t sidx = line_maps[l].src_idx;
        int32_t prev_gen_col = 0;
        bnd_vlq_append(&sm, 0); /* generated column 0 */
        bnd_vlq_append(&sm, (int64_t)sidx - (int64_t)prev_src);
        bnd_vlq_append(&sm, (int64_t)line_maps[l].orig_line - (int64_t)prev_orig_line);
        bnd_vlq_append(&sm, (int64_t)line_maps[l].orig_col - (int64_t)prev_orig_col);
        prev_src = sidx;
        prev_orig_line = line_maps[l].orig_line;
        prev_orig_col = line_maps[l].orig_col;
        /* Emit per-patch column anchors on this line for exact Scope Hoisting rename columns */
        if (line_maps[l].mod_emit_line >= 0 && (uint32_t)sidx < mod_count) {
          const bnd_mod_t *m = &g->mods[mod_ids[sidx]];
          uint32_t el = (uint32_t)line_maps[l].mod_emit_line;
          uint32_t lo = 0, hi = m->emitted_anchor_count;
          while (lo < hi) {
            uint32_t mid = lo + (hi - lo) / 2U;
            if (m->emitted_anchors[mid].emitted_line < el) lo = mid + 1U;
            else hi = mid;
          }
          for (uint32_t ai = lo; ai < m->emitted_anchor_count && m->emitted_anchors[ai].emitted_line == el; ai++) {
            const bnd_sm_anchor_t *a = &m->emitted_anchors[ai];
            if ((int32_t)a->emitted_col <= prev_gen_col) continue;
            tmt_min_buf_push(&sm, ',');
            bnd_vlq_append(&sm, (int64_t)a->emitted_col - (int64_t)prev_gen_col);
            bnd_vlq_append(&sm, 0); /* same source */
            bnd_vlq_append(&sm, (int64_t)a->orig_line - (int64_t)prev_orig_line);
            bnd_vlq_append(&sm, (int64_t)a->orig_col - (int64_t)prev_orig_col);
            prev_gen_col = (int32_t)a->emitted_col;
            prev_orig_line = (int32_t)a->orig_line;
            prev_orig_col = (int32_t)a->orig_col;
          }
        }
      }
    }
  }
  buf_cstr(&sm, "\"}");
  if (sm.oom) {
    tmt_min_buf_free(&sm);
    *out_map = NULL;
    *out_len = 0;
    return false;
  }
  *out_map = sm.data;
  *out_len = sm.len;
  return true;
}

/* Unified chunk-wide ECMA-262 §16.2.1.5.3 lazy ESM evaluation state machine (`__esmR`).
 * Implements InnerModuleEvaluation (Tarjan DFS + [[CycleRoot]]), ExecuteAsyncModule,
 * GatherAvailableAncestors + [[AsyncEvaluationOrder]] sort, AsyncModuleExecutionFulfilled,
 * and AsyncModuleExecutionRejected across ALL lazy modules in a chunk with zero intermediate
 * per-SCC Promises (eliminating cross-SCC ordering bugs, pending-sibling rejection stalls,
 * stale sync-throw continuation, and unhandledRejection noise). */
static const char ESM_LAZY_EVAL_HELPER[] =
  "var __esmR = (() => {\n"
  "  \"use strict\";\n"
  "  var _O = globalThis.Object, _P = globalThis.Promise,\n"
  "      _st = _O.create(null), _err = _O.create(null), _pend = _O.create(null),\n"
  "      _par = _O.create(null), _ord = _O.create(null), _cr = _O.create(null),\n"
  "      _dfn = _O.create(null), _low = _O.create(null), _cap = _O.create(null),\n"
  "      _tla = _O.create(null), _deps = _O.create(null), _body = _O.create(null),\n"
  "      _gen = _O.create(null), _lnk = _O.create(null), _lnkP = _O.create(null), _eag = _O.create(null), _ordSeq = 0;\n"
  "  function _getCap(r) {\n"
  "    if (_cap[r]) return _cap[r];\n"
  "    var c = { done: 0 };\n"
  "    c.p = new _P((res, rej) => { c.res = res; c.rej = rej; });\n"
  "    return (_cap[r] = c);\n"
  "  }\n"
  "  function _resolveCap(r) {\n"
  "    var c = _cap[r];\n"
  "    if (c && !c.done) { c.done = 1; c.res(); }\n"
  "  }\n"
  "  function _rejectCap(r, e) {\n"
  "    var c = _cap[r];\n"
  "    if (c && !c.done) { c.done = 1; c.rej(e); }\n"
  "  }\n"
  "  function _runSync(id) { _gen[id].next(); }\n"
  "  function _reject(id, e) {\n"
  "    if (_st[id] === 3 || _st[id] === 4) return;\n"
  "    _st[id] = 4; _err[id] = e;\n"
  "    var ps = _par[id];\n"
  "    if (ps) { for (var k = 0; k < ps.length; k++) _reject(ps[k], e); }\n"
  "    if (_cr[id] === id && _cap[id]) _rejectCap(id, e);\n"
  "  }\n"
  "  function _gather(id, list, seen) {\n"
  "    var ps = _par[id];\n"
  "    if (!ps) return;\n"
  "    for (var k = 0; k < ps.length; k++) {\n"
  "      var p = ps[k];\n"
  "      if (seen[p] || _st[p] !== 2) continue;\n"
  "      if (_cr[p] !== undefined && _st[_cr[p]] === 4) continue;\n"
  "      if (--_pend[p] === 0) {\n"
  "        seen[p] = 1; list.push(p);\n"
  "        if (!_tla[p]) _gather(p, list, seen);\n"
  "      }\n"
  "    }\n"
  "  }\n"
  "  function _resumeParents(id, onlyEag) {\n"
  "    var list = [], seen = _O.create(null);\n"
  "    _gather(id, list, seen);\n"
  "    list.sort((a, b) => _ord[a] - _ord[b]);\n"
  "    var deferred = [];\n"
  "    for (var k = 0; k < list.length; k++) {\n"
  "      var m = list[k];\n"
  "      if (_st[m] !== 2) continue;\n"
  "      if (onlyEag && !_eag[m]) { deferred.push(m); continue; }\n"
  "      if (_tla[m]) _execAsync(m);\n"
  "      else {\n"
  "        try { _runSync(m); _st[m] = 3; if (_cr[m] === m && _cap[m]) _resolveCap(m); }\n"
  "        catch (e) { _reject(m, e); }\n"
  "      }\n"
  "    }\n"
  "    if (deferred.length) {\n"
  "      Promise.resolve().then(() => {\n"
  "        for (var j = 0; j < deferred.length; j++) {\n"
  "          var dm = deferred[j];\n"
  "          if (_st[dm] !== 2) continue;\n"
  "          if (_tla[dm]) _execAsync(dm);\n"
  "          else {\n"
  "            try { _runSync(dm); _st[dm] = 3; if (_cr[dm] === dm && _cap[dm]) _resolveCap(dm); }\n"
  "            catch (e) { _reject(dm, e); }\n"
  "          }\n"
  "        }\n"
  "      });\n"
  "    }\n"
  "  }\n"
  "  function _fulfill(id) {\n"
  "    if (_st[id] !== 2) return;\n"
  "    _st[id] = 3;\n"
  "    if (_cr[id] === id && _cap[id]) _resolveCap(id);\n"
  "    _resumeParents(id, _eag[id] ? 1 : 0);\n"
  "  }\n"
  "  function _link(m, lp, vis) {\n"
  "    if (vis[m]) return;\n"
  "    vis[m] = 1;\n"
  "    if (!_lnk[m]) {\n"
  "      _lnk[m] = 1;\n"
  "      _gen[m] = _body[m].call(undefined);\n"
  "      var r = _gen[m].next();\n"
  "      if (_tla[m]) _lnkP[m] = r;\n"
  "    }\n"
  "    if (_lnkP[m]) lp.push(_lnkP[m]);\n"
  "    var ds = _deps[m];\n"
  "    for (var i = 0; i < ds.length; i++) _link(ds[i], lp, vis);\n"
  "  }\n"
  "  function _execAsync(id) {\n"
  "    if (_st[id] !== 2) return;\n"
  "    try {\n"
  "      var r = _gen[id].next();\n"
  "      if (r && typeof r.then === 'function') r.then(() => _fulfill(id), (e) => _reject(id, e));\n"
  "      else _fulfill(id);\n"
  "    } catch (e) { _reject(id, e); }\n"
  "  }\n"
  "  function _inner(m, stk, idx) {\n"
  "    if (_st[m] === 3 || _st[m] === 2 || _st[m] === 1) return idx;\n"
  "    if (_st[m] === 4) throw _err[m];\n"
  "    _st[m] = 1; _dfn[m] = idx; _low[m] = idx; idx++;\n"
  "    _pend[m] = 0; _par[m] = [];\n"
  "    stk.push(m);\n"
  "    var ds = _deps[m], sd = _O.create(null), ap = _O.create(null);\n"
  "    for (var i = 0; i < ds.length; i++) {\n"
  "      var d = ds[i];\n"
  "      if (sd[d]) continue;\n"
  "      sd[d] = 1;\n"
  "      idx = _inner(d, stk, idx);\n"
  "      if (_cr[d] === undefined) {\n"
  "        if (_low[d] < _low[m]) _low[m] = _low[d];\n"
  "        if (_st[d] === 2 && !ap[d]) { ap[d] = 1; _pend[m]++; _par[d].push(m); }\n"
  "      } else {\n"
  "        var dr = _cr[d];\n"
  "        if (_st[dr] === 4) throw _err[dr];\n"
  "        if (_st[dr] === 2 && !ap[dr]) { ap[dr] = 1; _pend[m]++; _par[dr].push(m); }\n"
  "      }\n"
  "    }\n"
  "    if (_pend[m] > 0 || _tla[m]) {\n"
  "      _st[m] = 2; _ord[m] = ++_ordSeq;\n"
  "      if (_pend[m] === 0) _execAsync(m);\n"
  "    } else {\n"
  "      _runSync(m); _st[m] = 3;\n"
  "    }\n"
  "    if (_low[m] === _dfn[m]) {\n"
  "      for (;;) {\n"
  "        var x = stk.pop();\n"
  "        _cr[x] = m;\n"
  "        if (_st[x] === 1) _st[x] = 3;\n"
  "        if (x === m) break;\n"
  "      }\n"
  "    }\n"
  "    return idx;\n"
  "  }\n"
  "  function _start(m) {\n"
  "    if (_st[m] >= 2) {\n"
  "      var r = _cr[m];\n"
  "      if (_st[r] === 2) { if (r !== m) _getCap(r).p.then(() => _resolveCap(m), (e) => _rejectCap(m, e)); return; }\n"
  "      if (_st[r] === 4) { _rejectCap(m, _err[r]); return; }\n"
  "      _resolveCap(m);\n"
  "      return;\n"
  "    }\n"
  "    var stk = [];\n"
  "    try {\n"
  "      _inner(m, stk, 0);\n"
  "      if (_st[m] === 3) _resolveCap(m);\n"
  "    } catch (e) {\n"
  "      for (var i = 0; i < stk.length; i++) {\n"
  "        var x = stk[i];\n"
  "        _st[x] = 4; _err[x] = e; _cr[x] = m;\n"
  "      }\n"
  "      if (_st[m] !== 4) { _st[m] = 4; _err[m] = e; _cr[m] = m; }\n"
  "      _rejectCap(m, e);\n"
  "    }\n"
  "  }\n"
  "  function _eval(m) {\n"
  "    if (_cap[m]) return _cap[m].p;\n"
  "    if (_st[m] >= 2) {\n"
  "      var r = _cr[m];\n"
  "      if (_st[r] === 2) return _getCap(r).p;\n"
  "      if (_st[r] === 4) return _cap[r] ? _cap[r].p : _P.reject(_err[r]);\n"
  "      return _cap[r] ? _cap[r].p : _P.resolve();\n"
  "    }\n"
  "    var cap = _getCap(m), lp = [], vis = _O.create(null);\n"
  "    try {\n"
  "      _link(m, lp, vis);\n"
  "    } catch (e) {\n"
  "      _st[m] = 4; _err[m] = e; _cr[m] = m;\n"
  "      _rejectCap(m, e);\n"
  "      return cap.p;\n"
  "    }\n"
  "    if (lp.length > 0) _P.all(lp).then(() => _start(m), (e) => { _st[m] = 4; _err[m] = e; _cr[m] = m; _rejectCap(m, e); });\n"
  "    else _start(m);\n"
  "    return cap.p;\n"
  "  }\n"
  "  var _tdz = globalThis.Symbol();\n"
  "  function _g(v, n) { if (v === _tdz) throw new ReferenceError(\"Cannot access '\" + n + \"' before initialization\"); return v; }\n"
  "  return {\n"
  "    tdz: _tdz,\n"
  "    g: _g,\n"
  "    ref(r, w, n) { return { get v() { return _g(r(), n); }, set v(x) { _g(r(), n); w(x); } }; },\n"
  "    reg(id, tla, deps, body, eag) { _tla[id] = tla; _deps[id] = deps; _body[id] = body; if (eag) _eag[id] = 1; },\n"
  "    eb(id) { _st[id] = 2; _ord[id] = ++_ordSeq; _cr[id] = id; _par[id] = []; _lnk[id] = 1; _deps[id] = []; },\n"
  "    ef(id) { if (_st[id] !== 2) return; if (_par[id] && _par[id].length) Promise.resolve().then(() => _fulfill(id)); else _fulfill(id); },\n"
  "    eval: _eval\n"
  "  };\n"
  "})();\n";

/* -------------------------------------------------------------------------
 * Main Bundler Entry Point (`tmt_bundle_run`)
 * ------------------------------------------------------------------------- */

static const char *COMMONJS_HELPER =
  "var __commonJS = (cb, names) => { var mod, init, loaded = 0, snapped = 0, sv, sa, s, nv, dSet = 0, dVal, esmExSet = 0, esmEx, _gopd = typeof Reflect === 'object' && Reflect && typeof Reflect.getOwnPropertyDescriptor === 'function' ? Reflect.getOwnPropertyDescriptor : Object.getOwnPropertyDescriptor, run = () => { if (!mod) { init = {}; mod = { exports: init, loaded: false }; try { cb.call(init, init, mod); mod.loaded = true; loaded = 1; } catch (e) { mod = init = s = sv = sa = nv = dVal = esmEx = void 0; loaded = snapped = dSet = esmExSet = 0; throw e; } } return mod.exports; }, getEx = () => { if (esmExSet) return esmEx; var m = run(); if (loaded) { esmEx = m; esmExSet = 1; } return m; }, snap = (ex) => { snapped = 1; if (names && ex === init && typeof _gopd === 'function') { sv = { __proto__: null }; sa = { __proto__: null }; for (var i = 0; i < names.length; i++) { var k = names[i], kd; try { kd = _gopd(ex, k); } catch (_) { continue; } if (kd) { var vd; try { vd = _gopd(kd, 'value'); } catch (_) { continue; } if (vd) { if (!kd.enumerable) sa[k] = 2; sv[k] = kd.value; } } else sa[k] = 1; } } }, gd = () => { if (!dSet) { var m = getEx(); if (loaded && !snapped && !s) snap(m); dVal = m && m.__esModule ? m.default : m; if (loaded) dSet = 1; } return dVal; }, gm = () => { if (s) return s; var m = getEx(), ns = m === init ? __toESM(m, gd, sv, sa) : __toESM(m, gd); if (!loaded) return ns; snapped = 1; return s = ns; }; return (mode, key) => { if (mode === 3) return loaded; if (!mode) return run(); if (mode === 1) return gd(); if (mode === 2) return gm(); if (mode === 5) { var ns = gm(); if (!loaded) return ns[key]; if (!nv) nv = { __proto__: null }; return key in nv ? nv[key] : (nv[key] = ns[key]); } var m = getEx(); if (loaded && !snapped && !s) snap(m); return m; }; };\n"
  "var __toESM = (mod, gd, sv, sa) => { var res = Object.create(null), dSet = 0, dVal, _gopd = typeof Reflect === 'object' && Reflect && typeof Reflect.getOwnPropertyDescriptor === 'function' ? Reflect.getOwnPropertyDescriptor : Object.getOwnPropertyDescriptor, _hop = Object.prototype.hasOwnProperty; if (mod && (typeof mod === 'object' || typeof mod === 'function')) { for (let k of Object.getOwnPropertyNames(mod)) if (k !== 'default' && !(sa && sa[k] === 1)) { var hs = sv && k in sv, d = hs ? 0 : _gopd(mod, k); if (hs || d) Object.defineProperty(res, k, hs || _hop.call(d, 'value') ? ((v) => ({ __proto__: null, get: () => { var d2, ok = 1; try { d2 = _gopd(mod, k); } catch (_) { ok = 0; } return !ok || (d2 && _hop.call(d2, 'value') && Object.is(d2.value, v)) ? mod[k] : v; }, enumerable: hs ? !(sa && sa[k] === 2) : d.enumerable }))(hs ? sv[k] : d.value) : { __proto__: null, get: () => mod[k], enumerable: d.enumerable }); } } if (sv) for (let k in sv) if (k !== 'default' && !(k in res)) Object.defineProperty(res, k, { __proto__: null, get: ((v) => () => v)(sv[k]), enumerable: !(sa && sa[k] === 2) }); Object.defineProperty(res, 'default', { __proto__: null, get: gd || (() => dSet ? dVal : (dVal = (mod && mod.__esModule ? mod.default : mod), dSet = 1, dVal)), enumerable: true }); return res; };\n";

static size_t bnd_cjs_body_end(_array const uint8_t *ed, size_t el, size_t hdr_end)
  _requires(ed._length == el && hdr_end <= el)
  _ensures(return >= hdr_end && return <= el)
{
  if (el - hdr_end < 5U || ed[el - 1U] != '\n') return el;
  size_t p = el - 1U;
  while (p > hdr_end && ed[p - 1U] != '\n')
    _invariant(_live(p) && hdr_end <= p && p <= el - 1U && ed._length == el)
  {
    p--;
  }
  if (p > hdr_end && ed[p - 1U] == '\n' && (el - 1U) - p >= 3U && ed[p] == '}') {
    if (ed[p + 1U] == ')' && ed[p + 2U] == ';') return p;
    if ((el - 1U) - p >= 4U && ed[p + 1U] == ',' && ed[p + 2U] == ' ' && ed[p + 3U] == '[') return p;
  }
  return el;
}

static bool bnd_is_simple_ident_n(_array const uint8_t *s, size_t len)
  _requires(s._length >= len)
  _ensures(len == 0U ==> !return)
  _ensures(return ==> (len > 0U &&
    ((s[0] >= 'a' && s[0] <= 'z') || (s[0] >= 'A' && s[0] <= 'Z') || s[0] == '_' || s[0] == '$')))
{
  if (len == 0U) return false;
  uint8_t c0 = s[0];
  if (!((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z') || c0 == '_' || c0 == '$')) return false;
  for (size_t i = 1U; i < len; i++)
    _invariant(i >= 1U && i <= len && s._length >= len)
    _decreases(len - i)
  {
    uint8_t c = s[i];
    if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '$')) return false;
  }
  return true;
}

static bool bnd_is_simple_ident(const char *s) {
  if (!s) return false;
  return bnd_is_simple_ident_n((const uint8_t *)s, strlen(s));
}

/* Whether ES module code of chunk `cp` may read its top-level `this` (see `may_use_top_this`). */
static bool bnd_chunk_may_use_top_this(const bnd_graph_t *g, const bnd_chunk_plan_t *cp) {
  for (uint32_t i = 0; i < cp->mod_count; i++) {
    const bnd_mod_t *m = &g->mods[cp->mods[i]];
    if (!m->is_cjs && m->any_live && m->may_use_top_this) return true;
  }
  return false;
}

/* A word that cannot name a variable in `var <word>`, in sloppy or strict code. */
static bool bnd_is_reserved_binding_word(_array const char *s, size_t len)
  _requires(s._length >= len)
  _ensures((len < 2U || len > 10U) ==> !return)
{
  switch (len) {
    case 2U:
      if (memcmp(s, "do", 2U) == 0) return true;
      if (memcmp(s, "if", 2U) == 0) return true;
      if (memcmp(s, "in", 2U) == 0) return true;
      return false;
    case 3U:
      if (memcmp(s, "for", 3U) == 0) return true;
      if (memcmp(s, "let", 3U) == 0) return true;
      if (memcmp(s, "new", 3U) == 0) return true;
      if (memcmp(s, "try", 3U) == 0) return true;
      if (memcmp(s, "var", 3U) == 0) return true;
      return false;
    case 4U:
      if (memcmp(s, "case", 4U) == 0) return true;
      if (memcmp(s, "else", 4U) == 0) return true;
      if (memcmp(s, "enum", 4U) == 0) return true;
      if (memcmp(s, "null", 4U) == 0) return true;
      if (memcmp(s, "this", 4U) == 0) return true;
      if (memcmp(s, "true", 4U) == 0) return true;
      if (memcmp(s, "void", 4U) == 0) return true;
      if (memcmp(s, "with", 4U) == 0) return true;
      return false;
    case 5U:
      if (memcmp(s, "await", 5U) == 0) return true;
      if (memcmp(s, "break", 5U) == 0) return true;
      if (memcmp(s, "catch", 5U) == 0) return true;
      if (memcmp(s, "class", 5U) == 0) return true;
      if (memcmp(s, "const", 5U) == 0) return true;
      if (memcmp(s, "false", 5U) == 0) return true;
      if (memcmp(s, "super", 5U) == 0) return true;
      if (memcmp(s, "throw", 5U) == 0) return true;
      if (memcmp(s, "while", 5U) == 0) return true;
      if (memcmp(s, "yield", 5U) == 0) return true;
      return false;
    case 6U:
      if (memcmp(s, "delete", 6U) == 0) return true;
      if (memcmp(s, "export", 6U) == 0) return true;
      if (memcmp(s, "import", 6U) == 0) return true;
      if (memcmp(s, "public", 6U) == 0) return true;
      if (memcmp(s, "return", 6U) == 0) return true;
      if (memcmp(s, "static", 6U) == 0) return true;
      if (memcmp(s, "switch", 6U) == 0) return true;
      if (memcmp(s, "typeof", 6U) == 0) return true;
      return false;
    case 7U:
      if (memcmp(s, "default", 7U) == 0) return true;
      if (memcmp(s, "extends", 7U) == 0) return true;
      if (memcmp(s, "finally", 7U) == 0) return true;
      if (memcmp(s, "package", 7U) == 0) return true;
      if (memcmp(s, "private", 7U) == 0) return true;
      return false;
    case 8U:
      if (memcmp(s, "continue", 8U) == 0) return true;
      if (memcmp(s, "debugger", 8U) == 0) return true;
      if (memcmp(s, "function", 8U) == 0) return true;
      return false;
    case 9U:
      if (memcmp(s, "interface", 9U) == 0) return true;
      if (memcmp(s, "protected", 9U) == 0) return true;
      return false;
    case 10U:
      if (memcmp(s, "implements", 10U) == 0) return true;
      if (memcmp(s, "instanceof", 10U) == 0) return true;
      return false;
    default:
      return false;
  }
}

/* `globalName` of the iife format: ASCII identifiers separated by dots (`a.b.Lib`). The first one names a
 * variable, so it cannot be a reserved word; the others name properties, which may be. */
static bool bnd_global_name_is_valid_n(_array const char *s, size_t total)
  _requires(s._length >= total)
  _ensures(total == 0U ==> !return)
{
  if (total == 0U) return false;
  size_t pos = 0U;
  bool first = true;
  while (pos < total)
    _invariant(_live(pos) && _live(first) && pos <= total && s._length >= total)
    _invariant(first ==> pos == 0U)
    _decreases(total - pos)
  {
    size_t seg_end = pos;
    while (seg_end < total && s[seg_end] != '.')
      _invariant(_live(seg_end) && seg_end >= pos && seg_end <= total && s._length >= total)
      _decreases(total - seg_end)
    {
      seg_end++;
    }
    size_t seg_len = seg_end - pos;
    if (seg_len == 0U) return false;
    uint8_t c0 = (uint8_t)s[pos];
    if (!((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z') || c0 == '_' || c0 == '$')) return false;
    for (size_t i = pos + 1U; i < seg_end; i++)
      _invariant(i >= pos + 1U && i <= seg_end && seg_end <= total && s._length >= total)
      _decreases(seg_end - i)
    {
      uint8_t c = (uint8_t)s[i];
      if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '$')) return false;
    }
    if (first && bnd_is_reserved_binding_word(s, seg_len)) return false;
    first = false;
    if (seg_end == total) return true;
    if (total - seg_end <= 1U) return false;
    pos = seg_end + 1U;
  }
  return false;
}

static bool bnd_global_name_is_valid(const char *s) {
  if (!s) return false;
  return bnd_global_name_is_valid_n(s, strlen(s));
}

/* Assigns the iife result to `globalName`. For `a.b.Lib`, as esbuild does, an object already on the path is
 * kept and a missing one is created: `var a = a || {}; a.b = a.b || {}; a.b.Lib = `. One line, so the source map
 * line count of the header does not change. */
static void bnd_emit_global_name_prefix(tmt_min_buf_t *buf, const char *name) {
  const char *dot = strchr(name, '.');
  if (!dot) {
    buf_cstr(buf, "var ");
    buf_cstr(buf, name);
    buf_cstr(buf, " = ");
    return;
  }
  buf_cstr(buf, "var ");
  tmt_min_buf_append(buf, (const uint8_t *)name, (size_t)(dot - name));
  buf_cstr(buf, " = ");
  tmt_min_buf_append(buf, (const uint8_t *)name, (size_t)(dot - name));
  buf_cstr(buf, " || {}; ");
  for (const char *next = strchr(dot + 1, '.'); next; next = strchr(next + 1, '.')) {
    tmt_min_buf_append(buf, (const uint8_t *)name, (size_t)(next - name));
    buf_cstr(buf, " = ");
    tmt_min_buf_append(buf, (const uint8_t *)name, (size_t)(next - name));
    buf_cstr(buf, " || {}; ");
  }
  buf_cstr(buf, name);
  buf_cstr(buf, " = ");
}

static const char *ESM_NS_HELPER =
  "var __esmNS = (g) => {\n"
  "  var t = Object.create(null), _hop = Object.prototype.hasOwnProperty;\n"
  "  for (var k of Object.keys(g).sort()) Object.defineProperty(t, k, { __proto__: null, value: void 0, writable: true, enumerable: true, configurable: false });\n"
  "  Object.defineProperty(t, Symbol.toStringTag, { __proto__: null, value: 'Module' });\n"
  "  Object.preventExtensions(t);\n"
  "  return new Proxy(t, {\n"
  "    __proto__: null,\n"
  "    get(o, p, r) { return _hop.call(g, p) ? g[p]() : Reflect.get(o, p, r); },\n"
  "    getOwnPropertyDescriptor(o, p) { if (_hop.call(g, p)) return { __proto__: null, value: g[p](), writable: true, enumerable: true, configurable: false }; var d = Reflect.getOwnPropertyDescriptor(o, p); return d ? { __proto__: null, value: d.value, writable: d.writable, enumerable: d.enumerable, configurable: d.configurable } : d; },\n"
  "    defineProperty(o, p, d) { if (p === Symbol.toStringTag) return !_hop.call(d, 'get') && !_hop.call(d, 'set') && d.configurable !== true && d.enumerable !== true && d.writable !== true && (!_hop.call(d, 'value') || d.value === 'Module'); if (!_hop.call(g, p)) return false; if (_hop.call(d, 'get') || _hop.call(d, 'set') || d.configurable === true || d.enumerable === false || d.writable === false) return false; if (_hop.call(d, 'value') && !Object.is(d.value, g[p]())) return false; return true; },\n"
  "    set() { return false; },\n"
  "    deleteProperty(o, p) { return !_hop.call(g, p) && p !== Symbol.toStringTag; },\n"
  "    setPrototypeOf(_, v) { return v === null; }\n"
  "  });\n"
  "};\n";

static const char *ESM_NS_EXTERNAL_CJS_HELPER =
  "__esmNS.x = (m, spec) => {\n"
  "  if (spec && __esmNS.m && __esmNS.m[spec]) return __esmNS.m[spec].s(m);\n"
  "  var c, h, isM = 0, _u = 0;\n"
  "  if (m && (typeof m === 'object' || typeof m === 'function')) {\n"
  "    try { _u = typeof process === 'object' && process && typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:util') : 0; } catch (_) { _u = 0; }\n"
  "    try { if (_u && _u.types && typeof _u.types.isModuleNamespaceObject === 'function') isM = _u.types.isModuleNamespaceObject(m); else if (typeof m === 'object') { var _g = typeof Reflect === 'object' && Reflect && typeof Reflect.getOwnPropertyDescriptor === 'function' ? Reflect.getOwnPropertyDescriptor : Object.getOwnPropertyDescriptor, td = _g(m, Symbol.toStringTag); isM = !!(Object.getPrototypeOf(m) === null && !Object.isExtensible(m) && td && td.value === 'Module' && !td.writable && !td.enumerable && !td.configurable); } } catch (_) { isM = 0; }\n"
  "    if (isM) return m;\n"
  "    c = __esmNS.c || (__esmNS.c = new globalThis.WeakMap()); h = c.get(m); if (h) return h;\n"
  "  }\n"
  "  var g = Object.create(null), isP = 0, sw = 0;\n"
  "  try { isP = !!(_u && _u.types && typeof _u.types.isProxy === 'function' && _u.types.isProxy(m)); } catch (_) { isP = 0; }\n"
  "  if (!isP && m && (typeof m === 'object' || typeof m === 'function')) { sw = __esmNS.w.get(m); if (!sw) { sw = Object.create(null); __esmNS.w.set(m, sw); } }\n"
  "  if (m && (typeof m === 'object' || typeof m === 'function')) for (var k of Object.keys(m)) if (k !== 'default') { var _d = isP ? 0 : Object.getOwnPropertyDescriptor(m, k); if (!isP && _d && !_d.get && !_d.set) { var _dv = _d.value; if (sw && !(k in sw)) sw[k] = _dv; g[k] = ((v) => () => v)(_dv); } else g[k] = ((k) => () => m[k])(k); }\n"
  "  g.default = () => (m != null && m.__esModule ? m.default : m);\n"
  "  var n = __esmNS(g);\n"
  "  if (c) c.set(m, n);\n"
  "  return n;\n"
  "};\n"
  "Object.defineProperty(__esmNS, 'u', { __proto__: null, value: globalThis.Symbol() });\n"
  "Object.defineProperty(__esmNS, 'm', { __proto__: null, value: Object.create(null) });\n"
  "Object.defineProperty(__esmNS, 'w', { __proto__: null, value: new globalThis.WeakMap() });\n"
  "Object.defineProperty(__esmNS, 'l', { __proto__: null, value: (spec, get, ks, st) => {\n"
  "  var e = spec ? __esmNS.m[spec] : 0;\n"
  "  if (e) { e.g.push(get); return e.p; }\n"
  "  var r, gs = [get], t = Object.create(null);\n"
  "  Object.defineProperty(t, Symbol.toStringTag, { __proto__: null, value: 'Module' });\n"
  "  if (ks) for (var _k of ks) if (_k !== Symbol.toStringTag) Object.defineProperty(t, _k, { __proto__: null, value: void 0, writable: true, enumerable: true, configurable: !st });\n"
  "  if (st) Object.preventExtensions(t);\n"
  "  var sync = (m) => { if (r) return r; r = __esmNS.x(m); if (Object.isExtensible(t)) { for (var k of Reflect.ownKeys(t)) if (k !== Symbol.toStringTag && !(k in r)) delete t[k]; for (var k of Reflect.ownKeys(r)) if (k !== Symbol.toStringTag) Object.defineProperty(t, k, { __proto__: null, value: void 0, writable: true, enumerable: true, configurable: false }); Object.preventExtensions(t); } return r; };\n"
  "  var res = () => { if (r) return r; for (var i = 0; i < gs.length; i++) { var m = gs[i](); if (m !== __esmNS.u) return sync(m); } return 0; };\n"
  "  var p = new Proxy(t, {\n"
  "    __proto__: null,\n"
  "    get(o, k) { var x = res(); return x ? Reflect.get(x, k, x) : (k === Symbol.toStringTag ? 'Module' : void 0); },\n"
  "    getOwnPropertyDescriptor(o, k) { var x = res(); if (!x) return Reflect.getOwnPropertyDescriptor(o, k); if (!Object.isExtensible(o)) { var od = Reflect.getOwnPropertyDescriptor(o, k); if (!od) return void 0; var d = Reflect.getOwnPropertyDescriptor(x, k); if (!d) return od; return od.configurable ? { __proto__: null, value: d.value, writable: d.writable, enumerable: d.enumerable, configurable: true } : d; } return Reflect.getOwnPropertyDescriptor(x, k); },\n"
  "    has(o, k) { var x = res(); if (!x) return k in o; return !Object.isExtensible(o) ? ((k in o) || (k in x)) : (k in x); },\n"
  "    ownKeys(o) { var x = res(); if (!x) return Reflect.ownKeys(o); return Object.isExtensible(o) ? Reflect.ownKeys(x) : Reflect.ownKeys(o); },\n"
  "    isExtensible(o) { res(); return Reflect.isExtensible(o); },\n"
  "    set() { return false; },\n"
  "    defineProperty(o, k, d) { var x = res(); if (x) return Reflect.defineProperty(x, k, d); var od = Reflect.getOwnPropertyDescriptor(o, k); return !!(od && !od.configurable && !d.get && !d.set && !d.configurable && (d.enumerable === void 0 || d.enumerable === od.enumerable) && (d.writable === void 0 || d.writable === od.writable) && (!('value' in d) || Object.is(d.value, od.value))); },\n"
  "    deleteProperty(o, k) { var x = res(); if (!x) return !(k in o); return (!Object.isExtensible(o) && (k in o)) ? false : Reflect.deleteProperty(x, k); },\n"
  "    setPrototypeOf(_, v) { return v === null; }\n"
  "  });\n"
  "  if (spec) __esmNS.m[spec] = { __proto__: null, p, g: gs, s: (m) => { sync(m); return p; } };\n"
  "  return p;\n"
  "} });\n";

/* True when one of `reqs[0..n)` is a static `import` or `export ... from`. */
static bool bnd_reqs_have_static(_array const bnd_req_t *reqs, uint32_t n)
  _requires(reqs._length >= n)
  _ensures(return ==> _exists(uint32_t j, j < n && (reqs[j].kind == BND_REQ_IMPORT || reqs[j].kind == BND_REQ_REEXPORT)))
  _ensures(!return ==> _forall(uint32_t j, j < n ==> (reqs[j].kind != BND_REQ_IMPORT && reqs[j].kind != BND_REQ_REEXPORT)))
{
  for (uint32_t i = 0; i < n; i++)
    _invariant(_live(i) && i <= n && reqs._length >= n)
    _invariant(_forall(uint32_t j, (j < n && j < i) ==>
                                   (reqs[j].kind != BND_REQ_IMPORT && reqs[j].kind != BND_REQ_REEXPORT)))
    _decreases(n - i)
  {
    if (reqs[i].kind == BND_REQ_IMPORT || reqs[i].kind == BND_REQ_REEXPORT) return true;
  }
  return false;
}

/* True when the module is certainly an ES module: it has module syntax, a module file extension, or its
 * package says so. A file without any of these that is not CommonJS either is merely treated as one. */
static bool bnd_mod_is_known_esm(const bnd_mod_t *m) {
  if (m->has_esm || m->import_count > 0U || m->export_count > 0U) return true;
  if (bnd_reqs_have_static(m->reqs, m->req_count)) return true;
  if (!m->path) return false;
  const size_t plen = strlen(m->path);
  return plen >= 4U && (strcmp(m->path + plen - 4U, ".mjs") == 0 || strcmp(m->path + plen - 4U, ".mts") == 0);
}

static bool bnd_add_format_suspect(tmt_bnd_result_t *out, uint32_t *cap, tmt_bnd_suspect_kind_t kind,
                                   const bnd_mod_t *m, const bnd_stmt_t *st, const char *fmt_name) {
  if (out->format_suspect_count >= *cap) {
    if (*cap > (UINT32_MAX >> 1) / (uint32_t)sizeof(tmt_bnd_format_suspect_t)) return false;
    uint32_t nc = *cap ? *cap * 2U : 4U;
    tmt_bnd_format_suspect_t *na =
      (tmt_bnd_format_suspect_t *)realloc(out->format_suspects, (size_t)nc * sizeof(tmt_bnd_format_suspect_t));
    if (!na) return false;
    out->format_suspects = na;
    *cap = nc;
  }
  /* The statement as a script could hold it: without `export`, and for `export default` the expression alone. */
  uint32_t cs = st->start, ce = st->end;
  bool is_expression = false;
  if (ce > m->js_len) ce = m->js_len;
  if (cs > ce) cs = ce;
  if (st->kind == BND_STMT_EXPORT_DEFAULT && st->default_expr_start > cs && st->default_expr_start <= ce) {
    cs = st->default_expr_start;
    is_expression = true;
    while (ce > cs && m->js[ce - 1U] == ';') ce--;
  } else if (st->kind == BND_STMT_EXPORT_DECL && st->strip_prefix_end > cs && st->strip_prefix_end <= ce) {
    cs = st->strip_prefix_end;
  }
  const char *what = kind == TMT_BND_SUSPECT_TLA ? "Top-level await" : "import.meta";
  const char *mpath = m->path ? m->path : "<unknown>";
  size_t need = strlen(what) + strlen(mpath) + strlen(fmt_name) + 64U;
  char *msg = (char *)malloc(need);
  char *code = (char *)malloc((size_t)(ce - cs) + 1U);
  if (!msg || !code) {
    free(msg);
    free(code);
    return false;
  }
  snprintf(msg, need, "%s in '%s' is not supported with output format '%s'", what, mpath, fmt_name);
  if (ce > cs) memcpy(code, m->js + cs, (size_t)(ce - cs));
  code[ce - cs] = '\0';
  bool is_esm = bnd_mod_is_known_esm(m);
  /* The copy only serves to ask a parser about `await`; see the callee for why `arguments` goes. */
  if (kind == TMT_BND_SUSPECT_TLA && is_esm && !bnd_neutralize_arguments_identifiers((uint8_t *)code, ce - cs)) {
    free(msg);
    free(code);
    return false;
  }
  tmt_bnd_format_suspect_t *fs = &out->format_suspects[out->format_suspect_count++];
  fs->kind = kind;
  fs->message = msg;
  fs->code = code;
  fs->code_len = (size_t)(ce - cs);
  fs->is_expression = is_expression;
  fs->is_esm = is_esm;
  return true;
}

/* `cjs` and `iife` output wraps modules in a plain function. `import.meta` cannot be expressed there, and
 * top-level `await` only works in a module that is loaded lazily through `import()` alone (its wrapper is
 * async). Runs after tree shaking, so that only statements that reach the output are reported: one
 * suspect per statement and construct, for the caller to confirm. Returns false when out of memory. */
static bool bnd_collect_format_suspects(const bnd_graph_t *g, const tmt_bnd_options_t *opts,
                                        const uint32_t *entry_mods, tmt_bnd_result_t *out) {
  if (g->mod_count == 0U) return true;
  bool any = false;
  for (uint32_t mid = 0; mid < g->mod_count && !any; mid++) {
    const bnd_mod_t *fm = &g->mods[mid];
    any = !fm->is_cjs && (fm->has_tla || fm->has_import_meta);
  }
  if (!any) return true;
  /* Modules that an entry reaches through static imports alone run synchronously. */
  uint8_t *static_seen = (uint8_t *)calloc(g->mod_count, 1U);
  uint32_t *static_queue = (uint32_t *)malloc((size_t)g->mod_count * sizeof(uint32_t));
  if (!static_seen || !static_queue) {
    free(static_seen);
    free(static_queue);
    return false;
  }
  uint32_t qh = 0, qt = 0;
  for (uint32_t ei = 0; ei < opts->entry_count; ei++) {
    if (entry_mods[ei] < g->mod_count && !static_seen[entry_mods[ei]]) {
      static_seen[entry_mods[ei]] = 1U;
      static_queue[qt++] = entry_mods[ei];
    }
  }
  while (qh < qt) {
    const bnd_mod_t *sm = &g->mods[static_queue[qh++]];
    for (uint32_t r = 0; r < sm->req_count; r++) {
      const bnd_req_t *rq = &sm->reqs[r];
      if (rq->kind == BND_REQ_DYNAMIC_IMPORT || rq->target_mod < 0) continue;
      if ((uint32_t)rq->target_mod < g->mod_count && !static_seen[rq->target_mod]) {
        static_seen[rq->target_mod] = 1U;
        static_queue[qt++] = (uint32_t)rq->target_mod;
      }
    }
  }
  const char *fmt_name = opts->format == TMT_BND_FMT_CJS ? "cjs" : "iife";
  uint32_t cap = out->format_suspect_count;
  bool ok = true;
  for (uint32_t mid = 0; mid < g->mod_count && ok; mid++) {
    const bnd_mod_t *fm = &g->mods[mid];
    if (fm->is_cjs || !fm->js || !(fm->has_tla || fm->has_import_meta)) continue;
    for (uint32_t s = 0; s < fm->stmt_count && ok; s++) {
      const bnd_stmt_t *st = &fm->stmts[s];
      if (!st->is_live) continue;
      if (st->has_import_meta) ok = bnd_add_format_suspect(out, &cap, TMT_BND_SUSPECT_IMPORT_META, fm, st, fmt_name);
      if (ok && st->has_tla && static_seen[mid]) ok = bnd_add_format_suspect(out, &cap, TMT_BND_SUSPECT_TLA, fm, st, fmt_name);
    }
  }
  free(static_seen);
  free(static_queue);
  return ok;
}

/* A module that calls `eval(...)` directly reads its top-level names and import bindings by their spelling. The
 * bundle keeps a name only where it can (Stage 5a): return the first one that it does not keep in `m` as a
 * binding of the same spelling and value, or NULL. Bindings of a lazily loaded module are read through its
 * namespace object, so none of them reaches an `eval` under its name. Sets `*oom` when out of memory. */
static const char *bnd_eval_lost_name(const bnd_graph_t *g, const bnd_mod_t *m, uint32_t mid, const uint8_t *lazy_mods,
                                      bool splitting, bool *oom) {
  (void)mid;
  for (uint32_t d = 0; d < m->decl_count; d++) {
    const bnd_decl_t *dc = &m->decls[d];
    if (dc->name_start == UINT32_MAX || dc->is_star_synth || dc->from_ns_prop || !m->stmts[dc->stmt_idx].is_live) continue;
    if (!dc->canonical_name || strcmp(dc->canonical_name, dc->name) != 0) return dc->name;
  }
  uint8_t *imp_live = bnd_build_mod_imp_live(m);
  if (m->import_count && !imp_live) { *oom = true; return NULL; }
  const char *lost = NULL;
  for (uint32_t ii = 0; ii < m->import_count && !lost; ii++) {
    const bnd_import_binding_t *ib = &m->imports[ii];
    if (!ib->local_name || ib->req_idx >= m->req_count) continue;
    const bnd_req_t *rq = &m->reqs[ib->req_idx];
    if (rq->is_external) {
      /* External imports keep their local name in esm output; elsewhere only namespace imports are bound as consts. */
      if (g->opts->format == TMT_BND_FMT_CJS && !ib->is_namespace) lost = ib->local_name;
      else if (ib->cjs_imp_name && strcmp(ib->cjs_imp_name, ib->local_name) != 0) lost = ib->local_name;
      continue;
    }
    const int32_t tm = ib->is_namespace && ib->origin_mod >= 0 ? ib->origin_mod : rq->target_mod;
    if (tm < 0 || (!splitting && lazy_mods && (lazy_mods[tm] || lazy_mods[ib->origin_mod >= 0 ? ib->origin_mod : tm]))) {
      lost = ib->local_name;
    } else if (ib->is_namespace) {
      if (ib->ns_direct_only || strcmp(ib->ns_local_name, ib->local_name) != 0) lost = ib->local_name;
    } else if (g->mods[tm].is_cjs) {
      if (!imp_live || !imp_live[ii] || !ib->cjs_imp_name || strcmp(ib->cjs_imp_name, ib->local_name) != 0) lost = ib->local_name;
    } else if (ib->origin_mod < 0 || ib->origin_decl_sym < 0) {
      lost = ib->local_name;
    } else {
      const bnd_mod_t *om = &g->mods[ib->origin_mod];
      const bnd_decl_t *od = &om->decls[ib->origin_decl_sym];
      if (!om->stmts[od->stmt_idx].is_live || !od->canonical_name || strcmp(od->canonical_name, ib->local_name) != 0 ||
          (od->esm_ext_imp_plus1 != 0U && g->opts->format != TMT_BND_FMT_ESM) ||
          od->ext_multi_star || od->from_ns_prop || od->is_star_synth || od->ext_reexport_idx_plus1 != 0U ||
          od->cjs_reexport_idx_plus1 != 0U || od->hoist_to_chunk_top) {
        lost = ib->local_name;
      }
    }
  }
  free(imp_live);
  return lost;
}

/* An import binding is read-only: a direct eval that assigns it (`eval("x = 7")`) throws a TypeError. Once the
 * bundle keeps the name (bnd_eval_lost_name), the eval reaches the binding it is bound to, which refuses the write only
 * when it is a `const` of an ES module, a namespace object or a CommonJS import (`const` snapshots), or an external
 * import kept as an import in esm output. Return the first import name of `m` whose binding a direct eval could write, or NULL. */
static const char *bnd_eval_writable_import(const bnd_graph_t *g, const bnd_mod_t *m, uint32_t mid) {
  for (uint32_t ii = 0; ii < m->import_count; ii++) {
    const bnd_import_binding_t *ib = &m->imports[ii];
    if (!ib->local_name || ib->req_idx >= m->req_count) continue;
    const bnd_req_t *rq = &m->reqs[ib->req_idx];
    if (rq->is_external) {
      if (g->opts->format == TMT_BND_FMT_ESM && (!ib->cjs_imp_name || strcmp(ib->cjs_imp_name, ib->local_name) == 0)) continue;
      if (g->opts->format == TMT_BND_FMT_CJS && ib->is_namespace && ib->cjs_imp_name && strcmp(ib->cjs_imp_name, ib->local_name) == 0) continue;
      return ib->local_name;
    }
    if (ib->is_namespace) continue;
    const int32_t tm = rq->target_mod;
    /* A CommonJS import is a `const` snapshot of the value when no prior static import can cycle back to `m` */
    if (tm >= 0 && g->mods[tm].is_cjs && ib->cjs_imp_name && strcmp(ib->cjs_imp_name, ib->local_name) == 0 &&
        !bnd_cjs_req_has_prior_cycle(g, m, mid, ib->req_idx)) continue;
    if (tm < 0 || g->mods[tm].is_cjs || ib->origin_mod < 0 || ib->origin_decl_sym < 0) return ib->local_name;
    const bnd_mod_t *om = &g->mods[ib->origin_mod];
    const bnd_decl_t *od = &om->decls[ib->origin_decl_sym];
    if (om->is_cjs || od->kind != BND_DECL_CONST || od->esm_ext_imp_plus1 != 0U) {
      if (od->esm_ext_imp_plus1 != 0U && g->opts->format == TMT_BND_FMT_ESM) continue;
      return ib->local_name;
    }
  }
  return NULL;
}

/* ---- Pure helpers of the bundle phases (proved with PAL, see scripts/verify-pal.sh) ---- */

/* Next capacity of a growing array: `first` for an empty one, then twice the old one. UINT32_MAX when that does not
 * fit, never a smaller number. */
static uint32_t bnd_grow_cap(uint32_t cap, uint32_t first)
  _ensures(cap == 0U ==> return == first)
  _ensures((cap > 0U && cap <= 0x7fffffffU) ==> (uint64_t)return == (uint64_t)cap * 2ULL)
  _ensures(cap > 0x7fffffffU ==> return == 0xffffffffU)
{
  if (cap == 0U) return first;
  if (cap > 0x7fffffffU) return 0xffffffffU;
  return cap * 2U;
}

/* Slots of an open-addressing table for `count` keys: a power of two that leaves at least half of them free, so that
 * every probe ends at an empty slot. 0 when no such size is representable. */
static uint64_t bnd_probe_table_cap(uint64_t count)
  _ensures(count > 0x0fffffffffffffffULL ==> return == 0ULL)
  _ensures(count <= 0x0fffffffffffffffULL ==> (return >= 16ULL && return >= count * 2ULL + 16ULL))
{
  if (count > 0x0fffffffffffffffULL) return 0ULL;
  const uint64_t need = count * 2ULL + 16ULL;
  uint64_t cap = 16ULL;
  while (cap < need)
    _invariant(_live(cap) && _live(need) && cap >= 16ULL && cap <= 0x4000000000000020ULL)
    _invariant(need == count * 2ULL + 16ULL && need <= 0x200000000000000eULL)
    _decreases(0x4000000000000020ULL - cap)
  {
    cap = cap * 2ULL;
  }
  return cap;
}

/* Position of the first `v` in `list[0..n)`, or `n`. */
static uint32_t bnd_u32_index(_array const uint32_t *list, uint32_t n, uint32_t v)
  _requires(list._length >= n)
  _ensures(return <= n)
  _ensures(return < n ==> list[return] == v)
  _ensures(_forall(uint32_t j, (j < n && j < return) ==> list[j] != v))
{
  for (uint32_t i = 0; i < n; i++)
    _invariant(_live(i) && i <= n && list._length >= n)
    _invariant(_forall(uint32_t j, (j < n && j < i) ==> list[j] != v))
    _decreases(n - i)
  {
    if (list[i] == v) return i;
  }
  return n;
}

static bool bnd_u32_list_has(_array const uint32_t *list, uint32_t n, uint32_t v)
  _requires(list._length >= n)
  _ensures(return ==> _exists(uint32_t j, j < n && list[j] == v))
  _ensures(!return ==> _forall(uint32_t j, j < n ==> list[j] != v))
{
  const uint32_t at = bnd_u32_index(list, n, v);
  return at < n;
}

/* True when a flag of `flags[0..n)` is set. */
static bool bnd_any_set(_array const uint8_t *flags, uint32_t n)
  _requires(flags._length >= n)
  _ensures(return ==> _exists(uint32_t j, j < n && flags[j] != 0U))
  _ensures(!return ==> _forall(uint32_t j, j < n ==> flags[j] == 0U))
{
  for (uint32_t i = 0; i < n; i++)
    _invariant(_live(i) && i <= n && flags._length >= n)
    _invariant(_forall(uint32_t j, (j < n && j < i) ==> flags[j] == 0U))
    _decreases(n - i)
  {
    if (flags[i] != 0U) return true;
  }
  return false;
}

/* True when the flag of a module listed in `ids[0..n)` is set. `flags` has one entry per module. */
static bool bnd_any_flagged(_array const uint32_t *ids, uint32_t n, _array const uint8_t *flags, uint32_t flag_count)
  _requires(ids._length >= n && flags._length >= flag_count)
  _ensures(return ==> _exists(uint32_t j, j < n && ids[j] < flag_count && flags[ids[j]] != 0U))
  _ensures(!return ==> _forall(uint32_t j, (j < n && ids[j] < flag_count) ==> flags[ids[j]] == 0U))
{
  for (uint32_t i = 0; i < n; i++)
    _invariant(_live(i) && i <= n && ids._length >= n && flags._length >= flag_count)
    _invariant(_forall(uint32_t j, (j < n && j < i && ids[j] < flag_count) ==> flags[ids[j]] == 0U))
    _decreases(n - i)
  {
    const uint32_t id = ids[i];
    if (id < flag_count && flags[id] != 0U) return true;
  }
  return false;
}

/* End of the first line of `s[0..n)`, after its `\n`; `n` when there is none. */
static size_t bnd_line_end(_array const uint8_t *s, size_t n)
  _requires(s._length >= n)
  _ensures(return <= n && (n > 0U ==> return > 0U))
  _ensures((return > 0U && return < n) ==> s[return - 1U] == '\n')
  _ensures(_forall(size_t j, (j < n && return > 0U && j < return - 1U) ==> s[j] != '\n'))
{
  for (size_t i = 0; i < n; i++)
    _invariant(_live(i) && i <= n && s._length >= n)
    _invariant(_forall(size_t j, (j < n && j < i) ==> s[j] != '\n'))
    _decreases(n - i)
  {
    if (s[i] == '\n') return i + 1U;
  }
  return n;
}

/* Length of the line break at `s[i]`: 2 for `\r\n`, 1 for a lone `\n` or `\r`, 0 for any other byte. */
static size_t bnd_newline_len(_array const uint8_t *s, size_t n, size_t i)
  _requires(s._length >= n && i < n)
  _ensures(return <= 2U && return <= n - i)
  _ensures((return == 0U) == (s[i] != '\n' && s[i] != '\r'))
  _ensures((return == 2U) == (s[i] == '\r' && n - i > 1U && s[i + 1U] == '\n'))
{
  if (s[i] == '\n') return 1U;
  if (s[i] != '\r') return 0U;
  if (n - i > 1U && s[i + 1U] == '\n') return 2U;
  return 1U;
}

/* `s[0..n)` is a file extension with its dot. True for .js .ts .jsx .tsx .mjs .cjs .mts .cts .json in any case. */
static bool bnd_ext_is_supported_n(_array const uint8_t *s, size_t n)
  _requires(s._length >= n)
  _ensures((n < 3U || n > 5U) ==> !return)
  _ensures(return ==> (n >= 3U && s[0] == '.'))
  _ensures((n == 3U && s[0] == '.' && (s[1] == 'j' || s[1] == 't') && s[2] == 's') ==> return)
  _ensures((n == 5U && return) ==> (s[1] == 'j' || s[1] == 'J'))
{
  if (n < 3U || n > 5U || s[0] != '.') return false;
  const uint8_t c1 = bnd_ascii_lower(s[1]);
  const uint8_t c2 = bnd_ascii_lower(s[2]);
  if (n == 3U) return (c1 == 'j' || c1 == 't') && c2 == 's';
  const uint8_t c3 = bnd_ascii_lower(s[3]);
  if (n == 4U) {
    if (c1 == 'j' || c1 == 't') return c2 == 's' && c3 == 'x';
    return (c1 == 'm' || c1 == 'c') && (c2 == 'j' || c2 == 't') && c3 == 's';
  }
  const uint8_t c4 = bnd_ascii_lower(s[4]);
  return c1 == 'j' && c2 == 's' && c3 == 'o' && c4 == 'n';
}

/* First `export ... from` statement that starts at `start`, or -1. */
static int32_t bnd_find_reexport_stmt(_array const bnd_stmt_t *stmts, uint32_t stmt_count, uint32_t start)
  _requires(stmts._length >= stmt_count && stmt_count <= 0x7fffffffU)
  _ensures(return >= -1 && return < (int32_t)stmt_count)
  _ensures(return >= 0 ==> (stmts[return].start == start && stmts[return].kind == BND_STMT_REEXPORT))
{
  for (uint32_t i = 0; i < stmt_count; i++)
    _invariant(_live(i) && i <= stmt_count && stmts._length >= stmt_count)
    _decreases(stmt_count - i)
  {
    if (stmts[i].kind == BND_STMT_REEXPORT && stmts[i].start == start) return (int32_t)i;
  }
  return -1;
}

/* `tmt_minify_opts_t.flags` of an output chunk. Without `minify` only whitespace and the branches that a `define` made
 * dead go, and the two `keep` options do not matter. The numbers are the TMT_MIN_* flags, checked below. */
static uint32_t bnd_chunk_minify_flags(bool minify, bool keep_names, bool keep_legal, bool is_module)
  _ensures(return == (minify ? 7U : 65U) + ((minify && keep_names) ? 32U : 0U) +
                     ((minify && keep_legal) ? 8U : 0U) + (is_module ? 16U : 0U))
{
  const uint32_t base = minify ? 7U : 65U;
  const uint32_t names = (minify && keep_names) ? 32U : 0U;
  const uint32_t legal = (minify && keep_legal) ? 8U : 0U;
  const uint32_t esm = is_module ? 16U : 0U;
  return base + names + legal + esm;
}

#ifndef C2PULSE
_Static_assert(TMT_MIN_WHITESPACE == 1 && (TMT_MIN_WHITESPACE | TMT_MIN_SYNTAX | TMT_MIN_IDENTIFIERS) == 7 &&
               TMT_MIN_KEEP_LEGAL == 8 && TMT_MIN_MODULE == 16 && TMT_MIN_KEEP_NAMES == 32 &&
               TMT_MIN_DEFINE_FOLD == 64,
               "bnd_chunk_minify_flags spells out the TMT_MIN_* flags");
#endif

/* True when the name of the file has an extension that the bundler cannot load. */
static bool bnd_has_unsupported_ext(const char *path) {
  const char *slash = strrchr(path, '/');
  const char *bslash = strrchr(path, '\\');
  const char *sep = slash && bslash ? (slash > bslash ? slash : bslash) : (slash ? slash : bslash);
  const char *base = sep ? sep + 1 : path;
  const char *dot = strrchr(base, '.');
  return dot && dot != base && !bnd_ext_is_supported_n((const uint8_t *)dot, strlen(dot));
}

/* ---- State of one build ---- */

/* What the phases of `tmt_bundle_run` hand on. It owns every pointer except `opts` and `out`; `tmt_bundle_run`
 * releases them, so a phase stores what it allocates here at once and just returns false when it fails. */
typedef struct {
  const tmt_bnd_options_t *opts;
  tmt_bnd_result_t *out;
  bool splitting;
  uint32_t conc;
  bnd_graph_t g;
  ext_exp_cache_t ext_cache;
  uint32_t *entry_mods;          /* module of each entry point */
  uint8_t *vis;                  /* scratch of the export resolver, one flag per module (Stage 2 only) */
  uint32_t *exec_order;          /* modules in evaluation order */
  uint32_t exec_len;
  uint32_t late_slot_count;      /* used entries of `g.late_slot_buf` */
  bnd_chunk_plan_t *cplans;
  uint32_t cplan_count;
  int32_t *mod_to_chunk;         /* three tables of `g.mod_count` entries, see tmt_bundle_plan_chunks */
  bool hoist_split_ext;
  /* Names of run-time helpers that no module uses. The first four have the same size. */
  char val_helper_name[48];
  char write_trap_name[48];
  char cjs_req_name[48];
  char ext_snap_name[48];
  char args_helper[32];
  /* One flag per module */
  uint8_t *dyn_targets;          /* target of an `import()` */
  uint8_t *lazy_mods;            /* registered with `__esmR` instead of running in place */
  uint8_t *eager_eval_mods;      /* the part of `lazy_mods` that is imported statically */
  uint8_t *split_ns_owner;       /* its chunk builds the namespace object that chunks share */
  uint8_t *split_ns_cross;       /* another chunk reads that object */
  uint8_t *split_ns_eager_exp;   /* another chunk re-exports that object */
  /* Chunks that no plan has: helpers of stub chunks and wrappers for `import()` */
  tmt_bnd_chunk_t *extra_chunks;
  uint32_t extra_chunk_count, extra_chunk_cap;
} TmtBundleCtx;

/* Code with the source map entry of each of its lines. */
typedef struct {
  tmt_min_buf_t buf;
  sm_line_map_t *lines;
  uint32_t line_count, line_cap;
  size_t cursor;                 /* the bytes of `buf` before it have their entries */
} TmtChunkText;

/* State of one output chunk while it is written. `tmt_bundle_emit_chunk` releases it. */
typedef struct {
  const bnd_chunk_plan_t *cp;
  tmt_bnd_chunk_t *ch;
  uint32_t ci;
  TmtChunkText text;
  TmtChunkText lazy_text;        /* lazily loaded ES modules, held back until the strict function is open */
  tmt_min_buf_t ext_ns_tail;     /* deferred `import * as __ext_nsx_*` declarations of this chunk */
  bnd_u64_set_t ext_ns_declared;
  bool want_sm;
  bool sm_oom;
  bool need_cjs_helper;
  bool need_args_helper;
  bool wrap_cjs_esm_strict;
  bool wrap_esm_strict;
  bool esm_strict_directive;
  bool esm_strict_open;
  bool iife_strict_fn;
  bool hoisted_eager_cjs;
  bool cjs_slot_calls;
  bool use_cjs_actions;
  /* One entry per module */
  uint8_t *hoisted_cjs_reexp_ns;
  uint8_t *stub_ns_imported;
  uint8_t *static_ns_needed;
  uint8_t *eager_async;
  uint8_t *cjs_req_ns;
  uint32_t *eager_fulfill_at;
  cjs_action_t *cjs_acts;
  uint32_t cjs_act_cnt, cjs_act_cap;
} TmtChunkCtx;

/* Resolves the entry points and, from there, reads, lowers and parses every module of the bundle. */
static bool tmt_bundle_load_graph(TmtBundleCtx *c) {
  const tmt_bnd_options_t *opts = c->opts;
  tmt_bnd_result_t *out = c->out;
  bnd_graph_t *g = &c->g;
  g->opts = opts;
  if (!resolver_init(&g->resolver, opts)) {
    out->error_message = bnd_strdup("Out of memory initializing resolver");
    return false;
  }

  /* Register entry points */
  uint32_t *entry_mods = c->entry_mods = (uint32_t *)malloc((size_t)opts->entry_count * sizeof(uint32_t));
  if (!entry_mods) { out->error_message = bnd_strdup("Out of memory"); return false; }

  for (uint32_t i = 0; i < opts->entry_count; i++) {
    char *ep = (opts->vfile_count > 0 || path_is_abs(opts->entries[i]))
      ? normalize_posix_path(opts->entries[i])
      : path_join_norm(opts->cwd ? opts->cwd : ".", opts->entries[i]);
    if (!ep) { out->error_message = bnd_strdup("Out of memory"); return false; }
    const char *entry = opts->entries[i];
    char *probed = resolver_probe(&g->resolver, ep, BND_DIRECTORY_SPEC(entry));
    free(ep);
    if (!probed || g->resolver.oom) {
      free(probed);
      char err[512];
      snprintf(err, sizeof(err), "%s: %s", g->resolver.oom ? "Out of memory resolving entry point" : "Could not resolve entry point",
               opts->entries[i]);
      out->error_message = bnd_strdup(err);
      return false;
    }
    if (bnd_has_unsupported_ext(probed)) {
      size_t need = strlen(probed) + 128U;
      char *err = (char *)malloc(need);
      if (err) {
        snprintf(err, need, "Unsupported entry asset '%s': bundler only supports JS/TS/JSX/TSX/JSON modules", probed);
        out->error_message = err;
      } else {
        out->error_message = bnd_strdup("Unsupported entry asset");
      }
      free(probed);
      return false;
    }
    int32_t mid = graph_intern_mod(g, probed);
    free(probed);
    if (mid < 0) { out->error_message = bnd_strdup("Out of memory"); return false; }
    entry_mods[i] = (uint32_t)mid;
  }

  /* Stage 1: BFS Frontier Discovery with Parallel C11 Load + TS Strip + Zero-AST Parse */
  uint32_t processed = 0;
  while (processed < g->mod_count) {
    uint32_t batch_end = g->mod_count;
    for (uint32_t pi = processed; pi < batch_end; pi++) {
      if (resolver_check_pkg_type_module(&g->resolver, g->mods[pi].path)) g->mods[pi].has_esm = true;
    }
    run_parallel_range(processed, batch_end, c->conc, stage1_load_and_parse_worker, g);
    for (uint32_t mid = processed; mid < batch_end; mid++) stage1_retry_on_caller(g, mid);

    for (uint32_t mid = processed; mid < batch_end; mid++) {
      if (g->mods[mid].parse_failed) {
        const char *perr = g->mods[mid].parse_error ? g->mods[mid].parse_error : "Module parse error";
        const char *mpath = g->mods[mid].path ? g->mods[mid].path : "";
        size_t mplen = strlen(mpath);
        if (mplen > 0 && strncmp(perr, mpath, mplen) == 0 && (perr[mplen] == ':' || perr[mplen] == ' ')) {
          out->error_message = bnd_strdup(perr);
        } else if (mplen > 0) {
          size_t need = mplen + strlen(perr) + 4U;
          char *msg = (char *)malloc(need);
          if (msg) {
            snprintf(msg, need, "%s: %s", mpath, perr);
            out->error_message = msg;
          } else {
            out->error_message = bnd_strdup(perr);
          }
        } else {
          out->error_message = bnd_strdup(perr);
        }
        return false;
      }
      uint32_t rc = g->mods[mid].req_count;
      for (uint32_t r = 0; r < rc; r++) {
        /* Always re-index `g->mods[mid]` because `graph_intern_mod` may realloc `g.mods`! (Astra P0) */
        const char *from_path = g->mods[mid].path;
        const char *spec = g->mods[mid].reqs[r].specifier;
        bool is_ext = false;
        char *resolved = NULL;
        if (g->mods[mid].reqs[r].resolved_path) {
          resolved = g->mods[mid].reqs[r].resolved_path;
          g->mods[mid].reqs[r].resolved_path = NULL;
        } else {
          bool is_req = (g->mods[mid].reqs[r].kind == BND_REQ_REQUIRE);
          resolved = resolver_resolve(&g->resolver, from_path, spec, is_req, &is_ext);
        }
        if (g->resolver.oom) {
          /* An allocation failed on the way: whatever was found may not be what the specifier names. */
          free(resolved);
          char err[512];
          snprintf(err, sizeof(err), "Out of memory resolving '%s' from '%s'", spec, from_path);
          out->error_message = bnd_strdup(err);
          return false;
        }
        g->mods[mid].reqs[r].is_external = is_ext;
        if (resolved) {
          if (bnd_has_unsupported_ext(resolved)) {
            size_t need = strlen(spec) + strlen(resolved) + strlen(from_path) + 128U;
            char *err = (char *)malloc(need);
            if (err) {
              snprintf(err, need, "Unsupported asset import '%s' (%s) imported from '%s'; mark it as external or transform it before bundling",
                spec, resolved, from_path);
              out->error_message = err;
            } else {
              out->error_message = bnd_strdup("Unsupported asset import");
            }
            free(resolved);
            return false;
          }
          int32_t tmid = graph_intern_mod(g, resolved);
          free(resolved);
          if (tmid < 0) {
            out->error_message = bnd_strdup("Out of memory interning module");
            return false;
          }
          g->mods[mid].reqs[r].target_mod = tmid;
        } else if (is_ext) {
          /* Mark matching import/re-export statement as external so emit preserves it */
          uint32_t rstart = g->mods[mid].reqs[r].start;
          int32_t ext_stmt_idx = -1;
          for (uint32_t s = 0; s < g->mods[mid].stmt_count; s++) {
            if ((g->mods[mid].stmts[s].kind == BND_STMT_IMPORT || g->mods[mid].stmts[s].kind == BND_STMT_REEXPORT) &&
                g->mods[mid].stmts[s].start == rstart) {
              g->mods[mid].stmts[s].is_external_import = true;
              ext_stmt_idx = (int32_t)s;
              break;
            }
          }
          if (g->mods[mid].reqs[r].kind == BND_REQ_REEXPORT && !g->mods[mid].reqs[r].is_star_reexport && ext_stmt_idx >= 0) {
            bnd_mod_t *em = &g->mods[mid];
            for (uint32_t e = 0; e < em->export_count; e++) {
              if (em->exports[e].reexport_req != (int32_t)r || em->exports[e].decl_idx >= 0) continue;
              const char *en = em->exports[e].exported_name;
              const char *dname = (en && bnd_is_simple_ident(en) && !bnd_is_js_reserved(en)) ? en : "__ext_reexp";
              if (em->decl_count >= em->decl_cap) {
                uint32_t ncap = bnd_grow_cap(em->decl_cap, 8U);
                bnd_decl_t *na = (bnd_decl_t *)realloc(em->decls, (size_t)ncap * sizeof(bnd_decl_t));
                if (!na) {
                  out->error_message = bnd_strdup("Out of memory adding external re-export binding");
                  return false;
                }
                em->decls = na;
                em->decl_cap = ncap;
              }
              char *ddup = bnd_strdup(dname);
              if (!ddup) {
                out->error_message = bnd_strdup("Out of memory adding external re-export binding");
                return false;
              }
              uint32_t di = em->decl_count++;
              memset(&em->decls[di], 0, sizeof(bnd_decl_t));
              em->decls[di].name = ddup;
              em->decls[di].name_hash = bnd_fnv1a_cstr(ddup);
              em->decls[di].kind = BND_DECL_CONST;
              em->decls[di].stmt_idx = (uint32_t)ext_stmt_idx;
              em->decls[di].name_start = UINT32_MAX;
              em->decls[di].is_exported = true;
              if (!em->reqs[r].ns_alias) em->decls[di].ext_reexport_idx_plus1 = e + 1U;
              em->exports[e].decl_idx = (int32_t)di;
            }
          }
        } else {
          /* Unresolved non-external internal dependency -> link error (Astra P1) */
          char err[512];
          snprintf(err, sizeof(err), "%s '%s' from '%s'%s", g->resolver.oom ? "Out of memory resolving" : "Could not resolve",
                   spec, from_path, g->resolver.not_exported ? ": the package.json does not make this path available" : "");
          out->error_message = bnd_strdup(err);
          return false;
        }
      }
    }
    processed = batch_end;
  }
  return true;
}

/* Settles which modules are CommonJS and declares the names that ES modules re-export from CommonJS modules and from
 * modules outside the bundle. */
static bool tmt_bundle_bind_cjs_reexports(TmtBundleCtx *c) {
  const tmt_bnd_options_t *opts = c->opts;
  tmt_bnd_result_t *out = c->out;
  bnd_graph_t *g = &c->g;
  /* A file with neither module syntax nor CommonJS names (a plain script) runs in Node as a CommonJS module:
   * sloppy, with its own scope and `this`. Beside ES module code, which a cjs or iife bundle runs in a strict
   * function, bundle it as CommonJS so that it keeps that mode. (An esm bundle is strict as a whole.) */
  if (opts->format == TMT_BND_FMT_CJS || opts->format == TMT_BND_FMT_IIFE) {
    bool has_esm_code = false;
    for (uint32_t mid = 0; mid < g->mod_count && !has_esm_code; mid++) {
      has_esm_code = !g->mods[mid].is_cjs && !g->mods[mid].is_json && bnd_mod_is_known_esm(&g->mods[mid]);
    }
    for (uint32_t mid = 0; has_esm_code && mid < g->mod_count; mid++) {
      bnd_mod_t *pm = &g->mods[mid];
      if (!pm->is_cjs && !pm->is_json && !bnd_mod_is_known_esm(pm)) pm->is_cjs = true;
    }
  }

  /* Materialize synthetic declarations for named re-exports from internal CommonJS modules
   * (e.g. `export { default as val } from './x.cjs'`) so split/non-split entries expose them. */
  for (uint32_t mid = 0; mid < g->mod_count; mid++) {
    bnd_mod_t *em = &g->mods[mid];
    if (em->is_cjs) continue;
    for (uint32_t r = 0; r < em->req_count; r++) {
      bnd_req_t *rq = &em->reqs[r];
      if (rq->kind != BND_REQ_REEXPORT || rq->is_star_reexport || rq->ns_alias || rq->target_mod < 0) continue;
      if (!g->mods[rq->target_mod].is_cjs) continue;
      int32_t stmt_idx = bnd_find_reexport_stmt(em->stmts, em->stmt_count, rq->start);
      if (stmt_idx < 0) continue;
      for (uint32_t e = 0; e < em->export_count; e++) {
        if (em->exports[e].reexport_req != (int32_t)r || em->exports[e].decl_idx >= 0) continue;
        const char *en = em->exports[e].exported_name;
        const char *dname = (en && bnd_is_simple_ident(en) && !bnd_is_js_reserved(en)) ? en : "__cjs_reexp";
        if (em->decl_count >= em->decl_cap) {
          uint32_t ncap = bnd_grow_cap(em->decl_cap, 8U);
          bnd_decl_t *na = (bnd_decl_t *)realloc(em->decls, (size_t)ncap * sizeof(bnd_decl_t));
          if (!na) {
            out->error_message = bnd_strdup("Out of memory adding CJS re-export binding");
            return false;
          }
          em->decls = na;
          em->decl_cap = ncap;
        }
        char *ddup = bnd_strdup(dname);
        if (!ddup) {
          out->error_message = bnd_strdup("Out of memory adding CJS re-export binding");
          return false;
        }
        uint32_t di = em->decl_count++;
        memset(&em->decls[di], 0, sizeof(bnd_decl_t));
        em->decls[di].name = ddup;
        em->decls[di].name_hash = bnd_fnv1a_cstr(ddup);
        em->decls[di].kind = BND_DECL_CONST;
        em->decls[di].stmt_idx = (uint32_t)stmt_idx;
        em->decls[di].name_start = UINT32_MAX;
        em->decls[di].is_exported = true;
        em->decls[di].cjs_reexport_idx_plus1 = e + 1U;
        em->exports[e].decl_idx = (int32_t)di;
      }
    }
    /* Also materialize `import { n } from './x.cjs'; export { n as result };`
     * and (in CJS output) `import { x } from 'pkg'; export { x as y };` */
    for (uint32_t e = 0; e < em->export_count; e++) {
      if (em->exports[e].decl_idx >= 0 || em->exports[e].reexport_req >= 0 || !em->exports[e].local_name) continue;
      for (uint32_t ii = 0; ii < em->import_count; ii++) {
        const bnd_import_binding_t *ib = &em->imports[ii];
        if (!ib->local_name || strcmp(ib->local_name, em->exports[e].local_name) != 0) continue;
        if (ib->req_idx >= em->req_count) continue;
        const bnd_req_t *rq = &em->reqs[ib->req_idx];
        bool is_int_cjs = (!ib->is_namespace && rq->target_mod >= 0 && g->mods[rq->target_mod].is_cjs);
        bool is_ext_cjs = (opts->format == TMT_BND_FMT_CJS && rq->is_external);
        bool is_ext_esm = (opts->format == TMT_BND_FMT_ESM && rq->is_external);
        if (!is_int_cjs && !is_ext_cjs && !is_ext_esm) continue;
        int32_t stmt_idx = -1;
        for (uint32_t s = 0; s < em->stmt_count; s++) {
          if (em->stmts[s].kind == BND_STMT_IMPORT && em->stmts[s].start == rq->start) { stmt_idx = (int32_t)s; break; }
        }
        if (stmt_idx < 0) break;
        if (is_ext_esm) {
          int32_t reuse_di = -1;
          for (uint32_t d = 0; d < em->decl_count; d++) {
            if (em->decls[d].esm_ext_imp_plus1 == ii + 1U) { reuse_di = (int32_t)d; break; }
          }
          if (reuse_di >= 0) {
            em->exports[e].decl_idx = reuse_di;
            break;
          }
          if (em->decl_count >= em->decl_cap) {
            uint32_t ncap = bnd_grow_cap(em->decl_cap, 8U);
            bnd_decl_t *na = (bnd_decl_t *)realloc(em->decls, (size_t)ncap * sizeof(bnd_decl_t));
            if (!na) {
              out->error_message = bnd_strdup("Out of memory adding local re-export binding");
              return false;
            }
            em->decls = na;
            em->decl_cap = ncap;
          }
          char *ddup = bnd_strdup(ib->local_name);
          if (!ddup) {
            out->error_message = bnd_strdup("Out of memory adding local re-export binding");
            return false;
          }
          uint32_t di = em->decl_count++;
          memset(&em->decls[di], 0, sizeof(bnd_decl_t));
          em->decls[di].name = ddup;
          em->decls[di].name_hash = bnd_fnv1a_cstr(ddup);
          em->decls[di].kind = BND_DECL_CONST;
          em->decls[di].stmt_idx = (uint32_t)stmt_idx;
          em->decls[di].name_start = UINT32_MAX;
          em->decls[di].is_exported = true;
          em->decls[di].esm_ext_imp_plus1 = ii + 1U;
          em->exports[e].decl_idx = (int32_t)di;
          break;
        }
        const char *en = em->exports[e].exported_name;
        const char *dname = (en && bnd_is_simple_ident(en) && !bnd_is_js_reserved(en)) ? en : (is_ext_cjs ? "__ext_reexp" : "__cjs_reexp");
        if (em->decl_count >= em->decl_cap) {
          uint32_t ncap = bnd_grow_cap(em->decl_cap, 8U);
          bnd_decl_t *na = (bnd_decl_t *)realloc(em->decls, (size_t)ncap * sizeof(bnd_decl_t));
          if (!na) {
            out->error_message = bnd_strdup("Out of memory adding local re-export binding");
            return false;
          }
          em->decls = na;
          em->decl_cap = ncap;
        }
        char *ddup = bnd_strdup(dname);
        char *idup = bnd_strdup(ib->is_namespace ? "*" : (ib->is_default ? "default" : (ib->imported_name ? ib->imported_name : "default")));
        if (!ddup || !idup) {
          free(ddup); free(idup);
          out->error_message = bnd_strdup("Out of memory adding local re-export binding");
          return false;
        }
        uint32_t di = em->decl_count++;
        memset(&em->decls[di], 0, sizeof(bnd_decl_t));
        em->decls[di].name = ddup;
        em->decls[di].name_hash = bnd_fnv1a_cstr(ddup);
        em->decls[di].kind = BND_DECL_CONST;
        em->decls[di].stmt_idx = (uint32_t)stmt_idx;
        em->decls[di].name_start = UINT32_MAX;
        em->decls[di].is_exported = true;
        if (is_ext_cjs) em->decls[di].ext_reexport_idx_plus1 = e + 1U;
        else em->decls[di].cjs_reexport_idx_plus1 = e + 1U;
        em->exports[e].decl_idx = (int32_t)di;
        em->exports[e].reexport_req = (int32_t)ib->req_idx;
        em->exports[e].reexport_imported = idup;
        em->exports[e].is_ns_reexport = ib->is_namespace;
        break;
      }
    }
  }

  /* Resolve each module's sideEffects from its nearest package.json, stopping at the package boundary (Sol R4 #5) */
  for (uint32_t mid = 0; mid < g->mod_count; mid++) {
    g->mods[mid].side_effects = resolver_check_side_effects(&g->resolver, g->mods[mid].path);
    bnd_mod_t *m = &g->mods[mid];
    for (uint32_t r = 0; r < m->req_count; r++) {
      bnd_req_t *rq = &m->reqs[r];
      if (rq->kind != BND_REQ_DYNAMIC_IMPORT || rq->target_mod < 0) continue;
      if (c->splitting) {
        /* A split JSON target is JavaScript. Replace static JSON attributes along
         * with the specifier, preserving the closing parenthesis in both emitters. */
        if (!g->mods[rq->target_mod].is_json) continue;
        uint32_t end = rq->end - 1U;
        uint32_t pos = bnd_skip_ws_and_comments(m->js, end, rq->spec_end);
        if (pos == end) continue;
        static const char *const tokens[] = { ",", "{", "with", ":", "{", "type", ":", "json", "}", "}" };
        bool valid = true;
        for (unsigned i = 0; i < sizeof(tokens) / sizeof(tokens[0]); i++) {
          if (i == 1 && pos == end) break; /* trailing comma only */
          if (i >= 8 && pos < end && m->js[pos] == ',') pos = bnd_skip_ws_and_comments(m->js, end, pos + 1U);
          uint8_t quote = 0;
          if ((i == 2 || i == 5 || i == 7) && pos < end && (m->js[pos] == '"' || m->js[pos] == '\'')) quote = m->js[pos++];
          const char *word = tokens[i];
          if (i == 2 && pos < end && m->js[pos] == 'a') word = "assert";
          size_t len = strlen(word);
          if ((i == 7 && !quote) || len > end - pos || memcmp(m->js + pos, word, len)) { valid = false; break; }
          pos += (uint32_t)len;
          if (quote && (pos == end || m->js[pos++] != quote)) { valid = false; break; }
          pos = bnd_skip_ws_and_comments(m->js, end, pos);
        }
        if (pos < end && m->js[pos] == ',') pos = bnd_skip_ws_and_comments(m->js, end, pos + 1U);
        if (!valid || pos != end) {
          out->error_message = bnd_strdup("Split JSON import options must be static with or assert attributes of type 'json'");
          return false;
        }
        rq->spec_end = end;
        continue;
      }
      /* Local lazy loaders can elide empty options, but cannot honor arbitrary attributes. */
      uint32_t pos = bnd_skip_ws_and_comments(m->js, rq->end, rq->spec_end);
      if (pos < rq->end && m->js[pos] == ',') {
        pos = bnd_skip_ws_and_comments(m->js, rq->end, pos + 1U);
        if (pos < rq->end && m->js[pos] == '{') {
          uint32_t close = bnd_skip_ws_and_comments(m->js, rq->end, pos + 1U);
          if (close < rq->end && m->js[close] == '}') {
            pos = bnd_skip_ws_and_comments(m->js, rq->end, close + 1U);
            if (pos < rq->end && m->js[pos] == ',') pos = bnd_skip_ws_and_comments(m->js, rq->end, pos + 1U);
          }
        }
        if (pos >= rq->end || m->js[pos] != ')') {
          out->error_message = bnd_strdup("Dynamic import options require code splitting for bundled modules");
          return false;
        }
      }
    }
  }
  if (!bnd_precompute_internal_cjs_star(g)) {
    out->error_message = bnd_strdup("Out of memory scanning internal CJS star re-exports");
    return false;
  }
  return true;
}

/* Stage 2: Link imports to origin declarations & detect ambiguous `export *` (Astra Must Fix #4)
 * This step declares the names that are imported or re-exported only through an `export *` of a module outside the
 * bundle or of a CommonJS module, so that tmt_bundle_link_and_order finds them. */
static bool tmt_bundle_bind_star_reexports(TmtBundleCtx *c) {
  const tmt_bnd_options_t *opts = c->opts;
  tmt_bnd_result_t *out = c->out;
  bnd_graph_t *g = &c->g;
  ext_exp_cache_t *ext_cache = &c->ext_cache;
  uint8_t *vis = c->vis = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
  if (!vis) {
    out->error_message = bnd_strdup("Out of memory in Stage 2 export resolution");
    return false;
  }
  /* Materialize named bindings imported/re-exported through internal `export * from '<external>'` chains */
  ext_cache->is_cjs_output = (opts->format == TMT_BND_FMT_CJS);
  g->ext_cache = ext_cache;
  if (g->mod_count > 0U) {
    uint8_t *sv = (uint8_t *)calloc(g->mod_count, 1U);
    uint32_t *sq = (uint32_t *)malloc((size_t)g->mod_count * sizeof(uint32_t));
    bnd_u64_set_t *exp_sets = (bnd_u64_set_t *)calloc(g->mod_count, sizeof(bnd_u64_set_t));
    uint8_t *exp_sets_ready = (uint8_t *)calloc(g->mod_count, 1U);
    if (!sv || !sq || !exp_sets || !exp_sets_ready) {
      ext_cache->oom = true;
    } else {
      for (uint32_t mid = 0; mid < g->mod_count && !ext_cache->oom; mid++) {
        bnd_mod_t *m = &g->mods[mid];
        for (uint32_t pass = 0; pass < 2U && !ext_cache->oom; pass++) {
          uint32_t cnt = (pass == 0U) ? m->import_count : m->export_count;
          for (uint32_t idx = 0; idx < cnt && !ext_cache->oom; idx++) {
            int32_t target_mod = -1;
            const char *need_name = NULL;
            if (pass == 0U) {
              bnd_import_binding_t *ib = &m->imports[idx];
              if (ib->is_namespace) continue;
              target_mod = m->reqs[ib->req_idx].target_mod;
              need_name = ib->imported_name;
            } else {
              bnd_export_t *ex = &m->exports[idx];
              if (ex->decl_idx >= 0 || ex->reexport_req < 0) continue;
              if (ex->is_ns_reexport || m->reqs[ex->reexport_req].ns_alias != NULL) continue;
              target_mod = m->reqs[ex->reexport_req].target_mod;
              need_name = ex->reexport_imported;
            }
            if (target_mod < 0 || !need_name || strcmp(need_name, "default") == 0) continue;
            if (g->mods[target_mod].is_cjs) continue;
            export_target_t t = resolve_export_rec_ex(g, (uint32_t)target_mod, need_name, vis, 0, true);
            if (t.oom) { ext_cache->oom = true; break; }
            if (t.ambiguous) continue;
            if (t.found) {
              /* If `t` came from an internal ESM `export *` (not an explicit non-synth export on `target_mod`),
               * or hit an existing `from_ns_prop` / `ext_needs_ns_check`, and `target_mod` also has an external
               * or internal CJS `export *`, require a runtime conflict check against `target_mod`'s merged namespace. */
              bool target_ns_check = false;
              bool shown_by_only_star = false;
              const bnd_mod_t *tm_mod = &g->mods[target_mod];
              if (tm_mod->has_int_cjs_star || tm_mod->has_ext_star) {
                bool explicit_on_target = (t.mod_id == target_mod && t.decl_idx >= 0 &&
                                           tm_mod->decls[t.decl_idx].name_start != UINT32_MAX);
                if (!explicit_on_target) {
                  if (!exp_sets_ready[target_mod]) {
                    exp_sets_ready[target_mod] = 1U;
                    for (uint32_t ee = 0; ee < tm_mod->export_count; ee++) {
                      if (!tm_mod->exports[ee].is_star_synth && tm_mod->exports[ee].exported_name) {
                        if (!bnd_u64_set_add(&exp_sets[target_mod], bnd_fnv1a_cstr(tm_mod->exports[ee].exported_name))) {
                          ext_cache->oom = true;
                          break;
                        }
                      }
                    }
                  }
                  if (!ext_cache->oom && bnd_u64_set_has(&exp_sets[target_mod], bnd_fnv1a_cstr(need_name))) {
                    explicit_on_target = true;
                  }
                }
                if (!explicit_on_target && bnd_only_star_is_cjs_showing(g, tm_mod, need_name)) {
                  explicit_on_target = true;
                  shown_by_only_star = true;
                }
                if (!explicit_on_target) target_ns_check = true;
              }
              if (!target_ns_check && !shown_by_only_star && t.mod_id >= 0 && t.decl_idx >= 0) {
                const bnd_decl_t *td = &g->mods[t.mod_id].decls[t.decl_idx];
                if (td->from_ns_prop || td->ext_needs_ns_check) target_ns_check = true;
              }
              if (target_ns_check) {
                if (pass == 0U) m->imports[idx].needs_ns_check = true;
                else m->exports[idx].needs_ns_check = true;
              }
              continue;
            }
            /* BFS over `export *` edges from `target_mod` to see if there is a unique external star target */
            memset(sv, 0, g->mod_count);
            uint32_t qh = 0U, qt = 0U;
            sv[target_mod] = 1U;
            sq[qt++] = (uint32_t)target_mod;
            int32_t found_m = -1, found_r = -1;
            const char *found_spec = NULL;
            bool multi_ext = false;
            bool multi_same_mod = true; /* every external `export *` candidate sits in module `found_m` */
            uint32_t ext_star_cap = 32U, ext_star_cnt = 0U;
            uint32_t *ext_star_mods = (uint32_t *)malloc((size_t)ext_star_cap * sizeof(uint32_t));
            uint32_t *ext_star_reqs = (uint32_t *)malloc((size_t)ext_star_cap * sizeof(uint32_t));
            bool ext_star_overflow = (!ext_star_mods || !ext_star_reqs);
            if (ext_star_overflow) {
              ext_cache->oom = true;
              free(ext_star_mods); free(ext_star_reqs);
              break;
            }
            int32_t cjs_star_m = -1, cjs_star_r = -1;
            bool cjs_star_multi = false;
            while (qh < qt) {
              uint32_t u = sq[qh++];
              const bnd_mod_t *um = &g->mods[u];
              for (uint32_t r = 0; r < um->req_count; r++) {
                const bnd_req_t *urq = &um->reqs[r];
                if (!urq->is_star_reexport || urq->ns_alias) continue;
                if (urq->is_external && urq->specifier) {
                  if (!ext_star_overflow) {
                    if (ext_star_cnt >= ext_star_cap) {
                      uint32_t nc = ext_star_cap * 2U;
                      uint32_t *nm = (uint32_t *)realloc(ext_star_mods, (size_t)nc * sizeof(uint32_t));
                      uint32_t *nr = nm ? (uint32_t *)realloc(ext_star_reqs, (size_t)nc * sizeof(uint32_t)) : NULL;
                      if (!nm || !nr) { if (nm) ext_star_mods = nm; ext_star_overflow = true; }
                      else { ext_star_mods = nm; ext_star_reqs = nr; ext_star_cap = nc; }
                    }
                    if (!ext_star_overflow) {
                      ext_star_mods[ext_star_cnt] = u;
                      ext_star_reqs[ext_star_cnt] = r;
                      ext_star_cnt++;
                    }
                  }
                  if (ext_star_overflow) { ext_cache->oom = true; break; }
                  if (!found_spec) { found_spec = urq->specifier; found_m = (int32_t)u; found_r = (int32_t)r; }
                  else if (strcmp(found_spec, urq->specifier) != 0) {
                    multi_ext = true;
                    if ((int32_t)u != found_m) multi_same_mod = false;
                  }
                } else if (urq->target_mod >= 0 && g->mods[urq->target_mod].is_cjs) {
                  if (cjs_star_m < 0) { cjs_star_m = (int32_t)u; cjs_star_r = (int32_t)r; }
                  else if (g->mods[cjs_star_m].reqs[cjs_star_r].target_mod != urq->target_mod) cjs_star_multi = true;
                } else if (urq->target_mod >= 0 && !sv[urq->target_mod]) {
                  sv[urq->target_mod] = 1U;
                  sq[qt++] = (uint32_t)urq->target_mod;
                }
              }
              if (ext_cache->oom) break;
            }
            if (ext_cache->oom) {
              free(ext_star_mods); free(ext_star_reqs);
              break;
            }
            bool use_ns_prop = (cjs_star_m >= 0 && (cjs_star_multi || found_m >= 0));
            bool mark_ext_ns_check = false;
            /* Single internal CommonJS `export * from './x.cjs'` -> materialize named CJS re-export on `cjs_star_m` */
            if (!use_ns_prop && found_m < 0 && cjs_star_m >= 0 && !cjs_star_multi) {
              free(ext_star_mods); free(ext_star_reqs);
              /* A name that the module's source shows is a name of the star even when the object lacks it at run
               * time: it reads as `undefined`, as in Node. Only other names are checked. */
              bool shown_in_source = bnd_only_star_is_cjs_showing(g, &g->mods[cjs_star_m], need_name);
              if (!shown_in_source) {
                if (pass == 0U) m->imports[idx].needs_ns_check = true;
                else m->exports[idx].needs_ns_check = true;
              }
              bnd_mod_t *cem = &g->mods[cjs_star_m];
              if (!exp_sets_ready[cjs_star_m]) {
                exp_sets_ready[cjs_star_m] = 1U;
                for (uint32_t ee = 0; ee < cem->export_count; ee++) {
                  if (cem->exports[ee].exported_name &&
                      !bnd_u64_set_add(&exp_sets[cjs_star_m], bnd_fnv1a_cstr(cem->exports[ee].exported_name))) {
                    ext_cache->oom = true;
                    break;
                  }
                }
              }
              if (ext_cache->oom) break;
              if (bnd_u64_set_has(&exp_sets[cjs_star_m], bnd_fnv1a_cstr(need_name))) continue;
              int32_t cjs_stmt_idx = bnd_find_reexport_stmt(cem->stmts, cem->stmt_count, cem->reqs[cjs_star_r].start);
              if (cjs_stmt_idx >= 0) {
                if (!bnd_u64_set_add(&exp_sets[cjs_star_m], bnd_fnv1a_cstr(need_name))) { ext_cache->oom = true; break; }
                const char *dname = (bnd_is_simple_ident(need_name) && !bnd_is_js_reserved(need_name)) ? need_name : "__cjs_reexp";
                if (cem->decl_count >= cem->decl_cap) {
                  uint32_t ncap = cem->decl_cap ? cem->decl_cap * 2U : 8U;
                  bnd_decl_t *na = (bnd_decl_t *)realloc(cem->decls, (size_t)ncap * sizeof(bnd_decl_t));
                  if (!na) { ext_cache->oom = true; break; }
                  cem->decls = na; cem->decl_cap = ncap;
                }
                if (cem->export_count >= cem->export_cap) {
                  uint32_t ncap = cem->export_cap ? cem->export_cap * 2U : 8U;
                  bnd_export_t *na = (bnd_export_t *)realloc(cem->exports, (size_t)ncap * sizeof(bnd_export_t));
                  if (!na) { ext_cache->oom = true; break; }
                  cem->exports = na; cem->export_cap = ncap;
                }
                char *ddup = bnd_strdup(dname);
                char *edup = bnd_strdup(need_name);
                char *idup = bnd_strdup(need_name);
                if (!ddup || !edup || !idup) {
                  free(ddup); free(edup); free(idup);
                  ext_cache->oom = true;
                  break;
                }
                uint32_t di = cem->decl_count++;
                uint32_t ei = cem->export_count++;
                memset(&cem->decls[di], 0, sizeof(bnd_decl_t));
                cem->decls[di].name = ddup;
                cem->decls[di].name_hash = bnd_fnv1a_cstr(ddup);
                cem->decls[di].kind = BND_DECL_CONST;
                cem->decls[di].stmt_idx = (uint32_t)cjs_stmt_idx;
                cem->decls[di].name_start = UINT32_MAX;
                cem->decls[di].is_exported = true;
                cem->decls[di].is_star_synth = true;
                cem->decls[di].cjs_reexport_idx_plus1 = ei + 1U;
                memset(&cem->exports[ei], 0, sizeof(bnd_export_t));
                cem->exports[ei].exported_name = edup;
                cem->exports[ei].reexport_imported = idup;
                cem->exports[ei].reexport_req = cjs_star_r;
                cem->exports[ei].decl_idx = (int32_t)di;
                cem->exports[ei].is_star_synth = true;
              }
              continue;
            }
            if (found_m >= 0 && (multi_ext || (cjs_star_m >= 0 && opts->format == TMT_BND_FMT_ESM))) {
              /* Inspect all external `export *` candidates (even across separate barrel modules!) using
               * multi-branch conditional-exports analysis to distinguish same-origin diamonds and unique
               * environment-invariant providers from conflicts. */
              bool any_unknown = false, any_ambig = false, any_found = false;
              int32_t hit_mod = -1, hit_u = -1, hit_req = -1;
              const char *hit_name = NULL;
              bool hit_pkg_only = false;
              for (uint32_t xi = 0; xi < ext_star_cnt; xi++) {
                const bnd_mod_t *xm = &g->mods[ext_star_mods[xi]];
                const bnd_req_t *xrq = &xm->reqs[ext_star_reqs[xi]];
                int32_t om = -1;
                const char *on = NULL;
                bool pkg_only = false;
                ext_exp_status_t st = ext_exp_resolve_origin_branches(ext_cache, &g->resolver, xm->path, xrq->specifier,
                                                                      ext_cache->is_cjs_output, need_name, &om, &on, &pkg_only);
                if (st == EXT_EXP_AMBIGUOUS) { any_ambig = true; break; }
                if (st == EXT_EXP_UNKNOWN) { any_unknown = true; continue; }
                if (st == EXT_EXP_FOUND) {
                  if (!any_found) {
                    any_found = true; hit_mod = om; hit_name = on; hit_pkg_only = pkg_only;
                    hit_u = (int32_t)ext_star_mods[xi]; hit_req = (int32_t)ext_star_reqs[xi];
                  } else if (hit_pkg_only || pkg_only || hit_mod != om || !hit_name || !on || strcmp(hit_name, on) != 0) {
                    any_ambig = true; break;
                  }
                }
              }
              if (!any_ambig && any_found && hit_u >= 0 && hit_req >= 0) {
                if (cjs_star_m >= 0 || any_unknown) {
                  /* Unique statically-verified ESM origin alongside internal CJS or unknown (e.g. `node:path` / legacy `module`!=`main`):
                   * in ESM output, bind live ESM import directly AND validate against merged namespace at load time;
                   * otherwise read & validate through `target_mod`'s merged namespace (`same_keys`-aware). */
                  if (opts->format == TMT_BND_FMT_ESM && !hit_pkg_only && ext_origin_is_known_esm(ext_cache, hit_mod)) {
                    use_ns_prop = false;
                    multi_ext = false;
                    found_m = hit_u;
                    found_r = hit_req;
                    mark_ext_ns_check = true;
                  } else {
                    use_ns_prop = true;
                  }
                } else {
                  multi_ext = false;
                  found_m = hit_u;
                  found_r = hit_req;
                }
              }
            }
            free(ext_star_mods);
            free(ext_star_reqs);
            if (ext_cache->oom) break;
            if (found_m >= 0 && multi_ext && !multi_same_mod) {
              /* Multi-barrel external `export *` with unknown/conflicting providers: resolve at runtime via `target_mod`'s merged namespace */
              use_ns_prop = true;
            }
            /* Multiple internal CJS `export *`, mixed external + internal CJS `export *`, or multi-barrel external `export *`:
             * materialize live binding on `target_mod` validated & read at runtime from its merged namespace `__get_ns_m<target>()`. */
            if (use_ns_prop) {
              if (pass == 0U) m->imports[idx].needs_ns_check = true;
              else m->exports[idx].needs_ns_check = true;
              bnd_mod_t *bem = &g->mods[target_mod];
              int32_t first_reexp_stmt = -1;
              for (uint32_t s = 0; s < bem->stmt_count; s++) {
                if (bem->stmts[s].kind == BND_STMT_REEXPORT) { first_reexp_stmt = (int32_t)s; break; }
              }
              if (first_reexp_stmt >= 0) {
                const char *dname = (bnd_is_simple_ident(need_name) && !bnd_is_js_reserved(need_name)) ? need_name : "__ns_prop";
                if (bem->decl_count >= bem->decl_cap) {
                  uint32_t ncap = bem->decl_cap ? bem->decl_cap * 2U : 8U;
                  bnd_decl_t *na = (bnd_decl_t *)realloc(bem->decls, (size_t)ncap * sizeof(bnd_decl_t));
                  if (!na) { ext_cache->oom = true; break; }
                  bem->decls = na; bem->decl_cap = ncap;
                }
                if (bem->export_count >= bem->export_cap) {
                  uint32_t ncap = bem->export_cap ? bem->export_cap * 2U : 8U;
                  bnd_export_t *na = (bnd_export_t *)realloc(bem->exports, (size_t)ncap * sizeof(bnd_export_t));
                  if (!na) { ext_cache->oom = true; break; }
                  bem->exports = na; bem->export_cap = ncap;
                }
                char *ddup = bnd_strdup(dname);
                char *edup = bnd_strdup(need_name);
                if (!ddup || !edup) {
                  free(ddup); free(edup);
                  ext_cache->oom = true;
                  break;
                }
                uint32_t di = bem->decl_count++;
                uint32_t ei = bem->export_count++;
                memset(&bem->decls[di], 0, sizeof(bnd_decl_t));
                bem->decls[di].name = ddup;
                bem->decls[di].name_hash = bnd_fnv1a_cstr(ddup);
                bem->decls[di].kind = BND_DECL_CONST;
                bem->decls[di].stmt_idx = (uint32_t)first_reexp_stmt;
                bem->decls[di].name_start = UINT32_MAX;
                bem->decls[di].is_exported = true;
                bem->decls[di].is_star_synth = true;
                bem->decls[di].from_ns_prop = true;
                memset(&bem->exports[ei], 0, sizeof(bnd_export_t));
                bem->exports[ei].exported_name = edup;
                bem->exports[ei].reexport_req = -1;
                bem->exports[ei].decl_idx = (int32_t)di;
                bem->exports[ei].is_star_synth = true;
              }
              continue;
            }
            if (found_m >= 0) {
              bnd_mod_t *em = &g->mods[found_m];
              int32_t ext_stmt_idx = bnd_find_reexport_stmt(em->stmts, em->stmt_count, em->reqs[found_r].start);
              if (ext_stmt_idx >= 0) {
                const char *dname = (bnd_is_simple_ident(need_name) && !bnd_is_js_reserved(need_name)) ? need_name : "__ext_reexp";
                if (em->decl_count >= em->decl_cap) {
                  uint32_t ncap = bnd_grow_cap(em->decl_cap, 8U);
                  bnd_decl_t *na = (bnd_decl_t *)realloc(em->decls, (size_t)ncap * sizeof(bnd_decl_t));
                  if (!na) { ext_cache->oom = true; break; }
                  em->decls = na; em->decl_cap = ncap;
                }
                if (em->export_count >= em->export_cap) {
                  uint32_t ncap = bnd_grow_cap(em->export_cap, 8U);
                  bnd_export_t *na = (bnd_export_t *)realloc(em->exports, (size_t)ncap * sizeof(bnd_export_t));
                  if (!na) { ext_cache->oom = true; break; }
                  em->exports = na; em->export_cap = ncap;
                }
                char *ddup = bnd_strdup(dname);
                char *edup = bnd_strdup(need_name);
                char *idup = bnd_strdup(need_name);
                if (!ddup || !edup || !idup) {
                  free(ddup); free(edup); free(idup);
                  ext_cache->oom = true;
                  break;
                }
                uint32_t di = em->decl_count++;
                memset(&em->decls[di], 0, sizeof(bnd_decl_t));
                em->decls[di].name = ddup;
                em->decls[di].name_hash = bnd_fnv1a_cstr(ddup);
                em->decls[di].kind = BND_DECL_CONST;
                em->decls[di].stmt_idx = (uint32_t)ext_stmt_idx;
                em->decls[di].name_start = UINT32_MAX;
                em->decls[di].is_exported = true;
                em->decls[di].is_star_synth = true;
                uint32_t ei = em->export_count++;
                memset(&em->exports[ei], 0, sizeof(bnd_export_t));
                em->exports[ei].exported_name = edup;
                em->exports[ei].decl_idx = (int32_t)di;
                em->exports[ei].is_star_synth = true;
                if (multi_ext) {
                  /* Which external module provides the name is only known at runtime: bind every external
                   * `export *` namespace of this module and pick the provider when the module evaluates. */
                  em->decls[di].ext_multi_star = true;
                  em->exports[ei].reexport_req = -1;
                  free(idup);
                  for (uint32_t xr = 0; xr < em->req_count; xr++) {
                    if (em->reqs[xr].is_star_reexport && em->reqs[xr].is_external && em->reqs[xr].specifier) {
                      em->reqs[xr].ext_star_ns = true;
                    }
                  }
                } else {
                  em->decls[di].ext_reexport_idx_plus1 = ei + 1U;
                  if (mark_ext_ns_check) {
                    em->decls[di].ext_needs_ns_check = true;
                    em->decls[di].ns_check_mod_plus1 = (uint32_t)target_mod + 1U;
                    if (pass == 0U) m->imports[idx].needs_ns_check = true;
                    else m->exports[idx].needs_ns_check = true;
                  }
                  em->exports[ei].reexport_req = found_r;
                  em->exports[ei].reexport_imported = idup;
                }
              }
            }
          }
        }
      }
    }
    if (exp_sets) {
      for (uint32_t k = 0; k < g->mod_count; k++) bnd_u64_set_free(&exp_sets[k]);
      free(exp_sets);
    }
    free(exp_sets_ready);
    free(sq);
    free(sv);
  }
  if (ext_cache->oom) {
    out->error_message = bnd_strdup("Out of memory while resolving star re-exports");
    return false;
  }
  return true;
}

/* Links every import to the declaration it names, removes what nothing uses (Stage 3), and fixes the order in which
 * the modules run (`c->exec_order`). */
static bool tmt_bundle_link_and_order(TmtBundleCtx *c) {
  const tmt_bnd_options_t *opts = c->opts;
  tmt_bnd_result_t *out = c->out;
  bnd_graph_t *g = &c->g;
  const uint32_t *entry_mods = c->entry_mods;
  uint8_t *vis = c->vis;
  /* Stage 2 memo table: caches (target_mod, imported_name) -> export_target_t across all imports! */
  typedef struct {
    uint64_t key_hash;
    int32_t target_mod;
    const char *name;
    export_target_t val;
    bool used;
  } s2_cache_slot_t;
  uint32_t s2_cap = 256U, s2_cnt = 0;
  s2_cache_slot_t *s2_cache = (s2_cache_slot_t *)calloc(s2_cap, sizeof(s2_cache_slot_t));
  for (uint32_t mid = 0; mid < g->mod_count; mid++) {
    bnd_mod_t *m = &g->mods[mid];
    bool m_is_ts = bnd_path_is_typescript(m->path);
    for (uint32_t ii = 0; ii < m->import_count; ii++) {
      bnd_import_binding_t *ib = &m->imports[ii];
      bnd_req_t *rq = &m->reqs[ib->req_idx];
      if (rq->target_mod < 0) continue;
      if (ib->is_namespace) {
        ib->origin_mod = rq->target_mod;
        continue;
      }
      if (g->mods[rq->target_mod].is_cjs) {
        ib->origin_mod = rq->target_mod;
        continue;
      }
      export_target_t t;
      bool hit = false;
      uint64_t kh = bnd_fnv1a_cstr(ib->imported_name) ^ ((uint64_t)(uint32_t)rq->target_mod * 0x9E3779B97F4A7C15ULL);
      if (!kh) kh = 1ULL;
      if (s2_cache) {
        uint32_t mask = s2_cap - 1U;
        uint32_t idx = (uint32_t)kh & mask;
        while (s2_cache[idx].used) {
          if (s2_cache[idx].key_hash == kh && s2_cache[idx].target_mod == rq->target_mod &&
              strcmp(s2_cache[idx].name, ib->imported_name) == 0) {
            t = s2_cache[idx].val;
            hit = true;
            break;
          }
          idx = (idx + 1U) & mask;
        }
      }
      if (!hit) {
        t = resolve_export_rec(g, (uint32_t)rq->target_mod, ib->imported_name, vis, 0);
        if (t.oom) {
          out->error_message = bnd_strdup("Out of memory during export resolution");
          free(s2_cache);
          return false;
        }
        if (s2_cache) {
          if (s2_cnt * 2U >= s2_cap) {
            uint32_t ncap = s2_cap * 2U;
            s2_cache_slot_t *nc = (s2_cache_slot_t *)calloc(ncap, sizeof(s2_cache_slot_t));
            if (nc) {
              uint32_t nmask = ncap - 1U;
              for (uint32_t k = 0; k < s2_cap; k++) {
                if (!s2_cache[k].used) continue;
                uint32_t ni = (uint32_t)s2_cache[k].key_hash & nmask;
                while (nc[ni].used) ni = (ni + 1U) & nmask;
                nc[ni] = s2_cache[k];
              }
              free(s2_cache);
              s2_cache = nc;
              s2_cap = ncap;
            } else {
              /* Disable memoization on OOM rather than probing a full table forever */
              free(s2_cache);
              s2_cache = NULL;
              s2_cap = 0;
              s2_cnt = 0;
            }
          }
          if (s2_cache) {
            uint32_t mask = s2_cap - 1U;
            uint32_t idx = (uint32_t)kh & mask;
            while (s2_cache[idx].used) idx = (idx + 1U) & mask;
            s2_cache[idx] = (s2_cache_slot_t){ kh, rq->target_mod, ib->imported_name, t, true };
            s2_cnt++;
          }
        }
      }
      if (t.ambiguous) {
        char err[512];
        snprintf(err, sizeof(err), "Ambiguous export '%s' imported by '%s' from '%s'",
                 ib->imported_name, m->path, rq->specifier);
        out->error_message = bnd_strdup(err);
        free(s2_cache);
        return false;
      }
      if (t.found) {
        ib->origin_mod = t.mod_id;
        ib->origin_decl_sym = t.decl_idx;
        if (t.is_namespace) ib->is_namespace = true;
      } else if ((!m_is_ts || g->mods[rq->target_mod].is_json /* has no types */ || bnd_import_is_read_as_value(m, ii)) &&
                 !bnd_check_export_exists(g, m, (uint32_t)rq->target_mod, ib->imported_name, out)) {
        free(s2_cache);
        return false;
      }
    }
    /* `export { name } from` must link like an import, whether or not anything reads the name. */
    for (uint32_t ei = 0; ei < m->export_count && !m->is_cjs; ei++) {
      const bnd_export_t *ex = &m->exports[ei];
      if (ex->decl_idx >= 0 || ex->reexport_req < 0 || (uint32_t)ex->reexport_req >= m->req_count) continue;
      if (ex->is_star_synth || ex->is_ns_reexport || !ex->reexport_imported || strcmp(ex->reexport_imported, "*") == 0) continue;
      const bnd_req_t *erq = &m->reqs[ex->reexport_req];
      if (erq->target_mod < 0 || erq->ns_alias || g->mods[erq->target_mod].is_cjs) continue;
      if (m_is_ts && !g->mods[erq->target_mod].is_json) continue; /* may name a type, which a JSON module has none of */
      export_target_t et = resolve_export_rec(g, (uint32_t)erq->target_mod, ex->reexport_imported, vis, 0);
      bool et_ok = !et.oom && (et.found || et.ambiguous);
      if (et.oom) out->error_message = bnd_strdup("Out of memory during export resolution");
      if (!et_ok && (et.oom || !bnd_check_export_exists(g, m, (uint32_t)erq->target_mod, ex->reexport_imported, out))) {
        free(s2_cache);
        return false;
      }
    }
  }
  free(s2_cache);
  free(vis);
  c->vis = NULL;

  /* Stage 3: O(V+E) Tree Shaking */
  if (!run_tree_shaking(g, entry_mods, opts->entry_count, (opts->flags & TMT_BND_OPT_TREESHAKE) != 0)) {
    out->error_message = bnd_strdup("Out of memory during tree shaking");
    return false;
  }
  /* An iife has no way to import: a static import of an external module that reaches the output fails the build. */
  for (uint32_t mid = 0; opts->format == TMT_BND_FMT_IIFE && mid < g->mod_count; mid++) {
    const bnd_mod_t *xm = &g->mods[mid];
    for (uint32_t r = 0; r < xm->req_count; r++) {
      const bnd_req_t *rq = &xm->reqs[r];
      if (!rq->is_external || (rq->kind != BND_REQ_IMPORT && rq->kind != BND_REQ_REEXPORT)) continue;
      const bnd_stmt_t *xs = NULL;
      for (uint32_t s = 0; s < xm->stmt_count && !xs; s++) {
        if (xm->stmts[s].is_external_import && xm->stmts[s].start == rq->start) xs = &xm->stmts[s];
      }
      if (!xs || !xs->is_live) continue;
      uint32_t at = 0, line = 0, col = 0;
      mod_js_off_to_orig_lc(xm, rq->start, &at, &line, &col);
      const size_t need = strlen(xm->path) + strlen(rq->specifier) + 160U;
      char *msg = (char *)malloc(need);
      if (msg) {
        snprintf(msg, need, "%s:%u:%u: Import of external module '%s' is not supported with output format 'iife'; bundle it or use format 'esm' or 'cjs'",
                 xm->path, line + 1U, col + 1U, rq->specifier);
      }
      out->error_message = msg ? msg : bnd_strdup("Imports of external modules are not supported with output format 'iife'");
      return false;
    }
  }
  if (opts->format != TMT_BND_FMT_ESM && !bnd_collect_format_suspects(g, opts, entry_mods, out)) {
    out->error_message = bnd_strdup("Out of memory checking output format support");
    return false;
  }

  /* Deterministic DFS post-order in original source request order (covering both entries and dynamic roots!) */
  uint32_t *exec_order = c->exec_order = (uint32_t *)malloc((size_t)(g->mod_count + 1U) * sizeof(uint32_t));
  uint32_t exec_len = 0;
  uint8_t *dfs_state = (uint8_t *)calloc(g->mod_count, 1U);
  typedef struct { uint32_t mod_id; uint32_t req_pos; } dfs_frame_t;
  dfs_frame_t *stk = (dfs_frame_t *)malloc((size_t)(g->mod_count + 16U) * sizeof(dfs_frame_t));
  uint32_t sp = 0;
  /* A CommonJS module first reached through `require` and imported statically later by an ES module runs at that
   * import's place: `late_slot_cjs[k]` is called right before module `late_slot_before[k]` (the next module that
   * follows the import in evaluation order, the importer at the latest). `late_slot_pend` holds those of the import
   * edges seen since the last module was placed. Each module gets one such call at most. */
  g->late_slot_buf = (uint32_t *)malloc((size_t)(g->mod_count + 1U) * 3U * sizeof(uint32_t));
  g->late_slot_has = (uint8_t *)calloc(g->mod_count + 1U, 1U);
  uint32_t *late_slot_before = g->late_slot_buf;
  uint32_t *late_slot_cjs = late_slot_before ? late_slot_before + g->mod_count + 1U : NULL;
  uint32_t *late_slot_pend = late_slot_before ? late_slot_cjs + g->mod_count + 1U : NULL;
  uint8_t *late_slot_has = g->late_slot_has;
  uint32_t late_slot_count = 0U, late_slot_pend_n = 0U;
  if (!exec_order || !dfs_state || !stk || !late_slot_before || !late_slot_has) {
    free(dfs_state); free(stk);
    out->error_message = bnd_strdup("Out of memory");
    return false;
  }

  for (uint32_t pass = 0; pass < 2U; pass++) {
    uint32_t limit = (pass == 0) ? opts->entry_count : g->mod_count;
    for (uint32_t i = 0; i < limit; i++) {
      uint32_t em = (pass == 0) ? entry_mods[i] : i;
      if (pass == 1U && !g->mods[em].any_live) continue;
      if (dfs_state[em]) continue;
      dfs_state[em] = 1U;
      stk[sp++] = (dfs_frame_t){ em, 0 };
      while (sp > 0) {
        dfs_frame_t *top = &stk[sp - 1U];
        bnd_mod_t *m = &g->mods[top->mod_id];
        bool pushed = false;
        while (top->req_pos < m->req_count) {
          bnd_req_t *rq = &m->reqs[top->req_pos++];
          if (rq->target_mod < 0) continue;
          if (rq->kind == BND_REQ_DYNAMIC_IMPORT) continue;
          uint32_t tm = (uint32_t)rq->target_mod;
          if (!dfs_state[tm]) {
            dfs_state[tm] = 1U;
            /* Node evaluates a CommonJS module that an ES module imports at its post-order place among the
             * importer's dependencies; one reached first through `require` runs inside its requirer instead. */
            g->mods[tm].eval_at_import_slot = pass == 0U && g->mods[tm].is_cjs && !m->is_cjs && m->any_live &&
              (rq->kind == BND_REQ_IMPORT || rq->kind == BND_REQ_REEXPORT);
            stk[sp++] = (dfs_frame_t){ tm, 0 };
            pushed = true;
            break;
          }
          if (pass == 0U && dfs_state[tm] == 2U && g->mods[tm].is_cjs && g->mods[tm].any_live && !g->mods[tm].eval_at_import_slot &&
              !late_slot_has[tm] && !m->is_cjs && m->any_live && (rq->kind == BND_REQ_IMPORT || rq->kind == BND_REQ_REEXPORT)) {
            late_slot_has[tm] = 1U;
            late_slot_pend[late_slot_pend_n++] = tm;
          }
        }
        if (!pushed) {
          dfs_state[top->mod_id] = 2U;
          for (uint32_t k = 0; k < late_slot_pend_n; k++) {
            late_slot_before[late_slot_count] = top->mod_id;
            late_slot_cjs[late_slot_count++] = late_slot_pend[k];
          }
          late_slot_pend_n = 0U;
          exec_order[exec_len++] = top->mod_id;
          sp--;
        }
      }
    }
  }
  free(stk);
  free(dfs_state);
  c->exec_len = exec_len;
  c->late_slot_count = late_slot_count;
  return true;
}

/* Stage 4: Code Splitting (or single-chunk fast path) */
static bool tmt_bundle_plan_chunks(TmtBundleCtx *c) {
  const tmt_bnd_options_t *opts = c->opts;
  tmt_bnd_result_t *out = c->out;
  bnd_graph_t *g = &c->g;
  const bool splitting = c->splitting;
  const uint32_t *entry_mods = c->entry_mods;
  const uint32_t *exec_order = c->exec_order;
  const uint32_t exec_len = c->exec_len;
  bnd_chunk_plan_t *cplans = NULL;
  uint32_t cplan_count = 0;
  /* One allocation: [0, mod_count) = module -> chunk, [mod_count, 2 * mod_count) = CommonJS module -> stub chunk,
   * [2 * mod_count, 3 * mod_count) = CommonJS module -> facade chunk (filled in by tmt_bundle_emit_modules) */
  int32_t *mod_to_chunk = c->mod_to_chunk = (int32_t *)malloc((size_t)(g->mod_count ? g->mod_count : 1U) * 3U * sizeof(int32_t));
  bool split_all_tla = false;
  if (!mod_to_chunk) {
    out->error_message = bnd_strdup("Out of memory");
    return false;
  }
  for (uint32_t i = 0; i < g->mod_count; i++) mod_to_chunk[i] = -1;

  if (!splitting && opts->entry_count == 1U) {
    cplans = (bnd_chunk_plan_t *)calloc(1U, sizeof(bnd_chunk_plan_t));
    if (!cplans) {
      out->error_message = bnd_strdup("Out of memory");
      return false;
    }
    cplan_count = 1U;
    cplans[0].mods = (uint32_t *)malloc((size_t)(exec_len + 1U) * sizeof(uint32_t));
    if (!cplans[0].mods) {
      free(cplans);
      out->error_message = bnd_strdup("Out of memory");
      return false;
    }
    for (uint32_t i = 0; i < exec_len; i++) {
      if (g->mods[exec_order[i]].any_live) {
        cplans[0].mods[cplans[0].mod_count++] = exec_order[i];
        mod_to_chunk[exec_order[i]] = 0;
      }
    }
    cplans[0].entry_mod = (int32_t)entry_mods[0];
    cplans[0].is_entry = true;
    char *base = path_basename_no_ext(g->mods[entry_mods[0]].path);
    size_t bl = base ? strlen(base) : 0U;
    cplans[0].file_name = base ? (char *)malloc(bl + 4U) : NULL;
    if (cplans[0].file_name) snprintf(cplans[0].file_name, bl + 4U, "%s.js", base);
    free(base);
  } else {
    /* Multi-entry or dynamic import code splitting using arbitrary-width bitmasks! */
    uint32_t *roots = (uint32_t *)malloc((size_t)(g->mod_count + 1U) * sizeof(uint32_t));
    uint8_t *root_is_entry = (uint8_t *)calloc(g->mod_count + 1U, 1U);
    uint8_t *root_is_dyn = (uint8_t *)calloc(g->mod_count + 1U, 1U);
    uint8_t *is_root = (uint8_t *)calloc(g->mod_count, 1U);
    uint8_t *is_entry_flag = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
    uint32_t root_count = 0;
    if (!roots || !root_is_entry || !root_is_dyn || !is_root || !is_entry_flag) {
      free(roots); free(root_is_entry); free(root_is_dyn); free(is_root); free(is_entry_flag);
      out->error_message = bnd_strdup("Out of memory during code splitting");
      return false;
    }

    for (uint32_t i = 0; i < opts->entry_count; i++) {
      is_entry_flag[entry_mods[i]] = 1U;
      if (!is_root[entry_mods[i]]) {
        is_root[entry_mods[i]] = 1U;
        root_is_entry[root_count] = 1U;
        root_is_dyn[root_count] = 0U;
        roots[root_count++] = entry_mods[i];
      }
    }
    bool has_split_static_tla = false;
    if (splitting && opts->format == TMT_BND_FMT_ESM && g->mod_count > 0) {
      /* Promote to independent chunks whenever ANY live module statically imports/re-exports a live non-CJS TLA
       * module (including TLA graphs inside dynamic `import()` subgraphs and TLA modules that are also entry points!). */
      for (uint32_t u = 0; u < g->mod_count && !has_split_static_tla; u++) {
        if (!g->mods[u].any_live) continue;
        for (uint32_t r = 0; r < g->mods[u].req_count; r++) {
          bnd_req_t *rq = &g->mods[u].reqs[r];
          if ((rq->kind == BND_REQ_IMPORT || rq->kind == BND_REQ_REEXPORT) && rq->target_mod >= 0) {
            uint32_t tm = (uint32_t)rq->target_mod;
            if (g->mods[tm].any_live && g->mods[tm].has_tla && !g->mods[tm].is_cjs) {
              has_split_static_tla = true;
              break;
            }
          }
        }
      }
    }
    for (uint32_t m = 0; m < g->mod_count; m++) {
      if (!g->mods[m].any_live) continue;
      for (uint32_t r = 0; r < g->mods[m].req_count; r++) {
        bnd_req_t *rq = &g->mods[m].reqs[r];
        if (rq->kind == BND_REQ_DYNAMIC_IMPORT && rq->target_mod >= 0 && !is_root[rq->target_mod]) {
          is_root[rq->target_mod] = 1U;
          root_is_entry[root_count] = 0U;
          root_is_dyn[root_count] = 1U;
          roots[root_count++] = (uint32_t)rq->target_mod;
        }
      }
      /* Do NOT promote `export * as ns from './target'` targets to separate roots:
       * multi-entry shared targets are already placed in shared chunks by bitmask grouping,
       * while single-entry targets must stay in their entry chunk to preserve `import`/`export * as`
       * evaluation order even when an unrelated second entry exists (Sol R3 #2). */
    }
    free(is_entry_flag);
    /* When `splitting: true` and any statically-reachable non-entry ESM module has top-level await,
     * promote ALL live modules into independent native ESM chunks in O(N) memory (skipping the O(N^2) bitmatrix)! */
    if (has_split_static_tla) {
      split_all_tla = true;
      for (uint32_t m = 0; m < g->mod_count; m++) {
        if (!g->mods[m].any_live || is_root[m]) continue;
        is_root[m] = 1U;
        root_is_entry[root_count] = 0U;
        root_is_dyn[root_count] = 0U;
        roots[root_count++] = m;
      }
      cplans = (bnd_chunk_plan_t *)calloc(root_count + 1U, sizeof(bnd_chunk_plan_t));
      if (!cplans) {
        free(roots); free(root_is_entry); free(root_is_dyn); free(is_root);
        out->error_message = bnd_strdup("Out of memory during code splitting");
        return false;
      }
      bnd_u64_set_t used_chunk_names = { NULL, 0, 0 };
      for (uint32_t r = 0; r < root_count; r++) {
        uint32_t rm = roots[r];
        uint32_t ci = cplan_count++;
        cplans[ci].mods = (uint32_t *)malloc(sizeof(uint32_t));
        if (!cplans[ci].mods) {
          bnd_u64_set_free(&used_chunk_names);
          for (uint32_t p = 0; p < cplan_count; p++) { free(cplans[p].mods); free(cplans[p].file_name); }
          free(cplans); free(roots); free(root_is_entry); free(root_is_dyn); free(is_root);
          out->error_message = bnd_strdup("Out of memory during code splitting");
          return false;
        }
        cplans[ci].mod_cap = 1U;
        cplans[ci].mods[0] = rm;
        cplans[ci].mod_count = 1U;
        cplans[ci].entry_mod = (int32_t)rm;
        cplans[ci].is_entry = root_is_entry[r] != 0;
        cplans[ci].is_dynamic = root_is_dyn[r] != 0;
        mod_to_chunk[rm] = (int32_t)ci;
        char *base = path_basename_no_ext(g->mods[rm].path);
        size_t blen = base ? strlen(base) : 0U;
        size_t fcap = blen + 32U;
        char *fn = base ? (char *)malloc(fcap) : NULL;
        if (fn) {
          if (cplans[ci].is_entry) snprintf(fn, fcap, "%s.js", base);
          else snprintf(fn, fcap, "%s-%08x.js", base, (uint32_t)(bnd_fnv1a_cstr(g->mods[rm].path) & 0xFFFFFFFFU));
          uint32_t dup_idx = 1U;
          while (bnd_u64_set_has(&used_chunk_names, bnd_fnv1a_cstr(fn))) {
            snprintf(fn, fcap, "%s-%u.js", base, dup_idx++);
          }
          /* A chunk without a name fails the build before Stage 5a. */
          if (!bnd_u64_set_add(&used_chunk_names, bnd_fnv1a_cstr(fn))) { free(fn); fn = NULL; }
          cplans[ci].file_name = fn;
        }
        free(base);
      }
      bnd_u64_set_free(&used_chunk_names);
      free(roots); free(root_is_entry); free(root_is_dyn); free(is_root);
    } else {
    uint32_t words = bnd_bitset_words(root_count);
    uint64_t *masks = (uint64_t *)calloc((size_t)g->mod_count * words, sizeof(uint64_t));
    uint32_t *bfs_q = (uint32_t *)malloc((size_t)(g->mod_count + 1U) * sizeof(uint32_t));
    uint8_t *bfs_seen = (uint8_t *)malloc(g->mod_count ? g->mod_count : 1U);
    if (!masks || !bfs_q || !bfs_seen) {
      free(masks); free(bfs_q); free(bfs_seen);
      free(roots); free(root_is_entry); free(root_is_dyn); free(is_root);
      out->error_message = bnd_strdup("Out of memory during code splitting");
      return false;
    }

    for (uint32_t r = 0; r < root_count; r++) {
      memset(bfs_seen, 0, g->mod_count);
      uint32_t qh = 0, qt = 0;
      bfs_seen[roots[r]] = 1U;
      bfs_q[qt++] = roots[r];
      uint32_t widx = r / 64U;
      uint64_t wbit = 1ULL << (r % 64U);
      while (qh < qt) {
        uint32_t cur = bfs_q[qh++];
        masks[(size_t)cur * words + widx] |= wbit;
        bnd_mod_t *cm = &g->mods[cur];
        for (uint32_t e = 0; e < cm->req_count; e++) {
          bnd_req_t *rq = &cm->reqs[e];
          if (rq->target_mod < 0 || rq->kind == BND_REQ_DYNAMIC_IMPORT) continue;
          uint32_t tm = (uint32_t)rq->target_mod;
          if (!bfs_seen[tm]) { bfs_seen[tm] = 1U; bfs_q[qt++] = tm; }
        }
      }
    }

    /* Promote `export * as ns from './target'` targets to separate roots ONLY when the re-exporting
     * module `m` is itself reachable from >= 2 roots (e.g., cross-referenced/cyclic split entries),
     * so cyclic entry imports get link-time namespace bindings without disturbing evaluation order
     * for independent entries (Sol R3 #2). */
    bool promoted_reexp_ns = false;
    if (root_count > 1U) {
      for (uint32_t m = 0; m < g->mod_count; m++) {
        if (!g->mods[m].any_live) continue;
        uint32_t reach_cnt = 0;
        for (uint32_t w = 0; w < words; w++) {
          uint64_t v = masks[(size_t)m * words + w];
          while (v) { v &= (v - 1ULL); reach_cnt++; }
        }
        if (reach_cnt < 2U) continue;
        for (uint32_t ei = 0; ei < g->mods[m].export_count; ei++) {
          const bnd_export_t *ex = &g->mods[m].exports[ei];
          if (ex->reexport_req >= 0 && ex->reexport_imported && strcmp(ex->reexport_imported, "*") == 0) {
            int32_t tm = g->mods[m].reqs[ex->reexport_req].target_mod;
            if (tm >= 0 && !g->mods[tm].is_cjs && g->mods[tm].any_live && !is_root[tm]) {
              is_root[tm] = 1U;
              root_is_entry[root_count] = 0U;
              roots[root_count++] = (uint32_t)tm;
              promoted_reexp_ns = true;
            }
          }
        }
      }
    }
    /* Also promote internal `export *` split points for roots with `has_ext_star && !has_int_cjs_star`:
     * walk any single-star chain to the first node with a direct external star or >= 2 star edges, and promote
     * that split point (if distinct from `rm`) and its direct internal star children. Iterates over newly
     * promoted roots too (nested split points), while never promoting any node on a pure linear chain! */
    uint8_t *swalked = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
    if (!swalked) {
      free(is_root); free(roots); free(root_is_entry); free(root_is_dyn); free(masks); free(bfs_seen); free(bfs_q);
      out->error_message = bnd_strdup("Out of memory during split planning");
      return false;
    }
    for (uint32_t ri = 0; ri < root_count; ri++) swalked[roots[ri]] = 1U;
    for (uint32_t ri = 0; ri < root_count; ri++) {
      uint32_t rm = roots[ri];
      if (g->mods[rm].is_cjs || !g->mods[rm].has_ext_star || g->mods[rm].has_int_cjs_star) continue;
      uint32_t u = rm;
      uint32_t steps = 0U;
      while (steps < g->mod_count) {
        steps++;
        bool has_direct_ext = false;
        uint32_t star_cnt = 0U;
        int32_t single_int = -1;
        for (uint32_t r = 0; r < g->mods[u].req_count; r++) {
          const bnd_req_t *rq = &g->mods[u].reqs[r];
          if (!rq->is_star_reexport || rq->ns_alias) continue;
          star_cnt++;
          if (rq->is_external) has_direct_ext = true;
          else if (rq->target_mod >= 0 && !g->mods[rq->target_mod].is_cjs) single_int = rq->target_mod;
        }
        if (has_direct_ext || star_cnt >= 2U) {
          if (u != rm && g->mods[u].any_live && !is_root[u]) {
            is_root[u] = 1U;
            swalked[u] = 1U;
            root_is_entry[root_count] = 0U;
            roots[root_count++] = u;
            promoted_reexp_ns = true;
          }
          for (uint32_t r = 0; r < g->mods[u].req_count; r++) {
            const bnd_req_t *rq = &g->mods[u].reqs[r];
            if (!rq->is_star_reexport || rq->ns_alias || rq->is_external || rq->target_mod < 0) continue;
            uint32_t tm = (uint32_t)rq->target_mod;
            if (!g->mods[tm].is_cjs && g->mods[tm].any_live && !is_root[tm]) {
              is_root[tm] = 1U;
              swalked[tm] = 1U;
              root_is_entry[root_count] = 0U;
              roots[root_count++] = tm;
              promoted_reexp_ns = true;
            }
          }
          break;
        }
        if (star_cnt == 1U && single_int >= 0 && !swalked[single_int]) {
          u = (uint32_t)single_int;
          swalked[u] = 1U;
        } else {
          break;
        }
      }
    }
    free(swalked);
    if (promoted_reexp_ns) {
      uint32_t new_words = bnd_bitset_words(root_count);
      uint64_t *new_masks = (uint64_t *)calloc((size_t)g->mod_count * new_words, sizeof(uint64_t));
      if (!new_masks) {
        free(masks); free(bfs_q); free(bfs_seen);
        free(roots); free(root_is_entry); free(root_is_dyn); free(is_root);
        out->error_message = bnd_strdup("Out of memory during code splitting");
        return false;
      }
      free(masks);
      words = new_words;
      masks = new_masks;
      for (uint32_t r = 0; r < root_count; r++) {
        memset(bfs_seen, 0, g->mod_count);
        uint32_t qh = 0, qt = 0;
        bfs_seen[roots[r]] = 1U;
        bfs_q[qt++] = roots[r];
        uint32_t widx = r / 64U;
        uint64_t wbit = 1ULL << (r % 64U);
        while (qh < qt) {
          uint32_t cur = bfs_q[qh++];
          masks[(size_t)cur * words + widx] |= wbit;
          bnd_mod_t *cm = &g->mods[cur];
          for (uint32_t e = 0; e < cm->req_count; e++) {
            bnd_req_t *rq = &cm->reqs[e];
            if (rq->target_mod < 0 || rq->kind == BND_REQ_DYNAMIC_IMPORT) continue;
            uint32_t tm = (uint32_t)rq->target_mod;
            if (!bfs_seen[tm]) { bfs_seen[tm] = 1U; bfs_q[qt++] = tm; }
          }
        }
      }
    }
    free(bfs_q);
    free(bfs_seen);

    /* Group live modules by identical bitmask */
    cplans = (bnd_chunk_plan_t *)calloc(g->mod_count + 1U, sizeof(bnd_chunk_plan_t));
    uint64_t *plan_masks = (uint64_t *)calloc((size_t)(g->mod_count + 1U) * words, sizeof(uint64_t));
    if (!cplans || !plan_masks) {
      free(cplans); free(plan_masks); free(masks);
      free(roots); free(root_is_entry); free(root_is_dyn); free(is_root);
      out->error_message = bnd_strdup("Out of memory during code splitting");
      return false;
    }

    /* First create chunks for each root with guaranteed unique file names (Astra P1) */
    bnd_u64_set_t used_chunk_names = { NULL, 0, 0 };
    for (uint32_t r = 0; r < root_count; r++) {
      uint32_t rm = roots[r];
      uint32_t ci = cplan_count++;
      cplans[ci].mods = (uint32_t *)malloc(4U * sizeof(uint32_t));
      cplans[ci].mod_cap = cplans[ci].mods ? 4U : 0U;
      cplans[ci].entry_mod = (int32_t)rm;
      cplans[ci].is_entry = root_is_entry[r] != 0;
      cplans[ci].is_dynamic = root_is_dyn[r] != 0;
      memcpy(&plan_masks[(size_t)ci * words], &masks[(size_t)rm * words], (size_t)words * sizeof(uint64_t));
      char *base = path_basename_no_ext(g->mods[rm].path);
      size_t blen = base ? strlen(base) : 0U;
      size_t fcap = blen + 32U;
      char *fn = base ? (char *)malloc(fcap) : NULL;
      if (fn) {
        if (cplans[ci].is_entry) snprintf(fn, fcap, "%s.js", base);
        else snprintf(fn, fcap, "%s-%08x.js", base, (uint32_t)(bnd_fnv1a_cstr(g->mods[rm].path) & 0xFFFFFFFFU));
        uint32_t dup_idx = 1U;
        while (bnd_u64_set_has(&used_chunk_names, bnd_fnv1a_cstr(fn))) {
          snprintf(fn, fcap, "%s-%u.js", base, dup_idx++);
        }
        if (!bnd_u64_set_add(&used_chunk_names, bnd_fnv1a_cstr(fn))) { free(fn); fn = NULL; }
        cplans[ci].file_name = fn;
      }
      free(base);
    }

    /* Assign every live module IN DETERMINISTIC EXECUTION ORDER (exec_order) so intra-chunk eval order is preserved! (Astra P1) */
    for (uint32_t ei = 0; ei < exec_len; ei++) {
      uint32_t mid = exec_order[ei];
      if (!g->mods[mid].any_live) continue;
      bool any_bit = false;
      for (uint32_t w = 0; w < words; w++) if (masks[(size_t)mid * words + w]) { any_bit = true; break; }
      if (!any_bit) continue;
      int32_t found = -1;
      /* Entry/dynamic root modules MUST stay in their own dedicated entry chunk (Sol R4 #2) */
      for (uint32_t ci = 0; ci < cplan_count; ci++) {
        if (cplans[ci].entry_mod == (int32_t)mid) {
          found = (int32_t)ci;
          break;
        }
      }
      if (found < 0) {
        /* Count distinct roots reaching `mid`: shared modules (>1 root) NEVER co-locate inside an entry chunk
         * so entry chunks never leak internal `__get_ns_m*` helpers into their public ESM exports (Sol R4 #3) */
        uint32_t bit_count = 0;
        for (uint32_t w = 0; w < words && bit_count < 2U; w++) {
          uint64_t v = masks[(size_t)mid * words + w];
          while (v && bit_count < 2U) { v &= v - 1U; bit_count++; }
        }
        bool is_shared = bit_count > 1U;
        for (uint32_t ci = 0; ci < cplan_count; ci++) {
          if (is_shared && cplans[ci].entry_mod >= 0) continue;
          if (memcmp(&plan_masks[(size_t)ci * words], &masks[(size_t)mid * words], (size_t)words * sizeof(uint64_t)) == 0) {
            found = (int32_t)ci;
            break;
          }
        }
      }
      if (found < 0) {
        uint32_t ci = cplan_count++;
        cplans[ci].mods = (uint32_t *)malloc(4U * sizeof(uint32_t));
        cplans[ci].mod_cap = cplans[ci].mods ? 4U : 0U;
        cplans[ci].entry_mod = -1;
        memcpy(&plan_masks[(size_t)ci * words], &masks[(size_t)mid * words], (size_t)words * sizeof(uint64_t));
        char fn[64];
        uint32_t cid_num = ci;
        snprintf(fn, sizeof(fn), "chunk-%u.js", cid_num);
        while (bnd_u64_set_has(&used_chunk_names, bnd_fnv1a_cstr(fn))) {
          snprintf(fn, sizeof(fn), "chunk-%u.js", ++cid_num);
        }
        cplans[ci].file_name = bnd_u64_set_add(&used_chunk_names, bnd_fnv1a_cstr(fn)) ? bnd_strdup(fn) : NULL;
        found = (int32_t)ci;
      }
      if (cplans[found].mod_count >= cplans[found].mod_cap) {
        uint32_t ncap = cplans[found].mod_cap ? cplans[found].mod_cap * 2U : 4U;
        uint32_t *nm = (uint32_t *)realloc(cplans[found].mods, (size_t)ncap * sizeof(uint32_t));
        if (!nm) {
          bnd_u64_set_free(&used_chunk_names);
          free(plan_masks); free(masks); free(roots); free(root_is_entry); free(root_is_dyn); free(is_root);
          for (uint32_t p = 0; p < cplan_count; p++) { free(cplans[p].mods); free(cplans[p].file_name); }
          free(cplans);
          out->error_message = bnd_strdup("Out of memory during code splitting");
          return false;
        }
        cplans[found].mods = nm;
        cplans[found].mod_cap = ncap;
      }
      cplans[found].mods[cplans[found].mod_count++] = mid;
      mod_to_chunk[mid] = found;
    }
    bnd_u64_set_free(&used_chunk_names);

    free(plan_masks);
    free(masks);
    free(roots);
    free(root_is_entry);
    free(root_is_dyn);
    free(is_root);
    }
  }

  /* Ordered ESM chunk splitting: refine the plan until each root evaluates in native ESM order
   * (see bundler-split-order.h). TLA graphs already use one chunk per module with source-order imports. */
  int32_t *stub_of_mod = mod_to_chunk + g->mod_count;
  for (uint32_t m = 0; m < g->mod_count; m++) stub_of_mod[m] = -1;
  if (splitting && opts->format == TMT_BND_FMT_ESM && g->mod_count > 0U && !split_all_tla) {
    if (!bnd_split_plan_order(g, &cplans, &cplan_count, mod_to_chunk, stub_of_mod)) {
      for (uint32_t p = 0; p < cplan_count; p++) { free(cplans[p].mods); free(cplans[p].file_name); }
      free(cplans);
      out->error_message = bnd_strdup("Out of memory splitting ordered chunks");
      return false;
    }
  }

  /* A chunk whose name or module list could not be allocated would be skipped, or its `import()` calls left
   * unreplaced: fail instead. */
  for (uint32_t ci = 0; ci < cplan_count; ci++) {
    if (cplans[ci].file_name && (cplans[ci].mods || cplans[ci].mod_count == 0U)) continue;
    for (uint32_t p = 0; p < cplan_count; p++) { free(cplans[p].mods); free(cplans[p].file_name); }
    free(cplans);
    out->error_message = bnd_strdup("Out of memory planning chunks");
    return false;
  }
  c->cplans = cplans;
  c->cplan_count = cplan_count;
  return true;
}

/* Stage 5a: Scope-Safe Canonical Naming (Astra Must Fix #3: avoid ALL inner local, global & runtime built-in names!) */
static bool tmt_bundle_assign_names(TmtBundleCtx *c) {
  const tmt_bnd_options_t *opts = c->opts;
  tmt_bnd_result_t *out = c->out;
  bnd_graph_t *g = &c->g;
  bnd_u64_set_t reserved = { NULL, 0, 0 };
  bool reserve_oom = false;
  {
    for (size_t bi = 0; bi < sizeof(bnd_builtin_reserved) / sizeof(bnd_builtin_reserved[0]); bi++) {
      if (!bnd_u64_set_add(&reserved, bnd_fnv1a_cstr(bnd_builtin_reserved[bi]))) { reserve_oom = true; break; }
    }
    if (opts->format == TMT_BND_FMT_CJS && !reserve_oom) {
      static const char *const cjs_reserved[] = { "exports", "module", "require" };
      for (size_t ci = 0; ci < 3U; ci++) {
        if (!bnd_u64_set_add(&reserved, bnd_fnv1a_cstr(cjs_reserved[ci]))) { reserve_oom = true; break; }
      }
    }
    /* Reserve generated per-module / per-import / re-export runtime helper names (Sol R2 #6 + Sol R3 #5 + Sol R4 #4) */
    for (uint32_t mid = 0; mid < g->mod_count && !reserve_oom; mid++) {
      char rbuf[64];
      /* `__require_m`, `__lazy_ns_m` and `__ns_ext_m` take the module's runtime_name_id, chosen below. */
      static const char *const pfxs[] = { "__ns_m" };
      for (size_t pi = 0; pi < sizeof(pfxs) / sizeof(pfxs[0]); pi++) {
        int rl = snprintf(rbuf, sizeof(rbuf), "%s%u", pfxs[pi], mid);
        if (rl > 0 && (size_t)rl < sizeof(rbuf)) {
          if (!bnd_u64_set_add(&reserved, bnd_fnv1a((const uint8_t *)rbuf, (size_t)rl))) { reserve_oom = true; break; }
        }
      }
      /* `__ext_chk_m<id>_<import>`, `__ext_chk_e<id>_<export>`, `__ext_star_m<id>_<req>`, `__ext_nsx_m<id>_<req>`,
       * `__cjs_m<id>_<req>`, `__cjs_exp_m<id>`, `__ns_exp_m<id>` and `__fin_ns_m<id>` take the module's runtime_name_id,
       * like the helpers below. (`__ext_reexp_m<mid>_<req>` is assigned below after inner/global/import names are in
       * `reserved`.) */
    }
    /* (`__reexp_ns_m<id>_<n>`, `__reexp_lazy_m<id>_<n>` and `__cstar_m<id>_<n>` take the entry's `runtime_name_id`,
     * which no identifier of any module starts, see `runtime_names_in_source`.) */
  }
  for (uint32_t mid = 0; mid < g->mod_count && !reserve_oom; mid++) {
    bnd_mod_t *m = &g->mods[mid];
    if (!m->any_live) continue;
    for (uint32_t i = 0; i < m->inner_and_global_names.cap; i++) {
      if (m->inner_and_global_names.keys[i]) {
        if (!bnd_u64_set_add(&reserved, m->inner_and_global_names.keys[i])) { reserve_oom = true; break; }
      }
    }
    for (uint32_t im = 0; im < m->import_count && !reserve_oom; im++) {
      bnd_import_binding_t *ib = &m->imports[im];
      if (ib->req_idx < m->req_count && m->reqs[ib->req_idx].target_mod < 0 && ib->local_name) {
        if (!bnd_u64_set_add(&reserved, bnd_fnv1a((const uint8_t *)ib->local_name, strlen(ib->local_name)))) {
          reserve_oom = true;
          break;
        }
      }
    }
  }
  /* Prefer the module's own number. On collision allocate a suffix beyond all module
   * indices, leaving the graph and evaluation IDs unchanged. */
  bnd_u64_set_t source_helpers = {0};
  for (uint32_t mid = 0; mid < g->mod_count && !reserve_oom; mid++) {
    const bnd_u64_set_t *names = &g->mods[mid].runtime_names_in_source;
    for (uint32_t i = 0; i < names->cap; i++) {
      if (names->keys[i] && !bnd_u64_set_add(&source_helpers, names->keys[i])) { reserve_oom = true; break; }
    }
  }
  /* The fixed helpers keep their names unless a module mentions one; then all take the first suffix `_<n>` that no
   * module mentions. (A renamed user name ends in `$<n>`, so it is none of these.) */
  snprintf(g->hn.esmR, sizeof(g->hn.esmR), "__esmR");
  snprintf(g->hn.esmNS, sizeof(g->hn.esmNS), "__esmNS");
  snprintf(g->hn.commonJS, sizeof(g->hn.commonJS), "__commonJS");
  snprintf(g->hn.toESM, sizeof(g->hn.toESM), "__toESM");
  g->hn.renamed = false;
  for (uint32_t sfx = 0; !reserve_oom; sfx++) {
    char *const nm[] = { g->hn.esmR, g->hn.esmNS, g->hn.commonJS, g->hn.toESM };
    static const char *const base[] = { "__esmR", "__esmNS", "__commonJS", "__toESM" };
    bool taken = false;
    for (size_t i = 0; i < 4U; i++) {
      if (sfx) snprintf(nm[i], sizeof(g->hn.esmR), "%s_%u", base[i], sfx);
      if (bnd_u64_set_has(&source_helpers, bnd_fnv1a_cstr(nm[i]))) taken = true;
    }
    if (!taken) { g->hn.renamed = sfx > 0U; break; }
  }
  g->src_names = source_helpers;
  source_helpers = (bnd_u64_set_t){0};
  g->hn.src_names = &g->src_names;
  for (uint32_t mid = 0; mid < g->mod_count; mid++) g->mods[mid].hn = &g->hn;
  /* Reserve string-literal CJS export names (e.g. `exports["__require_m1"] = 1`) so split chunk helper
   * exports never collide with user CJS named exports. */
  for (uint32_t mid = 0; mid < g->mod_count && !reserve_oom; mid++) {
    if (!g->mods[mid].any_live || !g->mods[mid].is_cjs) continue;
    bnd_cjs_names_t rcn;
    memset(&rcn, 0, sizeof(rcn));
    bnd_scan_cjs_export_names(&g->mods[mid], &rcn);
    for (uint32_t ci2 = 0; ci2 < rcn.count && !reserve_oom; ci2++) {
      if (rcn.names[ci2] && rcn.names[ci2][0] == '_' && rcn.names[ci2][1] == '_') {
        if (!bnd_u64_set_add(&reserved, bnd_fnv1a_cstr(rcn.names[ci2]))) reserve_oom = true;
      }
    }
    bnd_cjs_names_free(&rcn);
  }
  uint64_t next_helper_id = g->mod_count;
  for (uint32_t mid = 0; mid < g->mod_count && !reserve_oom; mid++) {
    /* Every helper that user code may sit between: CommonJS code is emitted as written, with `require()`
     * replaced by one of these, and ES module code reads imports through them. */
    static const char *const prefixes[] = { "__import_m", "__load_m", "__get_ns_m", "__args_m", "__require_m", "__lazy_ns_m", "__ns_ext_m",
                                            "__reexp_ns_m", "__reexp_lazy_m", "__cstar_m", "__cjs_m", "__cjs_d_m", "__cjs_e_m", "__ns_exp_m", "__cjs_exp_m",
                                            "__ext_chk_m", "__ext_chk_e", "__ext_star_m", "__ext_nsx_m", "__fin_ns_m" };
    uint32_t id = mid;
    for (;;) {
      uint64_t hashes[sizeof(prefixes) / sizeof(prefixes[0])];
      bool taken = false;
      for (size_t i = 0; i < sizeof(hashes) / sizeof(hashes[0]); i++) {
        char name[48];
        snprintf(name, sizeof(name), "%s%u", prefixes[i], id);
        hashes[i] = bnd_fnv1a_cstr(name);
        if (bnd_u64_set_has(&g->src_names, hashes[i]) || bnd_u64_set_has(&reserved, hashes[i])) taken = true;
      }
      if (!taken) {
        g->mods[mid].runtime_name_id = id;
        for (size_t i = 0; i < sizeof(hashes) / sizeof(hashes[0]); i++) {
          if (!bnd_u64_set_add(&reserved, hashes[i])) reserve_oom = true;
        }
        break;
      }
      if (next_helper_id > UINT32_MAX) { reserve_oom = true; break; }
      id = (uint32_t)next_helper_id++;
    }
  }
  /* The local that holds a namespace import is read from any scope of the module: avoid every name in the
   * source (`g->src_names` has those of the helper shape at any depth, `reserved` the inner names). */
  for (uint32_t mid = 0; mid < g->mod_count && !reserve_oom; mid++) {
    for (uint32_t ii = 0; ii < g->mods[mid].import_count && !reserve_oom; ii++) {
      bnd_import_binding_t *ib = &g->mods[mid].imports[ii];
      if (!ib->is_namespace) continue;
      /* Under a direct `eval` the local is the binding the code reads by name: keep it when it is free. */
      if (g->mods[mid].has_direct_eval && ib->local_name && strlen(ib->local_name) < sizeof(ib->ns_local_name) &&
          !bnd_u64_set_has(&reserved, bnd_fnv1a_cstr(ib->local_name)) && !bnd_u64_set_has(&g->src_names, bnd_fnv1a_cstr(ib->local_name))) {
        snprintf(ib->ns_local_name, sizeof(ib->ns_local_name), "%s", ib->local_name);
      } else {
        snprintf(ib->ns_local_name, sizeof(ib->ns_local_name), "__ns_m%u_%u", mid, ii);
      }
      uint64_t nh = bnd_fnv1a_cstr(ib->ns_local_name);
      for (uint32_t suffix = 1U; bnd_u64_set_has(&reserved, nh) || bnd_u64_set_has(&g->src_names, nh); suffix++) {
        snprintf(ib->ns_local_name, sizeof(ib->ns_local_name), "__ns_m%u_%u$%u", mid, ii, suffix);
        nh = bnd_fnv1a_cstr(ib->ns_local_name);
      }
      if (!bnd_u64_set_add(&reserved, nh)) reserve_oom = true;
    }
  }
  /* Assign collision-free names for CJS import snapshots, CJS external re-export holders, and ESM multi-star
   * re-export values now that all inner/global names and external imports are in `reserved`. */
  uint32_t ext_val_seq = 0;
  bnd_u64_set_t ext_imp_locals = { NULL, 0, 0 };
  for (uint32_t mid = 0; mid < g->mod_count && !reserve_oom; mid++) {
    bnd_mod_t *m = &g->mods[mid];
    if (!m->any_live) continue;
    for (uint32_t ii = 0; ii < m->import_count && !reserve_oom; ii++) {
      bnd_import_binding_t *ib = &m->imports[ii];
      if (ib->req_idx >= m->req_count) continue;
      int32_t tm = m->reqs[ib->req_idx].target_mod;
      bool is_cjs_int = (!ib->is_namespace && tm >= 0 && g->mods[tm].is_cjs);
      bool is_cjs_ext = (opts->format == TMT_BND_FMT_CJS && m->reqs[ib->req_idx].is_external &&
                         m->reqs[ib->req_idx].kind == BND_REQ_IMPORT && ib->is_namespace && ib->local_name != NULL);
      /* An esm external import keeps its local unless the local hides a global that generated code reads
       * or collides with another live module's external import local in the same bundle. */
      bool is_esm_ext_imp = (opts->format == TMT_BND_FMT_ESM && m->reqs[ib->req_idx].is_external &&
                             m->reqs[ib->req_idx].kind == BND_REQ_IMPORT && ib->local_name != NULL);
      bool is_esm_ext_builtin = false;
      if (is_esm_ext_imp) {
        uint64_t elh = bnd_fnv1a_cstr(ib->local_name);
        if (bnd_is_builtin_reserved(ib->local_name) || bnd_u64_set_has(&ext_imp_locals, elh)) {
          is_esm_ext_builtin = true;
        } else if (!bnd_u64_set_add(&ext_imp_locals, elh)) {
          reserve_oom = true;
          break;
        }
      }
      if (!is_cjs_int && !is_cjs_ext && !is_esm_ext_builtin) continue;
      if (is_esm_ext_builtin) {
        size_t lcap = strlen(ib->local_name) + 32U;
        char *dcand = (char *)malloc(lcap);
        if (!dcand) { reserve_oom = true; break; }
        uint32_t suffix = 1U;
        uint64_t ch;
        for (;;) {
          snprintf(dcand, lcap, "%s$%u", ib->local_name, suffix++);
          ch = bnd_fnv1a_cstr(dcand);
          if (!bnd_u64_set_has(&reserved, ch)) break;
        }
        ib->cjs_imp_name = dcand;
        if (!bnd_u64_set_add(&reserved, ch)) { reserve_oom = true; break; }
        continue;
      }
      /* Under a direct `eval` the snapshot is the binding the code reads by name: keep it when it is free. */
      size_t bcap = (m->has_direct_eval && ib->local_name ? strlen(ib->local_name) : 0U) + 64U;
      char *dbase = (char *)malloc(bcap);
      char *dcand = (char *)malloc(bcap + 32U);
      if (!dbase || !dcand) { free(dbase); free(dcand); reserve_oom = true; break; }
      if (m->has_direct_eval && ib->local_name) snprintf(dbase, bcap, "%s", ib->local_name);
      else snprintf(dbase, bcap, is_cjs_int ? "__cjs_imp_m%u_%u" : "__ext_bind_m%u_%u", mid, ii);
      uint64_t bh = bnd_fnv1a_cstr(dbase);
      const char *chosen = dbase;
      uint64_t ch = bh;
      if (bnd_u64_set_has(&reserved, bh)) {
        uint32_t suffix = 1U;
        for (;;) {
          snprintf(dcand, bcap + 32U, "%s$%u", dbase, suffix++);
          ch = bnd_fnv1a_cstr(dcand);
          if (!bnd_u64_set_has(&reserved, ch)) { chosen = dcand; break; }
        }
      }
      ib->cjs_imp_name = bnd_strdup(chosen);
      free(dbase);
      free(dcand);
      if (!ib->cjs_imp_name || !bnd_u64_set_add(&reserved, ch)) { reserve_oom = true; break; }
    }
    if (opts->format == TMT_BND_FMT_CJS) {
      for (uint32_t ri = 0; ri < m->req_count && !reserve_oom; ri++) {
        bnd_req_t *rq = &m->reqs[ri];
        if (!rq->is_external || (rq->kind != BND_REQ_REEXPORT && rq->kind != BND_REQ_IMPORT) || rq->ns_alias) continue;
        char base[64], cand[80];
        snprintf(base, sizeof(base), rq->kind == BND_REQ_IMPORT ? "__ext_imp_m%u_%u" : "__ext_reexp_m%u_%u", mid, ri);
        uint64_t bh = bnd_fnv1a_cstr(base);
        const char *chosen = base;
        uint64_t ch = bh;
        if (bnd_u64_set_has(&reserved, bh)) {
          uint32_t suffix = 1U;
          for (;;) {
            snprintf(cand, sizeof(cand), "%s$%u", base, suffix++);
            ch = bnd_fnv1a_cstr(cand);
            if (!bnd_u64_set_has(&reserved, ch)) { chosen = cand; break; }
          }
        }
        rq->ext_reexp_holder = bnd_strdup(chosen);
        if (!rq->ext_reexp_holder || !bnd_u64_set_add(&reserved, ch)) { reserve_oom = true; break; }
        /* Detect whether this external package resolves to ESM so CJS output uses `let` (TDZ) for external ESM
         * and pre-declared `var` (`undefined` during cycles) for external CJS. */
        if (rq->kind == BND_REQ_IMPORT && rq->specifier) {
          char *rp = resolver_resolve_path(&g->resolver, m->path, rq->specifier, opts->format == TMT_BND_FMT_CJS, NULL, NULL);
          if (rp) {
            size_t rpl = strlen(rp);
            if (rpl >= 4U && strcmp(rp + rpl - 4U, ".mjs") == 0) {
              rq->ext_is_esm = true;
            } else if (!(rpl >= 4U && strcmp(rp + rpl - 4U, ".cjs") == 0) &&
                       resolver_check_pkg_type_module(&g->resolver, rp)) {
              rq->ext_is_esm = true;
            }
            free(rp);
          }
        }
      }
    }
    for (uint32_t d = 0; d < m->decl_count && !reserve_oom; d++) {
      bnd_decl_t *dc = &m->decls[d];
      if ((!dc->ext_multi_star && !dc->from_ns_prop) || !m->stmts[dc->stmt_idx].is_live) continue;
      char cand[64];
      uint64_t ch = 0;
      for (;;) {
        snprintf(cand, sizeof(cand), "__reexp_ext_%u", ext_val_seq++);
        ch = bnd_fnv1a_cstr(cand);
        if (!bnd_u64_set_has(&reserved, ch)) break;
      }
      dc->ext_reexp_val_name = bnd_strdup(cand);
      if (!dc->ext_reexp_val_name || !bnd_u64_set_add(&reserved, ch)) { reserve_oom = true; break; }
    }
  }
  bnd_u64_set_free(&ext_imp_locals);
  /* Pick collision-free names for detached-call (`__esmV`), read-only write-trap (`__esmW`), and CJS require (`__cjsReq`) helpers */
  char *const helper_names[] = { c->val_helper_name, c->write_trap_name, c->cjs_req_name, c->ext_snap_name };
  static const char *const helper_bases[] = { "__esmV", "__esmW", "__cjsReq", "__extSnap" };
  for (size_t i = 0; i < 4U && !reserve_oom; i++) {
    snprintf(helper_names[i], sizeof(c->val_helper_name), "%s", helper_bases[i]);
    uint64_t hh = bnd_fnv1a_cstr(helper_names[i]);
    for (uint32_t suffix = 1U; bnd_u64_set_has(&reserved, hh); suffix++) {
      snprintf(helper_names[i], sizeof(c->val_helper_name), "%s$%u", helper_bases[i], suffix);
      hh = bnd_fnv1a_cstr(helper_names[i]);
    }
    if (!bnd_u64_set_add(&reserved, hh)) reserve_oom = true;
  }
  if (reserve_oom) {
    bnd_u64_set_free(&reserved);
    out->error_message = bnd_strdup("Out of memory reserving canonical names");
    return false;
  }

  /* Reserve top-level names of modules containing direct `eval`/`with` first so they are not renamed */
  /* Out of memory fails the build: a name missing from `reserved` could be given to a second declaration. */
  bool naming_oom = false;
  for (int eval_pass = 0; eval_pass < 2 && !naming_oom; eval_pass++) {
  for (uint32_t mid = 0; mid < g->mod_count && !naming_oom; mid++) {
    bnd_mod_t *m = &g->mods[mid];
    if (!m->any_live) continue;
    if ((eval_pass == 0) != m->has_eval_or_with) continue;
    for (uint32_t d = 0; d < m->decl_count && !naming_oom; d++) {
      bnd_decl_t *dc = &m->decls[d];
      if (!m->stmts[dc->stmt_idx].is_live || dc->canonical_name) continue;
      const char *shared = bnd_prior_decl_name(m, dc);
      if (shared) {
        dc->canonical_name = bnd_strdup(shared);
        if (!dc->canonical_name) naming_oom = true;
        continue;
      }
      if (dc->esm_ext_imp_plus1 != 0U) {
        uint32_t eii = dc->esm_ext_imp_plus1 - 1U;
        if (eii < m->import_count) {
          const bnd_import_binding_t *eib = &m->imports[eii];
          const char *ecn = eib->cjs_imp_name ? eib->cjs_imp_name : eib->local_name;
          dc->canonical_name = ecn ? bnd_strdup(ecn) : NULL;
          if (!dc->canonical_name) naming_oom = true;
          continue;
        }
      }
      if (!bnd_u64_set_has(&reserved, dc->name_hash)) {
        dc->canonical_name = bnd_strdup(dc->name);
        if (!dc->canonical_name || !bnd_u64_set_add(&reserved, dc->name_hash)) naming_oom = true;
      } else {
        uint32_t suffix = 1U;
        size_t dcap = strlen(dc->name) + 32U;
        char *dcand = (char *)malloc(dcap);
        if (!dcand) { naming_oom = true; break; }
        for (;;) {
          snprintf(dcand, dcap, "%s$%u", dc->name, suffix++);
          uint64_t ch = bnd_fnv1a_cstr(dcand);
          if (!bnd_u64_set_has(&reserved, ch)) {
            dc->canonical_name = dcand;
            if (!bnd_u64_set_add(&reserved, ch)) naming_oom = true;
            break;
          }
        }
      }
    }
    /* A direct `eval` reads an import binding by its local name: name the declaration it resolves to after it
     * when no other name is in the way (`bnd_eval_lost_name` fails the build otherwise). */
    for (uint32_t ii = 0; eval_pass == 0 && m->has_direct_eval && ii < m->import_count && !naming_oom; ii++) {
      const bnd_import_binding_t *ib = &m->imports[ii];
      if (ib->is_namespace || !ib->local_name || ib->origin_mod < 0 || ib->origin_decl_sym < 0) continue;
      bnd_mod_t *om = &g->mods[ib->origin_mod];
      bnd_decl_t *od = &om->decls[ib->origin_decl_sym];
      if (od->canonical_name || od->esm_ext_imp_plus1 != 0U || !om->stmts[od->stmt_idx].is_live) continue;
      const uint64_t lh = bnd_fnv1a_cstr(ib->local_name);
      if (bnd_u64_set_has(&reserved, lh)) continue;
      od->canonical_name = bnd_strdup(ib->local_name);
      if (!od->canonical_name || !bnd_u64_set_add(&reserved, lh)) naming_oom = true;
    }
  }
  }
  bnd_u64_set_free(&reserved);
  if (naming_oom) {
    out->error_message = bnd_strdup("Out of memory assigning canonical names");
    return false;
  }
  return true;
}

/* Compute lazy dynamic-import modules when !splitting (P0 #3: preserve lazy evaluation & MNO), and the statically
 * imported modules that run through the same registry because of a top-level `await` (`eager_eval_mods`). */
static bool tmt_bundle_mark_lazy_modules(TmtBundleCtx *c) {
  const tmt_bnd_options_t *opts = c->opts;
  tmt_bnd_result_t *out = c->out;
  bnd_graph_t *g = &c->g;
  const uint32_t *entry_mods = c->entry_mods;
  uint8_t *dyn_targets = c->dyn_targets = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
  uint8_t *lazy_mods = c->lazy_mods = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
  uint8_t *eager_eval_mods = c->eager_eval_mods = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
  if (!dyn_targets || !lazy_mods || !eager_eval_mods) {
    out->error_message = bnd_strdup("Out of memory computing lazy modules");
    return false;
  }
  if (!c->splitting) {
    bool any_dyn = false;
    bool has_static_tla_dep = false;
    for (uint32_t mid = 0; mid < g->mod_count; mid++) {
      if (!g->mods[mid].any_live) continue;
      if (opts->format == TMT_BND_FMT_ESM && g->mods[mid].has_tla && !g->mods[mid].is_cjs) {
        if (!bnd_u32_list_has(entry_mods, opts->entry_count, mid)) has_static_tla_dep = true;
      }
      for (uint32_t r = 0; r < g->mods[mid].req_count; r++) {
        bnd_req_t *rq = &g->mods[mid].reqs[r];
        if (rq->kind == BND_REQ_DYNAMIC_IMPORT && rq->target_mod >= 0) {
          dyn_targets[rq->target_mod] = 1U;
          any_dyn = true;
        }
      }
    }
    if (any_dyn || has_static_tla_dep) {
      uint8_t *static_reach = (uint8_t *)calloc(g->mod_count, 1U);
      uint32_t *bfs = (uint32_t *)malloc((size_t)g->mod_count * sizeof(uint32_t));
      if (!static_reach || !bfs) {
        free(static_reach); free(bfs);
        out->error_message = bnd_strdup("Out of memory computing static reachability");
        return false;
      }
      uint32_t head = 0, tail = 0;
      for (uint32_t i = 0; i < opts->entry_count; i++) {
        uint32_t em = entry_mods[i];
        if (!static_reach[em]) { static_reach[em] = 1U; bfs[tail++] = em; }
      }
      while (head < tail) {
        uint32_t u = bfs[head++];
        bnd_mod_t *um = &g->mods[u];
        for (uint32_t r = 0; r < um->req_count; r++) {
          bnd_req_t *rq = &um->reqs[r];
          if (rq->kind != BND_REQ_DYNAMIC_IMPORT && rq->target_mod >= 0 && !static_reach[rq->target_mod]) {
            static_reach[rq->target_mod] = 1U;
            bfs[tail++] = (uint32_t)rq->target_mod;
          }
        }
      }
      for (uint32_t mid = 0; mid < g->mod_count; mid++) {
        if (g->mods[mid].any_live && !static_reach[mid]) lazy_mods[mid] = 1U;
      }
      /* Check whether any static-reachable non-entry module has TLA (static sibling TLA needs concurrent `__esmR` evaluation). */
      bool has_reachable_static_tla = false;
      if (has_static_tla_dep) {
        for (uint32_t em = 0; em < g->mod_count; em++) {
          if (!static_reach[em] || !g->mods[em].has_tla || g->mods[em].is_cjs) continue;
          if (!bnd_u32_list_has(entry_mods, opts->entry_count, em)) { has_reachable_static_tla = true; break; }
        }
      }
      /* Check if any static-reachable non-entry module reaches an entry module (entry-involving static cycle).
       * When combined with a static TLA dep, promote ALL static-reachable non-CJS modules INCLUDING the entry
       * into `__esmR` so sibling modules in the cycle can release TLA gates without deadlocking! (Sol R3 #1) */
      bool entry_in_static_cycle = false;
      if (has_reachable_static_tla) {
        uint8_t *cv = (uint8_t *)calloc(g->mod_count, 1U);
        if (cv) {
          for (uint32_t em = 0; em < g->mod_count && !entry_in_static_cycle; em++) {
            if (!static_reach[em] || g->mods[em].is_cjs) continue;
            if (bnd_u32_list_has(entry_mods, opts->entry_count, em)) continue;
            memset(cv, 0, g->mod_count);
            uint32_t ch = 0, ct = 0;
            cv[em] = 1U; bfs[ct++] = em;
            while (ch < ct && !entry_in_static_cycle) {
              uint32_t u = bfs[ch++];
              for (uint32_t r = 0; r < g->mods[u].req_count; r++) {
                bnd_req_t *rq = &g->mods[u].reqs[r];
                if (rq->kind == BND_REQ_DYNAMIC_IMPORT || rq->target_mod < 0) continue;
                uint32_t v = (uint32_t)rq->target_mod;
                if (bnd_u32_list_has(entry_mods, opts->entry_count, v)) entry_in_static_cycle = true;
                if (!entry_in_static_cycle && !cv[v]) { cv[v] = 1U; bfs[ct++] = v; }
              }
            }
          }
          free(cv);
        }
      }
      /* Promote eager modules into `__esmR` when:
       *  (a) the static graph contains any non-entry TLA dependency (so sibling static modules evaluate
       *      concurrently per ECMA-262 instead of deadlocking on a sequential `await`), OR
       *  (b) a non-entry TLA module is also statically imported by a lazy module (so TLA rejection
       *      propagates cleanly to both entry and awaiting lazy `import()`). */
      for (uint32_t em = 0; em < g->mod_count; em++) {
        if (!static_reach[em] || g->mods[em].is_cjs) continue;
        if (!entry_in_static_cycle && bnd_u32_list_has(entry_mods, opts->entry_count, em)) continue;
        if (!has_reachable_static_tla) {
          if (!g->mods[em].has_tla) continue;
          bool has_ext_imp = false;
          for (uint32_t s = 0; s < g->mods[em].stmt_count; s++) {
            if (g->mods[em].stmts[s].is_live &&
                (g->mods[em].stmts[s].kind == BND_STMT_IMPORT || g->mods[em].stmts[s].kind == BND_STMT_REEXPORT) &&
                g->mods[em].stmts[s].is_external_import) {
              has_ext_imp = true; break;
            }
          }
          if (has_ext_imp) continue;
          bool used_by_lazy = false;
          for (uint32_t lm = 0; lm < g->mod_count && !used_by_lazy; lm++) {
            if (!lazy_mods[lm]) continue;
            for (uint32_t r = 0; r < g->mods[lm].req_count; r++) {
              if (g->mods[lm].reqs[r].kind != BND_REQ_DYNAMIC_IMPORT &&
                  g->mods[lm].reqs[r].target_mod == (int32_t)em) {
                used_by_lazy = true; break;
              }
            }
          }
          if (!used_by_lazy) continue;
        }
        /* Check if `em` reaches an entry module (only needed when not already promoting entry) */
        bool reaches_entry = false;
        if (!entry_in_static_cycle) {
          uint8_t *cv = (uint8_t *)calloc(g->mod_count, 1U);
          if (cv) {
            uint32_t ch = 0, ct = 0;
            cv[em] = 1U; bfs[ct++] = em;
            while (ch < ct && !reaches_entry) {
              uint32_t u = bfs[ch++];
              for (uint32_t r = 0; r < g->mods[u].req_count; r++) {
                bnd_req_t *rq = &g->mods[u].reqs[r];
                if (rq->kind == BND_REQ_DYNAMIC_IMPORT || rq->target_mod < 0) continue;
                uint32_t v = (uint32_t)rq->target_mod;
                if (bnd_u32_list_has(entry_mods, opts->entry_count, v)) reaches_entry = true;
                if (!reaches_entry && !cv[v]) { cv[v] = 1U; bfs[ct++] = v; }
              }
            }
            free(cv);
          }
        }
        if (entry_in_static_cycle || !reaches_entry) {
          lazy_mods[em] = 1U;
          eager_eval_mods[em] = 1U;
          /* Hoist mutable exported bindings to chunk top-level `let` so static entry re-exports preserve live bindings:
           *  - `function` & `var` have no TDZ -> always hoist (`function` bound before `yield;`, Sol R3 #1 & #3).
           *  - `const` -> NEVER hoist (immutable; keeps reassignment TypeError & TDZ; re-exported after eval).
           *  - `let` (with or without initializer) & `class` -> uniformly hoist with `__esmR.tdz` sentinel;
           *    uninitialized `let` emits `= void 0`, `class` emits `C = (class C {...})`, and in-module reads
           *    go through `__esmR.g(...)` so live bindings and TDZ both hold unconditionally! */
          bnd_mod_t *emod = &g->mods[em];
          for (uint32_t s = 0; s < emod->stmt_count; s++) {
            const bnd_stmt_t *st = &emod->stmts[s];
            if (!st->is_live) continue;
            bool is_hoist_fn_or_cls_stmt = (st->kind == BND_STMT_EXPORT_DECL || st->kind == BND_STMT_DECL ||
                                            (st->kind == BND_STMT_EXPORT_DEFAULT && st->is_default_fn_or_class));
            if (is_hoist_fn_or_cls_stmt) {
              uint32_t fn_count = 0, cls_count = 0, total_decls = 0, target_di = 0;
              for (uint32_t di = 0; di < emod->decl_count; di++) {
                if (emod->decls[di].stmt_idx != s) continue;
                total_decls++;
                if (emod->decls[di].is_exported && emod->decls[di].name_start != UINT32_MAX) {
                  if (emod->decls[di].kind == BND_DECL_FUNCTION) { fn_count++; target_di = di; }
                  else if (emod->decls[di].kind == BND_DECL_CLASS) { cls_count++; target_di = di; }
                }
              }
              if (total_decls == 1U && (fn_count == 1U || cls_count == 1U)) {
                emod->decls[target_di].hoist_to_chunk_top = true;
                continue;
              }
            }
            if (st->kind != BND_STMT_EXPORT_DECL && st->kind != BND_STMT_DECL) continue;
            bool any_exp = false;
            bool all_hoistable = true;
            for (uint32_t di = 0; di < emod->decl_count; di++) {
              const bnd_decl_t *dc = &emod->decls[di];
              if (dc->stmt_idx != s) continue;
              if (dc->is_exported) any_exp = true;
              if (dc->name_start == UINT32_MAX || !bnd_hoist_list_kind_ok((uint32_t)dc->kind)) {
                all_hoistable = false; break;
              }
            }
            if (!any_exp || !all_hoistable) continue;
            for (uint32_t di = 0; di < emod->decl_count; di++) {
              if (emod->decls[di].stmt_idx == s) emod->decls[di].hoist_to_chunk_top = true;
            }
          }
          bnd_hoist_redeclarations(emod);
        }
      }
      free(static_reach);
      free(bfs);
    }
  }
  return true;
}

/* Rejects input for which no correct bundle can be written: a direct `eval` that would read something else than in
 * the source, and an `export *` whose names are known only at run time. */
static bool tmt_bundle_check_eval_and_stars(TmtBundleCtx *c) {
  const tmt_bnd_options_t *opts = c->opts;
  tmt_bnd_result_t *out = c->out;
  bnd_graph_t *g = &c->g;
  const bool splitting = c->splitting;
  const bnd_chunk_plan_t *cplans = c->cplans;
  const uint32_t cplan_count = c->cplan_count;
  const uint8_t *lazy_mods = c->lazy_mods;
  /* A direct `eval` must find every name it may read under its own spelling: fail rather than emit a bundle in
   * which it reads another binding, or none. */
  for (uint32_t mid = 0; mid < g->mod_count; mid++) {
    const bnd_mod_t *m = &g->mods[mid];
    if (!m->any_live || m->is_cjs || !m->has_direct_eval) continue;
    bool eval_oom = false;
    const char *lost = bnd_eval_lost_name(g, m, mid, lazy_mods, splitting, &eval_oom);
    const char *writable = (lost || eval_oom) ? NULL : bnd_eval_writable_import(g, m, mid);
    if (!lost && !eval_oom && !writable) continue;
    char err[1024];
    if (eval_oom) snprintf(err, sizeof(err), "Out of memory checking names read by direct eval");
    else if (writable) snprintf(err, sizeof(err),
                  "Module '%s' calls eval() directly, which may assign the import '%s', but in the bundle that import is "
                  "not read-only (only an imported `const` or namespace stays so), so the assignment would not throw; "
                  "use an indirect eval or pass the value explicitly", m->path, writable);
    else snprintf(err, sizeof(err),
                  "Module '%s' calls eval() directly, which may read '%s' by name, but the bundle cannot keep that name "
                  "for the binding (it is renamed, shared with another module, or read through a namespace); "
                  "use an indirect eval or pass the value explicitly", m->path, lost);
    out->error_message = bnd_strdup(err);
    return false;
  }

  /* A direct eval outside the functions of an ES module sees no `arguments`, and `this` is undefined. A script has no
   * such place: in a function the eval sees the function's `arguments`, and in an arrow function it sees the `this` of
   * the script (the global object). ES module code of a cjs bundle, and a module that is evaluated lazily, runs in a
   * function. An iife runs it in an arrow function, or in a function called without a receiver if the code itself
   * may read its top-level `this`. Fail if the eval is seen to read what its place gets wrong (b_note_top_eval). */
  for (uint32_t ci = 0; ci < cplan_count; ci++) {
    const bnd_chunk_plan_t *pc = &cplans[ci];
    const bool iife_fn = opts->format == TMT_BND_FMT_IIFE && bnd_chunk_may_use_top_this(g, pc);
    const bnd_mod_t *ev = NULL, *th = NULL;
    bool reads_arguments = false, ev_lazy = false;
    for (uint32_t i = 0; i < pc->mod_count && !ev; i++) {
      const bnd_mod_t *m = &g->mods[pc->mods[i]];
      if (m->is_cjs || !m->any_live || !m->has_top_direct_eval || !bnd_mod_is_known_esm(m)) continue;
      const bool lazy_fn = !splitting && lazy_mods && lazy_mods[pc->mods[i]];
      const bool in_fn = lazy_fn || iife_fn || opts->format == TMT_BND_FMT_CJS;
      const bool in_arrow = !in_fn && opts->format == TMT_BND_FMT_IIFE;
      if (in_fn && m->top_eval_reads_arguments) { ev = m; reads_arguments = true; ev_lazy = lazy_fn; }
      else if (in_arrow && m->top_eval_reads_this) ev = m;
    }
    if (!ev) continue;
    if (reads_arguments && iife_fn) {
      for (uint32_t i = 0; i < pc->mod_count && !th; i++) {
        const bnd_mod_t *m = &g->mods[pc->mods[i]];
        if (!m->is_cjs && m->any_live && m->may_use_top_this) th = m;
      }
    }
    char err[1536];
    if (th) snprintf(err, sizeof(err),
               "Module '%.500s' calls eval() directly, and module '%.500s' may read `this` at its top level: the iife format "
               "then runs ES module code in a function called without a receiver, whose `arguments` the eval would see "
               "(an ES module has none); use an indirect eval, or the esm format",
               ev->path ? ev->path : "<unknown>", th->path ? th->path : "<unknown>");
    else if (reads_arguments && ev_lazy) snprintf(err, sizeof(err),
               "Module '%.500s' calls eval() directly outside its functions, and the code reads `arguments`: a module "
               "loaded with import() runs in a function unless the bundle is split, and the eval would see the `arguments` "
               "of that function (an ES module has none); use an indirect eval, or the esm format with splitting",
               ev->path ? ev->path : "<unknown>");
    else if (reads_arguments) snprintf(err, sizeof(err),
               "Module '%.500s' calls eval() directly outside its functions, and the code reads `arguments`: here the "
               "bundle runs ES module code in a function, whose `arguments` the eval would see (an ES module has none); "
               "use an indirect eval, or the esm format",
               ev->path ? ev->path : "<unknown>");
    else snprintf(err, sizeof(err),
               "Module '%.500s' calls eval() directly outside its functions, and the code reads `this`: the iife format "
               "runs ES module code in an arrow function, where the eval would see the `this` of the script (an ES module "
               "has undefined); write `undefined`, or use the esm or cjs format", ev->path ? ev->path : "<unknown>");
    out->error_message = bnd_strdup(err);
    return false;
  }

  /* An esm entry lists its names in `export { ... }`: it lists the names Node detects in the source of a CommonJS module
   * under `export *` (Node does not read the keys at run time either). Fail only where Node reads names the bundle
   * cannot know before the module runs. */
  if (opts->format == TMT_BND_FMT_ESM) {
    for (uint32_t ci = 0; ci < cplan_count; ci++) {
      int32_t em = cplans[ci].entry_mod;
      if (em < 0 || g->mods[em].is_cjs || !g->mods[em].has_int_cjs_star) continue;
      bnd_cstar_ctx_t cs;
      bool cs_ok = bnd_cstar_ctx_init(&cs, g);
      if (cs_ok) (void)bnd_cstar_names(&cs, (uint32_t)em);
      char err[1536];
      bool fail = true;
      if (!cs_ok || cs.oom) {
        snprintf(err, sizeof(err), "Out of memory reading the names of CommonJS modules under export *");
      } else if (cs.hard_reason) {
        const bnd_mod_t *via = cs.hard_via >= 0 ? &g->mods[cs.hard_via] : &g->mods[em];
        snprintf(err, sizeof(err),
                 "Module '%.500s' re-exports the names of CommonJS module '%.500s' with export *, but they cannot be determined "
                 "before it runs (%s), so the esm format cannot list them; use the cjs or iife format, or export the names one by one",
                 via->path ? via->path : "<unknown>", g->mods[cs.hard_mod].path ? g->mods[cs.hard_mod].path : "<unknown>", cs.hard_reason);
      } else {
        fail = false;
      }
      bnd_cstar_ctx_free(&cs);
      if (!fail) continue;
      out->error_message = bnd_strdup(err);
      return false;
    }
  }
  return true;
}

/* Stage 5b: Parallel Module Emit across all worker threads! Computes first, on this thread, what the workers share. */
static bool tmt_bundle_emit_modules(TmtBundleCtx *c) {
  const tmt_bnd_options_t *opts = c->opts;
  tmt_bnd_result_t *out = c->out;
  bnd_graph_t *g = &c->g;
  ext_exp_cache_t *ext_cache = &c->ext_cache;
  const bool splitting = c->splitting;
  bnd_chunk_plan_t *cplans = c->cplans;
  const uint32_t cplan_count = c->cplan_count;
  int32_t *mod_to_chunk = c->mod_to_chunk;
  int32_t *stub_of_mod = mod_to_chunk + g->mod_count;
  const uint8_t *lazy_mods = c->lazy_mods;
  const char **chunk_names = (const char **)malloc((size_t)(cplan_count ? cplan_count : 1U) * sizeof(const char *));
  if (!chunk_names) {
    out->error_message = bnd_strdup("Out of memory allocating chunk names");
    return false;
  }
  for (uint32_t ci = 0; ci < cplan_count; ci++) chunk_names[ci] = cplans[ci].file_name;
  c->hoist_split_ext = (splitting && opts->format == TMT_BND_FMT_ESM);
  int32_t *facade_of_mod = mod_to_chunk + 2U * (size_t)g->mod_count;
  for (uint32_t m = 0; m < g->mod_count; m++) facade_of_mod[m] = -1;
  for (uint32_t ci = 0; ci < cplan_count; ci++) {
    int32_t em = cplans[ci].entry_mod;
    if (em >= 0 && g->mods[em].is_cjs && mod_to_chunk[em] != (int32_t)ci) facade_of_mod[em] = (int32_t)ci;
  }
  if (splitting && !bnd_precompute_aux_ns_names(g, ext_cache, mod_to_chunk, cplans, cplan_count)) {
    free(chunk_names);
    out->error_message = bnd_strdup("Out of memory computing auxiliary namespace export names");
    return false;
  }
  if (!bnd_precompute_cjs_snap_needed(g, mod_to_chunk, lazy_mods)) {
    free(chunk_names);
    out->error_message = bnd_strdup("Out of memory during emit preparation");
    return false;
  }
  char args_read[40];
  snprintf(c->args_helper, sizeof(c->args_helper), "__args_m%u", g->mods[0].runtime_name_id);
  snprintf(args_read, sizeof(args_read), "(%s())", c->args_helper);
  const bool pre_hoisted_eager_cjs = !splitting && bnd_any_set(c->eager_eval_mods, g->mod_count);
  emit_ctx_t ectx = { g, chunk_names, mod_to_chunk, splitting, lazy_mods, (opts->flags & TMT_BND_OPT_SOURCEMAP) != 0, c->hoist_split_ext, facade_of_mod, opts->format == TMT_BND_FMT_CJS, cplans, c->val_helper_name, c->write_trap_name, c->ext_snap_name, stub_of_mod, args_read, c->args_helper,
                      opts->format == TMT_BND_FMT_CJS || opts->format == TMT_BND_FMT_IIFE, cplan_count, pre_hoisted_eager_cjs };
  /* Precompute multi-external `export *` same_keys on the main thread before spawning parallel workers
   * so `emit_module_worker` never mutates `ext_cache` concurrently. */
  for (uint32_t mid = 0; mid < g->mod_count; mid++) {
    bnd_mod_t *mm = &g->mods[mid];
    if (mm->is_cjs || !mm->has_ext_star) continue;
    bool has_ms = false;
    for (uint32_t d = 0; d < mm->decl_count; d++) {
      if (mm->decls[d].ext_multi_star && mm->decls[d].canonical_name) { has_ms = true; break; }
    }
    if (!has_ms) continue;
    tmt_min_buf_t sk;
    tmt_min_buf_init(&sk);
    emit_ext_star_same_keys(&sk, g, mid, ext_cache);
    if (!sk.oom && sk.len > 0U) {
      mm->ext_star_same_keys_js = (char *)malloc(sk.len + 1U);
      if (mm->ext_star_same_keys_js) {
        memcpy(mm->ext_star_same_keys_js, sk.data, sk.len);
        mm->ext_star_same_keys_js[sk.len] = '\0';
      }
    }
    tmt_min_buf_free(&sk);
  }
  /* Precompute canonical external namespace keys for CJS output so subpath aliases resolving to the same
   * file (e.g. `pkg-a` and `pkg-a/alias` -> `i.cjs`) share one `__esmNS.l`/`__esmNS.x` identity without leaking paths. */
  if (opts->format == TMT_BND_FMT_CJS) {
    typedef struct { char *path; char *spec; } bnd_ext_canon_t;
    bnd_ext_canon_t *canon = NULL;
    uint32_t canon_cnt = 0U, canon_cap = 0U;
    bool canon_oom = false;
    for (uint32_t mid = 0; mid < g->mod_count && !canon_oom; mid++) {
      bnd_mod_t *mm = &g->mods[mid];
      if (!mm->any_live) continue;
      for (uint32_t ri = 0; ri < mm->req_count; ri++) {
        bnd_req_t *rq = &mm->reqs[ri];
        if (!rq->is_external || !rq->specifier) continue;
        if (rq->kind != BND_REQ_IMPORT && rq->kind != BND_REQ_REEXPORT) continue;
        bool env_cond = false;
        char *rp = resolver_resolve_path(&g->resolver, mm->path, rq->specifier, true, NULL, &env_cond);
        if (!rp || env_cond) { free(rp); continue; }
        const char *found = NULL;
        for (uint32_t ci2 = 0; ci2 < canon_cnt; ci2++) {
          if (strcmp(canon[ci2].path, rp) == 0) { found = canon[ci2].spec; break; }
        }
        if (found) {
          rq->ext_ns_canon_spec = bnd_strdup(found);
          free(rp);
        } else {
          if (canon_cnt == canon_cap) {
            uint32_t ncap = bnd_grow_cap(canon_cap, 16U);
            bnd_ext_canon_t *nc = (bnd_ext_canon_t *)realloc(canon, (size_t)ncap * sizeof(bnd_ext_canon_t));
            if (!nc) { free(rp); canon_oom = true; break; }
            canon = nc;
            canon_cap = ncap;
          }
          char *sp_copy = bnd_strdup(rq->specifier);
          if (!sp_copy) { free(rp); canon_oom = true; break; }
          canon[canon_cnt].path = rp;
          canon[canon_cnt].spec = sp_copy;
          rq->ext_ns_canon_spec = bnd_strdup(rq->specifier);
          canon_cnt++;
        }
      }
    }
    for (uint32_t ci2 = 0; ci2 < canon_cnt; ci2++) { free(canon[ci2].path); free(canon[ci2].spec); }
    free(canon);
  }
  run_parallel_range(0, g->mod_count, c->conc, emit_module_worker, &ectx);
  free(chunk_names);

  /* Aggregate worker emit failures / OOM (Astra P1) */
  for (uint32_t mid = 0; mid < g->mod_count; mid++) {
    if (g->mods[mid].emit_failed || g->mods[mid].emitted.oom) {
      const char *perr = g->mods[mid].parse_error;
      const char *mpath = g->mods[mid].path ? g->mods[mid].path : "";
      if (perr && mpath[0]) {
        size_t need = strlen(mpath) + strlen(perr) + 4U;
        char *msg = (char *)malloc(need);
        if (msg) {
          snprintf(msg, need, "%s: %s", mpath, perr);
          out->error_message = msg;
        } else {
          out->error_message = bnd_strdup(perr);
        }
      } else {
        out->error_message = bnd_strdup(perr ? perr : "Out of memory during parallel module emit");
      }
      return false;
    }
  }
  return true;
}

/* Stage 5c: Assemble Final Chunks (Cross-Chunk Imports/Exports, Format Wrappers, Inline Minify, SourceMap)
 * This step makes the chunk table and finds the namespace objects that chunks share. */
static bool tmt_bundle_mark_split_namespaces(TmtBundleCtx *c) {
  tmt_bnd_result_t *out = c->out;
  bnd_graph_t *g = &c->g;
  const bool splitting = c->splitting;
  const bnd_chunk_plan_t *cplans = c->cplans;
  const uint32_t cplan_count = c->cplan_count;
  const int32_t *mod_to_chunk = c->mod_to_chunk;
  out->chunks = (tmt_bnd_chunk_t *)calloc(cplan_count ? cplan_count : 1U, sizeof(tmt_bnd_chunk_t));
  if (!out->chunks) {
    out->error_message = bnd_strdup("Out of memory assembling chunks");
    return false;
  }
  out->chunk_count = cplan_count;
  out->total_modules = g->mod_count;
  for (uint32_t m = 0; m < g->mod_count; m++) if (g->mods[m].any_live) out->live_modules++;

  /* Precompute cross-chunk shared namespace ownership for `splitting: true` so every module's
   * Module Namespace Exotic Object (`__get_ns_m<tm>()`) is cached ONCE in its owning chunk and
   * imported by consumers, guaranteeing `a.ns === b.ns` and `a.ns.nested === b.ns.nested`!
   * When `tm` is the ESM entry module of its chunk (`cplans[tc].entry_mod == tm`), consumers use
   * native `import * as __ns_ext_m<tm> from './<chunk>'` so `ns === await import(...)` holds
   * and the entry chunk never leaks internal `__get_ns_m<tm>` exports! */
  if (splitting && g->mod_count > 0) {
    uint8_t *split_ns_owner = c->split_ns_owner = (uint8_t *)calloc(g->mod_count, 1U);
    uint8_t *split_ns_cross = c->split_ns_cross = (uint8_t *)calloc(g->mod_count, 1U);
    uint8_t *split_ns_eager_exp = c->split_ns_eager_exp = (uint8_t *)calloc(g->mod_count, 1U);
    uint8_t *psv = (uint8_t *)calloc(g->mod_count, 1U);
    uint8_t *prv = (uint8_t *)calloc(g->mod_count, 1U);
    uint32_t *pwq = (uint32_t *)malloc((size_t)g->mod_count * sizeof(uint32_t));
    bool ns_pre_oom = (!split_ns_owner || !split_ns_cross || !split_ns_eager_exp || !psv || !prv || !pwq);
    if (!ns_pre_oom) {
      uint32_t pwlen = 0, pwi = 0;
      #define MARK_SPLIT_NS(tmid, consumer_chunk, eager_val) do { \
        int32_t _tm = (int32_t)(tmid); \
        int32_t _tc = (_tm >= 0) ? mod_to_chunk[_tm] : -1; \
        if (_tc >= 0) { \
          bool _has_own_ns_prop = false; \
          for (uint32_t _di = 0; _di < g->mods[_tm].decl_count; _di++) { \
            if ((g->mods[_tm].decls[_di].from_ns_prop || g->mods[_tm].decls[_di].ext_needs_ns_check) && g->mods[_tm].decls[_di].canonical_name) { _has_own_ns_prop = true; break; } \
          } \
          bool _is_entry_chunk = (cplans[_tc].entry_mod == _tm && !g->mods[_tm].is_cjs && !g->mods[_tm].has_int_cjs_star && !_has_own_ns_prop); \
          if (!_is_entry_chunk) { \
            if (!split_ns_owner[_tm]) { split_ns_owner[_tm] = 1U; pwq[pwlen++] = (uint32_t)_tm; } \
            if (_tc != (consumer_chunk)) { split_ns_cross[_tm] = 1U; if (eager_val) split_ns_eager_exp[_tm] = 1U; } \
          } \
        } \
      } while (0)
      for (uint32_t mid = 0; mid < g->mod_count && !ns_pre_oom; mid++) {
        bnd_mod_t *m = &g->mods[mid];
        int32_t mc = mod_to_chunk[mid];
        if (mc < 0) continue;
        for (uint32_t ii = 0; ii < m->import_count; ii++) {
          if (m->imports[ii].is_namespace && !m->imports[ii].ns_direct_only) {
            int32_t tm = (m->imports[ii].origin_mod >= 0) ? m->imports[ii].origin_mod : m->reqs[m->imports[ii].req_idx].target_mod;
            MARK_SPLIT_NS(tm, mc, 0);
          }
          if (m->imports[ii].needs_ns_check) {
            int32_t tm = m->reqs[m->imports[ii].req_idx].target_mod;
            if (tm >= 0) MARK_SPLIT_NS(tm, mc, 0);
          }
        }
        for (uint32_t ei = 0; ei < m->export_count; ei++) {
          if (m->exports[ei].needs_ns_check && m->exports[ei].reexport_req >= 0) {
            int32_t tm = m->reqs[m->exports[ei].reexport_req].target_mod;
            if (tm >= 0) MARK_SPLIT_NS(tm, mc, 0);
          }
        }
        for (uint32_t ri = 0; ri < m->req_count; ri++) {
          if (m->reqs[ri].kind == BND_REQ_DYNAMIC_IMPORT && m->reqs[ri].target_mod >= 0 &&
              (g->mods[m->reqs[ri].target_mod].is_cjs || g->mods[m->reqs[ri].target_mod].has_int_cjs_star)) {
            MARK_SPLIT_NS(m->reqs[ri].target_mod, -1, 0);
          } else if (m->is_cjs && m->reqs[ri].kind == BND_REQ_REQUIRE && m->reqs[ri].target_mod >= 0 &&
                     !g->mods[m->reqs[ri].target_mod].is_cjs) {
            MARK_SPLIT_NS(m->reqs[ri].target_mod, mc, 0);
          }
        }
        if (!m->is_cjs && (m->resolved_exports_ready || m->export_count > 0)) {
          if (!ensure_resolved_exports(g, mid, psv, prv)) { ns_pre_oom = true; break; }
          for (uint32_t k = 0; k < m->resolved_export_count; k++) {
            if (m->resolved_exports[k].decl_idx < 0 && m->resolved_exports[k].mod_id >= 0) {
              MARK_SPLIT_NS(m->resolved_exports[k].mod_id, mc, 1);
            }
          }
        }
      }
      /* Also check every chunk's `entry_mod` against `ci` (handles cyclic multi-entry where entry_mod lives in another chunk — Sol R2 #5!) */
      for (uint32_t eci = 0; eci < cplan_count && !ns_pre_oom; eci++) {
        int32_t emid = cplans[eci].entry_mod;
        if (emid < 0 || g->mods[emid].is_cjs) continue;
        if (!ensure_resolved_exports(g, (uint32_t)emid, psv, prv)) { ns_pre_oom = true; break; }
        for (uint32_t k = 0; k < g->mods[emid].resolved_export_count; k++) {
          if (g->mods[emid].resolved_exports[k].decl_idx < 0 && g->mods[emid].resolved_exports[k].mod_id >= 0) {
            MARK_SPLIT_NS(g->mods[emid].resolved_exports[k].mod_id, (int32_t)eci, 1);
          }
        }
      }
      while (pwi < pwlen && !ns_pre_oom) {
        uint32_t cur = pwq[pwi++];
        int32_t cc = mod_to_chunk[cur];
        if (!g->mods[cur].is_cjs) {
          if (!ensure_resolved_exports(g, cur, psv, prv)) { ns_pre_oom = true; break; }
          for (uint32_t k = 0; k < g->mods[cur].resolved_export_count; k++) {
            if (g->mods[cur].resolved_exports[k].decl_idx < 0 && g->mods[cur].resolved_exports[k].mod_id >= 0) {
              MARK_SPLIT_NS(g->mods[cur].resolved_exports[k].mod_id, cc, 1);
            }
          }
        }
      }
      #undef MARK_SPLIT_NS
    }
    free(pwq); free(psv); free(prv);
    if (ns_pre_oom) {
      tmt_bnd_result_free(out);
      out->error_message = bnd_strdup("Out of memory precomputing split namespace ownership");
      return false;
    }
  }

  return true;
}

/* Appends one entry to the line table of the chunk's source map. A failed allocation sets `cc->sm_oom`. */
static void bnd_chunk_push_line(TmtChunkCtx *cc, sm_line_map_t line) {
  TmtChunkText *t = &cc->text;
  if (t->line_count >= t->line_cap) {
    uint32_t nc = bnd_grow_cap(t->line_cap, 256U);
    sm_line_map_t *na = (sm_line_map_t *)realloc(t->lines, (size_t)nc * sizeof(sm_line_map_t));
    if (!na) { cc->sm_oom = true; return; }
    t->lines = na;
    t->line_cap = nc;
  }
  t->lines[t->line_count++] = line;
}

/* Records the lines written since the last call: from line `orig_l` on of module `src_i` of the chunk, or lines
 * without a source when `src_i` is negative. */
static void bnd_chunk_sync_lines(TmtChunkCtx *cc, int32_t src_i, uint32_t orig_l) {
  if (!cc->want_sm || cc->sm_oom) return;
  const tmt_min_buf_t *buf = &cc->text.buf;
  uint32_t cur_l = orig_l;
  size_t p = cc->text.cursor;
  while (p < buf->len) {
    size_t nl = bnd_newline_len(buf->data, buf->len, p);
    if (nl == 0U) { p++; continue; }
    p += nl;
    bnd_chunk_push_line(cc, (sm_line_map_t){ src_i, (int32_t)cur_l, 0, -1 });
    if (cc->sm_oom) break;
    if (src_i >= 0) cur_l++;
  }
  cc->text.cursor = buf->len;
}

/* Appends the emitted code of `m`, module `i` of the chunk, with its source map lines. */
static void bnd_chunk_append_module(TmtChunkCtx *cc, const bnd_mod_t *m, uint32_t i) {
  tmt_min_buf_t *buf = &cc->text.buf;
  const uint8_t *ed = m->emitted.data;
  const size_t el = m->emitted.len;
  const bool map_lines = cc->want_sm && !cc->sm_oom;
  if (m->is_cjs && map_lines) {
    /* The one-line header and the footer `\n});\n` (5 bytes) of the wrapper have no source (`-1`), so line 1 of the
     * CommonJS source maps to its own line 1. */
    size_t hdr_end = bnd_line_end(ed, el);
    size_t body_end = bnd_cjs_body_end(ed, el, hdr_end);
    tmt_min_buf_append(buf, ed, hdr_end);
    bnd_chunk_sync_lines(cc, -1, 0);
    if (body_end > hdr_end) {
      tmt_min_buf_append(buf, ed + hdr_end, body_end - hdr_end);
      bnd_chunk_sync_lines(cc, (int32_t)i, 0);
    }
    if (el > body_end) {
      tmt_min_buf_append(buf, ed + body_end, el - body_end);
      bnd_chunk_sync_lines(cc, -1, 0);
    }
    return;
  }
  tmt_min_buf_append(buf, ed, el);
  if (map_lines && m->emitted_line_count > 0) {
    for (uint32_t li = 0; li < m->emitted_line_count && !cc->sm_oom; li++) {
      bnd_chunk_push_line(cc, (sm_line_map_t){ (int32_t)i, (int32_t)m->emitted_orig_lines[li],
                                               (int32_t)m->emitted_orig_cols[li], (int32_t)li });
    }
    cc->text.cursor = buf->len;
  } else {
    bnd_chunk_sync_lines(cc, (int32_t)i, 0);
  }
}

/* Names the chunk, decides how its code is wrapped, and opens the wrapper of an iife. Writes a stub chunk whole. */
static bool tmt_chunk_begin(TmtBundleCtx *c, TmtChunkCtx *cc) {
    const tmt_bnd_options_t *opts = c->opts;
    tmt_bnd_result_t *out = c->out;
    const bnd_graph_t *g = &c->g;
    const bnd_chunk_plan_t *cp = cc->cp;
    const bnd_chunk_plan_t *cplans = c->cplans;
    const uint8_t *split_ns_cross = c->split_ns_cross;
    tmt_bnd_chunk_t *ch = cc->ch;
    tmt_min_buf_t *buf = &cc->text.buf;
    ch->file_name = bnd_strdup(cp->file_name);
    ch->entry_point = (cp->entry_mod >= 0) ? bnd_strdup(g->mods[cp->entry_mod].path) : NULL;
    if (!ch->file_name || (cp->entry_mod >= 0 && !ch->entry_point)) {
      tmt_bnd_result_free(out);
      out->error_message = bnd_strdup("Out of memory assembling chunk");
      return false;
    }
    ch->is_entry = cp->is_entry;
    ch->is_dynamic_entry = cp->is_dynamic;

    bool need_cjs_helper = false;
    for (uint32_t i = 0; i < cp->mod_count && !need_cjs_helper; i++) {
      const bnd_mod_t *cm = &g->mods[cp->mods[i]];
      if (cm->is_cjs || cm->has_int_cjs_star) { need_cjs_helper = true; break; }
      for (uint32_t r = 0; r < cm->req_count; r++) {
        if (cm->reqs[r].target_mod >= 0 && g->mods[cm->reqs[r].target_mod].is_cjs) {
          need_cjs_helper = true;
          break;
        }
      }
      if (!need_cjs_helper && opts->format == TMT_BND_FMT_CJS) {
        for (uint32_t ii = 0; ii < cm->import_count; ii++) {
          if (cm->imports[ii].is_namespace && cm->imports[ii].req_idx < cm->req_count &&
              cm->reqs[cm->imports[ii].req_idx].is_external) {
            need_cjs_helper = true;
            break;
          }
        }
      }
    }

    cc->need_cjs_helper = need_cjs_helper;
    const bool wrap_cjs_esm_strict = (opts->format == TMT_BND_FMT_CJS && !(cp->entry_mod >= 0 && g->mods[cp->entry_mod].is_cjs));
    /* ES module code is strict and its top-level `this` is undefined, while CommonJS code keeps its own mode
     * and `this`. A cjs or iife bundle therefore keeps the CommonJS wrappers outside, and runs the ES module
     * code in a strict function called without a receiver. The same layout as `wrap_cjs_esm_strict`, which
     * also routes external imports through `require`; this one only adds the strict function.
     * `esm_strict_directive`: a chunk whose code comes only from files that are not known to be ES modules
     * (plain scripts) stays sloppy, as Node would run such a file. */
    bool esm_strict_directive = false;
    bool chunk_has_cjs = false;
    for (uint32_t i = 0; i < cp->mod_count; i++) {
      if (g->mods[cp->mods[i]].uses_args_helper) cc->need_args_helper = true;
      if (opts->format == TMT_BND_FMT_CJS || opts->format == TMT_BND_FMT_IIFE) {
        const bnd_mod_t *sm = &g->mods[cp->mods[i]];
        if (sm->is_cjs) chunk_has_cjs = true;
        else if (!c->lazy_mods[cp->mods[i]] && bnd_mod_is_known_esm(sm)) esm_strict_directive = true;
      }
    }
    /* Without CommonJS code, the iife function itself is the strict function. Every name of the bundle then
     * stays in one function scope, as it was before the strict function existed. */
    bool iife_is_strict = opts->format == TMT_BND_FMT_IIFE && esm_strict_directive && !chunk_has_cjs;
    cc->wrap_cjs_esm_strict = wrap_cjs_esm_strict;
    cc->wrap_esm_strict = wrap_cjs_esm_strict || (esm_strict_directive && !iife_is_strict);
    cc->esm_strict_directive = esm_strict_directive;
    /* The strict function of an iife is an arrow, which has no `arguments` that a direct eval could read, unless ES
     * module code may read its top-level `this`: an arrow would pass the script's `this` (the global object) where
     * an ES module has undefined, so a function called without a receiver is used (bnd_iife_this_eval_conflict). */
    const bool iife_strict_fn = opts->format == TMT_BND_FMT_IIFE && bnd_chunk_may_use_top_this(g, cp);
    cc->iife_strict_fn = iife_strict_fn;
    if (opts->format == TMT_BND_FMT_IIFE) {
      if (opts->global_name && opts->global_name[0]) bnd_emit_global_name_prefix(buf, opts->global_name);
      buf_cstr(buf, iife_is_strict && iife_strict_fn ? "(function(" : "((");
      if (cc->need_args_helper) buf_cstr(buf, c->args_helper);
      buf_cstr(buf, iife_is_strict ? (iife_strict_fn ? ") {\n\"use strict\";\n" : ") => {\n\"use strict\";\n") : ") => {\n");
    }

    bnd_chunk_sync_lines(cc, -1, 0);

    if (c->splitting && g->mod_count > 0U) {
      cc->stub_ns_imported = (uint8_t *)calloc(g->mod_count, 1U);
      if (!cc->stub_ns_imported) {
        tmt_bnd_result_free(out);
        out->error_message = bnd_strdup("Out of memory assembling chunk");
        return false;
      }
    }

    /* Dedicated eager-CJS stub chunk: executes shared CJS in exact importer source order
     * and exports `__cjs_exp_mK` (plus `__ns_exp_mK` for cyclic namespace re-exports)
     * without reading any user-named properties on behalf of other entries. */
    if (cp->stub_cjs_mod_plus1 != 0U) {
      uint32_t smid = cp->stub_cjs_mod_plus1 - 1U;
      int32_t stc = c->mod_to_chunk[smid];
      if (stc >= 0 && (uint32_t)stc < c->cplan_count) {
        bool exp_ns = (split_ns_cross && split_ns_cross[smid]);
        char sbuf[192];
        int sl = exp_ns
          ? snprintf(sbuf, sizeof(sbuf), "import { __require_m%u, %s } from './", g->mods[smid].runtime_name_id, g->mods[smid].aux_ns_get_name)
          : snprintf(sbuf, sizeof(sbuf), "import { __require_m%u } from './", g->mods[smid].runtime_name_id);
        if (sl > 0 && (size_t)sl < sizeof(sbuf)) tmt_min_buf_append(buf, (const uint8_t *)sbuf, (size_t)sl);
        BND_CHUNK_TEXT(buf, cplans[stc].file_name);
        sl = snprintf(sbuf, sizeof(sbuf), "';\n__require_m%u(4);\nexport const __cjs_exp_m%u = __require_m%u;\n", g->mods[smid].runtime_name_id, g->mods[smid].runtime_name_id, g->mods[smid].runtime_name_id);
        if (sl > 0 && (size_t)sl < sizeof(sbuf)) tmt_min_buf_append(buf, (const uint8_t *)sbuf, (size_t)sl);
        if (exp_ns) {
          sl = snprintf(sbuf, sizeof(sbuf), "export { %s };\n", g->mods[smid].aux_ns_get_name);
          if (sl > 0 && (size_t)sl < sizeof(sbuf)) tmt_min_buf_append(buf, (const uint8_t *)sbuf, (size_t)sl);
        }
        bnd_chunk_sync_lines(cc, -1, 0);
      }
    }
    return true;
}

/* Cross-chunk + external static imports in exact DFS pre-order from chunk entry
 * (respecting exact source import order across both external and internal cross-chunk edges!).
 * The CommonJS bindings of a stub chunk come through a helper chunk of their own, added to `c->extra_chunks`. */
static bool tmt_chunk_link_imports(TmtBundleCtx *c, TmtChunkCtx *cc) {
    const tmt_bnd_options_t *opts = c->opts;
    tmt_bnd_result_t *out = c->out;
    bnd_graph_t *g = &c->g;
    const bool splitting = c->splitting;
    const uint32_t ci = cc->ci;
    const bnd_chunk_plan_t *cp = cc->cp;
    const bnd_chunk_plan_t *cplans = c->cplans;
    const uint32_t cplan_count = c->cplan_count;
    const int32_t *mod_to_chunk = c->mod_to_chunk;
    const int32_t *stub_of_mod = mod_to_chunk + g->mod_count;
    const bool hoist_split_ext = c->hoist_split_ext;
    const uint8_t *split_ns_owner = c->split_ns_owner;
    const uint8_t *split_ns_cross = c->split_ns_cross;
    const uint8_t *split_ns_eager_exp = c->split_ns_eager_exp;
    const bool want_sm = cc->want_sm;
    uint8_t *stub_ns_imported = cc->stub_ns_imported;
    tmt_min_buf_t *buf = &cc->text.buf;
    bool link_oom = false;
    char *link_err = NULL; /* the cause, when it is not out of memory */
    if (splitting && (cplan_count > 1U || hoist_split_ext)) {
      /* The ordered list comes from the same routine the order planner verified (bundler-split-order.h) */
      bnd_split_imp_list_t ord_list = { NULL, 0, 0 };
      bnd_split_scratch_t ord_sc;
      if (!bnd_split_scratch_init(&ord_sc, g->mod_count, cplan_count) ||
          !bnd_split_collect_imports(g, cplans, mod_to_chunk, stub_of_mod, ci, hoist_split_ext, &ord_sc, &ord_list)) {
        link_oom = true;
      } else {
        /* Safety net: emit any live external import statements in unvisited modules of this chunk */
        if (hoist_split_ext) {
          for (uint32_t i = 0; i < cp->mod_count && !link_oom; i++) {
            uint32_t cmid = cp->mods[i];
            if (ord_sc.m_stamp[cmid] == ord_sc.stamp) continue;
            bnd_mod_t *cm = &g->mods[cmid];
            for (uint32_t s = 0; s < cm->stmt_count && !link_oom; s++) {
              if (cm->stmts[s].is_live && cm->stmts[s].kind == BND_STMT_IMPORT && cm->stmts[s].is_external_import) {
                if (!bnd_split_imp_push(&ord_list, 1U, cmid, s, 0U)) link_oom = true;
              }
            }
            for (uint32_t r = 0; r < cm->req_count && !link_oom; r++) {
              const bnd_req_t *rq = &cm->reqs[r];
              if ((rq->kind == BND_REQ_IMPORT || rq->kind == BND_REQ_REEXPORT) && rq->target_mod >= 0 && stub_of_mod[rq->target_mod] >= 0 &&
                  mod_to_chunk[rq->target_mod] != (int32_t)ci && bnd_cjs_import_needs_stub(g, cm, r)) {
                uint32_t sci = (uint32_t)stub_of_mod[rq->target_mod];
                if (ord_sc.c_stamp[sci] != ord_sc.stamp) {
                  ord_sc.c_stamp[sci] = ord_sc.stamp;
                  if (!bnd_split_imp_push(&ord_list, 0U, sci, 0U, 0U)) link_oom = true;
                }
              }
            }
          }
        }
        /* Chunks that are only linked (bindings / `require()` wrappers), never statically entered from here */
        for (uint32_t oci = 0; oci < cplan_count && !link_oom; oci++) {
          if (ord_sc.c_stamp[oci] == ord_sc.stamp || cplans[oci].stub_cjs_mod_plus1 != 0U) continue;
          if (!bnd_split_imp_push(&ord_list, 0U, oci, 0U, 0U)) link_oom = true;
        }
      }
      bnd_split_scratch_free(&ord_sc);
      bnd_split_imp_t *ord_items = ord_list.items;
      uint32_t ord_len = ord_list.len;
      for (uint32_t oi = 0; oi < ord_len && !link_oom; oi++) {
        if (ord_items[oi].kind == 1U) {
          const bnd_mod_t *em = &g->mods[ord_items[oi].id];
          const bnd_stmt_t *est = &em->stmts[ord_items[oi].idx];
          emit_external_import_stmt_esm(buf, em, est);
          if (want_sm && !cc->sm_oom) {
            uint32_t mi = bnd_u32_index(cp->mods, cp->mod_count, ord_items[oi].id);
            uint32_t sp_tmp = 0, sl_tmp = 0, sc_tmp = 0;
            if (em->js) mod_js_off_to_orig_lc(em, est->start, &sp_tmp, &sl_tmp, &sc_tmp);
            bnd_chunk_sync_lines(cc, mi < cp->mod_count ? (int32_t)mi : -1, sl_tmp);
          }
          continue;
        }
        if (ord_items[oi].kind == 2U) {
          const bnd_mod_t *em = &g->mods[ord_items[oi].id];
          emit_external_reexport_stmt(buf, em, ord_items[oi].id, ord_items[oi].idx);
          bnd_chunk_sync_lines(cc, -1, 0);
          continue;
        }
        uint32_t oci = ord_items[oi].id;
        if (oci == ci) continue;
        if (cplans[oci].stub_cjs_mod_plus1 != 0U) {
          uint32_t smid = cplans[oci].stub_cjs_mod_plus1 - 1U;
          bool need_stub_ns = false;
          if (split_ns_cross && split_ns_cross[smid] && cp->entry_mod >= 0 && !g->mods[cp->entry_mod].is_cjs) {
            const bnd_mod_t *eem = &g->mods[cp->entry_mod];
            for (uint32_t k = 0; k < eem->resolved_export_count; k++) {
              if (eem->resolved_exports[k].decl_idx < 0 && eem->resolved_exports[k].mod_id == (int32_t)smid) {
                need_stub_ns = true;
                if (stub_ns_imported) stub_ns_imported[smid] = 1U;
                break;
              }
            }
          }
          /* Collect ONLY this chunk's own position-sensitive named/default/namespace CJS imports & re-exports targeting `smid`.
           * Emit them in a per-(chunk, smid) helper chunk importing the shared stub so other entries
           * sharing `smid` never evaluate this chunk's re-export getters, while cyclic imports in this chunk
           * observe live initialized bindings at the exact source import slot. */
          tmt_min_buf_t reexp_specs;
          tmt_min_buf_t reexp_body;
          tmt_min_buf_init(&reexp_specs);
          tmt_min_buf_init(&reexp_body);
          bool has_named_reexp = false;
          bool need_imp_ns_getter = false;
          uint32_t stub_sm_lines = 0U;
          for (uint32_t mi = 0; mi < cp->mod_count && !link_oom; mi++) {
            const bnd_mod_t *cm = &g->mods[cp->mods[mi]];
            uint8_t *cm_imp_live = cm->import_count ? bnd_build_mod_imp_live(cm) : NULL;
            if (cm->import_count && !cm_imp_live) { link_oom = true; break; }
            for (uint32_t ii = 0; ii < cm->import_count; ii++) {
              const bnd_import_binding_t *ib = &cm->imports[ii];
              if (ib->req_idx >= cm->req_count || cm->reqs[ib->req_idx].target_mod != (int32_t)smid) continue;
              if (!bnd_cjs_import_needs_stub(g, cm, ib->req_idx)) continue;
              if (ib->is_namespace) {
                if (ib->ns_direct_only || ib->origin_mod >= 0 || !bnd_ns_import_read(cm, cm_imp_live, ii)) continue;
                need_imp_ns_getter = true;
                if (reexp_specs.len > 0U) buf_cstr(&reexp_specs, ", ");
                buf_cstr(&reexp_specs, ib->ns_local_name);
                char nline[160];
                int nl = snprintf(nline, sizeof(nline), "export var %s = %s();\n", ib->ns_local_name, g->mods[smid].aux_ns_get_name);
                if (nl > 0 && (size_t)nl < sizeof(nline)) tmt_min_buf_append(&reexp_body, (const uint8_t *)nline, (size_t)nl);
                stub_sm_lines++;
                continue;
              }
              if (!cm_imp_live || !cm_imp_live[ii] || !ib->cjs_imp_name) continue;
              if (reexp_specs.len > 0U) buf_cstr(&reexp_specs, ", ");
              buf_cstr(&reexp_specs, ib->cjs_imp_name);
              const char *imp_prop = ib->is_default ? "default" : ib->imported_name;
              const char *prev_imp_cn = NULL;
              for (uint32_t pi = 0; imp_prop && pi < ii; pi++) {
                const bnd_import_binding_t *pib = &cm->imports[pi];
                if (pib->req_idx != ib->req_idx || pib->is_namespace || !cm_imp_live[pi] || !pib->cjs_imp_name) continue;
                const char *pprop = pib->is_default ? "default" : pib->imported_name;
                if (pprop && strcmp(pprop, imp_prop) == 0) { prev_imp_cn = pib->cjs_imp_name; break; }
              }
              buf_cstr(&reexp_body, "export var ");
              buf_cstr(&reexp_body, ib->cjs_imp_name);
              if (prev_imp_cn) {
                buf_cstr(&reexp_body, " = ");
                buf_cstr(&reexp_body, prev_imp_cn);
                buf_cstr(&reexp_body, ";\n");
              } else if (ib->is_default) {
                char rline[192];
                int rl = snprintf(rline, sizeof(rline), " = __cjs_exp_m%u(1);\n", g->mods[smid].runtime_name_id);
                if (rl > 0 && (size_t)rl < sizeof(rline)) tmt_min_buf_append(&reexp_body, (const uint8_t *)rline, (size_t)rl);
              } else if (ib->imported_name) {
                has_named_reexp = true;
                char rline[192];
                int rl = snprintf(rline, sizeof(rline), " = __cjs_exp_m%u(5, ", g->mods[smid].runtime_name_id);
                if (rl > 0 && (size_t)rl < sizeof(rline)) tmt_min_buf_append(&reexp_body, (const uint8_t *)rline, (size_t)rl);
                bnd_json_append_escaped(&reexp_body, (const uint8_t *)ib->imported_name, strlen(ib->imported_name));
                buf_cstr(&reexp_body, ");\n");
              }
              stub_sm_lines++;
            }
            for (uint32_t e = 0; e < cm->export_count; e++) {
              const bnd_export_t *ex = &cm->exports[e];
              if (ex->decl_idx < 0 || ex->reexport_req < 0 || !ex->reexport_imported) continue;
              const bnd_decl_t *dc = &cm->decls[ex->decl_idx];
              if (!dc->cjs_reexport_idx_plus1 || !dc->canonical_name) continue;
              if (cm->reqs[ex->reexport_req].target_mod != (int32_t)smid) continue;
              if (!bnd_cjs_import_needs_stub(g, cm, (uint32_t)ex->reexport_req)) continue;
              if (reexp_specs.len > 0U) buf_cstr(&reexp_specs, ", ");
              buf_cstr(&reexp_specs, dc->canonical_name);
              const char *prev_reexp_cn = NULL;
              if (ex->local_name && cm_imp_live) {
                for (uint32_t ii = 0; ii < cm->import_count; ii++) {
                  const bnd_import_binding_t *ib = &cm->imports[ii];
                  if (ib->req_idx == (uint32_t)ex->reexport_req && !ib->is_namespace && cm_imp_live[ii] &&
                      ib->cjs_imp_name && ib->local_name && strcmp(ib->local_name, ex->local_name) == 0) {
                    prev_reexp_cn = ib->cjs_imp_name;
                    break;
                  }
                }
              }
              /* If an earlier export in the same module already bound the same `(reexport_req, reexport_imported)`,
               * alias it so a stateful CJS getter is evaluated only once. */
              for (uint32_t pe = 0; !prev_reexp_cn && pe < e; pe++) {
                const bnd_export_t *pex = &cm->exports[pe];
                if (pex->decl_idx < 0 || pex->reexport_req != ex->reexport_req || !pex->reexport_imported) continue;
                const bnd_decl_t *pdc = &cm->decls[pex->decl_idx];
                if (!pdc->cjs_reexport_idx_plus1 || !pdc->canonical_name) continue;
                if (strcmp(pex->reexport_imported, ex->reexport_imported) == 0) {
                  prev_reexp_cn = pdc->canonical_name;
                  break;
                }
              }
              buf_cstr(&reexp_body, "export var ");
              buf_cstr(&reexp_body, dc->canonical_name);
              if (prev_reexp_cn) {
                buf_cstr(&reexp_body, " = ");
                buf_cstr(&reexp_body, prev_reexp_cn);
                buf_cstr(&reexp_body, ";\n");
              } else {
                char rline[192];
                if (strcmp(ex->reexport_imported, "default") == 0) {
                  int rl = snprintf(rline, sizeof(rline), " = __cjs_exp_m%u(1);\n", g->mods[smid].runtime_name_id);
                  if (rl > 0 && (size_t)rl < sizeof(rline)) tmt_min_buf_append(&reexp_body, (const uint8_t *)rline, (size_t)rl);
                } else {
                  has_named_reexp = true;
                  int rl = snprintf(rline, sizeof(rline), " = __cjs_exp_m%u(5, ", g->mods[smid].runtime_name_id);
                  if (rl > 0 && (size_t)rl < sizeof(rline)) tmt_min_buf_append(&reexp_body, (const uint8_t *)rline, (size_t)rl);
                  bnd_json_append_escaped(&reexp_body, (const uint8_t *)ex->reexport_imported, strlen(ex->reexport_imported));
                  buf_cstr(&reexp_body, ");\n");
                }
              }
              stub_sm_lines++;
            }
            free(cm_imp_live);
          }
          bool has_reexp_bindings = (reexp_specs.len > 0U && (!need_imp_ns_getter || has_named_reexp || stub_sm_lines > 0U));
          bool need_any_ns_getter = (need_stub_ns || need_imp_ns_getter);
          bool need_stub_snap = bnd_chunk_needs_cjs_snap(g, (int32_t)ci, smid);
          bool emit_snap_line = (!has_named_reexp && need_stub_snap);
          if (emit_snap_line) {
            char sline[64];
            int sln = snprintf(sline, sizeof(sline), "__cjs_exp_m%u(2);\n", g->mods[smid].runtime_name_id);
            if (sln > 0 && (size_t)sln < sizeof(sline)) tmt_min_buf_append(&reexp_body, (const uint8_t *)sline, (size_t)sln);
          }
          if (need_stub_ns) {
            char nspec[64];
            int nsl = snprintf(nspec, sizeof(nspec), "__ns_exp_m%u", g->mods[smid].runtime_name_id);
            if (nsl > 0 && (size_t)nsl < sizeof(nspec)) {
              if (reexp_specs.len > 0U) buf_cstr(&reexp_specs, ", ");
              tmt_min_buf_append(&reexp_specs, (const uint8_t *)nspec, (size_t)nsl);
            }
            char nline[96];
            int nl = snprintf(nline, sizeof(nline), "export const __ns_exp_m%u = %s();\n", g->mods[smid].runtime_name_id, g->mods[smid].aux_ns_get_name);
            if (nl > 0 && (size_t)nl < sizeof(nline)) tmt_min_buf_append(&reexp_body, (const uint8_t *)nline, (size_t)nl);
          }
          if (reexp_specs.oom || reexp_body.oom) link_oom = true;
          if (!link_oom && (reexp_specs.len > 0U || emit_snap_line)) {
            char hname[128];
            for (uint32_t htry = 0U; ; htry++) {
              if (htry == 0U) snprintf(hname, sizeof(hname), "chunk-cjs-reexp-%u-%u.js", ci, smid);
              else snprintf(hname, sizeof(hname), "chunk-cjs-reexp-%u-%u-%u.js", ci, smid, htry);
              bool clash = false;
              for (uint32_t ck = 0; ck < cplan_count; ck++) {
                if (cplans[ck].file_name && strcmp(cplans[ck].file_name, hname) == 0) { clash = true; break; }
              }
              if (!clash) {
                for (uint32_t ek = 0; ek < c->extra_chunk_count; ek++) {
                  if (c->extra_chunks[ek].file_name && strcmp(c->extra_chunks[ek].file_name, hname) == 0) { clash = true; break; }
                }
              }
              if (!clash) break;
            }
            tmt_min_buf_t hbuf;
            tmt_min_buf_init(&hbuf);
            char hhdr[160];
            bool need_cjs_imp = (has_reexp_bindings || emit_snap_line);
            int hl = (need_cjs_imp && need_any_ns_getter)
              ? snprintf(hhdr, sizeof(hhdr), "import { __cjs_exp_m%u, %s } from './", g->mods[smid].runtime_name_id, g->mods[smid].aux_ns_get_name)
              : need_any_ns_getter
                ? snprintf(hhdr, sizeof(hhdr), "import { %s } from './", g->mods[smid].aux_ns_get_name)
                : snprintf(hhdr, sizeof(hhdr), "import { __cjs_exp_m%u } from './", g->mods[smid].runtime_name_id);
            if (hl > 0 && (size_t)hl < sizeof(hhdr)) tmt_min_buf_append(&hbuf, (const uint8_t *)hhdr, (size_t)hl);
            BND_CHUNK_TEXT(&hbuf, cplans[oci].file_name);
            buf_cstr(&hbuf, "';\n");
            tmt_min_buf_append(&hbuf, reexp_body.data, reexp_body.len);
            if (hbuf.oom) {
              tmt_min_buf_free(&hbuf);
              link_oom = true;
            } else {
              tmt_min_map_t hmin_map;
              tmt_min_map_init(&hmin_map);
              bool h_did_min = false;
              if (opts->flags & TMT_BND_OPT_MINIFY) {
                uint32_t mflags = bnd_chunk_minify_flags(true, (opts->flags & TMT_BND_OPT_KEEP_NAMES) != 0,
                                                         (opts->flags & TMT_BND_OPT_KEEP_LEGAL) != 0, true);
                tmt_minify_opts_t mopts = { mflags, opts->defines, opts->define_count };
                if (bnd_minify_chunk(&hbuf, &mopts, want_sm ? &hmin_map : NULL, hname, &link_err)) {
                  h_did_min = true;
                } else {
                  tmt_min_map_free(&hmin_map);
                  tmt_min_buf_free(&hbuf);
                  link_oom = true;
                }
              }
              if (!link_oom && c->extra_chunk_count >= c->extra_chunk_cap) {
                uint32_t nc = bnd_grow_cap(c->extra_chunk_cap, 4U);
                tmt_bnd_chunk_t *na = (tmt_bnd_chunk_t *)realloc(c->extra_chunks, (size_t)nc * sizeof(tmt_bnd_chunk_t));
                if (!na) { tmt_min_map_free(&hmin_map); tmt_min_buf_free(&hbuf); link_oom = true; }
                else { c->extra_chunks = na; c->extra_chunk_cap = nc; }
              }
              if (!link_oom) {
                char *fn_dup = bnd_strdup(hname);
                if (!fn_dup) { tmt_min_map_free(&hmin_map); tmt_min_buf_free(&hbuf); link_oom = true; }
                else {
                  tmt_bnd_chunk_t *ech = &c->extra_chunks[c->extra_chunk_count++];
                  memset(ech, 0, sizeof(*ech));
                  ech->file_name = fn_dup;
                  ech->code = hbuf.data;
                  ech->code_len = hbuf.len;
                  if (want_sm) {
                    /* Build SourceMap v3 mapping each import/re-export line back to its originating statement line */
                    uint32_t h_sm_cnt = 1U + stub_sm_lines + (emit_snap_line ? 1U : 0U) + (need_stub_ns ? 1U : 0U);
                    sm_line_map_t *h_sm = (sm_line_map_t *)malloc((size_t)h_sm_cnt * sizeof(sm_line_map_t));
                    if (!h_sm || hmin_map.oom) {
                      free(h_sm);
                      link_oom = true;
                    } else {
                      uint32_t hi = 0;
                      h_sm[hi++] = (sm_line_map_t){ -1, 0, 0, -1 };
                      for (uint32_t mi = 0; mi < cp->mod_count && !link_oom; mi++) {
                        const bnd_mod_t *cm = &g->mods[cp->mods[mi]];
                        uint8_t *cm_imp_live = cm->import_count ? bnd_build_mod_imp_live(cm) : NULL;
                        if (cm->import_count && !cm_imp_live) { link_oom = true; break; }
                        for (uint32_t ii = 0; ii < cm->import_count; ii++) {
                          const bnd_import_binding_t *ib = &cm->imports[ii];
                          if (ib->req_idx >= cm->req_count || cm->reqs[ib->req_idx].target_mod != (int32_t)smid) continue;
                          if (!bnd_cjs_import_needs_stub(g, cm, ib->req_idx)) continue;
                          if (ib->is_namespace) {
                            if (ib->ns_direct_only || ib->origin_mod >= 0 || !bnd_ns_import_read(cm, cm_imp_live, ii)) continue;
                          } else {
                            if (!cm_imp_live || !cm_imp_live[ii] || !ib->cjs_imp_name) continue;
                          }
                          uint32_t sp_t = 0, ol_t = 0, oc_t = 0;
                          if (cm->js) mod_js_off_to_orig_lc(cm, cm->reqs[ib->req_idx].start, &sp_t, &ol_t, &oc_t);
                          if (hi < h_sm_cnt) h_sm[hi++] = (sm_line_map_t){ (int32_t)mi, (int32_t)ol_t, (int32_t)oc_t, -2 };
                        }
                        for (uint32_t e = 0; e < cm->export_count; e++) {
                          const bnd_export_t *ex = &cm->exports[e];
                          if (ex->decl_idx < 0 || ex->reexport_req < 0 || !ex->reexport_imported) continue;
                          const bnd_decl_t *dc = &cm->decls[ex->decl_idx];
                          if (!dc->cjs_reexport_idx_plus1 || !dc->canonical_name) continue;
                          if (cm->reqs[ex->reexport_req].target_mod != (int32_t)smid) continue;
                          if (!bnd_cjs_import_needs_stub(g, cm, (uint32_t)ex->reexport_req)) continue;
                          uint32_t sp_t = 0, ol_t = 0, oc_t = 0;
                          if (cm->js) mod_js_off_to_orig_lc(cm, cm->reqs[ex->reexport_req].start, &sp_t, &ol_t, &oc_t);
                          if (hi < h_sm_cnt) h_sm[hi++] = (sm_line_map_t){ (int32_t)mi, (int32_t)ol_t, (int32_t)oc_t, -2 };
                        }
                        free(cm_imp_live);
                      }
                      if (emit_snap_line && hi < h_sm_cnt) h_sm[hi++] = (sm_line_map_t){ -1, 0, 0, -1 };
                      if (need_stub_ns && hi < h_sm_cnt) h_sm[hi++] = (sm_line_map_t){ -1, 0, 0, -1 };
                      if (!link_oom && !build_sourcemap_v3(ech->file_name, g, cp->mods, cp->mod_count, h_sm, hi,
                                                           h_did_min ? &hmin_map : NULL, &ech->map, &ech->map_len)) {
                        link_oom = true;
                      }
                      free(h_sm);
                    }
                  }
                  tmt_min_map_free(&hmin_map);
                  if (reexp_specs.len > 0U) {
                    buf_cstr(buf, "import { ");
                    tmt_min_buf_append(buf, reexp_specs.data, reexp_specs.len);
                    buf_cstr(buf, " } from './");
                    buf_cstr(buf, hname);
                    buf_cstr(buf, "';\n");
                  } else {
                    buf_cstr(buf, "import './");
                    buf_cstr(buf, hname);
                    buf_cstr(buf, "';\n");
                  }
                }
              }
            }
          } else if (!link_oom) {
            buf_cstr(buf, "import './");
            BND_CHUNK_TEXT(buf, cplans[oci].file_name);
            buf_cstr(buf, "';\n");
          }
          tmt_min_buf_free(&reexp_specs);
          tmt_min_buf_free(&reexp_body);
          bnd_chunk_sync_lines(cc, -1, 0);
          continue;
        }
        tmt_min_buf_t spec_list;
        tmt_min_buf_init(&spec_list);
        bnd_u64_set_t added = { NULL, 0, 0 };
        bool has_static_edge = false;
        /* Helper macro to add a cross-chunk import binding `cn` (aliasing if exported under another name on an entry chunk) */
        #define ADD_CROSS_SPEC(target_mod_id, target_decl_idx) do { \
          const char *_cn = g->mods[(target_mod_id)].decls[(target_decl_idx)].canonical_name; \
          if (_cn) { \
            uint64_t _ch = bnd_fnv1a_cstr(_cn); \
            if (!bnd_u64_set_has(&added, _ch)) { \
              if (!bnd_u64_set_add(&added, _ch)) { link_oom = true; break; } \
              if (spec_list.len > 0) buf_cstr(&spec_list, ", "); \
              const char *_exp_as = NULL; \
              if (cplans[oci].entry_mod >= 0) { \
                const bnd_mod_t *_oem = &g->mods[cplans[oci].entry_mod]; \
                for (uint32_t _oe = 0; _oe < _oem->export_count; _oe++) { \
                  if (_oem->exports[_oe].decl_idx == (target_decl_idx) && (int32_t)cplans[oci].entry_mod == (target_mod_id)) { \
                    _exp_as = _oem->exports[_oe].exported_name; break; \
                  } \
                } \
              } \
              if (_exp_as && strcmp(_exp_as, _cn) != 0) { \
                if (bnd_is_simple_ident(_exp_as)) buf_cstr(&spec_list, _exp_as); \
                else bnd_json_append_escaped(&spec_list, (const uint8_t *)_exp_as, strlen(_exp_as)); \
                buf_cstr(&spec_list, " as "); \
                buf_cstr(&spec_list, _cn); \
              } else { \
                buf_cstr(&spec_list, _cn); \
              } \
            } \
          } \
        } while (0)

        /* Helper to import a shared `__get_ns_m<tm>` from its owning chunk `oci` (preserves MNO identity `===`!).
         * When `tm` is the ESM entry module of `oci`, record `ns_entry_alias_mod = tm` to emit native
         * `import * as __ns_ext_m<tm> from './<oci>'` so `ns === await import(...)` holds with zero leaked exports! */
        int32_t ns_entry_alias_mod = -1;
        #define ADD_CROSS_NS_GETTER(target_mod_id) do { \
          uint32_t _tmid = (uint32_t)(target_mod_id); \
            bool _has_own_ns_prop = false; \
            for (uint32_t _di = 0; _di < g->mods[_tmid].decl_count; _di++) { \
              if ((g->mods[_tmid].decls[_di].from_ns_prop || g->mods[_tmid].decls[_di].ext_needs_ns_check) && g->mods[_tmid].decls[_di].canonical_name) { _has_own_ns_prop = true; break; } \
            } \
            if (cplans[oci].entry_mod == (int32_t)_tmid && !g->mods[_tmid].is_cjs && !g->mods[_tmid].has_int_cjs_star && !_has_own_ns_prop) { \
              ns_entry_alias_mod = (int32_t)_tmid; \
            } else { \
              char _gn[48]; \
              int _gl = snprintf(_gn, sizeof(_gn), "__get_ns_m%u", g->mods[_tmid].runtime_name_id); \
              const char *_gen = g->mods[_tmid].aux_ns_get_name ? g->mods[_tmid].aux_ns_get_name : _gn; \
              if (_gl > 0 && (size_t)_gl < sizeof(_gn)) { \
                uint64_t _gh = bnd_fnv1a((const uint8_t *)_gn, (size_t)_gl); \
                if (!bnd_u64_set_has(&added, _gh)) { \
                  if (!bnd_u64_set_add(&added, _gh)) { link_oom = true; break; } \
                  if (spec_list.len > 0) buf_cstr(&spec_list, ", "); \
                  if (strcmp(_gen, _gn) != 0) { buf_cstr(&spec_list, _gen); buf_cstr(&spec_list, " as "); } \
                  tmt_min_buf_append(&spec_list, (const uint8_t *)_gn, (size_t)_gl); \
                } \
              } \
              if (!g->mods[_tmid].is_cjs && split_ns_eager_exp && split_ns_eager_exp[_tmid]) { \
                int _el = snprintf(_gn, sizeof(_gn), "__ns_exp_m%u", g->mods[_tmid].runtime_name_id); \
              const char *_een = g->mods[_tmid].aux_ns_exp_name ? g->mods[_tmid].aux_ns_exp_name : _gn; \
              if (_el > 0 && (size_t)_el < sizeof(_gn)) { \
                uint64_t _eh = bnd_fnv1a((const uint8_t *)_gn, (size_t)_el); \
                if (!bnd_u64_set_has(&added, _eh)) { \
                  if (!bnd_u64_set_add(&added, _eh)) { link_oom = true; break; } \
                  if (spec_list.len > 0) buf_cstr(&spec_list, ", "); \
                  if (strcmp(_een, _gn) != 0) { buf_cstr(&spec_list, _een); buf_cstr(&spec_list, " as "); } \
                  tmt_min_buf_append(&spec_list, (const uint8_t *)_gn, (size_t)_el); \
                } \
              } \
            } \
          } \
        } while (0)

        uint8_t *sv = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
        uint8_t *rv = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
        if (!sv || !rv) { link_oom = true; }

        for (uint32_t i = 0; i < cp->mod_count && !link_oom; i++) {
          uint32_t cmid = cp->mods[i];
          bnd_mod_t *m = &g->mods[cmid];
          for (uint32_t r = 0; r < m->req_count; r++) {
            bnd_req_t *rq = &m->reqs[r];
            if ((rq->kind == BND_REQ_IMPORT || rq->kind == BND_REQ_REEXPORT || rq->kind == BND_REQ_REQUIRE) &&
                rq->target_mod >= 0 && mod_to_chunk[rq->target_mod] == (int32_t)oci) {
              has_static_edge = true;
              if (g->mods[rq->target_mod].is_cjs) {
                char rname[48];
                int rnl = snprintf(rname, sizeof(rname), "__require_m%u", g->mods[rq->target_mod].runtime_name_id);
                if (rnl > 0 && (size_t)rnl < sizeof(rname)) {
                  uint64_t rh = bnd_fnv1a((const uint8_t *)rname, (size_t)rnl);
                  if (!bnd_u64_set_has(&added, rh)) {
                    if (!bnd_u64_set_add(&added, rh)) { link_oom = true; break; }
                    if (spec_list.len > 0) buf_cstr(&spec_list, ", ");
                    tmt_min_buf_append(&spec_list, (const uint8_t *)rname, (size_t)rnl);
                  }
                }
              } else if (m->is_cjs && rq->kind == BND_REQ_REQUIRE) {
                ADD_CROSS_NS_GETTER(rq->target_mod);
              }
            }
          }
          for (uint32_t ii = 0; ii < m->import_count && !link_oom; ii++) {
            bnd_import_binding_t *ib = &m->imports[ii];
            if (ib->is_namespace) {
              int32_t tm = (ib->origin_mod >= 0) ? ib->origin_mod : m->reqs[ib->req_idx].target_mod;
              if (ib->ns_direct_only && tm >= 0) {
                for (uint32_t ri = 0; ri < m->ref_count && !link_oom; ri++) {
                  const bnd_ref_t *rf = &m->refs[ri];
                  if (!m->stmts[rf->stmt_idx].is_live || !(rf->flags & BND_REF_IS_IMPORT) || rf->target_idx != ii) continue;
                  uint32_t ps = 0, pe = 0;
                  if (bnd_parse_ns_prop_access(&m->destr_memo, m->js, m->js_len, rf->start, rf->start + rf->len, rf->flags, &ps, &pe, NULL)) {
                    const bnd_ns_export_t *re = bnd_find_resolved_export(&g->mods[tm], m->js + ps, pe - ps);
                    if (re && re->decl_idx >= 0 && re->mod_id >= 0 && mod_to_chunk[re->mod_id] == (int32_t)oci) {
                      ADD_CROSS_SPEC(re->mod_id, re->decl_idx);
                    }
                  }
                }
              } else if (tm >= 0 && mod_to_chunk[tm] == (int32_t)oci) {
                ADD_CROSS_NS_GETTER(tm);
              }
              continue;
            }
            if (ib->needs_ns_check) {
              int32_t tm = m->reqs[ib->req_idx].target_mod;
              if (tm >= 0 && mod_to_chunk[tm] == (int32_t)oci) {
                if (cplans[oci].entry_mod == tm && g->mods[tm].has_ext_star && !g->mods[tm].has_int_cjs_star && ib->imported_name) {
                  char ck_alias[48];
                  int cal = snprintf(ck_alias, sizeof(ck_alias), "__ext_chk_m%u_%u", g->mods[cmid].runtime_name_id, ii);
                  uint64_t ch = bnd_fnv1a((const uint8_t *)ck_alias, (size_t)cal);
                  if (cal > 0 && (size_t)cal < sizeof(ck_alias) && !bnd_u64_set_has(&added, ch)) {
                    if (!bnd_u64_set_add(&added, ch)) { link_oom = true; break; }
                    if (spec_list.len > 0) buf_cstr(&spec_list, ", ");
                    if (bnd_is_simple_ident(ib->imported_name)) buf_cstr(&spec_list, ib->imported_name);
                    else bnd_json_append_escaped(&spec_list, (const uint8_t *)ib->imported_name, strlen(ib->imported_name));
                    buf_cstr(&spec_list, " as ");
                    tmt_min_buf_append(&spec_list, (const uint8_t *)ck_alias, (size_t)cal);
                  }
                } else {
                  ADD_CROSS_NS_GETTER(tm);
                }
              }
            }
            if (ib->origin_mod < 0 || ib->origin_decl_sym < 0) continue;
            if (mod_to_chunk[ib->origin_mod] != (int32_t)oci) continue;
            ADD_CROSS_SPEC(ib->origin_mod, ib->origin_decl_sym);
          }
          for (uint32_t ei = 0; ei < m->export_count && !link_oom; ei++) {
            if (m->exports[ei].needs_ns_check && m->exports[ei].reexport_req >= 0) {
              int32_t tm = m->reqs[m->exports[ei].reexport_req].target_mod;
              if (tm >= 0 && mod_to_chunk[tm] == (int32_t)oci) {
                const char *rin = m->exports[ei].reexport_imported;
                if (cplans[oci].entry_mod == tm && g->mods[tm].has_ext_star && !g->mods[tm].has_int_cjs_star && rin) {
                  char ck_alias[48];
                  int cal = snprintf(ck_alias, sizeof(ck_alias), "__ext_chk_e%u_%u", g->mods[cmid].runtime_name_id, ei);
                  uint64_t ch = bnd_fnv1a((const uint8_t *)ck_alias, (size_t)cal);
                  if (cal > 0 && (size_t)cal < sizeof(ck_alias) && !bnd_u64_set_has(&added, ch)) {
                    if (!bnd_u64_set_add(&added, ch)) { link_oom = true; break; }
                    if (spec_list.len > 0) buf_cstr(&spec_list, ", ");
                    if (bnd_is_simple_ident(rin)) buf_cstr(&spec_list, rin);
                    else bnd_json_append_escaped(&spec_list, (const uint8_t *)rin, strlen(rin));
                    buf_cstr(&spec_list, " as ");
                    tmt_min_buf_append(&spec_list, (const uint8_t *)ck_alias, (size_t)cal);
                  }
                } else {
                  ADD_CROSS_NS_GETTER(tm);
                }
              }
            }
          }
          /* If this chunk owns a namespace helper `__get_ns_m<cmid>`, import any cross-chunk bindings it references */
          if (split_ns_owner && split_ns_owner[cmid] && !m->is_cjs) {
            if (!ensure_resolved_exports(g, cmid, sv, rv)) {
              link_oom = true;
            } else {
              for (uint32_t k = 0; k < m->resolved_export_count && !link_oom; k++) {
                const bnd_ns_export_t *re = &m->resolved_exports[k];
                if (re->decl_idx >= 0) {
                  if (mod_to_chunk[re->mod_id] == (int32_t)oci) ADD_CROSS_SPEC(re->mod_id, re->decl_idx);
                } else if (re->mod_id >= 0 && mod_to_chunk[re->mod_id] == (int32_t)oci) {
                  ADD_CROSS_NS_GETTER(re->mod_id);
                }
              }
              /* Also import `__require_mK` for any internal CJS module transitively reached via `export *` */
              if (!link_oom && g->mods[cmid].has_int_cjs_star) {
                uint8_t *cv = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
                uint32_t *cq = (uint32_t *)malloc((size_t)(g->mod_count ? g->mod_count : 1U) * sizeof(uint32_t));
                if (!cv || !cq) {
                  link_oom = true;
                } else {
                  uint32_t cqh = 0, cqt = 0;
                  cv[cmid] = 1U;
                  cq[cqt++] = cmid;
                  while (cqh < cqt && !link_oom) {
                    uint32_t u = cq[cqh++];
                    const bnd_mod_t *um = &g->mods[u];
                    for (uint32_t r = 0; r < um->req_count; r++) {
                      const bnd_req_t *urq = &um->reqs[r];
                      if (!urq->is_star_reexport || urq->ns_alias || urq->is_external || urq->target_mod < 0) continue;
                      uint32_t tm = (uint32_t)urq->target_mod;
                      if (g->mods[tm].is_cjs) {
                        if (mod_to_chunk[tm] == (int32_t)oci) {
                          char rname[48];
                          int rnl = snprintf(rname, sizeof(rname), "__require_m%u", g->mods[tm].runtime_name_id);
                          if (rnl > 0 && (size_t)rnl < sizeof(rname)) {
                            uint64_t rh = bnd_fnv1a((const uint8_t *)rname, (size_t)rnl);
                            if (!bnd_u64_set_has(&added, rh)) {
                              if (!bnd_u64_set_add(&added, rh)) { link_oom = true; break; }
                              if (spec_list.len > 0) buf_cstr(&spec_list, ", ");
                              tmt_min_buf_append(&spec_list, (const uint8_t *)rname, (size_t)rnl);
                            }
                          }
                        }
                      } else if (!cv[tm]) {
                        cv[tm] = 1U;
                        cq[cqt++] = tm;
                      }
                    }
                  }
                }
                free(cv);
                free(cq);
              }
            }
          }
        }
        /* Also link transitive entry exports (`export *` / `export * as ns` / `export { x } from`) originating in chunk `oci` */
        if (!link_oom && cp->entry_mod >= 0 && !g->mods[cp->entry_mod].is_cjs) {
          if (!ensure_resolved_exports(g, (uint32_t)cp->entry_mod, sv, rv)) {
            link_oom = true;
          } else {
            const bnd_mod_t *em = &g->mods[cp->entry_mod];
            for (uint32_t k = 0; k < em->resolved_export_count && !link_oom; k++) {
              const bnd_ns_export_t *re = &em->resolved_exports[k];
              if (re->decl_idx >= 0) {
                if (mod_to_chunk[re->mod_id] == (int32_t)oci) ADD_CROSS_SPEC(re->mod_id, re->decl_idx);
              } else if (re->mod_id >= 0 && mod_to_chunk[re->mod_id] == (int32_t)oci) {
                ADD_CROSS_NS_GETTER(re->mod_id);
              }
            }
          }
        }
        #undef ADD_CROSS_NS_GETTER
        free(sv);
        free(rv);
        #undef ADD_CROSS_SPEC
        if (spec_list.oom) link_oom = true;
        if (!link_oom) {
          if (ns_entry_alias_mod >= 0) {
            char mid_str[32];
            int ml = snprintf(mid_str, sizeof(mid_str), "%u", g->mods[ns_entry_alias_mod].runtime_name_id);
            if (ml > 0 && (size_t)ml < sizeof(mid_str)) {
              buf_cstr(buf, "import * as __ns_ext_m");
              tmt_min_buf_append(buf, (const uint8_t *)mid_str, (size_t)ml);
              buf_cstr(buf, " from './");
              BND_CHUNK_TEXT(buf, cplans[oci].file_name);
              char getter[48];
              snprintf(getter, sizeof(getter), "';\nfunction __get_ns_m%u", g->mods[ns_entry_alias_mod].runtime_name_id);
              buf_cstr(buf, getter);
              buf_cstr(buf, "() { return __ns_ext_m");
              tmt_min_buf_append(buf, (const uint8_t *)mid_str, (size_t)ml);
              buf_cstr(buf, "; }\n");
            }
          }
          if (spec_list.len > 0) {
            buf_cstr(buf, "import { ");
            tmt_min_buf_append(buf, spec_list.data, spec_list.len);
            buf_cstr(buf, " } from './");
            BND_CHUNK_TEXT(buf, cplans[oci].file_name);
            buf_cstr(buf, "';\n");
          } else if (has_static_edge && ns_entry_alias_mod < 0) {
            buf_cstr(buf, "import './");
            BND_CHUNK_TEXT(buf, cplans[oci].file_name);
            buf_cstr(buf, "';\n");
          }
          bnd_chunk_sync_lines(cc, -1, 0);
        }
        bnd_u64_set_free(&added);
        tmt_min_buf_free(&spec_list);
      }
      free(ord_items);
      if (link_oom) {
        tmt_bnd_result_free(out);
        out->error_message = link_err ? link_err : bnd_strdup("Out of memory linking cross-chunk imports");
        return false;
      }
    }
    return true;
}

/* Finds the namespace objects this chunk has to build (`cc->static_ns_needed`) and writes the run-time helpers that
 * its code calls. */
static bool tmt_chunk_emit_helpers(TmtBundleCtx *c, TmtChunkCtx *cc) {
    const tmt_bnd_options_t *opts = c->opts;
    tmt_bnd_result_t *out = c->out;
    bnd_graph_t *g = &c->g;
    const bool splitting = c->splitting;
    const uint32_t ci = cc->ci;
    const bnd_chunk_plan_t *cp = cc->cp;
    const int32_t *mod_to_chunk = c->mod_to_chunk;
    const uint8_t *dyn_targets = c->dyn_targets;
    const uint8_t *lazy_mods = c->lazy_mods;
    const uint8_t *eager_eval_mods = c->eager_eval_mods;
    const uint8_t *split_ns_owner = c->split_ns_owner;
    tmt_min_buf_t *buf = &cc->text.buf;

    /* Reject external static imports inside lazily loaded modules when !splitting:
     * hoisting them to top-level would eagerly execute external side effects before import() is called! */
    if (!splitting) {
      for (uint32_t i = 0; i < cp->mod_count; i++) {
        uint32_t mid = cp->mods[i];
        if (!lazy_mods[mid] || eager_eval_mods[mid]) continue;
        bnd_mod_t *m = &g->mods[mid];
        for (uint32_t r = 0; r < m->req_count; r++) {
          if ((m->reqs[r].kind == BND_REQ_IMPORT || m->reqs[r].kind == BND_REQ_REEXPORT) && m->reqs[r].is_external) {
            char err[512];
            snprintf(err, sizeof(err),
              "External static import '%s' inside lazily loaded module '%s' requires splitting: true to preserve lazy evaluation",
              m->reqs[r].specifier, m->path);
            tmt_bnd_result_free(out);
            out->error_message = bnd_strdup(err);
            return false;
          }
        }
      }
    }

    /* Determine if this chunk uses `__esmNS` (namespace imports, `export * as ns`, or lazy/dynamic targets)
     * independent of `treeshake` and `splitting`! Collects nested `export * as` targets transitively. */
    bool need_esm_ns_helper = false;
    uint8_t *static_ns_needed = cc->static_ns_needed = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
    uint32_t *ns_collect_wq = (uint32_t *)malloc((size_t)(g->mod_count ? g->mod_count : 1U) * sizeof(uint32_t));
    uint8_t *ns_sv = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
    uint8_t *ns_rv = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
    if (!static_ns_needed || !ns_collect_wq || !ns_sv || !ns_rv) {
      free(ns_collect_wq); free(ns_sv); free(ns_rv);
      tmt_bnd_result_free(out);
      out->error_message = bnd_strdup("Out of memory preparing namespace helpers");
      return false;
    }
    uint32_t ns_cwlen = 0, ns_cwi = 0;
    #define ENQUEUE_STATIC_NS(tmid) do { \
      uint32_t _tm = (uint32_t)(tmid); \
      if (!splitting || mod_to_chunk[_tm] == (int32_t)ci) { \
        need_esm_ns_helper = true; \
        if ((splitting || !lazy_mods[_tm]) && !static_ns_needed[_tm]) { \
          static_ns_needed[_tm] = 1U; \
          ns_collect_wq[ns_cwlen++] = _tm; \
        } \
      } \
    } while (0)

    for (uint32_t i = 0; i < cp->mod_count; i++) {
      uint32_t mid = cp->mods[i];
      bnd_mod_t *m = &g->mods[mid];
      if (split_ns_owner && split_ns_owner[mid]) ENQUEUE_STATIC_NS(mid);
      for (uint32_t di = 0; di < m->decl_count; di++) {
        if (m->decls[di].from_ns_prop && m->decls[di].canonical_name) { ENQUEUE_STATIC_NS(mid); }
        if (m->decls[di].ext_needs_ns_check && m->decls[di].canonical_name && m->decls[di].ns_check_mod_plus1 > 0U) {
          ENQUEUE_STATIC_NS(m->decls[di].ns_check_mod_plus1 - 1U);
        }
      }
      if (!splitting && (lazy_mods[mid] || dyn_targets[mid])) {
        need_esm_ns_helper = true;
        if (dyn_targets[mid] && !lazy_mods[mid]) ENQUEUE_STATIC_NS(mid);
      }
      uint8_t *ns_import_live = NULL;
      bool ns_import_live_ready = splitting || opts->format != TMT_BND_FMT_ESM;
      for (uint32_t ii = 0; ii < m->import_count; ii++) {
        const bnd_import_binding_t *ib = &m->imports[ii];
        if (ib->is_namespace && !ib->ns_direct_only) {
          int32_t tm = (ib->origin_mod >= 0) ? ib->origin_mod : m->reqs[ib->req_idx].target_mod;
          if (tm >= 0) {
            if (!ns_import_live_ready) {
              ns_import_live = bnd_build_mod_imp_live(m);
              ns_import_live_ready = true;
            }
            if (bnd_ns_import_read(m, ns_import_live, ii)) ENQUEUE_STATIC_NS(tm);
          }
        }
        if (ib->needs_ns_check) {
          int32_t tm = m->reqs[ib->req_idx].target_mod;
          if (tm >= 0) ENQUEUE_STATIC_NS(tm);
        }
      }
      free(ns_import_live);
      for (uint32_t ei = 0; ei < m->export_count; ei++) {
        if (m->exports[ei].needs_ns_check && m->exports[ei].reexport_req >= 0) {
          int32_t tm = m->reqs[m->exports[ei].reexport_req].target_mod;
          if (tm >= 0) ENQUEUE_STATIC_NS(tm);
        }
      }
      if (m->is_cjs) {
        for (uint32_t rr = 0; rr < m->req_count; rr++) {
          if (m->reqs[rr].kind == BND_REQ_REQUIRE && m->reqs[rr].target_mod >= 0 &&
              !g->mods[m->reqs[rr].target_mod].is_cjs) {
            ENQUEUE_STATIC_NS(m->reqs[rr].target_mod);
          }
        }
      }
      if (!m->is_cjs && (m->resolved_exports_ready || (int32_t)mid == cp->entry_mod || m->export_count > 0 || m->has_int_cjs_star || m->has_ext_star)) {
        if (!ensure_resolved_exports(g, mid, ns_sv, ns_rv)) { buf->oom = true; break; }
        for (uint32_t k = 0; k < m->resolved_export_count; k++) {
          if (m->resolved_exports[k].decl_idx < 0 && m->resolved_exports[k].mod_id >= 0) {
            ENQUEUE_STATIC_NS(m->resolved_exports[k].mod_id);
          }
        }
      }
    }
    while (ns_cwi < ns_cwlen && !buf->oom) {
      uint32_t cur_tm = ns_collect_wq[ns_cwi++];
      if (!g->mods[cur_tm].is_cjs) {
        if (!ensure_resolved_exports(g, cur_tm, ns_sv, ns_rv)) { buf->oom = true; break; }
        for (uint32_t k = 0; k < g->mods[cur_tm].resolved_export_count; k++) {
          if (g->mods[cur_tm].resolved_exports[k].decl_idx < 0 && g->mods[cur_tm].resolved_exports[k].mod_id >= 0) {
            ENQUEUE_STATIC_NS(g->mods[cur_tm].resolved_exports[k].mod_id);
          }
        }
      }
    }
    #undef ENQUEUE_STATIC_NS
    free(ns_collect_wq);
    free(ns_sv);
    free(ns_rv);

    if (cc->need_cjs_helper) {
      bnd_rt(buf, &g->hn, COMMONJS_HELPER);
    }
    bool need_val_helper = false, need_write_trap = false;
    for (uint32_t i = 0; i < cp->mod_count; i++) {
      if (g->mods[cp->mods[i]].uses_val_helper) need_val_helper = true;
      if (g->mods[cp->mods[i]].uses_write_trap) need_write_trap = true;
    }
    if (cc->need_args_helper && opts->format != TMT_BND_FMT_IIFE) {
      buf_cstr(buf, "var ");
      buf_cstr(buf, c->args_helper);
      buf_cstr(buf, " = ");
      if (opts->format == TMT_BND_FMT_ESM) {
        buf_cstr(buf, SCRIPT_ARGS);
      } else {
        buf_cstr(buf, ARGS_READER);
        buf_cstr(buf, "(soft => { if (soft) return typeof globalThis.arguments;"
                       " if ('arguments' in globalThis) return globalThis.arguments;"
                       " throw new globalThis.ReferenceError('arguments is not defined'); })");
      }
      buf_cstr(buf, ";\n");
    }
    if (need_val_helper) {
      buf_cstr(buf, "var ");
      buf_cstr(buf, c->val_helper_name);
      buf_cstr(buf, " = (v) => v;\n");
    }
    if (need_write_trap) {
      buf_cstr(buf, "var ");
      buf_cstr(buf, c->write_trap_name);
      buf_cstr(buf, " = (g) => ({ get v() { return g(); }, set v(_) { try { (0)(); } catch (e) { throw e; } } });\n");
    }
    bool need_ext_snap = false;
    if (opts->format == TMT_BND_FMT_CJS) {
      const bnd_mod_t *chunk_entry = (cp->entry_mod >= 0) ? &g->mods[cp->entry_mod] : NULL;
      for (uint32_t i = 0; i < cp->mod_count && !need_ext_snap; i++) {
        uint32_t cmid = cp->mods[i];
        const bnd_mod_t *cm = &g->mods[cmid];
        if (cm->uses_ext_snap) { need_ext_snap = true; break; }
        for (uint32_t r = 0; r < cm->req_count && !need_ext_snap; r++) {
          if (!cm->reqs[r].is_external) continue;
          if (cm->reqs[r].kind == BND_REQ_IMPORT && cjs_ext_import_needs_snap(cm, cmid, r, chunk_entry)) need_ext_snap = true;
          else if (cm->reqs[r].kind == BND_REQ_REEXPORT && cjs_ext_reexport_needs_snap(cm, r)) need_ext_snap = true;
        }
      }
    }
    if (need_ext_snap) {
      buf_cstr(buf, "var ");
      buf_cstr(buf, c->ext_snap_name);
      bnd_rt(buf, &g->hn,
             " = (() => { var _wm = typeof WeakMap === \"function\" ? new WeakMap() : 0; return (m, ks) => { if (m == null || (typeof m !== \"object\" && typeof m !== \"function\")) return m;"
             " var _g = typeof Reflect === \"object\" && Reflect && typeof Reflect.getOwnPropertyDescriptor === \"function\" ? Reflect.getOwnPropertyDescriptor : Object.getOwnPropertyDescriptor,"
             " _h = Object.prototype.hasOwnProperty, isM = 0, _u = 0;"
             " try { _u = typeof process === \"object\" && process && typeof process.getBuiltinModule === \"function\" ? process.getBuiltinModule(\"node:util\") : 0; } catch (_) { _u = 0; }"
             " try { if (_u && _u.types && typeof _u.types.isModuleNamespaceObject === \"function\") isM = _u.types.isModuleNamespaceObject(m);"
             " else if (typeof m === \"object\") { var td = _g(m, Symbol.toStringTag); isM = !!(Object.getPrototypeOf(m) === null && !Object.isExtensible(m) && td && td.value === \"Module\" && !td.writable && !td.enumerable && !td.configurable); } } catch (_) { isM = 0; }"
             " if (isM) return m;"
             " var _c = _wm ? _wm.get(m) : 0; if (_wm && !_c) { _c = Object.create(null); _wm.set(m, _c); }"
             " var _nw = typeof __esmNS === \"function\" && __esmNS.w ? __esmNS.w.get(m) : 0;"
             " var o = { __proto__: null }, dSet = 0, dVal;"
             " Object.defineProperty(o, Symbol.toStringTag, { __proto__: null, value: \"Module\" });"
             " Object.defineProperty(o, \"default\", { __proto__: null, enumerable: true, get: () => dSet ? dVal : (dVal = (m.__esModule ? m.default : m), dSet = 1, dVal) });"
             " for (var i = 0; i < ks.length; i++) { var k = ks[i], v;"
             " if (_c && _h.call(_c, k)) v = _c[k]; else if (_nw && _h.call(_nw, k)) { v = _nw[k]; if (_c) _c[k] = v; } else { try { v = m[k]; } catch (_) { v = void 0; } if (_c) _c[k] = v; }"
             " Object.defineProperty(o, k, { __proto__: null, enumerable: true, value: v }); }"
             " return o; }; })();\n");
    }
    if (!need_esm_ns_helper && opts->format == TMT_BND_FMT_CJS) {
      for (uint32_t i = 0; i < cp->mod_count && !need_esm_ns_helper; i++) {
        bnd_mod_t *cm = &g->mods[cp->mods[i]];
        for (uint32_t ii = 0; ii < cm->import_count; ii++) {
          if (cm->imports[ii].is_namespace && cm->imports[ii].req_idx < cm->req_count &&
              cm->reqs[cm->imports[ii].req_idx].is_external) {
            need_esm_ns_helper = true;
            break;
          }
        }
        for (uint32_t r = 0; r < cm->req_count && !need_esm_ns_helper; r++) {
          if (cm->reqs[r].is_external && cm->reqs[r].kind == BND_REQ_REEXPORT && cm->reqs[r].ns_alias) {
            need_esm_ns_helper = true;
          }
        }
      }
    }
    if (need_esm_ns_helper) {
      bnd_rt(buf, &g->hn, ESM_NS_HELPER);
      if (opts->format == TMT_BND_FMT_CJS) {
        bnd_rt(buf, &g->hn, ESM_NS_EXTERNAL_CJS_HELPER);
      }
    }
    bnd_chunk_sync_lines(cc, -1, 0);

    return true;
}

/* Emit unified ECMA-262 lazy evaluator (`__esmR`) and register all lazy modules BEFORE any eager
 * module body runs so top-level `await import(...)` in entry/eager modules always sees initialized `__esmR`!
 * Also track eager TLA modules (`eager_async`) so lazy modules statically importing an in-progress
 * eager TLA module wait for its completion before evaluating! */
static void tmt_chunk_register_lazy(TmtBundleCtx *c, TmtChunkCtx *cc) {
    const tmt_bnd_options_t *opts = c->opts;
    bnd_graph_t *g = &c->g;
    ext_exp_cache_t *ext_cache = &c->ext_cache;
    const bool splitting = c->splitting;
    const uint32_t ci = cc->ci;
    const bnd_chunk_plan_t *cp = cc->cp;
    const bnd_chunk_plan_t *cplans = c->cplans;
    const int32_t *mod_to_chunk = c->mod_to_chunk;
    const uint8_t *lazy_mods = c->lazy_mods;
    const uint8_t *eager_eval_mods = c->eager_eval_mods;
    tmt_min_buf_t *buf = &cc->text.buf;
    if (!splitting) {
      if (bnd_any_flagged(cp->mods, cp->mod_count, lazy_mods, g->mod_count)) {
        uint8_t *eager_async = cc->eager_async = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
        if (!eager_async) { buf->oom = true; }
        else {
          for (uint32_t i = 0; i < cp->mod_count; i++) {
            uint32_t emid = cp->mods[i];
            if (!lazy_mods[emid] && g->mods[emid].has_tla) eager_async[emid] = 1U;
          }
          /* Fixed-point propagation across eager cycles (`A -> B -> A` where only `A` has TLA) (Sol #2) */
          bool ea_changed = true;
          while (ea_changed) {
            ea_changed = false;
            for (uint32_t i = 0; i < cp->mod_count; i++) {
              uint32_t emid = cp->mods[i];
              if (lazy_mods[emid] || eager_async[emid]) continue;
              for (uint32_t r = 0; r < g->mods[emid].req_count; r++) {
                bnd_req_t *rq = &g->mods[emid].reqs[r];
                if (rq->kind == BND_REQ_DYNAMIC_IMPORT || rq->target_mod < 0) continue;
                uint32_t tm = (uint32_t)rq->target_mod;
                if (!lazy_mods[tm] && eager_async[tm]) { eager_async[emid] = 1U; ea_changed = true; break; }
              }
            }
          }
        }
        /* Hoist external static imports from promoted `eager_eval_mods` to chunk top-level ESM imports */
        if (opts->format == TMT_BND_FMT_ESM) {
          for (uint32_t i = 0; i < cp->mod_count; i++) {
            uint32_t lm = cp->mods[i];
            if (!eager_eval_mods[lm]) continue;
            const bnd_mod_t *em = &g->mods[lm];
            for (uint32_t s = 0; s < em->stmt_count; s++) {
              const bnd_stmt_t *st = &em->stmts[s];
              if (!st->is_live || !st->is_external_import) continue;
              if (st->kind == BND_STMT_IMPORT) {
                emit_external_import_stmt_esm(buf, em, st);
                bnd_chunk_sync_lines(cc, -1, 0);
              } else if (st->kind == BND_STMT_REEXPORT) {
                for (uint32_t r = 0; r < em->req_count; r++) {
                  if (em->reqs[r].kind == BND_REQ_REEXPORT && em->reqs[r].is_external && em->reqs[r].start == st->start) {
                    emit_external_reexport_stmt(buf, em, lm, r);
                    bnd_chunk_sync_lines(cc, -1, 0);
                    break;
                  }
                }
              }
            }
          }
          for (uint32_t i = 0; i < cp->mod_count; i++) {
            uint32_t lm = cp->mods[i];
            if (!eager_eval_mods[lm]) continue;
            const bnd_mod_t *em = &g->mods[lm];
            for (uint32_t s = 0; s < em->stmt_count; s++) {
              const bnd_stmt_t *st = &em->stmts[s];
              if (st->is_live && st->kind == BND_STMT_REEXPORT && st->is_external_import) {
                emit_ext_multi_star_decls(buf, em, lm, st->start);
                bnd_chunk_sync_lines(cc, -1, 0);
              }
            }
          }
        }
        bnd_rt(buf, &g->hn, ESM_LAZY_EVAL_HELPER);
        if (eager_async) {
          for (uint32_t i = 0; i < cp->mod_count; i++) {
            uint32_t emid = cp->mods[i];
            if (!lazy_mods[emid] && eager_async[emid]) {
              char ebl[48];
              int el = snprintf(ebl, sizeof(ebl), "__esmR.eb(%u);\n", emid);
              if (el > 0 && (size_t)el < sizeof(ebl)) bnd_rt_n(buf, &g->hn, ebl, (size_t)el);
            }
          }
        }
        bnd_chunk_sync_lines(cc, -1, 0);

        const bool has_any_eager_eval = bnd_any_flagged(cp->mods, cp->mod_count, eager_eval_mods, g->mod_count);
        for (uint32_t i = 0; i < cp->mod_count; i++) {
          uint32_t lm = cp->mods[i];
          if (!lazy_mods[lm]) continue;
          bnd_mod_t *m = &g->mods[lm];
          /* With the strict function, the registrations of lazily loaded ES modules go inside it, where the eager ES
           * module code declares what they read (`v` of a module that is also imported statically). CommonJS code
           * stays outside to keep its own mode. They are written to `lazy_text` with their source map lines, by
           * exchanging it with `text` for this module, and moved in once the strict function is open. */
          const bool to_strict_fn = cc->wrap_esm_strict && !m->is_cjs;
          if (to_strict_fn) { TmtChunkText outer = cc->text; cc->text = cc->lazy_text; cc->lazy_text = outer; }
          if (eager_eval_mods[lm]) {
            for (uint32_t di = 0; di < m->decl_count; di++) {
              if (m->decls[di].hoist_to_chunk_top && m->decls[di].canonical_name && !bnd_prior_decl_name(m, &m->decls[di])) {
                buf_cstr(buf, "let ");
                buf_cstr(buf, m->decls[di].canonical_name);
                if (bnd_hoisted_kind_has_tdz((uint32_t)m->decls[di].kind)) bnd_rt(buf, &g->hn, " = __esmR.tdz");
                buf_cstr(buf, ";\n");
                bnd_chunk_sync_lines(cc, -1, 0);
              }
            }
          }

          char decl[160];
          int dl = m->is_cjs
            ? snprintf(decl, sizeof(decl), "var __require_m%u, __lazy_ns_m%u;\n__esmR.reg(%u, %u, [",
                       m->runtime_name_id, m->runtime_name_id, lm, m->has_tla ? 1U : 0U)
            : snprintf(decl, sizeof(decl), "var __lazy_ns_m%u;\n__esmR.reg(%u, %u, [",
                       m->runtime_name_id, lm, m->has_tla ? 1U : 0U);
          if (dl > 0 && (size_t)dl < sizeof(decl)) bnd_rt_n(buf, &g->hn, decl, (size_t)dl);

          bool first_dep = true;
          for (uint32_t r = 0; r < m->req_count; r++) {
            bnd_req_t *rq = &m->reqs[r];
            if (rq->kind == BND_REQ_DYNAMIC_IMPORT || rq->target_mod < 0) continue;
            uint32_t tm = (uint32_t)rq->target_mod;
            bool is_eager_cjs_dep = (has_any_eager_eval && !lazy_mods[tm] && g->mods[tm].is_cjs);
            if ((!lazy_mods[tm] && !(eager_async && eager_async[tm]) && !is_eager_cjs_dep) || tm == lm) continue;
            char dep_id[32];
            int dil = snprintf(dep_id, sizeof(dep_id), "%s%u", first_dep ? "" : ",", tm);
            if (dil > 0 && (size_t)dil < sizeof(dep_id)) tmt_min_buf_append(buf, (const uint8_t *)dep_id, (size_t)dil);
            first_dep = false;
          }

          char bhdr[96];
          /* Only ES module code is strict: a lazily loaded CommonJS module keeps its own mode. */
          int bhl = snprintf(bhdr, sizeof(bhdr), "], %sfunction*() {\n%s", m->has_tla ? "async " : "",
                             m->is_cjs ? "" : "  \"use strict\";\n");
          if (bhl > 0 && (size_t)bhl < sizeof(bhdr)) tmt_min_buf_append(buf, (const uint8_t *)bhdr, (size_t)bhl);

          /* Link-time namespace import bindings (`import * as ns from './eager'`) before `yield;`
           * so hoisted functions called during cyclic evaluation never hit TDZ on `__ns_m<lm>_<ii>`! */
          uint8_t *ns_live = m->import_count ? bnd_build_mod_imp_live(m) : NULL;
          if (m->import_count && !ns_live) buf->oom = true;
          for (uint32_t ii = 0; ii < m->import_count && ns_live; ii++) {
            bnd_import_binding_t *ib = &m->imports[ii];
            if (!ib->is_namespace || ib->ns_direct_only) continue;
            if (!bnd_ns_import_read(m, ns_live, ii)) continue;
            int32_t tm = (ib->origin_mod >= 0) ? ib->origin_mod : m->reqs[ib->req_idx].target_mod;
            if (tm < 0 || lazy_mods[tm]) continue;
            char ns_hdr[128];
            int nl = snprintf(ns_hdr, sizeof(ns_hdr), "  const %s = __get_ns_m%u();\n", ib->ns_local_name, g->mods[tm].runtime_name_id);
            if (nl > 0 && (size_t)nl < sizeof(ns_hdr)) tmt_min_buf_append(buf, (const uint8_t *)ns_hdr, (size_t)nl);
          }
          free(ns_live);

          /* Link-time initialization of hoisted exported functions BEFORE `yield;` so cyclic modules
           * can call them before this module's body executes AND reassignments mutate the chunk-top `let`! (Sol R3 #1 & #3) */
          if (eager_eval_mods[lm]) {
            for (uint32_t di = 0; di < m->decl_count; di++) {
              const bnd_decl_t *dc = &m->decls[di];
              if (dc->hoist_to_chunk_top && dc->kind == BND_DECL_FUNCTION && dc->canonical_name &&
                  m->stmts[dc->stmt_idx].is_live) {
                char hfn[48];
                bnd_pick_hfn_name(m, di, hfn, sizeof(hfn));
                if (hfn[0]) {
                  buf_cstr(buf, "  ");
                  buf_cstr(buf, dc->canonical_name);
                  buf_cstr(buf, " = ");
                  buf_cstr(buf, hfn);
                  buf_cstr(buf, ";\n");
                  if (dc->name) {
                    buf_cstr(buf, "  Object.defineProperty(");
                    buf_cstr(buf, hfn);
                    buf_cstr(buf, ", \"name\", { __proto__: null, value: ");
                    bnd_json_append_escaped(buf, (const uint8_t *)dc->name, strlen(dc->name));
                    buf_cstr(buf, ", configurable: true });\n");
                  }
                }
              }
            }
          }

          if (!m->is_cjs) {
            if (!m->has_int_cjs_star && !m->has_ext_star) {
              char ns_pre[96];
              int npl = snprintf(ns_pre, sizeof(ns_pre), "  __lazy_ns_m%u = ", g->mods[lm].runtime_name_id);
              if (npl > 0 && (size_t)npl < sizeof(ns_pre)) tmt_min_buf_append(buf, (const uint8_t *)ns_pre, (size_t)npl);
              emit_esm_ns_object(buf, g, lm, lazy_mods, opts->format == TMT_BND_FMT_CJS, splitting, mod_to_chunk, cplans, (int32_t)ci);
              buf_cstr(buf, ";\n");
            } else {
              tmt_min_buf_t ext_ns_list, cjs_star_list, same_keys;
              tmt_min_buf_init(&ext_ns_list);
              tmt_min_buf_init(&cjs_star_list);
              tmt_min_buf_init(&same_keys);
              uint32_t lazy_ext_cnt = 0U;
              if (opts->format == TMT_BND_FMT_ESM || opts->format == TMT_BND_FMT_CJS) {
                lazy_ext_cnt = emit_ext_star_ns_for_namespace(&cc->ext_ns_tail, &ext_ns_list, &cjs_star_list, g, lm,
                                                              opts->format == TMT_BND_FMT_CJS,
                                                              "require",
                                                              &cc->ext_ns_declared, NULL);
                if (ext_ns_list.oom || cjs_star_list.oom || cc->ext_ns_tail.oom) buf->oom = true;
              } else if (m->has_int_cjs_star) {
                emit_cjs_star_entries_all_paths(&cjs_star_list, g, lm, NULL);
                if (cjs_star_list.oom) buf->oom = true;
              }
              if (!buf->oom && lazy_ext_cnt >= 2U) {
                emit_ext_star_same_keys(&same_keys, g, lm, ext_cache);
                if (same_keys.oom) buf->oom = true;
              }
              char ns_pre[128];
              int npl = snprintf(ns_pre, sizeof(ns_pre), "  var __fin_ns_m%u; [__lazy_ns_m%u, __fin_ns_m%u] = ", g->mods[lm].runtime_name_id, g->mods[lm].runtime_name_id, g->mods[lm].runtime_name_id);
              if (npl > 0 && (size_t)npl < sizeof(ns_pre)) tmt_min_buf_append(buf, (const uint8_t *)ns_pre, (size_t)npl);
              buf_cstr(buf, "((g, x, c, sk, amb, k) => { var done = 0, fg = Object.create(null), _hop = Object.prototype.hasOwnProperty; "
                             "var snap = () => { var m = Object.create(null), mi = Object.create(null), am = Object.create(null), e; "
                             "for (var i = 0; i < x.length; i++) { var s = x[i][0], sh = x[i][1]; if (!s || (typeof s !== 'object' && typeof s !== 'function')) continue; "
                             "for (e of Object.keys(s)) if (e !== 'default' && !(sh && _hop.call(sh, e)) && !(amb && _hop.call(amb, e))) { "
                             "if (_hop.call(g, e)) { if (sk && _hop.call(sk, e)) { am[e] = 1; m[e] = 0; } } "
                             "else if (!(e in m)) { m[e] = s; mi[e] = i; } else if (m[e] && m[e] !== s && !(k && _hop.call(k, e) && k[e].includes(mi[e]) && k[e].includes(i))) m[e] = 0; } } "
                             "for (var j = 0; j < c.length; j++) { var s = c[j][0](), sh = c[j][1]; if (!s || (typeof s !== 'object' && typeof s !== 'function')) continue; "
                             "for (e of Object.keys(s)) if (e !== 'default' && !(sh && _hop.call(sh, e)) && !(amb && _hop.call(amb, e))) { "
                             "if (_hop.call(g, e)) { if (sk && _hop.call(sk, e)) { am[e] = 1; m[e] = 0; } } "
                             "else if (!(e in m)) { m[e] = s; mi[e] = -1; } else if (m[e] && m[e] !== s) m[e] = 0; } } return { m, am }; }; "
                             "var t = Object.create(null); Object.defineProperty(t, Symbol.toStringTag, { __proto__: null, value: 'Module' }); "
                             "var fin = () => { if (done) return; var r = snap(); "
                             "for (var gk of Object.keys(g)) if (!r.am[gk]) fg[gk] = g[gk]; "
                             "for (var mk in r.m) if (r.m[mk]) fg[mk] = ((s, e) => () => s[e])(r.m[mk], mk); "
                             "for (var fk of Object.keys(fg).sort()) Object.defineProperty(t, fk, { __proto__: null, value: void 0, writable: true, enumerable: true, configurable: false }); "
                             "Object.preventExtensions(t); done = 1; }; "
                             "var tryFin = () => { if (!done && c.every((p) => !!p[0]())) fin(); }; "
                             "var px = new Proxy(t, { __proto__: null, "
                             "isExtensible(o) { tryFin(); return Reflect.isExtensible(o); }, "
                             "get(o, p, rec) { tryFin(); if (typeof p === 'symbol') return Reflect.get(o, p, rec); if (done) return _hop.call(fg, p) ? fg[p]() : void 0; var r = snap(); if (r.am[p]) return void 0; if (_hop.call(g, p)) return g[p](); return r.m[p] ? r.m[p][p] : void 0; }, "
                             "has(o, p) { tryFin(); if (typeof p === 'symbol') return Reflect.has(o, p); if (done) return _hop.call(fg, p); var r = snap(); if (r.am[p]) return false; return _hop.call(g, p) || !!r.m[p]; }, "
                             "ownKeys(o) { tryFin(); if (done) return Reflect.ownKeys(o); var r = snap(), ks = []; for (var gk of Object.keys(g)) if (!r.am[gk]) ks.push(gk); for (var mk of Object.keys(r.m)) if (r.m[mk]) ks.push(mk); ks.sort(); ks.push(Symbol.toStringTag); return ks; }, "
                             "getOwnPropertyDescriptor(o, p) { tryFin(); if (typeof p === 'symbol') { var sd = Reflect.getOwnPropertyDescriptor(o, p); return sd ? { __proto__: null, value: sd.value, writable: sd.writable, enumerable: sd.enumerable, configurable: sd.configurable } : sd; } if (done) return _hop.call(fg, p) ? { __proto__: null, value: fg[p](), writable: true, enumerable: true, configurable: false } : void 0; var r = snap(); if (r.am[p]) return void 0; if (_hop.call(g, p)) return { __proto__: null, value: g[p](), writable: true, enumerable: true, configurable: true }; if (r.m[p]) return { __proto__: null, value: r.m[p][p], writable: true, enumerable: true, configurable: true }; return void 0; }, "
                             "set() { return false; }, "
                             "defineProperty(o, p, d) { tryFin(); if (!done) return false; if (p === Symbol.toStringTag) return !_hop.call(d, 'get') && !_hop.call(d, 'set') && d.configurable !== true && d.enumerable !== true && d.writable !== true && (!_hop.call(d, 'value') || d.value === 'Module'); if (!_hop.call(fg, p)) return false; if (_hop.call(d, 'get') || _hop.call(d, 'set') || d.configurable === true || d.enumerable === false || d.writable === false) return false; if (_hop.call(d, 'value') && !Object.is(d.value, fg[p]())) return false; return true; }, "
                             "deleteProperty(o, p) { tryFin(); if (typeof p === 'symbol') return p !== Symbol.toStringTag; if (done) return !Object.prototype.hasOwnProperty.call(fg, p); var r = snap(); if (r.am[p]) return true; return !Object.prototype.hasOwnProperty.call(g, p) && !r.m[p]; }, "
                             "setPrototypeOf(_, v) { return v === null; }, "
                             "preventExtensions(o) { tryFin(); return done ? true : false; } "
                             "}); return [px, fin]; })(");
              emit_esm_ns_getters(buf, g, lm, lazy_mods, opts->format == TMT_BND_FMT_CJS, splitting, mod_to_chunk, cplans, (int32_t)ci);
              buf_cstr(buf, ", [");
              if (ext_ns_list.len > 0U) tmt_min_buf_append(buf, ext_ns_list.data, ext_ns_list.len);
              buf_cstr(buf, "], [");
              if (cjs_star_list.len > 0U) tmt_min_buf_append(buf, cjs_star_list.data, cjs_star_list.len);
              buf_cstr(buf, "], ");
              emit_star_esm_keys_obj(buf, m);
              buf_cstr(buf, ", ");
              emit_star_esm_ambig_obj(buf, g, lm);
              if (same_keys.len > 0U) {
                buf_cstr(buf, ", {");
                tmt_min_buf_append(buf, same_keys.data, same_keys.len);
                buf_cstr(buf, "});\n");
              } else {
                buf_cstr(buf, ");\n");
              }
              if (ext_ns_list.oom || cjs_star_list.oom) buf->oom = true;
              tmt_min_buf_free(&same_keys);
              tmt_min_buf_free(&ext_ns_list);
              tmt_min_buf_free(&cjs_star_list);
            }
            buf_cstr(buf, "  yield;\n");
          } else {
            buf_cstr(buf, "  yield;\n");
          }
          emit_consumer_ns_checks(buf, g, m, splitting, lazy_mods, "  ", 0, opts->format == TMT_BND_FMT_ESM, cplans, mod_to_chunk, (int32_t)ci);
          bnd_chunk_sync_lines(cc, -1, 0);

          if (m->emitted.len > 0) bnd_chunk_append_module(cc, m, i);

          if (m->is_cjs) {
            char cjs_ns[96];
            int cnl = snprintf(cjs_ns, sizeof(cjs_ns), "  __require_m%u(4);\n  __lazy_ns_m%u = ", g->mods[lm].runtime_name_id, g->mods[lm].runtime_name_id);
            if (cnl > 0 && (size_t)cnl < sizeof(cjs_ns)) tmt_min_buf_append(buf, (const uint8_t *)cjs_ns, (size_t)cnl);
            emit_esm_ns_object(buf, g, lm, lazy_mods, opts->format == TMT_BND_FMT_CJS, splitting, mod_to_chunk, cplans, (int32_t)ci);
            buf_cstr(buf, ";\n");
          } else if (m->has_int_cjs_star || m->has_ext_star) {
            char fcall[64];
            int fcl = snprintf(fcall, sizeof(fcall), "  __fin_ns_m%u();\n", g->mods[lm].runtime_name_id);
            if (fcl > 0 && (size_t)fcl < sizeof(fcall)) tmt_min_buf_append(buf, (const uint8_t *)fcall, (size_t)fcl);
          }

          char mftr[160];
          int mfl = snprintf(mftr, sizeof(mftr),
            "}%s);\nfunction __load_m%u() { return Promise.resolve().then(() => __esmR.eval(%u)).then(() => __lazy_ns_m%u); }\n",
            eager_eval_mods[lm] ? ", 1" : "", g->mods[lm].runtime_name_id, lm, g->mods[lm].runtime_name_id);
          if (mfl > 0 && (size_t)mfl < sizeof(mftr)) bnd_rt_n(buf, &g->hn, mftr, (size_t)mfl);
          bnd_chunk_sync_lines(cc, -1, 0);
          if (to_strict_fn) { TmtChunkText outer = cc->lazy_text; cc->lazy_text = cc->text; cc->text = outer; }
        }
        /* Register a single virtual root (`g->mod_count`) whose dependency list preserves exact static import
         * order from chunk entries, so `await __esmR.eval(root)` runs ECMA-262 Tarjan DFS, sync-throw short-circuit,
         * and pre-await sibling side-effect ordering (including CommonJS siblings!) identically to native ESM! */
        if (has_any_eager_eval) {
          /* Emit CommonJS `__commonJS` wrapper definitions AND register CJS evaluation nodes BEFORE
           * `await __esmR.eval(root)` so CJS siblings release TLA gates in exact source import order! (Sol R2 #1, R4 #1) */
          for (uint32_t i = 0; i < cp->mod_count; i++) {
            uint32_t cmid = cp->mods[i];
            if (!lazy_mods[cmid] && g->mods[cmid].is_cjs && g->mods[cmid].emitted.len > 0) {
              tmt_min_buf_append(buf, g->mods[cmid].emitted.data, g->mods[cmid].emitted.len);
              char creg[128];
              int crl = snprintf(creg, sizeof(creg), "__esmR.reg(%u, 0, [], function*() { yield; __require_m%u(4); });\n", cmid, g->mods[cmid].runtime_name_id);
              if (crl > 0 && (size_t)crl < sizeof(creg)) bnd_rt_n(buf, &g->hn, creg, (size_t)crl);
              bnd_chunk_sync_lines(cc, (int32_t)i, 0);
            }
          }
          uint8_t *added_dep = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
          if (!added_dep) {
            buf->oom = true;
          } else {
            char rhdr[64];
            int rhl = snprintf(rhdr, sizeof(rhdr), "__esmR.reg(%u, 0, [", g->mod_count);
            if (rhl > 0 && (size_t)rhl < sizeof(rhdr)) bnd_rt_n(buf, &g->hn, rhdr, (size_t)rhl);
            bool first_rd = true;
            if (cp->entry_mod >= 0 && eager_eval_mods[cp->entry_mod]) {
              uint32_t emid = (uint32_t)cp->entry_mod;
              added_dep[emid] = 1U;
              char db[32];
              int dbl = snprintf(db, sizeof(db), "%u", emid);
              if (dbl > 0 && (size_t)dbl < sizeof(db)) tmt_min_buf_append(buf, (const uint8_t *)db, (size_t)dbl);
              first_rd = false;
            }
            for (uint32_t i = 0; i < cp->mod_count; i++) {
              uint32_t cmid = cp->mods[i];
              if (lazy_mods[cmid] || g->mods[cmid].is_cjs) continue;
              const bnd_mod_t *cm = &g->mods[cmid];
              for (uint32_t r = 0; r < cm->req_count; r++) {
                const bnd_req_t *rq = &cm->reqs[r];
                if (rq->kind == BND_REQ_DYNAMIC_IMPORT || rq->target_mod < 0) continue;
                uint32_t tm = (uint32_t)rq->target_mod;
                if ((eager_eval_mods[tm] || (!lazy_mods[tm] && g->mods[tm].is_cjs)) && !added_dep[tm]) {
                  added_dep[tm] = 1U;
                  char db[32];
                  int dbl = snprintf(db, sizeof(db), "%s%u", first_rd ? "" : ",", tm);
                  if (dbl > 0 && (size_t)dbl < sizeof(db)) tmt_min_buf_append(buf, (const uint8_t *)db, (size_t)dbl);
                  first_rd = false;
                }
              }
            }
            for (uint32_t i = 0; i < cp->mod_count; i++) {
              uint32_t tm = cp->mods[i];
              if (eager_eval_mods[tm] && !added_dep[tm]) {
                added_dep[tm] = 1U;
                char db[32];
                int dbl = snprintf(db, sizeof(db), "%s%u", first_rd ? "" : ",", tm);
                if (dbl > 0 && (size_t)dbl < sizeof(db)) tmt_min_buf_append(buf, (const uint8_t *)db, (size_t)dbl);
                first_rd = false;
              }
            }
            buf_cstr(buf, "], function*() { yield; }, 1);\n");
            free(added_dep);
            bnd_chunk_sync_lines(cc, -1, 0);
          }
        }
      }
    }
}

/* Writes what must stand before the first module body: `import()` helpers, CommonJS wrappers, the opening of the
 * strict function, and declarations that a cycle may read early. Decides where each CommonJS module runs. */
static void tmt_chunk_emit_prologue(TmtBundleCtx *c, TmtChunkCtx *cc) {
    const tmt_bnd_options_t *opts = c->opts;
    bnd_graph_t *g = &c->g;
    const bool splitting = c->splitting;
    const uint32_t ci = cc->ci;
    const bnd_chunk_plan_t *cp = cc->cp;
    const bnd_chunk_plan_t *cplans = c->cplans;
    const int32_t *mod_to_chunk = c->mod_to_chunk;
    const uint8_t *lazy_mods = c->lazy_mods;
    const char *cjs_req_name = c->cjs_req_name;
    const uint8_t *stub_ns_imported = cc->stub_ns_imported;
    const uint8_t *eager_async = cc->eager_async;
    const bool wrap_esm_strict = cc->wrap_esm_strict;
    const bool wrap_cjs_esm_strict = cc->wrap_cjs_esm_strict;
    tmt_min_buf_t *buf = &cc->text.buf;

    /* Compute per-eager-TLA-module completion index (max chunk index reachable via eager static deps,
     * which equals its own index for acyclic deps and the end of its eager SCC for cycles).
     * Fulfilling `__esmR.ef(mid)` at `eager_fulfill_at[mid]` prevents deadlock when an entry executes
     * `await import('./lazy')` after its static TLA dependency `dep` has already finished! (Sol R1 #1) */
    if (eager_async && cp->mod_count > 0) {
      uint32_t *eager_fulfill_at = (uint32_t *)malloc((size_t)g->mod_count * sizeof(uint32_t));
      int32_t *mod_chunk_pos = (int32_t *)malloc((size_t)g->mod_count * sizeof(int32_t));
      uint8_t *ef_vis = (uint8_t *)malloc((size_t)g->mod_count);
      uint32_t *ef_q = (uint32_t *)malloc((size_t)g->mod_count * sizeof(uint32_t));
      if (eager_fulfill_at && mod_chunk_pos && ef_vis && ef_q) {
        for (uint32_t m_i = 0; m_i < g->mod_count; m_i++) {
          eager_fulfill_at[m_i] = cp->mod_count - 1U;
          mod_chunk_pos[m_i] = -1;
        }
        for (uint32_t i = 0; i < cp->mod_count; i++) {
          if (!lazy_mods[cp->mods[i]]) mod_chunk_pos[cp->mods[i]] = (int32_t)i;
        }
        for (uint32_t i = 0; i < cp->mod_count; i++) {
          uint32_t mid = cp->mods[i];
          if (lazy_mods[mid] || !eager_async[mid]) continue;
          memset(ef_vis, 0, g->mod_count);
          uint32_t qh = 0, qt = 0, max_p = i;
          ef_vis[mid] = 1U;
          ef_q[qt++] = mid;
          while (qh < qt) {
            uint32_t u = ef_q[qh++];
            if (mod_chunk_pos[u] > (int32_t)max_p) max_p = (uint32_t)mod_chunk_pos[u];
            const bnd_mod_t *um = &g->mods[u];
            for (uint32_t r = 0; r < um->req_count; r++) {
              const bnd_req_t *rq = &um->reqs[r];
              if (rq->kind == BND_REQ_DYNAMIC_IMPORT || rq->target_mod < 0) continue;
              uint32_t v = (uint32_t)rq->target_mod;
              if (!lazy_mods[v] && mod_chunk_pos[v] >= 0 && !ef_vis[v]) {
                ef_vis[v] = 1U;
                ef_q[qt++] = v;
              }
            }
          }
          eager_fulfill_at[mid] = max_p;
        }
      } else {
        free(eager_fulfill_at);
        eager_fulfill_at = NULL;
      }
      free(mod_chunk_pos);
      free(ef_vis);
      free(ef_q);
      cc->eager_fulfill_at = eager_fulfill_at;
    }

    cc->hoisted_eager_cjs = !splitting && bnd_any_flagged(cp->mods, cp->mod_count, c->eager_eval_mods, g->mod_count);
    /* Modules evaluated through the top-level-await registry keep their own order: call no CommonJS module at its
     * import slot then (the importer still calls it, as before). */
    cc->cjs_slot_calls = !splitting && !cc->hoisted_eager_cjs;
    cc->use_cjs_actions = (!splitting && !cc->hoisted_eager_cjs &&
                           !(cp->entry_mod >= 0 && g->mods[cp->entry_mod].is_cjs));
    uint8_t *cjs_req_ns = NULL;
    /* `import()` of a bundled module calls `__import_mK()` (see `bnd_dyn_import_call`). With the strict function,
     * CommonJS code outside it must reach the helper too: the name is declared outside and set at the start of
     * the strict function, where every `__load_mK` is in scope. */
    uint8_t *dyn_import_targets = NULL;
    if (!splitting) {
      dyn_import_targets = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
      if (!dyn_import_targets) {
        buf->oom = true;
      } else {
        for (uint32_t i = 0; i < cp->mod_count; i++) {
          const bnd_mod_t *dm = &g->mods[cp->mods[i]];
          for (uint32_t r = 0; r < dm->req_count; r++) {
            const bnd_req_t *rq = &dm->reqs[r];
            if (rq->kind != BND_REQ_DYNAMIC_IMPORT || rq->target_mod < 0 || dyn_import_targets[rq->target_mod]) continue;
            dyn_import_targets[rq->target_mod] = 1U;
            char il[160];
            int ill = wrap_esm_strict
              ? snprintf(il, sizeof(il), "var __import_m%u;\n", g->mods[rq->target_mod].runtime_name_id)
              : snprintf(il, sizeof(il), "function __import_m%u() { return Promise.resolve().then(() => __load_m%u()); }\n",
                         g->mods[rq->target_mod].runtime_name_id, g->mods[rq->target_mod].runtime_name_id);
            if (ill > 0 && (size_t)ill < sizeof(il)) tmt_min_buf_append(buf, (const uint8_t *)il, (size_t)ill);
          }
        }
      }
      bnd_chunk_sync_lines(cc, -1, 0);
    }
    if (wrap_esm_strict) {
      /* Pre-declare `var __get_ns_mK;` outside the strict IIFE for any non-CJS module `require()`d by a hoisted CJS wrapper */
      cjs_req_ns = cc->cjs_req_ns = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
      if (!cjs_req_ns) {
        buf->oom = true;
      } else {
        for (uint32_t i = 0; i < cp->mod_count; i++) {
          uint32_t mid = cp->mods[i];
          if (!g->mods[mid].is_cjs) continue;
          for (uint32_t r = 0; r < g->mods[mid].req_count; r++) {
            const bnd_req_t *rq = &g->mods[mid].reqs[r];
            if (rq->kind == BND_REQ_REQUIRE && rq->target_mod >= 0 && !g->mods[rq->target_mod].is_cjs &&
                !cjs_req_ns[rq->target_mod]) {
              cjs_req_ns[rq->target_mod] = 1U;
              char gdl[48];
              int gdl_len = snprintf(gdl, sizeof(gdl), "var __get_ns_m%u;\n", g->mods[rq->target_mod].runtime_name_id);
              if (gdl_len > 0 && (size_t)gdl_len < sizeof(gdl)) tmt_min_buf_append(buf, (const uint8_t *)gdl, (size_t)gdl_len);
            }
          }
        }
      }
    }
    if ((wrap_esm_strict || cc->use_cjs_actions) && !cc->hoisted_eager_cjs) {
      /* Emit non-lazy CJS module wrappers BEFORE entering strict mode / ESM DFS evaluation so sloppy CJS modules
       * preserve Node semantics and CJS imports evaluate at exact DFS import edges. */
      for (uint32_t i = 0; i < cp->mod_count; i++) {
        uint32_t mid = cp->mods[i];
        if (!g->mods[mid].is_cjs || (!splitting && lazy_mods[mid])) continue;
        if (g->mods[mid].emitted.len > 0) bnd_chunk_append_module(cc, &g->mods[mid], i);
      }
      cc->hoisted_eager_cjs = true;
    }
    if (wrap_esm_strict) {
      if (wrap_cjs_esm_strict) {
        buf_cstr(buf, "(function(");
        buf_cstr(buf, cjs_req_name);
        buf_cstr(buf, ") {\n");
      } else {
        /* An iife whose entry is an ES module returns what the strict function returns: its exports. */
        bool returns_exports = opts->format == TMT_BND_FMT_IIFE && cp->entry_mod >= 0 && !g->mods[cp->entry_mod].is_cjs;
        if (opts->format == TMT_BND_FMT_IIFE && !cc->iife_strict_fn) buf_cstr(buf, returns_exports ? "return (() => {\n" : "(() => {\n");
        else buf_cstr(buf, returns_exports ? "return (function() {\n" : "(function() {\n");
      }
      if (cc->esm_strict_directive) buf_cstr(buf, "\"use strict\";\n");
      cc->esm_strict_open = true;
      for (uint32_t t = 0; dyn_import_targets && t < g->mod_count; t++) {
        if (!dyn_import_targets[t]) continue;
        char il[160];
        int ill = snprintf(il, sizeof(il), "__import_m%u = () => Promise.resolve().then(() => __load_m%u());\n", g->mods[t].runtime_name_id, g->mods[t].runtime_name_id);
        if (ill > 0 && (size_t)ill < sizeof(il)) tmt_min_buf_append(buf, (const uint8_t *)il, (size_t)ill);
      }
      bnd_chunk_sync_lines(cc, -1, 0);
      TmtChunkText *lazy = &cc->lazy_text;
      if (lazy->buf.oom) buf->oom = true;
      if (lazy->buf.len > 0U) {
        tmt_min_buf_append(buf, lazy->buf.data, lazy->buf.len);
        if (cc->want_sm && !cc->sm_oom && lazy->line_count > 0U) {
          if (cc->text.line_count > UINT32_MAX - lazy->line_count) {
            cc->sm_oom = true;
          } else {
            uint32_t need = cc->text.line_count + lazy->line_count;
            if (need > cc->text.line_cap) {
              sm_line_map_t *na = (sm_line_map_t *)realloc(cc->text.lines, (size_t)need * sizeof(sm_line_map_t));
              if (na) { cc->text.lines = na; cc->text.line_cap = need; } else { cc->sm_oom = true; }
            }
            if (!cc->sm_oom) {
              memcpy(cc->text.lines + cc->text.line_count, lazy->lines, (size_t)lazy->line_count * sizeof(sm_line_map_t));
              cc->text.line_count = need;
            }
          }
        }
        cc->text.cursor = buf->len;
      }
      tmt_min_buf_free(&lazy->buf);
      tmt_min_buf_init(&lazy->buf);
      free(lazy->lines);
      lazy->lines = NULL;
      lazy->line_count = lazy->line_cap = 0;
      if (cjs_req_ns) {
        for (uint32_t m_i = 0; m_i < g->mod_count; m_i++) {
          if (cjs_req_ns[m_i]) {
            char bnd_l[64];
            int bl = snprintf(bnd_l, sizeof(bnd_l), "__get_ns_m%u = __ns_fn_m%u;\n", g->mods[m_i].runtime_name_id, m_i);
            if (bl > 0 && (size_t)bl < sizeof(bnd_l)) tmt_min_buf_append(buf, (const uint8_t *)bnd_l, (size_t)bl);
          }
        }
      }
      bnd_chunk_sync_lines(cc, -1, 0);
    }
    free(dyn_import_targets);
    if (cc->use_cjs_actions) {
      /* Build interleaved DFS action list so internal CJS imports/re-exports (and in CJS output, external imports)
       * evaluate at their exact native ESM import edges across cycles! */
      int32_t *mci = (int32_t *)malloc((size_t)(g->mod_count ? g->mod_count : 1U) * sizeof(int32_t));
      uint8_t *cvis = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
      if (mci && cvis) {
        for (uint32_t k = 0; k < g->mod_count; k++) mci[k] = -1;
        for (uint32_t i = 0; i < cp->mod_count; i++) mci[cp->mods[i]] = (int32_t)i;
        bool act_oom = false;
        if (cp->entry_mod >= 0) {
          collect_cjs_actions_iter(g, (uint32_t)cp->entry_mod, mci, lazy_mods, wrap_cjs_esm_strict, cvis, &cc->cjs_acts, &cc->cjs_act_cnt, &cc->cjs_act_cap, &act_oom);
        }
        for (uint32_t i = 0; i < cp->mod_count && !act_oom; i++) {
          if (!cvis[cp->mods[i]]) {
            collect_cjs_actions_iter(g, cp->mods[i], mci, lazy_mods, wrap_cjs_esm_strict, cvis, &cc->cjs_acts, &cc->cjs_act_cnt, &cc->cjs_act_cap, &act_oom);
          }
        }
        if (act_oom) buf->oom = true;
      } else {
        buf->oom = true;
      }
      free(mci);
      free(cvis);
    }
    /* Hoist link-time external-star-only conflict checks to chunk top (before any module body executes) */
    if (opts->format == TMT_BND_FMT_ESM) {
      for (uint32_t hi = 0; hi < cp->mod_count; hi++) {
        uint32_t hmid = cp->mods[hi];
        if (!splitting && lazy_mods[hmid]) continue;
        emit_consumer_ns_checks(buf, g, &g->mods[hmid], splitting, lazy_mods, "", 1, true, cplans, mod_to_chunk, (int32_t)ci);
      }
      bnd_chunk_sync_lines(cc, -1, 0);
    }
    /* Pre-declare external CJS import holders (`var __ext_imp_... = Object.create(null);`) in CJS output so
     * circular calls before the external CJS import runs observe `undefined` (matching Node) instead of TDZ. */
    if (opts->format == TMT_BND_FMT_CJS) {
      bool emitted_ext_cjs_pre = false;
      const bnd_mod_t *chunk_entry_pre = (cp->entry_mod >= 0) ? &g->mods[cp->entry_mod] : NULL;
      for (uint32_t hi = 0; hi < cp->mod_count; hi++) {
        uint32_t hmid = cp->mods[hi];
        if (!splitting && lazy_mods[hmid]) continue;
        const bnd_mod_t *hm = &g->mods[hmid];
        for (uint32_t ri = 0; ri < hm->req_count; ri++) {
          const bnd_req_t *hrq = &hm->reqs[ri];
          if (!hrq->is_external || hrq->ext_is_esm || hrq->kind != BND_REQ_IMPORT || !hrq->ext_reexp_holder) continue;
          bool needs_snap = cjs_ext_import_needs_snap(hm, hmid, ri, chunk_entry_pre);
          bool has_prior_cycle = bnd_cjs_req_has_prior_cycle(g, hm, hmid, ri);
          bool has_ns = false;
          if (has_prior_cycle) {
            for (uint32_t ii = 0; ii < hm->import_count; ii++) {
              const bnd_import_binding_t *ib = &hm->imports[ii];
              if (ib->req_idx != ri || !ib->local_name || !ib->is_namespace) continue;
              if (cjs_ext_imp_binding_used(hm, hmid, ri, ii, chunk_entry_pre)) { has_ns = true; break; }
            }
          }
          if (!needs_snap && !has_ns) continue;
          buf_cstr(buf, "var ");
          buf_cstr(buf, hrq->ext_reexp_holder);
          if (has_ns) {
            bnd_rt(buf, &g->hn, " = __esmNS.u;\n");
          } else {
            buf_cstr(buf, " = Object.create(null);\n");
          }
          if (has_ns) {
            /* Pre-scan static CJS export names when the external file is readable on disk so even
             * `Object.preventExtensions(ns)` during a cycle keeps `default` and static keys visible after eval. */
            bnd_cjs_names_t ext_cnames;
            memset(&ext_cnames, 0, sizeof(ext_cnames));
            bool ext_static_only = false;
            if (hrq->specifier) {
              bool env_cond = false;
              char *rp = resolver_resolve_path(&g->resolver, hm->path, hrq->specifier, true, NULL, &env_cond);
              if (rp) {
                uint32_t rlen = 0U;
                uint8_t *rdata = resolver_read_file_m(&g->resolver, rp, &rlen);
                if (rdata && rlen > 0U) {
                  bnd_mod_t tmp_m;
                  memset(&tmp_m, 0, sizeof(tmp_m));
                  tmp_m.js = rdata;
                  tmp_m.js_len = rlen;
                  tmp_m.is_cjs = true;
                  bnd_scan_cjs_export_names(&tmp_m, &ext_cnames);
                  ext_static_only = !env_cond && bnd_is_static_only_cjs(rdata, rlen);
                }
                free(rdata);
                free(rp);
              }
            }
            const char *ns_key = hrq->ext_ns_canon_spec ? hrq->ext_ns_canon_spec : hrq->specifier;
            for (uint32_t ii = 0; ii < hm->import_count; ii++) {
              const bnd_import_binding_t *ib = &hm->imports[ii];
              if (ib->req_idx != ri || !ib->local_name || !ib->is_namespace) continue;
              if (!cjs_ext_imp_binding_used(hm, hmid, ri, ii, chunk_entry_pre)) continue;
              const char *bname = ib->cjs_imp_name ? ib->cjs_imp_name : ib->local_name;
              buf_cstr(buf, "const ");
              buf_cstr(buf, bname);
              bnd_rt(buf, &g->hn, " = __esmNS.l(");
              bnd_json_append_escaped(buf, (const uint8_t *)ns_key, strlen(ns_key));
              buf_cstr(buf, ", () => ");
              buf_cstr(buf, hrq->ext_reexp_holder);
              buf_cstr(buf, ", [\"default\"");
              for (uint32_t ci2 = 0; ci2 < ext_cnames.count; ci2++) {
                const char *nm = ext_cnames.names[ci2];
                if (!nm || !nm[0] || strcmp(nm, "default") == 0) continue;
                buf_cstr(buf, ", ");
                bnd_json_append_escaped(buf, (const uint8_t *)nm, strlen(nm));
              }
              buf_cstr(buf, ext_static_only ? "], 1);\n" : "]);\n");
            }
            bnd_cjs_names_free(&ext_cnames);
          }
          emitted_ext_cjs_pre = true;
        }
      }
      if (emitted_ext_cjs_pre) bnd_chunk_sync_lines(cc, -1, 0);
    }
    /* Hoist CJS namespace import bindings (`const __ns_m... = __get_ns_mK()`) and CJS namespace re-export
     * bindings (`const __reexp_ns_m... = __get_ns_mK()`) before any module body runs across all formats.
     * Because `__get_ns_mK()` returns a lazy MNO proxy when the CJS module has not yet evaluated, this never
     * prematurely executes CJS while preventing TDZ ReferenceError/TypeError and identity mismatch across cycles. */
    {
      bool emitted_hoisted_ns = false;
      for (uint32_t hi = 0; hi < cp->mod_count; hi++) {
        uint32_t hmid = cp->mods[hi];
        if (!splitting && lazy_mods[hmid]) continue;
        bnd_mod_t *hm = &g->mods[hmid];
        if (hm->is_cjs || hm->import_count == 0U) continue;
        uint8_t *ns_live = bnd_build_mod_imp_live(hm);
        if (!ns_live) { buf->oom = true; break; }
        for (uint32_t ii = 0; ii < hm->import_count; ii++) {
          bnd_import_binding_t *ib = &hm->imports[ii];
          if (!ib->is_namespace || ib->ns_direct_only) continue;
          if (!bnd_ns_import_read(hm, ns_live, ii)) continue;
          int32_t tm = (ib->origin_mod >= 0) ? ib->origin_mod : hm->reqs[ib->req_idx].target_mod;
          if (tm < 0 || !g->mods[tm].is_cjs) continue;
          if ((ib->origin_mod >= 0 && ib->origin_mod != tm) || ib->req_idx >= hm->req_count || hm->reqs[ib->req_idx].target_mod != tm) continue;
          if (!splitting && lazy_mods[tm]) continue;
          ib->ns_hoisted = true;
          char ns_hdr[128];
          int nl = snprintf(ns_hdr, sizeof(ns_hdr), "const %s = __get_ns_m%u();\n", ib->ns_local_name, g->mods[tm].runtime_name_id);
          if (nl > 0 && (size_t)nl < sizeof(ns_hdr)) {
            tmt_min_buf_append(buf, (const uint8_t *)ns_hdr, (size_t)nl);
            emitted_hoisted_ns = true;
          }
        }
        free(ns_live);
      }
      if (splitting && opts->format == TMT_BND_FMT_ESM && cp->entry_mod >= 0) {
        const bnd_mod_t *em = &g->mods[cp->entry_mod];
        for (uint32_t ei = 0; ei < em->resolved_export_count; ei++) {
          const bnd_ns_export_t *re = &em->resolved_exports[ei];
          if (re->decl_idx >= 0 || re->mod_id < 0 || !g->mods[re->mod_id].is_cjs) continue;
          if (stub_ns_imported && stub_ns_imported[re->mod_id]) continue;
          if (!cc->hoisted_cjs_reexp_ns) {
            cc->hoisted_cjs_reexp_ns = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
            if (!cc->hoisted_cjs_reexp_ns) { buf->oom = true; break; }
          }
          if (cc->hoisted_cjs_reexp_ns[re->mod_id]) continue;
          cc->hoisted_cjs_reexp_ns[re->mod_id] = 1U;
          char nsl[96];
          int nl = snprintf(nsl, sizeof(nsl), "const __reexp_ns_m%u_c%u = __get_ns_m%u();\n",
                            g->mods[cp->entry_mod].runtime_name_id, g->mods[re->mod_id].runtime_name_id, g->mods[re->mod_id].runtime_name_id);
          if (nl > 0 && (size_t)nl < sizeof(nsl)) {
            tmt_min_buf_append(buf, (const uint8_t *)nsl, (size_t)nl);
            emitted_hoisted_ns = true;
          }
        }
      }
      if (emitted_hoisted_ns) bnd_chunk_sync_lines(cc, -1, 0);
    }
}

/* Writes the bodies of the eager modules and, after each, the namespace objects that other code reads. */
static void tmt_chunk_emit_bodies(TmtBundleCtx *c, TmtChunkCtx *cc) {
    const tmt_bnd_options_t *opts = c->opts;
    bnd_graph_t *g = &c->g;
    ext_exp_cache_t *ext_cache = &c->ext_cache;
    const bool splitting = c->splitting;
    const uint32_t ci = cc->ci;
    const bnd_chunk_plan_t *cp = cc->cp;
    const bnd_chunk_plan_t *cplans = c->cplans;
    const int32_t *mod_to_chunk = c->mod_to_chunk;
    const int32_t *stub_of_mod = mod_to_chunk + g->mod_count;
    const uint8_t *dyn_targets = c->dyn_targets;
    const uint8_t *lazy_mods = c->lazy_mods;
    const uint8_t *eager_eval_mods = c->eager_eval_mods;
    const uint8_t *split_ns_eager_exp = c->split_ns_eager_exp;
    const char *cjs_req_name = c->cjs_req_name;
    const char *ext_snap_name = c->ext_snap_name;
    /* CommonJS modules to call right before a module runs (see `late_slot_before` in tmt_bundle_link_and_order) */
    const uint32_t late_slot_count = c->late_slot_count;
    const uint32_t *late_slot_before = g->late_slot_buf;
    const uint32_t *late_slot_cjs = late_slot_before + g->mod_count + 1U;
    const bool cjs_slot_calls = cc->cjs_slot_calls;
    const bool use_cjs_actions = cc->use_cjs_actions;
    const cjs_action_t *cjs_acts = cc->cjs_acts;
    const uint8_t *cjs_req_ns = cc->cjs_req_ns;
    uint8_t *static_ns_needed = cc->static_ns_needed;
    const uint8_t *eager_async = cc->eager_async;
    const uint32_t *eager_fulfill_at = cc->eager_fulfill_at;
    tmt_min_buf_t *buf = &cc->text.buf;
    bool emitted_eager_root = false;

    /* Emit eager modules in this chunk in deterministic execution order */
    uint32_t loop_total = use_cjs_actions ? cc->cjs_act_cnt : cp->mod_count;
    uint8_t **cjs_mod_imp_live = use_cjs_actions ? (uint8_t **)calloc(g->mod_count ? g->mod_count : 1U, sizeof(uint8_t *)) : NULL;
    if (use_cjs_actions && !cjs_mod_imp_live) buf->oom = true;
    for (uint32_t li_act = 0; li_act < loop_total; li_act++) {
      if (use_cjs_actions && cjs_acts[li_act].kind != 0U) {
        uint32_t emid = cjs_acts[li_act].mid;
        uint32_t er = cjs_acts[li_act].idx;
        const bnd_mod_t *em = &g->mods[emid];
        int32_t src_ci = -1;
        uint32_t sl_tmp = 0, sp_tmp = 0, sc_tmp = 0;
        if (cc->want_sm && !cc->sm_oom) {
          uint32_t mi = bnd_u32_index(cp->mods, cp->mod_count, emid);
          if (mi < cp->mod_count) src_ci = (int32_t)mi;
          if (em->js && er < em->req_count) mod_js_off_to_orig_lc(em, em->reqs[er].start, &sp_tmp, &sl_tmp, &sc_tmp);
        }
        if (cjs_acts[li_act].kind == 4U) {
          const uint8_t *em_imp_live = NULL;
          if (cjs_mod_imp_live && em->import_count > 0U && em->reqs[er].kind == BND_REQ_IMPORT) {
            if (!cjs_mod_imp_live[emid]) {
              cjs_mod_imp_live[emid] = bnd_build_mod_imp_live(em);
              if (!cjs_mod_imp_live[emid]) buf->oom = true;
            }
            em_imp_live = cjs_mod_imp_live[emid];
          }
          emit_esm_cjs_req_bindings(buf, g, em, emid, er, splitting, stub_of_mod, mod_to_chunk, em_imp_live, true);
          bnd_chunk_sync_lines(cc, -1, 0);
          continue;
        }
        if (cjs_acts[li_act].kind == 1U) {
          emit_cjs_ext_import_stmt(buf, g, (bnd_mod_t *)em, emid, er, cjs_req_name, ext_snap_name, cp->entry_mod >= 0 ? &g->mods[cp->entry_mod] : NULL);
        } else {
          emit_external_reexport_cjs(buf, em, emid, er, cjs_req_name, ext_snap_name);
          emit_ext_multi_star_decls(buf, em, emid, em->reqs[er].start);
        }
        uint32_t sm_before = cc->text.line_count;
        bnd_chunk_sync_lines(cc, src_ci, sl_tmp);
        if (cc->want_sm && !cc->sm_oom && src_ci >= 0) {
          for (uint32_t sk = sm_before; sk < cc->text.line_count; sk++) {
            cc->text.lines[sk].orig_line = (int32_t)sl_tmp;
            cc->text.lines[sk].orig_col = (int32_t)sc_tmp;
            cc->text.lines[sk].mod_emit_line = -2;
          }
        }
        continue;
      }
      uint32_t i = use_cjs_actions ? cjs_acts[li_act].idx : li_act;
      uint32_t mid = cp->mods[i];
      bnd_mod_t *m = &g->mods[mid];
      /* (When `use_cjs_actions` is active, CommonJS modules are evaluated at the exact import edge itself.) */
      if (cjs_slot_calls && !use_cjs_actions && !lazy_mods[mid]) {
        for (uint32_t k = 0; k < late_slot_count; k++) {
          if (late_slot_before[k] != mid) continue;
          const uint32_t lm = late_slot_cjs[k];
          if (lazy_mods[lm] || g->mods[lm].emitted.len == 0 || cp->entry_mod == (int32_t)lm) continue;
          char slot_call[48];
          int scl = snprintf(slot_call, sizeof(slot_call), g->mods[lm].cjs_names_live ? "__require_m%u(2);\n" : "__require_m%u();\n",
                             g->mods[lm].runtime_name_id);
          if (scl > 0 && (size_t)scl < sizeof(slot_call)) tmt_min_buf_append(buf, (const uint8_t *)slot_call, (size_t)scl);
          bnd_chunk_sync_lines(cc, -1, 0);
        }
      }
      if (!splitting && eager_eval_mods[mid]) {
        if (!emitted_eager_root) {
          emitted_eager_root = true;
          char eev[64];
          int evl = snprintf(eev, sizeof(eev), "await __esmR.eval(%u);\n", g->mod_count);
          if (evl > 0 && (size_t)evl < sizeof(eev)) bnd_rt_n(buf, &g->hn, eev, (size_t)evl);
          bnd_chunk_sync_lines(cc, -1, 0);
        }
        continue;
      }
      if (!splitting && lazy_mods[mid]) continue; /* emitted lazily above inside __esmR.reg(...) */
      emit_consumer_ns_checks(buf, g, m, splitting, lazy_mods, "", 2, opts->format == TMT_BND_FMT_ESM, cplans, mod_to_chunk, (int32_t)ci);
      bnd_chunk_sync_lines(cc, -1, 0);
      if (!(cc->hoisted_eager_cjs && m->is_cjs) && m->emitted.len > 0) bnd_chunk_append_module(cc, m, i);
      if (cjs_slot_calls && !use_cjs_actions && m->is_cjs && m->eval_at_import_slot && !lazy_mods[mid] && m->emitted.len > 0 &&
          cp->entry_mod != (int32_t)mid) {
        char slot_call[48];
        /* When an ES module reads names of it, `.m()` also takes the ES module view of the exports there, as Node
         * does right after the module runs; a default-only import never lists the keys, as before. */
        int scl = snprintf(slot_call, sizeof(slot_call), g->mods[mid].cjs_names_live ? "__require_m%u(2);\n" : "__require_m%u();\n",
                           m->runtime_name_id);
        if (scl > 0 && (size_t)scl < sizeof(slot_call)) tmt_min_buf_append(buf, (const uint8_t *)slot_call, (size_t)scl);
        bnd_chunk_sync_lines(cc, -1, 0);
      }
      if (static_ns_needed[mid] && (splitting || !lazy_mods[mid])) {
        bool has_own_ns_prop = false;
        for (uint32_t di = 0; di < g->mods[mid].decl_count; di++) {
          if ((g->mods[mid].decls[di].from_ns_prop || g->mods[mid].decls[di].ext_needs_ns_check) && g->mods[mid].decls[di].canonical_name) { has_own_ns_prop = true; break; }
        }
        if (splitting && cp->entry_mod == (int32_t)mid && !g->mods[mid].is_cjs && !g->mods[mid].has_int_cjs_star && !has_own_ns_prop) {
          /* Entry chunk self-namespace: alias the real ESM module namespace object via self-import
           * so in-chunk static ns === cross-chunk static ns === dynamic import() (Sol R3 #3) */
          char mid_str[32];
          int ml = snprintf(mid_str, sizeof(mid_str), "%u", g->mods[mid].runtime_name_id);
          if (ml > 0 && (size_t)ml < sizeof(mid_str)) {
            buf_cstr(buf, "import * as __ns_ext_m");
            tmt_min_buf_append(buf, (const uint8_t *)mid_str, (size_t)ml);
            buf_cstr(buf, " from './");
            BND_CHUNK_TEXT(buf, cp->file_name);
            char getter[48];
            snprintf(getter, sizeof(getter), "';\nfunction __get_ns_m%u", g->mods[mid].runtime_name_id);
            buf_cstr(buf, getter);
            buf_cstr(buf, "() { return __ns_ext_m");
            tmt_min_buf_append(buf, (const uint8_t *)mid_str, (size_t)ml);
            buf_cstr(buf, "; }\n");
          }
        } else {
          /* Shared cached Module Namespace Exotic Object (`staticNs1 === staticNs2 === await import(...)`) */
          char hdr[160];
          /* External modules re-exported with `export *` (directly or through internal `export *` chains)
           * contribute their own keys to this namespace: bind their namespaces here and merge them at creation. */
          uint32_t ext_ns_count = 0;
          bool has_internal_cjs_star = false;
          tmt_min_buf_t ext_ns_list;
          tmt_min_buf_t cjs_star_list;
          tmt_min_buf_init(&ext_ns_list);
          tmt_min_buf_init(&cjs_star_list);
          if (!g->mods[mid].is_cjs && (opts->format == TMT_BND_FMT_ESM || opts->format == TMT_BND_FMT_CJS)) {
            ext_ns_count = emit_ext_star_ns_for_namespace(&cc->ext_ns_tail, &ext_ns_list, &cjs_star_list, g, mid, opts->format == TMT_BND_FMT_CJS, cc->wrap_cjs_esm_strict ? cjs_req_name : "require", &cc->ext_ns_declared, &has_internal_cjs_star);
            if (ext_ns_list.oom || cjs_star_list.oom || cc->ext_ns_tail.oom) buf->oom = true;
          } else if (!g->mods[mid].is_cjs && g->mods[mid].has_int_cjs_star) {
            ext_ns_count = emit_cjs_star_entries_all_paths(&cjs_star_list, g, mid, &has_internal_cjs_star);
            if (cjs_star_list.oom) buf->oom = true;
          }
          int hl = (cjs_req_ns && cjs_req_ns[mid])
            ? snprintf(hdr, sizeof(hdr), "var __ns_m%u;\nfunction __ns_fn_m%u() { return __ns_m%u || (__ns_m%u = ", mid, mid, mid, mid)
            : snprintf(hdr, sizeof(hdr), "var __ns_m%u;\nfunction __get_ns_m%u() { return __ns_m%u || (__ns_m%u = ", mid, g->mods[mid].runtime_name_id, mid, mid);
          if (hl > 0 && (size_t)hl < sizeof(hdr)) tmt_min_buf_append(buf, (const uint8_t *)hdr, (size_t)hl);
          if (ext_ns_count > 0U) {
            /* For multiple external `export *`, collect keys statically proven to share one origin declaration */
            tmt_min_buf_t same_keys;
            tmt_min_buf_init(&same_keys);
            if (ext_ns_count >= 2U) {
              emit_ext_star_same_keys(&same_keys, g, mid, ext_cache);
              if (same_keys.oom) buf->oom = true;
            }
            /* Merged inline (not in the shared `__esmNS` helper) so bundles without external stars pay nothing.
             * Uses plain array `.includes(e)` instead of `new Set(...)` so local `const Set = ...` cannot shadow it. */
            if (has_internal_cjs_star) {
              bnd_rt(buf, &g->hn, "(((g, x, c, sk, amb, k) => { var _hop = Object.prototype.hasOwnProperty; "
                             "var snap = () => { var m = Object.create(null), mi = Object.create(null), am = Object.create(null), e; "
                             "for (var i = 0; i < x.length; i++) { var s = x[i][0], sh = x[i][1]; if (!s || (typeof s !== \"object\" && typeof s !== \"function\")) continue; for (e of Object.keys(s)) "
                             "if (e !== \"default\" && !(sh && _hop.call(sh, e)) && !(amb && _hop.call(amb, e))) { "
                             "if (_hop.call(g, e)) { if (sk && _hop.call(sk, e)) { am[e] = 1; m[e] = 0; } } "
                             "else if (!(e in m)) { m[e] = s; mi[e] = i; } else if (m[e] && m[e] !== s && !(k && _hop.call(k, e) && k[e].includes(mi[e]) && k[e].includes(i))) m[e] = 0; } } "
                             "for (var j = 0; j < c.length; j++) { var s = c[j][0](), sh = c[j][1]; if (!s || (typeof s !== \"object\" && typeof s !== \"function\")) continue; for (e of Object.keys(s)) "
                             "if (e !== \"default\" && !(sh && _hop.call(sh, e)) && !(amb && _hop.call(amb, e))) { "
                             "if (_hop.call(g, e)) { if (sk && _hop.call(sk, e)) { am[e] = 1; m[e] = 0; } } "
                             "else if (!(e in m)) { m[e] = s; mi[e] = -1; } else if (m[e] && m[e] !== s) m[e] = 0; } } return { m, am }; }; "
                             "if (c.every((p) => !!p[0]())) { var r = snap(), fg = Object.create(null), e; "
                             "for (e of Object.keys(g)) if (!r.am[e]) fg[e] = g[e]; "
                             "for (e in r.m) if (r.m[e]) Object.defineProperty(fg, e, { __proto__: null, value: ((s, e) => () => s[e])(r.m[e], e), enumerable: true, configurable: true, writable: true }); "
                             "return __esmNS(fg); } "
                             "var done = 0, fg = Object.create(null), t = Object.create(null); Object.defineProperty(t, Symbol.toStringTag, { __proto__: null, value: \"Module\" }); "
                             "var fin = () => { if (done) return; var r = snap(), e; "
                             "for (e of Object.keys(g)) if (!r.am[e]) fg[e] = g[e]; "
                             "for (e in r.m) if (r.m[e]) fg[e] = ((s, e) => () => s[e])(r.m[e], e); "
                             "for (var fk of Object.keys(fg).sort()) Object.defineProperty(t, fk, { __proto__: null, value: void 0, writable: true, enumerable: true, configurable: false }); "
                             "Object.preventExtensions(t); done = 1; }; "
                             "var tryFin = () => { if (!done && c.every((p) => !!p[0]())) fin(); }; "
                             "return new Proxy(t, { __proto__: null, "
                             "isExtensible(o) { tryFin(); return Reflect.isExtensible(o); }, "
                             "get(o, p, rec) { tryFin(); if (typeof p === \"symbol\") return Reflect.get(o, p, rec); if (done) return _hop.call(fg, p) ? fg[p]() : void 0; var r = snap(); if (r.am[p]) return void 0; if (_hop.call(g, p)) return g[p](); return r.m[p] ? r.m[p][p] : void 0; }, "
                             "has(o, p) { tryFin(); if (typeof p === \"symbol\") return Reflect.has(o, p); if (done) return _hop.call(fg, p); var r = snap(); if (r.am[p]) return false; return _hop.call(g, p) || !!r.m[p]; }, "
                             "ownKeys(o) { tryFin(); if (done) return Reflect.ownKeys(o); var r = snap(), ks = []; for (var gk of Object.keys(g)) if (!r.am[gk]) ks.push(gk); for (var mk of Object.keys(r.m)) if (r.m[mk]) ks.push(mk); ks.sort(); ks.push(Symbol.toStringTag); return ks; }, "
                             "getOwnPropertyDescriptor(o, p) { tryFin(); if (typeof p === \"symbol\") { var sd = Reflect.getOwnPropertyDescriptor(o, p); return sd ? { __proto__: null, value: sd.value, writable: sd.writable, enumerable: sd.enumerable, configurable: sd.configurable } : sd; } if (done) return _hop.call(fg, p) ? { __proto__: null, value: fg[p](), writable: true, enumerable: true, configurable: false } : void 0; var r = snap(); if (r.am[p]) return void 0; if (_hop.call(g, p)) return { __proto__: null, value: g[p](), writable: true, enumerable: true, configurable: true }; if (r.m[p]) return { __proto__: null, value: r.m[p][p], writable: true, enumerable: true, configurable: true }; return void 0; }, "
                             "set() { return false; }, "
                             "defineProperty(o, p, d) { tryFin(); if (!done) return false; if (p === Symbol.toStringTag) return !_hop.call(d, \"get\") && !_hop.call(d, \"set\") && d.configurable !== true && d.enumerable !== true && d.writable !== true && (!_hop.call(d, \"value\") || d.value === \"Module\"); if (!_hop.call(fg, p)) return false; if (_hop.call(d, \"get\") || _hop.call(d, \"set\") || d.configurable === true || d.enumerable === false || d.writable === false) return false; if (_hop.call(d, \"value\") && !Object.is(d.value, fg[p]())) return false; return true; }, "
                             "deleteProperty(o, p) { tryFin(); if (typeof p === \"symbol\") return p !== Symbol.toStringTag; if (done) return !_hop.call(fg, p); var r = snap(); if (r.am[p]) return true; return !_hop.call(g, p) && !r.m[p]; }, "
                             "setPrototypeOf(_, v) { return v === null; }, "
                             "preventExtensions(o) { tryFin(); return done ? true : false; } "
                             "}); })(");
            } else if (same_keys.len > 0U) {
              bnd_rt(buf, &g->hn, "__esmNS(((g, x, sk, amb, k) => { var m = Object.create(null), mi = Object.create(null), am = Object.create(null), _hop = Object.prototype.hasOwnProperty, e; for (var i = 0; i < x.length; i++) { var s = x[i][0], sh = x[i][1]; if (!s || (typeof s !== \"object\" && typeof s !== \"function\")) continue; for (e of Object.keys(s)) "
                             "if (e !== \"default\" && !(sh && _hop.call(sh, e)) && !(amb && _hop.call(amb, e))) { "
                             "if (_hop.call(g, e)) { if (sk && _hop.call(sk, e)) { am[e] = 1; m[e] = 0; } } "
                             "else if (!(e in m)) { m[e] = s; mi[e] = i; } else if (m[e] && m[e] !== s && !(_hop.call(k, e) && k[e].includes(mi[e]) && k[e].includes(i))) m[e] = 0; } } "
                             "var fg = Object.create(null); for (e of Object.keys(g)) if (!am[e]) fg[e] = g[e]; "
                             "for (e in m) if (m[e]) Object.defineProperty(fg, e, { __proto__: null, value: ((s, e) => () => s[e])(m[e], e), enumerable: true, configurable: true, writable: true }); "
                             "return fg; })(");
            } else {
              bnd_rt(buf, &g->hn, "__esmNS(((g, x, sk, amb) => { var m = Object.create(null), am = Object.create(null), _hop = Object.prototype.hasOwnProperty, e; for (var i = 0; i < x.length; i++) { var s = x[i][0], sh = x[i][1]; if (!s || (typeof s !== \"object\" && typeof s !== \"function\")) continue; for (e of Object.keys(s)) "
                             "if (e !== \"default\" && !(sh && _hop.call(sh, e)) && !(amb && _hop.call(amb, e))) { "
                             "if (_hop.call(g, e)) { if (sk && _hop.call(sk, e)) { am[e] = 1; m[e] = 0; } } "
                             "else if (!(e in m)) m[e] = s; else if (m[e] && m[e] !== s) m[e] = 0; } } "
                             "var fg = Object.create(null); for (e of Object.keys(g)) if (!am[e]) fg[e] = g[e]; "
                             "for (e in m) if (m[e]) Object.defineProperty(fg, e, { __proto__: null, value: ((s, e) => () => s[e])(m[e], e), enumerable: true, configurable: true, writable: true }); "
                             "return fg; })(");
            }
            emit_esm_ns_getters(buf, g, mid, lazy_mods, opts->format == TMT_BND_FMT_CJS, splitting, mod_to_chunk, cplans, (int32_t)ci);
            buf_cstr(buf, ", [");
            if (ext_ns_list.len > 0) tmt_min_buf_append(buf, ext_ns_list.data, ext_ns_list.len);
            if (has_internal_cjs_star) {
              buf_cstr(buf, "], [");
              if (cjs_star_list.len > 0) tmt_min_buf_append(buf, cjs_star_list.data, cjs_star_list.len);
              buf_cstr(buf, "], ");
              emit_star_esm_keys_obj(buf, &g->mods[mid]);
              buf_cstr(buf, ", ");
              emit_star_esm_ambig_obj(buf, g, mid);
              if (same_keys.len > 0U) {
                buf_cstr(buf, ", {");
                tmt_min_buf_append(buf, same_keys.data, same_keys.len);
                buf_cstr(buf, "}))");
              } else {
                buf_cstr(buf, "))");
              }
            } else if (same_keys.len > 0U) {
              buf_cstr(buf, "], ");
              emit_star_esm_keys_obj(buf, &g->mods[mid]);
              buf_cstr(buf, ", ");
              emit_star_esm_ambig_obj(buf, g, mid);
              buf_cstr(buf, ", {");
              tmt_min_buf_append(buf, same_keys.data, same_keys.len);
              buf_cstr(buf, "}))");
            } else {
              buf_cstr(buf, "], ");
              emit_star_esm_keys_obj(buf, &g->mods[mid]);
              buf_cstr(buf, ", ");
              emit_star_esm_ambig_obj(buf, g, mid);
              buf_cstr(buf, "))");
            }
            if (same_keys.oom) buf->oom = true;
            tmt_min_buf_free(&same_keys);
          } else {
            emit_esm_ns_object(buf, g, mid, lazy_mods, opts->format == TMT_BND_FMT_CJS, splitting, mod_to_chunk, cplans, (int32_t)ci);
          }
          tmt_min_buf_free(&ext_ns_list);
          tmt_min_buf_free(&cjs_star_list);
          buf_cstr(buf, "); }\n");
          for (uint32_t di = 0; di < g->mods[mid].decl_count; di++) {
            const bnd_decl_t *dc = &g->mods[mid].decls[di];
            if (!dc->from_ns_prop || !dc->canonical_name) continue;
            buf_cstr(buf, "const ");
            buf_cstr(buf, dc->canonical_name);
            int pl = snprintf(hdr, sizeof(hdr), " = __get_ns_m%u();\n", g->mods[mid].runtime_name_id);
            if (pl > 0 && (size_t)pl < sizeof(hdr)) tmt_min_buf_append(buf, (const uint8_t *)hdr, (size_t)pl);
          }
          if (splitting && split_ns_eager_exp && split_ns_eager_exp[mid] && !g->mods[mid].is_cjs) {
            int el = snprintf(hdr, sizeof(hdr), "const __ns_exp_m%u = __get_ns_m%u();\n", g->mods[mid].runtime_name_id, g->mods[mid].runtime_name_id);
            if (el > 0 && (size_t)el < sizeof(hdr)) tmt_min_buf_append(buf, (const uint8_t *)hdr, (size_t)el);
          }
          if (!splitting && dyn_targets[mid]) {
            int dl = g->mods[mid].is_cjs
              ? snprintf(hdr, sizeof(hdr), "function __load_m%u() { __require_m%u(4); return Promise.resolve(__get_ns_m%u()); }\n", g->mods[mid].runtime_name_id, g->mods[mid].runtime_name_id, g->mods[mid].runtime_name_id)
              : snprintf(hdr, sizeof(hdr), "function __load_m%u() { return Promise.resolve(__get_ns_m%u()); }\n", g->mods[mid].runtime_name_id, g->mods[mid].runtime_name_id);
            if (dl > 0 && (size_t)dl < sizeof(hdr)) tmt_min_buf_append(buf, (const uint8_t *)hdr, (size_t)dl);
          }
        }
        static_ns_needed[mid] = 0U; /* emitted */
        bnd_chunk_sync_lines(cc, -1, 0);
      }
      if (eager_async && eager_fulfill_at) {
        bool emitted_ef = false;
        for (uint32_t j = 0; j <= i; j++) {
          uint32_t emid = cp->mods[j];
          if (!lazy_mods[emid] && eager_async[emid] && eager_fulfill_at[emid] == i) {
            char efl[48];
            int el = snprintf(efl, sizeof(efl), "__esmR.ef(%u);\n", emid);
            if (el > 0 && (size_t)el < sizeof(efl)) bnd_rt_n(buf, &g->hn, efl, (size_t)el);
            emitted_ef = true;
          }
        }
        if (emitted_ef) bnd_chunk_sync_lines(cc, -1, 0);
      }
    }
    if (eager_async && !eager_fulfill_at) {
      for (uint32_t i = 0; i < cp->mod_count; i++) {
        uint32_t mid = cp->mods[i];
        if (!lazy_mods[mid] && eager_async[mid]) {
          char efl[48];
          int el = snprintf(efl, sizeof(efl), "__esmR.ef(%u);\n", mid);
          if (el > 0 && (size_t)el < sizeof(efl)) bnd_rt_n(buf, &g->hn, efl, (size_t)el);
        }
      }
      bnd_chunk_sync_lines(cc, -1, 0);
    }
    if (cjs_mod_imp_live) {
      for (uint32_t k = 0; k < g->mod_count; k++) free(cjs_mod_imp_live[k]);
      free(cjs_mod_imp_live);
    }
    if (cc->lazy_text.buf.len > 0U) buf->oom = true; /* never left behind: the strict function takes it */
    /* Namespace imports of external `export *` targets go after every other import of the chunk (see
     * emit_ext_star_ns_for_namespace) */
    if (cc->ext_ns_tail.len > 0) {
      tmt_min_buf_append(buf, cc->ext_ns_tail.data, cc->ext_ns_tail.len);
      bnd_chunk_sync_lines(cc, -1, 0);
    }
    if (cc->ext_ns_tail.oom) buf->oom = true;
}

/* Writes the exports of the module the chunk is loaded for, in the output format. */
static void tmt_chunk_emit_entry_exports(TmtBundleCtx *c, TmtChunkCtx *cc) {
    const tmt_bnd_options_t *opts = c->opts;
    bnd_graph_t *g = &c->g;
    const bool splitting = c->splitting;
    const uint32_t ci = cc->ci;
    const bnd_chunk_plan_t *cp = cc->cp;
    const bnd_chunk_plan_t *cplans = c->cplans;
    const uint32_t cplan_count = c->cplan_count;
    const int32_t *mod_to_chunk = c->mod_to_chunk;
    const uint8_t *lazy_mods = c->lazy_mods;
    const uint8_t *split_ns_eager_exp = c->split_ns_eager_exp;
    const char *cjs_req_name = c->cjs_req_name;
    const uint8_t *hoisted_cjs_reexp_ns = cc->hoisted_cjs_reexp_ns;
    const uint8_t *stub_ns_imported = cc->stub_ns_imported;
    tmt_min_buf_t *buf = &cc->text.buf;

    /* Entry / Shared Chunk Exports (reuses cached `resolved_exports` table!) */
    if (cp->entry_mod >= 0 && !g->mods[cp->entry_mod].is_cjs) {
      uint8_t *sv = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
      uint8_t *ev = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
      if (!sv || !ev || !ensure_resolved_exports(g, (uint32_t)cp->entry_mod, sv, ev)) {
        buf->oom = true;
      }
      free(ev);
      free(sv);

      const bnd_ns_export_t *epairs = g->mods[cp->entry_mod].resolved_exports;
      uint32_t ep_count = g->mods[cp->entry_mod].resolved_export_count;

      /* Collect promoted child entry chunks reachable through in-chunk `export *` chains from `cp->entry_mod`,
       * and mark only those star-derived exports that are NOT explicitly exported by any in-chunk module on the
       * `export *` chain and ARE exported with the exact same `(ename, mod_id, decl_idx)` binding by a promoted
       * child chunk (so side-effect imports or explicit intermediate re-exports are never dropped or shadowed). */
      bool split_native_int_stars = false;
      uint32_t *promo_chunks = NULL;
      uint32_t promo_chunk_cnt = 0U;
      uint8_t *ep_skip = NULL;
      if (!buf->oom && splitting && opts->format == TMT_BND_FMT_ESM &&
          g->mods[cp->entry_mod].has_ext_star && !g->mods[cp->entry_mod].has_int_cjs_star) {
        uint8_t *ic_vis = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
        uint32_t *ic_q = (uint32_t *)malloc((size_t)(g->mod_count ? g->mod_count : 1U) * sizeof(uint32_t));
        uint8_t *pc_seen = (uint8_t *)calloc(cplan_count ? cplan_count : 1U, 1U);
        promo_chunks = (uint32_t *)malloc((size_t)(cplan_count ? cplan_count : 1U) * sizeof(uint32_t));
        bnd_str_idx_map_t explicit_in_chunk_exps = { NULL, NULL, 0, 0 };
        if (!ic_vis || !ic_q || !pc_seen || !promo_chunks) {
          buf->oom = true;
        } else {
          uint32_t ih = 0U, it = 0U;
          ic_vis[cp->entry_mod] = 1U;
          ic_q[it++] = (uint32_t)cp->entry_mod;
          while (ih < it && !buf->oom) {
            uint32_t u = ic_q[ih++];
            const bnd_mod_t *um = &g->mods[u];
            for (uint32_t ee = 0; ee < um->export_count; ee++) {
              const char *een = um->exports[ee].exported_name;
              if (um->exports[ee].is_star_synth || !een) continue;
              if (u != (uint32_t)cp->entry_mod && strcmp(een, "default") == 0) continue;
              if (!bnd_str_idx_map_find(&explicit_in_chunk_exps, een, NULL)) {
                if (!bnd_str_idx_map_put(&explicit_in_chunk_exps, een, 1U)) { buf->oom = true; break; }
              }
            }
            if (buf->oom) break;
            for (uint32_t r = 0; r < um->req_count; r++) {
              const bnd_req_t *rq = &um->reqs[r];
              if (!rq->is_star_reexport || rq->ns_alias || rq->is_external || rq->target_mod < 0) continue;
              int32_t tc = mod_to_chunk[rq->target_mod];
              if (tc >= 0 && tc != (int32_t)ci && cplans[tc].entry_mod == rq->target_mod) {
                if (!pc_seen[tc]) { pc_seen[tc] = 1U; promo_chunks[promo_chunk_cnt++] = (uint32_t)tc; }
              } else if (tc >= 0) {
                if (!ic_vis[rq->target_mod]) { ic_vis[rq->target_mod] = 1U; ic_q[it++] = (uint32_t)rq->target_mod; }
              }
            }
          }
          if (!buf->oom && promo_chunk_cnt > 0U) {
            split_native_int_stars = true;
            if (ep_count > 0U) {
              uint8_t *psv = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
              uint8_t *prv = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
              if (!psv || !prv) {
                buf->oom = true;
              } else {
                size_t total_pre = 0U;
                for (uint32_t pi = 0; pi < promo_chunk_cnt; pi++) {
                  uint32_t pm = (uint32_t)cplans[promo_chunks[pi]].entry_mod;
                  if (!ensure_resolved_exports(g, pm, psv, prv)) { buf->oom = true; break; }
                  total_pre += (size_t)g->mods[pm].resolved_export_count;
                }
                if (!buf->oom && total_pre > 0U) {
                  typedef struct { const char *ename; int32_t mod_id; int32_t decl_idx; } promo_exp_slot_t;
                  size_t ptab_cap = (size_t)bnd_probe_table_cap((uint64_t)total_pre);
                  promo_exp_slot_t *ptab = ptab_cap ? (promo_exp_slot_t *)calloc(ptab_cap, sizeof(promo_exp_slot_t)) : NULL;
                  ep_skip = (uint8_t *)calloc(ep_count, 1U);
                  if (!ptab || !ep_skip) {
                    buf->oom = true;
                  } else {
                    size_t pmask = ptab_cap - 1U;
                    for (uint32_t pi = 0; pi < promo_chunk_cnt; pi++) {
                      const bnd_mod_t *pmm = &g->mods[cplans[promo_chunks[pi]].entry_mod];
                      for (uint32_t ei = 0; ei < pmm->resolved_export_count; ei++) {
                        const bnd_ns_export_t *re = &pmm->resolved_exports[ei];
                        if (!re->ename || strcmp(re->ename, "default") == 0) continue;
                        uint64_t h = bnd_fnv1a_cstr(re->ename) ^
                                     ((uint64_t)(uint32_t)re->mod_id * 0x9E3779B97F4A7C15ULL) ^
                                     ((uint64_t)(uint32_t)(re->decl_idx + 1) * 0xBF58476D1CE4E5B9ULL);
                        size_t slot = (size_t)h & pmask;
                        while (ptab[slot].ename) {
                          if (ptab[slot].mod_id == re->mod_id && ptab[slot].decl_idx == re->decl_idx &&
                              strcmp(ptab[slot].ename, re->ename) == 0) break;
                          slot = (slot + 1U) & pmask;
                        }
                        if (!ptab[slot].ename) {
                          ptab[slot].ename = re->ename;
                          ptab[slot].mod_id = re->mod_id;
                          ptab[slot].decl_idx = re->decl_idx;
                        }
                      }
                    }
                    for (uint32_t i = 0; i < ep_count; i++) {
                      if (!epairs[i].ename || strcmp(epairs[i].ename, "default") == 0) continue;
                      if (bnd_str_idx_map_find(&explicit_in_chunk_exps, epairs[i].ename, NULL)) continue;
                      uint64_t h = bnd_fnv1a_cstr(epairs[i].ename) ^
                                   ((uint64_t)(uint32_t)epairs[i].mod_id * 0x9E3779B97F4A7C15ULL) ^
                                   ((uint64_t)(uint32_t)(epairs[i].decl_idx + 1) * 0xBF58476D1CE4E5B9ULL);
                      size_t slot = (size_t)h & pmask;
                      while (ptab[slot].ename) {
                        if (ptab[slot].mod_id == epairs[i].mod_id && ptab[slot].decl_idx == epairs[i].decl_idx &&
                            strcmp(ptab[slot].ename, epairs[i].ename) == 0) {
                          ep_skip[i] = 1U;
                          break;
                        }
                        slot = (slot + 1U) & pmask;
                      }
                    }
                  }
                  free(ptab);
                }
              }
              free(psv);
              free(prv);
            }
          }
        }
        bnd_str_idx_map_free(&explicit_in_chunk_exps);
        free(ic_vis); free(ic_q); free(pc_seen);
      }

      /* Names from CommonJS modules under `export *`: added after the names of `epairs`, and a name of `epairs`
       * that one of them makes ambiguous is left out (see bnd_cstar_names). */
      bnd_cstar_ctx_t cstar;
      memset(&cstar, 0, sizeof(cstar));
      bnd_cstar_set_t *cstar_set = NULL;
      uint8_t *ep_ambig = NULL;
      uint8_t *cstar_extra = NULL;
      uint32_t cstar_extra_count = 0U;
      if (!buf->oom && g->mods[cp->entry_mod].has_int_cjs_star) {
        if (bnd_cstar_ctx_init(&cstar, g)) cstar_set = bnd_cstar_names(&cstar, (uint32_t)cp->entry_mod);
        ep_ambig = (uint8_t *)calloc(ep_count ? ep_count : 1U, 1U);
        cstar_extra = cstar_set ? (uint8_t *)calloc(cstar_set->count ? cstar_set->count : 1U, 1U) : NULL;
        if (cstar.oom || !cstar_set || !ep_ambig || !cstar_extra) {
          buf->oom = true;
        } else {
          bnd_str_idx_map_t ep_names = { NULL, NULL, 0, 0 };
          for (uint32_t i = 0; i < ep_count && !buf->oom; i++) {
            uint32_t at;
            if (!epairs[i].ename) continue;
            if (bnd_str_idx_map_find(&cstar_set->index, epairs[i].ename, &at) && cstar_set->ents[at].kind == BND_CSTAR_AMBIG) ep_ambig[i] = 1U;
            else if (!bnd_str_idx_map_put(&ep_names, epairs[i].ename, i)) buf->oom = true;
          }
          for (uint32_t i = 0; (!splitting || cp->is_entry) && i < cstar_set->count && !buf->oom; i++) {
            const bnd_cstar_ent_t *e = &cstar_set->ents[i];
            if (e->kind != BND_CSTAR_CJS || strcmp(e->name, "default") == 0 || bnd_str_idx_map_find(&ep_names, e->name, NULL)) continue;
            cstar_extra[i] = 1U;
            cstar_extra_count++;
          }
          bnd_str_idx_map_free(&ep_names);
        }
      }

      if (!buf->oom && opts->format == TMT_BND_FMT_ESM && (ep_count > 0 || split_native_int_stars || cstar_extra_count > 0U)) {
        /* Materialize any non-direct `export * as ns from './target'` re-exported namespaces
         * and any re-exports originating from eager-evaluated lazy TLA modules (`lazy_mods[rmod]`)
         * before `export { ... }` (Sol R3 #1). */
        uint32_t reexp_ns_idx = 0;
        uint32_t reexp_lazy_idx = 0;
        bnd_u64_set_t emitted_ext_vals = { NULL, 0, 0 };
        for (uint32_t i = 0; i < ep_count; i++) {
          if ((ep_skip && ep_skip[i]) || (ep_ambig && ep_ambig[i])) continue;
          if (epairs[i].decl_idx < 0 && epairs[i].mod_id >= 0) {
            int32_t rmod = epairs[i].mod_id;
            int32_t rc = mod_to_chunk[rmod];
            bool rmod_own_ns_prop = false;
            for (uint32_t rdi = 0; rdi < g->mods[rmod].decl_count; rdi++) {
              if ((g->mods[rmod].decls[rdi].from_ns_prop || g->mods[rmod].decls[rdi].ext_needs_ns_check) && g->mods[rmod].decls[rdi].canonical_name) { rmod_own_ns_prop = true; break; }
            }
            bool direct_ext_ns = (splitting && rc >= 0 && cplans[rc].entry_mod == rmod && !g->mods[rmod].is_cjs && !g->mods[rmod].has_int_cjs_star && !rmod_own_ns_prop);
            bool direct_shared_ns = (splitting && !direct_ext_ns && rc >= 0 && rc != (int32_t)ci && !g->mods[rmod].is_cjs && split_ns_eager_exp && split_ns_eager_exp[rmod]);
            bool direct_stub_ns = (splitting && !direct_ext_ns && g->mods[rmod].is_cjs && stub_ns_imported && stub_ns_imported[rmod]);
            bool hoisted_cjs_ns = (hoisted_cjs_reexp_ns && hoisted_cjs_reexp_ns[rmod]);
            if (hoisted_cjs_ns) {
              char nsl[96];
              int nl = snprintf(nsl, sizeof(nsl), "void __reexp_ns_m%u_c%u[Symbol.toStringTag];\n", g->mods[cp->entry_mod].runtime_name_id, g->mods[rmod].runtime_name_id);
              if (nl > 0 && (size_t)nl < sizeof(nsl)) tmt_min_buf_append(buf, (const uint8_t *)nsl, (size_t)nl);
            } else if (direct_stub_ns) {
              char nsl[96];
              int nl = snprintf(nsl, sizeof(nsl), "void __ns_exp_m%u[Symbol.toStringTag];\n", g->mods[rmod].runtime_name_id);
              if (nl > 0 && (size_t)nl < sizeof(nsl)) tmt_min_buf_append(buf, (const uint8_t *)nsl, (size_t)nl);
            }
            if (!direct_ext_ns && !direct_shared_ns && !direct_stub_ns && !hoisted_cjs_ns) {
              char nsl[96];
              int nl = (!splitting && lazy_mods && lazy_mods[rmod])
                ? snprintf(nsl, sizeof(nsl), "const __reexp_ns_m%u_%u = __lazy_ns_m%u;\n", g->mods[cp->entry_mod].runtime_name_id, reexp_ns_idx++, g->mods[rmod].runtime_name_id)
                : snprintf(nsl, sizeof(nsl), "const __reexp_ns_m%u_%u = __get_ns_m%u();\n", g->mods[cp->entry_mod].runtime_name_id, reexp_ns_idx++, g->mods[rmod].runtime_name_id);
              if (nl > 0 && (size_t)nl < sizeof(nsl)) tmt_min_buf_append(buf, (const uint8_t *)nsl, (size_t)nl);
            }
          } else if (epairs[i].decl_idx >= 0 && !splitting && lazy_mods && lazy_mods[epairs[i].mod_id] &&
                     !g->mods[epairs[i].mod_id].decls[epairs[i].decl_idx].hoist_to_chunk_top) {
            int32_t rmod = epairs[i].mod_id;
            const char *prop_name = g->mods[rmod].decls[epairs[i].decl_idx].name;
            for (uint32_t x = 0; x < g->mods[rmod].export_count; x++) {
              if (g->mods[rmod].exports[x].decl_idx == epairs[i].decl_idx && g->mods[rmod].exports[x].exported_name) {
                prop_name = g->mods[rmod].exports[x].exported_name;
                break;
              }
            }
            char lbuf[96];
            int ll = snprintf(lbuf, sizeof(lbuf), "const __reexp_lazy_m%u_%u = __lazy_ns_m%u[", g->mods[cp->entry_mod].runtime_name_id, reexp_lazy_idx++, g->mods[rmod].runtime_name_id);
            if (ll > 0 && (size_t)ll < sizeof(lbuf)) tmt_min_buf_append(buf, (const uint8_t *)lbuf, (size_t)ll);
            bnd_json_append_escaped(buf, (const uint8_t *)prop_name, strlen(prop_name));
            buf_cstr(buf, "];\n");
          } else if (epairs[i].decl_idx >= 0 &&
                     ((g->mods[epairs[i].mod_id].decls[epairs[i].decl_idx].ext_multi_star && epairs[i].mod_id != cp->entry_mod) ||
                      g->mods[epairs[i].mod_id].decls[epairs[i].decl_idx].from_ns_prop)) {
            int32_t rmod = epairs[i].mod_id;
            bool cross_entry_val = (splitting && mod_to_chunk[rmod] >= 0 && mod_to_chunk[rmod] != (int32_t)ci &&
                                    cplans[mod_to_chunk[rmod]].entry_mod == rmod);
            if (!cross_entry_val) {
              uint64_t ek = (((uint64_t)(uint32_t)rmod + 1ULL) << 32) | ((uint64_t)(uint32_t)epairs[i].decl_idx + 1ULL);
              const char *evn = g->mods[rmod].decls[epairs[i].decl_idx].ext_reexp_val_name;
              if (evn && !bnd_u64_set_has(&emitted_ext_vals, ek)) {
                if (!bnd_u64_set_add(&emitted_ext_vals, ek)) { buf->oom = true; break; }
                buf_cstr(buf, "const ");
                buf_cstr(buf, evn);
                buf_cstr(buf, " = ");
                emit_ext_multi_star_read(buf, &g->mods[rmod], epairs[i].decl_idx);
                buf_cstr(buf, ";\n");
              }
            }
          }
        }
        bnd_u64_set_free(&emitted_ext_vals);
        /* A CommonJS name is read once its module has run, as Node does after the module runs. */
        for (uint32_t i = 0, x = 0; cstar_extra && cstar_set && i < cstar_set->count; i++) {
          if (!cstar_extra[i]) continue;
          char cl[160];
          char cstar_req[64];
          int32_t cmod = cstar_set->ents[i].mod;
          int32_t cchunk = splitting ? mod_to_chunk[cmod] : -1;
          int cll;
          if (cchunk >= 0 && cchunk != (int32_t)ci && cplans[cchunk].file_name) {
            /* The CommonJS module lives in another chunk: its loader is imported under a name of this read. */
            cll = snprintf(cl, sizeof(cl), "import { __require_m%u as __cstar_m%u_%u_req } from './", g->mods[cmod].runtime_name_id,
                           g->mods[cp->entry_mod].runtime_name_id, x);
            if (cll > 0 && (size_t)cll < sizeof(cl)) tmt_min_buf_append(buf, (const uint8_t *)cl, (size_t)cll);
            BND_CHUNK_TEXT(buf, cplans[cchunk].file_name);
            buf_cstr(buf, "';\n");
            snprintf(cstar_req, sizeof(cstar_req), "__cstar_m%u_%u_req", g->mods[cp->entry_mod].runtime_name_id, x);
          } else {
            snprintf(cstar_req, sizeof(cstar_req), "__require_m%u", g->mods[cmod].runtime_name_id);
          }
          cll = snprintf(cl, sizeof(cl), "const __cstar_m%u_%u = ", g->mods[cp->entry_mod].runtime_name_id, x++);
          if (cll > 0 && (size_t)cll < sizeof(cl)) tmt_min_buf_append(buf, (const uint8_t *)cl, (size_t)cll);
          buf_cstr(buf, cstar_req);
          buf_cstr(buf, "(5, ");
          bnd_json_append_escaped(buf, (const uint8_t *)cstar_set->ents[i].prop, strlen(cstar_set->ents[i].prop));
          buf_cstr(buf, ");\n");
        }
        bool first_e = true;
        reexp_ns_idx = 0;
        reexp_lazy_idx = 0;
        for (uint32_t i = 0; i < ep_count && !buf->oom; i++) {
          if ((ep_skip && ep_skip[i]) || (ep_ambig && ep_ambig[i])) continue;
          char ns_cn[48];
          const char *cn = NULL;
          if (epairs[i].decl_idx < 0 && epairs[i].mod_id >= 0) {
            int32_t rmod = epairs[i].mod_id;
            int32_t rc = mod_to_chunk[rmod];
            bool rmod_own_ns_prop = false;
            for (uint32_t rdi = 0; rdi < g->mods[rmod].decl_count; rdi++) {
              if ((g->mods[rmod].decls[rdi].from_ns_prop || g->mods[rmod].decls[rdi].ext_needs_ns_check) && g->mods[rmod].decls[rdi].canonical_name) { rmod_own_ns_prop = true; break; }
            }
            bool direct_ext_ns = (splitting && rc >= 0 && cplans[rc].entry_mod == rmod && !g->mods[rmod].is_cjs && !g->mods[rmod].has_int_cjs_star && !rmod_own_ns_prop);
            bool direct_shared_ns = (splitting && !direct_ext_ns && rc >= 0 && rc != (int32_t)ci && !g->mods[rmod].is_cjs && split_ns_eager_exp && split_ns_eager_exp[rmod]);
            bool direct_stub_ns = (splitting && !direct_ext_ns && g->mods[rmod].is_cjs && stub_ns_imported && stub_ns_imported[rmod]);
            if (direct_ext_ns) snprintf(ns_cn, sizeof(ns_cn), "__ns_ext_m%u", g->mods[rmod].runtime_name_id);
            else if (direct_shared_ns || direct_stub_ns) snprintf(ns_cn, sizeof(ns_cn), "__ns_exp_m%u", g->mods[rmod].runtime_name_id);
            else if (hoisted_cjs_reexp_ns && hoisted_cjs_reexp_ns[rmod]) snprintf(ns_cn, sizeof(ns_cn), "__reexp_ns_m%u_c%u", g->mods[cp->entry_mod].runtime_name_id, g->mods[rmod].runtime_name_id);
            else snprintf(ns_cn, sizeof(ns_cn), "__reexp_ns_m%u_%u", g->mods[cp->entry_mod].runtime_name_id, reexp_ns_idx++);
            cn = ns_cn;
          } else if (epairs[i].decl_idx >= 0) {
            int32_t rmod = epairs[i].mod_id;
            if (!splitting && lazy_mods && lazy_mods[rmod] &&
                !g->mods[rmod].decls[epairs[i].decl_idx].hoist_to_chunk_top) {
              snprintf(ns_cn, sizeof(ns_cn), "__reexp_lazy_m%u_%u", g->mods[cp->entry_mod].runtime_name_id, reexp_lazy_idx++);
              cn = ns_cn;
            } else if (g->mods[rmod].decls[epairs[i].decl_idx].ext_multi_star ||
                       g->mods[rmod].decls[epairs[i].decl_idx].from_ns_prop) {
              bool cross_entry_val = (splitting && mod_to_chunk[rmod] >= 0 && mod_to_chunk[rmod] != (int32_t)ci &&
                                      cplans[mod_to_chunk[rmod]].entry_mod == rmod);
              if (cross_entry_val) cn = g->mods[rmod].decls[epairs[i].decl_idx].canonical_name;
              else if (rmod != cp->entry_mod || g->mods[rmod].decls[epairs[i].decl_idx].from_ns_prop) cn = g->mods[rmod].decls[epairs[i].decl_idx].ext_reexp_val_name;
            } else {
              cn = g->mods[rmod].decls[epairs[i].decl_idx].canonical_name;
            }
          }
          if (!cn) continue;
          const char *ename = epairs[i].ename;
          if (first_e) { buf_cstr(buf, "export { "); first_e = false; }
          else buf_cstr(buf, ", ");
          buf_cstr(buf, cn);
          if (strcmp(cn, ename) != 0) {
            buf_cstr(buf, " as ");
            if (bnd_is_simple_ident(ename)) buf_cstr(buf, ename);
            else bnd_json_append_escaped(buf, (const uint8_t *)ename, strlen(ename));
          }
        }
        for (uint32_t i = 0, x = 0; cstar_extra && cstar_set && i < cstar_set->count; i++) {
          if (!cstar_extra[i]) continue;
          const char *ename = cstar_set->ents[i].name;
          char cn[64];
          snprintf(cn, sizeof(cn), "__cstar_m%u_%u", g->mods[cp->entry_mod].runtime_name_id, x++);
          if (first_e) { buf_cstr(buf, "export { "); first_e = false; }
          else buf_cstr(buf, ", ");
          buf_cstr(buf, cn);
          buf_cstr(buf, " as ");
          if (bnd_is_simple_ident(ename)) buf_cstr(buf, ename);
          else bnd_json_append_escaped(buf, (const uint8_t *)ename, strlen(ename));
        }
        if (!first_e) buf_cstr(buf, " };\n");
        if (split_native_int_stars) {
          for (uint32_t pi = 0; pi < promo_chunk_cnt; pi++) {
            uint32_t tc = promo_chunks[pi];
            if (cplans[tc].file_name) {
              buf_cstr(buf, "export * from './");
              BND_CHUNK_TEXT(buf, cplans[tc].file_name);
              buf_cstr(buf, "';\n");
            }
          }
        }
      } else if (!buf->oom && opts->format == TMT_BND_FMT_CJS && (ep_count > 0 || cstar_set)) {
        for (uint32_t i = 0; i < ep_count; i++) {
          const char *ename = epairs[i].ename;
          if (ep_ambig && ep_ambig[i]) continue;
          if (epairs[i].decl_idx < 0 && epairs[i].mod_id >= 0) {
            char ns_cn[48];
            int32_t rmod = epairs[i].mod_id;
            if (!splitting && lazy_mods && lazy_mods[rmod]) snprintf(ns_cn, sizeof(ns_cn), "__lazy_ns_m%u", g->mods[rmod].runtime_name_id);
            else snprintf(ns_cn, sizeof(ns_cn), "__get_ns_m%u()", g->mods[rmod].runtime_name_id);
            buf_cstr(buf, "Object.defineProperty(exports, ");
            bnd_json_append_escaped(buf, (const uint8_t *)ename, strlen(ename));
            buf_cstr(buf, ", { __proto__: null, enumerable: true, get: () => ");
            buf_cstr(buf, ns_cn);
            buf_cstr(buf, " });\n");
          } else if (epairs[i].decl_idx >= 0) {
            int32_t rmod = epairs[i].mod_id;
            buf_cstr(buf, "Object.defineProperty(exports, ");
            bnd_json_append_escaped(buf, (const uint8_t *)ename, strlen(ename));
            buf_cstr(buf, ", { __proto__: null, enumerable: true, get: () => ");
            if (!splitting && lazy_mods && lazy_mods[rmod] &&
                !g->mods[rmod].decls[epairs[i].decl_idx].hoist_to_chunk_top) {
              const char *prop_name = g->mods[rmod].decls[epairs[i].decl_idx].name;
              for (uint32_t x = 0; x < g->mods[rmod].export_count; x++) {
                if (g->mods[rmod].exports[x].decl_idx == epairs[i].decl_idx && g->mods[rmod].exports[x].exported_name) {
                  prop_name = g->mods[rmod].exports[x].exported_name;
                  break;
                }
              }
              char pfx[48];
              snprintf(pfx, sizeof(pfx), "__lazy_ns_m%u[", g->mods[rmod].runtime_name_id);
              buf_cstr(buf, pfx);
              bnd_json_append_escaped(buf, (const uint8_t *)prop_name, strlen(prop_name));
              buf_cstr(buf, "]");
            } else if (g->mods[rmod].decls[epairs[i].decl_idx].ext_multi_star ||
                       g->mods[rmod].decls[epairs[i].decl_idx].from_ns_prop) {
              emit_ext_multi_star_read(buf, &g->mods[rmod], epairs[i].decl_idx);
            } else {
              const bnd_export_t *ext_ex = bnd_find_ext_named_reexport(&g->mods[rmod], epairs[i].decl_idx);
              if (ext_ex) emit_ext_reexp_cjs_read(buf, &g->mods[rmod], (uint32_t)rmod, (uint32_t)ext_ex->reexport_req, ext_ex->reexport_imported, ext_ex->is_ns_reexport);
              else buf_cstr(buf, g->mods[rmod].decls[epairs[i].decl_idx].canonical_name);
            }
            buf_cstr(buf, " });\n");
          }
        }
        for (uint32_t i = 0; cstar_extra && cstar_set && i < cstar_set->count; i++) {
          if (!cstar_extra[i]) continue;
          char rd[96];
          buf_cstr(buf, "Object.defineProperty(exports, ");
          bnd_json_append_escaped(buf, (const uint8_t *)cstar_set->ents[i].name, strlen(cstar_set->ents[i].name));
          snprintf(rd, sizeof(rd), ", { __proto__: null, enumerable: true, get: () => __require_m%u(2)[", g->mods[cstar_set->ents[i].mod].runtime_name_id);
          buf_cstr(buf, rd);
          bnd_json_append_escaped(buf, (const uint8_t *)cstar_set->ents[i].prop, strlen(cstar_set->ents[i].prop));
          buf_cstr(buf, "] });\n");
        }
        /* Names known only at run time: copied once the modules have run, after every static name. */
        for (uint32_t i = 0; i < cstar.dyn_count; i++) {
          char dl[320];
          int dll = snprintf(dl, sizeof(dl), "{ const __s = __require_m%u(2); for (const __k of Object.keys(__s)) if (__k !== \"default\" && "
                             "!Object.prototype.hasOwnProperty.call(exports, __k)) Object.defineProperty(exports, __k, { __proto__: null, enumerable: true, get: () => __s[__k] }); }\n",
                             g->mods[cstar.dyn_mods[i]].runtime_name_id);
          if (dll > 0 && (size_t)dll < sizeof(dl)) tmt_min_buf_append(buf, (const uint8_t *)dl, (size_t)dll);
          else buf->oom = true;
        }
      } else if (!buf->oom && opts->format == TMT_BND_FMT_IIFE && opts->global_name && opts->global_name[0] && (ep_count > 0 || cstar_set)) {
        bool first_e = true;
        /* Names known only at run time are copied onto the object once the modules have run. */
        if (cstar.dyn_count > 0U) {
          buf_cstr(buf, "return ((__e) => { ");
          for (uint32_t i = 0; i < cstar.dyn_count; i++) {
            char dl[320];
            int dll = snprintf(dl, sizeof(dl), "{ const __s = __require_m%u(2); for (const __k of Object.keys(__s)) if (__k !== \"default\" && "
                               "!Object.prototype.hasOwnProperty.call(__e, __k)) Object.defineProperty(__e, __k, { __proto__: null, enumerable: true, get: () => __s[__k] }); } ",
                               g->mods[cstar.dyn_mods[i]].runtime_name_id);
            if (dll > 0 && (size_t)dll < sizeof(dl)) tmt_min_buf_append(buf, (const uint8_t *)dl, (size_t)dll);
            else buf->oom = true;
          }
          buf_cstr(buf, "return __e; })({");
          first_e = false;
        }
        bool first_member = true;
        for (uint32_t i = 0; i < ep_count; i++) {
          char ns_cn[48];
          const char *cn = NULL;
          if (ep_ambig && ep_ambig[i]) continue;
          if (epairs[i].decl_idx < 0 && epairs[i].mod_id >= 0) {
            int32_t rmod = epairs[i].mod_id;
            if (!splitting && lazy_mods && lazy_mods[rmod]) snprintf(ns_cn, sizeof(ns_cn), "__lazy_ns_m%u", g->mods[rmod].runtime_name_id);
            else snprintf(ns_cn, sizeof(ns_cn), "__get_ns_m%u()", g->mods[rmod].runtime_name_id);
            cn = ns_cn;
          } else if (epairs[i].decl_idx >= 0) {
            cn = g->mods[epairs[i].mod_id].decls[epairs[i].decl_idx].canonical_name;
          }
          if (!cn) continue;
          const char *ename = epairs[i].ename;
          /* A getter, not a copy: an export is a live binding, as in the `exports` of the cjs format. As an
           * accessor, `__proto__` is an own property and does not set the prototype. */
          if (first_e) { buf_cstr(buf, "return { "); first_e = false; }
          else if (!first_member) buf_cstr(buf, ", ");
          else buf_cstr(buf, " ");
          first_member = false;
          buf_cstr(buf, "get ");
          if (bnd_is_simple_ident(ename)) {
            buf_cstr(buf, ename);
          } else {
            tmt_min_buf_push(buf, '[');
            bnd_json_append_escaped(buf, (const uint8_t *)ename, strlen(ename));
            tmt_min_buf_push(buf, ']');
          }
          buf_cstr(buf, "() { return ");
          if (epairs[i].decl_idx >= 0 &&
              (g->mods[epairs[i].mod_id].decls[epairs[i].decl_idx].ext_multi_star ||
               g->mods[epairs[i].mod_id].decls[epairs[i].decl_idx].from_ns_prop)) {
            emit_ext_multi_star_read(buf, &g->mods[epairs[i].mod_id], epairs[i].decl_idx);
          } else {
            buf_cstr(buf, cn);
          }
          buf_cstr(buf, "; }");
        }
        for (uint32_t i = 0; cstar_extra && cstar_set && i < cstar_set->count; i++) {
          if (!cstar_extra[i]) continue;
          const char *ename = cstar_set->ents[i].name;
          if (first_e) { buf_cstr(buf, "return { "); first_e = false; }
          else if (!first_member) buf_cstr(buf, ", ");
          else buf_cstr(buf, " ");
          first_member = false;
          buf_cstr(buf, "get ");
          if (bnd_is_simple_ident(ename)) {
            buf_cstr(buf, ename);
          } else {
            tmt_min_buf_push(buf, '[');
            bnd_json_append_escaped(buf, (const uint8_t *)ename, strlen(ename));
            tmt_min_buf_push(buf, ']');
          }
          char rd[64];
          snprintf(rd, sizeof(rd), "() { return __require_m%u(2)[", g->mods[cstar_set->ents[i].mod].runtime_name_id);
          buf_cstr(buf, rd);
          bnd_json_append_escaped(buf, (const uint8_t *)cstar_set->ents[i].prop, strlen(cstar_set->ents[i].prop));
          buf_cstr(buf, "]; }");
        }
        if (cstar.dyn_count > 0U) buf_cstr(buf, " });\n");
        else if (!first_e) buf_cstr(buf, " };\n");
      }
      /* Forward any direct or transitive external `export * from '<ext>'` on ESM & CJS entries */
      if (!buf->oom && (opts->format == TMT_BND_FMT_ESM || opts->format == TMT_BND_FMT_CJS)) {
        uint8_t *sx_vis = (uint8_t *)calloc(g->mod_count ? g->mod_count : 1U, 1U);
        uint32_t *sx_q = (uint32_t *)malloc((size_t)(g->mod_count ? g->mod_count : 1U) * sizeof(uint32_t));
        if (!sx_vis || !sx_q) {
          buf->oom = true;
        } else {
          uint32_t sh = 0U, st_q = 0U;
          sx_vis[cp->entry_mod] = 1U;
          sx_q[st_q++] = (uint32_t)cp->entry_mod;
          while (sh < st_q) {
            uint32_t u = sx_q[sh++];
            const bnd_mod_t *um = &g->mods[u];
            for (uint32_t r = 0; r < um->req_count; r++) {
              const bnd_req_t *rq = &um->reqs[r];
              if (!rq->is_star_reexport) continue;
              if (rq->is_external && rq->specifier) {
                if (opts->format == TMT_BND_FMT_ESM) {
                  buf_cstr(buf, "export * from ");
                  bnd_json_append_escaped(buf, (const uint8_t *)rq->specifier, strlen(rq->specifier));
                  emit_external_reexport_attrs(buf, um, rq);
                  buf_cstr(buf, ";\n");
                } else {
                  buf_cstr(buf, "{ const __ext = ");
                  buf_cstr(buf, cjs_req_name);
                  buf_cstr(buf, "(");
                  bnd_json_append_escaped(buf, (const uint8_t *)rq->specifier, strlen(rq->specifier));
                  buf_cstr(buf, "); if (__ext && (typeof __ext === \"object\" || typeof __ext === \"function\")) for (const __k of Object.keys(__ext)) if (__k !== \"default\" && !Object.prototype.hasOwnProperty.call(exports, __k)) Object.defineProperty(exports, __k, { __proto__: null, enumerable: true, get: () => __ext[__k] }); }\n");
                }
              } else if (rq->target_mod >= 0 && !sx_vis[rq->target_mod]) {
                int32_t tc = mod_to_chunk[rq->target_mod];
                if (split_native_int_stars && tc >= 0 && tc != (int32_t)ci && cplans[tc].entry_mod == rq->target_mod) continue;
                sx_vis[rq->target_mod] = 1U;
                sx_q[st_q++] = (uint32_t)rq->target_mod;
              }
            }
          }
        }
        free(sx_q);
        free(sx_vis);
      }
      free(ep_skip);
      free(ep_ambig);
      free(cstar_extra);
      bnd_cstar_ctx_free(&cstar);
      free(promo_chunks);
      if (cc->esm_strict_open) {
        buf_cstr(buf, cc->wrap_cjs_esm_strict ? "})(typeof require === \"function\" ? require : void 0);\n" : "})();\n");
        cc->esm_strict_open = false;
        bnd_chunk_sync_lines(cc, -1, 0);
      }
    } else if (cp->entry_mod >= 0 && g->mods[cp->entry_mod].is_cjs) {
      char line[96];
      /* The ES modules of the chunk have run; the CommonJS entry runs outside their strict function. */
      if (cc->esm_strict_open) {
        buf_cstr(buf, "})();\n");
        cc->esm_strict_open = false;
        bnd_chunk_sync_lines(cc, -1, 0);
      }
      if (opts->format == TMT_BND_FMT_CJS) {
        int ll = snprintf(line, sizeof(line), "module.exports = __require_m%u();\n", g->mods[cp->entry_mod].runtime_name_id);
        tmt_min_buf_append(buf, (const uint8_t *)line, (size_t)ll);
      } else if (opts->format == TMT_BND_FMT_ESM) {
        /* Execute CJS chunk eagerly ONLY when it is an entry/dynamic-entry OR statically `import`-ed by an ESM module.
         * CJS chunks reached solely via CJS `require()` export `__require_mK` lazily so conditional/cyclic `require()` works! */
        bool eager_cjs = cp->is_entry || cp->is_dynamic;
        if (!eager_cjs && splitting && cplan_count > 1U) {
          for (uint32_t om = 0; om < g->mod_count && !eager_cjs; om++) {
            if (!g->mods[om].any_live || g->mods[om].is_cjs) continue;
            for (uint32_t r = 0; r < g->mods[om].req_count; r++) {
              bnd_req_t *rq = &g->mods[om].reqs[r];
              if ((rq->kind == BND_REQ_IMPORT || rq->kind == BND_REQ_REEXPORT) && rq->target_mod == cp->entry_mod) {
                eager_cjs = true;
                break;
              }
            }
          }
        }
        int32_t wrapper_ci = mod_to_chunk[cp->entry_mod];
        if (eager_cjs && wrapper_ci >= 0 && (uint32_t)wrapper_ci != ci && (uint32_t)wrapper_ci < cplan_count) {
          /* Facade of a CommonJS entry whose wrapper was moved to a definition chunk (bnd_split_isolate_cjs) */
          int il = snprintf(line, sizeof(line), "import { __require_m%u } from './", g->mods[cp->entry_mod].runtime_name_id);
          tmt_min_buf_append(buf, (const uint8_t *)line, (size_t)il);
          BND_CHUNK_TEXT(buf, cplans[wrapper_ci].file_name);
          buf_cstr(buf, "';\n");
        }
        if (eager_cjs) {
          uint32_t erid = g->mods[cp->entry_mod].runtime_name_id;
          if (splitting && bnd_u32_index(c->entry_mods, opts->entry_count, (uint32_t)cp->entry_mod) < opts->entry_count) {
            bnd_cjs_names_t entry_cnames;
            memset(&entry_cnames, 0, sizeof(entry_cnames));
            bnd_scan_cjs_export_names(&g->mods[cp->entry_mod], &entry_cnames);
            if (entry_cnames.count > 0U) {
              int dl = snprintf(line, sizeof(line), "const __cjs_d_m%u = __require_m%u(4);\nexport default __cjs_d_m%u;\n", erid, erid, erid);
              tmt_min_buf_append(buf, (const uint8_t *)line, (size_t)dl);
              bool any_named = false;
              for (uint32_t ci2 = 0; ci2 < entry_cnames.count; ci2++) {
                const char *nm = entry_cnames.names[ci2];
                if (!nm || strcmp(nm, "default") == 0) continue;
                any_named = true;
                char eline[320];
                int vl = snprintf(eline, sizeof(eline), "const __cjs_e_m%u_%u = (() => { try { var _d = __cjs_d_m%u != null && (typeof __cjs_d_m%u === \"object\" || typeof __cjs_d_m%u === \"function\") ? Object.getOwnPropertyDescriptor(__cjs_d_m%u, ", erid, ci2, erid, erid, erid, erid);
                tmt_min_buf_append(buf, (const uint8_t *)eline, (size_t)vl);
                bnd_json_append_escaped(buf, (const uint8_t *)nm, strlen(nm));
                buf_cstr(buf, ") : 0; return _d && _d.enumerable && !_d.get && !_d.set ? _d.value : void 0; } catch (_) { return void 0; } })();\n");
              }
              if (any_named) {
                buf_cstr(buf, "export { ");
                bool first_en = true;
                for (uint32_t ci2 = 0; ci2 < entry_cnames.count; ci2++) {
                  const char *nm = entry_cnames.names[ci2];
                  if (!nm || strcmp(nm, "default") == 0) continue;
                  if (!first_en) buf_cstr(buf, ", ");
                  first_en = false;
                  int vl = snprintf(line, sizeof(line), "__cjs_e_m%u_%u as ", erid, ci2);
                  tmt_min_buf_append(buf, (const uint8_t *)line, (size_t)vl);
                  if (nm[0] && bnd_is_simple_ident(nm)) buf_cstr(buf, nm);
                  else bnd_json_append_escaped(buf, (const uint8_t *)nm, strlen(nm));
                }
                buf_cstr(buf, " };\n");
              }
            } else {
              int ll = snprintf(line, sizeof(line), "export default __require_m%u(4);\n", erid);
              tmt_min_buf_append(buf, (const uint8_t *)line, (size_t)ll);
            }
            bnd_cjs_names_free(&entry_cnames);
          } else {
            int ll = snprintf(line, sizeof(line), "export default __require_m%u(4);\n", erid);
            tmt_min_buf_append(buf, (const uint8_t *)line, (size_t)ll);
          }
        }
        if (splitting && (cplan_count > 1U || g->mods[cp->entry_mod].dyn_ns_chunk_name)) {
          int rl = snprintf(line, sizeof(line), "export { __require_m%u };\n", g->mods[cp->entry_mod].runtime_name_id);
          tmt_min_buf_append(buf, (const uint8_t *)line, (size_t)rl);
        }
      } else {
        int ll = snprintf(line, sizeof(line), "return __require_m%u();\n", g->mods[cp->entry_mod].runtime_name_id);
        tmt_min_buf_append(buf, (const uint8_t *)line, (size_t)ll);
      }
    }
}

/* Closes the strict function if the entry did not, and writes what other chunks import from this one. */
static void tmt_chunk_emit_shared_exports(TmtBundleCtx *c, TmtChunkCtx *cc) {
    const bnd_graph_t *g = &c->g;
    const bnd_chunk_plan_t *cp = cc->cp;
    tmt_min_buf_t *buf = &cc->text.buf;
    const uint8_t *split_ns_cross = c->split_ns_cross;
    const uint8_t *split_ns_eager_exp = c->split_ns_eager_exp;
    if (cc->esm_strict_open) {
      buf_cstr(buf, cc->wrap_cjs_esm_strict ? "})(typeof require === \"function\" ? require : void 0);\n" : "})();\n");
      cc->esm_strict_open = false;
      bnd_chunk_sync_lines(cc, -1, 0);
    }

    /* Cross-chunk exports for shared chunks (and cross-chunk / dynamic-CJS-star `__get_ns_m<id>` helpers on any chunk) */
    if (c->splitting) {
      tmt_min_buf_t slist;
      tmt_min_buf_init(&slist);
      if (c->cplan_count > 1U && cp->entry_mod < 0) {
        for (uint32_t i = 0; i < cp->mod_count; i++) {
          uint32_t mid = cp->mods[i];
          const bnd_mod_t *m = &g->mods[mid];
          if (m->is_cjs) {
            char rn[48];
            int rl = snprintf(rn, sizeof(rn), "__require_m%u", g->mods[mid].runtime_name_id);
            if (rl > 0 && (size_t)rl < sizeof(rn)) {
              if (slist.len > 0) tmt_min_buf_append(&slist, (const uint8_t *)", ", 2U);
              tmt_min_buf_append(&slist, (const uint8_t *)rn, (size_t)rl);
            }
          }
          for (uint32_t d = 0; d < m->decl_count; d++) {
            if (m->decls[d].is_exported && m->decls[d].canonical_name) {
              if (slist.len > 0) tmt_min_buf_append(&slist, (const uint8_t *)", ", 2U);
              tmt_min_buf_append(&slist, (const uint8_t *)m->decls[d].canonical_name, strlen(m->decls[d].canonical_name));
            }
          }
        }
      }
      if (split_ns_cross) {
        for (uint32_t i = 0; i < cp->mod_count; i++) {
          uint32_t mid = cp->mods[i];
          if (!split_ns_cross[mid]) continue;
          char gl_loc[48];
          snprintf(gl_loc, sizeof(gl_loc), "__get_ns_m%u", g->mods[mid].runtime_name_id);
          const char *gl_exp = g->mods[mid].aux_ns_get_name ? g->mods[mid].aux_ns_get_name : gl_loc;
          if (slist.len > 0) tmt_min_buf_append(&slist, (const uint8_t *)", ", 2U);
          buf_cstr(&slist, gl_loc);
          if (strcmp(gl_loc, gl_exp) != 0) { buf_cstr(&slist, " as "); buf_cstr(&slist, gl_exp); }
          if (!g->mods[mid].is_cjs && split_ns_eager_exp && split_ns_eager_exp[mid]) {
            char el_loc[48];
            snprintf(el_loc, sizeof(el_loc), "__ns_exp_m%u", g->mods[mid].runtime_name_id);
            const char *el_exp = g->mods[mid].aux_ns_exp_name ? g->mods[mid].aux_ns_exp_name : el_loc;
            tmt_min_buf_append(&slist, (const uint8_t *)", ", 2U);
            buf_cstr(&slist, el_loc);
            if (strcmp(el_loc, el_exp) != 0) { buf_cstr(&slist, " as "); buf_cstr(&slist, el_exp); }
          }
        }
      }
      if (slist.oom) buf->oom = true;
      else if (slist.len > 0) {
        tmt_min_buf_append(buf, (const uint8_t *)"export { ", 9U);
        tmt_min_buf_append(buf, slist.data, slist.len);
        tmt_min_buf_append(buf, (const uint8_t *)" };\n", 4U);
      }
      tmt_min_buf_free(&slist);
    }

    if (c->opts->format == TMT_BND_FMT_IIFE) {
      buf_cstr(buf, "})(");
      /* An IIFE is a browser script: no string compilation (`eval`), which a Content-Security-Policy
       * without 'unsafe-eval' would refuse and report. The reader is an arrow passed in from the
       * script's top level, so it sees the global lexical environment directly. */
      if (cc->need_args_helper) buf_cstr(buf, SCRIPT_ARGS);
      buf_cstr(buf, ");\n");
    }
}

/* Minifies the chunk, builds its source map and hands both to `out->chunks`. */
static bool tmt_chunk_finish(TmtBundleCtx *c, TmtChunkCtx *cc) {
    const tmt_bnd_options_t *opts = c->opts;
    tmt_bnd_result_t *out = c->out;
    const bnd_chunk_plan_t *cp = cc->cp;
    tmt_bnd_chunk_t *ch = cc->ch;
    tmt_min_buf_t *buf = &cc->text.buf;
    bnd_chunk_sync_lines(cc, -1, 0);

    if (cc->sm_oom || buf->oom) {
      tmt_bnd_result_free(out);
      out->error_message = bnd_strdup("Out of memory assembling chunk");
      return false;
    }

    /* Inline Zero-Copy Minification or Define Replacement (with optional SourceMap composition!) */
    tmt_min_map_t min_map;
    tmt_min_map_init(&min_map);
    bool did_minify = false;
    char *min_err = NULL; /* why minifying failed */
    if ((opts->flags & TMT_BND_OPT_MINIFY) || opts->define_count > 0) {
      /* Without `minify`, only the defines are replaced and the conditions they decide folded: names and other
       * syntax stay as written. */
      uint32_t mflags = bnd_chunk_minify_flags((opts->flags & TMT_BND_OPT_MINIFY) != 0, (opts->flags & TMT_BND_OPT_KEEP_NAMES) != 0,
                                               (opts->flags & TMT_BND_OPT_KEEP_LEGAL) != 0, opts->format == TMT_BND_FMT_ESM);
      tmt_minify_opts_t mopts = { mflags, opts->defines, opts->define_count };
      if (bnd_minify_chunk(buf, &mopts, cc->want_sm ? &min_map : NULL, ch->file_name, &min_err)) did_minify = true;
      else buf->oom = true;
    }

    if (buf->oom) {
      tmt_min_map_free(&min_map);
      tmt_bnd_result_free(out);
      out->error_message = min_err ? min_err : bnd_strdup("Out of memory assembling bundle output");
      return false;
    }

    /* From here on the chunk owns the code */
    ch->code = buf->data;
    ch->code_len = buf->len;
    tmt_min_buf_init(buf);

    if (cc->want_sm) {
      if (min_map.oom || !build_sourcemap_v3(ch->file_name, &c->g, cp->mods, cp->mod_count, cc->text.lines, cc->text.line_count,
                                             did_minify ? &min_map : NULL, &ch->map, &ch->map_len)) {
        tmt_min_map_free(&min_map);
        tmt_bnd_result_free(out);
        out->error_message = bnd_strdup("Out of memory generating source map");
        return false;
      }
    }
    tmt_min_map_free(&min_map);
    return true;
}

/* Adds the chunks that wrap a namespace for `import()`, then moves every extra chunk (these and the helper chunks of
 * `tmt_chunk_link_imports`) behind the planned ones in `out->chunks`. */
static bool tmt_bundle_append_extra_chunks(TmtBundleCtx *c) {
  const tmt_bnd_options_t *opts = c->opts;
  tmt_bnd_result_t *out = c->out;
  const bnd_graph_t *g = &c->g;
  const bnd_chunk_plan_t *cplans = c->cplans;
  const uint32_t cplan_count = c->cplan_count;
  const int32_t *mod_to_chunk = c->mod_to_chunk;
  if (c->splitting) {
    bool want_sm_dyn = (opts->flags & TMT_BND_OPT_SOURCEMAP) != 0;
    for (uint32_t dmid = 0; dmid < g->mod_count; dmid++) {
      if (!g->mods[dmid].dyn_ns_chunk_name) continue;
      int32_t tci = mod_to_chunk[dmid];
      if (tci < 0 || (uint32_t)tci >= cplan_count || !cplans[tci].file_name) continue;
      char fallback_gn[48];
      const char *gn = g->mods[dmid].aux_ns_get_name;
      if (!gn) { snprintf(fallback_gn, sizeof(fallback_gn), "__get_ns_m%u", g->mods[dmid].runtime_name_id); gn = fallback_gn; }
      tmt_min_buf_t wbuf;
      tmt_min_buf_init(&wbuf);
      if (g->mods[dmid].is_cjs) {
        char req_imp[96];
        int rl = snprintf(req_imp, sizeof(req_imp), "import { __require_m%u as __r, ", g->mods[dmid].runtime_name_id);
        tmt_min_buf_append(&wbuf, (const uint8_t *)req_imp, (size_t)rl);
        buf_cstr(&wbuf, gn);
        buf_cstr(&wbuf, " as __g } from './");
        BND_CHUNK_TEXT(&wbuf, cplans[tci].file_name);
        buf_cstr(&wbuf, "';\n__r(4);\nconst __ns = __g();\nvoid __ns[Symbol.toStringTag];\nexport default () => __ns;\n");
      } else {
        buf_cstr(&wbuf, "import { ");
        buf_cstr(&wbuf, gn);
        buf_cstr(&wbuf, " as __g } from './");
        BND_CHUNK_TEXT(&wbuf, cplans[tci].file_name);
        buf_cstr(&wbuf, "';\nexport default __g;\n");
      }
      tmt_min_map_t wmin_map;
      tmt_min_map_init(&wmin_map);
      bool w_did_min = false;
      char *wmin_err = NULL;
      if (!wbuf.oom && (opts->flags & TMT_BND_OPT_MINIFY)) {
        uint32_t wmflags = bnd_chunk_minify_flags(true, (opts->flags & TMT_BND_OPT_KEEP_NAMES) != 0,
                                                  (opts->flags & TMT_BND_OPT_KEEP_LEGAL) != 0, true);
        tmt_minify_opts_t wmopts = { wmflags, opts->defines, opts->define_count };
        if (bnd_minify_chunk(&wbuf, &wmopts, want_sm_dyn ? &wmin_map : NULL, g->mods[dmid].dyn_ns_chunk_name, &wmin_err)) {
          w_did_min = true;
        } else {
          wbuf.oom = true;
        }
      }
      if (wbuf.oom) {
        tmt_min_map_free(&wmin_map);
        tmt_min_buf_free(&wbuf);
        tmt_bnd_result_free(out);
        out->error_message = wmin_err ? wmin_err : bnd_strdup("Out of memory generating dynamic namespace wrapper chunk");
        return false;
      }
      if (c->extra_chunk_count >= c->extra_chunk_cap) {
        uint32_t nc = bnd_grow_cap(c->extra_chunk_cap, 4U);
        tmt_bnd_chunk_t *na = (tmt_bnd_chunk_t *)realloc(c->extra_chunks, (size_t)nc * sizeof(tmt_bnd_chunk_t));
        if (!na) {
          tmt_min_map_free(&wmin_map);
          tmt_min_buf_free(&wbuf);
          tmt_bnd_result_free(out);
          out->error_message = bnd_strdup("Out of memory allocating dynamic namespace wrapper chunk");
          return false;
        }
        c->extra_chunks = na;
        c->extra_chunk_cap = nc;
      }
      char *wfn = bnd_strdup(g->mods[dmid].dyn_ns_chunk_name);
      if (!wfn) {
        tmt_min_map_free(&wmin_map);
        tmt_min_buf_free(&wbuf);
        tmt_bnd_result_free(out);
        out->error_message = bnd_strdup("Out of memory duplicating dynamic namespace wrapper chunk name");
        return false;
      }
      tmt_bnd_chunk_t *ech = &c->extra_chunks[c->extra_chunk_count++];
      memset(ech, 0, sizeof(*ech));
      ech->file_name = wfn;
      ech->code = wbuf.data;
      ech->code_len = wbuf.len;
      if (want_sm_dyn) {
        sm_line_map_t w_sm[2] = { { -1, 0, 0, -1 }, { -1, 0, 0, -1 } };
        if (wmin_map.oom || !build_sourcemap_v3(ech->file_name, g, NULL, 0U, w_sm, 2U,
                                                w_did_min ? &wmin_map : NULL, &ech->map, &ech->map_len)) {
          tmt_min_map_free(&wmin_map);
          tmt_bnd_result_free(out);
          out->error_message = bnd_strdup("Out of memory generating dynamic namespace wrapper source map");
          return false;
        }
      }
      tmt_min_map_free(&wmin_map);
    }
  }

  if (c->extra_chunk_count > 0U) {
    tmt_bnd_chunk_t *merged = (tmt_bnd_chunk_t *)realloc(out->chunks, (size_t)(cplan_count + c->extra_chunk_count) * sizeof(tmt_bnd_chunk_t));
    if (!merged) {
      tmt_bnd_result_free(out);
      out->error_message = bnd_strdup("Out of memory appending CJS re-export chunks");
      return false;
    }
    memcpy(merged + cplan_count, c->extra_chunks, (size_t)c->extra_chunk_count * sizeof(tmt_bnd_chunk_t));
    out->chunks = merged;
    out->chunk_count = cplan_count + c->extra_chunk_count;
    free(c->extra_chunks);
    c->extra_chunks = NULL;
    c->extra_chunk_count = c->extra_chunk_cap = 0;
  }
  return true;
}

/* Writes output chunk `ci`. The steps share `cc` and never free it: it is released here, on success and on failure.
 * A step that runs out of memory while writing marks `cc.text.buf`, and `tmt_chunk_finish` reports it. */
static bool tmt_bundle_emit_chunk(TmtBundleCtx *c, uint32_t ci) {
  TmtChunkCtx cc;
  memset(&cc, 0, sizeof(cc));
  cc.cp = &c->cplans[ci];
  cc.ch = &c->out->chunks[ci];
  cc.ci = ci;
  cc.want_sm = (c->opts->flags & TMT_BND_OPT_SOURCEMAP) != 0;
  tmt_min_buf_init(&cc.text.buf);
  tmt_min_buf_init(&cc.lazy_text.buf);
  tmt_min_buf_init(&cc.ext_ns_tail);

  bool ok = tmt_chunk_begin(c, &cc);
  /* A stub chunk is complete after its first step: it only runs one CommonJS module of another chunk. */
  if (ok && cc.cp->stub_cjs_mod_plus1 == 0U) {
    ok = tmt_chunk_link_imports(c, &cc) && tmt_chunk_emit_helpers(c, &cc);
    if (ok) {
      tmt_chunk_register_lazy(c, &cc);
      tmt_chunk_emit_prologue(c, &cc);
      tmt_chunk_emit_bodies(c, &cc);
      tmt_chunk_emit_entry_exports(c, &cc);
      tmt_chunk_emit_shared_exports(c, &cc);
    }
  }
  ok = ok && tmt_chunk_finish(c, &cc);

  tmt_min_buf_free(&cc.text.buf);
  free(cc.text.lines);
  tmt_min_buf_free(&cc.lazy_text.buf);
  free(cc.lazy_text.lines);
  tmt_min_buf_free(&cc.ext_ns_tail);
  bnd_u64_set_free(&cc.ext_ns_declared);
  free(cc.hoisted_cjs_reexp_ns);
  free(cc.stub_ns_imported);
  free(cc.static_ns_needed);
  free(cc.eager_async);
  free(cc.eager_fulfill_at);
  free(cc.cjs_acts);
  free(cc.cjs_req_ns);
  return ok;
}

/* Bundles `opts->entries` into `out->chunks`. Every phase reads and extends `TmtBundleCtx`; a phase that fails sets
 * `out->error_message` and returns false. What the phases allocated is released here, on success and on failure. */
static bool bnd_bundle_run_resolved(const tmt_bnd_options_t *opts, tmt_bnd_result_t *out);

/* A caller that has no `platform` and `conditions` fields to fill, as the Node-API layer, passes the platform as flag
 * bits and each condition as an `externals` entry behind TMT_BND_CONDITION_PREFIX. Moves them to their fields. */
bool tmt_bundle_run(const tmt_bnd_options_t *opts, tmt_bnd_result_t *out) {
  tmt_bnd_result_init(out);
  if (!opts || opts->entry_count == 0) {
    out->error_message = bnd_strdup("At least one entry point is required");
    return false;
  }
  tmt_bnd_options_t eff = *opts;
  if ((opts->flags & TMT_BND_OPT_PLATFORM_BROWSER) != 0) eff.platform = TMT_BND_PLATFORM_BROWSER;
  else if ((opts->flags & TMT_BND_OPT_PLATFORM_NEUTRAL) != 0) eff.platform = TMT_BND_PLATFORM_NEUTRAL;
  const size_t pl = sizeof(TMT_BND_CONDITION_PREFIX) - 1U;
  uint32_t passed = 0;
  for (uint32_t i = 0; i < opts->external_count; i++) {
    if (strncmp(opts->externals[i], TMT_BND_CONDITION_PREFIX, pl) == 0) passed++;
  }
  if (passed == 0U) return bnd_bundle_run_resolved(&eff, out);
  /* One array for both lists: the externals from its start, the conditions behind them. */
  const char **names = (const char **)malloc(((size_t)opts->external_count + opts->condition_count) * sizeof(char *));
  if (!names) {
    out->error_message = bnd_strdup("Out of memory reading the bundle options");
    return false;
  }
  uint32_t ext = 0, cond = opts->external_count - passed;
  eff.externals = names;
  eff.conditions = names + cond;
  eff.external_count = cond;
  eff.condition_count = passed + opts->condition_count;
  for (uint32_t i = 0; i < opts->external_count; i++) {
    const char *name = opts->externals[i];
    if (strncmp(name, TMT_BND_CONDITION_PREFIX, pl) == 0) names[cond++] = name + pl;
    else names[ext++] = name;
  }
  for (uint32_t i = 0; i < opts->condition_count; i++) names[cond++] = opts->conditions[i];
  const bool ok = bnd_bundle_run_resolved(&eff, out);
  free(names);
  return ok;
}

static bool bnd_bundle_run_resolved(const tmt_bnd_options_t *opts, tmt_bnd_result_t *out) {

  if (opts->format == TMT_BND_FMT_IIFE && opts->global_name && opts->global_name[0] &&
      !bnd_global_name_is_valid(opts->global_name)) {
    char err[400];
    snprintf(err, sizeof(err), "globalName '%.200s' is not a valid name: use identifiers separated by dots, such as 'a.b.Lib'",
             opts->global_name);
    out->error_message = bnd_strdup(err);
    return false;
  }

  bool splitting = (opts->flags & TMT_BND_OPT_SPLITTING) != 0;
  if (splitting && opts->format != TMT_BND_FMT_ESM) {
    out->error_message = bnd_strdup("Code splitting is only supported for format 'esm'");
    return false;
  }

  TmtBundleCtx c;
  memset(&c, 0, sizeof(c));
  c.opts = opts;
  c.out = out;
  c.splitting = splitting;
  c.conc = opts->concurrency ? opts->concurrency : 4U;

  bool ok = tmt_bundle_load_graph(&c) &&              /* Stage 1: read, lower and parse every reachable module */
            tmt_bundle_bind_cjs_reexports(&c) &&      /*          names re-exported from CommonJS and external modules */
            tmt_bundle_bind_star_reexports(&c) &&     /* Stage 2: names that only an `export *` provides */
            tmt_bundle_link_and_order(&c) &&          /*          link imports, tree shaking, evaluation order */
            tmt_bundle_plan_chunks(&c) &&             /* Stage 4: which module goes into which chunk */
            tmt_bundle_assign_names(&c) &&            /* Stage 5a: names without collisions */
            tmt_bundle_mark_lazy_modules(&c) &&       /*          modules that `import()` evaluates later */
            tmt_bundle_check_eval_and_stars(&c) &&    /*          input whose bundle would misbehave */
            tmt_bundle_emit_modules(&c) &&            /* Stage 5b: code of every module, in parallel */
            tmt_bundle_mark_split_namespaces(&c);     /* Stage 5c: owners of namespace objects shared by chunks */
  for (uint32_t ci = 0; ok && ci < c.cplan_count; ci++) ok = tmt_bundle_emit_chunk(&c, ci);
  ok = ok && tmt_bundle_append_extra_chunks(&c);

  for (uint32_t i = 0; i < c.extra_chunk_count; i++) {
    free(c.extra_chunks[i].file_name);
    free(c.extra_chunks[i].code);
    free(c.extra_chunks[i].map);
  }
  free(c.extra_chunks);
  free(c.split_ns_owner);
  free(c.split_ns_cross);
  free(c.split_ns_eager_exp);
  free(c.dyn_targets);
  free(c.lazy_mods);
  free(c.eager_eval_mods);
  for (uint32_t ci = 0; ci < c.cplan_count; ci++) {
    free(c.cplans[ci].mods);
    free(c.cplans[ci].file_name);
  }
  free(c.cplans);
  free(c.mod_to_chunk);
  free(c.exec_order);
  free(c.vis);
  free(c.entry_mods);
  c.g.ext_cache = NULL;
  ext_exp_cache_free(&c.ext_cache);
  graph_free(&c.g);
  return ok;
}
