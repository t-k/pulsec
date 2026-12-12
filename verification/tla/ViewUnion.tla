---------------------------- MODULE ViewUnion ----------------------------
VARIABLES written, path, phase, assigned
vars == <<written,path,phase,assigned>>
Paths == {"view","convert"}
Init == /\ written \in SUBSET Paths
        /\ path \in Paths
        /\ phase = "start"
        /\ assigned = FALSE
Branch == /\ phase = "start"
          /\ phase' = "join"
          /\ assigned' = (path \in written)
          /\ UNCHANGED <<written,path>>
Join == /\ phase = "join"
        /\ phase' = IF written = Paths THEN "read" ELSE "delegate"
        /\ UNCHANGED <<written,path,assigned>>
Next == Branch \/ Join \/ (phase \in {"read","delegate"} /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Sound == (phase = "read" => assigned)
Total == <>(phase \in {"read","delegate"})
==========================================================================
