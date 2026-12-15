# Wave 1 coverage ledger

## 対象ファイル
engine.c, members.h, project.c, templates.h, flow.h, lint.h, builtins.h, syntax.c, check.h, main.c, test/core.c, test/fixtures.mjs, test/run.mjs

## Obligations
- Keep a failed lowering sticky and retain later diagnostics. The existing CLI and partial-check tests cover this. Compare clean and injected status and stdout bytes per fixture.
- Visit executable blocks once, including callback bodies, loops and switch arms. Existing tests cover class methods and simple arrows. Add ASI, typed callbacks, unresolvable calls and shadowing.
- Check generic bounds, ASCII literal transforms and builtin argument and result types. Existing tests only cover identity and positive examples. Exercise invalid arguments, non-ASCII input, narrowing and assignment errors.
- Compare fresh-process samples only after both probes pass. Include clean diagnostic projects.

## PICT
The CLI model combines operation, input and format. Its 7 rows cover 16 pairs and 5 required cases. The call model combines origin, invocation and result. Its 14 rows cover 33 pairs and 6 required cases. Both models run through run.mjs.

必須の組み合わせ: cli.seed.tsv

必須の組み合わせ: calls.seed.tsv

## TLA+
Pool.tla covers worker publication with two workers and three jobs. Flow.tla checks that the loop condition is visited after all modeled body outcomes and a body error survives the join. TLC with -dfid 10 explored 23 and 21 distinct states respectively. These models cover the stated invariants only.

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
