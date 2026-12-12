/- Deterministic, terminating checks may choose their next probe from the previous answer. -/
namespace CheckSnapshot

universe u v w

inductive Plan (Query : Type u) (Answer : Query → Type v) (Result : Type w) where
  | done (result : Result)
  | ask (q : Query) (next : Answer q → Plan Query Answer Result)

variable {Query : Type u} {Answer : Query → Type v} {Result : Type w}

def run (read : (q : Query) → Answer q) :
    Plan Query Answer Result → Result × List Query
  | .done result => (result, [])
  | .ask q next =>
    let rest := run read (next (read q))
    (rest.1, q :: rest.2)

/-- Agreement is required only on the old trace. It also forces the new trace to match. -/
theorem replay (old fresh : (q : Query) → Answer q) (plan : Plan Query Answer Result)
    (agree : ∀ q ∈ (run old plan).2, old q = fresh q) :
    run old plan = run fresh plan := by
  induction plan with
  | done => rfl
  | ask q next ih =>
    have answer : old q = fresh q := agree q (by simp [run])
    have tail := ih (old q) (by
      intro r hr
      exact agree r (by simp [run, hr]))
    simp only [run, ← answer, tail]

/-- Every non-probed input to the check, including its mode and rule version, belongs in Key. -/
theorem hit {Key : Type} (choose : Key → Plan Query Answer Result)
    (old fresh : (q : Query) → Answer q) (stored current : Key)
    (sameKey : stored = current)
    (agree : ∀ q ∈ (run old (choose stored)).2, old q = fresh q) :
    (run old (choose stored)).1 = (run fresh (choose current)).1 := by
  subst current
  exact congrArg Prod.fst (replay old fresh (choose stored) agree)

end CheckSnapshot
