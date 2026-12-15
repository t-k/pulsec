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
      Token **part = &t->parts;
      while (at < m->size && s[at] != c && !m->syntax_error) {
        if (c == '`' && s[at] == '$' && s[at + 1] == '{') {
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

/* The recognizer treats contextual "infer" as a keyword and accepts ASCII
   identifiers only. Retry lint syntax on a same-length view. The original
   token tree remains authoritative for scopes, names and locations. */
static bool lint_view(Token *head, char *view, bool top) {
  bool changed = false;
  for (Token *t = head; t->kind != END; t = t->next) {
    Token *n = t->next;
    if (top && eq(t->text, "namespace") && n->kind == WORD && eq(n->next->text, "{")) {
      Token *body = n->next;
      memset(view + t->start, ' ', body->start - t->start);
      for (Token *member = body->child; member->kind != END; member = member->next)
        if (eq(member->text, "export") && eq(member->next->text, "function"))
          memset(view + member->start, ' ', 6);
      changed = true;
    }
    if (top && eq(t->text, "export") && eq(n->text, "namespace"))
      memset(view + t->start, ' ', 6);
    if (eq(t->text, "type") && eq(n->text, "infer") && eq(n->next->text, "<")) {
      view[n->start] = 'I';
      changed = true;
    }
    if (t->kind == WORD && eq(n->text, ":") && (unsigned char)t->text[0] >= 128) {
      /* Latin-1 and Latin Extended-A letters in object keys. */
      const unsigned char *s = (const unsigned char *)t->text;
      if (strlen(t->text) == 2 && ((s[0] == 0xc3 && s[1] != 0x97 && s[1] != 0xb7) || s[0] == 0xc4 || s[0] == 0xc5)) {
        memset(view + t->start, '_', 2);
        changed = true;
      }
    }
    if (t->child)
      changed |= lint_view(t->child, view, false);
  }
  return changed;
}

void parse(Module *m, bool lint) {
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
      if (lint && state.status != 0) {
        char *view = alloc_zero(&scratch, m->size + 1);
        memcpy(view, m->source, m->size);
        if (lint_view(m->tokens, view, true)) {
          l.tape.source = (uint8_t *)view;
          l.tape.bindings = alloc_zero(&scratch, 6975 * sizeof(TmtPulseMemory_binding_name));
          state = TmtPulseParser_parse_candidates(l.tape, m->tsx, true);
        }
      }
      if (state.status != 0)
        m->unsupported = true;
    }
  }
  release(&scratch);
}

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
  while (t && t != end && t->kind != END && !token_is(t, ";")) {
    Token *next = t->next;
    unsigned line = t->line;
    if (t->child) {
      Token *tail = t->child;
      while (tail->kind != END)
        tail = tail->next;
      line = tail->line;
    }
    if (next->line > line && (token_is(next, "export") || token_is(next, "declare") || token_is(next, "import") ||
                              (token_is(t, "!") && (token_is(next, "let") || token_is(next, "const"))) ||
                              (token_is(t, "void") && token_is(next, "type") && next->next->kind == WORD)))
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
        !token_is(prev, "|"))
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
