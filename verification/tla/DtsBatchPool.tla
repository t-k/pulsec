--------------------------- MODULE DtsBatchPool ---------------------------
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  NumJobs,      \* Total number of input files in a batch (e.g. 3)
  NumWorkers    \* Total number of OS worker threads (e.g. 2)

ASSUME NumJobs \in Nat /\ NumJobs > 0
ASSUME NumWorkers \in Nat /\ NumWorkers > 0

Jobs == 1..NumJobs
Workers == 1..NumWorkers

\* Possible job states in the native batch pool
\* "pending"   : queued, not yet claimed by a worker
\* "running"   : claimed by a worker thread
\* "native_ok" : native C11 emitter succeeded on worker thread
\* "fallback"  : worker declined conservatively; main thread must run fallback
\* "done"      : finalized and placed at its exact output slot
JobStates == {"pending", "running", "native_ok", "fallback", "done"}

VARIABLES
  nextIdx,      \* Atomic cursor for work claiming (1..NumJobs+1)
  jobState,     \* Function [Jobs -> JobStates]
  owner,        \* Function [Jobs -> Workers \cup {0}] (0 means unclaimed)
  workerJob,    \* Function [Workers -> Jobs \cup {0}] (0 means idle/exited)
  workerDone,   \* Function [Workers -> BOOLEAN]
  phase,        \* "dispatch" | "workers" | "complete" | "finished"
  outputReady   \* Function [Jobs -> BOOLEAN]

vars == <<nextIdx, jobState, owner, workerJob, workerDone, phase, outputReady>>

TypeOK ==
  /\ nextIdx \in 1..(NumJobs + 1)
  /\ jobState \in [Jobs -> JobStates]
  /\ owner \in [Jobs -> Workers \cup {0}]
  /\ workerJob \in [Workers -> Jobs \cup {0}]
  /\ workerDone \in [Workers -> BOOLEAN]
  /\ phase \in {"dispatch", "workers", "complete", "finished"}
  /\ outputReady \in [Jobs -> BOOLEAN]

Init ==
  /\ nextIdx = 1
  /\ jobState = [j \in Jobs |-> "pending"]
  /\ owner = [j \in Jobs |-> 0]
  /\ workerJob = [w \in Workers |-> 0]
  /\ workerDone = [w \in Workers |-> FALSE]
  /\ phase = "dispatch"
  /\ outputReady = [j \in Jobs |-> FALSE]

\* Main thread hands off the immutable input array to worker threads.
StartWorkers ==
  /\ phase = "dispatch"
  /\ phase' = "workers"
  /\ UNCHANGED <<nextIdx, jobState, owner, workerJob, workerDone, outputReady>>

\* A worker atomically claims the next job index.
WorkerClaim(w) ==
  /\ phase = "workers"
  /\ ~workerDone[w]
  /\ workerJob[w] = 0
  /\ IF nextIdx <= NumJobs
     THEN /\ jobState[nextIdx] = "pending"
          /\ owner[nextIdx] = 0
          /\ jobState' = [jobState EXCEPT ![nextIdx] = "running"]
          /\ owner' = [owner EXCEPT ![nextIdx] = w]
          /\ workerJob' = [workerJob EXCEPT ![w] = nextIdx]
          /\ nextIdx' = nextIdx + 1
          /\ UNCHANGED <<workerDone, phase, outputReady>>
     ELSE /\ workerDone' = [workerDone EXCEPT ![w] = TRUE]
          /\ UNCHANGED <<nextIdx, jobState, owner, workerJob, phase, outputReady>>

\* A worker finishes its claimed job on the pure C11 path (either native_ok or fallback).
WorkerFinish(w, outcome) ==
  /\ phase = "workers"
  /\ workerJob[w] \in Jobs
  /\ outcome \in {"native_ok", "fallback"}
  /\ LET j == workerJob[w] IN
     /\ jobState[j] = "running"
     /\ owner[j] = w
     /\ jobState' = [jobState EXCEPT ![j] = outcome]
     /\ workerJob' = [workerJob EXCEPT ![w] = 0]
     /\ UNCHANGED <<nextIdx, owner, workerDone, phase, outputReady>>

\* Once all workers exit, the main thread enters the Complete callback.
JoinWorkers ==
  /\ phase = "workers"
  /\ \A w \in Workers : workerDone[w] /\ workerJob[w] = 0
  /\ phase' = "complete"
  /\ UNCHANGED <<nextIdx, jobState, owner, workerJob, workerDone, outputReady>>

\* Main thread finalizes each job in its exact slot (running TS fallback if needed).
MainFinalize(j) ==
  /\ phase = "complete"
  /\ jobState[j] \in {"native_ok", "fallback"}
  /\ ~outputReady[j]
  /\ jobState' = [jobState EXCEPT ![j] = "done"]
  /\ outputReady' = [outputReady EXCEPT ![j] = TRUE]
  /\ UNCHANGED <<nextIdx, owner, workerJob, workerDone, phase>>

\* All jobs finalized -> resolve JS Promise / return array.
FinishBatch ==
  /\ phase = "complete"
  /\ \A j \in Jobs : jobState[j] = "done" /\ outputReady[j]
  /\ phase' = "finished"
  /\ UNCHANGED <<nextIdx, jobState, owner, workerJob, workerDone, outputReady>>

Next ==
  \/ StartWorkers
  \/ \E w \in Workers : WorkerClaim(w)
  \/ \E w \in Workers, o \in {"native_ok", "fallback"} : WorkerFinish(w, o)
  \/ JoinWorkers
  \/ \E j \in Jobs : MainFinalize(j)
  \/ FinishBatch
  \/ (phase = "finished" /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

\* Safety Invariant 1: No two workers ever hold the same job simultaneously.
NoDoubleClaim ==
  \A w1, w2 \in Workers :
    (w1 # w2 /\ workerJob[w1] # 0) => workerJob[w1] # workerJob[w2]

\* Safety Invariant 2: Every job claimed has a valid owner and no job < nextIdx is still pending.
CursorMonotonic ==
  \A j \in Jobs : (j < nextIdx) => (jobState[j] # "pending" /\ owner[j] \in Workers)

\* Safety Invariant 3: When entering "complete", every job was processed by a worker.
AllProcessedBeforeComplete ==
  (phase \in {"complete", "finished"}) =>
    \A j \in Jobs : jobState[j] \in {"native_ok", "fallback", "done"}

\* Safety Invariant 4: When finished, every slot is ready and done (exact order preserved).
AllSlotsCompleteOnFinish ==
  (phase = "finished") =>
    \A j \in Jobs : jobState[j] = "done" /\ outputReady[j]

\* Liveness: Every batch eventually finishes.
EventuallyFinished == <>(phase = "finished")

=============================================================================
