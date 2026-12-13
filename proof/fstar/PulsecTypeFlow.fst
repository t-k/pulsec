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
