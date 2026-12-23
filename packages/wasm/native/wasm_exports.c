#include "analyzer.h"
#include "dts.h"
#include "fast-strip.h"
#include "minifier.h"
#include <stdlib.h>

extern int wasm_oom;
// Successful addresses are below 512 MiB, leaving negative i32 values for errors.
#define OOM ((void *)(intptr_t)-2)
#define INVALID ((void *)(intptr_t)-1)
#define RESULT(ptr) (wasm_oom ? OOM : ((ptr) ? (ptr) : INVALID))

typedef size_t PulsecLength;
static PulsecLength length;
PulsecLength wasm_length(void) { return length; }
uint32_t wasm_module_start;
char *wasm_strip(const uint8_t *s, size_t n, uint32_t flags) {
  wasm_module_start = UINT32_MAX;
  if (!n) {
    length = 0;
    return (char *)s;
  }
  // fast-strip can append a module marker after the original input.
  if (n > SIZE_MAX - 16u)
    return OOM;
  char *out = malloc(n + 16);
  if (!out)
    return OOM;
  bool edited = false;
  fs_lower_buf_t buf = {0};
  char *result = flags & 1 ? tmt_fast_strip_tsx(s, n, 0, true, out, &length, &edited, &buf)
                   : tmt_fast_strip_module_ex(s, n, 0, true, out, &length,
                                              &edited, &buf);
  return RESULT(result);
}
char *wasm_dts(const uint8_t *s, size_t n, uint32_t flags) {
  if (!n) {
    length = 0;
    return (char *)s;
  }
  tmt_dts_result_t r = tmt_emit_dts(s, n, flags & 1);
  length = r.len;
  return RESULT(r.ok ? r.data : NULL);
}
uint32_t *wasm_analyze(const uint8_t *s, size_t n, uint32_t flags) {
  static tmt_an_result_t r;
  tmt_an_result_init(&r);
  if (!tmt_analyze_module(s, n, flags & 5, &r))
    return wasm_oom ? OOM : INVALID;
  length = r.buf.count * TMT_AN_RECORD_WORDS * sizeof(uint32_t);
  return RESULT(r.buf.data);
}
uint8_t *wasm_minify(const uint8_t *s, size_t n, uint32_t flags) {
  tmt_min_buf_t out;
  tmt_min_buf_init(&out);
  tmt_minify_opts_t opts = {.flags = flags};
  if (!tmt_minify_js(s, n, &opts, &out))
    return wasm_oom ? OOM : INVALID;
  length = out.len;
  return wasm_oom ? OOM : out.data ? out.data : (uint8_t *)"";
}
