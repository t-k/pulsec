---------------------------- MODULE Guard ----------------------------
VARIABLES immutable, direct, alternative, pc, actual, inferred
Init == /\ immutable \in BOOLEAN /\ direct \in BOOLEAN /\ alternative \in BOOLEAN
        /\ pc = "init" /\ actual = {} /\ inferred = {}
Assign == /\ pc = "init" /\ pc' = "assigned"
          /\ actual' = IF alternative THEN {"rhs", "fallback"} ELSE {"rhs", "falsy"}
          /\ inferred' = actual'
Read == /\ pc = "assigned" /\ pc' = "read"
        /\ actual' = (actual \cup (IF immutable THEN {} ELSE {"write"}))
                     \ (IF direct THEN {"falsy"} ELSE {})
        /\ inferred' = IF immutable /\ direct /\ ~alternative THEN {"rhs"}
                        ELSE inferred \cup (IF immutable THEN {} ELSE {"write"})
Next == /\ UNCHANGED <<immutable, direct, alternative>>
        /\ (Assign \/ Read \/ (pc = "read" /\ UNCHANGED <<pc, actual, inferred>>))
Sound == actual \subseteq inferred
=========================================================================
