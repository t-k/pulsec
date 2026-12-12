------------------------- MODULE CallbackScope -------------------------
EXTENDS Naturals, Sequences
VARIABLES frames, visible
vars == <<frames, visible>>
Init == /\ frames = <<>>
        /\ visible = {10}
Enter == /\ Len(frames) < 3
         /\ frames' = Append(frames, visible)
         /\ visible' = visible \cup {Len(frames)}
Declare == /\ Len(frames) > 0
           /\ visible' = visible \cup {Len(frames)+3}
           /\ UNCHANGED frames
Leave == /\ Len(frames) > 0
         /\ visible' = frames[Len(frames)]
         /\ frames' = SubSeq(frames,1,Len(frames)-1)
Next == Enter \/ Declare \/ Leave
Spec == Init /\ [][Next]_vars
Scoped == /\ 10 \in visible
          /\ visible \subseteq ({10} \cup (0..(Len(frames)-1)) \cup (4..(3+Len(frames))))
====================================================================
