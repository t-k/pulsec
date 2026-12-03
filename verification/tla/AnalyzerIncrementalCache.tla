---------------------- MODULE AnalyzerIncrementalCache ----------------------
(*
 * TLA+ specification for DependencyGraph incremental update & cache coherence.
 * Models a bounded project of modules {1, 2, 3} with entry module 1:
 *   - `diskExists[m]`: whether module `m` currently exists on disk
 *   - `diskEdges[m]`: set of resolved target modules imported by `m`
 *   - `cacheValid[m]`: whether cache currently holds an entry for `m`
 *   - `cacheEdges[m]`: cached target modules for `m`
 *   - `nodes`: set of modules currently in the DependencyGraph
 *   - `fwd`: forward edges stored in DependencyGraph
 *   - `rev`: reverse edges stored in DependencyGraph
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS Modules, Entry

VARIABLES diskExists, diskEdges, cacheValid, cacheEdges, nodes, fwd, rev

EdgeSets == SUBSET Modules

StepReach(S, existsMap, edgesMap) ==
  S \cup UNION { IF m \in S /\ existsMap[m] THEN edgesMap[m] ELSE {} : m \in Modules }

FullReachable(existsMap, edgesMap) ==
  LET s0 == IF existsMap[Entry] THEN {Entry} ELSE {}
      s1 == StepReach(s0, existsMap, edgesMap)
      s2 == StepReach(s1, existsMap, edgesMap)
      s3 == StepReach(s2, existsMap, edgesMap)
  IN { m \in s3 : existsMap[m] }

Init ==
  /\ diskExists = [m \in Modules |-> TRUE]
  /\ diskEdges = [m \in Modules |-> {}]
  /\ cacheValid = [m \in Modules |-> (m = Entry)]
  /\ cacheEdges = [m \in Modules |-> {}]
  /\ nodes = {Entry}
  /\ fwd = [m \in Modules |-> {}]
  /\ rev = [m \in Modules |-> {}]

EditFileAndUpdate(m, existsNow, newEdges) ==
  /\ existsNow \in BOOLEAN
  /\ newEdges \in EdgeSets
  /\ LET nextExists == [diskExists EXCEPT ![m] = existsNow]
         nextDisk == [diskEdges EXCEPT ![m] = IF existsNow THEN newEdges ELSE {}]
         nextNodes == FullReachable(nextExists, nextDisk)
         nextFwd == [x \in Modules |-> IF x \in nextNodes THEN nextDisk[x] \cap nextNodes ELSE {}]
         nextRev == [u \in Modules |-> { v \in nextNodes : u \in nextFwd[v] }]
         nextCacheValid == [x \in Modules |->
                              IF x = m THEN (x \in nextNodes)
                              ELSE IF x \in nextNodes THEN TRUE
                              ELSE cacheValid[x]]
         nextCacheEdges == [x \in Modules |->
                              IF x = m THEN (IF x \in nextNodes THEN nextDisk[x] ELSE {})
                              ELSE IF x \in nextNodes /\ ~cacheValid[x] THEN nextDisk[x]
                              ELSE cacheEdges[x]]
     IN /\ diskExists' = nextExists
        /\ diskEdges' = nextDisk
        /\ nodes' = nextNodes
        /\ fwd' = nextFwd
        /\ rev' = nextRev
        /\ cacheValid' = nextCacheValid
        /\ cacheEdges' = nextCacheEdges

InvalidateAllCache ==
  /\ cacheValid' = [m \in Modules |-> FALSE]
  /\ cacheEdges' = [m \in Modules |-> {}]
  /\ UNCHANGED <<diskExists, diskEdges, nodes, fwd, rev>>

Next ==
  \/ \E m \in Modules, ex \in BOOLEAN, e \in EdgeSets : EditFileAndUpdate(m, ex, e)
  \/ InvalidateAllCache

Spec == Init /\ [][Next]_<<diskExists, diskEdges, cacheValid, cacheEdges, nodes, fwd, rev>>

\* --- Invariants ---

ReverseEdgesConsistent ==
  \A u \in Modules :
    rev[u] = { v \in nodes : u \in fwd[v] }

CacheCoherent ==
  \A m \in Modules :
    (cacheValid[m] /\ m \in nodes) => (cacheEdges[m] = diskEdges[m])

NoDeletedNodeInGraph ==
  \A m \in nodes : diskExists[m]

GraphMatchesFullRebuild ==
  /\ nodes = FullReachable(diskExists, diskEdges)
  /\ \A m \in Modules :
       fwd[m] = IF m \in nodes THEN diskEdges[m] \cap nodes ELSE {}

=============================================================================
