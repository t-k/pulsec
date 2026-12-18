module PulsecV2Snapshot

module U32 = FStar.UInt32
module U64 = FStar.UInt64
module Cast = FStar.Int.Cast
module S = PulsecTypeSets

let v2_magic : U32.t = 0x324c5350ul
let v2_endian : U32.t = 0x01020304ul
let v2_version : U32.t = 1ul
let v2_alignment : U32.t = 8ul
let v2_max_files : U32.t = 128ul

let validate_header
  (magic endian version alignment size reserved header_size length : U32.t)
  : r:bool{
      r <==> (
        magic == v2_magic /\
        endian == v2_endian /\
        version == v2_version /\
        alignment == v2_alignment /\
        size == length /\
        reserved == 0ul /\
        U32.v length >= U32.v header_size /\
        U32.v header_size > 0
      )
    } =
  magic = v2_magic &&
  endian = v2_endian &&
  version = v2_version &&
  alignment = v2_alignment &&
  size = length &&
  reserved = 0ul &&
  U32.gte length header_size &&
  U32.gt header_size 0ul

let align8 (x : U64.t)
  : Pure U64.t
      (requires U64.v x <= 0xfffffffffffffff8)
      (ensures fun r ->
        U64.v r >= U64.v x /\
        U64.v r % 8 == 0 /\
        U64.v r - U64.v x < 8) =
  let rem = U64.rem x 8uL in
  if rem = 0uL then x
  else U64.add x (U64.sub 8uL rem)

let validate_section_step
  (cur_end total_length : U64.t)
  (offset count stride : U32.t)
  : Pure U64.t
      (requires U64.v total_length <= 0xffffffff)
      (ensures fun next_end ->
        (U64.v next_end > 0 <==>
          (U64.v cur_end > 0 /\
           U64.v cur_end <= U64.v total_length /\
           U32.v offset == U64.v (align8 cur_end) /\
           U32.v offset + U32.v count * U32.v stride <= U64.v total_length)) /\
        (U64.v next_end > 0 ==>
          U64.v next_end == U32.v offset + U32.v count * U32.v stride /\
          U64.v next_end <= U64.v total_length)) =
  if U64.eq cur_end 0uL || U64.gt cur_end total_length then
    0uL
  else
    let expected = align8 cur_end in
    let off64 = Cast.uint32_to_uint64 offset in
    if not (U64.eq off64 expected) || U64.gt off64 total_length then
      0uL
    else
      let cnt64 = Cast.uint32_to_uint64 count in
      let str64 = Cast.uint32_to_uint64 stride in
      let byte_len = U64.mul cnt64 str64 in
      let avail = U64.sub total_length off64 in
      if U64.gt byte_len avail then
        0uL
      else
        U64.add off64 byte_len

let validate_counts
  (strings_count files_count globals_count atoms_count nodes_count high_flags_count : U32.t)
  : r:bool{
      r <==> (
        U32.v strings_count > 0 /\
        U32.v files_count > 0 /\
        U32.v files_count <= 128 /\
        U32.v globals_count > 0 /\
        atoms_count == nodes_count /\
        high_flags_count == nodes_count
      )
    } =
  U32.gt strings_count 0ul &&
  U32.gt files_count 0ul &&
  U32.lte files_count v2_max_files &&
  U32.gt globals_count 0ul &&
  atoms_count = nodes_count &&
  high_flags_count = nodes_count

let mask128_contains (lo hi : U64.t) (id : U32.t)
  : r:bool{
      (U32.v id >= 128 ==> r == false) /\
      (U32.v id < 64 ==> (r <==> U64.v (U64.logand (U64.shift_right lo id) 1uL) = 1)) /\
      (64 <= U32.v id /\ U32.v id < 128 ==> (r <==> U64.v (U64.logand (U64.shift_right hi (U32.sub id 64ul)) 1uL) = 1))
    } =
  if U32.gte id 128ul then false
  else if U32.lt id 64ul then
    let shifted = U64.shift_right lo id in
    U64.eq (U64.logand shifted 1uL) 1uL
  else
    let bit = U32.sub id 64ul in
    let shifted = U64.shift_right hi bit in
    U64.eq (U64.logand shifted 1uL) 1uL

let mask128_subset (sub_lo sub_hi sup_lo sup_hi : U64.t)
  : r:bool{
      r <==> (
        (forall (i:S.atom). S.member sub_lo i ==> S.member sup_lo i) /\
        (forall (i:S.atom). S.member sub_hi i ==> S.member sup_hi i)
      )
    } =
  S.subset sub_lo sup_lo && S.subset sub_hi sup_hi
