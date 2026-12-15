#include "check.h"
#include "utf8.h"
#include "../../../native/compiler/generated/Custard.h"
#include <ctype.h>

typedef struct Name Name;
struct Name {
  Name *next;
  size_t size;
  char text[];
};
typedef struct {
  Module *m;
  TmtPulseMemory_tape tape;
  unsigned pos, line, column;
  Name *names[512];
} Lexer;

static const char *intern(Lexer *l, const char *s, size_t n) {
  uint32_t h = 2166136261u;
  for (size_t i = 0; i < n; i++)
    h = (h ^ (uint8_t)s[i]) * 16777619u;
  Name **slot = &l->names[h % 512];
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
      l->column += n == 4 ? 2 : 1;
    l->pos += (unsigned)n;
  }
}
static bool regex_position(Token *prev) {
  if (!prev)
    return true;
  const char *s = prev->text;
  return eq(s, "return") || eq(s, "throw") || eq(s, "case") ||
         (prev->kind == SYMBOL && !prev->child && !eq(s, "++") && !eq(s, "--"));
}
static Token *tree(Lexer *l, char close, unsigned depth) {
  Module *m = l->m;
  Token *head = NULL, **tail = &head, *prev = NULL;
  const char *s = m->source;
  if (depth > 128)
    m->syntax_error = true;
  while (!m->syntax_error && l->pos < m->size) {
    TmtPulseParser_cursor trivia = TmtPulseParser_trivia(l->tape, l->pos);
    if (!trivia.ok || trivia.at > m->size) {
      m->syntax_error = true;
      break;
    }
    advance(l, trivia.at);
    if (l->pos >= m->size)
      break;
    unsigned start = l->pos, at = start + 1;
    unsigned char c = s[start];
    if (strchr(")]}", c)) {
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
    if (isalpha(c) || c == '_' || c == '$' || c >= 128) {
      t->kind = WORD;
      while (isalnum((unsigned char)s[at]) || s[at] == '_' || s[at] == '$' || (unsigned char)s[at] >= 128)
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
      while (at < m->size && s[at] != c) {
        if (s[at] == '\\' && at + 1 < m->size)
          at++;
        at++;
      }
      if (at == m->size)
        m->syntax_error = true;
      else
        at++;
    } else if (c == '/' && regex_position(prev)) {
      TmtPulseParser_cursor end = TmtPulseParser_regex_end(l->tape, at);
      if (!end.ok || end.at > m->size)
        m->syntax_error = true;
      else {
        t->kind = REGEX;
        at = end.at;
      }
    } else {
      static const char *const ops[] = {"===",
                                        "!==",
                                        "...",
                                        "&&=",
                                        "||=",
                                        "?"
                                        "?=",
                                        "=>",
                                        "==",
                                        "!=",
                                        "<=",
                                        ">=",
                                        "?.",
                                        "??",
                                        "&&",
                                        "||",
                                        "++",
                                        "--",
                                        "+=",
                                        "-=",
                                        "*=",
                                        "/=",
                                        "**",
                                        NULL};
      for (int i = 0; ops[i]; i++)
        if (!strncmp(s + start, ops[i], strlen(ops[i]))) {
          at = start + (unsigned)strlen(ops[i]);
          break;
        }
    }
    t->text = intern(l, s + start, at - start);
    advance(l, at);
    if (c == '(' || c == '[' || c == '{')
      t->child = tree(l, c == '(' ? ')' : c == '[' ? ']' : '}', depth + 1);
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

void parse(Module *m) {
  Arena scratch = {0};
  Lexer l = {.m = m,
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
    l.pos = TmtPulseParser_source_start(l.tape);
    m->tokens = tree(&l, 0, 0);
    if (!m->syntax_error) {
      TmtPulseParser_parser_state state = TmtPulseParser_parse_candidates(l.tape, m->tsx, true);
      if (state.status != 0)
        m->unsupported = true;
    }
  }
  release(&scratch);
}
