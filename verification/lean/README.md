# Snapshot replay

Run the proof from the repository root with Lean 4.36.0. It uses only the standard prelude.

```sh
lean verification/lean/CheckSnapshot.lean
```

With multiple Elan toolchains installed, select the version for this command with `lean +leanprover/lean4:v4.36.0 verification/lean/CheckSnapshot.lean`.

A plan represents a terminating, deterministic analysis. It can select the next query based on the answer to the last one. Each query can have a different answer type, such as file bytes, an absent file, or a directory listing. The replay theorem proves that if a new snapshot gives the same answers to all previously recorded queries, the entire execution yields the same result and trace. Changes to unobserved inputs are allowed.

The hit theorem additionally requires equality of every input captured by the key. These include compiler identity, project options, root paths, check or lint mode, and the version of custom rules. A custom rule that reads other state must include that state in its key or bypass result caching. An unsaved editor buffer must participate in validation or use a separate session.

The companion TLC model explores changes to the key, source, existence probe and directory listing. Its preferred dependency may be absent, making the listing observable only on the fallback path. Run it with `tla2tools -workers 1 CheckSnapshot` from a scratch directory containing both `verification/tla/CheckSnapshot.*` files.

Both models assume a stable snapshot during a single validation and execution. They assume that the implementation captures all external observations and that equal fingerprints represent equal answers. Neither model verifies the JavaScript host, the hash function, nor the TypeScript compiler itself.

## Structural checker

Run `lean +leanprover/lean4:v4.36.0 verification/lean/Shape.lean` to check the primitive fragment. The three bits denote number, string and boolean. The theorems characterize assignment by membership inclusion, narrowing by disjoint partitions, and conditional types by distribution over their input constituents. The final theorem relates the two bit tests in the checker to that distribution when each branch has a constant result type. Zero represents the empty set in the model. Pulsec delegates uncertain or empty results to the compiler.

The proof concerns mask semantics. It does not establish parser correctness, structural object compatibility, the correspondence of Go code to Lean, or equivalence with all TypeScript semantics. The Go tests independently enumerate nonempty assignment masks and compare accepted declarations with the compiler.

## Lint root filtering

Run `lean +leanprover/lean4:v4.36.0 verification/lean/LintRoots.lean`. The model represents each parsed root as the sequence of statements visited by the two native lint rules. It proves that the absence of candidate nodes implies empty diagnostics for every assignment of the floating-promise predicate. Parsing, visitor completeness, filesystem observation and the implementation of the predicate are outside this theorem.

The symbolic result theorem in `Shape.lean` models one fact at a time. A recursive edge or a branch returning `never` contributes no exit. A fact is guaranteed exactly when there is a returning branch and all returning branches satisfy it. The companion `SymbolicFacts` model checks the result for all visitation orders and keeps unfinished results unavailable for reuse. Neither model determines whether a particular TypeScript expression returns.
