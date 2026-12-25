# Verification Architecture & Trust Boundary

`pulsec` uses a **layered verification architecture** designed to combine native C11/SIMD throughput with formal guarantees where they matter most, while keeping the Trusted Computing Base (TCB), bounded-vs-unbounded proof boundaries, and remaining verification debt explicit and auditable.

## Function-Level Proof Coverage (`scripts/check-proved-c.py`)

Measured across all production C/C++ sources in `native/` and `packages/` (excluding `test/`, `bench/`, `vendor/`, and verification harnesses):

- **Total production C functions**: **3,415** (`2,774` handwritten C + `641` F\*/Pulse KaRaMeL-extracted)
- **Formally proved (unbounded)**: **1,396 / 3,415 (40.9%)** — `641` F\*/Pulse KaRaMeL-extracted + `755` PAL-proved handwritten C (`27.2%` of handwritten C functions; note that PAL-proved kernels are small pure helpers, representing ~6.15% of handwritten C lines)
- **Explicitly accounted exceptions (`verification/unproved-c.tsv`)**: **2,019** (`0` unreviewed legacy functions)
  - **Permanent TCB boundaries** (`FFI`, `IO`, `STUB`, `WRAPPER`): **343** functions
  - **Reducible verification debt** (`PTR_GRAPH`, `ALLOC`, `RECURSION`, `CSTR`, `SIMD`, etc.): **1,676** functions (`ALLOC` exceptions are mechanically required by `scripts/check-proved-c.py` to reference a CI-registered formal alternative such as a CBMC/TMC harness, TLA+ model, Z3 SMT check, or libFuzzer target; other blockers reference targeted unit/regression tests, and pure/PAL-provable functions are mechanically rejected from being excepted)

## Verification Matrix

| Layer | Proof Kind | Tooling | Scope & Files | Properties Verified & Bounds | CI / Command |
| --- | --- | --- | --- | --- | --- |
| **1a. Fallback Parser Memory Safety** | **Unbounded** (up to 1 MiB `tape.size`) | F\* / Pulse + KaRaMeL (`--report_assumes error`) | `proof/fstar/TmtGrammar.fst`, `TmtPulseScan.fst`, `TmtPulseMemory.fst`, `TmtPulseParser.fst`, `TmtPulseCompiler.fst` → `native/compiler/generated/Custard.{c,h}` | Bounds-safe byte scanning, separation-logic memory invariants, termination (`decreases`), and `blank_range` functional specification up to 1 MiB (`tape.size`). Checked-in C is diff-verified against fresh KaRaMeL extraction. | **PR, Push & Release CI** (`formal.yml`, `npm run verify:fstar`) |
| **1b. Translation Validator (Unpatched C)** | **Unbounded** (up to 1 MiB) | F\* / Pulse + KaRaMeL (`--report_assumes error`) | `proof/fstar/TmtEraseSpec.fst`, `TmtPulseValidate.fst` → `native/compiler/generated/validator/TmtPulseValidator.{c,h}` (compiled **strictly unpatched**, no `coldSource`/`simdSource`) | Soundness on the certified subset (`status == status_certified ==> valid_erased_module src_bytes out_bytes`): verifies in one linear pass that every byte of a candidate output from `fast-strip.c` / `lowering.c` matches the byte-level erasure spec and that every erased span sits in a valid TypeScript type-annotation syntactic context. Opt-in via `compile(input, { certify: true })` and `verifyErasure(source, output)`. | **PR, Push & Release CI** (`formal.yml`, `npm run verify:fstar`) |
| **1c. C with PAL (Production C Kernels)** | **Unbounded** | `FStarLang/pal` + F\* / Pulse (`--portable --report_assumes error`, zero assumes) | **755** handwritten C11 functions across `native/compiler/` (`fast-strip.c`, `lowering.c`, `dts.c`, `dts-verify.h`, `analyzer.c`, `minifier.c`, `bundler.c`, `bundler-parse.c`, `bundler-internal.h`, `source-map.h`, `utf8.h`, `addon.c`), `native/runtime/tmt_simd_scan.h`, `packages/check/c-native/` (`v2/{check,lexer,parser,binder,relate,types,snapshot,diag,v2}.c`, `cache.h`, `project.c`, `syntax.c`), and `packages/lint/native/matcher.c` | Unbounded separation-logic memory safety, integer overflow freedom, and functional postconditions (`_ensures`) proved directly on production C11 functions. Enforced by `scripts/check-proved-c.py` (anti-slacking gates, non-regression gate, `0` legacy). | **PR, Push & Release CI** (`formal.yml`, `npm run verify:pal`) |
| **1d. `@pulsec/check` Verified Core & Snapshot Validator** | **Unbounded** (F\*/Pulse) + **Bounded** (CBMC/TLA+) | F\* / Pulse + KaRaMeL + CBMC/TMC + TLA+ | `proof/fstar/PulsecTypeSets.fst`, `PulsecTypeFlow.fst`, `PulsecTypeIR.fst`, `PulsecTypeOps.fst`, `PulsecStmtCheck.fst`, `PulsecV2Snapshot.fst` → `native/check/generated/`, `verification/cbmc/verify_v2_snapshot.c`, `verification/tla/{AstRollback,CoinductiveCache,Heritage}.tla` | Verified 64-bit type-set algebra, reachability joins, type IR/ops, statement checking, and precompiled stdlib snapshot header/table bounds and alignment validation (`FuncImpl_pulsec_v2_validate_layout`). Linked directly into `pulsec-check-c`. | **PR, Push & Release CI** (`scripts/verify-check-core.sh`, `formal.yml`) |
| **2a. Direct LLVM IR SIMD & Patch Equivalence (`pulse-equiv`)** | **Fixed-width SIMD windows** (all inputs at each specified width) and **bounded Custard harnesses** (F\* LRAT-checked) | `pulse-equiv` v0.10.0+ (LLVM IR → CNF → CaDiCaL → F\* verified LRAT checker) | `verification/pequiv.json`, `verification/pequiv/{simd_scan_harness,custard_patch_harness}.c`, `scripts/verify-pequiv.sh` | 47 checks cover 14 SIMD kernels on both architectures, 17 bounded comparisons across 13 Custard rewrites, and two replayed mutants. The slicer rejects unchanged target bodies. Both implementations use the same symbolic responses. Comments and escapes have independent responses per start position, allowing stops from the current position on failure or the next position on success through the end of input. See the bounds below. | Local gate (`sh scripts/verify-pequiv.sh`, requires `pulse-equiv`) |
| **2b. Handwritten C Memory, Arithmetic, Patch & Soundness Contracts** | **Bounded Model Checking** | CBMC 5.95+ / 6.x & TMC (`--bounds-check --pointer-check --signed-overflow-check --div-by-zero-check --unwinding-assertions --malloc-may-fail --malloc-fail-null`) | **30** proofs in `scripts/verify-cbmc.sh` (28 CI CBMC + 2 full-`relate()` TMC LLVM+Z3 proofs): `verify_source_map.c`, `verify_fast_strip_buf.c`, `verify_dts_utf8_buf.c`, `verify_dts_batch_free.c`, `verify_lowering_helpers.c`, `verify_analyzer.c`, `verify_minifier.c`, `verify_bundler.c`, `verify_c_native_core.c`, `verify_addon_arena.c`, `verify_v2_engine.c`, **`verify_custard_patches.c`**, **`verify_v2_soundness.c`** | Direct `#include` of production C sources/headers (no hand-transcribed copies). Covers buffer growth/OOM/overflow, VLQ roundtrip, RFC 3629 UTF-8, SHA-256 streaming, arena alignment/release, parser rollback, hash-table rehash, **unmodified `Custard.c` vs `simdSource()`-patched `Custard.simd.c` equivalence** (composed with `pulse-equiv` LRAT proofs), and **`v2` type engine fail-closed soundness** (`TYPE_POISON`/OOB non-absorption in `v2_union`/`v2_instantiate`/`v2_relate`, `incomplete` record non-acceptance, coinductive cycle discharge and cache non-pollution). | **PR & Push CI** (`npm run verify:cbmc`) |
| **3. Bit-Vector & Precedence SMT** | **Unbounded** (bit-vector / abstract model) | Z3 SMT-LIB2 (`QF_BV`, `QF_UFLIA`) | `verification/smt/verify_simd_equiv.smt2`, `verification/smt/DefinePrecedence.smt2` | Bit-exact equivalence across all 2^128 / 2^136 inputs for SIMD bit-tricks (complemented by direct LLVM IR equivalence in Layer 2a) and binary-expression define precedence preservation. | **PR & Push CI** (`npm run verify:smt`) |
| **4. Concurrency, Caching & Release Protocols** | **Bounded Model Checking** | TLA+ / TLC | **47** `.cfg` specs in `verification/tla/` and `packages/check/c-native/test/` (`V2LintFastPath` + 7 negative guard specs, `V2ParallelCheck`, `ForkPool`, `DtsBatchPool`, `PublishPrebuilt`, `AstRollback`, `CoinductiveCache`, `Heritage`, `BatchHistory`, `BenchmarkRounds`, `ProjectCache`, `HmrReview`, etc., including negative fault-injection specs) | Protocol-level safety and liveness under finite instances with weak fairness (e.g., `v2` lint fast-path/slicing soundness guards, CoW fork pool isolation, `dts-batch.c` concurrent slot claiming and pipelined V8 validation, cache freshness, AST rollback, coinductive cache publication, prebuilt publish ordering). | **PR & Push CI** (`npm run verify:tla`) |
| **5. Dynamic, Combinatorial & Differential Testing** | **Testing** (not a formal proof) | libFuzzer + ASan/UBSan, PICT, Targeted Mutation Testing (TMT-C / TMT-F\* / TMT-TS), Differential Oracle | `native/compiler/fuzz.c`, `verification/pict/`, `test/*.test.mts`, `packages/*/test/` | Memory safety across arbitrary inputs, projection invariants, V8 `CompileModule` validation, 39-project real-world TypeScript differential parity, type-aware mutation parity, and multi-thread determinism. | **PR, Push & Release CI** (`npm test` + 15s libFuzzer ASan/UBSan smoke in `ci.yml` & `release.yml`); extended libFuzzer & TMT run as local release gates |

## Trusted Computing Base (TCB) vs. Reducible Verification Debt

To distinguish **unavoidable trust boundaries** from **reducible verification debt**:

### Permanent TCB Boundaries (Expected to Remain Unproved)

1. **External runtime & OS FFI (`343` functions tagged `FFI` / `IO` / `STUB` / `WRAPPER`)**:
   - Node-API and V8 C++ bindings (`native/compiler/addon.c`, `native/compiler/validate-js.cc`, `native/runtime/win_delay_load.c`) and thin OS threading/filesystem wrappers (`dts-batch.c`, `packages/check/c-native/main.c`, `project.c` I/O).
   - Pure logic invoked by these wrappers is extracted into PAL-proved or CBMC-verified helpers (e.g., `addon_arena_next_cap`, `addon_binding_hash_slot`, `tmt_dts_batch_free_items`).
2. **Toolchains, hardware & verification tools**:
   - C11/C++20 compiler, linker, libc/OS allocator, CPU SIMD instruction semantics, and the verification stack itself (F\*, Pulse, PAL, KaRaMeL, CBMC/TMC, Z3, CaDiCaL, TLC). Note that `pulse-equiv` removes the SAT solver from the TCB by checking UNSAT proofs with an F\*-verified LRAT checker.
3. **Runtime call-stack depth**:
   - F\* `decreases` clauses prove mathematical termination, which does not by itself bound native C stack usage for non-tail-recursive extracted functions.

### Build-Time Post-Processing of Extracted C (`scripts/native-simd-source.mts`)

Production builds apply `coldSource` (`__attribute__((noinline, cold))` annotations on 15 rare parser functions, semantics-preserving) and `simdSource` (13 SHA-256-anchored patches) to `Custard.c` after KaRaMeL extraction. The actual 13 patched functions and their current equivalence verification status are:

| Patched Function in `Custard.c` | Patch Kind | Equivalence Verification |
| --- | --- | --- |
| `TmtGrammar_identifier_start`, `TmtGrammar_identifier_continue` | 256-byte `tmt_id_lut` lookup | **Proved** (exhaustive 256-byte CBMC/TMC equivalence in `verify_custard_patches.c`) |
| `TmtPulseParser_word` | 8-byte little-endian `__builtin_bswap64` | **Proved** (`pulse-equiv` F\* LRAT 0..7B & 8B + CBMC/TMC in `verify_custard_patches.c`) |
| `TmtPulseParser_same_bytes` | `memcmp` fast-path | **Proved** (bounded CBMC/TMC equivalence in `verify_custard_patches.c`) |
| `TmtPulseMemory_clear_marks` | `memset` replacing `Pulse_Lib_Array_zeroize` | **Proved** (bounded CBMC/TMC equivalence in `verify_custard_patches.c`) |
| `TmtPulseParser_name_seen` | Direct binding-table array + `memcmp` | **Proved** (bounded CBMC/TMC equivalence in `verify_custard_patches.c`) |
| `TmtPulseParser_trivia_from` | ASCII fast-path + `tmt_trivia_from_slow` + `tmt_space_run` | 16-byte scalar entry and direct ARM64 NEON slow loop, plus a 19-byte ARM64 NEON public entry with U+2028 followed by 16 symbolic bytes. A mutant discards the SIMD newline update. |
| `TmtPulseScan_scan_class` | `tmt_ident_run` / `tmt_space_run` / `tmt_hspace_run` / digit loop | **Proved** (compositional: NEON/SSE2 scanners via `pulse-equiv` LRAT + 17B window `scan_class` via CBMC/TMC) |
| `TmtPulseParser_line_comment`, `block_comment`, `string_end`, `template_body` | 16B/17B SIMD skip guards (`tmt_simd_scan`, `tmt_comment_run`, `tmt_template_run`) | **SIMD kernels proved** (`pulse-equiv` F\* LRAT NEON & SSE2 vs `TMT_SCALAR_SCANS`); loop-guard composition remains bounded/tested |
| `TmtPulseParser_parse_attempt` | Module-mode dispatch order (`module_sequence` before `parse_state`) | Only returned `status` and `count` are compared. Dispatch stubs model statuses 0–7, counts 0–3, all four binding modes and offsets 16 (full) or 0 (representative partial consumption). Each path has an independent `valid_private_log` verdict. Module mode assumes the unproved grammar relations in `custard_patch_harness.c`, including agreement on counts and private-log verdicts when both paths accept the full input. |

Note:
- `TmtPulseValidator.c` (Layer 1b) is compiled **strictly unpatched** without `coldSource` or `simdSource`.
- `compile()` reports `backend: 'pulse'` for both `fast-strip.c` and the KaRaMeL fallback parser; pass `{ details: true }` and inspect `result.details.engine` (`'native-fast-strip'` vs `'native-pulse'`) to distinguish them.

### Reducible Verification Debt & Priority Roadmap (`1,676` functions)

The following handwritten C subsystems are **not** permanent TCB exceptions; they are tracked as reducible verification debt in `verification/unproved-c.tsv` and prioritized as follows:

- **P0 — `@pulsec/check` v2 soundness & patched `Custard.c`**:
  - `verify_v2_soundness.c` directly verifies `TYPE_POISON` / OOB non-absorption in `v2_union`, `v2_instantiate`, `v2_relate`, `incomplete` record non-acceptance (which caught and fixed a real `a->incomplete || b->incomplete` soundness bug in `v2/relate.c`), and coinductive cache non-pollution.
  - Remaining P0 debt: extend formal soundness proofs deeper into `v2/check.c` (statement/expression narrowing, fail-closed `TYPE_POISON` propagation), `v2/binder.c`, `v2/snapshot.c`, and prove the remaining `Custard.c` loop-guard / `parse_attempt` patches.
- **P1 — Higher-level compiler/bundler/minifier invariants**:
  - `bundler.c` / `bundler-parse.c` (tree-shaking reachability, scope-hoisting dependency graph invariants), `minifier.c` (conservative scope/binding preservation for mangling), `fast-strip.c` / `lowering.c` / `analyzer.c` (end-to-end transformation invariants beyond primitive helpers).
- **P2 — Legacy type checker retirement**:
  - `packages/check/c-native/legacy_engine.c` (`123` excepted functions) is slated for removal once v2 covers the remaining legacy paths rather than investing in proving retired code.

## Reproducing Locally

```bash
# Function-level proved-C gate & TCB/debt breakdown
python3 scripts/check-proved-c.py --stats

# C memory/arithmetic/patch/soundness contracts (requires `cbmc` or `tmc`)
npm run verify:cbmc

# Direct LLVM IR SIMD & Custard patch equivalence (requires `pulse-equiv`)
sh scripts/verify-pequiv.sh

# SIMD bit-vector & define precedence SMT (requires `z3`)
npm run verify:smt

# Run CI formal verification suite (CBMC + Z3)
npm run verify:formal

# Concurrency, cache & release TLA+ models (requires `tla2tools`)
npm run verify:tla

# F* / Pulse proofs and KaRaMeL extraction diff (requires `fstar.exe` and `krml`)
npm run verify:fstar

# C with PAL unbounded C11 kernel proofs (requires `pal` and `fstar.exe`)
npm run verify:pal
```
