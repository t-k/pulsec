/- Model the statement kinds seen by the native lint visitor in traversal order. -/
namespace LintRoots

inductive Kind where
  | expression
  | debugger
  | other

structure Visit where
  kind : Kind
  floating : Bool

def candidate (debug : Bool) : Visit → Bool
  | ⟨.expression, _⟩ => true
  | ⟨.debugger, _⟩ => debug
  | ⟨.other, _⟩ => false

def report (debug : Bool) : Visit → Bool
  | ⟨.expression, flagged⟩ => flagged
  | ⟨.debugger, _⟩ => debug
  | ⟨.other, _⟩ => false

theorem no_candidate (debug : Bool) (v : Visit)
    (h : candidate debug v = false) : report debug v = false := by
  cases v with
  | mk kind floating => cases kind <;> simp_all [candidate, report]

-- The floating flag is arbitrary, so the proof does not assume a type result.
theorem skip_program (debug : Bool) (roots : List (List Visit))
    (h : roots.any (fun nodes => nodes.any (candidate debug)) = false) :
    (roots.flatten.filter (report debug)) = [] := by
  apply List.filter_eq_nil_iff.mpr
  intro v hv
  obtain ⟨nodes, hn, hv⟩ := List.mem_flatten.mp hv
  simp only [List.any_eq_false] at h
  have hc : candidate debug v = false := by
    cases e : candidate debug v with
    | false => rfl
    | true => exact False.elim (h nodes hn (List.any_eq_true.mpr ⟨v, hv, e⟩))
  simp [no_candidate debug v hc]

end LintRoots
