module PulsecTypeSets

module U = FStar.UInt
module W = FStar.UInt64
module C = FStar.Classical

type mask = W.t
type atom = i:nat{i < 64}

let member (m:mask) (i:atom) : Tot bool = U.nth (W.v m) i

let intersect (a b:mask) : r:mask{forall (i:atom). member r i = (member a i && member b i)} =
  let r = W.logand a b in
  C.forall_intro (fun (i:atom) -> U.logand_definition (W.v a) (W.v b) i);
  r

let join (a b:mask) : r:mask{forall (i:atom). member r i = (member a i || member b i)} =
  let r = W.logor a b in
  C.forall_intro (fun (i:atom) -> U.logor_definition (W.v a) (W.v b) i);
  r

let exclude (a b:mask) : r:mask{forall (i:atom). member r i = (member a i && not (member b i))} =
  let not_b = W.lognot b in
  let r = W.logand a not_b in
  C.forall_intro (fun (i:atom) ->
    U.lognot_definition (W.v b) i;
    U.logand_definition (W.v a) (W.v not_b) i);
  r

let subset (a b:mask) : r:bool{r <==> (forall (i:atom). member a i ==> member b i)} =
  let overlap = intersect a b in
  if overlap = a then true
  else (
    let equal_if_subset () : Lemma
      (requires forall (i:atom). member a i ==> member b i)
      (ensures overlap == a) =
        C.forall_intro (fun (i:atom) -> assert (member overlap i = member a i));
        U.nth_lemma (W.v overlap) (W.v a);
        W.v_inj overlap a
    in
    C.move_requires equal_if_subset ();
    false
  )

let fits (a b:mask) : r:bool{r <==> (a =!= 0uL /\ (forall (i:atom). member a i ==> member b i))} =
  if a = 0uL then false else subset a b

let is_singleton (a:mask) : r:bool{r <==> (a =!= 0uL /\ W.logand a (W.sub a 1uL) == 0uL)} =
  if a = 0uL then false
  else
    let prev = W.sub a 1uL in
    W.logand a prev = 0uL

let disjoint (a b:mask) : r:bool{r <==> (forall (i:atom). not (member a i && member b i))} =
  let r = intersect a b in
  if r = 0uL then (
    C.forall_intro (fun (i:atom) -> U.zero_nth_lemma #64 i);
    true
  ) else (
    let zero_if_disjoint () : Lemma
      (requires forall (i:atom). not (member a i && member b i))
      (ensures r == 0uL) =
        C.forall_intro (fun (i:atom) ->
          U.zero_nth_lemma #64 i;
          assert (member r i = member 0uL i));
        U.nth_lemma (W.v r) (W.v 0uL)
    in
    C.move_requires zero_if_disjoint ();
    false
  )

let partition (src test:mask) : Lemma
  (ensures join (intersect src test) (exclude src test) == src /\
           intersect (intersect src test) (exclude src test) == 0uL) =
  let yes = intersect src test in
  let no = exclude src test in
  let both = join yes no in
  let overlap = intersect yes no in
  C.forall_intro (fun (i:atom) -> assert (member both i = member src i));
  U.nth_lemma (W.v both) (W.v src);
  W.v_inj both src;
  C.forall_intro (fun (i:atom) ->
    U.zero_nth_lemma #64 i;
    assert (member overlap i = member 0uL i));
  U.nth_lemma (W.v overlap) (W.v 0uL);
  W.v_inj overlap 0uL
