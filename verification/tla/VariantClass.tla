---------------------------- MODULE VariantClass ----------------------------
VARIABLES tag, payload, phase
vars == <<tag,payload,phase>>
Init == /\ tag \in BOOLEAN /\ payload = IF tag THEN "result" ELSE "undefined"
        /\ phase = "inspect"
Inspect == /\ phase = "inspect" /\ phase' = IF tag THEN "read" ELSE "invoke"
           /\ UNCHANGED <<tag,payload>>
Build == /\ phase = "invoke" /\ tag' \in BOOLEAN
         /\ payload' = IF tag' THEN "result" ELSE "undefined"
         /\ phase' = "new"
Done == phase \in {"read","new"}
Next == Inspect \/ Build \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Sound == /\ (phase = "read" => payload = "result")
         /\ (tag <=> payload = "result")
Total == <>Done
==========================================================================
