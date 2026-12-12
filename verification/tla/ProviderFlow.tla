---- MODULE ProviderFlow ----
EXTENDS TLC
VARIABLES phase, fields, registered
Init == /\ phase = "create" /\ fields = {} /\ registered = FALSE
Next ==
  \/ /\ phase = "create" /\ phase' = "assign" /\ UNCHANGED <<fields,registered>>
  \/ /\ phase = "assign" /\ fields # {"values","self"}
     /\ \E f \in {"values","self"} \ fields : fields' = fields \cup {f}
     /\ UNCHANGED <<phase,registered>>
  \/ /\ phase = "assign" /\ fields = {"values","self"} /\ registered' = TRUE
     /\ phase' = "return" /\ UNCHANGED fields
  \/ /\ phase = "return" /\ UNCHANGED <<phase,fields,registered>>
Ready == registered => fields = {"values","self"}
Published == phase = "return" => registered
====
