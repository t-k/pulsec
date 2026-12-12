---------------------------- MODULE GuardedParse ----------------------------
VARIABLES value, proven, phase
vars == <<value,proven,phase>>
Domain == {"text","other","missing"}
Init == /\ value \in Domain /\ proven = FALSE /\ phase = "guard"
Guard == /\ phase = "guard"
         /\ phase' = IF value = "text" THEN "continue" ELSE "throw"
         /\ proven' = (value = "text")
         /\ UNCHANGED value
Assign == /\ phase = "continue" /\ phase' = "check"
          /\ value' \in Domain /\ proven' = FALSE
Keep == /\ phase = "continue" /\ phase' = "check" /\ UNCHANGED <<value,proven>>
Use == /\ phase = "check" /\ phase' = IF proven THEN "call" ELSE "delegate"
       /\ UNCHANGED <<value,proven>>
Done == phase \in {"throw","delegate","call"}
Next == Guard \/ Assign \/ Keep \/ Use \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Sound == (phase = "call" => value = "text")
Total == <>Done
==========================================================================
