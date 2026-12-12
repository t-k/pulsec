---- MODULE ComponentFlow ----
EXTENDS TLC
VARIABLES pending, handler, phase
Init == /\ pending \in BOOLEAN /\ handler \in {"failure","suspense"} /\ phase = "caught"
Next ==
  \/ /\ phase = "caught"
     /\ phase' = IF (handler = "suspense") = pending THEN "handled" ELSE "thrown"
     /\ UNCHANGED <<pending,handler>>
  \/ /\ phase = "handled" /\ phase' = IF pending THEN "retry" ELSE "fallback"
     /\ UNCHANGED <<pending,handler>>
  \/ /\ phase \in {"thrown","retry","fallback"} /\ UNCHANGED <<pending,handler,phase>>
Retry == (phase = "retry") => (pending /\ handler = "suspense")
Failure == (phase = "fallback") => (~pending /\ handler = "failure")
====
