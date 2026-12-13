#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "type-flow.h"

static uint64_t expected_join(uint64_t input, uint64_t guard, bool yes, bool no)
{
  uint64_t allowed = (yes ? guard : UINT64_C(0)) | (no ? ~guard : UINT64_C(0));
  return input & allowed;
}

static uint32_t parse_count(const char *s)
{
  if (strcmp(s, "zero") == 0) return 0U;
  if (strcmp(s, "one") == 0) return 1U;
  if (strcmp(s, "many") == 0) return 3U;
  fprintf(stderr, "unexpected Count: %s\n", s);
  return 99U;
}

static uint32_t parse_capacity(const char *s, uint32_t count)
{
  if (strcmp(s, "enough") == 0) return count + 2U;
  if (strcmp(s, "short") == 0) {
    assert(count > 0U);
    return count - 1U;
  }
  fprintf(stderr, "unexpected capacity: %s\n", s);
  return 0U;
}

int main(int argc, char **argv)
{
  const char *path = argc > 1 ? argv[1] : "verification/pict/type_batch.tsv";
  FILE *fp = fopen(path, "r");
  if (!fp) {
    perror(path);
    return 1;
  }

  char line[256];
  if (!fgets(line, sizeof(line), fp)) {
    fclose(fp);
    fprintf(stderr, "empty PICT table: %s\n", path);
    return 1;
  }

  const uint64_t inputs[5] = {
    UINT64_C(0x000000000000000f),
    UINT64_C(0xf0f0f0f0f0f0f0f0),
    UINT64_C(0xffffffffffffffff),
    UINT64_C(0x123456789abcdef0),
    UINT64_C(0x8000000000000001)
  };
  const uint64_t guards[5] = {
    UINT64_C(0x0000000000000003),
    UINT64_C(0x00ff00ff00ff00ff),
    UINT64_C(0x5555555555555555),
    UINT64_C(0x0f0f0f0f0f0f0f0f),
    UINT64_C(0x0000000000000000)
  };
  const uint64_t sentinel[5] = {
    UINT64_C(0xdeadbeefcafebabe),
    UINT64_C(0x0102030405060708),
    UINT64_C(0x1122334455667788),
    UINT64_C(0xa5a5a5a5a5a5a5a5),
    UINT64_C(0xfeedface12345678)
  };

  unsigned rows = 0;
  while (fgets(line, sizeof(line), fp)) {
    char c_tok[32], i_tok[32], g_tok[32], o_tok[32];
    if (sscanf(line, "%31s %31s %31s %31s", c_tok, i_tok, g_tok, o_tok) != 4) {
      continue;
    }
    uint32_t count = parse_count(c_tok);
    uint32_t in_cap = parse_capacity(i_tok, count);
    uint32_t gd_cap = parse_capacity(g_tok, count);
    uint32_t out_cap = parse_capacity(o_tok, count);
    bool expect_ok = (count <= in_cap && count <= gd_cap && count <= out_cap);

    for (unsigned branch = 0; branch < 4; ++branch) {
      bool yes = (branch & 1U) != 0U;
      bool no = (branch & 2U) != 0U;
      uint64_t out[5];
      memcpy(out, sentinel, sizeof(out));
      bool ok = pulsec_check_join_batch(
        inputs, in_cap, guards, gd_cap, out, out_cap, count, yes, no
      );
      if (ok != expect_ok) {
        fprintf(stderr, "row %u mismatch: ok=%d expect=%d\n", rows, ok, expect_ok);
        fclose(fp);
        return 1;
      }
      for (uint32_t k = 0; k < 5; ++k) {
        uint64_t want = (expect_ok && k < count)
          ? expected_join(inputs[k], guards[k], yes, no)
          : sentinel[k];
        if (out[k] != want) {
          fprintf(stderr, "row %u branch %u slot %u mismatch\n", rows, branch, k);
          fclose(fp);
          return 1;
        }
      }
    }
    rows++;
  }
  fclose(fp);
  if (rows != 7U) {
    fprintf(stderr, "expected 7 PICT rows, ran %u\n", rows);
    return 1;
  }

  /* Verify NULL pointer handling at zero and non-zero counts. */
  uint64_t scratch[1] = { sentinel[0] };
  assert(pulsec_check_join_batch(NULL, 0U, NULL, 0U, NULL, 0U, 0U, true, true));
  assert(!pulsec_check_join_batch(NULL, 1U, guards, 1U, scratch, 1U, 1U, true, false));
  assert(!pulsec_check_join_batch(inputs, 1U, NULL, 1U, scratch, 1U, 1U, true, false));
  assert(!pulsec_check_join_batch(inputs, 1U, guards, 1U, NULL, 1U, 1U, true, false));
  assert(scratch[0] == sentinel[0]);
  /* Also verify exact-capacity boundary (count == size). */
  assert(pulsec_check_join_batch(inputs, 1U, guards, 1U, scratch, 1U, 1U, true, false));
  assert(scratch[0] == expected_join(inputs[0], guards[0], true, false));

  /* Verify pulsec_check_join_env_batch capacities, NULLs, and branch joins. */
  uint64_t env_out[3] = { sentinel[0], sentinel[1], sentinel[2] };
  assert(pulsec_check_join_env_batch(NULL, 0U, NULL, 0U, NULL, 0U, 0U, true, true));
  assert(!pulsec_check_join_env_batch(NULL, 1U, guards, 1U, env_out, 1U, 1U, true, true));
  assert(!pulsec_check_join_env_batch(inputs, 1U, NULL, 1U, env_out, 1U, 1U, true, true));
  assert(!pulsec_check_join_env_batch(inputs, 1U, guards, 1U, NULL, 1U, 1U, true, true));
  assert(!pulsec_check_join_env_batch(inputs, 1U, guards, 2U, env_out, 2U, 2U, true, true));
  assert(!pulsec_check_join_env_batch(inputs, 2U, guards, 1U, env_out, 2U, 2U, true, true));
  assert(!pulsec_check_join_env_batch(inputs, 2U, guards, 2U, env_out, 1U, 2U, true, true));
  assert(env_out[0] == sentinel[0] && env_out[1] == sentinel[1] && env_out[2] == sentinel[2]);
  assert(pulsec_check_join_env_batch(inputs, 2U, guards, 2U, env_out, 2U, 2U, true, true));
  assert(env_out[0] == (inputs[0] | guards[0]) && env_out[1] == (inputs[1] | guards[1]) && env_out[2] == sentinel[2]);
  assert(pulsec_check_join_env_batch(inputs, 2U, guards, 2U, env_out, 2U, 2U, true, false));
  assert(env_out[0] == inputs[0] && env_out[1] == inputs[1] && env_out[2] == sentinel[2]);
  assert(pulsec_check_join_env_batch(inputs, 2U, guards, 2U, env_out, 2U, 2U, false, false));
  assert(env_out[0] == 0U && env_out[1] == 0U && env_out[2] == sentinel[2]);

  /* Verify pulsec_check_widen_captured_batch capacities, NULLs, and widening. */
  const uint8_t flags[3] = { 1U, 0U, 1U };
  uint64_t widen_out[3] = { sentinel[0], sentinel[1], sentinel[2] };
  assert(pulsec_check_widen_captured_batch(NULL, 0U, NULL, 0U, NULL, 0U, NULL, 0U, 0U));
  assert(!pulsec_check_widen_captured_batch(NULL, 1U, guards, 1U, flags, 1U, widen_out, 1U, 1U));
  assert(!pulsec_check_widen_captured_batch(inputs, 1U, NULL, 1U, flags, 1U, widen_out, 1U, 1U));
  assert(!pulsec_check_widen_captured_batch(inputs, 1U, guards, 1U, NULL, 1U, widen_out, 1U, 1U));
  assert(!pulsec_check_widen_captured_batch(inputs, 1U, guards, 1U, flags, 1U, NULL, 1U, 1U));
  assert(!pulsec_check_widen_captured_batch(inputs, 1U, guards, 2U, flags, 2U, widen_out, 2U, 2U));
  assert(!pulsec_check_widen_captured_batch(inputs, 2U, guards, 1U, flags, 2U, widen_out, 2U, 2U));
  assert(!pulsec_check_widen_captured_batch(inputs, 2U, guards, 2U, flags, 1U, widen_out, 2U, 2U));
  assert(!pulsec_check_widen_captured_batch(inputs, 2U, guards, 2U, flags, 2U, widen_out, 1U, 2U));
  assert(widen_out[0] == sentinel[0] && widen_out[1] == sentinel[1] && widen_out[2] == sentinel[2]);
  assert(pulsec_check_widen_captured_batch(inputs, 2U, guards, 2U, flags, 2U, widen_out, 2U, 2U));
  assert(widen_out[0] == inputs[0] && widen_out[1] == guards[1] && widen_out[2] == sentinel[2]);

  printf("type_batch PICT test: %u rows x 4 branches + NULL/env/widen boundaries OK\n", rows);
  return 0;
}
