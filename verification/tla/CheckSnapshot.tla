-------------------------- MODULE CheckSnapshot --------------------------
EXTENDS Naturals

(*
A source first probes a preferred dependency. If it is missing, the
resolution path also consults the directory listing. A bit represents
each of two distinct answers, including a negative existence probe.
*)
Bits == {0, 1}
Fields == {"mode", "options", "rules", "source", "exists", "listing"}
Inputs == [Fields -> Bits]
Key(x) == <<x["mode"], x["options"], x["rules"]>>
Trace(x) == IF x["exists"] = 1 THEN {"source", "exists"}
            ELSE {"source", "exists", "listing"}
Value(x) == <<x["mode"], x["options"], x["rules"], x["source"], x["exists"],
              IF x["exists"] = 0 THEN x["listing"] ELSE 0>>
Hit(saved, now) == /\ Key(saved) = Key(now)
                   /\ \A q \in Trace(saved) : saved[q] = now[q]

VARIABLES current, stored, output
Init == /\ current \in Inputs
        /\ stored = {}
        /\ output = <<>>

Edit == /\ \E field \in Fields :
             current' = [current EXCEPT ![field] = 1 - @]
        /\ UNCHANGED stored
        /\ output' = <<>>

Rebuild == /\ stored' = {current}
           /\ output' = Value(current)

Inspect == /\ UNCHANGED current
           /\ IF stored = {} THEN Rebuild
              ELSE \E saved \in stored :
                   IF Hit(saved, current) THEN /\ UNCHANGED stored
                                               /\ output' = Value(saved)
                   ELSE Rebuild

Drop == /\ stored' = {}
        /\ UNCHANGED <<current, output>>

Next == Edit \/ Inspect \/ Drop
Sound == output = <<>> \/ output = Value(current)
StablePath == \A saved \in stored : Hit(saved, current) => Trace(saved) = Trace(current)
=============================================================================
