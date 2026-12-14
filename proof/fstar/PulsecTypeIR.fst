module PulsecTypeIR
#lang-pulse

open Pulse.Lib.Pervasives
open Pulse.Lib.Array
module S = PulsecTypeSets
module U8 = FStar.UInt8
module U32 = FStar.UInt32
module U64 = FStar.UInt64
module Size = FStar.SizeT
module Seq = FStar.Seq

inline_for_extraction let tk_never        : (v:U8.t{U8.v v == 0})  = 0uy
inline_for_extraction let tk_any          : (v:U8.t{U8.v v == 1})  = 1uy
inline_for_extraction let tk_unknown      : (v:U8.t{U8.v v == 2})  = 2uy
inline_for_extraction let tk_prim         : (v:U8.t{U8.v v == 3})  = 3uy
inline_for_extraction let tk_literal      : (v:U8.t{U8.v v == 4})  = 4uy
inline_for_extraction let tk_array        : (v:U8.t{U8.v v == 5})  = 5uy
inline_for_extraction let tk_tuple        : (v:U8.t{U8.v v == 6})  = 6uy
inline_for_extraction let tk_union        : (v:U8.t{U8.v v == 7})  = 7uy
inline_for_extraction let tk_intersection : (v:U8.t{U8.v v == 8})  = 8uy
inline_for_extraction let tk_record       : (v:U8.t{U8.v v == 9})  = 9uy
inline_for_extraction let tk_function     : (v:U8.t{U8.v v == 10}) = 10uy
inline_for_extraction let tk_nominal      : (v:U8.t{U8.v v == 11}) = 11uy
inline_for_extraction let tk_type_param   : (v:U8.t{U8.v v == 12}) = 12uy

inline_for_extraction let flag_readonly    : (v:U8.t{U8.v v == 1}) = 1uy
inline_for_extraction let flag_optional    : (v:U8.t{U8.v v == 2}) = 2uy
inline_for_extraction let flag_alias       : (v:U8.t{U8.v v == 8}) = 8uy
inline_for_extraction let flag_rest        : (v:U8.t{U8.v v == 4})  = 4uy
inline_for_extraction let flag_any_func    : (v:U8.t{U8.v v == 16}) = 16uy
inline_for_extraction let flag_dollar_key  : (v:U8.t{U8.v v == 32}) = 32uy
inline_for_extraction let flag_mapped_propkey_any : (v:U8.t{U8.v v == 64}) = 64uy
inline_for_extraction let flag_method      : (v:U8.t{U8.v v == 128}) = 128uy
inline_for_extraction let invalid_id       : (v:U32.t{U32.v v == 0xffffffff}) = 0xfffffffful
inline_for_extraction let key_index_string : (v:U32.t{U32.v v == 0xfffffff0}) = 0xfffffff0ul
inline_for_extraction let key_index_dollar : (v:U32.t{U32.v v == 0xfffffff2}) = 0xfffffff2ul

let is_object_kind (ka:U8.t) : Tot bool =
  ka = tk_array || ka = tk_tuple || ka = tk_record || ka = tk_function || ka = tk_nominal

let non_nullish_for_empty_obj (ka:U8.t) (ma:S.mask) : Tot bool =
  if ka = tk_prim || ka = tk_literal then S.disjoint ma 7uL
  else is_object_kind ka

// Pure specification of atomic/leaf subtype relations (no recursion needed).
let leaf_subtype
  (ka kb:U8.t) (ma mb:S.mask) (da1 da2 db1 db2:U32.t) : Tot bool =
  if ka = tk_never then true
  else if kb = tk_any then true
  else if kb = tk_unknown then true
  else if ka = tk_any then not (kb = tk_never)
  else if ka = tk_unknown then false
  else if kb = tk_record && db2 = 0ul then non_nullish_for_empty_obj ka ma
  else if kb = tk_prim && S.subset 256uL mb && is_object_kind ka then true
  else if ka = tk_prim && kb = tk_prim then S.subset ma mb
  else if ka = tk_literal && kb = tk_literal then (ma = mb && da1 = db1 && da2 = db2)
  else if ka = tk_literal && kb = tk_prim then S.subset ma mb
  else false

let leaf_never_bottom (kb:U8.t) (ma mb:S.mask) (da1 da2 db1 db2:U32.t)
  : Lemma (ensures leaf_subtype tk_never kb ma mb da1 da2 db1 db2 == true) = ()

let leaf_unknown_top (ka:U8.t) (ma mb:S.mask) (da1 da2 db1 db2:U32.t)
  : Lemma (ensures leaf_subtype ka tk_unknown ma mb da1 da2 db1 db2 == true) = ()

let leaf_any_top (ka:U8.t) (ma mb:S.mask) (da1 da2 db1 db2:U32.t)
  : Lemma (ensures leaf_subtype ka tk_any ma mb da1 da2 db1 db2 == true) = ()

let leaf_any_not_never (ma mb:S.mask) (da1 da2 db1 db2:U32.t)
  : Lemma (ensures leaf_subtype tk_any tk_never ma mb da1 da2 db1 db2 == false) = ()

let leaf_prim_reflexive (m:S.mask) (d1 d2:U32.t)
  : Lemma (ensures leaf_subtype tk_prim tk_prim m m d1 d2 d1 d2 == true) = ()

let readonly_compat (src_flags dst_flags:U8.t)
  : r:bool{r <==> (U8.logand dst_flags flag_readonly <> 0uy || U8.logand src_flags flag_readonly = 0uy)} =
  let dst_ro = U8.logand dst_flags flag_readonly <> 0uy in
  let src_mut = U8.logand src_flags flag_readonly = 0uy in
  dst_ro || src_mut

// Check whether a slice [start, start + len) fits in `limit` without overflow.
let range_fits (start len limit:U32.t)
  : r:bool{r <==> (U32.v start <= U32.v limit /\ U32.v len <= U32.v limit - U32.v start)} =
  if U32.gt start limit then false
  else U32.lte len (U32.sub limit start)

// Check whether a single node id is within [0, n_types).
let valid_type_id (id n_types:U32.t) : r:bool{r <==> U32.v id < U32.v n_types} =
  U32.lt id n_types

// Check if a property exists in [p_start, p_start + p_len) with key == target_key.
// Returns index in prop_keys (within [p_start, p_start + p_len)) or invalid_id.
fn find_prop
  (prop_keys:array U32.t) (#pk:perm) (#s_keys:FStar.Ghost.erased (Seq.seq U32.t))
  (n_props:U32.t{U32.v n_props <= Seq.length s_keys})
  (start len target_key:U32.t)
  requires pts_to prop_keys #pk s_keys
  returns res:U32.t
  ensures pts_to prop_keys #pk s_keys **
    pure (res == invalid_id \/ (U32.v res < U32.v n_props /\ U32.v res >= U32.v start /\ U32.v res < U32.v start + U32.v len))
{
  pts_to_len prop_keys #pk #s_keys;
  if (not (range_fits start len n_props)) {
    invalid_id
  } else {
    let mut i = 0ul;
    let mut found = invalid_id;
    while (U32.lt !i len && !found = invalid_id)
    invariant exists* (vi vf:U32.t).
      pts_to i vi ** pts_to found vf ** pts_to prop_keys #pk s_keys **
      pure (U32.v vi <= U32.v len /\
            (vf == invalid_id \/ (U32.v vf < U32.v n_props /\ U32.v vf >= U32.v start /\ U32.v vf < U32.v start + U32.v len)))
    decreases (U32.v len - U32.v !i)
    {
      let cur = !i;
      let idx = U32.add start cur;
      let k = prop_keys.(Size.uint32_to_sizet idx);
      if (k = target_key) {
        found := idx;
      };
      i := U32.add cur 1ul;
    };
    !found
  }
}

// Find a property key across members of a tk_intersection, returning its prop_keys index or invalid_id.
fn find_inter_prop
  (kinds:array U8.t) (#p_k:perm) (#s_k:FStar.Ghost.erased (Seq.seq U8.t))
  (data_a:array U32.t) (#p_a:perm) (#s_a:FStar.Ghost.erased (Seq.seq U32.t))
  (data_b:array U32.t) (#p_b:perm) (#s_b:FStar.Ghost.erased (Seq.seq U32.t))
  (elems:array U32.t) (#p_e:perm) (#s_e:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_keys:array U32.t) (#p_pk:perm) (#s_pk:FStar.Ghost.erased (Seq.seq U32.t))
  (n_types n_elems n_props da1 da2 target_key:U32.t)
  requires
    pts_to kinds #p_k s_k **
    pts_to data_a #p_a s_a **
    pts_to data_b #p_b s_b **
    pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk **
    pure (
      U32.v n_types <= Seq.length s_k /\
      U32.v n_types <= Seq.length s_a /\
      U32.v n_types <= Seq.length s_b /\
      U32.v n_elems <= Seq.length s_e /\
      U32.v n_props <= Seq.length s_pk
    )
  returns res:U32.t
  ensures
    pts_to kinds #p_k s_k **
    pts_to data_a #p_a s_a **
    pts_to data_b #p_b s_b **
    pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk **
    pure (res == invalid_id \/ U32.v res < U32.v n_props)
{
  pts_to_len kinds #p_k #s_k;
  pts_to_len data_a #p_a #s_a;
  pts_to_len data_b #p_b #s_b;
  pts_to_len elems #p_e #s_e;
  pts_to_len prop_keys #p_pk #s_pk;
  if (not (range_fits da1 da2 n_elems)) {
    invalid_id
  } else {
    let mut mj = 0ul;
    let mut found = invalid_id;
    while (U32.lt !mj da2 && !found = invalid_id)
    invariant exists* (vmj vfound:U32.t).
      pts_to mj vmj ** pts_to found vfound **
      pts_to kinds #p_k s_k ** pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b **
      pts_to elems #p_e s_e ** pts_to prop_keys #p_pk s_pk **
      pure (U32.v vmj <= U32.v da2 /\ (vfound == invalid_id \/ U32.v vfound < U32.v n_props))
    decreases (U32.v da2 - U32.v !mj)
    {
      let curm = !mj;
      let mem0 = elems.(Size.uint32_to_sizet (U32.add da1 curm));
      let fidx =
        if (valid_type_id mem0 n_types) {
          let mk0 = kinds.(Size.uint32_to_sizet mem0);
          let mb0 = data_b.(Size.uint32_to_sizet mem0);
          let mem = if ((mk0 = tk_nominal || mk0 = tk_type_param) && mb0 <> invalid_id && valid_type_id mb0 n_types) then mb0 else mem0;
          let mk = kinds.(Size.uint32_to_sizet mem);
          let ma = data_a.(Size.uint32_to_sizet mem);
          let mb = data_b.(Size.uint32_to_sizet mem);
          if (mk = tk_record) {
            find_prop prop_keys n_props ma mb target_key
          } else {
            invalid_id
          }
        } else {
          invalid_id
        };
      if (fidx <> invalid_id) {
        found := fidx;
      };
      mj := U32.add curm 1ul;
    };
    !found
  }
}

// Fuel-bounded structural subtype checker over flat arena arrays.
// Guaranteed memory-safe and terminating for all inputs.
#push-options "--z3rlimit 40"
fn rec is_subtype_coind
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
  (src dst co_s1 co_d1 co_s2 co_d2 co_s3 co_d3 co_s4 co_d4 fuel:U32.t)
  requires
    pts_to kinds #p_k s_k **
    pts_to flags #p_f s_f **
    pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a **
    pts_to data_b #p_b s_b **
    pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk **
    pts_to prop_types #p_pt s_pt **
    pts_to prop_flags #p_pf s_pf
  returns res:bool
  ensures
    pts_to kinds #p_k s_k **
    pts_to flags #p_f s_f **
    pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a **
    pts_to data_b #p_b s_b **
    pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk **
    pts_to prop_types #p_pt s_pt **
    pts_to prop_flags #p_pf s_pf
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
  let hit1 = (co_s1 <> invalid_id && src = co_s1 && dst = co_d1);
  let hit2 = (co_s2 <> invalid_id && src = co_s2 && dst = co_d2);
  let hit3 = (co_s3 <> invalid_id && src = co_s3 && dst = co_d3);
  let hit4 = (co_s4 <> invalid_id && src = co_s4 && dst = co_d4);
  let hit12 = hit1 || hit2;
  let hit34 = hit3 || hit4;
  let co_hit = hit12 || hit34;
  if (not (valid_type_id src n_types) || not (valid_type_id dst n_types)) {
    false
  } else if (src = dst || co_hit) {
    true
  } else if (fuel = 0ul) {
    false
  } else {
    let next_fuel = U32.sub fuel 1ul;
    assert (pure (U32.v next_fuel < U32.v fuel));
    let si = Size.uint32_to_sizet src;
    let di = Size.uint32_to_sizet dst;
    let ka = kinds.(si);
    let kb = kinds.(di);
    let fa = flags.(si);
    let fb = flags.(di);
    let ma = masks.(si);
    let mb = masks.(di);
    let da1 = data_a.(si);
    let da2 = data_b.(si);
    let db1 = data_a.(di);
    let db2 = data_b.(di);
    if (leaf_subtype ka kb ma mb da1 da2 db1 db2) {
      true
    } else if (ka = tk_any || ka = tk_unknown || kb = tk_never) {
      false
    } else if (kb = tk_nominal && U8.logand fb flag_alias <> 0uy && db2 <> invalid_id) {
      is_subtype_coind kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                       n_types n_elems n_props src db2 co_s1 co_d1 co_s2 co_d2 co_s3 co_d3 co_s4 co_d4 next_fuel
    } else if (ka = tk_union) {
      // A | B <: T iff every member of A | B is <: T
      if (not (range_fits da1 da2 n_elems) || da2 = 0ul) {
        false
      } else {
        let mut i = 0ul;
        let mut all_ok = true;
        while (U32.lt !i da2 && !all_ok)
        invariant exists* (vi:U32.t) (vok:bool).
          pts_to i vi ** pts_to all_ok vok **
          pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
          pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
          pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
          pure (U32.v vi <= U32.v da2)
        decreases (U32.v da2 - U32.v !i)
        {
          let cur = !i;
          let member = elems.(Size.uint32_to_sizet (U32.add da1 cur));
          let ok = is_subtype_coind kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                    n_types n_elems n_props member dst co_s1 co_d1 co_s2 co_d2 co_s3 co_d3 co_s4 co_d4 next_fuel;
          if (not ok) {
            all_ok := false;
          };
          i := U32.add cur 1ul;
        };
        !all_ok
      }
    } else if (kb = tk_intersection) {
      // S <: A & B iff S <: every member of A & B
      if (not (range_fits db1 db2 n_elems) || db2 = 0ul) {
        false
      } else {
        let mut i = 0ul;
        let mut all_ok = true;
        while (U32.lt !i db2 && !all_ok)
        invariant exists* (vi:U32.t) (vok:bool).
          pts_to i vi ** pts_to all_ok vok **
          pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
          pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
          pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
          pure (U32.v vi <= U32.v db2)
        decreases (U32.v db2 - U32.v !i)
        {
          let cur = !i;
          let member = elems.(Size.uint32_to_sizet (U32.add db1 cur));
          let ok = is_subtype_coind kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                    n_types n_elems n_props src member co_s1 co_d1 co_s2 co_d2 co_s3 co_d3 co_s4 co_d4 next_fuel;
          if (not ok) {
            all_ok := false;
          };
          i := U32.add cur 1ul;
        };
        !all_ok
      }
    } else if (kb = tk_union || ka = tk_intersection) {
      // S <: A | B iff S <: some member of A | B;
      // A & B <: T if some member of A & B is <: T (also tried when kb = tk_union).
      let mut any_ok = false;
      let mut i = 0ul;
      let mut j = 0ul;
      if (kb = tk_union && range_fits db1 db2 n_elems) {
        while (U32.lt !i db2 && not !any_ok)
        invariant exists* (vi:U32.t) (vok:bool).
          pts_to i vi ** pts_to any_ok vok **
          pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
          pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
          pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
          pure (U32.v vi <= U32.v db2)
        decreases (U32.v db2 - U32.v !i)
        {
          let cur = !i;
          let member = elems.(Size.uint32_to_sizet (U32.add db1 cur));
          let ok = is_subtype_coind kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                    n_types n_elems n_props src member co_s1 co_d1 co_s2 co_d2 co_s3 co_d3 co_s4 co_d4 next_fuel;
          if (ok) {
            any_ok := true;
          };
          i := U32.add cur 1ul;
        };
      };
      if (not !any_ok && ka = tk_intersection && range_fits da1 da2 n_elems) {
        while (U32.lt !j da2 && not !any_ok)
        invariant exists* (vj:U32.t) (vok:bool).
          pts_to j vj ** pts_to any_ok vok **
          pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
          pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
          pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
          pure (U32.v vj <= U32.v da2)
        decreases (U32.v da2 - U32.v !j)
        {
          let curj = !j;
          let member = elems.(Size.uint32_to_sizet (U32.add da1 curj));
          let ok = is_subtype_coind kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                    n_types n_elems n_props member dst co_s1 co_d1 co_s2 co_d2 co_s3 co_d3 co_s4 co_d4 next_fuel;
          if (ok) {
            any_ok := true;
          };
          j := U32.add curj 1ul;
        };
      };
      if (!any_ok) {
        true
      } else if (kb = tk_union && (ka = tk_type_param || ka = tk_nominal) && da2 <> invalid_id) {
        is_subtype_coind kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                         n_types n_elems n_props da2 dst co_s1 co_d1 co_s2 co_d2 co_s3 co_d3 co_s4 co_d4 next_fuel
      } else if (ka = tk_intersection && kb = tk_record && range_fits da1 da2 n_elems && range_fits db1 db2 n_props) {
        // Intersection-to-record structural subtyping: A & B <: { k_i: T_i } if every required property k_i
        // is satisfied by a member of A & B (and optional properties are either absent or compatible).
        let mut pi = 0ul;
        let mut all_ok = true;
        while (U32.lt !pi db2 && !all_ok)
        invariant exists* (vpi:U32.t) (vok:bool).
          pts_to pi vpi ** pts_to all_ok vok **
          pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
          pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
          pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
          pure (U32.v vpi <= U32.v db2)
        decreases (U32.v db2 - U32.v !pi)
        {
          let curp = !pi;
          let didx = Size.uint32_to_sizet (U32.add db1 curp);
          let dkey = prop_keys.(didx);
          let dtype = prop_types.(didx);
          let dflg = prop_flags.(didx);
          let d_opt = U8.logand dflg flag_optional <> 0uy;
          if (dkey = key_index_string || dkey = key_index_dollar) {
            all_ok := false;
          } else {
            let fidx = find_inter_prop kinds data_a data_b elems prop_keys n_types n_elems n_props da1 da2 dkey;
            if (fidx = invalid_id) {
              if (not d_opt) {
                all_ok := false;
              };
            } else {
              let sidx = Size.uint32_to_sizet fidx;
              let stype = prop_types.(sidx);
              let sflg = prop_flags.(sidx);
              let s_opt = U8.logand sflg flag_optional <> 0uy;
              if (s_opt && not d_opt) {
                all_ok := false;
              } else {
                let pok = is_subtype_coind kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                           n_types n_elems n_props stype dtype co_s1 co_d1 co_s2 co_d2 co_s3 co_d3 co_s4 co_d4 next_fuel;
                if (not pok) {
                  all_ok := false;
                };
              };
            };
          };
          pi := U32.add curp 1ul;
        };
        !all_ok
      } else {
        false
      }
    } else if (ka = tk_type_param && kb = tk_type_param && da1 = db1) {
      true
    } else if (ka = tk_type_param) {
      // T <: U if T has a constraint C and C <: U
      if (da2 = invalid_id) {
        false
      } else {
        is_subtype_coind kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                         n_types n_elems n_props da2 dst co_s1 co_d1 co_s2 co_d2 co_s3 co_d3 co_s4 co_d4 next_fuel
      }
    } else if (ka = tk_record && U8.logand fa flag_mapped_propkey_any <> 0uy && kb = tk_type_param && db2 <> invalid_id && valid_type_id db2 n_types) {
      // TS mapped-type-to-type-param rule (relater.go:3455): Record<PropertyKey, any> <: S when S extends Record<PropertyKey, any>.
      let dck = kinds.(Size.uint32_to_sizet db2);
      let dcf = flags.(Size.uint32_to_sizet db2);
      (dck = tk_record && U8.logand dcf flag_mapped_propkey_any <> 0uy)
    } else if (ka = tk_array && kb = tk_array) {
      if (not (readonly_compat fa fb)) {
        false
      } else {
        is_subtype_coind kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                         n_types n_elems n_props da1 db1 co_s1 co_d1 co_s2 co_d2 co_s3 co_d3 co_s4 co_d4 next_fuel
      }
    } else if (ka = tk_tuple && kb = tk_array) {
      if (not (readonly_compat fa fb) || not (range_fits da1 da2 n_elems)) {
        false
      } else {
        let mut i = 0ul;
        let mut all_ok = true;
        while (U32.lt !i da2 && !all_ok)
        invariant exists* (vi:U32.t) (vok:bool).
          pts_to i vi ** pts_to all_ok vok **
          pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
          pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
          pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
          pure (U32.v vi <= U32.v da2)
        decreases (U32.v da2 - U32.v !i)
        {
          let cur = !i;
          let elem = elems.(Size.uint32_to_sizet (U32.add da1 cur));
          let ok = is_subtype_coind kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                    n_types n_elems n_props elem db1 co_s1 co_d1 co_s2 co_d2 co_s3 co_d3 co_s4 co_d4 next_fuel;
          if (not ok) {
            all_ok := false;
          };
          i := U32.add cur 1ul;
        };
        !all_ok
      }
    } else if (ka = tk_tuple && kb = tk_tuple) {
      let src_has_rest = U8.logand fa flag_rest <> 0uy;
      let dst_has_rest = U8.logand fb flag_rest <> 0uy;
      let dst_has_opt = U8.logand fb flag_optional <> 0uy;
      if (not (readonly_compat fa fb) || not (range_fits da1 da2 n_elems) || not (range_fits db1 db2 n_elems)) {
        false
      } else if (dst_has_rest && not src_has_rest && U32.gte db2 1ul) {
        let fixed = U32.sub db2 1ul;
        let rest_tid = elems.(Size.uint32_to_sizet (U32.add db1 fixed));
        let min_ok =
          if dst_has_opt then
            U64.lte mb (FStar.Int.Cast.uint32_to_uint64 da2)
          else
            U32.gte da2 fixed;
        if (not min_ok || not (valid_type_id rest_tid n_types)) {
          false
        } else {
          let rk = kinds.(Size.uint32_to_sizet rest_tid);
          let rest_elem = if rk = tk_array then data_a.(Size.uint32_to_sizet rest_tid) else rest_tid;
          let mut i = 0ul;
          let mut all_ok = true;
          while (U32.lt !i da2 && !all_ok)
          invariant exists* (vi:U32.t) (vok:bool).
            pts_to i vi ** pts_to all_ok vok **
            pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
            pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
            pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
            pure (U32.v vi <= U32.v da2)
          decreases (U32.v da2 - U32.v !i)
          {
            let cur = !i;
            let se = elems.(Size.uint32_to_sizet (U32.add da1 cur));
            let de = if U32.lt cur fixed then elems.(Size.uint32_to_sizet (U32.add db1 cur)) else rest_elem;
            let ok = is_subtype_coind kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                      n_types n_elems n_props se de co_s1 co_d1 co_s2 co_d2 co_s3 co_d3 co_s4 co_d4 next_fuel;
            if (not ok) {
              all_ok := false;
            };
            i := U32.add cur 1ul;
          };
          !all_ok
        }
      } else {
        let len_ok =
          if dst_has_opt then
            U64.lte mb (FStar.Int.Cast.uint32_to_uint64 da2) && U32.lte da2 db2
          else
            da2 = db2;
        if (not len_ok) {
          false
        } else {
          let mut i = 0ul;
          let mut all_ok = true;
          while (U32.lt !i da2 && !all_ok)
          invariant exists* (vi:U32.t) (vok:bool).
            pts_to i vi ** pts_to all_ok vok **
            pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
            pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
            pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
            pure (U32.v vi <= U32.v da2)
          decreases (U32.v da2 - U32.v !i)
          {
            let cur = !i;
            let se = elems.(Size.uint32_to_sizet (U32.add da1 cur));
            let de = elems.(Size.uint32_to_sizet (U32.add db1 cur));
            let ok = is_subtype_coind kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                      n_types n_elems n_props se de co_s1 co_d1 co_s2 co_d2 co_s3 co_d3 co_s4 co_d4 next_fuel;
            if (not ok) {
              all_ok := false;
            };
            i := U32.add cur 1ul;
          };
          !all_ok
        }
      }
    } else if (ka = tk_record && kb = tk_record) {
      if (not (range_fits da1 da2 n_props) || not (range_fits db1 db2 n_props)) {
        false
      } else {
        let all_full = (co_s1 <> invalid_id && co_s2 <> invalid_id && co_s3 <> invalid_id && co_s4 <> invalid_id);
        let fill2 = (co_s1 <> invalid_id && co_s2 = invalid_id);
        let fill3 = (co_s1 <> invalid_id && co_s2 <> invalid_id && co_s3 = invalid_id);
        let fill4 = (co_s1 <> invalid_id && co_s2 <> invalid_id && co_s3 <> invalid_id && co_s4 = invalid_id);
        let n_s1 = if all_full then co_s2 else if co_s1 = invalid_id then src else co_s1;
        let n_d1 = if all_full then co_d2 else if co_s1 = invalid_id then dst else co_d1;
        let n_s2 = if all_full then co_s3 else if fill2 then src else co_s2;
        let n_d2 = if all_full then co_d3 else if fill2 then dst else co_d2;
        let n_s3 = if all_full then co_s4 else if fill3 then src else co_s3;
        let n_d3 = if all_full then co_d4 else if fill3 then dst else co_d3;
        let n_s4 = if all_full || fill4 then src else co_s4;
        let n_d4 = if all_full || fill4 then dst else co_d4;
        let mut i = 0ul;
        let mut j = 0ul;
        let mut all_ok = true;
        while (U32.lt !i db2 && !all_ok)
        invariant exists* (vi:U32.t) (vj0:U32.t) (vok:bool).
          pts_to i vi ** pts_to j vj0 ** pts_to all_ok vok **
          pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
          pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
          pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
          pure (U32.v vi <= U32.v db2)
        decreases (U32.v db2 - U32.v !i)
        {
          let cur = !i;
          let didx = Size.uint32_to_sizet (U32.add db1 cur);
          let dkey = prop_keys.(didx);
          let dtype = prop_types.(didx);
          let dflg = prop_flags.(didx);
          let d_opt = U8.logand dflg flag_optional <> 0uy;
          let found = find_prop prop_keys n_props da1 da2 dkey;
          if (found = invalid_id) {
            if (dkey = key_index_string || dkey = key_index_dollar) {
              j := 0ul;
              while (U32.lt !j da2 && !all_ok)
              invariant exists* (vj:U32.t) (vok2:bool).
                pts_to j vj ** pts_to all_ok vok2 **
                pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
                pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
                pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
                pure (U32.v vj <= U32.v da2)
              decreases (U32.v da2 - U32.v !j)
              {
                let curj = !j;
                let sidxj = Size.uint32_to_sizet (U32.add da1 curj);
                let skeyj = prop_keys.(sidxj);
                let sflgj = prop_flags.(sidxj);
                if (dkey = key_index_string || skeyj = key_index_string || U8.logand sflgj flag_dollar_key <> 0uy) {
                  let stype = prop_types.(sidxj);
                  let ok = is_subtype_coind kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                            n_types n_elems n_props stype dtype n_s1 n_d1 n_s2 n_d2 n_s3 n_d3 n_s4 n_d4 next_fuel;
                  if (not ok) {
                    all_ok := false;
                  };
                };
                j := U32.add curj 1ul;
              };
            } else if (not d_opt) {
              all_ok := false;
            };
          } else {
            let sidx = Size.uint32_to_sizet found;
            let stype = prop_types.(sidx);
            let sflg = prop_flags.(sidx);
            let s_opt = U8.logand sflg flag_optional <> 0uy;
            if (s_opt && not d_opt) {
              all_ok := false;
            } else {
              let ok = is_subtype_coind kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                        n_types n_elems n_props stype dtype n_s1 n_d1 n_s2 n_d2 n_s3 n_d3 n_s4 n_d4 next_fuel;
              if (not ok) {
                all_ok := false;
              };
            };
          };
          i := U32.add cur 1ul;
        };
        !all_ok
      }
    } else if (ka = tk_prim && ma = 256uL && kb = tk_record && db2 = 1ul && range_fits db1 1ul n_props) {
      let didx = Size.uint32_to_sizet db1;
      let dkey = prop_keys.(didx);
      let dtype = prop_types.(didx);
      if (dkey = key_index_string && valid_type_id dtype n_types) {
        let dk = kinds.(Size.uint32_to_sizet dtype);
        (dk = tk_unknown || dk = tk_any)
      } else {
        false
      }
    } else if ((ka = tk_array || ka = tk_tuple) && kb = tk_record && db2 = 1ul && range_fits db1 1ul n_props) {
      // TS indexSignaturesRelatedTo (relater.go:4610): non-primitive array/tuple <: { [x: string]: any }.
      let didx = Size.uint32_to_sizet db1;
      let dkey = prop_keys.(didx);
      let dtype = prop_types.(didx);
      if (dkey = key_index_string && valid_type_id dtype n_types) {
        let dk = kinds.(Size.uint32_to_sizet dtype);
        (dk = tk_any)
      } else {
        false
      }
    } else if (ka = tk_function && kb = tk_record && range_fits db1 db2 n_props) {
      let mut i = 0ul;
      let mut all_opt = true;
      while (U32.lt !i db2 && !all_opt)
      invariant exists* (vi:U32.t) (vok:bool).
        pts_to i vi ** pts_to all_opt vok **
        pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
        pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
        pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
        pure (U32.v vi <= U32.v db2)
      decreases (U32.v db2 - U32.v !i)
      {
        let cur = !i;
        let dflg = prop_flags.(Size.uint32_to_sizet (U32.add db1 cur));
        if (U8.logand dflg flag_optional = 0uy) {
          all_opt := false;
        };
        i := U32.add cur 1ul;
      };
      !all_opt
    } else if (ka = tk_function && kb = tk_function) {
      // elems[start..start+param_count-1] = params, elems[start+param_count] = return type
      // masks[id] = required_param_count (lower 32 bits)
      if (U8.logand fb flag_any_func <> 0uy) {
        true
      } else if (U32.eq da2 0xfffffffful || U32.eq db2 0xfffffffful) {
        false
      } else {
        let sa_total = U32.add da2 1ul;
        let sb_total = U32.add db2 1ul;
        if (not (range_fits da1 sa_total n_elems) || not (range_fits db1 sb_total n_elems)) {
          false
        } else if (U8.logand fb flag_rest = 0uy && U64.gt ma (FStar.Int.Cast.uint32_to_uint64 db2)) {
          // Source requires more parameters than target provides
          false
        } else {
          assert (pure (U32.v da1 + U32.v da2 < U32.v n_elems /\ U32.v db1 + U32.v db2 < U32.v n_elems));
          let s_ret = elems.(Size.uint32_to_sizet (U32.add da1 da2));
          let d_ret = elems.(Size.uint32_to_sizet (U32.add db1 db2));
          let mut ret_ok = false;
          if (valid_type_id d_ret n_types) {
            let dk = kinds.(Size.uint32_to_sizet d_ret);
            let dm = masks.(Size.uint32_to_sizet d_ret);
            if (dk = tk_prim && dm = 3uL) {
              ret_ok := true;
            };
          };
          if (not !ret_ok) {
            let rok = is_subtype_coind kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                       n_types n_elems n_props s_ret d_ret co_s1 co_d1 co_s2 co_d2 co_s3 co_d3 co_s4 co_d4 next_fuel;
            ret_ok := rok;
          };
          if (not !ret_ok) {
            false
          } else {
            let n_check = if U8.logand fb flag_rest <> 0uy && U32.gt db2 0ul && U32.gt da2 db2 then da2
                          else if U8.logand fa flag_rest <> 0uy && U32.gt da2 0ul && U32.gt db2 da2 then db2
                          else if U32.lt da2 db2 then da2 else db2;
            let mut i = 0ul;
            let mut try_cov = false;
            let is_bivariant = (U8.logand fa flag_method <> 0uy) || (U8.logand fb flag_method <> 0uy);
            let mut all_ok = true;
            while (U32.lt !i n_check && !all_ok)
            invariant exists* (vi:U32.t) (vcov:bool) (vok:bool).
              pts_to i vi ** pts_to try_cov vcov ** pts_to all_ok vok **
              pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
              pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
              pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
              pure (U32.v vi <= U32.v n_check)
            decreases (2 * (U32.v n_check - U32.v !i) + (if !try_cov then 0 else 1))
            {
              let cur = !i;
              let cov = !try_cov;
              let sp_idx = if U32.lt cur da2 then cur else U32.sub da2 1ul;
              let sp = elems.(Size.uint32_to_sizet (U32.add da1 sp_idx));
              let dp_idx = if U32.lt cur db2 then cur else U32.sub db2 1ul;
              let dp = elems.(Size.uint32_to_sizet (U32.add db1 dp_idx));
              let lhs = if cov then sp else dp;
              let rhs = if cov then dp else sp;
              // Contravariant parameter check: dp <: sp (bivariant for method signatures, matching TS strictFunctionTypes)
              let ok = is_subtype_coind kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                        n_types n_elems n_props lhs rhs co_s1 co_d1 co_s2 co_d2 co_s3 co_d3 co_s4 co_d4 next_fuel;
              if (ok) {
                try_cov := false;
                i := U32.add cur 1ul;
              } else if (not cov && is_bivariant) {
                try_cov := true;
              } else {
                all_ok := false;
                i := n_check;
              };
            };
            !all_ok
          }
        }
      }
    } else if (ka = tk_nominal) {
      // Nominal subtype: same symbol id with covariant type arg, or walk structural base_id
      if (kb = tk_nominal && da1 = db1) {
        if (mb = 0xffffffffuL) {
          true
        } else if (ma = 0xffffffffuL) {
          false
        } else if (U64.gt ma 0xffffffffuL || U64.gt mb 0xffffffffuL) {
          false
        } else {
          let sa_arg = FStar.Int.Cast.uint64_to_uint32 ma;
          let sb_arg = FStar.Int.Cast.uint64_to_uint32 mb;
          is_subtype_coind kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                           n_types n_elems n_props sa_arg sb_arg co_s1 co_d1 co_s2 co_d2 co_s3 co_d3 co_s4 co_d4 next_fuel
        }
      } else if (da2 <> invalid_id) {
        is_subtype_coind kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                         n_types n_elems n_props da2 dst co_s1 co_d1 co_s2 co_d2 co_s3 co_d3 co_s4 co_d4 next_fuel
      } else {
        false
      }
    } else {
      false
    }
  }
}

fn is_subtype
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
  (src dst fuel:U32.t)
  requires
    pts_to kinds #p_k s_k **
    pts_to flags #p_f s_f **
    pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a **
    pts_to data_b #p_b s_b **
    pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk **
    pts_to prop_types #p_pt s_pt **
    pts_to prop_flags #p_pf s_pf
  returns res:bool
  ensures
    pts_to kinds #p_k s_k **
    pts_to flags #p_f s_f **
    pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a **
    pts_to data_b #p_b s_b **
    pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk **
    pts_to prop_types #p_pt s_pt **
    pts_to prop_flags #p_pf s_pf
{
  is_subtype_coind kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                   n_types n_elems n_props src dst invalid_id invalid_id invalid_id invalid_id invalid_id invalid_id invalid_id invalid_id fuel
}
#pop-options
