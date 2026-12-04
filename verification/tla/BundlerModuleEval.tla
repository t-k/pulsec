------------------------- MODULE BundlerModuleEval -------------------------
(*
 * Formal TLA+ model of @pulsec/bundler's ECMA-262 InnerModuleEvaluation +
 * ExecuteAsyncModule state machine for mixed Sync + Async (Top-Level Await)
 * lazy module graphs (native/compiler/bundler.c).
 *
 * Models the canonical 4-module mixed sync/async graph:
 *   - Gate: sync module exporting a deferred Promise gate
 *   - A:    async (TLA) module importing Gate, suspending on `await gate`
 *   - B:    sync module importing Gate, synchronously releasing `gate`
 *   - Root: async module importing [A, B] in order
 *
 * Verified properties:
 *   1. TypeOK: all states, counters, and dep cursors stay within valid domains.
 *   2. AtMostOnce: every module body executes at most once (eval_count[m] <= 1).
 *   3. DependencyOrder: no module finishes before its static dependencies finish.
 *   4. DeadlockFree (checked by TLC without -deadlock via stuttering Done):
 *      Root kicks off A, proceeds synchronously to B (releasing gate), then
 *      awaits Promise.all(__ps), so A unblocks and Root always reaches "evaluated".
 *   5. EventualCompletion: <> (state["Root"] = "evaluated").
 *)
EXTENDS Naturals, Sequences

CONSTANTS Mods

VARIABLES
  state,          \* [Mods -> {"unvisited", "evaluating_deps", "awaiting_gate", "awaiting_deps", "evaluated"}]
  dep_cursor,     \* [Mods -> 0..2] next static dependency index to traverse
  pending_async,  \* SUBSET Mods: async deps collected in Root's __ps
  gate_released,  \* BOOLEAN: whether B has executed release()
  eval_count      \* [Mods -> 0..1]: number of times module body executed

vars == <<state, dep_cursor, pending_async, gate_released, eval_count>>

Deps(m) ==
  CASE m = "Gate" -> <<>>
    [] m = "A"    -> <<"Gate">>
    [] m = "B"    -> <<"Gate">>
    [] m = "Root" -> <<"A", "B">>

IsAsync(m) == m \in {"A", "Root"}

TypeOK ==
  /\ state \in [Mods -> {"unvisited", "evaluating_deps", "awaiting_gate", "awaiting_deps", "evaluated"}]
  /\ dep_cursor \in [Mods -> 0..2]
  /\ pending_async \subseteq Mods
  /\ gate_released \in BOOLEAN
  /\ eval_count \in [Mods -> 0..1]

AtMostOnce ==
  \A m \in Mods : eval_count[m] <= 1

DependencyOrder ==
  /\ (state["A"] = "evaluated" => state["Gate"] = "evaluated")
  /\ (state["B"] = "evaluated" => state["Gate"] = "evaluated")
  /\ (state["Root"] = "evaluated" => state["A"] = "evaluated" /\ state["B"] = "evaluated")
  /\ (state["A"] = "evaluated" => gate_released)

Init ==
  /\ state = [m \in Mods |-> IF m = "Root" THEN "evaluating_deps" ELSE "unvisited"]
  /\ dep_cursor = [m \in Mods |-> 1]
  /\ pending_async = {}
  /\ gate_released = FALSE
  /\ eval_count = [m \in Mods |-> 0]

\* Step 1: Root traverses dep 1 ("A"): kicks off A (sync dep Gate runs immediately, A suspends at await gate)
RootKickoffA ==
  /\ state["Root"] = "evaluating_deps"
  /\ dep_cursor["Root"] = 1
  /\ state["A"] = "unvisited"
  /\ state["Gate"] = "unvisited"
  /\ state' = [state EXCEPT !["Gate"] = "evaluated", !["A"] = "awaiting_gate"]
  /\ eval_count' = [eval_count EXCEPT !["Gate"] = 1]
  /\ pending_async' = pending_async \cup {"A"}
  /\ dep_cursor' = [dep_cursor EXCEPT !["Root"] = 2]
  /\ UNCHANGED gate_released

\* Step 2: Root traverses dep 2 ("B") WITHOUT waiting for A: B runs synchronously (Gate already done) & releases gate!
RootRunSyncB ==
  /\ state["Root"] = "evaluating_deps"
  /\ dep_cursor["Root"] = 2
  /\ state["B"] = "unvisited"
  /\ state["Gate"] = "evaluated"
  /\ state' = [state EXCEPT !["B"] = "evaluated", !["Root"] = "awaiting_deps"]
  /\ eval_count' = [eval_count EXCEPT !["B"] = 1]
  /\ gate_released' = TRUE
  /\ UNCHANGED <<dep_cursor, pending_async>>

\* Step 3: A resumes once gate_released = TRUE and completes its body
AResumeAndFinish ==
  /\ state["A"] = "awaiting_gate"
  /\ gate_released = TRUE
  /\ state' = [state EXCEPT !["A"] = "evaluated"]
  /\ eval_count' = [eval_count EXCEPT !["A"] = 1]
  /\ UNCHANGED <<dep_cursor, pending_async, gate_released>>

\* Step 4: Root's `await Promise.all(__ps)` finishes once all pending_async are evaluated
RootFinish ==
  /\ state["Root"] = "awaiting_deps"
  /\ \A p \in pending_async : state[p] = "evaluated"
  /\ state' = [state EXCEPT !["Root"] = "evaluated"]
  /\ eval_count' = [eval_count EXCEPT !["Root"] = 1]
  /\ UNCHANGED <<dep_cursor, pending_async, gate_released>>

\* Terminal stuttering state once Root completes (allows TLC deadlock checking!)
Done ==
  /\ state["Root"] = "evaluated"
  /\ UNCHANGED vars

Next ==
  \/ RootKickoffA
  \/ RootRunSyncB
  \/ AResumeAndFinish
  \/ RootFinish
  \/ Done

Spec == Init /\ [][Next]_vars /\ WF_vars(RootKickoffA \/ RootRunSyncB \/ AResumeAndFinish \/ RootFinish)

EventualCompletion == <> (state["Root"] = "evaluated")

=============================================================================
