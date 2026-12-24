#include "check.h"
#include "utf8.h"
#include "compiler/generated/Custard.h"
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>

typedef struct Name Name;
struct Name {
  Name *next;
  size_t size;
  char text[];
};
typedef struct {
  Module *m;
  Arena *scratch;
  char *view;
  TmtPulseMemory_tape tape;
  unsigned pos, line, column;
  bool directives, sites;
  Directive *last_directive, *pending;
  Name *names[512];
} Lexer;

static uint32_t intern_hash_bucket(_array const uint8_t *s, size_t n)
  _requires(s._length == n)
  _ensures(return < 512u)
{
  uint32_t h = 2166136261u;
  size_t i = 0;
  while (i < n)
    _invariant(i <= n && s._length == n)
    _decreases(n - i)
  {
    h = (h ^ (uint32_t)s[i]) * 16777619u;
    i++;
  }
  return h % 512u;
}

static const char *intern(Lexer *l, const char *s, size_t n) {
  Name **slot = &l->names[intern_hash_bucket((const uint8_t *)s, n)];
  for (Name *p = *slot; p; p = p->next)
    if (p->size == n && !memcmp(p->text, s, n))
      return p->text;
  Name *p = alloc_zero(&l->m->arena, sizeof(Name) + n + 1);
  p->size = n;
  memcpy(p->text, s, n);
  p->next = *slot;
  *slot = p;
  return p->text;
}

static uint32_t utf8_col_width(size_t utf8_len)
  _ensures(return == 1u || return == 2u)
  _ensures(utf8_len == 4 ==> return == 2u)
  _ensures(utf8_len != 4 ==> return == 1u)
{
  return utf8_len == 4 ? 2u : 1u;
}

static void advance(Lexer *l, unsigned end) {
  const uint8_t *s = l->tape.source;
  while (l->pos < end) {
    size_t n = tmt_utf8_step(s, l->tape.size, l->pos);
    if (!n) {
      l->m->syntax_error = true;
      l->pos = l->tape.size;
      return;
    }
    if (s[l->pos] == '\r' || s[l->pos] == '\n' ||
        TmtPulseScan_unicode_line_separator(l->tape.source, l->tape.size, l->pos)) {
      if (s[l->pos] != '\n' || !l->pos || s[l->pos - 1] != '\r')
        l->line++;
      l->column = 1;
    } else
      l->column += utf8_col_width(n);
    l->pos += (unsigned)n;
  }
}

static bool is_line_break_byte(uint8_t c)
  _ensures(return == (c == 10 || c == 13))
{
  return c == '\n' || c == '\r';
}

static bool is_unicode_prop_char(uint8_t c)
  _ensures(return == ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) ||
                      (c >= 48 && c <= 57) || c == 95))
{
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
         (c >= '0' && c <= '9') || c == '_';
}

static size_t scan_unicode_prop_end(_array const uint8_t *s, size_t len, size_t at)
  _requires(s._length == len && at <= len)
  _ensures(at <= return && return <= len)
  _ensures(return < len ==> !((s[return] >= 65 && s[return] <= 90) ||
                              (s[return] >= 97 && s[return] <= 122) ||
                              (s[return] >= 48 && s[return] <= 57) || s[return] == 95))
{
  size_t i = at;
  while (i < len && is_unicode_prop_char(s[i]))
    _invariant(at <= i && i <= len && s._length == len)
    _decreases(len - i)
  {
    i++;
  }
  return i;
}
/* A property escape is a single regex atom. Validate the property name
   before retrying the compiler recognizer on a same-length literal view. */
static TmtPulseParser_cursor unicode_regex(Lexer *l, unsigned at) {
  /* General_Categoryの値（短い名前と長い名前）。ここまではgc=の右辺にも書ける。 */
  static const char *const properties[] = {
    "L", "LC", "Lu", "Ll", "Lt", "Lm", "Lo", "M", "Mn", "Mc", "Me", "N", "Nd", "Nl", "No",
    "P", "Pc", "Pd", "Ps", "Pe", "Pi", "Pf", "Po", "S", "Sm", "Sc", "Sk", "So", "Z", "Zs", "Zl", "Zp",
    "C", "Cc", "Cf", "Cs", "Co", "Cn",
    "Letter", "Cased_Letter", "Uppercase_Letter", "Lowercase_Letter", "Titlecase_Letter", "Modifier_Letter", "Other_Letter",
    "Mark", "Combining_Mark", "Nonspacing_Mark", "Spacing_Mark", "Enclosing_Mark",
    "Number", "Decimal_Number", "digit", "Letter_Number", "Other_Number",
    "Punctuation", "punct", "Connector_Punctuation", "Dash_Punctuation", "Open_Punctuation", "Close_Punctuation",
    "Initial_Punctuation", "Final_Punctuation", "Other_Punctuation",
    "Symbol", "Math_Symbol", "Currency_Symbol", "Modifier_Symbol", "Other_Symbol",
    "Separator", "Space_Separator", "Line_Separator", "Paragraph_Separator",
    "Other", "Control", "cntrl", "Format", "Surrogate", "Private_Use", "Unassigned",
    /* 真偽値のプロパティ。 */
    "ASCII", "ASCII_Hex_Digit", "AHex", "Alphabetic", "Alpha", "Any", "Assigned", "Lowercase", "Lower", "Uppercase", "Upper",
    "White_Space", "space", "ID_Start", "IDS", "ID_Continue", "IDC", "XID_Start", "XIDS", "XID_Continue", "XIDC", "Math", "Dash",
    "Hex_Digit", "Hex", "Ideographic", "Ideo",
    "Emoji", "EPres", "Emoji_Presentation", "EMod", "Emoji_Modifier", "EBase", "Emoji_Modifier_Base", "EComp", "Emoji_Component",
    "Extended_Pictographic", "ExtPict", NULL
  };
  enum { CATEGORIES = 80 };
  const char *s = l->m->source;
  TmtPulseParser_cursor failed = {0};
  bool changed = false, in_class = false;
  if (!l->view) {
    l->view = alloc_zero(l->scratch, l->m->size + 1);
    memcpy(l->view, s, l->m->size);
  }
  unsigned i = at;
  for (; i < l->m->size && !is_line_break_byte((uint8_t)s[i]); i++) {
    if (s[i] == '/' && !in_class)
      break;
    if (s[i] == '[')
      in_class = true;
    if (s[i] == ']')
      in_class = false;
    if (s[i] != '\\')
      continue;
    unsigned start = i++;
    if ((s[i] != 'p' && s[i] != 'P') || s[i + 1] != '{')
      continue;
    unsigned name = i + 2;
    i = (unsigned)scan_unicode_prop_end((const uint8_t *)s, l->m->size, name);
    bool category = s[i] == '=';
    if (category) {
      if (strncmp(s + name, "gc=", 3) && strncmp(s + name, "General_Category=", 17))
        return failed;
      name = i + 1;
      i = (unsigned)scan_unicode_prop_end((const uint8_t *)s, l->m->size, name);
    }
    if (s[i] != '}' || (in_class && (s[start - 1] == '-' || s[i + 1] == '-')))
      return failed;
    unsigned p = 0;
    while (properties[p] && (strlen(properties[p]) != i - name || strncmp(properties[p], s + name, i - name)))
      p++;
    if (!properties[p] || (category && p >= CATEGORIES))
      return failed;
    memset(l->view + start, 'x', i - start + 1);
    changed = true;
  }
  if (!changed || i >= l->m->size || s[i] != '/')
    return failed;
  TmtPulseMemory_tape tape = l->tape;
  tape.source = (uint8_t *)l->view;
  TmtPulseParser_cursor result = TmtPulseParser_regex_end(tape, at);
  if (!result.ok || result.at <= i || result.at > l->m->size || !memchr(s + i, 'u', result.at - i))
    return failed;
  return result;
}

static bool regex_position(Token *prev, Token *prev2) {
  if (!prev)
    return true;
  const char *s = prev->text;
  if (!(prev2 && (eq(prev2->text, ".") || eq(prev2->text, "?."))) &&
      (eq(s, "return") || eq(s, "throw") || eq(s, "case") || eq(s, "void") || eq(s, "typeof") ||
       eq(s, "delete") || eq(s, "await") || eq(s, "yield") || eq(s, "in") ||
       eq(s, "instanceof") || eq(s, "new") || eq(s, "else") || eq(s, "do") || eq(s, "export") ||
       eq(s, "default")))
    return true;
  if (prev->kind == SYMBOL && prev->child && eq(s, "(") && prev2 &&
      (eq(prev2->text, "if") || eq(prev2->text, "while") || eq(prev2->text, "with") || eq(prev2->text, "for")))
    return true;
  return prev->kind == SYMBOL && !prev->child && !eq(s, "++") && !eq(s, "--");
}
static Token *tree(Lexer *l, char close, unsigned depth);

static bool is_ascii_space(uint8_t c)
  _ensures(return == (c == 32u || (c >= 9u && c <= 13u)))
{
  return c == ' ' || (c >= '\t' && c <= '\r');
}

static size_t skip_ascii_space(_array const uint8_t *s, size_t len, size_t at)
  _requires(s._length == len && at <= len)
  _ensures(at <= return && return <= len)
  _ensures(return < len ==> !(s[return] == 32u || (s[return] >= 9u && s[return] <= 13u)))
{
  size_t i = at;
  while (i < len && is_ascii_space(s[i]))
    _invariant(at <= i && i <= len && s._length == len)
    _decreases(len - i)
  {
    i++;
  }
  return i;
}

/* Keep JSX text out of the JS lexer. The compiler still validates the full
   source. Embedded expressions are ordinary token trees in source order. */
static bool jsx_start(Lexer *l, Token *prev, Token *prev2) {
  if (!l->m->tsx || !regex_position(prev, prev2))
    return false;
  const char *s = l->m->source;
  unsigned at = l->pos + 1;
  if (s[at] == '>')
    return true;
  unsigned name = TmtPulseParser_jsx_name_end(l->tape, at, l->tape.size);
  if (name <= at || name >= l->m->size)
    return false;
  name = (unsigned)skip_ascii_space((const uint8_t *)s, l->m->size, name);
  /* In TSX, generic arrows require a comma, constraint or default. */
  return s[name] != ',' && s[name] != '=' &&
         (strncmp(s + name, "extends", 7) || !is_ascii_space((uint8_t)s[name + 7]));
}

static bool is_jsx_name_char(uint8_t c)
  _ensures(return == ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) ||
                      (c >= 48 && c <= 57) || c == 95 || c == 46 ||
                      c == 58 || c == 36 || c == 45))
{
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
         (c >= '0' && c <= '9') || c == '_' || c == '.' ||
         c == ':' || c == '$' || c == '-';
}

static size_t scan_jsx_name_end(_array const uint8_t *s, size_t len, size_t at)
  _requires(s._length == len && at <= len)
  _ensures(at <= return && return <= len)
{
  size_t i = at;
  while (i < len && is_jsx_name_char(s[i]))
    _invariant(at <= i && i <= len && s._length == len)
    _decreases(len - i)
  {
    i++;
  }
  return i;
}

static bool nesting_depth_exceeded(unsigned depth)
  _ensures(return == (depth > 128u))
{
  return depth > 128u;
}

static size_t scan_jsx_attr_quote_end(_array const uint8_t *s, size_t len, size_t at, uint8_t quote)
  _requires(s._length == len && at <= len)
  _ensures(at <= return && return <= len)
  _ensures(return < len ==> s[return] == quote)
{
  size_t i = at;
  while (i < len && s[i] != quote)
    _invariant(at <= i && i <= len && s._length == len)
    _decreases(len - i)
  {
    i++;
  }
  return i;
}

static bool jsx_element(Lexer *l, Token ***parts, unsigned depth) {
  Module *m = l->m;
  const char *s = m->source;
  if (nesting_depth_exceeded(depth))
    return false;
  unsigned name = l->pos + 1;
  unsigned at = (unsigned)scan_jsx_name_end((const uint8_t *)s, m->size, name);
  unsigned len = at - name;
  if (!len && s[at] != '>')
    return false;
  bool tag = true;
  while (!m->syntax_error && at < m->size) {
    char ch = s[at++];
    if (ch == '{') {
      Token *part = NEW(&m->arena, Token);
      **parts = part;
      *parts = &part->next;
      part->start = at - 1;
      advance(l, at);
      part->child = tree(l, '}', depth + 1);
      at = l->pos;
    } else if (tag) {
      if (ch == '"' || ch == '\'') {
        at = (unsigned)scan_jsx_attr_quote_end((const uint8_t *)s, m->size, at, (uint8_t)ch);
        if (at == m->size)
          return false;
        at++;
      } else if (ch == '>') {
        if (s[at - 2] == '/') {
          advance(l, at);
          return true;
        }
        tag = false;
      } else if (ch == '<')
        return false;
    } else if (ch == '<') {
      if (s[at] == '/') {
        at++;
        if (at + len >= m->size || memcmp(s + name, s + at, len))
          return false;
        at += len;
        at = (unsigned)skip_ascii_space((const uint8_t *)s, m->size, at);
        if (s[at] != '>')
          return false;
        advance(l, at + 1);
        return true;
      }
      advance(l, at - 1);
      if (!jsx_element(l, parts, depth + 1))
        return false;
      at = l->pos;
    }
  }
  return false;
}

static size_t skip_hspace(_array const uint8_t *s, size_t len, size_t at)
  _requires(s._length == len && at <= len)
  _ensures(at <= return && return <= len)
  _ensures(return < len ==> (s[return] != 32 && s[return] != 9))
{
  size_t i = at;
  while (i < len && (s[i] == ' ' || s[i] == '\t'))
    _invariant(at <= i && i <= len && s._length == len)
    _decreases(len - i)
  {
    i++;
  }
  return i;
}

static bool is_comment_start(_array const uint8_t *s, size_t end, size_t at)
  _requires(s._length == end)
  _ensures(return ==> (at < end && end - at >= 2 && s[at] == 47 && (s[at + 1] == 47 || s[at + 1] == 42)))
  _ensures((at >= end || end - at < 2) ==> !return)
{
  return at < end && end - at >= 2 && s[at] == '/' && (s[at + 1] == '/' || s[at + 1] == '*');
}

static bool is_block_comment_close(_array const uint8_t *s, size_t end, size_t at)
  _requires(s._length == end)
  _ensures(return ==> (at < end && end - at >= 2 && s[at] == 42 && s[at + 1] == 47))
  _ensures((at >= end || end - at < 2) ==> !return)
{
  return at < end && end - at >= 2 && s[at] == '*' && s[at + 1] == '/';
}

static bool is_ts_directive_head(_array const uint8_t *s, size_t len, size_t at)
  _requires(s._length == len && at <= len)
  _ensures(return == (len - at >= 4u && s[at] == 64u && s[at + 1] == 116u && s[at + 2] == 115u && s[at + 3] == 45u))
{
  return len - at >= 4u && s[at] == '@' && s[at + 1] == 't' && s[at + 2] == 's' && s[at + 3] == '-';
}

/* Scan only parser-confirmed trivia. A later directive wins over an
   earlier one, and only blank lines and line comments can intervene. */
static void directive_trivia(Lexer *l, unsigned end) {
  Module *m = l->m;
  const char *s = m->source;

  while (l->pos < end && !m->syntax_error) {
    unsigned start = l->pos;
    if (!is_comment_start((const uint8_t *)s, end, start)) {
      advance(l, start + 1);
      continue;
    }
    bool block = s[start + 1] == '*';
    Token at = {.start = start, .line = l->line, .column = l->column};
    unsigned body = start + 2;
    if (block) {
      if (l->pending && l->line > l->pending->at.line)
        l->pending = NULL;
      advance(l, body);
      while (l->pos < end && !is_block_comment_close((const uint8_t *)s, end, l->pos)) {
        advance(l, l->pos + 1);
        if (l->column == 1)
          body = l->pos;
      }
      if (l->pos + 2 > end) {
        m->syntax_error = true;
        return;
      }
      if (l->line != at.line)
        at = (Token){.start = body, .line = l->line, .column = 1};
      advance(l, l->pos + 2);
    } else {
      if (body < end && s[body] == '/')
        body++;
      while (l->pos < end && l->line == at.line && !is_line_break_byte((uint8_t)s[l->pos]))
        advance(l, l->pos + 1);
      if (l->line != at.line)
        m->unsupported = true;
    }
    body = (unsigned)skip_hspace((const uint8_t *)s, l->pos, body);
    if (block && body < l->pos && s[body] == '*') {
      body++;
      body = (unsigned)skip_hspace((const uint8_t *)s, l->pos, body);
    }
    bool expect = false;
    bool ignore = false;
    if (is_ts_directive_head((const uint8_t *)s, m->size, body)) {
      expect = !strncmp(s + body, "@ts-expect-error", 16);
      ignore = !expect && !strncmp(s + body, "@ts-ignore", 10);
    }
    if (expect || ignore) {
      Directive *d = l->last_directive;
      if (!d || d->at.line != at.line) {
        d = NEW(&m->arena, Directive);
        if (l->last_directive)
          l->last_directive->next = d;
        else
          m->directives = d;
        l->last_directive = d;
      }
      *d = (Directive){.at = at, .expect = expect};
      l->pending = d;
    }
  }
  if (l->pending && end < m->size && l->line > l->pending->at.line) {
    l->pending->target = l->line;
    l->pending = NULL;
  }
}

static bool is_close_delim(uint8_t c)
  _ensures(return == (c == 41 || c == 93 || c == 125))
{
  return c == ')' || c == ']' || c == '}';
}

static uint8_t matching_close_delim(uint8_t c)
  _ensures(c == 40 ==> return == 41)
  _ensures(c == 91 ==> return == 93)
  _ensures(c == 123 ==> return == 125)
  _ensures((c != 40 && c != 91 && c != 123) ==> return == 0)
{
  if (c == '(') return ')';
  if (c == '[') return ']';
  if (c == '{') return '}';
  return 0;
}

static bool is_ascii_ident_start(uint8_t c)
  _ensures(return == ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95 || c == 36))
{
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_' || c == '$';
}

static bool is_ascii_ident_cont(uint8_t c)
  _ensures(return == ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) ||
                      (c >= 48 && c <= 57) || c == 95 || c == 36))
{
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
         (c >= '0' && c <= '9') || c == '_' || c == '$';
}

static bool is_template_subst_start(_array const uint8_t *s, size_t len, size_t at)
  _requires(s._length == len)
  _ensures(return == (at < len && len - at >= 2u && s[at] == 36u && s[at + 1] == 123u))
{
  return at < len && len - at >= 2u && s[at] == '$' && s[at + 1] == '{';
}

static size_t match_js_op_len(_array const uint8_t *s, size_t len, size_t at)
  _requires(s._length == len && at < len)
  _ensures(return >= 1u && return <= 4u && return <= len - at)
  _ensures(return == 4u ==> (len - at >= 4u && s[at] == 62u && s[at + 1] == 62u && s[at + 2] == 62u && s[at + 3] == 61u))
  _ensures(len - at == 1u ==> return == 1u)
{
  size_t rem = len - at;
  if (rem < 2u)
    return 1u;
  uint8_t c0 = s[at];
  uint8_t c1 = s[at + 1];
  if (rem >= 4u && c0 == '>' && c1 == '>' && s[at + 2] == '>' && s[at + 3] == '=')
    return 4u;
  if (rem >= 3u) {
    uint8_t c2 = s[at + 2];
    if (c2 == '=' && c0 == c1) {
      if (c0 == '>' || c0 == '<' || c0 == '*' || c0 == '=' || c0 == '&' || c0 == '|' || c0 == '?')
        return 3u;
    }
    if (c0 == '!' && c1 == '=' && c2 == '=')
      return 3u;
    if (c0 == '.' && c1 == '.' && c2 == '.')
      return 3u;
  }
  if (c1 == '=') {
    if (c0 == '%' || c0 == '&' || c0 == '|' || c0 == '^' || c0 == '=' || c0 == '!' ||
        c0 == '<' || c0 == '>' || c0 == '+' || c0 == '-' || c0 == '*' || c0 == '/')
      return 2u;
  }
  if (c0 == c1) {
    if (c0 == '?' || c0 == '&' || c0 == '|' || c0 == '+' || c0 == '-' || c0 == '*')
      return 2u;
  }
  if ((c0 == '=' && c1 == '>') || (c0 == '?' && c1 == '.'))
    return 2u;
  return 1u;
}

static Token *tree(Lexer *l, char close, unsigned depth) {
  Module *m = l->m;
  Token *head = NULL, **tail = &head, *prev = NULL, *prev2 = NULL;
  const char *s = m->source;
  if (nesting_depth_exceeded(depth))
    m->syntax_error = true;
  while (!m->syntax_error && l->pos < m->size) {
    TmtPulseParser_cursor trivia = TmtPulseParser_trivia(l->tape, l->pos);
    if (!trivia.ok || trivia.at > m->size) {
      m->syntax_error = true;
      break;
    }
    if (l->directives)
      directive_trivia(l, trivia.at);
    else
      advance(l, trivia.at);
    if (l->pos >= m->size)
      break;
    unsigned start = l->pos, at = start + 1;
    unsigned char c = s[start];
    if (is_close_delim(c)) {
      if (c != close)
        m->syntax_error = true;
      advance(l, at);
      close = 0;
      break;
    }
    Token *t = NEW(&m->arena, Token);
    t->start = start;
    t->line = l->line;
    t->column = l->column;
    t->kind = SYMBOL;
    *tail = t;
    tail = &t->next;
    if (c == '<' && jsx_start(l, prev, prev2)) {
      Token **parts = &t->parts;
      if (!jsx_element(l, &parts, depth + 1)) {
        m->syntax_error = true;
        break;
      }
      t->kind = JSX;
      t->text = "<jsx>";
      prev2 = prev;
      prev = t;
      continue;
    }
    if (is_ascii_ident_start(c) || (c == '#' && is_ascii_ident_start((unsigned char)s[at])) ||
        (c >= 128 && !TmtPulseScan_unicode_line_separator(l->tape.source, l->tape.size, start))) {
      t->kind = WORD;
      while (at < m->size && (is_ascii_ident_cont((unsigned char)s[at]) ||
             ((unsigned char)s[at] >= 128 && !TmtPulseScan_unicode_line_separator(l->tape.source, l->tape.size, at))))
        at++;
    } else if (isdigit(c)) {
      t->kind = NUMBER;
      TmtPulseParser_cursor number = TmtPulseParser_number_end(l->tape, start);
      if (!number.ok || number.at <= start || number.at > m->size)
        m->syntax_error = true;
      else
        at = number.at;
    } else if (c == '"' || c == '\'' || c == '`') {
      t->kind = c == '`' ? TEMPLATE : STRING;
      Token **part = &t->parts;
      while (at < m->size && s[at] != c && !m->syntax_error) {
        if (c == '`' && is_template_subst_start((const uint8_t *)s, m->size, at)) {
          *part = NEW(&m->arena, Token);
          (*part)->start = at;
          advance(l, at + 2);
          (*part)->child = tree(l, '}', depth + 1);
          part = &(*part)->next;
          at = l->pos;
          continue;
        }
        if (s[at] == '\\' && at + 1 < m->size)
          at++;
        at++;
      }
      if (at == m->size)
        m->syntax_error = true;
      else
        at++;
    } else if (c == '/' && regex_position(prev, prev2)) {
      TmtPulseParser_cursor end = TmtPulseParser_regex_end(l->tape, at);
      if (!end.ok)
        end = unicode_regex(l, at);
      if (!end.ok || end.at > m->size)
        m->syntax_error = true;
      else {
        t->kind = REGEX;
        at = end.at;
      }
    } else {
      at = start + (unsigned)match_js_op_len((const uint8_t *)s, m->size, start);
    }
    t->text = intern(l, s + start, at - start);
    advance(l, at);
    if (l->sites && (t->kind == WORD || t->kind == SYMBOL) && !(prev && (eq(prev->text, ".") || eq(prev->text, "?."))) &&
        (eq(t->text, "await") || eq(t->text, "if") || eq(t->text, "while") || eq(t->text, "for") ||
         eq(t->text, "switch") || eq(t->text, "?") || eq(t->text, "!") || eq(t->text, "&&") ||
         eq(t->text, "||") || eq(t->text, "??") || eq(t->text, "?.") || eq(t->text, "..."))) {
      TokenRef *site = NEW(&m->arena, TokenRef);
      *site = (TokenRef){t, m->sites};
      m->sites = site;
    }
    uint8_t close_delim = matching_close_delim(c);
    if (close_delim)
      t->child = tree(l, (char)close_delim, depth + 1);
    prev2 = prev;
    prev = t;
  }
  if (close)
    m->syntax_error = true;
  Token *end = NEW(&m->arena, Token);
  *tail = end;
  end->kind = END;
  end->text = "";
  end->start = l->pos;
  end->line = l->line;
  end->column = l->column;
  end->next = end;
  return head;
}

static bool is_latin_key_2byte(uint8_t b0, uint8_t b1)
  _ensures(return == ((b0 == 0xc3 && b1 != 0x97 && b1 != 0xb7) || b0 == 0xc4 || b0 == 0xc5))
{
  return (b0 == 0xc3 && b1 != 0x97 && b1 != 0xb7) || b0 == 0xc4 || b0 == 0xc5;
}

/* The recognizer treats contextual "infer" as a keyword and accepts ASCII
   identifiers only. Retry lint syntax on a same-length view. The original
   token tree remains authoritative for scopes, names and locations. */
static bool syntax_view(Token *head, char *view, bool top, TmtPulseMemory_tape tape, bool lint) {
  bool changed = false;
  Token *previous = NULL;
  for (Token *t = head; t->kind != END; previous = t, t = t->next) {
    Token *n = t->next;
    if (top && eq(t->text, "namespace") && n->kind == WORD && eq(n->next->text, "{")) {
      Token *body = n->next;
      Token *end = body->child;
      while (end->kind != END)
        end = end->next;
      /* A namespace permits exported declarations in a nested scope.
         Recognize that scope independently before checking the enclosing
         module. Semantic traversal still visits the original body. */
      TmtPulseMemory_tape inner = tape;
      inner.source = (uint8_t *)view + body->start + 1;
      inner.size = end->start - body->start - 2;
      memset(inner.bindings, 0, 6975 * sizeof(*inner.bindings));
      if (TmtPulseParser_parse_candidates(inner, false, true).status == 0) {
        memset(view + t->start, ' ', end->start - t->start);
        view[t->start] = ';';
        changed = true;
        t = body;
        continue;
      }
    }
    if (top && lint && eq(t->text, "export") && eq(n->text, "default") && eq(n->next->text, "interface")) {
      Token *body = type_delimiter(n->next->next, NULL, "{");
      if (eq(body->text, "{") && body->child) {
        Token *end = body->child;
        while (end->kind != END)
          end = end->next;
        memset(view + t->start, ' ', end->start - t->start);
        view[t->start] = ';';
        changed = true;
        t = body;
        continue;
      }
      memset(view + n->start, ' ', 7);
      changed = true;
    }
    if (lint && t->text[0] == '#' && view[t->start] == '#' && (t->start > 0 || view[t->start + 1] != '!')) {
      view[t->start] = '$';
      changed = true;
    }
    if (lint && t->kind == TEMPLATE && view[t->start] == '`') {
      size_t tlen = strlen(t->text);
      for (size_t k = 1; k + 2 < tlen; k++)
        if (view[t->start + k] == '.' && view[t->start + k + 1] == '#' &&
            (isalpha((unsigned char)view[t->start + k + 2]) || view[t->start + k + 2] == '_')) {
          view[t->start + k + 1] = '$';
          changed = true;
        }
    }
    if (!lint) {
      /* Parse a labelled block as an identifier statement followed by
         the original block. The checker verifies the label separately. */
      if ((!previous || eq(previous->text, ";") || eq(previous->text, "{")) &&
          t->kind == WORD && eq(n->text, ":") && eq(n->next->text, "{")) {
        view[n->start] = ';';
        changed = true;
      }
      if (top && eq(t->text, "export") && eq(n->text, "namespace") && n->next->kind == WORD &&
          eq(n->next->next->text, "{"))
        memset(view + t->start, ' ', 6);
    }
    if (top && eq(t->text, "class") && n->kind == WORD) {
      Token *body = type_delimiter(n->next, NULL, "{");
      if (eq(body->text, "{")) {
        Token *index = body->child;
        if (eq(index->text, "[") && index->child->kind == WORD && eq(index->child->next->text, ":") &&
            eq(index->child->next->next->text, "string") && index->child->next->next->next->kind == END &&
            eq(index->next->text, ":") && eq(index->next->next->text, "unknown") &&
            eq(index->next->next->next->text, ";")) {
          /* Only the non-executable index key differs from a field. */
          memset(view + index->start, ' ', index->next->start - index->start);
          view[index->start] = '_';
          changed = true;
        }
      }
    }
    /* Disambiguate a comparison from type arguments in the parser view only. */
    if (lint && previous && previous->kind == WORD && eq(t->text, "<") && n->kind == WORD && eq(n->next->text, "&&")) {
      view[t->start] = '>';
      changed = true;
    }
    if (lint && top && eq(t->text, "export") && eq(n->text, "namespace"))
      memset(view + t->start, ' ', 6);
    if (eq(t->text, "type") && eq(n->text, "infer") && eq(n->next->text, "<")) {
      view[n->start] = 'I';
      changed = true;
    }
    if (t->kind == WORD && eq(n->text, ":") && (unsigned char)t->text[0] >= 128) {
      /* Latin-1 and Latin Extended-A letters in object keys. */
      const unsigned char *s = (const unsigned char *)t->text;
      if (strlen(t->text) == 2 && is_latin_key_2byte(s[0], s[1])) {
        memset(view + t->start, '_', 2);
        changed = true;
      }
    }
    if (t->child)
      changed |= syntax_view(t->child, view, false, tape, lint);
  }
  return changed;
}

/* Publish the indices with the token tree. Keep import and re-export
   order, including ambiguous names and unresolved edges. */
static TokenRef **index_token(Module *m, TokenRef **slot, Token *t) {
  TokenRef *ref = NEW(&m->arena, TokenRef);
  *ref = (TokenRef){t, *slot};
  *slot = ref;
  return &ref->next;
}

static void index_exports(Module *m, bool lint) {
  Export **star = &m->stars;
  TokenRef **imports = &m->imports, **named = &m->named_exports;
  for (Token *t = m->tokens; t->kind != END; t = t->next) {
    if (eq(t->text, "import"))
      imports = index_token(m, imports, t);
    if (eq(t->text, "interface") || eq(t->text, "type") || eq(t->text, "class") ||
        (!lint && (eq(t->text, "enum") || eq(t->text, "namespace") || eq(t->text, "function"))))
      index_token(m, &m->types[type_bucket(t->next->text)], t);
    if (!eq(t->text, "export"))
      continue;
    Token *n = t->next;
    if (!lint && eq(n->text, "type") && eq(n->next->text, "{"))
      n = n->next;
    if (eq(n->text, "{") && (!lint || eq(n->next->text, "from"))) {
      named = index_token(m, named, t);
      continue;
    }
    Export *entry = NEW(&m->arena, Export);
    if (eq(n->text, "*") && eq(n->next->text, "from")) {
      const char *path = n->next->next->text;
      size_t size = strlen(path);
      for (Edge *edge = m->edges; edge; edge = edge->next)
        if (edge->reexport && size == strlen(edge->spec) + 2 && !strncmp(path + 1, edge->spec, size - 2)) {
          entry->target = edge->target;
          break;
        }
      *star = entry;
      star = &entry->next;
    } else {
      if (eq(n->text, "declare"))
        n = n->next;
      if (eq(n->text, "async") || eq(n->text, "abstract"))
        n = n->next;
      if (!lint && eq(n->text, "const") && eq(n->next->text, "enum"))
        n = n->next;
      entry->name = !lint && eq(n->text, "default") ? "default" : n->next->text;
      entry->next = m->exports;
      m->exports = entry;
    }
  }
}

/* Declaration files have implicit ambient modifiers. Supply them on a
   separate recognizer tape, keeping all original tokens for name resolution. */
static TmtPulseMemory_tape ambient_tape(Lexer *l, Token *head) {
  TmtPulseMemory_tape tape = l->tape;
  char *view = alloc_zero(l->scratch, 2 * tape.size + 1);
  unsigned from = 0, used = 0;
  char *source = alloc_zero(l->scratch, tape.size + 1);
  memcpy(source, tape.source, tape.size);
  Token *function_name = NULL;
  for (Token *t = head; t->kind != END; t = t->next) {
    if (eq(t->text, "class") && t->next->kind == WORD) {
      Token *body = type_delimiter(t->next->next, NULL, "{");
      if (eq(body->text, "{")) {
        /* Optional ambient methods use the same signature grammar as
           required ones. Keep the optional flag on the original tree. */
        for (Token *key = body->child; key->kind != END; key = key->next) {
          Token *mark = key->next;
          if (key->kind == WORD && eq(mark->text, "?") && eq(mark->next->text, "(") &&
              eq(mark->next->next->text, ":"))
            source[mark->start] = ' ';
        }
      }
    }
    if (!eq(t->text, "export"))
      continue;
    Token *kind = t->next;
    if (eq(kind->text, "function"))
      function_name = kind->next;
    if (function_name && eq(kind->text, "namespace") && eq(kind->next->text, function_name->text) &&
        eq(kind->next->next->text, "{")) {
      /* The recognizer has one binding per name. Validate the merged
         namespace separately so both declarations are syntax checked. */
      Token *after = kind->next->next->next;
      TmtPulseMemory_tape part = tape;
      part.source += t->start;
      part.size = after->start - t->start;
      part.capture_types = true;
      memset(part.bindings, 0, 6975 * sizeof(*part.bindings));
      if (TmtPulseParser_parse_candidates(part, false, true).status == 0)
        memset(source + t->start, ' ', part.size);
    }
    if (t == head && eq(kind->text, "as") && eq(kind->next->text, "namespace")) {
      Token *name = kind->next->next;
      if (name->kind == WORD && eq(name->next->text, ";")) {
        memcpy(view, "declare var ", 12);
        used = 12;
        from = name->start;
      }
    } else if (eq(kind->text, "class") || eq(kind->text, "const") ||
               (eq(kind->text, "abstract") && eq(kind->next->text, "class"))) {
      memcpy(view + used, source + from, kind->start - from);
      used += kind->start - from;
      from = kind->start;
      memcpy(view + used, "declare ", 8);
      used += 8;
    }
  }
  memcpy(view + used, source + from, tape.size - from);
  tape.source = (uint8_t *)view;
  tape.size = used + tape.size - from;
  tape.bindings = alloc_zero(l->scratch, 6975 * sizeof(TmtPulseMemory_binding_name));
  tape.capture_types = true;
  return tape;
}

static void scan_module(Module *m, bool lint, bool trivia_only) {
  Arena scratch = {0};
  Lexer l = {.m = m, .scratch = &scratch,
             .sites = lint,
             .line = 1,
             .column = 1,
             .tape = {.source = (uint8_t *)m->source,
                      .size = (uint32_t)m->size,
                      .private_possible = memchr(m->source, '#', m->size) != NULL,
                      .count_only = true,
                      .bindings = alloc_zero(&scratch, 6975 * sizeof(TmtPulseMemory_binding_name))}};
  if (m->size > 1048576)
    m->syntax_error = true;
  if (!m->syntax_error) {
    l.directives = !lint && (strstr(m->source, "@ts-ignore") || strstr(m->source, "@ts-expect-error"));
    l.pos = TmtPulseParser_source_start(l.tape);
    m->tokens = tree(&l, 0, 0);
    if (!m->syntax_error && !trivia_only) {
      index_exports(m, lint);
      if (l.view)
        l.tape.source = (uint8_t *)l.view;
      TmtPulseParser_parser_state state = TmtPulseParser_parse_candidates(l.tape, m->tsx, true);
      if (!lint && m->declaration && state.status != 0) {
        l.tape = ambient_tape(&l, m->tokens);
        state = TmtPulseParser_parse_candidates(l.tape, false, true);
      }
      if (state.status != 0 && (lint || (!m->declaration && (strstr(m->source, "namespace") || strchr(m->source, ':'))))) {
        char *view = alloc_zero(&scratch, m->size + 1);
        memcpy(view, l.tape.source, m->size);
        if (syntax_view(m->tokens, view, true, l.tape, lint)) {
          l.tape.source = (uint8_t *)view;
          l.tape.bindings = alloc_zero(&scratch, 6975 * sizeof(TmtPulseMemory_binding_name));
          state = TmtPulseParser_parse_candidates(l.tape, m->tsx, true);
        }
      }
      if (state.status != 0) {
        static int trace_parse = -1;
        if (trace_parse < 0)
          trace_parse = getenv("PULSEC_C_TRACE_DECLINE") != NULL;
        if (!m->unsupported && trace_parse)
          fprintf(stderr, "PARSE_UNSUP %s <- custard:status=%u\n", m->path, (unsigned)state.status);
        m->unsupported = true;
      }
    }
  }
  release(&scratch);
}

void parse(Module *m, bool lint) {
  scan_module(m, lint, false);
}

#ifndef PULSEC_LINT_ONLY
/* The caller already parsed the complete source with the v2 parser. */
void scan_directives(Module *m) {
  scan_module(m, false, true);
}
#endif

static bool token_is(Token *t, const char *text) {
  return t && eq(t->text, text);
}

Token *type_delimiter(Token *t, Token *end, const char *delimiter) {
  unsigned depth = 0;
  for (; t && t != end && t->kind != END; t = t->next) {
    if (!depth && token_is(t, delimiter))
      break;
    if (token_is(t, "<"))
      depth++;
    if (token_is(t, ">") && depth)
      depth--;
  }
  return t;
}

Token *statement_end(Token *t, Token *end) {
  if ((token_is(t, "return") || token_is(t, "break") || token_is(t, "continue")) && t->next->line > t->line)
    return t->next;
  Token *previous = NULL;
  while (t && t != end && t->kind != END && !token_is(t, ";")) {
    Token *next = t->next;
    unsigned line = t->line;
    if (t->child) {
      Token *tail = t->child;
      while (tail->kind != END)
        tail = tail->next;
      line = tail->line;
    }
    if (next->line > line && previous && token_is(previous, "as") && token_is(t, "const") &&
        (token_is(next, "type") || token_is(next, "interface") || token_is(next, "const")) && next->next->kind == WORD)
      return next;
    previous = t;
    if (next->line > line && (token_is(next, "export") || token_is(next, "declare") || token_is(next, "import") ||
                              (token_is(t, "!") && (token_is(next, "let") || token_is(next, "const"))) ||
                              (token_is(t, "void") && (token_is(next, "type") || token_is(next, "const") ||
                                                     token_is(next, "let") || token_is(next, "var")) &&
                               next->next->kind == WORD)))
      return next;
    if (next->line > line && next->kind == WORD &&
        (t->kind != SYMBOL || t->child || token_is(t, ">") || token_is(t, "++") || token_is(t, "--")) &&
        !token_is(next, "as") && !token_is(next, "satisfies") && !token_is(next, "from") &&
        !token_is(next, "extends") && !token_is(next, "in") && !token_is(next, "instanceof") &&
        !token_is(t, "return") && !token_is(t, "throw") && !token_is(t, "const") && !token_is(t, "let") &&
        !token_is(t, "new") && !token_is(t, "await") && !token_is(t, "void") && !token_is(t, "typeof") &&
        !token_is(t, "keyof") && !token_is(t, "extends") && !token_is(t, "as"))
      return next;
    t = next;
  }
  return t;
}

Token *signature_end(Token *t, Token *end) {
  if (!token_is(t, ":"))
    return t;
  Token *prev = t;
  for (t = t->next; t && t != end && t->kind != END && !token_is(t, ";"); prev = t, t = t->next) {
    if (token_is(t, "{") && !token_is(prev, ":") && !token_is(prev, "=>") && !token_is(prev, "&") &&
        !token_is(prev, "|") && !token_is(prev, "is"))
      return t;
    if (t->line > prev->line && (token_is(t, "export") || token_is(t, "function") || token_is(t, "declare")))
      return t;
    if (token_is(t, "<")) {
      t = type_delimiter(t->next, end, ">");
      if (!token_is(t, ">"))
        return t;
    }
  }
  return t;
}
