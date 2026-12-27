#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "type-ir.h"
#include "stmt-check.h"

int main(int argc, char **argv)
{
  const char *path = argc > 1 ? argv[1] : "verification/pict/stmt_check.tsv";
  FILE *fp = fopen(path, "r");
  if (!fp) {
    perror(path);
    return 1;
  }
  char line[256];
  if (!fgets(line, sizeof(line), fp)) {
    fclose(fp);
    return 1;
  }

  /*
   * Arena:
   * 0: never
   * 1: number (mask 1)
   * 2: string (mask 2)
   * 3: number | string (members at offset 0)
   */
  const uint8_t K[4] = { PULSEC_TK_NEVER, PULSEC_TK_PRIM, PULSEC_TK_PRIM, PULSEC_TK_UNION };
  const uint8_t F[4] = { 0, 0, 0, 0 };
  const uint64_t M[4] = { 0, 1, 2, 0 };
  const uint32_t DA[4] = { 0, 0, 0, 0 };
  const uint32_t DB[4] = { 0, 0, 0, 2 };
  const uint32_t members[2] = { 1, 2 };

  unsigned rows = 0;
  while (fgets(line, sizeof(line), fp)) {
    char mut_s[32], init_s[32], use_s[32], cw_s[32];
    if (sscanf(line, "%31s %31s %31s %31s", mut_s, init_s, use_s, cw_s) != 4) continue;
    bool is_let = (strcmp(mut_s, "let") == 0);
    bool is_narrow = (strcmp(init_s, "narrow") == 0);
    bool is_wrong = (strcmp(init_s, "wrong") == 0);
    bool is_used = (strcmp(use_s, "used") == 0);
    bool is_closure = (strcmp(cw_s, "closure") == 0);

    /* Declare slot 0: decl = (number|string) [3] or number [1] when wrong-init. */
    uint32_t decl_tid = is_wrong ? 1U : 3U;
    uint32_t init_tid = is_wrong ? 2U : (is_narrow ? 1U : 3U);
    uint8_t vf = PULSEC_VF_REQUIRE_USED | (is_let ? PULSEC_VF_MUTABLE : 0U);

    uint8_t ops[4];
    uint32_t oa[4], ob[4], oc[4];
    uint32_t n_ops = 0;

    /* 0: OP_DECL slot 0 */
    ops[n_ops] = PULSEC_OP_DECL;
    oa[n_ops] = 0U;
    ob[n_ops] = decl_tid;
    oc[n_ops] = (init_tid << 8) | vf;
    n_ops++;

    /* 1: OP_ASSIGN slot 0 = string (2) */
    ops[n_ops] = PULSEC_OP_ASSIGN;
    oa[n_ops] = 0U;
    ob[n_ops] = 2U;
    oc[n_ops] = is_closure ? 1U : 0U;
    n_ops++;

    /* 2: if used, check slot 0 against string (2) if direct write, or number (1) if narrow+closure. */
    if (is_used) {
      ops[n_ops] = PULSEC_OP_CHECK_VAR;
      oa[n_ops] = 0U;
      ob[n_ops] = (is_closure && is_narrow) ? 1U : (is_closure ? 3U : 2U);
      oc[n_ops] = 0U;
      n_ops++;
    }

    uint32_t dt[2] = {0}, ft[2] = {0};
    uint8_t vfl[2] = {0}, vdp[2] = {0};
    bool ok = pulsec_check_stmts(
      K, 4, F, 4, M, 4, DA, 4, DB, 4,
      members, 2, NULL, 0, NULL, 0, NULL, 0,
      ops, n_ops, oa, n_ops, ob, n_ops, oc, n_ops,
      dt, 2, ft, 2, vfl, 2, vdp, 2,
      4U, 2U, 0U, n_ops, 2U, 4U
    );
    bool want = (!is_wrong) && is_let && is_used;
    if (ok != want) {
      fprintf(stderr, "row %u (%s %s %s %s): got=%d want=%d\n", rows, mut_s, init_s, use_s, cw_s, ok, want);
      fclose(fp);
      return 1;
    }
    rows++;
  }
  fclose(fp);

  /* Scope isolation test: inner var declared at depth 1 is inaccessible after pop. */
  const uint8_t s_ops[5] = {
    PULSEC_OP_SCOPE_PUSH, PULSEC_OP_DECL, PULSEC_OP_MARK_USED, PULSEC_OP_SCOPE_POP, PULSEC_OP_CHECK_VAR
  };
  const uint32_t s_a[5] = { 0, 0, 0, 0, 0 };
  const uint32_t s_b[5] = { 0, 1, 0, 0, 1 };
  const uint32_t s_c[5] = { 0, (1U << 8) | PULSEC_VF_REQUIRE_USED, 0, 0, 0 };
  uint32_t dt[1] = {0}, ft[1] = {0};
  uint8_t vfl[1] = {0}, vdp[1] = {0};
  assert(!pulsec_check_stmts(
    K, 4, F, 4, M, 4, DA, 4, DB, 4,
    members, 2, NULL, 0, NULL, 0, NULL, 0,
    s_ops, 5, s_a, 5, s_b, 5, s_c, 5,
    dt, 1, ft, 1, vfl, 1, vdp, 1,
    4U, 2U, 0U, 5U, 1U, 4U
  ));
  assert(pulsec_check_stmts(
    K, 4, F, 4, M, 4, DA, 4, DB, 4,
    members, 2, NULL, 0, NULL, 0, NULL, 0,
    s_ops, 4, s_a, 4, s_b, 4, s_c, 4,
    dt, 1, ft, 1, vfl, 1, vdp, 1,
    4U, 2U, 0U, 4U, 1U, 4U
  ));

  printf("stmt_check PICT test: %u rows + scope isolation OK\n", rows);
  return 0;
}
