----------------------- MODULE ForkPool -----------------------
(* v2.cのcheck_deferred。子は容量に限りのあるパイプへ結果を書き、親は組の番号順に読む。
   AcceptFailedをTRUEにすると、落ちた子を成功と数える壊れた変種になる。 *)
EXTENDS Naturals
CONSTANTS Batches, Jobs, Items, Capacity, AcceptFailed
VARIABLES started, done, child, sent, read, forking, verdict
vars == <<started, done, child, sent, read, forking, verdict>>
All == 1..Batches
Init == /\ started = 0 /\ done = 0 /\ forking = TRUE /\ verdict = "open"
        /\ child = [b \in All |-> "none"]
        /\ sent = [b \in All |-> 0] /\ read = [b \in All |-> 0]
CanFork == /\ verdict = "open" /\ forking
           /\ started < Batches /\ started - done < Jobs
Fork == /\ CanFork /\ started' = started + 1
        /\ child' = [child EXCEPT ![started + 1] = "run"]
        /\ UNCHANGED <<done, sent, read, forking, verdict>>
ForkFails == /\ CanFork /\ forking' = FALSE
             /\ UNCHANGED <<started, done, child, sent, read, verdict>>
Write(b) == /\ child[b] = "run" /\ sent[b] < Items /\ sent[b] - read[b] < Capacity
            /\ sent' = [sent EXCEPT ![b] = @ + 1]
            /\ UNCHANGED <<started, done, child, read, forking, verdict>>
Exit(b) == /\ child[b] = "run" /\ sent[b] = Items
           /\ child' = [child EXCEPT ![b] = "exited"]
           /\ UNCHANGED <<started, done, sent, read, forking, verdict>>
Crash(b) == /\ child[b] = "run"
            /\ child' = [child EXCEPT ![b] = "crashed"]
            /\ UNCHANGED <<started, done, sent, read, forking, verdict>>
Read == /\ verdict = "open" /\ done < started /\ read[done + 1] < sent[done + 1]
        /\ read' = [read EXCEPT ![done + 1] = @ + 1]
        /\ UNCHANGED <<started, done, child, sent, forking, verdict>>
Harvest == /\ verdict = "open" /\ done < started
           /\ child[done + 1] = "exited" /\ read[done + 1] = Items
           /\ done' = done + 1
           /\ UNCHANGED <<started, child, sent, read, forking, verdict>>
Fail == /\ verdict = "open" /\ done < started
        /\ child[done + 1] = "crashed" /\ read[done + 1] = sent[done + 1]
        /\ IF AcceptFailed
             THEN done' = done + 1 /\ UNCHANGED verdict
             ELSE verdict' = "failed" /\ UNCHANGED done
        /\ UNCHANGED <<started, child, sent, read, forking>>
(* forkしなかった残りは親が自分で検査する。 *)
Finish == /\ verdict = "open" /\ done = started /\ (~forking \/ started = Batches)
          /\ verdict' = "complete"
          /\ UNCHANGED <<started, done, child, sent, read, forking>>
Ended == verdict # "open" /\ UNCHANGED vars
Next == Fork \/ ForkFails \/ Read \/ Harvest \/ Fail \/ Finish \/ Ended
        \/ (\E b \in All : Write(b) \/ Exit(b) \/ Crash(b))
Sound == /\ started - done <= Jobs
         /\ \A b \in All : read[b] <= sent[b]
         /\ verdict = "complete" =>
              \A b \in 1..started : child[b] = "exited" /\ read[b] = Items
==============================================================
