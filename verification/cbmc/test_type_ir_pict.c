#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "type-ir.h"

/*
 * Shared 14-node test arena:
 * 0: never
 * 1: any
 * 2: unknown
 * 3: prim(number = 1)
 * 4: prim(string = 2)
 * 5: prim(number | string = 3)
 * 6: array(number, mutable)
 * 7: array(number|string, readonly)
 * 8: tuple([number, string], mutable)   elems[0..1] = {3, 4}
 * 9: union(number | string)             elems[2..3] = {3, 4}
 * 10: record({a: number, b: string})    props[0..1]
 * 11: record({a: number, b?: string})   props[2..3]
 * 12: function((number|string)=>number) elems[4..5] = {5, 3}, req=1
 * 13: function((number)=>number|string) elems[6..7] = {3, 5}, req=1
 * 14: nominal(sym=100, base=15, arg=3)
 * 15: nominal(sym=200, base=INVALID, arg=5)
 */
static const uint8_t K[16] = {
  PULSEC_TK_NEVER, PULSEC_TK_ANY, PULSEC_TK_UNKNOWN,
  PULSEC_TK_PRIM, PULSEC_TK_PRIM, PULSEC_TK_PRIM,
  PULSEC_TK_ARRAY, PULSEC_TK_ARRAY,
  PULSEC_TK_TUPLE, PULSEC_TK_UNION,
  PULSEC_TK_RECORD, PULSEC_TK_RECORD,
  PULSEC_TK_FUNCTION, PULSEC_TK_FUNCTION,
  PULSEC_TK_NOMINAL, PULSEC_TK_NOMINAL
};
static const uint8_t F[16] = {
  0, 0, 0, 0, 0, 0,
  0, PULSEC_FLAG_READONLY,
  0, 0,
  0, 0,
  0, 0,
  0, 0
};
static const uint64_t M[16] = {
  0, 0, 0, 1, 2, 3,
  0, 0,
  0, 0,
  0, 0,
  1, 1,
  3, 5
};
static const uint32_t DA[16] = {
  0, 0, 0, 0, 0, 0,
  3, 5,
  0, 2,
  0, 2,
  4, 6,
  100, 200
};
static const uint32_t DB[16] = {
  0, 0, 0, 0, 0, 0,
  0, 0,
  2, 2,
  2, 2,
  1, 1,
  15, PULSEC_INVALID_ID
};
static const uint32_t E[8] = { 3, 4, 3, 4, 5, 3, 3, 5 };
static const uint32_t PK[4] = { 1, 2, 1, 2 };
static const uint32_t PT[4] = { 3, 4, 3, 4 };
static const uint8_t PF[4] = { 0, 0, 0, PULSEC_FLAG_OPTIONAL };

static uint32_t id_for(const char *kind, bool is_dst)
{
  if (strcmp(kind, "never") == 0) return 0U;
  if (strcmp(kind, "any") == 0) return 1U;
  if (strcmp(kind, "unknown") == 0) return 2U;
  if (strcmp(kind, "prim") == 0) return is_dst ? 5U : 3U;
  if (strcmp(kind, "array") == 0) return is_dst ? 7U : 6U;
  if (strcmp(kind, "tuple") == 0) return 8U;
  if (strcmp(kind, "union") == 0) return 9U;
  if (strcmp(kind, "record") == 0) return is_dst ? 11U : 10U;
  if (strcmp(kind, "function") == 0) return is_dst ? 13U : 12U;
  if (strcmp(kind, "nominal") == 0) return is_dst ? 15U : 14U;
  fprintf(stderr, "unknown kind: %s\n", kind);
  return 99U;
}

static bool sub_full(uint32_t s, uint32_t d)
{
  return pulsec_check_is_subtype(
    K, 16, F, 16, M, 16, DA, 16, DB, 16, E, 8, PK, 4, PT, 4, PF, 4,
    16, 8, 4, s, d, 16
  );
}

int main(int argc, char **argv)
{
  const char *path = argc > 1 ? argv[1] : "verification/pict/type_ir.tsv";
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

  unsigned rows = 0;
  while (fgets(line, sizeof(line), fp)) {
    char sk[32], dk[32], cap[32];
    if (sscanf(line, "%31s %31s %31s", sk, dk, cap) != 3) continue;
    uint32_t s = id_for(sk, false);
    uint32_t d = id_for(dk, true);
    bool exact = (strcmp(cap, "exact") == 0);
    uint32_t tcap = exact ? 16U : 15U;
    bool got = pulsec_check_is_subtype(
      K, tcap, F, 16, M, 16, DA, 16, DB, 16, E, 8, PK, 4, PT, 4, PF, 4,
      16, 8, 4, s, d, 16
    );
    if (!exact) {
      assert(!got);
    } else {
      bool want = (s == 0U || d == 1U || d == 2U || (s == 1U && d != 0U) ||
                   (s == 3U && d == 5U) || (s == 6U && d == 7U) ||
                   (s == 8U && (d == 8U || d == 7U)) ||
                   (s == 9U && (d == 9U || d == 5U)) ||
                   (s == 3U && d == 9U) ||
                   (s == 10U && d == 11U) ||
                   (s == 12U && d == 13U) ||
                   (s == 14U && d == 15U));
      if (got != want) {
        fprintf(stderr, "row %u (%s -> %s): got=%d want=%d\n", rows, sk, dk, got, want);
        fclose(fp);
        return 1;
      }
    }
    rows++;
  }
  fclose(fp);
  assert(rows == 100U);

  /* Negative direction checks (asymmetry of subtyping). */
  assert(!sub_full(7, 6));   /* readonly (number|string)[] </: number[] */
  assert(!sub_full(11, 10)); /* {a:number, b?:string} </: {a:number, b:string} */
  assert(!sub_full(13, 12)); /* (number)=>number|string </: (number|string)=>number */
  assert(!sub_full(15, 14)); /* Base </: Derived */
  assert(!sub_full(5, 3));   /* number|string </: number */
  assert(!sub_full(2, 3));   /* unknown </: number */

  /* NULL & short capacity checks across all 9 buffers. */
  assert(!pulsec_check_is_subtype(NULL, 16, F, 16, M, 16, DA, 16, DB, 16, E, 8, PK, 4, PT, 4, PF, 4, 16, 8, 4, 3, 5, 8));
  assert(!pulsec_check_is_subtype(K, 16, NULL, 16, M, 16, DA, 16, DB, 16, E, 8, PK, 4, PT, 4, PF, 4, 16, 8, 4, 3, 5, 8));
  assert(!pulsec_check_is_subtype(K, 16, F, 16, NULL, 16, DA, 16, DB, 16, E, 8, PK, 4, PT, 4, PF, 4, 16, 8, 4, 3, 5, 8));
  assert(!pulsec_check_is_subtype(K, 16, F, 16, M, 16, NULL, 16, DB, 16, E, 8, PK, 4, PT, 4, PF, 4, 16, 8, 4, 3, 5, 8));
  assert(!pulsec_check_is_subtype(K, 16, F, 16, M, 16, DA, 16, NULL, 16, E, 8, PK, 4, PT, 4, PF, 4, 16, 8, 4, 3, 5, 8));
  assert(!pulsec_check_is_subtype(K, 16, F, 16, M, 16, DA, 16, DB, 16, NULL, 8, PK, 4, PT, 4, PF, 4, 16, 8, 4, 3, 5, 8));
  assert(!pulsec_check_is_subtype(K, 16, F, 16, M, 16, DA, 16, DB, 16, E, 8, NULL, 4, PT, 4, PF, 4, 16, 8, 4, 3, 5, 8));
  assert(!pulsec_check_is_subtype(K, 16, F, 16, M, 16, DA, 16, DB, 16, E, 8, PK, 4, NULL, 4, PF, 4, 16, 8, 4, 3, 5, 8));
  assert(!pulsec_check_is_subtype(K, 16, F, 16, M, 16, DA, 16, DB, 16, E, 8, PK, 4, PT, 4, NULL, 4, 16, 8, 4, 3, 5, 8));
  assert(!pulsec_check_is_subtype(K, 16, F, 15, M, 16, DA, 16, DB, 16, E, 8, PK, 4, PT, 4, PF, 4, 16, 8, 4, 3, 5, 8));
  assert(!pulsec_check_is_subtype(K, 16, F, 16, M, 15, DA, 16, DB, 16, E, 8, PK, 4, PT, 4, PF, 4, 16, 8, 4, 3, 5, 8));
  assert(!pulsec_check_is_subtype(K, 16, F, 16, M, 16, DA, 15, DB, 16, E, 8, PK, 4, PT, 4, PF, 4, 16, 8, 4, 3, 5, 8));
  assert(!pulsec_check_is_subtype(K, 16, F, 16, M, 16, DA, 16, DB, 15, E, 8, PK, 4, PT, 4, PF, 4, 16, 8, 4, 3, 5, 8));
  assert(!pulsec_check_is_subtype(K, 16, F, 16, M, 16, DA, 16, DB, 16, E, 7, PK, 4, PT, 4, PF, 4, 16, 8, 4, 3, 5, 8));
  assert(!pulsec_check_is_subtype(K, 16, F, 16, M, 16, DA, 16, DB, 16, E, 8, PK, 3, PT, 4, PF, 4, 16, 8, 4, 3, 5, 8));
  assert(!pulsec_check_is_subtype(K, 16, F, 16, M, 16, DA, 16, DB, 16, E, 8, PK, 4, PT, 3, PF, 4, 16, 8, 4, 3, 5, 8));
  assert(!pulsec_check_is_subtype(K, 16, F, 16, M, 16, DA, 16, DB, 16, E, 8, PK, 4, PT, 4, PF, 3, 16, 8, 4, 3, 5, 8));
  assert(!pulsec_check_is_subtype(K, 16, F, 16, M, 16, DA, 16, DB, 16, E, 8, PK, 4, PT, 4, PF, 4, 16, 8, 4, 16, 5, 8));
  assert(!pulsec_check_is_subtype(K, 16, F, 16, M, 16, DA, 16, DB, 16, E, 8, PK, 4, PT, 4, PF, 4, 16, 8, 4, 3, 16, 8));
  assert(sub_full(15, 15));
  assert(pulsec_check_is_subtype(K, 16, F, 16, M, 16, DA, 16, DB, 16, NULL, 0, NULL, 0, NULL, 0, NULL, 0, 16, 0, 0, 3, 5, 8));
  assert(!pulsec_check_is_subtype(K, 16, F, 16, M, 16, DA, 16, DB, 16, NULL, 1, NULL, 0, NULL, 0, NULL, 0, 16, 1, 0, 3, 5, 8));
  assert(!pulsec_check_is_subtype(K, 16, F, 16, M, 16, DA, 16, DB, 16, E, 1, NULL, 1, PT, 1, PF, 1, 16, 1, 1, 3, 5, 8));

  printf("type_ir PICT test: %u rows + structural asymmetry + NULL/cap boundaries OK\n", rows);
  return 0;
}
