/*
 * CBMC formal verification harness for native/compiler/analyzer.c:
 *   1. proof_an_buf_push: verifies overflow safety, stack->heap transition, and OOM handling.
 *   2. proof_analyzer_bounds: verifies memory safety, bounds safety, and monotonic progress
 *      of `tmt_analyze_module` over arbitrary byte sequences (including unterminated strings,
 *      comments, templates, regexes, JSX tags, and non-ASCII bytes).
 */

#define TMT_SCALAR_SCANS 1
#define TMT_AN_STACK_RECS 2U
#define TMT_AN_UTF16_STACK_REFS 6U
#include "analyzer.c"

#include <assert.h>

unsigned char __CPROVER_nondet_uchar(void);
unsigned int __CPROVER_nondet_uint(void);

void proof_an_arena_lifecycle(void) {
  an_arena_t a;
  an_arena_init(&a);
  uint8_t *zero = an_arena_alloc(&a, 0, 1);
  assert(zero == a.inline_buf && a.inline_used == 1);
  *zero = 42;
  uint8_t *tail = an_arena_alloc(&a, AN_ARENA_INLINE_BYTES - 8, 8);
  assert(tail == a.inline_buf + 8 && a.inline_used == AN_ARENA_INLINE_BYTES);
  tail[AN_ARENA_INLINE_BYTES - 9] = 17;

  uint8_t *first = an_arena_alloc(&a, 1, 8);
  if (!first) {
    assert(a.oom && !a.head && !a.cur);
  } else {
    an_arena_chunk_t *head = a.head;
    assert(!a.oom && head && head == a.cur && !head->next);
    assert(((uintptr_t)first & 7u) == 0 && head->used <= head->size);
    *first = 23;
    uint8_t *second = an_arena_alloc(&a, 8, 8);
    assert(second && ((uintptr_t)second & 7u) == 0 && a.cur == head);
    assert(second >= first + 1 && second + 8 == head->data + head->used);
    second[7] = 31;
    uint8_t *large = an_arena_alloc(&a, AN_ARENA_CHUNK_BYTES, 8);
    assert(a.head == head);
    if (!large) {
      assert(a.oom && a.cur == head && !head->next);
    } else {
      assert(!a.oom && head->next == a.cur && a.cur != head && !a.cur->next);
      assert(((uintptr_t)large & 7u) == 0 && a.cur->used <= a.cur->size);
      large[AN_ARENA_CHUNK_BYTES - 1] = 47;
    }
    assert(*first == 23 && second[7] == 31);
  }
  assert(*zero == 42 && tail[AN_ARENA_INLINE_BYTES - 9] == 17);
  an_arena_chunk_t *last = a.cur;
  void *overflow = an_arena_alloc(&a, SIZE_MAX, 8);
  assert(!overflow && a.oom && a.cur == last);
  void *retry = an_arena_alloc(&a, 1, 1);
  assert(!retry && a.cur == last);
  an_arena_free(&a);
  assert(!a.head && !a.cur && !a.inline_used);
  an_arena_free(&a);
}

void proof_an_utf16_alloc(void) {
  /* One record fills the six-reference stack buffer. Two require the heap.
     Keep only one live offset so this exercises allocation without qsort. */
  const uint8_t src[] = {0xc3, 0xa9};
  uint32_t words[2 * TMT_AN_RECORD_WORDS];
  memset(words, 0xff, sizeof(words));
  tmt_an_buf_t buf = {.data = words, .cap = 2, .count = 1};
  words[0] = TMT_AN_REC_IMPORT;
  words[1] = sizeof(src);
  bool ok = an_convert_offsets_to_utf16(src, sizeof(src), &buf);
  assert(ok && words[1] == 1);
  words[1] = TMT_AN_NONE;
  uint32_t *last = words + TMT_AN_RECORD_WORDS;
  last[0] = TMT_AN_REC_IMPORT;
  last[1] = sizeof(src);
  buf.count++;
  ok = an_convert_offsets_to_utf16(src, sizeof(src), &buf);
  assert(last[1] == (ok ? 1U : sizeof(src)));
}

void proof_an_ht_alloc(void) {
  tmt_an_buf_t buf = {0};
  an_sym_t first = {.hash = 127};
  an_sym_t second = {.hash = 127, .next = &first};
  an_scope_t scope = {.syms = &second};
  an_ctx_t c = {.buf = &buf, .root_scope = &scope};
  if (!an_root_sym_ht_grow(&c)) {
    assert(buf.oom && !c.root_sym_ht && !c.root_sym_cap);
    return;
  }
  assert(!buf.oom && c.root_sym_cap == 64 && c.root_sym_ht[63] == &second && c.root_sym_ht[0] == &first);
  an_sym_t **old = c.root_sym_ht;
  if (an_root_sym_ht_grow(&c)) {
    assert(!buf.oom && c.root_sym_cap == 128 && c.root_sym_ht[127] == &second);
  } else {
    assert(buf.oom && c.root_sym_ht == old && c.root_sym_cap == 64 && old[63] == &second);
  }
  assert(c.root_sym_ht[0] == &first);
  free(c.root_sym_ht);
}

void proof_an_group_alloc(void) {
  tmt_an_buf_t buf = {0};
  an_ctx_t c = {.buf = &buf};
  an_groups_t groups = {0};
  an_set_group(&c, &groups, 31, AN_BLOCK);
  an_set_group(&c, &groups, 32, AN_GROUP);
  assert(!groups.extra && !buf.oom && groups.local[31] == AN_BLOCK);
  an_set_group(&c, &groups, 32, AN_OBJECT);
  if (buf.oom) {
    assert(!groups.extra && !groups.capacity);
    return;
  }
  assert(groups.capacity == 2 && groups.extra[0] == AN_OBJECT && groups.extra[1] == AN_GROUP);
  an_set_group(&c, &groups, 34, AN_BLOCK);
  assert(groups.extra[0] == AN_OBJECT);
  if (buf.oom) {
    assert(groups.capacity == 2);
  } else {
    assert(groups.capacity == 6 && groups.extra[2] == AN_BLOCK && groups.extra[5] == AN_GROUP);
  }
  free(groups.extra);
}

void proof_an_batch_alloc(void) {
  const uint8_t empty[] = {0};
  tmt_an_batch_item_t item = {.source = empty};
  an_process_batch_item(&item);
  if (item.error_code) {
    assert(item.error_code == ENOMEM && !item.words && !item.word_count);
  } else {
    assert(item.words && item.word_count == TMT_AN_HEADER_WORDS && item.words[1] == 0);
  }
  item.loaded_source = malloc(1);
  item.loaded_size = item.loaded_source ? 1 : 0;
  tmt_analyze_batch_free(&item, 1);
  assert(!item.words && !item.word_count && !item.loaded_source && !item.loaded_size);
  tmt_analyze_batch_free(&item, 1);
  tmt_analyze_batch_free(NULL, 1);
}

void proof_an_buf_push(void) {
  tmt_an_result_t res;
  tmt_an_result_init(&res);

  /* Force stack->heap transition with small initial cap so CBMC explores growth quickly. */
  res.buf.cap = 2;

  for (unsigned i = 0; i < 4; i++) {
    uint32_t idx = an_push_rec(&res.buf, TMT_AN_REC_IMPORT, 0, i, i + 1, 0, 1, 0, 0, 0);
    if (idx != TMT_AN_NONE) {
      assert(idx < res.buf.count);
      assert(res.buf.count <= res.buf.cap);
      assert(res.buf.data != NULL);
    } else {
      assert(res.buf.oom);
    }
  }
  tmt_an_result_free(&res);
}

void proof_analyzer_bounds(void) {
  uint8_t input[12];
  for (unsigned i = 0; i < sizeof(input); i++) {
    input[i] = __CPROVER_nondet_uchar();
  }
  uint32_t len = __CPROVER_nondet_uint();
  __CPROVER_assume(len <= sizeof(input));

  uint32_t opts = __CPROVER_nondet_uint();
  __CPROVER_assume((opts & ~(TMT_AN_OPT_TSX | TMT_AN_OPT_UTF16_OFFS | TMT_AN_OPT_CJS | TMT_AN_OPT_HAS_NON_ASCII)) == 0);

  tmt_an_result_t res;
  bool ok = tmt_analyze_module(input, len, opts, &res);
  if (ok) {
    assert(res.buf.count <= res.buf.cap);
    for (uint32_t i = 0; i < res.buf.count; i++) {
      uint32_t *slot = res.buf.data + ((size_t)i * TMT_AN_RECORD_WORDS);
      assert(slot[1] <= len);
      assert(slot[2] <= len);
    }
  }
  tmt_an_result_free(&res);
}
