#ifndef TMT_COMPILER_DTS_H
#define TMT_COMPILER_DTS_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct {
  char *data;   /* Heap-allocated UTF-8 `.d.ts` output (NUL-terminated); caller frees with free(). */
  size_t len;
  bool ok;      /* true on native success, false when caller should fall back to TypeScript. */
  bool ascii;   /* true when input (and output) is pure ASCII (enables fast latin1 string creation). */
  bool verified;/* true when every skipped initializer/body passed strict C11 grammar validation (no V8 check needed). */
} tmt_dts_result_t;

/*
 * Single-pass, thread-safe C11+SIMD isolatedDeclarations `.d.ts` emitter.
 *
 * Precondition: `source[0..size)` is valid UTF-8.
 * Returns `ok = false` conservatively on any unsupported, ambiguous, or invalid construct.
 */
tmt_dts_result_t tmt_emit_dts(const uint8_t *source, uint32_t size, bool is_tsx);

/*
 * Validates well-formed UTF-8 (Unicode Table 3-7) in linear time with an ASCII fast path.
 */
bool tmt_dts_valid_utf8(const uint8_t *source, size_t size);

#endif
