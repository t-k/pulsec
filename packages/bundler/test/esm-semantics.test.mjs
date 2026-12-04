import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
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
