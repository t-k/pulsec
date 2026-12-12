----------------------- MODULE FactoryIteration -----------------------
EXTENDS Naturals
VARIABLES keys, valid, left, status
vars == <<keys, valid, left, status>>
Init == /\ keys \in SUBSET (1..3)
        /\ valid \in SUBSET keys /\ left = keys /\ status = "running"
Visit == /\ status = "running" /\ left # {}
         /\ \E k \in left:
              /\ status' = IF k \in valid THEN "running" ELSE "reject"
              /\ left' = left \ {k}
         /\ UNCHANGED <<keys,valid>>
Accept == /\ status = "running" /\ left = {} /\ status' = "accept"
          /\ UNCHANGED <<keys, valid, left>>
Done == status # "running"
Next == Visit \/ Accept \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Sound == Done => ((status = "accept") = (keys = valid))
Total == <>Done
=======================================================================
