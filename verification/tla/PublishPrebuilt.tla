---------------------------- MODULE PublishPrebuilt ----------------------------
(* The release job publishes the platform packages and then the main package.
   A run asks the registry what is already there, skips those, and stops at the
   first failure. The job can be rerun after any failure, and two runs may
   overlap. A version can be published once: a second attempt fails. *)
EXTENDS FiniteSets, Sequences, TLC

CONSTANTS Targets, Runs
Main == "main"

VARIABLES published, todo, state

vars == <<published, todo, state>>

Init ==
  /\ published = {}
  /\ todo = [r \in Runs |-> {}]
  /\ state = [r \in Runs |-> "idle"]

(* The run reads the registry once and plans the packages that are missing. *)
Plan(r) ==
  /\ state[r] = "idle"
  /\ todo' = [todo EXCEPT ![r] = (Targets \cup {Main}) \ published]
  /\ state' = [state EXCEPT ![r] = "publishing"]
  /\ UNCHANGED published

(* The main package is taken only when no platform package is left in the plan. *)
Next1(r) == IF todo[r] \ {Main} # {} THEN todo[r] \ {Main} ELSE todo[r]

Publish(r) ==
  /\ state[r] = "publishing"
  /\ todo[r] # {}
  /\ \E p \in Next1(r) :
       IF p \in published
         THEN (* Another run published it since the plan was made. *)
              /\ state' = [state EXCEPT ![r] = "failed"]
              /\ UNCHANGED <<published, todo>>
         ELSE /\ published' = published \cup {p}
              /\ todo' = [todo EXCEPT ![r] = @ \ {p}]
              /\ UNCHANGED state

(* The network, the registry or the runner fails at any point. *)
Fail(r) ==
  /\ state[r] = "publishing"
  /\ state' = [state EXCEPT ![r] = "failed"]
  /\ UNCHANGED <<published, todo>>

Finish(r) ==
  /\ state[r] = "publishing"
  /\ todo[r] = {}
  /\ state' = [state EXCEPT ![r] = "done"]
  /\ UNCHANGED <<published, todo>>

Rerun(r) ==
  /\ state[r] = "failed"
  /\ state' = [state EXCEPT ![r] = "idle"]
  /\ UNCHANGED <<published, todo>>

Next == \E r \in Runs : Plan(r) \/ Publish(r) \/ Fail(r) \/ Finish(r) \/ Rerun(r)

Spec == Init /\ [][Next]_vars

(* A main package on the registry can always install its platform packages. *)
MainLast == Main \in published => Targets \subseteq published

(* A run that reports success leaves the whole release on the registry. *)
DoneIsComplete == \A r \in Runs : state[r] = "done" => published = Targets \cup {Main}

(* From any state, runs that stop failing complete the release. *)
Progress(r) == Plan(r) \/ Publish(r) \/ Finish(r) \/ Rerun(r)
AnyFails == \E q \in Runs : Fail(q)
FairSpec == Spec /\ (\A r \in Runs : WF_vars(Progress(r))) /\ <>[][~AnyFails]_vars
Completes == <>(published = Targets \cup {Main})
=============================================================================
