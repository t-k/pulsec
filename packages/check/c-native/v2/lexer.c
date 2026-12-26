#include "ast.h"
#include "pal.h"
#include "unicode.h"
#include <string.h>
#include <ctype.h>

static const char *const names[] = {
#define V2_KIND(name) "Kind" #name,
#include "kinds.h"
#undef V2_KIND
};
static bool v2_kind_index_valid(uint32_t k, uint32_t count)
  _ensures(return == (k < count))
{
  return k < count;
}
const char *v2_kind_name(V2AstKind k) {
  uint32_t count = (uint32_t)(sizeof(names) / sizeof(names[0]));
  return v2_kind_index_valid((uint32_t)k, count) ? names[k] : "<unknown>";
}

typedef struct {
  const char *text;
  uint8_t len;
  V2AstKind kind;
} Spelling;
/* Keywords sorted by first character ('a'..'z') for O(1) bucket dispatch. */
static const Spelling keywords[] = {
    /* a: 0..7 */
    {"abstract", 8, KAbstractKeyword},
    {"accessor", 8, KAccessorKeyword},
    {"as", 2, KAsKeyword},
    {"asserts", 7, KAssertsKeyword},
    {"assert", 6, KAssertKeyword},
    {"any", 3, KAnyKeyword},
    {"async", 5, KAsyncKeyword},
    {"await", 5, KAwaitKeyword},
    /* b: 8..10 */
    {"break", 5, KBreakKeyword},
    {"boolean", 7, KBooleanKeyword},
    {"bigint", 6, KBigIntKeyword},
    /* c: 11..16 */
    {"case", 4, KCaseKeyword},
    {"catch", 5, KCatchKeyword},
    {"class", 5, KClassKeyword},
    {"const", 5, KConstKeyword},
    {"continue", 8, KContinueKeyword},
    {"constructor", 11, KConstructorKeyword},
    /* d: 17..22 */
    {"debugger", 8, KDebuggerKeyword},
    {"default", 7, KDefaultKeyword},
    {"delete", 6, KDeleteKeyword},
    {"do", 2, KDoKeyword},
    {"declare", 7, KDeclareKeyword},
    {"defer", 5, KDeferKeyword},
    /* e: 23..26 */
    {"else", 4, KElseKeyword},
    {"enum", 4, KEnumKeyword},
    {"export", 6, KExportKeyword},
    {"extends", 7, KExtendsKeyword},
    /* f: 27..31 */
    {"false", 5, KFalseKeyword},
    {"finally", 7, KFinallyKeyword},
    {"for", 3, KForKeyword},
    {"function", 8, KFunctionKeyword},
    {"from", 4, KFromKeyword},
    /* g: 32..33 */
    {"get", 3, KGetKeyword},
    {"global", 6, KGlobalKeyword},
    /* i: 34..43 */
    {"if", 2, KIfKeyword},
    {"import", 6, KImportKeyword},
    {"in", 2, KInKeyword},
    {"instanceof", 10, KInstanceOfKeyword},
    {"implements", 10, KImplementsKeyword},
    {"interface", 9, KInterfaceKeyword},
    {"immediate", 9, KImmediateKeyword},
    {"infer", 5, KInferKeyword},
    {"intrinsic", 9, KIntrinsicKeyword},
    {"is", 2, KIsKeyword},
    /* k: 44..44 */
    {"keyof", 5, KKeyOfKeyword},
    /* l: 45..45 */
    {"let", 3, KLetKeyword},
    /* m: 46..46 */
    {"module", 6, KModuleKeyword},
    /* n: 47..51 */
    {"new", 3, KNewKeyword},
    {"null", 4, KNullKeyword},
    {"namespace", 9, KNamespaceKeyword},
    {"never", 5, KNeverKeyword},
    {"number", 6, KNumberKeyword},
    /* o: 52..55 */
    {"out", 3, KOutKeyword},
    {"object", 6, KObjectKeyword},
    {"override", 8, KOverrideKeyword},
    {"of", 2, KOfKeyword},
    /* p: 56..59 */
    {"package", 7, KPackageKeyword},
    {"private", 7, KPrivateKeyword},
    {"protected", 9, KProtectedKeyword},
    {"public", 6, KPublicKeyword},
    /* r: 60..62 */
    {"return", 6, KReturnKeyword},
    {"readonly", 8, KReadonlyKeyword},
    {"require", 7, KRequireKeyword},
    /* s: 63..69 */
    {"super", 5, KSuperKeyword},
    {"switch", 6, KSwitchKeyword},
    {"static", 6, KStaticKeyword},
    {"satisfies", 9, KSatisfiesKeyword},
    {"set", 3, KSetKeyword},
    {"string", 6, KStringKeyword},
    {"symbol", 6, KSymbolKeyword},
    /* t: 70..75 */
    {"this", 4, KThisKeyword},
    {"throw", 5, KThrowKeyword},
    {"true", 4, KTrueKeyword},
    {"try", 3, KTryKeyword},
    {"typeof", 6, KTypeOfKeyword},
    {"type", 4, KTypeKeyword},
    /* u: 76..79 */
    {"undefined", 9, KUndefinedKeyword},
    {"unique", 6, KUniqueKeyword},
    {"unknown", 7, KUnknownKeyword},
    {"using", 5, KUsingKeyword},
    /* v: 80..81 */
    {"var", 3, KVarKeyword},
    {"void", 4, KVoidKeyword},
    /* w: 82..83 */
    {"while", 5, KWhileKeyword},
    {"with", 4, KWithKeyword},
    /* y: 84..84 */
    {"yield", 5, KYieldKeyword},
};
static const uint8_t kw_start[27] = {
    0,  8, 11, 17, 23, 27, 32, 34, 34, 44, 44, 45, 46,
    47, 52, 56, 60, 60, 63, 70, 76, 80, 82, 84, 84, 85, 85
};
static const Spelling punctuation[] = {
    {"<<=", 3, KLessThanLessThanEqualsToken},
    {"<<", 2, KLessThanLessThanToken},
    {"...", 3, KDotDotDotToken},
    {"<=", 2, KLessThanEqualsToken},
    {"===", 3, KEqualsEqualsEqualsToken},
    {"!==", 3, KExclamationEqualsEqualsToken},
    {"=>", 2, KEqualsGreaterThanToken},
    {"**=", 3, KAsteriskAsteriskEqualsToken},
    {"||=", 3, KBarBarEqualsToken},
    {"&&=", 3, KAmpersandAmpersandEqualsToken},
    {"?"
     "?=", 3, KQuestionQuestionEqualsToken},
    {"{", 1, KOpenBraceToken},
    {"}", 1, KCloseBraceToken},
    {"(", 1, KOpenParenToken},
    {")", 1, KCloseParenToken},
    {"[", 1, KOpenBracketToken},
    {"]", 1, KCloseBracketToken},
    {"?.", 2, KQuestionDotToken},
    {"<", 1, KLessThanToken},
    {">", 1, KGreaterThanToken},
    {"==", 2, KEqualsEqualsToken},
    {"!=", 2, KExclamationEqualsToken},
    {"**", 2, KAsteriskAsteriskToken},
    {"++", 2, KPlusPlusToken},
    {"--", 2, KMinusMinusToken},
    {"&&", 2, KAmpersandAmpersandToken},
    {"||", 2, KBarBarToken},
    {"??", 2, KQuestionQuestionToken},
    {"+=", 2, KPlusEqualsToken},
    {"-=", 2, KMinusEqualsToken},
    {"*=", 2, KAsteriskEqualsToken},
    {"/=", 2, KSlashEqualsToken},
    {"%=", 2, KPercentEqualsToken},
    {"&=", 2, KAmpersandEqualsToken},
    {"|=", 2, KBarEqualsToken},
    {"^=", 2, KCaretEqualsToken},
    {".", 1, KDotToken},
    {";", 1, KSemicolonToken},
    {",", 1, KCommaToken},
    {"+", 1, KPlusToken},
    {"-", 1, KMinusToken},
    {"*", 1, KAsteriskToken},
    {"/", 1, KSlashToken},
    {"%", 1, KPercentToken},
    {"&", 1, KAmpersandToken},
    {"|", 1, KBarToken},
    {"^", 1, KCaretToken},
    {"!", 1, KExclamationToken},
    {"~", 1, KTildeToken},
    {"?", 1, KQuestionToken},
    {":", 1, KColonToken},
    {"@", 1, KAtToken},
    {"`", 1, KBacktickToken},
    {"#", 1, KHashToken},
    {"=", 1, KEqualsToken},
};
static uint32_t v2_utf16_count(_array const char *s, uint32_t n)
  _requires(s._length >= n && n <= 0x7fffffffu)
  _ensures(return <= n * 2u && (n == 0u ==> return == 0u))
{
  uint32_t units = 0;
  uint32_t i = 0;
  while (i < n)
    _invariant(_live(i) && _live(units))
    _invariant(i <= n && units <= i * 2u && s._length >= n)
    _decreases(n - i)
  {
    unsigned c = (unsigned char)s[i];
    if ((c & 192u) != 128u)
      units += 1u + (c >= 240u ? 1u : 0u);
    i++;
  }
  return units;
}
uint32_t v2_utf16(const char *s, uint32_t n) { return v2_utf16_count(s, n); }
static unsigned v2_byte_at(_array const char *s, uint32_t size, uint32_t i)
  _requires(s._length >= size)
  _ensures((i >= size ==> return == 0u) && (i < size ==> return == (unsigned)(unsigned char)s[i]) && return <= 255u)
{
  return i < size ? (unsigned)(unsigned char)s[i] : 0u;
}
static unsigned at(const V2LexerState *l, uint32_t i) { return v2_byte_at(l->s, l->size, i); }
static unsigned v2_utf8_decode(_array const char *s, uint32_t size, uint32_t i, _out unsigned *width)
  _requires(s._length >= size)
  _ensures(*width >= 1u && *width <= 4u &&
           (i < size ==> *width <= size - i) &&
           (i >= size ==> (return == 0u && *width == 1u)) &&
           return <= 0x10ffffu &&
           !(return >= 0xd800u && return <= 0xdfffu))
{
  unsigned c = v2_byte_at(s, size, i);
  *width = 1u;
  if (c < 128u)
    return c;
  if (c < 194u || c > 244u)
    return 0xfffdu;
  unsigned n = c < 224u ? 2u : c < 240u ? 3u : 4u;
  if (size - i < n)
    return 0xfffdu;
  unsigned value = c & (127u >> n);
  unsigned j = 1u;
  while (j < n)
    _invariant(_live(j) && _live(value))
    _invariant(j >= 1u && j <= n && n <= 4u && i < size && n <= size - i && s._length >= size)
    _decreases(n - j)
  {
    unsigned b = v2_byte_at(s, size, i + j);
    if ((b & 192u) != 128u)
      return 0xfffdu;
    value = value * 64u + (b & 63u);
    j++;
  }
  if ((n == 3u && value < 2048u) || (n == 4u && value < 65536u) || value > 0x10ffffu || (value >= 0xd800u && value <= 0xdfffu))
    return 0xfffdu;
  *width = n;
  return value;
}
static unsigned rune(V2LexerState *l, uint32_t i, unsigned *width) {
  return v2_utf8_decode(l->s, l->size, i, width);
}
static bool line(unsigned c)
  _ensures(return == (c == 10u || c == 13u || c == 0x2028u || c == 0x2029u))
{
  return c == 10u || c == 13u || c == 0x2028u || c == 0x2029u;
}
static bool space(unsigned c)
  _ensures(return == (c == 10u || c == 13u || c == 0x2028u || c == 0x2029u ||
                      c == 32u || c == 9u || c == 11u || c == 12u || c == 160u ||
                      c == 0xfeffu || c == 0x1680u || (c >= 0x2000u && c <= 0x200au) ||
                      c == 0x202fu || c == 0x205fu || c == 0x3000u))
{
  return line(c) || c == 32u || c == 9u || c == 11u || c == 12u || c == 160u || c == 0xfeffu || c == 0x1680u ||
         (c >= 0x2000u && c <= 0x200au) || c == 0x202fu || c == 0x205fu || c == 0x3000u;
}
static bool v2_is_digit(unsigned c)
  _ensures(return == (c >= 48u && c <= 57u))
{
  return c >= '0' && c <= '9';
}
static bool v2_is_hex_digit(unsigned c)
  _ensures(return == ((c >= 48u && c <= 57u) || (c >= 65u && c <= 70u) || (c >= 97u && c <= 102u)))
{
  return (c >= '0' && c <= '9') || (c >= 'A' && c <= 'F') || (c >= 'a' && c <= 'f');
}
static unsigned v2_hex_value(unsigned c)
  _requires((c >= 48u && c <= 57u) || (c >= 65u && c <= 70u) || (c >= 97u && c <= 102u))
  _ensures(return < 16u)
{
  if (c >= '0' && c <= '9')
    return c - '0';
  if (c >= 'A' && c <= 'F')
    return c - 'A' + 10u;
  return c - 'a' + 10u;
}
static bool ident(unsigned c)
  _ensures(return == (c == 95u || c == 36u ||
                      (c >= 48u && c <= 57u) ||
                      (c >= 65u && c <= 90u) ||
                      (c >= 97u && c <= 122u) ||
                      c >= 128u))
{
  return c == '_' || c == '$' ||
         (c >= '0' && c <= '9') ||
         (c >= 'A' && c <= 'Z') ||
         (c >= 'a' && c <= 'z') ||
         c >= 128u;
}
static bool identifier_char(unsigned code, bool first) {
  return v2_unicode_is_id_char(identifier_bounds, sizeof identifier_bounds / sizeof *identifier_bounds, code, first);
}
static uint32_t v2_scan_jsx_text(_array const char *s, uint32_t size, uint32_t i)
  _requires(s._length >= size && i <= size)
  _ensures(return >= i && return <= size &&
           (return < size ==> ((unsigned char)s[return] == 60u || (unsigned char)s[return] == 123u)))
{
  uint32_t p = i;
  while (p < size && (unsigned char)s[p] != '<' && (unsigned char)s[p] != '{')
    _invariant(_live(p))
    _invariant(p >= i && p <= size && s._length >= size)
    _decreases(size - p)
  {
    p++;
  }
  return p;
}
static uint32_t v2_scan_line_comment(_array const char *s, uint32_t size, uint32_t i)
  _requires(s._length >= size && i <= size)
  _ensures(return >= i && return <= size)
{
  uint32_t p = i;
  while (p < size)
    _invariant(_live(p))
    _invariant(p >= i && p <= size && s._length >= size)
    _decreases(size - p)
  {
    unsigned w = 1u;
    unsigned c = v2_utf8_decode(s, size, p, &w);
    if (line(c))
      break;
    p += w;
  }
  return p;
}
static uint32_t v2_scan_block_comment(_array const char *s, uint32_t size, uint32_t i, _out bool *saw_newline)
  _requires(s._length >= size && i <= size)
  _ensures(return >= i && return <= size)
{
  uint32_t p = i;
  bool nl = false;
  while (p < size)
    _invariant(_live(p) && _live(nl))
    _invariant(p >= i && p <= size && s._length >= size)
    _decreases(size - p)
  {
    if ((unsigned char)s[p] == '*' && v2_byte_at(s, size, p + 1u) == '/')
      break;
    unsigned w = 1u;
    unsigned c = v2_utf8_decode(s, size, p, &w);
    if (line(c))
      nl = true;
    p += w;
  }
  *saw_newline = nl;
  return p;
}
static uint32_t v2_scan_string(_array const char *s, uint32_t size, uint32_t i, unsigned quote, bool tag_mode, _out bool *terminated)
  _requires(s._length >= size && i <= size)
  _ensures(return >= i && return <= size && (*terminated ==> return > i))
{
  uint32_t p = i;
  *terminated = false;
  while (p < size)
    _invariant(_live(p))
    _invariant(p >= i && p <= size && s._length >= size)
    _decreases(size - p)
  {
    unsigned c = (unsigned char)s[p];
    if (c == quote) {
      *terminated = true;
      return p + 1u;
    }
    if (!tag_mode && (c == 10u || c == 13u))
      break;
    uint32_t step = 1u;
    if (!tag_mode && c == 92u)
      _ensures(step >= 1u && step <= size - p && s._length >= size)
    {
      unsigned b1 = v2_byte_at(s, size, p + 1u);
      if (b1 != 0u)
        _ensures(step >= 1u && step <= size - p && s._length >= size)
      {
        step = 2u;
        if (b1 == 13u) {
          unsigned b2 = v2_byte_at(s, size, p + 2u);
          if (b2 == 10u)
            step = 3u;
        }
      } else {
        step = 1u;
      }
    }
    p += step;
  }
  *terminated = false;
  return p;
}
static uint32_t v2_scan_template(_array const char *s, uint32_t size, uint32_t i, _out uint32_t *status)
  _requires(s._length >= size && i <= size)
  _ensures(return >= i && return <= size && *status <= 2u &&
           (*status == 0u ==> return == size) &&
           (*status == 1u ==> return > i) &&
           (*status == 2u ==> return >= i + 2u))
{
  uint32_t p = i;
  *status = 0u;
  while (p < size)
    _invariant(_live(p))
    _invariant(p >= i && p <= size && s._length >= size)
    _decreases(size - p)
  {
    unsigned c = (unsigned char)s[p];
    if (c == 96u) {
      *status = 1u;
      return p + 1u;
    }
    if (c == 36u && v2_byte_at(s, size, p + 1u) == 123u) {
      *status = 2u;
      return p + 2u;
    }
    if (c == 92u && v2_byte_at(s, size, p + 1u) != 0u)
      p++;
    p++;
  }
  *status = 0u;
  return p;
}
static uint32_t v2_scan_dec_digits(_array const char *s, uint32_t size, uint32_t i)
  _requires(s._length >= size && i <= size)
  _ensures(return >= i && return <= size)
{
  uint32_t p = i;
  while (p < size && (v2_is_digit((unsigned char)s[p]) || (unsigned char)s[p] == '_'))
    _invariant(_live(p))
    _invariant(p >= i && p <= size && s._length >= size)
    _decreases(size - p)
  {
    p++;
  }
  return p;
}
static uint32_t v2_scan_hex_digits(_array const char *s, uint32_t size, uint32_t i)
  _requires(s._length >= size && i <= size)
  _ensures(return >= i && return <= size)
{
  uint32_t p = i;
  while (p < size && (v2_is_hex_digit((unsigned char)s[p]) || (unsigned char)s[p] == '_'))
    _invariant(_live(p))
    _invariant(p >= i && p <= size && s._length >= size)
    _decreases(size - p)
  {
    p++;
  }
  return p;
}
static uint32_t v2_scan_exponent(_array const char *s, uint32_t size, uint32_t i)
  _requires(s._length >= size && i <= size)
  _ensures(return >= i && return <= size)
{
  if (i >= size || ((unsigned char)s[i] != 'e' && (unsigned char)s[i] != 'E'))
    return i;
  uint32_t q = i + 1u;
  if (q < size && ((unsigned char)s[q] == '-' || (unsigned char)s[q] == '+'))
    return v2_scan_dec_digits(s, size, q + 1u);
  return v2_scan_dec_digits(s, size, q);
}
static uint32_t v2_scan_number(_array const char *s, uint32_t size, uint32_t i, _out bool *is_bigint)
  _requires(s._length >= size && i <= size)
  _ensures(return >= i && return <= size && (*is_bigint ==> return > i))
{
  if (size - i >= 2u && (unsigned char)s[i] == '0') {
    unsigned c1 = (unsigned char)s[i + 1u];
    if (c1 == 'x' || c1 == 'X' || c1 == 'b' || c1 == 'B' || c1 == 'o' || c1 == 'O') {
      uint32_t hp = v2_scan_hex_digits(s, size, i + 2u);
      if (hp < size && (unsigned char)s[hp] == 'n') {
        *is_bigint = true;
        return hp + 1u;
      }
      *is_bigint = false;
      return hp;
    }
  }
  uint32_t p1 = v2_scan_dec_digits(s, size, i);
  uint32_t p2 = (p1 < size && (unsigned char)s[p1] == '.') ? v2_scan_dec_digits(s, size, p1 + 1u) : p1;
  uint32_t p3 = v2_scan_exponent(s, size, p2);
  if (p3 < size && (unsigned char)s[p3] == 'n') {
    *is_bigint = true;
    return p3 + 1u;
  }
  *is_bigint = false;
  return p3;
}
static V2AstKind v2_scan_greater(_array const char *s, uint32_t size, uint32_t start, _out uint32_t *out_end)
  _requires(s._length >= size && start < size)
  _ensures(*out_end >= start + 1u && *out_end <= size && *out_end - start <= 4u)
{
  uint32_t p = start + 1u;
  if (p < size && (unsigned char)s[p] == '>') {
    p++;
    if (p < size && (unsigned char)s[p] == '>') {
      p++;
      if (p < size && (unsigned char)s[p] == '=') {
        *out_end = p + 1u;
        return KGreaterThanGreaterThanGreaterThanEqualsToken;
      }
      *out_end = p;
      return KGreaterThanGreaterThanGreaterThanToken;
    }
    if (p < size && (unsigned char)s[p] == '=') {
      *out_end = p + 1u;
      return KGreaterThanGreaterThanEqualsToken;
    }
    *out_end = p;
    return KGreaterThanGreaterThanToken;
  }
  if (p < size && (unsigned char)s[p] == '=') {
    *out_end = p + 1u;
    return KGreaterThanEqualsToken;
  }
  *out_end = p;
  return KGreaterThanToken;
}
static uint32_t v2_scan_regex(_array const char *s, uint32_t size, uint32_t start, _out bool *terminated)
  _requires(s._length >= size && start <= size)
  _ensures(return >= start && return <= size && (*terminated ==> return > start))
{
  uint32_t i = start;
  bool set = false;
  *terminated = false;
  while (i < size)
    _invariant(_live(i) && _live(set))
    _invariant(i >= start && i <= size && s._length >= size)
    _decreases(size - i)
  {
    unsigned w = 1u;
    unsigned c_rune = v2_utf8_decode(s, size, i, &w);
    if (line(c_rune))
      break;
    unsigned c = (unsigned char)s[i];
    if (c == '/' && !set) {
      i++;
      while (i < size)
        _invariant(_live(i))
        _invariant(i > start && i <= size && s._length >= size)
        _decreases(size - i)
      {
        unsigned fc = (unsigned char)s[i];
        if (!ident(fc))
          break;
        unsigned fw = 1u;
        unsigned fr = v2_utf8_decode(s, size, i, &fw);
        if (space(fr))
          break;
        i += fw;
      }
      *terminated = true;
      return i;
    }
    if (c == '[')
      set = true;
    if (c == ']')
      set = false;
    if (c == '\\' && v2_byte_at(s, size, i + 1u) != 0u)
      i++;
    i++;
  }
  *terminated = false;
  return i;
}
#define C at(l, i)
#define N at(l, i + 1)
void v2_template(V2LexerState *l) {
  bool head = l->s[l->start] == 96;
  uint32_t status = 0;
  l->end = v2_scan_template(l->s, l->size, l->start + 1u, &status);
  if (status == 1u) {
    l->kind = head ? KNoSubstitutionTemplateLiteral : KTemplateTail;
  } else if (status == 2u) {
    l->kind = head ? KTemplateHead : KTemplateMiddle;
  } else {
    l->kind = head ? KNoSubstitutionTemplateLiteral : KTemplateTail;
    l->invalid = true;
  }
}
void v2_regex(V2LexerState *l) {
  l->kind = KRegularExpressionLiteral;
  bool terminated = false;
  l->end = v2_scan_regex(l->s, l->size, l->start + 1u, &terminated);
  if (!terminated)
    l->invalid = true;
}
void v2_greater(V2LexerState *l) {
  uint32_t end = 0;
  l->kind = v2_scan_greater(l->s, l->size, l->start, &end);
  l->end = end;
}
void v2_next(V2LexerState *l) {
  uint32_t i = l->pos = l->end;
  l->newline = l->doc = l->invalid = false;
  V2Mode mode = l->modes[l->level];
  unsigned w, c;
  if (mode == V2Text && i < l->size && C != '<' && C != '{') {
    l->start = i;
    l->kind = KJsxText;
    l->end = v2_scan_jsx_text(l->s, l->size, i);
    return;
  }
  while (i < l->size) {
    unsigned char ch = (unsigned char)l->s[i];
    if (ch == ' ' || ch == '\t' || ch == '\v' || ch == '\f') {
      i++;
      continue;
    }
    if (ch == '\n' || ch == '\r') {
      l->newline = true;
      i++;
      continue;
    }
    if (ch >= 128) {
      c = rune(l, i, &w);
      if (space(c)) {
        l->newline |= line(c);
        i += w;
        continue;
      }
    }
    if ((C == '/' && N == '/') || (!i && C == '#' && N == '!')) {
      i = v2_scan_line_comment(l->s, l->size, i + 2u);
      continue;
    }
    if (C == '/' && N == '*') {
      i += 2;
      l->doc |= C == '*' && N != '/';
      bool saw_nl = false;
      i = v2_scan_block_comment(l->s, l->size, i, &saw_nl);
      l->newline |= saw_nl;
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
    bool terminated = false;
    i = v2_scan_string(l->s, l->size, i + 1u, c, mode == V2Tag, &terminated);
    if (!terminated)
      l->invalid = true;
  } else if (v2_is_digit(c) || (c == '.' && v2_is_digit(N))) {
    bool is_bigint = false;
    i = v2_scan_number(l->s, l->size, i, &is_bigint);
    l->kind = is_bigint ? KBigIntLiteral : KNumericLiteral;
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
        while (v2_is_hex_digit(C) && (braced || i - begin < 4)) {
          if (code <= 0x10ffff)
            code = code * 16 + v2_hex_value(C);
          i++;
        }
        if (!identifier_char(code, begin == first + 2 + braced))
          l->invalid = true;
        if (braced && C == '}')
          i++;
        else if (braced || i - begin != 4)
          l->invalid = true;
      } else if (ident(C) || (mode == V2Tag && C == '-')) {
        unsigned char ch = (unsigned char)l->s[i];
        if (ch < 128) {
          if (!((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9' && i > first) ||
                ch == '_' || ch == '$' || (mode == V2Tag && ch == '-')))
            break;
          i++;
        } else {
          unsigned value = rune(l, i, &w);
          if (!identifier_char(value, i == first) && !(mode == V2Tag && C == '-'))
            break;
          i += w;
        }
      } else
        break;
    }
    if (i == first)
      l->invalid = true;
    if (i == l->start) {
      i++;
      l->invalid = true;
    }
    if (c >= 'a' && c <= 'z') {
      size_t n = i - l->start;
      if (n >= 2 && n <= 11) {
        size_t lo = kw_start[c - 'a'], hi = kw_start[c - 'a' + 1];
        for (size_t j = lo; j < hi; j++) {
          if (keywords[j].len == n && !memcmp(keywords[j].text, l->s + l->start, n)) {
            l->kind = keywords[j].kind;
            break;
          }
        }
      }
    }
  } else {
    l->kind = KUnknown;
    for (size_t j = 0; j < sizeof punctuation / sizeof *punctuation; j++) {
      const char *t = punctuation[j].text;
      if ((unsigned char)*t != c)
        continue;
      size_t n = punctuation[j].len;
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
