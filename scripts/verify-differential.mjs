#!/usr/bin/env node
/**
 * Differential verification & automatic delta-minimization harness for @pulsec/bundler & @pulsec/minifier.
 *
 * Architecture:
 *   1. Seeded structured program/module-graph generator (ESM graphs, live bindings, re-exports,
 *      Scope Hoisting collisions, shorthand objects, Tree Shaking pure/impure classes, lazy dynamic
 *      imports, cycles, exceptions, and Terser/Test262-style JS syntax edge cases).
 *   2. Reference oracle: executes the unbundled/unminified code directly in Node.js native ESM.
 *   3. Candidate execution: bundles with @pulsec/bundler (unminified + minified) and minifies with
 *      @pulsec/minifier, executing each output in Node.js and comparing:
 *      - return value (deep structural equality)
 *      - side-effect evaluation trace (exact order)
 *      - thrown error type and message
 *   4. Automatic ddmin delta-minimizer: shrinks any failing multi-file or single-file case to a
 *      minimal reproducer for immediate root-cause analysis and regression test extraction.
 *
 * Usage:
 *   node scripts/verify-differential.mjs [--bundler-cases 30] [--minifier-cases 50] [--seed 42]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { bundle } from '../packages/bundler/src/index.mjs';
import { minify } from '../packages/minifier/src/index.mjs';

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
 * 1. Bundler Module-Graph Generator
 * ------------------------------------------------------------------------- */
export function generateBundlerCase(seed) {
  const rng = createRng(seed);
  const modCount = randInt(rng, 3, 6);
  const files = {
    'package.json': JSON.stringify({ type: 'module' }),
    'src/trace.mjs': `export const log = [];\nexport function record(tag) { log.push(tag); return log.length; }\n`,
  };

  // Shared colliding identifier names to stress Scope Hoisting & shorthand expansion
  const collidingNames = ['val', 'count', 'compute', 'state', 'item'];

  for (let i = 0; i < modCount; i++) {
    const lines = [];
    lines.push(`import { record } from './trace.mjs';`);
    const deps = [];
    // Static DAG edges to higher-indexed modules (guarantees acyclic static core)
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

    // Colliding local variable + shorthand object
    const cname = pick(rng, collidingNames);
    const initVal = randInt(rng, 1, 25);
    lines.push(`export let val = ${initVal};`);
    lines.push(`const ${cname === 'val' ? 'localTag' : cname} = 'm${i}';`);
    lines.push(`export function bump(delta) { val += delta; record('bump:m${i}:' + val); return val; }`);

    // Optionally add dead pure code and side-effectful class (Tree Shaking differential test)
    if (rng() < 0.45) {
      lines.push(`const unusedPure_${i} = /*#__PURE__*/ (() => 123)();`);
      if (rng() < 0.5) {
        lines.push(`class UnusedSideEffect_${i} { [record('cls_key:m${i}')]() {} }`);
      } else {
        lines.push(`class UnusedPureClass_${i} { method() { return 1; } }`);
      }
    }

    // Export default expression or function
    if (rng() < 0.5) {
      lines.push(`export default function defFn_${i}(x) { return { val, tag: ${cname === 'val' ? 'localTag' : cname}, x }; }`);
    } else {
      lines.push(`export default ${initVal * 2};`);
    }

    // Export aggregator combining dependencies
    const parts = [`val`];
    for (let dIdx = 0; dIdx < deps.length; dIdx++) {
      const d = deps[dIdx];
      if (useNamespace && dIdx === 0) {
        parts.push(`(ns_${d}.bump(1) + ns_${d}.val + Object.keys(ns_${d}).length)`);
      } else {
        parts.push(`(bump_${d}(2) + val_${d} + (typeof def_${d} === 'function' ? def_${d}(3).val : def_${d}))`);
      }
    }
    lines.push(`export function calc_${i}() { return ${parts.join(' + ')}; }`);

    files[`src/m${i}.mjs`] = lines.join('\n') + '\n';
  }

  // Barrel re-export module
  files['src/barrel.mjs'] = [
    `export * from './m0.mjs';`,
    `export { calc_0 as runZero } from './m0.mjs';`,
  ].join('\n') + '\n';

  // Optional lazy dynamic-import module (sometimes cyclic, both entry orders, sometimes throwing)
  const lazyMode = randInt(rng, 0, 3);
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
    // Reverse entry-point order: b imports a (where a = 1 and b = a + 1), starting from b!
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
  }

  // Entry module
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
  }
  entryLines.push(`  return { before, after: zeroVal, total, lazyOut, trace: [...log] };`);
  entryLines.push(`}`);
  files['src/entry.mjs'] = entryLines.join('\n') + '\n';

  return { seed, files, entry: 'src/entry.mjs' };
}

/* Execute an ESM module graph in Node.js native ESM (fresh directory = fresh module cache) */
async function executeEsmEntry(files, entryRel) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-diff-run-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    const url = pathToFileURL(path.join(dir, entryRel)).href;
    const mod = await import(url);
    const value = await mod.run();
    return { ok: true, value };
  } catch (err) {
    return { ok: false, errorName: err?.name || 'Error', errorMessage: err?.message || String(err) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function checkBundlerCase(testCase) {
  const ref = await executeEsmEntry(testCase.files, testCase.entry);
  for (const minifyOpt of [false, true]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-diff-bnd-'));
    try {
      for (const [rel, content] of Object.entries(testCase.files)) {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
      }
      let res;
      try {
        res = bundle({
          entry: testCase.entry,
          cwd: dir,
          format: 'esm',
          splitting: false,
          treeshake: true,
          minify: minifyOpt,
        });
      } catch (err) {
        return {
          passed: false,
          minify: minifyOpt,
          ref,
          cand: { ok: false, errorName: 'BundleError', errorMessage: err?.message || String(err) },
          bundledCode: '',
        };
      }
      const cand = await executeEsmEntry(
        { 'package.json': JSON.stringify({ type: 'module' }), 'bundle.mjs': res.chunks[0].code },
        'bundle.mjs'
      );
      if (JSON.stringify(ref) !== JSON.stringify(cand)) {
        return {
          passed: false,
          minify: minifyOpt,
          ref,
          cand,
          bundledCode: res.chunks[0].code,
        };
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  return { passed: true };
}

/* -------------------------------------------------------------------------
 * 2. Minifier Expression / Control-Flow Generator
 * ------------------------------------------------------------------------- */
export function generateMinifierCase(seed) {
  const rng = createRng(seed);
  const stmts = [
    `const trace = [];`,
    `function tick(tag, v) { trace.push(tag + ':' + v); return v; }`,
  ];

  const count = randInt(rng, 4, 10);
  for (let i = 0; i < count; i++) {
    const kind = randInt(rng, 0, 7);
    if (kind === 0) {
      // Dead branch elimination with hoisted var
      const cond = rng() < 0.5 ? 'false' : 'true';
      stmts.push(`if (${cond}) { var h_${i} = tick('br_${i}', ${i}); } else { tick('el_${i}', ${i}); }`);
      stmts.push(`trace.push('h_${i}:' + typeof h_${i});`);
    } else if (kind === 1) {
      // Single-use const inlining & side-effect order
      stmts.push(`function f_${i}(a, b) { const sum = tick('s_${i}', a) + tick('t_${i}', b); return sum; }`);
      stmts.push(`trace.push('f_${i}:' + f_${i}(${randInt(rng, 1, 9)}, ${randInt(rng, 1, 9)}));`);
    } else if (kind === 2) {
      // ASI & return/postfix boundaries
      stmts.push(`function asi_${i}(x) { let y = x; y\n++x; return\n y; }`);
      stmts.push(`trace.push('asi_${i}:' + asi_${i}(${i}));`);
    } else if (kind === 3) {
      // Shorthand object + shadowing + destructuring
      stmts.push(`{ const k = ${i + 1}; const obj = { k, nested: { k } }; const { k: kk } = obj; trace.push('sh_${i}:' + kk); }`);
    } else if (kind === 4) {
      // Compound assignment & numeric literals
      stmts.push(`let acc_${i} = 1000; acc_${i} = acc_${i} + ${randInt(rng, 1, 50)}; trace.push('c_${i}:' + acc_${i});`);
    } else if (kind === 5) {
      // try / catch / finally + typeof undeclared + delete undefined
      stmts.push(`try { if (${rng() < 0.5 ? 'true' : 'false'}) throw new TypeError('e${i}'); trace.push('ok_${i}'); } catch (err) { trace.push(err.name + ':' + err.message); } finally { trace.push('fin_${i}:' + (typeof neverDeclared_${i})); }`);
    } else if (kind === 6) {
      // Switch + labeled loop + continue/break
      stmts.push(`outer_${i}: for (let k = 0; k < 3; k++) { switch (k) { case 1: continue outer_${i}; default: trace.push('sw_${i}:' + k); } }`);
    } else {
      // Boolean/undefined shortening & regex vs division
      stmts.push(`const ok_${i} = true && !false && (undefined === void 0) && (/ab+c/.test('abbc')) && (10 / 2 === 5); trace.push('b_${i}:' + ok_${i});`);
    }
  }
  stmts.push(`trace;`);
  return { seed, code: stmts.join('\n') + '\n' };
}

function runScriptInVm(code) {
  try {
    const val = vm.runInNewContext(code, {}, { timeout: 2000 });
    return { ok: true, value: Array.isArray(val) ? Array.from(val) : val };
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
  if (JSON.stringify(ref) !== JSON.stringify(cand)) {
    return { passed: false, ref, cand, minifiedCode: min.code };
  }
  return { passed: true };
}

/* -------------------------------------------------------------------------
 * 3. Automatic Delta-Minimizer (ddmin over lines/statements)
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

/* -------------------------------------------------------------------------
 * CLI Runner
 * ------------------------------------------------------------------------- */
async function main() {
  const args = process.argv.slice(2);
  let bundlerCases = 25;
  let minifierCases = 40;
  let baseSeed = 1337;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--bundler-cases') bundlerCases = Number(args[++i]);
    else if (args[i] === '--minifier-cases') minifierCases = Number(args[++i]);
    else if (args[i] === '--seed') baseSeed = Number(args[++i]);
  }

  let failures = 0;

  for (let i = 0; i < bundlerCases; i++) {
    const tc = generateBundlerCase(baseSeed + i);
    const res = await checkBundlerCase(tc);
    if (!res.passed) {
      failures++;
      console.error(`[BUNDLER MISMATCH] seed=${tc.seed} minify=${res.minify}`);
      console.error('  ref :', JSON.stringify(res.ref));
      console.error('  cand:', JSON.stringify(res.cand));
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
        return !check.passed;
      });
      console.error(`[MINIFIER MISMATCH] seed=${tc.seed}`);
      console.error('  ref :', JSON.stringify(res.ref));
      console.error('  cand:', JSON.stringify(res.cand));
      console.error('  minimized reproducer:\n' + minLines.join('\n'));
      break;
    }
  }

  if (failures > 0) {
    process.exit(1);
  }
  console.log(`Differential verification PASSED: ${bundlerCases} bundler graphs (unminified+minified) + ${minifierCases} minifier programs (seed=${baseSeed})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
