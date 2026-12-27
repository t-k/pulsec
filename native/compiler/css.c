#include "css.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
  char *p;
  size_t n, cap;
  bool failed;
} Buffer;
static void append(Buffer *b, const char *s, size_t n) {
  if (b->failed)
    return;
  if (n >= SIZE_MAX - b->n) {
    b->failed = true;
    return;
  }
  size_t need = b->n + n + 1;
  if (need > b->cap) {
    size_t cap = need > SIZE_MAX / 2 ? need : need * 2;
    char *p = realloc(b->p, cap);
    if (!p) {
      b->failed = true;
      return;
    }
    b->p = p;
    b->cap = cap;
  }
  if (n)
    memcpy(b->p + b->n, s, n);
  b->n += n;
  b->p[b->n] = 0;
}
static void put(Buffer *b, const char *s) { append(b, s, strlen(s)); }
static char *finish(Buffer *b) {
  put(b, "");
  if (b->failed) {
    free(b->p);
    return NULL;
  }
  return b->p;
}
typedef struct {
  const char *s;
  size_t n, pos, line, col, mark;
  Buffer out, errors;
  Buffer open; // Closing delimiters of the brackets that are open, innermost last.
  int flags;
  bool json;
  bool bad_string; // The last string ended without its closing quote.
  char tail[4];    // What closes the token that the end of the input cut off.
} Sheet;
static void location(Sheet *d, size_t pos, bool end, Buffer *b) {
  while (d->mark < pos) {
    if (d->s[d->mark++] == '\n') {
      d->line++;
      d->col = 1;
    } else
      d->col++;
  }
  char tmp[100];
  snprintf(tmp, sizeof tmp,
           end ? ",\"endLine\":%zu,\"endColumn\":%zu"
               : ",\"line\":%zu,\"column\":%zu",
           d->line, d->col);
  put(b, tmp);
}
static void diagnostic(Sheet *d, size_t pos, const char *msg) {
  if (!d->json)
    return;
  Buffer *b = &d->errors;
  if (b->n)
    put(b, ",");
  put(b, "{\"message\":\"");
  put(b, msg);
  put(b, "\"");
  size_t mark = d->mark, line = d->line, col = d->col;
  location(d, pos, false, b);
  put(b, "}");
  d->mark = mark;
  d->line = line;
  d->col = col;
}
static void quoted(Buffer *b, const char *s, size_t i, size_t e) {
  while (i < e && css_is_space(s[i]))
    i++;
  while (e > i && css_is_space(s[e - 1]))
    e--;
  put(b, "\"");
  for (; i < e; i++) {
    if ((unsigned char)s[i] < 32) {
      char tmp[8];
      snprintf(tmp, sizeof tmp, "\\u%04x", (unsigned char)s[i]);
      put(b, tmp);
    } else {
      if (s[i] == '"' || s[i] == '\\')
        put(b, "\\");
      append(b, s + i, 1);
    }
  }
  put(b, "\"");
}
// Return the number of source bytes consumed. URL names may contain CSS escapes.
static size_t matches(const char *s, size_t n, const char *word) {
  if (strlen(word) > n) return 0;
  const char *start = s, *end = s + n;
  bool url = !strcmp(word, "url(");
  while (*word) {
    if (s == end) return 0;
    unsigned c = (unsigned char)*s++;
    if (url && c == '\\' && *word != '(' && s < end) {
      if (css_is_hex(*s)) {
        c = 0;
        for (int k = 0; k < 6 && s < end && css_is_hex(*s); k++) {
          unsigned digit = *s++;
          c = 16 * c + (digit <= '9' ? digit - '0' : (digit | 32U) - 'a' + 10U);
        }
        if (s < end && css_is_space(*s)) {
          if (*s++ == '\r' && s < end && *s == '\n') s++;
        }
      } else c = (unsigned char)*s++;
    }
    if (c >= 'A' && c <= 'Z') c += 32;
    if (c != (unsigned char)*word++) return 0;
  }
  return (size_t)(s - start);
}
// Quoted URL arguments permit comments before the closing parenthesis.
#define CSS_SKIP_TRIVIA(bytes, limit, pos) do { \
  (pos) = css_skip_ws(bytes, limit, pos); \
  while ((limit) - (pos) >= 2 && (bytes)[pos] == '/' && (bytes)[(pos) + 1] == '*') \
    (pos) = css_skip_ws(bytes, limit, css_scan_comment(bytes, limit, pos)); \
} while (0)

static size_t atom(Sheet *d, size_t i, bool urls) {
  const char *s = d->s;
  size_t n = d->n;
  const uint8_t *u = (const uint8_t *)s;
  // Almost every byte starts no atom; reject those before any comparison.
  char first = s[i];
  if (first != '\\' && first != '/' && first != '\'' && first != '"' &&
      !(urls && (first == 'u' || first == 'U')))
    return i;
  size_t url = urls && (!i || !css_is_ident_cont(s[i - 1])) ? matches(s + i, n - i, "url(") : 0;
  if (url) {
    size_t j = css_skip_ws(u, n, i + url);
    d->tail[0] = 0;
    if (j < n && (s[j] == '"' || s[j] == '\'')) {
      j = atom(d, j, false);
      j = css_skip_ws(u, n, j);
      while (n - j >= 2 && s[j] == '/' && s[j + 1] == '*')
        j = css_skip_ws(u, n, atom(d, j, false));
    }
    while (j < n) {
      if (s[j] == '\\' && j + 1 < n) j += 2;
      else if (s[j++] == ')') return j;
    }
    diagnostic(d, i, "Unclosed URL");
    size_t k = strlen(d->tail);
    d->tail[k] = ')';
    d->tail[k + 1] = 0;
    return n;
  }
  if (s[i] == '\\') {
    size_t j = i + 1;
    while (j < n && j - i <= 6 && css_is_hex(s[j])) j++;
    if (j < n && (j == i + 1 || css_is_space(s[j]))) {
      if (s[j] == '\r' && j + 1 < n && s[j + 1] == '\n') j++;
      j++;
    }
    return j;
  }
  if (s[i] == '/' && i + 1 < n && s[i + 1] == '*') {
    size_t j = css_scan_comment(u, n, i);
    if (j - i < 4 || s[j - 1] != '/' || s[j - 2] != '*') {
      diagnostic(d, i, "Unclosed comment");
      memcpy(d->tail, "*/", 3);
    }
    return j;
  }
  if (s[i] == '\'' || s[i] == '"') {
    size_t j = css_scan_string(u, n, i), k = j - 1;
    while (k > i && s[k - 1] == '\\')
      k--;
    d->bad_string = j == i + 1 || s[j - 1] != s[i] || (j - 1 - k) % 2;
    d->tail[0] = d->bad_string && j == n ? s[i] : 0;
    d->tail[1] = 0;
    if (d->bad_string)
      diagnostic(d, i, "Unclosed string");
    return j;
  }
  return i;
}
static void compact(Sheet *d, size_t a, size_t e, bool value, bool keys) {
  const char *s = d->s;
  Buffer *b = &d->out;
  size_t depth = 0;
  bool space = false, gap = false; // Whitespace or a comment was dropped before s[i].
  char prev = 0;
  for (size_t i = a; i < e;) {
    char c = s[i];
    if (css_is_space(c)) {
      space = true;
      i++;
      continue;
    }
    size_t j = atom(d, i, true);
    if (j > i && c == '/') {
      if ((d->flags & 1) && i + 2 < e && s[i + 2] == '!') {
        append(b, s + i, j - i);
        gap = false;
      } else
        gap = true;
      i = j;
      continue;
    }
    if (gap && c == '(' && css_is_ident_cont(prev))
      space = true;
    // ": :" must not become "::".
    if (space && prev && (!strchr("(:,", prev) || (prev == ':' && c == ':')) && !strchr("),", c) &&
        (value || depth || (!strchr(">~+", prev) && !strchr(">~+", c))))
      put(b, " ");
    // Without its comment, a token may merge with the next one, unless either is known to stand alone.
    else if (gap && !space && prev && !strchr("()[]{},:;>\"'\n", prev) && !strchr(")],:;\"'", c))
      put(b, "/**/");
    space = gap = false;
    if (j > i) {
      append(b, s + i, j - i);
      prev = c == '\\' ? 'x' : s[j - 1];
      if ((c == '"' || c == '\'') && d->bad_string && j < e) {
        // Only the newline ends a bad string.
        put(b, "\n");
        prev = '\n';
      }
      i = j;
      continue;
    }
    if (c == '(')
      depth++;
    if (c == ')' && depth)
      depth--;
    if (value && (d->flags & 2) && c == '#' &&
        css_can_shorten_hex6((const uint8_t *)s, e, i)) {
      j = i + 7;
      if (e - j >= 2 && css_is_hex(s[j]) && s[j] == s[j + 1])
        j += 2;
      if (j == e || (s[j] != '\\' && !css_is_ident_cont(s[j]))) {
        put(b, "#");
        for (size_t k = i + 1; k < j; k += 2)
          append(b, s + k, 1);
        i = j;
        prev = s[j - 1];
        continue;
      }
    }
    if (value && !depth && !keys && (d->flags & 4) && c == '0' &&
        (i == a || css_is_space(s[i - 1]) || strchr(",/", s[i - 1]))) {
      const char *units[] = {"px", "em", "rem", "vw", "vh"};
      for (size_t k = 0; k < 5; k++)
        if (matches(s + i + 1, e - i - 1, units[k])) {
          size_t stop = i + 1 + strlen(units[k]);
          if (stop == e || (s[stop] != '\\' && !css_is_ident_cont(s[stop])))
            i = stop - 1;
          break;
        }
    }
    append(b, &c, 1);
    prev = c;
    i++;
    // The rest of an identifier needs no per-byte handling: copy it at once.
    if (css_is_ident_cont(c)) {
      j = css_scan_ident((const uint8_t *)s, e, i);
      if (j > i) {
        append(b, s + i, j - i);
        prev = s[j - 1];
        i = j;
      }
    }
  }
}
static void rules(Sheet *d, unsigned level, bool keys) {
  const char *s = d->s;
  size_t n = d->n;
  Buffer *b = &d->out;
  bool first = true, semi = false;
  if (level > 256) {
    diagnostic(d, d->pos, "Nesting limit");
    d->pos = n;
    if (!d->json)
      b->failed = true;
    return;
  }
  while (d->pos < n) {
    size_t a = d->pos = css_skip_ws((const uint8_t *)s, n, d->pos);
    if (a == n)
      break;
    if (level && s[a] == '}') {
      d->pos++;
      return;
    }
    if (level && s[a] == ';') {
      d->pos++;
      continue;
    }
    if (s[a] == '/' && a + 1 < n && s[a + 1] == '*') {
      d->pos = atom(d, a, true);
      if (!d->json && (d->flags & 1) && a + 2 < n && s[a + 2] == '!')
        append(b, s + a, d->pos - a);
      continue;
    }
    bool custom = level && n - a >= 2 && s[a] == '-' && s[a + 1] == '-';
    bool at = s[a] == '@';
    if (!level && (s[a] == ';' || s[a] == '}')) {
      size_t k = a;
      while (k < n && (css_is_space(s[k]) || s[k] == ';' || s[k] == '}' ||
                       (s[k] == '/' && k + 1 < n && s[k + 1] == '*')))
        k = s[k] == '/' ? css_scan_comment((const uint8_t *)s, n, k) : k + 1;
      if (k == n) { // No rule follows that these could invalidate.
        diagnostic(d, a, s[a] == ';' ? "Unexpected ;" : "Unexpected }");
        d->pos = n;
        break;
      }
    }
    size_t i = a, colon = n, base = d->open.n;
    bool stray = false;
    for (; i < n;) {
      size_t j = atom(d, i, true);
      if (j > i) {
        i = j;
        continue;
      }
      char c = s[i];
      // No url() can start inside an identifier, and none of its bytes delimit.
      if (css_is_ident_cont(c)) {
        i = css_scan_ident((const uint8_t *)s, n, i + 1);
        continue;
      }
      bool nested = d->open.n > base;
      if (!nested && strchr("{};", c) && !(custom && colon < i && c == '{')) {
        if (level || c == '{' || (at && c == ';'))
          break;
        // At the top level these belong to the prelude, and invalidate its rule.
        if (!stray)
          diagnostic(d, i, c == ';' ? "Unexpected ;" : "Unexpected }");
        stray = true;
      } else if (c == '(' || c == '[' || c == '{')
        put(&d->open, c == '(' ? ")" : c == '[' ? "]" : "}");
      else if (c == ')' || c == ']' || c == '}') {
        if (nested && d->open.p[d->open.n - 1] == c)
          d->open.n--;
        else if (c != '}')
          diagnostic(d, i, "Unexpected closing delimiter");
      } else if (!nested && c == ':' && colon == n)
        colon = i;
      i++;
    }
    if (d->open.n > base)
      diagnostic(d, i, "Unclosed delimiter");
    d->open.n = base;
    bool block = i < n && s[i] == '{', decl = !at && !block;
    size_t name = a + at, end = name;
    if (at)
      while (end < i && css_is_ident_cont(s[end]))
        end++;
    if (decl) {
      end = colon < i ? colon : i;
      if (!level || colon >= i || colon == a)
        diagnostic(d, a, "Expected rule or declaration");
    }
    bool key =
        keys || (at && (matches(s + name, end - name, "keyframes") ||
                        matches(s + name, end - name, "-webkit-keyframes")));
    d->pos = i + (i < n && s[i] != '}');
    if (d->json) {
      if (!first)
        put(b, ",");
      first = false;
      put(b, "{\"type\":\"");
      put(b, at ? "at-rule" : decl ? "declaration" : "rule");
      put(b, "\"");
      location(d, a, false, b);
      put(b, ",\"name\":");
      quoted(b, s, name, end);
      put(b, ",\"prelude\":");
      quoted(b, s, decl ? i : end, i);
      put(b, ",\"value\":");
      quoted(b, s, decl && colon < i ? colon + 1 : i, i);
      put(b, ",\"selectors\":[");
      if (block && !at) {
        size_t start = a, depth = 0;
        for (size_t k = a; k < i; k++) {
          if (s[k] == '\\' || s[k] == '\'' || s[k] == '"' ||
              (s[k] == '/' && k + 1 < i && s[k + 1] == '*')) {
            k = atom(d, k, true) - 1;
            continue;
          }
          if (s[k] == '(' || s[k] == '[')
            depth++;
          if ((s[k] == ')' || s[k] == ']') && depth)
            depth--;
          if (!depth && s[k] == ',') {
            quoted(b, s, start, k);
            put(b, ",");
            start = k + 1;
          }
        }
        quoted(b, s, start, i);
      }
      put(b, "],\"rules\":[");
      if (block)
        rules(d, level + 1, key);
      put(b, "]");
      location(d, d->pos, true, b);
      put(b, "}");
    } else {
      size_t mark = b->n;
      if (semi)
        put(b, ";");
      if (decl && colon < i) {
        compact(d, a, colon, false, key);
        put(b, ":");
        static const char *const lengths[] = {
          "margin", "padding", "top", "right", "bottom", "left", "width", "height",
          "min-width", "max-width", "min-height", "max-height", "gap", "row-gap",
          "column-gap", "border-width", "border-radius", "outline-width", "inset",
          "font-size", "letter-spacing", "word-spacing", "text-indent"
        };
        size_t stop = colon;
        while (stop > a && css_is_space(s[stop - 1])) stop--;
        bool length = false;
        for (size_t k = 0; k < sizeof lengths / sizeof *lengths; k++)
          if (lengths[k][0] == (s[a] | 32) && strlen(lengths[k]) == stop - a && matches(s + a, stop - a, lengths[k])) {
            length = true;
            break;
          }
        if (custom)
          append(b, s + colon + 1, i - colon - 1);
        else
          compact(d, colon + 1, i, true, key || !length);
      } else
        compact(d, a, i, false, key);
      if (block) {
        put(b, "{");
        size_t before = b->n;
        rules(d, level + 1, key);
        if (b->n == before && (!at || matches(s + name, end - name, "media") ||
                               matches(s + name, end - name, "supports"))) {
          b->n = mark;
          continue;
        }
        put(b, "}");
      } else if (at)
        put(b, ";");
      semi = decl;
    }
  }
  if (level)
    diagnostic(d, n, "Unclosed block");
}
char *tmt_css_parse(const char *s, size_t n) {
  Sheet d = {.s = s, .n = n, .line = 1, .col = 1, .json = true};
  put(&d.out, "{\"rules\":[");
  rules(&d, 0, false);
  put(&d.out, "],\"diagnostics\":[");
  if (d.errors.failed || d.open.failed)
    d.out.failed = true;
  free(d.open.p);
  append(&d.out, d.errors.p, d.errors.n);
  free(d.errors.p);
  put(&d.out, "]}");
  return finish(&d.out);
}
char *tmt_css_minify(const char *s, size_t n, int flags) {
  Sheet d = {.s = s, .n = n, .flags = flags};
  // Minified output rarely exceeds the input; append() still grows if it does.
  if (n < SIZE_MAX - 16 && (d.out.p = malloc(n + 16)))
    d.out.cap = n + 16;
  rules(&d, 0, false);
  if (d.open.failed)
    d.out.failed = true;
  free(d.open.p);
  return finish(&d.out);
}

enum {
  MAX_DEPTH = 128,
  // Source bytes read again for files that are imported more than once. A graph of n files can
  // otherwise expand to 2^n copies.
  MAX_REPEATED = 64 << 20,
  REPEAT_COST = 4096,
  MAX_OUTPUT = 256 << 20,
};
// What a piece of output does to the position of the external imports after it.
typedef enum { NEUTRAL, LAYERS, EXTERNAL, RULES } Kind;
// Where @import stands: valid, valid but no longer after another @layer statement, or too late.
typedef enum { HEAD, IMPORTS, BODY } Phase;
typedef struct {
  size_t at, n; // Range of Graph.text, or of the source for the condition of an import.
  Kind kind;
  char *path; // The local file to import here.
} Piece;
typedef struct {
  char *path, *cond, *source;
  size_t n;
  uint64_t hash, cond_hash;
  bool owner, done, ordered;
} File;
typedef struct {
  char *(*reader)(void *, const char *);
  void *ctx;
  const char *base, *stack[MAX_DEPTH];
  Buffer text;  // Output text, in the order it was produced.
  Buffer order; // Piece[], last piece of the bundle first.
  Buffer files; // File[], one for each file and condition.
  Buffer cond;  // The @media wrappers around the current file.
  size_t repeated;
} Graph;

static char *resolve_path(const char *file, const char *ref, size_t len,
                          const char *base) {
  Buffer path = {0};
  const char *slash = strrchr(file, '/');
  if (ref[0] != '/')
    append(&path, file, slash ? (size_t)(slash - file) + 1 : 0);
  else
    put(&path, "/");
  for (size_t i = 0; i < len;) {
    size_t start = i;
    while (i < len && ref[i] != '/')
      i++;
    size_t count = i - start;
    if (count == 2 && !memcmp(ref + start, "..", 2)) {
      if (path.n > 1)
        path.n--;
      while (path.n && path.p[path.n - 1] != '/')
        path.n--;
    } else if (count && (count != 1 || ref[start] != '.')) {
      append(&path, ref + start, count);
      if (i < len)
        put(&path, "/");
    }
    i++;
  }
  char *abs = finish(&path);
  if (!abs || !base)
    return abs;
  size_t common = 0, i = 0;
  while (base[i] && base[i] == abs[i]) {
    if (base[i] == '/')
      common = i + 1;
    i++;
  }
  if (i && base[i - 1] != '/' && !base[i] && abs[i] == '/')
    common = i + 1;
  Buffer rel = {0};
  size_t base_len = strlen(base);
  for (i = common; i < base_len; i++)
    if (base[i] != '/' && (i == common || base[i - 1] == '/'))
      put(&rel, "../");
  // An empty path would resolve against the stylesheet itself.
  if (len && !rel.n && !abs[common]) put(&rel, "./");
  put(&rel, abs + common);
  free(abs);
  return finish(&rel);
}

/*
 * Appends the pieces of a file to g->order, last piece first, and takes ownership of path. Files are
 * visited from the last import to the first: of several copies under the same condition only the
 * last one affects the cascade, so a file seen before is skipped. That does not hold for *ordered
 * files, those with @layer or external imports, whose first copy fixes the order of the layers.
 */
static bool expand(Graph *g, char *path, size_t depth, bool *ordered) {
  bool ok = depth < MAX_DEPTH;
  for (size_t k = 0; ok && k < depth; k++)
    ok = strcmp(g->stack[k], path) != 0;
  if (!ok) {
    free(path);
    return false;
  }
  uint64_t hash = 14695981039346656037ULL;
  for (const char *q = path; *q; q++)
    hash = (hash ^ (uint8_t)*q) * 1099511628211ULL;
  const char *cond = g->cond.n ? g->cond.p : "";
  uint64_t cond_hash = 14695981039346656037ULL;
  for (const char *q = cond; *q; q++)
    cond_hash = (cond_hash ^ (uint8_t)*q) * 1099511628211ULL;
  File *files = (File *)(void *)g->files.p;
  size_t count = g->files.n / sizeof(File), self = count;
  File file = {.path = path, .hash = hash, .cond_hash = cond_hash};
  for (size_t k = 0; k < count; k++) {
    if (files[k].hash != hash || (file.source && files[k].cond_hash != cond_hash) ||
        strcmp(files[k].path, path))
      continue;
    file.source = files[k].source;
    file.n = files[k].n;
    if (files[k].cond_hash == cond_hash && !strcmp(files[k].cond, cond)) {
      self = k;
      break;
    }
  }
  if (self < count) {
    free(path);
    path = files[self].path;
    if (files[self].done && !files[self].ordered)
      return true;
  }
  if (file.source) {
    g->repeated += file.n + REPEAT_COST;
    if (g->repeated > MAX_REPEATED) {
      if (self == count)
        free(path);
      return false;
    }
  }
  if (self == count) {
    Buffer copy = {0};
    put(&copy, cond);
    file.cond = finish(&copy);
    if (!file.source) {
      file.owner = true;
      file.source = g->reader(g->ctx, path);
      file.n = file.source ? strlen(file.source) : 0;
    }
    size_t before = g->files.n;
    append(&g->files, (const char *)&file, sizeof file);
    if (g->files.n == before) {
      free(path);
      free(file.cond);
      if (file.owner)
        free(file.source);
      return false;
    }
    if (!file.cond || !file.source)
      return false;
  }
  g->stack[depth] = path;

  const char *s = file.source;
  size_t n = file.n, last = 0, from = g->text.n, stmt = 0, cut = 0;
  Sheet d = {.s = s, .n = n};
  Buffer *b = &g->text;
  Buffer parts = {0}; // Piece[]
  const uint8_t *u = (const uint8_t *)s;
  Phase phase = HEAD;
  // Mark image-set parentheses on the delimiter stack so nested commas stay local.
  bool image_candidate = false;
  Kind kind = NEUTRAL;
  char pending = 0; // The top-level statement: 'q'ualified rule, '@'-rule, @'l'ayer or @'c'harset.
  for (size_t i = 0; i < n;) {
    char c = s[i];
    size_t j = css_is_space(c) ? i + 1 : atom(&d, i, false);
    if (j > i && (c == '/' || css_is_space(c))) {
      i = j;
      continue;
    }
    bool image_string = image_candidate && (c == '"' || c == '\'');
    image_candidate = false;
    size_t name = c == '@' ? css_scan_ident(u, n, i + 1) : i;
    bool escaped = name > i && name < n && s[name] == '\\';
    bool layer = name - i == 6 && !escaped && matches(s + i, n - i, "@layer");
    bool imp = name - i == 7 && !escaped && matches(s + i, n - i, "@import");
    if (layer || escaped)
      *ordered = true;
    if (imp && (pending || d.open.n || phase == BODY)) { ok = false; break; }
    if (!imp && !pending) {
      stmt = i;
      pending = layer ? 'l' : c != '@' ? 'q' :
                name - i == 8 && !escaped && matches(s + i, n - i, "@charset") ? 'c' : '@';
      if (pending == 'q' || pending == '@') {
        phase = BODY;
        kind = RULES;
      }
    }
    size_t token = i, p = imp ? name : i;
    if (imp) CSS_SKIP_TRIVIA(u, n, p);
    size_t url = p < n && (s[p] == 'u' || s[p] == 'U' || s[p] == '\\') &&
                 (imp || !i || !css_is_ident_cont(s[i - 1])) ? matches(s + p, n - p, "url(") : 0;
    if (j > i && !image_string && !url) {
      i = j;
      continue;
    }
    if (url)
      p = css_skip_ws(u, n, p + url);
    bool quote = (imp || url || image_string) && p < n && (s[p] == '"' || s[p] == '\'');
    if (imp && !url && !quote) { ok = false; break; }
    if (!url && !quote) {
      if (((c == 'i' || c == 'I') && matches(s + i, n - i, "image-set(")) ||
          (c == '-' && matches(s + i, n - i, "-webkit-image-set("))) {
        put(&d.open, "I");
        image_candidate = true;
        i += c == '-' ? sizeof("-webkit-image-set(") - 1 : sizeof("image-set(") - 1;
        continue;
      }
      if (c == '(' || c == '[' || c == '{') {
        if (c == '{' && !d.open.n) {
          phase = BODY;
          kind = RULES;
        }
        put(&d.open, c == '(' ? ")" : c == '[' ? "]" : "}");
      } else if (d.open.n) {
        if (d.open.p[d.open.n - 1] == 'I') {
          if (c == ',') image_candidate = true;
          if (c == ')') d.open.n--;
        } else if (d.open.p[d.open.n - 1] == c && !--d.open.n && c == '}')
          pending = 0;
      } else if (c == ';' && pending != 'q') {
        if (pending == 'l') {
          if (kind < LAYERS) kind = LAYERS;
          if (phase == IMPORTS) phase = BODY;
        }
        pending = 0;
      } else if ((c == ';' || c == '}') && g->cond.n) {
        // Invalidates the next rule at the top level, but would end a statement or the block of
        // the @media around this file. An unmatched ")" invalidates the rule in both places.
        if (last <= stmt) cut = b->n + (stmt - last);
        append(b, s + last, i - last);
        put(b, ")");
        last = i + 1;
      }
      // Neither url() nor @import can start inside an identifier.
      i = css_is_ident_cont(c) ? css_scan_ident(u, n, i + 1) : i + 1;
      continue;
    }
    size_t start = p + quote, end = start, after;
    if (quote) {
      after = image_string ? j : atom(&d, p, false);
      end = after - !d.bad_string;
    } else {
      d.bad_string = false;
      while (end < n && s[end] != ')' && !css_is_space(s[end])) {
        end = s[end] == '\\' ? atom(&d, end, false) : end + 1;
      }
      after = end;
    }
    if (url) {
      if (quote) CSS_SKIP_TRIVIA(u, n, after);
      else after = css_skip_ws(u, n, after);
      if (after == n || s[after] != ')')
        d.bad_string = true;
      else
        after++;
    }
    if (d.bad_string) {
      if (imp) { ok = false; break; }
      i = atom(&d, i, true);
      continue;
    }
    if (imp && start == end) { ok = false; break; }
    i = after;
    size_t media = after;
    if (imp) {
      while (i < n && ok && (s[i] != ';' || d.open.n)) {
        size_t next = atom(&d, i, true);
        c = s[i];
        if (media == i && css_is_space(c)) media++;
        else if (media == i && next > i && c == '/') media = next;
        if (next > i) {
          ok = !d.bad_string;
          i = next;
          continue;
        }
        // Without its ";" the import would swallow the next rule.
        if (c == '{' || c == '}' || c == '@') ok = false;
        else if (c == '(' || c == '[') put(&d.open, c == '(' ? ")" : "]");
        else if (c == ')' || c == ']') {
          if (d.open.n && d.open.p[d.open.n - 1] == c) d.open.n--;
          else ok = false;
        }
        i++;
      }
      if (d.open.n || (media < i && i == n && (d.tail[0] || s[n - 1] == '\\'))) ok = false;
      if (!ok) break;
    }
    size_t suffix = start;
    // Classify decoded characters while retaining byte offsets for the original spelling.
    bool external = start == end, first = true, scheme = true;
    bool decode = memchr(s + start, '\\', end - start);
    Buffer decoded = {0};
    while (suffix < end) {
      size_t next = suffix + 1;
      unsigned cp = u[suffix];
      if (cp == '\\' && next < end) {
        size_t digit = next;
        next = atom(&d, suffix, false);
        cp = u[digit];
        if (css_is_hex(cp)) {
          cp = 0;
          while (digit < next && css_is_hex(u[digit])) {
            unsigned ch = u[digit++];
            cp = cp * 16 + (ch <= '9' ? ch - '0' : (ch | 32U) - 'a' + 10U);
          }
        } else if (cp == '\r' || cp == '\n' || cp == '\f') {
          suffix = next;
          continue;
        }
      }
      if ((!first && scheme && cp == ':') || (first && (cp == '/' || cp == '#' || cp == '?'))) external = true;
      if (cp == '?' || cp == '#') break;
      bool alpha = (cp | 32U) >= 'a' && (cp | 32U) <= 'z';
      scheme = scheme && (alpha || (!first && ((cp >= '0' && cp <= '9') || cp == '+' || cp == '-' || cp == '.')));
      if (decode && !external) {
        if (u[suffix] == '\\' && suffix + 1 < end && css_is_hex(u[suffix + 1])) {
          if (!cp || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) cp = 0xfffd;
          char bytes[4];
          size_t count = cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
          for (size_t k = count - 1; k; k--) {
            bytes[k] = (char)(0x80 | (cp & 63));
            cp >>= 6;
          }
          bytes[0] = (char)(cp | (count == 1 ? 0 : count == 2 ? 0xc0 : count == 3 ? 0xe0 : 0xf0));
          append(&decoded, bytes, count);
        } else {
          char byte = (char)cp;
          append(&decoded, &byte, 1);
        }
      }
      first = false;
      suffix = next;
    }
    if (!imp && external) {
      free(decoded.p);
      continue;
    }
    if (decoded.failed || (!external && first)) {
      free(decoded.p);
      if (imp || decoded.failed) { ok = false; break; }
      continue;
    }
    if (imp && (external ? g->cond.n || d.tail[0] :
                (matches(s + media, i - media, "layer") &&
                 (i - media == 5 || !css_is_ident_cont(s[media + 5]))) ||
                matches(s + media, i - media, "supports("))) {
      free(decoded.p);
      ok = false;
      break;
    }
    char *target = external ? NULL : resolve_path(path, decode ? decoded.p : s + start,
                                                  decode ? decoded.n : suffix - start, imp ? NULL : g->base);
    free(decoded.p);
    if (!external && !target) {
      ok = false;
      break;
    }
    if (imp) {
      append(b, s + last, token - last);
      Piece text = {.at = from, .n = b->n - from, .kind = kind};
      append(&parts, (const char *)&text, sizeof text);
      Piece import = {.at = media, .n = i - media, .kind = EXTERNAL, .path = target};
      if (external) {
        *ordered = true;
        import.at = b->n;
        append(b, s + token, i - token);
        put(b, ";");
        import.n = b->n - import.at;
      }
      size_t before = parts.n;
      append(&parts, (const char *)&import, sizeof import);
      if (parts.n == before) {
        free(target);
        ok = false;
        break;
      }
      phase = IMPORTS;
      kind = NEUTRAL;
      from = b->n;
      d.tail[0] = 0;
      if (i < n) i++;
      last = i;
    } else {
      if (last <= stmt) cut = b->n + (stmt - last);
      append(b, s + last, start - last);
      bool wrap = !quote && strpbrk(target, " \t\r\n\f()'\"");
      char delimiter = quote ? s[p] : '"';
      if (wrap) put(b, "\"");
      if (target[strcspn(target, "/:")] == ':') put(b, "./");
      for (const char *q = target; *q; q++) {
        if (*q == '\\') {
          put(b, "\\\\");
          continue;
        }
        unsigned byte = (unsigned char)*q;
        if (byte < 0x20 || byte == 0x7f) {
          char escape[5];
          snprintf(escape, sizeof escape, "\\%x ", byte);
          put(b, escape);
          continue;
        }
        if (*q == delimiter && (quote || wrap)) put(b, "\\");
        append(b, q, 1);
      }
      append(b, s + suffix, end - suffix);
      if (wrap) put(b, "\"");
      last = end;
      free(target);
    }
  }
  if (ok) {
    // Close whatever the file left open, so that it cannot reach into the next one.
    bool rule = pending == 'q' && !(d.open.n && d.open.p[0] == '}');
    if (rule) { // It never got its block: drop it, as browsers do.
      if (last <= stmt)
        append(b, s + last, stmt - last);
      else if (!b->failed)
        b->n = cut;
    } else {
      size_t end = n, slashes = 0;
      while (slashes < n - last && s[n - 1 - slashes] == '\\') slashes++;
      bool escape = slashes % 2 && d.tail[0] != '*';
      bool string = d.tail[0] == '"' || d.tail[0] == '\'';
      if (escape && string) end--;
      append(b, s + last, end - last);
      if (escape && !string) put(b, "\xEF\xBF\xBD");
      put(b, d.tail);
      bool block = d.open.n && d.open.p[0] == '}';
      while (d.open.n) {
        char close = d.open.p[--d.open.n];
        append(b, close == 'I' ? ")" : &close, 1);
      }
      if (pending && !block) put(b, ";");
      if (pending == 'l' && kind < LAYERS) kind = LAYERS;
    }
    Piece text = {.at = from, .n = b->n - from, .kind = kind};
    append(&parts, (const char *)&text, sizeof text);
  }
  if (b->failed || parts.failed || d.open.failed || b->n > MAX_OUTPUT)
    ok = false;
  free(d.open.p);

  Piece *part = (Piece *)(void *)parts.p;
  for (size_t k = parts.n / sizeof(Piece); k-- > 0;) {
    if (!part[k].path) {
      if (ok && part[k].n)
        append(&g->order, (const char *)&part[k], sizeof *part);
      continue;
    }
    if (!ok) {
      free(part[k].path);
      continue;
    }
    size_t outer = g->cond.n, before = g->order.n;
    bool wrap = part[k].n != 0, inner = false;
    if (wrap) {
      Piece close = {.at = b->n, .n = 1, .kind = RULES};
      put(b, "}");
      append(&g->order, (const char *)&close, sizeof close);
      put(&g->cond, "@media ");
      append(&g->cond, s + part[k].at, part[k].n);
      put(&g->cond, "{");
    }
    size_t empty = g->order.n;
    if (g->cond.failed) {
      free(part[k].path);
      ok = false;
      continue;
    }
    ok = expand(g, part[k].path, depth + 1, &inner);
    if (inner)
      *ordered = true;
    if (ok && wrap && g->order.n == empty) {
      g->order.n = before;
    } else if (ok && wrap) {
      Piece open = {.at = b->n, .n = g->cond.n - outer, .kind = RULES};
      append(b, g->cond.p + outer, open.n);
      append(&g->order, (const char *)&open, sizeof open);
    }
    g->cond.n = outer;
    if (g->cond.p)
      g->cond.p[outer] = 0;
  }
  free(parts.p);
  files = (File *)(void *)g->files.p;
  files[self].done = true;
  files[self].ordered = *ordered;
  return ok && !b->failed && !g->order.failed;
}

char *tmt_css_bundle(char *entry, char *(*reader)(void *, const char *),
                     void *ctx, const char *base, int flags) {
  Graph g = {.reader = reader, .ctx = ctx, .base = base};
  Buffer out = {0};
  bool ok = true;
  for (char *cut = entry; ok && cut;) {
    cut = strrchr(entry, '\n');
    Buffer path = {0};
    put(&path, cut ? cut + 1 : entry);
    char *name = finish(&path);
    bool ordered = false;
    ok = name && expand(&g, name, 0, &ordered);
    if (ok && cut) {
      *cut = 0;
      if (flags < 0) {
        Piece line = {.at = g.text.n, .n = 1};
        put(&g.text, "\n");
        append(&g.order, (const char *)&line, sizeof line);
      }
    }
  }
  if (g.text.failed || g.order.failed)
    ok = false;
  const Piece *order = (const Piece *)(const void *)g.order.p;
  Phase phase = HEAD;
  for (size_t k = g.order.n / sizeof(Piece); ok && k-- > 0;) {
    if (order[k].kind == EXTERNAL) {
      ok = phase != BODY; // Browsers ignore an @import that follows a rule.
      phase = IMPORTS;
    } else if (order[k].kind == RULES || (order[k].kind == LAYERS && phase == IMPORTS))
      phase = BODY;
    append(&out, g.text.p + order[k].at, order[k].n);
  }
  File *files = (File *)(void *)g.files.p;
  for (size_t k = 0; k < g.files.n / sizeof(File); k++) {
    free(files[k].path);
    free(files[k].cond);
    if (files[k].owner)
      free(files[k].source);
  }
  free(g.files.p);
  free(g.text.p);
  free(g.order.p);
  free(g.cond.p);
  if (!ok) {
    free(out.p);
    return NULL;
  }
  char *result = finish(&out);
  if (!result || flags < 0)
    return result;
  char *small = tmt_css_minify(result, out.n, flags);
  free(result);
  return small;
}
