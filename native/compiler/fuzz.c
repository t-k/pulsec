/*
 * libFuzzer target for the handwritten emitter. The parser is verified, but lowering.c is not, so
 * this target runs every emitter entry under AddressSanitizer and UndefinedBehaviorSanitizer on an
 * exactly sized copy of the input. V8 is not linked: the stub accepts every module, which keeps the
 * JSX and passthrough routes reachable.
 */
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "pal.h"
#ifndef C2PULSE
#include "TmtPulseValidator.h"
#endif
#include "bundler.h"
#include "dts.h"
#include "fast-strip.h"
#include "lowering.h"
#include "source-map.h"

bool tmt_valid_javascript_module(const char *code, size_t length) {
  (void)code;
  (void)length;
  return true;
}

bool tmt_valid_javascript_module_latin1(const char *code, size_t length) {
  (void)code;
  (void)length;
  return true;
}

static inline bool fuzz_projection_byte_ok(uint8_t before, uint8_t after)
  _ensures(return == (before == after ||
    (before != 10 && before != 13 &&
      (after == 32 || after == 59 || after == 40 || after == 41 || after >= 128))))
{
  if (before == after) return true;
  if (before == '\n' || before == '\r') return false;
  return after == ' ' || after == ';' || after == '(' || after == ')' || after >= 0x80;
}

#ifndef C2PULSE
/* A projection of unchanged length may only blank bytes, add a separator or move a parenthesis. */
static void check_projection(const uint8_t *source, const char *code, size_t size) {
  for (size_t at = 0; at < size; at++) {
    const uint8_t before = source[at], after = (uint8_t)code[at];
    if (!fuzz_projection_byte_ok(before, after)) __builtin_trap();
  }
}

/* The mapping scan must stay inside both buffers for any output and the run log that came with it. */
static void check_mappings(const uint8_t *source, size_t size, const char *code, size_t length, const tmt_run_log *runs) {
  size_t written = 0;
  char *mappings = runs->failed ? NULL : runs->count ?
    tmt_run_mappings(source, size, (const uint8_t *)code, length, runs->items, runs->count, &written) :
    tmt_projection_mappings(source, (const uint8_t *)code, size, length, &written);
  /* Reading every byte lets the sanitizer see a length that exceeds the allocation. */
  for (size_t at = 0; mappings && at < written; at++) if (!mappings[at]) __builtin_trap();
  free(mappings);
}

int LLVMFuzzerTestOneInput(const uint8_t *data, size_t size) {
  if (size < 2 || size > 65537) return 0;
  const uint8_t flags = data[0];
  size--;
  /* An allocation of the exact size lets the sanitizer see any read past the source. */
  uint8_t *source = malloc(size);
  if (!source) return 0;
  memcpy(source, data + 1, size);
  const uint32_t width = (uint32_t)size;
  size_t length = 0;
  bool checked, complete, script;
  tmt_parameter_route property;
  const tmt_enum_hint hint = flags & 1 ? TMT_ENUMS_UNKNOWN : flags & 2 ? TMT_ENUMS_PRESENT : TMT_ENUMS_ABSENT;
  tmt_run_log runs = { 0 };
  char *code = tmt_emit_annotated_module(source, width, hint, flags & 4, flags & 8, &length, &checked, &complete, &script, &property, &runs);
  if (code && complete && length == size && !runs.count) check_projection(source, code, size);
  if (code && complete) check_mappings(source, size, code, length, &runs);
  free(code);
  const unsigned classic = flags & 64 ? 1 : 0;
  code = tmt_lower_runtime(source, width, flags & 16, flags & 32, classic, true, &length, &complete, &runs);
  if (code) check_mappings(source, size, code, length, &runs);
  free(code);
  code = tmt_lower_runtime(source, width, flags & 16, true, classic, false, &length, &complete, &runs);
  if (code) check_mappings(source, size, code, length, &runs);
  free(code);
  /* JSX kept as written. */
  code = tmt_lower_runtime(source, width, true, true, 2, true, &length, &complete, NULL);
  free(code);
  free(runs.items);
  (void)tmt_module_marker(source, width, flags & 128);
  (void)tmt_unbound_export(source, width);
  (void)tmt_plain_script(source, width);
  (void)tmt_leading_directive(source, width);
  (void)tmt_leading_triple_slash(source, width);

  /* Handwritten fast-strip routes (module, module_ex with lowering, TSX). */
  char *fs_buf = malloc(size + 32);
  if (fs_buf) {
    size_t fs_len = 0;
    bool fs_edited = false;
    char *fs_out = tmt_fast_strip_module(source, width, 0, flags & 1, fs_buf, &fs_len, &fs_edited);
    if (fs_out && fs_len == size && !(fs_len == 11 && memcmp(fs_out, "export {};\n", 11) == 0)) {
      check_projection(source, fs_out, size);
    }
    if (fs_out && size > 0 && size <= 1048576U && fs_len <= 1048576U) {
      TmtPulseValidator_tape vt = { 0 };
      vt.source = source;
      vt.size = width;
      /* Unpatched F* / Pulse Translation Validator oracle: if fast-strip accepts an input
       * in the certified subset, its output must never be rejected by the verified spec. */
      uint8_t dummy = 0;
      uint8_t *vout = fs_len ? (uint8_t *)fs_out : &dummy;
      if (TmtPulseValidator_validate_erased_module(vt, vout, (uint32_t)fs_len) == 2U) {
        __builtin_trap();
      }
    }

    fs_lower_buf_t lb = { .record_runs = (flags & 2) != 0 };
    fs_out = tmt_fast_strip_module_ex(source, width, 0, flags & 1, fs_buf, &fs_len, &fs_edited, &lb);
    if (fs_out && fs_len == size && !lb.data && !lb.type_only &&
        !(fs_len == 11 && memcmp(fs_out, "export {};\n", 11) == 0)) {
      check_projection(source, fs_out, size);
    }
    free(lb.data);
    free(lb.runs);

    fs_lower_buf_t lb_tsx = { .record_runs = (flags & 4) != 0 };
    fs_out = tmt_fast_strip_tsx(source, width, 0, (flags & 8) == 0, fs_buf, &fs_len, &fs_edited, &lb_tsx);
    if (fs_out && fs_len > 0) {
      /* Touch first and last byte so ASan catches out-of-bounds length. */
      volatile char touch = fs_out[0] ^ fs_out[fs_len - 1];
      (void)touch;
    }
    free(lb_tsx.data);
    free(lb_tsx.runs);
    free(fs_buf);
  }

  /* Handwritten isolatedDeclarations .d.ts emitter & UTF-8 validator. */
  if (tmt_dts_valid_utf8(source, size)) {
    tmt_dts_result_t dts = tmt_emit_dts(source, width, (flags & 8) != 0);
    if (dts.ok && dts.data) {
      if (dts.data[dts.len] != '\0') __builtin_trap();
    }
    free(dts.data);
    free(dts.js);
  }

  /* Native bundler (bundler-parse.c + bundler.c + minifier.c) on an in-memory virtual file. */
  {
    const char *vpath = (flags & 32) ? "/entry.json" : (flags & 16) ? "/entry.tsx" : "/entry.ts";
    const uint32_t vpath_len = (uint32_t)strlen(vpath);
    const char *entries[1] = { vpath };
    const tmt_bnd_vfile_t vfiles[1] = {{ .path = vpath, .path_len = vpath_len, .data = source, .data_len = width }};
    tmt_bnd_options_t bopts = { 0 };
    bopts.entries = entries;
    bopts.entry_count = 1U;
    bopts.cwd = "/";
    bopts.vfiles = vfiles;
    bopts.vfile_count = 1U;
    bopts.format = (flags & 64) ? TMT_BND_FMT_CJS : TMT_BND_FMT_ESM;
    bopts.flags = TMT_BND_OPT_TREESHAKE | ((flags & 128) ? TMT_BND_OPT_MINIFY : 0U);
    bopts.concurrency = 1U;
    bopts.jsx_mode = (flags & 1) ? TMT_BND_JSX_CLASSIC : TMT_BND_JSX_AUTOMATIC;
    tmt_bnd_result_t bres;
    tmt_bnd_result_init(&bres);
    (void)tmt_bundle_run(&bopts, &bres);
    tmt_bnd_result_free(&bres);
  }

  free(source);
  return 0;
}
#endif
