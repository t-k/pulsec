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

let horizontal_space (b:U8.t) : bool = b = 32uy || b = 9uy

let all_spaces (src:Seq.seq U8.t) (first last:nat) : prop =
  first <= last /\
  last <= Seq.length src /\
  (forall (i:nat). first <= i /\ i < last ==> horizontal_space (Seq.index src i))

let extend_all_spaces (src:Seq.seq U8.t) (first at last:nat)
  : Lemma
    (requires
      first <= at /\ at < last /\ last <= Seq.length src /\
      all_spaces src first at /\
      horizontal_space (Seq.index src at))
    (ensures all_spaces src first (at + 1))
  = ()

(* Independent declarative specification of the primitive keywords and boolean literal types. *)
let eq3 (src:Seq.seq U8.t) (p:nat) (a b c:U8.t) : prop =
  p + 3 <= Seq.length src /\
  Seq.index src p == a /\ Seq.index src (p + 1) == b /\ Seq.index src (p + 2) == c

let eq4 (src:Seq.seq U8.t) (p:nat) (a b c d:U8.t) : prop =
  p + 4 <= Seq.length src /\
  Seq.index src p == a /\ Seq.index src (p + 1) == b /\
  Seq.index src (p + 2) == c /\ Seq.index src (p + 3) == d

let eq5 (src:Seq.seq U8.t) (p:nat) (a b c d e:U8.t) : prop =
  p + 5 <= Seq.length src /\
  Seq.index src p == a /\ Seq.index src (p + 1) == b /\ Seq.index src (p + 2) == c /\
  Seq.index src (p + 3) == d /\ Seq.index src (p + 4) == e

let eq6 (src:Seq.seq U8.t) (p:nat) (a b c d e f:U8.t) : prop =
  p + 6 <= Seq.length src /\
  Seq.index src p == a /\ Seq.index src (p + 1) == b /\ Seq.index src (p + 2) == c /\
  Seq.index src (p + 3) == d /\ Seq.index src (p + 4) == e /\ Seq.index src (p + 5) == f

let eq7 (src:Seq.seq U8.t) (p:nat) (a b c d e f g:U8.t) : prop =
  p + 7 <= Seq.length src /\
  Seq.index src p == a /\ Seq.index src (p + 1) == b /\ Seq.index src (p + 2) == c /\
  Seq.index src (p + 3) == d /\ Seq.index src (p + 4) == e /\ Seq.index src (p + 5) == f /\
  Seq.index src (p + 6) == g

let is_primitive_ts_type (src:Seq.seq U8.t) (p len:nat) : prop =
  p + len <= Seq.length src /\ (
    (len == 3 /\ eq3 src p 97uy 110uy 121uy) \/                              (* any *)
    (len == 4 /\ eq4 src p 118uy 111uy 105uy 100uy) \/                       (* void *)
    (len == 4 /\ eq4 src p 110uy 117uy 108uy 108uy) \/                       (* null *)
    (len == 4 /\ eq4 src p 116uy 114uy 117uy 101uy) \/                       (* true *)
    (len == 5 /\ eq5 src p 102uy 97uy 108uy 115uy 101uy) \/                 (* false *)
    (len == 5 /\ eq5 src p 110uy 101uy 118uy 101uy 114uy) \/                 (* never *)
    (len == 6 /\ eq6 src p 110uy 117uy 109uy 98uy 101uy 114uy) \/            (* number *)
    (len == 6 /\ eq6 src p 115uy 116uy 114uy 105uy 110uy 103uy) \/           (* string *)
    (len == 6 /\ eq6 src p 98uy 105uy 103uy 105uy 110uy 116uy) \/            (* bigint *)
    (len == 6 /\ eq6 src p 111uy 98uy 106uy 101uy 99uy 116uy) \/             (* object *)
    (len == 6 /\ eq6 src p 115uy 121uy 109uy 98uy 111uy 108uy) \/            (* symbol *)
    (len == 7 /\ eq7 src p 98uy 111uy 111uy 108uy 101uy 97uy 110uy) \/       (* boolean *)
    (len == 7 /\ eq7 src p 117uy 110uy 107uy 110uy 111uy 119uy 110uy))       (* unknown *)

let is_whitespace (b:U8.t) : bool =
  b = 32uy || b = 9uy || b = 10uy || b = 13uy

let is_ident_start (b:U8.t) : bool =
  (U8.gte b 65uy && U8.lte b 90uy) ||
  (U8.gte b 97uy && U8.lte b 122uy) ||
  b = 36uy || b = 95uy

let is_ident_part (b:U8.t) : bool =
  is_ident_start b || (U8.gte b 48uy && U8.lte b 57uy)

let is_ident_slice (src:Seq.seq U8.t) (first last:nat) : prop =
  first < last /\
  last <= Seq.length src /\
  is_ident_start (Seq.index src first) /\
  (forall (i:nat). first <= i /\ i < last ==> is_ident_part (Seq.index src i))

let extend_ident_slice (src:Seq.seq U8.t) (first at last:nat)
  : Lemma
    (requires
      first < at /\ at < last /\ last <= Seq.length src /\
      is_ident_slice src first at /\
      is_ident_part (Seq.index src at))
    (ensures is_ident_slice src first (at + 1))
  = ()

let is_trivia_unit (src:Seq.seq U8.t) (p q:nat) : prop =
  p < q /\ q <= Seq.length src /\ (
    (q == p + 1 /\ is_whitespace (Seq.index src p)) \/
    (p + 2 <= q /\ Seq.index src p == 47uy /\ Seq.index src (p + 1) == 47uy /\
     (forall (i:nat). p + 2 <= i /\ i < q ==> ~(is_line_break (Seq.index src i))) /\
     (q == Seq.length src \/ is_line_break (Seq.index src q))) \/
    (p + 4 <= q /\ Seq.index src p == 47uy /\ Seq.index src (p + 1) == 42uy /\
     Seq.index src (q - 2) == 42uy /\ Seq.index src (q - 1) == 47uy /\
     (forall (i:nat). p + 2 <= i /\ i + 1 < q - 1 ==> ~(Seq.index src i == 42uy /\ Seq.index src (i + 1) == 47uy)))
  )

let rec valid_trivia_chain (src:Seq.seq U8.t) (first last:nat) (units:list (nat & nat)) : prop =
  match units with
  | [] -> first == last /\ last <= Seq.length src
  | (u0, u1) :: tl ->
    u1 == last /\
    is_trivia_unit src u0 u1 /\
    valid_trivia_chain src first u0 tl

let valid_trivia (src:Seq.seq U8.t) (first last:nat) : prop =
  first <= last /\ last <= Seq.length src /\
  (exists (units:list (nat & nat)). valid_trivia_chain src first last units)

let init_trivia (src:Seq.seq U8.t) (at:nat)
  : Lemma
    (requires at <= Seq.length src)
    (ensures valid_trivia src at at)
  = assert (valid_trivia_chain src at at [])

let extend_trivia (src:Seq.seq U8.t) (first at next:nat)
  : Lemma
    (requires
      first <= at /\ at < next /\ next <= Seq.length src /\
      valid_trivia src first at /\
      is_trivia_unit src at next)
    (ensures valid_trivia src first next)
  = eliminate exists (units:list (nat & nat)). valid_trivia_chain src first at units
    with (
      assert (valid_trivia_chain src first next ((at, next) :: units))
    )

let no_line_break_slice (src:Seq.seq U8.t) (first last:nat) : prop =
  first <= last /\ last <= Seq.length src /\
  (forall (i:nat). first <= i /\ i < last ==> ~(is_line_break (Seq.index src i)))

let extend_no_line_break (src:Seq.seq U8.t) (first at last:nat)
  : Lemma
    (requires
      first <= at /\ at < last /\ last <= Seq.length src /\
      no_line_break_slice src first at /\
      ~(is_line_break (Seq.index src at)))
    (ensures no_line_break_slice src first (at + 1))
  = ()

let no_block_close_slice (src:Seq.seq U8.t) (first last:nat) : prop =
  first <= last /\ last <= Seq.length src /\
  (forall (i:nat). first <= i /\ i + 1 < last ==> ~(Seq.index src i == 42uy /\ Seq.index src (i + 1) == 47uy))

let extend_no_block_close (src:Seq.seq U8.t) (first at limit:nat)
  : Lemma
    (requires
      first <= at /\ at + 1 < limit /\ limit <= Seq.length src /\
      no_block_close_slice src first (at + 1) /\
      ~(Seq.index src at == 42uy /\ Seq.index src (at + 1) == 47uy))
    (ensures no_block_close_slice src first (at + 2))
  = ()

(*
 * Independent syntactic validity of an erased span [first, last) within declaration slice [s_first, s_last):
 * either empty (0, 0), or a TypeScript annotation `':' <horizontal-space>* <primitive-or-boolean-literal>`.
 * This mathematically excludes erasing arbitrary runtime expressions (e.g. `1 + 2` -> `    2`).
 *)
let valid_ts_type_annotation (src:Seq.seq U8.t) (s_first s_last first last:nat) : prop =
  (first == 0 /\ last == 0) \/
  (s_first <= first /\ first < last /\ last <= s_last /\ s_last <= Seq.length src /\
   Seq.index src first == 58uy /\
   (exists (type_start:nat).
     first + 1 <= type_start /\ type_start < last /\
     all_spaces src (first + 1) type_start /\
     is_primitive_ts_type src type_start (last - type_start)))

let valid_optional_annotation
  (src:Seq.seq U8.t) (s_first s_last after_prev next_pos a0 a1:nat) : prop =
  (a0 == 0 /\ a1 == 0 /\ after_prev == next_pos) \/
  (a0 < a1 /\
   valid_trivia src after_prev a0 /\
   valid_ts_type_annotation src s_first s_last a0 a1 /\
   a1 == next_pos)

let is_digit (b:U8.t) : bool = U8.gte b 48uy && U8.lte b 57uy

let is_number_slice (src:Seq.seq U8.t) (first last:nat) : prop =
  first < last /\ last <= Seq.length src /\
  (forall (i:nat). first <= i /\ i < last ==> is_digit (Seq.index src i)) /\
  (Seq.index src first == 48uy ==> last == first + 1)

let extend_number_slice (src:Seq.seq U8.t) (first at last:nat)
  : Lemma
    (requires
      first < at /\ at < last /\ last <= Seq.length src /\
      Seq.index src first <> 48uy /\
      is_number_slice src first at /\
      is_digit (Seq.index src at))
    (ensures is_number_slice src first (at + 1))
  = ()

let is_atom_slice (src:Seq.seq U8.t) (first last:nat) : prop =
  is_number_slice src first last \/
  is_ident_slice src first last

let is_cmp_op_slice (src:Seq.seq U8.t) (first last:nat) : prop =
  last <= Seq.length src /\ (
    (last == first + 1 /\ (Seq.index src first == 60uy \/ Seq.index src first == 62uy)) \/
    (last == first + 2 /\ (Seq.index src first == 60uy \/ Seq.index src first == 62uy) /\ Seq.index src (first + 1) == 61uy))

let valid_decl_tail (src:Seq.seq U8.t) (expr_end s_last:nat) : prop =
  expr_end <= s_last /\ s_last <= Seq.length src /\ (
    (s_last == Seq.length src /\ valid_trivia src expr_end s_last) \/
    (exists (semi:nat).
      valid_trivia src expr_end semi /\
      semi < s_last /\ Seq.index src semi == 59uy /\
      valid_trivia src (semi + 1) s_last))

let valid_decl_rhs (src:Seq.seq U8.t) (rhs_start s_last:nat) : prop =
  rhs_start <= s_last /\ s_last <= Seq.length src /\
  (exists (a0 a1:nat).
    valid_trivia src rhs_start a0 /\
    is_atom_slice src a0 a1 /\
    (
      valid_decl_tail src a1 s_last \/
      (exists (op0 op1 b0 b1:nat).
        valid_trivia src a1 op0 /\
        is_cmp_op_slice src op0 op1 /\
        valid_trivia src op1 b0 /\
        is_atom_slice src b0 b1 /\
        valid_decl_tail src b1 s_last)
    ))

let intro_decl_rhs_cmp
  (src:Seq.seq U8.t) (rhs_start s_last a0 a1 op0 op1 b0 b1:nat)
  : Lemma
    (requires
      rhs_start <= s_last /\ s_last <= Seq.length src /\
      valid_trivia src rhs_start a0 /\
      is_atom_slice src a0 a1 /\
      valid_trivia src a1 op0 /\
      is_cmp_op_slice src op0 op1 /\
      valid_trivia src op1 b0 /\
      is_atom_slice src b0 b1 /\
      valid_decl_tail src b1 s_last)
    (ensures valid_decl_rhs src rhs_start s_last)
  = ()

(*
 * Syntactic context of a certified `export const` declaration slice [s_first, s_last):
 *   <trivia> export <trivia+> const <trivia+> <ident> [ <trivia> <b0..b1> ] <trivia> =
 *     ( <rhs_expr> <decl_tail>
 *     | <trivia> ( <trivia> <param_ident> [ <trivia> <p0..p1> ] <trivia> )
 *       [ <trivia> <r0..r1> ] <trivia> => <rhs_expr> <decl_tail> )
 *
 * This mathematically guarantees that the entire slice is a complete certified declaration
 * (excluding template literals, strings, and object literals such as `{ a: number }`),
 * and every non-empty erased span is in a genuine TypeScript type-annotation position.
 *)
[@ "opaque_to_smt"]
let valid_decl_erasure_context
  (src:Seq.seq U8.t) (s_first s_last b0 b1 p0 p1 r0 r1:nat) : prop =
  s_first < s_last /\ s_last <= Seq.length src /\
  valid_ts_type_annotation src s_first s_last b0 b1 /\
  valid_ts_type_annotation src s_first s_last p0 p1 /\
  valid_ts_type_annotation src s_first s_last r0 r1 /\
  (exists (kw_exp kw_const id0 id1 after_b eq_pos:nat).
    valid_trivia src s_first kw_exp /\
    eq6 src kw_exp 101uy 120uy 112uy 111uy 114uy 116uy /\
    kw_exp + 6 < kw_const /\
    valid_trivia src (kw_exp + 6) kw_const /\
    eq5 src kw_const 99uy 111uy 110uy 115uy 116uy /\
    kw_const + 5 < id0 /\
    valid_trivia src (kw_const + 5) id0 /\
    is_ident_slice src id0 id1 /\
    valid_optional_annotation src s_first s_last id1 after_b b0 b1 /\
    valid_trivia src after_b eq_pos /\
    eq_pos < s_last /\ Seq.index src eq_pos == 61uy /\
    (
      (p0 == 0 /\ p1 == 0 /\ r0 == 0 /\ r1 == 0 /\ valid_decl_rhs src (eq_pos + 1) s_last) \/
      (exists (open_p param0 param1 after_p close_p after_r arrow_pos:nat).
        valid_trivia src (eq_pos + 1) open_p /\
        open_p < s_last /\ Seq.index src open_p == 40uy /\
        valid_trivia src (open_p + 1) param0 /\
        is_ident_slice src param0 param1 /\
        valid_optional_annotation src s_first s_last param1 after_p p0 p1 /\
        valid_trivia src after_p close_p /\
        close_p < s_last /\ Seq.index src close_p == 41uy /\
        valid_optional_annotation src s_first s_last (close_p + 1) after_r r0 r1 /\
        valid_trivia src after_r arrow_pos /\
        no_line_break_slice src (close_p + 1) arrow_pos /\
        arrow_pos + 2 <= s_last /\
        Seq.index src arrow_pos == 61uy /\ Seq.index src (arrow_pos + 1) == 62uy /\
        valid_decl_rhs src (arrow_pos + 2) s_last)
    ))

let intro_decl_context_plain
  (src:Seq.seq U8.t) (s_first s_last b0 b1 kw_exp kw_const id0 id1 after_b eq_pos:nat)
  : Lemma
    (requires
      s_first < s_last /\ s_last <= Seq.length src /\
      valid_ts_type_annotation src s_first s_last b0 b1 /\
      valid_trivia src s_first kw_exp /\
      eq6 src kw_exp 101uy 120uy 112uy 111uy 114uy 116uy /\
      kw_exp + 6 < kw_const /\
      valid_trivia src (kw_exp + 6) kw_const /\
      eq5 src kw_const 99uy 111uy 110uy 115uy 116uy /\
      kw_const + 5 < id0 /\
      valid_trivia src (kw_const + 5) id0 /\
      is_ident_slice src id0 id1 /\
      valid_optional_annotation src s_first s_last id1 after_b b0 b1 /\
      valid_trivia src after_b eq_pos /\
      eq_pos < s_last /\ Seq.index src eq_pos == 61uy /\
      valid_decl_rhs src (eq_pos + 1) s_last)
    (ensures valid_decl_erasure_context src s_first s_last b0 b1 0 0 0 0)
  = reveal_opaque (`%valid_decl_erasure_context) (valid_decl_erasure_context src s_first s_last b0 b1 0 0 0 0)

let intro_decl_context_arrow
  (src:Seq.seq U8.t) (s_first s_last b0 b1 p0 p1 r0 r1:nat)
  (kw_exp kw_const id0 id1 after_b eq_pos open_p param0 param1 after_p close_p after_r arrow_pos:nat)
  : Lemma
    (requires
      s_first < s_last /\ s_last <= Seq.length src /\
      valid_ts_type_annotation src s_first s_last b0 b1 /\
      valid_ts_type_annotation src s_first s_last p0 p1 /\
      valid_ts_type_annotation src s_first s_last r0 r1 /\
      valid_trivia src s_first kw_exp /\
      eq6 src kw_exp 101uy 120uy 112uy 111uy 114uy 116uy /\
      kw_exp + 6 < kw_const /\
      valid_trivia src (kw_exp + 6) kw_const /\
      eq5 src kw_const 99uy 111uy 110uy 115uy 116uy /\
      kw_const + 5 < id0 /\
      valid_trivia src (kw_const + 5) id0 /\
      is_ident_slice src id0 id1 /\
      valid_optional_annotation src s_first s_last id1 after_b b0 b1 /\
      valid_trivia src after_b eq_pos /\
      eq_pos < s_last /\ Seq.index src eq_pos == 61uy /\
      valid_trivia src (eq_pos + 1) open_p /\
      open_p < s_last /\ Seq.index src open_p == 40uy /\
      valid_trivia src (open_p + 1) param0 /\
      is_ident_slice src param0 param1 /\
      valid_optional_annotation src s_first s_last param1 after_p p0 p1 /\
      valid_trivia src after_p close_p /\
      close_p < s_last /\ Seq.index src close_p == 41uy /\
      valid_optional_annotation src s_first s_last (close_p + 1) after_r r0 r1 /\
      valid_trivia src after_r arrow_pos /\
      no_line_break_slice src (close_p + 1) arrow_pos /\
      arrow_pos + 2 <= s_last /\
      Seq.index src arrow_pos == 61uy /\ Seq.index src (arrow_pos + 1) == 62uy /\
      valid_decl_rhs src (arrow_pos + 2) s_last)
    (ensures valid_decl_erasure_context src s_first s_last b0 b1 p0 p1 r0 r1)
  = reveal_opaque (`%valid_decl_erasure_context) (valid_decl_erasure_context src s_first s_last b0 b1 p0 p1 r0 r1)

(*
 * Module-level TypeScript type-erasure specification:
 * [0, size) is non-empty ASCII (<= 1 MiB), length-preserving, and partitioned into >= 1
 * contiguous slices each satisfying valid_erasure_slice for three span bounds that are
 * independently certified as valid_decl_erasure_context (genuine TypeScript type-annotation
 * positions in `export const` declarations), followed by a verbatim trailing slice [tail_start, size).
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
    valid_decl_erasure_context src hd.s_first hd.s_last hd.b0 hd.b1 hd.p0 hd.p1 hd.r0 hd.r1 /\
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
    valid_trivia src tail_start (Seq.length src) /\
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
      valid_decl_erasure_context src first last b0 b1 p0 p1 r0 r1 /\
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
      valid_trivia src tail_start (Seq.length src) /\
      valid_erasure_slice src out tail_start (Seq.length src) 0 0 0 0 0 0)
    (ensures valid_erased_module src out)
  = eliminate exists (slices:list erasure_slice_record).
      (valid_partition_rev src out tail_start slices /\ (tail_start > 0 ==> Cons? slices))
    with (
      assert (Cons? slices);
      assert (valid_partition_rev src out tail_start slices)
    )
