------------------------------ MODULE BatchHistory ------------------------------
EXTENDS Naturals, FiniteSets
VARIABLES generation, history, pending
Vars == <<generation, history, pending>>
Init == /\ generation = 0 /\ history = {} /\ pending = {}
Dispatch == \E file \in 0..2 : pending' = pending \cup {<<generation, file>>} /\ UNCHANGED <<generation, history>>
Dispose == /\ generation < 2 /\ generation' = generation+1 /\ history' = {} /\ UNCHANGED pending
Reply == \E msg \in pending :
           /\ pending' = pending \ {msg}
           /\ history' = IF msg[1] # generation THEN history ELSE
                          IF Cardinality(history) < 2 THEN history \cup {msg}
                          ELSE (history \ {CHOOSE h \in history: TRUE}) \cup {msg}
           /\ UNCHANGED generation
Spec == Init /\ [][Dispatch \/ Dispose \/ Reply]_Vars
GenerationSafe == /\ Cardinality(history)<=2 /\ \A h \in history: h[1]=generation
============================================================================
