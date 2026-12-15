------------------------ MODULE Pool -------------------------
EXTENDS Naturals, FiniteSets
VARIABLES next, running, done, published
Workers == {1,2}
Jobs == 1..3
Init == /\ next = 1 /\ running = [w \in Workers |-> 0]
        /\ done = {} /\ published = FALSE
Claim(w) == /\ next \in Jobs /\ running[w] = 0
            /\ running' = [running EXCEPT ![w] = next]
            /\ next' = next + 1 /\ UNCHANGED <<done, published>>
Finish(w) == /\ running[w] # 0
             /\ done' = done \cup {running[w]}
             /\ running' = [running EXCEPT ![w] = 0]
             /\ UNCHANGED <<next, published>>
Join == /\ next > 3 /\ \A w \in Workers : running[w] = 0
        /\ published' = TRUE /\ UNCHANGED <<next, running, done>>
Next == Join \/ (\E w \in Workers : Claim(w) \/ Finish(w))
Sound == /\ published => done = Jobs
         /\ Cardinality(done) + Cardinality({w \in Workers : running[w] # 0}) = next - 1
         /\ running[1] = 0 \/ running[1] # running[2]
==============================================================
