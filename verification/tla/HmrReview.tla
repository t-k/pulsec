------------------------------ MODULE HmrReview ------------------------------
EXTENDS Naturals, FiniteSets

\* A chain of at most three modules, plus one untouched observer.
\* Each update can terminate at the leaf, middle or root. A factory or
\* callback can fail at any stage before commit. Values model cache entries,
\* excluding application side effects such as writes through exported objects.
VARIABLES phase, epoch, stop, entries, saved, seen, factory
vars == <<phase, epoch, stop, entries, saved, seen, factory>>
Modules == 1..4
Init ==
  /\ phase = "idle"
  /\ epoch = 1
  /\ factory = 1
  /\ entries = [i \in Modules |-> 1]
  /\ saved = entries
  /\ seen = {}
  /\ stop = 1

Install ==
  /\ phase = "idle"
  /\ epoch < 4
  /\ stop' \in 1..3
  /\ phase' = "evict"
  /\ factory' = epoch + 1
  /\ saved' = entries
  /\ UNCHANGED <<entries, epoch, seen>>

Evict(i) ==
  /\ phase = "evict"
  /\ i \in (1..stop) \ seen
  /\ seen' = seen \cup {i}
  /\ entries' = [entries EXCEPT ![i] = 0]
  /\ phase' = IF seen' = 1..stop THEN "evaluate" ELSE "evict"
  /\ UNCHANGED <<epoch, saved, stop, factory>>

Evaluate(i) ==
  /\ phase = "evaluate"
  /\ i \in seen
  /\ entries[i] = 0
  /\ IF i = 1 THEN TRUE ELSE entries[i-1] # 0
  /\ entries' = [entries EXCEPT ![i] = IF i = 1 THEN factory ELSE entries[i-1]]
  /\ phase' = IF i = stop THEN "callback" ELSE "evaluate"
  /\ UNCHANGED <<epoch, saved, seen, stop, factory>>

Rollback ==
  /\ phase # "idle"
  /\ phase' = "idle"
  /\ entries' = [i \in Modules |-> IF i \in seen THEN saved[i] ELSE entries[i]]
  /\ seen' = {}
  /\ factory' = epoch
  /\ UNCHANGED <<epoch, saved, stop>>

Commit ==
  /\ phase = "callback"
  /\ phase' = "idle"
  /\ epoch' = epoch + 1
  /\ seen' = {}
  /\ UNCHANGED <<entries, factory, saved, stop>>

Next ==
  \/ Install
  \/ \E i \in 1..3 : Evict(i) \/ Evaluate(i)
  \/ Rollback
  \/ Commit

Spec == Init /\ [][Next]_vars
Fresh == phase = "callback" => (\A i \in 1..stop : entries[i] = epoch + 1)
Consistent == phase = "idle" => factory = epoch /\ entries[1] = epoch
Isolated == \A i \in (stop+1)..4 : entries[i] = saved[i]
Restores == [][(phase # "idle" /\ phase' = "idle" /\ epoch' = epoch) => entries' = saved]_vars
=============================================================================
