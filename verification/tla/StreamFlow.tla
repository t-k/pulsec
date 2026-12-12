---- MODULE StreamFlow ----
EXTENDS TLC
VARIABLES phase, defined, appended
Init == /\ phase = "reading" /\ defined = FALSE /\ appended = FALSE
Next ==
  \/ /\ phase = "reading" /\ defined' \in BOOLEAN /\ phase' = "guard" /\ appended' = FALSE
  \/ /\ phase = "guard" /\ phase' = IF defined THEN "check" ELSE "done"
     /\ appended' = defined /\ UNCHANGED defined
  \/ /\ phase = "check" /\ phase' \in {"reading","cancel"} /\ UNCHANGED <<defined,appended>>
  \/ /\ phase \in {"done","cancel"} /\ UNCHANGED <<phase,defined,appended>>
SafeRead == appended => defined
Stopped == (phase = "done") => ~defined
Cancelled == (phase = "cancel") => appended
====
