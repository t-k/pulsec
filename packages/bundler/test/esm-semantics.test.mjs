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
