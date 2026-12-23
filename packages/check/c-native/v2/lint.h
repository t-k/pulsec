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
  if (verdict == 1u)
    v2_lint_report(c, expr, "no-unnecessary-condition", "Unnecessary optional chain on a non-nullish value.");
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

static bool v2_lint_walk(Checker *c, uint8_t *seen, uint32_t i, unsigned depth) {
  if (depth > 256)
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
