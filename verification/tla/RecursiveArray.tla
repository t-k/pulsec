------------------------- MODULE RecursiveArray -------------------------
EXTENDS Naturals
VARIABLES depth, allowed
vars == <<depth, allowed>>
Tree == {0,1}
Array == {1}
Init == /\ depth \in 0..4
        /\ allowed = Tree
Wrap == /\ depth < 4
        /\ depth' = depth+1
        /\ allowed' = Array
Normalize == /\ depth' = IF depth = 0 THEN 1 ELSE depth
             /\ allowed' = Array
Index == /\ allowed = Array
         /\ depth' = depth-1
         /\ allowed' = Tree
Next == Wrap \/ Normalize \/ Index
Spec == Init /\ [][Next]_vars
Sound == /\ depth >= 0
         /\ (IF depth = 0 THEN 0 ELSE 1) \in allowed
====================================================================
