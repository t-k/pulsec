---------------------------- MODULE NativeReports ----------------------------
EXTENDS Naturals, Sequences
VARIABLES pending, buckets, result
Files == 1..4
Reports(i) == IF i % 2 = 0 THEN <<>> ELSE <<i, i>>
Init == /\ pending = Files
        /\ buckets = [i \in Files |-> <<>>]
        /\ result = <<>>
Finish(i) == /\ i \in pending
             /\ pending' = pending \ {i}
             /\ buckets' = [buckets EXCEPT ![i] = Reports(i)]
             /\ UNCHANGED result
Reduce == /\ pending = {}
          /\ result' = buckets[1] \o buckets[2] \o buckets[3] \o buckets[4]
          /\ UNCHANGED <<pending, buckets>>
Next == (\E i \in Files : Finish(i)) \/ Reduce
Ordered == /\ (\A i \in Files \ pending : buckets[i] = Reports(i))
           /\ (result = <<>> \/ (pending = {} /\ result = <<1,1,3,3>>))
=============================================================================
