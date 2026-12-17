#include "ast.h"
#include "unicode.h"
#include <string.h>
#include <ctype.h>

static const char *const names[] = {
#define V2_KIND(name) "Kind" #name,
#include "kinds.h"
#undef V2_KIND
};
const char *v2_kind_name(V2AstKind k) { return names[k]; }

typedef struct {
  const char *text;
  V2AstKind kind;
} Spelling;
static const Spelling keywords[] = {
    {"break", KBreakKeyword},
    {"case", KCaseKeyword},
    {"catch", KCatchKeyword},
    {"class", KClassKeyword},
    {"const", KConstKeyword},
    {"continue", KContinueKeyword},
    {"debugger", KDebuggerKeyword},
    {"default", KDefaultKeyword},
    {"delete", KDeleteKeyword},
    {"do", KDoKeyword},
    {"else", KElseKeyword},
    {"enum", KEnumKeyword},
    {"export", KExportKeyword},
    {"extends", KExtendsKeyword},
    {"false", KFalseKeyword},
    {"finally", KFinallyKeyword},
    {"for", KForKeyword},
    {"function", KFunctionKeyword},
    {"if", KIfKeyword},
    {"import", KImportKeyword},
    {"in", KInKeyword},
    {"instanceof", KInstanceOfKeyword},
    {"new", KNewKeyword},
    {"null", KNullKeyword},
    {"return", KReturnKeyword},
    {"super", KSuperKeyword},
    {"switch", KSwitchKeyword},
    {"this", KThisKeyword},
    {"throw", KThrowKeyword},
    {"true", KTrueKeyword},
    {"try", KTryKeyword},
    {"typeof", KTypeOfKeyword},
    {"var", KVarKeyword},
    {"void", KVoidKeyword},
    {"while", KWhileKeyword},
    {"with", KWithKeyword},
    {"implements", KImplementsKeyword},
    {"interface", KInterfaceKeyword},
    {"let", KLetKeyword},
    {"package", KPackageKeyword},
    {"private", KPrivateKeyword},
    {"protected", KProtectedKeyword},
    {"public", KPublicKeyword},
    {"static", KStaticKeyword},
    {"yield", KYieldKeyword},
    {"abstract", KAbstractKeyword},
    {"accessor", KAccessorKeyword},
    {"as", KAsKeyword},
    {"asserts", KAssertsKeyword},
    {"assert", KAssertKeyword},
    {"any", KAnyKeyword},
    {"async", KAsyncKeyword},
    {"await", KAwaitKeyword},
    {"boolean", KBooleanKeyword},
    {"constructor", KConstructorKeyword},
    {"declare", KDeclareKeyword},
    {"get", KGetKeyword},
    {"immediate", KImmediateKeyword},
    {"infer", KInferKeyword},
    {"intrinsic", KIntrinsicKeyword},
    {"is", KIsKeyword},
    {"keyof", KKeyOfKeyword},
    {"module", KModuleKeyword},
    {"namespace", KNamespaceKeyword},
    {"never", KNeverKeyword},
    {"out", KOutKeyword},
    {"readonly", KReadonlyKeyword},
    {"require", KRequireKeyword},
    {"number", KNumberKeyword},
    {"object", KObjectKeyword},
    {"satisfies", KSatisfiesKeyword},
    {"set", KSetKeyword},
    {"string", KStringKeyword},
    {"symbol", KSymbolKeyword},
    {"type", KTypeKeyword},
    {"undefined", KUndefinedKeyword},
    {"unique", KUniqueKeyword},
    {"unknown", KUnknownKeyword},
    {"using", KUsingKeyword},
    {"from", KFromKeyword},
    {"global", KGlobalKeyword},
    {"bigint", KBigIntKeyword},
    {"override", KOverrideKeyword},
    {"of", KOfKeyword},
    {"defer", KDeferKeyword},
};
static const Spelling punctuation[] = {
    {"<<=", KLessThanLessThanEqualsToken},
    {"<<", KLessThanLessThanToken},
    {"...", KDotDotDotToken},
    {"<=", KLessThanEqualsToken},
    {"===", KEqualsEqualsEqualsToken},
    {"!==", KExclamationEqualsEqualsToken},
    {"=>", KEqualsGreaterThanToken},
    {"**=", KAsteriskAsteriskEqualsToken},
    {"||=", KBarBarEqualsToken},
    {"&&=", KAmpersandAmpersandEqualsToken},
    {"?"
     "?=",
     KQuestionQuestionEqualsToken},
    {"{", KOpenBraceToken},
    {"}", KCloseBraceToken},
    {"(", KOpenParenToken},
    {")", KCloseParenToken},
    {"[", KOpenBracketToken},
    {"]", KCloseBracketToken},
    {"?.", KQuestionDotToken},
    {"<", KLessThanToken},
    {">", KGreaterThanToken},
    {"==", KEqualsEqualsToken},
    {"!=", KExclamationEqualsToken},
    {"**", KAsteriskAsteriskToken},
    {"++", KPlusPlusToken},
    {"--", KMinusMinusToken},
    {"&&", KAmpersandAmpersandToken},
    {"||", KBarBarToken},
    {"??", KQuestionQuestionToken},
    {"+=", KPlusEqualsToken},
    {"-=", KMinusEqualsToken},
    {"*=", KAsteriskEqualsToken},
    {"/=", KSlashEqualsToken},
    {"%=", KPercentEqualsToken},
    {"&=", KAmpersandEqualsToken},
    {"|=", KBarEqualsToken},
    {"^=", KCaretEqualsToken},
    {".", KDotToken},
    {";", KSemicolonToken},
    {",", KCommaToken},
    {"+", KPlusToken},
    {"-", KMinusToken},
    {"*", KAsteriskToken},
    {"/", KSlashToken},
    {"%", KPercentToken},
    {"&", KAmpersandToken},
    {"|", KBarToken},
    {"^", KCaretToken},
    {"!", KExclamationToken},
    {"~", KTildeToken},
    {"?", KQuestionToken},
    {":", KColonToken},
    {"@", KAtToken},
    {"`", KBacktickToken},
    {"#", KHashToken},
    {"=", KEqualsToken},
};
uint32_t v2_utf16(const char *s, uint32_t n) {
  uint32_t units = 0;
  for (uint32_t i = 0; i < n; i++) {
    unsigned c = (unsigned char)s[i];
    if ((c & 192) != 128)
      units += 1 + (c >= 240);
  }
  return units;
}
static unsigned at(const V2LexerState *l, uint32_t i) { return i < l->size ? (unsigned char)l->s[i] : 0; }
static unsigned rune(V2LexerState *l, uint32_t i, unsigned *width) {
  unsigned c = at(l, i);
  *width = 1;
  if (c < 128)
    return c;
  if (c < 194 || c > 244)
    return 0xfffd;
  unsigned n = c < 224 ? 2 : c < 240 ? 3 : 4;
  unsigned value = c & (127 >> n);
  for (unsigned j = 1; j < n; j++) {
    unsigned b = at(l, i + j);
    if ((b & 192) != 128)
      return 0xfffd;
    value = value * 64 + (b & 63);
  }
  if ((n == 3 && value < 2048) || (n == 4 && value < 65536) || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff))
    return 0xfffd;
  *width = n;
  return value;
}
static bool line(unsigned c) { return c == 10 || c == 13 || c == 0x2028 || c == 0x2029; }
static bool space(unsigned c) {
  return line(c) || c == 32 || c == 9 || c == 11 || c == 12 || c == 160 || c == 0xfeff || c == 0x1680 ||
         (c >= 0x2000 && c <= 0x200a) || c == 0x202f || c == 0x205f || c == 0x3000;
}
static bool ident(unsigned c) { return c == '_' || c == '$' || isalnum(c & 255) || c >= 128; }
static bool identifier_char(unsigned code, bool first) {
  if (code < 128)
    return code == '$' || code == '_' || isalpha(code) || (!first && isdigit(code));
  size_t lo = 0, hi = sizeof identifier_bounds / sizeof *identifier_bounds;
  while (lo < hi) {
    size_t mid = lo + (hi - lo) / 2;
    if ((identifier_bounds[mid] >> 2) <= code)
      lo = mid + 1;
    else
      hi = mid;
  }
  return lo && (identifier_bounds[lo - 1] & 3) >= (first ? 2u : 1u);
}
#define C at(l, i)
#define N at(l, i + 1)
void v2_template(V2LexerState *l) {
  uint32_t i = l->start + 1;
  bool head = l->s[l->start] == 96;
  l->kind = head ? KNoSubstitutionTemplateLiteral : KTemplateTail;
  while (i < l->size) {
    if (C == 96) {
      l->end = i + 1;
      return;
    }
    if (C == '$' && N == '{') {
      l->kind = head ? KTemplateHead : KTemplateMiddle;
      l->end = i + 2;
      return;
    }
    if (C == '\\' && N)
      i++;
    i++;
  }
  l->end = i;
  l->invalid = true;
}
void v2_regex(V2LexerState *l) {
  uint32_t i = l->start + 1;
  bool set = false;
  unsigned w;
  l->kind = KRegularExpressionLiteral;
  while (i < l->size && !line(rune(l, i, &w))) {
    if (C == '/' && !set) {
      i++;
      while (i < l->size && ident(C) && !space(rune(l, i, &w)))
        i += w;
      l->end = i;
      return;
    }
    if (C == '[')
      set = true;
    if (C == ']')
      set = false;
    if (C == '\\' && N)
      i++;
    i++;
  }
  l->end = i;
  l->invalid = true;
}
void v2_greater(V2LexerState *l) {
  uint32_t i = l->start + 1;
  if (C == '>') {
    i++;
    if (C == '>') {
      i++;
      l->kind = C == '=' ? KGreaterThanGreaterThanGreaterThanEqualsToken : KGreaterThanGreaterThanGreaterThanToken;
    } else
      l->kind = C == '=' ? KGreaterThanGreaterThanEqualsToken : KGreaterThanGreaterThanToken;
  } else
    l->kind = C == '=' ? KGreaterThanEqualsToken : KGreaterThanToken;
  l->end = i + (C == '=');
}
void v2_next(V2LexerState *l) {
  uint32_t i = l->pos = l->end;
  l->newline = l->doc = l->invalid = false;
  V2Mode mode = l->modes[l->level];
  unsigned w, c;
  if (mode == V2Text && i < l->size && C != '<' && C != '{') {
    l->start = i;
    while (i < l->size && C != '<' && C != '{')
      i++;
    l->kind = KJsxText;
    l->end = i;
    return;
  }
  while (i < l->size) {
    c = rune(l, i, &w);
    if (space(c)) {
      l->newline |= line(c);
      i += w;
      continue;
    }
    if ((C == '/' && N == '/') || (!i && C == '#' && N == '!')) {
      i += 2;
      while (i < l->size && !line(rune(l, i, &w)))
        i += w;
      continue;
    }
    if (C == '/' && N == '*') {
      i += 2;
      l->doc |= C == '*' && N != '/';
      while (i < l->size && !(C == '*' && N == '/')) {
        c = rune(l, i, &w);
        l->newline |= line(c);
        i += w;
      }
      if (i == l->size) {
        l->invalid = true;
        break;
      }
      i += 2;
      continue;
    }
    break;
  }
  l->start = i;
  c = C;
  if (i == l->size)
    l->kind = KEndOfFile;
  else if (c == 96) {
    v2_template(l);
    return;
  } else if (c == '"' || c == 39) {
    l->kind = KStringLiteral;
    i++;
    while (i < l->size && C != c) {
      if (mode != V2Tag) {
        if (C == 10 || C == 13)
          break;
        if (C == '\\' && N) {
          i++;
          if (C == 13 && N == 10)
            i++;
        }
      }
      i++;
    }
    if (C == c)
      i++;
    else
      l->invalid = true;
  } else if (isdigit(c) || (c == '.' && isdigit(N))) {
    l->kind = KNumericLiteral;
    if (c == '0' && N && strchr("xXbBoO", N)) {
      i += 2;
      while (isxdigit(C) || C == '_')
        i++;
    } else {
      while (isdigit(C) || C == '_')
        i++;
      if (C == '.') {
        i++;
        while (isdigit(C) || C == '_')
          i++;
      }
      if (C == 'e' || C == 'E') {
        i++;
        if (C == '-' || C == '+')
          i++;
        while (isdigit(C) || C == '_')
          i++;
      }
    }
    if (C == 'n') {
      i++;
      l->kind = KBigIntLiteral;
    }
  } else if (ident(c) || c == '#' || c == '\\') {
    l->kind = c == '#' ? KPrivateIdentifier : KIdentifier;
    if (c == '#')
      i++;
    uint32_t first = i;
    while (i < l->size) {
      if (C == '\\' && N == 'u') {
        i += 2;
        bool braced = C == '{';
        if (braced)
          i++;
        uint32_t begin = i, code = 0;
        while (isxdigit(C) && (braced || i - begin < 4)) {
          if (code <= 0x10ffff)
            code = code * 16 + (isdigit(C) ? C - '0' : (unsigned)tolower(C) - 'a' + 10);
          i++;
        }
        if (!identifier_char(code, begin == first + 2 + braced))
          l->invalid = true;
        if (braced && C == '}')
          i++;
        else if (braced || i - begin != 4)
          l->invalid = true;
      } else if (ident(C) || (mode == V2Tag && C == '-')) {
        unsigned value = rune(l, i, &w);
        if (!identifier_char(value, i == first) && !(mode == V2Tag && C == '-'))
          break;
        i += w;
      } else
        break;
    }
    if (i == first)
      l->invalid = true;
    if (i == l->start) {
      i++;
      l->invalid = true;
    }
    if (c >= 'a' && c <= 'z')
      for (size_t j = 0; j < sizeof keywords / sizeof *keywords; j++) {
        const char *t = keywords[j].text;
        if ((unsigned char)*t == c && strlen(t) == i - l->start && !memcmp(t, l->s + l->start, i - l->start)) {
          l->kind = keywords[j].kind;
          break;
        }
      }
  } else {
    l->kind = KUnknown;
    for (size_t j = 0; j < sizeof punctuation / sizeof *punctuation; j++) {
      const char *t = punctuation[j].text;
      if ((unsigned char)*t != c)
        continue;
      size_t n = strlen(t);
      if (n <= l->size - i && !memcmp(t, l->s + i, n) &&
          !(punctuation[j].kind == KQuestionDotToken && isdigit(at(l, i + 2)))) {
        l->kind = punctuation[j].kind;
        i += n;
        break;
      }
    }
    if (l->kind == KUnknown) {
      l->invalid = true;
      i++;
    }
  }
  l->end = i;
}
