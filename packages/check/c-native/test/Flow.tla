----------------------------- MODULE Flow -----------------------------
EXTENDS Naturals
VARIABLES pc, jump, checked, incomplete, bodyError
Init == /\ pc = "body" /\ jump = "none" /\ checked = FALSE
        /\ incomplete = FALSE /\ bodyError = FALSE
Body == /\ pc = "body" /\ jump' \in {"break","continue","return","none"}
        /\ bodyError' \in BOOLEAN /\ incomplete' = bodyError'
        /\ pc' = "condition" /\ UNCHANGED checked
Condition == /\ pc = "condition" /\ checked' = TRUE
             /\ pc' = IF jump = "return" THEN "exit" ELSE "join"
             /\ \E conditionError \in BOOLEAN : incomplete' = (incomplete \/ conditionError)
             /\ UNCHANGED <<jump, bodyError>>
Join == /\ pc \in {"join","exit"} /\ UNCHANGED <<pc,jump,checked,incomplete,bodyError>>
Next == Body \/ Condition \/ Join
Sound == /\ (pc \in {"exit","join"} => checked)
         /\ (pc = "exit" => jump = "return")
         /\ (bodyError => incomplete)
=======================================================================
