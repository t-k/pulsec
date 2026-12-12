-------------------------- MODULE LocalProbe --------------------------
VARIABLES optional, guard, phase, maybe, accepted
vars == <<optional, guard, phase, maybe, accepted>>
Init == /\ optional \in BOOLEAN /\ guard \in BOOLEAN
        /\ phase = "left" /\ maybe = optional /\ accepted = FALSE
Right == /\ phase = "left" /\ phase' = "right"
         /\ maybe' = (optional /\ ~guard)
         /\ UNCHANGED <<optional,guard,accepted>>
Finish == /\ phase = "right" /\ phase' = "done"
          /\ accepted' = ~maybe /\ maybe' = optional
          /\ UNCHANGED <<optional,guard>>
Done == phase = "done"
Next == Right \/ Finish \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Sound == Done => (maybe = optional /\ (accepted = (~optional \/ guard)))
Total == <>Done
=======================================================================
