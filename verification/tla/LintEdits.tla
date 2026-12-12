--------------------------- MODULE LintEdits ---------------------------
EXTENDS Naturals, Sequences
VARIABLES cursor, edits
Init == cursor = 0 /\ edits = <<>>
Next == \/ /\ Len(edits) < 4
            /\ \E s \in cursor..4 : \E e \in s..4 :
                 /\ cursor' = e
                 /\ edits' = Append(edits, <<s,e>>)
        \/ UNCHANGED <<cursor, edits>>
Ordered == /\ cursor \in 0..4
           /\ \A i \in 1..Len(edits) :
                /\ edits[i][1] <= edits[i][2]
                /\ edits[i][2] <= cursor
                /\ \A j \in (i+1)..Len(edits) : edits[i][2] <= edits[j][1]
=============================================================================
