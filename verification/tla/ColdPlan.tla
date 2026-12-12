------------------------------ MODULE ColdPlan ------------------------------
EXTENDS FiniteSets, Naturals
Files == {"A","B","C"}
VARIABLES eligible, shared, full, pending
Init == /\ eligible \in SUBSET Files
        /\ pending = Files
        /\ shared = {}
        /\ full = {}
Next == \/ /\ pending = {}
           /\ UNCHANGED <<eligible, shared, full, pending>>
        \/ /\ \E f \in pending :
                /\ pending' = pending \ {f}
                /\ shared' = IF f \in eligible THEN shared \cup {f} ELSE shared
                /\ full' = IF f \in eligible THEN full ELSE full \cup {f}
           /\ UNCHANGED eligible
Partition == /\ shared \subseteq eligible
             /\ full \subseteq (Files \ eligible)
             /\ pending \cup shared \cup full = Files
             /\ Cardinality(pending) + Cardinality(shared) + Cardinality(full) = Cardinality(Files)
=============================================================================
