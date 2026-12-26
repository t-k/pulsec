--------------------------- MODULE DeferredGroups ---------------------------
EXTENDS FiniteSets, Naturals, TLC

CONSTANTS
  AllowLeak      \* FALSE for sound upward-closed groups, TRUE for negative test

Modules == {"core", "classic_idx", "classic_schema", "mini_idx", "mini_schema"}
Pinned == {"core"}
BaseEdges == {<<"classic_idx", "classic_schema">>, <<"classic_schema", "classic_idx">>,
              <<"classic_schema", "core">>, <<"mini_idx", "mini_schema">>, <<"mini_schema", "core">>}
Edges == IF AllowLeak THEN BaseEdges \cup {<<"classic_idx", "mini_schema">>} ELSE BaseEdges
BatchOf == ("core" :> 0 @@ "classic_idx" :> 1 @@ "classic_schema" :> 1 @@ "mini_idx" :> 2 @@ "mini_schema" :> 2)

VARIABLES
  phase,         \* "parent" | "workers" | "done"
  checkedParent, \* Subset of Modules checked by parent
  checkedW1,     \* Subset of Modules checked by worker 1
  checkedW2,     \* Subset of Modules checked by worker 2
  leakViolated   \* TRUE if a worker reads an unchecked cross-batch dependency

vars == <<phase, checkedParent, checkedW1, checkedW2, leakViolated>>

Deps(u) == {v \in Modules : <<u, v>> \in Edges}

\* Upward closure: if u imports v and v is in a worker batch b > 0,
\* then u must also be in batch b (never in parent or another worker).
UpwardClosed ==
  \A u \in Modules : \A v \in Deps(u) :
    BatchOf[v] > 0 => BatchOf[u] = BatchOf[v]

Init ==
  /\ (AllowLeak \/ UpwardClosed)
  /\ \A m \in Pinned : BatchOf[m] = 0
  /\ phase = "parent"
  /\ checkedParent = {}
  /\ checkedW1 = {}
  /\ checkedW2 = {}
  /\ leakViolated = FALSE

ParentStep(m) ==
  /\ phase = "parent"
  /\ BatchOf[m] = 0
  /\ m \notin checkedParent
  /\ \A d \in Deps(m) : (BatchOf[d] = 0 => d \in checkedParent)
  /\ IF \E d \in Deps(m) : BatchOf[d] > 0
     THEN leakViolated' = TRUE
     ELSE leakViolated' = leakViolated
  /\ checkedParent' = checkedParent \cup {m}
  /\ UNCHANGED <<phase, checkedW1, checkedW2>>

ForkWorkers ==
  /\ phase = "parent"
  /\ \A m \in Modules : BatchOf[m] = 0 => m \in checkedParent
  /\ phase' = "workers"
  /\ UNCHANGED <<checkedParent, checkedW1, checkedW2, leakViolated>>

Worker1Step(m) ==
  /\ phase = "workers"
  /\ BatchOf[m] = 1
  /\ m \notin checkedW1
  /\ IF \E d \in Deps(m) : (BatchOf[d] # 0 /\ BatchOf[d] # 1)
     THEN leakViolated' = TRUE
     ELSE leakViolated' = leakViolated
  /\ checkedW1' = checkedW1 \cup {m}
  /\ UNCHANGED <<phase, checkedParent, checkedW2>>

Worker2Step(m) ==
  /\ phase = "workers"
  /\ BatchOf[m] = 2
  /\ m \notin checkedW2
  /\ IF \E d \in Deps(m) : (BatchOf[d] # 0 /\ BatchOf[d] # 2)
     THEN leakViolated' = TRUE
     ELSE leakViolated' = leakViolated
  /\ checkedW2' = checkedW2 \cup {m}
  /\ UNCHANGED <<phase, checkedParent, checkedW1>>

Finish ==
  /\ phase = "workers"
  /\ \A m \in Modules : BatchOf[m] = 1 => m \in checkedW1
  /\ \A m \in Modules : BatchOf[m] = 2 => m \in checkedW2
  /\ phase' = "done"
  /\ UNCHANGED <<checkedParent, checkedW1, checkedW2, leakViolated>>

Next ==
  \/ (\E m \in Modules : ParentStep(m))
  \/ ForkWorkers
  \/ (\E m \in Modules : Worker1Step(m))
  \/ (\E m \in Modules : Worker2Step(m))
  \/ Finish
  \/ (phase = "done" /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

NoCrossBatchLeak == ~leakViolated
DisjointWorkers == (checkedW1 \cap checkedW2) = {} /\ (checkedParent \cap (checkedW1 \cup checkedW2)) = {}
AllCheckedOnDone == (phase = "done") => (checkedParent \cup checkedW1 \cup checkedW2 = Modules)
EventuallyDone == <>(phase = "done")

=============================================================================
