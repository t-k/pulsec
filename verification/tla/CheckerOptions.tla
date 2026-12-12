------------------------- MODULE CheckerOptions -------------------------
EXTENDS Naturals
VARIABLES phase, original, setting, eligible
vars == <<phase, original, setting, eligible>>
Init == /\ original \in {0,3,6}
        /\ eligible \in BOOLEAN
        /\ setting = original
        /\ phase = "before"
Build == /\ phase = "before"
         /\ setting' = IF eligible /\ original = 0 THEN 6 ELSE original
         /\ phase' = "building"
         /\ UNCHANGED <<original,eligible>>
Finish == /\ phase = "building"
          /\ setting' = original
          /\ phase' = "done"
          /\ UNCHANGED <<original,eligible>>
Next == Build \/ Finish \/ (phase = "done" /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Preserved == (phase # "building" \/ ~eligible \/ original # 0) => setting = original
Restored == <>(phase = "done" /\ setting = original)
====================================================================
