-------------------------- MODULE V2ParallelCheck --------------------------
EXTENDS Naturals, Sequences, FiniteSets

\* Protocol for checking and linting v2 module bodies on several threads (packages/check/c-native/v2).
\*   Phase 1 "freeze": the main thread resolves exported types one SCC at a time, then freezes the TypeGraph.
\*   Phase 2 "body"  : workers claim modules through an atomic cursor and run finish_module + v2_lint_walk
\*                     against the read-only base graph, a private overlay arena and a private relate cache.
\*   Phase 3 "merge" : after the join, the main thread concatenates the module slots in module ID order.
\* Each ALLOW_* constant removes one protection. The matching negative .cfg must violate the matching invariant.

CONSTANTS
  NumWorkers,                   \* Number of worker threads (e.g. 2)
  ALLOW_UNFROZEN_SHARED_WRITE,  \* Fault: a worker mutates TypeGraph[1..baseLen] during phase 2
  ALLOW_EARLY_DEPENDENT_START,  \* Fault: a worker starts a module before its dependencies are frozen
  ALLOW_COMPLETION_ORDER_MERGE  \* Fault: the merge follows thread completion order

ASSUME NumWorkers \in Nat /\ NumWorkers > 0
ASSUME ALLOW_UNFROZEN_SHARED_WRITE \in BOOLEAN
ASSUME ALLOW_EARLY_DEPENDENT_START \in BOOLEAN
ASSUME ALLOW_COMPLETION_ORDER_MERGE \in BOOLEAN

NumModules == 4
Modules == 1..NumModules
Workers == 1..NumWorkers

\* Module 1 is the entry point and depends on the cycle {2, 3}. Module 4 is an independent leaf.
Deps(m) ==
  IF m = 1 THEN {2, 3}
  ELSE IF m = 2 THEN {3}
  ELSE IF m = 3 THEN {2}
  ELSE {}

\* SCCs in dependency order. The claim order therefore differs from the module ID order.
SCCs == << <<2, 3>>, <<4>>, <<1>> >>
ClaimOrder == SCCs[1] \o SCCs[2] \o SCCs[3]

\* Base type ID of the type exported by m. Declaration appends exports in ClaimOrder.
ExportId(m) == CHOOSE i \in Modules : ClaimOrder[i] = m

\* Every dependency is declared in an earlier SCC or belongs to the same cycle.
ASSUME \A m \in Modules : \A d \in Deps(m) : ExportId(d) < ExportId(m) \/ m \in Deps(d)

\* "none": not declared, "partial": declared but unresolved, "final": resolved, "mutated": written in phase 2
Stages == {"none", "partial", "final", "mutated"}
Phases == {"freeze", "body", "merge", "done"}
WorkerStates == {"idle", "body", "lint", "publish", "exited"}
Diags == [mod : Modules, rule : {"type", "lint"}]
\* Base IDs are at most NumModules. Each checked module appends one overlay type.
TypeIds == 1..(2 * NumModules)

VARIABLES
  phase,           \* Current phase
  graph,           \* Shared TypeGraph: sequence of export stages indexed by base type ID
  sccIdx,          \* Next SCC to resolve in phase 1
  frozen,          \* TRUE once the shared graph is frozen
  baseLen,         \* Length of the frozen graph (0 before the freeze)
  nextIdx,         \* Atomic cursor into ClaimOrder
  claimedBy,       \* [Modules -> Workers \cup {0}]
  claimCount,      \* Number of times each module was claimed
  pc,              \* [Workers -> WorkerStates]
  current,         \* [Workers -> Modules \cup {0}]
  draft,           \* Diagnostics of the module being checked, private to the worker
  localTypes,      \* Overlay arena of each worker; entry k has type ID baseLen + k
  relateCache,     \* Private cache of each worker: set of <<base ID, overlay ID>>
  result,          \* Per-module diagnostics slot
  slotWriters,     \* Workers that wrote each slot
  finishCount,     \* Number of times each module was finished
  completionOrder, \* Modules in the order in which they were published
  mergeIdx,        \* Next slot to merge
  finalOutput,     \* Merged diagnostics
  reads,           \* History of dependency reads with the state they observed
  sharedWrites     \* History of <<worker, base ID>> writes to the shared graph

freezeVars == <<sccIdx, frozen, baseLen>>
poolVars == <<nextIdx, claimedBy, claimCount>>
overlayVars == <<localTypes, relateCache>>
slotVars == <<result, slotWriters, finishCount, completionOrder>>
mergeVars == <<mergeIdx, finalOutput>>
historyVars == <<reads, sharedWrites>>

vars == <<phase, graph, sccIdx, frozen, baseLen, nextIdx, claimedBy, claimCount,
          pc, current, draft, localTypes, relateCache, result, slotWriters,
          finishCount, completionOrder, mergeIdx, finalOutput, reads, sharedWrites>>

Stage(m) == IF ExportId(m) <= Len(graph) THEN graph[ExportId(m)] ELSE "none"
DepsFinal(m) == \A d \in Deps(m) : Stage(d) = "final"
Ready(m) == frozen /\ DepsFinal(m)

\* What reading every dependency of m observes in the current state.
Observed(m) == {[reader |-> m, dep |-> d, stage |-> Stage(d), sealed |-> frozen] : d \in Deps(m)}

\* Every module has one type error and one lint error. Each is missed when the types it needs are incomplete.
BodyDiags(m, complete) == IF complete THEN <<[mod |-> m, rule |-> "type"]>> ELSE <<>>
LintDiags(m, complete) == IF complete THEN <<[mod |-> m, rule |-> "lint"]>> ELSE <<>>

\* Output of the sequential checker: complete types, modules in ID order.
RECURSIVE CanonicalUpTo(_)
CanonicalUpTo(n) ==
  IF n = 0 THEN <<>>
  ELSE CanonicalUpTo(n - 1) \o BodyDiags(n, TRUE) \o LintDiags(n, TRUE)
CanonicalResult == CanonicalUpTo(NumModules)

TypeOK ==
  /\ phase \in Phases
  /\ Len(graph) \in 0..NumModules
  /\ \A i \in DOMAIN graph : graph[i] \in Stages
  /\ sccIdx \in 1..(Len(SCCs) + 1)
  /\ frozen \in BOOLEAN
  /\ baseLen \in 0..NumModules
  /\ nextIdx \in 1..(NumModules + 1)
  /\ claimedBy \in [Modules -> Workers \cup {0}]
  /\ claimCount \in [Modules -> 0..2]
  /\ pc \in [Workers -> WorkerStates]
  /\ current \in [Workers -> Modules \cup {0}]
  /\ \A w \in Workers :
       /\ \A i \in DOMAIN draft[w] : draft[w][i] \in Diags
       /\ \A i \in DOMAIN localTypes[w] : localTypes[w][i] \in [mod : Modules, complete : BOOLEAN]
       /\ relateCache[w] \subseteq (TypeIds \X TypeIds)
  /\ \A m \in Modules : \A i \in DOMAIN result[m] : result[m][i] \in Diags
  /\ slotWriters \in [Modules -> SUBSET Workers]
  /\ finishCount \in [Modules -> 0..2]
  /\ \A i \in DOMAIN completionOrder : completionOrder[i] \in Modules
  /\ mergeIdx \in 1..(NumModules + 1)
  /\ \A i \in DOMAIN finalOutput : finalOutput[i] \in Diags
  /\ reads \subseteq [reader : Modules, dep : Modules, stage : Stages, sealed : BOOLEAN]
  /\ sharedWrites \subseteq (Workers \X TypeIds)

Init ==
  /\ phase = "freeze"
  /\ graph = <<>>
  /\ sccIdx = 1
  /\ frozen = FALSE
  /\ baseLen = 0
  /\ nextIdx = 1
  /\ claimedBy = [m \in Modules |-> 0]
  /\ claimCount = [m \in Modules |-> 0]
  /\ pc = [w \in Workers |-> "idle"]
  /\ current = [w \in Workers |-> 0]
  /\ draft = [w \in Workers |-> <<>>]
  /\ localTypes = [w \in Workers |-> <<>>]
  /\ relateCache = [w \in Workers |-> {}]
  /\ result = [m \in Modules |-> <<>>]
  /\ slotWriters = [m \in Modules |-> {}]
  /\ finishCount = [m \in Modules |-> 0]
  /\ completionOrder = <<>>
  /\ mergeIdx = 1
  /\ finalOutput = <<>>
  /\ reads = {}
  /\ sharedWrites = {}

--------------------------------------------------------------------------------
\* Phase 1: main thread only.

HasPartial == \E i \in DOMAIN graph : graph[i] = "partial"

\* Publish provisional exports for the whole SCC so that its members can refer to each other.
DeclareScc ==
  /\ phase = "freeze"
  /\ sccIdx <= Len(SCCs)
  /\ ~HasPartial
  /\ graph' = graph \o [i \in 1..Len(SCCs[sccIdx]) |-> "partial"]
  /\ UNCHANGED <<phase, freezeVars, poolVars, pc, current, draft, overlayVars,
                 slotVars, mergeVars, historyVars>>

\* Resolve the exported signatures and the unannotated exported value types of the SCC.
ResolveScc ==
  /\ phase = "freeze"
  /\ HasPartial
  /\ graph' = [i \in DOMAIN graph |-> "final"]
  /\ sccIdx' = sccIdx + 1
  /\ UNCHANGED <<phase, frozen, baseLen, poolVars, pc, current, draft, overlayVars,
                 slotVars, mergeVars, historyVars>>

\* Freeze the graph and release the workers.
FreezeGraph ==
  /\ phase = "freeze"
  /\ sccIdx > Len(SCCs)
  /\ frozen' = TRUE
  /\ baseLen' = Len(graph)
  /\ phase' = "body"
  /\ UNCHANGED <<graph, sccIdx, poolVars, pc, current, draft, overlayVars,
                 slotVars, mergeVars, historyVars>>

--------------------------------------------------------------------------------
\* Phase 2: workers.

\* A worker takes the next module with atomic_fetch_add(next_idx, 1).
Claim(w) ==
  /\ pc[w] = "idle"
  /\ nextIdx <= NumModules
  /\ LET m == ClaimOrder[nextIdx] IN
     /\ \/ phase = "body" /\ Ready(m)
        \/ ALLOW_EARLY_DEPENDENT_START /\ phase \in {"freeze", "body"}
     /\ claimedBy' = [claimedBy EXCEPT ![m] = w]
     /\ claimCount' = [claimCount EXCEPT ![m] = claimCount[m] + 1]
     /\ current' = [current EXCEPT ![w] = m]
  /\ nextIdx' = nextIdx + 1
  /\ pc' = [pc EXCEPT ![w] = "body"]
  /\ UNCHANGED <<phase, graph, freezeVars, draft, overlayVars, slotVars, mergeVars, historyVars>>

\* finish_module: read the dependencies, then allocate types and cache relations privately.
RunBody(w) ==
  /\ pc[w] = "body"
  /\ LET m == current[w]
         newId == baseLen + Len(localTypes[w]) + 1
     IN
     /\ reads' = reads \cup Observed(m)
     /\ localTypes' = [localTypes EXCEPT ![w] = Append(localTypes[w], [mod |-> m, complete |-> DepsFinal(m)])]
     /\ relateCache' = [relateCache EXCEPT ![w] = relateCache[w] \cup {<<ExportId(d), newId>> : d \in Deps(m)}]
     /\ draft' = [draft EXCEPT ![w] = BodyDiags(m, DepsFinal(m))]
  /\ pc' = [pc EXCEPT ![w] = "lint"]
  /\ UNCHANGED <<phase, graph, freezeVars, poolVars, current, slotVars, mergeVars, sharedWrites>>

\* v2_lint_walk: read the dependencies again, together with the overlay type left by the body pass.
RunLint(w) ==
  /\ pc[w] = "lint"
  /\ LET m == current[w]
         own == localTypes[w][Len(localTypes[w])]
     IN
     /\ reads' = reads \cup Observed(m)
     /\ draft' = [draft EXCEPT ![w] = draft[w] \o LintDiags(m, own.mod = m /\ own.complete /\ DepsFinal(m))]
  /\ pc' = [pc EXCEPT ![w] = "publish"]
  /\ UNCHANGED <<phase, graph, freezeVars, poolVars, current, overlayVars, slotVars, mergeVars, sharedWrites>>

\* Store the diagnostics in the module's own slot. Overlay type IDs never leave the worker.
Publish(w) ==
  /\ pc[w] = "publish"
  /\ LET m == current[w] IN
     /\ result' = [result EXCEPT ![m] = draft[w]]
     /\ slotWriters' = [slotWriters EXCEPT ![m] = slotWriters[m] \cup {w}]
     /\ finishCount' = [finishCount EXCEPT ![m] = finishCount[m] + 1]
     /\ completionOrder' = Append(completionOrder, m)
  /\ pc' = [pc EXCEPT ![w] = "idle"]
  /\ current' = [current EXCEPT ![w] = 0]
  /\ draft' = [draft EXCEPT ![w] = <<>>]
  /\ UNCHANGED <<phase, graph, freezeVars, poolVars, overlayVars, mergeVars, historyVars>>

\* The cursor is exhausted.
WorkerExit(w) ==
  /\ phase = "body"
  /\ pc[w] = "idle"
  /\ nextIdx > NumModules
  /\ pc' = [pc EXCEPT ![w] = "exited"]
  /\ UNCHANGED <<phase, graph, freezeVars, poolVars, current, draft, overlayVars,
                 slotVars, mergeVars, historyVars>>

\* Fault: a worker rewrites a shared Property or Signature in place while checking a module.
MutateShared(w, id) ==
  /\ ALLOW_UNFROZEN_SHARED_WRITE
  /\ phase = "body"
  /\ pc[w] \in {"body", "lint"}
  /\ id \in 1..baseLen
  /\ graph[id] = "final"
  /\ graph' = [graph EXCEPT ![id] = "mutated"]
  /\ sharedWrites' = sharedWrites \cup {<<w, id>>}
  /\ UNCHANGED <<phase, freezeVars, poolVars, pc, current, draft, overlayVars,
                 slotVars, mergeVars, reads>>

allWorkersDone == \A w \in Workers : pc[w] = "exited"

JoinWorkers ==
  /\ phase = "body"
  /\ allWorkersDone
  /\ phase' = "merge"
  /\ UNCHANGED <<graph, freezeVars, poolVars, pc, current, draft, overlayVars,
                 slotVars, mergeVars, historyVars>>

--------------------------------------------------------------------------------
\* Phase 3: main thread only.

MergeNext ==
  /\ phase = "merge"
  /\ mergeIdx <= NumModules
  /\ LET m == IF ALLOW_COMPLETION_ORDER_MERGE THEN completionOrder[mergeIdx] ELSE mergeIdx IN
     finalOutput' = finalOutput \o result[m]
  /\ mergeIdx' = mergeIdx + 1
  /\ UNCHANGED <<phase, graph, freezeVars, poolVars, pc, current, draft, overlayVars,
                 slotVars, historyVars>>

FinishMerge ==
  /\ phase = "merge"
  /\ mergeIdx > NumModules
  /\ phase' = "done"
  /\ UNCHANGED <<graph, freezeVars, poolVars, pc, current, draft, overlayVars,
                 slotVars, mergeVars, historyVars>>

\* Terminal stutter, so that the TLC deadlock check only reports states that are stuck before "done".
Terminated ==
  /\ phase = "done"
  /\ UNCHANGED vars

Next ==
  \/ DeclareScc
  \/ ResolveScc
  \/ FreezeGraph
  \/ \E w \in Workers : Claim(w)
  \/ \E w \in Workers : RunBody(w)
  \/ \E w \in Workers : RunLint(w)
  \/ \E w \in Workers : Publish(w)
  \/ \E w \in Workers : WorkerExit(w)
  \/ \E w \in Workers, id \in Modules : MutateShared(w, id)
  \/ JoinWorkers
  \/ MergeNext
  \/ FinishMerge
  \/ Terminated

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

--------------------------------------------------------------------------------
\* Safety 1: the frozen graph is never written or extended, and each result slot has at most one writer.
NoSharedDataRace ==
  /\ sharedWrites = {}
  /\ frozen => (Len(graph) = baseLen /\ \A i \in 1..baseLen : graph[i] = "final")
  /\ \A m \in Modules : Cardinality(slotWriters[m]) <= 1

\* Safety 2: every dependency read saw a resolved type in a frozen graph.
DependencySoundness ==
  \A r \in reads : r.stage = "final" /\ r.sealed

\* Safety 3: each module is claimed and finished at most once, by one worker, and every overlay type
\* and cache entry of a worker comes from a module that this worker claimed.
WorkerIsolation ==
  /\ \A m \in Modules :
       /\ claimCount[m] <= 1
       /\ finishCount[m] <= claimCount[m]
       /\ slotWriters[m] \subseteq {claimedBy[m]}
  /\ \A w \in Workers : current[w] # 0 => claimedBy[current[w]] = w
  /\ \A w1, w2 \in Workers : (w1 # w2 /\ current[w1] # 0) => current[w1] # current[w2]
  /\ \A w \in Workers :
       /\ \A i \in DOMAIN localTypes[w] : claimedBy[localTypes[w][i].mod] = w
       /\ \A p \in relateCache[w] :
            /\ p[1] \in 1..baseLen
            /\ p[2] \in (baseLen + 1)..(baseLen + Len(localTypes[w]))

\* Safety 4: the merge starts only after every module has been checked exactly once.
AllCheckedBeforeMerge ==
  phase \in {"merge", "done"} => \A m \in Modules : finishCount[m] = 1

\* Safety 5: the output equals the sequential reference for every interleaving.
DeterministicOutput ==
  phase = "done" => finalOutput = CanonicalResult

\* Liveness: every run finishes.
EventuallyDone == <>(phase = "done")

=============================================================================
