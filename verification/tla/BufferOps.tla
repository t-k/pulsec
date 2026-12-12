---------------------------- MODULE BufferOps ----------------------------
EXTENDS Naturals
VARIABLES env, phase, count
vars == <<env,phase,count>>
Outer == {"list","offset","destination"}
Init == /\ phase = "test"
        /\ env = Outer
        /\ count \in 0..3
Enter == /\ phase = "test" /\ count > 0
         /\ env' = env \cup {"item"}
         /\ phase' = "body" /\ UNCHANGED count
Leave == /\ phase = "body"
         /\ count' = count - 1
         /\ env' = env \ {"item"} /\ phase' = "test"
Next == Enter \/ Leave \/ (phase = "test" /\ count = 0 /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Sound == /\ Outer \subseteq env
         /\ ("item" \in env <=> phase = "body")
Total == <>(phase = "test" /\ count = 0)
==========================================================================
