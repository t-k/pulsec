---------------------------- MODULE ByteFlow ----------------------------
VARIABLES phase, actual, inferred, target
vars == <<phase,actual,inferred,target>>
Values == {"string","bytes"}
Init == /\ actual \in Values
        /\ target \in Values
        /\ inferred = Values
        /\ phase = "entry"
Narrow == /\ phase = "entry"
          /\ inferred' = IF actual = "string" THEN inferred \cap {"string"} ELSE inferred \ {"string"}
          /\ phase' = "branch"
          /\ UNCHANGED <<target,actual>>
Convert == /\ phase = "branch"
           /\ inferred' = IF target \in inferred THEN inferred ELSE Values \ inferred
           /\ actual' = target
           /\ phase' = "join"
           /\ UNCHANGED target
Next == Narrow \/ Convert \/ (phase = "join" /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Sound == /\ actual \in inferred
         /\ (phase = "branch" => inferred = {actual})
         /\ (phase = "join" => inferred = {target})
Total == <>(phase = "join")
=========================================================================
