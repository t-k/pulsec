------------------------- MODULE AsyncOverload -------------------------
EXTENDS Naturals
VARIABLES arg, phase, result
vars == <<arg,phase,result>>
Inputs == {"direct","factory"}
Init == /\ arg \in Inputs
        /\ phase = "select"
        /\ result = {}
Select == /\ phase = "select"
          /\ phase' = "call"
          /\ UNCHANGED <<arg,result>>
Return == /\ phase = "call"
          /\ result' = IF arg = "factory" THEN {"base","detail"} ELSE {"base"}
          /\ phase' = "return"
          /\ UNCHANGED arg
Next == Select \/ Return \/ (phase = "return" /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Sound == phase = "return" => /\ "base" \in result
                             /\ (arg = "factory" => "detail" \in result)
                             /\ result \subseteq {"base","detail"}
Total == <>(phase = "return")
====================================================================
