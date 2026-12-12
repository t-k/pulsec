---------------------------- MODULE ViewFlow ----------------------------
VARIABLES cb, pair, phase
vars == <<cb,pair,phase>>
Init == /\ cb \in {"missing","function"}
        /\ pair \in [{"x","y"} -> {"text","null"}]
        /\ phase = "default"
Assign == /\ phase = "default"
          /\ cb' = IF cb = "missing" THEN "function" ELSE cb
          /\ phase' = "call"
          /\ UNCHANGED pair
Guard == /\ phase = "call"
         /\ phase' = IF pair["x"] = "null" \/ pair["y"] = "null" THEN "exit" ELSE "compare"
         /\ UNCHANGED <<cb,pair>>
Next == Assign \/ Guard \/ (phase \in {"exit","compare"} /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Sound == /\ (phase = "call" => cb = "function")
         /\ (phase = "compare" => \A k \in {"x","y"} : pair[k] = "text")
Total == <>(phase \in {"exit","compare"})
==========================================================================
