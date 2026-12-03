module TmtEraseSpec

module U8 = FStar.UInt8
module U32 = FStar.UInt32
module Seq = FStar.Seq

let max_source_size : nat = 1048576

let is_ascii_byte (b:U8.t) : bool = U8.lt b 128uy

let is_line_break (b:U8.t) : bool = b = 10uy || b = 13uy

let in_span (i first last:nat) : bool = first <= i && i < last

let in_three_spans (i b0 b1 p0 p1 r0 r1:nat) : bool =
  in_span i b0 b1 || in_span i p0 p1 || in_span i r0 r1

let expected_erased_byte (s:U8.t) (erased:bool) : U8.t =
  if erased && not (is_line_break s) then 32uy else s

let valid_erasure_byte (src out:Seq.seq U8.t) (b0 b1 p0 p1 r0 r1 i:nat) : prop =
  i < Seq.length src /\
  i < Seq.length out /\
  is_ascii_byte (Seq.index src i) /\
  Seq.index out i == expected_erased_byte (Seq.index src i) (in_three_spans i b0 b1 p0 p1 r0 r1)

let valid_erasure_slice (src out:Seq.seq U8.t) (first last b0 b1 p0 p1 r0 r1:nat) : prop =
  Seq.length src == Seq.length out /\
  first <= last /\
  last <= Seq.length src /\
  (forall (i:nat). first <= i /\ i < last ==> valid_erasure_byte src out b0 b1 p0 p1 r0 r1 i)

let extend_valid_erasure_slice
  (src out:Seq.seq U8.t) (first at last b0 b1 p0 p1 r0 r1:nat)
  : Lemma
    (requires
      first <= at /\ at < last /\ last <= Seq.length src /\
      valid_erasure_slice src out first at b0 b1 p0 p1 r0 r1 /\
      valid_erasure_byte src out b0 b1 p0 p1 r0 r1 at)
    (ensures valid_erasure_slice src out first (at + 1) b0 b1 p0 p1 r0 r1)
  = ()

let invalid_byte_refutes_slice
  (src out:Seq.seq U8.t) (first at last b0 b1 p0 p1 r0 r1:nat)
  : Lemma
    (requires
      first <= at /\ at < last /\ last <= Seq.length src /\
      Seq.length src == Seq.length out /\
      ~(valid_erasure_byte src out b0 b1 p0 p1 r0 r1 at))
    (ensures ~(valid_erasure_slice src out first last b0 b1 p0 p1 r0 r1))
  = ()

let ascii_slice (src:Seq.seq U8.t) (first last:nat) : prop =
  first <= last /\
  last <= Seq.length src /\
  (forall (i:nat). first <= i /\ i < last ==> is_ascii_byte (Seq.index src i))

let extend_ascii_slice (src:Seq.seq U8.t) (first at last:nat)
  : Lemma
    (requires
      first <= at /\ at < last /\ last <= Seq.length src /\
      ascii_slice src first at /\
      is_ascii_byte (Seq.index src at))
    (ensures ascii_slice src first (at + 1))
  = ()

(*
 * Module-level byte-erasure partition specification:
 * [0, size) is non-empty ASCII (<= 1 MiB), length-preserving, and partitioned into >= 1
 * contiguous slices each satisfying valid_erasure_slice for three span bounds (verbatim
 * outside those spans, space-blanked inside while preserving LF/CR), followed by a verbatim
 * trailing slice [tail_start, size).
 * Note: At runtime, TmtPulseValidate populates the three span bounds from TmtPulseCompiler.read_plan;
 * lifting read_plan itself to a pure TypeScript grammar specification is a future proof milestone.
 *)
noeq type erasure_slice_record = {
  s_first: nat;
  s_last: nat;
  b0: nat; b1: nat;
  p0: nat; p1: nat;
  r0: nat; r1: nat
}

let rec valid_partition_rev (src out:Seq.seq U8.t) (at:nat) (slices:list erasure_slice_record) : prop =
  match slices with
  | [] -> at == 0 /\ Seq.length src == Seq.length out
  | hd :: tl ->
    hd.s_last == at /\
    hd.s_first < hd.s_last /\
    hd.s_last <= Seq.length src /\
    valid_erasure_slice src out hd.s_first hd.s_last hd.b0 hd.b1 hd.p0 hd.p1 hd.r0 hd.r1 /\
    valid_partition_rev src out hd.s_first tl

let valid_erased_prefix (src out:Seq.seq U8.t) (at:nat) : prop =
  Seq.length src == Seq.length out /\
  at <= Seq.length src /\
  (exists (slices:list erasure_slice_record).
    valid_partition_rev src out at slices /\
    (at > 0 ==> Cons? slices))

let valid_erased_module (src out:Seq.seq U8.t) : prop =
  Seq.length src > 0 /\
  Seq.length src <= max_source_size /\
  Seq.length src == Seq.length out /\
  ascii_slice src 0 (Seq.length src) /\
  (exists (tail_start:nat) (slices:list erasure_slice_record).
    tail_start <= Seq.length src /\
    Cons? slices /\
    valid_partition_rev src out tail_start slices /\
    valid_erasure_slice src out tail_start (Seq.length src) 0 0 0 0 0 0)

let init_erased_prefix (src out:Seq.seq U8.t)
  : Lemma
    (requires Seq.length src == Seq.length out)
    (ensures valid_erased_prefix src out 0)
  = assert (valid_partition_rev src out 0 [])

let slice_extends_erased_prefix
  (src out:Seq.seq U8.t) (first last b0 b1 p0 p1 r0 r1:nat)
  : Lemma
    (requires
      first < last /\ last <= Seq.length src /\
      valid_erased_prefix src out first /\
      valid_erasure_slice src out first last b0 b1 p0 p1 r0 r1)
    (ensures valid_erased_prefix src out last)
  = eliminate exists (slices:list erasure_slice_record).
      (valid_partition_rev src out first slices /\ (first > 0 ==> Cons? slices))
    with (
      let entry : erasure_slice_record = {
        s_first = first; s_last = last;
        b0 = b0; b1 = b1; p0 = p0; p1 = p1; r0 = r0; r1 = r1
      } in
      assert (valid_partition_rev src out last (entry :: slices))
    )

let finalize_erased_module
  (src out:Seq.seq U8.t) (tail_start:nat)
  : Lemma
    (requires
      Seq.length src > 0 /\
      Seq.length src <= max_source_size /\
      Seq.length src == Seq.length out /\
      ascii_slice src 0 (Seq.length src) /\
      tail_start > 0 /\
      tail_start <= Seq.length src /\
      valid_erased_prefix src out tail_start /\
      valid_erasure_slice src out tail_start (Seq.length src) 0 0 0 0 0 0)
    (ensures valid_erased_module src out)
  = eliminate exists (slices:list erasure_slice_record).
      (valid_partition_rev src out tail_start slices /\ (tail_start > 0 ==> Cons? slices))
    with (
      assert (Cons? slices);
      assert (valid_partition_rev src out tail_start slices)
    )
