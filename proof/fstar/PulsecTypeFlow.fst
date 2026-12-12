module PulsecTypeFlow
#lang-pulse

open Pulse.Lib.Pervasives
module S = PulsecTypeSets
module U = FStar.UInt

// A branch that exits supplies no type at the next statement. Zero encodes
// the empty set (never). A caller must track unsupported types separately.
fn join_reachable (incoming test:S.mask) (yes_continues no_continues:bool)
  requires emp
  returns joined:S.mask
  ensures pure (forall (i:S.atom). S.member joined i ==
    (S.member incoming i && (if S.member test i then yes_continues else no_continues)))
{
  let yes = if yes_continues then S.intersect incoming test else 0uL;
  let no = if no_continues then S.exclude incoming test else 0uL;
  let joined = S.join yes no;
  FStar.Classical.forall_intro (fun (i:S.atom) -> U.zero_nth_lemma #64 i);
  joined
}
