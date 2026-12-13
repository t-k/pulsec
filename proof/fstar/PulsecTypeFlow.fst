module PulsecTypeFlow
#lang-pulse

open Pulse.Lib.Pervasives
open Pulse.Lib.Array
module S = PulsecTypeSets
module U = FStar.UInt
module U32 = FStar.UInt32
module Size = FStar.SizeT
module Seq = FStar.Seq
module C = FStar.Classical

// A branch that exits supplies no type at the next statement. Zero encodes
// the empty set (never). A caller must track unsupported types separately.
let reachable_mask (incoming test:S.mask) (yes_continues no_continues:bool)
  : joined:S.mask{forall (i:S.atom). S.member joined i ==
    (S.member incoming i && (if S.member test i then yes_continues else no_continues))} =
  let yes = if yes_continues then S.intersect incoming test else 0uL in
  let no = if no_continues then S.exclude incoming test else 0uL in
  let joined = S.join yes no in
  C.forall_intro (fun (i:S.atom) -> U.zero_nth_lemma #64 i);
  joined

fn join_reachable (incoming test:S.mask) (yes_continues no_continues:bool)
  requires emp
  returns joined:S.mask
  ensures pure (joined == reachable_mask incoming test yes_continues no_continues)
{
  reachable_mask incoming test yes_continues no_continues
}

let joined_prefix (inputs tests before after:Seq.seq S.mask) (y n:bool) (count:nat) : prop =
  Seq.length after == Seq.length before /\
  count <= Seq.length inputs /\ count <= Seq.length tests /\ count <= Seq.length before /\
  (forall (i:nat). i < Seq.length before ==>
    Seq.index after i ==
      (if i < count then reachable_mask (Seq.index inputs i) (Seq.index tests i) y n
       else Seq.index before i))

let extend_join (inputs tests before current:Seq.seq S.mask) (y n:bool)
  (i:nat{i < Seq.length inputs /\ i < Seq.length tests /\ i < Seq.length before})
  : Lemma
    (requires joined_prefix inputs tests before current y n i)
    (ensures joined_prefix inputs tests before
      (Seq.upd current i (reachable_mask (Seq.index inputs i) (Seq.index tests i) y n)) y n (i + 1)) =
  let out = reachable_mask (Seq.index inputs i) (Seq.index tests i) y n in
  Seq.lemma_len_upd i out current;
  C.forall_intro (fun (k:nat) ->
    if k < Seq.length before then
      if k = i then Seq.lemma_index_upd1 current i out
      else Seq.lemma_index_upd2 current i out k)

fn join_batch
  (input:array S.mask) (#pi:perm) (#inputs:FStar.Ghost.erased (Seq.seq S.mask))
  (guard:array S.mask) (#pg:perm) (#tests:FStar.Ghost.erased (Seq.seq S.mask))
  (out:array S.mask) (#before:FStar.Ghost.erased (Seq.seq S.mask))
  (count:U32.t{U32.v count <= Seq.length inputs /\ U32.v count <= Seq.length tests /\ U32.v count <= Seq.length before})
  (yes no:bool)
  requires pts_to input #pi inputs ** pts_to guard #pg tests ** pts_to out before
  ensures exists* after. pts_to input #pi inputs ** pts_to guard #pg tests ** pts_to out after **
    pure (joined_prefix inputs tests before after yes no (U32.v count))
{
  pts_to_len input #pi #inputs;
  pts_to_len guard #pg #tests;
  pts_to_len out;
  let mut index = 0ul;
  while (U32.lt !index count)
  invariant exists* (at:U32.t) current.
    pts_to index at ** pts_to input #pi inputs ** pts_to guard #pg tests ** pts_to out current **
    pure (U32.v at <= U32.v count /\ joined_prefix inputs tests before current yes no (U32.v at))
  decreases (U32.v count - U32.v !index)
  {
    let at = !index;
    let k = Size.uint32_to_sizet at;
    let src = input.(k);
    let test = guard.(k);
    let value = join_reachable src test yes no;
    with current. assert (pts_to out current);
    extend_join inputs tests before current yes no (U32.v at);
    out.(k) <- value;
    index := U32.add at 1ul;
  };
  ()
}

// Nullish coalescing (lhs ?? fallback): strip nullish bits and union with
// fallback whenever lhs may be nullish; otherwise preserve lhs unchanged.
let coalesce_mask (lhs nullish fallback:S.mask)
  : r:S.mask{
      (S.disjoint lhs nullish ==> r == lhs) /\
      (not (S.disjoint lhs nullish) ==>
        (forall (i:S.atom). S.member r i ==
          ((S.member lhs i && not (S.member nullish i)) || S.member fallback i)))} =
  if S.disjoint lhs nullish then lhs
  else S.join (S.exclude lhs nullish) fallback

fn coalesce_nullish (lhs nullish fallback:S.mask)
  requires emp
  returns r:S.mask
  ensures pure (r == coalesce_mask lhs nullish fallback)
{
  coalesce_mask lhs nullish fallback
}

// Post-branch environment join for two independently narrowed environments.
let env_join_slot (then_m else_m:S.mask) (then_ok else_ok:bool)
  : r:S.mask{forall (i:S.atom). S.member r i ==
      ((then_ok && S.member then_m i) || (else_ok && S.member else_m i))} =
  let t = if then_ok then then_m else 0uL in
  let e = if else_ok then else_m else 0uL in
  let r = S.join t e in
  C.forall_intro (fun (i:S.atom) -> U.zero_nth_lemma #64 i);
  r

let env_joined_prefix (thens elses before after:Seq.seq S.mask) (t e:bool) (count:nat) : prop =
  Seq.length after == Seq.length before /\
  count <= Seq.length thens /\ count <= Seq.length elses /\ count <= Seq.length before /\
  (forall (i:nat). i < Seq.length before ==>
    Seq.index after i ==
      (if i < count then env_join_slot (Seq.index thens i) (Seq.index elses i) t e
       else Seq.index before i))

let extend_env_join (thens elses before current:Seq.seq S.mask) (t e:bool)
  (i:nat{i < Seq.length thens /\ i < Seq.length elses /\ i < Seq.length before})
  : Lemma
    (requires env_joined_prefix thens elses before current t e i)
    (ensures env_joined_prefix thens elses before
      (Seq.upd current i (env_join_slot (Seq.index thens i) (Seq.index elses i) t e)) t e (i + 1)) =
  let out = env_join_slot (Seq.index thens i) (Seq.index elses i) t e in
  Seq.lemma_len_upd i out current;
  C.forall_intro (fun (k:nat) ->
    if k < Seq.length before then
      if k = i then Seq.lemma_index_upd1 current i out
      else Seq.lemma_index_upd2 current i out k)

fn join_env_batch
  (then_env:array S.mask) (#pt:perm) (#thens:FStar.Ghost.erased (Seq.seq S.mask))
  (else_env:array S.mask) (#pe:perm) (#elses:FStar.Ghost.erased (Seq.seq S.mask))
  (out:array S.mask) (#before:FStar.Ghost.erased (Seq.seq S.mask))
  (count:U32.t{U32.v count <= Seq.length thens /\ U32.v count <= Seq.length elses /\ U32.v count <= Seq.length before})
  (then_ok else_ok:bool)
  requires pts_to then_env #pt thens ** pts_to else_env #pe elses ** pts_to out before
  ensures exists* after. pts_to then_env #pt thens ** pts_to else_env #pe elses ** pts_to out after **
    pure (env_joined_prefix thens elses before after then_ok else_ok (U32.v count))
{
  pts_to_len then_env #pt #thens;
  pts_to_len else_env #pe #elses;
  pts_to_len out;
  let mut index = 0ul;
  while (U32.lt !index count)
  invariant exists* (at:U32.t) current.
    pts_to index at ** pts_to then_env #pt thens ** pts_to else_env #pe elses ** pts_to out current **
    pure (U32.v at <= U32.v count /\ env_joined_prefix thens elses before current then_ok else_ok (U32.v at))
  decreases (U32.v count - U32.v !index)
  {
    let at = !index;
    let k = Size.uint32_to_sizet at;
    let tm = then_env.(k);
    let em = else_env.(k);
    let value = env_join_slot tm em then_ok else_ok;
    with current. assert (pts_to out current);
    extend_env_join thens elses before current then_ok else_ok (U32.v at);
    out.(k) <- value;
    index := U32.add at 1ul;
  };
  ()
}

// Widen mutable variables captured by closures back to their declared upper bound.
let widen_slot (declared current:S.mask) (captured_mutable:bool)
  : r:S.mask{r == (if captured_mutable then declared else current)} =
  if captured_mutable then declared else current

let widened_prefix (decls currs:Seq.seq S.mask) (flags:Seq.seq FStar.UInt8.t) (before after:Seq.seq S.mask) (count:nat) : prop =
  Seq.length after == Seq.length before /\
  count <= Seq.length decls /\ count <= Seq.length currs /\ count <= Seq.length flags /\ count <= Seq.length before /\
  (forall (i:nat). i < Seq.length before ==>
    Seq.index after i ==
      (if i < count then widen_slot (Seq.index decls i) (Seq.index currs i) (Seq.index flags i <> 0uy)
       else Seq.index before i))

let extend_widen (decls currs:Seq.seq S.mask) (flags:Seq.seq FStar.UInt8.t) (before current:Seq.seq S.mask)
  (i:nat{i < Seq.length decls /\ i < Seq.length currs /\ i < Seq.length flags /\ i < Seq.length before})
  : Lemma
    (requires widened_prefix decls currs flags before current i)
    (ensures widened_prefix decls currs flags before
      (Seq.upd current i (widen_slot (Seq.index decls i) (Seq.index currs i) (Seq.index flags i <> 0uy))) (i + 1)) =
  let out = widen_slot (Seq.index decls i) (Seq.index currs i) (Seq.index flags i <> 0uy) in
  Seq.lemma_len_upd i out current;
  C.forall_intro (fun (k:nat) ->
    if k < Seq.length before then
      if k = i then Seq.lemma_index_upd1 current i out
      else Seq.lemma_index_upd2 current i out k)

fn widen_captured_batch
  (declared:array S.mask) (#pd:perm) (#decls:FStar.Ghost.erased (Seq.seq S.mask))
  (current:array S.mask) (#pc:perm) (#currs:FStar.Ghost.erased (Seq.seq S.mask))
  (captured:array FStar.UInt8.t) (#pf:perm) (#flags:FStar.Ghost.erased (Seq.seq FStar.UInt8.t))
  (out:array S.mask) (#before:FStar.Ghost.erased (Seq.seq S.mask))
  (count:U32.t{U32.v count <= Seq.length decls /\ U32.v count <= Seq.length currs /\ U32.v count <= Seq.length flags /\ U32.v count <= Seq.length before})
  requires pts_to declared #pd decls ** pts_to current #pc currs ** pts_to captured #pf flags ** pts_to out before
  ensures exists* after. pts_to declared #pd decls ** pts_to current #pc currs ** pts_to captured #pf flags ** pts_to out after **
    pure (widened_prefix decls currs flags before after (U32.v count))
{
  pts_to_len declared #pd #decls;
  pts_to_len current #pc #currs;
  pts_to_len captured #pf #flags;
  pts_to_len out;
  let mut index = 0ul;
  while (U32.lt !index count)
  invariant exists* (at:U32.t) cur.
    pts_to index at ** pts_to declared #pd decls ** pts_to current #pc currs ** pts_to captured #pf flags ** pts_to out cur **
    pure (U32.v at <= U32.v count /\ widened_prefix decls currs flags before cur (U32.v at))
  decreases (U32.v count - U32.v !index)
  {
    let at = !index;
    let k = Size.uint32_to_sizet at;
    let d = declared.(k);
    let c = current.(k);
    let f = captured.(k);
    let value = widen_slot d c (f <> 0uy);
    with cur. assert (pts_to out cur);
    extend_widen decls currs flags before cur (U32.v at);
    out.(k) <- value;
    index := U32.add at 1ul;
  };
  ()
}

// Distributive conditional evaluation over a 3-atom primitive union (bits 0, 1, 2).
let distribute_cond3_spec (src r0 r1 r2:S.mask) : S.mask =
  let m0 = if not (S.disjoint 1uL src) then r0 else 0uL in
  let m1 = if not (S.disjoint 2uL src) then r1 else 0uL in
  let m2 = if not (S.disjoint 4uL src) then r2 else 0uL in
  S.join (S.join m0 m1) m2

let disjoint_join (bit a b:S.mask)
  : Lemma (ensures S.disjoint bit (S.join a b) == (S.disjoint bit a && S.disjoint bit b)) = ()

let distribute_cond3_distributes (a b r0 r1 r2:S.mask)
  : Lemma (ensures distribute_cond3_spec (S.join a b) r0 r1 r2 ==
                   S.join (distribute_cond3_spec a r0 r1 r2) (distribute_cond3_spec b r0 r1 r2)) =
  disjoint_join 1uL a b;
  disjoint_join 2uL a b;
  disjoint_join 4uL a b;
  let lhs = distribute_cond3_spec (S.join a b) r0 r1 r2 in
  let rhs = S.join (distribute_cond3_spec a r0 r1 r2) (distribute_cond3_spec b r0 r1 r2) in
  C.forall_intro (fun (i:S.atom) ->
    U.zero_nth_lemma #64 i;
    assert (S.member lhs i = S.member rhs i));
  U.nth_lemma (FStar.UInt64.v lhs) (FStar.UInt64.v rhs)

fn distribute_cond3 (src r0 r1 r2:S.mask)
  requires emp
  returns r:S.mask
  ensures pure (r == distribute_cond3_spec src r0 r1 r2)
{
  distribute_cond3_spec src r0 r1 r2
}

// TypeScript CFA assignment check: target must be mutable and rhs must fit declared upper bound.
// A direct assignment narrows current flow to rhs; a closure write leaves outer flow unchanged.
let assign_flow_mask (declared current rhs:S.mask) (is_mutable is_closure_write:bool)
  : r:S.mask{r == (if is_mutable && S.fits rhs declared then (if is_closure_write then current else rhs) else 0uL)} =
  if is_mutable && S.fits rhs declared then
    if is_closure_write then current else rhs
  else 0uL

let assign_slot_valid (declared rhs:S.mask) (is_mutable:bool)
  : r:bool{r <==> (is_mutable && S.fits rhs declared)} =
  is_mutable && S.fits rhs declared

// Property access requires a non-empty (non-never) receiver subset of required_mask.
let member_access_ok (receiver required:S.mask)
  : r:bool{r <==> S.fits receiver required} =
  S.fits receiver required

// Argument/return assignability: when allow_never is true, never (0) is assignable to any target.
let arg_assignable (actual expected:S.mask) (allow_never:bool)
  : r:bool{r <==> (if allow_never then S.subset actual expected else S.fits actual expected)} =
  if allow_never then S.subset actual expected else S.fits actual expected

fn check_assign_flow (declared current rhs:S.mask) (is_mutable is_closure_write:bool)
  requires emp
  returns r:S.mask
  ensures pure (r == assign_flow_mask declared current rhs is_mutable is_closure_write)
{
  assign_flow_mask declared current rhs is_mutable is_closure_write
}

fn check_assign_valid (declared rhs:S.mask) (is_mutable:bool)
  requires emp
  returns r:bool
  ensures pure (r == assign_slot_valid declared rhs is_mutable)
{
  assign_slot_valid declared rhs is_mutable
}

fn check_member_access (receiver required:S.mask)
  requires emp
  returns r:bool
  ensures pure (r == member_access_ok receiver required)
{
  member_access_ok receiver required
}

fn check_arg_assignable (actual expected:S.mask) (allow_never:bool)
  requires emp
  returns r:bool
  ensures pure (r == arg_assignable actual expected allow_never)
{
  arg_assignable actual expected allow_never
}
