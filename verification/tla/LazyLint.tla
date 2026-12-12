------------------------------ MODULE LazyLint ------------------------------
EXTENDS Naturals
VARIABLES visited, borrowed, released, done
Init == /\ visited = 0 /\ borrowed = 0 /\ released = 0 /\ done = FALSE
Visit == /\ ~done /\ visited < 4
         /\ visited' = visited + 1
         /\ borrowed' \in {borrowed, 1}
         /\ UNCHANGED <<done, released>>
Finish == /\ ~done /\ done' = TRUE /\ released' = borrowed
          /\ UNCHANGED <<visited, borrowed>>
Next == Visit \/ Finish \/ (done /\ UNCHANGED <<visited, borrowed, released, done>>)
Balanced == /\ borrowed \in 0..1 /\ released <= borrowed
            /\ (done => released = borrowed) /\ (~done => released = 0)
=============================================================================
