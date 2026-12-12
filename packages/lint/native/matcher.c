#include <node_api.h>
#if defined(__aarch64__) && defined(__ARM_NEON)
#include <arm_neon.h>
#endif
#include <string.h>
#include <stdbool.h>
#include <stdint.h>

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

// Rows are [kind, required, forbidden, original rule index].
static size_t first_rule(const uint32_t *rules, size_t n, uint32_t kind) {
    size_t lo = 0;
    while (lo < n) {
        size_t mid = lo + (n - lo) / 2;
        if (rules[mid * 4] < kind) lo = mid + 1;
        else n = mid;
    }
    return lo;
}

static size_t scan(const uint32_t *rules, size_t nr, const uint32_t *batch,
                   size_t count, uint32_t *out, size_t capacity) {
    size_t used = 0;
    size_t first = 0;
    for (size_t i = 0; i < count; ++i) {
        uint32_t kind = batch[2 * i], flags = batch[2 * i + 1];
        if (!i || batch[2 * i - 2] != kind) first = first_rule(rules, nr, kind);
        for (size_t j = first; j < nr; ++j) {
            const uint32_t *row = rules + j * 4;
            if (row[0] != kind) break;
            if ((flags & row[1]) != row[1] || (flags & row[2])) continue;
            if (used >= capacity) return SIZE_MAX;
            if (out) {
                out[2 * used] = (uint32_t)i;
                out[2 * used + 1] = row[3];
            }
            ++used;
        }
    }
    return used;
}

// A single rule produces at most count <= UINT32_MAX hits. The lane counts
// and their horizontal sum therefore fit in 32 bits even on long batches.
static size_t single(const uint32_t *rule, const uint32_t *batch, size_t count,
                     uint32_t *out, size_t capacity) {
    size_t used = 0;
    const uint32_t kind = rule[0], required = rule[1], forbidden = rule[2];
    if (!out) {
        size_t i = 0;
#if defined(__aarch64__) && defined(__ARM_NEON)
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
        for (; i < count; ++i) {
            uint32_t flags = batch[2 * i + 1];
            used += (batch[2 * i] == kind) & ((flags & required) == required)
                  & ((flags & forbidden) == 0);
        }
        return used <= capacity ? used : SIZE_MAX;
    }
    for (size_t i = 0; i < count; ++i) {
        uint32_t flags = batch[2 * i + 1];
        if ((batch[2 * i] == kind) & ((flags & required) == required)
            & ((flags & forbidden) == 0)) {
            if (used >= capacity) return SIZE_MAX;
            out[2 * used] = (uint32_t)i;
            out[2 * used + 1] = rule[3];
            ++used;
        }
    }
    return used;
}

// For common two-bit patterns store the ordered hits for each kind and flag
// pair. A rule contributes at most once to each of the four flag values.
enum { MAX_RULES = 256, MAX_KINDS = 64 };
typedef struct {
    uint32_t base;
    struct { uint16_t start, length; } groups[MAX_KINDS * 4];
    uint32_t hits[MAX_RULES * 4];
} lookup;

static bool prepare(lookup *table, const uint32_t *rules, size_t nr) {
    if (!nr || nr > MAX_RULES) return false;
    table->base = rules[0];
    for (size_t i = 0; i < nr; ++i) {
        const uint32_t *row = rules + i * 4;
        if (row[0] - table->base >= MAX_KINDS || (row[1] | row[2]) > 3 ||
            (i && row[0] < rules[(i - 1) * 4])) return false;
    }
    memset(table->groups, 0, sizeof(table->groups));
    uint16_t pos = 0;
    for (size_t i = 0; i < nr;) {
        const uint32_t kind = rules[i * 4];
        size_t end = i + 1;
        while (end < nr && rules[end * 4] == kind) ++end;
        for (uint32_t flags = 0; flags < 4; ++flags) {
            const uint32_t key = (kind - table->base) * 4 + flags;
            table->groups[key].start = pos;
            for (size_t j = i; j < end; ++j) {
                const uint32_t *row = rules + j * 4;
                if ((flags & row[1]) == row[1] && !(flags & row[2]))
                    table->hits[pos++] = row[3];
            }
            table->groups[key].length = pos - table->groups[key].start;
        }
        i = end;
    }
    return true;
}

static size_t indexed(const lookup *table, const uint32_t *batch, size_t count,
                      uint32_t *out, size_t capacity) {
    size_t used = 0;
    for (size_t i = 0; i < count; ++i) {
        const uint32_t delta = batch[2 * i] - table->base;
        if (delta >= MAX_KINDS) continue;
        const uint32_t key = 4 * delta + (batch[2 * i + 1] & 3);
        const size_t n = table->groups[key].length;
        if (n > capacity - used) return SIZE_MAX;
        if (out) {
            const uint32_t *hits = table->hits + table->groups[key].start;
            for (size_t j = 0; j < n; ++j) {
                out[2 * (used + j)] = (uint32_t)i;
                out[2 * (used + j) + 1] = hits[j];
            }
        }
        used += n;
    }
    return used;
}

static size_t dispatch(const uint32_t *rules, size_t nr, const uint32_t *batch,
                       size_t count, const lookup *table, uint32_t *out, size_t capacity) {
    if (nr == 1) return single(rules, batch, count, out, capacity);
    if (table) return indexed(table, batch, count, out, capacity);
    return scan(rules, nr, batch, count, out, capacity);
}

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
    const lookup *table = NULL;
    if (nr > 1 && count >= 32 && prepare(&storage, rules, nr)) table = &storage;
    size_t pairs = dispatch(rules, nr, batch, count, table, NULL, SIZE_MAX / (2 * sizeof(uint32_t)));
    void *data;
    if (pairs == SIZE_MAX ||
        napi_create_arraybuffer(env, pairs * 2 * sizeof(uint32_t), &data, &buffer) != napi_ok ||
        (pairs && dispatch(rules, nr, batch, count, table, data, pairs) != pairs) ||
        napi_create_typedarray(env, napi_uint32_array, pairs * 2, buffer, 0, &result) != napi_ok) {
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
