# Verification Architecture & Trust Boundary

`pulsec` uses a **layered verification architecture** designed to combine native C11/SIMD throughput with formal guarantees where they matter most, while keeping the Trusted Computing Base (TCB) and bounded-model assumptions explicit and auditable.

## Verification Matrix

| Layer | Tooling | Scope & Files | Properties Verified & Bounds | CI / Command |
| --- | --- | --- | --- | --- |
| **1a. Fallback Parser Memory Safety** | F\* / Pulse + KaRaMeL (`--report_assumes error`) | `proof/fstar/TmtGrammar.fst`, `TmtPulseScan.fst`, `TmtPulseMemory.fst`, `TmtPulseParser.fst`, `TmtPulseCompiler.fst` → `native/compiler/generated/Custard.{c,h}` | Bounds-safe byte scanning, separation-logic memory invariants, termination (`decreases`), and `blank_range` functional specification up to 1 MiB (`tape.size`). The parser itself has no functional specification; only `blank_range` and the byte scanners have one. The default fast path is handwritten C (`fast-strip.c`), not this parser. Checked-in C is diff-verified against fresh KaRaMeL extraction. | **PR, Push & Release CI** (`formal.yml`, `npm run verify:fstar`) |
| **1b. Translation Validator (Unpatched C)** | F\* / Pulse + KaRaMeL (`--report_assumes error`, `-bundle ... [rename=TmtPulseValidator,rename-prefix]`) | `proof/fstar/TmtEraseSpec.fst`, `TmtPulseValidate.fst` → `native/compiler/generated/validator/TmtPulseValidator.{c,h}` (compiled **unpatched**, no `coldSource`/`simdSource`) | Soundness of the validator on the certified subset (`status == status_certified ==> valid_erased_module src_bytes out_bytes`): verifies in one linear pass that every byte of a candidate output from `fast-strip.c` / `lowering.c` matches the byte-level erasure spec (ASCII, line-break preservation, verbatim equality outside erased spans) **and** checks that every erased span sits in a TypeScript type-annotation syntactic context (`valid_decl_erasure_context`: `export const <ident>[: <type>] = [ ( <param>[: <type>] )[: <type>] => ] ...`). The accepted type tokens include the eleven primitive keywords and the boolean literal types `true` and `false`. Spaces and tabs may follow the colon. Object literals remain outside the subset. Opt-in via `compile(input, { certify: true })` and `verifyErasure(source, output)` (with `SharedArrayBuffer` snapshot and overlap/aliasing guard in `addon.c`). | **PR, Push & Release CI** (`formal.yml`, `npm run verify:fstar`) + `test/compiler-translation-validation.test.mjs` |
| **1c. C with PAL (Unbounded Production C Kernels)** | `FStarLang/pal` + F\* / Pulse (`--portable --report_assumes error`, zero assumes) | `native/compiler/pal.h`, `source-map.h` (`tmt_map_units`, `tmt_map_terminator`), `utf8.h` (`tmt_utf8_step`), `dts.c` (`tmt_dts_valid_utf8`), `dts-verify.h` (`dv_step_budget`, `dv_skip_ws`), `fast-strip.c` (`fs_next_buf_cap`, `fs_blank_ascii_range`), `minifier.c` (`min_next_buf_cap`), `bundler-internal.h` (`bnd_ts_next_wq_cap`, `bnd_ts_mark_live_bit`) | Unbounded separation-logic memory safety and integer overflow freedom proved directly on the listed C11 helper functions (note: for `tmt_dts_valid_utf8`, the 8-byte ASCII skip is excluded via `#ifndef C2PULSE` and only memory safety is proved). Caught and fixed a real `size_t` wraparound bug in `tmt_map_terminator` (`at + 2 < size` → `size - at > 2`). | **PR, Push & Release CI** (`formal.yml`, `npm run verify:pal`) |
| **2. Handwritten C Memory & Arithmetic Contracts** | CBMC 5.95+ / 6.x (`--bounds-check --pointer-check --signed-overflow-check --div-by-zero-check --unwinding-assertions --malloc-may-fail --malloc-fail-null`) | `verification/cbmc/verify_source_map.c` (`source-map.h`), `verify_fast_strip_buf.c` (`fast-strip.c`), `verify_dts_utf8_buf.c` (`dts.c`), `verify_lowering_helpers.c` (`lowering.c`) | Direct `#include` of production C headers/sources (no hand-transcribed copies): VLQ 1–7 byte roundtrip across full 33-bit `uint32_t` coordinate diffs; UTF-16 unit counting; line terminator bounds (1–4 B); `tmt_map_reserve` (`cap <= 64`, overflow & OOM); `tmt_dts_valid_utf8 == RFC 3629` (0–12 B covering 8-byte SWAR + 4-byte UTF-8); `dts_buf_t` stack-to-heap lifecycle & overflow; `fast-strip` `buf_grow`/`buf_append` (`hint <= 64`, overflow & OOM); `fast-strip` `blank_span` in-place blanking (no lowering buffer, `sep == false`, fresh output; 8-byte input): bytes outside the span and CR/LF are preserved, erased scalars get their fixed-width whitespace, and malformed or truncated UTF-8 sets the sticky `erasure_failed` flag (`fast_strip_entry` additionally rejects malformed UTF-8 anywhere in the input before parsing, because lowering paths drop or rewrite source ranges without `blank_span`; the entry check and the decline of non-ASCII erased spans in source-map recording mode are covered by `test/compiler-fast-strip-utf8.test.mjs`; that the sticky `erasure_failed` flag survives a speculative parser restore is not tested separately); `lowering` `write_bytes` (`limit = 32`), `log_run` merge/bounds, and `enum_apply` UB-freedom (full 53-bit safe integers for bitwise/shift/add/sub; `[-10^6, 10^6]` plus safe-integer endpoints for `*`, `/`, `%`). | **PR & Push CI** (`npm run verify:cbmc`) |
| **3. SIMD Equivalence** | Z3 SMT-LIB2 (`QF_BV`) | `verification/smt/verify_simd_equiv.smt2` (models `native/runtime/tmt_simd_scan.h`) | Bit-exact equivalence (`unsat` across all 2^128 / 2^136 inputs) between ARM NEON (`vshrn_n_u16`), x86-64 SSE2 (`_mm_movemask_epi8`), and scalar reference specs for identifier bit-tricks, `tmt_ascii_line_count`, `tmt_template_run`, `tmt_hspace_run`, `tmt_space_run` (including `*has_nl` side effect), `tmt_erase_type_run` (all 16 lanes accept/reject + output preservation), and 17-byte `tmt_comment_run`. | **PR & Push CI** (`npm run verify:smt`) |
| **3b. Define precedence** | Z3 SMT-LIB2 (`QF_UFLIA`) | `verification/smt/DefinePrecedence.smt2` | Grouping non-atomic replacements preserves operand order for both sides of a binary expression in the abstract precedence model. The model assumes correct token classification and excludes JavaScript coercions. | **PR & Push CI** (`npm run verify:smt`) |
| **4. Concurrency & Release Protocols** | TLA+ / TLC | `verification/tla/DtsBatchPool.tla`, `PublishPrebuilt.tla` | Bounded model checking (`NumJobs=4, NumLarge=2, NumWorkers=2`, weak fairness) of the `dts-batch.c` pipelined V8 validation + concurrent main/worker atomic slot claiming (including out-of-range `fetch_add` cursor increments, no double-claim, no double pipeline V8, liveness `EventuallyFinished`) and prebuilt package publish ordering. | **PR & Push CI** (`npm run verify:tla`) |
| **5. Dynamic, Combinatorial & Differential Testing** | libFuzzer + ASan/UBSan, V8 `CompileModule`, TypeScript Conformance, PICT, Mutation Testing | `native/compiler/fuzz.c` (`lowering.c`, `fast-strip.c`, `dts.c`, `source-map.h`), `verification/pict/`, `test/compiler*.test.mjs` | Memory safety across arbitrary byte inputs, projection invariants (line preservation & allowed edits), V8 syntax validation, and semantic conformance against TypeScript and Node.js `stripTypeScriptTypes`. | **PR & Push CI** (`npm test`); libFuzzer (`scripts/fuzz-compiler-native.mjs`) and mutation testing are run manually |

## Trusted Computing Base (TCB) & Explicit Boundaries

To avoid overclaiming, the following boundaries and assumptions are stated explicitly:

1. **Handwritten fast paths (`fast-strip.c`, `lowering.c`, `dts.c`)**:
   - Their **buffer/overflow/UTF-8/arithmetic primitives** are formally verified via CBMC under the input bounds listed above.
   - Their **full TypeScript/TSX semantic grammar and lowering rules** are *not* formally proved in F\*. Soundness relies on conservative decline-to-fallback, V8 `CompileModule` validation, TypeScript conformance suites, PICT combinatorial tests, and ASan/UBSan libFuzzer coverage.
2. **SIMD SMT model correspondence**:
   - `verification/smt/verify_simd_equiv.smt2` is a hand-transcribed bit-vector model of the NEON/SSE2 kernels in `native/runtime/tmt_simd_scan.h`. Correspondence between the C intrinsics and the SMT-LIB2 expressions is part of the TCB and must be kept in sync when editing `tmt_simd_scan.h`.
3. **TLA+ abstraction boundary**:
   - `BatchHistory.tla` checks disposal and late worker replies against a bounded history. `BenchmarkRounds.tla` checks that the warmup is excluded and each engine runs once per measured round.
   - `ProjectCache.tla` checks output freshness for a finite source and options space across edits, disk hits, strict validation and disposal. It assumes unique keys and atomic cache publication.
   - `HmrReview.tla` checks propagation and rollback on a bounded dependency chain with an untouched observer. The runtime restores factory and instance entries and the epoch. User callbacks can have external effects outside that transaction.
   - `DtsBatchPool.tla` checks protocol-level safety and liveness for the native batch pipeline (`dts-batch.c`) under a finite instance (`NumJobs=4, NumLarge=2, NumWorkers=2`) and weak fairness. Low-level C11 memory ordering (`memory_order_release` / `memory_order_acquire`) is abstracted as atomic state publication; post-pipeline V8 validation of small files in `addon.c` (`finalize_batch_results`) is outside the pipeline model.
4. **Build-time post-processing of extracted C (`scripts/native-simd-source.mjs`)**:
   - Production builds apply `coldSource` and `simdSource` patches to `Custard.c` after KaRaMeL extraction, replacing or rewriting 13 extracted functions (`keyword_word`, `ident_end`, `space_run`, `comment_run`, `string_end`, `regex_end`, `template_chunk_end`, `erase_type_run`, `trivia`, `trivia_break`, `blank_range`, `skip_space_and_line_comment`, and `read_ident`) with handwritten SIMD/`memcmp`/direct-read fast paths that bypass `peek`; that post-extraction transformation is part of the TCB for the fallback parser.
   - Note also that `compile()` reports `backend: 'pulse'` for both the handwritten `fast-strip.c` fast path and the KaRaMeL-extracted fallback parser; pass `{ details: true }` and inspect `result.details.engine` (`'native-fast-strip'` vs `'native-pulse'`) to distinguish them.
   - By contrast, the **Translation Validator** (`native/compiler/generated/validator/TmtPulseValidator.c`) is compiled **strictly unpatched** directly from the KaRaMeL-extracted C without `coldSource` or `simdSource` rewriting.
   - The initial certified subset of `TmtPulseValidator` covers ASCII ES modules up to 1 MiB composed of `read_plan` `export const` declarations (with optional binding, arrow-parameter, and return type annotations) plus trailing trivia; inputs outside this subset return `'unsupported'` rather than `'certified'`.
5. **FFI, Runtime, Stack Depth & Toolchains**:
   - The C11/C++20 compiler, Node-API / V8 FFI boundary (`addon.c`, `validate-js.cc`), OS allocator, and verification tools (F\*, Pulse, PAL, KaRaMeL, CBMC, Z3, TLC) are part of the TCB.
   - F\* `tape.size` proofs cover inputs up to 1 MiB; larger inputs (up to 8 MiB on V8 direct routes) rely on the handwritten C paths and dynamic validation.
   - **Termination vs. runtime stack depth**: F\* `decreases` clauses prove mathematical termination, which does not by itself bound native C call-stack usage for non-tail-recursive functions extracted by KaRaMeL. Extreme syntactic nesting depth remains a runtime stack-budget consideration rather than a formally proved bound.
   - Release publishing (`.github/workflows/release.yml`) gates npm Trusted Publisher uploads on both `prebuilt.yml` and `formal.yml` passing.

## Reproducing Locally

```bash
# C memory/arithmetic contracts (requires `cbmc`)
npm run verify:cbmc

# SIMD vs scalar equivalence and define precedence (requires `z3`)
npm run verify:smt

# Run CI formal verification suite (CBMC + Z3)
npm run verify:formal

# Concurrency and release TLA+ models (requires `tla2tools`)
npm run verify:tla

# F* / Pulse proofs and KaRaMeL extraction diff (requires `fstar.exe` and `krml`)
npm run verify:fstar

# C with PAL unbounded C11 kernel proofs (requires `pal` and `fstar.exe`)
npm run verify:pal
```
