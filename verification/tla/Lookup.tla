------------------------- MODULE Lookup -------------------------
EXTENDS Naturals
VARIABLES key, hit, phase
vars == <<key,hit,phase>>
Init == /\ key \in {"string","other"}
        /\ hit \in BOOLEAN
        /\ phase = "start"
Next == \/ /\ phase = "start"
           /\ phase' = IF key = "string" THEN "index" ELSE "missing"
           /\ UNCHANGED <<key,hit>>
        \/ /\ phase = "index"
           /\ phase' = IF hit THEN "return" ELSE "missing"
           /\ UNCHANGED <<key,hit>>
        \/ /\ phase = "missing"
           /\ phase' = "throw"
           /\ UNCHANGED <<key,hit>>
        \/ /\ phase \in {"return","throw"}
           /\ UNCHANGED vars
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Safe == /\ (phase = "index" => key = "string")
        /\ (phase = "return" => key = "string" /\ hit)
Total == <>(phase \in {"return","throw"})
====================================================================
