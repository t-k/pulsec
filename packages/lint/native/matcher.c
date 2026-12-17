#ifdef C2PULSE
#include "pal.h"
#else
#include <node_api.h>
#if defined(__aarch64__) && defined(__ARM_NEON)
#include <arm_neon.h>
#endif
#define _array
#define _nullable
#define _requires(...)
#define _ensures(...)
#define _invariant(...)
#define _decreases(...)
#define _old(x) (x)
#define _forall(...) 1
#endif
#include <string.h>
#include <stdbool.h>
#include <stdint.h>

#ifndef C2PULSE
// No shared backing stores: both passes must observe exactly the same flags.
static bool words(napi_env env, napi_value value, size_t stride,
                  const uint32_t **data, size_t *length) {
    napi_typedarray_type type;
    napi_value buffer;
    void *ptr;
    bool local;
    size_t size;
    if (napi_get_typedarray_info(env, value, &type, &size, &ptr, &buffer, NULL) != napi_ok ||
        type != napi_uint32_array || size % stride != 0 ||
        napi_is_arraybuffer(env, buffer, &local) != napi_ok || !local) return false;
    *data = ptr;
    *length = size / stride;
    return true;
}
#endif

// Rows are [kind, required, forbidden, original rule index].
static size_t first_rule(_array const uint32_t *rules, size_t n, uint32_t kind)
    _requires(n <= rules._length / 4)
    _ensures(return <= n)
    _ensures(return < n ==> rules[return * 4] >= kind)
    _ensures(return > 0 ==> rules[(return - 1) * 4] < kind)
{
    size_t lo = 0;
    size_t hi = n;
    while (lo < hi)
        _invariant(lo <= hi && hi <= n && n <= rules._length / 4)
        _invariant(hi < n ==> rules[hi * 4] >= kind)
        _invariant(lo > 0 ==> rules[(lo - 1) * 4] < kind)
        _decreases(hi - lo)
    {
        size_t mid = lo + (hi - lo) / 2;
        if (rules[mid * 4] < kind) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

static bool scan_count(_array const uint32_t *rules, size_t nr, _array const uint32_t *batch,
                       size_t count, size_t capacity, size_t *out_used)
    _requires(nr <= rules._length / 4)
    _requires(count <= batch._length / 2)
    _ensures(return ==> *out_used <= capacity)
{
    size_t used = 0;
    size_t first = 0;
    for (size_t i = 0; i < count; ++i)
        _invariant(i <= count && used <= capacity && first <= nr)
        _invariant(nr <= rules._length / 4 && count <= batch._length / 2)
    {
        uint32_t kind = batch[2 * i], flags = batch[2 * i + 1];
        if (!i || batch[2 * i - 2] != kind) _ensures(first <= nr) {
            first = first_rule(rules, nr, kind);
        }
        for (size_t j = first; j < nr; ++j)
            _invariant(first <= j && j <= nr && used <= capacity && i < count)
            _invariant(nr <= rules._length / 4 && count <= batch._length / 2)
        {
            if (rules[j * 4] != kind) break;
            if ((flags & rules[j * 4 + 1]) != rules[j * 4 + 1] || (flags & rules[j * 4 + 2])) continue;
            if (used >= capacity) return false;
            ++used;
        }
    }
    *out_used = used;
    return true;
}

static bool scan_fill(_array const uint32_t *rules, size_t nr, _array const uint32_t *batch,
                      size_t count, _array uint32_t *out, size_t capacity, size_t *out_used)
    _requires(nr <= rules._length / 4)
    _requires(count <= batch._length / 2)
    _requires(capacity <= out._length / 2)
    _ensures(out._length == _old(out._length))
    _ensures(return ==> *out_used <= capacity)
{
    size_t used = 0;
    size_t first = 0;
    for (size_t i = 0; i < count; ++i)
        _invariant(i <= count && used <= capacity && first <= nr)
        _invariant(nr <= rules._length / 4 && count <= batch._length / 2 && capacity <= out._length / 2)
        _invariant(out._length == _old(out._length))
    {
        uint32_t kind = batch[2 * i], flags = batch[2 * i + 1];
        if (!i || batch[2 * i - 2] != kind) _ensures(first <= nr && out._length == _old(out._length)) {
            first = first_rule(rules, nr, kind);
        }
        for (size_t j = first; j < nr; ++j)
            _invariant(first <= j && j <= nr && used <= capacity && i < count)
            _invariant(nr <= rules._length / 4 && count <= batch._length / 2 && capacity <= out._length / 2)
            _invariant(out._length == _old(out._length))
        {
            if (rules[j * 4] != kind) break;
            if ((flags & rules[j * 4 + 1]) != rules[j * 4 + 1] || (flags & rules[j * 4 + 2])) continue;
            if (used >= capacity) return false;
            out[2 * used] = (uint32_t)i;
            out[2 * used + 1] = rules[j * 4 + 3];
            ++used;
        }
    }
    *out_used = used;
    return true;
}

// A single rule produces at most count <= UINT32_MAX hits. The lane counts
// and their horizontal sum therefore fit in 32 bits even on long batches.
static bool single_count(_array const uint32_t *rule, _array const uint32_t *batch,
                         size_t count, size_t capacity, size_t *out_used)
    _requires(rule._length >= 4)
    _requires(count <= batch._length / 2)
    _ensures(return ==> (*out_used <= capacity && *out_used <= count))
{
    size_t used = 0;
    const uint32_t kind = rule[0], required = rule[1], forbidden = rule[2];
    size_t i = 0;
#if defined(__aarch64__) && defined(__ARM_NEON) && !defined(C2PULSE)
    uint32x4_t acc = vdupq_n_u32(0);
    for (; count - i >= 4; i += 4) {
        uint32x4x2_t v = vld2q_u32(batch + 2 * i);
        uint32x4_t k = vceqq_u32(v.val[0], vdupq_n_u32(kind));
        uint32x4_t r = vceqq_u32(vandq_u32(v.val[1], vdupq_n_u32(required)), vdupq_n_u32(required));
        uint32x4_t f = vtstq_u32(v.val[1], vdupq_n_u32(forbidden));
        // A true lane is all ones. Subtracting it adds one.
        acc = vsubq_u32(acc, vbicq_u32(vandq_u32(k, r), f));
    }
    used = vaddvq_u32(acc);
#endif
    for (; i < count; ++i)
        _invariant(i <= count && used <= i && count <= batch._length / 2)
    {
        uint32_t flags = batch[2 * i + 1];
        if (batch[2 * i] == kind && (flags & required) == required && (flags & forbidden) == 0) {
            ++used;
        }
    }
    if (used > capacity) return false;
    *out_used = used;
    return true;
}

static bool rule_matches(uint32_t kind_i, uint32_t flags, uint32_t kind,
                         uint32_t required, uint32_t forbidden)
    _ensures(return == (kind_i == kind && (flags & required) == required && (flags & forbidden) == 0))
{
    return kind_i == kind && (flags & required) == required && (flags & forbidden) == 0;
}

static bool single_fill(_array const uint32_t *rule, _array const uint32_t *batch,
                        size_t count, _array uint32_t *out, size_t capacity, size_t *out_used)
    _requires(rule._length >= 4)
    _requires(count <= batch._length / 2)
    _requires(capacity <= out._length / 2)
    _ensures(out._length == _old(out._length))
    _ensures(return ==> (*out_used <= capacity && *out_used <= count))
{
    size_t used = 0;
    const uint32_t kind = rule[0], required = rule[1], forbidden = rule[2], rule_id = rule[3];
    for (size_t i = 0; i < count; ++i)
        _invariant(i <= count && used <= i && used <= capacity)
        _invariant(count <= batch._length / 2 && capacity <= out._length / 2)
        _invariant(out._length == _old(out._length))
    {
        uint32_t kind_i = batch[2 * i];
        uint32_t flags = batch[2 * i + 1];
        if (!rule_matches(kind_i, flags, kind, required, forbidden)) continue;
        if (used >= capacity) return false;
        out[2 * used] = (uint32_t)i;
        out[2 * used + 1] = rule_id;
        ++used;
    }
    *out_used = used;
    return true;
}

// For common two-bit patterns store the ordered hits for each kind and flag
// pair. A rule contributes at most once to each of the four flag values.
enum { MAX_RULES = 256, MAX_KINDS = 64 };
typedef struct {
    uint32_t base;
    uint16_t group_start[MAX_KINDS * 4];
    uint16_t group_len[MAX_KINDS * 4];
    uint32_t hits[MAX_RULES * 4];
} lookup;

static uint16_t prepare_fill_flag(_array uint32_t *hits, uint16_t pos,
                                  _array const uint32_t *rules, size_t start, size_t end,
                                  uint32_t flags)
    _requires(start <= end && end <= MAX_RULES && end <= rules._length / 4)
    _requires((size_t)pos + (end - start) <= MAX_RULES * 4 && hits._length >= MAX_RULES * 4)
    _ensures(hits._length == _old(hits._length))
    _ensures(return >= pos && (size_t)return <= (size_t)pos + (end - start))
{
    uint16_t cur = pos;
    for (size_t j = start; j < end; ++j)
        _invariant(start <= j && j <= end && end <= MAX_RULES && end <= rules._length / 4)
        _invariant(hits._length == _old(hits._length) && hits._length >= MAX_RULES * 4)
        _invariant(cur >= pos && (size_t)cur <= (size_t)pos + (j - start))
        _invariant((size_t)pos + (end - start) <= MAX_RULES * 4)
    {
        if ((flags & rules[j * 4 + 1]) != rules[j * 4 + 1] || (flags & rules[j * 4 + 2])) continue;
        hits[cur] = rules[j * 4 + 3];
        cur = (uint16_t)(cur + 1);
    }
    return cur;
}

static size_t find_kind_end(_array const uint32_t *rules, size_t nr, size_t idx, uint32_t kind)
    _requires(idx < nr && nr <= rules._length / 4)
    _ensures(idx < return && return <= nr)
{
    size_t end = idx + 1;
    while (end < nr && rules[end * 4] == kind)
        _invariant(idx < end && end <= nr && nr <= rules._length / 4)
        _decreases(nr - end)
    {
        ++end;
    }
    return end;
}

static bool prepare(_array uint16_t *group_start, _array uint16_t *group_len,
                    _array uint32_t *hits, uint32_t *out_base,
                    _array const uint32_t *rules, size_t nr)
    _requires(group_start._length >= MAX_KINDS * 4)
    _requires(group_len._length >= MAX_KINDS * 4)
    _requires(hits._length >= MAX_RULES * 4)
    _requires(nr <= rules._length / 4)
    _ensures(group_start._length == _old(group_start._length))
    _ensures(group_len._length == _old(group_len._length))
    _ensures(hits._length == _old(hits._length))
    _ensures((nr == 0 || nr > MAX_RULES) ==> !return)
    _ensures(return ==> _forall(size_t k, k < MAX_KINDS * 4 ==>
        (size_t)group_start[k] + (size_t)group_len[k] <= MAX_RULES * 4))
{
    if (!nr || nr > MAX_RULES) return false;
    const uint32_t base = rules[0];
    *out_base = base;
    for (size_t i = 0; i < nr; ++i)
        _invariant(i <= nr && nr <= MAX_RULES && nr <= rules._length / 4)
    {
        if (rules[i * 4] - base >= MAX_KINDS || (rules[i * 4 + 1] | rules[i * 4 + 2]) > 3 ||
            (i && rules[i * 4] < rules[(i - 1) * 4])) return false;
    }
    for (size_t k = 0; k < MAX_KINDS * 4; ++k)
        _invariant(k <= MAX_KINDS * 4 && nr <= MAX_RULES && nr <= rules._length / 4)
        _invariant(group_start._length == _old(group_start._length) && group_len._length == _old(group_len._length))
        _invariant(group_start._length >= MAX_KINDS * 4 && group_len._length >= MAX_KINDS * 4)
        _invariant(_forall(size_t m, m < k ==> group_start[m] == 0 && group_len[m] == 0))
    {
        group_start[k] = 0;
        group_len[k] = 0;
    }
    uint16_t pos = 0;
    for (size_t idx = 0; idx < nr;)
        _invariant(idx <= nr && nr <= MAX_RULES && nr <= rules._length / 4)
        _invariant(group_start._length == _old(group_start._length) && group_len._length == _old(group_len._length) && hits._length == _old(hits._length))
        _invariant(group_start._length >= MAX_KINDS * 4 && group_len._length >= MAX_KINDS * 4 && hits._length >= MAX_RULES * 4)
        _invariant((size_t)pos <= idx * 4)
        _invariant(_forall(size_t k, k < MAX_KINDS * 4 ==>
            (size_t)group_start[k] + (size_t)group_len[k] <= MAX_RULES * 4))
        _decreases(nr - idx)
    {
        const uint32_t kind = rules[idx * 4];
        if (kind - base >= MAX_KINDS) return false;
        size_t end = find_kind_end(rules, nr, idx, kind);
        for (uint32_t flags = 0; flags < 4; ++flags)
            _invariant(flags <= 4 && idx < end && end <= nr && nr <= MAX_RULES && nr <= rules._length / 4)
            _invariant(kind - base < MAX_KINDS)
            _invariant(group_start._length == _old(group_start._length) && group_len._length == _old(group_len._length) && hits._length == _old(hits._length))
            _invariant(group_start._length >= MAX_KINDS * 4 && group_len._length >= MAX_KINDS * 4 && hits._length >= MAX_RULES * 4)
            _invariant((size_t)pos <= idx * 4 + (size_t)flags * (end - idx))
            _invariant(_forall(size_t k, k < MAX_KINDS * 4 ==>
                (size_t)group_start[k] + (size_t)group_len[k] <= MAX_RULES * 4))
        {
            const uint32_t key = (kind - base) * 4 + flags;
            const uint16_t start = pos;
            pos = prepare_fill_flag(hits, pos, rules, idx, end, flags);
            group_start[key] = start;
            group_len[key] = (uint16_t)(pos - start);
        }
        idx = end;
    }
    return true;
}

static bool indexed_count(uint32_t base, _array const uint16_t *group_len,
                          _array const uint32_t *batch, size_t count,
                          size_t capacity, size_t *out_used)
    _requires(group_len._length >= MAX_KINDS * 4)
    _requires(count <= batch._length / 2)
    _ensures(return ==> *out_used <= capacity)
{
    size_t used = 0;
    for (size_t i = 0; i < count; ++i)
        _invariant(i <= count && used <= capacity)
        _invariant(group_len._length >= MAX_KINDS * 4 && count <= batch._length / 2)
    {
        const uint32_t delta = batch[2 * i] - base;
        if (delta >= MAX_KINDS) continue;
        const uint32_t key = 4 * delta + (batch[2 * i + 1] % 4U);
        const size_t n = group_len[key];
        if (n > capacity - used) return false;
        used += n;
    }
    *out_used = used;
    return true;
}

static bool indexed_fill(uint32_t base, _array const uint16_t *group_start,
                         _array const uint16_t *group_len, _array const uint32_t *hits,
                         _array const uint32_t *batch, size_t count,
                         _array uint32_t *out, size_t capacity, size_t *out_used)
    _requires(group_start._length >= MAX_KINDS * 4)
    _requires(group_len._length >= MAX_KINDS * 4)
    _requires(hits._length >= MAX_RULES * 4)
    _requires(count <= batch._length / 2)
    _requires(capacity <= out._length / 2)
    _requires(_forall(size_t k, k < MAX_KINDS * 4 ==>
        (size_t)group_start[k] + (size_t)group_len[k] <= MAX_RULES * 4))
    _ensures(out._length == _old(out._length))
    _ensures(return ==> *out_used <= capacity)
{
    size_t used = 0;
    for (size_t i = 0; i < count; ++i)
        _invariant(i <= count && used <= capacity)
        _invariant(group_start._length >= MAX_KINDS * 4 && group_len._length >= MAX_KINDS * 4 && hits._length >= MAX_RULES * 4)
        _invariant(count <= batch._length / 2 && capacity <= out._length / 2)
        _invariant(out._length == _old(out._length))
    {
        const uint32_t delta = batch[2 * i] - base;
        if (delta >= MAX_KINDS) continue;
        const uint32_t key = 4 * delta + (batch[2 * i + 1] % 4U);
        const uint32_t start = (uint32_t)group_start[key];
        const uint32_t n = (uint32_t)group_len[key];
        if ((size_t)n > capacity - used) return false;
        for (uint32_t j = 0; j < n; ++j)
            _invariant(j <= n && i < count && used <= capacity && (size_t)n <= capacity - used)
            _invariant(start <= MAX_RULES * 4 && n <= MAX_RULES * 4 && start + n <= MAX_RULES * 4)
            _invariant(hits._length >= MAX_RULES * 4 && count <= batch._length / 2 && capacity <= out._length / 2)
            _invariant(out._length == _old(out._length))
        {
            out[2 * (used + (size_t)j)] = (uint32_t)i;
            out[2 * (used + (size_t)j) + 1] = hits[start + j];
        }
        used += (size_t)n;
    }
    *out_used = used;
    return true;
}

#ifndef C2PULSE
static napi_value match(napi_env env, napi_callback_info info) {
    napi_value args[2], buffer, result;
    size_t argc = 2, nr, count;
    const uint32_t *rules, *batch;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok ||
        argc != 2 || !words(env, args[0], 4, &rules, &nr) ||
        !words(env, args[1], 2, &batch, &count) || count > UINT32_MAX) {
        napi_throw_type_error(env, NULL, "Invalid matcher inputs");
        return NULL;
    }

    lookup storage;
    bool has_table = false;
    if (nr > 1 && count >= 32 &&
        prepare(storage.group_start, storage.group_len, storage.hits, &storage.base, rules, nr)) {
        has_table = true;
    }
    size_t max_pairs = SIZE_MAX / (2 * sizeof(uint32_t));
    size_t pairs = 0;
    bool ok;
    if (nr == 1) ok = single_count(rules, batch, count, max_pairs, &pairs);
    else if (has_table) ok = indexed_count(storage.base, storage.group_len, batch, count, max_pairs, &pairs);
    else ok = scan_count(rules, nr, batch, count, max_pairs, &pairs);

    void *data;
    if (!ok ||
        napi_create_arraybuffer(env, pairs * 2 * sizeof(uint32_t), &data, &buffer) != napi_ok) {
        napi_throw_range_error(env, NULL, "Failed to allocate matcher output");
        return NULL;
    }
    if (pairs) {
        size_t written = 0;
        bool fill_ok;
        if (nr == 1) fill_ok = single_fill(rules, batch, count, (uint32_t *)data, pairs, &written);
        else if (has_table) fill_ok = indexed_fill(storage.base, storage.group_start, storage.group_len, storage.hits, batch, count, (uint32_t *)data, pairs, &written);
        else fill_ok = scan_fill(rules, nr, batch, count, (uint32_t *)data, pairs, &written);
        if (!fill_ok || written != pairs) {
            napi_throw_range_error(env, NULL, "Failed to allocate matcher output");
            return NULL;
        }
    }
    if (napi_create_typedarray(env, napi_uint32_array, pairs * 2, buffer, 0, &result) != napi_ok) {
        napi_throw_range_error(env, NULL, "Failed to allocate matcher output");
        return NULL;
    }
    return result;
}

NAPI_MODULE_INIT() {
    (void)exports;
    napi_value fn;
    if (napi_create_function(env, "match", NAPI_AUTO_LENGTH, match, NULL, &fn) != napi_ok) return NULL;
    return fn;
}
#endif
