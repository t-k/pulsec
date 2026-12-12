#include <node_api.h>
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

    size_t pairs = scan(rules, nr, batch, count, NULL, SIZE_MAX / (2 * sizeof(uint32_t)));
    void *data;
    if (pairs == SIZE_MAX ||
        napi_create_arraybuffer(env, pairs * 2 * sizeof(uint32_t), &data, &buffer) != napi_ok ||
        (pairs && scan(rules, nr, batch, count, data, pairs) != pairs) ||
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
