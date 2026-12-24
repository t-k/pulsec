#ifdef C2PULSE
#include "pal.h"
#include "utf8.h"
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct TmtGrammar_span_s {
  uint32_t first;
  uint32_t last;
} TmtGrammar_span;
#else
#include <node_api.h>
#ifdef TMT_V8_VALIDATOR
#include <node_version.h>
#endif
#include <stdlib.h>
#include <string.h>
#if defined(__aarch64__) || defined(_M_ARM64)
#include <arm_neon.h>
#elif defined(__x86_64__) && defined(__SSE2__)
#include <emmintrin.h>
#endif
#ifndef _WIN32
#include <pthread.h>
#endif

#include "Custard.h"
#ifndef TMT_DIRECT
#include "TmtPulseValidator.h"
#include "analyzer.h"
#include "minifier.h"
#include "css.h"
#include "bundler.h"
#include "dts.h"
#include "dts-batch.h"
#endif
#include "fast-strip.h"
#include "lowering.h"
#include "source-map.h"
#include "utf8.h"

#ifndef _requires
#define _array
#define _requires(...)
#define _ensures(...)
#define _invariant(...)
#define _decreases(...)
#define _old(x) (x)
#define _forall(...) 1
#define _live(x) 1
#endif

#define NAPI(call) do { if ((call) != napi_ok) goto error; } while (0)
#endif
enum { source_limit = 1048576, binding_capacity = 6975 };

static bool ordered(TmtGrammar_span span, uint32_t size, uint32_t *previous)
  _ensures(return ==> (span.first <= span.last && span.last <= size))
  _ensures(return ==> (span.first == span.last ? *previous == _old(*previous) : (span.first >= _old(*previous) && *previous == span.last)))
  _ensures(!return ==> *previous == _old(*previous))
  _ensures(_old(*previous) <= *previous)
{
  if (span.first == span.last) return span.last <= size;
  if (span.first < *previous || span.first > span.last || span.last > size) return false;
  *previous = span.last;
  return true;
}

static uint32_t addon_binding_hash_slot(_array const uint8_t *source, uint32_t first, uint32_t last, uint32_t cap)
  _requires(first <= last && last <= source._length && cap >= 1U)
  _ensures(return < cap)
{
  uint32_t hash = 2166136261U;
  for (uint32_t at = first; at < last; at++)
    _invariant(_live(at) && _live(hash))
    _invariant(at >= first && at <= last)
    _decreases(last - at)
  {
    hash = (hash ^ (uint32_t)source[at]) * 16777619U;
  }
  return hash % cap;
}

#ifndef C2PULSE
static bool blank_edits(uint8_t *output, uint32_t size, TmtPulseCompiler_edit_plan plan) {
  return TmtPulseCompiler_blank_range(output, size, plan.binding.first, plan.binding.last) &&
    TmtPulseCompiler_blank_range(output, size, plan.parameter.first, plan.parameter.last) &&
    TmtPulseCompiler_blank_range(output, size, plan.result_type.first, plan.result_type.last);
}

enum { declaration_limit = 512, declaration_slots = 1024 };

static bool new_binding(const uint8_t *source, TmtGrammar_span name, TmtGrammar_span *seen) {
  unsigned slot = addon_binding_hash_slot(source, name.first, name.last, declaration_slots);
  const uint32_t size = name.last - name.first;
  while (seen[slot].last) {
    const TmtGrammar_span entry = seen[slot];
    if (entry.last - entry.first == size && !memcmp(source + entry.first, source + name.first, size)) return false;
    slot = (slot + 1) % declaration_slots;
  }
  seen[slot] = name;
  return true;
}

static bool blank_declarations(TmtPulseMemory_tape input, uint8_t *output, TmtPulseCompiler_edit_plan plan) {
  TmtGrammar_span seen[declaration_slots] = {0};
  uint32_t start = 0;
  for (unsigned count = 0; count < declaration_limit; count++) {
    uint32_t previous = start;
    if (!plan.valid || plan.stop <= start || plan.stop > input.size ||
        plan.name_span.first < start || plan.name_span.first >= plan.name_span.last ||
        plan.name_span.last > plan.stop ||
        !ordered(plan.binding, plan.stop, &previous) ||
        !ordered(plan.parameter, plan.stop, &previous) ||
        !ordered(plan.result_type, plan.stop, &previous) ||
        !new_binding(input.source, plan.name_span, seen) || !blank_edits(output, input.size, plan)) return false;
    if (plan.stop == input.size) return true;
    start = plan.stop;
    plan = TmtPulseCompiler_read_plan(input, start);
  }
  return false;
}

#endif /* !C2PULSE */
#ifndef TMT_DIRECT
#ifndef C2PULSE
/* The restricted export plan. Returns false when the plan declines, and sets failed on allocation failure. */
static bool direct_plan(uint8_t *source, size_t size, uint8_t **output, bool *failed) {
  *output = NULL;
  *failed = false;
  if (size > source_limit) return false;
  const uint32_t width = (uint32_t)size;
  const TmtPulseMemory_tape input = { .source = source, .size = width };
  const TmtPulseCompiler_edit_plan plan = TmtPulseCompiler_read_plan(input, 0);
  uint32_t previous = 0;
  const TmtGrammar_span edits[] = { plan.binding, plan.parameter, plan.result_type };
  if (plan.valid && plan.stop == width && ordered(edits[0], width, &previous) &&
      ordered(edits[1], width, &previous) && ordered(edits[2], width, &previous)) {
    if (previous != 0) {
      *output = malloc(size);
      if (!*output) return !(*failed = true);
      memcpy(*output, source, size);
      if (!blank_edits(*output, width, plan)) return !(*failed = true);
    }
    return true;
  }
  if (plan.valid && plan.stop < width) {
    *output = malloc(size);
    if (!*output) return !(*failed = true);
    memcpy(*output, source, size);
    if (blank_declarations(input, *output, plan)) return true;
    free(*output);
    *output = NULL;
  }
  return false;
}

#endif /* !C2PULSE */
static bool contains_comment_marker(_array const uint8_t *source, uint32_t size)
  _requires(size <= source._length)
  _ensures(!return ==> _forall(uint32_t k, (size > 1U && k < size - 1U) ==> !(source[k] == 47 && (source[k + 1U] == 47 || source[k + 1U] == 42))))
{
  const uint32_t limit = size > 1U ? size - 1U : 0U;
  uint32_t index = 0U;
  while (index < limit)
    _invariant(_live(index) && index <= limit && size <= source._length && (size > 1U ? limit == size - 1U : limit == 0U))
    _invariant(_forall(uint32_t k, k < index ==> !(source[k] == 47 && (source[k + 1U] == 47 || source[k + 1U] == 42))))
    _decreases(limit - index)
  {
    if (source[index] == '/' && (source[index + 1U] == '/' || source[index + 1U] == '*')) return true;
    index++;
  }
  return false;
}
#ifndef C2PULSE

static uint8_t *copy_type_only_trivia(TmtPulseMemory_tape input, bool esm, size_t *length) {
  enum { capacity = 512 };
  TmtGrammar_candidate spans[capacity];
  uint8_t marks[capacity] = {0};
  input.capture_jsx = true;
  input.output = spans;
  input.capacity = capacity;
  input.marks = marks;
  const TmtPulseParser_parser_state parsed = TmtPulseCompiler_type_only_module(input);
  if (parsed.status != 0 || parsed.count > capacity) return NULL;
  const char suffix[] = "\nexport {};\n";
  uint8_t *code = malloc((size_t)input.size + sizeof(suffix));
  if (!code) return NULL;
  uint32_t previous = 0;
  size_t written = 0;
  for (uint32_t index = 0; index < parsed.count; index++) {
    const TmtGrammar_span span = spans[index].left;
    if (spans[index].original != 6 || span.first < previous || span.first >= span.last || span.last > input.size) {
      free(code);
      return NULL;
    }
    const uint32_t gap = span.first - previous;
    memcpy(code + written, input.source + previous, gap);
    written += gap;
    previous = span.last;
  }
  memcpy(code + written, input.source + previous, input.size - previous);
  written += input.size - previous;
  if (esm) {
    memcpy(code + written, suffix, sizeof(suffix) - 1);
    written += sizeof(suffix) - 1;
  }
  *length = written;
  return code;
}

typedef struct dts_batch_async_s dts_batch_async_t;

typedef struct {
  uint8_t *utf8_buf;
  size_t utf8_cap;
  uint8_t *batch_arena;
  size_t batch_arena_cap;
  uint8_t *async_arena;
  size_t async_arena_cap;
  tmt_run *runs_buf;
  size_t runs_cap;
#ifndef _WIN32
  napi_env env;
  napi_threadsafe_function dts_async_tsfn;
  uint32_t dts_async_inflight;
  bool dts_async_tsfn_initializing;
  bool dts_async_tsfn_disabled;
  bool dts_gate_inited;
  bool dts_gate_closing;
  uint32_t dts_gate_in_pool;
  pthread_mutex_t dts_gate_mu;
  pthread_cond_t dts_gate_cv;
  dts_batch_async_t *dts_async_active_head;
#endif
  void *workspace;
} addon_state;

static uint8_t *type_only_module(void *ws, uint8_t *source, uint32_t size, bool esm, size_t *length) {
  /* Only entries that the parser has written are read, so the table is not cleared. */
  TmtPulseMemory_binding_name *bindings = ws ? (TmtPulseMemory_binding_name *)tmt_workspace_bindings(ws) : NULL;
  TmtPulseMemory_binding_name stack_bindings[binding_capacity];
  if (!bindings) bindings = stack_bindings;
  TmtGrammar_candidate output;
  uint8_t mark;
  const TmtPulseMemory_tape input = {
    .source = source, .size = size, .output = &output, .bindings = bindings, .marks = &mark,
  };
  if (TmtPulseCompiler_type_only_module(input).status != 0) return NULL;
  if ((size >= 2 && source[0] == '#' && source[1] == '!') || contains_comment_marker(source, size)) {
    return copy_type_only_trivia(input, esm, length);
  }
  const char marker[] = "export {};\n";
  uint8_t *code = malloc(sizeof(marker));
  if (!code) return NULL;
  memcpy(code, marker, sizeof(marker));
  *length = esm ? sizeof(marker) - 1 : 0;
  return code;
}

static napi_value erase_type_module(napi_env env, napi_callback_info info) {
  napi_value args[2], result;
  size_t argc = 2, size, length;
  bool esm;
  void *source;
  uint8_t *output = NULL;
  NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
  if (argc != 2) goto error;
  NAPI(napi_get_buffer_info(env, args[0], &source, &size));
  NAPI(napi_get_value_bool(env, args[1], &esm));
  if (size <= source_limit) output = type_only_module(NULL, source, (uint32_t)size, esm, &length);
  if (output) {
    NAPI(napi_create_string_utf8(env, (char *)output, length, &result));
    free(output);
  } else {
    NAPI(napi_get_null(env, &result));
  }
  return result;
error:
  free(output);
  napi_throw_type_error(env, NULL, "Expected a source buffer and an ESM flag");
  return NULL;
}

#endif /* !C2PULSE */
#endif /* !TMT_DIRECT */

#ifndef C2PULSE
static bool unshared_buffer(napi_env env, napi_value value) {
  napi_value backing;
  bool ordinary;
  return napi_get_typedarray_info(env, value, NULL, NULL, NULL, &backing, NULL) == napi_ok &&
    napi_is_arraybuffer(env, backing, &ordinary) == napi_ok && ordinary;
}
#endif

#if defined(TMT_DIRECT) || defined(C2PULSE)
static bool ascii_buffer(_array const uint8_t *source, size_t size)
  _requires(size <= source._length)
  _ensures(return ==> _forall(size_t k, k < size ==> source[k] < 128))
{
#ifndef TMT_SCALAR_SCANS
  while (size >= 8) {
    uint64_t word;
    memcpy(&word, source, sizeof(word));
    if (word & UINT64_C(0x8080808080808080)) return false;
    source += 8;
    size -= 8;
  }
  while (size) {
    if (*source++ >= 128) return false;
    size--;
  }
  return true;
#else
  size_t i = 0;
  while (i < size)
    _invariant(_live(i) && i <= size && size <= source._length)
    _invariant(_forall(size_t k, k < i ==> source[k] < 128))
    _decreases(size - i)
  {
    if (source[i] >= 128) return false;
    i++;
  }
  return true;
#endif
}
#endif

#if defined(TMT_DIRECT) && !defined(C2PULSE)

static napi_value compile_direct(napi_env env, napi_callback_info info, bool ascii_export) {
  napi_value arg, result;
  size_t argc = 1, size;
  void *source;
  uint8_t *output = NULL;
  NAPI(napi_get_cb_info(env, info, &argc, &arg, NULL, NULL));
  if (argc != 1) goto error;
  NAPI(napi_get_buffer_info(env, arg, &source, &size));
  if (ascii_export && (!size || !unshared_buffer(env, arg) || ((const uint8_t *)source)[0] != 'e')) {
    NAPI(napi_get_undefined(env, &result));
    return result;
  }
  if (size <= source_limit) {
    const uint32_t width = (uint32_t)size;
    const TmtPulseMemory_tape input = { .source = source, .size = width };
    const TmtPulseCompiler_edit_plan plan = TmtPulseCompiler_read_plan(input, 0);
    /* Validate encoding only when the direct plan would publish source bytes. */
    if (ascii_export && plan.valid && !ascii_buffer(source, size)) {
      NAPI(napi_get_undefined(env, &result));
      return result;
    }
    uint32_t previous = 0;
    const TmtGrammar_span edits[] = { plan.binding, plan.parameter, plan.result_type };
    if (plan.valid && plan.stop == width && ordered(edits[0], width, &previous) &&
        ordered(edits[1], width, &previous) && ordered(edits[2], width, &previous)) {
      if (previous != 0) {
        output = malloc(size);
        if (!output) goto error;
        memcpy(output, source, size);
        if (!blank_edits(output, width, plan)) goto error;
      }
      NAPI(napi_create_string_utf8(env, output ? (char *)output : (char *)source, size, &result));
      free(output);
      return result;
    }
    if (plan.valid && plan.stop < width) {
      output = malloc(size);
      if (!output) goto error;
      memcpy(output, source, size);
      const bool valid = blank_declarations(input, output, plan);
      if (valid) NAPI(napi_create_string_utf8(env, (char *)output, size, &result));
      free(output);
      output = NULL;
      if (valid) return result;
    }
  }
  NAPI(napi_get_null(env, &result));
  return result;
error:
  free(output);
  napi_throw_error(env, NULL, "Native compilation arguments or allocation failed");
  return NULL;
}
static napi_value compile_source(napi_env env, napi_callback_info info) {
  return compile_direct(env, info, false);
}

static napi_value compile_ascii_export(napi_env env, napi_callback_info info) {
  return compile_direct(env, info, true);
}
#endif

/* Length of the leading ASCII run, tested 32 bytes at a time. */
static size_t ascii_prefix(_array const uint8_t *text, size_t size)
  _requires(size <= text._length)
  _ensures(return <= size)
  _ensures(_forall(size_t k, k < return ==> text[k] < 128))
  _ensures(return < size ==> text[return] >= 128)
{
  size_t at = 0;
#ifndef TMT_SCALAR_SCANS
  for (; size - at >= 32; at += 32) {
    uint64_t words[4];
    memcpy(words, text + at, sizeof(words));
    if ((words[0] | words[1] | words[2] | words[3]) & UINT64_C(0x8080808080808080)) break;
  }
#endif
  while (at < size && text[at] < 0x80)
    _invariant(_live(at) && at <= size && size <= text._length)
    _invariant(_forall(size_t k, k < at ==> text[k] < 128))
    _decreases(size - at)
  {
    at++;
  }
  return at;
}

static bool ascii_text(_array const uint8_t *text, size_t size)
  _requires(size <= text._length)
  _ensures(return ==> _forall(size_t k, k < size ==> text[k] < 128))
{
  return ascii_prefix(text, size) == size;
}

static inline uint32_t utf8_decode4(uint8_t b0, uint8_t b1, uint8_t b2, uint8_t b3)
  _ensures(return <= 2097151U)
{
  return ((uint32_t)(b0 % 8U) * 262144U) +
         ((uint32_t)(b1 % 64U) * 4096U) +
         ((uint32_t)(b2 % 64U) * 64U) +
         (uint32_t)(b3 % 64U);
}

/*
 * Widens well-formed UTF-8 whose ASCII runs dominate. Returns true and stores the number of
 * UTF-16 code units in `*out_units`, or returns false for a sequence this decoder does not accept.
 */
static bool widen_utf8(_array const uint8_t *text, size_t size, _array uint16_t *wide, size_t *out_units)
  _requires(text._length == size && size <= wide._length)
  _ensures(wide._length == _old(wide._length))
  _ensures(return ==> *out_units <= size)
{
  size_t at = 0, units = 0;
  while (at < size)
    _invariant(_live(at) && _live(units) && units <= at && at <= size && text._length == size && size <= wide._length && wide._length == _old(wide._length))
    _decreases(size - at)
  {
#ifndef TMT_SCALAR_SCANS
    const size_t run = ascii_prefix(text + at, size - at);
    for (size_t index = 0; index < run; index++) wide[units + index] = text[at + index];
    at += run;
    units += run;
    if (at == size) break;
#endif
    const size_t step = tmt_utf8_step(text, size, at);
    if (step == 0) return false;
    if (step == 1)
      _ensures(units <= at + step && wide._length == _old(wide._length) && text._length == size)
    {
      wide[units] = (uint16_t)text[at];
      units++;
    } else if (step == 2) {
      wide[units] = (uint16_t)(((uint32_t)(text[at] % 32U) * 64U) + (uint32_t)(text[at + 1] % 64U));
      units++;
    } else if (step == 3) {
      wide[units] = (uint16_t)(((uint32_t)(text[at] % 16U) * 4096U) +
                               ((uint32_t)(text[at + 1] % 64U) * 64U) +
                               (uint32_t)(text[at + 2] % 64U));
      units++;
    } else if (step == 4) {
      const uint32_t scalar = utf8_decode4(text[at], text[at + 1], text[at + 2], text[at + 3]);
      const uint32_t adj = scalar - 65536U;
      wide[units] = (uint16_t)(55296U + (adj / 1024U));
      units++;
      wide[units] = (uint16_t)(56320U + (adj % 1024U));
      units++;
    } else {
      return false;
    }
    at += step;
  }
  *out_units = units;
  return true;
}

#ifndef C2PULSE
/* ASCII output needs no UTF-8 decoding, and other output is widened here in one pass. */
static napi_status create_source_string(napi_env env, const char *text, size_t size, napi_value *result) {
  if (ascii_text((const uint8_t *)text, size)) return napi_create_string_latin1(env, text, size, result);
  uint16_t *wide = malloc(size * sizeof(*wide));
  size_t units = 0;
  const bool widened = wide && widen_utf8((const uint8_t *)text, size, wide, &units);
  const napi_status created = !widened ? napi_create_string_utf8(env, text, size, result) :
    napi_create_string_utf16(env, (const char16_t *)wide, units, result);
  free(wide);
  return created;
}

#ifndef TMT_DIRECT
static napi_status create_mapped_result(napi_env, const uint8_t *, size_t, const char *, size_t,
  const tmt_run_log *, bool, napi_value *);
#endif

static napi_value lower_source(napi_env env, napi_callback_info info) {
  napi_value args[6], result;
  size_t argc = 6, size, length;
  tmt_run_log runs = {0};
  bool mapped = false;
  bool jsx, typescript, mixed, complete;
  /* false or 0 for the automatic runtime, true or 1 for the classic factory, 2 to keep JSX as written, 3 for Solid DOM. */
  uint32_t classic;
  napi_value mode;
  void *source;
  char *output = NULL;
  NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
  if (argc < 5) goto error;
#ifndef TMT_DIRECT
  if (argc == 6) NAPI(napi_get_value_bool(env, args[5], &mapped));
#endif
  NAPI(napi_get_buffer_info(env, args[0], &source, &size));
  NAPI(napi_get_value_bool(env, args[1], &jsx));
  NAPI(napi_get_value_bool(env, args[2], &typescript));
  NAPI(napi_coerce_to_number(env, args[3], &mode));
  NAPI(napi_get_value_uint32(env, mode, &classic));
  NAPI(napi_get_value_bool(env, args[4], &mixed));
  if (size <= source_limit) output = tmt_lower_runtime(source, (uint32_t)size, jsx, typescript, classic, mixed, &length, &complete, mapped ? &runs : NULL);
#ifndef TMT_DIRECT
  if (output && mapped && complete) {
    NAPI(create_mapped_result(env, source, size, output, length, &runs, ascii_text(source, size), &result));
    free(runs.items);
    free(output);
    return result;
  }
#endif
  free(runs.items);
  runs.items = NULL;
  if (output) {
    NAPI(create_source_string(env, output, length, &result));
    if (complete) {
      napi_value code = result;
      NAPI(napi_create_object(env, &result));
      NAPI(napi_set_named_property(env, result, "code", code));
    }
    free(output);
  } else {
    NAPI(napi_get_null(env, &result));
  }
  return result;
error:
  free(runs.items);
  free(output);
  napi_throw_error(env, NULL, "Native runtime lowering arguments or allocation failed");
  return NULL;
}

#endif /* !C2PULSE */
#ifndef TMT_DIRECT
#ifndef C2PULSE
static napi_value emit_annotated_module(napi_env env, napi_callback_info info) {
  napi_value args[4], result;
  size_t argc = 4, size, length;
  bool enums = false, esm, allow_script = false, checked = false, complete = false, script = false;
  napi_valuetype hint;
  tmt_parameter_route property = TMT_PARAMETER_NONE;
  void *source;
  char *output = NULL;
  NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
  if (argc != 3 && argc != 4) goto error;
  NAPI(napi_get_buffer_info(env, args[0], &source, &size));
  /* An undefined hint lets the emitter look for the word only where the route depends on it. */
  NAPI(napi_typeof(env, args[1], &hint));
  if (hint != napi_undefined) NAPI(napi_get_value_bool(env, args[1], &enums));
  NAPI(napi_get_value_bool(env, args[2], &esm));
  if (argc == 4) NAPI(napi_get_value_bool(env, args[3], &allow_script));
  if (size <= source_limit) {
    output = tmt_emit_annotated_module(source, (uint32_t)size,
      hint == napi_undefined ? TMT_ENUMS_UNKNOWN : enums ? TMT_ENUMS_PRESENT : TMT_ENUMS_ABSENT, esm, allow_script,
      &length, &checked, &complete, &script, &property, NULL);
  }
  if (output) {
    NAPI(create_source_string(env, output, length, &result));
    if (!complete || script) {
      napi_value code = result;
      NAPI(napi_create_object(env, &result));
      NAPI(napi_set_named_property(env, result, script ? "script" : "code", code));
    }
    free(output);
  } else if (property != TMT_PARAMETER_NONE) {
    napi_value value;
    NAPI(napi_create_object(env, &result));
    NAPI(napi_get_boolean(env, true, &value));
    const char *key = property == TMT_PARAMETER_REFERENCE ? "reference" : "parameterProperty";
    NAPI(napi_set_named_property(env, result, key, value));
  } else if (checked) {
    NAPI(napi_get_boolean(env, true, &result));
  } else {
    NAPI(napi_get_null(env, &result));
  }
  return result;
error:
  free(output);
  napi_throw_type_error(env, NULL, "Expected a source buffer");
  return NULL;
}

static napi_value module_marker(napi_env env, napi_callback_info info) {
  napi_value args[2], result;
  size_t argc = 2, size;
  bool validate;
  void *source, *raw_state = NULL;
  NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
  if (argc != 2) goto error;
  NAPI(napi_get_buffer_info(env, args[0], &source, &size));
  NAPI(napi_get_value_bool(env, args[1], &validate));
  napi_get_instance_data(env, &raw_state);
  addon_state *state = raw_state;
  const bool accepted = size && size <= source_limit && tmt_module_marker_ws(state ? state->workspace : NULL, source, (uint32_t)size, validate);
  NAPI(napi_get_boolean(env, accepted, &result));
  return result;
error:
  napi_throw_type_error(env, NULL, "Expected a source buffer and validation flag");
  return NULL;
}

/* legacyDecoratorRecords(source, all, jsx): a Uint32Array of five numbers per record, or null. */
/* moduleRecords(source): the same for a module, every record with the references and the statement starts. */
static napi_value module_records(napi_env env, napi_callback_info info) {
  napi_value args[1], result, buffer;
  size_t argc = 1, size;
  void *source, *data;
  uint32_t count = 0;
  NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
  if (argc != 1) goto error;
  NAPI(napi_get_buffer_info(env, args[0], &source, &size));
  uint32_t *records = size && size <= source_limit ? tmt_legacy_decorator_records(source, (uint32_t)size, 2, false, &count) : NULL;
  if (!records) {
    NAPI(napi_get_null(env, &result));
    return result;
  }
  const size_t bytes = (size_t)count * 5 * sizeof(*records);
  if (napi_create_arraybuffer(env, bytes, &data, &buffer) != napi_ok) {
    free(records);
    return NULL;
  }
  memcpy(data, records, bytes);
  free(records);
  NAPI(napi_create_typedarray(env, napi_uint32_array, (size_t)count * 5, buffer, 0, &result));
  return result;
error:
  napi_throw_type_error(env, NULL, "Expected a source buffer");
  return NULL;
}

static napi_value legacy_decorator_records(napi_env env, napi_callback_info info) {
  napi_value args[3], result, buffer;
  size_t argc = 3, size;
  void *source, *data;
  uint32_t count = 0;
  bool all = false, jsx = false;
  NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
  if (argc < 1 || argc > 3) goto error;
  NAPI(napi_get_buffer_info(env, args[0], &source, &size));
  if (argc >= 2) NAPI(napi_get_value_bool(env, args[1], &all));
  if (argc == 3) NAPI(napi_get_value_bool(env, args[2], &jsx));
  uint32_t *records = size && size <= source_limit ? tmt_legacy_decorator_records(source, (uint32_t)size, all, jsx, &count) : NULL;
  if (!records) {
    NAPI(napi_get_null(env, &result));
    return result;
  }
  if (napi_create_arraybuffer(env, (size_t)count * 5 * sizeof(uint32_t), &data, &buffer) != napi_ok) {
    free(records);
    return NULL;
  }
  if (count) memcpy(data, records, (size_t)count * 5 * sizeof(uint32_t));
  free(records);
  NAPI(napi_create_typedarray(env, napi_uint32_array, (size_t)count * 5, buffer, 0, &result));
  return result;
error:
  napi_throw_type_error(env, NULL, "Expected a source buffer");
  return NULL;
}

static napi_value unbound_export(napi_env env, napi_callback_info info) {
  napi_value arg, result;
  size_t argc = 1, size;
  void *source, *raw_state = NULL;
  NAPI(napi_get_cb_info(env, info, &argc, &arg, NULL, NULL));
  if (argc != 1) goto error;
  NAPI(napi_get_buffer_info(env, arg, &source, &size));
  napi_get_instance_data(env, &raw_state);
  addon_state *state = raw_state;
  const bool accepted = size && size <= source_limit && tmt_unbound_export_ws(state ? state->workspace : NULL, source, (uint32_t)size);
  NAPI(napi_get_boolean(env, accepted, &result));
  return result;
error:
  napi_throw_type_error(env, NULL, "Expected a source buffer");
  return NULL;
}

static napi_value plain_script(napi_env env, napi_callback_info info) {
  napi_value arg, result;
  size_t argc = 1, size;
  void *source;
  NAPI(napi_get_cb_info(env, info, &argc, &arg, NULL, NULL));
  if (argc != 1) goto error;
  NAPI(napi_get_buffer_info(env, arg, &source, &size));
  const bool accepted = size && size <= source_limit && tmt_plain_script(source, (uint32_t)size);
  NAPI(napi_get_boolean(env, accepted, &result));
  return result;
error:
  napi_throw_type_error(env, NULL, "Expected a source buffer");
  return NULL;
}

#ifdef TMT_V8_VALIDATOR
static napi_value valid_module(napi_env env, napi_callback_info info) {
  napi_value arg, result;
  size_t argc = 1, size;
  void *source;
  NAPI(napi_get_cb_info(env, info, &argc, &arg, NULL, NULL));
  if (argc != 1) goto error;
  NAPI(napi_get_buffer_info(env, arg, &source, &size));
  const bool accepted = tmt_valid_module_source(size ? source : "", size);
  NAPI(napi_get_boolean(env, accepted, &result));
  return result;
error:
  napi_throw_type_error(env, NULL, "Expected a source buffer");
  return NULL;
}
#endif

#endif /* !C2PULSE */
/* Well-formed UTF-8 as defined by the Unicode standard, table 3-7. */
static bool valid_utf8(_array const uint8_t *text, size_t size)
  _requires(text._length == size)
  _ensures(size == 0 ==> return)
  _ensures((size == 1 && text[0] >= 0x80) ==> !return)
  _ensures(_forall(size_t k, k < size ==> text[k] < 0x80) ==> return)
{
  size_t at = 0;
  while (at < size)
    _invariant(_live(at) && at <= size && text._length == size)
    _invariant((size == 1 && text[0] >= 0x80) ==> at == 0)
    _decreases(size - at)
  {
#ifndef TMT_SCALAR_SCANS
    if (text[at] < 0x80) {
      at += ascii_prefix(text + at, size - at);
      continue;
    }
#endif
    const size_t step = tmt_utf8_step(text, size, at);
    if (step == 0) return false;
    at += step;
  }
  return true;
}

/*
 * The helper names start with _tmt, and a source that holds that text is declined. A unicode escape could spell
 * such a name without the text: \u005f, \u0074 and \u006d are its letters, and the braced form can pad them.
 * Other escapes, as in 'Loading\u2026', cannot.
 */
static bool spells_helper_letter(_array const uint8_t *text, size_t size)
  _requires(size <= text._length)
  _ensures(size < 3 ==> !return)
{
  if (size < 3) return false;
  const size_t limit = size - 2;
  size_t at = 0;
  while (at < limit)
    _invariant(_live(at) && at <= limit && limit == size - 2 && size >= 3 && size <= text._length)
    _decreases(limit - at)
  {
#ifndef TMT_SCALAR_SCANS
    /* Backslashes are rare, so the search for the next one does the work. */
    const uint8_t *found = memchr(text + at, '\\', limit - at);
    if (!found) return false;
    at = (size_t)(found - text);
#else
    if (text[at] != '\\') {
      at++;
      continue;
    }
#endif
    if (text[at + 1] != 'u') {
      at++;
      continue;
    }
    if (text[at + 2] == '{') return true;
    if (size - at < 6 || text[at + 2] != '0' || text[at + 3] != '0') {
      at++;
      continue;
    }
    const uint8_t high = text[at + 4], low = text[at + 5] | 0x20;
    if ((high == '5' && low == 'f') || (high == '7' && low == '4') || (high == '6' && low == 'd')) return true;
    at++;
  }
  return false;
}

static bool addon_contains_ascii_ci(_array const uint8_t *text, size_t size, _array const uint8_t *needle, size_t width, bool fold)
  _requires(size <= text._length && width > 0 && width <= needle._length)
  _ensures(size < width ==> !return)
  _ensures(return ==> size >= width)
{
  if (size < width) return false;
  const size_t limit = size - width + 1;
  size_t at = 0;
  while (at < limit)
    _invariant(_live(at) && at <= limit && limit == size - width + 1 && size >= width && size <= text._length && width > 0 && width <= needle._length)
    _decreases(limit - at)
  {
#ifndef TMT_SCALAR_SCANS
    const uint8_t *found = memchr(text + at, needle[0], limit - at);
    if (!found) return false;
    at = (size_t)(found - text);
#else
    if (text[at] != needle[0]) {
      at++;
      continue;
    }
#endif
    size_t match = 1;
    while (match < width)
      _invariant(_live(match) && match >= 1 && match <= width && at < limit && limit == size - width + 1 && size <= text._length && width <= needle._length)
      _decreases(width - match)
    {
      const uint8_t ch = fold ? (uint8_t)(text[at + match] | 0x20U) : text[at + match];
      if (ch != needle[match]) break;
      match++;
    }
    if (match == width) return true;
    at++;
  }
  return false;
}
#ifndef C2PULSE

static bool contains(const uint8_t *text, size_t size, const char *needle, bool fold) {
  const size_t width = strlen(needle);
  if (width == 0) return false;
  return addon_contains_ascii_ci(text, size, (const uint8_t *)needle, width, fold);
}

enum { emit_tsx = 1, emit_esm = 2, emit_classic = 4, emit_mapped = 16, emit_explain_engine = 32 };

/* A source without @jsx text, or with one import-source pragma under the automatic runtime. */
static bool jsx_pragma_supported(const uint8_t *source, uint32_t size, bool classic) {
  if (!contains(source, size, "@jsx", true)) return true;
  uint32_t first, last;
  const tmt_jsx_pragma_kind pragma = tmt_jsx_pragma(source, size, &first, &last);
  return pragma == TMT_JSX_PRAGMA_ABSENT || ((pragma == TMT_JSX_PRAGMA_SOURCE || pragma == TMT_JSX_PRAGMA_FACTORY) && !classic);
}

/*
 * Publishes [code, mappings] for an output that is a projection of the source. Any other output
 * yields undefined, and the caller's compatibility route then produces the code and its map.
 */
static TMT_MAP_COLD napi_status create_mapped_result(napi_env env, const uint8_t *source, size_t size, const char *code, size_t length,
  const tmt_run_log *runs, bool input_ascii, napi_value *result)
{
  size_t written = 0;
  /* A lowering logs its copies. Without a log the output must be one copy of the whole source. */
  const bool lowered = runs && runs->count;
  if (runs && runs->failed) return napi_get_undefined(env, result);
  char stack_map[4096];
  char *mappings = lowered
    ? tmt_run_mappings_into(source, size, (const uint8_t *)code, length, runs->items, runs->count, &written, stack_map, sizeof(stack_map), input_ascii)
    : tmt_projection_mappings_into(source, (const uint8_t *)code, size, length, &written, stack_map, sizeof(stack_map), input_ascii);
  if (!mappings && lowered) return napi_get_undefined(env, result);
  if (!mappings) {
    /* A module of types alone leaves comments and line breaks, which need no mapping. */
    /* The explicit module marker of an erased module is generated text. */
    static const char marker[] = "export {};\n";
    const size_t tail = sizeof(marker) - 1;
    const size_t body = length >= tail && !memcmp(code + length - tail, marker, tail) ? length - tail : length;
    bool trivia = body == 0;
    if (body && body <= source_limit) {
      const TmtPulseMemory_tape output = { .source = (uint8_t *)code, .size = (uint32_t)body };
      const TmtPulseParser_cursor end = TmtPulseCompiler_runtime_source_start(output);
      trivia = end.ok && end.at == body;
    }
    if (!trivia) return napi_get_undefined(env, result);
  }
  napi_value text, map;
  napi_status status = input_ascii
    ? napi_create_string_latin1(env, code, length, &text)
    : create_source_string(env, code, length, &text);
  if (status == napi_ok) status = napi_create_string_latin1(env, mappings ? mappings : "", written, &map);
  if (mappings != stack_map) free(mappings);
  if (status == napi_ok) status = napi_create_array_with_length(env, 2, result);
  if (status == napi_ok) status = napi_set_element(env, *result, 0, text);
  if (status == napi_ok) status = napi_set_element(env, *result, 1, map);
  return status;
}

#ifndef _WIN32
static void cleanup_dts_async_tsfn(void *arg);
#endif

static void finalize_addon_state(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  addon_state *state = data;
  if (state) {
#ifndef _WIN32
    if (state->dts_async_tsfn) {
      cleanup_dts_async_tsfn(state);
    }
    if (state->dts_gate_inited) {
      pthread_cond_destroy(&state->dts_gate_cv);
      pthread_mutex_destroy(&state->dts_gate_mu);
      state->dts_gate_inited = false;
    }
#endif
    free(state->utf8_buf);
    free(state->batch_arena);
    free(state->async_arena);
    free(state->runs_buf);
    tmt_workspace_free(state->workspace);
    free(state);
  }
}

#ifdef TMT_V8_VALIDATOR
/*
 * Multi-file TypeScript harness inputs (`// @filename: ...`) often declare the same top-level name
 * in separate virtual files, which causes single-module binding checks to decline. When every
 * `@filename:` chunk independently erases as a length-preserving projection and the combined output
 * retains a module marker, concatenate the erased chunks directly.
 */
static char *emit_multifile_mts(void *ws, uint8_t *source, uint32_t width, size_t *length) {
  if (!contains(source, width, "@filename:", true)) return NULL;
  enum { max_chunks = 64 };
  uint32_t starts[max_chunks + 1];
  unsigned count = 0;
  starts[count++] = 0;
  for (uint32_t at = 0; at + 12 < width; ) {
    uint32_t p = at;
    while (p < width && (source[p] == ' ' || source[p] == '\t')) p++;
    if (p + 12 < width && source[p] == '/' && source[p + 1] == '/') {
      uint32_t q = p + 2;
      while (q < width && (source[q] == ' ' || source[q] == '\t')) q++;
      if (q + 10 <= width && source[q] == '@' &&
          (source[q + 1] | 0x20) == 'f' && (source[q + 2] | 0x20) == 'i' &&
          (source[q + 3] | 0x20) == 'l' && (source[q + 4] | 0x20) == 'e' &&
          (source[q + 5] | 0x20) == 'n' && (source[q + 6] | 0x20) == 'a' &&
          (source[q + 7] | 0x20) == 'm' && (source[q + 8] | 0x20) == 'e' &&
          source[q + 9] == ':') {
        if (at > starts[count - 1]) {
          if (count >= max_chunks) return NULL;
          starts[count++] = at;
        }
      }
    }
    const uint8_t *nl = memchr(source + at, '\n', width - at);
    if (!nl) break;
    at = (uint32_t)(nl - source) + 1;
  }
  if (count < 2) return NULL;
  starts[count] = width;
  char *out = malloc(width);
  if (!out) return NULL;
  memcpy(out, source, width);
  bool has_prev_runtime = false;
  for (unsigned i = 0; i < count; i++) {
    const uint32_t s = starts[i], e = starts[i + 1], clen_in = e - s;
    const TmtPulseMemory_tape chunk_tape = { .source = source + s, .size = clen_in };
    const TmtPulseParser_cursor chunk_start = TmtPulseCompiler_runtime_source_start(chunk_tape);
    if (chunk_start.ok && chunk_start.at == clen_in) continue; /* Trivia-only prelude chunk (e.g. // @declaration: true) */
    size_t clen_out = 0;
    bool c_checked = false, c_complete = false, c_script = false, c_owned = true;
    tmt_parameter_route c_prop = TMT_PARAMETER_NONE;
    char *piece = tmt_emit_annotated_module_ws(ws, source + s, clen_in, TMT_ENUMS_ABSENT, false, true,
      &clen_out, &c_checked, &c_complete, &c_script, &c_prop, NULL, &c_owned, chunk_start.ok ? chunk_start.at : UINT32_MAX);
    if (piece && c_complete) {
      if (clen_out == clen_in) {
        if (piece != (char *)(source + s)) memcpy(out + s, piece, clen_in);
        if (c_owned) free(piece);
        has_prev_runtime = true;
        continue;
      }
      if (c_script && clen_out == clen_in + 14 && !memcmp(piece, "\"use strict\";\n", 14)) {
        memcpy(out + s, piece + 14, clen_in);
        if (c_owned) free(piece);
        has_prev_runtime = true;
        continue;
      }
    }
    if (c_owned) free(piece);
    if (!c_checked && c_prop == TMT_PARAMETER_NONE &&
        tmt_blank_type_only_chunk_ws(ws, source + s, clen_in, out + s, has_prev_runtime)) {
      continue;
    }
    free(out);
    return NULL;
  }
  if (!tmt_module_marker_ws(ws, (uint8_t *)out, width, false) || !tmt_valid_module_source(out, width)) {
    free(out);
    return NULL;
  }
  *length = width;
  return out;
}
#endif

#endif /* !C2PULSE */
/* Recognize an ASCII barrel consisting only of explicit star re-exports.
 * The entire input is checked before reusing it as JavaScript. */
static bool ascii_star_barrel(_array const uint8_t *source, size_t size)
  _requires(size <= source._length)
  _ensures(return ==> size >= 16U)
{
  size_t pos = 0;
  if (size == 0) return false;
  while (pos < size)
    _invariant(_live(pos) && pos <= size && size <= source._length && (pos > 0 ==> size >= 16U))
    _decreases(size - pos)
  {
    if (size - pos < 15U ||
        source[pos] != 'e' || source[pos + 1U] != 'x' || source[pos + 2U] != 'p' ||
        source[pos + 3U] != 'o' || source[pos + 4U] != 'r' || source[pos + 5U] != 't' ||
        source[pos + 6U] != ' ' || source[pos + 7U] != '*' || source[pos + 8U] != ' ' ||
        source[pos + 9U] != 'f' || source[pos + 10U] != 'r' || source[pos + 11U] != 'o' ||
        source[pos + 12U] != 'm' || source[pos + 13U] != ' ') return false;
    pos += 14U;
    const uint8_t quote = source[pos];
    pos++;
    if (quote != '\'' && quote != '"') return false;
    while (pos < size && source[pos] != quote)
      _invariant(_live(pos) && pos <= size && size <= source._length && pos >= 15U)
      _decreases(size - pos)
    {
      const uint8_t byte = source[pos];
      pos++;
      if (byte < 32 || byte >= 127 || byte == '\\') return false;
    }
    if (size - pos < 2U || source[pos + 1U] != ';') return false;
    pos += 2U;
    while (pos < size && (source[pos] == '\n' || source[pos] == '\r'))
      _invariant(_live(pos) && pos <= size && size <= source._length && pos >= 17U)
      _decreases(size - pos)
    {
      pos++;
    }
  }
  return true;
}
#ifndef C2PULSE

/*
 * The default-option TypeScript route in one call. The steps and their order mirror compile() in
 * src/compiler-routes.cjs, which also decides every input this entry returns undefined for.
 * Returns a string (or [code, mappings] when mapped) on success, null on a complete non-JSX
 * native decline (allowing the router to skip duplicate native calls), and undefined otherwise.
 */
static napi_value emit_typescript(napi_env env, napi_callback_info info) {
  napi_value args[2], result;
  size_t argc = 2, size = 0, length = 0;
  uint32_t flags;
  void *bytes = NULL;
  char *output = NULL;
  bool output_owned = true;
  bool complete_decline = false;
  tmt_run_log runs = { 0 };
  addon_state *state = NULL;
  NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
  if (argc != 2) goto error;
  NAPI(napi_get_value_uint32(env, args[1], &flags));
  napi_valuetype arg_type;
  NAPI(napi_typeof(env, args[0], &arg_type));
  uint8_t *source = NULL;
  const bool jsx = flags & emit_tsx, esm = flags & emit_esm, classic = flags & emit_classic;
  void *raw_state = NULL;
  NAPI(napi_get_instance_data(env, &raw_state));
  state = raw_state;
  if (state && state->runs_buf) {
    runs.items = state->runs_buf;
    runs.capacity = state->runs_cap;
    state->runs_buf = NULL;
    state->runs_cap = 0;
  }
  bool input_ascii = false;
  if (arg_type == napi_string) {
    if (!state) goto decline;
    if (state->utf8_cap == 0) {
      state->utf8_buf = malloc(65536);
      if (!state->utf8_buf) goto error;
      state->utf8_cap = 65536;
    }
    /* Single-pass UTF-8 read for strings fitting in the reusable buffer (<64 KiB covers >99% of files).
     * A 4-byte UTF-8 sequence that does not fit may stop up to 4 bytes before cap, so re-query whenever size + 4 >= cap. */
    NAPI(napi_get_value_string_utf8(env, args[0], (char *)state->utf8_buf, state->utf8_cap, &size));
    if (size + 4 >= state->utf8_cap) {
      NAPI(napi_get_value_string_utf8(env, args[0], NULL, 0, &size));
      if (!size || size > source_limit) goto decline;
      if (size + 1 > state->utf8_cap) {
        size_t next_cap = size + 1;
        uint8_t *grown = realloc(state->utf8_buf, next_cap);
        if (!grown) goto error;
        state->utf8_buf = grown;
        state->utf8_cap = next_cap;
      }
      NAPI(napi_get_value_string_utf8(env, args[0], (char *)state->utf8_buf, state->utf8_cap, &size));
    } else if (!size) {
      goto decline;
    }
    /* Lone surrogates are converted to U+FFFD (EF BF BD) by N-API; decline so JS checks isWellFormed(). */
    input_ascii = ascii_text(state->utf8_buf, size);
    if (!input_ascii && contains(state->utf8_buf, size, "\xef\xbf\xbd", false)) goto decline;
    source = state->utf8_buf;
  } else {
    napi_typedarray_type ta_type;
    napi_value backing;
    bool ordinary = false;
    if (napi_get_typedarray_info(env, args[0], &ta_type, &size, &bytes, &backing, NULL) != napi_ok ||
        ta_type != napi_uint8_array) goto error;
    source = bytes;
    if (!size || size > source_limit ||
        napi_is_arraybuffer(env, backing, &ordinary) != napi_ok || !ordinary) goto decline;
    const size_t lead_ascii = ascii_prefix(source, size);
    input_ascii = lead_ascii == size;
    if (!input_ascii && !valid_utf8(source + lead_ascii, size - lead_ascii)) goto decline;
  }
  const uint32_t width = (uint32_t)size;
  /*
   * The restricted grammars start at an export after trivia. An import cannot use them, and a leading
   * triple-slash directive keeps them out as well. The module routes keep the directive as the comment it is.
   */
  const uint8_t b0 = source[0];
  const bool maybe_trivia = !((b0 >= 'a' && b0 <= 'z') || (b0 >= 'A' && b0 <= 'Z') || b0 == '_' || b0 == '$');
  uint32_t known_first = maybe_trivia ? UINT32_MAX : 0U;
  const tmt_triple_slash_kind directive = maybe_trivia && tmt_leading_triple_slash_at(source, width, &known_first) ?
    tmt_triple_slash(source, width) : TMT_TRIPLE_SLASH_ABSENT;
  if (directive == TMT_TRIPLE_SLASH_OTHER) goto decline;
  /* Engine details describe the extracted parser; keep that route when they are requested. */
  if (b0 == 'e' && !jsx && !(flags & (emit_mapped | emit_explain_engine)) && input_ascii && ascii_star_barrel(source, size)) {
    output = (char *)source;
    length = size;
    output_owned = false;
    goto publish;
  }
  const bool restricted = source[0] == 'e' && directive == TMT_TRIPLE_SLASH_ABSENT &&
    !(size >= 16 && !memcmp(source, "export interface", 16)) &&
    !(size >= 12 && !memcmp(source, "export class", 12));
  if (restricted && !jsx) {
    uint8_t *planned;
    bool failed;
    if (direct_plan(source, size, &planned, &failed)) {
      const char *code = planned ? (char *)planned : (char *)source;
      const napi_status created = flags & emit_mapped ? create_mapped_result(env, source, size, code, size, NULL, input_ascii, &result) :
        input_ascii ? napi_create_string_latin1(env, code, size, &result) : create_source_string(env, code, size, &result);
      free(planned);
      if (state && runs.items) { state->runs_buf = runs.items; state->runs_cap = runs.capacity; runs.items = NULL; }
      else { free(runs.items); runs.items = NULL; }
      NAPI(created);
      return result;
    }
    free(planned);
    if (failed) goto error;
  }
  const bool runtime = jsx && jsx_pragma_supported(source, width, classic) && !contains(source, size, "_tmt", false);
  bool complete;
  if (restricted && (jsx ? runtime : contains(source, size, "enum", false))) {
    output = tmt_lower_runtime_ws(state ? state->workspace : NULL, source, width, jsx, true, classic, false, &length, &complete, flags & emit_mapped ? &runs : NULL);
    if (output) goto publish;
  }
  if (!jsx || !memchr(source, '<', size)) {
#if defined(TMT_V8_VALIDATOR) && !defined(TMT_AUDIT_V8)
    /* Single-pass zero-allocation ASCII TS type-eraser + V8 CompileModule certification for mapped .mts modules
     * (unmapped .mts modules already tried `emitFastModule` via the direct V8 entry in `compiler-js.node`). */
    if ((flags & emit_mapped) && esm && !jsx && input_ascii && directive == TMT_TRIPLE_SLASH_ABSENT && source[0] != 0x23 && state && state->workspace) {
      char *fs_buf = tmt_workspace_out_buf(state->workspace, size + 16);
      if (fs_buf) {
        bool fs_edited = false;
        size_t fs_len = 0;
        char *fs_out = tmt_fast_strip_module(source, width, known_first, esm, fs_buf, &fs_len, &fs_edited);
        if (fs_out && tmt_valid_module_source_latin1(fs_out, fs_len)) {
          if ((flags & emit_mapped) && fs_len < size) {
            napi_value text_val, map_val;
            if (state && runs.items) { state->runs_buf = runs.items; state->runs_cap = runs.capacity; runs.items = NULL; }
            else { free(runs.items); runs.items = NULL; }
            NAPI(napi_create_string_latin1(env, fs_out, fs_len, &text_val));
            NAPI(napi_create_string_latin1(env, "", 0, &map_val));
            NAPI(napi_create_array_with_length(env, 2, &result));
            NAPI(napi_set_element(env, result, 0, text_val));
            NAPI(napi_set_element(env, result, 1, map_val));
            return result;
          }
          output = fs_out;
          length = fs_len;
          output_owned = false;
          if ((flags & emit_mapped) && fs_len != size) {
            if (!runs.items || runs.capacity < 1) {
              free(runs.items);
              runs.items = malloc(sizeof(tmt_run));
              runs.capacity = runs.items ? 1 : 0;
            }
            if (runs.items) {
              runs.items[0] = (tmt_run){ .out = 0, .src = 0, .length = width };
              runs.count = 1;
            }
          }
          goto publish;
        }
      }
    }
#endif
#ifdef TMT_V8_VALIDATOR
    /* A large pure-JS ESM module without `<` (no generic calls `f<T>(1)` or HTML comments),
     * escapes, or TS-only import/optional-private forms, and with a verified top-level module
     * marker (so `export {};` is never needed), can be validated directly by V8. */
    if (esm && !jsx && size >= 65536 && directive == TMT_TRIPLE_SLASH_ABSENT &&
        source[0] != 0x23 && input_ascii &&
        !memchr(source, '<', size) &&
        !contains(source, size, "\\u", false) && !contains(source, size, "import", false) &&
        !contains(source, size, "?.", false) && !contains(source, size, "for", false) &&
        tmt_module_marker_ws(state ? state->workspace : NULL, source, width, false) &&
        tmt_valid_module_source((const char *)source, size)) {
      const napi_status created = flags & emit_mapped
        ? create_mapped_result(env, source, size, (const char *)source, size, NULL, true, &result)
        : napi_create_string_latin1(env, (const char *)source, size, &result);
      if (state && runs.items) { state->runs_buf = runs.items; state->runs_cap = runs.capacity; runs.items = NULL; }
      else { free(runs.items); runs.items = NULL; }
      NAPI(created);
      return result;
    }
#endif
    bool checked, script;
    tmt_parameter_route property;
    output = tmt_emit_annotated_module_ws(state ? state->workspace : NULL, source, width,
      !jsx ? TMT_ENUMS_UNKNOWN : runtime ? TMT_ENUMS_PRESENT : TMT_ENUMS_ABSENT, esm, !esm && !jsx,
      &length, &checked, &complete, &script, &property, flags & emit_mapped ? &runs : NULL, &output_owned, known_first);
    if (output && complete && !script) goto publish;
    if (!output && !checked && property == TMT_PARAMETER_NONE) {
      output_owned = true;
      output = (char *)type_only_module(state ? state->workspace : NULL, source, width, esm, &length);
      if (output) goto publish;
#ifdef TMT_V8_VALIDATOR
      if (esm && !jsx && directive == TMT_TRIPLE_SLASH_ABSENT && source[0] != 0xef && source[0] != 0x23) {
        output_owned = true;
        output = emit_multifile_mts(state ? state->workspace : NULL, source, width, &length);
        if (output) goto publish;
      }
#endif
    }
    /* Scripts, partial projections and compatibility hints continue in JavaScript. */
    if (!jsx && directive == TMT_TRIPLE_SLASH_ABSENT && !output && !checked && property == TMT_PARAMETER_NONE &&
        source[0] != 0x23 && source[0] != 0xef) {
      complete_decline = true;
    }
    goto decline;
  }
  if (runtime && !spells_helper_letter(source, size)) {
    output_owned = true;
    output = tmt_lower_runtime_ws(state ? state->workspace : NULL, source, width, true, true, classic, true, &length, &complete, flags & emit_mapped ? &runs : NULL);
    if (output && complete) goto publish;
  }
decline:
  if (output_owned) free(output);
  if (state && runs.items) {
    state->runs_buf = runs.items;
    state->runs_cap = runs.capacity;
  } else {
    free(runs.items);
  }
  NAPI(complete_decline ? napi_get_null(env, &result) : napi_get_undefined(env, &result));
  return result;
publish:
  {
    if (!(flags & emit_mapped) && arg_type == napi_string && !output_owned && output == (char *)source && length == size) {
      if (state && runs.items) {
        state->runs_buf = runs.items;
        state->runs_cap = runs.capacity;
      } else {
        free(runs.items);
      }
      return args[0];
    }
    const napi_status created = flags & emit_mapped ? create_mapped_result(env, source, size, output, length, &runs, input_ascii, &result) :
      input_ascii ? napi_create_string_latin1(env, output, length, &result) : create_source_string(env, output, length, &result);
    if (output_owned) free(output);
    if (state && runs.items) {
      state->runs_buf = runs.items;
      state->runs_cap = runs.capacity;
    } else {
      free(runs.items);
    }
    output = NULL;
    NAPI(created);
  }
  return result;
error:
  if (output_owned) free(output);
  if (state && runs.items) {
    state->runs_buf = runs.items;
    state->runs_cap = runs.capacity;
  } else {
    free(runs.items);
  }
  napi_throw_error(env, NULL, "Native TypeScript emission arguments or allocation failed");
  return NULL;
}

/*
 * A JavaScript module whose certified parse commits no edit is its own output. The call returns
 * undefined for scripts, for TypeScript syntax, for sources the parse does not accept and for
 * directives, and the V8 route then decides them. For a .js name the module must begin with a
 * static import or export, so scripts are declined without walking the source.
 */
static napi_value emit_javascript_module(napi_env env, napi_callback_info info) {
  napi_value args[2], result;
  size_t argc = 2, size, length = 0;
  bool module_file;
  void *bytes;
  char *output = NULL;
  NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
  if (argc != 2) goto error;
  NAPI(napi_get_buffer_info(env, args[0], &bytes, &size));
  NAPI(napi_get_value_bool(env, args[1], &module_file));
  uint8_t *source = bytes;
  if (!size || size > source_limit || !unshared_buffer(env, args[0]) || !valid_utf8(source, size) ||
      contains(source, size, "///", false)) goto decline;
  const uint32_t width = (uint32_t)size;
  if (!module_file) {
    const TmtPulseMemory_tape head = { .source = source, .size = width };
    const TmtPulseParser_cursor first = TmtPulseCompiler_runtime_source_start(head);
    if (!first.ok || first.at == width || !TmtPulseCompiler_runtime_module_marker(head, first.at)) goto decline;
  }
  bool checked, complete, script;
  tmt_parameter_route property;
  output = tmt_emit_annotated_module(source, width, TMT_ENUMS_ABSENT, false, false,
    &length, &checked, &complete, &script, &property, NULL);
  if (!output || !complete || script || length != size || memcmp(output, source, size)) goto decline;
  {
    const napi_status created = create_source_string(env, output, length, &result);
    free(output);
    output = NULL;
    NAPI(created);
  }
  return result;
decline:
  free(output);
  NAPI(napi_get_undefined(env, &result));
  return result;
error:
  free(output);
  napi_throw_error(env, NULL, "Native JavaScript emission arguments or allocation failed");
  return NULL;
}

/* Whether the JSX routes may take a source: it has no @jsx text, or one import-source pragma outside classic mode. */
static napi_value jsx_pragma_supported_export(napi_env env, napi_callback_info info) {
  napi_value args[2], result;
  size_t argc = 2, size;
  void *source;
  bool classic;
  NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
  if (argc != 2) goto error;
  NAPI(napi_get_buffer_info(env, args[0], &source, &size));
  NAPI(napi_get_value_bool(env, args[1], &classic));
  NAPI(napi_get_boolean(env, size <= source_limit && jsx_pragma_supported(source, (uint32_t)size, classic), &result));
  return result;
error:
  napi_throw_type_error(env, NULL, "Expected a source buffer and a classic flag");
  return NULL;
}

/*
 * The mappings for a source and its projection, or undefined when the second buffer is not a
 * projection of the first. A third argument lists copy runs as triples of output offset, source
 * offset and length in a Uint32Array, as a lowering logs them.
 */
static TMT_MAP_COLD napi_value projection_mappings(napi_env env, napi_callback_info info) {
  napi_value args[3], result, buffer;
  size_t argc = 3, size, length, written = 0, count = 0, offset;
  void *source, *code, *triples = NULL;
  napi_typedarray_type type;
  NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
  if (argc < 2) goto error;
  NAPI(napi_get_buffer_info(env, args[0], &source, &size));
  NAPI(napi_get_buffer_info(env, args[1], &code, &length));
  if (argc == 3) {
    NAPI(napi_get_typedarray_info(env, args[2], &type, &count, &triples, &buffer, &offset));
    if (type != napi_uint32_array || count % 3) goto error;
  }
  _Static_assert(sizeof(tmt_run) == 3 * sizeof(uint32_t), "A run is three 32-bit fields");
  char *mappings = argc == 3 ? tmt_run_mappings(source, size, code, length, triples, count / 3, &written) :
    tmt_projection_mappings(source, code, size, length, &written);
  if (!mappings) {
    NAPI(napi_get_undefined(env, &result));
    return result;
  }
  const napi_status created = napi_create_string_latin1(env, mappings, written, &result);
  free(mappings);
  NAPI(created);
  return result;
error:
  napi_throw_type_error(env, NULL, "Expected a source buffer and a code buffer");
  return NULL;
}

static napi_value trivia_only(napi_env env, napi_callback_info info) {
  napi_value arg, result;
  size_t argc = 1, size;
  void *source;
  NAPI(napi_get_cb_info(env, info, &argc, &arg, NULL, NULL));
  if (argc != 1) goto error;
  NAPI(napi_get_buffer_info(env, arg, &source, &size));
  bool empty = size == 0;
  if (size && size <= source_limit) {
    const TmtPulseMemory_tape input = { .source = source, .size = (uint32_t)size };
    const TmtPulseParser_cursor end = TmtPulseCompiler_runtime_source_start(input);
    empty = end.ok && end.at == size;
  }
  NAPI(napi_get_boolean(env, empty, &result));
  return result;
error:
  napi_throw_type_error(env, NULL, "Expected a source buffer");
  return NULL;
}

/*
 * Single-call native isolatedDeclarations `.d.ts` emitter.
 * Accepts (source: Buffer | string, isTsx: boolean).
 * Returns:
 *   - string: emitted `.d.ts`, already syntax-verified on the native path
 *   - [string]: emitted `.d.ts`, syntax verification deferred to caller's `compile()` check
 *   - null: declined (caller falls back to TypeScript)
 *   - false: invalid UTF-8 input buffer
 */
static napi_value emit_declaration_native(napi_env env, napi_callback_info info) {
  napi_value args[2], result;
  size_t argc = 2, size = 0;
  bool is_tsx = false;
  napi_valuetype arg_type;
  addon_state *state = NULL;
  uint8_t *source = NULL;
  bool free_source = false;
  bool input_ascii = false;
  bool prescanned = false;
  NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
  if (argc != 2) goto error;
  NAPI(napi_get_value_bool(env, args[1], &is_tsx));
  NAPI(napi_typeof(env, args[0], &arg_type));
  napi_get_instance_data(env, (void **)&state);

  if (arg_type == napi_string) {
    size_t needed = 0;
    NAPI(napi_get_value_string_utf8(env, args[0], NULL, 0, &needed));
    if (needed == 0 || needed > source_limit) {
      NAPI(napi_get_null(env, &result));
      return result;
    }
    if (state) {
      if (needed + 1 > state->utf8_cap) {
        size_t next = needed + 1;
        uint8_t *nb = realloc(state->utf8_buf, next);
        if (!nb) goto error;
        state->utf8_buf = nb;
        state->utf8_cap = next;
      }
      source = state->utf8_buf;
    } else {
      source = malloc(needed + 1);
      if (!source) goto error;
      free_source = true;
    }
    NAPI(napi_get_value_string_utf8(env, args[0], (char *)source, needed + 1, &size));
    const int pre = tmt_dts_prescan_utf8(source, size, &input_ascii);
    if (pre <= 0) {
      if (free_source) { free(source); source = NULL; free_source = false; }
      NAPI(napi_get_null(env, &result));
      return result;
    }
    prescanned = true;
  } else {
    void *bytes = NULL;
    NAPI(napi_get_buffer_info(env, args[0], &bytes, &size));
    if (!unshared_buffer(env, args[0])) {
      /* Copy SharedArrayBuffer-backed view into state->utf8_buf to prevent TOCTOU. */
      if (size > source_limit) {
        NAPI(napi_get_null(env, &result));
        return result;
      }
      if (state) {
        if (size + 1 > state->utf8_cap) {
          uint8_t *nb = realloc(state->utf8_buf, size + 1);
          if (!nb) goto error;
          state->utf8_buf = nb;
          state->utf8_cap = size + 1;
        }
        source = state->utf8_buf;
      } else {
        source = malloc(size + 1);
        if (!source) goto error;
        free_source = true;
      }
      if (size > 0) memcpy(source, bytes, size);
    } else {
      source = (uint8_t *)bytes;
    }
    const int pre = tmt_dts_prescan_utf8(source, size, &input_ascii);
    if (pre < 0) {
      if (free_source) { free(source); source = NULL; free_source = false; }
      NAPI(napi_get_boolean(env, false, &result));
      return result;
    }
    if (pre == 0 || size == 0 || size > source_limit) {
      if (free_source) { free(source); source = NULL; free_source = false; }
      NAPI(napi_get_null(env, &result));
      return result;
    }
    prescanned = true;
  }

  const uint32_t width = (uint32_t)size;
  char stack_dts[4096];
  tmt_dts_result_t dts = prescanned
    ? tmt_emit_dts_prescanned_into(source, width, is_tsx, input_ascii, stack_dts, sizeof(stack_dts))
    : tmt_emit_dts(source, width, is_tsx);
  if (!dts.ok) {
    if (free_source) { free(source); source = NULL; free_source = false; }
    NAPI(napi_get_null(env, &result));
    return result;
  }

  /* Verify full TypeScript syntax soundness before returning a verified result. */
  bool verified = dts.verified;
#ifdef TMT_V8_VALIDATOR
  if (!verified && dts.js) {
    verified = input_ascii ? tmt_valid_module_source_latin1(dts.js, dts.js_len) : tmt_valid_module_source(dts.js, dts.js_len);
  }
  if (!verified && !is_tsx && state && state->workspace) {
    char *fs_buf = tmt_workspace_out_buf(state->workspace, (size_t)width + 64U);
    if (fs_buf) {
      fs_lower_buf_t lb;
      memset(&lb, 0, sizeof(lb));
      bool fs_edited = false;
      size_t fs_len = 0;
      char *fs_out = tmt_fast_strip_module_ex(source, width, 0, false, fs_buf, &fs_len, &fs_edited, &lb);
      if (fs_out && (input_ascii ? tmt_valid_module_source_latin1(fs_out, fs_len) : tmt_valid_module_source(fs_out, fs_len))) {
        verified = true;
      }
      free(lb.data);
      free(lb.runs);
    }
  }
#endif
  if (!verified && !is_tsx && state && state->workspace) {
    bool checked = false, complete = false, script = false, owned = false;
    tmt_parameter_route prop = TMT_PARAMETER_NONE;
    size_t out_len = 0;
    char *out = tmt_emit_annotated_module_ws(state->workspace, source, width,
      TMT_ENUMS_UNKNOWN, false, true, &out_len, &checked, &complete, &script, &prop, NULL, &owned, 0);
    if (out && complete && !script) {
      verified = true;
    }
    if (owned) free(out);
    if (!verified && !checked && prop == TMT_PARAMETER_NONE) {
      size_t tl = 0;
      uint8_t *to = type_only_module(state->workspace, source, width, false, &tl);
      if (to) {
        verified = true;
        free(to);
      }
    }
  }

  if (free_source) { free(source); source = NULL; free_source = false; }

  napi_value str_val;
  const napi_status created = dts.ascii
    ? napi_create_string_latin1(env, dts.data, dts.len, &str_val)
    : napi_create_string_utf8(env, dts.data, dts.len, &str_val);
  if (dts.data != stack_dts) free(dts.data);
  free(dts.js);
  NAPI(created);

  if (verified) return str_val;

  /* Unverified (e.g. parameter properties or non-ASCII lowered syntax): wrap in 1-element array. */
  NAPI(napi_create_array_with_length(env, 1, &result));
  NAPI(napi_set_element(env, result, 0, str_val));
  return result;
error:
  if (free_source) free(source);
  napi_throw_type_error(env, NULL, "Expected a source buffer or string and a TSX flag");
  return NULL;
}

/* Extracts JS arrays (sources, tsxFlags) into tmt_dts_batch_item_t array on the main thread.
 * Pass 1 reads all JS elements first (in case getters run JS and detach/resize ArrayBuffers).
 * Pass 2 extracts raw pointers/lengths with zero JS execution so borrowed views stay valid. */
#endif /* !C2PULSE */
/* Fused SIMD copy + pure-ASCII check: copies `len` bytes from `src` to `dst` at memcpy speed
 * while testing whether every byte is < 0x80 (guarantees valid UTF-8 and zero U+2028/U+2029). */
static bool copy_and_check_ascii(_array uint8_t *dst, _array const uint8_t *src, size_t len)
  _requires(len <= dst._length && len <= src._length)
  _ensures(dst._length == _old(dst._length))
  _ensures(_forall(size_t k, k < len ==> dst[k] == src[k]))
  _ensures(return ==> _forall(size_t k, k < len ==> src[k] < 128))
{
#if !defined(TMT_SCALAR_SCANS) && (defined(__aarch64__) || defined(_M_ARM64))
  uint8x16_t acc = vdupq_n_u8(0);
  size_t i = 0;
  for (; i + 64U <= len; i += 64U) {
    const uint8x16_t v0 = vld1q_u8(src + i);
    const uint8x16_t v1 = vld1q_u8(src + i + 16U);
    const uint8x16_t v2 = vld1q_u8(src + i + 32U);
    const uint8x16_t v3 = vld1q_u8(src + i + 48U);
    vst1q_u8(dst + i, v0);
    vst1q_u8(dst + i + 16U, v1);
    vst1q_u8(dst + i + 32U, v2);
    vst1q_u8(dst + i + 48U, v3);
    acc = vorrq_u8(acc, vorrq_u8(vorrq_u8(v0, v1), vorrq_u8(v2, v3)));
  }
  for (; i + 16U <= len; i += 16U) {
    const uint8x16_t v = vld1q_u8(src + i);
    vst1q_u8(dst + i, v);
    acc = vorrq_u8(acc, v);
  }
  uint8_t tail_or = 0;
  for (; i < len; i++) {
    const uint8_t c = src[i];
    dst[i] = c;
    tail_or |= c;
  }
  return (vmaxvq_u8(acc) < 0x80U) && (tail_or < 0x80U);
#elif !defined(TMT_SCALAR_SCANS) && defined(__x86_64__) && defined(__SSE2__)
  __m128i acc = _mm_setzero_si128();
  size_t i = 0;
  for (; i + 64U <= len; i += 64U) {
    const __m128i v0 = _mm_loadu_si128((const __m128i *)(src + i));
    const __m128i v1 = _mm_loadu_si128((const __m128i *)(src + i + 16U));
    const __m128i v2 = _mm_loadu_si128((const __m128i *)(src + i + 32U));
    const __m128i v3 = _mm_loadu_si128((const __m128i *)(src + i + 48U));
    _mm_storeu_si128((__m128i *)(dst + i), v0);
    _mm_storeu_si128((__m128i *)(dst + i + 16U), v1);
    _mm_storeu_si128((__m128i *)(dst + i + 32U), v2);
    _mm_storeu_si128((__m128i *)(dst + i + 48U), v3);
    acc = _mm_or_si128(acc, _mm_or_si128(_mm_or_si128(v0, v1), _mm_or_si128(v2, v3)));
  }
  for (; i + 16U <= len; i += 16U) {
    const __m128i v = _mm_loadu_si128((const __m128i *)(src + i));
    _mm_storeu_si128((__m128i *)(dst + i), v);
    acc = _mm_or_si128(acc, v);
  }
  uint8_t tail_or = 0;
  for (; i < len; i++) {
    const uint8_t c = src[i];
    dst[i] = c;
    tail_or |= c;
  }
  return (_mm_movemask_epi8(acc) == 0) && (tail_or < 0x80U);
#else
  size_t i = 0;
  bool all_ascii = true;
  while (i < len)
    _invariant(_live(i) && _live(all_ascii) && i <= len && len <= dst._length && len <= src._length && dst._length == _old(dst._length))
    _invariant(_forall(size_t k, k < i ==> dst[k] == src[k]))
    _invariant(all_ascii ==> _forall(size_t k, k < i ==> src[k] < 128))
    _decreases(len - i)
  {
    const uint8_t c = src[i];
    dst[i] = c;
    if (c >= 128) all_ascii = false;
    i++;
  }
  return all_ascii;
#endif
}

static inline bool addon_arena_next_cap(size_t used, size_t add, size_t cap, size_t max_cap, _out size_t *next_cap)
  _requires(used <= max_cap && cap <= max_cap && max_cap >= 262144U)
  _ensures(return == (add <= max_cap - used))
  _ensures(return ==> (*next_cap >= used + add && *next_cap >= cap && *next_cap <= max_cap))
  _ensures(!return ==> *next_cap == cap)
{
  if (add > max_cap - used) {
    *next_cap = cap;
    return false;
  }
  const size_t need = used + add;
  if (need <= cap) {
    *next_cap = cap;
    return true;
  }
  size_t next = (cap == 0) ? 262144U : cap;
  while (next < need)
    _invariant(_live(next) && _live(need) && need == used + add && need <= max_cap && next > 0 && next >= cap && next <= max_cap)
    _decreases(next < need ? need - next : 0)
  {
    if (next > max_cap / 2U) {
      next = need;
    } else {
      next *= 2U;
    }
  }
  *next_cap = next;
  return true;
}
#ifndef C2PULSE

static bool ensure_arena_cap(uint8_t **arena_io, size_t *cap_io, size_t used, size_t add) {
  size_t next = 0;
  if (!addon_arena_next_cap(used, add, *cap_io, (size_t)-1, &next)) return false;
  if (next <= *cap_io) return true;
  uint8_t *nb = (uint8_t *)realloc(*arena_io, next);
  if (!nb) return false;
  *arena_io = nb;
  *cap_io = next;
  return true;
}

static void store_sync_arena(addon_state *state, uint8_t *arena, size_t cap) {
  if (cap > 16U * 1024U * 1024U) {
    free(arena);
    state->batch_arena = NULL;
    state->batch_arena_cap = 0;
  } else {
    state->batch_arena = arena;
    state->batch_arena_cap = cap;
  }
}

static bool extract_batch_items(
  napi_env env,
  napi_value sources_arr,
  napi_value tsx_arr,
  bool allow_borrow,
  addon_state *reuse_state,
  tmt_dts_batch_item_t **items_out,
  size_t *count_out,
  uint8_t **owned_arena_io,
  size_t *owned_arena_cap_io
) {
  *items_out = NULL;
  *count_out = 0;
  uint32_t len = 0, tsx_len = 0;
  if (napi_get_array_length(env, sources_arr, &len) != napi_ok ||
      napi_get_array_length(env, tsx_arr, &tsx_len) != napi_ok ||
      len != tsx_len || len > 1000000U) {
    return false;
  }
  if (len == 0) return true;

  tmt_dts_batch_item_t *items = calloc(len, sizeof(tmt_dts_batch_item_t));
  napi_value stack_vals[256];
  size_t stack_offsets[256];
  uint8_t stack_in_arena[256];
  napi_value *src_vals = (len <= 256U) ? stack_vals : (napi_value *)malloc(len * sizeof(napi_value));
  size_t *offsets = (len <= 256U) ? stack_offsets : (size_t *)malloc(len * sizeof(size_t));
  uint8_t *in_arena = (len <= 256U) ? stack_in_arena : (uint8_t *)calloc(len, 1U);
  if (len <= 256U) memset(in_arena, 0, len);
  if (!items || !src_vals || !offsets || !in_arena) {
    free(items);
    if (src_vals != stack_vals) free(src_vals);
    if (offsets != stack_offsets) free(offsets);
    if (in_arena != stack_in_arena) free(in_arena);
    return false;
  }

  /* Pass 1: materialize all JS elements and flags before taking any raw buffer pointers. */
  for (uint32_t i = 0; i < len; i++) {
    napi_value tsx_val;
    bool is_tsx = false;
    if (napi_get_element(env, sources_arr, i, &src_vals[i]) != napi_ok ||
        napi_get_element(env, tsx_arr, i, &tsx_val) != napi_ok ||
        napi_get_value_bool(env, tsx_val, &is_tsx) != napi_ok) {
      if (src_vals != stack_vals) free(src_vals);
      if (offsets != stack_offsets) free(offsets);
      if (in_arena != stack_in_arena) free(in_arena);
      free(items);
      return false;
    }
    items[i].is_tsx = is_tsx;
  }

  uint8_t *arena = reuse_state ? reuse_state->batch_arena : (owned_arena_io ? *owned_arena_io : NULL);
  size_t arena_cap = reuse_state ? reuse_state->batch_arena_cap : (owned_arena_cap_io ? *owned_arena_cap_io : 0);
  size_t arena_used = 0;

  /* Pass 2: pure C extraction into a single contiguous arena (1-pass UTF-8 for strings, zero per-item malloc). */
  for (uint32_t i = 0; i < len; i++) {
    napi_valuetype vtype;
    if (napi_typeof(env, src_vals[i], &vtype) != napi_ok) {
      goto fail;
    }
    if (vtype == napi_string) {
      /* Ensure at least 64KB headroom so >99% of strings extract in a single N-API pass without length pre-scan. */
      if (arena_cap - arena_used < 65536U) {
        size_t add = 65536U;
        if (arena_cap == 0 && (size_t)len * 8192U > add) {
          add = (size_t)len * 8192U;
          if (add > 2097152U) add = 2097152U;
        }
        if (!ensure_arena_cap(&arena, &arena_cap, arena_used, add)) goto fail;
      }
      const size_t rem = arena_cap - arena_used;
      const size_t max_probe = (size_t)source_limit + 6U;
      const size_t probe_cap = (rem < max_probe) ? rem : max_probe;
      size_t written = 0;
      if (napi_get_value_string_utf8(env, src_vals[i], (char *)(arena + arena_used), probe_cap, &written) != napi_ok) {
        goto fail;
      }
      if (written + 5U >= probe_cap) {
        /* Possible truncation or oversized string: query exact byte length and grow arena once if within source_limit. */
        size_t needed = 0;
        if (napi_get_value_string_utf8(env, src_vals[i], NULL, 0, &needed) != napi_ok) goto fail;
        if (needed == 0 || needed > source_limit) continue;
        if (!ensure_arena_cap(&arena, &arena_cap, arena_used, needed + 1U)) goto fail;
        if (napi_get_value_string_utf8(env, src_vals[i], (char *)(arena + arena_used), needed + 1U, &written) != napi_ok) {
          goto fail;
        }
      }
      if (written > 0 && written <= source_limit) {
        offsets[i] = arena_used;
        in_arena[i] = 1U;
        items[i].size = (uint32_t)written;
        items[i].check_utf8 = false;
        items[i].owned_source = false;
        arena_used += written + 1U;
      }
    } else {
      void *bytes = NULL;
      size_t blen = 0;
      if (napi_get_buffer_info(env, src_vals[i], &bytes, &blen) != napi_ok) goto fail;
      if (blen > 0 && blen <= source_limit) {
        if (allow_borrow && unshared_buffer(env, src_vals[i])) {
          items[i].source = (uint8_t *)bytes;
          items[i].size = (uint32_t)blen;
          items[i].check_utf8 = true;
          items[i].owned_source = false;
        } else {
          if (!ensure_arena_cap(&arena, &arena_cap, arena_used, blen + 1U)) goto fail;
          const bool is_ascii = copy_and_check_ascii(arena + arena_used, (const uint8_t *)bytes, blen);
          arena[arena_used + blen] = '\0';
          offsets[i] = arena_used;
          in_arena[i] = 1U;
          items[i].size = (uint32_t)blen;
          items[i].check_utf8 = !is_ascii;
          items[i].prescanned_ascii = is_ascii;
          items[i].owned_source = false;
          arena_used += blen + 1U;
        }
      } else if (blen > source_limit) {
        items[i].source = NULL;
        items[i].size = 0;
        items[i].check_utf8 = false;
        items[i].owned_source = false;
      }
    }
  }

  /* Resolve arena offsets to stable pointers after all reallocs have finished. */
  for (uint32_t i = 0; i < len; i++) {
    if (in_arena[i]) items[i].source = arena + offsets[i];
  }

  if (reuse_state) {
    reuse_state->batch_arena = arena;
    reuse_state->batch_arena_cap = arena_cap;
  } else if (owned_arena_io) {
    *owned_arena_io = arena;
    if (owned_arena_cap_io) *owned_arena_cap_io = arena_cap;
  } else {
    free(arena);
  }

  if (src_vals != stack_vals) free(src_vals);
  if (offsets != stack_offsets) free(offsets);
  if (in_arena != stack_in_arena) free(in_arena);
  *items_out = items;
  *count_out = len;
  return true;

fail:
  if (reuse_state) {
    store_sync_arena(reuse_state, arena, arena_cap);
  } else if (owned_arena_io) {
    *owned_arena_io = arena;
    if (owned_arena_cap_io) *owned_arena_cap_io = arena_cap;
  } else {
    free(arena);
  }
  if (src_vals != stack_vals) free(src_vals);
  if (offsets != stack_offsets) free(offsets);
  if (in_arena != stack_in_arena) free(in_arena);
  tmt_dts_batch_free_items(items, len);
  free(items);
  return false;
}

/* Finalizes batch outputs on the main thread (running V8 syntax verification for NATIVE_V8 items).
 * When `return_snapshots` is true (async batch), items needing JS fallback/DEFER receive
 * `[dtsOrNull, arenaSnapshotBuf]` so JS never needs a redundant pre-copy of all inputs. */
static bool finalize_batch_results(
  napi_env env,
  tmt_dts_batch_item_t *items,
  size_t count,
  bool return_snapshots,
  napi_value *out_arr
) {
  if (napi_create_array_with_length(env, count, out_arr) != napi_ok) return false;
  for (size_t i = 0; i < count; i++) {
    napi_value elem = NULL;
    if (items[i].status == TMT_DTS_BATCH_INVALID_UTF8) {
      if (napi_get_boolean(env, false, &elem) != napi_ok) return false;
    } else if (items[i].dts == NULL) {
      if (return_snapshots && items[i].source != NULL) {
        napi_value null_val, snap_buf;
        if (napi_get_null(env, &null_val) != napi_ok ||
            napi_create_buffer_copy(env, items[i].size, (const void *)items[i].source, NULL, &snap_buf) != napi_ok ||
            napi_create_array_with_length(env, 2, &elem) != napi_ok ||
            napi_set_element(env, elem, 0, null_val) != napi_ok ||
            napi_set_element(env, elem, 1, snap_buf) != napi_ok) {
          return false;
        }
      } else if (napi_get_null(env, &elem) != napi_ok) {
        return false;
      }
    } else {
      bool verified = (items[i].status == TMT_DTS_BATCH_NATIVE_VERIFIED);
#ifdef TMT_V8_VALIDATOR
      if (!verified && items[i].status == TMT_DTS_BATCH_NATIVE_V8 && items[i].stripped_js != NULL) {
        verified = tmt_valid_module_source_latin1(items[i].stripped_js, items[i].stripped_len);
      }
#endif
      napi_value str_val;
      const napi_status s_ok = items[i].ascii
        ? napi_create_string_latin1(env, items[i].dts, items[i].dts_len, &str_val)
        : napi_create_string_utf8(env, items[i].dts, items[i].dts_len, &str_val);
      if (s_ok != napi_ok) return false;
      if (verified) {
        elem = str_val;
      } else if (return_snapshots) {
        napi_value snap_buf;
        if (napi_create_buffer_copy(env, items[i].size, items[i].source ? (const void *)items[i].source : (const void *)"", NULL, &snap_buf) != napi_ok ||
            napi_create_array_with_length(env, 2, &elem) != napi_ok ||
            napi_set_element(env, elem, 0, str_val) != napi_ok ||
            napi_set_element(env, elem, 1, snap_buf) != napi_ok) {
          return false;
        }
      } else {
        if (napi_create_array_with_length(env, 1, &elem) != napi_ok ||
            napi_set_element(env, elem, 0, str_val) != napi_ok) {
          return false;
        }
      }
    }
    if (napi_set_element(env, *out_arr, (uint32_t)i, elem) != napi_ok) return false;
  }
  return true;
}

static napi_value emit_declarations_batch_sync(napi_env env, napi_callback_info info) {
  napi_value args[3], result;
  size_t argc = 3;
  uint32_t concurrency = 1;
  addon_state *state = NULL;
  NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
  if (argc != 3) goto error;
  NAPI(napi_get_value_uint32(env, args[2], &concurrency));
  napi_get_instance_data(env, (void **)&state);

  tmt_dts_batch_item_t *items = NULL;
  size_t count = 0;
  uint8_t *owned_arena = NULL;
  size_t owned_arena_cap = 0;
  if (!extract_batch_items(env, args[0], args[1], true, state, &items, &count,
                           state ? NULL : &owned_arena, state ? NULL : &owned_arena_cap)) {
    free(owned_arena);
    goto error;
  }

#ifdef TMT_V8_VALIDATOR
  tmt_dts_batch_run_pipelined(items, count, concurrency, tmt_valid_module_source_latin1);
#else
  tmt_dts_batch_run(items, count, concurrency);
#endif
  const bool built = finalize_batch_results(env, items, count, false, &result);
  tmt_dts_batch_free_items(items, count);
  free(items);
  free(owned_arena);
  if (state) store_sync_arena(state, state->batch_arena, state->batch_arena_cap);
  if (!built) goto error;
  return result;
error:
  napi_throw_type_error(env, NULL, "Expected (sources[], tsxFlags[], concurrency)");
  return NULL;
}

struct dts_batch_async_s {
  napi_async_work work;
  napi_ref cb_ref;
#ifndef _WIN32
  addon_state *state;
  napi_threadsafe_function tsfn;
  dts_batch_async_t *next_active;
  bool tsfn_queued;
  bool tsfn_released;
#endif
  tmt_dts_batch_item_t *items;
  uint8_t *arena;
  size_t arena_cap;
  size_t count;
  uint32_t concurrency;
};

static void dts_batch_execute(napi_env env, void *data) {
  (void)env;
  dts_batch_async_t *ctx = (dts_batch_async_t *)data;
  tmt_dts_batch_run(ctx->items, ctx->count, ctx->concurrency);
}

static void dts_batch_finish(napi_env env, napi_status status, dts_batch_async_t *ctx) {
  napi_ref cb_ref = ctx->cb_ref;
  ctx->cb_ref = NULL;

  napi_value result = NULL;
  napi_value err = NULL;
  const bool ok = (status == napi_ok && finalize_batch_results(env, ctx->items, ctx->count, true, &result));
  if (!ok) {
    bool pending = false;
    if (napi_is_exception_pending(env, &pending) == napi_ok && pending) {
      napi_get_and_clear_last_exception(env, &err);
    }
    if (!err) {
      napi_value msg;
      if (napi_create_string_utf8(env, "Native batch declaration emission failed", NAPI_AUTO_LENGTH, &msg) == napi_ok) {
        napi_create_error(env, NULL, msg, &err);
      }
    }
    if (!err) {
      napi_get_undefined(env, &err);
    }
  }

  tmt_dts_batch_free_items(ctx->items, ctx->count);
  free(ctx->items);
  addon_state *state = NULL;
  napi_get_instance_data(env, (void **)&state);
  if (state && !state->async_arena && ctx->arena && ctx->arena_cap <= 8U * 1024U * 1024U) {
    state->async_arena = ctx->arena;
    state->async_arena_cap = ctx->arena_cap;
  } else {
    free(ctx->arena);
  }
  if (ctx->work) napi_delete_async_work(env, ctx->work);
  free(ctx);

  if (cb_ref) {
    napi_value cb = NULL, undef = NULL, null_val = NULL;
    const bool got_cb = (napi_get_reference_value(env, cb_ref, &cb) == napi_ok && cb != NULL);
    napi_delete_reference(env, cb_ref);
    if (got_cb && napi_get_undefined(env, &undef) == napi_ok && napi_get_null(env, &null_val) == napi_ok) {
      napi_value argv[2];
      argv[0] = ok ? null_val : err;
      argv[1] = ok ? result : undef;
      napi_call_function(env, undef, cb, 2, argv, NULL);
    }
  }
}

static void dts_batch_complete(napi_env env, napi_status status, void *data) {
  dts_batch_finish(env, status, (dts_batch_async_t *)data);
}

#ifndef _WIN32
static void unlink_active_ctx(addon_state *state, dts_batch_async_t *ctx) {
  if (!state) return;
  dts_batch_async_t **pp = &state->dts_async_active_head;
  while (*pp) {
    if (*pp == ctx) {
      *pp = ctx->next_active;
      ctx->next_active = NULL;
      return;
    }
    pp = &(*pp)->next_active;
  }
}

static void cleanup_dts_async_tsfn(void *arg) {
  addon_state *state = (addon_state *)arg;
  if (!state) return;

  if (state->dts_gate_inited) {
    pthread_mutex_lock(&state->dts_gate_mu);
    state->dts_gate_closing = true;
    /* Wait until every POSIX pool job for this env has finished and exited dts_batch_posix_on_done. */
    while (state->dts_gate_in_pool > 0) {
      pthread_cond_wait(&state->dts_gate_cv, &state->dts_gate_mu);
    }
    pthread_mutex_unlock(&state->dts_gate_mu);
  }

  /* Now no worker thread can access `state->dts_async_tsfn` or any `ctx` belonging to this env.
   * Delete any unsettled callback refs via napi_delete_reference (no JS call / no NAPI_PREAMBLE,
   * so Node 22/24/26 always frees them cleanly even on worker.terminate()). */
  dts_batch_async_t *cur = state->dts_async_active_head;
  state->dts_async_active_head = NULL;
  while (cur) {
    dts_batch_async_t *next = cur->next_active;
    cur->next_active = NULL;
    if (cur->cb_ref && state->env) {
      napi_delete_reference(state->env, cur->cb_ref);
      cur->cb_ref = NULL;
    }
    tmt_dts_batch_free_items(cur->items, cur->count);
    free(cur->items);
    cur->items = NULL;
    cur->count = 0;
    free(cur->arena);
    cur->arena = NULL;
    cur->arena_cap = 0;
    if (state->dts_async_tsfn && !cur->tsfn_released) {
      napi_release_threadsafe_function(state->dts_async_tsfn, napi_tsfn_release);
      cur->tsfn_released = true;
    }
    if (!cur->tsfn_queued) {
      /* Not queued in TSFN; free immediately. Queued entries are freed by dts_batch_tsfn_call_js(NULL). */
      free(cur);
    }
    cur = next;
  }

  if (state->dts_async_tsfn) {
    napi_release_threadsafe_function(state->dts_async_tsfn, napi_tsfn_abort);
    state->dts_async_tsfn = NULL;
  }
  state->dts_async_inflight = 0;
}

static void dts_batch_tsfn_call_js(napi_env env, napi_value js_cb, void *context, void *data) {
  (void)js_cb;
  (void)context;
  dts_batch_async_t *ctx = (dts_batch_async_t *)data;
  if (!ctx) return;
  if (env == NULL) {
    /* Environment is tearing down; cleanup_dts_async_tsfn already deleted cb_ref and freed buffers. */
    tmt_dts_batch_free_items(ctx->items, ctx->count);
    free(ctx->items);
    free(ctx->arena);
    free(ctx);
    return;
  }
  addon_state *state = NULL;
  napi_get_instance_data(env, (void **)&state);
  if (state) {
    unlink_active_ctx(state, ctx);
    if (state->dts_async_inflight > 0) {
      state->dts_async_inflight--;
      if (state->dts_async_inflight == 0 && state->dts_async_tsfn) {
        if (napi_unref_threadsafe_function(env, state->dts_async_tsfn) != napi_ok) {
          state->dts_async_tsfn_disabled = true;
        }
      }
    }
  }
  dts_batch_finish(env, napi_ok, ctx);
}

static void dts_batch_posix_on_done(void *user_data) {
  dts_batch_async_t *ctx = (dts_batch_async_t *)user_data;
  addon_state *state = ctx->state;
  pthread_mutex_lock(&state->dts_gate_mu);
  if (!state->dts_gate_closing) {
    /* Capture tsfn and set flags BEFORE publishing `ctx` to the TSFN queue; once
     * napi_call_threadsafe_function returns napi_ok, the JS thread may immediately free `ctx`. */
    napi_threadsafe_function tsfn = ctx->tsfn;
    ctx->tsfn_queued = true;
    ctx->tsfn_released = true;
    const napi_status st = napi_call_threadsafe_function(tsfn, ctx, napi_tsfn_blocking);
    if (st == napi_ok) {
      napi_release_threadsafe_function(tsfn, napi_tsfn_release);
    } else {
      /* Not queued, so JS thread did not receive `ctx`; cleanup_dts_async_tsfn owns `ctx`.
       * Per Node-API contract, do not call release after napi_closing. */
      ctx->tsfn_queued = false;
      ctx->tsfn_released = (st == napi_closing);
    }
  }
  state->dts_gate_in_pool--;
  if (state->dts_gate_in_pool == 0 && state->dts_gate_closing) {
    pthread_cond_signal(&state->dts_gate_cv);
  }
  pthread_mutex_unlock(&state->dts_gate_mu);
}
#endif

static napi_value emit_declarations_batch_async(napi_env env, napi_callback_info info) {
  napi_value args[4], work_name, undef;
  size_t argc = 4;
  uint32_t concurrency = 1;
  napi_valuetype cb_type;
  addon_state *state = NULL;
  NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
  if (argc != 4) goto error;
  NAPI(napi_get_value_uint32(env, args[2], &concurrency));
  NAPI(napi_typeof(env, args[3], &cb_type));
  if (cb_type != napi_function) goto error;
  napi_get_instance_data(env, (void **)&state);

  dts_batch_async_t *ctx = calloc(1, sizeof(dts_batch_async_t));
  if (!ctx) goto error;
  ctx->concurrency = concurrency;
  if (state && state->async_arena) {
    ctx->arena = state->async_arena;
    ctx->arena_cap = state->async_arena_cap;
    state->async_arena = NULL;
    state->async_arena_cap = 0;
  }
  if (!extract_batch_items(env, args[0], args[1], false, NULL, &ctx->items, &ctx->count, &ctx->arena, &ctx->arena_cap)) {
    if (state && !state->async_arena && ctx->arena && ctx->arena_cap <= 8U * 1024U * 1024U) {
      state->async_arena = ctx->arena;
      state->async_arena_cap = ctx->arena_cap;
    } else {
      free(ctx->arena);
    }
    free(ctx);
    goto error;
  }
  if (napi_create_reference(env, args[3], 1, &ctx->cb_ref) != napi_ok) {
    tmt_dts_batch_free_items(ctx->items, ctx->count);
    free(ctx->items);
    free(ctx->arena);
    free(ctx);
    goto error;
  }

#ifndef _WIN32
  /* Fast path: dispatch directly to the persistent POSIX worker pool via reusable TSFN,
   * bypassing the libuv threadpool hop. Falls back to napi_async_work when the pool is busy,
   * during async_hooks.init re-entrancy, or if TSFN setup fails. */
  if (state && state->dts_gate_inited && !state->dts_async_tsfn_disabled &&
      !state->dts_async_tsfn_initializing && !state->dts_gate_closing && ctx->count > 0) {
    if (!state->dts_async_tsfn) {
      /* Guard against synchronous re-entrancy from async_hooks.init during TSFN creation. */
      state->dts_async_tsfn_initializing = true;
      napi_value tsfn_name;
      napi_threadsafe_function tsfn = NULL;
      if (napi_create_string_utf8(env, "pulsec.dtsBatchAsync", NAPI_AUTO_LENGTH, &tsfn_name) == napi_ok &&
          napi_create_threadsafe_function(env, NULL, NULL, tsfn_name, 0, 1, NULL, NULL, NULL,
                                          dts_batch_tsfn_call_js, &tsfn) == napi_ok) {
        if (napi_unref_threadsafe_function(env, tsfn) == napi_ok &&
            napi_add_env_cleanup_hook(env, cleanup_dts_async_tsfn, state) == napi_ok) {
          state->dts_async_tsfn = tsfn;
        } else {
          napi_release_threadsafe_function(tsfn, napi_tsfn_abort);
          state->dts_async_tsfn_disabled = true;
        }
      } else {
        state->dts_async_tsfn_disabled = true;
      }
      state->dts_async_tsfn_initializing = false;
    }
    if (state->dts_async_tsfn && napi_acquire_threadsafe_function(state->dts_async_tsfn) == napi_ok) {
      bool ref_ok = true;
      if (state->dts_async_inflight == 0) {
        ref_ok = (napi_ref_threadsafe_function(env, state->dts_async_tsfn) == napi_ok);
      }
      if (ref_ok) {
        state->dts_async_inflight++;
        ctx->state = state;
        ctx->tsfn = state->dts_async_tsfn;
        ctx->next_active = state->dts_async_active_head;
        state->dts_async_active_head = ctx;
        pthread_mutex_lock(&state->dts_gate_mu);
        state->dts_gate_in_pool++;
        pthread_mutex_unlock(&state->dts_gate_mu);
        if (tmt_dts_batch_submit_async(ctx->items, ctx->count, ctx->concurrency, dts_batch_posix_on_done, ctx)) {
          NAPI(napi_get_undefined(env, &undef));
          return undef;
        }
        pthread_mutex_lock(&state->dts_gate_mu);
        state->dts_gate_in_pool--;
        pthread_mutex_unlock(&state->dts_gate_mu);
        unlink_active_ctx(state, ctx);
        ctx->state = NULL;
        ctx->tsfn = NULL;
        state->dts_async_inflight--;
        if (state->dts_async_inflight == 0) {
          if (napi_unref_threadsafe_function(env, state->dts_async_tsfn) != napi_ok) {
            state->dts_async_tsfn_disabled = true;
          }
        }
      }
      napi_release_threadsafe_function(state->dts_async_tsfn, napi_tsfn_release);
    }
  }
#endif

  if (napi_create_string_utf8(env, "pulsec.emitDeclarationsBatch", NAPI_AUTO_LENGTH, &work_name) != napi_ok ||
      napi_create_async_work(env, NULL, work_name, dts_batch_execute, dts_batch_complete, ctx, &ctx->work) != napi_ok ||
      napi_queue_async_work(env, ctx->work) != napi_ok) {
    if (ctx->work) napi_delete_async_work(env, ctx->work);
    if (ctx->cb_ref) napi_delete_reference(env, ctx->cb_ref);
    tmt_dts_batch_free_items(ctx->items, ctx->count);
    free(ctx->items);
    free(ctx->arena);
    free(ctx);
    napi_throw_error(env, NULL, "Failed to queue native batch work");
    return NULL;
  }
  NAPI(napi_get_undefined(env, &undef));
  return undef;
error:
  napi_throw_type_error(env, NULL, "Expected (sources[], tsxFlags[], concurrency, callback)");
  return NULL;
}

#endif /* !C2PULSE */
#endif /* !TMT_DIRECT */

#ifndef C2PULSE
static napi_value leading_triple_slash(napi_env env, napi_callback_info info) {
  napi_value arg, result;
  size_t argc = 1, size;
  void *source;
  NAPI(napi_get_cb_info(env, info, &argc, &arg, NULL, NULL));
  if (argc != 1) goto error;
  NAPI(napi_get_buffer_info(env, arg, &source, &size));
  bool directive;
  if (size > source_limit) {
    /* Oversized input never reaches the emitters. Report any triple slash as the caller's scan did. */
    directive = false;
    for (size_t index = 0; index + 2 < size && !directive; index++) {
      directive = !memcmp((const char *)source + index, "///", 3);
    }
  } else directive = tmt_leading_triple_slash(source, (uint32_t)size);
  /* 0 for no directive, 1 for notes and well-formed references only, 2 for anything else. */
  NAPI(napi_create_uint32(env, !directive ? 0 : size <= source_limit && tmt_triple_slash(source, (uint32_t)size) == TMT_TRIPLE_SLASH_PLAIN ? 1 : 2, &result));
  return result;
error:
  napi_throw_type_error(env, NULL, "Expected a source buffer");
  return NULL;
}

static napi_value leading_directive(napi_env env, napi_callback_info info) {
  napi_value arg, result;
  size_t argc = 1, size;
  void *source;
  NAPI(napi_get_cb_info(env, info, &argc, &arg, NULL, NULL));
  if (argc != 1) goto error;
  NAPI(napi_get_buffer_info(env, arg, &source, &size));
  const bool directive = size > source_limit || tmt_leading_directive(source, (uint32_t)size);
  NAPI(napi_get_boolean(env, directive, &result));
  return result;
error:
  napi_throw_type_error(env, NULL, "Expected a source buffer");
  return NULL;
}

#ifdef TMT_V8_VALIDATOR
/* True when process.versions.modules is the ABI this file was compiled against. */
static bool built_for_running_abi(napi_env env) {
  napi_value global, process, versions, modules;
  char running[sizeof(NODE_STRINGIFY(NODE_MODULE_VERSION)) + 1];
  size_t length;
  return napi_get_global(env, &global) == napi_ok &&
    napi_get_named_property(env, global, "process", &process) == napi_ok &&
    napi_get_named_property(env, process, "versions", &versions) == napi_ok &&
    napi_get_named_property(env, versions, "modules", &modules) == napi_ok &&
    napi_get_value_string_utf8(env, modules, running, sizeof(running), &length) == napi_ok &&
    strcmp(running, NODE_STRINGIFY(NODE_MODULE_VERSION)) == 0;
}
#endif

#ifndef TMT_DIRECT
static napi_value certify_erasure(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
  if (argc < 2) goto error;
  void *src_ptr = NULL, *out_ptr = NULL;
  size_t src_len = 0, out_len = 0;
  NAPI(napi_get_buffer_info(env, args[0], &src_ptr, &src_len));
  NAPI(napi_get_buffer_info(env, args[1], &out_ptr, &out_len));
  const char *label = "unsupported";
  if (src_len > 0 && src_len <= source_limit &&
      unshared_buffer(env, args[0]) && unshared_buffer(env, args[1])) {
    uint8_t dummy = 0;
    TmtPulseValidator_tape tape = { 0 };
    tape.source = (uint8_t *)src_ptr;
    tape.size = (uint32_t)src_len;
    /* If out_len exceeds source_limit it cannot equal src_len; pass empty slice so the
     * verified validator still classifies whether the input is in the certified subset.
     * Also copy output if [src_ptr, src_ptr+src_len) overlaps [out_ptr, out_ptr+out_len)
     * so Pulse's disjointness precondition (pts_to source #1.0R ** pts_to output #po) holds. */
    uint8_t *out_copy = NULL;
    uint8_t *out_bytes = &dummy;
    uint32_t out_width = 0U;
    if (out_len > 0 && out_len <= source_limit) {
      const uintptr_t s0 = (uintptr_t)src_ptr;
      const uintptr_t s1 = s0 + src_len;
      const uintptr_t o0 = (uintptr_t)out_ptr;
      const uintptr_t o1 = o0 + out_len;
      if (s0 < o1 && o0 < s1) {
        out_copy = (uint8_t *)malloc(out_len);
        if (!out_copy) goto error;
        memcpy(out_copy, out_ptr, out_len);
        out_bytes = out_copy;
      } else {
        out_bytes = (uint8_t *)out_ptr;
      }
      out_width = (uint32_t)out_len;
    }
    uint8_t status = TmtPulseValidator_validate_erased_module(tape, out_bytes, out_width);
    free(out_copy);
    if (status == 0U) label = "certified";
    else if (status == 2U) label = "rejected";
  }
  napi_value result = NULL;
  NAPI(napi_create_string_utf8(env, label, NAPI_AUTO_LENGTH, &result));
  return result;
error:
  napi_throw_error(env, NULL, "Native erasure certification arguments failed");
  return NULL;
}

/*
 * analyzeModuleRaw(source, opts?):
 * Fast single-pass native import/export & dependency analyzer.
 * Accepts a JS string or Buffer/Uint8Array and returns a flat Uint32Array:
 *   [module_flags, record_count, rec0_w0..rec0_w7, ...]
 * When `source` is a JS string, offsets are automatically converted to UTF-16 code units
 * if any non-ASCII byte is present, so `source.slice(start, end)` works directly.
 */
static void an_free_external_buf(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  free(data);
}

static napi_value analyze_module_raw(napi_env env, napi_callback_info info) {
  napi_value args[2], result, arraybuf;
  size_t argc = 2;
  NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
  if (argc < 1) {
    napi_throw_type_error(env, NULL, "Expected a source string or Uint8Array");
    return NULL;
  }

  uint32_t opts = TMT_AN_OPT_CJS;
  if (argc >= 2) {
    napi_valuetype ot;
    NAPI(napi_typeof(env, args[1], &ot));
    if (ot == napi_number) {
      NAPI(napi_get_value_uint32(env, args[1], &opts));
    }
  }

  napi_valuetype vtype;
  NAPI(napi_typeof(env, args[0], &vtype));

  uint8_t stack_src[32768];
  uint8_t *heap_src = NULL;
  const uint8_t *src = NULL;
  uint32_t src_len = 0;

  if (vtype == napi_string) {
    size_t utf16_len = 0, utf8_len = 0;
    NAPI(napi_get_value_string_utf16(env, args[0], NULL, 0, &utf16_len));
    if (utf16_len <= (sizeof(stack_src) - 1U) / 3U) {
      /* Fast single-pass UTF-8 extraction directly into stack buffer (guaranteed to fit). */
      NAPI(napi_get_value_string_utf8(env, args[0], (char *)stack_src, sizeof(stack_src), &utf8_len));
      src = stack_src;
    } else {
      NAPI(napi_get_value_string_utf8(env, args[0], NULL, 0, &utf8_len));
      if (utf8_len > 0x7FFFFFFFU) {
        napi_throw_range_error(env, NULL, "Source exceeds maximum supported length");
        return NULL;
      }
      if (utf8_len < sizeof(stack_src)) {
        NAPI(napi_get_value_string_utf8(env, args[0], (char *)stack_src, sizeof(stack_src), &utf8_len));
        src = stack_src;
      } else {
        heap_src = (uint8_t *)malloc(utf8_len + 1U);
        if (!heap_src) {
          napi_throw_error(env, "ERR_MEMORY_ALLOCATION_FAILED", "Out of memory");
          return NULL;
        }
        if (napi_get_value_string_utf8(env, args[0], (char *)heap_src, utf8_len + 1U, &utf8_len) != napi_ok) {
          free(heap_src);
          goto error;
        }
        src = heap_src;
      }
    }
    src_len = (uint32_t)utf8_len;
    opts |= TMT_AN_OPT_UTF16_OFFS;
    if (utf8_len != utf16_len) opts |= TMT_AN_OPT_HAS_NON_ASCII;
  } else {
    bool is_buf = false;
    bool is_ta = false;
    void *data = NULL;
    size_t byte_len = 0;
    NAPI(napi_is_buffer(env, args[0], &is_buf));
    if (is_buf) {
      NAPI(napi_get_buffer_info(env, args[0], &data, &byte_len));
    } else {
      NAPI(napi_is_typedarray(env, args[0], &is_ta));
      if (!is_ta) {
        napi_throw_type_error(env, NULL, "Expected a source string or Uint8Array");
        return NULL;
      }
      napi_typedarray_type ta_type;
      size_t elem_len = 0;
      napi_value ab;
      size_t ab_off = 0;
      NAPI(napi_get_typedarray_info(env, args[0], &ta_type, &elem_len, &data, &ab, &ab_off));
      if (ta_type != napi_uint8_array) {
        napi_throw_type_error(env, NULL, "Expected a Uint8Array");
        return NULL;
      }
      byte_len = elem_len;
    }
    if (byte_len > TMT_AN_MAX_SOURCE_SIZE) {
      napi_throw_range_error(env, NULL, "Source exceeds maximum supported length");
      return NULL;
    }
    src = (const uint8_t *)data;
    src_len = (uint32_t)byte_len;
  }

  tmt_an_result_t res;
  bool ok = tmt_analyze_module(src, src_len, opts, &res);
  free(heap_src);
  if (!ok) {
    napi_throw_error(env, "ERR_MEMORY_ALLOCATION_FAILED", "Analyzer out of memory");
    return NULL;
  }

  if (res.buf.count > (UINT32_MAX - TMT_AN_HEADER_WORDS) / TMT_AN_RECORD_WORDS) {
    tmt_an_result_free(&res);
    napi_throw_range_error(env, NULL, "Analyzer record count overflow");
    return NULL;
  }
  size_t total_words = (size_t)TMT_AN_HEADER_WORDS + (size_t)res.buf.count * (size_t)TMT_AN_RECORD_WORDS;
  if (total_words > SIZE_MAX / sizeof(uint32_t)) {
    tmt_an_result_free(&res);
    napi_throw_range_error(env, NULL, "Analyzer output size overflow");
    return NULL;
  }
  void *out_data = NULL;
  if (napi_create_arraybuffer(env, total_words * sizeof(uint32_t), &out_data, &arraybuf) != napi_ok) {
    tmt_an_result_free(&res);
    goto error;
  }
  uint32_t *out_words = (uint32_t *)out_data;
  out_words[0] = res.module_flags;
  out_words[1] = res.buf.count;
  if (res.buf.count > 0) {
    memcpy(out_words + TMT_AN_HEADER_WORDS, res.buf.data,
           (size_t)res.buf.count * (size_t)TMT_AN_RECORD_WORDS * sizeof(uint32_t));
  }
  tmt_an_result_free(&res);
  NAPI(napi_create_typedarray(env, napi_uint32_array, total_words, arraybuf, 0, &result));
  return result;
error: {
  bool pending = false;
  if (napi_is_exception_pending(env, &pending) != napi_ok || !pending) {
    napi_throw_error(env, NULL, "Failed to analyze module");
  }
  return NULL;
}
}

/*
 * analyzeBatchRaw(sources, optsArray?, concurrency?):
 * Parallel C11 analysis over an array of Buffer/Uint8Array or string inputs.
 * Returns an Array of Uint32Array results in matching slot order.
 */
static napi_value analyze_batch_raw(napi_env env, napi_callback_info info) {
  napi_value args[3], out_arr;
  size_t argc = 3;
  NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
  if (argc < 1) {
    napi_throw_type_error(env, NULL, "Expected an array of sources");
    return NULL;
  }

  bool is_arr = false;
  NAPI(napi_is_array(env, args[0], &is_arr));
  if (!is_arr) {
    napi_throw_type_error(env, NULL, "Expected an array of sources");
    return NULL;
  }

  uint32_t count = 0;
  NAPI(napi_get_array_length(env, args[0], &count));
  NAPI(napi_create_array_with_length(env, count, &out_arr));
  if (count == 0) return out_arr;

  bool has_opts_arr = false;
  if (argc >= 2) {
    napi_is_array(env, args[1], &has_opts_arr);
  }
  uint32_t concurrency = 4U;
  if (argc >= 3) {
    napi_valuetype ct;
    if (napi_typeof(env, args[2], &ct) == napi_ok && ct == napi_number) {
      napi_get_value_uint32(env, args[2], &concurrency);
    }
  }

  tmt_an_batch_item_t *items = (tmt_an_batch_item_t *)calloc(count, sizeof(tmt_an_batch_item_t));
  uint8_t **owned_strings = (uint8_t **)calloc(count, sizeof(uint8_t *));
  if (!items || !owned_strings) {
    free(items);
    free(owned_strings);
    napi_throw_error(env, "ERR_MEMORY_ALLOCATION_FAILED", "Out of memory");
    return NULL;
  }

  for (uint32_t i = 0; i < count; i++) {
    napi_value elem;
    if (napi_get_element(env, args[0], i, &elem) != napi_ok) goto cleanup_err;
    uint32_t opts = TMT_AN_OPT_CJS;
    if (has_opts_arr) {
      napi_value oe;
      if (napi_get_element(env, args[1], i, &oe) != napi_ok) goto cleanup_err;
      napi_valuetype ot;
      if (napi_typeof(env, oe, &ot) != napi_ok) goto cleanup_err;
      if (ot == napi_number) {
        if (napi_get_value_uint32(env, oe, &opts) != napi_ok) goto cleanup_err;
      }
    }
    napi_valuetype vt;
    if (napi_typeof(env, elem, &vt) != napi_ok) goto cleanup_err;
    if (vt == napi_string) {
      size_t ulen = 0, u16len = 0;
      if (napi_get_value_string_utf8(env, elem, NULL, 0, &ulen) != napi_ok) goto cleanup_err;
      if (napi_get_value_string_utf16(env, elem, NULL, 0, &u16len) != napi_ok) goto cleanup_err;
      if (ulen > TMT_AN_MAX_SOURCE_SIZE) {
        napi_throw_range_error(env, NULL, "Source exceeds maximum supported length");
        goto cleanup_err;
      }
      uint8_t *buf = (uint8_t *)malloc(ulen + 1U);
      if (!buf) goto cleanup_err;
      if (napi_get_value_string_utf8(env, elem, (char *)buf, ulen + 1U, &ulen) != napi_ok) {
        free(buf);
        goto cleanup_err;
      }
      owned_strings[i] = buf;
      items[i].source = buf;
      items[i].size = (uint32_t)ulen;
      opts |= TMT_AN_OPT_UTF16_OFFS;
      if (ulen != u16len) opts |= TMT_AN_OPT_HAS_NON_ASCII;
    } else {
      void *data = NULL;
      size_t blen = 0;
      bool is_buf = false;
      if (napi_is_buffer(env, elem, &is_buf) != napi_ok) goto cleanup_err;
      if (is_buf) {
        if (napi_get_buffer_info(env, elem, &data, &blen) != napi_ok) goto cleanup_err;
      } else {
        napi_typedarray_type tt;
        napi_value ab;
        size_t ab_off = 0;
        if (napi_get_typedarray_info(env, elem, &tt, &blen, &data, &ab, &ab_off) != napi_ok || tt != napi_uint8_array) {
          goto cleanup_err;
        }
      }
      if (blen > TMT_AN_MAX_SOURCE_SIZE) {
        napi_throw_range_error(env, NULL, "Source exceeds maximum supported length");
        goto cleanup_err;
      }
      /* Snapshot input bytes into an owned immutable copy before worker threads start,
       * preventing JS getter detach races or SharedArrayBuffer concurrent mutation. */
      uint8_t *copy = (uint8_t *)malloc(blen ? blen : 1U);
      if (!copy) goto cleanup_err;
      if (blen > 0 && data) memcpy(copy, data, blen);
      owned_strings[i] = copy;
      items[i].source = copy;
      items[i].size = (uint32_t)blen;
    }
    items[i].opts = opts;
  }

  tmt_analyze_batch(items, count, concurrency);

  for (uint32_t i = 0; i < count; i++) {
    if (items[i].error_code != 0 || !items[i].words) {
      napi_value nv;
      if (napi_get_null(env, &nv) != napi_ok) goto cleanup_err;
      if (napi_set_element(env, out_arr, i, nv) != napi_ok) goto cleanup_err;
      continue;
    }
    napi_value ab, ta;
    void *ab_data = NULL;
    size_t nbytes = (size_t)items[i].word_count * sizeof(uint32_t);
    if (napi_create_arraybuffer(env, nbytes, &ab_data, &ab) != napi_ok) goto cleanup_err;
    memcpy(ab_data, items[i].words, nbytes);
    if (napi_create_typedarray(env, napi_uint32_array, items[i].word_count, ab, 0, &ta) != napi_ok) goto cleanup_err;
    if (napi_set_element(env, out_arr, i, ta) != napi_ok) goto cleanup_err;
  }

  tmt_analyze_batch_free(items, count);
  for (uint32_t i = 0; i < count; i++) free(owned_strings[i]);
  free(owned_strings);
  free(items);
  return out_arr;

cleanup_err:
  tmt_analyze_batch_free(items, count);
  for (uint32_t i = 0; i < count; i++) free(owned_strings[i]);
  free(owned_strings);
  free(items);
error: {
  bool pending = false;
  if (napi_is_exception_pending(env, &pending) != napi_ok || !pending) {
    napi_throw_error(env, NULL, "Failed to analyze batch");
  }
  return NULL;
}
}

/*
 * analyzeFilesRaw(paths, optsArray?, concurrency?, keepSource?):
 * Parallel C11 disk I/O + SIMD analysis over an array of file paths.
 * Returns { words: Array<Uint32Array | null>, sources?: Array<Buffer | null>, errors: Int32Array }.
 */
static napi_value analyze_files_raw(napi_env env, napi_callback_info info) {
  napi_value args[4], out_obj, words_arr, sources_arr = NULL, err_ab, err_ta;
  size_t argc = 4;
  NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
  if (argc < 1) {
    napi_throw_type_error(env, NULL, "Expected an array of file paths");
    return NULL;
  }
  bool is_arr = false;
  NAPI(napi_is_array(env, args[0], &is_arr));
  if (!is_arr) {
    napi_throw_type_error(env, NULL, "Expected an array of file paths");
    return NULL;
  }

  uint32_t count = 0;
  NAPI(napi_get_array_length(env, args[0], &count));
  bool has_opts_arr = false;
  if (argc >= 2) napi_is_array(env, args[1], &has_opts_arr);
  uint32_t concurrency = 4U;
  if (argc >= 3) {
    napi_valuetype ct;
    if (napi_typeof(env, args[2], &ct) == napi_ok && ct == napi_number) {
      napi_get_value_uint32(env, args[2], &concurrency);
    }
  }
  bool keep_source = true;
  if (argc >= 4) {
    napi_valuetype kt;
    if (napi_typeof(env, args[3], &kt) == napi_ok && kt == napi_boolean) {
      napi_get_value_bool(env, args[3], &keep_source);
    }
  }

  NAPI(napi_create_object(env, &out_obj));
  NAPI(napi_create_array_with_length(env, count, &words_arr));
  if (keep_source) NAPI(napi_create_array_with_length(env, count, &sources_arr));
  void *err_data = NULL;
  NAPI(napi_create_arraybuffer(env, (size_t)count * sizeof(int32_t), &err_data, &err_ab));
  NAPI(napi_create_typedarray(env, napi_int32_array, count, err_ab, 0, &err_ta));
  int32_t *err_out = (int32_t *)err_data;

  if (count == 0) {
    NAPI(napi_set_named_property(env, out_obj, "words", words_arr));
    if (keep_source) NAPI(napi_set_named_property(env, out_obj, "sources", sources_arr));
    NAPI(napi_set_named_property(env, out_obj, "errors", err_ta));
    return out_obj;
  }

  tmt_an_batch_item_t *items = (tmt_an_batch_item_t *)calloc(count, sizeof(tmt_an_batch_item_t));
  char **owned_paths = (char **)calloc(count, sizeof(char *));
  if (!items || !owned_paths) {
    free(items);
    free(owned_paths);
    napi_throw_error(env, "ERR_MEMORY_ALLOCATION_FAILED", "Out of memory");
    return NULL;
  }

  for (uint32_t i = 0; i < count; i++) {
    napi_value pe;
    if (napi_get_element(env, args[0], i, &pe) != napi_ok) goto cleanup_err;
    size_t plen = 0;
    if (napi_get_value_string_utf8(env, pe, NULL, 0, &plen) != napi_ok) goto cleanup_err;
    char *pbuf = (char *)malloc(plen + 1U);
    if (!pbuf) goto cleanup_err;
    if (napi_get_value_string_utf8(env, pe, pbuf, plen + 1U, &plen) != napi_ok) {
      free(pbuf);
      goto cleanup_err;
    }
    owned_paths[i] = pbuf;
    items[i].path = pbuf;
    items[i].keep_source = keep_source;
    uint32_t opts = TMT_AN_OPT_CJS;
    if (has_opts_arr) {
      napi_value oe;
      if (napi_get_element(env, args[1], i, &oe) != napi_ok) goto cleanup_err;
      napi_valuetype ot;
      if (napi_typeof(env, oe, &ot) != napi_ok) goto cleanup_err;
      if (ot == napi_number) {
        if (napi_get_value_uint32(env, oe, &opts) != napi_ok) goto cleanup_err;
      }
    }
    items[i].opts = opts;
  }

  tmt_analyze_batch(items, count, concurrency);

  for (uint32_t i = 0; i < count; i++) {
    err_out[i] = items[i].error_code;
    if (items[i].error_code != 0 || !items[i].words) {
      napi_value nv;
      if (napi_get_null(env, &nv) != napi_ok) goto cleanup_err;
      if (napi_set_element(env, words_arr, i, nv) != napi_ok) goto cleanup_err;
      if (keep_source && napi_set_element(env, sources_arr, i, nv) != napi_ok) goto cleanup_err;
      continue;
    }
    napi_value ab, ta;
    void *ab_data = NULL;
    size_t nbytes = (size_t)items[i].word_count * sizeof(uint32_t);
    if (napi_create_arraybuffer(env, nbytes, &ab_data, &ab) != napi_ok) goto cleanup_err;
    memcpy(ab_data, items[i].words, nbytes);
    if (napi_create_typedarray(env, napi_uint32_array, items[i].word_count, ab, 0, &ta) != napi_ok) goto cleanup_err;
    if (napi_set_element(env, words_arr, i, ta) != napi_ok) goto cleanup_err;

    if (keep_source) {
      napi_value sbuf;
      if (items[i].loaded_source) {
        if (napi_create_external_buffer(env, items[i].loaded_size, items[i].loaded_source, an_free_external_buf, NULL, &sbuf) != napi_ok) {
          goto cleanup_err;
        }
        /* Ownership transferred to V8 external buffer; prevent double-free in tmt_analyze_batch_free. */
        items[i].loaded_source = NULL;
      } else {
        if (napi_create_buffer(env, 0, NULL, &sbuf) != napi_ok) goto cleanup_err;
      }
      if (napi_set_element(env, sources_arr, i, sbuf) != napi_ok) goto cleanup_err;
    }
  }

  tmt_analyze_batch_free(items, count);
  for (uint32_t i = 0; i < count; i++) free(owned_paths[i]);
  free(owned_paths);
  free(items);

  NAPI(napi_set_named_property(env, out_obj, "words", words_arr));
  if (keep_source) NAPI(napi_set_named_property(env, out_obj, "sources", sources_arr));
  NAPI(napi_set_named_property(env, out_obj, "errors", err_ta));
  return out_obj;

cleanup_err:
  tmt_analyze_batch_free(items, count);
  for (uint32_t i = 0; i < count; i++) free(owned_paths[i]);
  free(owned_paths);
  free(items);
error: {
  bool pending = false;
  if (napi_is_exception_pending(env, &pending) != napi_ok || !pending) {
    napi_throw_error(env, NULL, "Failed to analyze files");
  }
  return NULL;
}
}
#endif

#ifndef TMT_DIRECT
typedef struct {
  napi_env env;
  napi_value read;
} CssReader;

static char *css_copy_string(napi_env env, napi_value value) {
  size_t n;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &n) != napi_ok || n == SIZE_MAX) return NULL;
  char *s = malloc(n + 1);
  if (!s) return NULL;
  if (napi_get_value_string_utf8(env, value, s, n + 1, NULL) != napi_ok || memchr(s, 0, n)) {
    free(s);
    return NULL;
  }
  return s;
}

static char *css_read_file(void *ctx, const char *path) {
  CssReader *reader = ctx;
  napi_env env = reader->env;
  napi_handle_scope scope;
  if (napi_open_handle_scope(env, &scope) != napi_ok) return NULL;
  napi_value arg, recv, value;
  char *source = NULL;
  if (napi_create_string_utf8(env, path, NAPI_AUTO_LENGTH, &arg) == napi_ok &&
      napi_get_undefined(env, &recv) == napi_ok &&
      napi_call_function(env, recv, reader->read, 1, &arg, &value) == napi_ok)
    source = css_copy_string(env, value);
  napi_close_handle_scope(env, scope);
  return source;
}

typedef enum { CSS_PARSE, CSS_MINIFY, CSS_BUNDLE } CssOp;
static CssOp css_parse_op = CSS_PARSE, css_minify_op = CSS_MINIFY, css_bundle_op = CSS_BUNDLE;

static napi_value css_export(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4], result;
  void *data;
  int32_t flags = 6;
  char *source = NULL, *outdir = NULL, *output = NULL;
  NAPI(napi_get_cb_info(env, info, &argc, args, NULL, &data));
  CssOp op = *(CssOp *)data;
  if (!argc || !(source = css_copy_string(env, args[0]))) goto error;
  if (op == CSS_PARSE) {
    output = tmt_css_parse(source, strlen(source));
  } else if (op == CSS_MINIFY) {
    if (argc > 1) NAPI(napi_get_value_int32(env, args[1], &flags));
    output = tmt_css_minify(source, strlen(source), flags);
  } else {
    if (argc < 4 || !(outdir = css_copy_string(env, args[2]))) goto error;
    NAPI(napi_get_value_int32(env, args[3], &flags));
    CssReader reader = { env, args[1] };
    output = tmt_css_bundle(source, css_read_file, &reader, outdir, flags);
  }
  if (!output) {
    bool pending = false;
    napi_is_exception_pending(env, &pending);
    if (!pending) napi_throw_error(env, NULL, op == CSS_BUNDLE ?
      "CSS bundle failed (unsupported import condition, import cycle or unreadable file)" : "CSS processing failed");
    goto error;
  }
  NAPI(napi_create_string_utf8(env, output, NAPI_AUTO_LENGTH, &result));
  free(output);
  free(outdir);
  free(source);
  return result;

error:
  free(output);
  free(outdir);
  free(source);
  bool pending = false;
  napi_is_exception_pending(env, &pending);
  if (!pending) napi_throw_type_error(env, NULL, "Invalid CSS arguments or allocation failure");
  return NULL;
}

/*
 * minifyJs(source, flags?, defineKeys?, defineVals?) -> string
 */
static napi_value minify_js_export(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    napi_throw_type_error(env, NULL, "minifyJs expects at least 1 argument");
    return NULL;
  }

  uint32_t flags = TMT_MIN_WHITESPACE | TMT_MIN_SYNTAX | TMT_MIN_IDENTIFIERS;
  if (argc >= 2) {
    napi_valuetype vt;
    if (napi_typeof(env, argv[1], &vt) == napi_ok && vt == napi_number) {
      napi_get_value_uint32(env, argv[1], &flags);
    }
  }

  /* Read all JS define arrays BEFORE borrowing Buffer/TypedArray memory from argv[0]
   * so JS getters/proxies on define arrays cannot invalidate the borrowed pointer. */
  tmt_min_define_t *defs = NULL;
  char **def_bufs = NULL;
  uint32_t def_count = 0;
  if (argc >= 4) {
    bool is_k = false, is_v = false;
    if (napi_is_array(env, argv[2], &is_k) == napi_ok && is_k &&
        napi_is_array(env, argv[3], &is_v) == napi_ok && is_v) {
      uint32_t klen = 0, vlen = 0;
      if (napi_get_array_length(env, argv[2], &klen) != napi_ok ||
          napi_get_array_length(env, argv[3], &vlen) != napi_ok) {
        napi_throw_error(env, NULL, "Failed to read define arrays");
        return NULL;
      }
      uint32_t n = klen < vlen ? klen : vlen;
      if (n > 0) {
        defs = (tmt_min_define_t *)calloc(n, sizeof(tmt_min_define_t));
        def_bufs = (char **)calloc((size_t)n * 2U, sizeof(char *));
        if (!defs || !def_bufs) {
          free(defs);
          free(def_bufs);
          napi_throw_error(env, NULL, "Out of memory");
          return NULL;
        }
        for (uint32_t i = 0; i < n; i++) {
          napi_value kv, vv;
          size_t kl = 0, vl = 0;
          if (napi_get_element(env, argv[2], i, &kv) != napi_ok ||
              napi_get_element(env, argv[3], i, &vv) != napi_ok ||
              napi_get_value_string_utf8(env, kv, NULL, 0, &kl) != napi_ok ||
              napi_get_value_string_utf8(env, vv, NULL, 0, &vl) != napi_ok) {
            for (uint32_t j = 0; j < def_count * 2U; j++) free(def_bufs[j]);
            free(def_bufs);
            free(defs);
            napi_throw_type_error(env, NULL, "define keys and values must be strings");
            return NULL;
          }
          char *kb = (char *)malloc(kl + 1U);
          char *vb = (char *)malloc(vl + 1U);
          if (!kb || !vb) {
            free(kb);
            free(vb);
            for (uint32_t j = 0; j < def_count * 2U; j++) free(def_bufs[j]);
            free(def_bufs);
            free(defs);
            napi_throw_error(env, NULL, "Out of memory");
            return NULL;
          }
          napi_get_value_string_utf8(env, kv, kb, kl + 1U, &kl);
          napi_get_value_string_utf8(env, vv, vb, vl + 1U, &vl);
          def_bufs[def_count * 2U] = kb;
          def_bufs[def_count * 2U + 1U] = vb;
          defs[def_count].key = kb;
          defs[def_count].key_len = (uint32_t)kl;
          defs[def_count].value = vb;
          defs[def_count].value_len = (uint32_t)vl;
          def_count++;
        }
      }
    }
  }

  const uint8_t *src = NULL;
  uint8_t *owned_src = NULL;
  size_t src_len = 0;
  napi_valuetype arg0_vt = napi_undefined;
  if (napi_typeof(env, argv[0], &arg0_vt) != napi_ok) {
    for (uint32_t i = 0; i < def_count * 2U; i++) free(def_bufs[i]);
    free(def_bufs);
    free(defs);
    napi_throw_type_error(env, NULL, "minifyJs expects a string, Buffer, or Uint8Array");
    return NULL;
  }
  if (arg0_vt != napi_string) {
    bool is_buf = false;
    if (napi_is_buffer(env, argv[0], &is_buf) == napi_ok && is_buf) {
      void *data = NULL;
      if (napi_get_buffer_info(env, argv[0], &data, &src_len) != napi_ok) {
        for (uint32_t i = 0; i < def_count * 2U; i++) free(def_bufs[i]);
        free(def_bufs);
        free(defs);
        napi_throw_error(env, NULL, "Failed to read Buffer");
        return NULL;
      }
      src = (const uint8_t *)data;
    } else {
      bool is_ta = false;
      if (napi_is_typedarray(env, argv[0], &is_ta) == napi_ok && is_ta) {
        napi_typedarray_type tat;
        void *data = NULL;
        napi_value ab;
        size_t byte_off = 0;
        if (napi_get_typedarray_info(env, argv[0], &tat, &src_len, &data, &ab, &byte_off) != napi_ok ||
            (tat != napi_uint8_array && tat != napi_uint8_clamped_array)) {
          for (uint32_t i = 0; i < def_count * 2U; i++) free(def_bufs[i]);
          free(def_bufs);
          free(defs);
          napi_throw_type_error(env, NULL, "minifyJs expects a string, Buffer, or Uint8Array");
          return NULL;
        }
        src = (const uint8_t *)data;
      } else {
        for (uint32_t i = 0; i < def_count * 2U; i++) free(def_bufs[i]);
        free(def_bufs);
        free(defs);
        napi_throw_type_error(env, NULL, "minifyJs expects a string, Buffer, or Uint8Array");
        return NULL;
      }
    }
  } else {
      void *raw_state = NULL;
      addon_state *state = NULL;
      if (napi_get_instance_data(env, &raw_state) == napi_ok) state = (addon_state *)raw_state;
      if (state) {
        if (state->utf8_cap == 0) {
          state->utf8_buf = (uint8_t *)malloc(262144U);
          if (state->utf8_buf) state->utf8_cap = 262144U;
        }
        if (state->utf8_buf && state->utf8_cap >= 8U) {
          size_t copied = 0;
          if (napi_get_value_string_utf8(env, argv[0], (char *)state->utf8_buf, state->utf8_cap, &copied) != napi_ok) {
            for (uint32_t i = 0; i < def_count * 2U; i++) free(def_bufs[i]);
            free(def_bufs);
            free(defs);
            napi_throw_error(env, NULL, "Failed to decode UTF-8 string");
            return NULL;
          }
          if (copied + 4U >= state->utf8_cap) {
            if (napi_get_value_string_utf8(env, argv[0], NULL, 0, &src_len) != napi_ok) {
              for (uint32_t i = 0; i < def_count * 2U; i++) free(def_bufs[i]);
              free(def_bufs);
              free(defs);
              napi_throw_error(env, NULL, "Failed to decode UTF-8 string");
              return NULL;
            }
            if (src_len > TMT_MIN_MAX_SOURCE_SIZE) {
              for (uint32_t i = 0; i < def_count * 2U; i++) free(def_bufs[i]);
              free(def_bufs);
              free(defs);
              napi_throw_range_error(env, NULL, "Source exceeds maximum supported size");
              return NULL;
            }
            if (src_len + 1U > state->utf8_cap) {
              size_t next_cap = src_len + 1U;
              if (next_cap < state->utf8_cap * 2U && state->utf8_cap <= (size_t)TMT_MIN_MAX_SOURCE_SIZE / 2U) {
                next_cap = state->utf8_cap * 2U;
              }
              uint8_t *grown = (uint8_t *)realloc(state->utf8_buf, next_cap);
              if (!grown) {
                for (uint32_t i = 0; i < def_count * 2U; i++) free(def_bufs[i]);
                free(def_bufs);
                free(defs);
                napi_throw_error(env, NULL, "Out of memory");
                return NULL;
              }
              state->utf8_buf = grown;
              state->utf8_cap = next_cap;
            }
            if (napi_get_value_string_utf8(env, argv[0], (char *)state->utf8_buf, state->utf8_cap, &copied) != napi_ok) {
              for (uint32_t i = 0; i < def_count * 2U; i++) free(def_bufs[i]);
              free(def_bufs);
              free(defs);
              napi_throw_error(env, NULL, "Failed to decode UTF-8 string");
              return NULL;
            }
          }
          src = state->utf8_buf;
          src_len = copied;
        }
      }
      if (!src) {
        if (napi_get_value_string_utf8(env, argv[0], NULL, 0, &src_len) != napi_ok) {
          for (uint32_t i = 0; i < def_count * 2U; i++) free(def_bufs[i]);
          free(def_bufs);
          free(defs);
          napi_throw_type_error(env, NULL, "minifyJs expects a string, Buffer, or Uint8Array");
          return NULL;
        }
        if (src_len > TMT_MIN_MAX_SOURCE_SIZE) {
          for (uint32_t i = 0; i < def_count * 2U; i++) free(def_bufs[i]);
          free(def_bufs);
          free(defs);
          napi_throw_range_error(env, NULL, "Source exceeds maximum supported size");
          return NULL;
        }
        owned_src = (uint8_t *)malloc(src_len + 1U);
        if (!owned_src) {
          for (uint32_t i = 0; i < def_count * 2U; i++) free(def_bufs[i]);
          free(def_bufs);
          free(defs);
          napi_throw_error(env, NULL, "Out of memory");
          return NULL;
        }
        size_t copied = 0;
        if (napi_get_value_string_utf8(env, argv[0], (char *)owned_src, src_len + 1U, &copied) != napi_ok) {
          free(owned_src);
          for (uint32_t i = 0; i < def_count * 2U; i++) free(def_bufs[i]);
          free(def_bufs);
          free(defs);
          napi_throw_error(env, NULL, "Failed to decode UTF-8 string");
          return NULL;
        }
        src = owned_src;
        src_len = copied;
      }
    }

  if (src_len > TMT_MIN_MAX_SOURCE_SIZE) {
    free(owned_src);
    for (uint32_t i = 0; i < def_count * 2U; i++) free(def_bufs[i]);
    free(def_bufs);
    free(defs);
    napi_throw_range_error(env, NULL, "Source exceeds maximum supported size");
    return NULL;
  }

  tmt_minify_opts_t mopts = { flags, defs, def_count };
  tmt_min_buf_t out;
  tmt_min_buf_init(&out);
  bool ok = tmt_minify_js(src, (uint32_t)src_len, &mopts, &out);

  for (uint32_t i = 0; i < def_count * 2U; i++) free(def_bufs[i]);
  free(def_bufs);
  free(defs);
  free(owned_src);

  if (!ok) {
    tmt_min_buf_free(&out);
    napi_throw_error(env, NULL, "Failed to minify JavaScript");
    return NULL;
  }

  napi_value result = NULL;
  napi_status st = create_source_string(env, out.data ? (const char *)out.data : "", out.len, &result);
  tmt_min_buf_free(&out);
  if (st != napi_ok) {
    napi_throw_error(env, NULL, "Failed to allocate minified string");
    return NULL;
  }
  return result;
}

/*
 * bundleNative(config) -> { chunks: [...], totalModules, liveModules }
 */
static napi_value bundle_native_export(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    napi_throw_type_error(env, NULL, "bundleNative expects a config object");
    return NULL;
  }

  napi_value cfg = argv[0];
  tmt_bnd_options_t opts;
  memset(&opts, 0, sizeof(opts));
  opts.format = TMT_BND_FMT_ESM;
  opts.flags = TMT_BND_OPT_TREESHAKE;
  opts.concurrency = 4U;

  char **owned_entries = NULL;
  char *owned_cwd = NULL;
  char *owned_global = NULL;
  char *owned_jsx_src = NULL;
  char *owned_jsx_err = NULL;
  char **owned_exts = NULL;
  char **owned_pairs = NULL;
  uint32_t owned_pair_count = 0;
  tmt_bnd_vfile_t *vfiles = NULL;
  char **owned_vpaths = NULL;
  uint8_t **owned_vdata = NULL;
  tmt_min_define_t *defs = NULL;
  char **owned_def_strs = NULL;
  napi_value v;
  bool has = false;

  /* entries: string[] */
  if (napi_has_named_property(env, cfg, "entries", &has) == napi_ok && has &&
      napi_get_named_property(env, cfg, "entries", &v) == napi_ok) {
    uint32_t elen = 0;
    if (napi_get_array_length(env, v, &elen) == napi_ok && elen > 0) {
      owned_entries = (char **)calloc(elen, sizeof(char *));
      if (!owned_entries) goto oom;
      for (uint32_t i = 0; i < elen; i++) {
        napi_value item;
        size_t sl = 0;
        if (napi_get_element(env, v, i, &item) != napi_ok ||
            napi_get_value_string_utf8(env, item, NULL, 0, &sl) != napi_ok) continue;
        char *buf = (char *)malloc(sl + 1U);
        if (!buf) goto oom;
        napi_get_value_string_utf8(env, item, buf, sl + 1U, &sl);
        owned_entries[opts.entry_count++] = buf;
      }
      opts.entries = (const char *const *)owned_entries;
    }
  }

  /* cwd: string */
  if (napi_has_named_property(env, cfg, "cwd", &has) == napi_ok && has &&
      napi_get_named_property(env, cfg, "cwd", &v) == napi_ok) {
    napi_valuetype vt;
    if (napi_typeof(env, v, &vt) == napi_ok && vt == napi_string) {
      size_t sl = 0;
      napi_get_value_string_utf8(env, v, NULL, 0, &sl);
      owned_cwd = (char *)malloc(sl + 1U);
      if (!owned_cwd) goto oom;
      napi_get_value_string_utf8(env, v, owned_cwd, sl + 1U, &sl);
      opts.cwd = owned_cwd;
    }
  }

  /* globalName: string */
  if (napi_has_named_property(env, cfg, "globalName", &has) == napi_ok && has &&
      napi_get_named_property(env, cfg, "globalName", &v) == napi_ok) {
    napi_valuetype vt;
    if (napi_typeof(env, v, &vt) == napi_ok && vt == napi_string) {
      size_t sl = 0;
      napi_get_value_string_utf8(env, v, NULL, 0, &sl);
      owned_global = (char *)malloc(sl + 1U);
      if (!owned_global) goto oom;
      napi_get_value_string_utf8(env, v, owned_global, sl + 1U, &sl);
      opts.global_name = owned_global;
    }
  }

  /* format: number (0=esm, 1=cjs, 2=iife) */
  if (napi_has_named_property(env, cfg, "format", &has) == napi_ok && has &&
      napi_get_named_property(env, cfg, "format", &v) == napi_ok) {
    uint32_t fmt = 0;
    if (napi_get_value_uint32(env, v, &fmt) == napi_ok) opts.format = (tmt_bnd_format_t)fmt;
  }

  /* flags: number */
  if (napi_has_named_property(env, cfg, "flags", &has) == napi_ok && has &&
      napi_get_named_property(env, cfg, "flags", &v) == napi_ok) {
    uint32_t fl = 0;
    if (napi_get_value_uint32(env, v, &fl) == napi_ok) opts.flags = fl;
  }

  /* concurrency: number */
  if (napi_has_named_property(env, cfg, "concurrency", &has) == napi_ok && has &&
      napi_get_named_property(env, cfg, "concurrency", &v) == napi_ok) {
    uint32_t c = 4U;
    if (napi_get_value_uint32(env, v, &c) == napi_ok && c > 0) opts.concurrency = c;
  }

  /* jsxMode: number (0=automatic, 1=classic) */
  if (napi_has_named_property(env, cfg, "jsxMode", &has) == napi_ok && has &&
      napi_get_named_property(env, cfg, "jsxMode", &v) == napi_ok) {
    uint32_t jm = 0U;
    if (napi_get_value_uint32(env, v, &jm) == napi_ok) opts.jsx_mode = (tmt_bnd_jsx_mode_t)jm;
  }

  /* jsxImportSource: string */
  if (napi_has_named_property(env, cfg, "jsxImportSource", &has) == napi_ok && has &&
      napi_get_named_property(env, cfg, "jsxImportSource", &v) == napi_ok) {
    napi_valuetype vt;
    if (napi_typeof(env, v, &vt) == napi_ok && vt == napi_string) {
      size_t sl = 0;
      napi_get_value_string_utf8(env, v, NULL, 0, &sl);
      owned_jsx_src = (char *)malloc(sl + 1U);
      if (!owned_jsx_src) goto oom;
      napi_get_value_string_utf8(env, v, owned_jsx_src, sl + 1U, &sl);
      opts.jsx_import_source = owned_jsx_src;
    }
  }

  /* jsxError: string */
  if (napi_has_named_property(env, cfg, "jsxError", &has) == napi_ok && has &&
      napi_get_named_property(env, cfg, "jsxError", &v) == napi_ok) {
    napi_valuetype vt;
    if (napi_typeof(env, v, &vt) == napi_ok && vt == napi_string) {
      size_t sl = 0;
      napi_get_value_string_utf8(env, v, NULL, 0, &sl);
      owned_jsx_err = (char *)malloc(sl + 1U);
      if (!owned_jsx_err) goto oom;
      napi_get_value_string_utf8(env, v, owned_jsx_err, sl + 1U, &sl);
      opts.jsx_error = owned_jsx_err;
    }
  }

  /* external: string[] */
  if (napi_has_named_property(env, cfg, "external", &has) == napi_ok && has &&
      napi_get_named_property(env, cfg, "external", &v) == napi_ok) {
    bool is_arr = false;
    if (napi_is_array(env, v, &is_arr) == napi_ok && is_arr) {
      uint32_t n = 0;
      napi_get_array_length(env, v, &n);
      if (n > 0) {
        owned_exts = (char **)calloc(n, sizeof(char *));
        if (!owned_exts) goto oom;
        for (uint32_t i = 0; i < n; i++) {
          napi_value item;
          size_t sl = 0;
          if (napi_get_element(env, v, i, &item) != napi_ok ||
              napi_get_value_string_utf8(env, item, NULL, 0, &sl) != napi_ok) continue;
          char *buf = (char *)malloc(sl + 1U);
          if (!buf) goto oom;
          napi_get_value_string_utf8(env, item, buf, sl + 1U, &sl);
          owned_exts[opts.external_count++] = buf;
        }
        opts.externals = (const char *const *)owned_exts;
      }
    }
  }

  /* pathPairs: string[] (pattern, target, pattern, target, ...) */
  if (napi_has_named_property(env, cfg, "pathPairs", &has) == napi_ok && has &&
      napi_get_named_property(env, cfg, "pathPairs", &v) == napi_ok) {
    bool is_arr = false;
    uint32_t n = 0;
    if (napi_is_array(env, v, &is_arr) == napi_ok && is_arr && napi_get_array_length(env, v, &n) == napi_ok && n >= 2U) {
      n &= ~1U;
      owned_pairs = (char **)calloc(n, sizeof(char *));
      if (!owned_pairs) goto oom;
      for (uint32_t i = 0; i < n; i++) {
        napi_value item;
        size_t sl = 0;
        const bool is_str = napi_get_element(env, v, i, &item) == napi_ok &&
          napi_get_value_string_utf8(env, item, NULL, 0, &sl) == napi_ok;
        owned_pairs[i] = (char *)calloc(is_str ? sl + 1U : 1U, 1U);
        if (!owned_pairs[i]) goto oom;
        owned_pair_count = i + 1U;
        if (is_str) napi_get_value_string_utf8(env, item, owned_pairs[i], sl + 1U, &sl);
      }
      opts.path_pairs = (const char *const *)owned_pairs;
      opts.path_pair_count = n / 2U;
    }
  }

  /* defineKeys / defineVals */
  napi_value dk_val, dv_val;
  bool has_dk = false, has_dv = false;
  if (napi_has_named_property(env, cfg, "defineKeys", &has_dk) == napi_ok && has_dk &&
      napi_has_named_property(env, cfg, "defineVals", &has_dv) == napi_ok && has_dv &&
      napi_get_named_property(env, cfg, "defineKeys", &dk_val) == napi_ok &&
      napi_get_named_property(env, cfg, "defineVals", &dv_val) == napi_ok) {
    bool is_k = false, is_v = false;
    if (napi_is_array(env, dk_val, &is_k) == napi_ok && is_k &&
        napi_is_array(env, dv_val, &is_v) == napi_ok && is_v) {
      uint32_t kl = 0, vl = 0;
      napi_get_array_length(env, dk_val, &kl);
      napi_get_array_length(env, dv_val, &vl);
      uint32_t n = kl < vl ? kl : vl;
      if (n > 0) {
        defs = (tmt_min_define_t *)calloc(n, sizeof(tmt_min_define_t));
        owned_def_strs = (char **)calloc((size_t)n * 2U, sizeof(char *));
        if (!defs || !owned_def_strs) goto oom;
        for (uint32_t i = 0; i < n; i++) {
          napi_value kitem, vitem;
          size_t ks = 0, vs = 0;
          if (napi_get_element(env, dk_val, i, &kitem) != napi_ok ||
              napi_get_element(env, dv_val, i, &vitem) != napi_ok ||
              napi_get_value_string_utf8(env, kitem, NULL, 0, &ks) != napi_ok ||
              napi_get_value_string_utf8(env, vitem, NULL, 0, &vs) != napi_ok) continue;
          char *kb = (char *)malloc(ks + 1U);
          char *vb = (char *)malloc(vs + 1U);
          if (!kb || !vb) { free(kb); free(vb); goto oom; }
          napi_get_value_string_utf8(env, kitem, kb, ks + 1U, &ks);
          napi_get_value_string_utf8(env, vitem, vb, vs + 1U, &vs);
          owned_def_strs[opts.define_count * 2U] = kb;
          owned_def_strs[opts.define_count * 2U + 1U] = vb;
          defs[opts.define_count].key = kb;
          defs[opts.define_count].key_len = (uint32_t)ks;
          defs[opts.define_count].value = vb;
          defs[opts.define_count].value_len = (uint32_t)vs;
          opts.define_count++;
        }
        opts.defines = defs;
      }
    }
  }

  /* vfilePaths / vfileContents (parallel arrays for virtual files) */
  napi_value vp_val, vc_val;
  bool has_vp = false, has_vc = false;
  if (napi_has_named_property(env, cfg, "vfilePaths", &has_vp) == napi_ok && has_vp &&
      napi_has_named_property(env, cfg, "vfileContents", &has_vc) == napi_ok && has_vc &&
      napi_get_named_property(env, cfg, "vfilePaths", &vp_val) == napi_ok &&
      napi_get_named_property(env, cfg, "vfileContents", &vc_val) == napi_ok) {
    bool is_p = false, is_c = false;
    if (napi_is_array(env, vp_val, &is_p) == napi_ok && is_p &&
        napi_is_array(env, vc_val, &is_c) == napi_ok && is_c) {
      uint32_t pl = 0, cl = 0;
      napi_get_array_length(env, vp_val, &pl);
      napi_get_array_length(env, vc_val, &cl);
      uint32_t n = pl < cl ? pl : cl;
      if (n > 0) {
        vfiles = (tmt_bnd_vfile_t *)calloc(n, sizeof(tmt_bnd_vfile_t));
        owned_vpaths = (char **)calloc(n, sizeof(char *));
        owned_vdata = (uint8_t **)calloc(n, sizeof(uint8_t *));
        if (!vfiles || !owned_vpaths || !owned_vdata) goto oom;
        for (uint32_t i = 0; i < n; i++) {
          napi_value pitem, citem;
          size_t ps = 0;
          if (napi_get_element(env, vp_val, i, &pitem) != napi_ok ||
              napi_get_element(env, vc_val, i, &citem) != napi_ok ||
              napi_get_value_string_utf8(env, pitem, NULL, 0, &ps) != napi_ok) continue;
          char *pb = (char *)malloc(ps + 1U);
          if (!pb) goto oom;
          napi_get_value_string_utf8(env, pitem, pb, ps + 1U, &ps);
          owned_vpaths[opts.vfile_count] = pb;

          bool is_buf = false;
          uint8_t *db = NULL;
          size_t ds = 0;
          if (napi_is_buffer(env, citem, &is_buf) == napi_ok && is_buf) {
            void *ptr = NULL;
            napi_get_buffer_info(env, citem, &ptr, &ds);
            db = (uint8_t *)malloc(ds + 1U);
            if (!db) goto oom;
            if (ds > 0) memcpy(db, ptr, ds);
            db[ds] = '\0';
          } else {
            napi_get_value_string_utf8(env, citem, NULL, 0, &ds);
            db = (uint8_t *)malloc(ds + 1U);
            if (!db) goto oom;
            napi_get_value_string_utf8(env, citem, (char *)db, ds + 1U, &ds);
          }
          owned_vdata[opts.vfile_count] = db;
          vfiles[opts.vfile_count].path = pb;
          vfiles[opts.vfile_count].path_len = (uint32_t)ps;
          vfiles[opts.vfile_count].data = db;
          vfiles[opts.vfile_count].data_len = (uint32_t)ds;
          opts.vfile_count++;
        }
        opts.vfiles = vfiles;
      }
    }
  }

  tmt_bnd_result_t bres;
  bool ok = tmt_bundle_run(&opts, &bres);

  /* Free input copies */
  for (uint32_t i = 0; i < opts.entry_count; i++) free(owned_entries[i]);
  free(owned_entries);
  free(owned_cwd);
  free(owned_global);
  free(owned_jsx_src);
  free(owned_jsx_err);
  for (uint32_t i = 0; i < opts.external_count; i++) free(owned_exts[i]);
  free(owned_exts);
  for (uint32_t i = 0; i < owned_pair_count; i++) free(owned_pairs[i]);
  free(owned_pairs);
  for (uint32_t i = 0; i < opts.define_count * 2U; i++) free(owned_def_strs[i]);
  free(owned_def_strs);
  free(defs);
  for (uint32_t i = 0; i < opts.vfile_count; i++) { free(owned_vpaths[i]); free(owned_vdata[i]); }
  free(owned_vpaths);
  free(owned_vdata);
  free(vfiles);

  if (!ok) {
    const char *msg = bres.error_message ? bres.error_message : "Bundling failed";
    napi_throw_error(env, NULL, msg);
    tmt_bnd_result_free(&bres);
    return NULL;
  }

  napi_value out_obj, chunks_arr, nv;
  napi_create_object(env, &out_obj);
  napi_create_array_with_length(env, bres.chunk_count, &chunks_arr);
  for (uint32_t i = 0; i < bres.chunk_count; i++) {
    tmt_bnd_chunk_t *c = &bres.chunks[i];
    napi_value cobj;
    napi_create_object(env, &cobj);
    napi_create_string_utf8(env, c->file_name ? c->file_name : "out.js", NAPI_AUTO_LENGTH, &nv);
    napi_set_named_property(env, cobj, "fileName", nv);
    if (c->entry_point) {
      napi_create_string_utf8(env, c->entry_point, NAPI_AUTO_LENGTH, &nv);
    } else {
      napi_get_null(env, &nv);
    }
    napi_set_named_property(env, cobj, "entryPoint", nv);
    napi_create_string_utf8(env, c->code ? (const char *)c->code : "", c->code_len, &nv);
    napi_set_named_property(env, cobj, "code", nv);
    if (c->map) {
      napi_create_string_utf8(env, (const char *)c->map, c->map_len, &nv);
    } else {
      napi_get_null(env, &nv);
    }
    napi_set_named_property(env, cobj, "map", nv);
    napi_get_boolean(env, c->is_entry, &nv);
    napi_set_named_property(env, cobj, "isEntry", nv);
    napi_get_boolean(env, c->is_dynamic_entry, &nv);
    napi_set_named_property(env, cobj, "isDynamicEntry", nv);
    napi_set_element(env, chunks_arr, i, cobj);
  }
  napi_set_named_property(env, out_obj, "chunks", chunks_arr);
  napi_create_uint32(env, bres.total_modules, &nv);
  napi_set_named_property(env, out_obj, "totalModules", nv);
  napi_create_uint32(env, bres.live_modules, &nv);
  napi_set_named_property(env, out_obj, "liveModules", nv);
  if (bres.format_suspect_count > 0U) {
    napi_value suspects_arr;
    napi_create_array_with_length(env, bres.format_suspect_count, &suspects_arr);
    for (uint32_t i = 0; i < bres.format_suspect_count; i++) {
      const tmt_bnd_format_suspect_t *fs = &bres.format_suspects[i];
      napi_value sobj;
      napi_create_object(env, &sobj);
      napi_create_string_utf8(env, fs->kind == TMT_BND_SUSPECT_TLA ? "tla" : "import.meta", NAPI_AUTO_LENGTH, &nv);
      napi_set_named_property(env, sobj, "kind", nv);
      napi_create_string_utf8(env, fs->message ? fs->message : "", NAPI_AUTO_LENGTH, &nv);
      napi_set_named_property(env, sobj, "message", nv);
      napi_create_string_utf8(env, fs->code ? fs->code : "", fs->code ? fs->code_len : 0U, &nv);
      napi_set_named_property(env, sobj, "code", nv);
      napi_get_boolean(env, fs->is_expression, &nv);
      napi_set_named_property(env, sobj, "isExpression", nv);
      napi_get_boolean(env, fs->is_esm, &nv);
      napi_set_named_property(env, sobj, "isEsm", nv);
      napi_set_element(env, suspects_arr, i, sobj);
    }
    napi_set_named_property(env, out_obj, "formatSuspects", suspects_arr);
  }

  tmt_bnd_result_free(&bres);
  return out_obj;

oom:
  if (owned_entries) { for (uint32_t i = 0; i < opts.entry_count; i++) free(owned_entries[i]); free(owned_entries); }
  free(owned_cwd);
  free(owned_global);
  free(owned_jsx_src);
  free(owned_jsx_err);
  if (owned_exts) { for (uint32_t i = 0; i < opts.external_count; i++) free(owned_exts[i]); free(owned_exts); }
  for (uint32_t i = 0; i < owned_pair_count; i++) free(owned_pairs[i]);
  free(owned_pairs);
  if (owned_def_strs) { for (uint32_t i = 0; i < opts.define_count * 2U; i++) free(owned_def_strs[i]); free(owned_def_strs); }
  free(defs);
  if (owned_vpaths) { for (uint32_t i = 0; i < opts.vfile_count; i++) free(owned_vpaths[i]); free(owned_vpaths); }
  if (owned_vdata) { for (uint32_t i = 0; i < opts.vfile_count; i++) free(owned_vdata[i]); free(owned_vdata); }
  free(vfiles);
  napi_throw_error(env, NULL, "Out of memory");
  return NULL;
}
#endif

static napi_value init(napi_env env, napi_value exports) {
  napi_value entry;
#ifdef TMT_V8_VALIDATOR
  /* This addon registers through Node-API and calls V8, so Node.js does not check its ABI. A build
     kept across an upgrade of Node.js, or opened by an embedder with an ABI of its own, must not
     run against another V8. */
  if (!built_for_running_abi(env)) {
    napi_throw_error(env, "ERR_DLOPEN_FAILED", "The pulsec native compiler was built for Node.js ABI "
      NODE_STRINGIFY(NODE_MODULE_VERSION) " and cannot run on this one. Reinstall or rebuild pulsec.");
    return NULL;
  }
#endif
#ifndef TMT_DIRECT
  addon_state *state = calloc(1, sizeof(*state));
  if (!state) goto error;
#ifndef _WIN32
  state->env = env;
  if (pthread_mutex_init(&state->dts_gate_mu, NULL) == 0) {
    if (pthread_cond_init(&state->dts_gate_cv, NULL) == 0) {
      state->dts_gate_inited = true;
    } else {
      pthread_mutex_destroy(&state->dts_gate_mu);
    }
  }
#endif
  state->workspace = tmt_workspace_alloc();
  if (!state->workspace || napi_set_instance_data(env, state, finalize_addon_state, NULL) != napi_ok) {
#ifndef _WIN32
    if (state->dts_gate_inited) {
      pthread_cond_destroy(&state->dts_gate_cv);
      pthread_mutex_destroy(&state->dts_gate_mu);
    }
#endif
    tmt_workspace_free(state->workspace);
    free(state);
    goto error;
  }
#endif
#ifdef TMT_DIRECT
  NAPI(napi_create_function(env, "compile", NAPI_AUTO_LENGTH, compile_source, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "compile", entry));
  NAPI(napi_create_function(env, "compileAscii", NAPI_AUTO_LENGTH, compile_ascii_export, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "compileAscii", entry));
#endif
  NAPI(napi_create_function(env, "lower", NAPI_AUTO_LENGTH, lower_source, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "lower", entry));
#ifndef TMT_DIRECT
  NAPI(napi_create_function(env, "eraseTypeModule", NAPI_AUTO_LENGTH, erase_type_module, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "eraseTypeModule", entry));
  NAPI(napi_create_function(env, "emitAnnotatedModule", NAPI_AUTO_LENGTH, emit_annotated_module, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "emitAnnotatedModule", entry));
  NAPI(napi_create_function(env, "moduleRecords", NAPI_AUTO_LENGTH, module_records, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "moduleRecords", entry));
  NAPI(napi_create_function(env, "legacyDecoratorRecords", NAPI_AUTO_LENGTH, legacy_decorator_records, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "legacyDecoratorRecords", entry));
  NAPI(napi_create_function(env, "moduleMarker", NAPI_AUTO_LENGTH, module_marker, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "moduleMarker", entry));
  NAPI(napi_create_function(env, "unboundExport", NAPI_AUTO_LENGTH, unbound_export, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "unboundExport", entry));
  NAPI(napi_create_function(env, "plainScript", NAPI_AUTO_LENGTH, plain_script, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "plainScript", entry));
#ifdef TMT_V8_VALIDATOR
  NAPI(napi_create_function(env, "validModule", NAPI_AUTO_LENGTH, valid_module, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "validModule", entry));
#endif
  NAPI(napi_create_function(env, "emitJavaScriptModule", NAPI_AUTO_LENGTH, emit_javascript_module, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "emitJavaScriptModule", entry));
  NAPI(napi_create_function(env, "emitTypeScript", NAPI_AUTO_LENGTH, emit_typescript, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "emitTypeScript", entry));
  NAPI(napi_create_function(env, "jsxPragmaSupported", NAPI_AUTO_LENGTH, jsx_pragma_supported_export, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "jsxPragmaSupported", entry));
  NAPI(napi_create_function(env, "projectionMappings", NAPI_AUTO_LENGTH, projection_mappings, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "projectionMappings", entry));
  NAPI(napi_create_function(env, "triviaOnly", NAPI_AUTO_LENGTH, trivia_only, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "triviaOnly", entry));
  NAPI(napi_create_function(env, "emitDeclarationNative", NAPI_AUTO_LENGTH, emit_declaration_native, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "emitDeclarationNative", entry));
  NAPI(napi_create_function(env, "emitDeclarationsBatchSync", NAPI_AUTO_LENGTH, emit_declarations_batch_sync, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "emitDeclarationsBatchSync", entry));
  NAPI(napi_create_function(env, "emitDeclarationsBatchAsync", NAPI_AUTO_LENGTH, emit_declarations_batch_async, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "emitDeclarationsBatchAsync", entry));
  NAPI(napi_create_function(env, "certifyErasure", NAPI_AUTO_LENGTH, certify_erasure, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "certifyErasure", entry));
  NAPI(napi_create_function(env, "analyzeModuleRaw", NAPI_AUTO_LENGTH, analyze_module_raw, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "analyzeModuleRaw", entry));
  NAPI(napi_create_function(env, "analyzeBatchRaw", NAPI_AUTO_LENGTH, analyze_batch_raw, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "analyzeBatchRaw", entry));
  NAPI(napi_create_function(env, "analyzeFilesRaw", NAPI_AUTO_LENGTH, analyze_files_raw, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "analyzeFilesRaw", entry));
  NAPI(napi_create_function(env, "parseCss", NAPI_AUTO_LENGTH, css_export, &css_parse_op, &entry));
  NAPI(napi_set_named_property(env, exports, "parseCss", entry));
  NAPI(napi_create_function(env, "minifyCss", NAPI_AUTO_LENGTH, css_export, &css_minify_op, &entry));
  NAPI(napi_set_named_property(env, exports, "minifyCss", entry));
  NAPI(napi_create_function(env, "bundleCss", NAPI_AUTO_LENGTH, css_export, &css_bundle_op, &entry));
  NAPI(napi_set_named_property(env, exports, "bundleCss", entry));
  NAPI(napi_create_function(env, "minifyJs", NAPI_AUTO_LENGTH, minify_js_export, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "minifyJs", entry));
  NAPI(napi_create_function(env, "bundleNative", NAPI_AUTO_LENGTH, bundle_native_export, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "bundleNative", entry));
#endif
  NAPI(napi_create_function(env, "leadingTripleSlash", NAPI_AUTO_LENGTH, leading_triple_slash, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "leadingTripleSlash", entry));
  NAPI(napi_create_function(env, "leadingDirective", NAPI_AUTO_LENGTH, leading_directive, NULL, &entry));
  NAPI(napi_set_named_property(env, exports, "leadingDirective", entry));
  return exports;
error:
  napi_throw_error(env, NULL, "Unable to register the native compiler");
  return NULL;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
#endif /* !C2PULSE */
