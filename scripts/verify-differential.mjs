#!/usr/bin/env node
/**
 * Differential verification & automatic delta-minimization harness for @pulsec/bundler & @pulsec/minifier.
 *
 * Features:
 *   1. Seeded structured program/module-graph generator:
 *      - ESM graphs: DAGs, diamonds, sync lazy evaluation order (`C -> A -> B -> Root`),
 *        cyclic lazy SCCs (both entry orders & failure propagation), barrel re-exports,
 *        namespace imports, live bindings, Scope Hoisting collisions, shorthand objects,
 *        and Tree Shaking pure/impure classes.
 *      - Minifier grammar generator: ASI, dead branches with hoisted vars, single-use const,
 *        try/catch/finally, labeled switch/loops, regex vs div, and strict JS values (`NaN`,
 *        `-0`, `undefined`, `Infinity`, `BigInt`).
 *   2. Strict value comparison (`canonicalizeValue` / `deepEqualStrict`): distinguishes `NaN`,
 *      `-0` vs `+0` (`Object.is`), `undefined`, `Infinity`, `-Infinity`, `BigInt`, and Error types.
 *   3. Timeout-protected subprocess execution (`--timeout-ms 5000`, `SIGKILL`): prevents async
 *      deadlocks or infinite loops from hanging the test harness.
 *   4. Automatic ddmin delta-minimizer for BOTH Minifier (line-level) AND Bundler (multi-file
 *      + per-file line-level minimization).
 *
 * Usage:
 *   node scripts/verify-differential.mjs [--bundler-cases 30] [--minifier-cases 50] [--seed 42] [--timeout-ms 5000]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { bundle } from '../packages/bundler/dist/index.mjs';
import { minify } from '../packages/minifier/dist/index.mjs';

const execFileAsync = promisify(execFile);

/* Deterministic Mulberry32 PRNG */
export function createRng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

/* -------------------------------------------------------------------------
 * Strict Value Canonicalization (distinguishes NaN, -0, +0, undefined, Infinity, BigInt)
 * ------------------------------------------------------------------------- */
export function canonicalizeValue(v) {
  if (v === undefined) return { $t: 'undef' };
  if (v === null) return null;
  if (typeof v === 'number') {
    if (Number.isNaN(v)) return { $t: 'NaN' };
    if (Object.is(v, -0)) return { $t: '-0' };
    if (v === Infinity) return { $t: '+Inf' };
    if (v === -Infinity) return { $t: '-Inf' };
    return v;
  }
  if (typeof v === 'bigint') return { $t: 'bigint', v: v.toString() };
  if (typeof v === 'symbol') return { $t: 'sym', v: String(v) };
  if (typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    const out = new Array(v.length);
    for (let i = 0; i < v.length; i++) {
      out[i] = (i in v) ? canonicalizeValue(v[i]) : { $t: 'hole' };
    }
    return out;
  }
  const obj = {};
  for (const k of Object.keys(v).sort()) {
    obj[k] = canonicalizeValue(v[k]);
  }
  return obj;
}

export function deepEqualStrict(a, b) {
  return JSON.stringify(canonicalizeValue(a)) === JSON.stringify(canonicalizeValue(b));
}

/* Classify a differential failure so ddmin never mutates a semantic bug into a trivial ModuleNotFound/SyntaxError */
export function classifyMismatch(res) {
  if (!res || res.passed) return 'passed';
  if (!res.cand?.ok) {
    if (res.cand?.errorName === 'TimeoutError' || res.cand?.errorName === 'BundleTimeout') return 'timeout';
    if (res.cand?.errorName === 'NativeCrash') return 'native_crash';
    if (res.cand?.errorName === 'BundleError') return 'bundle_error';
    return `runtime_error:${res.cand?.errorName || 'Error'}`;
  }
  return 'value_mismatch';
}

export function isSameFailure(origRes, candRes) {
  if (!candRes || candRes.passed) return false;
  if (Boolean(origRes.ref?.ok) !== Boolean(candRes.ref?.ok)) return false;
  if (origRes.minify !== candRes.minify) return false;
  return classifyMismatch(origRes) === classifyMismatch(candRes);
}

/* -------------------------------------------------------------------------
 * 1. Bundler Module-Graph Generator
 * ------------------------------------------------------------------------- */
export function generateBundlerCase(seed) {
  const rng = createRng(seed);
  const modCount = randInt(rng, 3, 6);
  const files = {
    'package.json': JSON.stringify({ type: 'module' }),
    'src/trace.mjs': `export const log = [];\nexport function record(tag) { log.push(tag); return log.length; }\n`,
    'src/cjs_dep.cjs': `exports.cjsVal = ${randInt(rng, 10, 50)};\n`,
  };

  const collidingNames = ['val', 'count', 'compute', 'state', 'item'];

  for (let i = 0; i < modCount; i++) {
    const lines = [];
    lines.push(`import { record } from './trace.mjs';`);
    const deps = [];
    for (let j = i + 1; j < modCount; j++) {
      if (rng() < 0.55) deps.push(j);
    }

    const useNamespace = deps.length > 0 && rng() < 0.35;
    for (let dIdx = 0; dIdx < deps.length; dIdx++) {
      const d = deps[dIdx];
      if (useNamespace && dIdx === 0) {
        lines.push(`import * as ns_${d} from './m${d}.mjs';`);
      } else {
        lines.push(`import def_${d}, { val as val_${d}, bump as bump_${d} } from './m${d}.mjs';`);
      }
    }

    lines.push(`record('eval:m${i}');`);

    const cname = pick(rng, collidingNames);
    const initVal = randInt(rng, 1, 25);
    lines.push(`export let val = ${initVal};`);
    lines.push(`const ${cname === 'val' ? 'localTag' : cname} = 'm${i}';`);
    lines.push(`export function bump(delta) { val += delta; record('bump:m${i}:' + val); return val; }`);

    if (rng() < 0.45) {
      lines.push(`const unusedPure_${i} = /*#__PURE__*/ (() => 123)();`);
      if (rng() < 0.5) {
        lines.push(`class UnusedSideEffect_${i} { [record('cls_key:m${i}')]() {} }`);
      } else {
        lines.push(`class UnusedPureClass_${i} { method() { return 1; } }`);
      }
    }

    if (rng() < 0.5) {
      lines.push(`export default function defFn_${i}(x) { return { val, tag: ${cname === 'val' ? 'localTag' : cname}, x }; }`);
    } else {
      lines.push(`export default ${initVal * 2};`);
    }

    const parts = [`val`];
    if (rng() < 0.4) {
      lines.push(`import { cjsVal } from './cjs_dep.cjs'`);
      lines.push(`function shadow_${i}() { let tmp = 1, cjsVal = 2; const fn = (cjsVal) => { cjsVal = 4; return cjsVal; }; const { cjsVal: picked } = { cjsVal: 7 }; return tmp + cjsVal + fn(0) + picked; }`);
      parts.push(`(cjsVal + shadow_${i}())`);
    }
    if (rng() < 0.35) {
      lines.push(`const noSemi_${i} = ${initVal}`);
      lines.push(`(function() { record('iife:m${i}:' + noSemi_${i}); })()`);
    }
    for (let dIdx = 0; dIdx < deps.length; dIdx++) {
      const d = deps[dIdx];
      if (useNamespace && dIdx === 0) {
        parts.push(`(ns_${d}.bump(1) + ns_${d}.val + Object.keys(ns_${d}).length)`);
      } else {
        if (rng() < 0.4) {
          lines.push(`function hoistShadow_${i}_${d}() { const r = val_${d}(); function val_${d}() { return ${d + 5}; } return r; }`);
          parts.push(`hoistShadow_${i}_${d}()`);
        }
        parts.push(`(bump_${d}(2) + val_${d} + (typeof def_${d} === 'function' ? def_${d}(3).val : def_${d}))`);
      }
    }
    lines.push(`export function calc_${i}() { return ${parts.join(' + ')}; }`);

    files[`src/m${i}.mjs`] = lines.join('\n') + '\n';
  }

  files['src/barrel.mjs'] = [
    `export * from './m0.mjs';`,
    `export { calc_0 as runZero } from './m0.mjs';`,
  ].join('\n') + '\n';

  // Lazy mode: 0=none, 1=cyclic ok (a first), 2=cyclic throwing, 3=cyclic ok (b first),
  // 4=sync non-TLA DAG (C->A->B->Root), 5=mixed single async TLA + sync sibling releasing gate
  const lazyMode = randInt(rng, 0, 5);
  if (lazyMode === 1) {
    files['src/lazy_a.mjs'] = [
      `import { record } from './trace.mjs';`,
      `import { lb } from './lazy_b.mjs';`,
      `record('lazy:a');`,
      `export const la = lb + 10;`,
    ].join('\n') + '\n';
    files['src/lazy_b.mjs'] = [
      `import { record } from './trace.mjs';`,
      `import { la } from './lazy_a.mjs';`,
      `record('lazy:b');`,
      `export const lb = 32;`,
      `export function readLa() { return la; }`,
    ].join('\n') + '\n';
  } else if (lazyMode === 2) {
    files['src/lazy_a.mjs'] = [
      `import { record } from './trace.mjs';`,
      `import { lb } from './lazy_b.mjs';`,
      `record('lazy:a:throw');`,
      `export const la = lb + 1;`,
      `throw new Error('lazy-cycle-err-${seed}');`,
    ].join('\n') + '\n';
    files['src/lazy_b.mjs'] = [
      `import { record } from './trace.mjs';`,
      `import { la } from './lazy_a.mjs';`,
      `record('lazy:b');`,
      `export const lb = 41;`,
      `export function readLa() { return la; }`,
    ].join('\n') + '\n';
  } else if (lazyMode === 3) {
    files['src/lazy_a.mjs'] = [
      `import { record } from './trace.mjs';`,
      `import { lb } from './lazy_b.mjs';`,
      `record('lazy:a');`,
      `export const la = 1;`,
      `export function readLb() { return lb; }`,
    ].join('\n') + '\n';
    files['src/lazy_b.mjs'] = [
      `import { record } from './trace.mjs';`,
      `import { la } from './lazy_a.mjs';`,
      `record('lazy:b');`,
      `export const lb = la + 1;`,
    ].join('\n') + '\n';
  } else if (lazyMode === 4) {
    // Non-TLA sync lazy DAG: Root -> A, B; A -> C (must evaluate strictly C -> A -> B -> Root!)
    files['src/lazy_c.mjs'] = `import { record } from './trace.mjs';\nrecord('sync:C');\nexport const c = 'C';\n`;
    files['src/lazy_a.mjs'] = `import { record } from './trace.mjs';\nimport { c } from './lazy_c.mjs';\nrecord('sync:A');\nexport const a = c + 'A';\n`;
    files['src/lazy_b.mjs'] = `import { record } from './trace.mjs';\nrecord('sync:B');\nexport const b = 'B';\n`;
    files['src/lazy_root.mjs'] = `import { record } from './trace.mjs';\nimport { a } from './lazy_a.mjs';\nimport { b } from './lazy_b.mjs';\nrecord('sync:Root');\nexport const root = a + b;\n`;
  } else if (lazyMode === 5) {
    // Mixed single async (TLA) dep + subsequent sync sibling dep releasing gate
    files['src/lazy_gate.mjs'] = `export let release;\nexport const gate = new Promise((r) => { release = r; });\n`;
    files['src/lazy_a.mjs'] = `import { gate } from './lazy_gate.mjs';\nawait gate;\nexport const a = 41;\n`;
    files['src/lazy_b.mjs'] = `import { release } from './lazy_gate.mjs';\nrelease();\nexport const b = 1;\n`;
    files['src/lazy_root.mjs'] = `import { a } from './lazy_a.mjs';\nimport { b } from './lazy_b.mjs';\nexport const root = a + b;\n`;
  }

  const entryLines = [
    `import { log, record } from './trace.mjs';`,
    `import { runZero, val as zeroVal, bump as zeroBump } from './barrel.mjs';`,
    `record('eval:entry');`,
    `export async function run() {`,
    `  const before = zeroVal;`,
    `  zeroBump(5);`,
    `  const total = runZero();`,
    `  let lazyOut = null;`,
  ];
  if (lazyMode === 1) {
    entryLines.push(`  const [a, b] = await Promise.all([import('./lazy_a.mjs'), import('./lazy_b.mjs')]);`);
    entryLines.push(`  lazyOut = [a.la, b.lb, b.readLa(), Object.getPrototypeOf(a) === null, Object.prototype.toString.call(a)];`);
  } else if (lazyMode === 2) {
    entryLines.push(`  const [ra, rb] = await Promise.allSettled([import('./lazy_a.mjs'), import('./lazy_b.mjs')]);`);
    entryLines.push(`  lazyOut = [ra.status, rb.status, ra.reason?.message, rb.reason?.message, ra.reason === rb.reason];`);
  } else if (lazyMode === 3) {
    entryLines.push(`  const b = await import('./lazy_b.mjs');`);
    entryLines.push(`  const a = await import('./lazy_a.mjs');`);
    entryLines.push(`  lazyOut = [a.la, b.lb, a.readLb()];`);
  } else if (lazyMode === 4 || lazyMode === 5) {
    entryLines.push(`  const r = await import('./lazy_root.mjs');`);
    entryLines.push(`  lazyOut = r.root;`);
  }
  entryLines.push(`  return { before, after: zeroVal, total, lazyOut, trace: [...log] };`);
  entryLines.push(`}`);
  files['src/entry.mjs'] = entryLines.join('\n') + '\n';

  return { seed, files, entry: 'src/entry.mjs' };
}

/* Execute an ESM module graph in an isolated Node.js subprocess with hard timeout (prevents deadlock hangs) */
const SUBPROCESS_RUNNER = `
import { pathToFileURL } from 'node:url';
function canon(v) {
  if (v === undefined) return { $t: 'undef' };
  if (v === null) return null;
  if (typeof v === 'number') {
    if (Number.isNaN(v)) return { $t: 'NaN' };
    if (Object.is(v, -0)) return { $t: '-0' };
    if (v === Infinity) return { $t: '+Inf' };
    if (v === -Infinity) return { $t: '-Inf' };
    return v;
  }
  if (typeof v === 'bigint') return { $t: 'bigint', v: v.toString() };
  if (typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x, i) => (i in v ? canon(x) : { $t: 'hole' }));
  const o = {};
  for (const k of Object.keys(v).sort()) o[k] = canon(v[k]);
  return o;
}
try {
  const mod = await import(pathToFileURL(process.argv[2]).href);
  const value = await mod.run();
  process.stdout.write(JSON.stringify({ ok: true, value: canon(value) }));
} catch (err) {
  process.stdout.write(JSON.stringify({ ok: false, errorName: err?.name || 'Error', errorMessage: err?.message || String(err) }));
}
`;

export async function executeEsmEntry(files, entryRel, timeoutMs = 5000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-diff-run-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    const runnerPath = path.join(dir, '__diff_runner__.mjs');
    fs.writeFileSync(runnerPath, SUBPROCESS_RUNNER, 'utf8');
    const { stdout } = await execFileAsync(
      process.execPath,
      [runnerPath, path.join(dir, entryRel)],
      { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 }
    );
    return JSON.parse(stdout);
  } catch (err) {
    if (err && (err.killed || err.signal === 'SIGKILL' || err.code === 'ETIMEDOUT')) {
      return { ok: false, errorName: 'TimeoutError', errorMessage: `Timed out after ${timeoutMs}ms (possible async deadlock or infinite loop)` };
    }
    return { ok: false, errorName: err?.name || 'Error', errorMessage: err?.message || String(err) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* Optional subprocess isolation for native `bundle()` (guards against native crashes / hangs) */
const BUNDLE_ISOLATE_SCRIPT = `
import { pathToFileURL } from 'node:url';
const { bundle } = await import(pathToFileURL(process.argv[1]).href);
const opts = JSON.parse(process.argv[2]);
const res = bundle(opts);
process.stdout.write(res.chunks[0].code);
`;

async function bundleWithIsolation(opts, timeoutMs) {
  const bundlerEntry = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../packages/bundler/dist/index.mjs');
  const { stdout } = await execFileAsync(
    process.execPath,
    ['--input-type=module', '-e', BUNDLE_ISOLATE_SCRIPT, bundlerEntry, JSON.stringify(opts)],
    { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 }
  );
  return stdout;
}

export async function checkBundlerCase(testCase, opts = {}) {
  const timeoutMs = opts.timeoutMs || 5000;
  const isolateBundle = opts.isolateBundle === true;
  const minifyModes = typeof opts.minify === 'boolean' ? [opts.minify] : [false, true];
  const ref = await executeEsmEntry(testCase.files, testCase.entry, timeoutMs);
  for (const minifyOpt of minifyModes) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-diff-bnd-'));
    try {
      for (const [rel, content] of Object.entries(testCase.files)) {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
      }
      const bundleOpts = {
        entry: testCase.entry,
        cwd: dir,
        format: 'esm',
        splitting: false,
        treeshake: true,
        minify: minifyOpt,
      };
      let bundledCode = '';
      try {
        bundledCode = isolateBundle
          ? await bundleWithIsolation(bundleOpts, timeoutMs)
          : bundle(bundleOpts).chunks[0].code;
      } catch (err) {
        const isTimeout = err && (err.killed || err.signal === 'SIGKILL' || err.code === 'ETIMEDOUT');
        const isCrash = err && err.signal && !isTimeout;
        return {
          passed: false,
          minify: minifyOpt,
          ref,
          cand: {
            ok: false,
            errorName: isTimeout ? 'BundleTimeout' : (isCrash ? 'NativeCrash' : 'BundleError'),
            errorMessage: err?.message || String(err),
          },
          bundledCode: '',
        };
      }
      const cand = await executeEsmEntry(
        { 'package.json': JSON.stringify({ type: 'module' }), 'bundle.mjs': bundledCode },
        'bundle.mjs',
        timeoutMs
      );
      if (JSON.stringify(ref) !== JSON.stringify(cand)) {
        return {
          passed: false,
          minify: minifyOpt,
          ref,
          cand,
          bundledCode,
        };
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  return { passed: true };
}

/* -------------------------------------------------------------------------
 * 2. Minifier Expression / Control-Flow Generator (with strict JS edge values)
 * ------------------------------------------------------------------------- */
export function generateMinifierCase(seed) {
  const rng = createRng(seed);
  const stmts = [
    `const trace = [];`,
    `function tick(tag, v) { trace.push([tag, v]); return v; }`,
  ];

  const count = randInt(rng, 4, 10);
  for (let i = 0; i < count; i++) {
    const kind = randInt(rng, 0, 11);
    if (kind === 0) {
      const cond = rng() < 0.5 ? 'false' : 'true';
      stmts.push(`if (${cond}) { var h_${i} = tick('br_${i}', ${i}); } else { tick('el_${i}', ${i}); }`);
      stmts.push(`trace.push(['h_${i}', typeof h_${i}, h_${i}]);`);
    } else if (kind === 1) {
      stmts.push(`function f_${i}(a, b) { const sum = tick('s_${i}', a) + tick('t_${i}', b); return sum; }`);
      stmts.push(`trace.push(['f_${i}', f_${i}(${randInt(rng, 1, 9)}, ${randInt(rng, 1, 9)})]);`);
    } else if (kind === 2) {
      stmts.push(`function asi_${i}(x) { let y = x; y\n++x; return\n y; }`);
      stmts.push(`trace.push(['asi_${i}', asi_${i}(${i})]);`);
    } else if (kind === 3) {
      stmts.push(`{ const k = ${i + 1}; const obj = { k, nested: { k } }; const { k: kk } = obj; trace.push(['sh_${i}', kk]); }`);
    } else if (kind === 4) {
      stmts.push(`let acc_${i} = 1000; acc_${i} = acc_${i} + ${randInt(rng, 1, 50)}; trace.push(['c_${i}', acc_${i}]);`);
    } else if (kind === 5) {
      stmts.push(`try { if (${rng() < 0.5 ? 'true' : 'false'}) throw new TypeError('e${i}'); trace.push(['ok_${i}', undefined]); } catch (err) { trace.push([err.name, err.message]); } finally { trace.push(['fin_${i}', typeof neverDeclared_${i}]); }`);
    } else if (kind === 6) {
      stmts.push(`outer_${i}: for (let k = 0; k < 3; k++) { switch (k) { case 1: { tick('cb_${i}', k); continue outer_${i}; } default: trace.push(['sw_${i}', k]); } }`);
    } else if (kind === 9) {
      stmts.push(`function sw_${i}(v) { let r = 0; let n = 2; while (n--); tick('w_${i}', n)\nr = r + v; return r; } trace.push(['sw9_${i}', sw_${i}(${i + 1})]);`);
    } else if (kind === 10) {
      stmts.push(`function lbl_${i}(a, b) { let out = 0; if (a) { out: if (b) out = 1; } else out = 2; out: for (let k = 0; k < 2; k++) { out += 1; break out; } return out; } trace.push(['l10_${i}', lbl_${i}(true, false), lbl_${i}(false, true)]);`);
    } else if (kind === 11) {
      stmts.push(`function obj_${i}(alpha, beta) { return { ...{ alpha, beta }, t: \`\${{ true: 1 }.true}\` }; } trace.push(['o11_${i}', obj_${i}(${i}, ${i + 2})]);`);
    } else if (kind === 7) {
      stmts.push(`const ok_${i} = true && !false && (undefined === void 0) && (/ab+c/.test('abbc')) && (10 / 2 === 5); trace.push(['b_${i}', ok_${i}]);`);
    } else {
      // Strict edge values: -0, +0, NaN, Infinity, -Infinity, undefined, BigInt
      stmts.push(`trace.push(['edge_${i}', -0, +0, 0 / 0, 1 / 0, -1 / 0, void 0, ${i}n]);`);
    }
  }
  stmts.push(`trace;`);
  return { seed, code: stmts.join('\n') + '\n' };
}

function runScriptInVm(code) {
  try {
    const val = vm.runInNewContext(code, {}, { timeout: 2000 });
    return { ok: true, value: canonicalizeValue(val) };
  } catch (err) {
    return { ok: false, errorName: err?.name || 'Error', errorMessage: err?.message || String(err) };
  }
}

export function checkMinifierCase(testCase) {
  const ref = runScriptInVm(testCase.code);
  const min = minify(testCase.code, {
    whitespace: true,
    syntax: true,
    identifiers: true,
  });
  const cand = runScriptInVm(min.code);
  if (!deepEqualStrict(ref, cand)) {
    return { passed: false, ref, cand, minifiedCode: min.code };
  }
  return { passed: true };
}

/* -------------------------------------------------------------------------
 * 3. Automatic Delta-Minimizers (ddmin for single-file AND multi-file bundler cases)
 * ------------------------------------------------------------------------- */
export async function deltaMinimizeLines(lines, isStillFailing) {
  let current = [...lines];
  let n = 2;
  while (current.length >= 2) {
    const chunkSize = Math.ceil(current.length / n);
    let reduced = false;
    for (let i = 0; i < current.length; i += chunkSize) {
      const candidate = [...current.slice(0, i), ...current.slice(i + chunkSize)];
      if (candidate.length === 0) continue;
      if (await isStillFailing(candidate)) {
        current = candidate;
        n = Math.max(n - 1, 2);
        reduced = true;
        break;
      }
    }
    if (!reduced) {
      if (n >= current.length) break;
      n = Math.min(current.length, n * 2);
    }
  }
  return current;
}

/**
 * Multi-file ddmin delta-minimizer for Bundler failures:
 * 1. Drops unnecessary non-entry files first.
 * 2. Minimizes lines within each remaining file.
 */
export async function deltaMinimizeBundlerCase(testCase, isStillFailing) {
  let files = { ...testCase.files };
  // Phase 1: Drop removable files (keep package.json and entry)
  for (const rel of Object.keys(files)) {
    if (rel === 'package.json' || rel === testCase.entry) continue;
    const candidate = { ...files };
    delete candidate[rel];
    if (await isStillFailing({ ...testCase, files: candidate })) {
      files = candidate;
    }
  }
  // Phase 2: Minimize lines inside each remaining source file
  for (const rel of Object.keys(files)) {
    if (rel === 'package.json') continue;
    const lines = files[rel].trimEnd().split('\n');
    const minimized = await deltaMinimizeLines(lines, async (candLines) => {
      const candidate = { ...files, [rel]: candLines.join('\n') + '\n' };
      return isStillFailing({ ...testCase, files: candidate });
    });
    files[rel] = minimized.join('\n') + '\n';
  }
  return { ...testCase, files };
}

/* -------------------------------------------------------------------------
 * CLI Runner
 * ------------------------------------------------------------------------- */
async function main() {
  const args = process.argv.slice(2);
  let bundlerCases = 25;
  let minifierCases = 40;
  let baseSeed = 1337;
  let timeoutMs = 5000;
  let isolateBundle = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--bundler-cases') bundlerCases = Number(args[++i]);
    else if (args[i] === '--minifier-cases') minifierCases = Number(args[++i]);
    else if (args[i] === '--seed') baseSeed = Number(args[++i]);
    else if (args[i] === '--timeout-ms') timeoutMs = Number(args[++i]);
    else if (args[i] === '--isolate-bundle') isolateBundle = true;
  }

  let failures = 0;

  for (let i = 0; i < bundlerCases; i++) {
    const tc = generateBundlerCase(baseSeed + i);
    const res = await checkBundlerCase(tc, { timeoutMs, isolateBundle });
    if (!res.passed) {
      failures++;
      const minCase = await deltaMinimizeBundlerCase(tc, async (cand) => {
        const c = await checkBundlerCase(cand, { timeoutMs, isolateBundle, minify: res.minify });
        return isSameFailure(res, c);
      });
      console.error(`[BUNDLER MISMATCH] seed=${tc.seed} minify=${res.minify} category=${classifyMismatch(res)}`);
      console.error('  ref :', JSON.stringify(res.ref));
      console.error('  cand:', JSON.stringify(res.cand));
      console.error('  minimized files:', JSON.stringify(minCase.files, null, 2));
      break;
    }
  }

  for (let i = 0; i < minifierCases; i++) {
    const tc = generateMinifierCase(baseSeed + 10000 + i);
    const res = checkMinifierCase(tc);
    if (!res.passed) {
      failures++;
      const minLines = await deltaMinimizeLines(tc.code.trimEnd().split('\n'), async (lines) => {
        const check = checkMinifierCase({ seed: tc.seed, code: lines.join('\n') + '\n' });
        return isSameFailure(res, check);
      });
      console.error(`[MINIFIER MISMATCH] seed=${tc.seed} category=${classifyMismatch(res)}`);
      console.error('  ref :', JSON.stringify(res.ref));
      console.error('  cand:', JSON.stringify(res.cand));
      console.error('  minimized reproducer:\n' + minLines.join('\n'));
      break;
    }
  }

  if (failures > 0) {
    process.exit(1);
  }
  console.log(`Differential verification PASSED: ${bundlerCases} bundler graphs (subprocess+timeout, unminified+minified) + ${minifierCases} minifier programs (seed=${baseSeed})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
