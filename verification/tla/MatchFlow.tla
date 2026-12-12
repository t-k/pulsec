---------------------------- MODULE MatchFlow ----------------------------
VARIABLES phase, actual, inferred
vars == <<phase,actual,inferred>>
Init == /\ phase = "entry"
        /\ actual = "undefined"
        /\ inferred = {actual}
Attempt == /\ phase = "entry"
           /\ actual' \in {actual,"null","match"}
           /\ inferred' = inferred \cup {"null","match"}
           /\ phase' = "guard"
Guard == /\ phase = "guard"
         /\ phase' = IF actual = "match" THEN "index" ELSE "exit"
         /\ inferred' = IF phase' = "index" THEN inferred \ {"null","undefined"} ELSE inferred
         /\ UNCHANGED actual
Next == Attempt \/ Guard \/ (phase \in {"exit","index"} /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Sound == /\ actual \in inferred
         /\ (phase = "index" => inferred = {"match"})
Total == <>(phase \in {"exit","index"})
==========================================================================
