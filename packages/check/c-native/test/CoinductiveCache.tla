---- MODULE CoinductiveCache ----
EXTENDS Naturals

\* Two mutually recursive pairs. The outer pair has one additional leaf.
VARIABLES phase, root, leaf, provisional, cache, before
vars == <<phase, root, leaf, provisional, cache, before>>
Empty == [i \in 0..1 |-> "empty"]

Init == /\ phase = "start"
        /\ root \in 0..1
        /\ leaf \in {"true", "false", "unknown"}
        /\ provisional = "empty"
        /\ cache = Empty
        /\ before = Empty

Assume == /\ phase = "start"
          /\ phase' = "cycle"
          /\ provisional' = "maybe"
          /\ before' = cache
          /\ UNCHANGED <<root, leaf, cache>>

Unwind == /\ phase = "cycle"
          /\ phase' = "resolved"
          /\ provisional' = IF leaf = "true" THEN "true" ELSE leaf
          /\ UNCHANGED <<root, leaf, cache, before>>

Publish == /\ phase = "resolved"
           /\ phase' = "done"
           /\ cache' = IF provisional = "unknown" THEN cache ELSE [cache EXCEPT ![root] = provisional]
           /\ provisional' = "empty"
           /\ UNCHANGED <<root, leaf, before>>

Retry == /\ phase = "done"
         /\ phase' = "start"
         /\ root' = 1 - root
         /\ leaf' \in IF leaf = "unknown" THEN {"true", "false", "unknown"} ELSE {leaf}
         /\ UNCHANGED <<cache, before, provisional>>

Next == Assume \/ Unwind \/ Publish \/ Retry
Sound == /\ \A i \in 0..1 : cache[i] = "empty" \/ (leaf # "unknown" /\ cache[i] = leaf)
         /\ phase \in {"cycle", "resolved"} => cache = before
         /\ phase = "done" => cache[1-root] = before[1-root]
Spec == Init /\ [][Next]_vars
====
