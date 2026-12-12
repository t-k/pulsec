------------------------ MODULE ResponseFlow ------------------------
VARIABLES phase, actual, inferred, guard
vars == <<phase,actual,inferred,guard>>
Values == {"string","null"}
Init == /\ actual \in Values
        /\ guard \in BOOLEAN
        /\ phase = "left"
        /\ inferred = Values
Enter == /\ phase = "left"
         /\ phase' = IF guard /\ actual = "null" THEN "exit" ELSE "right"
         /\ inferred' = IF phase' = "right" /\ guard THEN inferred \ {"null"} ELSE inferred
         /\ UNCHANGED <<actual,guard>>
Leave == /\ phase = "right"
         /\ phase' = "exit"
         /\ inferred' = Values
         /\ UNCHANGED <<actual,guard>>
Next == Enter \/ Leave \/ (phase = "exit" /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Sound == /\ actual \in inferred
         /\ (phase = "right" /\ guard => "null" \notin inferred)
         /\ (phase = "exit" => inferred = Values)
Total == <>(phase = "exit")
=====================================================================
