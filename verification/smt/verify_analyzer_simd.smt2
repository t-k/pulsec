; Z3 equivalence proof for native/compiler/analyzer.c NEON nibble-table + bigram SIMD body scanner
; Proves that for all 8-bit byte pairs (b0, b1) in [0..255]^2:
;   struct_neon_hit(b0) || neon_bigram_hit(b0, b1)
; is strictly equivalent to the scalar target set across all 4 modes:
;   1. (check_cjs=true,  is_tsx=false)
;   2. (check_cjs=false, is_tsx=false)
;   3. (check_cjs=true,  is_tsx=true)
;   4. (check_cjs=false, is_tsx=true)

(set-logic QF_BV)

(define-fun hi_bits ((hi (_ BitVec 8))) (_ BitVec 8)
  (ite (= hi #x00) #x01
  (ite (= hi #x01) #x02
  (ite (= hi #x02) #x04
  (ite (= hi #x03) #x08
  (ite (= hi #x04) #x10
  (ite (= hi #x05) #x20
  (ite (= hi #x06) #x40
  (ite (= hi #x07) #x80
       #xff)))))))))

(define-fun struct_lo ((lo (_ BitVec 8))) (_ BitVec 8)
  (ite (= lo #x00) #x40
  (ite (= lo #x02) #x04
  (ite (= lo #x07) #x04
  (ite (= lo #x08) #x04
  (ite (= lo #x09) #x04
  (ite (= lo #x0a) #x08
  (ite (= lo #x0b) #xa0
  (ite (= lo #x0d) #xa0
  (ite (= lo #x0f) #x0c
       #x00))))))))))

(define-fun struct_lo_tsx ((lo (_ BitVec 8))) (_ BitVec 8)
  (ite (= lo #x0c) #x08 (struct_lo lo)))

(define-fun scalar_struct ((b (_ BitVec 8))) Bool
  (or (bvuge b #x80)
      (= b #x7b) (= b #x7d) (= b #x27) (= b #x22)
      (= b #x28) (= b #x29) (= b #x5b) (= b #x5d) (= b #x3f) (= b #x3a)
      (= b #x60) (= b #x2f)))

(define-fun neon_struct_hit ((b (_ BitVec 8)) (lo_val (_ BitVec 8))) Bool
  (or (bvuge b #x80)
      (not (= (bvand lo_val (hi_bits (bvlshr b #x04))) #x00))))

(define-fun neon_bigram_esm ((b0 (_ BitVec 8)) (b1 (_ BitVec 8))) Bool
  (or (and (= b0 #x66) (= b1 #x75))
      (and (= b0 #x66) (= b1 #x6f))
      (and (= b0 #x61) (= b1 #x73))
      (and (= b0 #x63) (= b1 #x6c))
      (and (= b0 #x69) (= b1 #x6d))))

(define-fun neon_bigram_cjs ((b0 (_ BitVec 8)) (b1 (_ BitVec 8))) Bool
  (or (neon_bigram_esm b0 b1)
      (and (= b0 #x72) (= b1 #x65))
      (and (= b0 #x6d) (= b1 #x6f))
      (and (= b0 #x65) (= b1 #x78))))

; Scalar stop candidates as ordered byte pairs: im/fu/fo/as/cl, plus re/mo/ex in CJS mode.
(define-fun scalar_bigram_esm ((a (_ BitVec 8)) (b (_ BitVec 8))) Bool
  (let ((pair (concat a b)))
    (or (= pair #x696d) (= pair #x6675) (= pair #x666f) (= pair #x6173) (= pair #x636c))))
(define-fun scalar_bigram_cjs ((a (_ BitVec 8)) (b (_ BitVec 8))) Bool
  (let ((pair (concat a b)))
    (or (scalar_bigram_esm a b) (= pair #x7265) (= pair #x6d6f) (= pair #x6578))))

; Theorem 1: CJS + non-TSX
(push)
(declare-const b0 (_ BitVec 8))
(declare-const b1 (_ BitVec 8))
(assert (distinct
  (or (neon_struct_hit b0 (struct_lo (bvand b0 #x0f))) (neon_bigram_cjs b0 b1))
  (or (scalar_struct b0) (scalar_bigram_cjs b0 b1))))
(check-sat)
(pop)

; Theorem 2: ESM + non-TSX
(push)
(declare-const b0 (_ BitVec 8))
(declare-const b1 (_ BitVec 8))
(assert (distinct
  (or (neon_struct_hit b0 (struct_lo (bvand b0 #x0f))) (neon_bigram_esm b0 b1))
  (or (scalar_struct b0) (scalar_bigram_esm b0 b1))))
(check-sat)
(pop)

; Theorem 3: CJS + TSX
(push)
(declare-const b0 (_ BitVec 8))
(declare-const b1 (_ BitVec 8))
(assert (distinct
  (or (neon_struct_hit b0 (struct_lo_tsx (bvand b0 #x0f))) (neon_bigram_cjs b0 b1))
  (or (scalar_struct b0) (= b0 #x3c) (scalar_bigram_cjs b0 b1))))
(check-sat)
(pop)

; Theorem 4: ESM + TSX
(push)
(declare-const b0 (_ BitVec 8))
(declare-const b1 (_ BitVec 8))
(assert (distinct
  (or (neon_struct_hit b0 (struct_lo_tsx (bvand b0 #x0f))) (neon_bigram_esm b0 b1))
  (or (scalar_struct b0) (= b0 #x3c) (scalar_bigram_esm b0 b1))))
(check-sat)
(pop)
