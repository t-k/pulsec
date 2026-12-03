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
    (b0 = 110uy && b1 = 117uy && b2 = 108uy && b3 = 108uy)
  } else if (len = 5ul) {
    let b0 = source.(Size.uint32_to_sizet p);
    let b1 = source.(Size.uint32_to_sizet (U32.add p 1ul));
    let b2 = source.(Size.uint32_to_sizet (U32.add p 2ul));
    let b3 = source.(Size.uint32_to_sizet (U32.add p 3ul));
    let b4 = source.(Size.uint32_to_sizet (U32.add p 4ul));
    b0 = 110uy && b1 = 101uy && b2 = 118uy && b3 = 101uy && b4 = 114uy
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
        if (b = 32uy) {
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

fn check_plan_slice
  (source:array U8.t) (#ps:perm) (#src_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (output:array U8.t) (#po:perm) (#out_bytes:FStar.Ghost.erased (Seq.seq U8.t))
  (size:U32.t{U32.v size == Seq.length src_bytes /\ U32.v size == Seq.length out_bytes})
  (first:U32.t) (last:U32.t{U32.v first <= U32.v last /\ U32.v last <= U32.v size})
  (b0 b1 p0 p1 r0 r1:U32.t)
  requires pts_to source #ps src_bytes ** pts_to output #po out_bytes
  returns ok:bool
  ensures pts_to source #ps src_bytes ** pts_to output #po out_bytes ** pure (
    ok == true ==>
      E.valid_ts_type_annotation src_bytes (U32.v first) (U32.v last) (U32.v b0) (U32.v b1) /\
      E.valid_ts_type_annotation src_bytes (U32.v first) (U32.v last) (U32.v p0) (U32.v p1) /\
      E.valid_ts_type_annotation src_bytes (U32.v first) (U32.v last) (U32.v r0) (U32.v r1) /\
      E.valid_erasure_slice src_bytes out_bytes
        (U32.v first) (U32.v last)
        (U32.v b0) (U32.v b1) (U32.v p0) (U32.v p1) (U32.v r0) (U32.v r1))
{
  let ann_b = check_type_annotation source size first last b0 b1;
  let ann_p = check_type_annotation source size first last p0 p1;
  let ann_r = check_type_annotation source size first last r0 r1;
  if (ann_b && ann_p && ann_r) {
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
            let tail_ok = check_erasure_slice input.source output size at size 0ul 0ul 0ul 0ul 0ul 0ul;
            share input.source;
            fold (M.input_ready input);
            if (tail_ok) {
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
