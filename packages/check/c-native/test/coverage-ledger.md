# Native C coverage ledger

## 対象ファイル
engine.c, type_eval.h, bounded.h, members.h, project.c, templates.h, flow.h, lint.h, builtins.h, syntax.c, check.h, main.c, test/core.c, test/fixtures.mjs, test/run.mjs, generics.h, README.md, test/JSX.tla, test/JSX.cfg, test/Imports.tla, test/Imports.cfg, test/jsx.pict, test/jsx.seed.tsv, test/jsx.tsv, test/streams.pict, test/streams.seed.tsv, test/streams.tsv, test/Fresh.tla, test/Fresh.cfg, test/pick.pict, test/pick.seed.tsv, test/pick.tsv, test/Guard.tla, test/Guard.cfg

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

## Wave 4 obligations (2026-12-15)

## 対象ファイル
- README.md, builtins.h, check.h, engine.c, flow.h, lint.h, members.h, syntax.c, test/run.mjs, test/fixtures.mjs, test/Variants.tla, test/Variants.cfg, test/variants.pict, test/variants.seed.tsv and test/variants.tsv. Limit semantic changes to typed lint. Reuse the preexisting CLI and fixture harnesses.
- Baseline tracing reproduced 3, 8, 19 and 44 incomplete roots. Compare declaration-based projection with syntax shortcuts. Select projection because identifier spelling cannot prove a method's return type. Reject untyped guesses even when the clean fixture would agree.
- Exercise true and false branches of literal discriminants, impossible fields, optional callables, inherited contextual methods and explicit callbacks. Distinguish synchronous, asynchronous and unresolved returns, including nested statements. Prior tests cover qualified enum tags and stream constructors but not these combinations.
- Cover library method resolution with DOM enabled, disabled and shadowed. Include returned collections and rejection handlers. Exercise label traversal, type literals in signatures and conditional object expressions. Require both fixture probes and exit codes. Exclude incomplete cases from speedup claims.

## PICT
必須の組み合わせ: variants.seed.tsv
The axes are the discriminator, selected method result and unselected method result.

## TLA+
Variants checks that rejected branches never contribute a result, an unknown selected arm stays incomplete and a selected promise remains visible. This abstract model does not verify parsing.

## Additional Wave 4 obligations
- Add tuple rest iteration and constant index projection, including a missing union property and a promise-valued alternative. Test forward const member calls with unresolved and shadowed receivers. Check explicit return annotations, fluent this, and methods with nested callbacks.
- DOM methods must resolve through platform types or unshadowed globals. DOM node insertion returns the argument type, not void. Streams preserve promises on write, cancel, pipeTo and close. Verify annotations and callbacks in nested scopes, method overload ambiguity, class bodies, and discarded calls inside labelled loops.
- Check annotated factory results against the actual declaration's type parameters. Apply the context only to a directly supplied callback, including later argument positions. Verify assignment of arrow functions to nested methods, explicit type overrides, nullable callbacks, independent return classification, namespace imports and untrusted wrappers. Test primitive versus mixed overloads and generic rest slots.
- Validate indexed field annotations and double assertions with promise-valued and unresolved members. Check large modules with a discarded promise past the previous IR bound, exhaustion remains sticky. Exercise member-only contexts and annotated this, array-valued class fields, local mutable versus opaque records, generic callback tuple returns and forEach destructuring.
- Distinguish generic type-level callbacks with fixed tuple slots from arbitrary overloaded signatures. Test forward explicit exports, class methods returning void despite returns inside nested functions, object shorthand, async handlers, and aliases returning records with non-callable recursive then. Verify consumer diagnostics do not leak out of imports. Check labelled tuples and nested expressions independently.
- Compare same-type and mixed nullable receivers, set insertion and replacement, optional then callbacks, explicit aliases hiding wildcard exports and nested writes inside guards. Measure incomplete C runs separately for cost tracking while keeping parity failures fatal.
- syntax.c separates void return annotations before a declaration. Check the semicolon-free tuple alias, an uninvoked generator passed to identity, nested generator diagnostics, and unconstrained type parameters in curried callbacks. Compare writes with reads in loop bodies.
- Separate generic declaration-site body checks from unknown call-site element types. Keep conditional argument objects distinct from return annotations, validate a direct array guard and shadowing, and retain opaque map elements through filter. Require a diagnostic for discarded promise elements.
- Check labelled tuple indexing, nullable array elements via typeof, Set values consumed by Array.from and async map, and deferred records returned from imported functions. Include callback promises, additional returns, unknown fields and shadowed builtins. Generic callback annotations refer to declaration sites only.
- Check an object rest callback in map with and without access to the omitted result. Preserve ordinary contextual inputs. Benchmark partial rows only in lean mode with an explicit flag. Require each timed process to reproduce its own preflight and both competitors to match the reference.
- check.h and syntax.c carry module-local declaration, import and re-export indices. Preserve source ordering, shadow checks, merged declarations, ambiguity, missing names and module boundaries. Compare all fixture stdout, status and counters before and after indexing.
- Verify namespaces as separately recognized declaration bodies, including const callbacks, invalid statements and nested promise diagnostics. For class string index signatures require an exact non-executable signature and retain the original class scope and method locations.
- Check inherited interface plainness up to the built-in Error type, including shadowing, ambiguous merges, inherited then, cycles and curried callbacks outside argument zero. Test recursive type literals whose then field refers to a boolean-or-object alias, including callable and unknown alternatives.
- Exercise a negated Array.isArray early return with a callback-or-array union, loop initialization with multiple declarations and a constant computed field on a nullable weak set. Check alternate method results, shadowing and reassignment. Verify projected array members only after a direct object field assignment.
- Match imported unique symbols by their exporting module and declaration, reject wrong-module and shadowed identifiers. Check semicolon-free computed signatures, aliased interface imports, unused computed destructuring and unknown callback results. Compare promise-valued properties and array operations.
- Check direct imports and same-source re-exports in a root, and string split by a regex versus an unknown separator. Track a fresh record array field only in an immediately following guarded call, excluding replacement and unknown elements. flow.h tracks this statement pair.
- Test closed type literals with plain named properties in exported intersections, quoted then, computed keys, promise aliases and unknown method result. Verify Promise-derived interfaces as map results and member access before trusting their unsubscribe callbacks.
- Check AsyncLocalStorage.run from node:async_hooks with one typed callback. Reject shadowed constructors, unrelated modules, spread arguments and unresolved callbacks. Check a curried named handler returned by a constrained generic arrow against an explicitly annotated method result.
- Test unshadowed class instanceof narrowing and unknown/overridden constructors. Classify await results of closed classes with indexed annotations only in type positions. Reject computed then fields. Test nested arrays initialized by indexed logical assignment and mixed element effects.
- Cover single-key Pick over declared interface members, named functions returning a callback alias, incomplete return types, optional parameters, unknown callback and promise-returning callbacks. Reject unpicked fields, shadowed Pick and extra type keys.
- Validate the negative cases from independent review. The true branch of instanceof must preserve an existing derived method result. The contextual argument index excludes a TypeScript this parameter. A fresh assignment may not replace a declared custom async method.

## Wave 4 verification log (2026-12-15)
- Clang passed C11 syntax and warning checks with -Wall -Wextra -Werror. Both builds passed the core tests and 424 CLI tests. ASan and UBSan reported no errors on the tests or the fixtures. The release executable links only libSystem on macOS.
- PICT covered all 21 valid pairs in ten cases, including four seeds. TLC checked Variants with depth-first iterative deepening through completion (704 states generated, 256 distinct). Targeted source mutation at the only_field_reads guard in engine.c killed all four mutants. These checks cover a subset of the analysis.
- Both fixture runs returned 1. All 34 stdout byte comparisons matched, including all 17 injected diagnostics. Exit status and bytes matched with zero unsupported files for 12 of 15 lint projects and both check projects (ms and cookie). The unsupported lint count decreased from 74 to 29. All 577 valibot files ran independently.
- With LEAN_BENCH=1 and BENCH_RUNS=9 the C executable recorded the lowest median on the 14 complete combinations. Three lint measurements carry the Partial flag. These do not qualify for speed comparisons.
- An LLVM profile identified repeated module scans during type declaration lookup. Before and after indexing, status, JSON and counters agreed for all 15 original inputs. Nine alternating rounds on the four target projects measured median milliseconds of 111.00 to 21.74 for zod, 32.09 to 22.15 for valibot, 17.73 to 15.01 for hono and 7.70 to 7.24 for trpc. This intermediate comparison isolates the index change.

## Remaining Wave 4 lint files
Paths below are relative to the source directory of each fixture. The remaining expressions include indirect stream controllers, generic callback constraints, conditional schema types, contextual JSX callbacks and middleware. Recheck the output of the release binary without PULSEC_NATIVE_STATS for individual filenames.
- trpc (3) `unstable-core-do-not-import/http/resolveResponse.ts`, `unstable-core-do-not-import/stream/jsonl.ts`, `unstable-core-do-not-import/stream/sse.ts`.
- zod (9) `v3/ZodError.ts`, `v3/types.ts`, `v4/classic/from-json-schema.ts`, `v4/classic/schemas.ts`, `v4/core/core.ts`, `v4/core/errors.ts`, `v4/core/schemas.ts`, `v4/core/to-json-schema.ts`, `v4/core/util.ts`.
- hono (17) `hono-base.ts`, `client/client.ts`, `helper/dev/index.ts`, `helper/ssg/middleware.ts`, `helper/websocket/index.ts`, `jsx/base.ts`, `jsx/components.ts`, `jsx/context.ts`, `jsx/streaming.ts`, `jsx/dom/render.ts`, `jsx/dom/intrinsic-element/components.ts`, `jsx/hooks/index.ts`, `jsx/intrinsic-element/components.ts`, `jsx/signal/index.ts`, `middleware/timing/timing.ts`, `router/reg-exp-router/prepared-router.ts`, `router/trie-router/node.ts`.

## Wave 5 obligations
- Extend the single-key Pick tests to multiple keys on lazy interfaces. Compare selected and excluded methods, both key orders, opaque and promise-valued returns. Preserve shadow checks. Prefer lazy filtering over eager expansion of unrelated recursive fields.
- Exercise chained ReadableStream.pipeThrough with an actual transform, shadowed constructors, cancellation and nested diagnostics. Check delegated async generators against explicit void and promise-collection completion types.
- Run both fixture modes for all requested projects. Only time pairs with complete clean and injected parity. Keep partial status fatal.

## PICT
必須の組み合わせ: pick.seed.tsv

## TLA+
The Guard model below covers the flow change. Static type projection and fixture selection do not change worker transitions.

### Wave 5 factory and collection coverage
- Track a lexical factory declaration through ReturnType and Map.get/values only when its identity agrees at the read. Exercise an early read, shadowing and an async method. Do not mutate published IR. Bind only independently known recursive object methods while checking their siblings.
- Exercise a local generic factory whose stream result is independent of the type argument, an imported generic zero-argument callback wrapper, spread and unknown results. Check the shape of the callback signature before using its actual return.

### Wave 5 check coverage
- Validate a single star re-export against the indexed, resolved module. Require a real external module, no export assignment, no self edge or second star. Keep source diagnostics and independently check subsequent root assignments. Compare with the existing named export collision tests.
- Lower same-primitive assertions through the checked expression. For const assertions restrict object literals to primitive fields, retaining readonly flags for writes. Reject cross-primitive casts and unresolved properties.

### Wave 5 tuple and callback coverage
- For a leading tuple spread, preserve each slot across equal-width union arms. Reject varying widths, rest elements and opaque branches. Validate an annotated async array mapper, discarded promise, awaited slot and nested diagnostics.
- Resolve curried callback contexts only for an unmerged call interface whose generic overloads return the same named callback with their own type parameter. Exercise mismatched results, unresolved callbacks and explicit overrides.

### Wave 5 constructor and resource coverage
- Resolve an indexed InstanceType from a generic constraint through an imported namespace constructor alias. Require a unique declaration and a fixed instance interface. Exercise async, sync, unknown, shadowed and ambiguous members.
- Infer resource method calls from the identity component of an imported T & AsyncDisposable factory. Preserve async completion, nested calls and unknown returns, and require an enabled disposable library. Do not treat a using binding as an ordinary discarded call.

### Wave 5 generic calls and maps
- An explicit instantiation of a locally declared single-parameter generic with a naked return T must project the supplied type even if inference cannot recover it from an input. Reject multiple arguments and unrelated nongeneric functions.
- For map over an array or an empty tuple, verify discarded results from synchronous and asynchronous callbacks, unknown results and non-array alternatives. Reuse the existing mapper and callback traversal.

### Wave 5 constraints and guarded collections
- Resolve explicit properties before a string index on a type literal. Retain the first generic bound across a following default parameter. Test promise overrides, missing properties, dynamic iteration and constructor-valued parameters. Check a const initialized by a logical conjunction only inside a direct truthy guard. Keep shadowing and other receivers conservative.

### Wave 5 rest callback coverage
- For an interface method with a rest array, recover a callback from a union with a non-callable data interface. Verify direct assignments and chaining through an imported factory. Reject two callable alternatives, overloaded declarations, unresolved payloads and explicit annotations overriding the context.

### Wave 5 captured callback coverage
- Retain annotated outer parameters in a generic arrow returning a call with a named function expression. An imported URLSearchParams factory must return its own unique const, with no shadowing or alternate returns. Coalesced callbacks must agree on the built-in result. Verify overrides, nested promise diagnostics and absent libraries.

### Wave 5 review counterexamples
- Keep a disjunction following a conjunction intact, including promise-returning left arms. Reject widened const object literals in mutable bindings. Preserve namespace-local aliases over module declarations, including names in constructor results. Capture outer parameters across a trailing type assertion on the call.
- For keyof T extends never, evaluate the true arm only for T resolved to unknown. Require a real default and an exact conditional, test a concrete argument as well as both branch effects. Exercise a synthetic bracket key without an attached token subtree.

## TLA+
Guard.tla models binding a conjunction, possible reassignment and a truthy read. Narrow only a direct test of an immutable binding with no trailing alternative. Check that every possible truthy value remains represented. The model does not verify token parsing.

### Mutation boundaries
- Test zero and 63-slot prefixes, a full 64-slot tuple followed by another slot, and a missing spread whose suffix would otherwise shift left. A nontrivial guard must not select the constructor branch just because its first token mentions the binding.

### Wave 5 conditional calls
- A string-or-callback property can return a promise on the callable arm of a direct typeof conditional. Test unknown alternatives and incorrect guard members. For a single unbraced call in for-of, retain the iteration variable only in the loop body. Test shadowing on both sides of the boundary.

### Const object aliases
- Check reassignment through a mutable copy of a readonly literal. The reference reports TS2322 for a new literal value. Until exact property literals are represented, reject this target even through an alias.

### Delegated iterator defaults
- Compare omitted AsyncIterableIterator completion (the library default is any), explicit promise arrays and unresolved completion types. Verify nested discarded promises independently. This protects the existing delegation in kysely/src/kysely.ts against a regression when tracking explicit completion types.


## Wave 5 verification log (2026-12-15)

The CLI suite expanded from 424 to 460 tests. The Pick model exercised seven rows covering 16 pairs and four seeds. TLC explored 24 distinct Guard states. Targeted tmtc mutations at the conjunction guard and tuple prefix check were killed in 13 of 13 cases. This is a sample of two decisions.

The table shows independent/unsupported counts. Every stdout matched the reference byte for byte on both clean and injected inputs. Every row with unsupported files returned status 2 on both inputs and failed parity. All other rows matched both statuses. Each timing cell is a nine-run median in milliseconds in C / Go+C / reference order, measured in rotating order with LEAN_BENCH=1 and BENCH_RUNS=9.

| Project | Lint | Check | Lint ms | Check ms |
|---|---|---|---|---|
| ms | 1/0 | 1/0 | 4.362 / 20.104 / 27.459 | 4.536 / 19.905 / 43.064 |
| cookie | 1/0 | 1/0 | 4.151 / 17.366 / 25.002 | 4.550 / 20.007 / 27.640 |
| defu | 3/0 | 1/2 | 4.063 / 17.772 / 24.906 | — |
| neverthrow | 5/0 | 1/4 | 5.187 / 20.363 / 26.790 | — |
| preact | 7/0 | 0/10 | 10.562 / 20.454 / 54.391 | — |
| immer | 18/0 | 2/16 | 5.799 / 21.047 / 28.209 | — |
| ts-pattern | 20/0 | 1/19 | 7.453 / 21.427 / 29.259 | — |
| jose | 1/0 | 0/47 | 4.059 / 6.284 / 25.669 | — |
| trpc | 62/0 | 6/57 | 9.217 / 30.544 / 36.556 | — |
| zod | 120/5 | 3/122 | — | — |
| hono | 142/15 | 0/157 | — | — |
| radashi | 167/0 | 10/157 | 9.800 / 29.015 / 37.698 | — |
| kysely | 280/0 | 1/304 | 30.953 / 40.526 / 51.283 | — |
| es-toolkit | 404/0 | 0/410 | 16.934 / 35.290 / 44.787 | — |
| valibot | 577/0 | 0/577 | 37.983 / 51.378 / 75.486 | — |

Remaining lint files relative to each source root

- zod (5) `v3/ZodError.ts`, `v3/types.ts`, `v4/classic/schemas.ts`, `v4/core/schemas.ts`, `v4/core/util.ts`
- hono (15) `helper/dev/index.ts`, `helper/websocket/index.ts`, `hono-base.ts`, `jsx/base.ts`, `jsx/components.ts`, `jsx/context.ts`, `jsx/dom/intrinsic-element/components.ts`, `jsx/dom/render.ts`, `jsx/hooks/index.ts`, `jsx/intrinsic-element/components.ts`, `jsx/signal/index.ts`, `jsx/streaming.ts`, `middleware/timing/timing.ts`, `router/reg-exp-router/prepared-router.ts`, `router/trie-router/node.ts`

Check still needs recursive conditional and mapped aliases, generic indexed writes and spread inference for defu, followed by generic class and overload resolution for neverthrow. Unsupported compiler settings remain a separate blocker on several projects.

Both core builds passed. Release and ASan+UBSan each passed 460 CLI tests. The sanitizer run reproduced all 60 release fixture results without sanitizer reports. Both fixture commands exited 1 because of remaining unsupported files. The release executable links only libSystem.

## Wave 6 obligations
The Wave 5 tuple tests distinguish a directly unknown slot from a promise. Add a second nesting level to separate uncertainty about the slot itself from uncertainty about its contents. Test direct reads, discarded arrays and unions. For imported computed keys, require a proven symbol initializer with an unshadowed constructor. Reject string-valued keys, shadowing and explicit then members. Check a typed filter followed by forEach on an optional mapped array, including an unknown receiver and a promise-producing callback body.

## 対象ファイル
engine.c, members.h, test/run.mjs, test/nesting.pict, test/nesting.seed.tsv, test/nesting.tsv, test/Tag.tla, test/Tag.cfg

## PICT
必須の組み合わせ: nesting.seed.tsv

## TLA+
not_applicable: The nested collection rule is a pure type calculation without flow transitions.

### Wave 6 guarded tags and indexed writes
Extend the existing variants model to cover an intersection with unrelated metadata and string tags from a mapped identity factory. Require the exact tuple constraint, key membership and identity result. Reject arbitrary transforms, unknown tags, unsupported metadata and asymmetric callback effects. Check that the fact is local to the branch. In check, compare the single any spread with ir_expr.go and test all legal primitive keys, invalid keys, missing values and later TS2322.

### Wave 6 callback context
An asserted rest arrow can return a named async function under a callable interface with one function result and one promise result. Reject two functions, missing declarations or inherited signatures. Exercise awaited arrays and explicit parameter overrides.

## TLA+
test/Tag.tla checks guarded selection and scope exit with known, ambiguous and unresolved tag mappings. It does not model parsing, alias resolution or mutation of the receiver.

### Wave 6 pattern routing
Guard a union of strings and tuples with a terminating continue. Narrow true versus RegExp only on a direct inequality. Preserve promise element types through numeric match lengths and nullable offset reads. Test fallthrough, shadowing, invalid matcher alternatives and callback effects. Recheck Flow and Tag with TLC.

### Wave 6 descriptor operations
Test generic object targets in declarations with a dependent key, optional mapped keys on a free type, setter values indexed by a loop key, descriptor maps and aliases of the Function constructor. Keep concrete thenables, unresolved type arguments, shadowed globals and invalid key remaps visible.

### Wave 6 check iteration
Lower a const array iteration in an isolated body scope. Validate each spread operand before merging element types. Cover shadowing and invalid keys, noniterable sources, later errors and body errors. Reject an assertion from a constrained generic when the target may be incompatible. Test zero-argument constructor results for the shadowed Function case.

### Wave 6 review
Test a renamed namespace with a conflicting same-name factory and a mapped parameter escaping through identity inference. Treat the apparent mapped target as plain only at a discarded defineProperty call. Restrict indexed setter inference to loop keys.

### Wave 6 symbol constants
Check immutable Symbol.for declarations with inferred and explicit unique identity, and typeof aliases over these constants and string literals. Existing tests only cover unique symbols in lint. Exercise cross-assignment, a shadowed constructor, wrong arity, wrong key type, mutable and uninitialized unique declarations, an unrelated alias and later errors. Never collapse two declarations to a common unique identity even with identical registry keys.

## Wave 6 verification log (2026-12-15)

Release and ASan+UBSan each passed the C core and 478 CLI tests. The six nesting rows cover 16 pairs and five required cases. TLC with iterative deepening explored 48 distinct states for Tag and 21 for Flow. The final targeted mutation sample killed all six mutations at the spread, index and registry argument checks. This is not an engine-wide mutation score.

Independent/unsupported counts were identical on clean and injected inputs and across builds. Every stdout matched the reference byte for byte, including incomplete runs. A nonzero unsupported count means C exited 2 on both inputs and neither passed parity. Every completed row matched both exit codes. The fixture runner exited 1 for both builds because some rows were incomplete. Each timing is a nine-run rotating median in milliseconds in C / Go+C / reference order. The harness skipped timing for incomplete rows.

| Project | Lint | Check | Lint ms | Check ms |
|---|---|---|---|---|
| ms | 1/0 | 1/0 | 3.742 / 17.899 / 24.181 | 3.986 / 18.628 / 39.083 |
| cookie | 1/0 | 1/0 | 4.648 / 19.321 / 26.477 | 4.450 / 19.651 / 25.391 |
| defu | 3/0 | 1/2 | 3.842 / 17.736 / 23.861 | — |
| neverthrow | 5/0 | 1/4 | 6.060 / 21.901 / 29.608 | — |
| preact | 7/0 | 0/10 | 8.547 / 18.261 / 49.860 | — |
| immer | 18/0 | 3/15 | 7.146 / 23.993 / 31.727 | — |
| ts-pattern | 20/0 | 2/18 | 7.920 / 23.185 / 30.260 | — |
| jose | 1/0 | 0/47 | 5.484 / 7.568 / 27.068 | — |
| trpc | 62/0 | 6/57 | 8.230 / 26.612 / 33.468 | — |
| zod | 122/3 | 3/122 | — | — |
| hono | 145/12 | 0/157 | — | — |
| radashi | 167/0 | 10/157 | 9.955 / 29.570 / 36.598 | — |
| kysely | 280/0 | 1/304 | 28.663 / 37.994 / 46.518 | — |
| es-toolkit | 404/0 | 0/410 | 17.802 / 37.232 / 46.035 | — |
| valibot | 577/0 | 0/577 | 36.828 / 51.997 / 74.796 | — |

### Remaining lint files

- zod (3) `src/v3/types.ts`, `src/v4/classic/schemas.ts`, `src/v4/core/schemas.ts`
- hono (12) `src/helper/dev/index.ts`, `src/hono-base.ts`, `src/jsx/base.ts`, `src/jsx/components.ts`, `src/jsx/context.ts`, `src/jsx/dom/intrinsic-element/components.ts`, `src/jsx/dom/render.ts`, `src/jsx/hooks/index.ts`, `src/jsx/intrinsic-element/components.ts`, `src/jsx/signal/index.ts`, `src/middleware/timing/timing.ts`, `src/router/reg-exp-router/prepared-router.ts`

The remaining expressions include contextual refinements, registry callbacks, standard schema accessors and constructor projections in zod. Hono still needs JSX hook results, DOM and stash operations, timing context augmentation, and router and handler signatures. These are unresolved expressions, not proof that a method is synchronous.

### Remaining check work

Run `PULSEC_NATIVE_STATS=0 ../build/pulsec-check-c check -p "$config" --json >/dev/null` for the exact file list on stderr. Use the project configuration selected by test/fixtures.mjs. An unsupported compiler option marks every file in the project incomplete, even where the body also has an independent lowering gap.

- defu needs recursive MergeObjects and Merge conditionals, tuple recursion with constrained infer, generic callable interfaces, merger callbacks, and recursive function inference.
- neverthrow needs Result and ResultAsync generic classes, overloaded factories, mapped tuple inference, generators and narrowing through isOk.
- preact needs JSX configuration, factory and fragment resolution, TSX and ambient declarations.
- immer needs proxy and plugin types, generic draft mappings and class methods. The symbol constants in src/utils/env.ts are now independent.
- ts-pattern needs symbol-keyed matcher access, recursive conditional types, type predicates and the parameter property on NonExhaustiveError. The declarations in src/internals/symbols.ts are now independent.
- jose has project-wide configuration blockers including rootDir, forceConsistentCasingInFileNames, noImplicitOverride, noImplicitReturns, allowUnreachableCode, allowUnusedLabels, verbatimModuleSyntax and erasableSyntaxOnly. Its check graph includes 47 files and its lint configuration has one root.
- hono also has project-wide configuration gaps including composite, rootDir and Node ambient types. es-toolkit inherits verbatimModuleSyntax and forceConsistentCasingInFileNames. valibot uses verbatimModuleSyntax. No additional projects are certified by these observations.

Outstanding paths for the first five projects, relative to their fixture roots

- defu (2) `src/defu.ts`, `src/types.ts`
- neverthrow (4) `src/_internals/error.ts`, `src/_internals/utils.ts`, `src/result-async.ts`, `src/result.ts`
- preact (10) `src/dom.d.ts`, `src/index.d.ts`, `src/jsx.d.ts`, `test/ts/custom-elements.tsx`, `test/ts/dom-attributes.test-d.tsx`, `test/ts/jsx-namespace.test-d.tsx`, `test/ts/preact-global.test-d.tsx`, `test/ts/preact.tsx`, `test/ts/refs.tsx`, `test/ts/toggle-event.test-d.tsx`
- immer (15) `src/core/current.ts`, `src/core/finalize.ts`, `src/core/immerClass.ts`, `src/core/proxy.ts`, `src/core/scope.ts`, `src/immer.ts`, `src/internal.ts`, `src/plugins/arrayMethods.ts`, `src/plugins/mapset.ts`, `src/plugins/patches.ts`, `src/types/types-external.ts`, `src/types/types-internal.ts`, `src/utils/common.ts`, `src/utils/errors.ts`, `src/utils/plugins.ts`
- ts-pattern (18) `src/errors.ts`, `src/index.ts`, `src/internals/helpers.ts`, `src/is-matching.ts`, `src/match.ts`, `src/patterns.ts`, `src/types/BuildMany.ts`, `src/types/DeepExclude.ts`, `src/types/DistributeUnions.ts`, `src/types/ExtractPreciseValue.ts`, `src/types/FindSelected.ts`, `src/types/InvertPattern.ts`, `src/types/IsMatching.ts`, `src/types/KnownPattern.ts`, `src/types/Match.ts`, `src/types/Pattern.ts`, `src/types/PrimitivePattern.ts`, `src/types/helpers.ts`

## Wave 7 lint projections

Existing tests cover simple indexed fields, single interface bases, contextual callbacks and descriptor targets. Exercise repeated indexed access, generic method constraints, imported namespaces, inherited callback contracts, class fields and definite assignment. Pair plain results with thenables, shadowing and unknown members. Require clean and injected fixture comparisons for every completed project. Reuse the existing combinatorial and formal cases.

### Wave 7 collection and callback results

Cover forwarded generic callbacks, initialized indexed arrays, mixed array spreads, map entry iteration, optional cleanup and DOM unions. Exercise async callback and array element counterexamples. Keep dynamic methods on unresolved receivers unsupported. Verify tuple holes, shadowed imports and overload agreement.

### Wave 7 declaration resolution

Check a type-only star followed by named re-exports, an inherited void method versus an async method, and a generic array return inferred from the last argument. For overloaded reference factories require every signature to agree on the projected generic wrapper and nullable alternatives. Verify module augmentation through a key-constrained getter and a local imported alias. Keep computed or conflicting signatures unresolved.

### Wave 7 check

The existing tuple suite handles unconstrained variadic inference. Add head and rest constraints with positive and negative branches, unions and unsupported constraints. Use the verified subtype operation for each concrete constraint. Existing re-export tests cover single stars. Require disjoint direct declarations for multiple stars and reject duplicate names and uninspected transitive stars. Check derived Error constructors with public parameters, definite initialization across nested catch branches, invalid super arguments, shadowed builtins and later errors.

### Wave 7 review

Preserve the declared return when a callable object context supplies destructured parameters. Check augmented fields against the originating interface and compare wrong keys and conflicting extensions. Preserve promise effects through a type-only barrel, quoted fields, a later class declaration, generic identity imports, and an overloaded nullable wrapper. Require exact TS2322 text for a literal assigned to never.

## Wave 7 verification log (2026-12-15)

Release and ASan+UBSan passed the C core and all 492 CLI tests. Clang accepted the C11 sources with -Wall -Wextra -Werror. The release executable links only libSystem. This wave reused the existing formal and combinatorial artifacts.

Both builds produced identical counts and comparisons on clean and injected inputs. All 1,828 lint files are independent. The 15 outstanding lint files above are resolved. Check covers 32 independent files with 1,877 unsupported. Every zero-unsupported row matched reference JSON bytes and exit status on both inputs. All injected probes were present. The other 13 check rows matched JSON but returned 2 on both inputs, so both fixture runs exited 1. Timings are rotating nine-run clean medians in milliseconds for C / Go+C / tsgo. Incomplete rows were excluded from timing.

| Project | Lint independent/unsupported | Check independent/unsupported | Lint ms | Check ms |
| --- | --- | --- | --- | --- |
| defu | 3/0 | 1/2 | 2.306 / 10.786 / 15.205 | — |
| ms | 1/0 | 1/0 | 2.419 / 11.273 / 15.545 | 2.444 / 11.701 / 25.200 |
| cookie | 1/0 | 1/0 | 2.552 / 10.941 / 15.248 | 2.543 / 11.901 / 16.083 |
| jose | 1/0 | 0/47 | 2.703 / 3.767 / 16.049 | — |
| neverthrow | 5/0 | 1/4 | 3.243 / 12.648 / 16.858 | — |
| immer | 18/0 | 4/14 | 3.540 / 12.991 / 17.326 | — |
| radashi | 167/0 | 10/157 | 5.689 / 15.287 / 19.780 | — |
| ts-pattern | 20/0 | 3/17 | 4.395 / 12.336 / 16.564 | — |
| es-toolkit | 404/0 | 0/410 | 11.194 / 21.406 / 27.324 | — |
| zod | 125/0 | 3/122 | 23.734 / 63.849 / 78.419 | — |
| kysely | 280/0 | 2/303 | 19.367 / 22.907 / 29.584 | — |
| hono | 157/0 | 0/157 | 18.328 / 54.771 / 79.298 | — |
| valibot | 577/0 | 0/577 | 24.919 / 34.503 / 47.864 | — |
| preact | 7/0 | 0/10 | 6.481 / 12.905 / 32.896 | — |
| trpc | 62/0 | 6/57 | 6.396 / 19.100 / 23.837 | — |

Check gained one independent file each in immer, ts-pattern and kysely. Remove `src/internal.ts` and `src/errors.ts` from the Wave 6 outstanding lists for immer and ts-pattern respectively. The defu merge still requires recursive mapped types, dependent keys and callable generics. The neverthrow overloads, preact JSX settings and jose compiler options remain unresolved.

## Wave 8 check
- Extend existing binary alias and shared-key coverage to constrained declarations, recursive tuple tails, intersections and indexed access. Check both conditional branches, scope, type argument bounds and unsupported instantiation.
- Check dependent callback signatures, contextual rest arguments, recursive calls and indexed writes. Reject wrong keys, wrong arguments and unresolved callback operations. Preserve subsequent TS2322 reports and compare both fixture probes.
- Exercise annotated defaults with a named configuration, omissions, incompatible values and ambient declarations. For unary predicates, validate the parameter, target subtype, boolean body, both branches and early returns. Existing catch-option tests cover inherited and explicit overrides.

## Wave 9 check
- Extend the direct re-export tests to namespace imports with multiple public aliases. Check missing modules, scripts, duplicate names, unknown local names, unsupported member reads and subsequent TS2322.
- Exercise imported generic interfaces in open aliases. Validate parameter scope, required arguments, constraints, defaults, unions and rejected concrete uses. Existing binary alias tests cover recursive array consumption.
- Run the existing fixture matrix for both modes and both probes. A matching JSON array alone does not establish parity when coverage is incomplete.
- Compare tuple-wrapped conditional checks with distributive Exclude over primitive unions. Test positive and negative branches, unresolved references, wrong imported arity, shadowed utilities and incompatible initializers.
- Check generic readonly constructor properties in either parameter position, explicit and inferred types, wrong arity, wrong argument, invalid body, readonly writes and value escapes. The existing class tests cover ordinary methods.
- Validate classic JSX mode and simple factory identifiers, including missing factory, invalid spelling and unsupported JSX expressions. Honor explicit skipLibCheck only for declaration files after parsing, retaining unresolved dependencies, syntax failures, use-site checks and inherited overrides.
- Cover ambient UMD namespace exports, identifier import aliases, the already loaded DOM reference and malformed directives. Keep the parser authoritative for the rest of each declaration file.
- Reject mutually recursive unguarded imports and parameter shadowing of type utilities. Verify that only guarded, open binary applications can defer evaluation.

### Wave 9 results and remaining check files
The normal and ASan/UBSan suites passed 512 tests each. Both fixture runs agreed. All 15 lint projects passed both probes (1,828 independent files). All 15 check projects matched stdout on both inputs, but only defu, ms and cookie also matched status. The other 12 returned status 2. The nine-run clean check medians in milliseconds (C11 / Go+C / tsgo) were 2.709 / 12.253 / 16.497 for defu, 2.721 / 12.269 / 25.097 for ms and 2.880 / 12.373 / 16.682 for cookie.

The following paths are relative to the five selected fixture roots. The jose configuration blocks all files before complete option semantics can be claimed.
- neverthrow (4) `src/_internals/error.ts`, `src/_internals/utils.ts`, `src/result-async.ts`, `src/result.ts`
- preact (7) `test/ts/custom-elements.tsx`, `test/ts/dom-attributes.test-d.tsx`, `test/ts/jsx-namespace.test-d.tsx`, `test/ts/preact-global.test-d.tsx`, `test/ts/preact.tsx`, `test/ts/refs.tsx`, `test/ts/toggle-event.test-d.tsx`
- immer (14) `src/core/current.ts`, `src/core/finalize.ts`, `src/core/immerClass.ts`, `src/core/proxy.ts`, `src/core/scope.ts`, `src/immer.ts`, `src/plugins/arrayMethods.ts`, `src/plugins/mapset.ts`, `src/plugins/patches.ts`, `src/types/types-external.ts`, `src/types/types-internal.ts`, `src/utils/common.ts`, `src/utils/errors.ts`, `src/utils/plugins.ts`
- ts-pattern (14) `src/internals/helpers.ts`, `src/is-matching.ts`, `src/match.ts`, `src/patterns.ts`, `src/types/BuildMany.ts`, `src/types/DistributeUnions.ts`, `src/types/ExtractPreciseValue.ts`, `src/types/FindSelected.ts`, `src/types/InvertPattern.ts`, `src/types/IsMatching.ts`, `src/types/KnownPattern.ts`, `src/types/Match.ts`, `src/types/Pattern.ts`, `src/types/helpers.ts`
- jose (47) `src/index.ts`, `src/jwe/compact/decrypt.ts`, `src/jwe/compact/encrypt.ts`, `src/jwe/flattened/decrypt.ts`, `src/jwe/flattened/encrypt.ts`, `src/jwe/general/decrypt.ts`, `src/jwe/general/encrypt.ts`, `src/jwk/embedded.ts`, `src/jwk/thumbprint.ts`, `src/jwks/local.ts`, `src/jwks/remote.ts`, `src/jws/compact/sign.ts`, `src/jws/compact/verify.ts`, `src/jws/flattened/sign.ts`, `src/jws/flattened/verify.ts`, `src/jws/general/sign.ts`, `src/jws/general/verify.ts`, `src/jwt/decrypt.ts`, `src/jwt/encrypt.ts`, `src/jwt/sign.ts`, `src/jwt/unsecured.ts`, `src/jwt/verify.ts`, `src/key/export.ts`, `src/key/generate_key_pair.ts`, `src/key/generate_secret.ts`, `src/key/import.ts`, `src/lib/asn1.ts`, `src/lib/buffer_utils.ts`, `src/lib/content_encryption.ts`, `src/lib/deflate.ts`, `src/lib/jwe_algorithms.ts`, `src/lib/jwe_decrypt.ts`, `src/lib/jwe_encrypt.ts`, `src/lib/jws_algorithms.ts`, `src/lib/jws_sign.ts`, `src/lib/jws_verify.ts`, `src/lib/jwt_claims_set.ts`, `src/lib/key.ts`, `src/lib/key_algorithm.ts`, `src/lib/key_descriptor.ts`, `src/lib/key_management.ts`, `src/lib/validate.ts`, `src/types.d.ts`, `src/util/base64url.ts`, `src/util/decode_jwt.ts`, `src/util/decode_protected_header.ts`, `src/util/errors.ts`

## Wave 10

### 対象ファイル
check.h, project.c, engine.c, flow.h, test/run.mjs

The existing import, overload, class and control-flow tests exercise the default options. Add explicit inherited and disabled options, invalid option shapes, named imports and re-exports (direct, renamed, whole and inline type modifiers), partial and complete return paths, and inherited versus new members. Check diagnostic locations and wording against the reference. Require unsupported results for ambiguous module formats and unmodeled class shapes. Keep lint independent of check policy. Exercise namespace and payload class extensions with wrong-type witnesses and compare clean and injected fixture output.

### PICT
No new model in this wave per task scope.

### TLA+
No new model in this wave per task scope.

Additional source: generics.h. Extend mapped type obligations to recursive object guards, sibling record allocation, primitive leaves, imported aliases, malformed recursive references and retained readonly fields. Check proxy target preservation, revocation and invalid handlers. Exercise overload selection with an unconstrained identity signature and distinct concrete overloads.

Additional source: syntax.c. Validate the namespace body with the generated parser before recognizing the enclosing module. Retain readonly flags through object annotations and verify removal only in the negative mapped modifier.

For NodeNext, distinguish explicit ESM package scope from CommonJS and require runtime extensions on relative imports. Test source root containment, unreachable statements, unused labels, non-erasable parameter properties, and the unused namespace import versus a forwarded namespace. Unsupported casing conflicts must never be counted clean.

Validate a union of two checked payload constructors sharing both parameters. A receiver guard may split it only if both methods declare the same predicate target with the same argument order. Check positive and negative arms, swapped parameters and unknown targets.

Check default root casing conflicts on case-insensitive volumes. Keep paths requiring related diagnostics unsupported. Cover void unions, mixed type/value exports and incomplete predicate arguments.

### Wave 10 results

The normal and ASan/UBSan core binaries passed. Both CLI suites passed 531 tests. Across 15 projects, normal and sanitized fixture reports were identical. Lint matched both exit codes and JSON for all 1,828 files. Check matched clean and injected JSON for all projects, including the TS2322 probe, and matched exit codes for defu, ms and cookie. The other twelve projects returned status 2. Check classified 333 of 1,909 files as independent. The new independent files were in es-toolkit (42), valibot (241) and jose (1, src/index.ts). Hono still requires composite project and Node ambient type support. The Wave 9 neverthrow and immer file lists remain open. Payload methods and guards cover local, previously checked declarations. Recursive mapped aliases cover guarded record transforms. Neither capability proves full support for the respective fixtures.

The nine-run clean check medians in milliseconds (C11 / Go+C / tsgo) were 2.547 / 12.248 / 15.436 for defu, 2.540 / 21.412 / 24.562 for ms and 2.506 / 11.519 / 15.110 for cookie.

## Wave 11
- engine.c and builtins.h extend check only. Existing identity and primitive guard cases do not cover readonly array parameters, mutable slice results, nullish predicates or builtin constructor shadowing.
- In test/run.mjs exercise indexed reads, copying, mutation rejection, incorrect arity and argument types, predicate body and target errors, and TS2322 after a successful call. Compare both fixture modes with the reference.
- Cover imported single-parameter array signatures, multiple arguments, Set construction and spread, contextual array callbacks and empty array initializers. Reject mismatched element types, shadowed Set, writes to readonly arrays, invalid callbacks and ambiguous overloads.
- Numeric accumulators and indexed writes must check the receiver, mutability, index and RHS. Exercise missing arguments, mixed arithmetic, readonly targets, literal array copies and callbacks whose inferred predicates would narrow the output.
- Reference counterexamples TS2353 and TS2345 require conservative rejection for excess record properties and rigid outer type parameters in callbacks. Check numeric Array length overloads, shadowing and indexed writes after construction.

### Wave 11 results

The core and all 539 CLI tests passed with and without ASan/UBSan. The two fixture reports were byte-identical. All 15 lint projects matched on clean and injected inputs (1,828 independent). Check matched JSON on both inputs for all projects, including the injected TS2322. Only defu, ms and cookie matched exit status. The other 12 returned status 2. Check reached 375 of 1,909 files, gaining 32 in es-toolkit, eight in radashi and two in valibot.

First failures in export resolution fell from 109 to 62 in es-toolkit, while 182 remained in valibot and 64 in radashi. First failures can move to later stages. In jose, 26 files still stopped at import syntax. The checker does not interpret suppression directives or load Node ambient declarations for composite projects.

Nine-run check medians in milliseconds (C11 / Go+C / tsgo) were 5.516 / 26.877 / 35.641 for defu, 5.041 / 25.561 / 51.611 for ms and 5.070 / 26.235 / 32.684 for cookie.

## Check forwarding and directives
- engine.c, flow.h, check.h, syntax.c and test/run.mjs. Extend the existing star collision and namespace publication tests to cover consumers, qualified type and value positions, private names, ambiguous owners, and type-only misuse.
- Replace the blanket directive rejection case with used and unused expectations, comments versus strings, intervening lines, multiple diagnostics, and incomplete lowering. Preserve lint behavior and compare both fixture probes.
- generics.h and engine.c. Compare independent generic slots in a body, local calls and imported calls. Reject incompatible returns, duplicate names and inconsistent repeated inference. Extend direct star conflict coverage to nested disjoint and overlapping barrels.
- Validate generic interface bodies at declaration and at substitution. Exercise imported parameters, inherited readonly fields, overlapping bases, invalid arity, unknown members and local shadowing.
- lint.h and syntax.c. Compare named and type-only re-export aliases against coincident names from stars. Validate cycle limits, import-site coordinates and runtime visibility.
- Check transparent generic aliases with lexical capture, nested records and missing arguments. Preserve declaration identity for registry symbols, including aliases, and reject distinct declarations with identical keys. Compare directive line positions and same-line precedence against the reference.
- Check primitive upper bounds in the extracted subtype relation and at call/instantiation sites. Exercise typed namespace access to generic interfaces, extra parameters, wrong bounds, and rejected narrowing to a free parameter.

### Verification results

The core and 550 CLI tests passed in release and ASan/UBSan builds. All 15 fixture reports were identical between builds. Both probes matched reference JSON in both modes. Lint matched exit status for all 1,828 files, including baseline diagnostics in radashi, zod, kysely and hono. Check reached 387 independent files out of 1,909. Only defu, ms and cookie matched exit status on both inputs. The other 12 projects returned 2 on both inputs.

First failures included ErrorMessage in 151 valibot files, $ZodErrorMap in 59 zod files, unresolved type names in 122 kysely files, and unsupported type expressions in 77 es-toolkit files. These counts measure the first failed lowering per file, not the number that would become independent after a single change. Hono also requires composite and Node ambient support.

Nine-run median check times in milliseconds (C11 / Go+C / tsgo) were 2.827 / 12.695 / 18.098 for defu, 2.821 / 13.069 / 28.757 for ms and 3.288 / 13.726 / 18.721 for cookie.

## Declaration evaluation

engine.c, bounded.h, generics.h, type_eval.h and test/run.mjs. Existing binary and transparent cases cover direct parameters. Exercise three or more slots, defaults, bounds referencing prior slots, owner-local imports through a barrel, distinct argument vectors, repeated instantiations, guarded recursion and rejected elimination cycles. Check wrong field types with TS2322 and keep malformed declarations, unknown names and unsatisfied constraints incomplete. Exercise utility projections and callable substitution separately from declaration validation.

Extend the declaration cases to include open aliases forwarded without materializing a foreign body, distributive branches with an invalid inactive arm, mapped modifiers and renamed keys, dependent indexed access, generic methods and arity-disjoint overloads. Preserve the existing conservative fallback on ambiguous calls.

Check method-only generic classes with implicit construction, generic call signatures, nested method parameters, and invalid class bodies. Require repeated identical applications to fit the IR budget and independently check incorrectly typed calls.

Stress the cache with a record large enough to exhaust the property arena if evaluated repeatedly. Cover finite Record and Pick domains including a missing selection, tuple rest projection, constructor utilities, and an imported generic class with both correct and incorrect arguments.

Check forward dependencies in constraints separately from defaults, which may refer only to earlier parameters. Reject bare parameter cycles and preserve the previous guard when projecting a recursive type.

Use the same substitution path for unary imports and defaulted functions. Check nested array results, NoInfer suppression, rejected return types and dependent constraints through later parameters.

The reference rejects recursive ReturnType elimination with TS2456 and TS2577 and direct or indirect union constraints with TS2313. Require incomplete status for each and permit acyclic forward constraints.

Release and ASan/UBSan both passed 566 tests and core-test. All 15 fixture summaries matched across builds. Check completed defu, ms and cookie on clean and injected inputs. The other 12 returned incomplete status. Lint completed all 15.

## Check lowering sweep
- engine.c and type_eval.h — cover string index signatures and identity mappings, getter reads and rejected writes, nullish fallbacks, tuple bindings, loop keys and finally exits. Existing Record and catch tests do not cover these syntax forms. Reject mixed signatures, invalid key expressions and unbound values in every branch.
- flow.h and engine.c — exercise renamed value exports and annotated signatures across files. Preserve missing and duplicate export failures and distinct symbol identities.
- builtins.h and engine.c — check copied arrays, read-only mutation, shadowed globals, and invalid arguments. Compare both fixture probes and sanitizer results with the release build.
- syntax.c and engine.c — resolve default functions and forward signatures with object results, checking the owner body and rejecting mismatched calls. Cover typed Map and Set iteration, parameter writes, nullable property access, Error, Iterable and ArrayLike reads. Reject swapped keys, non-iterable objects and invalid builtins.
- Generic arrow bodies and imported signatures share the same type slots. Exercise constraints, missing identifiers and bad calls across modules. Check negative literal identity, forward declarations, iteration over dictionary entries, replacement callbacks and hidden names.
- lint.h (check-mode resolver only), type_eval.h and engine.c — follow explicit local value aliases without exposing private declarations. Validate ThisType arguments, iterator payloads, mapping modifiers and distribution over unknown. Keep calls with unsupported iterator operations incomplete.
- engine.c — the first fixture sweep exposed a spurious TS2322 in hono after Object.entries lowering. Verify both signs of typeof on unknown, else-if chains, a real wrong assignment in the selected arm, and no leaked refinement outside the branch.
- Verification — 615/615 CLI tests plus the C core passed in release and ASan+UBSan builds. All 60 fixture invocations matched between builds. Check completed 533/1,909 files. Only defu, ms and cookie matched reference status and JSON on both check inputs. All 15 lint pairs passed.

## Module value resolution
Existing barrel tests exercise short paths and generic overloads. Cross depth, declaration kind and use site with long renamed chains, local export lists, imported constants, typed arrows and non-generic overloads. Require exact TS2322 for incompatible results. Reject missing, cyclic, ambiguous and private names, disallowed arities and invalid bodies. Verify that a repeated use or caller shadow cannot change an owner's inferred value.

## Function expressions and conditional types
Check annotated returned functions through the ordinary body checker, including incompatible returns and name shadowing. Existing iterator tests cover distinct protocol names. Add ESNext helper results, incompatible callback input, missing library and shadowed receiver. Distribute null filters over records and retain property errors.

## Recursive record factories
Existing tests cover explicit generic method arguments. Exercise direct returned records with mixed quoted methods and fields, guarded typeof recursion and invalid bodies. Verify inferred iterator elements through a generic call and reject a different element type.

## Generic factory identity
Require a guarded generic function reference to name the same declaration, validate the inherited variadic return contract after lowering, and reject an unrelated function or incompatible base result. Cover literal boolean fields and a shorter method parameter list.

## Constrained overloads
Check generic return annotations containing commas before parsing expression operators. Keep single constrained overload slots distinct, recheck bounds at calls, and require method callbacks to use their declared receiver.

## Discriminated record unions
Exercise common fields, missing keys, both boolean arms and contextually typed method receivers. Refuse a nonliteral discriminant, writes through a union and use of the narrowed value outside its branch.

## Intersection inference
Infer a naked slot on the left of a record intersection and instantiate both sides. Exercise a missing required field, a wrong argument bound and a conflicting optional field.

## Overload implementation compatibility
For a non-generic implementation check bounded public signatures at their upper limits, retaining the generic public slots for callers. Reject an unrelated return, a narrower implementation parameter or an incompatible invocation.

## Standard method values and diagnostics
The oracle attaches contextual return mismatches to the method with related information. Retain Unsupported until that diagnostic can be reproduced. Verify detached numeric predicates, string trimming, iterator reduction and incorrect argument counts or types.

## Destructured record defaults
Use the owner's ordinary function body and the importing call site to check a trailing options parameter. Verify required keys, invalid defaults, missing destructured members and wrong argument types.

## Explicit callback slots and dual builds
Check each block callback with the concrete slot parameters. Reject wrong calls inside callbacks, non-void fallthrough and ignored extra parameters. Compare release and sanitizer builds on identical fixture paths, requiring equal exit codes, stdout and stats.

## Export graph
Cover a chain longer than the old traversal budget, repeat aliases for a class and reject a private spelling. Cache lookup by module, requested spelling and declaration space. Retain ambiguity and cycle failures.

## Default aliases
Check default-to-named and named-to-default paths against private names and unrelated defaults. Keep a locally exported class available in both declaration spaces.

## Excess argument fields
The reference reports TS2353 for an extra key on a fresh options argument. Require Unsupported for literals at ordinary, overloaded and generic calls. Non-fresh structural values may carry additional keys.

## Contextual factory calls and public overloads
The existing receiver test covers lint and the Readonly tests cover direct slots. Check the separate case of a single return slot inferred from a record return annotation or an explicit argument. Require the exact Omit and ThisType operands, constraint validation in the owner, required fields, excess field rejection, method argument and receiver types, and return checking. Reject mismatched receivers and missing or shadowed utilities. Compare clean and injected diagnostics independently. For overloads distinguish declarations from implementations, unique public arity from ambiguity, and generic from concrete candidates.

## Literal writes and disjoint assertions
Existing directive cases cover primitive assignments. Exercise optional literal writes with both boolean values, compare TS2322, and require a conflicting required property in every assertion arm before consuming a directive. Optional targets, compatible arms, missing names and unsuppressed complex messages stay conservative.

## Recursive imports and collection predicates
Extend the local recursive factory case to an imported type with an unrelated function of the same name in the caller. Verify the defining module's public result contract after instantiation, reject a wrong base and retain the field's value type. Cover WeakMap and WeakSet with distinct nominal identities, unsupported primitive keys and shadowed constructors. Exercise both arms of an arity-disjoint mixed overload and reject a wrong argument.

## Ambient overloads and array callbacks
For a declaration module distinguish direct function overloads with disjoint arities from duplicate values, merged declarations and ambiguous overlapping signatures. Check all signatures, argument and result types. For expression arrows validate lexical scope, array item types, method result types, extra arguments and unsupported blocks. Keep filter narrowing separate. For conditional aliases cover nullish and primitive inputs against array guards and preserve unsupported structural comparisons.

## Consecutive default arguments
Cover an earlier parameter referenced by a later default, a defaulted object with a boolean field fallback, and a required parameter after a default. Check that defaults cannot appear in declaration-only signatures, that the fallback matches the non-undefined field and that a missing field stays unsupported.

## Library views and overload boundaries
Exercise distinct typed array identities, ArrayBuffer.isView with missing and extra arguments, a shadowed constructor and the globalThis type query. Check imported overload declarations separated by newlines, mixed arity, a mismatched call and a missing implementation.

## Recursive mapped arrays
Extend the existing nested record test to arrays of arrays, mutable and readonly modifiers and the record-or-array guard. Check leaf types, reject writes through a readonly level and malformed recursive indices. Reject unsupported optional array mapping and ambiguous interface membership in Record<string, unknown>.

## Nested foreign instantiation
Re-evaluate a mapped alias referenced through a foreign interface, preserving the owner's alias grammar and substituting the caller's type. A projected or open argument has no known members until instantiated. Verify that a nested bad index is rejected.

## Nullish conditionals, mapped fields and library signatures
The unary predicate cases do not cover a required second argument. Check all arguments and the first subject, reject an incompatible predicate and a boolean substitute. Distinguish null from undefined, open from closed bounds, and union membership from distribution. Check both branches at declaration time, reject missing types and compare wrong selected results against TS2322. For PropertyKey dictionaries check symbol and string reads, shadowing and invalid keys. For optional indexed copies preserve readonly fields and reject unrelated indices. Check imported const fields against wrong reads and writes. Validate each fixture in both modes with and without a probe and compare release and sanitizer builds.

## Callback slots, library names and branch initialization
For named array callbacks verify item, index, array mutability, arity and result independently. Check optional numeric parameters after an unconditional first assignment in the nullish arm. Reject a conditional assignment, wrong type and a shadowed builtin. Check Intl locale parameters, Object.prototype queries and string normalization with wrong arguments.

## Open inference and projected bounds
Validate an alias pattern in the declaring module, including the infer constraint, nested function test, utilities and both negative branches. Reject missing bounds, unknown parameters, shadowed helpers and unsupported concrete inference. Check that inherited projections use their upper bound only in the covariant direction. Exercise array construction by length, callback result types and a mutable assertion on a readonly array with the same element.

## Quoted member calls, overloads and callback blocks
Check arguments and return types on quoted member calls, including missing fields. Allow only a single same-line return statement in a block callback, reject unreachable extra statements and invalid nested arguments. Compare every rest tuple item against the implementation array element and retain readonly restrictions.

## Closed nullish branches and literal tuples
Validate inactive branches on the open declaration and evaluate the selected arm on closed substitutions. A deferred conditional cannot serve as evidence of disjointness for Extract. Check readonly string tuples across module boundaries and reject invalid members, mutations and missing names.

## Factory references and generic overload implementations
Check both sides of a union of readonly factory references against the recursive parent contract. Test a type-only import, a bad return in the foreign factory and a missing export. For implementation signatures test an unconstrained callback slot with unknown and a concrete incompatible input. Keep public call inference independent from the implementation check.

## Shadowing in nullish initialization
The reference rejects a first write from a name shadowed by a later block declaration. Keep that block unsupported. Compare a plain boolean function against the predicate target and verify that type-only imports cannot be invoked or used as aliases.

## Mutable homomorphic array projections
For a mapped array applying a unary alias to each indexed member, validate the bound in the declaration and replay the original projection with concrete indices. Cover readonly arrays, heterogeneous tuples and both correct and incorrect keys. Reject wrong item constraints and wrong writes.

## Recursive receivers, structural contracts and tuple expansion
Existing recursion cases cover named references. Check a generic interface receiver through a wrapper, a wrong payload, and an out-of-scope receiver. Check generic class methods against every implemented record and reject missing or incompatible methods and invalid bodies. Check readonly template strings, raw strings, and shadowing. Exercise fixed spreads between tuple members and reject unbounded spreads at unsupported positions. Check a callable guard on the same indexed key in all three positions, including a wrong key and shadowed ReturnType. Exercise consecutive getters without separators. Compare both modes and both probes across all fixtures.

## Variadic inputs and conditional bounds
For an unbounded middle spread require every possible item to fit the array target and reject a fixed positional interpretation. Check recursive ReadonlyArray inference and the mutable-only guard independently. A generic rest slot requires an array bound, and an unresolved tuple cannot be called as an empty list. Exercise a string destructuring default and reject a number in its place. Check the non-distributive never test on never, any and unions.

## Optional unknown and projected nullish checks
Compare required public unknown with optional implementation unknown and reject a narrower implementation. Keep nullish tests on open projected properties deferred and replay the actual property at concrete use. Reject substituting a different class slot and inheriting an unresolved polymorphic receiver.

## Covariant factory results
Compare inherited results only across instances of the same declaration with explicit output variance. A projected argument must have a proven upper bound. Reject an unrelated payload and a contravariant use, and keep receiver-sensitive inheritance unsupported.

## Private class identity across modules
A native private field requires declaration identity. Check that the importing signature can carry the exact same instance, that arguments and declarations stay distinct, and that member access, bad constraints, and constructor calls cannot bypass unavailable class structure. The owner must still reject the unsupported body.

## Rest tuple refinements and Function predicates
Verify each fixed and repeated slot in an optional union refinement. Reject wider items and incompatible prefix lengths. Keep the global Function type distinct from a local alias. A predicate taking any may narrow to a typed function, while concrete non-functions remain incompatible.

## Closed guarded results
Check a matched callable field, a non-callable primitive, an incompatible assigned result and an ambiguous union. Concrete guards require a single required unknown property before reducing. Keep mixed function and primitive projections unsupported.

## Global library collisions
The reference reports duplicate identifiers for global aliases of Function and TemplateStringsArray. Keep those scripts unsupported. Check local shadowing in modules, numeric reads and writes, and a concrete generic method invocation. Compare the status and diagnostic bytes of supported examples against the reference.

## Mapped property keys
Check keyof any, an identity guard on a singleton tuple, and required fields mapped from a constrained key. For the union of selected row keys, require that the iteration key, row lookup and final index refer to their respective bindings. Check concrete disjoint rows and reject a missing row, a mismatched index and an invalid field value.

## Qualified row keys
A qualified template must pair each prefix with the keys of its own row. Check disjoint rows and reject a cross-row pair or an unbound template substitution. Reject unknown template syntax before deferring the result.

## Receiver scope and method sets
Resolve this on plain interfaces using the same recursive cache. Reject nested literal receivers. For repeated method declarations keep all generic signatures as an intersection. Reject repeated data properties, missing types in later overloads, and calls requiring unsupported overload selection.

## Imported declarations and generic projections
Existing row tests cover finite keys. Add symbolic key sets, string extraction, template interpolation, invalid keys and branch-local constraints. Check that imported generic aliases are instantiated in their declaring scope and reject invalid arguments. Cover local and imported ambient namespaces, sibling references, inheritance, missing exports and concrete assignment errors. For class signatures, distinguish constructor parameters from fields, validate owner bodies and reject external private access. Compare all fixture modes with sanitizer builds and require both probes for completion.

## Follow-up projections
Validate explicit fields beside an unknown string index, numeric default assertions, and finite array depths. Compare wrong property types, unrelated bounds, wrong depths, and private constructor access against positive cases. Existing tests cover bare dictionaries and arrays separately.

## 2026-12-15の型検査
対象はengine.c、flow.h、type_eval.h、test/run.mjs。既存の公開フィールドと外部クラスの同一性検査に加え、非公開フィールドの代入先、引数の型、未検査の追加文、外部アクセスを確認する。受信者述語は検査済みの引数なしメソッドの否定と不正呼び出しを区別する。DOM型は同名の宣言、異なる型、ライブラリの有無を確認する。型専用の総称別名は通常の名前付きインポートでも制約と値位置を検査する。宣言された一意シンボルと開いたExtract・Excludeは同一性と具体化後の型を検証する。
## PICT
必須の組み合わせ: private.seed.tsv
## TLA+
not_applicable: 静的な型と構文の照合のみで、実行順序や状態遷移を変更しない。

追加の義務として、クラスとインターフェースの述語で対象型を保存し、通常のbooleanメソッドによる置換と本体の誤りを検出する。DOMの継承方向、配列分岐とオブジェクト分岐の添字、Generatorの既定引数と同名宣言を確認する。

非公開クラスの単純な型引数ではTS2345とTS2341の位置と文面を参照実装に照合する。letでエクスポートした明示的な矢印関数は宣言元で本体を、参照元で引数と結果を検査する。DOMのEventをEventTargetと混同しない。

総称クラスのメソッドはクラス側とメソッド側の型変数の組み合わせを具体化する。引数の不一致、戻り値の取り違え、本体内の未解決参照、実装のないシグネチャを検査する。

DOMの継承比較で等号を除く変異が生存したため、基底型同士の同一型代入を追加する。

### 2026-12-15の検証結果
PICTの9行で20組と必須3行を確認した。DOMの比較を対象にしたtmtcの変異検出は2/3から3/3になった。core-testは成功し、releaseとASan+UBSanで各760件が通った。15件のfixtureで両ビルドの結果が一致した。lintは1,828/0。checkは743/1,166で、変更前からes-toolkitのValueOf.tsが1件増えた。通常時とエラー注入時に終了コードまで一致したcheckは3件のまま。非公開フィールドのTS2345とTS2341は単独の例で参照実装とJSONおよび終了コードが一致した。

## Wave 2 OSS誤診断と辞退の解消（2026-12-24）
### 対象ファイル
project.c, syntax.c, v2/{binder,check,parser,relate,snapshot,types,v2}.c, v2/types.h, test/{run.mts,wave2.cases,narrowing.pict,narrowing.seed.tsv,invalidation.pict,invalidation.seed.tsv}

### 義務
- 条件式の中の代入、`typeof setTimeout`と呼び出しの戻り値、returnの文脈型、`declare module`による拡張で、tscが受理するコードに診断を出さない。同じ形の誤りは検出する。
- 条件を入れた`const`（`a && b`、`!a || !b`、`!!(…)`）、2引数以上の型述語、`D | null`の判別、`v?.ok`、`{ data, error }`の判別を、肯定と否定、早期return・if/else・三項のそれぞれで確かめる。
- tsconfigの追加オプション、`.d.mts`と`.d.cts`、`ESNext.Iterator`と`ESNext.Promise`、`module`と`namespace`という名前の変数、正規表現の一般カテゴリを受理する。
- `wave2.cases`は、tscの結果を期待値にした1ファイルのケースの表。診断のコードと位置まで比べ、辞退も失敗に数える。

- 代入、`delete`、`++`、複合代入、分割代入、`for-of`の書き込み先と、その配下の絞り込みを捨てる。枝、ループの前後、try、switch、裸のブロック、その場で呼ばれる関数の中の書き込みも含む。関係のない書き込みと関数呼び出しでは、絞り込みを保つ。
- メソッドの連鎖は受け手の型を1回だけ求める。24段が短時間で終わり、末尾の型の誤りも検出する。
- includeとexcludeは、パスの要素ごとに照合する。`[id]`は文字どおりに扱い、`**`は要素全体のときだけ複数の要素に一致する。
- 絞り込んだ引数を宣言どおりの関数型へ断言・代入する形、注釈のない`[Symbol.iterator]`、`keyof`の別名を制約に持つ型引数の推論、`getElementById`とCSSプロパティへの代入を受理し、型の誤りは検出するか辞退する。

### PICT
narrowing.pictは、ユニオンの形・nullの有無・判定の形・別名・否定・使い方・変数の種類の7軸。3-wayの82行で223組と必須4行を覆う。各行を最大4ケースに展開した298件をtscと比べ、判定できた分だけを`pict-narrowing`の節に入れた。

必須の組み合わせ: narrowing.seed.tsv

invalidation.pictは、参照の形・書き込みの種類・置き場所・絞り込み方の4軸。2-wayの92行で202組と必須5行を覆い、`pict-invalidation`の節に入れた。3-wayの277行もtscと比べ、誤った合格と誤診断は0件だった。その場で呼ばれる関数の中で変数ごと書き換える形の見逃し2件は、2-wayの表で見つけて直した。

必須の組み合わせ: invalidation.seed.tsv

`wave2.cases`の`?`は、tscが診断を出すケースで辞退も認める印。合格にはしない。tscが受理するのに辞退する形は表に入れていない（ループの中で再代入する変数の絞り込みと、`x["d"]`で絞り込んだ後の`x.d`の読み取りなど）。

既知の差: 書き直す`let`を`const c = !!(w && …)`越しに調べると、tscのTS18047とTS18048を見逃す。ほかの不一致は辞退だけだった。

### TLA+
not_applicable: 1ファイルの構文と型を順に調べる規則の追加で、並行処理、再試行、共有状態の遷移を変えない。

## S1 AST
### 対象ファイル
build.mjs, main.c, v2/{ast.h,kinds.h,unicode.h,lexer.c,parser.c,v2.c,v2.h}, test/{core.c,run.mjs,ast-oracle.mjs}

Existing CLI tests cover poison and lint isolation. Add preorder, parent, byte span and kind checks for TS, TSX and ambient declarations. Cross lexical modes with nested generics, failed speculation, line breaks, Unicode and division. Compare real projects with the Go dump and exercise large library inputs under sanitizers.
### PICT
Skipped by S1 request.
### TLA+
AstRollback models speculative allocation, context changes and restoration.
