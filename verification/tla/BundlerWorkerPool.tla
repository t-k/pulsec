---------------------------- MODULE BundlerWorkerPool ----------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS Modules, Workers, Entry

VARIABLES
  discovered,    \* Set of discovered modules
  queued,        \* Set of modules in current frontier batch
  inProgress,    \* Function: Workers -> (Modules \cup {"IDLE"})
  parsed,        \* Set of parsed modules
  done           \* TRUE once frontier discovery terminates with all reachable modules parsed

vars == <<discovered, queued, inProgress, parsed, done>>

\* Static dependency graph among Modules (acyclic + cyclic edge)
Deps(m) ==
  IF m = 1 THEN {2, 3}
  ELSE IF m = 2 THEN {3}
  ELSE IF m = 3 THEN {1}
  ELSE {}

IDLE == 0
IdleWorkers == {w \in Workers : inProgress[w] = IDLE}

TypeOK ==
  /\ discovered \subseteq Modules
  /\ queued \subseteq discovered
  /\ parsed \subseteq discovered
  /\ inProgress \in [Workers -> (Modules \cup {IDLE})]
  /\ done \in BOOLEAN

Init ==
  /\ discovered = {Entry}
  /\ queued = {Entry}
  /\ inProgress = [w \in Workers |-> IDLE]
  /\ parsed = {}
  /\ done = FALSE

\* Worker claims a queued module
Claim(w, m) ==
  /\ ~done
  /\ inProgress[w] = IDLE
  /\ m \in queued
  /\ queued' = queued \ {m}
  /\ inProgress' = [inProgress EXCEPT ![w] = m]
  /\ UNCHANGED <<discovered, parsed, done>>

\* Worker finishes parsing its module and discovers dependencies
Finish(w) ==
  /\ ~done
  /\ inProgress[w] \in Modules
  /\ LET m == inProgress[w]
         newDeps == Deps(m) \ discovered
     IN
     /\ parsed' = parsed \cup {m}
     /\ discovered' = discovered \cup newDeps
     /\ queued' = queued \cup newDeps
     /\ inProgress' = [inProgress EXCEPT ![w] = IDLE]
     /\ UNCHANGED done

\* Barrier completion: only when queue is empty AND all workers are idle
Complete ==
  /\ ~done
  /\ queued = {}
  /\ \A w \in Workers : inProgress[w] = IDLE
  /\ done' = TRUE
  /\ UNCHANGED <<discovered, queued, inProgress, parsed>>

\* Terminal stutter once done (so TLC deadlock checking verifies we NEVER deadlock before done!)
Terminated ==
  /\ done = TRUE
  /\ UNCHANGED vars

Next ==
  \/ \E w \in Workers, m \in queued : Claim(w, m)
  \/ \E w \in Workers : Finish(w)
  \/ Complete
  \/ Terminated

Spec == Init /\ [][Next]_vars

\* Safety: when done = TRUE, every discovered module (and all its dependencies) has been parsed!
CompleteMeansAllParsed ==
  done => (parsed = discovered /\ \A m \in parsed : Deps(m) \subseteq parsed)

\* Safety: no two workers ever parse the same module simultaneously
NoDuplicateWork ==
  \A w1, w2 \in Workers : (w1 # w2 /\ inProgress[w1] # IDLE) => inProgress[w1] # inProgress[w2]

=============================================================================
