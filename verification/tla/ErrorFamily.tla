---------------------------- MODULE ErrorFamily ----------------------------
VARIABLES types, actual, guarded, phase
vars == <<types,actual,guarded,phase>>
Kinds == {"array","text","regexp"}
Init == /\ types \in SUBSET Kinds
        /\ actual \in types
        /\ guarded \in BOOLEAN
        /\ phase = "start"
Check == /\ phase = "start"
         /\ phase' = IF guarded /\ actual # "array" THEN "format"
                     ELSE IF guarded \/ types = {"array"} THEN "join" ELSE "delegate"
         /\ UNCHANGED <<types,actual,guarded>>
Next == Check \/ (phase # "start" /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Sound == (phase = "join" => actual = "array")
Total == <>(phase # "start")
==========================================================================
