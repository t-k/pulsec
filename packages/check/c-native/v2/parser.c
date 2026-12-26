#include "ast.h"
#include "pal.h"
#include <string.h>
#include <stdlib.h>
#include <setjmp.h>

static bool v2_parse_depth_ok(uint32_t depth)
  _ensures(return == (depth <= 220u))
{
  return depth <= 220u;
}

static bool v2_parse_mode_can_push(uint32_t level, uint32_t max_modes)
  _ensures(return == (max_modes > 0u && level < max_modes - 1u))
{
  return max_modes > 0u && level < max_modes - 1u;
}

static bool v2_parse_mode_can_pop(uint32_t level)
  _ensures(return == (level > 0u))
{
  return level > 0u;
}

static uint32_t v2_parse_next_capacity(uint32_t cap)
  _ensures((cap >= 1073741824u ==> return == 0u) &&
           (cap < 1073741824u ==> (return > cap && return <= 2147483648u &&
                                   (cap == 0u ==> return == 256u) &&
                                   (cap > 0u ==> return == cap * 2u))))
{
  if (cap >= (1u << 30))
    return 0u;
  return cap ? cap * 2u : 256u;
}

static uint32_t v2_parse_atom_len(uint32_t start, uint32_t pos)
  _ensures((pos >= start ==> return == pos - start) &&
           (pos < start ==> return == 0u))
{
  return pos >= start ? pos - start : 0u;
}

static uint16_t v2_parse_low_flags(uint32_t flags)
  _ensures(return == (uint16_t)(flags & 65535u))
{
  return (uint16_t)(flags & 65535u);
}

static uint16_t v2_parse_high_flags(uint32_t flags)
  _ensures(return == (uint16_t)(flags >> 16u))
{
  return (uint16_t)(flags >> 16u);
}

static bool v2_parse_is_word_kind(uint16_t k)
  _ensures(return == (k == KIdentifier || k == KPrivateIdentifier ||
                      (k >= KBreakKeyword && k <= KDeferKeyword)))
{
  return k == KIdentifier || k == KPrivateIdentifier ||
         (k >= KBreakKeyword && k <= KDeferKeyword);
}

static bool v2_parse_is_assign_op(uint16_t k)
  _ensures(return == (k >= KEqualsToken && k <= KCaretEqualsToken))
{
  return k >= KEqualsToken && k <= KCaretEqualsToken;
}

static bool v2_parse_is_literal_prop_name(uint16_t k)
  _ensures(return == (k == KStringLiteral || k == KNumericLiteral || k == KBigIntLiteral))
{
  return k == KStringLiteral || k == KNumericLiteral || k == KBigIntLiteral;
}

static bool v2_parse_is_deprecated_boundary(uint8_t ch)
  _ensures(return == (ch == 32u || ch == 13u || ch == 9u || ch == 10u || ch == 42u))
{
  return ch == ' ' || ch == '\r' || ch == '\t' || ch == '\n' || ch == '*';
}

static bool v2_parse_has_deprecated_tag(_array const uint8_t *s, uint32_t pos, uint32_t start)
  _requires(s._length >= start && pos <= start)
  _ensures((start - pos < 12u) ==> !return)
{
  uint32_t i = pos;
  while (start - i >= 12u)
    _invariant(_live(i))
    _invariant(i >= pos && i <= start && s._length >= start)
    _decreases(start - i)
  {
    if (s[i] == '@' && s[i + 1u] == 'd' && s[i + 2u] == 'e' && s[i + 3u] == 'p' &&
        s[i + 4u] == 'r' && s[i + 5u] == 'e' && s[i + 6u] == 'c' && s[i + 7u] == 'a' &&
        s[i + 8u] == 't' && s[i + 9u] == 'e' && s[i + 10u] == 'd' &&
        v2_parse_is_deprecated_boundary(s[i + 11u]))
      return true;
    i++;
  }
  return false;
}

static bool v2_parse_is_modifier_follower_kind(uint16_t k)
  _ensures(return == (k == KIdentifier || k == KPrivateIdentifier ||
                      (k >= KBreakKeyword && k <= KDeferKeyword) ||
                      k == KStringLiteral || k == KNumericLiteral))
{
  return v2_parse_is_word_kind(k) || k == KStringLiteral || k == KNumericLiteral;
}

static bool v2_parse_made_progress(uint32_t prev_pos, uint32_t cur_pos)
  _ensures(return == (cur_pos > prev_pos))
{
  return cur_pos > prev_pos;
}

static int32_t v2_parse_precedence(uint16_t kind, bool allow_in, bool newline_before)
  _ensures(return >= 0 && return <= 14)
  _ensures((return == 1) == (kind == KCommaToken))
  _ensures((return == 2) == (kind >= KEqualsToken && kind <= KCaretEqualsToken))
  _ensures((return == 3) == (kind == KQuestionToken))
  _ensures((return == 4) == (kind == KBarBarToken || kind == KQuestionQuestionToken))
  _ensures((return == 5) == (kind == KAmpersandAmpersandToken))
  _ensures((return == 6) == (kind == KBarToken))
  _ensures((return == 7) == (kind == KCaretToken))
  _ensures((return == 8) == (kind == KAmpersandToken))
  _ensures((return == 9) == (kind == KEqualsEqualsToken || kind == KExclamationEqualsToken ||
                             kind == KEqualsEqualsEqualsToken || kind == KExclamationEqualsEqualsToken))
  _ensures((return == 10) == (kind == KLessThanToken || kind == KGreaterThanToken ||
                              kind == KLessThanEqualsToken || kind == KGreaterThanEqualsToken ||
                              kind == KInstanceOfKeyword || (kind == KInKeyword && allow_in) ||
                              (!newline_before && (kind == KAsKeyword || kind == KSatisfiesKeyword))))
  _ensures((return == 11) == (kind == KLessThanLessThanToken || kind == KGreaterThanGreaterThanToken ||
                              kind == KGreaterThanGreaterThanGreaterThanToken))
  _ensures((return == 12) == (kind == KPlusToken || kind == KMinusToken))
  _ensures((return == 13) == (kind == KAsteriskToken || kind == KSlashToken || kind == KPercentToken))
  _ensures((return == 14) == (kind == KAsteriskAsteriskToken))
{
  if (kind == KCommaToken)
    return 1;
  if (v2_parse_is_assign_op(kind))
    return 2;
  if (kind == KQuestionToken)
    return 3;
  if (kind == KBarBarToken || kind == KQuestionQuestionToken)
    return 4;
  if (kind == KAmpersandAmpersandToken)
    return 5;
  if (kind == KBarToken)
    return 6;
  if (kind == KCaretToken)
    return 7;
  if (kind == KAmpersandToken)
    return 8;
  if (kind == KEqualsEqualsToken || kind == KExclamationEqualsToken ||
      kind == KEqualsEqualsEqualsToken || kind == KExclamationEqualsEqualsToken)
    return 9;
  if (kind == KLessThanToken || kind == KGreaterThanToken ||
      kind == KLessThanEqualsToken || kind == KGreaterThanEqualsToken ||
      kind == KInstanceOfKeyword || (kind == KInKeyword && allow_in) ||
      (!newline_before && (kind == KAsKeyword || kind == KSatisfiesKeyword)))
    return 10;
  if (kind == KLessThanLessThanToken || kind == KGreaterThanGreaterThanToken ||
      kind == KGreaterThanGreaterThanGreaterThanToken)
    return 11;
  if (kind == KPlusToken || kind == KMinusToken)
    return 12;
  if (kind == KAsteriskToken || kind == KSlashToken || kind == KPercentToken)
    return 13;
  if (kind == KAsteriskAsteriskToken)
    return 14;
  return 0;
}

enum {
  Optional = 32,
  NoIn = 1024,
  Yield = 2048,
  Decorator = 4096,
  Await = 8192,
  NoConditional = 16384,
  Doc = 1 << 21,
  Ambient = 1 << 23
};
typedef struct {
  V2LexerState lex;
  uint32_t context, depth, source_flags;
} State;
typedef struct {
  State state;
  V2Ast *a;
  uint32_t *stack, top, capacity;
  bool tsx;
  jmp_buf fatal;
} Parser;
typedef struct {
  State state;
  uint32_t nodes, children, top, errors, offset;
} Checkpoint;
typedef struct {
  uint32_t pos, top, start;
  bool doc;
} Mark;
#define L (p->state.lex)
#define ctx (p->state.context)
#define tok (L.kind)
#define is(t) matches(&L, t)
#define eat(t) consume(p, t)
#define need(t) expect(p, t)
#define mark() ((Mark){L.pos, p->top, L.start, L.doc})
#define done(m, k) reduce(p, m, K##k, 0)
#define token(t) (is(t) ? (leaf(p), true) : false)
#define each(close) for (uint32_t prev = UINT32_MAX; tok != KEndOfFile && !is(close) && progress(p, &prev);)
static void error(Parser *p) {
  if (!p->a->diag_len++)
    p->a->error_offset = L.start;
}
static void fail(Parser *p) {
  error(p);
  longjmp(p->fatal, 1);
}
/* Bound native stack use independently of source size and node count. */
static void enter(Parser *p) {
  if (!v2_parse_depth_ok(++p->state.depth))
    fail(p);
}
static void leave(Parser *p) { p->state.depth--; }
static bool progress(Parser *p, uint32_t *prev) {
  if (*prev != UINT32_MAX && !v2_parse_made_progress(*prev, L.start))
    fail(p);
  *prev = L.start;
  return true;
}
static Checkpoint save(Parser *p) {
  V2Ast *a = p->a;
  return (Checkpoint){p->state, a->nodes_len, a->children_len, p->top, a->diag_len, a->error_offset};
}
/* Retain capacity across a rewind. Only the live prefixes belong to the tree. */
static void restore(Parser *p, Checkpoint c) {
  p->state = c.state;
  p->top = c.top;
  V2Ast *a = p->a;
  a->nodes_len = c.nodes;
  a->children_len = c.children;
  a->diag_len = c.errors;
  a->error_offset = c.offset;
}
static void push_mode(Parser *p, V2Mode mode) {
  if (!v2_parse_mode_can_push(L.level, (uint32_t)(sizeof L.modes)))
    fail(p);
  L.modes[++L.level] = mode;
}
static void pop_mode(Parser *p) {
  if (!v2_parse_mode_can_pop(L.level))
    fail(p);
  L.level--;
}
static void *grow(Parser *p, void *ptr, size_t size) {
  void *q = realloc(ptr, size * p->capacity);
  if (!q)
    fail(p);
  return q;
}
/* Each production replaces its pending roots with a single postorder node.
   Speculation only reduces roots above its checkpoint. */
static void reduce(Parser *p, Mark m, V2AstKind k, uint32_t flags) {
  V2Ast *a = p->a;
  if (a->nodes_len == p->capacity) {
    uint32_t next_cap = v2_parse_next_capacity(p->capacity);
    if (!next_cap)
      fail(p);
    p->capacity = next_cap;
#define GROW(x) x = grow(p, x, sizeof *x)
    GROW(a->nodes);
    GROW(a->children);
    GROW(a->atoms);
    GROW(a->high_flags);
    GROW(p->stack);
#undef GROW
  }
  uint32_t i = a->nodes_len++, count = p->top - m.top;
  flags |= ctx;
  a->nodes[i] = (V2AstNode){m.pos, L.pos, UINT32_MAX, a->children_len, count, k, v2_parse_low_flags(flags)};
  a->high_flags[i] = v2_parse_high_flags(flags);
  a->atoms[i] = (V2Atom){m.start, v2_parse_atom_len(m.start, L.pos)};
  for (uint32_t j = m.top; j < p->top; j++) {
    uint32_t child = p->stack[j];
    a->children[a->children_len++] = child;
    a->nodes[child].parent = i;
  }
  p->top = m.top;
  p->stack[p->top++] = i;
}
static void decl(Parser *p, Mark m, V2AstKind k) {
  uint32_t flags = m.doc ? Doc : 0;
  if (m.doc && m.pos <= m.start && v2_parse_has_deprecated_tag((const uint8_t *)L.s, m.pos, m.start))
    flags |= 1 << 26;
  reduce(p, m, k, flags);
}
static bool matches(const V2LexerState *l, const char *t) {
  return l->end - l->start == strlen(t) && !memcmp(l->s + l->start, t, l->end - l->start);
}
static void next(Parser *p) {
  if (L.invalid)
    error(p);
  v2_next(&L);
}
static bool consume(Parser *p, const char *t) {
  if (!is(t))
    return false;
  next(p);
  return true;
}
static void expect(Parser *p, const char *t) {
  if (!eat(t))
    error(p);
}
static V2LexerState peek(Parser *p) {
  V2LexerState l = L;
  v2_next(&l);
  return l;
}
static bool follows(Parser *p, const char *t) {
  V2LexerState l = peek(p);
  return matches(&l, t);
}
static bool word(V2AstKind k)
  _ensures(return == (k == KIdentifier || k == KPrivateIdentifier ||
                      (k >= KBreakKeyword && k <= KDeferKeyword)))
{
  return k == KIdentifier || k == KPrivateIdentifier ||
         (k >= KBreakKeyword && k <= KDeferKeyword);
}
static void emit(Parser *p, V2AstKind k) {
  Mark m = mark();
  next(p);
  reduce(p, m, k, 0);
}
static void leaf(Parser *p) { emit(p, tok); }
static void id(Parser *p) {
  if (tok == KPrivateIdentifier)
    leaf(p);
  else if (word(tok))
    emit(p, KIdentifier);
  else
    error(p);
}
static void semi(Parser *p) {
  if (!eat(";") && !L.newline && !is("}") && tok != KEndOfFile)
    error(p);
}
static void expr(Parser *, int);
static void type(Parser *);
static void parse_type(Parser *, bool);
static void statement(Parser *);
static void members(Parser *, int);
static void params(Parser *, uint32_t);
static void pattern(Parser *);
static void block(Parser *, V2AstKind);
static void class_body(Parser *, bool, bool);
static void signature(Parser *, uint32_t, bool);
static void jsx(Parser *);
static void name(Parser *p) {
  Mark m = mark();
  if (eat("[")) {
    expr(p, 1);
    need("]");
    done(m, ComputedPropertyName);
  } else if (v2_parse_is_literal_prop_name((uint16_t)tok))
    leaf(p);
  else
    id(p);
}
static void annotation(Parser *p) {
  if (eat(":"))
    type(p);
}
static void init(Parser *p) {
  if (eat("="))
    expr(p, 2);
}
static void qualified(Parser *p) {
  Mark m = mark();
  id(p);
  while (eat(".")) {
    id(p);
    done(m, QualifiedName);
  }
}
static void types(Parser *p, bool parameters) {
  if (!parameters && is("<<")) {
    L.kind = KLessThanToken;
    L.end--;
  }
  if (!eat("<"))
    return;
  if (is(">"))
    error(p);
  each(">") {
    if (parameters) {
      Mark m = mark();
      while ((is("const") || is("in") || is("out")) && word(peek(p).kind))
        leaf(p);
      id(p);
      if (eat("extends"))
        type(p);
      if (eat("="))
        type(p);
      done(m, TypeParameter);
    } else
      type(p);
    if (!eat(","))
      break;
  }
  need(">");
}
static void template_literal(Parser *p, bool ty) {
  Mark m = mark();
  push_mode(p, V2Template);
  leaf(p);
  for (;;) {
    Mark span = mark();
    if (ty)
      type(p);
    else
      expr(p, 1);
    if (!is("}")) {
      error(p);
      break;
    }
    v2_template(&L);
    bool tail = tok == KTemplateTail;
    leaf(p);
    reduce(p, span, ty ? KTemplateLiteralTypeSpan : KTemplateSpan, 0);
    if (tail)
      break;
  }
  pop_mode(p);
  reduce(p, m, ty ? KTemplateLiteralType : KTemplateExpression, 0);
}
static bool mapped(Parser *p) {
  V2LexerState t = peek(p);
  if (matches(&t, "+") || matches(&t, "-"))
    v2_next(&t);
  if (matches(&t, "readonly"))
    v2_next(&t);
  if (!matches(&t, "["))
    return false;
  v2_next(&t);
  v2_next(&t);
  return matches(&t, "in");
}
static void type_atom(Parser *p) {
  enter(p);
  Mark m = mark();
  uint32_t outer = ctx;
  if (!(is("keyof") || is("readonly") || is("unique") || is("infer") || is("(") || is("<") || is("new") ||
        is("abstract")))
    ctx &= ~NoConditional;
  if (is("keyof") || is("readonly") || is("unique")) {
    next(p);
    type_atom(p);
    done(m, TypeOperator);
  } else if (eat("infer")) {
    Mark a = mark();
    id(p);
    if (is("extends")) {
      Checkpoint c = save(p);
      next(p);
      uint32_t old = ctx;
      parse_type(p, true);
      ctx = old;
      if (is("?") && !(ctx & NoConditional))
        restore(p, c);
    }
    done(a, TypeParameter);
    done(m, InferType);
  } else if (tok == KTemplateHead)
    template_literal(p, true);
  else if (is("{") && mapped(p)) {
    next(p);
    if (token("+") || token("-"))
      need("readonly");
    else
      token("readonly");
    need("[");
    Mark a = mark();
    id(p);
    need("in");
    type(p);
    done(a, TypeParameter);
    if (eat("as"))
      type(p);
    need("]");
    if (token("+") || token("-"))
      need("?");
    else
      token("?");
    annotation(p);
    eat(";");
    need("}");
    done(m, MappedType);
  } else if (is("{")) {
    members(p, 0);
    done(m, TypeLiteral);
  } else if (eat("[")) {
    each("]") {
      Mark item = mark();
      bool rest = eat("...");
      bool named = word(tok) && (follows(p, ":") || follows(p, "?"));
      if (named && follows(p, "?")) {
        V2LexerState t = peek(p);
        v2_next(&t);
        named = matches(&t, ":");
      }
      if (named) {
        if (rest)
          done(item, DotDotDotToken);
        id(p);
        token("?");
        need(":");
        type(p);
        decl(p, item, KNamedTupleMember);
      } else {
        Mark a = mark();
        type(p);
        if (eat("?"))
          done(a, OptionalType);
        if (rest)
          done(item, RestType);
      }
      if (!eat(","))
        break;
    }
    need("]");
    done(m, TupleType);
  } else if (is("(") || is("<") || is("new") || (is("abstract") && follows(p, "new"))) {
    bool paren = is("(");
    Checkpoint c = save(p);
    token("abstract");
    bool ctor = eat("new");
    types(p, true);
    params(p, ctx);
    if (paren && !is("=>")) {
      restore(p, c);
      ctx &= ~NoConditional;
      next(p);
      type(p);
      need(")");
      done(m, ParenthesizedType);
    } else {
      need("=>");
      uint32_t saved = ctx;
      ctx &= ~NoConditional;
      type(p);
      ctx = saved;
      reduce(p, m, ctor ? KConstructorType : KFunctionType, 0);
    }
  } else if (is("typeof") || is("import")) {
    eat("typeof");
    if (eat("import")) {
      p->state.source_flags |= 1 << 19;
      need("(");
      type(p);
      if (eat(","))
        type(p);
      need(")");
      if (eat("."))
        qualified(p);
      types(p, false);
      done(m, ImportType);
    } else {
      qualified(p);
      types(p, false);
      done(m, TypeQuery);
    }
  } else if (is("-") || tok == KStringLiteral || tok == KNumericLiteral || tok == KBigIntLiteral ||
             tok == KNoSubstitutionTemplateLiteral || is("true") || is("false") || is("null")) {
    bool minus = eat("-");
    leaf(p);
    if (minus)
      done(m, PrefixUnaryExpression);
    done(m, LiteralType);
  } else if (is("this")) {
    next(p);
    done(m, ThisType);
  } else if ((is("any") || is("unknown") || is("string") || is("number") || is("boolean") || is("symbol") ||
              is("bigint") || is("object") || is("void") || is("undefined") || is("never") || is("intrinsic")) &&
             !follows(p, "."))
    leaf(p);
  else {
    qualified(p);
    if (!L.newline)
      types(p, false);
    done(m, TypeReference);
  }
  while (!L.newline && eat("[")) {
    if (eat("]"))
      done(m, ArrayType);
    else {
      type(p);
      need("]");
      done(m, IndexedAccessType);
    }
  }
  ctx = outer;
  leave(p);
}
static void intersection(Parser *p) {
  Mark m = mark();
  bool many = eat("&");
  type_atom(p);
  while (eat("&")) {
    many = true;
    type_atom(p);
  }
  if (many)
    done(m, IntersectionType);
}
static void parse_type(Parser *p, bool restrict_conditional) {
  enter(p);
  uint32_t old = ctx;
  ctx &= ~(Yield | Await);
  if (restrict_conditional)
    ctx |= NoConditional;
  Mark m = mark();
  if ((is("asserts") && word(peek(p).kind)) || (word(tok) && follows(p, "is"))) {
    if (!is("asserts") && !is("this"))
      ctx = old;
    token("asserts");
    Mark a = mark();
    if (eat("this")) {
      done(a, ThisType);
    } else
      id(p);
    if (eat("is"))
      type(p);
    done(m, TypePredicate);
  } else {
    bool many = eat("|");
    intersection(p);
    while (eat("|")) {
      many = true;
      intersection(p);
    }
    if (many)
      done(m, UnionType);
    if (!(ctx & NoConditional) && !L.newline && eat("extends")) {
      parse_type(p, true);
      need("?");
      type(p);
      need(":");
      type(p);
      done(m, ConditionalType);
    }
  }
  ctx = old;
  leave(p);
}
static void type(Parser *p) { parse_type(p, false); }
static void pattern(Parser *p) {
  enter(p);
  if (is("[") || is("{")) {
    Mark m = mark();
    bool array = is("[");
    next(p);
    const char *end = array ? "]" : "}";
    uint32_t old = ctx;
    ctx &= ~NoIn;
    each(end) {
      Mark a = mark();
      if (array && is(","))
        done(a, BindingElement);
      else {
        token("...");
        if (!array) {
          name(p);
          if (eat(":"))
            pattern(p);
        } else
          pattern(p);
        init(p);
        done(a, BindingElement);
      }
      if (!eat(","))
        break;
    }
    need(end);
    ctx = old;
    reduce(p, m, array ? KArrayBindingPattern : KObjectBindingPattern, 0);
  } else
    id(p);
  leave(p);
}
static uint32_t modifiers(Parser *p) {
  uint32_t flags = 0;
  for (;;) {
    if (is("@")) {
      Mark m = mark();
      next(p);
      uint32_t old = ctx;
      ctx |= Decorator;
      expr(p, 18);
      ctx = old;
      done(m, Decorator);
      continue;
    }
    if (!(is("public") || is("private") || is("protected") || is("static") || is("abstract") || is("accessor") ||
          is("readonly") || is("override") || is("declare") || is("async")))
      break;
    V2LexerState l = peek(p);
    if (!(v2_parse_is_modifier_follower_kind((uint16_t)l.kind) || matches(&l, "[") ||
          matches(&l, "*") || matches(&l, "{") || matches(&l, "<")))
      break;
    if (is("async"))
      flags |= Await;
    if (is("declare"))
      ctx |= Ambient;
    leaf(p);
  }
  return flags;
}
static void parameter(Parser *p, uint32_t modifier_context) {
  Mark m = mark();
  uint32_t old = ctx;
  ctx = modifier_context;
  modifiers(p);
  ctx = old;
  token("...");
  pattern(p);
  token("?");
  annotation(p);
  init(p);
  decl(p, m, KParameter);
}
static void params(Parser *p, uint32_t modifier_context) {
  if (!eat("(")) {
    error(p);
    return;
  }
  each(")") {
    parameter(p, modifier_context);
    if (!eat(","))
      break;
  }
  need(")");
}
static void signature(Parser *p, uint32_t flags, bool exported) {
  uint32_t old = ctx;
  types(p, true);
  ctx = (ctx & ~(Yield | Await | Decorator | NoIn)) | flags;
  params(p, old);
  uint32_t body = ctx;
  ctx = old | (exported ? Await : 0);
  annotation(p);
  ctx = body;
  if (is("{"))
    block(p, KBlock);
  else
    semi(p);
  ctx = old;
}
static void function(Parser *p, Mark m, bool declaration, uint32_t flags, bool exported) {
  need("function");
  if (token("*"))
    flags |= Yield;
  uint32_t old = ctx;
  if (!declaration)
    ctx |= flags;
  if (word(tok))
    id(p);
  ctx = old;
  signature(p, flags, exported);
  decl(p, m, declaration ? KFunctionDeclaration : KFunctionExpression);
}
static bool index_signature(Parser *p) {
  if (!is("["))
    return false;
  V2LexerState t = peek(p);
  v2_next(&t);
  return matches(&t, ":");
}
/* Type, class and object members share property names and signatures. */
static void members(Parser *p, int mode) {
  enter(p);
  need("{");
  each("}") {
    Mark m = mark();
    uint32_t old = ctx;
    if (eat(";")) {
      if (mode == 1)
        done(m, SemicolonClassElement);
      continue;
    }
    if (mode == 2 && eat("...")) {
      expr(p, 2);
      done(m, SpreadAssignment);
    } else if (mode == 1 && is("static") && follows(p, "{")) {
      next(p);
      block(p, KBlock);
      done(m, ClassStaticBlockDeclaration);
    } else {
      uint32_t flags = modifiers(p);
      V2AstKind k;
      if (!mode && (is("(") || is("<") || (is("new") && (follows(p, "(") || follows(p, "<"))))) {
        k = eat("new") ? KConstructSignature : KCallSignature;
        types(p, true);
        params(p, ctx);
        annotation(p);
      } else if (mode != 2 && index_signature(p)) {
        next(p);
        parameter(p, ctx);
        need("]");
        annotation(p);
        k = KIndexSignature;
      } else {
        if (token("*"))
          flags |= Yield;
        bool ctor = mode == 1 && is("constructor") && follows(p, "(");
        bool accessor =
            (is("get") || is("set")) && (word(peek(p).kind) || follows(p, "[") || peek(p).kind == KStringLiteral);
        bool get = is("get");
        if (accessor)
          next(p);
        if (ctor)
          next(p);
        else
          name(p);
        token("?");
        token("!");
        if (is("(") || is("<")) {
          k = ctor       ? KConstructor
              : accessor ? (get ? KGetAccessor : KSetAccessor)
              : mode     ? KMethodDeclaration
                         : KMethodSignature;
          if (mode)
            signature(p, flags, false);
          else {
            types(p, true);
            params(p, ctx);
            annotation(p);
          }
        } else if (mode == 2) {
          if (eat(":")) {
            expr(p, 2);
            k = KPropertyAssignment;
          } else {
            init(p);
            k = KShorthandPropertyAssignment;
          }
        } else {
          annotation(p);
          if (mode) {
            uint32_t saved = ctx;
            ctx &= ~(Yield | Await | NoIn);
            init(p);
            ctx = saved;
          }
          k = mode ? KPropertyDeclaration : KPropertySignature;
        }
      }
      if (mode == 0) {
        if (!eat(","))
          eat(";");
      } else if (mode == 1 && (k == KPropertyDeclaration || k == KIndexSignature))
        eat(";");
      decl(p, m, k);
    }
    ctx = old;
    if (mode == 2) {
      if (!eat(","))
        break;
    }
  }
  need("}");
  leave(p);
}
static void jsx_name(Parser *p) {
  Mark m = mark();
  id(p);
  if (eat(":")) {
    id(p);
    done(m, JsxNamespacedName);
  }
  while (eat(".")) {
    id(p);
    done(m, PropertyAccessExpression);
  }
}
static void jsx_expression(Parser *p, bool attr) {
  Mark m = mark();
  push_mode(p, V2Code);
  need("{");
  if (attr)
    need("...");
  else
    token("...");
  if (!is("}"))
    expr(p, 1);
  pop_mode(p);
  need("}");
  reduce(p, m, attr ? KJsxSpreadAttribute : KJsxExpression, 0);
}
static void jsx(Parser *p) {
  enter(p);
  Mark m = mark();
  push_mode(p, V2Tag);
  need("<");
  bool fragment = is(">");
  uint32_t name_start = L.start, name_end = name_start;
  if (!fragment) {
    jsx_name(p);
    name_end = L.pos;
    types(p, false);
    Mark attrs = mark();
    each(">") {
      if (is("/"))
        break;
      if (is("{"))
        jsx_expression(p, true);
      else {
        Mark a = mark();
        jsx_name(p);
        if (eat("=")) {
          if (is("{"))
            jsx_expression(p, false);
          else if (is("<"))
            jsx(p);
          else if (tok == KStringLiteral)
            leaf(p);
          else {
            error(p);
            break;
          }
        }
        done(a, JsxAttribute);
      }
    }
    done(attrs, JsxAttributes);
    if (eat("/")) {
      pop_mode(p);
      need(">");
      done(m, JsxSelfClosingElement);
      leave(p);
      return;
    }
  }
  L.modes[L.level] = V2Text;
  need(">");
  reduce(p, m, fragment ? KJsxOpeningFragment : KJsxOpeningElement, 0);
  while (tok != KEndOfFile) {
    if (is("{"))
      jsx_expression(p, false);
    else if (is("<")) {
      if (L.end < L.size && L.s[L.end] == '/')
        break;
      jsx(p);
    } else
      leaf(p);
  }
  Mark close = mark();
  L.modes[L.level] = V2Tag;
  need("<");
  need("/");
  if (!fragment) {
    uint32_t start = L.start;
    jsx_name(p);
    if (name_end < name_start || L.pos < start || L.pos - start != name_end - name_start ||
        memcmp(L.s + start, L.s + name_start, name_end - name_start))
      error(p);
  }
  pop_mode(p);
  need(">");
  reduce(p, close, fragment ? KJsxClosingFragment : KJsxClosingElement, 0);
  reduce(p, m, fragment ? KJsxFragment : KJsxElement, 0);
  leave(p);
}
static int precedence(Parser *p) {
  return (int)v2_parse_precedence((uint16_t)tok, !(ctx & NoIn), L.newline);
}
static bool arrow(Parser *p) {
  Mark m = mark();
  Checkpoint c = save(p);
  bool async = is("async") && !follows(p, "=>") && !peek(p).newline;
  if (async)
    leaf(p);
  uint32_t old = ctx, body = (ctx & ~(Await | Yield | Decorator)) | (async ? Await : 0);
  if (is("<"))
    types(p, true);
  if (is("(")) {
    ctx = body;
    params(p, ctx);
    ctx = old;
  } else if (word(tok) && follows(p, "=>")) {
    Mark a = mark();
    id(p);
    done(a, Parameter);
  } else {
    restore(p, c);
    return false;
  }
  annotation(p);
  if (!is("=>") || p->a->diag_len != c.errors || L.newline) {
    restore(p, c);
    return false;
  }
  leaf(p);
  ctx = body;
  if (is("{"))
    block(p, KBlock);
  else
    expr(p, 2);
  ctx = old;
  done(m, ArrowFunction);
  return true;
}
static void arguments(Parser *p, const char *end) {
  uint32_t old = ctx;
  if (is("("))
    ctx &= ~NoIn;
  next(p);
  each(end) {
    Mark a = mark();
    if (is(","))
      done(a, OmittedExpression);
    else if (eat("...")) {
      expr(p, 2);
      done(a, SpreadElement);
    } else
      expr(p, 2);
    if (!eat(","))
      break;
  }
  need(end);
  ctx = old;
}
static bool generic(Parser *p) {
  Checkpoint c = save(p);
  types(p, false);
  if (p->a->diag_len != c.errors || (L.pos == L.start && is("=")) ||
      (!L.newline && ((word(tok) && !is("implements")) || tok == KNumericLiteral || tok == KStringLiteral || is(">") ||
                      is("<") || is("+") || is("-")))) {
    restore(p, c);
    return false;
  }
  return true;
}
static void expr(Parser *p, int min) {
  enter(p);
  Mark m = mark();
  if (min <= 2 && (is("(") || is("<") || is("async") || (word(tok) && follows(p, "=>"))) && arrow(p))
    goto binary;
  if (is("function") || (is("async") && follows(p, "function"))) {
    bool async = token("async");
    function(p, m, false, async ? Await : 0, false);
  } else if (eat("class")) {
    class_body(p, false, false);
    done(m, ClassExpression);
  } else if (eat("(")) {
    expr(p, 1);
    need(")");
    done(m, ParenthesizedExpression);
  } else if (is("[")) {
    arguments(p, "]");
    done(m, ArrayLiteralExpression);
  } else if (is("{")) {
    members(p, 2);
    done(m, ObjectLiteralExpression);
  } else if (is("<") && p->tsx)
    jsx(p);
  else if (eat("<")) {
    type(p);
    need(">");
    expr(p, 15);
    done(m, TypeAssertionExpression);
  } else if (is("/") || is("/=")) {
    v2_regex(&L);
    leaf(p);
  } else if (tok == KTemplateHead)
    template_literal(p, false);
  else if (is("new") || (is("import") && follows(p, "."))) {
    bool imp = is("import");
    next(p);
    if (eat(".")) {
      if (imp)
        p->state.source_flags |= 1 << 20;
      id(p);
      done(m, MetaProperty);
    } else {
      expr(p, 19);
      if (is("<") || is("<<"))
        generic(p);
      if (is("("))
        arguments(p, ")");
      done(m, NewExpression);
    }
  } else if (is("typeof") || is("void") || is("delete") || is("await") || is("!") || is("~") || is("+") || is("-") ||
             is("++") || is("--")) {
    V2AstKind k = is("typeof")   ? KTypeOfExpression
                  : is("void")   ? KVoidExpression
                  : is("delete") ? KDeleteExpression
                  : is("await")  ? KAwaitExpression
                                 : KPrefixUnaryExpression;
    next(p);
    expr(p, 15);
    reduce(p, m, k, 0);
  } else if ((ctx & Yield) && eat("yield")) {
    if (!L.newline && !is(";") && !is("}") && !is(")") && tok != KEndOfFile) {
      token("*");
      expr(p, 2);
    }
    done(m, YieldExpression);
  } else if (is("import") || is("null") || is("true") || is("false") || is("this") || is("super") ||
             (tok >= KNumericLiteral && tok <= KNoSubstitutionTemplateLiteral)) {
    if (is("import"))
      p->state.source_flags |= 1 << 19;
    leaf(p);
  } else if (word(tok))
    id(p);
  else {
    error(p);
    leave(p);
    return;
  }
  uint32_t chain = 0;
  for (;;) {
    bool opt = token("?.");
    if (opt)
      chain = Optional;
    if (eat(".") || (opt && !is("[") && !is("(") && !is("<"))) {
      id(p);
      reduce(p, m, KPropertyAccessExpression, chain);
    } else if (!(ctx & Decorator) && eat("[")) {
      uint32_t old = ctx;
      ctx &= ~NoIn;
      expr(p, 1);
      ctx = old;
      need("]");
      reduce(p, m, KElementAccessExpression, chain);
    } else if (!L.newline && eat("!"))
      reduce(p, m, KNonNullExpression, (is(".") || is("[") || is("(")) ? chain : 0);
    else if (min < 19) {
      bool args = (is("<") || is("<<")) && generic(p);
      if (is("(")) {
        arguments(p, ")");
        reduce(p, m, KCallExpression, chain);
      } else if (tok == KTemplateHead || tok == KNoSubstitutionTemplateLiteral) {
        if (tok == KTemplateHead)
          template_literal(p, false);
        else
          leaf(p);
        reduce(p, m, KTaggedTemplateExpression, chain);
      } else if (args)
        done(m, ExpressionWithTypeArguments);
      else if (!L.newline && (eat("++") || eat("--")))
        done(m, PostfixUnaryExpression);
      else
        break;
    } else
      break;
  }
binary:
  for (;;) {
    if (is(">"))
      v2_greater(&L);
    int prec = precedence(p);
    if (prec < min)
      break;
    if (prec == 3) {
      leaf(p);
      expr(p, 2);
      if (!token(":"))
        error(p);
      expr(p, 2);
      done(m, ConditionalExpression);
    } else if (is("as") || is("satisfies")) {
      bool as = is("as");
      next(p);
      type(p);
      reduce(p, m, as ? KAsExpression : KSatisfiesExpression, 0);
    } else {
      leaf(p);
      expr(p, prec + (prec != 2 && prec != 14));
      done(m, BinaryExpression);
    }
  }
  leave(p);
}
static void class_body(Parser *p, bool iface, bool exported) {
  uint32_t old = ctx;
  if (word(tok) && !is("extends") && !is("implements"))
    id(p);
  types(p, true);
  if (!iface && exported)
    ctx |= Await;
  while (is("extends") || is("implements")) {
    Mark h = mark();
    bool ref = iface || is("implements");
    next(p);
    do {
      Mark a = mark();
      if (ref && !iface && is("{")) {
        type_atom(p);
        continue;
      }
      if (ref) {
        qualified(p);
        types(p, false);
        done(a, TypeReference);
        continue;
      }
      expr(p, 18);
      if (p->top > a.top && p->a->nodes[p->stack[p->top - 1]].kind != KExpressionWithTypeArguments)
        done(a, ExpressionWithTypeArguments);
    } while (eat(","));
    done(h, HeritageClause);
  }
  members(p, iface ? 0 : 1);
  ctx = old;
}
static void block(Parser *p, V2AstKind k) {
  Mark m = mark();
  need("{");
  each("}") statement(p);
  need("}");
  reduce(p, m, k, 0);
}
static void variable(Parser *p) {
  Mark m = mark();
  pattern(p);
  token("!");
  annotation(p);
  init(p);
  decl(p, m, KVariableDeclaration);
}
static bool variables(Parser *p) {
  return is("const") || is("let") || is("var") || (is("using") && word(peek(p).kind)) ||
         (is("await") && follows(p, "using"));
}
static void list(Parser *p) {
  Mark m = mark();
  unsigned flags = is("const") ? 2 : is("let") ? 1 : is("using") ? 4 : is("await") ? 6 : 0;
  eat("await");
  next(p);
  do
    variable(p);
  while (eat(","));
  uint32_t old = ctx;
  ctx &= ~NoIn;
  reduce(p, m, KVariableDeclarationList, flags);
  ctx = old;
}
static void module_name(Parser *p) {
  if (tok == KStringLiteral)
    leaf(p);
  else
    id(p);
}
static void module_decl(Parser *p) {
  enter(p);
  module_name(p);
  if (eat(".")) {
    Mark m = mark();
    uint32_t old = ctx;
    ctx = 0;
    reduce(p, m, KExportKeyword, 8);
    ctx = old;
    module_decl(p);
    done(m, ModuleDeclaration);
  } else if (is("{"))
    block(p, KModuleBlock);
  else
    semi(p);
  leave(p);
}
static void imports(Parser *p, Mark m, bool exp) {
  Mark clause = mark();
  uint32_t old = ctx;
  if (exp)
    ctx |= Await;
  if (tok == KStringLiteral)
    leaf(p);
  else {
    if (is("type") && !follows(p, "from") && !follows(p, "="))
      next(p);
    if (!exp && word(tok)) {
      id(p);
      if (eat("=")) {
        Mark a = mark();
        if (eat("require")) {
          need("(");
          leaf(p);
          need(")");
          done(a, ExternalModuleReference);
        } else
          qualified(p);
        semi(p);
        decl(p, m, KImportEqualsDeclaration);
        return;
      }
      eat(",");
    }
    Mark group = mark();
    if (eat("*")) {
      if (eat("as")) {
        module_name(p);
        reduce(p, group, exp ? KNamespaceExport : KNamespaceImport, 0);
      }
    } else if (eat("{")) {
      each("}") {
        Mark s = mark();
        if (is("type") && (word(peek(p).kind) || peek(p).kind == KStringLiteral) && !follows(p, "as"))
          next(p);
        module_name(p);
        if (eat("as"))
          module_name(p);
        decl(p, s, exp ? KExportSpecifier : KImportSpecifier);
        if (!eat(","))
          break;
      }
      need("}");
      reduce(p, group, exp ? KNamedExports : KNamedImports, 0);
    }
    if (!exp)
      done(clause, ImportClause);
    if (eat("from"))
      module_name(p);
  }
  if (is("with") || is("assert")) {
    Mark a = mark();
    next(p);
    need("{");
    each("}") {
      Mark b = mark();
      module_name(p);
      need(":");
      expr(p, 2);
      done(b, ImportAttribute);
      if (!eat(","))
        break;
    }
    need("}");
    done(a, ImportAttributes);
  }
  ctx = old;
  semi(p);
  decl(p, m, exp ? KExportDeclaration : KImportDeclaration);
}
static void condition(Parser *p) {
  need("(");
  expr(p, 1);
  need(")");
}
static void stmt(Parser *p) {
  Mark m = mark();
  bool exported = false, def = false;
  if (is("{")) {
    block(p, KBlock);
    return;
  }
  if (eat(";")) {
    done(m, EmptyStatement);
    return;
  }
  if (is("@"))
    modifiers(p);
  if (is("export")) {
    Checkpoint c = save(p);
    next(p);
    if (is("*") || is("{") || (is("type") && (follows(p, "{") || follows(p, "*")))) {
      imports(p, m, true);
      return;
    }
    if (eat("as")) {
      need("namespace");
      id(p);
      semi(p);
      decl(p, m, KNamespaceExportDeclaration);
      return;
    }
    if (eat("=")) {
      uint32_t old = ctx;
      ctx |= Await;
      expr(p, 2);
      ctx = old;
      semi(p);
      decl(p, m, KExportAssignment);
      return;
    }
    def = eat("default");
    if (def && !(is("function") || is("class") || is("interface") || is("abstract") ||
                 (is("async") && follows(p, "function")))) {
      uint32_t old = ctx;
      ctx |= Await;
      expr(p, 2);
      ctx = old;
      semi(p);
      decl(p, m, KExportAssignment);
      return;
    }
    restore(p, c);
    exported = true;
    if (follows(p, "declare"))
      ctx |= Ambient;
    leaf(p);
    if (def)
      leaf(p);
  }
  if (is("import") && !follows(p, "(") && !follows(p, ".")) {
    next(p);
    imports(p, m, false);
    return;
  }
  if (is("declare") && word(peek(p).kind)) {
    ctx |= Ambient;
    leaf(p);
  }
  if (is("@"))
    modifiers(p);
  if (is("abstract") && follows(p, "class"))
    leaf(p);
  if (is("const") && follows(p, "enum"))
    leaf(p);
  if (is("function") || (is("async") && follows(p, "function"))) {
    bool async = token("async");
    function(p, m, true, async ? Await : 0, exported);
    return;
  }
  if (variables(p)) {
    list(p);
    semi(p);
    decl(p, m, KVariableStatement);
    return;
  }
  if (is("interface") || is("class")) {
    bool iface = is("interface");
    next(p);
    class_body(p, iface, exported);
    decl(p, m, iface ? KInterfaceDeclaration : KClassDeclaration);
    return;
  }
  if (is("type") && word(peek(p).kind)) {
    next(p);
    id(p);
    types(p, true);
    need("=");
    type(p);
    semi(p);
    decl(p, m, KTypeAliasDeclaration);
    return;
  }
  /* `module = 2`や`namespace.x`は変数の参照。宣言は、同じ行に識別子か文字列が続くときだけ始まる。 */
  bool module = is("namespace") || is("module");
  if (module) {
    V2LexerState after = peek(p);
    module = !after.newline && (after.kind == KStringLiteral || (word(after.kind) && !(after.kind >= KBreakKeyword && after.kind <= KWithKeyword)));
  }
  if (module || (is("global") && follows(p, "{"))) {
    if (!is("global"))
      next(p);
    module_decl(p);
    decl(p, m, KModuleDeclaration);
    return;
  }
  if (eat("enum")) {
    id(p);
    need("{");
    each("}") {
      Mark a = mark();
      name(p);
      init(p);
      decl(p, a, KEnumMember);
      if (!eat(","))
        break;
    }
    need("}");
    decl(p, m, KEnumDeclaration);
    return;
  }
  if (exported)
    error(p);
  if (eat("if")) {
    condition(p);
    statement(p);
    if (eat("else"))
      statement(p);
    done(m, IfStatement);
  } else if (eat("while")) {
    condition(p);
    statement(p);
    done(m, WhileStatement);
  } else if (eat("with")) {
    condition(p);
    statement(p);
    done(m, WithStatement);
  } else if (eat("do")) {
    statement(p);
    need("while");
    condition(p);
    eat(";");
    done(m, DoStatement);
  } else if (eat("for")) {
    token("await");
    need("(");
    uint32_t old = ctx;
    ctx |= NoIn;
    if (variables(p))
      list(p);
    else if (!is(";"))
      expr(p, 1);
    ctx = old;
    V2AstKind k = KForStatement;
    if (is("of") || is("in")) {
      k = is("of") ? KForOfStatement : KForInStatement;
      next(p);
      expr(p, 1);
    } else {
      need(";");
      if (!is(";"))
        expr(p, 1);
      need(";");
      if (!is(")"))
        expr(p, 1);
    }
    need(")");
    statement(p);
    decl(p, m, k);
  } else if (eat("switch")) {
    condition(p);
    Mark b = mark();
    need("{");
    each("}") {
      Mark a = mark();
      bool d = eat("default");
      if (!d) {
        need("case");
        expr(p, 1);
      }
      need(":");
      each("}") {
        if (is("case") || is("default"))
          break;
        statement(p);
      }
      reduce(p, a, d ? KDefaultClause : KCaseClause, 0);
    }
    need("}");
    done(b, CaseBlock);
    done(m, SwitchStatement);
  } else if (eat("try")) {
    block(p, KBlock);
    Mark a = mark();
    if (eat("catch")) {
      if (eat("(")) {
        variable(p);
        need(")");
      }
      block(p, KBlock);
      done(a, CatchClause);
    }
    if (eat("finally"))
      block(p, KBlock);
    done(m, TryStatement);
  } else if (is("return") || is("throw") || is("break") || is("continue") || is("debugger")) {
    V2AstKind k = is("return")     ? KReturnStatement
                  : is("throw")    ? KThrowStatement
                  : is("break")    ? KBreakStatement
                  : is("continue") ? KContinueStatement
                                   : KDebuggerStatement;
    next(p);
    if (!L.newline && tok != KEndOfFile && !is(";") && !is("}")) {
      if (k == KReturnStatement || k == KThrowStatement)
        expr(p, 1);
      else if (k != KDebuggerStatement)
        id(p);
    }
    semi(p);
    decl(p, m, k);
  } else if (word(tok) && follows(p, ":")) {
    id(p);
    next(p);
    statement(p);
    done(m, LabeledStatement);
  } else {
    expr(p, 1);
    semi(p);
    decl(p, m, KExpressionStatement);
  }
}
static void statement(Parser *p) {
  enter(p);
  uint32_t old = ctx;
  stmt(p);
  ctx = old;
  leave(p);
}
static bool parse_file(Parser *p) {
  if (setjmp(p->fatal))
    return false;
  next(p);
  Mark root = mark();
  each("") statement(p);
  Mark eof = mark();
  next(p);
  decl(p, eof, KEndOfFile);
  reduce(p, root, KSourceFile, p->state.source_flags);
  p->a->root = p->stack[0];
  return !p->a->diag_len;
}
bool v2_parse(V2Ast *a, const char *s, size_t n, bool tsx, bool ambient) {
  *a = (V2Ast){0};
  if (!s || n > UINT32_MAX - 16)
    return false;
  if (n >= 3 && !memcmp(s, "\xef\xbb\xbf", 3)) {
    s += 3;
    n -= 3;
  }
  Parser parser = {
      .a = a, .tsx = tsx, .state = {.lex = {.s = s, .size = (uint32_t)n}, .context = ambient ? Ambient : 0}};
  if (n >= 3072u) {
    uint32_t cap = 256u;
    uint32_t est = (uint32_t)(n / 12u);
    while (cap < est && cap < (1u << 22))
      cap <<= 1;
    if (cap > 256u) {
      V2AstNode *nodes = malloc(sizeof *a->nodes * cap);
      uint32_t *children = malloc(sizeof *a->children * cap);
      V2Atom *atoms = malloc(sizeof *a->atoms * cap);
      uint16_t *high_flags = malloc(sizeof *a->high_flags * cap);
      uint32_t *stack = malloc(sizeof *parser.stack * cap);
      if (nodes && children && atoms && high_flags && stack) {
        a->nodes = nodes;
        a->children = children;
        a->atoms = atoms;
        a->high_flags = high_flags;
        parser.stack = stack;
        parser.capacity = cap;
      } else {
        free(nodes);
        free(children);
        free(atoms);
        free(high_flags);
        free(stack);
      }
    }
  }
  bool ok = parse_file(&parser);
  free(parser.stack);
  return ok;
}
void v2_free_ast(V2Ast *a) {
  free(a->nodes);
  free(a->children);
  free(a->atoms);
  free(a->high_flags);
  *a = (V2Ast){0};
}
