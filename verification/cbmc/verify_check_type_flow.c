#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include "Custard.h"

void proof_check_type_flow(uint64_t input, uint64_t test, bool yes, bool no, unsigned bit)
{
    __CPROVER_assume(bit < 64);
    uint64_t output = PulsecTypeFlow_join_reachable(input, test, yes, no);
    bool input_member = ((input >> bit) & UINT64_C(1)) != 0;
    bool guard_accepts = ((test >> bit) & UINT64_C(1)) != 0;
    bool output_member = ((output >> bit) & UINT64_C(1)) != 0;
    assert(output_member == (input_member && (guard_accepts ? yes : no)));
    assert(!yes || !no || output == input);
    assert(yes || no || output == 0);
    bool sub = PulsecTypeSets_subset(input, test);
    assert(sub == ((input & ~test) == 0));
    bool fits = PulsecTypeSets_fits(input, test);
    assert(fits == (input != 0 && sub));
    bool disj = PulsecTypeSets_disjoint(input, test);
    assert(disj == ((input & test) == 0));
}

#include "type-flow.h"

void proof_check_type_batch(uint64_t a, uint64_t b, uint64_t c, uint64_t x, uint64_t y, uint64_t z,
                           unsigned count, unsigned input_size, unsigned guard_size, unsigned output_size,
                           bool yes, bool no)
{
    __CPROVER_assume(count <= 3 && input_size <= 3 && guard_size <= 3 && output_size <= 3);
    const uint64_t input[] = {a, b, c};
    const uint64_t guards[] = {x, y, z};
    uint64_t result[] = {x, y, z};
    bool ok = pulsec_check_join_batch(input, input_size, guards, guard_size, result, output_size, count, yes, no);
    assert(ok == (count <= input_size && count <= guard_size && count <= output_size));
    for (unsigned i = 0; i < 3; ++i) {
        uint64_t expected = guards[i];
        if (ok && i < count) {
            uint64_t allowed = (yes ? guards[i] : 0) | (no ? ~guards[i] : 0);
            expected = input[i] & allowed;
        }
        assert(result[i] == expected);
    }
}
