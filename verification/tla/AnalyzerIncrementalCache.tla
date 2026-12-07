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

\* Virtual fileMap patch (`opts.files`) where `listed` is a subset of actually modified keys:
\* diffing `patchExists`/`patchEdges` against `diskExists`/`diskEdges` captures all changed keys `changed`.
PatchVirtualFiles(listed, patchDom, patchExists, patchEdges) ==
  /\ listed \subseteq Modules
  /\ patchDom \subseteq Modules
  /\ patchExists \in [Modules -> BOOLEAN]
  /\ patchEdges \in [Modules -> EdgeSets]
  /\ LET nextExists == [x \in Modules |-> IF x \in patchDom THEN patchExists[x] ELSE diskExists[x]]
         nextDisk == [x \in Modules |->
                        IF x \in patchDom
                        THEN (IF patchExists[x] THEN patchEdges[x] ELSE {})
                        ELSE diskEdges[x]]
         diffKeys == { x \in patchDom :
                        (nextExists[x] # diskExists[x]) \/ (nextDisk[x] # diskEdges[x]) }
         effectiveChanged == listed \cup diffKeys
         nextNodes == FullReachable(nextExists, nextDisk)
         nextFwd == [x \in Modules |-> IF x \in nextNodes THEN nextDisk[x] \cap nextNodes ELSE {}]
         nextRev == [u \in Modules |-> { v \in nextNodes : u \in nextFwd[v] }]
         nextCacheValid == [x \in Modules |->
                              IF x \in effectiveChanged THEN (x \in nextNodes)
                              ELSE IF x \in nextNodes THEN TRUE
                              ELSE cacheValid[x]]
         nextCacheEdges == [x \in Modules |->
                              IF x \in effectiveChanged THEN (IF x \in nextNodes THEN nextDisk[x] ELSE {})
                              ELSE IF x \in nextNodes /\ ~cacheValid[x] THEN nextDisk[x]
                              ELSE cacheEdges[x]]
     IN /\ diskExists' = nextExists
        /\ diskEdges' = nextDisk
        /\ nodes' = nextNodes
        /\ fwd' = nextFwd
        /\ rev' = nextRev
        /\ cacheValid' = nextCacheValid
        /\ cacheEdges' = nextCacheEdges

Next ==
  \/ \E m \in Modules, ex \in BOOLEAN, e \in EdgeSets : EditFileAndUpdate(m, ex, e)
  \/ \E m \in Modules, ex \in BOOLEAN, e \in EdgeSets :
       PatchVirtualFiles({}, {m}, [x \in Modules |-> IF x = m THEN ex ELSE diskExists[x]],
                                  [x \in Modules |-> IF x = m THEN e ELSE diskEdges[x]])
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
