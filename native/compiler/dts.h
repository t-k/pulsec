#ifndef TMT_COMPILER_DTS_H
#define TMT_COMPILER_DTS_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct {
  char *data;   /* Heap-allocated UTF-8 `.d.ts` output (NUL-terminated); caller frees with free(). */
  size_t len;
  bool ok;      /* true on native success, false when caller should fall back to TypeScript. */
} tmt_dts_result_t;

/*
 * Single-pass, thread-safe C11+SIMD isolatedDeclarations `.d.ts` emitter.
 *
 * Precondition: `source[0..size)` is valid UTF-8.
 * Returns `ok = false` conservatively on any unsupported, ambiguous, or invalid construct
 * (e.g. `.tsx`, inference required, decorators, triple-slash directives, multiline block
 * comments in top-level statement terminators, template literal types, shadowed type
 * parameters, or referenced private declarations).
 */
tmt_dts_result_t tmt_emit_dts(const uint8_t *source, uint32_t size, bool is_tsx);

/*
 * Validates well-formed UTF-8 (Unicode Table 3-7) in linear time with an ASCII fast path.
 */
bool tmt_dts_valid_utf8(const uint8_t *source, size_t size);

#endif
