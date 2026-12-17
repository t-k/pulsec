-------------------------- MODULE Heritage --------------------------
EXTENDS Naturals, FiniteSets
VARIABLES done, base
Nodes == 1..3
Init == /\ done = {} /\ base \in [Nodes -> 0..3]
Ready == {i \in Nodes \ done : base[i] \in done \cup {0}}
Next == /\ UNCHANGED base
        /\ IF Ready = {} THEN UNCHANGED done ELSE done' = done \cup Ready
Ordered == \A i \in done : base[i] \in done \cup {0}
Blocked == Ready = {} => \A i \in Nodes \ done : base[i] \in Nodes \ done
====================================================================
