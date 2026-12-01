---------------------------- MODULE PublishPrebuilt ----------------------------
(* The release job publishes the platform packages and then the main package
   (scripts/publish-prebuilt.mjs). A run packs its build, reads what the
   registry holds of the version, refuses to go on when any of it is another
   build, skips what is its own, and stops at the first failure. The job can be
   rerun after a failure, two runs may overlap, and they need not carry the same
   build. The registry may hold anything of the version before the first run,
   such as a main package published by the earlier workflow. A version can be
   published once: a second attempt fails. *)
EXTENDS FiniteSets, TLC

CONSTANTS Targets, Runs, Builds, None

Main == "main"
Packages == Targets \cup {Main}

(* build[r] is the build a run carries. It is chosen at the start and never changes. *)
VARIABLES registry, todo, state, initial, build

vars == <<registry, todo, state, initial, build>>

Init ==
  /\ registry \in [Packages -> Builds \cup {None}]
  /\ initial = registry
  /\ build \in [Runs -> Builds]
  /\ todo = [r \in Runs |-> {}]
  /\ state = [r \in Runs |-> "idle"]

Published == {p \in Packages : registry[p] # None}

(* The run reads the registry once. Another build under this version ends it. *)
Plan(r) ==
  /\ state[r] = "idle"
  /\ IF \E p \in Published : registry[p] # build[r]
       THEN /\ state' = [state EXCEPT ![r] = "refused"]
            /\ UNCHANGED todo
       ELSE /\ todo' = [todo EXCEPT ![r] = Packages \ Published]
            /\ state' = [state EXCEPT ![r] = "publishing"]
  /\ UNCHANGED <<registry, initial, build>>

(* The main package is taken only when no platform package is left in the plan. *)
Candidates(r) == IF todo[r] \ {Main} # {} THEN todo[r] \ {Main} ELSE todo[r]

Publish(r) ==
  /\ state[r] = "publishing"
  /\ todo[r] # {}
  /\ \E p \in Candidates(r) :
       IF registry[p] # None
         THEN (* Another run published it since the plan was made. *)
              /\ state' = [state EXCEPT ![r] = "failed"]
              /\ UNCHANGED <<registry, todo>>
         ELSE /\ registry' = [registry EXCEPT ![p] = build[r]]
              /\ todo' = [todo EXCEPT ![r] = @ \ {p}]
              /\ UNCHANGED state
  /\ UNCHANGED <<initial, build>>

(* The network, the registry or the runner fails at any point. *)
Fail(r) ==
  /\ state[r] = "publishing"
  /\ state' = [state EXCEPT ![r] = "failed"]
  /\ UNCHANGED <<registry, todo, initial, build>>

Finish(r) ==
  /\ state[r] = "publishing"
  /\ todo[r] = {}
  /\ state' = [state EXCEPT ![r] = "done"]
  /\ UNCHANGED <<registry, todo, initial, build>>

Rerun(r) ==
  /\ state[r] = "failed"
  /\ state' = [state EXCEPT ![r] = "idle"]
  /\ UNCHANGED <<registry, todo, initial, build>>

Next == \E r \in Runs : Plan(r) \/ Publish(r) \/ Fail(r) \/ Finish(r) \/ Rerun(r)

Spec == Init /\ [][Next]_vars

(* A main package that a run published installs platform packages of its own build. *)
MainLast ==
  (registry[Main] # None /\ initial[Main] = None) => \A p \in Targets : registry[p] = registry[Main]

(* A run that reports success leaves the registry holding exactly its build. *)
DoneIsComplete == \A r \in Runs : state[r] = "done" => \A p \in Packages : registry[p] = build[r]

(* What is on the registry never changes. *)
Immutable == [][\A p \in Packages : registry[p] # None => registry'[p] = registry[p]]_vars

(* From an empty registry, runs of one build that stop failing complete the release. *)
Progress(r) == Plan(r) \/ Publish(r) \/ Finish(r) \/ Rerun(r)
AnyFails == \E q \in Runs : Fail(q)
FairSpec == Spec /\ (\A r \in Runs : WF_vars(Progress(r))) /\ <>[][~AnyFails]_vars
Completes ==
  (Cardinality(Builds) = 1 /\ Published = {}) => <>(\A p \in Packages : registry[p] # None)
=============================================================================
