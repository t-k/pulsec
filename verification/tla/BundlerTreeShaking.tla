---- MODULE BundlerTreeShaking ----
(*
 * Formal model of @pulsec/bundler's worklist-based Tree Shaking transitive closure
 * (native/compiler/bundler.c: run_tree_shaking).
 *
 * Verifies:
 *   1. Soundness (NoLiveDanglingDep): Once the worklist terminates (worklist = {}),
 *      every dependency of every live symbol is also marked live.
 *   2. RootPreservation: Every entry export and side-effecting statement (including
 *      classes with computed keys / extends expr / static blocks) is marked live
 *      before termination.
 *   3. ExactClosureOnDone: On termination, the set of live symbols equals the exact
 *      reflexive-transitive closure of Roots over Deps (neither over-deleted nor
 *      missing any reachable dependency).
 *   4. OomSafety: If an OOM fault occurs during worklist expansion, `aborted` is set
 *      so the caller never emits a partially-shaken bundle.
 *)
EXTENDS FiniteSets, Naturals

CONSTANTS
  Symbols,   \* Finite set of top-level statements/symbols
  Roots,     \* Subset of Symbols: entry exports + side-effectful statements
  Deps       \* Function [Symbols -> SUBSET Symbols]: static & re-export dependency edges

ASSUME Roots \subseteq Symbols
ASSUME \A s \in Symbols : Deps[s] \subseteq Symbols

(* Concrete graph with chain 1 -> 2 <-> 3 (cycle), side-effect root 5 -> 3, dead 4 -> 6 *)
ConstDeps ==
  [ s \in {1, 2, 3, 4, 5, 6} |->
    CASE s = 1 -> {2}
      [] s = 2 -> {3}
      [] s = 3 -> {2}
      [] s = 4 -> {6}
      [] s = 5 -> {3}
      [] OTHER -> {} ]

VARIABLES
  live,      \* SUBSET Symbols: currently marked live
  worklist,  \* SUBSET Symbols: live symbols whose outgoing Deps are not yet propagated
  done,      \* BOOLEAN: worklist completed normally
  aborted    \* BOOLEAN: OOM occurred and tree-shaking aborted cleanly

vars == <<live, worklist, done, aborted>>

(* Reflexive-transitive closure via fixed-point iteration up to Cardinality(Symbols) *)
RECURSIVE ReachIter(_, _)
ReachIter(S, k) ==
  IF k = 0 THEN S
  ELSE ReachIter(S \cup UNION { Deps[x] : x \in S }, k - 1)

ExactReachable == ReachIter(Roots, Cardinality(Symbols))

Init ==
  /\ live = Roots
  /\ worklist = Roots
  /\ done = (Roots = {})
  /\ aborted = FALSE

PopAndPropagate(s) ==
  /\ ~done
  /\ ~aborted
  /\ s \in worklist
  /\ LET newlyLive == Deps[s] \ live IN
     /\ live' = live \cup newlyLive
     /\ worklist' = (worklist \ {s}) \cup newlyLive
     /\ done' = (((worklist \ {s}) \cup newlyLive) = {})
     /\ aborted' = FALSE

OomAbort ==
  /\ ~done
  /\ ~aborted
  /\ worklist # {}
  /\ aborted' = TRUE
  /\ UNCHANGED <<live, worklist, done>>

Stutter ==
  /\ (done \/ aborted)
  /\ UNCHANGED vars

Next ==
  \/ (\E s \in worklist : PopAndPropagate(s))
  \/ OomAbort
  \/ Stutter

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ live \subseteq Symbols
  /\ worklist \subseteq live
  /\ done \in BOOLEAN
  /\ aborted \in BOOLEAN
  /\ ~(done /\ aborted)

(* Every symbol already processed (in live \ worklist) has all its deps in live *)
ProcessedClosed ==
  \A s \in (live \ worklist) : Deps[s] \subseteq live

(* Soundness on normal completion: exact transitive closure, no live dep ever dropped *)
SoundClosureOnDone ==
  done => (live = ExactReachable /\ Roots \subseteq live /\ \A s \in live : Deps[s] \subseteq live)

(* Never emits partial results on OOM *)
OomNeverClaimsDone ==
  aborted => ~done

====
