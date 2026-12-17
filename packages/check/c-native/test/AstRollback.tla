---- MODULE AstRollback ----
EXTENDS Naturals
VARIABLES state, saved, phase
vars == <<state,saved,phase>>
Init == /\ state = [i \in 1..5 |-> 0]
        /\ saved = state /\ phase = "start"
Next == CASE phase = "start" -> /\ saved' = state /\ UNCHANGED state /\ phase' = "try"
          [] phase = "try" -> \/ (\E i \in 1..5 : /\ state[i] < 2 /\ state' = [state EXCEPT ![i] = @ + 1] /\ UNCHANGED <<saved,phase>>)
                               \/ (/\ state' = saved /\ UNCHANGED saved /\ phase' = "restored")
          [] OTHER -> UNCHANGED vars
Sound == phase = "restored" => state = saved
====
