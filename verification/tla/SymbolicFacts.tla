---------------------------- MODULE SymbolicFacts ----------------------------
EXTENDS Naturals
Branches == 1..3
Facts == {"array","boolean"}
VARIABLES returns, bounds, pending, memo, stage, meet
Init == /\ returns \in SUBSET Branches
        /\ bounds \in [Branches -> SUBSET Facts]
        /\ pending = Branches
        /\ stage = "visiting"
        /\ meet = Facts
        /\ memo = {}
Scan == /\ stage = "visiting"
        /\ \E i \in pending :
            /\ pending' = pending \ {i}
            /\ meet' = IF i \in returns THEN meet \cap bounds[i] ELSE meet
        /\ UNCHANGED <<returns, bounds, stage, memo>>
Finish == /\ stage = "visiting"
          /\ pending = {}
          /\ stage' = "done"
          /\ memo' = IF returns = {} THEN {} ELSE meet
          /\ UNCHANGED <<pending, returns, bounds, meet>>
Next == Scan \/ Finish \/ UNCHANGED <<returns, bounds, pending, memo, stage, meet>>
Valid == /\ (stage = "visiting" \/ returns = {} => memo = {})
         /\ (stage = "done" /\ returns # {} =>
             memo = {f \in Facts : \A i \in returns : f \in bounds[i]})
=============================================================================
