----------------------------- MODULE JSX -----------------------------
EXTENDS Naturals, Sequences
VARIABLES stack, bad, done, mismatch
Tags == {"x", "y", ""}
Init == /\ stack = <<>> /\ bad = FALSE /\ done = FALSE /\ mismatch = FALSE
Open == /\ ~done /\ Len(stack) < 3
        /\ \E t \in Tags : stack' = <<t>> \o stack
        /\ UNCHANGED <<bad,done,mismatch>>
Close == /\ ~done /\ stack # <<>>
         /\ \E t \in Tags : /\ bad' = (bad \/ t # Head(stack))
                            /\ mismatch' = (mismatch \/ t # Head(stack))
         /\ stack' = Tail(stack) /\ UNCHANGED done
Finish == /\ done' = TRUE /\ bad' = (bad \/ stack # <<>>)
          /\ UNCHANGED <<stack,mismatch>>
Next == Open \/ Close \/ Finish
Sound == (done /\ ~bad) => (stack = <<>> /\ ~mismatch)
=======================================================================
