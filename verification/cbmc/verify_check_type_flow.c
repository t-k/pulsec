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
}
