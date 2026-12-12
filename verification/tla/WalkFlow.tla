---------------------------- MODULE WalkFlow ----------------------------
VARIABLES matches, known, phase
vars == <<matches,known,phase>>
Init == /\ matches \in BOOLEAN /\ known = FALSE /\ phase = "test"
Test == /\ phase = "test" /\ phase' = IF matches THEN "call" ELSE "join"
        /\ known' = matches /\ UNCHANGED matches
Leave == /\ phase = "call" /\ phase' \in {"join","return"}
         /\ known' = FALSE /\ UNCHANGED matches
Done == phase \in {"return","join"}
Next == Test \/ Leave \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Sound == /\ (phase = "call" => known /\ matches)
         /\ (phase = "join" => ~known)
Total == <>Done
==========================================================================
