-------------------------- MODULE LazyProbe --------------------------
VARIABLES phase, writable, boolean, stored
vars == <<phase,writable,boolean,stored>>
Init == /\ phase = "start" /\ writable \in BOOLEAN /\ boolean \in BOOLEAN /\ stored = FALSE
Read == /\ phase = "start" /\ phase' \in {"short","read"} /\ UNCHANGED <<writable,boolean,stored>>
Eval == /\ phase = "read" /\ phase' = "computed" /\ UNCHANGED <<writable,boolean,stored>>
Save == /\ phase = "computed" /\ stored' = (writable /\ boolean) /\ phase' = (IF stored' THEN "saved" ELSE "invalid") /\ UNCHANGED <<writable,boolean>>
Finish == /\ phase = "saved" /\ phase' = "done" /\ UNCHANGED <<writable,boolean,stored>>
Terminal == phase \in {"short","done","invalid"}
Next == Read \/ Eval \/ Save \/ Finish \/ (Terminal /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Sound == /\ (stored => (writable /\ boolean)) /\ (phase = "done" => stored) /\ (phase = "short" => ~stored)
Total == <>Terminal
==========================================================================
