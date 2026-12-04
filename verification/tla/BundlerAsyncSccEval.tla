------------------------- MODULE BundlerAsyncSccEval -------------------------
(*
 * Formal TLA+ model of @pulsec/bundler's ECMA-262 §16.2.1.5.3 InnerModuleEvaluation +
 * ExecuteAsyncModule + AsyncModuleExecutionFulfilled (GatherAvailableAncestors +
 * AsyncEvaluationOrder sort) + AsyncModuleExecutionRejected state machine.
 *
 * Models the 5-module cyclic async SCC with diamond + sibling resume order:
 *   A -> [B, E, D]
 *   B -> [C]
 *   E -> [C]
 *   D -> [B]
 *   C -> [A]   (ONLY C has Top-Level Await)
 *
 * Transitions are driven by pending counts, async evaluation order (`ord`),
 * and optional failure in B (testing both normal completion `C, B, E, D, A`
 * AND failure isolation where B throws while independent sibling E still runs!).
 *)
EXTENDS Naturals, Sequences

CONSTANTS Mods

VARIABLES
  state,        \* [Mods -> {"unvisited", "evaluating_async", "evaluated", "rejected"}]
  pending,      \* [Mods -> 0..3]
  ord,          \* [Mods -> 0..5] AsyncEvaluationOrder assigned during DFS
  eval_count,   \* [Mods -> 0..2] (checked <= 1 by AtMostOnce!)
  eval_order,   \* Seq(Mods)
  b_throws,     \* BOOLEAN: nondeterministically models normal run vs B throwing
  e_hangs,      \* BOOLEAN: nondeterministically models E hanging forever on unresolved Promise
  root_settled  \* BOOLEAN: whether root A's TopLevelCapability has settled

vars == <<state, pending, ord, eval_count, eval_order, b_throws, e_hangs, root_settled>>

TypeOK ==
  /\ state \in [Mods -> {"unvisited", "evaluating_async", "evaluated", "rejected"}]
  /\ pending \in [Mods -> 0..3]
  /\ ord \in [Mods -> 0..5]
  /\ eval_count \in [Mods -> 0..2]
  /\ Len(eval_order) <= 5
  /\ b_throws \in BOOLEAN
  /\ e_hangs \in BOOLEAN
  /\ root_settled \in BOOLEAN

AtMostOnce ==
  \A m \in Mods : eval_count[m] <= 1

ExactResumeOrder ==
  /\ (~b_throws /\ ~e_hangs /\ \A m \in Mods : state[m] = "evaluated") =>
       eval_order = <<"C", "B", "E", "D", "A">> /\ root_settled
  /\ (b_throws /\ root_settled) =>
       /\ state["B"] = "rejected"
       /\ state["D"] = "rejected"
       /\ state["A"] = "rejected"
  /\ (b_throws /\ ~e_hangs /\ \A m \in Mods : state[m] \in {"evaluated", "rejected"}) =>
       /\ state["E"] = "evaluated"
       /\ eval_order = <<"C", "E">>

Init ==
  /\ state = [m \in Mods |-> "evaluating_async"]
  /\ pending = [m \in Mods |-> CASE m = "C" -> 0 [] m = "B" -> 1 [] m = "E" -> 1 [] m = "D" -> 1 [] m = "A" -> 3]
  /\ ord = [m \in Mods |-> CASE m = "C" -> 1 [] m = "B" -> 2 [] m = "E" -> 3 [] m = "D" -> 4 [] m = "A" -> 5]
  /\ eval_count = [m \in Mods |-> 0]
  /\ eval_order = <<>>
  /\ b_throws \in {FALSE, TRUE}
  /\ e_hangs \in {FALSE, TRUE}
  /\ (e_hangs => b_throws) \* test hanging sibling E specifically on the B-throws rejection path
  /\ root_settled = FALSE

\* Step 1: C's TLA finishes -> decrements pending[B] and pending[E] to 0 (ready set = {B, E}; models both intra-SCC and cross-SCC!)
FulfillC ==
  /\ state["C"] = "evaluating_async"
  /\ pending["C"] = 0
  /\ state' = [state EXCEPT !["C"] = "evaluated"]
  /\ pending' = [pending EXCEPT !["B"] = pending["B"] - 1, !["E"] = pending["E"] - 1]
  /\ eval_count' = [eval_count EXCEPT !["C"] = eval_count["C"] + 1]
  /\ eval_order' = Append(eval_order, "C")
  /\ UNCHANGED <<ord, b_throws, e_hangs, root_settled>>

\* Step 2: Execute minimum-ord ready module (B has ord=2 < E's ord=3)
ExecReadyB_Ok ==
  /\ ~b_throws
  /\ state["B"] = "evaluating_async"
  /\ pending["B"] = 0
  /\ \A x \in Mods : (state[x] = "evaluating_async" /\ pending[x] = 0) => ord["B"] <= ord[x]
  /\ state' = [state EXCEPT !["B"] = "evaluated"]
  /\ pending' = [pending EXCEPT !["D"] = pending["D"] - 1, !["A"] = pending["A"] - 1]
  /\ eval_count' = [eval_count EXCEPT !["B"] = eval_count["B"] + 1]
  /\ eval_order' = Append(eval_order, "B")
  /\ UNCHANGED <<ord, b_throws, e_hangs, root_settled>>

\* Step 2 (alt): B throws -> rejects B and dependent ancestors D, A IMMEDIATELY (settling root A even if E hangs!)
ExecReadyB_Throw ==
  /\ b_throws
  /\ state["B"] = "evaluating_async"
  /\ pending["B"] = 0
  /\ \A x \in Mods : (state[x] = "evaluating_async" /\ pending[x] = 0) => ord["B"] <= ord[x]
  /\ state' = [state EXCEPT !["B"] = "rejected", !["D"] = "rejected", !["A"] = "rejected"]
  /\ eval_count' = [eval_count EXCEPT !["B"] = eval_count["B"] + 1]
  /\ root_settled' = TRUE
  /\ UNCHANGED <<pending, ord, eval_order, b_throws, e_hangs>>

\* Step 3: Execute E (ord=3 < D's ord=4, so E ALWAYS runs before D; skipped if e_hangs = TRUE!)
ExecReadyE ==
  /\ ~e_hangs
  /\ state["E"] = "evaluating_async"
  /\ pending["E"] = 0
  /\ \A x \in Mods : (state[x] = "evaluating_async" /\ pending[x] = 0) => ord["E"] <= ord[x]
  /\ state' = [state EXCEPT !["E"] = "evaluated"]
  /\ pending' = [pending EXCEPT !["A"] = IF pending["A"] > 0 THEN pending["A"] - 1 ELSE 0]
  /\ eval_count' = [eval_count EXCEPT !["E"] = eval_count["E"] + 1]
  /\ eval_order' = Append(eval_order, "E")
  /\ UNCHANGED <<ord, b_throws, e_hangs, root_settled>>

\* Step 4: Execute D (ord=4)
ExecReadyD ==
  /\ state["D"] = "evaluating_async"
  /\ pending["D"] = 0
  /\ \A x \in Mods : (state[x] = "evaluating_async" /\ pending[x] = 0) => ord["D"] <= ord[x]
  /\ state' = [state EXCEPT !["D"] = "evaluated"]
  /\ pending' = [pending EXCEPT !["A"] = pending["A"] - 1]
  /\ eval_count' = [eval_count EXCEPT !["D"] = eval_count["D"] + 1]
  /\ eval_order' = Append(eval_order, "D")
  /\ UNCHANGED <<ord, b_throws, e_hangs, root_settled>>

\* Step 5: Execute A (ord=5) once all 3 async deps (B, E, D) have completed
ExecReadyA ==
  /\ state["A"] = "evaluating_async"
  /\ pending["A"] = 0
  /\ \A x \in Mods : (state[x] = "evaluating_async" /\ pending[x] = 0) => ord["A"] <= ord[x]
  /\ state' = [state EXCEPT !["A"] = "evaluated"]
  /\ eval_count' = [eval_count EXCEPT !["A"] = eval_count["A"] + 1]
  /\ eval_order' = Append(eval_order, "A")
  /\ root_settled' = TRUE
  /\ UNCHANGED <<pending, ord, b_throws, e_hangs>>

Done ==
  /\ root_settled
  /\ (~e_hangs => \A m \in Mods : state[m] \in {"evaluated", "rejected"})
  /\ UNCHANGED vars

Next ==
  \/ FulfillC
  \/ ExecReadyB_Ok
  \/ ExecReadyB_Throw
  \/ ExecReadyE
  \/ ExecReadyD
  \/ ExecReadyA
  \/ Done

Spec == Init /\ [][Next]_vars /\ WF_vars(FulfillC \/ ExecReadyB_Ok \/ ExecReadyB_Throw \/ ExecReadyE \/ ExecReadyD \/ ExecReadyA)

EventualCompletion == <> (root_settled /\ (~e_hangs => \A m \in Mods : state[m] \in {"evaluated", "rejected"}))
=============================================================================
