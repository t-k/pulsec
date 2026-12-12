/- Primitive fragment only. The model represents never by zero and excludes any, unknown and object types. -/
namespace Shape

abbrev Mask := BitVec 3
abbrev Atom := Fin 3

def number : Atom := 0
def string : Atom := 1
def boolean : Atom := 2

def contains (m : Mask) (a : Atom) : Bool := m[a.val]
def assignable (src dst : Mask) : Bool := (src &&& dst) == src
def union (x y : Mask) : Mask := x ||| y
def intersection (x y : Mask) : Mask := x &&& y
def exclude (src test : Mask) : Mask := src &&& (~~~test)

theorem layout : ∀ a : Atom,
    (contains 1 a ↔ a = number) ∧ (contains 2 a ↔ a = string) ∧ (contains 4 a ↔ a = boolean) := by
  decide

theorem assignment (src dst : Mask) :
    assignable src dst ↔ ∀ a, contains src a → contains dst a := by
  simp only [assignable, beq_iff_eq]
  constructor
  · intro eq a
    have h := congrArg (fun m : Mask => contains m a) eq
    simpa only [contains, BitVec.getElem_and, Bool.and_eq_left_iff_imp] using h
  · intro sub
    apply BitVec.eq_of_getElem_eq
    intro i hi
    rw [BitVec.getElem_and, Bool.and_eq_left_iff_imp]
    exact sub ⟨i, hi⟩

theorem union_spec (x y : Mask) (a : Atom) :
    contains (union x y) a ↔ contains x a ∨ contains y a := by
  simp [contains, union]

theorem intersection_spec (x y : Mask) (a : Atom) :
    contains (intersection x y) a ↔ contains x a ∧ contains y a := by
  simp [contains, intersection]

theorem exclude_spec (src test : Mask) (a : Atom) :
    contains (exclude src test) a ↔ contains src a ∧ ¬contains test a := by
  simp [contains, exclude]

/-- The two typeof branches partition the incoming type, including empty branches. -/
theorem narrowing (src test : Mask) :
    union (intersection src test) (exclude src test) = src ∧
    intersection (intersection src test) (exclude src test) = 0 := by
  constructor <;> apply BitVec.eq_of_getElem_eq <;> intro i hi <;>
    cases hx : src[i] <;> cases hy : test[i] <;> simp [union, intersection, exclude, hx, hy]

/-- Branches can mention the instantiated type parameter. -/
def branch (src test : Mask) (yes no : Atom → Mask) (a : Atom) : Mask :=
  if contains src a then (if contains test a then yes a else no a) else 0

def distribute (src test : Mask) (yes no : Atom → Mask) : Mask :=
  let atAtom := branch src test yes no
  union (atAtom number) (union (atAtom string) (atAtom boolean))

theorem branch_spec (src test : Mask) (yes no : Atom → Mask) (a b : Atom) :
    contains (branch src test yes no a) b ↔
    contains src a ∧ contains (if contains test a then yes a else no a) b := by
  cases h : contains src a <;> simp [branch, h]
  simp [contains]

/-- A result atom occurs exactly when some input constituent produces it. -/
theorem distributive_conditional (src test : Mask) (yes no : Atom → Mask) (b : Atom) :
    contains (distribute src test yes no) b ↔
    ∃ a, contains src a ∧ contains (if contains test a then yes a else no a) b := by
  simp only [distribute, union_spec, branch_spec]
  constructor
  · rintro (h | h | h)
    · exact ⟨number, h⟩
    · exact ⟨string, h⟩
    · exact ⟨boolean, h⟩
  · rintro ⟨a, h⟩
    have cases3 : ∀ i : Atom, i = number ∨ i = string ∨ i = boolean := by decide
    rcases cases3 a with rfl | rfl | rfl
    · exact .inl h
    · exact .inr (.inl h)
    · exact .inr (.inr h)

/-- The two mask tests used by the Go implementation for constant branches. -/
def selectMasks (src test yes no : Mask) : Mask :=
  union (if intersection src test != 0 then yes else 0)
        (if exclude src test != 0 then no else 0)

private theorem nonemptyMask : ∀ m : Mask, m ≠ 0 ↔ ∃ a, contains m a := by
  decide

theorem selectMasks_spec (src test yes no : Mask) :
    selectMasks src test yes no = distribute src test (fun _ => yes) (fun _ => no) := by
  apply BitVec.eq_of_getElem_eq
  intro i hi
  let b : Atom := ⟨i, hi⟩
  change contains _ b = contains _ b
  apply Bool.eq_iff_iff.mpr
  rw [distributive_conditional, selectMasks, union_spec]
  have pos : intersection src test ≠ 0 ↔ ∃ a, contains src a ∧ contains test a := by
    simp only [nonemptyMask, intersection_spec]
  have neg : exclude src test ≠ 0 ↔ ∃ a, contains src a ∧ ¬ contains test a := by
    simp only [nonemptyMask, exclude_spec]
  have zero : ¬ contains 0 b := by simp [contains]
  constructor
  · rintro (h | h)
    · split at h
      · rename_i present
        obtain ⟨a, ha, ht⟩ := pos.mp (by simpa using present)
        exact ⟨a, ha, by simpa [ht] using h⟩
      · exact (zero h).elim
    · split at h
      · rename_i present
        obtain ⟨a, ha, ht⟩ := neg.mp (by simpa using present)
        exact ⟨a, ha, by simpa [ht] using h⟩
      · exact (zero h).elim
  · rintro ⟨a, ha, h⟩
    by_cases ht : contains test a
    · left
      have hn := pos.mpr ⟨a, ha, ht⟩
      rw [ite_eq_left (bne_iff_ne.mpr hn)]
      simpa [ht] using h
    · right
      have hn := neg.mpr ⟨a, ha, ht⟩
      rw [ite_eq_left (bne_iff_ne.mpr hn)]
      simpa [ht] using h

/-- One recursive step removes exactly one array layer and consumes one unit
of fuel. The model's leaf is a primitive mask. -/
def peel : Nat → Nat → Mask → Option Mask
  | _, 0, m => some m
  | 0, _ + 1, _ => none
  | fuel + 1, depth + 1, m => peel fuel depth m

theorem peel_spec (fuel depth : Nat) (m : Mask) :
    peel fuel depth m = if depth ≤ fuel then some m else none := by
  induction depth generalizing fuel with
  | zero => simp [peel]
  | succ d ih =>
    cases fuel with
    | zero => simp [peel]
    | succ f => simpa [peel] using ih f

/-- Mapping the value of every present key preserves the key set. -/
theorem mapped_domain {Key Value Result : Type} (lookup : Key → Option Value)
    (transform : Key → Value → Result) (key : Key) :
    ((lookup key).map (transform key)).isSome = (lookup key).isSome := by
  cases lookup key <;> rfl

end Shape

namespace Symbolic

/-- A missing exit contributes no constraints. Results require a concrete exit. -/
def guarantees (xs : List (Option Bool)) : Bool :=
  (xs.any Option.isSome) && xs.all (fun x => x.getD true)

theorem guaranteed_on_every_exit (xs : List (Option Bool)) :
    guarantees xs = true ↔
      (∃ b, some b ∈ xs) ∧ (∀ b, some b ∈ xs → b = true) := by
  unfold guarantees
  rw [Bool.and_eq_true, List.any_eq_true, List.all_eq_true]
  constructor
  · rintro ⟨⟨x, hx, present⟩, hall⟩
    cases x with
    | none => contradiction
    | some b => exact ⟨⟨b, hx⟩, fun y hy => hall (some y) hy⟩
  · rintro ⟨⟨b, hb⟩, hall⟩
    refine ⟨⟨some b, hb, rfl⟩, ?_⟩
    intro x h
    cases x with
    | none => rfl
    | some y => exact hall y h

end Symbolic

namespace Symbolic

/-- Pointwise distribution over union members. A matching member contributes the replacement set. -/
def distribute {α : Type} (input test replacement : α → Prop) (y : α) : Prop :=
  (∃ x, input x ∧ test x ∧ replacement y) ∨ (input y ∧ ¬ test y)

theorem distribution_bound {α : Type} (input test replacement bound : α → Prop)
    (source : ∀ x, input x → bound x ∨ test x)
    (branch : ∀ x, replacement x → bound x) :
    ∀ y, distribute input test replacement y → bound y := by
  intro y hy
  rcases hy with ⟨_, _, _, member⟩ | ⟨member, miss⟩
  · exact branch y member
  · exact (source y member).resolve_right miss

/-- A common upper bound alone does not justify returning the input under a different conditional type. -/
example : ¬ (∀ y : Bool, distribute (fun _ => True) (fun _ => True) (· = true) y →
    distribute (fun _ => True) (fun _ => True) (· = false) y) := by
  intro h
  have bad := h true (Or.inl ⟨true, trivial, trivial, rfl⟩)
  simp [distribute] at bad

end Symbolic

namespace Symbolic

/-- A nonempty chain of alias references that must resolve before a branch can be deferred. -/
inductive EagerPath {α : Type} (edge : α → α → Prop) : α → α → Prop where
  | single {a b} : edge a b → EagerPath edge a b
  | step {a b c} : edge a b → EagerPath edge b c → EagerPath edge a c

/-- Given a descending rank on eager references, any recursive cycle must cross a deferred edge. -/
theorem no_eager_cycle {α : Type} (edge : α → α → Prop) (rank : α → Nat)
    (decreases : ∀ a b, edge a b → rank b < rank a) (root : α) :
    ¬ EagerPath edge root root := by
  have descend : ∀ {a b}, EagerPath edge a b → rank b < rank a := by
    intro a b path
    induction path with
    | single h => exact decreases _ _ h
    | step h _ ih => exact Nat.lt_trans ih (decreases _ _ h)
  intro loop
  exact Nat.lt_irrefl _ (descend loop)

end Symbolic
