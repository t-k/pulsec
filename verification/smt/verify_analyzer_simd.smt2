; Z3 equivalence proof for native/compiler/analyzer.c NEON nibble-table SIMD body scanner
; Proves that for all 8-bit byte values b in [0..255]:
;   (lo_tbl[b & 0x0F] & hi_tbl[b >> 4]) != 0 || b >= 0x80
; is strictly equivalent to the scalar target character set across all 4 modes:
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

(define-fun lo_cjs ((lo (_ BitVec 8))) (_ BitVec 8)
  (ite (= lo #x00) #x40
  (ite (= lo #x02) #x84
  (ite (= lo #x05) #x40
  (ite (= lo #x07) #x04
  (ite (= lo #x09) #x40
  (ite (= lo #x0b) #x80
  (ite (= lo #x0d) #xc0
  (ite (= lo #x0f) #x04
       #x00)))))))))

(define-fun lo_esm ((lo (_ BitVec 8))) (_ BitVec 8)
  (ite (= lo #x00) #x40
  (ite (= lo #x02) #x04
  (ite (= lo #x07) #x04
  (ite (= lo #x09) #x40
  (ite (= lo #x0b) #x80
  (ite (= lo #x0d) #x80
  (ite (= lo #x0f) #x04
       #x00))))))))

(define-fun lo_cjs_tsx ((lo (_ BitVec 8))) (_ BitVec 8)
  (ite (= lo #x0c) #x08 (lo_cjs lo)))

(define-fun lo_esm_tsx ((lo (_ BitVec 8))) (_ BitVec 8)
  (ite (= lo #x0c) #x08 (lo_esm lo)))

(define-fun scalar_base ((b (_ BitVec 8))) Bool
  (or (bvuge b #x80)
      (= b #x7b) (= b #x7d) (= b #x27) (= b #x22)
      (= b #x60) (= b #x2f) (= b #x69)))

(define-fun scalar_cjs ((b (_ BitVec 8))) Bool
  (or (scalar_base b) (= b #x72) (= b #x6d) (= b #x65)))

(define-fun neon_hit ((b (_ BitVec 8)) (lo_val (_ BitVec 8))) Bool
  (or (bvuge b #x80)
      (not (= (bvand lo_val (hi_bits (bvlshr b #x04))) #x00))))

; Theorem 1: CJS + non-TSX
(push)
(declare-const b (_ BitVec 8))
(assert (distinct (neon_hit b (lo_cjs (bvand b #x0f))) (scalar_cjs b)))
(check-sat)
(pop)

; Theorem 2: ESM + non-TSX
(push)
(declare-const b (_ BitVec 8))
(assert (distinct (neon_hit b (lo_esm (bvand b #x0f))) (scalar_base b)))
(check-sat)
(pop)

; Theorem 3: CJS + TSX
(push)
(declare-const b (_ BitVec 8))
(assert (distinct (neon_hit b (lo_cjs_tsx (bvand b #x0f))) (or (scalar_cjs b) (= b #x3c))))
(check-sat)
(pop)

; Theorem 4: ESM + TSX
(push)
(declare-const b (_ BitVec 8))
(assert (distinct (neon_hit b (lo_esm_tsx (bvand b #x0f))) (or (scalar_base b) (= b #x3c))))
(check-sat)
(pop)
