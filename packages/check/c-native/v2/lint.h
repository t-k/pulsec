#pragma once
/* Type-aware lint pass over the v2 AST, TypeGraph, and recorded node types.
   Included by v2/check.c right before finish_module(). */

/* ===== PAL-proved pure verdict & classification kernels ===== */

static bool v2_lint_is_assignment_op(uint16_t op)
  _ensures(return == (op == KEqualsToken || op == KPlusEqualsToken ||
                      op == KMinusEqualsToken || op == KAsteriskEqualsToken ||
                      op == KAsteriskAsteriskEqualsToken || op == KSlashEqualsToken ||
                      op == KPercentEqualsToken || op == KLessThanLessThanEqualsToken ||
                      op == KGreaterThanGreaterThanEqualsToken ||
                      op == KGreaterThanGreaterThanGreaterThanEqualsToken ||
                      op == KAmpersandEqualsToken || op == KBarEqualsToken ||
                      op == KBarBarEqualsToken || op == KAmpersandAmpersandEqualsToken ||
                      op == KQuestionQuestionEqualsToken || op == KCaretEqualsToken))
{
  return op == KEqualsToken || op == KPlusEqualsToken ||
         op == KMinusEqualsToken || op == KAsteriskEqualsToken ||
         op == KAsteriskAsteriskEqualsToken || op == KSlashEqualsToken ||
         op == KPercentEqualsToken || op == KLessThanLessThanEqualsToken ||
         op == KGreaterThanGreaterThanEqualsToken ||
         op == KGreaterThanGreaterThanGreaterThanEqualsToken ||
         op == KAmpersandEqualsToken || op == KBarEqualsToken ||
         op == KBarBarEqualsToken || op == KAmpersandAmpersandEqualsToken ||
         op == KQuestionQuestionEqualsToken || op == KCaretEqualsToken;
}

static bool v2_lint_is_logical_cond_op(uint16_t op)
  _ensures(return == (op == KAmpersandAmpersandToken || op == KBarBarToken))
{
  return op == KAmpersandAmpersandToken || op == KBarBarToken;
}

static bool v2_lint_is_non_value_call_child(uint16_t ck)
  _ensures(return == (ck == KQuestionDotToken || ck == KTypeReference || ck == KTypeLiteral ||
                      ck == KUnionType || ck == KIntersectionType || ck == KArrayType ||
                      ck == KTupleType || ck == KFunctionType || ck == KIndexedAccessType ||
                      ck == KTypeQuery || ck == KParenthesizedType || ck == KLiteralType ||
                      ck == KAnyKeyword || ck == KUnknownKeyword || ck == KNumberKeyword ||
                      ck == KStringKeyword || ck == KBooleanKeyword || ck == KVoidKeyword ||
                      ck == KUndefinedKeyword || ck == KNeverKeyword || ck == KObjectKeyword ||
                      ck == KSymbolKeyword || ck == KBigIntKeyword))
{
  return ck == KQuestionDotToken || ck == KTypeReference || ck == KTypeLiteral ||
         ck == KUnionType || ck == KIntersectionType || ck == KArrayType ||
         ck == KTupleType || ck == KFunctionType || ck == KIndexedAccessType ||
         ck == KTypeQuery || ck == KParenthesizedType || ck == KLiteralType ||
         ck == KAnyKeyword || ck == KUnknownKeyword || ck == KNumberKeyword ||
         ck == KStringKeyword || ck == KBooleanKeyword || ck == KVoidKeyword ||
         ck == KUndefinedKeyword || ck == KNeverKeyword || ck == KObjectKeyword ||
         ck == KSymbolKeyword || ck == KBigIntKeyword;
}

static bool v2_lint_is_always_non_thenable_kind(uint32_t kind)
  _ensures(return == (kind == TYPE_VOID || kind == TYPE_UNDEFINED || kind == TYPE_NULL ||
                      kind == TYPE_BOOLEAN || kind == TYPE_NUMBER || kind == TYPE_STRING ||
                      kind == TYPE_SYMBOL || kind == TYPE_BIGINT || kind == TYPE_LITERAL ||
                      kind == TYPE_TEMPLATE || kind == TYPE_ENUM || kind == TYPE_UNIQUE ||
                      kind == TYPE_ARRAY || kind == TYPE_TUPLE || kind == TYPE_FUNCTION ||
                      kind == TYPE_REGEXP || kind == TYPE_DATE || kind == TYPE_STRINGS ||
                      kind == TYPE_MATCH || kind == TYPE_MATCH_GROUPS || kind == TYPE_GROUPS ||
                      kind == TYPE_EXCEPTION || kind == TYPE_CONSTRUCTOR || kind == TYPE_OBJECT))
{
  return kind == TYPE_VOID || kind == TYPE_UNDEFINED || kind == TYPE_NULL ||
         kind == TYPE_BOOLEAN || kind == TYPE_NUMBER || kind == TYPE_STRING ||
         kind == TYPE_SYMBOL || kind == TYPE_BIGINT || kind == TYPE_LITERAL ||
         kind == TYPE_TEMPLATE || kind == TYPE_ENUM || kind == TYPE_UNIQUE ||
         kind == TYPE_ARRAY || kind == TYPE_TUPLE || kind == TYPE_FUNCTION ||
         kind == TYPE_REGEXP || kind == TYPE_DATE || kind == TYPE_STRINGS ||
         kind == TYPE_MATCH || kind == TYPE_MATCH_GROUPS || kind == TYPE_GROUPS ||
         kind == TYPE_EXCEPTION || kind == TYPE_CONSTRUCTOR || kind == TYPE_OBJECT;
}

/* 本体の型を見るルールが、下の3つの構文だけに報告する組み合わせかどうか。
   残りの3ルールは条件式・代入・引数なども見るので、対象の構文がないことを理由に本体を省けない。 */
static bool v2_lint_rules_body_skippable(bool lint, bool misused, bool switches, bool conditions)
  _ensures(return == (lint && !misused && !switches && !conditions))
{
  return lint && !misused && !switches && !conditions;
}

/* ルールが報告し得る場所の種類。ルールの有効・無効によらず、構文だけで決まる。 */
enum { LINT_SITE_DEBUGGER = 1, LINT_SITE_FLOATING = 2, LINT_SITE_AWAIT = 4 };

/* その節だけの種類。settledは、式文の値がPromiseにならないと構文だけで分かること。式文以外では読まない。 */
static uint8_t v2_lint_site_bits(uint16_t kind, bool settled)
  _ensures((return == 1u) == (kind == KDebuggerStatement))
  _ensures((return == 2u) == (kind == KExpressionStatement && !settled))
  _ensures((return == 4u) == (kind == KAwaitExpression))
  _ensures(return == 0u || return == 1u || return == 2u || return == 4u)
{
  if (kind == KDebuggerStatement)
    return LINT_SITE_DEBUGGER;
  if (kind == KExpressionStatement && !settled)
    return LINT_SITE_FLOATING;
  if (kind == KAwaitExpression)
    return LINT_SITE_AWAIT;
  return 0u;
}

/* 部分木に、式の型を見ないと判定できない場所があるか。no-debuggerは構文だけで報告できるので含めない。 */
static bool v2_lint_sites_need_types(uint8_t mask, bool floating, bool await_thenable)
  _ensures(return == ((floating && (mask / 2u) % 2u == 1u) || (await_thenable && (mask / 4u) % 2u == 1u)))
{
  return (floating && (mask / 2u) % 2u == 1u) || (await_thenable && (mask / 4u) % 2u == 1u);
}

/* 部分木に、有効なルールが報告し得る場所があるか。 */
static bool v2_lint_sites_reportable(uint8_t mask, bool debugger, bool floating, bool await_thenable)
  _ensures(return == ((debugger && mask % 2u == 1u) || (floating && (mask / 2u) % 2u == 1u) ||
                      (await_thenable && (mask / 4u) % 2u == 1u)))
{
  return (debugger && mask % 2u == 1u) || (floating && (mask / 2u) % 2u == 1u) ||
         (await_thenable && (mask / 4u) % 2u == 1u);
}

/* 値がPromiseにならないことが、オペランドの型によらず構文だけで決まる式。
   opは二項演算子の種類で、二項式以外では読まない。calleeは呼び出し先の種類で、呼び出し以外では読まない。 */
static bool v2_lint_is_settled_expr_kind(uint16_t kind, uint16_t op, uint16_t callee)
  _ensures(return == (kind == KVoidExpression || kind == KDeleteExpression || kind == KTypeOfExpression ||
                      kind == KPrefixUnaryExpression || kind == KPostfixUnaryExpression ||
                      kind == KStringLiteral || kind == KNumericLiteral || kind == KBigIntLiteral ||
                      kind == KNoSubstitutionTemplateLiteral || kind == KTemplateExpression ||
                      kind == KTrueKeyword || kind == KFalseKeyword || kind == KNullKeyword ||
                      (kind == KCallExpression && callee == KSuperKeyword) ||
                      (kind == KBinaryExpression &&
                       (op == KEqualsToken || op == KPlusEqualsToken ||
                        op == KMinusEqualsToken || op == KAsteriskEqualsToken ||
                        op == KAsteriskAsteriskEqualsToken || op == KSlashEqualsToken ||
                        op == KPercentEqualsToken || op == KLessThanLessThanEqualsToken ||
                        op == KGreaterThanGreaterThanEqualsToken ||
                        op == KGreaterThanGreaterThanGreaterThanEqualsToken ||
                        op == KAmpersandEqualsToken || op == KBarEqualsToken ||
                        op == KBarBarEqualsToken || op == KAmpersandAmpersandEqualsToken ||
                        op == KQuestionQuestionEqualsToken || op == KCaretEqualsToken))))
{
  return kind == KVoidExpression || kind == KDeleteExpression || kind == KTypeOfExpression ||
         kind == KPrefixUnaryExpression || kind == KPostfixUnaryExpression ||
         kind == KStringLiteral || kind == KNumericLiteral || kind == KBigIntLiteral ||
         kind == KNoSubstitutionTemplateLiteral || kind == KTemplateExpression ||
         kind == KTrueKeyword || kind == KFalseKeyword || kind == KNullKeyword ||
         (kind == KCallExpression && callee == KSuperKeyword) ||
         (kind == KBinaryExpression && v2_lint_is_assignment_op(op));
}

/* Returns: 0 = ok, 1 = report floating, 2 = decline. */
static uint8_t v2_lint_floating_verdict(bool handled, uint8_t thenable_state)
  _requires(thenable_state <= 2u)
  _ensures(return <= 2u)
  _ensures(handled ==> return == 0u)
  _ensures((!handled && thenable_state == 0u) ==> return == 0u)
  _ensures((!handled && thenable_state == 1u) ==> return == 1u)
  _ensures((!handled && thenable_state == 2u) ==> return == 2u)
{
  if (handled)
    return 0u;
  return thenable_state;
}

/* Returns: 0 = ok, 1 = report await-thenable, 2 = decline. */
static uint8_t v2_lint_await_verdict(bool is_any_unknown_never, uint8_t thenable_state)
  _requires(thenable_state <= 2u)
  _ensures(return <= 2u)
  _ensures(is_any_unknown_never ==> return == 0u)
  _ensures((!is_any_unknown_never && thenable_state == 1u) ==> return == 0u)
  _ensures((!is_any_unknown_never && thenable_state == 0u) ==> return == 1u)
  _ensures((!is_any_unknown_never && thenable_state == 2u) ==> return == 2u)
{
  if (is_any_unknown_never)
    return 0u;
  if (thenable_state == 1u)
    return 0u;
  if (thenable_state == 0u)
    return 1u;
  return 2u;
}

/* Returns: 0 = ok, 1 = report misused-promises, 2 = decline. */
static uint8_t v2_lint_misused_verdict(uint8_t thenable_state)
  _requires(thenable_state <= 2u)
  _ensures(return <= 2u)
  _ensures((thenable_state == 0u) ==> return == 0u)
  _ensures((thenable_state == 1u) ==> return == 1u)
  _ensures((thenable_state == 2u) ==> return == 2u)
{
  return thenable_state;
}

/* Returns: 0 = ok, 1 = report void-return, 2 = decline. */
static uint8_t v2_lint_void_return_verdict(uint8_t expects_void, uint8_t returns_thenable)
  _requires(expects_void <= 2u && returns_thenable <= 2u)
  _ensures(return <= 2u)
  _ensures((expects_void == 0u) ==> return == 0u)
  _ensures((expects_void == 2u) ==> return == 2u)
  _ensures((expects_void == 1u && returns_thenable == 0u) ==> return == 0u)
  _ensures((expects_void == 1u && returns_thenable == 1u) ==> return == 1u)
  _ensures((expects_void == 1u && returns_thenable == 2u) ==> return == 2u)
{
  if (expects_void == 0u)
    return 0u;
  if (expects_void == 2u)
    return 2u;
  return returns_thenable;
}

/* Returns: 0 = ok, 1 = report non-exhaustive. */
static uint8_t v2_lint_switch_verdict(bool has_default, uint32_t total_members, uint32_t missing_count)
  _ensures(return <= 1u)
  _ensures((has_default || total_members == 0u || missing_count == 0u) ==> return == 0u)
  _ensures((!has_default && total_members > 0u && missing_count > 0u) ==> return == 1u)
{
  if (has_default || total_members == 0u || missing_count == 0u)
    return 0u;
  return 1u;
}

/* Returns: 0 = ok, 1 = always truthy, 2 = always falsy, 3 = decline. */
static uint8_t v2_lint_truthiness_verdict(bool skip_any_unknown, bool has_ambiguous,
                                          bool has_truthy, bool has_falsy,
                                          bool is_constant_loop)
  _ensures(return <= 3u)
  _ensures(skip_any_unknown ==> return == 0u)
  _ensures((!skip_any_unknown && has_ambiguous) ==> return == 3u)
  _ensures((!skip_any_unknown && !has_ambiguous && has_truthy && has_falsy) ==> return == 0u)
  _ensures((!skip_any_unknown && !has_ambiguous && has_truthy && !has_falsy && is_constant_loop) ==> return == 0u)
  _ensures((!skip_any_unknown && !has_ambiguous && has_truthy && !has_falsy && !is_constant_loop) ==> return == 1u)
  _ensures((!skip_any_unknown && !has_ambiguous && !has_truthy && has_falsy) ==> return == 2u)
  _ensures((!skip_any_unknown && !has_ambiguous && !has_truthy && !has_falsy) ==> return == 0u)
{
  if (skip_any_unknown)
    return 0u;
  if (has_ambiguous)
    return 3u;
  if (has_truthy && has_falsy)
    return 0u;
  if (has_truthy)
    return is_constant_loop ? 0u : 1u;
  if (has_falsy)
    return 2u;
  return 0u;
}

/* Returns: 0 = ok, 1 = never nullish, 2 = always nullish, 3 = decline. */
static uint8_t v2_lint_nullish_verdict(bool skip_any_unknown, bool has_ambiguous,
                                       bool has_nullish, bool has_non_nullish)
  _ensures(return <= 3u)
  _ensures(skip_any_unknown ==> return == 0u)
  _ensures((!skip_any_unknown && has_ambiguous) ==> return == 3u)
  _ensures((!skip_any_unknown && !has_ambiguous && has_nullish && has_non_nullish) ==> return == 0u)
  _ensures((!skip_any_unknown && !has_ambiguous && !has_nullish && has_non_nullish) ==> return == 1u)
  _ensures((!skip_any_unknown && !has_ambiguous && has_nullish && !has_non_nullish) ==> return == 2u)
  _ensures((!skip_any_unknown && !has_ambiguous && !has_nullish && !has_non_nullish) ==> return == 0u)
{
  if (skip_any_unknown)
    return 0u;
  if (has_ambiguous)
    return 3u;
  if (has_nullish && has_non_nullish)
    return 0u;
  if (has_non_nullish)
    return 1u;
  if (has_nullish)
    return 2u;
  return 0u;
}

/* Returns: 0 = ok, 1 = unnecessary optional chain, 2 = decline. */
static uint8_t v2_lint_opt_chain_verdict(bool skip_any_unknown, bool has_ambiguous, bool has_nullish)
  _ensures(return <= 2u)
  _ensures(skip_any_unknown ==> return == 0u)
  _ensures((!skip_any_unknown && has_ambiguous) ==> return == 2u)
  _ensures((!skip_any_unknown && !has_ambiguous && has_nullish) ==> return == 0u)
  _ensures((!skip_any_unknown && !has_ambiguous && !has_nullish) ==> return == 1u)
{
  if (skip_any_unknown)
    return 0u;
  if (has_ambiguous)
    return 2u;
  return has_nullish ? 0u : 1u;
}

/* Nodes whose body runs separately from the code around it. */
static bool v2_lint_is_closure_kind(uint16_t kind)
  _ensures(return == (kind == KFunctionDeclaration || kind == KFunctionExpression ||
                      kind == KArrowFunction || kind == KMethodDeclaration ||
                      kind == KConstructor || kind == KGetAccessor ||
                      kind == KSetAccessor || kind == KPropertyDeclaration))
{
  return kind == KFunctionDeclaration || kind == KFunctionExpression ||
         kind == KArrowFunction || kind == KMethodDeclaration ||
         kind == KConstructor || kind == KGetAccessor ||
         kind == KSetAccessor || kind == KPropertyDeclaration;
}

/* Whether a node of this kind bounds the visibility of a `var` (block_scoped = false) or of a `let`. */
static bool v2_lint_is_scope_kind(uint16_t kind, bool block_scoped)
  _ensures(return == (kind == KSourceFile || kind == KModuleBlock || kind == KClassStaticBlockDeclaration ||
                      kind == KFunctionDeclaration || kind == KFunctionExpression ||
                      kind == KArrowFunction || kind == KMethodDeclaration ||
                      kind == KConstructor || kind == KGetAccessor || kind == KSetAccessor ||
                      (block_scoped && (kind == KBlock || kind == KCaseBlock || kind == KCatchClause ||
                                        kind == KForStatement || kind == KForInStatement ||
                                        kind == KForOfStatement))))
{
  return kind == KSourceFile || kind == KModuleBlock || kind == KClassStaticBlockDeclaration ||
         kind == KFunctionDeclaration || kind == KFunctionExpression ||
         kind == KArrowFunction || kind == KMethodDeclaration ||
         kind == KConstructor || kind == KGetAccessor || kind == KSetAccessor ||
         (block_scoped && (kind == KBlock || kind == KCaseBlock || kind == KCatchClause ||
                           kind == KForStatement || kind == KForInStatement ||
                           kind == KForOfStatement));
}

/* Classifies one step from an expression to its parent while looking for an assignment to it.
   Returns: 0 = not a write target, 1 = written here, 2 = decided by the parent (parentheses, patterns). */
static uint8_t v2_lint_write_step(uint16_t parent, uint16_t op, bool first, bool last, bool increment)
  _ensures(return <= 2u)
  _ensures((parent == KPostfixUnaryExpression) ==> return == 1u)
  _ensures((parent == KPrefixUnaryExpression) ==> return == (increment ? 1u : 0u))
  _ensures((parent == KBinaryExpression) ==>
           return == ((first && (op == KEqualsToken || op == KPlusEqualsToken ||
                                 op == KMinusEqualsToken || op == KAsteriskEqualsToken ||
                                 op == KAsteriskAsteriskEqualsToken || op == KSlashEqualsToken ||
                                 op == KPercentEqualsToken || op == KLessThanLessThanEqualsToken ||
                                 op == KGreaterThanGreaterThanEqualsToken ||
                                 op == KGreaterThanGreaterThanGreaterThanEqualsToken ||
                                 op == KAmpersandEqualsToken || op == KBarEqualsToken ||
                                 op == KBarBarEqualsToken || op == KAmpersandAmpersandEqualsToken ||
                                 op == KQuestionQuestionEqualsToken || op == KCaretEqualsToken)) ? 1u : 0u))
  _ensures((parent == KForInStatement || parent == KForOfStatement) ==> (return == 1u || return == 0u))
  _ensures((parent == KPropertyAssignment) ==> return == (last ? 2u : 0u))
  _ensures((parent == KShorthandPropertyAssignment) ==> return == (first ? 2u : 0u))
  _ensures((parent == KPropertyAccessExpression || parent == KElementAccessExpression ||
            parent == KCallExpression) ==> return == 0u)
{
  if (parent == KPostfixUnaryExpression)
    return 1u;
  if (parent == KPrefixUnaryExpression)
    return increment ? 1u : 0u;
  if (parent == KBinaryExpression)
    return first && v2_lint_is_assignment_op(op) ? 1u : 0u;
  if (parent == KForInStatement || parent == KForOfStatement)
    return first ? 1u : 0u;
  if (parent == KPropertyAssignment)
    return last ? 2u : 0u;
  if (parent == KShorthandPropertyAssignment || parent == KAsExpression || parent == KSatisfiesExpression)
    return first ? 2u : 0u;
  if (parent == KParenthesizedExpression || parent == KNonNullExpression || parent == KSpreadElement ||
      parent == KSpreadAssignment || parent == KArrayLiteralExpression || parent == KObjectLiteralExpression)
    return 2u;
  return 0u;
}

static bool v2_lint_is_opaque_type(TypeId id)
  _ensures(return == (id == TYPE_ANY || id == TYPE_UNKNOWN || id == TYPE_NEVER))
{
  return id == TYPE_ANY || id == TYPE_UNKNOWN || id == TYPE_NEVER;
}

/* A type parameter whose constraint is missing, unknown or any says nothing about its values. */
static bool v2_lint_is_unconstrained_param(uint32_t kind, TypeId base)
  _ensures(return == (kind == TYPE_PARAMETER &&
                      (base == 0u || base == TYPE_UNKNOWN || base == TYPE_ANY)))
{
  return kind == TYPE_PARAMETER && (base == 0u || base == TYPE_UNKNOWN || base == TYPE_ANY);
}

/* 呼び出しの結果がPromiseに包まれる関数か。async generatorはPromiseではなくAsyncGeneratorを返す。 */
static bool v2_lint_wraps_in_promise(bool async, bool generator)
  _ensures(return == (async && !generator))
{
  return async && !generator;
}

/* 本体の直前の子がこの種類なら、関数に戻り値の注釈はない。挙げていない種類は「注釈がある」と扱う。 */
static bool v2_lint_is_unannotated_tail(uint16_t kind)
  _ensures(return == (kind == KParameter || kind == KTypeParameter || kind == KIdentifier || kind == KAsteriskToken))
{
  return kind == KParameter || kind == KTypeParameter || kind == KIdentifier || kind == KAsteriskToken;
}

/* `then`の探し方。AWAITはawait-thenableの判定で、制約のない型引数のように中身が分からない型も
   thenableになり得るとみなす（engine.mtsのmayBeThenable）。交差型の部分はTypeScriptがプロパティとして引くので、
   PROPERTYに下げて調べる。CALLABLEはno-floating-promisesなど、呼び出せる`then`だけを数える判定。 */
enum { V2_THEN_CALLABLE = 0, V2_THEN_PROPERTY = 1, V2_THEN_AWAIT = 2 };

/* 中身について何も分からない型の判定。 */
static uint8_t v2_lint_opaque_thenable(uint8_t mode)
  _ensures(return == (mode == 2u ? 1u : 0u))
{
  return mode == 2u ? 1u : 0u;
}

/* 型を組み立てる部分（交差型の要素、継承元）を調べるときの探し方。 */
static uint8_t v2_lint_part_mode(uint8_t mode)
  _ensures(return == (mode == 2u ? 1u : mode))
{
  return mode == 2u ? 1u : mode;
}

/* ----- 本体を文単位で省く判定 ----- */

/* 呼び出しの結果が値を持たないか、プリミティブに限られる型か。any・unknown・object・neverは含めない。 */
static bool v2_lint_is_plain_result(TypeId id)
  _ensures(return == (id == TYPE_VOID || id == TYPE_UNDEFINED || id == TYPE_NULL || id == TYPE_BOOLEAN ||
                      id == TYPE_NUMBER || id == TYPE_STRING || id == TYPE_SYMBOL || id == TYPE_BIGINT))
{
  return id == TYPE_VOID || id == TYPE_UNDEFINED || id == TYPE_NULL || id == TYPE_BOOLEAN ||
         id == TYPE_NUMBER || id == TYPE_STRING || id == TYPE_SYMBOL || id == TYPE_BIGINT;
}

/* 呼び出しが必ず戻ると分かる結果の型の種類か。neverと、中身がneverになり得る型（型引数、未展開の型など）は含めない。 */
static bool v2_lint_is_returning_kind(uint32_t kind)
  _ensures(return == ((kind >= TYPE_UNKNOWN && kind <= TYPE_BIGINT && kind != TYPE_EXCEPTION && kind != TYPE_CONSTRUCTOR) ||
                      kind == TYPE_LITERAL || kind == TYPE_UNION || kind == TYPE_FUNCTION || kind == TYPE_RECORD ||
                      kind == TYPE_ARRAY || kind == TYPE_PROMISE || kind == TYPE_CLASS || kind == TYPE_TUPLE ||
                      kind == TYPE_LIB || kind == TYPE_COLLECTION))
{
  return (kind >= TYPE_UNKNOWN && kind <= TYPE_BIGINT && kind != TYPE_EXCEPTION && kind != TYPE_CONSTRUCTOR) ||
         kind == TYPE_LITERAL || kind == TYPE_UNION || kind == TYPE_FUNCTION || kind == TYPE_RECORD ||
         kind == TYPE_ARRAY || kind == TYPE_PROMISE || kind == TYPE_CLASS || kind == TYPE_TUPLE ||
         kind == TYPE_LIB || kind == TYPE_COLLECTION;
}

/* シグネチャの1つだけを見て、式文の呼び出しの引数を検査せずに済ませてよいか。settledは結果の型だけで判定が決まること、
   provisionalは結果がまだ仮の型であること、assertsは後の文の型を変えるasserts述語。
   引数の中の報告し得る場所は、計画の時点で調べる（v2_lint_plan_expression_statement）。 */
static bool v2_lint_call_sig_is_safe_skip(bool settled, bool provisional, bool asserts)
  _ensures(return == (settled && !provisional && !asserts))
{
  return settled && !provisional && !asserts;
}

/* 文の依存を調べた本体の中で、`asserts x is T`の呼び出しを無視してよいか。この述語が変えるのは引数xの型だけなので、
   引数の名前が、残りの検査で引くどの名前とも重ならなければ、後の文の型は変わらない。
   typed_argumentは、引数を対象にして型も書いた述語。`asserts x`は後の文を到達不能にし得るので、`asserts this`は対象が引数に現れないので含めない。 */
static bool v2_lint_can_ignore_assertion(bool typed_argument, bool live)
  _ensures(return == (typed_argument && !live))
{
  return typed_argument && !live;
}

/* クロージャの本体を、書かれた位置ですぐに検査すると、後ろの宣言を見落とすか。statementは宣言の文、closureはクロージャ、
   scope_firstとscopeは宣言の見える範囲の、最初と最後の節の番号（後順）。 */
static bool v2_lint_is_forward_declaration(uint32_t statement, uint32_t closure, uint32_t scope_first, uint32_t scope)
  _ensures(return == (statement > closure && scope_first <= closure && closure < scope))
{
  return statement > closure && scope_first <= closure && closure < scope;
}

/* 構文木をたどる再帰を続けてよい深さか。 */
static bool v2_lint_walk_depth_ok(unsigned depth)
  _ensures(return == (depth <= 256u))
{
  return depth <= 256u;
}

/* 文を丸ごと省けるか。省いても後の文の型と報告が変わらないのは、報告し得る場所がなく、生きている名前を作らず、変えもしないとき。 */
static bool v2_lint_can_skip_stmt(bool has_site, bool binds_live, bool writes_live)
  _ensures(return == (!has_site && !binds_live && !writes_live))
{
  return !has_site && !binds_live && !writes_live;
}

/* ifやループの条件だけを省き、中の文は検査してよいか。endlessは条件がなく終わらないループ、
   unevenはelseのあるifで片方だけが抜ける可能性。どちらも後の文の絞り込みに効くので省かない。 */
static bool v2_lint_can_skip_head(bool has_site, bool narrows_live, bool writes_live, bool endless, bool uneven)
  _ensures(return == (!has_site && !narrows_live && !writes_live && !endless && !uneven))
{
  return !has_site && !narrows_live && !writes_live && !endless && !uneven;
}

/* 条件を省いたifの後に、抜けずに進む経路がないか。 */
static bool v2_lint_branch_exits(bool has_else, bool then_exits, bool else_exits)
  _ensures(return == (has_else && then_exits && else_exits))
{
  return has_else && then_exits && else_exits;
}

/* 省きながら検査した結果を使ってよいか。省いた名前を引くか、型エラーを診断したら、省かない検査に戻す。 */
static bool v2_lint_accepts_slice(bool checked, bool trapped, bool diagnosed)
  _ensures(return == (checked && !trapped && !diagnosed))
{
  return checked && !trapped && !diagnosed;
}

/* 名前の集合に入れる値。0は空きを表すので使わない。変数の名前は奇数、プロパティの名前は0以外の偶数にして、両者を混ぜない。 */
static uint32_t v2_lint_name_key(uint32_t hash, bool property)
  _ensures(return != 0u)
  _ensures(!property ==> return % 2u == 1u && return / 2u == hash / 2u)
  _ensures(property ==> return % 2u == 0u && (hash >= 2u ==> return / 2u == hash / 2u))
{
  uint32_t base = (hash / 2u) * 2u;
  if (!property)
    return base + 1u;
  return base != 0u ? base : 2u;
}

/* 名前の集合を広げるときの大きさ。 */
static uint32_t v2_lint_names_capacity(uint32_t capacity)
  _ensures((capacity >= 32u && capacity <= 0x3fffffffu) ==> return == capacity * 2u)
  _ensures((capacity < 32u) ==> return == 64u)
  _ensures((capacity > 0x3fffffffu) ==> return == capacity)
{
  if (capacity < 32u)
    return 64u;
  return capacity <= 0x3fffffffu ? capacity * 2u : capacity;
}

/* 開番地法の表を、ハッシュ値の位置から末尾、先頭の順に調べて、最初に見つかるkeyか空きの位置を返す。どちらもなければcapacityを返す。 */
static uint32_t v2_lint_names_slot(_array const uint32_t *slots, uint32_t capacity, uint32_t key)
  _requires(slots._length == capacity && capacity > 0u)
  _ensures(return <= capacity)
  _ensures(return < capacity ==> (slots[return] == key || slots[return] == 0u))
  _ensures(_forall(uint32_t j, (j < capacity && j >= key % capacity && (return < key % capacity || j < return)) ==> (slots[j] != key && slots[j] != 0u)))
  _ensures(_forall(uint32_t j, (j < capacity && j < key % capacity && return < key % capacity && j < return) ==> (slots[j] != key && slots[j] != 0u)))
  _ensures(return == capacity ==> _forall(uint32_t j, j < capacity ==> (slots[j] != key && slots[j] != 0u)))
{
  uint32_t start = v2_check_index_start(key, capacity);
  uint32_t slot = start;
  while (slot < capacity)
    _invariant(slot >= start && slot <= capacity && start == key % capacity && slots._length == capacity)
    _invariant(_forall(uint32_t j, (j >= start && j < slot) ==> (slots[j] != key && slots[j] != 0u)))
    _decreases(capacity - slot)
  {
    if (slots[slot] == key || slots[slot] == 0u)
      return slot;
    slot = slot + 1u;
  }
  slot = 0u;
  while (slot < start)
    _invariant(slot <= start && start == key % capacity && slots._length == capacity)
    _invariant(_forall(uint32_t j, (j >= start && j < capacity) ==> (slots[j] != key && slots[j] != 0u)))
    _invariant(_forall(uint32_t j, j < slot ==> (slots[j] != key && slots[j] != 0u)))
    _decreases(start - slot)
  {
    if (slots[slot] == key || slots[slot] == 0u)
      return slot;
    slot = slot + 1u;
  }
  return capacity;
}

/* 部分木の節点を順に見るとき、値として読まれる名前か。プロパティ名は変数を指さない。 */
static bool v2_lint_is_value_name(uint16_t kind, uint16_t parent, bool first)
  _ensures(return == (kind == KThisKeyword || (kind == KIdentifier && (parent != KPropertyAccessExpression || first))))
{
  return kind == KThisKeyword || (kind == KIdentifier && (parent != KPropertyAccessExpression || first));
}

/* 制御がその文から外へ移る種類か。 */
static bool v2_lint_is_jump(uint16_t kind)
  _ensures(return == (kind == KReturnStatement || kind == KThrowStatement || kind == KBreakStatement || kind == KContinueStatement))
{
  return kind == KReturnStatement || kind == KThrowStatement || kind == KBreakStatement || kind == KContinueStatement;
}

/* 外側のthisや引数の型を引き継がずに本体だけを検査できない、関数やクラスの種類。 */
static bool v2_lint_is_opaque_closure(uint16_t kind)
  _ensures(return == (kind == KFunctionExpression || kind == KClassExpression || kind == KMethodDeclaration ||
                      kind == KGetAccessor || kind == KSetAccessor || kind == KFunctionDeclaration || kind == KClassDeclaration))
{
  return kind == KFunctionExpression || kind == KClassExpression || kind == KMethodDeclaration ||
         kind == KGetAccessor || kind == KSetAccessor || kind == KFunctionDeclaration || kind == KClassDeclaration;
}

/* ===== AST & TypeGraph traversal glue (calls PAL-proved verdicts above) ===== */

static void v2_lint_report(Checker *c, uint32_t i, const char *rule, const char *msg) {
  V2Diag *d = location(c, i);
  Token *at = NEW(c->graph.arena, Token);
  at->line = d->line;
  at->column = d->column;
  Report *r = NEW(c->graph.arena, Report);
  *r = (Report){.at = at, .rule = rule, .message = msg, .diagnostic = NULL};
  *c->tail = r;
  c->tail = &r->next;
}

/* lint_flags bits for expressions that read a binding some closure assigns, so control-flow narrowing may be
   out of date by the time they run. VERDICT: the declared type gives another truthiness or nullishness.
   TYPE: the declared type differs at all, which matters to members read through the binding. */
enum { V2_LINT_STALE_VERDICT = 4, V2_LINT_STALE_TYPE = 8 };


static uint32_t v2_lint_unwrap(Checker *c, uint32_t i) {
  while (node(c, i).kind == KParenthesizedExpression && node(c, i).child_count == 1)
    i = child(c, i, 0);
  return i;
}

/* 式文の値がPromiseにならないと構文だけで分かるか。本体を省く判定と報告の判定の両方が使うので、
   省いた本体の式文が「型の記録がない」という理由で辞退されることはない。 */
static bool v2_lint_is_settled_expr(Checker *c, uint32_t expr) {
  expr = v2_lint_unwrap(c, expr);
  V2AstNode n = node(c, expr);
  uint16_t op = n.kind == KBinaryExpression && n.child_count == 3 ? node(c, child(c, expr, 1)).kind : KUnknown;
  uint16_t callee = n.kind == KCallExpression && n.child_count ? node(c, child(c, expr, 0)).kind : KUnknown;
  return v2_lint_is_settled_expr_kind(n.kind, op, callee);
}

/* 本体を省けるルールの組み合わせなら、節ごとに部分木の場所の種類を集計する。
   構文木は後順で子が必ず親より前に並ぶので、親へ渡していく1回の走査で、入れ子の関数やクラスも漏れなく含む。 */
static bool v2_lint_prepare_sites(Checker *c, V2Exports *module, Arena *arena) {
  const Project *p = c->project;
  if (!v2_lint_rules_body_skippable(p->lint, p->misused_promises, p->switch_exhaustiveness, p->unnecessary_condition))
    return false;
  if (!module->lint_site_mask) {
    const V2AstNode *nodes = c->ast->nodes;
    uint8_t *mask = alloc_zero(arena, c->ast->nodes_len * sizeof *mask);
    for (uint32_t i = 0; i < c->ast->nodes_len; i++) {
      bool settled = nodes[i].kind == KExpressionStatement && nodes[i].child_count == 1 &&
          v2_lint_is_settled_expr(c, child(c, i, 0));
      mask[i] |= v2_lint_site_bits(nodes[i].kind, settled);
      if (nodes[i].parent != V2_NONE)
        mask[nodes[i].parent] |= mask[i];
    }
    module->lint_site_mask = mask;
  }
  c->lint_site_mask = module->lint_site_mask;
  return true;
}

/* rootの部分木に、有効なルールが報告し得る場所があるか。集計していなければ、あるとみなす。 */
static bool v2_lint_subtree_has_site(Checker *c, uint32_t root) {
  const Project *p = c->project;
  return !c->lint_site_mask || v2_lint_sites_reportable(c->lint_site_mask[root], p->debugger, p->floating, p->await_thenable);
}

/* 型が確定した宣言の本体を検査しなくても、lintの結果が変わらないか。
   debugger文だけの本体は、型を付けなくてもv2_lint_walkが報告する。 */
static bool v2_lint_can_skip_body(Checker *c, uint32_t i) {
  return c->lint_site_mask && !v2_lint_sites_need_types(c->lint_site_mask[i], c->project->floating, c->project->await_thenable);
}

static TypeId v2_lint_type_of(Checker *c, uint32_t i) {
  if (!c->lint_types)
    return TYPE_POISON;
  TypeId t = c->lint_types[i];
  if (t == TYPE_ERROR) {
    uint32_t u = v2_lint_unwrap(c, i);
    if (u != i)
      t = c->lint_types[u];
  }
  return t;
}

static TypeId v2_lint_resolve_alias(Checker *c, TypeId t) {
  for (unsigned d = 0; d < 24 && t >= TYPE_LITERAL && c->graph.types[t].kind == TYPE_ALIAS && c->graph.types[t].base; d++)
    t = c->graph.types[t].base;
  return t;
}

/* For `then(cb)` callback parameter: non-nullable part must have a call signature; `any`/`unknown` do NOT. */
static bool v2_lint_is_then_callback_param(Checker *c, TypeId t, unsigned depth) {
  if (depth > 12)
    return false;
  t = v2_lint_resolve_alias(c, t);
  if (t == TYPE_ANY || t == TYPE_UNKNOWN || t == TYPE_ERROR || t == TYPE_POISON)
    return false;
  V2Type vt = c->graph.types[t];
  if (vt.kind == TYPE_FUNCTION)
    return true;
  if (vt.kind == TYPE_RECORD && vt.signature)
    return true;
  if (vt.kind == TYPE_UNION && !vt.intersection) {
    bool has_non_null = false;
    for (uint32_t k = 0; k < vt.count; k++) {
      TypeId mk = v2_lint_resolve_alias(c, vt.members[k]);
      if (mk == TYPE_NULL || mk == TYPE_UNDEFINED)
        continue;
      has_non_null = true;
      if (!v2_lint_is_then_callback_param(c, mk, depth + 1))
        return false;
    }
    return has_non_null;
  }
  return false;
}

/* For `.catch(h)` / `.then(a, h)` rejection handler: ALL union members must be callable (no null/undefined/any). */
static bool v2_lint_is_handler_callable(Checker *c, uint32_t expr, TypeId t, unsigned depth) {
  if (depth == 0) {
    uint32_t u = v2_lint_unwrap(c, expr);
    if (node(c, u).kind == KArrowFunction || node(c, u).kind == KFunctionExpression)
      return true;
  }
  if (depth > 12)
    return false;
  t = v2_lint_resolve_alias(c, t);
  if (t == TYPE_ANY || t == TYPE_UNKNOWN || t == TYPE_ERROR || t == TYPE_POISON ||
      t == TYPE_NULL || t == TYPE_UNDEFINED)
    return false;
  V2Type vt = c->graph.types[t];
  if (vt.kind == TYPE_FUNCTION)
    return true;
  if (vt.kind == TYPE_RECORD && vt.signature)
    return true;
  if (vt.kind == TYPE_UNION && !vt.intersection) {
    if (vt.count == 0)
      return false;
    for (uint32_t k = 0; k < vt.count; k++)
      if (!v2_lint_is_handler_callable(c, expr, vt.members[k], depth + 1))
        return false;
    return true;
  }
  return false;
}

static bool v2_lint_known_non_thenable_lib(const char *name) {
  if (!name)
    return false;
  return eq(name, "Array") || eq(name, "ReadonlyArray") || eq(name, "Map") || eq(name, "Set") ||
         eq(name, "WeakMap") || eq(name, "WeakSet") || eq(name, "ReadonlyMap") || eq(name, "ReadonlySet") ||
         eq(name, "RegExp") || eq(name, "Date") || eq(name, "Error") || eq(name, "TypeError") ||
         eq(name, "RangeError") || eq(name, "SyntaxError") || eq(name, "Function") || eq(name, "Object") ||
         eq(name, "Number") || eq(name, "String") || eq(name, "Boolean") || eq(name, "Symbol") ||
         eq(name, "BigInt") || eq(name, "Uint8Array") || eq(name, "Int32Array") || eq(name, "ArrayBuffer") ||
         eq(name, "URL") || eq(name, "Headers") || eq(name, "Response") || eq(name, "Request") ||
         eq(name, "AbortController") || eq(name, "AbortSignal") || eq(name, "Event") || eq(name, "EventTarget") ||
         eq(name, "Iterable") || eq(name, "Iterator") || eq(name, "AsyncIterable") || eq(name, "AsyncIterator") ||
         eq(name, "Generator") || eq(name, "AsyncGenerator");
}

/* libのインターフェースと基底のすべてを読み、`then`がないと確かめられたら真。読めない基底があれば偽。 */
static bool v2_lint_lib_lacks_then(Checker *c, const char *name, unsigned depth) {
  const V2Snapshot *s = c->lib;
  const V2Symbol *sym = name && depth < 16 ? v2_lookup(s, name) : NULL;
  bool found = false;
  if (!sym || lib_member(c, name, "then"))
    return false;
  for (uint32_t k = sym->first_decl; k != V2_NONE; k = s->decls[k].next) {
    V2Declaration d = s->decls[k];
    V2AstNode n = s->nodes[d.node];
    if (!(c->project->active_libs[d.file / 64] & (UINT64_C(1) << (d.file % 64))))
      continue;
    if (n.kind == KTypeAliasDeclaration || n.kind == KClassDeclaration)
      return false;
    if (n.kind != KInterfaceDeclaration)
      continue;
    found = true;
    for (uint32_t j = 0; j < n.child_count; j++) {
      V2AstNode clause = s->nodes[s->children[n.first_child + j]];
      for (uint32_t b = 0; clause.kind == KHeritageClause && b < clause.child_count; b++)
        if (!v2_lint_lib_lacks_then(c, lib_reference(c, d.file, s->children[clause.first_child + b]), depth + 1))
          return false;
    }
  }
  return found;
}

/* どの部分にも呼び出しシグネチャがないと言い切れる型か。 */
static bool v2_lint_is_never_callable(Checker *c, TypeId t, unsigned depth) {
  t = v2_lint_resolve_alias(c, t);
  V2Type vt = c->graph.types[t];
  if (vt.kind == TYPE_UNION && vt.count && depth < 8) {
    for (uint32_t k = 0; k < vt.count; k++)
      if (!v2_lint_is_never_callable(c, vt.members[k], depth + 1))
        return false;
    return true;
  }
  return t == TYPE_UNDEFINED || t == TYPE_NULL || t == TYPE_BOOLEAN || t == TYPE_NUMBER || t == TYPE_STRING ||
         vt.kind == TYPE_LITERAL || (vt.kind == TYPE_RECORD && !vt.incomplete && !vt.signature && !vt.heritage && !vt.other_bases);
}

/* `then`を持つ部分があっても、そのどれも関数ではないか。交差の相手が何でも、相手に`then`がない限り呼び出せない。 */
static bool v2_lint_then_is_never_callable(Checker *c, TypeId t, unsigned depth) {
  t = v2_lint_resolve_alias(c, t);
  V2Type vt = c->graph.types[t];
  if (vt.kind == TYPE_UNION && vt.count && depth < 8) {
    for (uint32_t k = 0; k < vt.count; k++)
      if (!v2_lint_then_is_never_callable(c, vt.members[k], depth + 1))
        return false;
    return true;
  }
  Property *then_prop = vt.kind == TYPE_RECORD && !vt.incomplete ? member(vt, "then") : NULL;
  return then_prop ? v2_lint_is_never_callable(c, then_prop->type, 0) : v2_lint_is_always_non_thenable_kind((uint32_t)vt.kind);
}

/* 制約のない型引数Tのメンバーをそのまま写す型か。`{ [K in keyof T]: ... }`と、標準のPartial・Required・Readonly。 */
static bool v2_lint_maps_unconstrained(Checker *c, const V2Type *t) {
  TypeId source = 0;
  if (t->kind != TYPE_DEFERRED || t->conditional || t->intersection)
    return false;
  if (t->binder && t->binder->kind == KMappedType && t->aliasCount == 2) {
    const V2Type *domain = &c->graph.types[c->graph.types[t->aliasTypeArguments[0]].base];
    if (domain->literal && eq(domain->literal, "keyof") && domain->aliasCount == 1)
      source = domain->aliasTypeArguments[0];
  } else if (!t->parameter && t->aliasCount == 1 && t->literal &&
             (eq(t->literal, "Partial") || eq(t->literal, "Required") || eq(t->literal, "Readonly")))
    source = t->aliasTypeArguments[0];
  const V2Type *owner = &c->graph.types[v2_lint_resolve_alias(c, source)];
  return v2_lint_is_unconstrained_param(owner->kind, owner->base);
}

/* Returns 0 = not thenable, 1 = thenable (or union containing thenable when !all_members), 2 = ambiguous (decline).
   Unless mode is V2_THEN_CALLABLE, any `then` property counts (matching TS engine.mts). */
static uint8_t v2_lint_classify_thenable(Checker *c, TypeId t, bool all_members, uint8_t mode, unsigned depth) {
  if (depth > 20)
    return 2u;
  t = v2_lint_resolve_alias(c, t);
  if (t == TYPE_POISON)
    return 2u;
  if (t == TYPE_ERROR)
    return mode == V2_THEN_AWAIT ? 2u : 0u;
  if (v2_lint_is_opaque_type(t))
    return v2_lint_opaque_thenable(mode);
  V2Type vt = c->graph.types[t];
  if (v2_lint_is_always_non_thenable_kind((uint32_t)vt.kind))
    return 0u;
  if (vt.kind == TYPE_PROMISE)
    return 1u;
  /* 制約のない型引数Tは、T[K]も{ [K in keyof T]: ... }も、`then`を持つと分かるメンバーがない。
     ただしawaitの判定では、Tと同じくT[K]も中身が分からない型として扱う。写像型はオブジェクトなので扱わない。 */
  if (vt.kind == TYPE_INDEXED) {
    const V2Type *owner = &c->graph.types[v2_lint_resolve_alias(c, vt.base)];
    return v2_lint_is_unconstrained_param(owner->kind, owner->base) ? v2_lint_opaque_thenable(mode) : 2u;
  }
  if (vt.kind == TYPE_DEFERRED && vt.intersection && vt.aliasCount) {
    bool has_yes = false, has_amb = false;
    for (uint32_t k = 0; k < vt.aliasCount; k++) {
      /* `then`があるのに呼び出せない部分は、ほかの部分と合わさると呼び出せる型になり得る。 */
      uint8_t part = v2_lint_classify_thenable(c, vt.aliasTypeArguments[k], all_members, v2_lint_part_mode(mode), depth + 1);
      if (part == 0u && mode == V2_THEN_CALLABLE &&
          v2_lint_classify_thenable(c, vt.aliasTypeArguments[k], false, V2_THEN_PROPERTY, depth + 1) != 0u &&
          !v2_lint_then_is_never_callable(c, vt.aliasTypeArguments[k], 0))
        part = 2u;
      has_yes |= part == 1u;
      has_amb |= part == 2u;
    }
    return has_yes ? 1u : has_amb ? 2u : 0u;
  }
  if (vt.kind == TYPE_DEFERRED) {
    if (v2_lint_maps_unconstrained(c, &vt))
      return 0u;
    TypeId open = expand_alias(c, t);
    /* 展開できないエイリアスも、型引数がすべて制約のない型引数なら、本体をそのまま調べた結果と変わらない。 */
    const V2Type *alias = &c->graph.types[vt.parameter];
    bool generic = vt.parameter && vt.aliasCount && alias->kind == TYPE_ALIAS && alias->base;
    for (uint32_t k = 0; generic && k < vt.aliasCount; k++) {
      const V2Type *arg = &c->graph.types[v2_lint_resolve_alias(c, vt.aliasTypeArguments[k])];
      generic = v2_lint_is_unconstrained_param(arg->kind, arg->base);
    }
    if (open == t && generic)
      return v2_lint_classify_thenable(c, c->graph.types[vt.parameter].base, all_members, mode, depth + 1);
    return open == TYPE_POISON || open == t ? 2u :
        v2_lint_classify_thenable(c, open, all_members, mode, depth + 1);
  }
  if (vt.kind == TYPE_PARAMETER) {
    if (v2_lint_is_unconstrained_param((uint32_t)vt.kind, vt.base))
      return v2_lint_opaque_thenable(mode);
    return v2_lint_classify_thenable(c, vt.base, all_members, mode, depth + 1);
  }
  if (vt.kind == TYPE_UNION) {
    if (vt.count == 0)
      return 0u;
    bool has_yes = false, has_no = false, has_amb = false;
    for (uint32_t k = 0; k < vt.count; k++) {
      uint8_t s = v2_lint_classify_thenable(c, vt.members[k], all_members, vt.intersection ? v2_lint_part_mode(mode) : mode, depth + 1);
      if (s == 1u) has_yes = true;
      else if (s == 0u) has_no = true;
      else has_amb = true;
    }
    if (vt.intersection || !all_members) {
      if (has_yes) return 1u;
      if (has_amb) return 2u;
      return 0u;
    }
    if (has_no) return 0u;
    if (has_amb) return 2u;
    return has_yes ? 1u : 0u;
  }
  if (vt.kind == TYPE_APPLICATION) {
    TypeId base = v2_lint_resolve_alias(c, vt.base);
    V2Type bt = c->graph.types[base];
    if (bt.kind == TYPE_PROMISE || (bt.literal && (eq(bt.literal, "Promise") || eq(bt.literal, "PromiseLike"))))
      return 1u;
    if (bt.literal && v2_lint_known_non_thenable_lib(bt.literal))
      return 0u;
    if (v2_lint_is_always_non_thenable_kind((uint32_t)bt.kind))
      return 0u;
    /* 基底に`then`がなければ、型引数を当てはめても増えない。 */
    if (bt.kind == TYPE_RECORD && v2_lint_classify_thenable(c, base, false, V2_THEN_PROPERTY, depth + 1) == 0u)
      return 0u;
    TypeId exp = expand_alias(c, t);
    if (exp != TYPE_POISON && exp != t)
      return v2_lint_classify_thenable(c, exp, all_members, mode, depth + 1);
    TypeId conc = concrete_record(c, t, 0);
    if (conc != TYPE_POISON && conc != t)
      return v2_lint_classify_thenable(c, conc, all_members, mode, depth + 1);
    return 2u;
  }
  if (vt.kind == TYPE_COLLECTION) {
    if (vt.literal && eq(vt.literal, "PromiseLike"))
      return 1u;
    if (vt.literal && (v2_lint_known_non_thenable_lib(vt.literal) || eq(vt.literal, "IteratorResult")))
      return 0u;
    return 2u;
  }
  if (vt.kind == TYPE_RECORD || vt.kind == TYPE_CLASS || vt.kind == TYPE_LIB) {
    if (vt.kind == TYPE_LIB && vt.literal && (eq(vt.literal, "Promise") || eq(vt.literal, "PromiseLike")))
      return 1u;
    /* lazyは型引数の当てはめを遅らせる印で、継承したメンバーはlintより前に揃っている。 */
    if (vt.incomplete)
      return 2u;
    Property *then_prop = member(vt, "then");
    /* TYPE_RECORD.heritage holds `extends Promise<T>` interface inheritance; TYPE_RECORD.base holds index value type. */
    if (!then_prop && vt.heritage && vt.heritage != t) {
      uint8_t bs = v2_lint_classify_thenable(c, vt.heritage, all_members, v2_lint_part_mode(mode), depth + 1);
      if (bs != 0u)
        return bs;
    }
    if (!then_prop && vt.kind == TYPE_CLASS && vt.base && vt.base != t) {
      uint8_t bs = v2_lint_classify_thenable(c, vt.base, all_members, v2_lint_part_mode(mode), depth + 1);
      if (bs != 0u)
        return bs;
    }
    for (InterfaceBase *ib = vt.other_bases; !then_prop && ib; ib = ib->next) {
      if (ib->type && ib->type != t) {
        uint8_t bs = v2_lint_classify_thenable(c, ib->type, all_members, v2_lint_part_mode(mode), depth + 1);
        if (bs != 0u)
          return bs;
      }
    }
    if (then_prop) {
      if (mode != V2_THEN_CALLABLE)
        return 1u;
      if (then_prop->optional && all_members)
        return 0u;
      TypeId pt = v2_lint_resolve_alias(c, then_prop->type);
      V2Type pvt = c->graph.types[pt];
      if (pvt.kind == TYPE_ANY || pvt.kind == TYPE_UNKNOWN)
        return 2u;
      if (pvt.kind == TYPE_UNION && !pvt.intersection) {
        if (pvt.count == 0)
          return 0u;
        for (uint32_t k = 0; k < pvt.count; k++) {
          TypeId mk = v2_lint_resolve_alias(c, pvt.members[k]);
          V2Type m = c->graph.types[mk];
          if (m.kind == TYPE_ANY || m.kind == TYPE_UNKNOWN || m.kind == TYPE_DEFERRED || m.kind == TYPE_PARAMETER)
            return 2u;
          if (!m.signature)
            return 0u;
          bool ok_sig = false;
          for (Signature *s = m.signature; s; s = s->overload) {
            if (s->count >= 1 && v2_lint_is_then_callback_param(c, s->parameters[0], 0)) {
              ok_sig = true;
              break;
            }
          }
          if (!ok_sig)
            return 0u;
        }
        /* All members are callable, but a union of functions only has a unified call signature
           when parameter lists are compatible; decline to TS to avoid false positives on incompatible overloads. */
        return 2u;
      }
      Signature *sig = pvt.signature;
      if (!sig)
        return 0u;
      for (Signature *s = sig; s; s = s->overload) {
        if (s->count >= 1 && v2_lint_is_then_callback_param(c, s->parameters[0], 0))
          return 1u;
      }
      return 0u;
    }
    if (vt.kind == TYPE_LIB && !vt.properties) {
      if (vt.literal && (v2_lint_known_non_thenable_lib(vt.literal) || v2_lint_lib_lacks_then(c, vt.literal, 0)))
        return 0u;
      return 2u;
    }
    return 0u;
  }
  return 2u;
}

/* 交差型か、制約のない型引数を写す型で、`then`を持たないと分かるか。TypeScriptはこれらを配列として扱わない。 */
static bool v2_lint_is_opaque_object(Checker *c, TypeId t) {
  V2Type vt = c->graph.types[v2_lint_resolve_alias(c, t)];
  for (unsigned d = 0; d < 8 && vt.kind == TYPE_DEFERRED && !vt.intersection && vt.parameter && vt.aliasCount &&
       c->graph.types[vt.parameter].kind == TYPE_ALIAS && c->graph.types[vt.parameter].base; d++)
    vt = c->graph.types[v2_lint_resolve_alias(c, c->graph.types[vt.parameter].base)];
  return ((vt.kind == TYPE_DEFERRED && vt.intersection && vt.aliasCount) || v2_lint_maps_unconstrained(c, &vt)) &&
      v2_lint_classify_thenable(c, t, false, V2_THEN_PROPERTY, 0) == 0u;
}

static bool v2_lint_is_any_unknown_never(Checker *c, TypeId t) {
  t = v2_lint_resolve_alias(c, t);
  const V2Type *resolved = &c->graph.types[t];
  return v2_lint_is_opaque_type(t) || v2_lint_is_unconstrained_param(resolved->kind, resolved->base);
}

static uint8_t v2_lint_contains_promise(Checker *c, TypeId t, unsigned depth) {
  if (depth > 16)
    return 2u;
  t = v2_lint_resolve_alias(c, t);
  if (t == TYPE_POISON)
    return 2u;
  V2Type vt = c->graph.types[t];
  if (vt.kind == TYPE_UNION && !vt.intersection) {
    bool has_amb = false;
    for (uint32_t k = 0; k < vt.count; k++) {
      uint8_t s = v2_lint_contains_promise(c, vt.members[k], depth + 1);
      if (s == 1u) return 1u;
      if (s == 2u) has_amb = true;
    }
    return has_amb ? 2u : 0u;
  }
  if (vt.kind == TYPE_ARRAY)
    return v2_lint_classify_thenable(c, vt.base, false, V2_THEN_CALLABLE, 0);
  if (vt.kind == TYPE_TUPLE) {
    bool has_amb = false;
    for (uint32_t k = 0; k < vt.count; k++) {
      uint8_t s = v2_lint_classify_thenable(c, vt.members[k], false, V2_THEN_CALLABLE, 0);
      if (s == 1u) return 1u;
      if (s == 2u) has_amb = true;
    }
    return has_amb ? 2u : 0u;
  }
  return 0u;
}

/* 節の直後にある字句。空白とコメントを読み飛ばし、親の範囲を出たらKEndOfFile。 */
static uint16_t v2_lint_token_after(Checker *c, uint32_t i) {
  V2LexerState l = {.s = c->source, .size = node(c, node(c, i).parent).end, .end = node(c, i).end};
  v2_next(&l);
  return (uint16_t)l.kind;
}

/* 宣言の子のうち、名前か分割代入の型を持つ子の番号。`{ key: name }`のkeyは名前ではない。なければV2_NONE。 */
static uint32_t v2_lint_binding_name(Checker *c, uint32_t decl) {
  V2AstNode n = node(c, decl);
  for (uint32_t k = 0; k < n.child_count; k++) {
    uint32_t at = child(c, decl, k);
    uint16_t kind = node(c, at).kind;
    if ((kind == KIdentifier || kind == KObjectBindingPattern || kind == KArrayBindingPattern) &&
        (n.kind != KBindingElement || v2_lint_token_after(c, at) != KColonToken))
      return k;
  }
  return V2_NONE;
}

/* 宣言の名前（分割代入なら中の名前）がnameと同じなら、その宣言か束縛要素を返す。
   入れ子が深すぎて調べきれなければ、種類の分からない宣言があるものとして構文木の根を返す。 */
static uint32_t v2_lint_named_binding(Checker *c, uint32_t decl, const char *name, unsigned depth) {
  if (depth > 16)
    return c->ast->root;
  uint32_t k = v2_lint_binding_name(c, decl);
  if (k == V2_NONE)
    return V2_NONE;
  uint32_t at = child(c, decl, k);
  if (node(c, at).kind == KIdentifier)
    return eq(text(c, at), name) ? decl : V2_NONE;
  for (uint32_t j = 0; j < node(c, at).child_count; j++) {
    uint32_t found = v2_lint_named_binding(c, child(c, at, j), name, depth + 1);
    if (found != V2_NONE)
      return found;
  }
  return V2_NONE;
}

/* import宣言がnameという名前を導入するか。`{ a as b }`が導入するのは最後のbだけ。 */
static bool v2_lint_import_binds(Checker *c, uint32_t decl, const char *name) {
  uint32_t clause = node(c, decl).child_count ? child(c, decl, 0) : decl;
  for (uint32_t k = 0; node(c, clause).kind == KImportClause && k < node(c, clause).child_count; k++) {
    uint32_t part = child(c, clause, k);
    if (node(c, part).kind == KIdentifier && eq(text(c, part), name))
      return true;
    if (node(c, part).kind == KNamespaceImport && node(c, part).child_count && eq(text(c, child(c, part, 0)), name))
      return true;
    for (uint32_t j = 0; node(c, part).kind == KNamedImports && j < node(c, part).child_count; j++) {
      uint32_t item = child(c, part, j), count = node(c, item).child_count;
      if (count && eq(text(c, child(c, item, count - 1)), name))
        return true;
    }
  }
  return false;
}

/* thisと引数の有効範囲を作る関数の節。 */
static bool v2_lint_is_function_node(uint16_t kind)
  _ensures(return == (kind == KFunctionDeclaration || kind == KFunctionExpression || kind == KArrowFunction ||
                      kind == KMethodDeclaration || kind == KConstructor || kind == KGetAccessor || kind == KSetAccessor))
{
  return kind == KFunctionDeclaration || kind == KFunctionExpression || kind == KArrowFunction ||
         kind == KMethodDeclaration || kind == KConstructor || kind == KGetAccessor || kind == KSetAccessor;
}

/* 識別子iから外側へたどり、最も近い宣言を返す。見つからない、または種類が分からない宣言ならV2_NONE。 */
static uint32_t v2_lint_find_declaration(Checker *c, uint32_t i, const char *name) {
  for (uint32_t up = node(c, i).parent; up != V2_NONE; up = node(c, up).parent) {
    V2AstNode scope = node(c, up);
    for (uint32_t k = 0; k < scope.child_count; k++) {
      uint32_t at = child(c, up, k), found = V2_NONE;
      V2AstNode n = node(c, at);
      if ((n.kind == KParameter && v2_lint_is_function_node(scope.kind)) ||
          (n.kind == KVariableDeclaration && scope.kind == KCatchClause))
        found = v2_lint_named_binding(c, at, name, 0);
      else if (n.kind == KImportDeclaration)
        found = v2_lint_import_binds(c, at, name) ? at : V2_NONE;
      else if (n.kind == KVariableStatement || n.kind == KVariableDeclarationList) {
        uint32_t list = at;
        for (uint32_t j = 0; n.kind == KVariableStatement && j < n.child_count; j++)
          if (node(c, child(c, at, j)).kind == KVariableDeclarationList)
            list = child(c, at, j);
        for (uint32_t j = 0; found == V2_NONE && j < node(c, list).child_count; j++)
          found = v2_lint_named_binding(c, child(c, list, j), name, 0);
      } else if (n.kind == KFunctionDeclaration || n.kind == KClassDeclaration || n.kind == KEnumDeclaration) {
        for (uint32_t j = 0; j < n.child_count; j++)
          if (node(c, child(c, at, j)).kind == KIdentifier) {
            found = eq(text(c, child(c, at, j)), name) ? at : V2_NONE;
            break;
          }
      }
      if (found != V2_NONE)
        return found;
    }
    /* 関数式の名前は本体の中だけで見え、同じ名前の引数や変数に隠される。 */
    for (uint32_t k = 0; scope.kind == KFunctionExpression && k < scope.child_count; k++)
      if (node(c, child(c, up, k)).kind == KIdentifier && eq(text(c, child(c, up, k)), name))
        return up;
  }
  return V2_NONE;
}

/* 識別子iが指す宣言が、節rootの中にあるか。rootの外の同じ名前の宣言を隠している。 */
static bool v2_lint_is_bound_within(Checker *c, uint32_t i, uint32_t root) {
  uint32_t decl = v2_lint_find_declaration(c, i, text(c, i));
  if (decl == c->ast->root)
    return true;
  while (decl != V2_NONE && decl != root)
    decl = node(c, decl).parent;
  return decl == root;
}

/* 宣言の型注釈として読む節の種類。挙げていない種類は「注釈がない」と扱い、辞退する側に倒す。 */
static bool v2_lint_is_type_node(uint16_t kind)
  _ensures(return == (kind == KAnyKeyword || kind == KTypeReference || kind == KUnionType || kind == KIntersectionType ||
                      kind == KParenthesizedType || kind == KFunctionType || kind == KArrayType || kind == KTupleType ||
                      kind == KTypeLiteral))
{
  return kind == KAnyKeyword || kind == KTypeReference || kind == KUnionType || kind == KIntersectionType ||
         kind == KParenthesizedType || kind == KFunctionType || kind == KArrayType || kind == KTupleType || kind == KTypeLiteral;
}

/* 変数か引数に付いた型注釈の節点。注釈がないか、知らない書き方ならV2_NONE。 */
static uint32_t v2_lint_annotation_of(Checker *c, uint32_t decl) {
  V2AstNode n = node(c, decl);
  if (n.kind != KParameter && n.kind != KVariableDeclaration)
    return V2_NONE;
  for (uint32_t k = 1; k < n.child_count; k++)
    if (v2_lint_is_type_node(node(c, child(c, decl, k)).kind))
      return child(c, decl, k);
  return V2_NONE;
}

/* 注釈が、voidを返す関数・undefined・nullだけからなるか。代入で絞り込まれても、呼び出しの結果はvoidのまま。 */
static bool v2_lint_returns_only_void(Checker *c, uint32_t type) {
  V2AstNode n = node(c, type);
  if (n.kind == KUndefinedKeyword || (n.kind == KLiteralType && n.child_count == 1 && node(c, child(c, type, 0)).kind == KNullKeyword))
    return true;
  if (n.kind == KFunctionType)
    return n.child_count && node(c, child(c, type, n.child_count - 1)).kind == KVoidKeyword;
  if ((n.kind != KUnionType && n.kind != KParenthesizedType) || !n.child_count)
    return false;
  for (uint32_t k = 0; k < n.child_count; k++)
    if (!v2_lint_returns_only_void(c, child(c, type, k)))
      return false;
  return true;
}

/* 式の型が、書かれた型注釈だけから決まるか。anyと推論した変数は後の代入で型が変わり得るが、
   注釈から来たanyは変わらない。 */
static bool v2_lint_has_declared_origin(Checker *c, uint32_t expr, unsigned depth) {
  if (depth > 16)
    return false;
  expr = v2_lint_unwrap(c, expr);
  V2AstNode n = node(c, expr);
  switch (n.kind) {
  case KAsExpression: return true;
  case KNonNullExpression: case KPropertyAccessExpression: case KElementAccessExpression: case KCallExpression:
    return n.child_count && v2_lint_has_declared_origin(c, child(c, expr, 0), depth + 1);
  case KBinaryExpression: {
    uint16_t op = n.child_count == 3 ? node(c, child(c, expr, 1)).kind : KUnknown;
    uint32_t right = n.child_count == 3 ? child(c, expr, 2) : expr;
    return (op == KBarBarToken || op == KQuestionQuestionToken || op == KBarBarEqualsToken || op == KQuestionQuestionEqualsToken) &&
        v2_lint_has_declared_origin(c, child(c, expr, 0), depth + 1) &&
        ((node(c, right).kind == KArrayLiteralExpression && !node(c, right).child_count) ||
         v2_lint_has_declared_origin(c, right, depth + 1));
  }
  case KConditionalExpression:
    return n.child_count == 5 && v2_lint_has_declared_origin(c, child(c, expr, 2), depth + 1) &&
        v2_lint_has_declared_origin(c, child(c, expr, 4), depth + 1);
  case KThisKeyword:
    for (uint32_t up = n.parent; up != V2_NONE; up = node(c, up).parent) {
      uint16_t kind = node(c, up).kind;
      if (!v2_lint_is_function_node(kind) || kind == KArrowFunction)
        continue;
      for (uint32_t k = 0; k < node(c, up).child_count; k++) {
        uint32_t param = child(c, up, k);
        if (node(c, param).kind == KParameter)
          return node(c, param).child_count && eq(text(c, child(c, param, 0)), "this") &&
              v2_lint_annotation_of(c, param) != V2_NONE;
      }
      return false;
    }
    return false;
  case KIdentifier: {
    uint32_t decl = v2_lint_find_declaration(c, expr, text(c, expr));
    while (decl != V2_NONE && node(c, decl).kind == KBindingElement) {
      /* 既定値は型を広げるので、注釈だけからは決まらない。 */
      uint32_t k = v2_lint_binding_name(c, decl);
      if (k == V2_NONE || k + 1 < node(c, decl).child_count)
        return false;
      decl = node(c, node(c, decl).parent).parent;
    }
    if (decl == V2_NONE)
      return false;
    if (v2_lint_annotation_of(c, decl) != V2_NONE)
      return true;
    if (node(c, decl).kind == KFunctionDeclaration) {
      uint32_t count = node(c, decl).child_count;
      return count >= 2 && v2_lint_is_type_node(node(c, child(c, decl, count - 2)).kind);
    }
    uint32_t list = node(c, decl).parent;
    if (node(c, decl).kind != KVariableDeclaration || node(c, list).kind != KVariableDeclarationList ||
        strncmp(c->source + c->ast->atoms[list].start, "const", 5))
      return false;
    uint32_t loop = node(c, list).parent;
    if (node(c, loop).kind == KForOfStatement)
      return v2_lint_has_declared_origin(c, child(c, loop, node(c, loop).child_count - 2), depth + 1);
    return node(c, decl).child_count == 2 && v2_lint_has_declared_origin(c, child(c, decl, 1), depth + 1);
  }
  default: return false;
  }
}

/* yield式の値はnext()に渡された値で、型は囲む関数の文脈からしか決まらない。注釈も文脈もなければany。 */
static bool v2_lint_yields_any(Checker *c, uint32_t expr) {
  /* `yield*`の値は委譲先の戻り値で、next()に渡された値ではない。 */
  for (uint32_t k = 0; k < node(c, expr).child_count; k++)
    if (node(c, child(c, expr, k)).kind == KAsteriskToken)
      return false;
  uint32_t fn = node(c, expr).parent;
  while (fn != V2_NONE && !v2_lint_is_function_node(node(c, fn).kind))
    fn = node(c, fn).parent;
  if (fn == V2_NONE)
    return false;
  V2AstNode n = node(c, fn);
  if (n.child_count < 2 || !v2_lint_is_unannotated_tail(node(c, child(c, fn, n.child_count - 2)).kind))
    return false;
  if (n.kind == KFunctionDeclaration)
    return true;
  if (n.kind != KFunctionExpression || n.parent == V2_NONE || node(c, n.parent).kind != KCallExpression)
    return false;
  /* 明示された型引数や`?.`があると、引数の番号も引数の型も署名からは決まらない。 */
  for (uint32_t k = 1; k < node(c, n.parent).child_count; k++)
    if (v2_lint_is_non_value_call_child(node(c, child(c, n.parent, k)).kind))
      return false;
  const V2Type *callee = &c->graph.types[v2_lint_resolve_alias(c, v2_lint_type_of(c, child(c, n.parent, 0)))];
  const Signature *sig = callee->signature;
  for (uint32_t k = 1; sig && !sig->overload && k <= sig->count && k < node(c, n.parent).child_count; k++)
    if (child(c, n.parent, k) == fn) {
      const V2Type *want = &c->graph.types[v2_lint_resolve_alias(c, sig->parameters[k - 1])];
      return v2_lint_is_unconstrained_param(want->kind, want->base);
    }
  return false;
}

/* 標準のObject.<name>を呼ぶ式か。名前が隠されていれば偽。 */
static bool v2_lint_is_object_call(Checker *c, uint32_t callee, const char *name) {
  if (node(c, callee).kind != KPropertyAccessExpression || node(c, callee).child_count != 2)
    return false;
  uint32_t owner = child(c, callee, 0);
  return builtin(c, owner, "Object") && v2_lint_find_declaration(c, owner, "Object") == V2_NONE &&
         eq(text(c, child(c, callee, 1)), name);
}

/* 型が記録されていない呼び出しが、エラー型（any）だと分かるか。引数の誤りだけなら戻り値の型は残るので、
   呼び出し先のメンバーを引けなかった場合に限る。 */
static bool v2_lint_is_error_call(Checker *c, uint32_t callee) {
  V2AstNode n = node(c, callee);
  return c->lint_flags && n.kind == KPropertyAccessExpression && n.child_count >= 2 &&
      ((c->lint_flags[child(c, callee, 0)] | c->lint_flags[child(c, callee, n.child_count - 1)]) & V2_LINT_ERROR_TYPE);
}

/* 記録された型が、戻り値を推論する前の仮のものか。結果を捨てる呼び出しは仮のvoidで型が付いて印が残り
   （synth_call_global）、`o?.f()`では未推論を表すTYPE_ERRORを含むunionになる。書かれたvoidには印がない。 */
static bool v2_lint_is_provisional(Checker *c, uint32_t expr, TypeId t) {
  if (c->lint_flags && (c->lint_flags[expr] & V2_LINT_PROVISIONAL))
    return true;
  V2Type own = c->graph.types[t];
  for (uint32_t k = 0; own.kind == TYPE_UNION && !own.intersection && k < own.count; k++)
    if (own.members[k] == TYPE_ERROR)
      return true;
  return false;
}

/* lintは推論がすべて済んでから走るので、仮の型が付いた呼び出しは、呼び出し先の署名から本来の結果を読み直す。
   分からなければTYPE_ERRORを返す。async関数の中身が分からないときは、Promise<TYPE_ERROR>を返す。 */
static TypeId v2_lint_call_result(Checker *c, uint32_t expr, TypeId t) {
  if (node(c, expr).kind != KCallExpression || !node(c, expr).child_count || !v2_lint_is_provisional(c, expr, t))
    return t;
  uint32_t fn = v2_lint_unwrap(c, child(c, expr, 0));
  TypeId callee = v2_lint_type_of(c, fn);
  if (callee == TYPE_ERROR && node(c, fn).kind == KPropertyAccessExpression && node(c, fn).child_count == 3) {
    /* `o?.f()`は呼び出し先の型を記録しないので、受け手の型から引く。 */
    TypeId owner = v2_lint_type_of(c, v2_lint_unwrap(c, child(c, fn, 0)));
    owner = without(c, without(c, v2_lint_resolve_alias(c, owner), TYPE_UNDEFINED), TYPE_NULL);
    Property *method = owner == TYPE_ERROR || owner == TYPE_POISON ? NULL : instance_member(c, owner, text(c, child(c, fn, 2)));
    if (method)
      callee = method->type;
  }
  Signature *sig = callee == TYPE_ERROR ? NULL : c->graph.types[v2_lint_resolve_alias(c, callee)].signature;
  if (!sig || !sig->implementation || sig->overload || sig->generic)
    return TYPE_ERROR;
  if (v2_lint_wraps_in_promise(sig->async, sig->generator) &&
      c->graph.types[v2_lint_resolve_alias(c, sig->result)].kind != TYPE_PROMISE)
    return promise(c, TYPE_ERROR);
  return sig->result;
}

/* tをawaitした値が、Promiseを要素に持つ配列かタプルになり得るか。0 = ならない、1 = なる、2 = 不明。 */
static uint8_t v2_lint_awaited_contains_promise(Checker *c, TypeId t, unsigned depth) {
  t = v2_lint_resolve_alias(c, t);
  if (depth > 16 || t == TYPE_ERROR || t == TYPE_POISON)
    return 2u;
  V2Type vt = c->graph.types[t];
  if (vt.kind == TYPE_PROMISE)
    return v2_lint_awaited_contains_promise(c, vt.base, depth + 1);
  if (vt.kind == TYPE_UNION && !vt.intersection) {
    uint8_t all = 0u;
    for (uint32_t k = 0; k < vt.count && all != 1u; k++) {
      uint8_t part = v2_lint_awaited_contains_promise(c, vt.members[k], depth + 1);
      all = part ? part : all;
    }
    return all;
  }
  return v2_lint_classify_thenable(c, t, false, V2_THEN_PROPERTY, 0) == 0u ? v2_lint_contains_promise(c, t, 0) : 2u;
}

static uint8_t v2_lint_is_floating_expr(Checker *c, uint32_t expr) {
  if (v2_lint_is_settled_expr(c, expr))
    return 0u;
  expr = v2_lint_unwrap(c, expr);
  V2AstNode n = node(c, expr);
  if (n.kind == KAwaitExpression) {
    TypeId at = v2_lint_type_of(c, expr);
    uint32_t operand = v2_lint_unwrap(c, child(c, expr, 0));
    TypeId ot = v2_lint_type_of(c, operand);
    /* 仮の型が付いた呼び出しをawaitした式は、記録された型も仮のvoidから作られている。 */
    if (v2_lint_is_provisional(c, operand, ot))
      return v2_lint_awaited_contains_promise(c, v2_lint_call_result(c, operand, ot), 0);
    if (at == TYPE_ERROR)
      return 2u;
    return v2_lint_contains_promise(c, at, 0);
  }
  if (n.kind == KBinaryExpression && n.child_count == 3) {
    uint16_t op = node(c, child(c, expr, 1)).kind;
    if (op == KCommaToken || v2_lint_is_logical_cond_op(op) || op == KQuestionQuestionToken) {
      uint8_t l = v2_lint_is_floating_expr(c, child(c, expr, 0));
      if (l == 1u) return 1u;
      uint8_t r = v2_lint_is_floating_expr(c, child(c, expr, 2));
      if (r == 1u) return 1u;
      return (l == 2u || r == 2u) ? 2u : 0u;
    }
  }
  if (n.kind == KConditionalExpression && n.child_count == 5) {
    uint8_t t = v2_lint_is_floating_expr(c, child(c, expr, 2));
    if (t == 1u) return 1u;
    uint8_t f = v2_lint_is_floating_expr(c, child(c, expr, 4));
    if (f == 1u) return 1u;
    return (t == 2u || f == 2u) ? 2u : 0u;
  }
  TypeId t = v2_lint_call_result(c, expr, v2_lint_type_of(c, expr));
  if (t == TYPE_ERROR)
    return (n.kind == KYieldExpression && v2_lint_yields_any(c, expr)) ||
        (n.kind == KCallExpression && n.child_count && v2_lint_is_error_call(c, v2_lint_unwrap(c, child(c, expr, 0)))) ? 0u : 2u;
  /* ライブラリの宣言ではanyを返す。型付けは便宜上、渡された型を返している。 */
  if (n.kind == KCallExpression && n.child_count == 3 && v2_lint_is_object_call(c, v2_lint_unwrap(c, child(c, expr, 0)), "setPrototypeOf"))
    return 0u;
  t = v2_lint_resolve_alias(c, t);
  for (unsigned d = 0; d < 16 && c->graph.types[t].kind == TYPE_DEFERRED; d++) {
    TypeId open = expand_alias(c, t);
    if (open == TYPE_POISON || open == t)
      break;
    t = v2_lint_resolve_alias(c, open);
  }
  /* Guard against control-flow widening on unannotated mutable `let` bindings typed as `any`. */
  if (t == TYPE_ANY && c->lint_flags && (c->lint_flags[expr] & 1u))
    return 2u;
  if (n.kind == KCallExpression && n.child_count >= 1 && (t == TYPE_ANY || t == TYPE_VOID)) {
    uint32_t cu = v2_lint_unwrap(c, child(c, expr, 0));
    if (node(c, cu).kind == KNonNullExpression && node(c, cu).child_count == 1 &&
        c->lint_flags && (c->lint_flags[child(c, cu, 0)] & 1u)) {
      uint32_t target = v2_lint_unwrap(c, child(c, cu, 0));
      uint32_t decl = node(c, target).kind == KIdentifier ? v2_lint_find_declaration(c, target, text(c, target)) : V2_NONE;
      uint32_t type = decl == V2_NONE ? V2_NONE : v2_lint_annotation_of(c, decl);
      return t == TYPE_VOID && type != V2_NONE && v2_lint_returns_only_void(c, type) ? 0u : 2u;
    }
    if (node(c, cu).kind == KIdentifier) {
      TypeId ct = v2_lint_type_of(c, cu);
      if (ct == TYPE_ERROR && t == TYPE_VOID && builtin(c, cu, text(c, cu)) &&
          v2_lint_find_declaration(c, cu, text(c, cu)) == V2_NONE)
        return 0u;
      if (ct == TYPE_ANY && t == TYPE_ANY && v2_lint_has_declared_origin(c, cu, 0))
        return 0u;
      if (ct == TYPE_ERROR || ct == TYPE_ANY)
        return 2u;
      Signature *cs = c->graph.types[v2_lint_resolve_alias(c, ct)].signature;
      if (cs && v2_lint_wraps_in_promise(cs->async, cs->generator))
        return 1u;
    }
  }
  uint8_t cp = v2_lint_contains_promise(c, t, 0);
  if (cp != 0u)
    return cp;
  uint8_t state = v2_lint_classify_thenable(c, t, false, V2_THEN_CALLABLE, 0);
  if (state != 1u)
    return state;
  if (n.kind == KCallExpression && n.child_count >= 1) {
    uint32_t callee = v2_lint_unwrap(c, child(c, expr, 0));
    V2AstNode cn = node(c, callee);
    if (cn.kind == KPropertyAccessExpression && cn.child_count >= 2) {
      uint32_t recv = child(c, callee, 0);
      TypeId rt = v2_lint_type_of(c, recv);
      if (rt != TYPE_ERROR && v2_lint_classify_thenable(c, rt, false, V2_THEN_CALLABLE, 0) == 1u) {
        uint32_t prop = child(c, callee, cn.child_count - 1);
        if (node(c, prop).kind == KIdentifier) {
          const char *name = text(c, prop);
          if (eq(name, "finally"))
            return v2_lint_is_floating_expr(c, recv);
          uint32_t argc = 0, first_arg = V2_NONE, second_arg = V2_NONE;
          for (uint32_t k = 1; k < n.child_count; k++) {
            uint32_t ch = child(c, expr, k);
            if (v2_lint_is_non_value_call_child(node(c, ch).kind))
              continue;
            argc++;
            if (argc == 1) first_arg = ch;
            else if (argc == 2) second_arg = ch;
          }
          uint32_t handler = eq(name, "catch") ? first_arg : eq(name, "then") ? second_arg : V2_NONE;
          if (handler != V2_NONE) {
            TypeId ht = v2_lint_type_of(c, handler);
            if (v2_lint_is_handler_callable(c, handler, ht, 0))
              return v2_lint_floating_verdict(true, state);
          }
        }
      }
    }
  }
  return v2_lint_floating_verdict(false, state);
}

static bool v2_lint_check_floating_expr(Checker *c, uint32_t stmt_expr) {
  uint8_t verdict = v2_lint_is_floating_expr(c, stmt_expr);
  if (verdict == 2u)
    return decline(c, stmt_expr, "ambiguous thenable type in no-floating-promises");
  if (verdict == 1u)
    v2_lint_report(c, stmt_expr, "no-floating-promises", "Handle this promise or explicitly discard it with void.");
  return true;
}

static bool v2_lint_check_misused_cond(Checker *c, uint8_t *seen, uint32_t expr, bool is_test) {
  expr = v2_lint_unwrap(c, expr);
  V2AstNode n = node(c, expr);
  if (n.kind == KBinaryExpression && n.child_count == 3) {
    uint16_t op = node(c, child(c, expr, 1)).kind;
    if (v2_lint_is_logical_cond_op(op)) {
      if (!v2_lint_check_misused_cond(c, seen, child(c, expr, 0), true))
        return false;
      if (is_test)
        return v2_lint_check_misused_cond(c, seen, child(c, expr, 2), true);
      return true;
    }
  }
  if (!is_test || (seen[expr] & 1u))
    return true;
  seen[expr] |= 1u;
  TypeId t = v2_lint_type_of(c, expr);
  if (t == TYPE_ERROR)
    return decline(c, expr, "missing condition type for no-misused-promises");
  uint8_t state = v2_lint_classify_thenable(c, t, true, V2_THEN_CALLABLE, 0);
  uint8_t verdict = v2_lint_misused_verdict(state);
  if (verdict == 2u)
    return decline(c, expr, "ambiguous condition type for no-misused-promises");
  if (verdict == 1u)
    v2_lint_report(c, expr, "no-misused-promises", "Expected non-Promise value in a boolean conditional.");
  return true;
}

/* Returns 0 = does not expect void fn, 1 = expects void fn, 2 = ambiguous (decline). */
static uint8_t v2_lint_expects_void_fn(Checker *c, TypeId expected, unsigned depth) {
  if (depth > 12)
    return 2u;
  expected = v2_lint_resolve_alias(c, expected);
  if (expected == TYPE_ERROR || expected == TYPE_ANY || expected == TYPE_UNKNOWN || expected == TYPE_NEVER)
    return 0u;
  if (expected == TYPE_POISON)
    return 2u;
  V2Type vt = c->graph.types[expected];
  if (vt.kind == TYPE_DEFERRED || vt.kind == TYPE_INDEXED || vt.kind == TYPE_PARAMETER)
    return 2u;
  if (vt.kind == TYPE_UNION) {
    if (vt.intersection)
      return 2u;
    bool has_void = false, has_non_void_fn = false, has_amb = false;
    for (uint32_t k = 0; k < vt.count; k++) {
      TypeId mk = v2_lint_resolve_alias(c, vt.members[k]);
      if (mk == TYPE_UNDEFINED || mk == TYPE_NULL)
        continue;
      V2Type m = c->graph.types[mk];
      if (m.kind == TYPE_FUNCTION || (m.kind == TYPE_RECORD && m.signature)) {
        uint8_t s = v2_lint_expects_void_fn(c, mk, depth + 1);
        if (s == 1u) has_void = true;
        else if (s == 2u) has_amb = true;
        else has_non_void_fn = true;
      }
    }
    if (has_amb) return 2u;
    if (has_void && has_non_void_fn) return 0u;
    return has_void ? 1u : 0u;
  }
  Signature *sig = vt.signature;
  if (!sig)
    return 0u;
  if (sig->overload)
    return 2u;
  TypeId res = v2_lint_resolve_alias(c, sig->result);
  if (res == TYPE_VOID)
    return 1u;
  if (res == TYPE_POISON)
    return 2u;
  return 0u;
}

static uint8_t v2_lint_fn_returns_thenable(Checker *c, TypeId actual, unsigned depth) {
  if (depth > 12)
    return 2u;
  actual = v2_lint_resolve_alias(c, actual);
  if (actual == TYPE_ERROR || actual == TYPE_ANY || actual == TYPE_UNKNOWN || actual == TYPE_NEVER)
    return 0u;
  if (actual == TYPE_POISON)
    return 2u;
  V2Type vt = c->graph.types[actual];
  if (vt.kind == TYPE_DEFERRED || vt.kind == TYPE_INDEXED || vt.kind == TYPE_PARAMETER)
    return 2u;
  if (vt.kind == TYPE_UNION) {
    bool has_yes = false, has_amb = false;
    for (uint32_t k = 0; k < vt.count; k++) {
      uint8_t s = v2_lint_fn_returns_thenable(c, vt.members[k], depth + 1);
      if (s == 1u) has_yes = true;
      else if (s == 2u) has_amb = true;
    }
    if (has_yes) return 1u;
    return has_amb ? 2u : 0u;
  }
  Signature *sig = vt.signature;
  if (!sig)
    return 0u;
  if (sig->overload)
    return 2u;
  if (v2_lint_wraps_in_promise(sig->async, sig->generator))
    return 1u;
  return v2_lint_classify_thenable(c, sig->result, false, V2_THEN_CALLABLE, 0);
}

static bool v2_lint_has_async_keyword(Checker *c, uint32_t expr) {
  V2AstNode n = node(c, expr);
  if (n.kind != KArrowFunction && n.kind != KFunctionExpression)
    return false;
  bool async = false, generator = false;
  for (uint32_t k = 0; k < n.child_count; k++) {
    async |= node(c, child(c, expr, k)).kind == KAsyncKeyword;
    generator |= node(c, child(c, expr, k)).kind == KAsteriskToken;
  }
  return v2_lint_wraps_in_promise(async, generator);
}

static bool v2_lint_check_void_return_node(Checker *c, uint32_t expr, TypeId expected, const char *place, bool unwrap_async) {
  expr = v2_lint_unwrap(c, expr);
  if (node(c, expr).kind == KConditionalExpression && node(c, expr).child_count == 5)
    return v2_lint_check_void_return_node(c, child(c, expr, 2), expected, place, unwrap_async) &&
           v2_lint_check_void_return_node(c, child(c, expr, 4), expected, place, unwrap_async);
  if (expected == TYPE_ERROR || expected == 0)
    return true;
  /* Fast path: non-function expressions (literals, primitives, plain records) can never violate checksVoidReturn. */
  uint8_t rt;
  if (v2_lint_has_async_keyword(c, expr)) {
    rt = 1u;
  } else {
    TypeId actual = v2_lint_type_of(c, expr);
    if (actual != TYPE_ERROR) {
      if (unwrap_async) {
        TypeId ra = v2_lint_resolve_alias(c, actual);
        if (c->graph.types[ra].kind == TYPE_PROMISE && c->graph.types[ra].base)
          actual = c->graph.types[ra].base;
      }
      rt = v2_lint_fn_returns_thenable(c, actual, 0);
      if (rt == 0u)
        return true;
    } else {
      rt = 2u;
    }
  }
  uint8_t ev = v2_lint_expects_void_fn(c, expected, 0);
  if (ev == 0u)
    return true;
  if (rt == 2u && v2_lint_type_of(c, expr) == TYPE_ERROR)
    return decline(c, expr, "missing actual type for void-return check");
  uint8_t verdict = v2_lint_void_return_verdict(ev, rt);
  if (verdict == 2u)
    return decline(c, expr, "ambiguous void-return callback in no-misused-promises");
  if (verdict == 1u)
    v2_lint_report(c, expr, "no-misused-promises",
                   format(c->graph.arena, "Promise-returning function provided to %s where a void return was expected.", place));
  return true;
}

/* Returns: 0 = non-zero numeric/bigint literal, 1 = zero or NaN (falsy), 2 = unparseable (decline). */
static uint8_t v2_lint_classify_numeric_literal(const char *s, bool is_bigint) {
  if (!s || !*s)
    return 2u;
  if (eq(s, "NaN"))
    return 1u;
  if (*s == '+' || *s == '-')
    s++;
  size_t len = strlen(s);
  if (is_bigint) {
    if (len > 0 && s[len - 1] == 'n')
      len--;
  }
  if (len == 0)
    return 2u;
  /* Handle 0x / 0b / 0o prefixed literals */
  if (len >= 2 && s[0] == '0' && (s[1] == 'x' || s[1] == 'X' || s[1] == 'b' || s[1] == 'B' || s[1] == 'o' || s[1] == 'O')) {
    bool has_digit = false, all_zero = true;
    for (size_t k = 2; k < len; k++) {
      if (s[k] == '_') continue;
      has_digit = true;
      if (s[k] != '0') all_zero = false;
    }
    return has_digit ? (all_zero ? 1u : 0u) : 2u;
  }
  /* Decimal (including 0.0, 0e0, 0_0, 1e-400 underflow to 0, 5e-324 non-zero) */
  if (is_bigint) {
    bool has_digit = false, all_zero = true;
    for (size_t k = 0; k < len; k++) {
      char ch = s[k];
      if (ch == '_') continue;
      if (ch < '0' || ch > '9') return 2u;
      has_digit = true;
      if (ch != '0') all_zero = false;
    }
    return has_digit ? (all_zero ? 1u : 0u) : 2u;
  }
  char clean[128];
  size_t out_len = 0;
  for (size_t k = 0; k < len; k++) {
    if (s[k] == '_') continue;
    if (out_len + 1 >= sizeof clean) return 2u;
    clean[out_len++] = s[k];
  }
  if (out_len == 0) return 2u;
  clean[out_len] = '\0';
  char *endptr = NULL;
  double val = strtod(clean, &endptr);
  if (!endptr || *endptr != '\0') return 2u;
  return (val == 0.0 || val != val) ? 1u : 0u;
}

typedef struct {
  bool any_unknown;
  bool ambiguous;
  bool truthy;
  bool falsy;
  bool nullish;
  bool non_nullish;
} V2LintTruth;

static void v2_lint_classify_truth(Checker *c, TypeId t, V2LintTruth *out, unsigned depth) {
  if (depth > 20) {
    out->ambiguous = true;
    return;
  }
  t = v2_lint_resolve_alias(c, t);
  if (t == TYPE_POISON) {
    out->ambiguous = true;
    return;
  }
  if (t == TYPE_ANY || t == TYPE_UNKNOWN || t == TYPE_ERROR) {
    out->any_unknown = true;
    return;
  }
  if (t == TYPE_NEVER)
    return;
  V2Type vt = c->graph.types[t];
  switch (vt.kind) {
  case TYPE_VOID:
    out->any_unknown = true;
    return;
  case TYPE_UNDEFINED:
  case TYPE_NULL:
    out->falsy = true;
    out->nullish = true;
    return;
  case TYPE_BOOLEAN:
    out->truthy = true;
    out->falsy = true;
    out->non_nullish = true;
    return;
  case TYPE_NUMBER:
  case TYPE_STRING:
  case TYPE_BIGINT:
    out->truthy = true;
    out->falsy = true;
    out->non_nullish = true;
    return;
  case TYPE_SYMBOL:
  case TYPE_UNIQUE:
  case TYPE_FUNCTION:
  case TYPE_ARRAY:
  case TYPE_TUPLE:
  case TYPE_PROMISE:
  case TYPE_REGEXP:
  case TYPE_DATE:
  case TYPE_EXCEPTION:
  case TYPE_CONSTRUCTOR:
  case TYPE_OBJECT:
  case TYPE_COLLECTION:
    out->truthy = true;
    out->non_nullish = true;
    return;
  case TYPE_LITERAL:
    out->non_nullish = true;
    if (vt.base == TYPE_BOOLEAN) {
      if (vt.literal && eq(vt.literal, "false"))
        out->falsy = true;
      else
        out->truthy = true;
      return;
    }
    if (vt.base == TYPE_STRING) {
      if (vt.literal && (vt.literal[0] == '\0' ||
          (vt.fresh && (eq(vt.literal, "\"\"") || eq(vt.literal, "''")))))
        out->falsy = true;
      else
        out->truthy = true;
      return;
    }
    if (vt.base == TYPE_NUMBER) {
      uint8_t nz = v2_lint_classify_numeric_literal(vt.literal, false);
      if (nz == 1u) out->falsy = true;
      else if (nz == 0u) out->truthy = true;
      else out->ambiguous = true;
      return;
    }
    if (vt.base == TYPE_BIGINT) {
      uint8_t nz = v2_lint_classify_numeric_literal(vt.literal, true);
      if (nz == 1u) out->falsy = true;
      else if (nz == 0u) out->truthy = true;
      else out->ambiguous = true;
      return;
    }
    out->ambiguous = true;
    return;
  case TYPE_RECORD:
  case TYPE_CLASS:
  case TYPE_LIB:
    if (vt.incomplete || vt.lazy) {
      out->ambiguous = true;
      return;
    }
    /* An empty record `{}`, a number-indexed record without required non-proto members (accepts `""`),
       or a record whose required members are all primitive-prototype properties can accept falsy primitives in TS! */
    if (vt.kind == TYPE_RECORD) {
      if (!vt.properties && !vt.signature && !vt.construct && !vt.base && !vt.number_index) {
        out->truthy = true;
        out->falsy = true;
        out->non_nullish = true;
        return;
      }
      if (!vt.signature && !vt.construct && !vt.base) {
        bool has_non_proto_required = false;
        for (Property *pr = vt.properties; pr; pr = pr->next) {
          if (pr->optional)
            continue;
          if (!pr->name || !(eq(pr->name, "length") || eq(pr->name, "constructor") ||
                             eq(pr->name, "toString") || eq(pr->name, "valueOf") ||
                             eq(pr->name, "toLocaleString") || eq(pr->name, "charAt") || eq(pr->name, "charCodeAt") ||
                             eq(pr->name, "codePointAt") || eq(pr->name, "concat") || eq(pr->name, "at") ||
                             eq(pr->name, "slice") || eq(pr->name, "substring") || eq(pr->name, "substr") ||
                             eq(pr->name, "trim") || eq(pr->name, "trimStart") || eq(pr->name, "trimEnd") ||
                             eq(pr->name, "padStart") || eq(pr->name, "padEnd") || eq(pr->name, "repeat") ||
                             eq(pr->name, "split") || eq(pr->name, "match") || eq(pr->name, "matchAll") ||
                             eq(pr->name, "search") || eq(pr->name, "normalize") || eq(pr->name, "localeCompare") ||
                             eq(pr->name, "indexOf") || eq(pr->name, "lastIndexOf") || eq(pr->name, "includes") ||
                             eq(pr->name, "startsWith") || eq(pr->name, "endsWith") ||
                             eq(pr->name, "replace") || eq(pr->name, "replaceAll") ||
                             eq(pr->name, "toLowerCase") || eq(pr->name, "toUpperCase") ||
                             eq(pr->name, "toLocaleLowerCase") || eq(pr->name, "toLocaleUpperCase") ||
                             eq(pr->name, "toFixed") || eq(pr->name, "toExponential") ||
                             eq(pr->name, "toPrecision") || eq(pr->name, "hasOwnProperty") ||
                             eq(pr->name, "isPrototypeOf") || eq(pr->name, "propertyIsEnumerable"))) {
            has_non_proto_required = true;
            break;
          }
        }
        if (!has_non_proto_required) {
          out->ambiguous = true;
          return;
        }
      }
    }
    out->truthy = true;
    out->non_nullish = true;
    return;
  case TYPE_UNION:
    if (vt.intersection) {
      out->ambiguous = true;
      return;
    }
    for (uint32_t k = 0; k < vt.count; k++)
      v2_lint_classify_truth(c, vt.members[k], out, depth + 1);
    return;
  default:
    out->ambiguous = true;
    return;
  }
}

static bool v2_lint_is_constant_true_literal(Checker *c, uint32_t expr) {
  expr = v2_lint_unwrap(c, expr);
  return node(c, expr).kind == KTrueKeyword;
}

static bool v2_lint_receiver_has_unchecked_prop(Checker *c, TypeId rt, const char *prop_name, unsigned depth) {
  if (depth > 16)
    return true;
  rt = v2_lint_resolve_alias(c, rt);
  if (rt == TYPE_ERROR || rt == TYPE_POISON)
    return false;
  V2Type rvt = c->graph.types[rt];
  if (rvt.kind == TYPE_UNION && !rvt.intersection) {
    for (uint32_t k = 0; k < rvt.count; k++)
      if (v2_lint_receiver_has_unchecked_prop(c, rvt.members[k], prop_name, depth + 1))
        return true;
    return false;
  }
  if (rvt.kind == TYPE_RECORD && rvt.base != 0)
    return !prop_name || !member(rvt, prop_name);
  return false;
}

static bool v2_lint_is_unchecked_index_access(Checker *c, uint32_t u, unsigned depth) {
  if (c->project->no_unchecked_indexed_access)
    return false;
  if (depth > 16)
    return true;
  u = v2_lint_unwrap(c, u);
  V2AstNode n = node(c, u);
  if (n.kind == KElementAccessExpression)
    return true;
  if (n.kind == KNonNullExpression && n.child_count == 1)
    return v2_lint_is_unchecked_index_access(c, child(c, u, 0), depth + 1);
  if (n.kind == KPrefixUnaryExpression && n.child_count == 1 && c->source[c->ast->atoms[u].start] == '!')
    return v2_lint_is_unchecked_index_access(c, child(c, u, 0), depth + 1);
  if (n.kind == KConditionalExpression && n.child_count == 5)
    return v2_lint_is_unchecked_index_access(c, child(c, u, 2), depth + 1) ||
           v2_lint_is_unchecked_index_access(c, child(c, u, 4), depth + 1);
  if (n.kind == KBinaryExpression && n.child_count == 3) {
    uint16_t op = node(c, child(c, u, 1)).kind;
    if (v2_lint_is_logical_cond_op(op) || op == KQuestionQuestionToken)
      return v2_lint_is_unchecked_index_access(c, child(c, u, 0), depth + 1) ||
             v2_lint_is_unchecked_index_access(c, child(c, u, 2), depth + 1);
    if (op == KCommaToken || v2_lint_is_assignment_op(op))
      return v2_lint_is_unchecked_index_access(c, child(c, u, 2), depth + 1);
  }
  if (n.kind == KPropertyAccessExpression && n.child_count >= 2) {
    TypeId rt = v2_lint_type_of(c, child(c, u, 0));
    if (rt != TYPE_ERROR) {
      uint32_t prop = child(c, u, n.child_count - 1);
      const char *pname = node(c, prop).kind == KIdentifier ? text(c, prop) : NULL;
      if (v2_lint_receiver_has_unchecked_prop(c, rt, pname, 0))
        return true;
    }
  }
  return false;
}

static bool v2_lint_check_unnecessary_cond(Checker *c, uint32_t expr, bool is_loop) {
  uint32_t u = v2_lint_unwrap(c, expr);
  if (c->lint_flags[u] & V2_LINT_STALE_VERDICT)
    return true;
  if (v2_lint_is_unchecked_index_access(c, u, 0))
    return decline(c, expr, "unchecked index access in no-unnecessary-condition");
  if (node(c, u).kind == KObjectLiteralExpression || node(c, u).kind == KArrayLiteralExpression ||
      node(c, u).kind == KFunctionExpression || node(c, u).kind == KArrowFunction) {
    v2_lint_report(c, expr, "no-unnecessary-condition", "Unnecessary conditional, value is always truthy.");
    return true;
  }
  if (node(c, u).kind == KPrefixUnaryExpression && node(c, u).child_count == 1 &&
      c->source[c->ast->atoms[u].start] == '!') {
    uint32_t inner = v2_lint_unwrap(c, child(c, u, 0));
    TypeId it = v2_lint_type_of(c, inner);
    if (it != TYPE_ERROR) {
      V2LintTruth itr = {0};
      v2_lint_classify_truth(c, it, &itr, 0);
      if (!itr.any_unknown && !itr.ambiguous && (itr.truthy != itr.falsy)) {
        /* Negating an always-truthy value is always falsy, and vice versa. */
        bool negated_truthy = itr.falsy;
        bool negated_falsy = itr.truthy;
        uint8_t verdict = v2_lint_truthiness_verdict(false, false, negated_truthy, negated_falsy, false);
        if (verdict == 1u)
          v2_lint_report(c, expr, "no-unnecessary-condition", "Unnecessary conditional, value is always truthy.");
        else if (verdict == 2u)
          v2_lint_report(c, expr, "no-unnecessary-condition", "Unnecessary conditional, value is always falsy.");
        return true;
      }
    }
  }
  TypeId t = v2_lint_type_of(c, expr);
  if (t == TYPE_ERROR)
    return decline(c, expr, "missing type in no-unnecessary-condition");
  V2LintTruth tr = {0};
  v2_lint_classify_truth(c, t, &tr, 0);
  bool const_loop = is_loop && v2_lint_is_constant_true_literal(c, expr);
  uint8_t verdict = v2_lint_truthiness_verdict(tr.any_unknown, tr.ambiguous, tr.truthy, tr.falsy, const_loop);
  if (verdict == 3u)
    return decline(c, expr, "ambiguous truthiness in no-unnecessary-condition");
  if (verdict == 1u)
    v2_lint_report(c, expr, "no-unnecessary-condition", "Unnecessary conditional, value is always truthy.");
  else if (verdict == 2u)
    v2_lint_report(c, expr, "no-unnecessary-condition", "Unnecessary conditional, value is always falsy.");
  return true;
}

static bool v2_lint_check_nullish_lhs(Checker *c, uint32_t lhs) {
  uint32_t u = v2_lint_unwrap(c, lhs);
  if (c->lint_flags[u] & V2_LINT_STALE_VERDICT)
    return true;
  if (v2_lint_is_unchecked_index_access(c, u, 0))
    return decline(c, lhs, "unchecked index access in nullish coalescing");
  TypeId t = v2_lint_type_of(c, lhs);
  if (t == TYPE_ERROR)
    return decline(c, lhs, "missing type for nullish coalescing");
  V2LintTruth tr = {0};
  v2_lint_classify_truth(c, t, &tr, 0);
  uint8_t verdict = v2_lint_nullish_verdict(tr.any_unknown, tr.ambiguous, tr.nullish, tr.non_nullish);
  if (verdict == 3u)
    return decline(c, lhs, "ambiguous nullish type in no-unnecessary-condition");
  if (verdict == 1u)
    v2_lint_report(c, lhs, "no-unnecessary-condition",
                   "Unnecessary conditional, expected left-hand side of `??` operator to be possibly null or undefined.");
  else if (verdict == 2u)
    v2_lint_report(c, lhs, "no-unnecessary-condition",
                   "Unnecessary conditional, left-hand side of `??` operator is always null or undefined.");
  return true;
}

static bool v2_lint_has_optional_chain_ancestor(Checker *c, uint32_t u) {
  for (unsigned d = 0; d < 32; d++) {
    u = v2_lint_unwrap(c, u);
    V2AstNode n = node(c, u);
    if (n.kind != KPropertyAccessExpression && n.kind != KElementAccessExpression &&
        n.kind != KCallExpression && n.kind != KNonNullExpression)
      return false;
    if (n.child_count >= 2 && node(c, child(c, u, 1)).kind == KQuestionDotToken)
      return true;
    if (n.child_count == 0)
      return false;
    u = child(c, u, 0);
  }
  return true;
}

static bool v2_lint_check_optional_chain(Checker *c, uint32_t expr, uint32_t base_node) {
  uint32_t u = v2_lint_unwrap(c, base_node);
  if (c->lint_flags[u] & V2_LINT_STALE_VERDICT)
    return true;
  if (v2_lint_is_unchecked_index_access(c, u, 0))
    return decline(c, expr, "unchecked index access in optional chain");
  if (v2_lint_has_optional_chain_ancestor(c, u))
    return decline(c, expr, "chained optional access in no-unnecessary-condition");
  TypeId t = v2_lint_type_of(c, base_node);
  if (t == TYPE_ERROR)
    return decline(c, expr, "missing receiver type for optional chain");
  V2LintTruth tr = {0};
  v2_lint_classify_truth(c, t, &tr, 0);
  uint8_t verdict = v2_lint_opt_chain_verdict(tr.any_unknown, tr.ambiguous, tr.nullish);
  if (verdict == 2u)
    return decline(c, expr, "ambiguous receiver type in optional chain");
  /* 連鎖した`x?.a?.b`は式の開始位置がすべて同じになるので、式ではなく`?.`の位置を指摘する。 */
  if (verdict == 1u)
    v2_lint_report(c, child(c, expr, 1), "no-unnecessary-condition", "Unnecessary optional chain on a non-nullish value.");
  return true;
}

static const char *v2_lint_switch_atom_name(Checker *c, TypeId t) {
  t = v2_lint_resolve_alias(c, t);
  if (t == TYPE_UNDEFINED) return "undefined";
  if (t == TYPE_NULL) return "null";
  V2Type vt = c->graph.types[t];
  if (vt.kind == TYPE_LITERAL && vt.literal) {
    if (vt.base == TYPE_STRING) {
      size_t len = strlen(vt.literal);
      if (vt.fresh && len >= 2 && (vt.literal[0] == '"' || vt.literal[0] == '\'') && vt.literal[len - 1] == vt.literal[0])
        return format(c->graph.arena, "\"%.*s\"", (int)(len - 2), vt.literal + 1);
      return format(c->graph.arena, "\"%s\"", vt.literal);
    }
    return vt.literal;
  }
  if (vt.kind == TYPE_ENUM && vt.literal)
    return vt.literal;
  return NULL;
}

static bool v2_lint_collect_switch_members(Checker *c, TypeId t, const char **names, uint32_t *count, uint32_t cap, unsigned depth) {
  if (depth > 12)
    return false;
  t = v2_lint_resolve_alias(c, t);
  if (t == TYPE_NEVER)
    return true;
  if (t == TYPE_BOOLEAN) {
    if (*count + 2 > cap)
      return false;
    names[(*count)++] = "false";
    names[(*count)++] = "true";
    return true;
  }
  V2Type vt = c->graph.types[t];
  if (vt.kind == TYPE_PARAMETER && vt.base && vt.base != TYPE_UNKNOWN && vt.base != TYPE_ANY)
    return v2_lint_collect_switch_members(c, vt.base, names, count, cap, depth + 1);
  if (vt.kind == TYPE_UNION && !vt.intersection) {
    for (uint32_t k = 0; k < vt.count; k++)
      if (!v2_lint_collect_switch_members(c, vt.members[k], names, count, cap, depth + 1))
        return false;
    return true;
  }
  const char *name = v2_lint_switch_atom_name(c, t);
  if (!name)
    return false;
  for (uint32_t k = 0; k < *count; k++)
    if (eq(names[k], name))
      return true;
  if (*count >= cap)
    return false;
  names[(*count)++] = name;
  return true;
}

/* 式の値が`typeof x`か、それを初期値に持つ変数・引数・束縛要素か。別名をたどりきれなければ真にして辞退させる。 */
static bool v2_lint_is_typeof_value(Checker *c, uint32_t expr, unsigned depth) {
  if (depth > 8)
    return true;
  expr = v2_lint_unwrap(c, expr);
  if (node(c, expr).kind != KIdentifier)
    return node(c, expr).kind == KTypeOfExpression;
  uint32_t decl = v2_lint_find_declaration(c, expr, text(c, expr));
  if (decl == V2_NONE || decl == c->ast->root)
    return decl != V2_NONE;
  uint16_t kind = node(c, decl).kind;
  if (kind != KVariableDeclaration && kind != KParameter && kind != KBindingElement)
    return false;
  /* 名前の次が最後の子なら初期値か型注釈。型注釈はtypeof式にも識別子にもならない。 */
  uint32_t name = v2_lint_binding_name(c, decl), count = node(c, decl).child_count;
  return name != V2_NONE && name + 2 == count && v2_lint_is_typeof_value(c, child(c, decl, count - 1), depth + 1);
}

static bool v2_lint_check_switch(Checker *c, uint32_t sw) {
  V2AstNode n = node(c, sw);
  if (n.child_count < 2)
    return decline(c, sw, "malformed switch statement");
  uint32_t disc = child(c, sw, 0), block = child(c, sw, 1);
  if (node(c, block).kind != KCaseBlock)
    return decline(c, sw, "malformed switch case block");
  TypeId dt = v2_lint_type_of(c, disc);
  if (dt == TYPE_ERROR)
    return decline(c, sw, "missing switch discriminant type");
  dt = v2_lint_resolve_alias(c, dt);
  V2Type dvt = c->graph.types[dt];
  if (dvt.kind == TYPE_ENUM && !dvt.parameter)
    return decline(c, sw, "enum container discriminant in switch");
  /* Only union / boolean / enum / constrained-parameter discriminants are checked. */
  bool type_name = false;
  if (dt == TYPE_STRING) {
    /* `typeof x`の型はTypeScriptでは8個の文字列リテラルのunionだが、ここではstringになっている。
       変数を経由したときは途中で絞り込まれている可能性があるので辞退する。 */
    uint32_t source = v2_lint_unwrap(c, disc);
    type_name = node(c, source).kind == KTypeOfExpression;
    if (!type_name && v2_lint_is_typeof_value(c, source, 0))
      return decline(c, sw, "typeof variable discriminant in switch");
  }
  bool is_candidate = type_name || (dt == TYPE_BOOLEAN) || (dvt.kind == TYPE_UNION && !dvt.intersection) ||
                      (dvt.kind == TYPE_ENUM) || (dvt.kind == TYPE_PARAMETER && dvt.base && dvt.base != TYPE_UNKNOWN);
  if (!is_candidate)
    return true;
  static const char *const type_names[] = {"\"string\"", "\"number\"", "\"bigint\"", "\"boolean\"",
                                           "\"symbol\"", "\"undefined\"", "\"object\"", "\"function\""};
  const char *expected[64];
  uint32_t expected_count = 0;
  while (type_name && expected_count < sizeof type_names / sizeof *type_names)
    expected[expected_count] = type_names[expected_count], expected_count++;
  if (!type_name && !v2_lint_collect_switch_members(c, dt, expected, &expected_count, 64, 0))
    return decline(c, sw, "unmodeled switch discriminant type");
  bool has_default = false;
  bool matched[64] = {0};
  for (uint32_t k = 0; k < node(c, block).child_count; k++) {
    uint32_t clause = child(c, block, k);
    if (node(c, clause).kind == KDefaultClause) {
      has_default = true;
      continue;
    }
    if (node(c, clause).kind != KCaseClause || node(c, clause).child_count < 1)
      return decline(c, clause, "unsupported switch clause");
    uint32_t case_expr = child(c, clause, 0);
    TypeId ct = v2_lint_type_of(c, case_expr);
    const char *cname = NULL;
    if (ct != TYPE_ERROR) {
      cname = v2_lint_switch_atom_name(c, ct);
    } else {
      uint32_t cu = v2_lint_unwrap(c, case_expr);
      V2AstNode cn = node(c, cu);
      if (cn.kind == KStringLiteral) {
        const char *s = slice(c, cu, 1, 1);
        if (s) cname = format(c->graph.arena, "\"%s\"", s);
      } else if (cn.kind == KNumericLiteral || cn.kind == KBigIntLiteral) {
        cname = text(c, cu);
      } else if (cn.kind == KTrueKeyword) {
        cname = "true";
      } else if (cn.kind == KFalseKeyword) {
        cname = "false";
      } else if (cn.kind == KNullKeyword) {
        cname = "null";
      } else if (cn.kind == KIdentifier && eq(text(c, cu), "undefined")) {
        cname = "undefined";
      }
    }
    if (!cname)
      return decline(c, case_expr, "non-literal switch case expression");
    for (uint32_t m = 0; m < expected_count; m++)
      if (eq(expected[m], cname))
        matched[m] = true;
  }
  uint32_t missing_count = 0;
  for (uint32_t m = 0; m < expected_count; m++)
    if (!matched[m])
      missing_count++;
  if (v2_lint_switch_verdict(has_default, expected_count, missing_count) == 1u) {
    char *msg = NULL;
    for (uint32_t m = 0; m < expected_count; m++) {
      if (matched[m])
        continue;
      msg = msg ? format(c->graph.arena, "%s | %s", msg, expected[m])
                : format(c->graph.arena, "Switch is not exhaustive. Cases not matched: %s", expected[m]);
    }
    v2_lint_report(c, disc, "switch-exhaustiveness-check", msg);
  }
  return true;
}

static bool v2_lint_for_cond_node(Checker *c, uint32_t for_node, uint32_t *cond_out) {
  /* Identify the condition slot of a KForStatement by scanning tokens between ';' and ';'. */
  *cond_out = V2_NONE;
  V2AstNode fn = node(c, for_node);
  if (fn.child_count <= 1)
    return true;
  uint32_t body = child(c, for_node, fn.child_count - 1);
  V2LexerState l = {.s = c->source, .size = node(c, body).pos, .end = c->ast->atoms[for_node].start};
  int paren = 0, brace = 0;
  uint32_t semi1 = 0, semi2 = 0;
  for (;;) {
    v2_next(&l);
    if (l.kind == KEndOfFile || l.start >= node(c, body).pos)
      break;
    if (l.kind == KOpenParenToken)
      paren++;
    else if (l.kind == KCloseParenToken) {
      paren--;
      if (paren <= 0)
        break;
    } else if (l.kind == KOpenBraceToken)
      brace++;
    else if (l.kind == KCloseBraceToken)
      brace--;
    else if (paren == 1 && brace == 0 && l.kind == KSemicolonToken) {
      if (!semi1)
        semi1 = l.end;
      else if (!semi2) {
        semi2 = l.start;
        break;
      }
    }
  }
  if (!semi1 || !semi2)
    return false;
  for (uint32_t k = 0; k + 1 < fn.child_count; k++) {
    uint32_t ch = child(c, for_node, k);
    uint32_t st = c->ast->atoms[ch].start;
    if (st >= semi1 && st < semi2) {
      *cond_out = ch;
      return true;
    }
  }
  return true;
}

/* ===== 本体を文単位で省く ===== */

/* 式文の呼び出しが放置されたPromiseかどうかは、呼び出し先のシグネチャだけで決まることが多い。そこで、報告し得る場所の
   呼び出し先に使う名前（生きている名前）を宣言・代入・絞り込みする文だけを検査し、残りの文は型を付けずに飛ばす。
   飛ばした宣言の名前には罠を置く。検査した文が罠の名前を引いたら結果を捨て、引数まで含めて計画し直すか、本体を省かずに検査する。
   名前は綴りだけで比べるので、別の変数と重なったときは多めに検査する。 */
enum {
  LINT_PLAN_SKIP = 1,       /* 文を検査しない。宣言した名前には罠を置く */
  LINT_PLAN_HEAD = 2,       /* 条件や反復の対象を検査せず、中の文だけを検査する */
  LINT_PLAN_SITE = 4,       /* 呼び出し先だけに型を付けて判定する */
  LINT_PLAN_LIVE_ARGS = 8,  /* 引数に、残りの検査で引く名前がある */
  LINT_PLAN_CLOSURES = 16,  /* 中のアロー関数の本体だけを直接検査する */
  LINT_PLAN_ARM = 32,       /* レシーバの変数の初期化子を、分岐ごとに調べる */
  LINT_PLAN_WHOLE = 64,     /* 呼び出し先だけでは決まらなかった。計画し直しても消さない */
  LINT_PLAN_GIVE_UP = 128,  /* この本体は省かない。計画し直しても消さない */
  LINT_PLAN_READY = 256,    /* 文に出る名前がすべて生きている。名前に効く文を省いていないので、このまま検査できる */
  LINT_PLAN_EFFECT = 512,   /* 式文は報告しない。戻らない呼び出しとasserts述語だけを調べる */
  LINT_PLAN_KEPT = LINT_PLAN_WHOLE | LINT_PLAN_GIVE_UP
};

/* 初期化子の検査を省いた変数siteのレシーバと、その初期化子。 */
typedef struct V2LintArm {
  uint32_t site, init;
  struct V2LintArm *next;
} V2LintArm;

typedef struct {
  uint32_t *slots, count, capacity;
} V2LintNames;

typedef struct {
  Checker *c;
  /* live: 報告の判定に要る名前。derived: liveから作った値の名前。条件に出ると、liveの型を絞り込むことがある。
     armed: 初期化子を分岐ごとに調べる変数と、その途中で型を引く名前。条件に出たら、その調べ方をやめる。 */
  V2LintNames live, derived, armed;
  /* 本体の外で宣言した名前のうち、条件に出るとほかの変数の型を絞り込むもの（`const ok = typeof x === "string"`など）。 */
  V2LintNames aliases;
  uint32_t root, skipped;
  /* 今いる場所から見える宣言だけを、内側のものほど後ろに置く。ブロックを出たら取り除く。 */
  uint32_t candidates;
  struct { uint32_t name, declaration; } candidate[16];
  /* 本体のブロックで宣言した名前。文の順に並ぶ。最初に使うときに作る。 */
  struct { uint32_t name, statement, scope; } *declared;
  uint32_t declared_count;
  V2LintArm *outer_arms;
  /* 計画をたどる再帰の深さ。検査は計画と同じ道をたどるので、これより深くならない。 */
  unsigned depth;
  /* narrowed: 本体の外に、型を絞り込んだ変数がある。 */
  bool changed, no_arms, collected, narrowed;
  /* 名前の集合を広げる繰り返しの1回目か。 */
  bool first;
} V2LintSlice;

static bool v2_lint_needs_types(Checker *c, uint32_t i) {
  return v2_lint_sites_need_types(c->lint_site_mask[i], c->project->floating, c->project->await_thenable);
}

/* 構文木は後順なので、iの部分木は[この値, i]に連続して並ぶ。 */
static uint32_t v2_lint_first_node(Checker *c, uint32_t i) {
  while (node(c, i).child_count)
    i = child(c, i, 0);
  return i;
}

static bool v2_lint_names_has(const V2LintNames *names, uint32_t key) {
  if (!names->count)
    return false;
  uint32_t slot = v2_lint_names_slot(names->slots, names->capacity, key);
  return slot < names->capacity && names->slots[slot] == key;
}

/* 表には必ず空きがあるので、入れる位置は見つかる。 */
static void v2_lint_names_put(V2LintNames *names, uint32_t key) {
  uint32_t slot = v2_lint_names_slot(names->slots, names->capacity, key);
  if (slot < names->capacity)
    names->slots[slot] = key;
}

static void v2_lint_names_add(V2LintSlice *s, V2LintNames *names, uint32_t key) {
  if (v2_lint_names_has(names, key))
    return;
  if (v2_check_index_overfull(names->count + 1, names->capacity)) {
    V2LintNames old = *names;
    names->capacity = v2_lint_names_capacity(old.capacity);
    names->slots = alloc_zero(s->c->graph.arena, names->capacity * sizeof *names->slots);
    for (uint32_t k = 0; k < old.capacity; k++)
      if (old.slots[k])
        v2_lint_names_put(names, old.slots[k]);
  }
  v2_lint_names_put(names, key);
  names->count++;
  s->changed = true;
}

static void v2_lint_names_add_all(V2LintSlice *s, V2LintNames *names, uint32_t i) {
  for (uint32_t u = v2_lint_first_node(s->c, i); u <= i; u++)
    if (s->c->lint_names[u])
      v2_lint_names_add(s, names, s->c->lint_names[u]);
}

static bool v2_lint_mentions(V2LintSlice *s, const V2LintNames *names, uint32_t i) {
  if (!names->count)
    return false;
  for (uint32_t u = v2_lint_first_node(s->c, i); u <= i; u++)
    if (s->c->lint_names[u] % 2u && v2_lint_names_has(names, s->c->lint_names[u]))
      return true;
  return false;
}

static bool v2_lint_has_all_names(V2LintSlice *s, const V2LintNames *names, uint32_t i) {
  for (uint32_t u = v2_lint_first_node(s->c, i); u <= i; u++)
    if (s->c->lint_names[u] && !v2_lint_names_has(names, s->c->lint_names[u]))
      return false;
  return true;
}

/* `++x`か`--x`か。 */
static bool v2_lint_is_prefix_step(Checker *c, uint32_t i) {
  const char *at = c->source + c->ast->atoms[i].start;
  return node(c, i).kind == KPrefixUnaryExpression && (at[0] == '+' || at[0] == '-') && at[1] == at[0];
}

/* 分岐ごとに調べる変数の初期化子`x = (表[キー] = ...)`か。同じ表に書き戻すだけなので、表の型を変えない。
   表[キー]の参照は代入で絞り込まれるので、同じ表をこの宣言の外でも添字で参照するなら、書き込みとして扱う。 */
static bool v2_lint_is_arm_store(V2LintSlice *s, uint32_t store) {
  Checker *c = s->c;
  uint32_t p = node(c, store).parent, access = child(c, store, 0);
  while (p != V2_NONE && node(c, p).kind == KParenthesizedExpression)
    p = node(c, p).parent;
  if (s->no_arms || p == V2_NONE || node(c, p).kind != KVariableDeclaration || node(c, p).child_count != 2 ||
      !v2_lint_names_has(&s->armed, c->lint_names[child(c, p, 0)]) || v2_lint_names_has(&s->live, c->lint_names[child(c, p, 0)]) ||
      node(c, access).kind != KElementAccessExpression || node(c, child(c, access, 0)).kind != KIdentifier)
    return false;
  uint32_t table = c->lint_names[child(c, access, 0)], within = v2_lint_first_node(c, p);
  for (uint32_t u = v2_lint_first_node(c, s->root); u <= s->root; u++)
    if ((u < within || u > p) && node(c, u).kind == KElementAccessExpression &&
        c->lint_names[v2_lint_unwrap(c, child(c, u, 0))] == table)
      return false;
  return true;
}

/* targetが、本体の外で型を絞り込んだ変数か。代入はその絞り込みを変え、本体の後の文にも残るので、本体が名前を使わなくても省けない。 */
static bool v2_lint_is_narrowed_outside(V2LintSlice *s, uint32_t target) {
  Checker *c = s->c;
  const Binding *b = s->narrowed ? c->values : NULL;
  const char *name = b ? text(c, target) : NULL;
  while (b && !(b->assignment_type && eq(b->name, name)))
    b = b->next;
  return b != NULL;
}

/* 部分木のどこかで、生きている名前を根とする場所か、外で絞り込んだ変数に書き込むか。 */
static bool v2_lint_writes_live(V2LintSlice *s, uint32_t i) {
  Checker *c = s->c;
  for (uint32_t u = v2_lint_first_node(c, i); u <= i; u++) {
    V2AstNode n = node(c, u);
    uint32_t target = V2_NONE;
    if (n.kind == KBinaryExpression && n.child_count == 3 && v2_lint_is_assignment_op(node(c, child(c, u, 1)).kind))
      target = v2_lint_is_arm_store(s, u) ? V2_NONE : child(c, u, 0);
    else if (n.kind == KPostfixUnaryExpression || n.kind == KDeleteExpression)
      target = child(c, u, 0);
    else if (v2_lint_is_prefix_step(c, u))
      target = child(c, u, 0);
    else if (n.kind == KForInStatement || n.kind == KForOfStatement)
      target = child(c, u, node(c, child(c, u, 0)).kind == KAwaitKeyword);
    if (target == V2_NONE)
      continue;
    /* `a.b = v`が変えるのは、a.bから始まる参照の型だけ。生きている式にプロパティ名bが出てこなければ関係しない。 */
    target = v2_lint_unwrap(c, target);
    if (v2_lint_is_narrowed_outside(s, target))
      return true;
    if (node(c, target).kind == KPropertyAccessExpression && node(c, target).child_count == 2 && !v2_lint_mentions(s, &s->armed, target) &&
        !v2_lint_names_has(&s->live, c->lint_names[child(c, target, 1)]))
      continue;
    if (v2_lint_mentions(s, &s->live, target) || v2_lint_mentions(s, &s->armed, target))
      return true;
  }
  return false;
}

static bool v2_lint_contains(Checker *c, uint32_t i, uint16_t kind) {
  for (uint32_t u = v2_lint_first_node(c, i); u <= i; u++)
    if (node(c, u).kind == kind)
      return true;
  return false;
}

static bool v2_lint_contains_jump(Checker *c, uint32_t i) {
  for (uint32_t u = v2_lint_first_node(c, i); u <= i; u++)
    if (v2_lint_is_jump(node(c, u).kind))
      return true;
  return false;
}

/* `(() => {...})()`の本体は、TypeScriptが外側の制御の流れの続きとして扱う。 */
static bool v2_lint_is_called_in_place(Checker *c, uint32_t fn) {
  uint32_t p = node(c, fn).parent;
  while (p != V2_NONE && node(c, p).kind == KParenthesizedExpression) {
    fn = p;
    p = node(c, p).parent;
  }
  return p != V2_NONE && node(c, p).kind == KCallExpression && child(c, p, 0) == fn;
}

static void v2_lint_clear_plan(Checker *c, uint32_t i) {
  for (uint32_t u = v2_lint_first_node(c, i); u <= i; u++)
    c->lint_plan[u] &= LINT_PLAN_KEPT;
}

/* 文をそのまま検査する。検査中に引く名前をすべて生かす。 */
static void v2_lint_plan_whole(V2LintSlice *s, uint32_t i) {
  v2_lint_clear_plan(s->c, i);
  v2_lint_names_add_all(s, &s->live, i);
}

static uint32_t v2_lint_node_count(Checker *c, uint32_t i) { return i - v2_lint_first_node(c, i) + 1; }

static void v2_lint_plan(V2LintSlice *s, uint32_t i, uint16_t plan) {
  s->c->lint_plan[i] |= plan;
  if ((plan & LINT_PLAN_SKIP) && !(plan & LINT_PLAN_CLOSURES))
    s->skipped += v2_lint_node_count(s->c, i);
}

static void v2_lint_plan_statement(V2LintSlice *, uint32_t);
static bool v2_lint_callee_is_safe(Checker *, TypeId, uint16_t, unsigned);

/* 宣言の文iが、囲むスコープに作る名前を並びに足す。varは関数の本体全体で見える。 */
static uint32_t v2_lint_declared_names(V2LintSlice *s, uint32_t i, uint32_t at) {
  Checker *c = s->c;
  V2AstNode n = node(c, i);
  uint32_t scope = n.parent, list = child(c, i, n.child_count - 1);
  bool variables = n.kind == KVariableStatement;
  if (variables && !(node(c, list).flags & 7))
    while (scope != s->root && !v2_lint_is_scope_kind(node(c, scope).kind, false))
      scope = node(c, scope).parent;
  for (uint32_t k = 0; k < (variables ? node(c, list).child_count : n.child_count); k++) {
    uint32_t name = child(c, variables ? list : i, k);
    if (variables)
      name = child(c, name, 0);
    else if (node(c, name).kind != KIdentifier)
      continue;
    for (uint32_t u = v2_lint_first_node(c, name); u <= name; u++)
      if (c->lint_names[u] % 2u) {
        if (s->declared) {
          s->declared[at].name = c->lint_names[u];
          s->declared[at].statement = i;
          s->declared[at].scope = scope;
        }
        at++;
      }
    if (!variables)
      break;
  }
  return at;
}

/* 本体の中のブロックが宣言する名前を、文の順に集める。 */
static void v2_lint_collect_declared(V2LintSlice *s) {
  Checker *c = s->c;
  s->collected = true;
  for (unsigned pass = 0; pass < 2; pass++) {
    uint32_t count = 0;
    for (uint32_t u = v2_lint_first_node(c, s->root); u < s->root; u++) {
      uint16_t kind = node(c, u).kind;
      if ((kind == KVariableStatement || kind == KFunctionDeclaration || kind == KClassDeclaration || kind == KEnumDeclaration) &&
          node(c, u).child_count)
        count = v2_lint_declared_names(s, u, count);
    }
    if (!pass)
      s->declared = count ? alloc_zero(c->graph.arena, count * sizeof *s->declared) : NULL;
    s->declared_count = count;
    if (!count)
      return;
  }
}

/* アロー関数iの中の名前が、iより後ろで（またはiを含む文で）宣言する変数を指すか。その束縛はまだないので、すぐに検査すると
   外側の同じ名前の変数を引いてしまう。 */
static bool v2_lint_reads_forward(V2LintSlice *s, uint32_t i) {
  Checker *c = s->c;
  if (!s->collected)
    v2_lint_collect_declared(s);
  uint32_t first = v2_lint_first_node(c, i), later = s->declared_count;
  while (later && s->declared[later - 1].statement > i)
    later--;
  for (uint32_t u = first; later < s->declared_count && u < i; u++)
    for (uint32_t k = later; c->lint_names[u] % 2u && k < s->declared_count; k++) {
      uint32_t scope = s->declared[k].scope;
      if (s->declared[k].name != c->lint_names[u] ||
          !v2_lint_is_forward_declaration(s->declared[k].statement, i, v2_lint_first_node(c, scope), scope))
        continue;
      /* クロージャの中の、この場所より前にある宣言を指すなら関係しない。ハッシュ値が同じだけの名前は、多めに検査する。 */
      uint32_t found = node(c, u).kind == KIdentifier ? v2_lint_find_declaration(c, u, text(c, u)) : V2_NONE;
      if (found == V2_NONE || found < first || found > u)
        return true;
    }
  return false;
}

static bool v2_lint_plan_closure_parts(V2LintSlice *, uint32_t);
/* 型を使う場所がすべて、引数の型に頼らないアロー関数の本体にあるなら、その本体だけを計画して真を返す。
   プロパティ参照の連鎖は構文解析の深さの制限を受けないので、ここで深さを制限する。 */
static bool v2_lint_plan_closures(V2LintSlice *s, uint32_t i) {
  if (!v2_lint_needs_types(s->c, i))
    return true;
  if (!v2_lint_walk_depth_ok(++s->depth)) {
    s->depth--;
    return false;
  }
  bool planned = v2_lint_plan_closure_parts(s, i);
  s->depth--;
  return planned;
}
static bool v2_lint_plan_closure_parts(V2LintSlice *s, uint32_t i) {
  Checker *c = s->c;
  V2AstNode n = node(c, i);
  if (v2_lint_is_opaque_closure(n.kind) || (n.kind == KAwaitExpression && c->project->await_thenable))
    return false;
  if (n.kind != KArrowFunction) {
    for (uint32_t k = 0; k < n.child_count; k++)
      if (!v2_lint_plan_closures(s, child(c, i, k)))
        return false;
    return true;
  }
  if (v2_lint_is_called_in_place(c, i) || v2_lint_reads_forward(s, i))
    return false;
  for (uint32_t k = 0; k + 1 < n.child_count; k++) {
    uint32_t part = child(c, i, k);
    if (node(c, part).kind == KTypeParameter || v2_lint_needs_types(c, part) || v2_lint_writes_live(s, part) ||
        (node(c, part).kind == KParameter && v2_lint_mentions(s, &s->live, part)))
      return false;
  }
  uint32_t body = child(c, i, n.child_count - 1);
  if (node(c, body).kind != KBlock)
    return v2_lint_plan_closures(s, body);
  v2_lint_plan_statement(s, body);
  return true;
}

/* 初期化子の分岐（代入の右辺、`||`と`??`の両辺）のそれぞれで、path[0..count)をたどった先がどれも安全な呼び出しになるか。
   sがあれば計画中で、型を引かずに形だけを確かめ、判定に要る名前をliveとarmedに足す。
   どの分岐も絞り込み前の型で調べる。絞り込みは和集合型の要素を減らすだけなので、すべての要素で安全なら結果は変わらない。 */
static bool v2_lint_path_is_safe(Checker *, TypeId, const uint32_t *, uint32_t, unsigned);
static bool v2_lint_arm_is_safe(Checker *c, V2LintSlice *s, uint32_t expr, const uint32_t *path, uint32_t count, unsigned depth) {
  expr = v2_lint_unwrap(c, expr);
  V2AstNode n = node(c, expr);
  if (depth > 8 || !count)
    return false;
  if (n.kind == KBinaryExpression && n.child_count == 3) {
    uint16_t op = node(c, child(c, expr, 1)).kind;
    if (op == KEqualsToken)
      return v2_lint_arm_is_safe(c, s, child(c, expr, 2), path, count, depth + 1);
    return (op == KBarBarToken || op == KQuestionQuestionToken) &&
        v2_lint_arm_is_safe(c, s, child(c, expr, 0), path, count, depth + 1) &&
        v2_lint_arm_is_safe(c, s, child(c, expr, 2), path, count, depth + 1);
  }
  /* 添字のシグネチャだけを持つ型なら、キーの型によらず同じ型の値になる。 */
  if (n.kind == KElementAccessExpression && n.child_count == 2 && node(c, child(c, expr, 0)).kind == KIdentifier) {
    uint32_t owner = child(c, expr, 0);
    if (s) {
      v2_lint_names_add(s, &s->live, c->lint_names[owner]);
      v2_lint_names_add(s, &s->armed, c->lint_names[owner]);
      return true;
    }
    V2Type map = c->graph.types[v2_lint_resolve_alias(c, synth_expr(c, owner))];
    return map.kind == TYPE_RECORD && !map.incomplete && !map.properties && !map.signature && !map.heritage &&
        !map.other_bases && !map.number_index && map.base > TYPE_POISON &&
        v2_lint_path_is_safe(c, map.base, path, count, 0);
  }
  /* `<T>(x: T) => T`か`Readonly<T>`の関数にオブジェクトリテラルを渡す形。プロパティの値の型は変わらない。 */
  if (n.kind == KCallExpression && n.child_count == 2 && node(c, child(c, expr, 0)).kind == KIdentifier &&
      node(c, child(c, expr, 1)).kind == KObjectLiteralExpression && count == 2) {
    uint32_t callee = child(c, expr, 0), object = child(c, expr, 1), value = V2_NONE;
    for (uint32_t k = 0; k < node(c, object).child_count; k++) {
      uint32_t field = child(c, object, k);
      if (node(c, field).kind != KPropertyAssignment || node(c, child(c, field, 0)).kind != KIdentifier)
        return false;
      if (eq(text(c, child(c, field, 0)), text(c, path[0]))) {
        if (value != V2_NONE)
          return false;
        value = child(c, field, 1);
      }
    }
    if (value == V2_NONE || node(c, value).kind != KArrayLiteralExpression)
      return false;
    if (s) {
      v2_lint_names_add(s, &s->live, c->lint_names[callee]);
      return true;
    }
    Signature *sig = c->graph.types[v2_lint_resolve_alias(c, synth_expr(c, callee))].signature;
    if (!sig || sig->overload || sig->type_count != 1 || !sig->type_params || sig->count != 1 || sig->rest ||
        sig->this_type || sig->parameters[0] != sig->type_params[0] || sig->async || sig->generator || sig->speculative_result)
      return false;
    V2Type result = c->graph.types[sig->result];
    if (sig->result != sig->type_params[0] &&
        !(result.kind == TYPE_DEFERRED && !result.parameter && result.literal && eq(result.literal, "Readonly") &&
          result.aliasCount == 1 && result.aliasTypeArguments[0] == sig->type_params[0]))
      return false;
    return v2_lint_path_is_safe(c, array_of(c, TYPE_ANY), path + 1, count - 1, 0);
  }
  return false;
}

/* 呼び出し先`root.a.b.m`のプロパティ名を順に集める。?.や添字を含む形は扱わない。 */
enum { LINT_PATH_MAX = 6 };
static uint32_t v2_lint_callee_path(Checker *c, uint32_t callee, uint32_t path[LINT_PATH_MAX], uint32_t *root) {
  uint32_t count = 0;
  while (node(c, callee).kind == KPropertyAccessExpression && node(c, callee).child_count == 2 && count < LINT_PATH_MAX) {
    path[count++] = child(c, callee, 1);
    callee = child(c, callee, 0);
  }
  for (uint32_t k = 0; k < count / 2; k++) {
    uint32_t swap = path[k];
    path[k] = path[count - 1 - k];
    path[count - 1 - k] = swap;
  }
  *root = callee;
  return node(c, callee).kind == KIdentifier ? count : 0;
}

/* 宣言の初期化子で型を引く名前が、場所siteでも同じ変数を指し、本体の中で代入されないか。 */
static bool v2_lint_arm_names_hold(V2LintSlice *s, uint32_t init, uint32_t site) {
  Checker *c = s->c;
  for (uint32_t u = v2_lint_first_node(c, init); u <= init; u++) {
    uint16_t use = u == init ? KUnknown : node(c, node(c, u).parent).kind;
    /* 型を引くのは、添字で参照する表と、呼び出す関数だけ。キーやプロパティの名前は結果に効かない。 */
    if (node(c, u).kind != KIdentifier || (use != KElementAccessExpression && use != KCallExpression) || child(c, node(c, u).parent, 0) != u)
      continue;
    uint32_t own = v2_lint_find_declaration(c, u, text(c, u));
    if (own == c->ast->root || v2_lint_find_declaration(c, site, text(c, u)) != own)
      return false;
    for (uint32_t w = v2_lint_first_node(c, s->root); w <= s->root; w++) {
      if (c->lint_names[w] != c->lint_names[u])
        continue;
      uint32_t up = node(c, w).parent;
      while (up != V2_NONE && node(c, up).kind == KParenthesizedExpression)
        up = node(c, up).parent;
      uint16_t kind = up == V2_NONE ? KUnknown : node(c, up).kind;
      if (kind == KPostfixUnaryExpression || kind == KArrayLiteralExpression || kind == KShorthandPropertyAssignment ||
          v2_lint_is_prefix_step(c, up) ||
          ((kind == KForInStatement || kind == KForOfStatement) && v2_lint_unwrap(c, child(c, up, 0)) == w) ||
          (kind == KBinaryExpression && v2_lint_unwrap(c, child(c, up, 0)) == w && v2_lint_is_assignment_op(node(c, child(c, up, 1)).kind)))
        return false;
    }
  }
  return true;
}

/* レシーバの変数の初期化子を省いたまま、分岐ごとに判定できる形か。 */
static bool v2_lint_plan_arm(V2LintSlice *s, uint32_t site, uint32_t callee) {
  Checker *c = s->c;
  uint32_t path[LINT_PATH_MAX], root, count = v2_lint_callee_path(c, callee, path, &root);
  if (count < 2 || s->no_arms || v2_lint_names_has(&s->live, c->lint_names[root]))
    return false;
  uint32_t declaration = V2_NONE;
  for (uint32_t k = 0; k < s->candidates; k++)
    if (s->candidate[k].name == c->lint_names[root])
      declaration = s->candidate[k].declaration;
  /* ハッシュ値は別の名前とも一致する。レシーバが本当にこの宣言を指すことを、字句のスコープで確かめる。 */
  if (declaration == V2_NONE || v2_lint_find_declaration(c, root, text(c, root)) != declaration)
    return false;
  /* 同じ名前の宣言がほかにもあれば、どちらを指すかを調べずにあきらめる。 */
  for (uint32_t u = v2_lint_first_node(c, s->root); u <= s->root; u++)
    if (c->lint_names[u] == c->lint_names[root] && u != child(c, declaration, 0)) {
      uint16_t up = node(c, node(c, u).parent).kind;
      if (up == KVariableDeclaration || up == KParameter || up == KBindingElement || v2_lint_is_opaque_closure(up))
        return false;
    }
  uint32_t init = child(c, declaration, 1);
  if (!v2_lint_arm_names_hold(s, init, site) || !v2_lint_arm_is_safe(c, s, init, path, count, 0))
    return false;
  v2_lint_names_add(s, &s->armed, c->lint_names[root]);
  V2LintArm *arm = NEW(c->graph.arena, V2LintArm);
  *arm = (V2LintArm){site, init, c->lint_arms};
  c->lint_arms = arm;
  return true;
}

/* `Object.assign(...)`のように、標準の名前から呼び出すと分かっていて、呼び出し先だけでは決まらない場所か。
   計画の時点で分かれば、省いた検査を途中まで進めてからやり直さずに済む。結果は計画の良し悪しにだけ効く。 */
static bool v2_lint_is_unsettled_global(Checker *c, uint32_t callee, uint16_t plan) {
  uint32_t path[LINT_PATH_MAX], root, count = v2_lint_callee_path(c, callee, path, &root);
  if (!count || find(c->values, text(c, root)) || find(c->functions, text(c, root)) || !global(c, text(c, root), SYM_VALUE))
    return false;
  const char *declined = c->modules[c->index].decline;
  bool safe = v2_lint_callee_is_safe(c, synth_expr(c, callee), plan, 0);
  c->modules[c->index].decline = declined;
  return !safe;
}

/* 式文iの呼び出しが、後の文の型か到達可能性を変え得るか。TypeScriptは、式文の直下かカンマの両辺の呼び出しに限って、
   asserts述語とneverを後の文に効かせる。 */
static bool v2_lint_may_alter_flow(Checker *c, uint32_t i) {
  uint32_t e = v2_lint_unwrap(c, child(c, i, 0));
  V2AstNode n = node(c, e);
  if (n.kind == KCallExpression)
    return node(c, child(c, e, 0)).kind != KSuperKeyword;
  return n.kind == KBinaryExpression && n.child_count == 3 && node(c, child(c, e, 1)).kind == KCommaToken &&
      v2_lint_contains(c, e, KCallExpression);
}

static void v2_lint_plan_expression_statement(V2LintSlice *s, uint32_t i) {
  Checker *c = s->c;
  if (!v2_lint_needs_types(c, i) && !v2_lint_may_alter_flow(c, i)) {
    if (v2_lint_can_skip_stmt(false, false, v2_lint_writes_live(s, i)))
      v2_lint_plan(s, i, LINT_PLAN_SKIP);
    else
      v2_lint_plan_whole(s, i);
    return;
  }
  uint32_t call = v2_lint_unwrap(c, child(c, i, 0));
  V2AstNode n = node(c, call);
  uint16_t effect = c->project->floating ? 0 : LINT_PLAN_EFFECT;
  if (s->first && n.kind == KCallExpression && v2_lint_is_unsettled_global(c, child(c, call, 0), effect))
    c->lint_plan[i] |= LINT_PLAN_WHOLE;
  bool narrow = n.kind == KCallExpression && !(c->lint_plan[i] & LINT_PLAN_WHOLE) && !v2_lint_needs_types(c, child(c, call, 0)) &&
      !v2_lint_writes_live(s, i) && !v2_lint_contains(c, call, KYieldExpression);
  uint16_t plan = LINT_PLAN_SITE | effect;
  for (uint32_t k = 1; narrow && k < n.child_count; k++) {
    uint32_t arg = child(c, call, k);
    if (v2_lint_needs_types(c, arg)) {
      plan |= LINT_PLAN_CLOSURES;
      narrow = v2_lint_plan_closures(s, arg);
    }
    if (v2_lint_mentions(s, &s->live, arg) || v2_lint_mentions(s, &s->derived, arg) || v2_lint_mentions(s, &s->armed, arg))
      plan |= LINT_PLAN_LIVE_ARGS;
    s->skipped += v2_lint_node_count(c, arg);
  }
  if (!narrow) {
    v2_lint_plan_whole(s, i);
    return;
  }
  if (!effect && v2_lint_plan_arm(s, i, child(c, call, 0)))
    plan |= LINT_PLAN_ARM;
  else
    v2_lint_names_add_all(s, &s->live, child(c, call, 0));
  if (!(plan & LINT_PLAN_CLOSURES) && v2_lint_has_all_names(s, &s->live, i))
    plan |= LINT_PLAN_READY;
  v2_lint_plan(s, i, plan);
}

static void v2_lint_plan_variables(V2LintSlice *s, uint32_t i) {
  Checker *c = s->c;
  uint32_t list = child(c, i, node(c, i).child_count - 1);
  bool plain = node(c, i).child_count == 1 && node(c, list).kind == KVariableDeclarationList && !(node(c, list).flags & 4) &&
      (node(c, list).flags & 3);
  bool binds = false, closures = v2_lint_needs_types(c, i), writes = v2_lint_writes_live(s, i);
  uint32_t count = plain ? node(c, list).child_count : 0;
  for (uint32_t k = 0; k < count; k++)
    binds |= v2_lint_mentions(s, &s->live, child(c, child(c, list, k), 0));
  if (count == 1 && !binds && !closures && (node(c, list).flags & 2)) {
    uint32_t d = child(c, list, 0);
    uint16_t init = node(c, d).child_count == 2 ? node(c, v2_lint_unwrap(c, child(c, d, 1))).kind : KUnknown;
    uint32_t name = c->lint_names[child(c, d, 0)];
    if (node(c, child(c, d, 0)).kind == KIdentifier && init == KBinaryExpression && s->candidates < 16) {
      s->candidate[s->candidates].name = name;
      s->candidate[s->candidates++].declaration = d;
    }
  }
  bool direct = plain && !binds && !writes && closures && v2_lint_plan_closures(s, list);
  if (!plain || !v2_lint_can_skip_stmt(closures && !direct, binds, writes)) {
    v2_lint_plan_whole(s, i);
    return;
  }
  for (uint32_t k = 0; k < count; k++) {
    uint32_t d = child(c, list, k);
    if (v2_lint_mentions(s, &s->live, d) || v2_lint_mentions(s, &s->derived, d) || v2_lint_mentions(s, &s->armed, d) ||
        v2_lint_mentions(s, &s->aliases, d))
      v2_lint_names_add_all(s, &s->derived, child(c, d, 0));
  }
  v2_lint_plan(s, i, LINT_PLAN_SKIP | (direct ? LINT_PLAN_CLOSURES : 0));
}

/* 条件や反復の対象iが、生きている名前の型を絞り込み得るか。 */
static bool v2_lint_narrows_live(V2LintSlice *s, uint32_t i) {
  bool alias = v2_lint_mentions(s, &s->aliases, i);
  if (!s->no_arms && ((alias && s->armed.count) || v2_lint_mentions(s, &s->armed, i)))
    s->no_arms = s->changed = true;
  return alias || v2_lint_mentions(s, &s->live, i) || v2_lint_mentions(s, &s->derived, i);
}

static void v2_lint_plan_head(V2LintSlice *s, uint32_t i) {
  Checker *c = s->c;
  V2AstNode n = node(c, i);
  uint32_t body = child(c, i, n.kind == KDoStatement ? 0 : n.kind == KIfStatement ? 1 : n.child_count - 1);
  bool site = false, narrows = false, endless = false;
  bool uneven = n.kind == KIfStatement && n.child_count == 3 && v2_lint_contains_jump(c, i);
  bool each = n.kind == KForInStatement || n.kind == KForOfStatement;
  if (n.kind == KForStatement) {
    uint32_t cond = V2_NONE;
    endless = !v2_lint_for_cond_node(c, i, &cond) || cond == V2_NONE;
  } else if (!each)
    endless = node(c, v2_lint_unwrap(c, child(c, i, n.kind == KDoStatement))).kind == KTrueKeyword;
  for (uint32_t k = 0; k < n.child_count; k++) {
    uint32_t part = child(c, i, k);
    if (part == body || (n.kind == KIfStatement && k == 2))
      continue;
    site |= v2_lint_needs_types(c, part);
    /* 反復の対象は、名前に触れても型を絞り込まない。取り出した値の名前が生きているときだけ要る。 */
    narrows |= each && node(c, part).kind != KVariableDeclarationList ? false : v2_lint_narrows_live(s, part);
  }
  bool skip = v2_lint_can_skip_head(site, narrows, v2_lint_writes_live(s, i), endless, uneven);
  if (skip)
    v2_lint_plan(s, i, LINT_PLAN_HEAD);
  for (uint32_t k = 0; k < n.child_count; k++) {
    uint32_t part = child(c, i, k);
    if (part == body || (n.kind == KIfStatement && k == 2))
      v2_lint_plan_statement(s, part);
    else if (!skip)
      v2_lint_names_add_all(s, &s->live, part);
    else
      s->skipped += v2_lint_node_count(c, part);
  }
}

static void v2_lint_plan_statement(V2LintSlice *s, uint32_t i) {
  Checker *c = s->c;
  V2AstNode n = node(c, i);
  switch (n.kind) {
  case KBlock: {
    uint32_t visible = s->candidates;
    for (uint32_t k = 0; k < n.child_count; k++)
      v2_lint_plan_statement(s, child(c, i, k));
    s->candidates = visible;
    return;
  }
  case KEmptyStatement: case KDebuggerStatement: case KBreakStatement: case KContinueStatement: return;
  case KExpressionStatement: v2_lint_plan_expression_statement(s, i); return;
  case KVariableStatement: v2_lint_plan_variables(s, i); return;
  case KIfStatement: case KForStatement: case KForInStatement: case KForOfStatement: case KWhileStatement: case KDoStatement:
    v2_lint_plan_head(s, i);
    return;
  case KLabeledStatement: v2_lint_plan_statement(s, child(c, i, 1)); return;
  case KTryStatement:
    for (uint32_t k = 0; k < n.child_count; k++) {
      uint32_t part = child(c, i, k);
      v2_lint_plan_statement(s, node(c, part).kind == KCatchClause ? child(c, part, node(c, part).child_count - 1) : part);
    }
    return;
  case KReturnStatement: case KThrowStatement: {
    bool direct = v2_lint_needs_types(c, i) && v2_lint_plan_closures(s, child(c, i, 0));
    if (v2_lint_can_skip_stmt(v2_lint_needs_types(c, i) && !direct, false, v2_lint_writes_live(s, i)))
      v2_lint_plan(s, i, LINT_PLAN_SKIP | (direct ? LINT_PLAN_CLOSURES : 0));
    else
      v2_lint_plan_whole(s, i);
    return;
  }
  case KFunctionDeclaration: {
    bool binds = false;
    for (uint32_t k = 0; k < n.child_count; k++)
      binds |= node(c, child(c, i, k)).kind == KIdentifier && v2_lint_names_has(&s->live, c->lint_names[child(c, i, k)]);
    if (v2_lint_can_skip_stmt(v2_lint_needs_types(c, i), binds, v2_lint_writes_live(s, i)))
      v2_lint_plan(s, i, LINT_PLAN_SKIP);
    else
      v2_lint_plan_whole(s, i);
    return;
  }
  default: v2_lint_plan_whole(s, i); return;
  }
}

/* ----- 計画どおりの検査 ----- */

/* planのうち、LIVE_ARGSがなければ引数の名前を残りの検査で引かない。EFFECTなら、Promiseを返しても報告しない。 */
static bool v2_lint_sig_is_safe(Checker *c, const Signature *sig, uint16_t plan) {
  for (; sig; sig = sig->overload) {
    TypeId result = v2_lint_resolve_alias(c, sig->result);
    V2Type type = c->graph.types[result];
    bool plain = type.kind == TYPE_LITERAL ? v2_lint_is_plain_result(type.base) : v2_lint_is_plain_result(result);
    for (uint32_t k = 0; type.kind == TYPE_UNION && !type.intersection && k < type.count; k++) {
      V2Type arm = c->graph.types[v2_lint_resolve_alias(c, type.members[k])];
      plain = (k == 0 || plain) &&
          v2_lint_is_plain_result(arm.kind == TYPE_LITERAL ? arm.base : v2_lint_resolve_alias(c, type.members[k]));
    }
    plain |= (plan & LINT_PLAN_EFFECT) && !type.intersection && v2_lint_is_returning_kind(type.kind);
    bool provisional = sig->speculative_result || sig->recursive_boolean || sig->async || sig->generator || type.incomplete;
    bool asserts = sig->asserts && !v2_lint_can_ignore_assertion(sig->asserts_argument, (plan & LINT_PLAN_LIVE_ARGS) != 0);
    if (!v2_lint_call_sig_is_safe_skip(plain, provisional, asserts))
      return false;
  }
  return true;
}

/* 呼び出し先の型のどの部分も、安全な呼び出しになるか。?.が足すundefinedは呼び出されない。 */
static bool v2_lint_callee_is_safe(Checker *c, TypeId id, uint16_t plan, unsigned depth) {
  id = v2_lint_resolve_alias(c, id);
  V2Type type = c->graph.types[id];
  if (type.kind == TYPE_UNION && !type.intersection && type.count && depth < 8) {
    bool callable = false;
    for (uint32_t k = 0; k < type.count; k++) {
      TypeId arm = v2_lint_resolve_alias(c, type.members[k]);
      if (arm == TYPE_UNDEFINED || arm == TYPE_NULL)
        continue;
      if (!v2_lint_callee_is_safe(c, arm, plan, depth + 1))
        return false;
      callable = true;
    }
    return callable;
  }
  return (type.kind == TYPE_FUNCTION || type.kind == TYPE_RECORD) && !type.incomplete && !type.intersection && type.signature &&
      v2_lint_sig_is_safe(c, type.signature, plan);
}

/* 標準ライブラリのインターフェースownerのメソッドnameが、どの宣言でもプリミティブかvoidを返すか。 */
static bool v2_lint_lib_method_is_safe(Checker *c, const char *owner, const char *name) {
  const V2Snapshot *s = c->lib;
  const V2Symbol *sym = v2_lookup(s, owner);
  bool found = false;
  for (uint32_t k = sym ? sym->first_decl : V2_NONE; k != V2_NONE; k = s->decls[k].next) {
    V2Declaration d = s->decls[k];
    V2AstNode n = s->nodes[d.node];
    if (!(c->project->active_libs[d.file / 64] & (UINT64_C(1) << (d.file % 64))) || n.kind != KInterfaceDeclaration)
      continue;
    const char *src = s->strings + s->files[d.file].source;
    for (uint32_t j = 0; j < n.child_count; j++) {
      V2AstNode m = s->nodes[s->children[n.first_child + j]];
      uint32_t first = m.child_count ? s->children[m.first_child] : V2_NONE;
      if (first == V2_NONE || s->nodes[first].kind != KIdentifier || s->atoms[first].length != strlen(name) ||
          memcmp(name, src + s->atoms[first].start, s->atoms[first].length))
        continue;
      uint16_t result = s->nodes[s->children[m.first_child + m.child_count - 1]].kind;
      if (m.kind != KMethodSignature || !(result == KVoidKeyword || result == KNumberKeyword || result == KStringKeyword || result == KBooleanKeyword))
        return false;
      found = true;
    }
  }
  return found;
}

/* プロジェクトのいずれかのファイルが、標準ライブラリのインターフェースnameに宣言を足しているか。オーバーロードが増えていることがある。 */
static bool v2_lint_is_extended_lib(Checker *c, const char *name) {
  const V2ExtendedLib *e = c->modules[c->index].extended_lib;
  while (e && !eq(e->name, name))
    e = e->next;
  return e != NULL;
}

/* 標準ライブラリの配列・コレクション・クラスのメソッドnameが、安全な呼び出しになるか。宣言を足したインターフェースは調べない。 */
static bool v2_lint_builtin_method_is_safe(Checker *c, TypeId owner, const char *name, unsigned depth) {
  owner = v2_lint_resolve_alias(c, owner);
  V2Type type = c->graph.types[owner];
  if (type.kind == TYPE_UNION && !type.intersection && type.count && depth < 4) {
    bool found = false;
    for (uint32_t k = 0; k < type.count; k++) {
      TypeId arm = v2_lint_resolve_alias(c, type.members[k]);
      if (arm == TYPE_UNDEFINED || arm == TYPE_NULL)
        continue;
      if (!v2_lint_builtin_method_is_safe(c, arm, name, depth + 1))
        return false;
      found = true;
    }
    return found;
  }
  const char *interface = type.kind == TYPE_ARRAY ? (type.readonly ? "ReadonlyArray" : "Array") :
      type.kind == TYPE_COLLECTION || type.kind == TYPE_LIB ? type.literal : NULL;
  return interface && !type.incomplete && !v2_lint_is_extended_lib(c, interface) && v2_lint_lib_method_is_safe(c, interface, name);
}

/* 型idから、プロパティ名path[0..count)をたどった先が安全な呼び出しになるか。 */
static bool v2_lint_path_is_safe(Checker *c, TypeId id, const uint32_t *path, uint32_t count, unsigned depth) {
  id = v2_lint_resolve_alias(c, id);
  V2Type type = c->graph.types[id];
  if (depth > 8)
    return false;
  if (type.kind == TYPE_UNION && !type.intersection && type.count) {
    for (uint32_t k = 0; k < type.count; k++)
      if (!v2_lint_path_is_safe(c, type.members[k], path, count, depth + 1))
        return false;
    return true;
  }
  if (type.kind == TYPE_ARRAY && count == 1)
    return v2_lint_builtin_method_is_safe(c, id, text(c, path[0]), 0);
  if (type.kind != TYPE_RECORD || type.incomplete || type.intersection)
    return false;
  Property *p = member(type, text(c, path[0]));
  if (!p || p->owner || p->type <= TYPE_POISON)
    return false;
  return count == 1 ? v2_lint_callee_is_safe(c, p->type, LINT_PLAN_LIVE_ARGS, 0) : v2_lint_path_is_safe(c, p->type, path + 1, count - 1, depth + 1);
}

/* 引数を検査せずに、式文の呼び出しが放置されたPromiseではないと決める。決まれば、呼び出しの型をvoidとして記録する。 */
static bool v2_lint_settle_call(Checker *c, uint32_t i, uint32_t call, uint16_t plan) {
  uint32_t callee = child(c, call, 0);
  bool safe = false;
  /* 決まらなければ、呼び出し先について記録した型も取り消す。後で文を検査するときの記録と食い違うことがある。
     試しに引いただけなので、辞退の理由は残さない。 */
  V2LintUndo *mark = *c->lint_undo_head;
  const char *declined = c->modules[c->index].decline;
  c->lint_undo_depth++;
  if (plan & LINT_PLAN_ARM) {
    uint32_t path[LINT_PATH_MAX], root, count = v2_lint_callee_path(c, callee, path, &root);
    V2LintArm *arm = c->lint_arms;
    while (arm && arm->site != i)
      arm = arm->next;
    safe = arm && v2_lint_arm_is_safe(c, NULL, arm->init, path, count, 0);
  } else {
    /* 標準ライブラリのメソッドは、値としては型を付けられない。レシーバの型から宣言を探す。 */
    V2AstNode access = node(c, callee);
    safe = access.kind == KPropertyAccessExpression && node(c, child(c, callee, access.child_count - 1)).kind == KIdentifier &&
        v2_lint_builtin_method_is_safe(c, synth_expr(c, child(c, callee, 0)), text(c, child(c, callee, access.child_count - 1)), 0);
    safe = safe || v2_lint_callee_is_safe(c, synth_expr(c, callee), plan, 0);
  }
  c->modules[c->index].decline = declined;
  if (!safe)
    v2_lint_rollback(c, mark);
  if (!--c->lint_undo_depth)
    *c->lint_undo_head = NULL;
  if (!safe)
    return false;
  for (uint32_t u = child(c, i, 0);; u = child(c, u, 0)) {
    v2_lint_save_slot(c, u);
    c->lint_types[u] = TYPE_VOID;
    if (u == call)
      return true;
  }
}

/* 式を評価すると、変数の型や関数の結果の型が変わり得るか。 */
static bool v2_lint_has_effect(Checker *c, uint32_t first, uint32_t last) {
  for (uint32_t u = first; u <= last; u++) {
    V2AstNode n = node(c, u);
    if (n.kind == KYieldExpression || n.kind == KPostfixUnaryExpression || n.kind == KDeleteExpression || v2_lint_is_prefix_step(c, u) ||
        (n.kind == KBinaryExpression && n.child_count == 3 && v2_lint_is_assignment_op(node(c, child(c, u, 1)).kind)))
      return true;
  }
  return false;
}

/* 式の値の型が注釈だけで決まるときに、式そのものの検査を省けるか。 */
static bool v2_lint_trusts_annotation(Checker *c, uint32_t value) {
  return c->lint_site_mask && !v2_lint_needs_types(c, value) && !v2_lint_has_effect(c, v2_lint_first_node(c, value), value);
}

/* 本体を省けないときに、式文1つだけで判定する。後の文が何を引くか分からないので、引数はすべて引かれるとみなす。 */
static bool v2_lint_settle_statement(Checker *c, uint32_t i) {
  if (!c->lint_plan || c->never_calls || (c->lint_plan[i] & LINT_PLAN_WHOLE) || node(c, i).child_count != 1)
    return false;
  uint32_t call = v2_lint_unwrap(c, child(c, i, 0));
  V2AstNode n = node(c, call);
  if (n.kind != KCallExpression || n.child_count < 2 || !v2_lint_needs_types(c, i) || v2_lint_needs_types(c, child(c, call, 0)))
    return false;
  for (uint32_t k = 1; k < n.child_count; k++)
    if (v2_lint_needs_types(c, child(c, call, k)))
      return false;
  if (v2_lint_has_effect(c, v2_lint_first_node(c, child(c, call, 1)), call - 1))
    return false;
  if (v2_lint_settle_call(c, i, call, LINT_PLAN_LIVE_ARGS))
    return true;
  c->lint_plan[i] |= LINT_PLAN_WHOLE;
  return false;
}

static void v2_lint_set_trap(Checker *c, Binding **list, const char *name) {
  push(c, list, name, TYPE_POISON, true);
  (*list)->lint_trap = c->lint_trap;
}

/* 宣言した名前に罠を置く。分割代入では、プロパティ名にも置くので多めになる。 */
static void v2_lint_trap_names(Checker *c, uint32_t i) {
  for (uint32_t u = v2_lint_first_node(c, i); u <= i; u++)
    if (node(c, u).kind == KIdentifier)
      v2_lint_set_trap(c, &c->values, text(c, u));
}

/* v2_lint_plan_closuresが計画したアロー関数の本体を、引数に型を付けずに検査する。 */
static bool v2_lint_run_closures(Checker *c, uint32_t i, unsigned depth) {
  V2AstNode n = node(c, i);
  if (!v2_lint_needs_types(c, i))
    return true;
  if (!v2_lint_walk_depth_ok(depth))
    return false;
  if (n.kind != KArrowFunction) {
    for (uint32_t k = 0; k < n.child_count; k++)
      if (!v2_lint_run_closures(c, child(c, i, k), depth + 1))
        return false;
    return true;
  }
  Checker local = *c;
  local.in_function = true;
  local.async = node(c, child(c, i, 0)).kind == KAsyncKeyword;
  local.terminated = local.switch_break = local.break_targets_switch = false;
  local.loops = local.switches = local.yielded = local.infer_yields = 0;
  local.break_saved = NULL;
  local.break_types = NULL;
  local.expected = TYPE_ANY;
  local.inferred = TYPE_NEVER;
  local.inferring_signature = NULL;
  for (uint32_t k = 0; k + 1 < n.child_count; k++)
    if (node(c, child(c, i, k)).kind == KParameter)
      v2_lint_trap_names(&local, child(c, i, k));
  uint32_t body = child(c, i, n.child_count - 1);
  bool ok = node(c, body).kind == KBlock ? statement(&local, body) : v2_lint_run_closures(&local, body, depth + 1);
  c->graph = local.graph;
  c->tail = local.tail;
  return ok;
}

static bool v2_lint_run_head(Checker *c, uint32_t i) {
  V2AstNode n = node(c, i);
  Binding *values = c->values, *scope = c->scope;
  FlowNode *start = c->flow;
  bool ok = true;
  if (n.kind == KIfStatement) {
    bool exits[2] = {false, false};
    for (uint32_t k = 1; ok && k < n.child_count; k++) {
      ok = statement(c, child(c, i, k));
      exits[k - 1] = c->terminated;
      c->terminated = false;
      c->values = values;
      c->flow = start;
    }
    c->terminated = v2_lint_branch_exits(n.child_count == 3, exits[0], exits[1]);
    return ok;
  }
  uint32_t body = child(c, i, n.kind == KDoStatement ? 0 : n.child_count - 1);
  for (uint32_t k = 0; k < n.child_count; k++)
    if (node(c, child(c, i, k)).kind == KVariableDeclarationList)
      for (uint32_t d = 0; d < node(c, child(c, i, k)).child_count; d++)
        v2_lint_trap_names(c, child(c, child(c, child(c, i, k), d), 0));
  bool outer_target = c->break_targets_switch;
  Binding *outer_saved = c->break_saved;
  c->break_saved = NULL;
  c->break_targets_switch = false;
  c->loops++;
  ok = statement(c, body);
  c->loops--;
  c->break_targets_switch = outer_target;
  c->break_saved = outer_saved;
  c->values = values;
  c->scope = scope;
  c->flow = start;
  c->terminated = false;
  return ok;
}

/* 計画に従って文を検査したら真を返し、成否をokに置く。計画のない文なら偽を返し、いつもの検査に任せる。 */
static bool v2_lint_sliced_statement(Checker *c, uint32_t i, bool *ok) {
  uint16_t plan = c->lint_plan ? c->lint_plan[i] & (uint16_t)~LINT_PLAN_KEPT : 0;
  V2AstNode n = node(c, i);
  if (!plan)
    return false;
  if (plan & LINT_PLAN_HEAD) {
    *ok = v2_lint_run_head(c, i);
    return true;
  }
  if ((plan & LINT_PLAN_CLOSURES) && !v2_lint_run_closures(c, i, 0)) {
    *ok = false;
    return true;
  }
  if (plan & LINT_PLAN_SITE) {
    *ok = v2_lint_settle_call(c, i, v2_lint_unwrap(c, child(c, i, 0)), plan);
    if (*ok)
      return true;
    /* 引数の型が要る。引数の名前を絞り込む文を省いたかもしれなければ、ここでは検査せず、
       引数の名前も生かす計画に立て直す。残りの文は、同じように決まらない場所を集めるためだけに進める。 */
    c->lint_plan[i] |= LINT_PLAN_WHOLE;
    if (plan & LINT_PLAN_READY)
      return false;
    *ok = *c->lint_trap = true;
    return true;
  }
  if (n.kind == KVariableStatement) {
    uint32_t list = child(c, i, 0);
    for (uint32_t k = 0; k < node(c, list).child_count; k++)
      v2_lint_trap_names(c, child(c, child(c, list, k), 0));
  } else if (n.kind == KFunctionDeclaration) {
    for (uint32_t k = 0; k < n.child_count; k++)
      if (node(c, child(c, i, k)).kind == KIdentifier)
        v2_lint_set_trap(c, &c->functions, text(c, child(c, i, k)));
  } else if (n.kind != KExpressionStatement)
    c->terminated = true;
  *ok = true;
  return true;
}

/* 識別子の名前のハッシュ値を、モジュールにつき1回だけ作る。Checkerは複製して使うので、作った印は表の中（根の位置）に残す。 */
static void v2_lint_prepare_names(Checker *c) {
  uint32_t *names = c->lint_names;
  if (names[c->ast->root])
    return;
  names[c->ast->root] = 1;
  for (uint32_t i = 0; i < c->ast->nodes_len; i++) {
    V2AstNode n = node(c, i);
    if ((n.kind != KIdentifier && n.kind != KPrivateIdentifier && n.kind != KThisKeyword) || n.parent == V2_NONE)
      continue;
    V2Atom a = c->ast->atoms[i];
    uint32_t hash = 0;
    for (uint32_t k = 0; k < a.length; k++)
      hash = v2_check_name_hash_step(hash, (uint8_t)c->source[a.start + k]);
    names[i] = v2_lint_name_key(hash, !v2_lint_is_value_name(n.kind, node(c, n.parent).kind, child(c, n.parent, 0) == i));
  }
}

/* 省く文を決める。名前の集合は増えるだけなので、必ず止まる。省ける節が少なければ偽を返す。 */
static bool v2_lint_plan_body(V2LintSlice *s) {
  bool planned = true;
  s->first = true;
  do {
    s->changed = false;
    s->skipped = s->candidates = 0;
    s->c->lint_arms = s->outer_arms;
    v2_lint_clear_plan(s->c, s->root);
    if (node(s->c, s->root).kind == KBlock)
      v2_lint_plan_statement(s, s->root);
    else
      planned = v2_lint_plan_closures(s, s->root);
    s->first = false;
  } while (s->changed && planned);
  return planned && (s->skipped >= 2 || node(s->c, s->root).kind != KBlock);
}

/* 本体の外で宣言した名前のうち、条件の別名になり得るものを集め、見えている束縛の数を返す。
   外側で初期化子を省いた変数は、別名かどうか分からないので含める。罠にかからないよう、findは使わない。 */
static uint32_t v2_lint_collect_aliases(V2LintSlice *s) {
  uint32_t count = 0;
  for (const Binding *b = s->c->values; b; b = b->next, count++) {
    s->narrowed |= b->assignment_type != 0;
    if (b->name && (b->condition || b->discriminated || b->pending_value || b->lint_trap))
      v2_lint_names_add(s, &s->aliases, v2_lint_name_key(b->name_hash ? b->name_hash : full_name_hash(b->name), false));
  }
  return count;
}

/* rootは、公開する型に影響しない関数の本体か、注釈のあるconstの初期化子。報告し得る場所の判定に要る文だけを検査し、
   すべて決まれば真を返す。決まらなければ、検査前の状態に戻して偽を返す。 */
static bool v2_lint_slice(Checker *c, uint32_t root) {
  if (!c->lint_plan || c->never_calls || !v2_lint_needs_types(c, root) || v2_lint_is_called_in_place(c, node(c, root).parent))
    return false;
  v2_lint_prepare_names(c);
  bool *diagnosed = &c->modules[c->index].diagnosed, before = *diagnosed;
  const char *declined = c->modules[c->index].decline;
  uint32_t first = v2_lint_first_node(c, root), len = root - first + 1;
  V2LintArm *outer_arms = c->lint_arms;
  for (unsigned attempt = 0; attempt < 3 && !(c->lint_plan[root] & LINT_PLAN_GIVE_UP); attempt++) {
    V2LintSlice s = {.c = c, .root = root, .outer_arms = outer_arms};
    uint32_t bindings = v2_lint_collect_aliases(&s);
    if (!v2_lint_plan_body(&s))
      break;
    Checker saved = *c;
    Arena *arena = c->graph.arena;
    /* 本体の記録は、たいてい検査前には空なので、空でないときだけ控える。 */
    bool recorded = false;
    for (uint32_t k = first; k <= root && !recorded; k++)
      recorded = c->checked[k] || c->signatures[k] || c->lint_types[k] || c->lint_flags[k];
    bool *checked = recorded ? alloc_zero(arena, len * sizeof *checked) : NULL;
    Signature **signatures = recorded ? alloc_zero(arena, len * sizeof *signatures) : NULL;
    TypeId *types = recorded ? alloc_zero(arena, len * sizeof *types) : NULL;
    uint8_t *flags = recorded ? alloc_zero(arena, len * sizeof *flags) : NULL;
    if (recorded) {
      memcpy(types, c->lint_types + first, len * sizeof *types);
      memcpy(flags, c->lint_flags + first, len * sizeof *flags);
      memcpy(checked, c->checked + first, len * sizeof *checked);
      memcpy(signatures, c->signatures + first, len * sizeof *signatures);
    }
    /* 代入、分岐、反復、分割代入、usingは、外側の束縛をその場で書き換える。リストの先頭を戻すだけでは戻らない。 */
    Binding *copies = bindings ? alloc_zero(arena, bindings * sizeof *copies) : NULL;
    for (Binding *b = c->values, *to = copies; to && b; b = b->next)
      *to++ = *b;
    c->lint_trap = NEW(arena, bool);
    *diagnosed = false;
    c->terminated = false;
    bool ok = node(c, root).kind == KBlock ? statement(c, root) : v2_lint_run_closures(c, root, 0);
    ok = v2_lint_accepts_slice(ok, *c->lint_trap, *diagnosed);
    *diagnosed |= before;
    v2_lint_clear_plan(c, root);
    if (ok) {
      c->terminated = saved.terminated;
      c->inferred = saved.inferred;
      c->lint_trap = saved.lint_trap;
      c->lint_arms = outer_arms;
      return true;
    }
    TypeGraph graph = c->graph;
    *c = saved;
    c->graph = graph;
    *c->tail = NULL;
    *diagnosed = before;
    c->modules[c->index].decline = declined;
    (*c->graph.relations_epoch)++;
    memset(c->checked + first, 0, len * sizeof *checked);
    memset(c->signatures + first, 0, len * sizeof *signatures);
    memset(c->lint_types + first, 0, len * sizeof *types);
    memset(c->lint_flags + first, 0, len * sizeof *flags);
    if (recorded) {
      memcpy(c->lint_types + first, types, len * sizeof *types);
      memcpy(c->lint_flags + first, flags, len * sizeof *flags);
      memcpy(c->checked + first, checked, len * sizeof *checked);
      memcpy(c->signatures + first, signatures, len * sizeof *signatures);
    }
    for (Binding *b = c->values, *from = copies; from && b; b = b->next)
      *b = *from++;
  }
  v2_lint_clear_plan(c, root);
  c->lint_arms = outer_arms;
  c->lint_plan[root] |= LINT_PLAN_GIVE_UP;
  return false;
}

static bool v2_lint_walk(Checker *c, uint8_t *seen, uint32_t i, unsigned depth) {
  if (!v2_lint_walk_depth_ok(depth))
    return decline(c, i, "lint AST depth limit exceeded");
  V2AstNode n = node(c, i);
  const Project *p = c->project;
  switch (n.kind) {
  case KDebuggerStatement:
    if (p->debugger)
      v2_lint_report(c, i, "no-debugger", "Unexpected debugger statement.");
    return true;
  case KExpressionStatement:
    if (p->floating && n.child_count == 1) {
      if (!v2_lint_check_floating_expr(c, child(c, i, 0)))
        return false;
    }
    break;
  case KAwaitExpression:
    if (p->await_thenable && n.child_count == 1) {
      uint32_t op = v2_lint_unwrap(c, child(c, i, 0));
      TypeId t = v2_lint_call_result(c, op, v2_lint_type_of(c, op));
      if (t == TYPE_ERROR)
        return decline(c, i, "missing operand type for await-thenable");
      bool skip = v2_lint_is_any_unknown_never(c, t);
      /* Mutable let variables with mixed thenable/non-thenable union may have been narrowed by assignment in TS. */
      if (!skip && c->lint_flags && (c->lint_flags[op] & 1u)) {
        TypeId rt = v2_lint_resolve_alias(c, t);
        if (c->graph.types[rt].kind == TYPE_UNION && !c->graph.types[rt].intersection &&
            v2_lint_classify_thenable(c, rt, false, V2_THEN_AWAIT, 0) == 1u &&
            v2_lint_classify_thenable(c, rt, true, V2_THEN_AWAIT, 0) == 0u)
          return decline(c, i, "mutable union variable in await-thenable");
      }
      uint8_t state = skip ? 0u : v2_lint_classify_thenable(c, t, false, V2_THEN_AWAIT, 0);
      uint8_t verdict = v2_lint_await_verdict(skip, state);
      if (verdict == 2u)
        return decline(c, i, "ambiguous thenable type in await-thenable");
      if (verdict == 1u)
        v2_lint_report(c, i, "await-thenable", "Unexpected `await` of a non-Promise (non-\"Thenable\") value.");
    }
    break;
  case KIfStatement:
    if (n.child_count >= 2) {
      uint32_t cond = child(c, i, 0);
      if (p->misused_promises && !v2_lint_check_misused_cond(c, seen, cond, true))
        return false;
      if (p->unnecessary_condition && !v2_lint_check_unnecessary_cond(c, cond, false))
        return false;
    }
    break;
  case KWhileStatement:
    if (n.child_count >= 2) {
      uint32_t cond = child(c, i, 0);
      if (p->misused_promises && !v2_lint_check_misused_cond(c, seen, cond, true))
        return false;
      if (p->unnecessary_condition && !v2_lint_check_unnecessary_cond(c, cond, true))
        return false;
    }
    break;
  case KDoStatement:
    if (n.child_count >= 2) {
      uint32_t cond = child(c, i, 1);
      if (p->misused_promises && !v2_lint_check_misused_cond(c, seen, cond, true))
        return false;
      if (p->unnecessary_condition && !v2_lint_check_unnecessary_cond(c, cond, true))
        return false;
    }
    break;
  case KForStatement:
    if (p->misused_promises || p->unnecessary_condition) {
      uint32_t cond = V2_NONE;
      if (!v2_lint_for_cond_node(c, i, &cond))
        return decline(c, i, "could not locate for-statement condition");
      if (cond != V2_NONE) {
        if (p->misused_promises && !v2_lint_check_misused_cond(c, seen, cond, true))
          return false;
        if (p->unnecessary_condition && !v2_lint_check_unnecessary_cond(c, cond, true))
          return false;
      }
    }
    break;
  case KConditionalExpression:
    if (n.child_count == 5) {
      uint32_t cond = child(c, i, 0);
      if (p->misused_promises && !v2_lint_check_misused_cond(c, seen, cond, true))
        return false;
      if (p->unnecessary_condition && !v2_lint_check_unnecessary_cond(c, cond, false))
        return false;
    }
    break;
  case KPrefixUnaryExpression:
    if (p->misused_promises && n.child_count == 1 && c->source[c->ast->atoms[i].start] == '!') {
      if (!v2_lint_check_misused_cond(c, seen, child(c, i, 0), true))
        return false;
    }
    break;
  case KBinaryExpression:
    if (n.child_count == 3) {
      uint16_t op = node(c, child(c, i, 1)).kind;
      uint32_t lhs = child(c, i, 0), rhs = child(c, i, 2);
      if (v2_lint_is_logical_cond_op(op)) {
        if (p->misused_promises && !v2_lint_check_misused_cond(c, seen, lhs, true))
          return false;
        if (p->unnecessary_condition && !v2_lint_check_unnecessary_cond(c, lhs, false))
          return false;
      } else if (op == KQuestionQuestionToken) {
        if (p->unnecessary_condition && !v2_lint_check_nullish_lhs(c, lhs))
          return false;
      } else if (p->misused_promises && (op == KEqualsToken || op == KQuestionQuestionEqualsToken ||
                                         op == KBarBarEqualsToken || op == KAmpersandAmpersandEqualsToken)) {
        TypeId expected = c->lint_expected ? c->lint_expected[rhs] : TYPE_ERROR;
        if (expected == TYPE_ERROR)
          expected = v2_lint_type_of(c, lhs);
        if (!v2_lint_check_void_return_node(c, rhs, expected, "variable", false))
          return false;
      }
    }
    break;
  case KPropertyAccessExpression:
  case KElementAccessExpression:
  case KCallExpression:
    if (p->unnecessary_condition && n.child_count >= 2 && node(c, child(c, i, 1)).kind == KQuestionDotToken) {
      if (!v2_lint_check_optional_chain(c, i, child(c, i, 0)))
        return false;
    }
    if (p->misused_promises && n.kind == KCallExpression && c->lint_expected) {
      Signature *callee_sig = NULL;
      TypeId ct = v2_lint_type_of(c, child(c, i, 0));
      if (ct != TYPE_ERROR) {
        V2Type cvt = c->graph.types[v2_lint_resolve_alias(c, ct)];
        callee_sig = cvt.signature;
      }
      uint32_t arg_idx = 0;
      for (uint32_t k = 1; k < n.child_count; k++) {
        uint32_t arg = child(c, i, k);
        if (v2_lint_is_non_value_call_child(node(c, arg).kind))
          continue;
        if (node(c, arg).kind == KSpreadElement)
          return decline(c, arg, "spread argument in no-misused-promises");
        TypeId exp = c->lint_expected[arg];
        if (exp == TYPE_ERROR && callee_sig) {
          if (callee_sig->overload)
            return decline(c, arg, "overloaded call in no-misused-promises");
          if (callee_sig->rest && callee_sig->count > 0 && arg_idx >= callee_sig->count - 1) {
            TypeId rt = v2_lint_resolve_alias(c, callee_sig->parameters[callee_sig->count - 1]);
            if (c->graph.types[rt].kind == TYPE_ARRAY)
              exp = c->graph.types[rt].base;
            else
              return decline(c, arg, "non-array rest parameter in no-misused-promises");
          } else if (arg_idx < callee_sig->count) {
            exp = callee_sig->parameters[arg_idx];
          }
        }
        arg_idx++;
        if (exp == TYPE_ERROR && !callee_sig) {
          uint32_t au = v2_lint_unwrap(c, arg);
          TypeId at = v2_lint_type_of(c, au);
          if (v2_lint_has_async_keyword(c, au) ||
              (at != TYPE_ERROR && v2_lint_fn_returns_thenable(c, at, 0) != 0u))
            return decline(c, arg, "unresolved callee signature for promise-returning callback");
        }
        if (exp != TYPE_ERROR && !v2_lint_check_void_return_node(c, arg, exp, "argument", false))
          return false;
      }
    }
    break;
  case KNewExpression:
    if (p->misused_promises && c->lint_expected) {
      Signature *ctor_sig = NULL;
      if (n.child_count >= 1) {
        TypeId ct = v2_lint_type_of(c, child(c, i, 0));
        if (ct != TYPE_ERROR) {
          V2Type cvt = c->graph.types[v2_lint_resolve_alias(c, ct)];
          ctor_sig = cvt.construct ? c->graph.types[cvt.construct].signature : cvt.signature;
        }
      }
      uint32_t arg_idx = 0;
      for (uint32_t k = 1; k < n.child_count; k++) {
        uint32_t arg = child(c, i, k);
        if (v2_lint_is_non_value_call_child(node(c, arg).kind))
          continue;
        if (node(c, arg).kind == KSpreadElement)
          return decline(c, arg, "spread argument in new expression");
        TypeId exp = c->lint_expected[arg];
        if (exp == TYPE_ERROR && ctor_sig) {
          if (ctor_sig->overload)
            return decline(c, arg, "overloaded constructor in no-misused-promises");
          if (ctor_sig->rest && ctor_sig->count > 0 && arg_idx >= ctor_sig->count - 1) {
            TypeId rt = v2_lint_resolve_alias(c, ctor_sig->parameters[ctor_sig->count - 1]);
            if (c->graph.types[rt].kind == TYPE_ARRAY)
              exp = c->graph.types[rt].base;
            else
              return decline(c, arg, "non-array rest constructor parameter in no-misused-promises");
          } else if (arg_idx < ctor_sig->count) {
            exp = ctor_sig->parameters[arg_idx];
          }
        }
        arg_idx++;
        if (exp == TYPE_ERROR && !ctor_sig) {
          uint32_t au = v2_lint_unwrap(c, arg);
          TypeId at = v2_lint_type_of(c, au);
          if (v2_lint_has_async_keyword(c, au) ||
              (at != TYPE_ERROR && v2_lint_fn_returns_thenable(c, at, 0) != 0u))
            return decline(c, arg, "unresolved constructor signature for promise-returning callback");
        }
        if (exp != TYPE_ERROR && !v2_lint_check_void_return_node(c, arg, exp, "argument", false))
          return false;
      }
    }
    break;
  case KVariableDeclaration:
    if (p->misused_promises && c->lint_expected && n.child_count >= 2) {
      uint32_t init = child(c, i, n.child_count - 1);
      TypeId exp = c->lint_expected[init];
      if (exp != TYPE_ERROR && !v2_lint_check_void_return_node(c, init, exp, "variable", false))
        return false;
    }
    break;
  case KArrowFunction:
    if (p->misused_promises && c->lint_expected && n.child_count >= 2) {
      uint32_t body = child(c, i, n.child_count - 1);
      if (node(c, body).kind != KBlock) {
        TypeId fn_exp = c->lint_expected[i];
        if (fn_exp != TYPE_ERROR) {
          V2Type fvt = c->graph.types[v2_lint_resolve_alias(c, fn_exp)];
          if (fvt.signature && !fvt.signature->overload && fvt.signature->result != TYPE_ERROR) {
            bool is_async = v2_lint_has_async_keyword(c, i);
            TypeId ret_exp = fvt.signature->result;
            if (is_async) {
              TypeId r = v2_lint_resolve_alias(c, ret_exp);
              if (c->graph.types[r].kind == TYPE_PROMISE && c->graph.types[r].base)
                ret_exp = c->graph.types[r].base;
            }
            if (!v2_lint_check_void_return_node(c, body, ret_exp, "return value", is_async))
              return false;
          }
        }
      }
    }
    break;
  case KReturnStatement:
    if (p->misused_promises && c->lint_expected && n.child_count == 1) {
      uint32_t val = child(c, i, 0);
      TypeId exp = c->lint_expected[val];
      if (exp != TYPE_ERROR && !v2_lint_check_void_return_node(c, val, exp, "return value", true))
        return false;
    }
    break;
  case KPropertyAssignment:
    if (p->misused_promises && c->lint_expected && n.child_count == 2) {
      uint32_t key = child(c, i, 0), val = child(c, i, 1);
      TypeId exp = c->lint_expected[val];
      if (exp == TYPE_ERROR && n.parent != V2_NONE && node(c, n.parent).kind == KObjectLiteralExpression) {
        TypeId obj_exp = c->lint_expected[n.parent];
        if (obj_exp != TYPE_ERROR) {
          V2Type ovt = c->graph.types[v2_lint_resolve_alias(c, obj_exp)];
          if (ovt.kind == TYPE_RECORD && node(c, key).kind == KIdentifier) {
            Property *prop = member(ovt, text(c, key));
            if (prop) exp = prop->type;
          } else if (ovt.kind == TYPE_UNION || node(c, key).kind == KComputedPropertyName) {
            return decline(c, i, "complex object property expected type in no-misused-promises");
          }
        }
      }
      if (exp != TYPE_ERROR && !v2_lint_check_void_return_node(c, val, exp, "property", false))
        return false;
    }
    break;
  case KShorthandPropertyAssignment:
  case KMethodDeclaration:
    if (p->misused_promises && n.parent != V2_NONE && node(c, n.parent).kind == KObjectLiteralExpression) {
      TypeId obj_exp = c->lint_expected ? c->lint_expected[n.parent] : TYPE_ERROR;
      if (obj_exp != TYPE_ERROR) {
        V2Type ovt = c->graph.types[v2_lint_resolve_alias(c, obj_exp)];
        uint32_t key = n.child_count > 0 ? child(c, i, 0) : V2_NONE;
        if (ovt.kind == TYPE_RECORD && key != V2_NONE && node(c, key).kind == KIdentifier) {
          Property *prop = member(ovt, text(c, key));
          TypeId pt = prop ? prop->type : ovt.base;
          if (!pt)
            break;
          uint8_t ev = v2_lint_expects_void_fn(c, pt, 0);
          if (ev == 0u)
            break;
        }
        return decline(c, i, "shorthand or method property in object literal for no-misused-promises");
      }
    }
    break;
  case KJsxAttribute:
    if (p->misused_promises)
      return decline(c, i, "jsx attribute in no-misused-promises");
    break;
  case KSpreadAssignment:
    if (p->misused_promises && n.child_count == 1) {
      uint32_t op = child(c, i, 0);
      TypeId t = v2_lint_type_of(c, op);
      if (t == TYPE_ERROR)
        return decline(c, i, "missing spread operand type for no-misused-promises");
      uint8_t state = v2_lint_classify_thenable(c, t, true, V2_THEN_CALLABLE, 0);
      uint8_t verdict = v2_lint_misused_verdict(state);
      if (verdict == 2u)
        return decline(c, i, "ambiguous spread operand type for no-misused-promises");
      if (verdict == 1u)
        v2_lint_report(c, op, "no-misused-promises", "Expected a non-Promise value to be spread in an object.");
    }
    break;
  case KSwitchStatement:
    if (p->switch_exhaustiveness && !v2_lint_check_switch(c, i))
      return false;
    break;
  default:
    break;
  }
  for (uint32_t k = 0; k < n.child_count; k++) {
    uint32_t ch = child(c, i, k);
    uint16_t ck = node(c, ch).kind;
    /* Do not descend into type-only declarations or type annotations. No rule looks at their nodes. */
    if (ck == KInterfaceDeclaration || ck == KTypeAliasDeclaration || v2_lint_is_non_value_call_child(ck))
      continue;
    /* `debugger` is the only childless node a rule reports. Past the depth limit the call still declines. */
    if (!node(c, ch).child_count && ck != KDebuggerStatement && depth < 256)
      continue;
    if (!v2_lint_walk(c, seen, ch, depth + 1))
      return false;
  }
  return true;
}

static bool v2_lint_module(Checker *c) {
  uint32_t len = c->ast->nodes_len;
  /* Only no-misused-promises reads or writes the marks. */
  uint8_t *seen = c->project->misused_promises ? alloc_zero(c->graph.arena, len * sizeof *seen) : NULL;
  bool any_write = false;
  uint8_t *written = NULL;
  if (c->project->unnecessary_condition && c->lint_flags) {
    written = alloc_zero(c->graph.arena, len * sizeof *written);
    for (uint32_t i = 0; i < len; i++) {
      if (node(c, i).kind != KIdentifier)
        continue;
      uint8_t step = 2u;
      for (uint32_t cur = i, p = node(c, i).parent; step == 2u && p != V2_NONE; cur = p, p = node(c, p).parent) {
        V2AstNode pn = node(c, p);
        uint16_t op = pn.kind == KBinaryExpression && pn.child_count == 3 ? node(c, child(c, p, 1)).kind : 0;
        const char *at = c->source + c->ast->atoms[p].start;
        bool increment = (at[0] == '+' || at[0] == '-') && at[1] == at[0];
        step = v2_lint_write_step(pn.kind, op, child(c, p, 0) == cur, child(c, p, pn.child_count - 1) == cur, increment);
      }
      written[i] = step == 1u;
      any_write |= step == 1u;
    }
  }
  if (any_write) {
    /* Index value declarations by name. scope[d] is the node that bounds the visibility of declaration d. */
    enum { BUCKETS = 1024 };
    uint32_t *head = alloc_zero(c->graph.arena, BUCKETS * sizeof *head);
    uint32_t *next = alloc_zero(c->graph.arena, len * sizeof *next);
    uint32_t *scope = alloc_zero(c->graph.arena, len * sizeof *scope);
    bool *captured = alloc_zero(c->graph.arena, len * sizeof *captured);
    for (uint32_t i = 0; i < len; i++) {
      uint32_t p = node(c, i).parent;
      if (node(c, i).kind != KIdentifier || p == V2_NONE)
        continue;
      V2AstNode pn = node(c, p);
      bool nested_name = pn.kind == KFunctionDeclaration || pn.kind == KClassDeclaration || pn.kind == KEnumDeclaration;
      if (!nested_name && pn.kind != KVariableDeclaration && pn.kind != KParameter && pn.kind != KBindingElement)
        continue;
      uint32_t name = V2_NONE;
      for (uint32_t k = 0; name == V2_NONE && k < pn.child_count; k++) {
        uint32_t ch = child(c, p, k);
        uint16_t kind = node(c, ch).kind;
        if (kind != KIdentifier && kind != KObjectBindingPattern && kind != KArrayBindingPattern)
          continue;
        /* `{ key: name }` puts the property name first. */
        if (pn.kind == KBindingElement && k + 1 < pn.child_count &&
            c->source[node(c, child(c, p, k + 1)).pos - 1] == ':')
          continue;
        name = ch;
      }
      if (name != i)
        continue;
      bool block_scoped = true, parameter = false;
      uint32_t s = nested_name ? pn.parent : p;
      while (s != V2_NONE && !parameter && !v2_lint_is_scope_kind(node(c, s).kind, block_scoped)) {
        if (node(c, s).kind == KVariableDeclarationList)
          block_scoped = (node(c, s).flags & 7u) != 0;
        parameter = node(c, s).kind == KParameter;
        s = node(c, s).parent;
      }
      if (s == V2_NONE)
        continue;
      uint32_t bucket = v2_hash_name(text(c, i)) % BUCKETS;
      scope[i] = s;
      next[i] = head[bucket];
      head[bucket] = i + 1;
    }
    /* Pass 0 marks declarations assigned inside a closure. Pass 1 marks the reads of those declarations. */
    for (unsigned pass = 0; pass < 2; pass++)
      for (uint32_t i = 0; i < len; i++) {
        V2AstNode n = node(c, i);
        if (n.kind != KIdentifier || (pass == 0 ? !written[i] : c->lint_types[i] == TYPE_ERROR))
          continue;
        const char *name = text(c, i);
        uint32_t decl = V2_NONE;
        for (uint32_t d = head[v2_hash_name(name) % BUCKETS]; d; d = next[d - 1]) {
          V2AstNode s = node(c, scope[d - 1]);
          if (s.pos > n.pos || s.end < n.end || !eq(text(c, d - 1), name))
            continue;
          if (decl == V2_NONE || s.end - s.pos < node(c, scope[decl]).end - node(c, scope[decl]).pos)
            decl = d - 1;
        }
        if (decl == V2_NONE)
          continue;
        if (pass == 0) {
          for (uint32_t p = n.parent; p != V2_NONE && p != scope[decl]; p = node(c, p).parent)
            captured[decl] |= v2_lint_is_closure_kind(node(c, p).kind);
          continue;
        }
        if (!captured[decl])
          continue;
        TypeId narrowed = v2_lint_resolve_alias(c, c->lint_types[i]);
        TypeId declared = v2_lint_resolve_alias(c, c->lint_declared[i]);
        if (narrowed == declared)
          continue;
        c->lint_flags[i] |= V2_LINT_STALE_TYPE;
        V2LintTruth now = {0}, any = {0};
        v2_lint_classify_truth(c, narrowed, &now, 0);
        if (declared != TYPE_ERROR)
          v2_lint_classify_truth(c, declared, &any, 0);
        if (declared == TYPE_ERROR || any.any_unknown || any.ambiguous || now.truthy != any.truthy ||
            now.falsy != any.falsy || now.nullish != any.nullish || now.non_nullish != any.non_nullish)
          c->lint_flags[i] |= V2_LINT_STALE_VERDICT;
      }
    /* Children precede parents, so one forward pass carries the marks up to the tested expression. */
    for (uint32_t i = 0; i < len; i++) {
      V2AstNode n = node(c, i);
      uint8_t stale = 0;
      if ((n.kind == KParenthesizedExpression || n.kind == KNonNullExpression) && n.child_count == 1)
        stale = c->lint_flags[child(c, i, 0)] & (V2_LINT_STALE_VERDICT | V2_LINT_STALE_TYPE);
      else if (n.kind == KPrefixUnaryExpression && n.child_count == 1 && c->source[c->ast->atoms[i].start] == '!')
        stale = c->lint_flags[child(c, i, 0)] & V2_LINT_STALE_VERDICT;
      else if (n.kind == KBinaryExpression && n.child_count == 3) {
        uint16_t op = node(c, child(c, i, 1)).kind;
        if (v2_lint_is_logical_cond_op(op) || op == KQuestionQuestionToken)
          stale = (c->lint_flags[child(c, i, 0)] | c->lint_flags[child(c, i, 2)]) & V2_LINT_STALE_VERDICT;
        else if (op == KCommaToken)
          stale = c->lint_flags[child(c, i, 2)] & V2_LINT_STALE_VERDICT;
      } else if (n.kind == KConditionalExpression && n.child_count == 5)
        stale = (c->lint_flags[child(c, i, 2)] | c->lint_flags[child(c, i, 4)]) & V2_LINT_STALE_VERDICT;
      else if ((n.kind == KPropertyAccessExpression || n.kind == KElementAccessExpression ||
                n.kind == KCallExpression) && n.child_count &&
               (c->lint_flags[child(c, i, 0)] & (V2_LINT_STALE_VERDICT | V2_LINT_STALE_TYPE)))
        stale = V2_LINT_STALE_VERDICT | V2_LINT_STALE_TYPE;
      c->lint_flags[i] |= stale;
    }
  }
  return v2_lint_walk(c, seen, c->ast->root, 0);
}
