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
    bool single = PulsecTypeSets_is_singleton(input);
    assert(single == (input != 0 && (input & (input - 1)) == 0));
    uint64_t coal = PulsecTypeFlow_coalesce_nullish(input, test, output);
    uint64_t want_coal = ((input & test) == 0) ? input : ((input & ~test) | output);
    assert(coal == want_coal);
    uint64_t d_ab = PulsecTypeFlow_distribute_cond3(input | test, input, test, output);
    uint64_t d_a = PulsecTypeFlow_distribute_cond3(input, input, test, output);
    uint64_t d_b = PulsecTypeFlow_distribute_cond3(test, input, test, output);
    assert(d_ab == (d_a | d_b));
    assert(PulsecTypeFlow_check_member_access(0, test) == false);
    assert(PulsecTypeFlow_check_member_access(input, test) == fits);
    assert(PulsecTypeFlow_check_arg_assignable(0, test, true) == true);
    assert(PulsecTypeFlow_check_arg_assignable(0, test, false) == false);
    assert(PulsecTypeFlow_check_assign_valid(test, input, yes) == (yes && fits));
    uint64_t af = PulsecTypeFlow_check_assign_flow(test, output, input, yes, no);
    assert(af == ((yes && fits) ? (no ? output : input) : 0));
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

void proof_check_env_and_widen(uint64_t a, uint64_t b, uint64_t c, uint64_t x, uint64_t y, uint64_t z,
                               uint8_t f0, uint8_t f1, uint8_t f2,
                               unsigned count, unsigned s1, unsigned s2, unsigned s3, unsigned sout,
                               bool then_ok, bool else_ok)
{
    __CPROVER_assume(count <= 3 && s1 <= 3 && s2 <= 3 && s3 <= 3 && sout <= 3);
    const uint64_t thens[] = {a, b, c};
    const uint64_t elses[] = {x, y, z};
    const uint8_t flags[] = {f0, f1, f2};
    uint64_t out_join[] = {x, y, z};
    bool ok_join = pulsec_check_join_env_batch(thens, s1, elses, s2, out_join, sout, count, then_ok, else_ok);
    assert(ok_join == (count <= s1 && count <= s2 && count <= sout));
    for (unsigned i = 0; i < 3; ++i) {
        uint64_t want = elses[i];
        if (ok_join && i < count) {
            want = (then_ok ? thens[i] : 0) | (else_ok ? elses[i] : 0);
        }
        assert(out_join[i] == want);
    }
    uint64_t out_widen[] = {a, b, c};
    bool ok_widen = pulsec_check_widen_captured_batch(thens, s1, elses, s2, flags, s3, out_widen, sout, count);
    assert(ok_widen == (count <= s1 && count <= s2 && count <= s3 && count <= sout));
    for (unsigned i = 0; i < 3; ++i) {
        uint64_t want = thens[i];
        if (ok_widen && i < count) {
            want = (flags[i] != 0) ? thens[i] : elses[i];
        }
        assert(out_widen[i] == want);
    }
}
