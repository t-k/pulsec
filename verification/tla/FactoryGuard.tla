---------------------------- MODULE FactoryGuard ----------------------------
VARIABLES phase, valid, checked
vars == <<phase,valid,checked>>
Parts == {"signature","body","dependency"}
Init == /\ valid \in SUBSET Parts /\ checked = {} /\ phase = "verify"
Step == /\ phase = "verify" /\ checked # Parts
        /\ \E p \in Parts \ checked:
           /\ checked' = checked \cup {p}
           /\ phase' = IF p \in valid THEN "verify" ELSE "delegate"
        /\ UNCHANGED valid
Commit == /\ phase = "verify" /\ checked = Parts /\ phase' = "local"
          /\ UNCHANGED <<valid,checked>>
Done == phase \in {"local","delegate"}
Next == Step \/ Commit \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Sound == (phase = "local" => checked = Parts /\ valid = Parts)
Total == <>Done
==========================================================================
