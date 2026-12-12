---- MODULE StorageFlow ----
EXTENDS TLC
VARIABLES phase, bound, value
Init == /\ phase = "caller" /\ bound \in BOOLEAN /\ value = "unknown"
Next ==
  \/ /\ phase = "caller" /\ phase' = "read" /\ UNCHANGED bound
     /\ value' = IF bound THEN "context" ELSE "undefined"
  \/ /\ phase = "read" /\ phase' = IF value = "undefined" THEN "throw" ELSE "return"
     /\ UNCHANGED <<bound,value>>
  \/ /\ phase \in {"return","throw"} /\ UNCHANGED <<phase,bound,value>>
Narrowed == (phase = "return") => (bound /\ value = "context")
Missing == (phase = "throw") => ~bound
====
