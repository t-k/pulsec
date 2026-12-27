module PulsecStmtCheck
#lang-pulse

open Pulse.Lib.Pervasives
open Pulse.Lib.Array
module S = PulsecTypeSets
module IR = PulsecTypeIR
module U8 = FStar.UInt8
module U32 = FStar.UInt32
module Size = FStar.SizeT
module Seq = FStar.Seq

inline_for_extraction let op_decl            : (v:U8.t{U8.v v == 0})  = 0uy
inline_for_extraction let op_assign          : (v:U8.t{U8.v v == 1})  = 1uy
inline_for_extraction let op_check_subtype   : (v:U8.t{U8.v v == 2})  = 2uy
inline_for_extraction let op_check_var       : (v:U8.t{U8.v v == 3})  = 3uy
inline_for_extraction let op_narrow          : (v:U8.t{U8.v v == 4})  = 4uy
inline_for_extraction let op_widen_var       : (v:U8.t{U8.v v == 5})  = 5uy
inline_for_extraction let op_scope_push      : (v:U8.t{U8.v v == 6})  = 6uy
inline_for_extraction let op_scope_pop       : (v:U8.t{U8.v v == 7})  = 7uy
inline_for_extraction let op_exit            : (v:U8.t{U8.v v == 8})  = 8uy
inline_for_extraction let op_set_reachable   : (v:U8.t{U8.v v == 9})  = 9uy
inline_for_extraction let op_mark_used       : (v:U8.t{U8.v v == 10}) = 10uy

inline_for_extraction let vf_mutable         : (v:U8.t{U8.v v == 1})  = 1uy
inline_for_extraction let vf_used            : (v:U8.t{U8.v v == 2})  = 2uy
inline_for_extraction let vf_active          : (v:U8.t{U8.v v == 4})  = 4uy
inline_for_extraction let vf_keep_wide       : (v:U8.t{U8.v v == 8})  = 8uy
inline_for_extraction let vf_require_used    : (v:U8.t{U8.v v == 16}) = 16uy

inline_for_extraction let max_scope_depth    : (v:U8.t{U8.v v == 32}) = 32uy

module GR = Pulse.Lib.GhostReference

// TypeIR exposes no pure subtype theorem. Record the actual call at this
// boundary so the statement proof can check graph contents and bounds, operands, fuel and answer.
type graph_snapshot = {
  kinds_seq:Seq.seq U8.t;
  flags_seq:Seq.seq U8.t;
  masks_seq:Seq.seq S.mask;
  starts_seq:Seq.seq U32.t;
  lengths_seq:Seq.seq U32.t;
  elems_seq:Seq.seq U32.t;
  keys_seq:Seq.seq U32.t;
  types_seq:Seq.seq U32.t;
  attrs_seq:Seq.seq U8.t
}

let snapshot (k f:Seq.seq U8.t) (m:Seq.seq S.mask) (a b e pk pt:Seq.seq U32.t) (pf:Seq.seq U8.t) =
  { kinds_seq=k; flags_seq=f; masks_seq=m; starts_seq=a; lengths_seq=b;
    elems_seq=e; keys_seq=pk; types_seq=pt; attrs_seq=pf }

type observation = option (graph_snapshot & U32.t & U32.t & U32.t & U32.t & U32.t & U32.t & bool)

fn query_subtype
  (#query:GR.ref observation)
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
  requires GR.pts_to query None **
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
  ensures GR.pts_to query (Some (snapshot s_k s_f s_m s_a s_b s_e s_pk s_pt s_pf, n_types, n_elems, n_props, src, dst, fuel, res)) **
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
  let res = IR.is_subtype kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                          n_types n_elems n_props src dst fuel;
  GR.write query (Some (snapshot s_k s_f s_m s_a s_b s_e s_pk s_pt s_pf, n_types, n_elems, n_props, src, dst, fuel, res));
  res
}

let at_slot (#t:Type0) (xs:Seq.seq t) (i:nat) (fallback:t) : t =
  if i < Seq.length xs then Seq.index xs i else fallback

let put (#t:Type0) (xs:Seq.seq t) (i:nat) (x:t) : Seq.seq t =
  if i < Seq.length xs then Seq.upd xs i x else xs

let active (fl:U8.t) = U8.logand fl vf_active <> 0uy

let rec clear_prefix (xs:Seq.seq U8.t) (n:nat) : Tot (Seq.seq U8.t) (decreases n) =
  if n = 0 then xs else put (clear_prefix xs (n-1)) (n-1) 0uy

let rec pop_spec (xs ds:Seq.seq U8.t) (dp:U8.t) (n:nat)
  : Tot (bool & Seq.seq U8.t) (decreases n) =
  if n = 0 then (true, xs) else
  let (ok, cur) = pop_spec xs ds dp (n-1) in
  let fl = at_slot cur (n-1) 0uy in
  if active fl && at_slot ds (n-1) 0uy = dp then
    (ok && (U8.logand fl vf_require_used = 0uy || U8.logand fl vf_used <> 0uy), put cur (n-1) 0uy)
  else (ok, cur)

fn pop_scope
  (var_flags:array U8.t) (#s_vf:FStar.Ghost.erased (Seq.seq U8.t))
  (var_depth:array U8.t) (#p_vd:perm) (#s_vd:FStar.Ghost.erased (Seq.seq U8.t))
  (n_vars:U32.t{U32.v n_vars <= Seq.length s_vf /\ U32.v n_vars <= Seq.length s_vd})
  (depth:U8.t)
  requires pts_to var_flags s_vf ** pts_to var_depth #p_vd s_vd
  returns ok:bool
  ensures exists* s_vf'.
    pts_to var_flags s_vf' ** pts_to var_depth #p_vd s_vd **
    pure ((ok, s_vf') == pop_spec s_vf s_vd depth (U32.v n_vars) /\ Seq.length s_vf' == Seq.length s_vf)
{
  pts_to_len var_flags;
  pts_to_len var_depth #p_vd #s_vd;
  let mut i = 0ul;
  let mut all_ok = true;
  while (U32.lt !i n_vars)
  invariant exists* (vi:U32.t) (vok:bool) cur_vf.
    pts_to i vi ** pts_to all_ok vok **
    pts_to var_flags cur_vf ** pts_to var_depth #p_vd s_vd **
    pure ((vok, cur_vf) == pop_spec s_vf s_vd depth (U32.v vi) /\ U32.v vi <= U32.v n_vars /\ Seq.length cur_vf == Seq.length s_vf)
  decreases (U32.v n_vars - U32.v !i)
  {
    let cur = !i;
    let idx = Size.uint32_to_sizet cur;
    let fl = var_flags.(idx);
    let dp = var_depth.(idx);
    let is_active = U8.logand fl vf_active <> 0uy;
    if (is_active && dp = depth) {
      let req_use = U8.logand fl vf_require_used <> 0uy;
      let was_used = U8.logand fl vf_used <> 0uy;
      if (req_use && not was_used) {
        all_ok := false;
      };
      var_flags.(idx) <- 0uy;
    };
    i := U32.add cur 1ul;
  };
  !all_ok
}

let subtype_spec (g:graph_snapshot) (nt ne np a b c fuel:U32.t) (q:observation) (ok:bool) : prop =
  if not (IR.valid_type_id a nt) || not (IR.valid_type_id b nt) ||
     (c = 0ul && at_slot g.kinds_seq (U32.v a) 0uy = IR.tk_never)
  then q == None /\ ok == false
  else q == Some (g, nt, ne, np, a, b, fuel, ok)

let decl_spec (g:graph_snapshot) (nt ne np nv a b c fuel:U32.t) (dp:U8.t) (q:observation) (ok:bool)
  (dt ft:Seq.seq U32.t) (vf vd:Seq.seq U8.t)
  (dt' ft':Seq.seq U32.t) (vf' vd':Seq.seq U8.t) : prop =
  let i = U32.v a in
  let init = U32.div c 256ul in
  let fl = FStar.Int.Cast.uint32_to_uint8 (U32.rem c 256ul) in
  (if U32.gte a nv || not (IR.valid_type_id b nt) || not (IR.valid_type_id init nt) ||
      active (at_slot vf i 0uy)
   then q == None /\ ok == false
   else q == Some (g, nt, ne, np, init, b, fuel, ok)) /\
  (if ok then
     dt' == put dt i b /\ ft' == put ft i (if U8.logand fl vf_keep_wide <> 0uy then b else init) /\
     vf' == put vf i (U8.logor fl vf_active) /\ vd' == put vd i dp
   else dt' == dt /\ ft' == ft /\ vf' == vf /\ vd' == vd)

let assign_spec (g:graph_snapshot) (nt ne np nv a b c fuel:U32.t) (q:observation) (ok:bool)
  (dt ft:Seq.seq U32.t) (vf:Seq.seq U8.t) (ft':Seq.seq U32.t) : prop =
  let i = U32.v a in
  let fl = at_slot vf i 0uy in
  (if U32.gte a nv || not (IR.valid_type_id b nt) || not (active fl) || U8.logand fl vf_mutable = 0uy
   then q == None /\ ok == false
   else q == Some (g, nt, ne, np, b, at_slot dt i 0ul, fuel, ok)) /\
  ft' == (if ok then put ft i (if c = 0ul then b else at_slot ft i 0ul) else ft)

let var_spec (g:graph_snapshot) (nt ne np nv a b c fuel:U32.t) (q:observation) (ok:bool)
  (ft:Seq.seq U32.t) (vf vf':Seq.seq U8.t) : prop =
  let i = U32.v a in
  let fl = at_slot vf i 0uy in
  if U32.gte a nv || not (IR.valid_type_id b nt) || not (active fl)
  then q == None /\ ok == false /\ vf' == vf
  else vf' == put vf i (U8.logor fl vf_used) /\
       subtype_spec g nt ne np (at_slot ft i 0ul) b c fuel q ok

let misc_spec (nt nv:U32.t) (op:U8.t) (a b:U32.t) (ok:bool)
  (dt ft:Seq.seq U32.t) (vf:Seq.seq U8.t) (ft':Seq.seq U32.t) (vf':Seq.seq U8.t) : prop =
  let i = U32.v a in
  let fl = at_slot vf i 0uy in
  if U32.lt a nv && op = op_narrow && active fl && IR.valid_type_id b nt then
    ok == true /\ ft' == put ft i b /\ vf' == vf
  else if U32.lt a nv && op = op_widen_var then
    ok == true /\ vf' == vf /\ ft' == put ft i
      (if active fl && U8.logand fl vf_mutable <> 0uy then at_slot dt i 0ul else at_slot ft i 0ul)
  else if U32.lt a nv && op = op_mark_used && active fl then
    ok == true /\ ft' == ft /\ vf' == put vf i (U8.logor fl vf_used)
  else ok == false /\ ft' == ft /\ vf' == vf

fn exec_decl
  (#query:GR.ref observation)
  (kinds:array U8.t) (#p_k:perm) (#s_k:FStar.Ghost.erased (Seq.seq U8.t))
  (flags:array U8.t) (#p_f:perm) (#s_f:FStar.Ghost.erased (Seq.seq U8.t))
  (masks:array S.mask) (#p_m:perm) (#s_m:FStar.Ghost.erased (Seq.seq S.mask))
  (data_a:array U32.t) (#p_a:perm) (#s_a:FStar.Ghost.erased (Seq.seq U32.t))
  (data_b:array U32.t) (#p_b:perm) (#s_b:FStar.Ghost.erased (Seq.seq U32.t))
  (elems:array U32.t) (#p_e:perm) (#s_e:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_keys:array U32.t) (#p_pk:perm) (#s_pk:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_types:array U32.t) (#p_pt:perm) (#s_pt:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_flags:array U8.t) (#p_pf:perm) (#s_pf:FStar.Ghost.erased (Seq.seq U8.t))
  (decl_types:array U32.t) (#s_dt:FStar.Ghost.erased (Seq.seq U32.t))
  (flow_types:array U32.t) (#s_ft:FStar.Ghost.erased (Seq.seq U32.t))
  (var_flags:array U8.t) (#s_vf:FStar.Ghost.erased (Seq.seq U8.t))
  (var_depth:array U8.t) (#s_vd:FStar.Ghost.erased (Seq.seq U8.t))
  (n_types:U32.t{U32.v n_types <= Seq.length s_k /\ U32.v n_types <= Seq.length s_f /\
                 U32.v n_types <= Seq.length s_m /\ U32.v n_types <= Seq.length s_a /\
                 U32.v n_types <= Seq.length s_b})
  (n_elems:U32.t{U32.v n_elems <= Seq.length s_e})
  (n_props:U32.t{U32.v n_props <= Seq.length s_pk /\ U32.v n_props <= Seq.length s_pt /\
                 U32.v n_props <= Seq.length s_pf})
  (n_vars:U32.t{U32.v n_vars <= Seq.length s_dt /\ U32.v n_vars <= Seq.length s_ft /\
                U32.v n_vars <= Seq.length s_vf /\ U32.v n_vars <= Seq.length s_vd})
  (slot decl_tid packed_init depth:U32.t) (cur_depth:U8.t) (fuel:U32.t)
  requires GR.pts_to query None **
    pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
    pts_to decl_types s_dt ** pts_to flow_types s_ft ** pts_to var_flags s_vf ** pts_to var_depth s_vd
  returns ok:bool
  ensures exists* s_dt' s_ft' s_vf' s_vd' (q:observation).
    GR.pts_to query q ** pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
    pts_to decl_types s_dt' ** pts_to flow_types s_ft' ** pts_to var_flags s_vf' ** pts_to var_depth s_vd' **
    pure (decl_spec (snapshot s_k s_f s_m s_a s_b s_e s_pk s_pt s_pf) n_types n_elems n_props n_vars slot decl_tid packed_init fuel cur_depth q ok s_dt s_ft s_vf s_vd s_dt' s_ft' s_vf' s_vd' /\
          Seq.length s_dt' == Seq.length s_dt /\ Seq.length s_ft' == Seq.length s_ft /\
          Seq.length s_vf' == Seq.length s_vf /\ Seq.length s_vd' == Seq.length s_vd)
{
  let _ = depth;
  pts_to_len decl_types;
  pts_to_len flow_types;
  pts_to_len var_flags;
  pts_to_len var_depth;
  let fl = FStar.Int.Cast.uint32_to_uint8 (U32.rem packed_init 256ul);
  let init_tid = U32.div packed_init 256ul;
  if (U32.gte slot n_vars || not (IR.valid_type_id decl_tid n_types) || not (IR.valid_type_id init_tid n_types)) {
    false
  } else {
    let sidx = Size.uint32_to_sizet slot;
    let cur_fl = var_flags.(sidx);
    if (U8.logand cur_fl vf_active <> 0uy) {
      false
    } else {
      let sub_ok = query_subtype #query kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                 n_types n_elems n_props init_tid decl_tid fuel;
      if (not sub_ok) {
        false
      } else {
        let keep_wide = U8.logand fl vf_keep_wide <> 0uy;
        let start_flow = if keep_wide then decl_tid else init_tid;
        decl_types.(sidx) <- decl_tid;
        flow_types.(sidx) <- start_flow;
        var_flags.(sidx) <- U8.logor fl vf_active;
        var_depth.(sidx) <- cur_depth;
        true
      }
    }
  }
}

fn exec_assign
  (#query:GR.ref observation)
  (kinds:array U8.t) (#p_k:perm) (#s_k:FStar.Ghost.erased (Seq.seq U8.t))
  (flags:array U8.t) (#p_f:perm) (#s_f:FStar.Ghost.erased (Seq.seq U8.t))
  (masks:array S.mask) (#p_m:perm) (#s_m:FStar.Ghost.erased (Seq.seq S.mask))
  (data_a:array U32.t) (#p_a:perm) (#s_a:FStar.Ghost.erased (Seq.seq U32.t))
  (data_b:array U32.t) (#p_b:perm) (#s_b:FStar.Ghost.erased (Seq.seq U32.t))
  (elems:array U32.t) (#p_e:perm) (#s_e:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_keys:array U32.t) (#p_pk:perm) (#s_pk:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_types:array U32.t) (#p_pt:perm) (#s_pt:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_flags:array U8.t) (#p_pf:perm) (#s_pf:FStar.Ghost.erased (Seq.seq U8.t))
  (decl_types:array U32.t) (#p_dt:perm) (#s_dt:FStar.Ghost.erased (Seq.seq U32.t))
  (flow_types:array U32.t) (#s_ft:FStar.Ghost.erased (Seq.seq U32.t))
  (var_flags:array U8.t) (#p_vf:perm) (#s_vf:FStar.Ghost.erased (Seq.seq U8.t))
  (n_types:U32.t{U32.v n_types <= Seq.length s_k /\ U32.v n_types <= Seq.length s_f /\
                 U32.v n_types <= Seq.length s_m /\ U32.v n_types <= Seq.length s_a /\
                 U32.v n_types <= Seq.length s_b})
  (n_elems:U32.t{U32.v n_elems <= Seq.length s_e})
  (n_props:U32.t{U32.v n_props <= Seq.length s_pk /\ U32.v n_props <= Seq.length s_pt /\
                 U32.v n_props <= Seq.length s_pf})
  (n_vars:U32.t{U32.v n_vars <= Seq.length s_dt /\ U32.v n_vars <= Seq.length s_ft /\
                U32.v n_vars <= Seq.length s_vf})
  (slot rhs_tid is_closure fuel:U32.t)
  requires GR.pts_to query None **
    pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
    pts_to decl_types #p_dt s_dt ** pts_to flow_types s_ft ** pts_to var_flags #p_vf s_vf
  returns ok:bool
  ensures exists* s_ft' (q:observation).
    GR.pts_to query q ** pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
    pts_to decl_types #p_dt s_dt ** pts_to flow_types s_ft' ** pts_to var_flags #p_vf s_vf **
    pure (assign_spec (snapshot s_k s_f s_m s_a s_b s_e s_pk s_pt s_pf) n_types n_elems n_props n_vars slot rhs_tid is_closure fuel q ok s_dt s_ft s_vf s_ft' /\
          Seq.length s_ft' == Seq.length s_ft)
{
  pts_to_len decl_types #p_dt #s_dt;
  pts_to_len flow_types;
  pts_to_len var_flags #p_vf #s_vf;
  if (U32.gte slot n_vars || not (IR.valid_type_id rhs_tid n_types)) {
    false
  } else {
    let sidx = Size.uint32_to_sizet slot;
    let cur_fl = var_flags.(sidx);
    let is_act = U8.logand cur_fl vf_active <> 0uy;
    let is_mut = U8.logand cur_fl vf_mutable <> 0uy;
    if (not is_act || not is_mut) {
      false
    } else {
      let dt = decl_types.(sidx);
      let sub_ok = query_subtype #query kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                                 n_types n_elems n_props rhs_tid dt fuel;
      if (not sub_ok) {
        false
      } else {
        let prev_ft = flow_types.(sidx);
        let next_ft = if is_closure = 0ul then rhs_tid else prev_ft;
        flow_types.(sidx) <- next_ft;
        true
      }
    }
  }
}

fn exec_check_var
  (#query:GR.ref observation)
  (kinds:array U8.t) (#p_k:perm) (#s_k:FStar.Ghost.erased (Seq.seq U8.t))
  (flags:array U8.t) (#p_f:perm) (#s_f:FStar.Ghost.erased (Seq.seq U8.t))
  (masks:array S.mask) (#p_m:perm) (#s_m:FStar.Ghost.erased (Seq.seq S.mask))
  (data_a:array U32.t) (#p_a:perm) (#s_a:FStar.Ghost.erased (Seq.seq U32.t))
  (data_b:array U32.t) (#p_b:perm) (#s_b:FStar.Ghost.erased (Seq.seq U32.t))
  (elems:array U32.t) (#p_e:perm) (#s_e:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_keys:array U32.t) (#p_pk:perm) (#s_pk:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_types:array U32.t) (#p_pt:perm) (#s_pt:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_flags:array U8.t) (#p_pf:perm) (#s_pf:FStar.Ghost.erased (Seq.seq U8.t))
  (flow_types:array U32.t) (#p_ft:perm) (#s_ft:FStar.Ghost.erased (Seq.seq U32.t))
  (var_flags:array U8.t) (#s_vf:FStar.Ghost.erased (Seq.seq U8.t))
  (n_types:U32.t{U32.v n_types <= Seq.length s_k /\ U32.v n_types <= Seq.length s_f /\
                 U32.v n_types <= Seq.length s_m /\ U32.v n_types <= Seq.length s_a /\
                 U32.v n_types <= Seq.length s_b})
  (n_elems:U32.t{U32.v n_elems <= Seq.length s_e})
  (n_props:U32.t{U32.v n_props <= Seq.length s_pk /\ U32.v n_props <= Seq.length s_pt /\
                 U32.v n_props <= Seq.length s_pf})
  (n_vars:U32.t{U32.v n_vars <= Seq.length s_ft /\ U32.v n_vars <= Seq.length s_vf})
  (slot expected_tid allow_never fuel:U32.t)
  requires GR.pts_to query None **
    pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
    pts_to flow_types #p_ft s_ft ** pts_to var_flags s_vf
  returns ok:bool
  ensures exists* s_vf' (q:observation).
    GR.pts_to query q ** pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
    pts_to flow_types #p_ft s_ft ** pts_to var_flags s_vf' **
    pure (var_spec (snapshot s_k s_f s_m s_a s_b s_e s_pk s_pt s_pf) n_types n_elems n_props n_vars slot expected_tid allow_never fuel q ok s_ft s_vf s_vf' /\
          Seq.length s_vf' == Seq.length s_vf)
{
  pts_to_len kinds #p_k #s_k;
  pts_to_len flow_types #p_ft #s_ft;
  pts_to_len var_flags;
  if (U32.gte slot n_vars || not (IR.valid_type_id expected_tid n_types)) {
    false
  } else {
    let sidx = Size.uint32_to_sizet slot;
    let cur_fl = var_flags.(sidx);
    if (U8.logand cur_fl vf_active = 0uy) {
      false
    } else {
      var_flags.(sidx) <- U8.logor cur_fl vf_used;
      let ft = flow_types.(sidx);
      if (not (IR.valid_type_id ft n_types)) {
        false
      } else {
        let sk = kinds.(Size.uint32_to_sizet ft);
        if (allow_never = 0ul && sk = IR.tk_never) {
          false
        } else {
          query_subtype #query kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                        n_types n_elems n_props ft expected_tid fuel
        }
      }
    }
  }
}

fn exec_flow_misc
  (decl_types:array U32.t) (#p_dt:perm) (#s_dt:FStar.Ghost.erased (Seq.seq U32.t))
  (flow_types:array U32.t) (#s_ft:FStar.Ghost.erased (Seq.seq U32.t))
  (var_flags:array U8.t) (#s_vf:FStar.Ghost.erased (Seq.seq U8.t))
  (n_types:U32.t)
  (n_vars:U32.t{U32.v n_vars <= Seq.length s_dt /\ U32.v n_vars <= Seq.length s_ft /\
                U32.v n_vars <= Seq.length s_vf})
  (op:U8.t) (a b:U32.t)
  requires pts_to decl_types #p_dt s_dt ** pts_to flow_types s_ft ** pts_to var_flags s_vf
  returns ok:bool
  ensures exists* s_ft' s_vf'.
    pts_to decl_types #p_dt s_dt ** pts_to flow_types s_ft' ** pts_to var_flags s_vf' **
    pure (misc_spec n_types n_vars op a b ok s_dt s_ft s_vf s_ft' s_vf' /\
          Seq.length s_ft' == Seq.length s_ft /\ Seq.length s_vf' == Seq.length s_vf)
{
  pts_to_len decl_types #p_dt #s_dt;
  pts_to_len flow_types;
  pts_to_len var_flags;
  if (U32.gte a n_vars) {
    false
  } else {
    let sidx = Size.uint32_to_sizet a;
    let cur_fl = var_flags.(sidx);
    let is_act = U8.logand cur_fl vf_active <> 0uy;
    if (op = op_narrow) {
      if (not is_act || not (IR.valid_type_id b n_types)) {
        false
      } else {
        flow_types.(sidx) <- b;
        true
      }
    } else if (op = op_widen_var) {
      let is_mut = U8.logand cur_fl vf_mutable <> 0uy;
      let prev_ft = flow_types.(sidx);
      let next_ft = if is_act && is_mut then decl_types.(sidx) else prev_ft;
      flow_types.(sidx) <- next_ft;
      true
    } else if (op = op_mark_used) {
      if (not is_act) {
        false
      } else {
        var_flags.(sidx) <- U8.logor cur_fl vf_used;
        true
      }
    } else {
      false
    }
  }
}

type stmt_state = Seq.seq U32.t & Seq.seq U32.t & Seq.seq U8.t & Seq.seq U8.t & U8.t & bool

let step_spec (g:graph_snapshot) (nt ne np nv fuel:U32.t) (op:U8.t) (a b c:U32.t)
  (before:stmt_state) (q:observation) (ok:bool) (after:stmt_state) : prop =
  let (dt,ft,vf,vd,dp,r) = before in
  let (dt',ft',vf',vd',dp',r') = after in
  if op = op_set_reachable || op = op_exit then
    q == None /\ ok == true /\ after == (dt,ft,vf,vd,dp,op = op_set_reachable && a <> 0ul)
  else if op = op_scope_push then
    q == None /\ ok == U8.lt dp max_scope_depth /\
    after == (dt,ft,vf,vd,(if U8.lt dp max_scope_depth then U8.add dp 1uy else dp),r)
  else if op = op_scope_pop then
    q == None /\ (ok,vf') == pop_spec vf vd dp (U32.v nv) /\
    after == (dt,ft,vf',vd,(if U8.gt dp 0uy then U8.sub dp 1uy else dp),r)
  else dp' == dp /\ r' == r /\
    (if op = op_decl then decl_spec g nt ne np nv a b c fuel dp q ok dt ft vf vd dt' ft' vf' vd'
     else dt' == dt /\ vd' == vd /\
       (if op = op_assign then vf' == vf /\ assign_spec g nt ne np nv a b c fuel q ok dt ft vf ft'
        else if op = op_check_subtype then after == before /\ subtype_spec g nt ne np a b c fuel q ok
        else if op = op_check_var then ft' == ft /\ var_spec g nt ne np nv a b c fuel q ok ft vf vf'
        else q == None /\ misc_spec nt nv op a b ok dt ft vf ft' vf'))

fn exec_step
  (#query:GR.ref observation)
  (kinds:array U8.t) (#p_k:perm) (#s_k:FStar.Ghost.erased (Seq.seq U8.t))
  (flags:array U8.t) (#p_f:perm) (#s_f:FStar.Ghost.erased (Seq.seq U8.t))
  (masks:array S.mask) (#p_m:perm) (#s_m:FStar.Ghost.erased (Seq.seq S.mask))
  (data_a:array U32.t) (#p_a:perm) (#s_a:FStar.Ghost.erased (Seq.seq U32.t))
  (data_b:array U32.t) (#p_b:perm) (#s_b:FStar.Ghost.erased (Seq.seq U32.t))
  (elems:array U32.t) (#p_e:perm) (#s_e:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_keys:array U32.t) (#p_pk:perm) (#s_pk:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_types:array U32.t) (#p_pt:perm) (#s_pt:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_flags:array U8.t) (#p_pf:perm) (#s_pf:FStar.Ghost.erased (Seq.seq U8.t))
  (decl_types:array U32.t) (#s_dt:FStar.Ghost.erased (Seq.seq U32.t))
  (flow_types:array U32.t) (#s_ft:FStar.Ghost.erased (Seq.seq U32.t))
  (var_flags:array U8.t) (#s_vf:FStar.Ghost.erased (Seq.seq U8.t))
  (var_depth:array U8.t) (#s_vd:FStar.Ghost.erased (Seq.seq U8.t))
  (n_types:U32.t{U32.v n_types <= Seq.length s_k /\ U32.v n_types <= Seq.length s_f /\
                 U32.v n_types <= Seq.length s_m /\ U32.v n_types <= Seq.length s_a /\
                 U32.v n_types <= Seq.length s_b})
  (n_elems:U32.t{U32.v n_elems <= Seq.length s_e})
  (n_props:U32.t{U32.v n_props <= Seq.length s_pk /\ U32.v n_props <= Seq.length s_pt /\
                 U32.v n_props <= Seq.length s_pf})
  (n_vars:U32.t{U32.v n_vars <= Seq.length s_dt /\ U32.v n_vars <= Seq.length s_ft /\
                U32.v n_vars <= Seq.length s_vf /\ U32.v n_vars <= Seq.length s_vd})
  (op:U8.t) (a b c:U32.t) (cur_depth:ref U8.t) (#vdp:FStar.Ghost.erased U8.t)
  (reachable:ref bool) (#vr:FStar.Ghost.erased bool) (fuel:U32.t)
  requires GR.pts_to query None **
    pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
    pts_to decl_types s_dt ** pts_to flow_types s_ft ** pts_to var_flags s_vf ** pts_to var_depth s_vd **
    pts_to cur_depth vdp ** pts_to reachable vr **
    pure (U8.v vdp <= U8.v max_scope_depth)
  returns ok:bool
  ensures exists* s_dt' s_ft' s_vf' s_vd' (vdp':U8.t) (vr':bool) (q:observation).
    GR.pts_to query q ** pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
    pts_to decl_types s_dt' ** pts_to flow_types s_ft' ** pts_to var_flags s_vf' ** pts_to var_depth s_vd' **
    pts_to cur_depth vdp' ** pts_to reachable vr' **
    pure (step_spec (snapshot s_k s_f s_m s_a s_b s_e s_pk s_pt s_pf) n_types n_elems n_props n_vars fuel op a b c (s_dt,s_ft,s_vf,s_vd,vdp,vr) q ok
                    (s_dt',s_ft',s_vf',s_vd',vdp',vr') /\
          U8.v vdp' <= U8.v max_scope_depth /\
          Seq.length s_dt' == Seq.length s_dt /\ Seq.length s_ft' == Seq.length s_ft /\
          Seq.length s_vf' == Seq.length s_vf /\ Seq.length s_vd' == Seq.length s_vd)
{
  pts_to_len kinds #p_k #s_k;
  if (op = op_set_reachable) {
    reachable := (a <> 0ul);
    true
  } else if (op = op_exit) {
    reachable := false;
    true
  } else if (op = op_scope_push) {
    let dp = !cur_depth;
    if (U8.gte dp max_scope_depth) {
      false
    } else {
      cur_depth := U8.add dp 1uy;
      true
    }
  } else if (op = op_scope_pop) {
    let dp = !cur_depth;
    let ok = pop_scope var_flags var_depth n_vars dp;
    if (U8.gt dp 0uy) {
      cur_depth := U8.sub dp 1uy;
    };
    ok
  } else if (op = op_decl) {
    exec_decl #query kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
              decl_types flow_types var_flags var_depth
              n_types n_elems n_props n_vars a b c 0ul !cur_depth fuel
  } else if (op = op_assign) {
    exec_assign #query kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                decl_types flow_types var_flags
                n_types n_elems n_props n_vars a b c fuel
  } else if (op = op_check_subtype) {
    if (not (IR.valid_type_id a n_types) || not (IR.valid_type_id b n_types)) {
      false
    } else {
      let sk = kinds.(Size.uint32_to_sizet a);
      if (c = 0ul && sk = IR.tk_never) {
        false
      } else {
        query_subtype #query kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                      n_types n_elems n_props a b fuel
      }
    }
  } else if (op = op_check_var) {
    exec_check_var #query kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                   flow_types var_flags
                   n_types n_elems n_props n_vars a b c fuel
  } else {
    exec_flow_misc decl_types flow_types var_flags n_types n_vars op a b
  }
}

// Newest first. Each entry witnesses one transition from the previous prefix.
type trace_entry = stmt_state & observation & bool

let rec steps_ok (steps:list trace_entry) : Tot bool =
  match steps with
  | [] -> true
  | (_,_,x)::xs -> x && steps_ok xs

let rec prefix_spec (g:graph_snapshot) (nt ne np nv fuel:U32.t)
  (ops:Seq.seq U8.t) (aa bb cc:Seq.seq U32.t) (initial:stmt_state)
  (steps:list trace_entry) (current:stmt_state) : Tot prop (decreases steps) =
  match steps with
  | [] -> current == initial
  | (prev,q,ok)::xs ->
    let i = FStar.List.Tot.length xs in
    steps_ok xs /\ prefix_spec g nt ne np nv fuel ops aa bb cc initial xs prev /\
    step_spec g nt ne np nv fuel (at_slot ops i 0uy) (at_slot aa i 0ul)
      (at_slot bb i 0ul) (at_slot cc i 0ul) prev q ok current

let eval_stmts_spec (steps:list trace_entry) (depth:U8.t) (cleanup:bool) : bool =
  steps_ok steps && depth = 0uy && cleanup

fn check_stmts
  (#query:GR.ref observation)
  (#terminal:GR.ref (option (Seq.seq U8.t & U8.t & bool)))
  (#history:GR.ref (list trace_entry)) (#finish:GR.ref (U8.t & bool))
  (kinds:array U8.t) (#p_k:perm) (#s_k:FStar.Ghost.erased (Seq.seq U8.t))
  (flags:array U8.t) (#p_f:perm) (#s_f:FStar.Ghost.erased (Seq.seq U8.t))
  (masks:array S.mask) (#p_m:perm) (#s_m:FStar.Ghost.erased (Seq.seq S.mask))
  (data_a:array U32.t) (#p_a:perm) (#s_a:FStar.Ghost.erased (Seq.seq U32.t))
  (data_b:array U32.t) (#p_b:perm) (#s_b:FStar.Ghost.erased (Seq.seq U32.t))
  (elems:array U32.t) (#p_e:perm) (#s_e:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_keys:array U32.t) (#p_pk:perm) (#s_pk:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_types:array U32.t) (#p_pt:perm) (#s_pt:FStar.Ghost.erased (Seq.seq U32.t))
  (prop_flags:array U8.t) (#p_pf:perm) (#s_pf:FStar.Ghost.erased (Seq.seq U8.t))
  (op_kinds:array U8.t) (#p_ok:perm) (#s_ok:FStar.Ghost.erased (Seq.seq U8.t))
  (op_a:array U32.t) (#p_oa:perm) (#s_oa:FStar.Ghost.erased (Seq.seq U32.t))
  (op_b:array U32.t) (#p_ob:perm) (#s_ob:FStar.Ghost.erased (Seq.seq U32.t))
  (op_c:array U32.t) (#p_oc:perm) (#s_oc:FStar.Ghost.erased (Seq.seq U32.t))
  (decl_types:array U32.t) (#s_dt:FStar.Ghost.erased (Seq.seq U32.t))
  (flow_types:array U32.t) (#s_ft:FStar.Ghost.erased (Seq.seq U32.t))
  (var_flags:array U8.t) (#s_vf:FStar.Ghost.erased (Seq.seq U8.t))
  (var_depth:array U8.t) (#s_vd:FStar.Ghost.erased (Seq.seq U8.t))
  (n_types:U32.t{U32.v n_types <= Seq.length s_k /\ U32.v n_types <= Seq.length s_f /\
                 U32.v n_types <= Seq.length s_m /\ U32.v n_types <= Seq.length s_a /\
                 U32.v n_types <= Seq.length s_b})
  (n_elems:U32.t{U32.v n_elems <= Seq.length s_e})
  (n_props:U32.t{U32.v n_props <= Seq.length s_pk /\ U32.v n_props <= Seq.length s_pt /\
                 U32.v n_props <= Seq.length s_pf})
  (n_ops:U32.t{U32.v n_ops <= Seq.length s_ok /\ U32.v n_ops <= Seq.length s_oa /\
               U32.v n_ops <= Seq.length s_ob /\ U32.v n_ops <= Seq.length s_oc})
  (n_vars:U32.t{U32.v n_vars <= Seq.length s_dt /\ U32.v n_vars <= Seq.length s_ft /\
                U32.v n_vars <= Seq.length s_vf /\ U32.v n_vars <= Seq.length s_vd})
  (fuel:U32.t)
  requires
    GR.pts_to terminal None ** GR.pts_to query None ** GR.pts_to history [] ** GR.pts_to finish (0uy, false) **
    pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
    pts_to op_kinds #p_ok s_ok ** pts_to op_a #p_oa s_oa ** pts_to op_b #p_ob s_ob ** pts_to op_c #p_oc s_oc **
    pts_to decl_types s_dt ** pts_to flow_types s_ft ** pts_to var_flags s_vf ** pts_to var_depth s_vd
  returns ok:bool
  ensures exists* s_dt' s_ft' s_vf' s_vd' pre_flags (pre_depth:U8.t) (pre_reach:bool) (steps:list trace_entry) (depth:U8.t) (cleanup:bool).
    GR.pts_to terminal (Some (pre_flags,pre_depth,pre_reach)) **
    GR.pts_to query None ** GR.pts_to history steps ** GR.pts_to finish (depth, cleanup) **
    pure (FStar.List.Tot.length steps <= U32.v n_ops /\
          (steps_ok steps ==> FStar.List.Tot.length steps == U32.v n_ops) /\
          ok == eval_stmts_spec steps depth cleanup /\
          prefix_spec (snapshot s_k s_f s_m s_a s_b s_e s_pk s_pt s_pf) n_types n_elems n_props n_vars fuel s_ok s_oa s_ob s_oc
            (s_dt,s_ft,clear_prefix s_vf (U32.v n_vars),s_vd,0uy,true) steps (s_dt',s_ft',pre_flags,s_vd',pre_depth,pre_reach) /\
          (if steps_ok steps then depth == pre_depth /\ (cleanup,s_vf') == pop_spec pre_flags s_vd' 0uy (U32.v n_vars)
           else depth == 0uy /\ cleanup == false /\ s_vf' == pre_flags)) **
    pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
    pts_to op_kinds #p_ok s_ok ** pts_to op_a #p_oa s_oa ** pts_to op_b #p_ob s_ob ** pts_to op_c #p_oc s_oc **
    pts_to decl_types s_dt' ** pts_to flow_types s_ft' ** pts_to var_flags s_vf' ** pts_to var_depth s_vd' **
    pure (Seq.length s_dt' == Seq.length s_dt /\ Seq.length s_ft' == Seq.length s_ft /\
          Seq.length s_vf' == Seq.length s_vf /\ Seq.length s_vd' == Seq.length s_vd)
{
  pts_to_len kinds #p_k #s_k;
  pts_to_len op_kinds #p_ok #s_ok;
  pts_to_len op_a #p_oa #s_oa;
  pts_to_len op_b #p_ob #s_ob;
  pts_to_len op_c #p_oc #s_oc;
  pts_to_len decl_types;
  pts_to_len flow_types;
  pts_to_len var_flags;
  pts_to_len var_depth;

  let mut zi = 0ul;
  while (U32.lt !zi n_vars)
  invariant exists* (vz:U32.t) cur_vf.
    pts_to zi vz ** pts_to var_flags cur_vf **
    pure (cur_vf == clear_prefix s_vf (U32.v vz) /\ U32.v vz <= U32.v n_vars /\ Seq.length cur_vf == Seq.length s_vf)
  decreases (U32.v n_vars - U32.v !zi)
  {
    let cur = !zi;
    var_flags.(Size.uint32_to_sizet cur) <- 0uy;
    zi := U32.add cur 1ul;
  };

  let mut pc = 0ul;
  let mut cur_depth = 0uy;
  let mut reachable = true;
  let mut valid = true;

  while (U32.lt !pc n_ops && !valid)
  invariant exists* (vpc:U32.t) (vdp:U8.t) (vr vv:bool) cur_dt cur_ft cur_vf cur_vd (steps:list trace_entry).
    GR.pts_to query None ** GR.pts_to history steps **
    pure (FStar.List.Tot.length steps == U32.v vpc /\ vv == steps_ok steps /\
          prefix_spec (snapshot s_k s_f s_m s_a s_b s_e s_pk s_pt s_pf) n_types n_elems n_props n_vars fuel s_ok s_oa s_ob s_oc
            (s_dt,s_ft,clear_prefix s_vf (U32.v n_vars),s_vd,0uy,true) steps (cur_dt,cur_ft,cur_vf,cur_vd,vdp,vr)) **
    pts_to pc vpc ** pts_to cur_depth vdp ** pts_to reachable vr ** pts_to valid vv **
    pts_to kinds #p_k s_k ** pts_to flags #p_f s_f ** pts_to masks #p_m s_m **
    pts_to data_a #p_a s_a ** pts_to data_b #p_b s_b ** pts_to elems #p_e s_e **
    pts_to prop_keys #p_pk s_pk ** pts_to prop_types #p_pt s_pt ** pts_to prop_flags #p_pf s_pf **
    pts_to op_kinds #p_ok s_ok ** pts_to op_a #p_oa s_oa ** pts_to op_b #p_ob s_ob ** pts_to op_c #p_oc s_oc **
    pts_to decl_types cur_dt ** pts_to flow_types cur_ft ** pts_to var_flags cur_vf ** pts_to var_depth cur_vd **
    pure (U32.v vpc <= U32.v n_ops /\ U8.v vdp <= U8.v max_scope_depth /\
          Seq.length cur_dt == Seq.length s_dt /\ Seq.length cur_ft == Seq.length s_ft /\
          Seq.length cur_vf == Seq.length s_vf /\ Seq.length cur_vd == Seq.length s_vd)
  decreases (U32.v n_ops - U32.v !pc)
  {
    let cur = !pc;
    let idx = Size.uint32_to_sizet cur;
    let op = op_kinds.(idx);
    let a = op_a.(idx);
    let b = op_b.(idx);
    let c = op_c.(idx);
    with cur_dt cur_ft cur_vf cur_vd vdp vr.
      assert (pts_to decl_types cur_dt ** pts_to flow_types cur_ft ** pts_to var_flags cur_vf **
              pts_to var_depth cur_vd ** pts_to cur_depth vdp ** pts_to reachable vr);
    let step_ok =
      exec_step #query kinds flags masks data_a data_b elems prop_keys prop_types prop_flags
                decl_types flow_types var_flags var_depth
                n_types n_elems n_props n_vars op a b c cur_depth reachable fuel;
    let observed = GR.read query;
    GR.write query None;
    let prior = GR.read history;
    GR.write history (((cur_dt,cur_ft,cur_vf,cur_vd,vdp,vr),FStar.Ghost.reveal observed,step_ok) :: prior);
    if (not step_ok) {
      valid := false;
    };
    pc := U32.add cur 1ul;
  };

  with pre_flags pre_depth pre_reach.
    assert (pts_to var_flags pre_flags ** pts_to cur_depth pre_depth ** pts_to reachable pre_reach);
  GR.write terminal (Some (pre_flags,pre_depth,pre_reach));
  if (!valid) {
    let final_ok = pop_scope var_flags var_depth n_vars 0uy;
    GR.write finish (!cur_depth, final_ok);
    final_ok && (!cur_depth = 0uy)
  } else {
    false
  }
}
