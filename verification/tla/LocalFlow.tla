------------------------- MODULE LocalFlow -------------------------
EXTENDS FiniteSets
VARIABLES writes, inferred, rejected
vars == <<writes, inferred, rejected>>
Init == /\ writes = {}
        /\ inferred = FALSE
        /\ rejected = FALSE
Push(t) == /\ writes' = writes \cup {t}
           /\ inferred' = (inferred \/ (t = "string"))
           /\ rejected' = (rejected \/ (t # "string"))
Read == /\ UNCHANGED <<writes, inferred>>
        /\ rejected' = (rejected \/ ~inferred)
Next == Read \/ (\E t \in {"string", "number", "undefined"} : Push(t))
Spec == Init /\ [][Next]_vars
Safe == (inferred /\ ~rejected) => writes = {"string"}
ReadNeedsEvidence == (~inferred /\ Read) => rejected'
ReadSafety == [][ReadNeedsEvidence]_vars
====================================================================
