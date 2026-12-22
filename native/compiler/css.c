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
  int flags;
  bool json;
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
static bool matches(const char *s, size_t n, const char *word) {
  if (strlen(word) > n)
    return false;
  while (*word) {
    unsigned char c = *s++;
    if (c >= 'A' && c <= 'Z')
      c += 32;
    if (c != *word++)
      return false;
  }
  return true;
}
static size_t atom(Sheet *d, size_t i, bool urls) {
  const char *s = d->s;
  size_t n = d->n;
  const uint8_t *u = (const uint8_t *)s;
  // Almost every byte starts no atom; reject those before any comparison.
  char first = s[i];
  if (first != '\\' && first != '/' && first != '\'' && first != '"' &&
      !(urls && (first == 'u' || first == 'U')))
    return i;
  if (urls && matches(s + i, n - i, "url(") && (!i || !css_is_ident_cont(s[i - 1]))) {
    size_t j = css_skip_ws(u, n, i + 4);
    if (j < n && (s[j] == '"' || s[j] == '\''))
      j = css_scan_string(u, n, j);
    while (j < n) {
      if (s[j] == '\\' && j + 1 < n) j += 2;
      else if (s[j++] == ')') return j;
    }
    diagnostic(d, i, "Unclosed URL");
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
    if (j - i < 4 || s[j - 1] != '/' || s[j - 2] != '*')
      diagnostic(d, i, "Unclosed comment");
    return j;
  }
  if (s[i] == '\'' || s[i] == '"') {
    size_t j = css_scan_string(u, n, i), k = j - 1;
    while (k > i && s[k - 1] == '\\')
      k--;
    if (j == i + 1 || s[j - 1] != s[i] || (j - 1 - k) % 2)
      diagnostic(d, i, "Unclosed string");
    return j;
  }
  return i;
}
static void compact(Sheet *d, size_t a, size_t e, bool value, bool keys) {
  const char *s = d->s;
  Buffer *b = &d->out;
  size_t depth = 0;
  bool space = false;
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
      if ((d->flags & 1) && i + 2 < e && s[i + 2] == '!')
        append(b, s + i, j - i);
      else if (prev && j < e && css_is_ident_cont(prev) &&
               css_is_ident_cont(s[j]))
        put(b, "/**/");
      else if (prev && css_is_ident_cont(prev) && j < e && s[j] == '(')
        space = true;
      i = j;
      continue;
    }
    if (space && prev && !strchr("(:,", prev) && !strchr("),", c) &&
        (value || depth || (!strchr(">~+", prev) && !strchr(">~+", c))))
      put(b, " ");
    space = false;
    if (j > i) {
      append(b, s + i, j - i);
      prev = c == '\\' ? 'x' : s[j - 1];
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
      if (j == e || !css_is_ident_cont(s[j])) {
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
    if (s[a] == '}') {
      d->pos++;
      if (level)
        return;
      diagnostic(d, a, "Unexpected }");
      continue;
    }
    if (s[a] == ';') {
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
    size_t braces = 0;
    size_t i = a, colon = n, depth = 0;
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
      if (c == '(' || c == '[')
        depth++;
      else if (c == ')' || c == ']') {
        if (depth)
          depth--;
        else
          diagnostic(d, i, "Unexpected closing delimiter");
      } else if (custom && colon < i && c == '{')
        braces++;
      else if (braces && c == '}')
        braces--;
      else if (!depth && !braces) {
        if (strchr("{};", c))
          break;
        if (c == ':' && colon == n)
          colon = i;
      }
      i++;
    }
    if (depth || braces)
      diagnostic(d, i, "Unclosed delimiter");
    bool block = i < n && s[i] == '{', at = s[a] == '@', decl = !at && !block;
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
        size_t start = a;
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
  if (d.errors.failed)
    d.out.failed = true;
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
  return finish(&d.out);
}

typedef struct {
  char *(*reader)(void *, const char *);
  void *ctx;
  const char *base, *stack[128];
  Buffer out;
  bool conditional, prior_rule;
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
  put(&rel, abs + common);
  free(abs);
  return finish(&rel);
}

static bool expand(Graph *g, const char *file, size_t depth) {
  if (depth >= 128)
    return false;
  for (size_t k = 0; k < depth; k++)
    if (!strcmp(g->stack[k], file))
      return false;
  g->stack[depth] = file;
  char *s = g->reader(g->ctx, file);
  if (!s)
    return false;
  size_t n = strlen(s), last = 0;
  Sheet d = {.s = s, .n = n};
  Buffer *b = &g->out;
  const uint8_t *u = (const uint8_t *)s;
  bool ok = true;
  for (size_t i = 0; i < n;) {
    size_t j = atom(&d, i, false);
    if (j > i) {
      if (s[i] != '/') g->prior_rule = true;
      i = j;
      continue;
    }
    size_t token = i;
    bool imp = s[i] == '@' && matches(s + i, n - i, "@import") &&
               (i + 7 == n || !css_is_ident_cont(s[i + 7]));
    size_t p = imp ? css_skip_ws(u, n, i + 7) : i;
    if (!imp && !css_is_space(s[i])) g->prior_rule = true;
    while (imp && n - p >= 2 && s[p] == '/' && s[p + 1] == '*')
      p = css_skip_ws(u, n, css_scan_comment(u, n, p));
    bool url = p < n && (s[p] == 'u' || s[p] == 'U') &&
               matches(s + p, n - p, "url(") &&
               (imp || !i || !css_is_ident_cont(s[i - 1]));
    if (url)
      p = css_skip_ws(u, n, p + 4);
    bool quote = p < n && (s[p] == '"' || s[p] == '\'');
    if (imp && !url && !quote) { ok = false; break; }
    if (!url && !quote) {
      // Neither url() nor @import can start inside an identifier.
      i = css_is_ident_cont(s[i]) ? css_scan_ident(u, n, i + 1) : i + 1;
      continue;
    }
    size_t start = p + quote, end = start, after;
    if (quote) {
      after = css_scan_string(u, n, p);
      if (after <= start || s[after - 1] != s[p]) {
        if (imp) ok = false;
        break;
      }
      end = after - 1;
    } else {
      while (end < n && s[end] != ')' && !css_is_space(s[end])) {
        if (s[end] == '\\' && end + 1 < n)
          end++;
        end++;
      }
      after = end;
    }
    if (url) {
      after = css_skip_ws(u, n, after);
      if (after == n || s[after] != ')') {
        if (imp) { ok = false; break; }
        i = after;
        continue;
      }
      after++;
    }
    if (imp && start == end) { ok = false; break; }
    i = after;
    size_t media = after;
    if (imp) {
      while (i < n && s[i] != ';') {
        size_t next = atom(&d, i, true);
        if (media == i && css_is_space(s[i])) media++;
        else if (media == i && next > i && s[i] == '/') media = next;
        i = next > i ? next : i + 1;
      }
    }
    size_t suffix = start;
    while (suffix < end && s[suffix] != '?' && s[suffix] != '#') suffix++;
    if (suffix == start || s[start] == '/' || memchr(s + start, ':', suffix - start)) {
      if (imp) {
        if (g->conditional || g->prior_rule) { ok = false; break; }
        append(b, s + last, i - last);
        put(b, ";");
        if (i < n) i++;
        last = i;
      }
      continue;
    }
    if (imp && ((matches(s + media, i - media, "layer") &&
                 (i - media == 5 || !css_is_ident_cont(s[media + 5]))) ||
                matches(s + media, i - media, "supports("))) {
      ok = false;
      break;
    }
    char *path = resolve_path(file, s + start, suffix - start, imp ? NULL : g->base);
    if (!path) {
      ok = false;
      break;
    }
    if (imp) {
      append(b, s + last, token - last);
      if (media < i) {
        g->prior_rule = true;
        put(b, "@media ");
        append(b, s + media, i - media);
        put(b, "{");
      }
      bool conditional = g->conditional;
      g->conditional |= media < i;
      ok = expand(g, path, depth + 1);
      g->conditional = conditional;
      if (media < i)
        put(b, "}");
      if (i < n)
        i++;
      last = i;
    } else {
      append(b, s + last, start - last);
      bool wrap = !quote && strpbrk(path, " \t\r\n\f()'\"");
      char delimiter = quote ? s[p] : '"';
      if (wrap) put(b, "\"");
      for (const char *q = path; *q; q++) {
        if (*q == '\\' && q[1]) {
          append(b, q++, 2);
          continue;
        }
        if (*q == delimiter && (quote || wrap)) put(b, "\\");
        append(b, q, 1);
      }
      append(b, s + suffix, end - suffix);
      if (wrap) put(b, "\"");
      last = end;
    }
    free(path);
    if (!ok)
      break;
  }
  if (ok)
    append(b, s + last, n - last);
  free(s);
  return ok && !b->failed;
}

char *tmt_css_bundle(char *entry, char *(*reader)(void *, const char *),
                     void *ctx, const char *base, int flags) {
  Graph g = {.reader = reader, .ctx = ctx, .base = base};
  for (;;) {
    char *next = strchr(entry, '\n');
    if (next) *next = 0;
    if (!expand(&g, entry, 0)) {
      free(g.out.p);
      return NULL;
    }
    if (!next) break;
    entry = next + 1;
    if (flags < 0) put(&g.out, "\n");
  }
  char *result = finish(&g.out);
  if (!result || flags < 0)
    return result;
  char *small = tmt_css_minify(result, g.out.n, flags);
  free(result);
  return small;
}
