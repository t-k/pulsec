---------------------------- MODULE Fresh ----------------------------
EXTENDS Naturals, Sequences
VARIABLES remaining, permitted, replaced, used
Init == /\ remaining \in [1..3 -> {"replace", "call", "other"}]
        /\ permitted = (\A i \in DOMAIN remaining : remaining[i] # "replace")
        /\ replaced = FALSE /\ used = FALSE
Step == /\ Len(remaining) > 0
        /\ replaced' = (replaced \/ Head(remaining) = "replace")
        /\ used' = (permitted /\ Head(remaining) = "call")
        /\ remaining' = Tail(remaining)
        /\ UNCHANGED permitted
Next == Step \/ (Len(remaining) = 0 /\ UNCHANGED <<remaining, permitted, replaced, used>>)
Sound == used => ~replaced
======================================================================
