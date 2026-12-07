-------------------- MODULE BundlerLazyDynamicImportNs --------------------
(*
 * TLA+ protocol model for:
 *   1. Lazy namespace construction on `splitting: true` dynamic `import()`
 *      targeting a module with CJS `export *` (or CJS module directly),
 *      ensuring `ownKeys` is never invoked at chunk load / static named import
 *      before `import()` or static namespace read actually executes, while
 *      caching a singleton namespace across repeated `import()` and `import *`.
 *   2. Single evaluation of `module.exports` getter across ESM modes
 *      (default, namespace, side-effect, named) once `loaded = TRUE`.
 *   3. Circular ESM <-> CJS import binding orderings: hoisted `var` initialized
 *      to `UndefinedVal` at Link time and populated at the CJS DFS evaluation
 *      slot (never `TdzError`).
 *)
EXTENDS Naturals

VARIABLES
  chunkLoaded,       \* BOOLEAN: whether target chunk has been loaded
  cjsEvaluated,      \* BOOLEAN: whether CJS wrapper body ran
  esmExCached,       \* BOOLEAN: whether post-load `mod.exports` was cached for ESM
  esmGetterReads,    \* Nat: number of ESM-level reads of `mod.exports` getter
  cjsOwnKeysReads,   \* Nat: number of `ownKeys` enumerations on `mod.exports`
  nsCacheId,         \* 0 (unbuilt) or 1 (singleton namespace object ID)
  dynImportCalls,    \* Nat: number of dynamic `import()` invocations
  staticNsRead,      \* BOOLEAN: whether static `import * as ns` accessed namespace
  lastObservedNs,    \* 0 or 1: namespace ID returned by latest consumer
  cycleOrder,        \* "none" | "cjs_before_cycle" | "cycle_before_cjs"
  cycleStep,         \* 0..3: step within cycle evaluation
  cjsBindingState,   \* "undefined" | "populated" (never "tdz")
  cycleObservedVal   \* "unobserved" | "undefined" | "populated" | "tdz"

vars == <<
  chunkLoaded, cjsEvaluated, esmExCached, esmGetterReads, cjsOwnKeysReads,
  nsCacheId, dynImportCalls, staticNsRead, lastObservedNs,
  cycleOrder, cycleStep, cjsBindingState, cycleObservedVal
>>

Init ==
  /\ chunkLoaded = FALSE
  /\ cjsEvaluated = FALSE
  /\ esmExCached = FALSE
  /\ esmGetterReads = 0
  /\ cjsOwnKeysReads = 0
  /\ nsCacheId = 0
  /\ dynImportCalls = 0
  /\ staticNsRead = FALSE
  /\ lastObservedNs = 0
  /\ cycleOrder \in {"cjs_before_cycle", "cycle_before_cjs"}
  /\ cycleStep = 0
  /\ cjsBindingState = "undefined"
  /\ cycleObservedVal = "unobserved"

\* Loading the chunk (e.g. via static named/side-effect import) evaluates CJS body
\* and caches `esmEx` at most once, WITHOUT building the `__esmNS` star namespace.
LoadTargetChunkStatic ==
  /\ ~chunkLoaded
  /\ chunkLoaded' = TRUE
  /\ cjsEvaluated' = TRUE
  /\ esmExCached' = TRUE
  /\ esmGetterReads' = IF esmExCached THEN esmGetterReads ELSE esmGetterReads + 1
  /\ UNCHANGED <<cjsOwnKeysReads, nsCacheId, dynImportCalls, staticNsRead,
                 lastObservedNs, cycleOrder, cycleStep, cjsBindingState, cycleObservedVal>>

\* Subsequent static default/named/side-effect ESM mode calls reuse cached `esmEx`.
StaticNamedOrDefaultImport ==
  /\ chunkLoaded
  /\ cjsEvaluated' = TRUE
  /\ esmExCached' = TRUE
  /\ esmGetterReads' = IF esmExCached THEN esmGetterReads ELSE esmGetterReads + 1
  /\ UNCHANGED <<chunkLoaded, cjsOwnKeysReads, nsCacheId, dynImportCalls, staticNsRead,
                 lastObservedNs, cycleOrder, cycleStep, cjsBindingState, cycleObservedVal>>

\* Static `import * as ns` calls `__get_ns()`, building & caching the singleton namespace once.
StaticNamespaceImport ==
  /\ chunkLoaded' = TRUE
  /\ cjsEvaluated' = TRUE
  /\ esmExCached' = TRUE
  /\ esmGetterReads' = IF esmExCached THEN esmGetterReads ELSE esmGetterReads + 1
  /\ cjsOwnKeysReads' = IF nsCacheId = 0 THEN cjsOwnKeysReads + 1 ELSE cjsOwnKeysReads
  /\ nsCacheId' = 1
  /\ staticNsRead' = TRUE
  /\ lastObservedNs' = 1
  /\ UNCHANGED <<dynImportCalls, cycleOrder, cycleStep, cjsBindingState, cycleObservedVal>>

\* Dynamic `import('./target.mjs')` loads chunk if needed and lazily invokes `__get_ns()` in `.then`.
DynamicImportCall ==
  /\ dynImportCalls < 2
  /\ chunkLoaded' = TRUE
  /\ cjsEvaluated' = TRUE
  /\ esmExCached' = TRUE
  /\ esmGetterReads' = IF esmExCached THEN esmGetterReads ELSE esmGetterReads + 1
  /\ cjsOwnKeysReads' = IF nsCacheId = 0 THEN cjsOwnKeysReads + 1 ELSE cjsOwnKeysReads
  /\ nsCacheId' = 1
  /\ dynImportCalls' = dynImportCalls + 1
  /\ lastObservedNs' = 1
  /\ UNCHANGED <<staticNsRead, cycleOrder, cycleStep, cjsBindingState, cycleObservedVal>>

\* DFS cycle step 1 when CJS import precedes cyclic ESM import: CJS slot runs first.
CycleCjsSlotFirst ==
  /\ cycleOrder = "cjs_before_cycle"
  /\ cycleStep = 0
  /\ cycleStep' = 1
  /\ cjsBindingState' = "populated"
  /\ UNCHANGED <<chunkLoaded, cjsEvaluated, esmExCached, esmGetterReads, cjsOwnKeysReads,
                 nsCacheId, dynImportCalls, staticNsRead, lastObservedNs, cycleOrder, cycleObservedVal>>

\* DFS cycle step 2 when CJS import precedes cyclic ESM import: cyclic ESM calls hoisted fn().
CyclePeerReadsAfterCjs ==
  /\ cycleOrder = "cjs_before_cycle"
  /\ cycleStep = 1
  /\ cycleStep' = 2
  /\ cycleObservedVal' = cjsBindingState
  /\ UNCHANGED <<chunkLoaded, cjsEvaluated, esmExCached, esmGetterReads, cjsOwnKeysReads,
                 nsCacheId, dynImportCalls, staticNsRead, lastObservedNs, cycleOrder, cjsBindingState>>

\* DFS cycle step 1 when cyclic ESM import precedes CJS import: cyclic ESM calls hoisted fn() first.
CyclePeerReadsBeforeCjs ==
  /\ cycleOrder = "cycle_before_cjs"
  /\ cycleStep = 0
  /\ cycleStep' = 1
  /\ cycleObservedVal' = cjsBindingState
  /\ UNCHANGED <<chunkLoaded, cjsEvaluated, esmExCached, esmGetterReads, cjsOwnKeysReads,
                 nsCacheId, dynImportCalls, staticNsRead, lastObservedNs, cycleOrder, cjsBindingState>>

\* DFS cycle step 2 when cyclic ESM import precedes CJS import: CJS slot runs afterwards.
CycleCjsSlotSecond ==
  /\ cycleOrder = "cycle_before_cjs"
  /\ cycleStep = 1
  /\ cycleStep' = 2
  /\ cjsBindingState' = "populated"
  /\ UNCHANGED <<chunkLoaded, cjsEvaluated, esmExCached, esmGetterReads, cjsOwnKeysReads,
                 nsCacheId, dynImportCalls, staticNsRead, lastObservedNs, cycleOrder, cycleObservedVal>>

Next ==
  \/ LoadTargetChunkStatic
  \/ StaticNamedOrDefaultImport
  \/ StaticNamespaceImport
  \/ DynamicImportCall
  \/ CycleCjsSlotFirst
  \/ CyclePeerReadsAfterCjs
  \/ CyclePeerReadsBeforeCjs
  \/ CycleCjsSlotSecond

Spec == Init /\ [][Next]_vars

\* --- Safety Invariants ---

\* Never enumerate CJS `ownKeys` before `import()` or static namespace import runs.
NoEagerOwnKeysBeforeImport ==
  (dynImportCalls = 0 /\ ~staticNsRead) => (cjsOwnKeysReads = 0 /\ nsCacheId = 0)

\* Namespace is built and enumerates `ownKeys` at most once, returning singleton ID 1.
SingletonNamespaceIdentity ==
  /\ cjsOwnKeysReads <= 1
  /\ (dynImportCalls > 0 \/ staticNsRead) => (nsCacheId = 1 /\ lastObservedNs = 1)

\* `module.exports` getter is read at most once across all ESM import modes.
SingleExportsGetterRead ==
  esmGetterReads <= 1

\* Cyclic ESM reading CJS import binding never encounters TDZ and matches Node order semantics.
CjsCycleNoTdz ==
  /\ cycleObservedVal # "tdz"
  /\ (cycleOrder = "cjs_before_cycle" /\ cycleStep = 2) => (cycleObservedVal = "populated")
  /\ (cycleOrder = "cycle_before_cjs" /\ cycleStep >= 1) => (cycleObservedVal = "undefined")
  /\ (cycleStep = 2) => (cjsBindingState = "populated")

=============================================================================
