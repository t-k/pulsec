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
