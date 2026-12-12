-------------------------- MODULE FactoryIterable --------------------------
EXTENDS Naturals
VARIABLES cursor, done, yielded
vars == <<cursor, done, yielded>>
Init == /\ cursor = 0 /\ done = FALSE /\ yielded = 0
Next == /\ cursor' = IF cursor < 2 THEN cursor + 1 ELSE 2
        /\ done' = (cursor # 0)
        /\ yielded' = IF cursor = 0 THEN yielded + 1 ELSE yielded
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Sound == /\ (cursor = 0 <=> yielded = 0) /\ yielded \in {0,1} /\ (done <=> cursor = 2)
Total == <>[]done
==========================================================================
