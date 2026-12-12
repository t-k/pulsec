---------------------------- MODULE ParseOverload ----------------------------
VARIABLES phase, written, narrowed
vars == <<phase,written,narrowed>>
Init == /\ phase = "bytes" /\ written = {} /\ narrowed = FALSE
Assign == /\ phase \in {"bytes","data"}
          /\ phase' = IF phase = "bytes" THEN "data" ELSE "guard"
          /\ written' = written \cup {phase} /\ UNCHANGED narrowed
Fail == /\ phase \in {"bytes","data","guard"}
        /\ phase' \in {"throw","delegate"} /\ UNCHANGED <<written,narrowed>>
Guard == /\ phase = "guard" /\ phase' = "return" /\ narrowed' = TRUE /\ UNCHANGED written
Done == phase \in {"throw","delegate","return"}
Next == Assign \/ Fail \/ Guard \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Sound == /\ (phase = "data" => "bytes" \in written)
         /\ (phase = "return" => narrowed /\ written = {"bytes","data"})
Total == <>Done
==========================================================================
