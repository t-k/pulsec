#ifdef __linux__
#define _DEFAULT_SOURCE 1
#include <sys/mman.h>
#include <unistd.h>
#endif
#include "check.h"
#include "v2/v2.h"
#ifndef PULSEC_LINT_ONLY
#include "v2/ast.h"
#include "v2/snapshot.h"
#endif
#include "analyzer.h"
#ifndef PULSEC_LINT_ONLY
#include "v2/ast.h"
#endif
#include <ctype.h>
#include <dirent.h>
#include <limits.h>
#include <stdarg.h>
#include <stdio.h>
#include <strings.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>
#include <pthread.h>
#include <stdatomic.h>

struct Chunk {
  Chunk *prev;
  size_t used, capacity;
  max_align_t data[];
};

static void fatal(const char *msg) {
  fprintf(stderr, "pulsec-check-c: %s\n", msg);
  exit(2);
}

static bool alloc_align_size(size_t size, size_t unit, size_t header_size, size_t limit, _out size_t *out)
  _requires(unit > 0 && header_size <= limit && unit <= limit - header_size)
  _ensures(return ==> (*out >= size && *out % unit == 0 && *out <= limit - header_size))
  _ensures(!return ==> *out == 0)
{
  if (size > limit - header_size - unit) {
    *out = 0;
    return false;
  }
  size_t aligned = ((size + unit - 1) / unit) * unit;
  *out = aligned;
  return true;
}

static size_t alloc_chunk_cap(size_t size, size_t previous)
  _ensures(return >= 262144 && return >= size)
  _ensures(size > 4194304 ==> return == size)
  _ensures(size <= 4194304 ==> return <= 4194304)
{
  size_t cap = previous >= 2097152 ? 4194304 : previous * 2;
  if (cap < 262144)
    cap = 262144;
  return size > cap ? size : cap;
}

void *alloc_zero(Arena *a, size_t size) {
  size_t unit = sizeof(max_align_t);
  size_t aligned = 0;
  if (!alloc_align_size(size, unit, sizeof(Chunk), SIZE_MAX, &aligned))
    fatal("allocation overflow");
  size = aligned;
  Chunk *c = a->head;
  if (!c || size > c->capacity - c->used) {
    size_t cap = alloc_chunk_cap(size, c ? c->capacity : 0);
    c = calloc(1, sizeof(Chunk) + cap);
    if (!c)
      fatal("out of memory");
    c->prev = a->head;
    a->head = c;
    c->capacity = cap;
  }
  void *p = (char *)c->data + c->used;
  c->used += size;
  return p;
}
void release(Arena *a) {
  while (a->head) {
    Chunk *c = a->head;
    a->head = c->prev;
    free(c);
  }
}

char *format(Arena *a, const char *fmt, ...) {
  va_list args, copy;
  va_start(args, fmt);
  va_copy(copy, args);
  int n = vsnprintf(NULL, 0, fmt, copy);
  va_end(copy);
  if (n < 0)
    fatal("format error");
  char *s = alloc_zero(a, (size_t)n + 1);
  vsnprintf(s, (size_t)n + 1, fmt, args);
  va_end(args);
  return s;
}

static bool regular(const char *path) {
  struct stat st;
  return !stat(path, &st) && S_ISREG(st.st_mode);
}
static bool directory(const char *path) {
  struct stat st;
  return !stat(path, &st) && S_ISDIR(st.st_mode);
}
size_t v2_wildcard_star(_array const uint8_t *pat, size_t len)
  _requires(pat._length == len)
  _ensures(_forall(size_t k, k < len && pat[k] == 42u &&
      _forall(size_t j, j < len ==> (pat[j] >= 32u && pat[j] != 127u && (pat[j] != 42u || j == k))) ==> return == k))
  _ensures(return <= len)
  _ensures(return < len ==> pat[return] == 42u)
  _ensures(return < len ==> _forall(size_t j, j < len ==> (pat[j] >= 32u && pat[j] != 127u && (pat[j] != 42u || j == return))))
{
  size_t star = len;
  size_t i = 0;
  while (i < len)
    _invariant(_live(i) && _live(star))
    _invariant(i <= len && pat._length == len && (star == len || star < i))
    _invariant(star < len ==> pat[star] == 42u)
    _invariant(_forall(size_t j, j < i ==> (pat[j] >= 32u && pat[j] != 127u && (pat[j] != 42u || j == star))))
    _decreases(len - i)
  {
    if (pat[i] < 32u || pat[i] == 127u)
      return len;
    if (pat[i] == 42u) {
      if (star != len)
        return len;
      star = i;
    }
    i++;
  }
  return star;
}

bool v2_wildcard_pattern_valid(_array const uint8_t *pat, size_t len)
  _requires(pat._length == len)
  _ensures(_forall(size_t k, k < len && pat[k] == 42u &&
      _forall(size_t j, j < len ==> (pat[j] >= 32u && pat[j] != 127u && (pat[j] != 42u || j == k))) ==> return))
  _ensures(return ==> (len > 0u && _exists(size_t k, k < len && pat[k] == 42u)))
  _ensures(return ==> _forall(size_t j, j < len ==> (pat[j] >= 32u && pat[j] != 127u && (pat[j] == 42u ==> _forall(size_t k, k < len && pat[k] == 42u ==> k == j)))))
{
  return v2_wildcard_star(pat, len) < len;
}

bool v2_wildcard_match(_array const uint8_t *pat, size_t plen, _array const uint8_t *spec, size_t slen)
  _requires(pat._length == plen && spec._length == slen)
  _ensures(_forall(size_t k, k < plen && plen - 1u <= slen && pat[k] == 42u &&
      _forall(size_t j, j < plen ==> (pat[j] >= 32u && pat[j] != 127u && (pat[j] != 42u || j == k))) &&
      _forall(size_t j, j < plen ==> ((j < k ==> pat[j] == spec[j]) && (j > k ==> pat[j] == spec[slen - (plen - j)]))) ==> return))
  _ensures(return ==> (plen > 0u && plen - 1u <= slen && _exists(size_t k, k < plen && pat[k] == 42u)))
  _ensures(return ==> _forall(size_t k, k < plen && pat[k] == 42u ==> _forall(size_t j, j < plen ==> (pat[j] >= 32u && pat[j] != 127u && (j != k ==> pat[j] != 42u) && (j < k ==> pat[j] == spec[j]) && (j > k ==> pat[j] == spec[slen - (plen - j)])))))
{
  size_t star = v2_wildcard_star(pat, plen);
  if (star == plen || plen - 1u > slen)
    return false;
  size_t i = 0;
  while (i < plen)
    _invariant(_live(i))
    _invariant(i <= plen && pat._length == plen && spec._length == slen && star < plen && plen - 1u <= slen)
    _invariant(_forall(size_t k, k < plen && pat[k] == 42u ==> k == star))
    _invariant(pat[star] == 42u)
    _invariant(_forall(size_t j, j < plen ==> (pat[j] >= 32u && pat[j] != 127u && (pat[j] != 42u || j == star))))
    _invariant(_forall(size_t j, j < i ==> ((j < star ==> pat[j] == spec[j]) && (j > star ==> pat[j] == spec[slen - (plen - j)]))))
    _decreases(plen - i)
  {
    if (i < star && pat[i] != spec[i])
      return false;
    if (i > star && pat[i] != spec[slen - (plen - i)])
      return false;
    i++;
  }
  return true;
}

static bool ends_bytes(_array const uint8_t *s, size_t a, _array const uint8_t *suffix, size_t b)
  _requires(s._length == a && suffix._length == b)
  _ensures(return ==> a >= b)
  _ensures(a < b ==> !return)
  _ensures(b == 0 ==> return)
{
  if (a < b)
    return false;
  size_t off = a - b;
  size_t i = 0;
  while (i < b)
    _invariant(i <= b && a >= b && off == a - b && s._length == a && suffix._length == b)
    _decreases(b - i)
  {
    if (s[off + i] != suffix[i])
      return false;
    i++;
  }
  return true;
}
static bool ends(const char *s, const char *suffix) {
  return ends_bytes((const uint8_t *)s, strlen(s), (const uint8_t *)suffix, strlen(suffix));
}
static size_t path_parent_len(_array const uint8_t *path, size_t n)
  _requires(path._length == n)
  _ensures(return < n || return == 0)
  _ensures(return > 0 ==> path[return] == 47)
{
  size_t i = n;
  while (i > 0)
    _invariant(i <= n && path._length == n)
    _decreases(i)
  {
    i--;
    if (path[i] == '/')
      return i;
  }
  return 0;
}
static char *parent(Arena *a, const char *path) {
  size_t slash = path_parent_len((const uint8_t *)path, strlen(path));
  return slash == 0 ? "/" : format(a, "%.*s", (int)slash, path);
}
static size_t skip_dot_slash_prefix(_array const uint8_t *s, size_t n)
  _requires(s._length == n)
  _ensures(return <= n)
  _ensures(n - return < 2u || s[return] != 46u || s[return + 1] != 47u)
{
  size_t i = 0;
  while (n - i >= 2u && s[i] == '.' && s[i + 1] == '/')
    _invariant(i <= n && s._length == n)
    _decreases(n - i)
  {
    i += 2;
  }
  return i;
}
static char *join(Arena *a, const char *dir, const char *file) {
  if (*file == '/')
    return format(a, "%s", file);
  file += skip_dot_slash_prefix((const uint8_t *)file, strlen(file));
  return format(a, "%s%s%s", dir, eq(dir, "/") ? "" : "/", file);
}

static bool has_utf8_bom(_array const uint8_t *s, size_t n)
  _requires(s._length == n)
  _ensures(n < 3 ==> !return)
  _ensures(return ==> (n >= 3 && s[0] == 0xEF && s[1] == 0xBB && s[2] == 0xBF))
  _ensures((n >= 3 && s[0] == 0xEF && s[1] == 0xBB && s[2] == 0xBF) ==> return)
{
  return n >= 3 && s[0] == 0xEF && s[1] == 0xBB && s[2] == 0xBF;
}

static bool is_valid_file_size(int64_t size)
  _ensures(return == (size >= 0 && size <= 33554432))
{
  return size >= 0 && size <= 33554432;
}

static char *read_all(Arena *a, const char *path, size_t *length) {
  struct stat st;
  if (stat(path, &st) || !S_ISREG(st.st_mode) || !is_valid_file_size((int64_t)st.st_size))
    return NULL;
  FILE *f = fopen(path, "rb");
  if (!f)
    return NULL;
  size_t n = (size_t)st.st_size;
  char *s = alloc_zero(a, n + 1);
  bool ok = fread(s, 1, n, f) == n && fgetc(f) == EOF && !ferror(f);
  fclose(f);
  if (!ok || memchr(s, 0, n))
    return NULL;
  if (has_utf8_bom((const uint8_t *)s, n)) {
    memmove(s, s + 3, n - 2);
    n -= 3;
  }
  if (length)
    *length = n;
  return s;
}

/* JSONC. Preserve the origin of each inherited path list. */
typedef struct Json Json;
struct Json {
  char *key, *value;
  char kind;
  Json *child, *next;
};
typedef struct {
  Arena *arena;
  const char *s;
  bool bad;
} Reader;
static char peek(Reader *r) {
  for (;;) {
    while (isspace((unsigned char)*r->s))
      r->s++;
    if (!strncmp(r->s, "//", 2))
      r->s += strcspn(r->s, "\r\n");
    else if (!strncmp(r->s, "/*", 2)) {
      const char *end = strstr(r->s + 2, "*/");
      if (!end) {
        r->bad = true;
        return 0;
      }
      r->s = end + 2;
    } else
      return *r->s;
  }
}
static bool is_control_byte(uint8_t c)
  _ensures(return == (c < 32 || c == 127))
{
  return c < 32 || c == 127;
}
static bool is_json_escape_byte(uint8_t c)
  _ensures(return == (c == 47 || c == 92 || c == 34))
{
  return c == '/' || c == '\\' || c == '"';
}
static uint8_t json_close_delim(uint8_t open)
  _ensures(open == 91 ==> return == 93)
  _ensures(open == 123 ==> return == 125)
  _ensures((open != 91 && open != 123) ==> return == 0)
{
  if (open == '[')
    return ']';
  if (open == '{')
    return '}';
  return 0;
}
static char *string(Reader *r) {
  if (peek(r) != '"') {
    r->bad = true;
    return NULL;
  }
  const char *start = ++r->s;
  while (*r->s && *r->s != '"') {
    if (*r->s == '\\' && r->s[1])
      r->s++;
    if (is_control_byte((uint8_t)*r->s))
      r->bad = true;
    r->s++;
  }
  if (!*r->s) {
    r->bad = true;
    return NULL;
  }
  char *s = alloc_zero(r->arena, r->s - start + 1), *out = s;
  while (start < r->s) {
    if (*start == '\\') {
      start++;
      if (!is_json_escape_byte((uint8_t)*start))
        r->bad = true;
    }
    *out++ = *start++;
  }
  r->s++;
  return s;
}
static Json *json(Reader *r, int depth) {
  if (depth > 96 || r->bad) {
    r->bad = true;
    return NULL;
  }
  Json *j = NEW(r->arena, Json);
  char c = j->kind = peek(r);
  if (c == '"')
    j->value = string(r);
  else if (c == '[' || c == '{') {
    r->s++;
    char end = (char)json_close_delim((uint8_t)c);
    Json **tail = &j->child;
    while (!r->bad && peek(r) != end) {
      char *key = NULL;
      if (c == '{') {
        key = string(r);
        if (!key || peek(r) != ':') {
          r->bad = true;
          break;
        }
        r->s++;
      }
      Json *item = json(r, depth + 1);
      if (!item || r->bad)
        break;
      item->key = key;
      *tail = item;
      tail = &item->next;
      if (peek(r) != ',')
        break;
      r->s++;
    }
    if (peek(r) != end)
      r->bad = true;
    else
      r->s++;
  } else {
    size_t n = strcspn(r->s, " \t\n\r,]}/");
    j->value = format(r->arena, "%.*s", (int)n, r->s);
    if (!n || (!eq(j->value, "true") && !eq(j->value, "false") && !eq(j->value, "null") && !isdigit((unsigned char)c)))
      r->bad = true;
    r->s += n;
  }
  return j;
}
static Json *read_json(Arena *a, const char *path) {
  char *s = read_all(a, path, NULL);
  if (!s)
    return NULL;
  if (!strncmp(s, "\xef\xbb\xbf", 3))
    s += 3;
  Reader r = {a, s, false};
  Json *j = json(&r, 0);
  return peek(&r) || r.bad || !j || j->kind != '{' ? NULL : j;
}
static Json *get(Json *obj, const char *key) {
  Json *v = NULL;
  for (Json *j = obj ? obj->child : NULL; j; j = j->next)
    if (j->key && eq(j->key, key))
      v = j;
  return v;
}
static char *value(Json *obj, const char *key) {
  Json *j = get(obj, key);
  return j && j->kind == '"' ? j->value : NULL;
}

typedef struct {
  bool node_format, bundler;
  Module *bundler_importer;
  bool bundler_require;
  Json *files, *include, *exclude, *paths, *types;
  const char *base, *out, *module, *target, *resolution;
  /* baseUrlの絶対パス。pathsの基準になり、相対でない指定子をnode_modulesより先に探す。 */
  const char *base_url;
  const char *unsupported_opts;
  size_t unsupported_opt_count;
  const char *jsx_runtime;
  bool has_jsx, classic_jsx, factory, fragment, explicit_lib, has_references, out_has_config_dir;
  bool declaration, composite, declaration_map, declaration_only, inline_sources, source_map, inline_map;
  Json *preserve_const_enums;
  bool source_root, map_root, declaration_disabled, ts_extensions, no_emit;
  /* strictが既に有効にする指定のうち、trueと明示された最後の名前。 */
  const char *strict_member;
  bool synthetic_default, es_interop;
} Config;
/* kは_forallの束縛変数になる。括弧で囲むとPALがキャストと読むので、囲まない。 */
#define ENTRY_PARENT_AT(s, n, k) \
  (k + 1u < n && s[k] == 46u && s[k + 1u] == 46u && (k == 0u || s[k - 1u] == 47u) && (k + 2u == n || s[k + 2u] == 47u))
#define ENTRY_BYTE_OK(s, n, k) (s[k] >= 32u && s[k] != 127u && s[k] != 92u && !ENTRY_PARENT_AT(s, n, k))

/* package.jsonが指すパスを、パッケージの中の相対パスとして扱ってよいか。 */
static bool is_package_entry(_array const uint8_t *s, size_t n)
  _requires(s._length == n)
  _ensures(return ==> (n > 0u && s[0] != 47u && _forall(size_t j, j < n ==> ENTRY_BYTE_OK(s, n, j))))
  _ensures((n > 0u && s[0] != 47u && _forall(size_t j, j < n ==> ENTRY_BYTE_OK(s, n, j))) ==> return)
{
  if (n == 0u || s[0] == 47u)
    return false;
  size_t i = 0;
  while (i < n)
    _invariant(_live(i))
    _invariant(i <= n && s._length == n && n > 0u && s[0] != 47u)
    _invariant(_forall(size_t j, j < i ==> ENTRY_BYTE_OK(s, n, j)))
    _decreases(n - i)
  {
    if (s[i] < 32u || s[i] == 127u || s[i] == 92u)
      return false;
    if (i + 1u < n && s[i] == 46u && s[i + 1u] == 46u && (i == 0u || s[i - 1u] == 47u) &&
        (i + 2u == n || s[i + 2u] == 47u))
      return false;
    i++;
  }
  return true;
}

/* 末尾のJavaScriptの拡張子の長さ。.jsは3、.jsx・.mjs・.cjsは4、それ以外は0。 */
static size_t js_extension_len(_array const uint8_t *s, size_t n)
  _requires(s._length == n)
  _ensures((n >= 3u && s[n - 3u] == 46u && s[n - 2u] == 106u && s[n - 1u] == 115u) ==> return == 3u)
  _ensures((n >= 4u && s[n - 4u] == 46u && ((s[n - 3u] == 106u && s[n - 2u] == 115u && s[n - 1u] == 120u) ||
      ((s[n - 3u] == 109u || s[n - 3u] == 99u) && s[n - 2u] == 106u && s[n - 1u] == 115u))) ==> return == 4u)
  _ensures(return == 0u || return == 3u || return == 4u)
  _ensures(return == 3u ==> (n >= 3u && s[n - 3u] == 46u && s[n - 2u] == 106u && s[n - 1u] == 115u))
  _ensures(return == 4u ==> (n >= 4u && s[n - 4u] == 46u && ((s[n - 3u] == 106u && s[n - 2u] == 115u && s[n - 1u] == 120u) ||
      ((s[n - 3u] == 109u || s[n - 3u] == 99u) && s[n - 2u] == 106u && s[n - 1u] == 115u))))
{
  if (n >= 3u && s[n - 3u] == 46u && s[n - 2u] == 106u && s[n - 1u] == 115u)
    return 3u;
  if (n < 4u || s[n - 4u] != 46u)
    return 0u;
  if (s[n - 3u] == 106u && s[n - 2u] == 115u && s[n - 1u] == 120u)
    return 4u;
  if ((s[n - 3u] == 109u || s[n - 3u] == 99u) && s[n - 2u] == 106u && s[n - 1u] == 115u)
    return 4u;
  return 0u;
}

/* nodenextの相対指定子の末尾。1u: .jsか.d.ts、2u: .ts・.mts・.cts、3u: .tsx、0u: それ以外(.d.mtsと.d.ctsを含む)。
   2uと3uはallowImportingTsExtensionsがなければTypeScriptがエラーにする。 */
#define SPEC_TS(s, n) (n >= 3u && s[n - 3u] == 46u && s[n - 2u] == 116u && s[n - 1u] == 115u)
#define SPEC_JS(s, n) (n >= 3u && s[n - 3u] == 46u && s[n - 2u] == 106u && s[n - 1u] == 115u)
#define SPEC_DTS(s, n) (n >= 5u && s[n - 5u] == 46u && s[n - 4u] == 100u && SPEC_TS(s, n))
#define SPEC_MCTS(s, n) \
  (n >= 4u && s[n - 4u] == 46u && (s[n - 3u] == 109u || s[n - 3u] == 99u) && s[n - 2u] == 116u && s[n - 1u] == 115u)
#define SPEC_DMCTS(s, n) (n >= 6u && s[n - 6u] == 46u && s[n - 5u] == 100u && SPEC_MCTS(s, n))
#define SPEC_TSX(s, n) (n >= 4u && s[n - 4u] == 46u && s[n - 3u] == 116u && s[n - 2u] == 115u && s[n - 1u] == 120u)
static unsigned nodenext_spec_kind(_array const uint8_t *s, size_t n)
  _requires(s._length == n)
  _ensures(return <= 3u)
  _ensures((return == 1u) == (n > 0u && s[0] == 46u && (SPEC_JS(s, n) || SPEC_DTS(s, n))))
  _ensures((return == 2u) == (n > 0u && s[0] == 46u && ((SPEC_TS(s, n) && !SPEC_DTS(s, n)) ||
                                                       (SPEC_MCTS(s, n) && !SPEC_DMCTS(s, n)))))
  _ensures((return == 3u) == (n > 0u && s[0] == 46u && SPEC_TSX(s, n)))
{
  if (n == 0u || s[0] != 46u)
    return 0u;
  if (SPEC_JS(s, n) || SPEC_DTS(s, n))
    return 1u;
  if (SPEC_TS(s, n))
    return 2u;
  if (SPEC_MCTS(s, n))
    return SPEC_DMCTS(s, n) ? 0u : 2u;
  return SPEC_TSX(s, n) ? 3u : 0u;
}

/* typesVersionsの範囲のうち、対応する最古のTypeScript 5.9に当たらないと言い切れる形。
   `<M.m`と`<=M.m`(一桁ずつで5.8以下)だけを認める。 */
#define OLD_TYPES_VERSION(s, k) \
  (s[k] >= 48u && s[k + 1u] == 46u && s[k + 2u] >= 48u && s[k + 2u] <= 57u && \
   (s[k] < 53u || (s[k] == 53u && s[k + 2u] <= 56u)))
static bool is_old_types_version(_array const uint8_t *s, size_t n)
  _requires(s._length == n)
  _ensures(return == ((n == 4u && s[0] == 60u && OLD_TYPES_VERSION(s, 1u)) ||
                      (n == 5u && s[0] == 60u && s[1] == 61u && OLD_TYPES_VERSION(s, 2u))))
{
  if (n == 4u)
    return s[0] == 60u && OLD_TYPES_VERSION(s, 1u);
  if (n == 5u)
    return s[0] == 60u && s[1] == 61u && OLD_TYPES_VERSION(s, 2u);
  return false;
}

/* rootの中にある通常ファイルなら、その実体のパス。 */
static const char *contained_file(Arena *a, const char *root, const char *path) {
  char real_root[PATH_MAX], real_path[PATH_MAX];
  if (!path || !realpath(root, real_root) || !realpath(path, real_path) || !regular(real_path))
    return NULL;
  size_t n = strlen(real_root);
  bool inside = !strncmp(real_path, real_root, n) && (real_path[n] == '/' || (n == 1 && real_root[0] == '/'));
  return inside ? format(a, "%s", real_path) : NULL;
}

/* TypeScriptが型を読むファイル。JavaScriptを指すパスは、隣の型宣言へ読み替える。JavaScript自体は返さない。 */
static const char *typed_file(Arena *a, const char *path, bool implicit_extension, bool explicit_target) {
  size_t n = strlen(path), cut = js_extension_len((const uint8_t *)path, n);
  if (ends(path, ".d.ts") || ends(path, ".d.mts") || ends(path, ".d.cts")) {
    if (explicit_target && regular(path))
      return path;
    cut = ends(path, ".d.ts") ? 5 : 6;
  } else if (ends(path, ".ts") || ends(path, ".tsx") || ends(path, ".mts") || ends(path, ".cts"))
    return regular(path) ? path : NULL;
  if (!cut && !implicit_extension)
    return NULL;
  static const char *const plain[] = {".ts", ".tsx", ".d.ts", NULL}, *const jsx[] = {".tsx", ".ts", ".d.ts", NULL},
                    *const esm[] = {".mts", ".d.mts", NULL}, *const cjs[] = {".cts", ".d.cts", NULL};
  const char *const *extensions = ends(path, ".mjs") || ends(path, ".d.mts") ? esm :
                                   ends(path, ".cjs") || ends(path, ".d.cts") ? cjs : ends(path, ".jsx") ? jsx : plain;
  for (; *extensions; extensions++) {
    char *candidate = format(a, "%.*s%s", (int)(n - cut), path, *extensions);
    if (regular(candidate))
      return candidate;
  }
  return NULL;
}

/* DefinitelyTypedでの名前。`p/sub`は`@types/p/sub`、`@s/p/sub`は`@types/s__p/sub`になる。 */
static const char *definitely_typed_spec(Arena *a, const char *spec) {
  if (!strncmp(spec, "@types/", 7))
    return NULL;
  if (*spec != '@')
    return format(a, "@types/%s", spec);
  const char *slash = strchr(spec, '/');
  return slash ? format(a, "@types/%.*s__%s", (int)(slash - (spec + 1)), spec + 1, slash + 1) : NULL;
}

typedef enum { LOOKUP_AUX, LOOKUP_NODE_IMPORT, LOOKUP_NODE_REQUIRE, LOOKUP_BUNDLER, LOOKUP_BUNDLER_REQUIRE, LOOKUP_NODE10 } LookupMode;

/* 1つのディレクトリ(パッケージ名ならその下のnode_modules)だけを調べる。
   stopは、見つからなかったものの、TypeScriptが別の答えを出し得るので探索を打ち切るべきことを示す。 */
static const char *locate_level(Arena *a, const char *dir, const char *spec, bool config, bool definitely_typed,
                                LookupMode mode, bool *stop) {
  bool relative = spec[0] == '.' || spec[0] == '/', untyped_export = false;
  char *base = relative ? join(a, dir, spec) : join(a, join(a, dir, "node_modules"), spec);
  Json *manifest = NULL;
  const char *found = NULL;
  if (config) {
    if (regular(base))
      return base;
    char *path = format(a, "%s.json", base);
    if (regular(path))
      return path;
  } else {
    if (!relative) {
      const char *slash = strchr(spec, '/');
      if (slash && spec[0] == '@')
        slash = strchr(slash + 1, '/');
      char *nm_dir = join(a, dir, "node_modules");
      char *pkg_root = slash ? join(a, nm_dir, format(a, "%.*s", (int)(slash - spec), spec)) : base;
      if (directory(pkg_root)) {
        manifest = read_json(a, join(a, pkg_root, "package.json"));
        Json *versions = get(manifest, "typesVersions");
        for (Json *k = (definitely_typed || mode != LOOKUP_AUX) && versions ? versions->child : NULL; k; k = k->next)
          if (!k->key || !is_old_types_version((const uint8_t *)k->key, strlen(k->key))) {
            *stop = true;
            return NULL;
          }
        Json *exports = get(manifest, "exports");
        if (exports && mode != LOOKUP_NODE10) {
          const char *sub_key = slash ? format(a, ".%s", slash) : ".";
          Json *target = NULL;
          if (exports->kind == '"') {
            if (!slash)
              target = exports;
          } else if (exports->kind == '{') {
            target = get(exports, sub_key);
            if (!target && !slash) {
              bool has_subpath_keys = false;
              for (Json *k = exports->child; k; k = k->next) {
                if (k->key && k->key[0] == '.') {
                  has_subpath_keys = true;
                  break;
                }
              }
              if (!has_subpath_keys)
                target = exports;
            }
          }
          if (!target && (definitely_typed || mode != LOOKUP_AUX)) {
            *stop = true;
            return NULL;
          }
          /* Follow active conditions in manifest order. Auxiliary type directives
             have no importing source file and retain their own lookup policy. */
          if (mode != LOOKUP_AUX) {
            /* The JSON reader limits nesting to 96 levels. Resume outer
               conditions when a nested JS target has no type information. */
            Json *pending[97];
            size_t depth = 0;
            bool untyped_js = false;
            *stop = true;
            while (target) {
              if (target->kind == '{') {
                for (Json *k = target->child; k; k = k->next)
                  if (k->key && !strncmp(k->key, "types@", 6) &&
                      !is_old_types_version((const uint8_t *)k->key + 6, strlen(k->key + 6)))
                    return NULL;
                if (target->child)
                  pending[depth++] = target->child;
              } else {
                if (target->kind != '"' || strncmp(target->value, "./", 2) ||
                    !is_package_entry((const uint8_t *)target->value, strlen(target->value)))
                  return NULL;
                const char *path = join(a, pkg_root, target->value);
                const char *typed = typed_file(a, path, false, true);
                if (typed)
                  return contained_file(a, pkg_root, typed);
                if (!js_extension_len((const uint8_t *)path, strlen(path)) || !contained_file(a, pkg_root, path))
                  return NULL;
                untyped_js = true;
              }
              target = NULL;
              while (depth && !target) {
                Json *k = pending[--depth];
                if (k->next)
                  pending[depth++] = k->next;
                if (k->key && (eq(k->key, "types") || eq(k->key, "default") ||
                    ((mode == LOOKUP_NODE_IMPORT || mode == LOOKUP_NODE_REQUIRE) && eq(k->key, "node")) ||
                    eq(k->key, mode == LOOKUP_NODE_REQUIRE || mode == LOOKUP_BUNDLER_REQUIRE ? "require" : "import")))
                  target = k;
              }
            }
            *stop = definitely_typed || !untyped_js;
            return NULL;
          }
          const char *entry = NULL;
          if (target && target->kind == '"') {
            entry = target->value;
          } else if (target && target->kind == '{') {
            /* 版の条件が付いたtypesは、plainなtypesより先に選ばれ得る。古い版だけのものと分からなければ、
               入れ子の条件も含めて、どれが選ばれるかを決めずに止める。 */
            for (Json *k = target->child; k; k = k->next)
              for (Json *v = k; v; v = v == k ? (k->kind == '{' ? k->child : NULL) : v->next)
                if (v->key && !strncmp(v->key, "types@", 6) &&
                    !is_old_types_version((const uint8_t *)v->key + 6, strlen(v->key + 6))) {
                  *stop = true;
                  return NULL;
                }
            entry = value(target, "types");
            const char *fallback = NULL;
            for (Json *k = target->child; k && !entry; k = k->next) {
              if (!k->key)
                continue;
              if (!eq(k->key, "import") && !eq(k->key, "require") && !eq(k->key, "default") && !eq(k->key, "node"))
                continue;
              if (k->kind == '{') {
                entry = value(k, "types");
                if (!entry && !fallback)
                  fallback = value(k, "default");
              } else if (k->kind == '"' && !fallback) {
                fallback = k->value;
              }
            }
            /* typesの値が条件オブジェクトなら、JavaScriptを指す条件より先に選ばれる。下の探索に任せる。 */
            if (!entry && !get(target, "types"))
              entry = fallback;
          }
          if (entry && is_package_entry((const uint8_t *)entry, strlen(entry))) {
            found = contained_file(a, pkg_root, typed_file(a, join(a, pkg_root, entry), false, true));
            if (found)
              return found;
            untyped_export = true;
          }
        }
        if (slash && (ends(base, ".d.ts") || ends(base, ".d.mts") || ends(base, ".d.cts")))
          return contained_file(a, pkg_root, typed_file(a, base, false, false));
      }
    }
    /* .mjsと.cjsの型は、対応する.mts・.ctsと、その宣言ファイルだけが持つ。拡張子を省いた指定子には補わない。 */
    if (relative && (mode == LOOKUP_NODE_IMPORT || ends(base, ".jsx") ||
                     ends(base, ".d.ts") || ends(base, ".d.mts") || ends(base, ".d.cts")))
      return typed_file(a, base, false, false);
    bool esm = ends(base, ".mjs"), cjs = ends(base, ".cjs"), jsx = ends(base, ".jsx");
    if (ends(base, ".js") || esm || cjs || jsx)
      *strrchr(base, '.') = 0;
    if ((ends(base, ".ts") || ends(base, ".tsx") || ends(base, ".mts") || ends(base, ".cts")) && regular(base))
      found = base;
    const char *extensions[] = {esm ? ".mts" : cjs ? ".cts" : jsx ? ".tsx" : ".ts",
                                esm ? ".d.mts" : cjs ? ".d.cts" : jsx ? ".ts" : ".tsx", ".d.ts"};
    for (size_t i = 0; !found && i < (esm || cjs ? 2u : 3u); i++) {
      char *path = format(a, "%s%s", base, extensions[i]);
      if (regular(path)) {
        if (!relative) {
          const char *slash = strchr(spec, '/');
          if (slash && spec[0] == '@')
            slash = strchr(slash + 1, '/');
          char *nm_dir = join(a, dir, "node_modules");
          char *pkg_root = slash ? join(a, nm_dir, format(a, "%.*s", (int)(slash - spec), spec)) : nm_dir;
          if (!contained_file(a, directory(pkg_root) ? pkg_root : nm_dir, path))
            continue;
        }
        found = path;
      }
    }
  }
  if (!found && directory(base)) {
    Json *pkg = read_json(a, join(a, base, "package.json"));
    const char *entry = value(pkg, config ? "tsconfig" : "typings");
    if (!entry && !config)
      entry = value(pkg, "types");
    const char *type = value(pkg, "type");
    bool implicit = mode != LOOKUP_NODE_IMPORT || !type || !eq(type, "module");
    if (entry && entry[0]) {
      if (!is_package_entry((const uint8_t *)entry, strlen(entry))) {
        *stop = true;
        return NULL;
      }
      char *joined = join(a, base, entry);
      const char *candidate = joined;
      if (!config && !regular(joined)) {
        candidate = typed_file(a, joined, implicit, false);
        if (implicit && !candidate && directory(joined))
          candidate = typed_file(a, join(a, joined, "index"), true, false);
      }
      found = contained_file(a, base, candidate);
      if (!found && candidate && regular(candidate)) {
        *stop = true;
        return NULL;
      }
    } else if (!config && value(pkg, "main")) {
      /* TypeScriptは、mainが指すJavaScriptの隣にある型宣言をindex.d.tsより先に読む。 */
      const char *main = value(pkg, "main");
      if (is_package_entry((const uint8_t *)main, strlen(main))) {
        char *joined = join(a, base, main);
        const char *typed = typed_file(a, joined, implicit, true);
        if (implicit && !typed && directory(joined))
          typed = typed_file(a, join(a, joined, "index"), true, false);
        found = contained_file(a, base, typed);
        if (typed && !found)
          *stop = true;
      } else if (main[0])
        *stop = true;
      if (*stop)
        return NULL;
    }
    if (!found && config) {
      char *path = join(a, base, "tsconfig.json");
      if (regular(path))
        return path;
    } else if (!found) {
      const char *index[] = {"index.ts", "index.tsx", "index.d.ts"};
      for (int i = 0; !found && i < 3; i++) {
        char *path = join(a, base, index[i]);
        if (!regular(path))
          continue;
        if (!relative && !contained_file(a, base, path)) {
          *stop = true;
          return NULL;
        }
        found = path;
      }
    }
  }
  /* exportsを読む設定では型なし、読まない設定では型ありになる。どちらかを決めずに辞退する。
     typesVersionsだけが型の場所を示すパッケージも、@typesで代用しない。 */
  if ((found && untyped_export) || (!found && get(manifest, "typesVersions"))) {
    *stop = true;
    return NULL;
  }
  return found;
}

static const char *locate(Arena *a, const char *dir, const char *spec, bool config, LookupMode mode) {
  bool relative = spec[0] == '.' || spec[0] == '/', stop = false;
  const char *typed_spec = relative || config ? NULL : definitely_typed_spec(a, spec);
  for (;;) {
    const char *path = locate_level(a, dir, spec, config, false, mode, &stop);
    /* 型を持たないパッケージの宣言は@typesにある。TypeScriptと同じく、祖先へ進む前に同じ階層で探す。 */
    if (!path && !stop && typed_spec)
      path = locate_level(a, dir, typed_spec, false, true, mode, &stop);
    if (path || stop || relative || eq(dir, "/"))
      return path;
    dir = parent(a, dir);
  }
}
static bool is_jsx_ident_start(uint8_t c)
  _ensures(return == ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)))
{
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
}
static bool is_jsx_ident_cont(uint8_t c)
  _ensures(return == ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) ||
                      (c >= 48 && c <= 57) || c == 95 || c == 36))
{
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
         (c >= '0' && c <= '9') || c == '_' || c == '$';
}
static uint8_t ascii_tolower(uint8_t c)
  _ensures((c >= 65 && c <= 90) ==> return == c + 32)
  _ensures(!(c >= 65 && c <= 90) ==> return == c)
  _ensures(return < 65 || return > 90)
{
  return (c >= 'A' && c <= 'Z') ? (uint8_t)(c + 32) : c;
}
static bool is_es202x_range(_array const uint8_t *s, size_t n, uint8_t lo, uint8_t hi)
  _requires(s._length == n && lo <= hi)
  _ensures(n != 6 ==> !return)
  _ensures(return ==> (n == 6 && s[5] >= lo && s[5] <= hi))
{
  if (n != 6)
    return false;
  if (ascii_tolower(s[0]) != 'e' || ascii_tolower(s[1]) != 's' ||
      s[2] != '2' || s[3] != '0' || s[4] != '2')
    return false;
  return s[5] >= lo && s[5] <= hi;
}
static bool is_valid_jsx_factory_bytes(_array const uint8_t *s, size_t n)
  _requires(s._length == n)
  _ensures(n == 0u ==> !return)
  _ensures(return ==> (n > 0u && ((s[0] >= 65u && s[0] <= 90u) || (s[0] >= 97u && s[0] <= 122u))))
{
  if (n == 0u || !is_jsx_ident_start(s[0]))
    return false;
  size_t i = 1;
  while (i < n)
    _invariant(1u <= i && i <= n && s._length == n)
    _decreases(n - i)
  {
    if (!is_jsx_ident_cont(s[i]))
      return false;
    i++;
  }
  return true;
}
/* strictが有効にする指定のうち、個別の値を保持しないもの。 */
static bool strict_member(const char *key) {
  const char *names[] = {"noImplicitAny", "strictNullChecks", "strictFunctionTypes", "strictBindCallApply",
                         "strictBuiltinIteratorReturn", "noImplicitThis", "alwaysStrict", NULL};
  for (int i = 0; names[i]; i++)
    if (eq(key, names[i]))
      return true;
  return false;
}
static bool supported_option(Json *j) {
  const char *targets[] = {"es2015", "es6",    "es2016", "es2017", "es2018", "es2019", "es2020",
                           "es2021", "es2022", "es2023", "es2024", "es2025", "esnext", NULL};
  const char *modules[] = {"es2015",   "es6",      "es2020", "es2022",   "esnext",
                           "commonjs", "nodenext", "node16", "preserve", NULL};
  const char *resolution[] = {"node", "node10", "node16", "nodenext", "bundler", NULL};
  const char **choices = eq(j->key, "target")             ? targets
                         : eq(j->key, "module")           ? modules
                         : eq(j->key, "moduleResolution") ? resolution
                                                          : NULL;
  if (choices) {
    if (j->kind != '"')
      return false;
    for (int i = 0; choices[i]; i++)
      if (!strcasecmp(j->value, choices[i]))
        return true;
    return false;
  }
  /* forceだけを受け付ける。ほかの値は、モジュールとスクリプトの区別が既定と変わり得る。 */
  if (eq(j->key, "moduleDetection"))
    return j->kind == '"' && !strcasecmp(j->value, "force");
  if (eq(j->key, "jsx"))
    return j->kind == '"' &&
           (!strcasecmp(j->value, "react") || !strcasecmp(j->value, "preserve") ||
            !strcasecmp(j->value, "react-jsx") || !strcasecmp(j->value, "react-jsxdev"));
  /* 非推奨オプションの警告を止めるだけの指定。 */
  if (eq(j->key, "ignoreDeprecations"))
    return j->kind == '"' && (eq(j->value, "5.0") || eq(j->value, "6.0"));
  if (eq(j->key, "newLine"))
    return j->kind == '"' && (!strcasecmp(j->value, "lf") || !strcasecmp(j->value, "crlf"));
  if (eq(j->key, "sourceRoot") || eq(j->key, "mapRoot") || eq(j->key, "jsxImportSource"))
    return j->kind == '"';
  if (eq(j->key, "jsxFactory") || eq(j->key, "jsxFragmentFactory"))
    return j->kind == '"' && is_valid_jsx_factory_bytes((const uint8_t *)j->value, strlen(j->value));
  if (eq(j->key, "types") || eq(j->key, "lib"))
    return j->kind == '[';
  if (eq(j->key, "outDir") || eq(j->key, "rootDir") || eq(j->key, "baseUrl"))
    return j->kind == '"';
  if (eq(j->key, "paths"))
    return j->kind == '{';
  const char *bools[] = {
      "erasableSyntaxOnly", "allowUnusedLabels", "allowUnreachableCode", "noFallthroughCasesInSwitch",
      "noUncheckedIndexedAccess", "exactOptionalPropertyTypes",
      "verbatimModuleSyntax", "isolatedModules", "noImplicitReturns", "noImplicitOverride", "forceConsistentCasingInFileNames",
      "strict", "strictPropertyInitialization", "useUnknownInCatchVariables", "noUnusedLocals", "noUnusedParameters",
      "declarationMap", "inlineSources", "inlineSourceMap", "emitDeclarationOnly", "preserveConstEnums",
      "skipLibCheck", "removeComments", "sourceMap", "noEmit", "esModuleInterop", "declaration", "composite",
      "allowImportingTsExtensions", "resolveJsonModule",
      /* 出力だけに関わり、型検査の結果を変えない。 */
      "noEmitOnError", "stripInternal", "downlevelIteration", NULL};
  for (int i = 0; bools[i]; i++)
    if (eq(j->key, bools[i]))
      return j->kind == 't' || j->kind == 'f';
  /* trueは、strictやmoduleが既に有効にしている値の書き直しかを、継承を解決した後で確かめる。
     falseは検査を弱めるので受け付けない。 */
  if (strict_member(j->key) || eq(j->key, "allowSyntheticDefaultImports"))
    return j->kind == 't';
  /* 既定値と同じfalseだけを受け付ける。 */
  if (eq(j->key, "noStrictGenericChecks") || eq(j->key, "noPropertyAccessFromIndexSignature") || eq(j->key, "checkJs"))
    return j->kind == 'f';
  return false;
}
static bool segmenter_lib(const char *name) {
  return !strcasecmp(name, "esnext") || !strcasecmp(name, "es2022.intl") ||
         is_es202x_range((const uint8_t *)name, strlen(name), '2', '5');
}

static bool async_iteration_lib(const char *name) {
  return !strcasecmp(name, "esnext") || !strcasecmp(name, "es2018") || !strcasecmp(name, "es2019") ||
         is_es202x_range((const uint8_t *)name, strlen(name), '0', '5');
}

static size_t count_dotdot_prefix(_array const uint8_t *s, size_t n)
  _requires(s._length == n)
  _ensures(return <= n / 3u)
{
  size_t count = 0;
  size_t i = 0;
  while (n - i >= 3u && s[i] == '.' && s[i + 1] == '.' && s[i + 2] == '/')
    _invariant(i <= n && count <= n / 3u && i == count * 3u && s._length == n)
    _decreases(n - i)
  {
    i += 3;
    count++;
  }
  return count;
}

static size_t trim_trailing_slashes(_array const uint8_t *s, size_t n)
  _requires(s._length == n)
  _ensures(return <= n)
  _ensures(n > 0u ==> return >= 1u)
  _ensures(return > 1u ==> s[return - 1] != 47u)
{
  size_t i = n;
  while (i > 1u && s[i - 1] == '/')
    _invariant(i <= n && (n > 0u ==> i >= 1u) && s._length == n)
    _decreases(i)
  {
    i--;
  }
  return i;
}

static bool config(Project *p, Config *c, const char *path, int depth) {
  Arena *a = &p->arena;
  if (depth > 24)
    return false;
  Json *obj = read_json(a, path);
  if (!obj)
    return false;
  const char *dir = parent(a, path);
  Json *extends = get(obj, "extends");
  for (Json *j = extends && extends->kind == '[' ? extends->child : extends; j;
       j = extends->kind == '[' ? j->next : NULL) {
    const char *base = j->kind == '"' ? locate(a, dir, j->value, true, LOOKUP_AUX) : NULL;
    if (!base || !config(p, c, base, depth + 1))
      return false;
  }
  const char *names[] = {"files", "include", "exclude"};
  Json **lists[] = {&c->files, &c->include, &c->exclude};
  for (int i = 0; i < 3; i++) {
    Json *list = get(obj, names[i]);
    if (!list)
      continue;
    if (list->kind != '[')
      return false;
    *lists[i] = list;
    for (Json *j = list->child; j; j = j->next) {
      if (j->kind != '"')
        return false;
      if (strstr(j->value, "${configDir}"))
        p->unsupported_config = true;
      const char *base = dir;
      size_t ups = count_dotdot_prefix((const uint8_t *)j->value, strlen(j->value));
      for (size_t u = 0; u < ups; u++) {
        base = parent(a, base);
        j->value += 3;
      }
      j->value = join(a, base, j->value);
      size_t n = trim_trailing_slashes((const uint8_t *)j->value, strlen(j->value));
      j->value[n] = 0;
    }
  }
  Json *opts = get(obj, "compilerOptions");
  if (opts && opts->kind != '{')
    return false;
  /* Inherited templates need the final config directory, not the declaring directory. */
  for (Json *opt = opts ? opts->child : NULL; opt; opt = opt->next) {
    if (opt->kind == '"' && eq(opt->key, "outDir")) {
      c->out_has_config_dir = strstr(opt->value, "${configDir}") != NULL;
    } else if (opt->kind == '"' && strstr(opt->value, "${configDir}")) {
      p->unsupported_config = true;
    }
    if (eq(opt->key, "paths"))
      for (Json *map = opt->child; map; map = map->next) {
        if (map->key && strstr(map->key, "${configDir}"))
          p->unsupported_config = true;
        for (Json *item = map->child; item; item = item->next)
          if (item->kind == '"' && strstr(item->value, "${configDir}"))
            p->unsupported_config = true;
      }
  }
  Json *skip = get(opts, "skipLibCheck");
  if (skip)
    p->skip_lib_check = skip->kind == 't';
  Json *jsx = get(opts, "jsx");
  if (jsx && jsx->kind == '"') {
    c->has_jsx = true;
    c->classic_jsx = !strcasecmp(jsx->value, "react") || !strcasecmp(jsx->value, "preserve");
    p->jsx_preserve = !strcasecmp(jsx->value, "preserve");
    c->jsx_runtime = !strcasecmp(jsx->value, "react-jsx") ? "jsx-runtime" :
                     !strcasecmp(jsx->value, "react-jsxdev") ? "jsx-dev-runtime" : NULL;
  }
  if (value(opts, "jsxImportSource"))
    p->jsx_import_source = value(opts, "jsxImportSource");
  if (value(opts, "jsxFactory"))
    p->jsx_factory = value(opts, "jsxFactory");
  if (value(opts, "jsxFragmentFactory"))
    p->jsx_fragment = value(opts, "jsxFragmentFactory");
  c->factory |= get(opts, "jsxFactory") != NULL;
  c->fragment |= get(opts, "jsxFragmentFactory") != NULL;
  Json *catch_type = get(opts, "useUnknownInCatchVariables");
  if (catch_type)
    p->catch_any = catch_type->kind == 'f';
  /* strictNullChecksの明示指定はstrictより優先する。 */
  if (get(opts, "strictNullChecks")) {
    p->null_checks_set = true;
    p->loose_null = get(opts, "strictNullChecks")->kind != 't';
  } else if (get(opts, "strict") && !p->null_checks_set)
    p->loose_null = get(opts, "strict")->kind != 't';
  if (get(opts, "strict"))
    p->strict = get(opts, "strict")->kind == 't';
  if (value(opts, "target"))
    c->target = value(opts, "target");
  if (value(opts, "moduleDetection"))
    p->force_modules = !strcasecmp(value(opts, "moduleDetection"), "force");
  if (get(opts, "noUncheckedIndexedAccess"))
    p->no_unchecked_indexed_access = get(opts, "noUncheckedIndexedAccess")->kind == 't';
  if (get(opts, "exactOptionalPropertyTypes"))
    p->exact_optional_property_types = get(opts, "exactOptionalPropertyTypes")->kind == 't';
  if (!p->lint) {
    if (value(opts, "rootDir")) {
      char canonical[PATH_MAX];
      if (!realpath(join(a, dir, value(opts, "rootDir")), canonical) || !directory(canonical)) {
        p->unsupported_config = true;
        if (!p->unsupported_reason)
          p->unsupported_reason = "unsupported compilerOptions.rootDir";
      } else
        p->root_dir = format(a, "%s%s", canonical, eq(canonical, "/") ? "" : "/");
    }
    if (value(opts, "moduleResolution"))
      c->resolution = value(opts, "moduleResolution");
    if (get(opts, "allowUnusedLabels"))
      p->reject_labels = get(opts, "allowUnusedLabels")->kind == 'f';
    if (get(opts, "allowUnreachableCode"))
      p->reject_unreachable = get(opts, "allowUnreachableCode")->kind == 'f';
    if (get(opts, "strict"))
      p->strict = get(opts, "strict")->kind == 't';
    if (get(opts, "strictPropertyInitialization")) {
      p->property_init_set = true;
      p->property_init = get(opts, "strictPropertyInitialization")->kind == 't';
    }
    if (get(opts, "erasableSyntaxOnly"))
      p->erasable = get(opts, "erasableSyntaxOnly")->kind == 't';
    if (value(opts, "module"))
      c->module = value(opts, "module");
    if (value(opts, "target"))
      c->target = value(opts, "target");
    const char *keys[] = {"verbatimModuleSyntax", "isolatedModules", "noImplicitReturns", "noImplicitOverride",
                          "forceConsistentCasingInFileNames", "noFallthroughCasesInSwitch",
                          "noUncheckedIndexedAccess", "exactOptionalPropertyTypes", "declaration", "composite",
                          "declarationMap", "emitDeclarationOnly", "inlineSources", "sourceMap", "inlineSourceMap",
                          "allowImportingTsExtensions", "noEmit"};
    bool *flags[] = {&p->verbatim, &p->isolated, &p->implicit_returns, &p->implicit_override, &p->consistent_case,
                     &p->no_fallthrough, &p->no_unchecked_indexed_access, &p->exact_optional_property_types,
                     &c->declaration, &c->composite, &c->declaration_map, &c->declaration_only,
                     &c->inline_sources, &c->source_map, &c->inline_map,
                     &c->ts_extensions, &c->no_emit};
    Json *source_root = get(opts, "sourceRoot"), *map_root = get(opts, "mapRoot");
    if (source_root)
      c->source_root = source_root->kind == '"' && *source_root->value;
    if (map_root)
      c->map_root = map_root->kind == '"' && *map_root->value;
    if (get(opts, "declaration"))
      c->declaration_disabled = get(opts, "declaration")->kind == 'f';
    if (get(opts, "preserveConstEnums"))
      c->preserve_const_enums = get(opts, "preserveConstEnums");
    for (size_t i = 0; i < sizeof(keys) / sizeof(*keys); i++) {
      Json *option = get(opts, keys[i]);
      if (option)
        *flags[i] = option->kind == 't';
    }
  }
  if (get(opts, "types"))
    c->types = get(opts, "types");
  Json *locals = get(opts, "noUnusedLocals"), *params = get(opts, "noUnusedParameters");
  if (locals)
    p->unused_locals = locals->kind == 't';
  if (params)
    p->unused_parameters = params->kind == 't';
  Json *lib = get(opts, "lib");
  if (lib && lib->kind == '[') {
    p->no_dom = true;
    p->disposable = false;
    p->iterator_helpers = false;
    p->async_iteration = false;
    p->segmenter = false;
    c->explicit_lib = true;
    size_t count = 0;
    for (Json *j = lib->child; j; j = j->next)
      count++;
    p->libs = alloc_zero(&p->arena, (count + 1) * sizeof *p->libs);
    p->lib_count = 0;
    for (Json *j = lib->child; j; j = j->next)
      if (j->kind == '"')
        p->libs[p->lib_count++] = j->value;
    p->error_cause = false;
    p->object_has_own = false;
    for (Json *j = lib->child; j; j = j->next) {
      if (j->kind == '"' && segmenter_lib(j->value))
        p->segmenter = true;
      if (j->kind == '"' && (async_iteration_lib(j->value) || !strcasecmp(j->value, "es2018.asynciterable")))
        p->async_iteration = true;
      if (j->kind == '"' && (!strcasecmp(j->value, "esnext") || !strcasecmp(j->value, "es2025") ||
          !strcasecmp(j->value, "es2025.iterator") || !strcasecmp(j->value, "esnext.iterator")))
        p->iterator_helpers = true;
      if (j->kind == '"' && (!strcasecmp(j->value, "esnext") || !strcasecmp(j->value, "es2022.object") ||
          is_es202x_range((const uint8_t *)j->value, strlen(j->value), '2', '5')))
        p->object_has_own = true;
      if (j->kind == '"' && (!strcasecmp(j->value, "esnext") || !strcasecmp(j->value, "es2022.error") ||
          is_es202x_range((const uint8_t *)j->value, strlen(j->value), '2', '5')))
        p->error_cause = true;
      if (j->kind == '"' && !strcasecmp(j->value, "dom"))
        p->no_dom = false;
      if (j->kind == '"' && (!strcasecmp(j->value, "esnext.disposable") ||
            (!p->lint && !strcasecmp(j->value, "esnext"))))
        p->disposable = true;
    }
  }
  if (value(opts, "outDir")) {
    char *out = join(a, dir, value(opts, "outDir"));
    out[trim_trailing_slashes((const uint8_t *)out, strlen(out))] = 0;
    c->out = out;
  }
  if (get(opts, "paths")) {
    c->paths = get(opts, "paths");
    c->base = dir;
  }
  if (value(opts, "baseUrl"))
    c->base_url = join(a, dir, value(opts, "baseUrl"));
  if (get(opts, "allowSyntheticDefaultImports"))
    c->synthetic_default = get(opts, "allowSyntheticDefaultImports")->kind == 't';
  if (get(opts, "esModuleInterop"))
    c->es_interop = get(opts, "esModuleInterop")->kind == 't';
  for (Json *j = opts ? opts->child : NULL; j; j = j->next) {
    if (strict_member(j->key) && j->kind == 't')
      c->strict_member = j->key;
    bool bad_opt = (!p->lint && (!supported_option(j) || (eq(j->key, "strict") && j->kind != 't'))) ||
                   (eq(j->key, "allowJs") && j->kind == 't');
    if (bad_opt) {
      p->unsupported_config = true;
      const char *val = j->kind == '"' ? format(a, "\"%s\"", j->value)
                      : j->kind == 't' ? "true"
                      : j->kind == 'f' ? "false"
                      : j->kind == '[' ? "[...]"
                      : j->kind == '{' ? "{...}" : "invalid";
      const char *entry = format(a, "%s=%s", j->key, val);
      c->unsupported_opts = c->unsupported_opts ? format(a, "%s, %s", c->unsupported_opts, entry) : entry;
      c->unsupported_opt_count++;
    }
  }
  if (get(obj, "references")) {
    p->unsupported_config = true;
    c->has_references = true;
  }
  return true;
}
/* TypeScriptのinclude・excludeと同じく、`/`で区切った要素ごとに照合する。特別な文字は`*`、`?`と、要素の全体が`**`のものだけ。
   prefixなら、途中のディレクトリに一致したときも、その下をすべて含める。 */
static bool match(const char *pat, const char *path, bool prefix) {
  const char *last = strrchr(pat, '/');
  if (last && !last[1])
    while (last > pat && last[-1] != '/')
      last--;
  else
    last = last ? last + 1 : pat;
  /* 最後の要素に`.`も`*`も`?`もないincludeは、ディレクトリ全体を指す。`.`を含むディレクトリの名前も、そのまま受け付ける。 */
  prefix |= !strpbrk(last, ".*?") || !strpbrk(pat, "*?");
  const char *again = NULL, *resume = NULL;
  for (;;) {
    if (pat[0] == '*' && pat[1] == '*' && (!pat[2] || pat[2] == '/')) {
      pat += pat[2] ? 3 : 2;
      again = pat;
      resume = path;
      if (!*pat)
        return true;
      continue;
    }
    if (pat[0] == '.' && (!pat[1] || pat[1] == '/')) {
      pat += pat[1] ? 2 : 1;
      continue;
    }
    if (!*pat && (!*path || prefix))
      return true;
    /* 1つの要素を照合する。`*`は直前の1か所だけ戻ればよい。 */
    const char *star = NULL, *from = NULL;
    bool same = *pat && *path;
    while (same && *path && *path != '/') {
      if (*pat == '*') {
        star = ++pat;
        from = path;
      } else if (*pat && *pat != '/' && (*pat == '?' || *pat == *path)) {
        bool any = *pat++ == '?';
        path++;
        while (any && ((unsigned char)*path & 0xc0) == 0x80)
          path++;
      } else if (star) {
        pat = star;
        path = ++from;
      } else
        same = false;
    }
    while (same && *pat == '*')
      pat++;
    if (same && (!*pat || *pat == '/')) {
      pat += *pat == '/';
      if (*path == '/') {
        path++;
        if (*pat || prefix)
          continue;
      } else if (!*pat || (!pat[0] && prefix))
        return true;
      else if (pat[0] == '*' && pat[1] == '*' && !pat[2])
        return true;
    }
    /* 直前の`**`に、もう1つディレクトリを含めてやり直す。 */
    if (!again || !(resume = strchr(resume, '/')))
      return false;
    path = ++resume;
    pat = again;
  }
}
static bool matches(Json *list, const char *path, bool prefix) {
  for (Json *j = list ? list->child : NULL; j; j = j->next)
    if (match(j->value, path, prefix))
      return true;
  return false;
}
static uint32_t path_hash_bucket(_array const uint8_t *s, size_t n)
  _requires(s._length == n)
  _ensures(return < 512u)
{
  uint32_t hash = 2166136261u;
  size_t i = 0;
  while (i < n)
    _invariant(i <= n && s._length == n)
    _decreases(n - i)
  {
    hash = (hash ^ (uint32_t)s[i]) * 16777619u;
    i++;
  }
  return hash % 512u;
}
static Module **path_slot(Project *p, const char *real) {
  return &p->by_path[path_hash_bucket((const uint8_t *)real, strlen(real))];
}

static bool is_augmentation_quoted_relative(_array const uint8_t *s, size_t n)
  _requires(s._length == n)
  _ensures(n < 3u ==> !return)
  _ensures(return ==> (n >= 3u && s[1] == 46u))
{
  if (n < 3u || s[1] != '.')
    return false;
  size_t i = 0;
  while (i < n)
    _invariant(i <= n && s._length == n)
    _decreases(n - i)
  {
    if (s[i] == '\\')
      return false;
    i++;
  }
  return true;
}

/* Resolve a relative augmentation against the frozen project graph. */
Module *augmentation_target(const Project *p, Arena *scratch, const Module *from, const char *quoted) {
  size_t n = strlen(quoted);
  if (!is_augmentation_quoted_relative((const uint8_t *)quoted, n))
    return NULL;
  const char *spec = format(scratch, "%.*s", (int)n - 2, quoted + 1);
  const char *path = locate(scratch, parent(scratch, from->path), spec, false, LOOKUP_AUX);
  char canonical[PATH_MAX];
  if (path && realpath(path, canonical))
    for (size_t i = 0; i < p->count; i++)
      if (eq(p->files[i]->path, canonical))
        return p->files[i];
  return NULL;
}

static size_t next_file_capacity(size_t cap)
  _requires(cap <= 1073741824)
  _ensures(return >= 32 && return > cap)
  _ensures(cap < 16 ==> return == 32)
  _ensures(cap >= 16 ==> return == cap * 2)
{
  return cap < 16 ? 32 : cap * 2;
}

static Module *add_canonical(Project *p, const char *real, bool root) {
  Module **slot = path_slot(p, real);
  for (Module *file = *slot; file; file = file->hash_next)
    if (eq(file->path, real)) {
      file->root |= root;
      return file;
    }
  if (p->count == p->capacity) {
    p->capacity = next_file_capacity(p->capacity);
    Module **files = alloc_zero(&p->arena, p->capacity * sizeof(Module *));
    if (p->count)
      memcpy(files, p->files, p->count * sizeof(Module *));
    p->files = files;
  }
  Module *m = NEW(&p->arena, Module);
  if (!root && !(m->source = read_all(&m->arena, real, &m->size))) {
    release(&m->arena);
    return NULL;
  }
  m->path = format(&p->arena, "%s", real);
  m->hash_next = *slot;
  *slot = m;
  m->root = root;
  m->tsx = ends(real, ".tsx");
  m->declaration = ends(real, ".d.ts") || ends(real, ".d.cts") || ends(real, ".d.mts");
  p->files[p->count++] = m;
  return m;
}
static Module *add(Project *p, const char *path, bool root, Edge *edge) {
  char real[PATH_MAX];
  if (!realpath(path, real))
    return NULL;
  Module *file = add_canonical(p, real, root);
  if (p->consistent_case && file) {
    /* Compare the spelling of each requested suffix component. */
    const char *a = path + strlen(path), *b = real + strlen(real);
    while (a > path && b > real) {
      const char *x = a, *y = b;
      while (x > path && x[-1] != '/') x--;
      while (y > real && y[-1] != '/') y--;
      if (a - x == 2 && !strncmp(x, "..", 2))
        break;
      if (a - x == b - y && !strncasecmp(x, y, a - x) && strncmp(x, y, a - x)) {
        if (edge && file->root && !strcasecmp(path, real))
          edge->case_path = path;
        else
          p->unsupported_config = true;
      }
      if (x == path || y == real)
        break;
      a = x - 1;
      b = y - 1;
    }
  }
  return file;
}
/* resolved: dir is already its own realpath, as for a real child of one. */
static bool walk(Project *p, Config *c, const char *dir, int depth, bool resolved) {
  if (depth > 80)
    return false;
  char real[PATH_MAX];
  const char *canonical = resolved ? dir : realpath(dir, real);
  if (!canonical)
    return false;
  DIR *d = opendir(dir);
  if (!d)
    return false;
  struct dirent *e;
  bool ok = true;
  while (ok && (e = readdir(d))) {
    if (e->d_name[0] == '.' || eq(e->d_name, "node_modules") || eq(e->d_name, "bower_components") ||
        eq(e->d_name, "jspm_packages"))
      continue;
    char *path = join(&p->arena, dir, e->d_name);
    if (matches(c->exclude, path, true) || (!c->exclude && c->out && eq(path, c->out)))
      continue;
    bool subdir = false, link = false;
#if defined(DT_REG) && defined(DT_DIR)
    if (e->d_type == DT_DIR)
      subdir = true;
    else if (e->d_type != DT_REG)
#endif
    {
      struct stat st;
      if (lstat(path, &st)) {
        ok = false;
        break;
      }
      subdir = S_ISDIR(st.st_mode);
      link = S_ISLNK(st.st_mode);
    }
    if (link)
      p->unsupported_config = true;
    else if (subdir)
      ok = walk(p, c, path, depth + 1, eq(dir, canonical));
    else if ((ends(path, ".ts") || ends(path, ".tsx") || ends(path, ".mts") || ends(path, ".cts")) &&
             (!c->include || matches(c->include, path, false)))
      ok = add_canonical(p, eq(dir, canonical) ? path : join(&p->arena, canonical, e->d_name), true) != NULL;
  }
  closedir(d);
  return ok;
}
static int compare(const void *a, const void *b) {
  return strcmp((*(Module *const *)a)->path, (*(Module *const *)b)->path);
}
/* TypeScript enumerates files before descending into child directories. */
static int root_order(const void *a, const void *b) {
  const char *x = (*(Module *const *)a)->path, *y = (*(Module *const *)b)->path;
  while (*x && *x == *y) {
    x++;
    y++;
  }
  bool dx = strchr(x, '/') != NULL, dy = strchr(y, '/') != NULL;
  return dx == dy ? strcmp(x, y) : dx ? 1 : -1;
}
static bool is_relative_or_abs_spec(uint8_t first)
  _ensures(return == (first == 46 || first == 47))
{
  return first == '.' || first == '/';
}

/* The importer directory is canonical. Reuse a loaded module only for
   the first candidate. Later extensions still require filesystem probes. */
static Module *first_candidate(Project *p, const char *dir, const char *spec) {
  Arena *a = &p->arena;
  if (!is_relative_or_abs_spec((uint8_t)*spec))
    return NULL;
  size_t ups = count_dotdot_prefix((const uint8_t *)spec, strlen(spec));
  for (size_t u = 0; u < ups; u++) {
    dir = parent(a, dir);
    spec += 3;
  }
  char *path = join(a, dir, spec);
  size_t n = strlen(path), cut = js_extension_len((const uint8_t *)path, n);
  if (ends(path, ".d.ts") || ends(path, ".d.mts") || ends(path, ".d.cts")) {
    const char *ext = strrchr(path, '.');
    path = format(a, "%.*s%s", (int)(ext - path - 2), path, ext);
  } else if (cut) {
    const char *ext = ends(path, ".mjs") ? ".mts" : ends(path, ".cjs") ? ".cts" : ends(path, ".jsx") ? ".tsx" : ".ts";
    path = format(a, "%.*s%s", (int)(n - cut), path, ext);
  } else if (!ends(path, ".ts") && !ends(path, ".tsx") && !ends(path, ".mts") && !ends(path, ".cts"))
    path = format(a, "%s.ts", path);
  for (Module *m = *path_slot(p, path); m; m = m->hash_next)
    if (eq(m->path, path))
      return m;
  return NULL;
}
#ifndef PULSEC_LINT_ONLY
static bool declaration_atom(const V2Ast *ast, const char *src, uint32_t id, const char *value) {
  V2Atom atom = ast->atoms[id];
  return atom.length == strlen(value) && !memcmp(src + atom.start, value, atom.length);
}

/* Validate the ambient class and its re-export once, outside the project roots.
   Only the two supported overloads are modeled by the v2 expression checker.
   Either spelling may hold the class, as long as the other one re-exports it. */
static bool async_storage_declaration(const char *src, const V2Ast *ast) {
  bool storage[2] = {false, false}, reexport[2] = {false, false};
  for (uint32_t i = 0; i < ast->nodes_len; i++) {
    V2AstNode module = ast->nodes[i];
    if (module.parent != ast->root || module.kind != KModuleDeclaration || module.child_count != 3)
      continue;
    const uint32_t *parts = ast->children + module.first_child;
    V2AstNode block = ast->nodes[parts[2]];
    if (ast->nodes[parts[0]].kind != KDeclareKeyword || block.kind != KModuleBlock)
      continue;
    bool prefixed = declaration_atom(ast, src, parts[1], "\"node:async_hooks\"");
    if (!prefixed && !declaration_atom(ast, src, parts[1], "\"async_hooks\""))
      continue;
    for (uint32_t j = 0; j < block.child_count; j++) {
      V2AstNode decl = ast->nodes[ast->children[block.first_child + j]];
      if (!decl.child_count)
        continue;
      const uint32_t *items = ast->children + decl.first_child;
      if (decl.kind == KExportDeclaration) {
        if (decl.child_count == 1 &&
            declaration_atom(ast, src, items[0], prefixed ? "\"async_hooks\"" : "\"node:async_hooks\""))
          reexport[prefixed] = true;
        continue;
      }
      if (decl.kind != KClassDeclaration || decl.child_count < 4 || !declaration_atom(ast, src, items[0], "AsyncLocalStorage") ||
          ast->nodes[items[1]].kind != KTypeParameter || !declaration_atom(ast, src, items[1], "T"))
        continue;
      bool get = false, run = false;
      for (uint32_t k = 2; k < decl.child_count; k++) {
        V2AstNode method = ast->nodes[items[k]];
        if (method.kind != KMethodDeclaration || !method.child_count)
          continue;
        const uint32_t *args = ast->children + method.first_child;
        if (method.child_count == 2 && declaration_atom(ast, src, args[0], "getStore") &&
            declaration_atom(ast, src, args[1], "T | undefined"))
          get = true;
        if (method.child_count == 5 && declaration_atom(ast, src, args[0], "run") &&
            declaration_atom(ast, src, args[1], "R") && declaration_atom(ast, src, args[2], "store: T") &&
            declaration_atom(ast, src, args[3], "callback: () => R") && declaration_atom(ast, src, args[4], "R"))
          run = true;
      }
      storage[prefixed] |= get && run;
    }
  }
  return (storage[0] && reexport[1]) || (storage[1] && reexport[0]);
}

static bool node_declarations(Project *p, const char *dir) {
  Arena *a = &p->arena;
  const char *entry = locate(a, dir, "@types/node", false, LOOKUP_AUX);
  size_t index_size = 0;
  char *index = entry ? read_all(a, entry, &index_size) : NULL;
  if (!index || !strstr(index, "/// <reference path=\"async_hooks.d.ts\""))
    return false;
  /* pnpmの@types/nodeはsymlinkで、undici-typesは実体の隣にだけ置かれる。TypeScriptと同じく実体の位置から探す。 */
  char real_buf[PATH_MAX];
  const char *real_entry = realpath(entry, real_buf) ? format(a, "%s", real_buf) : entry;
  dir = parent(a, real_entry);
  const char *undici = NULL;
  char *undici_src = NULL;
  size_t undici_size = 0;
  if (strstr(index, "/// <reference path=\"web-globals/fetch.d.ts\"")) {
    undici = locate(a, dir, "undici-types", false, LOOKUP_AUX);
    if (!undici)
      return false;
    undici_src = read_all(a, undici, &undici_size);
  }
  char *async_path = join(a, dir, "async_hooks.d.ts");
  size_t async_size = 0;
  char *async_src = read_all(a, async_path, &async_size);
  V2Ast ast = {0};
  bool ok = async_src && v2_parse(&ast, async_src, async_size, false, true) && !ast.diag_len &&
            async_storage_declaration(async_src, &ast);
  v2_free_ast(&ast);
  if (ok) {
    /* 対応する宣言と再エクスポートを構文木で確認し、存在する機能だけを有効にする。 */
    const char *files[] = {"path.d.ts", "util.d.ts", "globals.d.ts"};
    /* 本体を持つモジュール名は"path"と"node:path"のどちらでもよい。もう一方が再エクスポートになる。 */
    const char *modules[][2] = {{"\"path\"", "\"node:path\""}, {"\"util\"", "\"node:util\""}, {"NodeJS", "NodeJS"}};
    const char *reexports[][2] = {{"import path = require(\"node:path\");", "import path = require(\"path\");"},
        {"export * from \"node:util\";", "export * from \"util\";"}};
    const char *signatures[] = {"resolve(...paths: string[]): string;",
        "export function parseArgs<T extends ParseArgsConfig>(config?: T): ParsedResults<T>;",
        "setEncoding(encoding: BufferEncoding): this;"};
    for (unsigned k = 0; k < 3; k++) {
      if (!strstr(index, format(a, "/// <reference path=\"%s\"", files[k])))
        continue;
      size_t size = 0;
      char *src = read_all(a, join(a, dir, files[k]), &size);
      V2Ast declarations = {0};
      bool valid = src && v2_parse(&declarations, src, size, false, true) && !declarations.diag_len;
      /* 添字は接頭辞node:の有無で、signatureを持つ側と再エクスポートする側を別々に記録する。 */
      bool found[2] = {false, false}, alias[2] = {k == 2, k == 2};
      for (uint32_t j = 0; valid && j < declarations.nodes_len; j++) {
        V2AstNode item = declarations.nodes[j];
        if (item.kind != KMethodSignature && item.kind != KFunctionDeclaration && item.kind != KModuleDeclaration)
          continue;
        if (item.parent == declarations.root && item.kind == KModuleDeclaration && item.child_count == 3 && k < 2) {
          const uint32_t *parts = declarations.children + item.first_child;
          V2AstNode block = declarations.nodes[parts[2]];
          bool prefixed = declaration_atom(&declarations, src, parts[1], modules[k][1]);
          if ((prefixed || declaration_atom(&declarations, src, parts[1], modules[k][0])) &&
              block.kind == KModuleBlock && block.child_count == (k ? 1 : 2)) {
            const uint32_t *body = declarations.children + block.first_child;
            alias[prefixed] = declaration_atom(&declarations, src, body[0], reexports[k][prefixed]) &&
                              (k || declaration_atom(&declarations, src, body[1], "export = path;"));
          }
        }
        if (!declaration_atom(&declarations, src, j, signatures[k]))
          continue;
        uint32_t owner = item.parent;
        if (k != 1) {
          V2AstNode iface = declarations.nodes[owner];
          if (iface.kind != KInterfaceDeclaration || !iface.child_count ||
              !declaration_atom(&declarations, src, declarations.children[iface.first_child], k ? "ReadableStream" : "PlatformPath"))
            continue;
        }
        while (owner != declarations.root && declarations.nodes[owner].parent != declarations.root)
          owner = declarations.nodes[owner].parent;
        V2AstNode module = declarations.nodes[owner];
        if (module.kind == KModuleDeclaration && module.child_count == 3)
          for (unsigned q = 0; q < 2; q++)
            found[q] |= declaration_atom(&declarations, src, declarations.children[module.first_child + 1], modules[k][q]);
      }
      v2_free_ast(&declarations);
      bool complete = (found[0] && alias[1]) || (found[1] && alias[0]);
      if (k == 0)
        p->node_path = complete;
      else if (k == 1)
        p->node_util = complete;
      else
        p->node_stream = complete;
    }
    p->node_index_path = real_entry;
    p->node_index_source = index;
    p->node_index_size = index_size;
    p->node_async_path = realpath(async_path, real_buf) ? format(a, "%s", real_buf) : async_path;
    p->node_async_source = async_src;
    p->node_async_size = async_size;
    if (undici) {
      p->node_undici_path = realpath(undici, real_buf) ? format(a, "%s", real_buf) : undici;
      p->node_undici_source = undici_src;
      p->node_undici_size = undici_size;
    }
  }
  return ok;
}
#endif

static void resolve_edge(Project *p, Config *config, Module *m, Edge *edge) {
  Arena *a = &p->arena;
  const char *dir = parent(a, m->path);
#ifndef PULSEC_LINT_ONLY
  if (p->node_types && (eq(edge->spec, "node:async_hooks") || (p->node_path && eq(edge->spec, "node:path")) ||
                        (p->node_util && eq(edge->spec, "node:util"))))
    return;
#endif
  /* Triple-slash paths address exact files relative to the declaring
     module. Package lookup and tsconfig path aliases do not apply. */
  if (edge->reference)
    edge->target = add(p, join(a, dir, edge->spec), false, edge);
  bool use_paths = !edge->reference && !is_relative_or_abs_spec((uint8_t)edge->spec[0]);
  Json *mapping = use_paths ? get(config->paths, edge->spec) : NULL;
  const char *capture = NULL;
  if (use_paths && !mapping && config->paths && config->paths->kind == '{') {
    size_t length = strlen(edge->spec), best = 0;
    for (Json *pattern = config->paths->child; pattern; pattern = pattern->next) {
      const char *star = strchr(pattern->key, '*');
      if (!star || strchr(star + 1, '*'))
        continue;
      size_t prefix = star - pattern->key, suffix = strlen(star + 1);
      if ((mapping && prefix <= best) || length < prefix + suffix ||
          strncmp(pattern->key, edge->spec, prefix) || !ends(edge->spec, star + 1))
        continue;
      mapping = pattern;
      best = prefix;
      capture = format(a, "%.*s", (int)(length - prefix - suffix), edge->spec + prefix);
    }
  }
  const char *target = NULL;
  for (Json *j = mapping ? mapping->child : NULL; j && !target && !edge->target; j = j->next) {
    if (j->kind != '"')
      continue;
    const char *star = capture ? strchr(j->value, '*') : NULL;
    const char *mapped = star ? format(a, "%.*s%s%s", (int)(star - j->value), j->value, capture, star + 1) : j->value;
    const char *paths_base = config->base_url ? config->base_url : config->base;
    const char *spec = join(a, paths_base, mapped);
    if ((ends(j->value, ".d.ts") || ends(j->value, ".d.mts") || ends(j->value, ".d.cts")) && regular(spec)) {
      target = spec;
      break;
    }
    edge->target = first_candidate(p, paths_base, spec);
    if (!edge->target)
      target = locate(a, paths_base, spec, false, LOOKUP_AUX);
  }
  if (!target && !edge->target && use_paths && config->base_url) {
    const char *spec = join(a, config->base_url, edge->spec);
    edge->target = first_candidate(p, config->base_url, spec);
    if (!edge->target)
      target = locate(a, config->base_url, spec, false, LOOKUP_AUX);
  }
  if (!target && !edge->target && !edge->reference) {
    edge->target = first_candidate(p, dir, edge->spec);
    if (!edge->target) {
      /* Forwarding edges may be resolved after another importer has been processed. */
      if (config->bundler && use_paths && config->bundler_importer != m) {
        config->bundler_importer = m;
        config->bundler_require = ends(m->path, ".cts") || ends(m->path, ".cjs");
        if (!config->bundler_require && !ends(m->path, ".mts") && !ends(m->path, ".mjs")) {
          config->bundler_require = config->module && !strcasecmp(config->module, "commonjs");
          if (ends(m->path, ".d.ts") || ends(m->path, ".js") || ends(m->path, ".jsx")) {
            for (const char *scope = dir; !eq(scope, "/") && !ends(scope, "/node_modules"); scope = parent(a, scope)) {
              const char *pkg = join(a, scope, "package.json");
              if (!regular(pkg))
                continue;
              const char *kind = value(read_json(a, pkg), "type");
              if (kind && (eq(kind, "module") || eq(kind, "commonjs")))
                config->bundler_require = eq(kind, "commonjs");
              break;
            }
          }
        }
      }
      LookupMode mode = config->node_format ? (m->disallow_import_meta ? LOOKUP_NODE_REQUIRE : LOOKUP_NODE_IMPORT)
                        : config->bundler && use_paths && config->bundler_require ? LOOKUP_BUNDLER_REQUIRE
                        : config->bundler ? LOOKUP_BUNDLER
                        : LOOKUP_NODE10;
      target = locate(a, dir, edge->spec, false, mode);
    }
  }
  if (target)
    edge->target = add(p, target, false, edge);
  if (edge->target && p->consistent_case) {
    edge->target->incoming++;
    if (edge->case_path && (config->include || config->files || config->paths ||
        (config->module && !strcasecmp(config->module, "nodenext")))) {
      m->unsupported = true;
      if (!m->unsupported_reason)
        m->unsupported_reason = "case-mismatched import";
    }
  }
  if (!edge->target) {
    if (edge->start == UINT32_MAX)
      return;
    if (p->check_v2 && !edge->reference)
      return;
    m->unresolved = true;
    if (!m->unresolved_spec) {
      m->unresolved_spec = edge->spec;
      m->unresolved_offset = edge->start;
    }
  }
  else if (p->typed && !edge->target->imported) {
    /* Queue each target once, including cycles and repeated imports. */
    edge->target->imported = true;
    if (p->pending_tail)
      p->pending_tail->pending_next = edge->target;
    else
      p->pending = edge->target;
    p->pending_tail = edge->target;
  }
}

static bool is_discover_import_record(unsigned kind)
  _ensures(return == (kind == TMT_AN_REC_IMPORT || kind == TMT_AN_REC_REEXPORT || kind == TMT_AN_REC_DYNAMIC_IMPORT))
{
  return kind == TMT_AN_REC_IMPORT || kind == TMT_AN_REC_REEXPORT || kind == TMT_AN_REC_DYNAMIC_IMPORT;
}

static bool discover_span_valid(uint32_t start, uint32_t end, size_t size)
  _ensures(return == (start < end && (size_t)end <= size))
{
  return start < end && (size_t)end <= size;
}

/* Keep analyzer flags until resolution without changing the shared Edge ABI. */
typedef struct {
  Edge edge;
  uint32_t flags;
} DiscoveredEdge;

/* Each discovery job owns its module and arena. The caller alone resolves
   edges and extends the file list after the workers have joined. */
static void discover(const Project *p, Module *m) {
  Arena *a = &m->arena;
  if (!m->source && !(m->source = read_all(a, m->path, &m->size)))
    return;
  Edge **tail = &m->edges;
  if (p->check_v2) {
    const char prefix[] = "/// <reference path=";
    const char *line = m->source;
    if (m->size >= 3 && !memcmp(line, "\xef\xbb\xbf", 3))
      line += 3;
    /* Only leading directives create edges. Reject malformed or unsupported
       forms during module preparation, before checking the component. */
    while (*(line += strspn(line, " \t\r\n"))) {
      if (!strncmp(line, "/*", 2)) {
        const char *end = strstr(line + 2, "*/");
        if (!end)
          break;
        line = end + 2;
        continue;
      }
      if (strncmp(line, "//", 2))
        break;
      const char *end = line + strcspn(line, "\r\n");
      if (!strncmp(line, prefix, sizeof prefix - 1)) {
        const char *quote = line + sizeof prefix - 1;
        if (quote < end && (*quote == '\'' || *quote == '"')) {
          const char *start = quote + 1;
          const char *stop = memchr(start, *quote, (size_t)(end - start));
          if (stop && stop > start && (!strncmp(start, "./", 2) || !strncmp(start, "../", 3))) {
            const char *close = stop + 1;
            close += strspn(close, " \t");
            const char *path = format(a, "%.*s", (int)(stop - start), start);
            if (end - close == 2 && !strncmp(close, "/>", 2) && (ends(path, ".ts") || ends(path, ".tsx"))) {
              Edge *edge = &NEW(a, DiscoveredEdge)->edge;
              edge->start = (unsigned)(quote - m->source);
              edge->spec = path;
              edge->reference = true;
              *tail = edge;
              tail = &edge->next;
            }
          }
        }
      }
      line = end;
    }
  }
  tmt_an_result_t res;
  tmt_an_result_init(&res);
  if (!tmt_analyze_module((uint8_t *)m->source, (uint32_t)m->size, m->tsx ? TMT_AN_OPT_TSX : 0, &res))
    m->unresolved = true;
  m->is_module = (res.module_flags & TMT_AN_MOD_HAS_ESM) != 0 || (p->force_modules && !m->declaration);
  for (uint32_t k = 0; k < res.buf.count; k++) {
    uint32_t *r = res.buf.data + k * TMT_AN_RECORD_WORDS;
    unsigned kind = r[0] & 255;
    if (!is_discover_import_record(kind))
      continue;
    /* Lint visits roots only. A re-export creates no local binding, and
       the debugger rule never needs dependency types. */
    if (p->lint && !p->typed)
      continue;
    /* A computed import has no static dependency. Its expression is checked by v2. */
    if (p->check_v2 && kind == TMT_AN_REC_DYNAMIC_IMPORT && (r[0] >> 8 & TMT_AN_FLAG_DYNAMIC) &&
        r[3] == TMT_AN_NONE && r[4] == TMT_AN_NONE)
      continue;
    if (!discover_span_valid(r[3], r[4], m->size)) {
      m->unresolved = true;
      continue;
    }
    DiscoveredEdge *record = NEW(a, DiscoveredEdge);
    record->flags = r[0] >> 8;
    Edge *edge = &record->edge;
    edge->start = r[3] - 1;
    edge->spec = format(a, "%.*s", (int)(r[4] - r[3]), m->source + r[3]);
    *tail = edge;
    tail = &edge->next;
    edge->reexport = kind == TMT_AN_REC_REEXPORT;
  }
  tmt_an_result_free(&res);
}

typedef struct {
  Project *project;
  atomic_size_t next;
  atomic_flag lib_claimed;
  Phase phase;
} Pool;
static void *worker(void *data) {
  Pool *pool = data;
  Project *p = pool->project;
  Arena arena = {0};
  struct LegacyIR *workspace = NULL;
#ifndef PULSEC_LINT_ONLY
  /* The v2 check validates the embedded lib image after discovery. Exactly one
     worker does it here, alongside the file reads; run_phase joins it first. */
  if (pool->phase == DISCOVER && p->check_v2 &&
      !atomic_flag_test_and_set_explicit(&pool->lib_claimed, memory_order_relaxed)) {
    V2Snapshot lib;
    (void)v2_embedded(&lib);
  }
#endif
  for (;;) {
    size_t i = atomic_fetch_add_explicit(&pool->next, 1, memory_order_relaxed);
    if (i >= p->count)
      break;
    Module *m = p->files[i];
    if (pool->phase == DISCOVER)
      discover(p, m);
    else if (pool->phase == PARSE)
      parse(m, p->lint);
#ifndef PULSEC_LINT_ONLY
    else if (pool->phase == V2_PARSE) {
      V2Ast *ast = calloc(1, sizeof *ast);
      if (ast) {
        m->v2_parsed_ok = v2_parse(ast, m->source, m->size, m->tsx, m->declaration);
        m->v2_ast = ast;
        m->v2_syntax_checked = false;
        m->v2_syntax_declined = false;
        m->v2_never_calls = NULL;
        if (m->v2_parsed_ok && !p->lint && !m->declaration) {
          TypeGraph pre_graph = {.arena = &m->arena};
          (void)v2_prepare_module(p, i, NULL, &pre_graph, ast, NULL);
        }
      }
    }
#endif
    else if (!p->lint || m->root)
      legacy_check_module(p, m, &arena, &workspace);
  }
  release(&arena);
  return NULL;
}
static size_t worker_thread_count(size_t file_count, int64_t cpus)
  _requires(file_count > 0)
  _ensures(return >= 1 && return <= 8 && return <= file_count)
  _ensures(file_count <= 8 ==> return == 1)
  _ensures(cpus < 1 ==> return == 1)
{
  int64_t eff = file_count <= 8 ? 1 : cpus;
  size_t n = eff < 1 ? 1 : eff > 8 ? 8 : (size_t)eff;
  if (n > file_count)
    n = file_count;
  return n;
}
void run_phase(Project *p, Phase phase) {
  long cpus = p->count <= 8 || getenv("PULSEC_SINGLE_THREAD") ? 1 : sysconf(_SC_NPROCESSORS_ONLN);
  size_t n = p->count == 0 ? 0 : worker_thread_count(p->count, (int64_t)cpus);
  Pool pool = {.project = p, .lib_claimed = ATOMIC_FLAG_INIT, .phase = phase};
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
}

bool load_project(Project *p, const char *path) {
  Arena *a = &p->arena;
  char real[PATH_MAX];
  if (directory(path))
    path = join(a, path, "tsconfig.json");
  if (!realpath(path, real)) {
    if (*path != '/' && getcwd(real, sizeof real))
      path = join(a, real, path);
    p->error = 5083;
    p->message = format(a, "Cannot read file '%s'.", path);
    return false;
  }
  Config c = {0};
  /* 指定がないときの既定値はTypeScriptの版で異なるので、nullish混在型を判定しない側に倒す。 */
  p->loose_null = true;
  if (!config(p, &c, real, 0))
    return false;
  if (((c.declaration_only || c.declaration_map) && !c.declaration && !c.composite) ||
      (c.composite && c.declaration_disabled) ||
      (c.map_root && (c.inline_map || (!c.source_map && !c.declaration_map))) ||
      ((c.inline_sources || c.source_root) && !c.source_map && !c.inline_map) || (c.source_map && c.inline_map) ||
      ((p->isolated || p->verbatim) && c.preserve_const_enums && c.preserve_const_enums->kind == 'f'))
    p->unsupported_config = true;
  bool node_format = c.module && (!strcasecmp(c.module, "nodenext") || !strcasecmp(c.module, "node16"));
  c.node_format = node_format;
  /* TypeScript 6 defaults all other supported module kinds to Bundler. */
  bool explicit_bundler = c.resolution && !strcasecmp(c.resolution, "bundler");
  if (!c.resolution)
    c.resolution = node_format ? c.module : "bundler";
  c.bundler = !strcasecmp(c.resolution, "bundler");
  p->force_modules |= node_format;
  const char *widened = NULL;
  if (!p->lint && c.strict_member && !p->strict)
    widened = c.strict_member;
  /* この条件の下では、allowSyntheticDefaultImportsは明示しなくても有効になる。 */
  else if (!p->lint && c.synthetic_default && !c.es_interop && !explicit_bundler &&
           !(c.module && (!strcasecmp(c.module, "nodenext") || !strcasecmp(c.module, "node16") ||
                          !strcasecmp(c.module, "preserve"))))
    widened = "allowSyntheticDefaultImports";
  if (widened) {
    p->unsupported_config = true;
    const char *entry = format(a, "%s=true", widened);
    c.unsupported_opts = c.unsupported_opts ? format(a, "%s, %s", c.unsupported_opts, entry) : entry;
    c.unsupported_opt_count++;
  }
  if (c.unsupported_opt_count == 1)
    p->unsupported_reason = format(a, "unsupported compilerOptions.%s", c.unsupported_opts);
  else if (c.unsupported_opt_count > 1)
    p->unsupported_reason = format(a, "unsupported compilerOptions: %s", c.unsupported_opts);
  if (c.out_has_config_dir)
    p->unsupported_config = true;
  if (c.has_references)
    p->unsupported_reason = p->unsupported_reason
                                ? format(a, "%s; unsupported tsconfig references", p->unsupported_reason)
                                : "unsupported tsconfig references";
  p->explicit_types = c.types != NULL;
  if (!p->lint && c.types && c.types->child) {
    const char *cfg_dir = parent(a, real);
    /* 既に辞退が決まっていれば、@types/nodeの宣言は読まない。ほかの項目は、理由を示すために有無だけを確かめる。 */
    bool probe = !p->unsupported_config;
    for (Json *item = c.types->child; item; item = item->next) {
      const char *bad_reason = NULL;
      if (item->kind != '"' || !item->value || !item->value[0]) {
        bad_reason = "unsupported compilerOptions.types";
      } else {
        const char *name = item->value;
        bool invalid = name[0] == '/' || name[0] == '.' || strchr(name, '\\') != NULL ||
                       eq(name, "..") || eq(name, ".") ||
                       !strncmp(name, "../", 3) || strstr(name, "/../") != NULL || ends(name, "/..") ||
                       !strncmp(name, "./", 2) || strstr(name, "/./") != NULL || ends(name, "/.");
        for (const unsigned char *s = (const unsigned char *)name; !invalid && *s; s++)
          invalid = is_control_byte(*s);
        if (invalid) {
          bad_reason = format(a, "unsupported compilerOptions.types entry '%s'", name);
        } else if (eq(name, "node")) {
          if (!probe)
            continue;
#ifndef PULSEC_LINT_ONLY
          if (p->check_v2 && p->skip_lib_check && node_declarations(p, cfg_dir))
            p->node_types = true;
          else
#endif
            bad_reason = "unsupported compilerOptions.types entry 'node'";
        } else {
#ifndef PULSEC_LINT_ONLY
          const char *typed_name = definitely_typed_spec(a, name);
          const char *entry = p->check_v2 && typed_name ? locate(a, cfg_dir, typed_name, false, LOOKUP_AUX) : NULL;
          if (!entry && p->check_v2)
            entry = locate(a, cfg_dir, name, false, LOOKUP_AUX);
          if (!entry) {
            bad_reason = format(a, "unresolved compilerOptions.types entry '%s'", name);
          } else if (!ends(entry, ".d.ts") && !ends(entry, ".d.mts") && !ends(entry, ".d.cts")) {
            bad_reason = format(a, "unsupported compilerOptions.types entry '%s'", name);
          } else if (!add(p, entry, false, NULL)) {
            bad_reason = format(a, "unresolved compilerOptions.types entry '%s'", name);
          }
#else
          bad_reason = format(a, "unsupported compilerOptions.types entry '%s'", name);
#endif
        }
      }
      if (bad_reason) {
        p->unsupported_config = true;
        p->unsupported_reason = p->unsupported_reason ? format(a, "%s; %s", p->unsupported_reason, bad_reason) : bad_reason;
      }
    }
  }
  if (!p->lint && p->no_fallthrough && !p->check_v2) {
    p->unsupported_config = true;
    const char *reason = "unsupported compilerOptions.noFallthroughCasesInSwitch=true";
    p->unsupported_reason = p->unsupported_reason ? format(a, "%s; %s", p->unsupported_reason, reason) : reason;
  }
  if (!p->lint && p->no_unchecked_indexed_access && !p->check_v2) {
    p->unsupported_config = true;
    const char *reason = "unsupported compilerOptions.noUncheckedIndexedAccess=true";
    p->unsupported_reason = p->unsupported_reason ? format(a, "%s; %s", p->unsupported_reason, reason) : reason;
  }
  if (!p->lint && p->exact_optional_property_types && !p->check_v2) {
    p->unsupported_config = true;
    const char *reason = "unsupported compilerOptions.exactOptionalPropertyTypes=true";
    p->unsupported_reason = p->unsupported_reason ? format(a, "%s; %s", p->unsupported_reason, reason) : reason;
  }
  p->target = c.target;
  if (!c.explicit_lib && c.target)
    p->error_cause = !strcasecmp(c.target, "esnext") ||
                     (!strncasecmp(c.target, "es202", 5) && c.target[5] >= '2' && c.target[5] <= '5');
  if (!c.explicit_lib && c.target) {
    p->async_iteration = async_iteration_lib(c.target);
    p->segmenter = segmenter_lib(c.target);
  }
  p->bigint_literals = c.target && (!strcasecmp(c.target, "esnext") || !strncasecmp(c.target, "es202", 5));
  bool node_resolution = c.resolution && (!strcasecmp(c.resolution, "nodenext") || !strcasecmp(c.resolution, "node16"));
  if ((node_format && strcasecmp(c.resolution, c.module)) || (node_resolution && !node_format)) {
    p->unsupported_config = true;
    if (!p->unsupported_reason)
      p->unsupported_reason = "unsupported module/moduleResolution combination";
  }
  if (p->verbatim && ((!c.module && !c.target) || (c.module &&
      (!strcasecmp(c.module, "commonjs") || !strcasecmp(c.module, "node16"))))) {
    p->unsupported_config = true;
    if (!p->unsupported_reason)
      p->unsupported_reason = "unsupported verbatimModuleSyntax/module combination";
  }
  if (!p->lint && ((c.fragment && !c.factory) || (c.factory && !c.classic_jsx))) {
    p->unsupported_config = true;
    if (!p->unsupported_reason)
      p->unsupported_reason = "unsupported jsxFactory/jsxFragmentFactory combination";
  }
  /* noEmitもemitDeclarationOnlyもないallowImportingTsExtensionsは、TypeScriptが設定のエラー(TS5096)にする。 */
  if (!p->lint && c.ts_extensions && !c.no_emit && !c.declaration_only) {
    p->unsupported_config = true;
    if (!p->unsupported_reason)
      p->unsupported_reason = "allowImportingTsExtensions without noEmit or emitDeclarationOnly";
  }
  if (p->jsx_preserve && p->jsx_import_source)
    c.jsx_runtime = "jsx-runtime";
  if (c.jsx_runtime && !p->jsx_import_source)
    p->jsx_import_source = "react";
  if (c.has_jsx && !p->jsx_factory)
    p->jsx_factory = c.classic_jsx && !p->jsx_preserve ? "React" : "";
  for (Json *j = c.files ? c.files->child : NULL; j; j = j->next)
    if (!add(p, j->value, true, NULL))
      return false;
  size_t explicit_count = p->count;
  if (!c.include && !c.files && !walk(p, &c, parent(a, real), 0, false))
    return false;
  for (Json *j = c.include ? c.include->child : NULL; j; j = j->next) {
    const char *pattern = j->value;
    if (ends(pattern, "/."))
      pattern = parent(a, pattern);
    const char *wild = strpbrk(pattern, "*?");
    /* 走査は`.`で始まる名前を飛ばすので、それを明示する指定は判定しない。`**`で終わるincludeはTS5010になる。 */
    if (wild && (strstr(wild, "/.") || ends(pattern, "/**")))
      p->unsupported_config = true;
    if (!c.exclude && c.out && match(c.out, pattern, true))
      continue;
    if (!wild && regular(pattern)) {
      if (!matches(c.exclude, pattern, true) && !add(p, pattern, true, NULL))
        return false;
      continue;
    }
    const char *root = wild ? parent(a, format(a, "%.*s", (int)(wild - pattern), pattern)) : pattern;
    if (directory(root) && !walk(p, &c, root, 0, false))
      return false;
  }
  if (!p->count)
    return false;
  /* compilerOptionsで辞退が決まったら、ソースを1つも読まずに返す。 */
  if (p->unsupported_config && !p->keep_sources) {
    p->declined = true;
    return true;
  }
  bool ts_specs = c.ts_extensions && (c.no_emit || c.declaration_only);
  /* Filter only enumerated roots. Removing a shadowed file from the index
     lets a later explicit import load it as a dependency. */
  size_t kept = explicit_count;
  for (size_t j = explicit_count; j < p->count; j++) {
    Module *file = p->files[j];
    const char *path = file->path;
    bool shadowed = false;
    if (file->tsx || file->declaration) {
      const char *ext = file->tsx ? ".tsx" : ends(path, ".d.ts") ? ".d.ts" : ends(path, ".d.mts") ? ".d.mts" : ".d.cts";
      const char *higher[] = {eq(ext, ".d.mts") ? ".mts" : eq(ext, ".d.cts") ? ".cts" : ".ts",
                              eq(ext, ".d.ts") ? ".tsx" : NULL, NULL};
      for (size_t k = 0; higher[k] && !shadowed; k++) {
        const char *candidate = format(a, "%.*s%s", (int)(strlen(path) - strlen(ext)), path, higher[k]);
        for (Module *other = *path_slot(p, candidate); other; other = other->hash_next)
          if (other->root && eq(other->path, candidate)) {
            shadowed = true;
            break;
          }
      }
    }
    if (shadowed) {
      Module **slot = path_slot(p, path);
      while (*slot != file)
        slot = &(*slot)->hash_next;
      *slot = file->hash_next;
    } else
      p->files[kept++] = file;
  }
  p->count = kept;
  qsort(p->files + explicit_count, p->count - explicit_count, sizeof(Module *), root_order);
  run_phase(p, DISCOVER);
  size_t i = 0;
  for (;;) {
    if (i == p->count) {
      /* Only an imported barrel needs its forwarding edges for typed lint. */
      Module *barrel = p->pending;
      if (!barrel)
        break;
      p->pending = barrel->pending_next;
      if (!p->pending)
        p->pending_tail = NULL;
      for (Edge *edge = barrel->edges; edge; edge = edge->next)
        if (edge->reexport)
          resolve_edge(p, &c, barrel, edge);
      continue;
    }
    Module *m = p->files[i++];
    if (p->root_dir && m->root && !m->declaration && strncmp(p->root_dir, m->path, strlen(p->root_dir)))
      p->unsupported_config = true;
    if (!m->root)
      discover(p, m);
    bool node_esm = node_format && ends(m->path, ".mts");
    if (node_format && !node_esm && !ends(m->path, ".cts")) {
      const char *dir = parent(a, m->path);
      for (;;) {
        const char *pkg = join(a, dir, "package.json");
        if (regular(pkg)) {
          const char *kind = value(read_json(a, pkg), "type");
          node_esm = kind && eq(kind, "module");
          break;
        }
        if (eq(dir, "/"))
          break;
        dir = parent(a, dir);
      }
    }
    if (!m->declaration && (node_esm || ends(m->path, ".mts") || ends(m->path, ".cts")))
      m->is_module = true;
    m->disallow_import_meta = (node_format && !node_esm) ||
                              (c.module && (!strcasecmp(c.module, "commonjs") || !strcasecmp(c.module, "es2015") ||
                                            !strcasecmp(c.module, "es6")));
    if (node_format && !node_esm && p->verbatim) {
      m->unsupported = true;
      if (!m->unsupported_reason)
        m->unsupported_reason = "non-ESM package under nodenext";
    }
    if (p->verbatim && ends(m->path, ".cts")) {
      m->unsupported = true;
      if (!m->unsupported_reason)
        m->unsupported_reason = "CommonJS .cts under verbatimModuleSyntax";
    }
    if (!m->source) {
      if (!p->load_error) {
        FILE *f = fopen(m->path, "rb");
        if (!f) {
          p->load_error = format(a, "%s: unreadable file", m->path);
        } else {
          struct stat st;
          if (!stat(m->path, &st) && S_ISREG(st.st_mode) && is_valid_file_size((int64_t)st.st_size)) {
            size_t n = (size_t)st.st_size;
            char *buf = alloc_zero(a, n + 1);
            if (fread(buf, 1, n, f) == n) {
              void *nul = memchr(buf, 0, n);
              if (nul)
                p->load_error = format(a, "%s: raw NUL byte at offset %zu", m->path, (size_t)((char *)nul - buf));
            }
          }
          fclose(f);
          if (!p->load_error)
            p->load_error = format(a, "%s: unreadable or oversized file", m->path);
        }
      }
      return false;
    }
    /* Resolve direct dependencies in source order, then publish the
       previous reverse order used by member and re-export lookups. */
    Edge *edges = m->edges;
    m->edges = NULL;
    while (edges) {
      Edge *edge = edges;
      edges = edges->next;
      if (!p->lint || p->check_v2 || !edge->reexport)
        resolve_edge(p, &c, m, edge);
      uint32_t flags = ((DiscoveredEdge *)edge)->flags;
      bool type_only = (flags & TMT_AN_FLAG_TYPE_ONLY) != 0;
      bool check_spec = node_esm && !edge->reference && (edge->spec[0] == '.' || p->verbatim);
      unsigned kind = check_spec ? nodenext_spec_kind((const uint8_t *)edge->spec, strlen(edge->spec)) : 1u;
      bool accepted = kind == 1u ||
                      (edge->target && js_extension_len((const uint8_t *)edge->spec, strlen(edge->spec)) == 4u);
      bool declaration_spec = ends(edge->spec, ".d.ts") || ends(edge->spec, ".d.mts") || ends(edge->spec, ".d.cts");
      if (check_spec && ((declaration_spec && edge->spec[0] == '.') ||
                         ((ts_specs || type_only || m->declaration) && (kind == 2u || (kind == 3u && c.has_jsx))))) {
        /* Explicit declaration imports also permit the corresponding source extension. */
        const char *file = strrchr(edge->spec, '/');
        accepted = file && edge->target && ends(edge->target->path, file);
        if (!accepted && file && edge->target && declaration_spec && type_only) {
          const char *ext = strrchr(file, '.');
          const char *source = ends(file, ".d.ts") && edge->target->tsx ? ".tsx" : ext;
          accepted = ends(edge->target->path, format(a, "%.*s%s", (int)(ext - file - 2), file, source));
        }
      }
      if (!p->lint && !edge->reference && !type_only && edge->target &&
          is_relative_or_abs_spec((uint8_t)edge->spec[0])) {
        const char *spec = edge->spec;
        bool invalid = declaration_spec ? !(flags & TMT_AN_FLAG_SIDE_EFFECT)
                                   : !ts_specs && !m->declaration &&
                                         (ends(spec, ".ts") || ends(spec, ".tsx") || ends(spec, ".mts") || ends(spec, ".cts"));
        if (invalid) {
          m->unsupported = true;
          if (!m->unsupported_reason)
            m->unsupported_reason = declaration_spec ? "value import of declaration file" : "TypeScript import extension";
        }
      }
      if (!accepted) {
        m->unsupported = true;
        if (!m->unsupported_reason)
          m->unsupported_reason = "unsupported nodenext import specifier";
      }
      edge->next = m->edges;
      m->edges = edge;
    }
    if (p->check_v2 && m->tsx && c.jsx_runtime && !m->declaration) {
      Edge *runtime = NEW(a, Edge);
      runtime->spec = format(a, "%s/%s", p->jsx_import_source, c.jsx_runtime);
      /* 暗黙の依存にはソース上の開始位置がない。 */
      runtime->start = UINT32_MAX;
      resolve_edge(p, &c, m, runtime);
      if (runtime->target) {
        runtime->next = m->edges;
        m->edges = runtime;
      }
    }
  }
  if (!p->lint) {
    qsort(p->files, p->count, sizeof(Module *), compare);
  }
  return true;
}
