-------------------------- MODULE PublicTypes --------------------------
EXTENDS Sequences, FiniteSets
VARIABLES edges, todo, stack, done, fallback
vars == <<edges,todo,stack,done,fallback>>
Nodes == {1,2,3}
Init == /\ edges \in SUBSET (Nodes \X Nodes)
        /\ todo = Nodes /\ stack = <<>> /\ done = {} /\ fallback = FALSE
Deps(a) == {b \in Nodes : <<a,b>> \in edges}
Current == Head(stack)
Top == IF stack = <<>> THEN todo ELSE Deps(Current) \ done
Active == {stack[i] : i \in DOMAIN stack}
Visit == /\ ~fallback /\ Top # {}
         /\ \E n \in Top:
              /\ fallback' = (n \in Active)
              /\ stack' = IF fallback' THEN stack ELSE <<n>> \o stack
         /\ UNCHANGED <<edges,todo,done>>
Complete == /\ ~fallback /\ stack # <<>> /\ Top = {}
            /\ done' = done \cup {Current}
            /\ todo' = todo \ {Current}
            /\ stack' = Tail(stack)
            /\ UNCHANGED <<edges,fallback>>
End == fallback \/ todo = {}
Next == Visit \/ Complete \/ (End /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Sound == /\ Active \cap done = {}
         /\ \A n \in done: Deps(n) \subseteq done \ {n}
         /\ (todo = {} => done = Nodes)
Total == <>End
=======================================================================
