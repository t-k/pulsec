------------------------------ MODULE BenchmarkRounds ------------------------------
EXTENDS Naturals, FiniteSets
CONSTANTS N,R
VARIABLES step,seen
Init == /\ step = 0 /\ seen = {}
Next == /\ step < N*(R+1)
        /\ step' = step+1
        /\ seen' = IF step < N THEN seen ELSE seen \cup {<<(step \div N)-1, ((step \div N)-1+(step%N))%N>>}
Spec == Init /\ [][Next]_<<step,seen>>
Counts == /\ Cardinality(seen) = IF step<N THEN 0 ELSE step-N
          /\ (step=N*(R+1) => seen=(0..(R-1)) \X (0..(N-1)))
============================================================================
