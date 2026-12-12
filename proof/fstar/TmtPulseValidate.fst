module TmtPulseValidate
#lang-pulse

open Pulse.Lib.Pervasives
open Pulse.Lib.Array
module U8 = FStar.UInt8
module U32 = FStar.UInt32
module Size = FStar.SizeT
module Seq = FStar.Seq
module E = TmtEraseSpec
module M = TmtPulseMemory
module P = TmtPulseParser
module C = TmtPulseCompiler

let status_certified : U8.t = 0uy
let status_unsupported : U8.t = 1uy
let status_rejected : U8.t = 2uy

let in_span_u32 (at first last:U32.t) : b:bool{b == E.in_span (U32.v at) (U32.v first) (U32.v last)} =
  U32.lte first at && U32.lt at last

let in_three_spans_u32 (at b0 b1 p0 p1 r0 r1:U32.t)
  : b:bool{b == E.in_three_spans (U32.v at) (U32.v b0) (U32.v b1) (U32.v p0) (U32.v p1) (U32.v r0) (U32.v r1)} =
  in_span_u32 at b0 b1 || in_span_u32 at p0 p1 || in_span_u32 at r0 r1

(*
 * Verifies in one linear pass that every byte in [first, last) is ASCII,
 * bytes inside (b0,b1) U (p0,p1) U (r0,r1) are space-blanked while preserving LF/CR,
 * and every byte outside those three spans equals the source byte verbatim.
 *)
fn check_erasure_slice
  (source:array U8.t) (#ps:perm) (#src_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (output:array U8.t) (#po:perm) (#out_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (size:U32.t{U32.v size == Seq.length src_bytes /\ U32.v size == Seq.length out_bytes})
  (first:U32.t) (last:U32.t{U32.v first <= U32.v last /\ U32.v last <= U32.v size})
  (b0 b1 p0 p1 r0 r1:U32.t)
  requires pts_to source #ps src_bytes ** pts_to output #po out_bytes
  returns ok:bool
  ensures pts_to source #ps src_bytes ** pts_to output #po out_bytes ** pure (
    ok == true <==> E.valid_erasure_slice src_bytes out_bytes
      (U32.v first) (U32.v last)
      (U32.v b0) (U32.v b1) (U32.v p0) (U32.v p1) (U32.v r0) (U32.v r1))
{
  pts_to_len source #ps #src_bytes;
  pts_to_len output #po #out_bytes;
  let mut cursor = first;
  let mut valid = true;
  while (!valid && U32.lt !cursor last)
  invariant exists* (at:U32.t) (v:bool).
    pts_to cursor at ** pts_to valid v **
    pts_to source #ps src_bytes ** pts_to output #po out_bytes **
    pure (
      U32.v first <= U32.v at /\ U32.v at <= U32.v last /\
      (v == true ==> E.valid_erasure_slice src_bytes out_bytes
        (U32.v first) (U32.v at)
        (U32.v b0) (U32.v b1) (U32.v p0) (U32.v p1) (U32.v r0) (U32.v r1)) /\
      (v == false ==> ~(E.valid_erasure_slice src_bytes out_bytes
        (U32.v first) (U32.v last)
        (U32.v b0) (U32.v b1) (U32.v p0) (U32.v p1) (U32.v r0) (U32.v r1))))
  decreases (U32.v last - U32.v !cursor + (if !valid then 1 else 0))
  {
    let at = !cursor;
    let sb = source.(Size.uint32_to_sizet at);
    let ob = output.(Size.uint32_to_sizet at);
    let erased = in_three_spans_u32 at b0 b1 p0 p1 r0 r1;
    let expected = E.expected_erased_byte sb erased;
    if (E.is_ascii_byte sb && ob = expected) {
      E.extend_valid_erasure_slice src_bytes out_bytes
        (U32.v first) (U32.v at) (U32.v last)
        (U32.v b0) (U32.v b1) (U32.v p0) (U32.v p1) (U32.v r0) (U32.v r1);
      cursor := U32.add at 1ul;
    } else {
      E.invalid_byte_refutes_slice src_bytes out_bytes
        (U32.v first) (U32.v at) (U32.v last)
        (U32.v b0) (U32.v b1) (U32.v p0) (U32.v p1) (U32.v r0) (U32.v r1);
      valid := false;
    }
  };
  !valid
}

fn check_primitive_ts_type
  (source:array U8.t) (#ps:perm) (#src_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (size:U32.t{U32.v size == Seq.length src_bytes})
  (p:U32.t) (len:U32.t{U32.v p + U32.v len <= U32.v size})
  requires pts_to source #ps src_bytes
  returns ok:bool
  ensures pts_to source #ps src_bytes ** pure (
    ok == true ==> E.is_primitive_ts_type src_bytes (U32.v p) (U32.v len))
{
  pts_to_len source #ps #src_bytes;
  if (len = 3ul) {
    let b0 = source.(Size.uint32_to_sizet p);
    let b1 = source.(Size.uint32_to_sizet (U32.add p 1ul));
    let b2 = source.(Size.uint32_to_sizet (U32.add p 2ul));
    b0 = 97uy && b1 = 110uy && b2 = 121uy
  } else if (len = 4ul) {
    let b0 = source.(Size.uint32_to_sizet p);
    let b1 = source.(Size.uint32_to_sizet (U32.add p 1ul));
    let b2 = source.(Size.uint32_to_sizet (U32.add p 2ul));
    let b3 = source.(Size.uint32_to_sizet (U32.add p 3ul));
    (b0 = 118uy && b1 = 111uy && b2 = 105uy && b3 = 100uy) ||
    (b0 = 110uy && b1 = 117uy && b2 = 108uy && b3 = 108uy) ||
    (b0 = 116uy && b1 = 114uy && b2 = 117uy && b3 = 101uy)
  } else if (len = 5ul) {
    let b0 = source.(Size.uint32_to_sizet p);
    let b1 = source.(Size.uint32_to_sizet (U32.add p 1ul));
    let b2 = source.(Size.uint32_to_sizet (U32.add p 2ul));
    let b3 = source.(Size.uint32_to_sizet (U32.add p 3ul));
    let b4 = source.(Size.uint32_to_sizet (U32.add p 4ul));
    (b0 = 110uy && b1 = 101uy && b2 = 118uy && b3 = 101uy && b4 = 114uy) ||
    (b0 = 102uy && b1 = 97uy && b2 = 108uy && b3 = 115uy && b4 = 101uy)
  } else if (len = 6ul) {
    let b0 = source.(Size.uint32_to_sizet p);
    let b1 = source.(Size.uint32_to_sizet (U32.add p 1ul));
    let b2 = source.(Size.uint32_to_sizet (U32.add p 2ul));
    let b3 = source.(Size.uint32_to_sizet (U32.add p 3ul));
    let b4 = source.(Size.uint32_to_sizet (U32.add p 4ul));
    let b5 = source.(Size.uint32_to_sizet (U32.add p 5ul));
    (b0 = 110uy && b1 = 117uy && b2 = 109uy && b3 = 98uy && b4 = 101uy && b5 = 114uy) ||
    (b0 = 115uy && b1 = 116uy && b2 = 114uy && b3 = 105uy && b4 = 110uy && b5 = 103uy) ||
    (b0 = 98uy && b1 = 105uy && b2 = 103uy && b3 = 105uy && b4 = 110uy && b5 = 116uy) ||
    (b0 = 111uy && b1 = 98uy && b2 = 106uy && b3 = 101uy && b4 = 99uy && b5 = 116uy) ||
    (b0 = 115uy && b1 = 121uy && b2 = 109uy && b3 = 98uy && b4 = 111uy && b5 = 108uy)
  } else if (len = 7ul) {
    let b0 = source.(Size.uint32_to_sizet p);
    let b1 = source.(Size.uint32_to_sizet (U32.add p 1ul));
    let b2 = source.(Size.uint32_to_sizet (U32.add p 2ul));
    let b3 = source.(Size.uint32_to_sizet (U32.add p 3ul));
    let b4 = source.(Size.uint32_to_sizet (U32.add p 4ul));
    let b5 = source.(Size.uint32_to_sizet (U32.add p 5ul));
    let b6 = source.(Size.uint32_to_sizet (U32.add p 6ul));
    (b0 = 98uy && b1 = 111uy && b2 = 111uy && b3 = 108uy && b4 = 101uy && b5 = 97uy && b6 = 110uy) ||
    (b0 = 117uy && b1 = 110uy && b2 = 107uy && b3 = 110uy && b4 = 111uy && b5 = 119uy && b6 = 110uy)
  } else {
    false
  }
}

fn check_type_annotation
  (source:array U8.t) (#ps:perm) (#src_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (size:U32.t{U32.v size == Seq.length src_bytes})
  (s_first:U32.t) (s_last:U32.t{U32.v s_first <= U32.v s_last /\ U32.v s_last <= U32.v size})
  (first:U32.t) (last:U32.t)
  requires pts_to source #ps src_bytes
  returns ok:bool
  ensures pts_to source #ps src_bytes ** pure (
    ok == true ==> E.valid_ts_type_annotation src_bytes
      (U32.v s_first) (U32.v s_last) (U32.v first) (U32.v last))
{
  pts_to_len source #ps #src_bytes;
  if (first = 0ul && last = 0ul) {
    true
  } else if (U32.lte s_first first && U32.lt first last && U32.lte last s_last) {
    let colon = source.(Size.uint32_to_sizet first);
    if (colon <> 58uy) {
      false
    } else {
      let sp_start = U32.add first 1ul;
      let mut cursor = sp_start;
      let mut scanning = true;
      while (!scanning && U32.lt !cursor last)
      invariant exists* (at:U32.t) (go:bool).
        pts_to cursor at ** pts_to scanning go ** pts_to source #ps src_bytes **
        pure (
          U32.v sp_start <= U32.v at /\ U32.v at <= U32.v last /\
          E.all_spaces src_bytes (U32.v sp_start) (U32.v at))
      decreases (U32.v last - U32.v !cursor + (if !scanning then 1 else 0))
      {
        let at = !cursor;
        let b = source.(Size.uint32_to_sizet at);
        if (E.horizontal_space b) {
          E.extend_all_spaces src_bytes (U32.v sp_start) (U32.v at) (U32.v last);
          cursor := U32.add at 1ul;
        } else {
          scanning := false;
        }
      };
      let type_start = !cursor;
      if (U32.lt type_start last) {
        let tlen = U32.sub last type_start;
        check_primitive_ts_type source size type_start tlen
      } else {
        false
      }
    }
  } else {
    false
  }
}

fn skip_trivia_checked
  (source:array U8.t) (#ps:perm) (#src_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (size:U32.t{U32.v size == Seq.length src_bytes})
  (start:U32.t) (limit:U32.t{U32.v start <= U32.v limit /\ U32.v limit <= U32.v size})
  requires pts_to source #ps src_bytes
  returns end_pos:U32.t
  ensures pts_to source #ps src_bytes ** pure (
    U32.v start <= U32.v end_pos /\ U32.v end_pos <= U32.v limit /\
    E.valid_trivia src_bytes (U32.v start) (U32.v end_pos))
{
  pts_to_len source #ps #src_bytes;
  E.init_trivia src_bytes (U32.v start);
  let mut cursor = start;
  let mut scanning = true;
  while (!scanning && U32.lt !cursor limit)
  invariant exists* (at:U32.t) (go:bool).
    pts_to cursor at ** pts_to scanning go ** pts_to source #ps src_bytes **
    pure (
      U32.v start <= U32.v at /\ U32.v at <= U32.v limit /\
      E.valid_trivia src_bytes (U32.v start) (U32.v at))
  decreases (U32.v limit - U32.v !cursor + (if !scanning then 1 else 0))
  {
    let at = !cursor;
    let b = source.(Size.uint32_to_sizet at);
    if (E.is_whitespace b) {
      let next = U32.add at 1ul;
      E.extend_trivia src_bytes (U32.v start) (U32.v at) (U32.v next);
      cursor := next;
    } else if (b = 47uy && U32.lt (U32.add at 1ul) limit) {
      let b1 = source.(Size.uint32_to_sizet (U32.add at 1ul));
      if (b1 = 47uy) {
        let body = U32.add at 2ul;
        let mut c = body;
        let mut in_line = true;
        while (!in_line && U32.lt !c limit)
        invariant exists* (p:U32.t) (go2:bool).
          pts_to c p ** pts_to in_line go2 ** pts_to source #ps src_bytes **
          pure (
            U32.v body <= U32.v p /\ U32.v p <= U32.v limit /\
            E.no_line_break_slice src_bytes (U32.v body) (U32.v p) /\
            (go2 == false ==> (U32.v p < U32.v limit /\ E.is_line_break (Seq.index src_bytes (U32.v p)))))
        decreases (U32.v limit - U32.v !c + (if !in_line then 1 else 0))
        {
          let p = !c;
          let ch = source.(Size.uint32_to_sizet p);
          if (E.is_line_break ch) {
            in_line := false;
          } else {
            E.extend_no_line_break src_bytes (U32.v body) (U32.v p) (U32.v limit);
            c := U32.add p 1ul;
          }
        };
        let q = !c;
        let ok_end = if (q = size) {
          true
        } else {
          let ch = source.(Size.uint32_to_sizet q);
          E.is_line_break ch
        };
        if (ok_end) {
          E.extend_trivia src_bytes (U32.v start) (U32.v at) (U32.v q);
          cursor := q;
        } else {
          scanning := false;
        }
      } else if (b1 = 42uy && U32.gte (U32.sub limit at) 4ul) {
        let body = U32.add at 2ul;
        let mut c = body;
        let mut found = false;
        let mut searching = true;
        while (!searching && U32.gte (U32.sub limit !c) 2ul)
        invariant exists* (p:U32.t) (f:bool) (s:bool).
          pts_to c p ** pts_to found f ** pts_to searching s ** pts_to source #ps src_bytes **
          pure (
            U32.v body <= U32.v p /\ U32.v p <= U32.v limit /\
            E.no_block_close_slice src_bytes (U32.v body) (U32.v p + (if U32.v p < U32.v limit then 1 else 0)) /\
            (f == true ==> (
              U32.v p + 2 <= U32.v limit /\
              Seq.index src_bytes (U32.v p) == 42uy /\
              Seq.index src_bytes (U32.v p + 1) == 47uy)))
        decreases (U32.v limit - U32.v !c + (if !searching then 1 else 0))
        {
          let p = !c;
          let c0 = source.(Size.uint32_to_sizet p);
          let c1 = source.(Size.uint32_to_sizet (U32.add p 1ul));
          if (c0 = 42uy && c1 = 47uy) {
            found := true;
            searching := false;
          } else {
            E.extend_no_block_close src_bytes (U32.v body) (U32.v p) (U32.v limit);
            c := U32.add p 1ul;
          }
        };
        if (!found) {
          let q = U32.add !c 2ul;
          E.extend_trivia src_bytes (U32.v start) (U32.v at) (U32.v q);
          cursor := q;
        } else {
          scanning := false;
        }
      } else {
        scanning := false;
      }
    } else {
      scanning := false;
    }
  };
  !cursor
}

fn scan_ident_checked
  (source:array U8.t) (#ps:perm) (#src_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (size:U32.t{U32.v size == Seq.length src_bytes})
  (start:U32.t) (limit:U32.t{U32.v start <= U32.v limit /\ U32.v limit <= U32.v size})
  requires pts_to source #ps src_bytes
  returns end_pos:U32.t
  ensures pts_to source #ps src_bytes ** pure (
    U32.v start <= U32.v end_pos /\ U32.v end_pos <= U32.v limit /\
    (U32.v start < U32.v end_pos ==> E.is_ident_slice src_bytes (U32.v start) (U32.v end_pos)))
{
  pts_to_len source #ps #src_bytes;
  if (U32.lt start limit) {
    let b0 = source.(Size.uint32_to_sizet start);
    if (E.is_ident_start b0) {
      let mut cursor = U32.add start 1ul;
      let mut scanning = true;
      while (!scanning && U32.lt !cursor limit)
      invariant exists* (at:U32.t) (go:bool).
        pts_to cursor at ** pts_to scanning go ** pts_to source #ps src_bytes **
        pure (
          U32.v start < U32.v at /\ U32.v at <= U32.v limit /\
          E.is_ident_slice src_bytes (U32.v start) (U32.v at))
      decreases (U32.v limit - U32.v !cursor + (if !scanning then 1 else 0))
      {
        let at = !cursor;
        let b = source.(Size.uint32_to_sizet at);
        if (E.is_ident_part b) {
          E.extend_ident_slice src_bytes (U32.v start) (U32.v at) (U32.v limit);
          cursor := U32.add at 1ul;
        } else {
          scanning := false;
        }
      };
      !cursor
    } else {
      start
    }
  } else {
    start
  }
}

fn check_kw_export
  (source:array U8.t) (#ps:perm) (#src_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (size:U32.t{U32.v size == Seq.length src_bytes})
  (at:U32.t) (limit:U32.t{U32.v at <= U32.v limit /\ U32.v limit <= U32.v size})
  requires pts_to source #ps src_bytes
  returns ok:bool
  ensures pts_to source #ps src_bytes ** pure (
    ok == true ==> (U32.v at + 6 <= U32.v limit /\ E.eq6 src_bytes (U32.v at) 101uy 120uy 112uy 111uy 114uy 116uy))
{
  pts_to_len source #ps #src_bytes;
  if (U32.lte (U32.sub limit at) 5ul) {
    false
  } else {
    let b0 = source.(Size.uint32_to_sizet at);
    let b1 = source.(Size.uint32_to_sizet (U32.add at 1ul));
    let b2 = source.(Size.uint32_to_sizet (U32.add at 2ul));
    let b3 = source.(Size.uint32_to_sizet (U32.add at 3ul));
    let b4 = source.(Size.uint32_to_sizet (U32.add at 4ul));
    let b5 = source.(Size.uint32_to_sizet (U32.add at 5ul));
    b0 = 101uy && b1 = 120uy && b2 = 112uy && b3 = 111uy && b4 = 114uy && b5 = 116uy
  }
}

fn check_kw_const
  (source:array U8.t) (#ps:perm) (#src_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (size:U32.t{U32.v size == Seq.length src_bytes})
  (at:U32.t) (limit:U32.t{U32.v at <= U32.v limit /\ U32.v limit <= U32.v size})
  requires pts_to source #ps src_bytes
  returns ok:bool
  ensures pts_to source #ps src_bytes ** pure (
    ok == true ==> (U32.v at + 5 <= U32.v limit /\ E.eq5 src_bytes (U32.v at) 99uy 111uy 110uy 115uy 116uy))
{
  pts_to_len source #ps #src_bytes;
  if (U32.lte (U32.sub limit at) 4ul) {
    false
  } else {
    let b0 = source.(Size.uint32_to_sizet at);
    let b1 = source.(Size.uint32_to_sizet (U32.add at 1ul));
    let b2 = source.(Size.uint32_to_sizet (U32.add at 2ul));
    let b3 = source.(Size.uint32_to_sizet (U32.add at 3ul));
    let b4 = source.(Size.uint32_to_sizet (U32.add at 4ul));
    b0 = 99uy && b1 = 111uy && b2 = 110uy && b3 = 115uy && b4 = 116uy
  }
}

fn check_optional_annotation
  (source:array U8.t) (#ps:perm) (#src_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (size:U32.t{U32.v size == Seq.length src_bytes})
  (s_first:U32.t) (s_last:U32.t{U32.v s_first <= U32.v s_last /\ U32.v s_last <= U32.v size})
  (after_prev:U32.t{U32.v s_first <= U32.v after_prev /\ U32.v after_prev <= U32.v s_last})
  (a0 a1:U32.t)
  requires pts_to source #ps src_bytes
  returns ok:bool
  ensures pts_to source #ps src_bytes ** pure (
    ok == true ==> (
      E.valid_ts_type_annotation src_bytes (U32.v s_first) (U32.v s_last) (U32.v a0) (U32.v a1) /\
      E.valid_optional_annotation src_bytes (U32.v s_first) (U32.v s_last)
        (U32.v after_prev)
        (if a0 = 0ul && a1 = 0ul then U32.v after_prev else U32.v a1)
        (U32.v a0) (U32.v a1) /\
      (if a0 = 0ul && a1 = 0ul then U32.v after_prev else U32.v a1) <= U32.v s_last))
{
  if (a0 = 0ul && a1 = 0ul) {
    true
  } else if (U32.lte after_prev a0 && U32.lt a0 a1 && U32.lte a1 s_last) {
    let t_end = skip_trivia_checked source size after_prev a0;
    if (t_end = a0) {
      check_type_annotation source size s_first s_last a0 a1
    } else {
      false
    }
  } else {
    false
  }
}

fn scan_atom_checked
  (source:array U8.t) (#ps:perm) (#src_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (size:U32.t{U32.v size == Seq.length src_bytes})
  (start:U32.t) (limit:U32.t{U32.v start <= U32.v limit /\ U32.v limit <= U32.v size})
  requires pts_to source #ps src_bytes
  returns end_pos:U32.t
  ensures pts_to source #ps src_bytes ** pure (
    U32.v start <= U32.v end_pos /\ U32.v end_pos <= U32.v limit /\
    (U32.v start < U32.v end_pos ==> E.is_atom_slice src_bytes (U32.v start) (U32.v end_pos)))
{
  pts_to_len source #ps #src_bytes;
  if (U32.lt start limit) {
    let b0 = source.(Size.uint32_to_sizet start);
    if (E.is_digit b0) {
      if (b0 = 48uy) {
        U32.add start 1ul
      } else {
        let mut cursor = U32.add start 1ul;
        let mut scanning = true;
        while (!scanning && U32.lt !cursor limit)
        invariant exists* (at:U32.t) (go:bool).
          pts_to cursor at ** pts_to scanning go ** pts_to source #ps src_bytes **
          pure (
            U32.v start < U32.v at /\ U32.v at <= U32.v limit /\
            E.is_number_slice src_bytes (U32.v start) (U32.v at))
        decreases (U32.v limit - U32.v !cursor + (if !scanning then 1 else 0))
        {
          let at = !cursor;
          let b = source.(Size.uint32_to_sizet at);
          if (E.is_digit b) {
            E.extend_number_slice src_bytes (U32.v start) (U32.v at) (U32.v limit);
            cursor := U32.add at 1ul;
          } else {
            scanning := false;
          }
        };
        !cursor
      }
    } else {
      scan_ident_checked source size start limit
    }
  } else {
    start
  }
}

fn check_decl_tail
  (source:array U8.t) (#ps:perm) (#src_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (size:U32.t{U32.v size == Seq.length src_bytes})
  (expr_end:U32.t) (s_last:U32.t{U32.v expr_end <= U32.v s_last /\ U32.v s_last <= U32.v size})
  requires pts_to source #ps src_bytes
  returns ok:bool
  ensures pts_to source #ps src_bytes ** pure (
    ok == true ==> E.valid_decl_tail src_bytes (U32.v expr_end) (U32.v s_last))
{
  pts_to_len source #ps #src_bytes;
  let semi = skip_trivia_checked source size expr_end s_last;
  if (semi = s_last) {
    s_last = size
  } else {
    let ch = source.(Size.uint32_to_sizet semi);
    if (ch = 59uy) {
      let after = skip_trivia_checked source size (U32.add semi 1ul) s_last;
      after = s_last
    } else {
      false
    }
  }
}

fn check_decl_rhs
  (source:array U8.t) (#ps:perm) (#src_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (size:U32.t{U32.v size == Seq.length src_bytes})
  (rhs_start:U32.t) (s_last:U32.t{U32.v rhs_start <= U32.v s_last /\ U32.v s_last <= U32.v size})
  requires pts_to source #ps src_bytes
  returns ok:bool
  ensures pts_to source #ps src_bytes ** pure (
    ok == true ==> E.valid_decl_rhs src_bytes (U32.v rhs_start) (U32.v s_last))
{
  pts_to_len source #ps #src_bytes;
  let a0 = skip_trivia_checked source size rhs_start s_last;
  let a1 = scan_atom_checked source size a0 s_last;
  if (not (U32.lt a0 a1)) {
    false
  } else {
    let direct_ok = check_decl_tail source size a1 s_last;
    if (direct_ok) {
      true
    } else {
      let op0 = skip_trivia_checked source size a1 s_last;
      if (not (U32.lt op0 s_last)) {
        false
      } else {
        let ch0 = source.(Size.uint32_to_sizet op0);
        if (ch0 <> 60uy && ch0 <> 62uy) {
          false
        } else {
          let next1 = U32.add op0 1ul;
          let has_eq = if (U32.lt next1 s_last) {
            let ch1 = source.(Size.uint32_to_sizet next1);
            ch1 = 61uy
          } else {
            false
          };
          let op1 = if (has_eq) { U32.add op0 2ul } else { next1 };
          let b0 = skip_trivia_checked source size op1 s_last;
          let b1 = scan_atom_checked source size b0 s_last;
          if (U32.lt b0 b1) {
            let tail_ok = check_decl_tail source size b1 s_last;
            if (tail_ok) {
              E.intro_decl_rhs_cmp src_bytes (U32.v rhs_start) (U32.v s_last)
                (U32.v a0) (U32.v a1) (U32.v op0) (U32.v op1) (U32.v b0) (U32.v b1);
              true
            } else {
              false
            }
          } else {
            false
          }
        }
      }
    }
  }
}

fn check_no_line_break
  (source:array U8.t) (#ps:perm) (#src_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (size:U32.t{U32.v size == Seq.length src_bytes})
  (first:U32.t) (last:U32.t{U32.v first <= U32.v last /\ U32.v last <= U32.v size})
  requires pts_to source #ps src_bytes
  returns ok:bool
  ensures pts_to source #ps src_bytes ** pure (
    ok == true ==> E.no_line_break_slice src_bytes (U32.v first) (U32.v last))
{
  pts_to_len source #ps #src_bytes;
  let mut cursor = first;
  let mut ok = true;
  while (!ok && U32.lt !cursor last)
  invariant exists* (at:U32.t) (v:bool).
    pts_to cursor at ** pts_to ok v ** pts_to source #ps src_bytes **
    pure (
      U32.v first <= U32.v at /\ U32.v at <= U32.v last /\
      (v == true ==> E.no_line_break_slice src_bytes (U32.v first) (U32.v at)))
  decreases (U32.v last - U32.v !cursor + (if !ok then 1 else 0))
  {
    let at = !cursor;
    let b = source.(Size.uint32_to_sizet at);
    if (E.is_line_break b) {
      ok := false;
    } else {
      E.extend_no_line_break src_bytes (U32.v first) (U32.v at) (U32.v last);
      cursor := U32.add at 1ul;
    }
  };
  !ok
}

#push-options "--z3rlimit 30"
fn check_decl_context
  (source:array U8.t) (#ps:perm) (#src_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (size:U32.t{U32.v size == Seq.length src_bytes})
  (first:U32.t) (last:U32.t{U32.v first < U32.v last /\ U32.v last <= U32.v size})
  (b0 b1 p0 p1 r0 r1:U32.t)
  requires pts_to source #ps src_bytes
  returns ok:bool
  ensures pts_to source #ps src_bytes ** pure (
    ok == true ==> E.valid_decl_erasure_context src_bytes
      (U32.v first) (U32.v last)
      (U32.v b0) (U32.v b1) (U32.v p0) (U32.v p1) (U32.v r0) (U32.v r1))
{
  pts_to_len source #ps #src_bytes;
  let kw_exp = skip_trivia_checked source size first last;
  let has_exp = check_kw_export source size kw_exp last;
  if (not has_exp) {
    false
  } else {
    let after_exp = U32.add kw_exp 6ul;
    let kw_const = skip_trivia_checked source size after_exp last;
    let has_const = check_kw_const source size kw_const last;
    if (not (U32.lt after_exp kw_const && has_const)) {
      false
    } else {
      let after_const = U32.add kw_const 5ul;
      let id0 = skip_trivia_checked source size after_const last;
      let id1 = scan_ident_checked source size id0 last;
      if (not (U32.lt after_const id0 && U32.lt id0 id1)) {
        false
      } else {
        let b_ok = check_optional_annotation source size first last id1 b0 b1;
        if (not b_ok) {
          false
        } else {
          let after_b = if (b0 = 0ul && b1 = 0ul) { id1 } else { b1 };
          let eq_pos = skip_trivia_checked source size after_b last;
          if (not (U32.lt eq_pos last)) {
            false
          } else {
            let eq_b = source.(Size.uint32_to_sizet eq_pos);
            if (eq_b <> 61uy) {
              false
            } else {
              let plain_ok =
                if (p0 = 0ul && p1 = 0ul && r0 = 0ul && r1 = 0ul) {
                  check_decl_rhs source size (U32.add eq_pos 1ul) last
                } else {
                  false
                };
              if (plain_ok) {
                E.intro_decl_context_plain src_bytes
                  (U32.v first) (U32.v last) (U32.v b0) (U32.v b1)
                  (U32.v kw_exp) (U32.v kw_const) (U32.v id0) (U32.v id1) (U32.v after_b) (U32.v eq_pos);
                true
              } else {
                let open_p = skip_trivia_checked source size (U32.add eq_pos 1ul) last;
                if (not (U32.lt open_p last)) {
                  false
                } else {
                  let op_b = source.(Size.uint32_to_sizet open_p);
                  if (op_b <> 40uy) {
                    false
                  } else {
                    let param0 = skip_trivia_checked source size (U32.add open_p 1ul) last;
                    let param1 = scan_ident_checked source size param0 last;
                    if (not (U32.lt param0 param1)) {
                      false
                    } else {
                      let p_ok = check_optional_annotation source size first last param1 p0 p1;
                      if (not p_ok) {
                        false
                      } else {
                        let after_p = if (p0 = 0ul && p1 = 0ul) { param1 } else { p1 };
                        let close_p = skip_trivia_checked source size after_p last;
                        if (not (U32.lt close_p last)) {
                          false
                        } else {
                          let cp_b = source.(Size.uint32_to_sizet close_p);
                          if (cp_b <> 41uy) {
                            false
                          } else {
                            let r_ok = check_optional_annotation source size first last (U32.add close_p 1ul) r0 r1;
                            if (not r_ok) {
                              false
                            } else {
                              let after_r = if (r0 = 0ul && r1 = 0ul) { U32.add close_p 1ul } else { r1 };
                              let arrow_pos = skip_trivia_checked source size after_r last;
                              if (U32.lte (U32.sub last arrow_pos) 1ul) {
                                false
                              } else {
                                let a0 = source.(Size.uint32_to_sizet arrow_pos);
                                let a1 = source.(Size.uint32_to_sizet (U32.add arrow_pos 1ul));
                                if (a0 = 61uy && a1 = 62uy) {
                                  let no_nl = check_no_line_break source size (U32.add close_p 1ul) arrow_pos;
                                  let rhs_ok = if (no_nl) {
                                    check_decl_rhs source size (U32.add arrow_pos 2ul) last
                                  } else {
                                    false
                                  };
                                  if (no_nl && rhs_ok) {
                                    E.intro_decl_context_arrow src_bytes
                                      (U32.v first) (U32.v last)
                                      (U32.v b0) (U32.v b1) (U32.v p0) (U32.v p1) (U32.v r0) (U32.v r1)
                                      (U32.v kw_exp) (U32.v kw_const) (U32.v id0) (U32.v id1)
                                      (U32.v after_b) (U32.v eq_pos) (U32.v open_p)
                                      (U32.v param0) (U32.v param1) (U32.v after_p)
                                      (U32.v close_p) (U32.v after_r) (U32.v arrow_pos);
                                    true
                                  } else {
                                    false
                                  }
                                } else {
                                  false
                                }
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}

#pop-options

fn check_plan_slice
  (source:array U8.t) (#ps:perm) (#src_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (output:array U8.t) (#po:perm) (#out_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (size:U32.t{U32.v size == Seq.length src_bytes /\ U32.v size == Seq.length out_bytes})
  (first:U32.t) (last:U32.t{U32.v first < U32.v last /\ U32.v last <= U32.v size})
  (b0 b1 p0 p1 r0 r1:U32.t)
  requires pts_to source #ps src_bytes ** pts_to output #po out_bytes
  returns ok:bool
  ensures pts_to source #ps src_bytes ** pts_to output #po out_bytes ** pure (
    ok == true ==>
      E.valid_decl_erasure_context src_bytes
        (U32.v first) (U32.v last)
        (U32.v b0) (U32.v b1) (U32.v p0) (U32.v p1) (U32.v r0) (U32.v r1) /\
      E.valid_erasure_slice src_bytes out_bytes
        (U32.v first) (U32.v last)
        (U32.v b0) (U32.v b1) (U32.v p0) (U32.v p1) (U32.v r0) (U32.v r1))
{
  let ctx_ok = check_decl_context source size first last b0 b1 p0 p1 r0 r1;
  if (ctx_ok) {
    check_erasure_slice source output size first last b0 b1 p0 p1 r0 r1
  } else {
    false
  }
}

fn check_ascii_range
  (source:array U8.t) (#ps:perm) (#src_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (size:U32.t{U32.v size == Seq.length src_bytes})
  (first:U32.t) (last:U32.t{U32.v first <= U32.v last /\ U32.v last <= U32.v size})
  requires pts_to source #ps src_bytes
  returns ok:bool
  ensures pts_to source #ps src_bytes ** pure (
    ok == true ==> E.ascii_slice src_bytes (U32.v first) (U32.v last))
{
  pts_to_len source #ps #src_bytes;
  let mut cursor = first;
  let mut ok = true;
  while (!ok && U32.lt !cursor last)
  invariant exists* (at:U32.t) (v:bool).
    pts_to cursor at ** pts_to ok v ** pts_to source #ps src_bytes **
    pure (
      U32.v first <= U32.v at /\ U32.v at <= U32.v last /\
      (v == true ==> E.ascii_slice src_bytes (U32.v first) (U32.v at)))
  decreases (U32.v last - U32.v !cursor + (if !ok then 1 else 0))
  {
    let at = !cursor;
    let sb = source.(Size.uint32_to_sizet at);
    if (E.is_ascii_byte sb) {
      E.extend_ascii_slice src_bytes (U32.v first) (U32.v at) (U32.v last);
      cursor := U32.add at 1ul;
    } else {
      ok := false;
    }
  };
  !ok
}

(*
 * Translation Validator entry point for ASCII ES modules composed of supported
 * `export const` declarations (with optional binding/parameter/return type annotations)
 * followed by trailing trivia.
 *
 * Returns:
 *   0uy (status_certified)   - input is in the certified subset AND output matches
 *                              the exact byte-level erasure specification.
 *   1uy (status_unsupported) - input is empty, non-ASCII, or outside the certified subset.
 *   2uy (status_rejected)    - input is in the certified subset, but output violates
 *                              the erasure specification (wrong length, modified code,
 *                              missed erasure, broken newline, or trailing injection).
 *)
fn validate_erased_module
  (input:M.tape) (#src_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (output:array U8.t) (#po:perm) (#out_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (out_size:U32.t{U32.v out_size == Seq.length out_bytes})
  requires pts_to input.source #1.0R src_bytes **
    pure (Seq.length src_bytes == U32.v input.size) **
    pts_to output #po out_bytes
  returns status:U8.t
  ensures pts_to input.source #1.0R src_bytes ** pts_to output #po out_bytes ** pure (
    (status == status_certified \/ status == status_unsupported \/ status == status_rejected) /\
    (status == status_certified ==>
      U32.v out_size == U32.v input.size /\
      E.valid_erased_module src_bytes out_bytes))
{
  let size = input.size;
  if (size = 0ul) {
    status_unsupported
  } else {
    let ascii = check_ascii_range input.source size 0ul size;
    if (not ascii) {
      status_unsupported
    } else {
      share input.source;
      fold (M.input_ready input);
      if (out_size = size) { E.init_erased_prefix src_bytes out_bytes; () };
      let mut start = 0ul;
      let mut count = 0ul;
      let mut mismatch = (out_size <> size);
      let mut running = true;
      while (!running && U32.lt !start size)
      invariant exists* (at:U32.t) (cnt:U32.t) (bad:bool) (go:bool).
        pts_to start at ** pts_to count cnt ** pts_to mismatch bad ** pts_to running go **
        pts_to input.source #0.5R src_bytes **
        M.input_ready input ** pts_to output #po out_bytes **
        pure (
          U32.v at <= U32.v size /\
          (U32.v cnt > 0 ==> U32.v at > 0) /\
          (bad == false ==>
            U32.v out_size == U32.v size /\
            E.valid_erased_prefix src_bytes out_bytes (U32.v at)))
      decreases (U32.v size - U32.v !start + (if !running then 1 else 0))
      {
        let at = !start;
        let plan = C.read_plan input #(pts_to input.source #0.5R src_bytes ** pts_to output #po out_bytes) at;
        if (plan.valid && U32.gt plan.stop at && U32.lte plan.stop size) {
          if (not !mismatch && out_size = size) {
            unfold (M.input_ready input);
            gather input.source;
            let slice_ok = check_plan_slice input.source output size at plan.stop
              plan.binding.first plan.binding.last
              plan.parameter.first plan.parameter.last
              plan.result_type.first plan.result_type.last;
            share input.source;
            fold (M.input_ready input);
            if (slice_ok) {
              E.slice_extends_erased_prefix src_bytes out_bytes
                (U32.v at) (U32.v plan.stop)
                (U32.v plan.binding.first) (U32.v plan.binding.last)
                (U32.v plan.parameter.first) (U32.v plan.parameter.last)
                (U32.v plan.result_type.first) (U32.v plan.result_type.last);
              ()
            } else {
              mismatch := true;
            };
          };
          start := plan.stop;
          if (U32.lt !count 1048576ul) { count := U32.add !count 1ul; };
        } else {
          running := false;
        }
      };
      let at = !start;
      let tail = P.trivia input #(pts_to input.source #0.5R src_bytes ** pts_to output #po out_bytes) at;
      let result =
        if (U32.gt !count 0ul && tail.ok && tail.at = size) {
          if (not !mismatch && out_size = size) {
            unfold (M.input_ready input);
            gather input.source;
            let tail_triv = skip_trivia_checked input.source size at size;
            let tail_ok = if (tail_triv = size) {
              check_erasure_slice input.source output size at size 0ul 0ul 0ul 0ul 0ul 0ul
            } else {
              false
            };
            share input.source;
            fold (M.input_ready input);
            if (tail_triv = size && tail_ok) {
              E.finalize_erased_module src_bytes out_bytes (U32.v at);
              status_certified
            } else {
              status_rejected
            }
          } else {
            status_rejected
          }
        } else {
          status_unsupported
        };
      unfold (M.input_ready input);
      gather input.source;
      result
    }
  }
}
