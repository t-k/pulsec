------------------------- MODULE LookupMemo -------------------------
EXTENDS Naturals
VARIABLES stage, valid, accepted
vars == <<stage, valid, accepted>>
Init == /\ stage = "new"
        /\ valid \in BOOLEAN
        /\ accepted = FALSE
Next == \/ /\ stage = "new"
           /\ stage' = "checking"
           /\ UNCHANGED <<valid,accepted>>
        \/ /\ stage = "checking"
           /\ stage' = IF valid THEN "ok" ELSE "failed"
           /\ UNCHANGED <<valid,accepted>>
        \/ /\ stage # "new"
           /\ accepted' = (stage = "ok")
           /\ UNCHANGED <<valid,stage>>
Spec == Init /\ [][Next]_vars
Safe == accepted => (stage = "ok" /\ valid)
====================================================================
