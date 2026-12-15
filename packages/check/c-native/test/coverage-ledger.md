# Native C coverage ledger

## 対象ファイル
engine.c, members.h, project.c, templates.h, flow.h, lint.h, builtins.h, syntax.c, check.h, main.c, test/core.c, test/fixtures.mjs, test/run.mjs, generics.h, README.md, test/JSX.tla, test/JSX.cfg, test/Imports.tla, test/Imports.cfg, test/jsx.pict, test/jsx.seed.tsv, test/jsx.tsv, test/streams.pict, test/streams.seed.tsv, test/streams.tsv, test/Fresh.tla, test/Fresh.cfg

## Obligations
- Keep a failed lowering sticky and retain later diagnostics. The existing CLI and partial-check tests cover this. Compare clean and injected status and stdout bytes per fixture.
- Visit executable blocks once, including callback bodies, loops and switch arms. Existing tests cover class methods and simple arrows. Add ASI, typed callbacks, unresolvable calls and shadowing.
- Check generic bounds, ASCII literal transforms and builtin argument and result types. Existing tests only cover identity and positive examples. Exercise invalid arguments, non-ASCII input, narrowing and assignment errors.
- Compare fresh-process samples only after both probes pass. Include clean diagnostic projects.

## PICT
The CLI model combines operation, input and format. Its 7 rows cover 16 pairs and 5 required cases. The call model combines origin, invocation and result. Its 14 rows cover 33 pairs and 6 required cases. Both models run through run.mjs.

必須の組み合わせ: cli.seed.tsv

必須の組み合わせ: calls.seed.tsv

Axes are JSX container, callback position and result handling. Compare exact diagnostic lines and incomplete status. The nine generated rows cover 21 valid pairs and three required cases.

必須の組み合わせ: jsx.seed.tsv

## TLA+
Pool.tla covers worker publication with two workers and three jobs. Flow.tla checks that the loop condition is visited after all modeled body outcomes and a body error survives the join. TLC with -dfid 10 explored 23 and 21 distinct states respectively. These models cover the stated invariants only.

Model the bounded JSX stack, mismatched closing tags and incomplete input. Check that acceptance requires a balanced stack with no previous mismatch. Model the import queue with repeated edges, self imports and a cycle. Verify unique expansion and complete reachability when drained. TLC explored 160 distinct states for JSX and seven for Imports. The Pool model checks publication for each individual worker phase.

## Additional obligations
- Generic class projections, imported signatures, generators, namespaces, array reducers and promise executors need typed lint regressions. Unknown receivers and unrelated methods remain incomplete.
- Numeric template suffixes, overload compatibility, exhaustiveness, capture guards and interpolations need positive and negative examples. Exercise conditional reads of optional fields, nullish fallback calls, loop exits, writes and inferred forward returns.
- Follow star exports only when a consumer imports through the barrel. Check cyclic and ambiguous exports, unresolved returns and non-root diagnostics.
- Review regressions cover async forward references, overload visibility, optional destructuring, incomplete boolean coverage and repeated subgraphs in union traversal. Include deep parse in multiple workers.
- Distinguish nested generic arguments, declaration boundaries, initialized callbacks, property writes returning their target, and rejections handled via closure references. Validate a promise-valued receiver of Object.defineProperty and a shadowed Object.
- Lazy member projection must preserve declaration ownership and optionality. Test class fields, inherited member signatures, imported type aliases, shadowed collections, unresolved projections and nested promise-valued methods.
- Exercise explicit generic return arguments, class instance method projections, nullable property checks, callback self references, aliases of Array.isArray and typed Map/Set assignment results.
- Exercise generic methods, optional identity arguments, named function recursion, conditional types with record constraints, case discrimination, indexed accessors, tuple destructuring, contextual callback signatures, and typed loop counters. Check that promise-valued and unknown branches stay visible.
- Check object guards, inherited Object properties, symbol membership, invalid operands, and builtin shadowing.
- Verify partial projections never classify an unknown element or parameter as non-thenable. Preserve the outer Promise even when its payload is opaque. Cover nested async recursion, mutable assignments and DAG traversal in lint.
- Distinguish a constrained promise parameter from an unconstrained generic, including name collisions. Check multiple overloads with different return kinds and class iterator methods.
- Stretch comparison found a spurious bare-return TS2322 and missed optional calls. Exercise explicit undefined returns versus required values, optional callbacks, Object.assign with a promise target, and tuple collection results.
- Exercise a second pairwise model for signature origin, invocation syntax, and result type, including unresolved and intentionally discarded results.

## Wave 2 obligations
- The existing CLI matrix covers plain TS. Exercise TSX elements, fragments, text, quoted attributes, spread attributes, nested callbacks, malformed closing tags and positions after a multiline element. Keep check incomplete for JSX.
- Existing class and import tests lack inherited async methods, namespace-qualified results and tuple destructuring in loops. Check both mixed promise and synchronous results and unresolved receivers. Verify guarded promises and handler types.
- Exercise Web API argument/result types, type aliases and class methods with negative cases. Keep unsupported options, ambiguous types and exhausted recursion budgets sticky.
- Compare both probes with the reference for all 15 fixtures and only benchmark complete pairs. Preserve module identity and root order with repeated imports.

## Wave 2 check obligations
- generics.h handles bounded, structurally decreasing alias applications. Check array element inference, tuple head/rest binding, the empty tuple, recursion limits, distributive unions, mapped records and invalid inactive branches. Check class bodies and calls through declared signatures, including bad arguments and an invalid method return.
- Verify the lint resolution changes with asynchronous class members, mixed awaits, computed callback positions, repeated barrels, destructured imports, guards, literal unions, Unicode properties and branch joins. Keep shadowed names and incomplete results visible.
- Check rest parameters on arrows and overloaded implementations. Exercise a callback inside a conditional argument, assertion return types, and Web Streams controller types including shadowed constructors. Check JSX expression order and UTF-16 offsets with C assertions. Require a barrel cycle to finish with a single diagnostic per call.
- Verify named class and generic alias imports in check with renamed bindings, type-only imports and bad method bodies. Do not emit dependency diagnostics at the importer. Check explicit return types and disallow unsupported constructors.
- Distinguish a closing tag at end of file from a truncated tag with no final delimiter. Re-run boundary mutants against C assertions.
- Preserve import order, direct export precedence and ambiguous star failures after indexing. Verify extension precedence and canonical relative imports against the existing unindexed fixture results. Recheck parser publication and cyclic import invariants with TLC.
- main.c and project.c share a bounded worker pool for root discovery, parsing and checking. Check root-only discovery against late dependencies, preserve the old source order for direct imports, and verify parallel and sequential publication in Pool.tla. The project file list and canonical path index may only change between worker phases.
- Ensure a synchronous assertion or predicate cannot hide the narrowed promise in a later expression. Cover an imported declaration, both branches and an unknown predicate target.
- Narrowings in a branch must not act as assignments when joining mutable variables. Asserted supertypes must retain an already known promise.

## Wave 2 evidence

The release and sanitizer builds passed the core assertions and 294 CLI tests each. Across the fifteen fixture snapshots all sixty outputs matched the reference bytes, including every injected probe. The fixture command exited 1 because incomplete cases returned 2. A row counts as complete only when both probe statuses also match and no files are unsupported.

The table gives independent/unsupported counts. Timing triples are interleaved clean medians in milliseconds for C, Go+C and the reference with BENCH_RUNS=9. A dash means the pair did not qualify.

| Project | Lint | Check | Lint medians | Check medians |
| --- | --- | --- | --- | --- |
| defu | 3/0 | 1/2 | 2.277 / 10.731 / 14.973 | — |
| ms | 1/0 | 1/0 | 2.199 / 10.544 / 14.481 | 2.379 / 10.968 / 23.779 |
| cookie | 1/0 | 1/0 | 2.412 / 10.127 / 14.367 | 2.463 / 10.971 / 15.156 |
| jose | 1/0 | 0/47 | 2.635 / 3.476 / 14.974 | — |
| neverthrow | 5/0 | 0/5 | 3.602 / 12.155 / 16.007 | — |
| immer | 18/0 | 2/16 | 3.531 / 12.232 / 16.780 | — |
| radashi | 167/0 | 8/159 | 5.857 / 14.918 / 19.963 | — |
| ts-pattern | 20/0 | 0/20 | 5.411 / 12.038 / 16.039 | — |
| es-toolkit | 404/0 | 0/410 | 11.411 / 20.957 / 26.881 | — |
| zod | 104/21 | 1/124 | — | — |
| kysely | 280/0 | 1/304 | 17.300 / 20.702 / 26.773 | — |
| hono | 97/60 | 0/157 | — | — |
| valibot | 541/36 | 0/577 | — | — |
| preact | 7/0 | 0/10 | 7.996 / 11.656 / 31.896 | — |
| trpc | 44/18 | 0/63 | — | — |

Before and after export indexing, path reuse and parallel root discovery, all fixture statuses, output comparisons and file counts agreed. The Radashi lint median changed from 19.124 to 5.857 ms on this host. The test runner measures fresh processes and these numbers are workload dependent.

Targeted mutation testing of three JSX parser conditions killed four of six mutants. Two surviving mutants accept equality in the preliminary closing-name length check. At that boundary the next byte is the terminating NUL and the subsequent delimiter check still rejects the input. The core assertions cover complete and truncated closing tags.

## Wave 3 obligations (2026-12-15)
- Check the catch parameter's lexical scope, inherited option, explicit annotation and TS2322. Existing try tests only return an unrelated binding. Check direct named re-exports against the target's declarations, reject duplicate, missing and unresolved exports.
- Exercise contextual stream methods by constructor, method and spelling. Existing controller tests have explicit types. Preserve shadowing, explicit annotations, nested discarded promises and unsupported results. Cover async iterator lookup, variadic tuples, assertion methods and unknown alternatives.
- Prefer declaration-based contextual typing over a syntax-only method table. The latter cannot distinguish a promise-returning user method from the platform method. Validate with negative cases, both fixture probes and sanitizer runs.

## PICT
The stream model combines controller kind, method syntax and body. The nine generated rows cover 21 pairs and three required cases including a nested diagnostic.

必須の組み合わせ: streams.seed.tsv

## TLA+
The existing Flow and Imports models cover sticky errors and dependency cycles. Fresh checks the lexical write condition over three events. TLC explored 21 states for Flow, seven for Imports and 60 for Fresh. No new queue or concurrent protocol is introduced.

## Additional Wave 3 obligations
- Verify getter-returned call interfaces only when all signatures have a void result. Reject mixed or merged signatures. Cover imported namespaces, Web API declarations and constructors, shadowed globals, nested calls in assignment and callback bodies. Check contextual this against the generic wrapper declaration, including a promise-valued method.
- For two-parameter aliases, validate both conditional arms before instantiation, scope infer variables to the true arm, distribute over unions, permit recursion only on a smaller array element, and reject incorrect arity, hidden references and constructor shadowing. Compare primitive and array element assignments. The prior mapped and head/rest tests exercise one parameter only.
- For noUnusedLocals and noUnusedParameters check module versus script scope, nested reads, shadowing, writes, exported names, parameter underscores, type references and overrides. For untracked imports, generic parameters, destructuring and overloaded declarations, retain incomplete status.
- Prevent platform fallback for lexically shadowed APIs, including later declarations. Keep hoisted block var incomplete. Require the unmodified Error base and no then declaration for derived error projections. Check generic byte buffers, variadic tuple indices, readonly arrays, and dynamic string-indexed interfaces.
- Check a fresh collection assigned to a field declared unknown. Use the receiver only for known mutators and only without a later replacement or competing write. Other declared receiver types must retain their own method results. Fresh.tla models the bounded proof obligation for lexical write scanning. Scope and syntax recognition are checked separately by counterexamples.
- Check Promise.all on typed arrays and tuples, tuple assertions, array mapping with async callbacks and heterogeneous slots. Keep unresolved tuple elements opaque and verify that one slot cannot substitute for another. Include direct discarded arrays and nested promise collections.
- Object.entries of string index signatures supplies key and value slots. Set iteration preserves its element, unknown elements stay incomplete. Verify lexical shadows of constructors and destructured names.
- Check homomorphic mapped aliases against an exact value projection, remapped keys and a changed value. A string index signature does not declare a named then property. Reject computed properties and declaration merging. Exercise conditional record keys with invariant array elements.
- Once an overload return has become opaque, additional signatures cannot make it determinate. Keep the implementation body visible and reject discarded unresolved calls. Check a long signature list against the same visit budget.
- For a fresh empty array, project an element only from a single indexed assignment in the immediately following loop, consumed by the immediately following Promise.all. Reject aliasing, intervening writes, unknown elements and later reuse. Verify diagnostics inside loop and consumer.
- Check length on strings, arrays and unions while preserving user-defined length types. Gate symbolic disposal on an explicitly included library and reject local type or Symbol replacements. Verify async disposal diagnostics. Check compound field replacement and references embedded in templates.
- Check one-way assignment of Promise to PromiseLike for closed primitive results, await, resolution, incompatible payloads, shadowing and invalid async annotations. A shorter overload is allowed only when the implementation's additional parameters are optional. Test required tails, implementation-only calls and parameter mismatch.
- Reject a false assignment to PromiseLike after recursive await. Explicit Promise.resolve payloads and nested promise annotations must not preserve a promise wrapper that TypeScript flattens.
- Extend the unused binding obligation to named import groups. Compare tsgo positions, TS6192 for a wholly unused group, TS6133 for a value or inline type, TS6196 for an import type declaration, and exemptions for aliases starting with an underscore. Class imports remain incomplete with unused checks.

## Wave 3 verification log (2026-12-15)
- The C core tests and 342 CLI cases passed in both release and ASan plus UBSan builds. The adapter and unit sources passed Clang C11 with -Wall -Wextra -Werror. The executable links only libSystem on macOS.
- The fixture runner returned 1 in both builds. All 60 stdout comparisons matched the reference, including all 30 injected diagnostics. Both probes matched exit status and bytes with zero unsupported files on 11 lint and two check projects. Lint still declined 8 files in trpc, 19 in zod, 3 in valibot and 44 in hono. Check still declined 2 in defu, 47 in jose, 4 in neverthrow and 16 in immer.
- The 13 qualifying mode and project combinations were timed over nine rotating rounds. The C executable had the lowest median in all 13. No timing was recorded for the other combinations.
- Fourteen additional named import cases matched reference exit status and JSON. Targeted mutation of the three option comparisons at project.c lines 361 through 367 killed all three mutants. This check does not cover the full lowering.
