--------------------- MODULE ProjectCache ---------------------
EXTENDS Naturals
VARIABLES state, source, opts, disk, output, certified
vars == <<state, source, opts, disk, output, certified>>
Key == <<source, opts>>
Keys == {0, 1} \X {0, 1}
Init == /\ state = "open" /\ source = 0 /\ opts = 0
        /\ disk = {} /\ output = <<2, 2>> /\ certified = FALSE
Edit == /\ state = "open"
        /\ source' \in {0, 1} /\ opts' \in {0, 1}
        /\ output' = <<2, 2>> /\ certified' = FALSE
        /\ UNCHANGED <<state, disk>>
Build == /\ state = "open"
         /\ output' = Key /\ disk' = disk \cup {Key}
         /\ certified' = FALSE /\ UNCHANGED <<state, source, opts>>
Reuse == /\ state = "open" /\ Key \in disk
         /\ \E entry \in disk : entry = Key /\ output' = entry
         /\ certified' = FALSE /\ UNCHANGED <<state, source, opts, disk>>
Strict == /\ state = "open"
          /\ output' \in {Key, <<2, 2>>} /\ certified' = (output' = Key)
          /\ UNCHANGED <<state, source, opts, disk>>
Dispose == /\ state' = "closed" /\ output' = <<2, 2>> /\ certified' = FALSE
           /\ UNCHANGED <<disk, source, opts>>
Next == Edit \/ Build \/ Reuse \/ Strict \/ Dispose
Spec == Init /\ [][Next]_vars
Consistent == /\ disk \subseteq Keys /\ output \in {<<2, 2>>, Key}
              /\ (state = "closed" => output = <<2, 2>>)
              /\ (certified => output = Key)
===============================================================
