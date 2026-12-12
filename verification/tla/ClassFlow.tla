------------------------- MODULE ClassFlow -------------------------
EXTENDS Naturals
VARIABLES init, read, bad, rejected
vars == <<init,read,bad,rejected>>
Init == /\ init = {}
        /\ read = {}
        /\ bad = FALSE
        /\ rejected = FALSE
Write(i,ok) == /\ init' = IF ok THEN init \cup {i} ELSE init
               /\ bad' = (bad \/ ~ok)
               /\ rejected' = (rejected \/ ~ok)
               /\ UNCHANGED read
Read(i) == /\ read' = read \cup {i}
           /\ rejected' = (rejected \/ i \notin init)
           /\ UNCHANGED <<bad,init>>
Next == \E i \in 1..2 : Read(i) \/ Write(i,TRUE) \/ Write(i,FALSE)
Spec == Init /\ [][Next]_vars
Safe == ~rejected => (read \subseteq init /\ ~bad)
Sticky == [][rejected => rejected']_vars
====================================================================
