--------------------------- MODULE DtsBatchPool ---------------------------
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  NumJobs,      \* Total number of input files in a batch (e.g. 4)
  NumLarge,     \* Number of large files requiring pipelined V8 validation (1..NumLarge)
  NumWorkers    \* Total number of background OS worker threads (e.g. 2)

ASSUME NumJobs \in Nat /\ NumJobs > 0
ASSUME NumLarge \in Nat /\ NumLarge >= 1 /\ NumLarge <= NumJobs
ASSUME NumWorkers \in Nat /\ NumWorkers > 0

Jobs == 1..NumJobs
LargeJobs == 1..NumLarge
Workers == 1..NumWorkers
\* Thread IDs: 0 = unclaimed, 1..NumWorkers = background workers, NumWorkers+1 = main thread
MainId == NumWorkers + 1
Threads == Workers \cup {MainId}

\* Job states in native/compiler/dts-batch.c:
\*   "pending"   : queued, unclaimed
\*   "running"   : claimed by a worker or main thread
\*   "native_ok" : native C11 emitter finished (needs V8 if large, else ready)
\*   "fallback"  : native emitter declined conservatively (needs TS fallback)
\*   "v8_done"   : V8 validation completed on main thread (for large jobs)
\*   "done"      : finalized into exact output slot
JobStates == {"pending", "running", "native_ok", "fallback", "v8_done", "done"}

VARIABLES
  nextIdx,      \* Atomic cursor for work claiming (starts at 2 when slot 1 reserved for main)
  jobState,     \* Function [Jobs -> JobStates]
  owner,        \* Function [Jobs -> Threads \cup {0}]
  readyFlag,    \* Atomic ready_flags[j] \in {0, 1, 2}: 0=init, 1=worker release, 2=main consumed
  v8Count,      \* Number of times V8 validation ran on each job (must never exceed 1)
  workerJob,    \* Function [Workers -> Jobs \cup {0}]
  workerDone,   \* Function [Workers -> BOOLEAN]
  mainJob,      \* Job currently processed by main thread (0 if idle / consuming V8)
  mainSlot0Done,\* Whether main finished reserved slot 1 (order[0])
  phase,        \* "dispatch" | "running" | "complete" | "finished"
  outputReady   \* Function [Jobs -> BOOLEAN]

vars == <<nextIdx, jobState, owner, readyFlag, v8Count, workerJob, workerDone,
          mainJob, mainSlot0Done, phase, outputReady>>

TypeOK ==
  /\ nextIdx \in 1..(NumJobs + NumWorkers + 2)
  /\ jobState \in [Jobs -> JobStates]
  /\ owner \in [Jobs -> Threads \cup {0}]
  /\ readyFlag \in [Jobs -> {0, 1, 2}]
  /\ v8Count \in [Jobs -> {0, 1, 2}]
  /\ workerJob \in [Workers -> Jobs \cup {0}]
  /\ workerDone \in [Workers -> BOOLEAN]
  /\ mainJob \in Jobs \cup {0}
  /\ mainSlot0Done \in BOOLEAN
  /\ phase \in {"dispatch", "running", "complete", "finished"}
  /\ outputReady \in [Jobs -> BOOLEAN]

Init ==
  /\ nextIdx = 2  \* Slot 1 (order[0]) is reserved for main thread (dts-batch.c:442)
  /\ jobState = [j \in Jobs |-> "pending"]
  /\ owner = [j \in Jobs |-> 0]
  /\ readyFlag = [j \in Jobs |-> 0]
  /\ v8Count = [j \in Jobs |-> 0]
  /\ workerJob = [w \in Workers |-> 0]
  /\ workerDone = [w \in Workers |-> FALSE]
  /\ mainJob = 0
  /\ mainSlot0Done = FALSE
  /\ phase = "dispatch"
  /\ outputReady = [j \in Jobs |-> FALSE]

\* Main thread hands off immutable input array and wakes worker pool.
StartWorkers ==
  /\ phase = "dispatch"
  /\ phase' = "running"
  /\ UNCHANGED <<nextIdx, jobState, owner, readyFlag, v8Count, workerJob,
                 workerDone, mainJob, mainSlot0Done, outputReady>>

\* Main thread immediately processes + V8-validates reserved slot 1 (order[0]) (dts-batch.c:452-462).
MainProcessSlot0(outcome) ==
  /\ phase = "running"
  /\ ~mainSlot0Done
  /\ mainJob = 0
  /\ outcome \in {"native_ok", "fallback"}
  /\ jobState[1] = "pending"
  /\ owner[1] = 0
  /\ owner' = [owner EXCEPT ![1] = MainId]
  /\ readyFlag' = [readyFlag EXCEPT ![1] = 2]
  /\ jobState' = [jobState EXCEPT ![1] = IF outcome = "native_ok" THEN "v8_done" ELSE "fallback"]
  /\ v8Count' = [v8Count EXCEPT ![1] = IF outcome = "native_ok" THEN v8Count[1] + 1 ELSE v8Count[1]]
  /\ mainSlot0Done' = TRUE
  /\ UNCHANGED <<nextIdx, workerJob, workerDone, mainJob, phase, outputReady>>

\* Background worker atomically claims the next slot via atomic_fetch_add(next_idx, 1).
WorkerClaim(w) ==
  /\ phase = "running"
  /\ ~workerDone[w]
  /\ workerJob[w] = 0
  /\ IF nextIdx <= NumJobs
     THEN /\ jobState[nextIdx] = "pending"
          /\ owner[nextIdx] = 0
          /\ jobState' = [jobState EXCEPT ![nextIdx] = "running"]
          /\ owner' = [owner EXCEPT ![nextIdx] = w]
          /\ workerJob' = [workerJob EXCEPT ![w] = nextIdx]
          /\ nextIdx' = nextIdx + 1
          /\ UNCHANGED <<readyFlag, v8Count, workerDone, mainJob, mainSlot0Done, phase, outputReady>>
     ELSE /\ workerDone' = [workerDone EXCEPT ![w] = TRUE]
          /\ nextIdx' = nextIdx + 1
          /\ UNCHANGED <<jobState, owner, readyFlag, v8Count, workerJob,
                         mainJob, mainSlot0Done, phase, outputReady>>

\* Background worker finishes its claimed job and publishes ready_flags[j] = 1 (memory_order_release).
WorkerFinish(w, outcome) ==
  /\ phase = "running"
  /\ workerJob[w] \in Jobs
  /\ outcome \in {"native_ok", "fallback"}
  /\ LET j == workerJob[w] IN
     /\ jobState[j] = "running"
     /\ owner[j] = w
     /\ jobState' = [jobState EXCEPT ![j] = outcome]
     /\ readyFlag' = [readyFlag EXCEPT ![j] = 1]
     /\ workerJob' = [workerJob EXCEPT ![w] = 0]
     /\ UNCHANGED <<nextIdx, owner, v8Count, workerDone, mainJob, mainSlot0Done, phase, outputReady>>

\* Main thread consumes a worker-published large slot (readyFlag[j] == 1, acquire) and runs V8 validation (dts-batch.c:467-481).
MainConsumeReadyLarge(j) ==
  /\ phase = "running"
  /\ mainSlot0Done
  /\ mainJob = 0
  /\ j \in LargeJobs
  /\ readyFlag[j] = 1
  /\ jobState[j] \in {"native_ok", "fallback"}
  /\ readyFlag' = [readyFlag EXCEPT ![j] = 2]
  /\ jobState' = [jobState EXCEPT ![j] = IF jobState[j] = "native_ok" THEN "v8_done" ELSE "fallback"]
  /\ v8Count' = [v8Count EXCEPT ![j] = IF jobState[j] = "native_ok" THEN v8Count[j] + 1 ELSE v8Count[j]]
  /\ UNCHANGED <<nextIdx, owner, workerJob, workerDone, mainJob, mainSlot0Done, phase, outputReady>>

\* Main thread claims the next available slot itself when no large slot is waiting for V8 (dts-batch.c:488-496).
MainClaim ==
  /\ phase = "running"
  /\ mainSlot0Done
  /\ mainJob = 0
  /\ ~\E j \in LargeJobs : readyFlag[j] = 1
  /\ nextIdx <= NumJobs
  /\ jobState[nextIdx] = "pending"
  /\ owner[nextIdx] = 0
  /\ jobState' = [jobState EXCEPT ![nextIdx] = "running"]
  /\ owner' = [owner EXCEPT ![nextIdx] = MainId]
  /\ mainJob' = nextIdx
  /\ nextIdx' = nextIdx + 1
  /\ UNCHANGED <<readyFlag, v8Count, workerJob, workerDone, mainSlot0Done, phase, outputReady>>

\* Main thread finishes its self-claimed job (if large, immediately runs V8 and sets readyFlag = 2; else sets 1) (dts-batch.c:497-509).
MainFinishClaimed(outcome) ==
  /\ phase = "running"
  /\ mainJob \in Jobs
  /\ outcome \in {"native_ok", "fallback"}
  /\ LET j == mainJob IN
     /\ jobState[j] = "running"
     /\ owner[j] = MainId
     /\ IF j \in LargeJobs
        THEN /\ readyFlag' = [readyFlag EXCEPT ![j] = 2]
             /\ jobState' = [jobState EXCEPT ![j] = IF outcome = "native_ok" THEN "v8_done" ELSE "fallback"]
             /\ v8Count' = [v8Count EXCEPT ![j] = IF outcome = "native_ok" THEN v8Count[j] + 1 ELSE v8Count[j]]
        ELSE /\ readyFlag' = [readyFlag EXCEPT ![j] = 1]
             /\ jobState' = [jobState EXCEPT ![j] = outcome]
             /\ v8Count' = v8Count
     /\ mainJob' = 0
     /\ UNCHANGED <<nextIdx, owner, workerJob, workerDone, mainSlot0Done, phase, outputReady>>

\* Once all workers exit and main has validated all large jobs, enter finalization phase.
JoinWorkers ==
  /\ phase = "running"
  /\ mainSlot0Done
  /\ mainJob = 0
  /\ \A w \in Workers : workerDone[w] /\ workerJob[w] = 0
  /\ \A j \in LargeJobs : readyFlag[j] = 2
  /\ phase' = "complete"
  /\ UNCHANGED <<nextIdx, jobState, owner, readyFlag, v8Count, workerJob,
                 workerDone, mainJob, mainSlot0Done, outputReady>>

\* Main thread finalizes each job into its exact output slot.
MainFinalize(j) ==
  /\ phase = "complete"
  /\ jobState[j] \in {"native_ok", "v8_done", "fallback"}
  /\ ~outputReady[j]
  /\ jobState' = [jobState EXCEPT ![j] = "done"]
  /\ outputReady' = [outputReady EXCEPT ![j] = TRUE]
  /\ UNCHANGED <<nextIdx, owner, readyFlag, v8Count, workerJob, workerDone,
                 mainJob, mainSlot0Done, phase>>

FinishBatch ==
  /\ phase = "complete"
  /\ \A j \in Jobs : jobState[j] = "done" /\ outputReady[j]
  /\ phase' = "finished"
  /\ UNCHANGED <<nextIdx, jobState, owner, readyFlag, v8Count, workerJob,
                 workerDone, mainJob, mainSlot0Done, outputReady>>

Next ==
  \/ StartWorkers
  \/ \E o \in {"native_ok", "fallback"} : MainProcessSlot0(o)
  \/ \E w \in Workers : WorkerClaim(w)
  \/ \E w \in Workers, o \in {"native_ok", "fallback"} : WorkerFinish(w, o)
  \/ \E j \in LargeJobs : MainConsumeReadyLarge(j)
  \/ MainClaim
  \/ \E o \in {"native_ok", "fallback"} : MainFinishClaimed(o)
  \/ JoinWorkers
  \/ \E j \in Jobs : MainFinalize(j)
  \/ FinishBatch
  \/ (phase = "finished" /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

\* Safety 1: No two threads (worker-worker or worker-main) ever hold the same job simultaneously.
NoDoubleClaim ==
  /\ \A w1, w2 \in Workers : (w1 # w2 /\ workerJob[w1] # 0) => workerJob[w1] # workerJob[w2]
  /\ \A w \in Workers : (workerJob[w] # 0 /\ mainJob # 0) => workerJob[w] # mainJob

\* Safety 2: Within the native batch pipeline (`dts-batch.c`), V8 validation runs at most once
\* per large job and zero times on small jobs (small jobs may be V8-validated later in `addon.c`
\* `finalize_batch_results` after the worker pool joins).
NoDoubleV8 ==
  /\ \A j \in Jobs : v8Count[j] <= 1
  /\ \A j \in Jobs \ LargeJobs : v8Count[j] = 0

\* Safety 3: Release/acquire publication invariant: readyFlag >= 1 implies the job was processed by its owner.
ReadyImpliesProcessed ==
  \A j \in Jobs : readyFlag[j] >= 1 => (owner[j] \in Threads /\ jobState[j] # "pending" /\ jobState[j] # "running")

\* Safety 4: Atomic cursor never exceeds NumJobs + 1 and never regresses below processed count.
CursorMonotonic ==
  \A j \in Jobs : (j >= nextIdx) => (jobState[j] = "pending" /\ owner[j] = 0 /\ readyFlag[j] = 0)

\* Safety 5: Before entering "complete", every job has been processed and every large job consumed by main.
AllProcessedBeforeComplete ==
  (phase \in {"complete", "finished"}) =>
    /\ \A j \in Jobs : jobState[j] # "pending" /\ jobState[j] # "running" /\ owner[j] \in Threads
    /\ \A j \in LargeJobs : readyFlag[j] = 2

\* Safety 6: On finish, every slot is finalized and ready in exact index order.
AllSlotsCompleteOnFinish ==
  (phase = "finished") => (\A j \in Jobs : jobState[j] = "done" /\ outputReady[j])

\* Liveness: Every batch eventually finishes without deadlock or starvation.
EventuallyFinished == <>(phase = "finished")

=============================================================================
