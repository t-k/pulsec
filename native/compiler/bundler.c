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
  memset(res, 0, sizeof(*res));
}

/* -------------------------------------------------------------------------
 * Path Normalization & Runtime-Only Native Resolver (excludes .d.ts!)
 * ------------------------------------------------------------------------- */

static bool path_is_abs(const char *p) {
  if (!p || !p[0]) return false;
  if (p[0] == '/' || p[0] == '\\') return true;
  if (((p[0] >= 'A' && p[0] <= 'Z') || (p[0] >= 'a' && p[0] <= 'z')) &&
      p[1] == ':' && (p[2] == '/' || p[2] == '\\')) return true;
  return false;
}

static bool path_is_decl_file(const char *p) {
  size_t n = strlen(p);
  if (n >= 5U && memcmp(p + n - 5U, ".d.ts", 5U) == 0) return true;
  if (n >= 6U && (memcmp(p + n - 6U, ".d.mts", 6U) == 0 || memcmp(p + n - 6U, ".d.cts", 6U) == 0)) return true;
  return false;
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
  const char *slash = strrchr(p, '/');
  if (!slash) return bnd_strdup(".");
  if (slash == p) return bnd_strdup("/");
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

static bool is_relative_spec(const char *spec) {
  return (spec[0] == '.' && (spec[1] == '/' || spec[1] == '\0' || (spec[1] == '.' && (spec[2] == '/' || spec[2] == '\0'))));
}

static bool is_node_builtin(const char *spec) {
  if (strncmp(spec, "node:", 5U) == 0) return true;
  static const char *const BUILTINS[] = {
    "assert", "buffer", "child_process", "cluster", "console", "crypto", "dgram", "dns",
    "events", "fs", "http", "http2", "https", "module", "net", "os", "path", "perf_hooks",
    "process", "querystring", "readline", "stream", "string_decoder", "timers", "tls",
    "tty", "url", "util", "v8", "vm", "worker_threads", "zlib",
  };
  for (size_t i = 0; i < sizeof(BUILTINS) / sizeof(BUILTINS[0]); i++) {
    if (strcmp(spec, BUILTINS[i]) == 0) return true;
  }
  return false;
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

static int8_t bool_cache_get(const bnd_bool_cache_t *c, uint64_t h) {
  if (!c->slots || !c->cap) return -1;
  if (!h) h = 1ULL;
  uint32_t mask = c->cap - 1U;
  uint32_t idx = (uint32_t)h & mask;
  for (uint32_t p = 0; p < c->cap; p++) {
    if (c->slots[idx].val < 0) return -1;
    if (c->slots[idx].hash == h) return c->slots[idx].val;
    idx = (idx + 1U) & mask;
  }
  return -1;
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
  const tmt_bnd_options_t *opts;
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
  if (r->count > 0) return resolver_find_vfile(r, p) != NULL;
  uint64_t h = bnd_fnv1a_cstr(p);
  int8_t cached = bool_cache_get(&r->stat_cache, h);
  if (cached >= 0) return cached != 0;
  struct stat st;
  bool ok = (stat(p, &st) == 0 && S_ISREG(st.st_mode));
  bool_cache_set(&r->stat_cache, h, ok);
  return ok;
}

static uint8_t *resolver_read_file(const bnd_resolver_t *r, const char *p, uint32_t *out_len) {
  if (r->count > 0) {
    const vfile_entry_t *ve = resolver_find_vfile(r, p);
    if (!ve) return NULL;
    uint8_t *buf = (uint8_t *)malloc((size_t)ve->data_len + 1U);
    if (!buf) return NULL;
    if (ve->data_len > 0) memcpy(buf, ve->data, ve->data_len);
    buf[ve->data_len] = '\0';
    *out_len = ve->data_len;
    return buf;
  }
#if !defined(_WIN32)
  int fd = open(p, O_RDONLY);
  if (fd < 0) return NULL;
  struct stat st;
  if (fstat(fd, &st) != 0 || st.st_size < 0 || (uint64_t)st.st_size > 0x3FFFFFFFULL) {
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

static bool resolver_check_side_effects(bnd_resolver_t *r, const char *mod_path) {
  char *dir = path_dirname(mod_path);
  if (!dir) return true;
  uint64_t dh = bnd_fnv1a_cstr(dir);
  int8_t cached = bool_cache_get(&r->se_cache, dh);
  if (cached >= 0) {
    free(dir);
    return cached != 0;
  }

  /* Walk up looking for nearest package.json (cached per directory -> O(dirs) instead of O(files * depth)!) */
  char *cur = bnd_strdup(dir);
  bool has_se = true;
  for (int depth = 0; depth < 16 && cur; depth++) {
    char *pkg = path_join_norm(cur, "package.json");
    if (pkg) {
      uint32_t plen = 0;
      uint8_t *pdata = resolver_read_file(r, pkg, &plen);
      free(pkg);
      if (pdata) {
        const char *hit = strstr((const char *)pdata, "\"sideEffects\"");
        if (hit) {
          hit += 13;
          while (*hit == ' ' || *hit == '\t' || *hit == ':' || *hit == '\n' || *hit == '\r') hit++;
          if (strncmp(hit, "false", 5U) == 0) has_se = false;
        }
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
  bool_cache_set(&r->se_cache, dh, has_se);
  free(dir);
  return has_se;
}

static bool resolver_is_external(const bnd_resolver_t *r, const char *spec) {
  if (is_node_builtin(spec)) return true;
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

static char *resolver_probe(bnd_resolver_t *r, const char *base) {
  static const char *const EXTS[] = { ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json" };
  size_t bl = strlen(base);

  /* 1. TS ESM extension remap (.js -> .ts/.tsx/.js, .mjs -> .mts/.mjs, .cjs -> .cts/.cjs) */
  if (bl >= 3U && strcmp(base + bl - 3U, ".js") == 0) {
    static const char *const REMAPS[] = { ".ts", ".tsx", ".js" };
    for (size_t i = 0; i < 3U; i++) {
      char *cand = (char *)malloc(bl + 4U);
      if (!cand) return NULL;
      memcpy(cand, base, bl - 3U);
      strcpy(cand + bl - 3U, REMAPS[i]);
      if (resolver_file_exists(r, cand)) return cand;
      free(cand);
    }
  } else if (bl >= 4U && strcmp(base + bl - 4U, ".mjs") == 0) {
    static const char *const REMAPS[] = { ".mts", ".mjs" };
    for (size_t i = 0; i < 2U; i++) {
      char *cand = (char *)malloc(bl + 2U);
      if (!cand) return NULL;
      memcpy(cand, base, bl - 4U);
      strcpy(cand + bl - 4U, REMAPS[i]);
      if (resolver_file_exists(r, cand)) return cand;
      free(cand);
    }
  } else if (bl >= 4U && strcmp(base + bl - 4U, ".cjs") == 0) {
    static const char *const REMAPS[] = { ".cts", ".cjs" };
    for (size_t i = 0; i < 2U; i++) {
      char *cand = (char *)malloc(bl + 2U);
      if (!cand) return NULL;
      memcpy(cand, base, bl - 4U);
      strcpy(cand + bl - 4U, REMAPS[i]);
      if (resolver_file_exists(r, cand)) return cand;
      free(cand);
    }
  } else if (resolver_file_exists(r, base)) {
    return bnd_strdup(base);
  }

  /* 2. Append runtime extensions */
  for (size_t i = 0; i < sizeof(EXTS) / sizeof(EXTS[0]); i++) {
    char *cand = (char *)malloc(bl + strlen(EXTS[i]) + 1U);
    if (!cand) return NULL;
    memcpy(cand, base, bl);
    strcpy(cand + bl, EXTS[i]);
    if (resolver_file_exists(r, cand)) return cand;
    free(cand);
  }

  /* 3. Directory index.* */
  for (size_t i = 0; i < sizeof(EXTS) / sizeof(EXTS[0]); i++) {
    char *cand = (char *)malloc(bl + 7U + strlen(EXTS[i]));
    if (!cand) return NULL;
    memcpy(cand, base, bl);
    memcpy(cand + bl, "/index", 6U);
    strcpy(cand + bl + 6U, EXTS[i]);
    if (resolver_file_exists(r, cand)) return cand;
    free(cand);
  }
  return NULL;
}

static bool json_skip_ws(const char *s, size_t len, size_t *pos) {
  while (*pos < len && (s[*pos] == ' ' || s[*pos] == '\t' || s[*pos] == '\n' || s[*pos] == '\r')) (*pos)++;
  return *pos < len;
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
      else tmt_min_buf_push(&out, (uint8_t)c);
    } else {
      tmt_min_buf_push(&out, (uint8_t)s[*pos]);
    }
    (*pos)++;
  }
  if (*pos < len && s[*pos] == '"') (*pos)++;
  if (out.oom) { tmt_min_buf_free(&out); return NULL; }
  tmt_min_buf_push(&out, '\0');
  return (char *)out.data;
}

static void json_skip_value(const char *s, size_t len, size_t *pos) {
  if (!json_skip_ws(s, len, pos)) return;
  char c = s[*pos];
  if (c == '"') {
    char *tmp = json_read_string(s, len, pos);
    free(tmp);
    return;
  }
  if (c == '{' || c == '[') {
    char open = c, close = (c == '{') ? '}' : ']';
    int depth = 1;
    (*pos)++;
    while (*pos < len && depth > 0) {
      if (s[*pos] == '"') {
        char *tmp = json_read_string(s, len, pos);
        free(tmp);
        continue;
      }
      if (s[*pos] == open) depth++;
      else if (s[*pos] == close) depth--;
      (*pos)++;
    }
    return;
  }
  while (*pos < len && s[*pos] != ',' && s[*pos] != '}' && s[*pos] != ']' &&
         s[*pos] != ' ' && s[*pos] != '\t' && s[*pos] != '\n' && s[*pos] != '\r') {
    (*pos)++;
  }
}

/* Extract first matching target path string from an exports value (string or conditional object).
 * Honors Node.js key-order precedence and separates `import` vs `require` conditions. */
static char *json_extract_export_target(const char *s, size_t len, size_t *pos, int depth, bool is_require) {
  if (!json_skip_ws(s, len, pos)) return NULL;
  if (depth > 8) {
    json_skip_value(s, len, pos);
    return NULL;
  }
  if (s[*pos] == '"') return json_read_string(s, len, pos);
  if (s[*pos] == '[') {
    (*pos)++;
    char *best = NULL;
    while (json_skip_ws(s, len, pos) && s[*pos] != ']') {
      size_t before = *pos;
      if (!best) best = json_extract_export_target(s, len, pos, depth + 1, is_require);
      else json_skip_value(s, len, pos);
      if (*pos == before) json_skip_value(s, len, pos);
      if (*pos == before) break;
      json_skip_ws(s, len, pos);
      if (*pos < len && s[*pos] == ',') (*pos)++;
    }
    if (*pos < len && s[*pos] == ']') (*pos)++;
    return best;
  }
  if (s[*pos] != '{') {
    json_skip_value(s, len, pos);
    return NULL;
  }
  (*pos)++;
  char *res = NULL;
  while (json_skip_ws(s, len, pos) && s[*pos] != '}') {
    if (s[*pos] != '"') break;
    char *key = json_read_string(s, len, pos);
    if (!key) break;
    json_skip_ws(s, len, pos);
    if (*pos < len && s[*pos] == ':') (*pos)++;
    bool match = is_require
      ? (strcmp(key, "require") == 0 || strcmp(key, "node") == 0 || strcmp(key, "default") == 0)
      : (strcmp(key, "import") == 0 || strcmp(key, "module") == 0 ||
         strcmp(key, "default") == 0 || strcmp(key, "node") == 0 || strcmp(key, "browser") == 0);
    if (!res && match) {
      res = json_extract_export_target(s, len, pos, depth + 1, is_require);
    } else {
      json_skip_value(s, len, pos);
    }
    free(key);
    json_skip_ws(s, len, pos);
    if (*pos < len && s[*pos] == ',') (*pos)++;
  }
  if (*pos < len && s[*pos] == '}') (*pos)++;
  return res;
}

/* Resolve package.json `exports` / `module` / `browser` / `main` for `subpath` ("." or "./sub").
 * If `exports` is present and blocks/omits `subpath` (e.g. `"./internal": null`), sets `*exports_blocked = true`. */
static char *pkg_json_resolve_entry(const char *s, size_t len, const char *subpath, bool is_require, bool *exports_blocked) {
  *exports_blocked = false;
  size_t pos = 0;
  if (!json_skip_ws(s, len, &pos) || s[pos] != '{') return NULL;
  pos++;
  bool has_exports = false;
  char *exp_match = NULL, *f_module = NULL, *f_browser = NULL, *f_main = NULL;
  bool is_root = (strcmp(subpath, ".") == 0);
  while (json_skip_ws(s, len, &pos) && s[pos] != '}') {
    if (s[pos] != '"') break;
    char *key = json_read_string(s, len, &pos);
    if (!key) break;
    json_skip_ws(s, len, &pos);
    if (pos < len && s[pos] == ':') pos++;
    if (strcmp(key, "exports") == 0) {
      has_exports = true;
      if (json_skip_ws(s, len, &pos)) {
        if (s[pos] == '"' && is_root) {
          free(exp_match); exp_match = json_read_string(s, len, &pos);
        } else if (s[pos] == '{') {
          size_t saved = pos;
          pos++;
          bool saw_subpath_keys = false;
          while (json_skip_ws(s, len, &pos) && s[pos] != '}') {
            if (s[pos] != '"') break;
            char *ek = json_read_string(s, len, &pos);
            if (!ek) break;
            if (ek[0] == '.') saw_subpath_keys = true;
            json_skip_ws(s, len, &pos);
            if (pos < len && s[pos] == ':') pos++;
            if (strcmp(ek, subpath) == 0) {
              free(exp_match);
              exp_match = json_extract_export_target(s, len, &pos, 0, is_require);
            } else {
              json_skip_value(s, len, &pos);
            }
            free(ek);
            json_skip_ws(s, len, &pos);
            if (pos < len && s[pos] == ',') pos++;
          }
          if (pos < len && s[pos] == '}') pos++;
          if (!saw_subpath_keys && !exp_match && is_root) {
            pos = saved;
            exp_match = json_extract_export_target(s, len, &pos, 0, is_require);
          }
        } else {
          json_skip_value(s, len, &pos);
        }
      }
    } else if (is_root && strcmp(key, "module") == 0 && json_skip_ws(s, len, &pos) && s[pos] == '"') {
      free(f_module); f_module = json_read_string(s, len, &pos);
    } else if (is_root && strcmp(key, "browser") == 0 && json_skip_ws(s, len, &pos) && s[pos] == '"') {
      free(f_browser); f_browser = json_read_string(s, len, &pos);
    } else if (is_root && strcmp(key, "main") == 0 && json_skip_ws(s, len, &pos) && s[pos] == '"') {
      free(f_main); f_main = json_read_string(s, len, &pos);
    } else {
      json_skip_value(s, len, &pos);
    }
    free(key);
    json_skip_ws(s, len, &pos);
    if (pos < len && s[pos] == ',') pos++;
  }
  if (has_exports) {
    free(f_module); free(f_browser); free(f_main);
    if (!exp_match) *exports_blocked = true;
    return exp_match;
  }
  char *res = is_require
    ? (f_main ? f_main : f_module ? f_module : f_browser)
    : (f_module ? f_module : f_browser ? f_browser : f_main);
  if (f_module && f_module != res) free(f_module);
  if (f_browser && f_browser != res) free(f_browser);
  if (f_main && f_main != res) free(f_main);
  return res;
}

static char *resolver_resolve(bnd_resolver_t *r, const char *from_file, const char *spec, bool is_require, bool *is_external) {
  *is_external = false;
  if (!spec || !spec[0]) return NULL;
  if (resolver_is_external(r, spec)) {
    *is_external = true;
    return NULL;
  }
  if (is_relative_spec(spec)) {
    char *dir = path_dirname(from_file);
    char *joined = path_join_norm(dir, spec);
    free(dir);
    if (!joined) return NULL;
    char *found = resolver_probe(r, joined);
    free(joined);
    return found;
  }
  /* Bare specifier: try node_modules (with package.json exports/module/main) if enabled, else mark external */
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
    for (int depth = 0; depth < 16 && cur; depth++) {
      char *nm = path_join_norm(cur, "node_modules");
      if (nm) {
        if (pkg_name && subpath) {
          char *pkg_dir = path_join_norm(nm, pkg_name);
          if (pkg_dir) {
            char *pkg_json = path_join_norm(pkg_dir, "package.json");
            if (pkg_json) {
              uint32_t plen = 0;
              uint8_t *pdata = resolver_read_file(r, pkg_json, &plen);
              free(pkg_json);
              if (pdata) {
                bool exports_blocked = false;
                char *target = pkg_json_resolve_entry((const char *)pdata, (size_t)plen, subpath, is_require, &exports_blocked);
                free(pdata);
                if (exports_blocked) {
                  /* Package `exports` explicitly restricts/omits this subpath: do NOT fall back to direct probe! */
                  free(target); free(pkg_dir); free(nm); free(cur); free(pkg_name); free(subpath);
                  return NULL;
                }
                if (target) {
                  char *joined = path_join_norm(pkg_dir, target);
                  free(target);
                  if (joined) {
                    char *found = resolver_probe(r, joined);
                    free(joined);
                    if (found) { free(pkg_dir); free(nm); free(cur); free(pkg_name); free(subpath); return found; }
                  }
                }
              }
            }
            free(pkg_dir);
          }
        }
        char *pkg_base = path_join_norm(nm, spec);
        free(nm);
        if (pkg_base) {
          char *found = resolver_probe(r, pkg_base);
          free(pkg_base);
          if (found) { free(cur); free(pkg_name); free(subpath); return found; }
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
  }
  *is_external = true;
  return NULL;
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
    threads[w] = CreateThread(NULL, 0, par_worker_proc, &job, 0, NULL);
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
  for (uint32_t w = 1; w < nw; w++) {
    if (pthread_create(&threads[w], NULL, par_worker_proc, &job) == 0) started[w] = true;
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
} bnd_graph_t;

static void graph_free(bnd_graph_t *g) {
  for (uint32_t i = 0; i < g->mod_count; i++) bnd_mod_free(&g->mods[i]);
  free(g->mods);
  free(g->path_ht);
  free(g->link_error);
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
  m->chunk_id = -1;
  m->side_effects = resolver_check_side_effects(&g->resolver, norm_path);

  uint64_t h = bnd_fnv1a_cstr(norm_path);
  uint32_t mask = g->path_ht_cap - 1U;
  uint32_t idx = (uint32_t)h & mask;
  while (g->path_ht[idx] >= 0) idx = (idx + 1U) & mask;
  g->path_ht[idx] = (int32_t)id;
  return (int32_t)id;
}

static void stage1_load_and_parse_worker(void *ctx, uint32_t idx) {
  bnd_graph_t *g = (bnd_graph_t *)ctx;
  bnd_mod_t *m = &g->mods[idx];
  m->raw_src = resolver_read_file(&g->resolver, m->path, &m->raw_len);
  if (!m->raw_src) {
    m->parse_failed = true;
    m->parse_error = bnd_strdup("Failed to read module file");
    return;
  }
  bnd_parse_and_strip_module(m, (g->opts->flags & TMT_BND_OPT_SOURCEMAP) != 0);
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
} export_target_t;

static export_target_t resolve_export_rec(const bnd_graph_t *g, uint32_t mod_id, const char *name,
                                          uint8_t *visiting, uint32_t depth) {
  export_target_t none = { -1, -1, false, false, false };
  if (depth > 4096U || visiting[mod_id]) return none;
  visiting[mod_id] = 1U;

  const bnd_mod_t *m = &g->mods[mod_id];

  /* 1. Direct exports and explicit named re-exports */
  for (uint32_t i = 0; i < m->export_count; i++) {
    const bnd_export_t *ex = &m->exports[i];
    if (strcmp(ex->exported_name, name) != 0) continue;
    if (ex->decl_idx >= 0) {
      visiting[mod_id] = 0U;
      return (export_target_t){ (int32_t)mod_id, ex->decl_idx, true, false, false };
    }
    if (ex->reexport_req >= 0) {
      const bnd_req_t *rq = &m->reqs[ex->reexport_req];
      if (rq->target_mod >= 0) {
        if (ex->reexport_imported && strcmp(ex->reexport_imported, "*") == 0) {
          /* ES2020 `export * as ns from './target'` -> Module Namespace Object of `rq->target_mod` */
          visiting[mod_id] = 0U;
          return (export_target_t){ rq->target_mod, -1, true, false, true };
        }
        export_target_t sub = resolve_export_rec(g, (uint32_t)rq->target_mod, ex->reexport_imported, visiting, depth + 1U);
        visiting[mod_id] = 0U;
        return sub;
      }
    }
    if (ex->local_name) {
      /* `import { a } from './x'; export { a };` or `import * as ns from './x'; export { ns };` */
      for (uint32_t ii = 0; ii < m->import_count; ii++) {
        if (strcmp(m->imports[ii].local_name, ex->local_name) == 0) {
          const bnd_req_t *rq = &m->reqs[m->imports[ii].req_idx];
          if (rq->target_mod >= 0) {
            if (m->imports[ii].is_namespace) {
              visiting[mod_id] = 0U;
              return (export_target_t){ rq->target_mod, -1, true, false, true };
            }
            export_target_t sub = resolve_export_rec(g, (uint32_t)rq->target_mod, m->imports[ii].imported_name, visiting, depth + 1U);
            visiting[mod_id] = 0U;
            return sub;
          }
        }
      }
    }
  }

  /* 2. `export * from '...'` (never forwards `default`; detects conflicting diamond bindings — Astra Must Fix #4) */
  if (strcmp(name, "default") != 0) {
    export_target_t star_hit = none;
    for (uint32_t i = 0; i < m->req_count; i++) {
      const bnd_req_t *rq = &m->reqs[i];
      if (!rq->is_star_reexport || rq->target_mod < 0) continue;
      export_target_t sub = resolve_export_rec(g, (uint32_t)rq->target_mod, name, visiting, depth + 1U);
      if (sub.ambiguous) { visiting[mod_id] = 0U; return sub; }
      if (sub.found) {
        if (!star_hit.found) {
          star_hit = sub;
        } else if (star_hit.mod_id != sub.mod_id || star_hit.decl_idx != sub.decl_idx) {
          /* Different origin bindings -> ambiguous star re-export! */
          visiting[mod_id] = 0U;
          return (export_target_t){ -1, -1, false, true, false };
        }
      }
    }
    visiting[mod_id] = 0U;
    return star_hit;
  }

  visiting[mod_id] = 0U;
  return none;
}

/* -------------------------------------------------------------------------
 * Stage 3: O(V+E) Tree Shaking (separates module eval vs symbol usage)
 * ------------------------------------------------------------------------- */

typedef struct {
  uint32_t mod_id;
  uint32_t stmt_idx;
} work_item_t;

/* Forward declaration for JSON string escaping */
static void bnd_json_append_escaped(tmt_min_buf_t *b, const uint8_t *data, size_t len);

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

/* Build and cache a module's sorted resolved export table ONCE, reused across Tree Shaking,
 * Module Namespace Objects, Cross-Chunk Linking, and Entry Exports (avoids O(S * E) re-walks on barrel-heavy repos like Zod). */
static bool ensure_resolved_exports(bnd_graph_t *g, uint32_t mid, uint8_t *star_vis, uint8_t *res_vis) {
  bnd_mod_t *m = &g->mods[mid];
  if (m->resolved_exports_ready) return true;
  if (m->is_cjs) { m->resolved_exports_ready = true; return true; }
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
      m->eval_live = true;
      m->any_live = true;
      for (uint32_t s = 0; s < m->stmt_count && !oom; s++) {
        if (m->stmts[s].has_side_effect || m->stmts[s].is_external_import) PUSH_STMT(mid, s);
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
      if (g->mods[mid].reqs[r].kind == BND_REQ_DYNAMIC_IMPORT && g->mods[mid].reqs[r].target_mod >= 0) {
        root_marked[g->mods[mid].reqs[r].target_mod] = 1U;
      }
    }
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
      _nsmod->any_live = true; \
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
    m->any_live = true;
    if (!ensure_resolved_exports(g, em, star_vis, vis)) {
      oom = true;
    } else {
      for (uint32_t k = 0; k < m->resolved_export_count && !oom; k++) {
        const bnd_ns_export_t *re = &m->resolved_exports[k];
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

  /* 3. Worklist propagation: live stmt -> referenced local decls & imported origin decls */
  for (uint32_t wi = 0; wi < wlen && !oom; wi++) {
    uint32_t mid = wq[wi].mod_id;
    uint32_t sidx = wq[wi].stmt_idx;
    bnd_mod_t *m = &g->mods[mid];
    bnd_stmt_t *st = &m->stmts[sidx];

    for (uint32_t i = 0; i < st->ref_decl_count && !oom; i++) {
      uint32_t di = st->ref_decls[i];
      if (di < m->decl_count) PUSH_STMT(mid, m->decls[di].stmt_idx);
    }
    for (uint32_t i = 0; i < st->ref_import_count && !oom; i++) {
      uint32_t ii = st->ref_imports[i];
      if (ii >= m->import_count) continue;
      bnd_import_binding_t *ib = &m->imports[ii];
      if (ib->is_namespace) {
        /* Namespace import keeps all resolved exports transitively live (memoized per target module in O(1) on repeats!) */
        int32_t tm = (ib->origin_mod >= 0) ? ib->origin_mod : m->reqs[ib->req_idx].target_mod;
        if (tm >= 0 && !ns_visited[tm]) {
          ns_visited[tm] = 1U;
          ns_wq[ns_wlen++] = (uint32_t)tm;
          DRAIN_NS_WQ();
        }
      } else if (ib->origin_mod >= 0 && ib->origin_decl_sym >= 0) {
        PUSH_STMT((uint32_t)ib->origin_mod, g->mods[ib->origin_mod].decls[ib->origin_decl_sym].stmt_idx);
      } else if (ib->origin_mod >= 0 && g->mods[ib->origin_mod].is_cjs) {
        g->mods[ib->origin_mod].any_live = true;
        g->mods[ib->origin_mod].eval_live = true;
      }
    }
  }
  #undef DRAIN_NS_WQ
  free(ns_wq);
  free(star_vis);
  free(ns_visited);
  free(vis);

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
} patch_t;

static int cmp_patch(const void *a, const void *b) {
  const patch_t *pa = (const patch_t *)a;
  const patch_t *pb = (const patch_t *)b;
  if (pa->start < pb->start) return -1;
  if (pa->start > pb->start) return 1;
  return 0;
}

/* Advance 0-based (line, UTF-16 column) monotonically from `*pos` to `target` in O(N) total time
 * across a module (handles LF, CRLF, standalone CR & UTF-16 surrogate pairs). */
static void advance_line_and_utf16_col(const uint8_t *buf, uint32_t *pos, uint32_t target,
                                       uint32_t *line, uint32_t *col) {
  uint32_t i = *pos;
  uint32_t l = *line;
  uint32_t c = *col;
  while (i < target) {
    uint8_t b = buf[i];
    if (b == '\n') { l++; c = 0; i++; }
    else if (b == '\r') { l++; c = 0; i += (i + 1U < target && buf[i + 1U] == '\n') ? 2U : 1U; }
    else if (b < 0x80U) { c++; i++; }
    else if ((b & 0xC0U) == 0x80U) { i++; }
    else if (b >= 0xF0U) { c += 2U; i++; }
    else { c++; i++; }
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

/* Map a byte offset in `m->js` back to its exact byte offset in `m->raw_src` using TS/TSX lowering runs. */
static uint32_t ts_map_js_offset_to_raw(const bnd_mod_t *m, uint32_t js_off) {
  if (!m->ts_runs || m->ts_run_count == 0) return js_off;
  uint32_t lo = 0, hi = m->ts_run_count;
  while (lo < hi) {
    uint32_t mid = lo + (hi - lo) / 2U;
    if (m->ts_runs[mid].out <= js_off) lo = mid + 1U;
    else hi = mid;
  }
  if (lo > 0) {
    const bnd_ts_run_t *r = &m->ts_runs[lo - 1U];
    if (js_off < r->out + r->length) return r->src + (js_off - r->out);
    return r->src + r->length;
  }
  return m->ts_runs[0].src;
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
static void advance_emit_line_col(const uint8_t *buf, size_t *pos, size_t target,
                                  uint32_t *line, uint32_t *col);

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

static void advance_emit_line_col(const uint8_t *buf, size_t *pos, size_t target,
                                  uint32_t *line, uint32_t *col) {
  size_t i = *pos;
  uint32_t l = *line;
  uint32_t c = *col;
  while (i < target) {
    uint8_t b = buf[i];
    if (b == '\n') { l++; c = 0; i++; }
    else if (b == '\r') { l++; c = 0; i += (i + 1U < target && buf[i + 1U] == '\n') ? 2U : 1U; }
    else if (b < 0x80U) { c++; i++; }
    else if ((b & 0xC0U) == 0x80U) { i++; }
    else if (b >= 0xF0U) { c += 2U; i++; }
    else { c++; i++; }
  }
  *pos = i;
  *line = l;
  *col = c;
}

static const char *find_mod_export_name_for_decl(const bnd_mod_t *m, int32_t decl_idx) {
  for (uint32_t e = 0; e < m->export_count; e++) {
    if (m->exports[e].decl_idx == decl_idx) return m->exports[e].exported_name;
  }
  return NULL;
}

/* Standard ECMA-262 §10.4.6 Module Namespace Exotic Object emitter (O(E), read-only on `g`):
 * Reads the pre-computed `em->resolved_exports` table when cached (zero heap allocations in parallel workers!). */
static void emit_esm_ns_getters(tmt_min_buf_t *buf, const bnd_graph_t *g, uint32_t mid, const uint8_t *lazy_mods) {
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

  buf_cstr(buf, "{ ");
  bool first = true;
  for (uint32_t i = 0; i < count; i++) {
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
        ? snprintf(nsref, sizeof(nsref), "__lazy_ns_m%d", tmod)
        : snprintf(nsref, sizeof(nsref), "__get_ns_m%d()", tmod);
      if (rl > 0 && (size_t)rl < sizeof(nsref)) tmt_min_buf_append(buf, (const uint8_t *)nsref, (size_t)rl);
      continue;
    }
    const char *cn = g->mods[tmod].decls[dIdx].canonical_name;
    if (!cn) continue;
    if (!first) buf_cstr(buf, ", ");
    first = false;
    tmt_min_buf_push(buf, '[');
    bnd_json_append_escaped(buf, (const uint8_t *)ename, strlen(ename));
    buf_cstr(buf, "]: () => ");
    if (lazy_mods && (uint32_t)tmod != mid && lazy_mods[tmod]) {
      const char *oexp = find_mod_export_name_for_decl(&g->mods[tmod], dIdx);
      const char *prop = oexp ? oexp : ename;
      char pfx[48];
      int pl = snprintf(pfx, sizeof(pfx), "__lazy_ns_m%d[", tmod);
      if (pl > 0 && (size_t)pl < sizeof(pfx)) tmt_min_buf_append(buf, (const uint8_t *)pfx, (size_t)pl);
      else { buf->oom = true; break; }
      bnd_json_append_escaped(buf, (const uint8_t *)prop, strlen(prop));
      tmt_min_buf_push(buf, ']');
    } else {
      buf_cstr(buf, cn);
    }
  }
  buf_cstr(buf, " }");
  free(tmp_entries);
}

static void emit_esm_ns_object(tmt_min_buf_t *buf, const bnd_graph_t *g, uint32_t mid, const uint8_t *lazy_mods) {
  const bnd_mod_t *em = &g->mods[mid];
  if (em->is_cjs) {
    char tmp[256];
    int tl = snprintf(tmp, sizeof(tmp),
      "__esmNS((() => { var _m = __toESM(__require_m%u()), _g = Object.create(null); for (var _k of Object.keys(_m)) _g[_k] = ((k) => () => _m[k])(_k); return _g; })())",
      mid);
    if (tl > 0 && (size_t)tl < sizeof(tmp)) {
      tmt_min_buf_append(buf, (const uint8_t *)tmp, (size_t)tl);
    } else {
      buf->oom = true;
    }
    return;
  }
  buf_cstr(buf, "__esmNS(");
  emit_esm_ns_getters(buf, g, mid, lazy_mods);
  tmt_min_buf_push(buf, ')');
}

typedef struct {
  bnd_graph_t *g;
  const char *const *chunk_file_names; /* for dynamic import rewriting */
  const int32_t *mod_to_chunk;
  bool splitting;
  const uint8_t *lazy_mods;
  bool want_sm;
} emit_ctx_t;

static void emit_module_worker(void *vctx, uint32_t mid) {
  emit_ctx_t *ectx = (emit_ctx_t *)vctx;
  bnd_graph_t *g = ectx->g;
  bnd_mod_t *m = &g->mods[mid];
  if (!m->any_live) return;

  tmt_min_buf_init(&m->emitted);

  /* CJS module: wrap in `__commonJS((exports, module) => { ... })` (Astra Must Fix #6) */
  if (m->is_cjs) {
    char hdr[96];
    int hlen = snprintf(hdr, sizeof(hdr), "var __require_m%u = __commonJS((exports, module) => {\n", mid);
    tmt_min_buf_append(&m->emitted, (const uint8_t *)hdr, (size_t)hlen);

    /* Rewrite internal `require('...')` calls to `__require_mK()` */
    uint32_t cursor = 0;
    for (uint32_t r = 0; r < m->req_count; r++) {
      bnd_req_t *rq = &m->reqs[r];
      if (rq->kind != BND_REQ_REQUIRE || rq->target_mod < 0) continue;
      if (rq->start > cursor && rq->start <= m->js_len) {
        tmt_min_buf_append(&m->emitted, m->js + cursor, rq->start - cursor);
      }
      char call[64];
      int clen = snprintf(call, sizeof(call), "__require_m%d()", rq->target_mod);
      tmt_min_buf_append(&m->emitted, (const uint8_t *)call, (size_t)clen);
      cursor = rq->end;
    }
    if (cursor < m->js_len) {
      tmt_min_buf_append(&m->emitted, m->js + cursor, m->js_len - cursor);
    }
    const char *ftr = "\n});\n";
    tmt_min_buf_append(&m->emitted, (const uint8_t *)ftr, strlen(ftr));
    return;
  }

  /* ESM module: emit live statements with minimal scope-hoisted patches */
  /* First, if any import comes from a CJS module, materialize `var __cjs_mK = __toESM(__require_mK());` */
  for (uint32_t r = 0; r < m->req_count; r++) {
    bnd_req_t *rq = &m->reqs[r];
    if (rq->kind == BND_REQ_IMPORT && rq->target_mod >= 0 && g->mods[rq->target_mod].is_cjs) {
      char line[96];
      int ll = snprintf(line, sizeof(line), "var __cjs_m%u_%u = __toESM(__require_m%d());\n", mid, r, rq->target_mod);
      tmt_min_buf_append(&m->emitted, (const uint8_t *)line, (size_t)ll);
    }
  }

  /* Materialize namespace objects `import * as ns from './target'` as shared spec-compliant MNOs */
  for (uint32_t ii = 0; ii < m->import_count; ii++) {
    bnd_import_binding_t *ib = &m->imports[ii];
    if (!ib->is_namespace) continue;
    int32_t tm = (ib->origin_mod >= 0) ? ib->origin_mod : m->reqs[ib->req_idx].target_mod;
    if (tm < 0) continue;
    if (!ectx->splitting && ectx->lazy_mods && ectx->lazy_mods[tm]) continue; /* uses __lazy_ns_mK directly */
    char ns_hdr[128];
    int nl = snprintf(ns_hdr, sizeof(ns_hdr), "const __ns_m%u_%u = __get_ns_m%d();\n", mid, ii, tm);
    if (nl > 0 && (size_t)nl < sizeof(ns_hdr)) {
      tmt_min_buf_append(&m->emitted, (const uint8_t *)ns_hdr, (size_t)nl);
    }
  }

  /* Collect all byte patches for live statements */
  uint32_t pcap = m->decl_count + m->ref_count + m->req_count + 8U;
  patch_t *patches = (patch_t *)malloc((size_t)pcap * sizeof(patch_t));
  char **temp_strs = (char **)calloc(pcap, sizeof(char *));
  uint32_t pcount = 0;
  uint32_t tcount = 0;
  if (!patches || !temp_strs) {
    free(patches);
    free(temp_strs);
    m->emit_failed = true;
    return;
  }

  /* 1. Declaration name renames (only when canonical_name differs from original name) */
  for (uint32_t d = 0; d < m->decl_count; d++) {
    bnd_decl_t *dc = &m->decls[d];
    if (!m->stmts[dc->stmt_idx].is_live) continue;
    if (dc->name_start == UINT32_MAX || !dc->canonical_name) continue;
    if (strcmp(dc->name, dc->canonical_name) != 0) {
      patches[pcount++] = (patch_t){ dc->name_start, dc->name_start + dc->name_len, dc->canonical_name, false };
    }
  }

  /* 2. Reference patches (local decl renames & cross-module import rewrites) */
  for (uint32_t r = 0; r < m->ref_count; r++) {
    bnd_ref_t *rf = &m->refs[r];
    if (!m->stmts[rf->stmt_idx].is_live) continue;
    if (rf->flags & BND_REF_IS_IMPORT) {
      bnd_import_binding_t *ib = &m->imports[rf->target_idx];
      const char *rep = NULL;
      int32_t tm = m->reqs[ib->req_idx].target_mod;
      if (!ectx->splitting && ectx->lazy_mods && tm >= 0 && ectx->lazy_mods[tm]) {
        /* Target module is a lazily-evaluated module: read live binding through its shared `__lazy_ns_mK` */
        tmt_min_buf_t rtmp;
        tmt_min_buf_init(&rtmp);
        char pfx[48];
        int pl = snprintf(pfx, sizeof(pfx), "__lazy_ns_m%d", tm);
        if (pl > 0 && (size_t)pl < sizeof(pfx)) tmt_min_buf_append(&rtmp, (const uint8_t *)pfx, (size_t)pl);
        if (!ib->is_namespace) {
          const char *pname = ib->is_default ? "default" : (ib->imported_name ? ib->imported_name : "");
          tmt_min_buf_push(&rtmp, '[');
          bnd_json_append_escaped(&rtmp, (const uint8_t *)pname, strlen(pname));
          tmt_min_buf_push(&rtmp, ']');
        }
        if (!rtmp.oom) {
          char *dup = bnd_strndup((const char *)rtmp.data, rtmp.len);
          if (dup) { temp_strs[tcount++] = dup; rep = dup; }
        }
        tmt_min_buf_free(&rtmp);
      } else if (ib->is_namespace && tm >= 0) {
        char buf[64];
        snprintf(buf, sizeof(buf), "__ns_m%u_%u", mid, rf->target_idx);
        char *dup = bnd_strdup(buf);
        temp_strs[tcount++] = dup;
        rep = dup;
      } else if (ib->origin_mod >= 0 && ib->origin_decl_sym >= 0) {
        rep = g->mods[ib->origin_mod].decls[ib->origin_decl_sym].canonical_name;
      } else if (ib->origin_mod >= 0 && g->mods[ib->origin_mod].is_cjs) {
        size_t need = 48U + strlen(ib->imported_name);
        char *dup = (char *)malloc(need);
        if (dup) {
          if (ib->is_default) snprintf(dup, need, "__cjs_m%u_%u.default", mid, ib->req_idx);
          else snprintf(dup, need, "__cjs_m%u_%u.%s", mid, ib->req_idx, ib->imported_name);
          temp_strs[tcount++] = dup;
          rep = dup;
        }
      }
      if (rep && (strlen(rep) != rf->len || memcmp(m->js + rf->start, rep, rf->len) != 0)) {
        patches[pcount++] = (patch_t){ rf->start, rf->start + rf->len, rep, (rf->flags & BND_REF_SHORTHAND) != 0 };
      }
    } else {
      bnd_decl_t *dc = &m->decls[rf->target_idx];
      if (dc->canonical_name && strcmp(dc->name, dc->canonical_name) != 0) {
        patches[pcount++] = (patch_t){ rf->start, rf->start + rf->len, dc->canonical_name, (rf->flags & BND_REF_SHORTHAND) != 0 };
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
      if (cid >= 0 && ectx->chunk_file_names[cid]) {
        size_t fl = strlen(ectx->chunk_file_names[cid]);
        char *q = (char *)malloc(fl + 5U);
        if (q) {
          snprintf(q, fl + 5U, "'./%s'", ectx->chunk_file_names[cid]);
          temp_strs[tcount++] = q;
          patches[pcount++] = (patch_t){ rq->spec_start, rq->spec_end, q, false };
        }
      }
    } else if (!ectx->splitting) {
      char *q = (char *)malloc(64U);
      if (q) {
        snprintf(q, 64U, "Promise.resolve().then(() => __load_m%d())", rq->target_mod);
        temp_strs[tcount++] = q;
        patches[pcount++] = (patch_t){ rq->start, rq->end, q, false };
      }
    }
  }

  if (pcount > 1U) qsort(patches, pcount, sizeof(patch_t), cmp_patch);

  /* Emit each live statement applying sorted patches in a single linear pass (O(N) monotonic SourceMap cursor) */
  uint32_t pi = 0;
  uint32_t sm_src_pos = 0, sm_src_line = 0, sm_src_col = 0;
  size_t sm_emit_pos = 0;
  uint32_t sm_emit_line = 0, sm_emit_col = 0;
  if (ectx->want_sm && m->emitted.len > 0) {
    mod_record_emitted_lines(m, 0, 0, 0);
    advance_emit_line_col(m->emitted.data, &sm_emit_pos, m->emitted.len, &sm_emit_line, &sm_emit_col);
  }
  for (uint32_t s = 0; s < m->stmt_count; s++) {
    bnd_stmt_t *st = &m->stmts[s];
    if (!st->is_live) continue;
    size_t stmt_emit_start = m->emitted.len;
    if (st->kind == BND_STMT_IMPORT) {
      /* Keep external imports intact in ESM output (lazy external imports are rejected in Stage 5c when !splitting) */
      bool is_lazy_mod = (!ectx->splitting && ectx->lazy_mods && ectx->lazy_mods[mid]);
      if (st->is_external_import && g->opts->format == TMT_BND_FMT_ESM && !is_lazy_mod) {
        if (ectx->want_sm && m->js) mod_js_off_to_orig_lc(m, st->start, &sm_src_pos, &sm_src_line, &sm_src_col);
        tmt_min_buf_append(&m->emitted, m->js + st->start, st->end - st->start);
        tmt_min_buf_push(&m->emitted, '\n');
        if (ectx->want_sm) {
          mod_record_emitted_lines(m, stmt_emit_start, sm_src_line, sm_src_col);
          advance_emit_line_col(m->emitted.data, &sm_emit_pos, m->emitted.len, &sm_emit_line, &sm_emit_col);
        }
      }
      continue;
    }
    if (st->kind == BND_STMT_REEXPORT || st->kind == BND_STMT_EXPORT_LIST) {
      continue;
    }

    uint32_t cur = st->start;
    bool inserted_prefix = false;
    if (st->kind == BND_STMT_EXPORT_DECL) {
      cur = st->strip_prefix_end;
    } else if (st->kind == BND_STMT_EXPORT_DEFAULT) {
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
    while (pi < pcount && patches[pi].end <= cur) pi++;
    while (pi < pcount && patches[pi].start < st->end) {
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
        /* Expand `{ y }` -> `{ y: renamed_y }` (Astra Must Fix #3) */
        tmt_min_buf_append(&m->emitted, m->js + patches[pi].start, patches[pi].end - patches[pi].start);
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
    if (cur < st->end) {
      size_t span_emit_base = m->emitted.len;
      uint32_t span_el = sm_emit_line, span_ec = sm_emit_col;
      if (ectx->want_sm && m->js) {
        advance_emit_line_col(m->emitted.data, &sm_emit_pos, span_emit_base, &sm_emit_line, &sm_emit_col);
        span_el = sm_emit_line; span_ec = sm_emit_col;
        mod_js_off_to_orig_lc(m, cur, &sm_src_pos, &sm_src_line, &sm_src_col);
        mod_record_unpatched_span_lines(m, m->js, cur, st->end, &sm_src_pos, &sm_src_line, &sm_src_col, &cur_line_orig, &cur_line_col);
      }
      tmt_min_buf_append(&m->emitted, m->js + cur, st->end - cur);
      if (ectx->want_sm && m->ts_run_count > 0) {
        mod_push_ts_span_anchors(m, cur, st->end, span_emit_base, span_el, span_ec, &sm_src_pos, &sm_src_line, &sm_src_col);
      }
    }
    tmt_min_buf_push(&m->emitted, '\n');
    if (ectx->want_sm && m->js) {
      mod_push_emitted_line(m, cur_line_orig, cur_line_col);
      advance_emit_line_col(m->emitted.data, &sm_emit_pos, m->emitted.len, &sm_emit_line, &sm_emit_col);
    }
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

/* Binary-search patch-delta column anchors on `(mod_emit_line, emit_col)` to undo Scope Hoisting
 * identifier rename / shorthand expansion / default-prefix column drift. */
static void sm_resolve_patch_col(const bnd_mod_t *m, int32_t mod_emit_line, uint32_t emit_col,
                                 int32_t *io_orig_line, int32_t *io_orig_col) {
  if (!m || mod_emit_line < 0 || m->emitted_anchor_count == 0) return;
  uint32_t el = (uint32_t)mod_emit_line;
  uint32_t lo = 0, hi = m->emitted_anchor_count;
  while (lo < hi) {
    uint32_t mid = lo + (hi - lo) / 2U;
    const bnd_sm_anchor_t *a = &m->emitted_anchors[mid];
    if (a->emitted_line < el || (a->emitted_line == el && a->emitted_col <= emit_col)) {
      lo = mid + 1U;
    } else {
      hi = mid;
    }
  }
  if (lo > 0) {
    const bnd_sm_anchor_t *a = &m->emitted_anchors[lo - 1U];
    if (a->emitted_line == el) {
      *io_orig_line = (int32_t)a->orig_line;
      *io_orig_col = a->is_patch
        ? (int32_t)a->orig_col
        : (int32_t)a->orig_col + (int32_t)(emit_col - a->emitted_col);
    }
  }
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

static void bnd_json_append_escaped(tmt_min_buf_t *b, const uint8_t *data, size_t len) {
  tmt_min_buf_push(b, '"');
  for (size_t i = 0; i < len; i++) {
    uint8_t c = data[i];
    if (c == '"' || c == '\\') { tmt_min_buf_push(b, '\\'); tmt_min_buf_push(b, c); }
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
  tmt_min_buf_push(b, '"');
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
      int32_t ocol = line_maps[e->src_line].orig_col + (int32_t)e->src_col;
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
  "      _gen = _O.create(null), _lnk = _O.create(null), _lnkP = _O.create(null), _ordSeq = 0;\n"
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
  "  function _fulfill(id) {\n"
  "    if (_st[id] !== 2) return;\n"
  "    _st[id] = 3;\n"
  "    if (_cr[id] === id && _cap[id]) _resolveCap(id);\n"
  "    var list = [], seen = _O.create(null);\n"
  "    _gather(id, list, seen);\n"
  "    list.sort((a, b) => _ord[a] - _ord[b]);\n"
  "    for (var k = 0; k < list.length; k++) {\n"
  "      var m = list[k];\n"
  "      if (_st[m] !== 2) continue;\n"
  "      if (_tla[m]) _execAsync(m);\n"
  "      else {\n"
  "        try { _runSync(m); _st[m] = 3; if (_cr[m] === m && _cap[m]) _resolveCap(m); }\n"
  "        catch (e) { _reject(m, e); }\n"
  "      }\n"
  "    }\n"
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
  "  return { reg(id, tla, deps, body) { _tla[id] = tla; _deps[id] = deps; _body[id] = body; }, eval: _eval };\n"
  "})();\n";

/* -------------------------------------------------------------------------
 * Main Bundler Entry Point (`tmt_bundle_run`)
 * ------------------------------------------------------------------------- */

static const char *COMMONJS_HELPER =
  "var __commonJS = (cb) => { var mod; return () => (mod || (mod = { exports: {} }, cb(mod.exports, mod)), mod.exports); };\n"
  "var __toESM = (mod) => (mod && mod.__esModule ? mod : Object.assign({ default: mod }, mod && typeof mod === 'object' ? mod : {}));\n";

static bool bnd_is_simple_ident(const char *s) {
  if (!s || !s[0]) return false;
  unsigned char c0 = (unsigned char)s[0];
  if (!((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z') || c0 == '_' || c0 == '$')) return false;
  for (size_t i = 1; s[i]; i++) {
    unsigned char c = (unsigned char)s[i];
    if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '$')) return false;
  }
  return true;
}

static const char *ESM_NS_HELPER =
  "var __esmNS = (g) => {\n"
  "  var t = Object.create(null);\n"
  "  for (var k of Object.keys(g).sort()) Object.defineProperty(t, k, { value: void 0, writable: true, enumerable: true, configurable: false });\n"
  "  Object.defineProperty(t, Symbol.toStringTag, { value: 'Module' });\n"
  "  Object.preventExtensions(t);\n"
  "  return new Proxy(t, {\n"
  "    get(o, p, r) { return Object.prototype.hasOwnProperty.call(g, p) ? g[p]() : Reflect.get(o, p, r); },\n"
  "    getOwnPropertyDescriptor(o, p) { return Object.prototype.hasOwnProperty.call(g, p) ? { value: g[p](), writable: true, enumerable: true, configurable: false } : Reflect.getOwnPropertyDescriptor(o, p); },\n"
  "    defineProperty(o, p, d) { if (p === Symbol.toStringTag) return !('get' in d) && !('set' in d) && d.configurable !== true && d.enumerable !== true && d.writable !== true && (!('value' in d) || d.value === 'Module'); if (!Object.prototype.hasOwnProperty.call(g, p)) return false; if ('get' in d || 'set' in d || d.configurable === true || d.enumerable === false || d.writable === false) return false; if ('value' in d && !Object.is(d.value, g[p]())) return false; return true; },\n"
  "    set() { return false; },\n"
  "    deleteProperty(o, p) { return !Object.prototype.hasOwnProperty.call(g, p) && p !== Symbol.toStringTag; },\n"
  "    setPrototypeOf(_, v) { return v === null; }\n"
  "  });\n"
  "};\n";

bool tmt_bundle_run(const tmt_bnd_options_t *opts, tmt_bnd_result_t *out) {
  tmt_bnd_result_init(out);
  if (!opts || opts->entry_count == 0) {
    out->error_message = bnd_strdup("At least one entry point is required");
    return false;
  }

  bool splitting = (opts->flags & TMT_BND_OPT_SPLITTING) != 0;
  if (splitting && opts->format != TMT_BND_FMT_ESM) {
    out->error_message = bnd_strdup("Code splitting is only supported for format 'esm'");
    return false;
  }

  bnd_graph_t g;
  memset(&g, 0, sizeof(g));
  g.opts = opts;
  if (!resolver_init(&g.resolver, opts)) {
    out->error_message = bnd_strdup("Out of memory initializing resolver");
    graph_free(&g);
    return false;
  }

  uint32_t conc = opts->concurrency ? opts->concurrency : 4U;

  /* Register entry points */
  uint32_t *entry_mods = (uint32_t *)malloc((size_t)opts->entry_count * sizeof(uint32_t));
  if (!entry_mods) { out->error_message = bnd_strdup("Out of memory"); graph_free(&g); return false; }

  for (uint32_t i = 0; i < opts->entry_count; i++) {
    char *ep = (opts->vfile_count > 0 || path_is_abs(opts->entries[i]))
      ? normalize_posix_path(opts->entries[i])
      : path_join_norm(opts->cwd ? opts->cwd : ".", opts->entries[i]);
    if (!ep) { free(entry_mods); out->error_message = bnd_strdup("Out of memory"); graph_free(&g); return false; }
    char *probed = resolver_probe(&g.resolver, ep);
    free(ep);
    if (!probed) {
      char err[512];
      snprintf(err, sizeof(err), "Could not resolve entry point: %s", opts->entries[i]);
      out->error_message = bnd_strdup(err);
      free(entry_mods);
      graph_free(&g);
      return false;
    }
    int32_t mid = graph_intern_mod(&g, probed);
    free(probed);
    if (mid < 0) { free(entry_mods); out->error_message = bnd_strdup("Out of memory"); graph_free(&g); return false; }
    entry_mods[i] = (uint32_t)mid;
  }

  /* Stage 1: BFS Frontier Discovery with Parallel C11 Load + TS Strip + Zero-AST Parse */
  uint32_t processed = 0;
  while (processed < g.mod_count) {
    uint32_t batch_end = g.mod_count;
    run_parallel_range(processed, batch_end, conc, stage1_load_and_parse_worker, &g);

    for (uint32_t mid = processed; mid < batch_end; mid++) {
      if (g.mods[mid].parse_failed) {
        out->error_message = bnd_strdup(g.mods[mid].parse_error ? g.mods[mid].parse_error : "Module parse error");
        free(entry_mods);
        graph_free(&g);
        return false;
      }
      uint32_t rc = g.mods[mid].req_count;
      for (uint32_t r = 0; r < rc; r++) {
        /* Always re-index `g.mods[mid]` because `graph_intern_mod` may realloc `g.mods`! (Astra P0) */
        const char *from_path = g.mods[mid].path;
        const char *spec = g.mods[mid].reqs[r].specifier;
        bool is_ext = false;
        bool is_req = (g.mods[mid].reqs[r].kind == BND_REQ_REQUIRE);
        char *resolved = resolver_resolve(&g.resolver, from_path, spec, is_req, &is_ext);
        g.mods[mid].reqs[r].is_external = is_ext;
        if (resolved) {
          int32_t tmid = graph_intern_mod(&g, resolved);
          free(resolved);
          if (tmid < 0) {
            out->error_message = bnd_strdup("Out of memory interning module");
            free(entry_mods);
            graph_free(&g);
            return false;
          }
          g.mods[mid].reqs[r].target_mod = tmid;
        } else if (is_ext) {
          /* Mark matching import statement as external so emit preserves it */
          uint32_t rstart = g.mods[mid].reqs[r].start;
          for (uint32_t s = 0; s < g.mods[mid].stmt_count; s++) {
            if (g.mods[mid].stmts[s].kind == BND_STMT_IMPORT && g.mods[mid].stmts[s].start == rstart) {
              g.mods[mid].stmts[s].is_external_import = true;
              break;
            }
          }
        } else {
          /* Unresolved non-external internal dependency -> link error (Astra P1) */
          char err[512];
          snprintf(err, sizeof(err), "Could not resolve '%s' from '%s'", spec, from_path);
          out->error_message = bnd_strdup(err);
          free(entry_mods);
          graph_free(&g);
          return false;
        }
      }
    }
    processed = batch_end;
  }

  /* Stage 2: Link imports to origin declarations & detect ambiguous `export *` (Astra Must Fix #4) */
  uint8_t *vis = (uint8_t *)calloc(g.mod_count ? g.mod_count : 1U, 1U);
  if (!vis) {
    out->error_message = bnd_strdup("Out of memory in Stage 2 export resolution");
    free(entry_mods);
    graph_free(&g);
    return false;
  }
  for (uint32_t mid = 0; mid < g.mod_count; mid++) {
    bnd_mod_t *m = &g.mods[mid];
    for (uint32_t ii = 0; ii < m->import_count; ii++) {
      bnd_import_binding_t *ib = &m->imports[ii];
      bnd_req_t *rq = &m->reqs[ib->req_idx];
      if (rq->target_mod < 0) continue;
      if (ib->is_namespace) {
        ib->origin_mod = rq->target_mod;
        continue;
      }
      if (g.mods[rq->target_mod].is_cjs) {
        ib->origin_mod = rq->target_mod;
        continue;
      }
      export_target_t t = resolve_export_rec(&g, (uint32_t)rq->target_mod, ib->imported_name, vis, 0);
      if (t.ambiguous) {
        char err[512];
        snprintf(err, sizeof(err), "Ambiguous export '%s' imported by '%s' from '%s'",
                 ib->imported_name, m->path, rq->specifier);
        out->error_message = bnd_strdup(err);
        free(vis);
        free(entry_mods);
        graph_free(&g);
        return false;
      }
      if (t.found) {
        ib->origin_mod = t.mod_id;
        ib->origin_decl_sym = t.decl_idx;
        if (t.is_namespace) ib->is_namespace = true;
      }
    }
  }
  free(vis);

  /* Stage 3: O(V+E) Tree Shaking */
  if (!run_tree_shaking(&g, entry_mods, opts->entry_count, (opts->flags & TMT_BND_OPT_TREESHAKE) != 0)) {
    out->error_message = bnd_strdup("Out of memory during tree shaking");
    free(entry_mods);
    graph_free(&g);
    return false;
  }

  /* Deterministic DFS post-order in original source request order (covering both entries and dynamic roots!) */
  uint32_t *exec_order = (uint32_t *)malloc((size_t)(g.mod_count + 1U) * sizeof(uint32_t));
  uint32_t exec_len = 0;
  uint8_t *dfs_state = (uint8_t *)calloc(g.mod_count, 1U);
  typedef struct { uint32_t mod_id; uint32_t req_pos; } dfs_frame_t;
  dfs_frame_t *stk = (dfs_frame_t *)malloc((size_t)(g.mod_count + 16U) * sizeof(dfs_frame_t));
  uint32_t sp = 0;
  if (!exec_order || !dfs_state || !stk) {
    free(exec_order); free(dfs_state); free(stk); free(entry_mods); graph_free(&g);
    out->error_message = bnd_strdup("Out of memory");
    return false;
  }

  for (uint32_t pass = 0; pass < 2U; pass++) {
    uint32_t limit = (pass == 0) ? opts->entry_count : g.mod_count;
    for (uint32_t i = 0; i < limit; i++) {
      uint32_t em = (pass == 0) ? entry_mods[i] : i;
      if (pass == 1U && !g.mods[em].any_live) continue;
      if (dfs_state[em]) continue;
      dfs_state[em] = 1U;
      stk[sp++] = (dfs_frame_t){ em, 0 };
      while (sp > 0) {
        dfs_frame_t *top = &stk[sp - 1U];
        bnd_mod_t *m = &g.mods[top->mod_id];
        bool pushed = false;
        while (top->req_pos < m->req_count) {
          bnd_req_t *rq = &m->reqs[top->req_pos++];
          if (rq->target_mod < 0) continue;
          if (rq->kind == BND_REQ_DYNAMIC_IMPORT) continue;
          uint32_t tm = (uint32_t)rq->target_mod;
          if (!dfs_state[tm]) {
            dfs_state[tm] = 1U;
            stk[sp++] = (dfs_frame_t){ tm, 0 };
            pushed = true;
            break;
          }
        }
        if (!pushed) {
          dfs_state[top->mod_id] = 2U;
          exec_order[exec_len++] = top->mod_id;
          sp--;
        }
      }
    }
  }
  free(stk);
  free(dfs_state);

  /* Stage 4: Code Splitting (or single-chunk fast path) */
  typedef struct {
    uint32_t *mods;
    uint32_t mod_count;
    int32_t entry_mod; /* >=0 if static or dynamic entry */
    bool is_entry;
    bool is_dynamic;
    char *file_name;
  } chunk_plan_t;

  chunk_plan_t *cplans = NULL;
  uint32_t cplan_count = 0;
  int32_t *mod_to_chunk = (int32_t *)malloc((size_t)(g.mod_count ? g.mod_count : 1U) * sizeof(int32_t));
  if (!mod_to_chunk) {
    free(exec_order); free(entry_mods); graph_free(&g);
    out->error_message = bnd_strdup("Out of memory");
    return false;
  }
  for (uint32_t i = 0; i < g.mod_count; i++) mod_to_chunk[i] = -1;

  if (!splitting && opts->entry_count == 1U) {
    cplans = (chunk_plan_t *)calloc(1U, sizeof(chunk_plan_t));
    if (!cplans) {
      free(mod_to_chunk); free(exec_order); free(entry_mods); graph_free(&g);
      out->error_message = bnd_strdup("Out of memory");
      return false;
    }
    cplan_count = 1U;
    cplans[0].mods = (uint32_t *)malloc((size_t)(exec_len + 1U) * sizeof(uint32_t));
    if (!cplans[0].mods) {
      free(cplans); free(mod_to_chunk); free(exec_order); free(entry_mods); graph_free(&g);
      out->error_message = bnd_strdup("Out of memory");
      return false;
    }
    for (uint32_t i = 0; i < exec_len; i++) {
      if (g.mods[exec_order[i]].any_live) {
        cplans[0].mods[cplans[0].mod_count++] = exec_order[i];
        mod_to_chunk[exec_order[i]] = 0;
      }
    }
    cplans[0].entry_mod = (int32_t)entry_mods[0];
    cplans[0].is_entry = true;
    char *base = path_basename_no_ext(g.mods[entry_mods[0]].path);
    size_t bl = strlen(base);
    cplans[0].file_name = (char *)malloc(bl + 4U);
    snprintf(cplans[0].file_name, bl + 4U, "%s.js", base);
    free(base);
  } else {
    /* Multi-entry or dynamic import code splitting using arbitrary-width bitmasks! */
    uint32_t *roots = (uint32_t *)malloc((size_t)(g.mod_count + 1U) * sizeof(uint32_t));
    uint8_t *root_is_entry = (uint8_t *)calloc(g.mod_count + 1U, 1U);
    uint8_t *is_root = (uint8_t *)calloc(g.mod_count, 1U);
    uint32_t root_count = 0;

    for (uint32_t i = 0; i < opts->entry_count; i++) {
      if (!is_root[entry_mods[i]]) {
        is_root[entry_mods[i]] = 1U;
        root_is_entry[root_count] = 1U;
        roots[root_count++] = entry_mods[i];
      }
    }
    for (uint32_t m = 0; m < g.mod_count; m++) {
      if (!g.mods[m].any_live) continue;
      for (uint32_t r = 0; r < g.mods[m].req_count; r++) {
        bnd_req_t *rq = &g.mods[m].reqs[r];
        if (rq->kind == BND_REQ_DYNAMIC_IMPORT && rq->target_mod >= 0 && !is_root[rq->target_mod]) {
          is_root[rq->target_mod] = 1U;
          root_is_entry[root_count] = 0U;
          roots[root_count++] = (uint32_t)rq->target_mod;
        }
      }
    }

    uint32_t words = bnd_bitset_words(root_count);
    uint64_t *masks = (uint64_t *)calloc((size_t)g.mod_count * words, sizeof(uint64_t));
    uint32_t *bfs_q = (uint32_t *)malloc((size_t)(g.mod_count + 1U) * sizeof(uint32_t));
    uint8_t *bfs_seen = (uint8_t *)malloc(g.mod_count);

    for (uint32_t r = 0; r < root_count; r++) {
      memset(bfs_seen, 0, g.mod_count);
      uint32_t qh = 0, qt = 0;
      bfs_seen[roots[r]] = 1U;
      bfs_q[qt++] = roots[r];
      uint32_t widx = r / 64U;
      uint64_t wbit = 1ULL << (r % 64U);
      while (qh < qt) {
        uint32_t cur = bfs_q[qh++];
        masks[(size_t)cur * words + widx] |= wbit;
        bnd_mod_t *cm = &g.mods[cur];
        for (uint32_t e = 0; e < cm->req_count; e++) {
          bnd_req_t *rq = &cm->reqs[e];
          if (rq->target_mod < 0 || rq->kind == BND_REQ_DYNAMIC_IMPORT) continue;
          uint32_t tm = (uint32_t)rq->target_mod;
          if (!bfs_seen[tm]) { bfs_seen[tm] = 1U; bfs_q[qt++] = tm; }
        }
      }
    }
    free(bfs_q);
    free(bfs_seen);

    /* Group live modules by identical bitmask */
    cplans = (chunk_plan_t *)calloc(g.mod_count + 1U, sizeof(chunk_plan_t));
    uint64_t *plan_masks = (uint64_t *)calloc((size_t)(g.mod_count + 1U) * words, sizeof(uint64_t));

    /* First create chunks for each root with guaranteed unique file names (Astra P1) */
    bnd_u64_set_t used_chunk_names = { NULL, 0, 0 };
    for (uint32_t r = 0; r < root_count; r++) {
      uint32_t rm = roots[r];
      uint32_t ci = cplan_count++;
      cplans[ci].mods = (uint32_t *)malloc((size_t)(g.mod_count + 1U) * sizeof(uint32_t));
      cplans[ci].entry_mod = (int32_t)rm;
      cplans[ci].is_entry = root_is_entry[r] != 0;
      cplans[ci].is_dynamic = !cplans[ci].is_entry;
      memcpy(&plan_masks[(size_t)ci * words], &masks[(size_t)rm * words], (size_t)words * sizeof(uint64_t));
      char *base = path_basename_no_ext(g.mods[rm].path);
      size_t blen = strlen(base);
      size_t fcap = blen + 32U;
      char *fn = (char *)malloc(fcap);
      if (fn) {
        if (cplans[ci].is_entry) snprintf(fn, fcap, "%s.js", base);
        else snprintf(fn, fcap, "%s-%08x.js", base, (uint32_t)(bnd_fnv1a_cstr(g.mods[rm].path) & 0xFFFFFFFFU));
        uint32_t dup_idx = 1U;
        while (bnd_u64_set_has(&used_chunk_names, bnd_fnv1a_cstr(fn))) {
          snprintf(fn, fcap, "%s-%u.js", base, dup_idx++);
        }
        bnd_u64_set_add(&used_chunk_names, bnd_fnv1a_cstr(fn));
        cplans[ci].file_name = fn;
      }
      free(base);
    }

    /* Assign every live module IN DETERMINISTIC EXECUTION ORDER (exec_order) so intra-chunk eval order is preserved! (Astra P1) */
    for (uint32_t ei = 0; ei < exec_len; ei++) {
      uint32_t mid = exec_order[ei];
      if (!g.mods[mid].any_live) continue;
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
        cplans[ci].mods = (uint32_t *)malloc((size_t)(g.mod_count + 1U) * sizeof(uint32_t));
        cplans[ci].entry_mod = -1;
        memcpy(&plan_masks[(size_t)ci * words], &masks[(size_t)mid * words], (size_t)words * sizeof(uint64_t));
        char fn[64];
        uint32_t cid_num = ci;
        snprintf(fn, sizeof(fn), "chunk-%u.js", cid_num);
        while (bnd_u64_set_has(&used_chunk_names, bnd_fnv1a_cstr(fn))) {
          snprintf(fn, sizeof(fn), "chunk-%u.js", ++cid_num);
        }
        bnd_u64_set_add(&used_chunk_names, bnd_fnv1a_cstr(fn));
        cplans[ci].file_name = bnd_strdup(fn);
        found = (int32_t)ci;
      }
      cplans[found].mods[cplans[found].mod_count++] = mid;
      mod_to_chunk[mid] = found;
    }
    bnd_u64_set_free(&used_chunk_names);

    free(plan_masks);
    free(masks);
    free(roots);
    free(root_is_entry);
    free(is_root);
  }

  /* Stage 5a: Scope-Safe Canonical Naming (Astra Must Fix #3: avoid ALL inner local, global & runtime built-in names!) */
  bnd_u64_set_t reserved = { NULL, 0, 0 };
  bool reserve_oom = false;
  {
    static const char *const builtin_reserved[] = {
      "Object", "Symbol", "Promise", "Reflect", "Proxy", "globalThis",
      "__esmNS", "__esmR", "__commonJS", "__toESM"
    };
    for (size_t bi = 0; bi < sizeof(builtin_reserved) / sizeof(builtin_reserved[0]); bi++) {
      if (!bnd_u64_set_add(&reserved, bnd_fnv1a_cstr(builtin_reserved[bi]))) { reserve_oom = true; break; }
    }
    /* Reserve generated per-module / per-import / re-export runtime helper names (Sol R2 #6 + Sol R3 #5 + Sol R4 #4) */
    uint32_t total_reexp_ns = 0;
    for (uint32_t mid = 0; mid < g.mod_count && !reserve_oom; mid++) {
      char rbuf[64];
      static const char *const pfxs[] = { "__get_ns_m", "__ns_m", "__ns_ext_m", "__lazy_ns_m", "__load_m" };
      for (size_t pi = 0; pi < sizeof(pfxs) / sizeof(pfxs[0]); pi++) {
        int rl = snprintf(rbuf, sizeof(rbuf), "%s%u", pfxs[pi], mid);
        if (rl > 0 && (size_t)rl < sizeof(rbuf)) {
          if (!bnd_u64_set_add(&reserved, bnd_fnv1a((const uint8_t *)rbuf, (size_t)rl))) { reserve_oom = true; break; }
        }
      }
      const bnd_mod_t *rm = &g.mods[mid];
      for (uint32_t ii = 0; ii < rm->import_count && !reserve_oom; ii++) {
        if (!rm->imports[ii].is_namespace) continue;
        int rl = snprintf(rbuf, sizeof(rbuf), "__ns_m%u_%u", mid, ii);
        if (rl > 0 && (size_t)rl < sizeof(rbuf)) {
          if (!bnd_u64_set_add(&reserved, bnd_fnv1a((const uint8_t *)rbuf, (size_t)rl))) { reserve_oom = true; break; }
        }
      }
      for (uint32_t ei = 0; ei < rm->export_count; ei++) {
        if (rm->exports[ei].decl_idx < 0) total_reexp_ns++;
      }
    }
    for (uint32_t ri = 0; ri < total_reexp_ns && !reserve_oom; ri++) {
      char rbuf[48];
      int rl = snprintf(rbuf, sizeof(rbuf), "__reexp_ns_%u", ri);
      if (rl > 0 && (size_t)rl < sizeof(rbuf)) {
        if (!bnd_u64_set_add(&reserved, bnd_fnv1a((const uint8_t *)rbuf, (size_t)rl))) { reserve_oom = true; break; }
      }
    }
  }
  for (uint32_t mid = 0; mid < g.mod_count && !reserve_oom; mid++) {
    bnd_mod_t *m = &g.mods[mid];
    if (!m->any_live) continue;
    for (uint32_t i = 0; i < m->inner_and_global_names.cap; i++) {
      if (m->inner_and_global_names.keys[i]) {
        if (!bnd_u64_set_add(&reserved, m->inner_and_global_names.keys[i])) { reserve_oom = true; break; }
      }
    }
  }
  if (reserve_oom) {
    bnd_u64_set_free(&reserved);
    for (uint32_t ci = 0; ci < cplan_count; ci++) { free(cplans[ci].mods); free(cplans[ci].file_name); }
    free(cplans); free(mod_to_chunk); free(exec_order); free(entry_mods); graph_free(&g);
    out->error_message = bnd_strdup("Out of memory reserving canonical names");
    return false;
  }

  for (uint32_t mid = 0; mid < g.mod_count; mid++) {
    bnd_mod_t *m = &g.mods[mid];
    if (!m->any_live) continue;
    for (uint32_t d = 0; d < m->decl_count; d++) {
      bnd_decl_t *dc = &m->decls[d];
      if (!m->stmts[dc->stmt_idx].is_live) continue;
      if (!bnd_u64_set_has(&reserved, dc->name_hash)) {
        dc->canonical_name = bnd_strdup(dc->name);
        bnd_u64_set_add(&reserved, dc->name_hash);
      } else {
        uint32_t suffix = 1U;
        char cand[256];
        for (;;) {
          snprintf(cand, sizeof(cand), "%s$%u", dc->name, suffix++);
          uint64_t ch = bnd_fnv1a_cstr(cand);
          if (!bnd_u64_set_has(&reserved, ch)) {
            dc->canonical_name = bnd_strdup(cand);
            bnd_u64_set_add(&reserved, ch);
            break;
          }
        }
      }
    }
  }
  bnd_u64_set_free(&reserved);

  /* Compute lazy dynamic-import modules when !splitting (P0 #3: preserve lazy evaluation & MNO) */
  uint8_t *split_ns_owner = NULL;
  uint8_t *split_ns_cross = NULL;
  uint8_t *dyn_targets = (uint8_t *)calloc(g.mod_count ? g.mod_count : 1U, 1U);
  uint8_t *lazy_mods = (uint8_t *)calloc(g.mod_count ? g.mod_count : 1U, 1U);
  if (!dyn_targets || !lazy_mods) {
    free(split_ns_owner);
  free(split_ns_cross);
  free(dyn_targets); free(lazy_mods);
    for (uint32_t ci = 0; ci < cplan_count; ci++) { free(cplans[ci].mods); free(cplans[ci].file_name); }
    free(cplans); free(mod_to_chunk); free(exec_order); free(entry_mods); graph_free(&g);
    out->error_message = bnd_strdup("Out of memory computing lazy modules");
    return false;
  }
  if (!splitting) {
    bool any_dyn = false;
    for (uint32_t mid = 0; mid < g.mod_count; mid++) {
      if (!g.mods[mid].any_live) continue;
      for (uint32_t r = 0; r < g.mods[mid].req_count; r++) {
        bnd_req_t *rq = &g.mods[mid].reqs[r];
        if (rq->kind == BND_REQ_DYNAMIC_IMPORT && rq->target_mod >= 0) {
          dyn_targets[rq->target_mod] = 1U;
          any_dyn = true;
        }
      }
    }
    if (any_dyn) {
      uint8_t *static_reach = (uint8_t *)calloc(g.mod_count, 1U);
      uint32_t *bfs = (uint32_t *)malloc((size_t)g.mod_count * sizeof(uint32_t));
      if (!static_reach || !bfs) {
        free(static_reach); free(bfs); free(dyn_targets); free(lazy_mods);
        for (uint32_t ci = 0; ci < cplan_count; ci++) { free(cplans[ci].mods); free(cplans[ci].file_name); }
        free(cplans); free(mod_to_chunk); free(exec_order); free(entry_mods); graph_free(&g);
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
        bnd_mod_t *um = &g.mods[u];
        for (uint32_t r = 0; r < um->req_count; r++) {
          bnd_req_t *rq = &um->reqs[r];
          if (rq->kind != BND_REQ_DYNAMIC_IMPORT && rq->target_mod >= 0 && !static_reach[rq->target_mod]) {
            static_reach[rq->target_mod] = 1U;
            bfs[tail++] = (uint32_t)rq->target_mod;
          }
        }
      }
      for (uint32_t mid = 0; mid < g.mod_count; mid++) {
        if (g.mods[mid].any_live && !static_reach[mid]) lazy_mods[mid] = 1U;
      }
      free(static_reach);
      free(bfs);
    }
  }

  /* Stage 5b: Parallel Module Emit across all worker threads! */
  const char **chunk_names = (const char **)malloc((size_t)(cplan_count ? cplan_count : 1U) * sizeof(const char *));
  for (uint32_t ci = 0; ci < cplan_count; ci++) chunk_names[ci] = cplans[ci].file_name;
  emit_ctx_t ectx = { &g, chunk_names, mod_to_chunk, splitting, lazy_mods, (opts->flags & TMT_BND_OPT_SOURCEMAP) != 0 };
  run_parallel_range(0, g.mod_count, conc, emit_module_worker, &ectx);
  free(chunk_names);

  /* Aggregate worker emit failures / OOM (Astra P1) */
  for (uint32_t mid = 0; mid < g.mod_count; mid++) {
    if (g.mods[mid].emit_failed || g.mods[mid].emitted.oom) {
      free(split_ns_owner);
  free(split_ns_cross);
  free(dyn_targets); free(lazy_mods);
      for (uint32_t ci = 0; ci < cplan_count; ci++) { free(cplans[ci].mods); free(cplans[ci].file_name); }
      free(cplans); free(mod_to_chunk); free(exec_order); free(entry_mods); graph_free(&g);
      out->error_message = bnd_strdup("Out of memory during parallel module emit");
      return false;
    }
  }

  /* Stage 5c: Assemble Final Chunks (Cross-Chunk Imports/Exports, Format Wrappers, Inline Minify, SourceMap) */
  out->chunks = (tmt_bnd_chunk_t *)calloc(cplan_count, sizeof(tmt_bnd_chunk_t));
  out->chunk_count = cplan_count;
  out->total_modules = g.mod_count;
  for (uint32_t m = 0; m < g.mod_count; m++) if (g.mods[m].any_live) out->live_modules++;

  /* Precompute cross-chunk shared namespace ownership for `splitting: true` so every module's
   * Module Namespace Exotic Object (`__get_ns_m<tm>()`) is cached ONCE in its owning chunk and
   * imported by consumers, guaranteeing `a.ns === b.ns` and `a.ns.nested === b.ns.nested`!
   * When `tm` is the ESM entry module of its chunk (`cplans[tc].entry_mod == tm`), consumers use
   * native `import * as __ns_ext_m<tm> from './<chunk>'` so `ns === await import(...)` holds
   * and the entry chunk never leaks internal `__get_ns_m<tm>` exports! */
  if (splitting && cplan_count > 1U && g.mod_count > 0) {
    split_ns_owner = (uint8_t *)calloc(g.mod_count, 1U);
    split_ns_cross = (uint8_t *)calloc(g.mod_count, 1U);
    uint8_t *psv = (uint8_t *)calloc(g.mod_count, 1U);
    uint8_t *prv = (uint8_t *)calloc(g.mod_count, 1U);
    uint32_t *pwq = (uint32_t *)malloc((size_t)g.mod_count * sizeof(uint32_t));
    bool ns_pre_oom = (!split_ns_owner || !split_ns_cross || !psv || !prv || !pwq);
    if (!ns_pre_oom) {
      uint32_t pwlen = 0, pwi = 0;
      #define MARK_SPLIT_NS(tmid, consumer_chunk) do { \
        int32_t _tm = (int32_t)(tmid); \
        int32_t _tc = (_tm >= 0) ? mod_to_chunk[_tm] : -1; \
        if (_tc >= 0) { \
          bool _is_entry_chunk = (cplans[_tc].entry_mod == _tm && !g.mods[_tm].is_cjs); \
          if (!_is_entry_chunk) { \
            if (!split_ns_owner[_tm]) { split_ns_owner[_tm] = 1U; pwq[pwlen++] = (uint32_t)_tm; } \
            if (_tc != (consumer_chunk)) split_ns_cross[_tm] = 1U; \
          } \
        } \
      } while (0)
      for (uint32_t mid = 0; mid < g.mod_count && !ns_pre_oom; mid++) {
        bnd_mod_t *m = &g.mods[mid];
        int32_t mc = mod_to_chunk[mid];
        if (mc < 0) continue;
        for (uint32_t ii = 0; ii < m->import_count; ii++) {
          if (m->imports[ii].is_namespace) {
            int32_t tm = (m->imports[ii].origin_mod >= 0) ? m->imports[ii].origin_mod : m->reqs[m->imports[ii].req_idx].target_mod;
            MARK_SPLIT_NS(tm, mc);
          }
        }
        if (!m->is_cjs && (m->resolved_exports_ready || m->export_count > 0)) {
          if (!ensure_resolved_exports(&g, mid, psv, prv)) { ns_pre_oom = true; break; }
          for (uint32_t k = 0; k < m->resolved_export_count; k++) {
            if (m->resolved_exports[k].decl_idx < 0 && m->resolved_exports[k].mod_id >= 0) {
              MARK_SPLIT_NS(m->resolved_exports[k].mod_id, mc);
            }
          }
        }
      }
      /* Also check every chunk's `entry_mod` against `ci` (handles cyclic multi-entry where entry_mod lives in another chunk — Sol R2 #5!) */
      for (uint32_t eci = 0; eci < cplan_count && !ns_pre_oom; eci++) {
        int32_t emid = cplans[eci].entry_mod;
        if (emid < 0 || g.mods[emid].is_cjs) continue;
        if (!ensure_resolved_exports(&g, (uint32_t)emid, psv, prv)) { ns_pre_oom = true; break; }
        for (uint32_t k = 0; k < g.mods[emid].resolved_export_count; k++) {
          if (g.mods[emid].resolved_exports[k].decl_idx < 0 && g.mods[emid].resolved_exports[k].mod_id >= 0) {
            MARK_SPLIT_NS(g.mods[emid].resolved_exports[k].mod_id, (int32_t)eci);
          }
        }
      }
      while (pwi < pwlen && !ns_pre_oom) {
        uint32_t cur = pwq[pwi++];
        int32_t cc = mod_to_chunk[cur];
        if (!g.mods[cur].is_cjs) {
          if (!ensure_resolved_exports(&g, cur, psv, prv)) { ns_pre_oom = true; break; }
          for (uint32_t k = 0; k < g.mods[cur].resolved_export_count; k++) {
            if (g.mods[cur].resolved_exports[k].decl_idx < 0 && g.mods[cur].resolved_exports[k].mod_id >= 0) {
              MARK_SPLIT_NS(g.mods[cur].resolved_exports[k].mod_id, cc);
            }
          }
        }
      }
      #undef MARK_SPLIT_NS
    }
    free(pwq); free(psv); free(prv);
    if (ns_pre_oom) {
      free(split_ns_owner); free(split_ns_cross);
      free(dyn_targets); free(lazy_mods);
      for (uint32_t k = 0; k < cplan_count; k++) { free(cplans[k].mods); free(cplans[k].file_name); }
      free(cplans); free(mod_to_chunk); free(exec_order); free(entry_mods); graph_free(&g);
      tmt_bnd_result_free(out);
      out->error_message = bnd_strdup("Out of memory precomputing split namespace ownership");
      return false;
    }
  }

  for (uint32_t ci = 0; ci < cplan_count; ci++) {
    chunk_plan_t *cp = &cplans[ci];
    tmt_bnd_chunk_t *ch = &out->chunks[ci];
    ch->file_name = bnd_strdup(cp->file_name);
    ch->entry_point = (cp->entry_mod >= 0) ? bnd_strdup(g.mods[cp->entry_mod].path) : NULL;
    ch->is_entry = cp->is_entry;
    ch->is_dynamic_entry = cp->is_dynamic;

    tmt_min_buf_t buf;
    tmt_min_buf_init(&buf);

    bool need_cjs_helper = false;
    for (uint32_t i = 0; i < cp->mod_count; i++) {
      if (g.mods[cp->mods[i]].is_cjs) { need_cjs_helper = true; break; }
    }

    if (opts->format == TMT_BND_FMT_IIFE) {
      if (opts->global_name && opts->global_name[0]) {
        buf_cstr(&buf, "var ");
        buf_cstr(&buf, opts->global_name);
        buf_cstr(&buf, " = (() => {\n");
      } else {
        buf_cstr(&buf, "(() => {\n");
      }
    }

    /* Cross-chunk imports (including side-effect-only, namespace, and entry `export *` re-exports!) */
    bool link_oom = false;
    if (splitting && cplan_count > 1U) {
      for (uint32_t oci = 0; oci < cplan_count && !link_oom; oci++) {
        if (oci == ci) continue;
        tmt_min_buf_t spec_list;
        tmt_min_buf_init(&spec_list);
        bnd_u64_set_t added = { NULL, 0, 0 };
        bool has_static_edge = false;
        /* Helper macro to add a cross-chunk import binding `cn` (aliasing if exported under another name on an entry chunk) */
        #define ADD_CROSS_SPEC(target_mod_id, target_decl_idx) do { \
          const char *_cn = g.mods[(target_mod_id)].decls[(target_decl_idx)].canonical_name; \
          if (_cn) { \
            uint64_t _ch = bnd_fnv1a_cstr(_cn); \
            if (!bnd_u64_set_has(&added, _ch)) { \
              if (!bnd_u64_set_add(&added, _ch)) { link_oom = true; break; } \
              if (spec_list.len > 0) buf_cstr(&spec_list, ", "); \
              const char *_exp_as = NULL; \
              if (cplans[oci].entry_mod >= 0) { \
                const bnd_mod_t *_oem = &g.mods[cplans[oci].entry_mod]; \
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
          if (cplans[oci].entry_mod == (int32_t)_tmid && !g.mods[_tmid].is_cjs) { \
            ns_entry_alias_mod = (int32_t)_tmid; \
          } else { \
            char _gn[48]; \
            int _gl = snprintf(_gn, sizeof(_gn), "__get_ns_m%u", _tmid); \
            if (_gl > 0 && (size_t)_gl < sizeof(_gn)) { \
              uint64_t _gh = bnd_fnv1a((const uint8_t *)_gn, (size_t)_gl); \
              if (!bnd_u64_set_has(&added, _gh)) { \
                if (!bnd_u64_set_add(&added, _gh)) { link_oom = true; break; } \
                if (spec_list.len > 0) buf_cstr(&spec_list, ", "); \
                tmt_min_buf_append(&spec_list, (const uint8_t *)_gn, (size_t)_gl); \
              } \
            } \
          } \
        } while (0)

        uint8_t *sv = (uint8_t *)calloc(g.mod_count ? g.mod_count : 1U, 1U);
        uint8_t *rv = (uint8_t *)calloc(g.mod_count ? g.mod_count : 1U, 1U);
        if (!sv || !rv) { link_oom = true; }

        for (uint32_t i = 0; i < cp->mod_count && !link_oom; i++) {
          uint32_t cmid = cp->mods[i];
          bnd_mod_t *m = &g.mods[cmid];
          for (uint32_t r = 0; r < m->req_count; r++) {
            bnd_req_t *rq = &m->reqs[r];
            if ((rq->kind == BND_REQ_IMPORT || rq->kind == BND_REQ_REEXPORT) &&
                rq->target_mod >= 0 && mod_to_chunk[rq->target_mod] == (int32_t)oci) {
              has_static_edge = true;
            }
          }
          for (uint32_t ii = 0; ii < m->import_count && !link_oom; ii++) {
            bnd_import_binding_t *ib = &m->imports[ii];
            if (ib->is_namespace) {
              int32_t tm = (ib->origin_mod >= 0) ? ib->origin_mod : m->reqs[ib->req_idx].target_mod;
              if (tm >= 0 && mod_to_chunk[tm] == (int32_t)oci) {
                ADD_CROSS_NS_GETTER(tm);
              }
              continue;
            }
            if (ib->origin_mod < 0 || ib->origin_decl_sym < 0) continue;
            if (mod_to_chunk[ib->origin_mod] != (int32_t)oci) continue;
            ADD_CROSS_SPEC(ib->origin_mod, ib->origin_decl_sym);
          }
          /* If this chunk owns a namespace helper `__get_ns_m<cmid>`, import any cross-chunk bindings it references */
          if (split_ns_owner && split_ns_owner[cmid] && !m->is_cjs) {
            if (!ensure_resolved_exports(&g, cmid, sv, rv)) {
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
            }
          }
        }
        /* Also link transitive entry exports (`export *` / `export * as ns` / `export { x } from`) originating in chunk `oci` */
        if (!link_oom && cp->entry_mod >= 0 && !g.mods[cp->entry_mod].is_cjs) {
          if (!ensure_resolved_exports(&g, (uint32_t)cp->entry_mod, sv, rv)) {
            link_oom = true;
          } else {
            const bnd_mod_t *em = &g.mods[cp->entry_mod];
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
            int ml = snprintf(mid_str, sizeof(mid_str), "%d", ns_entry_alias_mod);
            if (ml > 0 && (size_t)ml < sizeof(mid_str)) {
              buf_cstr(&buf, "import * as __ns_ext_m");
              tmt_min_buf_append(&buf, (const uint8_t *)mid_str, (size_t)ml);
              buf_cstr(&buf, " from './");
              buf_cstr(&buf, cplans[oci].file_name);
              buf_cstr(&buf, "';\nfunction __get_ns_m");
              tmt_min_buf_append(&buf, (const uint8_t *)mid_str, (size_t)ml);
              buf_cstr(&buf, "() { return __ns_ext_m");
              tmt_min_buf_append(&buf, (const uint8_t *)mid_str, (size_t)ml);
              buf_cstr(&buf, "; }\n");
            }
          }
          if (spec_list.len > 0) {
            buf_cstr(&buf, "import { ");
            tmt_min_buf_append(&buf, spec_list.data, spec_list.len);
            buf_cstr(&buf, " } from './");
            buf_cstr(&buf, cplans[oci].file_name);
            buf_cstr(&buf, "';\n");
          } else if (has_static_edge && ns_entry_alias_mod < 0) {
            buf_cstr(&buf, "import './");
            buf_cstr(&buf, cplans[oci].file_name);
            buf_cstr(&buf, "';\n");
          }
        }
        bnd_u64_set_free(&added);
        tmt_min_buf_free(&spec_list);
      }
      if (link_oom) {
        tmt_min_buf_free(&buf);
        free(split_ns_owner);
  free(split_ns_cross);
  free(dyn_targets); free(lazy_mods);
        for (uint32_t k = 0; k < cplan_count; k++) { free(cplans[k].mods); free(cplans[k].file_name); }
        free(cplans); free(mod_to_chunk); free(exec_order); free(entry_mods); graph_free(&g);
        tmt_bnd_result_free(out);
        out->error_message = bnd_strdup("Out of memory linking cross-chunk imports");
        return false;
      }
    }

    bool want_sm = (opts->flags & TMT_BND_OPT_SOURCEMAP) != 0;
    bool sm_oom = false;
    sm_line_map_t *sm_lines = NULL;
    uint32_t sm_line_count = 0, sm_line_cap = 0;
    size_t sm_cursor = 0;
    #define SM_SYNC_LINES(src_i, orig_l) do { \
      if (want_sm && !sm_oom) { \
        uint32_t _cur_l = (uint32_t)(orig_l); \
        for (size_t _p = sm_cursor; _p < buf.len; _p++) { \
          if (buf.data[_p] == '\n' || buf.data[_p] == '\r') { \
            if (buf.data[_p] == '\r' && _p + 1U < buf.len && buf.data[_p + 1U] == '\n') _p++; \
            if (sm_line_count >= sm_line_cap) { \
              uint32_t _nc = sm_line_cap ? sm_line_cap * 2U : 256U; \
              sm_line_map_t *_na = (sm_line_map_t *)realloc(sm_lines, (size_t)_nc * sizeof(sm_line_map_t)); \
              if (_na) { sm_lines = _na; sm_line_cap = _nc; } else { sm_oom = true; break; } \
            } \
            sm_lines[sm_line_count++] = (sm_line_map_t){ (src_i), (int32_t)_cur_l, 0, -1 }; \
            if ((src_i) >= 0) _cur_l++; \
          } \
        } \
        sm_cursor = buf.len; \
      } \
    } while (0)

    /* Reject external static imports inside lazily loaded modules when !splitting:
     * hoisting them to top-level would eagerly execute external side effects before import() is called! */
    if (!splitting) {
      for (uint32_t i = 0; i < cp->mod_count; i++) {
        uint32_t mid = cp->mods[i];
        if (!lazy_mods[mid]) continue;
        bnd_mod_t *m = &g.mods[mid];
        for (uint32_t r = 0; r < m->req_count; r++) {
          if ((m->reqs[r].kind == BND_REQ_IMPORT || m->reqs[r].kind == BND_REQ_REEXPORT) && m->reqs[r].is_external) {
            char err[512];
            snprintf(err, sizeof(err),
              "External static import '%s' inside lazily loaded module '%s' requires splitting: true to preserve lazy evaluation",
              m->reqs[r].specifier, m->path);
            free(sm_lines);
            tmt_min_buf_free(&buf);
            free(split_ns_owner);
  free(split_ns_cross);
  free(dyn_targets); free(lazy_mods);
            for (uint32_t k = 0; k < cplan_count; k++) { free(cplans[k].mods); free(cplans[k].file_name); }
            free(cplans); free(mod_to_chunk); free(exec_order); free(entry_mods); graph_free(&g);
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
    uint8_t *static_ns_needed = (uint8_t *)calloc(g.mod_count ? g.mod_count : 1U, 1U);
    uint32_t *ns_collect_wq = (uint32_t *)malloc((size_t)(g.mod_count ? g.mod_count : 1U) * sizeof(uint32_t));
    uint8_t *ns_sv = (uint8_t *)calloc(g.mod_count ? g.mod_count : 1U, 1U);
    uint8_t *ns_rv = (uint8_t *)calloc(g.mod_count ? g.mod_count : 1U, 1U);
    if (!static_ns_needed || !ns_collect_wq || !ns_sv || !ns_rv) {
      free(static_ns_needed); free(ns_collect_wq); free(ns_sv); free(ns_rv);
      free(sm_lines); tmt_min_buf_free(&buf);
      free(split_ns_owner);
  free(split_ns_cross);
  free(dyn_targets); free(lazy_mods);
      for (uint32_t k = 0; k < cplan_count; k++) { free(cplans[k].mods); free(cplans[k].file_name); }
      free(cplans); free(mod_to_chunk); free(exec_order); free(entry_mods); graph_free(&g);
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
      bnd_mod_t *m = &g.mods[mid];
      if (split_ns_owner && split_ns_owner[mid]) ENQUEUE_STATIC_NS(mid);
      if (!splitting && (lazy_mods[mid] || dyn_targets[mid])) {
        need_esm_ns_helper = true;
        if (dyn_targets[mid] && !lazy_mods[mid]) ENQUEUE_STATIC_NS(mid);
      }
      for (uint32_t ii = 0; ii < m->import_count; ii++) {
        if (m->imports[ii].is_namespace) {
          int32_t tm = (m->imports[ii].origin_mod >= 0) ? m->imports[ii].origin_mod : m->reqs[m->imports[ii].req_idx].target_mod;
          if (tm >= 0) ENQUEUE_STATIC_NS(tm);
        }
      }
      if (!m->is_cjs && (m->resolved_exports_ready || (int32_t)mid == cp->entry_mod || m->export_count > 0)) {
        if (!ensure_resolved_exports(&g, mid, ns_sv, ns_rv)) { buf.oom = true; break; }
        for (uint32_t k = 0; k < m->resolved_export_count; k++) {
          if (m->resolved_exports[k].decl_idx < 0 && m->resolved_exports[k].mod_id >= 0) {
            ENQUEUE_STATIC_NS(m->resolved_exports[k].mod_id);
          }
        }
      }
    }
    while (ns_cwi < ns_cwlen && !buf.oom) {
      uint32_t cur_tm = ns_collect_wq[ns_cwi++];
      if (!g.mods[cur_tm].is_cjs) {
        if (!ensure_resolved_exports(&g, cur_tm, ns_sv, ns_rv)) { buf.oom = true; break; }
        for (uint32_t k = 0; k < g.mods[cur_tm].resolved_export_count; k++) {
          if (g.mods[cur_tm].resolved_exports[k].decl_idx < 0 && g.mods[cur_tm].resolved_exports[k].mod_id >= 0) {
            ENQUEUE_STATIC_NS(g.mods[cur_tm].resolved_exports[k].mod_id);
          }
        }
      }
    }
    #undef ENQUEUE_STATIC_NS
    free(ns_collect_wq);
    free(ns_sv);
    free(ns_rv);

    if (need_cjs_helper) {
      tmt_min_buf_append(&buf, (const uint8_t *)COMMONJS_HELPER, strlen(COMMONJS_HELPER));
    }
    if (need_esm_ns_helper) {
      tmt_min_buf_append(&buf, (const uint8_t *)ESM_NS_HELPER, strlen(ESM_NS_HELPER));
    }
    SM_SYNC_LINES(-1, 0);

    /* Emit unified ECMA-262 lazy evaluator (`__esmR`) and register all lazy modules BEFORE any eager
     * module body runs so top-level `await import(...)` in entry/eager modules always sees initialized `__esmR`! */
    if (!splitting) {
      bool has_any_lazy = false;
      for (uint32_t i = 0; i < cp->mod_count; i++) {
        if (lazy_mods[cp->mods[i]]) { has_any_lazy = true; break; }
      }
      if (has_any_lazy) {
        buf_cstr(&buf, ESM_LAZY_EVAL_HELPER);
        SM_SYNC_LINES(-1, 0);

        for (uint32_t i = 0; i < cp->mod_count; i++) {
          uint32_t lm = cp->mods[i];
          if (!lazy_mods[lm]) continue;
          bnd_mod_t *m = &g.mods[lm];

          char decl[128];
          int dl = snprintf(decl, sizeof(decl), "var __lazy_ns_m%u;\n__esmR.reg(%u, %u, [",
            lm, lm, m->has_tla ? 1U : 0U);
          if (dl > 0 && (size_t)dl < sizeof(decl)) tmt_min_buf_append(&buf, (const uint8_t *)decl, (size_t)dl);

          bool first_dep = true;
          for (uint32_t r = 0; r < m->req_count; r++) {
            bnd_req_t *rq = &m->reqs[r];
            if (rq->kind == BND_REQ_DYNAMIC_IMPORT || rq->target_mod < 0) continue;
            uint32_t tm = (uint32_t)rq->target_mod;
            if (!lazy_mods[tm] || tm == lm) continue;
            char dep_id[32];
            int dil = snprintf(dep_id, sizeof(dep_id), "%s%u", first_dep ? "" : ",", tm);
            if (dil > 0 && (size_t)dil < sizeof(dep_id)) tmt_min_buf_append(&buf, (const uint8_t *)dep_id, (size_t)dil);
            first_dep = false;
          }

          char bhdr[96];
          int bhl = snprintf(bhdr, sizeof(bhdr), "], %sfunction*() {\n  \"use strict\";\n", m->has_tla ? "async " : "");
          if (bhl > 0 && (size_t)bhl < sizeof(bhdr)) tmt_min_buf_append(&buf, (const uint8_t *)bhdr, (size_t)bhl);

          if (!m->is_cjs) {
            char ns_pre[96];
            int npl = snprintf(ns_pre, sizeof(ns_pre), "  __lazy_ns_m%u = ", lm);
            if (npl > 0 && (size_t)npl < sizeof(ns_pre)) tmt_min_buf_append(&buf, (const uint8_t *)ns_pre, (size_t)npl);
            emit_esm_ns_object(&buf, &g, lm, lazy_mods);
            buf_cstr(&buf, ";\n  yield;\n");
          } else {
            buf_cstr(&buf, "  yield;\n");
          }
          SM_SYNC_LINES(-1, 0);

          if (m->emitted.len > 0) {
            tmt_min_buf_append(&buf, m->emitted.data, m->emitted.len);
            if (want_sm && !sm_oom && m->emitted_line_count > 0) {
              for (uint32_t li = 0; li < m->emitted_line_count; li++) {
                if (sm_line_count >= sm_line_cap) {
                  uint32_t nc = sm_line_cap ? sm_line_cap * 2U : 256U;
                  sm_line_map_t *na = (sm_line_map_t *)realloc(sm_lines, (size_t)nc * sizeof(sm_line_map_t));
                  if (na) { sm_lines = na; sm_line_cap = nc; } else { sm_oom = true; break; }
                }
                sm_lines[sm_line_count++] = (sm_line_map_t){ (int32_t)i, (int32_t)m->emitted_orig_lines[li], (int32_t)m->emitted_orig_cols[li], (int32_t)li };
              }
              sm_cursor = buf.len;
            } else {
              SM_SYNC_LINES((int32_t)i, 0);
            }
          }

          if (m->is_cjs) {
            char cjs_ns[96];
            int cnl = snprintf(cjs_ns, sizeof(cjs_ns), "  __lazy_ns_m%u = ", lm);
            if (cnl > 0 && (size_t)cnl < sizeof(cjs_ns)) tmt_min_buf_append(&buf, (const uint8_t *)cjs_ns, (size_t)cnl);
            emit_esm_ns_object(&buf, &g, lm, lazy_mods);
            buf_cstr(&buf, ";\n");
          }

          char mftr[160];
          int mfl = snprintf(mftr, sizeof(mftr),
            "});\nfunction __load_m%u() { return Promise.resolve().then(() => __esmR.eval(%u)).then(() => __lazy_ns_m%u); }\n",
            lm, lm, lm);
          if (mfl > 0 && (size_t)mfl < sizeof(mftr)) tmt_min_buf_append(&buf, (const uint8_t *)mftr, (size_t)mfl);
          SM_SYNC_LINES(-1, 0);
        }
      }
    }

    /* Emit eager modules in this chunk in deterministic execution order */
    for (uint32_t i = 0; i < cp->mod_count; i++) {
      uint32_t mid = cp->mods[i];
      bnd_mod_t *m = &g.mods[mid];
      if (!splitting && lazy_mods[mid]) continue; /* emitted lazily above inside __esmR.reg(...) */
      if (m->emitted.len > 0) {
        tmt_min_buf_append(&buf, m->emitted.data, m->emitted.len);
        if (want_sm && !sm_oom && m->emitted_line_count > 0) {
          for (uint32_t li = 0; li < m->emitted_line_count; li++) {
            if (sm_line_count >= sm_line_cap) {
              uint32_t nc = sm_line_cap ? sm_line_cap * 2U : 256U;
              sm_line_map_t *na = (sm_line_map_t *)realloc(sm_lines, (size_t)nc * sizeof(sm_line_map_t));
              if (na) { sm_lines = na; sm_line_cap = nc; } else { sm_oom = true; break; }
            }
            sm_lines[sm_line_count++] = (sm_line_map_t){ (int32_t)i, (int32_t)m->emitted_orig_lines[li], (int32_t)m->emitted_orig_cols[li], (int32_t)li };
          }
          sm_cursor = buf.len;
        } else {
          SM_SYNC_LINES((int32_t)i, 0);
        }
      }
      if (static_ns_needed[mid] && (splitting || !lazy_mods[mid])) {
        if (splitting && cp->entry_mod == (int32_t)mid && !g.mods[mid].is_cjs) {
          /* Entry chunk self-namespace: alias the real ESM module namespace object via self-import
           * so in-chunk static ns === cross-chunk static ns === dynamic import() (Sol R3 #3) */
          char mid_str[32];
          int ml = snprintf(mid_str, sizeof(mid_str), "%u", mid);
          if (ml > 0 && (size_t)ml < sizeof(mid_str)) {
            buf_cstr(&buf, "import * as __ns_ext_m");
            tmt_min_buf_append(&buf, (const uint8_t *)mid_str, (size_t)ml);
            buf_cstr(&buf, " from './");
            buf_cstr(&buf, cp->file_name);
            buf_cstr(&buf, "';\nfunction __get_ns_m");
            tmt_min_buf_append(&buf, (const uint8_t *)mid_str, (size_t)ml);
            buf_cstr(&buf, "() { return __ns_ext_m");
            tmt_min_buf_append(&buf, (const uint8_t *)mid_str, (size_t)ml);
            buf_cstr(&buf, "; }\n");
          }
        } else {
          /* Shared cached Module Namespace Exotic Object (`staticNs1 === staticNs2 === await import(...)`) */
          char hdr[160];
          int hl = snprintf(hdr, sizeof(hdr), "var __ns_m%u;\nfunction __get_ns_m%u() { return __ns_m%u || (__ns_m%u = ", mid, mid, mid, mid);
          if (hl > 0 && (size_t)hl < sizeof(hdr)) tmt_min_buf_append(&buf, (const uint8_t *)hdr, (size_t)hl);
          emit_esm_ns_object(&buf, &g, mid, lazy_mods);
          buf_cstr(&buf, "); }\n");
          if (!splitting && dyn_targets[mid]) {
            int dl = snprintf(hdr, sizeof(hdr), "function __load_m%u() { return Promise.resolve(__get_ns_m%u()); }\n", mid, mid);
            if (dl > 0 && (size_t)dl < sizeof(hdr)) tmt_min_buf_append(&buf, (const uint8_t *)hdr, (size_t)dl);
          }
        }
        static_ns_needed[mid] = 0U; /* emitted */
        SM_SYNC_LINES(-1, 0);
      }
    }
    free(static_ns_needed);

    /* Entry / Shared Chunk Exports (reuses cached `resolved_exports` table!) */
    if (cp->entry_mod >= 0 && !g.mods[cp->entry_mod].is_cjs) {
      uint8_t *sv = (uint8_t *)calloc(g.mod_count ? g.mod_count : 1U, 1U);
      uint8_t *ev = (uint8_t *)calloc(g.mod_count ? g.mod_count : 1U, 1U);
      if (!sv || !ev || !ensure_resolved_exports(&g, (uint32_t)cp->entry_mod, sv, ev)) {
        buf.oom = true;
      }
      free(ev);
      free(sv);

      const bnd_ns_export_t *epairs = g.mods[cp->entry_mod].resolved_exports;
      uint32_t ep_count = g.mods[cp->entry_mod].resolved_export_count;

      if (!buf.oom && opts->format == TMT_BND_FMT_ESM && ep_count > 0) {
        /* Materialize any non-direct `export * as ns from './target'` re-exported namespaces before `export { ... }`.
         * For splitting entry-chunk targets, `__ns_ext_m<id>` is already a live hoisted `import * as` binding,
         * so export it directly (`export { __ns_ext_m<id> as ns }`) with zero TDZ during cyclic entry imports! */
        uint32_t reexp_ns_idx = 0;
        for (uint32_t i = 0; i < ep_count; i++) {
          if (epairs[i].decl_idx < 0 && epairs[i].mod_id >= 0) {
            int32_t rmod = epairs[i].mod_id;
            int32_t rc = mod_to_chunk[rmod];
            bool direct_ext_ns = (splitting && rc >= 0 && cplans[rc].entry_mod == rmod && !g.mods[rmod].is_cjs);
            if (!direct_ext_ns) {
              char nsl[96];
              int nl = snprintf(nsl, sizeof(nsl), "const __reexp_ns_%u = __get_ns_m%d();\n", reexp_ns_idx++, rmod);
              if (nl > 0 && (size_t)nl < sizeof(nsl)) tmt_min_buf_append(&buf, (const uint8_t *)nsl, (size_t)nl);
            }
          }
        }
        bool first_e = true;
        reexp_ns_idx = 0;
        for (uint32_t i = 0; i < ep_count; i++) {
          char ns_cn[48];
          const char *cn = NULL;
          if (epairs[i].decl_idx < 0 && epairs[i].mod_id >= 0) {
            int32_t rmod = epairs[i].mod_id;
            int32_t rc = mod_to_chunk[rmod];
            bool direct_ext_ns = (splitting && rc >= 0 && cplans[rc].entry_mod == rmod && !g.mods[rmod].is_cjs);
            if (direct_ext_ns) snprintf(ns_cn, sizeof(ns_cn), "__ns_ext_m%d", rmod);
            else snprintf(ns_cn, sizeof(ns_cn), "__reexp_ns_%u", reexp_ns_idx++);
            cn = ns_cn;
          } else if (epairs[i].decl_idx >= 0) {
            cn = g.mods[epairs[i].mod_id].decls[epairs[i].decl_idx].canonical_name;
          }
          if (!cn) continue;
          const char *ename = epairs[i].ename;
          if (first_e) { buf_cstr(&buf, "export { "); first_e = false; }
          else buf_cstr(&buf, ", ");
          buf_cstr(&buf, cn);
          if (strcmp(cn, ename) != 0) {
            buf_cstr(&buf, " as ");
            if (bnd_is_simple_ident(ename)) buf_cstr(&buf, ename);
            else bnd_json_append_escaped(&buf, (const uint8_t *)ename, strlen(ename));
          }
        }
        if (!first_e) buf_cstr(&buf, " };\n");
      } else if (!buf.oom && opts->format == TMT_BND_FMT_CJS && ep_count > 0) {
        for (uint32_t i = 0; i < ep_count; i++) {
          char ns_cn[48];
          const char *cn = NULL;
          if (epairs[i].decl_idx < 0 && epairs[i].mod_id >= 0) {
            snprintf(ns_cn, sizeof(ns_cn), "__get_ns_m%d()", epairs[i].mod_id);
            cn = ns_cn;
          } else if (epairs[i].decl_idx >= 0) {
            cn = g.mods[epairs[i].mod_id].decls[epairs[i].decl_idx].canonical_name;
          }
          if (!cn) continue;
          const char *ename = epairs[i].ename;
          buf_cstr(&buf, "Object.defineProperty(exports, ");
          bnd_json_append_escaped(&buf, (const uint8_t *)ename, strlen(ename));
          buf_cstr(&buf, ", { enumerable: true, get: () => ");
          buf_cstr(&buf, cn);
          buf_cstr(&buf, " });\n");
        }
      } else if (!buf.oom && opts->format == TMT_BND_FMT_IIFE && opts->global_name && opts->global_name[0] && ep_count > 0) {
        bool first_e = true;
        for (uint32_t i = 0; i < ep_count; i++) {
          char ns_cn[48];
          const char *cn = NULL;
          if (epairs[i].decl_idx < 0 && epairs[i].mod_id >= 0) {
            snprintf(ns_cn, sizeof(ns_cn), "__get_ns_m%d()", epairs[i].mod_id);
            cn = ns_cn;
          } else if (epairs[i].decl_idx >= 0) {
            cn = g.mods[epairs[i].mod_id].decls[epairs[i].decl_idx].canonical_name;
          }
          if (!cn) continue;
          const char *ename = epairs[i].ename;
          if (first_e) { buf_cstr(&buf, "return { "); first_e = false; }
          else buf_cstr(&buf, ", ");
          if (bnd_is_simple_ident(ename)) {
            buf_cstr(&buf, ename);
          } else {
            tmt_min_buf_push(&buf, '[');
            bnd_json_append_escaped(&buf, (const uint8_t *)ename, strlen(ename));
            tmt_min_buf_push(&buf, ']');
          }
          buf_cstr(&buf, ": ");
          buf_cstr(&buf, cn);
        }
        if (!first_e) buf_cstr(&buf, " };\n");
      }
    } else if (cp->entry_mod >= 0 && g.mods[cp->entry_mod].is_cjs) {
      char line[96];
      if (opts->format == TMT_BND_FMT_CJS) {
        int ll = snprintf(line, sizeof(line), "module.exports = __require_m%d();\n", cp->entry_mod);
        tmt_min_buf_append(&buf, (const uint8_t *)line, (size_t)ll);
      } else if (opts->format == TMT_BND_FMT_ESM) {
        int ll = snprintf(line, sizeof(line), "export default __require_m%d();\n", cp->entry_mod);
        tmt_min_buf_append(&buf, (const uint8_t *)line, (size_t)ll);
      } else {
        int ll = snprintf(line, sizeof(line), "return __require_m%d();\n", cp->entry_mod);
        tmt_min_buf_append(&buf, (const uint8_t *)line, (size_t)ll);
      }
    }

    /* Cross-chunk exports for shared chunks (and cross-chunk shared `__get_ns_m<id>` helpers on any chunk) */
    if (splitting && cplan_count > 1U) {
      tmt_min_buf_t slist;
      tmt_min_buf_init(&slist);
      if (cp->entry_mod < 0) {
        for (uint32_t i = 0; i < cp->mod_count; i++) {
          bnd_mod_t *m = &g.mods[cp->mods[i]];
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
          char gn[48];
          int gl = snprintf(gn, sizeof(gn), "__get_ns_m%u", mid);
          if (gl > 0 && (size_t)gl < sizeof(gn)) {
            if (slist.len > 0) tmt_min_buf_append(&slist, (const uint8_t *)", ", 2U);
            tmt_min_buf_append(&slist, (const uint8_t *)gn, (size_t)gl);
          }
        }
      }
      if (slist.oom) buf.oom = true;
      else if (slist.len > 0) {
        tmt_min_buf_append(&buf, (const uint8_t *)"export { ", 9U);
        tmt_min_buf_append(&buf, slist.data, slist.len);
        tmt_min_buf_append(&buf, (const uint8_t *)" };\n", 4U);
      }
      tmt_min_buf_free(&slist);
    }

    if (opts->format == TMT_BND_FMT_IIFE) {
      tmt_min_buf_append(&buf, (const uint8_t *)"})();\n", 6U);
    }

    SM_SYNC_LINES(-1, 0);
    #undef SM_SYNC_LINES

    if (sm_oom || buf.oom) {
      free(sm_lines);
      tmt_min_buf_free(&buf);
      free(split_ns_owner);
  free(split_ns_cross);
  free(dyn_targets); free(lazy_mods);
      for (uint32_t k = 0; k < cplan_count; k++) { free(cplans[k].mods); free(cplans[k].file_name); }
      free(cplans); free(mod_to_chunk); free(exec_order); free(entry_mods); graph_free(&g);
      tmt_bnd_result_free(out);
      out->error_message = bnd_strdup("Out of memory assembling chunk");
      return false;
    }

    /* Inline Zero-Copy Minification or Define Replacement (with optional SourceMap composition!) */
    tmt_min_map_t min_map;
    tmt_min_map_init(&min_map);
    bool did_minify = false;
    if ((opts->flags & TMT_BND_OPT_MINIFY) || opts->define_count > 0) {
      uint32_t mflags = 0;
      if (opts->flags & TMT_BND_OPT_MINIFY) {
        mflags |= TMT_MIN_WHITESPACE | TMT_MIN_SYNTAX | TMT_MIN_IDENTIFIERS;
        if (opts->flags & TMT_BND_OPT_KEEP_NAMES) mflags |= TMT_MIN_KEEP_NAMES;
        if (opts->flags & TMT_BND_OPT_KEEP_LEGAL) mflags |= TMT_MIN_KEEP_LEGAL;
      } else {
        /* Define-only without whitespace/identifier mangling */
        mflags |= TMT_MIN_WHITESPACE;
      }
      if (opts->format == TMT_BND_FMT_ESM) mflags |= TMT_MIN_MODULE;
      tmt_minify_opts_t mopts = { mflags, opts->defines, opts->define_count };
      tmt_min_buf_t min_out;
      tmt_min_buf_init(&min_out);
      if (tmt_minify_js_mapped(buf.data, (uint32_t)buf.len, &mopts, &min_out, want_sm ? &min_map : NULL)) {
        tmt_min_buf_free(&buf);
        buf = min_out;
        did_minify = true;
      } else {
        tmt_min_buf_free(&min_out);
      }
    }

    if (buf.oom) {
      tmt_min_map_free(&min_map);
      free(sm_lines);
      tmt_min_buf_free(&buf);
      free(split_ns_owner);
  free(split_ns_cross);
  free(dyn_targets); free(lazy_mods);
      for (uint32_t k = 0; k < cplan_count; k++) { free(cplans[k].mods); free(cplans[k].file_name); }
      free(cplans); free(mod_to_chunk); free(exec_order); free(entry_mods); graph_free(&g);
      tmt_bnd_result_free(out);
      out->error_message = bnd_strdup("Out of memory assembling bundle output");
      return false;
    }

    ch->code = buf.data;
    ch->code_len = buf.len;

    if (want_sm) {
      if (min_map.oom || !build_sourcemap_v3(ch->file_name, &g, cp->mods, cp->mod_count, sm_lines, sm_line_count,
                                             did_minify ? &min_map : NULL, &ch->map, &ch->map_len)) {
        tmt_min_map_free(&min_map);
        free(sm_lines);
        free(split_ns_owner);
  free(split_ns_cross);
  free(dyn_targets); free(lazy_mods);
        for (uint32_t k = 0; k < cplan_count; k++) { free(cplans[k].mods); free(cplans[k].file_name); }
        free(cplans); free(mod_to_chunk); free(exec_order); free(entry_mods); graph_free(&g);
        tmt_bnd_result_free(out);
        out->error_message = bnd_strdup("Out of memory generating source map");
        return false;
      }
    }
    tmt_min_map_free(&min_map);
    free(sm_lines);
  }

  free(split_ns_owner);
  free(split_ns_cross);
  free(dyn_targets);
  free(lazy_mods);
  for (uint32_t ci = 0; ci < cplan_count; ci++) {
    free(cplans[ci].mods);
    free(cplans[ci].file_name);
  }
  free(cplans);
  free(mod_to_chunk);
  free(exec_order);
  free(entry_mods);
  graph_free(&g);
  return true;
}
