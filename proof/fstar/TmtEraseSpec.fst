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
