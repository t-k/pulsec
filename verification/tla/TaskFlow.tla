---- MODULE TaskFlow ----
EXTENDS TLC
VARIABLES phase, promise, resolver, captured
Init == /\ phase = "entry" /\ promise \in BOOLEAN /\ resolver \in BOOLEAN /\ captured = FALSE
Next ==
  \/ /\ phase = "entry" /\ phase' = "queue" /\ promise' = TRUE
     /\ captured' = TRUE /\ UNCHANGED resolver
  \/ /\ phase = "queue" /\ phase' = "entry" /\ resolver' \in BOOLEAN
     /\ UNCHANGED <<promise,captured>>
  \/ /\ phase = "entry" /\ phase' = IF resolver THEN "resolve" ELSE "result"
     /\ UNCHANGED <<resolver,promise,captured>>
  \/ /\ phase \in {"resolve","result"} /\ UNCHANGED <<phase,resolver,promise,captured>>
Queued == captured => promise
Narrowed == /\ phase = "resolve" => resolver
            /\ phase = "result" => ~resolver
====
