------------------------------ MODULE Tag ------------------------------
VARIABLES pc, known, labels, possible, selected
Arms == {1, 2, 3}
Init == /\ known \in BOOLEAN /\ labels \in [Arms -> BOOLEAN]
        /\ pc = "before" /\ possible = Arms /\ selected = Arms
Guard == /\ pc = "before" /\ pc' = "guarded"
         /\ possible' = {a \in Arms : labels[a]}
         /\ selected' = IF known /\ possible' # {} THEN possible' ELSE Arms
Exit == /\ pc = "guarded" /\ pc' = "after"
        /\ possible' = Arms /\ selected' = Arms
Next == /\ UNCHANGED <<known, labels>>
        /\ (Guard \/ Exit \/ (pc = "after" /\ UNCHANGED <<pc, possible, selected>>))
Sound == possible \subseteq selected /\ (pc = "after" => selected = Arms)
========================================================================
