---------------------------- MODULE ErrorBranches ----------------------------
EXTENDS Naturals
Branches == 1..3
VARIABLES values, pending, proven
Init == /\ values \in [Branches -> {"string","other","missing"}]
        /\ pending = Branches
        /\ proven = TRUE
Next == \/ /\ pending = {}
           /\ UNCHANGED <<values, pending, proven>>
        \/ /\ \E i \in pending :
                /\ pending' = pending \ {i}
                /\ proven' = (proven /\ values[i] = "string")
           /\ UNCHANGED values
Sound == proven = (\A i \in Branches \ pending : values[i] = "string")
=============================================================================
