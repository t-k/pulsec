--------------------------- MODULE AffectedModules ---------------------------
EXTENDS FiniteSets
VARIABLES dirty, pending, seen, global, edges
Files == {"a", "b", "c"}
Users(x) == {y \in Files : <<x,y>> \in edges}
Init == /\ dirty \in SUBSET Files
        /\ pending = dirty
        /\ seen = {}
        /\ global \in SUBSET Files
        /\ edges \in SUBSET (Files \X Files)
Next == \/ /\ pending = {}
           /\ UNCHANGED <<dirty, pending, seen, global, edges>>
        \/ /\ \E x \in pending :
                /\ seen' = IF x \in global THEN Files ELSE seen \cup {x}
                /\ pending' = (pending \cup Users(x)) \ seen'
           /\ UNCHANGED <<dirty, global, edges>>
Safe == pending = {} =>
        /\ dirty \subseteq seen
        /\ seen \cap global # {} => seen = Files
        /\ \A x \in seen : Users(x) \subseteq seen
=============================================================================
