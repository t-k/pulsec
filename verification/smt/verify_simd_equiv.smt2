; Formal SMT-LIB2 (QF_BV) equivalence proofs for native/runtime/tmt_simd_scan.h
;
; Proves bit-exact equivalence between:
;   - ARM NEON nibble-mask formulation (vshrn_n_u16(..., 4) + ctzll >> 2)
;   - x86-64 SSE2 movemask formulation (_mm_movemask_epi8 + ctz)
;   - Independent scalar reference specification
; across ALL 2^(8*16) (or 2^(8*17)) byte inputs.
;
; Every (check-sat) below must return `unsat` (no counterexample exists).

(set-logic QF_BV)

; ---------------------------------------------------------------------------
; Helper: byte predicates & scalar first-hit index (0..16)
; ---------------------------------------------------------------------------
(define-fun u8_eq ((a (_ BitVec 8)) (b (_ BitVec 8))) (_ BitVec 8)
  (ite (= a b) #xff #x00))

(define-fun u8_ge ((a (_ BitVec 8)) (b (_ BitVec 8))) (_ BitVec 8)
  (ite (bvuge a b) #xff #x00))

(define-fun u8_lt ((a (_ BitVec 8)) (b (_ BitVec 8))) (_ BitVec 8)
  (ite (bvult a b) #xff #x00))

; SSE2 saturating unsigned subtraction: _mm_subs_epu8(a, b) == 0  <=>  a <=_u b
(define-fun sse_u8_le ((a (_ BitVec 8)) (limit (_ BitVec 8))) (_ BitVec 8)
  (let ((sat_sub (ite (bvugt a limit) (bvsub a limit) #x00)))
    (ite (= sat_sub #x00) #xff #x00)))

; NEON vshrn_n_u16(..., 4) on 16 byte-mask lanes (each 0x00 or 0xff) produces a
; 64-bit mask where lane i occupies nibble [4*i+3 : 4*i].
(define-fun neon_nibble ((m (_ BitVec 8))) (_ BitVec 4)
  ((_ extract 7 4) m))

(define-fun neon_mask16
  ((m0 (_ BitVec 8)) (m1 (_ BitVec 8)) (m2 (_ BitVec 8)) (m3 (_ BitVec 8))
   (m4 (_ BitVec 8)) (m5 (_ BitVec 8)) (m6 (_ BitVec 8)) (m7 (_ BitVec 8))
   (m8 (_ BitVec 8)) (m9 (_ BitVec 8)) (m10 (_ BitVec 8)) (m11 (_ BitVec 8))
   (m12 (_ BitVec 8)) (m13 (_ BitVec 8)) (m14 (_ BitVec 8)) (m15 (_ BitVec 8)))
  (_ BitVec 64)
  (concat (neon_nibble m15) (neon_nibble m14) (neon_nibble m13) (neon_nibble m12)
          (neon_nibble m11) (neon_nibble m10) (neon_nibble m9)  (neon_nibble m8)
          (neon_nibble m7)  (neon_nibble m6)  (neon_nibble m5)  (neon_nibble m4)
          (neon_nibble m3)  (neon_nibble m2)  (neon_nibble m1)  (neon_nibble m0)))

(define-fun sse_bit ((m (_ BitVec 8))) (_ BitVec 1)
  ((_ extract 7 7) m))

(define-fun sse_mask16
  ((m0 (_ BitVec 8)) (m1 (_ BitVec 8)) (m2 (_ BitVec 8)) (m3 (_ BitVec 8))
   (m4 (_ BitVec 8)) (m5 (_ BitVec 8)) (m6 (_ BitVec 8)) (m7 (_ BitVec 8))
   (m8 (_ BitVec 8)) (m9 (_ BitVec 8)) (m10 (_ BitVec 8)) (m11 (_ BitVec 8))
   (m12 (_ BitVec 8)) (m13 (_ BitVec 8)) (m14 (_ BitVec 8)) (m15 (_ BitVec 8)))
  (_ BitVec 16)
  (concat (sse_bit m15) (sse_bit m14) (sse_bit m13) (sse_bit m12)
          (sse_bit m11) (sse_bit m10) (sse_bit m9)  (sse_bit m8)
          (sse_bit m7)  (sse_bit m6)  (sse_bit m5)  (sse_bit m4)
          (sse_bit m3)  (sse_bit m2)  (sse_bit m1)  (sse_bit m0)))

; Exact ctzll(mask) >> 2 for 64-bit NEON nibble mask (returns 16 if mask == 0)
(define-fun neon_first_hit ((mask (_ BitVec 64))) (_ BitVec 8)
  (ite (not (= ((_ extract 3 0) mask) #x0)) #x00
  (ite (not (= ((_ extract 7 4) mask) #x0)) #x01
  (ite (not (= ((_ extract 11 8) mask) #x0)) #x02
  (ite (not (= ((_ extract 15 12) mask) #x0)) #x03
  (ite (not (= ((_ extract 19 16) mask) #x0)) #x04
  (ite (not (= ((_ extract 23 20) mask) #x0)) #x05
  (ite (not (= ((_ extract 27 24) mask) #x0)) #x06
  (ite (not (= ((_ extract 31 28) mask) #x0)) #x07
  (ite (not (= ((_ extract 35 32) mask) #x0)) #x08
  (ite (not (= ((_ extract 39 36) mask) #x0)) #x09
  (ite (not (= ((_ extract 43 40) mask) #x0)) #x0a
  (ite (not (= ((_ extract 47 44) mask) #x0)) #x0b
  (ite (not (= ((_ extract 51 48) mask) #x0)) #x0c
  (ite (not (= ((_ extract 55 52) mask) #x0)) #x0d
  (ite (not (= ((_ extract 59 56) mask) #x0)) #x0e
  (ite (not (= ((_ extract 63 60) mask) #x0)) #x0f
       #x10)))))))))))))))))

; Exact ctz(mask) for 16-bit SSE2 movemask (returns 16 if mask == 0)
(define-fun sse_first_hit ((mask (_ BitVec 16))) (_ BitVec 8)
  (ite (= ((_ extract 0 0) mask) #b1) #x00
  (ite (= ((_ extract 1 1) mask) #b1) #x01
  (ite (= ((_ extract 2 2) mask) #b1) #x02
  (ite (= ((_ extract 3 3) mask) #b1) #x03
  (ite (= ((_ extract 4 4) mask) #b1) #x04
  (ite (= ((_ extract 5 5) mask) #b1) #x05
  (ite (= ((_ extract 6 6) mask) #b1) #x06
  (ite (= ((_ extract 7 7) mask) #b1) #x07
  (ite (= ((_ extract 8 8) mask) #b1) #x08
  (ite (= ((_ extract 9 9) mask) #b1) #x09
  (ite (= ((_ extract 10 10) mask) #b1) #x0a
  (ite (= ((_ extract 11 11) mask) #b1) #x0b
  (ite (= ((_ extract 12 12) mask) #b1) #x0c
  (ite (= ((_ extract 13 13) mask) #b1) #x0d
  (ite (= ((_ extract 14 14) mask) #b1) #x0e
  (ite (= ((_ extract 15 15) mask) #b1) #x0f
       #x10)))))))))))))))))

(define-fun scalar_first_hit
  ((h0 Bool) (h1 Bool) (h2 Bool) (h3 Bool)
   (h4 Bool) (h5 Bool) (h6 Bool) (h7 Bool)
   (h8 Bool) (h9 Bool) (h10 Bool) (h11 Bool)
   (h12 Bool) (h13 Bool) (h14 Bool) (h15 Bool))
  (_ BitVec 8)
  (ite h0 #x00 (ite h1 #x01 (ite h2 #x02 (ite h3 #x03
  (ite h4 #x04 (ite h5 #x05 (ite h6 #x06 (ite h7 #x07
  (ite h8 #x08 (ite h9 #x09 (ite h10 #x0a (ite h11 #x0b
  (ite h12 #x0c (ite h13 #x0d (ite h14 #x0e (ite h15 #x0f #x10)))))))))))))))))

; ---------------------------------------------------------------------------
; Proof 1: Identifier character classification bit-trick equivalence
;   NEON: (t | 32) - 'a' <u 26 || (t - '0') <u 10 || t == '_' || t == '$'
;   SSE2: sse_u8_le((t | 32) - 'a', 25) || sse_u8_le(t - '0', 9) || '_' || '$'
;   Scalar: ('A'<=t<='Z') || ('a'<=t<='z') || ('0'<=t<='9') || t=='_' || t=='$'
; ---------------------------------------------------------------------------
(push 1)
(declare-const c (_ BitVec 8))

(define-fun scalar_is_ident ((x (_ BitVec 8))) Bool
  (or (and (bvuge x #x41) (bvule x #x5a))
      (and (bvuge x #x61) (bvule x #x7a))
      (and (bvuge x #x30) (bvule x #x39))
      (= x #x5f) (= x #x24)))

(define-fun neon_is_ident_lane ((x (_ BitVec 8))) (_ BitVec 8)
  (let ((lower (bvor x #x20)))
    (bvor (bvor (u8_lt (bvsub lower #x61) #x1a)
                (u8_lt (bvsub x #x30) #x0a))
          (bvor (u8_eq x #x5f) (u8_eq x #x24)))))

(define-fun sse_is_ident_lane ((x (_ BitVec 8))) (_ BitVec 8)
  (let ((lower (bvor x #x20)))
    (bvor (bvor (sse_u8_le (bvsub lower #x61) #x19)
                (sse_u8_le (bvsub x #x30) #x09))
          (bvor (u8_eq x #x5f) (u8_eq x #x24)))))

(assert (or (not (= (= (neon_is_ident_lane c) #xff) (scalar_is_ident c)))
            (not (= (= (sse_is_ident_lane c) #xff) (scalar_is_ident c)))
            (not (= (neon_is_ident_lane c) (sse_is_ident_lane c)))))
(check-sat)
(pop 1)

; ---------------------------------------------------------------------------
; Proof 2: tmt_ascii_line_count (NEON & SSE2 vs scalar) for all 16-byte inputs
;   SSE2 relies on the clever trick: _mm_movemask_epi8(bytes | endings)
;   because bytes >= 0x80 already have bit 7 set, while '\n' (0x0a) and '\r' (0x0d)
;   produce 0xff in cmpeq!
; ---------------------------------------------------------------------------
(push 1)
(declare-const b0 (_ BitVec 8)) (declare-const b1 (_ BitVec 8))
(declare-const b2 (_ BitVec 8)) (declare-const b3 (_ BitVec 8))
(declare-const b4 (_ BitVec 8)) (declare-const b5 (_ BitVec 8))
(declare-const b6 (_ BitVec 8)) (declare-const b7 (_ BitVec 8))
(declare-const b8 (_ BitVec 8)) (declare-const b9 (_ BitVec 8))
(declare-const b10 (_ BitVec 8)) (declare-const b11 (_ BitVec 8))
(declare-const b12 (_ BitVec 8)) (declare-const b13 (_ BitVec 8))
(declare-const b14 (_ BitVec 8)) (declare-const b15 (_ BitVec 8))

(define-fun sc_bad ((x (_ BitVec 8))) Bool
  (or (bvuge x #x80) (= x #x0a) (= x #x0d)))

(define-fun ne_bad ((x (_ BitVec 8))) (_ BitVec 8)
  (bvor (u8_ge x #x80) (bvor (u8_eq x #x0a) (u8_eq x #x0d))))

(define-fun ss_bad ((x (_ BitVec 8))) (_ BitVec 8)
  (bvor x (bvor (u8_eq x #x0a) (u8_eq x #x0d))))

(define-fun sc_res () (_ BitVec 8)
  (scalar_first_hit
    (sc_bad b0) (sc_bad b1) (sc_bad b2) (sc_bad b3)
    (sc_bad b4) (sc_bad b5) (sc_bad b6) (sc_bad b7)
    (sc_bad b8) (sc_bad b9) (sc_bad b10) (sc_bad b11)
    (sc_bad b12) (sc_bad b13) (sc_bad b14) (sc_bad b15)))

(define-fun ne_res () (_ BitVec 8)
  (neon_first_hit (neon_mask16
    (ne_bad b0) (ne_bad b1) (ne_bad b2) (ne_bad b3)
    (ne_bad b4) (ne_bad b5) (ne_bad b6) (ne_bad b7)
    (ne_bad b8) (ne_bad b9) (ne_bad b10) (ne_bad b11)
    (ne_bad b12) (ne_bad b13) (ne_bad b14) (ne_bad b15))))

(define-fun ss_res () (_ BitVec 8)
  (sse_first_hit (sse_mask16
    (ss_bad b0) (ss_bad b1) (ss_bad b2) (ss_bad b3)
    (ss_bad b4) (ss_bad b5) (ss_bad b6) (ss_bad b7)
    (ss_bad b8) (ss_bad b9) (ss_bad b10) (ss_bad b11)
    (ss_bad b12) (ss_bad b13) (ss_bad b14) (ss_bad b15))))

(assert (or (not (= ne_res sc_res)) (not (= ss_res sc_res))))
(check-sat)
(pop 1)

; ---------------------------------------------------------------------------
; Proof 3: tmt_space_run (NEON & SSE2 vs scalar) including *has_nl side effect!
; ---------------------------------------------------------------------------
(push 1)
(declare-const b0 (_ BitVec 8)) (declare-const b1 (_ BitVec 8))
(declare-const b2 (_ BitVec 8)) (declare-const b3 (_ BitVec 8))
(declare-const b4 (_ BitVec 8)) (declare-const b5 (_ BitVec 8))
(declare-const b6 (_ BitVec 8)) (declare-const b7 (_ BitVec 8))
(declare-const b8 (_ BitVec 8)) (declare-const b9 (_ BitVec 8))
(declare-const b10 (_ BitVec 8)) (declare-const b11 (_ BitVec 8))
(declare-const b12 (_ BitVec 8)) (declare-const b13 (_ BitVec 8))
(declare-const b14 (_ BitVec 8)) (declare-const b15 (_ BitVec 8))
(declare-const init_nl Bool)

(define-fun is_sp ((x (_ BitVec 8))) Bool (or (= x #x20) (= x #x09)))
(define-fun is_nl ((x (_ BitVec 8))) Bool (or (= x #x0a) (= x #x0d)))
(define-fun is_ws ((x (_ BitVec 8))) Bool (or (is_sp x) (is_nl x)))

(define-fun sp_lane ((x (_ BitVec 8))) (_ BitVec 8) (bvor (u8_eq x #x20) (u8_eq x #x09)))
(define-fun nl_lane ((x (_ BitVec 8))) (_ BitVec 8) (bvor (u8_eq x #x0a) (u8_eq x #x0d)))
(define-fun non_ws_lane ((x (_ BitVec 8))) (_ BitVec 8) (bvnot (bvor (sp_lane x) (nl_lane x))))

; tmt_hspace_run over the same 16 independent bytes. Scope the query so no
; assertion from another kernel can rule out a counterexample.
(push 1)
(define-fun ref_run () (_ BitVec 8)
  (scalar_first_hit
    (not (is_sp b0)) (not (is_sp b1)) (not (is_sp b2)) (not (is_sp b3))
    (not (is_sp b4)) (not (is_sp b5)) (not (is_sp b6)) (not (is_sp b7))
    (not (is_sp b8)) (not (is_sp b9)) (not (is_sp b10)) (not (is_sp b11))
    (not (is_sp b12)) (not (is_sp b13)) (not (is_sp b14)) (not (is_sp b15))))
(define-fun ne_run () (_ BitVec 8)
  (neon_first_hit (neon_mask16
    (bvnot (sp_lane b0)) (bvnot (sp_lane b1)) (bvnot (sp_lane b2)) (bvnot (sp_lane b3))
    (bvnot (sp_lane b4)) (bvnot (sp_lane b5)) (bvnot (sp_lane b6)) (bvnot (sp_lane b7))
    (bvnot (sp_lane b8)) (bvnot (sp_lane b9)) (bvnot (sp_lane b10)) (bvnot (sp_lane b11))
    (bvnot (sp_lane b12)) (bvnot (sp_lane b13)) (bvnot (sp_lane b14)) (bvnot (sp_lane b15)))))
(define-fun ss_run () (_ BitVec 8)
  (sse_first_hit (bvnot (sse_mask16
    (sp_lane b0) (sp_lane b1) (sp_lane b2) (sp_lane b3)
    (sp_lane b4) (sp_lane b5) (sp_lane b6) (sp_lane b7)
    (sp_lane b8) (sp_lane b9) (sp_lane b10) (sp_lane b11)
    (sp_lane b12) (sp_lane b13) (sp_lane b14) (sp_lane b15)))))
(assert (or (not (= ne_run ref_run)) (not (= ss_run ref_run))))
(check-sat)
(pop 1)

(define-fun template_stop ((x (_ BitVec 8))) Bool
  (or (= x #x60) (= x #x24) (= x #x5c)))
(define-fun template_lane ((x (_ BitVec 8))) (_ BitVec 8)
  (bvor (bvor (u8_eq x #x60) (u8_eq x #x24)) (u8_eq x #x5c)))

; tmt_template_run over the same 16 independent bytes. Scope the query so no
; assertion from another kernel can rule out a counterexample.
(push 1)
(define-fun ref_run () (_ BitVec 8)
  (scalar_first_hit
    (template_stop b0) (template_stop b1) (template_stop b2) (template_stop b3)
    (template_stop b4) (template_stop b5) (template_stop b6) (template_stop b7)
    (template_stop b8) (template_stop b9) (template_stop b10) (template_stop b11)
    (template_stop b12) (template_stop b13) (template_stop b14) (template_stop b15)))
(define-fun ne_run () (_ BitVec 8)
  (neon_first_hit (neon_mask16
    (template_lane b0) (template_lane b1) (template_lane b2) (template_lane b3)
    (template_lane b4) (template_lane b5) (template_lane b6) (template_lane b7)
    (template_lane b8) (template_lane b9) (template_lane b10) (template_lane b11)
    (template_lane b12) (template_lane b13) (template_lane b14) (template_lane b15))))
(define-fun ss_run () (_ BitVec 8)
  (sse_first_hit (sse_mask16
    (template_lane b0) (template_lane b1) (template_lane b2) (template_lane b3)
    (template_lane b4) (template_lane b5) (template_lane b6) (template_lane b7)
    (template_lane b8) (template_lane b9) (template_lane b10) (template_lane b11)
    (template_lane b12) (template_lane b13) (template_lane b14) (template_lane b15))))
(assert (or (not (= ne_run ref_run)) (not (= ss_run ref_run))))
(check-sat)
(pop 1)

(define-fun sc_cnt () (_ BitVec 8)
  (scalar_first_hit
    (not (is_ws b0)) (not (is_ws b1)) (not (is_ws b2)) (not (is_ws b3))
    (not (is_ws b4)) (not (is_ws b5)) (not (is_ws b6)) (not (is_ws b7))
    (not (is_ws b8)) (not (is_ws b9)) (not (is_ws b10)) (not (is_ws b11))
    (not (is_ws b12)) (not (is_ws b13)) (not (is_ws b14)) (not (is_ws b15))))

(define-fun sc_nl () Bool
  (or init_nl
      (and (bvugt sc_cnt #x00) (is_nl b0))  (and (bvugt sc_cnt #x01) (is_nl b1))
      (and (bvugt sc_cnt #x02) (is_nl b2))  (and (bvugt sc_cnt #x03) (is_nl b3))
      (and (bvugt sc_cnt #x04) (is_nl b4))  (and (bvugt sc_cnt #x05) (is_nl b5))
      (and (bvugt sc_cnt #x06) (is_nl b6))  (and (bvugt sc_cnt #x07) (is_nl b7))
      (and (bvugt sc_cnt #x08) (is_nl b8))  (and (bvugt sc_cnt #x09) (is_nl b9))
      (and (bvugt sc_cnt #x0a) (is_nl b10)) (and (bvugt sc_cnt #x0b) (is_nl b11))
      (and (bvugt sc_cnt #x0c) (is_nl b12)) (and (bvugt sc_cnt #x0d) (is_nl b13))
      (and (bvugt sc_cnt #x0e) (is_nl b14)) (and (bvugt sc_cnt #x0f) (is_nl b15))))

; NEON count & has_nl
(define-fun ne_non_ws_mask () (_ BitVec 64)
  (neon_mask16
    (non_ws_lane b0) (non_ws_lane b1) (non_ws_lane b2) (non_ws_lane b3)
    (non_ws_lane b4) (non_ws_lane b5) (non_ws_lane b6) (non_ws_lane b7)
    (non_ws_lane b8) (non_ws_lane b9) (non_ws_lane b10) (non_ws_lane b11)
    (non_ws_lane b12) (non_ws_lane b13) (non_ws_lane b14) (non_ws_lane b15)))
(define-fun ne_cnt () (_ BitVec 8) (neon_first_hit ne_non_ws_mask))
(define-fun ne_nl_mask () (_ BitVec 64)
  (neon_mask16
    (nl_lane b0) (nl_lane b1) (nl_lane b2) (nl_lane b3)
    (nl_lane b4) (nl_lane b5) (nl_lane b6) (nl_lane b7)
    (nl_lane b8) (nl_lane b9) (nl_lane b10) (nl_lane b11)
    (nl_lane b12) (nl_lane b13) (nl_lane b14) (nl_lane b15)))
(define-fun ne_valid () (_ BitVec 64)
  (ite (= ne_cnt #x10) #xffffffffffffffff
       (bvsub (bvshl #x0000000000000001 (bvshl ((_ zero_extend 56) ne_cnt) #x0000000000000002))
              #x0000000000000001)))
(define-fun ne_nl () Bool
  (or init_nl (and (not (= ne_cnt #x00)) (not (= (bvand ne_nl_mask ne_valid) #x0000000000000000)))))

; SSE2 count & has_nl
(define-fun ss_ws_mask () (_ BitVec 16)
  (sse_mask16
    (bvor (sp_lane b0) (nl_lane b0))   (bvor (sp_lane b1) (nl_lane b1))
    (bvor (sp_lane b2) (nl_lane b2))   (bvor (sp_lane b3) (nl_lane b3))
    (bvor (sp_lane b4) (nl_lane b4))   (bvor (sp_lane b5) (nl_lane b5))
    (bvor (sp_lane b6) (nl_lane b6))   (bvor (sp_lane b7) (nl_lane b7))
    (bvor (sp_lane b8) (nl_lane b8))   (bvor (sp_lane b9) (nl_lane b9))
    (bvor (sp_lane b10) (nl_lane b10)) (bvor (sp_lane b11) (nl_lane b11))
    (bvor (sp_lane b12) (nl_lane b12)) (bvor (sp_lane b13) (nl_lane b13))
    (bvor (sp_lane b14) (nl_lane b14)) (bvor (sp_lane b15) (nl_lane b15))))
(define-fun ss_cnt () (_ BitVec 8) (sse_first_hit (bvnot ss_ws_mask)))
(define-fun ss_nl_mask () (_ BitVec 16)
  (sse_mask16
    (nl_lane b0) (nl_lane b1) (nl_lane b2) (nl_lane b3)
    (nl_lane b4) (nl_lane b5) (nl_lane b6) (nl_lane b7)
    (nl_lane b8) (nl_lane b9) (nl_lane b10) (nl_lane b11)
    (nl_lane b12) (nl_lane b13) (nl_lane b14) (nl_lane b15)))
(define-fun ss_valid () (_ BitVec 16)
  (ite (= ss_cnt #x10) #xffff
       (bvsub (bvshl #x0001 ((_ zero_extend 8) ss_cnt)) #x0001)))
(define-fun ss_nl () Bool
  (or init_nl (and (not (= ss_cnt #x00)) (not (= (bvand ss_nl_mask ss_valid) #x0000)))))

(assert (or (not (= ne_cnt sc_cnt)) (not (= ss_cnt sc_cnt))
            (not (= ne_nl sc_nl))   (not (= ss_nl sc_nl))))
(check-sat)
(pop 1)

; ---------------------------------------------------------------------------
; Proof 4: tmt_erase_type_run (16-byte window, NEON & SSE2 vs scalar)
;   Verifies acceptance condition (all 16 bytes < 0x80), all 16 erased output
;   lanes on accept, and preservation of all 16 original output bytes on reject.
; ---------------------------------------------------------------------------
(push 1)
(declare-const b0 (_ BitVec 8))  (declare-const b1 (_ BitVec 8))
(declare-const b2 (_ BitVec 8))  (declare-const b3 (_ BitVec 8))
(declare-const b4 (_ BitVec 8))  (declare-const b5 (_ BitVec 8))
(declare-const b6 (_ BitVec 8))  (declare-const b7 (_ BitVec 8))
(declare-const b8 (_ BitVec 8))  (declare-const b9 (_ BitVec 8))
(declare-const b10 (_ BitVec 8)) (declare-const b11 (_ BitVec 8))
(declare-const b12 (_ BitVec 8)) (declare-const b13 (_ BitVec 8))
(declare-const b14 (_ BitVec 8)) (declare-const b15 (_ BitVec 8))
(declare-const o0 (_ BitVec 8))  (declare-const o1 (_ BitVec 8))
(declare-const o2 (_ BitVec 8))  (declare-const o3 (_ BitVec 8))
(declare-const o4 (_ BitVec 8))  (declare-const o5 (_ BitVec 8))
(declare-const o6 (_ BitVec 8))  (declare-const o7 (_ BitVec 8))
(declare-const o8 (_ BitVec 8))  (declare-const o9 (_ BitVec 8))
(declare-const o10 (_ BitVec 8)) (declare-const o11 (_ BitVec 8))
(declare-const o12 (_ BitVec 8)) (declare-const o13 (_ BitVec 8))
(declare-const o14 (_ BitVec 8)) (declare-const o15 (_ BitVec 8))

(define-fun endings ((x (_ BitVec 8))) (_ BitVec 8) (bvor (u8_eq x #x0a) (u8_eq x #x0d)))
(define-fun neon_erased ((x (_ BitVec 8))) (_ BitVec 8)
  (bvor (bvand (endings x) x) (bvand (bvnot (endings x)) #x20)))
(define-fun sse_erased ((x (_ BitVec 8))) (_ BitVec 8)
  (bvor (bvand (endings x) x) (bvand (bvnot (endings x)) #x20)))
(define-fun scalar_erased ((x (_ BitVec 8))) (_ BitVec 8)
  (ite (or (= x #x0a) (= x #x0d)) x #x20))

(define-fun sc_ok () Bool
  (and (bvult b0 #x80)  (bvult b1 #x80)  (bvult b2 #x80)  (bvult b3 #x80)
       (bvult b4 #x80)  (bvult b5 #x80)  (bvult b6 #x80)  (bvult b7 #x80)
       (bvult b8 #x80)  (bvult b9 #x80)  (bvult b10 #x80) (bvult b11 #x80)
       (bvult b12 #x80) (bvult b13 #x80) (bvult b14 #x80) (bvult b15 #x80)))

(define-fun ne_ok () Bool
  (not (or (bvuge b0 #x80)  (bvuge b1 #x80)  (bvuge b2 #x80)  (bvuge b3 #x80)
           (bvuge b4 #x80)  (bvuge b5 #x80)  (bvuge b6 #x80)  (bvuge b7 #x80)
           (bvuge b8 #x80)  (bvuge b9 #x80)  (bvuge b10 #x80) (bvuge b11 #x80)
           (bvuge b12 #x80) (bvuge b13 #x80) (bvuge b14 #x80) (bvuge b15 #x80))))

(define-fun ss_ok () Bool
  (= (sse_mask16 b0 b1 b2 b3 b4 b5 b6 b7 b8 b9 b10 b11 b12 b13 b14 b15) #x0000))

(define-fun lane_eq ((b (_ BitVec 8)) (o (_ BitVec 8))) Bool
  (and (= (ite ne_ok (neon_erased b) o) (ite sc_ok (scalar_erased b) o))
       (= (ite ss_ok (sse_erased b) o)  (ite sc_ok (scalar_erased b) o))))

(assert (or (not (= ne_ok sc_ok))
            (not (= ss_ok sc_ok))
            (not (and (lane_eq b0 o0)   (lane_eq b1 o1)   (lane_eq b2 o2)   (lane_eq b3 o3)
                      (lane_eq b4 o4)   (lane_eq b5 o5)   (lane_eq b6 o6)   (lane_eq b7 o7)
                      (lane_eq b8 o8)   (lane_eq b9 o9)   (lane_eq b10 o10) (lane_eq b11 o11)
                      (lane_eq b12 o12) (lane_eq b13 o13) (lane_eq b14 o14) (lane_eq b15 o15)))))
(check-sat)
(pop 1)

; ---------------------------------------------------------------------------
; Proof 5: tmt_comment_run (17-byte window, both newline=false and newline=true)
; ---------------------------------------------------------------------------
(push 1)
(declare-const c0 (_ BitVec 8))  (declare-const c1 (_ BitVec 8))
(declare-const c2 (_ BitVec 8))  (declare-const c3 (_ BitVec 8))
(declare-const c4 (_ BitVec 8))  (declare-const c5 (_ BitVec 8))
(declare-const c6 (_ BitVec 8))  (declare-const c7 (_ BitVec 8))
(declare-const c8 (_ BitVec 8))  (declare-const c9 (_ BitVec 8))
(declare-const c10 (_ BitVec 8)) (declare-const c11 (_ BitVec 8))
(declare-const c12 (_ BitVec 8)) (declare-const c13 (_ BitVec 8))
(declare-const c14 (_ BitVec 8)) (declare-const c15 (_ BitVec 8))
(declare-const c16 (_ BitVec 8))
(declare-const has_nl Bool)

(define-fun sc_hit ((a (_ BitVec 8)) (nxt (_ BitVec 8))) Bool
  (or (and (= a #x2a) (= nxt #x2f))
      (and (not has_nl) (or (= a #x0d) (= a #x0a) (= a #xe2)))))

(define-fun vec_hit ((a (_ BitVec 8)) (nxt (_ BitVec 8))) (_ BitVec 8)
  (let ((star_slash (bvand (u8_eq a #x2a) (u8_eq nxt #x2f))))
    (ite has_nl star_slash
         (bvor star_slash (bvor (bvor (u8_eq a #x0d) (u8_eq a #x0a)) (u8_eq a #xe2))))))

(define-fun sc_c () (_ BitVec 8)
  (scalar_first_hit
    (sc_hit c0 c1) (sc_hit c1 c2) (sc_hit c2 c3) (sc_hit c3 c4)
    (sc_hit c4 c5) (sc_hit c5 c6) (sc_hit c6 c7) (sc_hit c7 c8)
    (sc_hit c8 c9) (sc_hit c9 c10) (sc_hit c10 c11) (sc_hit c11 c12)
    (sc_hit c12 c13) (sc_hit c13 c14) (sc_hit c14 c15) (sc_hit c15 c16)))

(define-fun ne_c () (_ BitVec 8)
  (neon_first_hit (neon_mask16
    (vec_hit c0 c1) (vec_hit c1 c2) (vec_hit c2 c3) (vec_hit c3 c4)
    (vec_hit c4 c5) (vec_hit c5 c6) (vec_hit c6 c7) (vec_hit c7 c8)
    (vec_hit c8 c9) (vec_hit c9 c10) (vec_hit c10 c11) (vec_hit c11 c12)
    (vec_hit c12 c13) (vec_hit c13 c14) (vec_hit c14 c15) (vec_hit c15 c16))))

(define-fun ss_c () (_ BitVec 8)
  (sse_first_hit (sse_mask16
    (vec_hit c0 c1) (vec_hit c1 c2) (vec_hit c2 c3) (vec_hit c3 c4)
    (vec_hit c4 c5) (vec_hit c5 c6) (vec_hit c6 c7) (vec_hit c7 c8)
    (vec_hit c8 c9) (vec_hit c9 c10) (vec_hit c10 c11) (vec_hit c11 c12)
    (vec_hit c12 c13) (vec_hit c13 c14) (vec_hit c14 c15) (vec_hit c15 c16))))

(assert (or (not (= ne_c sc_c)) (not (= ss_c sc_c))))
(check-sat)
(pop 1)
