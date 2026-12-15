--------------------------- MODULE Imports ---------------------------
EXTENDS Naturals, Sequences, FiniteSets
VARIABLES seen, queue, expanded
Files == 1..4
Edges == [x \in Files |-> CASE x = 1 -> {2,3} [] x = 2 -> {1,3}
                             [] x = 3 -> {3,4} [] OTHER -> {}]
Init == /\ seen = {1} /\ queue = <<1>> /\ expanded = {}
Items(q) == {q[i] : i \in 1..Len(q)}
Step == /\ queue # <<>>
        /\ LET x == Head(queue)
               fresh == Edges[x] \ seen
           IN /\ expanded' = expanded \cup {x}
              /\ seen' = seen \cup fresh
              /\ \E new \in UNION {[1..n -> Files] : n \in 0..2} :
                   /\ Items(new) = fresh /\ Len(new) = Cardinality(fresh)
                   /\ queue' = Tail(queue) \o new
Next == Step \/ (queue = <<>> /\ UNCHANGED <<seen,queue,expanded>>)
Once == /\ seen = Items(queue) \cup expanded /\ Items(queue) \cap expanded = {}
        /\ Len(queue) = Cardinality(Items(queue))
        /\ (queue = <<>> => expanded = Files)
=======================================================================
