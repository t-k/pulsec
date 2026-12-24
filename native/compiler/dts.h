#ifndef TMT_COMPILER_DTS_H
#define TMT_COMPILER_DTS_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "pal.h"

typedef struct {
  char *data;   /* Heap-allocated UTF-8 `.d.ts` output (NUL-terminated); caller frees with free(). */
  size_t len;
  bool ok;      /* true on native success, false when caller should fall back to TypeScript. */
  bool ascii;   /* true when input (and output) is pure ASCII (enables fast latin1 string creation). */
  bool verified;/* true when every skipped initializer/body passed strict C11 grammar validation (no V8 check needed). */
  char *js;     /* An unverified `.tsx` file only: the JavaScript to check with V8, or NULL. Caller frees with free(). */
  size_t js_len;
} tmt_dts_result_t;

/*
 * Single-pass, thread-safe C11+SIMD isolatedDeclarations `.d.ts` emitter.
 *
 * Precondition: `source[0..size)` is valid UTF-8.
 * Returns `ok = false` conservatively on any unsupported, ambiguous, or invalid construct.
 */
tmt_dts_result_t tmt_emit_dts(const uint8_t *source, uint32_t size, bool is_tsx);

/*
 * Combined SIMD UTF-8 + ASCII + U+2028/U+2029 prescan.
 * Returns: 1 = valid UTF-8 and eligible for native emit (sets *is_ascii_out),
 *          0 = valid UTF-8 but contains U+2028/U+2029 (caller must fall back),
 *         -1 = invalid UTF-8 (caller must report INVALID_ENCODING).
 */
int tmt_dts_prescan_utf8(const uint8_t *source, size_t size, bool *is_ascii_out);

/*
 * Same as `tmt_emit_dts`, skipping the prescan when caller already verified UTF-8,
 * U+2028/U+2029 absence, and `is_ascii` via `tmt_dts_prescan_utf8`.
 */
tmt_dts_result_t tmt_emit_dts_prescanned(const uint8_t *source, uint32_t size, bool is_tsx, bool is_ascii);

/*
 * Same as `tmt_emit_dts_prescanned`, writing into caller-provided `stack_buf` when the output
 * fits in `stack_cap` bytes (eliminating heap allocation on small modules).
 * Caller must check `res.data != stack_buf` before calling `free(res.data)`.
 */
tmt_dts_result_t tmt_emit_dts_prescanned_into(
  const uint8_t *source, uint32_t size, bool is_tsx, bool is_ascii,
  char *stack_buf, size_t stack_cap
);

/*
 * Validates well-formed UTF-8 (Unicode Table 3-7) in linear time with an ASCII fast path.
 */
bool tmt_dts_valid_utf8(_array const uint8_t *text, size_t size)
  _requires(text._length == size)
  _ensures(size == 0U ==> return)
  _ensures((size == 1U && text[0] >= 0x80) ==> !return)
  _ensures(_forall(size_t k, k < size ==> text[k] < 0x80) ==> return);

#endif
