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
            let slice_ok = check_erasure_slice input.source output size at plan.stop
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
