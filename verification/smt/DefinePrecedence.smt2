; Model two adjacent binary operators. Larger precedence binds more tightly.
; Each expression is an opaque value. A parenthesized group binds like a primary.
; This checks the grouping policy, not the C lexer or JavaScript coercions.
(set-logic QF_UFLIA)
(declare-sort Value 0)
(declare-const a Value)
(declare-const b Value)
(declare-const c Value)
(declare-fun inner (Value Value) Value)
(declare-fun outer (Value Value) Value)
(declare-const innerPriority Int)
(declare-const outerPriority Int)
(declare-const rightAssociative Bool)
(declare-const oneStringToken Bool)
(declare-const wordOrNumberPath Bool)
(define-fun atomic () Bool (or oneStringToken wordOrNumberPath))
(define-fun group () Bool (not atomic))
(define-fun primary () Int 19)
(assert (and (<= 1 innerPriority) (< innerPriority primary)))
(assert (and (<= 1 outerPriority) (< outerPriority primary)))
(define-fun priority () Int (ite group primary innerPriority))

; Left operand. Without grouping, a low-priority replacement can let outer bind to b.
(define-fun bindsLeft () Bool
  (or (> priority outerPriority) (and (= priority outerPriority) (not rightAssociative))))
(define-fun leftActual () Value
  (ite atomic (outer a c)
       (ite bindsLeft (outer (inner a b) c) (inner a (outer b c)))))
(push)
(assert (distinct leftActual (outer (ite atomic a (inner a b)) c)))
(check-sat)
(pop)

; Right operand. At equal priority a right-associative operator binds to the right.
(define-fun bindsRight () Bool
  (or (> priority outerPriority) (and (= priority outerPriority) rightAssociative)))
(define-fun rightActual () Value
  (ite atomic (outer a c)
       (ite bindsRight (outer a (inner b c)) (inner (outer a b) c))))
(push)
(assert (distinct rightActual (outer a (ite atomic c (inner b c)))))
(check-sat)
(pop)
