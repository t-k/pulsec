---- MODULE FormatFlow ----
EXTENDS Naturals,TLC
VARIABLES cursor, known, callee, accepted
Init == /\ cursor = 1 /\ known = {} /\ callee = 0 /\ accepted = FALSE
Next ==
  \/ /\ cursor <= 5 /\ callee' \in 0..5
     /\ accepted' = (callee' = 0 \/ callee' \in known)
     /\ known' = IF accepted' THEN known \cup {cursor} ELSE known
     /\ cursor' = cursor + 1
  \/ /\ cursor > 5 /\ UNCHANGED <<cursor,known,callee,accepted>>
Previous == accepted => (callee < cursor - 1 /\ (callee = 0 \/ callee \in known))
NoForward == known \subseteq 1..(cursor-1)
====
