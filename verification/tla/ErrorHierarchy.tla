-------------------------- MODULE ErrorHierarchy --------------------------
VARIABLES phase, initialized, history
vars == <<phase,initialized,history>>
Fields == {"left","right","data"}
Init == /\ phase = "before" /\ initialized = {} /\ history = {}
Super == /\ phase = "before" /\ phase' = "after" /\ UNCHANGED <<initialized,history>>
Assign == /\ phase = "after" /\ \E k \in Fields \ initialized:
             /\ initialized' = initialized \cup {k}
             /\ history' = history \cup {<<phase,k>>}
             /\ UNCHANGED phase
Finish == /\ phase = "after" /\ phase' = IF initialized = Fields THEN "accept" ELSE "reject"
          /\ UNCHANGED <<initialized,history>>
Done == phase \in {"accept","reject"}
Next == Super \/ Assign \/ Finish \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Sound == Done => ((phase = "accept") = (history = ({"after"} \X Fields)))
Total == <>Done
==========================================================================
