---------------------------- MODULE BundlerHmrProtocol ----------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS MaxEpoch, CheckBase

VARIABLES
  appliedFrom,    \* Previous epoch on patch success, zero on full reload
  serverEpoch,    \* Current epoch on the bundler server
  clientEpoch,    \* Current epoch on the HMR client
  inflight,       \* Set of patches [base: Nat, epoch: Nat, accepted: BOOLEAN]
  clientNeedsReload, \* TRUE when client detected mismatch / unaccepted / runtime error
  moduleGen       \* Client's installed generation (must always equal clientEpoch)

vars == <<appliedFrom, serverEpoch, clientEpoch, inflight, clientNeedsReload, moduleGen>>

TypeOK ==
  /\ serverEpoch \in 1..MaxEpoch
  /\ clientEpoch \in 1..MaxEpoch
  /\ clientEpoch <= serverEpoch
  /\ moduleGen = clientEpoch
  /\ clientNeedsReload \in BOOLEAN
  /\ inflight \subseteq [base: 1..MaxEpoch, epoch: 1..MaxEpoch, accepted: BOOLEAN]

Init ==
  /\ appliedFrom = 0
  /\ serverEpoch = 1
  /\ clientEpoch = 1
  /\ inflight = {}
  /\ clientNeedsReload = FALSE
  /\ moduleGen = 1

\* Server processes a file edit and emits either an accepted HMR patch or a full-reload patch
ServerEmit(accepted) ==
  /\ serverEpoch < MaxEpoch
  /\ LET nextE == serverEpoch + 1 IN
     /\ serverEpoch' = nextE
     /\ inflight' = inflight \cup {[base |-> serverEpoch, epoch |-> nextE, accepted |-> accepted]}
     /\ UNCHANGED <<appliedFrom, clientEpoch, clientNeedsReload, moduleGen>>

\* Network may drop an inflight patch
DropPatch(p) ==
  /\ p \in inflight
  /\ inflight' = inflight \ {p}
  /\ UNCHANGED <<appliedFrom, serverEpoch, clientEpoch, clientNeedsReload, moduleGen>>

\* Client receives a patch (possibly out-of-order after a drop)
ClientReceive(p) ==
  /\ p \in inflight
  /\ inflight' = inflight \ {p}
  /\ IF /\ p.accepted
        /\ ~clientNeedsReload
        /\ (~CheckBase \/ p.base = clientEpoch)
     THEN
       \* Exact baseEpoch continuity -> apply atomically or rollback on runtime error
       \/ /\ clientEpoch' = p.epoch
          /\ moduleGen' = p.epoch
          /\ appliedFrom' = clientEpoch
          /\ UNCHANGED <<serverEpoch, clientNeedsReload>>
       \/ \* Runtime error during apply -> atomic rollback + trigger full-reload
          /\ clientNeedsReload' = TRUE
          /\ UNCHANGED <<appliedFrom, serverEpoch, clientEpoch, moduleGen>>
     ELSE
       \* Missing patch (base != clientEpoch) or unaccepted path -> request full-reload
       /\ clientNeedsReload' = TRUE
       /\ UNCHANGED <<appliedFrom, serverEpoch, clientEpoch, moduleGen>>

\* Full reload resynchronizes client to latest serverEpoch atomically
ClientFullReload ==
  /\ clientNeedsReload = TRUE
  /\ clientEpoch' = serverEpoch
  /\ moduleGen' = serverEpoch
  /\ clientNeedsReload' = FALSE
  /\ appliedFrom' = 0
  /\ UNCHANGED <<serverEpoch, inflight>>

Next ==
  \/ ServerEmit(TRUE)
  \/ ServerEmit(FALSE)
  \/ \E p \in inflight : DropPatch(p)
  \/ \E p \in inflight : ClientReceive(p)
  \/ ClientFullReload

Spec == Init /\ [][Next]_vars

\* Safety Invariants:
\* 1. Client module generation always equals clientEpoch (no mixed generations across modules).
ConsistentModuleGenerations == moduleGen = clientEpoch
\* 2. Client epoch never exceeds server epoch.
ClientNeverAheadOfServer == clientEpoch <= serverEpoch
\* A successful patch must install exactly the next generation.
PatchContinuity == appliedFrom = 0 \/ clientEpoch = appliedFrom + 1
=============================================================================
