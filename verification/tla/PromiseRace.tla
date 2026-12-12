---- MODULE PromiseRace ----
EXTENDS TLC
VARIABLES phase, handle, ready, guard, cleared
Init == /\ phase = "start" /\ handle = "unset" /\ ready = {}
        /\ guard \in BOOLEAN /\ cleared = FALSE
Next ==
  \/ /\ phase = "start" /\ handle' \in {"unset","number"}
     /\ phase' = "wait" /\ UNCHANGED <<ready,guard,cleared>>
  \/ /\ phase = "wait" /\ ready' \in {{"timer"},{"next"},{"next","timer"}}
     /\ phase' = "finally" /\ UNCHANGED <<handle,guard,cleared>>
  \/ /\ phase = "finally" /\ phase' = "done"
     /\ cleared' = (guard /\ handle = "number")
     /\ UNCHANGED <<handle,guard,ready>>
  \/ /\ phase = "done" /\ UNCHANGED <<phase,handle,ready,guard,cleared>>
OnlyNarrowed == cleared => (handle = "number" /\ guard /\ phase = "done")
CoversBoth == (phase = "done" /\ guard /\ handle = "number") => cleared
====
