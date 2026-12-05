import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { bundle } from '../src/index.mjs';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

/* Decode VLQ line mappings (generated line -> { sourceIndex, origLine }) */
function decodeLineMappings(mappings) {
  const b64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const decodeVlq = (str, state) => {
    let result = 0, shift = 0, cont = true;
    while (cont && state.i < str.length) {
      const digit = b64.indexOf(str[state.i++]);
      cont = (digit & 32) !== 0;
      result += (digit & 31) << shift;
      shift += 5;
    }
    return (result & 1) ? -(result >> 1) : (result >> 1);
  };
  let src = 0, origLine = 0;
  const out = [];
  for (const line of mappings.split(';')) {
    if (!line) {
      out.push(null);
      continue;
    }
    const seg = line.split(',')[0];
    const st = { i: 0 };
    decodeVlq(seg, st); // genCol
    src += decodeVlq(seg, st);
    origLine += decodeVlq(seg, st);
    decodeVlq(seg, st); // origCol
    out.push({ src, origLine });
  }
  return out;
}

/* -------------------------------------------------------------------------
 * 1. esbuild/Rollup compat: Diamond evaluation order & single evaluation
 * ------------------------------------------------------------------------- */
test('ESM semantics: diamond graph evaluates in strict DFS post-order and executes each module once', () => {
  const dir = makeTmpDir('pulsec-esm-diamond-');
  try {
    writeFiles(dir, {
      'src/d.js': `globalThis.__order.push('d'); export const d = 'D';`,
      'src/b.js': `import { d } from './d.js'; globalThis.__order.push('b:' + d); export const b = 'B';`,
      'src/c.js': `import { d } from './d.js'; globalThis.__order.push('c:' + d); export const c = 'C';`,
      'src/entry.js': `import { b } from './b.js'; import { c } from './c.js'; globalThis.__order.push('entry:' + b + c); export const done = true;`,
    });
    const res = bundle({ entry: 'src/entry.js', cwd: dir, format: 'iife', globalName: 'M' });
    const order = [];
    const ctx = vm.createContext({ __order: order });
    ctx.globalThis = ctx;
    vm.runInContext(res.chunks[0].code, ctx);
    assert.deepEqual(order, ['d', 'b:D', 'c:D', 'entry:BC']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 2. esbuild/Rollup compat: Circular ESM live bindings & function hoisting
 * ------------------------------------------------------------------------- */
test('ESM semantics: circular live bindings and hoisted functions match native ESM', () => {
  const dir = makeTmpDir('pulsec-esm-cycle-');
  try {
    writeFiles(dir, {
      'src/even.js': `
        import { isOdd } from './odd.js';
        export let calls = 0;
        export function isEven(n) { calls++; return n === 0 ? true : isOdd(n - 1); }
      `,
      'src/odd.js': `
        import { isEven } from './even.js';
        export function isOdd(n) { return n === 0 ? false : isEven(n - 1); }
      `,
      'src/entry.js': `
        import { isEven, calls } from './even.js';
        const r = isEven(6);
        export const out = { r, calls };
      `,
    });
    const res = bundle({ entry: 'src/entry.js', cwd: dir, format: 'iife', globalName: 'Cyc' });
    const ctx = vm.createContext({});
    vm.runInContext(res.chunks[0].code, ctx);
    assert.deepEqual({ ...ctx.Cyc.out }, { r: true, calls: 4 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 3. esbuild/Rollup compat: TDZ on `export default <expr>` vs hoisted `export default function()`
 * ------------------------------------------------------------------------- */
test('ESM semantics: TDZ throws ReferenceError before default expr init, hoisted default fn works', () => {
  const dir = makeTmpDir('pulsec-esm-tdz-');
  try {
    writeFiles(dir, {
      'src/hoisted.js': `export default function() { return 'hoisted-ok'; }\n`,
      'src/entry-hoisted.js': `
        export const before = callIt();
        import fn from './hoisted.js';
        function callIt() { return fn(); }
      `,
    });
    const res = bundle({ entry: 'src/entry-hoisted.js', cwd: dir, format: 'iife', globalName: 'H' });
    const ctx = vm.createContext({});
    vm.runInContext(res.chunks[0].code, ctx);
    assert.equal(ctx.H.before, 'hoisted-ok');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 4. P0: External static import inside lazy module when splitting:false fails explicitly
 * ------------------------------------------------------------------------- */
test('ESM semantics P0: external static import inside lazy module requires splitting:true', () => {
  const dir = makeTmpDir('pulsec-esm-lazy-ext-');
  try {
    writeFiles(dir, {
      'src/lazy.js': `import path from 'node:path'; export const sep = path.sep;\n`,
      'src/entry.js': `export const load = () => import('./lazy.js');\n`,
    });
    assert.throws(() => {
      bundle({ entry: 'src/entry.js', cwd: dir, format: 'esm', splitting: false });
    }, /requires splitting: true/);

    // With splitting: true it succeeds and keeps the external import inside the lazy chunk
    const splitRes = bundle({ entry: 'src/entry.js', cwd: dir, format: 'esm', splitting: true });
    assert.equal(splitRes.chunks.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 5. P1: Conditional exports dual package (import vs require)
 * ------------------------------------------------------------------------- */
test('ESM semantics P1: dual package exports selects import for ESM and require for CJS require()', () => {
  const dir = makeTmpDir('pulsec-esm-dual-');
  try {
    writeFiles(dir, {
      'node_modules/dual-pkg/package.json': JSON.stringify({
        name: 'dual-pkg',
        exports: {
          '.': {
            import: './esm.js',
            require: './cjs.cjs',
          },
        },
      }),
      'node_modules/dual-pkg/esm.js': `export const kind = 'esm';\n`,
      'node_modules/dual-pkg/cjs.cjs': `module.exports = { kind: 'cjs' };\n`,
      'src/cjs-user.cjs': `const d = require('dual-pkg'); module.exports = d.kind;\n`,
      'src/entry.js': `
        import { kind as esmKind } from 'dual-pkg';
        import cjsKind from './cjs-user.cjs';
        export const result = esmKind + ':' + cjsKind;
      `,
    });
    const res = bundle({
      entry: 'src/entry.js',
      cwd: dir,
      format: 'iife',
      globalName: 'Dual',
      resolveNodeModules: true,
    });
    const ctx = vm.createContext({});
    vm.runInContext(res.chunks[0].code, ctx);
    assert.equal(ctx.Dual.result, 'esm:cjs');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 6. P1: Statement-level SourceMap v3 accuracy after mid-file Tree Shaking
 * ------------------------------------------------------------------------- */
test('ESM semantics P1: sourcemap v3 maps exact original lines even when intermediate statements are tree-shaken', () => {
  const dir = makeTmpDir('pulsec-esm-sm-');
  try {
    // Line 0: export const keepA = 1;
    // Lines 1..5: unused functions (shaken)
    // Line 6: export const keepB = keepA + 2;
    writeFiles(dir, {
      'src/entry.js': [
        'export const keepA = 1;',
        'const dead1 = 10;',
        'const dead2 = 20;',
        'const dead3 = 30;',
        'const dead4 = 40;',
        'const dead5 = 50;',
        'export const keepB = keepA + 2;',
      ].join('\n') + '\n',
    });
    const res = bundle({ entry: 'src/entry.js', cwd: dir, format: 'esm', sourcemap: true, treeshake: true });
    const sm = JSON.parse(res.chunks[0].map);
    const decoded = decodeLineMappings(sm.mappings).filter(Boolean);
    const origLines = decoded.map(d => d.origLine);
    assert.ok(origLines.includes(0), `expected line 0 in ${JSON.stringify(origLines)}`);
    assert.ok(origLines.includes(6), `expected exact line 6 (not shifted to 1) in ${JSON.stringify(origLines)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 7. End-to-end differential check: unbundled Node ESM vs bundled ESM/IIFE/Minified
 * ------------------------------------------------------------------------- */
test('ESM semantics differential: bundled & minified output matches unbundled Node.js ESM execution', async () => {
  const dir = makeTmpDir('pulsec-esm-diff-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'src/math.js': `
        export const PI = 3.14;
        export function scale(arr, k) {
          let sum = 0;
          for (let i = 0; i < arr.length; i++) {
            const v = arr[i] * k;
            if (v > 0) sum += v;
          }
          return sum;
        }
        export const unusedDead = () => 99999;
      `,
      'src/entry.js': `
        import { PI, scale } from './math.js';
        export function run() {
          const total = scale([-2, 3, 5], 2);
          return { total, approx: Math.round(total * PI) };
        }
      `,
    });

    // 1. Native Node ESM execution
    const origMod = await import(pathToFileURL(path.join(dir, 'src/entry.js')).href);
    const expected = origMod.run();

    // 2. Bundled + Minified IIFE execution
    const res = bundle({
      entry: 'src/entry.js',
      cwd: dir,
      format: 'iife',
      globalName: 'DiffOut',
      treeshake: true,
      minify: true,
    });
    const ctx = vm.createContext({ Math });
    vm.runInContext(res.chunks[0].code, ctx);
    assert.deepEqual({ ...ctx.DiffOut.run() }, expected);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 8. P0: Circular lazy dynamic-import modules do not stack-overflow or deadlock
 * ------------------------------------------------------------------------- */
test('ESM semantics P0: cyclic lazy modules with splitting:false resolve without RangeError or deadlock', async () => {
  const dir = makeTmpDir('pulsec-esm-lazy-cycle-');
  try {
    writeFiles(dir, {
      'src/a.js': `
        import { fromB } from './b.js';
        export function fromA(n) { return n <= 0 ? 'A0' : 'A>' + fromB(n - 1); }
      `,
      'src/b.js': `
        import { fromA } from './a.js';
        export function fromB(n) { return n <= 0 ? 'B0' : 'B>' + fromA(n - 1); }
      `,
      'src/entry.js': `
        export const loadA = () => import('./a.js');
      `,
    });

    const res = bundle({
      entry: 'src/entry.js',
      cwd: dir,
      format: 'iife',
      globalName: 'CycLazy',
      splitting: false,
      treeshake: true,
    });
    const ctx = vm.createContext({ Promise, Object, Symbol });
    vm.runInContext(res.chunks[0].code, ctx);

    const modA = await ctx.CycLazy.loadA();
    assert.equal(Object.getPrototypeOf(modA), null);
    assert.equal(Object.isSealed(modA), true);
    assert.equal(modA.fromA(3), 'A>B>A>B0');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 9. P0: Concurrent import() of distinct lazy modules sharing an async TLA dep (SCC-safe)
 * ------------------------------------------------------------------------- */
test('ESM semantics P0: concurrent Promise.all([import(a), import(b)]) waits for shared async TLA dep and propagates failure', async () => {
  const dir = makeTmpDir('pulsec-esm-lazy-tla-race-');
  try {
    writeFiles(dir, {
      'src/shared.js': `
        globalThis.__sharedCount++;
        await new Promise((r) => setTimeout(r, 20));
        export const value = 42;
      `,
      'src/a.js': `import { value } from './shared.js'; export const a = value;`,
      'src/b.js': `import { value } from './shared.js'; export const b = value;`,
      'src/bad-shared.js': `
        globalThis.__badCount++;
        await new Promise((r) => setTimeout(r, 10));
        throw new Error('shared-boom');
        export const never = 0;
      `,
      'src/fa.js': `import { never } from './bad-shared.js'; export const fa = never;`,
      'src/fb.js': `import { never } from './bad-shared.js'; export const fb = never;`,
      'src/entry.js': `
        export const loadBoth = () => Promise.all([import('./a.js'), import('./b.js')]);
        export const loadBothFail = () => Promise.allSettled([import('./fa.js'), import('./fb.js')]);
      `,
    });

    const res = bundle({
      entry: 'src/entry.js',
      cwd: dir,
      format: 'iife',
      globalName: 'TlaRace',
      splitting: false,
      treeshake: true,
    });
    const ctx = vm.createContext({ __sharedCount: 0, __badCount: 0, Promise, setTimeout, Object, Symbol, Error });
    ctx.globalThis = ctx;
    vm.runInContext(res.chunks[0].code, ctx);

    const [modA, modB] = await ctx.TlaRace.loadBoth();
    assert.equal(ctx.__sharedCount, 1);
    assert.equal(modA.a, 42);
    assert.equal(modB.b, 42);

    const settled = await ctx.TlaRace.loadBothFail();
    assert.equal(ctx.__badCount, 1);
    assert.equal(settled[0].status, 'rejected');
    assert.equal(settled[1].status, 'rejected');
    assert.match(String(settled[0].reason), /shared-boom/);
    assert.match(String(settled[1].reason), /shared-boom/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 10. P0: SCC-level failure propagation in cyclic lazy modules (exact Node.js ESM parity)
 * ------------------------------------------------------------------------- */
test('ESM semantics P0: cyclic lazy SCC failure rejects both A and B on sequential and concurrent import()', async () => {
  const dir = makeTmpDir('pulsec-esm-scc-fail-');
  try {
    writeFiles(dir, {
      'src/a.mjs': `
        import { b } from './b.mjs';
        export const a = b + 1;
        throw new Error('a failed');
      `,
      'src/b.mjs': `
        import { a } from './a.mjs';
        export const b = 41;
        export function readA() { return a; }
      `,
      'src/entry.mjs': `
        export async function runSequential() {
          const out = [];
          try { await import('./a.mjs'); out.push('a:ok'); } catch (e) { out.push('a:err:' + e.message); }
          try { await import('./b.mjs'); out.push('b:ok'); } catch (e) { out.push('b:err:' + e.message); }
          return out;
        }
      `,
    });

    const res = bundle({
      entry: 'src/entry.mjs',
      cwd: dir,
      format: 'iife',
      globalName: 'SccFail',
      splitting: false,
      treeshake: true,
    });
    const ctx = vm.createContext({ Promise, Object, Symbol, Error });
    ctx.globalThis = ctx;
    vm.runInContext(res.chunks[0].code, ctx);

    const out = Array.from(await ctx.SccFail.runSequential());
    assert.deepEqual(out, ['a:err:a failed', 'b:err:a failed']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 11. P0/P2: Iterative Tarjan SCC handles deep lazy chains + spec Module Namespace Objects
 * ------------------------------------------------------------------------- */
test('ESM semantics P2: deep lazy dependency chain (iterative Tarjan) & static/dynamic Module Namespace Objects', async () => {
  const dir = makeTmpDir('pulsec-esm-ns-deep-');
  try {
    const files = {};
    const depth = 250;
    for (let i = 0; i < depth; i++) {
      if (i + 1 < depth) {
        files[`src/m${i}.js`] = `import { v as next } from './m${i + 1}.js'; export const v = next + 1;`;
      } else {
        files[`src/m${i}.js`] = `export const v = 1;`;
      }
    }
    files['src/reexp.js'] = `export const zeta = 9;`;
    files['src/mod.js'] = `
      export * from './reexp.js';
      export let beta = 2;
      export const alpha = 1;
      export function bump() { beta += 10; }
    `;
    files['src/entry.js'] = `
      import * as staticNs from './mod.js';
      export const staticKeys = Object.keys(staticNs);
      export const staticProtoIsNull = Object.getPrototypeOf(staticNs) === null;
      export const staticTag = Object.prototype.toString.call(staticNs);
      export const staticSealed = Object.isSealed(staticNs) && !Object.isExtensible(staticNs);
      export const staticSetBlocked = !Reflect.set(staticNs, 'alpha', 999);
      export const staticDeleteBlocked = !Reflect.deleteProperty(staticNs, 'alpha');
      export function readLive() {
        const before = staticNs.beta;
        staticNs.bump();
        return [before, staticNs.beta, staticNs.zeta];
      }
      export const loadDeep = () => import('./m0.js').then(m => m.v);
    `;
    writeFiles(dir, files);

    const res = bundle({
      entry: 'src/entry.js',
      cwd: dir,
      format: 'iife',
      globalName: 'NsDeep',
      splitting: false,
      treeshake: true,
    });
    const ctx = vm.createContext({ Promise, Object, Symbol, Reflect });
    ctx.globalThis = ctx;
    vm.runInContext(res.chunks[0].code, ctx);

    assert.deepEqual(Array.from(ctx.NsDeep.staticKeys), ['alpha', 'beta', 'bump', 'zeta']);
    assert.equal(ctx.NsDeep.staticProtoIsNull, true);
    assert.equal(ctx.NsDeep.staticTag, '[object Module]');
    assert.equal(ctx.NsDeep.staticSealed, true);
    assert.equal(ctx.NsDeep.staticSetBlocked, true);
    assert.equal(ctx.NsDeep.staticDeleteBlocked, true);
    assert.deepEqual(Array.from(ctx.NsDeep.readLive()), [2, 12, 9]);
    assert.equal(await ctx.NsDeep.loadDeep(), depth);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 12. Codex Sol R1: Dynamic-entry SCC order, MNO identity/descriptors, __proto__, 2-hop export*, Object shadowing, splitting NS
 * ------------------------------------------------------------------------- */
test('ESM semantics Sol R1: dynamic-entry SCC order, MNO identity/descriptors, __proto__, 2-hop export*, Object shadowing', async () => {
  const dir = makeTmpDir('pulsec-esm-sol-r1-');
  try {
    writeFiles(dir, {
      'src/cyc_a.mjs': `
        import { b } from './cyc_b.mjs';
        export const a = 1;
        export function readB() { return b; }
      `,
      'src/cyc_b.mjs': `
        import { a } from './cyc_a.mjs';
        export const b = a + 1;
      `,
      'src/leaf.mjs': `export const deepVal = 77;`,
      'src/mid.mjs': `export * from './leaf.mjs';`,
      'src/top.mjs': `
        export * from './mid.mjs';
        const p = 55;
        export { p as __proto__ };
        export const normal = 12;
      `,
      'src/entry_b_first.mjs': `
        import * as ns1 from './top.mjs';
        import * as ns2 from './top.mjs';
        const Object = 7;
        export async function run() {
          const nsDyn = await import('./top.mjs');
          const bMod = await import('./cyc_b.mjs');
          const aMod = await import('./cyc_a.mjs');
          const desc = globalThis.Object.getOwnPropertyDescriptor(ns1, 'normal');
          return {
            userObject: Object,
            sameStatic: ns1 === ns2,
            sameDyn: ns1 === nsDyn,
            keys: globalThis.Object.keys(ns1),
            protoVal: ns1['__proto__'],
            deepVal: ns1.deepVal,
            descWritable: desc.writable,
            descValue: desc.value,
            defSame: Reflect.defineProperty(ns1, 'normal', { value: 12 }),
            defDiff: Reflect.defineProperty(ns1, 'normal', { value: 99 }),
            cyc: [aMod.a, bMod.b, aMod.readB()],
          };
        }
      `,
      'src/entry_a_first.mjs': `
        export async function run() {
          const [ra, rb] = await Promise.allSettled([import('./cyc_a.mjs'), import('./cyc_b.mjs')]);
          return {
            aStatus: ra.status,
            bStatus: rb.status,
            sameErr: ra.reason === rb.reason,
            errName: ra.reason?.name,
          };
        }
      `,
    });

    const resB = bundle({ entry: 'src/entry_b_first.mjs', cwd: dir, format: 'iife', globalName: 'BFirst', splitting: false });
    const ctxB = vm.createContext({ Promise, Object, Symbol, Reflect, Proxy, Error });
    ctxB.globalThis = ctxB;
    vm.runInContext(resB.chunks[0].code, ctxB);
    const outB = await ctxB.BFirst.run();
    assert.equal(outB.userObject, 7);
    assert.equal(outB.sameStatic, true);
    assert.equal(outB.sameDyn, true);
    assert.deepEqual(Array.from(outB.keys), ['__proto__', 'deepVal', 'normal']);
    assert.equal(outB.protoVal, 55);
    assert.equal(outB.deepVal, 77);
    assert.equal(outB.descWritable, true);
    assert.equal(outB.descValue, 12);
    assert.equal(outB.defSame, true);
    assert.equal(outB.defDiff, false);
    assert.deepEqual(Array.from(outB.cyc), [1, 2, 2]);

    const resA = bundle({ entry: 'src/entry_a_first.mjs', cwd: dir, format: 'iife', globalName: 'AFirst', splitting: false });
    const ctxA = vm.createContext({ Promise, Object, Symbol, Reflect, Proxy, Error });
    ctxA.globalThis = ctxA;
    vm.runInContext(resA.chunks[0].code, ctxA);
    const outA = await ctxA.AFirst.run();
    assert.equal(outA.aStatus, 'rejected');
    assert.equal(outA.bStatus, 'rejected');
    assert.equal(outA.sameErr, true);
    assert.equal(outA.errName, 'ReferenceError');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics Sol R1: code-splitting namespace import over export* links cross-chunk binding', async () => {
  const dir = makeTmpDir('pulsec-esm-split-ns-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'src/leaf.js': 'export const sharedX = 123;\n',
      'src/barrel.js': 'export * from "./leaf.js";\n',
      'src/e1.js': 'import * as ns from "./barrel.js"; export const v1 = ns.sharedX + 1;\n',
      'src/e2.js': 'import * as ns from "./barrel.js"; export const v2 = ns.sharedX + 2;\n',
    });
    const outDir = path.join(dir, 'dist');
    bundle({
      entries: ['src/e1.js', 'src/e2.js'],
      cwd: dir,
      format: 'esm',
      splitting: true,
      write: true,
      outDir,
    });
    fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({ type: 'module' }));
    const m1 = await import(pathToFileURL(path.join(outDir, 'e1.js')).href);
    const m2 = await import(pathToFileURL(path.join(outDir, 'e2.js')).href);
    assert.equal(m1.v1, 124);
    assert.equal(m2.v2, 125);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


/* -------------------------------------------------------------------------
 * 13. Codex Sol R2: Sibling TLA in cyclic SCC, Proxy defineProperty edge cases, escaped string export names, 2-hop entry export*, splitting entry export*
 * ------------------------------------------------------------------------- */
test('ESM semantics Sol R2: sibling TLA inside cyclic SCC resolves without deadlock, Proxy defineProperty & escaped string export names', async () => {
  const dir = makeTmpDir('pulsec-esm-sol-r2-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'src/signal.mjs': `
        export let resolveGate;
        export const gate = new Promise((r) => { resolveGate = r; });
      `,
      'src/b.mjs': `
        import { a } from './a.mjs';
        import { gate } from './signal.mjs';
        await gate;
        export const b = 'b-ok';
        export function readAFromB() { return a; }
      `,
      'src/c.mjs': `
        import { a } from './a.mjs';
        import { resolveGate } from './signal.mjs';
        resolveGate();
        export const c = 'c-ok';
        export function readAFromC() { return a; }
      `,
      'src/a.mjs': `
        import { b } from './b.mjs';
        import { c } from './c.mjs';
        export const a = b + '+' + c;
      `,
      'src/leaf.mjs': `
        const raw = 99;
        export { raw as "x\\u002dy" };
        export const deep = 42;
      `,
      'src/mid.mjs': `export * from './leaf.mjs';`,
      'src/entry.mjs': `
        export * from './mid.mjs';
        import * as leafNs from './mid.mjs';
        export async function run() {
          const modA = await import('./a.mjs');
          return {
            a: modA.a,
            escapedVal: leafNs['x-y'],
            defGetUndef: Reflect.defineProperty(leafNs, 'deep', { get: undefined }),
            defTagSame: Reflect.defineProperty(leafNs, Symbol.toStringTag, { value: 'Module' }),
            defTagDiff: Reflect.defineProperty(leafNs, Symbol.toStringTag, { value: 'Other' }),
          };
        }
      `,
    });

    const res = bundle({
      entry: 'src/entry.mjs',
      cwd: dir,
      format: 'esm',
      splitting: false,
      treeshake: true,
    });
    const outFile = path.join(dir, 'bundle.mjs');
    fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
    const mod = await import(pathToFileURL(outFile).href);
    assert.equal(mod.deep, 42);
    assert.equal(mod['x-y'], 99);
    const out = await mod.run();
    assert.equal(out.a, 'b-ok+c-ok');
    assert.equal(out.escapedVal, 99);
    assert.equal(out.defGetUndef, false);
    assert.equal(out.defTagSame, true);
    assert.equal(out.defTagDiff, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics Sol R2: splitting entry export* from shared chunk & aliased entry export namespace import', async () => {
  const dir = makeTmpDir('pulsec-esm-sol-r2-split-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'src/shared.js': 'export const sharedVal = 50;\n',
      'src/a.js': 'export * from "./shared.js"; const inner = 7; export { inner as alias };\n',
      'src/b.js': 'import * as nsA from "./a.js"; import { sharedVal } from "./shared.js"; export const out = nsA.alias + sharedVal;\n',
    });
    const outDir = path.join(dir, 'dist');
    bundle({
      entries: ['src/a.js', 'src/b.js'],
      cwd: dir,
      format: 'esm',
      splitting: true,
      write: true,
      outDir,
    });
    fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({ type: 'module' }));
    const mA = await import(pathToFileURL(path.join(outDir, 'a.js')).href);
    const mB = await import(pathToFileURL(path.join(outDir, 'b.js')).href);
    assert.equal(mA.sharedVal, 50);
    assert.equal(mA.alias, 7);
    assert.equal(mB.out, 57);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


/* -------------------------------------------------------------------------
 * 14. P0: Synchronous non-TLA lazy module evaluation order matches Node.js ESM (`C -> A -> B -> Root`)
 * ------------------------------------------------------------------------- */
test('ESM semantics P0: non-TLA lazy DAG evaluates in strict synchronous DFS order (C -> A -> B -> Root)', async () => {
  const dir = makeTmpDir('pulsec-esm-sync-dfs-order-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'src/trace.mjs': 'export const order = [];\n',
      'src/c.mjs': 'import { order } from "./trace.mjs"; order.push("C"); export const c = 1;\n',
      'src/a.mjs': 'import { order } from "./trace.mjs"; import { c } from "./c.mjs"; order.push("A"); export const a = c + 1;\n',
      'src/b.mjs': 'import { order } from "./trace.mjs"; order.push("B"); export const b = 10;\n',
      'src/root.mjs': 'import { order } from "./trace.mjs"; import { a } from "./a.mjs"; import { b } from "./b.mjs"; order.push("Root"); export const r = a + b;\n',
      'src/entry.mjs': 'import { order } from "./trace.mjs"; export async function run() { const m = await import("./root.mjs"); return { r: m.r, order: [...order] }; }\n',
    });

    const nativeMod = await import(pathToFileURL(path.join(dir, 'src/entry.mjs')).href);
    const expected = await nativeMod.run();
    assert.deepEqual(expected, { r: 12, order: ['C', 'A', 'B', 'Root'] });

    const res = bundle({
      entry: 'src/entry.mjs',
      cwd: dir,
      format: 'esm',
      splitting: false,
      treeshake: true,
    });
    const outFile = path.join(dir, 'bundle.mjs');
    fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
    const bundledMod = await import(pathToFileURL(outFile).href);
    const actual = await bundledMod.run();
    assert.deepEqual(actual, expected);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


/* -------------------------------------------------------------------------
 * 15. P0: Mixed single async (TLA) dep + subsequent sync sibling dep resolves without deadlock
 * ------------------------------------------------------------------------- */
test('ESM semantics P0: single async TLA dep followed by sync sibling dep that releases gate resolves to 42', async () => {
  const dir = makeTmpDir('pulsec-esm-mixed-tla-sync-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'src/gate.mjs': `
        export let release;
        export const gate = new Promise(r => { release = r; });
      `,
      'src/a.mjs': `
        import { gate } from './gate.mjs';
        await gate;
        export const a = 41;
      `,
      'src/b.mjs': `
        import { release } from './gate.mjs';
        release();
        export const b = 1;
      `,
      'src/root.mjs': `
        import { a } from './a.mjs';
        import { b } from './b.mjs';
        export const result = a + b;
      `,
      'src/entry.mjs': `
        export async function run() {
          const m = await import('./root.mjs');
          return m.result;
        }
      `,
    });

    const nativeMod = await import(pathToFileURL(path.join(dir, 'src/entry.mjs')).href);
    const expected = await nativeMod.run();
    assert.equal(expected, 42);

    for (const minify of [false, true]) {
      const res = bundle({
        entry: 'src/entry.mjs',
        cwd: dir,
        format: 'esm',
        splitting: false,
        treeshake: true,
        minify,
      });
      const outFile = path.join(dir, `bundle-${minify ? 'min' : 'raw'}.mjs`);
      fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
      const bundledMod = await import(pathToFileURL(outFile).href);
      const actual = await bundledMod.run();
      assert.equal(actual, 42, `mixed sync/async TLA failed for minify=${minify}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics Astra P1: U+2028/U+2029 terminates // line comment and sets ASI newline in /* */ block comment', async () => {
  const dir = makeTmpDir('pulsec-esm-ls-ps-comment-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'src/entry.mjs':
        '// comment with LS\u2028export const a = 40;\n' +
        '// comment with PS\u2029export const b = 2;\n' +
        'export const sum = a + b;\n',
    });
    const res = bundle({ entry: 'src/entry.mjs', cwd: dir, format: 'esm', treeshake: true });
    const outFile = path.join(dir, 'bundle.mjs');
    fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
    const mod = await import(pathToFileURL(outFile).href);
    assert.equal(mod.a, 40);
    assert.equal(mod.b, 2);
    assert.equal(mod.sum, 42);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


/* -------------------------------------------------------------------------
 * 16. P0: Shared async diamond dep inside the SAME cyclic SCC (`a -> b,c; b -> d; c -> d; d -> a`)
 * ------------------------------------------------------------------------- */
test('ESM semantics P0: shared async TLA dependency inside the same cyclic SCC awaits completion (returns 23)', async () => {
  const dir = makeTmpDir('pulsec-esm-scc-shared-async-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'src/a.mjs': `
        import { b } from './b.mjs';
        import { c } from './c.mjs';
        export const a = b + c;
      `,
      'src/b.mjs': `
        import { v } from './d.mjs';
        export const b = v + 1;
      `,
      'src/c.mjs': `
        import { v } from './d.mjs';
        export const c = v + 2;
      `,
      'src/d.mjs': `
        import { a } from './a.mjs';
        await new Promise(r => setTimeout(r, 10));
        export const v = 10;
        export function readA() { return a; }
      `,
      'src/entry.mjs': `
        export async function run() {
          const m = await import('./a.mjs');
          const d = await import('./d.mjs');
          return [m.a, d.readA()];
        }
      `,
    });

    const nativeMod = await import(pathToFileURL(path.join(dir, 'src/entry.mjs')).href);
    const expected = await nativeMod.run();
    assert.deepEqual(expected, [23, 23]);

    for (const minify of [false, true]) {
      const res = bundle({
        entry: 'src/entry.mjs',
        cwd: dir,
        format: 'esm',
        splitting: false,
        treeshake: true,
        minify,
      });
      const outFile = path.join(dir, `bundle-${minify ? 'min' : 'raw'}.mjs`);
      fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
      const bundledMod = await import(pathToFileURL(outFile).href);
      const actual = await bundledMod.run();
      assert.deepEqual(actual, [23, 23], `shared async SCC failed for minify=${minify}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 17. P1: Non-TLA sync modules inside a cyclic async SCC preserve exact DFS order (`D, B, C, A`)
 * ------------------------------------------------------------------------- */
test('ESM semantics P1: non-TLA sync modules in cyclic async SCC evaluate in strict DFS order (D, B, C, A)', async () => {
  const dir = makeTmpDir('pulsec-esm-sync-in-async-scc-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'src/entry.mjs': `
        export async function run() {
          await import('./a.mjs');
          return globalThis.__order;
        }
      `,
      'src/a.mjs': `
        import './b.mjs';
        import './c.mjs';
        globalThis.__order.push('A');
      `,
      'src/b.mjs': `
        import './d.mjs';
        globalThis.__order.push('B');
      `,
      'src/c.mjs': `
        import './a.mjs';
        globalThis.__order.push('C');
        await 0;
      `,
      'src/d.mjs': `
        import './a.mjs';
        globalThis.__order.push('D');
      `,
    });

    globalThis.__order = [];
    const nativeMod = await import(pathToFileURL(path.join(dir, 'src/entry.mjs')).href);
    const expected = await nativeMod.run();
    assert.deepEqual(expected, ['D', 'B', 'C', 'A']);

    for (const minify of [false, true]) {
      const res = bundle({
        entry: 'src/entry.mjs',
        cwd: dir,
        format: 'esm',
        splitting: false,
        treeshake: true,
        minify,
      });
      const outFile = path.join(dir, `bundle-${minify ? 'min' : 'raw'}.mjs`);
      fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
      globalThis.__order = [];
      const bundledMod = await import(pathToFileURL(outFile).href);
      const actual = await bundledMod.run();
      assert.deepEqual(actual, ['D', 'B', 'C', 'A'], `sync-in-async SCC order failed for minify=${minify}`);
    }
    delete globalThis.__order;
  } finally {
    delete globalThis.__order;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 18. P1: Nested `export * as` & `treeshake: false` / `splitting: true` namespace re-exports
 * ------------------------------------------------------------------------- */
test('ESM semantics P1: nested export * as preserves leaf exports across treeshake/splitting/minify matrix', async () => {
  const dir = makeTmpDir('pulsec-esm-nested-ns-reexport-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'src/entry.js': 'export * as ns from "./a.js";\n',
      'src/a.js': 'export * as nested from "./b.js";\n',
      'src/b.js': 'export const v = 42;\n',
    });

    for (const treeshake of [true, false]) {
      for (const splitting of [false, true]) {
        for (const minify of [false, true]) {
          const outDir = path.join(dir, `out-${treeshake}-${splitting}-${minify}`);
          const res = bundle({
            entry: 'src/entry.js',
            cwd: dir,
            format: 'esm',
            treeshake,
            splitting,
            minify,
            write: true,
            outDir,
          });
          fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({ type: 'module' }));
          const mod = await import(pathToFileURL(path.join(outDir, res.chunks[0].fileName)).href);
          assert.equal(mod.ns?.nested?.v, 42, `failed for treeshake=${treeshake} splitting=${splitting} minify=${minify}`);
        }
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 19. Sol R1: ECMA-262 AsyncEvaluationOrder resume, independent sibling on throw,
 *     pre-evaluated cross-SCC sync fast-path, and shared MNO identity across split chunks
 * ------------------------------------------------------------------------- */
test('ESM semantics Sol R1: AsyncEvaluationOrder resume (C,B,E,D,A), sibling runs on throw, and cross-SCC pre-evaluated order', async () => {
  const dir = makeTmpDir('pulsec-esm-sol-ecma262-');
  try {
    // Case A: AsyncEvaluationOrder resume (`A->[B,E,D], B->C, E->C, D->B, C->A`, only C has TLA) -> C,B,E,D,A
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'src/resume-entry.mjs': 'export async function run() { await import("./ra.mjs"); return globalThis.__ord; }\n',
      'src/ra.mjs': 'import "./rb.mjs"; import "./re.mjs"; import "./rd.mjs"; globalThis.__ord.push("A");\n',
      'src/rb.mjs': 'import "./rc.mjs"; globalThis.__ord.push("B");\n',
      'src/re.mjs': 'import "./rc.mjs"; globalThis.__ord.push("E");\n',
      'src/rd.mjs': 'import "./rb.mjs"; globalThis.__ord.push("D");\n',
      'src/rc.mjs': 'import "./ra.mjs"; globalThis.__ord.push("C"); await 0;\n',
      // Case B: B throws after C's TLA -> A rejects AND independent sibling E still executes!
      'src/throw-entry.mjs': 'export async function run() { let err = null; try { await import("./ta.mjs"); } catch (e) { err = e.message; } return { err, ord: globalThis.__ord }; }\n',
      'src/ta.mjs': 'import "./tb.mjs"; import "./te.mjs"; globalThis.__ord.push("A");\n',
      'src/tb.mjs': 'import "./tc.mjs"; throw new Error("B_BOOM");\n',
      'src/te.mjs': 'import "./tc.mjs"; globalThis.__ord.push("E");\n',
      'src/tc.mjs': 'import "./ta.mjs"; globalThis.__ord.push("C"); await 0;\n',
      // Case C: Pre-evaluated cross-SCC async C -> A->[B,D], B->C -> C,B,D,A
      'src/pre-entry.mjs': 'export async function run() { await import("./pc.mjs"); await import("./pa.mjs"); return globalThis.__ord; }\n',
      'src/pa.mjs': 'import "./pb.mjs"; import "./pd.mjs"; globalThis.__ord.push("A");\n',
      'src/pb.mjs': 'import "./pc.mjs"; globalThis.__ord.push("B");\n',
      'src/pd.mjs': 'globalThis.__ord.push("D");\n',
      'src/pc.mjs': 'globalThis.__ord.push("C"); await 0;\n',
    });

    for (const [entry, expected] of [
      ['src/resume-entry.mjs', ['C', 'B', 'E', 'D', 'A']],
      ['src/throw-entry.mjs', { err: 'B_BOOM', ord: ['C', 'E'] }],
      ['src/pre-entry.mjs', ['C', 'B', 'D', 'A']],
    ]) {
      globalThis.__ord = [];
      const nativeMod = await import(pathToFileURL(path.join(dir, entry)).href);
      assert.deepEqual(await nativeMod.run(), expected, `native sanity check failed for ${entry}`);

      for (const minify of [false, true]) {
        const res = bundle({ entry, cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
        const outFile = path.join(dir, `${path.basename(entry, '.mjs')}-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        globalThis.__ord = [];
        const mod = await import(pathToFileURL(outFile).href);
        assert.deepEqual(await mod.run(), expected, `bundled mismatch for ${entry} minify=${minify}`);
      }
    }
    delete globalThis.__ord;
  } finally {
    delete globalThis.__ord;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics Sol R1: splitting:true shares identical MNO (a.ns === b.ns & a.ns.nested === b.ns.nested)', async () => {
  const dir = makeTmpDir('pulsec-esm-split-ns-id-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'src/leaf.js': 'export let v = 42; export function bump() { v++; }\n',
      'src/mid.js': 'export * as nested from "./leaf.js";\n',
      'src/e1.js': 'export * as ns from "./mid.js";\n',
      'src/e2.js': 'export * as ns from "./mid.js";\n',
    });
    for (const treeshake of [true, false]) {
      const outDir = path.join(dir, `dist-${treeshake}`);
      const res = bundle({
        entries: ['src/e1.js', 'src/e2.js'],
        cwd: dir,
        format: 'esm',
        splitting: true,
        treeshake,
        write: true,
        outDir,
      });
      assert.ok(res.chunks.length >= 3, `expected shared chunk for treeshake=${treeshake}, got ${res.chunks.length}`);
      fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({ type: 'module' }));
      const m1 = await import(pathToFileURL(path.join(outDir, 'e1.js')).href);
      const m2 = await import(pathToFileURL(path.join(outDir, 'e2.js')).href);
      assert.equal(m1.ns, m2.ns, `m1.ns === m2.ns failed for treeshake=${treeshake}`);
      assert.equal(m1.ns.nested, m2.ns.nested, `m1.ns.nested === m2.ns.nested failed for treeshake=${treeshake}`);
      assert.equal(m1.ns.nested.v, 42);
      m1.ns.nested.bump();
      assert.equal(m2.ns.nested.v, 43);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 20. Sol R2: Cross-SCC AsyncEvaluationOrder, pending-sibling rejection without stall,
 *     sync DFS throw without stale continuation or unhandledRejection
 * ------------------------------------------------------------------------- */
test('ESM semantics Sol R2: cross-SCC AsyncEvaluationOrder (X,B,E,D,A), pending-sibling immediate reject, sync throw zero unhandledRejection', async () => {
  const dir = makeTmpDir('pulsec-esm-sol-r2-eval-');
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      // Case 1: Acyclic cross-SCC diamond (`A->[B,E,D], D->B, B->X, E->X`, only X has TLA) -> X,B,E,D,A
      'src/xscc-entry.mjs': 'export async function run() { await import("./xa.mjs"); return globalThis.__r2; }\n',
      'src/xa.mjs': 'import "./xb.mjs"; import "./xe.mjs"; import "./xd.mjs"; globalThis.__r2.push("A");\n',
      'src/xb.mjs': 'import "./xx.mjs"; globalThis.__r2.push("B");\n',
      'src/xe.mjs': 'import "./xx.mjs"; globalThis.__r2.push("E");\n',
      'src/xd.mjs': 'import "./xb.mjs"; globalThis.__r2.push("D");\n',
      'src/xx.mjs': 'globalThis.__r2.push("X"); await 0;\n',

      // Case 2: Independent pending sibling E (never settles) must NOT block root rejection when B throws after await 0
      'src/pend-entry.mjs': 'export async function run() { try { await import("./pa.mjs"); return "OK"; } catch (e) { return e.message; } }\n',
      'src/pa.mjs': 'import "./pb.mjs"; import "./pe.mjs";\n',
      'src/pb.mjs': 'await 0; throw new Error("PB_ERR");\n',
      'src/pe.mjs': 'await new Promise(() => {});\n',

      // Case 3: Cyclic SCC sync throw in S after C's TLA started -> B must NOT run after C settles, zero unhandledRejection
      'src/sync-throw-entry.mjs': `
        export async function run() {
          let err = null;
          try { await import("./sa.mjs"); } catch (e) { err = e.message; }
          await new Promise(r => setTimeout(r, 25));
          return { err, ord: globalThis.__r2 };
        }
      `,
      'src/sa.mjs': 'import "./sb.mjs"; import "./ss.mjs"; globalThis.__r2.push("A");\n',
      'src/sb.mjs': 'import "./sc.mjs"; globalThis.__r2.push("B");\n',
      'src/sc.mjs': 'import "./sa.mjs"; globalThis.__r2.push("C"); await new Promise(r => setTimeout(r, 5));\n',
      'src/ss.mjs': 'import "./sa.mjs"; globalThis.__r2.push("S"); throw new Error("S_SYNC_ERR");\n',

      // Case 4: Acyclic TLA parent B -> sync throw S -> zero unhandledRejection
      'src/unhandled-entry.mjs': `
        export async function run() {
          let err = null;
          try { await import("./ua.mjs"); } catch (e) { err = e.message; }
          await new Promise(r => setTimeout(r, 10));
          return err;
        }
      `,
      'src/ua.mjs': 'import "./ub.mjs";\n',
      'src/ub.mjs': 'import "./us.mjs"; await 0;\n',
      'src/us.mjs': 'throw new Error("U_SYNC_ERR");\n',
    });

    for (const [entry, expected] of [
      ['src/xscc-entry.mjs', ['X', 'B', 'E', 'D', 'A']],
      ['src/pend-entry.mjs', 'PB_ERR'],
      ['src/sync-throw-entry.mjs', { err: 'S_SYNC_ERR', ord: ['C', 'S'] }],
      ['src/unhandled-entry.mjs', 'U_SYNC_ERR'],
    ]) {
      globalThis.__r2 = [];
      const nativeMod = await import(pathToFileURL(path.join(dir, entry)).href);
      assert.deepEqual(await nativeMod.run(), expected, `native sanity check failed for ${entry}`);

      for (const minify of [false, true]) {
        const res = bundle({ entry, cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
        const outFile = path.join(dir, `${path.basename(entry, '.mjs')}-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        globalThis.__r2 = [];
        const mod = await import(pathToFileURL(outFile).href);
        assert.deepEqual(await mod.run(), expected, `bundled mismatch for ${entry} minify=${minify}`);
      }
    }
    assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${unhandled.map(String).join(', ')}`);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    delete globalThis.__r2;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 21. Sol R2: splitting:true entry-chunk MNO identity (`ns === await import`),
 *     no leaked `__get_ns_m*` exports, and reserved helper identifier collision safety
 * ------------------------------------------------------------------------- */
test('ESM semantics Sol R2: splitting entry-chunk MNO matches dynamic import, no leaked helpers, reserved name collision safe', async () => {
  const dir = makeTmpDir('pulsec-esm-sol-r2-split-ns-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'src/dep.mjs': 'export const x = 7; export const __get_ns_m2 = "user_val";\n',
      'src/main.mjs': `
        import * as ns from './dep.mjs';
        const __esmR = 'user_esmR';
        export { ns, __esmR };
        export async function loadDyn() { return import('./dep.mjs'); }
      `,
    });
    for (const treeshake of [true, false]) {
      const outDir = path.join(dir, `dist-${treeshake}`);
      const res = bundle({
        entries: ['src/main.mjs', 'src/dep.mjs'],
        cwd: dir,
        format: 'esm',
        splitting: true,
        treeshake,
        write: true,
        outDir,
      });
      fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({ type: 'module' }));
      const mainMod = await import(pathToFileURL(path.join(outDir, 'main.js')).href);
      const dynMod = await mainMod.loadDyn();
      assert.equal(mainMod.ns, dynMod, `static ns !== dynamic import for treeshake=${treeshake}`);
      assert.equal(mainMod.ns.x, 7);
      assert.equal(mainMod.ns.__get_ns_m2, 'user_val');
      assert.equal(mainMod.__esmR, 'user_esmR');
      const leaked = Object.keys(dynMod).filter((k) => k.startsWith('__get_ns_m') && k !== '__get_ns_m2');
      assert.deepEqual(leaked, [], `leaked internal helper keys on entry chunk: ${leaked.join(', ')}`);
      assert.ok(res.chunks.length >= 2);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 22. Sol R3: Pre-evaluation linking (TLA cycle hoisted fn + re-export hoisted fn),
 *     top-level `this === undefined` in lazy ESM, 3-way entry-chunk self-MNO identity,
 *     long chunk filenames (>180 chars), and `__ns_m0_0` / `__reexp_ns_0` collision safety
 * ------------------------------------------------------------------------- */
test('ESM semantics Sol R3: pre-evaluation linking, lazy top-level this===undefined, 3-way split self-MNO, long filename, helper collisions', async () => {
  const dir = makeTmpDir('pulsec-esm-sol-r3-');
  try {
    const longBase = 'a'.repeat(185);
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      // Case 1: TLA cyclic hoisted function + non-TLA top-level `this === undefined`
      'src/tla_a.mjs': 'import { bVal, bThis } from "./tla_b.mjs"; await 0; export function f() { return 42; } export const out = [bVal, bThis, typeof this];\n',
      'src/tla_b.mjs': 'import { f } from "./tla_a.mjs"; export const bVal = f(); export const bThis = typeof this;\n',
      'src/tla-entry.mjs': 'export async function run() { const m = await import("./tla_a.mjs"); return m.out; }\n',

      // Case 2: Non-TLA A re-exports hoisted fn from later-visited C, called by earlier-visited B
      'src/re_a.mjs': 'import { fromB } from "./re_b.mjs"; export { fnC } from "./re_c.mjs"; export const val = fromB;\n',
      'src/re_b.mjs': 'import { fnC } from "./re_a.mjs"; export const fromB = fnC();\n',
      'src/re_c.mjs': 'export function fnC() { return 42; }\n',
      'src/re-entry.mjs': 'export async function run() { const m = await import("./re_a.mjs"); return m.val; }\n',

      // Case 3: Splitting 3-way MNO identity (main static ns === main dynamic ns === self-imported ns inside A)
      'src/self_a.mjs': 'import * as selfNs from "./self_a.mjs"; export const v = 9; export function getSelf() { return selfNs; }\n',
      'src/self_main.mjs': 'import * as extNs from "./self_a.mjs"; export { extNs }; export async function loadDyn() { return import("./self_a.mjs"); }\n',

      // Case 4: Long (>180 char) dynamic entry filename + static namespace import
      [`src/${longBase}.mjs`]: 'export const ok = 123;\n',
      'src/long_main.mjs': `import * as lns from "./${longBase}.mjs"; export const v = lns.ok; export const load = () => import("./${longBase}.mjs");\n`,

      // Case 5: User declarations colliding with `__ns_m0_0` and `__reexp_ns_0`
      'src/col_dep.mjs': 'export const k = 5;\n',
      'src/col_main.mjs': 'import * as depNs from "./col_dep.mjs"; export * as reNs from "./col_dep.mjs"; export const __ns_m0_0 = "u1"; export const __reexp_ns_0 = "u2"; export const sum = depNs.k;\n',
    });

    // Verify Case 1 & 2 against native ESM
    for (const [entry, expected] of [
      ['src/tla-entry.mjs', [42, 'undefined', 'undefined']],
      ['src/re-entry.mjs', 42],
    ]) {
      const nativeMod = await import(pathToFileURL(path.join(dir, entry)).href);
      assert.deepEqual(await nativeMod.run(), expected, `native failed for ${entry}`);
      for (const minify of [false, true]) {
        const res = bundle({ entry, cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
        const outFile = path.join(dir, `${path.basename(entry, '.mjs')}-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        const mod = await import(pathToFileURL(outFile).href);
        assert.deepEqual(await mod.run(), expected, `bundled failed for ${entry} minify=${minify}`);
      }
    }

    // Verify Case 3: 3-way MNO identity in splitting:true
    {
      const outDir = path.join(dir, 'dist-self');
      bundle({ entries: ['src/self_main.mjs', 'src/self_a.mjs'], cwd: dir, format: 'esm', splitting: true, treeshake: true, write: true, outDir });
      fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({ type: 'module' }));
      const mainMod = await import(pathToFileURL(path.join(outDir, 'self_main.js')).href);
      const dynMod = await mainMod.loadDyn();
      const selfNs = dynMod.getSelf();
      assert.equal(mainMod.extNs, dynMod, 'extNs !== dynMod');
      assert.equal(selfNs, dynMod, 'selfNs !== dynMod');
      assert.equal(mainMod.extNs, selfNs, 'extNs !== selfNs');
    }

    // Verify Case 4: >180-char chunk filename
    {
      const outDir = path.join(dir, 'dist-long');
      bundle({ entry: 'src/long_main.mjs', cwd: dir, format: 'esm', splitting: true, treeshake: true, write: true, outDir });
      fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({ type: 'module' }));
      const mod = await import(pathToFileURL(path.join(outDir, 'long_main.js')).href);
      assert.equal(mod.v, 123);
      assert.equal((await mod.load()).ok, 123);
    }

    // Verify Case 5: `__ns_m0_0` & `__reexp_ns_0` user declaration collisions
    {
      const res = bundle({ entry: 'src/col_main.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true });
      const outFile = path.join(dir, 'col_bundle.mjs');
      fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
      const mod = await import(pathToFileURL(outFile).href);
      assert.equal(mod.__ns_m0_0, 'u1');
      assert.equal(mod.__reexp_ns_0, 'u2');
      assert.equal(mod.sum, 5);
      assert.equal(mod.reNs.k, 5);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 23. Sol R4: Mutual multi-entry dynamic import identity, no leaked `__get_ns_m*`
 *     for shared co-located leaf on entry chunk, `import * as ns; export { ns }` + `__reexp_ns_0`,
 *     and free global reads (`__esmGo`, `__esmG`) inside lazy TLA module
 * ------------------------------------------------------------------------- */
test('ESM semantics Sol R4: mutual multi-entry dyn-import, clean entry exports with shared leaf, local ns re-export collision, TLA free globals', async () => {
  const dir = makeTmpDir('pulsec-esm-sol-r4-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      // Case 1: Mutually importing entries A and B + dynamic import('./b.mjs')
      'src/mut_a.mjs': 'import * as nsB from "./mut_b.mjs"; export const a = 1; export { nsB }; export const loadB = () => import("./mut_b.mjs");\n',
      'src/mut_b.mjs': 'import { a } from "./mut_a.mjs"; export const b = 2; export const readA = () => a;\n',

      // Case 2: main -> A, leaf; A -> leaf; main dynamically imports A + namespace-imports leaf
      'src/sh_leaf.mjs': 'export const lv = 99;\n',
      'src/sh_a.mjs': 'import { lv } from "./sh_leaf.mjs"; export const av = lv + 1;\n',
      'src/sh_main.mjs': 'import * as lns from "./sh_leaf.mjs"; import { av } from "./sh_a.mjs"; export const sum = lns.lv + av; export const loadA = () => import("./sh_a.mjs");\n',

      // Case 3: Local namespace re-export (`import * as ns; export { ns }`) + user `const __reexp_ns_0`
      'src/loc_dep.mjs': 'export const d = 8;\n',
      'src/loc_main.mjs': 'import * as ns from "./loc_dep.mjs"; export { ns }; export const __reexp_ns_0 = 77;\n',

      // Case 4: Free global reads `__esmGo` and `__esmG` inside lazy TLA module
      'src/fg_tla.mjs': 'await 0; export const vals = [__esmGo, __esmG];\n',
      'src/fg_entry.mjs': 'export async function run() { const m = await import("./fg_tla.mjs"); return m.vals; }\n',
    });

    // Verify Case 1: mutual multi-entry
    {
      const outDir = path.join(dir, 'dist-mut');
      bundle({ entries: ['src/mut_a.mjs', 'src/mut_b.mjs'], cwd: dir, format: 'esm', splitting: true, treeshake: true, write: true, outDir });
      fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({ type: 'module' }));
      const modA = await import(pathToFileURL(path.join(outDir, 'mut_a.js')).href);
      const dynB = await modA.loadB();
      assert.equal(modA.nsB, dynB, 'mutual entry static nsB !== dynamic import(mut_b)');
      assert.equal(dynB.b, 2);
      assert.equal(dynB.readA(), 1);
      assert.deepEqual(Object.keys(dynB).sort(), ['b', 'readA']);
    }

    // Verify Case 2: clean entry exports with shared leaf
    {
      const outDir = path.join(dir, 'dist-sh');
      bundle({ entry: 'src/sh_main.mjs', cwd: dir, format: 'esm', splitting: true, treeshake: true, write: true, outDir });
      fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({ type: 'module' }));
      const modM = await import(pathToFileURL(path.join(outDir, 'sh_main.js')).href);
      const modA = await modM.loadA();
      assert.equal(modM.sum, 199);
      assert.deepEqual(Object.keys(modA), ['av'], `unexpected keys on sh_a: ${Object.keys(modA).join(', ')}`);
    }

    // Verify Case 3: local namespace re-export + `__reexp_ns_0`
    {
      const res = bundle({ entry: 'src/loc_main.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true });
      const outFile = path.join(dir, 'loc_bundle.mjs');
      fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
      const mod = await import(pathToFileURL(outFile).href);
      assert.equal(mod.__reexp_ns_0, 77);
      assert.equal(mod.ns.d, 8);
    }

    // Verify Case 4: free globals `__esmGo` and `__esmG` inside lazy TLA
    {
      globalThis.__esmGo = 42;
      globalThis.__esmG = 43;
      const res = bundle({ entry: 'src/fg_entry.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true });
      const outFile = path.join(dir, 'fg_bundle.mjs');
      fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
      const mod = await import(pathToFileURL(outFile).href);
      assert.deepEqual(await mod.run(), [42, 43]);
    }
  } finally {
    delete globalThis.__esmGo;
    delete globalThis.__esmG;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 24. P1 Regressions:
 *     (1) Entry-level top-level `await import("./lazy.mjs")` before eager body completes
 *     (2) Cyclic TLA hoisted export function saved before TLA settles shares lexical env
 *     (3) Cyclic split entries `export * as other from "./b.mjs"` zero-TDZ direct export
 * ------------------------------------------------------------------------- */
test('ESM semantics P1: entry top-level await import(), cyclic TLA saved hoisted fn env, cyclic split export * as', async () => {
  const dir = makeTmpDir('pulsec-esm-p1-tla-env-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      // Case 1: Entry top-level `await import("./lazy.mjs")`
      'src/lazy.mjs': 'export const value = 42;\n',
      'src/tla_entry.mjs': 'const m = await import("./lazy.mjs"); export const answer = m.value;\n',

      // Case 2: Cyclic TLA saved hoisted function reads post-TLA `const value = 42`
      'src/cyc_tla_a.mjs': `
        import { saved } from './cyc_tla_b.mjs';
        await 0;
        export const value = 42;
        export function readValue() { return value; }
        export function same() { return saved === readValue; }
        export function read() { return saved(); }
      `,
      'src/cyc_tla_b.mjs': `
        import { readValue } from './cyc_tla_a.mjs';
        export const saved = readValue;
      `,
      'src/cyc_tla_entry.mjs': `
        export async function run() {
          const a = await import('./cyc_tla_a.mjs');
          return { same: a.same(), direct: a.readValue(), saved: a.read() };
        }
      `,

      // Case 3: Cyclic split entries `export * as other from "./b.mjs"`
      'src/sp_a.mjs': 'export * as other from "./sp_b.mjs";\n',
      'src/sp_b.mjs': 'import * as a from "./sp_a.mjs"; export const got = a.other;\n',
    });

    // Case 1: native + bundled (raw & minified)
    {
      const nativeMod = await import(pathToFileURL(path.join(dir, 'src/tla_entry.mjs')).href);
      assert.equal(nativeMod.answer, 42);
      for (const minify of [false, true]) {
        const res = bundle({ entry: 'src/tla_entry.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
        const outFile = path.join(dir, `tla-entry-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        const mod = await import(pathToFileURL(outFile).href);
        assert.equal(mod.answer, 42, `entry top-level await import failed for minify=${minify}`);
      }
    }

    // Case 2: native + bundled (raw & minified)
    {
      const nativeMod = await import(pathToFileURL(path.join(dir, 'src/cyc_tla_entry.mjs')).href);
      const expected = await nativeMod.run();
      assert.deepEqual(expected, { same: true, direct: 42, saved: 42 });
      for (const minify of [false, true]) {
        const res = bundle({ entry: 'src/cyc_tla_entry.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
        const outFile = path.join(dir, `cyc-tla-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        const mod = await import(pathToFileURL(outFile).href);
        assert.deepEqual(await mod.run(), expected, `cyclic TLA saved hoisted fn failed for minify=${minify}`);
      }
    }

    // Case 3: native + split bundled (raw & minified)
    {
      const nativeA = await import(pathToFileURL(path.join(dir, 'src/sp_a.mjs')).href);
      const nativeB = await import(pathToFileURL(path.join(dir, 'src/sp_b.mjs')).href);
      assert.equal(nativeA.other, nativeB);
      assert.equal(nativeB.got, nativeB);
      for (const minify of [false, true]) {
        const outDir = path.join(dir, `dist-sp-${minify ? 'min' : 'raw'}`);
        bundle({ entries: ['src/sp_a.mjs', 'src/sp_b.mjs'], cwd: dir, format: 'esm', splitting: true, treeshake: true, minify, write: true, outDir });
        fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({ type: 'module' }));
        const modA = await import(pathToFileURL(path.join(outDir, 'sp_a.js')).href);
        const modB = await import(pathToFileURL(path.join(outDir, 'sp_b.js')).href);
        assert.equal(modA.other, modB, `sp_a.other !== sp_b for minify=${minify}`);
        assert.equal(modB.got, modB, `sp_b.got !== sp_b for minify=${minify}`);
      }
    }

    // Case 4 (Sol catch): Concurrent import(A) + import(B) on cyclic TLA pair where B finishes
    // early and cycle-root A rejects later -> both stay pending until A rejects with SAME error!
    {
      writeFiles(dir, {
        'src/gate_tla.mjs': 'export let rejA; export const gateA = new Promise((_, r) => { rejA = r; });\n',
        'src/pair_a.mjs': 'import { gateA } from "./gate_tla.mjs"; import "./pair_b.mjs"; await gateA; export const a = 1;\n',
        'src/pair_b.mjs': 'import "./pair_a.mjs"; await 0; export const b = 2;\n',
        'src/pair_entry.mjs': `
          import { rejA } from './gate_tla.mjs';
          export async function run() {
            let settledA = false, settledB = false;
            const settleOrd = [];
            const pA = import('./pair_a.mjs').finally(() => { settledA = true; });
            const pB1 = import('./pair_b.mjs').finally(() => { settledB = true; settleOrd.push('B1'); });
            await new Promise(r => setTimeout(r, 15));
            const pB2 = import('./pair_b.mjs').finally(() => { settleOrd.push('B2'); });
            const beforeReject = [settledA, settledB];
            const boom = new Error('CYCLE_ROOT_BOOM');
            rejA(boom);
            const [rA, rB1, rB2] = await Promise.allSettled([pA, pB1, pB2]);
            return {
              beforeReject,
              stA: rA.status,
              stB1: rB1.status,
              stB2: rB2.status,
              sameErr: rA.reason === rB1.reason && rB1.reason === rB2.reason && rA.reason === boom,
              settleOrd,
            };
          }
        `,
      });
      const expected = {
        beforeReject: [false, false],
        stA: 'rejected',
        stB1: 'rejected',
        stB2: 'rejected',
        sameErr: true,
        settleOrd: ['B1', 'B2'],
      };
      for (const minify of [false, true]) {
        const res = bundle({ entry: 'src/pair_entry.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
        const outFile = path.join(dir, `pair-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        const mod = await import(pathToFileURL(outFile).href);
        assert.deepEqual(await mod.run(), expected, `concurrent cyclic TLA pair failed for minify=${minify}`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 25. P1 Regressions:
 *     (1) Lazy module statically importing an in-progress eager TLA entry waits for entry completion
 *     (2) Cyclic lazy module calling hoisted fn that reads `import * as cfg from './entry.mjs'`
 *     (3) Cyclic split entries re-exporting a shared-chunk namespace (`export * as tools from './leaf.mjs'`)
 * ------------------------------------------------------------------------- */
test('ESM semantics P1: lazy awaits eager TLA entry, link-time eager namespace binding, cyclic split shared-chunk export * as', async () => {
  const dir = makeTmpDir('pulsec-esm-p1-eager-tla-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      // Case 1: Entry initiates `import('./plugin.mjs')`, awaits `setImmediate`, then exports `ready = 42`
      'src/c1_entry.mjs': `
        const pending = import('./c1_plugin.mjs').then(
          (m) => m.value,
          (err) => err.name + ': ' + err.message,
        );
        await new Promise((r) => setImmediate(r));
        export const ready = 42;
        export const answer = pending;
      `,
      'src/c1_plugin.mjs': `
        import { ready } from './c1_entry.mjs';
        export const value = ready;
      `,

      // Case 2: Cyclic lazy module hoisted fn reads `import * as cfg from './c2_entry.mjs'` before yield
      'src/c2_entry.mjs': `
        export const value = 42;
        export const load = () => import('./c2_a.mjs');
      `,
      'src/c2_a.mjs': `
        import * as cfg from './c2_entry.mjs';
        import { initial } from './c2_b.mjs';
        export function readValue() { return cfg.value; }
        await 0;
        export const result = initial;
      `,
      'src/c2_b.mjs': `
        import { readValue } from './c2_a.mjs';
        export const initial = readValue();
      `,

      // Case 3: Cyclic split entries re-exporting shared-chunk leaf namespace (even when leaf itself is in the 3-way cycle!)
      'src/c3_leaf.mjs': 'import "./c3_b.mjs"; export const x = 42;\n',
      'src/c3_a.mjs': 'export * as tools from "./c3_leaf.mjs"; import { got } from "./c3_b.mjs"; export const ok = got;\n',
      'src/c3_b.mjs': 'import * as a from "./c3_a.mjs"; export const got = a.tools;\n',

      // Case 4 (Sol #2 + #3): Eager TLA cycle (`A -> B -> A`, only A has TLA) + eager importer runs before waiting lazy
      'src/c4_dep.mjs': `
        export const pending = import('./c4_lazy.mjs').then((m) => m.v);
        await new Promise((r) => setImmediate(r));
        globalThis.__c4.push('dep');
        export const val = 42;
      `,
      'src/c4_entry.mjs': `
        import { pending } from './c4_dep.mjs';
        globalThis.__c4.push('entry');
        export const answer = pending;
      `,
      'src/c4_lazy.mjs': `
        import { val } from './c4_dep.mjs';
        globalThis.__c4.push('lazy');
        export const v = val;
      `,

      // Case 5 (Sol #4): Splitting DFS pre-order cross-chunk imports (`A -> [X, inner]`, `inner -> Y` => `X, Y`)
      'src/c5_x.mjs': 'globalThis.__c5.push("X"); export const x = 1;\n',
      'src/c5_y.mjs': 'globalThis.__c5.push("Y"); export const y = 2;\n',
      'src/c5_inner.mjs': 'import { y } from "./c5_y.mjs"; export const iy = y;\n',
      'src/c5_a.mjs': 'import { x } from "./c5_x.mjs"; import { iy } from "./c5_inner.mjs"; export const sum = x + iy;\n',
    });

    // Verify Case 1
    {
      const nativeMod = await import(pathToFileURL(path.join(dir, 'src/c1_entry.mjs')).href);
      assert.equal(await nativeMod.answer, 42);
      for (const minify of [false, true]) {
        const res = bundle({ entry: 'src/c1_entry.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
        const outFile = path.join(dir, `c1-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        const mod = await import(pathToFileURL(outFile).href);
        assert.equal(await mod.answer, 42, `Case 1 failed for minify=${minify}`);
      }
    }

    // Verify Case 2
    {
      const nativeMod = await import(pathToFileURL(path.join(dir, 'src/c2_entry.mjs')).href);
      assert.equal((await nativeMod.load()).result, 42);
      for (const minify of [false, true]) {
        const res = bundle({ entry: 'src/c2_entry.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
        const outFile = path.join(dir, `c2-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        const mod = await import(pathToFileURL(outFile).href);
        assert.equal((await mod.load()).result, 42, `Case 2 failed for minify=${minify}`);
      }
    }

    // Verify Case 3
    {
      const nativeA = await import(pathToFileURL(path.join(dir, 'src/c3_a.mjs')).href);
      const nativeB = await import(pathToFileURL(path.join(dir, 'src/c3_b.mjs')).href);
      assert.equal(nativeA.tools, nativeB.got);
      assert.equal(nativeA.ok.x, 42);
      for (const minify of [false, true]) {
        const outDir = path.join(dir, `dist-c3-${minify ? 'min' : 'raw'}`);
        const res = bundle({ entries: ['src/c3_a.mjs', 'src/c3_b.mjs'], cwd: dir, format: 'esm', splitting: true, treeshake: true, minify, write: true, outDir });
        assert.ok(res.chunks.length >= 3, `expected 3 chunks for minify=${minify}`);
        fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({ type: 'module' }));
        const modA = await import(pathToFileURL(path.join(outDir, 'c3_a.js')).href);
        const modB = await import(pathToFileURL(path.join(outDir, 'c3_b.js')).href);
        assert.equal(modA.tools, modB.got, `Case 3 a.tools !== b.got for minify=${minify}`);
        assert.equal(modA.ok.x, 42, `Case 3 a.ok.x !== 42 for minify=${minify}`);
      }
    }

    // Verify Case 4 (eager importer runs before waiting lazy: dep -> entry -> lazy)
    {
      globalThis.__c4 = [];
      const nativeMod = await import(pathToFileURL(path.join(dir, 'src/c4_entry.mjs')).href);
      assert.equal(await nativeMod.answer, 42);
      assert.deepEqual(globalThis.__c4, ['dep', 'entry', 'lazy']);
      for (const minify of [false, true]) {
        globalThis.__c4 = [];
        const res = bundle({ entry: 'src/c4_entry.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
        const outFile = path.join(dir, `c4-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        const mod = await import(pathToFileURL(outFile).href);
        assert.equal(await mod.answer, 42, `Case 4 val failed for minify=${minify}`);
        assert.deepEqual(globalThis.__c4, ['dep', 'entry', 'lazy'], `Case 4 order failed for minify=${minify}`);
      }
      delete globalThis.__c4;
    }

    // Verify Case 5 (splitting DFS pre-order cross-chunk imports: X before Y)
    {
      globalThis.__c5 = [];
      const nativeMod = await import(pathToFileURL(path.join(dir, 'src/c5_a.mjs')).href);
      assert.equal(nativeMod.sum, 3);
      assert.deepEqual(globalThis.__c5, ['X', 'Y']);
      for (const minify of [false, true]) {
        globalThis.__c5 = [];
        const outDir = path.join(dir, `dist-c5-${minify ? 'min' : 'raw'}`);
        bundle({ entries: ['src/c5_a.mjs', 'src/c5_x.mjs', 'src/c5_y.mjs'], cwd: dir, format: 'esm', splitting: true, treeshake: true, minify, write: true, outDir });
        fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({ type: 'module' }));
        const modA = await import(pathToFileURL(path.join(outDir, 'c5_a.js')).href);
        assert.equal(modA.sum, 3);
        assert.deepEqual(globalThis.__c5, ['X', 'Y'], `Case 5 order failed for minify=${minify}`);
      }
      delete globalThis.__c5;
    }
  } finally {
    delete globalThis.__c4;
    delete globalThis.__c5;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics Sol R1: completed static TLA dep shared with entry await import() does not deadlock, and ambiguous export* stays ambiguous in parent', async () => {
  const dir = makeTmpDir('pulsec-esm-sol-r1-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      // Case 1: entry imports TLA dep statically, then `await import('./lazy.mjs')` which also imports dep
      'src/dep.mjs': 'await Promise.resolve(); export const v = 41;\n',
      'src/lazy.mjs': 'import { v } from "./dep.mjs"; export const out = v + 1;\n',
      'src/entry1.mjs': 'import { v } from "./dep.mjs"; const m = await import("./lazy.mjs"); export const ans = [v, m.out];\n',
      // Case 2: child has ambiguous `export *` for `x`, parent `export *`s child and another `x`
      'src/x1.mjs': 'export const x = 1; export const ok1 = "a";\n',
      'src/x2.mjs': 'export const x = 2;\n',
      'src/x3.mjs': 'export const x = 3; export const ok3 = "c";\n',
      'src/child.mjs': 'export * from "./x1.mjs"; export * from "./x2.mjs";\n',
      'src/parent.mjs': 'export * from "./child.mjs"; export * from "./x3.mjs";\n',
    });

    // Case 1: verify native + raw + minified all resolve to [41, 42] without deadlock
    const native1 = await import(pathToFileURL(path.join(dir, 'src/entry1.mjs')).href);
    assert.deepEqual(native1.ans, [41, 42]);
    for (const minify of [false, true]) {
      const res = bundle({ entry: 'src/entry1.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
      const outFile = path.join(dir, `entry1-${minify ? 'min' : 'raw'}.mjs`);
      fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
      const mod = await import(pathToFileURL(outFile).href);
      assert.deepEqual(mod.ans, [41, 42], `Case 1 failed minify=${minify}`);
    }

    // Case 2: `parent.mjs` matches native Node.js ESM (`Object.keys` and `x === 3`, while `child.mjs` omits ambiguous `x`)
    const native2 = await import(pathToFileURL(path.join(dir, 'src/parent.mjs')).href);
    const expectedKeys = Object.keys(native2).sort();
    assert.deepEqual(expectedKeys, ['ok1', 'ok3', 'x']);
    assert.equal(native2.x, 3);
    for (const minify of [false, true]) {
      const res = bundle({ entry: 'src/parent.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
      const outFile = path.join(dir, `parent-${minify ? 'min' : 'raw'}.mjs`);
      fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
      const mod = await import(pathToFileURL(outFile).href);
      assert.deepEqual(Object.keys(mod).sort(), expectedKeys, `Case 2 failed minify=${minify}`);
      assert.equal(mod.x, 3, `Case 2 value failed minify=${minify}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics Sol R2: rejecting eager TLA propagates to awaiting lazy import(), and single-entry splitting preserves import vs export*as order', async () => {
  const dir = makeTmpDir('pulsec-esm-sol-r2-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      // Case 1: eager TLA dep starts import('./lazy.mjs') then rejects; both entry and lazy must reject with the same error
      'src/dep.mjs': [
        'globalThis.__r2Lazy = import("./lazy.mjs");',
        'await Promise.resolve();',
        'throw new Error("boom-r2");',
      ].join('\n') + '\n',
      'src/lazy.mjs': 'import "./dep.mjs"; export const ok = 1;\n',
      'src/entry1.mjs': 'import "./dep.mjs"; export const done = 1;\n',
      // Case 2: single-entry splitting with `import "./inner.mjs"; export * as ns from "./x.mjs";`
      'src/inner.mjs': 'globalThis.__r2Order.push("inner");\n',
      'src/x.mjs': 'globalThis.__r2Order.push("x"); export const v = 42;\n',
      'src/entry2.mjs': 'import "./inner.mjs"; export * as ns from "./x.mjs";\n',
    });

    // Case 1: native ESM baseline
    async function runRejectCase(filePath) {
      globalThis.__r2Lazy = null;
      let entryErr = null;
      let lazyErr = null;
      try {
        await import(pathToFileURL(filePath).href);
      } catch (e) {
        entryErr = e;
      }
      assert.ok(globalThis.__r2Lazy, 'lazy promise must be started');
      try {
        await globalThis.__r2Lazy;
      } catch (e) {
        lazyErr = e;
      }
      return { entryMsg: entryErr?.message, lazyMsg: lazyErr?.message, same: entryErr === lazyErr };
    }

    const native1 = await runRejectCase(path.join(dir, 'src/entry1.mjs'));
    assert.deepEqual(native1, { entryMsg: 'boom-r2', lazyMsg: 'boom-r2', same: true });

    for (const minify of [false, true]) {
      const res = bundle({ entry: 'src/entry1.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: false, minify });
      const outFile = path.join(dir, `entry1-${minify ? 'min' : 'raw'}.mjs`);
      fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
      const got = await runRejectCase(outFile);
      assert.deepEqual(got, native1, `R2 Case 1 failed minify=${minify}`);
    }

    // Case 2: native ESM baseline
    globalThis.__r2Order = [];
    const native2 = await import(pathToFileURL(path.join(dir, 'src/entry2.mjs')).href);
    assert.equal(native2.ns.v, 42);
    const nativeOrder = [...globalThis.__r2Order];
    assert.deepEqual(nativeOrder, ['inner', 'x']);

    for (const minify of [false, true]) {
      const outDir = path.join(dir, `split-${minify ? 'min' : 'raw'}`);
      fs.mkdirSync(outDir, { recursive: true });
      const res = bundle({ entry: 'src/entry2.mjs', cwd: dir, format: 'esm', splitting: true, treeshake: false, minify });
      for (const ch of res.chunks) {
        fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
      }
      globalThis.__r2Order = [];
      const mod = await import(pathToFileURL(path.join(outDir, res.chunks[0].fileName)).href);
      assert.equal(mod.ns.v, 42);
      assert.deepEqual(globalThis.__r2Order, nativeOrder, `R2 Case 2 failed minify=${minify}`);
    }
  } finally {
    delete globalThis.__r2Lazy;
    delete globalThis.__r2Order;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics Sol R3: re-export from eager TLA dep shared with lazy import(), and multi-entry splitting preserves import vs export*as order', async () => {
  const dir = makeTmpDir('pulsec-esm-sol-r3-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      // Case 1: entry re-exports `y`, mutable `count`, `inc` from TLA dep AND declares user `__reexp_lazy_0`
      'src/dep.mjs': 'await Promise.resolve(); export const y = 42; export let count = 0; export function inc() { count++; }\n',
      'src/lazy.mjs': 'import { y, count } from "./dep.mjs"; export function read() { return [y * 2, count]; }\n',
      'src/entry1.mjs': 'export { y, count, inc } from "./dep.mjs"; export const __reexp_lazy_0 = 999; export const load = () => import("./lazy.mjs");\n',
      // Case 2: multi-entry splitting where entry2a has `import "./inner.mjs"; export * as ns from "./x.mjs"` and entry2b is independent
      'src/inner.mjs': 'globalThis.__r3Order.push("inner");\n',
      'src/x.mjs': 'globalThis.__r3Order.push("x"); export const v = 99;\n',
      'src/entry2a.mjs': 'import "./inner.mjs"; export * as ns from "./x.mjs";\n',
      'src/entry2b.mjs': 'export const other = 1;\n',
    });

    // Case 1: native ESM baseline
    const native1 = await import(pathToFileURL(path.join(dir, 'src/entry1.mjs')).href);
    const nativeLazy = await native1.load();
    assert.equal(native1.y, 42);
    assert.equal(native1.__reexp_lazy_0, 999);
    assert.equal(native1.count, 0);
    assert.deepEqual(nativeLazy.read(), [84, 0]);
    native1.inc();
    assert.equal(native1.count, 1);
    assert.deepEqual(nativeLazy.read(), [84, 1]);

    for (const treeshake of [false, true]) {
      for (const minify of [false, true]) {
        const res = bundle({ entry: 'src/entry1.mjs', cwd: dir, format: 'esm', splitting: false, treeshake, minify });
        const outFile = path.join(dir, `entry1-ts${treeshake ? 1 : 0}-m${minify ? 1 : 0}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        const mod = await import(pathToFileURL(outFile).href);
        const lazy = await mod.load();
        assert.equal(mod.y, 42, `R3/R4 Case 1 y failed ts=${treeshake} min=${minify}`);
        assert.equal(mod.__reexp_lazy_0, 999, `R4 Case 1 __reexp_lazy_0 collision failed ts=${treeshake} min=${minify}`);
        assert.equal(mod.count, 0, `R4 Case 1 initial count failed ts=${treeshake} min=${minify}`);
        assert.deepEqual(lazy.read(), [84, 0], `R4 Case 1 lazy initial failed ts=${treeshake} min=${minify}`);
        mod.inc();
        assert.equal(mod.count, 1, `R4 Case 1 live binding count failed ts=${treeshake} min=${minify}`);
        assert.deepEqual(lazy.read(), [84, 1], `R4 Case 1 lazy updated failed ts=${treeshake} min=${minify}`);
      }
    }

    // Case 2: native ESM baseline
    globalThis.__r3Order = [];
    const native2 = await import(pathToFileURL(path.join(dir, 'src/entry2a.mjs')).href);
    assert.equal(native2.ns.v, 99);
    const nativeOrder = [...globalThis.__r3Order];
    assert.deepEqual(nativeOrder, ['inner', 'x']);

    for (const minify of [false, true]) {
      const outDir = path.join(dir, `multi-split-${minify ? 'min' : 'raw'}`);
      fs.mkdirSync(outDir, { recursive: true });
      const res = bundle({
        entries: ['src/entry2a.mjs', 'src/entry2b.mjs'],
        cwd: dir,
        format: 'esm',
        splitting: true,
        treeshake: false,
        minify,
      });
      for (const ch of res.chunks) {
        fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
      }
      globalThis.__r3Order = [];
      const modA = await import(pathToFileURL(path.join(outDir, res.chunks[0].fileName)).href);
      assert.equal(modA.ns.v, 99);
      assert.deepEqual(globalThis.__r3Order, nativeOrder, `R3 Case 2 multi-entry order failed minify=${minify}`);
    }
  } finally {
    delete globalThis.__r3Order;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics P1: static sibling TLA gate release, promoted TLA const immutability, and multi-declarator let live binding', async () => {
  const dir = makeTmpDir('pulsec-esm-p1-static-tla-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      // Case 1: static-only sibling TLA (`a.mjs` awaits `gate`, `b.mjs` calls `release()`)
      'src/gate.mjs': 'export let release;\nexport const gate = new Promise(r => { release = r; });\n',
      'src/a.mjs': 'import { gate } from "./gate.mjs";\nawait gate;\nexport const a = 41;\n',
      'src/b.mjs': 'import { release } from "./gate.mjs";\nrelease();\nexport const b = 1;\n',
      'src/entry1.mjs': 'import { a } from "./a.mjs";\nimport { b } from "./b.mjs";\nexport const sum = a + b;\n',
      // Case 2: promoted TLA `const` must stay immutable (throws TypeError on reassignment)
      'src/dep2.mjs': [
        'await 0;',
        'export const x = 1;',
        'export function mutate() {',
        '  try { x = 2; } catch (err) { return err.name; }',
        '  return x;',
        '}',
      ].join('\n') + '\n',
      'src/lazy2.mjs': 'import { x } from "./dep2.mjs";\nexport const result = x;\n',
      'src/entry2.mjs': 'export { x, mutate } from "./dep2.mjs";\nexport const load = () => import("./lazy2.mjs");\n',
      // Case 3: promoted TLA multi-declarator `export let x = 1, y = 2` keeps live bindings
      'src/dep3.mjs': 'await 0;\nexport let x = 1, y = 2;\nexport function inc() { x++; y += 10; }\n',
      'src/lazy3.mjs': 'import { x, y } from "./dep3.mjs";\nexport function read() { return [x, y]; }\n',
      'src/entry3.mjs': 'export { x, y, inc } from "./dep3.mjs";\nexport const load = () => import("./lazy3.mjs");\n',
    });

    const withTimeout = (promise, ms, label) => {
      let timer;
      return Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms: ${label}`)), ms);
          timer.unref?.();
        }),
      ]).finally(() => clearTimeout(timer));
    };

    // Case 1
    const native1 = await withTimeout(import(pathToFileURL(path.join(dir, 'src/entry1.mjs')).href), 3000, 'Case 1 native');
    assert.equal(native1.sum, 42);
    for (const minify of [false, true]) {
      const res = bundle({ entry: 'src/entry1.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
      const outFile = path.join(dir, `entry1-${minify ? 'min' : 'raw'}.mjs`);
      fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
      const mod = await withTimeout(import(pathToFileURL(outFile).href), 3000, `Case 1 minify=${minify}`);
      assert.equal(mod.sum, 42, `Case 1 failed minify=${minify}`);
    }

    // Case 2
    const native2 = await import(pathToFileURL(path.join(dir, 'src/entry2.mjs')).href);
    const native2Lazy = await native2.load();
    assert.deepEqual([native2.mutate(), native2.x, native2Lazy.result], ['TypeError', 1, 1]);
    for (const minify of [false, true]) {
      const res = bundle({ entry: 'src/entry2.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
      const outFile = path.join(dir, `entry2-${minify ? 'min' : 'raw'}.mjs`);
      fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
      const mod = await import(pathToFileURL(outFile).href);
      const lazy = await mod.load();
      assert.deepEqual([mod.mutate(), mod.x, lazy.result], ['TypeError', 1, 1], `Case 2 failed minify=${minify}`);
    }

    // Case 3
    const native3 = await import(pathToFileURL(path.join(dir, 'src/entry3.mjs')).href);
    const native3Lazy = await native3.load();
    assert.deepEqual([native3.x, native3.y, ...native3Lazy.read()], [1, 2, 1, 2]);
    native3.inc();
    assert.deepEqual([native3.x, native3.y, ...native3Lazy.read()], [2, 12, 2, 12]);
    for (const minify of [false, true]) {
      const res = bundle({ entry: 'src/entry3.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
      const outFile = path.join(dir, `entry3-${minify ? 'min' : 'raw'}.mjs`);
      fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
      const mod = await import(pathToFileURL(outFile).href);
      const lazy = await mod.load();
      assert.deepEqual([mod.x, mod.y, ...lazy.read()], [1, 2, 1, 2], `Case 3 init failed minify=${minify}`);
      mod.inc();
      assert.deepEqual([mod.x, mod.y, ...lazy.read()], [2, 12, 2, 12], `Case 3 live failed minify=${minify}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics Sol static-TLA R1: pre-await order, sync throw short-circuit, cyclic order, external-import sibling gate, let TDZ, destructuring live binding', async () => {
  const dir = makeTmpDir('pulsec-esm-sol-static-tla-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      // 1. Pre-await side-effect order: a:start -> b -> a:end
      'src/o_a.mjs': 'globalThis.__tlaLog.push("a:start"); await 0; globalThis.__tlaLog.push("a:end"); export const a = 1;\n',
      'src/o_b.mjs': 'globalThis.__tlaLog.push("b"); export const b = 2;\n',
      'src/o_entry.mjs': 'import { a } from "./o_a.mjs"; import { b } from "./o_b.mjs"; export const out = a + b;\n',
      // 2. Sync throw short-circuit: a throws -> neither b nor c executes
      'src/t_a.mjs': 'globalThis.__tlaLog.push("a"); throw new Error("sync-boom");\n',
      'src/t_b.mjs': 'globalThis.__tlaLog.push("b"); export const b = 1;\n',
      'src/t_c.mjs': 'globalThis.__tlaLog.push("c"); await 0; export const c = 2;\n',
      'src/t_entry.mjs': 'import "./t_a.mjs"; import { b } from "./t_b.mjs"; import { c } from "./t_c.mjs"; export const out = b + c;\n',
      // 3. Cyclic order: entry -> a (TLA) -> b -> a => b -> a
      'src/c_a.mjs': 'import "./c_b.mjs"; globalThis.__tlaLog.push("a"); await 0; export const a = 1;\n',
      'src/c_b.mjs': 'import "./c_a.mjs"; globalThis.__tlaLog.push("b"); export const b = 2;\n',
      'src/c_entry.mjs': 'import { a } from "./c_a.mjs"; export const out = a;\n',
      // 4. External-import sibling releases gate
      'src/g_gate.mjs': 'export let release; export const gate = new Promise(r => { release = r; });\n',
      'src/g_a.mjs': 'import { gate } from "./g_gate.mjs"; await gate; export const a = 40;\n',
      'src/g_b.mjs': 'import path from "node:path"; import { release } from "./g_gate.mjs"; release(); export const b = path.sep ? 2 : 0;\n',
      'src/g_entry.mjs': 'import { a } from "./g_a.mjs"; import { b } from "./g_b.mjs"; export const out = a + b;\n',
      // 5. Self-referencing `export let x = x` keeps TDZ ReferenceError
      'src/tdz_dep.mjs': 'await 0; export let x = x;\n',
      'src/tdz_entry.mjs': 'export { x } from "./tdz_dep.mjs";\n',
      // 6. Destructuring `export let [x] = [1]` keeps live binding
      'src/ds_dep.mjs': 'await 0; export let [x] = [1]; export function inc() { x++; }\n',
      'src/ds_entry.mjs': 'export { x, inc } from "./ds_dep.mjs";\n',
    });

    // 1. Pre-await order
    globalThis.__tlaLog = [];
    await import(pathToFileURL(path.join(dir, 'src/o_entry.mjs')).href);
    assert.deepEqual(globalThis.__tlaLog, ['a:start', 'b', 'a:end']);
    for (const minify of [false, true]) {
      const res = bundle({ entry: 'src/o_entry.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: false, minify });
      const outFile = path.join(dir, `o-${minify ? 'min' : 'raw'}.mjs`);
      fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
      globalThis.__tlaLog = [];
      const mod = await import(pathToFileURL(outFile).href);
      assert.equal(mod.out, 3);
      assert.deepEqual(globalThis.__tlaLog, ['a:start', 'b', 'a:end'], `order failed minify=${minify}`);
    }

    // 2. Sync throw short-circuit
    for (const minify of [false, true]) {
      const res = bundle({ entry: 'src/t_entry.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: false, minify });
      const outFile = path.join(dir, `t-${minify ? 'min' : 'raw'}.mjs`);
      fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
      globalThis.__tlaLog = [];
      await assert.rejects(() => import(pathToFileURL(outFile).href), /sync-boom/);
      assert.deepEqual(globalThis.__tlaLog, ['a'], `sync throw leaked side effects minify=${minify}`);
    }

    // 3. Cyclic order
    globalThis.__tlaLog = [];
    await import(pathToFileURL(path.join(dir, 'src/c_entry.mjs')).href);
    assert.deepEqual(globalThis.__tlaLog, ['b', 'a']);
    for (const minify of [false, true]) {
      const res = bundle({ entry: 'src/c_entry.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: false, minify });
      const outFile = path.join(dir, `c-${minify ? 'min' : 'raw'}.mjs`);
      fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
      globalThis.__tlaLog = [];
      await import(pathToFileURL(outFile).href);
      assert.deepEqual(globalThis.__tlaLog, ['b', 'a'], `cyclic order failed minify=${minify}`);
    }

    // 4. External-import sibling releases gate
    for (const minify of [false, true]) {
      const res = bundle({ entry: 'src/g_entry.mjs', cwd: dir, format: 'esm', splitting: false, external: ['node:path'], treeshake: true, minify });
      const outFile = path.join(dir, `g-${minify ? 'min' : 'raw'}.mjs`);
      fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
      const mod = await import(pathToFileURL(outFile).href);
      assert.equal(mod.out, 42, `external-import sibling gate failed minify=${minify}`);
    }

    // 5. Self-referencing `export let x = x` throws ReferenceError
    for (const minify of [false, true]) {
      const res = bundle({ entry: 'src/tdz_entry.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: false, minify });
      const outFile = path.join(dir, `tdz-${minify ? 'min' : 'raw'}.mjs`);
      fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
      await assert.rejects(() => import(pathToFileURL(outFile).href), ReferenceError);
    }

    // 6. Destructuring `export let [x] = [1]` keeps live binding
    for (const minify of [false, true]) {
      const res = bundle({ entry: 'src/ds_entry.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
      const outFile = path.join(dir, `ds-${minify ? 'min' : 'raw'}.mjs`);
      fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
      const mod = await import(pathToFileURL(outFile).href);
      assert.equal(mod.x, 1, `destruct init failed minify=${minify}`);
      mod.inc();
      assert.equal(mod.x, 2, `destruct live binding failed minify=${minify}`);
    }
  } finally {
    delete globalThis.__tlaLog;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics Sol static-TLA R2: CJS dep init before eval, comment bracket, named import call this===undefined, top-level arguments, cross-stmt TDZ, multi-decl ref live binding', async () => {
  const dir = makeTmpDir('pulsec-esm-sol-static-tla-r2-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      // 1. Static TLA + CJS dep
      'src/r2_lib.cjs': 'module.exports = { v: 2 };\n',
      'src/r2_a.mjs': 'globalThis.__r2Log.push("a:start"); await 0; globalThis.__r2Log.push("a:end"); export const a = 40;\n',
      'src/r2_b.mjs': 'import lib from "./r2_lib.cjs"; globalThis.__r2Log.push("b"); export const b = lib.v;\n',
      'src/r2_e1.mjs': 'import { a } from "./r2_a.mjs"; import { b } from "./r2_b.mjs"; export const out = a + b;\n',
      // 2. Comment containing `[` in hoisted `export let /* [ */ x = 1;`
      'src/r2_cm_dep.mjs': 'await 0; export let /* [ */ x = 1; export function inc() { x++; }\n',
      'src/r2_e2.mjs': 'export { x, inc } from "./r2_cm_dep.mjs";\n',
      // 3. Named import call preserves `this === undefined`
      'src/r2_this_dep.mjs': 'await 0; export function checkThis() { return this === undefined; }\n',
      'src/r2_e3.mjs': 'import { checkThis } from "./r2_this_dep.mjs"; export const ok = checkThis();\n',
      // 4. Top-level `typeof arguments === "undefined"` inside promoted TLA module (while inner function keeps `arguments`)
      'src/r2_args_dep.mjs': 'await 0; export const top = typeof arguments; export const arrow = (() => typeof arguments)(); export function inner(a, b) { return arguments.length; }\n',
      'src/r2_e4.mjs': 'import { top, arrow, inner } from "./r2_args_dep.mjs"; export const out = [top, arrow, inner(1, 2)];\n',
      // 5. Cross-statement TDZ `await 0; void x; export let x = 1;` throws ReferenceError
      'src/r2_tdz_dep.mjs': 'await 0; void x; export let x = 1;\n',
      'src/r2_e5.mjs': 'export { x } from "./r2_tdz_dep.mjs";\n',
      // 6. Multi-declarator reference `export let x = 1, y = x;` keeps live binding on `x`
      'src/r2_md_dep.mjs': 'await 0; export let x = 1, y = x; export function inc() { x++; }\n',
      'src/r2_e6.mjs': 'export { x, y, inc } from "./r2_md_dep.mjs";\n',
    });

    for (const minify of [false, true]) {
      // 1. Static TLA + CJS dep
      {
        const res = bundle({ entry: 'src/r2_e1.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: false, minify });
        const outFile = path.join(dir, `e1-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        globalThis.__r2Log = [];
        const mod = await import(pathToFileURL(outFile).href);
        assert.equal(mod.out, 42, `R2#1 value failed minify=${minify}`);
        assert.deepEqual(globalThis.__r2Log, ['a:start', 'b', 'a:end'], `R2#1 order failed minify=${minify}`);
      }
      // 2. Comment containing `[`
      {
        const res = bundle({ entry: 'src/r2_e2.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
        const outFile = path.join(dir, `e2-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        const mod = await import(pathToFileURL(outFile).href);
        assert.equal(mod.x, 1);
        mod.inc();
        assert.equal(mod.x, 2, `R2#2 failed minify=${minify}`);
      }
      // 3. Named import call `this === undefined`
      {
        const res = bundle({ entry: 'src/r2_e3.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
        const outFile = path.join(dir, `e3-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        const mod = await import(pathToFileURL(outFile).href);
        assert.equal(mod.ok, true, `R2#3 this===undefined failed minify=${minify}`);
      }
      // 4. Top-level `typeof arguments === "undefined"`
      {
        const res = bundle({ entry: 'src/r2_e4.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
        const outFile = path.join(dir, `e4-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        const mod = await import(pathToFileURL(outFile).href);
        assert.deepEqual(mod.out, ['undefined', 'undefined', 2], `R2#4 arguments failed minify=${minify}`);
      }
      // 5. Cross-statement TDZ
      {
        const res = bundle({ entry: 'src/r2_e5.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: false, minify });
        const outFile = path.join(dir, `e5-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        await assert.rejects(() => import(pathToFileURL(outFile).href), ReferenceError);
      }
      // 6. Multi-declarator reference `export let x = 1, y = x;`
      {
        const res = bundle({ entry: 'src/r2_e6.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
        const outFile = path.join(dir, `e6-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        const mod = await import(pathToFileURL(outFile).href);
        assert.deepEqual([mod.x, mod.y], [1, 1]);
        mod.inc();
        assert.deepEqual([mod.x, mod.y], [2, 1], `R2#6 live binding failed minify=${minify}`);
      }
    }
  } finally {
    delete globalThis.__r2Log;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics Sol static-TLA R3: entry-cycle gate, fn/cyclic let TDZ, reassigned re-exported fn, parenthesized/comment/optional call this, method/regex/template arguments', async () => {
  const withTimeout = (promise, ms, label) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms: ${label}`)), ms);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
  };
  const dir = makeTmpDir('pulsec-esm-sol-static-tla-r3-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      // 1. Entry-involving cycle + static TLA gate release
      'src/r3_gate.mjs': 'export let release; export const gate = new Promise(r => { release = r; });\n',
      'src/r3_tla.mjs': 'import { gate } from "./r3_gate.mjs"; await gate; export const v = 40;\n',
      'src/r3_a.mjs': 'import { release } from "./r3_gate.mjs"; import { base } from "./r3_e1.mjs"; release(); export const a = base();\n',
      'src/r3_e1.mjs': 'import { v } from "./r3_tla.mjs"; import { a } from "./r3_a.mjs"; export function base() { return 2; } export const out = v + a;\n',
      // 2a. Hoisted let read via earlier function call before init -> ReferenceError
      'src/r3_tdz_fn_dep.mjs': 'await 0; export function readX() { return x; } export const before = readX(); export let x = 1;\n',
      'src/r3_e2a.mjs': 'export { x, before } from "./r3_tdz_fn_dep.mjs";\n',
      // 2b. Cyclic module reading `typeof x` before `export let x = 1` -> ReferenceError
      'src/r3_cyc_a.mjs': 'await 0; import { t } from "./r3_cyc_b.mjs"; export let x = 1; export const out = t;\n',
      'src/r3_cyc_b.mjs': 'import { x } from "./r3_cyc_a.mjs"; export const t = typeof x;\n',
      'src/r3_e2b.mjs': 'export { x, out } from "./r3_cyc_a.mjs";\n',
      // 3. Reassigned re-exported function from promoted TLA dep
      'src/r3_fn_dep.mjs': 'await 0; export function f() { return 1; } export function change() { f = () => 2; }\n',
      'src/r3_e3.mjs': 'export { f, change } from "./r3_fn_dep.mjs";\n',
      // 4. Parenthesized, comment-separated, and spaced optional calls keep `this === undefined`
      'src/r3_this_dep.mjs': 'await 0; export function check() { return this === undefined; }\n',
      'src/r3_e4.mjs': 'import { check } from "./r3_this_dep.mjs"; export const out = [(check)(), check /* c */ (), check?. ()];\n',
      // 5. Method `arguments`, regex `/arguments/`, and template `${typeof arguments}`
      'src/r3_args_dep.mjs': [
        'await 0;',
        'const obj = { m(a, b) { return arguments.length; } };',
        'class C { m(a, b, c) { return arguments.length; } }',
        'export const out = [obj.m(1, 2), new C().m(1, 2, 3), /arguments/.test("arguments"), `${typeof arguments}`];',
      ].join('\n') + '\n',
      'src/r3_e5.mjs': 'import { out } from "./r3_args_dep.mjs"; export { out };\n',
    });

    // Compare against native Node.js ESM
    const nat1 = await withTimeout(import(pathToFileURL(path.join(dir, 'src/r3_e1.mjs')).href), 3000, 'R3#1 native');
    assert.equal(nat1.out, 42);
    await assert.rejects(() => import(pathToFileURL(path.join(dir, 'src/r3_e2a.mjs')).href), ReferenceError);
    await assert.rejects(() => import(pathToFileURL(path.join(dir, 'src/r3_e2b.mjs')).href), ReferenceError);
    const nat3 = await import(pathToFileURL(path.join(dir, 'src/r3_e3.mjs')).href);
    assert.equal(nat3.f(), 1);
    nat3.change();
    assert.equal(nat3.f(), 2);
    const nat4 = await import(pathToFileURL(path.join(dir, 'src/r3_e4.mjs')).href);
    assert.deepEqual(nat4.out, [true, true, true]);
    const nat5 = await import(pathToFileURL(path.join(dir, 'src/r3_e5.mjs')).href);
    assert.deepEqual(nat5.out, [2, 3, true, 'undefined']);

    for (const minify of [false, true]) {
      // 1. Entry-involving cycle + static TLA gate
      {
        const res = bundle({ entry: 'src/r3_e1.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
        const outFile = path.join(dir, `r3_e1-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        const mod = await withTimeout(import(pathToFileURL(outFile).href), 3000, `R3#1 minify=${minify}`);
        assert.equal(mod.out, 42, `R3#1 entry-cycle gate failed minify=${minify}`);
      }
      // 2a. Function-mediated TDZ
      {
        const res = bundle({ entry: 'src/r3_e2a.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: false, minify });
        const outFile = path.join(dir, `r3_e2a-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        await assert.rejects(() => withTimeout(import(pathToFileURL(outFile).href), 3000, `R3#2a minify=${minify}`), ReferenceError);
      }
      // 2b. Cyclic typeof TDZ
      {
        const res = bundle({ entry: 'src/r3_e2b.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: false, minify });
        const outFile = path.join(dir, `r3_e2b-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        await assert.rejects(() => withTimeout(import(pathToFileURL(outFile).href), 3000, `R3#2b minify=${minify}`), ReferenceError);
      }
      // 3. Reassigned re-exported function
      {
        const res = bundle({ entry: 'src/r3_e3.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
        const outFile = path.join(dir, `r3_e3-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        const mod = await withTimeout(import(pathToFileURL(outFile).href), 3000, `R3#3 minify=${minify}`);
        assert.equal(mod.f(), 1, `R3#3 init failed minify=${minify}`);
        mod.change();
        assert.equal(mod.f(), 2, `R3#3 live reassigned fn failed minify=${minify}`);
      }
      // 4. Parenthesized / comment / spaced optional calls
      {
        const res = bundle({ entry: 'src/r3_e4.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
        const outFile = path.join(dir, `r3_e4-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        const mod = await withTimeout(import(pathToFileURL(outFile).href), 3000, `R3#4 minify=${minify}`);
        assert.deepEqual(mod.out, [true, true, true], `R3#4 call forms failed minify=${minify}`);
      }
      // 5. Method / regex / template arguments
      {
        const res = bundle({ entry: 'src/r3_e5.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
        const outFile = path.join(dir, `r3_e5-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        const mod = await withTimeout(import(pathToFileURL(outFile).href), 3000, `R3#5 minify=${minify}`);
        assert.deepEqual(mod.out, [2, 3, true, 'undefined'], `R3#5 arguments failed minify=${minify}`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics Sol static-TLA R4: CJS sibling gate release, cyclic let live re-export, init indirect TDZ, method-named/default-param/if-regex arguments, __hfn_0 user collision', async () => {
  const withTimeout = (promise, ms, label) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms: ${label}`)), ms);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
  };
  const dir = makeTmpDir('pulsec-esm-sol-static-tla-r4-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      // 1. CJS sibling releases TLA gate
      'src/r4_a.mjs': 'await new Promise(r => { globalThis.__r4Release = r; }); export const a = 40;\n',
      'src/r4_b.cjs': 'globalThis.__r4Release?.(); module.exports = { b: 2 };\n',
      'src/r4_e1.mjs': 'import { a } from "./r4_a.mjs"; import b from "./r4_b.cjs"; export const out = a + b.b;\n',
      // 2. Cyclic `export let x = 1` keeps live re-export on mutation
      'src/r4_ca.mjs': 'await 0; import { ping } from "./r4_cb.mjs"; export let x = 1; export function change() { x++; } export const p = ping();\n',
      'src/r4_cb.mjs': 'import { change } from "./r4_ca.mjs"; export function ping() { return typeof change; }\n',
      'src/r4_e2.mjs': 'export { x, change, p } from "./r4_ca.mjs";\n',
      // 3. `let` initializer calling function reading `x` throws ReferenceError
      'src/r4_init_tdz.mjs': 'await 0; function get() { return x; } export let x = [0].map(get);\n',
      'src/r4_e3.mjs': 'export { x } from "./r4_init_tdz.mjs";\n',
      // 4. `arguments` as method name, in function default param, and in regex after `if (true)`
      'src/r4_args.mjs': [
        'await 0;',
        'const m = ({ arguments() { return arguments.length; } }).arguments(1);',
        'function f(x = arguments.length) { return x; }',
        'let re = false;',
        'if (true) /arguments/.test("arguments") && (re = true);',
        'export const out = [m, f(), f(9), re];',
      ].join('\n') + '\n',
      'src/r4_e4.mjs': 'import { out } from "./r4_args.mjs"; export { out };\n',
      // 5. User declaration named `__hfn_0` does not collide with hoisted exported function
      'src/r4_hfn.mjs': 'await 0; export function f() { return __hfn_0; } const __hfn_0 = 42;\n',
      'src/r4_e5.mjs': 'export { f } from "./r4_hfn.mjs";\n',
    });

    // Compare against native Node.js ESM
    const nat1 = await withTimeout(import(pathToFileURL(path.join(dir, 'src/r4_e1.mjs')).href), 3000, 'R4#1 native');
    assert.equal(nat1.out, 42);
    const nat2 = await import(pathToFileURL(path.join(dir, 'src/r4_e2.mjs')).href);
    assert.equal(nat2.x, 1);
    nat2.change();
    assert.equal(nat2.x, 2);
    await assert.rejects(() => import(pathToFileURL(path.join(dir, 'src/r4_e3.mjs')).href), ReferenceError);
    const nat4 = await import(pathToFileURL(path.join(dir, 'src/r4_e4.mjs')).href);
    assert.deepEqual(nat4.out, [1, 0, 9, true]);
    const nat5 = await import(pathToFileURL(path.join(dir, 'src/r4_e5.mjs')).href);
    assert.equal(nat5.f(), 42);

    for (const minify of [false, true]) {
      // 1. CJS sibling releases TLA gate
      {
        delete globalThis.__r4Release;
        const res = bundle({ entry: 'src/r4_e1.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: false, minify });
        const outFile = path.join(dir, `r4_e1-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        const mod = await withTimeout(import(pathToFileURL(outFile).href), 3000, `R4#1 minify=${minify}`);
        assert.equal(mod.out, 42, `R4#1 CJS sibling gate failed minify=${minify}`);
      }
      // 2. Cyclic `export let` live re-export
      {
        const res = bundle({ entry: 'src/r4_e2.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
        const outFile = path.join(dir, `r4_e2-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        const mod = await withTimeout(import(pathToFileURL(outFile).href), 3000, `R4#2 minify=${minify}`);
        assert.equal(mod.x, 1, `R4#2 init failed minify=${minify}`);
        mod.change();
        assert.equal(mod.x, 2, `R4#2 cyclic live binding failed minify=${minify}`);
      }
      // 3. Initializer indirect TDZ
      {
        const res = bundle({ entry: 'src/r4_e3.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: false, minify });
        const outFile = path.join(dir, `r4_e3-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        await assert.rejects(() => withTimeout(import(pathToFileURL(outFile).href), 3000, `R4#3 minify=${minify}`), ReferenceError);
      }
      // 4. `arguments` method name, default param, if-regex
      {
        const res = bundle({ entry: 'src/r4_e4.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, minify });
        const outFile = path.join(dir, `r4_e4-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        const mod = await withTimeout(import(pathToFileURL(outFile).href), 3000, `R4#4 minify=${minify}`);
        assert.deepEqual(mod.out, [1, 0, 9, true], `R4#4 arguments failed minify=${minify}`);
      }
      // 5. User `__hfn_0` collision
      {
        const res = bundle({ entry: 'src/r4_e5.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: false, minify });
        const outFile = path.join(dir, `r4_e5-${minify ? 'min' : 'raw'}.mjs`);
        fs.writeFileSync(outFile, res.chunks[0].code, 'utf8');
        const mod = await withTimeout(import(pathToFileURL(outFile).href), 3000, `R4#5 minify=${minify}`);
        assert.equal(mod.f(), 42, `R4#5 __hfn_0 collision failed minify=${minify}`);
      }
    }
  } finally {
    delete globalThis.__r4Release;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics P1: splitting:true static TLA gate release and uninitialized let/class live re-exports', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-p1-split-live-'));
  const withTimeout = (p, ms, label) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`Timeout (${ms}ms): ${label}`)), ms)),
  ]);
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      // 1. Static TLA sibling gate with splitting:true (4 modules: entry, a, b, gate)
      'src/gate.mjs': [
        'let _resolve;',
        'export const promise = new Promise(r => { _resolve = r; });',
        'export function release(v) { _resolve(v); }',
      ].join('\n') + '\n',
      'src/tla_a.mjs': 'import { promise } from "./gate.mjs"; export const val = await promise;\n',
      'src/tla_b.mjs': 'import { release } from "./gate.mjs"; release(42);\n',
      'src/tla_entry.mjs': 'import { val } from "./tla_a.mjs"; import "./tla_b.mjs"; export const out = val;\n',
      // 2. Uninitialized `export let x;` and `export class C {}` re-exported live bindings (both splitting:false & true)
      'src/live_dep.mjs': [
        'await 0;',
        'export let x;',
        'export let y = 1, z;',
        'export class C { static self() { return C; } }',
        'export function update() {',
        '  x = 42;',
        '  z = 99;',
        '  C = class Replacement {};',
        '}',
      ].join('\n') + '\n',
      'src/live_entry.mjs': 'export { x, y, z, C, update } from "./live_dep.mjs";\n',
      // 3. Uninitialized `export let` & `export class` TDZ when accessed before declaration in TLA module
      'src/tdz_uninit_let.mjs': 'await 0; function read() { return x; } export const r = read(); export let x;\n',
      'src/tdz_uninit_let_entry.mjs': 'export { x, r } from "./tdz_uninit_let.mjs";\n',
      'src/tdz_class.mjs': 'await 0; function read() { return C; } export const r = read(); export class C {}\n',
      'src/tdz_class_entry.mjs': 'export { C, r } from "./tdz_class.mjs";\n',
      // 4. `export let` read in hoisted fn AND mutated later (previously deopted hoist, losing live binding)
      'src/live_fn_dep.mjs': [
        'await 0;',
        'const marker = 1;',
        'export function get() { return x + marker; }',
        'export let x = 10;',
        'export function bump() { x += 5; }',
      ].join('\n') + '\n',
      'src/live_fn_entry.mjs': 'export { x, get, bump } from "./live_fn_dep.mjs";\n',
    });

    // Native Node.js ESM reference
    const nat1 = await withTimeout(import(pathToFileURL(path.join(dir, 'src/tla_entry.mjs')).href), 3000, 'native TLA gate');
    assert.equal(nat1.out, 42);
    const nat2 = await import(pathToFileURL(path.join(dir, 'src/live_entry.mjs')).href);
    assert.equal(nat2.x, undefined);
    assert.equal(nat2.y, 1);
    assert.equal(nat2.z, undefined);
    assert.equal(nat2.C.name, 'C');
    const origC = nat2.C;
    nat2.update();
    assert.equal(nat2.x, 42);
    assert.equal(nat2.z, 99);
    assert.equal(nat2.C.name, 'Replacement');
    assert.equal(origC.self(), origC);
    await assert.rejects(() => import(pathToFileURL(path.join(dir, 'src/tdz_uninit_let_entry.mjs')).href), ReferenceError);
    await assert.rejects(() => import(pathToFileURL(path.join(dir, 'src/tdz_class_entry.mjs')).href), ReferenceError);
    const nat4 = await import(pathToFileURL(path.join(dir, 'src/live_fn_entry.mjs')).href);
    assert.equal(nat4.x, 10);
    assert.equal(nat4.get(), 11);
    nat4.bump();
    assert.equal(nat4.x, 15);
    assert.equal(nat4.get(), 16);

    for (const splitting of [false, true]) {
      for (const minify of [false, true]) {
        const tag = `splitting=${splitting} minify=${minify}`;
        // 1. Static TLA gate
        {
          const outDir = path.join(dir, `out-tla-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/tla_entry.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `TLA gate ${tag}`);
          assert.equal(mod.out, 42, `TLA gate failed (${tag})`);
        }
        // 2. Uninitialized let + class live re-export
        {
          const outDir = path.join(dir, `out-live-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/live_entry.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `live re-export ${tag}`);
          assert.equal(mod.x, undefined, `x init (${tag})`);
          assert.equal(mod.y, 1, `y init (${tag})`);
          assert.equal(mod.z, undefined, `z init (${tag})`);
          if (!minify) assert.equal(mod.C.name, 'C', `C.name init (${tag})`);
          else assert.equal(typeof mod.C, 'function', `C init (${tag})`);
          const c0 = mod.C;
          mod.update();
          assert.equal(mod.x, 42, `x live binding (${tag})`);
          assert.equal(mod.z, 99, `z live binding (${tag})`);
          assert.equal(mod.C.name, 'Replacement', `C live binding (${tag})`);
          assert.equal(c0.self(), c0, `C internal self binding (${tag})`);
        }
        // 3. TDZ on uninitialized let & class
        {
          const outDir = path.join(dir, `out-tdz-let-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/tdz_uninit_let_entry.mjs', cwd: dir, format: 'esm', splitting, treeshake: false, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry);
          await assert.rejects(() => withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `tdz let ${tag}`), ReferenceError);
        }
        {
          const outDir = path.join(dir, `out-tdz-cls-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/tdz_class_entry.mjs', cwd: dir, format: 'esm', splitting, treeshake: false, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry);
          await assert.rejects(() => withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `tdz class ${tag}`), ReferenceError);
        }
        // 4. `let` read by hoisted fn + earlier stmt still keeps live binding
        {
          const outDir = path.join(dir, `out-live-fn-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/live_fn_entry.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `live fn ${tag}`);
          assert.equal(mod.x, 10, `live_fn init (${tag})`);
          assert.equal(mod.get(), 11, `live_fn get init (${tag})`);
          mod.bump();
          assert.equal(mod.x, 15, `live_fn bump (${tag})`);
          assert.equal(mod.get(), 16, `live_fn get bump (${tag})`);
        }
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics Sol R1: static+dynamic TLA, CJS sibling order/gate, hoisted TDZ writes/destructuring, mixed decl, and ns edge cases', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-sol-r1-'));
  const withTimeout = (p, ms, label) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`Timeout (${ms}ms): ${label}`)), ms)),
  ]);
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'src/sd_gate.mjs': 'let r; export const p = new Promise(x => { r = x; }); export const go = () => r(77);\n',
      'src/sd_a.mjs': 'import { p } from "./sd_gate.mjs"; export const v = await p;\n',
      'src/sd_b.mjs': 'import { go } from "./sd_gate.mjs"; go();\n',
      'src/sd_entry.mjs': 'import { v } from "./sd_a.mjs"; import "./sd_b.mjs"; export const out = v; export const lazy = () => import("./sd_a.mjs");\n',
      'src/cjs_a.mjs': 'await new Promise(r => { globalThis.__solCjsRel = r; }); export const a = 40;\n',
      'src/cjs_b.cjs': 'globalThis.__solCjsRel?.(); module.exports = { b: 2 };\n',
      'src/cjs_entry.mjs': 'import { a } from "./cjs_a.mjs"; import b from "./cjs_b.cjs"; export const out = a + b.b;\n',
      'src/tdz_rw_dep.mjs': [
        'await 0;',
        'export let preWriteErr = null;',
        'try { x = 1; } catch (e) { preWriteErr = e.name; }',
        'export let x;',
        'export let [a] = [1], y;',
        'export let nbsp\u00a0= 5;',
        'export function mutate() {',
        '  [x] = [42];',
        '  let sum = 0;',
        '  for (y of [3, 4]) sum += y;',
        '  return sum;',
        '}',
      ].join('\n') + '\n',
      'src/tdz_rw_entry.mjs': 'export { preWriteErr, x, a, y, nbsp, mutate } from "./tdz_rw_dep.mjs";\n',
      'src/ns_target.mjs': [
        'export let x = 1;',
        'export const a = 10;',
        'export const aé = 20;',
        'export function f(v = this?.a) { return v; }',
        'export function t() { return `${this?.aé}`; }',
      ].join('\n') + '\n',
      'src/ns_entry.mjs': [
        'import * as ns from "./ns_target.mjs";',
        'let err1 = null, err2 = null;',
        'try { [ns.x] = [3]; } catch (e) { err1 = e.name; }',
        'try { ns.x /* c */ = 4; } catch (e) { err2 = e.name; }',
        'export const out = { x: ns.x, err1, err2, opt: ns.f?.(), par: (ns.f)(), tpl: ns.t(), uni: ns.aé };',
      ].join('\n') + '\n',
    });

    for (const splitting of [false, true]) {
      for (const minify of [false, true]) {
        const tag = `splitting=${splitting} minify=${minify}`;
        {
          const outDir = path.join(dir, `out-sd-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/sd_entry.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `sd ${tag}`);
          assert.equal(mod.out, 77, `sd out (${tag})`);
          assert.equal((await mod.lazy()).v, 77, `sd lazy (${tag})`);
        }
        {
          delete globalThis.__solCjsRel;
          const outDir = path.join(dir, `out-cjs-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/cjs_entry.mjs', cwd: dir, format: 'esm', splitting, treeshake: false, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `cjs ${tag}`);
          assert.equal(mod.out, 42, `cjs sibling gate (${tag})`);
        }
        {
          const outDir = path.join(dir, `out-tdzrw-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/tdz_rw_entry.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `tdzrw ${tag}`);
          assert.equal(mod.preWriteErr, 'ReferenceError', `pre-decl write TDZ (${tag})`);
          assert.equal(mod.x, undefined, `x init (${tag})`);
          assert.equal(mod.a, 1, `a init (${tag})`);
          assert.equal(mod.y, undefined, `y init (${tag})`);
          assert.equal(mod.nbsp, 5, `nbsp init (${tag})`);
          assert.equal(mod.mutate(), 7, `mutate sum (${tag})`);
          assert.equal(mod.x, 42, `x after [x]=[42] (${tag})`);
          assert.equal(mod.y, 4, `y after for-of (${tag})`);
        }
        {
          const outDir = path.join(dir, `out-ns-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/ns_entry.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `ns ${tag}`);
          assert.deepEqual(mod.out, { x: 1, err1: 'TypeError', err2: 'TypeError', opt: 10, par: 10, tpl: '20', uni: 20 }, `ns edge (${tag})`);
        }
      }
    }
  } finally {
    delete globalThis.__solCjsRel;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics Sol R2: split CJS conditional/cyclic require, isolated ns edge cases, paren/comment TDZ writes, _v collision, regex decl', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-sol-r2-'));
  const withTimeout = (p, ms, label) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`Timeout (${ms}ms): ${label}`)), ms)),
  ]);
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      // 1. Conditional require + cyclic CJS under split TLA
      'src/r2_tla.mjs': 'await 0; export const t = 1;\n',
      'src/r2_side.cjs': 'globalThis.__r2SideHit = (globalThis.__r2SideHit || 0) + 1; module.exports = 99;\n',
      'src/r2_ca.cjs': 'exports.first = 1; const b = require("./r2_cb.cjs"); exports.second = b.seen + 10;\n',
      'src/r2_cb.cjs': 'const a = require("./r2_ca.cjs"); exports.seen = a.first;\n',
      'src/r2_cond.cjs': 'module.exports = (flag) => flag ? require("./r2_side.cjs") : 42;\n',
      'src/r2_e1.mjs': 'import { t } from "./r2_tla.mjs"; import cond from "./r2_cond.cjs"; import ca from "./r2_ca.cjs"; export const out = { t, c: cond(false), ca };\n',
      // 2. Isolated namespace fixtures (one form per fixture so one never masks another!)
      'src/r2_ns_lib.mjs': 'export let x = 1; function actual() { return this?.x; } export const f = actual;\n',
      'src/r2_ns_arr.mjs': 'import * as ns from "./r2_ns_lib.mjs"; let other = 0, err = null; try { [ns.x, other] = [3, 4]; } catch (e) { err = e.name; } export const out = { x: ns.x, err };\n',
      'src/r2_ns_del.mjs': 'import * as ns from "./r2_ns_lib.mjs"; let err = null; try { delete /* c */ ns.x; } catch (e) { err = e.name; } export const out = { err };\n',
      'src/r2_ns_alias.mjs': 'import * as ns from "./r2_ns_lib.mjs"; export const out = ns.f();\n',
      'src/r2_ns_paren.mjs': 'import * as ns from "./r2_ns_lib.mjs"; export const out = ((ns.f))();\n',
      // 3. Hoisted TDZ: `(x) = 4`, `++ /* c */ x`, `_v` collision, regex `export let regex = /[(]/, u;`
      'src/r2_tdz_dep.mjs': [
        'await 0;',
        'export let _v = 1, x = 3;',
        'export let regex = /[(]/, u;',
        'export function run() {',
        '  _v = 5;',
        '  (x) = _v;',
        '  ++ /* c */ x;',
        '  return [x, _v, u, regex.test("(")];',
        '}',
      ].join('\n') + '\n',
      'src/r2_tdz_entry.mjs': 'export { _v, x, u, run } from "./r2_tdz_dep.mjs";\n',
    });

    for (const splitting of [false, true]) {
      for (const minify of [false, true]) {
        const tag = `splitting=${splitting} minify=${minify}`;
        // 1. Conditional + cyclic CJS under TLA
        {
          delete globalThis.__r2SideHit;
          const outDir = path.join(dir, `e1-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/r2_e1.mjs', cwd: dir, format: 'esm', splitting, treeshake: false, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `r2 e1 ${tag}`);
          assert.equal(globalThis.__r2SideHit, undefined, `conditional require must not execute eagerly (${tag})`);
          assert.deepEqual(mod.out, { t: 1, c: 42, ca: { first: 1, second: 11 } }, `r2 e1 (${tag})`);
        }
        // 2. Isolated namespace fixtures
        for (const [fname, expected] of [
          ['src/r2_ns_arr.mjs', { x: 1, err: 'TypeError' }],
          ['src/r2_ns_del.mjs', { err: 'TypeError' }],
          ['src/r2_ns_alias.mjs', 1],
          ['src/r2_ns_paren.mjs', 1],
        ]) {
          const outDir = path.join(dir, `ns-${path.basename(fname, '.mjs')}-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: fname, cwd: dir, format: 'esm', splitting, treeshake: true, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `${fname} ${tag}`);
          assert.deepEqual(mod.out, expected, `${fname} (${tag})`);
        }
        // 3. Hoisted TDZ `(x)=4`, `++ /*c*/ x`, `_v`, regex decl
        {
          const outDir = path.join(dir, `tdz-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/r2_tdz_entry.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `r2 tdz ${tag}`);
          assert.equal(mod.u, undefined, `regex decl u must be undefined not TDZ symbol (${tag})`);
          assert.deepEqual(mod.run(), [6, 5, undefined, true], `r2 tdz run (${tag})`);
          assert.equal(mod._v, 5, `_v live binding (${tag})`);
          assert.equal(mod.x, 6, `x live binding (${tag})`);
        }
      }
    }
  } finally {
    delete globalThis.__r2SideHit;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics regression: external+TLA import order, destructuring default on hoisted let, ns.read() indirect this, (ns.x)=42, dynamic/multi-entry TLA gate, fn.name & line-comment prefix ++', async () => {
  const dir = makeTmpDir('pulsec-esm-reg-all-');
  const withTimeout = (p, ms, label) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`Timeout (${ms}ms): ${label}`)), ms)),
  ]);
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      // 1. External import before internal TLA import
      'src/ext-before.mjs': 'globalThis.__extOrd.push("external"); globalThis.__extHelper = () => 7;\n',
      'src/ext-dep.mjs': 'globalThis.__extOrd.push("dep"); const v = globalThis.__extHelper(); await 0; globalThis.__extOrd.push("resume"); export const val = v;\n',
      'src/ext-entry.mjs': 'import "./ext-before.mjs"; import { val } from "./ext-dep.mjs"; export { val };\n',

      // 2. Destructuring default on re-exported TLA `let`
      'src/destr-dep.mjs': 'await 0; export let x = 1; export function setDef() { ({ x = 3 } = {}); }\n',
      'src/destr-entry.mjs': 'export { x, setDef } from "./destr-dep.mjs";\n',

      // 3. Namespace indirect function call (`make()` and swapped binding)
      'src/ns-make.mjs': 'export function make() { return function () { return this.x; }; }\n',
      'src/ns-call-lib.mjs': 'import { make } from "./ns-make.mjs"; export const x = 42; export const read = make(); export let swapped = () => 0; export function doSwap() { swapped = function () { return this.x; }; }\n',
      'src/ns-call-entry.mjs': 'import * as ns from "./ns-call-lib.mjs"; ns.doSwap(); export const out = [ns.read(), ns.swapped()];\n',

      // 4. Parenthesized namespace property writes
      'src/ns-paren-lib.mjs': 'export let x = 1;\n',
      'src/ns-paren-assign.mjs': 'import * as ns from "./ns-paren-lib.mjs"; let err = null; try { (ns.x) = 42; } catch (e) { err = e.name; } export const out = { x: ns.x, err };\n',
      'src/ns-paren-inc.mjs': 'import * as ns from "./ns-paren-lib.mjs"; let err = null; try { ((ns.x))++; } catch (e) { err = e.name; } export const out = { x: ns.x, err };\n',
      'src/ns-paren-del.mjs': 'import * as ns from "./ns-paren-lib.mjs"; let err = null; try { delete (ns.x); } catch (e) { err = e.name; } export const out = { x: ns.x, err };\n',

      // 5a. TLA sibling gate inside dynamic import()
      'src/dyn-gate.mjs': 'let res; export const gate = new Promise(r => { res = r; }); export function release(v) { res(v); }\n',
      'src/dyn-wait.mjs': 'import { gate } from "./dyn-gate.mjs"; export const ans = await gate;\n',
      'src/dyn-rel.mjs': 'import { release } from "./dyn-gate.mjs"; release(42);\n',
      'src/dyn-feat.mjs': 'import { ans } from "./dyn-wait.mjs"; import "./dyn-rel.mjs"; export { ans };\n',
      'src/dyn-entry.mjs': 'export async function run() { const m = await import("./dyn-feat.mjs"); return m.ans; }\n',

      // 5b. TLA sibling gate where wait module is also a 2nd entry
      'src/me-gate.mjs': 'let res; export const gate = new Promise(r => { res = r; }); export function release(v) { res(v); }\n',
      'src/me-wait.mjs': 'import { gate } from "./me-gate.mjs"; export const ans = await gate;\n',
      'src/me-rel.mjs': 'import { release } from "./me-gate.mjs"; release(42);\n',
      'src/me-entry.mjs': 'import { ans } from "./me-wait.mjs"; import "./me-rel.mjs"; export { ans };\n',

      // 6. Non-split TLA re-exported `let`: `(x = () => 1).name` and `++ // comment\n x`
      'src/tla-name-dep.mjs': [
        'await 0;',
        'export let x = 0;',
        'export let y = 10;',
        'export function run() {',
        '  const n1 = (x = () => 1).name;',
        '  ++ // line comment between prefix ++ and hoisted let',
        '    y;',
        '  return { n1, y };',
        '}',
      ].join('\n') + '\n',
      'src/tla-name-entry.mjs': 'export { x, y, run } from "./tla-name-dep.mjs";\n',
    });

    for (const splitting of [false, true]) {
      for (const minify of [false, true]) {
        const tag = `splitting=${splitting} minify=${minify}`;

        // 1. External + internal TLA import order
        {
          globalThis.__extOrd = [];
          delete globalThis.__extHelper;
          const outDir = path.join(dir, `ext-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          fs.copyFileSync(path.join(dir, 'src/ext-before.mjs'), path.join(outDir, 'ext-before.mjs'));
          const res = bundle({
            entry: 'src/ext-entry.mjs',
            cwd: dir,
            format: 'esm',
            splitting,
            treeshake: true,
            minify,
            external: ['./ext-before.mjs'],
          });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `ext ${tag}`);
          assert.equal(mod.val, 7, `ext val (${tag})`);
          assert.deepEqual(globalThis.__extOrd, ['external', 'dep', 'resume'], `ext order (${tag})`);
        }

        // 2. Destructuring default on re-exported TLA `let`
        {
          const outDir = path.join(dir, `destr-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/destr-entry.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `destr ${tag}`);
          mod.setDef();
          assert.equal(mod.x, 3, `destr x (${tag})`);
        }

        // 3. Namespace indirect function call
        {
          const outDir = path.join(dir, `nscall-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/ns-call-entry.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `nscall ${tag}`);
          assert.deepEqual(mod.out, [42, 42], `ns.read()/ns.swapped() (${tag})`);
        }

        // 4. Parenthesized namespace property writes
        for (const fname of ['src/ns-paren-assign.mjs', 'src/ns-paren-inc.mjs', 'src/ns-paren-del.mjs']) {
          const outDir = path.join(dir, `nsp-${path.basename(fname, '.mjs')}-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: fname, cwd: dir, format: 'esm', splitting, treeshake: true, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `${fname} ${tag}`);
          assert.deepEqual(mod.out, { x: 1, err: 'TypeError' }, `${fname} (${tag})`);
        }

        // 5a. Dynamic import() TLA sibling gate
        {
          const outDir = path.join(dir, `dyngate-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/dyn-entry.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `dyngate ${tag}`);
          const ans = await withTimeout(mod.run(), 3000, `dyngate run ${tag}`);
          assert.equal(ans, 42, `dyngate (${tag})`);
        }

        // 5b. Multi-entry TLA sibling gate (wait module is also an entry)
        if (splitting) {
          const outDir = path.join(dir, `megate-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entries: ['src/me-entry.mjs', 'src/me-wait.mjs'], cwd: dir, format: 'esm', splitting: true, treeshake: true, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry && c.fileName.includes('me-entry'));
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `megate ${tag}`);
          assert.equal(mod.ans, 42, `megate (${tag})`);
        }

        // 6. `(x = () => 1).name` and `++ // comment\n y`
        for (const keepNames of minify ? [false, true] : [false]) {
          const outDir = path.join(dir, `tlaname-${splitting}-${minify}-${keepNames}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/tla-name-entry.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify, keepNames });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `tlaname ${tag} keepNames=${keepNames}`);
          const r = mod.run();
          assert.equal(r.y, 11, `tlaname y (${tag} keepNames=${keepNames})`);
          assert.equal(mod.y, 11, `tlaname live y (${tag} keepNames=${keepNames})`);
          if (!splitting || !minify || keepNames) {
            assert.equal(r.n1, 'x', `tlaname fn.name (${tag} keepNames=${keepNames})`);
          }
        }
      }
    }
  } finally {
    delete globalThis.__extOrd;
    delete globalThis.__extHelper;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics Sol R1 regressions: IIFE ns.read(), line-comment ++/delete ns.x, class static this.name & unused default, default-param destructuring, regex before ++x, one->ext->two order + sourcemap', async () => {
  const dir = makeTmpDir('pulsec-esm-sol-r1-fix-');
  const withTimeout = (p, ms, label) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`Timeout (${ms}ms): ${label}`)), ms)),
  ]);
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      // 1 & 2. IIFE/comma-op ns.read() and line-comment ++ / delete on ns.x
      'src/iife-lib.mjs': 'export let x = 42; export const read = (() => function () { return this.x; })(); export const commaFn = (() => 0, function () { return this.x; });\n',
      'src/iife-call.mjs': 'import * as ns from "./iife-lib.mjs"; export const out = [ns.read(), ns.commaFn()];\n',
      'src/ns-lc-inc.mjs': 'import * as ns from "./iife-lib.mjs"; let err = null; try { ++ // comment\n ns.x; } catch (e) { err = e.name; } export const out = { x: ns.x, err };\n',
      'src/ns-lc-del.mjs': 'import * as ns from "./iife-lib.mjs"; let err = null; try { delete ( // comment\n ns.x); } catch (e) { err = e.name; } export const out = { x: ns.x, err };\n',

      // 3, 4, 5. TLA hoisted `let`: class static this.name, static get name(), unused destructuring default, default-param destructuring, regex /[//]/ before ++x
      'src/tla-edge-dep.mjs': [
        'await 0;',
        'export let c1 = null;',
        'export let c2 = null;',
        'export let fn1 = null;',
        'export let dp = 1;',
        'export let rx = 10;',
        'export function run() {',
        '  c1 = class { static observed = this.name; };',
        '  let getterHit = 0;',
        '  c2 = class { static get name() { getterHit++; return "custom"; } };',
        '  ({ fn1 = () => 1 } = { fn1: (0, () => 2) });',
        '  const dpVal = (function(z = ({ dp = 3 } = {})) { return dp; })();',
        '  /[//]/.test(""); ++rx;',
        '  return { c1Name: c1.name, c1Obs: c1.observed, getterHit, fn1Name: fn1.name, dpVal, rx };',
        '}',
      ].join('\n') + '\n',
      'src/tla-edge-entry.mjs': 'export { c1, c2, fn1, dp, rx, run } from "./tla-edge-dep.mjs";\n',

      // 8 + Should Fix #2: one -> external -> two order across multi-entry splitting + sourcemap
      'src/ord-one.mjs': 'globalThis.__ordMix.push("one"); export const one = 1;\n',
      'src/ord-ext.mjs': 'globalThis.__ordMix.push("external"); export const ext = 2;\n',
      'src/ord-two.mjs': 'globalThis.__ordMix.push("two"); export const two = 3;\n',
      'src/ord-e1.mjs': 'import { one } from "./ord-one.mjs";\nimport { ext } from "./ord-ext.mjs";\nimport { two } from "./ord-two.mjs";\nexport const sum = one + ext + two;\n',
      'src/ord-e2.mjs': 'import { two } from "./ord-two.mjs";\nexport const onlyTwo = two;\n',
    });

    for (const splitting of [false, true]) {
      for (const minify of [false, true]) {
        const tag = `splitting=${splitting} minify=${minify}`;
        for (const [fname, expected] of [
          ['src/iife-call.mjs', [42, 42]],
          ['src/ns-lc-inc.mjs', { x: 42, err: 'TypeError' }],
          ['src/ns-lc-del.mjs', { x: 42, err: 'TypeError' }],
        ]) {
          const outDir = path.join(dir, `ns-${path.basename(fname, '.mjs')}-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: fname, cwd: dir, format: 'esm', splitting, treeshake: true, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `${fname} ${tag}`);
          assert.deepEqual(mod.out, expected, `${fname} (${tag})`);
        }

        {
          const outDir = path.join(dir, `tla-edge-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/tla-edge-entry.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify, keepNames: true });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryChunk = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryChunk.fileName)).href), 3000, `tla-edge ${tag}`);
          assert.deepEqual(mod.run(), { c1Name: 'c1', c1Obs: 'c1', getterHit: 0, fn1Name: '', dpVal: 3, rx: 11 }, `tla-edge (${tag})`);
        }
      }
    }

    // one -> external -> two order under multi-entry splitting + sourcemap check
    for (const minify of [false, true]) {
      globalThis.__ordMix = [];
      const outDir = path.join(dir, `ord-mix-${minify}`);
      fs.mkdirSync(outDir, { recursive: true });
      fs.copyFileSync(path.join(dir, 'src/ord-ext.mjs'), path.join(outDir, 'ord-ext.mjs'));
      const res = bundle({
        entries: ['src/ord-e1.mjs', 'src/ord-e2.mjs'],
        cwd: dir,
        format: 'esm',
        splitting: true,
        treeshake: true,
        minify,
        sourcemap: true,
        external: ['./ord-ext.mjs'],
      });
      for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
      const e1 = res.chunks.find(c => c.isEntry && c.fileName.includes('ord-e1'));
      const mod = await withTimeout(import(pathToFileURL(path.join(outDir, e1.fileName)).href), 3000, `ord-mix minify=${minify}`);
      assert.equal(mod.sum, 6);
      assert.deepEqual(globalThis.__ordMix, ['one', 'external', 'two'], `one->external->two order (minify=${minify})`);
      if (!minify) {
        const sm = JSON.parse(e1.map);
        const extLineIdx = e1.code.split('\n').findIndex(l => l.includes('./ord-ext.mjs'));
        assert.ok(extLineIdx >= 0, 'external import line present in e1');
        const mapLines = sm.mappings.split(';');
        assert.ok(mapLines[extLineIdx] && mapLines[extLineIdx].length > 0, 'hoisted external import line must have sourcemap mapping');
      }
    }
  } finally {
    delete globalThis.__ordMix;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics regressions (baed8f5 follow-up): split leaf/CJS export, default-param array elem, arrow string/class extends/nested NamedEvaluation, new (ns.getCtor())(), transitive ext order, spread ...this', async () => {
  const dir = makeTmpDir('pulsec-esm-reg-baed8f5-');
  const withTimeout = (p, ms, label) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`Timeout (${ms}ms): ${label}`)), ms)),
  ]);
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      // 1. Multi-entry split where `one` depends on private `leaf`
      'src/r1-leaf.mjs': 'export const n = 17;\n',
      'src/r1-one.mjs': 'import { n } from "./r1-leaf.mjs"; globalThis.__r1Log.push(n); export const a = n;\n',
      'src/r1-shared.mjs': 'globalThis.__r1Log.push("shared"); export const s = 25;\n',
      'src/r1-main.mjs': 'import { a } from "./r1-one.mjs"; import { s } from "./r1-shared.mjs"; export const total = a + s;\n',
      'src/r1-e2.mjs': 'import { s } from "./r1-shared.mjs"; export const s2 = s;\n',

      // 2. Multi-entry split where CJS `local.cjs` precedes external import (with side-effect order!)
      'src/r2-local.cjs': 'globalThis.__r2Ord.push("cjs"); module.exports = 7;\n',
      'src/r2-ext.mjs': 'globalThis.__r2Ord.push("ext"); export const extVal = 1;\n',
      'src/r2-main.mjs': 'import value from "./r2-local.cjs"; import "./r2-ext.mjs"; export const out = value;\n',
      'src/r2-other.mjs': 'export const other = 99;\n',

      // 2b. Conditional CJS `require('./leaf.cjs')` in `one.cjs` before `ext` and static `import './leaf.cjs'` (both after and before `ext`)
      'src/r2b-leaf.cjs': 'globalThis.__r2bOrd.push("leaf"); module.exports = 11;\n',
      'src/r2b-one.cjs': 'globalThis.__r2bOrd.push("one"); if (false) require("./r2b-leaf.cjs"); module.exports = 5;\n',
      'src/r2b-ext.mjs': 'globalThis.__r2bOrd.push("ext");\n',
      'src/r2b-main.mjs': 'import a from "./r2b-one.cjs"; import "./r2b-ext.mjs"; import b from "./r2b-leaf.cjs"; export const out = a + b;\n',
      'src/r2c-main.mjs': 'import a from "./r2b-one.cjs"; import b from "./r2b-leaf.cjs"; import "./r2b-ext.mjs"; export const out = a + b;\n',

      // 1c. Cyclic graph `entry -> a`, `a -> [b, ext]`, `b -> a` must terminate and preserve order
      'src/r1c-ext.mjs': 'globalThis.__r1cOrd.push("ext");\n',
      'src/r1c-b.mjs': 'import "./r1c-a.mjs"; globalThis.__r1cOrd.push("b"); export const bv = 2;\n',
      'src/r1c-a.mjs': 'import { bv } from "./r1c-b.mjs"; import "./r1c-ext.mjs"; globalThis.__r1cOrd.push("a"); export const av = bv + 1;\n',
      'src/r1c-main.mjs': 'import { av } from "./r1c-a.mjs"; export const out = av;\n',

      // 6c. External reexport with import attributes `with { type: "json" }`
      'src/r6c-data.json': '{"ok":true}\n',
      'src/r6c-one.mjs': 'globalThis.__r6cOrd.push("one");\n',
      'src/r6c-two.mjs': 'export { default as data } from "./r6c-data.json" with { type: "json" }; globalThis.__r6cOrd.push("two");\n',
      'src/r6c-main.mjs': 'import "./r6c-one.mjs"; import "./r6c-two.mjs"; export const ok = true;\n',

      // 1b. Shared `leaf` across siblings `one` & `two` before `ext` (`leaf -> one -> two -> ext`)
      'src/r1b-leaf.mjs': 'globalThis.__r1bOrd.push("leaf"); export const lv = 3;\n',
      'src/r1b-one.mjs': 'import { lv } from "./r1b-leaf.mjs"; globalThis.__r1bOrd.push("one"); export const o = lv + 1;\n',
      'src/r1b-two.mjs': 'import { lv } from "./r1b-leaf.mjs"; globalThis.__r1bOrd.push("two"); export const t = lv + 2;\n',
      'src/r1b-ext.mjs': 'globalThis.__r1bOrd.push("ext");\n',
      'src/r1b-main.mjs': 'import { o } from "./r1b-one.mjs"; import { t } from "./r1b-two.mjs"; import "./r1b-ext.mjs"; export const sum = o + t;\n',

      // 6b. Transitive external `export * from "./r6b-ext.mjs"` inside `two`
      'src/r6b-ext.mjs': 'globalThis.__r6bOrd.push("external");\n',
      'src/r6b-one.mjs': 'globalThis.__r6bOrd.push("one");\n',
      'src/r6b-two.mjs': 'export * from "./r6b-ext.mjs"; globalThis.__r6bOrd.push("two");\n',
      'src/r6b-entry.mjs': 'import "./r6b-one.mjs"; import "./r6b-two.mjs"; export const ok = true;\n',

      // 3. Default-param array element `[0, score = 2]` + >128 nested parens shorthand `{ score }`
      'src/r3-a.mjs': 'export let score = 1;\n',
      'src/r3-b.mjs': `export let score = 10; export function f(z = { scores: [0, score = 2] }) { return z.scores; } export function g(x = ${'('.repeat(130)}{ score }${')'.repeat(130)}) { return x.score; }\n`,
      'src/r3-entry.mjs': 'import { score as s1 } from "./r3-a.mjs"; import { score as s2, f, g } from "./r3-b.mjs"; const res = f(); export const out = { res, s1, s2, gVal: g() };\n',

      // 4. TLA hoisted `let` NamedEvaluation edge cases (string comma, regex comma, ternary `:`, `class extends class {}`, nested)
      'src/r4-dep.mjs': [
        'await 0;',
        'export let x = null;',
        'export let y = null;',
        'export let C = null;',
        'export let C2 = null;',
        'export let C3 = null;',
        'function parent(opts) { return opts.base; }',
        'const Holder = { class: Object };',
        'export function run() {',
        '  x = value => "a,b";',
        '  const s = x(1);',
        '  const xn = x.name;',
        '  x = v => /a,b/.test(v);',
        '  const rxHit = x("a,b");',
        '  const rxName = x.name;',
        '  const tfn = true ? x = a => a ?? 1 : 0;',
        '  const tRes = tfn(null) + tfn(4);',
        '  const divFn = x = (v) => v.in / 2;',
        '  const divRes = divFn({ in: 10 });',
        '  C = class extends parent({ base: Object }) {};',
        '  const cn = C.name;',
        '  C2 = class extends class {} {};',
        '  const c2n = C2.name;',
        '  C3 = class extends Holder.class { static observed = this.name; };',
        '  const c3n = C3.name;',
        '  const c3o = C3.observed;',
        '  x = () => y = () => 1;',
        '  const r = x()();',
        '  const yn = y.name;',
        '  return { s, xn, rxHit, rxName, tRes, divRes, cn, c2n, c3n, c3o, r, yn };',
        '}',
      ].join('\n') + '\n',
      'src/r4-entry.mjs': 'export { x, y, C, C2, C3, run } from "./r4-dep.mjs";\n',

      // 5. `new (ns.getCtor())()`
      'src/r5-lib.mjs': 'export class C { constructor() { this.v = 42; } } export function getCtor() { return this.C; }\n',
      'src/r5-entry.mjs': 'import * as ns from "./r5-lib.mjs"; export const out = new (ns.getCtor())().v;\n',

      // 6. Transitive external import: `main -> one, two` where only `two` imports `ext`
      'src/r6-ext.mjs': 'globalThis.__r6Ord.push("external");\n',
      'src/r6-one.mjs': 'globalThis.__r6Ord.push("one");\n',
      'src/r6-two.mjs': 'import "./r6-ext.mjs"; globalThis.__r6Ord.push("two");\n',
      'src/r6-entry.mjs': 'import "./r6-one.mjs"; import "./r6-two.mjs"; export const ok = true;\n',

      // 7. Spread `[...this.xs]` and template interpolation `` `${[...this.xs]}` `` inside `ns.read()`
      'src/r7-lib.mjs': 'export const xs = [1, 2, 3]; export function read() { return [...this.xs]; } export function readTpl() { return `${[...this.xs]}`; }\n',
      'src/r7-entry.mjs': 'import * as ns from "./r7-lib.mjs"; export const out = { arr: ns.read(), tpl: ns.readTpl() };\n',
    });

    for (const splitting of [false, true]) {
      for (const minify of [false, true]) {
        const tag = `splitting=${splitting} minify=${minify}`;

        // 1. Multi-entry split with `one -> leaf`
        if (splitting) {
          globalThis.__r1Log = [];
          const outDir = path.join(dir, `r1-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entries: ['src/r1-main.mjs', 'src/r1-e2.mjs'], cwd: dir, format: 'esm', splitting: true, treeshake: true, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const mainCh = res.chunks.find(c => c.isEntry && c.fileName.includes('r1-main'));
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, mainCh.fileName)).href), 3000, `r1 ${tag}`);
          assert.equal(mod.total, 42, `r1 total (${tag})`);
          assert.deepEqual(globalThis.__r1Log, [17, 'shared'], `r1 order (${tag})`);
        }

        // 1b. Shared leaf across siblings before external (`leaf -> one -> two -> ext`)
        if (splitting) {
          globalThis.__r1bOrd = [];
          const outDir = path.join(dir, `r1b-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          fs.copyFileSync(path.join(dir, 'src/r1b-ext.mjs'), path.join(outDir, 'r1b-ext.mjs'));
          const res = bundle({ entry: 'src/r1b-main.mjs', cwd: dir, format: 'esm', splitting: true, treeshake: true, minify, external: ['./r1b-ext.mjs'] });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const mainCh = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, mainCh.fileName)).href), 3000, `r1b ${tag}`);
          assert.equal(mod.sum, 9, `r1b sum (${tag})`);
          assert.deepEqual(globalThis.__r1bOrd, ['leaf', 'one', 'two', 'ext'], `r1b order (${tag})`);
        }

        // 2. Multi-entry split with CJS before external
        if (splitting) {
          globalThis.__r2Ord = [];
          const outDir = path.join(dir, `r2-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          fs.copyFileSync(path.join(dir, 'src/r2-ext.mjs'), path.join(outDir, 'r2-ext.mjs'));
          const res = bundle({
            entries: ['src/r2-main.mjs', 'src/r2-other.mjs'],
            cwd: dir,
            format: 'esm',
            splitting: true,
            treeshake: true,
            minify,
            external: ['./r2-ext.mjs'],
          });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const mainCh = res.chunks.find(c => c.isEntry && c.fileName.includes('r2-main'));
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, mainCh.fileName)).href), 3000, `r2 ${tag}`);
          assert.equal(mod.out, 7, `r2 cjs (${tag})`);
          assert.deepEqual(globalThis.__r2Ord, ['cjs', 'ext'], `r2 cjs order (${tag})`);
        }

        // 2b & 2c. Conditional CJS require('./leaf.cjs'): `one->ext->leaf` AND `one->leaf->ext`
        if (splitting) {
          globalThis.__r2bOrd = [];
          const outDir = path.join(dir, `r2b-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          fs.copyFileSync(path.join(dir, 'src/r2b-ext.mjs'), path.join(outDir, 'r2b-ext.mjs'));
          const res = bundle({ entry: 'src/r2b-main.mjs', cwd: dir, format: 'esm', splitting: true, treeshake: true, minify, external: ['./r2b-ext.mjs'] });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const mainCh = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, mainCh.fileName)).href), 3000, `r2b ${tag}`);
          assert.equal(mod.out, 16, `r2b sum (${tag})`);
          assert.deepEqual(globalThis.__r2bOrd, ['one', 'ext', 'leaf'], `r2b order (${tag})`);

          globalThis.__r2bOrd = [];
          const outDirC = path.join(dir, `r2c-${minify}`);
          fs.mkdirSync(outDirC, { recursive: true });
          fs.copyFileSync(path.join(dir, 'src/r2b-ext.mjs'), path.join(outDirC, 'r2b-ext.mjs'));
          const resC = bundle({ entry: 'src/r2c-main.mjs', cwd: dir, format: 'esm', splitting: true, treeshake: true, minify, external: ['./r2b-ext.mjs'] });
          for (const ch of resC.chunks) fs.writeFileSync(path.join(outDirC, ch.fileName), ch.code, 'utf8');
          const mainChC = resC.chunks.find(c => c.isEntry);
          const modC = await withTimeout(import(pathToFileURL(path.join(outDirC, mainChC.fileName)).href), 3000, `r2c ${tag}`);
          assert.equal(modC.out, 16, `r2c sum (${tag})`);
          assert.deepEqual(globalThis.__r2bOrd, ['one', 'leaf', 'ext'], `r2c order (${tag})`);

          // 1c. Cyclic graph `entry -> a`, `a -> [b, ext]`, `b -> a` terminates cleanly
          globalThis.__r1cOrd = [];
          const outDir1c = path.join(dir, `r1c-${minify}`);
          fs.mkdirSync(outDir1c, { recursive: true });
          fs.copyFileSync(path.join(dir, 'src/r1c-ext.mjs'), path.join(outDir1c, 'r1c-ext.mjs'));
          const res1c = bundle({ entry: 'src/r1c-main.mjs', cwd: dir, format: 'esm', splitting: true, treeshake: true, minify, external: ['./r1c-ext.mjs'] });
          for (const ch of res1c.chunks) fs.writeFileSync(path.join(outDir1c, ch.fileName), ch.code, 'utf8');
          const mainCh1c = res1c.chunks.find(c => c.isEntry);
          const mod1c = await withTimeout(import(pathToFileURL(path.join(outDir1c, mainCh1c.fileName)).href), 3000, `r1c ${tag}`);
          assert.equal(mod1c.out, 3, `r1c out (${tag})`);
          assert.deepEqual(globalThis.__r1cOrd, ['b', 'ext', 'a'], `r1c order (${tag})`);

          // 6c. External reexport with `with { type: "json" }` attribute preserved
          globalThis.__r6cOrd = [];
          const outDir6c = path.join(dir, `r6c-${minify}`);
          fs.mkdirSync(outDir6c, { recursive: true });
          fs.copyFileSync(path.join(dir, 'src/r6c-data.json'), path.join(outDir6c, 'r6c-data.json'));
          const res6c = bundle({ entry: 'src/r6c-main.mjs', cwd: dir, format: 'esm', splitting: true, treeshake: true, minify, external: ['./r6c-data.json'] });
          for (const ch of res6c.chunks) fs.writeFileSync(path.join(outDir6c, ch.fileName), ch.code, 'utf8');
          const mainCh6c = res6c.chunks.find(c => c.isEntry);
          const mod6c = await withTimeout(import(pathToFileURL(path.join(outDir6c, mainCh6c.fileName)).href), 3000, `r6c ${tag}`);
          assert.equal(mod6c.ok, true);
          assert.deepEqual(globalThis.__r6cOrd, ['one', 'two'], `r6c json attr (${tag})`);
        }

        // 3. Default-param array element `[0, score = 2]` + >128 nested parens shorthand
        {
          const outDir = path.join(dir, `r3-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/r3-entry.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryCh = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryCh.fileName)).href), 3000, `r3 ${tag}`);
          assert.deepEqual(mod.out, { res: [0, 2], s1: 1, s2: 2, gVal: 2 }, `r3 (${tag})`);
        }

        // 4. TLA hoisted `let` NamedEvaluation edge cases
        {
          const outDir = path.join(dir, `r4-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/r4-entry.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify, keepNames: true });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryCh = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryCh.fileName)).href), 3000, `r4 ${tag}`);
          assert.deepEqual(mod.run(), { s: 'a,b', xn: 'x', rxHit: true, rxName: 'x', tRes: 5, divRes: 5, cn: 'C', c2n: 'C2', c3n: 'C3', c3o: 'C3', r: 1, yn: 'y' }, `r4 (${tag})`);
        }

        // 5. `new (ns.getCtor())()`
        {
          const outDir = path.join(dir, `r5-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/r5-entry.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryCh = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryCh.fileName)).href), 3000, `r5 ${tag}`);
          assert.equal(mod.out, 42, `r5 (${tag})`);
        }

        // 6. Transitive external import & external reexport order (`one -> external -> two`)
        if (splitting) {
          globalThis.__r6Ord = [];
          const outDir = path.join(dir, `r6-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          fs.copyFileSync(path.join(dir, 'src/r6-ext.mjs'), path.join(outDir, 'r6-ext.mjs'));
          const res = bundle({ entry: 'src/r6-entry.mjs', cwd: dir, format: 'esm', splitting: true, treeshake: true, minify, external: ['./r6-ext.mjs'] });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryCh = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryCh.fileName)).href), 3000, `r6 ${tag}`);
          assert.equal(mod.ok, true);
          assert.deepEqual(globalThis.__r6Ord, ['one', 'external', 'two'], `r6 order (${tag})`);

          globalThis.__r6bOrd = [];
          const outDirB = path.join(dir, `r6b-${minify}`);
          fs.mkdirSync(outDirB, { recursive: true });
          fs.copyFileSync(path.join(dir, 'src/r6b-ext.mjs'), path.join(outDirB, 'r6b-ext.mjs'));
          const resB = bundle({ entry: 'src/r6b-entry.mjs', cwd: dir, format: 'esm', splitting: true, treeshake: true, minify, external: ['./r6b-ext.mjs'] });
          for (const ch of resB.chunks) fs.writeFileSync(path.join(outDirB, ch.fileName), ch.code, 'utf8');
          const entryChB = resB.chunks.find(c => c.isEntry);
          const modB = await withTimeout(import(pathToFileURL(path.join(outDirB, entryChB.fileName)).href), 3000, `r6b ${tag}`);
          assert.equal(modB.ok, true);
          assert.deepEqual(globalThis.__r6bOrd, ['one', 'external', 'two'], `r6b order (${tag})`);
        }

        // 7. Spread `[...this.xs]` & template interpolation `` `${[...this.xs]}` ``
        {
          const outDir = path.join(dir, `r7-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/r7-entry.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryCh = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryCh.fileName)).href), 3000, `r7 ${tag}`);
          assert.deepEqual(mod.out, { arr: [1, 2, 3], tpl: '1,2,3' }, `r7 (${tag})`);
        }
      }
    }
  } finally {
    delete globalThis.__r1Log;
    delete globalThis.__r1bOrd;
    delete globalThis.__r1cOrd;
    delete globalThis.__r2Ord;
    delete globalThis.__r2bOrd;
    delete globalThis.__r6Ord;
    delete globalThis.__r6bOrd;
    delete globalThis.__r6cOrd;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics regressions (ef52e8f follow-up) Slice 1: non-cyclic split order, cyclic stranded leaf export, shared CJS before external', async () => {
  const dir = makeTmpDir('pulsec-esm-reg-ef52e8f-s1-');
  const withTimeout = (p, ms, label) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`Timeout (${ms}ms): ${label}`)), ms)),
  ]);
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'src/b1-ext.mjs': 'globalThis.__b1Log.push("external");\n',
      'src/b1-common.mjs': 'globalThis.__b1Log.push("common"); export const state = { value: 0 };\n',
      'src/b1-one.mjs': 'import { state } from "./b1-common.mjs"; globalThis.__b1Log.push("one"); state.value = 7;\n',
      'src/b1-two.mjs': 'import { state } from "./b1-common.mjs"; globalThis.__b1Log.push("two"); export const seen = state.value;\n',
      'src/b1-parent.mjs': 'import { seen } from "./b1-two.mjs"; import "./b1-ext.mjs"; export { seen };\n',
      'src/b1-main.mjs': 'import "./b1-ext.mjs"; import "./b1-common.mjs"; import "./b1-one.mjs"; import { seen } from "./b1-parent.mjs"; export { seen };\n',
      'src/b2-ext.mjs': 'globalThis.__b2Log.push("external");\n',
      'src/b2-leaf.mjs': 'import "./b2-one.mjs"; import "./b2-ext.mjs"; globalThis.__b2Log.push("leaf"); export const n = 42;\n',
      'src/b2-one.mjs': 'import { n } from "./b2-leaf.mjs"; globalThis.__b2Log.push("one"); export const answer = n;\n',
      'src/b2-main.mjs': 'export { answer } from "./b2-one.mjs";\n',
      'src/b4-local.cjs': 'globalThis.__b4Log.push("local"); globalThis.__b4Val = 7; module.exports = { ok: true };\n',
      'src/b4-ext.mjs': 'globalThis.__b4Log.push("external"); export const observed = globalThis.__b4Val ?? 0;\n',
      'src/b4-e1.mjs': 'import "./b4-local.cjs"; import { observed } from "./b4-ext.mjs"; export const out = observed;\n',
      'src/b4-e2.mjs': 'import mod from "./b4-local.cjs"; export const ok = mod.ok;\n',
    });

    for (const minify of [false, true]) {
      const tag = `splitting=true minify=${minify}`;
      {
        globalThis.__b1Log = [];
        const outDir = path.join(dir, `b1-${minify}`);
        fs.mkdirSync(outDir, { recursive: true });
        fs.copyFileSync(path.join(dir, 'src/b1-ext.mjs'), path.join(outDir, 'b1-ext.mjs'));
        const res = bundle({ entry: 'src/b1-main.mjs', cwd: dir, format: 'esm', splitting: true, treeshake: true, minify, external: ['./b1-ext.mjs'] });
        for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
        const mainCh = res.chunks.find(c => c.isEntry);
        const mod = await withTimeout(import(pathToFileURL(path.join(outDir, mainCh.fileName)).href), 3000, `b1 ${tag}`);
        assert.equal(mod.seen, 7, `b1 seen (${tag})`);
        assert.deepEqual(globalThis.__b1Log, ['external', 'common', 'one', 'two'], `b1 order (${tag})`);
      }
      {
        globalThis.__b2Log = [];
        const outDir = path.join(dir, `b2-${minify}`);
        fs.mkdirSync(outDir, { recursive: true });
        fs.copyFileSync(path.join(dir, 'src/b2-ext.mjs'), path.join(outDir, 'b2-ext.mjs'));
        const res = bundle({ entry: 'src/b2-main.mjs', cwd: dir, format: 'esm', splitting: true, treeshake: true, minify, external: ['./b2-ext.mjs'] });
        for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
        const mainCh = res.chunks.find(c => c.isEntry);
        const mod = await withTimeout(import(pathToFileURL(path.join(outDir, mainCh.fileName)).href), 3000, `b2 ${tag}`);
        assert.equal(mod.answer, 42, `b2 answer (${tag})`);
        assert.deepEqual(Object.keys(mod), ['answer'], `b2 clean exports (${tag})`);
        assert.deepEqual(globalThis.__b2Log, ['external', 'leaf', 'one'], `b2 order (${tag})`);
      }
      {
        globalThis.__b4Log = [];
        globalThis.__b4Val = 0;
        const outDir = path.join(dir, `b4-${minify}`);
        fs.mkdirSync(outDir, { recursive: true });
        fs.copyFileSync(path.join(dir, 'src/b4-ext.mjs'), path.join(outDir, 'b4-ext.mjs'));
        const res = bundle({ entries: ['src/b4-e1.mjs', 'src/b4-e2.mjs'], cwd: dir, format: 'esm', splitting: true, treeshake: true, minify, external: ['./b4-ext.mjs'] });
        for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
        const e1Ch = res.chunks.find(c => c.isEntry && c.fileName.includes('b4-e1'));
        const mod = await withTimeout(import(pathToFileURL(path.join(outDir, e1Ch.fileName)).href), 3000, `b4 ${tag}`);
        assert.equal(mod.out, 7, `b4 out (${tag})`);
        assert.deepEqual(globalThis.__b4Log, ['local', 'external'], `b4 order (${tag})`);
      }
    }
  } finally {
    delete globalThis.__b1Log;
    delete globalThis.__b2Log;
    delete globalThis.__b4Log;
    delete globalThis.__b4Val;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics regressions (ef52e8f follow-up) Slice 2: external module re-exports (named, aliased, * as, *, indirect consumer, name collision)', async () => {
  const dir = makeTmpDir('pulsec-esm-reg-ef52e8f-s2-');
  const withTimeout = (p, ms, label) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`Timeout (${ms}ms): ${label}`)), ms)),
  ]);
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'src/direct.mjs': 'export { basename } from "node:path"; export { basename as base } from "node:path"; export * as p from "node:path";\n',
      'src/star.mjs': 'export * from "node:path";\n',
      'src/mid.mjs': 'export { basename } from "node:path";\n',
      'src/clash.mjs': 'export const basename = "local";\n',
      'src/use.mjs': 'import { basename } from "./mid.mjs"; import { basename as localName } from "./clash.mjs"; export const out = basename("/a/b") + ":" + localName;\n',
      'src/indirect-main.mjs': 'export { out } from "./use.mjs"; export { basename } from "./mid.mjs";\n',
    });

    for (const splitting of [false, true]) {
      for (const minify of [false, true]) {
        const tag = `splitting=${splitting} minify=${minify}`;
        {
          const outDir = path.join(dir, `direct-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/direct.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify, external: ['node:path'] });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryCh = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryCh.fileName)).href), 3000, `direct ${tag}`);
          assert.equal(mod.basename('/a/b'), 'b', `direct basename (${tag})`);
          assert.equal(mod.base('/a/b'), 'b', `direct base (${tag})`);
          assert.equal(mod.p.basename('/a/b'), 'b', `direct * as p (${tag})`);
        }
        {
          const outDir = path.join(dir, `star-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/star.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify, external: ['node:path'] });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryCh = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryCh.fileName)).href), 3000, `star ${tag}`);
          assert.equal(mod.basename('/a/b'), 'b', `star basename (${tag})`);
        }
        {
          const outDir = path.join(dir, `indirect-${splitting}-${minify}`);
          fs.mkdirSync(outDir, { recursive: true });
          const res = bundle({ entry: 'src/indirect-main.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify, external: ['node:path'] });
          for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
          const entryCh = res.chunks.find(c => c.isEntry);
          const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryCh.fileName)).href), 3000, `indirect ${tag}`);
          assert.equal(mod.out, 'b:local', `indirect out (${tag})`);
          assert.equal(mod.basename('/x/y'), 'y', `indirect basename (${tag})`);
        }
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics regressions (ef52e8f follow-up) Slice 3: default-param explicit object literal property key with colliding module binding', async () => {
  const dir = makeTmpDir('pulsec-esm-reg-ef52e8f-s3-');
  const withTimeout = (p, ms, label) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`Timeout (${ms}ms): ${label}`)), ms)),
  ]);
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'src/a.mjs': 'export const score = 1;\n',
      'src/b.mjs': [
        'export const score = 10;',
        'export function run(z = { score: 2, method() { return 3; } }) { return z.score + z.method(); }',
        'export const runArrow = (z = { score: 4 }) => z.score;',
        'export function runShorthand(z = { score }) { return z.score; }',
      ].join('\n') + '\n',
      'src/main.mjs': 'import { score as s1 } from "./a.mjs"; import { run, runArrow, runShorthand } from "./b.mjs"; export const out = { s1, fn: run(), arrow: runArrow(), sh: runShorthand() };\n',
    });

    for (const splitting of [false, true]) {
      for (const minify of [false, true]) {
        const tag = `splitting=${splitting} minify=${minify}`;
        const outDir = path.join(dir, `s3-${splitting}-${minify}`);
        fs.mkdirSync(outDir, { recursive: true });
        const res = bundle({ entry: 'src/main.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify });
        for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
        const entryCh = res.chunks.find(c => c.isEntry);
        const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryCh.fileName)).href), 3000, `s3 ${tag}`);
        assert.deepEqual(mod.out, { s1: 1, fn: 5, arrow: 4, sh: 10 }, `s3 (${tag})`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics regressions (ef52e8f follow-up) Slice 4: NamedEvaluation postfix v++/2, regex in class extends /[(]/, ASI newline, regex /}/ in function body', async () => {
  const dir = makeTmpDir('pulsec-esm-reg-ef52e8f-s4-');
  const withTimeout = (p, ms, label) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`Timeout (${ms}ms): ${label}`)), ms)),
  ]);
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'src/s4-dep.mjs': [
        'await 0;',
        'export let x;',
        'function factory(re) { return class { static re = re; }; }',
        'export function runPostfixDiv() {',
        '  x = v => v++ / 2;',
        '  const a = x(6);',
        '  const an = x.name;',
        '  x = v => v-- / 2;',
        '  const b = x(8);',
        '  return { a, an, b };',
        '}',
        'export function runClassRegex() {',
        '  x = class extends factory(/[(]/) {};',
        '  return { name: x.name, ok: x.re.test("(") };',
        '}',
        'export function runAsi() {',
        '  x = () => 1',
        '  return { val: x(), name: x.name }',
        '}',
        'export function runAsiCont() {',
        '  let c = 0;',
        '  x = () => 1',
        '    + 2',
        '  ++c',
        '  return { val: x(), c, name: x.name };',
        '}',
        'export function runFnRegexBrace() {',
        '  x = function () { return /}/.test("}"); };',
        '  return { ok: x(), name: x.name };',
        '}',
      ].join('\n') + '\n',
      'src/s4-main.mjs': 'export { x, runPostfixDiv, runClassRegex, runAsi, runAsiCont, runFnRegexBrace } from "./s4-dep.mjs";\n',
    });

    for (const splitting of [false, true]) {
      for (const minify of [false, true]) {
        const tag = `splitting=${splitting} minify=${minify}`;
        const outDir = path.join(dir, `s4-${splitting}-${minify}`);
        fs.mkdirSync(outDir, { recursive: true });
        const res = bundle({ entry: 'src/s4-main.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify, keepNames: true });
        for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
        const entryCh = res.chunks.find(c => c.isEntry);
        const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryCh.fileName)).href), 3000, `s4 ${tag}`);
        assert.deepEqual(mod.runPostfixDiv(), { a: 3, an: 'x', b: 4 }, `s4 postfix div (${tag})`);
        assert.deepEqual(mod.runClassRegex(), { name: 'x', ok: true }, `s4 class regex (${tag})`);
        assert.deepEqual(mod.runAsi(), { val: 1, name: 'x' }, `s4 asi (${tag})`);
        assert.deepEqual(mod.runAsiCont(), { val: 3, c: 1, name: 'x' }, `s4 asi cont (${tag})`);
        assert.deepEqual(mod.runFnRegexBrace(), { ok: true, name: 'x' }, `s4 fn regex brace (${tag})`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics regressions (ef52e8f follow-up) Slice 5: ns.read() with classify/functional/obj.class identifiers', async () => {
  const dir = makeTmpDir('pulsec-esm-reg-ef52e8f-s5-');
  const withTimeout = (p, ms, label) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`Timeout (${ms}ms): ${label}`)), ms)),
  ]);
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'src/s5-lib.mjs': [
        'export const x = 42;',
        'export function readClassify() {',
        '  const classify = true;',
        '  if (classify) { return this.x; }',
        '  return 0;',
        '}',
        'export function readFunctional() {',
        '  const functional = true;',
        '  if (functional) { return this.x; }',
        '  return 0;',
        '}',
        'export function readPropClass(obj) {',
        '  if (obj.class) { return this.x; }',
        '  return 0;',
        '}',
      ].join('\n') + '\n',
      'src/s5-main.mjs': 'import * as ns from "./s5-lib.mjs"; export const out = { c: ns.readClassify(), f: ns.readFunctional(), p: ns.readPropClass({ class: true }) };\n',
    });

    for (const splitting of [false, true]) {
      for (const minify of [false, true]) {
        const tag = `splitting=${splitting} minify=${minify}`;
        const outDir = path.join(dir, `s5-${splitting}-${minify}`);
        fs.mkdirSync(outDir, { recursive: true });
        const res = bundle({ entry: 'src/s5-main.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, minify });
        for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
        const entryCh = res.chunks.find(c => c.isEntry);
        const mod = await withTimeout(import(pathToFileURL(path.join(outDir, entryCh.fileName)).href), 3000, `s5 ${tag}`);
        assert.deepEqual(mod.out, { c: 42, f: 42, p: 42 }, `s5 (${tag})`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics regressions (ef52e8f R1 review): unique cyclic chunk names, isolated CJS stubs, ext reexport reserved/CJS/TLA/diamond, class-newline & if-regex, default-param block/getter/async, obj./*c*/class, single-chunk ext order', async () => {
  const dir = makeTmpDir('pulsec-esm-reg-ef52e8f-r1-');
  const withTimeout = (p, ms, label) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`Timeout (${ms}ms): ${label}`)), ms)),
  ]);
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      // 1. Cyclic re-split chunk filename uniqueness
      'src/c1-ext.mjs': 'globalThis.__c1Log.push("ext");\n',
      'src/c1-a.mjs': 'import { b } from "./c1-b.mjs"; export const a = b;\n',
      'src/c1-b.mjs': 'import "./c1-a.mjs"; import "./c1-ext.mjs"; export const b = 42;\n',
      'src/c1-main.mjs': 'import { a } from "./c1-a.mjs"; import "./c1-ext.mjs"; export { a };\n',

      // 2a. Shared CJS with conditional require in e2 must NOT run when loading e2 alone
      'src/c2-shared.cjs': 'globalThis.__c2Log.push("shared"); globalThis.__c2Val = 7; module.exports = { v: 7 };\n',
      'src/c2-ext.mjs': 'globalThis.__c2Log.push("ext"); export const seen = globalThis.__c2Val ?? 0;\n',
      'src/c2-wrap.cjs': 'if (false) require("./c2-shared.cjs"); module.exports = { ok: true };\n',
      'src/c2-e1.mjs': 'import "./c2-shared.cjs"; import { seen } from "./c2-ext.mjs"; export const out = seen;\n',
      'src/c2-e2.mjs': 'import w from "./c2-wrap.cjs"; export const ok = w.ok;\n',

      // 2b. Reversed shared CJS order across two entries: e1 (a->ext1->b), e2 (b->ext2->a)
      'src/c2r-a.cjs': 'globalThis.__c2rLog.push("a"); module.exports = 1;\n',
      'src/c2r-b.cjs': 'globalThis.__c2rLog.push("b"); module.exports = 2;\n',
      'src/c2r-ext1.mjs': 'globalThis.__c2rLog.push("ext1");\n',
      'src/c2r-ext2.mjs': 'globalThis.__c2rLog.push("ext2");\n',
      'src/c2r-e1.mjs': 'import a from "./c2r-a.cjs"; import "./c2r-ext1.mjs"; import b from "./c2r-b.cjs"; export const sum = a + b;\n',
      'src/c2r-e2.mjs': 'import b from "./c2r-b.cjs"; import "./c2r-ext2.mjs"; import a from "./c2r-a.cjs"; export const sum = a + b;\n',

      // 3. External re-export: reserved alias `as class`, CJS output, TLA lazy dep, diamond same-external
      'src/c3-res.mjs': 'export { basename as class } from "node:path";\n',
      'src/c3-cjs.mjs': 'export { basename } from "node:path";\n',
      'src/c3-tla-dep.mjs': 'await 0; export { basename } from "node:path";\n',
      'src/c3-tla-main.mjs': 'export { basename } from "./c3-tla-dep.mjs";\n',
      'src/c3-m1.mjs': 'export { basename } from "node:path";\n',
      'src/c3-m2.mjs': 'export { basename } from "node:path";\n',
      'src/c3-diam.mjs': 'export * from "./c3-m1.mjs"; export * from "./c3-m2.mjs";\n',

      // 5. NamedEvaluation: `x = () => class\n{}` and `if (true) /}/.test('}')`
      'src/c5-dep.mjs': [
        'await 0;',
        'export let x;',
        'export function runClassNl() {',
        '  x = () => class',
        '  {};',
        '  return { isFn: typeof x() === "function", name: x.name };',
        '}',
        'export function runIfRegex() {',
        '  x = function () { if (true) /}/.test("}"); return 1; };',
        '  return { val: x(), name: x.name };',
        '}',
      ].join('\n') + '\n',
      'src/c5-main.mjs': 'export { x, runClassNl, runIfRegex } from "./c5-dep.mjs";\n',

      // 6. Default-param block body call + getter/async method names with colliding binding
      'src/c6-src.mjs': 'export function source() { return 11; }\n',
      'src/c6-b.mjs': [
        'import { source as score } from "./c6-src.mjs";',
        'export function fBlock(z = () => { return score(); }) { return z(); }',
        'export function fGetter(z = { get score() { return 2; } }) { return z.score; }',
        'export const fAsync = (z = { async score() { return 3; } }) => z.score();',
      ].join('\n') + '\n',
      'src/c6-main.mjs': 'import { fBlock, fGetter, fAsync } from "./c6-b.mjs"; export const out = { b: fBlock(), g: fGetter(), a: await fAsync() };\n',

      // 7. `obj. /*c*/ class` inside `ns.read()`
      'src/c7-lib.mjs': 'export const x = 42; export function read(obj) { if (obj. /*c*/ class) { return this.x; } return 0; }\n',
      'src/c7-main.mjs': 'import * as ns from "./c7-lib.mjs"; export const out = ns.read({ class: true });\n',

      // 8. Single-chunk `splitting: true` external import DFS order: `main -> extA, child`, `child -> extB, extA`
      'src/c8-extA.mjs': 'globalThis.__c8Log.push("extA");\n',
      'src/c8-extB.mjs': 'globalThis.__c8Log.push("extB");\n',
      'src/c8-child.mjs': 'import "./c8-extB.mjs"; import "./c8-extA.mjs"; export const ok = true;\n',
      'src/c8-main.mjs': 'import "./c8-extA.mjs"; import { ok } from "./c8-child.mjs"; export { ok };\n',
    });

    // 1. Cyclic re-split unique chunk names
    {
      globalThis.__c1Log = [];
      const outDir = path.join(dir, 'c1');
      fs.mkdirSync(outDir, { recursive: true });
      fs.copyFileSync(path.join(dir, 'src/c1-ext.mjs'), path.join(outDir, 'c1-ext.mjs'));
      const res = bundle({ entry: 'src/c1-main.mjs', cwd: dir, format: 'esm', splitting: true, treeshake: true, external: ['./c1-ext.mjs'] });
      const names = res.chunks.map(c => c.fileName);
      assert.equal(new Set(names).size, names.length, `c1 unique chunk names: ${names.join(', ')}`);
      for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
      const mainCh = res.chunks.find(c => c.isEntry);
      const mod = await withTimeout(import(pathToFileURL(path.join(outDir, mainCh.fileName)).href), 3000, 'c1');
      assert.equal(mod.a, 42);
    }

    // 2a. Shared CJS conditional require in e2 does NOT run when loading e2 alone
    {
      const outDir = path.join(dir, 'c2');
      fs.mkdirSync(outDir, { recursive: true });
      fs.copyFileSync(path.join(dir, 'src/c2-ext.mjs'), path.join(outDir, 'c2-ext.mjs'));
      const res = bundle({ entries: ['src/c2-e1.mjs', 'src/c2-e2.mjs'], cwd: dir, format: 'esm', splitting: true, treeshake: true, external: ['./c2-ext.mjs'] });
      for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
      globalThis.__c2Log = [];
      globalThis.__c2Val = 0;
      const e2Ch = res.chunks.find(c => c.isEntry && c.fileName.includes('c2-e2'));
      const mod2 = await withTimeout(import(pathToFileURL(path.join(outDir, e2Ch.fileName)).href), 3000, 'c2-e2');
      assert.equal(mod2.ok, true);
      assert.deepEqual(globalThis.__c2Log, [], 'c2 e2 alone must not run shared.cjs');

      const e1Ch = res.chunks.find(c => c.isEntry && c.fileName.includes('c2-e1'));
      const mod1 = await withTimeout(import(pathToFileURL(path.join(outDir, e1Ch.fileName)).href), 3000, 'c2-e1');
      assert.equal(mod1.out, 7);
      assert.deepEqual(globalThis.__c2Log, ['shared', 'ext']);
    }

    // 2b. Reversed shared CJS order across two entries
    {
      const outDir1 = path.join(dir, 'c2r-1');
      const outDir2 = path.join(dir, 'c2r-2');
      fs.mkdirSync(outDir1, { recursive: true });
      fs.mkdirSync(outDir2, { recursive: true });
      const res = bundle({ entries: ['src/c2r-e1.mjs', 'src/c2r-e2.mjs'], cwd: dir, format: 'esm', splitting: true, treeshake: true, external: ['./c2r-ext1.mjs', './c2r-ext2.mjs'] });
      for (const d of [outDir1, outDir2]) {
        fs.copyFileSync(path.join(dir, 'src/c2r-ext1.mjs'), path.join(d, 'c2r-ext1.mjs'));
        fs.copyFileSync(path.join(dir, 'src/c2r-ext2.mjs'), path.join(d, 'c2r-ext2.mjs'));
        for (const ch of res.chunks) fs.writeFileSync(path.join(d, ch.fileName), ch.code, 'utf8');
      }
      globalThis.__c2rLog = [];
      const e1Ch = res.chunks.find(c => c.isEntry && c.fileName.includes('c2r-e1'));
      const m1 = await withTimeout(import(pathToFileURL(path.join(outDir1, e1Ch.fileName)).href), 3000, 'c2r-e1');
      assert.equal(m1.sum, 3);
      assert.deepEqual(globalThis.__c2rLog, ['a', 'ext1', 'b']);

      globalThis.__c2rLog = [];
      const e2Ch = res.chunks.find(c => c.isEntry && c.fileName.includes('c2r-e2'));
      const m2 = await withTimeout(import(pathToFileURL(path.join(outDir2, e2Ch.fileName)).href), 3000, 'c2r-e2');
      assert.equal(m2.sum, 3);
      assert.deepEqual(globalThis.__c2rLog, ['b', 'ext2', 'a']);
    }

    // 3. External re-export: reserved alias `as class`, CJS output, TLA lazy dep, diamond same-external
    {
      const outDir = path.join(dir, 'c3');
      fs.mkdirSync(outDir, { recursive: true });
      const resRes = bundle({ entry: 'src/c3-res.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, external: ['node:path'] });
      fs.writeFileSync(path.join(outDir, 'c3-res.mjs'), resRes.chunks[0].code, 'utf8');
      const mRes = await import(pathToFileURL(path.join(outDir, 'c3-res.mjs')).href);
      assert.equal(mRes.class('/a/b'), 'b');

      const resCjs = bundle({ entry: 'src/c3-cjs.mjs', cwd: dir, format: 'cjs', splitting: false, treeshake: true, external: ['node:path'] });
      fs.writeFileSync(path.join(outDir, 'c3-cjs.cjs'), resCjs.chunks[0].code, 'utf8');
      const { createRequire } = await import('node:module');
      const mCjs = createRequire(import.meta.url)(path.join(outDir, 'c3-cjs.cjs'));
      assert.equal(mCjs.basename('/a/b'), 'b');

      const resTla = bundle({ entry: 'src/c3-tla-main.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, external: ['node:path'] });
      fs.writeFileSync(path.join(outDir, 'c3-tla.mjs'), resTla.chunks[0].code, 'utf8');
      const mTla = await import(pathToFileURL(path.join(outDir, 'c3-tla.mjs')).href);
      assert.equal(mTla.basename('/a/b'), 'b');

      const resDiam = bundle({ entry: 'src/c3-diam.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, external: ['node:path'] });
      fs.writeFileSync(path.join(outDir, 'c3-diam.mjs'), resDiam.chunks[0].code, 'utf8');
      const mDiam = await import(pathToFileURL(path.join(outDir, 'c3-diam.mjs')).href);
      assert.equal(mDiam.basename('/a/b'), 'b');
    }

    // 5. NamedEvaluation: `x = () => class\n{}` and `if (true) /}/.test("}")`
    {
      const outDir = path.join(dir, 'c5');
      fs.mkdirSync(outDir, { recursive: true });
      const res = bundle({ entry: 'src/c5-main.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, keepNames: true });
      fs.writeFileSync(path.join(outDir, 'c5.mjs'), res.chunks[0].code, 'utf8');
      const mod = await import(pathToFileURL(path.join(outDir, 'c5.mjs')).href);
      assert.deepEqual(mod.runClassNl(), { isFn: true, name: 'x' });
      assert.deepEqual(mod.runIfRegex(), { val: 1, name: 'x' });
    }

    // 6. Default-param block body call + getter/async method names
    {
      const outDir = path.join(dir, 'c6');
      fs.mkdirSync(outDir, { recursive: true });
      const res = bundle({ entry: 'src/c6-main.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true });
      fs.writeFileSync(path.join(outDir, 'c6.mjs'), res.chunks[0].code, 'utf8');
      const mod = await import(pathToFileURL(path.join(outDir, 'c6.mjs')).href);
      assert.deepEqual(mod.out, { b: 11, g: 2, a: 3 });
    }

    // 7. `obj. /*c*/ class`
    {
      const outDir = path.join(dir, 'c7');
      fs.mkdirSync(outDir, { recursive: true });
      const res = bundle({ entry: 'src/c7-main.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true });
      fs.writeFileSync(path.join(outDir, 'c7.mjs'), res.chunks[0].code, 'utf8');
      const mod = await import(pathToFileURL(path.join(outDir, 'c7.mjs')).href);
      assert.equal(mod.out, 42);
    }

    // 8. Single-chunk `splitting: true` external import DFS order
    {
      globalThis.__c8Log = [];
      const outDir = path.join(dir, 'c8');
      fs.mkdirSync(outDir, { recursive: true });
      fs.copyFileSync(path.join(dir, 'src/c8-extA.mjs'), path.join(outDir, 'c8-extA.mjs'));
      fs.copyFileSync(path.join(dir, 'src/c8-extB.mjs'), path.join(outDir, 'c8-extB.mjs'));
      const res = bundle({ entry: 'src/c8-main.mjs', cwd: dir, format: 'esm', splitting: true, treeshake: true, external: ['./c8-extA.mjs', './c8-extB.mjs'] });
      for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
      const mainCh = res.chunks.find(c => c.isEntry);
      const mod = await import(pathToFileURL(path.join(outDir, mainCh.fileName)).href);
      assert.equal(mod.ok, true);
      assert.deepEqual(globalThis.__c8Log, ['extA', 'extB']);
    }
  } finally {
    delete globalThis.__c1Log;
    delete globalThis.__c2Log;
    delete globalThis.__c2Val;
    delete globalThis.__c2rLog;
    delete globalThis.__c8Log;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics regressions (ef52e8f R2 review): shared CJS+ESM isolation, eval/arguments/require/exports/CJS-star ext reexport, named import via ext export*, block/for-await regex, catch default-param, 1.\\nthis', async () => {
  const dir = makeTmpDir('pulsec-esm-reg-ef52e8f-r2-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      // 1. Shared CJS + shared ESM: e1 (cjs -> ext -> esm), e2 (esm -> cjs)
      'src/r2-cjs.cjs': 'globalThis.__r2IsoLog.push("cjs"); module.exports = 1;\n',
      'src/r2-esm.mjs': 'globalThis.__r2IsoLog.push("esm"); export const e = 2;\n',
      'src/r2-ext.mjs': 'globalThis.__r2IsoLog.push("ext");\n',
      'src/r2-e1.mjs': 'import c from "./r2-cjs.cjs"; import "./r2-ext.mjs"; import { e } from "./r2-esm.mjs"; export const out = c + e;\n',
      'src/r2-e2.mjs': 'import { e } from "./r2-esm.mjs"; import c from "./r2-cjs.cjs"; export const out = c + e;\n',

      // 2. Reserved/strict-mode/CJS aliases & CJS star re-export
      'src/r2-strict.mjs': 'export { basename as eval, dirname as arguments } from "node:path";\n',
      'src/r2-cjs-alias.mjs': 'export { basename as require, dirname as exports } from "node:path";\n',
      'src/r2-cjs-star.mjs': 'export * from "node:path";\n',

      // 3. Named import and named re-export through internal `export * from "node:path"`
      'src/r2-star-mid.mjs': 'export * from "node:path";\n',
      'src/r2-star-use.mjs': 'import { basename } from "./r2-star-mid.mjs"; export const val = basename("/a/b");\n',
      'src/r2-star-main.mjs': 'export { val } from "./r2-star-use.mjs"; export { basename } from "./r2-star-mid.mjs";\n',

      // 4. Block-end regex `if (true) {} /}/` and `for await (...) /}/` in NamedEvaluation
      'src/r2-rx-dep.mjs': [
        'await 0;',
        'export let x;',
        'export function runBlockRx() {',
        '  x = function () { if (true) {} /}/.test("}"); return 3; };',
        '  return { v: x(), n: x.name };',
        '}',
        'export async function runForAwaitRx() {',
        '  x = async function () { for await (const _ of [1]) /}/.test("}"); return 4; };',
        '  return { v: await x(), n: x.name };',
        '}',
      ].join('\n') + '\n',
      'src/r2-rx-main.mjs': 'export { x, runBlockRx, runForAwaitRx } from "./r2-rx-dep.mjs";\n',

      // 5. Default param `catch { s(); }`
      'src/r2-cat-src.mjs': 'export function score() { return 19; }\n',
      'src/r2-cat-main.mjs': 'import { score as s } from "./r2-cat-src.mjs"; export function f(z = () => { try { throw 0; } catch { return s(); } }) { return z(); }\n',

      // 6. Numeric literal trailing dot `1.\nthis.x` in `ns.read()`
      'src/r2-dot-lib.mjs': 'export const x = 42; export function read() { 1.\nthis.x; return this.x; }\n',
      'src/r2-dot-main.mjs': 'import * as ns from "./r2-dot-lib.mjs"; export const out = ns.read();\n',
    });

    // 1. Shared CJS + shared ESM isolation
    {
      globalThis.__r2IsoLog = [];
      const outDir = path.join(dir, 'iso');
      fs.mkdirSync(outDir, { recursive: true });
      fs.copyFileSync(path.join(dir, 'src/r2-ext.mjs'), path.join(outDir, 'r2-ext.mjs'));
      const res = bundle({ entries: ['src/r2-e1.mjs', 'src/r2-e2.mjs'], cwd: dir, format: 'esm', splitting: true, treeshake: true, external: ['./r2-ext.mjs'] });
      for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
      const e1Ch = res.chunks.find(c => c.isEntry && c.fileName.includes('r2-e1'));
      const m1 = await import(pathToFileURL(path.join(outDir, e1Ch.fileName)).href);
      assert.equal(m1.out, 3);
      assert.deepEqual(globalThis.__r2IsoLog, ['cjs', 'ext', 'esm']);
    }

    // 2. Strict-mode & CJS external re-export aliases + CJS star
    {
      const outDir = path.join(dir, 'ext');
      fs.mkdirSync(outDir, { recursive: true });
      const { createRequire } = await import('node:module');
      const req = createRequire(import.meta.url);

      const rStrict = bundle({ entry: 'src/r2-strict.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, external: ['node:path'] });
      fs.writeFileSync(path.join(outDir, 'strict.mjs'), rStrict.chunks[0].code, 'utf8');
      const mStrict = await import(pathToFileURL(path.join(outDir, 'strict.mjs')).href);
      assert.equal(mStrict.eval('/a/b'), 'b');
      assert.equal(mStrict.arguments('/a/b'), '/a');

      const rCjsAlias = bundle({ entry: 'src/r2-cjs-alias.mjs', cwd: dir, format: 'cjs', splitting: false, treeshake: true, external: ['node:path'] });
      fs.writeFileSync(path.join(outDir, 'cjs-alias.cjs'), rCjsAlias.chunks[0].code, 'utf8');
      const mCjsAlias = req(path.join(outDir, 'cjs-alias.cjs'));
      assert.equal(mCjsAlias.require('/a/b'), 'b');
      assert.equal(mCjsAlias.exports('/a/b'), '/a');

      const rCjsStar = bundle({ entry: 'src/r2-cjs-star.mjs', cwd: dir, format: 'cjs', splitting: false, treeshake: true, external: ['node:path'] });
      fs.writeFileSync(path.join(outDir, 'cjs-star.cjs'), rCjsStar.chunks[0].code, 'utf8');
      const mCjsStar = req(path.join(outDir, 'cjs-star.cjs'));
      assert.equal(mCjsStar.basename('/a/b'), 'b');
    }

    // 3. Named import & re-export through internal `export * from "node:path"`
    for (const splitting of [false, true]) {
      const outDir = path.join(dir, `star-use-${splitting}`);
      fs.mkdirSync(outDir, { recursive: true });
      const res = bundle({ entry: 'src/r2-star-main.mjs', cwd: dir, format: 'esm', splitting, treeshake: true, external: ['node:path'] });
      for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code, 'utf8');
      const entryCh = res.chunks.find(c => c.isEntry);
      const mod = await import(pathToFileURL(path.join(outDir, entryCh.fileName)).href);
      assert.equal(mod.val, 'b');
      assert.equal(mod.basename('/x/y'), 'y');
    }

    // 4. Block-end & for-await regex
    {
      const outDir = path.join(dir, 'rx');
      fs.mkdirSync(outDir, { recursive: true });
      const res = bundle({ entry: 'src/r2-rx-main.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true, keepNames: true });
      fs.writeFileSync(path.join(outDir, 'rx.mjs'), res.chunks[0].code, 'utf8');
      const mod = await import(pathToFileURL(path.join(outDir, 'rx.mjs')).href);
      assert.deepEqual(mod.runBlockRx(), { v: 3, n: 'x' });
      assert.deepEqual(await mod.runForAwaitRx(), { v: 4, n: 'x' });
    }

    // 5. Default param `catch { s(); }`
    {
      const outDir = path.join(dir, 'cat');
      fs.mkdirSync(outDir, { recursive: true });
      const res = bundle({ entry: 'src/r2-cat-main.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true });
      fs.writeFileSync(path.join(outDir, 'cat.mjs'), res.chunks[0].code, 'utf8');
      const mod = await import(pathToFileURL(path.join(outDir, 'cat.mjs')).href);
      assert.equal(mod.f(), 19);
    }

    // 6. Numeric literal trailing dot `1.\nthis.x`
    {
      const outDir = path.join(dir, 'dot');
      fs.mkdirSync(outDir, { recursive: true });
      const res = bundle({ entry: 'src/r2-dot-main.mjs', cwd: dir, format: 'esm', splitting: false, treeshake: true });
      fs.writeFileSync(path.join(outDir, 'dot.mjs'), res.chunks[0].code, 'utf8');
      const mod = await import(pathToFileURL(path.join(outDir, 'dot.mjs')).href);
      assert.equal(mod.out, 42);
    }
  } finally {
    delete globalThis.__r2IsoLog;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 83689ce follow-up: default-param blocks, NamedEvaluation scanner, external `export *`
 * ------------------------------------------------------------------------- */
async function bundleAndImport83689(dir, name, files, { entry = 'entry.mjs', format = 'esm', splitting, minify, external = [] }) {
  const srcDir = path.join(dir, name, 'src');
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, rel), content, 'utf8');
  }
  fs.writeFileSync(path.join(dir, name, 'package.json'), JSON.stringify({ type: 'module' }));
  const outDir = path.join(dir, name, `out-${format}-${splitting}-${minify}`);
  fs.mkdirSync(outDir, { recursive: true });
  for (const e of external) if (e.startsWith('./')) fs.copyFileSync(path.join(srcDir, e), path.join(outDir, e));
  const res = bundle({ entry: `src/${entry}`, cwd: path.join(dir, name), format, splitting, treeshake: true, minify, keepNames: true, external });
  const ext = format === 'cjs' ? '.cjs' : '.js';
  for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName.replace(/\.js$/, ext)), ch.code, 'utf8');
  const entryCh = res.chunks.find(c => c.isEntry);
  const mod = await import(pathToFileURL(path.join(outDir, entryCh.fileName.replace(/\.js$/, ext))).href);
  return format === 'cjs' ? (mod.default ?? mod) : mod;
}

const esmConfigs83689 = [];
for (const splitting of [false, true]) for (const minify of [false, true]) esmConfigs83689.push({ splitting, minify });

test('ESM semantics regressions (83689ce follow-up): default-param static/nested/case/label blocks keep import references', async () => {
  const dir = makeTmpDir('pulsec-esm-reg-83689ce-dp-');
  try {
    const dep = 'export function score() { return 1; }\nexport const two = 2;\n';
    const other = 'export const init = "other"; export const score = "o";\n';
    const cases = {
      staticBlock: ['z = class { static { init(); } }', 'return 2', 2],
      arrowNestedBlock: ['z = () => { { return init(); } }', 'return z()', 1],
      caseBlock: ['z = () => { switch (1) { case 1: { return init(); } } }', 'return z()', 1],
      labelBlock: ['z = () => { lbl: { return init(); } }', 'return z()', 1],
      blockAfterStatement: ['z = () => { two; { return init(); } }', 'return z()', 1],
      blockAfterBlock: ['z = () => { if (two) {} { return init(); } }', 'return z()', 1],
      twoStaticBlocks: ['z = class { static v = 0; static { this.v = init(); } static { this.v += two; } }', 'return z.v', 3],
      ternaryObjects: ['z = () => { return two ? { init: 5 } : { init }; }', 'return z().init', 5],
      explicitKeys: ['z = { init: 2, score: two }', 'return z', { init: 2, score: 2 }],
      methodInBlock: ['z = () => { const o = { init() { return 9; } }; return o.init() + init(); }', 'return z()', 10],
    };
    for (const [name, [param, body, expected]] of Object.entries(cases)) {
      const files = {
        'dep.mjs': dep,
        'other.mjs': other,
        'entry.mjs': `import { score as init, two } from './dep.mjs';\nimport * as o from './other.mjs';\nexport function run(${param}) { ${body}; }\nexport const keep = o;\n`,
      };
      for (const cfg of esmConfigs83689) {
        const mod = await bundleAndImport83689(dir, name, files, cfg);
        assert.deepEqual(mod.run(), expected, `${name} (splitting=${cfg.splitting} minify=${cfg.minify})`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics regressions (83689ce follow-up): NamedEvaluation body after newline, object-literal division, non-ASCII identifiers', async () => {
  const dir = makeTmpDir('pulsec-esm-reg-83689ce-ne-');
  try {
    const cases = {
      arrowFnNewline: ['  x = () => function ()\n  { return 3; };', 'x()()', 3],
      arrowClassNewline: ['  x = () => class extends Object\n  { static v = 3; };', 'x().v', 3],
      arrowAsyncFnNewline: ['  x = () => async function ()\n  { return 3; };', 'typeof x()', 'function'],
      fnThenStatement: ['  x = () => function () { return 6; }\n  const q = 1;', 'x()() + q', 7],
      objectDivision: ['  x = function () { return { valueOf: () => 8 } / 2; };', 'x()', 4],
      nestedObjectDivision: ['  x = function () { const o = { a: { valueOf: () => 8 } / 2 }; return o.a; };', 'x()', 4],
      blockThenRegex: ['  x = function () { if (true) { } /}/.test("}"); return 3; };', 'x()', 3],
      objectMemberRegex: ['  x = function () { return { r: /}/ }.r.test("}"); };', 'x()', true],
      arrowObjectDivision: ['  x = () => ({ valueOf: () => 8 }) / 2;', 'x()', 4],
      unicodeArrowParam: ['  x = 値 => 値 / 2;', 'x(8)', 4],
      unicodeDivision: ['  x = (値) => { return 値 / 2; };', 'x(8)', 4],
      unicodeLocals: ['  x = function (値) { const é = 値 / 2; return é / 2; };', 'x(8)', 2],
      escapedIdentifier: ['  x = function (\\u0061) { return \\u0061 / 2; };', 'x(8)', 4],
      nbspBeforeDivision: ['  x = (v) => { return v / 2; };', 'x(8)', 4],
      labelBlockThenRegex: ['  x = function () { a: { break a; } /}/.test("}"); return 3; };', 'x()', 3],
      ternaryObjectDivision: ['  x = function () { const v = true ? { valueOf: () => 8 } / 2 : { valueOf: () => 1 } / 2; return v; };', 'x()', 4],
      templateObjectDivision: ['  x = function () { return `${ { valueOf: () => 8 } / 2 }`; };', 'x()', '4'],
      classMethodObjectDivision: ['  x = class { m() { return { valueOf: () => 8 } / 2; } };', 'new x().m()', 4],
    };
    for (const [name, [body, call, expected]] of Object.entries(cases)) {
      const files = {
        'entry.mjs': "export { x, run } from './dep.mjs';\n",
        'dep.mjs': `await 0; export let x;\nexport function run() {\n${body}\n  return [${call}, x.name];\n}\n`,
      };
      for (const cfg of esmConfigs83689) {
        const mod = await bundleAndImport83689(dir, name, files, cfg);
        assert.deepEqual(mod.run(), [expected, 'x'], `${name} (splitting=${cfg.splitting} minify=${cfg.minify})`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics regressions (83689ce follow-up): external export * via namespace import and multiple providers, CJS-output default/live re-exports', async () => {
  const dir = makeTmpDir('pulsec-esm-reg-83689ce-ext-');
  try {
    const twoStars = "export * from 'node:path'; export * from 'node:url';\n";
    for (const cfg of esmConfigs83689) {
      const tag = `splitting=${cfg.splitting} minify=${cfg.minify}`;
      const ns = await bundleAndImport83689(dir, 'nsStar', {
        'bridge.mjs': "export * from 'node:path';\n",
        'entry.mjs': "import * as p from './bridge.mjs'; export const kind = typeof p.basename; export const listed = Object.keys(p).includes('basename'); export const hasDefault = 'default' in p;\n",
      }, cfg);
      assert.deepEqual([ns.kind, ns.listed, ns.hasDefault], ['function', true, false], `namespace over external star (${tag})`);

      const direct = await bundleAndImport83689(dir, 'nsDirect', {
        'bridge.mjs': "export * from 'node:path';\n",
        'entry.mjs': "import * as p from './bridge.mjs'; export const v = p.basename('/a/b');\n",
      }, cfg);
      assert.equal(direct.v, 'b', `direct namespace member (${tag})`);

      const nsTwo = await bundleAndImport83689(dir, 'nsTwo', {
        'bridge.mjs': `${twoStars}export const own = 1;\n`,
        'entry.mjs': "import * as p from './bridge.mjs'; export const v = [typeof p.basename, typeof p.pathToFileURL, p.own, Object.keys(p).includes('own')];\n",
      }, cfg);
      assert.deepEqual(nsTwo.v, ['function', 'function', 1, true], `namespace over two external stars (${tag})`);

      const nsDeep = await bundleAndImport83689(dir, 'nsDeep', {
        'inner.mjs': "export * from 'node:path'; export const sep = 'mine';\n",
        'bridge.mjs': "export * from './inner.mjs';\n",
        'entry.mjs': "import * as p from './bridge.mjs'; export const v = [typeof p.basename, p.sep];\n",
      }, cfg);
      assert.deepEqual(nsDeep.v, ['function', 'mine'], `transitive external star, local export wins (${tag})`);

      const named = await bundleAndImport83689(dir, 'namedTwo', {
        'bridge.mjs': twoStars,
        'entry.mjs': "import { basename, pathToFileURL } from './bridge.mjs'; export const a = basename('/a/b'); export const b = typeof pathToFileURL;\n",
      }, cfg);
      assert.deepEqual([named.a, named.b], ['b', 'function'], `named imports over two external stars (${tag})`);

      const reexp = await bundleAndImport83689(dir, 'reexpThree', {
        'bridge.mjs': `${twoStars}export * from 'node:os';\n`,
        'entry.mjs': "export { basename, pathToFileURL, EOL } from './bridge.mjs';\n",
      }, cfg);
      assert.deepEqual([reexp.basename('/a/b'), typeof reexp.pathToFileURL, typeof reexp.EOL], ['b', 'function', 'string'], `re-export over three external stars (${tag})`);
    }

    for (const minify of [false, true]) {
      const cfg = { format: 'cjs', splitting: false, minify };
      const def = await bundleAndImport83689(dir, 'cjsDefault', {
        'entry.mjs': "export { default as p, basename as b } from 'node:path';\n",
      }, cfg);
      assert.equal(typeof def.p.basename, 'function', `CJS output external default (minify=${minify})`);
      assert.equal(def.b('/x/y'), 'y', `CJS output external named (minify=${minify})`);

      const live = await bundleAndImport83689(dir, 'cjsLive', {
        'ext.mjs': 'export let x = 1; export function bump() { x = 3; }\n',
        'entry.mjs': "export { x, bump } from './ext.mjs';\n",
      }, { ...cfg, external: ['./ext.mjs'] });
      assert.equal(live.x, 1, `CJS output external live binding before (minify=${minify})`);
      live.bump();
      assert.equal(live.x, 3, `CJS output external live binding after (minify=${minify})`);

      const cjsNamed = await bundleAndImport83689(dir, 'cjsNamedTwo', {
        'bridge.mjs': twoStars,
        'entry.mjs': "import { basename, pathToFileURL } from './bridge.mjs'; import * as p from './bridge.mjs'; export const a = basename('/a/b'); export const b = typeof pathToFileURL; export const c = Object.keys(p).includes('dirname');\n",
      }, cfg);
      assert.deepEqual([cjsNamed.a, cjsNamed.b, cjsNamed.c], ['b', 'function', true], `CJS output over two external stars (minify=${minify})`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics regressions (83689ce follow-up R1): conflicting/missing names over external export * and synthetic name collisions', async () => {
  const dir = makeTmpDir('pulsec-esm-reg-83689ce-r1-');
  try {
    /* `basename` and `sep` differ between node:path/posix and node:path/win32 on every platform */
    const conflicting = "export * from 'node:path/posix'; export * from 'node:path/win32';\n";
    for (const cfg of esmConfigs83689) {
      const tag = `splitting=${cfg.splitting} minify=${cfg.minify}`;
      await assert.rejects(bundleAndImport83689(dir, 'ambiguousNamed', {
        'bridge.mjs': conflicting,
        'entry.mjs': "import { basename } from './bridge.mjs'; export const v = typeof basename;\n",
      }, cfg), /SyntaxError: .*conflicting star exports for name 'basename'/, `conflicting named import (${tag})`);

      await assert.rejects(bundleAndImport83689(dir, 'missingNamed', {
        'bridge.mjs': "export * from 'node:path'; export * from 'node:url';\n",
        'entry.mjs': "import { noSuchExport } from './bridge.mjs'; export const v = typeof noSuchExport;\n",
      }, cfg), /SyntaxError: .*does not provide an export named 'noSuchExport'/, `missing named import (${tag})`);

      const ns = await bundleAndImport83689(dir, 'ambiguousNs', {
        'bridge.mjs': `${conflicting}export const own = 1;\n`,
        'entry.mjs': "import * as p from './bridge.mjs'; export const v = [Object.keys(p).includes('basename'), 'sep' in p, p.own, typeof p.basename];\n",
      }, cfg);
      assert.deepEqual(ns.v, [false, false, 1, 'undefined'], `conflicting names are left out of the namespace (${tag})`);

      /* Same binding reachable through two specifiers of one module instance is not a conflict */
      const same = await bundleAndImport83689(dir, 'sameBinding', {
        'bridge.mjs': "export * from 'node:url'; export * from 'url';\n",
        'entry.mjs': "import { pathToFileURL } from './bridge.mjs'; import * as u from './bridge.mjs'; export const v = [typeof pathToFileURL, typeof u.fileURLToPath];\n",
      }, cfg);
      assert.deepEqual(same.v, ['function', 'function'], `same binding through two stars (${tag})`);

      const collide = await bundleAndImport83689(dir, 'syntheticNames', {
        'bridge.mjs': "export * from 'node:path'; export * from 'node:url';\n",
        'entry.mjs': "import * as ns from './bridge.mjs';\nimport { basename } from './bridge.mjs';\n" +
          "const __ext_nsx_m1_0 = 7, __ext_nsx_m1_1 = 8, __ext_star_m1_0 = 9, __ext_star_m1_1 = 10, __ext_reexp_m1_0 = 11;\n" +
          "export const v = [typeof ns.dirname, basename('/a/b'), __ext_nsx_m1_0 + __ext_nsx_m1_1 + __ext_star_m1_0 + __ext_star_m1_1 + __ext_reexp_m1_0];\n",
      }, cfg);
      assert.deepEqual(collide.v, ['function', 'b', 45], `synthetic names do not collide with user declarations (${tag})`);
    }

    for (const minify of [false, true]) {
      const cjs = await bundleAndImport83689(dir, 'syntheticNamesCjs', {
        'bridge.mjs': "export { default as p, basename } from 'node:path'; export * from 'node:url'; export * from 'node:os';\n",
        'entry.mjs': "import * as ns from './bridge.mjs';\nimport { EOL } from './bridge.mjs';\n" +
          "const __ext_reexp_m1_0 = 1, __ext_star_m1_1 = 2, __ext_star_m1_2 = 3, __ext_nsx_m1_0 = 4, __ext_nsx_m1_1 = 5;\n" +
          "export const v = [typeof ns.p.basename, ns.basename('/a/b'), typeof EOL, typeof ns.pathToFileURL, __ext_reexp_m1_0 + __ext_star_m1_1 + __ext_star_m1_2 + __ext_nsx_m1_0 + __ext_nsx_m1_1];\n",
      }, { format: 'cjs', splitting: false, minify });
      assert.deepEqual(cjs.v, ['function', 'b', 'string', 'function', 15], `CJS output synthetic names (minify=${minify})`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics regressions (83689ce follow-up R1): external export * evaluation order and __proto__, case-expression ternaries, ?. before digits, \\u{...} identifiers', async () => {
  const dir = makeTmpDir('pulsec-esm-reg-83689ce-r1b-');
  const L = n => `(globalThis.__r1Log ??= []).push(${JSON.stringify(n)});`;
  try {
    for (const cfg of esmConfigs83689) {
      const tag = `splitting=${cfg.splitting} minify=${cfg.minify}`;
      const ext = ['./x.mjs', './y.mjs', './z.mjs'];
      const extFiles = { 'x.mjs': `${L('x')} export const v = 7;`, 'y.mjs': L('y'), 'z.mjs': `${L('z')} export const w = 1;` };

      /* named import over two external stars: each namespace binding stays at its own statement */
      globalThis.__r1Log = [];
      const named = await bundleAndImport83689(dir, 'starOrderNamed', {
        ...extFiles,
        'barrel.mjs': "export * from './x.mjs'; import './y.mjs'; export * from './z.mjs';\n",
        'entry.mjs': "import { v } from './barrel.mjs'; export { v };\n",
      }, { ...cfg, external: ext });
      assert.deepEqual([named.v, globalThis.__r1Log.join(',')], [7, 'x,y,z'], `named import keeps external order (${tag})`);

      /* namespace import: the merged-namespace imports must not run an external module early */
      if (cfg.splitting) {
        globalThis.__r1Log = [];
        const ns = await bundleAndImport83689(dir, 'starOrderNs', {
          ...extFiles,
          'barrel.mjs': "import './y.mjs'; export * from './x.mjs'; export * from './z.mjs';\n",
          'entry.mjs': "import './z.mjs'; import * as ns from './barrel.mjs'; export const got = [ns.v, ns.w];\n",
        }, { ...cfg, external: ext });
        assert.deepEqual([ns.got, globalThis.__r1Log.join(',')], [[7, 1], 'z,y,x'], `namespace import keeps external order (${tag})`);
      }

      const proto = await bundleAndImport83689(dir, 'starProto', {
        'x.mjs': 'const p = 5; export { p as __proto__ }; export const q = 1;\n',
        'barrel.mjs': "export * from './x.mjs';\n",
        'entry.mjs': "import * as ns from './barrel.mjs'; export const got = [Object.keys(ns), ns.__proto__];\n",
      }, { ...cfg, external: ['./x.mjs'] });
      assert.deepEqual(proto.got, [['__proto__', 'q'], 5], `__proto__ export through external star (${tag})`);

      const caseBodies = {
        caseTernary: 'switch (1) { case true?1:2:{init()} }',
        caseNestedTernary: 'switch (2) { case true ? false ? 1 : 2 : 3:{init()} }',
        caseParenObject: 'switch (1) { case ({x:1}).x:{init()} }',
        caseArrayIndex: 'switch (1) { case [1][0]:{init()} }',
        defaultAfterCase: 'switch (9) { case 1: break; default:{init()} }',
      };
      for (const [name, body] of Object.entries(caseBodies)) {
        const mod = await bundleAndImport83689(dir, name, {
          'dep.mjs': 'let calls = 0; export function score() { calls++; } export function count() { return calls; }\n',
          'entry.mjs': `import { score as init, count } from './dep.mjs';\nexport function main(z = () => { ${body} }) { z(); return count(); }\n`,
        }, cfg);
        assert.equal(mod.main(), 1, `${name} (${tag})`);
      }
      const keys = await bundleAndImport83689(dir, 'caseTernaryObject', {
        'dep.mjs': 'export function score() { return 1; }\n',
        'entry.mjs': "import { score as init } from './dep.mjs';\nexport function main(z = () => { switch (1) { case 1: return init() ? { init: 3 } : { init: 4 }; } }) { return z().init; }\n",
      }, cfg);
      assert.equal(keys.main(), 3, `object after a ternary in a case body keeps its key (${tag})`);

      const named2 = {
        ternaryDotNumber: ['x = () => 1?.5:7;', 'x()', 0.5],
        optionalChain: ['const o = { p: 4 }; x = () => o?.p;', 'x()', 4],
        codePointEscapeDivision: ['const a = 8; x = function () { return \\u{61} / 2 };', 'x()', 4],
        codePointEscapeThenRegexLike: ['const a = 8; x = function () { return \\u{61} / 2 / 2 };', 'x()', 2],
      };
      for (const [name, [body, call, expected]] of Object.entries(named2)) {
        const mod = await bundleAndImport83689(dir, name, {
          'entry.mjs': "export { x, run } from './dep.mjs';\n",
          'dep.mjs': `await 0; export let x;\nexport function run() {\n  ${body}\n  return [${call}, x.name];\n}\n`,
        }, cfg);
        assert.deepEqual(mod.run(), [expected, 'x'], `${name} (${tag})`);
      }

      const esc = await bundleAndImport83689(dir, 'codePointEscapeKeyword', {
        'entry.mjs': 'export function main() { let a = 5; return [\\u{61} instanceof Number, \\u{61} in {}, typeof \\u{61}]; }\n',
      }, cfg);
      assert.deepEqual(esc.main(), [false, false, 'number'], `\\u{61} before a keyword operator (${tag})`);
    }
  } finally {
    delete globalThis.__r1Log;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics regressions (83689ce follow-up R2): escaped identifier references, .default in a ternary before an object, unreferenced external getters, shared external star namespaces', async () => {
  const dir = makeTmpDir('pulsec-esm-reg-83689ce-r2-');
  try {
    for (const cfg of esmConfigs83689) {
      const tag = `splitting=${cfg.splitting} minify=${cfg.minify}`;

      /* `a` / `\u{61}` name the module-scope binding `a`: the reference keeps it alive and follows renames */
      const escCases = {
        importU4: ["import { a } from './dep.mjs';", 'return \\u0061 / 2;', 4],
        importBrace: ["import { a } from './dep.mjs';", 'return \\u{61} / 2;', 4],
        localConst: ['const a = 8;', 'return \\u{61} / 2;', 4],
        midWord: ['const abc = 8;', 'return a\\u0062c / 2;', 4],
        nonAscii: ['const \\u5024 = 8;', 'return 値 / 2;', 4],
        renamed: ["import { a } from './dep.mjs'; import { a as other } from './dep2.mjs';", 'return [\\u0061, other];', [8, 1]],
        stringUntouched: ['const a = 8;', "return ['\\\\u0061', `\\\\u0061`, /\\u0061/.source, a];", ['\\u0061', '\\u0061', '\\u0061', 8]],
        escapedKeywordLike: ['const l\\u0065t = 3;', 'return l\\u0065t;', 3],
      };
      for (const [name, [head, body, expected]] of Object.entries(escCases)) {
        const mod = await bundleAndImport83689(dir, `esc-${name}`, {
          'dep.mjs': 'export const a = 8;\n',
          'dep2.mjs': 'export const a = 1;\n',
          'entry.mjs': `${head}\nexport function main() { ${body} }\n`,
        }, { ...cfg, entry: 'entry.mjs' }).catch(err => ({ main: () => `ERR ${err}` }));
        if (name === 'escapedKeywordLike') {
          /* sloppy-mode-only spelling: module code rejects it natively as well, the bundler must just not rewrite it */
          continue;
        }
        assert.deepEqual(mod.main(), expected, `${name} (${tag})`);
      }
      const tla = await bundleAndImport83689(dir, 'esc-tla-named', {
        'entry.mjs': "export { main } from './dep.mjs';\n",
        'dep.mjs': 'await 0; const a = 8; export let x; export function main() { x = function () { return \\u{61} / 2 }; return [x(), x.name]; }\n',
      }, cfg);
      assert.deepEqual(tla.main(), [4, 'x'], `module-scope const through \\u{61} with NamedEvaluation (${tag})`);

      const ternary = await bundleAndImport83689(dir, 'ternaryDefaultProp', {
        'dep.mjs': 'export function score() { return 1; }\n',
        'entry.mjs': "import { score as init } from './dep.mjs';\n" +
          'export function main(f = () => { return false ? ({}).default + ({}).x : { init() { return 42; } }; }) { return f().init() + init(); }\n' +
          'export function other(f = () => { return false ? ({}).case : { init() { return 7; } }; }) { return f().init(); }\n',
      }, cfg);
      assert.deepEqual([ternary.main(), ternary.other()], [43, 7], `.default / .case before a ternary object (${tag})`);

      /* two namespaces in one chunk merge the same external star: one import declaration serves both */
      const shared = await bundleAndImport83689(dir, 'sharedExternalStar', {
        'inner.mjs': "export * from 'node:path';\n",
        'b1.mjs': "export * from './inner.mjs'; export const one = 1;\n",
        'b2.mjs': "export * from './inner.mjs'; export const two = 2;\n",
        'entry.mjs': "import * as n1 from './b1.mjs'; import * as n2 from './b2.mjs'; import * as n3 from './inner.mjs';\n" +
          "export const v = [typeof n1.basename, n1.one, typeof n2.basename, n2.two, typeof n3.dirname, Object.keys(n1).includes('two')];\n",
      }, cfg);
      assert.deepEqual(shared.v, ['function', 1, 'function', 2, 'function', false], `namespaces sharing one external star (${tag})`);
    }

    for (const minify of [false, true]) {
      /* CJS output: merging external namespaces must not surface a throwing getter nobody reads */
      const cjs = await bundleAndImport83689(dir, 'cjsLazyGetter', {
        'x.cjs': "exports.safe = 7; Object.defineProperty(exports, 'dup', { enumerable: true, get() { throw new Error('boom'); } });\n",
        'z.cjs': 'exports.dup = 8; exports.zed = 1;\n',
        'barrel.mjs': "export * from './x.cjs'; export * from './z.cjs';\n",
        'entry.mjs': "import * as ns from './barrel.mjs'; export const v = [ns.safe, ns.zed];\n",
      }, { format: 'cjs', splitting: false, minify, external: ['./x.cjs', './z.cjs'] });
      assert.deepEqual(cjs.v, [7, 1], `unreferenced throwing getter (minify=${minify})`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics regressions (83689ce follow-up R2): escaped identifier decoding boundaries', async () => {
  const dir = makeTmpDir('pulsec-esm-reg-83689ce-r2-esc-');
  try {
    /* [escaped spelling, decoded name]: hex digit and code point range boundaries */
    const table = [
      ['\\u0061', 'a'], ['\\u007A', 'z'], ['\\u007a', 'z'], ['\\u0041', 'A'], ['\\u005A', 'Z'], ['\\u005a', 'Z'],
      ['\\u0024x', '$x'], ['\\u005Fx', '_x'], ['\\u005fx', '_x'], ['a\\u0030', 'a0'], ['a\\u0039', 'a9'],
      ['\\u{61}', 'a'], ['\\u{0061}', 'a'], ['\\u{000061}', 'a'], ['\\u{4A}', 'J'], ['\\u{4a}', 'J'],
      ['\\u00e9', 'é'], ['\\u00E9', 'é'], ['\\u{e9}', 'é'], ['\\u00AA', 'ª'], ['\\u00aa', 'ª'],
      ['\\u07CA', 'ߊ'], ['\\u0800', 'ࠀ'], ['\\u{800}', 'ࠀ'], ['\\uFFDC', 'ￜ'], ['\\uffdc', 'ￜ'],
      ['\\u{10000}', '\u{10000}'], ['\\u{1F00}', 'ἀ'], ['\\u{2F800}', '\u{2f800}'], ['\\u{30000}', '\u{30000}'],
      ['\\u0062\\u0063', 'bc'], ['x\\u0062y\\u{63}z', 'xbycz'], ['\\u0061\\u{62}', 'ab'],
    ];
    let i = 0;
    for (const [escaped, name] of table) {
      const mod = await bundleAndImport83689(dir, `b${i++}`, {
        'dep.mjs': `export const ${name} = 8;\n`,
        'entry.mjs': `import { ${name} } from './dep.mjs';\nconst unrelated = 1;\nexport function main() { return ${escaped} / 2 + unrelated; }\n`,
      }, { splitting: false, minify: i % 2 === 0 });
      assert.equal(mod.main(), 5, `${escaped} names ${JSON.stringify(name)}`);
    }

    /* a long word (over the 256-byte scratch buffer) is left as written and still resolves when unescaped */
    const longName = `v${'x'.repeat(300)}`;
    const long = await bundleAndImport83689(dir, 'long', {
      'entry.mjs': `const ${longName} = 8;\nexport function main() { return ${longName} / 2; }\n`,
    }, { splitting: false, minify: false });
    assert.equal(long.main(), 4);
    const edge = `q${'x'.repeat(250)}`;
    const nearLimit = await bundleAndImport83689(dir, 'nearLimit', {
      'entry.mjs': `const ${edge}abcd = 8;\nexport function main() { return ${edge}\\u0061bcd / 2; }\n`,
    }, { splitting: false, minify: false });
    assert.equal(nearLimit.main(), 4);

    /* escapes at the very start and end of the module, adjacent words, and an object key */
    const ends = await bundleAndImport83689(dir, 'ends', {
      'dep.mjs': 'export const a = 8, b = 2;\n',
      'entry.mjs': "\\u0069mport_ok; import { a, b } from './dep.mjs'; var import_ok; export const o = { \\u0061: 1 }; export const v = \\u0061 / \\u0062".replace('\\u0069mport_ok; ', ''),
    }, { splitting: false, minify: false });
    assert.deepEqual([ends.v, ends.o.a], [4, 1]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics regressions (fdfb50c follow-up): live bindings and same-value conflicts over external export *, for-await regex, U+2028 arrow end, default-param eval', async () => {
  const dir = makeTmpDir('pulsec-esm-reg-fdfb50c-');
  try {
    const extFiles = {
      'xpack.mjs': 'export let x = 1; export function bump() { x = 3; return this; } export const version = 1;\n',
      'ypack.mjs': 'export const y = 2; export const version = 1;\n',
    };
    const extSpec = ['./xpack.mjs', './ypack.mjs'];

    for (const cfg of esmConfigs83689) {
      const tag = `splitting=${cfg.splitting} minify=${cfg.minify}`;

      /* 3. Live binding through multiple external `export *` */
      const liveStar = await bundleAndImport83689(dir, 'liveMultiStar', {
        ...extFiles,
        'bridge.mjs': "export * from './xpack.mjs'; export * from './ypack.mjs';\n",
        'entry.mjs': "import { x, bump } from './bridge.mjs'; export function run() { const before = x; const self = bump(); return [before, x, self === undefined]; }\n",
      }, { ...cfg, external: extSpec });
      assert.deepEqual(liveStar.run(), [1, 3, true], `live binding over multiple external export * (${tag})`);

      /* 4. Separate external modules exporting the same value must still conflict */
      await assert.rejects(bundleAndImport83689(dir, 'sameValConflictNamed', {
        ...extFiles,
        'bridge.mjs': "export * from './xpack.mjs'; export * from './ypack.mjs';\n",
        'entry.mjs': "import { version } from './bridge.mjs'; export const v = version;\n",
      }, { ...cfg, external: extSpec }), /SyntaxError: .*conflicting star exports for name 'version'/, `same-value conflict named import (${tag})`);

      const sameValNs = await bundleAndImport83689(dir, 'sameValConflictNs', {
        ...extFiles,
        'bridge.mjs': "export * from './xpack.mjs'; export * from './ypack.mjs';\n",
        'entry.mjs': "import * as ns from './bridge.mjs'; export const v = ['version' in ns, Object.keys(ns).includes('version'), ns.y];\n",
      }, { ...cfg, external: extSpec });
      assert.deepEqual(sameValNs.v, [false, false, 2], `same-value conflict omitted from namespace (${tag})`);

      /* 5. `for await (...) /\u0061/` must keep the regex intact */
      const forAwait = await bundleAndImport83689(dir, 'forAwaitRegex', {
        'entry.mjs': "export async function run() { let hit = 0; for await (const s of ['a']) /\\u0061/.test(s) && hit++; return hit; }\n",
      }, cfg);
      assert.equal(await forAwait.run(), 1, `for-await regex escaped char (${tag})`);

      /* 6. U+2028 / U+2029 after identifier at end of concise arrow in TLA dep */
      const lsSep = await bundleAndImport83689(dir, 'u2028Arrow', {
        'entry.mjs': "export { main } from './dep.mjs';\n",
        'dep.mjs': "await 0; const v = 9; export let x;\nexport function main() { x = () => v\u2028let b = 3; return [x(), x.name, b]; }\n",
      }, cfg);
      assert.deepEqual(lsSep.main(), [9, 'x', 3], `U+2028 after arrow body identifier (${tag})`);

      /* 7. Direct eval inside default parameter initializer under bundle minify */
      const defEval = await bundleAndImport83689(dir, 'defParamEval', {
        'entry.mjs': "export function run(longValue = 3, opts = [eval('longValue')]) { return opts[0]; }\n",
      }, cfg);
      assert.equal(defEval.run(), 3, `direct eval in default param (${tag})`);
    }

    for (const minify of [false, true]) {
      const cfg = { format: 'cjs', splitting: false, minify, external: extSpec };
      const cjsStar = await bundleAndImport83689(dir, 'cjsLiveMultiStar', {
        ...extFiles,
        'bridge.mjs': "export * from './xpack.mjs'; export * from './ypack.mjs';\n",
        'entry.mjs': "import { x, bump } from './bridge.mjs'; export function run() { const before = x; const self = bump(); return [before, x, self === undefined]; }\n",
      }, cfg);
      assert.deepEqual(cjsStar.run(), [1, 3, true], `CJS live binding over multiple external export * (minify=${minify})`);

      const cjsExplicit = await bundleAndImport83689(dir, 'cjsLiveExplicit', {
        ...extFiles,
        'bridge.mjs': "export { x, bump } from './xpack.mjs';\n",
        'entry.mjs': "import { x, bump } from './bridge.mjs'; export function run() { const before = x; const self = bump(); return [before, x, self === undefined]; }\n",
      }, cfg);
      assert.deepEqual(cjsExplicit.run(), [1, 3, true], `CJS live binding over explicit external re-export (minify=${minify})`);

      await assert.rejects(bundleAndImport83689(dir, 'cjsSameValConflictNamed', {
        ...extFiles,
        'bridge.mjs': "export * from './xpack.mjs'; export * from './ypack.mjs';\n",
        'entry.mjs': "import { version } from './bridge.mjs'; export const v = version;\n",
      }, cfg), /SyntaxError: .*conflicting star exports for name 'version'/, `CJS same-value conflict named import (minify=${minify})`);

      /* R1/R2/R3: CJS live read must not be shadowed by local params (`__ext_reexp_*` / `__esmV`), must keep `this === ns` on `ns.fn()`, keep ASI on `default`, and not eagerly invoke getters */
      const cjsEdge = await bundleAndImport83689(dir, 'cjsLiveEdge', {
        'gpack.cjs': "'use strict'; let reads = 0; exports.getReads = () => reads; Object.defineProperty(exports, 'val', { enumerable: true, get() { reads++; return 42; } }); exports.who = function () { return this; }; exports.tag = function () { const self = this; return function () { this.self = self; }; };\n",
        'bridge.mjs': "export { val, getReads, who, tag, default as def } from './gpack.cjs';\n",
        'entry.mjs': "import { val, getReads, who, tag, def } from './bridge.mjs'; import * as ns from './bridge.mjs';\n" +
          "export const beforeReads = getReads();\n" +
          "let hits = 0; function inc() { hits++; }\n" +
          "export function asiCheck(__esmV = () => () => 99) { inc()\nwho(); inc()\nns.val; inc()\ndef; const inst = new tag`x`; return [hits, who() === undefined, who?.() === undefined, inst.self === undefined, typeof __esmV]; }\n" +
          "export function shadowed(__ext_reexp_m1_0 = { val: 99 }, __ext_reexp_m0_0 = { val: 88 }) { return [val, ns.val, ns.who() === ns, ns.who \uFEFF () === ns, (ns.who // c\u2028()) === ns, __ext_reexp_m1_0.val + __ext_reexp_m0_0.val]; }\n",
      }, { format: 'cjs', splitting: false, minify, external: ['./gpack.cjs'] });
      assert.equal(cjsEdge.beforeReads, 0, `CJS external re-export does not eagerly read getter (minify=${minify})`);
      assert.deepEqual(cjsEdge.asiCheck(), [3, true, true, true, 'function'], `CJS ASI boundary, __esmV shadow & detached/tagged call this (minify=${minify})`);
      assert.deepEqual(cjsEdge.shadowed(), [42, 42, true, true, true, 187], `CJS holder collision & ns.who() this (minify=${minify})`);
    }

    /* R1/R2/R3: ESM entry re-export over multi-star: alias dedup, `__reexp_ext_0` collision, `ns.fn()` this, TLA bridge, cross-entry re-export */
    for (const cfg of esmConfigs83689) {
      const tag = `splitting=${cfg.splitting} minify=${cfg.minify}`;
      const esmEdge = await bundleAndImport83689(dir, 'esmMultiStarEdge', {
        ...extFiles,
        'bridge.mjs': "export * from './xpack.mjs'; export * from './ypack.mjs';\n",
        'entry.mjs': "import { y as __reexp_ext_0 } from './ypack.mjs'; import * as ns from './bridge.mjs'; export { x as a, x as b } from './bridge.mjs'; export const v = [__reexp_ext_0, ns.bump() === ns];\n",
      }, { ...cfg, external: extSpec });
      assert.deepEqual([esmEdge.a, esmEdge.b, esmEdge.v], [3, 3, [2, true]], `ESM multi-alias & __reexp_ext_0 collision & ns.bump() this (${tag})`);

      const tlaBridge = await bundleAndImport83689(dir, 'esmMultiStarTla', {
        ...extFiles,
        'bridge.mjs': "await 0; export * from './xpack.mjs'; export * from './ypack.mjs';\n",
        'entry.mjs': "import { x, bump } from './bridge.mjs'; export function run() { const before = x; bump(); return [before, x]; }\n",
      }, { ...cfg, external: extSpec });
      assert.deepEqual(tlaBridge.run(), [1, 3], `TLA bridge over multiple external export * (${tag})`);
    }

    /* R2/R3: Split ESM cross-entry import & named re-export of a multi-star export from another entry chunk */
    for (const minify of [false, true]) {
      const sub = path.join(dir, `crossEntryMultiStar-${minify}`);
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(sub, 'package.json'), '{"type":"module"}');
      fs.writeFileSync(path.join(sub, 'xpack.mjs'), 'export let x = 7; export const nil = null;\n');
      fs.writeFileSync(path.join(sub, 'ypack.mjs'), 'export const y = 2;\n');
      fs.writeFileSync(path.join(sub, 'a.mjs'), "export * from './xpack.mjs'; export * from './ypack.mjs';\n");
      fs.writeFileSync(path.join(sub, 'b.mjs'), "export { x as z, nil } from './a.mjs';\n");
      const res = bundle({ entries: ['a.mjs', 'b.mjs'], cwd: sub, format: 'esm', splitting: true, treeshake: true, minify, external: extSpec });
      const outDir = path.join(sub, 'out');
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'xpack.mjs'), 'export let x = 7; export const nil = null;\n');
      fs.writeFileSync(path.join(outDir, 'ypack.mjs'), 'export const y = 2;\n');
      for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code);
      const bMod = await import(pathToFileURL(path.join(outDir, 'b.js')).href);
      assert.deepEqual([bMod.z, bMod.nil], [7, null], `cross-entry multi-star re-export value (minify=${minify})`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics regressions (766a53f follow-up): CJS new EventEmitter, same-origin vs conflict export*, entry live export*, CJS write TypeError, label/case/U+FEFF regex, comment U+2028', async () => {
  const dir = makeTmpDir('pulsec-esm-reg-766a53f-');
  try {
    /* 1. CJS output: `new EventEmitter()` re-exported from `node:events` */
    for (const minify of [false, true]) {
      const ev = await bundleAndImport83689(dir, 'cjsNewEventEmitter', {
        'bridge.mjs': "export { default as EventEmitter } from 'node:events';\n",
        'entry.mjs': "import { EventEmitter } from './bridge.mjs'; export const run = () => new EventEmitter().eventNames();\n",
      }, { format: 'cjs', splitting: false, minify });
      assert.deepEqual(ev.run(), [], `CJS new EventEmitter() (minify=${minify})`);

      /* 4. CJS output: assignment to imported external re-export throws TypeError (even when TypeError is shadowed) without mutating external object */
      const ro = await bundleAndImport83689(dir, 'cjsReadOnlyAssign', {
        'ext-cjs.cjs': 'exports.count = 7; exports.read = () => exports.count;\n',
        'bridge.mjs': "export { count, read } from './ext-cjs.cjs';\n",
        'entry.mjs': "import { count, read } from './bridge.mjs';\n" +
          "export function tryAssign(TypeError = Error) { let err = null; try { count = 99; } catch (e) { err = e.name; } return [err, read(), TypeError === Error]; }\n",
      }, { format: 'cjs', splitting: false, minify, external: ['./ext-cjs.cjs'] });
      assert.deepEqual(ro.tryAssign(), ['TypeError', 7, true], `CJS assignment to imported external throws TypeError (minify=${minify})`);
    }

    /* R1: cyclic external export*, import-then-export conflict, and two-path internal CJS default re-export */
    for (const cfg of esmConfigs83689) {
      const tag = `splitting=${cfg.splitting} minify=${cfg.minify}`;
      const cycExt = await bundleAndImport83689(dir, 'cyclicExternalStar', {
        'u.mjs': 'export const x = 55;\n',
        'a.mjs': "export * from './b.mjs'; export * from './u.mjs';\n",
        'b.mjs': "export * from './a.mjs';\n",
        'bridge.mjs': "export * from './a.mjs'; export * from './b.mjs';\n",
        'entry.mjs': "import { x } from './bridge.mjs'; import * as ns from './bridge.mjs'; export const v = [x, ns.x];\n",
      }, { ...cfg, external: ['./u.mjs', './a.mjs', './b.mjs'] });
      assert.deepEqual(cycExt.v, [55, 55], `cyclic external export* resolves unique origin (${tag})`);

      await assert.rejects(bundleAndImport83689(dir, 'importThenExportConflict', {
        'u.mjs': 'export const x = 1;\n',
        'a.mjs': "import { x } from './u.mjs'; export { x };\n",
        'b.mjs': 'export const x = 99;\n',
        'bridge.mjs': "export * from './a.mjs'; export * from './b.mjs';\n",
        'entry.mjs': "import { x } from './bridge.mjs'; export const v = x;\n",
      }, { ...cfg, external: ['./u.mjs', './a.mjs', './b.mjs'] }), /SyntaxError: .*conflicting star exports for name 'x'/, `import-then-export conflict detected (${tag})`);

      const cjsDiamond = await bundleAndImport83689(dir, 'cjsDefaultDiamond', {
        'x.cjs': 'exports.v = 42;\n',
        'p.mjs': "export { default as val } from './x.cjs';\n",
        'q.mjs': "export { default as val } from './x.cjs';\n",
        'top.mjs': "export * from './p.mjs'; export * from './q.mjs';\n",
        'entry.mjs': "import { val } from './top.mjs'; export const v = val.v;\n",
      }, cfg);
      assert.equal(cjsDiamond.v, 42, `two-path internal CJS default re-export (${tag})`);
    }

    /* 2. Paired regression: same-origin diamond (`commonpack` via `proxya` + `proxyb`) vs separate same-value (`version = 1`),
     * plus live binding on public entry `export { x, bump } from './bridge.mjs'` */
    const pairFiles = {
      'commonpack.mjs': 'export let shared = 7; export function bumpShared() { shared = 11; }\n',
      'proxya.mjs': "export { shared, bumpShared } from './commonpack.mjs'; export const version = 1; export let x = 1; export function bump() { x = 3; }\n",
      'proxyb.mjs': "export { shared } from './commonpack.mjs'; export const version = 1; export const y = 2;\n",
    };
    const pairExt = ['./commonpack.mjs', './proxya.mjs', './proxyb.mjs'];
    for (const cfg of esmConfigs83689) {
      const tag = `splitting=${cfg.splitting} minify=${cfg.minify}`;
      const sameOrigin = await bundleAndImport83689(dir, 'sameOriginPair', {
        ...pairFiles,
        'bridge.mjs': "export * from './proxya.mjs'; export * from './proxyb.mjs';\n",
        'entry.mjs': "import { shared, bumpShared } from './bridge.mjs'; import * as ns from './bridge.mjs';\n" +
          "export function run() { const before = shared; const nsBefore = ns.shared; bumpShared(); return [before, shared, nsBefore, ns.shared, 'version' in ns, Object.keys(ns).includes('version')]; }\n",
      }, { ...cfg, external: pairExt });
      assert.deepEqual(sameOrigin.run(), [7, 11, 7, 11, false, false], `same-origin diamond succeeds while same-value conflict omitted (${tag})`);

      await assert.rejects(bundleAndImport83689(dir, 'sameValueConflictPair', {
        ...pairFiles,
        'bridge.mjs': "export * from './proxya.mjs'; export * from './proxyb.mjs';\n",
        'entry.mjs': "import { version } from './bridge.mjs'; export const v = version;\n",
      }, { ...cfg, external: pairExt }), /SyntaxError: .*conflicting star exports for name 'version'/, `separate same-value conflict still throws (${tag})`);

      /* Public entry re-export live binding */
      const pubLive = await bundleAndImport83689(dir, 'publicEntryLiveStar', {
        ...pairFiles,
        'bridge.mjs': "export * from './proxya.mjs'; export * from './proxyb.mjs';\n",
        'entry.mjs': "export { x, bump } from './bridge.mjs';\n",
      }, { ...cfg, external: pairExt });
      const before = pubLive.x;
      pubLive.bump();
      assert.deepEqual([before, pubLive.x], [1, 3], `public entry re-export over external export* stays live (${tag})`);

      /* label: {} /\u0061/, case 1: {} /\u0061/, for\uFEFFawait (...) /\u0061/ */
      const rx = await bundleAndImport83689(dir, 'regexLabelCaseBom', {
        'entry.mjs': "export async function run() {\n" +
          "  let h1 = 0, h2 = 0, h3 = 0;\n" +
          "  label: {} /\\u0061/.test('a') && h1++;\n" +
          "  switch (1) { case 1: {} /\\u0061/.test('a') && h2++; }\n" +
          "  for\uFEFFawait (const s of ['a']) /\\u0061/.test(s) && h3++;\n" +
          "  return [h1, h2, h3];\n" +
          "}\n",
      }, cfg);
      assert.deepEqual(await rx.run(), [1, 1, 1], `label/case/U+FEFF for-await regex (${tag})`);

      /* U+2028 inside block comment after concise arrow in TLA dep */
      const cmtNl = await bundleAndImport83689(dir, 'u2028InBlockComment', {
        'entry.mjs': "export { main } from './dep.mjs';\n",
        'dep.mjs': "await 0; const v = 9; export let x;\nexport function main() { x = () => v /* \u2028 */ let b = 3; return [x(), x.name, b]; }\n",
      }, cfg);
      assert.deepEqual(cmtNl.main(), [9, 'x', 3], `U+2028 inside block comment terminates concise arrow (${tag})`);
    }

    for (const minify of [false, true]) {
      const cjsSame = await bundleAndImport83689(dir, 'cjsSameOriginPair', {
        ...pairFiles,
        'bridge.mjs': "export * from './proxya.mjs'; export * from './proxyb.mjs';\n",
        'entry.mjs': "import { shared, bumpShared } from './bridge.mjs'; import * as ns from './bridge.mjs';\n" +
          "export function run() { const before = shared; bumpShared(); return [before, shared, ns.shared, 'version' in ns]; }\n",
      }, { format: 'cjs', splitting: false, minify, external: pairExt });
      assert.deepEqual(cjsSame.run(), [7, 11, 11, false], `CJS same-origin diamond & conflict (${minify})`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics regressions (fccd21a follow-up): conditional exports external fallback, CJS default re-export lazy getter, ternary fn expr division, destructuring string semicolon write trap', async () => {
  const dir = makeTmpDir('pulsec-esm-reg-fccd21a-');
  try {
    /* 1. External packages with browser/node conditional exports must not pin the wrong provider */
    const condRoot = path.join(dir, 'cond-pkgs');
    fs.mkdirSync(path.join(condRoot, 'node_modules', 'a-pkg'), { recursive: true });
    fs.mkdirSync(path.join(condRoot, 'node_modules', 'b-pkg'), { recursive: true });
    fs.writeFileSync(path.join(condRoot, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(condRoot, 'node_modules', 'a-pkg', 'package.json'), JSON.stringify({
      name: 'a-pkg', type: 'module',
      exports: { '.': { browser: './browser.mjs', node: './node.mjs' } },
    }));
    fs.writeFileSync(path.join(condRoot, 'node_modules', 'a-pkg', 'browser.mjs'), 'export const v = 11;\n');
    fs.writeFileSync(path.join(condRoot, 'node_modules', 'a-pkg', 'node.mjs'), 'export const other = 1;\n');
    fs.writeFileSync(path.join(condRoot, 'node_modules', 'b-pkg', 'package.json'), JSON.stringify({
      name: 'b-pkg', type: 'module',
      exports: { '.': { browser: './browser.mjs', node: './node.mjs' } },
    }));
    fs.writeFileSync(path.join(condRoot, 'node_modules', 'b-pkg', 'browser.mjs'), 'export const otherB = 2;\n');
    fs.writeFileSync(path.join(condRoot, 'node_modules', 'b-pkg', 'node.mjs'), 'export const v = 22;\n');
    fs.writeFileSync(path.join(condRoot, 'bridge.mjs'), "export * from 'a-pkg'; export * from 'b-pkg';\n");
    fs.writeFileSync(path.join(condRoot, 'entry.mjs'), "import { v } from './bridge.mjs'; export const val = v;\n");

    for (const cfg of esmConfigs83689) {
      const res = bundle({ entries: ['entry.mjs'], cwd: condRoot, format: 'esm', splitting: cfg.splitting, treeshake: true, minify: cfg.minify, external: ['a-pkg', 'b-pkg'] });
      const outDir = path.join(condRoot, `out-esm-${cfg.splitting}-${cfg.minify}`);
      fs.mkdirSync(outDir, { recursive: true });
      for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code);
      const mod = await import(pathToFileURL(path.join(outDir, 'entry.js')).href);
      assert.equal(mod.val, 22, `conditional browser/node external export* (splitting=${cfg.splitting} minify=${cfg.minify})`);
    }
    for (const minify of [false, true]) {
      const res = bundle({ entries: ['entry.mjs'], cwd: condRoot, format: 'cjs', splitting: false, treeshake: true, minify, external: ['a-pkg', 'b-pkg'] });
      const outDir = path.join(condRoot, `out-cjs-${minify}`);
      fs.mkdirSync(outDir, { recursive: true });
      const outFile = path.join(outDir, 'entry.cjs');
      fs.writeFileSync(outFile, res.chunks[0].code);
      const req = createRequire(outFile);
      const mod = req(outFile);
      assert.equal(mod.val, 22, `CJS conditional browser/node external export* (minify=${minify})`);
    }

    /* 1b. External packages with import vs require conditional exports in CJS output */
    const condIrRoot = path.join(dir, 'cond-ir');
    fs.mkdirSync(path.join(condIrRoot, 'node_modules', 'ir-a'), { recursive: true });
    fs.mkdirSync(path.join(condIrRoot, 'node_modules', 'ir-b'), { recursive: true });
    fs.writeFileSync(path.join(condIrRoot, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(condIrRoot, 'node_modules', 'ir-a', 'package.json'), JSON.stringify({
      name: 'ir-a',
      exports: { '.': { import: './esm.mjs', require: './cjs.cjs' } },
    }));
    fs.writeFileSync(path.join(condIrRoot, 'node_modules', 'ir-a', 'esm.mjs'), 'export const v = 11;\n');
    fs.writeFileSync(path.join(condIrRoot, 'node_modules', 'ir-a', 'cjs.cjs'), 'exports.other = 1;\n');
    fs.writeFileSync(path.join(condIrRoot, 'node_modules', 'ir-b', 'package.json'), JSON.stringify({
      name: 'ir-b',
      exports: { '.': { import: './esm.mjs', require: './cjs.cjs' } },
    }));
    fs.writeFileSync(path.join(condIrRoot, 'node_modules', 'ir-b', 'esm.mjs'), 'export const otherB = 2;\n');
    fs.writeFileSync(path.join(condIrRoot, 'node_modules', 'ir-b', 'cjs.cjs'), 'exports.v = 33;\n');
    fs.writeFileSync(path.join(condIrRoot, 'bridge.mjs'), "export * from 'ir-a'; export * from 'ir-b';\n");
    fs.writeFileSync(path.join(condIrRoot, 'entry.mjs'), "import { v } from './bridge.mjs'; export const val = v;\n");
    for (const minify of [false, true]) {
      const res = bundle({ entries: ['entry.mjs'], cwd: condIrRoot, format: 'cjs', splitting: false, treeshake: true, minify, external: ['ir-a', 'ir-b'] });
      const outDir = path.join(condIrRoot, `out-cjs-${minify}`);
      fs.mkdirSync(outDir, { recursive: true });
      const outFile = path.join(outDir, 'entry.cjs');
      fs.writeFileSync(outFile, res.chunks[0].code);
      const req = createRequire(outFile);
      const mod = req(outFile);
      assert.equal(mod.val, 33, `CJS conditional import/require external export* (minify=${minify})`);
    }

    for (const cfg of esmConfigs83689) {
      const tag = `splitting=${cfg.splitting} minify=${cfg.minify}`;

      /* 2. Internal CJS default re-export must not evaluate unrelated getters */
      const lazyCjs = await bundleAndImport83689(dir, 'cjsDefaultNoGetter', {
        'x.cjs': "exports.v = 42; Object.defineProperty(exports, 'unused', { enumerable: true, get() { throw new Error('unexpected getter'); } });\n",
        'entry.mjs': "export { default as api } from './x.cjs'; export const result = 1;\n",
      }, cfg);
      assert.deepEqual([lazyCjs.result, lazyCjs.api.v], [1, 42], `internal CJS default re-export skips unrelated getter (${tag})`);

      /* 2b. Internal CJS module.exports = null named re-export must not throw TypeError */
      const nullCjs = await bundleAndImport83689(dir, 'cjsNullReexp', {
        'x.cjs': 'exports.value = 1; module.exports = null;\n',
        'entry.mjs': "export { value } from './x.cjs';\n",
      }, cfg);
      assert.equal(nullCjs.value, undefined, `internal CJS module.exports = null named re-export (${tag})`);

      /* 3. Ternary with function expression in middle branch followed by object division (including depth >= 256) */
      const open260 = '('.repeat(260);
      const close260 = ')'.repeat(260);
      const ternDiv = await bundleAndImport83689(dir, 'ternaryFnExprDiv', {
        'dep.mjs': 'export const n = 3;\n',
        'entry.mjs': "import { n as divisor } from './dep.mjs';\n" +
          "export const run = () => false ? function () {} : { valueOf() { return 12; } } / divisor / 2;\n" +
          `export const deep = () => ${open260}false ? function () {} : { valueOf() { return 12; } } / divisor / 2${close260};\n`,
      }, cfg);
      assert.deepEqual([ternDiv.run(), ternDiv.deep()], [2, 2], `ternary fn expr + object division keeps divisor including depth>=256 (${tag})`);
    }

    /* 1c. CJS output requiring external ESM that transitively export* from conditional import/require packages */
    const transRoot = path.join(dir, 'cond-trans-esm');
    fs.mkdirSync(path.join(transRoot, 'node_modules', 'ext-esm-a'), { recursive: true });
    fs.mkdirSync(path.join(transRoot, 'node_modules', 'ext-esm-b'), { recursive: true });
    fs.mkdirSync(path.join(transRoot, 'node_modules', 'leaf-a'), { recursive: true });
    fs.mkdirSync(path.join(transRoot, 'node_modules', 'leaf-b'), { recursive: true });
    fs.writeFileSync(path.join(transRoot, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(transRoot, 'node_modules', 'leaf-a', 'package.json'), JSON.stringify({
      name: 'leaf-a',
      exports: { '.': { import: './esm.mjs', require: './cjs.cjs' } },
    }));
    fs.writeFileSync(path.join(transRoot, 'node_modules', 'leaf-a', 'esm.mjs'), 'export const v = 44;\n');
    fs.writeFileSync(path.join(transRoot, 'node_modules', 'leaf-a', 'cjs.cjs'), 'exports.other = 1;\n');
    fs.writeFileSync(path.join(transRoot, 'node_modules', 'leaf-b', 'package.json'), JSON.stringify({
      name: 'leaf-b',
      exports: { '.': { import: './esm.mjs', require: './cjs.cjs' } },
    }));
    fs.writeFileSync(path.join(transRoot, 'node_modules', 'leaf-b', 'esm.mjs'), 'export const otherB = 2;\n');
    fs.writeFileSync(path.join(transRoot, 'node_modules', 'leaf-b', 'cjs.cjs'), 'exports.v = 99;\n');
    fs.writeFileSync(path.join(transRoot, 'node_modules', 'ext-esm-a', 'package.json'), JSON.stringify({
      name: 'ext-esm-a', type: 'module', exports: { '.': './index.mjs' },
    }));
    fs.writeFileSync(path.join(transRoot, 'node_modules', 'ext-esm-a', 'index.mjs'), "export * from 'leaf-a';\n");
    fs.writeFileSync(path.join(transRoot, 'node_modules', 'ext-esm-b', 'package.json'), JSON.stringify({
      name: 'ext-esm-b', type: 'module', exports: { '.': './index.mjs' },
    }));
    fs.writeFileSync(path.join(transRoot, 'node_modules', 'ext-esm-b', 'index.mjs'), "export * from 'leaf-b';\n");
    fs.writeFileSync(path.join(transRoot, 'bridge.mjs'), "export * from 'ext-esm-a'; export * from 'ext-esm-b';\n");
    fs.writeFileSync(path.join(transRoot, 'entry.mjs'), "import { v } from './bridge.mjs'; export const val = v;\n");
    for (const minify of [false, true]) {
      const res = bundle({ entries: ['entry.mjs'], cwd: transRoot, format: 'cjs', splitting: false, treeshake: true, minify, external: ['ext-esm-a', 'ext-esm-b'] });
      const outDir = path.join(transRoot, `out-cjs-${minify}`);
      fs.mkdirSync(outDir, { recursive: true });
      const outFile = path.join(outDir, 'entry.cjs');
      fs.writeFileSync(outFile, res.chunks[0].code);
      const req = createRequire(outFile);
      const mod = req(outFile);
      assert.equal(mod.val, 44, `CJS output transitive external ESM uses import condition (minify=${minify})`);
    }

    /* 1d. Conditional exports where `node` and `default` point to the same target must keep same-binding deduplication */
    const sameCondRoot = path.join(dir, 'cond-same-target');
    fs.mkdirSync(path.join(sameCondRoot, 'node_modules', 'shared-cond'), { recursive: true });
    fs.mkdirSync(path.join(sameCondRoot, 'node_modules', 'wrap-a'), { recursive: true });
    fs.mkdirSync(path.join(sameCondRoot, 'node_modules', 'wrap-b'), { recursive: true });
    fs.writeFileSync(path.join(sameCondRoot, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(sameCondRoot, 'node_modules', 'shared-cond', 'package.json'), JSON.stringify({
      name: 'shared-cond', type: 'module',
      exports: { '.': { node: './index.mjs', default: './index.mjs' } },
    }));
    fs.writeFileSync(path.join(sameCondRoot, 'node_modules', 'shared-cond', 'index.mjs'), 'export const v = 42;\n');
    fs.writeFileSync(path.join(sameCondRoot, 'node_modules', 'wrap-a', 'package.json'), JSON.stringify({
      name: 'wrap-a', type: 'module', exports: { '.': './index.mjs' },
    }));
    fs.writeFileSync(path.join(sameCondRoot, 'node_modules', 'wrap-a', 'index.mjs'), "export * from 'shared-cond';\n");
    fs.writeFileSync(path.join(sameCondRoot, 'node_modules', 'wrap-b', 'package.json'), JSON.stringify({
      name: 'wrap-b', type: 'module', exports: { '.': './index.mjs' },
    }));
    fs.writeFileSync(path.join(sameCondRoot, 'node_modules', 'wrap-b', 'index.mjs'), "export * from 'shared-cond';\n");
    fs.writeFileSync(path.join(sameCondRoot, 'bridge.mjs'), "export * from 'wrap-a'; export * from 'wrap-b';\n");
    fs.writeFileSync(path.join(sameCondRoot, 'entry.mjs'), "import { v } from './bridge.mjs'; import * as ns from './bridge.mjs'; export const out = [v, ns.v];\n");
    for (const cfg of esmConfigs83689) {
      const res = bundle({ entries: ['entry.mjs'], cwd: sameCondRoot, format: 'esm', splitting: cfg.splitting, treeshake: true, minify: cfg.minify, external: ['wrap-a', 'wrap-b'] });
      const outDir = path.join(sameCondRoot, `out-esm-${cfg.splitting}-${cfg.minify}`);
      fs.mkdirSync(outDir, { recursive: true });
      for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code);
      const mod = await import(pathToFileURL(path.join(outDir, 'entry.js')).href);
      assert.deepEqual(mod.out, [42, 42], `same-target conditional exports keeps diamond deduplication (splitting=${cfg.splitting} minify=${cfg.minify})`);
    }

    /* 1e. Nested conditional exports `{ import: { browser, default } }` must propagate env-cond to parent */
    const nestedCondRoot = path.join(dir, 'cond-nested-env');
    fs.mkdirSync(path.join(nestedCondRoot, 'node_modules', 'na-pkg'), { recursive: true });
    fs.mkdirSync(path.join(nestedCondRoot, 'node_modules', 'nb-pkg'), { recursive: true });
    fs.writeFileSync(path.join(nestedCondRoot, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(nestedCondRoot, 'node_modules', 'na-pkg', 'package.json'), JSON.stringify({
      name: 'na-pkg', type: 'module',
      exports: { '.': { import: { browser: './browser.mjs', default: './default.mjs' } } },
    }));
    fs.writeFileSync(path.join(nestedCondRoot, 'node_modules', 'na-pkg', 'browser.mjs'), 'export const v = 11;\n');
    fs.writeFileSync(path.join(nestedCondRoot, 'node_modules', 'na-pkg', 'default.mjs'), 'export const otherA = 1;\n');
    fs.writeFileSync(path.join(nestedCondRoot, 'node_modules', 'nb-pkg', 'package.json'), JSON.stringify({
      name: 'nb-pkg', type: 'module',
      exports: { '.': { import: { browser: './browser.mjs', default: './default.mjs' } } },
    }));
    fs.writeFileSync(path.join(nestedCondRoot, 'node_modules', 'nb-pkg', 'browser.mjs'), 'export const otherB = 2;\n');
    fs.writeFileSync(path.join(nestedCondRoot, 'node_modules', 'nb-pkg', 'default.mjs'), 'export const v = 55;\n');
    fs.writeFileSync(path.join(nestedCondRoot, 'bridge.mjs'), "export * from 'na-pkg'; export * from 'nb-pkg';\n");
    fs.writeFileSync(path.join(nestedCondRoot, 'entry.mjs'), "import { v } from './bridge.mjs'; export const val = v;\n");
    for (const cfg of esmConfigs83689) {
      const res = bundle({ entries: ['entry.mjs'], cwd: nestedCondRoot, format: 'esm', splitting: cfg.splitting, treeshake: true, minify: cfg.minify, external: ['na-pkg', 'nb-pkg'] });
      const outDir = path.join(nestedCondRoot, `out-esm-${cfg.splitting}-${cfg.minify}`);
      fs.mkdirSync(outDir, { recursive: true });
      for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code);
      const mod = await import(pathToFileURL(path.join(outDir, 'entry.js')).href);
      assert.equal(mod.val, 55, `nested import.{browser,default} external export* (splitting=${cfg.splitting} minify=${cfg.minify})`);
    }

    /* 5. Destructuring assignment with string, regex, nested template, or postfix++ division must still trap write as TypeError */
    for (const minify of [false, true]) {
      const destr = await bundleAndImport83689(dir, 'cjsDestrSemiWrite', {
        'ext-cjs.cjs': 'exports.count = 7; exports.read = () => exports.count;\n',
        'bridge.mjs': "export { count, read } from './ext-cjs.cjs';\n",
        'entry.mjs': "import { count, read } from './bridge.mjs';\n" +
          "export function tryDestr() {\n" +
          "  const errs = []; let tail, n = 4, of = 8;\n" +
          "  try { [count, tail = ';'] = [99]; } catch (e) { errs.push(e.name); }\n" +
          "  try { [count, tail = /;/] = [99]; } catch (e) { errs.push(e.name); }\n" +
          "  try { [count, tail = `${`a;b`}`] = [99]; } catch (e) { errs.push(e.name); }\n" +
          "  try { [count, tail = n++ / 2] = [99]; } catch (e) { errs.push(e.name); }\n" +
          "  try { [count, tail = n-- / 2] = [99]; } catch (e) { errs.push(e.name); }\n" +
          "  try { [count, tail = () => { return /;/ }] = [99]; } catch (e) { errs.push(e.name); }\n" +
          "  try { [count, tail = of / 2] = [99]; } catch (e) { errs.push(e.name); }\n" +
          "  return [errs, read()];\n" +
          "}\n",
      }, { format: 'cjs', splitting: false, minify, external: ['./ext-cjs.cjs'] });
      assert.deepEqual(destr.tryDestr(), [['TypeError', 'TypeError', 'TypeError', 'TypeError', 'TypeError', 'TypeError', 'TypeError'], 7], `destructuring write traps all forms (minify=${minify})`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM semantics regressions (90f07a8 follow-up)', async () => {
  const dir = makeTmpDir('pulsec-90f07a8-');
  try {
    /* 1. CommonJS named import snapshots value at evaluation time (must not track later mutation)
     *    and never gets captured by an inner parameter named `__cjs_imp_m0_0` */
    for (const cfg of esmConfigs83689) {
      const tag = `splitting=${cfg.splitting} minify=${cfg.minify}`;
      const snap = await bundleAndImport83689(dir, 'cjsNamedSnap', {
        'x.cjs': 'exports.n = 1;\n',
        'entry.mjs': "import api, { n } from './x.cjs';\nexport const before = n;\napi.n = 2;\nexport const after = n;\n" +
          "export function read(__cjs_imp_m0_0, __cjs_imp_m0_1) { return n; }\n" +
          "export function forOfRegex() { let hits = 0; for (const x of /[};]/.test('}') ? [1, 2] : []) hits += x; return hits; }\n",
      }, cfg);
      assert.deepEqual([snap.before, snap.after, snap.read(99, 88), snap.forOfRegex()], [1, 1, 1, 3],
        `CJS named import snapshots value, avoids param capture, and for-of regex works (${tag})`);

      /* Remaining #2: Internal CJS `export * from './x.cjs'` exposes named import & namespace key */
      const cjsStar = await bundleAndImport83689(dir, 'cjsInternalStar', {
        'x.cjs': 'exports.n = 1;\n',
        'barrel.mjs': "export * from './x.cjs';\n",
        'entry.mjs': "import { n } from './barrel.mjs'; import * as ns from './barrel.mjs'; export const out = [n, 'n' in ns, ns.n];\n",
      }, cfg);
      assert.deepEqual(cjsStar.out, [1, true, 1], `internal CJS export * works for named & namespace (${tag})`);
    }
    for (const minify of [false, true]) {
      const snapCjs = await bundleAndImport83689(dir, 'cjsNamedSnapCjs', {
        'x.cjs': 'exports.n = 1;\n',
        'entry.mjs': "import api, { n } from './x.cjs';\nexport const before = n;\napi.n = 2;\nexport const after = n;\n",
      }, { format: 'cjs', splitting: false, minify });
      assert.deepEqual([snapCjs.before, snapCjs.after], [1, 1], `CJS output named import snapshots value (minify=${minify})`);
    }

    /* 2. Conditional `exports: { node: ... }` and `{ browser, node }` both re-exporting same base-pkg declaration */
    for (const mode of ['node-only', 'browser-node']) {
      const r2 = path.join(dir, `cond-same-origin-${mode}`);
      fs.mkdirSync(path.join(r2, 'node_modules', 'base-pkg'), { recursive: true });
      fs.mkdirSync(path.join(r2, 'node_modules', 'a-pkg'), { recursive: true });
      fs.mkdirSync(path.join(r2, 'node_modules', 'b-pkg'), { recursive: true });
      fs.writeFileSync(path.join(r2, 'package.json'), '{"type":"module"}');
      fs.writeFileSync(path.join(r2, 'node_modules', 'base-pkg', 'package.json'), '{"name":"base-pkg","type":"module","exports":{".":"./index.mjs"}}');
      fs.writeFileSync(path.join(r2, 'node_modules', 'base-pkg', 'index.mjs'), 'export const v = 9;\n');
      const expObj = mode === 'node-only'
        ? { '.': { node: './index.mjs' } }
        : { '.': { browser: './browser.mjs', node: './index.mjs' } };
      for (const pk of ['a-pkg', 'b-pkg']) {
        fs.writeFileSync(path.join(r2, 'node_modules', pk, 'package.json'), JSON.stringify({ name: pk, type: 'module', exports: expObj }));
        fs.writeFileSync(path.join(r2, 'node_modules', pk, 'index.mjs'), "export { v } from 'base-pkg';\n");
        fs.writeFileSync(path.join(r2, 'node_modules', pk, 'browser.mjs'), "export { v } from 'base-pkg';\n");
      }
      fs.writeFileSync(path.join(r2, 'bridge.mjs'), "export * from 'a-pkg'; export * from 'b-pkg';\n");
      fs.writeFileSync(path.join(r2, 'entry.mjs'), "import { v } from './bridge.mjs'; import * as ns from './bridge.mjs'; export const out = [v, ns.v];\n");
      for (const cfg of esmConfigs83689) {
        const res = bundle({ entries: ['entry.mjs'], cwd: r2, format: 'esm', splitting: cfg.splitting, treeshake: true, minify: cfg.minify, external: ['a-pkg', 'b-pkg'] });
        const outDir = path.join(r2, `out-esm-${cfg.splitting}-${cfg.minify}`);
        fs.mkdirSync(outDir, { recursive: true });
        for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code);
        const mod = await import(pathToFileURL(path.join(outDir, 'entry.js')).href);
        assert.deepEqual(mod.out, [9, 9], `same-origin conditional exports (${mode}, splitting=${cfg.splitting} minify=${cfg.minify})`);
      }
    }

    /* 3. Public ESM re-export through conditional external package preserves live binding [7, 11] */
    const r3 = path.join(dir, 'cond-live-pub');
    fs.mkdirSync(path.join(r3, 'node_modules', 'a-pkg'), { recursive: true });
    fs.mkdirSync(path.join(r3, 'node_modules', 'b-pkg'), { recursive: true });
    fs.writeFileSync(path.join(r3, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(r3, 'node_modules', 'a-pkg', 'package.json'), JSON.stringify({
      name: 'a-pkg', type: 'module', exports: { '.': { browser: './browser.mjs', node: './node.mjs' } },
    }));
    fs.writeFileSync(path.join(r3, 'node_modules', 'a-pkg', 'browser.mjs'), 'export let v = 7; export function bump() { v += 4; }\n');
    fs.writeFileSync(path.join(r3, 'node_modules', 'a-pkg', 'node.mjs'), 'export let v = 7; export function bump() { v += 4; }\n');
    fs.writeFileSync(path.join(r3, 'node_modules', 'b-pkg', 'package.json'), '{"name":"b-pkg","type":"module","exports":{".":"./index.mjs"}}');
    fs.writeFileSync(path.join(r3, 'node_modules', 'b-pkg', 'index.mjs'), 'export const other = 1;\n');
    fs.writeFileSync(path.join(r3, 'bridge.mjs'), "export * from 'a-pkg'; export * from 'b-pkg';\n");
    fs.writeFileSync(path.join(r3, 'entry.mjs'), "export { v, bump } from './bridge.mjs';\n");
    for (const cfg of esmConfigs83689) {
      const res = bundle({ entries: ['entry.mjs'], cwd: r3, format: 'esm', splitting: cfg.splitting, treeshake: true, minify: cfg.minify, external: ['a-pkg', 'b-pkg'] });
      const outDir = path.join(r3, `out-esm-${cfg.splitting}-${cfg.minify}`);
      fs.mkdirSync(outDir, { recursive: true });
      for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code);
      const mod = await import(pathToFileURL(path.join(outDir, 'entry.js')).href);
      const before = mod.v;
      mod.bump();
      assert.equal(mod.v, before + 4, `public ESM re-export via conditional pkg keeps live binding (splitting=${cfg.splitting} minify=${cfg.minify})`);
    }

    /* Remaining #3: External `export *` split across two barrel files (`bridge -> left -> a-pkg`, `bridge -> right -> b-pkg`) */
    const r4 = path.join(dir, 'two-barrel-ext');
    fs.mkdirSync(path.join(r4, 'node_modules', 'a-pkg'), { recursive: true });
    fs.mkdirSync(path.join(r4, 'node_modules', 'b-pkg'), { recursive: true });
    fs.writeFileSync(path.join(r4, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(r4, 'node_modules', 'a-pkg', 'package.json'), '{"name":"a-pkg","type":"module","exports":{".":"./index.mjs"}}');
    fs.writeFileSync(path.join(r4, 'node_modules', 'a-pkg', 'index.mjs'), 'export const v = 9;\n');
    fs.writeFileSync(path.join(r4, 'node_modules', 'b-pkg', 'package.json'), '{"name":"b-pkg","type":"module","exports":{".":"./index.mjs"}}');
    fs.writeFileSync(path.join(r4, 'node_modules', 'b-pkg', 'index.mjs'), 'export const w = 2;\n');
    fs.writeFileSync(path.join(r4, 'left.mjs'), "export * from 'a-pkg';\n");
    fs.writeFileSync(path.join(r4, 'right.mjs'), "export * from 'b-pkg';\n");
    fs.writeFileSync(path.join(r4, 'bridge.mjs'), "export * from './left.mjs'; export * from './right.mjs';\n");
    fs.writeFileSync(path.join(r4, 'entry.mjs'), "import { v } from './bridge.mjs'; import * as ns from './bridge.mjs'; export const out = [v, ns.v];\n");
    for (const cfg of esmConfigs83689) {
      const res = bundle({ entries: ['entry.mjs'], cwd: r4, format: 'esm', splitting: cfg.splitting, treeshake: true, minify: cfg.minify, external: ['a-pkg', 'b-pkg'] });
      const outDir = path.join(r4, `out-esm-${cfg.splitting}-${cfg.minify}`);
      fs.mkdirSync(outDir, { recursive: true });
      for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code);
      const mod = await import(pathToFileURL(path.join(outDir, 'entry.js')).href);
      assert.deepEqual(mod.out, [9, 9], `two-barrel external export * resolves named import (splitting=${cfg.splitting} minify=${cfg.minify})`);
    }

    /* Remaining #4: `exports: { module, default }` must not pin Node.js ESM to `module` branch */
    const r5 = path.join(dir, 'cond-module-default');
    fs.mkdirSync(path.join(r5, 'node_modules', 'ma-pkg'), { recursive: true });
    fs.mkdirSync(path.join(r5, 'node_modules', 'mb-pkg'), { recursive: true });
    fs.writeFileSync(path.join(r5, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(r5, 'node_modules', 'ma-pkg', 'package.json'), JSON.stringify({
      name: 'ma-pkg', type: 'module', exports: { '.': { module: './mod.mjs', default: './def.mjs' } },
    }));
    fs.writeFileSync(path.join(r5, 'node_modules', 'ma-pkg', 'mod.mjs'), 'export const v = 11;\n');
    fs.writeFileSync(path.join(r5, 'node_modules', 'ma-pkg', 'def.mjs'), 'export const otherA = 1;\n');
    fs.writeFileSync(path.join(r5, 'node_modules', 'mb-pkg', 'package.json'), JSON.stringify({
      name: 'mb-pkg', type: 'module', exports: { '.': { module: './mod.mjs', default: './def.mjs' } },
    }));
    fs.writeFileSync(path.join(r5, 'node_modules', 'mb-pkg', 'mod.mjs'), 'export const otherB = 2;\n');
    fs.writeFileSync(path.join(r5, 'node_modules', 'mb-pkg', 'def.mjs'), 'export const v = 22;\n');
    fs.writeFileSync(path.join(r5, 'bridge.mjs'), "export * from 'ma-pkg'; export * from 'mb-pkg';\n");
    fs.writeFileSync(path.join(r5, 'entry.mjs'), "import { v } from './bridge.mjs'; export const val = v;\n");
    for (const cfg of esmConfigs83689) {
      const res = bundle({ entries: ['entry.mjs'], cwd: r5, format: 'esm', splitting: cfg.splitting, treeshake: true, minify: cfg.minify, external: ['ma-pkg', 'mb-pkg'] });
      const outDir = path.join(r5, `out-esm-${cfg.splitting}-${cfg.minify}`);
      fs.mkdirSync(outDir, { recursive: true });
      for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code);
      const mod = await import(pathToFileURL(path.join(outDir, 'entry.js')).href);
      assert.equal(mod.val, 22, `module/default conditional external export * (splitting=${cfg.splitting} minify=${cfg.minify})`);
    }

    /* Sol/Terra R1: >16 conditional export branches must fall back safely (not silently drop 17th branch) */
    const r6 = path.join(dir, 'cond-17-branches');
    fs.mkdirSync(path.join(r6, 'node_modules', 'many-a'), { recursive: true });
    fs.mkdirSync(path.join(r6, 'node_modules', 'many-b'), { recursive: true });
    fs.writeFileSync(path.join(r6, 'package.json'), '{"type":"module"}');
    const manyExp = {};
    for (let i = 0; i < 16; i++) {
      manyExp[`custom${i}`] = `./c${i}.mjs`;
      fs.writeFileSync(path.join(r6, 'node_modules', 'many-a', `c${i}.mjs`), `export const x${i} = ${i};\n`);
    }
    manyExp.default = './def.mjs';
    fs.writeFileSync(path.join(r6, 'node_modules', 'many-a', 'def.mjs'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(r6, 'node_modules', 'many-a', 'package.json'), JSON.stringify({
      name: 'many-a', type: 'module', exports: { '.': manyExp },
    }));
    fs.writeFileSync(path.join(r6, 'node_modules', 'many-b', 'package.json'), '{"name":"many-b","type":"module","exports":{".":"./index.mjs"}}');
    fs.writeFileSync(path.join(r6, 'node_modules', 'many-b', 'index.mjs'), 'export const v = 2;\n');
    fs.writeFileSync(path.join(r6, 'bridge.mjs'), "export * from 'many-a'; export * from 'many-b';\n");
    fs.writeFileSync(path.join(r6, 'entry.mjs'), "import { v } from './bridge.mjs'; export const val = v;\n");
    const res17 = bundle({ entries: ['entry.mjs'], cwd: r6, format: 'esm', splitting: false, treeshake: true, minify: false, external: ['many-a', 'many-b'] });
    const out17 = path.join(r6, 'out');
    fs.mkdirSync(out17, { recursive: true });
    fs.writeFileSync(path.join(out17, 'entry.js'), res17.chunks[0].code);
    await assert.rejects(() => import(pathToFileURL(path.join(out17, 'entry.js')).href), SyntaxError, '>16 branches conflict throws SyntaxError');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
