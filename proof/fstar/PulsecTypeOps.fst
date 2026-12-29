module PulsecTypeOps
#lang-pulse

open Pulse.Lib.Pervasives
open Pulse.Lib.Array
open Pulse.Lib.Reference
module S = PulsecTypeSets
module IR = PulsecTypeIR
module U8 = FStar.UInt8
module U32 = FStar.UInt32
module U64 = FStar.UInt64
module Size = FStar.SizeT
module Seq = FStar.Seq

inline_for_extraction let flag_rest        : (v:U8.t{U8.v v == 4}) = 4uy
inline_for_extraction let key_index_string : (v:U32.t{U32.v v == 0xfffffff0}) = 0xfffffff0ul
inline_for_extraction let key_index_number : (v:U32.t{U32.v v == 0xfffffff1}) = 0xfffffff1ul

inline_for_extraction let mask_undefined   : S.mask = 2uL
inline_for_extraction let mask_null        : S.mask = 4uL
inline_for_extraction let mask_boolean     : S.mask = 8uL
inline_for_extraction let mask_number      : S.mask = 16uL
inline_for_extraction let mask_string      : S.mask = 32uL
inline_for_extraction let mask_symbol      : S.mask = 64uL
inline_for_extraction let mask_bigint      : S.mask = 128uL
inline_for_extraction let mask_object      : S.mask = 256uL

inline_for_extraction let bop_arith        : (v:U8.t{U8.v v == 0}) = 0uy
inline_for_extraction let bop_add          : (v:U8.t{U8.v v == 1}) = 1uy
inline_for_extraction let bop_rel          : (v:U8.t{U8.v v == 2}) = 2uy
inline_for_extraction let bop_eq           : (v:U8.t{U8.v v == 3}) = 3uy
inline_for_extraction let bop_in           : (v:U8.t{U8.v v == 4}) = 4uy
inline_for_extraction let bop_instanceof   : (v:U8.t{U8.v v == 5}) = 5uy

// Pure specification: primitive mask extraction for leaf nodes (prim or literal).
let leaf_mask (k:U8.t) (m:S.mask) : Tot S.mask =
  if k = IR.tk_prim || k = IR.tk_literal then m else 0uL

let is_object_like_kind (k:U8.t) : Tot bool =
  k = IR.tk_any || k = IR.tk_array || k = IR.tk_tuple || k = IR.tk_record ||
  k = IR.tk_function || k = IR.tk_nominal || k = IR.tk_intersection

let both_prim_sub (lma lmb target:S.mask) : Tot bool =
  if lma = 0uL || lmb = 0uL then false
  else if not (S.subset lma target) then false
  else S.subset lmb target

let one_prim_sub (lm target:S.mask) : Tot bool =
  if lm = 0uL then false else S.subset lm target

// Pure specification: check whether a binary operator is valid on two leaf kinds/masks.
let check_leaf_binary (op:U8.t) (ka kb:U8.t) (ma mb:S.mask) : Tot bool =
  if ka = IR.tk_never || kb = IR.tk_never then true
  else if ka = IR.tk_any || kb = IR.tk_any then true
  else if op = bop_arith then
    let lma = leaf_mask ka ma in
    let lmb = leaf_mask kb mb in
    both_prim_sub lma lmb mask_number || both_prim_sub lma lmb mask_bigint
  else if op = bop_add then
    let lma = leaf_mask ka ma in
    let lmb = leaf_mask kb mb in
    if one_prim_sub lma mask_string || one_prim_sub lmb mask_string then
      true
    else
      both_prim_sub lma lmb mask_number || both_prim_sub lma lmb mask_bigint
  else if op = bop_rel then
    let lma = leaf_mask ka ma in
    let lmb = leaf_mask kb mb in
    both_prim_sub lma lmb (S.join mask_number mask_bigint) ||
    both_prim_sub lma lmb mask_string ||
    both_prim_sub lma lmb mask_boolean
  else if op = bop_in then
    let lma = leaf_mask ka ma in
    let key_ok = one_prim_sub lma (S.join (S.join mask_string mask_number) mask_symbol) in
    let rhs_prim = if kb = IR.tk_prim then S.subset mb mask_object else false in
    let rhs_ok = is_object_like_kind kb || rhs_prim in
    key_ok && rhs_ok
  else if op = bop_instanceof then
    kb = IR.tk_function || kb = IR.tk_nominal || kb = IR.tk_intersection || kb = IR.tk_any
  else
    false

// Verified property lookup over the flat SoA type arena.
// Supports tk_any, tk_record (exact key + string index signature fallback),
// tk_nominal (base chain), tk_type_param (constraint), tk_intersection (first match),
// and tk_union (all members must have the property).
fn rec lookup_prop
  (kinds:array U8.t) (#p_k:perm) (#s_k:FStar.Ghost.erased (Seq.seq U8.t))
  (flags:array U8.t) (#p_f:perm) (#s_f:FStar.Ghost.erased (Seq.seq U8.t))
  (masks:array S.mask) (#p_m:perm) (#s_m:FStar.Ghost.erased (Seq.seq S.mask))
  (data_a:array U32.t) (#p_a:perm) (#s_a:FStar.Ghost.erased (Seq.seq U32.t))
  (data_b:array U32.t) (#p_b:perm) (#s_b:FStar.Ghost.erased (Seq.seq U32.t))
  (elems:array U32.t) (#p_e:perm) (#s_e:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_keys:array U32.t) (#p_pk:perm) (#s_pk:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_types:array U32.t) (#p_pt:perm) (#s_pt:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_flags:array U8.t) (#p_pf:perm) (#s_pf:FStar.Ghost.erased (Seq.seq U8.t))
  (n_types:U32.t{U32.v n_types <= Seq.length s_k /\ U32.v n_types <= Seq.length s_f /\
                 U32.v n_types <= Seq.length s_m /\ U32.v n_types <= Seq.length s_a /\
                 U32.v n_types <= Seq.length s_b})
  (n_elems:U32.t{U32.v n_elems <= Seq.length s_e})
  (n_props:U32.t{U32.v n_props <= Seq.length s_pk /\ U32.v n_props <= Seq.length s_pt /\
                 U32.v n_props <= Seq.length s_pf})
  (tid key_id fuel:U32.t)
  (out_type:ref U32.t) (#ot:FStar.Ghost.erased U32.t)
  (out_flags:ref U8.t) (#of0:FStar.Ghost.erased U8.t)
  requires
    pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
    pts_to out_type ot ** pts_to out_flags of0
  returns ok:bool
  ensures exists* ot' of'.
    pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
    pts_to out_type ot' ** pts_to out_flags of'
  decreases (U32.v fuel)
{
  pts_to_len kinds #p_k #s_k;
  pts_to_len flags #p_f #s_f;
  pts_to_len masks #p_m #s_m;
  pts_to_len data_a #p_a #s_a;
  pts_to_len data_b #p_b #s_b;
  pts_to_len elems #p_e #s_e;
  pts_to_len prop_keys #p_pk #s_pk;
  pts_to_len prop_types #p_pt #s_pt;
  pts_to_len prop_flags #p_pf #s_pf;
  if (fuel = 0ul || not (IR.valid_type_id tid n_types)) {
    false
  } else {
    let idx = Size.uint32_to_sizet tid;
    let k = kinds.(idx);
    let da = data_a.(idx);
    let db = data_b.(idx);
    let next_fuel = U32.sub fuel 1ul;
    if (k = IR.tk_any) {
      out_type := tid;
      out_flags := 0uy;
      true
    } else if (k = IR.tk_record) {
      if (not (IR.range_fits da db n_props)) {
        false
      } else {
        let found = IR.find_prop prop_keys n_props da db key_id;
        if (found <> IR.invalid_id) {
          let fidx = Size.uint32_to_sizet found;
          out_type := prop_types.(fidx);
          out_flags := prop_flags.(fidx);
          true
        } else {
          // Fallback to string index signature if present.
          let idx_sig = IR.find_prop prop_keys n_props da db key_index_string;
          if (idx_sig <> IR.invalid_id) {
            let sidx = Size.uint32_to_sizet idx_sig;
            out_type := prop_types.(sidx);
            out_flags := prop_flags.(sidx);
            true
          } else {
            false
          }
        }
      }
    } else if (k = IR.tk_nominal || k = IR.tk_type_param) {
      if (db <> IR.invalid_id) {
        lookup_prop kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                    n_types n_elems n_props db key_id next_fuel out_type out_flags
      } else {
        false
      }
    } else if (k = IR.tk_intersection) {
      if (not (IR.range_fits da db n_elems) || db = 0ul) {
        false
      } else {
        let mut i = 0ul;
        let mut hit = false;
        while (U32.lt !i db && not !hit)
        invariant exists* (vi:U32.t) (vh:bool) cur_ot cur_of.
          pts_to i vi ** pts_to hit vh **
          pts_to out_type cur_ot ** pts_to out_flags cur_of **
          pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
          pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
          pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
          pure (U32.v vi <= U32.v db)
        decreases (U32.v db - U32.v !i)
        {
          let cur = !i;
          let m = elems.(Size.uint32_to_sizet (U32.add da cur));
          let ok = lookup_prop kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                               n_types n_elems n_props m key_id next_fuel out_type out_flags;
          if (ok) {
            hit := true;
          };
          i := U32.add cur 1ul;
        };
        !hit
      }
    } else if (k = IR.tk_union) {
      if (not (IR.range_fits da db n_elems) || db = 0ul) {
        false
      } else {
        let mut i = 0ul;
        let mut all_ok = true;
        let mut first_t = IR.invalid_id;
        let mut acc_f = 0uy;
        while (U32.lt !i db && !all_ok)
        invariant exists* (vi:U32.t) (vok:bool) (vft:U32.t) (vaf:U8.t) cur_ot cur_of.
          pts_to i vi ** pts_to all_ok vok ** pts_to first_t vft ** pts_to acc_f vaf **
          pts_to out_type cur_ot ** pts_to out_flags cur_of **
          pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
          pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
          pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
          pure (U32.v vi <= U32.v db)
        decreases (U32.v db - U32.v !i)
        {
          let cur = !i;
          let m = elems.(Size.uint32_to_sizet (U32.add da cur));
          let ok = lookup_prop kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                               n_types n_elems n_props m key_id next_fuel out_type out_flags;
          if (not ok) {
            all_ok := false;
          } else {
            let mt = !out_type;
            let mf = !out_flags;
            if (cur = 0ul) {
              first_t := mt;
              acc_f := mf;
            } else {
              acc_f := U8.logor !acc_f mf;
              let ft = !first_t;
              // Keep the wider type if one subsumes the other.
              let sub1 = IR.is_subtype kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                       n_types n_elems n_props ft mt next_fuel;
              if (sub1) {
                first_t := mt;
              } else {
                let sub2 = IR.is_subtype kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                         n_types n_elems n_props mt ft next_fuel;
                if (not sub2) {
                  // Disjoint member property types: caller should materialize union if needed.
                  all_ok := false;
                };
              };
            };
          };
          i := U32.add cur 1ul;
        };
        if (!all_ok) {
          out_type := !first_t;
          out_flags := !acc_f;
          true
        } else {
          false
        }
      }
    } else {
      false
    }
  }
}

// Verified function/overload call checker over flat SoA type arena.
// Supports tk_any, tk_function (including optional & rest params),
// tk_intersection (overloaded call signatures), and tk_nominal (callable base).
#push-options "--z3rlimit 40"
fn rec check_call
  (kinds:array U8.t) (#p_k:perm) (#s_k:FStar.Ghost.erased (Seq.seq U8.t))
  (flags:array U8.t) (#p_f:perm) (#s_f:FStar.Ghost.erased (Seq.seq U8.t))
  (masks:array S.mask) (#p_m:perm) (#s_m:FStar.Ghost.erased (Seq.seq S.mask))
  (data_a:array U32.t) (#p_a:perm) (#s_a:FStar.Ghost.erased (Seq.seq U32.t))
  (data_b:array U32.t) (#p_b:perm) (#s_b:FStar.Ghost.erased (Seq.seq U32.t))
  (elems:array U32.t) (#p_e:perm) (#s_e:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_keys:array U32.t) (#p_pk:perm) (#s_pk:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_types:array U32.t) (#p_pt:perm) (#s_pt:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_flags:array U8.t) (#p_pf:perm) (#s_pf:FStar.Ghost.erased (Seq.seq U8.t))
  (arg_tids:array U32.t) (#p_arg:perm) (#s_arg:FStar.Ghost.erased (Seq.seq U32.t))
  (n_types:U32.t{U32.v n_types <= Seq.length s_k /\ U32.v n_types <= Seq.length s_f /\
                 U32.v n_types <= Seq.length s_m /\ U32.v n_types <= Seq.length s_a /\
                 U32.v n_types <= Seq.length s_b})
  (n_elems:U32.t{U32.v n_elems <= Seq.length s_e})
  (n_props:U32.t{U32.v n_props <= Seq.length s_pk /\ U32.v n_props <= Seq.length s_pt /\
                 U32.v n_props <= Seq.length s_pf})
  (n_args:U32.t{U32.v n_args <= Seq.length s_arg})
  (fn_tid fuel:U32.t)
  (out_ret:ref U32.t) (#or0:FStar.Ghost.erased U32.t)
  requires
    pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
    pts_to arg_tids #p_arg s_arg ** pts_to out_ret or0
  returns ok:bool
  ensures exists* or'.
    pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
    pts_to arg_tids #p_arg s_arg ** pts_to out_ret or'
  decreases (U32.v fuel)
{
  pts_to_len kinds #p_k #s_k;
  pts_to_len flags #p_f #s_f;
  pts_to_len masks #p_m #s_m;
  pts_to_len data_a #p_a #s_a;
  pts_to_len data_b #p_b #s_b;
  pts_to_len elems #p_e #s_e;
  pts_to_len prop_keys #p_pk #s_pk;
  pts_to_len prop_types #p_pt #s_pt;
  pts_to_len prop_flags #p_pf #s_pf;
  pts_to_len arg_tids #p_arg #s_arg;
  if (fuel = 0ul || not (IR.valid_type_id fn_tid n_types)) {
    false
  } else {
    let idx = Size.uint32_to_sizet fn_tid;
    let k = kinds.(idx);
    let fl = flags.(idx);
    let m = masks.(idx);
    let da = data_a.(idx);
    let db = data_b.(idx);
    let next_fuel = U32.sub fuel 1ul;
    if (k = IR.tk_any) {
      out_ret := fn_tid;
      true
    } else if (k = IR.tk_function) {
      if (U32.eq db 0xfffffffful) {
        false
      } else {
        let n_total = U32.add db 1ul;
        let has_rest = U8.logand fl flag_rest <> 0uy;
        if (not (IR.range_fits da n_total n_elems)) {
          false
        } else if (U64.lt (FStar.Int.Cast.uint32_to_uint64 n_args) m) {
          false
        } else if (not has_rest && U32.gt n_args db) {
          false
        } else if (has_rest && db = 0ul) {
          false
        } else {
          let mut i = 0ul;
          let mut all_ok = true;
          while (U32.lt !i n_args && !all_ok)
          invariant exists* (vi:U32.t) (vok:bool).
            pts_to i vi ** pts_to all_ok vok **
            pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
            pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
            pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
            pts_to arg_tids #p_arg s_arg **
            pure (U32.v vi <= U32.v n_args)
          decreases (U32.v n_args - U32.v !i)
          {
            let cur = !i;
            let at = arg_tids.(Size.uint32_to_sizet cur);
            let p_slot = if U32.lt cur db then cur else U32.sub db 1ul;
            let pt = elems.(Size.uint32_to_sizet (U32.add da p_slot));
            let ok = IR.is_subtype kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                   n_types n_elems n_props at pt next_fuel;
            if (not ok) {
              all_ok := false;
            };
            i := U32.add cur 1ul;
          };
          if (!all_ok) {
            out_ret := elems.(Size.uint32_to_sizet (U32.add da db));
            true
          } else {
            false
          }
        }
      }
    } else if (k = IR.tk_intersection) {
      if (not (IR.range_fits da db n_elems) || db = 0ul) {
        false
      } else {
        let mut i = 0ul;
        let mut hit = false;
        while (U32.lt !i db && not !hit)
        invariant exists* (vi:U32.t) (vh:bool) cur_or.
          pts_to i vi ** pts_to hit vh ** pts_to out_ret cur_or **
          pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
          pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
          pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
          pts_to arg_tids #p_arg s_arg **
          pure (U32.v vi <= U32.v db)
        decreases (U32.v db - U32.v !i)
        {
          let cur = !i;
          let ov = elems.(Size.uint32_to_sizet (U32.add da cur));
          let ok = check_call kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                              arg_tids n_types n_elems n_props n_args ov next_fuel out_ret;
          if (ok) {
            hit := true;
          };
          i := U32.add cur 1ul;
        };
        !hit
      }
    } else if (k = IR.tk_nominal || k = IR.tk_type_param) {
      if (db <> IR.invalid_id) {
        check_call kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                   arg_tids n_types n_elems n_props n_args db next_fuel out_ret
      } else {
        false
      }
    } else {
      false
    }
  }
}
#pop-options

// Verified type overlap check (for ===/!== TS2367 checks).
// Distributes over unions: (A | B) overlaps C iff A overlaps C or B overlaps C.
fn rec types_overlap
  (kinds:array U8.t) (#p_k:perm) (#s_k:FStar.Ghost.erased (Seq.seq U8.t))
  (flags:array U8.t) (#p_f:perm) (#s_f:FStar.Ghost.erased (Seq.seq U8.t))
  (masks:array S.mask) (#p_m:perm) (#s_m:FStar.Ghost.erased (Seq.seq S.mask))
  (data_a:array U32.t) (#p_a:perm) (#s_a:FStar.Ghost.erased (Seq.seq U32.t))
  (data_b:array U32.t) (#p_b:perm) (#s_b:FStar.Ghost.erased (Seq.seq U32.t))
  (elems:array U32.t) (#p_e:perm) (#s_e:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_keys:array U32.t) (#p_pk:perm) (#s_pk:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_types:array U32.t) (#p_pt:perm) (#s_pt:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_flags:array U8.t) (#p_pf:perm) (#s_pf:FStar.Ghost.erased (Seq.seq U8.t))
  (n_types:U32.t{U32.v n_types <= Seq.length s_k /\ U32.v n_types <= Seq.length s_f /\
                 U32.v n_types <= Seq.length s_m /\ U32.v n_types <= Seq.length s_a /\
                 U32.v n_types <= Seq.length s_b})
  (n_elems:U32.t{U32.v n_elems <= Seq.length s_e})
  (n_props:U32.t{U32.v n_props <= Seq.length s_pk /\ U32.v n_props <= Seq.length s_pt /\
                 U32.v n_props <= Seq.length s_pf})
  (lhs rhs fuel:U32.t)
  requires
    pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf
  returns ok:bool
  ensures
    pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf
  decreases (U32.v fuel)
{
  pts_to_len kinds #p_k #s_k;
  pts_to_len flags #p_f #s_f;
  pts_to_len masks #p_m #s_m;
  pts_to_len data_a #p_a #s_a;
  pts_to_len data_b #p_b #s_b;
  pts_to_len elems #p_e #s_e;
  pts_to_len prop_keys #p_pk #s_pk;
  pts_to_len prop_types #p_pt #s_pt;
  pts_to_len prop_flags #p_pf #s_pf;
  if (fuel = 0ul || not (IR.valid_type_id lhs n_types) || not (IR.valid_type_id rhs n_types)) {
    false
  } else {
    let ab = IR.is_subtype kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                           n_types n_elems n_props lhs rhs fuel;
    if (ab) {
      true
    } else {
      let ba = IR.is_subtype kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                             n_types n_elems n_props rhs lhs fuel;
      if (ba) {
        true
      } else {
        let lidx = Size.uint32_to_sizet lhs;
        let ridx = Size.uint32_to_sizet rhs;
        let ka = kinds.(lidx);
        let kb = kinds.(ridx);
        let ma = masks.(lidx);
        let mb = masks.(ridx);
        let da1 = data_a.(lidx);
        let da2 = data_b.(lidx);
        let db1 = data_a.(ridx);
        let db2 = data_b.(ridx);
        let next_fuel = U32.sub fuel 1ul;
        if (ka = IR.tk_union) {
          if (not (IR.range_fits da1 da2 n_elems)) {
            false
          } else {
            let mut i = 0ul;
            let mut hit = false;
            while (U32.lt !i da2 && not !hit)
            invariant exists* (vi:U32.t) (vh:bool).
              pts_to i vi ** pts_to hit vh **
              pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
              pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
              pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
              pure (U32.v vi <= U32.v da2)
            decreases (U32.v da2 - U32.v !i)
            {
              let cur = !i;
              let m = elems.(Size.uint32_to_sizet (U32.add da1 cur));
              let ok = types_overlap kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                     n_types n_elems n_props m rhs next_fuel;
              if (ok) {
                hit := true;
              };
              i := U32.add cur 1ul;
            };
            !hit
          }
        } else if (kb = IR.tk_union) {
          if (not (IR.range_fits db1 db2 n_elems)) {
            false
          } else {
            let mut i = 0ul;
            let mut hit = false;
            while (U32.lt !i db2 && not !hit)
            invariant exists* (vi:U32.t) (vh:bool).
              pts_to i vi ** pts_to hit vh **
              pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
              pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
              pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
              pure (U32.v vi <= U32.v db2)
            decreases (U32.v db2 - U32.v !i)
            {
              let cur = !i;
              let m = elems.(Size.uint32_to_sizet (U32.add db1 cur));
              let ok = types_overlap kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                     n_types n_elems n_props lhs m next_fuel;
              if (ok) {
                hit := true;
              };
              i := U32.add cur 1ul;
            };
            !hit
          }
        } else if (ka = IR.tk_prim && kb = IR.tk_prim) {
          not (S.disjoint ma mb)
        } else {
          false
        }
      }
    }
  }
}

// Verified binary operator type check (including TS2367 overlap check for ===/!==).
// Distributes over tk_union and unwraps constrained tk_type_param.
fn rec check_binary_op
  (kinds:array U8.t) (#p_k:perm) (#s_k:FStar.Ghost.erased (Seq.seq U8.t))
  (flags:array U8.t) (#p_f:perm) (#s_f:FStar.Ghost.erased (Seq.seq U8.t))
  (masks:array S.mask) (#p_m:perm) (#s_m:FStar.Ghost.erased (Seq.seq S.mask))
  (data_a:array U32.t) (#p_a:perm) (#s_a:FStar.Ghost.erased (Seq.seq U32.t))
  (data_b:array U32.t) (#p_b:perm) (#s_b:FStar.Ghost.erased (Seq.seq U32.t))
  (elems:array U32.t) (#p_e:perm) (#s_e:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_keys:array U32.t) (#p_pk:perm) (#s_pk:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_types:array U32.t) (#p_pt:perm) (#s_pt:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_flags:array U8.t) (#p_pf:perm) (#s_pf:FStar.Ghost.erased (Seq.seq U8.t))
  (n_types:U32.t{U32.v n_types <= Seq.length s_k /\ U32.v n_types <= Seq.length s_f /\
                 U32.v n_types <= Seq.length s_m /\ U32.v n_types <= Seq.length s_a /\
                 U32.v n_types <= Seq.length s_b})
  (n_elems:U32.t{U32.v n_elems <= Seq.length s_e})
  (n_props:U32.t{U32.v n_props <= Seq.length s_pk /\ U32.v n_props <= Seq.length s_pt /\
                 U32.v n_props <= Seq.length s_pf})
  (op:U8.t) (lhs rhs fuel:U32.t)
  requires
    pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf
  returns ok:bool
  ensures
    pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf
  decreases (U32.v fuel)
{
  pts_to_len kinds #p_k #s_k;
  pts_to_len flags #p_f #s_f;
  pts_to_len masks #p_m #s_m;
  pts_to_len data_a #p_a #s_a;
  pts_to_len data_b #p_b #s_b;
  pts_to_len elems #p_e #s_e;
  pts_to_len prop_keys #p_pk #s_pk;
  pts_to_len prop_types #p_pt #s_pt;
  pts_to_len prop_flags #p_pf #s_pf;
  if (fuel = 0ul || not (IR.valid_type_id lhs n_types) || not (IR.valid_type_id rhs n_types)) {
    false
  } else if (op = bop_eq) {
    types_overlap kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                  n_types n_elems n_props lhs rhs fuel
  } else {
    let lidx = Size.uint32_to_sizet lhs;
    let ridx = Size.uint32_to_sizet rhs;
    let ka = kinds.(lidx);
    let kb = kinds.(ridx);
    let ma = masks.(lidx);
    let mb = masks.(ridx);
    let da1 = data_a.(lidx);
    let da2 = data_b.(lidx);
    let db1 = data_a.(ridx);
    let db2 = data_b.(ridx);
    let next_fuel = U32.sub fuel 1ul;
    if (ka = IR.tk_union) {
      if (not (IR.range_fits da1 da2 n_elems) || da2 = 0ul) {
        false
      } else {
        let mut i = 0ul;
        let mut all_ok = true;
        while (U32.lt !i da2 && !all_ok)
        invariant exists* (vi:U32.t) (vo:bool).
          pts_to i vi ** pts_to all_ok vo **
          pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
          pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
          pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
          pure (U32.v vi <= U32.v da2)
        decreases (U32.v da2 - U32.v !i)
        {
          let cur = !i;
          let m = elems.(Size.uint32_to_sizet (U32.add da1 cur));
          let ok = check_binary_op kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                   n_types n_elems n_props op m rhs next_fuel;
          if (not ok) {
            all_ok := false;
          };
          i := U32.add cur 1ul;
        };
        !all_ok
      }
    } else if (kb = IR.tk_union) {
      if (not (IR.range_fits db1 db2 n_elems) || db2 = 0ul) {
        false
      } else {
        let mut i = 0ul;
        let mut all_ok = true;
        while (U32.lt !i db2 && !all_ok)
        invariant exists* (vi:U32.t) (vo:bool).
          pts_to i vi ** pts_to all_ok vo **
          pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
          pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
          pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
          pure (U32.v vi <= U32.v db2)
        decreases (U32.v db2 - U32.v !i)
        {
          let cur = !i;
          let m = elems.(Size.uint32_to_sizet (U32.add db1 cur));
          let ok = check_binary_op kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                   n_types n_elems n_props op lhs m next_fuel;
          if (not ok) {
            all_ok := false;
          };
          i := U32.add cur 1ul;
        };
        !all_ok
      }
    } else if (ka = IR.tk_type_param && da2 <> IR.invalid_id) {
      check_binary_op kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                      n_types n_elems n_props op da2 rhs next_fuel
    } else if (kb = IR.tk_type_param && db2 <> IR.invalid_id) {
      check_binary_op kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                      n_types n_elems n_props op lhs db2 next_fuel
    } else {
      check_leaf_binary op ka kb ma mb
    }
  }
}

let is_prim_sub (k:U8.t) (m target:S.mask) : Tot bool =
  if k = IR.tk_any then true
  else one_prim_sub (leaf_mask k m) target

// Verified index access check: obj[idx] for arrays, tuples, records, any.
fn rec check_index
  (kinds:array U8.t) (#p_k:perm) (#s_k:FStar.Ghost.erased (Seq.seq U8.t))
  (flags:array U8.t) (#p_f:perm) (#s_f:FStar.Ghost.erased (Seq.seq U8.t))
  (masks:array S.mask) (#p_m:perm) (#s_m:FStar.Ghost.erased (Seq.seq S.mask))
  (data_a:array U32.t) (#p_a:perm) (#s_a:FStar.Ghost.erased (Seq.seq U32.t))
  (data_b:array U32.t) (#p_b:perm) (#s_b:FStar.Ghost.erased (Seq.seq U32.t))
  (elems:array U32.t) (#p_e:perm) (#s_e:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_keys:array U32.t) (#p_pk:perm) (#s_pk:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_types:array U32.t) (#p_pt:perm) (#s_pt:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_flags:array U8.t) (#p_pf:perm) (#s_pf:FStar.Ghost.erased (Seq.seq U8.t))
  (n_types:U32.t{U32.v n_types <= Seq.length s_k /\ U32.v n_types <= Seq.length s_f /\
                 U32.v n_types <= Seq.length s_m /\ U32.v n_types <= Seq.length s_a /\
                 U32.v n_types <= Seq.length s_b})
  (n_elems:U32.t{U32.v n_elems <= Seq.length s_e})
  (n_props:U32.t{U32.v n_props <= Seq.length s_pk /\ U32.v n_props <= Seq.length s_pt /\
                 U32.v n_props <= Seq.length s_pf})
  (obj_tid idx_tid fuel:U32.t)
  (out_elem:ref U32.t) (#oe0:FStar.Ghost.erased U32.t)
  (out_flags:ref U8.t) (#of0:FStar.Ghost.erased U8.t)
  requires
    pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
    pts_to out_elem oe0 ** pts_to out_flags of0
  returns ok:bool
  ensures exists* oe' of'.
    pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
    pts_to out_elem oe' ** pts_to out_flags of'
  decreases (U32.v fuel)
{
  pts_to_len kinds #p_k #s_k;
  pts_to_len flags #p_f #s_f;
  pts_to_len masks #p_m #s_m;
  pts_to_len data_a #p_a #s_a;
  pts_to_len data_b #p_b #s_b;
  pts_to_len elems #p_e #s_e;
  pts_to_len prop_keys #p_pk #s_pk;
  pts_to_len prop_types #p_pt #s_pt;
  pts_to_len prop_flags #p_pf #s_pf;
  if (fuel = 0ul || not (IR.valid_type_id obj_tid n_types) || not (IR.valid_type_id idx_tid n_types)) {
    false
  } else {
    let oidx = Size.uint32_to_sizet obj_tid;
    let iidx = Size.uint32_to_sizet idx_tid;
    let ko = kinds.(oidx);
    let da = data_a.(oidx);
    let db = data_b.(oidx);
    let ki = kinds.(iidx);
    let mi = masks.(iidx);
    let ida = data_a.(iidx);
    let next_fuel = U32.sub fuel 1ul;
    if (ko = IR.tk_any) {
      out_elem := obj_tid;
      out_flags := 0uy;
      true
    } else if (ko = IR.tk_array) {
      if (is_prim_sub ki mi mask_number && IR.valid_type_id da n_types) {
        out_elem := da;
        out_flags := 0uy;
        true
      } else {
        false
      }
    } else if (ko = IR.tk_tuple) {
      if (not (IR.range_fits da db n_elems) || db = 0ul) {
        false
      } else if (ki = IR.tk_literal && S.subset mi mask_number && U32.lt ida db) {
        out_elem := elems.(Size.uint32_to_sizet (U32.add da ida));
        out_flags := 0uy;
        true
      } else {
        false
      }
    } else if (ko = IR.tk_record) {
      if (ki = IR.tk_literal && S.subset mi mask_string) {
        lookup_prop kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                    n_types n_elems n_props obj_tid ida next_fuel out_elem out_flags
      } else if (is_prim_sub ki mi mask_string) {
        lookup_prop kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                    n_types n_elems n_props obj_tid key_index_string next_fuel out_elem out_flags
      } else if (is_prim_sub ki mi mask_number) {
        lookup_prop kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                    n_types n_elems n_props obj_tid key_index_number next_fuel out_elem out_flags
      } else {
        false
      }
    } else if (ko = IR.tk_nominal || ko = IR.tk_type_param) {
      if (db <> IR.invalid_id) {
        check_index kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                    n_types n_elems n_props db idx_tid next_fuel out_elem out_flags
      } else {
        false
      }
    } else {
      false
    }
  }
}
