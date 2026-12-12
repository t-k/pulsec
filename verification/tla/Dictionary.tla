------------------------- MODULE Dictionary -------------------------
EXTENDS Naturals
Keys == 1..3
Payload == [k \in Keys |-> k+10]
VARIABLES done, out
vars == <<done,out>>
Init == /\ done = {}
        /\ out = [k \in Keys |-> [id |-> 0, rest |-> 0]]
Fill(k) == /\ k \in Keys \ done
           /\ done' = done \cup {k}
           /\ out' = [out EXCEPT ![k] = [id |-> k, rest |-> Payload[k]]]
Next == (\E k \in Keys : Fill(k)) \/ (done = Keys /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Restored == \A k \in done : out[k].id = k /\ out[k].rest = Payload[k]
Complete == <>(done = Keys)
====================================================================
