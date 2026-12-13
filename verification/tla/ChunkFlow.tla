---- MODULE ChunkFlow ----
EXTENDS TLC
Bits == {"view", "undefined"}
VARIABLES phase, actual, abstract, left, right
Init == /\ phase = "branch" /\ actual \in Bits /\ abstract = Bits
        /\ left = {} /\ right = {}
Next ==
  \/ /\ phase = "branch"
     /\ left' = abstract \cap {"view"}
     /\ right' = (abstract \cap {"undefined"}) \cup {"view"}
     /\ actual' \in IF actual = "view" THEN {"view"} ELSE right'
     /\ phase' = "join"
     /\ UNCHANGED abstract
  \/ /\ phase = "join" /\ abstract' = left \cup right
     /\ phase' = "loop" /\ UNCHANGED <<actual,left,right>>
  \/ /\ phase = "loop" /\ abstract' = Bits /\ actual' \in Bits
     /\ phase' = "branch" /\ UNCHANGED <<left,right>>
Sound == actual \in abstract
====
