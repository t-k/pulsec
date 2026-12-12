---- MODULE BodyFlow ----
EXTENDS Naturals,TLC
CONSTANT Limit
VARIABLES phase, size, capacity, offset
Init == /\ phase = "read" /\ size = 0 /\ capacity = 0 /\ offset = 0
Next ==
  \/ /\ phase = "read" /\ phase' = "done" /\ UNCHANGED <<size,capacity,offset>>
  \/ /\ phase = "read" /\ size' \in size..(size + Limit + 1)
     /\ offset' = size /\ UNCHANGED capacity
     /\ phase' = IF size' > Limit THEN "error" ELSE "grow"
  \/ /\ phase = "grow" /\ phase' = "write"
     /\ capacity' = IF size <= capacity THEN capacity ELSE
                    IF size > 2 * capacity THEN size ELSE IF 2 * capacity > Limit THEN Limit ELSE 2 * capacity
     /\ UNCHANGED <<size,offset>>
  \/ /\ phase = "write" /\ phase' = "read" /\ UNCHANGED <<size,capacity,offset>>
  \/ /\ phase \in {"error","done"} /\ UNCHANGED <<phase,size,capacity,offset>>
Writable == phase \in {"write","done"} => (offset <= size /\ size <= capacity /\ capacity <= Limit)
Preserved == offset <= capacity
====
