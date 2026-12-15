---------------------------- MODULE Variants ----------------------------
EXTENDS Naturals, Sequences
VARIABLES arms, index, seen
Kinds == {"excluded", "plain", "promise", "unknown"}
Init == /\ arms \in [1..3 -> Kinds] /\ index = 1 /\ seen = {}
Next == IF index <= 3
        THEN /\ seen' = seen \cup ({arms[index]} \ {"excluded"})
             /\ index' = index + 1 /\ UNCHANGED arms
        ELSE UNCHANGED <<arms,index,seen>>
Sound == seen = ({arms[i] : i \in 1..(index-1)} \ {"excluded"})
=========================================================================
